import type { Unsubscribe } from "@harness/core";
import type {
  ChannelAdapter,
  GatewayHandle,
  InboundMessage,
  InboundMessageHandler,
  OutboundChunk,
  OutboundTarget,
} from "@harness/gateway";
import { ChunkedStreamer, PLATFORM_CHAR_LIMITS } from "./chunker";

export interface WhatsAppMessage {
  id: string;
  from: string;
  text: string;
  fromMe?: boolean;
  timestamp?: number;
  profileName?: string;
}

export interface WhatsAppOutboundPayload {
  to: string;
  body: string;
  replyToMessageId?: string;
}

export interface WhatsAppTransport {
  sendMessage(payload: WhatsAppOutboundPayload): Promise<void>;
  connect?(onMessage: (message: WhatsAppMessage) => Promise<void>): Promise<void> | void;
  disconnect?(): Promise<void> | void;
}

export interface WhatsAppAdapterOptions {
  id?: string;
  /** WhatsApp Cloud API access token. Kept private to transport; never exposed to LLM context. */
  accessToken?: string;
  /** WhatsApp Business phone number ID (required when using built-in Cloud API fetch transport). */
  phoneNumberId?: string;
  /** Base Graph API URL (default: https://graph.facebook.com/v21.0). */
  apiBaseUrl?: string;
  /** Injectable transport for Baileys / Cloud API webhooks or deterministic unit tests. */
  transport?: WhatsAppTransport;
  /** Override max chunk length (default: 4096). */
  maxChunkLength?: number;
}

function createFetchWhatsAppTransport(
  accessToken: string,
  phoneNumberId: string,
  apiBaseUrl: string,
): WhatsAppTransport {
  const base = apiBaseUrl.replace(/\/+$/, "");
  return {
    async sendMessage(payload: WhatsAppOutboundPayload): Promise<void> {
      const res = await fetch(`${base}/${phoneNumberId}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: payload.to,
          type: "text",
          text: { body: payload.body },
          ...(payload.replyToMessageId
            ? { context: { message_id: payload.replyToMessageId } }
            : {}),
        }),
      });
      if (!res.ok) {
        throw new Error(`WhatsApp sendMessage failed with HTTP ${res.status}`);
      }
    },
  };
}

function formatOutboundChunk(chunk: OutboundChunk): string | null {
  switch (chunk.type) {
    case "text":
    case "delta":
      return chunk.text && chunk.text.length > 0 ? chunk.text : null;
    case "error":
      return `Error: ${chunk.error ?? "Unknown error"}`;
    case "permission_request":
      return `Permission requested for tool "${chunk.toolName ?? "unknown"}" (id: ${chunk.requestId ?? "n/a"}).`;
    case "done":
      return null;
  }
}

/**
 * WhatsApp `ChannelAdapter` with 4096-character code-fence-aware `ChunkedStreamer`
 * and zero-trust `PairingManager` routing.
 */
export class WhatsAppAdapter implements ChannelAdapter {
  readonly id: string;
  readonly name = "WhatsApp";
  readonly channel = "whatsapp" as const;

  private readonly transport: WhatsAppTransport;
  private readonly chunker: ChunkedStreamer;
  private readonly handlers = new Set<InboundMessageHandler>();
  private started = false;

  constructor(options: WhatsAppAdapterOptions = {}) {
    this.id = options.id ?? "whatsapp";
    this.chunker = new ChunkedStreamer(
      options.maxChunkLength ?? PLATFORM_CHAR_LIMITS.whatsapp,
    );

    if (options.transport) {
      this.transport = options.transport;
    } else if (options.accessToken && options.phoneNumberId) {
      this.transport = createFetchWhatsAppTransport(
        options.accessToken,
        options.phoneNumberId,
        options.apiBaseUrl ?? "https://graph.facebook.com/v21.0",
      );
    } else {
      throw new Error(
        "WhatsAppAdapter requires either a transport or (accessToken and phoneNumberId)",
      );
    }
  }

  async start(_gateway: GatewayHandle): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.transport.connect) {
      await this.transport.connect((msg) => this.handleMessage(msg));
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.transport.disconnect) {
      await this.transport.disconnect();
    }
  }

  onInboundMessage(handler: InboundMessageHandler): Unsubscribe {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  /** Processes an incoming WhatsApp message and forwards non-self messages to Gateway. */
  async handleMessage(message: WhatsAppMessage): Promise<void> {
    if (message.fromMe || !message.text.trim()) return;

    const inbound: InboundMessage = {
      channel: "whatsapp",
      peerId: message.from,
      text: message.text,
      messageId: message.id,
      timestamp: message.timestamp ?? Date.now(),
      metadata: {
        profileName: message.profileName,
      },
    };

    for (const handler of this.handlers) {
      await handler(inbound);
    }
  }

  async sendMessage(target: OutboundTarget, chunk: OutboundChunk): Promise<void> {
    const text = formatOutboundChunk(chunk);
    if (!text) return;

    await this.chunker.stream(text, async (piece, index) => {
      await this.transport.sendMessage({
        to: target.peerId,
        body: piece,
        replyToMessageId: index === 0 ? target.replyToMessageId : undefined,
      });
    });
  }
}

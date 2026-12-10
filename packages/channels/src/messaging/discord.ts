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

export interface DiscordMessage {
  id: string;
  channelId: string;
  authorId: string;
  authorIsBot?: boolean;
  content: string;
  guildId?: string;
  threadId?: string;
  timestamp?: number;
}

export interface DiscordOutboundPayload {
  channelId: string;
  content: string;
  replyToMessageId?: string;
}

export interface DiscordTransport {
  sendMessage(payload: DiscordOutboundPayload): Promise<void>;
  connect?(onMessage: (message: DiscordMessage) => Promise<void>): Promise<void> | void;
  disconnect?(): Promise<void> | void;
}

export interface DiscordAdapterOptions {
  id?: string;
  /** Discord Bot token. Kept private to transport; never exposed to LLM context. */
  botToken?: string;
  /** Base Discord REST API URL (default: https://discord.com/api/v10). */
  apiBaseUrl?: string;
  /** Injectable transport for discord.js or deterministic unit tests. */
  transport?: DiscordTransport;
  /** Override max chunk length (default: 2000). */
  maxChunkLength?: number;
}

function createFetchDiscordTransport(
  botToken: string,
  apiBaseUrl: string,
): DiscordTransport {
  const base = apiBaseUrl.replace(/\/+$/, "");
  return {
    async sendMessage(payload: DiscordOutboundPayload): Promise<void> {
      const res = await fetch(`${base}/channels/${payload.channelId}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bot ${botToken}`,
        },
        body: JSON.stringify({
          content: payload.content,
          ...(payload.replyToMessageId
            ? { message_reference: { message_id: payload.replyToMessageId } }
            : {}),
        }),
      });
      if (!res.ok) {
        throw new Error(`Discord sendMessage failed with HTTP ${res.status}`);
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
 * Discord `ChannelAdapter` with 2000-character code-fence-aware `ChunkedStreamer`
 * and zero-trust `PairingManager` routing.
 */
export class DiscordAdapter implements ChannelAdapter {
  readonly id: string;
  readonly name = "Discord";
  readonly channel = "discord" as const;

  private readonly transport: DiscordTransport;
  private readonly chunker: ChunkedStreamer;
  private readonly handlers = new Set<InboundMessageHandler>();
  private readonly peerChannels = new Map<string, string>();
  private started = false;

  constructor(options: DiscordAdapterOptions = {}) {
    this.id = options.id ?? "discord";
    this.chunker = new ChunkedStreamer(
      options.maxChunkLength ?? PLATFORM_CHAR_LIMITS.discord,
    );

    if (options.transport) {
      this.transport = options.transport;
    } else if (options.botToken) {
      this.transport = createFetchDiscordTransport(
        options.botToken,
        options.apiBaseUrl ?? "https://discord.com/api/v10",
      );
    } else {
      throw new Error(
        "DiscordAdapter requires either a transport or a botToken",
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

  /** Processes an incoming Discord message and forwards non-bot messages to Gateway. */
  async handleMessage(message: DiscordMessage): Promise<void> {
    if (message.authorIsBot || !message.content.trim()) return;

    this.peerChannels.set(message.authorId, message.channelId);

    const inbound: InboundMessage = {
      channel: "discord",
      peerId: message.authorId,
      text: message.content,
      messageId: message.id,
      threadId: message.threadId,
      timestamp: message.timestamp ?? Date.now(),
      metadata: {
        channelId: message.channelId,
        guildId: message.guildId,
      },
    };

    for (const handler of this.handlers) {
      await handler(inbound);
    }
  }

  async sendMessage(target: OutboundTarget, chunk: OutboundChunk): Promise<void> {
    const text = formatOutboundChunk(chunk);
    if (!text) return;

    const channelId =
      (typeof target.metadata?.channelId === "string"
        ? target.metadata.channelId
        : undefined) ??
      this.peerChannels.get(target.peerId) ??
      target.peerId;

    await this.chunker.stream(text, async (piece, index) => {
      await this.transport.sendMessage({
        channelId,
        content: piece,
        replyToMessageId: index === 0 ? target.replyToMessageId : undefined,
      });
    });
  }
}

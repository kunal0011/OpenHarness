import { createHmac, timingSafeEqual } from "node:crypto";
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

export interface VerifyWhatsAppSignatureInput {
  /** Meta App Secret used to sign `X-Hub-Signature-256`. */
  appSecret: string;
  /** Raw HTTP request body string or bytes. */
  rawBody: string | Uint8Array;
  /** Header value from `X-Hub-Signature-256` (`sha256=<hex>`). */
  signatureHeader: string | null | undefined;
}

/**
 * Verifies Meta WhatsApp Cloud API `X-Hub-Signature-256` (`sha256=<hmac-sha256>`)
 * in constant time. Fails closed when app secret or header is missing/malformed.
 */
export function verifyWhatsAppSignature(
  input: VerifyWhatsAppSignatureInput,
): boolean {
  const { appSecret, rawBody, signatureHeader } = input;
  if (!appSecret || !signatureHeader) {
    return false;
  }
  const trimmed = signatureHeader.trim();
  if (!trimmed.toLowerCase().startsWith("sha256=")) {
    return false;
  }
  const providedHex = trimmed.slice("sha256=".length).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) {
    return false;
  }
  const bodyBuf =
    typeof rawBody === "string"
      ? Buffer.from(rawBody, "utf8")
      : Buffer.from(rawBody);
  const expectedHex = createHmac("sha256", appSecret)
    .update(bodyBuf)
    .digest("hex")
    .toLowerCase();
  return timingSafeEqual(
    Buffer.from(expectedHex, "hex"),
    Buffer.from(providedHex, "hex"),
  );
}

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
  /** Meta App Secret for verifying `X-Hub-Signature-256` webhooks. */
  appSecret?: string;
  /** Base Graph API URL (default: https://graph.facebook.com/v21.0). */
  apiBaseUrl?: string;
  /** Injectable transport for Baileys / Cloud API webhooks or deterministic unit tests. */
  transport?: WhatsAppTransport;
  /** Injectable `fetch` implementation for Meta Cloud API transport. */
  fetchFn?: typeof fetch;
  /** Maximum number of seen WhatsApp message IDs kept for webhook retry dedup (default: 10000). */
  maxSeenMessageIds?: number;
  /** Override max chunk length (default: 4096). */
  maxChunkLength?: number;
}

export function createFetchWhatsAppTransport(
  accessToken: string,
  phoneNumberId: string,
  apiBaseUrl: string,
  fetchFn: typeof fetch = globalThis.fetch,
): WhatsAppTransport {
  const base = apiBaseUrl.replace(/\/+$/, "");
  return {
    async sendMessage(payload: WhatsAppOutboundPayload): Promise<void> {
      const res = await fetchFn(`${base}/${phoneNumberId}/messages`, {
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
  private readonly appSecret?: string;
  private readonly handlers = new Set<InboundMessageHandler>();
  private readonly seenMessageIds = new Set<string>();
  private readonly maxSeenMessageIds: number;
  private started = false;

  constructor(options: WhatsAppAdapterOptions = {}) {
    this.id = options.id ?? "whatsapp";
    this.appSecret = options.appSecret;
    this.maxSeenMessageIds = Math.max(100, options.maxSeenMessageIds ?? 10_000);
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
        options.fetchFn,
      );
    } else {
      throw new Error(
        "WhatsAppAdapter requires either a transport or (accessToken and phoneNumberId)",
      );
    }
  }

  /** Verifies an incoming Meta WhatsApp webhook (`X-Hub-Signature-256`). Fails closed. */
  verifyWebhookSignature(
    rawBody: string | Uint8Array,
    headers: Headers | Record<string, string | undefined>,
  ): boolean {
    if (!this.appSecret) {
      return false;
    }
    let sig: string | null = null;
    if (headers instanceof Headers) {
      sig = headers.get("x-hub-signature-256");
    } else {
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === "x-hub-signature-256") {
          sig = v ?? null;
          break;
        }
      }
    }
    return verifyWhatsAppSignature({
      appSecret: this.appSecret,
      rawBody,
      signatureHeader: sig,
    });
  }

  private recordMessageIdIfNew(messageId: string | undefined): boolean {
    if (!messageId) return true;
    if (this.seenMessageIds.has(messageId)) {
      return false;
    }
    if (this.seenMessageIds.size >= this.maxSeenMessageIds) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest !== undefined) {
        this.seenMessageIds.delete(oldest);
      }
    }
    this.seenMessageIds.add(messageId);
    return true;
  }

  /** Extracts inbound text messages from a Meta Cloud API webhook payload and dispatches them. */
  async handleWebhookPayload(payload: unknown): Promise<number> {
    if (!payload || typeof payload !== "object") return 0;
    const root = payload as {
      entry?: Array<{
        changes?: Array<{
          value?: {
            contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
            messages?: Array<{
              id?: string;
              from?: string;
              type?: string;
              timestamp?: string;
              text?: { body?: string };
            }>;
          };
        }>;
      }>;
    };

    let processed = 0;
    for (const entry of root.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (!value?.messages) continue;
        const contactNames = new Map<string, string>();
        for (const c of value.contacts ?? []) {
          if (c.wa_id && c.profile?.name) {
            contactNames.set(c.wa_id, c.profile.name);
          }
        }
        for (const msg of value.messages) {
          if (msg.type !== "text" || !msg.id || !msg.from || !msg.text?.body) {
            continue;
          }
          if (this.seenMessageIds.has(msg.id)) {
            continue;
          }
          await this.handleMessage({
            id: msg.id,
            from: msg.from,
            text: msg.text.body,
            timestamp: msg.timestamp ? Number(msg.timestamp) * 1000 : Date.now(),
            profileName: contactNames.get(msg.from),
          });
          processed += 1;
        }
      }
    }
    return processed;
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
    const text = typeof message.text === "string" ? message.text : "";
    if (message.fromMe || !text.trim()) return;
    if (!this.recordMessageIdIfNew(message.id)) return;

    const inbound: InboundMessage = {
      channel: "whatsapp",
      peerId: message.from,
      text,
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

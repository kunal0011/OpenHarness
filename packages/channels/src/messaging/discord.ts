import { createPublicKey, verify as cryptoVerify } from "node:crypto";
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

export interface VerifyDiscordSignatureInput {
  /** Hex-encoded 32-byte Ed25519 public key from the Discord Application dashboard. */
  publicKeyHex: string;
  /** Hex-encoded 64-byte Ed25519 signature from `X-Signature-Ed25519`. */
  signatureHex: string | null | undefined;
  /** Timestamp header from `X-Signature-Timestamp`. */
  timestamp: string | null | undefined;
  /** Raw HTTP request body bytes or UTF-8 string. */
  rawBody: string | Uint8Array;
  /** Maximum clock skew / replay window in seconds (default: 300s = 5 min). */
  maxAgeSeconds?: number;
  /** Optional current epoch seconds override (for deterministic unit tests). */
  nowSeconds?: number;
}

// ASN.1 SPKI prefix for raw 32-byte Ed25519 public keys (OID 1.3.101.112)
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function hexToBuffer(hex: string, expectedBytes: number): Buffer<ArrayBuffer> | null {
  const clean = hex.trim();
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length !== expectedBytes * 2) {
    return null;
  }
  return Buffer.from(clean, "hex");
}

/**
 * Verifies a Discord Interactions webhook Ed25519 signature
 * (`X-Signature-Ed25519` + `X-Signature-Timestamp`) over `timestamp + rawBody`
 * using WebCrypto / Node Ed25519. Fails closed on malformed keys or invalid signatures.
 */
export async function verifyDiscordSignature(
  input: VerifyDiscordSignatureInput,
): Promise<boolean> {
  const { publicKeyHex, signatureHex, timestamp, rawBody } = input;
  if (!publicKeyHex || !signatureHex || !timestamp) {
    return false;
  }
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || tsNum <= 0) {
    return false;
  }
  const maxAge = input.maxAgeSeconds ?? 300;
  const nowSec = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > maxAge) {
    return false;
  }
  const pubKeyBytes = hexToBuffer(publicKeyHex, 32);
  const sigBytes = hexToBuffer(signatureHex, 64);
  if (!pubKeyBytes || !sigBytes) {
    return false;
  }

  const tsBytes = Buffer.from(timestamp, "utf8");
  const bodyBytes =
    typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : Buffer.from(rawBody);
  const message = Buffer.concat([tsBytes, bodyBytes]);

  try {
    if (globalThis.crypto?.subtle) {
      const key = await globalThis.crypto.subtle.importKey(
        "raw",
        pubKeyBytes,
        { name: "Ed25519" },
        false,
        ["verify"],
      );
      return await globalThis.crypto.subtle.verify(
        "Ed25519",
        key,
        sigBytes,
        message,
      );
    }
  } catch {
    // Fall back to node:crypto Ed25519 verification
  }

  try {
    const keyObj = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pubKeyBytes]),
      format: "der",
      type: "spki",
    });
    return cryptoVerify(null, message, keyObj, sigBytes);
  } catch {
    return false;
  }
}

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
  /** Hex-encoded Ed25519 application public key for `X-Signature-Ed25519` webhook verification. */
  publicKey?: string;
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
  private readonly publicKey?: string;
  private readonly handlers = new Set<InboundMessageHandler>();
  private readonly peerChannels = new Map<string, string>();
  private started = false;

  constructor(options: DiscordAdapterOptions = {}) {
    this.id = options.id ?? "discord";
    this.publicKey = options.publicKey;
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

  /** Verifies an incoming Discord webhook request (`X-Signature-Ed25519` + `X-Signature-Timestamp`). Fails closed. */
  async verifyWebhookSignature(
    rawBody: string | Uint8Array,
    headers: Headers | Record<string, string | undefined>,
    nowSeconds?: number,
  ): Promise<boolean> {
    if (!this.publicKey) {
      return false;
    }
    const getHeader = (name: string): string | null => {
      if (headers instanceof Headers) {
        return headers.get(name);
      }
      const lower = name.toLowerCase();
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === lower) {
          return v ?? null;
        }
      }
      return null;
    };
    return verifyDiscordSignature({
      publicKeyHex: this.publicKey,
      signatureHex: getHeader("x-signature-ed25519"),
      timestamp: getHeader("x-signature-timestamp"),
      rawBody,
      ...(nowSeconds !== undefined ? { nowSeconds } : {}),
    });
  }

  /** Processes an incoming Discord Interaction webhook payload (`type: 2` commands, `type: 3` components). */
  async handleWebhookPayload(payload: unknown): Promise<number> {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return 0;
    }
    const p = payload as Record<string, unknown>;

    if (typeof p.type === "number") {
      // Type 1: PING
      if (p.type === 1) {
        return 0;
      }

      const memberObj =
        p.member && typeof p.member === "object"
          ? (p.member as Record<string, unknown>)
          : undefined;
      const memberUser =
        memberObj?.user && typeof memberObj.user === "object"
          ? (memberObj.user as Record<string, unknown>)
          : undefined;
      const directUser =
        p.user && typeof p.user === "object"
          ? (p.user as Record<string, unknown>)
          : undefined;
      const actor = memberUser ?? directUser;
      if (actor?.bot === true) {
        return 0;
      }

      const channelId =
        typeof p.channel_id === "string" && p.channel_id.trim().length > 0
          ? p.channel_id
          : undefined;
      const peerId =
        typeof actor?.id === "string" && actor.id.trim().length > 0
          ? actor.id
          : channelId;
      if (!peerId) {
        return 0;
      }

      const data =
        p.data && typeof p.data === "object"
          ? (p.data as Record<string, unknown>)
          : undefined;

      let text = "";
      if (p.type === 2) {
        // Application command (slash / context command)
        const parts: string[] = [];
        if (typeof data?.name === "string" && data.name.trim().length > 0) {
          parts.push(`/${data.name.trim()}`);
        }
        if (Array.isArray(data?.options)) {
          for (const opt of data.options) {
            if (opt && typeof opt === "object") {
              const o = opt as Record<string, unknown>;
              if (o.value !== undefined && o.value !== null) {
                parts.push(String(o.value));
              }
            }
          }
        }
        text = parts.join(" ").trim();
      } else if (p.type === 3) {
        // Message component (button / select menu)
        const parts: string[] = [];
        if (typeof data?.custom_id === "string" && data.custom_id.trim().length > 0) {
          parts.push(data.custom_id.trim());
        }
        if (Array.isArray(data?.values)) {
          for (const val of data.values) {
            if (val !== undefined && val !== null) {
              parts.push(String(val));
            }
          }
        }
        text = parts.join(" ").trim();
      }

      if (!text) {
        return 0;
      }

      const targetChannelId = channelId ?? peerId;
      this.peerChannels.set(peerId, targetChannelId);

      const inbound: InboundMessage = {
        channel: "discord",
        peerId,
        text,
        messageId:
          typeof p.id === "string" && p.id.trim().length > 0
            ? p.id
            : `interaction-${Date.now()}`,
        timestamp: Date.now(),
        metadata: {
          channelId: targetChannelId,
          guildId: typeof p.guild_id === "string" ? p.guild_id : undefined,
          interactionType: p.type,
          interactionId: typeof p.id === "string" ? p.id : undefined,
        },
      };

      for (const handler of this.handlers) {
        await handler(inbound);
      }
      return 1;
    }

    if (typeof p.content === "string") {
      const contentTrimmed = p.content.trim();
      if (!contentTrimmed) return 0;
      await this.handleMessage(p as unknown as DiscordMessage);
      return 1;
    }

    return 0;
  }

  /** Processes an incoming Discord message or interaction and forwards non-bot messages to Gateway. */
  async handleMessage(message: DiscordMessage | Record<string, unknown>): Promise<void> {
    if (!message || typeof message !== "object") return;
    if (typeof (message as { type?: unknown }).type === "number") {
      await this.handleWebhookPayload(message);
      return;
    }
    const msg = message as DiscordMessage;
    const content = typeof msg.content === "string" ? msg.content : "";
    if (msg.authorIsBot || !content.trim() || !msg.authorId || !msg.channelId) return;

    this.peerChannels.set(msg.authorId, msg.channelId);

    const inbound: InboundMessage = {
      channel: "discord",
      peerId: msg.authorId,
      text: content,
      messageId: msg.id,
      threadId: msg.threadId,
      timestamp: msg.timestamp ?? Date.now(),
      metadata: {
        channelId: msg.channelId,
        guildId: msg.guildId,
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

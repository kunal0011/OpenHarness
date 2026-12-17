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

export interface VerifySlackSignatureInput {
  signingSecret: string;
  timestamp: string | null | undefined;
  rawBody: string | Uint8Array;
  signature: string | null | undefined;
  /** Maximum clock skew / replay window in seconds (default: 300s = 5 min). */
  maxAgeSeconds?: number;
  nowSeconds?: number;
}

/**
 * Verifies a Slack Events API `X-Slack-Signature` (`v0=<hmac-sha256>`) using
 * constant-time comparison and replay timestamp window validation. Fails closed.
 */
export function verifySlackSignature(input: VerifySlackSignatureInput): boolean {
  const { signingSecret, timestamp, rawBody, signature } = input;
  if (!signingSecret || !timestamp || !signature) {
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
  const bodyStr =
    typeof rawBody === "string"
      ? rawBody
      : Buffer.from(rawBody).toString("utf8");
  const baseString = `v0:${timestamp}:${bodyStr}`;
  const expected = `v0=${createHmac("sha256", signingSecret).update(baseString, "utf8").digest("hex")}`;

  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(signature.trim(), "utf8");
  if (expectedBuf.byteLength !== actualBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

export interface SlackEvent {
  type: "message" | "app_mention" | string;
  channel: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
}

export interface SlackOutboundPayload {
  channel: string;
  text: string;
  threadTs?: string;
}

export interface SlackTransport {
  postMessage(payload: SlackOutboundPayload): Promise<void>;
  start?(onEvent: (event: SlackEvent) => Promise<void>): Promise<void> | void;
  stop?(): Promise<void> | void;
}

export interface SlackAdapterOptions {
  id?: string;
  /** Slack Bot OAuth token (`xoxb-...`). Kept private to transport; never exposed to LLM context. */
  botToken?: string;
  /** Base Slack Web API URL (default: https://slack.com/api). */
  apiBaseUrl?: string;
  /** Injectable transport for Bolt/Socket Mode or deterministic unit tests. */
  transport?: SlackTransport;
  /** Slack App Signing Secret used to verify `X-Slack-Signature` webhooks. */
  signingSecret?: string;
  /** Injectable `fetch` for built-in Web API transport. */
  fetchFn?: typeof fetch;
  /** Override max chunk length (default: 4000). */
  maxChunkLength?: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveWait) => {
    const t = setTimeout(resolveWait, ms);
    (t as { unref?: () => void }).unref?.();
  });
}

function createFetchSlackTransport(
  botToken: string,
  apiBaseUrl: string,
  fetchFn: typeof fetch = globalThis.fetch,
): SlackTransport {
  const base = apiBaseUrl.replace(/\/+$/, "");
  return {
    async postMessage(payload: SlackOutboundPayload): Promise<void> {
      const bodyStr = JSON.stringify({
        channel: payload.channel,
        text: payload.text,
        ...(payload.threadTs ? { thread_ts: payload.threadTs } : {}),
      });
      const maxAttempts = 2;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const res = await fetchFn(`${base}/chat.postMessage`, {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
            authorization: `Bearer ${botToken}`,
          },
          body: bodyStr,
        });

        if (res.status === 429) {
          const retryAfterRaw = res.headers.get("retry-after");
          const retryAfterSec =
            retryAfterRaw !== null ? Number(retryAfterRaw.trim()) : Number.NaN;
          if (
            attempt === 0 &&
            Number.isFinite(retryAfterSec) &&
            retryAfterSec >= 0 &&
            retryAfterSec <= 2
          ) {
            await sleepMs(Math.max(10, Math.ceil(retryAfterSec * 1000)));
            continue;
          }
          throw new Error(
            `Slack chat.postMessage rate limited (HTTP 429${
              retryAfterRaw ? `, retry-after: ${retryAfterRaw}` : ""
            })`,
          );
        }

        if (!res.ok) {
          throw new Error(`Slack chat.postMessage failed with HTTP ${res.status}`);
        }

        const rawText = await res.text();
        if (rawText.trim().length > 0) {
          const parsed = JSON.parse(rawText) as { ok?: boolean; error?: string } | null;
          if (parsed && typeof parsed === "object" && parsed.ok === false) {
            throw new Error(
              `Slack chat.postMessage failed: ${parsed.error ?? "unknown_error"}`,
            );
          }
        }
        return;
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
 * Slack `ChannelAdapter` supporting Socket Mode / Events API, thread preservation,
 * zero-trust `PairingManager` routing, and code-fence-aware `ChunkedStreamer` (4000 chars).
 */
export class SlackAdapter implements ChannelAdapter {
  readonly id: string;
  readonly name = "Slack";
  readonly channel = "slack" as const;

  private readonly transport: SlackTransport;
  private readonly chunker: ChunkedStreamer;
  private readonly signingSecret?: string;
  private readonly handlers = new Set<InboundMessageHandler>();
  private readonly peerChannels = new Map<string, string>();
  private started = false;

  constructor(options: SlackAdapterOptions = {}) {
    this.id = options.id ?? "slack";
    this.signingSecret = options.signingSecret;
    this.chunker = new ChunkedStreamer(
      options.maxChunkLength ?? PLATFORM_CHAR_LIMITS.slack,
    );

    if (options.transport) {
      this.transport = options.transport;
    } else if (options.botToken) {
      this.transport = createFetchSlackTransport(
        options.botToken,
        options.apiBaseUrl ?? "https://slack.com/api",
        options.fetchFn,
      );
    } else {
      throw new Error("SlackAdapter requires either a transport or a botToken");
    }
  }

  async start(_gateway: GatewayHandle): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.transport.start) {
      await this.transport.start((event) => this.handleEvent(event));
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.transport.stop) {
      await this.transport.stop();
    }
  }

  onInboundMessage(handler: InboundMessageHandler): Unsubscribe {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  /** Verifies an incoming Slack webhook request against `signingSecret`. Fails closed. */
  verifyWebhookSignature(
    rawBody: string | Uint8Array,
    headers: Headers | Record<string, string | undefined>,
    nowSeconds?: number,
  ): boolean {
    if (!this.signingSecret) {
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
    return verifySlackSignature({
      signingSecret: this.signingSecret,
      timestamp: getHeader("x-slack-request-timestamp"),
      signature: getHeader("x-slack-signature"),
      rawBody,
      nowSeconds,
    });
  }

  /** Processes an incoming Slack event and forwards non-bot messages to Gateway. */
  async handleEvent(event: SlackEvent): Promise<void> {
    if (event.bot_id || event.subtype === "bot_message") return;
    if (!event.text || !event.user) return;

    // Remember the Slack channel ID for replies to this peer
    this.peerChannels.set(event.user, event.channel);

    const inbound: InboundMessage = {
      channel: "slack",
      peerId: event.user,
      text: event.text,
      messageId: event.ts,
      threadId: event.thread_ts ?? event.ts,
      timestamp: Date.now(),
      metadata: {
        slackChannel: event.channel,
        eventType: event.type,
      },
    };

    for (const handler of this.handlers) {
      await handler(inbound);
    }
  }

  async sendMessage(target: OutboundTarget, chunk: OutboundChunk): Promise<void> {
    const text = formatOutboundChunk(chunk);
    if (!text) return;

    const channel =
      (typeof target.metadata?.slackChannel === "string"
        ? target.metadata.slackChannel
        : undefined) ??
      this.peerChannels.get(target.peerId) ??
      target.peerId;

    await this.chunker.stream(text, async (piece) => {
      await this.transport.postMessage({
        channel,
        text: piece,
        threadTs: target.threadId,
      });
    });
  }
}

import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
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

/**
 * Verifies Telegram's `X-Telegram-Bot-Api-Secret-Token` webhook header in
 * constant time. Fails closed when expected secret or header is missing.
 */
export function verifyTelegramSecretToken(
  expectedSecret: string | null | undefined,
  headerToken: string | null | undefined,
): boolean {
  if (!expectedSecret || !headerToken) {
    return false;
  }
  const expectedDigest = createHash("sha256").update(expectedSecret, "utf8").digest();
  const actualDigest = createHash("sha256").update(headerToken.trim(), "utf8").digest();
  return timingSafeEqual(expectedDigest, actualDigest);
}

export interface TelegramUser {
  id: number | string;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
}

export interface TelegramChat {
  id: number | string;
  type: "private" | "group" | "supergroup" | "channel" | string;
}

export interface TelegramMessage {
  message_id: number | string;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  message_thread_id?: number | string;
  date?: number;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramOutboundPayload {
  chatId: string;
  text: string;
  replyToMessageId?: string;
  messageThreadId?: string;
}

export interface TelegramTransport {
  sendMessage(payload: TelegramOutboundPayload): Promise<void>;
  startPolling?(onUpdate: (update: TelegramUpdate) => Promise<void>): Promise<void> | void;
  stopPolling?(): Promise<void> | void;
}

export interface TelegramAdapterOptions {
  id?: string;
  /** Bot API token. Kept private to the transport; never exposed to LLM context. */
  botToken?: string;
  /** Base Telegram Bot API URL (default: https://api.telegram.org). */
  apiBaseUrl?: string;
  /** Secret token configured via Telegram `setWebhook(secret_token=...)` for `X-Telegram-Bot-Api-Secret-Token` verification. */
  webhookSecretToken?: string;
  /** Injectable transport for custom SDKs (e.g. grammY) or deterministic unit tests. */
  transport?: TelegramTransport;
  /** Injectable `fetch` for built-in Bot API transport & `startLongPolling()`. */
  fetchFn?: typeof fetch;
  /** Initial monotonic `getUpdates` offset. */
  initialOffset?: number;
  /** Optional file path for persisting `lastUpdateOffset` across restarts. */
  offsetFilePath?: string;
  /** Optional callback invoked whenever `lastUpdateOffset` advances monotonically. */
  onOffsetChange?: (offset: number) => void | Promise<void>;
  /** Override max chunk length (default: 4096). */
  maxChunkLength?: number;
}

export interface TelegramLongPollingOptions {
  /** Telegram `getUpdates` long-poll timeout in seconds (default: 25). */
  timeoutSeconds?: number;
  /** Backoff delay between failed poll requests in ms (default: 1000). */
  errorBackoffMs?: number;
  /** Initial update offset (default: 0). */
  initialOffset?: number;
  /** Optional error callback for transient polling errors. */
  onError?: (err: Error) => void;
  /** Injectable `fetch` override for tests. */
  fetchFn?: typeof fetch;
}

function createFetchTelegramTransport(
  botToken: string,
  apiBaseUrl: string,
  fetchFn: typeof fetch = globalThis.fetch,
): TelegramTransport {
  const base = apiBaseUrl.replace(/\/+$/, "");
  return {
    async sendMessage(payload: TelegramOutboundPayload): Promise<void> {
      const res = await fetchFn(`${base}/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: payload.chatId,
          text: payload.text,
          ...(payload.replyToMessageId
            ? { reply_to_message_id: payload.replyToMessageId }
            : {}),
          ...(payload.messageThreadId
            ? { message_thread_id: payload.messageThreadId }
            : {}),
        }),
      });
      if (!res.ok) {
        throw new Error(`Telegram sendMessage failed with HTTP ${res.status}`);
      }
      const rawText = await res.text();
      if (rawText.trim().length > 0) {
        const parsed = JSON.parse(rawText) as { ok?: boolean; description?: string } | null;
        if (parsed && typeof parsed === "object" && parsed.ok === false) {
          throw new Error(
            `Telegram sendMessage failed: ${parsed.description ?? "unknown_error"}`,
          );
        }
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
 * Telegram `ChannelAdapter` using `ChunkedStreamer` (4096-char code-fence-aware
 * splitting) and routing all inbound DMs through `GatewayServer` / `PairingManager`.
 */
export class TelegramAdapter implements ChannelAdapter {
  readonly id: string;
  readonly name = "Telegram";
  readonly channel = "telegram" as const;

  private readonly transport: TelegramTransport;
  private readonly chunker: ChunkedStreamer;
  private readonly botToken?: string;
  private readonly apiBaseUrl: string;
  private readonly webhookSecretToken?: string;
  private readonly fetchFn: typeof fetch;
  private readonly handlers = new Set<InboundMessageHandler>();
  private readonly peerChats = new Map<string, string>();
  private readonly offsetFilePath?: string;
  private readonly onOffsetChange?: (offset: number) => void | Promise<void>;
  private started = false;
  private pollingAbort: AbortController | null = null;
  private pollingLoopPromise: Promise<void> | null = null;
  private lastUpdateOffset = 0;

  constructor(options: TelegramAdapterOptions = {}) {
    this.id = options.id ?? "telegram";
    this.botToken = options.botToken;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.telegram.org").replace(
      /\/+$/,
      "",
    );
    this.webhookSecretToken = options.webhookSecretToken;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.offsetFilePath = options.offsetFilePath ? resolve(options.offsetFilePath) : undefined;
    this.onOffsetChange = options.onOffsetChange;
    this.chunker = new ChunkedStreamer(
      options.maxChunkLength ?? PLATFORM_CHAR_LIMITS.telegram,
    );

    if (this.offsetFilePath && existsSync(this.offsetFilePath)) {
      try {
        const raw = readFileSync(this.offsetFilePath, "utf8").trim();
        const parsed = Number(raw);
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
          this.lastUpdateOffset = parsed;
        }
      } catch {
        // Ignore corrupt offset file; start from 0 or initialOffset
      }
    }
    if (
      options.initialOffset !== undefined &&
      Number.isSafeInteger(options.initialOffset) &&
      options.initialOffset > this.lastUpdateOffset
    ) {
      this.lastUpdateOffset = options.initialOffset;
    }

    if (options.transport) {
      this.transport = options.transport;
    } else if (options.botToken) {
      this.transport = createFetchTelegramTransport(
        options.botToken,
        this.apiBaseUrl,
        this.fetchFn,
      );
    } else {
      throw new Error(
        "TelegramAdapter requires either a transport or a botToken",
      );
    }
  }

  /** Returns the current monotonic `getUpdates` offset. */
  getLastUpdateOffset(): number {
    return this.lastUpdateOffset;
  }

  /** Monotonically advances and optionally persists `lastUpdateOffset`. */
  private advanceUpdateOffset(nextOffset: number): void {
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= this.lastUpdateOffset) {
      return;
    }
    this.lastUpdateOffset = nextOffset;
    if (this.offsetFilePath) {
      try {
        mkdirSync(dirname(this.offsetFilePath), { recursive: true, mode: 0o700 });
        const tmpPath = `${this.offsetFilePath}.tmp.${process.pid}.${Date.now()}`;
        writeFileSync(tmpPath, `${nextOffset}\n`, { encoding: "utf8", mode: 0o600 });
        renameSync(tmpPath, this.offsetFilePath);
      } catch {
        // Best-effort persistence
      }
    }
    if (this.onOffsetChange) {
      void Promise.resolve(this.onOffsetChange(nextOffset)).catch(() => {});
    }
  }

  /** Verifies incoming webhook `X-Telegram-Bot-Api-Secret-Token` header. Fails closed. */
  verifyWebhookSignature(
    headers: Headers | Record<string, string | undefined>,
  ): boolean {
    if (!this.webhookSecretToken) {
      return false;
    }
    let token: string | null = null;
    if (headers instanceof Headers) {
      token = headers.get("x-telegram-bot-api-secret-token");
    } else {
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === "x-telegram-bot-api-secret-token") {
          token = v ?? null;
          break;
        }
      }
    }
    return verifyTelegramSecretToken(this.webhookSecretToken, token);
  }

  /**
   * Starts local Bot API `getUpdates` long-polling for development/self-hosted
   * deployments without a public webhook URL.
   */
  async startLongPolling(
    options: TelegramLongPollingOptions = {},
  ): Promise<void> {
    if (this.pollingAbort) {
      return;
    }
    if (!this.botToken) {
      throw new Error(
        "TelegramAdapter.startLongPolling requires a botToken",
      );
    }

    const fetchFn = options.fetchFn ?? this.fetchFn;
    const timeoutSeconds = Math.max(0, Math.floor(options.timeoutSeconds ?? 25));
    const errorBackoffMs = Math.max(10, Math.floor(options.errorBackoffMs ?? 1_000));
    if (
      options.initialOffset !== undefined &&
      Number.isSafeInteger(options.initialOffset) &&
      options.initialOffset > this.lastUpdateOffset
    ) {
      this.advanceUpdateOffset(options.initialOffset);
    }

    const abortController = new AbortController();
    this.pollingAbort = abortController;
    const token = this.botToken;

    this.pollingLoopPromise = (async () => {
      while (!abortController.signal.aborted) {
        try {
          const url = new URL(`${this.apiBaseUrl}/bot${token}/getUpdates`);
          url.searchParams.set("timeout", String(timeoutSeconds));
          if (this.lastUpdateOffset > 0) {
            url.searchParams.set("offset", String(this.lastUpdateOffset));
          }

          const res = await fetchFn(url.toString(), {
            method: "GET",
            signal: abortController.signal,
          });
          if (!res.ok) {
            throw new Error(`Telegram getUpdates failed with HTTP ${res.status}`);
          }
          const body = (await res.json()) as {
            ok?: boolean;
            result?: TelegramUpdate[];
          };
          if (body.ok && Array.isArray(body.result)) {
            for (const update of body.result) {
              if (
                typeof update.update_id === "number" &&
                update.update_id >= this.lastUpdateOffset
              ) {
                this.advanceUpdateOffset(update.update_id + 1);
              }
              await this.handleUpdate(update);
            }
          }
        } catch (err) {
          if (abortController.signal.aborted) {
            break;
          }
          options.onError?.(err instanceof Error ? err : new Error(String(err)));
          await new Promise<void>((resolveWait) => {
            const t = setTimeout(resolveWait, errorBackoffMs);
            t.unref?.();
            abortController.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolveWait();
              },
              { once: true },
            );
          });
        }
      }
    })();
  }

  /** Stops an active `startLongPolling()` loop cleanly. */
  async stopLongPolling(): Promise<void> {
    if (!this.pollingAbort) {
      return;
    }
    this.pollingAbort.abort();
    const loop = this.pollingLoopPromise;
    this.pollingAbort = null;
    this.pollingLoopPromise = null;
    if (loop) {
      await loop.catch(() => {});
    }
  }

  async start(_gateway: GatewayHandle): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.transport.startPolling) {
      await this.transport.startPolling((update) => this.handleUpdate(update));
    }
  }

  async stop(): Promise<void> {
    await this.stopLongPolling();
    if (!this.started) return;
    this.started = false;
    if (this.transport.stopPolling) {
      await this.transport.stopPolling();
    }
  }

  onInboundMessage(handler: InboundMessageHandler): Unsubscribe {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  /** Processes an incoming Telegram Update (from webhook or polling) and forwards to Gateway. */
  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (
      typeof update.update_id === "number" &&
      update.update_id >= this.lastUpdateOffset
    ) {
      this.advanceUpdateOffset(update.update_id + 1);
    }

    if (update.callback_query) {
      const cq = update.callback_query;
      if (cq.from?.is_bot || typeof cq.data !== "string" || !cq.data.trim()) {
        return;
      }
      const chatId =
        cq.message?.chat?.id !== undefined
          ? String(cq.message.chat.id)
          : String(cq.from.id);
      const chatType = cq.message?.chat?.type ?? "private";
      const peerId =
        chatType === "private" && cq.message?.chat?.id !== undefined
          ? String(cq.message.chat.id)
          : String(cq.from?.id ?? chatId);
      this.peerChats.set(peerId, chatId);

      const inbound: InboundMessage = {
        channel: "telegram",
        peerId,
        text: cq.data,
        messageId: String(cq.id),
        threadId:
          cq.message?.message_thread_id !== undefined
            ? String(cq.message.message_thread_id)
            : undefined,
        timestamp: cq.message?.date ? cq.message.date * 1000 : Date.now(),
        metadata: {
          chatId,
          chatType,
          fromId: cq.from ? String(cq.from.id) : undefined,
          username: cq.from?.username,
          callbackQueryId: cq.id,
        },
      };

      for (const handler of this.handlers) {
        await handler(inbound);
      }
      return;
    }

    const msg = update.message;
    if (!msg || !msg.text || msg.from?.is_bot) return;

    const chatId = String(msg.chat.id);
    const peerId =
      msg.chat.type === "private"
        ? chatId
        : String(msg.from?.id ?? msg.chat.id);
    this.peerChats.set(peerId, chatId);

    const inbound: InboundMessage = {
      channel: "telegram",
      peerId,
      text: msg.text,
      messageId: String(msg.message_id),
      threadId:
        msg.message_thread_id !== undefined
          ? String(msg.message_thread_id)
          : undefined,
      timestamp: msg.date ? msg.date * 1000 : Date.now(),
      metadata: {
        chatId,
        chatType: msg.chat.type,
        fromId: msg.from ? String(msg.from.id) : undefined,
        username: msg.from?.username,
      },
    };

    for (const handler of this.handlers) {
      await handler(inbound);
    }
  }

  async sendMessage(target: OutboundTarget, chunk: OutboundChunk): Promise<void> {
    const text = formatOutboundChunk(chunk);
    if (!text) return;

    const chatId =
      (typeof target.metadata?.chatId === "string"
        ? target.metadata.chatId
        : undefined) ??
      this.peerChats.get(target.peerId) ??
      target.peerId;

    await this.chunker.stream(text, async (piece, index) => {
      await this.transport.sendMessage({
        chatId,
        text: piece,
        replyToMessageId: index === 0 ? target.replyToMessageId : undefined,
        messageThreadId: target.threadId,
      });
    });
  }
}

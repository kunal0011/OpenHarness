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

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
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
  /** Injectable transport for custom SDKs (e.g. grammY) or deterministic unit tests. */
  transport?: TelegramTransport;
  /** Override max chunk length (default: 4096). */
  maxChunkLength?: number;
}

function createFetchTelegramTransport(
  botToken: string,
  apiBaseUrl: string,
): TelegramTransport {
  const base = apiBaseUrl.replace(/\/+$/, "");
  return {
    async sendMessage(payload: TelegramOutboundPayload): Promise<void> {
      const res = await fetch(`${base}/bot${botToken}/sendMessage`, {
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
  private readonly handlers = new Set<InboundMessageHandler>();
  private started = false;

  constructor(options: TelegramAdapterOptions = {}) {
    this.id = options.id ?? "telegram";
    this.chunker = new ChunkedStreamer(
      options.maxChunkLength ?? PLATFORM_CHAR_LIMITS.telegram,
    );

    if (options.transport) {
      this.transport = options.transport;
    } else if (options.botToken) {
      this.transport = createFetchTelegramTransport(
        options.botToken,
        options.apiBaseUrl ?? "https://api.telegram.org",
      );
    } else {
      throw new Error(
        "TelegramAdapter requires either a transport or a botToken",
      );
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
    const msg = update.message;
    if (!msg || !msg.text || msg.from?.is_bot) return;

    const peerId = String(msg.chat.id);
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

    await this.chunker.stream(text, async (piece, index) => {
      await this.transport.sendMessage({
        chatId: target.peerId,
        text: piece,
        replyToMessageId: index === 0 ? target.replyToMessageId : undefined,
        messageThreadId: target.threadId,
      });
    });
  }
}

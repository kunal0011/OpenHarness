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
  /** Override max chunk length (default: 4000). */
  maxChunkLength?: number;
}

function createFetchSlackTransport(
  botToken: string,
  apiBaseUrl: string,
): SlackTransport {
  const base = apiBaseUrl.replace(/\/+$/, "");
  return {
    async postMessage(payload: SlackOutboundPayload): Promise<void> {
      const res = await fetch(`${base}/chat.postMessage`, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${botToken}`,
        },
        body: JSON.stringify({
          channel: payload.channel,
          text: payload.text,
          ...(payload.threadTs ? { thread_ts: payload.threadTs } : {}),
        }),
      });
      if (!res.ok) {
        throw new Error(`Slack chat.postMessage failed with HTTP ${res.status}`);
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
  private readonly handlers = new Set<InboundMessageHandler>();
  private readonly peerChannels = new Map<string, string>();
  private started = false;

  constructor(options: SlackAdapterOptions = {}) {
    this.id = options.id ?? "slack";
    this.chunker = new ChunkedStreamer(
      options.maxChunkLength ?? PLATFORM_CHAR_LIMITS.slack,
    );

    if (options.transport) {
      this.transport = options.transport;
    } else if (options.botToken) {
      this.transport = createFetchSlackTransport(
        options.botToken,
        options.apiBaseUrl ?? "https://slack.com/api",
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

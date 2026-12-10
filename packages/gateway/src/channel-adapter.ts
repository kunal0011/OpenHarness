import type {
  ChannelSource,
  EventBus,
  PermissionDecision,
  SessionId,
  Unsubscribe,
} from "@harness/core";
import type { PairingManager } from "./pairing";

/** Normalized inbound message delivered by a channel adapter to the Gateway. */
export interface InboundMessage {
  channel: ChannelSource;
  peerId: string;
  text: string;
  sessionId?: SessionId;
  messageId?: string;
  threadId?: string;
  timestamp?: number;
  metadata?: Record<string, unknown>;
}

/** Destination descriptor used when sending outbound chunks back through a channel adapter. */
export interface OutboundTarget {
  channel: ChannelSource;
  peerId: string;
  sessionId?: SessionId;
  threadId?: string;
  replyToMessageId?: string;
  metadata?: Record<string, unknown>;
}

/** Structured outbound message chunk emitted by the Gateway to a channel adapter. */
export interface OutboundChunk {
  type: "text" | "delta" | "done" | "error" | "permission_request";
  text?: string;
  requestId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  reason?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

/** Outcome of dispatching an inbound channel message through the Gateway. */
export interface InboundDispatchResult {
  accepted: boolean;
  sessionId?: SessionId;
  pairingRequired?: boolean;
  pairingCode?: string;
  result?: unknown;
  error?: string;
}

/** Callback invoked by an adapter whenever an inbound message arrives. */
export type InboundMessageHandler = (
  message: InboundMessage,
) => void | Promise<void>;

/**
 * Minimal control-plane handle passed to {@link ChannelAdapter.start}
 * so adapters can route inbound turns, resolve permissions, and observe events.
 */
export interface GatewayHandle {
  readonly eventBus: EventBus;
  readonly pairing: PairingManager;
  handleInbound(message: InboundMessage): Promise<InboundDispatchResult>;
  resolvePermission(requestId: string, decision: PermissionDecision): boolean;
}

/**
 * Pluggable transport interface implemented by ACP, Web, Telegram, Slack,
 * Discord, WhatsApp, and custom channel adapters.
 */
export interface ChannelAdapter {
  readonly id: string;
  readonly name: string;
  readonly channel?: ChannelSource;
  start(gateway: GatewayHandle): Promise<void> | void;
  stop(): Promise<void> | void;
  sendMessage(
    target: OutboundTarget,
    chunk: OutboundChunk,
  ): Promise<void> | void;
  onInboundMessage(handler: InboundMessageHandler): Unsubscribe | void;
}

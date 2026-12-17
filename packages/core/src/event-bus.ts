import type {
  HarnessEvent,
  HarnessEventByType,
  HarnessEventEnvelopeV2,
  HarnessEventType,
  SessionId,
} from "./types";

/** Callback invoked when a subscribed event matches the filter. */
export type EventHandler<E extends HarnessEvent = HarnessEvent> = (
  event: E,
) => void | Promise<void>;

/** Removes a subscription when called; safe to invoke multiple times. */
export type Unsubscribe = () => void;

/** Structured filter matching events by type(s) and/or sessionId. */
export interface EventFilterObject<
  T extends HarnessEventType = HarnessEventType,
> {
  type?: "*" | T | readonly T[];
  sessionId?: SessionId;
}

/** Predicate or structured filter accepted by EventBus.subscribe. */
export type EventFilter<T extends HarnessEventType = HarnessEventType> =
  | "*"
  | T
  | EventFilterObject<T>
  | ((event: HarnessEvent) => boolean);

interface Subscription {
  id: number;
  predicate: (event: HarnessEvent) => boolean;
  handler: EventHandler<HarnessEvent>;
}

function compileFilter(filter: EventFilter): (event: HarnessEvent) => boolean {
  if (filter === "*") {
    return () => true;
  }

  if (typeof filter === "function") {
    return filter;
  }

  if (typeof filter === "string") {
    return (event) => event.type === filter;
  }

  const { type, sessionId } = filter;
  const typeSet = Array.isArray(type) ? new Set<HarnessEventType>(type) : null;

  return (event) => {
    if (sessionId !== undefined && event.sessionId !== sessionId) {
      return false;
    }

    if (type === undefined || type === "*") {
      return true;
    }

    if (typeSet !== null) {
      return typeSet.has(event.type);
    }

    return event.type === type;
  };
}

/** Options for {@link EventBus}. */
export interface EventBusOptions {
  /** Maximum per-session sequence counters retained in memory (LRU). Defaults to `10_000`. */
  maxSessionSeqEntries?: number;
  /** Optional error hook invoked when a subscriber throws synchronously or rejects. */
  onHandlerError?: (error: unknown, event: HarnessEvent) => void;
}

const DEFAULT_MAX_SESSION_SEQ_ENTRIES = 10_000;

/**
 * Transport-agnostic typed pub/sub bus for harness runtime events.
 * Supports wildcard, event-type, session-scoped, and predicate filtering,
 * and assigns atomic, monotonic, gap-free per-session `seq` numbers (`v: 2`).
 */
export class EventBus {
  private readonly subscriptions = new Map<number, Subscription>();
  private readonly seqBySession = new Map<SessionId, number>();
  private readonly maxSessionSeqEntries: number;
  private readonly onHandlerError?: (error: unknown, event: HarnessEvent) => void;
  private nextId = 1;

  constructor(options: EventBusOptions = {}) {
    this.maxSessionSeqEntries = Math.max(
      1,
      Math.floor(options.maxSessionSeqEntries ?? DEFAULT_MAX_SESSION_SEQ_ENTRIES),
    );
    this.onHandlerError = options.onHandlerError;
  }

  private setSessionSeq(sessionId: SessionId, seq: number): void {
    if (this.seqBySession.has(sessionId)) {
      this.seqBySession.delete(sessionId);
    }
    this.seqBySession.set(sessionId, seq);
    while (this.seqBySession.size > this.maxSessionSeqEntries) {
      const oldest = this.seqBySession.keys().next().value;
      if (oldest === undefined) break;
      this.seqBySession.delete(oldest);
    }
  }

  /**
   * Allocates and returns the next strictly increasing, gap-free sequence
   * number (`1, 2, 3...`) for `sessionId`.
   */
  nextSeq(sessionId: SessionId): number {
    const next = (this.seqBySession.get(sessionId) ?? 0) + 1;
    this.setSessionSeq(sessionId, next);
    return next;
  }

  /**
   * Returns the latest sequence number assigned for `sessionId` (0 if none).
   */
  getSeq(sessionId: SessionId): number {
    return this.seqBySession.get(sessionId) ?? 0;
  }

  /**
   * Hydrates the high-water sequence counter for `sessionId` (e.g. from SQLite
   * `MAX(seq)` on boot) so subsequent emissions continue monotonically.
   */
  hydrateSeq(sessionId: SessionId, maxSeq: number): void {
    if (!Number.isFinite(maxSeq) || maxSeq <= 0) {
      return;
    }
    const normalized = Math.floor(maxSeq);
    const current = this.seqBySession.get(sessionId) ?? 0;
    if (normalized > current) {
      this.setSessionSeq(sessionId, normalized);
    }
  }

  /**
   * Resets the sequence counter for `sessionId`, or for all sessions when omitted.
   */
  resetSeq(sessionId?: SessionId): void {
    if (sessionId === undefined) {
      this.seqBySession.clear();
      return;
    }
    this.seqBySession.delete(sessionId);
  }

  /**
   * Subscribe to all events via wildcard `"*"`.
   */
  subscribe(filter: "*", handler: EventHandler<HarnessEvent>): Unsubscribe;
  /**
   * Subscribe to a single event type with narrowed event payload typing.
   */
  subscribe<T extends HarnessEventType>(
    filter: T,
    handler: EventHandler<HarnessEventByType<T>>,
  ): Unsubscribe;
  /**
   * Subscribe using a filter object with a single event type.
   */
  subscribe<T extends HarnessEventType>(
    filter: { type: T; sessionId?: SessionId },
    handler: EventHandler<HarnessEventByType<T>>,
  ): Unsubscribe;
  /**
   * Subscribe using a filter object with an array of event types.
   */
  subscribe<T extends HarnessEventType>(
    filter: { type: readonly T[]; sessionId?: SessionId },
    handler: EventHandler<HarnessEventByType<T>>,
  ): Unsubscribe;
  /**
   * Subscribe using a generic filter object or predicate function.
   */
  subscribe(
    filter: EventFilterObject | ((event: HarnessEvent) => boolean),
    handler: EventHandler<HarnessEvent>,
  ): Unsubscribe;
  subscribe<T extends HarnessEventType>(
    filter: EventFilter<T>,
    handler: EventHandler<HarnessEventByType<T>> | EventHandler<HarnessEvent>,
  ): Unsubscribe {
    const id = this.nextId++;
    const predicate = compileFilter(filter as EventFilter);

    this.subscriptions.set(id, {
      id,
      predicate,
      handler: handler as EventHandler<HarnessEvent>,
    });

    return () => {
      this.subscriptions.delete(id);
    };
  }

  /**
   * Stamps `v: 2` and a monotonic per-session `seq` on `event` and emits it
   * synchronously to all currently matching subscribers.
   */
  emit<T extends HarnessEvent>(event: T): HarnessEventEnvelopeV2<T> {
    let seq: number;
    if (
      typeof event.seq === "number" &&
      Number.isFinite(event.seq) &&
      event.seq > 0
    ) {
      seq = Math.floor(event.seq);
      this.hydrateSeq(event.sessionId, seq);
    } else {
      seq = this.nextSeq(event.sessionId);
    }

    let envelope: HarnessEventEnvelopeV2<T>;
    if (Object.isExtensible(event) && !Object.isFrozen(event)) {
      const mutable = event as HarnessEventEnvelopeV2<T>;
      mutable.v = 2;
      mutable.seq = seq;
      envelope = mutable;
    } else {
      envelope = {
        ...event,
        v: 2,
        seq,
      } as HarnessEventEnvelopeV2<T>;
    }

    const snapshot = Array.from(this.subscriptions.values());
    for (const sub of snapshot) {
      if (!this.subscriptions.has(sub.id)) {
        continue;
      }
      try {
        if (sub.predicate(envelope)) {
          const result = sub.handler(envelope);
          if (
            result !== null &&
            result !== undefined &&
            typeof (result as Promise<unknown>).catch === "function"
          ) {
            (result as Promise<unknown>).catch((err) => {
              this.onHandlerError?.(err, envelope);
            });
          }
        }
      } catch (err) {
        this.onHandlerError?.(err, envelope);
      }
    }

    return envelope;
  }

  /**
   * Return the number of active subscriptions.
   */
  listenerCount(): number {
    return this.subscriptions.size;
  }

  /**
   * Remove all active subscriptions.
   */
  clear(): void {
    this.subscriptions.clear();
  }
}

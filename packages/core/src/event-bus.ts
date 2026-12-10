import type {
  HarnessEvent,
  HarnessEventByType,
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

/**
 * Transport-agnostic typed pub/sub bus for harness runtime events.
 * Supports wildcard, event-type, session-scoped, and predicate filtering.
 */
export class EventBus {
  private readonly subscriptions = new Map<number, Subscription>();
  private nextId = 1;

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
   * Emit an event synchronously to all currently matching subscribers.
   */
  emit<T extends HarnessEvent>(event: T): void {
    const snapshot = Array.from(this.subscriptions.values());
    for (const sub of snapshot) {
      if (!this.subscriptions.has(sub.id)) {
        continue;
      }
      if (sub.predicate(event)) {
        sub.handler(event);
      }
    }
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

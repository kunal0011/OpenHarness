import type { EventBus } from "./event-bus";
import type { SessionId } from "./types";

/** Queueing behavior when a task is submitted to a session lane. */
export type QueueMode = "steer" | "followUp" | "collect";

/** Metadata passed to a queued task upon execution. */
export interface LaneTaskContext {
  sessionKey: SessionId;
  mode: QueueMode;
  coalescedCount: number;
  payloads: unknown[];
}

/** Task function accepted by {@link LaneScheduler.enqueue}. */
export type LaneTask<T = unknown> = (context: LaneTaskContext) => T | Promise<T>;

/** Optional per-enqueue metadata. */
export interface EnqueueOptions {
  /** Arbitrary payload collected across coalesced bursts in `collect` mode or attached to drained tasks. */
  payload?: unknown;
}

/** Configuration options for {@link LaneScheduler}. */
export interface LaneSchedulerOptions {
  /** Maximum number of distinct sessions executing concurrently. Defaults to 4. */
  maxGlobalConcurrent?: number;
  /** Quiet-window duration (ms) for coalescing `collect` bursts. Defaults to 50. */
  debounceMs?: number;
  /** Maximum total queued (non-running) items per session before rejecting. Defaults to 1000. */
  maxQueueDepth?: number;
  /** Optional EventBus for emitting `session.queued` runtime events. */
  eventBus?: EventBus;
}

/** Drained task handle returned by `drainSteer` and `drainFollowUp`. */
export interface QueuedTask<T = unknown> {
  (): Promise<T>;
  readonly sessionKey: SessionId;
  readonly mode: QueueMode;
  readonly enqueuedAt: number;
  readonly payload?: unknown;
  run(): Promise<T>;
}

/** Snapshot of pending queue depths for a single session. */
export interface QueueDepth {
  steer: number;
  followUp: number;
  collect: number;
}

/** Error thrown when a session's pending queue exceeds `maxQueueDepth`. */
export class QueueOverflowError extends Error {
  readonly sessionKey: SessionId;
  readonly maxQueueDepth: number;

  constructor(sessionKey: SessionId, maxQueueDepth: number) {
    super(
      `Session "${sessionKey}" exceeded maxQueueDepth (${maxQueueDepth})`,
    );
    this.name = "QueueOverflowError";
    this.sessionKey = sessionKey;
    this.maxQueueDepth = maxQueueDepth;
  }
}

/** Error thrown for queued tasks rejected when the scheduler is disposed. */
export class LaneDisposedError extends Error {
  constructor(message = "LaneScheduler has been disposed") {
    super(message);
    this.name = "LaneDisposedError";
  }
}

interface InternalEntry<T = unknown> {
  sessionKey: SessionId;
  mode: QueueMode;
  enqueuedAt: number;
  payload?: unknown;
  executeOnce: () => Promise<T>;
  rejectExternal: (reason: unknown) => void;
  toQueuedTask: () => QueuedTask<T>;
}

interface CollectEntry<T = unknown> {
  task: LaneTask<T>;
  payload?: unknown;
  hasPayload: boolean;
  enqueuedAt: number;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

interface SessionLane {
  active: boolean;
  steerQueue: InternalEntry[];
  followUpQueue: InternalEntry[];
  collectBuffer: CollectEntry[];
  collectTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Per-session FIFO lane scheduler with a global concurrency semaphore,
 * mid-run `steer` / post-turn `followUp` queues, and debounced `collect` coalescing.
 */
export class LaneScheduler {
  private readonly maxGlobalConcurrent: number;
  private readonly debounceMs: number;
  private readonly maxQueueDepth: number;
  private readonly eventBus?: EventBus;

  private readonly lanes = new Map<SessionId, SessionLane>();
  private readonly globalWaiters: Array<{
    resolve: () => void;
    reject: (reason: unknown) => void;
  }> = [];
  private activeGlobal = 0;
  private disposed = false;

  constructor(options: LaneSchedulerOptions = {}) {
    const maxGlobalConcurrent = options.maxGlobalConcurrent ?? 4;
    const debounceMs = options.debounceMs ?? 50;
    const maxQueueDepth = options.maxQueueDepth ?? 1000;

    if (
      !Number.isFinite(maxGlobalConcurrent) ||
      !Number.isInteger(maxGlobalConcurrent) ||
      maxGlobalConcurrent < 1
    ) {
      throw new RangeError(
        `maxGlobalConcurrent must be a positive integer, got ${maxGlobalConcurrent}`,
      );
    }

    if (!Number.isFinite(debounceMs) || debounceMs < 0) {
      throw new RangeError(
        `debounceMs must be a non-negative finite number, got ${debounceMs}`,
      );
    }

    if (
      maxQueueDepth !== Number.POSITIVE_INFINITY &&
      (!Number.isFinite(maxQueueDepth) ||
        !Number.isInteger(maxQueueDepth) ||
        maxQueueDepth < 1)
    ) {
      throw new RangeError(
        `maxQueueDepth must be a positive integer or Infinity, got ${maxQueueDepth}`,
      );
    }

    this.maxGlobalConcurrent = maxGlobalConcurrent;
    this.debounceMs = debounceMs;
    this.maxQueueDepth = maxQueueDepth;
    this.eventBus = options.eventBus;
  }

  /**
   * Enqueue a task on `sessionKey` according to `mode`:
   * - `"followUp"` (default): runs immediately if idle, or waits FIFO until active turn completes.
   * - `"steer"`: runs immediately if idle, or queues into the mid-run steer queue when active.
   * - `"collect"`: buffers rapid bursts within `debounceMs` and coalesces into a single execution.
   */
  enqueue<T>(
    sessionKey: SessionId,
    task: LaneTask<T>,
    mode: QueueMode = "followUp",
    options?: EnqueueOptions,
  ): Promise<T> {
    if (!sessionKey) {
      return Promise.reject(new Error("sessionKey must be a non-empty string"));
    }
    if (this.disposed) {
      return Promise.reject(new LaneDisposedError());
    }

    const lane = this.getOrCreateLane(sessionKey);

    if (mode === "collect") {
      return this.enqueueCollect(sessionKey, lane, task, options);
    }

    if (!lane.active) {
      const entry = this.createEntry(sessionKey, mode, task, options?.payload, 1, []);
      lane.active = true;
      void this.runLoop(sessionKey, lane, entry.promiseEntry);
      return entry.promise;
    }

    if (this.totalQueuedDepth(lane) >= this.maxQueueDepth) {
      return Promise.reject(
        new QueueOverflowError(sessionKey, this.maxQueueDepth),
      );
    }

    const entry = this.createEntry(sessionKey, mode, task, options?.payload, 1, []);

    if (mode === "steer") {
      lane.steerQueue.push(entry.promiseEntry);
      this.emitQueued(sessionKey, "steer", lane.steerQueue.length);
    } else {
      lane.followUpQueue.push(entry.promiseEntry);
      this.emitQueued(sessionKey, "followUp", lane.followUpQueue.length);
    }

    return entry.promise;
  }

  /**
   * Drain and return all queued mid-run `steer` tasks for `sessionKey` in FIFO order.
   */
  drainSteer(sessionKey: SessionId): QueuedTask[] {
    const lane = this.lanes.get(sessionKey);
    if (!lane || lane.steerQueue.length === 0) {
      return [];
    }
    const items = lane.steerQueue.splice(0, lane.steerQueue.length);
    return items.map((item) => item.toQueuedTask());
  }

  /**
   * Drain and return all queued `followUp` tasks for `sessionKey` in FIFO order.
   */
  drainFollowUp(sessionKey: SessionId): QueuedTask[] {
    const lane = this.lanes.get(sessionKey);
    if (!lane || lane.followUpQueue.length === 0) {
      return [];
    }
    const items = lane.followUpQueue.splice(0, lane.followUpQueue.length);
    return items.map((item) => item.toQueuedTask());
  }

  /** Returns whether `sessionKey` currently has an active executing turn. */
  isActive(sessionKey: SessionId): boolean {
    return this.lanes.get(sessionKey)?.active ?? false;
  }

  /**
   * Schedules a wake task (e.g., from `NotificationQueue` on background task
   * completion) only if `sessionKey` is currently idle. Returns `null` if the
   * session already has an active turn or queued follow-ups.
   */
  scheduleIdleWake<T>(
    sessionKey: SessionId,
    task: LaneTask<T>,
  ): Promise<T> | null {
    if (this.disposed || this.isActive(sessionKey)) {
      return null;
    }
    const depth = this.getQueueDepth(sessionKey);
    if (depth.steer > 0 || depth.followUp > 0 || depth.collect > 0) {
      return null;
    }
    return this.enqueue(sessionKey, task, "followUp");
  }

  /** Returns the current pending queue depths for `sessionKey`. */
  getQueueDepth(sessionKey: SessionId): QueueDepth {
    const lane = this.lanes.get(sessionKey);
    if (!lane) {
      return { steer: 0, followUp: 0, collect: 0 };
    }
    return {
      steer: lane.steerQueue.length,
      followUp: lane.followUpQueue.length,
      collect: lane.collectBuffer.length,
    };
  }

  /** Returns the number of tasks currently holding a global concurrency slot. */
  getActiveGlobalCount(): number {
    return this.activeGlobal;
  }

  /**
   * Cancel pending debounce timers and reject all queued (not yet running) tasks.
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    const err = new LaneDisposedError();

    while (this.globalWaiters.length > 0) {
      const waiter = this.globalWaiters.shift();
      waiter?.reject(err);
    }

    for (const lane of this.lanes.values()) {
      if (lane.collectTimer !== null) {
        clearTimeout(lane.collectTimer);
        lane.collectTimer = null;
      }
      for (const item of lane.collectBuffer.splice(0)) {
        item.reject(err);
      }
      for (const item of lane.steerQueue.splice(0)) {
        item.rejectExternal(err);
      }
      for (const item of lane.followUpQueue.splice(0)) {
        item.rejectExternal(err);
      }
    }
    this.lanes.clear();
  }

  private getOrCreateLane(sessionKey: SessionId): SessionLane {
    let lane = this.lanes.get(sessionKey);
    if (!lane) {
      lane = {
        active: false,
        steerQueue: [],
        followUpQueue: [],
        collectBuffer: [],
        collectTimer: null,
      };
      this.lanes.set(sessionKey, lane);
    }
    return lane;
  }

  private totalQueuedDepth(lane: SessionLane): number {
    return (
      lane.steerQueue.length +
      lane.followUpQueue.length +
      lane.collectBuffer.length
    );
  }

  private enqueueCollect<T>(
    sessionKey: SessionId,
    lane: SessionLane,
    task: LaneTask<T>,
    options?: EnqueueOptions,
  ): Promise<T> {
    if (this.totalQueuedDepth(lane) >= this.maxQueueDepth) {
      return Promise.reject(
        new QueueOverflowError(sessionKey, this.maxQueueDepth),
      );
    }

    return new Promise<T>((resolve, reject) => {
      const entry: CollectEntry<T> = {
        task,
        payload: options?.payload,
        hasPayload: options !== undefined && "payload" in options && options.payload !== undefined,
        enqueuedAt: Date.now(),
        resolve,
        reject,
      };
      lane.collectBuffer.push(entry as CollectEntry<unknown>);
      this.emitQueued(sessionKey, "collect", lane.collectBuffer.length);

      if (lane.collectTimer !== null) {
        clearTimeout(lane.collectTimer);
      }

      lane.collectTimer = setTimeout(() => {
        lane.collectTimer = null;
        this.flushCollectBuffer(sessionKey, lane);
      }, this.debounceMs);
    });
  }

  private flushCollectBuffer(sessionKey: SessionId, lane: SessionLane): void {
    if (this.disposed || lane.collectBuffer.length === 0) {
      this.cleanupLaneIfIdle(sessionKey, lane);
      return;
    }

    const burst = lane.collectBuffer.splice(0, lane.collectBuffer.length);
    const latest = burst[burst.length - 1];
    if (!latest) {
      this.cleanupLaneIfIdle(sessionKey, lane);
      return;
    }

    const payloads: unknown[] = [];
    for (const item of burst) {
      if (item.hasPayload) {
        payloads.push(item.payload);
      }
    }

    const coalescedEntry = this.createCoalescedEntry(
      sessionKey,
      latest.task,
      latest.payload,
      burst.length,
      payloads,
      burst,
    );

    if (!lane.active) {
      lane.active = true;
      void this.runLoop(sessionKey, lane, coalescedEntry);
    } else {
      lane.followUpQueue.push(coalescedEntry);
    }
  }

  private createCoalescedEntry(
    sessionKey: SessionId,
    task: LaneTask<unknown>,
    payload: unknown,
    coalescedCount: number,
    payloads: unknown[],
    burst: CollectEntry[],
  ): InternalEntry<unknown> {
    const context: LaneTaskContext = {
      sessionKey,
      mode: "collect",
      coalescedCount,
      payloads,
    };
    const enqueuedAt = burst[0]?.enqueuedAt ?? Date.now();
    return this.buildInternalEntry(
      sessionKey,
      "collect",
      task,
      context,
      enqueuedAt,
      payload,
      (result) => {
        for (const item of burst) {
          item.resolve(result);
        }
      },
      (err) => {
        for (const item of burst) {
          item.reject(err);
        }
      },
    );
  }

  private createEntry<T>(
    sessionKey: SessionId,
    mode: QueueMode,
    task: LaneTask<T>,
    payload: unknown,
    coalescedCount: number,
    payloads: unknown[],
  ): { promise: Promise<T>; promiseEntry: InternalEntry<unknown> } {
    let resolveFn!: (value: T) => void;
    let rejectFn!: (reason: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const context: LaneTaskContext = {
      sessionKey,
      mode,
      coalescedCount,
      payloads,
    };
    const promiseEntry = this.buildInternalEntry(
      sessionKey,
      mode,
      task,
      context,
      Date.now(),
      payload,
      resolveFn,
      rejectFn,
    ) as InternalEntry<unknown>;

    return { promise, promiseEntry };
  }

  private buildInternalEntry<T>(
    sessionKey: SessionId,
    mode: QueueMode,
    task: LaneTask<T>,
    context: LaneTaskContext,
    enqueuedAt: number,
    payload: unknown,
    onResolve: (value: T) => void,
    onReject: (reason: unknown) => void,
  ): InternalEntry<T> {
    let executionPromise: Promise<T> | null = null;
    let settled = false;

    const executeOnce = (): Promise<T> => {
      if (executionPromise !== null) {
        return executionPromise;
      }
      executionPromise = (async () => {
        try {
          const result = await task(context);
          settled = true;
          onResolve(result);
          return result;
        } catch (err) {
          settled = true;
          onReject(err);
          throw err;
        }
      })();
      return executionPromise;
    };

    const rejectExternal = (reason: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      onReject(reason);
    };

    const toQueuedTask = (): QueuedTask<T> => {
      const fn = (() => executeOnce()) as QueuedTask<T>;
      return Object.assign(fn, {
        sessionKey,
        mode,
        enqueuedAt,
        payload,
        run: () => executeOnce(),
      });
    };

    return {
      sessionKey,
      mode,
      enqueuedAt,
      payload,
      executeOnce,
      rejectExternal,
      toQueuedTask,
    };
  }

  private async runLoop(
    sessionKey: SessionId,
    lane: SessionLane,
    initialEntry: InternalEntry,
  ): Promise<void> {
    let current: InternalEntry | undefined = initialEntry;

    while (current && !this.disposed) {
      let acquiredGlobal = false;
      try {
        await this.acquireGlobal();
        acquiredGlobal = true;
        if (this.disposed) {
          current.rejectExternal(new LaneDisposedError());
          break;
        }
        await current.executeOnce();
      } catch (err) {
        // Ensure entry rejects if acquireGlobal failed (no-op if executeOnce already settled)
        current.rejectExternal(err);
      } finally {
        if (acquiredGlobal) {
          this.releaseGlobal();
        }
      }

      if (this.disposed) {
        break;
      }

      // Un-drained steer messages take priority over followUp messages so none are lost
      current = lane.steerQueue.shift() ?? lane.followUpQueue.shift();
    }

    lane.active = false;
    this.cleanupLaneIfIdle(sessionKey, lane);
  }

  private acquireGlobal(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new LaneDisposedError());
    }
    if (this.activeGlobal < this.maxGlobalConcurrent) {
      this.activeGlobal++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.globalWaiters.push({ resolve, reject });
    });
  }

  private releaseGlobal(): void {
    this.activeGlobal = Math.max(0, this.activeGlobal - 1);
    while (
      this.activeGlobal < this.maxGlobalConcurrent &&
      this.globalWaiters.length > 0
    ) {
      const next = this.globalWaiters.shift();
      if (next) {
        this.activeGlobal++;
        next.resolve();
      }
    }
  }

  private cleanupLaneIfIdle(sessionKey: SessionId, lane: SessionLane): void {
    if (
      !lane.active &&
      lane.steerQueue.length === 0 &&
      lane.followUpQueue.length === 0 &&
      lane.collectBuffer.length === 0 &&
      lane.collectTimer === null
    ) {
      this.lanes.delete(sessionKey);
    }
  }

  private emitQueued(
    sessionId: SessionId,
    mode: QueueMode,
    queueDepth: number,
  ): void {
    this.eventBus?.emit({
      type: "session.queued",
      sessionId,
      mode,
      queueDepth,
      timestamp: Date.now(),
    });
  }
}

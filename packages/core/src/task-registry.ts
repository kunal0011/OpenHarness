import type { EventBus } from "./event-bus";
import type {
  MaybePromise,
  SessionId,
  TaskKind,
  TaskRecord,
  TaskStatus,
} from "./types";

export type { TaskKind, TaskRecord, TaskStatus };

/** Structural persistence interface matching `SqliteStore` and `StorageAdapter` task CRUD methods. */
export interface TaskStoreLike {
  upsertTask(task: TaskRecord): MaybePromise<TaskRecord>;
  getTask(id: string): MaybePromise<TaskRecord | null>;
  listTasks(filter?: {
    sessionId?: SessionId;
    kind?: TaskKind;
    status?: TaskStatus;
    limit?: number;
  }): MaybePromise<TaskRecord[]>;
  deleteTask?(id: string): MaybePromise<boolean>;
}

/** Input accepted when registering a newly started task. */
export interface RegisterTaskInput {
  id?: string;
  kind: TaskKind;
  sessionId: SessionId;
  title: string;
  command?: string;
  cwd?: string;
  pid?: number;
  pgid?: number;
  tty?: boolean;
  outputPath: string;
  bytesWritten?: number;
  startedAt?: number;
}

/** Partial task update accepted by {@link TaskRegistry.update}. */
export interface UpdateTaskPatch {
  status?: TaskStatus;
  pid?: number;
  pgid?: number;
  bytesWritten?: number;
  exitCode?: number | null;
  stalledReason?: string;
  endedAt?: number;
}

/** Entry enqueued into {@link NotificationQueue} for step-boundary injection or idle wake. */
export interface TaskNotificationEntry {
  id: string;
  dedupKey: string;
  sessionId: SessionId;
  taskId: string;
  kind: TaskKind;
  status: TaskStatus | "stalled";
  title: string;
  exitCode?: number | null;
  outputPath: string;
  tail?: string;
  stalledReason?: string;
  userCancelled?: boolean;
  createdAt: number;
}

/** Callback invoked when an idle session should be woken on background task completion. */
export type IdleWakeHandler = (
  sessionId: SessionId,
  formattedBlock: string,
  entries: readonly TaskNotificationEntry[],
) => void | Promise<void>;

/** Options for {@link NotificationQueue}. */
export interface NotificationQueueOptions {
  /** Whether idle sessions may be woken automatically when a background task finishes. Defaults to `false`. */
  wakeOnTaskComplete?: boolean;
  /** Predicate returning whether `sessionId` currently has an active turn running. */
  isSessionActive?: (sessionId: SessionId) => boolean;
  /** Handler invoked to schedule an idle wake turn (e.g. via `LaneScheduler`). */
  onIdleWake?: IdleWakeHandler;
  /** Maximum consecutive failure-driven auto-wakes per session before suppressing further auto-wakes. Defaults to `3`. */
  maxConsecutiveFailureWakes?: number;
  /** Maximum sessions retained in `seenKeys` deduplication map (LRU). Defaults to `2000`. */
  maxTrackedSessions?: number;
  /** Maximum deduplication keys retained per session. Defaults to `1000`. */
  maxSeenKeysPerSession?: number;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Formats a {@link TaskNotificationEntry} as a structured `<task-notification>`
 * tail block for step-boundary `<system-reminder>` injection (never mutating
 * the frozen session prefix).
 */
export function formatUnifiedTaskNotification(
  entry: TaskNotificationEntry,
): string {
  const attrs: string[] = [
    `taskId="${escapeXmlAttr(entry.taskId)}"`,
    `kind="${escapeXmlAttr(entry.kind)}"`,
    `status="${escapeXmlAttr(entry.status)}"`,
  ];
  if (entry.exitCode !== undefined && entry.exitCode !== null) {
    attrs.push(`exitCode="${entry.exitCode}"`);
  }
  if (entry.outputPath) {
    attrs.push(`outputPath="${escapeXmlAttr(entry.outputPath)}"`);
  }
  const bodyLines: string[] = [];
  if (entry.stalledReason) {
    bodyLines.push(
      `<stalled>${escapeXmlText(entry.stalledReason)}</stalled>`,
    );
  }
  if (entry.tail && entry.tail.trim().length > 0) {
    bodyLines.push(`<tail>${escapeXmlText(entry.tail.trim())}</tail>`);
  }
  if (bodyLines.length === 0) {
    return `<task-notification ${attrs.join(" ")} />`;
  }
  return [
    `<task-notification ${attrs.join(" ")}>`,
    ...bodyLines,
    `</task-notification>`,
  ].join("\n");
}

/**
 * Deduplicated per-session queue of background task notifications with bounded
 * idle wake-on-complete support and user-cancellation suppression.
 */
export class NotificationQueue {
  private readonly pendingBySession = new Map<
    SessionId,
    TaskNotificationEntry[]
  >();
  private readonly seenKeys = new Map<SessionId, Set<string>>();
  private readonly consecutiveFailureWakes = new Map<SessionId, number>();
  private readonly suppressedWakeSessions = new Set<SessionId>();
  private readonly wakeOnTaskComplete: boolean;
  private readonly isSessionActive?: (sessionId: SessionId) => boolean;
  private readonly onIdleWake?: IdleWakeHandler;
  private readonly maxConsecutiveFailureWakes: number;
  private readonly maxTrackedSessions: number;
  private readonly maxSeenKeysPerSession: number;

  constructor(options: NotificationQueueOptions = {}) {
    this.wakeOnTaskComplete = options.wakeOnTaskComplete ?? false;
    this.isSessionActive = options.isSessionActive;
    this.onIdleWake = options.onIdleWake;
    this.maxConsecutiveFailureWakes = options.maxConsecutiveFailureWakes ?? 3;
    this.maxTrackedSessions = Math.max(1, options.maxTrackedSessions ?? 2000);
    this.maxSeenKeysPerSession = Math.max(
      1,
      options.maxSeenKeysPerSession ?? 1000,
    );
  }

  /**
   * Suppresses automatic wake turns for `sessionId` (e.g. after a user-cancelled
   * `turn.completed(status="interrupted")` turn) until the user starts a new turn.
   */
  suppressAutoWake(sessionId: SessionId): void {
    this.suppressedWakeSessions.add(sessionId);
  }

  /** Re-enables automatic wake turns and resets failure-wake backoff for `sessionId`. */
  resetWakeSuppression(sessionId: SessionId): void {
    this.suppressedWakeSessions.delete(sessionId);
    this.consecutiveFailureWakes.delete(sessionId);
  }

  /**
   * Enqueues a task notification, deduplicating by `(taskId, status)`.
   * Returns `true` if newly enqueued, `false` if deduplicated.
   */
  enqueue(
    input: Omit<TaskNotificationEntry, "id" | "dedupKey" | "createdAt"> & {
      dedupKey?: string;
    },
  ): boolean {
    const dedupKey = input.dedupKey ?? `${input.taskId}:${input.status}`;
    let seen = this.seenKeys.get(input.sessionId);
    if (seen) {
      // Refresh LRU order
      this.seenKeys.delete(input.sessionId);
      this.seenKeys.set(input.sessionId, seen);
    } else {
      seen = new Set<string>();
      this.seenKeys.set(input.sessionId, seen);
      while (this.seenKeys.size > this.maxTrackedSessions) {
        const oldestSession = this.seenKeys.keys().next().value;
        if (oldestSession === undefined) break;
        this.seenKeys.delete(oldestSession);
      }
    }
    if (seen.has(dedupKey)) {
      return false;
    }
    seen.add(dedupKey);
    while (seen.size > this.maxSeenKeysPerSession) {
      const oldestKey = seen.values().next().value;
      if (oldestKey === undefined) break;
      seen.delete(oldestKey);
    }

    const entry: TaskNotificationEntry = {
      ...input,
      id: crypto.randomUUID(),
      dedupKey,
      createdAt: Date.now(),
    };

    const list = this.pendingBySession.get(input.sessionId);
    if (list) {
      list.push(entry);
    } else {
      this.pendingBySession.set(input.sessionId, [entry]);
    }

    this.maybeTriggerIdleWake(entry);
    return true;
  }

  /** Returns pending notification count for `sessionId`. */
  pendingCount(sessionId: SessionId): number {
    return this.pendingBySession.get(sessionId)?.length ?? 0;
  }

  /** Drains and returns all pending notifications for `sessionId`. */
  drain(sessionId: SessionId): TaskNotificationEntry[] {
    const list = this.pendingBySession.get(sessionId);
    if (!list || list.length === 0) {
      return [];
    }
    this.pendingBySession.delete(sessionId);
    return list;
  }

  /**
   * Drains pending notifications and formats them as a tail `<system-reminder>`
   * block suitable for step-boundary injection, or `null` if none pending.
   */
  drainFormattedBlock(sessionId: SessionId): string | null {
    const entries = this.drain(sessionId);
    if (entries.length === 0) {
      return null;
    }
    const body = entries.map(formatUnifiedTaskNotification).join("\n");
    return `<system-reminder>\n${body}\n</system-reminder>`;
  }

  /** Clears all pending notifications and dedup state for `sessionId`. */
  clearSession(sessionId: SessionId): void {
    this.pendingBySession.delete(sessionId);
    this.seenKeys.delete(sessionId);
    this.consecutiveFailureWakes.delete(sessionId);
    this.suppressedWakeSessions.delete(sessionId);
  }

  private maybeTriggerIdleWake(entry: TaskNotificationEntry): void {
    if (!this.wakeOnTaskComplete || !this.onIdleWake) {
      return;
    }
    if (entry.userCancelled || entry.status === "killed") {
      return;
    }
    if (this.suppressedWakeSessions.has(entry.sessionId)) {
      return;
    }
    if (this.isSessionActive?.(entry.sessionId)) {
      return;
    }

    const isFailure = entry.status === "failed" || entry.status === "lost";
    if (isFailure) {
      const nextCount =
        (this.consecutiveFailureWakes.get(entry.sessionId) ?? 0) + 1;
      if (nextCount > this.maxConsecutiveFailureWakes) {
        return;
      }
      this.consecutiveFailureWakes.set(entry.sessionId, nextCount);
    } else {
      this.consecutiveFailureWakes.set(entry.sessionId, 0);
    }

    const drained = this.drain(entry.sessionId);
    if (drained.length === 0) {
      return;
    }
    const requeueDrained = (): void => {
      const existing = this.pendingBySession.get(entry.sessionId);
      if (existing && existing.length > 0) {
        this.pendingBySession.set(entry.sessionId, [...drained, ...existing]);
      } else {
        this.pendingBySession.set(entry.sessionId, [...drained]);
      }
    };
    const formatted = `<system-reminder>\n${drained
      .map(formatUnifiedTaskNotification)
      .join("\n")}\n</system-reminder>`;
    try {
      void Promise.resolve(
        this.onIdleWake(entry.sessionId, formatted, drained),
      ).catch(() => {
        // Restore drained notifications so they are not dropped when idle wake rejects
        requeueDrained();
      });
    } catch {
      // Restore drained notifications on synchronous throw as well
      requeueDrained();
    }
  }
}

/** Callback used during boot reconciliation to verify and clean up stale orphan PIDs. */
export type OrphanProcessTerminator = (
  task: TaskRecord,
) => Promise<void> | void;

/** Options for {@link TaskRegistry}. */
export interface TaskRegistryOptions {
  store?: TaskStoreLike;
  eventBus?: EventBus;
  notificationQueue?: NotificationQueue;
  /** Optional custom orphan terminator used by `reconcileOnBoot`. */
  terminateOrphan?: OrphanProcessTerminator;
}

/**
 * Checks whether a POSIX PID is currently alive (best-effort, signal 0).
 */
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/**
 * Default safe orphan cleanup: verifies the process command line still looks
 * like a harness/shell subprocess before sending SIGTERM to its process group
 * so PID reuse after host reboot never kills an unrelated OS process.
 */
async function defaultTerminateOrphan(task: TaskRecord): Promise<void> {
  const pid = task.pid;
  const pgid = task.pgid ?? task.pid;
  if (!pid || !pgid || !isPidAlive(pid)) {
    return;
  }

  // Verify process identity via `ps` before signaling to guard against PID reuse.
  try {
    const proc = Bun.spawn(["ps", "-p", String(pid), "-o", "command="], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const [cmdOut, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      return;
    }
    const actualCmd = cmdOut.trim();
    if (!actualCmd) {
      return;
    }
    const expectedToken = task.command?.trim().split(/\s+/)[0];
    const matchesShellOrCommand =
      actualCmd.includes("bash") ||
      actualCmd.includes("sh") ||
      actualCmd.includes("bun") ||
      (expectedToken !== undefined &&
        expectedToken.length > 0 &&
        actualCmd.includes(expectedToken));
    if (!matchesShellOrCommand) {
      return;
    }
  } catch {
    return;
  }

  try {
    process.kill(-pgid, "SIGTERM");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") {
      return;
    }
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Ignore already exited
    }
  }
}

/**
 * Unified registry for all background tasks (`bash`, `subagent`, `cron`, `dream`),
 * backed by SQLite `tasks` table, emitting `task.*` lifecycle events and feeding
 * {@link NotificationQueue}.
 */
export class TaskRegistry {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly store?: TaskStoreLike;
  private readonly eventBus?: EventBus;
  readonly notificationQueue: NotificationQueue;
  private readonly terminateOrphan: OrphanProcessTerminator;

  constructor(options: TaskRegistryOptions = {}) {
    this.store = options.store;
    this.eventBus = options.eventBus;
    this.notificationQueue =
      options.notificationQueue ?? new NotificationQueue();
    this.terminateOrphan = options.terminateOrphan ?? defaultTerminateOrphan;
  }

  /** Registers a newly started task and emits `task.started`. */
  async register(input: RegisterTaskInput): Promise<TaskRecord> {
    const record: TaskRecord = {
      id: input.id ?? crypto.randomUUID(),
      kind: input.kind,
      sessionId: input.sessionId,
      title: input.title,
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      status: "running",
      ...(input.pid !== undefined ? { pid: input.pid } : {}),
      ...(input.pgid !== undefined ? { pgid: input.pgid } : {}),
      tty: input.tty ?? false,
      outputPath: input.outputPath,
      bytesWritten: input.bytesWritten ?? 0,
      startedAt: input.startedAt ?? Date.now(),
    };

    this.tasks.set(record.id, record);
    await this.store?.upsertTask(record);

    this.eventBus?.emit({
      type: "task.started",
      sessionId: record.sessionId,
      taskId: record.id,
      kind: record.kind,
      title: record.title,
      command: record.command,
      cwd: record.cwd,
      tty: record.tty,
      outputPath: record.outputPath,
      timestamp: record.startedAt,
    });

    return { ...record };
  }

  /** Updates mutable task metadata and emits `task.updated`. */
  async update(
    taskId: string,
    patch: UpdateTaskPatch,
  ): Promise<TaskRecord | null> {
    const existing = await this.getInternal(taskId);
    if (!existing) {
      return null;
    }
    const next: TaskRecord = {
      ...existing,
      ...patch,
    };
    this.tasks.set(taskId, next);
    await this.store?.upsertTask(next);

    this.eventBus?.emit({
      type: "task.updated",
      sessionId: next.sessionId,
      taskId: next.id,
      kind: next.kind,
      status: next.status,
      bytesWritten: next.bytesWritten,
      stalledReason: next.stalledReason,
      timestamp: Date.now(),
    });

    return { ...next };
  }

  /** Flags a running task as stalled on an interactive prompt and enqueues a notification. */
  async markStalled(
    taskId: string,
    reason: string,
    tail?: string,
  ): Promise<TaskRecord | null> {
    const updated = await this.update(taskId, { stalledReason: reason });
    if (!updated) {
      return null;
    }
    this.notificationQueue.enqueue({
      sessionId: updated.sessionId,
      taskId: updated.id,
      kind: updated.kind,
      status: "stalled",
      title: updated.title,
      outputPath: updated.outputPath,
      stalledReason: reason,
      tail,
    });
    return updated;
  }

  /** Transitions a task to a terminal status (`completed` | `failed` | `killed` | `lost`). */
  async finish(
    taskId: string,
    status: Exclude<TaskStatus, "running">,
    details?: {
      exitCode?: number | null;
      bytesWritten?: number;
      tail?: string;
      notify?: boolean;
      userCancelled?: boolean;
    },
  ): Promise<TaskRecord | null> {
    const existing = await this.getInternal(taskId);
    if (!existing) {
      return null;
    }
    const endedAt = Date.now();
    const next: TaskRecord = {
      ...existing,
      status,
      ...(details?.exitCode !== undefined
        ? { exitCode: details.exitCode }
        : {}),
      ...(details?.bytesWritten !== undefined
        ? { bytesWritten: details.bytesWritten }
        : {}),
      endedAt,
    };
    this.tasks.set(taskId, next);
    await this.store?.upsertTask(next);

    this.eventBus?.emit({
      type: "task.completed",
      sessionId: next.sessionId,
      taskId: next.id,
      kind: next.kind,
      status,
      title: next.title,
      exitCode: next.exitCode,
      outputPath: next.outputPath,
      tail: details?.tail,
      timestamp: endedAt,
    });

    if (details?.notify !== false) {
      this.notificationQueue.enqueue({
        sessionId: next.sessionId,
        taskId: next.id,
        kind: next.kind,
        status,
        title: next.title,
        exitCode: next.exitCode,
        outputPath: next.outputPath,
        tail: details?.tail,
        userCancelled: details?.userCancelled ?? status === "killed",
      });
    }

    return { ...next };
  }

  /** Looks up a task by ID (checking memory cache then persistent store). */
  async get(taskId: string): Promise<TaskRecord | null> {
    const found = await this.getInternal(taskId);
    return found ? { ...found } : null;
  }

  /** Lists tasks filtered optionally by `sessionId`, `kind`, `status`, and `limit`. */
  async list(filter?: {
    sessionId?: SessionId;
    kind?: TaskKind;
    status?: TaskStatus;
    limit?: number;
  }): Promise<TaskRecord[]> {
    if (this.store) {
      return await this.store.listTasks(filter);
    }
    const results: TaskRecord[] = [];
    for (const record of this.tasks.values()) {
      if (filter?.sessionId && record.sessionId !== filter.sessionId) {
        continue;
      }
      if (filter?.kind && record.kind !== filter.kind) {
        continue;
      }
      if (filter?.status && record.status !== filter.status) {
        continue;
      }
      results.push({ ...record });
    }
    results.sort((a, b) => b.startedAt - a.startedAt);
    return filter?.limit !== undefined
      ? results.slice(0, Math.max(0, filter.limit))
      : results;
  }

  /**
   * Scans persisted tasks with `status === "running"` on daemon boot, safely
   * terminates any surviving orphan process groups, and marks them `"lost"`
   * while preserving `outputPath` so partial logs remain readable.
   */
  async reconcileOnBoot(): Promise<TaskRecord[]> {
    const runningTasks = this.store
      ? await this.store.listTasks({ status: "running" })
      : await this.list({ status: "running" });

    const reconciled: TaskRecord[] = [];
    for (const task of runningTasks) {
      this.tasks.set(task.id, task);
      if (task.pid !== undefined || task.pgid !== undefined) {
        await Promise.resolve(this.terminateOrphan(task)).catch(() => {
          // Best-effort cleanup
        });
      }
      const updated = await this.finish(task.id, "lost", {
        notify: false,
      });
      if (updated) {
        reconciled.push(updated);
      }
    }
    return reconciled;
  }

  private async getInternal(taskId: string): Promise<TaskRecord | null> {
    const cached = this.tasks.get(taskId);
    if (cached) {
      return cached;
    }
    const fromStore = this.store ? await this.store.getTask(taskId) : null;
    if (fromStore) {
      this.tasks.set(taskId, fromStore);
    }
    return fromStore;
  }
}

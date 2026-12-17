import { randomUUID } from "node:crypto";
import type {
  AgentEngine,
  EventBus,
  LaneScheduler,
  MaybePromise,
  SessionId,
  TaskRegistry,
} from "@harness/core";
import type { CronJobRecord, StorageAdapter, UpsertCronJobInput } from "@harness/storage";

/** Structural persistence contract matching `SqliteStore` / `StorageAdapter` cron job methods. */
export interface CronJobStoreLike {
  upsertCronJob(input: UpsertCronJobInput): MaybePromise<CronJobRecord>;
  listCronJobs(enabledOnly?: boolean): MaybePromise<CronJobRecord[]>;
  deleteCronJob(id: string): MaybePromise<boolean>;
  tryAcquireCronLock?(
    jobId: string,
    ownerId: string,
    ttlMs: number,
  ): MaybePromise<boolean>;
}

/** Definition of a scheduled job managed by {@link CronScheduler}. */
export interface CronJobDefinition {
  id: string;
  name?: string;
  /** Standard 5-field cron expression (`minute hour dayOfMonth month dayOfWeek`). */
  schedule?: string;
  /** Interval schedule in milliseconds (alternative to 5-field `schedule`). */
  intervalMs?: number;
  /** Target session ID for wakeup turns. Defaults to `cron:<id>`. */
  sessionId?: SessionId;
  /** Prompt delivered when waking up the agent. */
  prompt: string;
  /**
   * When `true`, enables deterministic no-agent mode: runs `preCheck` first and
   * skips waking the LLM when `preCheck()` returns `false` (or when no `preCheck` is provided).
   */
  noAgent?: boolean;
  /** Deterministic pre-check predicate evaluated before waking the LLM. */
  preCheck?: () => boolean | Promise<boolean>;
  /** Optional deterministic callback executed instead of waking an LLM agent. */
  onTrigger?: (context: CronWakeupContext) => unknown | Promise<unknown>;
  /** Whether the job is active. Defaults to `true`. */
  enabled?: boolean;
  metadata?: Record<string, unknown>;
}

/** Context passed to custom wakeup handlers when a cron job fires. */
export interface CronWakeupContext {
  jobId: string;
  sessionId: SessionId;
  prompt: string;
  triggeredAt: number;
  metadata?: Record<string, unknown>;
}

/** Outcome of a single cron job trigger evaluation. */
export interface CronRunResult {
  jobId: string;
  triggeredAt: number;
  skipped: boolean;
  reason?: "disabled" | "precheck_false" | "no_agent" | "locked" | "error";
  result?: unknown;
  error?: string;
}

export interface CronSchedulerOptions {
  laneScheduler?: LaneScheduler;
  agentEngine?: Pick<AgentEngine, "runTurn">;
  onWakeup?: (context: CronWakeupContext) => unknown | Promise<unknown>;
  eventBus?: EventBus;
  /** Optional SQLite store or `StorageAdapter` for persisting cron jobs and locks across restarts. */
  store?: CronJobStoreLike | StorageAdapter;
  /** Optional TaskRegistry for recording cron execution runs (`kind: "cron"`). */
  taskRegistry?: TaskRegistry;
  /** Polling cadence for 5-field cron schedules in milliseconds. Defaults to 30000ms. */
  tickMs?: number;
  /** Replica owner ID used for `tryAcquireCronLock` distributed locking. */
  lockOwnerId?: string;
  /** Lock TTL in milliseconds for `tryAcquireCronLock`. Defaults to 60000ms. */
  lockTtlMs?: number;
  /** Clock provider (defaults to `() => new Date()`). */
  now?: () => Date;
}

function matchCronField(
  field: string,
  value: number,
  min: number,
  max: number,
): boolean {
  const parts = field.split(",");
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;

    const [rangePart, stepPart] = part.split("/");
    const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      continue;
    }

    if (rangePart === "*" || rangePart === undefined) {
      if ((value - min) % step === 0) {
        return true;
      }
      continue;
    }

    if (rangePart.includes("-")) {
      const [startStr, endStr] = rangePart.split("-");
      const start = Number.parseInt(startStr ?? "", 10);
      const end = Number.parseInt(endStr ?? "", 10);
      if (
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= min &&
        end <= max &&
        value >= start &&
        value <= end &&
        (value - start) % step === 0
      ) {
        return true;
      }
      continue;
    }

    const exact = Number.parseInt(rangePart, 10);
    if (Number.isInteger(exact) && exact >= min && exact <= max) {
      if (stepPart !== undefined) {
        if (value >= exact && (value - exact) % step === 0) {
          return true;
        }
      } else if (value === exact) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Evaluates whether a standard 5-field cron expression
 * (`minute hour dayOfMonth month dayOfWeek`) matches `date`.
 */
export function matchesCronExpression(expression: string, date: Date): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid 5-field cron expression "${expression}": expected 5 fields, got ${fields.length}`,
    );
  }

  const [minuteField, hourField, domField, monthField, dowField] = fields;
  if (!minuteField || !hourField || !domField || !monthField || !dowField) {
    return false;
  }

  const minute = date.getMinutes();
  const hour = date.getHours();
  const dayOfMonth = date.getDate();
  const month = date.getMonth() + 1; // 1-12
  const dayOfWeek = date.getDay(); // 0-6 (Sunday = 0)

  return (
    matchCronField(minuteField, minute, 0, 59) &&
    matchCronField(hourField, hour, 0, 23) &&
    matchCronField(domField, dayOfMonth, 1, 31) &&
    matchCronField(monthField, month, 1, 12) &&
    matchCronField(dowField, dayOfWeek, 0, 6)
  );
}

function minuteStamp(date: Date): number {
  return Math.floor(date.getTime() / 60_000);
}

/**
 * Deterministic cron and interval scheduler with zero-cost `preCheck` gating
 * (`noAgent: true`) and wakeup routing through {@link LaneScheduler} / {@link AgentEngine}.
 */
export class CronScheduler {
  private readonly laneScheduler?: LaneScheduler;
  private readonly agentEngine?: Pick<AgentEngine, "runTurn">;
  private readonly onWakeup?: (
    context: CronWakeupContext,
  ) => unknown | Promise<unknown>;
  private readonly eventBus?: EventBus;
  private readonly store?: CronJobStoreLike;
  private readonly taskRegistry?: TaskRegistry;
  private readonly tickMs: number;
  private readonly lockOwnerId: string;
  private readonly lockTtlMs: number;
  private readonly now: () => Date;

  private readonly jobs = new Map<string, CronJobDefinition>();
  private readonly intervalTimers = new Map<
    string,
    ReturnType<typeof setInterval>
  >();
  private readonly lastFiredMinute = new Map<string, number>();
  private readonly runningJobs = new Set<string>();
  private cronTickTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(options: CronSchedulerOptions = {}) {
    this.laneScheduler = options.laneScheduler;
    this.agentEngine = options.agentEngine;
    this.onWakeup = options.onWakeup;
    this.eventBus = options.eventBus;
    this.store = options.store;
    this.taskRegistry = options.taskRegistry;
    this.tickMs = options.tickMs ?? 30_000;
    this.lockOwnerId = options.lockOwnerId ?? `cron-${randomUUID()}`;
    this.lockTtlMs = options.lockTtlMs ?? 60_000;
    this.now = options.now ?? (() => new Date());
    if (this.store) {
      this.hydrateFromStore();
    }
  }

  private applyHydratedRecords(records: CronJobRecord[]): number {
    let loaded = 0;
    for (const rec of records) {
      if (this.jobs.has(rec.id)) continue;
      const meta = (rec.metadata ?? {}) as Record<string, unknown>;
      const intervalMs =
        typeof meta.intervalMs === "number" && meta.intervalMs > 0
          ? meta.intervalMs
          : undefined;
      const schedule =
        rec.schedule && rec.schedule.startsWith("interval:")
          ? undefined
          : rec.schedule || undefined;
      if (!schedule && !intervalMs) continue;
      // Preserve noAgent across restarts (also fail-closed if job had an unserializable preCheck)
      const persistedNoAgent =
        meta.noAgent === true || meta.hasPreCheck === true;
      this.jobs.set(rec.id, {
        id: rec.id,
        name: rec.name,
        schedule,
        intervalMs,
        sessionId: rec.sessionId ?? undefined,
        prompt: rec.prompt,
        ...(persistedNoAgent ? { noAgent: true } : {}),
        enabled: rec.enabled,
        metadata: rec.metadata ?? undefined,
      });
      loaded += 1;
    }
    return loaded;
  }

  /** Synchronously hydrates persisted cron jobs when backed by a synchronous store (e.g. `SqliteStore`). */
  hydrateFromStore(): number {
    if (!this.store) return 0;
    const maybeRecords = this.store.listCronJobs(false);
    if (
      maybeRecords &&
      typeof (maybeRecords as Promise<unknown>).then === "function"
    ) {
      return 0;
    }
    return this.applyHydratedRecords(maybeRecords as CronJobRecord[]);
  }

  /** Asynchronously hydrates persisted cron jobs from `SqliteStore` or `StorageAdapter`. */
  async hydrateFromStoreAsync(): Promise<number> {
    if (!this.store) return 0;
    const records = await this.store.listCronJobs(false);
    return this.applyHydratedRecords(records);
  }

  private buildPersistedMetadata(job: CronJobDefinition): Record<string, unknown> {
    return {
      ...(job.metadata ?? {}),
      ...(job.intervalMs !== undefined ? { intervalMs: job.intervalMs } : {}),
      ...(job.noAgent !== undefined ? { noAgent: job.noAgent } : {}),
      ...(job.preCheck ? { hasPreCheck: true } : {}),
      ...(job.onTrigger ? { hasOnTrigger: true } : {}),
    };
  }

  /** Registers or replaces a cron/interval job definition. */
  register(job: CronJobDefinition): void {
    if (!job.id) {
      throw new Error("CronJobDefinition.id must be non-empty");
    }
    if (!job.schedule && (job.intervalMs === undefined || job.intervalMs <= 0)) {
      throw new Error(
        `Cron job "${job.id}" must specify either a 5-field schedule or a positive intervalMs`,
      );
    }
    if (job.schedule) {
      // Validate syntax eagerly on registration
      matchesCronExpression(job.schedule, this.now());
    }

    // Clear existing interval timer if replacing a job
    this.clearIntervalTimer(job.id);
    const normalized: CronJobDefinition = { ...job, enabled: job.enabled ?? true };
    this.jobs.set(job.id, normalized);

    if (this.store) {
      void Promise.resolve(
        this.store.upsertCronJob({
          id: normalized.id,
          name: normalized.name ?? normalized.id,
          schedule:
            normalized.schedule ?? `interval:${normalized.intervalMs ?? 60000}`,
          prompt: normalized.prompt,
          sessionId: normalized.sessionId ?? null,
          enabled: normalized.enabled,
          metadata: this.buildPersistedMetadata(normalized),
        }),
      ).catch(() => {});
    }

    if (this.running && job.intervalMs !== undefined && job.intervalMs > 0) {
      this.startIntervalJob(job.id, job.intervalMs);
    }
  }

  /** Unregisters a job and stops its interval timer if active. */
  unregister(jobId: string): boolean {
    this.clearIntervalTimer(jobId);
    this.lastFiredMinute.delete(jobId);
    if (this.store) {
      void Promise.resolve(this.store.deleteCronJob(jobId)).catch(() => {});
    }
    return this.jobs.delete(jobId);
  }

  getJob(jobId: string): CronJobDefinition | undefined {
    const job = this.jobs.get(jobId);
    return job ? { ...job } : undefined;
  }

  listJobs(): CronJobDefinition[] {
    return Array.from(this.jobs.values()).map((j) => ({ ...j }));
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Starts interval timers and the 5-field cron tick loop. */
  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;

    for (const job of this.jobs.values()) {
      if (job.intervalMs !== undefined && job.intervalMs > 0) {
        this.startIntervalJob(job.id, job.intervalMs);
      }
    }

    this.cronTickTimer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
  }

  /** Stops all active timers cleanly. */
  stop(): void {
    if (!this.running) {
      return;
    }
    this.running = false;

    if (this.cronTickTimer !== null) {
      clearInterval(this.cronTickTimer);
      this.cronTickTimer = null;
    }

    for (const timer of this.intervalTimers.values()) {
      clearInterval(timer);
    }
    this.intervalTimers.clear();
  }

  /**
   * Evaluates all 5-field cron jobs against `date` (defaults to `now()`),
   * deduplicating executions within the same minute.
   */
  async tick(date: Date = this.now()): Promise<CronRunResult[]> {
    const stamp = minuteStamp(date);
    const results: CronRunResult[] = [];

    for (const job of this.jobs.values()) {
      if (!job.schedule || job.enabled === false) {
        continue;
      }
      if (this.lastFiredMinute.get(job.id) === stamp) {
        continue;
      }
      if (matchesCronExpression(job.schedule, date)) {
        this.lastFiredMinute.set(job.id, stamp);
        results.push(await this.triggerNow(job.id));
      }
    }

    return results;
  }

  /**
   * Immediately evaluates a registered job:
   * 1. Runs deterministic `preCheck()` if defined — skips waking the LLM when `false`.
   * 2. If `noAgent: true` without a `preCheck`, skips waking the LLM.
   * 3. Otherwise routes wakeup through `LaneScheduler` -> `onWakeup` / `AgentEngine.runTurn`.
   */
  async triggerNow(jobId: string): Promise<CronRunResult> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown cron job "${jobId}"`);
    }

    const triggeredAt = this.now().getTime();
    if (job.enabled === false) {
      return { jobId, triggeredAt, skipped: true, reason: "disabled" };
    }

    if (this.runningJobs.has(jobId)) {
      return { jobId, triggeredAt, skipped: true, reason: "locked" };
    }
    if (this.store?.tryAcquireCronLock) {
      const acquired = await this.store.tryAcquireCronLock(
        jobId,
        this.lockOwnerId,
        this.lockTtlMs,
      );
      if (!acquired) {
        return { jobId, triggeredAt, skipped: true, reason: "locked" };
      }
    }

    this.runningJobs.add(jobId);
    try {
      if (job.preCheck) {
        const shouldWake = await job.preCheck();
        if (!shouldWake) {
          return {
            jobId,
            triggeredAt,
            skipped: true,
            reason: "precheck_false",
          };
        }
      } else if (job.noAgent) {
        return {
          jobId,
          triggeredAt,
          skipped: true,
          reason: "no_agent",
        };
      }

      const sessionId: SessionId = job.sessionId ?? `cron:${job.id}`;
      const context: CronWakeupContext = {
        jobId: job.id,
        sessionId,
        prompt: job.prompt,
        triggeredAt,
        metadata: job.metadata,
      };

      const taskRecord = await this.taskRegistry?.register({
        kind: "cron",
        sessionId,
        title: job.name ?? `cron:${job.id}`,
        command: job.schedule ?? `interval:${job.intervalMs ?? 0}`,
        tty: false,
        outputPath: `cron:${job.id}`,
      });

      const executeWakeup = async (): Promise<unknown> => {
        if (job.onTrigger) {
          return job.onTrigger(context);
        }
        if (this.onWakeup) {
          return this.onWakeup(context);
        }
        if (this.agentEngine) {
          return this.agentEngine.runTurn(sessionId, job.prompt, {
            channel: "cron",
            bypassLane: Boolean(this.laneScheduler),
          });
        }
        return undefined;
      };

      try {
        const result = this.laneScheduler
          ? await this.laneScheduler.enqueue(sessionId, executeWakeup, "followUp")
          : await executeWakeup();

        if (taskRecord) {
          await this.taskRegistry?.finish(taskRecord.id, "completed", { exitCode: 0 });
        }
        if (this.store) {
          await this.store.upsertCronJob({
            id: job.id,
            name: job.name ?? job.id,
            schedule: job.schedule ?? `interval:${job.intervalMs ?? 60000}`,
            prompt: job.prompt,
            sessionId: job.sessionId ?? null,
            enabled: job.enabled,
            lastRunAt: triggeredAt,
            metadata: this.buildPersistedMetadata(job),
          });
        }

        return {
          jobId,
          triggeredAt,
          skipped: false,
          result,
        };
      } catch (innerErr) {
        if (taskRecord) {
          await this.taskRegistry?.finish(taskRecord.id, "failed", { exitCode: 1 });
        }
        throw innerErr;
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.eventBus?.emit({
        type: "error",
        sessionId: job.sessionId ?? `cron:${job.id}`,
        message: `Cron job "${job.id}" failed: ${errorMessage}`,
        code: "CRON_EXECUTION_ERROR",
        recoverable: true,
        timestamp: Date.now(),
      });
      return {
        jobId,
        triggeredAt,
        skipped: false,
        reason: "error",
        error: errorMessage,
      };
    } finally {
      this.runningJobs.delete(jobId);
    }
  }

  private startIntervalJob(jobId: string, intervalMs: number): void {
    const timer = setInterval(() => {
      void this.triggerNow(jobId);
    }, intervalMs);
    this.intervalTimers.set(jobId, timer);
  }

  private clearIntervalTimer(jobId: string): void {
    const existing = this.intervalTimers.get(jobId);
    if (existing !== undefined) {
      clearInterval(existing);
      this.intervalTimers.delete(jobId);
    }
  }
}

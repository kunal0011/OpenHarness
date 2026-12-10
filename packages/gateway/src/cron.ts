import type {
  AgentEngine,
  EventBus,
  LaneScheduler,
  SessionId,
} from "@harness/core";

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
  reason?: "disabled" | "precheck_false" | "no_agent" | "error";
  result?: unknown;
  error?: string;
}

export interface CronSchedulerOptions {
  laneScheduler?: LaneScheduler;
  agentEngine?: Pick<AgentEngine, "runTurn">;
  onWakeup?: (context: CronWakeupContext) => unknown | Promise<unknown>;
  eventBus?: EventBus;
  /** Polling cadence for 5-field cron schedules in milliseconds. Defaults to 30000ms. */
  tickMs?: number;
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
  private readonly tickMs: number;
  private readonly now: () => Date;

  private readonly jobs = new Map<string, CronJobDefinition>();
  private readonly intervalTimers = new Map<
    string,
    ReturnType<typeof setInterval>
  >();
  private readonly lastFiredMinute = new Map<string, number>();
  private cronTickTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(options: CronSchedulerOptions = {}) {
    this.laneScheduler = options.laneScheduler;
    this.agentEngine = options.agentEngine;
    this.onWakeup = options.onWakeup;
    this.eventBus = options.eventBus;
    this.tickMs = options.tickMs ?? 30_000;
    this.now = options.now ?? (() => new Date());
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
    this.jobs.set(job.id, { ...job, enabled: job.enabled ?? true });

    if (this.running && job.intervalMs !== undefined && job.intervalMs > 0) {
      this.startIntervalJob(job.id, job.intervalMs);
    }
  }

  /** Unregisters a job and stops its interval timer if active. */
  unregister(jobId: string): boolean {
    this.clearIntervalTimer(jobId);
    this.lastFiredMinute.delete(jobId);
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

      const result = this.laneScheduler
        ? await this.laneScheduler.enqueue(sessionId, executeWakeup, "followUp")
        : await executeWakeup();

      return {
        jobId,
        triggeredAt,
        skipped: false,
        result,
      };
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

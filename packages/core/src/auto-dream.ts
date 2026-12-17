import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { EventBus } from "./event-bus";
import { redactSecrets } from "./memory";
import type { SharedArtifactManager } from "./shared-artifacts";
import type { MaybePromise } from "./types";

export const AUTO_DREAM_MAX_LINES = 200;
export const AUTO_DREAM_MAX_BYTES = 25 * 1024;

const DEFAULT_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MIN_SESSIONS = 5;
const DEFAULT_LOCK_STALE_MS = 10 * 60 * 1000;

export interface AutoDreamState {
  lastRunAt: number;
  sessionIdsTouched: string[];
}

export interface AutoDreamGateResult {
  eligible: boolean;
  failedGate?: "interval" | "sessions" | "locked";
  reason?: string;
}

export interface AutoDreamConsolidateContext {
  currentMemory: string;
  recentSignals: string[];
}

export interface AutoDreamDistributedLock {
  acquireDistributedLock(
    lockKey: string,
    ownerId: string,
    ttlMs: number,
    now?: number,
  ): MaybePromise<boolean>;
  releaseDistributedLock(
    lockKey: string,
    ownerId: string,
  ): MaybePromise<boolean | void>;
}

export interface AutoDreamConsolidatorOptions {
  stateDir: string;
  workspaceDir: string;
  minIntervalMs?: number;
  minSessions?: number;
  lockStaleMs?: number;
  memoryFilePath?: string;
  consolidateFn?: (ctx: AutoDreamConsolidateContext) => Promise<string>;
  artifactManager?: SharedArtifactManager;
  eventBus?: EventBus;
  /** Optional distributed lock store (e.g. `StorageAdapter`) for multi-replica Cloud Run execution. */
  distributedLock?: AutoDreamDistributedLock;
  /** Optional lock key override (defaults to `"autodream"` or space-scoped key). */
  lockKey?: string;
  /** Optional owner identity override for distributed locks. */
  ownerId?: string;
}

export interface AutoDreamRunInput {
  recentSignals?: string[];
  now?: number;
  spaceId?: string;
  actorId?: string;
  onBehalfOfUserId?: string;
}

export interface AutoDreamRunResult {
  ran: boolean;
  reason?: string;
  phasesCompleted: string[];
  linesCount?: number;
  bytesCount?: number;
  memoryPath?: string;
}

export interface AutoDreamCronJobConfig {
  id: string;
  name: string;
  schedule: string;
  prompt: string;
  noAgent: true;
  preCheck: () => boolean;
  onTrigger: () => Promise<AutoDreamRunResult>;
  metadata?: Record<string, unknown>;
}

interface LockFilePayload {
  pid: number;
  acquiredAt: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists even if owned by another user.
    return code === "EPERM";
  }
}

/**
 * Truncates consolidated memory text to strictly satisfy `<= 200` lines and
 * `<= 25 KB` UTF-8 byte limits.
 */
export function truncateToMemoryCaps(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n").slice(0, AUTO_DREAM_MAX_LINES);

  while (
    lines.length > 1 &&
    Buffer.byteLength(lines.join("\n"), "utf8") > AUTO_DREAM_MAX_BYTES
  ) {
    lines.pop();
  }

  let result = lines.join("\n");
  if (Buffer.byteLength(result, "utf8") > AUTO_DREAM_MAX_BYTES) {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let bytes = Buffer.from(result, "utf8").subarray(0, AUTO_DREAM_MAX_BYTES);
    // Avoid ending mid multi-byte UTF-8 sequence
    while (bytes.length > 0 && (bytes[bytes.length - 1]! & 0xc0) === 0x80) {
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (bytes.length > 0 && (bytes[bytes.length - 1]! & 0x80) !== 0) {
      const lead = bytes[bytes.length - 1]!;
      const expectedLen =
        (lead & 0xe0) === 0xc0
          ? 2
          : (lead & 0xf0) === 0xe0
            ? 3
            : (lead & 0xf8) === 0xf0
              ? 4
              : 1;
      if (expectedLen > 1) {
        bytes = bytes.subarray(0, bytes.length - 1);
      }
    }
    result = decoder.decode(bytes);
  }

  return result;
}

function defaultConsolidateMemory(
  currentMemory: string,
  recentSignals: string[],
): string {
  const seen = new Set<string>();
  const output: string[] = [];

  const appendLines = (raw: string) => {
    for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
      const redacted = redactSecrets(line).trimEnd();
      const key = redacted.trim();
      if (!key) {
        if (output.length > 0 && output[output.length - 1] !== "") {
          output.push("");
        }
        continue;
      }
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      output.push(redacted);
    }
  };

  if (currentMemory.trim().length > 0) {
    appendLines(currentMemory);
  }
  for (const signal of recentSignals) {
    appendLines(signal);
  }

  while (output.length > 0 && output[output.length - 1] === "") {
    output.pop();
  }

  return output.join("\n");
}

/**
 * Three-gate, four-phase background memory consolidation manager (`AutoDream`).
 * Enforces interval, touched-session count, and cross-process exclusive lock gates
 * before orienting, gathering, consolidating, and pruning `MEMORY.md` to 200 lines / 25 KB.
 */
export class AutoDreamConsolidator {
  private readonly stateDir: string;
  private readonly workspaceDir: string;
  private readonly minIntervalMs: number;
  private readonly minSessions: number;
  private readonly lockStaleMs: number;
  private readonly memoryFilePath: string;
  private readonly consolidateFn?: (
    ctx: AutoDreamConsolidateContext,
  ) => Promise<string>;
  private readonly artifactManager?: SharedArtifactManager;
  private readonly eventBus?: EventBus;
  private readonly distributedLock?: AutoDreamDistributedLock;
  private readonly lockKey: string;
  private readonly ownerId: string;

  constructor(options: AutoDreamConsolidatorOptions) {
    this.stateDir = options.stateDir;
    this.workspaceDir = options.workspaceDir;
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    this.minSessions = options.minSessions ?? DEFAULT_MIN_SESSIONS;
    this.lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this.memoryFilePath =
      options.memoryFilePath ?? join(options.workspaceDir, "MEMORY.md");
    this.consolidateFn = options.consolidateFn;
    this.artifactManager = options.artifactManager;
    this.eventBus = options.eventBus;
    this.distributedLock = options.distributedLock;
    this.lockKey = options.lockKey ?? "autodream";
    this.ownerId = options.ownerId ?? `${process.pid}-${crypto.randomUUID()}`;
  }

  private get stateFilePath(): string {
    return join(this.stateDir, "autodream-state.json");
  }

  private get lockFilePath(): string {
    return join(this.stateDir, "autodream.lock");
  }

  private readState(): AutoDreamState {
    if (!existsSync(this.stateFilePath)) {
      return { lastRunAt: 0, sessionIdsTouched: [] };
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.stateFilePath, "utf8"),
      ) as Partial<AutoDreamState>;
      const lastRunAt =
        typeof parsed.lastRunAt === "number" && Number.isFinite(parsed.lastRunAt)
          ? parsed.lastRunAt
          : 0;
      const sessionIdsTouched = Array.isArray(parsed.sessionIdsTouched)
        ? parsed.sessionIdsTouched.filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          )
        : [];
      return { lastRunAt, sessionIdsTouched };
    } catch {
      return { lastRunAt: 0, sessionIdsTouched: [] };
    }
  }

  private writeState(state: AutoDreamState): void {
    mkdirSync(this.stateDir, { recursive: true });
    const tmpPath = `${this.stateFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmpPath, this.stateFilePath);
  }

  private async readStateAsync(): Promise<AutoDreamState> {
    try {
      const raw = await readFile(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<AutoDreamState>;
      const lastRunAt =
        typeof parsed.lastRunAt === "number" && Number.isFinite(parsed.lastRunAt)
          ? parsed.lastRunAt
          : 0;
      const sessionIdsTouched = Array.isArray(parsed.sessionIdsTouched)
        ? parsed.sessionIdsTouched.filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          )
        : [];
      return { lastRunAt, sessionIdsTouched };
    } catch {
      return { lastRunAt: 0, sessionIdsTouched: [] };
    }
  }

  private async writeStateAsync(state: AutoDreamState): Promise<void> {
    await mkdir(this.stateDir, { recursive: true });
    const tmpPath = `${this.stateFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmpPath, JSON.stringify(state, null, 2), "utf8");
    await rename(tmpPath, this.stateFilePath);
  }

  /** Records a unique session ID touched since the last consolidation run. */
  recordSessionTouched(sessionId: string): AutoDreamState {
    const state = this.readState();
    if (sessionId && !state.sessionIdsTouched.includes(sessionId)) {
      state.sessionIdsTouched.push(sessionId);
      this.writeState(state);
    }
    return state;
  }

  private isLockHeld(now: number): boolean {
    if (!existsSync(this.lockFilePath)) {
      return false;
    }

    let payload: Partial<LockFilePayload> | null = null;
    try {
      const raw = readFileSync(this.lockFilePath, "utf8");
      payload = JSON.parse(raw) as Partial<LockFilePayload>;
    } catch {
      payload = null;
    }

    let acquiredAt: number | null =
      payload &&
      typeof payload.acquiredAt === "number" &&
      Number.isFinite(payload.acquiredAt)
        ? payload.acquiredAt
        : null;

    if (acquiredAt === null) {
      try {
        acquiredAt = statSync(this.lockFilePath).mtimeMs;
      } catch {
        return false;
      }
    }

    if (now - acquiredAt > this.lockStaleMs) {
      return false;
    }

    if (payload && typeof payload.pid === "number") {
      return isPidAlive(payload.pid);
    }

    return true;
  }

  /**
   * Evaluates the 3 ordered AutoDream gates:
   * 1. Minimum elapsed interval since `lastRunAt`
   * 2. Minimum distinct sessions touched
   * 3. Exclusive cross-process lock availability
   */
  checkGates(now = Date.now()): AutoDreamGateResult {
    const state = this.readState();

    // Gate 1: Interval elapsed
    const elapsed = now - state.lastRunAt;
    const intervalEligible =
      state.lastRunAt === 0 ||
      this.minIntervalMs === 0 ||
      elapsed >= this.minIntervalMs;
    if (!intervalEligible) {
      return {
        eligible: false,
        failedGate: "interval",
        reason: `Interval gate not met (${elapsed}ms < ${this.minIntervalMs}ms)`,
      };
    }

    // Gate 2: Distinct sessions touched
    if (state.sessionIdsTouched.length < this.minSessions) {
      return {
        eligible: false,
        failedGate: "sessions",
        reason: `Session gate not met (${state.sessionIdsTouched.length} < ${this.minSessions})`,
      };
    }

    // Gate 3: Cross-process lock file
    if (this.isLockHeld(now)) {
      return {
        eligible: false,
        failedGate: "locked",
        reason: "AutoDream lock is currently held by a live process",
      };
    }

    return { eligible: true };
  }

  private tryAcquireLock(now: number): boolean {
    mkdirSync(this.stateDir, { recursive: true });
    const payload = JSON.stringify({ pid: process.pid, acquiredAt: now });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(this.lockFilePath, "wx");
        try {
          writeFileSync(fd, payload, "utf8");
        } finally {
          closeSync(fd);
        }
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          throw err;
        }
        if (attempt === 0 && !this.isLockHeld(now)) {
          try {
            unlinkSync(this.lockFilePath);
          } catch {
            return false;
          }
          continue;
        }
        return false;
      }
    }
    return false;
  }

  private releaseLock(): void {
    try {
      if (existsSync(this.lockFilePath)) {
        unlinkSync(this.lockFilePath);
      }
    } catch {
      // Ignore cleanup race
    }
  }

  /**
   * Executes the 4-phase memory consolidation lifecycle when all 3 gates pass.
   */
  async run(input: AutoDreamRunInput = {}): Promise<AutoDreamRunResult> {
    const now = input.now ?? Date.now();
    const gate = this.checkGates(now);
    if (!gate.eligible) {
      return {
        ran: false,
        reason: gate.reason,
        phasesCompleted: [],
      };
    }

    const distLockKey = input.spaceId
      ? `${this.lockKey}:${input.spaceId}`
      : this.lockKey;

    let acquiredDistributed = false;
    if (this.distributedLock) {
      acquiredDistributed = await this.distributedLock.acquireDistributedLock(
        distLockKey,
        this.ownerId,
        this.lockStaleMs,
        now,
      );
      if (!acquiredDistributed) {
        return {
          ran: false,
          reason: "AutoDream distributed lock is currently held",
          phasesCompleted: [],
        };
      }
    } else if (!this.tryAcquireLock(now)) {
      return {
        ran: false,
        reason: "Failed to acquire AutoDream exclusive lock",
        phasesCompleted: [],
      };
    }

    const phasesCompleted: string[] = [];

    try {
      // Phase 1: Orient
      await mkdir(this.workspaceDir, { recursive: true });
      let currentMemory = "";
      try {
        currentMemory = await readFile(this.memoryFilePath, "utf8");
      } catch {
        currentMemory = "";
      }
      phasesCompleted.push("orient");

      // Phase 2: Gather
      const recentSignals = (input.recentSignals ?? []).map((s) =>
        redactSecrets(s),
      );
      phasesCompleted.push("gather");

      // Phase 3: Consolidate
      const rawConsolidated = this.consolidateFn
        ? await this.consolidateFn({ currentMemory, recentSignals })
        : defaultConsolidateMemory(currentMemory, recentSignals);
      phasesCompleted.push("consolidate");

      // Phase 4: Prune & Reindex (strict 200-line / 25 KB cap)
      const sanitized = redactSecrets(rawConsolidated);
      const bounded = truncateToMemoryCaps(sanitized);

      await mkdir(dirname(this.memoryFilePath), { recursive: true });
      const tmpMemoryPath = `${this.memoryFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await writeFile(tmpMemoryPath, bounded, "utf8");
      await rename(tmpMemoryPath, this.memoryFilePath);

      const prevState = await this.readStateAsync();
      const sessionsProcessed = [...prevState.sessionIdsTouched];
      await this.writeStateAsync({
        lastRunAt: now,
        sessionIdsTouched: [],
      });

      if (this.artifactManager && input.spaceId) {
        await this.artifactManager.writeArtifact({
          spaceId: input.spaceId,
          path: "MEMORY.md",
          content: bounded,
          aclTag: "space:member",
          actorId: input.actorId ?? "autodream",
          actorType: "agent",
          onBehalfOfUserId: input.onBehalfOfUserId ?? "system",
          provenanceRefs: sessionsProcessed.map((id) => `session:${id}`),
        });
      }

      if (this.eventBus) {
        this.eventBus.emit({
          type: "compaction.triggered",
          sessionId: input.spaceId ? `space:${input.spaceId}` : "autodream",
          tier: "auto",
          tokensBefore: Buffer.byteLength(currentMemory, "utf8"),
          tokensAfter: Buffer.byteLength(bounded, "utf8"),
          timestamp: now,
        });
      }

      phasesCompleted.push("prune_reindex");

      return {
        ran: true,
        phasesCompleted,
        linesCount: bounded.length === 0 ? 0 : bounded.split("\n").length,
        bytesCount: Buffer.byteLength(bounded, "utf8"),
        memoryPath: this.memoryFilePath,
      };
    } finally {
      if (acquiredDistributed && this.distributedLock) {
        await Promise.resolve(
          this.distributedLock.releaseDistributedLock(distLockKey, this.ownerId),
        ).catch(() => undefined);
      } else if (!this.distributedLock) {
        this.releaseLock();
      }
    }
  }

  /**
   * Returns a `CronJobDefinition`-compatible object for `CronScheduler` with
   * deterministic `noAgent: true` gating via `checkGates()`.
   */
  createCronJobConfig(opts: {
    id?: string;
    schedule: string;
    spaceId?: string;
  }): AutoDreamCronJobConfig {
    return {
      id: opts.id ?? "autodream-consolidation",
      name: "AutoDream Memory Consolidation",
      schedule: opts.schedule,
      prompt: "Consolidate workspace memory via AutoDream",
      noAgent: true,
      preCheck: () => this.checkGates().eligible,
      onTrigger: () => this.run({ spaceId: opts.spaceId }),
      metadata: {
        kind: "autodream",
        ...(opts.spaceId !== undefined ? { spaceId: opts.spaceId } : {}),
      },
    };
  }
}

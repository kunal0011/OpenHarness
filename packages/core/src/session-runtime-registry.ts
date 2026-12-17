import type {
  ApprovalMode,
  EffortLevel,
  PlanMode,
  SessionId,
} from "./types";

/** Runtime environment backing a session's workspace. */
export type SessionEnvironment = "local" | "worktree" | "cloud";

/**
 * Per-session isolated runtime state held in {@link SessionRuntimeRegistry}
 * and persisted in SQLite `sessions.metadata`.
 */
export interface SessionRuntimeState {
  readonly sessionId: SessionId;
  workspaceDir: string;
  /** Persistent shell working directory updated by `ProcessManager` (`pwd -P`). */
  cwd?: string;
  environment: SessionEnvironment;
  modelId: string;
  /** Optional dedicated model for Plan mode (two-model Plan/Act routing). */
  planModelId?: string;
  /** Optional dedicated model for Act mode (two-model Plan/Act routing). */
  actModelId?: string;
  effortLevel: EffortLevel;
  hasExplicitEffort: boolean;
  planMode: PlanMode;
  approvalMode: ApprovalMode;
  contextBudgetTokens: number;
  consecutiveClassifierDenials: number;
  totalClassifierDenials: number;
  updatedAt: number;
}

/** Default fallback configuration used when creating new session runtime entries. */
export interface SessionRuntimeDefaults {
  workspaceDir?: string;
  environment?: SessionEnvironment;
  modelId?: string;
  planModelId?: string;
  actModelId?: string;
  effortLevel?: EffortLevel;
  hasExplicitEffort?: boolean;
  planMode?: PlanMode;
  approvalMode?: ApprovalMode;
  contextBudgetTokens?: number;
}

/** Partial update accepted by {@link SessionRuntimeRegistry.patch}. */
export type SessionRuntimePatch = Partial<
  Omit<SessionRuntimeState, "sessionId" | "updatedAt">
>;

const VALID_ENVIRONMENTS = new Set<SessionEnvironment>([
  "local",
  "worktree",
  "cloud",
]);
const VALID_EFFORTS = new Set<EffortLevel>(["low", "medium", "high", "max"]);
const VALID_PLAN_MODES = new Set<PlanMode>(["act", "plan"]);
const VALID_APPROVAL_MODES = new Set<ApprovalMode>([
  "manual",
  "agent_auto",
  "classifier_auto",
  "full_auto",
]);

const DEFAULT_CONTEXT_BUDGET_TOKENS = 128_000;
const METADATA_RUNTIME_KEY = "runtime";

function normalizePlanMode(value: unknown, fallback: PlanMode): PlanMode {
  if (typeof value === "boolean") {
    return value ? "plan" : "act";
  }
  if (typeof value === "string" && VALID_PLAN_MODES.has(value as PlanMode)) {
    return value as PlanMode;
  }
  return fallback;
}

function normalizeEffort(value: unknown, fallback: EffortLevel): EffortLevel {
  if (typeof value === "string" && VALID_EFFORTS.has(value as EffortLevel)) {
    return value as EffortLevel;
  }
  return fallback;
}

function normalizeApprovalMode(
  value: unknown,
  fallback: ApprovalMode,
): ApprovalMode {
  if (
    typeof value === "string" &&
    VALID_APPROVAL_MODES.has(value as ApprovalMode)
  ) {
    return value as ApprovalMode;
  }
  return fallback;
}

function normalizeEnvironment(
  value: unknown,
  fallback: SessionEnvironment,
): SessionEnvironment {
  if (
    typeof value === "string" &&
    VALID_ENVIRONMENTS.has(value as SessionEnvironment)
  ) {
    return value as SessionEnvironment;
  }
  return fallback;
}

function normalizeNonNegInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

/**
 * Per-session runtime state registry isolating `modelId`, `effortLevel`,
 * `planMode`, `approvalMode`, `workspaceDir`, `cwd`, `contextBudgetTokens`,
 * and classifier denial counters across concurrent `LaneScheduler` sessions.
 */
export class SessionRuntimeRegistry {
  private readonly states = new Map<SessionId, SessionRuntimeState>();
  private readonly defaults: Omit<
    Required<SessionRuntimeDefaults>,
    "planModelId" | "actModelId"
  > & { planModelId?: string; actModelId?: string };

  constructor(defaults: SessionRuntimeDefaults = {}) {
    this.defaults = {
      workspaceDir: defaults.workspaceDir ?? process.cwd(),
      environment: defaults.environment ?? "local",
      modelId: defaults.modelId ?? "default",
      ...(defaults.planModelId !== undefined
        ? { planModelId: defaults.planModelId }
        : {}),
      ...(defaults.actModelId !== undefined
        ? { actModelId: defaults.actModelId }
        : {}),
      effortLevel: defaults.effortLevel ?? "medium",
      hasExplicitEffort: defaults.hasExplicitEffort ?? false,
      planMode: defaults.planMode ?? "act",
      approvalMode: defaults.approvalMode ?? "manual",
      contextBudgetTokens:
        defaults.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS,
    };
  }

  /** Returns a shallow clone of `sessionId`'s state, or `undefined` if not registered. */
  get(sessionId: SessionId): SessionRuntimeState | undefined {
    const state = this.states.get(sessionId);
    return state ? { ...state } : undefined;
  }

  /** Returns whether `sessionId` has an entry in the registry. */
  has(sessionId: SessionId): boolean {
    return this.states.has(sessionId);
  }

  /**
   * Returns existing state for `sessionId` or creates one initialized from
   * registry defaults merged with optional `overrides`.
   */
  getOrCreate(
    sessionId: SessionId,
    overrides?: SessionRuntimePatch,
  ): SessionRuntimeState {
    const existing = this.states.get(sessionId);
    if (existing) {
      return { ...existing };
    }

    const created: SessionRuntimeState = {
      sessionId,
      workspaceDir: overrides?.workspaceDir ?? this.defaults.workspaceDir,
      ...(overrides?.cwd !== undefined ? { cwd: overrides.cwd } : {}),
      environment: overrides?.environment ?? this.defaults.environment,
      modelId: overrides?.modelId ?? this.defaults.modelId,
      ...(overrides?.planModelId !== undefined
        ? { planModelId: overrides.planModelId }
        : this.defaults.planModelId !== undefined
          ? { planModelId: this.defaults.planModelId }
          : {}),
      ...(overrides?.actModelId !== undefined
        ? { actModelId: overrides.actModelId }
        : this.defaults.actModelId !== undefined
          ? { actModelId: this.defaults.actModelId }
          : {}),
      effortLevel: overrides?.effortLevel ?? this.defaults.effortLevel,
      hasExplicitEffort:
        overrides?.hasExplicitEffort ??
        (overrides?.effortLevel !== undefined
          ? true
          : this.defaults.hasExplicitEffort),
      planMode: overrides?.planMode ?? this.defaults.planMode,
      approvalMode: overrides?.approvalMode ?? this.defaults.approvalMode,
      contextBudgetTokens:
        overrides?.contextBudgetTokens ?? this.defaults.contextBudgetTokens,
      consecutiveClassifierDenials:
        overrides?.consecutiveClassifierDenials ?? 0,
      totalClassifierDenials: overrides?.totalClassifierDenials ?? 0,
      updatedAt: Date.now(),
    };
    this.states.set(sessionId, created);
    return { ...created };
  }

  /**
   * Atomically patches one or more runtime fields for `sessionId`, creating
   * the session state first if it does not yet exist.
   */
  patch(
    sessionId: SessionId,
    updates: SessionRuntimePatch,
  ): SessionRuntimeState {
    const current = this.states.get(sessionId);
    const base = current ?? this.getOrCreate(sessionId);
    const next: SessionRuntimeState = {
      ...base,
      ...updates,
      sessionId,
      hasExplicitEffort:
        updates.hasExplicitEffort !== undefined
          ? updates.hasExplicitEffort
          : updates.effortLevel !== undefined
            ? true
            : base.hasExplicitEffort,
      updatedAt: Date.now(),
    };
    this.states.set(sessionId, next);
    return { ...next };
  }

  /** Records a classifier denial for `sessionId` and returns the updated counters. */
  recordClassifierDenial(sessionId: SessionId): {
    consecutive: number;
    total: number;
  } {
    const current = this.getOrCreate(sessionId);
    const updated = this.patch(sessionId, {
      consecutiveClassifierDenials: current.consecutiveClassifierDenials + 1,
      totalClassifierDenials: current.totalClassifierDenials + 1,
    });
    return {
      consecutive: updated.consecutiveClassifierDenials,
      total: updated.totalClassifierDenials,
    };
  }

  /** Resets consecutive classifier denials (e.g. on allow or manual reset). */
  resetConsecutiveClassifierDenials(sessionId: SessionId): void {
    if (!this.states.has(sessionId)) {
      return;
    }
    this.patch(sessionId, { consecutiveClassifierDenials: 0 });
  }

  /** Resets all classifier denial counters for `sessionId`. */
  resetClassifierDenials(sessionId: SessionId): void {
    if (!this.states.has(sessionId)) {
      return;
    }
    this.patch(sessionId, {
      consecutiveClassifierDenials: 0,
      totalClassifierDenials: 0,
    });
  }

  /** Updates the persisted shell `cwd` for `sessionId`. */
  setCwd(sessionId: SessionId, cwd: string): SessionRuntimeState {
    return this.patch(sessionId, { cwd });
  }

  /** Returns the persisted shell `cwd` for `sessionId`, falling back to `workspaceDir`. */
  getCwd(sessionId: SessionId): string | undefined {
    const state = this.states.get(sessionId);
    return state?.cwd ?? state?.workspaceDir;
  }

  /**
   * Hydrates `sessionId` state from persisted SQLite `sessions.metadata` JSON
   * (supporting both nested `metadata.runtime` and top-level keys).
   */
  hydrateFromMetadata(
    sessionId: SessionId,
    metadata: Record<string, unknown> | null | undefined,
    overrides?: { workspaceDir?: string | null },
  ): SessionRuntimeState {
    const rawSource =
      metadata &&
      typeof metadata[METADATA_RUNTIME_KEY] === "object" &&
      metadata[METADATA_RUNTIME_KEY] !== null &&
      !Array.isArray(metadata[METADATA_RUNTIME_KEY])
        ? (metadata[METADATA_RUNTIME_KEY] as Record<string, unknown>)
        : metadata ?? {};

    const workspaceDir =
      (typeof overrides?.workspaceDir === "string" &&
      overrides.workspaceDir.length > 0
        ? overrides.workspaceDir
        : undefined) ??
      (typeof rawSource.workspaceDir === "string" &&
      rawSource.workspaceDir.length > 0
        ? rawSource.workspaceDir
        : undefined) ??
      this.defaults.workspaceDir;

    const hydrated: SessionRuntimeState = {
      sessionId,
      workspaceDir,
      ...(typeof rawSource.cwd === "string" && rawSource.cwd.length > 0
        ? { cwd: rawSource.cwd }
        : {}),
      environment: normalizeEnvironment(
        rawSource.environment ?? metadata?.environment,
        this.defaults.environment,
      ),
      modelId:
        typeof rawSource.modelId === "string" && rawSource.modelId.length > 0
          ? rawSource.modelId
          : this.defaults.modelId,
      ...(typeof rawSource.planModelId === "string" &&
      rawSource.planModelId.length > 0
        ? { planModelId: rawSource.planModelId }
        : {}),
      ...(typeof rawSource.actModelId === "string" &&
      rawSource.actModelId.length > 0
        ? { actModelId: rawSource.actModelId }
        : {}),
      effortLevel: normalizeEffort(
        rawSource.effortLevel,
        this.defaults.effortLevel,
      ),
      hasExplicitEffort:
        typeof rawSource.hasExplicitEffort === "boolean"
          ? rawSource.hasExplicitEffort
          : rawSource.effortLevel !== undefined,
      planMode: normalizePlanMode(rawSource.planMode, this.defaults.planMode),
      approvalMode: normalizeApprovalMode(
        rawSource.approvalMode,
        this.defaults.approvalMode,
      ),
      contextBudgetTokens: normalizeNonNegInt(
        rawSource.contextBudgetTokens,
        this.defaults.contextBudgetTokens,
      ),
      consecutiveClassifierDenials: normalizeNonNegInt(
        rawSource.consecutiveClassifierDenials,
        0,
      ),
      totalClassifierDenials: normalizeNonNegInt(
        rawSource.totalClassifierDenials,
        0,
      ),
      updatedAt:
        typeof rawSource.updatedAt === "number" &&
        Number.isFinite(rawSource.updatedAt)
          ? rawSource.updatedAt
          : Date.now(),
    };

    this.states.set(sessionId, hydrated);
    return { ...hydrated };
  }

  /**
   * Serializes `sessionId`'s runtime state into a JSON-safe object merged onto
   * `existingMetadata` so it can be written atomically into `sessions.metadata`.
   */
  serializeMetadata(
    sessionId: SessionId,
    existingMetadata?: Record<string, unknown> | null,
  ): Record<string, unknown> {
    const state = this.getOrCreate(sessionId);
    const runtimePayload: Record<string, unknown> = {
      workspaceDir: state.workspaceDir,
      ...(state.cwd !== undefined ? { cwd: state.cwd } : {}),
      environment: state.environment,
      modelId: state.modelId,
      ...(state.planModelId !== undefined
        ? { planModelId: state.planModelId }
        : {}),
      ...(state.actModelId !== undefined
        ? { actModelId: state.actModelId }
        : {}),
      effortLevel: state.effortLevel,
      hasExplicitEffort: state.hasExplicitEffort,
      planMode: state.planMode,
      approvalMode: state.approvalMode,
      contextBudgetTokens: state.contextBudgetTokens,
      consecutiveClassifierDenials: state.consecutiveClassifierDenials,
      totalClassifierDenials: state.totalClassifierDenials,
      updatedAt: state.updatedAt,
    };

    return {
      ...(existingMetadata ?? {}),
      environment: state.environment,
      [METADATA_RUNTIME_KEY]: runtimePayload,
    };
  }

  /** Removes `sessionId` from the in-memory registry. */
  delete(sessionId: SessionId): boolean {
    return this.states.delete(sessionId);
  }

  /** Lists shallow clones of all tracked session runtime states. */
  list(): SessionRuntimeState[] {
    return Array.from(this.states.values(), (state) => ({ ...state }));
  }

  /** Clears all tracked session runtime states. */
  clear(): void {
    this.states.clear();
  }
}

import type { ModelMessage } from "ai";
import type {
  AgentEngine,
  EffortLevel,
  EventBus,
  LaneScheduler,
  PermissionDecision,
  SessionId,
  TaskRegistry,
  TokenUsage,
  ToolRegistryLike,
} from "@harness/core";
import {
  clampPermission,
  type PermissionEngine,
  type PermissionToolTarget,
} from "@harness/sandbox";
import { forkSubagent, type CacheSafeParams } from "./fork-agent";
import type { CoordinatorWorkerContext } from "./coordinator";
import type { WorktreeHandle, WorktreeManager } from "./worktree-manager";

/** Resolved `.agent.md` persona configuration applied to a spawned subagent (`E13-S04`). */
export interface ResolvedAgentPersona {
  name: string;
  systemPrompt?: string;
  modelId?: string;
  effortLevel?: EffortLevel;
  allowedTools?: string[];
  disallowedTools?: string[];
  maxSteps?: number;
  permissionCeiling?: PermissionDecision;
  isolation?: "inherit" | "worktree";
}

/** Callback resolving `.agent.md` persona metadata (e.g. from `AgentRegistry`). */
export type AgentPersonaResolver = (
  name: string,
) =>
  | ResolvedAgentPersona
  | undefined
  | null
  | Promise<ResolvedAgentPersona | undefined | null>;

export type SubagentStatus = "running" | "completed" | "failed" | "cancelled";

/** Error thrown when spawning a subagent would exceed `maxDepth`. */
export class SubagentDepthError extends Error {
  readonly depth: number;
  readonly maxDepth: number;

  constructor(depth: number, maxDepth: number) {
    super(
      `Subagent depth ${depth} exceeds maximum allowed depth (${maxDepth})`,
    );
    this.name = "SubagentDepthError";
    this.depth = depth;
    this.maxDepth = maxDepth;
  }
}

/** Error thrown when a parent session exceeds `maxConcurrentChildren`. */
export class SubagentConcurrencyError extends Error {
  readonly parentSessionId: SessionId;
  readonly activeCount: number;
  readonly maxConcurrentChildren: number;

  constructor(
    parentSessionId: SessionId,
    activeCount: number,
    maxConcurrentChildren: number,
  ) {
    super(
      `Parent session "${parentSessionId}" reached maxConcurrentChildren (${activeCount}/${maxConcurrentChildren})`,
    );
    this.name = "SubagentConcurrencyError";
    this.parentSessionId = parentSessionId;
    this.activeCount = activeCount;
    this.maxConcurrentChildren = maxConcurrentChildren;
  }
}

/** Error thrown when a shared step budget has been exhausted. */
export class StepBudgetExceededError extends Error {
  readonly used: number;
  readonly maxSteps: number;

  constructor(used: number, maxSteps: number) {
    super(`Shared step budget exhausted (${used}/${maxSteps} steps used)`);
    this.name = "StepBudgetExceededError";
    this.used = used;
    this.maxSteps = maxSteps;
  }
}

/** Shared step budget enforced across a parent session and its descendant subagents. */
export class StepBudget {
  readonly maxSteps: number;
  private _used = 0;
  private _reserved = 0;

  constructor(maxSteps: number) {
    if (
      maxSteps !== Number.POSITIVE_INFINITY &&
      (!Number.isFinite(maxSteps) || !Number.isInteger(maxSteps) || maxSteps < 1)
    ) {
      throw new RangeError(
        `StepBudget maxSteps must be a positive integer or Infinity, got ${maxSteps}`,
      );
    }
    this.maxSteps = maxSteps;
  }

  get used(): number {
    return this._used;
  }

  get reserved(): number {
    return this._reserved;
  }

  get remaining(): number {
    if (this.maxSteps === Number.POSITIVE_INFINITY) {
      return Number.POSITIVE_INFINITY;
    }
    return Math.max(0, this.maxSteps - this._used - this._reserved);
  }

  canConsume(steps = 1): boolean {
    return this.remaining >= steps;
  }

  assertAvailable(minSteps = 1): void {
    if (!this.canConsume(minSteps)) {
      throw new StepBudgetExceededError(
        this._used + this._reserved,
        this.maxSteps,
      );
    }
  }

  /**
   * Reserves up to `requestedSteps` from the remaining budget for an in-flight
   * child so concurrent spawns cannot over-commit the shared budget.
   */
  reserve(requestedSteps: number): number {
    this.assertAvailable(1);
    const normalized = Math.max(1, Math.floor(requestedSteps));
    if (this.maxSteps === Number.POSITIVE_INFINITY) {
      return normalized;
    }
    const allocated = Math.min(normalized, this.remaining);
    this._reserved += allocated;
    return allocated;
  }

  /** Releases previously reserved steps back to the budget without consuming them. */
  release(steps: number): void {
    if (
      this.maxSteps === Number.POSITIVE_INFINITY ||
      !Number.isFinite(steps) ||
      steps <= 0
    ) {
      return;
    }
    this._reserved = Math.max(0, this._reserved - Math.floor(steps));
  }

  /**
   * Settles a reservation upon child completion: releases `reservedSteps` and
   * records `actualUsed` steps consumed.
   */
  settle(reservedSteps: number, actualUsed: number): void {
    this.release(reservedSteps);
    this.consume(actualUsed);
  }

  consume(steps: number): void {
    if (!Number.isFinite(steps) || steps <= 0) {
      return;
    }
    this._used += Math.floor(steps);
  }
}

export interface SubagentPermissionEscalationRequest {
  workerId: string;
  role: string;
  parentSessionId: SessionId;
  childSessionId: SessionId;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
}

export type SubagentPermissionRequestHandler = (
  request: SubagentPermissionEscalationRequest,
) => PermissionDecision | Promise<PermissionDecision>;

export interface SpawnSubagentRequest {
  parentSessionId: SessionId;
  /** Optional spawning toolCallId / TurnItem ID linking child events into the parent turn tree. */
  parentItemId?: string;
  /** Optional parent turn ID for emitting `subagent` TurnItem lifecycle events. */
  parentTurnId?: string;
  role: string;
  prompt: string;
  workerId?: string;
  childSessionId?: SessionId;
  workspaceDir?: string;
  parentDepth?: number;
  /** Parent's granted permission ceiling. Child can never escalate above this. */
  parentPermissionCeiling?: PermissionDecision;
  /** Requested ceiling for the child (always clamped to `parentPermissionCeiling`). */
  permissionCeiling?: PermissionDecision;
  maxSteps?: number;
  abortSignal?: AbortSignal;
  eventBus?: EventBus;
  /** Workspace isolation strategy: `"worktree"` creates an isolated git worktree. */
  isolation?: "inherit" | "worktree";
  /** Run asynchronously in background and wake parent via `<task-notification>` on completion. */
  run_in_background?: boolean;
  /** Optional `.agent.md` persona name (falls back to `role` when `agentPersonaResolver` is configured). */
  agent?: string;
  /** When `true` and `parentMessages` is supplied, forks parent conversation via `CacheSafeParams`. */
  fork?: boolean;
  /** Parent conversation history used when `fork: true`. */
  parentMessages?: readonly ModelMessage[];
  /** KV-cache-safe prefix parameters forwarded when `fork: true`. */
  cacheSafeParams?: CacheSafeParams;
  /** Callback invoked when a worker tool requires interactive/coordinator permission resolution. */
  onPermissionRequest?: SubagentPermissionRequestHandler;
  /** Optional coordinator worker context (mailbox, taskGraph, fileLockManager, sharedArtifactManager). */
  workerContext?: CoordinatorWorkerContext;
}

export interface SubagentResult {
  taskId: string;
  childSessionId: SessionId;
  parentSessionId: SessionId;
  parentItemId?: string;
  role: string;
  status: Exclude<SubagentStatus, "running">;
  ok: boolean;
  summary: string;
  text: string;
  steps: number;
  usage: TokenUsage;
  depth: number;
  permissionCeiling: PermissionDecision;
  durationMs: number;
  error?: string;
  steeredInstructions: string[];
  worktreePath?: string;
  branchName?: string;
}

export interface SubagentTaskSnapshot {
  taskId: string;
  childSessionId: SessionId;
  parentSessionId: SessionId;
  parentItemId?: string;
  role: string;
  depth: number;
  permissionCeiling: PermissionDecision;
  status: SubagentStatus;
  createdAt: number;
  completedAt?: number;
  worktreePath?: string;
  branchName?: string;
}

export interface SubagentHandle extends SubagentTaskSnapshot {
  readonly done: Promise<SubagentResult>;
  readonly workerContext?: CoordinatorWorkerContext;
}

export interface ParsedTaskNotification {
  taskId: string;
  childSessionId: string;
  role: string;
  status: Exclude<SubagentStatus, "running">;
  summary: string;
}

export type TaskNotificationHandler = (
  parentSessionId: SessionId,
  notification: string,
  result: SubagentResult,
) => void | Promise<void>;

export interface SubagentOrchestratorOptions {
  engine: Pick<AgentEngine, "runTurn">;
  eventBus?: EventBus;
  laneScheduler?: LaneScheduler;
  permissionEngine?: PermissionEngine;
  /** Optional `WorktreeManager` enabling `isolation: "worktree"` subagents. */
  worktreeManager?: WorktreeManager;
  /** Optional unified `TaskRegistry` recording background/subagent tasks and `<task-notification>` wakeups. */
  taskRegistry?: TaskRegistry;
  /** Optional resolver mapping `.agent.md` persona names to custom prompts/models/tools. */
  agentPersonaResolver?: AgentPersonaResolver;
  /** Optional factory producing an isolated per-child `ToolRegistry` view. */
  toolRegistryFactory?: (
    persona?: ResolvedAgentPersona,
    workerContext?: CoordinatorWorkerContext,
  ) => ToolRegistryLike | undefined;
  maxDepth?: number;
  maxConcurrentChildren?: number;
  /** Maximum total task records retained in memory before evicting oldest settled tasks (default: 500). */
  maxTrackedTasks?: number;
  /** Maximum parent sessions retained in `pendingNotifications` (default: 500). */
  maxNotificationSessions?: number;
  /** Maximum buffered `<task-notification>` entries retained per session (default: 200). */
  maxNotificationsPerSession?: number;
  defaultPermissionCeiling?: PermissionDecision;
  defaultMaxSteps?: number;
  stepBudget?: StepBudget;
  onTaskNotification?: TaskNotificationHandler;
}

const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_MAX_CONCURRENT_CHILDREN = 4;
const DEFAULT_MAX_STEPS = 20;
const DEFAULT_MAX_TRACKED_TASKS = 500;
const DEFAULT_MAX_NOTIFICATION_SESSIONS = 500;
const DEFAULT_MAX_NOTIFICATIONS_PER_SESSION = 200;
const SUMMARY_MAX_LENGTH = 500;

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeXmlText(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function buildSummary(text: string, error?: string): string {
  const source = text.trim() || error?.trim() || "(no output)";
  if (source.length <= SUMMARY_MAX_LENGTH) {
    return source;
  }
  return `${source.slice(0, SUMMARY_MAX_LENGTH - 3)}...`;
}

/** Formats a subagent outcome as a `<task-notification>` XML payload for parent delivery. */
export function formatTaskNotification(result: SubagentResult): string {
  return [
    `<task-notification task-id="${escapeXmlAttr(result.taskId)}" child-session-id="${escapeXmlAttr(result.childSessionId)}" role="${escapeXmlAttr(result.role)}" status="${escapeXmlAttr(result.status)}">`,
    `<summary>${escapeXmlText(result.summary)}</summary>`,
    `</task-notification>`,
  ].join("\n");
}

/** Parses a `<task-notification>` XML payload produced by {@link formatTaskNotification}. */
export function parseTaskNotification(
  text: string,
): ParsedTaskNotification | null {
  const match = text.match(
    /<task-notification\s+task-id="([^"]*)"\s+child-session-id="([^"]*)"\s+role="([^"]*)"\s+status="(completed|failed|cancelled)"\s*>\s*<summary>([\s\S]*?)<\/summary>\s*<\/task-notification>/,
  );
  if (!match) {
    return null;
  }
  const [, taskId, childSessionId, role, status, summary] = match;
  if (!taskId || !childSessionId || !role || !status || summary === undefined) {
    return null;
  }
  return {
    taskId: unescapeXmlAttr(taskId),
    childSessionId: unescapeXmlAttr(childSessionId),
    role: unescapeXmlAttr(role),
    status: status as Exclude<SubagentStatus, "running">,
    summary: unescapeXmlText(summary),
  };
}

interface InternalTaskRecord {
  taskId: string;
  childSessionId: SessionId;
  parentSessionId: SessionId;
  parentItemId?: string;
  parentTurnId?: string;
  role: string;
  depth: number;
  permissionCeiling: PermissionDecision;
  status: SubagentStatus;
  createdAt: number;
  completedAt?: number;
  abortController: AbortController;
  cancelReason?: string;
  steeredInstructions: string[];
  worktreePath?: string;
  branchName?: string;
  worktreeHandle?: WorktreeHandle;
  workerContext?: CoordinatorWorkerContext;
  prepareReady: Promise<void>;
  resolvePrepareReady: () => void;
  registerReady: Promise<void>;
  done: Promise<SubagentResult>;
  result?: SubagentResult;
}

function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

/**
 * Manages sync and async subagent lifecycles with non-escalating permission
 * ceilings, depth and concurrency limits, shared step budgets, steering,
 * cancellation, and `<task-notification>` delivery back to parent sessions.
 */
export class SubagentOrchestrator {
  private readonly engine: Pick<AgentEngine, "runTurn">;
  private readonly eventBus?: EventBus;
  private readonly laneScheduler?: LaneScheduler;
  private readonly permissionEngine?: PermissionEngine;
  private readonly worktreeManager?: WorktreeManager;
  private readonly taskRegistry?: TaskRegistry;
  private readonly agentPersonaResolver?: AgentPersonaResolver;
  private readonly toolRegistryFactory?: SubagentOrchestratorOptions["toolRegistryFactory"];
  private readonly maxDepth: number;
  private readonly maxConcurrentChildren: number;
  private readonly maxTrackedTasks: number;
  private readonly maxNotificationSessions: number;
  private readonly maxNotificationsPerSession: number;
  private readonly defaultPermissionCeiling: PermissionDecision;
  private readonly defaultMaxSteps: number;
  private readonly stepBudget?: StepBudget;
  private readonly onTaskNotification?: TaskNotificationHandler;

  private readonly tasks = new Map<string, InternalTaskRecord>();
  private readonly activeByParent = new Map<SessionId, Set<string>>();
  private readonly pendingNotifications = new Map<SessionId, string[]>();

  constructor(options: SubagentOrchestratorOptions) {
    this.engine = options.engine;
    this.eventBus = options.eventBus;
    this.laneScheduler = options.laneScheduler;
    this.permissionEngine = options.permissionEngine;
    this.worktreeManager = options.worktreeManager;
    this.taskRegistry = options.taskRegistry;
    this.agentPersonaResolver = options.agentPersonaResolver;
    this.toolRegistryFactory = options.toolRegistryFactory;
    this.maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
    this.maxConcurrentChildren =
      options.maxConcurrentChildren ?? DEFAULT_MAX_CONCURRENT_CHILDREN;
    this.maxTrackedTasks = Math.max(
      1,
      options.maxTrackedTasks ?? DEFAULT_MAX_TRACKED_TASKS,
    );
    this.maxNotificationSessions = Math.max(
      1,
      options.maxNotificationSessions ?? DEFAULT_MAX_NOTIFICATION_SESSIONS,
    );
    this.maxNotificationsPerSession = Math.max(
      1,
      options.maxNotificationsPerSession ?? DEFAULT_MAX_NOTIFICATIONS_PER_SESSION,
    );
    this.defaultPermissionCeiling =
      options.defaultPermissionCeiling ?? "ask";
    this.defaultMaxSteps = options.defaultMaxSteps ?? DEFAULT_MAX_STEPS;
    this.stepBudget = options.stepBudget;
    this.onTaskNotification = options.onTaskNotification;
  }

  private evictSettledTasksIfNeeded(protectedTaskId?: string): void {
    if (this.tasks.size <= this.maxTrackedTasks) {
      return;
    }
    for (const [id, entry] of this.tasks.entries()) {
      if (this.tasks.size <= this.maxTrackedTasks) {
        break;
      }
      if (id === protectedTaskId || entry.status === "running") {
        continue;
      }
      this.tasks.delete(id);
    }
  }

  private enqueueNotification(
    parentSessionId: SessionId,
    notification: string,
  ): void {
    let queue = this.pendingNotifications.get(parentSessionId);
    if (queue) {
      this.pendingNotifications.delete(parentSessionId);
    } else {
      while (this.pendingNotifications.size >= this.maxNotificationSessions) {
        const oldestSession = this.pendingNotifications.keys().next().value;
        if (oldestSession === undefined) break;
        this.pendingNotifications.delete(oldestSession);
      }
      queue = [];
    }
    queue.push(notification);
    if (queue.length > this.maxNotificationsPerSession) {
      queue.splice(0, queue.length - this.maxNotificationsPerSession);
    }
    this.pendingNotifications.set(parentSessionId, queue);
  }

  /** Spawns an isolated subagent asynchronously and returns a tracked handle. */
  spawn(request: SpawnSubagentRequest): SubagentHandle {
    const parentDepth = request.parentDepth ?? 0;
    const childDepth = parentDepth + 1;

    if (childDepth > this.maxDepth) {
      throw new SubagentDepthError(childDepth, this.maxDepth);
    }

    const activeSet = this.activeByParent.get(request.parentSessionId);
    const activeCount = activeSet?.size ?? 0;
    if (activeCount >= this.maxConcurrentChildren) {
      throw new SubagentConcurrencyError(
        request.parentSessionId,
        activeCount,
        this.maxConcurrentChildren,
      );
    }

    const parentCeiling =
      request.parentPermissionCeiling ?? this.defaultPermissionCeiling;
    const effectiveCeiling = clampPermission(
      request.permissionCeiling ?? parentCeiling,
      parentCeiling,
    );

    const requestedMaxSteps = request.maxSteps ?? this.defaultMaxSteps;
    const effectiveMaxSteps = this.stepBudget
      ? this.stepBudget.reserve(requestedMaxSteps)
      : requestedMaxSteps;

    const taskId = crypto.randomUUID();
    const childSessionId =
      request.childSessionId ??
      `subagent:${request.parentSessionId}:${request.role}:${taskId.slice(0, 8)}`;
    const createdAt = Date.now();
    const abortController = new AbortController();

    // Propagate parent abort signal to child
    let cleanupParentAbort: (() => void) | undefined;
    if (request.abortSignal) {
      if (request.abortSignal.aborted) {
        abortController.abort(request.abortSignal.reason);
      } else {
        const onParentAbort = () => {
          abortController.abort(request.abortSignal?.reason);
        };
        request.abortSignal.addEventListener("abort", onParentAbort, {
          once: true,
        });
        cleanupParentAbort = () => {
          request.abortSignal?.removeEventListener("abort", onParentAbort);
        };
      }
    }

    const bus = request.eventBus ?? this.eventBus;

    if (!activeSet) {
      this.activeByParent.set(request.parentSessionId, new Set([taskId]));
    } else {
      activeSet.add(taskId);
    }

    bus?.emit({
      type: "subagent.spawned",
      sessionId: request.parentSessionId,
      ...(request.parentTurnId ? { turnId: request.parentTurnId } : {}),
      taskId,
      ...(request.parentItemId ? { parentItemId: request.parentItemId } : {}),
      childSessionId,
      role: request.role,
      depth: childDepth,
      timestamp: createdAt,
    });

    if (request.parentTurnId) {
      bus?.emit({
        type: "item.started",
        sessionId: request.parentSessionId,
        turnId: request.parentTurnId,
        itemId: taskId,
        ...(request.parentItemId ? { parentItemId: request.parentItemId } : {}),
        item: {
          id: taskId,
          turnId: request.parentTurnId,
          ordinal: 0,
          stepIndex: 0,
          kind: "subagent",
          taskId,
          childSessionId,
          role: request.role,
          depth: childDepth,
          prompt: request.prompt,
          status: "in_progress",
          startedAt: createdAt,
          ...(request.parentItemId
            ? { parentItemId: request.parentItemId }
            : {}),
        },
        timestamp: createdAt,
      });
    }

    const registerReady: Promise<void> = this.taskRegistry
      ? Promise.resolve(
          this.taskRegistry.register({
            id: taskId,
            kind: "subagent",
            sessionId: request.parentSessionId,
            title: `subagent:${request.agent ?? request.role}`,
            cwd: request.workspaceDir,
            tty: false,
            outputPath: `subagent://${childSessionId}`,
            startedAt: createdAt,
          }),
        ).then(
          () => undefined,
          () => undefined,
        )
      : Promise.resolve();

    let resolvePrepareReady!: () => void;
    const prepareReady = new Promise<void>((resolve) => {
      resolvePrepareReady = resolve;
    });

    const record: InternalTaskRecord = {
      taskId,
      childSessionId,
      parentSessionId: request.parentSessionId,
      ...(request.parentItemId ? { parentItemId: request.parentItemId } : {}),
      ...(request.parentTurnId ? { parentTurnId: request.parentTurnId } : {}),
      role: request.role,
      depth: childDepth,
      permissionCeiling: effectiveCeiling,
      status: "running",
      createdAt,
      abortController,
      steeredInstructions: [],
      ...(request.workerContext ? { workerContext: request.workerContext } : {}),
      prepareReady,
      resolvePrepareReady,
      registerReady,
      done: Promise.resolve() as unknown as Promise<SubagentResult>,
    };

    const runPromise = this.executeChild(
      record,
      request,
      effectiveMaxSteps,
      bus,
      cleanupParentAbort,
    );
    record.done = runPromise;
    this.tasks.set(taskId, record);
    this.evictSettledTasksIfNeeded(taskId);

    const handle: SubagentHandle = {
      taskId: record.taskId,
      childSessionId: record.childSessionId,
      parentSessionId: record.parentSessionId,
      ...(record.parentItemId ? { parentItemId: record.parentItemId } : {}),
      ...(record.workerContext ? { workerContext: record.workerContext } : {}),
      role: record.role,
      depth: record.depth,
      permissionCeiling: record.permissionCeiling,
      get status() {
        return record.status;
      },
      createdAt: record.createdAt,
      get completedAt() {
        return record.completedAt;
      },
      get worktreePath() {
        return record.worktreePath;
      },
      get branchName() {
        return record.branchName;
      },
      done: runPromise,
    };

    return handle;
  }

  /** Spawns an isolated subagent synchronously and awaits its structured result. */
  async spawnSubagent(request: SpawnSubagentRequest): Promise<SubagentResult> {
    const handle = this.spawn(request);
    return handle.done;
  }

  /**
   * Tool-oriented dispatcher honoring `run_in_background`: awaits initial
   * setup (including worktree creation and `TaskRegistry` registration) and
   * returns `{ taskId, childSessionId, status: "running", backgrounded: true, worktreePath?, branchName? }`
   * when `run_in_background` is true, or awaits completion otherwise.
   */
  async dispatchForTool(request: SpawnSubagentRequest): Promise<{
    taskId: string;
    childSessionId: string;
    status: string;
    ok: boolean;
    summary: string;
    text: string;
    worktreePath?: string;
    branchName?: string;
    backgrounded?: boolean;
  }> {
    const handle = this.spawn(request);
    if (request.run_in_background) {
      const record = this.tasks.get(handle.taskId);
      if (record) {
        await Promise.all([record.prepareReady, record.registerReady]);
        if (record.status !== "running") {
          const settled = await handle.done;
          return {
            taskId: settled.taskId,
            childSessionId: settled.childSessionId,
            status: settled.status,
            ok: settled.ok,
            summary: settled.summary,
            text: settled.text,
            ...(settled.worktreePath ? { worktreePath: settled.worktreePath } : {}),
            ...(settled.branchName ? { branchName: settled.branchName } : {}),
          };
        }
      }
      return {
        taskId: handle.taskId,
        childSessionId: handle.childSessionId,
        status: "running",
        ok: true,
        summary: `Subagent "${request.agent ?? request.role}" started in background (${handle.taskId}).`,
        text: `Subagent "${request.agent ?? request.role}" running in background as task ${handle.taskId}. Call task_output({ taskId: "${handle.taskId}", block: true }) to wait for completion and read its output.`,
        backgrounded: true,
        ...(handle.worktreePath ? { worktreePath: handle.worktreePath } : {}),
        ...(handle.branchName ? { branchName: handle.branchName } : {}),
      };
    }
    const res = await handle.done;
    return {
      taskId: res.taskId,
      childSessionId: res.childSessionId,
      status: res.status,
      ok: res.ok,
      summary: res.summary,
      text: res.text,
      ...(res.worktreePath ? { worktreePath: res.worktreePath } : {}),
      ...(res.branchName ? { branchName: res.branchName } : {}),
    };
  }

  /** Returns the latest text/summary output for a subagent task by `taskId`, if available. */
  getTaskOutput(taskId: string): string | undefined {
    const record = this.tasks.get(taskId);
    if (!record?.result) return undefined;
    return record.result.text || record.result.summary || record.result.error;
  }

  /** Injects a mid-run steering instruction into a running subagent. */
  async steer(taskId: string, instruction: string): Promise<boolean> {
    const record = this.tasks.get(taskId);
    if (!record || record.status !== "running") {
      return false;
    }
    record.steeredInstructions.push(instruction);

    if (this.laneScheduler) {
      try {
        // Queue a steer marker on the child's session lane without blocking caller
        void this.laneScheduler
          .enqueue(
            record.childSessionId,
            () => instruction,
            "steer",
            { payload: { type: "steer", instruction } },
          )
          .catch(() => {
            // Ignore disposal or overflow errors during teardown
          });
      } catch {
        // Non-fatal if scheduler is disposed
      }
    }

    return true;
  }

  /** Awaits the completion of a specific subagent task and returns its structured result. */
  async collect(taskId: string): Promise<SubagentResult> {
    const record = this.tasks.get(taskId);
    if (!record) {
      throw new Error(`Unknown subagent task "${taskId}"`);
    }
    return record.done;
  }

  /** Awaits all tracked subagent tasks (optionally filtered by `parentSessionId`). */
  async collectAll(parentSessionId?: SessionId): Promise<SubagentResult[]> {
    const matching: Promise<SubagentResult>[] = [];
    for (const record of this.tasks.values()) {
      if (
        parentSessionId !== undefined &&
        record.parentSessionId !== parentSessionId
      ) {
        continue;
      }
      matching.push(record.done);
    }
    return Promise.all(matching);
  }

  /** Cancels a running subagent task and triggers cancellation notification. */
  cancel(taskId: string, reason = "Cancelled by parent"): boolean {
    const record = this.tasks.get(taskId);
    if (!record || record.status !== "running") {
      return false;
    }
    record.cancelReason = reason;
    record.abortController.abort(new Error(reason));
    return true;
  }

  /** Lists snapshots of tracked subagent tasks. */
  list(filter?: {
    parentSessionId?: SessionId;
    status?: SubagentStatus;
  }): SubagentTaskSnapshot[] {
    const results: SubagentTaskSnapshot[] = [];
    for (const record of this.tasks.values()) {
      if (
        filter?.parentSessionId !== undefined &&
        record.parentSessionId !== filter.parentSessionId
      ) {
        continue;
      }
      if (filter?.status !== undefined && record.status !== filter.status) {
        continue;
      }
      results.push({
        taskId: record.taskId,
        childSessionId: record.childSessionId,
        parentSessionId: record.parentSessionId,
        ...(record.parentItemId ? { parentItemId: record.parentItemId } : {}),
        role: record.role,
        depth: record.depth,
        permissionCeiling: record.permissionCeiling,
        status: record.status,
        createdAt: record.createdAt,
        completedAt: record.completedAt,
        ...(record.worktreePath ? { worktreePath: record.worktreePath } : {}),
        ...(record.branchName ? { branchName: record.branchName } : {}),
      });
    }
    return results;
  }

  /** Drains and returns buffered `<task-notification>` messages for `parentSessionId`. */
  drainNotifications(parentSessionId: SessionId): string[] {
    const existing = this.pendingNotifications.get(parentSessionId);
    if (!existing || existing.length === 0) {
      return [];
    }
    this.pendingNotifications.delete(parentSessionId);
    return existing;
  }

  /**
   * Evaluates tool permission for a child subagent, strictly clamped to its
   * non-escalating permission ceiling.
   */
  evaluateToolPermission(
    taskId: string,
    tool: PermissionToolTarget,
    args: Record<string, unknown> = {},
  ): PermissionDecision {
    const record = this.tasks.get(taskId);
    const ceiling = record?.permissionCeiling ?? "deny";
    if (this.permissionEngine) {
      return this.permissionEngine.evaluate(tool, args, ceiling);
    }
    return clampPermission(tool.permission ?? "ask", ceiling);
  }

  private async executeChild(
    record: InternalTaskRecord,
    request: SpawnSubagentRequest,
    maxSteps: number,
    bus: EventBus | undefined,
    cleanupParentAbort: (() => void) | undefined,
  ): Promise<SubagentResult> {
    const startMs = Date.now();

    const abortPromise = new Promise<never>((_resolve, reject) => {
      if (record.abortController.signal.aborted) {
        reject(
          record.abortController.signal.reason ??
            new Error(record.cancelReason ?? "Subagent aborted"),
        );
        return;
      }
      record.abortController.signal.addEventListener(
        "abort",
        () => {
          reject(
            record.abortController.signal.reason ??
              new Error(record.cancelReason ?? "Subagent aborted"),
          );
        },
        { once: true },
      );
    });

    let result: SubagentResult;
    let actualStepsUsed = 0;
    let resolvedTurnSteps = 0;
    let observedStartedSteps = 0;
    let observedCompletedSteps = 0;
    let observedTurnStepCount = 0;

    const unsubscribeStepEvents = bus
      ? bus.subscribe("*", (event) => {
          if (event.sessionId !== record.childSessionId) {
            return;
          }
          if (event.type === "step.started") {
            observedStartedSteps += 1;
          } else if (event.type === "step.completed") {
            observedCompletedSteps += 1;
          } else if (
            event.type === "turn.completed" &&
            typeof event.stepCount === "number"
          ) {
            observedTurnStepCount = Math.max(
              observedTurnStepCount,
              event.stepCount,
            );
          }
        })
      : undefined;

    try {
      let effectiveWorkspaceDir = request.workspaceDir;
      let persona: ResolvedAgentPersona | undefined;

      try {
        // 1. Resolve optional `.agent.md` persona (`E13-S04`)
        const personaName = request.agent ?? request.role;
        persona = this.agentPersonaResolver
          ? ((await this.agentPersonaResolver(personaName)) ?? undefined)
          : undefined;

        // Clamp persona ceiling against parent ceiling (never escalate!)
        if (persona?.permissionCeiling) {
          record.permissionCeiling = clampPermission(
            persona.permissionCeiling,
            record.permissionCeiling,
          );
        }

        const effectiveIsolation =
          request.isolation ?? persona?.isolation ?? "inherit";

        // 2. Provision isolated git worktree when requested (`E13-S03`)
        if (effectiveIsolation === "worktree" && this.worktreeManager) {
          const wt = await this.worktreeManager.create({
            name: `${record.role}-${record.taskId.slice(0, 8)}`,
            sessionId: record.childSessionId,
          });
          record.worktreeHandle = wt;
          record.worktreePath = wt.path;
          record.branchName = wt.branchName;
          effectiveWorkspaceDir = wt.path;
        }
      } finally {
        record.resolvePrepareReady();
      }

      const effectiveMaxSteps =
        persona?.maxSteps !== undefined
          ? Math.min(maxSteps, persona.maxSteps)
          : maxSteps;

      const scopedToolRegistry = this.toolRegistryFactory?.(
        persona,
        request.workerContext,
      );

      const engineWithModel = this.engine as {
        getModelId?: (sid?: string) => string;
      };
      const parentModelId =
        typeof engineWithModel.getModelId === "function"
          ? engineWithModel.getModelId(record.parentSessionId)
          : undefined;
      const defaultEngineModelId =
        typeof engineWithModel.getModelId === "function"
          ? engineWithModel.getModelId(undefined)
          : undefined;
      const inheritedModelId =
        persona?.modelId ??
        request.cacheSafeParams?.modelId ??
        (parentModelId && parentModelId !== defaultEngineModelId
          ? parentModelId
          : undefined);

      let turnResult: { text: string; steps: number; usage: TokenUsage };

      if (request.fork && request.parentMessages) {
        // Fork via CacheSafeParams for KV-cache sharing (`E13-S04`)
        const forkPromise = forkSubagent({
          engine: this.engine,
          parentSessionId: record.parentSessionId,
          parentMessages: request.parentMessages,
          forkPrompt: request.prompt,
          childSessionId: record.childSessionId,
          role: record.role,
          workspaceDir: effectiveWorkspaceDir,
          parentDepth: record.depth - 1,
          parentPermissionCeiling: record.permissionCeiling,
          permissionCeiling: record.permissionCeiling,
          maxSteps: effectiveMaxSteps,
          abortSignal: record.abortController.signal,
          eventBus: bus,
          cacheSafeParams: {
            ...request.cacheSafeParams,
            ...(persona?.systemPrompt
              ? { systemPrompt: persona.systemPrompt }
              : {}),
            ...(inheritedModelId ? { modelId: inheritedModelId } : {}),
            ...(persona?.effortLevel
              ? { effortLevel: persona.effortLevel }
              : {}),
            ...(scopedToolRegistry
              ? { toolRegistry: scopedToolRegistry }
              : {}),
          },
        });
        void forkPromise.then(
          (res) => {
            resolvedTurnSteps = Math.max(resolvedTurnSteps, res.steps);
          },
          () => {},
        );
        const forkRes = await Promise.race([forkPromise, abortPromise]);
        if (!forkRes.ok) {
          throw new Error(forkRes.error ?? "Forked subagent failed");
        }
        turnResult = {
          text: forkRes.text,
          steps: forkRes.steps,
          usage: forkRes.usage,
        };
      } else {
        const turnPromise = this.engine.runTurn(
          record.childSessionId,
          request.prompt,
          {
            channel: "subagent",
            workspaceDir: effectiveWorkspaceDir,
            abortSignal: record.abortController.signal,
            permissionCeiling: record.permissionCeiling,
            agentDepth: record.depth,
            parentSessionId: record.parentSessionId,
            ...(record.parentItemId ? { parentItemId: record.parentItemId } : {}),
            maxSteps: effectiveMaxSteps,
            ...(persona?.systemPrompt !== undefined
              ? { systemPrompt: persona.systemPrompt }
              : {}),
            ...(inheritedModelId !== undefined
              ? { modelId: inheritedModelId }
              : {}),
            ...(persona?.effortLevel !== undefined
              ? { effortLevel: persona.effortLevel }
              : {}),
            ...(persona?.allowedTools !== undefined
              ? { allowedTools: persona.allowedTools }
              : {}),
            ...(persona?.disallowedTools !== undefined
              ? { disallowedTools: persona.disallowedTools }
              : {}),
            ...(scopedToolRegistry !== undefined
              ? { toolRegistry: scopedToolRegistry }
              : {}),
            requestInteractiveApproval: request.onPermissionRequest
              ? async (req) => {
                  if (record.permissionCeiling === "deny") {
                    return {
                      decision: "deny",
                      reason: "Subagent permission ceiling is deny",
                    };
                  }
                  const decision = await request.onPermissionRequest!({
                    workerId: request.workerId ?? record.taskId,
                    role: record.role,
                    parentSessionId: record.parentSessionId,
                    childSessionId: record.childSessionId,
                    toolName: req.toolName,
                    args: req.args,
                    reason: req.reason,
                  });
                  return { decision };
                }
              : undefined,
          },
        );
        // Prevent unhandled rejection if abort wins the race and capture steps if resolved
        void turnPromise.then(
          (res) => {
            resolvedTurnSteps = Math.max(resolvedTurnSteps, res.steps);
          },
          () => {},
        );

        turnResult = await Promise.race([turnPromise, abortPromise]);
      }

      actualStepsUsed = Math.max(
        turnResult.steps,
        resolvedTurnSteps,
        observedTurnStepCount,
        observedCompletedSteps,
        observedStartedSteps,
      );

      const summary = buildSummary(turnResult.text);
      record.status = "completed";
      record.completedAt = Date.now();

      result = {
        taskId: record.taskId,
        childSessionId: record.childSessionId,
        parentSessionId: record.parentSessionId,
        ...(record.parentItemId ? { parentItemId: record.parentItemId } : {}),
        role: record.role,
        status: "completed",
        ok: true,
        summary,
        text: turnResult.text,
        steps: turnResult.steps,
        usage: turnResult.usage,
        depth: record.depth,
        permissionCeiling: record.permissionCeiling,
        durationMs: record.completedAt - startMs,
        steeredInstructions: [...record.steeredInstructions],
        ...(record.worktreePath ? { worktreePath: record.worktreePath } : {}),
        ...(record.branchName ? { branchName: record.branchName } : {}),
      };
    } catch (err) {
      // Allow a single microtask turn so an aborting engine resolving synchronously can report its steps
      await Promise.resolve();
      const errSteps =
        err &&
        typeof err === "object" &&
        "steps" in err &&
        typeof (err as { steps?: unknown }).steps === "number"
          ? Math.max(0, Math.floor((err as { steps: number }).steps))
          : 0;
      actualStepsUsed = Math.max(
        actualStepsUsed,
        resolvedTurnSteps,
        errSteps,
        observedTurnStepCount,
        observedCompletedSteps,
        observedStartedSteps,
      );

      const isCancelled = record.abortController.signal.aborted;
      const errorMessage =
        record.cancelReason ??
        (err instanceof Error ? err.message : String(err));
      record.status = isCancelled ? "cancelled" : "failed";
      record.completedAt = Date.now();

      result = {
        taskId: record.taskId,
        childSessionId: record.childSessionId,
        parentSessionId: record.parentSessionId,
        ...(record.parentItemId ? { parentItemId: record.parentItemId } : {}),
        role: record.role,
        status: isCancelled ? "cancelled" : "failed",
        ok: false,
        summary: buildSummary("", errorMessage),
        text: "",
        steps: actualStepsUsed,
        usage: emptyUsage(),
        depth: record.depth,
        permissionCeiling: record.permissionCeiling,
        durationMs: record.completedAt - startMs,
        error: errorMessage,
        steeredInstructions: [...record.steeredInstructions],
        ...(record.worktreePath ? { worktreePath: record.worktreePath } : {}),
        ...(record.branchName ? { branchName: record.branchName } : {}),
      };
    } finally {
      record.resolvePrepareReady();
      unsubscribeStepEvents?.();
      this.stepBudget?.settle(maxSteps, actualStepsUsed);
      cleanupParentAbort?.();
      const set = this.activeByParent.get(record.parentSessionId);
      if (set) {
        set.delete(record.taskId);
        if (set.size === 0) {
          this.activeByParent.delete(record.parentSessionId);
        }
      }
      this.evictSettledTasksIfNeeded(record.taskId);
    }

    record.result = result;

    bus?.emit({
      type: "subagent.completed",
      sessionId: record.parentSessionId,
      ...(record.parentTurnId ? { turnId: record.parentTurnId } : {}),
      taskId: record.taskId,
      ...(record.parentItemId ? { parentItemId: record.parentItemId } : {}),
      childSessionId: record.childSessionId,
      ok: result.ok,
      summary: result.summary,
      timestamp: record.completedAt ?? Date.now(),
    });

    if (record.parentTurnId) {
      bus?.emit({
        type: "item.completed",
        sessionId: record.parentSessionId,
        turnId: record.parentTurnId,
        itemId: record.taskId,
        ...(record.parentItemId ? { parentItemId: record.parentItemId } : {}),
        item: {
          id: record.taskId,
          turnId: record.parentTurnId,
          ordinal: 0,
          stepIndex: 0,
          kind: "subagent",
          taskId: record.taskId,
          childSessionId: record.childSessionId,
          role: record.role,
          depth: record.depth,
          summary: result.summary,
          ok: result.ok,
          ...(result.error ? { error: result.error } : {}),
          status: result.status,
          startedAt: record.createdAt,
          endedAt: record.completedAt ?? Date.now(),
          ...(record.parentItemId ? { parentItemId: record.parentItemId } : {}),
        },
        timestamp: record.completedAt ?? Date.now(),
      });
    }

    if (this.taskRegistry) {
      await record.registerReady;
      const taskStatus =
        result.status === "completed"
          ? "completed"
          : result.status === "cancelled"
            ? "killed"
            : "failed";
      try {
        await this.taskRegistry.finish(record.taskId, taskStatus, {
          exitCode: result.ok ? 0 : 1,
          tail: result.summary,
          notify: true,
          userCancelled: result.status === "cancelled",
        });
      } catch {
        // Non-fatal if persistent task store fails
      }
    }

    const notification = formatTaskNotification(result);
    this.enqueueNotification(record.parentSessionId, notification);

    if (this.onTaskNotification) {
      await this.onTaskNotification(record.parentSessionId, notification, result);
    }

    return result;
  }
}

/**
 * Convenience helper to spawn a single isolated subagent synchronously.
 */
export async function spawnSubagent(
  engine: Pick<AgentEngine, "runTurn">,
  request: SpawnSubagentRequest,
): Promise<SubagentResult> {
  const orchestrator = new SubagentOrchestrator({
    engine,
    eventBus: request.eventBus,
    defaultPermissionCeiling: request.parentPermissionCeiling ?? "ask",
  });
  return orchestrator.spawnSubagent(request);
}

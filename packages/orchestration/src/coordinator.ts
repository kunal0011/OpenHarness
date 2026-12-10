import type {
  AgentEngine,
  EventBus,
  PermissionDecision,
  SessionId,
} from "@harness/core";
import { clampPermission } from "@harness/sandbox";
import type {
  SubagentHandle,
  SubagentOrchestrator,
  SubagentResult,
} from "./subagent-orchestrator";
import type { SwarmMailbox } from "./mailbox";
import type { SharedTaskGraph } from "./task-graph";
import type { WorktreeHandle, WorktreeManager } from "./worktree-manager";

export interface WorkerPermissionRequest {
  workerId: string;
  role: string;
  parentSessionId: SessionId;
  childSessionId?: SessionId;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
}

export type WorkerPermissionRequestHandler = (
  request: WorkerPermissionRequest,
) => PermissionDecision | Promise<PermissionDecision>;

export interface CoordinatorWorkerContext {
  workerId: string;
  role: string;
  parentSessionId: SessionId;
  mailbox?: SwarmMailbox;
  taskGraph?: SharedTaskGraph;
  requestPermission: (request: {
    toolName: string;
    args: Record<string, unknown>;
    reason?: string;
    childSessionId?: SessionId;
  }) => Promise<PermissionDecision>;
}

export interface CoordinatorWorkerSpec {
  id?: string;
  role: string;
  prompt: string;
  taskId?: string;
  /** When `true` and a `WorktreeManager` is provided, runs this worker in an isolated git worktree. */
  mutating?: boolean;
  permissionCeiling?: PermissionDecision;
  maxSteps?: number;
  workspaceDir?: string;
  onPermissionRequest?: WorkerPermissionRequestHandler;
}

export interface CoordinatorModeOptions {
  orchestrator: SubagentOrchestrator;
  worktreeManager?: WorktreeManager;
  engine?: Pick<AgentEngine, "runTurn">;
  eventBus?: EventBus;
  defaultPermissionCeiling?: PermissionDecision;
  mailbox?: SwarmMailbox;
  taskGraph?: SharedTaskGraph;
  onWorkerPermissionRequest?: WorkerPermissionRequestHandler;
}

export interface CoordinatorRunOptions {
  parentSessionId: SessionId;
  goal: string;
  workers: CoordinatorWorkerSpec[];
  parentDepth?: number;
  parentPermissionCeiling?: PermissionDecision;
  /** Merge successful mutating worker worktrees back into the main repo. Defaults to `true`. */
  mergeWorktrees?: boolean;
  /** Run an LLM synthesis turn over collected worker results when `engine` is available. Defaults to `false`. */
  synthesize?: boolean;
  abortSignal?: AbortSignal;
  mailbox?: SwarmMailbox;
  taskGraph?: SharedTaskGraph;
  onWorkerPermissionRequest?: WorkerPermissionRequestHandler;
}

export interface CoordinatorWorkerWorktreeInfo {
  id: string;
  branchName: string;
  path: string;
  merged: boolean;
  conflict: boolean;
  mergeError?: string;
}

export interface CoordinatorWorkerOutcome {
  workerId: string;
  role: string;
  result: SubagentResult;
  worktree?: CoordinatorWorkerWorktreeInfo;
}

export interface CoordinatorResult {
  ok: boolean;
  goal: string;
  parentSessionId: SessionId;
  workers: CoordinatorWorkerOutcome[];
  synthesis: string;
  totalSteps: number;
  durationMs: number;
  mergeConflicts: string[];
}

function buildDeterministicSynthesis(
  goal: string,
  outcomes: readonly CoordinatorWorkerOutcome[],
  mergeConflicts: readonly string[],
): string {
  const lines: string[] = [`Coordinator summary for: ${goal}`];
  for (const outcome of outcomes) {
    const status = outcome.result.ok ? "ok" : outcome.result.status;
    const wtNote = outcome.worktree
      ? outcome.worktree.merged
        ? ` [merged ${outcome.worktree.branchName}]`
        : outcome.worktree.conflict
          ? ` [merge conflict on ${outcome.worktree.branchName}]`
          : ` [no changes on ${outcome.worktree.branchName}]`
      : "";
    lines.push(
      `- ${outcome.workerId} (${outcome.role}, ${status})${wtNote}: ${outcome.result.summary}`,
    );
  }
  if (mergeConflicts.length > 0) {
    lines.push(`Merge conflicts detected: ${mergeConflicts.join(", ")}`);
  }
  return lines.join("\n");
}

/**
 * Multi-agent coordinator that dispatches parallel workers (optionally in
 * isolated git worktrees for mutating tasks), merges changes safely in
 * deterministic order, cleans up all worktrees, and aggregates results into a
 * final synthesis.
 */
export class CoordinatorMode {
  private readonly orchestrator: SubagentOrchestrator;
  private readonly worktreeManager?: WorktreeManager;
  private readonly engine?: Pick<AgentEngine, "runTurn">;
  private readonly eventBus?: EventBus;
  private readonly defaultPermissionCeiling: PermissionDecision;
  readonly mailbox?: SwarmMailbox;
  readonly taskGraph?: SharedTaskGraph;
  readonly onWorkerPermissionRequest?: WorkerPermissionRequestHandler;

  constructor(options: CoordinatorModeOptions) {
    this.orchestrator = options.orchestrator;
    this.worktreeManager = options.worktreeManager;
    this.engine = options.engine;
    this.eventBus = options.eventBus;
    this.defaultPermissionCeiling = options.defaultPermissionCeiling ?? "ask";
    this.mailbox = options.mailbox;
    this.taskGraph = options.taskGraph;
    this.onWorkerPermissionRequest = options.onWorkerPermissionRequest;
  }

  /** Creates a worker coordination context bound to mailbox, task graph, and permission bubbling. */
  createWorkerContext(
    workerId: string,
    role: string,
    parentSessionId: SessionId,
    overrides?: {
      mailbox?: SwarmMailbox;
      taskGraph?: SharedTaskGraph;
      permissionCeiling?: PermissionDecision;
      onWorkerPermissionRequest?: WorkerPermissionRequestHandler;
    },
  ): CoordinatorWorkerContext {
    const mailbox = overrides?.mailbox ?? this.mailbox;
    const taskGraph = overrides?.taskGraph ?? this.taskGraph;
    const handler =
      overrides?.onWorkerPermissionRequest ?? this.onWorkerPermissionRequest;
    const ceiling =
      overrides?.permissionCeiling ?? this.defaultPermissionCeiling;

    return {
      workerId,
      role,
      parentSessionId,
      mailbox,
      taskGraph,
      requestPermission: async (req) => {
        if (ceiling === "deny") {
          return "deny";
        }
        if (!handler) {
          return clampPermission("ask", ceiling);
        }
        const decision = await handler({
          workerId,
          role,
          parentSessionId,
          childSessionId: req.childSessionId,
          toolName: req.toolName,
          args: req.args,
          reason: req.reason,
        });
        return decision;
      },
    };
  }

  async run(options: CoordinatorRunOptions): Promise<CoordinatorResult> {
    const startMs = Date.now();
    const parentDepth = options.parentDepth ?? 0;
    const parentCeiling =
      options.parentPermissionCeiling ?? this.defaultPermissionCeiling;
    const mergeWorktrees = options.mergeWorktrees ?? true;
    const activeMailbox = options.mailbox ?? this.mailbox;
    const activeTaskGraph = options.taskGraph ?? this.taskGraph;
    const activePermissionHandler =
      options.onWorkerPermissionRequest ?? this.onWorkerPermissionRequest;

    const createdWorktrees: Array<{
      workerIndex: number;
      workerId: string;
      handle: WorktreeHandle;
    }> = [];
    const worktreeByWorkerIndex = new Map<number, WorktreeHandle>();
    const spawnedHandles: Array<{
      idx: number;
      workerId: string;
      spec: CoordinatorWorkerSpec;
      handle: SubagentHandle;
      wt?: WorktreeHandle;
    }> = [];
    let settledAll = false;

    try {
      // 1. Provision isolated git worktrees for mutating workers
      if (this.worktreeManager) {
        for (let i = 0; i < options.workers.length; i += 1) {
          const spec = options.workers[i];
          if (!spec || !spec.mutating) continue;
          const workerId = spec.id ?? `worker-${i + 1}`;
          const wt = await this.worktreeManager.create({
            name: `${workerId}-${spec.role}`,
          });
          createdWorktrees.push({ workerIndex: i, workerId, handle: wt });
          worktreeByWorkerIndex.set(i, wt);
        }
      }

      // 2. Spawn workers incrementally so partial-spawn failures cancel & await prior workers
      for (let idx = 0; idx < options.workers.length; idx += 1) {
        const spec = options.workers[idx];
        if (!spec) continue;
        const workerId = spec.id ?? `worker-${idx + 1}`;
        const wt = worktreeByWorkerIndex.get(idx);
        const effectiveCeiling = clampPermission(
          spec.permissionCeiling ?? parentCeiling,
          parentCeiling,
        );
        const workerPermissionHandler =
          spec.onPermissionRequest ?? activePermissionHandler;
        const workerCtx = this.createWorkerContext(
          workerId,
          spec.role,
          options.parentSessionId,
          {
            mailbox: activeMailbox,
            taskGraph: activeTaskGraph,
            permissionCeiling: effectiveCeiling,
            onWorkerPermissionRequest: workerPermissionHandler,
          },
        );
        if (spec.taskId && activeTaskGraph) {
          const existingTasks = await activeTaskGraph.listTasks();
          const target = existingTasks.find((t) => t.id === spec.taskId);
          if (target && target.status === "pending") {
            await activeTaskGraph.claimTask(spec.taskId, workerId);
          }
        }
        const handle = this.orchestrator.spawn({
          parentSessionId: options.parentSessionId,
          role: spec.role,
          prompt: spec.prompt,
          workerId,
          workspaceDir: wt?.path ?? spec.workspaceDir,
          parentDepth,
          parentPermissionCeiling: parentCeiling,
          permissionCeiling: effectiveCeiling,
          maxSteps: spec.maxSteps,
          abortSignal: options.abortSignal,
          eventBus: this.eventBus,
          onPermissionRequest: workerPermissionHandler
            ? (req) =>
                workerCtx.requestPermission({
                  toolName: req.toolName,
                  args: req.args,
                  reason: req.reason,
                  childSessionId: req.childSessionId,
                })
            : undefined,
        });
        spawnedHandles.push({ idx, workerId, spec, handle, wt });
      }

      // 3. Collect all worker results
      const settled = await Promise.all(
        spawnedHandles.map(async (entry) => {
          const result = await entry.handle.done;
          if (entry.spec.taskId && activeTaskGraph) {
            if (result.ok) {
              await activeTaskGraph.completeTask(
                entry.spec.taskId,
                result.summary,
              );
            } else {
              await activeTaskGraph.failTask(
                entry.spec.taskId,
                result.error ?? result.summary,
              );
            }
          }
          return { ...entry, result };
        }),
      );
      settledAll = true;

      // 4. Sequentially merge successful mutating worktrees in deterministic order
      const mergeConflicts: string[] = [];
      let mergeFailed = false;
      const outcomes: CoordinatorWorkerOutcome[] = [];

      for (const item of settled) {
        let wtInfo: CoordinatorWorkerWorktreeInfo | undefined;

        if (item.wt && this.worktreeManager) {
          if (mergeWorktrees && item.result.ok) {
            const mergeRes = await this.worktreeManager.merge(item.wt, {
              commitMessage: `feat(${item.spec.role}): ${item.workerId} changes`,
              mergeMessage: `Merge worker ${item.workerId} (${item.spec.role})`,
            });
            wtInfo = {
              id: item.wt.id,
              branchName: item.wt.branchName,
              path: item.wt.path,
              merged: mergeRes.merged,
              conflict: mergeRes.conflict,
              mergeError: mergeRes.error,
            };
            if (!mergeRes.ok) {
              mergeFailed = true;
              if (mergeRes.conflict) {
                mergeConflicts.push(item.workerId);
              }
            }
          } else {
            wtInfo = {
              id: item.wt.id,
              branchName: item.wt.branchName,
              path: item.wt.path,
              merged: false,
              conflict: false,
            };
          }
        }

        outcomes.push({
          workerId: item.workerId,
          role: item.spec.role,
          result: item.result,
          worktree: wtInfo,
        });
      }

      // 5. Build final synthesis (optional LLM synthesis turn or deterministic summary)
      const structuredSummary = buildDeterministicSynthesis(
        options.goal,
        outcomes,
        mergeConflicts,
      );

      let synthesis = structuredSummary;
      let synthesisSteps = 0;

      if (options.synthesize && this.engine) {
        const synthSessionId = `coordinator:synthesis:${options.parentSessionId}:${crypto.randomUUID().slice(0, 8)}`;
        const synthTurn = await this.engine.runTurn(
          synthSessionId,
          `Synthesize the worker outcomes for goal "${options.goal}":\n\n${structuredSummary}`,
          {
            channel: "subagent",
            permissionCeiling: clampPermission("deny", parentCeiling),
            agentDepth: parentDepth + 1,
            parentSessionId: options.parentSessionId,
            abortSignal: options.abortSignal,
            maxSteps: 1,
            bypassLane: true,
          },
        );
        synthesis = synthTurn.text || structuredSummary;
        synthesisSteps = synthTurn.steps;
      }

      const totalSteps =
        outcomes.reduce((acc, item) => acc + item.result.steps, 0) +
        synthesisSteps;
      const allWorkersOk = outcomes.every((item) => item.result.ok);

      return {
        ok: allWorkersOk && !mergeFailed && mergeConflicts.length === 0,
        goal: options.goal,
        parentSessionId: options.parentSessionId,
        workers: outcomes,
        synthesis,
        totalSteps,
        durationMs: Date.now() - startMs,
        mergeConflicts,
      };
    } finally {
      if (!settledAll && spawnedHandles.length > 0) {
        for (const entry of spawnedHandles) {
          this.orchestrator.cancel(
            entry.handle.taskId,
            "Coordinator aborted before all workers settled",
          );
        }
        await Promise.allSettled(
          spawnedHandles.map((entry) => entry.handle.done),
        );
      }
      if (this.worktreeManager && createdWorktrees.length > 0) {
        for (const entry of createdWorktrees) {
          await this.worktreeManager.remove(entry.handle, {
            force: true,
            deleteBranch: true,
          });
        }
        await this.worktreeManager.prune();
      }
    }
  }
}

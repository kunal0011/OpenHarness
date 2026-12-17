import type {
  AgentEngine,
  EventBus,
  PermissionDecision,
  SessionId,
  SharedArtifactManager,
} from "@harness/core";
import { clampPermission } from "@harness/sandbox";
import type { FileLockManager } from "./file-lock";
import type {
  SubagentHandle,
  SubagentOrchestrator,
  SubagentResult,
} from "./subagent-orchestrator";
import type { SwarmMailbox } from "./mailbox";
import { CyclicDependencyError, type SharedTaskGraph, type TaskNode } from "./task-graph";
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
  fileLockManager?: FileLockManager;
  sharedArtifactManager?: SharedArtifactManager;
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
  /** Optional intra-batch worker IDs or task IDs that must complete before this worker starts. */
  dependsOn?: string[];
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
  fileLockManager?: FileLockManager;
  sharedArtifactManager?: SharedArtifactManager;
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
  fileLockManager?: FileLockManager;
  sharedArtifactManager?: SharedArtifactManager;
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
  readonly fileLockManager?: FileLockManager;
  readonly sharedArtifactManager?: SharedArtifactManager;
  readonly onWorkerPermissionRequest?: WorkerPermissionRequestHandler;

  constructor(options: CoordinatorModeOptions) {
    this.orchestrator = options.orchestrator;
    this.worktreeManager = options.worktreeManager;
    this.engine = options.engine;
    this.eventBus = options.eventBus;
    this.defaultPermissionCeiling = options.defaultPermissionCeiling ?? "ask";
    this.mailbox = options.mailbox;
    this.taskGraph = options.taskGraph;
    this.fileLockManager = options.fileLockManager;
    this.sharedArtifactManager = options.sharedArtifactManager;
    this.onWorkerPermissionRequest = options.onWorkerPermissionRequest;
  }

  /** Creates a worker coordination context bound to mailbox, task graph, file locks, shared artifacts, and permission bubbling. */
  createWorkerContext(
    workerId: string,
    role: string,
    parentSessionId: SessionId,
    overrides?: {
      mailbox?: SwarmMailbox;
      taskGraph?: SharedTaskGraph;
      fileLockManager?: FileLockManager;
      sharedArtifactManager?: SharedArtifactManager;
      permissionCeiling?: PermissionDecision;
      onWorkerPermissionRequest?: WorkerPermissionRequestHandler;
    },
  ): CoordinatorWorkerContext {
    const mailbox = overrides?.mailbox ?? this.mailbox;
    const taskGraph = overrides?.taskGraph ?? this.taskGraph;
    const fileLockManager = overrides?.fileLockManager ?? this.fileLockManager;
    const sharedArtifactManager =
      overrides?.sharedArtifactManager ?? this.sharedArtifactManager;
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
      fileLockManager,
      sharedArtifactManager,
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
    const activeFileLockManager =
      options.fileLockManager ?? this.fileLockManager;
    const activeSharedArtifactManager =
      options.sharedArtifactManager ?? this.sharedArtifactManager;
    const activePermissionHandler =
      options.onWorkerPermissionRequest ?? this.onWorkerPermissionRequest;

    const activeTaskById = new Map<string, TaskNode>();
    if (activeTaskGraph) {
      const existingTasks = await activeTaskGraph.listTasks();
      for (const task of existingTasks) {
        activeTaskById.set(task.id, task);
      }
    }

    // Build intra-batch dependency graph and partition workers into topological waves
    const workerCount = options.workers.length;
    const workerIds = options.workers.map(
      (spec, i) => spec?.id ?? `worker-${i + 1}`,
    );
    const indexByWorkerId = new Map<string, number>();
    const indexByTaskId = new Map<string, number>();
    for (let i = 0; i < workerCount; i += 1) {
      const spec = options.workers[i];
      if (!spec) continue;
      indexByWorkerId.set(workerIds[i]!, i);
      if (spec.taskId) {
        indexByTaskId.set(spec.taskId, i);
      }
    }

    const upstreamIndicesByWorker = new Map<number, Set<number>>();
    const dependentsByWorker = new Map<number, number[]>();
    const inDegree = new Map<number, number>();
    const activeIndices: number[] = [];

    for (let i = 0; i < workerCount; i += 1) {
      const spec = options.workers[i];
      if (!spec) continue;
      activeIndices.push(i);
      upstreamIndicesByWorker.set(i, new Set());
      dependentsByWorker.set(i, []);
      inDegree.set(i, 0);
    }

    for (const i of activeIndices) {
      const spec = options.workers[i]!;
      const workerId = workerIds[i]!;
      const upstreams = upstreamIndicesByWorker.get(i)!;

      for (const rawDep of spec.dependsOn ?? []) {
        const dep = rawDep.trim();
        if (!dep) continue;
        const depIdx = indexByWorkerId.get(dep) ?? indexByTaskId.get(dep);
        if (depIdx === i) {
          throw new CyclicDependencyError(workerId, [workerId, workerId]);
        }
        if (depIdx !== undefined) {
          upstreams.add(depIdx);
        }
      }

      if (spec.taskId) {
        const taskNode = activeTaskById.get(spec.taskId);
        if (taskNode) {
          for (const depTaskId of taskNode.dependsOn) {
            const depIdx = indexByTaskId.get(depTaskId);
            if (depIdx === i) {
              throw new CyclicDependencyError(workerId, [workerId, workerId]);
            }
            if (depIdx !== undefined) {
              upstreams.add(depIdx);
            }
          }
        }
      }

      for (const depIdx of upstreams) {
        dependentsByWorker.get(depIdx)!.push(i);
      }
      inDegree.set(i, upstreams.size);
    }

    const waves: number[][] = [];
    const remaining = new Set<number>(activeIndices);
    while (remaining.size > 0) {
      const wave: number[] = [];
      for (const i of remaining) {
        if ((inDegree.get(i) ?? 0) === 0) {
          wave.push(i);
        }
      }
      if (wave.length === 0) {
        const firstIdx = remaining.values().next().value!;
        throw new CyclicDependencyError(
          workerIds[firstIdx]!,
          Array.from(remaining).map((idx) => workerIds[idx]!),
        );
      }
      waves.push(wave);
      for (const i of wave) {
        remaining.delete(i);
        for (const dep of dependentsByWorker.get(i) ?? []) {
          inDegree.set(dep, (inDegree.get(dep) ?? 1) - 1);
        }
      }
    }

    const pendingWorktrees = new Map<string, WorktreeHandle>();
    const activeWaveHandles = new Set<{
      idx: number;
      workerId: string;
      spec: CoordinatorWorkerSpec;
      handle: SubagentHandle;
      settled: boolean;
    }>();
    const allSpawnedWorkers: Array<{
      workerId: string;
      childSessionId: SessionId;
    }> = [];
    const outcomeByIndex = new Map<number, CoordinatorWorkerOutcome>();
    const mergeConflicts: string[] = [];
    let mergeFailed = false;

    try {
      for (const wave of waves) {
        const readyIndices: number[] = [];

        for (const idx of wave) {
          const spec = options.workers[idx]!;
          const workerId = workerIds[idx]!;

          // Check whether any intra-batch or external task dependency failed
          const failedUpstreamIds: string[] = [];
          for (const upIdx of upstreamIndicesByWorker.get(idx) ?? []) {
            const upOutcome = outcomeByIndex.get(upIdx);
            if (!upOutcome || !upOutcome.result.ok) {
              failedUpstreamIds.push(workerIds[upIdx]!);
            }
          }
          if (spec.taskId) {
            const taskNode = activeTaskById.get(spec.taskId);
            if (taskNode) {
              for (const depTaskId of taskNode.dependsOn) {
                if (
                  !indexByTaskId.has(depTaskId) &&
                  activeTaskById.get(depTaskId)?.status === "failed"
                ) {
                  failedUpstreamIds.push(depTaskId);
                }
              }
            }
          }

          if (failedUpstreamIds.length > 0) {
            const effectiveCeiling = clampPermission(
              spec.permissionCeiling ?? parentCeiling,
              parentCeiling,
            );
            const errorMsg = `Skipped due to failed upstream dependency: ${failedUpstreamIds.join(", ")}`;
            outcomeByIndex.set(idx, {
              workerId,
              role: spec.role,
              result: {
                taskId: spec.taskId ?? `skipped-${workerId}`,
                childSessionId: `skipped:${options.parentSessionId}:${workerId}`,
                parentSessionId: options.parentSessionId,
                role: spec.role,
                status: "failed",
                ok: false,
                summary: errorMsg,
                text: "",
                steps: 0,
                usage: {
                  inputTokens: 0,
                  outputTokens: 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                },
                depth: parentDepth + 1,
                permissionCeiling: effectiveCeiling,
                durationMs: 0,
                error: errorMsg,
                steeredInstructions: [],
              },
            });
            continue;
          }

          readyIndices.push(idx);
        }

        if (readyIndices.length === 0) {
          continue;
        }

        const worktreeByWorkerIndex = new Map<number, WorktreeHandle>();
        const waveSpawned: Array<{
          idx: number;
          workerId: string;
          spec: CoordinatorWorkerSpec;
          handle: SubagentHandle;
          wt?: WorktreeHandle;
          settled: boolean;
        }> = [];

        try {
          // 1. Provision isolated git worktrees for mutating workers in this wave
          if (this.worktreeManager) {
            for (const i of readyIndices) {
              const spec = options.workers[i]!;
              if (!spec.mutating) continue;
              const workerId = workerIds[i]!;
              const wt = await this.worktreeManager.create({
                name: `${workerId}-${spec.role}`,
              });
              pendingWorktrees.set(wt.id, wt);
              worktreeByWorkerIndex.set(i, wt);
            }
          }

          // 2. Spawn workers in this wave incrementally so partial-spawn failures cancel & await prior workers
          for (const idx of readyIndices) {
            const spec = options.workers[idx]!;
            const workerId = workerIds[idx]!;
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
                fileLockManager: activeFileLockManager,
                sharedArtifactManager: activeSharedArtifactManager,
                permissionCeiling: effectiveCeiling,
                onWorkerPermissionRequest: workerPermissionHandler,
              },
            );
            if (spec.taskId && activeTaskGraph) {
              const target = activeTaskById.get(spec.taskId);
              if (target && target.status === "pending") {
                const claimed = await activeTaskGraph.claimTask(
                  spec.taskId,
                  workerId,
                );
                activeTaskById.set(spec.taskId, claimed);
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
              workerContext: workerCtx,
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
            const entry = {
              idx,
              workerId,
              spec,
              handle,
              wt,
              settled: false,
            };
            waveSpawned.push(entry);
            activeWaveHandles.add(entry);
            allSpawnedWorkers.push({
              workerId,
              childSessionId: handle.childSessionId,
            });
          }

          // 3. Collect all worker results in this wave
          const settled = await Promise.all(
            waveSpawned.map(async (entry) => {
              const result = await entry.handle.done;
              entry.settled = true;
              activeWaveHandles.delete(entry);
              if (entry.spec.taskId && activeTaskGraph) {
                if (result.ok) {
                  const updated = await activeTaskGraph.completeTask(
                    entry.spec.taskId,
                    result.summary,
                  );
                  activeTaskById.set(entry.spec.taskId, updated);
                } else {
                  const updated = await activeTaskGraph.failTask(
                    entry.spec.taskId,
                    result.error ?? result.summary,
                  );
                  activeTaskById.set(entry.spec.taskId, updated);
                }
              }
              return { ...entry, result };
            }),
          );

          // 4. Sequentially merge successful mutating worktrees in deterministic order
          for (const item of settled) {
            let wtInfo: CoordinatorWorkerWorktreeInfo | undefined;

            if (item.wt && this.worktreeManager) {
              if (mergeWorktrees && item.result.ok) {
                try {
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
                } catch (err) {
                  mergeFailed = true;
                  wtInfo = {
                    id: item.wt.id,
                    branchName: item.wt.branchName,
                    path: item.wt.path,
                    merged: false,
                    conflict: false,
                    mergeError:
                      err instanceof Error ? err.message : String(err),
                  };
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

            outcomeByIndex.set(item.idx, {
              workerId: item.workerId,
              role: item.spec.role,
              result: item.result,
              worktree: wtInfo,
            });
          }
        } finally {
          // Cancel and await any unsettled handles in this wave before worktree cleanup
          const unsettled = waveSpawned.filter((entry) => !entry.settled);
          if (unsettled.length > 0) {
            for (const entry of unsettled) {
              this.orchestrator.cancel(
                entry.handle.taskId,
                "Coordinator aborted before all workers settled",
              );
            }
            await Promise.allSettled(
              unsettled.map(async (entry) => {
                await entry.handle.done;
                entry.settled = true;
                activeWaveHandles.delete(entry);
              }),
            );
          }

          if (this.worktreeManager && worktreeByWorkerIndex.size > 0) {
            for (const wt of worktreeByWorkerIndex.values()) {
              try {
                await this.worktreeManager.remove(wt, {
                  force: true,
                  deleteBranch: true,
                });
              } catch {
                // Guarded per-handle cleanup so partial failures do not strand sibling worktrees
              } finally {
                pendingWorktrees.delete(wt.id);
              }
            }
            try {
              await this.worktreeManager.prune();
            } catch {
              // Best-effort prune
            }
          }
        }
      }

      const outcomes: CoordinatorWorkerOutcome[] = activeIndices.map(
        (idx) => outcomeByIndex.get(idx)!,
      );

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
      if (activeWaveHandles.size > 0) {
        const leftover = Array.from(activeWaveHandles);
        for (const entry of leftover) {
          this.orchestrator.cancel(
            entry.handle.taskId,
            "Coordinator aborted before all workers settled",
          );
        }
        await Promise.allSettled(
          leftover.map((entry) => entry.handle.done),
        );
      }
      if (activeFileLockManager) {
        for (const entry of allSpawnedWorkers) {
          activeFileLockManager.releaseAll(entry.workerId);
          activeFileLockManager.releaseAll(entry.childSessionId);
        }
      }
      if (this.worktreeManager && pendingWorktrees.size > 0) {
        for (const wt of pendingWorktrees.values()) {
          try {
            await this.worktreeManager.remove(wt, {
              force: true,
              deleteBranch: true,
            });
          } catch {
            // Guarded per-handle cleanup
          }
        }
        try {
          await this.worktreeManager.prune();
        } catch {
          // Best-effort prune
        }
      }
    }
  }
}

import type {
  EventBus,
  JsonlEntryLike,
  MaybePromise,
  RewindScope,
  SessionId,
  TranscriptTreeLike,
} from "@harness/core";
import type { FileBackupRecord, FileHistory } from "./file-history";
import type { ShadowGit } from "./shadow-git";
import type { CheckpointRecord, SqliteStore } from "./sqlite-store";
import type { StorageAdapter } from "./storage-adapter";

export type ShadowLockRunner = <T>(
  shadowGit: ShadowGit | undefined,
  task: () => Promise<T>,
) => Promise<T>;

export interface LaneLockLike {
  enqueue<T>(
    sessionKey: SessionId,
    task: () => T | Promise<T>,
    mode?: "steer" | "followUp" | "collect",
  ): Promise<T>;
}

export interface CheckpointManagerOptions {
  store: StorageAdapter | SqliteStore;
  tree?: TranscriptTreeLike;
  getTree?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
  shadowGit?: ShadowGit;
  /** Optional content-addressed pre-edit FileHistory for non-destructive workspace rewind (E13-S01). */
  fileHistory?: FileHistory;
  /** Optional callback invalidating `FileTime` caches after workspace rewind/redo. */
  invalidateFileTime?: (sessionId: SessionId, paths: readonly string[]) => void;
  runWithShadowLock?: ShadowLockRunner;
  laneScheduler?: LaneLockLike;
  eventBus?: EventBus;
  workspaceDir?: string;
}

export interface CreateCheckpointInput {
  sessionId: SessionId;
  entryId: string;
  preTurnCommitHash?: string | null;
  postTurnCommitHash?: string | null;
  workspaceDir?: string;
  promptPreview: string;
  parentCheckpointId?: string | null;
}

export interface RewindResult {
  ok: boolean;
  sessionId: SessionId;
  targetCheckpointId: string;
  scope: RewindScope;
  previousHeadEntryId: string | null;
  newHeadEntryId: string | null;
  restoredCommitHash: string | null;
  canRedo: boolean;
  reason?: string;
}

export interface ForkCheckpointResult {
  newSessionId: SessionId;
  headEntryId: string | null;
  forkedEntriesCount: number;
}

interface RedoStackEntry {
  headEntryId: string | null;
  workspaceCommitHash: string | null;
  checkpointId: string | null;
  fileSnapshots?: FileBackupRecord[];
}

interface FtsEntry {
  entryId: string;
  role: string;
  content: string;
  createdAt?: number;
}

function extractMessageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const chunks: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      chunks.push(rec.text);
    } else if (rec.type === "tool-call" && typeof rec.toolName === "string") {
      chunks.push(`${rec.toolName} ${JSON.stringify(rec.input)}`);
    } else if (rec.type === "tool-result" && typeof rec.toolName === "string") {
      chunks.push(`${rec.toolName} ${JSON.stringify(rec.output)}`);
    }
  }
  return chunks.join("\n");
}

function extractFtsEntriesFromBranch(branch: JsonlEntryLike[]): FtsEntry[] {
  const entries: FtsEntry[] = [];
  for (const entry of branch) {
    const data = entry.data;
    if (!data || typeof data !== "object") continue;

    if (
      data.type === "message" &&
      data.message &&
      typeof data.message === "object"
    ) {
      const msg = data.message as Record<string, unknown>;
      const role =
        typeof msg.role === "string"
          ? msg.role
          : typeof data.role === "string"
            ? data.role
            : "user";
      entries.push({
        entryId: entry.id,
        role,
        content: extractMessageText(msg),
        createdAt: entry.timestamp,
      });
      continue;
    }

    if (
      data.type === "compaction" &&
      typeof data.handoffSummary === "string" &&
      data.handoffSummary.length > 0
    ) {
      entries.push({
        entryId: entry.id,
        role: "system",
        content: data.handoffSummary,
        createdAt: entry.timestamp,
      });
      continue;
    }

    if (data.type !== "checkpoint" && typeof data.content === "string") {
      entries.push({
        entryId: entry.id,
        role: typeof data.role === "string" ? data.role : "user",
        content: data.content,
        createdAt: entry.timestamp,
      });
    }
  }
  return entries;
}

function findLatestCheckpointOnBranch(
  branch: JsonlEntryLike[],
): string | null {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const data = branch[i]?.data;
    if (
      data &&
      data.type === "checkpoint" &&
      typeof data.checkpointId === "string"
    ) {
      return data.checkpointId;
    }
  }
  return null;
}

/**
 * Coordinates atomic turn checkpoints, point-in-time `/rewind` (`both`,
 * `conversation`, `workspace`), non-destructive redo, and `/fork` branching
 * across `StorageAdapter`/`SqliteStore`, `JsonlTree`, `ShadowGit`, and `EventBus`.
 */
export class CheckpointManager {
  private readonly store: StorageAdapter | SqliteStore;
  private readonly tree?: TranscriptTreeLike;
  private readonly getTree?: (
    sessionId: SessionId,
  ) => MaybePromise<TranscriptTreeLike>;
  private readonly shadowGit?: ShadowGit;
  private readonly fileHistory?: FileHistory;
  private readonly invalidateFileTime?: (
    sessionId: SessionId,
    paths: readonly string[],
  ) => void;
  private readonly externalShadowLock?: ShadowLockRunner;
  private readonly laneScheduler?: LaneLockLike;
  private readonly eventBus?: EventBus;
  private readonly workspaceDir?: string;
  private readonly redoStacks = new Map<SessionId, RedoStackEntry[]>();
  private shadowTail: Promise<void> = Promise.resolve();

  constructor(options: CheckpointManagerOptions) {
    this.store = options.store;
    this.tree = options.tree;
    this.getTree = options.getTree;
    this.shadowGit = options.shadowGit;
    this.fileHistory = options.fileHistory;
    this.invalidateFileTime = options.invalidateFileTime;
    this.externalShadowLock = options.runWithShadowLock;
    this.laneScheduler = options.laneScheduler;
    this.eventBus = options.eventBus;
    this.workspaceDir = options.workspaceDir;
  }

  private async resolveTree(
    sessionId: SessionId,
  ): Promise<TranscriptTreeLike | undefined> {
    if (this.getTree) {
      return await this.getTree(sessionId);
    }
    return this.tree;
  }

  private async resolveWorkspaceDir(
    sessionId: SessionId,
    explicit?: string,
  ): Promise<string | undefined> {
    if (explicit !== undefined) {
      return explicit;
    }
    const session = await this.store.getSession(sessionId);
    return session?.workspaceDir ?? this.workspaceDir;
  }

  private withShadowLock<T>(task: () => Promise<T>): Promise<T> {
    if (this.externalShadowLock) {
      return this.externalShadowLock(this.shadowGit, task);
    }
    if (!this.shadowGit) {
      return task();
    }
    const next = this.shadowTail.then(task, task);
    this.shadowTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private withSessionLane<T>(
    sessionId: SessionId,
    task: () => Promise<T>,
  ): Promise<T> {
    if (this.laneScheduler) {
      return this.laneScheduler.enqueue(sessionId, task, "followUp");
    }
    return task();
  }

  /**
   * Records an atomic turn checkpoint: permanently tags shadow commits,
   * computes changed files, appends a `checkpoint` node to `JsonlTree`,
   * persists to `SqliteStore`, and emits `checkpoint.created`.
   */
  async createCheckpoint(
    input: CreateCheckpointInput,
  ): Promise<CheckpointRecord> {
    const checkpointId = crypto.randomUUID();
    const workspaceDir = await this.resolveWorkspaceDir(
      input.sessionId,
      input.workspaceDir,
    );
    const preHash = input.preTurnCommitHash ?? null;
    const postHash = input.postTurnCommitHash ?? null;

    let filesChanged: string[] = [];
    if (this.fileHistory) {
      filesChanged = this.fileHistory.tagCheckpoint(input.sessionId, checkpointId);
    }
    if (this.shadowGit) {
      await this.withShadowLock(async () => {
        if (postHash) {
          await this.shadowGit!.tagRef(checkpointId, postHash, workspaceDir);
        }
        if (preHash) {
          await this.shadowGit!.tagRef(
            `pre-${checkpointId}`,
            preHash,
            workspaceDir,
          );
        }
        if (preHash && postHash && preHash !== postHash) {
          const diff = await this.shadowGit!.diffSnapshots(
            preHash,
            postHash,
            workspaceDir,
          );
          const merged = new Set([...filesChanged, ...diff.filesChanged]);
          filesChanged = Array.from(merged);
        }
      });
    }

    const tree = await this.resolveTree(input.sessionId);
    const existingBranch = tree ? await tree.getBranch(input.entryId) : [];
    const parentCheckpointId =
      input.parentCheckpointId !== undefined
        ? (input.parentCheckpointId ?? null)
        : findLatestCheckpointOnBranch(existingBranch);

    let persistedEntryId = input.entryId;
    if (tree && existingBranch.length > 0) {
      const checkpointEntry = await tree.appendEntry(input.entryId, {
        type: "checkpoint",
        checkpointId,
        preTurnCommitHash: preHash,
        postTurnCommitHash: postHash,
        filesChanged,
        promptPreview: input.promptPreview,
      });
      persistedEntryId = checkpointEntry.id;
      await this.store.updateSession(input.sessionId, {
        headEntryId: checkpointEntry.id,
      });
    }

    const record = await this.store.insertCheckpoint({
      id: checkpointId,
      sessionId: input.sessionId,
      entryId: persistedEntryId,
      parentCheckpointId,
      preTurnCommitHash: preHash,
      postTurnCommitHash: postHash,
      filesChanged,
      promptPreview: input.promptPreview,
    });

    this.redoStacks.delete(input.sessionId);
    await this.store.clearCheckpointRedo(input.sessionId);

    this.eventBus?.emit({
      type: "checkpoint.created",
      sessionId: input.sessionId,
      checkpointId: record.id,
      entryId: record.entryId,
      postTurnCommitHash: record.postTurnCommitHash ?? undefined,
      timestamp: Date.now(),
    });

    return record;
  }

  /** Lists checkpoints for `sessionId` in chronological order. */
  async listCheckpoints(sessionId: SessionId): Promise<CheckpointRecord[]> {
    return await this.store.listCheckpoints(sessionId);
  }

  private async resolvePreRewindCheckpointId(
    sessionId: SessionId,
    headEntryId: string | null,
    tree: TranscriptTreeLike | undefined,
  ): Promise<string | null> {
    const checkpoints = await this.store.listCheckpoints(sessionId);
    if (headEntryId) {
      const directMatch = checkpoints.find((cp) => cp.entryId === headEntryId);
      if (directMatch) {
        return directMatch.id;
      }
      if (tree) {
        const fromBranch = findLatestCheckpointOnBranch(
          await tree.getBranch(headEntryId),
        );
        if (fromBranch) {
          return fromBranch;
        }
      }
    }
    return checkpoints.length > 0
      ? (checkpoints[checkpoints.length - 1]?.id ?? null)
      : null;
  }

  /**
   * Rewinds workspace and/or conversation state to `targetCheckpointId`
   * non-destructively, saving pre-rewind state for `redoRewind`.
   */
  async rewind(
    sessionId: SessionId,
    targetCheckpointId: string,
    scope: RewindScope = "both",
  ): Promise<RewindResult> {
    return this.withSessionLane(sessionId, async () => {
      const target = await this.store.getCheckpoint(targetCheckpointId);
      const session = await this.store.getSession(sessionId);
      const previousHeadEntryId = session?.headEntryId ?? null;

      if (!target || target.sessionId !== sessionId) {
        return {
          ok: false,
          sessionId,
          targetCheckpointId,
          scope,
          previousHeadEntryId,
          newHeadEntryId: previousHeadEntryId,
          restoredCommitHash: null,
          canRedo:
            (this.redoStacks.get(sessionId)?.length ?? 0) > 0 ||
            (await this.store.getCheckpointRedoDepth(sessionId)) > 0,
          reason: `Checkpoint "${targetCheckpointId}" not found for session "${sessionId}"`,
        };
      }

      const workspaceDir = await this.resolveWorkspaceDir(sessionId);
      const tree = await this.resolveTree(sessionId);
      const currentCommitHash = this.shadowGit
        ? await this.withShadowLock(() =>
            this.shadowGit!.getHeadCommit(workspaceDir),
          )
        : null;

      const preRewindCheckpointId = await this.resolvePreRewindCheckpointId(
        sessionId,
        previousHeadEntryId,
        tree,
      );

      const stack = this.redoStacks.get(sessionId) ?? [];
      const redoEntry: RedoStackEntry = {
        headEntryId: previousHeadEntryId,
        workspaceCommitHash: currentCommitHash,
        checkpointId: preRewindCheckpointId,
      };

      let restoredCommitHash: string | null = null;
      if (scope === "workspace" || scope === "both") {
        if (this.fileHistory) {
          const allCheckpoints = await this.store.listCheckpoints(sessionId);
          const targetIdx = allCheckpoints.findIndex(
            (cp) => cp.id === targetCheckpointId,
          );
          const afterIds =
            targetIdx >= 0
              ? allCheckpoints.slice(targetIdx + 1).map((cp) => cp.id)
              : [];
          const touchedSet = new Set<string>();
          for (const cp of allCheckpoints.slice(Math.max(0, targetIdx + 1))) {
            for (const f of cp.filesChanged) {
              touchedSet.add(f);
            }
          }
          for (const b of this.fileHistory.listBackups(sessionId)) {
            if (b.checkpointId === null || afterIds.includes(b.checkpointId)) {
              touchedSet.add(b.filePath);
            }
          }
          if (touchedSet.size > 0) {
            const redoTag = crypto.randomUUID().slice(0, 12);
            redoEntry.fileSnapshots = await this.fileHistory.snapshotFiles(
              sessionId,
              Array.from(touchedSet),
              `redo-${redoTag}`,
            );
            this.fileHistory.saveRedoSnapshot(
              sessionId,
              redoTag,
              redoEntry.fileSnapshots,
            );
            redoEntry.workspaceCommitHash = `fh:${redoTag}`;
          }
          await this.fileHistory.restoreToCheckpoint(
            sessionId,
            targetCheckpointId,
            {
              checkpointsAfterTarget: afterIds,
              invalidateFileTime: this.invalidateFileTime,
            },
          );
          restoredCommitHash =
            target.postTurnCommitHash ?? target.preTurnCommitHash ?? "file-history";
        } else {
          const targetCommit =
            target.postTurnCommitHash ?? target.preTurnCommitHash;
          if (this.shadowGit && targetCommit) {
            const checkoutRes = await this.withShadowLock(() =>
              this.shadowGit!.checkoutSnapshot(targetCommit, workspaceDir),
            );
            if (!checkoutRes.ok) {
              return {
                ok: false,
                sessionId,
                targetCheckpointId,
                scope,
                previousHeadEntryId,
                newHeadEntryId: previousHeadEntryId,
                restoredCommitHash: null,
                canRedo:
                  stack.length > 0 ||
                  (await this.store.getCheckpointRedoDepth(sessionId)) > 0,
                reason: `Failed to checkout snapshot ${targetCommit}`,
              };
            }
            restoredCommitHash = checkoutRes.commitHash;
            if (this.invalidateFileTime && workspaceDir) {
              const allCps = await this.store.listCheckpoints(sessionId);
              const touched = allCps.flatMap((c) => c.filesChanged);
              if (touched.length > 0) {
                this.invalidateFileTime(sessionId, touched);
              }
            }
          }
        }
      }

      stack.push(redoEntry);
      this.redoStacks.set(sessionId, stack);
      await this.store.pushCheckpointRedo(sessionId, redoEntry);

      let newHeadEntryId = previousHeadEntryId;
      if (scope === "conversation" || scope === "both") {
        await this.store.updateSession(sessionId, { headEntryId: target.entryId });
        newHeadEntryId = target.entryId;
        if (tree) {
          const branch = await tree.getBranch(target.entryId);
          await this.store.rebuildSessionFts(
            sessionId,
            extractFtsEntriesFromBranch(branch),
          );
        }
      }

      this.eventBus?.emit({
        type: "session.rewound",
        sessionId,
        targetCheckpointId,
        scope,
        newHeadEntryId,
        timestamp: Date.now(),
      });

      return {
        ok: true,
        sessionId,
        targetCheckpointId,
        scope,
        previousHeadEntryId,
        newHeadEntryId,
        restoredCommitHash,
        canRedo: stack.length > 0,
      };
    });
  }

  /**
   * Restores the most recent pre-rewind state pushed by `rewind`.
   */
  async redoRewind(
    sessionId: SessionId,
    scope: RewindScope = "both",
  ): Promise<RewindResult> {
    return this.withSessionLane(sessionId, async () => {
      const session = await this.store.getSession(sessionId);
      const previousHeadEntryId = session?.headEntryId ?? null;
      const stack = this.redoStacks.get(sessionId);
      const savedInMemory = stack?.pop();
      const savedInDb = await this.store.popCheckpointRedo(sessionId);
      const saved: RedoStackEntry | undefined =
        savedInMemory ??
        (savedInDb
          ? {
              headEntryId: savedInDb.headEntryId,
              workspaceCommitHash: savedInDb.workspaceCommitHash,
              checkpointId: savedInDb.checkpointId,
            }
          : undefined);

      if (!saved) {
        return {
          ok: false,
          sessionId,
          targetCheckpointId: "",
          scope,
          previousHeadEntryId,
          newHeadEntryId: previousHeadEntryId,
          restoredCommitHash: null,
          canRedo: false,
          reason: "Nothing to redo",
        };
      }

      const workspaceDir = await this.resolveWorkspaceDir(sessionId);
      const tree = await this.resolveTree(sessionId);

      let restoredCommitHash: string | null = null;
      if (scope === "workspace" || scope === "both") {
        if (this.fileHistory && saved.fileSnapshots && saved.fileSnapshots.length > 0) {
          await this.fileHistory.restoreRecords(
            sessionId,
            saved.fileSnapshots,
            this.invalidateFileTime,
          );
          restoredCommitHash = saved.workspaceCommitHash ?? "file-history";
        } else if (
          this.fileHistory &&
          saved.workspaceCommitHash?.startsWith("fh:")
        ) {
          const redoTag = saved.workspaceCommitHash.slice(3);
          await this.fileHistory.restoreRedoSnapshot(
            sessionId,
            redoTag,
            this.invalidateFileTime,
          );
          restoredCommitHash = saved.workspaceCommitHash;
        } else if (this.shadowGit && saved.workspaceCommitHash) {
          const checkoutRes = await this.withShadowLock(() =>
            this.shadowGit!.checkoutSnapshot(
              saved.workspaceCommitHash!,
              workspaceDir,
            ),
          );
          if (!checkoutRes.ok) {
            if (stack) {
              stack.push(saved);
            } else {
              this.redoStacks.set(sessionId, [saved]);
            }
            await this.store.pushCheckpointRedo(sessionId, saved);
            return {
              ok: false,
              sessionId,
              targetCheckpointId: saved.checkpointId ?? "",
              scope,
              previousHeadEntryId,
              newHeadEntryId: previousHeadEntryId,
              restoredCommitHash: null,
              canRedo: true,
              reason: `Failed to checkout snapshot ${saved.workspaceCommitHash}`,
            };
          }
          restoredCommitHash = checkoutRes.commitHash;
        }
      }

      let newHeadEntryId = previousHeadEntryId;
      if (scope === "conversation" || scope === "both") {
        await this.store.updateSession(sessionId, { headEntryId: saved.headEntryId });
        newHeadEntryId = saved.headEntryId;
        if (tree) {
          const branch = saved.headEntryId
            ? await tree.getBranch(saved.headEntryId)
            : [];
          await this.store.rebuildSessionFts(
            sessionId,
            extractFtsEntriesFromBranch(branch),
          );
        }
      }

      const targetCheckpointId = saved.checkpointId ?? "";
      this.eventBus?.emit({
        type: "session.rewound",
        sessionId,
        targetCheckpointId,
        scope,
        newHeadEntryId,
        timestamp: Date.now(),
      });

      return {
        ok: true,
        sessionId,
        targetCheckpointId,
        scope,
        previousHeadEntryId,
        newHeadEntryId,
        restoredCommitHash,
        canRedo:
          (stack?.length ?? 0) > 0 ||
          (await this.store.getCheckpointRedoDepth(sessionId)) > 0,
      };
    });
  }

  /**
   * Non-destructively forks `sessionId` at `targetCheckpointId` into a new
   * session, copying the `JsonlTree` branch up to `target.entryId`.
   */
  async forkFromCheckpoint(
    sessionId: SessionId,
    targetCheckpointId: string,
    newTitleOrOptions?: string | { title?: string; ownerUserId?: string },
    options?: { ownerUserId?: string },
  ): Promise<ForkCheckpointResult> {
    const newTitle =
      typeof newTitleOrOptions === "string"
        ? newTitleOrOptions
        : newTitleOrOptions?.title;
    const explicitOwnerUserId =
      options?.ownerUserId ??
      (typeof newTitleOrOptions === "object" && newTitleOrOptions !== null
        ? newTitleOrOptions.ownerUserId
        : undefined);

    const target = await this.store.getCheckpoint(targetCheckpointId);
    if (!target || target.sessionId !== sessionId) {
      throw new Error(
        `Checkpoint "${targetCheckpointId}" not found for session "${sessionId}"`,
      );
    }

    const sourceSession = await this.store.getSession(sessionId);
    const newSessionId = crypto.randomUUID();
    const sourceTree = await this.resolveTree(sessionId);
    const targetTree = await this.resolveTree(newSessionId);

    const branch = sourceTree ? await sourceTree.getBranch(target.entryId) : [];
    let newHeadEntryId: string | null = sourceTree ? null : target.entryId;

    if (targetTree && branch.length > 0) {
      const sameTree = sourceTree === targetTree;
      let prevId: string | null = null;
      for (const entry of branch) {
        const cloned = await targetTree.appendEntry(
          prevId,
          structuredClone(entry.data),
          sameTree
            ? { timestamp: entry.timestamp }
            : { id: entry.id, timestamp: entry.timestamp },
        );
        prevId = cloned.id;
      }
      newHeadEntryId = prevId;
    }

    const resolvedTitle =
      newTitle ??
      (sourceSession?.title
        ? `${sourceSession.title} (fork)`
        : `Fork of ${targetCheckpointId.slice(0, 8)}`);

    const resolvedOwnerUserId =
      typeof explicitOwnerUserId === "string" && explicitOwnerUserId.trim().length > 0
        ? explicitOwnerUserId.trim()
        : typeof sourceSession?.metadata?.ownerUserId === "string" &&
            sourceSession.metadata.ownerUserId.trim().length > 0
          ? sourceSession.metadata.ownerUserId
          : undefined;

    await this.store.createSession({
      id: newSessionId,
      title: resolvedTitle,
      channel: sourceSession?.channel ?? "cli",
      workspaceDir: sourceSession?.workspaceDir ?? this.workspaceDir ?? null,
      headEntryId: newHeadEntryId,
      metadata: {
        forkedFromSessionId: sessionId,
        forkedFromCheckpointId: targetCheckpointId,
        ...(resolvedOwnerUserId ? { ownerUserId: resolvedOwnerUserId } : {}),
      },
    });

    if (targetTree && newHeadEntryId) {
      const forkedBranch = await targetTree.getBranch(newHeadEntryId);
      const ftsEntries = extractFtsEntriesFromBranch(forkedBranch);
      if (ftsEntries.length > 0) {
        await this.store.rebuildSessionFts(newSessionId, ftsEntries);
      }
    }

    return {
      newSessionId,
      headEntryId: newHeadEntryId,
      forkedEntriesCount: branch.length,
    };
  }
}

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { AsyncKeyedMutex } from "./file-lock";

const REPO_GIT_MUTEX = new AsyncKeyedMutex();

/** Error thrown when `.harness/worktree-setup.sh` is explicitly requested on an untrusted workspace. */
export class UntrustedWorktreeSetupError extends Error {
  readonly repoDir: string;
  readonly scriptPath: string;

  constructor(repoDir: string, scriptPath: string, message?: string) {
    super(
      message ??
        `Refusing to execute untrusted worktree setup script "${scriptPath}" in "${repoDir}" without explicit workspace trust or approval`,
    );
    this.name = "UntrustedWorktreeSetupError";
    this.repoDir = repoDir;
    this.scriptPath = scriptPath;
  }
}

export interface SetupScriptApprovalContext {
  repoDir: string;
  worktreePath: string;
  branchName: string;
  scriptPath: string;
}

export type SetupScriptApprovalCallback = (
  context: SetupScriptApprovalContext,
) => boolean | Promise<boolean>;

/** Structural interface matching `SqliteStore` / `StorageAdapter` session_worktrees methods. */
export interface SessionWorktreeStoreLike {
  upsertSessionWorktree(input: {
    sessionId: string;
    repoRoot: string;
    worktreePath: string;
    branchName: string;
    baseBranch?: string | null;
    status?: "active" | "merged" | "removed";
    createdAt?: number;
  }): unknown;
  listSessionWorktrees?(status?: "active" | "merged" | "removed"): Array<{
    sessionId: string;
    repoRoot: string;
    worktreePath: string;
    branchName: string;
    baseBranch: string | null;
    createdAt: number;
  }> | Promise<Array<{
    sessionId: string;
    repoRoot: string;
    worktreePath: string;
    branchName: string;
    baseBranch: string | null;
    createdAt: number;
  }>>;
  deleteSessionWorktree?(sessionId: string): unknown;
}

export interface WorktreeManagerOptions {
  /** Path to the main git repository. */
  repoDir: string;
  /** Optional base directory where worktree checkouts are created. */
  baseDir?: string;
  /** Default git author name for auto-commits/merges. */
  authorName?: string;
  /** Default git author email for auto-commits/merges. */
  authorEmail?: string;
  /** Symlink root `node_modules` into fresh worktrees when present. Defaults to `true`. */
  symlinkNodeModules?: boolean;
  /** Execute `.harness/worktree-setup.sh` inside fresh worktrees when present and trusted/approved. */
  runSetupScript?: boolean;
  /** Whether this repository is explicitly trusted to execute `.harness/worktree-setup.sh`. Defaults to `false` (fail-closed). */
  trustedWorkspace?: boolean;
  /** Optional approval callback invoked before executing `.harness/worktree-setup.sh`. Must return `true` to run. */
  approveSetupScript?: SetupScriptApprovalCallback;
  /** Optional SQLite persistence store for recovering worktrees across restarts. */
  worktreeStore?: SessionWorktreeStoreLike;
}

export interface CreateWorktreeOptions {
  /** Human-readable name suffix for the worktree directory and branch. */
  name?: string;
  /** Explicit branch name to create (defaults to `harness/wt-<name>-<id>`). */
  branchName?: string;
  /** Base ref/commit to branch from (defaults to `"HEAD"`). */
  baseRef?: string;
  /** Optional session ID used to persist this worktree in `session_worktrees`. */
  sessionId?: string;
  /** Override `symlinkNodeModules` for this worktree. */
  symlinkNodeModules?: boolean;
  /** Override `runSetupScript` for this worktree. */
  runSetupScript?: boolean;
  /** Override `trustedWorkspace` for this worktree. */
  trustedWorkspace?: boolean;
  /** Override `approveSetupScript` for this worktree. */
  approveSetupScript?: SetupScriptApprovalCallback;
}

export interface WorktreeHandle {
  readonly id: string;
  readonly repoDir: string;
  readonly path: string;
  readonly branchName: string;
  readonly baseRef: string;
  readonly createdAt: number;
  readonly sessionId?: string;
  readonly nodeModulesLinked?: boolean;
  readonly setupScriptRan?: boolean;
}

export interface WorktreeCommitResult {
  committed: boolean;
  commitHash?: string;
}

export interface MergeWorktreeOptions {
  /** Auto-commit uncommitted changes inside the worktree before merging. Defaults to `true`. */
  autoCommit?: boolean;
  /** Commit message used when auto-committing worktree changes. */
  commitMessage?: string;
  /** Merge commit message in the main repository. */
  mergeMessage?: string;
}

export interface WorktreeMergeResult {
  ok: boolean;
  merged: boolean;
  conflict: boolean;
  branchName: string;
  commitHash?: string;
  conflictedFiles?: string[];
  error?: string;
}

export interface RemoveWorktreeOptions {
  /** Force removal even if worktree has uncommitted files. Defaults to `true`. */
  force?: boolean;
  /** Delete the temporary worktree branch after removal. Defaults to `true`. */
  deleteBranch?: boolean;
}

export interface WorktreeListEntry {
  path: string;
  head?: string;
  branch?: string;
  bare?: boolean;
}

interface GitExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function buildSanitizedGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_COMMON_DIR;
  return env;
}

function sanitizeSegment(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "worker";
}

function deriveBaseDir(repoDir: string): string {
  const hash = createHash("sha256")
    .update(resolve(repoDir))
    .digest("hex")
    .slice(0, 12);
  return join(tmpdir(), "harness-worktrees", hash);
}

/**
 * Manages isolated `git worktree` checkouts so parallel mutating subagents can
 * edit files in the same repository without colliding, then merges and cleans
 * up worktrees deterministically.
 */
export class WorktreeManager {
  readonly repoDir: string;
  readonly baseDir: string;
  private readonly authorName: string;
  private readonly authorEmail: string;
  private readonly defaultSymlinkNodeModules: boolean;
  private readonly explicitRunSetupScript?: boolean;
  private readonly defaultTrustedWorkspace: boolean;
  private readonly approveSetupScript?: SetupScriptApprovalCallback;
  private readonly worktreeStore?: SessionWorktreeStoreLike;
  private readonly tracked = new Map<string, WorktreeHandle>();

  constructor(options: WorktreeManagerOptions) {
    this.repoDir = resolve(options.repoDir);
    this.baseDir = resolve(options.baseDir ?? deriveBaseDir(this.repoDir));
    this.authorName = options.authorName ?? "Harness Orchestrator";
    this.authorEmail = options.authorEmail ?? "orchestrator@harness.local";
    this.defaultSymlinkNodeModules = options.symlinkNodeModules ?? true;
    this.explicitRunSetupScript = options.runSetupScript;
    this.defaultTrustedWorkspace = options.trustedWorkspace ?? false;
    this.approveSetupScript = options.approveSetupScript;
    this.worktreeStore = options.worktreeStore;
  }

  private getRepoLockKey(): string {
    try {
      if (existsSync(this.repoDir)) {
        return realpathSync(this.repoDir);
      }
    } catch {
      // Fallback to resolved repoDir
    }
    return this.repoDir;
  }

  private runRepoGitExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return REPO_GIT_MUTEX.runExclusive(this.getRepoLockKey(), fn);
  }

  private hydrateWorktreeRows(
    rows: readonly {
      sessionId: string;
      repoRoot: string;
      worktreePath: string;
      branchName: string;
      baseBranch: string | null;
      createdAt: number;
    }[],
  ): WorktreeHandle[] {
    const restored: WorktreeHandle[] = [];
    for (const row of rows) {
      if (resolve(row.repoRoot) !== this.repoDir) continue;
      if (!existsSync(row.worktreePath)) continue;
      const id = createHash("sha256")
        .update(`${row.sessionId}:${row.worktreePath}`)
        .digest("hex")
        .slice(0, 12);
      const handle: WorktreeHandle = {
        id,
        repoDir: this.repoDir,
        path: row.worktreePath,
        branchName: row.branchName,
        baseRef: row.baseBranch ?? "HEAD",
        createdAt: row.createdAt,
        sessionId: row.sessionId,
      };
      this.tracked.set(id, handle);
      restored.push(handle);
    }
    return restored;
  }

  /** Rehydrates tracked worktrees for this repo from SQLite after daemon restart. */
  restoreFromStore(): WorktreeHandle[] {
    if (!this.worktreeStore?.listSessionWorktrees) {
      return [];
    }
    const result = this.worktreeStore.listSessionWorktrees("active");
    if (!Array.isArray(result)) {
      return [];
    }
    return this.hydrateWorktreeRows(result);
  }

  /** Async variant of {@link restoreFromStore} supporting async `StorageAdapter` stores. */
  async restoreFromStoreAsync(): Promise<WorktreeHandle[]> {
    if (!this.worktreeStore?.listSessionWorktrees) {
      return [];
    }
    const rows = await this.worktreeStore.listSessionWorktrees("active");
    return this.hydrateWorktreeRows(rows);
  }

  private async execGit(
    cwd: string,
    args: string[],
    allowFailure = false,
  ): Promise<GitExecResult> {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      env: buildSanitizedGitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (!allowFailure && exitCode !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed in ${cwd} (exit ${exitCode}): ${stderr.trim() || stdout.trim()}`,
      );
    }

    return {
      exitCode,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
    };
  }

  private resolveHandle(worktreeOrId: WorktreeHandle | string): WorktreeHandle {
    if (typeof worktreeOrId !== "string") {
      return worktreeOrId;
    }
    const found = this.tracked.get(worktreeOrId);
    if (!found) {
      throw new Error(`Unknown worktree id "${worktreeOrId}"`);
    }
    return found;
  }

  /** Creates a new isolated git worktree branched from `baseRef` (default `HEAD`). */
  async create(options: CreateWorktreeOptions = {}): Promise<WorktreeHandle> {
    const id = crypto.randomUUID().slice(0, 12);
    const label = sanitizeSegment(options.name ?? "worker");
    const branchName = options.branchName ?? `harness/wt-${label}-${id}`;
    const baseRef = options.baseRef ?? "HEAD";
    const worktreePath = join(this.baseDir, `${label}-${id}`);

    const explicitRunSetup =
      options.runSetupScript ?? this.explicitRunSetupScript;
    const shouldCheckSetup = explicitRunSetup !== false;
    const setupScriptPath = join(this.repoDir, ".harness", "worktree-setup.sh");
    const setupExists = shouldCheckSetup && existsSync(setupScriptPath);
    const isTrusted =
      options.trustedWorkspace ?? this.defaultTrustedWorkspace;
    const approveCb = options.approveSetupScript ?? this.approveSetupScript;

    // Fail closed early when setup script execution was explicitly demanded on an untrusted workspace without approval callback
    if (setupExists && explicitRunSetup === true && !isTrusted && !approveCb) {
      throw new UntrustedWorktreeSetupError(this.repoDir, setupScriptPath);
    }

    mkdirSync(this.baseDir, { recursive: true });

    await this.runRepoGitExclusive(() =>
      this.execGit(this.repoDir, [
        "worktree",
        "add",
        "-b",
        branchName,
        worktreePath,
        baseRef,
      ]),
    );

    // Link compatible root node_modules so `bun test` / `tsc` work immediately in fresh worktrees
    let nodeModulesLinked = false;
    const shouldSymlink =
      options.symlinkNodeModules ?? this.defaultSymlinkNodeModules;
    const rootNodeModules = join(this.repoDir, "node_modules");
    const wtNodeModules = join(worktreePath, "node_modules");
    if (shouldSymlink && existsSync(rootNodeModules) && !existsSync(wtNodeModules)) {
      try {
        symlinkSync(rootNodeModules, wtNodeModules, "dir");
        nodeModulesLinked = true;
      } catch {
        // Non-fatal on filesystems without symlink permission
      }
    }

    // Run .harness/worktree-setup.sh ONLY when workspace is explicitly trusted or approved
    let setupScriptRan = false;
    if (setupExists) {
      let approved = false;
      if (approveCb) {
        approved = Boolean(
          await approveCb({
            repoDir: this.repoDir,
            worktreePath,
            branchName,
            scriptPath: setupScriptPath,
          }),
        );
      } else if (isTrusted) {
        approved = true;
      }

      if (!approved) {
        if (explicitRunSetup === true) {
          // Clean up worktree before throwing fail-closed error
          await this.runRepoGitExclusive(async () => {
            await this.execGit(
              this.repoDir,
              ["worktree", "remove", "--force", worktreePath],
              true,
            );
            if (existsSync(worktreePath)) {
              rmSync(worktreePath, { recursive: true, force: true });
            }
            await this.execGit(this.repoDir, ["branch", "-D", branchName], true);
          });
          throw new UntrustedWorktreeSetupError(this.repoDir, setupScriptPath);
        }
        // Fail closed when untrusted: do not execute setup script
      } else {
        // Guard against symlinked setup script escaping repoDir
        const repoReal = this.getRepoLockKey();
        const scriptReal = realpathSync(setupScriptPath);
        const rel = relative(repoReal, scriptReal);
        if (rel.startsWith("..") || resolve(repoReal, rel) !== scriptReal) {
          throw new UntrustedWorktreeSetupError(
            this.repoDir,
            setupScriptPath,
            `Refusing to execute worktree setup script "${setupScriptPath}" resolving outside repo root`,
          );
        }

        const proc = Bun.spawn(["sh", scriptReal], {
          cwd: worktreePath,
          env: {
            ...buildSanitizedGitEnv(),
            HARNESS_REPO_DIR: this.repoDir,
            HARNESS_WORKTREE_DIR: worktreePath,
            HARNESS_WORKTREE_BRANCH: branchName,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const exitCode = await proc.exited;
        if (exitCode !== 0) {
          const stderr = await new Response(proc.stderr).text();
          throw new Error(
            `.harness/worktree-setup.sh failed in ${worktreePath} (exit ${exitCode}): ${stderr.trim()}`,
          );
        }
        setupScriptRan = true;
      }
    }

    const createdAt = Date.now();
    const handle: WorktreeHandle = {
      id,
      repoDir: this.repoDir,
      path: worktreePath,
      branchName,
      baseRef,
      createdAt,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(nodeModulesLinked ? { nodeModulesLinked: true } : {}),
      ...(setupScriptRan ? { setupScriptRan: true } : {}),
    };

    if (this.worktreeStore && options.sessionId) {
      await Promise.resolve(
        this.worktreeStore.upsertSessionWorktree({
          sessionId: options.sessionId,
          repoRoot: this.repoDir,
          worktreePath,
          branchName,
          baseBranch: baseRef,
          createdAt,
        }),
      );
    }

    this.tracked.set(id, handle);
    return handle;
  }

  /** Stages and commits any uncommitted changes inside a worktree. */
  async commitWorktreeChanges(
    worktreeOrId: WorktreeHandle | string,
    message = "chore(worktree): worker changes",
  ): Promise<WorktreeCommitResult> {
    const handle = this.resolveHandle(worktreeOrId);
    const wtNodeModules = join(handle.path, "node_modules");
    let hasSymlinkedNodeModules = false;
    try {
      if (lstatSync(wtNodeModules).isSymbolicLink()) {
        hasSymlinkedNodeModules = true;
      }
    } catch {
      // No node_modules symlink
    }

    const status = await this.execGit(
      handle.path,
      hasSymlinkedNodeModules
        ? ["status", "--porcelain", "--", ".", ":!node_modules"]
        : ["status", "--porcelain"],
    );
    if (status.stdout.length === 0) {
      return { committed: false };
    }

    await this.execGit(
      handle.path,
      hasSymlinkedNodeModules
        ? ["add", "-A", "--", ".", ":!node_modules"]
        : ["add", "-A"],
    );
    await this.execGit(handle.path, [
      "-c",
      `user.name=${this.authorName}`,
      "-c",
      `user.email=${this.authorEmail}`,
      "commit",
      "--no-gpg-sign",
      "-m",
      message,
    ]);

    const head = await this.execGit(handle.path, ["rev-parse", "HEAD"]);
    return {
      committed: true,
      commitHash: head.stdout,
    };
  }

  /**
   * Merges a worktree's branch back into the main repository's current branch.
   * On merge conflict, aborts cleanly so `repoDir` is never left dirty.
   */
  async merge(
    worktreeOrId: WorktreeHandle | string,
    options: MergeWorktreeOptions = {},
  ): Promise<WorktreeMergeResult> {
    const handle = this.resolveHandle(worktreeOrId);
    const autoCommit = options.autoCommit ?? true;

    return this.runRepoGitExclusive(async () => {
      if (autoCommit) {
        await this.commitWorktreeChanges(
          handle,
          options.commitMessage ?? `chore(worktree): changes from ${handle.branchName}`,
        );
      }

      // Check if the worktree branch has any commits ahead of main repo HEAD
      const ahead = await this.execGit(this.repoDir, [
        "rev-list",
        "--count",
        `HEAD..${handle.branchName}`,
      ]);
      if (Number.parseInt(ahead.stdout, 10) === 0) {
        const head = await this.execGit(this.repoDir, ["rev-parse", "HEAD"]);
        return {
          ok: true,
          merged: false,
          conflict: false,
          branchName: handle.branchName,
          commitHash: head.stdout,
        };
      }

      const mergeArgs = [
        "-c",
        `user.name=${this.authorName}`,
        "-c",
        `user.email=${this.authorEmail}`,
        "merge",
        "--no-ff",
        "--no-gpg-sign",
        "-m",
        options.mergeMessage ?? `Merge worktree branch ${handle.branchName}`,
        handle.branchName,
      ];

      const mergeRes = await this.execGit(this.repoDir, mergeArgs, true);
      if (mergeRes.exitCode !== 0) {
        const conflictList = await this.execGit(
          this.repoDir,
          ["diff", "--name-only", "--diff-filter=U"],
          true,
        );
        const conflictedFiles = conflictList.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);

        // Abort the failed merge cleanly so repoDir stays usable
        await this.execGit(this.repoDir, ["merge", "--abort"], true);

        return {
          ok: false,
          merged: false,
          conflict:
            conflictedFiles.length > 0 ||
            mergeRes.stdout.includes("CONFLICT") ||
            mergeRes.stderr.includes("CONFLICT"),
          branchName: handle.branchName,
          conflictedFiles,
          error: mergeRes.stderr || mergeRes.stdout || "Git merge failed",
        };
      }

      const head = await this.execGit(this.repoDir, ["rev-parse", "HEAD"]);
      return {
        ok: true,
        merged: true,
        conflict: false,
        branchName: handle.branchName,
        commitHash: head.stdout,
      };
    });
  }

  /** Removes a worktree checkout and optionally deletes its temporary branch. */
  async remove(
    worktreeOrId: WorktreeHandle | string,
    options: RemoveWorktreeOptions = {},
  ): Promise<void> {
    const handle =
      typeof worktreeOrId === "string"
        ? this.tracked.get(worktreeOrId)
        : worktreeOrId;

    if (!handle) {
      return;
    }

    const force = options.force ?? true;
    const deleteBranch = options.deleteBranch ?? true;

    await this.runRepoGitExclusive(async () => {
      const removeArgs = force
        ? ["worktree", "remove", "--force", handle.path]
        : ["worktree", "remove", handle.path];

      await this.execGit(this.repoDir, removeArgs, true);

      if (existsSync(handle.path)) {
        rmSync(handle.path, { recursive: true, force: true });
      }

      this.tracked.delete(handle.id);

      if (handle.sessionId && this.worktreeStore?.deleteSessionWorktree) {
        await Promise.resolve(
          this.worktreeStore.deleteSessionWorktree(handle.sessionId),
        );
      }

      if (deleteBranch) {
        await this.execGit(
          this.repoDir,
          ["branch", "-D", handle.branchName],
          true,
        );
      }
    });
  }

  /** Prunes stale worktree administrative metadata in `repoDir`. */
  async prune(): Promise<void> {
    await this.runRepoGitExclusive(() =>
      this.execGit(this.repoDir, ["worktree", "prune"], true),
    );
  }

  /** Lists all git worktrees registered in `repoDir`. */
  async list(): Promise<WorktreeListEntry[]> {
    const res = await this.runRepoGitExclusive(() =>
      this.execGit(this.repoDir, ["worktree", "list", "--porcelain"]),
    );
    const entries: WorktreeListEntry[] = [];
    let current: WorktreeListEntry | null = null;

    for (const rawLine of res.stdout.split("\n")) {
      const line = rawLine.trim();
      if (line.length === 0) {
        if (current) {
          entries.push(current);
          current = null;
        }
        continue;
      }
      if (line.startsWith("worktree ")) {
        if (current) {
          entries.push(current);
        }
        current = { path: line.slice("worktree ".length) };
      } else if (current) {
        if (line.startsWith("HEAD ")) {
          current.head = line.slice("HEAD ".length);
        } else if (line.startsWith("branch ")) {
          current.branch = line.slice("branch ".length);
        } else if (line === "bare") {
          current.bare = true;
        }
      }
    }
    if (current) {
      entries.push(current);
    }
    return entries;
  }

  /** Returns all currently tracked active worktree handles. */
  getTracked(): WorktreeHandle[] {
    return Array.from(this.tracked.values());
  }

  /** Removes all tracked worktrees and prunes git worktree metadata. */
  async cleanupAll(): Promise<void> {
    const handles = this.getTracked();
    for (const handle of handles) {
      await this.remove(handle, { force: true, deleteBranch: true });
    }
    await this.prune();
  }

  /**
   * Executes `fn` inside a freshly created worktree, optionally merging on
   * success, and guarantees worktree removal in `finally`.
   */
  async withWorktree<T>(
    fn: (worktree: WorktreeHandle) => Promise<T>,
    options: CreateWorktreeOptions & {
      mergeOnSuccess?: boolean;
      mergeOptions?: MergeWorktreeOptions;
      removeOnFinish?: boolean;
    } = {},
  ): Promise<{
    result: T;
    worktree: WorktreeHandle;
    merge?: WorktreeMergeResult;
  }> {
    const worktree = await this.create(options);
    const removeOnFinish = options.removeOnFinish ?? true;
    try {
      const result = await fn(worktree);
      const merge = options.mergeOnSuccess
        ? await this.merge(worktree, options.mergeOptions)
        : undefined;
      return { result, worktree, merge };
    } finally {
      if (removeOnFinish) {
        await this.remove(worktree, { force: true, deleteBranch: true });
      }
    }
  }
}

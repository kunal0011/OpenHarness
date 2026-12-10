import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface WorktreeManagerOptions {
  /** Path to the main git repository. */
  repoDir: string;
  /** Optional base directory where worktree checkouts are created. */
  baseDir?: string;
  /** Default git author name for auto-commits/merges. */
  authorName?: string;
  /** Default git author email for auto-commits/merges. */
  authorEmail?: string;
}

export interface CreateWorktreeOptions {
  /** Human-readable name suffix for the worktree directory and branch. */
  name?: string;
  /** Explicit branch name to create (defaults to `harness/wt-<name>-<id>`). */
  branchName?: string;
  /** Base ref/commit to branch from (defaults to `"HEAD"`). */
  baseRef?: string;
}

export interface WorktreeHandle {
  readonly id: string;
  readonly repoDir: string;
  readonly path: string;
  readonly branchName: string;
  readonly baseRef: string;
  readonly createdAt: number;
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
  private readonly tracked = new Map<string, WorktreeHandle>();

  constructor(options: WorktreeManagerOptions) {
    this.repoDir = resolve(options.repoDir);
    this.baseDir = resolve(options.baseDir ?? deriveBaseDir(this.repoDir));
    this.authorName = options.authorName ?? "Harness Orchestrator";
    this.authorEmail = options.authorEmail ?? "orchestrator@harness.local";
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

    mkdirSync(this.baseDir, { recursive: true });

    await this.execGit(this.repoDir, [
      "worktree",
      "add",
      "-b",
      branchName,
      worktreePath,
      baseRef,
    ]);

    const handle: WorktreeHandle = {
      id,
      repoDir: this.repoDir,
      path: worktreePath,
      branchName,
      baseRef,
      createdAt: Date.now(),
    };

    this.tracked.set(id, handle);
    return handle;
  }

  /** Stages and commits any uncommitted changes inside a worktree. */
  async commitWorktreeChanges(
    worktreeOrId: WorktreeHandle | string,
    message = "chore(worktree): worker changes",
  ): Promise<WorktreeCommitResult> {
    const handle = this.resolveHandle(worktreeOrId);
    const status = await this.execGit(handle.path, ["status", "--porcelain"]);
    if (status.stdout.length === 0) {
      return { committed: false };
    }

    await this.execGit(handle.path, ["add", "-A"]);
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

    const removeArgs = force
      ? ["worktree", "remove", "--force", handle.path]
      : ["worktree", "remove", handle.path];

    await this.execGit(this.repoDir, removeArgs, true);

    if (existsSync(handle.path)) {
      rmSync(handle.path, { recursive: true, force: true });
    }

    this.tracked.delete(handle.id);

    if (deleteBranch) {
      await this.execGit(
        this.repoDir,
        ["branch", "-D", handle.branchName],
        true,
      );
    }
  }

  /** Prunes stale worktree administrative metadata in `repoDir`. */
  async prune(): Promise<void> {
    await this.execGit(this.repoDir, ["worktree", "prune"], true);
  }

  /** Lists all git worktrees registered in `repoDir`. */
  async list(): Promise<WorktreeListEntry[]> {
    const res = await this.execGit(this.repoDir, [
      "worktree",
      "list",
      "--porcelain",
    ]);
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

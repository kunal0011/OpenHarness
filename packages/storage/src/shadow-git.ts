import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface ShadowGitOptions {
  /** Explicit directory for the external shadow git repository. */
  snapshotDir?: string;
  /** Base directory for workspace-hashed shadow repos (defaults to `~/.harness/snapshots`). */
  baseSnapshotsDir?: string;
  /** Optional default workspace directory to bind on construction. */
  workspaceDir?: string;
}

export interface SnapshotResult {
  commitHash: string;
  workspaceDir: string;
  snapshotDir: string;
  timestamp: number;
  index: number;
}

export interface UndoRedoResult {
  ok: boolean;
  commitHash?: string;
  index: number;
  total: number;
  reason?: string;
}

export interface ShadowHistory {
  workspaceDir: string | null;
  commits: string[];
  cursor: number;
}

interface TimelineState {
  workspaceDir: string;
  commits: string[];
  cursor: number;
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

function deriveSnapshotDir(baseDir: string, workspaceDir: string): string {
  const hash = createHash("sha256")
    .update(resolve(workspaceDir))
    .digest("hex")
    .slice(0, 16);
  return join(baseDir, hash);
}

function sanitizeRefName(refName: string): string {
  const stripped = refName.replace(/^refs\/harness\/checkpoints\//, "");
  const cleaned = stripped
    .replace(/[^a-zA-Z0-9._/-]/g, "-")
    .replace(/\/+/g, "/")
    .replace(/\.\.+/g, "-")
    .replace(/^\/+|\/+$/g, "")
    .replace(/^\.+|\.+$/g, "")
    .replace(/\.lock$/i, "-lock");
  return cleaned.length > 0 ? cleaned : "checkpoint";
}

/**
 * Workspace snapshot & undo/redo engine backed by an external shadow git
 * repository (`--git-dir` + `--work-tree`), keeping any user `.git` directory
 * in the workspace completely untouched.
 */
export class ShadowGit {
  private readonly explicitSnapshotDir: string | null;
  private readonly baseSnapshotsDir: string;
  private workspaceDir: string | null;
  private resolvedSnapshotDir: string | null;

  constructor(options: ShadowGitOptions = {}) {
    this.explicitSnapshotDir = options.snapshotDir
      ? resolve(options.snapshotDir)
      : null;
    this.baseSnapshotsDir = resolve(
      options.baseSnapshotsDir ?? join(homedir(), ".harness", "snapshots"),
    );
    this.workspaceDir = options.workspaceDir
      ? resolve(options.workspaceDir)
      : null;
    this.resolvedSnapshotDir =
      this.explicitSnapshotDir ??
      (this.workspaceDir
        ? deriveSnapshotDir(this.baseSnapshotsDir, this.workspaceDir)
        : null);
  }

  /** Returns the resolved external shadow git directory, if bound. */
  getSnapshotDir(): string | null {
    return this.resolvedSnapshotDir;
  }

  private resolveTargetDirs(workspace?: string): {
    workspaceDir: string;
    snapshotDir: string;
  } {
    const ws = workspace ? resolve(workspace) : this.workspaceDir;
    if (!ws) {
      throw new Error(
        "ShadowGit workspace directory is not set; pass workspace to captureSnapshot(workspace)",
      );
    }
    this.workspaceDir = ws;
    this.resolvedSnapshotDir =
      this.explicitSnapshotDir ??
      deriveSnapshotDir(this.baseSnapshotsDir, ws);
    return {
      workspaceDir: ws,
      snapshotDir: this.resolvedSnapshotDir,
    };
  }

  private async execGit(
    args: string[],
    opts: { snapshotDir?: string; workTree?: string } = {},
  ): Promise<string> {
    const cmd: string[] = [
      "git",
      "-c",
      "user.name=Harness",
      "-c",
      "user.email=harness@local",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
    ];
    if (opts.snapshotDir) {
      cmd.push(`--git-dir=${opts.snapshotDir}`);
    }
    if (opts.workTree) {
      cmd.push(`--work-tree=${opts.workTree}`);
    }
    cmd.push(...args);

    const proc = Bun.spawn(cmd, {
      ...(opts.workTree ? { cwd: opts.workTree } : {}),
      env: buildSanitizedGitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (code !== 0) {
      throw new Error(
        `ShadowGit command failed (${code}): git ${args.join(" ")}\n${stderr.trim()}`,
      );
    }
    return stdout.trim();
  }

  private async ensureShadowRepo(snapshotDir: string): Promise<void> {
    const headPath = join(snapshotDir, "HEAD");
    if (existsSync(headPath)) return;

    mkdirSync(snapshotDir, { recursive: true });
    await this.execGit(["init", "--bare", snapshotDir]);
    // Clear bare flag so `--work-tree` operations (`add`, `reset --hard`) are permitted.
    await this.execGit(["config", "core.bare", "false"], { snapshotDir });
  }

  private timelinePath(snapshotDir: string): string {
    return join(snapshotDir, "harness-timeline.json");
  }

  private loadTimeline(snapshotDir: string): TimelineState | null {
    const file = this.timelinePath(snapshotDir);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as TimelineState;
      if (
        typeof parsed.workspaceDir === "string" &&
        Array.isArray(parsed.commits) &&
        typeof parsed.cursor === "number"
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  private saveTimeline(snapshotDir: string, state: TimelineState): void {
    writeFileSync(
      this.timelinePath(snapshotDir),
      `${JSON.stringify(state, null, 2)}\n`,
      "utf8",
    );
  }

  /**
   * Captures a full snapshot of `workspace` into the external shadow git repo.
   * If called after `undo()`, any forward redo branch is discarded.
   */
  async captureSnapshot(
    workspace?: string,
    message?: string,
  ): Promise<SnapshotResult> {
    const { workspaceDir, snapshotDir } = this.resolveTargetDirs(workspace);
    await this.ensureShadowRepo(snapshotDir);

    const existing = this.loadTimeline(snapshotDir);
    const commits = existing
      ? existing.commits.slice(0, existing.cursor + 1)
      : [];

    await this.execGit(["add", "-A"], {
      snapshotDir,
      workTree: workspaceDir,
    });

    const timestamp = Date.now();
    await this.execGit(
      ["commit", "--allow-empty", "-m", message ?? `snapshot:${timestamp}`],
      {
        snapshotDir,
        workTree: workspaceDir,
      },
    );

    const commitHash = await this.execGit(["rev-parse", "HEAD"], {
      snapshotDir,
    });

    commits.push(commitHash);
    const index = commits.length - 1;
    this.saveTimeline(snapshotDir, {
      workspaceDir,
      commits,
      cursor: index,
    });

    return {
      commitHash,
      workspaceDir,
      snapshotDir,
      timestamp,
      index,
    };
  }

  /** Restores the workspace to the previous captured snapshot. */
  async undo(): Promise<UndoRedoResult> {
    if (!this.resolvedSnapshotDir) {
      return { ok: false, index: -1, total: 0, reason: "No snapshots recorded" };
    }
    const timeline = this.loadTimeline(this.resolvedSnapshotDir);
    if (!timeline || timeline.commits.length === 0) {
      return { ok: false, index: -1, total: 0, reason: "No snapshots recorded" };
    }
    if (timeline.cursor <= 0) {
      return {
        ok: false,
        commitHash: timeline.commits[0],
        index: timeline.cursor,
        total: timeline.commits.length,
        reason: "Already at oldest snapshot",
      };
    }

    const nextCursor = timeline.cursor - 1;
    const targetCommit = timeline.commits[nextCursor];
    if (!targetCommit) {
      return {
        ok: false,
        index: timeline.cursor,
        total: timeline.commits.length,
        reason: "Missing target commit",
      };
    }

    const workTree = this.workspaceDir ?? timeline.workspaceDir;
    await this.execGit(["reset", "--hard", targetCommit], {
      snapshotDir: this.resolvedSnapshotDir,
      workTree,
    });

    this.saveTimeline(this.resolvedSnapshotDir, {
      workspaceDir: workTree,
      commits: timeline.commits,
      cursor: nextCursor,
    });

    return {
      ok: true,
      commitHash: targetCommit,
      index: nextCursor,
      total: timeline.commits.length,
    };
  }

  /** Re-applies the next captured snapshot after an `undo()`. */
  async redo(): Promise<UndoRedoResult> {
    if (!this.resolvedSnapshotDir) {
      return { ok: false, index: -1, total: 0, reason: "No snapshots recorded" };
    }
    const timeline = this.loadTimeline(this.resolvedSnapshotDir);
    if (!timeline || timeline.commits.length === 0) {
      return { ok: false, index: -1, total: 0, reason: "No snapshots recorded" };
    }
    if (timeline.cursor >= timeline.commits.length - 1) {
      return {
        ok: false,
        commitHash: timeline.commits[timeline.cursor],
        index: timeline.cursor,
        total: timeline.commits.length,
        reason: "Already at latest snapshot",
      };
    }

    const nextCursor = timeline.cursor + 1;
    const targetCommit = timeline.commits[nextCursor];
    if (!targetCommit) {
      return {
        ok: false,
        index: timeline.cursor,
        total: timeline.commits.length,
        reason: "Missing target commit",
      };
    }

    const workTree = this.workspaceDir ?? timeline.workspaceDir;
    await this.execGit(["reset", "--hard", targetCommit], {
      snapshotDir: this.resolvedSnapshotDir,
      workTree,
    });

    this.saveTimeline(this.resolvedSnapshotDir, {
      workspaceDir: workTree,
      commits: timeline.commits,
      cursor: nextCursor,
    });

    return {
      ok: true,
      commitHash: targetCommit,
      index: nextCursor,
      total: timeline.commits.length,
    };
  }

  /** Returns the recorded snapshot commit timeline and current cursor index. */
  async getHistory(): Promise<ShadowHistory> {
    if (!this.resolvedSnapshotDir) {
      return { workspaceDir: this.workspaceDir, commits: [], cursor: -1 };
    }
    const timeline = this.loadTimeline(this.resolvedSnapshotDir);
    if (!timeline) {
      return { workspaceDir: this.workspaceDir, commits: [], cursor: -1 };
    }
    return {
      workspaceDir: timeline.workspaceDir,
      commits: [...timeline.commits],
      cursor: timeline.cursor,
    };
  }

  private resolveSnapshotDirOnly(workspace?: string): string {
    if (workspace) {
      return this.resolveTargetDirs(workspace).snapshotDir;
    }
    if (this.resolvedSnapshotDir) {
      return this.resolvedSnapshotDir;
    }
    return this.resolveTargetDirs().snapshotDir;
  }

  /**
   * Tags `commitHash` under `refs/harness/checkpoints/<sanitizedRef>` so
   * checkpoint commits stay permanently reachable and immune to git GC.
   */
  async tagRef(
    refName: string,
    commitHash: string,
    workspace?: string,
  ): Promise<void> {
    const snapshotDir = this.resolveSnapshotDirOnly(workspace);
    await this.ensureShadowRepo(snapshotDir);
    const fullRef = `refs/harness/checkpoints/${sanitizeRefName(refName)}`;
    await this.execGit(["update-ref", fullRef, commitHash], { snapshotDir });
  }

  /**
   * Restores the workspace cleanly to `commitHash` (`reset --hard` + `clean -fd`)
   * without truncating `commits[]` in `harness-timeline.json`.
   */
  async checkoutSnapshot(
    commitHash: string,
    workspace?: string,
  ): Promise<{ ok: boolean; commitHash: string }> {
    const { workspaceDir, snapshotDir } = this.resolveTargetDirs(workspace);
    if (!existsSync(join(snapshotDir, "HEAD"))) {
      return { ok: false, commitHash };
    }

    await this.execGit(["reset", "--hard", commitHash], {
      snapshotDir,
      workTree: workspaceDir,
    });
    await this.execGit(["clean", "-fd"], {
      snapshotDir,
      workTree: workspaceDir,
    });

    return { ok: true, commitHash };
  }

  /**
   * Computes changed file paths and unified diff between two shadow commits.
   */
  async diffSnapshots(
    fromHash: string,
    toHash: string,
    workspace?: string,
  ): Promise<{ filesChanged: string[]; unifiedDiff: string }> {
    const snapshotDir = this.resolveSnapshotDirOnly(workspace);
    const [namesOutput, unifiedDiff] = await Promise.all([
      this.execGit(["diff", "--name-only", fromHash, toHash], { snapshotDir }),
      this.execGit(["diff", fromHash, toHash], { snapshotDir }),
    ]);

    const filesChanged = namesOutput
      ? namesOutput
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
      : [];

    return { filesChanged, unifiedDiff };
  }

  /**
   * Returns the current `HEAD` commit hash in the shadow repository,
   * or `null` if the shadow repository has not been initialized yet.
   */
  async getHeadCommit(workspace?: string): Promise<string | null> {
    let snapshotDir: string | null = null;
    if (workspace) {
      snapshotDir = this.resolveTargetDirs(workspace).snapshotDir;
    } else if (this.resolvedSnapshotDir) {
      snapshotDir = this.resolvedSnapshotDir;
    } else if (this.workspaceDir) {
      snapshotDir = this.resolveTargetDirs().snapshotDir;
    }

    if (!snapshotDir || !existsSync(join(snapshotDir, "HEAD"))) {
      return null;
    }

    try {
      const hash = await this.execGit(["rev-parse", "--verify", "HEAD"], {
        snapshotDir,
      });
      return hash.length > 0 ? hash : null;
    } catch {
      return null;
    }
  }
}

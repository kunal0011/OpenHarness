import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

const SHADOW_GIT_EXCLUDE_PATTERNS = [
  "node_modules/",
  ".env",
  ".env.*",
  "!.env.example",
  "!.env.sample",
  "!.env.template",
  "!.env.*.example",
  "!.env.*.sample",
  "!.env.*.template",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  ".git-credentials",
  ".npmrc",
  ".netrc",
  "application_default_credentials.json",
  "*service-account*.json",
];

export interface ShadowGitOptions {
  /** Explicit directory for the external shadow git repository. */
  snapshotDir?: string;
  /** Base directory for workspace-hashed shadow repos (defaults to `~/.harness/snapshots`). */
  baseSnapshotsDir?: string;
  /** Optional default workspace directory to bind on construction. */
  workspaceDir?: string;
  /** Bounded timeout in ms for git subprocesses (defaults to 30000ms). */
  gitTimeoutMs?: number;
  /** Maximum file size in bytes included in snapshots (defaults to 10 MiB; <= 0 or Infinity disables). */
  maxFileSizeBytes?: number;
  /** Additional gitignore-style patterns excluded from shadow snapshots. */
  extraExcludePatterns?: string[];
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
 *
 * All operations resolve `{ workspaceDir, snapshotDir }` per call without
 * mutating shared workspace state across concurrent sessions.
 */
export class ShadowGit {
  private readonly explicitSnapshotDir: string | null;
  private readonly baseSnapshotsDir: string;
  private readonly defaultWorkspaceDir: string | null;
  private readonly gitTimeoutMs: number;
  private readonly maxFileSizeBytes: number;
  private readonly excludePatterns: readonly string[];
  /**
   * Backwards-compatible fallback ONLY for single-workspace callers that construct
   * `new ShadowGit({ snapshotDir })` with no `workspaceDir` and call `captureSnapshot(ws)`
   * followed by `undo()` without repeating `ws`. Never overwrites `defaultWorkspaceDir`
   * and never bleeds when callers pass explicit `workspace` per call.
   */
  private singleWorkspaceFallback: string | null = null;

  constructor(options: ShadowGitOptions = {}) {
    this.explicitSnapshotDir = options.snapshotDir
      ? resolve(options.snapshotDir)
      : null;
    this.baseSnapshotsDir = resolve(
      options.baseSnapshotsDir ?? join(homedir(), ".harness", "snapshots"),
    );
    this.defaultWorkspaceDir = options.workspaceDir
      ? resolve(options.workspaceDir)
      : null;
    this.gitTimeoutMs =
      options.gitTimeoutMs !== undefined &&
      Number.isFinite(options.gitTimeoutMs) &&
      options.gitTimeoutMs > 0
        ? options.gitTimeoutMs
        : DEFAULT_GIT_TIMEOUT_MS;
    this.maxFileSizeBytes =
      options.maxFileSizeBytes === undefined
        ? DEFAULT_MAX_FILE_SIZE_BYTES
        : !Number.isFinite(options.maxFileSizeBytes) ||
            options.maxFileSizeBytes <= 0
          ? Number.POSITIVE_INFINITY
          : options.maxFileSizeBytes;
    this.excludePatterns = [
      ...SHADOW_GIT_EXCLUDE_PATTERNS,
      ...(options.extraExcludePatterns ?? []),
    ];
  }

  /** Returns the resolved external shadow git directory for `workspace` (or default), if bound. */
  getSnapshotDir(workspace?: string): string | null {
    if (this.explicitSnapshotDir) {
      return this.explicitSnapshotDir;
    }
    const ws = workspace
      ? resolve(workspace)
      : (this.defaultWorkspaceDir ?? this.singleWorkspaceFallback);
    return ws ? deriveSnapshotDir(this.baseSnapshotsDir, ws) : null;
  }

  private resolveTargetDirs(workspace?: string): {
    workspaceDir: string;
    snapshotDir: string;
  } {
    const ws = workspace
      ? resolve(workspace)
      : (this.defaultWorkspaceDir ?? this.singleWorkspaceFallback);
    if (!ws) {
      throw new Error(
        "ShadowGit workspace directory is not set; pass workspace to captureSnapshot(workspace)",
      );
    }
    if (
      workspace &&
      this.defaultWorkspaceDir === null &&
      this.singleWorkspaceFallback === null
    ) {
      this.singleWorkspaceFallback = ws;
    }
    const snapshotDir =
      this.explicitSnapshotDir ?? deriveSnapshotDir(this.baseSnapshotsDir, ws);
    return {
      workspaceDir: ws,
      snapshotDir,
    };
  }

  private async execGit(
    args: string[],
    opts: { snapshotDir?: string; workTree?: string; timeoutMs?: number } = {},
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

    const spawnOptions: Parameters<typeof Bun.spawn>[1] & { detached?: boolean } = {
      ...(opts.workTree ? { cwd: opts.workTree } : {}),
      env: buildSanitizedGitEnv(),
      stdout: "pipe",
      stderr: "pipe",
      ...(process.platform !== "win32" ? { detached: true } : {}),
    };

    const proc = Bun.spawn(cmd, spawnOptions);

    const killGroup = () => {
      if (
        process.platform !== "win32" &&
        Number.isInteger(proc.pid) &&
        proc.pid > 0
      ) {
        try {
          process.kill(-proc.pid, "SIGKILL");
          return;
        } catch {
          // Process group may already have exited or not be a group leader; fall back.
        }
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore if already exited
      }
    };

    const timeoutMs = opts.timeoutMs ?? this.gitTimeoutMs;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const ioPromise = Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array> | null).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array> | null).text(),
      proc.exited,
    ]);
    // Avoid unhandled rejection if timeoutPromise wins the race.
    ioPromise.catch(() => {});

    const timeoutPromise =
      timeoutMs > 0
        ? new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              killGroup();
              reject(
                new Error(
                  `ShadowGit command timed out after ${timeoutMs}ms: git ${args.join(" ")}`,
                ),
              );
            }, timeoutMs);
          })
        : null;

    try {
      const [stdout, stderr, code] = timeoutPromise
        ? await Promise.race([ioPromise, timeoutPromise])
        : await ioPromise;

      if (timedOut) {
        throw new Error(
          `ShadowGit command timed out after ${timeoutMs}ms: git ${args.join(" ")}`,
        );
      }

      if (code !== 0) {
        throw new Error(
          `ShadowGit command failed (${code}): git ${args.join(" ")}\n${stderr.trim()}`,
        );
      }
      return stdout.trim();
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private excludeFilePath(snapshotDir: string): string {
    return join(snapshotDir, "info", "exclude");
  }

  private escapeGitignorePath(relPath: string): string {
    const escaped = relPath.replace(/[\\#!\*\?\[\]]/g, (ch) => `\\${ch}`);
    return `/${escaped}`;
  }

  private ensureExcludeFile(
    snapshotDir: string,
    extraRelativePaths: readonly string[] = [],
  ): string {
    const excludeFile = this.excludeFilePath(snapshotDir);
    mkdirSync(join(snapshotDir, "info"), { recursive: true });
    const lines = [
      ...this.excludePatterns,
      ...extraRelativePaths.map((p) => this.escapeGitignorePath(p)),
    ];
    writeFileSync(excludeFile, `${lines.join("\n")}\n`, "utf8");
    return excludeFile;
  }

  private async ensureShadowRepo(snapshotDir: string): Promise<void> {
    const headPath = join(snapshotDir, "HEAD");
    if (existsSync(headPath)) {
      this.ensureExcludeFile(snapshotDir);
      return;
    }

    mkdirSync(snapshotDir, { recursive: true });
    await this.execGit(["init", "--bare", snapshotDir]);
    // Clear bare flag so `--work-tree` operations (`add`, `reset --hard`) are permitted.
    await this.execGit(["config", "core.bare", "false"], { snapshotDir });
    this.ensureExcludeFile(snapshotDir);
  }

  private async findOversizedRelPaths(
    snapshotDir: string,
    workspaceDir: string,
    excludeFile: string,
  ): Promise<string[]> {
    if (!Number.isFinite(this.maxFileSizeBytes)) {
      return [];
    }
    const raw = await this.execGit(
      [
        "ls-files",
        "--others",
        "--modified",
        `--exclude-from=${excludeFile}`,
        "-z",
      ],
      { snapshotDir, workTree: workspaceDir },
    );
    if (!raw) {
      return [];
    }
    const relPaths = raw.split("\0").filter((p) => p.length > 0);
    const oversized: string[] = [];
    const batchSize = 32;
    for (let i = 0; i < relPaths.length; i += batchSize) {
      const batch = relPaths.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map(async (relPath) => {
          try {
            const st = await lstat(join(workspaceDir, relPath));
            return st.isFile() && st.size > this.maxFileSizeBytes
              ? relPath
              : null;
          } catch {
            return null;
          }
        }),
      );
      for (const hit of results) {
        if (hit) oversized.push(hit);
      }
    }
    return oversized;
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
    const excludeFile = this.ensureExcludeFile(snapshotDir);

    const existing = this.loadTimeline(snapshotDir);
    const commits = existing
      ? existing.commits.slice(0, existing.cursor + 1)
      : [];

    const oversizedRelPaths = await this.findOversizedRelPaths(
      snapshotDir,
      workspaceDir,
      excludeFile,
    );
    if (oversizedRelPaths.length > 0) {
      this.ensureExcludeFile(snapshotDir, oversizedRelPaths);
    }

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

  /** Restores `workspace` (or default workspace) to the previous captured snapshot. */
  async undo(workspace?: string): Promise<UndoRedoResult> {
    const snapshotDir = this.getSnapshotDir(workspace);
    if (!snapshotDir) {
      return { ok: false, index: -1, total: 0, reason: "No snapshots recorded" };
    }
    const timeline = this.loadTimeline(snapshotDir);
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

    const workTree = workspace
      ? resolve(workspace)
      : (this.defaultWorkspaceDir ?? timeline.workspaceDir);
    await this.execGit(["reset", "--hard", targetCommit], {
      snapshotDir,
      workTree,
    });

    this.saveTimeline(snapshotDir, {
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
  async redo(workspace?: string): Promise<UndoRedoResult> {
    const snapshotDir = this.getSnapshotDir(workspace);
    if (!snapshotDir) {
      return { ok: false, index: -1, total: 0, reason: "No snapshots recorded" };
    }
    const timeline = this.loadTimeline(snapshotDir);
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

    const workTree = workspace
      ? resolve(workspace)
      : (this.defaultWorkspaceDir ?? timeline.workspaceDir);
    await this.execGit(["reset", "--hard", targetCommit], {
      snapshotDir,
      workTree,
    });

    this.saveTimeline(snapshotDir, {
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
  async getHistory(workspace?: string): Promise<ShadowHistory> {
    const resolvedWs = workspace
      ? resolve(workspace)
      : (this.defaultWorkspaceDir ?? this.singleWorkspaceFallback);
    const snapshotDir = this.getSnapshotDir(workspace);
    if (!snapshotDir) {
      return { workspaceDir: resolvedWs, commits: [], cursor: -1 };
    }
    const timeline = this.loadTimeline(snapshotDir);
    if (!timeline) {
      return { workspaceDir: resolvedWs, commits: [], cursor: -1 };
    }
    return {
      workspaceDir: timeline.workspaceDir,
      commits: [...timeline.commits],
      cursor: timeline.cursor,
    };
  }

  private resolveSnapshotDirOnly(workspace?: string): string {
    const dir = this.getSnapshotDir(workspace);
    if (dir) {
      return dir;
    }
    return this.resolveTargetDirs(workspace).snapshotDir;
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
   * Non-destructively restores tracked snapshot files to `commitHash` without
   * running `git clean -fd` so untracked user files in the workspace stay untouched.
   */
  async checkoutSnapshot(
    commitHash: string,
    workspace?: string,
  ): Promise<{ ok: boolean; commitHash: string }> {
    const { workspaceDir, snapshotDir } = this.resolveTargetDirs(workspace);
    if (!existsSync(join(snapshotDir, "HEAD"))) {
      return { ok: false, commitHash };
    }

    // Determine files tracked at HEAD vs target `commitHash` so ONLY files
    // introduced in snapshot commits after `commitHash` are removed — never
    // wiping unrelated untracked user files (`git clean -fd` removed per E13-S01).
    let addedSinceTarget: string[] = [];
    try {
      const diffAdded = await this.execGit(
        ["diff", "--name-only", "--diff-filter=A", commitHash, "HEAD"],
        { snapshotDir },
      );
      if (diffAdded) {
        addedSinceTarget = diffAdded
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
      }
    } catch {
      addedSinceTarget = [];
    }

    await this.execGit(["reset", "--hard", commitHash], {
      snapshotDir,
      workTree: workspaceDir,
    });

    const { rmSync } = await import("node:fs");
    for (const relPath of addedSinceTarget) {
      const absPath = join(workspaceDir, relPath);
      if (existsSync(absPath)) {
        rmSync(absPath, { force: true });
      }
    }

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

  /** Alias for {@link diffSnapshots} matching E01 spec naming. */
  diffBetween(
    fromHash: string,
    toHash: string,
    workspace?: string,
  ): Promise<{ filesChanged: string[]; unifiedDiff: string }> {
    return this.diffSnapshots(fromHash, toHash, workspace);
  }

  /**
   * Returns the current `HEAD` commit hash in the shadow repository,
   * or `null` if the shadow repository has not been initialized yet.
   */
  async getHeadCommit(workspace?: string): Promise<string | null> {
    const snapshotDir = this.getSnapshotDir(workspace);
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

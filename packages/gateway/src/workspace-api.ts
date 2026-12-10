import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class WorkspaceAccessError extends Error {
  readonly status: number;

  constructor(message: string, status = 403) {
    super(message);
    this.name = "WorkspaceAccessError";
    this.status = status;
  }
}

export interface WorkspaceTreeNode {
  name: string;
  path: string;
  type: "file" | "dir";
  size?: number;
  extension?: string;
  children?: WorkspaceTreeNode[];
}

export interface WorkspaceFileReadResult {
  path: string;
  content: string;
  size: number;
  mtimeMs: number;
  language: string;
  binary: boolean;
}

export interface WorkspaceFileWriteResult {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface GitFileStatusEntry {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
}

export interface WorkspaceGitStatusResult {
  isGitRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: GitFileStatusEntry[];
}

export interface WorkspaceGitDiffResult {
  path: string | null;
  unifiedDiff: string;
  before: string;
  after: string;
}

const SKIPPED_DIRS = new Set([
  ".git",
  "node_modules",
  ".DS_Store",
  "dist",
  "dist-electron",
  ".next",
  ".turbo",
  "target",
]);

const MAX_READ_BYTES = 2 * 1024 * 1024;

const LANGUAGE_MAP: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".jsonc": "json",
  ".md": "markdown",
  ".mdx": "markdown",
  ".css": "css",
  ".scss": "scss",
  ".less": "less",
  ".html": "html",
  ".htm": "html",
  ".xml": "xml",
  ".svg": "xml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "ini",
  ".rs": "rust",
  ".py": "python",
  ".go": "go",
  ".sh": "shell",
  ".zsh": "shell",
  ".bash": "shell",
  ".sql": "sql",
  ".dockerfile": "dockerfile",
  ".tf": "hcl",
  ".hcl": "hcl",
};

export function detectMonacoLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  if (base === "dockerfile" || base.startsWith("dockerfile.")) {
    return "dockerfile";
  }
  const ext = extname(lower);
  return LANGUAGE_MAP[ext] ?? "plaintext";
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return (
    rel === "" ||
    (!rel.startsWith("..") && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/**
 * Resolves `relativePath` strictly inside `workspaceRoot`, blocking `..`
 * segments and symlink escapes outside the workspace root.
 */
export function resolveWorkspacePath(
  workspaceRoot: string,
  relativePath = ".",
): string {
  const trimmedRoot = workspaceRoot.trim();
  if (!trimmedRoot) {
    throw new WorkspaceAccessError("Workspace directory is not configured", 400);
  }
  const resolvedRoot = resolve(trimmedRoot);
  if (!existsSync(resolvedRoot)) {
    throw new WorkspaceAccessError("Workspace directory does not exist", 404);
  }
  const rootReal = realpathSync(resolvedRoot);

  const normalizedRel = relativePath.trim() === "" ? "." : relativePath.trim();
  if (isAbsolute(normalizedRel)) {
    throw new WorkspaceAccessError(
      `Absolute paths are not allowed outside workspace: ${normalizedRel}`,
      403,
    );
  }

  const candidate = resolve(rootReal, normalizedRel);
  if (!isInsideRoot(rootReal, candidate)) {
    throw new WorkspaceAccessError(
      `Path escapes workspace root: ${normalizedRel}`,
      403,
    );
  }

  if (existsSync(candidate)) {
    const candidateReal = realpathSync(candidate);
    if (!isInsideRoot(rootReal, candidateReal)) {
      throw new WorkspaceAccessError(
        `Symlink escapes workspace root: ${normalizedRel}`,
        403,
      );
    }
    return candidateReal;
  }

  // Walk up to deepest existing ancestor to ensure intermediate symlinks cannot escape
  let cursor = dirname(candidate);
  while (cursor !== dirname(cursor)) {
    if (existsSync(cursor)) {
      const cursorReal = realpathSync(cursor);
      if (!isInsideRoot(rootReal, cursorReal)) {
        throw new WorkspaceAccessError(
          `Parent symlink escapes workspace root: ${normalizedRel}`,
          403,
        );
      }
      break;
    }
    cursor = dirname(cursor);
  }

  return candidate;
}

export function listWorkspaceTree(
  workspaceRoot: string,
  relativePath = ".",
  maxDepth = 3,
): WorkspaceTreeNode[] {
  const boundedDepth = Math.max(1, Math.min(6, Math.floor(maxDepth)));
  const rootReal = realpathSync(resolve(workspaceRoot));
  const targetDir = resolveWorkspacePath(rootReal, relativePath);
  const stat = statSync(targetDir);
  if (!stat.isDirectory()) {
    throw new WorkspaceAccessError(
      `Target path is not a directory: ${relativePath}`,
      400,
    );
  }

  const walk = (dirPath: string, depth: number): WorkspaceTreeNode[] => {
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return [];
    }

    const dirs: WorkspaceTreeNode[] = [];
    const files: WorkspaceTreeNode[] = [];

    for (const entry of entries) {
      if (SKIPPED_DIRS.has(entry.name)) {
        continue;
      }
      const fullPath = join(dirPath, entry.name);
      const relPath = relative(rootReal, fullPath).split(sep).join("/");
      if (entry.isDirectory()) {
        dirs.push({
          name: entry.name,
          path: relPath,
          type: "dir",
          children: depth < boundedDepth ? walk(fullPath, depth + 1) : [],
        });
      } else if (entry.isFile()) {
        let size: number | undefined;
        try {
          size = statSync(fullPath).size;
        } catch {
          size = undefined;
        }
        const ext = extname(entry.name);
        files.push({
          name: entry.name,
          path: relPath,
          type: "file",
          ...(size !== undefined ? { size } : {}),
          ...(ext ? { extension: ext } : {}),
        });
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return [...dirs, ...files];
  };

  return walk(targetDir, 1);
}

export function readWorkspaceFile(
  workspaceRoot: string,
  relativePath: string,
): WorkspaceFileReadResult {
  if (!relativePath || relativePath.trim() === "" || relativePath.trim() === ".") {
    throw new WorkspaceAccessError("File path is required", 400);
  }
  const rootReal = realpathSync(resolve(workspaceRoot));
  const target = resolveWorkspacePath(rootReal, relativePath);
  if (!existsSync(target)) {
    throw new WorkspaceAccessError(`File not found: ${relativePath}`, 404);
  }
  const stat = statSync(target);
  if (!stat.isFile()) {
    throw new WorkspaceAccessError(`Path is not a file: ${relativePath}`, 400);
  }
  if (stat.size > MAX_READ_BYTES) {
    throw new WorkspaceAccessError(
      `File exceeds 2 MiB preview limit (${stat.size} bytes)`,
      413,
    );
  }

  const raw = readFileSync(target);
  const sampleLen = Math.min(raw.length, 8192);
  let isBinary = false;
  for (let i = 0; i < sampleLen; i += 1) {
    if (raw[i] === 0) {
      isBinary = true;
      break;
    }
  }

  const relPath = relative(rootReal, target).split(sep).join("/");
  return {
    path: relPath,
    content: isBinary ? "" : raw.toString("utf8"),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    language: detectMonacoLanguage(relPath),
    binary: isBinary,
  };
}

export function writeWorkspaceFile(
  workspaceRoot: string,
  relativePath: string,
  content: string,
): WorkspaceFileWriteResult {
  if (!relativePath || relativePath.trim() === "" || relativePath.trim() === ".") {
    throw new WorkspaceAccessError("File path is required", 400);
  }
  const rootReal = realpathSync(resolve(workspaceRoot));
  const target = resolveWorkspacePath(rootReal, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
  const stat = statSync(target);
  const relPath = relative(rootReal, target).split(sep).join("/");
  return {
    path: relPath,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

async function runGitCommand(
  cwd: string,
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

export async function getWorkspaceGitStatus(
  workspaceRoot: string,
): Promise<WorkspaceGitStatusResult> {
  const rootReal = realpathSync(resolve(workspaceRoot));
  const res = await runGitCommand(rootReal, [
    "status",
    "--porcelain=v1",
    "-b",
  ]);
  if (res.exitCode !== 0) {
    return {
      isGitRepo: false,
      branch: null,
      ahead: 0,
      behind: 0,
      files: [],
    };
  }

  const lines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0);
  let branch: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitFileStatusEntry[] = [];

  for (const line of lines) {
    if (line.startsWith("## ")) {
      const header = line.slice(3).trim();
      const bracketIdx = header.indexOf(" [");
      const branchPart = bracketIdx >= 0 ? header.slice(0, bracketIdx) : header;
      const dotsIdx = branchPart.indexOf("...");
      branch =
        dotsIdx >= 0
          ? branchPart.slice(0, dotsIdx)
          : branchPart.replace(/^No commits yet on /, "");
      if (bracketIdx >= 0) {
        const meta = header.slice(bracketIdx);
        const aheadMatch = /ahead (\d+)/.exec(meta);
        const behindMatch = /behind (\d+)/.exec(meta);
        ahead = aheadMatch?.[1] ? Number.parseInt(aheadMatch[1], 10) : 0;
        behind = behindMatch?.[1] ? Number.parseInt(behindMatch[1], 10) : 0;
      }
      continue;
    }

    if (line.length < 4) continue;
    const x = line[0] ?? " ";
    const y = line[1] ?? " ";
    let filePath = line.slice(3).trim();
    const renameIdx = filePath.indexOf(" -> ");
    if (renameIdx >= 0) {
      filePath = filePath.slice(renameIdx + 4);
    }
    const status = `${x}${y}`.trim() || "?";
    files.push({
      path: filePath,
      status,
      staged: x !== " " && x !== "?",
      unstaged: y !== " ",
    });
  }

  return {
    isGitRepo: true,
    branch,
    ahead,
    behind,
    files,
  };
}

export async function getWorkspaceGitDiff(
  workspaceRoot: string,
  relativePath?: string,
): Promise<WorkspaceGitDiffResult> {
  const rootReal = realpathSync(resolve(workspaceRoot));
  if (!relativePath || !relativePath.trim()) {
    const diffRes = await runGitCommand(rootReal, ["diff", "HEAD"]);
    const fallbackRes =
      diffRes.exitCode === 0
        ? diffRes
        : await runGitCommand(rootReal, ["diff"]);
    return {
      path: null,
      unifiedDiff: fallbackRes.stdout,
      before: "",
      after: "",
    };
  }

  const normalized = relativePath.trim();
  const safeTarget = resolveWorkspacePath(rootReal, normalized);
  const relPosix = relative(rootReal, safeTarget).split(sep).join("/");

  const showRes = await runGitCommand(rootReal, ["show", `HEAD:${relPosix}`]);
  const before = showRes.exitCode === 0 ? showRes.stdout : "";

  let after = "";
  if (existsSync(safeTarget) && statSync(safeTarget).isFile()) {
    const readRes = readWorkspaceFile(rootReal, relPosix);
    after = readRes.binary ? "" : readRes.content;
  }

  const diffRes = await runGitCommand(rootReal, [
    "diff",
    "HEAD",
    "--",
    relPosix,
  ]);
  let unifiedDiff = diffRes.exitCode === 0 ? diffRes.stdout : "";
  if (!unifiedDiff && (before !== after || (!before && after))) {
    const addedLines = after.split("\n").map((l) => `+${l}`);
    const removedLines = before ? before.split("\n").map((l) => `-${l}`) : [];
    unifiedDiff = [
      `--- ${before ? `a/${relPosix}` : "/dev/null"}`,
      `+++ b/${relPosix}`,
      `@@ -${before ? 1 : 0},${before ? removedLines.length : 0} +1,${addedLines.length} @@`,
      ...removedLines,
      ...addedLines,
    ].join("\n");
  }

  return {
    path: relPosix,
    unifiedDiff,
    before,
    after,
  };
}

import { existsSync, realpathSync } from "node:fs";
import {
  access,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { classifyPath } from "@harness/sandbox";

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
  truncated?: boolean;
}

const MAX_TREE_NODES = 2_000;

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

function assertPathGuardSafe(
  rootReal: string,
  targetPath: string,
  normalizedRel: string,
): void {
  const rel = relative(rootReal, targetPath);
  if (rel === "") {
    return;
  }
  const check = classifyPath(targetPath, rootReal);
  if (check.zone === "protected" || check.zone === "outside_workspace") {
    throw new WorkspaceAccessError(
      check.reason ?? `Path blocked by PathGuard: ${normalizedRel}`,
      403,
    );
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function truncateUtf8ToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: `${buf.subarray(0, end).toString("utf8")}\n... [truncated: exceeded 2 MiB preview limit]\n`,
    truncated: true,
  };
}

/**
 * Resolves `relativePath` strictly inside `workspaceRoot`, blocking `..`
 * segments, symlink escapes outside the workspace root, and `PathGuard` protected paths.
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
    assertPathGuardSafe(rootReal, candidateReal, normalizedRel);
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

  assertPathGuardSafe(rootReal, candidate, normalizedRel);
  return candidate;
}

export async function resolveWorkspacePathAsync(
  workspaceRoot: string,
  relativePath = ".",
): Promise<string> {
  const trimmedRoot = workspaceRoot.trim();
  if (!trimmedRoot) {
    throw new WorkspaceAccessError("Workspace directory is not configured", 400);
  }
  const resolvedRoot = resolve(trimmedRoot);
  if (!(await pathExists(resolvedRoot))) {
    throw new WorkspaceAccessError("Workspace directory does not exist", 404);
  }
  const rootReal = await realpath(resolvedRoot);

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

  if (await pathExists(candidate)) {
    const candidateReal = await realpath(candidate);
    if (!isInsideRoot(rootReal, candidateReal)) {
      throw new WorkspaceAccessError(
        `Symlink escapes workspace root: ${normalizedRel}`,
        403,
      );
    }
    assertPathGuardSafe(rootReal, candidateReal, normalizedRel);
    return candidateReal;
  }

  let cursor = dirname(candidate);
  while (cursor !== dirname(cursor)) {
    if (await pathExists(cursor)) {
      const cursorReal = await realpath(cursor);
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

  assertPathGuardSafe(rootReal, candidate, normalizedRel);
  return candidate;
}

export async function listWorkspaceTree(
  workspaceRoot: string,
  relativePath = ".",
  maxDepth = 3,
  maxNodes = MAX_TREE_NODES,
): Promise<WorkspaceTreeNode[]> {
  const boundedDepth = Math.max(1, Math.min(6, Math.floor(maxDepth)));
  const boundedMaxNodes = Math.max(1, Math.min(10_000, Math.floor(maxNodes)));
  const rootReal = await realpath(resolve(workspaceRoot));
  const targetDir = await resolveWorkspacePathAsync(rootReal, relativePath);
  const targetStat = await stat(targetDir);
  if (!targetStat.isDirectory()) {
    throw new WorkspaceAccessError(
      `Target path is not a directory: ${relativePath}`,
      400,
    );
  }

  let nodeCount = 0;

  const walk = async (dirPath: string, depth: number): Promise<WorkspaceTreeNode[]> => {
    if (nodeCount >= boundedMaxNodes) {
      return [];
    }
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return [];
    }

    const dirs: WorkspaceTreeNode[] = [];
    const files: WorkspaceTreeNode[] = [];

    for (const entry of entries) {
      if (nodeCount >= boundedMaxNodes) {
        break;
      }
      if (SKIPPED_DIRS.has(entry.name)) {
        continue;
      }
      const fullPath = join(dirPath, entry.name);
      const relPath = relative(rootReal, fullPath).split(sep).join("/");
      const guard = classifyPath(fullPath, rootReal);
      if (guard.zone === "protected" || guard.zone === "outside_workspace") {
        continue;
      }
      if (entry.isDirectory()) {
        nodeCount += 1;
        dirs.push({
          name: entry.name,
          path: relPath,
          type: "dir",
          children:
            depth < boundedDepth && nodeCount < boundedMaxNodes
              ? await walk(fullPath, depth + 1)
              : [],
        });
      } else if (entry.isFile()) {
        nodeCount += 1;
        let size: number | undefined;
        try {
          size = (await stat(fullPath)).size;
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

export async function readWorkspaceFile(
  workspaceRoot: string,
  relativePath: string,
): Promise<WorkspaceFileReadResult> {
  if (!relativePath || relativePath.trim() === "" || relativePath.trim() === ".") {
    throw new WorkspaceAccessError("File path is required", 400);
  }
  const rootReal = await realpath(resolve(workspaceRoot));
  const target = await resolveWorkspacePathAsync(rootReal, relativePath);
  if (!(await pathExists(target))) {
    throw new WorkspaceAccessError(`File not found: ${relativePath}`, 404);
  }
  const fileStat = await stat(target);
  if (!fileStat.isFile()) {
    throw new WorkspaceAccessError(`Path is not a file: ${relativePath}`, 400);
  }
  if (fileStat.size > MAX_READ_BYTES) {
    throw new WorkspaceAccessError(
      `File exceeds 2 MiB preview limit (${fileStat.size} bytes)`,
      413,
    );
  }

  const raw = await readFile(target);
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
    size: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    language: detectMonacoLanguage(relPath),
    binary: isBinary,
  };
}

export async function writeWorkspaceFile(
  workspaceRoot: string,
  relativePath: string,
  content: string,
): Promise<WorkspaceFileWriteResult> {
  if (!relativePath || relativePath.trim() === "" || relativePath.trim() === ".") {
    throw new WorkspaceAccessError("File path is required", 400);
  }
  const rootReal = await realpath(resolve(workspaceRoot));
  const target = await resolveWorkspacePathAsync(rootReal, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  const fileStat = await stat(target);
  const relPath = relative(rootReal, target).split(sep).join("/");
  return {
    path: relPath,
    size: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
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
  const rootReal = await realpath(resolve(workspaceRoot));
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
  const rootReal = await realpath(resolve(workspaceRoot));
  if (!relativePath || !relativePath.trim()) {
    const diffRes = await runGitCommand(rootReal, ["diff", "HEAD"]);
    const fallbackRes =
      diffRes.exitCode === 0
        ? diffRes
        : await runGitCommand(rootReal, ["diff"]);
    const capped = truncateUtf8ToBytes(fallbackRes.stdout, MAX_READ_BYTES);
    return {
      path: null,
      unifiedDiff: capped.text,
      before: "",
      after: "",
      ...(capped.truncated ? { truncated: true } : {}),
    };
  }

  const normalized = relativePath.trim();
  const safeTarget = await resolveWorkspacePathAsync(rootReal, normalized);
  const relPosix = relative(rootReal, safeTarget).split(sep).join("/");

  const showRes = await runGitCommand(rootReal, ["show", `HEAD:${relPosix}`]);
  const cappedBefore = truncateUtf8ToBytes(
    showRes.exitCode === 0 ? showRes.stdout : "",
    MAX_READ_BYTES,
  );
  const before = cappedBefore.text;

  let after = "";
  let fileTooLarge = cappedBefore.truncated;
  if ((await pathExists(safeTarget)) && (await stat(safeTarget)).isFile()) {
    try {
      const readRes = await readWorkspaceFile(rootReal, relPosix);
      after = readRes.binary ? "" : readRes.content;
    } catch (err) {
      if (err instanceof WorkspaceAccessError && err.status === 413) {
        fileTooLarge = true;
        after = "";
      } else {
        throw err;
      }
    }
  }

  const diffRes = await runGitCommand(rootReal, [
    "diff",
    "HEAD",
    "--",
    relPosix,
  ]);
  let unifiedDiff = diffRes.exitCode === 0 ? diffRes.stdout : "";
  if (!unifiedDiff && !fileTooLarge && (before !== after || (!before && after))) {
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
  const cappedDiff = truncateUtf8ToBytes(unifiedDiff, MAX_READ_BYTES);
  const truncated = fileTooLarge || cappedDiff.truncated;

  return {
    path: relPosix,
    unifiedDiff: cappedDiff.text,
    before,
    after,
    ...(truncated ? { truncated: true } : {}),
  };
}

export interface WorkspaceSymbolMatch {
  name: string;
  kind: "function" | "class" | "interface" | "type" | "const" | "enum" | "symbol";
  path: string;
  line: number;
  preview: string;
}

export interface WorkspaceSearchResult {
  kind: "files" | "symbols";
  query: string;
  files: string[];
  symbols: WorkspaceSymbolMatch[];
  totalMatched: number;
  truncated: boolean;
}

const SYMBOL_DECLARATION_RE =
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|const|enum|def|fn|struct|trait)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;

function scoreFileMatch(relPath: string, queryLower: string): number {
  if (!queryLower) return 1;
  const lower = relPath.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  if (base === queryLower) return 1000;
  if (base.startsWith(queryLower)) return 500;
  if (lower.includes(queryLower)) return 250 - Math.min(200, lower.indexOf(queryLower));
  // Fuzzy subsequence match
  let qi = 0;
  for (let i = 0; i < lower.length && qi < queryLower.length; i += 1) {
    if (lower[i] === queryLower[qi]) qi += 1;
  }
  return qi === queryLower.length ? 50 : 0;
}

/**
 * Searches workspace files or top-level symbol declarations using `rg --files`
 * / `rg --json` honoring `.gitignore` with NO 200-file cutoff.
 */
export async function searchWorkspace(
  workspaceRoot: string,
  options: {
    q?: string;
    kind?: "files" | "symbols";
    limit?: number;
  } = {},
): Promise<WorkspaceSearchResult> {
  const rootReal = await realpath(resolve(workspaceRoot));
  const query = (options.q ?? "").trim();
  const queryLower = query.toLowerCase();
  const kind = options.kind ?? "files";
  const limit = Math.max(1, Math.min(5_000, Math.floor(options.limit ?? 500)));
  const rgBin = Bun.which("rg");

  if (kind === "files") {
    let allFiles: string[] = [];
    if (rgBin) {
      const proc = Bun.spawn(
        [rgBin, "--files", "--no-require-git", "--color=never", "--glob", "!.git/**"],
        { cwd: rootReal, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      if (exitCode === 0 || exitCode === 1) {
        allFiles = stdout
          .split(/\r?\n/)
          .map((l) => l.trim().replace(/^\.\//, ""))
          .filter((l) => l.length > 0);
      }
    } else {
      const glob = new Bun.Glob("**/*");
      for await (const rel of glob.scan({ cwd: rootReal, dot: false, onlyFiles: true })) {
        const parts = rel.split(/[\\/]/);
        if (parts.some((p) => SKIPPED_DIRS.has(p))) continue;
        allFiles.push(rel.split(sep).join("/"));
      }
    }

    const scored = allFiles
      .map((f) => ({ path: f, score: scoreFileMatch(f, queryLower) }))
      .filter((item) => item.score > 0);

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.path.localeCompare(b.path);
    });

    const totalMatched = scored.length;
    const files = scored.slice(0, limit).map((s) => s.path);
    return {
      kind: "files",
      query,
      files,
      symbols: [],
      totalMatched,
      truncated: totalMatched > files.length,
    };
  }

  // kind === "symbols"
  const symbols: WorkspaceSymbolMatch[] = [];
  if (rgBin) {
    const pattern =
      "^\\s*(export\\s+)?(default\\s+)?(abstract\\s+)?(async\\s+)?(function|class|interface|type|const|enum|def|fn|struct|trait)\\s+[A-Za-z_$][A-Za-z0-9_$]*";
    const proc = Bun.spawn(
      [
        rgBin,
        "--json",
        "--no-require-git",
        "--max-filesize",
        "1M",
        "--max-columns",
        "300",
        "--glob",
        "!.git/**",
        "--",
        pattern,
        rootReal,
      ],
      { cwd: rootReal, stdout: "pipe", stderr: "pipe" },
    );
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line) as {
          type?: string;
          data?: {
            path?: { text?: string };
            line_number?: number;
            lines?: { text?: string };
          };
        };
        if (msg.type !== "match" || !msg.data?.path?.text || !msg.data.lines?.text) {
          continue;
        }
        const rawLine = msg.data.lines.text.trim();
        const m = SYMBOL_DECLARATION_RE.exec(rawLine);
        if (!m?.[1] || !m[2]) continue;
        const symName = m[2];
        if (queryLower && !symName.toLowerCase().includes(queryLower)) {
          continue;
        }
        const rawKind = m[1];
        const mappedKind: WorkspaceSymbolMatch["kind"] =
          rawKind === "function" || rawKind === "def" || rawKind === "fn"
            ? "function"
            : rawKind === "class" || rawKind === "struct"
              ? "class"
              : rawKind === "interface" || rawKind === "trait"
                ? "interface"
                : rawKind === "type"
                  ? "type"
                  : rawKind === "const"
                    ? "const"
                    : rawKind === "enum"
                      ? "enum"
                      : "symbol";
        const abs = isAbsolute(msg.data.path.text)
          ? msg.data.path.text
          : resolve(rootReal, msg.data.path.text);
        symbols.push({
          name: symName,
          kind: mappedKind,
          path: relative(rootReal, abs).split(sep).join("/"),
          line: msg.data.line_number ?? 1,
          preview: rawLine.slice(0, 200),
        });
      } catch {
        // Ignore malformed JSON line
      }
    }
  }

  symbols.sort((a, b) => {
    if (queryLower) {
      const aExact = a.name.toLowerCase() === queryLower ? 1 : 0;
      const bExact = b.name.toLowerCase() === queryLower ? 1 : 0;
      if (bExact !== aExact) return bExact - aExact;
      const aStarts = a.name.toLowerCase().startsWith(queryLower) ? 1 : 0;
      const bStarts = b.name.toLowerCase().startsWith(queryLower) ? 1 : 0;
      if (bStarts !== aStarts) return bStarts - aStarts;
    }
    return a.name.localeCompare(b.name) || a.path.localeCompare(b.path);
  });

  const totalMatched = symbols.length;
  const sliced = symbols.slice(0, limit);
  return {
    kind: "symbols",
    query,
    files: [],
    symbols: sliced,
    totalMatched,
    truncated: totalMatched > sliced.length,
  };
}

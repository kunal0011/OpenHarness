import { createHash } from "node:crypto";
import { access, readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { SessionId } from "./types";

/** Workspace memory files loaded into the frozen session prefix. */
export const MEMORY_FILENAMES = ["MEMORY.md", "USER.md", "AGENTS.md"] as const;

export type MemoryFilename = (typeof MEMORY_FILENAMES)[number];

export const MAX_INSTRUCTION_FILE_LINES = 200;
export const MAX_INSTRUCTION_TOTAL_BYTES = 25 * 1024;
const MAX_ANCESTOR_WALK_DEPTH = 8;
const DEFAULT_MAX_CACHED_SESSIONS = 1000;
const TRUNCATION_NOTICE = "\n[... truncated for prompt budget]";
const TRUNCATION_NOTICE_BYTES = Buffer.byteLength(TRUNCATION_NOTICE, "utf8");

/** Ancestor or rule instruction file discovered during frozen session snapshot load. */
export interface LoadedInstructionFile {
  readonly path: string;
  readonly label: string;
  readonly content: string;
  readonly truncated: boolean;
}

/** Immutable snapshot of workspace memory files captured at session start. */
export interface FrozenMemorySnapshot {
  readonly workspaceDir: string;
  readonly files: Readonly<Record<MemoryFilename, string | null>>;
  readonly instructionFiles?: readonly LoadedInstructionFile[];
  readonly systemPromptPrefix: string;
  readonly contentHash: string;
  readonly loadedAt: number;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
];

/** Redacts high-confidence secret tokens so raw secrets never enter LLM context. */
export function redactSecrets(input: string): string {
  let sanitized = input;
  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[REDACTED]");
  }
  return sanitized;
}

/**
 * Slices `text` at valid Unicode scalar (UTF-8) boundaries so total byte
 * length never exceeds `maxBytes` and no `U+FFFD` replacement characters are emitted.
 */
function sliceUtf8Boundary(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let usedBytes = 0;
  let result = "";
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (usedBytes + chBytes > maxBytes) {
      break;
    }
    result += ch;
    usedBytes += chBytes;
  }
  return result;
}

/**
 * Caps `raw` to `maxLines` and `remainingBytes` on valid UTF-8 codepoint
 * boundaries so total output including the truncation notice is `<= remainingBytes`.
 */
export function capLinesAndBytes(
  raw: string,
  maxLines: number,
  remainingBytes: number,
): { text: string; truncated: boolean } {
  const budget = Math.max(0, Math.floor(remainingBytes));
  if (budget === 0) {
    return { text: "", truncated: raw.length > 0 };
  }

  const lines = raw.split(/\r?\n/);
  let truncated = false;
  let limited = lines;
  if (lines.length > maxLines) {
    limited = lines.slice(0, maxLines);
    truncated = true;
  }
  let text = limited.join("\n").trimEnd();
  const contentBudget = truncated
    ? Math.max(0, budget - TRUNCATION_NOTICE_BYTES)
    : budget;
  const byteLen = Buffer.byteLength(text, "utf8");
  if (byteLen > contentBudget) {
    const effectiveContentBudget = Math.max(0, budget - TRUNCATION_NOTICE_BYTES);
    text = sliceUtf8Boundary(text, effectiveContentBudget).trimEnd();
    truncated = true;
  }
  if (truncated) {
    if (budget >= TRUNCATION_NOTICE_BYTES) {
      const combined = `${text}${TRUNCATION_NOTICE}`;
      if (Buffer.byteLength(combined, "utf8") <= budget) {
        text = combined;
      } else {
        text = sliceUtf8Boundary(
          combined,
          budget,
        );
      }
    } else {
      text = sliceUtf8Boundary(text, budget);
    }
  }
  return { text, truncated };
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readMemoryFile(
  workspaceDir: string,
  filename: MemoryFilename,
): Promise<string | null> {
  const filePath = join(workspaceDir, filename);
  try {
    const raw = await readFile(filePath, "utf8");
    return redactSecrets(raw);
  } catch {
    return null;
  }
}

/**
 * Walks ancestor directories from `workspaceDir` up to the git root (or up to
 * 8 parent levels), discovering `AGENTS.md`, `CLAUDE.md`, and `.agents/rules/*.md`
 * in root-to-leaf order with 200-line per-file and 25 KB total caps.
 */
async function discoverInstructionFiles(
  workspaceDir: string,
): Promise<LoadedInstructionFile[]> {
  const absWorkspace = resolve(workspaceDir);
  if (!(await pathExists(absWorkspace))) {
    return [];
  }

  const dirsLeafToRoot: string[] = [];
  let cursor = absWorkspace;
  for (let depth = 0; depth < MAX_ANCESTOR_WALK_DEPTH; depth += 1) {
    dirsLeafToRoot.push(cursor);
    if (await pathExists(join(cursor, ".git"))) {
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  const dirsRootToLeaf = dirsLeafToRoot.reverse();
  const discovered: LoadedInstructionFile[] = [];
  let remainingBytes = MAX_INSTRUCTION_TOTAL_BYTES;
  const seenPaths = new Set<string>();

  const tryLoad = async (filePath: string, label: string) => {
    if (remainingBytes <= 0 || seenPaths.has(filePath)) {
      return;
    }
    seenPaths.add(filePath);
    try {
      const raw = redactSecrets(await readFile(filePath, "utf8"));
      if (raw.trim().length === 0) return;
      const { text, truncated } = capLinesAndBytes(
        raw,
        MAX_INSTRUCTION_FILE_LINES,
        remainingBytes,
      );
      if (text.length === 0) return;
      remainingBytes = Math.max(
        0,
        remainingBytes - Buffer.byteLength(text, "utf8"),
      );
      discovered.push({
        path: filePath,
        label,
        content: text,
        truncated,
      });
    } catch {
      // Skip unreadable or missing instruction file
    }
  };

  for (const dir of dirsRootToLeaf) {
    const isWorkspaceRoot = dir === absWorkspace;
    // Ancestor AGENTS.md (workspace AGENTS.md is already loaded in `files["AGENTS.md"]`)
    if (!isWorkspaceRoot) {
      await tryLoad(join(dir, "AGENTS.md"), `AGENTS.md (${dir})`);
    }
    await tryLoad(
      join(dir, "CLAUDE.md"),
      isWorkspaceRoot ? "CLAUDE.md" : `CLAUDE.md (${dir})`,
    );

    const rulesDir = join(dir, ".agents", "rules");
    try {
      const entries = await readdir(rulesDir);
      const ruleFiles = entries
        .filter((name) => name.endsWith(".md"))
        .sort((a, b) => a.localeCompare(b));
      for (const name of ruleFiles) {
        await tryLoad(
          join(rulesDir, name),
          isWorkspaceRoot
            ? `.agents/rules/${name}`
            : `.agents/rules/${name} (${dir})`,
        );
      }
    } catch {
      // Skip missing or unreadable rules directory
    }
  }

  return discovered;
}

const MEMORY_WRAPPER_OPEN = "<memory_snapshot>\n";
const MEMORY_WRAPPER_CLOSE = "\n</memory_snapshot>";
const MEMORY_WRAPPER_BYTES = Buffer.byteLength(
  `${MEMORY_WRAPPER_OPEN}${MEMORY_WRAPPER_CLOSE}`,
  "utf8",
);

function formatMemoryPrefix(
  files: Record<MemoryFilename, string | null>,
  instructionFiles: readonly LoadedInstructionFile[],
): string {
  const sections: string[] = [];
  let remainingBytes = Math.max(
    0,
    MAX_INSTRUCTION_TOTAL_BYTES - MEMORY_WRAPPER_BYTES,
  );

  const appendSection = (heading: string, content: string) => {
    const prefix = `${sections.length > 0 ? "\n\n" : ""}## ${heading}\n`;
    const prefixBytes = Buffer.byteLength(prefix, "utf8");
    if (remainingBytes <= prefixBytes) {
      return;
    }
    const { text } = capLinesAndBytes(
      content,
      MAX_INSTRUCTION_FILE_LINES,
      remainingBytes - prefixBytes,
    );
    const trimmed = text.trimEnd();
    if (trimmed.length === 0) {
      return;
    }
    const sectionText = `## ${heading}\n${trimmed}`;
    remainingBytes = Math.max(
      0,
      remainingBytes -
        prefixBytes -
        Buffer.byteLength(trimmed, "utf8"),
    );
    sections.push(sectionText);
  };

  for (const filename of MEMORY_FILENAMES) {
    const content = files[filename];
    if (content !== null && content.trim().length > 0) {
      appendSection(filename, content);
    }
  }

  for (const extra of instructionFiles) {
    if (remainingBytes <= 0) break;
    appendSection(extra.label, extra.content);
  }

  if (sections.length === 0) {
    return "";
  }
  return `${MEMORY_WRAPPER_OPEN}${sections.join("\n\n")}${MEMORY_WRAPPER_CLOSE}`;
}

/** Options for {@link MemoryManager}. */
export interface MemoryManagerOptions {
  /** Maximum session snapshots cached in memory (LRU). Defaults to `1000`. */
  maxSessions?: number;
}

/**
 * Manages frozen `MEMORY.md`, `USER.md`, `AGENTS.md`, ancestor `AGENTS.md` /
 * `CLAUDE.md`, and `.agents/rules/*.md` snapshots per session so system prompt
 * prefixes remain byte-for-byte stable for KV-cache reuse.
 */
export class MemoryManager {
  private readonly sessionSnapshots = new Map<SessionId, FrozenMemorySnapshot>();
  private readonly maxSessions: number;

  constructor(options: MemoryManagerOptions = {}) {
    this.maxSessions = Math.max(
      1,
      Math.floor(options.maxSessions ?? DEFAULT_MAX_CACHED_SESSIONS),
    );
  }

  /**
   * Loads and freezes memory & instruction files from `workspace` (walking
   * ancestors up to git root with 200-line / 25 KB caps). Missing files are
   * recorded as `null`; accidental secrets are redacted.
   */
  static async loadFrozenSnapshot(
    workspace: string,
  ): Promise<FrozenMemorySnapshot> {
    const [memoryMd, userMd, agentsMd, instructionFiles] = await Promise.all([
      readMemoryFile(workspace, "MEMORY.md"),
      readMemoryFile(workspace, "USER.md"),
      readMemoryFile(workspace, "AGENTS.md"),
      discoverInstructionFiles(workspace),
    ]);
    const files: Record<MemoryFilename, string | null> = {
      "MEMORY.md": memoryMd,
      "USER.md": userMd,
      "AGENTS.md": agentsMd,
    };

    const systemPromptPrefix = formatMemoryPrefix(files, instructionFiles);
    const contentHash = createHash("sha256")
      .update(systemPromptPrefix, "utf8")
      .digest("hex");

    return Object.freeze({
      workspaceDir: workspace,
      files: Object.freeze(files),
      instructionFiles: Object.freeze(instructionFiles),
      systemPromptPrefix,
      contentHash,
      loadedAt: Date.now(),
    });
  }

  /** Instance delegate for {@link MemoryManager.loadFrozenSnapshot}. */
  async loadFrozenSnapshot(workspace: string): Promise<FrozenMemorySnapshot> {
    return MemoryManager.loadFrozenSnapshot(workspace);
  }

  /**
   * Returns the cached frozen snapshot for `sessionId`, loading it from `workspace`
   * on first access and keeping it immutable for the remainder of the session.
   */
  async getOrLoadSessionSnapshot(
    sessionId: SessionId,
    workspace: string,
  ): Promise<FrozenMemorySnapshot> {
    const existing = this.sessionSnapshots.get(sessionId);
    if (existing) {
      // Refresh LRU order
      this.sessionSnapshots.delete(sessionId);
      this.sessionSnapshots.set(sessionId, existing);
      return existing;
    }
    const loaded = await MemoryManager.loadFrozenSnapshot(workspace);
    this.sessionSnapshots.set(sessionId, loaded);
    while (this.sessionSnapshots.size > this.maxSessions) {
      const oldest = this.sessionSnapshots.keys().next().value;
      if (oldest === undefined) break;
      this.sessionSnapshots.delete(oldest);
    }
    return loaded;
  }

  /** Returns the cached snapshot for `sessionId`, if already loaded. */
  getSessionSnapshot(sessionId: SessionId): FrozenMemorySnapshot | undefined {
    return this.sessionSnapshots.get(sessionId);
  }

  /** Clears the cached snapshot when a session is reset or handed off. */
  clearSession(sessionId: SessionId): void {
    this.sessionSnapshots.delete(sessionId);
  }
}

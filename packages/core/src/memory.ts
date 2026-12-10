import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionId } from "./types";

/** Workspace memory files loaded into the frozen session prefix. */
export const MEMORY_FILENAMES = ["MEMORY.md", "USER.md", "AGENTS.md"] as const;

export type MemoryFilename = (typeof MEMORY_FILENAMES)[number];

/** Immutable snapshot of workspace memory files captured at session start. */
export interface FrozenMemorySnapshot {
  readonly workspaceDir: string;
  readonly files: Readonly<Record<MemoryFilename, string | null>>;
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

function readMemoryFile(workspaceDir: string, filename: MemoryFilename): string | null {
  const filePath = join(workspaceDir, filename);
  if (!existsSync(filePath)) {
    return null;
  }
  const raw = readFileSync(filePath, "utf8");
  return redactSecrets(raw);
}

function formatMemoryPrefix(files: Record<MemoryFilename, string | null>): string {
  const sections: string[] = [];
  for (const filename of MEMORY_FILENAMES) {
    const content = files[filename];
    if (content !== null && content.trim().length > 0) {
      sections.push(`## ${filename}\n${content.trimEnd()}`);
    }
  }
  if (sections.length === 0) {
    return "";
  }
  return `<memory_snapshot>\n${sections.join("\n\n")}\n</memory_snapshot>`;
}

/**
 * Manages frozen `MEMORY.md`, `USER.md`, and `AGENTS.md` snapshots per session
 * so system prompt prefixes remain byte-for-byte stable for KV-cache reuse.
 */
export class MemoryManager {
  private readonly sessionSnapshots = new Map<SessionId, FrozenMemorySnapshot>();

  /**
   * Loads and freezes `MEMORY.md`, `USER.md`, and `AGENTS.md` from `workspace`.
   * Missing files are recorded as `null`; accidental secrets are redacted.
   */
  static loadFrozenSnapshot(workspace: string): FrozenMemorySnapshot {
    const files: Record<MemoryFilename, string | null> = {
      "MEMORY.md": readMemoryFile(workspace, "MEMORY.md"),
      "USER.md": readMemoryFile(workspace, "USER.md"),
      "AGENTS.md": readMemoryFile(workspace, "AGENTS.md"),
    };

    const systemPromptPrefix = formatMemoryPrefix(files);
    const contentHash = createHash("sha256")
      .update(systemPromptPrefix, "utf8")
      .digest("hex");

    return Object.freeze({
      workspaceDir: workspace,
      files: Object.freeze(files),
      systemPromptPrefix,
      contentHash,
      loadedAt: Date.now(),
    });
  }

  /** Instance delegate for {@link MemoryManager.loadFrozenSnapshot}. */
  loadFrozenSnapshot(workspace: string): FrozenMemorySnapshot {
    return MemoryManager.loadFrozenSnapshot(workspace);
  }

  /**
   * Returns the cached frozen snapshot for `sessionId`, loading it from `workspace`
   * on first access and keeping it immutable for the remainder of the session.
   */
  getOrLoadSessionSnapshot(
    sessionId: SessionId,
    workspace: string,
  ): FrozenMemorySnapshot {
    const existing = this.sessionSnapshots.get(sessionId);
    if (existing) {
      return existing;
    }
    const loaded = MemoryManager.loadFrozenSnapshot(workspace);
    this.sessionSnapshots.set(sessionId, loaded);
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

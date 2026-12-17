import { existsSync, realpathSync } from "node:fs";
import { mkdir, open, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { resolveSafeRealPath } from "@harness/sandbox";

export const DEFAULT_MAX_INLINE_BYTES = 16_384;
export const DEFAULT_PREVIEW_BYTES = 1_024;

/** Configuration for {@link ResultOffloader}. */
export interface ResultOffloaderOptions {
  /** Directory where offloaded tool results are written. Defaults to `~/.harness/tool-results`. */
  offloadDir?: string;
  /** Serialized UTF-8 byte threshold above which results are offloaded. Defaults to `16_384`. */
  maxInlineBytes?: number;
  /** Preview length in bytes included in the offloaded handle. Defaults to `1_024`. */
  previewBytes?: number;
}

/** Compact handle returned when a tool output exceeds `maxInlineBytes`. */
export interface OffloadedResultHandle {
  offloaded: true;
  toolCallId: string;
  filePath: string;
  totalBytes: number;
  totalLines: number;
  preview: string;
  instructions: string;
}

/** Byte-range slice returned by {@link ResultOffloader.readSlice} and `read_tool_result`. */
export interface ToolResultSlice {
  toolCallId: string;
  filePath: string;
  offset: number;
  limit: number;
  bytesRead: number;
  totalBytes: number;
  hasMore: boolean;
  nextOffset: number;
  content: string;
}

/** Options for {@link ResultOffloader.readSlice}. */
export interface ReadToolResultSliceOptions {
  toolCallId?: string;
  filePath?: string;
  offset?: number;
  limit?: number;
  /** Optional session ID scoping offloaded result reads. */
  sessionId?: string;
}

/** Type guard for {@link OffloadedResultHandle}. */
export function isOffloadedResultHandle(
  value: unknown,
): value is OffloadedResultHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>).offloaded === true &&
    typeof (value as Record<string, unknown>).filePath === "string" &&
    typeof (value as Record<string, unknown>).toolCallId === "string"
  );
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "");
  return cleaned.length > 0 ? cleaned : "default";
}

function sanitizeToolCallId(toolCallId: string): string {
  const cleaned = toolCallId
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "");
  return cleaned.length > 0 ? cleaned : "tool_result";
}

function isInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Trim trailing incomplete UTF-8 multi-byte sequence when slicing mid-file so
 * sequential `read_tool_result` reads reconstruct valid UTF-8 text cleanly.
 */
function utf8SafeByteLength(buf: Buffer, hasMoreAfterSlice: boolean): number {
  if (!hasMoreAfterSlice || buf.length === 0) {
    return buf.length;
  }

  let end = buf.length;
  // Walk back at most 3 continuation bytes (10xxxxxx) to inspect the leading byte.
  let idx = end - 1;
  let continuations = 0;
  while (idx >= 0 && continuations < 3 && (buf[idx]! & 0b1100_0000) === 0b1000_0000) {
    idx -= 1;
    continuations += 1;
  }

  if (idx < 0) {
    return buf.length;
  }

  const lead = buf[idx]!;
  let expectedLen = 1;
  if ((lead & 0b1110_0000) === 0b1100_0000) {
    expectedLen = 2;
  } else if ((lead & 0b1111_0000) === 0b1110_0000) {
    expectedLen = 3;
  } else if ((lead & 0b1111_1000) === 0b1111_0000) {
    expectedLen = 4;
  }

  const actualLen = end - idx;
  if (actualLen < expectedLen && idx > 0) {
    end = idx;
  }
  return end;
}

function serializeOutput(output: unknown): string {
  if (typeof output === "string") {
    return output;
  }
  try {
    return JSON.stringify(output, null, 2) ?? String(output);
  } catch {
    return String(output);
  }
}

function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
    }
  }
  return lines;
}

/**
 * Offloads oversized tool outputs to disk and serves bounded byte-range slices
 * via `read_tool_result` to protect the LLM context window.
 */
export class ResultOffloader {
  readonly offloadDir: string;
  readonly maxInlineBytes: number;
  readonly previewBytes: number;

  constructor(options?: ResultOffloaderOptions) {
    this.offloadDir = resolve(
      options?.offloadDir ?? join(homedir(), ".harness", "tool-results"),
    );
    this.maxInlineBytes = Math.max(
      1,
      Math.floor(options?.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES),
    );
    this.previewBytes = Math.max(
      1,
      Math.floor(options?.previewBytes ?? DEFAULT_PREVIEW_BYTES),
    );
  }

  /**
   * Return `output` inline if its serialized UTF-8 byte size is within `maxInlineBytes`;
   * otherwise persist it to `<offloadDir>/<sessionId>/<toolCallId>.txt` (when `sessionId`
   * is provided) or `<offloadDir>/<toolCallId>.txt`, returning an {@link OffloadedResultHandle}.
   */
  async maybeOffload<T>(
    toolCallId: string,
    output: T,
    sessionIdOrOpts?: string | { sessionId?: string },
  ): Promise<T | OffloadedResultHandle> {
    const serialized = serializeOutput(output);
    const buf = Buffer.from(serialized, "utf8");

    if (buf.byteLength <= this.maxInlineBytes) {
      return output;
    }

    const rawSessionId =
      typeof sessionIdOrOpts === "string"
        ? sessionIdOrOpts
        : sessionIdOrOpts?.sessionId;
    const safeSessionId =
      rawSessionId && rawSessionId.trim().length > 0
        ? sanitizeSegment(rawSessionId.trim())
        : undefined;
    const targetDir = safeSessionId
      ? join(this.offloadDir, safeSessionId)
      : this.offloadDir;

    const safeId = sanitizeToolCallId(toolCallId);
    const filePath = join(targetDir, `${safeId}.txt`);
    await mkdir(targetDir, { recursive: true });
    await writeFile(filePath, buf);

    const realOffloadDir = resolveSafeRealPath(this.offloadDir);
    const realFilePath = resolveSafeRealPath(filePath);
    if (!isInsideDir(realOffloadDir, realFilePath)) {
      throw new Error(`Refusing to offload outside offloadDir "${this.offloadDir}"`);
    }

    const previewSliceLen = Math.min(buf.byteLength, this.previewBytes);
    const previewSafeLen = utf8SafeByteLength(
      buf.subarray(0, previewSliceLen),
      previewSliceLen < buf.byteLength,
    );
    const preview = buf.subarray(0, previewSafeLen).toString("utf8");
    const totalLines = countLines(serialized);

    return {
      offloaded: true,
      toolCallId: safeId,
      filePath,
      totalBytes: buf.byteLength,
      totalLines,
      preview,
      instructions:
        `Output exceeded ${this.maxInlineBytes} bytes (${buf.byteLength} bytes, ${totalLines} lines) ` +
        `and was offloaded to "${filePath}". Call read_tool_result with ` +
        `{ toolCallId: "${safeId}", offset: 0, limit: ${this.maxInlineBytes} } to inspect byte slices.`,
    };
  }

  /**
   * Read an `[offset, offset + limit)` byte slice from a previously offloaded result file.
   * Rejects any path outside `offloadDir` (fail-closed).
   */
  async readSlice(options: ReadToolResultSliceOptions): Promise<ToolResultSlice> {
    const targetPath = this.resolveTargetPath(options);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = Math.max(1, Math.floor(options.limit ?? this.maxInlineBytes));

    const fileStat = await stat(targetPath);
    const totalBytes = fileStat.size;

    if (offset >= totalBytes) {
      return {
        toolCallId: this.deriveToolCallId(options.toolCallId, targetPath),
        filePath: targetPath,
        offset,
        limit,
        bytesRead: 0,
        totalBytes,
        hasMore: false,
        nextOffset: totalBytes,
        content: "",
      };
    }

    const toRead = Math.min(limit, totalBytes - offset);
    const buffer = Buffer.allocUnsafe(toRead);

    const handle = await open(targetPath, "r");
    let bytesRead = 0;
    try {
      while (bytesRead < toRead) {
        const { bytesRead: chunkRead } = await handle.read(
          buffer,
          bytesRead,
          toRead - bytesRead,
          offset + bytesRead,
        );
        if (chunkRead === 0) {
          break;
        }
        bytesRead += chunkRead;
      }
    } finally {
      await handle.close();
    }

    const rawSlice = buffer.subarray(0, bytesRead);
    const hasMoreAfterRaw = offset + bytesRead < totalBytes;
    const safeLen = utf8SafeByteLength(rawSlice, hasMoreAfterRaw);
    const content = rawSlice.subarray(0, safeLen).toString("utf8");
    const nextOffset = offset + safeLen;

    return {
      toolCallId: this.deriveToolCallId(options.toolCallId, targetPath),
      filePath: targetPath,
      offset,
      limit,
      bytesRead: safeLen,
      totalBytes,
      hasMore: nextOffset < totalBytes,
      nextOffset,
      content,
    };
  }

  private resolveTargetPath(options: ReadToolResultSliceOptions): string {
    const realOffloadDir = resolveSafeRealPath(this.offloadDir);
    const safeSessionId =
      options.sessionId && options.sessionId.trim().length > 0
        ? sanitizeSegment(options.sessionId.trim())
        : undefined;

    const assertWithinAllowedScope = (candidate: string, label: string): string => {
      const realCandidate = (() => {
        try {
          return realpathSync(candidate);
        } catch {
          return resolveSafeRealPath(candidate);
        }
      })();
      if (!isInsideDir(realOffloadDir, realCandidate)) {
        throw new Error(
          `Access denied: "${label}" resolves outside offloadDir "${this.offloadDir}"`,
        );
      }
      if (safeSessionId) {
        const rel = relative(realOffloadDir, realCandidate);
        const parts = rel.split(/[\\/]/).filter(Boolean);
        // Either inside `<realOffloadDir>/<safeSessionId>/...` or legacy flat `<realOffloadDir>/<file>.txt`
        if (parts.length > 1 && parts[0] !== safeSessionId) {
          throw new Error(
            `Access denied: offloaded result belongs to another session`,
          );
        }
      }
      return realCandidate;
    };

    if (options.toolCallId) {
      const safeId = sanitizeToolCallId(options.toolCallId);
      if (safeSessionId) {
        const sessionCandidate = resolve(
          this.offloadDir,
          safeSessionId,
          `${safeId}.txt`,
        );
        if (existsSync(sessionCandidate)) {
          return assertWithinAllowedScope(sessionCandidate, options.toolCallId);
        }
      }
      const flatCandidate = resolve(this.offloadDir, `${safeId}.txt`);
      return assertWithinAllowedScope(flatCandidate, options.toolCallId);
    }

    if (options.filePath) {
      const candidate = resolve(this.offloadDir, options.filePath);
      return assertWithinAllowedScope(candidate, options.filePath);
    }

    throw new Error("Either toolCallId or filePath must be provided");
  }

  private deriveToolCallId(
    explicitId: string | undefined,
    targetPath: string,
  ): string {
    if (explicitId) {
      return sanitizeToolCallId(explicitId);
    }
    return basename(targetPath).replace(/\.txt$/, "");
  }
}

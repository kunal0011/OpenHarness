import { mkdirSync } from "node:fs";
import { appendFile, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_HEAD_BYTES,
  DEFAULT_TAIL_BYTES,
  formatHeadTailOutput,
  sliceUtf8Head,
  sliceUtf8Tail,
} from "../stream-utils";

const DEFAULT_RING_BYTES = 64 * 1024;
const DEFAULT_MAX_SPILL_BYTES = 500 * 1024 * 1024; // 500 MB
const DEFAULT_MAX_PENDING_WRITE_BYTES = 16 * 1024 * 1024; // 16 MB backpressure cap

function trimLeadingUtf8Continuations(buf: Buffer): {
  trimmed: Buffer;
  skippedBytes: number;
} {
  let start = 0;
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return {
    trimmed: start > 0 ? buf.subarray(start) : buf,
    skippedBytes: start,
  };
}

function trimTrailingIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.byteLength === 0) {
    return buf;
  }
  // Scan back at most 4 bytes to find the start of the trailing codepoint
  let leadIdx = buf.byteLength - 1;
  const minIdx = Math.max(0, buf.byteLength - 4);
  while (leadIdx > minIdx && (buf[leadIdx]! & 0xc0) === 0x80) {
    leadIdx -= 1;
  }
  const lead = buf[leadIdx]!;
  // If we hit a continuation byte beyond 4 bytes, it's stray invalid UTF-8
  if ((lead & 0xc0) === 0x80) {
    return buf;
  }
  let expectedLen = 1;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;

  if (leadIdx + expectedLen > buf.byteLength) {
    return buf.subarray(0, leadIdx);
  }
  return buf;
}

function decodeUtf8BoundedRange(
  rawSlice: Buffer,
  startOffset: number,
  hasMoreAfterSlice: boolean,
): { content: string; nextOffset: number } {
  if (rawSlice.byteLength === 0) {
    return { content: "", nextOffset: startOffset };
  }
  const { trimmed, skippedBytes } =
    startOffset > 0
      ? trimLeadingUtf8Continuations(rawSlice)
      : { trimmed: rawSlice, skippedBytes: 0 };

  if (!hasMoreAfterSlice) {
    return {
      content: trimmed.toString("utf8"),
      nextOffset: startOffset + rawSlice.byteLength,
    };
  }

  const safeSlice = trimTrailingIncompleteUtf8(trimmed);
  const content = safeSlice.toString("utf8");
  return {
    content,
    nextOffset: startOffset + skippedBytes + safeSlice.byteLength,
  };
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  return cleaned.length > 0 ? cleaned : "default";
}

export interface OutputStoreOptions {
  sessionId: string;
  taskId: string;
  workspaceDir: string;
  /** Optional explicit base directory (defaults to `<workspaceDir>/.harness/tasks`). */
  baseDir?: string;
  /** In-memory UTF-8-safe ring buffer capacity in bytes. Defaults to 64 KB. */
  ringBytes?: number;
  /** Head preservation budget for inline truncation. Defaults to 4 KB. */
  headBytes?: number;
  /** Tail preservation budget for inline truncation. Defaults to 16 KB. */
  tailBytes?: number;
  /** Hard maximum disk spill cap in bytes. Defaults to 500 MB. */
  maxSpillBytes?: number;
}

export interface OutputReadRangeResult {
  content: string;
  nextOffset: number;
  totalBytes: number;
  hasMore: boolean;
}

/**
 * Disk-backed command output store streaming chunks incrementally to
 * `.harness/tasks/<sessionId>/<taskId>.log` while maintaining a 64 KB
 * UTF-8-safe in-memory ring buffer and head (4 KB) + tail (16 KB) inline formatting.
 */
export class OutputStore {
  readonly outputPath: string;
  private readonly ringBytes: number;
  private readonly headBytes: number;
  private readonly tailBytes: number;
  private readonly maxSpillBytes: number;
  private readonly maxPendingWriteBytes: number;

  private headChunks: Buffer[] = [];
  private headStored = 0;
  private ringBuffer = Buffer.alloc(0);
  private totalBytes = 0;
  private spilledBytes = 0;
  private dirEnsured = false;
  private pendingWriteChunks: Buffer[] = [];
  private pendingWriteBytes = 0;
  private activeWriteLoop: Promise<void> | null = null;

  constructor(options: OutputStoreOptions) {
    const baseDir =
      options.baseDir ?? join(options.workspaceDir, ".harness", "tasks");
    this.outputPath = join(
      baseDir,
      sanitizeSegment(options.sessionId),
      `${sanitizeSegment(options.taskId)}.log`,
    );
    this.ringBytes = Math.max(1024, options.ringBytes ?? DEFAULT_RING_BYTES);
    this.headBytes = Math.max(256, options.headBytes ?? DEFAULT_HEAD_BYTES);
    this.tailBytes = Math.max(256, options.tailBytes ?? DEFAULT_TAIL_BYTES);
    this.maxSpillBytes = Math.max(
      this.ringBytes,
      options.maxSpillBytes ?? DEFAULT_MAX_SPILL_BYTES,
    );
    this.maxPendingWriteBytes = DEFAULT_MAX_PENDING_WRITE_BYTES;
  }

  /** Total bytes received by this store. */
  get bytesWritten(): number {
    return this.totalBytes;
  }

  /** Appends a stdout/stderr chunk to the ring buffer, head buffer, and disk spill log. */
  append(chunk: Uint8Array | string): void {
    const buf =
      typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (buf.byteLength === 0) {
      return;
    }

    this.totalBytes += buf.byteLength;

    if (this.headStored < this.headBytes) {
      const take = Math.min(this.headBytes - this.headStored, buf.byteLength);
      this.headChunks.push(Buffer.from(buf.subarray(0, take)));
      this.headStored += take;
    }

    if (buf.byteLength >= this.ringBytes) {
      this.ringBuffer = Buffer.from(
        buf.subarray(buf.byteLength - this.ringBytes),
      );
    } else {
      const combined = Buffer.concat([this.ringBuffer, buf]);
      this.ringBuffer =
        combined.byteLength > this.ringBytes
          ? combined.subarray(combined.byteLength - this.ringBytes)
          : combined;
    }

    if (
      this.spilledBytes < this.maxSpillBytes &&
      this.pendingWriteBytes < this.maxPendingWriteBytes
    ) {
      const remaining = Math.min(
        this.maxSpillBytes - this.spilledBytes,
        this.maxPendingWriteBytes - this.pendingWriteBytes,
      );
      const toWrite =
        buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
      if (toWrite.byteLength > 0) {
        this.spilledBytes += toWrite.byteLength;
        this.pendingWriteChunks.push(Buffer.from(toWrite));
        this.pendingWriteBytes += toWrite.byteLength;
        this.scheduleWriteLoop();
      }
    }
  }

  private scheduleWriteLoop(): void {
    if (this.activeWriteLoop !== null) {
      return;
    }
    this.activeWriteLoop = (async () => {
      try {
        while (this.pendingWriteChunks.length > 0) {
          const chunks = this.pendingWriteChunks.splice(0);
          const batch = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
          this.pendingWriteBytes = Math.max(
            0,
            this.pendingWriteBytes - batch.byteLength,
          );
          if (!this.dirEnsured) {
            await mkdir(dirname(this.outputPath), { recursive: true });
            this.dirEnsured = true;
          }
          await appendFile(this.outputPath, batch);
        }
      } catch {
        this.pendingWriteChunks.length = 0;
        this.pendingWriteBytes = 0;
        // Non-fatal disk spill error; in-memory ring remains intact
      } finally {
        this.activeWriteLoop = null;
        if (this.pendingWriteChunks.length > 0) {
          this.scheduleWriteLoop();
        }
      }
    })();
  }

  /** Ensures the spill log directory exists and flushes all pending disk writes. */
  async flush(): Promise<void> {
    if (!this.dirEnsured && this.totalBytes === 0) {
      try {
        mkdirSync(dirname(this.outputPath), { recursive: true });
        this.dirEnsured = true;
      } catch {
        // Ignore directory creation failure on read-only path
      }
    }
    while (this.activeWriteLoop !== null) {
      await this.activeWriteLoop;
    }
  }

  /** Returns up to `maxBytes` from the trailing in-memory ring buffer safely decoded as UTF-8. */
  getTail(maxBytes = this.tailBytes): string {
    return sliceUtf8Tail(this.ringBuffer, maxBytes);
  }

  /**
   * Returns full output when within `headBytes + tailBytes`, or formatted
   * **head (4 KB) + tail (16 KB)** summary pointing to `outputPath`.
   */
  getInlineSummary(options?: { headBytes?: number; tailBytes?: number }): string {
    const headLimit = options?.headBytes ?? this.headBytes;
    const tailLimit = options?.tailBytes ?? this.tailBytes;
    if (
      this.totalBytes <= headLimit + tailLimit &&
      this.totalBytes <= this.ringBytes
    ) {
      return this.ringBuffer.toString("utf8");
    }
    return formatHeadTailOutput({
      head: Buffer.concat(this.headChunks),
      tail: this.ringBuffer,
      totalBytes: this.totalBytes,
      headBytes: headLimit,
      tailBytes: tailLimit,
      outputPath: this.outputPath,
    });
  }

  /**
   * Reads a byte range from the disk-backed spill log starting at `sinceOffset`
   * (falling back to the in-memory ring buffer if no file was spilled yet).
   */
  async readRange(
    sinceOffset = 0,
    maxBytes = 32 * 1024,
  ): Promise<OutputReadRangeResult> {
    await this.flush();

    const safeOffset = Math.max(0, Math.floor(sinceOffset));
    const safeLimit = Math.max(1, Math.floor(maxBytes));

    if (this.totalBytes === 0 || safeOffset >= this.totalBytes) {
      return {
        content: "",
        nextOffset: this.totalBytes,
        totalBytes: this.totalBytes,
        hasMore: false,
      };
    }

    try {
      const handle = await open(this.outputPath, "r");
      try {
        const toRead = Math.min(safeLimit, this.spilledBytes - safeOffset);
        if (toRead <= 0) {
          return {
            content: "",
            nextOffset: safeOffset,
            totalBytes: this.totalBytes,
            hasMore: false,
          };
        }
        const buffer = Buffer.alloc(toRead);
        const { bytesRead } = await handle.read(buffer, 0, toRead, safeOffset);
        const slice = buffer.subarray(0, bytesRead);
        const hasMoreAfterRaw = safeOffset + bytesRead < this.spilledBytes;
        const { content, nextOffset } = decodeUtf8BoundedRange(
          slice,
          safeOffset,
          hasMoreAfterRaw,
        );
        return {
          content,
          nextOffset,
          totalBytes: this.totalBytes,
          hasMore: nextOffset < this.spilledBytes,
        };
      } finally {
        await handle.close();
      }
    } catch {
      // Fallback to in-memory ring slice if disk file does not exist
      const ringStartOffset = Math.max(
        0,
        this.totalBytes - this.ringBuffer.byteLength,
      );
      const localStart = Math.max(0, safeOffset - ringStartOffset);
      const slice = this.ringBuffer.subarray(
        localStart,
        localStart + safeLimit,
      );
      const rawStart = ringStartOffset + localStart;
      const hasMoreAfterRaw = rawStart + slice.byteLength < this.totalBytes;
      const { content, nextOffset } = decodeUtf8BoundedRange(
        slice,
        rawStart,
        hasMoreAfterRaw,
      );
      return {
        content,
        nextOffset,
        totalBytes: this.totalBytes,
        hasMore: nextOffset < this.totalBytes,
      };
    }
  }
}

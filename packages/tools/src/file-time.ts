import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

/** Reason why {@link FileTime.assertAndLock} rejected a file mutation. */
export type StaleFileReason =
  | "unread"
  | "missing"
  | "mtime_changed"
  | "hash_changed";

/** Metadata snapshot recorded when a file is read. */
export interface FileReadRecord {
  filePath: string;
  mtime: number;
  datePrecision: boolean;
  hash: string;
  recordedAt: number;
}

/** Options for configuring a {@link FileTime} instance. */
export interface FileTimeOptions {
  hashFn?: (content: Uint8Array) => string | Promise<string>;
}

/** Options for {@link FileTime.assertAndLock}. */
export interface AssertAndLockOptions {
  /** Allow creating/writing a file that has not been previously read. Defaults to `false`. */
  allowUnread?: boolean;
}

/** Error thrown when a file was not read or changed externally since its last recorded read. */
export class StaleFileError extends Error {
  readonly filePath: string;
  readonly reason: StaleFileReason;
  readonly expectedMtime?: number;
  readonly actualMtime?: number;
  readonly expectedHash?: string;
  readonly actualHash?: string;

  constructor(options: {
    filePath: string;
    reason: StaleFileReason;
    message: string;
    expectedMtime?: number;
    actualMtime?: number;
    expectedHash?: string;
    actualHash?: string;
  }) {
    super(options.message);
    this.name = "StaleFileError";
    this.filePath = options.filePath;
    this.reason = options.reason;
    this.expectedMtime = options.expectedMtime;
    this.actualMtime = options.actualMtime;
    this.expectedHash = options.expectedHash;
    this.actualHash = options.actualHash;
  }
}

/** Compute SHA-256 hex digest for file contents. */
export function computeFileHash(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Enforces read-before-write staleness checks (`mtime` + content hash) and
 * per-file FIFO mutex serialization for mutations.
 */
export class FileTime {
  private static readonly defaultInstance = new FileTime();

  private readonly reads = new Map<string, FileReadRecord>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly hashFn: (content: Uint8Array) => string | Promise<string>;

  constructor(options?: FileTimeOptions) {
    this.hashFn = options?.hashFn ?? computeFileHash;
  }

  /** Compute SHA-256 hex digest for file contents. */
  static hash(content: string | Uint8Array): string {
    return computeFileHash(content);
  }

  /** Record a file read on the shared default {@link FileTime} instance. */
  static recordRead(filePath: string, mtime: number | Date, hash: string): void {
    FileTime.defaultInstance.recordRead(filePath, mtime, hash);
  }

  /** Assert freshness and run `fn` under a per-file lock on the shared default instance. */
  static assertAndLock<T>(
    filePath: string,
    fn: (record: FileReadRecord | undefined) => Promise<T> | T,
    options?: AssertAndLockOptions,
  ): Promise<T> {
    return FileTime.defaultInstance.assertAndLock(filePath, fn, options);
  }

  /** Read a recorded snapshot from the shared default instance. */
  static getRead(filePath: string): FileReadRecord | undefined {
    return FileTime.defaultInstance.getRead(filePath);
  }

  /** Clear recorded reads on the shared default instance. */
  static clear(filePath?: string): void {
    FileTime.defaultInstance.clear(filePath);
  }

  /**
   * Record the observed `mtime` (ms or `Date`) and content hash of `filePath`
   * after a read operation.
   */
  recordRead(filePath: string, mtime: number | Date, hash: string): void {
    const resolved = resolve(filePath);
    const datePrecision = mtime instanceof Date;
    const mtimeMs = datePrecision ? mtime.getTime() : mtime;

    this.reads.set(resolved, {
      filePath: resolved,
      mtime: mtimeMs,
      datePrecision,
      hash,
      recordedAt: Date.now(),
    });
  }

  /**
   * Convenience helper to stat, hash, and record a file directly from disk.
   */
  async recordReadFromDisk(filePath: string): Promise<FileReadRecord> {
    const resolved = resolve(filePath);
    const [fileStat, content] = await Promise.all([
      stat(resolved),
      readFile(resolved),
    ]);
    const hash = await this.hashFn(content);
    this.recordRead(resolved, fileStat.mtimeMs, hash);
    return this.reads.get(resolved)!;
  }

  /** Return the last recorded read snapshot for `filePath`, if any. */
  getRead(filePath: string): FileReadRecord | undefined {
    return this.reads.get(resolve(filePath));
  }

  /** Clear a specific file's read record, or all records if `filePath` is omitted. */
  clear(filePath?: string): void {
    if (filePath === undefined) {
      this.reads.clear();
      return;
    }
    this.reads.delete(resolve(filePath));
  }

  /**
   * Acquire an exclusive per-file lock on `filePath`, verify that the file's
   * `mtime` and content hash on disk still match the last recorded read, and run `fn`.
   * On success, refreshes the recorded state from disk if the file exists.
   */
  async assertAndLock<T>(
    filePath: string,
    fn: (record: FileReadRecord | undefined) => Promise<T> | T,
    options?: AssertAndLockOptions,
  ): Promise<T> {
    const resolved = resolve(filePath);

    return await this.withLock(resolved, async () => {
      const recorded = this.reads.get(resolved);
      if (!recorded && !options?.allowUnread) {
        throw new StaleFileError({
          filePath: resolved,
          reason: "unread",
          message: `Cannot mutate "${resolved}" before reading it`,
        });
      }

      if (recorded) {
        let currentStat;
        try {
          currentStat = await stat(resolved);
        } catch (err) {
          if (isEnoent(err)) {
            throw new StaleFileError({
              filePath: resolved,
              reason: "missing",
              message: `File "${resolved}" was removed externally since last read`,
              expectedMtime: recorded.mtime,
              expectedHash: recorded.hash,
            });
          }
          throw err;
        }

        const actualMtime = recorded.datePrecision
          ? Math.trunc(currentStat.mtimeMs)
          : currentStat.mtimeMs;
        if (actualMtime !== recorded.mtime) {
          throw new StaleFileError({
            filePath: resolved,
            reason: "mtime_changed",
            message: `File "${resolved}" mtime changed externally (expected ${recorded.mtime}, got ${actualMtime})`,
            expectedMtime: recorded.mtime,
            actualMtime,
            expectedHash: recorded.hash,
          });
        }

        const content = await readFile(resolved);
        const actualHash = await this.hashFn(content);
        if (actualHash !== recorded.hash) {
          throw new StaleFileError({
            filePath: resolved,
            reason: "hash_changed",
            message: `File "${resolved}" content hash changed externally`,
            expectedMtime: recorded.mtime,
            actualMtime,
            expectedHash: recorded.hash,
            actualHash,
          });
        }
      }

      const result = await fn(recorded);
      await this.refreshAfterMutation(resolved);
      return result;
    });
  }

  private async refreshAfterMutation(resolvedPath: string): Promise<void> {
    try {
      const [currentStat, content] = await Promise.all([
        stat(resolvedPath),
        readFile(resolvedPath),
      ]);
      const hash = await this.hashFn(content);
      this.recordRead(resolvedPath, currentStat.mtimeMs, hash);
    } catch (err) {
      if (isEnoent(err)) {
        this.reads.delete(resolvedPath);
        return;
      }
      throw err;
    }
  }

  private async withLock<T>(
    resolvedPath: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.locks.get(resolvedPath) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });

    const tail = previous.then(
      () => gate,
      () => gate,
    );
    this.locks.set(resolvedPath, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(resolvedPath) === tail) {
        this.locks.delete(resolvedPath);
      }
    }
  }
}

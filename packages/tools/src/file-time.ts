import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** Reason why {@link FileTime.assertAndLock} rejected a file mutation. */
export type StaleFileReason =
  | "unread"
  | "missing"
  | "mtime_changed"
  | "hash_changed";

/** Metadata snapshot recorded when a file is read. */
export interface FileReadRecord {
  filePath: string;
  sessionId?: string;
  mtime: number;
  datePrecision: boolean;
  hash: string;
  recordedAt: number;
}

const DEFAULT_MAX_READ_RECORDS = 5_000;

/** Options for configuring a {@link FileTime} instance. */
export interface FileTimeOptions {
  hashFn?: (content: Uint8Array) => string | Promise<string>;
  /** Maximum cached read records retained in LRU order. Defaults to `5_000`. */
  maxReadRecords?: number;
}

/** Options for {@link FileTime.assertAndLock}. */
export interface AssertAndLockOptions {
  /** Allow creating/writing a file that has not been previously read. Defaults to `false`. */
  allowUnread?: boolean;
  /** Session namespace isolating read records across concurrent sessions. */
  sessionId?: string;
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

const DEFAULT_SESSION_NAMESPACE = "__default__";

function canonicalizePath(filePath: string): string {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    try {
      const parentReal = realpathSync(dirname(abs));
      return join(parentReal, basename(abs));
    } catch {
      return abs;
    }
  }
}

function makeReadKey(sessionId: string | undefined, canonicalPath: string): string {
  const ns = sessionId && sessionId.length > 0 ? sessionId : DEFAULT_SESSION_NAMESPACE;
  return `${ns}::${canonicalPath}`;
}

/**
 * Enforces per-session read-before-write staleness checks (`mtime` + content hash)
 * and per-file FIFO mutex serialization for mutations.
 */
export class FileTime {
  private static readonly defaultInstance = new FileTime();

  /** Session-namespaced read records keyed by `${sessionId}::${realpath}`. */
  private readonly reads = new Map<string, FileReadRecord>();
  /** Physical per-file mutexes keyed by canonical path. */
  private readonly locks = new Map<string, Promise<void>>();
  private readonly hashFn: (content: Uint8Array) => string | Promise<string>;
  private readonly maxReadRecords: number;

  constructor(options?: FileTimeOptions) {
    this.hashFn = options?.hashFn ?? computeFileHash;
    this.maxReadRecords = Math.max(
      1,
      Math.floor(options?.maxReadRecords ?? DEFAULT_MAX_READ_RECORDS),
    );
  }

  /** Compute SHA-256 hex digest for file contents. */
  static hash(content: string | Uint8Array): string {
    return computeFileHash(content);
  }

  /** Record a file read on the shared default {@link FileTime} instance. */
  static recordRead(
    filePath: string,
    mtime: number | Date,
    hash: string,
    sessionId?: string,
  ): void {
    FileTime.defaultInstance.recordRead(filePath, mtime, hash, sessionId);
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
  static getRead(
    filePath: string,
    sessionId?: string,
  ): FileReadRecord | undefined {
    return FileTime.defaultInstance.getRead(filePath, sessionId);
  }

  /** Clear recorded reads on the shared default instance. */
  static clear(filePath?: string, sessionId?: string): void {
    FileTime.defaultInstance.clear(filePath, sessionId);
  }

  /** Invalidate cached reads for specific paths in `sessionId` (or across all sessions if omitted). */
  static invalidatePaths(
    sessionId: string | undefined,
    paths: readonly string[],
  ): number {
    return FileTime.defaultInstance.invalidatePaths(sessionId, paths);
  }

  /** Invalidate all cached reads for `sessionId` on the shared default instance. */
  static invalidateSession(sessionId: string): number {
    return FileTime.defaultInstance.invalidateSession(sessionId);
  }

  /**
   * Record the observed `mtime` (ms or `Date`) and content hash of `filePath`
   * after a read operation, namespaced by optional `sessionId`.
   */
  recordRead(
    filePath: string,
    mtime: number | Date,
    hash: string,
    sessionId?: string,
  ): void {
    const resolved = canonicalizePath(filePath);
    const key = makeReadKey(sessionId, resolved);
    const datePrecision = mtime instanceof Date;
    const mtimeMs = datePrecision ? mtime.getTime() : mtime;

    this.reads.delete(key);
    this.reads.set(key, {
      filePath: resolved,
      ...(sessionId !== undefined ? { sessionId } : {}),
      mtime: mtimeMs,
      datePrecision,
      hash,
      recordedAt: Date.now(),
    });
    while (this.reads.size > this.maxReadRecords) {
      const oldestKey = this.reads.keys().next().value;
      if (oldestKey === undefined) break;
      this.reads.delete(oldestKey);
    }
  }

  /**
   * Convenience helper to stat, hash, and record a file directly from disk.
   */
  async recordReadFromDisk(
    filePath: string,
    sessionId?: string,
  ): Promise<FileReadRecord> {
    const resolved = canonicalizePath(filePath);
    const [fileStat, content] = await Promise.all([
      stat(resolved),
      readFile(resolved),
    ]);
    const hash = await this.hashFn(content);
    this.recordRead(resolved, fileStat.mtimeMs, hash, sessionId);
    return this.reads.get(makeReadKey(sessionId, resolved))!;
  }

  /** Return the last recorded read snapshot for `filePath` in `sessionId`, if any. */
  getRead(filePath: string, sessionId?: string): FileReadRecord | undefined {
    const resolved = canonicalizePath(filePath);
    return this.reads.get(makeReadKey(sessionId, resolved));
  }

  /** Clear a specific file's read record, or all records if `filePath` is omitted. */
  clear(filePath?: string, sessionId?: string): void {
    if (filePath === undefined) {
      if (sessionId !== undefined) {
        this.invalidateSession(sessionId);
      } else {
        this.reads.clear();
      }
      return;
    }
    const resolved = canonicalizePath(filePath);
    if (sessionId !== undefined) {
      this.reads.delete(makeReadKey(sessionId, resolved));
      return;
    }
    this.reads.delete(makeReadKey(undefined, resolved));
  }

  /**
   * Invalidate cached read records for `paths` in `sessionId` (or across all
   * sessions when `sessionId` is `undefined`, e.g., external editor save or rewind).
   */
  invalidatePaths(
    sessionId: string | undefined,
    paths: readonly string[],
  ): number {
    if (paths.length === 0) {
      return 0;
    }
    const canonicalSet = new Set(paths.map((p) => canonicalizePath(p)));
    let removed = 0;

    if (sessionId !== undefined && sessionId.length > 0) {
      for (const resolved of canonicalSet) {
        if (this.reads.delete(makeReadKey(sessionId, resolved))) {
          removed += 1;
        }
      }
      return removed;
    }

    for (const [key, record] of this.reads.entries()) {
      if (canonicalSet.has(record.filePath)) {
        this.reads.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** Invalidate all cached read records belonging to `sessionId`. */
  invalidateSession(sessionId: string): number {
    const prefix = `${sessionId}::`;
    let removed = 0;
    for (const key of this.reads.keys()) {
      if (key.startsWith(prefix)) {
        this.reads.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Acquire an exclusive per-file lock on `filePath`, verify that the file's
   * `mtime` and content hash on disk still match the last recorded read for
   * `options.sessionId`, and run `fn`. On success, refreshes the recorded state
   * from disk if the file exists.
   */
  async assertAndLock<T>(
    filePath: string,
    fn: (record: FileReadRecord | undefined) => Promise<T> | T,
    options?: AssertAndLockOptions,
  ): Promise<T> {
    const resolved = canonicalizePath(filePath);
    const sessionId = options?.sessionId;
    const readKey = makeReadKey(sessionId, resolved);

    return await this.withLock(resolved, async () => {
      const recorded = this.reads.get(readKey);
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
      await this.refreshAfterMutation(resolved, sessionId);
      return result;
    });
  }

  private async refreshAfterMutation(
    resolvedPath: string,
    sessionId?: string,
  ): Promise<void> {
    try {
      const [currentStat, content] = await Promise.all([
        stat(resolvedPath),
        readFile(resolvedPath),
      ]);
      const hash = await this.hashFn(content);
      this.recordRead(resolvedPath, currentStat.mtimeMs, hash, sessionId);
    } catch (err) {
      if (isEnoent(err)) {
        this.reads.delete(makeReadKey(sessionId, resolvedPath));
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

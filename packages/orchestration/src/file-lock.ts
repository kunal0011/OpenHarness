import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export interface FileLockRecord {
  filePath: string;
  ownerId: string;
  acquiredAt: number;
  expiresAt?: number;
}

export interface FileLockLease {
  acquired: true;
  ownerId: string;
  record: FileLockRecord;
  release: () => boolean;
}

/** Error thrown when a file write attempts to acquire a lock already held by another owner. */
export class FileLockConflictError extends Error {
  readonly filePath: string;
  readonly holderId: string;
  readonly requesterId: string;

  constructor(filePath: string, holderId: string, requesterId: string) {
    super(
      `File lock conflict on "${filePath}": held by "${holderId}", requested by "${requesterId}"`,
    );
    this.name = "FileLockConflictError";
    this.filePath = filePath;
    this.holderId = holderId;
    this.requesterId = requesterId;
  }
}

/**
 * Cooperative per-file lease manager preventing concurrent swarm workers from
 * colliding on the same file when sharing a workspace.
 */
export class FileLockManager {
  private readonly locks = new Map<string, FileLockRecord>();

  private normalize(filePath: string): string {
    return resolve(filePath);
  }

  private pruneExpired(key: string, now = Date.now()): void {
    const existing = this.locks.get(key);
    if (existing?.expiresAt !== undefined && existing.expiresAt <= now) {
      this.locks.delete(key);
    }
  }

  /** Attempts to acquire or renew an exclusive lock on `filePath` for `ownerId`. */
  acquire(
    filePath: string,
    ownerId: string,
    ttlMs?: number,
  ): { acquired: boolean; ownerId: string; record: FileLockRecord } {
    const normalizedOwner = ownerId.trim();
    if (!normalizedOwner) {
      throw new Error("FileLockManager.acquire requires a non-empty ownerId");
    }
    const key = this.normalize(filePath);
    const now = Date.now();
    this.pruneExpired(key, now);

    const existing = this.locks.get(key);
    if (existing && existing.ownerId !== normalizedOwner) {
      return { acquired: false, ownerId: existing.ownerId, record: existing };
    }

    const record: FileLockRecord = {
      filePath: key,
      ownerId: normalizedOwner,
      acquiredAt: now,
      ...(ttlMs !== undefined && ttlMs > 0 ? { expiresAt: now + ttlMs } : {}),
    };
    this.locks.set(key, record);
    return { acquired: true, ownerId: normalizedOwner, record };
  }

  /**
   * Acquires an exclusive write lock on `filePath` for `ownerId`, throwing
   * {@link FileLockConflictError} if another owner currently holds the lock.
   * Returns a lease whose `release()` releases the lock (unless `ownerId` already
   * held a pre-existing outer lock on `filePath`).
   */
  acquireForWrite(
    filePath: string,
    ownerId: string,
    ttlMs?: number,
  ): FileLockLease {
    const normalizedOwner = ownerId.trim();
    if (!normalizedOwner) {
      throw new Error("FileLockManager.acquireForWrite requires a non-empty ownerId");
    }
    const key = this.normalize(filePath);
    const now = Date.now();
    this.pruneExpired(key, now);
    const alreadyOwned = this.locks.get(key)?.ownerId === normalizedOwner;

    const result = this.acquire(key, normalizedOwner, ttlMs);
    if (!result.acquired) {
      throw new FileLockConflictError(
        result.record.filePath,
        result.ownerId,
        normalizedOwner,
      );
    }

    let released = false;
    return {
      acquired: true,
      ownerId: normalizedOwner,
      record: result.record,
      release: () => {
        if (released || alreadyOwned) {
          return false;
        }
        released = true;
        return this.release(key, normalizedOwner);
      },
    };
  }

  /**
   * Creates a hook compatible with `ToolContext.onBeforeWriteFile` (and
   * `acquireFileLock`) that enforces exclusive file locks via {@link acquireForWrite}.
   * When `ownerId` is omitted, uses the invoking tool's `sessionId`.
   */
  createBeforeWriteHook(
    ownerId?: string,
    ttlMs?: number,
  ): (filePath: string, sessionId?: string) => FileLockLease {
    const fixedOwner = ownerId?.trim() || undefined;
    return (filePath: string, sessionId?: string): FileLockLease => {
      const effectiveOwner = fixedOwner ?? sessionId?.trim();
      if (!effectiveOwner) {
        throw new Error(
          "FileLockManager before-write hook requires an ownerId or sessionId",
        );
      }
      return this.acquireForWrite(filePath, effectiveOwner, ttlMs);
    };
  }

  /** Releases a lock held by `ownerId` on `filePath`. */
  release(filePath: string, ownerId: string): boolean {
    const normalizedOwner = ownerId.trim();
    if (!normalizedOwner) {
      return false;
    }
    const key = this.normalize(filePath);
    const existing = this.locks.get(key);
    if (!existing || existing.ownerId !== normalizedOwner) {
      return false;
    }
    this.locks.delete(key);
    return true;
  }

  /** Releases all locks held by `ownerId`. */
  releaseAll(ownerId: string): number {
    const normalizedOwner = ownerId.trim();
    if (!normalizedOwner) {
      return 0;
    }
    let released = 0;
    for (const [key, record] of this.locks.entries()) {
      if (record.ownerId === normalizedOwner) {
        this.locks.delete(key);
        released += 1;
      }
    }
    return released;
  }

  /** Returns the active lock record for `filePath`, if any. */
  getOwner(filePath: string): FileLockRecord | undefined {
    const key = this.normalize(filePath);
    this.pruneExpired(key);
    return this.locks.get(key);
  }

  /** Lists all active non-expired locks. */
  listLocks(): FileLockRecord[] {
    const now = Date.now();
    for (const key of Array.from(this.locks.keys())) {
      this.pruneExpired(key, now);
    }
    return Array.from(this.locks.values());
  }
}

/**
 * Per-key in-process async mutex ensuring serialized read-modify-write cycles
 * across concurrent callers.
 */
export class AsyncKeyedMutex {
  private readonly queues = new Map<string, Promise<void>>();

  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.queues.set(key, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(key) === chained) {
        this.queues.delete(key);
      }
    }
  }
}

/** Reads and parses a JSON file, returning `fallback` when the file does not exist. */
export async function readJsonFileOrDefault<T>(
  filePath: string,
  fallback: T,
): Promise<T> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: string }).code === "ENOENT"
    ) {
      return fallback;
    }
    throw err;
  }
}

/** Atomically writes JSON to `filePath` via a temp file + rename. */
export async function writeJsonAtomic(
  filePath: string,
  data: unknown,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tmpPath, payload, "utf8");
    await rename(tmpPath, filePath);
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

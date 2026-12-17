import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  access,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SessionId } from "@harness/core";

export interface FileBackupRecord {
  readonly id: string;
  readonly sessionId: SessionId;
  checkpointId: string | null;
  readonly filePath: string;
  readonly existedBefore: boolean;
  readonly contentHash?: string;
  readonly backupPath?: string;
  readonly sizeBytes?: number;
  readonly version: number;
  readonly recordedAt: number;
}

export interface FileHistoryOptions {
  /** Base directory for content-addressed backups (defaults to `~/.harness/file-history`). */
  baseDir?: string;
  /** Maximum backup records retained per session (defaults to 500; <= 0 or Infinity disables). */
  maxRecordsPerSession?: number;
  /** Maximum unique blob bytes retained per session (defaults to 100 MiB; <= 0 or Infinity disables). */
  maxBytesPerSession?: number;
  /** Optional maximum retention age in ms for backup records. */
  maxAgeMs?: number;
}

export interface FileRestoreResult {
  restored: string[];
  deleted: string[];
  touchedPaths: string[];
}

const DEFAULT_MAX_RECORDS_PER_SESSION = 500;
const DEFAULT_MAX_BYTES_PER_SESSION = 100 * 1024 * 1024;
const LOCK_STALE_MS = 5_000;
const LOCK_RETRY_MAX_MS = 2_000;

/** Per-session-dir async serialization chain so concurrent writers never interleave. */
const sessionOpQueues = new Map<string, Promise<void>>();

function enqueueSessionOp<R>(dir: string, task: () => Promise<R>): Promise<R> {
  const prev = sessionOpQueues.get(dir) ?? Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  sessionOpQueues.set(dir, settled);
  void settled.finally(() => {
    if (sessionOpQueues.get(dir) === settled) {
      sessionOpQueues.delete(dir);
    }
  });
  return next;
}

function sanitizeSessionDir(sessionId: string): string {
  const cleaned = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  return cleaned.length > 0 ? cleaned : "default";
}

function sha256Hex(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function normalizeCap(value: number | undefined, defaultCap: number): number {
  if (value === undefined) return defaultCap;
  if (!Number.isFinite(value) || value <= 0) return Number.POSITIVE_INFINITY;
  return Math.floor(value);
}

/**
 * Non-destructive, content-addressed pre-edit file backup store
 * (`~/.harness/file-history/<sessionId>/<sha256>`).
 *
 * Deduplicates stored blobs by `<sha256>`, writes `manifest.json` atomically
 * under a per-session lock, enforces configurable retention/eviction caps, and
 * tracks ONLY files mutated by agent tools (`write`, `edit`, `hashline_edit`,
 * and `bash` changed-file diffs) so checkpoint rewind restores or deletes ONLY
 * agent-touched files and never destroys unrelated or untracked user files.
 */
export class FileHistory {
  readonly baseDir: string;
  readonly maxRecordsPerSession: number;
  readonly maxBytesPerSession: number;
  readonly maxAgeMs: number;
  private readonly recordsBySession = new Map<SessionId, FileBackupRecord[]>();
  private readonly versionCounters = new Map<string, number>();

  constructor(options: FileHistoryOptions = {}) {
    this.baseDir = resolve(
      options.baseDir ?? join(homedir(), ".harness", "file-history"),
    );
    this.maxRecordsPerSession = normalizeCap(
      options.maxRecordsPerSession,
      DEFAULT_MAX_RECORDS_PER_SESSION,
    );
    this.maxBytesPerSession = normalizeCap(
      options.maxBytesPerSession,
      DEFAULT_MAX_BYTES_PER_SESSION,
    );
    this.maxAgeMs =
      options.maxAgeMs !== undefined &&
      Number.isFinite(options.maxAgeMs) &&
      options.maxAgeMs > 0
        ? options.maxAgeMs
        : Number.POSITIVE_INFINITY;
  }

  private sessionDir(sessionId: SessionId): string {
    return join(this.baseDir, sanitizeSessionDir(sessionId));
  }

  private manifestPath(sessionId: SessionId): string {
    return join(this.sessionDir(sessionId), "manifest.json");
  }

  private lockPath(sessionId: SessionId): string {
    return join(this.sessionDir(sessionId), "manifest.lock");
  }

  private async withManifestLockAsync<R>(
    sessionId: SessionId,
    fn: () => Promise<R>,
  ): Promise<R> {
    const dir = this.sessionDir(sessionId);
    await mkdir(dir, { recursive: true });
    const lockFile = this.lockPath(sessionId);
    const deadline = Date.now() + LOCK_RETRY_MAX_MS;
    let acquired = false;

    while (!acquired) {
      try {
        const handle = await open(lockFile, "wx");
        await handle.writeFile(`${process.pid}:${Date.now()}`, "utf8");
        await handle.close();
        acquired = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") {
          throw err;
        }
        try {
          const st = await stat(lockFile);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            await unlink(lockFile).catch(() => undefined);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out acquiring FileHistory manifest lock for session "${sessionId}"`,
          );
        }
        await new Promise((r) => setTimeout(r, 5));
      }
    }

    try {
      return await fn();
    } finally {
      await unlink(lockFile).catch(() => undefined);
    }
  }

  private withManifestLockSync<R>(sessionId: SessionId, fn: () => R): R {
    const dir = this.sessionDir(sessionId);
    mkdirSync(dir, { recursive: true });
    const lockFile = this.lockPath(sessionId);
    const deadline = Date.now() + LOCK_RETRY_MAX_MS;
    let acquired = false;

    while (!acquired) {
      try {
        const fd = openSync(lockFile, "wx");
        closeSync(fd);
        acquired = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") {
          throw err;
        }
        try {
          const st = statSync(lockFile);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            try {
              unlinkSync(lockFile);
            } catch {
              // ignore race
            }
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          // Break stale/contended lock rather than crashing synchronous callers
          try {
            unlinkSync(lockFile);
          } catch {
            // ignore
          }
          continue;
        }
        const waitUntil = Date.now() + 2;
        while (Date.now() < waitUntil) {
          // brief spin for synchronous lock handoff
        }
      }
    }

    try {
      return fn();
    } finally {
      try {
        unlinkSync(lockFile);
      } catch {
        // ignore
      }
    }
  }

  private parseManifestRecords(
    sessionId: SessionId,
    raw: string,
  ): FileBackupRecord[] {
    try {
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed) ? (parsed as FileBackupRecord[]) : [];
      for (const rec of list) {
        const key = `${sessionId}::${rec.filePath}`;
        const prev = this.versionCounters.get(key) ?? 0;
        if (rec.version > prev) {
          this.versionCounters.set(key, rec.version);
        }
      }
      return list;
    } catch {
      return [];
    }
  }

  private loadRecords(
    sessionId: SessionId,
    forceDiskRefresh = false,
  ): FileBackupRecord[] {
    if (!forceDiskRefresh) {
      const cached = this.recordsBySession.get(sessionId);
      if (cached) {
        return cached;
      }
    }
    const manifest = this.manifestPath(sessionId);
    try {
      const list = this.parseManifestRecords(
        sessionId,
        readFileSync(manifest, "utf8"),
      );
      this.recordsBySession.set(sessionId, list);
      return list;
    } catch {
      const empty: FileBackupRecord[] = [];
      this.recordsBySession.set(sessionId, empty);
      return empty;
    }
  }

  private async loadRecordsAsync(
    sessionId: SessionId,
    forceDiskRefresh = false,
  ): Promise<FileBackupRecord[]> {
    if (!forceDiskRefresh) {
      const cached = this.recordsBySession.get(sessionId);
      if (cached) {
        return cached;
      }
    }
    const manifest = this.manifestPath(sessionId);
    try {
      const raw = await readFile(manifest, "utf8");
      const list = this.parseManifestRecords(sessionId, raw);
      this.recordsBySession.set(sessionId, list);
      return list;
    } catch {
      const empty: FileBackupRecord[] = [];
      this.recordsBySession.set(sessionId, empty);
      return empty;
    }
  }

  private saveRecordsSync(
    sessionId: SessionId,
    records: FileBackupRecord[],
  ): void {
    const dir = this.sessionDir(sessionId);
    mkdirSync(dir, { recursive: true });
    const manifest = this.manifestPath(sessionId);
    const tmp = `${manifest}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    const payload = `${JSON.stringify(records, null, 2)}\n`;
    try {
      writeFileSync(tmp, payload, "utf8");
      renameSync(tmp, manifest);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  private async saveRecordsAsync(
    sessionId: SessionId,
    records: FileBackupRecord[],
  ): Promise<void> {
    const dir = this.sessionDir(sessionId);
    await mkdir(dir, { recursive: true });
    const manifest = this.manifestPath(sessionId);
    const tmp = `${manifest}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    const payload = `${JSON.stringify(records, null, 2)}\n`;
    try {
      await writeFile(tmp, payload, "utf8");
      await rename(tmp, manifest);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  private computeUniqueBlobBytes(records: readonly FileBackupRecord[]): number {
    const seen = new Set<string>();
    let total = 0;
    for (const rec of records) {
      if (!rec.backupPath) continue;
      const dedupKey = rec.contentHash ?? rec.backupPath;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      if (typeof rec.sizeBytes === "number" && Number.isFinite(rec.sizeBytes)) {
        total += rec.sizeBytes;
      } else {
        try {
          total += statSync(rec.backupPath).size;
        } catch {
          // ignore missing legacy blob
        }
      }
    }
    return total;
  }

  private async collectRedoReferencedBlobs(
    dir: string,
  ): Promise<Set<string>> {
    const referenced = new Set<string>();
    try {
      const entries = await readdir(dir);
      for (const name of entries) {
        if (!name.startsWith("redo-") || !name.endsWith(".json")) continue;
        try {
          const raw = await readFile(join(dir, name), "utf8");
          const list = JSON.parse(raw) as unknown;
          if (!Array.isArray(list)) continue;
          for (const rec of list as FileBackupRecord[]) {
            if (rec?.backupPath) referenced.add(resolve(rec.backupPath));
          }
        } catch {
          // ignore corrupt redo snapshot
        }
      }
    } catch {
      // ignore missing dir
    }
    return referenced;
  }

  private async applyRetention(
    sessionId: SessionId,
    records: FileBackupRecord[],
    now = Date.now(),
  ): Promise<{ evictedRecords: number; deletedBlobs: number }> {
    const evicted: FileBackupRecord[] = [];

    if (Number.isFinite(this.maxAgeMs)) {
      const cutoff = now - this.maxAgeMs;
      while (records.length > 0 && records[0]!.recordedAt < cutoff) {
        evicted.push(records.shift()!);
      }
    }

    if (Number.isFinite(this.maxRecordsPerSession)) {
      while (records.length > this.maxRecordsPerSession) {
        evicted.push(records.shift()!);
      }
    }

    if (Number.isFinite(this.maxBytesPerSession)) {
      while (
        records.length > 1 &&
        this.computeUniqueBlobBytes(records) > this.maxBytesPerSession
      ) {
        evicted.push(records.shift()!);
      }
    }

    if (evicted.length === 0) {
      return { evictedRecords: 0, deletedBlobs: 0 };
    }

    const activePaths = new Set<string>();
    for (const rec of records) {
      if (rec.backupPath) activePaths.add(resolve(rec.backupPath));
    }
    const redoRefs = await this.collectRedoReferencedBlobs(
      this.sessionDir(sessionId),
    );
    for (const p of redoRefs) {
      activePaths.add(p);
    }

    const candidatesToDelete = new Set<string>();
    for (const rec of evicted) {
      if (!rec.backupPath) continue;
      const resolvedPath = resolve(rec.backupPath);
      if (!activePaths.has(resolvedPath)) {
        candidatesToDelete.add(resolvedPath);
      }
    }

    let deletedBlobs = 0;
    for (const blobPath of candidatesToDelete) {
      try {
        await rm(blobPath, { force: true });
        deletedBlobs += 1;
      } catch {
        // ignore delete failure
      }
    }

    return { evictedRecords: evicted.length, deletedBlobs };
  }

  /**
   * Explicitly enforces retention/eviction caps on `sessionId` and removes
   * any unreferenced `<sha256>` blobs from disk.
   */
  async pruneSession(
    sessionId: SessionId,
    now = Date.now(),
  ): Promise<{ evictedRecords: number; deletedBlobs: number }> {
    const dir = this.sessionDir(sessionId);
    return enqueueSessionOp(dir, () =>
      this.withManifestLockAsync(sessionId, async () => {
        const records = await this.loadRecordsAsync(sessionId, true);
        const result = await this.applyRetention(sessionId, records, now);
        if (result.evictedRecords > 0) {
          this.recordsBySession.set(sessionId, records);
          await this.saveRecordsAsync(sessionId, records);
        }
        return result;
      }),
    );
  }

  /**
   * Captures a content-addressed pre-edit backup of `filePath` before an agent
   * tool mutates or creates it, deduplicated by `<sha256>` content hash.
   */
  async recordBeforeEdit(
    sessionId: SessionId,
    filePath: string,
    checkpointId: string | null = null,
  ): Promise<FileBackupRecord> {
    const resolved = resolve(filePath);
    const dir = this.sessionDir(sessionId);

    let existedBefore = false;
    let contentHash: string | undefined;
    let backupPath: string | undefined;
    let sizeBytes: number | undefined;

    try {
      const st = await stat(resolved);
      if (st.isFile()) {
        existedBefore = true;
        const bytes = await readFile(resolved);
        sizeBytes = bytes.byteLength;
        contentHash = sha256Hex(bytes);
        await mkdir(dir, { recursive: true });
        backupPath = join(dir, contentHash);
        let blobExists = false;
        try {
          await access(backupPath);
          blobExists = true;
        } catch {
          blobExists = false;
        }
        if (!blobExists) {
          const tmpBlob = `${backupPath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
          try {
            await writeFile(tmpBlob, bytes);
            await rename(tmpBlob, backupPath);
          } catch (err) {
            await rm(tmpBlob, { force: true }).catch(() => undefined);
            throw err;
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }

    return enqueueSessionOp(dir, () =>
      this.withManifestLockAsync(sessionId, async () => {
        const records = await this.loadRecordsAsync(sessionId, true);
        const versionKey = `${sessionId}::${resolved}`;
        const version = (this.versionCounters.get(versionKey) ?? 0) + 1;
        this.versionCounters.set(versionKey, version);

        const now = Date.now();
        const record: FileBackupRecord = {
          id: crypto.randomUUID(),
          sessionId,
          checkpointId,
          filePath: resolved,
          existedBefore,
          ...(contentHash !== undefined ? { contentHash } : {}),
          ...(backupPath !== undefined ? { backupPath } : {}),
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          version,
          recordedAt: now,
        };

        records.push(record);
        await this.applyRetention(sessionId, records, now);
        this.recordsBySession.set(sessionId, records);
        await this.saveRecordsAsync(sessionId, records);
        return { ...record };
      }),
    );
  }

  /**
   * Captures current disk contents for a list of files (e.g. before a `bash`
   * turn or as a pre-rewind snapshot for redo).
   */
  async snapshotFiles(
    sessionId: SessionId,
    filePaths: readonly string[],
    checkpointId: string | null = null,
  ): Promise<FileBackupRecord[]> {
    const out: FileBackupRecord[] = [];
    for (const p of filePaths) {
      out.push(await this.recordBeforeEdit(sessionId, p, checkpointId));
    }
    return out;
  }

  /**
   * Associates all untagged backups recorded since the previous checkpoint with
   * `checkpointId` and returns the deduplicated list of touched file paths.
   */
  tagCheckpoint(sessionId: SessionId, checkpointId: string): string[] {
    return this.withManifestLockSync(sessionId, () => {
      const records = this.loadRecords(sessionId, true);
      const touched = new Set<string>();
      let mutated = false;
      for (const rec of records) {
        if (rec.checkpointId === null) {
          rec.checkpointId = checkpointId;
          touched.add(rec.filePath);
          mutated = true;
        }
      }
      if (mutated) {
        this.saveRecordsSync(sessionId, records);
      }
      return Array.from(touched);
    });
  }

  /** Lists all recorded backups for `sessionId` in chronological order. */
  listBackups(sessionId: SessionId): FileBackupRecord[] {
    return this.loadRecords(sessionId, true).map((r) => ({ ...r }));
  }

  /**
   * Non-destructively restores ONLY files touched by agent edits after
   * `targetCheckpointId` (whose checkpoint IDs appear in `checkpointsAfterTarget`
   * or are untagged post-target edits). Untracked user files are never touched.
   */
  async restoreToCheckpoint(
    sessionId: SessionId,
    targetCheckpointId: string,
    options?: {
      checkpointsAfterTarget?: readonly string[];
      invalidateFileTime?: (
        sessionId: SessionId,
        paths: readonly string[],
      ) => void;
    },
  ): Promise<FileRestoreResult> {
    const records = this.loadRecords(sessionId);
    const afterSet = options?.checkpointsAfterTarget
      ? new Set(options.checkpointsAfterTarget)
      : null;

    // Find all backups taken AFTER targetCheckpointId (earliest backup per file wins
    // because it represents the state as of targetCheckpointId!)
    const earliestPerFile = new Map<string, FileBackupRecord>();
    let passedTarget = afterSet !== null;

    if (!afterSet) {
      let lastTargetIdx = -1;
      for (let i = 0; i < records.length; i += 1) {
        if (records[i]!.checkpointId === targetCheckpointId) {
          lastTargetIdx = i;
        }
      }
      passedTarget = false;
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i]!;
        if (i <= lastTargetIdx) {
          continue;
        }
        if (!earliestPerFile.has(rec.filePath)) {
          earliestPerFile.set(rec.filePath, rec);
        }
      }
    } else {
      for (const rec of records) {
        if (
          (rec.checkpointId === null || afterSet.has(rec.checkpointId)) &&
          !earliestPerFile.has(rec.filePath)
        ) {
          earliestPerFile.set(rec.filePath, rec);
        }
      }
    }
    void passedTarget;

    return this.applyRestoreMap(
      sessionId,
      earliestPerFile,
      options?.invalidateFileTime,
    );
  }

  /** Applies an explicit list of backup records (e.g. during redoRewind). */
  async restoreRecords(
    sessionId: SessionId,
    records: readonly FileBackupRecord[],
    invalidateFileTime?: (sessionId: SessionId, paths: readonly string[]) => void,
  ): Promise<FileRestoreResult> {
    const map = new Map<string, FileBackupRecord>();
    for (const rec of records) {
      map.set(rec.filePath, rec);
    }
    return this.applyRestoreMap(sessionId, map, invalidateFileTime);
  }

  private async applyRestoreMap(
    sessionId: SessionId,
    perFile: Map<string, FileBackupRecord>,
    invalidateFileTime?: (sessionId: SessionId, paths: readonly string[]) => void,
  ): Promise<FileRestoreResult> {
    const restored: string[] = [];
    const deleted: string[] = [];

    for (const [filePath, rec] of perFile.entries()) {
      if (rec.existedBefore && rec.backupPath && existsSync(rec.backupPath)) {
        await mkdir(dirname(filePath), { recursive: true });
        const bytes = await readFile(rec.backupPath);
        await writeFile(filePath, bytes);
        restored.push(filePath);
      } else if (!rec.existedBefore) {
        await rm(filePath, { force: true });
        deleted.push(filePath);
      }
    }

    const touchedPaths = [...restored, ...deleted];
    if (touchedPaths.length > 0) {
      invalidateFileTime?.(sessionId, touchedPaths);
    }

    return { restored, deleted, touchedPaths };
  }

  /** Persists a pre-rewind file snapshot set under `redoTag` so Redo survives daemon restarts. */
  saveRedoSnapshot(
    sessionId: SessionId,
    redoTag: string,
    records: readonly FileBackupRecord[],
  ): void {
    const dir = this.sessionDir(sessionId);
    mkdirSync(dir, { recursive: true });
    const safeTag = redoTag.replace(/[^a-zA-Z0-9._-]/g, "_");
    const target = join(dir, `redo-${safeTag}.json`);
    const tmp = `${target}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`, "utf8");
      renameSync(tmp, target);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /** Restores a previously saved pre-rewind snapshot set by `redoTag`. */
  async restoreRedoSnapshot(
    sessionId: SessionId,
    redoTag: string,
    invalidateFileTime?: (
      sessionId: SessionId,
      paths: readonly string[],
    ) => void,
  ): Promise<FileRestoreResult | null> {
    const safeTag = redoTag.replace(/[^a-zA-Z0-9._-]/g, "_");
    const file = join(this.sessionDir(sessionId), `redo-${safeTag}.json`);
    if (!existsSync(file)) {
      return null;
    }
    const raw = readFileSync(file, "utf8");
    const records = JSON.parse(raw) as FileBackupRecord[];
    return this.restoreRecords(sessionId, records, invalidateFileTime);
  }
}

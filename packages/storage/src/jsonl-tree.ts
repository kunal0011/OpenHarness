import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  truncateSync,
} from "node:fs";
import {
  appendFile,
  mkdir,
  readFile,
  truncate as truncateAsync,
} from "node:fs/promises";
import { dirname } from "node:path";
import type { TurnId, TurnItem, TurnStatus } from "@harness/core";

/** Single immutable node stored in an append-only JSONL tree file. */
export interface JsonlEntry<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  id: string;
  parentId: string | null;
  timestamp: number;
  data: T;
}

export interface AppendEntryOptions {
  id?: string;
  timestamp?: number;
}

/** Metadata recorded when a non-tail corrupt line is quarantined during reload. */
export interface QuarantinedJsonlLine {
  lineNumber: number;
  byteOffset: number;
  rawPreview: string;
  error: string;
}

/** Diagnostics collected during crash-resilient `JsonlTree` reload. */
export interface JsonlRecoveryStats {
  recoveredTruncatedTailBytes: number;
  quarantinedLines: readonly QuarantinedJsonlLine[];
}

/** Options for constructing a {@link JsonlTree}. */
export interface JsonlTreeOptions {
  /**
   * Skip synchronous initial reload in constructor (defaults to `true` so
   * construction never blocks the event loop; set `false` for eager sync load).
   */
  deferLoad?: boolean;
  /** Optional structured warning callback for truncated-tail / corrupt-line recovery. */
  onWarning?: (message: string, detail?: Record<string, unknown>) => void;
}

/** Entry payload shape for persisted Turn Items v2 entries (`type: "turn_item"`). */
export interface TurnItemJsonlData extends Record<string, unknown> {
  type: "turn_item";
  turnId: TurnId;
  item: TurnItem;
}

/** Input payload for {@link JsonlTree.appendTurnMarker}. */
export interface TurnMarkerInput {
  turnId: TurnId;
  status: "in_progress" | Exclude<TurnStatus, "running">;
  reason?: string;
  error?: string;
}

/** Entry payload shape for turn lifecycle markers (`type: "turn_marker"`). */
export interface TurnMarkerJsonlData extends TurnMarkerInput {
  [key: string]: unknown;
  type: "turn_marker";
}

/** Global per-file async write serialization chain so concurrent writers never interleave bytes. */
const pathWriteQueues = new Map<string, Promise<void>>();

function enqueuePathWrite<R>(
  filePath: string,
  task: () => Promise<R>,
): Promise<R> {
  const prev = pathWriteQueues.get(filePath) ?? Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  pathWriteQueues.set(filePath, settled);
  void settled.finally(() => {
    if (pathWriteQueues.get(filePath) === settled) {
      pathWriteQueues.delete(filePath);
    }
  });
  return next;
}

interface ParsedBufferResult<T extends Record<string, unknown>> {
  entries: JsonlEntry<T>[];
  recoveredTruncatedTailBytes: number;
  truncateToByteLength: number | null;
  quarantinedLines: QuarantinedJsonlLine[];
}

function parseJsonlBuffer<T extends Record<string, unknown>>(
  buf: Buffer,
  onWarning?: (message: string, detail?: Record<string, unknown>) => void,
): ParsedBufferResult<T> {
  const entries: JsonlEntry<T>[] = [];
  const quarantinedLines: QuarantinedJsonlLine[] = [];
  let recoveredTruncatedTailBytes = 0;
  let truncateToByteLength: number | null = null;

  // Split buffer by 0x0a ('\n') while tracking exact byte offsets for lossless truncation.
  const lineSlices: Array<{
    start: number;
    end: number;
    hasNewline: boolean;
    lineNumber: number;
  }> = [];

  let cursor = 0;
  let lineNumber = 1;
  while (cursor < buf.length) {
    const nlIdx = buf.indexOf(0x0a, cursor);
    if (nlIdx === -1) {
      lineSlices.push({
        start: cursor,
        end: buf.length,
        hasNewline: false,
        lineNumber,
      });
      break;
    }
    lineSlices.push({
      start: cursor,
      end: nlIdx,
      hasNewline: true,
      lineNumber,
    });
    cursor = nlIdx + 1;
    lineNumber += 1;
  }

  // Find index of the last non-empty line so crash-truncated tail lines can be distinguished
  // from mid-file corruption.
  let lastNonEmptyIdx = -1;
  for (let i = lineSlices.length - 1; i >= 0; i -= 1) {
    const slice = lineSlices[i]!;
    const text = buf.subarray(slice.start, slice.end).toString("utf8").trim();
    if (text.length > 0) {
      lastNonEmptyIdx = i;
      break;
    }
  }

  for (let i = 0; i < lineSlices.length; i += 1) {
    const slice = lineSlices[i]!;
    const rawLine = buf.subarray(slice.start, slice.end).toString("utf8");
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }

    try {
      const parsed = JSON.parse(trimmed) as JsonlEntry<T>;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.id !== "string" ||
        parsed.data === undefined ||
        typeof parsed.data !== "object" ||
        parsed.data === null
      ) {
        throw new Error("Malformed JSONL entry structure");
      }
      entries.push(parsed);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      if (i === lastNonEmptyIdx) {
        // Crash-truncated tail line: truncate ONLY bytes starting at slice.start
        // so valid historical prefix lines remain byte-identical.
        truncateToByteLength = slice.start;
        recoveredTruncatedTailBytes = buf.length - slice.start;
        onWarning?.("Recovered crash-truncated JSONL tail line", {
          lineNumber: slice.lineNumber,
          byteOffset: slice.start,
          recoveredTruncatedTailBytes,
          error: errorMsg,
        });
      } else {
        quarantinedLines.push({
          lineNumber: slice.lineNumber,
          byteOffset: slice.start,
          rawPreview: trimmed.slice(0, 120),
          error: errorMsg,
        });
        onWarning?.("Quarantined corrupt mid-file JSONL line", {
          lineNumber: slice.lineNumber,
          byteOffset: slice.start,
          error: errorMsg,
        });
      }
    }
  }

  return {
    entries,
    recoveredTruncatedTailBytes,
    truncateToByteLength,
    quarantinedLines,
  };
}

/**
 * Append-only, crash-resilient JSONL conversation tree supporting branching
 * via `parentId`, root-to-leaf path reconstruction (`getBranch(leafId)`),
 * async serialized appends, truncated-tail recovery, Turn Items v2 entries,
 * and interrupted-turn reconciliation.
 */
export class JsonlTree<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  private readonly filePath: string;
  private readonly onWarning?: (
    message: string,
    detail?: Record<string, unknown>,
  ) => void;
  private entries = new Map<string, JsonlEntry<T>>();
  private children = new Map<string | null, string[]>();
  private order: string[] = [];
  private loaded = false;
  private dirEnsured = false;
  private loadedSize = -1;
  private recoveredTruncatedTailBytes = 0;
  private quarantinedLines: QuarantinedJsonlLine[] = [];

  constructor(filePath: string, options: JsonlTreeOptions = {}) {
    this.filePath = filePath;
    this.onWarning = options.onWarning;
    const deferLoad = options.deferLoad ?? true;
    if (!deferLoad) {
      this.reload();
    }
  }

  /** Returns true if the tree has completed its initial load from disk. */
  isLoaded(): boolean {
    return this.loaded;
  }

  /** Returns truncated-tail and quarantined-line diagnostics from the latest reload. */
  getRecoveryStats(): JsonlRecoveryStats {
    this.ensureLoadedSync();
    return {
      recoveredTruncatedTailBytes: this.recoveredTruncatedTailBytes,
      quarantinedLines: [...this.quarantinedLines],
    };
  }

  /** Initializes or reloads the JSONL tree asynchronously without blocking the event loop. */
  async initAsync(): Promise<void> {
    await this.reloadAsync();
  }

  /** Reloads the entire JSONL tree from disk synchronously, recovering truncated tails safely. */
  reload(): void {
    this.entries.clear();
    this.children.clear();
    this.order = [];
    this.recoveredTruncatedTailBytes = 0;
    this.quarantinedLines = [];

    let buf: Buffer;
    try {
      buf = readFileSync(this.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.loadedSize = 0;
        this.loaded = true;
        return;
      }
      throw err;
    }

    const parsed = parseJsonlBuffer<T>(buf, this.onWarning);
    this.recoveredTruncatedTailBytes = parsed.recoveredTruncatedTailBytes;
    this.quarantinedLines = parsed.quarantinedLines;

    if (parsed.truncateToByteLength !== null) {
      truncateSync(this.filePath, parsed.truncateToByteLength);
      this.loadedSize = parsed.truncateToByteLength;
    } else {
      this.loadedSize = buf.byteLength;
    }

    for (const entry of parsed.entries) {
      this.indexEntry(entry);
    }
    this.loaded = true;
    this.dirEnsured = true;
  }

  private async reloadAsyncUnlocked(): Promise<void> {
    this.entries.clear();
    this.children.clear();
    this.order = [];
    this.recoveredTruncatedTailBytes = 0;
    this.quarantinedLines = [];

    let buf: Buffer;
    try {
      buf = await readFile(this.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.loadedSize = 0;
        this.loaded = true;
        return;
      }
      throw err;
    }

    const parsed = parseJsonlBuffer<T>(buf, this.onWarning);
    this.recoveredTruncatedTailBytes = parsed.recoveredTruncatedTailBytes;
    this.quarantinedLines = parsed.quarantinedLines;

    if (parsed.truncateToByteLength !== null) {
      await truncateAsync(this.filePath, parsed.truncateToByteLength);
      this.loadedSize = parsed.truncateToByteLength;
    } else {
      this.loadedSize = buf.byteLength;
    }

    for (const entry of parsed.entries) {
      this.indexEntry(entry);
    }
    this.loaded = true;
    this.dirEnsured = true;
  }

  /** Reloads the entire JSONL tree asynchronously, recovering truncated tails safely. */
  async reloadAsync(): Promise<void> {
    await enqueuePathWrite(this.filePath, async () => {
      await this.reloadAsyncUnlocked();
    });
  }

  /** Waits for all queued async appends on this tree's file to finish flushing to disk. */
  async flush(): Promise<void> {
    const pending = pathWriteQueues.get(this.filePath);
    if (pending) {
      await pending;
    }
  }

  private ensureLoadedSync(): void {
    if (!this.loaded) {
      this.reload();
    }
  }

  private async ensureLoadedAsyncUnlocked(): Promise<void> {
    if (!this.loaded) {
      await this.reloadAsyncUnlocked();
    }
  }

  private indexEntry(node: JsonlEntry<T>): void {
    this.entries.set(node.id, node);
    this.order.push(node.id);
    const siblings = this.children.get(node.parentId);
    if (siblings) {
      siblings.push(node.id);
    } else {
      this.children.set(node.parentId, [node.id]);
    }
  }

  private prepareNode(
    parentId: string | null,
    entry: T,
    options: AppendEntryOptions = {},
  ): { node: JsonlEntry<T>; serialized: string; bytes: number } {
    if (parentId !== null && !this.entries.has(parentId)) {
      throw new Error(`Parent entry "${parentId}" does not exist in JSONL tree`);
    }

    const id = options.id ?? crypto.randomUUID();
    if (this.entries.has(id)) {
      throw new Error(`Duplicate entry id "${id}" in JSONL tree`);
    }

    const node: JsonlEntry<T> = {
      id,
      parentId,
      timestamp: options.timestamp ?? Date.now(),
      data: entry,
    };
    const serialized = `${JSON.stringify(node)}\n`;
    const bytes = Buffer.byteLength(serialized, "utf8");
    return { node, serialized, bytes };
  }

  /**
   * Appends a new entry linked to `parentId` (`null` for a root node) synchronously.
   * When an async write is already queued on the same file, serializes the disk
   * write through `enqueuePathWrite` so bytes never interleave.
   */
  appendEntry(
    parentId: string | null,
    entry: T,
    options: AppendEntryOptions = {},
  ): JsonlEntry<T> {
    this.ensureLoadedSync();
    const { node, serialized, bytes } = this.prepareNode(parentId, entry, options);

    this.indexEntry(node);
    this.loadedSize = Math.max(0, this.loadedSize) + bytes;

    if (pathWriteQueues.has(this.filePath)) {
      void enqueuePathWrite(this.filePath, async () => {
        if (!this.dirEnsured) {
          await mkdir(dirname(this.filePath), { recursive: true });
          this.dirEnsured = true;
        }
        await appendFile(this.filePath, serialized, "utf8");
      });
    } else {
      if (!this.dirEnsured) {
        mkdirSync(dirname(this.filePath), { recursive: true });
        this.dirEnsured = true;
      }
      appendFileSync(this.filePath, serialized, "utf8");
    }

    return node;
  }

  /**
   * Appends a new entry asynchronously through a per-file serialized write queue
   * so concurrent callers never interleave lines or block the event loop.
   */
  appendEntryAsync(
    parentId: string | null,
    entry: T,
    options: AppendEntryOptions = {},
  ): Promise<JsonlEntry<T>> {
    return enqueuePathWrite(this.filePath, async () => {
      await this.ensureLoadedAsyncUnlocked();
      const { node, serialized, bytes } = this.prepareNode(
        parentId,
        entry,
        options,
      );

      if (!this.dirEnsured) {
        await mkdir(dirname(this.filePath), { recursive: true });
        this.dirEnsured = true;
      }
      await appendFile(this.filePath, serialized, "utf8");

      this.indexEntry(node);
      this.loadedSize = Math.max(0, this.loadedSize) + bytes;
      return node;
    });
  }

  /** Appends a completed Turn Items v2 `turn_item` entry synchronously. */
  appendTurnItem(
    parentId: string | null,
    item: TurnItem,
    options?: AppendEntryOptions,
  ): JsonlEntry<T> {
    const payload: TurnItemJsonlData = {
      type: "turn_item",
      turnId: item.turnId,
      item,
    };
    return this.appendEntry(parentId, payload as unknown as T, options);
  }

  /** Appends a completed Turn Items v2 `turn_item` entry asynchronously. */
  appendTurnItemAsync(
    parentId: string | null,
    item: TurnItem,
    options?: AppendEntryOptions,
  ): Promise<JsonlEntry<T>> {
    const payload: TurnItemJsonlData = {
      type: "turn_item",
      turnId: item.turnId,
      item,
    };
    return this.appendEntryAsync(parentId, payload as unknown as T, options);
  }

  /** Appends a turn lifecycle marker (`in_progress` | `completed` | `interrupted` | `failed`). */
  appendTurnMarker(
    parentId: string | null,
    marker: TurnMarkerInput,
    options?: AppendEntryOptions,
  ): JsonlEntry<T> {
    const payload: TurnMarkerJsonlData = {
      type: "turn_marker",
      ...marker,
    };
    return this.appendEntry(parentId, payload as unknown as T, options);
  }

  /** Async variant of {@link appendTurnMarker}. */
  appendTurnMarkerAsync(
    parentId: string | null,
    marker: TurnMarkerInput,
    options?: AppendEntryOptions,
  ): Promise<JsonlEntry<T>> {
    const payload: TurnMarkerJsonlData = {
      type: "turn_marker",
      ...marker,
    };
    return this.appendEntryAsync(parentId, payload as unknown as T, options);
  }

  /**
   * Scans loaded entries for any turn marked `in_progress` without a terminal
   * marker (`completed` | `interrupted` | `failed`) and appends a terminal
   * `{ type: "turn_marker", status: "interrupted", reason: "daemon_crash_recovery" }`
   * entry so crashed sessions never reload stuck running.
   * Returns the reconciled entries.
   */
  reconcileInterruptedTurns(): JsonlEntry<T>[] {
    this.ensureLoadedSync();
    const openTurns = this.findInterruptedTurns();
    const appended: JsonlEntry<T>[] = [];
    for (const { turnId, lastEntryId } of openTurns) {
      const node = this.appendTurnMarker(lastEntryId, {
        turnId,
        status: "interrupted",
        reason: "daemon_crash_recovery",
      });
      appended.push(node);
    }
    return appended;
  }

  /** Async variant of {@link reconcileInterruptedTurns}. */
  reconcileInterruptedTurnsAsync(): Promise<JsonlEntry<T>[]> {
    return enqueuePathWrite(this.filePath, async () => {
      await this.ensureLoadedAsyncUnlocked();
      const openTurns = this.findInterruptedTurns();
      const appended: JsonlEntry<T>[] = [];
      for (const { turnId, lastEntryId } of openTurns) {
        const payload: TurnMarkerJsonlData = {
          type: "turn_marker",
          turnId,
          status: "interrupted",
          reason: "daemon_crash_recovery",
        };
        const { node, serialized, bytes } = this.prepareNode(
          lastEntryId,
          payload as unknown as T,
        );
        if (!this.dirEnsured) {
          await mkdir(dirname(this.filePath), { recursive: true });
          this.dirEnsured = true;
        }
        await appendFile(this.filePath, serialized, "utf8");
        this.indexEntry(node);
        this.loadedSize = Math.max(0, this.loadedSize) + bytes;
        appended.push(node);
      }
      return appended;
    });
  }

  private findInterruptedTurns(): Array<{
    turnId: string;
    lastEntryId: string;
  }> {
    const activeTurnLastEntry = new Map<string, string>();
    for (const id of this.order) {
      const node = this.entries.get(id);
      if (!node) continue;
      const data = node.data as Record<string, unknown>;
      if (data.type === "turn_marker" && typeof data.turnId === "string") {
        if (data.status === "in_progress") {
          activeTurnLastEntry.set(data.turnId, node.id);
        } else if (
          data.status === "completed" ||
          data.status === "interrupted" ||
          data.status === "failed"
        ) {
          activeTurnLastEntry.delete(data.turnId);
        }
      } else if (
        data.type === "turn_item" &&
        typeof data.turnId === "string" &&
        activeTurnLastEntry.has(data.turnId)
      ) {
        activeTurnLastEntry.set(data.turnId, node.id);
      }
    }
    return Array.from(activeTurnLastEntry.entries(), ([turnId, lastEntryId]) => ({
      turnId,
      lastEntryId,
    }));
  }

  /**
   * Reconstructs the linear branch from root to `leafId` in chronological order.
   * Returns `[]` if `leafId` does not exist.
   */
  getBranch(leafId: string): JsonlEntry<T>[] {
    this.ensureLoadedSync();

    const branch: JsonlEntry<T>[] = [];
    const visited = new Set<string>();
    let currentId: string | null = leafId;

    while (currentId !== null) {
      if (visited.has(currentId)) {
        throw new Error(`Cycle detected in JSONL tree at "${currentId}"`);
      }
      const node = this.entries.get(currentId);
      if (!node) {
        return branch.length === 0 ? [] : branch.reverse();
      }
      visited.add(currentId);
      branch.push(node);
      currentId = node.parentId;
    }

    return branch.reverse();
  }

  /** Returns a single entry by ID, or null if missing. */
  getEntry(id: string): JsonlEntry<T> | null {
    this.ensureLoadedSync();
    return this.entries.get(id) ?? null;
  }

  /** Returns direct children of `parentId` (pass `null` to get root entries). */
  getChildren(parentId: string | null): JsonlEntry<T>[] {
    this.ensureLoadedSync();
    const ids = this.children.get(parentId) ?? [];
    const result: JsonlEntry<T>[] = [];
    for (const id of ids) {
      const node = this.entries.get(id);
      if (node) result.push(node);
    }
    return result;
  }

  /** Returns all leaf entries (nodes with no children). */
  getLeaves(): JsonlEntry<T>[] {
    this.ensureLoadedSync();
    const leaves: JsonlEntry<T>[] = [];
    for (const id of this.order) {
      const hasChildren = (this.children.get(id)?.length ?? 0) > 0;
      if (!hasChildren) {
        const node = this.entries.get(id);
        if (node) leaves.push(node);
      }
    }
    return leaves;
  }

  /** Returns all entries in append order. */
  listEntries(): JsonlEntry<T>[] {
    this.ensureLoadedSync();
    const result: JsonlEntry<T>[] = [];
    for (const id of this.order) {
      const node = this.entries.get(id);
      if (node) result.push(node);
    }
    return result;
  }
}

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";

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

/**
 * Append-only JSONL conversation tree supporting branching via `parentId`
 * and root-to-leaf path reconstruction (`getBranch(leafId)`).
 */
export class JsonlTree<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  private readonly filePath: string;
  private entries = new Map<string, JsonlEntry<T>>();
  private children = new Map<string | null, string[]>();
  private order: string[] = [];
  private loadedSize = -1;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.reload();
  }

  /** Reloads the entire JSONL tree from disk, rebuilding the parent/child index. */
  reload(): void {
    this.entries.clear();
    this.children.clear();
    this.order = [];

    if (!existsSync(this.filePath)) {
      this.loadedSize = 0;
      return;
    }

    const stat = statSync(this.filePath);
    const raw = readFileSync(this.filePath, "utf8");
    this.loadedSize = stat.size;

    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as JsonlEntry<T>;
      this.indexEntry(parsed);
    }
  }

  private syncIfNeeded(): void {
    if (!existsSync(this.filePath)) {
      if (this.loadedSize > 0) {
        this.reload();
      }
      return;
    }
    const stat = statSync(this.filePath);
    if (stat.size !== this.loadedSize) {
      this.reload();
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

  /**
   * Appends a new entry linked to `parentId` (`null` for a root node).
   * Throws if a non-null `parentId` does not exist or if `options.id` collides.
   */
  appendEntry(
    parentId: string | null,
    entry: T,
    options: AppendEntryOptions = {},
  ): JsonlEntry<T> {
    this.syncIfNeeded();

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

    mkdirSync(dirname(this.filePath), { recursive: true });
    const serialized = `${JSON.stringify(node)}\n`;
    appendFileSync(this.filePath, serialized, "utf8");

    this.indexEntry(node);
    this.loadedSize = statSync(this.filePath).size;
    return node;
  }

  /**
   * Reconstructs the linear branch from root to `leafId` in chronological order.
   * Returns `[]` if `leafId` does not exist.
   */
  getBranch(leafId: string): JsonlEntry<T>[] {
    this.syncIfNeeded();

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
    this.syncIfNeeded();
    return this.entries.get(id) ?? null;
  }

  /** Returns direct children of `parentId` (pass `null` to get root entries). */
  getChildren(parentId: string | null): JsonlEntry<T>[] {
    this.syncIfNeeded();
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
    this.syncIfNeeded();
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
    this.syncIfNeeded();
    const result: JsonlEntry<T>[] = [];
    for (const id of this.order) {
      const node = this.entries.get(id);
      if (node) result.push(node);
    }
    return result;
  }
}

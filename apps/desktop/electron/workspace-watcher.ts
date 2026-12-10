import { existsSync, watch, type FSWatcher } from "node:fs";

const IGNORED_PATH_PARTS = new Set([
  ".git/objects",
  ".git/logs",
  "node_modules",
  "dist",
  "dist-electron",
  "dist-pack",
  ".DS_Store",
]);

export function shouldIgnoreWatchPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (!normalized) return false;
  if (
    normalized.endsWith(".DS_Store") ||
    normalized.endsWith(".db-wal") ||
    normalized.endsWith(".db-shm") ||
    normalized === ".git/index.lock"
  ) {
    return true;
  }
  const segments = normalized.split("/");
  if (
    segments.includes("node_modules") ||
    segments.includes("dist") ||
    segments.includes("dist-electron") ||
    segments.includes("dist-pack")
  ) {
    return true;
  }
  for (const prefix of IGNORED_PATH_PARTS) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export interface WorkspaceChangeEvent {
  workspaceDir: string;
  paths: string[];
}

export class WorkspaceWatcher {
  private watcher: FSWatcher | null = null;
  private activeDir: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingPaths = new Set<string>();
  private readonly debounceMs: number;

  constructor(debounceMs = 350) {
    this.debounceMs = Math.max(50, debounceMs);
  }

  getWatchedDir(): string | null {
    return this.activeDir;
  }

  watch(
    workspaceDir: string,
    onChange: (event: WorkspaceChangeEvent) => void,
  ): void {
    const cleanDir = workspaceDir.trim();
    if (!cleanDir || !existsSync(cleanDir)) {
      this.stop();
      return;
    }
    if (this.activeDir === cleanDir && this.watcher) {
      return;
    }
    this.stop();
    this.activeDir = cleanDir;

    const flush = () => {
      this.timer = null;
      if (this.pendingPaths.size === 0 || !this.activeDir) return;
      const paths = Array.from(this.pendingPaths);
      this.pendingPaths.clear();
      onChange({ workspaceDir: this.activeDir, paths });
    };

    const handleFsEvent = (_eventType: string, filename: string | Buffer | null) => {
      const rel =
        typeof filename === "string"
          ? filename
          : filename
            ? filename.toString("utf8")
            : ".";
      if (shouldIgnoreWatchPath(rel)) {
        return;
      }
      this.pendingPaths.add(rel.replace(/\\/g, "/"));
      if (this.timer !== null) {
        clearTimeout(this.timer);
      }
      this.timer = setTimeout(flush, this.debounceMs);
    };

    try {
      this.watcher = watch(cleanDir, { recursive: true }, handleFsEvent);
      this.watcher.on("error", () => {
        this.stop();
      });
    } catch {
      try {
        this.watcher = watch(cleanDir, handleFsEvent);
        this.watcher.on("error", () => {
          this.stop();
        });
      } catch {
        this.activeDir = null;
        this.watcher = null;
      }
    }
  }

  stop(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pendingPaths.clear();
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore close errors
      }
      this.watcher = null;
    }
    this.activeDir = null;
  }
}

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PersistedWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

export interface DesktopPersistedState {
  bounds: PersistedWindowBounds;
  windows?: Record<string, PersistedWindowBounds>;
  recentWorkspaces: string[];
  globalShortcut: string;
}

export const DEFAULT_GLOBAL_SHORTCUT = "CommandOrControl+Shift+Space";
const MAX_RECENT_WORKSPACES = 8;

const DEFAULT_STATE: DesktopPersistedState = {
  bounds: {
    width: 1500,
    height: 940,
    isMaximized: false,
  },
  recentWorkspaces: [],
  globalShortcut: DEFAULT_GLOBAL_SHORTCUT,
};

/**
 * Ensures restored window coordinates fall inside at least one connected display
 * work area so disconnected external monitors never spawn off-screen windows.
 */
export function clampBoundsToDisplays(
  bounds: PersistedWindowBounds,
  displays: readonly DisplayWorkArea[],
): PersistedWindowBounds {
  const width = Math.max(1024, Math.round(bounds.width || 1500));
  const height = Math.max(680, Math.round(bounds.height || 940));

  if (
    bounds.x === undefined ||
    bounds.y === undefined ||
    displays.length === 0
  ) {
    return { width, height, isMaximized: Boolean(bounds.isMaximized) };
  }

  const x = Math.round(bounds.x);
  const y = Math.round(bounds.y);
  const visibleOnDisplay = displays.some((d) => {
    const overlapX = Math.max(
      0,
      Math.min(x + width, d.x + d.width) - Math.max(x, d.x),
    );
    const overlapY = Math.max(
      0,
      Math.min(y + height, d.y + d.height) - Math.max(y, d.y),
    );
    return overlapX >= 120 && overlapY >= 80;
  });

  if (!visibleOnDisplay) {
    const primary = displays[0]!;
    return {
      width: Math.min(width, primary.width),
      height: Math.min(height, primary.height),
      isMaximized: Boolean(bounds.isMaximized),
    };
  }

  return {
    x,
    y,
    width,
    height,
    isMaximized: Boolean(bounds.isMaximized),
  };
}

export class WindowStateStore {
  private readonly filePath: string;
  private state: DesktopPersistedState;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): DesktopPersistedState {
    if (!existsSync(this.filePath)) {
      return {
        bounds: { ...DEFAULT_STATE.bounds },
        recentWorkspaces: [],
        globalShortcut: DEFAULT_STATE.globalShortcut,
      };
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.filePath, "utf8"),
      ) as Partial<DesktopPersistedState>;
      const rawBounds = parsed.bounds;
      const bounds: PersistedWindowBounds = {
        ...(typeof rawBounds?.x === "number" ? { x: rawBounds.x } : {}),
        ...(typeof rawBounds?.y === "number" ? { y: rawBounds.y } : {}),
        width:
          typeof rawBounds?.width === "number" && rawBounds.width >= 800
            ? rawBounds.width
            : 1500,
        height:
          typeof rawBounds?.height === "number" && rawBounds.height >= 500
            ? rawBounds.height
            : 940,
        isMaximized: Boolean(rawBounds?.isMaximized),
      };
      const recentWorkspaces = Array.isArray(parsed.recentWorkspaces)
        ? parsed.recentWorkspaces
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .slice(0, MAX_RECENT_WORKSPACES)
        : [];
      const globalShortcut =
        typeof parsed.globalShortcut === "string"
          ? parsed.globalShortcut
          : DEFAULT_GLOBAL_SHORTCUT;

      const windows: Record<string, PersistedWindowBounds> = {};
      if (parsed.windows && typeof parsed.windows === "object" && !Array.isArray(parsed.windows)) {
        for (const [key, entry] of Object.entries(parsed.windows)) {
          if (!entry || typeof entry !== "object") continue;
          windows[key] = {
            ...(typeof entry.x === "number" ? { x: entry.x } : {}),
            ...(typeof entry.y === "number" ? { y: entry.y } : {}),
            width:
              typeof entry.width === "number" && entry.width >= 800
                ? entry.width
                : 1500,
            height:
              typeof entry.height === "number" && entry.height >= 500
                ? entry.height
                : 940,
            isMaximized: Boolean(entry.isMaximized),
          };
        }
      }

      return { bounds, windows, recentWorkspaces, globalShortcut };
    } catch {
      return {
        bounds: { ...DEFAULT_STATE.bounds },
        windows: {},
        recentWorkspaces: [],
        globalShortcut: DEFAULT_STATE.globalShortcut,
      };
    }
  }

  private persist(): void {
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), "utf8");
    } catch {
      // Ignore write failures
    }
  }

  load(): DesktopPersistedState {
    const windowsCopy: Record<string, PersistedWindowBounds> = {};
    for (const [key, val] of Object.entries(this.state.windows ?? {})) {
      windowsCopy[key] = { ...val };
    }
    return {
      bounds: { ...this.state.bounds },
      windows: windowsCopy,
      recentWorkspaces: [...this.state.recentWorkspaces],
      globalShortcut: this.state.globalShortcut,
    };
  }

  getWindowBounds(windowKey = "primary"): PersistedWindowBounds {
    const found = this.state.windows?.[windowKey];
    if (found) {
      return { ...found };
    }
    return { ...this.state.bounds };
  }

  saveBounds(bounds: PersistedWindowBounds, windowKey?: string): void {
    const nextWindows = { ...(this.state.windows ?? {}) };
    if (windowKey) {
      nextWindows[windowKey] = { ...bounds };
    }
    this.state = {
      ...this.state,
      ...(windowKey && windowKey !== "primary" ? {} : { bounds: { ...bounds } }),
      windows: nextWindows,
    };
    this.persist();
  }

  saveWindowBounds(windowKey: string, bounds: PersistedWindowBounds): void {
    this.saveBounds(bounds, windowKey);
  }

  addRecentWorkspace(workspaceDir: string): string[] {
    const clean = workspaceDir.trim();
    if (!clean) return this.getRecentWorkspaces();
    const deduped = [
      clean,
      ...this.state.recentWorkspaces.filter((item) => item !== clean),
    ].slice(0, MAX_RECENT_WORKSPACES);
    this.state = {
      ...this.state,
      recentWorkspaces: deduped,
    };
    this.persist();
    return [...deduped];
  }

  getRecentWorkspaces(): string[] {
    return [...this.state.recentWorkspaces];
  }

  setGlobalShortcut(accelerator: string): void {
    this.state = {
      ...this.state,
      globalShortcut: accelerator,
    };
    this.persist();
  }

  getGlobalShortcut(): string {
    return this.state.globalShortcut;
  }
}

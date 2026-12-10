import type { LayoutPreset, RewindScope } from "./types";

export type SettingsCategoryId =
  | "general"
  | "appearance"
  | "models"
  | "security"
  | "editor"
  | "daemon"
  | "mcp"
  | "shortcuts";

export type WorkbenchThemeId = "midnight" | "obsidian" | "slate" | "daylight";

export type AccentColorId =
  | "teal"
  | "blue"
  | "indigo"
  | "emerald"
  | "violet"
  | "amber"
  | "rose";

export type UiDensity = "compact" | "comfortable" | "spacious";

export interface WorkbenchSettings {
  // General
  defaultLayout: LayoutPreset;
  defaultQueueMode: "followUp" | "steer";
  autoOpenDiffOnProposal: boolean;
  showWelcomePrompts: boolean;
  autoSaveFiles: boolean;
  confirmBeforeExit: boolean;
  enableNotifications: boolean;
  defaultPreviewUrl: string;

  // Appearance
  theme: WorkbenchThemeId;
  accent: AccentColorId;
  density: UiDensity;
  uiFontSize: number;
  reducedMotion: boolean;

  // Models & Providers
  showThinkingTraces: boolean;
  showTokenUsage: boolean;
  ollamaHost: string;

  // Agents & Security
  defaultRewindScope: RewindScope;
  autoCheckpoints: boolean;

  // Editor (Monaco)
  editorFontSize: number;
  editorTabSize: 2 | 4;
  editorWordWrap: "on" | "off";
  editorMinimap: boolean;
  editorLineNumbers: "on" | "relative" | "off";

  // Terminal (xterm.js)
  terminalFontSize: number;
  terminalCursorBlink: boolean;
  terminalCursorStyle: "block" | "bar" | "underline";
  terminalScrollback: number;

  // Flexible VS Code-style Layout Pane Dimensions (mouse-draggable)
  sidebarWidth: number;
  inspectorWidth: number;
  bottomHeight: number;
}

export const SETTINGS_STORAGE_KEY = "harness.desktop.settings.v1";

export const ACCENT_PALETTES: Record<
  AccentColorId,
  { label: string; hex: string; soft: string }
> = {
  teal: { label: "Veridian", hex: "#14b8a6", soft: "rgba(20, 184, 166, 0.16)" },
  blue: { label: "Cobalt Blue", hex: "#3b82f6", soft: "rgba(59, 130, 246, 0.16)" },
  indigo: { label: "Indigo", hex: "#6366f1", soft: "rgba(99, 102, 241, 0.16)" },
  emerald: { label: "Emerald", hex: "#10b981", soft: "rgba(16, 185, 129, 0.16)" },
  violet: { label: "Violet", hex: "#8b5cf6", soft: "rgba(139, 92, 246, 0.16)" },
  amber: { label: "Amber", hex: "#f59e0b", soft: "rgba(245, 158, 11, 0.16)" },
  rose: { label: "Rose", hex: "#f43f5e", soft: "rgba(244, 63, 94, 0.16)" },
};

export const WORKBENCH_THEMES: ReadonlyArray<{
  id: WorkbenchThemeId;
  label: string;
  description: string;
  bg: string;
  panel: string;
  border: string;
  isLight?: boolean;
}> = [
  {
    id: "midnight",
    label: "Midnight Graphite",
    description: "Machined charcoal workbench with quiet depth",
    bg: "#111417",
    panel: "#15191d",
    border: "#262c34",
  },
  {
    id: "obsidian",
    label: "Obsidian",
    description: "True OLED pitch-black contrast",
    bg: "#060708",
    panel: "#0c0d10",
    border: "#1d2026",
  },
  {
    id: "slate",
    label: "Slate Dusk",
    description: "Soft steel charcoal IDE theme",
    bg: "#131722",
    panel: "#191f2e",
    border: "#2a3349",
  },
  {
    id: "daylight",
    label: "Daylight Vellum",
    description: "Cool architectural light paper and carbon ink",
    bg: "#f6f8fa",
    panel: "#ffffff",
    border: "#d5dde5",
    isLight: true,
  },
];

export const DEFAULT_WORKBENCH_SETTINGS: WorkbenchSettings = {
  defaultLayout: "agent",
  defaultQueueMode: "followUp",
  autoOpenDiffOnProposal: true,
  showWelcomePrompts: true,
  autoSaveFiles: false,
  confirmBeforeExit: true,
  enableNotifications: true,
  defaultPreviewUrl: "http://localhost:3000",

  theme: "midnight",
  accent: "teal",
  density: "comfortable",
  uiFontSize: 13,
  reducedMotion: false,

  showThinkingTraces: true,
  showTokenUsage: true,
  ollamaHost: "http://127.0.0.1:11434",

  defaultRewindScope: "both",
  autoCheckpoints: true,

  editorFontSize: 13,
  editorTabSize: 2,
  editorWordWrap: "off",
  editorMinimap: true,
  editorLineNumbers: "on",

  terminalFontSize: 12,
  terminalCursorBlink: true,
  terminalCursorStyle: "block",
  terminalScrollback: 5000,

  sidebarWidth: 272,
  inspectorWidth: 460,
  bottomHeight: 210,
};

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function resolveEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Sandboxed environments may deny localStorage access
  }
  return null;
}

export function loadWorkbenchSettings(
  storage?: Pick<Storage, "getItem"> | null,
): WorkbenchSettings {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) {
    return { ...DEFAULT_WORKBENCH_SETTINGS };
  }
  try {
    const raw = store.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_WORKBENCH_SETTINGS };
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_WORKBENCH_SETTINGS };
    }

    const tabSize = parsed.editorTabSize === 4 ? 4 : 2;
    return {
      defaultLayout: resolveEnum(
        parsed.defaultLayout,
        ["agent", "ide", "review"] as const,
        DEFAULT_WORKBENCH_SETTINGS.defaultLayout,
      ),
      defaultQueueMode: resolveEnum(
        parsed.defaultQueueMode,
        ["followUp", "steer"] as const,
        DEFAULT_WORKBENCH_SETTINGS.defaultQueueMode,
      ),
      autoOpenDiffOnProposal:
        typeof parsed.autoOpenDiffOnProposal === "boolean"
          ? parsed.autoOpenDiffOnProposal
          : DEFAULT_WORKBENCH_SETTINGS.autoOpenDiffOnProposal,
      showWelcomePrompts:
        typeof parsed.showWelcomePrompts === "boolean"
          ? parsed.showWelcomePrompts
          : DEFAULT_WORKBENCH_SETTINGS.showWelcomePrompts,
      autoSaveFiles:
        typeof parsed.autoSaveFiles === "boolean"
          ? parsed.autoSaveFiles
          : DEFAULT_WORKBENCH_SETTINGS.autoSaveFiles,
      confirmBeforeExit:
        typeof parsed.confirmBeforeExit === "boolean"
          ? parsed.confirmBeforeExit
          : DEFAULT_WORKBENCH_SETTINGS.confirmBeforeExit,
      enableNotifications:
        typeof parsed.enableNotifications === "boolean"
          ? parsed.enableNotifications
          : DEFAULT_WORKBENCH_SETTINGS.enableNotifications,
      defaultPreviewUrl:
        typeof parsed.defaultPreviewUrl === "string" &&
        parsed.defaultPreviewUrl.trim()
          ? parsed.defaultPreviewUrl.trim()
          : DEFAULT_WORKBENCH_SETTINGS.defaultPreviewUrl,

      theme: resolveEnum(
        parsed.theme,
        ["midnight", "obsidian", "slate", "daylight"] as const,
        DEFAULT_WORKBENCH_SETTINGS.theme,
      ),
      accent: resolveEnum(
        parsed.accent,
        ["teal", "blue", "indigo", "emerald", "violet", "amber", "rose"] as const,
        DEFAULT_WORKBENCH_SETTINGS.accent,
      ),
      density: resolveEnum(
        parsed.density,
        ["compact", "comfortable", "spacious"] as const,
        DEFAULT_WORKBENCH_SETTINGS.density,
      ),
      uiFontSize: clampNumber(
        parsed.uiFontSize,
        12,
        15,
        DEFAULT_WORKBENCH_SETTINGS.uiFontSize,
      ),
      reducedMotion:
        typeof parsed.reducedMotion === "boolean"
          ? parsed.reducedMotion
          : DEFAULT_WORKBENCH_SETTINGS.reducedMotion,

      showThinkingTraces:
        typeof parsed.showThinkingTraces === "boolean"
          ? parsed.showThinkingTraces
          : DEFAULT_WORKBENCH_SETTINGS.showThinkingTraces,
      showTokenUsage:
        typeof parsed.showTokenUsage === "boolean"
          ? parsed.showTokenUsage
          : DEFAULT_WORKBENCH_SETTINGS.showTokenUsage,
      ollamaHost:
        typeof parsed.ollamaHost === "string" && parsed.ollamaHost.trim()
          ? parsed.ollamaHost.trim()
          : DEFAULT_WORKBENCH_SETTINGS.ollamaHost,

      defaultRewindScope: resolveEnum(
        parsed.defaultRewindScope,
        ["both", "conversation", "workspace"] as const,
        DEFAULT_WORKBENCH_SETTINGS.defaultRewindScope,
      ),
      autoCheckpoints:
        typeof parsed.autoCheckpoints === "boolean"
          ? parsed.autoCheckpoints
          : DEFAULT_WORKBENCH_SETTINGS.autoCheckpoints,

      editorFontSize: clampNumber(
        parsed.editorFontSize,
        11,
        18,
        DEFAULT_WORKBENCH_SETTINGS.editorFontSize,
      ),
      editorTabSize: tabSize,
      editorWordWrap: resolveEnum(
        parsed.editorWordWrap,
        ["on", "off"] as const,
        DEFAULT_WORKBENCH_SETTINGS.editorWordWrap,
      ),
      editorMinimap:
        typeof parsed.editorMinimap === "boolean"
          ? parsed.editorMinimap
          : DEFAULT_WORKBENCH_SETTINGS.editorMinimap,
      editorLineNumbers: resolveEnum(
        parsed.editorLineNumbers,
        ["on", "relative", "off"] as const,
        DEFAULT_WORKBENCH_SETTINGS.editorLineNumbers,
      ),

      terminalFontSize: clampNumber(
        parsed.terminalFontSize,
        10,
        18,
        DEFAULT_WORKBENCH_SETTINGS.terminalFontSize,
      ),
      terminalCursorBlink:
        typeof parsed.terminalCursorBlink === "boolean"
          ? parsed.terminalCursorBlink
          : DEFAULT_WORKBENCH_SETTINGS.terminalCursorBlink,
      terminalCursorStyle: resolveEnum(
        parsed.terminalCursorStyle,
        ["block", "bar", "underline"] as const,
        DEFAULT_WORKBENCH_SETTINGS.terminalCursorStyle,
      ),
      terminalScrollback: clampNumber(
        parsed.terminalScrollback,
        500,
        50000,
        DEFAULT_WORKBENCH_SETTINGS.terminalScrollback,
      ),

      sidebarWidth: clampNumber(
        parsed.sidebarWidth,
        180,
        640,
        DEFAULT_WORKBENCH_SETTINGS.sidebarWidth,
      ),
      inspectorWidth: clampNumber(
        parsed.inspectorWidth,
        240,
        960,
        DEFAULT_WORKBENCH_SETTINGS.inspectorWidth,
      ),
      bottomHeight: clampNumber(
        parsed.bottomHeight,
        100,
        600,
        DEFAULT_WORKBENCH_SETTINGS.bottomHeight,
      ),
    };
  } catch {
    return { ...DEFAULT_WORKBENCH_SETTINGS };
  }
}

export function saveWorkbenchSettings(
  settings: WorkbenchSettings,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return;
  try {
    store.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

export function applyAppearanceSettings(settings: WorkbenchSettings): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.setAttribute("data-theme", settings.theme);
  root.setAttribute("data-density", settings.density);
  root.setAttribute("data-reduced-motion", String(settings.reducedMotion));

  const accent = ACCENT_PALETTES[settings.accent] ?? ACCENT_PALETTES.blue;
  root.style.setProperty("--accent", accent.hex);
  root.style.setProperty("--accent-soft", accent.soft);
  root.style.setProperty("--ui-font-size", `${settings.uiFontSize}px`);
}

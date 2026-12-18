import type { LayoutPreset, RewindScope } from "./types";
import {
  applyThemeToDocument,
  migrateLegacyTheme,
  type ThemeAppearance,
  type ThemeBaseTint,
  type ThemeContrast,
} from "./theme-generator";

export type { ThemeAppearance, ThemeBaseTint, ThemeContrast };

export type SettingsCategoryId =
  | "general"
  | "appearance"
  | "models"
  | "security"
  | "environments"
  | "extensions"
  | "automations"
  | "daemon"
  | "advanced"
  | "editor"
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

  // Appearance (OKLCH generator + backward-compatible legacy theme field)
  appearance: ThemeAppearance;
  contrast: ThemeContrast;
  baseTint: ThemeBaseTint;
  theme: WorkbenchThemeId;
  accent: AccentColorId;
  customAccentHex?: string;
  density: UiDensity;
  uiFontSize: number;
  reducedMotion: boolean;

  // Models & Providers
  showThinkingTraces: boolean;
  showTokenUsage: boolean;
  ollamaHost: string;
  openaiCompatibleBaseUrl?: string;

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

  // Developer & Onboarding
  showDeveloperStatusBar: boolean;
  onboardingDismissed: boolean;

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
  teal: { label: "Veridian", hex: "#2dd4bf", soft: "rgba(45, 212, 191, 0.14)" },
  blue: { label: "Cobalt Blue", hex: "#60a5fa", soft: "rgba(96, 165, 250, 0.14)" },
  indigo: { label: "Indigo", hex: "#818cf8", soft: "rgba(129, 140, 248, 0.14)" },
  emerald: { label: "Emerald", hex: "#34d399", soft: "rgba(52, 211, 153, 0.14)" },
  violet: { label: "Violet", hex: "#a78bfa", soft: "rgba(167, 139, 250, 0.14)" },
  amber: { label: "Amber", hex: "#fbbf24", soft: "rgba(251, 191, 36, 0.14)" },
  rose: { label: "Rose", hex: "#fb7185", soft: "rgba(251, 113, 133, 0.14)" },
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

  appearance: "light",
  contrast: "standard",
  baseTint: "neutral",
  theme: "daylight",
  accent: "teal",
  density: "comfortable",
  uiFontSize: 13,
  reducedMotion: false,

  showThinkingTraces: false,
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

  showDeveloperStatusBar: false,
  onboardingDismissed: false,

  sidebarWidth: 260,
  inspectorWidth: 420,
  bottomHeight: 200,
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
    const resolvedTheme = resolveEnum(
      parsed.theme,
      ["midnight", "obsidian", "slate", "daylight"] as const,
      DEFAULT_WORKBENCH_SETTINGS.theme,
    );
    const migrated = migrateLegacyTheme(resolvedTheme);
    const resolvedAppearance = resolveEnum(
      parsed.appearance,
      ["system", "dark", "light"] as const,
      migrated.appearance,
    );
    const resolvedContrast = resolveEnum(
      parsed.contrast,
      ["standard", "high"] as const,
      migrated.contrast,
    );
    const resolvedBaseTint = resolveEnum(
      parsed.baseTint,
      ["neutral", "cool", "warm"] as const,
      migrated.baseTint,
    );
    const customAccentHex =
      typeof parsed.customAccentHex === "string" &&
      /^#[0-9a-f]{3,6}$/i.test(parsed.customAccentHex.trim())
        ? parsed.customAccentHex.trim()
        : undefined;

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

      appearance: resolvedAppearance,
      contrast: resolvedContrast,
      baseTint: resolvedBaseTint,
      theme: resolvedTheme,
      accent: resolveEnum(
        parsed.accent,
        ["teal", "blue", "indigo", "emerald", "violet", "amber", "rose"] as const,
        DEFAULT_WORKBENCH_SETTINGS.accent,
      ),
      ...(customAccentHex ? { customAccentHex } : {}),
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

      showDeveloperStatusBar:
        typeof parsed.showDeveloperStatusBar === "boolean"
          ? parsed.showDeveloperStatusBar
          : DEFAULT_WORKBENCH_SETTINGS.showDeveloperStatusBar,
      onboardingDismissed:
        typeof parsed.onboardingDismissed === "boolean"
          ? parsed.onboardingDismissed
          : DEFAULT_WORKBENCH_SETTINGS.onboardingDismissed,

      sidebarWidth: clampNumber(
        parsed.sidebarWidth,
        156,
        360,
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

export function resolveEffectiveThemeInput(settings: WorkbenchSettings) {
  const migrated = migrateLegacyTheme(settings.theme);
  const appearance: ThemeAppearance =
    settings.appearance === "system"
      ? "system"
      : settings.theme === "daylight" && settings.appearance === "dark"
        ? "light"
        : settings.appearance ?? migrated.appearance;
  const contrast: ThemeContrast =
    settings.contrast === "high" || settings.theme === "obsidian"
      ? "high"
      : migrated.contrast;
  const baseTint: ThemeBaseTint =
    settings.baseTint !== "neutral"
      ? settings.baseTint
      : migrated.baseTint;

  return {
    appearance,
    contrast,
    baseTint,
    accent: settings.customAccentHex || settings.accent,
    density: settings.density,
    uiScale: settings.uiFontSize / 13,
    reducedMotion: settings.reducedMotion,
    legacyTheme: settings.theme,
  };
}

export function applyAppearanceSettings(settings: WorkbenchSettings): void {
  if (typeof document === "undefined") return;
  const input = resolveEffectiveThemeInput(settings);
  applyThemeToDocument(input, document);
  document.documentElement.style.setProperty(
    "--ui-font-size",
    `${settings.uiFontSize}px`,
  );
}

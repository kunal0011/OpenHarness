/**
 * OKLCH Theme Generator for Braid Desktop (E08-S01).
 *
 * Generates Dark / Light / System × Accent × Standard / High Contrast palettes
 * in OKLCH perceptual color space, verifying WCAG 2.x contrast floors
 * (>= 4.5:1 text/accent on all surfaces, >= 3.0:1 non-text UI controls)
 * and migrating legacy static themes (midnight / obsidian / slate / daylight).
 */

export type ThemeAppearance = "system" | "dark" | "light";
export type ResolvedThemeMode = "dark" | "light";
export type ThemeContrast = "standard" | "high";
export type ThemeBaseTint = "neutral" | "cool" | "warm";
export type ThemeDensity = "comfortable" | "compact" | "spacious";
export type LegacyThemeId = "midnight" | "obsidian" | "slate" | "daylight";

export type AccentPresetId =
  | "teal"
  | "blue"
  | "indigo"
  | "emerald"
  | "violet"
  | "amber"
  | "rose";

export interface OklchColor {
  /** Perceptual lightness [0..1] */
  l: number;
  /** Chroma [0..0.4] */
  c: number;
  /** Hue in degrees [0..360) */
  h: number;
}

export interface ThemeGeneratorInput {
  appearance: ThemeAppearance;
  accent?: AccentPresetId | string;
  contrast?: ThemeContrast;
  baseTint?: ThemeBaseTint;
  density?: ThemeDensity;
  uiScale?: number;
  reducedMotion?: boolean;
  /** Legacy theme attribute kept synchronized for existing CSS/components */
  legacyTheme?: LegacyThemeId;
  /** Explicit override for deterministic SSR / unit tests */
  systemMode?: ResolvedThemeMode;
  /** Explicit override for prefers-contrast: more in SSR / unit tests */
  systemHighContrast?: boolean;
}

export interface GeneratedThemePalette {
  mode: ResolvedThemeMode;
  contrast: ThemeContrast;
  baseTint: ThemeBaseTint;
  density: "comfortable" | "compact";
  accentHex: string;
  tokens: Record<string, string>;
}

export const ACCENT_OKLCH_PRESETS: Record<
  AccentPresetId,
  { label: string; hue: number; chroma: number; darkHex: string; lightHex: string }
> = {
  teal: { label: "Veridian", hue: 175, chroma: 0.145, darkHex: "#2dd4bf", lightHex: "#0f766e" },
  blue: { label: "Cobalt Blue", hue: 256, chroma: 0.16, darkHex: "#60a5fa", lightHex: "#1d4ed8" },
  indigo: { label: "Indigo", hue: 274, chroma: 0.155, darkHex: "#818cf8", lightHex: "#4338ca" },
  emerald: { label: "Emerald", hue: 156, chroma: 0.15, darkHex: "#34d399", lightHex: "#047857" },
  violet: { label: "Violet", hue: 294, chroma: 0.16, darkHex: "#a78bfa", lightHex: "#6d28d9" },
  amber: { label: "Amber", hue: 78, chroma: 0.155, darkHex: "#fbbf24", lightHex: "#92400e" },
  rose: { label: "Rose", hue: 14, chroma: 0.175, darkHex: "#fb7185", lightHex: "#be123c" },
};

/* ==========================================================================
   Color Math: OKLCH <-> sRGB Hex & WCAG 2.x Relative Luminance
   ========================================================================== */

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function linearToSrgb(channel: number): number {
  const c = clamp01(channel);
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function srgbToLinear(channel: number): number {
  const c = clamp01(channel);
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

export function hexToRgb(hex: string): [number, number, number] {
  const cleaned = hex.trim().replace(/^#/, "");
  const expanded =
    cleaned.length === 3
      ? cleaned
          .split("")
          .map((ch) => ch + ch)
          .join("")
      : cleaned.slice(0, 6);
  const num = Number.parseInt(expanded, 16);
  if (Number.isNaN(num)) {
    return [0, 0, 0];
  }
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

/**
 * Convert OKLCH (L in [0..1], C >= 0, H in degrees) to sRGB hex with gamut
 * clipping along chroma (preserving lightness and hue as closely as possible).
 */
export function oklchToSrgbHex(l: number, c: number, h: number): string {
  const rad = (((h % 360) + 360) % 360) * (Math.PI / 180);
  const cosH = Math.cos(rad);
  const sinH = Math.sin(rad);

  const toLinearRgb = (chroma: number): [number, number, number] => {
    const a = chroma * cosH;
    const b = chroma * sinH;

    const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = l - 0.0894841775 * a - 1.291485548 * b;

    const l3 = l_ * l_ * l_;
    const m3 = m_ * m_ * m_;
    const s3 = s_ * s_ * s_;

    const r = +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
    const g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
    const bl = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;
    return [r, g, bl];
  };

  const inGamut = ([r, g, b]: [number, number, number]): boolean =>
    r >= -0.0005 && r <= 1.0005 && g >= -0.0005 && g <= 1.0005 && b >= -0.0005 && b <= 1.0005;

  let rgb = toLinearRgb(Math.max(0, c));
  if (!inGamut(rgb) && c > 0) {
    let low = 0;
    let high = c;
    for (let i = 0; i < 16; i += 1) {
      const mid = (low + high) / 2;
      const candidate = toLinearRgb(mid);
      if (inGamut(candidate)) {
        low = mid;
        rgb = candidate;
      } else {
        high = mid;
      }
    }
  }

  return rgbToHex(linearToSrgb(rgb[0]), linearToSrgb(rgb[1]), linearToSrgb(rgb[2]));
}

export function srgbHexToOklch(hex: string): OklchColor {
  const [r8, g8, b8] = hexToRgb(hex);
  const r = srgbToLinear(r8 / 255);
  const g = srgbToLinear(g8 / 255);
  const b = srgbToLinear(b8 / 255);

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

  const C = Math.hypot(A, B);
  const H = C < 1e-6 ? 0 : ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360;
  return { l: clamp01(L), c: C, h: H };
}

export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return (
    0.2126 * srgbToLinear(r / 255) +
    0.7152 * srgbToLinear(g / 255) +
    0.0722 * srgbToLinear(b / 255)
  );
}

export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Composite an `rgba(r, g, b, a)` or `#hex` foreground over a solid `#hex` background.
 */
export function compositeOverHex(fgColor: string, bgHex: string): string {
  const trimmed = fgColor.trim();
  if (trimmed.startsWith("#")) {
    return trimmed;
  }
  const rgbaMatch = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i,
  );
  if (!rgbaMatch) {
    return bgHex;
  }
  const r = Number(rgbaMatch[1]);
  const g = Number(rgbaMatch[2]);
  const b = Number(rgbaMatch[3]);
  const a = rgbaMatch[4] === undefined ? 1 : clamp01(Number(rgbaMatch[4]));
  const [br, bg, bb] = hexToRgb(bgHex);
  const outR = (r * a + br * (1 - a)) / 255;
  const outG = (g * a + bg * (1 - a)) / 255;
  const outB = (b * a + bb * (1 - a)) / 255;
  return rgbToHex(outR, outG, outB);
}

/**
 * Adjust OKLCH lightness so the resulting sRGB hex meets `minRatio` contrast
 * against every surface in `surfaces`.
 */
export function ensureOklchContrast(
  color: OklchColor,
  surfaces: readonly string[],
  minRatio: number,
  mode: ResolvedThemeMode,
): string {
  const meets = (hex: string) =>
    surfaces.every((surface) => contrastRatio(hex, surface) >= minRatio);

  const initialHex = oklchToSrgbHex(color.l, color.c, color.h);
  if (meets(initialHex)) {
    return initialHex;
  }

  let low = mode === "dark" ? color.l : 0;
  let high = mode === "dark" ? 1 : color.l;
  let bestHex = oklchToSrgbHex(mode === "dark" ? 0.98 : 0.12, color.c * 0.5, color.h);

  for (let i = 0; i < 20; i += 1) {
    const mid = (low + high) / 2;
    const candidate = oklchToSrgbHex(mid, color.c, color.h);
    if (meets(candidate)) {
      bestHex = candidate;
      if (mode === "dark") {
        high = mid;
      } else {
        low = mid;
      }
    } else if (mode === "dark") {
      low = mid;
    } else {
      high = mid;
    }
  }
  return bestHex;
}

/* ==========================================================================
   Legacy Theme Migration & System Detection
   ========================================================================== */

export function migrateLegacyTheme(theme: string | undefined | null): {
  appearance: ThemeAppearance;
  contrast: ThemeContrast;
  baseTint: ThemeBaseTint;
} {
  switch (theme) {
    case "daylight":
    case "light":
      return { appearance: "light", contrast: "standard", baseTint: "neutral" };
    case "obsidian":
      return { appearance: "dark", contrast: "high", baseTint: "neutral" };
    case "slate":
      return { appearance: "dark", contrast: "standard", baseTint: "cool" };
    case "system":
      return { appearance: "system", contrast: "standard", baseTint: "neutral" };
    case "midnight":
    case "dark":
    default:
      return { appearance: "dark", contrast: "standard", baseTint: "neutral" };
  }
}

export function detectSystemThemeMode(): ResolvedThemeMode {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

export function detectSystemHighContrast(): boolean {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-contrast: more)").matches;
  }
  return false;
}

function resolveAccentHex(
  accentInput: string | undefined,
  mode: ResolvedThemeMode,
  contrast: ThemeContrast,
  surfaces: readonly string[],
): string {
  const minRatio = contrast === "high" ? 5.5 : 4.5;
  const presetKey = (accentInput ?? "teal") as AccentPresetId;
  const preset = ACCENT_OKLCH_PRESETS[presetKey];

  if (preset) {
    const baseHex = mode === "dark" ? preset.darkHex : preset.lightHex;
    const oklch = srgbHexToOklch(baseHex);
    return ensureOklchContrast(oklch, surfaces, minRatio, mode);
  }

  if (typeof accentInput === "string" && /^#[0-9a-f]{3,6}$/i.test(accentInput.trim())) {
    const oklch = srgbHexToOklch(accentInput.trim());
    return ensureOklchContrast(
      { l: mode === "dark" ? Math.max(0.72, oklch.l) : Math.min(0.52, oklch.l), c: Math.max(0.08, oklch.c), h: oklch.h },
      surfaces,
      minRatio,
      mode,
    );
  }

  const fallback = ACCENT_OKLCH_PRESETS.teal;
  return ensureOklchContrast(
    srgbHexToOklch(mode === "dark" ? fallback.darkHex : fallback.lightHex),
    surfaces,
    minRatio,
    mode,
  );
}

/* ==========================================================================
   OKLCH Palette Generator
   ========================================================================== */

export function generateThemePalette(input: ThemeGeneratorInput): GeneratedThemePalette {
  const systemMode = input.systemMode ?? detectSystemThemeMode();
  const mode: ResolvedThemeMode =
    input.appearance === "system" ? systemMode : input.appearance;

  const systemHC = input.systemHighContrast ?? detectSystemHighContrast();
  const contrast: ThemeContrast =
    input.contrast === "high" || systemHC ? "high" : "standard";

  const baseTint: ThemeBaseTint = input.baseTint ?? "neutral";
  const density: "comfortable" | "compact" =
    input.density === "compact" ? "compact" : "comfortable";

  // Base hue/chroma subtly tinted for cool (slate) or warm variants
  const tintHue = baseTint === "cool" ? 255 : baseTint === "warm" ? 65 : 260;
  const tintChroma = baseTint === "neutral" ? 0.004 : 0.016;

  // Calibrated surface ladder (exact spec defaults for neutral standard, OKLCH-derived for tints/HC)
  let bgApp: string;
  let bgSurface: string;
  let bgRaised: string;
  let bgCode: string;

  if (mode === "dark") {
    if (baseTint === "neutral" && contrast === "standard") {
      bgApp = "#0e0f11";
      bgSurface = "#141518";
      bgRaised = "#1b1d21";
      bgCode = "#0a0b0d";
    } else if (contrast === "high") {
      bgApp = oklchToSrgbHex(0.135, tintChroma, tintHue);
      bgSurface = oklchToSrgbHex(0.165, tintChroma, tintHue);
      bgRaised = oklchToSrgbHex(0.205, tintChroma * 1.15, tintHue);
      bgCode = oklchToSrgbHex(0.105, tintChroma, tintHue);
    } else {
      bgApp = oklchToSrgbHex(0.175, tintChroma, tintHue);
      bgSurface = oklchToSrgbHex(0.205, tintChroma * 1.1, tintHue);
      bgRaised = oklchToSrgbHex(0.242, tintChroma * 1.25, tintHue);
      bgCode = oklchToSrgbHex(0.145, tintChroma, tintHue);
    }
  } else {
    if (baseTint === "neutral" && contrast === "standard") {
      bgApp = "#fafafa";
      bgSurface = "#f4f4f5";
      bgRaised = "#ffffff";
      bgCode = "#f4f4f5";
    } else if (contrast === "high") {
      bgApp = "#ffffff";
      bgSurface = oklchToSrgbHex(0.962, tintChroma * 0.5, tintHue);
      bgRaised = "#ffffff";
      bgCode = oklchToSrgbHex(0.952, tintChroma * 0.6, tintHue);
    } else {
      bgApp = oklchToSrgbHex(0.985, tintChroma * 0.45, tintHue);
      bgSurface = oklchToSrgbHex(0.964, tintChroma * 0.6, tintHue);
      bgRaised = "#ffffff";
      bgCode = oklchToSrgbHex(0.96, tintChroma * 0.6, tintHue);
    }
  }

  const allSurfaces = [bgApp, bgSurface, bgRaised, bgCode] as const;

  // Text hierarchy guaranteed >= 4.5:1 (or >= 7.0:1 / 5.5:1 in high contrast)
  const text1 =
    mode === "dark"
      ? contrast === "high"
        ? "#f7f8fa"
        : "#ecedef"
      : contrast === "high"
        ? "#09090b"
        : "#18181b";

  const text2 =
    mode === "dark"
      ? contrast === "high"
        ? ensureOklchContrast({ l: 0.85, c: 0.008, h: tintHue }, allSurfaces, 9.0, "dark")
        : "#a1a5ad"
      : contrast === "high"
        ? ensureOklchContrast({ l: 0.28, c: 0.008, h: tintHue }, allSurfaces, 9.0, "light")
        : "#52525b";

  const text3 =
    mode === "dark"
      ? contrast === "high"
        ? ensureOklchContrast({ l: 0.76, c: 0.01, h: tintHue }, allSurfaces, 7.0, "dark")
        : ensureOklchContrast(srgbHexToOklch("#8b9099"), allSurfaces, 4.5, "dark")
      : contrast === "high"
        ? ensureOklchContrast({ l: 0.39, c: 0.01, h: tintHue }, allSurfaces, 7.0, "light")
        : ensureOklchContrast(srgbHexToOklch("#64646e"), allSurfaces, 4.5, "light");

  // Primary button (neutral high contrast — fixes 2.49:1 Send button!)
  const primaryBg =
    mode === "dark"
      ? contrast === "high"
        ? "#ffffff"
        : "#ecedef"
      : contrast === "high"
        ? "#09090b"
        : "#18181b";
  const primaryFg = mode === "dark" ? bgApp : bgApp;
  const primaryBgHover =
    mode === "dark"
      ? contrast === "high"
        ? "#e5e7eb"
        : "#d8dade"
      : "#27272a";

  // Accent & semantic colors
  const accent = resolveAccentHex(input.accent, mode, contrast, allSurfaces);
  const semanticFloor = contrast === "high" ? 5.5 : 4.5;

  const success = ensureOklchContrast(
    srgbHexToOklch(mode === "dark" ? "#3fb950" : "#1a7f37"),
    allSurfaces,
    semanticFloor,
    mode,
  );
  const warn = ensureOklchContrast(
    srgbHexToOklch(mode === "dark" ? "#d29922" : "#8a5a00"),
    allSurfaces,
    semanticFloor,
    mode,
  );
  const danger = ensureOklchContrast(
    srgbHexToOklch(mode === "dark" ? "#f85149" : "#cf222e"),
    allSurfaces,
    semanticFloor,
    mode,
  );

  // Non-text UI control border guaranteed >= 3.0:1 against all surfaces
  const borderControl = ensureOklchContrast(
    { l: mode === "dark" ? 0.54 : 0.52, c: 0.01, h: tintHue },
    allSurfaces,
    contrast === "high" ? 4.5 : 3.0,
    mode,
  );

  const border =
    mode === "dark"
      ? contrast === "high"
        ? "rgba(255, 255, 255, 0.22)"
        : "rgba(255, 255, 255, 0.07)"
      : contrast === "high"
        ? "rgba(0, 0, 0, 0.22)"
        : "rgba(0, 0, 0, 0.08)";

  const borderStrong =
    mode === "dark"
      ? contrast === "high"
        ? "rgba(255, 255, 255, 0.42)"
        : "rgba(255, 255, 255, 0.14)"
      : contrast === "high"
        ? "rgba(0, 0, 0, 0.44)"
        : "rgba(0, 0, 0, 0.14)";

  const bgHover =
    mode === "dark"
      ? contrast === "high"
        ? "rgba(255, 255, 255, 0.08)"
        : "rgba(255, 255, 255, 0.05)"
      : contrast === "high"
        ? "rgba(0, 0, 0, 0.07)"
        : "rgba(0, 0, 0, 0.04)";

  const bgActive =
    mode === "dark"
      ? contrast === "high"
        ? "rgba(255, 255, 255, 0.13)"
        : "rgba(255, 255, 255, 0.08)"
      : contrast === "high"
        ? "rgba(0, 0, 0, 0.12)"
        : "rgba(0, 0, 0, 0.07)";

  const accentSoftPct = mode === "dark" ? "14%" : "10%";
  const diffTintPct = mode === "dark" ? "14%" : "12%";

  const tokens: Record<string, string> = {
    "--bg-app": bgApp,
    "--bg-surface": bgSurface,
    "--bg-raised": bgRaised,
    "--bg-code": bgCode,
    "--bg-hover": bgHover,
    "--bg-active": bgActive,
    "--border": border,
    "--border-strong": borderStrong,
    "--border-control": borderControl,
    "--scrim": mode === "dark" ? "rgba(0, 0, 0, 0.6)" : "rgba(0, 0, 0, 0.2)",
    "--progress-dot-idle":
      mode === "dark" ? "rgba(255, 255, 255, 0.34)" : "rgba(24, 24, 27, 0.28)",

    "--text-1": text1,
    "--text-2": text2,
    "--text-3": text3,

    "--primary-bg": primaryBg,
    "--primary-fg": primaryFg,
    "--primary-bg-hover": primaryBgHover,

    "--accent": accent,
    "--accent-soft": `color-mix(in oklab, ${accent} ${accentSoftPct}, transparent)`,
    "--accent-border": `color-mix(in oklab, ${accent} 40%, transparent)`,
    "--accent-fg": accent,
    "--accent-hover":
      mode === "dark"
        ? `color-mix(in oklab, ${accent} 84%, white)`
        : `color-mix(in oklab, ${accent} 84%, black)`,
    "--focus-ring": accent,

    "--success": success,
    "--success-fg": success,
    "--warn": warn,
    "--warn-fg": warn,
    "--danger": danger,
    "--danger-fg": danger,
    "--diff-add-bg": `color-mix(in oklab, ${success} ${diffTintPct}, transparent)`,
    "--diff-del-bg": `color-mix(in oklab, ${danger} ${diffTintPct}, transparent)`,

    "--shadow-sm":
      mode === "dark"
        ? "0 1px 2px rgba(0, 0, 0, 0.24)"
        : "0 1px 2px rgba(0, 0, 0, 0.06)",
    "--shadow-md":
      mode === "dark"
        ? "0 8px 24px rgba(0, 0, 0, 0.38)"
        : "0 8px 24px rgba(0, 0, 0, 0.08), 0 1px 3px rgba(0, 0, 0, 0.04)",
    "--shadow-popover":
      mode === "dark"
        ? "0 12px 32px rgba(0, 0, 0, 0.5), 0 0 0 1px var(--border)"
        : "0 12px 32px rgba(0, 0, 0, 0.12), 0 0 0 1px var(--border)",

    "--scrollbar-thumb":
      mode === "dark"
        ? contrast === "high"
          ? "rgba(255, 255, 255, 0.38)"
          : "rgba(236, 237, 239, 0.2)"
        : contrast === "high"
          ? "rgba(9, 9, 11, 0.42)"
          : "rgba(24, 24, 27, 0.22)",
    "--scrollbar-thumb-hover":
      mode === "dark"
        ? contrast === "high"
          ? "rgba(255, 255, 255, 0.56)"
          : "rgba(236, 237, 239, 0.34)"
        : contrast === "high"
          ? "rgba(9, 9, 11, 0.6)"
          : "rgba(24, 24, 27, 0.38)",

    // Backward-compatible aliases
    "--bg-chrome": bgSurface,
    "--bg-base": bgApp,
    "--bg-panel": bgSurface,
    "--bg-elevated": bgRaised,
    "--border-subtle": border,
    "--separator-border": border,
    "--focus-border": borderStrong,
    "--text-primary": text1,
    "--text-secondary": text2,
    "--text-muted": text3,
    "--bg-user-msg": bgRaised,
    "--surface-highlight": bgHover,
    "--backdrop-scrim": mode === "dark" ? "rgba(0, 0, 0, 0.6)" : "rgba(0, 0, 0, 0.2)",
  };

  if (typeof input.uiScale === "number" && Number.isFinite(input.uiScale)) {
    const clampedScale = Math.max(0.85, Math.min(1.5, input.uiScale));
    tokens["--ui-scale"] = String(Number(clampedScale.toFixed(3)));
  }

  return {
    mode,
    contrast,
    baseTint,
    density,
    accentHex: accent,
    tokens,
  };
}

/**
 * Apply the generated OKLCH theme directly to `document.documentElement`.
 * Safe to invoke before first React render to prevent FOUC.
 */
export function applyThemeToDocument(
  input: ThemeGeneratorInput,
  targetDoc?: Document,
): GeneratedThemePalette {
  const palette = generateThemePalette(input);
  const doc = targetDoc ?? (typeof document !== "undefined" ? document : undefined);
  if (!doc) {
    return palette;
  }

  const root = doc.documentElement;
  root.setAttribute("data-appearance", input.appearance);
  root.setAttribute("data-resolved-theme", palette.mode);
  root.setAttribute("data-contrast", palette.contrast);
  root.setAttribute("data-density", input.density ?? palette.density);
  root.setAttribute("data-base-tint", palette.baseTint);
  if (input.legacyTheme) {
    root.setAttribute("data-theme", input.legacyTheme);
  } else {
    root.setAttribute("data-theme", palette.mode === "light" ? "daylight" : "midnight");
  }
  if (typeof input.reducedMotion === "boolean") {
    root.setAttribute("data-reduced-motion", String(input.reducedMotion));
  }
  root.style.colorScheme = palette.mode;

  for (const [token, value] of Object.entries(palette.tokens)) {
    root.style.setProperty(token, value);
  }

  return palette;
}

/**
 * Subscribe to OS `prefers-color-scheme` and `prefers-contrast` changes and
 * re-apply theme tokens live. Returns a cleanup disposer.
 */
export function watchSystemThemeChanges(
  getInput: () => ThemeGeneratorInput,
  onApplied?: (palette: GeneratedThemePalette) => void,
): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }

  const colorSchemeMql = window.matchMedia("(prefers-color-scheme: light)");
  const contrastMql = window.matchMedia("(prefers-contrast: more)");

  const handler = () => {
    const applied = applyThemeToDocument(getInput());
    onApplied?.(applied);
  };

  colorSchemeMql.addEventListener?.("change", handler);
  contrastMql.addEventListener?.("change", handler);

  return () => {
    colorSchemeMql.removeEventListener?.("change", handler);
    contrastMql.removeEventListener?.("change", handler);
  };
}

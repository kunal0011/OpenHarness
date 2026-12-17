import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FolderOpen, Sparkles } from "lucide-react";
import {
  ACCENT_OKLCH_PRESETS,
  applyThemeToDocument,
  compositeOverHex,
  contrastRatio,
  generateThemePalette,
  migrateLegacyTheme,
  type AccentPresetId,
  type ResolvedThemeMode,
  type ThemeContrast,
} from "../lib/theme-generator";
import {
  DEFAULT_WORKBENCH_SETTINGS,
  loadWorkbenchSettings,
  SETTINGS_STORAGE_KEY,
} from "../lib/settings-store";
import { Icon, IconButton } from "../components/Icon";
import { EmptyState } from "../components/EmptyState";
import {
  DEFAULT_TOAST_DURATION_MS,
  Toast,
  ToastViewport,
} from "../components/Toast";
import { HarnessLogo } from "../components/HarnessLogo";

const DESKTOP_ROOT = resolve(import.meta.dir, "../..");
const STYLES_CSS_PATH = resolve(DESKTOP_ROOT, "src/styles.css");
const TOKENS_CSS_PATH = resolve(DESKTOP_ROOT, "src/styles/tokens.css");
const INDEX_HTML_PATH = resolve(DESKTOP_ROOT, "index.html");
const STYLELINT_RC_PATH = resolve(DESKTOP_ROOT, ".stylelintrc.json");

const SURFACE_TOKENS = ["--bg-app", "--bg-surface", "--bg-raised", "--bg-code"] as const;
const TEXT_TOKENS = ["--text-1", "--text-2", "--text-3"] as const;
const SEMANTIC_FG_TOKENS = ["--accent", "--success", "--warn", "--danger"] as const;
const NON_TEXT_UI_TOKENS = [
  "--focus-ring",
  "--border-control",
  "--accent",
  "--success",
  "--warn",
  "--danger",
] as const;

describe("OKLCH Design System — Automated WCAG AA Contrast Suite (E08-S01/S02)", () => {
  const modes: readonly ResolvedThemeMode[] = ["dark", "light"];
  const contrasts: readonly ThemeContrast[] = ["standard", "high"];
  const accents: readonly (AccentPresetId | string)[] = [
    ...(Object.keys(ACCENT_OKLCH_PRESETS) as AccentPresetId[]),
    "#14b8a6",
    "#ff00aa",
    "#0044ff",
  ];

  test("all text & semantic foreground tokens meet >= 4.5:1 WCAG AA across Dark/Light × Standard/High × all accents", () => {
    for (const mode of modes) {
      for (const contrast of contrasts) {
        for (const accent of accents) {
          const palette = generateThemePalette({
            appearance: mode,
            contrast,
            accent,
          });
          const textMin = contrast === "high" ? 7.0 : 4.5;
          const semanticMin = contrast === "high" ? 5.5 : 4.5;

          for (const surfaceKey of SURFACE_TOKENS) {
            const bg = palette.tokens[surfaceKey]!;
            for (const fgKey of TEXT_TOKENS) {
              const fg = palette.tokens[fgKey]!;
              const ratio = contrastRatio(fg, bg);
              expect(
                ratio,
                `${mode}/${contrast}/${accent}: ${fgKey} (${fg}) on ${surfaceKey} (${bg}) = ${ratio.toFixed(2)}`,
              ).toBeGreaterThanOrEqual(textMin);
            }
            for (const fgKey of SEMANTIC_FG_TOKENS) {
              const fg = palette.tokens[fgKey]!;
              const ratio = contrastRatio(fg, bg);
              expect(
                ratio,
                `${mode}/${contrast}/${accent}: ${fgKey} (${fg}) on ${surfaceKey} (${bg}) = ${ratio.toFixed(2)}`,
              ).toBeGreaterThanOrEqual(semanticMin);
            }
          }
        }
      }
    }
  });

  test("neutral primary action button (--primary-fg on --primary-bg) fixes 2.49:1 Send failure (>= 12:1)", () => {
    for (const mode of modes) {
      for (const contrast of contrasts) {
        const palette = generateThemePalette({ appearance: mode, contrast });
        const fg = palette.tokens["--primary-fg"]!;
        const bg = palette.tokens["--primary-bg"]!;
        const bgHover = palette.tokens["--primary-bg-hover"]!;
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(12.0);
        expect(contrastRatio(fg, bgHover)).toBeGreaterThanOrEqual(10.0);
      }
    }
  });

  test("all non-text UI tokens (focus ring, control borders, status indicators) meet >= 3.0:1 across all surfaces", () => {
    for (const mode of modes) {
      for (const contrast of contrasts) {
        const palette = generateThemePalette({ appearance: mode, contrast });
        const uiMin = contrast === "high" ? 4.5 : 3.0;
        for (const surfaceKey of SURFACE_TOKENS) {
          const bg = palette.tokens[surfaceKey]!;
          for (const uiKey of NON_TEXT_UI_TOKENS) {
            const raw = palette.tokens[uiKey]!;
            const resolved = compositeOverHex(raw, bg);
            const ratio = contrastRatio(resolved, bg);
            expect(
              ratio,
              `${mode}/${contrast}: ${uiKey} (${raw}) on ${surfaceKey} (${bg}) = ${ratio.toFixed(2)}`,
            ).toBeGreaterThanOrEqual(uiMin);
          }
        }
        if (contrast === "high") {
          const strongBorder = compositeOverHex(
            palette.tokens["--border-strong"]!,
            palette.tokens["--bg-app"]!,
          );
          expect(
            contrastRatio(strongBorder, palette.tokens["--bg-app"]!),
          ).toBeGreaterThanOrEqual(3.0);
        }
      }
    }
  });

  test("system appearance & prefers-contrast: more escalate accurately", () => {
    const sysLight = generateThemePalette({
      appearance: "system",
      systemMode: "light",
      systemHighContrast: false,
    });
    expect(sysLight.mode).toBe("light");
    expect(sysLight.contrast).toBe("standard");

    const sysDarkHC = generateThemePalette({
      appearance: "system",
      systemMode: "dark",
      systemHighContrast: true,
    });
    expect(sysDarkHC.mode).toBe("dark");
    expect(sysDarkHC.contrast).toBe("high");
  });

  test("legacy themes (midnight/obsidian/slate/daylight) migrate cleanly in theme-generator & settings-store", () => {
    expect(migrateLegacyTheme("midnight")).toEqual({
      appearance: "dark",
      contrast: "standard",
      baseTint: "neutral",
    });
    expect(migrateLegacyTheme("obsidian")).toEqual({
      appearance: "dark",
      contrast: "high",
      baseTint: "neutral",
    });
    expect(migrateLegacyTheme("slate")).toEqual({
      appearance: "dark",
      contrast: "standard",
      baseTint: "cool",
    });
    expect(migrateLegacyTheme("daylight")).toEqual({
      appearance: "light",
      contrast: "standard",
      baseTint: "neutral",
    });

    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null };

    mem.set(SETTINGS_STORAGE_KEY, JSON.stringify({ theme: "obsidian" }));
    const fromObsidian = loadWorkbenchSettings(storage);
    expect(fromObsidian.appearance).toBe("dark");
    expect(fromObsidian.contrast).toBe("high");

    mem.set(SETTINGS_STORAGE_KEY, JSON.stringify({ theme: "daylight" }));
    const fromDaylight = loadWorkbenchSettings(storage);
    expect(fromDaylight.appearance).toBe("light");
    expect(fromDaylight.contrast).toBe("standard");

    mem.set(SETTINGS_STORAGE_KEY, JSON.stringify({ theme: "slate" }));
    const fromSlate = loadWorkbenchSettings(storage);
    expect(fromSlate.appearance).toBe("dark");
    expect(fromSlate.baseTint).toBe("cool");
  });

  test("applyThemeToDocument sets semantic attributes and CSS custom properties cleanly", () => {
    const attrs = new Map<string, string>();
    const props = new Map<string, string>();
    const mockDoc = {
      documentElement: {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        style: {
          colorScheme: "",
          setProperty: (k: string, v: string) => props.set(k, v),
        },
      },
    } as unknown as Document;

    const applied = applyThemeToDocument(
      {
        appearance: "light",
        accent: "indigo",
        contrast: "high",
        density: "compact",
        uiScale: 1.1,
        reducedMotion: true,
      },
      mockDoc,
    );

    expect(applied.mode).toBe("light");
    expect(attrs.get("data-appearance")).toBe("light");
    expect(attrs.get("data-resolved-theme")).toBe("light");
    expect(attrs.get("data-contrast")).toBe("high");
    expect(attrs.get("data-density")).toBe("compact");
    expect(attrs.get("data-reduced-motion")).toBe("true");
    expect(props.get("--primary-bg")).toBe("#09090b");
    expect(props.get("--primary-fg")).toBe("#ffffff");
    expect(props.get("--ui-scale")).toBe("1.1");
    expect(DEFAULT_WORKBENCH_SETTINGS.appearance).toBe("light");
  });
});

describe("CSS Token Hygiene & Stylelint Enforcement (E08-S02)", () => {
  test("styles.css contains 0 raw hex literals, <= 6 token font-sizes, and <= 4 (+ full/0) border-radii", () => {
    const css = readFileSync(STYLES_CSS_PATH, "utf8");

    // 1. Zero raw hex literals anywhere in styles.css
    const hexMatches = [...css.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]);
    expect(hexMatches).toEqual([]);

    // 2. <= 6 distinct font-size values, all token variables, zero raw px / half-pixels
    const fontSizes = [
      ...new Set([...css.matchAll(/font-size\s*:\s*([^;]+)/g)].map((m) => m[1]!.trim())),
    ];
    expect(fontSizes.length).toBeLessThanOrEqual(6);
    for (const fs of fontSizes) {
      expect(fs).toMatch(/^var\(--type-(display|title|body|ui|meta|code)\)$/);
    }

    // 3. <= 4 distinct token border-radius values (+ 0, 50%, inherit)
    const radii = [
      ...new Set([...css.matchAll(/border-radius\s*:\s*([^;]+)/g)].map((m) => m[1]!.trim())),
    ];
    const allowedRadii = new Set([
      "var(--r-sm)",
      "var(--r-md)",
      "var(--r-lg)",
      "var(--r-full)",
      "0",
      "50%",
      "inherit",
    ]);
    for (const r of radii) {
      expect(allowedRadii.has(r), `Unexpected border-radius: ${r}`).toBe(true);
    }

    // 4. Required accessibility, breakpoints, and Wave 2 component selectors exist
    expect(css).toContain(":focus-visible");
    expect(css).toContain("outline: 2px solid var(--accent)");
    expect(css).toContain("prefers-reduced-motion: reduce");
    expect(css).toContain("forced-colors: active");
    expect(css).toContain("@media (max-width: 1279px)");
    expect(css).toContain("@media (max-width: 959px)");
    expect(css).toContain("@media (max-width: 719px)");
    for (const cls of [
      ".turn-block",
      ".thinking-block",
      ".approval-card",
      ".command-card",
      ".thread-row",
      ".empty-state",
      ".toast-viewport",
      ".toast-item",
    ]) {
      expect(css).toContain(cls);
    }
  });

  test("tokens.css declares full semantic ladder, 6 type tokens, 4 radii, 7 spacing steps, density modes & .stylelintrc.json exists", () => {
    const tokensCss = readFileSync(TOKENS_CSS_PATH, "utf8");
    for (const token of [
      "--bg-app:",
      "--bg-surface:",
      "--bg-raised:",
      "--bg-code:",
      "--bg-hover:",
      "--bg-active:",
      "--border:",
      "--border-strong:",
      "--text-1:",
      "--text-2:",
      "--text-3:",
      "--primary-bg:",
      "--primary-fg:",
      "--accent:",
      "--success:",
      "--warn:",
      "--danger:",
      "--diff-add-bg:",
      "--diff-del-bg:",
      "--scrim:",
      "--shadow-popover:",
      "--type-display:",
      "--type-title:",
      "--type-body:",
      "--type-ui:",
      "--type-meta:",
      "--type-code:",
      "--r-sm:",
      "--r-md:",
      "--r-lg:",
      "--r-full:",
      "--s-1:",
      "--s-7:",
      "--motion-fast:",
      "--motion-base:",
      "--motion-slow:",
      'data-density="comfortable"',
      'data-density="compact"',
    ]) {
      expect(tokensCss).toContain(token);
    }

    expect(existsSync(STYLELINT_RC_PATH)).toBe(true);
    const stylelintCfg = JSON.parse(readFileSync(STYLELINT_RC_PATH, "utf8")) as {
      rules: Record<string, unknown>;
    };
    expect(stylelintCfg.rules["color-no-hex"]).toBe(true);
    expect(stylelintCfg.rules["scale-unlimited/declaration-strict-value"]).toBeDefined();
  });
});

describe("Shared Primitives (Icon, EmptyState, Toast) & Relative Electron Assets (E08-S03/S04)", () => {
  test("Icon renders Lucide with strokeWidth=1.5 and IconButton enforces aria-label & tooltip", () => {
    const iconHtml = renderToStaticMarkup(
      React.createElement(Icon, { icon: Sparkles }),
    );
    expect(iconHtml).toContain('stroke-width="1.5"');
    expect(iconHtml).toContain('width="16"');
    expect(iconHtml).toContain('aria-hidden="true"');

    const metaIconHtml = renderToStaticMarkup(
      React.createElement(Icon, { icon: Sparkles, size: "meta" }),
    );
    expect(metaIconHtml).toContain('width="14"');

    const btnHtml = renderToStaticMarkup(
      React.createElement(IconButton, {
        icon: FolderOpen,
        label: "Open project",
        onClick: () => {},
      }),
    );
    expect(btnHtml).toContain('aria-label="Open project"');
    expect(btnHtml).toContain('title="Open project"');
    expect(btnHtml).toContain("icon-btn");
  });

  test("EmptyState renders icon, concise sentence, and optional single CTA", () => {
    const html = renderToStaticMarkup(
      React.createElement(EmptyState, {
        icon: FolderOpen,
        message: "No changes in this thread yet.",
        actionLabel: "Open files",
        onAction: () => {},
      }),
    );
    expect(html).toContain("empty-state");
    expect(html).toContain("No changes in this thread yet.");
    expect(html).toContain("Open files");
  });

  test("Toast & ToastViewport render role=status / role=alert with dismiss button and 4s default", () => {
    expect(DEFAULT_TOAST_DURATION_MS).toBe(4000);

    const statusHtml = renderToStaticMarkup(
      React.createElement(Toast, {
        toast: { id: "t1", title: "Saved file", message: "src/app.ts", tone: "success" },
        onDismiss: () => {},
      }),
    );
    expect(statusHtml).toContain('role="status"');
    expect(statusHtml).toContain("Saved file");
    expect(statusHtml).toContain('aria-label="Dismiss notification"');

    const viewportHtml = renderToStaticMarkup(
      React.createElement(ToastViewport, {
        toasts: [
          { id: "t2", title: "Write failed", tone: "danger" },
        ],
        onDismiss: () => {},
      }),
    );
    expect(viewportHtml).toContain("toast-viewport");
    expect(viewportHtml).toContain('role="alert"');
    expect(viewportHtml).toContain("Write failed");
  });

  test("Electron file:// relative asset paths exist and use ./ prefix", () => {
    const braidLogoHtml = renderToStaticMarkup(
      React.createElement(HarnessLogo, { variant: "app", size: 32 }),
    );
    expect(braidLogoHtml).toContain('src="./braid-logo.png"');
    expect(braidLogoHtml).not.toContain('src="/braid-logo.png"');

    const harnessLogoHtml = renderToStaticMarkup(
      React.createElement(HarnessLogo, { variant: "app", asset: "harness", size: 32 }),
    );
    expect(harnessLogoHtml).toContain('src="./harness-logo.png"');
    expect(harnessLogoHtml).not.toContain('src="/harness-logo.png"');

    const indexHtml = readFileSync(INDEX_HTML_PATH, "utf8");
    expect(indexHtml).toContain('href="./favicon.png"');
    expect(indexHtml).not.toContain('href="/favicon.png"');

    expect(existsSync(resolve(DESKTOP_ROOT, "public/braid-logo.png"))).toBe(true);
    expect(existsSync(resolve(DESKTOP_ROOT, "public/harness-logo.png"))).toBe(true);
    expect(existsSync(resolve(DESKTOP_ROOT, "public/favicon.png"))).toBe(true);
  });
});

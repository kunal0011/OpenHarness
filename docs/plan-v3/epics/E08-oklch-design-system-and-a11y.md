# Epic E08 — Flagship OKLCH Design System, Token Hygiene & Accessibility

> **Phase:** Phase 3 — Flagship Desktop Design System, Simplification & Responsiveness  
> **Priorities Covered:** `P0`, `P1`  
> **Story Count:** 4 (`V3-E08-S01` .. `V3-E08-S04`)  
> **Estimated Effort:** 2× `M`, 2× `S`  
> **Prerequisites:** `E03` (mirages removed), `E05` (TurnBlock/ThinkingBlock/ApprovalCard markup structure)  
> **Exit Gate:** OKLCH token generator (`Dark`/`Light`/`System` × `accent` × `Standard`/`High` contrast) replaces 4 static dark themes; `styles.css` contains 0 raw hex literals outside token files, `≤ 6` font sizes, and `≤ 4` (+ full) radii enforced by `stylelint`; automated relative-luminance tests verify **all** text token pairs `≥ 4.5:1` (fixing Send `2.49:1` & `--text-muted` `4.05:1`); full WCAG 2.2 focus, ARIA landmark, live-region, reduced-motion, and `forced-colors` compliance; shared `EmptyState` & `Toast` primitives; relative `./` Electron assets verified.

---

## 1. Objective & Out-of-Scope

### Objective
Establish the clean, accessible, Linear/Raycast-caliber visual foundation for Braid Desktop (`apps/desktop`) before stripping chrome and restructuring panes in `E09`—solving every measured color-contrast failure (`04` §2), typography/radius sprawl, and raw CSS drift.

### Out-of-Scope
- Chrome layout removal (`ActivityBar`, `TitleBar`, `Sidebar`, `Inspector`, `SettingsView`, responsive breakpoints) — covered in `E09` using the tokens and primitives built here.

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `04-§4.2`, `04-§4.3`, `04-§4.4`, `04-§4.7`, `04-§9` Steps 1, 7 | `P1` | 4 static themes where 3 are near-identical darks (`midnight`/`obsidian`/`slate` + `daylight`); `--ui-scale` doesn't cleanly drive a 6-step integer scale; missing comfortable/compact `data-density` tokens & elevated hairline ladder. | `apps/desktop/src/styles.css:1-120` | `V3-E08-S01` |
| `04-§2`, `04-§8`, `04-§10`, `AUD-P1-05` (WCAG/CSS part) | `P0` | Send button `#fff` on `#14b8a6` fails WCAG AA at **2.49:1**; `--text-muted #707a86` on `--bg-panel #15191d` fails at **4.05:1**; `styles.css` (4,212 lines) has **15 font sizes** (w/ half-pixels), **11 radii**, and **55 raw hex literals** with zero lint guard. | `apps/desktop/src/styles.css:6-15, 633-638` | `V3-E08-S02` |
| `04-§4.5`, `04-§4.6`, `04-§8` | `P1` | Inconsistent `:focus-visible` outlines, missing roving tabindex in sidebar/tabs/menus, unthrottled live regions, Lucide 2px heavy strokes & button `transform: scale` bounce, incomplete `forced-colors` on new turn cards. | `apps/desktop/src/styles.css:4029`; `apps/desktop/src/components/*` | `V3-E08-S03` |
| `04-§6` (`Toast`, `EmptyState`), `04-§3.5`, `AGENTS.md` | `P1` | Ad-hoc inline banners and competing empty states instead of one single reusable `EmptyState` and auto-dismiss `Toast`; must keep `./braid-logo.png` & `./harness-logo.png` relative paths working in Electron `file://` builds. | `apps/desktop/src/App.tsx`; `apps/desktop/public/braid-logo.png` | `V3-E08-S04` |

---

## 3. Technical Architecture & Contracts

### 3.1 OKLCH Semantic Token Matrix (`apps/desktop/src/styles/tokens.css` `[NEW]`)
- **Surfaces:** `--bg-app` (`#0E0F11` dark / `#FAFAFA` light), `--bg-surface` (`#141518` / `#F4F4F5`), `--bg-raised` (`#1B1D21` / `#FFFFFF`), `--bg-code` (`#0A0B0D` / `#F4F4F5`), `--bg-hover`, `--bg-active`, `--border`, `--border-strong`, `--scrim`, `--shadow-popover`.
- **Text & Primary Actions:** `--text-1` (`#ECEDEF` / `#18181B` ~16–17:1), `--text-2` (`#A1A5AD` / `#52525B` ~7.4–7.7:1), `--text-3` (`#8B9099` / `#6A6A73` `>= 4.5:1` verified), `--primary-bg` / `--primary-fg` (`#ECEDEF` on `#0E0F11` dark = **16.4:1**, `#18181B` on `#FAFAFA` light = **17.0:1** — fixes Send `2.49:1`!).
- **Restrained Accent & Semantics:** `--accent` (`#2DD4BF` dark `9.8:1` / `#0F766E` light `5.5:1`, user-tunable hue), `--accent-soft`, `--success`, `--warn`, `--danger`, `--diff-add-bg`, `--diff-del-bg`. Accent is strictly restricted to focus ring, links, running indicators, `"needs input"` dot, active tab underline, and toggles.
- **Typography Scale (6 integer sizes only):** `--type-display` (`24/32`), `--type-title` (`16/24`), `--type-body` (`14/22`), `--type-ui` (`13/20`), `--type-meta` (`12/16`), `--type-code` (`13/20 mono`), scaled proportionally by `--ui-scale` (`0.9 | 1 | 1.1 | 1.25`).
- **Spacing & Radius:** 4px spacing ladder (`--s-1: 4px` .. `--s-7: 48px`), 4 radii (`--r-sm: 4px`, `--r-md: 6px`, `--r-lg: 12px`, `--r-full: 9999px`), 3 control heights (`--h-sm: 24px`, `--h-md: 28px`, `--h-lg: 32px`).

---

## 4. Atomic Stories

### `V3-E08-S01`: OKLCH Theme Generator, Semantic Tokens, Type/Radius/Spacing Scales & Density Modes
- **User Story:** As a user customizing Braid Desktop's look, I want crisp Dark, Light, and System themes generated in OKLCH with selectable accent colors, High Contrast mode, and Comfortable/Compact density without 4 near-identical themes.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `04-§4.1`..`4.7`, `04-§9` Steps 1 & 7
- **Dependencies:** None
- **Exact Files Touched:**
  - `apps/desktop/src/styles/tokens.css` `[NEW]`
  - `apps/desktop/src/lib/theme-generator.ts` `[NEW]`
  - `apps/desktop/src/lib/settings-store.ts` `[EXISTING]`
  - `apps/desktop/src/styles.css` `[EXISTING]`
  - `apps/desktop/src/main.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `apps/desktop/src/styles/tokens.css` declaring the full semantic token ladder, 6 integer type classes/tokens, 4 radii, 4px spacing variables, `data-density="comfortable" | "compact"`, and temporary deprecation aliases (`--bg-panel -> --bg-surface`, `--text-muted -> --text-3`) during `styles.css` migration.
  2. Create `apps/desktop/src/lib/theme-generator.ts` computing OKLCH theme variables from `{ appearance: "system" | "dark" | "light", accentHueOrHex, contrast: "standard" | "high" }` (including automatic `prefers-contrast: more` escalation and subtle warm/cool base tint migration for legacy `midnight`/`obsidian`/`slate`/`daylight` settings).
  3. Wire `applyThemeToDocument()` on boot and preference change inside `main.tsx` / `settings-store.ts`.
- **Pitfalls & Invariants:** Preserve `--type-body` floor at `13px` even in `compact` density (`04-§4.7`). Migrate stored `"midnight"` / `"obsidian"` / `"slate"` preferences gracefully to `"dark"` (+ `"high"` contrast for `"obsidian"`).
- **Testable Acceptance Criteria:**
  - Setting `appearance: "light" | "dark" | "system"` with custom accent or `contrast: "high"` updates document CSS variables cleanly without flash of unstyled content.
  - Legacy `midnight`/`obsidian`/`slate`/`daylight` settings migrate cleanly on startup.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E08-S02`: Codemod `styles.css` (0 Raw Hex, 6 Type Sizes, 4 Radii) + `stylelint` & WCAG AA Contrast Test Suite
- **User Story:** As a maintainer and visually impaired user, I want every color, font size, and radius across `styles.css` locked to design tokens, fixing the Send button (`2.49:1`) and muted text (`4.05:1`) contrast failures permanently via automated CI checks.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `04-§2`, `04-§4.2`, `04-§8`, `04-§10`, `AUD-P1-05`
- **Dependencies:** `V3-E08-S01`
- **Exact Files Touched:**
  - `apps/desktop/src/styles.css` `[EXISTING]`
  - `apps/desktop/.stylelintrc.json` `[NEW]`
  - `apps/desktop/src/__tests__/contrast-tokens.test.ts` `[NEW]`
  - `apps/desktop/package.json` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Refactor `apps/desktop/src/styles.css`: replace all 55 raw hex literals with semantic `var(--...)` tokens, collapse all 15 font sizes (removing half-pixels `10.5`, `11.5`, `12.5`, `13.5` and sub-12px sizes) to the 6 `--type-*` tokens, collapse all 11 border-radius values to the 4 `--r-*` tokens (`+ 0 / 50%`), and fix primary Send/Approve button contrast (`--primary-bg` / `--primary-fg` = `16.4:1`).
  2. Add `apps/desktop/.stylelintrc.json` (`declaration-strict-value` enforcing tokens for `color`, `background-color`, `border-color`, `font-size`, `border-radius` outside `tokens.css`) and `lint:css` script in `apps/desktop/package.json`.
  3. Create `apps/desktop/src/__tests__/contrast-tokens.test.ts`: compute WCAG 2.x relative luminance across generated Dark/Light × Standard/High Contrast palettes and assert every `(text, surface)` pair `>= 4.5:1` and non-text UI border/focus pairs `>= 3.0:1`.
- **Pitfalls & Invariants:** Ensure `color-mix(in oklch, ...)` rules still resolve crisp hairline borders in Chromium/Electron 35 (`styles.css`). Remove old teal accent overuse (`04-§3.11`).
- **Testable Acceptance Criteria:**
  - `contrast-tokens.test.ts` passes with all pairs `>= 4.5:1` (text) and `>= 3.0:1` (UI) across Dark, Light, and High Contrast.
  - `styles.css` contains 0 raw hex literals outside token declarations, `<= 6` distinct font sizes, and `<= 4` distinct border-radius values (`+ full/0`).
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop build`

### `V3-E08-S03`: Accessibility Hardening, Focus Management, ARIA Landmarks, `1.5px` Icons & Calm Motion
- **User Story:** As a keyboard or screen-reader user, I want clear `:focus-visible` rings, logical roving tabindex navigation, proper ARIA landmarks/live regions, non-bouncing native motion, and Lucide `1.5px` stroke consistency across the app.
- **Severity & Size:** `P1` | `S`
- **Source Gap IDs:** `04-§4.5`, `04-§4.6`, `04-§8`
- **Dependencies:** `V3-E08-S02`
- **Exact Files Touched:**
  - `apps/desktop/src/styles.css` `[EXISTING]`
  - `apps/desktop/src/components/Icon.tsx` `[NEW]`
  - `apps/desktop/src/components/Sidebar.tsx` `[EXISTING]`
  - `apps/desktop/src/components/AgentChatPane.tsx` `[EXISTING]`
  - `apps/desktop/src/components/ApprovalCard.tsx` `[NEW in V3-E05-S02]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create a thin `<Icon>` wrapper (`apps/desktop/src/components/Icon.tsx`) standardizing Lucide `strokeWidth={1.5}` and `16px` (`14px` in chips/meta), auditing every icon-only button for `aria-label`, tooltip, and `>= 24x24` hit targets (`>= 4px` gaps).
  2. Standardize `:focus-visible` (`2px solid var(--accent)`, `outline-offset: 2px`), roving tabindex in `Sidebar` list, tab strips, and popovers, plus `Esc` innermost-layer dismissal returning focus cleanly to invoker.
  3. Add strict semantic landmarks (`<nav>` sidebar, `<main role="log" aria-live="polite">` throttled to completed paragraphs, `<aside>` inspector, `region` terminal) + single `aria-live="assertive"` announcement slot dedicated strictly to approval prompts.
  4. Replace `transform: scale(...)` button bounces with `--motion-fast` (`120ms`), `--motion-base` (`180ms`), `--motion-slow` (`240ms`), extending `prefers-reduced-motion` and `forced-colors` (`CanvasText`, `Highlight`, `ButtonBorder`) across all new components.
- **Pitfalls & Invariants:** Never fire screen-reader `aria-live` announcements on individual `text-delta` tokens (announce only on settled paragraphs / TurnHeader state / approvals).
- **Testable Acceptance Criteria:**
  - Full keyboard traversal of Sidebar -> Composer -> Inspector -> ApprovalCard works without mouse input, with visible focus rings on every stop.
  - All icon buttons measure `>= 24×24px`; reduced-motion zeros transition durations cleanly.
- **Verification Commands:**
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E08-S04`: Shared `EmptyState` & `Toast` Primitives + Relative Electron `file://` Asset Guard
- **User Story:** As a user, I want clean non-blocking toasts for background completions/errors, a single calm empty state primitive per view, and guaranteed app logo rendering in both Vite dev and packaged Electron `file://` builds.
- **Severity & Size:** `P1` | `S`
- **Source Gap IDs:** `04-§3.5`, `04-§6`, `AGENTS.md`
- **Dependencies:** `V3-E08-S01`
- **Exact Files Touched:**
  - `apps/desktop/src/components/EmptyState.tsx` `[NEW]`
  - `apps/desktop/src/components/Toast.tsx` `[NEW]`
  - `apps/desktop/src/components/HarnessLogo.tsx` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `apps/desktop/src/components/EmptyState.tsx` (16px icon `text-3`, single concise sentence `text-2`, optional single CTA button) enforcing the "never more than one per screen" pattern.
  2. Create `apps/desktop/src/components/Toast.tsx` (bottom-center, `--r-lg`, `--shadow-popover`, 4s auto-dismiss + dismiss button, screen-reader `role="status"`).
  3. Audit `HarnessLogo.tsx` and image usages across `apps/desktop` to assert `./braid-logo.png`, `./harness-logo.png`, and `./favicon.png` use relative `./` paths cleanly (`AGENTS.md`).
- **Pitfalls & Invariants:** Keep `file://` Electron asset resolution verified against `apps/desktop/dist/` after `vite build`.
- **Testable Acceptance Criteria:**
  - `bun run --cwd apps/desktop build` produces relative `./` asset references in `dist/index.html` and JS bundles (0 broken leading `/braid-logo.png` absolute asset URLs).
  - `Toast` auto-dismisses after 4s and respects pause-on-hover + `Esc`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

---

## 5. Epic Exit Gate Checklist
- [ ] OKLCH theme generator supports Dark / Light / System × Accent × Standard/High Contrast.
- [ ] Zero raw hex literals in `styles.css`; `<= 6` font sizes; `<= 4` (+ full) radii; `stylelint` passing.
- [ ] Automated WCAG AA contrast test passes `>= 4.5:1` across all token pairs (fixing Send `2.49:1` & muted `4.05:1`).
- [ ] Focus rings, ARIA landmarks, `1.5px` icons, `reduced-motion`, `forced-colors`, `Toast`, `EmptyState`, and relative `./` assets verified.

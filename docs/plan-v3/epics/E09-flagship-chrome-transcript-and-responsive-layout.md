# Epic E09 — Flagship Chrome Simplification, Transcript De-Emphasis & Responsive Layout

> **Phase:** Phase 3 — Flagship Desktop Design System, Simplification & Responsiveness  
> **Priorities Covered:** `P1`  
> **Story Count:** 5 (`V3-E09-S01` .. `V3-E09-S05`)  
> **Estimated Effort:** 4× `M`, 1× `S`  
> **Prerequisites:** `E08` (OKLCH tokens, WCAG AA contrast, `Toast`, `EmptyState`), `E05` (`TurnBlock`, `ThinkingBlock`, `ApprovalCard`), `E07` (`CommandCard`, `PtyHost`)  
> **Exit Gate:** Default Welcome screen drops from ~40 controls & 3 empty states to `<= 15` controls & `1` empty state with Inspector and Terminal closed; `ActivityBar`, `ProjectThreadStrip`, and default `StatusBar` are removed; `TitleBar` shrinks `13 -> 4` controls; every fact (`branch`, `dirty`, `model`, `access`, `connection`) appears in **exactly one place**; transcript uses Shiki highlighting, virtualization, calm collapsed tool/thought rows, and aligned `760px` column; `SettingsView` is restructured into 9 clean sections; 100% of removed chrome actions live in `⌘K`; responsive layout passes at `1440px`, `1024px`, `800px`, `720×600`, and `200%` zoom (min window `560×480`).

---

## 1. Objective & Out-of-Scope

### Objective
Execute `04-design-system-ux.md` §3, §5–§10 step-by-step to transform Braid Desktop from a cluttered ~40-control IDE-clone into a calm, content-first flagship desktop application matching Claude Desktop, OpenAI Codex, Antigravity, and Linear.

### Out-of-Scope
- Turn-dot checkpoint rewind backend semantics & `FileHistory` (`E13-S01` & `E13-S02`).
- Rich `@symbol`/`@git`/`@diagnostics` backend indexing (`E12-S02`).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `04-§0` (#1), `04-§2`, `04-§3.5`, `04-§3.10`, `04-§9` Step 2 | `P1` | Welcome shows ~40 controls + 3 simultaneous empty states (Hero, Diff, Terminal) + permanent `StatusBar` + green daemon URL pill in TitleBar. | `apps/desktop/src/App.tsx:2447-2875`; `apps/desktop/src/components/TitleBar.tsx:52-308`; `apps/desktop/src/components/StatusBar.tsx:18-83` | `V3-E09-S01` |
| `04-§3.1`, `04-§3.2`, `04-§3.3`, `04-§3.4`, `04-§3.8`, `04-§6`, `04-§9` Step 5 | `P1` | Redundant `ActivityBar` (48px, 7 icons) & `ProjectThreadStrip`; 13-control `TitleBar`; wrapping 2-line sidebar rows w/ meaningless grey dots & counts; bloated `ThreadHeader`; permanent Inspector tabs + `WorkingSetBar` duplication; missing inline comment-to-steer on diffs/artifacts. | `apps/desktop/src/components/ActivityBar.tsx:23-93`; `ProjectThreadStrip.tsx`; `TitleBar.tsx:52-308`; `Sidebar.tsx:1-483`; `RightCodePane.tsx`; `WorkingSetBar.tsx`; `DiffViewer.tsx`; `CanvasHost.tsx` | `V3-E09-S02` |
| `04-§3.6`, `04-§3.7`, `04-§7`, `04-§9` Steps 3–4, `AUD-P1-05` | `P1` | Misaligned `785px` transcript vs `1100px` composer; loud labels/borders/dividers & raw JSON/zod errors in chat; missing Shiki code highlighting & virtualized list (`Virtuoso`); 7 separate composer pickers instead of combined `Model·Effort`, `Access`, conditional Environment/Context/Queue controls. | `apps/desktop/src/components/AgentChatPane.tsx:416-581`; `ToolActivityGroup.tsx`; `SmartComposer.tsx:1-458`; `PlanProgressCard.tsx` | `V3-E09-S03` |
| `04-§6` (`SettingsView`, `CommandPalette`), `04-§10` | `P1` | Monolithic 1,395-line `SettingsView.tsx` (249 classNames); removed chrome controls need clean 100% keyboard discovery in `CommandPalette` (`⌘K`). | `apps/desktop/src/components/SettingsView.tsx:1-1395`; `apps/desktop/src/components/CommandPalette.tsx` | `V3-E09-S04` |
| `04-§5.2`, `04-§9` Step 6, `04-§10` | `P1` | `0` width `@media` queries; Allotment `minSizes` sum to `1,004–1,124px`; `BrowserWindow` `minWidth: 1024, minHeight: 680` breaks narrow/200% zoom; zero automated responsive screenshot gates. | `apps/desktop/electron/main.ts:731-732`; `apps/desktop/src/App.tsx:2447-2457, 2748-2756`; `apps/desktop/src/styles.css` | `V3-E09-S05` |

---

## 3. Atomic Stories

### `V3-E09-S01`: Default Layout Reset, Calm Welcome Screen (`≤ 15` Controls / `1` Empty State) & Fact Deduplication
- **User Story:** As a user opening Braid Desktop, I want a calm, distraction-free Welcome screen showing only my thread list, a centered composer, and 3 repo-aware starter prompts—without empty diff/terminal panes or duplicate status bars competing for attention.
- **Severity & Size:** `P1` | `S`
- **Source Gap IDs:** `04-§0` (#1), `04-§2`, `04-§3.5`, `04-§3.10`, `04-§9` Step 2
- **Dependencies:** `V3-E08-S04`
- **Exact Files Touched:**
  - `apps/desktop/src/App.tsx` `[EXISTING]`
  - `apps/desktop/src/components/AgentChatPane.tsx` `[EXISTING]`
  - `apps/desktop/src/components/StatusBar.tsx` `[EXISTING]`
  - `apps/desktop/src/components/TitleBar.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Set initial UI defaults on launch: right Inspector closed, bottom Terminal dock closed (opens on `⌘J` or `CommandCard` *"Open in terminal"*), `StatusBar` hidden by default (enabled only in Settings → Advanced developer mode, showing non-healthy disconnect dot, background task count, and terminal trigger when active).
  2. Simplify Welcome (`AgentChatPane.tsx` when `turns.length === 0`): centered composer above 3 repo-aware suggestions (e.g., uncommitted change review) + subtle 24px Braid mark & one-line `"What should we build in <repo>?"` greeting; remove competing hero marketing copy, static shortcut chips, and duplicate empty states.
  3. Hide daemon URL pill (`127.0.0.1:18790`) from `TitleBar.tsx` (show an amber/red indicator only when disconnected/reconnecting).
- **Pitfalls & Invariants:** Auto-open Inspector on first diff/artifact generated in a turn (respecting `"Auto-open inspector on changes"` setting), never auto-closing if the user opened it intentionally.
- **Testable Acceptance Criteria:**
  - Welcome screen DOM query counts `<= 15` visible interactive controls and exactly `1` empty state.
  - Inspector and Terminal panes are unmounted/closed on initial welcome boot.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E09-S02`: Chrome Restructure — Remove `ActivityBar`/`ProjectThreadStrip`, Simplify `TitleBar`/`Sidebar`/`Inspector` & Comment-to-Steer
- **User Story:** As a user navigating projects and reviewing changes, I want an uncluttered 3-region workspace where status lives on single-line thread rows, the breadcrumb shows `project / branch ● / thread`, Inspector tabs appear only when content exists, and I can leave inline comments on diffs/artifacts to steer the agent.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `04-§3.1`..`3.4`, `04-§3.8`, `04-§6`, `04-§9` Step 5
- **Dependencies:** `V3-E09-S01`, `V3-E08-S03`
- **Exact Files Touched:**
  - `apps/desktop/src/components/ActivityBar.tsx` `[DELETE]`
  - `apps/desktop/src/components/ProjectThreadStrip.tsx` `[DELETE]`
  - `apps/desktop/src/components/ThreadRow.tsx` `[NEW]`
  - `apps/desktop/src/components/TitleBar.tsx` `[EXISTING]`
  - `apps/desktop/src/components/Sidebar.tsx` `[EXISTING]`
  - `apps/desktop/src/components/AgentInboxView.tsx` `[EXISTING]`
  - `apps/desktop/src/components/RightCodePane.tsx` `[EXISTING]`
  - `apps/desktop/src/components/WorkingSetBar.tsx` `[EXISTING]`
  - `apps/desktop/src/components/DiffViewer.tsx` `[EXISTING]`
  - `apps/desktop/src/components/CanvasHost.tsx` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Remove `ActivityBar.tsx` & `ProjectThreadStrip.tsx` cleanly from `App.tsx` (freeing `48px` width and 8 tab stops).
  2. Simplify `TitleBar.tsx` (`40px` draggable region) to 4 core controls: `[Sidebar ⌘B]`, unified `[project ▾ / branch ● / thread]` breadcrumb, centered `⌘K` search trigger (`280–360px`), and `[Inspector ⌘⌥B]`. Remove `AgentChatPane`'s redundant `ThreadHeader` path/New/Worktree buttons (showing a compact `worktree: name` chip *only* for active worktree threads).
  3. Extract `ThreadRow.tsx` (`32px`, single-line ellipsis, `status` glyph slot—spinner/accent-dot/3s-check/red-dot—hover relative time & `...` menu for pin/rename/archive) and fold Inbox (only visible when non-empty), Projects (`Today`/`Yesterday`/`Earlier` buckets when `> 10` threads), Automations (collapsed footer section), and Settings gear (`⌘,`) into `Sidebar.tsx` (making `AgentInboxView` a lightweight Inbox helper or merging it in `E13-S05`).
  4. Convert `RightCodePane.tsx` to context-driven `Inspector` (`36px` tabs: `Changes` w/ badge when `> 0`, `Files`, `Preview` when URL active, `Artifacts`), fold `WorkingSetBar.tsx` into `Changes` tab header + compact `"N files changed · Review"` composer chip, remove old `Checkpoints` tab (history icon in Changes header + turn-dot popover in `E13-S02`), and add inline `"Ask Braid to change this"` comment-to-steer hooks on `DiffViewer.tsx` and `CanvasHost.tsx`.
- **Pitfalls & Invariants:** Ensure `App.tsx` removes all stale references to `ActivityBar` and `ProjectThreadStrip` (`rg ActivityBar apps/desktop` = 0). Preserve Explorer (`FileExplorer`) & Git (`GitPanel`) inside `Inspector` `Files` / `Changes` workflows so zero capabilities are lost.
- **Testable Acceptance Criteria:**
  - TitleBar contains strictly 4 top-level interactive regions; branch + dirty status renders in one place (`TitleBar` breadcrumb + tooltip/Changes tab).
  - Hovering a diff line in `DiffViewer` exposes inline comment-to-steer that populates/submits a scoped steer/prompt referencing `path:line`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E09-S03`: Transcript De-Emphasis, Shiki Code Highlighting, Virtualized List & Consolidated `SmartComposer`
- **User Story:** As a user reading long coding sessions, I want clean prose answers aligned at `760px` with Shiki syntax-highlighted code blocks, smooth virtualized scrolling, quiet collapsed tool/thought summaries, and a simple 3-control composer with `Steer` / `Queue` while running.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `04-§3.6`, `04-§3.7`, `04-§7`, `04-§9` Steps 3–4, `AUD-P1-05`
- **Dependencies:** `V3-E05-S03`, `V3-E08-S02`, `V3-E09-S02`
- **Exact Files Touched:**
  - `apps/desktop/src/components/AgentChatPane.tsx` `[EXISTING]`
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW in V3-E05-S02]`
  - `apps/desktop/src/components/ToolActivityGroup.tsx` `[EXISTING]`
  - `apps/desktop/src/components/PlanProgressCard.tsx` `[EXISTING]`
  - `apps/desktop/src/components/SmartComposer.tsx` `[EXISTING]`
  - `apps/desktop/src/components/PopoverMenu.tsx` `[EXISTING]`
  - `apps/desktop/package.json` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. De-emphasize transcript chrome (`04-§7`): remove `"You"`/`"Braid"` labels, left accent borders, horizontal dividers (`24px` spacing rhythm), and default per-turn token counters (`"Turn details"` moved to hover menu); format tool groups as quiet `text-3` `13px` humanized lines (`"Read 3 files, ran 1 command"`); render self-recovered tool retries cleanly as `warn` `"retried"` tags inside expanded groups rather than alarming red cards; enforce single `--content-max: 760px` on both transcript and composer.
  2. Integrate lazy-loaded **Shiki** syntax highlighting (matching active Dark/Light theme, `28px` minimal code-block header w/ language label + hover copy icon) and **windowed/virtualized turn rendering** (`@tanstack/react-virtual` or `virtuoso` compatible with `ResizeObserver` sticky bottom scroll from `E05-S03`).
  3. Consolidate `SmartComposer.tsx` (`04-§3.7`): combine Model + Effort into one friendly picker (`[Model · Medium ▾]`), combine Plan/Act + Approval Mode into `[Access ▾]` (`Ask first`, `Auto-edit`, `Full access` danger-tinted), show `[Environment ▾]` only before first message of a new thread, hide context meter until `>= 50%` (amber `>= 80%`, click triggers compact), and replace idle `FollowUp` toggle with active-turn inline `Queue (↵)` / `Steer now (⌘↵)` + `Stop (■)` controls.
- **Pitfalls & Invariants:** Load Shiki grammars lazily (`shiki/bundle/web` or dynamic language chunking) so desktop startup stays snappy (`<100ms` JS parse) and offline `file://` bundles include needed WASM/JS without CDN fetches (`AGENTS.md` sandbox/offline safety).
- **Testable Acceptance Criteria:**
  - Collapsed default transcript displays zero raw JSON args, token counts, or red Zod validation blobs.
  - Fenced TypeScript/Rust/Bash code blocks render syntax-highlighted with hover copy button in both Dark and Light themes.
  - 200-turn synthetic session scrolls at 60fps via virtualization with working sticky bottom autoscroll.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E09-S04`: Restructure 9-Section `SettingsView` & Promote Universal `CommandPalette` (`⌘K`)
- **User Story:** As a user adjusting app preferences or triggering power actions, I want Settings organized into a clean 9-section dialog/route and every hidden or removed chrome action immediately reachable via `⌘K`.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `04-§6` (`SettingsView`, `CommandPalette`), `04-§10`
- **Dependencies:** `V3-E09-S02`, `V3-E08-S01`
- **Exact Files Touched:**
  - `apps/desktop/src/components/SettingsView.tsx` `[EXISTING]`
  - `apps/desktop/src/components/CommandPalette.tsx` `[EXISTING]`
  - `apps/desktop/src/components/MarketplaceView.tsx` `[EXISTING]`
  - `apps/desktop/src/components/SpacesView.tsx` `[EXISTING]`
  - `apps/desktop/src/components/AutomationsView.tsx` `[EXISTING]`
  - `apps/desktop/src/__tests__/command-palette-coverage.test.ts` `[NEW]`
- **Step-by-Step Code Changes:**
  1. Refactor `SettingsView.tsx` (1,395 lines -> modular section panels) into a clean left-nav modal/route (`24px` titles, `13px` section headers, `28px` right-aligned controls) with 9 sections: **General**, **Appearance** (System/Dark/Light, Accent, Contrast, Density, Text scale), **Models & Providers**, **Access & Approvals**, **Environments (Spaces)**, **Extensions (Marketplace/Skills/MCP)**, **Automations**, **Connection (Daemon URL)**, and **Advanced** (Developer Status Bar, Daemon Logs, Auto-open Inspector toggle).
  2. Re-home `MarketplaceView`, `SpacesView`, and `AutomationsView` cleanly under Settings (`Extensions`, `Environments`, `Automations`) and direct `⌘K` actions.
  3. Upgrade `CommandPalette.tsx` (`640px` wide, `60vh` max) grouped into *Threads*, *Files*, *Commands*, *Views*, and *Settings*, guaranteeing 100% action coverage for every removed TitleBar/ActivityBar control (*Open Code*, *Open Preview*, *Focus Review `⌘⇧↵`*, *Toggle Terminal `⌘J`*, *Toggle Inspector `⌘⌥B`*, *Reset Layout*, *Open Marketplace/Spaces/Automations/Logs*, *Shortcuts Help*).
  4. Write `command-palette-coverage.test.ts` asserting every registered workbench action ID has a `⌘K` palette entry.
- **Pitfalls & Invariants:** Preserve clean `Esc` close restoring focus to previously focused control (`V3-E08-S03`).
- **Testable Acceptance Criteria:**
  - `command-palette-coverage.test.ts` passes with 100% coverage of removed TitleBar/ActivityBar actions in `⌘K`.
  - All 9 Settings sections render cleanly at `800px` and `1440px` without horizontal overflow.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E09-S05`: Responsive Breakpoints (`1280`/`960`/`720`), Allotment Snap, `560×480` Min Window & Visual Diff Gate
- **User Story:** As a user tiling Braid side-by-side on a laptop or increasing UI scale to `200%`, I want panes to collapse and overlay gracefully down to `720×600` (and `560×480` window floor) with zero horizontal clipping.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `04-§5.2`, `04-§9` Step 6, `04-§10`
- **Dependencies:** `V3-E09-S02`, `V3-E09-S03`, `V3-E09-S04`
- **Exact Files Touched:**
  - `apps/desktop/electron/main.ts` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
  - `apps/desktop/src/styles.css` `[EXISTING]`
  - `apps/desktop/src/components/SmartComposer.tsx` `[EXISTING]`
  - `apps/desktop/src/components/TitleBar.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Lower Electron `BrowserWindow` constraints in `apps/desktop/electron/main.ts:731-732` from `1024×680` to `minWidth: 560, minHeight: 480`.
  2. Update Allotment pane constraints (`App.tsx:2447-2457, 2748-2756`): sidebar `minSize: 220` (`max 360`), center `minSize: 420` (`360` in Focus Review `⌘⇧↵`), inspector `minSize: 360`; enable `snap` collapse/expand on sidebar & inspector and persist pane widths per layout state (`conversation` vs `review` vs `focus_review`).
  3. Add width media/ResizeObserver breakpoints (`04-§5.2`):
     - `W >= 1280` (Wide): sidebar + transcript + inspector side-by-side.
     - `960 <= W < 1280` (Medium): opening inspector auto-collapses sidebar (restoring on close).
     - `720 <= W < 960` (Compact): slide-over `--scrim` overlay sidebar (closes on select/`Esc`), full-pane inspector with `"← Thread"` back button (optional 50/50 manual drag), `16px` gutters.
     - `W < 720` (Narrow / `200%` zoom): single column, compact titlebar thread title only, composer pickers collapse behind `"..."` options popover.
  4. Execute Playwright/Electron visual screenshot verification across **Welcome**, **Conversation**, and **Review** states at `1440×900`, `1024×768`, `800×640`, and `720×600` (and `200%` scale) asserting zero horizontal scrollbars or clipped composer controls.
- **Pitfalls & Invariants:** Guard medium-breakpoint auto-collapse against infinite React state loops when Allotment fires resize events during collapse animation.
- **Testable Acceptance Criteria:**
  - App renders without horizontal overflow and keeps `SmartComposer` 100% visible/clickable at `720×600` and `200%` UI scale.
  - Opening Inspector at `1024px` automatically collapses Sidebar without manual intervention.
  - Packaged Electron build launches at `minWidth: 560, minHeight: 480`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

---

## 5. Epic Exit Gate Checklist
- [ ] Welcome screen has `<= 15` controls and `1` empty state; Inspector & Terminal closed on boot; StatusBar hidden by default.
- [ ] `ActivityBar` & `ProjectThreadStrip` removed; `TitleBar` down to `4` controls; each status fact rendered once.
- [ ] Transcript & composer aligned at `760px` with Shiki highlighting, virtualization, calm collapsed tool/thought summaries, and `Queue`/`Steer now`.
- [ ] 9-section `SettingsView` & 100%-coverage `⌘K` palette live.
- [ ] Responsive states verified across `1440`/`1024`/`800`/`720×600` & `200%` scale with zero clipping.

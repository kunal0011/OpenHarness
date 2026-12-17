# 04 — Flagship Design System & UX Simplification (Braid Desktop)

> Scope: research + spec only. No source changes. Inputs: current screenshots (`desktop_braid_welcome.png`, `desktop_conv_1.png`, `desktop_turn_dots_active.png`), [styles.css](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/styles.css) (4,212 lines), [App.tsx](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/App.tsx) (2,956 lines), [electron/main.ts](file:///Users/kunalkumar/Desktop/harness/apps/desktop/electron/main.ts) (1,388 lines), `components/*`. Benchmarks: Claude desktop / Claude Code desktop, OpenAI Codex app, Google Antigravity Agent Manager, VS Code Copilot agent sessions, Cursor 2.x agent view, Linear, Raycast.
>
> Confidence note: benchmark details come from public product pages, docs, changelogs and third-party write-ups (web search, Dec 2026). Exact pixel values for competitor UIs are **not** published; where numbers appear they are Braid proposals, not claims about competitors.

---

## 0. TL;DR

Braid currently presents **every capability at once**: ~40 always-visible controls on the welcome screen, three simultaneous empty states, developer telemetry (daemon URL, token counts, raw JSON tool args, zod errors) at answer-level prominence, and the same facts repeated in 2–3 places. Flagship agent apps converge on the opposite: **one conversation column + a thread list + one composer**; everything else (diff, code, terminal, preview, logs) is *summoned* by context and collapses away.

Ten highest-leverage changes (detailed in §3, §6):

1. **Default layout = sidebar + transcript only.** Right inspector and bottom terminal closed by default; auto-open the inspector only when the agent produces a diff/artifact.
2. **Title bar from 13 controls → 4** (sidebar toggle, thread title/breadcrumb, ⌘K search, inspector toggle). Move daemon URL, layout presets, reset-layout, browser/code toggles into ⌘K + View menu.
3. **Kill the activity bar** (7 icons + settings). Fold Inbox/Automations into the sidebar as sections; Explorer/Git become inspector tabs; Marketplace/Spaces/Settings go to a single Settings window or ⌘K.
4. **Composer: 7 controls → 3 visible** (model+effort combined picker, mode/approval combined “Access” picker, send/stop). Context meter appears only >50%. Queue mode (“FollowUp/Steer”) appears only while a turn is running.
5. **Thoughts & tools are metadata, not content.** One collapsed line per tool group in `text-3` at 13px (“Read 3 files, ran 1 command · 4s”). No raw JSON args by default; no per-turn token counts; recovered tool errors render neutral, not red.
6. **Drop chat-bubble chrome.** User turns: subtle filled block, no accent left border, no “You” label. Assistant turns: no “Braid” label, no card — plain prose on the canvas.
7. **One type scale (6 sizes, integers only)** replacing 15 sizes including half-pixels; one radius scale (4 values) replacing 11; zero raw hex outside token files (54 today).
8. **Themes: Dark / Light / System + accent + contrast** (Linear model) instead of 4 hand-tuned themes where 3 are near-identical darks.
9. **Accent is punctuation**: focus ring, selection, running indicator, links. Primary button becomes neutral high-contrast (fixes the current Send button’s 2.49:1 contrast failure).
10. **Responsive layout states** with real breakpoints (today: zero width-based media queries; pane minSizes sum to >1,060px).

---

## 1. Benchmark research

### 1.1 What the flagships show by default vs. hide

| Product | Default view | Summoned / hidden | Notable patterns to borrow |
|---|---|---|---|
| **Claude desktop / Claude Code desktop** | Left session list (grouped, with status), center conversation, composer at bottom. Very sparse chrome; warm neutral palette; serif display face for brand moments only. | Diff viewer, terminal, file editor, browser/simulator preview as **draggable panes** opened on demand; “side chats” branch off without derailing the main thread; worktree toggle at session creation (⌘N). CI/PR status appears only once a PR exists. | Pane-on-demand; status in the session list; PR/CI as a contextual bar, not a permanent panel; inline comments on diffs feed back to the agent. |
| **OpenAI Codex app (macOS)** | “Command center”: sidebar of projects → threads (pin, rename, archive), center thread, composer with model + reasoning-effort picker and environment (Local / Worktree / Cloud). | Review pane docked right with changed files + inline commenting, opened when there are changes. Approvals surface **inline in the thread** at the moment of need with exact command/path. Git commit/push/PR from the review pane. | Environment chooser lives in the composer (it is a per-task decision); approvals inline, not modal; thread organization verbs (pin/archive) instead of extra views. |
| **Google Antigravity – Agent Manager** | Inbox/triage of agents across workspaces with status (running / needs review / done / failed); a conversation view with collapsible task list and **artifacts** (plans, walkthroughs, diffs, screenshots, recordings). | Raw tool steps, terminal output, browser recordings behind disclosure; artifacts open in a review surface with **inline comments** to steer. “Thought for Ns” collapsed. | Artifacts-first review (the deliverable is the plan/diff, not the log); status-centric inbox; comment-to-steer. |
| **VS Code Copilot agent mode / Agent Sessions** | Chat view; sessions list in a dedicated view. | Settings `chat.agent.thinkingStyle` (`collapsed`, `collapsedPreview`, `fixedScrolling`) and `chat.agent.thinking.collapsedTools` (`always`, `withThinking`, `none`) — i.e. **thinking and tool calls collapse by default**, grouped into summary lines (“Read 4 files”, “Ran command in terminal”). Keep/Undo per-file edit controls in a working-set bar. | Grouping consecutive tool calls into one sentence; thinking shown as a one-line live preview that collapses when done. |
| **Cursor 2.x** | Agent view: agents sidebar (status, many in parallel), conversation + **Changes** tab that consolidates multi-file diffs; Plans visible before execution. | Editor, browser/design mode, terminal as tabs. Parallel agents in worktrees with “pick the winner”. | One consolidated “Changes” surface; plan as first-class reviewable object. |
| **Linear** (benchmark for chrome) | 2024 redesign = “design reset”: reduce visual noise in sidebar/tabs/headers; themes generated in **LCH from 3 inputs (base, accent, contrast)** replacing 98 hand-set variables per theme; high-contrast mode derived automatically. | Everything secondary in ⌘K and contextual menus. | Theme generator; dimmed chrome so content dominates; consistent 1px hairlines; Inter Display for headings. |
| **Raycast** (benchmark for keyboard + density) | One input, list, action footer with shortcut hints (`↵`, `⌘K` actions). Near-black cool canvas, stepped surfaces, hairline borders ~`rgba(255,255,255,.08)`, saturated brand color used as punctuation only. | All secondary actions in an Actions (⌘K) panel per item. | Shortcut hints in footers, not body copy; surface ladder instead of shadows; accent sparsity. |

### 1.2 Convergent patterns (the “flagship grammar”)

1. **Three regions max visible by default**: thread list, conversation, composer. Diff/code/terminal/preview are *contextual panes*.
2. **Status lives on the thread row** (spinner / needs-input dot / done / failed), not in separate dashboards.
3. **The answer is the loudest thing on screen.** Reasoning, tool calls, token usage, timings are 1–2 steps quieter (smaller, secondary color, collapsed).
4. **Approvals inline** at the point of need, with the exact command/path and keyboard shortcuts (`↵` approve, `esc` deny).
5. **Artifacts > logs**: plans, diffs, walkthroughs, screenshots are reviewable objects with inline comments that steer the agent.
6. **Composer carries per-task decisions only** (model/effort, environment/access, attachments). App-level settings are not in the composer.
7. **⌘K is the escape hatch** for everything rare. Visible chrome is reserved for the frequent.
8. **Neutral surfaces, single restrained accent, semantic colors only for semantics.**
9. **Motion is functional and short** (≤200ms), reduced-motion respected.

---

## 2. Current Braid UI audit (measured)

| Metric | Today | Target |
|---|---|---|
| Visible interactive controls, welcome screen | ~40 (title bar 13, activity bar 8, sidebar 5, header 2, starters 3, hint chips 4, composer 6, terminal tabs/actions 6, right tabs 5 + CTA, status bar 3) | ≤ 15 |
| Simultaneous empty states on welcome | 3 (center hero, right “No proposed diffs yet”, terminal prompt) | 1 |
| Distinct `font-size` values in [styles.css](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/styles.css) | 15 px literals (9, 10, 10.5, 11, 11.5, 12, 12.5, 13, 13.5, 14, 16, 20, 21, 23, 25) + `var(--ui-font-size)` | 6 |
| Distinct `border-radius` values | 11 px literals (2,4,5,6,7,8,9,10,12,14,999) + `0`, `50%`, `inherit` | 4 (+ full) |
| Raw hex literals in [styles.css](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/styles.css) | 55 unique literals (54 distinct colors: `#fff` + `#ffffff`) | 0 outside token block |
| Width-based `@media` queries | 0 | 3 breakpoints |
| Allotment minSizes ([App.tsx L2447-L2457, L2748-L2756](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/App.tsx#L2447-L2457)) & window floor ([electron/main.ts L731-L732](file:///Users/kunalkumar/Desktop/harness/apps/desktop/electron/main.ts#L731-L732)) | sidebar 216 + center 480 + inspector 260 (preferred 380–660) + activity bar 48 = 1,004–1,124px; `BrowserWindow` `minWidth: 1024, minHeight: 680` | Usable at 720×600 (min 560×480) |
| Themes ([styles.css L1-L110](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/styles.css#L1-L110)) | 4 (3 near-identical darks `midnight`/`obsidian`/`slate` + `daylight`) | Dark / Light / System × accent × contrast |
| Send button contrast ([styles.css L15, L633-L638](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/styles.css#L633-L638): `#fff` on `#14b8a6`) | **2.49:1 (fails WCAG AA)** | ≥ 4.5:1 |
| `--text-muted #707a86` on `--bg-panel #15191d` ([styles.css L6, L14](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/styles.css#L6-L14)) | **4.05:1 (fails AA for body text)** | ≥ 4.5:1 |
| Repeated facts | branch+dirty count ×3 (title chip, activity badge “31”, status bar); model ×2; approval mode ×2; terminal ×3 | each fact once |

Positives worth keeping: CSS custom properties already centralize most color; `prefers-contrast` and `forced-colors` blocks exist; `prefers-reduced-motion` gate exists; `color-mix(in oklab…)` already used for accent derivations (good basis for a generator); Allotment panes; ⌘K palette exists; tool groups already summarize (“Explored · 1 search”).

---

## 3. Concrete critique — remove / simplify / merge

### 3.1 Title bar ([TitleBar.tsx L52-L308](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/TitleBar.tsx#L52-L308))
Today (L→R): logo + “Braid”, workspace chip, branch chip + “31”, search field, Agent/Review segmented switch, 3 pane toggles, code `</>`, globe (preview), reset-layout, daemon URL pill (`127.0.0.1:18790` in green mono).

- **Remove** daemon URL pill → Settings › Connection; show only a status-bar dot that turns amber/red on disconnect (healthy = invisible).
- **Remove** reset-layout, `</>`, globe → ⌘K + View menu (“Open Code”, “Open Preview”, “Reset Layout”).
- **Remove** Agent/Review preset switch → the inspector auto-opens on diffs; “Review” is just the inspector’s Changes tab expanded (⌘⇧R). Presets are a power feature for ⌘K.
- **Merge** workspace chip + branch chip into one breadcrumb: `harness / feat/universal-harness ●` (dot = dirty; count in tooltip/inspector). Drop the separate “Braid” wordmark (macOS traffic lights + logo are enough; title bar is not a brand surface).
- **Shrink** search field to a ⌘K affordance (centered, 280–360px, placeholder “Search or run a command”).
- Keep two pane toggles only: sidebar (⌘B, left) and inspector (⌘⌥B / ⌘⇧I, right). Terminal toggle moves to ⌘J / status bar.

### 3.2 Activity bar ([ActivityBar.tsx L23-L93](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/ActivityBar.tsx#L23-L93) — 7 views + settings)
IDE metaphor that flagships have dropped. Agent (Projects & Threads), Inbox, Explorer, Git, Marketplace, Spaces, Automations, Settings.
- **Remove the bar.** Sidebar gets sections: **Inbox** (needs-attention threads across projects; only shown when non-empty), **Projects → Threads**, **Automations** (collapsed group at bottom).
- Explorer + Git (Source Control & Diffs) → inspector tabs (**Changes**, **Files**).
- Marketplace, Remote Spaces → Settings window sections (Extensions, Environments). Accessible via ⌘K.
- Settings → sidebar footer gear + ⌘,. Saves 48px width and 8 tab stops.

### 3.3 Sidebar ([Sidebar.tsx L1-L483](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/Sidebar.tsx#L1-L483))
- Header has “Projects”, an inbox icon (duplicates activity bar Inbox) and “Add Project” button → replace with a single **New thread** button (⌘N) at top; “Add project” goes in the project-group “…” menu and ⌘K.
- Thread titles wrap to 2 lines → **single-line truncate** with tooltip; row height 32px. Ragged multi-line rows make scanning slow.
- Grey dots carry no meaning → replace with a **status glyph slot**: none (idle), spinner (running), accent dot (needs input/approval), check fades out after 3s (done), red dot (failed). Relative time right-aligned in `text-3` on hover only.
- Project row count (“7”) → remove; show on hover or not at all.
- Group threads by recency within project (Today / Yesterday / Earlier) once >10 threads; pin + archive verbs (Codex pattern).

### 3.4 Thread header ([AgentChatPane.tsx L327-L414](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/AgentChatPane.tsx#L327-L414))
- Shows title + **full absolute path** + “New” + “Worktree” buttons. Path is noise (already in breadcrumb) → remove. “New” duplicates sidebar → remove. “Worktree” is a per-thread environment decision → move to composer Environment picker (Local / Worktree), and show a small `worktree: name` chip in the header **only when the thread is in a worktree**.
- Merge this header into the title bar breadcrumb when space allows (Codex/Claude put thread title in the window title area), freeing ~56px vertical.

### 3.5 Welcome / empty state
- Hero logo tile + H1 + two-line marketing copy + 3 starter rows + 4 shortcut chips, competing with the right-pane empty state and an open terminal.
- **Simplify** to: centered composer (larger, 3 lines) with a quiet one-line greeting above (“What should we build in **harness**?”), and **3 suggestion chips below** generated from repo state (e.g. “Review 31 uncommitted changes” — this one is excellent and data-driven; keep it). Remove shortcut chips (discoverable in composer placeholder `/` and `@` affordances and ⌘K). Remove marketing copy.
- Right pane and terminal **closed** on welcome. One empty state, ever.

### 3.6 Transcript ([AgentChatPane.tsx L416-L581](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/AgentChatPane.tsx#L416-L581), [ToolActivityGroup.tsx](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/ToolActivityGroup.tsx), [ConversationTurnRail.tsx L43-L77](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/ConversationTurnRail.tsx#L43-L77))
- **User turn**: bordered card + teal left border + “You” label → plain filled block (`bg-raised`, radius 12, padding 10/14), right-aligned or full-width-left consistently; no label (alignment/fill identifies the speaker).
- **Assistant turn**: “Braid” label + `2044 in / 35 out` mono telemetry on every turn → remove both. Token/cost per turn goes in a hover “…” menu (“Turn details”) and in the context meter.
- **Tool rows**: `bash {"command":"echo 4","cwd":"/","env":{}} 1332ms ›` → render as `Ran echo 4` (humanized verb + primary arg). JSON args, cwd, env, duration only in the expanded view. Group consecutive tool calls: “Read 3 files, searched 1 time, ran 1 command”. While running, show the *current* step with a shimmer; collapse to the summary on completion.
- **Errors**: a failed-then-recovered tool call currently shows a red ⊗ on the group header and a red raw zod blob (“Invalid arguments for tool "read"…”). That is a model self-correction, not a user-facing failure. → Neutral summary; inside the expanded group a small `warn`-colored “retried” tag; raw validation text in monospace only on second expansion. Red is reserved for **turn-level** failure the user must act on.
- **Separators**: horizontal rules between turns → remove; use 24–32px spacing rhythm.
- **Turn rail** (dots at x≈466 while content starts at x≈840): orphaned from the column it indexes, reads as a stray control. → Either drop it, or attach as a hover-revealed minimap in the right gutter of the transcript column (Claude/ChatGPT-style), only when the thread has ≥4 turns.
- **Code blocks**: header bar “bash … Copy” is fine; make header 28px, language label `text-3` 12px, copy icon-only appearing on hover; block bg `bg-code` with no border in dark.
- **Column width**: transcript column ≈ 785px but composer ≈ 1,100px in the same view → misaligned edges. Single `--content-max: 760px` for both.

### 3.7 Composer ([SmartComposer.tsx L1-L458](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/SmartComposer.tsx#L1-L458))
Today: placeholder “Ask Braid anything... (@ to attach files, / for commands, Shift+Enter newline)”; controls: model (truncated `ollama/llama3.2...`), Act, medium, manual, context `1%`, FollowUp, Send.
- Placeholder → “Ask Braid to build, fix, or explain…”. Hints belong in the popovers.
- **Combine model + effort** into one picker: `Llama 3.2 3B · Medium ▾` (sections inside: Model, Reasoning effort). Show friendly model names, provider as secondary text.
- **Combine Plan/Act + approval policy** into one **Access** picker with three presets that users understand: `Ask first` (plan / read-only until approved), `Auto-edit` (edits auto, commands ask), `Full access` (danger-tinted when selected). Exposes the same underlying policy matrix in Settings.
- **Environment** picker (`Local` / `Worktree` / later `Cloud`) shown only on the first message of a new thread (Codex pattern); afterwards it is a header chip.
- **Context meter**: hide below 50%; show ring at 50–80% (`text-3`), amber ≥80%, with click → compact.
- **Queue mode (FollowUp/Steer)**: hidden when idle. While a turn runs, Send becomes **Stop** (■) and a typed message shows two inline buttons: `Queue` (default, ↵) / `Steer now` (⌘↵).
- `+` button (left) for attach file/image/selection; `@` and `/` remain inline triggers.
- Send button: icon-only arrow, 28×28, neutral primary (see tokens), disabled state at 40% opacity.

### 3.8 Right inspector ([App.tsx L2747-L2875](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/App.tsx#L2747-L2875), [RightCodePane.tsx](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/RightCodePane.tsx), [DiffViewer.tsx](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/DiffViewer.tsx))
- Tabs `Diffs (0) · Code · Preview · Canvas (0) · Checkpoints (3)` → tabs appear **only when they have content**: `Changes` (count badge only if >0), `Files`, `Preview` (only when a dev server/URL is known), `Artifacts` (renamed Canvas; plans, walkthroughs, generated UI). Checkpoints → a history icon in the Changes tab header (“Rewind to…”), and per-turn “Restore” in the turn hover menu.
- Auto-open the inspector on first diff/artifact of a turn (respect a “don’t auto-open” setting); auto-close is never automatic.

### 3.9 Bottom panel ([XtermTerminal.tsx L285-L428](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/XtermTerminal.tsx#L285-L428), unreferenced [TerminalPane.tsx](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/TerminalPane.tsx))
- Open by default, ~25% height, three tabs including **Daemon Logs** → closed by default. Terminal opens with ⌘J or when the user clicks a command in a tool row (“Open in terminal”). **Tool Runs** duplicates the transcript’s tool groups → remove (expanded tool groups + “Turn details” cover it). **Daemon Logs** → Help › Show Logs / developer mode only.
- Tab label `Terminal (PTY)` → `Terminal`. `zsh 🗑` shell chip → shell name in tab, trash in tab hover.

### 3.10 Status bar ([StatusBar.tsx L18-L83](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/StatusBar.tsx#L18-L83))
- Repeats daemon-ready, branch + 31, “Terminal”, approval mode, model — all present elsewhere. → **Remove the status bar by default** (Claude/Codex/agy have none). If kept (developer mode), it shows only: connection state when *not* healthy, background agent count, and terminal toggle.

### 3.11 Accent overuse
Teal currently paints: logo, active activity icon, 3 layout toggles, starter left border, user-message border, turn-rail dot, Send, daemon pill, activity badge, project hover. When everything is accent, nothing is. Restrict per §4.2.

---

## 4. Design system spec

### 4.1 Principles
1. **Content first** — the answer and the diff are the loudest pixels. Chrome ≤ 15% of visual weight.
2. **Progressive disclosure** — show the summary, reveal the detail; never show raw machine output by default.
3. **One place per fact** — every piece of state has exactly one home.
4. **Keyboard parity** — every action reachable via ⌘K and a shortcut; focus always visible.
5. **Calm motion** — motion explains causality, never decorates.
6. **Accessible by construction** — tokens guarantee AA; components own their focus/ARIA.

### 4.2 Color tokens

Generated model (Linear-style): `base` (neutral hue/chroma), `accent`, `contrast` (0–100) → computed in OKLCH. Below are the computed defaults (contrast = 50). Contrast ratios verified (WCAG 2.x relative luminance).

| Token | Role | Dark | Light | Notes |
|---|---|---|---|---|
| `--bg-app` | window canvas, transcript | `#0E0F11` | `#FAFAFA` | replaces chrome+base split |
| `--bg-surface` | sidebar, inspector | `#141518` | `#F4F4F5` | |
| `--bg-raised` | composer, user turn, cards, popovers | `#1B1D21` | `#FFFFFF` | light uses border + shadow-sm |
| `--bg-code` | code blocks, terminal | `#0A0B0D` | `#F4F4F5` | |
| `--bg-hover` | row/button hover | `rgba(255,255,255,.05)` | `rgba(0,0,0,.04)` | |
| `--bg-active` | selected row, pressed | `rgba(255,255,255,.08)` | `rgba(0,0,0,.07)` | selection is neutral, not accent |
| `--border` | hairlines | `rgba(255,255,255,.07)` | `rgba(0,0,0,.08)` | 1px only |
| `--border-strong` | inputs, focusable outlines | `rgba(255,255,255,.12)` | `rgba(0,0,0,.14)` | |
| `--text-1` | primary text, answers | `#ECEDEF` (16.4:1 on app) | `#18181B` (17.0:1) | |
| `--text-2` | secondary labels, sidebar titles | `#A1A5AD` (7.4:1 on surface) | `#52525B` (7.7:1) | |
| `--text-3` | metadata, tool summaries, placeholders | `#8B9099` (5.7:1 surface / 5.3:1 raised) | `#6A6A73` (target ≥4.5 on `#F4F4F5`) | replaces failing `#707a86` |
| `--accent` | focus ring, links, running, selection caret | `#2DD4BF` (9.8:1) | `#0F766E` (5.5:1) | user-configurable hue |
| `--accent-soft` | accent tint backgrounds | `color-mix(in oklch, var(--accent) 14%, transparent)` | same, 10% | |
| `--primary-bg` / `--primary-fg` | primary button (Send, Approve) | `#ECEDEF` / `#0E0F11` (16.4:1) | `#18181B` / `#FAFAFA` | neutral primary; fixes 2.49:1 Send |
| `--success` | done, additions | `#3FB950` (7.2:1) | `#1A7F37` (5.1:1) | |
| `--warn` | needs attention, context ≥80% | `#D29922` (7.2:1) | `#9A6700` (4.9:1) | |
| `--danger` | failure, deletions, Full access | `#F85149` (5.5:1) | `#CF222E` (5.4:1) | |
| `--diff-add-bg` | | `color-mix(in oklch, var(--success) 14%, transparent)` | 12% | |
| `--diff-del-bg` | | `color-mix(in oklch, var(--danger) 14%, transparent)` | 12% | |
| `--scrim` | modal backdrop | `rgba(0,0,0,.6)` | `rgba(0,0,0,.2)` | |
| `--shadow-popover` | menus, palette | `0 12px 32px rgba(0,0,0,.5), 0 0 0 1px var(--border)` | `0 12px 32px rgba(0,0,0,.12), 0 0 0 1px var(--border)` | only floating layers get shadow |

**Accent allowed on**: focus ring, text links, running spinner/shimmer, “needs input” dot, active tab underline (2px), toggle-on state, selection highlight in editors. **Not allowed on**: borders of content blocks, primary buttons, logos in chrome, badges with counts, hover backgrounds.

Themes exposed in Settings: **Appearance** (System / Dark / Light), **Accent** (6 swatches + custom), **Contrast** (Standard / High; High also auto-enabled by `prefers-contrast: more`). Retire midnight/obsidian/slate as separate themes (obsidian ≈ Dark + High contrast; slate ≈ Dark with blue base hue — can be a “base tint” option later).

### 4.3 Typography

Fonts: `--font-sans: "Inter Variable", -apple-system, "SF Pro Text", system-ui` (Inter for cross-platform metric parity in Electron; fall back to SF on macOS if bundle size matters), `--font-mono: "JetBrains Mono Variable", "SF Mono", Menlo, monospace`. Enable `font-feature-settings: "cv11", "ss01"` (Inter) and `tabular-nums` for counts/timers. Body tracking 0; ≤12px sizes +0.01em.

| Token | Size / line-height | Weight | Use |
|---|---|---|---|
| `--type-display` | 24 / 32 | 600 | welcome greeting, Settings page titles (only) |
| `--type-title` | 16 / 24 | 600 | pane titles, dialog titles, H1–H2 in answers |
| `--type-body` | 14 / 22 | 400 | **assistant answers, user messages**, composer input |
| `--type-ui` | 13 / 20 | 400/500 | sidebar rows, buttons, menus, tabs, tool summaries |
| `--type-meta` | 12 / 16 | 400/500 | timestamps, badges, code-block headers, kbd |
| `--type-code` | 13 / 20 mono | 400 | code blocks, terminal, inline code at 0.92em |

Rules: integers only; weights 400/500/600 only; no italic UI text; markdown H3+ in answers render at `--type-body` 600. A user-level “Text size” setting scales a single `--ui-scale` (90/100/110/125%) — keep the existing `--ui-font-size` hook but derive all six from it.

### 4.4 Spacing, sizing, radius, elevation

- **Spacing scale (4px base)**: `--s-1:4  --s-2:8  --s-3:12  --s-4:16  --s-5:24  --s-6:32  --s-7:48`. Nothing else.
- **Control heights**: `--h-sm: 24` (inline icon buttons, chips), `--h-md: 28` (buttons, pickers, tabs), `--h-lg: 32` (sidebar rows, inputs). Minimum hit target 24×24 (WCAG 2.2 SC 2.5.8); icon buttons 28×28 with 16px glyph.
- **Radius**: `--r-sm: 4` (kbd, badges, inline code), `--r-md: 6` (buttons, inputs, rows, tool groups), `--r-lg: 12` (composer, user turn, cards, popovers, dialogs), `--r-full` (avatars, status dots, toggles). Replaces 11 values.
- **Layout constants**: `--titlebar-h: 40`, `--sidebar-w: 260` (min 220, max 360), `--inspector-w: 44%` (min 360, max 70%), `--content-max: 760`, `--composer-max: 760`, `--gutter: 24` (16 at compact).
- **Elevation**: flat surfaces distinguished by tone ladder (`app → surface → raised`) and 1px hairlines. Shadows only on floating layers (popovers, palette, toasts, dialogs).

### 4.5 Iconography
- Single set: **Lucide** (already used) at **16px** in UI, 14px inside chips/meta, **1.5px stroke** (`stroke-width: 1.5` — Lucide default 2 looks heavy at 16px on dark). Color inherits `currentColor` (usually `text-2`; `text-1` on hover/active).
- Icons always paired with a text label *or* a tooltip + `aria-label`; no icon-only primary actions except Send/Stop and pane toggles.
- Status glyph vocabulary (shared by sidebar, inbox, tool rows): `spinner` running · `dot accent` needs input · `check success` done · `x danger` failed · `pause text-3` paused/queued.
- The Braid mark appears in: app icon, welcome screen (optional, 24px, monochrome `text-3`), About. Not in the title bar, not as the activity-bar first icon, not inside the thread header.

### 4.6 Motion
| Token | Duration | Easing | Use |
|---|---|---|---|
| `--motion-fast` | 120ms | `cubic-bezier(.2,0,0,1)` | hover/press color, icon swaps |
| `--motion-base` | 180ms | `cubic-bezier(.2,0,0,1)` | disclosure expand/collapse (height + opacity), popover in |
| `--motion-slow` | 240ms | `cubic-bezier(.2,0,0,1)` | pane open/close (width), dialog in |
| exit | 0.75× of entry | `cubic-bezier(.4,0,1,1)` | |

- Streaming text: no per-token fade; append + caret. Running tool: 1.6s shimmer on summary text (opacity only). Spinner 0.8s linear.
- No `transform: scale` press effects on buttons (today 100–110ms transforms in several places) — reads as web, not native.
- `prefers-reduced-motion: reduce` → all durations 0 except spinner (slowed to 1.6s) and shimmer (replaced by static `text-3`). Existing gate at styles.css L4029 is the right mechanism; extend to all transitions via tokens.

### 4.7 Density
Two modes via `data-density`: **Comfortable** (default; values above) and **Compact** (−4px row heights, `--s` scale ×0.75 in lists, `--type-ui` 12/18). Transcript `--type-body` never shrinks below 13px.

---

## 5. Information architecture & layout states

```mermaid
flowchart LR
  subgraph Window
    TB["Title bar 40px: sidebar toggle · breadcrumb project/branch/thread · ⌘K · inspector toggle"]
    SB["Sidebar 260: New thread · Inbox (if any) · Projects→Threads · Automations · ⚙"]
    TR["Transcript column max 760 + Composer"]
    IN["Inspector (on demand): Changes · Files · Preview · Artifacts"]
    TM["Terminal (on demand, ⌘J)"]
  end
  TB --- SB
  SB --- TR
  TR --- IN
  TR --- TM
```

### 5.1 Layout states

| State | Trigger | Visible |
|---|---|---|
| **Welcome** | new thread, no messages | sidebar + centered composer + 3 repo-aware suggestions. Inspector/terminal closed. |
| **Conversation** (default) | messages exist, no diffs | sidebar + transcript + composer |
| **Review** | first diff/artifact in turn (auto) or ⌘⇧R | sidebar + transcript + inspector (Changes tab) |
| **Focus review** | double-click inspector tab / ⌘⇧↵ | sidebar collapsed, transcript narrowed to 360–420 (composer stays), inspector expands |
| **Terminal** | ⌘J or “Open in terminal” on a tool row | adds bottom panel under transcript **column** (not full width), 30% height |
| **Approval pending** | agent requests permission | inline approval card at the end of transcript (command/path, `Approve ↵`, `Deny esc`, “Always allow …”), sidebar row gets accent dot, OS notification if window unfocused. No modal unless the window is not showing that thread. |

### 5.2 Responsive behavior (window width W)

| Breakpoint | Behavior |
|---|---|
| **W ≥ 1280 (wide)** | Sidebar docked 260; inspector docked side-by-side when open. |
| **960 ≤ W < 1280 (medium)** | Sidebar docked; opening the inspector **auto-collapses the sidebar** (restores on close). Transcript min 420. |
| **720 ≤ W < 960 (compact)** | Sidebar becomes overlay (slides over, `--scrim`, closes on select/esc). Inspector replaces the transcript as a full-pane view with a “← Thread” back control (or a 50/50 split if the user drags). Gutter 16. |
| **W < 720 (narrow)** | Single column; title bar collapses breadcrumb to thread title; composer pickers collapse into one “⋯” options button. |
| **Min window** | 560 × 480 (set in BrowserWindow `minWidth/minHeight`). Today’s pane minimums force ≈1,064px. |

Allotment changes: sidebar `minSize 220`, center `minSize 420` (360 in focus-review), inspector `minSize 360`; allow snap-to-collapse (`snap` prop) on sidebar & inspector; persist sizes per layout state, not globally.

---

## 6. Component inventory (target)

| Component | Status | Spec |
|---|---|---|
| `TitleBar` | **Simplify** | 40px; traffic-light inset; [sidebar toggle] [breadcrumb: project ▾ / branch ● / thread title] — [⌘K field 320] — [inspector toggle]. Draggable region everywhere except controls. |
| `ActivityBar` | **Remove** | Views redistributed (§3.2). |
| `Sidebar` | **Rework** | Sections: New thread (button, ⌘N) · Search threads (filter field, appears on ⌘F in sidebar) · Inbox · Projects (collapsible) → ThreadRow · Automations · footer (⚙ Settings, account). |
| `ThreadRow` | **New (extract)** | 32px; status glyph slot 16 · title (13/500 `text-1` if unread else `text-2`, 1-line ellipsis) · hover: time + “⋯” (rename, pin, archive, open in worktree). Selected = `bg-active`. |
| `AgentInboxView` | **Merge** into Sidebar Inbox section + filter |
| `ThreadHeader` | **Fold** into TitleBar breadcrumb; worktree/env chip only when non-default. |
| `UserTurn` | **Simplify** | `bg-raised`, `r-lg`, padding 10×14, `type-body`; attachments as chips above text; hover actions: edit & resend, copy. |
| `AssistantTurn` | **Simplify** | No label/avatar/card; `type-body` prose; `--s-3` paragraph spacing; hover footer (copy, retry, turn details, restore checkpoint) in `text-3`. |
| `ThinkingBlock` | **New/standardize** | While streaming: one line “Thinking…” + last sentence preview (`text-3`, shimmer). Done: “Thought for 12s ›” collapsed; expanded content `type-ui` `text-2`, left 2px `--border` rule, max-height 320 with scroll. |
| `ToolActivityGroup` | **Simplify** | Collapsed: icon 14 + humanized summary `type-ui text-3` + duration on hover. Expanded: list of `ToolRow` (verb + primary arg; click → detail with args/output in `type-code`, “Open in terminal / Open file / View diff”). Error inside recovered group: `warn` tag “retried”. |
| `PlanProgressCard` | **Keep, restyle** | Pinned above composer when a plan exists: “Plan · 3/7 ▾”, expands to checklist; no separate card in the transcript stream except at creation. |
| `ApprovalCard` (replaces `ApprovalModal` in-thread) | **New** | Inline at transcript end: title (“Run command?”), mono command block, cwd in `text-3`, buttons `Approve` (primary, ↵) `Deny` (esc) + “Always allow `bun test`” checkbox. Modal kept only for cross-thread/background requests. |
| `WorkingSetBar` | **Merge** into Changes tab header (“4 files · +120 −32 · Keep all / Undo all”) and a compact chip above composer when a turn changed files (“4 files changed · Review”). |
| `SmartComposer` | **Simplify** | `r-lg`, `bg-raised`, `--border-strong`; min 1 line / max 12 lines; bottom row: [+] [Model·Effort ▾] [Access ▾] … [context ring if ≥50%] [Send/Stop]. Focus = 1px `--accent` border + 3px `--accent-soft` ring. |
| `PopoverMenu` | **Keep** | `r-lg`, `shadow-popover`, items 28px, section labels `type-meta text-3`, check for selected, shortcuts right-aligned in `kbd`. |
| `CommandPalette` | **Promote** | Home for all removed chrome actions; groups: Threads, Files, Commands, Views, Settings. 640 wide, 60vh max. |
| `RightCodePane` → `Inspector` | **Rename/rework** | Tab strip 36px, tabs appear when content exists; per-tab toolbar ≤3 actions. |
| `DiffViewer` | **Keep, restyle** | Unified default, split toggle; file list collapsible on left of inspector when >1 file; inline comment “Ask Braid to change this” on line hover. |
| `CanvasHost` → `Artifacts` | **Rename** | List of artifacts (plan, walkthrough, generated UI, screenshots) with comment-to-steer. |
| `RewindDrawer` | **Merge** into Changes tab history + turn hover “Restore”. |
| `BrowserPreviewPane` | **Keep** as Preview tab, appears when URL known. |
| `TerminalPane` / `XtermTerminal` | **Keep, closed by default**; under transcript column; Tool Runs & Daemon Logs tabs removed (logs → Help menu). |
| `StatusBar` | **Remove by default**; optional in developer mode. |
| `ProjectThreadStrip` | **Remove** (duplicates sidebar). |
| `SettingsView` ([SettingsView.tsx L1-L1395](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/SettingsView.tsx#L1-L1395), 249 classNames) | **Restructure** as a separate window/route with left nav: General, Appearance, Models & Providers, Access & Approvals, Environments (Spaces), Extensions (Marketplace/Skills/MCP), Automations, Connection (daemon URL), Advanced. Each page: title 24, sections with 13px labels, controls right-aligned 28px. |
| `SpacesView`, `MarketplaceView`, `AutomationsView`, `GitPanel`, `FileExplorer` | **Re-home** (Settings pages, Inspector tabs, sidebar section). |
| `Toast` | **New** | bottom-center, `r-lg`, auto-dismiss 4s, for background completion and non-blocking errors. |
| `EmptyState` | **New (single primitive)** | 16px icon `text-3` + one sentence `text-2` + optional one action. Never more than one per screen. |

---

## 7. Transcript visual hierarchy (spec)

| Element | Size/weight | Color | Default state |
|---|---|---|---|
| Assistant answer prose | 14/22 · 400 | `text-1` | expanded |
| Code block | 13/20 mono | `text-1` on `bg-code` | expanded |
| User message | 14/22 · 400 | `text-1` on `bg-raised` | expanded |
| Thinking summary (“Thought for 12s”) | 13/20 · 400 | `text-3` | collapsed |
| Tool group summary (“Read 3 files, ran 1 command”) | 13/20 · 400 | `text-3` | collapsed (live while running) |
| Tool detail (args/output) | 12/16 mono | `text-2` | hidden (2 clicks) |
| Recovered tool error | 12/16 | `warn` tag only | hidden in group |
| Turn failure (agent stopped) | 13/20 · 500 + Retry | `danger` icon + `text-1` | expanded |
| Token/cost/latency | 12/16 tabular | `text-3` | hidden (Turn details) |

Spacing: 24px between turns; 8px between tool summary and following prose; 12px paragraph gap. No dividers.

---

## 8. Accessibility checklist

- **Contrast**: all text tokens ≥ 4.5:1 on every surface they appear on (table §4.2); non-text UI (focus ring, input borders, status dots) ≥ 3:1. Fix today’s Send (2.49:1) and `text-muted` on panel (4.05:1).
- **Focus**: visible 2px `--accent` ring (`outline-offset: 2px`) on `:focus-visible` for every interactive element; roving tabindex in sidebar lists, tab strips, menus; Esc closes the innermost layer; focus returns to invoker.
- **Landmarks/roles**: `nav` (sidebar), `main` (transcript, `role="log"` + `aria-live="polite"` for new assistant content, throttled to completed paragraphs), `complementary` (inspector), `region` (terminal). Disclosures use `button[aria-expanded]` + `aria-controls`.
- **Announcements**: approval requests and turn completion announced via a single live region (assertive for approvals only).
- **Keyboard map** (shown in ⌘K and Help): ⌘N new thread · ⌘K palette · ⌘B sidebar · ⌘⌥B inspector · ⌘J terminal · ⌘⇧R review · ⌘↑/⌘↓ previous/next turn · ⌘. stop · ↵ approve / esc deny (when approval focused) · ⌘, settings.
- **Targets** ≥ 24×24; spacing between adjacent icon buttons ≥ 4px.
- **Motion**: reduced-motion honored (§4.6). **Forced colors**: keep existing block, extend to new components (use `CanvasText`, `Highlight`, `ButtonBorder`).
- **Zoom**: layout works at 200% UI scale (→ effectively compact/narrow breakpoints).

---

## 9. Migration plan (low-risk ordering)

1. **Tokens first** (no visual redesign yet): introduce §4.2–4.4 tokens; alias old names (`--bg-panel → --bg-surface`, `--text-muted → --text-3`, etc.); codemod font-sizes/radii/hex to tokens. Add a lint (stylelint `declaration-strict-value` for color, font-size, border-radius) so drift can’t return.
2. **Defaults**: inspector + terminal closed on launch; status bar off; daemon URL out of title bar. (Pure state defaults — biggest perceived simplification for least code.)
3. **Transcript de-emphasis**: remove labels/token counts/dividers; humanized tool summaries; neutral recovered errors; thinking block.
4. **Composer consolidation**: Model·Effort and Access pickers; context meter threshold; queue-while-running.
5. **Chrome restructure**: remove ActivityBar, sidebar sections, title-bar breadcrumb, inspector tabs-on-demand, Settings window.
6. **Responsive states** + Allotment snap + BrowserWindow min size.
7. **Theme generator** (OKLCH from base/accent/contrast) replacing 4 static themes.

Each step is independently shippable and testable via `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build` plus screenshot diffs of the three canonical states (welcome, conversation, review) at 1440, 1024, 800px.

## 10. Acceptance criteria (for the planner)

- Welcome screen: ≤ 15 visible interactive controls; exactly 1 empty state; no terminal/inspector visible.
- No raw JSON, token counts, or durations visible in a default (collapsed) transcript.
- styles.css: ≤ 6 font sizes, ≤ 5 radii, 0 hex literals outside the token block (lint-enforced).
- All text/background token pairs ≥ 4.5:1 (automated contrast test over the token table, both themes, both contrast levels).
- App usable (no horizontal clipping, composer fully visible) at 720×600 and at 200% UI scale.
- Every removed chrome action reachable from ⌘K (palette coverage test enumerating commands).
- Each fact (branch, dirty count, model, access mode, connection) rendered in exactly one place.

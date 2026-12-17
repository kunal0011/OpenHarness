# Braid v3 Implementation Plan — Epic-Wise Execution Suite

> **Status:** Flagship v3 Epic-Wise Execution Plan (refines [`../plan-v2/implementation-plan.md`](../plan-v2/implementation-plan.md) & [`../plan-v2/epics-and-stories.md`](../plan-v2/epics-and-stories.md) into **14 self-contained Epic blueprints** · **63 PR-sized Stories**)  
> **Scope:** Addresses **100% of major (`P0`), parity (`P1`), and minor/polish (`P2`) gaps** verified across [`00-README.md`](../research/v2/00-README.md) and [`01`](../research/v2/01-current-state-audit.md)–[`05`](../research/v2/05-architecture-scaling-gaps.md). Documentation/planning only — zero source files modified.  
> **Companion Traceability:** [`01-master-gap-traceability.md`](./01-master-gap-traceability.md)

---

## 1. Strategic Overview: Why v3

[`docs/plan-v2/`](../plan-v2/implementation-plan.md) consolidated Braid's cross-harness gap audit into 12 epics / 41 large stories. While comprehensive, several v2 stories mixed distinct subsystems (security + mirage fixes, protocol emission + UI rendering, design tokens + responsive breakpoints, cloud runtime + channel webhooks).

**Braid v3** decomposes the same verified target architecture into **14 cohesive, single-domain Epic files (`E01`–`E14`) containing 63 right-sized (`XS`/`S`/`M`) stories**, structured so that:
1. Every **major (`P0`)** safety, isolation, concurrency, streaming, terminal, small-model, and data-loss bug has an isolated, testable PR boundary.
2. Every **parity (`P1`)** feature (typed Turn Items v2, `ProcessManager` + `TaskRegistry`, persistent `PtyHost`, OKLCH Design System, Chrome Simplification, Responsive Layout, Shared Daemon, KV-Cache Compaction, `rg`/LSP/Rich `@`, `FileHistory`, Worktree Subagents, `envd`/Spaces, MCP/Skills/Plugins) has clear interfaces and contracts.
3. Every **minor (`P2`)** polish defect (semantic exit codes, restart `lost` reconciliation, `!cmd` bash mode, dead `TerminalPane.tsx`, `apps/web` `"Tauri v2"` copy drift, slash commands, custom keybindings, cache-break telemetry, Two-Model Plan/Act routing, `CoordinatorMode`, `AutoDream`, `EgressProxy`, messaging webhooks, `budget-guard` server) is explicitly tracked and closed—never orphaned.

---

## 2. Non-Negotiable `AGENTS.md` Architecture Invariants

Every PR implementing any story `V3-E01-S01` .. `V3-E14-S07` MUST enforce every rule from [`AGENTS.md`](../../AGENTS.md):

| Invariant | v3 Architectural Enforcement |
| :--- | :--- |
| **Toolchain (`bun` / `bunx --bun`) & `NO_PROXY`** | Never invoke bare `node`, `npm`, or `npx`. Run monorepo suites with `NO_PROXY=localhost,127.0.0.1 bun test`; Ollama binds `http://127.0.0.1:11434/v1` and Electron daemon binds `http://127.0.0.1:18789` (`18790` fallback). |
| **Byte-Stable Frozen Memory & Workspace Snapshots** | Keep `MEMORY.md`, `USER.md`, `AGENTS.md`, `<available_skills>`, and `[WORKSPACE]` snapshots byte-identical per session. Deliver dynamic `planMode`, `ToolSearch` schemas, `@` attachments, post-edit LSP diagnostics, and `<task-notification>`s via tail `<system-reminder>` blocks (`E11-S01`, `E12-S02`, `E12-S03`, `E06-S04`). |
| **Fail-Closed Permissions & Sandboxes** | `ToolRegistry`, `StreamingToolExecutor`, `ApprovalPolicyEngine`, `PathGuard` (`E02-S01`), `TwoStageXmlSafetyClassifier` (`E02-S05`), and `"cloud"` `SpaceSandboxSession` (`E14-S05`) MUST default to `"ask"`, `"deny"`, or `503` on timeout, disconnect, malformed XML, or missing sandbox—never silent fallback or auto-allow. |
| **Zero Duplicate Assistant Bubbles & Single Persistent Desktop Connection** | `item.delta` and `item.completed` bind strictly to an existing `itemId` inside one `TurnBlock` per `turnId` (`E04`, `E05`). Desktop uses **one persistent auto-reconnecting WebSocket** (`DaemonClient` with `?sinceSeq=`) shared across thread switches, backed by per-session `turnItemsReducer` stores (`E05-S01`). |
| **Relative Asset Paths in `apps/desktop`** | All Desktop icons and brand assets use `./braid-logo.png`, `./harness-logo.png`, `./favicon.png` so Vite dev and packaged Electron `file://` builds resolve identically (`E08-S04`). |
| **Git Safety & GCP `<$40/mo` Cap** | Land all work on `feat/universal-harness` (never commit/push directly to `main`, never commit keys/secrets). Keep Cloud Run `min_instances = 0`, idle shutdown timers, and `deploy/budget-guard` intact (`E14-S06`, `E14-S07`). |

---

## 3. Seven-Phase Delivery Roadmap (`Phase 0` → `Phase 6`)

```mermaid
flowchart LR
    P0["Phase 0: Safety, Isolation & Mirages<br/>E01 (5) · E02 (5) · E03 (4) = 14 stories"]
    P1["Phase 1: Typed Turn-Items v2 & Clients<br/>E04 (4) · E05 (4) = 8 stories"]
    P2["Phase 2: ProcessManager, Tasks & PtyHost<br/>E06 (5) · E07 (3) = 8 stories"]
    P3["Phase 3: OKLCH Tokens, UX & Responsive<br/>E08 (4) · E09 (5) = 9 stories"]
    P4["Phase 4: Daemon, KV-Cache & Small Models<br/>E10 (4) · E11 (5) = 9 stories"]
    P5["Phase 5: Search, FileHistory & Subagents<br/>E12 (3) · E13 (5) = 8 stories"]
    P6["Phase 6: Extensibility, Cloud Spaces & Channels<br/>E14 (7) = 7 stories"]

    P0 --> P1
    P0 --> P2
    P1 --> P3
    P2 --> P3
    P1 --> P4
    P2 --> P5
    P4 --> P5
    P3 --> P6
    P4 --> P6
    P5 --> P6
```

---

## 4. Complete 14-Epic Index (`63` Stories Total)

> Severity breakdown uses **primary story priority** (`32` `P0`, `23` `P1`, `8` `P2` = **63 stories total**; minor/secondary items tagged alongside `P0`/`P1` stories bring total gap coverage across `01`–`05` to **100%**).

| Epic | Phase | Blueprint Title | Stories | `P0` / `P1` / `P2` | Primary Scope & Packages |
| :--- | :-: | :--- | :-: | :-: | :--- |
| **[E01](./epics/E01-session-isolation-and-concurrency.md)** | 0 | Session Isolation, Concurrency & Crash-Resilient Transcripts | **5** | 5 / 0 / 0 | `SessionRuntimeRegistry`, worktree `workspaceDir` authority, per-window `WorkspaceWatcher`, non-fatal tool errors, `tool.call_started` order, crash-safe async `JsonlTree` (`core`, `tools`, `storage`, `gateway`, `desktop`) |
| **[E02](./epics/E02-security-sandboxing-and-approvals.md)** | 0 | Security Boundaries, Sandboxing & Approval Integrity | **5** | 5 / 0 / 0 | `PathGuard` containment/`.env`/`~/.ssh`, Seatbelt Homebrew+`.git/hooks` + `sandbox:"escalate"`, `/ws/pty` env strip + `X-Harness-UI-Cap`, single-UUID FIFO scoped permissions, `TwoStageXmlSafetyClassifier` + `audit_log` (`sandbox`, `tools`, `storage`, `gateway`, `cli`, `desktop`) |
| **[E03](./epics/E03-desktop-mirages-and-settings-hygiene.md)** | 0 | Desktop Surface Mirages & Settings/Web Hygiene | **4** | 2 / 1 / 1 | `DiffViewer` disk save, Gateway `/redo` & `/fork` + Rewind transcript refresh, wire/clean dead `WorkbenchSettings`, delete dead `TerminalPane.tsx` & fix `apps/web` `"Tauri v2"` copy (`desktop`, `gateway`, `storage`, `web`) |
| **[E04](./epics/E04-turn-items-v2-protocol-and-engine.md)** | 1 | Harness Turn Items v2 Protocol, Engine Emission & Replay Persistence | **4** | 3 / 1 / 0 | `HarnessEventEnvelopeV2` (`seq`, 10 `TurnItem`s) + v2→legacy adapter, `AgentEngine` interleaved emission & reasoning persistence & close-all invariant, SQLite `LocalSqliteStorageAdapter` + `/turns` + `/events?sinceSeq=`, live `output`/`argsJson`/`diff` emission (`core`, `tools`, `storage`, `gateway`, `cli`) |
| **[E05](./epics/E05-streaming-clients-desktop-tui-acp.md)** | 1 | Streaming Clients: Reconnecting `DaemonClient`, Interleaved Renderers, TUI & ACP | **4** | 2 / 1 / 1 | Single auto-reconnecting WS `DaemonClient` + per-session `turnItemsReducer`, `TurnBlock`/`ThinkingBlock`/inline `ApprovalCard`/diffs/nested subagents, turn footer/sticky scroll/adjacency grouping, Ink TUI/JSON-RPC/ACP migration (`desktop`, `channels`) |
| **[E06](./epics/E06-process-manager-and-background-tasks.md)** | 2 | Agent `ProcessManager`, `OutputStore` & Unified `TaskRegistry` | **5** | 3 / 1 / 1 | Detached `kill(-pgid)` + `/dev/null` + `cwd`/login-env, disk `OutputStore` (head 4KB + tail 16KB) + live output deltas, adaptive `yieldMs` auto-bg + `task_*` tools, SQLite `TaskRegistry` + `NotificationQueue` + 45s stall detector, restart `lost` reconciliation + semantic exit codes (`tools`, `core`, `storage`, `sandbox`, `gateway`, `cli`, `desktop`) |
| **[E07](./epics/E07-persistent-pty-host-and-terminal-ux.md)** | 2 | Persistent `PtyHost`, Inline `CommandCard` & Shared User↔Agent Terminal UX | **3** | 0 / 2 / 1 | `PtyHost` persistent daemon PTYs w/ scrollback replay & per-tab restart, inline ANSI `CommandCard` + dock cleanup + Tasks drawer, `!cmd` bash mode & selection-to-agent (`gateway`, `tools`, `channels`, `desktop`) |
| **[E08](./epics/E08-oklch-design-system-and-a11y.md)** | 3 | Flagship OKLCH Design System, Token Hygiene & Accessibility | **4** | 2 / 2 / 0 | OKLCH theme generator + 6-size/4-radius/density tokens, `styles.css` codemod + `stylelint` + WCAG AA contrast test (`>= 4.5:1`), WCAG 2.2 focus/ARIA/motion/`1.5px` icons, `EmptyState` + `Toast` + `./` asset verification (`desktop`) |
| **[E09](./epics/E09-flagship-chrome-transcript-and-responsive-layout.md)** | 3 | Flagship Chrome Simplification, Transcript De-Emphasis & Responsive Layout | **5** | 0 / 5 / 0 | Calm Welcome (`<= 15` controls / `1` empty state), remove `ActivityBar`/`ProjectThreadStrip`/`TitleBar` clutter + inline comment-to-steer, Shiki + virtualization + consolidated `SmartComposer`, 9-section `SettingsView` + 100%-coverage `⌘K`, responsive `1280`/`960`/`720`/`560×480` + visual diffs (`desktop`) |
| **[E10](./epics/E10-shared-daemon-onboarding-and-ergonomics.md)** | 4 | Shared Local Daemon, Persisted Cron, Hot-Reload Secrets, Onboarding & Power-User Ergonomics | **4** | 0 / 3 / 1 | `~/.harness/daemon.json` auto-attach across Desktop/TUI/`ask`/ACP, SQLite-persisted `CronScheduler`, hot-reload Keychain secrets + Onboarding Wizard + `harness doctor`, unified `.harness/commands/*.md` + `~/.harness/keybindings.json` + context telemetry (`cli`, `gateway`, `storage`, `core`, `channels`, `desktop`) |
| **[E11](./epics/E11-kv-cache-compaction-and-small-models.md)** | 4 | KV-Cache Prefix Hygiene, LLM Compaction & Local/Small-Model Reliability | **5** | 4 / 1 / 0 | Anthropic `cacheControl` + prefix-stable `planMode`/`ToolSearch` + cache-break detector + `AGENTS.md` caps, LLM `CompactionPipeline` + `413` recovery + `session_search`, Ollama `/api/show` ctx + `num_ctx` + `<think>` parser, tolerant fenced/XML recovery + all-tool alias repair + simple `edit` + `3×` loop breaker, offline `inkling-2-mini` fixture suite (`core`, `tools`, `cli`, `storage`) |
| **[E12](./epics/E12-indexing-mentions-search-and-lsp.md)** | 5 | Ripgrep Codebase Indexing, Real `web_search`, Rich `@` Mentions & LSP Diagnostics | **3** | 1 / 2 / 0 | `rg --json` / `rg --files` w/ `.gitignore` + `--fixed-strings` fallback + real `web_search` providers, unlimited server-side `@file`/`@folder`/`@symbol`/`@git`/`@diagnostics`/`@url`, lazy `LspClient` in ACP & post-edit diagnostics (`tools`, `gateway`, `core`, `channels`, `cli`, `desktop`) |
| **[E13](./epics/E13-file-history-checkpoints-and-worktree-subagents.md)** | 5 | Non-Destructive `FileHistory` Time-Travel & Worktree-Isolated Subagent/Swarm Orchestration | **5** | 2 / 2 / 1 | Pre-edit `FileHistory` (zero `git clean -fd`) + SQLite redo stack, Turn-Dot time-travel popover + *Edit & resubmit*, worktree-isolated & background `spawn_subagent` + `node_modules` setup, `.agent.md` `AgentRegistry` + `CacheSafeParams` fork + Two-Model Plan/Act routing, live `CoordinatorMode`/`SwarmMailbox`/`SharedTaskGraph`/`SharedArtifactManager` (`storage`, `tools`, `orchestration`, `extensibility`, `core`, `gateway`, `cli`, `desktop`) |
| **[E14](./epics/E14-extensibility-cloud-spaces-and-channels.md)** | 6 | Live Extensibility, Cloud Remote Spaces (`envd` + GCE Spot), Messaging Channels & Prod Ops | **7** | 3 / 2 / 2 | Preserve MCP `jsonSchema()` + `.mcp.json` boot + `/api/mcp`, frozen `<available_skills>` + `activate_skill`/`skill_manage`, live `PluginHost` hooks + `render_canvas` OKLCH embeds, `harness mcp-serve` + `AutoDream` + `EgressProxy`, fail-closed `SpaceSandboxSession`, `EnvdServer` FS/port/idle/Spot flush + `RoomActor` Yjs persistence, `cloud-entry.ts` + concrete GCP/`budget-guard` clients + signed Telegram/Slack/Discord/WhatsApp webhooks (`extensibility`, `tools`, `core`, `sandbox`, `gateway`, `storage`, `channels`, `cli`, `desktop`, `envd`, `budget-guard`) |
| **Total** | **0–6** | **14 Modular Epic Blueprints** | **63** | **32 / 23 / 8** | **100% P0, P1 & P2 Gap Coverage** |

---

## 5. Verification & CI Gates

### 5.1 Standard Monorepo Gates (Required After Every Story/Epic PR)
```bash
NO_PROXY=localhost,127.0.0.1 bun test
bun test deploy/budget-guard
bun run typecheck
bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build
bun run --cwd apps/web typecheck && bun run --cwd apps/web build
```

### 5.2 Phase Exit Gates
- **Phase 0 (`E01`–`E03`):** Concurrent 2-session isolation test, worktree cleanliness test, Seatbelt `bun --version` + `.git/hooks` `EPERM` test, `PathGuard` `.env`/`~/.ssh` test, `/ws/pty` zero-secret check, single-UUID FIFO approval test, `JsonlTree` truncated-tail recovery, DiffViewer Save & `/redo`/`/fork` roundtrip.
- **Phase 1 (`E04`–`E05`):** Recorded v2 TurnItem event log vs `GET /api/sessions/:id/turns` deep equality check; `?sinceSeq=` reconnect recovery with 0 duplicate bubbles; TUI/RPC/ACP v2 stream verification.
- **Phase 2 (`E06`–`E07`):** `ProcessManager` grandchild cleanup (`0` survivors), adaptive `yieldMs` auto-backgrounding, head+tail spill verification, 45s stall detector, `lost` reconciliation, PTY scrollback replay across dock collapse & tab-switch.
- **Phase 3 (`E08`–`E09`):** `stylelint` (`0` hex outside `tokens.css`, `<= 6` font sizes, `<= 4` radii), WCAG AA relative-luminance matrix (`>= 4.5:1` / `>= 3.0:1`), ⌘K 100%-coverage test, Electron `file://` `./` asset verification, Welcome `<= 15` controls / `1` empty state, Playwright/Electron visual diffs at `1440`/`1024`/`800`/`720×600` & `200%` scale.
- **Phase 4 (`E10`–`E11`):** Shared `~/.harness/daemon.json` CLI↔Desktop attach test, persisted SQLite cron test, Keychain hot-reload without PID change, Anthropic `cacheControl` & byte-stable prefix test across `planMode`/`ToolSearch`, LLM compaction + `413` recovery + offline `inkling-2-mini` fixture suite.
- **Phase 5 (`E12`–`E13`):** `rg` fixed-strings fallback + `.gitignore` compliance, unlimited `@` search + bounded resolution, post-edit LSP diagnostics, non-destructive `FileHistory` rewind keeping untracked files intact, parallel worktree `spawn_subagent` isolation + `.agent.md` allowlist enforcement.
- **Phase 6 (`E14`):** MCP `jsonSchema()` retention, live plugin hooks w/ exact `toolCallId`, `render_canvas` CSP + OKLCH sync, `environment: "cloud"` `503` fail-closed guard, `envd` FS/idle/Spot preemption flush, `RoomActor` Yjs SQLite reload, signed webhook `401`/dispatch & `bun test deploy/budget-guard`.

---

## 6. Risk Safeguards
1. **Cross-Epic Interface Stability:** Keep `v2-legacy-adapter.ts` active throughout Phase 1 until `V3-E05-S04` completes Ink TUI, JSON-RPC, ACP, and channel migration.
2. **Design Migration Ordering:** Implement `E08-S01` → `E08-S02` (tokens + lint) → `E09-S01` (defaults) → `E09-S02`/`S03`/`S04`/`S05` sequentially so every PR compiles and boots cleanly without Electron bundling regressions.
3. **Small-Model Regression Shield:** Gate every `AgentEngine` or tool schema change against `V3-E11-S05`'s offline `inkling-2-mini` / Qwen / Llama fixture suite.
4. **Budget & Security Safety:** Keep Cloud Run `min_instances = 0`, `EnvdServer` idle timers enabled, and `deploy/budget-guard` tests green before deploying remote cloud changes (`E14-S07`).

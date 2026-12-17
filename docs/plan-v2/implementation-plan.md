# Braid v2 Implementation Plan & Target Architecture

> **Status:** Flagship v2 Execution Plan (extends and supersedes [`../roadmap/v2-epics-and-stories.md`](../roadmap/v2-epics-and-stories.md) and [`../architecture/v1-codebase-gap-analysis.md`](../architecture/v1-codebase-gap-analysis.md))  
> **Companion Docs:** [Research Master Index](../research/v2/00-README.md) · [Epics & Stories Backlog](./epics-and-stories.md) · Research Deep Dives [`01`](../research/v2/01-current-state-audit.md) · [`02`](../research/v2/02-turn-streaming-events.md) · [`03`](../research/v2/03-terminal-background-tasks.md) · [`04`](../research/v2/04-design-system-ux.md) · [`05`](../research/v2/05-architecture-scaling-gaps.md)

---

## 1. Strategic Objective & Guiding Principles

Braid already possesses the core building blocks of a universal multi-channel agent harness across `packages/*`, `apps/desktop`, `apps/web`, `apps/envd`, and `deploy/*`. The v2 implementation plan bridges the **"tested islands, disconnected bridges"** gap to reach flagship parity with Claude Code, OpenAI Codex, Google Antigravity, GitHub Copilot Agent, Amp, Hermes, `fx`, `pi`, `omp`, and `opencode` across six ordered phases:

1. **Fix correctness, security, and surface mirages first (Phase 0)** before refactoring protocols or chrome.
2. **Unify live streaming and persisted replay on one typed item model (Phase 1)** so live turns and reloaded turns render identically in chronological arrival order.
3. **Make shell execution and background work first-class (Phase 2)** with process-group cleanup, adaptive backgrounding, unified task tracking, wake-on-complete notifications, and sanitized persistent PTYs.
4. **Strip desktop chrome to flagship calm (Phase 3)** with a generated OKLCH design system, AA-guaranteed contrast, 3-region default layout, inline approvals/diffs, and real responsive breakpoints.
5. **Harden daemon scaling, KV-cache efficiency, and small local models (Phase 4)** so multi-client concurrency, Anthropic/provider prompt caching, LLM compaction, and `ollama/inkling-2-mini` work reliably out of the box.
6. **Complete the flagship capability surface (Phase 5)** with `rg`-backed indexing and rich `@` mentions, lazy post-edit LSP diagnostics, non-destructive `FileHistory` rewind, worktree-isolated `.agent.md` subagents, live MCP/Skill/Plugin wiring, and honest `envd` Cloud Spaces under the `<$40/mo` GCP budget.

---

## 2. Non-Negotiable `AGENTS.md` Architecture Invariants

Every phase and story MUST preserve all invariants defined in [`AGENTS.md`](../../AGENTS.md):

| Invariant | Enforcement in v2 Design |
| :--- | :--- |
| **Runtime & Toolchain (`bun` / `bunx --bun`)** | Never invoke bare `node`, `npm`, or `npx` in scripts, build steps, or tests. Use `NO_PROXY=localhost,127.0.0.1` for local tests and loopback calls to Ollama (`http://127.0.0.1:11434/v1`) and Electron Desktop Daemon (`http://127.0.0.1:18789`, fallback `18790`). |
| **Byte-Stable Frozen Session Memory & Workspace Snapshots** | Keep `MEMORY.md`, `USER.md`, `AGENTS.md`, and `[WORKSPACE]` snapshots byte-stable per session for KV-cache efficiency. Dynamic state (`planMode`, steer messages, post-edit diagnostics, `<task-notification>`) MUST be injected as tail `<system-reminder>` user blocks—**never** by mutating the frozen top-level `systemPrompt`. |
| **Fail-Closed Permissions** | `ToolRegistry`, `StreamingToolExecutor`, `ApprovalPolicyEngine`, and `TwoStageXmlSafetyClassifier` MUST default to `"ask"` or `"deny"` on timeout, disconnect, malformed classifier XML, missing cloud sandbox, or hook throw. Never fall back silently to host execution or auto-allow. |
| **No Duplicate Assistant Bubbles & Single Persistent Desktop Connection** | `TurnItems v2` deltas (`item.delta`, `tool.output_delta`) attach strictly to existing `TurnItem` IDs within one `TurnBlock` per `turnId`—never spawning extra assistant bubbles per step. Desktop consolidates dual WS+SSE fan-out onto **one persistent reconnecting connection** shared across thread switches, backed by per-session client stores and `sinceSeq` replay. |
| **Relative Asset Paths in `apps/desktop`** | All icons and images in `apps/desktop` MUST use relative paths (`./harness-logo.png`, `./braid-logo.png`, `./favicon.png`) so packaged Electron `file://` builds and Vite dev mode both resolve assets cleanly. |
| **Git Safety** | All implementation work lands on feature branch `feat/universal-harness` (or child branches merged into it); never commit or push directly to `main`, and never commit API keys or secrets. |

---

## 3. Target v2 System Architecture

### 3.1 Unified Daemon, Multi-Client & Cloud Spaces Topology

```mermaid
flowchart TB
    subgraph Clients["Multi-Client Surfaces"]
        Desktop["Braid Desktop (Electron 35 + React 19)<br/>Single Persistent WS + Per-Session Item Store + OKLCH UI"]
        CLI["harness TUI / ask (Ink CLI)<br/>Auto-Attach via ~/.harness/daemon.json"]
        IDE["IDE ACP Bridge (VS Code / Zed / Neovim)<br/>harness acp --attach + LspClient"]
        Channels["Messaging Channels & Thin Web UI<br/>Telegram / Slack / Discord / WhatsApp / /ui"]
    end

    subgraph Daemon["Shared Local Daemon (packages/gateway + packages/cli · :18789 / :18790)"]
        API["Hono HTTP + Multiplexed WS Control Plane<br/>Bearer Token + UI Capability Token + sinceSeq Replay"]
        SessReg["SessionRuntimeRegistry (Per-Session Isolated State)<br/>modelId · effort · planMode · approvalMode · workspaceDir · budget"]
        Lane["LaneScheduler<br/>Per-Session Serial Turns + Steer Queue + Wake-on-Complete"]
        Engine["AgentEngine v2<br/>KV-Cache Prompt Builder + Item Emitter + Small-Model Recovery + Loop Breaker"]
        Exec["StreamingToolExecutor v2<br/>Single-UUID Approval Queue + TwoStageXmlClassifier + Path/Secret Guard"]
        ProcMgr["ProcessManager + OutputStore + PtyHost<br/>Process-Group Kill + Adaptive Yield + Persistent Sanitized PTYs"]
        TaskReg["TaskRegistry + NotificationQueue<br/>Unified Bash / Subagent / Cron / AutoDream Lifecycle"]
        Ext["Wired Extensibility Layer<br/>McpManager (jsonSchema) + SkillLoader + PluginHost + AgentRegistry"]
        Orch["SubagentOrchestrator + WorktreeManager<br/>Worktree Isolation + Async Subagents + CacheSafe Fork"]
    end

    subgraph Storage["Durable Local Persistence (~/.harness/)"]
        SQLite["SqliteStore (bun:sqlite WAL + FTS5)<br/>sessions · event_replay_log · tasks · cron · worktrees · redo_stack · grants · audit_log"]
        Transcript["Async JsonlTree (turn_item + message entries)<br/>Crash-Tolerant Tail Recovery + Turn Reconciliation"]
        FileHist["Content-Addressed FileHistory + Scoped ShadowGit<br/>Pre-Edit @vN Backups (No Destructive git clean -fd)"]
    end

    subgraph Cloud["Optional Cloud Remote Spaces (GCP <$40/mo)"]
        CloudGw["Cloud Run Gateway (min=0, max=3) + Persisted RoomActor<br/>Yjs Y.Doc Snapshots + Fenced Leases + BudgetGuard ($25/$35/$40)"]
        SpaceVM["GCE Spot gVisor / Docker Space (apps/envd)<br/>WSS PTY/Exec + FS RPC + Port Forward + 15m Idle + 30s Preemption Flush"]
        Egress["Zero-Trust EgressProxy<br/>MITM Placeholder Secret Injection + Domain Allowlist"]
    end

    Desktop <-->|"Single Reconnecting WS (seq)"| API
    CLI <-->|"WS / HTTP"| API
    IDE <-->|"stdio JSON-RPC <-> WS"| API
    Channels <-->|"Verified Webhook / Poll"| API

    API --> SessReg --> Lane --> Engine
    Engine --> Exec
    Exec --> ProcMgr
    ProcMgr --> TaskReg
    Orch --> TaskReg
    TaskReg -->|"NotificationQueue / Wake"| Lane
    Engine <--> Ext
    Engine <--> Orch
    API <--> SQLite
    Engine <--> Transcript
    Exec --> FileHist
    Exec --> SQLite
    ProcMgr -->|"Attach / Replay Ring"| API

    API -.->|"environment: cloud (fail-closed)"| CloudGw
    CloudGw <-->|"Bearer WSS"| SpaceVM
    SpaceVM -->|"Outbound HTTPS"| Egress
```

### 3.2 End-to-End Turn Event & Background Task Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant U as "Desktop / TUI Client"
    participant G as "Gateway (seq + SQLite Replay)"
    participant E as "AgentEngine v2 (SessionRuntime)"
    participant X as "StreamingToolExecutor v2"
    participant P as "ProcessManager / Sandbox"
    participant R as "TaskRegistry + NotificationQueue"

    U->>G: "POST /api/sessions/:id/turns (prompt + @mentions)"
    G->>E: "Enqueue on LaneScheduler (resolved session.workspaceDir)"
    E-->>G: "turn.started (seq 101) + item.started user_message ord=0"
    E-->>G: "step.started (stepIndex=0)"
    E-->>G: "item.started reasoning -> item.delta summary -> item.completed (durationMs)"
    E-->>G: "item.started agent_message -> item.delta text -> item.completed"
    E-->>G: "item.started tool_call (bash: 'bun run dev', status=pending)"
    E->>X: "Dispatch tool_call (single UUID requestId)"
    X->>X: "Check Path Guard + ApprovalPolicy + TwoStageXmlClassifier"
    X-->>G: "item.updated (status=awaiting_approval, requestId)"
    G-->>U: "Stream monotonic seq frames -> Inline ApprovalCard"
    U->>G: "POST /api/permissions/:requestId (allow, scope=allow_session)"
    X->>X: "Persist scoped grant + audit_log"
    X-->>G: "item.updated (status=in_progress)"
    X->>P: "spawn(detached pgid, stdin=/dev/null, Seatbelt/bwrap, yieldMs=10000)"

    loop "Live output throttled 100ms / 8KB"
        P-->>G: "item.delta (field=output, chunk) -> OutputStore spill file"
        G-->>U: "Live tail inside inline CommandCard (no duplicate bubbles)"
    end

    Note over P,R: "Still running at yieldMs=10s -> Adaptive Auto-Background"
    P->>R: "Register task t_42 (kind=bash, status=running, outputPath, pgid)"
    X-->>G: "item.completed tool_call (backgrounded=true, taskId=t_42, head+tail)"
    R-->>G: "task.started (t_42) -> Tasks Panel pill"
    E-->>G: "step.completed + turn.completed (status=completed, usage, costUsd)"

    Note over P,R: "Later: dev server exits or stalls on prompt (45s)"
    P->>R: "Mark t_42 failed (exitCode=1)"
    R-->>G: "task.completed (t_42) + OS Notification"
    R->>E: "Enqueue <task-notification> into NotificationQueue (wake if idle)"
    Note over U,G: "On reconnect: WS ?sinceSeq=N replays SQLite event_replay_log or falls back to GET /turns"
```

---

## 4. Core Protocol & Subsystem Summaries

### 4.1 Harness Turn Items v2 Protocol (`packages/core/src/types.ts`, `packages/gateway/src/server.ts`)
- **Envelope (`HarnessEventEnvelopeV2`):** `{ v: 2, seq: number, sessionId, turnId?, itemId?, parentItemId?, timestamp }` with gap-free monotonic `seq` per session persisted via `LocalSqliteStorageAdapter` (`event_replay_log`).
- **Turn & Step Events:** `turn.started`, `step.started`, `step.retrying`, `step.completed`, `turn.completed { status: "completed" | "interrupted" | "failed", usage, costUsd, durationMs, apiDurationMs, stepCount, retryCount }`, `turn.plan_updated`, `turn.diff_updated`, `turn.usage_updated`.
- **Item Lifecycle Events:** `item.started`, `item.delta { itemId, field: "text" | "summary" | "raw" | "output" | "argsJson", delta, partIndex?, stream? }`, `item.updated`, `item.completed` (authoritative full item).
- **10 `TurnItem` Kinds:** `user_message` (`origin: "prompt" | "steer" | "queued_follow_up"`), `agent_message`, `reasoning` (`summary[]`, `raw?`, `redacted?`, `durationMs`), `tool_call` (with `toolKind`, `status: pending | awaiting_approval | in_progress | completed | failed | rejected | cancelled`, bounded `output`, `resultRef`, inline `approval`, inline `diff`), `plan`, `subagent`, `compaction`, `canvas`, `notice`, `checkpoint`.
- **Close-All-Open Invariant:** Before emitting `turn.completed`, `AgentEngine` emits terminal `item.completed` (`cancelled` or `failed`) for every open item so UI cards never stay spinning.
- **Single Live/Replay Shape:** `JsonlTree` appends `turn_item` entries alongside byte-stable model `message` entries; `GET /api/sessions/:id/turns` returns persisted `TurnItem[]` (synthesizing ordered items for legacy sessions). A gateway v2→legacy adapter keeps thin web/channel consumers working during migration.

### 4.2 Terminal `ProcessManager`, Unified `TaskRegistry` & Persistent `PtyHost` (`packages/tools`, `packages/gateway`)
- **`ProcessManager` (`packages/tools/src/process/process-manager.ts` `[NEW]`):** Detached process groups (`kill(-pgid)` `SIGTERM` → 2s → `SIGKILL`), `stdin: "/dev/null"` unless `tty: true`, per-session `cwd` via `pwd -P` trailer, and sanitized login-shell env snapshot (`*_KEY`/`*_TOKEN`/vault vars stripped).
- **`OutputStore` (`packages/tools/src/process/output-store.ts` `[NEW]`):** Append-only `.harness/tasks/<session>/<taskId>.log` + 64 KB in-memory ring; inline return = head 4 KB + tail 16 KB with `ResultOffloader`/`read_tool_result` handle.
- **Adaptive Yield & Task Tools:** `bash` accepts `yieldMs` (default 10s), `background?: boolean`, `tty?: boolean`, and `sandbox?: "escalate"`. Exceeding `yieldMs` or timeout auto-backgrounds instead of killing and returns `{ taskId, outputPath, tail }`. Paired with `task_output`, `task_input` (PTY, `ask` permission), `task_stop`, and `task_list`.
- **Unified `TaskRegistry` & `NotificationQueue` (`packages/core/src/task-registry.ts` `[NEW]`):** Tracks `bash`, `subagent`, `cron`, and `dream` tasks in SQLite (`tasks` table), marks orphans `lost` on daemon restart, runs a 45s prompt-stall detector, and injects `<task-notification>` into the next turn (with optional idle wake).
- **Persistent `PtyHost` (`packages/gateway/src/pty-host.ts` `[NEW]`):** Decouples PTY lifetime from WebSocket/React mount (`POST /api/pty`, `/ws/pty?id=`, `DELETE /api/pty/:id`), replays scrollback ring on reattach, sanitizes env (zero leaked API keys), and supports attaching to agent tasks from inline `CommandCard`.

### 4.3 Flagship Desktop Design System (`apps/desktop`)
- **OKLCH Token System:** Generated from `(base, accent, contrast)` supporting System / Dark / Light × Standard / High Contrast (retiring 3 redundant dark themes). Fixes WCAG AA failures: neutral high-contrast primary button (`#ECEDEF` on `#0E0F11`, `16.4:1` vs old `2.49:1`) and `--text-3` (`#8B9099`, `5.3:1+` vs old `4.05:1`).
- **Strict Scales:** 6 integer typography sizes (`24/16/14/13/12/13-mono`), 4 radii (`4/6/12/full`), 4px spacing ladder, zero raw hex outside token files (enforced by `stylelint`).
- **Calm 3-Region Layout:** Default launch shows Sidebar + Transcript + Composer only (Inspector & Terminal closed; StatusBar off by default; ActivityBar & ProjectThreadStrip removed; TitleBar reduced 13→4 controls). Welcome screen drops from ~40 controls & 3 empty states to ≤15 controls & 1 empty state.
- **Responsive Breakpoints:** Wide (`≥1280px`), Medium (`960–1279px` auto-collapses sidebar when inspector opens), Compact (`720–959px` overlay sidebar + full-pane inspector), Narrow (`<720px` single-column, `BrowserWindow` min `560×480`), Allotment snap-to-collapse.

---

## 5. Phased Implementation Roadmap

```mermaid
flowchart LR
    P0["Phase 0: P0 Safety,<br/>Integrity & Mirages<br/>(E1 · 5 stories)"] --> P1["Phase 1: Typed Turn-Item<br/>& Streaming Protocol<br/>(E2 · 5 stories)"]
    P0 --> P2["Phase 2: ProcessManager,<br/>TaskRegistry & PtyHost<br/>(E3 · 5 stories)"]
    P1 --> P3["Phase 3: Flagship UI,<br/>OKLCH & Responsive<br/>(E4 · 4 stories)"]
    P2 --> P3
    P1 --> P4["Phase 4: Shared Daemon,<br/>KV-Cache & Small Models<br/>(E5, E6, E7 · 7 stories)"]
    P2 --> P5["Phase 5: Indexing, Subagents,<br/>Checkpoints, Ext & Cloud<br/>(E8–E12 · 15 stories)"]
    P4 --> P5
```

| Phase | Goal & Exit Gate | Epics & Stories | Primary Packages / Apps |
| :--- | :--- | :--- | :--- |
| **Phase 0: P0 Safety, Integrity & Mirage Fixes** | Eliminate all data-corrupting bugs, security holes, singleton races, and fake UI controls before protocol/UI refactors. **Exit gate:** concurrent sessions isolated, worktree threads edit worktrees, Seatbelt runs `bun`/`git` while blocking `.git/hooks`, single-UUID approval queue + `TwoStageXmlSafetyClassifier` wired, `DiffViewer` save & Rewind/Redo/Fork work end-to-end. | **`E1`** (`E1-S1`..`E1-S5`) | `packages/core`, `packages/tools`, `packages/sandbox`, `packages/storage`, `packages/gateway`, `packages/cli`, `apps/desktop` |
| **Phase 1: Unified Typed Turn-Item & Streaming Event Protocol** | Replace flat turn concatenation with `HarnessEventEnvelopeV2` (`seq`, `item.*`), persisted `turn_item` replay, single auto-reconnecting `DaemonClient`, and interleaved Desktop `TurnBlock` rendering. **Exit gate:** live and reloaded turns render identically; reasoning persists; cancelled turns settle all items; background threads never lose events. | **`E2`** (`E2-S1`..`E2-S5`) | `packages/core`, `packages/gateway`, `packages/storage`, `packages/cli`, `apps/desktop` |
| **Phase 2: Terminal `ProcessManager`, Background `TaskRegistry` & Sanitized `PtyHost`** | Enable long-running dev servers, live streamed output, unified background task management with wake-on-complete, and persistent sanitized PTYs. **Exit gate:** `bun run dev` auto-backgrounds cleanly, `ProcessManager` leaves 0 orphan grandchildren, collapsing dock preserves shells, PTY env leaks 0 secrets. | **`E3`** (`E3-S1`..`E3-S5`) | `packages/tools`, `packages/core`, `packages/storage`, `packages/gateway`, `apps/desktop` |
| **Phase 3: Flagship UI Simplification, OKLCH Design System & Responsive Layout** | Deliver calm 3-region Desktop workbench, AA-verified OKLCH tokens, humanized transcripts, consolidated composer, Shiki + virtualization, and `720×600` responsiveness. **Exit gate:** welcome ≤15 controls / 1 empty state, 0 hex outside tokens, all contrast pairs ≥4.5:1, 100% ⌘K coverage, screenshot diffs pass at 1440/1024/800px. | **`E4`** (`E4-S1`..`E4-S4`) | `apps/desktop` |
| **Phase 4: Daemon/SQLite Persistence, KV-Cache Compaction & Small-Model Reliability** | Share one local daemon across Desktop/CLI/ACP, hot-reload Keychain secrets, achieve Anthropic prompt cache hits + LLM compaction, and make `ollama/inkling-2-mini` rock-solid. **Exit gate:** `harness tui` attaches to Desktop daemon, Anthropic `cacheReadTokens > 0` across steps, Ollama `/api/show` sets real `contextBudget` + tolerant recovery + 3× loop breaker. | **`E5`** (`E5-S1`..`E5-S3`), **`E6`** (`E6-S1`..`E6-S2`), **`E7`** (`E7-S1`..`E7-S2`) | `packages/core`, `packages/cli`, `packages/gateway`, `packages/storage`, `packages/tools`, `apps/desktop` |
| **Phase 5: Codebase Indexing, Worktree Subagents, Time-Travel Checkpoints, Extensibility & Cloud Spaces** | Ship `rg`-backed search + rich `@` mentions + lazy LSP diagnostics, non-destructive `FileHistory` rewind, worktree-isolated `.agent.md` subagents, live MCP/Skill/Plugin wiring, and honest `envd` Cloud Spaces + messaging webhooks. **Exit gate:** `grep` uses `rg`, rewind preserves untouched files, MCP tools keep full JSON Schema, skills/plugins activate live, `"Cloud"` threads run in `envd` or fail closed. | **`E8`** (`E8-S1`..`E8-S3`), **`E9`** (`E9-S1`..`E9-S2`), **`E10`** (`E10-S1`..`E10-S3`), **`E11`** (`E11-S1`..`E11-S4`), **`E12`** (`E12-S1`..`E12-S3`) | All `packages/*`, `apps/desktop`, `apps/envd`, `apps/web`, `deploy/budget-guard` |

---

## 6. Verification & Regression Gate Plan

Every PR and phase milestone MUST pass the standard repository gates from [`AGENTS.md`](../../AGENTS.md) plus phase-specific automated suites:

### 6.1 Standard Monorepo Gates (Required on Every Phase)
```bash
NO_PROXY=localhost,127.0.0.1 bun test
bun test deploy/budget-guard
bun run typecheck
bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build
bun run --cwd apps/web typecheck && bun run --cwd apps/web build
```

### 6.2 Phase-Specific Automated Verification Gates

| Gate | Target Phase(s) | Concrete Test / Assertion |
| :--- | :---: | :--- |
| **Concurrency, Security & Mirage Suite** | Phase 0 | Concurrent 2-session test proving `modelId`/`planMode`/`approvalMode`/`workspaceDir` never bleed across sessions; Seatbelt test running `bun --version` and verifying writes to `.git/hooks/pre-commit` and `.harness/x` fail; FS tool path-traversal test rejecting `../../.ssh/id_rsa` and `.env`; `StreamingToolExecutor` test proving `ENOENT` in parallel `read` does not abort sibling reads; `JsonlTree` truncated-tail recovery test; Desktop/Gateway roundtrip tests for `allow_session`, `DiffViewer` disk write, `/rewind`, `/redo`, and `/fork`. |
| **Turn-Items v2 Live = Replay Parity** | Phase 1 | Record a full v2 turn event log (thinking → text → tool w/ approval → steer → text → interrupted/completed), feed live events through `turnItemsReducer`, compare normalized output against `GET /api/sessions/:id/turns` snapshot — **must be deeply identical**. Assert reconnect with `sinceSeq` recovers dropped events from SQLite `event_replay_log` without creating duplicate assistant bubbles. |
| **Process Tree, Yield & PTY Hygiene** | Phase 2 | `ProcessManager` unit test spawns `sh -c 'sleep 100 & sleep 100'`, cancels/kills, asserts 0 surviving child PIDs; adaptive yield test transitions long command to `taskId` with head+tail + spill file; daemon restart test marks orphaned `running` tasks `lost`; `/ws/pty` env audit asserts `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `HARNESS_DAEMON_TOKEN` are absent; tab-switch/dock-collapse test verifies PTY survives and replays scrollback on reattach. |
| **WCAG AA Contrast, Token Lint & Visual Diffs** | Phase 3 | Automated relative-luminance contrast test over all OKLCH token pairs (Dark + Light × Standard + High Contrast) enforcing `≥ 4.5:1` for text (`--primary-bg/--primary-fg`, `--text-1/2/3`, `--accent`, `--success/--warn/--danger`) and `≥ 3:1` for non-text UI; `stylelint` (`declaration-strict-value`) verifying `0` raw hex literals, `≤ 6` font sizes, and `≤ 5` radii outside token definitions; Electron/Playwright visual screenshot diff across **Welcome**, **Conversation**, and **Review** states at **`1440px`**, **`1024px`**, and **`800px`** (plus `720×600` narrow floor and `200%` UI scale); automated ⌘K command-coverage test verifying every removed chrome action is reachable; verify Electron packaged `file://` build resolves `./harness-logo.png` and `./braid-logo.png`. |
| **KV-Cache, Compaction & Local Ollama Suite** | Phase 4 | Mock Anthropic transport test asserting `cacheControl: { type: "ephemeral" }` is present and `systemPrompt` remains byte-identical across `planMode` toggles and `ToolSearch`; compaction test verifying LLM summarizer invocation + `3`-failure circuit breaker + reactive `413` recovery; local Ollama smoke test (`NO_PROXY=localhost,127.0.0.1`) verifying `/api/show` `contextWindow` detection, `<think>` parsing, fenced/XML leaked tool-call recovery, all-tool arg alias repair, and `3×` duplicate-call loop termination. |
| **Indexing, FileHistory, Worktrees, MCP & Cloud** | Phase 5 | `grep` benchmark on workspace verifying `rg` execution, `.gitignore` compliance, and malformed-regex `--fixed-strings` fallback; `FileHistory` rewind test verifying agent edits revert while untouched/untracked user files remain intact; parallel `spawn_subagent` test verifying worktree isolation + `.agent.md` persona + `<task-notification>` drain; MCP schema test asserting remote `inputSchema` properties survive into `ToolRegistry` & `ToolSearch`; Cloud session test asserting `environment: "cloud"` fails closed without a configured cloud provider instead of running on host. |

---

## 7. Risk Register & Migration Safeguards

1. **Dual-Event Migration Drift (Phase 1):** Keep a strict gateway v2→legacy projection adapter until Desktop, TUI, ACP, and Messaging Channels all consume `TurnItem` events; gate legacy event removal behind a feature flag and full channel test pass.
2. **Design System Churn (Phase 3):** Execute the migration strictly in `04` §9 order (tokens + aliases + lint first → default layout flags → transcript de-emphasis → composer → chrome restructure → breakpoints → OKLCH generator) so every PR ships cleanly without breaking Electron builds.
3. **Cloud Budget Overrun (Phase 5):** Keep Cloud Run `min_instances = 0`, persist `RoomActor` `Y.Doc` snapshots before scale-to-zero, enforce `EnvdServer` 15-minute idle sleep (5-minute under Tier-1 `$25` alert), and wire concrete GCP Compute/Cloud Run clients into `deploy/budget-guard` before enabling production Cloud Spaces.
4. **Small-Model Regression (Phase 4):** Maintain an offline fixture suite of `inkling-2-mini` / Qwen / Llama malformed outputs (fenced JSON, `<tool_call>` XML, `<think>` prefixes, `file_path`/`cmd` aliases, repeated errors) in `bun test` so future frontier-model refactors never silently regress local-model reliability.

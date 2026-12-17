# Braid v2 Epics & Stories Backlog (`E1`–`E12`)

> **Status:** Complete v2 Delivery Backlog (supersedes [`../roadmap/v2-epics-and-stories.md`](../roadmap/v2-epics-and-stories.md))  
> **Coverage:** **12 Epics · 41 Stories** covering **100% of `P0` and `P1` gaps** across [`01-current-state-audit.md`](../research/v2/01-current-state-audit.md), [`02-turn-streaming-events.md`](../research/v2/02-turn-streaming-events.md), [`03-terminal-background-tasks.md`](../research/v2/03-terminal-background-tasks.md), [`04-design-system-ux.md`](../research/v2/04-design-system-ux.md), and [`05-architecture-scaling-gaps.md`](../research/v2/05-architecture-scaling-gaps.md), plus key `P2` polish epics.  
> **Companion Docs:** [Research Master Index](../research/v2/00-README.md) · [Implementation Plan](./implementation-plan.md)  
> **Path Convention:** All file paths are relative to `/Users/kunalkumar/Desktop/harness`. New files are explicitly marked **`[NEW]`**; removed files are explicitly marked **`[DELETE]`**.

---

## Backlog Summary

| Epic | Phase | Title | Stories | Priorities |
| :--- | :---: | :--- | :---: | :--- |
| **E1** | Phase 0 | Session Isolation, Security Boundaries, Approval Integrity & Mirage Fixes | 5 (`E1-S1`..`E1-S5`) | `P0`, `P1` |
| **E2** | Phase 1 | Harness Turn Items v2 Protocol, Gateway Replay & Single-Transport Client | 5 (`E2-S1`..`E2-S5`) | `P0`, `P1`, `P2` |
| **E3** | Phase 2 | Agent `ProcessManager`, Background `TaskRegistry` & Sanitized `PtyHost` | 5 (`E3-S1`..`E3-S5`) | `P0`, `P1`, `P2` |
| **E4** | Phase 3 | Flagship UI Simplification, OKLCH Design System & Responsive Layout | 4 (`E4-S1`..`E4-S4`) | `P0`, `P1` |
| **E5** | Phase 4 | Shared Local Daemon, Hot-Reload Secrets, Onboarding & Power-User Ergonomics | 3 (`E5-S1`..`E5-S3`) | `P1`, `P2` |
| **E6** | Phase 4 | KV-Cache Prefix Hygiene & LLM-Backed Compaction Pipeline | 2 (`E6-S1`..`E6-S2`) | `P0`, `P1` |
| **E7** | Phase 4 | Local & Small-Model (`inkling-2-mini` / Ollama) Reliability | 2 (`E7-S1`..`E7-S2`) | `P0`, `P1` |
| **E8** | Phase 5 | Ripgrep Codebase Indexing, Real `web_search`, Rich `@` Mentions & LSP Diagnostics | 3 (`E8-S1`..`E8-S3`) | `P0`, `P1` |
| **E9** | Phase 5 | Non-Destructive `FileHistory` Checkpoints & Turn-Dot Time-Travel | 2 (`E9-S1`..`E9-S2`) | `P0`, `P1` |
| **E10** | Phase 5 | Worktree-Isolated Subagents, `.agent.md` Personas & Swarm Activation | 3 (`E10-S1`..`E10-S3`) | `P0`, `P1`, `P2` |
| **E11** | Phase 5 | Live Extensibility: MCP Schema/Config, Progressive `SKILL.md`, `PluginHost` & Inline Canvas | 4 (`E11-S1`..`E11-S4`) | `P0`, `P1`, `P2` |
| **E12** | Phase 5 | Cloud Remote Spaces (`envd` + GCE Spot), Multiplayer Persistence, Channels & Prod Ops | 3 (`E12-S1`..`E12-S3`) | `P0`, `P1`, `P2` |
| **Total** | **Phases 0–5** | **Full Braid v2 Flagship Release** | **41 Stories** | **100% P0 & P1** |

---

## Phase 0 — P0 Safety, Integrity & Mirage Fixes

### Epic E1 — Session Isolation, Security Boundaries, Approval Integrity & Mirage Fixes

#### E1-S1: Per-Session Isolated `SessionRuntimeState` & Multi-Window Workspace Isolation
- **User Story:** As a developer running multiple concurrent threads (including Git worktree threads and multiple Desktop windows), I want every session's workspace, model, effort, plan mode, and approval mode to be strictly isolated so one thread or window can never corrupt another thread or mutate my main repository.
- **Source Gap IDs:** `AUD-P0-01`, `AUD-P0-05`, `ARCH-P0-01`
- **Priority:** `P0` | **Size:** `L` | **Dependencies:** None
- **Exact Files Touched:**
  - `packages/core/src/session-runtime-registry.ts` `[NEW]`
  - `packages/core/src/agent-engine.ts`
  - `packages/core/src/index.ts`
  - `packages/sandbox/src/permission-engine.ts`
  - `packages/storage/src/shadow-git.ts`
  - `packages/tools/src/file-time.ts`
  - `packages/gateway/src/server.ts`
  - `packages/cli/src/index.ts`
  - `apps/desktop/electron/main.ts`
  - `apps/desktop/src/App.tsx`
- **Technical Scope:**
  - Introduce `SessionRuntimeRegistry` keyed by `SessionId` holding `{ modelId, effortLevel, planMode, approvalMode, workspaceDir, contextBudget, denialBreaker }` backed by `sessions.metadata` in SQLite; eliminate mutable scalar posture fields on `AgentEngine` (`L1313-1342`) and `ApprovalPolicyEngine` (`L382-383`).
  - Fix `GatewayServer.dispatchTurn` (`server.ts:1123`) to resolve `effectiveWorkspace` from `session.workspaceDir` (SQLite) first for worktree/pinned sessions, refusing client overrides that disagree with an active worktree session; remove Desktop `handleSendPrompt` (`App.tsx:1545-1551`) sending the main repo `workspaceDir` for worktree threads.
  - Scope `ShadowGit` and `FileTime` operations by `(sessionId, workspaceDir)` instead of a single mutable instance `workspaceDir` / global map, and invalidate `FileTime` entries on `/api/fs/write`, `/api/diff/apply-resolution`, and rewind.
  - Add `ev.sessionId === activeSessionRef.current` guards to all unguarded SSE handlers in `App.tsx` (`plan_mode.changed`, `diff.proposed`, `canvas.render`, `mode.changed`, `model.changed`, `checkpoint.created`).
  - Key Electron `WorkspaceWatcher` and active workspace state per `BrowserWindow` ID in `apps/desktop/electron/main.ts` so `Cmd+Shift+N` windows do not hijack each other's workspace.
- **Testable Acceptance Criteria:**
  - Unit/integration test running 2 concurrent turns in `LaneScheduler` proves changing `modelId`, `planMode`, or `approvalMode` on Session B has zero effect on Session A's in-flight steps.
  - Creating a `"worktree"` thread and submitting an edit turn modifies only the worktree path; `git status` in the main repo remains completely clean.
  - Opening two Electron windows on different folders keeps `workspace:changed` events scoped strictly to each window.
  - Background-session `diff.proposed` / `canvas.render` / `checkpoint.created` events do not mutate the active thread's UI state.

#### E1-S2: Workspace Containment, Secret-File Guard, Seatbelt Toolchain Fix & Capability-Scoped Subprocess Guard
- **User Story:** As a security-conscious engineer on macOS or Linux, I want built-in file tools and sandboxed shell commands to block unauthorized access to outside-workspace files, `.env`/SSH credentials, and `.git/hooks`, while still allowing Homebrew, `bun`, and user toolchains to run inside Seatbelt.
- **Source Gap IDs:** `AUD-P0-03`, `AUD-P0-04`, `03-G3`, `03-G11`, `ARCH-P0-10`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E1-S1`
- **Exact Files Touched:**
  - `packages/sandbox/src/path-guard.ts` `[NEW]`
  - `packages/sandbox/src/permission-engine.ts`
  - `packages/sandbox/src/backends/seatbelt.ts`
  - `packages/sandbox/src/backends/types.ts`
  - `packages/sandbox/src/index.ts`
  - `packages/tools/src/builtin/read.ts`
  - `packages/tools/src/builtin/write.ts`
  - `packages/tools/src/builtin/hashline-edit.ts`
  - `packages/tools/src/builtin/glob.ts`
  - `packages/tools/src/builtin/grep.ts`
  - `packages/tools/src/builtin/bash.ts`
  - `packages/gateway/src/server.ts`
  - `packages/cli/src/index.ts`
- **Technical Scope:**
  - Create `path-guard.ts` using `fs.realpath` (with non-existent leaf parent resolution) to classify target paths into `workspace`, `protected` (`.git/hooks`, `.git/config`, `.harness`, `.env`, `.env.*`, `~/.ssh`, `~/.aws`, `~/.npmrc`), or `outside_workspace`; enforce fail-closed `"ask"` / `"deny"` policy across `read`, `write`, `hashline_edit`, `glob`, and `grep` (removing unconditional `permission: "allow"` for outside-workspace or secret reads).
  - Fix macOS `SeatbeltBackend` (`seatbelt.ts:64-105`) to include read-only allow rules for `/opt/homebrew`, `/usr/local`, `~/.bun`, `~/.nvm`, `~/.cargo`, and `~/.pyenv` (when present) while adding explicit `(deny file-write* ...)` carve-outs for `<workspace>/.git/hooks`, `<workspace>/.git/config`, and `<workspace>/.harness`.
  - Add per-command `sandbox?: "default" | "escalate"` support on `bash` gated by interactive approval (fail closed if denied or non-interactive).
  - Inject `HARNESS_TOOL_SUBPROCESS="1"` inside `sanitizeSandboxEnv()` (`backends/types.ts:46-69`) as well as `buildSanitizedBashEnv()`, sanitize `/ws/pty` env in `server.ts:3640-3646` (stripping API keys, `HARNESS_DAEMON_TOKEN`, and vault vars), and enforce a UI-only capability token (`X-Harness-UI-Cap`) on config/marketplace/plugin mutation routes rather than trusting the voluntary `X-Harness-Tool-Subprocess` header.
- **Testable Acceptance Criteria:**
  - Unit tests prove `read({ path: "../../.ssh/id_rsa" })` and `read({ path: ".env" })` require approval or fail closed even in `manual` mode.
  - On macOS, a Seatbelt integration test executes `bun --version` successfully and confirms `touch .git/hooks/pre-commit` and `touch .harness/evil` fail with `EPERM`.
  - Spawning `/ws/pty` and echoing `env` confirms `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `HARNESS_DAEMON_TOKEN` are absent.
  - A request to marketplace/config mutation endpoints without the UI capability token returns `403`, even when `X-Harness-Tool-Subprocess` is omitted.

#### E1-S3: Unified Single-UUID Permission Queue, Scoped Grants & `TwoStageXmlSafetyClassifier` Wiring
- **User Story:** As a user approving tool actions in Desktop or TUI, I want every permission request to have one authoritative ID, queue cleanly when parallel tools ask simultaneously, honor "Allow session" / prefix grants, and run the real 2-stage prompt-injection-resistant LLM classifier in `classifier_auto` mode.
- **Source Gap IDs:** `AUD-P0-02`, `03-G12`, `ARCH-P0-10`, `ARCH-P1-11`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E1-S1`
- **Exact Files Touched:**
  - `packages/tools/src/streaming-executor.ts`
  - `packages/core/src/agent-engine.ts`
  - `packages/sandbox/src/permission-engine.ts`
  - `packages/sandbox/src/safety-reviewer.ts`
  - `packages/storage/src/sqlite-store.ts`
  - `packages/gateway/src/server.ts`
  - `packages/cli/src/index.ts`
  - `apps/desktop/src/App.tsx`
  - `apps/desktop/src/lib/daemon-client.ts`
  - `apps/desktop/src/components/ApprovalModal.tsx`
- **Technical Scope:**
  - Eliminate dual `UUID_1`/`UUID_2` permission emission: generate one canonical `requestId` in `StreamingToolExecutor.authorizeEntry` (`streaming-executor.ts:814-825`), pass it into `requestInteractiveApproval`, and remove duplicate `permission.requested` broadcasting in `GatewayServer.requestPermission` (`server.ts:1002-1044`).
  - Remove the verbatim duplicated approval block in `AgentEngine.createInlineFallbackExecutor` (`agent-engine.ts:1131-1242`) and enforce `permission === "deny"` *before* prompting.
  - Wire `scope` (`"allow_once" | "allow_session" | "allow_prefix" | "deny"`) and optional command prefix (`e.g. "bun test:*"`) end-to-end from `ApprovalModal` → `App.tsx` → `DaemonClient` → `POST /api/permissions/:requestId` → `SqliteStore.upsertPermissionGrant`, keyed by `(sessionId, toolName, rulePattern)` so granting `bash` for `bun test` never grants unrestricted `bash`.
  - Replace Desktop's single-slot `pendingPermission` (`App.tsx:436`) with a FIFO queue (`pendingPermissions: PermissionRequest[]`) and stop filtering out background-session `permission.request` WS frames (`server.ts:1036-1037`).
  - Wire `TwoStageXmlSafetyClassifier` (with assistant prose stripped) into `ApprovalPolicyEngine` in `createRuntime()` (`cli/src/index.ts:685-697`); return `"ask"` on interactive channels when the classifier flags a command (falling back to `manual` after the `3`/`20` denial circuit breaker trips); wrap `web_search` and MCP tool results in `<untrusted_external_content>` delimiters; write every tool execution and permission decision to `SqliteStore.appendAuditLog()`.
- **Testable Acceptance Criteria:**
  - Two concurrent tools requesting approval enqueue both requests cleanly; resolving each unblocks the exact tool with zero 60s hangs.
  - Clicking "Allow session" for `bun test` persists a prefix grant, auto-allows a second `bun test` call, and still prompts for `rm -rf ./tmp`.
  - In `classifier_auto` mode, `rm -rf ./packages` invokes `TwoStageXmlSafetyClassifier` (mocked in unit test) with zero assistant prose in classifier input, and returns `"ask"` on interactive Desktop/TUI.
  - `SqliteStore` `audit_log` contains an entry for every allowed, denied, and executed tool call.

#### E1-S4: Non-Fatal Tool Isolation, Correct Event Ordering & Crash-Resilient Async `JsonlTree`
- **User Story:** As a user running multi-tool turns, I want a routine `ENOENT` or regex error in one read tool to return an error to the model without aborting healthy sibling reads, emit `tool.call_started` before completion, and never brick a session transcript after a crash.
- **Source Gap IDs:** `AUD-P0-06`, `AUD-P0-09`, `ARCH-P1-02`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** None
- **Exact Files Touched:**
  - `packages/tools/src/streaming-executor.ts`
  - `packages/storage/src/jsonl-tree.ts`
  - `packages/core/src/agent-engine.ts`
- **Technical Scope:**
  - In `StreamingToolExecutor.executeEntry` (`streaming-executor.ts:649-667`), classify routine tool errors (`ENOENT`, `EACCES`, `SyntaxError`, `HashlineMismatchError`, `StaleFileError`, Zod validation errors) as **non-fatal tool errors** returned to the LLM without calling `siblingAbortController.abort()`; reserve sibling abort strictly for user cancel (`AbortSignal`) or unrecoverable runtime corruption.
  - Emit `tool.call_started` (and v2 `item.started`) *before* Zod validation, permission check, and `pre_tool_call` hooks (`streaming-executor.ts:500-590`) so `tool.call_completed` never fires for an unstarted `toolCallId`.
  - Make `JsonlTree.reload()` (`jsonl-tree.ts:54-75`) wrap `JSON.parse` per line in `try/catch`, discarding and logging a crash-truncated final line without failing session load; migrate hot-path `readFileSync`/`appendFileSync` to an in-memory DAG index + queued async `fs/promises` append; record a turn-interrupted reconciliation entry on daemon startup for any turn left `in_progress`.
- **Testable Acceptance Criteria:**
  - Parallel batch of 5 `read` calls where 1 file is missing returns `ENOENT` for the missing file and succeeds for all 4 valid files (zero `SiblingAbortError`s).
  - Denied/invalid tool calls emit `tool.call_started` strictly before `permission.requested` and `tool.call_completed`.
  - Appending a half-written JSON line (`{"id":"abc`) to a session `.jsonl` file still loads all prior entries cleanly and allows appending new turns.
  - Simulated crash mid-turn reconciles the dangling turn as `interrupted` on next daemon boot.

#### E1-S5: Eliminate Desktop Surface Mirages — `DiffViewer` Disk Save, Rewind/Redo/Fork Wiring & Settings Cleanup
- **User Story:** As a Desktop user, I want every visible button and setting—Code Editor "Save File", Rewind, Redo, Fork, and Workbench Settings—to actually persist changes and update the UI truthfully.
- **Source Gap IDs:** `AUD-P0-07`, `AUD-P1-06`, `ARCH-P0-07`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E1-S1`
- **Exact Files Touched:**
  - `packages/gateway/src/server.ts`
  - `apps/desktop/src/lib/daemon-client.ts`
  - `apps/desktop/src/App.tsx`
  - `apps/desktop/src/components/DiffViewer.tsx`
  - `apps/desktop/src/components/RewindDrawer.tsx`
  - `apps/desktop/src/lib/settings-store.ts`
  - `apps/desktop/src/components/SettingsView.tsx`
  - `apps/desktop/electron/daemon-supervisor.ts`
  - `apps/desktop/electron/main.ts`
  - `apps/desktop/electron/preload.ts`
- **Technical Scope:**
  - Wire `DiffViewer` "Save File" (`App.tsx:2793-2801`) to `client.writeFsFile(activeDiff.path, editorDraft)` with error handling and `FileTime` invalidation; remove the WS `diff.hunk_resolve` no-op (`server.ts:4024-4066`) or route it through the same disk-applying resolver as `/api/diff/apply-resolution`.
  - Add `POST /api/sessions/:id/redo` and `POST /api/sessions/:id/fork` in `GatewayServer` backed by `CheckpointManager.redoRewind()` and `forkFromCheckpoint()`; wire `DaemonClient` (`redoCheckpoint`, `forkCheckpoint`) and Desktop `RewindDrawer` ("Fork" opens the real forked session, "Redo" calls `/redo`, and `handleRewind` / `case "session.rewound"` reloads `getSessionMessages(activeSessionId)` immediately).
  - Wire `settings.ollamaHost` via Electron IPC to `DaemonSupervisor` / `ModelRegistry`, pass `settings.autoCheckpoints` to `GatewayServer`, wire `settings.autoSaveFiles` in `MonacoCodeEditor`/`DiffViewer`, and wire `settings.confirmBeforeExit` to Electron window close (or remove any unshipped knob).
- **Testable Acceptance Criteria:**
  - Editing a file in `DiffViewer` Code Editor and clicking "Save File" writes bytes to disk and persists across full app reload.
  - Clicking Rewind in Desktop updates visible chat messages immediately to match `headEntryId`; clicking Redo restores the rewound state via `POST /api/sessions/:id/redo`; clicking Fork creates a new session pre-populated with the exact parent transcript up to the checkpoint.
  - Toggling `autoCheckpoints: false` prevents automatic post-turn checkpoint creation; changing `ollamaHost` updates the probed Ollama endpoint.

---

## Phase 1 — Unified Typed Turn-Item & Streaming Event Protocol

### Epic E2 — Harness Turn Items v2 Protocol, Gateway Replay & Single-Transport Client

#### E2-S1: V2 Event Envelope (`seq`, `itemId`, `parentItemId`), `TurnItem` Schema & Gateway Legacy Adapter
- **User Story:** As a harness platform developer, I want a single versioned Turn Items v2 event schema with per-session monotonic sequence numbers and a backward-compatible gateway adapter so all clients can consume ordered items without breaking existing channels.
- **Source Gap IDs:** `AUD-P1-01`, `02-G1`, `02-G5`, `02-G15`, `ARCH-P0-02`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E1-S4`
- **Exact Files Touched:**
  - `packages/core/src/turn-items.ts` `[NEW]`
  - `packages/core/src/types.ts`
  - `packages/core/src/event-bus.ts`
  - `packages/core/src/index.ts`
  - `packages/gateway/src/legacy-event-adapter.ts` `[NEW]`
  - `packages/gateway/src/server.ts`
- **Technical Scope:**
  - Define `HarnessEventEnvelopeV2` (`v: 2`, per-session monotonic `seq`, `sessionId`, `turnId?`, `itemId?`, `parentItemId?`, `timestamp`), turn/step events (`turn.started`, `step.started`, `step.retrying`, `step.completed`, `turn.completed`, `turn.plan_updated`, `turn.diff_updated`, `turn.usage_updated`), item events (`item.started`, `item.delta`, `item.updated`, `item.completed`), explicit `ItemStatus` (`pending | awaiting_approval | in_progress | completed | failed | rejected | cancelled`), and all 10 `TurnItem` discriminated kinds (`user_message`, `agent_message`, `reasoning`, `tool_call`, `plan`, `subagent`, `compaction`, `canvas`, `notice`, `checkpoint`).
  - Assign per-session gap-free monotonic `seq` in `EventBus` / `GatewayServer`.
  - Implement `legacy-event-adapter.ts` translating v2 events into v1 events (`text.delta`, `thinking.delta`, `tool.call_*`, `turn.cancelled`) for thin web/messaging channels during migration.
- **Testable Acceptance Criteria:**
  - TypeScript types compile cleanly across all packages; Zod validators validate every `TurnItem` kind and envelope field.
  - Unit tests verify per-session `seq` is strictly monotonic (`1, 2, 3...`) under interleaved concurrent sessions.
  - Legacy adapter tests verify v2 `item.delta (text)` and `turn.completed (interrupted)` project accurately to legacy `text.delta` and `turn.cancelled` events.

#### E2-S2: `AgentEngine` Per-Block Item Emission, Reasoning Persistence, Steer Echo & Close-All-Open Invariant
- **User Story:** As a user watching an agent work, I want interleaved thinking, text, tool calls, retries, and mid-turn steering messages to appear in the exact chronological order they happened, persist across reloads, and cleanly settle if I stop the turn.
- **Source Gap IDs:** `AUD-P1-01`, `02-G2`, `02-G3`, `02-G4`, `02-G5`, `02-G11`, `02-G12`
- **Priority:** `P0` | **Size:** `L` | **Dependencies:** `E2-S1`
- **Exact Files Touched:**
  - `packages/core/src/agent-engine.ts`
  - `packages/tools/src/streaming-executor.ts`
  - `packages/tools/src/tool.ts`
  - `packages/tools/src/builtin/hashline-edit.ts`
  - `packages/tools/src/builtin/write.ts`
- **Technical Scope:**
  - Map AI SDK `fullStream` parts in `AgentEngine.executeSingleStep` to distinct ULID `itemId`s with monotonic `ordinal`: `start-step` → `step.started`; `reasoning-start/delta/end` → timed `reasoning` item (`summary[]`, `raw?`, `redacted?`, `durationMs`); `text-start/delta/end` → separate `agent_message` item per text block (fixing glued multi-step text without `\n\n`); `finish-step` → `step.completed`.
  - Wrap provider retry backoff to emit `step.retrying { stepIndex, attempt, maxRetries, delayMs, errorStatus }` + `notice` item.
  - Accumulate and persist reasoning items on `item.completed` (fixing dropped thinking in `agent-engine.ts:1871-1917, 2274-2283`) while keeping model `message` entries byte-stable for KV-cache.
  - Emit `item.completed` with `kind: "user_message", origin: "steer"` whenever `steer` messages drain at tool boundaries (`agent-engine.ts:1962-1987`).
  - Attach `toolCallId` diffs directly onto `tool_call.diff` and emit `turn.diff_updated`.
  - Enforce the **close-all-open invariant**: on `turn.completed` (`completed | interrupted | failed`), emit terminal `item.completed` (`cancelled` or `failed`) for every open item so no tool card remains spinning.
- **Testable Acceptance Criteria:**
  - Multi-step turn (`thinking → text_1 → tool_1 → steer → text_2`) emits 5 distinct `itemId`s with ascending `ordinal` (`0..4`), and `text_1` / `text_2` are separate items (never concatenated without separator).
  - Reasoning item records `durationMs >= 0` and persists to transcript storage; reloading preserves it verbatim.
  - Interrupting a turn mid-tool emits `item.completed (status: "cancelled")` for every open item before `turn.completed (status: "interrupted")`.
  - Transient 429 retry emits `step.retrying` with attempt count and delay before retrying.

#### E2-S3: Durable `turn_item` Persistence, `/api/sessions/:id/turns` Replay & `LocalSqliteStorageAdapter` Wiring
- **User Story:** As a user who refreshes Desktop or reconnects after sleep/daemon restart, I want the server to serve persisted typed turns and replay missed events from SQLite so my live view and reloaded view are 100% identical.
- **Source Gap IDs:** `AUD-P1-01`, `02-G15`, `02-G16`, `ARCH-P0-02`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E2-S1`, `E2-S2`
- **Exact Files Touched:**
  - `packages/storage/src/jsonl-tree.ts`
  - `packages/storage/src/sqlite-store.ts`
  - `packages/storage/src/storage-adapter.ts`
  - `packages/gateway/src/server.ts`
  - `packages/cli/src/index.ts`
- **Technical Scope:**
  - Add a `turn_item` entry type to `JsonlTree` written on every `item.completed` and `turn.completed`, leaving model `message` entries untouched (KV-cache invariant).
  - Wire `storageAdapter: new LocalSqliteStorageAdapter(runtime.store)` in `createGatewayRuntime()` (`packages/cli/src/index.ts:1056-1085`) so `GatewayServer` persists `event_replay_log` durably in SQLite (with age/count retention pruning), eliminating reliance on the volatile 500-event RAM ring buffer.
  - Implement `GET /api/sessions/:id/turns?before=&limit=` returning `{ turns: TurnView[] }` with authoritative persisted `TurnItem[]` (synthesizing ordered items from legacy `message` entries for pre-v2 sessions).
  - Implement `GET /api/sessions/:id/events?sinceSeq=` (and WS `session.resume { sessionId, sinceSeq }`), returning `410 Gone` when `sinceSeq` precedes the retained replay window so clients cleanly resync from `/turns`.
- **Testable Acceptance Criteria:**
  - Starting gateway via `createGatewayRuntime()`, streaming 1,000 events, and querying `?sinceSeq=200` replays all 800 events from SQLite even across a simulated daemon restart.
  - `GET /api/sessions/:id/turns` returns identical `TurnItem[]` structure (including reasoning, tool statuses, durations, diffs, and steer bubbles) as a live v2 stream.
  - Legacy pre-v2 sessions loaded via `/turns` synthesize interleaved `agent_message` and `tool_call` items without crashing.

#### E2-S4: Unified Auto-Reconnecting `DaemonClient`, Per-Session `turnItemsReducer` & Interleaved Turn Renderer
- **User Story:** As a Desktop user switching between running threads or waking my laptop from sleep, I want one auto-reconnecting socket that preserves background-thread progress and renders reasoning, prose, live tool output, inline diffs, inline approvals, and nested subagents in arrival order.
- **Source Gap IDs:** `AUD-P1-01`, `02-G1`, `02-G6`, `02-G8`, `02-G9`, `02-G13`, `02-G15`, `02-G16`, `ARCH-P1-01`
- **Priority:** `P0` | **Size:** `L` | **Dependencies:** `E2-S2`, `E2-S3`
- **Exact Files Touched:**
  - `apps/desktop/src/lib/daemon-client.ts`
  - `apps/desktop/src/lib/turn-items-reducer.ts` `[NEW]`
  - `apps/desktop/src/lib/types.ts`
  - `apps/desktop/src/App.tsx`
  - `apps/desktop/src/components/AgentChatPane.tsx`
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW]`
  - `apps/desktop/src/components/ReasoningRow.tsx` `[NEW]`
  - `apps/desktop/src/components/ToolCard.tsx` `[NEW]`
  - `apps/desktop/src/components/SubagentCard.tsx` `[NEW]`
  - `apps/desktop/src/components/ToolActivityGroup.tsx`
- **Technical Scope:**
  - Consolidate `DaemonClient` (`daemon-client.ts:211-345`) onto **one persistent WebSocket connection** (removing redundant simultaneous SSE double-serialization, with SSE fallback only if WS fails), tracking `lastSeq` per session, auto-reconnecting with exponential backoff + jitter on close/sleep-wake, and replaying via `session.resume { sinceSeq }` or `/turns` on `410`.
  - Build `turnItemsReducer` storing `Record<SessionId, SessionTimeline>` so events for **non-active background threads are reduced losslessly** instead of dropped (`App.tsx:557`). Batch `item.delta` updates per animation frame (`requestAnimationFrame`).
  - Render one `TurnBlock` per `turnId` (strictly honoring `AGENTS.md`: zero duplicate assistant turn bubbles across steps) iterating `items` in `ordinal` order: `ReasoningRow` ("Thinking…" timer → "Thought for Ns"), `AgentText`, `ToolCard` (all 7 `ItemStatus` states + live `output` tail + inline approval buttons + inline 6-line mini diff for edits), `SteerBubble`, and nested `SubagentCard` keyed by `parentItemId`.
- **Testable Acceptance Criteria:**
  - Reducer parity test: replaying a recorded v2 turn log produces the exact same `TurnView` object as hydrating from `GET /api/sessions/:id/turns`.
  - Switching from Thread A (actively streaming) to Thread B and back to Thread A preserves all streamed items without dropping tokens or duplicating assistant bubbles.
  - Killing and restarting the daemon triggers automatic WS reconnection + `sinceSeq` replay with zero manual page reload.
  - Inline tool approval resolves the tool in place; inline edit diff chip opens the review inspector directly to that file.

#### E2-S5: Turn Polish — Partial Tool Args Streaming, Inline Plans/Notices, Turn Footer, Autoscroll & Adjacency Grouping
- **User Story:** As a user observing long agent runs, I want partial tool arguments while large edits stream, inline plan/compaction/retry notices, a per-turn summary footer, smart stick-to-bottom autoscroll, and read-tool grouping that never jumps across intervening prose.
- **Source Gap IDs:** `02-G7`, `02-G10`, `02-G14`, `02-G17`, `02-G18`, `02-G19`
- **Priority:** `P2` | **Size:** `M` | **Dependencies:** `E2-S4`
- **Exact Files Touched:**
  - `packages/core/src/agent-engine.ts`
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW in E2-S4]`
  - `apps/desktop/src/components/AgentChatPane.tsx`
  - `apps/desktop/src/components/ToolActivityGroup.tsx`
  - `apps/desktop/src/components/PlanProgressCard.tsx`
- **Technical Scope:**
  - Emit `item.delta { field: "argsJson" }` on AI SDK `tool-input-delta` so `ToolCard` displays `"Preparing edit… (N bytes)"` during `pending` state.
  - Render `plan` revisions, `compaction` boundaries, `checkpoint` markers, and `notice` (retries/errors/hooks) inline in ordinal order while keeping latest plan pinned.
  - Add collapsible `TurnHeader` (`"Worked for 1m 12s"`) collapsing intermediate items on long turns (`collapseIntermediateSteps`) and a subtle `TurnFooter` (hover/expandable duration, tokens, cost, retries, Undo/Review actions).
  - Replace `messages.length` autoscroll (`AgentChatPane.tsx:266-270`) with a `ResizeObserver` stick-to-bottom within `48px` + `"↓ New activity"` pill when scrolled up.
  - Group only *adjacent* items with `toolKind ∈ { "read", "search" }` (driven by tool registry metadata, never crossing intervening prose/reasoning).
- **Testable Acceptance Criteria:**
  - Two read tool calls separated by an `agent_message` render as two separate rows/groups rather than merging across the prose.
  - Scrolling up `>48px` while a tool streams pauses autoscroll and displays `"↓ New activity"`; clicking the pill resumes stick-to-bottom.
  - Compaction and retry events render inline as structured `compaction` / `notice` items.

---

## Phase 2 — Terminal `ProcessManager`, Background `TaskRegistry` & Sanitized `PtyHost`

### Epic E3 — Agent `ProcessManager`, Background `TaskRegistry` & Sanitized `PtyHost`

#### E3-S1: `ProcessManager` Process-Group Kill, `/dev/null` Stdin, Login-Env Snapshot & `cwd` Persistence
- **User Story:** As an engineer whose agent runs builds and tests, I want timed-out or aborted shell commands to kill their entire process tree (never leaving orphan processes on ports), avoid hanging on stdin prompts, preserve `cd` across calls, and find my user toolchains (`nvm`, `bun`, `cargo`).
- **Source Gap IDs:** `AUD-P1-02`, `03-G2`, `03-G5`, `03-G8`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E1-S2`
- **Exact Files Touched:**
  - `packages/tools/src/process/process-manager.ts` `[NEW]`
  - `packages/tools/src/process/env-snapshot.ts` `[NEW]`
  - `packages/tools/src/builtin/bash.ts`
  - `packages/sandbox/src/backends/types.ts`
  - `packages/tools/src/index.ts`
- **Technical Scope:**
  - Implement `ProcessManager` spawning commands in detached process groups (`detached: true`) with tree termination (`process.kill(-pgid, "SIGTERM")` → 2s grace → `SIGKILL`), wiring both unsandboxed and sandboxed runner paths (`backends/types.ts:128-133`).
  - Default `stdin` to `/dev/null` unless `tty: true`, preventing interactive pagers (`git log`, `less`, `apt`) from hanging indefinitely.
  - Capture a one-time sanitized user login-shell environment snapshot (`env-snapshot.ts`) stripping `*_KEY`, `*_TOKEN`, `*_SECRET`, and vault vars while preserving `PATH`, `HOME`, `LANG`, and toolchain paths.
  - Persist per-session `cwd` across `bash` calls via a `pwd -P >| <state-file>` trailer (validated inside workspace containment).
- **Testable Acceptance Criteria:**
  - Unit test running `sh -c 'sleep 100 & sleep 100'` and calling `ProcessManager.kill(id)` confirms zero surviving grandchild PIDs.
  - Sequential `bash` calls `cd packages/core` then `pwd` return `<workspace>/packages/core` isolated per `sessionId`.
  - Running `cat` (which reads stdin) with `tty: false` exits immediately with code `0` instead of hanging until timeout.

#### E3-S2: `OutputStore` Spill-to-Disk, Head+Tail Truncation, Adaptive Yield/Auto-Background & `task_*` Tools
- **User Story:** As an agent developing and testing a web app, I want to start a dev server (`bun run dev`) or long build without timing out, receive the error tail instead of head-only truncation, and read/interact with or stop background tasks cleanly.
- **Source Gap IDs:** `AUD-P1-02`, `03-G1`, `03-G6`, `03-G7`, `03-G21`
- **Priority:** `P0` | **Size:** `L` | **Dependencies:** `E3-S1`
- **Exact Files Touched:**
  - `packages/tools/src/process/output-store.ts` `[NEW]`
  - `packages/tools/src/builtin/bash.ts`
  - `packages/tools/src/builtin/task-tools.ts` `[NEW]`
  - `packages/tools/src/builtin/index.ts`
  - `packages/tools/src/stream-utils.ts`
  - `packages/tools/src/result-offloader.ts`
- **Technical Scope:**
  - Implement `OutputStore` writing unbounded command output to `.harness/tasks/<sessionId>/<taskId>.log` plus an in-memory 64 KB ring buffer; replace head-only truncation (`stream-utils.ts:5-45`) with **head (4 KB) + tail (16 KB)** inline summaries plus `[… N bytes elided, full output at <path>]` compatible with `read_tool_result`.
  - Upgrade `bash` schema with `description`, `yieldMs` (default `10_000`), `background?: boolean`, and `tty?: boolean` (Bun `terminal:` PTY for interactive prompts). Commands finishing within `yieldMs` return inline; commands exceeding `yieldMs` or `timeoutMs` (or with `background: true`) **auto-background** and return `{ taskId, outputPath, tail, backgrounded: true }`.
  - Register `task_output { taskId, sinceOffset?, block?, timeoutMs? }`, `task_input { taskId, chars }` (PTY tasks only, `permission: "ask"`), `task_stop { taskId }`, and `task_list {}` in `createBuiltinTools()`.
- **Testable Acceptance Criteria:**
  - Starting `bun -e 'console.log("ready"); setInterval(() => {}, 1000)'` with `yieldMs: 500` returns `{ backgrounded: true, taskId, tail: "ready" }` within ~600ms, stays alive, and can be polled via `task_output` and terminated via `task_stop`.
  - Command producing 500 KB of stdout with an error on the final line returns both the head and the final error line inline plus a valid `outputPath` readable by `read_tool_result`.
  - PTY command prompting `read x && echo "got:$x"` accepts input via `task_input` (after approval) and outputs `got:...`.

#### E3-S3: Unified `TaskRegistry`, Completion `NotificationQueue` (Wake-on-Complete) & Stall/Prompt Detector
- **User Story:** As a user running background dev servers, subagents, and cron jobs, I want one unified Tasks registry that wakes the agent when a task exits or stalls on a prompt, survives thread switches, and honestly marks orphaned tasks `lost` after a daemon restart.
- **Source Gap IDs:** `AUD-P1-02`, `03-G8`, `03-G9`, `03-G10`, `03-G18`
- **Priority:** `P1` | **Size:** `M` | **Dependencies:** `E3-S2`, `E2-S1`
- **Exact Files Touched:**
  - `packages/core/src/task-registry.ts` `[NEW]`
  - `packages/core/src/notification-queue.ts` `[NEW]`
  - `packages/core/src/agent-engine.ts`
  - `packages/core/src/lane-scheduler.ts`
  - `packages/core/src/types.ts`
  - `packages/core/src/index.ts`
  - `packages/storage/src/sqlite-store.ts`
  - `packages/gateway/src/server.ts`
  - `packages/cli/src/index.ts`
- **Technical Scope:**
  - Persist a unified `tasks` table in `SqliteStore` covering `kind: "bash" | "subagent" | "cron" | "dream"` with `{ id, kind, sessionId, title, status: "running" | "completed" | "failed" | "killed" | "lost", startedAt, endedAt?, exitCode?, outputPath?, pid?, pgid? }`.
  - On daemon startup, reconcile any persisted `running` task rows: send SIGTERM/SIGKILL to stale `pgid`s if owned and mark records `lost`.
  - Add a 45s idle-output stall detector in `ProcessManager` matching interactive prompt tails (`[y/N]`, `Password:`, `Press enter`, `? `) that notifies the model to kill & rerun non-interactively or send `task_input`.
  - Implement `NotificationQueue` emitting `task.started|updated|completed` events, injecting deduped `<task-notification>` system blocks into the session's next turn (tail `<system-reminder>` — KV-cache safe), waking an idle session via `LaneScheduler` when enabled, and exposing `GET /api/tasks`, `GET /api/tasks/:id/output`, and `POST /api/tasks/:id/stop`.
- **Testable Acceptance Criteria:**
  - Background task exiting with code `1` enqueues a deduped `<task-notification>` into the parent session and emits `task.completed` over WS.
  - Re-initializing `TaskRegistry` against a SQLite DB with a stale `running` row marks it `lost` on boot.
  - A stalled prompt-like output with no bytes for the configured stall threshold fires a stall notification.

#### E3-S4: Persistent Sanitized `PtyHost`, Inline `CommandCard` & Terminal Dock Rework
- **User Story:** As a Desktop user, I want agent commands to stream live ANSI-formatted output inline in the chat transcript, a unified Tasks panel, and user terminal tabs that survive collapsing the dock, switching tabs, or reconnecting without leaking daemon secrets.
- **Source Gap IDs:** `AUD-P1-02`, `03-G3`, `03-G4`, `03-G13`, `03-G14`, `03-G15`, `03-G19`
- **Priority:** `P1` | **Size:** `L` | **Dependencies:** `E3-S2`, `E3-S3`, `E2-S4`
- **Exact Files Touched:**
  - `packages/gateway/src/pty-host.ts` `[NEW]`
  - `packages/gateway/src/server.ts`
  - `packages/tools/src/builtin/bash.ts`
  - `apps/desktop/src/components/CommandCard.tsx` `[NEW]`
  - `apps/desktop/src/components/TasksPanel.tsx` `[NEW]`
  - `apps/desktop/src/components/XtermTerminal.tsx`
  - `apps/desktop/src/components/TerminalPane.tsx` `[DELETE]`
  - `apps/desktop/src/components/ToolCard.tsx` `[NEW in E2-S4]`
  - `apps/desktop/src/App.tsx`
  - `apps/desktop/src/lib/daemon-client.ts`
- **Technical Scope:**
  - Implement `PtyHost` in Gateway decoupling PTY lifetime from WS lifecycle: `POST /api/pty` creates `{ ptyId }` with sanitized env (zero API keys/daemon token) and optional sandbox profile; `/ws/pty?id=<ptyId>` attaches and replays the 64 KB scrollback ring; WS close detaches without killing; `DELETE /api/pty/:id` explicitly terminates.
  - Stream throttled (`100ms` / `8 KB`) `item.delta { field: "output", stream }` from `ProcessManager` → `ToolContext.emit` → `GatewayServer` → Desktop inline `CommandCard` (displaying humanized command + description, cwd, sandbox badge, live ANSI-rendered tail, exit code, duration, *Stop*, *Background*, *Open in terminal*, and *Copy*).
  - Delete dead `TerminalPane.tsx` (`03-G19`); rework `XtermTerminal.tsx` to keep PTY tabs CSS-hidden (never unmounted on dock/tab switch), replace shared `restartCounter` with per-tab restart (`03-G14`), remove redundant *Tool Runs* / *Daemon Logs* tabs (logs move to Help menu), and add `TasksPanel` powered by `/api/tasks`.
- **Testable Acceptance Criteria:**
  - Collapsing the terminal dock (`⌘J`) and reopening it preserves the running shell, working directory, and full scrollback output.
  - Restarting Terminal Tab 1 does not restart Terminal Tab 2.
  - Long-running `bash` command streams live ANSI output inside the transcript `CommandCard` without creating extra assistant bubbles; clicking *Open in terminal* attaches a read-only dock tab to the task stream.
  - `TerminalPane.tsx` is deleted and `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build` passes cleanly.

#### E3-S5: Shared Terminal (`!cmd` Bash Mode), Move-to-Background (`Ctrl+B`) & Semantic Exit Codes
- **User Story:** As a power user collaborating with the agent, I want to press `Ctrl+B` to background a slow foreground command, run `!cmd` directly from the composer to inject shell output into context, and avoid red error badges on non-error exit codes like `grep` returning `1`.
- **Source Gap IDs:** `03-G16`, `03-G17`, `03-G20`
- **Priority:** `P2` | **Size:** `S` | **Dependencies:** `E3-S3`, `E3-S4`
- **Exact Files Touched:**
  - `packages/tools/src/process/command-semantics.ts` `[NEW]`
  - `packages/tools/src/process/process-manager.ts` `[NEW in E3-S1]`
  - `packages/gateway/src/server.ts`
  - `apps/desktop/src/components/CommandCard.tsx` `[NEW in E3-S4]`
  - `apps/desktop/src/components/SmartComposer.tsx`
  - `apps/desktop/src/components/XtermTerminal.tsx`
- **Technical Scope:**
  - Add `POST /api/tasks/:id/background` + `Ctrl+B` shortcut / *Move to background* button on running `CommandCard` to immediately release a foreground tool call into a background task.
  - Add `!cmd` user-bash-mode in `SmartComposer` (and "Send selection to agent" in `XtermTerminal`) executing via `ProcessManager` and inserting a structured command+output item into the thread context.
  - Add `command-semantics.ts` interpreting benign exit codes (`grep`/`rg` exit `1` = no matches, `diff` exit `1` = files differ) as non-error completions.
- **Testable Acceptance Criteria:**
  - Pressing `Ctrl+B` during a 60s foreground command immediately transitions it to a background task and unblocks the model turn.
  - Running `grep nonexistent README.md` (exit code `1`) reports semantic `ok: true, note: "no matches"` rather than a failed tool error.
  - Submitting `!git status -sb` executes locally and attaches the bounded output to the conversation.

---

## Phase 3 — Flagship UI Simplification, OKLCH Design System & Responsive Layout

### Epic E4 — OKLCH Design System, Flagship Chrome Simplification & Responsive Layout

#### E4-S1: OKLCH Token Generator, 6-Size Type Scale, 4-Value Radii, Zero Raw Hex & WCAG AA Contrast Fix
- **User Story:** As a Desktop user in dark, light, or high-contrast mode, I want crisp typography, restrained accent punctuation, and guaranteed WCAG AA contrast on every button and label—fixing the unreadable Send button (`2.49:1`) and muted text (`4.05:1`).
- **Source Gap IDs:** `AUD-P1-05`, `04-§2`, `04-§4.2`, `04-§4.3`, `04-§4.4`, `04-§4.5`, `04-§4.6`, `04-§4.7`, `04-§8`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** None
- **Exact Files Touched:**
  - `apps/desktop/src/styles/tokens.css` `[NEW]`
  - `apps/desktop/src/lib/theme-generator.ts` `[NEW]`
  - `apps/desktop/src/styles.css`
  - `apps/desktop/src/lib/settings-store.ts`
  - `apps/desktop/package.json`
  - `apps/desktop/.stylelintrc.json` `[NEW]`
- **Technical Scope:**
  - Implement OKLCH theme generator (`theme-generator.ts`) taking `{ appearance: "system" | "dark" | "light", accent, contrast: "standard" | "high" }` (retiring redundant `midnight`/`obsidian`/`slate` static themes) and auto-honoring `prefers-contrast: more` and `forced-colors`.
  - Define exact tokens in `tokens.css`: neutral surface ladder (`--bg-app`, `--bg-surface`, `--bg-raised`, `--bg-code`, `--bg-hover`, `--bg-active`), high-contrast neutral primary button (`--primary-bg: #ECEDEF` / `--primary-fg: #0E0F11` dark = `16.4:1`), `--text-3` (`#8B9099` dark = `5.3:1+` on raised), 6 integer type sizes (`24/16/14/13/12/13-mono` scaled via `--ui-scale`), 4 radii (`4/6/12/full`), 4px spacing scale, Lucide `1.5px` stroke standard, calm motion tokens (`120/180/240ms`, no button `scale` press bounce, `prefers-reduced-motion`), and `data-density="comfortable" | "compact"`.
  - Codemod all 54 raw hex literals, 15 font sizes, and 11 radii in `styles.css` to tokens; add `stylelint` (`declaration-strict-value`) so drift fails CI.
  - Keep all Desktop asset references relative (`./harness-logo.png`, `./braid-logo.png`) per `AGENTS.md`.
- **Testable Acceptance Criteria:**
  - Automated WCAG relative-luminance unit test verifies every text/background token pair ≥ `4.5:1` and non-text UI ≥ `3:1` across Dark/Light × Standard/High Contrast.
  - `stylelint` reports `0` raw hex literals, `≤ 6` distinct font sizes, and `≤ 5` radii outside `tokens.css`.
  - `bun run --cwd apps/desktop build` resolves relative `./harness-logo.png` cleanly in Electron `file://` mode.

#### E4-S2: Default Layout Reset & Chrome Simplification — TitleBar, Remove ActivityBar, Rework Sidebar & Inspector
- **User Story:** As a user launching Braid, I want a calm 3-region workspace (thread sidebar, conversation, composer) with ≤15 controls and one empty state—where Inspector, Terminal, and rare views appear only when summoned or needed.
- **Source Gap IDs:** `AUD-P1-05`, `04-§0`, `04-§3.1`, `04-§3.2`, `04-§3.3`, `04-§3.4`, `04-§3.5`, `04-§3.8`, `04-§3.9`, `04-§3.10`, `04-§5.1`, `04-§6`
- **Priority:** `P1` | **Size:** `L` | **Dependencies:** `E4-S1`
- **Exact Files Touched:**
  - `apps/desktop/src/App.tsx`
  - `apps/desktop/src/components/TitleBar.tsx`
  - `apps/desktop/src/components/ActivityBar.tsx` `[DELETE]`
  - `apps/desktop/src/components/ProjectThreadStrip.tsx` `[DELETE]`
  - `apps/desktop/src/components/Sidebar.tsx`
  - `apps/desktop/src/components/ThreadRow.tsx` `[NEW]`
  - `apps/desktop/src/components/AgentInboxView.tsx`
  - `apps/desktop/src/components/RightCodePane.tsx`
  - `apps/desktop/src/components/StatusBar.tsx`
  - `apps/desktop/src/components/CommandPalette.tsx`
  - `apps/desktop/src/components/EmptyState.tsx` `[NEW]`
  - `apps/desktop/src/components/Toast.tsx` `[NEW]`
- **Technical Scope:**
  - Set launch defaults: Inspector closed (auto-opens on first turn diff/artifact unless disabled), Terminal closed (`⌘J`), StatusBar hidden by default (developer-mode toggle only).
  - Simplify `TitleBar` from 13 controls → 4: `[sidebar toggle] [breadcrumb: project / branch ● / thread title] — [⌘K field] — [inspector toggle]`. Move daemon URL pill, presets, reset-layout, code/preview toggles into `CommandPalette` (`⌘K`) and View menu; show daemon connection only when unhealthy.
  - Delete `ActivityBar.tsx` and `ProjectThreadStrip.tsx`; fold Inbox (shown only when non-empty) and Automations (collapsed footer section) into `Sidebar`; extract single-line `ThreadRow` (`32px`, unified status glyph slot, hover time + `⋯` rename/pin/archive/worktree, Today/Yesterday/Earlier grouping >10 threads).
  - Fold `ThreadHeader` into the TitleBar breadcrumb (showing only a compact `worktree: <name>` chip when non-default); simplify Welcome view to centered composer + 1-line greeting + 3 repo-aware suggestion chips + single `EmptyState` primitive.
  - Show Inspector (`RightCodePane`) tabs only when content exists (`Changes`, `Files`, `Preview`, `Artifacts`), moving Checkpoints into the `Changes` header history menu; add `Toast` primitive.
- **Testable Acceptance Criteria:**
  - Welcome screen renders `≤ 15` visible interactive controls, exactly `1` empty state, and neither Inspector nor Terminal open.
  - Every fact (branch, dirty state, model, access mode, connection) renders in exactly one location.
  - Automated `CommandPalette` test confirms every removed chrome action (Open Code, Open Preview, Reset Layout, Marketplace, Spaces, Daemon Logs, Settings) is registered and invocable from `⌘K`.

#### E4-S3: Transcript De-Emphasis, Shiki Highlighting, Virtualization, Inline `ApprovalCard` & `SmartComposer` Consolidation
- **User Story:** As a user reading agent answers and steering turns, I want the assistant's prose and code to be the loudest thing on screen, tool calls humanized and quiet, approvals inline in the transcript, and a clean 3-control composer that adapts while a turn is running.
- **Source Gap IDs:** `AUD-P1-05`, `02-G8`, `04-§3.6`, `04-§3.7`, `04-§6`, `04-§7`
- **Priority:** `P1` | **Size:** `L` | **Dependencies:** `E4-S1`, `E2-S4`
- **Exact Files Touched:**
  - `apps/desktop/src/components/AgentChatPane.tsx`
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW in E2-S4]`
  - `apps/desktop/src/components/ToolActivityGroup.tsx`
  - `apps/desktop/src/components/ApprovalCard.tsx` `[NEW]`
  - `apps/desktop/src/components/ApprovalModal.tsx`
  - `apps/desktop/src/components/SmartComposer.tsx`
  - `apps/desktop/src/components/WorkingSetBar.tsx`
  - `apps/desktop/src/components/CodeBlock.tsx` `[NEW]`
  - `apps/desktop/src/styles.css`
  - `apps/desktop/package.json`
- **Technical Scope:**
  - Drop chat-bubble chrome: user turns become plain `bg-raised` `r-lg` blocks with no accent left border or `"You"` label; assistant turns render plain prose on `--bg-app` with no `"Braid"` label, no per-turn token counts (moved to hover `⋯` "Turn details"), and no `<hr>` dividers (`24px` vertical rhythm); align transcript and composer to one `--content-max: 760px`.
  - Humanize tool rows (`"Ran echo 4"`, `"Read 3 files, searched 1 time"`) in `text-3` `13px`; hide raw JSON args/durations until expanded; render recovered tool errors neutrally (`warn` "retried" badge inside expanded group, reserving `danger` red for turn-level failures).
  - Add Shiki syntax highlighting in `CodeBlock.tsx` (28px quiet header, hover copy button) and virtualize long transcripts (`react-virtuoso` or turn-level virtualization beyond last ~6 turns).
  - Introduce inline `ApprovalCard` at transcript end (`Approve ↵`, `Deny esc`, `"Always allow <prefix>"` checkbox), restricting `ApprovalModal` to cross-thread background approvals; fold `WorkingSetBar` into `Changes` header + compact chip above composer (`"4 files changed · Review"`).
  - Consolidate `SmartComposer` from 7 visible controls → 3: `[+]`, combined `[Model · Effort ▾]`, combined `[Access ▾]` (`Ask first` / `Auto-edit` / `Full access`), plus `[Environment ▾]` on new threads only, context ring hidden `< 50%`, and while running: Send → **Stop (`■`)** + inline `Queue (↵)` / `Steer now (⌘↵)`.
- **Testable Acceptance Criteria:**
  - Default collapsed transcript displays zero raw JSON tool args, zero per-turn token counts, and zero red badges on recovered model retries.
  - Fenced TypeScript/Rust/Bash code blocks render syntax-highlighted tokens via Shiki without XSS regressions (`DOMPurify` preserved for prose).
  - `SmartComposer` hides context ring when `<50%`, hides Queue/Steer when idle, and switches to Stop + Queue/Steer while a turn is active.
  - 100-turn thread scrolls smoothly at 60fps via virtualization.

#### E4-S4: Responsive Breakpoints (`1280`/`960`/`720`), Allotment Snap, Settings Restructure & Full Keyboard/A11y Parity
- **User Story:** As a user working in a half-screen tile, small laptop window, or at 200% zoom with keyboard navigation, I want Braid to reflow cleanly down to `720×600`, snap panes smoothly, organize Settings in one structured view, and support every core shortcut and ARIA landmark.
- **Source Gap IDs:** `AUD-P1-05`, `04-§5.2`, `04-§6`, `04-§8`
- **Priority:** `P1` | **Size:** `M` | **Dependencies:** `E4-S2`, `E4-S3`
- **Exact Files Touched:**
  - `apps/desktop/electron/main.ts`
  - `apps/desktop/src/App.tsx`
  - `apps/desktop/src/styles.css`
  - `apps/desktop/src/components/SettingsView.tsx`
  - `apps/desktop/src/components/Sidebar.tsx`
  - `apps/desktop/src/components/RightCodePane.tsx`
- **Technical Scope:**
  - Lower Electron `BrowserWindow` minimums (`electron/main.ts:731-732`) from `1024×680` → `560×480`; adjust Allotment `minSize`s (sidebar `220`, center `420` / `360` focus-review, inspector `360`) with `snap` collapse and per-layout-state persistence.
  - Implement 4 responsive width breakpoints (`W ≥ 1280` wide, `960–1279` medium auto-collapsing sidebar when inspector opens, `720–959` compact overlay sidebar + full-pane inspector with `← Thread`, `< 720` narrow single-column + collapsed composer options).
  - Restructure `SettingsView` (1,395 LOC) into clean left-nav sections (`General`, `Appearance`, `Models & Providers`, `Access & Approvals`, `Environments / Spaces`, `Extensions`, `Automations`, `Connection`, `Advanced`) re-homing `SpacesView`, `MarketplaceView`, and `AutomationsView`.
  - Complete WCAG 2.2 accessibility checklist (`04` §8): `2px --accent` `:focus-visible` rings, roving `tabindex` in sidebar/tabs/menus, semantic landmarks (`nav`, `main[role=log]`, `complementary`, `region`), single assertive live region for approvals, `≥ 24×24` hit targets, and keyboard map (`⌘N`, `⌘K`, `⌘B`, `⌘⌥B`, `⌘J`, `⌘⇧R`, `⌘↑/↓`, `⌘.`, `⌘,`).
- **Testable Acceptance Criteria:**
  - Visual screenshot diff suite passes for **Welcome**, **Conversation**, and **Review** states at `1440px`, `1024px`, and `800px`, plus zero horizontal clipping and fully visible composer at `720×600` and `200%` zoom.
  - Keyboard-only walkthrough can create a thread, submit a prompt, approve/deny an inline tool card (`↵`/`esc`), open/close inspector (`⌘⌥B`), open/close terminal (`⌘J`), and open Settings (`⌘,`) with visible focus at every step.

---

## Phase 4 — Daemon/SQLite Persistence, KV-Cache Compaction & Small-Model Reliability

### Epic E5 — Shared Local Daemon, Hot-Reload Secrets, Onboarding & Power-User Ergonomics

#### E5-S1: Shared `~/.harness/daemon.json` Discovery, CLI/ACP Auto-Attach & Persisted `CronScheduler`
- **User Story:** As a developer switching between Braid Desktop, `harness tui`, `harness ask`, and IDE ACP, I want all local clients to share one running daemon, live sessions, and persistent cron automations without spawning competing runtimes or losing schedules on restart.
- **Source Gap IDs:** `AUD-P1-06`, `ARCH-P1-01`
- **Priority:** `P1` | **Size:** `M` | **Dependencies:** `E1-S1`, `E2-S3`
- **Exact Files Touched:**
  - `packages/gateway/src/daemon-lock.ts` `[NEW]`
  - `packages/gateway/src/cron.ts`
  - `packages/gateway/src/server.ts`
  - `packages/storage/src/sqlite-store.ts`
  - `packages/cli/src/index.ts`
  - `apps/desktop/electron/daemon-supervisor.ts`
- **Technical Scope:**
  - Write an owner-only (`0600`) `~/.harness/daemon.json` lock/discovery file (`{ pid, port, url, token, startedAt }`) from `DaemonSupervisor` and `harness gateway` (removing stale locks via `process.kill(pid, 0)` liveness probe).
  - Teach `harness tui`, `harness ask`, `harness acp`, and `harness rpc` to auto-attach to an already running healthy local daemon via `~/.harness/daemon.json` (with `--standalone` opt-out) instead of booting isolated `SqliteStore`/`LaneScheduler` processes.
  - Persist `CronScheduler` jobs (`cron_jobs` table in `SqliteStore`) and reload active schedules on daemon boot so restarts never wipe scheduled automations.
- **Testable Acceptance Criteria:**
  - Starting `harness gateway` writes `~/.harness/daemon.json` with `0600` permissions; running `harness ask` attaches over HTTP/WS to the same daemon and appears live in Desktop's thread list.
  - Creating a cron job via `/api/cron`, restarting the daemon, and calling `GET /api/cron` returns the persisted job with its next scheduled run intact.

#### E5-S2: Hot-Reload Keychain Secrets, First-Run Onboarding Wizard & `harness doctor` Diagnostics
- **User Story:** As a new user installing Braid, I want a guided 1-step setup when no provider key or local Ollama is detected, saving an API key to apply immediately without killing active turns, and a `harness doctor` check to diagnose environment issues fast.
- **Source Gap IDs:** `AUD-P1-05`, `ARCH-P1-12`
- **Priority:** `P1` | **Size:** `M` | **Dependencies:** `E1-S5`, `E4-S2`
- **Exact Files Touched:**
  - `packages/core/src/model-registry.ts`
  - `packages/gateway/src/server.ts`
  - `packages/cli/src/doctor.ts` `[NEW]`
  - `packages/cli/src/index.ts`
  - `apps/desktop/electron/secret-vault.ts`
  - `apps/desktop/electron/main.ts`
  - `apps/desktop/electron/daemon-supervisor.ts`
  - `apps/desktop/src/components/FirstRunWizard.tsx` `[NEW]`
  - `apps/desktop/src/components/SettingsView.tsx`
  - `apps/desktop/src/App.tsx`
- **Technical Scope:**
  - Add an authenticated `POST /api/runtime/credentials` (UI-capability-gated) route on `GatewayServer` that hot-reloads provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`) into `ModelRegistry` in memory; add AWS slots to `secret-vault.ts` and stop restarting the daemon in `electron/main.ts:563-566` on key save.
  - Build `FirstRunWizard.tsx` shown automatically when zero cloud keys are configured and local Ollama (`http://127.0.0.1:11434/v1`) is unreachable: detects Ollama live, offers 1-click Keychain API key entry + live "Test Connection" ping + workspace picker.
  - Implement `harness doctor` (`packages/cli/src/doctor.ts`) and `GET /api/health/diagnostics` reporting provider reachability, Ollama `/api/show` status, `rg`/`git` binaries, Seatbelt/`bwrap` sandbox health, SQLite WAL integrity, and connected MCP server health.
- **Testable Acceptance Criteria:**
  - Saving a new API key in Desktop Settings updates `GET /api/models` within 500ms without restarting the daemon PID or interrupting an active turn.
  - Launching Desktop with no keys and Ollama stopped displays `FirstRunWizard` instead of failing mid-turn with `APICallError`.
  - Running `bun run packages/cli/src/index.ts doctor` outputs structured pass/warn/fail diagnostics with exit code `0` when healthy.

#### E5-S3: Unified Slash Commands (`.harness/commands/*.md`), Custom `~/.harness/keybindings.json` & Granular Cache/Context Telemetry
- **User Story:** As a power user, I want the same slash commands across Desktop and TUI (plus custom `.harness/commands/*.md` prompt templates), customizable keybindings, and cache-hit / per-section token breakdown telemetry so I can see where context goes.
- **Source Gap IDs:** `ARCH-P2-01`, `ARCH-P2-04`
- **Priority:** `P2` | **Size:** `M` | **Dependencies:** `E4-S4`, `E6-S1`
- **Exact Files Touched:**
  - `packages/core/src/slash-commands.ts` `[NEW]`
  - `packages/core/src/agent-engine.ts`
  - `packages/core/src/types.ts`
  - `packages/gateway/src/server.ts`
  - `packages/channels/src/cli/commands.ts`
  - `apps/desktop/src/lib/keybindings.ts` `[NEW]`
  - `apps/desktop/src/components/SmartComposer.tsx`
  - `apps/desktop/src/components/SettingsView.tsx`
  - `apps/desktop/src/App.tsx`
- **Technical Scope:**
  - Unify built-in slash commands (`/plan`, `/act`, `/compact`, `/handoff`, `/diff`, `/worktree`, `/rewind`, `/fork`, `/mode`, `/model`, `/plugin`, `/clear`, `/doctor`, `/init`, `/cost`) and load custom `.harness/commands/*.md` templates via `GET /api/commands`, consuming one list in Desktop `SmartComposer` and CLI `commands.ts`.
  - Load and hot-reload `~/.harness/keybindings.json` with duplicate-key and reserved-shortcut validation (`Shift+Tab` mode cycle, `⌘.`/`Esc` stop turn, `⌥↑` edit queued steer, `⌘⇧R` rewind) and surface editable bindings in `SettingsView`.
  - Extend `turn.usage_updated` / `context.updated` with `{ cacheReadTokens, cacheWriteTokens, cacheHitPct, breakdown: { system, memory, tools, mcp, transcript } }` and emit a `prompt_cache_break` diagnostic warning whenever system/tool prefix hashes change mid-session.
- **Testable Acceptance Criteria:**
  - Adding `.harness/commands/review-pr.md` makes `/review-pr` immediately appear in both Desktop `/` autocomplete and CLI TUI.
  - Invalid duplicate bindings in `~/.harness/keybindings.json` produce a clear validation warning without breaking default shortcuts.
  - Hovering the context meter (or running `/cost`) displays cache hit % and per-section token breakdown.

---

### Epic E6 — KV-Cache Prefix Hygiene & LLM-Backed Compaction Pipeline

#### E6-S1: Anthropic `cacheControl` Breakpoints & Prefix-Stable `planMode`/`ToolSearch` Prompt Assembly
- **User Story:** As a user running multi-step coding sessions on Anthropic/Bedrock Claude, I want prompt caching enabled by default and immune to `planMode` toggles or deferred tool activations so my token costs drop up to 10× and responses stay fast.
- **Source Gap IDs:** `ARCH-P0-03`, `ARCH-P1-03`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E1-S1`
- **Exact Files Touched:**
  - `packages/core/src/agent-engine.ts`
  - `packages/core/src/memory.ts`
  - `packages/core/src/compaction.ts`
  - `packages/core/src/model-registry.ts`
- **Technical Scope:**
  - Attach `providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } }` breakpoints in `AgentEngine.executeSingleStep` (`agent-engine.ts:2179-2189`) on the static system prompt block, static tool definitions block, and the penultimate conversation turn (for Anthropic & Bedrock Claude models).
  - Preserve `AGENTS.md` byte-stable frozen prefix invariant: remove `systemPrompt` mutation on `planMode` toggle (`agent-engine.ts:1694-1697`) and inject `[PLAN MODE ACTIVE]` as a tail `<system-reminder>` user block instead.
  - Keep the top-level serialized `tools` prefix stable across `ToolSearch` activations (`agent-engine.ts:1014-1044, 1796`) by returning activated schemas in the `tool_search` tool result / tail reminder rather than mutating the front tool array mid-turn.
  - Defer destructive in-place `micro` tool-output rewrites (`compaction.ts:88-121`) until compaction threshold is actually crossed (or use non-cache-breaking tail pruning) so cached prefixes remain untouched on normal turns.
- **Testable Acceptance Criteria:**
  - Mock Anthropic adapter test asserts `cacheControl: { type: "ephemeral" }` is emitted on system, tools, and recent turn messages.
  - Toggling `planMode` on/off and activating a deferred tool via `tool_search` leaves `sha256(systemPrompt)` and `sha256(serializedTools)` **byte-identical** across steps 1..N.

#### E6-S2: LLM-Backed Compaction Summarizer, Output Reserve, Reactive 413 Recovery, Hierarchical Rules & `session_search` Tool
- **User Story:** As a developer in long multi-hour coding sessions, I want compaction to preserve architectural decisions via a real LLM summary (never silently truncating to 10×160-char lines), recover from 413 context-limit errors, bound hierarchical memory files, and let the agent recall pruned details via `session_search`.
- **Source Gap IDs:** `ARCH-P0-03`, `ARCH-P1-03`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E6-S1`
- **Exact Files Touched:**
  - `packages/core/src/compaction.ts`
  - `packages/core/src/memory.ts`
  - `packages/core/src/agent-engine.ts`
  - `packages/tools/src/builtin/session-search.ts` `[NEW]`
  - `packages/tools/src/builtin/index.ts`
  - `packages/cli/src/index.ts`
- **Technical Scope:**
  - Wire a real LLM `summarize` callback into `CompactionPipeline` in `createRuntime()` (`packages/cli/src/index.ts:837-855`) using the active/fast model with a structured prompt preserving goals, modified files, decisions, and open TODOs, guarded by `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3` (falling back cleanly if the summarizer fails).
  - Reserve `maxOutputTokens` + safety buffer (`effectiveBudget = contextWindow - maxOutputTokens - 8_192`, scaled proportionally for small models) and pad token estimation (`chars / 3.0` + tool schema tokens) instead of raw `chars / 4`.
  - Add reactive HTTP 400/413 `context_length_exceeded` / `prompt_too_long` recovery in `AgentEngine`: trigger emergency compaction and retry once before failing the turn.
  - Upgrade `MemoryManager` (`memory.ts:38-45`) to walk ancestor `AGENTS.md` / `CLAUDE.md` / `.agents/rules/*.md` (frozen byte-stably once at session start) with a strict `200`-line / `25 KB` entrypoint cap per file so bloated memory never starves context.
  - Register `session_search` tool backed by `SqliteStore` `messages_fts` so the agent can recall pruned conversation details after compaction.
- **Testable Acceptance Criteria:**
  - Triggering Tier-2 compaction invokes the LLM summarizer and preserves file paths & decisions rather than calling `deterministicSummary()`; 3 consecutive summarizer errors trip the circuit breaker cleanly.
  - Simulated upstream `413 prompt_too_long` triggers reactive compaction and succeeds on retry.
  - `MemoryManager` freezes ancestor rules at session start and truncates a 500-line `MEMORY.md` to `≤ 200` lines / `≤ 25 KB` deterministically.
  - `session_search({ query: "migration key" })` returns ranked FTS5 hits from earlier compacted turns.

---

### Epic E7 — Local & Small-Model (`inkling-2-mini` / Ollama) Reliability

#### E7-S1: Real Ollama `/api/show` Context Discovery, Dynamic `contextBudget`, `num_ctx`/`temperature` & `<think>` Stream Parsing
- **User Story:** As a user running local Ollama models (`inkling-2-mini`, Qwen3, DeepSeek-R1, Llama 3.2), I want Braid to discover each model's real context window, pass explicit `num_ctx` and low tool-calling temperature, recompute compaction budgets on model switches, and parse inline `<think>...</think>` blocks into reasoning items.
- **Source Gap IDs:** `AUD-P0-08`, `ARCH-P0-05`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E1-S1`, `E2-S2`, `E6-S2`
- **Exact Files Touched:**
  - `packages/core/src/model-registry.ts`
  - `packages/core/src/agent-engine.ts`
  - `packages/core/src/think-tag-parser.ts` `[NEW]`
  - `packages/cli/src/index.ts`
- **Technical Scope:**
  - In `discoverOllamaModels()` (`model-registry.ts:455-535`), query `POST /api/show` (using `createLoopbackDirectFetch()` / `NO_PROXY`-safe) to extract `model_info["*.context_length"]` and Modelfile `num_ctx`, eliminating the hardcoded `128_000` context window lie (`L502, L1067`) with a conservative `8_192` fallback if `/api/show` omits it.
  - Pass Ollama `num_ctx` (capped to discovered `contextWindow`, e.g., `Math.min(16_384, contextWindow)`) and `temperature: 0.1` for small local tool-calling models so Ollama never silently truncates at its `2048`/`4096` default.
  - Recompute per-session `contextBudget` dynamically from the active model's real `contextWindow` on session init AND whenever `setModel()` is called (removing the static `Math.max(8_192, ...)` floor in `cli/index.ts:843` so 4K models compact around ~2.8K tokens before head truncation).
  - Implement a streaming state-machine `ThinkTagParser` (`think-tag-parser.ts`) on OpenAI-compatible streams that routes `<think>...</think>` tokens into `reasoning` `TurnItem` deltas instead of leaking raw markup into `agent_message` prose.
- **Testable Acceptance Criteria:**
  - Mock Ollama `/api/show` returning `context_length: 8192` sets `ModelCapabilities.contextWindow = 8192` and triggers compaction well before `8192` tokens; switching from Claude (200K) to `ollama/inkling-2-mini` immediately recalculates the session's `contextBudget`.
  - Streaming `"<think>checking file</think>Here is the fix"` on an OpenAI-compatible provider produces one `reasoning` item (`"checking file"`) and one `agent_message` item (`"Here is the fix"`) with zero `<think>` tags in prose.

#### E7-S2: Tolerant Leaked Tool-Call Recovery, All-Tool Arg Alias Repair, Simple `edit` Tool & 3× Loop Breaker
- **User Story:** As a user running 3B–14B local models, I want Braid to recover fenced JSON, XML `<tool_call>`, and preamble-prefixed tool calls (including mutating tools gated through normal permissions), normalize hallucinated parameter aliases, provide a simple `edit` tool without hash anchors, and break 3× repeated tool loops automatically.
- **Source Gap IDs:** `AUD-P0-08`, `ARCH-P0-05`, `ARCH-P1-06`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E7-S1`, `E1-S3`
- **Exact Files Touched:**
  - `packages/core/src/small-model-recovery.ts` `[NEW]`
  - `packages/core/src/agent-engine.ts`
  - `packages/tools/src/builtin/edit.ts` `[NEW]`
  - `packages/tools/src/builtin/index.ts`
- **Technical Scope:**
  - Replace narrow index-0 `extractLeadingLeakedToolCall` (`agent-engine.ts:739-882`) with `small-model-recovery.ts` capable of extracting tool calls from: raw JSON, ```` ```json ```` markdown fences, `<tool_call>{...}</tool_call>` XML, `<function=name><parameter=k>v</parameter></function>`, and short preamble-prefixed JSON (after `<think>` stripping).
  - Remove the read-only-only restriction (`agent-engine.ts:2380`) and plain-text hallucination re-prompt (`L1865-1868`): dispatch recovered mutating tool calls (`write`, `edit`, `bash`) through the exact same `StreamingToolExecutor` + `ApprovalPolicyEngine` fail-closed pipeline as native tool calls.
  - Expand `repairToolCallArgs` (`agent-engine.ts:424-461`) across all core tools: `file_path`/`filepath`/`filename` → `path` (`read`/`write`/`edit`/`hashline_edit`), `cmd`/`script` → `command` (`bash`), `query`/`search`/`regex` → `pattern` (`grep`), stringified numbers → integers (`offset`/`limit`).
  - Add a standard `edit` (`path`, `oldString`, `newString`, unique match + whitespace-normalized fallback, wired to `FileTime` and `diff.proposed`) tool in `packages/tools/src/builtin/edit.ts` `[NEW]` and swap `hashline_edit` → `edit` when `isSmallLocalModel()` is true.
  - Add an action-signature loop breaker in `AgentEngine.executeTurn`: hash `(toolName, canonicalArgs, errorCode?)`; after `3` consecutive identical calls or identical failing tool errors, inject a corrective `<system-reminder>` breaking the loop (and stop cleanly if repeated once more instead of burning 50 steps).
- **Testable Acceptance Criteria:**
  - Fixture tests verify fenced JSON, `<tool_call>` XML, and `"Sure:\n{\"name\":\"bash\",\"arguments\":{\"cmd\":\"ls\"}}"` are all extracted, alias-repaired (`cmd → command`), and routed through `ApprovalPolicyEngine`.
  - Under `isSmallLocalModel()`, `edit` is exposed instead of `hashline_edit` and succeeds on unique substring replacement.
  - A mock model emitting the same failing tool call 4 times is halted cleanly after 3 repetitions with a structured loop-breaker notice instead of running 50 steps.

---

## Phase 5 — Codebase Indexing, Worktree Subagents, Time-Travel Checkpoints, Extensibility & Cloud Spaces

### Epic E8 — Ripgrep Codebase Indexing, Real `web_search`, Rich `@` Mentions & LSP Diagnostics

#### E8-S1: Ripgrep-Backed `grep`/`glob` with `.gitignore` & Regex Fallback + Multi-Provider `web_search`
- **User Story:** As an engineer working in a large monorepo, I want `grep` and `glob` to execute in milliseconds via `rg` respecting `.gitignore` without crashing on unescaped regexes, and `web_search` to return real programming search results.
- **Source Gap IDs:** `AUD-P1-04`, `ARCH-P0-04`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E1-S2`
- **Exact Files Touched:**
  - `packages/tools/src/builtin/grep.ts`
  - `packages/tools/src/builtin/glob.ts`
  - `packages/tools/src/builtin/web-search.ts`
  - `apps/desktop/electron/secret-vault.ts`
- **Technical Scope:**
  - Delegate `grep.ts` to `rg --json --smart-case --max-filesize 2M --max-columns 500` (auto-respecting `.gitignore`, skipping binary files, enforcing workspace path containment) with automatic fallback to `rg --fixed-strings` when `pattern` fails regex compilation (no unhandled `SyntaxError`) and safe pure-JS fallback (with line-length cap + `.gitignore` filter) only if `rg` is absent.
  - Delegate `glob.ts` to `rg --files` (respecting `.gitignore`) with safe fallback.
  - Upgrade `web-search.ts` from DuckDuckGo Instant Answer JSON (`api.duckduckgo.com`) to pluggable real search providers (Brave Search API, Tavily, Exa, or configurable SearXNG endpoint via env/Keychain) with clear setup error when unconfigured and `<untrusted_external_content>` result wrapping.
- **Testable Acceptance Criteria:**
  - `grep({ pattern: "foo(" })` with `literal` unset returns fixed-string matches (zero unhandled `SyntaxError`), ignores gitignored directories, and caps long minified lines.
  - `grep` completes on a 10k-file fixture workspace in `< 150ms` via `rg`.
  - `web_search` hits the configured Brave/Tavily/Exa/SearXNG provider (verified via mocked fetch tests) and wraps results in `<untrusted_external_content>`.

#### E8-S2: Server-Side Rich `@` Context Mentions (`@file`, `@folder`, `@symbol`, `@git`, `@diagnostics`, `@url`) & Workspace Search API
- **User Story:** As a developer prompting Braid in Desktop or TUI, I want `@` autocomplete to search my entire repository (not just 200 shallow files), support `@file#L10-40`, `@folder`, `@symbol`, `@git`, `@diagnostics`, and `@url`, and inline their bounded content server-side so the model answers immediately.
- **Source Gap IDs:** `ARCH-P1-04`
- **Priority:** `P1` | **Size:** `L` | **Dependencies:** `E8-S1`
- **Exact Files Touched:**
  - `packages/gateway/src/workspace-api.ts`
  - `packages/gateway/src/mention-resolver.ts` `[NEW]`
  - `packages/gateway/src/server.ts`
  - `apps/desktop/src/lib/daemon-client.ts`
  - `apps/desktop/src/components/SmartComposer.tsx`
  - `apps/desktop/src/App.tsx`
  - `packages/channels/src/cli/App.tsx`
- **Technical Scope:**
  - Add `GET /api/workspace/search?q=` (`rg --files` fuzzy-filtered across full repo depth) and `GET /api/workspace/symbols?q=` (lightweight regex/Tree-sitter symbol outline index for TS/JS/Python/Go/Rust).
  - Build server-side `mention-resolver.ts` resolving structured turn attachments (`@file` with optional `#Lstart-end`, `@folder` tree listing, `@symbol` exact range, `@git` working/staged/branch diff, `@diagnostics` active compiler/LSP problems, `@url` fetched markdown wrapped as untrusted) into bounded `<context_attachment>` blocks honoring `path-guard.ts` workspace containment.
  - Upgrade `SmartComposer.tsx` (removing the 200-file depth-3 cap at `L58`) and `App.tsx` (`L1509-1513`) to send typed `attachments[]` instead of prepending `[Attached workspace files: ...]` plain text.
- **Testable Acceptance Criteria:**
  - Searching `@` for a file 6 directories deep in a 1,000-file repo returns it via `/api/workspace/search`.
  - Submitting `@packages/core/src/types.ts#L1-20` inlines lines 1–20 in a `<context_attachment>` block before step 0 without requiring an extra `read` tool call.
  - `@file` referencing `../../.ssh/id_rsa` is rejected by `path-guard.ts`.

#### E8-S3: Wire Lazy `LspClient` into `AcpAdapter` & Post-Edit Compiler Diagnostics
- **User Story:** As a developer editing TypeScript, Python, or Rust files with Braid, I want the agent to automatically receive newly introduced compiler/type errors right after `write` or `edit` so it fixes broken code in the same turn.
- **Source Gap IDs:** `AUD-P2-04`, `ARCH-P1-05`
- **Priority:** `P1` | **Size:** `M` | **Dependencies:** `E1-S2`, `E7-S2`
- **Exact Files Touched:**
  - `packages/channels/src/acp/lsp-client.ts`
  - `packages/channels/src/acp/acp-adapter.ts`
  - `packages/tools/src/builtin/write.ts`
  - `packages/tools/src/builtin/hashline-edit.ts`
  - `packages/tools/src/builtin/edit.ts` `[NEW in E7-S2]`
  - `packages/cli/src/index.ts`
- **Technical Scope:**
  - Instantiate a lazy per-language `LspClient` manager (`typescript-language-server`, `pyright-langserver`, `rust-analyzer`, started only when a matching file is touched and binary exists on PATH) and wire it into both `AcpAdapter` (`cli/index.ts:1506-1536`) and `ToolContext.getDiagnostics(path)`.
  - After successful `write`, `edit`, or `hashline_edit`, wait up to `1500ms` for updated diagnostics on the edited file and append newly introduced errors (capped at 10 diagnostics) to the tool result output; expose active diagnostics to `@diagnostics` (`E8-S2`).
- **Testable Acceptance Criteria:**
  - Unit test with a mocked LSP server verifies `write` introducing a syntax/type error appends the exact file:line diagnostic to the tool result.
  - When no language server binary is installed, `write`/`edit` degrades gracefully with zero latency penalty or errors.

---

### Epic E9 — Non-Destructive `FileHistory` Checkpoints & Turn-Dot Time-Travel

#### E9-S1: Replace Destructive `git clean -fd` with Pre-Edit Content-Addressed `FileHistory` & SQLite Redo Stack
- **User Story:** As a developer rewinding an agent turn, I want rewind to restore ONLY the files the agent actually modified—never deleting my own untracked scratch files or concurrent editor changes—and to keep my Redo stack intact across daemon restarts.
- **Source Gap IDs:** `AUD-P0-07`, `ARCH-P0-07`, `ARCH-P1-08`
- **Priority:** `P0` | **Size:** `L` | **Dependencies:** `E1-S5`
- **Exact Files Touched:**
  - `packages/storage/src/file-history.ts` `[NEW]`
  - `packages/storage/src/checkpoint-manager.ts`
  - `packages/storage/src/shadow-git.ts`
  - `packages/storage/src/sqlite-store.ts`
  - `packages/storage/src/index.ts`
  - `packages/tools/src/builtin/write.ts`
  - `packages/tools/src/builtin/hashline-edit.ts`
  - `packages/tools/src/builtin/edit.ts` `[NEW in E7-S2]`
  - `packages/tools/src/builtin/bash.ts`
- **Technical Scope:**
  - Build `FileHistory` (`~/.harness/file-history/<sessionId>/<sha256>@v<N>`) hooked pre-mutation into `write`, `edit`, and `hashline_edit` (recording original content hash or `existed: false` marker before first modification in a turn), paired with scoped diff capture for `bash` mutations—eliminating whole-repo `git add -A` per turn and **removing destructive `git reset --hard` + `git clean -fd`** (`shadow-git.ts:407-426`).
  - Persist `redo_stack` entries in a new `checkpoint_redo_stack` SQLite table (`checkpoint-manager.ts:182`) so Redo survives daemon restarts.
  - Invalidate `FileTime` for every restored path during `rewind` and `redoRewind`.
- **Testable Acceptance Criteria:**
  - Creating an untracked file `scratch.txt` outside the agent, letting the agent edit `src/a.ts` and create `src/b.ts`, and running `rewind("both")` reverts `src/a.ts`, removes `src/b.ts`, and leaves `scratch.txt` **100% untouched**.
  - Restarting `CheckpointManager` (new instance against same SQLite DB) after a rewind still succeeds on `redoRewind()`.
  - Rewinding on a 10,000-file repository completes in `< 100ms` (O(touched files), not O(repo)).

#### E9-S2: Turn-Dot Checkpoint Popover (`ConversationTurnRail`) & User Message Edit/Resubmit/Fork
- **User Story:** As a Desktop user navigating a multi-turn thread, I want clicking a turn dot or hovering a user message to let me restore code & chat, restore code only, fork the thread from that turn, or edit and resubmit my prompt cleanly.
- **Source Gap IDs:** `AUD-P1-05`, `ARCH-P1-08`
- **Priority:** `P1` | **Size:** `M` | **Dependencies:** `E9-S1`, `E2-S4`, `E4-S3`
- **Exact Files Touched:**
  - `apps/desktop/src/components/ConversationTurnRail.tsx`
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW in E2-S4]`
  - `apps/desktop/src/components/AgentChatPane.tsx`
  - `apps/desktop/src/App.tsx`
  - `apps/desktop/src/lib/daemon-client.ts`
- **Technical Scope:**
  - Bind each turn dot in `ConversationTurnRail` (repositioned as a hover-revealed right-gutter minimap when `turns.length >= 4` per `04` §3.6) and user turn hover menu to its `checkpointId`.
  - Add a compact popover offering: *Scroll to turn*, *Restore code & chat to here*, *Restore code only*, *Fork thread from here*, and *Edit & resubmit* (rewinds to turn's pre-prompt checkpoint and pre-fills the composer with the original prompt text).
- **Testable Acceptance Criteria:**
  - Clicking *Edit & resubmit* on Turn 2 rewinds the session to before Turn 2, updates the visible transcript immediately, and populates `SmartComposer` with Turn 2's prompt.
  - Clicking *Fork thread from here* opens a new forked thread containing Turns 1..k with identical items.

---

### Epic E10 — Worktree-Isolated Subagents, `.agent.md` Personas & Swarm Activation

#### E10-S1: Worktree-Isolated & Async Background `spawn_subagent` with Persisted Worktree Recovery & Dependency Setup
- **User Story:** As a developer delegating parallel coding tasks to subagents, I want mutating subagents to run in isolated Git worktrees (with dependencies ready) without colliding in my working tree, support async background execution that wakes the parent on completion, and survive daemon restarts.
- **Source Gap IDs:** `ARCH-P0-06`, `ARCH-P1-07`
- **Priority:** `P0` | **Size:** `L` | **Dependencies:** `E1-S1`, `E3-S3`
- **Exact Files Touched:**
  - `packages/tools/src/builtin/spawn-subagent.ts`
  - `packages/orchestration/src/subagent-orchestrator.ts`
  - `packages/orchestration/src/worktree-manager.ts`
  - `packages/storage/src/sqlite-store.ts`
  - `packages/gateway/src/server.ts`
  - `packages/cli/src/index.ts`
- **Technical Scope:**
  - Add `isolation?: "inherit" | "worktree"` (defaulting mutating roles to `"worktree"`, read-only explorers to `"inherit"`) and `run_in_background?: boolean` to `spawn_subagent`.
  - Wire `SubagentOrchestrator` into `TaskRegistry` (`E3-S3`) and `NotificationQueue` so background subagents return `{ taskId, childSessionId }` immediately and drain `<task-notification>`s back into the parent session (wiring `onTaskNotification` in `cli/index.ts:909-915`).
  - Persist worktree bindings (`session_worktrees` table in `SqliteStore`) so `GET /worktree/diff` and `POST /worktree/merge` survive daemon restart; stop silently swallowing worktree creation errors in `POST /api/sessions` (`server.ts:1669-1671`) — return a structured `500`/`400` error instead of mutating the main repo!
  - In `WorktreeManager.create()`, symlink root `node_modules` (when compatible) or execute optional `.harness/worktree-setup.sh` so `bun test` and `tsc` work inside fresh worktrees immediately.
- **Testable Acceptance Criteria:**
  - 3 parallel `spawn_subagent({ isolation: "worktree" })` calls edit overlapping files in isolated branches with zero file conflicts in the parent workspace.
  - Background subagent finishes and wakes/notifies the parent session via `<task-notification>` with `parentItemId` linking nested events.
  - Restarting the daemon preserves worktree metadata; `GET /api/sessions/:id/worktree/diff` returns the diff instead of `404`.
  - Failed `git worktree add` returns an explicit HTTP error rather than falling back to the main workspace.

#### E10-S2: Wire `AgentRegistry` (`.agent.md` Roles, Models, Tool Allowlists, `CacheSafeParams` Fork) & Two-Model Plan/Act Routing
- **User Story:** As a user defining custom `.harness/agents/*.agent.md` personas (e.g., read-only `explorer`, `reviewer`, fast `implementer`), I want `spawn_subagent` and Plan/Act mode routing to honor each persona's system prompt, model, effort, tool allowlist, and cache-sharing fork settings.
- **Source Gap IDs:** `AUD-P1-03`, `ARCH-P1-07`, `ARCH-P2-02`
- **Priority:** `P1` | **Size:** `M` | **Dependencies:** `E10-S1`, `E6-S1`
- **Exact Files Touched:**
  - `packages/orchestration/src/subagent-orchestrator.ts`
  - `packages/orchestration/src/fork-agent.ts`
  - `packages/extensibility/src/agent-registry.ts`
  - `packages/core/src/agent-engine.ts`
  - `packages/core/src/model-registry.ts`
  - `packages/cli/src/index.ts`
- **Technical Scope:**
  - Wire `AgentRegistry` into `SubagentOrchestrator.executeChild()` (`subagent-orchestrator.ts:665-697`): resolve `request.role` against discovered `.agent.md` definitions (applying `systemPrompt`, `model`, `effort`, `tools` allowlist / `disallowedTools`, and `TrustPolicy` 3P boundary stripping).
  - Give each child subagent an isolated scoped `ToolRegistry` view (fixing shared `StreamingToolExecutor` races) and use `ForkAgent` with `CacheSafeParams` when `fork: true` is requested so child turns reuse the parent's prompt cache.
  - Add optional two-model routing (`planModelId` / `actModelId`, e.g., frontier planner in `plan` mode + fast/local executor in `act` mode) configurable in `ModelRegistry` and `SessionRuntimeState`.
- **Testable Acceptance Criteria:**
  - Defining `.harness/agents/explorer.agent.md` with `tools: [read, grep, glob]` and spawning `role: "explorer"` restricts the child toolset strictly to read-only tools and uses the persona's system prompt and model.
  - Configuring `planModelId` vs `actModelId` switches models cleanly across `/plan` ↔ `/act` transitions without mutating sibling sessions.

#### E10-S3: Activate `CoordinatorMode`, `SwarmMailbox`, `SharedTaskGraph` & `SharedArtifactManager` with Desktop Inbox Views
- **User Story:** As a team lead orchestrating complex multi-module refactors, I want an opt-in multi-worker coordinator/swarm mode with a shared task DAG, file locks, inter-agent mailbox, and Desktop Inbox visibility.
- **Source Gap IDs:** `AUD-P2-02`
- **Priority:** `P2` | **Size:** `L` | **Dependencies:** `E10-S1`, `E10-S2`, `E4-S2`
- **Exact Files Touched:**
  - `packages/orchestration/src/coordinator.ts`
  - `packages/orchestration/src/mailbox.ts`
  - `packages/orchestration/src/task-graph.ts`
  - `packages/core/src/shared-artifacts.ts`
  - `packages/gateway/src/server.ts`
  - `packages/cli/src/index.ts`
  - `apps/desktop/src/components/AgentInboxView.tsx`
- **Technical Scope:**
  - Inject `WorktreeManager`, `SwarmMailbox`, `SharedTaskGraph`, and `SharedArtifactManager` into `CoordinatorMode` in `createRuntime()` (`cli/index.ts:943-949`).
  - Expose swarm/coordinator control tools and `/api/swarms` HTTP/WS status routes; render active workers, task DAG progress, and shared artifacts inside the reworked Sidebar Inbox / Inspector view.
- **Testable Acceptance Criteria:**
  - Running a 2-worker coordinator test decomposes a task graph, assigns worktrees via `WorktreeManager`, exchanges messages via `SwarmMailbox`, publishes a `SharedArtifact`, and streams status updates to `/api/swarms`.

---

### Epic E11 — Live Extensibility: MCP Schema/Config, Progressive `SKILL.md`, `PluginHost` & Inline Canvas

#### E11-S1: Preserve MCP `inputSchema` (`jsonSchema()`), Auto-Discover `.mcp.json` & Ship `/api/mcp` + Desktop MCP Management
- **User Story:** As a developer connecting MCP servers (GitHub, Postgres, Linear, local tools), I want Braid to auto-load `.mcp.json` on startup, preserve every MCP tool's full JSON Schema parameters, and let me connect/disconnect/authenticate servers from Desktop Settings.
- **Source Gap IDs:** `AUD-P1-03`, `ARCH-P0-08`
- **Priority:** `P0` | **Size:** `M` | **Dependencies:** `E1-S2`, `E6-S1`
- **Exact Files Touched:**
  - `packages/extensibility/src/mcp-manager.ts`
  - `packages/tools/src/tool.ts`
  - `packages/tools/src/builtin/tool-search.ts`
  - `packages/gateway/src/server.ts`
  - `packages/cli/src/index.ts`
  - `apps/desktop/src/lib/daemon-client.ts`
  - `apps/desktop/src/components/SettingsView.tsx`
- **Technical Scope:**
  - Fix `McpManager.connect()` (`mcp-manager.ts:1019-1031`): preserve `remoteTool.inputSchema` using AI SDK's `jsonSchema(...)` helper instead of replacing it with `z.record(z.unknown())`; teach `ToolRegistry` (`tool.ts`) and `ToolSearch` (`describeZodSchema` in `tool-search.ts`) to inspect and validate raw JSON Schema definitions alongside Zod schemas.
  - Auto-discover and connect configured MCP servers on boot from `.mcp.json`, `.harness/mcp.json`, `~/.harness/mcp.json`, and enabled marketplace plugin `mcpServers` manifests (`cli/index.ts:748-755`), deferring schemas behind `ToolSearch` when count exceeds threshold (KV-cache safe).
  - Add `POST /api/mcp` (add/connect), `DELETE /api/mcp/:name` (disconnect/remove), and OAuth 2.1 PKCE callback routes (UI-capability-gated) in `GatewayServer`, and wire an MCP Servers section inside `SettingsView` Extensions.
- **Testable Acceptance Criteria:**
  - Connecting a test MCP server exposing `create_issue({ title: string, labels: string[] })` preserves `title` and `labels` in both `ToolRegistry.toAiSdkTools()` and `tool_search` output (zero `z.record(z.unknown())` erasure).
  - Placing a valid `.mcp.json` in workspace root auto-connects the server on daemon boot and lists its tools in `GET /api/mcp`.
  - Adding/removing an MCP server from Desktop Settings updates connected tools live without restarting the daemon.

#### E11-S2: Wire `SkillLoader` Progressive Index + `activate_skill` / `skill_manage` Tools into `AgentEngine`
- **User Story:** As a user with workspace and plugin `SKILL.md` skills, I want the agent to see a lightweight list of available skills at session start, load full skill instructions on demand without bloating context, and manage skills safely.
- **Source Gap IDs:** `AUD-P1-03`, `ARCH-P0-08`
- **Priority:** `P0` | **Size:** `S` | **Dependencies:** `E6-S1`, `E1-S2`
- **Exact Files Touched:**
  - `packages/extensibility/src/skill-loader.ts`
  - `packages/core/src/agent-engine.ts`
  - `packages/cli/src/index.ts`
  - `packages/tools/src/builtin/index.ts`
- **Technical Scope:**
  - Freeze a deduplicated `<available_skills>` index (`name` + 1-line `description` + path only — progressive disclosure) from `SkillLoader.discover()` into the session's byte-stable startup context in `AgentEngine`.
  - Register `activate_skill` (returns full `SKILL.md` body into tool result) and `createSkillManageTool(skillLoader)` (gated by write approval) in `createRuntime()` (`cli/index.ts:728-736`).
- **Testable Acceptance Criteria:**
  - Starting a session in a workspace with `.harness/skills/deploy/SKILL.md` injects only `deploy` + description into the frozen prefix (not full body); calling `activate_skill({ name: "deploy" })` returns the full markdown instructions.
  - `skill_manage` write operations prompt for approval via `ApprovalPolicyEngine` and fail closed if denied.

#### E11-S3: Load Installed Marketplace Plugins into `PluginHost` Hooks & Ship `render_canvas` + Inline Generative UI Cards
- **User Story:** As a user installing Marketplace plugins or asking Braid for diagrams/interactive widgets, I want installed plugins to activate their hooks/skills/MCPs immediately and the agent to render inline auto-resizing HTML/SVG canvas widgets synced to my theme.
- **Source Gap IDs:** `AUD-P1-03`, `ARCH-P1-09`
- **Priority:** `P1` | **Size:** `M` | **Dependencies:** `E11-S1`, `E11-S2`, `E4-S1`
- **Exact Files Touched:**
  - `packages/extensibility/src/plugin-host.ts`
  - `packages/extensibility/src/marketplace-manager.ts`
  - `packages/extensibility/src/canvas-bridge.ts`
  - `packages/tools/src/builtin/render-canvas.ts` `[NEW]`
  - `packages/tools/src/builtin/index.ts`
  - `packages/core/src/agent-engine.ts`
  - `packages/cli/src/index.ts`
  - `apps/desktop/src/components/CanvasHost.tsx`
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW in E2-S4]`
- **Technical Scope:**
  - Call `pluginHost.loadPlugin(...)` on boot and immediately after `MarketplaceManager.installPlugin()` for enabled plugins (respecting `TrustPolicy`); pass the real `toolCallId` (fixing `crypto.randomUUID()` at `cli/index.ts:882, 896`) into `runPreToolCall`/`runPostToolCall`, and wire `runChatParams` and `runSessionCompacting` into `AgentEngine`.
  - Register `render_canvas` built-in tool emitting `canvas` `TurnItem`s; upgrade `CanvasHost.tsx` to support inline auto-resizing chat embeds inside `TurnBlock` (while retaining strict `default-src 'none'` CSP `srcdoc` sandboxing) and push active OKLCH theme CSS variables via `onhostcontextchanged`.
- **Testable Acceptance Criteria:**
  - Installing a test plugin with a `pre_tool_call` hook invokes the hook on the very next tool call with the exact `toolCallId` (no daemon restart required).
  - Calling `render_canvas` renders a CSP-sandboxed inline widget inside the turn that updates colors live when switching Dark ↔ Light mode.

#### E11-S4: Wire `harness mcp-serve` (`McpServer`), `AutoDream` Idle Consolidation & `EgressProxy` Sandbox Enforcement
- **User Story:** As an advanced operator, I want to expose Braid's tools to other clients via `harness mcp-serve`, automatically consolidate session memories during idle periods via `AutoDream`, and enforce domain-allowlisted `EgressProxy` filtering for sandboxed network calls.
- **Source Gap IDs:** `AUD-P2-04`, `ARCH-P2-03`
- **Priority:** `P2` | **Size:** `M` | **Dependencies:** `E5-S1`, `E11-S1`
- **Exact Files Touched:**
  - `packages/extensibility/src/mcp-server.ts`
  - `packages/core/src/auto-dream.ts`
  - `packages/sandbox/src/egress-proxy.ts`
  - `packages/gateway/src/cron.ts`
  - `packages/cli/src/index.ts`
- **Technical Scope:**
  - Add `harness mcp-serve` CLI subcommand wiring `McpServer` over stdio/SSE to the local `ToolRegistry` (honoring `ApprovalPolicyEngine` fail-closed).
  - Schedule `AutoDreamConsolidator` on idle/post-session intervals via `CronScheduler` (opt-in setting, never mutating active session frozen `MEMORY.md` snapshots).
  - Wire optional `EgressProxy` startup in `createRuntime()` when sandbox network allowlisting is enabled, routing `HTTP_PROXY`/`HTTPS_PROXY` with placeholder secret substitution and RFC1918/metadata SSRF blocking.
- **Testable Acceptance Criteria:**
  - `harness mcp-serve` responds to MCP `initialize` and `tools/list` over stdio.
  - `AutoDream` idle trigger consolidates completed session notes to `MEMORY.md` on disk without mutating any active session's cached frozen memory snapshot.
  - Sandbox process routed through `EgressProxy` blocks `169.254.169.254` and non-allowlisted domains with `403`.

---

### Epic E12 — Cloud Remote Spaces (`envd` + GCE Spot), Multiplayer Persistence, Channels & Production Ops

#### E12-S1: Wire `environment: "cloud"` & `SpaceSandboxSession` (`DockerBackend` / `GceSpotGvisorProvider` + `EnvdServer` WSS) Fail-Closed
- **User Story:** As a user creating a `"Cloud"` thread or Space, I want my session to genuinely execute inside a remote container via `envd` (or fail closed with a clear setup prompt if cloud runtime is not configured), never silently executing on my local host.
- **Source Gap IDs:** `AUD-P2-01`, `ARCH-P0-09`
- **Priority:** `P0` | **Size:** `L` | **Dependencies:** `E1-S1`, `E1-S2`
- **Exact Files Touched:**
  - `packages/sandbox/src/space-sandbox-session.ts` `[NEW]`
  - `packages/sandbox/src/backends/docker.ts`
  - `packages/sandbox/src/backends/gce-spot.ts`
  - `packages/core/src/spaces.ts`
  - `packages/core/src/agent-engine.ts`
  - `packages/gateway/src/server.ts`
  - `apps/desktop/src/components/SpacesView.tsx`
  - `apps/desktop/src/components/Sidebar.tsx`
- **Technical Scope:**
  - Add an explicit `environment === "cloud"` / `spaceId` branch in `POST /api/sessions` (`server.ts:1645-1691`): provision or wake a `SpaceSandboxSession` backed by `DockerBackend` (local dev Space) or `GceSpotGvisorProvider` + `createEnvdWssExecClient`, clone `space.repoUrl` inside the sandbox, and inject `spaceManager.buildSpaceContextBlock()` into the frozen session prefix.
  - **Fail closed:** if no cloud/Docker Space backend is configured or reachable, return HTTP `503` with actionable setup guidance and disable/badge the `"Cloud"` option in `Sidebar` / `SpacesView` — **never** silently fall through to local host execution!
- **Testable Acceptance Criteria:**
  - Creating an `environment: "cloud"` session with no cloud provider configured returns `503` (`CLOUD_SANDBOX_UNAVAILABLE`) instead of running locally.
  - With a local `DockerBackend` + `envd` container running, an `environment: "cloud"` session executes `bash` and file operations inside the container and injects the Space context block.

#### E12-S2: Extend `EnvdServer` (FS RPC, Port-Forwarding, Idle Heartbeat, 30s Spot Preemption Flush) & Persist `RoomActor` Yjs + Desktop Presence
- **User Story:** As a team collaborating in a Cloud Space under a `<$40/mo` GCP budget, I want `envd` to support fast file RPCs, dev-server preview port-forwarding, 15-minute idle auto-sleep, and 30-second Spot preemption flushes, while `RoomActor` persists Yjs state across Cloud Run scale-to-zero and renders live presence in Desktop.
- **Source Gap IDs:** `ARCH-P1-10`
- **Priority:** `P1` | **Size:** `L` | **Dependencies:** `E12-S1`, `E2-S4`
- **Exact Files Touched:**
  - `apps/envd/src/index.ts`
  - `packages/gateway/src/room-actor.ts`
  - `packages/gateway/src/server.ts`
  - `packages/storage/src/sqlite-store.ts`
  - `packages/storage/src/storage-adapter.ts`
  - `apps/desktop/src/lib/daemon-client.ts`
  - `apps/desktop/src/components/SpacesView.tsx`
  - `apps/desktop/src/components/BrowserPreviewPane.tsx`
- **Technical Scope:**
  - Extend `apps/envd/src/index.ts` (which currently only exposes `GET /health`, `POST /shutdown`, and WS upgrade) with authenticated structured `fs.read` / `fs.write` / `fs.stat` / `snapshot.sync` RPCs (enforcing `normalizeRelPath` / `resolveSafeCwd`), HTTP/TCP port-forwarding proxy for `BrowserPreviewPane`, last-activity idle timer (`15m` default / `5m` under Tier-1 budget alert), and a `SIGTERM` 30-second GCE Spot preemption hook flushing dirty diffs to GCS.
  - Persist `RoomActor` `Y.Doc` binary snapshots (`getYjsStateSnapshot()`), `fileRevisions`, and pending room approvals via `StorageAdapter` (SQLite locally / CloudStorageAdapter in GCP) and hydrate on room wake so Cloud Run `min_instances = 0` never loses state.
  - Wire `room.join`, `room.yjs_update`, and `room.awareness` in `DaemonClient` and display live participant presence avatars, lease badges, and shared approvals in Desktop `SpacesView`.
- **Testable Acceptance Criteria:**
  - `EnvdServer` unit tests verify `fs.read`/`fs.write` reject `../` traversal, idle timer emits shutdown callback after configured window, and `SIGTERM` invokes the preemption flush callback before exit.
  - Destroying and recreating a `RoomActor` instance against `SqliteStore` restores the exact `Y.Doc` document state and pending approval queue.
  - Two Desktop clients joining the same Space room observe each other's presence roster live over WS.

#### E12-S3: Productionize Cloud Run `cloud-entry.ts`, Concrete GCP/Budget-Guard Clients, Messaging Webhooks & `apps/web` Copy Fix
- **User Story:** As a Braid maintainer deploying to GCP (`<$40/mo`) and messaging channels (Telegram, Slack, Discord, WhatsApp), I want `cloud-entry.ts`, `budget-guard`, and `/webhooks/:source` fully wired to real runtime/GCP/channel adapters, and `apps/web` marketing copy accurate.
- **Source Gap IDs:** `AUD-P2-01`, `AUD-P2-03`, `AUD-P2-04`, `ARCH-P2-03`
- **Priority:** `P2` | **Size:** `L` | **Dependencies:** `E12-S1`, `E12-S2`, `E2-S1`
- **Exact Files Touched:**
  - `packages/gateway/src/cloud-entry.ts`
  - `packages/gateway/src/server.ts`
  - `packages/storage/src/gcp-clients.ts` `[NEW]`
  - `packages/storage/src/cloud-adapter.ts`
  - `packages/sandbox/src/backends/gcp-compute-client.ts` `[NEW]`
  - `packages/sandbox/src/backends/gce-spot.ts`
  - `packages/sandbox/src/backends/cloud-run-job.ts`
  - `packages/channels/src/messaging/telegram.ts`
  - `packages/channels/src/messaging/slack.ts`
  - `packages/channels/src/messaging/discord.ts`
  - `packages/channels/src/messaging/whatsapp.ts`
  - `deploy/budget-guard/server.ts` `[NEW]`
  - `deploy/budget-guard/index.ts`
  - `apps/web/src/components/DownloadHero.tsx`
- **Technical Scope:**
  - Wire `agentEngine`, `authMiddleware`, and concrete REST-based Firestore/GCS `CloudStorageAdapter` (`gcp-clients.ts`) into `createCloudGatewayFromEnv()` (`cloud-entry.ts:104-167`) and wire concrete GCE Spot / Cloud Run Jobs REST clients (`gcp-compute-client.ts`).
  - Add `deploy/budget-guard/server.ts` Cloud Run HTTP/Pub/Sub push entrypoint binding `$25`/`$35`/`$40` `evaluateAndEnforceBudget` actions to GCP Compute & Cloud Run Admin REST APIs (preserving `bun test deploy/budget-guard`).
  - Route `POST /webhooks/:source` (`server.ts:1905-1969`) through the registered `TelegramAdapter` / `SlackAdapter` / `DiscordAdapter` / `WhatsAppAdapter` `handleUpdate()` with cryptographic webhook signature verification, chunked outbound replies, and optional Telegram long-polling in local daemon mode.
  - Fix `apps/web/src/components/DownloadHero.tsx:104` copy drift from *"Tauri v2 Desktop shell"* to *"Electron 35 Desktop workbench"*.
- **Testable Acceptance Criteria:**
  - `createCloudGatewayFromEnv()` fails fast on missing auth/storage env vars and routes authenticated turns through `AgentEngine` + `CloudStorageAdapter`.
  - `deploy/budget-guard/server.ts` handles a mock Pub/Sub push payload for `$35` spend and invokes the GCE Spot stop + Cloud Run scale-clamp REST calls (`bun test deploy/budget-guard` passes).
  - Signed Slack/Telegram webhook POSTs to `/webhooks/:source` execute via `adapter.handleUpdate()` and post chunked replies back; unsigned webhooks return `401`.
  - `bun run --cwd apps/web typecheck && bun run --cwd apps/web build` passes with zero `"Tauri v2"` references in `DownloadHero.tsx`.

---

## Complete Gap-to-Story Traceability Matrix (`100%` P0, P1 & P2 Coverage)

| Source Doc | Gap ID | Sev | Mapped Story ID(s) |
| :--- | :--- | :-: | :--- |
| **`01`** | `AUD-P0-01` | P0 | `E1-S1` |
| **`01`** | `AUD-P0-02` | P0 | `E1-S3` |
| **`01`** | `AUD-P0-03` | P0 | `E1-S2` |
| **`01`** | `AUD-P0-04` | P0 | `E1-S2` |
| **`01`** | `AUD-P0-05` | P0 | `E1-S1` |
| **`01`** | `AUD-P0-06` | P0 | `E1-S4` |
| **`01`** | `AUD-P0-07` | P0 | `E1-S5`, `E9-S1` |
| **`01`** | `AUD-P0-08` | P0 | `E7-S1`, `E7-S2` |
| **`01`** | `AUD-P0-09` | P0 | `E1-S4` |
| **`01`** | `AUD-P1-01` | P1 | `E2-S1`, `E2-S2`, `E2-S3`, `E2-S4` |
| **`01`** | `AUD-P1-02` | P1 | `E3-S1`, `E3-S2`, `E3-S3`, `E3-S4` |
| **`01`** | `AUD-P1-03` | P1 | `E10-S2`, `E11-S1`, `E11-S2`, `E11-S3` |
| **`01`** | `AUD-P1-04` | P1 | `E8-S1` |
| **`01`** | `AUD-P1-05` | P1 | `E4-S1`, `E4-S2`, `E4-S3`, `E4-S4`, `E5-S2`, `E9-S2` |
| **`01`** | `AUD-P1-06` | P1 | `E1-S5`, `E5-S1` |
| **`01`** | `AUD-P2-01` | P2 | `E12-S1`, `E12-S3` |
| **`01`** | `AUD-P2-02` | P2 | `E10-S3` |
| **`01`** | `AUD-P2-03` | P2 | `E12-S3` |
| **`01`** | `AUD-P2-04` | P2 | `E8-S3`, `E11-S4`, `E12-S3` |
| **`02`** | `02-G1`, `02-G2`, `02-G3`, `02-G5`, `02-G15`, `02-G16` | P0 | `E2-S1`, `E2-S2`, `E2-S3`, `E2-S4` |
| **`02`** | `02-G4`, `02-G6`, `02-G8`, `02-G9`, `02-G11`, `02-G12`, `02-G13` | P1 | `E2-S2`, `E2-S4`, `E4-S3` |
| **`02`** | `02-G7`, `02-G10`, `02-G14`, `02-G17`, `02-G18`, `02-G19` | P2 | `E2-S5` |
| **`03`** | `03-G1`, `03-G2`, `03-G3`, `03-G11` | P0 | `E1-S2`, `E3-S1`, `E3-S2`, `E3-S4` |
| **`03`** | `03-G4`, `03-G5`, `03-G6`, `03-G7`, `03-G8`, `03-G9`, `03-G10`, `03-G12`, `03-G13`, `03-G15`, `03-G21` | P1 | `E1-S3`, `E3-S1`, `E3-S2`, `E3-S3`, `E3-S4` |
| **`03`** | `03-G14`, `03-G16`, `03-G17`, `03-G18`, `03-G19`, `03-G20` | P2 | `E3-S3`, `E3-S4`, `E3-S5` |
| **`04`** | `04-§2`, `04-§4.2` (WCAG AA contrast failures) | P0 | `E4-S1` |
| **`04`** | `04-§0`, `04-§3.1`..`04-§3.11`, `04-§4`..`04-§10` | P1 | `E4-S1`, `E4-S2`, `E4-S3`, `E4-S4` |
| **`05`** | `ARCH-P0-01`..`ARCH-P0-10` | P0 | `E1-S1`, `E1-S2`, `E1-S3`, `E1-S5`, `E2-S1`, `E2-S3`, `E6-S1`, `E6-S2`, `E7-S1`, `E7-S2`, `E8-S1`, `E9-S1`, `E10-S1`, `E11-S1`, `E11-S2`, `E12-S1` |
| **`05`** | `ARCH-P1-01`..`ARCH-P1-12` | P1 | `E1-S3`, `E1-S4`, `E2-S4`, `E5-S1`, `E5-S2`, `E6-S1`, `E6-S2`, `E7-S2`, `E8-S2`, `E8-S3`, `E9-S1`, `E9-S2`, `E10-S1`, `E10-S2`, `E11-S3`, `E12-S2` |
| **`05`** | `ARCH-P2-01`..`ARCH-P2-04` | P2 | `E5-S3`, `E10-S2`, `E11-S4`, `E12-S3` |

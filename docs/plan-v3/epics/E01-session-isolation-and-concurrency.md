# Epic E01 — Session Isolation, Concurrency & Crash-Resilient Transcripts

> **Phase:** Phase 0 — Correctness, Security & Mirage Elimination  
> **Priorities Covered:** `P0`, `P1`  
> **Story Count:** 5 (`V3-E01-S01` .. `V3-E01-S05`)  
> **Estimated Effort:** 2× `M`, 3× `S`  
> **Prerequisites:** None (Phase 0 foundational epic)  
> **Exit Gate:** Concurrent multi-session turns never bleed `modelId`/`planMode`/`approvalMode`/`workspaceDir`; Worktree threads mutate only their worktree path; Electron windows isolate `WorkspaceWatcher` state; `ENOENT` in a parallel `read` batch never aborts sibling reads; `tool.call_started` always precedes `tool.call_completed`; `JsonlTree` survives truncated-tail recovery without data loss.

---

## 1. Objective & Out-of-Scope

### Objective
Eliminate every shared-singleton concurrency race, cross-session UI/state leak, destructive sibling-tool cancellation bug, inverted tool event order, and crash-bricking JSONL parser defect across `@harness/core`, `@harness/tools`, `@harness/storage`, `@harness/sandbox`, `@harness/gateway`, and `apps/desktop`.

### Out-of-Scope
- Typed Turn Items v2 envelope and interleaved renderer (`E04`, `E05`).
- File containment / Seatbelt / scoped approval UX (`E02`).
- Replacing whole-repo `ShadowGit` snapshots with content-addressed `FileHistory` (`E13`).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `AUD-P0-05` (part), `ARCH-P0-01` | `P0` | Singleton `AgentEngine` (`currentModel`, `effortLevel`, `planMode`, `approvalMode`, `activeSessionId`) & `ApprovalPolicyEngine` scalars clobber concurrent `LaneScheduler` sessions (`maxGlobalConcurrent = 4`). | `packages/core/src/agent-engine.ts:1313-1342, 1390-1468`; `packages/sandbox/src/permission-engine.ts:382-383, 450`; `packages/core/src/lane-scheduler.ts:122` | `V3-E01-S01` |
| `AUD-P0-01` | `P0` | Worktree turns mutate the main repository: Desktop passes main repo `workspaceDir`, and `GatewayServer.dispatchTurn` ignores `session.workspaceDir` stored in SQLite. | `apps/desktop/src/App.tsx:1310-1342, 1545-1551`; `packages/gateway/src/server.ts:1123-1124, 1640-1682` | `V3-E01-S02` |
| `AUD-P0-05` (part) | `P0` | `GatewayServer.workspaceDir`, `ShadowGit.workspaceDir`, and global `FileTime` map bleed across sessions; `FileTime` is never invalidated on `/api/fs/write`, `/api/diff/apply-resolution`, or rewind. | `packages/gateway/src/server.ts:480, 3175`; `packages/storage/src/shadow-git.ts:82, 117`; `packages/tools/src/file-time.ts:82-282` | `V3-E01-S02` |
| `AUD-P0-05` (part) | `P0` | Electron multi-window (`Cmd+Shift+N`) shares a single global `WorkspaceWatcher` and `DaemonSupervisor`; background SSE events (`plan_mode.changed`, `diff.proposed`, `canvas.render`, `mode.changed`, `model.changed`, `checkpoint.created`) mutate active Desktop state without checking `ev.sessionId === activeSessionRef.current`. | `apps/desktop/electron/main.ts:41-44, 495-524`; `apps/desktop/src/App.tsx:539-547, 820-923` | `V3-E01-S03` |
| `AUD-P0-06` | `P0` | Non-fatal tool errors (`ENOENT`, invalid regex `SyntaxError`, `HashlineMismatchError`, `StaleFileError`) trigger `siblingAbortController.abort()` across all parallel siblings; `permission.requested` & `tool.call_completed` fire before `tool.call_started`. | `packages/tools/src/streaming-executor.ts:500-667, 916-955`; `packages/tools/src/builtin/grep.ts:64` | `V3-E01-S04` |
| `AUD-P0-09`, `ARCH-P1-02` | `P0`/`P1` | `JsonlTree.reload()` crashes with uncaught `JSON.parse` on a single truncated tail line; sync `readFileSync`/`appendFileSync` block the event loop; crashed turns remain permanently `in_progress`. | `packages/storage/src/jsonl-tree.ts:45-196` | `V3-E01-S05` |

---

## 3. Technical Architecture & Contracts

### 3.1 `SessionRuntimeRegistry` (`packages/core/src/session-runtime-registry.ts` `[NEW]`)

```ts
export interface SessionRuntimeState {
  readonly sessionId: string;
  workspaceDir: string;
  environment: "local" | "worktree" | "cloud";
  modelId: string;
  effortLevel: "low" | "medium" | "high";
  planMode: boolean;
  approvalMode: "manual" | "agent_auto" | "classifier_auto" | "full_auto";
  contextBudgetTokens: number;
  consecutiveClassifierDenials: number;
  totalClassifierDenials: number;
  updatedAt: number;
}
```

- Stored in-memory per active session in `SessionRuntimeRegistry` and hydrated/persisted atomically in `SqliteStore` (`sessions.metadata` JSON column).
- `AgentEngine.runTurn()` receives or resolves `SessionRuntimeState` for `sessionId` once per turn/step—**never** reading shared `this.currentModel`, `this.planMode`, `this.effortLevel`, or `this.approvalMode` for live turn decisions. Existing setter methods on `AgentEngine` take an optional `sessionId` parameter (defaulting to a backwards-compatible fallback only when single-session CLI mode omits `sessionId`).
- `ApprovalPolicyEngine.evaluate()` accepts `approvalMode` and per-session denial counters as explicit context parameters rather than reading `this.mode` (`permission-engine.ts:382-383`).

### 3.2 Workspace Resolution Authority
1. On `POST /api/sessions/:id/turns`, `GatewayServer.dispatchTurn` resolves workspace in strict precedence:
   1. If `session.environment === "worktree"`, look up authoritative `session.workspaceDir` (SQLite `sessions` / `session_worktrees`). If `request.workspaceDir` differs from `session.workspaceDir`, **reject with `409 Conflict` (`WORKTREE_WORKSPACE_MISMATCH`)** rather than mutating the main repo.
   2. If `session.environment === "local"`, use `session.workspaceDir ?? this.workspaceDir`.
2. `ShadowGit` accepts `(sessionId, workspaceDir)` on every method (`captureSnapshot`, `diffBetween`, `checkoutSnapshot`) instead of holding a shared mutable `this.workspaceDir`.
3. `FileTime` namespaces recorded timestamps as `${sessionId}::${realpath}` and exposes `invalidatePaths(sessionId, paths[])` and `invalidateSession(sessionId)`.

---

## 4. Atomic Stories

### `V3-E01-S01`: Implement `SessionRuntimeRegistry` & Remove Mutable Global Engine/Policy Scalars
- **User Story:** As a user running multiple concurrent conversations, I want each session's model, reasoning effort, plan mode, and approval mode to be isolated per session so changing settings in one thread never mutates another thread mid-turn.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `AUD-P0-05`, `ARCH-P0-01`
- **Dependencies:** None
- **Exact Files Touched:**
  - `packages/core/src/session-runtime-registry.ts` `[NEW]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/core/src/index.ts` `[EXISTING]`
  - `packages/sandbox/src/permission-engine.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `packages/core/src/session-runtime-registry.ts` exporting `SessionRuntimeRegistry` (`getOrCreate`, `patch`, `hydrateFromMetadata`, `serializeMetadata`, `delete`).
  2. Refactor `AgentEngine` (`packages/core/src/agent-engine.ts:1313-1342, 1390-1468`) so `runTurn()` binds a snapshot/accessor to `SessionRuntimeRegistry.get(sessionId)` instead of shared `this.currentModel`, `this.effortLevel`, `this.planMode`, and `this.activeSessionId`.
  3. Update `ApprovalPolicyEngine` (`packages/sandbox/src/permission-engine.ts:382-383, 450`) to take `mode` and per-session `denialBreaker` counters per `evaluate()` call, eliminating global mutable mode state during parallel executions.
  4. Wire `SessionRuntimeRegistry` in `packages/cli/src/index.ts:837, 959-981` and route `/api/sessions/:id/mode`, `/api/sessions/:id/model`, `/api/sessions/:id/plan-mode`, `/api/sessions/:id/effort` (plus legacy global aliases scoped to active sessionId) through the registry and SQLite `sessions.metadata`.
- **Pitfalls & Invariants:** Preserve backward compatibility for single-session `harness ask` CLI calls where `setModel()` is called before `runTurn()`. Keep frozen `MEMORY.md`/`USER.md`/`AGENTS.md` snapshots keyed by `sessionId` for KV-cache stability (`AGENTS.md`).
- **Testable Acceptance Criteria:**
  - Integration test spawning two concurrent `LaneScheduler` turns proves toggling `planMode`, `approvalMode`, or `modelId` on Session B has zero effect on Session A's concurrent step.
  - Restarting `GatewayServer` hydrates `modelId`, `planMode`, and `approvalMode` from SQLite `sessions.metadata`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core packages/sandbox packages/gateway`
  - `bun run typecheck`

### `V3-E01-S02`: Enforce Worktree `workspaceDir` Authority & Per-Session `ShadowGit` / `FileTime` Isolation
- **User Story:** As a user running a worktree thread, I want every edit and shell command in that thread to execute inside the isolated worktree directory—never my main repository—and keep file staleness tracking accurate across saves and rewinds.
- **Severity & Size:** `P0` | `S`
- **Source Gap IDs:** `AUD-P0-01`, `AUD-P0-05`
- **Dependencies:** `V3-E01-S01`
- **Exact Files Touched:**
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/storage/src/shadow-git.ts` `[EXISTING]`
  - `packages/tools/src/file-time.ts` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Fix `apps/desktop/src/App.tsx:1545-1551` (`handleSendPrompt`): resolve the selected session's `session.workspaceDir` when `session.environment === "worktree"` (or omit `workspaceDir` override for worktree sessions so the daemon's authoritative record wins).
  2. Fix `GatewayServer.dispatchTurn` (`packages/gateway/src/server.ts:1123-1124`): resolve `session = store.getSession(sessionId)` first; reject mismatching client `workspaceDir` on worktree sessions with `409 WORKTREE_WORKSPACE_MISMATCH`.
  3. Refactor `ShadowGit` (`packages/storage/src/shadow-git.ts:82, 117`) to take explicit `workspaceDir` per operation instead of mutating `this.workspaceDir`.
  4. Namespace `FileTime` (`packages/tools/src/file-time.ts:82-282`) by `sessionId` and invalidate cached mtimes inside `POST /api/fs/write`, `POST /api/diff/apply-resolution`, and checkpoint rewind handlers in `server.ts`.
- **Pitfalls & Invariants:** Never silently fall back to `this.workspaceDir` when a worktree path is missing on disk; return a structured error so the user never edits the wrong tree (`AGENTS.md` fail-closed spirit).
- **Testable Acceptance Criteria:**
  - Creating a worktree thread via `POST /api/sessions` and running a file-editing turn mutates only the worktree path; `git status --short` in the main repo remains clean.
  - Sending `POST /api/sessions/:id/turns` with a conflicting `workspaceDir` for a worktree session returns `409`.
  - Writing a file via `POST /api/fs/write` invalidates `FileTime` for that session so the next agent edit sees the updated state without false stale errors or missed reads.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/gateway packages/storage packages/tools`
  - `bun run --cwd apps/desktop typecheck`

### `V3-E01-S03`: Per-Window Electron `WorkspaceWatcher` & Strict SSE `sessionId` Guards in Desktop
- **User Story:** As a user with multiple Desktop windows (`Cmd+Shift+N`) or multiple running threads, I want each window to track its own workspace folder and background thread events to never hijack my active thread's diffs, canvases, or modes.
- **Severity & Size:** `P0` | `S`
- **Source Gap IDs:** `AUD-P0-05`
- **Dependencies:** `V3-E01-S01`
- **Exact Files Touched:**
  - `apps/desktop/electron/main.ts` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Refactor `apps/desktop/electron/main.ts:41-44, 495-524` from module-global `workspaceWatcher` / `activeWorkspacePath` to a `Map<number, { workspaceDir: string; watcher: WorkspaceWatcher }>` keyed by `BrowserWindow.id`, cleaning up on `closed` and sending `workspace:changed` only to the matching `webContents`.
  2. Guard all remaining unguarded SSE event cases in `apps/desktop/src/App.tsx:539-547, 820-923` (`plan_mode.changed` `L540`, `diff.proposed` `L820`, `canvas.render` `L862`, `mode.changed` `L897`, `model.changed` `L901`, `checkpoint.created` `L908`) with explicit `if (ev.sessionId && ev.sessionId !== activeSessionRef.current) break;` checks (or store them per sessionId ahead of `E05`).
  3. Ensure switching Electron Window B's folder does not send `POST /api/workspace` overriding Window A's active sessions.
- **Pitfalls & Invariants:** When multiple windows share one loopback daemon, `BrowserWindow` only manages its own UI workspace selection and passes `workspaceDir` explicitly per session creation, never calling a global workspace mutation that affects sibling windows.
- **Testable Acceptance Criteria:**
  - Unit test on `handleHarnessEvent` confirms background `diff.proposed`, `canvas.render`, and `checkpoint.created` events for Session B do not alter Session A's rendered diffs, canvas, or checkpoints.
  - Opening two Electron windows on two directories keeps file-watcher notifications strictly isolated to the owning window.
- **Verification Commands:**
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E01-S04`: Isolate Non-Fatal Tool Errors & Enforce `tool.call_started` Event Ordering
- **User Story:** As a user watching parallel tool calls run, I want an `ENOENT` or invalid regex in one read tool to report cleanly back to the model without aborting healthy parallel reads, and I want every completed or failed tool card to have a matching start event.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `AUD-P0-06`
- **Dependencies:** None
- **Exact Files Touched:**
  - `packages/tools/src/streaming-executor.ts` `[EXISTING]`
  - `packages/tools/src/tool.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Define explicit fatal vs recoverable tool error classification in `packages/tools/src/streaming-executor.ts:649-667`: routine execution errors (`ENOENT`, `EACCES`, `SyntaxError`, `HashlineMismatchError`, `StaleFileError`, Zod input errors, permission rejections) fail **only that `entry`** (`isError: true`) without firing `this.siblingAbortController.abort(...)`. Reserve sibling abort strictly for parent turn `AbortSignal` cancellation or explicit fatal abort markers.
  2. Reorder `StreamingToolExecutor.startExecution` (`packages/tools/src/streaming-executor.ts:500-590, 916-955`): emit `tool.call_started` immediately when an entry is admitted (before validation, `authorizeEntry()`, `pre_tool_call` hooks, and execution) so `failEntry()` / `emitCompleted()` can never emit `tool.call_completed` for an unstarted `toolCallId`.
  3. Add an `emittedStarted: boolean` guard per entry asserting the invariant in tests.
- **Pitfalls & Invariants:** Do not weaken fail-closed permission denial (`authorizeEntry`); a denied tool still rejects execution immediately while returning a clean `{ isError: true, denied: true }` result after `tool.call_started` → `tool.call_completed`.
- **Testable Acceptance Criteria:**
  - Unit test running 4 parallel `read` calls where 1 hits `ENOENT` proves the remaining 3 reads resolve with their file contents and `SiblingAbortError` is NOT thrown.
  - Event-order assertion test across Zod invalid args, `pre_tool_call` hook block, permission deny, and runtime throw proves `tool.call_started` strictly precedes `permission.requested` and `tool.call_completed` in 100% of cases.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/tools`

### `V3-E01-S05`: Crash-Resilient Async `JsonlTree` with Truncated-Tail Recovery & Turn Reconciliation
- **User Story:** As a user whose machine sleeps or crashes mid-turn, I want my conversation transcript to always reload cleanly without `JSON.parse` crashes and automatically settle any interrupted turn.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `AUD-P0-09`, `ARCH-P1-02`
- **Dependencies:** None
- **Exact Files Touched:**
  - `packages/storage/src/jsonl-tree.ts` `[EXISTING]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Harden `JsonlTree.reload()` (`packages/storage/src/jsonl-tree.ts:54-75`): wrap line parsing in `try/catch`; if the **last non-empty line** fails `JSON.parse` (crash-truncated write), log a structured warning, record `recoveredTruncatedTailBytes`, truncate/backup the malformed tail line cleanly (or strip trailing partial bytes atomically), and load all preceding valid entries. If a middle line is corrupt, quarantine the corrupt line index metadata instead of bricking the whole file.
  2. Replace blocking `readFileSync` / `appendFileSync` (`jsonl-tree.ts:54-65, 118-123`) with an async serialized write queue (`fs/promises` + queued promise chain per file path + optional `initAsync()`) while preserving an explicit sync shim only where synchronous constructors require it until callers migrate.
  3. Add `reconcileInterruptedTurns()` invoked on session load: any turn marker still `in_progress` without a terminal entry emits/appends a terminal `{ status: "interrupted", reason: "daemon_crash_recovery" }` entry so loaded threads never appear stuck running.
- **Pitfalls & Invariants:** Preserve byte-stability of frozen system/memory entries (`AGENTS.md`); truncated-tail repair must never rewrite valid historical prefix lines unless truncating only the partial trailing bytes past the last `\n`.
- **Testable Acceptance Criteria:**
  - Appending `{"id":"broken","type":"message",` (partial JSON) to the end of a `.jsonl` transcript and calling `JsonlTree.reload()` recovers 100% of prior valid entries with 0 thrown exceptions.
  - Concurrent `appendAsync` calls serialize in strict arrival order with valid newline framing under stress test (100 parallel appends).
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/storage packages/core`

---

## 5. Epic Exit Gate Checklist
- [ ] `SessionRuntimeRegistry` isolates `modelId`, `effortLevel`, `planMode`, `approvalMode`, and denial counters per `sessionId`.
- [ ] Worktree threads edit strictly inside `session.workspaceDir`; mismatch returns `409`.
- [ ] Multi-window Electron isolates `WorkspaceWatcher`; Desktop SSE handlers ignore non-active `sessionId` mutations.
- [ ] Parallel read errors (`ENOENT`, regex `SyntaxError`) never throw `SiblingAbortError`; `tool.call_started` always precedes completion/permission.
- [ ] `JsonlTree` recovers crash-truncated tails without losing prior messages.
- [ ] `NO_PROXY=localhost,127.0.0.1 bun test` & `bun run typecheck` pass.

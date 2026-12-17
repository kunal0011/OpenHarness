# Epic E06 — Agent `ProcessManager`, `OutputStore` & Unified `TaskRegistry`

> **Phase:** Phase 2 — Terminal Execution, Background Tasks & Persistent PTYs  
> **Priorities Covered:** `P0`, `P1`, `P2`  
> **Story Count:** 5 (`V3-E06-S01` .. `V3-E06-S05`)  
> **Estimated Effort:** 4× `M`, 1× `S`  
> **Prerequisites:** `E02` (`SeatbeltBackend` + `sandbox: "escalate"`), `E04` (`item.delta field="output"`, `TurnItem` lifecycle)  
> **Exit Gate:** `ProcessManager` spawns detached process groups (`kill(-pgid)` leaves 0 surviving grandchildren), persists `cwd` & sanitized login-env, spills unbounded logs to disk (`head 4 KB + tail 16 KB` inline), adaptively backgrounds commands exceeding `yieldMs` or timeout (`task_output`/`task_input`/`task_stop`/`task_list`), tracks all tasks in SQLite `TaskRegistry` with 45s prompt-stall detection & `<task-notification>` wake-on-complete, marks daemon-restart orphans `lost`, and classifies benign exit codes (`grep`/`diff` = `1`).

---

## 1. Objective & Out-of-Scope

### Objective
Upgrade Braid's one-shot `bash` runner into a production-grade process execution and background task orchestration subsystem matching Claude Code (`BashTool` / `LocalShellTask` / `diskOutput`), Codex (`unified_exec`), and Antigravity (`run_command` + wake-on-complete).

### Out-of-Scope
- Interactive user PTY lifecycle & Desktop `CommandCard` / Terminal dock (`E07`).
- Subagent worktree orchestration specifics (`E13`, though `E06-S04` creates the unified `TaskRegistry` `SubagentOrchestrator` plugs into).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `03-G2`, `03-G5` | `P0`/`P1` | `proc.kill("SIGKILL")` kills only top-level `bash`/`sandbox-exec`, orphaning servers & grandchildren; `cwd` (`cd`) & login-shell env (`nvm`/`pyenv`/`PATH`) lost between calls; stdin not forced to `/dev/null` on non-TTY calls (`03-G8` part). | `packages/tools/src/builtin/bash.ts:127-134`; `packages/sandbox/src/backends/types.ts:128-133`; `packages/tools/src/code-runner.ts:1-250` | `V3-E06-S01` |
| `03-G4`, `03-G6`, `03-G15` (stream part) | `P1` | 256 KB unsandboxed / 1 MiB sandboxed **head-only** cap drops tail errors; `bash.ts` buffers until `proc.exited` with zero live output streaming (`ToolContext.emit`). | `packages/tools/src/builtin/bash.ts:137-147`; `packages/tools/src/stream-utils.ts:5-45`; `packages/sandbox/src/backends/types.ts:71-102` | `V3-E06-S02` |
| `03-G1`, `03-G7`, `03-G21`, `AUD-P1-02` | `P0`/`P1` | No `run_in_background` or adaptive `yieldMs` (`npm run dev &` hangs to timeout then errors/kills); 30s default timeout kills valid builds; no interactive PTY / `task_input` / `task_output` / `task_stop` / `task_list`. | `packages/tools/src/builtin/bash.ts:6, 47, 100-155` | `V3-E06-S03` |
| `03-G8`, `03-G9`, `03-G10`, `03-G13` (desktop notifications part) | `P1` | No unified `TaskRegistry` (`bash` + `subagent` + `cron` + `dream`); no `<task-notification>` completion injection or idle wake; no 45s interactive-prompt stall detector (`git rebase -i`, pagers). | `packages/core/src/lane-scheduler.ts`; `packages/gateway/src/cron.ts`; `apps/desktop/electron/main.ts` | `V3-E06-S04` |
| `03-G18`, `03-G20` | `P2` | Daemon restart loses task history instead of marking `running` orphans `lost` and cleaning stale PIDs; non-zero benign exit codes (`grep` 1, `diff` 1, `test` 1) treated as hard command failures. | `packages/tools/src/builtin/bash.ts:147-160` | `V3-E06-S05` |

---

## 3. Technical Architecture & Contracts

### 3.1 `ProcessManager`, `OutputStore` & Unified `TaskRegistry`
- **`TaskRecord` (`packages/core/src/task-registry.ts` `[NEW]`):**
  ```ts
  export type TaskKind = "bash" | "subagent" | "cron" | "dream";
  export type TaskStatus = "running" | "completed" | "failed" | "killed" | "lost";

  export interface TaskRecord {
    id: string;
    kind: TaskKind;
    sessionId: string;
    title: string;
    command?: string;
    cwd?: string;
    status: TaskStatus;
    pid?: number;
    pgid?: number;
    tty: boolean;
    outputPath: string;
    bytesWritten: number;
    exitCode?: number | null;
    stalledReason?: string;
    startedAt: number;
    endedAt?: number;
  }
  ```
- **SQLite `tasks` Table (`packages/storage/src/sqlite-store.ts`):** Persists every `TaskRecord`, enabling `/api/tasks`, `GET /api/tasks/:id/output`, `POST /api/tasks/:id/stop`, restart orphan cleanup, and cross-session wake.
- **Adaptive `bash` Schema:** `bash({ command, description?, cwd?, timeoutMs?, yieldMs = 10000, background?: false, tty?: false, sandbox?: "default" | "escalate" })` — if finished `<= yieldMs`, returns `{ exitCode, ok, output, cwd, semanticMeaning? }`; if still running at `yieldMs` or `timeoutMs` or `background === true`, transitions seamlessly to background task `{ backgrounded: true, taskId, outputPath, tail }`.

---

## 4. Atomic Stories

### `V3-E06-S01`: `ProcessManager` Process-Group Tree-Kill, `/dev/null` Stdin, `cwd` Persistence & Sanitized Login Env
- **User Story:** As a user running build and server commands via the agent, I want stopping or timing out a command to cleanly terminate every child/grandchild process, remember my working directory (`cd`), and resolve user tools (`bun`, `nvm`, `pyenv`) without leaking secrets.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `03-G2`, `03-G5`, `03-G8` (stdin part)
- **Dependencies:** `V3-E02-S02`, `V3-E02-S03`
- **Exact Files Touched:**
  - `packages/tools/src/process/process-manager.ts` `[NEW]`
  - `packages/tools/src/builtin/bash.ts` `[EXISTING]`
  - `packages/sandbox/src/backends/types.ts` `[EXISTING]`
  - `packages/tools/src/code-runner.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `packages/tools/src/process/process-manager.ts`: spawn child shells in detached process groups (`setsid` / Unix `detached: true`), and implement `killTree(pid, pgid)` (`process.kill(-pgid, "SIGTERM")` -> 2s grace -> `process.kill(-pgid, "SIGKILL")`). Ensure `defaultSandboxSpawn` (`backends/types.ts:128-133`) and `code-runner.ts` also use process-group termination.
  2. Default `stdin: "ignore"` (`/dev/null`) on all non-TTY spawns so unexpected prompts fail fast rather than hanging.
  3. Capture session `cwd` after non-background completion via appended `pwd -P` trailer written to a temp state file (never polluting stdout), persisting per-session `cwd` in `SessionRuntimeRegistry` (validating inside `PathGuard` before reuse).
  4. Capture a one-time sanitized login-shell `$PATH`/toolchain env snapshot (`$SHELL -lc 'env -0'`, strictly stripping all `*_KEY`, `*_TOKEN`, `*_SECRET`, `AWS_*`, `HARNESS_*` vars) for `ProcessManager` spawns while keeping `HARNESS_TOOL_SUBPROCESS=1`.
- **Pitfalls & Invariants:** On Linux/macOS, `process.kill(-pgid, ...)` throws `ESRCH` once exited—treat `ESRCH` as cleanly terminated. Always verify restored `cwd` via `PathGuard` (`V3-E02-S01`).
- **Testable Acceptance Criteria:**
  - Unit test spawning `sh -c 'sleep 100 & sleep 100'` and calling `killTree()` confirms 0 surviving descendant PIDs.
  - Sequential calls `bash("cd packages/core")` -> `bash("pwd")` print `.../packages/core`.
  - Login-env snapshot preserves `~/.bun/bin` while omitting `ANTHROPIC_API_KEY`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/tools packages/sandbox`

### `V3-E06-S02`: Disk-Backed `OutputStore` (Head+Tail Truncation) & Live Throttled `item.delta (field="output")` Streaming
- **User Story:** As a user or agent inspecting long command logs, I want live output to tail inside the chat card while executing, errors at the tail of massive logs to never be dropped, and full logs saved on disk for pagination.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `03-G4`, `03-G6`, `03-G15` (stream part)
- **Dependencies:** `V3-E06-S01`, `V3-E04-S04`
- **Exact Files Touched:**
  - `packages/tools/src/process/output-store.ts` `[NEW]`
  - `packages/tools/src/stream-utils.ts` `[EXISTING]`
  - `packages/tools/src/builtin/bash.ts` `[EXISTING]`
  - `packages/tools/src/builtin/read-tool-result.ts` `[EXISTING]`
  - `packages/sandbox/src/backends/types.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `packages/tools/src/process/output-store.ts`: stream stdout/stderr chunks incrementally to `.harness/tasks/<sessionId>/<taskId>.log` (bounded by configurable max spill cap e.g. 500 MB) while keeping a 64 KB UTF-8-safe in-memory ring buffer.
  2. Replace 256 KB / 1 MiB **head-only** truncation in `stream-utils.ts:5-45` and `backends/types.ts:71-102` with **head (4 KB) + tail (16 KB)** inline formatting (`[... N bytes elided, full output at <path>; use read_tool_result or task_output ...]`).
  3. Wire `ProcessManager` chunk callbacks in `bash.ts` -> `ToolContext.emit({ type: "output", chunk, stream })` throttled at `100ms` / `8 KB` (emitting `item.delta field="output"` via `E04-S04`).
- **Pitfalls & Invariants:** Strip or safely preserve ANSI sequences without corrupting UTF-8 multi-byte boundaries at the 64 KB ring or 4 KB/16 KB slice cuts.
- **Testable Acceptance Criteria:**
  - Outputting 2 MB of stdout followed by `"FATAL_TAIL_ERROR"` preserves `"FATAL_TAIL_ERROR"` in the inline tool response AND stores the complete 2 MB in `.harness/tasks/<session>/<taskId>.log`.
  - Long-running command emits >= 2 `item.delta (field="output")` events *before* `item.completed`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/tools packages/sandbox`

### `V3-E06-S03`: Adaptive `yieldMs` Auto-Backgrounding, `tty` Agent Mode & `task_output` / `task_input` / `task_stop` / `task_list` Tools
- **User Story:** As an agent or user running dev servers, watchers, or interactive CLI tools, I want slow commands to transition smoothly into background tasks after `yieldMs` so the agent can test `localhost` and inspect or stop tasks on demand.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `03-G1`, `03-G7`, `03-G21`, `AUD-P1-02`
- **Dependencies:** `V3-E06-S01`, `V3-E06-S02`
- **Exact Files Touched:**
  - `packages/tools/src/builtin/bash.ts` `[EXISTING]`
  - `packages/tools/src/builtin/task-tools.ts` `[NEW]`
  - `packages/tools/src/builtin/index.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Add `yieldMs` (default `10_000`, `0` = immediate background), `background?: boolean`, and `tty?: boolean` (using Bun native `terminal` PTY when `true`) to `bash.ts`: commands still running at `yieldMs` (or soft timeout) auto-background and return `{ backgrounded: true, taskId, outputPath, tail }`.
  2. Create `packages/tools/src/builtin/task-tools.ts` exporting 4 tools registered in `builtin/index.ts` & `cli/index.ts`:
     - `task_output({ taskId, sinceOffset?, block?, timeoutMs? })` — reads incremental bytes from `OutputStore` (or waits up to `timeoutMs` if `block: true`).
     - `task_input({ taskId, chars })` — sends stdin/control chars (`\x03`, `y\n`) to active `tty: true` tasks, gated with `"ask"` permission in `ApprovalPolicyEngine` (`03-G7`).
     - `task_stop({ taskId })` — calls `ProcessManager.killTree()` and updates `TaskRegistry`.
     - `task_list({ sessionId? })` — lists active/recent tasks across `bash`, `subagent`, `cron`, and `dream`.
- **Pitfalls & Invariants:** Close stdout/stderr pipe inheritance blockers (`setsid` / detached stdio piped to `OutputStore` independently) so `npm run dev &` or lingering subprocesses return cleanly at `yieldMs` instead of wedging `proc.exited`.
- **Testable Acceptance Criteria:**
  - Calling `bash({ command: "bun -e 'setInterval(()=>console.log(\"ready\"), 200)'", yieldMs: 500 })` returns in ~500ms with `{ backgrounded: true, taskId }`.
  - Calling `task_output` returns new `"ready"` lines, and calling `task_stop` terminates the process group and marks status `"killed"`.
  - Calling `task_input` prompts for interactive approval (`permission: "ask"`) and rejects cleanly on non-TTY tasks.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/tools packages/cli`

### `V3-E06-S04`: Unified SQLite `TaskRegistry`, `NotificationQueue` (Wake-on-Complete) & 45s Prompt Stall Detector
- **User Story:** As a user running background builds, tests, or subagents, I want the agent to be notified automatically when a task finishes, crashes, or stalls on an interactive prompt without burning polling tokens.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `03-G8`, `03-G9`, `03-G10`, `03-G13` (desktop notifications part)
- **Dependencies:** `V3-E06-S03`, `V3-E01-S01`
- **Exact Files Touched:**
  - `packages/core/src/task-registry.ts` `[NEW]`
  - `packages/core/src/lane-scheduler.ts` `[EXISTING]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/core/src/index.ts` `[EXISTING]`
  - `packages/storage/src/sqlite-store.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `apps/desktop/electron/main.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `packages/core/src/task-registry.ts` backed by a new `tasks` table in `SqliteStore`: registers unified records for `bash`, `subagent`, `cron`, and `dream`, emitting `task.started`, `task.updated`, and `task.completed` via `EventBus`.
  2. Implement `NotificationQueue`: when a background task completes, fails, or triggers stall detection, enqueue a deduplicated `<task-notification taskId kind status exitCode outputPath tail>` block into `SessionRuntimeRegistry` / `AgentEngine` step boundary (tail `<system-reminder>` — keeping prefix byte-stable!). If the session is idle and `wakeOnTaskComplete` is enabled, schedule a wake turn via `LaneScheduler` and emit OS Desktop `Notification` in `electron/main.ts` when unfocused.
  3. Add a 45-second stall detector (`STALL_THRESHOLD_MS = 45_000`) in `ProcessManager`: if a running task writes 0 bytes for 45s AND its tail matches prompt heuristics (`[y/N]`, `Password:`, `(yes/no)`, `--More--`, `? `), emit a stall notification/warning advising `task_stop` or `tty: true`.
  4. Expose `GET /api/tasks`, `GET /api/tasks/:id/output`, and `POST /api/tasks/:id/stop` on `GatewayServer`.
- **Pitfalls & Invariants:** Wake-on-complete MUST NOT enter an infinite wake loop on repeated quick failures—include bounded wake retry metadata and respect user cancellation (`turn.completed status=interrupted` suppresses auto-wake for user-killed tasks). Keep frozen session prefix byte-stable (`AGENTS.md`).
- **Testable Acceptance Criteria:**
  - Background task exit emits `task.completed` over WS/HTTP and injects `<task-notification>` into the next model step (or triggers idle wake turn when enabled).
  - Stall detector unit test simulating 45s silence ending with `"Continue? [y/N] "` flags the task as stalled and queues a notification.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core packages/storage packages/gateway`

### `V3-E06-S05`: Restart Orphan Reconciliation (`lost` Status + Stale PID Cleanup) & Semantic Exit Codes
- **User Story:** As a developer using `grep`, `diff`, or restarting the Braid daemon, I want `grep` returning `1` (no matches) to be reported neutrally rather than as a failed tool crash, and orphaned background tasks from a prior daemon run to be cleaned up and clearly marked `lost`.
- **Severity & Size:** `P2` | `S`
- **Source Gap IDs:** `03-G18`, `03-G20`
- **Dependencies:** `V3-E06-S04`
- **Exact Files Touched:**
  - `packages/core/src/task-registry.ts` `[NEW in V3-E06-S04]`
  - `packages/tools/src/process/command-semantics.ts` `[NEW]`
  - `packages/tools/src/builtin/bash.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. On daemon startup (`cli/index.ts`), scan SQLite `tasks WHERE status = 'running'`: check `pid`/`pgid` (matching stored process start metadata where possible before signaling stale daemon children), terminate stray orphan groups if alive, update status to `"lost"`, and preserve `outputPath` so users/models can inspect partial logs.
  2. Create `packages/tools/src/process/command-semantics.ts`: interpret common POSIX exit codes (`grep`/`rg` exit `1` = no matches, `diff` exit `1` = files differ, `git diff --exit-code` = `1`, `test`/`[` = `1` false) returning `{ ok: true, isError: false, semanticNote }` rather than marking `tool_call` `status: "failed"`.
- **Pitfalls & Invariants:** Beware PID reuse on reboot/long uptime—never kill an unrelated OS PID without verifying process-group / command ownership (`ps -o lstart=` or session tag env marker) or confining cleanup to the current host boot session.
- **Testable Acceptance Criteria:**
  - Running `bash("grep -q nonexistent package.json")` completes with `status: "completed"` and `semanticNote: "No matches found (exit 1)"` instead of `status: "failed"`.
  - Pre-seeding SQLite with a stale `status: "running"` task and booting `TaskRegistry.reconcileOnBoot()` transitions it to `status: "lost"` while keeping `outputPath` readable.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/tools packages/core packages/cli`

---

## 5. Epic Exit Gate Checklist
- [ ] `ProcessManager` kills entire process trees (`-pgid`), persists `cwd`, uses `/dev/null` stdin, and snapshots sanitized env.
- [ ] `OutputStore` streams live output deltas and preserves head (4 KB) + tail (16 KB) + full spill log.
- [ ] Adaptive `yieldMs` transitions long commands smoothly to `task_*` background tasks.
- [ ] SQLite `TaskRegistry`, wake-on-complete `NotificationQueue`, and 45s stall detector operate end-to-end.
- [ ] Daemon restart reconciles `running` orphans to `lost`; semantic exit codes (`grep`/`diff` = `1`) do not show false failures.

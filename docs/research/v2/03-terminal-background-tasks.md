# 03 — Terminal Execution & Background Tasks

> Research-only. Scope: how agents run shell commands, long-running/background processes, sandbox + approval for commands, terminal UI, and background agent tasks. Compares Claude Code (source at `~/Desktop/src`), OpenAI Codex, Google Antigravity, VS Code Copilot, Cursor, Amp against Braid (`feat/universal-harness`).

## 1. What Braid has today (verified in source)

| Area | Implementation | Notes |
|---|---|---|
| Agent `bash` tool | [bash.ts](file:///Users/kunalkumar/Desktop/harness/packages/tools/src/builtin/bash.ts) — `Bun.spawn(["bash","-c",cmd])` (or `sandboxBackend.exec`), pipes, one-shot | 30 s default timeout (max 600 s); **256 KB per stream, head-only** cap on unsandboxed path ([stream-utils.ts L5-L45](file:///Users/kunalkumar/Desktop/harness/packages/tools/src/stream-utils.ts#L5-L45)) / **1 MiB head-only** cap when routed through `defaultSandboxSpawn` ([backends/types.ts L71-L102](file:///Users/kunalkumar/Desktop/harness/packages/sandbox/src/backends/types.ts#L71-L102)); env allowlist + `HARNESS_TOOL_SUBPROCESS=1`, `permission:"ask"`, `isConcurrencySafe:false` |
| Kill | `proc.kill("SIGKILL")` in [bash.ts L127, L133](file:///Users/kunalkumar/Desktop/harness/packages/tools/src/builtin/bash.ts#L127-L134) / `proc.kill()` in [backends/types.ts L128, L132](file:///Users/kunalkumar/Desktop/harness/packages/sandbox/src/backends/types.ts#L128-L133) | Kills only the direct child (`bash` or `sandbox-exec`) — no process group / tree kill |
| cwd/env persistence | None — each call is fresh; `cwd` param resolved relative to workspace | `cd foo && …` lost on next call |
| Sandbox | CLI & Desktop daemon auto-enable `sandboxBackend` (Seatbelt on macOS, bwrap on Linux) unless `--sandbox off` ([cli/index.ts L510-L530, L575-L605](file:///Users/kunalkumar/Desktop/harness/packages/cli/src/index.ts#L510-L530); [daemon-supervisor.ts L291-L301](file:///Users/kunalkumar/Desktop/harness/apps/desktop/electron/daemon-supervisor.ts#L291-L301)) | Network is off by default (`(deny network*)` in [seatbelt.ts L101-L105](file:///Users/kunalkumar/Desktop/harness/packages/sandbox/src/backends/seatbelt.ts#L101-L105)), **but**: (1) sandbox is daemon-wide with **no per-command escalation** (`allowNetwork` / extra paths); (2) `SeatbeltBackend` ([seatbelt.ts L64-L99](file:///Users/kunalkumar/Desktop/harness/packages/sandbox/src/backends/seatbelt.ts#L64-L99)) omits `/opt/homebrew`, `~/.bun`, `~/.nvm`, `~/.cargo` from `file-read*`, breaking Homebrew/user toolchains; (3) `readWritePaths: [cwd, tmpdir()]` leaves `.git/hooks`, `.git/config`, and `.harness` writable |
| Streaming to UI | None during run. Only `tool.call_started` / `tool.call_completed` events ([types.ts](file:///Users/kunalkumar/Desktop/harness/packages/core/src/types.ts)); `ToolContext.emit` exists but bash doesn't use it | UI sees nothing until exit |
| Background processes | **None.** No `run_in_background`, no task IDs, no output/kill tools. `npm run dev &` keeps the stdout pipe open → hangs until timeout, then orphaned child survives SIGKILL of bash | |
| Interactive stdin | None (stdin inherited/closed); no PTY for the agent | `git rebase -i`, prompts, pagers hang until timeout |
| User terminal | Gateway `/ws/pty` ([server.ts L733-L771, L3614-L3691, L3738-L3767](file:///Users/kunalkumar/Desktop/harness/packages/gateway/src/server.ts#L3614-L3691)) — Bun native `terminal:` PTY, `$SHELL`, JSON frames `input/resize/kill/output/exit` | Token-gated, cwd clamped to workspace. **Spawns with full `process.env`** (provider API keys leak into user shell & anything it runs). **Not sandboxed.** PTY dies on WS close — no reattach, no scrollback replay |
| Terminal UI | [XtermTerminal.tsx](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/XtermTerminal.tsx): bottom dock with tabs *Terminal (PTY)* (multi-tab xterm), *Tool Runs* (static `<pre>` list), *Daemon Logs*. [TerminalPane.tsx](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/TerminalPane.tsx) (`L1-L55`) is dead/unreferenced duplicate code | Restart button restarts **all** tabs (shared `restartCounter` at `L260, L352`); tab switch to non-pty unmounts `SinglePtyInstance` (`L179-L186, L363`) → sends `kill` & closes WS; tool output is plain text (no ANSI), no live tail |
| Background agents | Subagents (`spawn-subagent.ts`), `lane-scheduler`, `cron.ts`, AutoDream, Electron `Notification` in main.ts | No unified task registry/UI for "things running while I do something else"; no completion notification injected into the model's turn |

## 2. Reference comparison

| Capability | Claude Code | OpenAI Codex | Antigravity | Copilot (VS Code) | Cursor | Amp | **Braid** |
|---|---|---|---|---|---|---|---|
| Exec model | One-shot `bash -c` per call, but **cwd persisted** (`pwd -P >| file` trailer) + **env snapshot** of user's login shell sourced each call | `unified_exec`: `exec_command` spawns in **PTY** (opt `tty`), returns after `yield_time_ms`; if still running returns `session_id` | `run_command` one-shot; `WaitMsBeforeAsync` (≤10 s) then auto-backgrounds as a task | `run_in_terminal` in a real VS Code terminal via **shell integration** (OSC 633 command boundaries) | Agent terminal (VS Code-based), shell integration | Bash tool, one-shot; loads user env (`amp.commands.loadUserEnvironment`) | One-shot `bash -c`, nothing persisted |
| PTY vs pipes | Pipes (stdin `</dev/null` auto-added) | PTY or pipes per call | Pipes + task log | PTY (user-visible terminal) | PTY | Pipes | Pipes (agent) / PTY (user only) |
| Background / long-running | `run_in_background:true` → task ID, output to disk file (cap 5 GB); **auto-background** on timeout / Ctrl+B by user / 15 s budget in assistant mode | Same tool: anything exceeding `yield_time_ms` becomes a live session | Any command over wait budget becomes a background task; `IsDaemon` for dev servers | `isBackground:true` → terminal ID | "Move to background" button, background agents in cloud | Orbs/remote runners keep threads alive | ❌ |
| Read output later | `TaskOutput{task_id, block, timeout}` or `Read` the output file | `write_stdin{session_id, chars:""}` = poll | `manage_task status` (recent log) | `get_terminal_output{id}` | Agent reads terminal | — | ❌ |
| Interactive stdin | ❌ (stall detector: output idle 45 s + tail looks like prompt → notify model "kill & rerun with `yes \|`") | ✅ `write_stdin{chars}` incl. control chars | ✅ `manage_task send_input` | ✅ (user types in same terminal) | ✅ shared terminal | ❌ | ❌ |
| Kill | `TaskStop{task_id}`; `tree-kill` SIGKILL, `detached:true` process group | session close / kill | `manage_task kill` | kill terminal | UI | — | direct child only |
| Completion notification | `<task-notification>` enqueued into next model turn; deduped | model polls | System wakes agent when task finishes or `NotificationTimeoutSeconds` elapses | — | — | — | ❌ |
| Output truncation | 30 k chars default (env up to 150 k) inline; large → persisted file + path | `max_output_tokens`, head+tail with middle elided | log tail | — | — | — | 256 KB head-only per stream |
| Live streaming to UI | progress after 2 s, last lines + totals every 1 s (`onProgress`) | streamed `ExecCommandOutputDelta` events | live task log | native terminal | native terminal | yes | ❌ (only at end) |
| Sandbox | Seatbelt / bwrap via `SandboxManager`; per-command `dangerouslyDisableSandbox` gated by policy; `excludedCommands` | Seatbelt (macOS), Landlock+seccomp / bwrap (Linux), restricted token (Win); modes `read-only` / `workspace-write` / `danger-full-access`; net off by default; `.git/hooks` protected | Seatbelt / namespaces / AppContainer; protected paths (`~/.ssh`, `.env`); domain allowlist | none (approval only) | "Auto-run in sandbox" default | Orbs = remote isolation | Backends exist; daemon-wide on/off |
| Approval | Prefix rules (`Bash(npm test:*)`), read-only command classifier, destructive warnings, sed-edit parser, hooks | `approval_policy` orthogonal to sandbox: `on-request` (ask only to escape sandbox), `never`; rules files for prefixes | Presets Request-Review / Auto (classifier for out-of-sandbox) / Turbo | per-command confirm, allow/deny lists | allowlist, `beforeShellExecution` hook | `amp.commands.allowlist` | PermissionEngine + SafetyReviewer (pattern+LLM) exist, `bash` = ask |
| UI | Inline Bash card (command, description, live tail, exit status), background tasks pill / `/tasks` panel | TUI cell with streaming output; IDE ext similar | Inline command card, task list, wake-on-complete | Inline "Run in terminal" card + real terminal tab owned by agent | Inline card with Skip/Run, "Open in terminal", Move to background | Inline card | Separate dock "Tool Runs" static list |
| User ↔ agent shared terminal | No (user uses `!cmd` bash mode — output fed into context) | No | No (user terminal separate) | **Yes** — agent's terminal is a normal VS Code terminal user can type into | Yes | No | No (PTY is user-only, invisible to agent) |
| Resume after restart | Task outputs on disk; background shells die with process | sessions die | tasks tied to conversation | terminals persist with window (VS Code persistent sessions) | cloud agents persist | Orbs persist | PTY + any child die with WS/daemon |

**Additional open-source harness benchmarks (`omp`, `Hermes`, `fx`, `pi`)**
- **oh-my-pi (`omp`)**: Rust N-API embedded PTY & `crates/iso` sandbox PAL (`isoResolve`/`isoStart`/`isoStop`), plus persistent Python/Bun execution kernels with a loopback tool bridge ([omp.md](file:///Users/kunalkumar/Desktop/harness/docs/research/harnesses/omp.md)).
- **Hermes Agent**: Pluggable terminal backends (Local, Bubblewrap, Docker, Singularity, SSH, Modal, Daytona, Vercel Sandbox) with session-pinned `_launch_cwd_for_session` and `cronjob` `no_agent:true` pre-checks ([hermes.md](file:///Users/kunalkumar/Desktop/harness/docs/research/harnesses/hermes.md)).
- **fx (`vercel-labs/fx`)**: Login-shell command execution inheriting user `$PATH`/env with `AI_AGENT=fx`, paired with byte-range `read_tool_result` handles for oversized command output ([fx.md](file:///Users/kunalkumar/Desktop/harness/docs/research/harnesses/fx.md)).
- **pi (`pi-mono`)**: Minimal 4-tool core (`bash` + hot-reloadable `tool_call` extension hooks that can wrap `bash` in micro-VMs like Gondolin) ([pi.md](file:///Users/kunalkumar/Desktop/harness/docs/research/harnesses/pi.md)).

**Key design patterns worth copying**
1. **Single tool, adaptive yield** (Codex `yield_time_ms`, Antigravity `WaitMsBeforeAsync`): short commands return inline; long ones *automatically* become background sessions with an ID. Model never has to guess.
2. **Disk-backed output** (CC `diskOutput.ts`): unbounded output to file, inline returns head+tail, model can `read` the file or poll by offset.
3. **Notification injection** (CC `enqueuePendingNotification` / Antigravity wake-on-complete): completion becomes a system message in the next turn → no polling token burn (a known Codex cost problem).
4. **Stall detector** for interactive prompts (CC `STALL_THRESHOLD_MS=45s` + prompt-like tail).
5. **cwd persistence without a persistent shell** (CC `pwd -P` trailer) — robust vs. a long-lived bash whose state can corrupt; plus login-env snapshot so `nvm`/`pyenv` PATHs work.
6. **Process-group kill** (`detached:true` + `kill(-pgid)` / tree-kill).
7. **Sandbox ⟂ approval** (Codex): auto-run inside sandbox, ask only to escalate.
8. **Shared terminal** (Copilot/Cursor): agent commands visible & interruptible in a real terminal tab.

## 3. Gap list

Severity: **P0** = correctness/security bug or blocks common workflows; **P1** = major parity gap; **P2** = polish.

| # | Gap | Sev | Evidence / impact |
|---|---|---|---|
| G1 | No background execution (`npm run dev`, watchers, long builds) | P0 | `&` hangs on inherited pipe until timeout; agent cannot start a dev server and then test it |
| G2 | Orphaned processes: SIGKILL only to `bash`, no process group | P0 | Children (servers, test runners) survive timeout/abort, hold ports |
| G3 | User PTY inherits full `process.env` (API keys / vault secrets) and is unsandboxed | P0 (security) | `server.ts openPtySession` `env: {...process.env}`; bash tool already sanitizes, PTY doesn't |
| G4 | No live output streaming for tool runs | P1 | `tool.call_started` → silence → `completed`; 10-min builds look frozen. Needs `tool.output_delta` event |
| G5 | cwd/env not persisted across calls; no login-shell env snapshot | P1 | `cd`, `export`, `nvm use` lost; PATH lacks user toolchains (env allowlist strips most) |
| G6 | Head-only truncation (256 KB unsandboxed / 1 MiB sandboxed), no spill-to-file | P1 | Errors are usually at the *tail*; model loses them. Should be head+tail inline + full file via `read_tool_result`/ResultOffloader |
| G7 | No interactive stdin / PTY mode for agent | P1 | Prompts hang to timeout; no `write_stdin` / `send_input` |
| G8 | No stall/prompt detection; stdin not forced to `/dev/null` | P1 | `apt`, `npx create-*`, `git` pager wait forever |
| G9 | No completion notification into model turn; no wake-on-complete | P1 | Required for background tasks to be useful without polling |
| G10 | No unified task registry (bash bg tasks + subagents + cron + dream) with list/status/kill API and UI | P1 | Each subsystem tracks its own; Desktop has no "Tasks" panel |
| G11 | Sandbox lacks per-command escalation, blocks user toolchain paths on macOS Seatbelt, and leaves `.git/hooks` + `.harness` writable | P0 | `seatbelt.ts L64-L105` enforces `(deny network*)` and omits `/opt/homebrew`, `~/.bun`, `~/.nvm`, `~/.cargo` from `file-read*` (breaking Homebrew/user binaries), `cli/index.ts L515` leaves `.git/hooks` + `.harness` writable inside `cwd`, and `bash` has no `sandbox:"escalate"` approval path when network or outside-workspace access is needed |
| G12 | Approval granularity: no command-prefix allow rules surfaced in UI ("always allow `bun test*`"), no read-only command auto-allow | P1 | Prompt fatigue → users flip to full-auto. Check overlap with permissions owner |
| G13 | PTY not persistent: closing tab / switching dock tab / WS drop kills shell; no scrollback replay on reattach | P1 | `activeTab==="pty"` conditional render unmounts `SinglePtyInstance` → sends `kill` |
| G14 | Restart button restarts every PTY tab (shared `restartCounter`) | P2 | XtermTerminal.tsx L260, L352 |
| G15 | Tool output in UI is plain `<pre>`, no ANSI rendering, no inline command card in chat | P1 | Should be inline card in transcript with live xterm-lite tail, exit code, duration, "Open in terminal", "Stop", "Background" |
| G16 | Agent can't see/use the user's terminal; no "Run in terminal" / shared terminal | P2 | Copilot/Cursor parity; also `!cmd` user-bash-mode that feeds output to context (CC) |
| G17 | No user "move to background" (Ctrl+B) on a running foreground command | P2 | CC + Cursor |
| G18 | Background processes don't survive daemon restart; no resume semantics/reporting | P2 | At minimum: persist task records + output files, mark `lost` on restart, reattach PTYs owned by daemon |
| G19 | Dead duplicate component `TerminalPane.tsx` alongside `XtermTerminal.tsx` Tool Runs tab | P2 | `TerminalPane.tsx` (`L1-L55`) is unreferenced anywhere in `apps/desktop/src`; delete and consolidate into inline `CommandCard` |
| G20 | No semantic exit-code interpretation (`grep` 1 = no match, `diff` 1 = differs) | P2 | CC `commandSemantics.ts` reduces false "failed" |
| G21 | `timeoutMs` max 600 s with 30 s default — too short for builds, no auto-background on timeout | P1 | Combine with G1: timeout ⇒ background, not kill |

## 4. Proposed architecture

### 4.1 Components

```mermaid
flowchart LR
  subgraph Daemon["Gateway daemon (Bun)"]
    BT["bash tool (exec)"] --> PM["ProcessManager"]
    TO["task_output / task_input / task_stop tools"] --> PM
    PM --> SB["SandboxBackend.spawn (seatbelt/bwrap/docker)"]
    PM --> OS["OutputStore (ring buffer + spill file per task)"]
    PM --> TR["TaskRegistry (bash + subagent + cron + dream)"]
    TR --> EB["EventBus: task.* / tool.output_delta"]
    TR --> NQ["NotificationQueue -> next model turn"]
    PTY["PtyHost (persistent PTYs, ids)"] --> OS
  end
  EB -->|WS/SSE| UI["Desktop: inline CommandCard, Tasks panel, Terminal dock"]
  UI -->|attach/input/resize| PTY
```

- **ProcessManager** (`packages/tools/src/process/`): spawn in its own process group (`detached`, kill `-pgid` SIGTERM→2 s→SIGKILL), stdin `/dev/null` unless `tty:true`, optional PTY via Bun `terminal:` (already used in gateway). Tracks cwd via `pwd -P` trailer to a per-session state file; sources a one-time **login-env snapshot** (sanitized: drop `*_KEY`, `*_TOKEN`, vault vars).
- **Adaptive yield**: `bash{command, description, cwd?, timeoutMs?, yieldMs=10000, background?, tty?}`. Finishes within `yieldMs` ⇒ inline result. Otherwise (or `background:true`) ⇒ returns `{taskId, outputPath, tail}` and keeps running; timeout ⇒ auto-background instead of kill (configurable hard cap).
- **OutputStore**: append-only file `.harness/tasks/<session>/<taskId>.log` + in-memory 64 KB ring; inline result = head 4 KB + tail 16 KB with `[… N bytes elided, full output at <path>]` (reuse `ResultOffloader`/`read_tool_result`).
- **Tools**: `task_output{taskId, sinceOffset?, block?, timeoutMs?}`, `task_input{taskId, chars}` (PTY tasks only, `ask` permission), `task_stop{taskId}`, `task_list{}`.
- **TaskRegistry** (core): one record type for bash tasks, subagents, cron runs, AutoDream — `{id, kind, sessionId, title, status: running|completed|failed|killed|lost, startedAt, exitCode, outputPath, pid?}` persisted in storage; on daemon start mark orphan `running` → `lost` (and kill stale pgids).
- **NotificationQueue**: on task end (or stall detection: no growth 45 s + prompt-like tail) enqueue `<task-notification id status exit tail>` as a system message for the next turn; if session idle and setting allows, **wake** the session (start a turn) — Antigravity-style. Desktop also raises native `Notification`.
- **Events**: `tool.output_delta{toolCallId, chunk, stream}` (throttled 100 ms / 8 KB), `task.started|updated|completed`. Must not create extra assistant bubbles (AGENTS.md invariant) — deltas attach to the existing tool card.
- **Sandbox & approval**: bash runs in sandbox by default (workspace-write, network off, `.git/hooks` + `.harness` read-only). Model may request `sandbox:"escalate"` ⇒ `permission.requested` with reason; fail closed. Prefix-rule grants (`bun test:*`) persisted via existing `PermissionEngine` grant store; read-only commands auto-allowed through SafetyReviewer.
- **PtyHost**: decouple PTY lifetime from the WebSocket. `POST /pty` → `{ptyId}`; `/ws/pty?id=` attaches (replays ring buffer), detach ≠ kill; explicit `DELETE /pty/:id`. Sanitized env, same sandbox profile option. Enables "Open in terminal" for agent tasks (attach read-only to task PTY) and future shared terminal.

### 4.2 Sequence — agent starts dev server, keeps working, gets notified

```mermaid
sequenceDiagram
  participant M as Model
  participant E as AgentEngine
  participant B as bash tool
  participant P as ProcessManager
  participant S as Sandbox
  participant R as TaskRegistry
  participant U as Desktop UI
  M->>E: tool_call bash{cmd:"bun run dev", yieldMs:8000}
  E->>E: PermissionEngine (prefix rule / ask)
  E->>U: tool.call_started (CommandCard)
  E->>B: execute
  B->>P: spawn(cmd, pgid, stdin=/dev/null)
  P->>S: sandbox exec (workspace-write, net=localhost)
  loop stream
    P-->>U: tool.output_delta (live tail in card)
  end
  Note over P: still running at 8s
  P->>R: register task t_42 (running, outputPath)
  B-->>E: {taskId:"t_42", tail:"ready on :5173", backgrounded:true}
  E->>U: tool.call_completed + task.started (Tasks panel)
  M->>E: tool_call bash{cmd:"curl localhost:5173"}
  E-->>M: 200 OK
  M->>E: tool_call task_output{taskId:"t_42", sinceOffset}
  E-->>M: new log lines
  Note over P: later, server crashes
  P->>R: t_42 failed exit=1
  R->>E: enqueue task-notification (next turn / wake)
  R->>U: task.completed + native notification
  M->>E: task_stop / fix and restart
```

### 4.3 UI
- **Inline CommandCard** in transcript (replaces Tool Runs as primary view): command + model `description`, cwd, sandbox badge, live ANSI tail (lightweight xterm read-only or ansi-to-html), exit code, duration, buttons *Stop*, *Move to background* (G17), *Open in terminal* (attaches dock tab to task output/PTY), *Copy*.
- **Tasks panel** (dock tab or sidebar pill "2 running"): unified list from TaskRegistry across kinds, with status, elapsed, tail, kill, open log; survives thread switches via the existing single WS/SSE connection.
- **Terminal dock**: keep xterm tabs mounted when switching dock tabs (CSS hide), per-tab restart, reattach on reload, "Send selection to agent" and `!cmd` user-bash-mode that injects command+output into context.

### 4.4 Suggested sequencing
1. **P0 fixes** (small): process-group kill (G2), sanitized env for PTY (G3), stdin `/dev/null` (G8 part).
2. ProcessManager + OutputStore + adaptive yield/background + task_output/stop + head+tail truncation (G1, G6, G21).
3. `tool.output_delta` + inline CommandCard (G4, G15).
4. TaskRegistry + notifications/wake + Tasks panel (G9, G10, G18).
5. cwd persistence + env snapshot (G5); sandbox-escalation approval + prefix grants (G11, G12).
6. PtyHost persistence, `task_input`/tty, stall detector, shared terminal (G7, G13, G16, G17).

### 4.5 Verification hooks
- Unit: ProcessManager kills grandchildren (`sh -c 'sleep 100 & sleep 100'` → no survivors), yield→background transition, truncation head+tail, cwd trailer, env sanitization of PTY.
- Integration: gateway WS emits `tool.output_delta` without duplicate assistant bubbles; daemon restart marks tasks `lost`.
- Standard repo checks per AGENTS.md (`NO_PROXY=localhost,127.0.0.1 bun test`, typecheck, desktop build).

## Sources
- Claude Code source: `tools/BashTool/BashTool.tsx` (schema `run_in_background`, `dangerouslyDisableSandbox`, `PROGRESS_THRESHOLD_MS=2000`, `ASSISTANT_BLOCKING_BUDGET_MS=15000`), `utils/Shell.ts` (cwd trailer, tree-kill), `utils/shell/bashProvider.ts` (env snapshot, stdin redirect), `utils/shell/outputLimits.ts` (30k/150k), `tasks/LocalShellTask/LocalShellTask.tsx` (stall detector, task notifications), `utils/task/diskOutput.ts`, `tools/TaskOutputTool`, `tools/TaskStopTool`, `tools/BashTool/shouldUseSandbox.ts`.
- OpenAI Codex: github.com/openai/codex (`unified_exec`: `exec_command`/`write_stdin`, `session_id`, `yield_time_ms`; sandbox docs: seatbelt, landlock/bwrap/seccomp, `sandbox_mode`, `approval_policy`).
- Google Antigravity docs (antigravity.google): permission presets Request Review / Auto / Turbo, terminal sandbox; plus first-hand Antigravity tool surface (`run_command` with `WaitMsBeforeAsync`, background tasks, `manage_task status|send_input|kill`, wake-on-complete notifications, `IsDaemon`).
- VS Code Copilot agent mode: `run_in_terminal{isBackground}`, `get_terminal_output`, shell integration requirement.
- Cursor docs: Auto-run in sandbox, allowlist, `beforeShellExecution` hooks, move-to-background.
- Amp manual: Bash tool, `amp.commands.allowlist`, `amp.commands.loadUserEnvironment`, Orbs/runners.

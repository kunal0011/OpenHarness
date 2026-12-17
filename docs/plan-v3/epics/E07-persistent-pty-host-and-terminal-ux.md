# Epic E07 — Persistent `PtyHost`, Inline `CommandCard` & Shared User↔Agent Terminal UX

> **Phase:** Phase 2 — Terminal Execution, Background Tasks & Persistent PTYs  
> **Priorities Covered:** `P1`, `P2`  
> **Story Count:** 3 (`V3-E07-S01` .. `V3-E07-S03`)  
> **Estimated Effort:** 2× `M`, 1× `S`  
> **Prerequisites:** `E02` (sanitized `/ws/pty` env), `E05` (Turn Items v2 `TurnBlock`), `E06` (`ProcessManager`, `OutputStore`, `TaskRegistry`)  
> **Exit Gate:** `PtyHost` decouples PTY lifetime from WebSocket/React mount (`POST /api/pty`, `WS /ws/pty?id=`, `DELETE /api/pty/:id`, `POST /api/pty/:id/restart`) with scrollback replay and per-tab restart; inline `CommandCard` renders ANSI-clean live tails with Stop/Background/Open-in-Terminal buttons; bottom dock keeps xterm alive when collapsed and removes Tool Runs & Daemon Logs clutter; `!cmd` shared terminal mode injects user shell output cleanly into agent context.

---

## 1. Objective & Out-of-Scope

### Objective
Make Desktop and CLI terminal workflows rock-solid, persistent, and unified with background task execution: persistent daemon-owned PTYs, rich inline `CommandCard` transcript controls, Tasks pill/drawer integration, and Copilot/Claude-Code-grade shared terminal interaction (`!cmd` + "Open in terminal").

### Out-of-Scope
- Full design-system OKLCH token overhaul and dock-closed default state (`E08`, `E09` — though `E07-S02` prepares the simplified dock tabs and `CommandCard` component using token variables).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `03-G13`, `03-G14`, `03-G21` (dock PTY) | `P1`/`P2` | Closing dock / switching tab unmounts `SinglePtyInstance`, sends `kill`, and destroys shell; no scrollback replay on reattach; shared `restartCounter` restarts **all** PTY tabs simultaneously. | `apps/desktop/src/components/XtermTerminal.tsx:179-186, 251-260, 352, 363`; `apps/desktop/src/App.tsx:2805`; `packages/gateway/src/server.ts:3614-3691` | `V3-E07-S01` |
| `03-G15`, `03-G17`, `04-§6` (dock tabs), `AUD-P1-02` | `P1`/`P2` | Tool output in chat is plain `<pre>` without ANSI color strip/render or inline live-tail `CommandCard`; no `Ctrl+B` move-to-background button; bottom dock still shows redundant *Tool Runs* & *Daemon Logs* tabs. | `apps/desktop/src/components/ToolActivityGroup.tsx:210-285`; `apps/desktop/src/components/XtermTerminal.tsx:285-428` | `V3-E07-S02` |
| `03-G16` | `P2` | Agent cannot share user terminal and Desktop/CLI lack `!cmd` bash mode that shares session `cwd` and feeds command output directly into conversation context. | `apps/desktop/src/components/SmartComposer.tsx`; `packages/channels/src/cli/commands.ts` | `V3-E07-S03` |

---

## 3. Technical Architecture & Contracts

### 3.1 `PtyHost` Lifecycle API (`packages/gateway/src/pty-host.ts` `[NEW]`)
- `POST /api/pty` `{ sessionId?, cwd?, cols?, rows?, attachTaskId? }` -> `{ ptyId, pid, cwd, createdAt }`.
- `GET /api/pty` -> lists active daemon-owned PTYs (enabling Desktop reload reattachment!).
- `WS /ws/pty?id=<ptyId>` -> immediately replays the 64 KB scrollback buffer from `OutputStore`/ring buffer, then streams live bidirectional `input`/`output`/`resize`; closing the WS **detaches without killing the PTY**!
- `POST /api/pty/:id/restart` -> restarts **only** that single `ptyId` tab cleanly.
- `DELETE /api/pty/:id` -> explicitly closes and sends `killTree`.
- **Security:** Inherits only `buildSanitizedUserPtyEnv()` (`V3-E02-S03` — zero leaked API keys or `daemonToken`) and passes `PathGuard` on requested `cwd`.

---

## 4. Atomic Stories

### `V3-E07-S01`: Implement Persistent `PtyHost` with Scrollback Replay & Per-Tab Restart
- **User Story:** As a developer toggling the bottom terminal panel, switching tabs, or reloading Desktop, I want my running terminal shells to stay alive inside the daemon, replay recent scrollback on reattach, and restart individually per tab.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `03-G3`, `03-G13`, `03-G14`
- **Dependencies:** `V3-E02-S03`, `V3-E06-S02`
- **Exact Files Touched:**
  - `packages/gateway/src/pty-host.ts` `[NEW]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `apps/desktop/src/lib/daemon-client.ts` `[EXISTING]`
  - `apps/desktop/src/components/XtermTerminal.tsx` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `packages/gateway/src/pty-host.ts` managing persistent Bun `terminal:` PTY instances keyed by `ptyId`, attaching a 64 KB scrollback ring buffer (`OutputStore` compatible) and exposing REST + WS attach/detach without killing on WS close.
  2. Mount `POST /api/pty`, `GET /api/pty`, `POST /api/pty/:id/restart`, `DELETE /api/pty/:id`, and `WS /ws/pty?id=` on `GatewayServer` (`server.ts:733-771, 3614-3691`), strictly using `buildSanitizedUserPtyEnv()`.
  3. Refactor `XtermTerminal.tsx:179-186, 251-260, 352, 363` and `App.tsx:2805` to stop tearing down PTYs on dock collapse or tab switch (`CSS display: none` / persistent `ptyId`), replay scrollback on attach, and replace shared `restartCounter` with per-tab `restartPty(ptyId)` calls.
- **Pitfalls & Invariants:** Cap scrollback ring memory cleanly (64 KB per PTY, max concurrent PTY limit e.g. 16) and clean up PTYs cleanly on daemon `SIGTERM` shutdown.
- **Testable Acceptance Criteria:**
  - Detaching `WS /ws/pty?id=` and reconnecting 500ms later replays prior stdout (`echo hello_pty`) and keeps the same shell PID alive.
  - Restarting Tab 1 resets only Tab 1; Tab 2's shell PID and environment remain untouched.
  - Collapsing the Desktop terminal dock does not kill running terminal processes.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/gateway`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E07-S02`: Inline `CommandCard` (Live ANSI Tail, Background/Stop/Open-in-Terminal) & Tasks Drawer Integration
- **User Story:** As a user watching the agent run shell commands in chat, I want a clean inline `CommandCard` showing the command, description, live ANSI tail, exit status, and buttons to background (`Ctrl+B`), stop, or open in the terminal dock—while eliminating redundant dock tabs.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `03-G15`, `03-G17`, `04-§6` (dock cleanup), `AUD-P1-02`
- **Dependencies:** `V3-E05-S02`, `V3-E06-S04`, `V3-E07-S01`
- **Exact Files Touched:**
  - `apps/desktop/src/components/CommandCard.tsx` `[NEW]`
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW in V3-E05-S02]`
  - `apps/desktop/src/components/XtermTerminal.tsx` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `apps/desktop/src/components/CommandCard.tsx`: renders humanized command header (`description ?? command`), `cwd` chip when non-root, sandbox badge (`sandbox` / `escalated`), live bounded 5-line ANSI-rendered/safe tail from `item.output` deltas, semantic/numeric exit badge, elapsed timer, and action buttons: *Move to background* (`Ctrl+B` shortcut triggers `POST /api/tasks/:id/background` or detach threshold), *Stop* (`POST /api/tasks/:id/stop`), *Open in terminal* (opens read-only/attached task log tab in dock), and *Copy*.
  2. Wire `CommandCard` into `TurnBlock.tsx` for `toolKind === "exec"` `tool_call` items.
  3. Clean up `XtermTerminal.tsx:285-428`: remove redundant *Tool Runs* tab (superseded by inline `CommandCard`) and move *Daemon Logs* out of the terminal dock into Help → Show Logs / Developer Mode; add a compact **Tasks** indicator/drawer showing unified `TaskRegistry` items (`bash`, `subagent`, `cron`, `dream`) across threads.
- **Pitfalls & Invariants:** Escape HTML safely before rendering ANSI colors (e.g. strict `ansi-to-html` whitelist or `<span>` classes only—never raw `dangerouslySetInnerHTML` on unescaped stdout!). Keep `XtermTerminal` closed by default on new threads (`04-§9`).
- **Testable Acceptance Criteria:**
  - Running `bash` emits live ANSI output lines inside `CommandCard` before completion without creating extra assistant bubbles.
  - Clicking **Open in terminal** switches to a terminal dock tab streaming that task's `OutputStore` / PTY.
  - Clicking **Move to background** (`Ctrl+B`) returns control to the model/UI cleanly while the task stays visible in the Tasks list.
- **Verification Commands:**
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E07-S03`: Shared User↔Agent `!cmd` Bash Mode & Terminal-to-Agent Context Injection
- **User Story:** As a user in Desktop or TUI, I want to run `!bun test` directly from the composer/prompt in the agent's working directory and automatically share the command + output in conversation context without burning an extra tool turn.
- **Severity & Size:** `P2` | `S`
- **Source Gap IDs:** `03-G16`
- **Dependencies:** `V3-E06-S01`, `V3-E07-S01`
- **Exact Files Touched:**
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/channels/src/cli/commands.ts` `[EXISTING]`
  - `apps/desktop/src/components/SmartComposer.tsx` `[EXISTING]`
  - `apps/desktop/src/components/XtermTerminal.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Add `POST /api/sessions/:id/exec-user` running a user-initiated `!cmd` via `ProcessManager` (sharing session `cwd`, capturing `OutputStore` head+tail + `TaskRecord`) without requiring approval since the human typed it explicitly, appending a `user_message` + synthetic `tool_call` (`origin: "user_shell"`) entry into both `JsonlTree` and `TurnItems v2` so subsequent model steps see the exact command & output.
  2. Wire `!cmd` submission in `SmartComposer.tsx` (highlighting composer with bash-mode border indicator when line starts with `!`) and `packages/channels/src/cli/commands.ts`.
  3. Add **"Send selection to agent"** action in `XtermTerminal.tsx` context menu inserting highlighted terminal output as an attachment chip in `SmartComposer`.
- **Pitfalls & Invariants:** User `!cmd` still respects `PathGuard` workspace containment and does **not** leak daemon API tokens (uses sanitized `ProcessManager` env). Inject appended context into model history after frozen prefix (`AGENTS.md` KV-cache invariant).
- **Testable Acceptance Criteria:**
  - Submitting `!pwd` in a session prints the command output inline in the timeline, shares session `cwd` (`!cd packages && ...`), and is visible to the next AI prompt without overwriting frozen `MEMORY.md`.
  - Selecting text in `XtermTerminal` and clicking "Send selection to agent" attaches the snippet to `SmartComposer`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/gateway packages/channels packages/core`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

---

## 5. Epic Exit Gate Checklist
- [ ] `PtyHost` preserves shells across dock collapse, tab switch, and page reload with scrollback replay and single-tab restart.
- [ ] Inline `CommandCard` displays live ANSI tail, `Ctrl+B` backgrounding, Stop, and Open-in-Terminal.
- [ ] Redundant Tool Runs & Daemon Logs dock tabs removed; unified Tasks drawer wired to `TaskRegistry`.
- [ ] `!cmd` bash mode & "Send selection to agent" inject shell context cleanly.

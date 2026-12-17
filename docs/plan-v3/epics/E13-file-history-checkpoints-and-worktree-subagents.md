# Epic E13 — Non-Destructive `FileHistory` Time-Travel & Worktree-Isolated Subagent/Swarm Orchestration

> **Phase:** Phase 5 — Codebase Indexing, Non-Destructive Time-Travel & Worktree Subagents  
> **Priorities Covered:** `P0`, `P1`, `P2`  
> **Story Count:** 5 (`V3-E13-S01` .. `V3-E13-S05`)  
> **Estimated Effort:** 5× `M`  
> **Prerequisites:** `E01` (`SessionRuntimeRegistry`, worktree `workspaceDir` authority), `E03` (`/redo` & `/fork` routes), `E06` (`TaskRegistry` & `<task-notification>`), `E09` (`Sidebar` Inbox, `RightCodePane` Changes tab), `E11` (`CacheSafeParams`)  
> **Exit Gate:** Rewinding restores only agent-touched files via pre-edit content-addressed `FileHistory` (`~/.harness/file-history/...`) without touching untracked user files (`rm git clean -fd`), while `checkpoint_redo_stack` persists in SQLite; `ConversationTurnRail` offers hover-revealed turn-dot *Restore* / *Fork* / *Edit & Resubmit*; `spawn_subagent` supports isolated `git worktree` (w/ SQLite persistence, explicit failure reporting & `node_modules` setup), background wake-on-complete, `.agent.md` `AgentRegistry` personas, `CacheSafeParams` fork, two-model Plan/Act routing, and live `CoordinatorMode` / `SwarmMailbox` / `SharedTaskGraph` orchestration.

---

## 1. Objective & Out-of-Scope

### Objective
Upgrade Braid's destructive git-clean checkpointing into Claude-Code/Copilot-grade non-destructive file history time-travel, and turn Braid's unwired orchestration modules (`WorktreeManager`, `AgentRegistry`, `ForkAgent`, `CoordinatorMode`, `SwarmMailbox`, `SharedTaskGraph`, `SharedArtifactManager`) into a production parallel agent system.

### Out-of-Scope
- External Marketplace/MCP/Skill/Canvas/Cloud Space infrastructure (`E14`).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `ARCH-P0-07`, `AUD-P0-07`, `ARCH-P1-08` (redo DB) | `P0`/`P1` | `ShadowGit` runs whole-repo `git add -A` (`O(repo)`) and destructive `git reset --hard` + `git clean -fd` (destroying user untracked files); `CheckpointManager.redoStacks` (`L182`) lives in RAM only. | `packages/storage/src/shadow-git.ts:227-239, 407-426`; `packages/storage/src/checkpoint-manager.ts:165-182, 471-563` | `V3-E13-S01` |
| `AUD-P1-05` (edit/branch), `ARCH-P1-08`, `04-§3.6` (turn rail) | `P1` | Orphaned turn-dot rail (`ConversationTurnRail`) disconnected from checkpoints; missing 1-click *Restore both / Code only / Fork / Edit & Resubmit* on turn dots and user turn hover menu. | `apps/desktop/src/components/ConversationTurnRail.tsx:43-78`; `apps/desktop/src/components/AgentChatPane.tsx:416-581` | `V3-E13-S02` |
| `ARCH-P0-06`, `ARCH-P1-07` (worktrees) | `P0`/`P1` | `spawn_subagent` runs synchronously in parent `workspaceDir` (no `isolation: "worktree"` or `run_in_background`); `sessionWorktrees` map lost on restart; `POST /api/sessions` silently swallows `worktree add` failures; fresh worktrees lack `node_modules` setup. | `packages/tools/src/builtin/spawn-subagent.ts:1-47`; `packages/cli/src/index.ts:909-941`; `packages/orchestration/src/worktree-manager.ts:117, 169-198`; `packages/gateway/src/server.ts:518, 1669-1671` | `V3-E13-S03` |
| `AUD-P1-03` (`AgentRegistry`), `ARCH-P1-07`, `ARCH-P2-02` | `P1`/`P2` | `SubagentOrchestrator` ignores `.agent.md` roles/models/tools, shares parent `ToolRegistry` executor, and lacks `CacheSafeParams` `ForkAgent` sharing; missing two-model `planModelId`/`actModelId` (`opusplan`) routing. | `packages/orchestration/src/subagent-orchestrator.ts:665-697`; `packages/extensibility/src/agent-registry.ts:1-359`; `packages/orchestration/src/fork-agent.ts:1-200`; `packages/core/src/model-registry.ts` | `V3-E13-S04` |
| `AUD-P2-02`, `AUD-P1-03` (coord) | `P2` | `CoordinatorMode`, `SwarmMailbox`, `SharedTaskGraph`, and `SharedArtifactManager` instantiated in part or untested end-to-end with zero Desktop Inbox/DAG integration. | `packages/orchestration/src/coordinator.ts:1-442`; `mailbox.ts`; `task-graph.ts`; `packages/core/src/shared-artifacts.ts:1-273`; `packages/cli/src/index.ts:943-949` | `V3-E13-S05` |

---

## 3. Atomic Stories

### `V3-E13-S01`: Non-Destructive Content-Addressed `FileHistory` & SQLite `checkpoint_redo_stack`
- **User Story:** As a user rewinding an AI turn, I want Braid to revert only the files modified by the agent while leaving my untracked scratch files untouched, complete in `<100ms` even in giant repos, and keep Redo working across daemon restarts.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `ARCH-P0-07`, `AUD-P0-07`, `ARCH-P1-08`
- **Dependencies:** `V3-E01-S02`, `V3-E03-S02`
- **Exact Files Touched:**
  - `packages/storage/src/file-history.ts` `[NEW]`
  - `packages/storage/src/shadow-git.ts` `[EXISTING]`
  - `packages/storage/src/checkpoint-manager.ts` `[EXISTING]`
  - `packages/storage/src/sqlite-store.ts` `[EXISTING]`
  - `packages/storage/src/index.ts` `[EXISTING]`
  - `packages/tools/src/builtin/write.ts` `[EXISTING]`
  - `packages/tools/src/builtin/edit.ts` `[NEW in V3-E11-S04]`
  - `packages/tools/src/builtin/hashline-edit.ts` `[EXISTING]`
  - `packages/tools/src/builtin/bash.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `packages/storage/src/file-history.ts`: store content-addressed pre-edit backups (`~/.harness/file-history/<sessionId>/<sha256>@v<N>`) plus explicit `{ existed: boolean, preHash?, postHash? }` manifests per `(sessionId, turnId, path)`.
  2. Hook `FileHistory.recordBeforeEdit(sessionId, turnId, resolvedPath)` into `write`, `edit`, and `hashline_edit` before mutation, plus lightweight changed-file stat tracking for `bash` commands (eliminating `O(repo)` `git add -A` and **removing destructive `git reset --hard` + `git clean -fd`** from `shadow-git.ts:407-426`!).
  3. Update `CheckpointManager` (`checkpoint-manager.ts:182`) to persist `checkpoint_redo_stack` in `SqliteStore`, restore/delete **only** manifest-recorded agent-touched files on rewind/redo, and invalidate `FileTime` for every restored path.
- **Pitfalls & Invariants:** Preserve safety pre-rewind backup of current state before restoring so accidental rewinds are 100% redo-recoverable across restarts.
- **Testable Acceptance Criteria:**
  - Creating untracked `user-notes.txt`, letting the agent edit `src/a.ts` & create `src/b.ts`, and calling `rewind("both")` reverts `src/a.ts`, removes `src/b.ts`, and leaves `user-notes.txt` 100% intact.
  - Restarting `CheckpointManager` (new instance against same SQLite DB) preserves Redo capability.
  - Rewinding in a 10,000-file mock workspace completes in `< 100ms` (`O(touched files)`).
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/storage packages/tools`

### `V3-E13-S02`: Hover-Revealed Turn-Dot Time-Travel Popover & User Message *Edit & Resubmit / Fork*
- **User Story:** As a Desktop user, I want hovering/clicking a turn dot or user message to let me jump to that turn, restore code & chat, restore code only, fork a branch, or edit and resubmit a previous prompt cleanly.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `AUD-P1-05`, `ARCH-P1-08`, `04-§3.6`
- **Dependencies:** `V3-E13-S01`, `V3-E05-S02`, `V3-E09-S03`
- **Exact Files Touched:**
  - `apps/desktop/src/components/ConversationTurnRail.tsx` `[EXISTING]`
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW in V3-E05-S02]`
  - `apps/desktop/src/components/AgentChatPane.tsx` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
  - `apps/desktop/src/lib/daemon-client.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Reposition `ConversationTurnRail` (`ConversationTurnRail.tsx:43-78`) into a hover-revealed minimap inside the right gutter of the `760px` transcript column (`turns.length >= 4` only, fixing the orphaned x≈466 rail!).
  2. Attach each `TurnBlock` and turn dot to its `checkpointId`, opening a compact action popover: *Scroll to turn*, *Restore code & chat*, *Restore code only*, *Fork thread from here*, and *Edit & resubmit* (rewinds to pre-turn checkpoint, reloads `TurnBlock[]`, and pre-fills `SmartComposer` with original prompt text + attachments).
  3. Add matching *Edit & resubmit* / *Copy* / *Restore* hover actions on `UserTurn` inside `TurnBlock.tsx`.
- **Pitfalls & Invariants:** Guard against `checkpointLoadSeqRef` race conditions when rapidly triggering back-to-back restores (`App.tsx`).
- **Testable Acceptance Criteria:**
  - *Edit & resubmit* on Turn 2 rewinds session cleanly to pre-Turn-2 state, updates visible turns immediately, and populates `SmartComposer`.
  - *Fork thread from here* creates a populated branched thread at Turn `k` with identical `TurnItem[]` and switches cleanly to it.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E13-S03`: Worktree-Isolated & Async Background `spawn_subagent`, SQLite Worktree Recovery & Dependency Setup
- **User Story:** As a developer delegating parallel implementation subagents, I want mutating subagents to execute in isolated Git worktrees (with `node_modules` / setup ready), optionally run in background waking the parent on completion, and survive daemon restarts.
- **Severity & Size:** `P0`/`P1` | `M`
- **Source Gap IDs:** `ARCH-P0-06`, `ARCH-P1-07`
- **Dependencies:** `V3-E01-S02`, `V3-E06-S04`
- **Exact Files Touched:**
  - `packages/tools/src/builtin/spawn-subagent.ts` `[EXISTING]`
  - `packages/orchestration/src/subagent-orchestrator.ts` `[EXISTING]`
  - `packages/orchestration/src/worktree-manager.ts` `[EXISTING]`
  - `packages/storage/src/sqlite-store.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Add `isolation?: "inherit" | "worktree"` (defaulting mutating roles to `"worktree"` inside git repos, read-only explorers to `"inherit"`) and `run_in_background?: boolean` to `spawn_subagent`.
  2. Persist `session_worktrees` in `SqliteStore` so `WorktreeManager` (`worktree-manager.ts:117, 169-198`) and `/api/sessions/:id/worktree/diff|merge` (`server.ts:518`) recover cleanly across daemon restarts; stop silently swallowing `git worktree add` failures in `POST /api/sessions` (`server.ts:1669-1671`) — return explicit `500`/`400` error instead of mutating main repo!
  3. Add automatic compatible `node_modules` symlink (or `.harness/worktree-setup.sh` opt-in bootstrap) inside `WorktreeManager.create()` so `bun test` and `tsc` run in fresh worktrees immediately.
  4. Wire `SubagentOrchestrator` into `TaskRegistry` (`kind: "subagent"`) + `NotificationQueue` (`onTaskNotification` in `cli/index.ts:909-915`) so `run_in_background: true` returns `{ taskId, childSessionId }` and drains `<task-notification>` back into the parent session.
- **Pitfalls & Invariants:** Never auto-merge worktrees silently on conflict; surface structured merge conflict diff back to parent / Desktop Review inspector.
- **Testable Acceptance Criteria:**
  - Three parallel `spawn_subagent({ isolation: "worktree" })` calls modify overlapping paths in separate worktrees with 0 parent workspace conflicts.
  - Background subagent finishes and wakes parent via `<task-notification>` linked by `parentItemId`.
  - Restarting `GatewayServer` still serves `GET /api/sessions/:id/worktree/diff` cleanly; failed `git worktree add` fails closed with HTTP `4xx/5xx`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/orchestration packages/tools packages/gateway packages/storage`

### `V3-E13-S04`: Wire `AgentRegistry` (`.agent.md` Personas, Tool Allowlists, `CacheSafeParams` Fork) & Two-Model Plan/Act Routing
- **User Story:** As a user defining `.harness/agents/*.agent.md` roles (e.g., `explorer`, `reviewer`, `implementer`) or pairing a frontier planner with a fast local executor, I want subagents and Plan/Act transitions to honor persona prompts, tool allowlists, KV-cache forks, and dual-model routing.
- **Severity & Size:** `P1`/`P2` | `M`
- **Source Gap IDs:** `AUD-P1-03` (`AgentRegistry`), `ARCH-P1-07`, `ARCH-P2-02`
- **Dependencies:** `V3-E13-S03`, `V3-E11-S01`
- **Exact Files Touched:**
  - `packages/orchestration/src/subagent-orchestrator.ts` `[EXISTING]`
  - `packages/orchestration/src/fork-agent.ts` `[EXISTING]`
  - `packages/extensibility/src/agent-registry.ts` `[EXISTING]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/core/src/model-registry.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Wire `AgentRegistry` into `SubagentOrchestrator.executeChild()` (`subagent-orchestrator.ts:665-697`): look up `request.role` in discovered `.agent.md` personas (project `.harness/agents/` -> user `~/.harness/agents/` -> plugin agents, respecting `TrustPolicy` 3P stripping), applying custom `systemPrompt`, `model`, `effort`, and `tools` / `disallowedTools` allowlists.
  2. Give every child subagent an isolated scoped `ToolRegistry` & `StreamingToolExecutor` view (preventing shared parent executor lock/event races) and route `fork: true` through `ForkAgent` (`CacheSafeParams`) sharing the parent's KV-cache prefix cleanly.
  3. Add optional two-model routing (`planModelId`, `actModelId`, e.g., frontier reasoner in `plan` mode + fast/local model in `act` mode with manual/config toggle) inside `SessionRuntimeState` & `ModelRegistry` (`ARCH-P2-02`).
- **Pitfalls & Invariants:** Subagent permissions must NEVER escalate beyond the parent session's `approvalMode` (`<= parentPermissions`, fail closed).
- **Testable Acceptance Criteria:**
  - `.harness/agents/explorer.agent.md` declaring `tools: [read, grep, glob]` restricts the spawned child strictly to those tools and honors its custom model/prompt.
  - Setting `planModelId` vs `actModelId` switches effective model cleanly across `/plan` ↔ `/act` without affecting sibling sessions.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/orchestration packages/extensibility packages/core`

### `V3-E13-S05`: Activate `CoordinatorMode`, `SwarmMailbox`, `SharedTaskGraph` & `SharedArtifactManager` + Desktop Inbox View
- **User Story:** As a user running complex multi-file refactors, I want an opt-in multi-worker coordinator swarm mode with a task dependency DAG, inter-worker file locks/mailboxes, shared artifacts, and live visibility in Desktop's Inbox.
- **Severity & Size:** `P2` | `M`
- **Source Gap IDs:** `AUD-P2-02`
- **Dependencies:** `V3-E13-S03`, `V3-E13-S04`, `V3-E09-S02`
- **Exact Files Touched:**
  - `packages/orchestration/src/coordinator.ts` `[EXISTING]`
  - `packages/orchestration/src/mailbox.ts` `[EXISTING]`
  - `packages/orchestration/src/task-graph.ts` `[EXISTING]`
  - `packages/orchestration/src/file-lock.ts` `[EXISTING]`
  - `packages/core/src/shared-artifacts.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `apps/desktop/src/components/AgentInboxView.tsx` `[EXISTING]`
  - `apps/desktop/src/components/Sidebar.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Wire `WorktreeManager`, `SwarmMailbox`, `SharedTaskGraph`, `FileLockManager`, and `SharedArtifactManager` into `CoordinatorMode` inside `createRuntime()` (`cli/index.ts:943-949`).
  2. Expose coordinator slash/tool controls (`/swarm`, `swarm_task_*` / `swarm_message`) and `GET /api/swarms` + WS `swarm.*` status updates on `GatewayServer`.
  3. Surface active swarm worker progress, task graph completion counts, and shared artifacts inside `AgentInboxView` / `Sidebar` Inbox & Inspector Artifacts tab (`E09-S02`).
- **Pitfalls & Invariants:** Cap maximum concurrent swarm workers via `LaneScheduler` / explicit semaphore (`<= 4` by default) so local machines/rate limits aren't overwhelmed.
- **Testable Acceptance Criteria:**
  - 2-worker coordinator integration test decomposes a 2-node DAG, acquires worktrees, exchanges a mailbox message, publishes a `SharedArtifact`, and streams updates over `/api/swarms`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/orchestration packages/core packages/gateway`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

---

## 5. Epic Exit Gate Checklist
- [ ] Pre-edit `FileHistory` replaces destructive `git clean -fd`; untracked user files stay 100% untouched on rewind; Redo persists in SQLite.
- [ ] Hover-revealed Turn-Dot popover supports *Restore*, *Fork*, and *Edit & Resubmit*.
- [ ] `spawn_subagent` isolates mutating roles in persisted worktrees (w/ dep setup) and supports wake-on-complete background runs.
- [ ] `.agent.md` personas, `CacheSafeParams` fork, two-model Plan/Act routing, and `CoordinatorMode` swarm primitives are wired end-to-end.

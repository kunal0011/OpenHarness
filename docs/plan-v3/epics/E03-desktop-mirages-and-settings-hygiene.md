# Epic E03 — Desktop Surface Mirages & Settings/Web Hygiene

> **Phase:** Phase 0 — Correctness, Security & Mirage Elimination  
> **Priorities Covered:** `P0`, `P1`, `P2`  
> **Story Count:** 4 (`V3-E03-S01` .. `V3-E03-S04`)  
> **Estimated Effort:** 1× `M`, 2× `S`, 1× `XS`  
> **Prerequisites:** `E01` (`SessionRuntimeRegistry`, `FileTime` invalidation), `E02` (`X-Harness-UI-Cap` token wiring)  
> **Exit Gate:** `DiffViewer` Code Editor "Save File" persists edits to disk with `FileTime` invalidation; `RewindDrawer` Rewind refreshes live chat messages cleanly, and Redo & Fork hit real Gateway endpoints; zero dead toggles remain in `WorkbenchSettings`/`SettingsView`; dead `TerminalPane.tsx` is deleted; `apps/web` `"Tauri v2"` copy drift is corrected.

---

## 1. Objective & Out-of-Scope

### Objective
Eliminate every remaining Desktop UI mirage and minor dead-code / copy-drift defect before rewriting the streaming protocol (`E04`–`E05`) and UI chrome (`E08`–`E09`), ensuring every visible control on screen is 100% honest and wired end-to-end.

### Out-of-Scope
- Replacing `ShadowGit` whole-repo resets with `FileHistory` (`E13-S01`) or moving Rewind into Turn Dots (`E13-S02`).
- Restructuring `SettingsView` layout into the 9-section v2 window (`E09-S04`).
- Implementing `environment: "cloud"` `SpaceSandboxSession` (`E14-S05` — note: `E03` leaves `"Cloud"` clearly marked unavailable/disabled if unconfigured ahead of `E14-S05`).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `AUD-P0-07` (Mirage #5, #6) | `P0` | `DiffViewer` → Code Editor → **Save File** only mutates React `diffs` state (`App.tsx:2793-2801`) and never calls `client.writeFsFile(...)`; WS `diff.hunk_resolve` (`server.ts:4024-4066`) emits an event without applying hunk changes. | `apps/desktop/src/components/DiffViewer.tsx:260-266`; `apps/desktop/src/App.tsx:2793-2801`; `packages/gateway/src/server.ts:4024-4066` | `V3-E03-S01` |
| `AUD-P0-07`, `ARCH-P0-07` (Mirages #2–#4) | `P0` | `RewindDrawer` **Fork** creates an empty blank session with a fake toast; **Redo** calls `handleRewind(latest.id)`; Rewind never reloads visible chat messages; Gateway lacks `/api/sessions/:id/redo` & `/fork` HTTP endpoints. | `apps/desktop/src/components/RewindDrawer.tsx:31-39, 73-86`; `apps/desktop/src/App.tsx:1898-1919, 2871-2876`; `packages/storage/src/checkpoint-manager.ts:471-636`; `packages/gateway/src/server.ts:2235-2270` | `V3-E03-S02` |
| `AUD-P1-06` (Mirages #8–#11) | `P1` | Dead `WorkbenchSettings` knobs (`autoSaveFiles`, `confirmBeforeExit`, `ollamaHost`, `autoCheckpoints`) saved to `localStorage` only without reaching Electron main/daemon or Gateway. | `apps/desktop/src/lib/settings-store.ts:28-56, 137`; `apps/desktop/src/components/SettingsView.tsx:549, 840, 1068`; `apps/desktop/electron/daemon-supervisor.ts:342-350`; `packages/gateway/src/server.ts:1126, 1158` | `V3-E03-S03` |
| `03-G19`, `AUD-P2-04` (Mirage #12 + minor copy) | `P2` | `TerminalPane.tsx` (`L1-55`) is unreferenced dead code; `apps/web` `DownloadHero.tsx:104` falsely advertises *"Tauri v2 Desktop shell"* instead of Electron 35; `"Cloud"` selector lacks unavailability badge prior to `E14`. | `apps/desktop/src/components/TerminalPane.tsx:1-55`; `apps/web/src/components/DownloadHero.tsx:104`; `apps/desktop/src/components/Sidebar.tsx:113, 242-246` | `V3-E03-S04` |

---

## 3. Technical Architecture & Contracts

### 3.1 Missing Gateway Checkpoint Endpoints (`packages/gateway/src/server.ts`)
- `POST /api/sessions/:id/redo` -> calls `checkpointManager.redoRewind(sessionId, mode)`, returns `{ ok, checkpointId, restoredMode, headEntryId, restoredFiles[] }` and emits `session.rewound` (`direction: "redo"`).
- `POST /api/sessions/:id/fork` `{ checkpointId, title? }` -> calls `checkpointManager.forkFromCheckpoint(sessionId, checkpointId, title)`, returns `{ session, checkpoint }` (`201 Created`), copying transcript branch + metadata cleanly.

### 3.2 `DiffViewer` Save Flow & Hunk Resolution Consistency
- Clicking **Save File** in `DiffViewer` invokes `client.writeFsFile(activeSessionId, path, editorDraft)` -> `POST /api/fs/write` (updating disk in the session's resolved `workspaceDir`, refreshing diff state via `GET /api/sessions/:id/worktree/diff` or `git diff`, invalidating `FileTime`, and surfacing inline error toast if write fails).
- Remove dead/misleading WS `diff.hunk_resolve` no-op handler (or forward it cleanly through the exact same `applyDiffHunkResolution` service used by `POST /api/diff/apply-resolution`).

---

## 4. Atomic Stories

### `V3-E03-S01`: Wire `DiffViewer` "Save File" to Disk & Unify `diff.hunk_resolve`
- **User Story:** As a user editing a file inside the Desktop DiffViewer's Code Editor tab, I want clicking "Save File" to actually write my changes to disk so edits persist across reloads and agent turns.
- **Severity & Size:** `P0` | `S`
- **Source Gap IDs:** `AUD-P0-07`
- **Dependencies:** `V3-E01-S02`
- **Exact Files Touched:**
  - `apps/desktop/src/components/DiffViewer.tsx` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
  - `apps/desktop/src/lib/daemon-client.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Wire `handleSaveFileEdit` in `apps/desktop/src/App.tsx:2793-2801` to await `client.writeFsFile(path, content, activeSessionId)` (`POST /api/fs/write`), re-fetch updated diff hunks, and surface errors cleanly on failure instead of mutating local React state silently.
  2. Ensure `POST /api/fs/write` in `packages/gateway/src/server.ts` resolves `session.workspaceDir` (supporting worktree threads!) and invalidates `FileTime`.
  3. Route WS `diff.hunk_resolve` (`packages/gateway/src/server.ts:4024-4066`) through the shared disk-applying `applyHunkResolution` helper rather than emitting a fake `diff.hunk_resolved` event with zero disk side effect.
- **Pitfalls & Invariants:** Ensure dirty indicator in `DiffViewer` clears only after HTTP 200 confirmation; keep worktree session path resolution strict (`V3-E01-S02`).
- **Testable Acceptance Criteria:**
  - Editing a file in `DiffViewer` Code Editor and clicking "Save File" writes the exact buffer to disk in the active session's workspace (`fs.readFile` matches) and persists across reload.
  - Failed disk write (read-only path / permission error) surfaces an error banner/toast and keeps dirty state.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/gateway`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E03-S02`: Add Gateway `/redo` & `/fork` Routes and Fix Desktop Rewind Transcript Sync
- **User Story:** As a user rewinding, redoing, or branching a conversation in Desktop, I want my visible chat transcript to update immediately on Rewind, Redo to restore the forward checkpoint, and Fork to create a real branched session with full history.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `AUD-P0-07`, `ARCH-P0-07`
- **Dependencies:** `V3-E01-S02`
- **Exact Files Touched:**
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/storage/src/checkpoint-manager.ts` `[EXISTING]`
  - `apps/desktop/src/lib/daemon-client.ts` `[EXISTING]`
  - `apps/desktop/src/components/RewindDrawer.tsx` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Add `POST /api/sessions/:id/redo` (calling `checkpointManager.redoRewind`) and `POST /api/sessions/:id/fork` (calling `checkpointManager.forkFromCheckpoint`) in `packages/gateway/src/server.ts` near `L2235-2270`.
  2. Add `redoCheckpoint(sessionId, mode)` and `forkCheckpoint(sessionId, checkpointId)` to `apps/desktop/src/lib/daemon-client.ts`.
  3. Update `handleRewind`, `handleRedo`, `handleForkFromCheckpoint`, and `case "session.rewound"` in `apps/desktop/src/App.tsx:1898-1919, 2871-2876, 915-922`:
     - Reload `client.getSessionMessages(activeSessionId)` and diffs/checkpoints cleanly after every rewind/redo.
     - Wire `handleForkFromCheckpoint` to `POST /api/sessions/:id/fork` and switch active selection to the newly returned branched session (no fake empty session + fake toast!).
- **Pitfalls & Invariants:** Guard async message reloads against rapid checkpoint clicks using `checkpointLoadSeqRef` / sequence counter (`App.tsx` invariant from `4c037ca`).
- **Testable Acceptance Criteria:**
  - Gateway integration test verifies `POST /api/sessions/:id/fork` creates a new session containing turns up to `checkpointId` and `POST /api/sessions/:id/redo` reverses a prior rewind.
  - Desktop `handleRewind` refreshes rendered messages immediately without manual reload; `handleForkFromCheckpoint` opens a populated branched session.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/gateway packages/storage`
  - `bun run --cwd apps/desktop typecheck`

### `V3-E03-S03`: Wire or Remove All Dead `WorkbenchSettings` Knobs (`ollamaHost`, `autoCheckpoints`, `autoSaveFiles`, `confirmBeforeExit`)
- **User Story:** As a user configuring Braid Desktop Settings, I want every visible setting toggle and text field (`OLLAMA_HOST`, `autoCheckpoints`, `autoSaveFiles`, `confirmBeforeExit`) to either genuinely take effect or be removed cleanly.
- **Severity & Size:** `P1` | `S`
- **Source Gap IDs:** `AUD-P1-06`
- **Dependencies:** `V3-E02-S03`
- **Exact Files Touched:**
  - `apps/desktop/src/lib/settings-store.ts` `[EXISTING]`
  - `apps/desktop/src/components/SettingsView.tsx` `[EXISTING]`
  - `apps/desktop/src/components/DiffViewer.tsx` `[EXISTING]`
  - `apps/desktop/electron/main.ts` `[EXISTING]`
  - `apps/desktop/electron/preload.ts` `[EXISTING]`
  - `apps/desktop/electron/daemon-supervisor.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Wire `ollamaHost`: pass updated `ollamaHost` over Electron IPC (`settings:updateOllamaHost`) to `DaemonSupervisor` (`OLLAMA_HOST` env / `POST /api/models/ollama-host` `UI-Cap`-gated) and call `modelRegistry.refreshOllamaModels(host)` live without killing active sessions.
  2. Wire `autoCheckpoints`: pass `autoCheckpoints` preference in session/turn metadata or `POST /api/settings` so `GatewayServer.dispatchTurn` (`server.ts:1126, 1158`) skips automatic turn checkpointing when disabled.
  3. Wire `confirmBeforeExit`: add a visible toggle in `SettingsView` General section and bind `BrowserWindow.on("close")` (when a turn is active or toggle enabled) via Electron IPC.
  4. Wire `autoSaveFiles` (debounced 800ms auto-save in `DiffViewer` Code Editor when enabled) **or** remove the dead toggle if Code Editor prefers explicit Ctrl/Cmd+S (explicitly wire debounced auto-save so existing UI toggle works honestly).
- **Pitfalls & Invariants:** Validate `ollamaHost` URLs strictly (HTTP/HTTPS only, reject non-URLs); apply `NO_PROXY=localhost,127.0.0.1` handling for loopback hosts.
- **Testable Acceptance Criteria:**
  - Changing `ollamaHost` in Settings updates `ModelRegistry`'s Ollama base URL cleanly.
  - Disabling `autoCheckpoints` prevents `GatewayServer.dispatchTurn` from emitting new automatic checkpoints.
  - Enabling `confirmBeforeExit` intercepts window close when active.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/gateway`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E03-S04`: Delete Dead `TerminalPane.tsx`, Badge `"Cloud"` Pre-Implementation, & Fix `apps/web` Electron Copy Drift
- **User Story:** As a user and maintainer, I want unreferenced dead UI components removed, incomplete Cloud options honestly badged until remote containers land (`E14`), and the launch website to accurately reflect the Electron 35 desktop app.
- **Severity & Size:** `P2` | `XS`
- **Source Gap IDs:** `03-G19`, `AUD-P2-04`, Mirage #7/#12
- **Dependencies:** None
- **Exact Files Touched:**
  - `apps/desktop/src/components/TerminalPane.tsx` `[DELETE]`
  - `apps/desktop/src/components/Sidebar.tsx` `[EXISTING]`
  - `apps/web/src/components/DownloadHero.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Delete unused `apps/desktop/src/components/TerminalPane.tsx` and verify zero imports reference it across `apps/desktop`.
  2. Until `E14-S05` wires `SpaceSandboxSession`, show an honest `"Cloud (requires cloud runtime)"` capability check in `Sidebar.tsx` (`POST /api/sessions` already enforces `503` once `E14-S05` lands; in `E03-S04` surface `/health` `capabilities.cloudSpaces` flag).
  3. Fix `apps/web/src/components/DownloadHero.tsx:104` copy from *"Tauri v2 Desktop shell"* to *"Electron 35 Desktop workbench"*.
- **Pitfalls & Invariants:** Keep `apps/desktop` relative asset paths (`./braid-logo.png`, `./harness-logo.png`) untouched (`AGENTS.md`).
- **Testable Acceptance Criteria:**
  - `rg TerminalPane apps/desktop` returns zero matches.
  - `rg -i "tauri" apps/web/src/components/DownloadHero.tsx` returns zero matches.
  - Both `apps/desktop` and `apps/web` typecheck and build cleanly.
- **Verification Commands:**
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`
  - `bun run --cwd apps/web typecheck && bun run --cwd apps/web build`

---

## 5. Epic Exit Gate Checklist
- [ ] `DiffViewer` Code Editor "Save File" persists to disk and updates `FileTime`.
- [ ] Rewind refreshes visible chat; Redo & Fork work end-to-end against `/api/sessions/:id/redo` and `/fork`.
- [ ] Zero dead fields remain in `WorkbenchSettings`.
- [ ] `TerminalPane.tsx` deleted; `apps/web` `"Tauri v2"` copy drift fixed.

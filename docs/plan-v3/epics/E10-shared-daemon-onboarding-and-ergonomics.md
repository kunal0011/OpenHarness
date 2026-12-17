# Epic E10 — Shared Local Daemon, Persisted Cron, Hot-Reload Secrets, Onboarding & Power-User Ergonomics

> **Phase:** Phase 4 — Shared Daemon, KV-Cache Efficiency & Small-Model Reliability  
> **Priorities Covered:** `P1`, `P2`  
> **Story Count:** 4 (`V3-E10-S01` .. `V3-E10-S04`)  
> **Estimated Effort:** 3× `M`, 1× `S`  
> **Prerequisites:** `E01` (`SessionRuntimeRegistry`), `E02` (`X-Harness-UI-Cap`), `E05` (unified WS `DaemonClient`)  
> **Exit Gate:** One local daemon publishes `0600` `~/.harness/daemon.json` and auto-attaches Desktop, `harness tui`, `harness ask`, and `harness acp` cleanly; `CronScheduler` survives restarts in SQLite; Electron Keychain API keys hot-reload into the live daemon without killing active sessions/jobs; Desktop Onboarding Wizard + `harness doctor` validate setup; custom `.harness/commands/*.md`, `~/.harness/keybindings.json`, and granular context/cache telemetry work across surfaces.

---

## 1. Objective & Out-of-Scope

### Objective
Eliminate the split-brain between Desktop Electron, `harness tui`, `harness acp`, and `harness ask` by unifying around one discoverable shared daemon, making secrets/cron resilient across restarts, giving new users zero-friction onboarding (`harness doctor` + GUI wizard), and empowering keyboard-first users with unified Markdown slash commands and customizable keybindings.

### Out-of-Scope
- Anthropic `cacheControl` & LLM compaction internals (`E11-S01`..`S02` — `E10-S04` renders the granular cache/context telemetry produced by `E11-S01`).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `ARCH-P1-01` (discovery part) | `P1` | Desktop `DaemonSupervisor`, `harness tui`, `harness ask`, and `harness acp` spawn separate disconnected runtimes without `~/.harness/daemon.json` discovery/attach. | `apps/desktop/electron/daemon-supervisor.ts:235, 328-417`; `packages/cli/src/index.ts:1379-1686` | `V3-E10-S01` |
| `AUD-P1-06` (cron part), `ARCH-P1-01` | `P1` | `CronScheduler` stores jobs only in an in-memory `Map` (`cron.ts:165-180`); every daemon restart wipes scheduled automations. | `packages/gateway/src/cron.ts:1-180`; `packages/gateway/src/server.ts:3294-3339`; `packages/storage/src/sqlite-store.ts` | `V3-E10-S02` |
| `AUD-P1-05` (hot-reload), `ARCH-P1-12` | `P1` | Saving an API key in Desktop `SettingsView` restarts `DaemonSupervisor` (`main.ts:563-566`), killing active turns; zero first-run Onboarding Wizard; no `harness doctor` CLI diagnostics. | `apps/desktop/electron/main.ts:555-570`; `electron/secret-vault.ts:27-35`; `apps/desktop/src/App.tsx`; `packages/cli/src/index.ts` | `V3-E10-S03` |
| `ARCH-P2-01` (telemetry UI part), `ARCH-P2-04` | `P2` | Desktop and CLI slash commands diverge; no `.harness/commands/*.md` custom commands; hardcoded non-customizable keybindings; no per-section context/cache telemetry breakdown UI. | `apps/desktop/src/components/SmartComposer.tsx:23-34, 392-400`; `apps/desktop/src/App.tsx:1463-1483`; `packages/channels/src/cli/commands.ts` | `V3-E10-S04` |

---

## 3. Atomic Stories

### `V3-E10-S01`: Shared `~/.harness/daemon.json` Lock/Discovery & CLI/ACP/Desktop Auto-Attach
- **User Story:** As a user running Desktop and CLI tools simultaneously, I want `harness tui`, `harness ask`, and `harness acp` to automatically attach to the already-running daemon so sessions, tasks, cron jobs, and approvals stay synchronized across all interfaces.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `ARCH-P1-01`
- **Dependencies:** `V3-E01-S01`, `V3-E05-S01`
- **Exact Files Touched:**
  - `packages/cli/src/daemon-discovery.ts` `[NEW]`
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `apps/desktop/electron/daemon-supervisor.ts` `[EXISTING]`
  - `packages/channels/src/acp/acp-adapter.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `packages/cli/src/daemon-discovery.ts`: atomically write (`O_CREAT | O_EXCL` staging + rename, `0600` perms) `~/.harness/daemon.json` containing `{ pid, port, uiCapToken?, daemonToken, startedAt, version }`. Verify live health (`GET /health` with `NO_PROXY=localhost,127.0.0.1`) before trusting an existing lockfile; purge stale lockfiles when PID is dead or `/health` fails.
  2. Update `DaemonSupervisor` (`apps/desktop/electron/daemon-supervisor.ts:235, 328-417`): attach to an already-healthy compatible daemon (verifying version compatibility) or bind `:18789` (fallback `:18790`) and publish `daemon.json`, removing cleanly on owned-daemon exit.
  3. Update `harness tui`, `harness ask --attach`, and `harness acp` (`packages/cli/src/index.ts:1379-1686`) to auto-attach via HTTP/WS to `daemon.json` when available, passing `--no-attach` for explicit standalone runs.
- **Pitfalls & Invariants:** Never expose `uiCapToken` in world-readable locations (`0600` strictly); respect `NO_PROXY=localhost,127.0.0.1` on loopback probes (`AGENTS.md`); handle Electron vs CLI daemon ownership cleanly (non-owning CLI detach never kills Electron's daemon!).
- **Testable Acceptance Criteria:**
  - Starting `harness gateway` creates `0600` `~/.harness/daemon.json`; running `harness tui` in a second shell attaches to the same PID/port and sees live sessions created from Desktop/HTTP.
  - Stale `daemon.json` pointing to a dead PID is cleanly replaced on next start.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/cli packages/channels`
  - `bun run --cwd apps/desktop typecheck`

### `V3-E10-S02`: SQLite Persistence for `CronScheduler` Automations
- **User Story:** As a user scheduling recurring automations, I want my cron jobs to persist in SQLite across daemon restarts and app updates without silently disappearing.
- **Severity & Size:** `P1` | `S`
- **Source Gap IDs:** `AUD-P1-06`, `ARCH-P1-01`
- **Dependencies:** `V3-E10-S01`, `V3-E06-S04`
- **Exact Files Touched:**
  - `packages/storage/src/sqlite-store.ts` `[EXISTING]`
  - `packages/gateway/src/cron.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Add `cron_jobs` table (`id, name, schedule, prompt, workspaceDir, sessionId, enabled, lastRunAt, nextRunAt, lastStatus, createdAt`) to `SqliteStore`.
  2. Hydrate `CronScheduler` (`packages/gateway/src/cron.ts`) from `SqliteStore` on daemon startup, persist creates/toggles/deletes/run-outcomes synchronously in SQLite, and record each cron run in `TaskRegistry` (`kind: "cron"`).
  3. Update `AutomationsView` APIs (`server.ts:3294-3339`) to return `lastRunAt`, `nextRunAt`, and `lastStatus`.
- **Pitfalls & Invariants:** Compute `nextRunAt` without double-firing missed schedules on restart (skip missed windows or trigger once if `catchUp: true`, default `false`).
- **Testable Acceptance Criteria:**
  - Creating a cron job via `POST /api/cron`, destroying `CronScheduler`, and instantiating a new `CronScheduler` against the same `SqliteStore` restores the exact enabled job and schedules its next run.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/storage packages/gateway`

### `V3-E10-S03`: Hot-Reload Electron Keychain Secrets, Onboarding Wizard & `harness doctor`
- **User Story:** As a first-time or multi-provider user, I want a guided onboarding flow that checks Ollama/cloud credentials with a "Test Connection" button, a `harness doctor` CLI health command, and zero interruption to running turns when updating API keys in Settings.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `AUD-P1-05`, `ARCH-P1-12`
- **Dependencies:** `V3-E10-S01`, `V3-E02-S03`, `V3-E03-S03`
- **Exact Files Touched:**
  - `apps/desktop/electron/secret-vault.ts` `[EXISTING]`
  - `apps/desktop/electron/main.ts` `[EXISTING]`
  - `apps/desktop/electron/daemon-supervisor.ts` `[EXISTING]`
  - `packages/core/src/model-registry.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `apps/desktop/src/components/OnboardingModal.tsx` `[NEW]`
  - `apps/desktop/src/components/SettingsView.tsx` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Add `POST /api/secrets/reload` (`X-Harness-UI-Cap`-gated) or secure Electron IPC → daemon env update so saving keys in `secret-vault.ts` (`main.ts:555-570`) refreshes `ModelRegistry` providers/credentials (including AWS Bedrock credential slots missing in `secret-vault.ts:27-35`!) **live without restarting the daemon**! Remove the destructive `daemonSupervisor.restart()` on key save.
  2. Build `OnboardingModal.tsx` triggered once on first run when zero providers are ready (workspace folder picker, Anthropic/OpenAI/Gemini/Ollama cards with inline **"Test Connection"** hitting `/api/models/test`, skipping cleanly if Ollama or env vars are already active).
  3. Add `GET /api/health/diagnostics` + `harness doctor` CLI command reporting Bun version, `rg` binary availability, Seatbelt/`bwrap` sandbox readiness, Ollama status + loaded model contexts, Keychain/env provider keys (masked), MCP server connectivity, SQLite WAL status, and `daemon.json` lock state.
- **Pitfalls & Invariants:** Never log or return plaintext API keys/secrets from `/api/secrets/reload`, `/api/health/diagnostics`, or `harness doctor`—report presence (`configured: true`) and masked last-4 chars only.
- **Testable Acceptance Criteria:**
  - Saving a new provider API key in Desktop updates `ModelRegistry` availability immediately while a concurrent SSE/WS session continues uninterrupted (PID unchanged).
  - `harness doctor --json` reports structured diagnostics for Bun, `rg`, sandbox, Ollama, SQLite, and providers.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core packages/gateway packages/cli`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E10-S04`: Unified Slash Commands (`.harness/commands/*.md`), Custom `~/.harness/keybindings.json` & Granular Context Telemetry
- **User Story:** As a power user, I want shared `.harness/commands/*.md` slash commands across Desktop and TUI, customizable keyboard shortcuts in `~/.harness/keybindings.json`, and a granular token/cache breakdown tooltip in the composer.
- **Severity & Size:** `P2` | `M`
- **Source Gap IDs:** `ARCH-P2-01` (UI telemetry), `ARCH-P2-04`
- **Dependencies:** `V3-E09-S03`, `V3-E09-S04`
- **Exact Files Touched:**
  - `packages/core/src/slash-commands.ts` `[NEW]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/channels/src/cli/commands.ts` `[EXISTING]`
  - `apps/desktop/src/lib/keybindings.ts` `[NEW]`
  - `apps/desktop/src/components/SmartComposer.tsx` `[EXISTING]`
  - `apps/desktop/src/components/CommandPalette.tsx` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `packages/core/src/slash-commands.ts` unifying built-in commands (`/help`, `/compact`, `/handoff`, `/fork`, `/rewind`, `/redo`, `/doctor`, `/init`, `/cost`, `/mode`, `/model`, `/plan`, `/tasks`) and user-defined `.harness/commands/*.md` + `~/.harness/commands/*.md` (`$ARGUMENTS` interpolation + frontmatter metadata), exposed via `GET /api/commands` to both Desktop `SmartComposer` and CLI TUI.
  2. Create `apps/desktop/src/lib/keybindings.ts` loading + hot-reloading `~/.harness/keybindings.json` (fetched/watched via Gateway/Electron IPC) with conflict detection warnings, default `Shift+Tab` Access-mode cycling, `Esc` turn cancel/interrupt, and live reflection inside `CommandPalette` shortcut hints.
  3. Upgrade `SmartComposer` context-ring popover (`SmartComposer.tsx:392-400`) to display per-section context breakdown (`system`, `tools`, `memory`, `history`, `cacheReadTokens`, `cacheWriteTokens`, cache hit %, plus one-click *"Compact now"*).
- **Pitfalls & Invariants:** Validate `keybindings.json` chords safely and fall back to defaults per invalid binding without crashing the desktop hotkey listener.
- **Testable Acceptance Criteria:**
  - Adding `.harness/commands/review-pr.md` surfaces `/review-pr` in both `GET /api/commands`, Desktop `/` autocomplete, and Ink TUI.
  - Overriding `"toggle_terminal": "Mod+Shift+T"` in `~/.harness/keybindings.json` updates both shortcut dispatch and `⌘K` badge text.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core packages/channels apps/desktop`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

---

## 5. Epic Exit Gate Checklist
- [ ] Single local daemon shares `~/.harness/daemon.json` across Desktop, `harness tui`, `harness ask`, and `harness acp`.
- [ ] `CronScheduler` jobs survive daemon restarts in SQLite.
- [ ] Updating API keys hot-reloads into `ModelRegistry` cleanly without restarting daemon; Onboarding Wizard & `harness doctor` pass.
- [ ] `.harness/commands/*.md`, `~/.harness/keybindings.json`, and granular context/cache telemetry work cleanly.

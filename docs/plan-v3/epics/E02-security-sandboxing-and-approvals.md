# Epic E02 — Security Boundaries, Sandboxing & Approval Integrity

> **Phase:** Phase 0 — Correctness, Security & Mirage Elimination  
> **Priorities Covered:** `P0`, `P1`  
> **Story Count:** 5 (`V3-E02-S01` .. `V3-E02-S05`)  
> **Estimated Effort:** 4× `M`, 1× `S`  
> **Prerequisites:** `E01` (`SessionRuntimeRegistry` provides per-session approval posture & denial counters)  
> **Exit Gate:** Built-in FS tools fail closed on `.env*`, `~/.ssh`, `.git/hooks`, and outside-workspace traversal; macOS Seatbelt runs `bun --version` / `git status` cleanly while blocking writes to `.git/hooks` & `.harness`; `/ws/pty` leaks zero API keys; config/marketplace mutation endpoints reject un-tokened subprocess requests with `403`; single-UUID FIFO permissions persist scoped `allow_session` / prefix grants and run `TwoStageXmlSafetyClassifier` + SQLite `audit_log`.

---

## 1. Objective & Out-of-Scope

### Objective
Enforce defense-in-depth fail-closed security across filesystem tools, macOS Seatbelt / Linux Bubblewrap sandboxes, Gateway PTY/mutation endpoints, single-UUID interactive approvals, LLM prompt-injection classification, and persistent audit logging.

### Out-of-Scope
- Process-group kill & background `ProcessManager` (`E06`).
- Persistent `PtyHost` architecture (`E07`).
- Inline `ApprovalCard` transcript UI redesign (`E05`, `E09` — `E02` fixes the protocol, FIFO queue, and `ApprovalModal` wiring first).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `AUD-P0-04`, `ARCH-P0-10` | `P0` | `read` (`permission: "allow"`), `write`, `hashline_edit`, `glob`, and `grep` perform no realpath workspace containment or `.env`/`~/.ssh`/`~/.aws`/`.npmrc` secret protection; `PROTECTED_PATH_PATTERN` omits secrets. | `packages/tools/src/builtin/read.ts:35-55`; `write.ts`; `hashline-edit.ts`; `glob.ts`; `grep.ts`; `packages/sandbox/src/permission-engine.ts:288-363` | `V3-E02-S01` |
| `AUD-P0-03`, `03-G11` | `P0` | macOS `SeatbeltBackend` omits `/opt/homebrew`, `/usr/local`, `~/.bun`, `~/.nvm`, `~/.cargo`, `~/.pyenv` from `file-read*` (breaking Apple Silicon toolchains) while leaving `<workspace>/.git/hooks`, `.git/config`, and `.harness` writable; `bash` lacks per-command `sandbox: "escalate"`. | `packages/sandbox/src/backends/seatbelt.ts:64-105`; `packages/cli/src/index.ts:510-530, 575-605` | `V3-E02-S02` |
| `03-G3`, `AUD-P0-04`, `ARCH-P0-10` | `P0` | `/ws/pty` inherits full daemon `process.env` (leaking provider API keys & `HARNESS_DAEMON_TOKEN`); sandbox runner path skips `HARNESS_TOOL_SUBPROCESS=1`; subprocess guard relies on voluntary `X-Harness-Tool-Subprocess` HTTP header. | `packages/gateway/src/server.ts:2272-2289, 3640-3646`; `packages/tools/src/builtin/bash.ts:40, 104-122`; `packages/sandbox/src/backends/types.ts:46-69` | `V3-E02-S03` |
| `AUD-P0-02`, `03-G12` | `P0`/`P1` | Dual `UUID_1`/`UUID_2` permission emission race; duplicated fallback approval block in `AgentEngine`; single-slot `pendingPermission` modal overwrite + WS session filter blackout; dropped `scope` (`allow_session`); grants keyed only by `toolName` instead of `(sessionId, toolName, rulePattern)`. | `packages/tools/src/streaming-executor.ts:814-825`; `packages/cli/src/index.ts:1549-1566`; `packages/gateway/src/server.ts:1002-1044`; `packages/core/src/agent-engine.ts:1131-1242`; `packages/sandbox/src/permission-engine.ts:349-363`; `apps/desktop/src/App.tsx:436, 2946-2948`; `apps/desktop/src/lib/daemon-client.ts:752-761` | `V3-E02-S04` |
| `ARCH-P0-10`, `ARCH-P1-11` | `P0`/`P1` | `TwoStageXmlSafetyClassifier` unwired (`classifier_auto` = 10 regexes only); `classifier_auto` denies instead of falling back to `"ask"` on interactive UIs; no `<untrusted_external_content>` delimiters on `web_search`/MCP; SQLite `audit_log` never populated for tool calls. | `packages/cli/src/index.ts:685-697`; `packages/sandbox/src/safety-reviewer.ts:110-489`; `packages/sandbox/src/permission-engine.ts:641-677`; `packages/storage/src/sqlite-store.ts:239-267` | `V3-E02-S05` |

---

## 3. Technical Architecture & Contracts

### 3.1 `path-guard.ts` Classification Matrix (`packages/sandbox/src/path-guard.ts` `[NEW]`)

```ts
export type PathZone = "workspace" | "protected" | "outside_workspace";

export interface PathCheckResult {
  resolvedPath: string;
  zone: PathZone;
  reason?: string;
}
```

- Resolves symlinks via `fs.realpathSync` (for existing paths) or `path.join(fs.realpathSync(existingAncestor), remainingSegments)` for non-existent write targets—blocking symlink escapes inside workspace pointing to `~/.ssh` or `/etc/passwd`.
- `protected` patterns (configurable defaults, fail-closed):
  - Workspace internal: `.git/hooks/**`, `.git/config`, `.harness/**` (write blocked/asked; `.git/hooks` write always requires explicit confirm even in `full_auto` unless exempted).
  - Secret files: `**/.env`, `**/.env.*` (excluding `.env.example`/`.env.sample`), `~/.ssh/**`, `~/.aws/**`, `~/.gnupg/**`, `~/.npmrc`, `~/.pypirc`, `~/.netrc`, `**/id_rsa*`, `**/id_ed25519*`.
- Built-in FS tools (`read`, `write`, `hashline_edit`, `glob`, `grep`) check `evaluatePathAccess(zone, action)`:
  - `workspace` (non-protected): `read`/`glob`/`grep` allowed; writes follow session `approvalMode`.
  - `outside_workspace` or `protected`: **never** unconditional `"allow"` — returns `"ask"` on interactive channels (`"deny"` if `--non-interactive` or matches hard-deny secret rules).

### 3.2 Scoped Prefix Grants & UI Capability Token
- `PermissionGrant` schema in SQLite: `(id, sessionId, toolName, rulePattern, scope: 'allow_once' | 'allow_session' | 'allow_prefix' | 'allow_workspace', createdAt, expiresAt?)`.
- Command prefix matching parses argv (`["bun", "test", "*"]` -> matches `bun test packages/core`, rejects `bun test && rm -rf /` via AST shell check so compound `;`, `&&`, `||`, `|` operators cannot piggyback on a prefix grant!).
- **UI Capability Token (`X-Harness-UI-Cap`):** Gateway generates a separate secret `uiCapabilityToken` shared exclusively with trusted UI shells (Electron IPC / Ink TUI / authenticated `/ui`), NEVER exported in shell `env` or MCP child processes. Config, marketplace install/remove, secret reload, and `/api/mcp` mutation routes verify `X-Harness-UI-Cap` (returning `403 FORBIDDEN_SUBPROCESS` when missing).

---

## 4. Atomic Stories

### `V3-E02-S01`: Realpath `PathGuard` Workspace Containment & Secret-File Protection
- **User Story:** As a user running AI tools against a repo, I want file read/write/search tools to respect workspace boundaries and guard `.env` and `~/.ssh` credentials fail-closed.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `AUD-P0-04`, `ARCH-P0-10`
- **Dependencies:** `V3-E01-S01`
- **Exact Files Touched:**
  - `packages/sandbox/src/path-guard.ts` `[NEW]`
  - `packages/sandbox/src/permission-engine.ts` `[EXISTING]`
  - `packages/sandbox/src/index.ts` `[EXISTING]`
  - `packages/tools/src/builtin/read.ts` `[EXISTING]`
  - `packages/tools/src/builtin/write.ts` `[EXISTING]`
  - `packages/tools/src/builtin/hashline-edit.ts` `[EXISTING]`
  - `packages/tools/src/builtin/glob.ts` `[EXISTING]`
  - `packages/tools/src/builtin/grep.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `packages/sandbox/src/path-guard.ts` implementing `resolveSafeRealPath()` and `classifyPath(targetPath, workspaceDir)`.
  2. Update `PROTECTED_PATH_PATTERN` and add path-zone evaluation in `packages/sandbox/src/permission-engine.ts:288-363`.
  3. Wire `PathGuard` into pre-authorization hooks and execution guards of `read.ts`, `write.ts`, `hashline-edit.ts`, `glob.ts`, and `grep.ts` so `outside_workspace` and `protected` targets force `"ask"` (or `"deny"` when non-interactive), removing unconditional auto-allow on `read.ts`.
- **Pitfalls & Invariants:** Allow `.env.example` / `.env.template` reads inside workspace without triggering secret alarms; handle non-existent destination parent directories cleanly during `write`.
- **Testable Acceptance Criteria:**
  - Unit tests prove `read({ path: "../../.ssh/id_rsa" })`, `read({ path: ".env" })`, and symlink pointing outside `workspaceDir` trigger `"ask"`/`"deny"` even in `agent_auto` mode.
  - Reading `.env.example` inside workspace succeeds normally.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/sandbox packages/tools`

### `V3-E02-S02`: Fix macOS `SeatbeltBackend` Toolchains, `.git/hooks` Deny Carve-Outs & Per-Command `sandbox: "escalate"`
- **User Story:** As a macOS developer, I want sandboxed shell commands to run `bun`, `git`, and Homebrew binaries smoothly while blocking writes to `.git/hooks` and `.harness`, and prompting me if network or out-of-sandbox escalation is needed.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `AUD-P0-03`, `03-G11`
- **Dependencies:** `V3-E02-S01`
- **Exact Files Touched:**
  - `packages/sandbox/src/backends/seatbelt.ts` `[EXISTING]`
  - `packages/sandbox/src/backends/bwrap.ts` `[EXISTING]`
  - `packages/tools/src/builtin/bash.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Update `packages/sandbox/src/backends/seatbelt.ts:64-105` to add `file-read*` allowances for existing directories among `/opt/homebrew`, `/usr/local`, `~/.bun`, `~/.nvm`, `~/.cargo`, `~/.pyenv`, and system toolchains (`/Library/Developer/CommandLineTools`).
  2. Add explicit Seatbelt `(deny file-write* ...)` carve-outs **after** workspace allow rules for `<workspace>/.git/hooks`, `<workspace>/.git/config`, and `<workspace>/.harness` (and equivalent `--ro-bind` overlays in `bwrap.ts` when those paths exist).
  3. Add optional `sandbox?: "default" | "escalate"` + `escalationReason?: string` fields to `bash.ts` schema; when `"escalate"`, force `"ask"` permission via `ApprovalPolicyEngine` showing the exact escalation reason and command before bypassing sandbox on interactive approval (fail closed in non-interactive mode).
- **Pitfalls & Invariants:** Ensure `seatbelt.ts` checks `fs.existsSync` before emitting subpath rules for optional user toolchain directories; keep `(deny network*)` active by default.
- **Testable Acceptance Criteria:**
  - On macOS, Seatbelt integration test runs `bun --version` successfully and asserts `touch .git/hooks/pre-commit` and `touch .harness/evil` fail with `EPERM`.
  - Calling `bash({ command: "curl https://example.com", sandbox: "escalate" })` forces interactive approval even in `agent_auto` mode and fails closed if rejected.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/sandbox packages/tools`

### `V3-E02-S03`: Sanitize `/ws/pty` Env, Propagate `HARNESS_TOOL_SUBPROCESS=1` in Sandbox & Enforce `X-Harness-UI-Cap`
- **User Story:** As a security-conscious user, I want my interactive terminal and agent subprocesses to never receive daemon API keys or unauthorized mutation privileges over loopback HTTP.
- **Severity & Size:** `P0` | `S`
- **Source Gap IDs:** `03-G3`, `AUD-P0-04`, `ARCH-P0-10`
- **Dependencies:** `V3-E01-S01`
- **Exact Files Touched:**
  - `packages/sandbox/src/backends/types.ts` `[EXISTING]`
  - `packages/tools/src/builtin/bash.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `apps/desktop/src/lib/daemon-client.ts` `[EXISTING]`
  - `apps/desktop/electron/daemon-supervisor.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Inject `HARNESS_TOOL_SUBPROCESS: "1"` inside `sanitizeSandboxEnv()` (`packages/sandbox/src/backends/types.ts:46-69`) alongside `buildSanitizedBashEnv()` (`bash.ts:40`).
  2. Replace `env: { ...process.env }` in `/ws/pty` (`packages/gateway/src/server.ts:3640-3646`) with `buildSanitizedUserPtyEnv()` stripping `ANTHROPIC_*`, `OPENAI_*`, `GEMINI_*`, `AWS_*`, `HARNESS_DAEMON_TOKEN`, `HARNESS_UI_CAP_TOKEN`, and all SecretVault keys while preserving safe locale/PATH/TERM variables.
  3. Replace voluntary `X-Harness-Tool-Subprocess` rejection (`server.ts:2272-2289`) with mandatory verification of `X-Harness-UI-Cap` (plus Bearer `daemonToken`) on marketplace install/remove, MCP add/remove, plugin enable/disable, secret reload, and `/api/workspace` mutation endpoints; wire `uiCapToken` from Electron `DaemonSupervisor` → IPC → `DaemonClient` (never exported to child tool envs).
- **Pitfalls & Invariants:** Preserve user convenience (`PATH`, `HOME`, `SHELL`, `TERM`, `LANG`, `COLORTERM`, `NO_PROXY`) in `/ws/pty` while strictly omitting secrets (`AGENTS.md` fail-closed rule).
- **Testable Acceptance Criteria:**
  - `/ws/pty` child `env` check confirms `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, and `HARNESS_DAEMON_TOKEN` are completely absent.
  - Sandbox runner child `env` confirms `HARNESS_TOOL_SUBPROCESS=1` is set.
  - Un-tokened `POST /api/marketplace/install` or `POST /api/workspace` without `X-Harness-UI-Cap` returns `403`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/sandbox packages/gateway packages/tools`

### `V3-E02-S04`: Unified Single-UUID Permission Queue, Scoped Grants & Duplicate Prompt Removal
- **User Story:** As a user approving tool calls, I want every prompt to carry one canonical ID, queue parallel prompts cleanly without overwriting, and honor "Allow session" / prefix grants so I am not prompted repeatedly for `bun test`.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `AUD-P0-02`, `03-G12`
- **Dependencies:** `V3-E01-S01`, `V3-E01-S04`
- **Exact Files Touched:**
  - `packages/tools/src/streaming-executor.ts` `[EXISTING]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/sandbox/src/permission-engine.ts` `[EXISTING]`
  - `packages/storage/src/sqlite-store.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
  - `apps/desktop/src/lib/daemon-client.ts` `[EXISTING]`
  - `apps/desktop/src/components/ApprovalModal.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Generate one canonical `requestId = randomUUID()` in `StreamingToolExecutor.authorizeEntry` (`streaming-executor.ts:814-825`) and pass it to `requestInteractiveApproval({ requestId, ... })`; remove duplicate `requestId` regeneration in `cli/index.ts:1549-1566` and duplicate `permission.requested` EventBus emit inside `GatewayServer.requestPermission` (`server.ts:1002-1044`).
  2. Delete the duplicate verbatim approval block in `AgentEngine.createInlineFallbackExecutor` (`agent-engine.ts:1131-1242`) and check `registered.permission === "deny"` **before** prompting.
  3. Extend `SqliteStore` `permission_grants` table and `ApprovalPolicyEngine` (`permission-engine.ts:349-363`) to store `(sessionId, toolName, rulePattern, scope)` where `rulePattern` supports safe command-prefix rules (`"bun test:*"`, checked AST-free of `;`/`&&`/`|`/subshells).
  4. Wire `scope` + `rulePattern` through `ApprovalModal.tsx` → `App.tsx:2946-2948` → `DaemonClient:752-761` → `POST /api/permissions/:requestId` (`server.ts:1070-1085, 3834-3853`).
  5. Replace Desktop's single-slot `pendingPermission` (`App.tsx:436`) with a FIFO queue (`pendingPermissions: PermissionRequest[]`, deduped by `requestId`), and stop filtering out background-session `permission.request` WS frames in `server.ts:1036-1037` so approvals from background sessions still surface.
- **Pitfalls & Invariants:** Prefix grants MUST parse commands via shell AST before matching so `"bun test && rm -rf /"` NEVER matches `"bun test:*"`.
- **Testable Acceptance Criteria:**
  - Two parallel tools requesting approval enqueue both IDs; resolving ID #1 and ID #2 unblocks both tools cleanly in <1s without 60s timeout.
  - Clicking "Allow `bun test:*` for session" in `ApprovalModal` auto-allows a second `bun test` call while still prompting for `rm -rf ./tmp` and `bun test && echo pwn`.
  - Background session permission request appears in Desktop queue with session indicator.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/tools packages/sandbox packages/gateway packages/core`
  - `bun run --cwd apps/desktop typecheck`

### `V3-E02-S05`: Wire `TwoStageXmlSafetyClassifier`, Interactive `"ask"` Fallback, Untrusted Content Tags & SQLite `audit_log`
- **User Story:** As a user using `classifier_auto` mode, I want the real 2-stage LLM safety classifier to screen risky actions against prompt-injection without silently blocking safe interactive work, and record every tool decision to an audit log.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `ARCH-P0-10`, `ARCH-P1-11`
- **Dependencies:** `V3-E02-S04`
- **Exact Files Touched:**
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `packages/sandbox/src/safety-reviewer.ts` `[EXISTING]`
  - `packages/sandbox/src/permission-engine.ts` `[EXISTING]`
  - `packages/tools/src/streaming-executor.ts` `[EXISTING]`
  - `packages/storage/src/sqlite-store.ts` `[EXISTING]`
  - `packages/tools/src/builtin/web-search.ts` `[EXISTING]`
  - `packages/extensibility/src/mcp-manager.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Wire `TwoStageXmlSafetyClassifier` into `SafetyReviewer` inside `createRuntime()` (`packages/cli/src/index.ts:685-697`) using the fast/configured classifier model, stripping all assistant prose from the context passed to the XML classifier (`safety-reviewer.ts`).
  2. Update `ApprovalPolicyEngine` (`permission-engine.ts:641-677`): when `classifier_auto` flags an action on an interactive channel (Desktop / TUI / ACP), return `"ask"` (prompting user) rather than hard `"deny"`—unless `3` consecutive denials or `20` session denials trip the fail-closed `manual` downgrade breaker.
  3. Wrap `web_search` and external MCP tool outputs in `<untrusted_external_content source="...">...</untrusted_external_content>` tags before injecting into model history.
  4. Wire `SqliteStore.appendAuditLog()` (`sqlite-store.ts:239-267`) into `StreamingToolExecutor` post-authorization and post-execution hooks so every tool execution, grant, denial, and classifier verdict is durably logged.
- **Pitfalls & Invariants:** Any malformed XML or classifier timeout MUST fail closed to `"ask"` (or `"deny"` when non-interactive), never auto-allow (`AGENTS.md`).
- **Testable Acceptance Criteria:**
  - Mocked `TwoStageXmlSafetyClassifier` test verifies assistant prose is stripped before classifier evaluation and `rm -rf ./packages` returns `"ask"` on interactive Desktop.
  - Exceeding 3 consecutive classifier denials trips the circuit breaker to `"manual"` mode for that session only.
  - `SqliteStore` `audit_log` contains rows for allowed, denied, and executed tool calls.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/sandbox packages/tools packages/storage`

---

## 5. Epic Exit Gate Checklist
- [ ] `PathGuard` blocks outside-workspace & `.env`/`~/.ssh` access across all 5 FS tools.
- [ ] Seatbelt allows `/opt/homebrew`, `~/.bun`, etc. while denying `.git/hooks` & `.harness` writes.
- [ ] `/ws/pty` strips all secret env vars; `X-Harness-UI-Cap` gates mutation routes.
- [ ] Permissions use a single `requestId`, FIFO queue, and AST-verified scoped prefix grants.
- [ ] `TwoStageXmlSafetyClassifier` and SQLite `audit_log` run end-to-end.

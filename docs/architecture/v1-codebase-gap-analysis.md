# Harness v1 → v2 Codebase Audit & Architecture Gap Analysis

**Date:** 2026-12-10  
**Scope:** Complete file-level audit of the 9 v1 workspace packages (`67` TypeScript/TSX source files, `32,408` LOC in [`packages/`](../../packages)), analysis of the 4 structural cross-cutting gaps preventing end-to-end execution, and the 10-area v1 → v2 gap matrix.

**Related Architecture Specs:**
- [Marketplace, Custom Registries & Extensibility](./marketplace-and-registries.md)
- [Approval Modes, Live Model Selector & Point-in-Time Rewind](./approval-modes-model-selector-and-rewind.md)
- [Competitor Deep Dive: Codex, Copilot Agent & AGY](../research/harnesses/codex-agy-copilot.md)

---

## 1. Executive Summary

The v1 monorepo is cleanly organized into 9 layered workspace packages (`@harness/core`, `@harness/storage`, `@harness/tools`, `@harness/sandbox`, `@harness/extensibility`, `@harness/orchestration`, `@harness/gateway`, `@harness/channels`, `@harness/cli`) built on Bun (`>=1.2.0`), TypeScript, Zod (`^3.24.2`), and Vercel AI SDK (`ai@^7.1.4`). Unit tests and type abstractions inside individual packages are solid, **but the live binary (`packages/cli/src/index.ts`) leaves major safety, extensibility, model routing, and multi-agent subsystems disconnected**.

Before introducing net-new v2 capabilities (Marketplace/Registries, Canvas/Diff UI, Desktop App, Remote Container Spaces, Multiplayer Rooms, GCP deployment), v2 must close **4 structural cross-cutting gaps** in v1 alongside **10 functional & platform gaps**.

---

## 2. Complete File-Level Audit of All 9 v1 Packages

### 2.1 `@harness/core` (`packages/core/src/`, 7 files, 2,419 LOC)

| File | LOC | Key Exported Symbols | Role & v1 Wiring Status |
| :--- | :---: | :--- | :--- |
| [`index.ts`](../../packages/core/src/index.ts) | 6 | Re-exports all core modules | Barrel entrypoint. **Wired.** |
| [`types.ts`](../../packages/core/src/types.ts) | 177 | `SessionId`, `TurnId`, `ToolCallId`, `ChannelSource`, `PermissionDecision`, `TokenUsage`, `ToolContext`, `HarnessEvent` | Canonical event & context types. Missing v2 events (`canvas.render`, `diff.proposed`, `session.rewound`, `model.switched`, `checkpoint.created`, `approval.mode_changed`) and multiplayer actor attribution (`actorId`, `actorType`). |
| [`event-bus.ts`](../../packages/core/src/event-bus.ts) | 156 | `EventBus` | Typed in-process pub/sub with wildcard (`"*"`) listeners. **Wired** across CLI, Gateway, Channels, Engine. |
| [`lane-scheduler.ts`](../../packages/core/src/lane-scheduler.ts) | 608 | `LaneScheduler` | Per-session serial lane + global concurrency queue preventing overlapping turn mutations. **Wired** in CLI/Engine/Gateway. |
| [`memory.ts`](../../packages/core/src/memory.ts) | 124 | `MemoryManager`, `FrozenMemorySnapshot` | Loads static local `MEMORY.md`, `USER.md`, `AGENTS.md` at session start with secret redaction. No collaborative Shared Memory Artifacts, team sync, or background Dream consolidation. |
| [`compaction.ts`](../../packages/core/src/compaction.ts) | 264 | `CompactionPipeline`, `CompactionBudget`, `CompactionResult`, `CompactionTier` | 3-tier context compaction (`micro`, `auto`, `handoff`). Missing partial-range compaction (`summarize_from` / `summarize_up_to`) needed for `/rewind`. |
| [`agent-engine.ts`](../../packages/core/src/agent-engine.ts) | 1,084 | `AgentEngine`, `ToolExecutorFactory`, `SessionRecordLike`, `TranscriptTreeLike` | Vercel AI SDK `streamText()` loop with `fallbackModels[]` retry on `429`/`5xx`, `ResultOffloader`, and `StreamingToolExecutor` factory. `model` is `private readonly`; no live mid-session switching, no orphan `StreamingToolExecutor` disposal on fallback, no pre/post-turn `CheckpointManager` hooks, and no `SafetyReviewer` / `PluginHost` (`chat.params`, `session.compacting`) wiring in CLI. |

### 2.2 `@harness/storage` (`packages/storage/src/`, 4 files, 1,128 LOC)

| File | LOC | Key Exported Symbols | Role & v1 Wiring Status |
| :--- | :---: | :--- | :--- |
| [`index.ts`](../../packages/storage/src/index.ts) | 3 | Re-exports store, tree, shadow git | Barrel entrypoint. **Wired.** |
| [`sqlite-store.ts`](../../packages/storage/src/sqlite-store.ts) | 567 | `SqliteStore` (`sessions`, `messages_fts`, pairing/cron tables) | Local `bun:sqlite` persistence + FTS5 index. Missing `checkpoints`, `permission_grants`, `models`, `spaces`, `rooms`, `shared_artifacts`, and a cloud `StorageAdapter` abstraction (Firestore/GCS). |
| [`jsonl-tree.ts`](../../packages/storage/src/jsonl-tree.ts) | 196 | `JsonlTree`, `JsonlEntry`, `AppendEntryOptions` | Append-only branching DAG via `parentId` (`appendEntry`, `getBranch`, `getChildren`, `getLeaves`, size-based `syncIfNeeded`). **Wired**, but has no `checkpoint` entry schema linking turns to workspace snapshots. |
| [`shadow-git.ts`](../../packages/storage/src/shadow-git.ts) | 362 | `ShadowGit`, `SnapshotResult`, `UndoRedoResult`, `ShadowHistory` | External `--git-dir` + `--work-tree` snapshotter (`captureSnapshot`, `undo`, `redo`). **Architectural flaw:** stores a linear `commits[]` + `cursor` array in `harness-timeline.json` and executes `commits.slice(0, cursor + 1)` on new snapshots, destroying redo/branch history and staying disconnected from `JsonlTree`. |

### 2.3 `@harness/tools` (`packages/tools/src/`, 19 files, 3,136 LOC)

| File | LOC | Key Exported Symbols | Role & v1 Wiring Status |
| :--- | :---: | :--- | :--- |
| [`index.ts`](../../packages/tools/src/index.ts) | 6 | Re-exports executor, registry, offloader, builtins | Barrel entrypoint. **Wired.** |
| [`tool.ts`](../../packages/tools/src/tool.ts) | 279 | `ToolRegistry`, `AnyTool`, `defineTool` | Zod-validated tool registry with deferred tool loading (`includeDeferred`). Missing `toAutoClassifierInput()` / `requiresUserInteraction()` metadata and MCP/plugin dynamic tool namespaces. |
| [`file-time.ts`](../../packages/tools/src/file-time.ts) | 282 | `FileTime` | Read-before-write staleness tracking (`mtime`/hash guard). **Wired** into builtin file tools. |
| [`streaming-executor.ts`](../../packages/tools/src/streaming-executor.ts) | 541 | `StreamingToolExecutor`, `TrackedTool`, `ToolExecutionResult` | Concurrent tool execution with ordered result flushing. **Critical Gap #3:** `executeEntry()` only checks `permissionCeiling === "deny" \|\| entry.tool.permission === "deny"`, completely bypassing `PermissionEngine`, `SafetyReviewer`, `PluginHost`, `SandboxBackend`, and interactive `requestPermission()`. |
| [`result-offloader.ts`](../../packages/tools/src/result-offloader.ts) | 303 | `ResultOffloader` | Offloads oversized tool outputs to `~/.harness/tool-results/`. **Wired.** |
| [`code-runner.ts`](../../packages/tools/src/code-runner.ts) | 604 | `CodeRunner` / sandboxed JS execution helpers | In-process/worker code-mode execution helper for `execute_code`. |
| [`stream-utils.ts`](../../packages/tools/src/stream-utils.ts) | 60 | Stream line/chunk helpers | Shared tool stream utilities. |
| [`builtin/index.ts`](../../packages/tools/src/builtin/index.ts) | 91 | `BUILTIN_TOOL_NAMES`, `BuiltinToolName`, `BuiltinToolsDeps`, `createBuiltinTools` | Registers 11 built-in tools (`read`, `write`, `hashline_edit`, `bash`, `glob`, `grep`, `execute_code`, `read_tool_result`, `tool_search`, `web_search`, etc.). `createBuiltinTools` does not receive `SandboxBackend` from CLI. |
| [`builtin/bash.ts`](../../packages/tools/src/builtin/bash.ts) | 162 | `bashInputSchema`, `BashExecutionResult`, `BashCommandRunner`, `createBashTool` | Accepts an optional `BashCommandRunner` injection, but falls back to unsandboxed local execution because CLI never injects a `SandboxBackend`. |
| [`builtin/read.ts`](../../packages/tools/src/builtin/read.ts) | 97 | `createReadTool` | Line-numbered + hashline-annotated file reader. |
| [`builtin/write.ts`](../../packages/tools/src/builtin/write.ts) | 81 | `writeInputSchema`, `WriteToolOutput`, `createWriteTool` | File creator/overwriter. Missing pre-edit `FileHistory` hook and structured unified diff payload in output/events. |
| [`builtin/hashline.ts`](../../packages/tools/src/builtin/hashline.ts) | 93 | `HashlineMismatchError`, `computeLineHash`, `formatHashline`, `parseHashlineAnchor`, `splitPreservingNewline`, `joinPreservingNewline` | Line-content hash anchors for drift-proof edits. |
| [`builtin/hashline-edit.ts`](../../packages/tools/src/builtin/hashline-edit.ts) | 265 | `hashlineEditInputSchema`, `HashlineEditOutput`, `createHashlineEditTool` | Returns `{ path, editsApplied, totalLines, fileHash, preview }`; lacks structured `{ before, after, unifiedDiff, hunks }` for Interactive Diff UI and LSP diagnostic hooks. |
| [`builtin/glob.ts`](../../packages/tools/src/builtin/glob.ts) | 67 | `globInputSchema`, `GlobToolOutput`, `createGlobTool` | Workspace glob file search. |
| [`builtin/grep.ts`](../../packages/tools/src/builtin/grep.ts) | 137 | `grepInputSchema`, `GrepMatch`, `GrepToolOutput`, `createGrepTool` | Regex workspace content search. |
| [`builtin/execute-code.ts`](../../packages/tools/src/builtin/execute-code.ts) | 64 | `executeCodeInputSchema`, `CreateExecuteCodeToolOptions`, `createExecuteCodeTool` | Code-mode tool wrapper around `CodeRunner`. |
| [`builtin/read-tool-result.ts`](../../packages/tools/src/builtin/read-tool-result.ts) | 38 | `readToolResultInputSchema`, `createReadToolResultTool` | Reads chunks of offloaded tool results. |
| [`builtin/tool-search.ts`](../../packages/tools/src/builtin/tool-search.ts) | 238 | `toolSearchInputSchema`, `describeZodSchema`, `createToolSearchTool` | Progressive discovery over deferred tools. |
| [`builtin/web-search.ts`](../../packages/tools/src/builtin/web-search.ts) | 128 | `createWebSearchTool` | Web search tool implementation. |

### 2.4 `@harness/sandbox` (`packages/sandbox/src/`, 8 files, 983 LOC) — **Unwired in CLI**

| File | LOC | Key Exported Symbols | Role & v1 Wiring Status |
| :--- | :---: | :--- | :--- |
| [`index.ts`](../../packages/sandbox/src/index.ts) | 38 | Exports permission, safety, and sandbox backends | **Never imported** by `@harness/cli`. |
| [`permission-engine.ts`](../../packages/sandbox/src/permission-engine.ts) | 182 | `PermissionEngine`, `clampPermission`, `PermissionRule`, `PermissionEvaluation` | Last-match-wins glob + `argPattern` + custom `match` + non-escalating `clampPermission`. **Unwired** from `StreamingToolExecutor`; lacks `ApprovalMode` state machine and persistent grants. |
| [`safety-reviewer.ts`](../../packages/sandbox/src/safety-reviewer.ts) | 211 | `SafetyReviewer`, `SafetyModelReviewer`, `SafetyReviewMode`, `SafetyReviewResult` | Deterministic 10-pattern regex heuristics + optional `SafetyModelReviewer` callback. **Unwired**; `modelReviewer` has no concrete LLM implementation. |
| [`backends/types.ts`](../../packages/sandbox/src/backends/types.ts) | 153 | `SandboxBackend`, `SandboxBackendName`, `SandboxExecOptions`, `SandboxExecResult`, `sanitizeSandboxEnv`, `defaultSandboxSpawn` | Clean abstraction for OS/VM command isolation. **Unwired** from `bash` tool. |
| [`backends/seatbelt.ts`](../../packages/sandbox/src/backends/seatbelt.ts) | 126 | `SeatbeltBackend` | macOS `sandbox-exec` `.sbpl` isolation. **Unwired.** |
| [`backends/bwrap.ts`](../../packages/sandbox/src/backends/bwrap.ts) | 92 | `BwrapBackend` | Linux `bubblewrap` namespace isolation. **Unwired.** |
| [`backends/docker.ts`](../../packages/sandbox/src/backends/docker.ts) | 83 | `DockerBackend` | Ephemeral `docker run --rm --cap-drop=ALL --read-only --network=none` per command. No persistent warm Space containers. **Unwired.** |
| [`backends/microvm.ts`](../../packages/sandbox/src/backends/microvm.ts) | 98 | `MicroVmBackend`, `MicroVmProvider`, `createSandboxBackend` | Pluggable microVM interface (`MicroVmProvider`) + factory. Zero concrete cloud implementations (GCE Spot + gVisor / Cloud Run Jobs). **Unwired.** |

### 2.5 `@harness/extensibility` (`packages/extensibility/src/`, 6 files, 2,725 LOC) — **Unwired in CLI**

| File | LOC | Key Exported Symbols | Role & v1 Wiring Status |
| :--- | :---: | :--- | :--- |
| [`index.ts`](../../packages/extensibility/src/index.ts) | 67 | Exports vault, MCP, skills, plugins | **Never imported** by `@harness/cli` or `@harness/gateway`. |
| [`skill-loader.ts`](../../packages/extensibility/src/skill-loader.ts) | 515 | `SkillLoader`, `createSkillManageTool`, `ActivatedSkill`, `SkillMetadata` | 3-stage progressive disclosure (`discover`/`activate`/`listResources`/`readResource`) + skill CRUD tool. Local disk only; no Marketplace/Registry client. |
| [`plugin-host.ts`](../../packages/extensibility/src/plugin-host.ts) | 299 | `PluginHost`, `HarnessPlugin`, `PluginHooks` (`pre_tool_call`, `post_tool_call`, `permission.ask`, `session.compacting`, `chat.params`) | Lifecycle hook manager. Missing manifest Zod schemas, intent-vs-state reconciler, Canvas/UI extension contracts, and `StreamingToolExecutor` integration. |
| [`mcp-manager.ts`](../../packages/extensibility/src/mcp-manager.ts) | 1,147 | `McpManager`, `createPkceChallenge`, `buildOAuthAuthorizationUrl`, `MCP_URL_ELICITATION_REQUIRED_CODE` | Stdio/SSE/HTTP/WS transports, OAuth 2.1 PKCE, `-32042` URL elicitation. Missing `.mcpb`/`.dxt` bundle unpacking, SEP-1865 MCP Apps UI resources (`ui://`), and remote registry lookup. |
| [`mcp-server.ts`](../../packages/extensibility/src/mcp-server.ts) | 342 | `McpServer` | Exposes harness tools over stdio/HTTP MCP server. **Unwired** in CLI. |
| [`token-vault.ts`](../../packages/extensibility/src/token-vault.ts) | 355 | `TokenVault`, `ConnectorMetadata`, `StoredToken` | AES-256-GCM encrypted SQLite secret store + output redaction. Ready to host sensitive plugin `userConfig` and OAuth credentials once wired. |

### 2.6 `@harness/orchestration` (`packages/orchestration/src/`, 5 files, 1,945 LOC) — **Unwired in CLI**

| File | LOC | Key Exported Symbols | Role & v1 Wiring Status |
| :--- | :---: | :--- | :--- |
| [`index.ts`](../../packages/orchestration/src/index.ts) | 53 | Exports subagent, fork, worktree, coordinator | **Never imported** by `@harness/cli` or `@harness/gateway`. |
| [`subagent-orchestrator.ts`](../../packages/orchestration/src/subagent-orchestrator.ts) | 764 | `SubagentOrchestrator`, `StepBudget`, `spawnSubagent`, `formatTaskNotification`, `parseTaskNotification` | Depth/concurrency caps, `steer()`, `cancel()`, `<task-notification>` XML. Missing `.agent.md` registry loading, per-role model overrides, and `localDenialTracking` isolation. |
| [`fork-agent.ts`](../../packages/orchestration/src/fork-agent.ts) | 380 | `ForkAgent`, `forkSubagent`, `buildForkedMessages`, `RecursiveForkError` | KV-cache prefix sharing + recursive fork guard. **Unwired.** |
| [`worktree-manager.ts`](../../packages/orchestration/src/worktree-manager.ts) | 443 | `WorktreeManager` | Git worktree isolation (`create`, `merge`, `remove`). **Unwired.** |
| [`coordinator.ts`](../../packages/orchestration/src/coordinator.ts) | 305 | `CoordinatorMode` | Hub-and-spoke parallel worker runner + worktree merge. Single-user only; lacks shared team task board, file-locked mailboxes, permission bubbling, and multiplayer human presence. |

### 2.7 `@harness/gateway` (`packages/gateway/src/`, 5 files, 1,850 LOC)

| File | LOC | Key Exported Symbols | Role & v1 Wiring Status |
| :--- | :---: | :--- | :--- |
| [`index.ts`](../../packages/gateway/src/index.ts) | 33 | Re-exports server, adapter, pairing, cron | Barrel entrypoint. **Wired** for `gateway`/`web` commands. |
| [`server.ts`](../../packages/gateway/src/server.ts) | 1,083 | `GatewayServer`, `DEFAULT_GATEWAY_HOST`, `DEFAULT_GATEWAY_PORT`, `PermissionPromptRequest` | Local Hono/Bun HTTP + SSE + WS server (`127.0.0.1:18789`), `/health`, `/event`, `/ws`, `/api/*`, `/webhooks/*`, `requestPermission()`/`resolvePermission()` over WS. Missing `PORT` env binding for Cloud Run, Firebase Auth/JWT RBAC middleware, multiplayer rooms, and `requestPermission` wiring from tool execution. |
| [`channel-adapter.ts`](../../packages/gateway/src/channel-adapter.ts) | 85 | `ChannelAdapter`, `GatewayHandle`, `InboundMessage`, `OutboundChunk` | Channel bridge interface. **Wired** for messaging adapters. |
| [`pairing.ts`](../../packages/gateway/src/pairing.ts) | 256 | `PairingManager` | DM pairing authorization codes in SQLite. Insufficient for multi-human room RBAC. |
| [`cron.ts`](../../packages/gateway/src/cron.ts) | 393 | `CronScheduler`, `matchesCronExpression` | Scheduled wakeup engine. **Unwired** in `packages/cli/src/index.ts`. |

### 2.8 `@harness/channels` (`packages/channels/src/`, 12 files, 4,024 LOC)

| File | LOC | Key Exported Symbols | Role & v1 Wiring Status |
| :--- | :---: | :--- | :--- |
| [`index.ts`](../../packages/channels/src/index.ts) | 11 | Re-exports CLI, RPC, ACP, Web, Messaging | Barrel entrypoint. **Wired.** |
| [`cli/App.tsx`](../../packages/channels/src/cli/App.tsx) | 526 | `App`, `runInkTui`, `ToolActivity`, `TranscriptItem` | Ink terminal UI. Does not render interactive `permission.requested` prompts, `/model` picker, `/mode` cycler, or `/rewind` turn selector. |
| [`cli/commands.ts`](../../packages/channels/src/cli/commands.ts) | 501 | `executeSlashCommand`, `SnapshotQueue`, `ensureBaselineSnapshot`, `capturePostTurnSnapshot` | Implements `/undo`, `/redo`, `/compact`, `/handoff`, `/clear`, `/help`, `/exit`. `/undo`/`/redo` only move `ShadowGit` cursor without rewinding `JsonlTree` `headEntryId`. |
| [`rpc/json-rpc-server.ts`](../../packages/channels/src/rpc/json-rpc-server.ts) | 623 | `JsonRpcServer` | Stdio JSON-RPC 2.0 server (`harness rpc`). Missing bidirectional approval/diff/model/checkpoint RPCs needed by Desktop App. |
| [`acp/acp-adapter.ts`](../../packages/channels/src/acp/acp-adapter.ts) | 582 | `AcpAdapter` | IDE ACP JSON-RPC 2.0 (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, `session/update`). Advertises `image: false, audio: false`, `authMethods: []`; missing `fs/*`, `terminal/*`, `session/request_permission`, `session/set_mode`, `session/set_model`, `plan`, and diff blocks. |
| [`acp/lsp-client.ts`](../../packages/channels/src/acp/lsp-client.ts) | 381 | `LspClient` | `Content-Length` framed LSP client (`initialize`, `didOpen`/`didChange`, `publishDiagnostics`). **Unwired** from `AcpAdapter` and edit tools. |
| [`web/web-ui.ts`](../../packages/channels/src/web/web-ui.ts) | 394 | `WebUiOptions`, `renderWebUiHtml`, `mountWebUi` | Single-file inline HTML/JS proof-of-concept with a 16-line regex `renderDiffHtml()`. No Canvas iframe host, Monaco/CodeMirror diff editor, marketplace browser, or multiplayer UI. |
| [`messaging/chunker.ts`](../../packages/channels/src/messaging/chunker.ts) | 244 | Platform-aware markdown chunking | Message splitter for chat platforms. |
| [`messaging/telegram.ts`](../../packages/channels/src/messaging/telegram.ts) | 203 | Telegram channel adapter | **Unwired** in CLI bootstrap. |
| [`messaging/slack.ts`](../../packages/channels/src/messaging/slack.ts) | 188 | Slack channel adapter | **Unwired** in CLI bootstrap. |
| [`messaging/discord.ts`](../../packages/channels/src/messaging/discord.ts) | 189 | Discord channel adapter | **Unwired** in CLI bootstrap. |
| [`messaging/whatsapp.ts`](../../packages/channels/src/messaging/whatsapp.ts) | 182 | WhatsApp channel adapter | **Unwired** in CLI bootstrap. |

### 2.9 `@harness/cli` (`packages/cli/src/`, 1 file, 607 LOC)

| File | LOC | Key Exported Symbols | Role & v1 Wiring Status |
| :--- | :---: | :--- | :--- |
| [`index.ts`](../../packages/cli/src/index.ts) | 607 | `runCli`, `CliRuntimeOverrides` | Binary entrypoint (`tui`, `ask`, `rpc`, `acp`, `web`, `gateway`, `undo`, `redo`). Contains **Gaps #1 and #2**: drops `sandbox`, `extensibility`, and `orchestration`, and stubs `resolveModel()` with a string cast. |

---

## 3. Four Structural Cross-Cutting Gaps in v1

### Gap A — Unwired Runtime Packages (`packages/cli/src/index.ts`)
`createRuntime()` ([`packages/cli/src/index.ts#L274-L355`](../../packages/cli/src/index.ts#L274-L355)) imports only `@harness/core`, `@harness/storage`, `@harness/tools`, `@harness/gateway`, and `@harness/channels`. Three entire tested packages—`@harness/sandbox`, `@harness/extensibility`, and `@harness/orchestration`—as well as `CronScheduler` and `LspClient`, are absent from live startup. As a result, the `harness` binary runs with zero sandboxing, zero plugins/skills/MCP connectors, zero subagent orchestration, and zero LSP diagnostics.

### Gap B — Stubbed `resolveModel()` & Zero Live LLM Providers (`packages/cli/src/index.ts#L266-L272`)
In [`packages/cli/src/index.ts#L266-L272`](../../packages/cli/src/index.ts#L266-L272), `resolveModel()` performs an unsafe type cast:
```ts
return (modelId ?? process.env.HARNESS_MODEL ?? DEFAULT_MODEL) as LanguageModel;
```
Root [`package.json`](../../package.json) declares `ai: ^7.1.4` with **zero** `@ai-sdk/*` provider adapters (`@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/google`, `@ai-sdk/amazon-bedrock`, `@ai-sdk/openai-compatible`). Outside tests that inject `CliRuntimeOverrides.model`, live turns fail at runtime when `streamText()` attempts to call methods on a string.

### Gap C — `StreamingToolExecutor` Bypasses Permissions, Safety, Hooks & Sandbox (`packages/tools/src/streaming-executor.ts#L413-L428`)
In [`packages/tools/src/streaming-executor.ts#L413-L428`](../../packages/tools/src/streaming-executor.ts#L413-L428), `StreamingToolExecutor.executeEntry()` performs only a static check:
```ts
if (this.permissionCeiling === "deny" || entry.tool.permission === "deny") { ... }
```
It never calls:
1. `PermissionEngine.evaluateDetailed()` (`packages/sandbox/src/permission-engine.ts`) or session grant stores;
2. `SafetyReviewer.review()` (`packages/sandbox/src/safety-reviewer.ts`) or a 2-stage LLM transcript classifier;
3. `PluginHost` hooks (`permission.ask`, `pre_tool_call`, `post_tool_call` in `packages/extensibility/src/plugin-host.ts`);
4. `GatewayServer.requestPermission()` / channel approval prompts (`permission.requested` → `permission.resolved`);
5. `SandboxBackend.exec()` (`SeatbeltBackend`, `BwrapBackend`, `DockerBackend`, `MicroVmBackend`) inside `bash` / `execute_code`.

### Gap D — Split-Brain `JsonlTree` DAG vs. Linear `ShadowGit` Cursor
Conversation state (`JsonlTree` in [`packages/storage/src/jsonl-tree.ts`](../../packages/storage/src/jsonl-tree.ts)) is a **branching append-only DAG** (`parentId` links + `sessions.head_entry_id`), whereas workspace history (`ShadowGit` in [`packages/storage/src/shadow-git.ts`](../../packages/storage/src/shadow-git.ts)) maintains a **destructive linear array** (`commits[]` + `cursor` in `harness-timeline.json`) that executes `existing.commits.slice(0, existing.cursor + 1)` on the next `captureSnapshot()`. Running `/undo` in [`commands.ts`](../../packages/channels/src/cli/commands.ts) reverts workspace files while leaving `headEntryId` and LLM conversation memory in the future—and any subsequent prompt destroys redo history permanently.

---

## 4. Current v1 vs. Target Wired v2 Architecture

```mermaid
flowchart TB
    subgraph V1["Current v1 Runtime (Disconnected Islands)"]
        direction TB
        V1CLI["packages/cli/src/index.ts<br/>resolveModel() casts string as LanguageModel"]
        V1Engine["AgentEngine (streamText)"]
        V1Exec["StreamingToolExecutor<br/>Static ceiling check only"]
        V1Bash["bash / write / hashline_edit<br/>Direct host execution, no structured diff"]
        V1Tree["JsonlTree (DAG)<br/>(Split-brain)"]
        V1Shadow["ShadowGit (Linear Array)<br/>Destructive slice on new commit"]
        V1Unwired["UNWIRED PACKAGES:<br/>@harness/sandbox (PermissionEngine, SafetyReviewer, Backends)<br/>@harness/extensibility (PluginHost, SkillLoader, McpManager, TokenVault)<br/>@harness/orchestration (Subagent, Fork, Worktree, Coordinator)<br/>LspClient & CronScheduler"]

        V1CLI --> V1Engine --> V1Exec --> V1Bash
        V1Engine --> V1Tree
        V1CLI --> V1Shadow
    end

    subgraph V2["Target Wired v2 Runtime (Unified Control & Execution Plane)"]
        direction TB
        V2Surfaces["Surfaces: Ink TUI | Desktop App (Tauri+React) | Web UI | IDE ACP | Messaging"]
        V2Gateway["@harness/gateway (Cloud Run / Local)<br/>Auth/RBAC + Multiplayer Rooms + Registry API + Remote Space Proxy"]
        V2Provider["ModelRegistry & ProviderRouter<br/>@ai-sdk/{anthropic,openai,google,bedrock,openai-compatible}<br/>Aliases, Effort, FastMode Cooldown, 529 Fallback"]
        V2Engine["AgentEngine + CheckpointManager<br/>Atomic Turn Checkpoints (JsonlTree + Ref-Tagged ShadowGit + FileHistory)"]
        V2Pipeline["Wired Tool Pipeline (StreamingToolExecutor)<br/>1. ApprovalMode Gate (Manual / Agent-Auto / Classifier-Auto / Full-Auto)<br/>2. PluginHost (permission.ask, pre_tool_call, post_tool_call)<br/>3. SandboxBackend (Seatbelt / Bwrap / Docker / GCE Spot+gVisor)<br/>4. Post-edit LspClient diagnostics & Structured Diff + Canvas Events"]
        V2Ext["Marketplace Reconciler & Unified Registries<br/>Agents (.agent.md) | Skills (SKILL.md) | Plugins | MCP (.mcpb/OAuth) + TokenVault"]
        V2Orch["Orchestration & Shared Memory<br/>Subagents + Swarms/Teams + Worktrees + Shared Memory Artifacts + Auto-Dream"]

        V2Surfaces <--> V2Gateway
        V2Gateway <--> V2Engine
        V2Engine <--> V2Provider
        V2Engine <--> V2Pipeline
        V2Ext --> V2Pipeline
        V2Ext --> V2Engine
        V2Orch <--> V2Engine
        V2Orch <--> V2Gateway
    end
```

---

## 5. Full 10-Area v1 → v2 Gap Matrix

| # | v2 Capability Area | v1 Status | Existing v1 Files & Symbols | Missing v2 Modules & Concrete Gaps |
| :-: | :--- | :---: | :--- | :--- |
| **1** | **Extensible Marketplace & Custom Registries** *(Agent / Skill / Plugin / MCP)* | Partial (Local Only) | [`skill-loader.ts`](../../packages/extensibility/src/skill-loader.ts) (`SkillLoader`, `createSkillManageTool`), [`plugin-host.ts`](../../packages/extensibility/src/plugin-host.ts) (`PluginHost`), [`mcp-manager.ts`](../../packages/extensibility/src/mcp-manager.ts) (`McpManager`, PKCE, `-32042`), [`mcp-server.ts`](../../packages/extensibility/src/mcp-server.ts) (`McpServer`), [`token-vault.ts`](../../packages/extensibility/src/token-vault.ts) (`TokenVault`) | Zod schemas for `marketplace.json` & `plugin.json`; Intent-vs-State `MarketplaceReconciler`; 9 marketplace sources + 6 plugin sources; `.agent.md` Agent Registry (`handoffs`); `.mcpb`/`.dxt` handler; official-name anti-impersonation & org allow/blocklists; stripping `permissionMode`/`hooks`/`mcpServers` from 3P plugin agents; `userConfig` → `TokenVault` routing; `harness://install` deep links; CLI wiring. *(See [marketplace-and-registries.md](./marketplace-and-registries.md))* |
| **2** | **Canvas Plugins & Interactive Diff View** | Minimal | [`web-ui.ts`](../../packages/channels/src/web/web-ui.ts) (16-line regex `renderDiffHtml()`), [`hashline-edit.ts`](../../packages/tools/src/builtin/hashline-edit.ts) (`HashlineEditOutput` without hunks), [`plugin-host.ts`](../../packages/extensibility/src/plugin-host.ts) (hook-only) | SEP-1865 MCP Apps iframe host (`ui://`, unique origin, `default-src 'none'` CSP, `postMessage` JSON-RPC); Generative UI (`<agent-embed>`) & UI Sidecar protocol (`sidecar://`); structured `{ before, after, unifiedDiff, hunks }` emitted by `write`/`hashline_edit`; side-by-side Monaco/CodeMirror hunk Keep/Undo UI; `canvas.render` & `diff.proposed` events in `HarnessEvent`. |
| **3** | **Desktop App & ACP Polish** | Partial (ACP Core Only) | [`acp-adapter.ts`](../../packages/channels/src/acp/acp-adapter.ts) (`AcpAdapter`), [`lsp-client.ts`](../../packages/channels/src/acp/lsp-client.ts) (`LspClient`), [`App.tsx`](../../packages/channels/src/cli/App.tsx) (`runInkTui`), [`web-ui.ts`](../../packages/channels/src/web/web-ui.ts) | Tauri v2 + React/Vite Desktop App (multi-session sidebar, agent inbox, split Chat + Canvas/Diff pane, integrated terminal, deep-link OAuth/install handler); ACP bidirectional client RPCs (`fs/*`, `terminal/*`, `session/request_permission`, `session/set_mode`, `session/set_model`, `plan`, diff blocks, image/audio); post-edit `LspClient` diagnostic loop. |
| **4** | **Approval Modes** *(Manual, Agent-Auto, Classifier-Auto, Full-Auto)* | Partial (Unwired) | [`types.ts`](../../packages/core/src/types.ts) (`PermissionDecision`, `permission.requested`/`resolved`), [`permission-engine.ts`](../../packages/sandbox/src/permission-engine.ts) (`PermissionEngine`, `clampPermission`), [`safety-reviewer.ts`](../../packages/sandbox/src/safety-reviewer.ts) (`SafetyReviewer`), [`server.ts`](../../packages/gateway/src/server.ts) (`requestPermission`) | Wire `PermissionEngine` + `SafetyReviewer` + `PluginHost` + `requestPermission()` into `StreamingToolExecutor.executeEntry()`; 4-mode `ApprovalMode` state machine (`/mode`, `Shift+Tab`, killswitches); persistent scoped grants in `SqliteStore`; 2-stage prompt-cached XML classifier omitting assistant prose + `DENIAL_LIMITS` (`3` consec / `20` total) circuit breaker; strict `SandboxBackend` gating for `full-auto`; TUI/ACP/Desktop approval UI. *(See [approval-modes-model-selector-and-rewind.md](./approval-modes-model-selector-and-rewind.md))* |
| **5** | **Model Selector & Multi-Provider Live Routing** | Stub / Missing | [`agent-engine.ts`](../../packages/core/src/agent-engine.ts) (`streamText`, `fallbackModels`, `isRetryableModelError`), [`plugin-host.ts`](../../packages/extensibility/src/plugin-host.ts) (`chat.params`), [`cli/index.ts`](../../packages/cli/src/index.ts#L266-L272) (`resolveModel` stub) | Real `@ai-sdk/{anthropic,openai,google,amazon-bedrock,openai-compatible}` adapters; `ModelRegistry` with capabilities/pricing & enterprise `availableModels` allowlist; precedence chain + `opusplan` context routing; `EffortLevel` (`low..max`); `FastMode` cooldown state machine; 529/429 fallback discarding orphan `StreamingToolExecutor` + stripping thinking signatures; per-subagent overrides & Two-Model Orchestrator Mode; live `/model` & ACP `session/set_model`. *(See [approval-modes-model-selector-and-rewind.md](./approval-modes-model-selector-and-rewind.md))* |
| **6** | **Point-in-Time Conversation + Workspace Restore** (`/rewind`) | Partial (Split Systems) | [`jsonl-tree.ts`](../../packages/storage/src/jsonl-tree.ts) (`JsonlTree`), [`shadow-git.ts`](../../packages/storage/src/shadow-git.ts) (`ShadowGit`), [`commands.ts`](../../packages/channels/src/cli/commands.ts) (`/undo`, `/redo`, `SnapshotQueue`), [`sqlite-store.ts`](../../packages/storage/src/sqlite-store.ts) (`head_entry_id`, `messages_fts`) | Atomic `CheckpointManager` unifying `JsonlTree` `checkpoint` entries + `SqliteStore` `checkpoints` index + ref-tagged `ShadowGit` (`checkoutSnapshot`, `diffSnapshots`, removing destructive linear truncation) + fast `FileHistory` pre-edit backups; `both \| conversation \| workspace` restore scopes + Redo + Fork + `partialCompact`; `session.rewound` event & interactive `/rewind` picker. *(See [approval-modes-model-selector-and-rewind.md](./approval-modes-model-selector-and-rewind.md))* |
| **7** | **Remote Container Spaces** *(Perplexity Space-Style)* | Minimal (Local Primitives) | [`seatbelt.ts`](../../packages/sandbox/src/backends/seatbelt.ts), [`bwrap.ts`](../../packages/sandbox/src/backends/bwrap.ts), [`docker.ts`](../../packages/sandbox/src/backends/docker.ts), [`microvm.ts`](../../packages/sandbox/src/backends/microvm.ts) (`MicroVmProvider`, `createSandboxBackend`), [`worktree-manager.ts`](../../packages/orchestration/src/worktree-manager.ts) | Persistent `Space` entity (pinned files, memory/instructions, MCP connectors, env image, cron triggers, shared artifacts); long-lived warm container lifecycle + port forwarding; concrete `GceSpotGvisorProvider` (Spot VM + `runsc` + GCS workspace sync + 15-min idle auto-stop + 30s preemption trap) & `CloudRunJobProvider`; zero-trust `UpstreamProxy` relay; `SandboxBackend` wired into `bash`. |
| **8** | **Multiplayer Human + Agent Orchestrator & Shared Memory Artifacts** | Partial (Single-User Multi-Agent) | [`subagent-orchestrator.ts`](../../packages/orchestration/src/subagent-orchestrator.ts), [`fork-agent.ts`](../../packages/orchestration/src/fork-agent.ts), [`coordinator.ts`](../../packages/orchestration/src/coordinator.ts), [`memory.ts`](../../packages/core/src/memory.ts), [`server.ts`](../../packages/gateway/src/server.ts), [`pairing.ts`](../../packages/gateway/src/pairing.ts) | Multi-human auth (Firebase Auth/JWT) + room RBAC (`owner`, `editor`, `viewer`, `approver`) + `actorId`/`actorType`; live presence, `@mention` routing, collaborative approval/steering arbitration; file-locked Swarm Mailboxes & Shared Task Graph + worker permission bubbling; collaborative versioned Shared Memory Artifacts (`etag` optimistic locking, human/agent provenance, Firestore sync) + background `AutoDream` consolidation. |
| **9** | **Cross-Platform CLI/Desktop Binary Packaging & Launch Website** | Missing | [`package.json`](../../package.json) (`bun test`, `tsc --noEmit`), [`packages/cli/package.json`](../../packages/cli/package.json) | `bun build --compile` pipeline (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `windows-x64`); Tauri/Electron Desktop installers + code-signing/notarization; GitHub Releases distribution + signed `latest.json` auto-updater (`harness upgrade`); Homebrew tap & `install.sh`/`install.ps1`; Firebase Hosting Launch Website + interactive docs + marketplace explorer. |
| **10** | **GCP <$40/mo Production Deployment** *(Docker, IaC, CI/CD)* | Missing | [`gateway/server.ts`](../../packages/gateway/src/server.ts) (local `127.0.0.1:18789` + `/health`) | Multi-stage slim `Dockerfile` (`oven/bun:1-alpine`, `0.0.0.0:$PORT`, `SIGTERM` drain); `StorageAdapter` (local SQLite vs. Firestore + Litestream/GCS); Terraform / `gcloud` bootstrap for Cloud Run (`min=0, max=3`), Firestore, GCS, Artifact Registry, Secret Manager, GCE Spot template, and `$25/$35/$40` Cloud Billing Budget + Pub/Sub auto-cap killswitch; structured GCP Cloud Logging. |

# Claude Code (`src/`) — End-to-End Technical Architecture Analysis

> Grounded directly in the local source tree at `/Users/kunalkumar/Desktop/src`. Every file path, symbol name, and behavioral detail below was observed in the source files.

---

## 1. Overview & Codebase Structure

Claude Code is a TypeScript/React (Ink) agentic coding harness built with Bun (`bun:bundle` compile-time `feature()` dead-code elimination). Its architecture separates **session/lifecycle ownership** (`QueryEngine`), **stateless-per-turn agentic loop** (`query`), **typed tool contracts & concurrency-aware execution** (`Tool`, `StreamingToolExecutor`, `toolOrchestration`), **multi-agent orchestration** (`Task`, `AgentTool`, `coordinatorMode`, Teams/Swarms), **declarative marketplace/plugin/MCP registries** (`reconciler.ts`, `officialRegistry.ts`), **point-in-time checkpointing** (`utils/fileHistory.ts`), **native-accelerated terminal diffs & IDE bridges** (`color-diff-napi`, `ink/`, `useDiffInIDE`), and **distributed/containerized remote execution** (`bridge/`, `remote/`, `server/`, `upstreamproxy/`).

### Top-Level Directory & Core File Layout

| Path | Role |
| :--- | :--- |
| `QueryEngine.ts` | Owns conversation lifecycle and session state (`QueryEngine`, `ask()`, `submitMessage()`): `mutableMessages`, `FileStateCache` (`readFileState`), token/cost accumulation, `permissionDenials`, transcript persistence (`recordTranscript()`), and typed `SDKMessage` streaming. |
| `query.ts` | Core `while (true)` agentic turn loop (`query()`, `queryLoop()`): pre-API compaction pipeline, model streaming, tool execution dispatch, error recovery (413, `max_output_tokens`, 529 `FallbackTriggeredError`), stop hooks, and token budget continuation. |
| `query/` | Turn-loop helpers: `config.ts` (`buildQueryConfig()`), `deps.ts` (`productionDeps()`), `stopHooks.ts` (`handleStopHooks()`), `tokenBudget.ts` (`createBudgetTracker()`, `checkTokenBudget()`). |
| `Tool.ts` | Core tool interface (`Tool`, `ToolDef`, `buildTool()`, `ToolUseContext`, `ToolPermissionContext`, `ToolResult`) with fail-closed defaults (`isConcurrencySafe: false`, `isReadOnly: false`). |
| `tools.ts` & `tools/` | Tool registry (`getAllBaseTools()`) and ~40+ built-in tools (`AgentTool`, `BashTool`, `FileReadTool`, `FileEditTool`, `FileWriteTool`, `NotebookEditTool`, `GlobTool`, `GrepTool`, `MCPTool`, `SkillTool`, `ToolSearchTool`, `TeamCreateTool`, `SendMessageTool`, `EnterWorktreeTool`, `TaskStopTool`, etc.). |
| `context.ts` | System/user context builders (`getSystemContext()`, `getUserContext()`, `getGitStatus()`), memoized per conversation and injected into API calls. |
| `state/` | React/external store state (`AppState.tsx`, `AppStateStore.ts`, `store.ts`, `selectors.ts`) managing permissions, MCP clients, active tasks, file history, and UI state. |
| `Task.ts`, `tasks.ts`, `tasks/` | Unified background/async task model (`TaskType`, `TaskStatus`, `generateTaskId()`, `getAllTasks()`) with implementations: `LocalShellTask`, `LocalAgentTask`, `RemoteAgentTask`, `InProcessTeammateTask`, `DreamTask`, `LocalWorkflowTask`, `MonitorMcpTask`. |
| `coordinator/` | `coordinatorMode.ts` (`isCoordinatorMode()`, `getCoordinatorUserContext()`, `getCoordinatorSystemPrompt()`): orchestrator mode that delegates research/implementation/verification to async `worker` subagents. |
| `services/` | Core platform services: `tools/` (`StreamingToolExecutor.ts`, `toolOrchestration.ts`, `toolExecution.ts`, `toolHooks.ts`), `compact/` (`autoCompact.ts`, `microCompact.ts`, `compact.ts`, `sessionMemoryCompact.ts`), `mcp/` (`client.ts`, `MCPConnectionManager.tsx`, `SdkControlTransport.ts`, `InProcessTransport.ts`, `officialRegistry.ts`, `vscodeSdkMcp.ts`), `api/` (`withRetry.ts`), `plugins/` (`pluginOperations.ts`), `autoDream/`, `extractMemories/`, `teamMemorySync/`. |
| `skills/` & `plugins/` | Skill loading (`loadSkillsDir.ts`, `bundledSkills.ts`, `mcpSkillBuilders.ts`) and built-in/bundled plugins (`builtinPlugins.ts`, `bundled/`), paired with `utils/plugins/` (`reconciler.ts`, `marketplaceManager.ts`, `pluginLoader.ts`, `schemas.ts`). |
| `hooks/` & `utils/permissions/` | React permission hooks (`useCanUseTool.ts`, `useSettingsChange.ts`, `swarmWorkerHandler.ts`) and permission evaluation/auto-classifier (`permissions.ts`, `yoloClassifier.ts`, `classifierDecision.ts`, `denialTracking.ts`). |
| `components/` & `ink/` | In-tree custom Ink fullscreen renderer (`ink/`), syntax-highlighted diffs (`StructuredDiff.tsx`, `StructuredDiff/colorDiff.ts`, `components/diff/DiffDialog.tsx`), and rewind picker (`components/MessageSelector.tsx`). |
| `memdir/` | Persistent personal auto-memory & org team memory (`memdir.ts`, `paths.ts`, `memoryScan.ts`, `findRelevantMemories.ts`, `teamMemPaths.ts`, `teamMemPrompts.ts`) anchored on `MEMORY.md`. |
| `bridge/`, `remote/`, `server/` | Remote-control CCR bridge (`bridgeMain.ts`, `replBridge.ts`, `replBridgeTransport.ts`, `bridgeApi.ts`, `sessionRunner.ts`), cloud session client (`RemoteSessionManager.ts`, `SessionsWebSocket.ts`), and WebSocket direct connect (`directConnectManager.ts`). |
| `upstreamproxy/` & `utils/sandbox/` | Zero-trust container credential MITM relay (`upstreamproxy.ts`, `relay.ts`) and OS process sandboxing (`sandbox-adapter.ts`). |
| `entrypoints/` & `cli/` | Entrypoints (`entrypoints/cli.tsx`, `entrypoints/agentSdkTypes.ts`, `entrypoints/sdk/controlTypes.ts`) and CLI/headless transports (`cli/transports/HybridTransport.ts`, `WebSocketTransport.ts`, `SSETransport.ts`, `cli/structuredIO.ts`, `cli/handlers/plugins.ts`). |

### High-Level Component Architecture

```mermaid
flowchart TB
    subgraph Surfaces["Execution & Client Surfaces"]
        TUI["Interactive Ink TUI (ink/ + screens/REPL.tsx)"]
        SDK["Headless / SDK / Print Mode (QueryEngine.ask)"]
        IDE["18-IDE Bridges (~/.claude/ide/*.lock + vscodeSdkMcp)"]
        CCR["Remote Control & Direct Connect (bridge/ + server/)"]
    end

    subgraph Core["Session & Turn Runtime"]
        QE["QueryEngine.ts (History, FileStateCache, Usage, Transcript)"]
        QL["queryLoop (query.ts: Compaction -> API -> Tools -> StopHooks)"]
        MOD["Model Router (model.ts, effort.ts, fastMode.ts, withRetry.ts)"]
        FH["File History & Rewind (fileHistory.ts + MessageSelector.tsx)"]
    end

    subgraph Exec["Tooling, Permissions & Isolation"]
        STE["StreamingToolExecutor & toolOrchestration (cap 10)"]
        PERM["Permission Pipeline (Rules + 2-Stage Auto XML Classifier)"]
        HOOKS["Lifecycle Hooks (27 HookEvents: Pre/PostToolUse, Stop...)"]
        SBX["OS Sandbox (Seatbelt / bwrap) & UpstreamProxy MITM"]
    end

    subgraph Ext["Extensibility & Multi-Agent"]
        REG["Marketplace Reconciler & Plugin Loader (reconciler.ts)"]
        MCP["MCP Multiplexer (stdio/HTTP/SSE/WS/IDE + Official Registry)"]
        SWARM["Coordinator & Teams/Swarms (TeamCreate, Mailboxes, Tasks)"]
        MEM["Memory & Consolidation (memdir/, teamMemorySync, autoDream)"]
    end

    Surfaces <--> QE
    QE <--> QL
    QL <--> MOD
    QE <--> FH
    QL --> STE
    STE <--> HOOKS
    HOOKS <--> PERM
    PERM --> SBX
    QL <--> SWARM
    SWARM <--> MEM
    REG --> MCP
    REG --> HOOKS
    STE <--> MCP
```

---

## 2. Core Engine, Execution Surfaces & Turn Loop

### 2.1 Execution Surfaces & Entrypoints
`entrypoints/cli.tsx` routes CLI invocations via fast-path checks before full module evaluation:
- **Interactive Ink TUI**: Default terminal UI powered by `ink/` and `components/`, using `AppStateProvider` (`state/AppState.tsx`) and `MCPConnectionManager` (`services/mcp/MCPConnectionManager.tsx`).
- **Headless / SDK / Print Mode**: Driven by `QueryEngine` (`QueryEngine.ts`) and `ask()`. Emits typed `SDKMessage` streams (`assistant`, `user`, `stream_event`, `system` init/compact_boundary/api_retry, `tool_use_summary`, `result`) and supports `structuredIO` / `jsonSchema` (`SYNTHETIC_OUTPUT_TOOL_NAME`).
- **Bridge / Remote Control Mode**: Triggered via `claude remote-control` (`rc`, `remote`, `sync`, `bridge` in `entrypoints/cli.tsx`), running `bridge/bridgeMain.ts` to expose the local machine as a remote session environment, or `bridge/replBridge.ts` to mirror an active interactive REPL.
- **Direct Connect / Server Mode**: `server/directConnectManager.ts` (`DirectConnectSessionManager`) connects over WebSocket to stream NDJSON `StdoutMessage` events and handle `control_request` (`can_use_tool`) round-trips.
- **Specialized Sub-modes**: `--claude-in-chrome-mcp`, `--chrome-native-host`, `--computer-use-mcp`, and `--daemon-worker` (`entrypoints/cli.tsx`).

### 2.2 `QueryEngine` (Conversation Lifecycle & Cost Tracking)
`QueryEngine` (`QueryEngine.ts`) maintains conversation-scoped state (`mutableMessages`, `readFileState` via `FileStateCache`, `totalUsage`, `permissionDenials`, `discoveredSkillNames`, `loadedNestedMemoryPaths`). On `submitMessage(prompt)`:
1. Resolves model (`parseUserSpecifiedModel` / `getMainLoopModel`), `ThinkingConfig`, and `fetchSystemPromptParts()` + `getCoordinatorUserContext()` + `loadMemoryPrompt()`.
2. Processes input via `processUserInput()` (handling slash commands, local commands, and attachments). If `shouldQuery` is `false`, yields local command outputs and returns `result`.
3. Persists initial user messages via `recordTranscript()` and `flushSessionStorage()` (enabling `--resume` even on mid-turn crash), then yields `buildSystemInitMessage()`.
4. Iterates `for await (const message of query(...))`, normalizing messages (`normalizeMessage()`), updating `totalUsage` (`NonNullableUsage`: `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) from `stream_event` (`message_start`/`message_delta`/`message_stop`), handling `compact_boundary` GC (`splice`), and enforcing `maxBudgetUsd` (`error_max_budget_usd`), `taskBudget` (`output_config.task_budget` across compaction boundaries), and `MAX_STRUCTURED_OUTPUT_RETRIES` via `cost-tracker.ts` (`getTotalCost()`, `getModelUsage()`).
5. Validates terminal state via `isResultSuccessful(result, lastStopReason)` and yields the final `result` (`success` or `error_during_execution`).

### 2.3 `queryLoop` & Multi-Tier Compaction Pipeline (`query.ts`)
`queryLoop()` is a `while (true)` generator with immutable `QueryParams` and per-iteration `State`:
1. **Pre-API Context Pipeline** (ordered from least destructive to lossy summarization):
   - `getMessagesAfterCompactBoundary(messages)`
   - `applyToolResultBudget()` — enforces aggregate tool-result size budget (persisting oversized outputs to disk).
   - `snipCompactIfNeeded()` (feature `HISTORY_SNIP`) — lightweight history snipping.
   - `microcompact()` (`services/compact/microCompact.ts`) — clears old tool result contents for `COMPACTABLE_TOOLS` (or uses `CACHED_MICROCOMPACT` cache edits).
   - `contextCollapse.applyCollapsesIfNeeded()` (feature `CONTEXT_COLLAPSE`) — projects collapsed views without losing granular history.
   - `autocompact()` (`services/compact/autoCompact.ts`) — triggers `compactConversation()` or `trySessionMemoryCompaction()` when tokens exceed `getAutoCompactThreshold(model)` (`effectiveContextWindow - AUTOCOMPACT_BUFFER_TOKENS`), guarded by a `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3` circuit breaker.
2. **Blocking Limit Guard**: Checks `calculateTokenWarningState(...).isAtBlockingLimit` when reactive compact/collapse do not own overflow.
3. **Model Streaming & Fallback**: Calls `deps.callModel()` inside a `FallbackTriggeredError` retry loop. If a streaming fallback occurs, yields `tombstone` messages for partial assistant blocks, discards `StreamingToolExecutor`, strips thinking signatures if needed (`stripSignatureBlocks()`), and retries with `fallbackModel`.
4. **Error Withholding & Recovery**: Withholds recoverable errors (`prompt_too_long`, media-size errors, `max_output_tokens`) during streaming:
   - On 413: first tries `contextCollapse.recoverFromOverflow()`, then `reactiveCompact.tryReactiveCompact()`.
   - On `max_output_tokens`: escalates to `ESCALATED_MAX_TOKENS` (64k) once, then injects up to `MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 3` continuation prompts.
5. **Turn Completion vs. Continuation**:
   - If `!needsFollowUp` (no `tool_use` blocks): runs `handleStopHooks()` (`query/stopHooks.ts`), then `checkTokenBudget()` (`query/tokenBudget.ts` under feature `TOKEN_BUDGET`), or returns `{ reason: 'completed' }`.
   - If `needsFollowUp`: finishes tool execution, drains `queuedCommandsSnapshot` via `getAttachmentMessages()` (strictly *after* tools so `tool_result` and user messages never interleave), consumes asynchronously prefetched memory (`startRelevantMemoryPrefetch()`) and skill attachments, calls `refreshTools()`, checks `maxTurns`, and advances `state = next`.

### 2.4 End-to-End Turn Sequence

```mermaid
sequenceDiagram
    actor User
    participant QE as "QueryEngine.submitMessage (QueryEngine.ts)"
    participant QL as "queryLoop (query.ts)"
    participant Compact as "Pre-API Pipeline (autoCompact / microCompact)"
    participant API as "deps.callModel (API Stream)"
    participant STE as "StreamingToolExecutor / runTools (services/tools/)"
    participant Exec as "runToolUse (toolExecution.ts)"
    participant Hooks as "toolHooks.ts / canUseTool"

    User->>QE: "submitMessage(prompt)"
    QE->>QE: "processUserInput() & recordTranscript()"
    QE-->>User: "yield system init message"
    QE->>QL: "query(messages, systemPrompt, tools, canUseTool)"

    loop "while (true) turn iteration"
        QL->>Compact: "applyToolResultBudget -> snip -> microcompact -> collapse -> autocompact"
        Compact-->>QL: "messagesForQuery"
        QL->>API: "deps.callModel(messagesForQuery, tools, signal)"

        loop "streaming response chunks"
            API-->>QL: "AssistantMessage (text / thinking / tool_use)"
            QL-->>QE: "yield assistant / stream_event"
            opt "streamingToolExecution && tool_use block"
                QL->>STE: "addTool(toolBlock, message)"
                STE->>STE: "processQueue() (parallel if isConcurrencySafe, else barrier)"
                STE->>Exec: "runToolUse()"
                Exec->>Hooks: "Zod parse -> validateInput -> PreToolUse -> canUseTool"
                Hooks-->>Exec: "allow / updatedInput / deny"
                Exec->>Exec: "tool.call() -> PostToolUse hooks"
                Exec-->>STE: "progress & tool_result"
                STE-->>QL: "getCompletedResults()"
            end
        end

        alt "needsFollowUp == true (tool_use blocks present)"
            QL->>STE: "getRemainingResults() or runTools()"
            STE-->>QL: "remaining tool_result & contextModifiers"
            QL->>QL: "getAttachmentMessages() + memory/skill prefetch + refreshTools()"
            QL->>QL: "state = next (nextTurnCount)"
        else "needsFollowUp == false"
            QL->>QL: "handleStopHooks() / checkTokenBudget()"
            QL-->>QE: "return { reason: 'completed' }"
        end
    end

    QE->>QE: "isResultSuccessful() & flushSessionStorage()"
    QE-->>User: "yield SDKResultMessage (success / error)"
```

---

## 3. Tool Calling, Concurrency & Execution Pipeline

### 3.1 Multi-Stage Tool Execution (`Tool.ts`, `services/tools/toolExecution.ts`)
`buildTool()` (`Tool.ts`) defaults `isConcurrencySafe` and `isReadOnly` to `false` (fail-closed). Read-only tools (`FileReadTool`, `GrepTool`, `GlobTool`) explicitly opt into `isConcurrencySafe: () => true`. Every `tool_use` flows through `runToolUse()` (`services/tools/toolExecution.ts`):
1. **Zod Schema Validation**: `tool.inputSchema.safeParse(input)`, emitting `buildSchemaNotSentHint()` if a deferred tool was called without prior `ToolSearchTool` discovery.
2. **Semantic Input Validation**: `tool.validateInput?.()`.
3. **Speculative Bash Classifier**: `startSpeculativeClassifierCheck()` begins classifying Bash invocations early to hide latency.
4. **`PreToolUse` Hooks**: `runPreToolUseHooks()` can allow, deny, modify input (`hookUpdatedInput`), or halt continuation.
5. **Permission Resolution**: `resolveHookPermissionDecision()` combines hook verdicts, rule-based checks (`checkRuleBasedPermissions()`), and `canUseTool()` (interactive UI prompt, auto-mode classifier, or SDK control request).
6. **`PermissionDenied` Hooks**: `executePermissionDeniedHooks()` fires on auto-mode classifier denials, optionally signaling retry.

### 3.2 Concurrency Partitioning & Streaming Execution (`toolOrchestration.ts`, `StreamingToolExecutor.ts`)
- **Non-Streaming Batch Partitioning (`services/tools/toolOrchestration.ts`)**: `partitionToolCalls()` groups consecutive concurrency-safe tools into parallel batches (`runToolsConcurrently()`, bounded by `CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY`, default `10` via `all()`), while each non-concurrency-safe tool forms a singleton serial batch (`runToolsSerially()`). If `inputSchema.safeParse` or `isConcurrencySafe()` throws, both `StreamingToolExecutor` and `toolOrchestration` fall back to `false`. `contextModifier` updates from concurrent tools are queued by `toolUseID` and applied deterministically in original block order after the batch completes.
- **Streaming Execution (`services/tools/StreamingToolExecutor.ts`)**:
  - `canExecuteTool()` allows a tool to start only if no tools are executing, or if `tool.isConcurrencySafe` is `true` and *all* currently executing tools are also `isConcurrencySafe`. Non-concurrent tools act as a serial barrier (`if (!tool.isConcurrencySafe) break`).
  - Results are buffered in `tools: TrackedTool[]` and yielded strictly in original `tool_use` order (`getCompletedResults()`), while `pendingProgress` messages stream immediately.
  - **Hierarchical `AbortController`s & Sibling Isolation**: Uses `toolUseContext.abortController` -> `siblingAbortController` -> `toolAbortController`. If a `Bash` tool errors, `StreamingToolExecutor` aborts `siblingAbortController` with `'sibling_error'` to kill dependent sibling shell commands without aborting the parent query. Conversely, if a user rejects a permission dialog, `toolAbortController` bubbles up to `toolUseContext.abortController` to end the turn cleanly.
  - **Mid-Execution User Interrupts**: Tools declare `interruptBehavior(): 'cancel' | 'block'`. When a user submits a new message mid-turn (`signal.reason === 'interrupt'`), only `'cancel'` tools are aborted while `'block'` tools run to completion.

---

## 4. Approval Modes & Auto-Mode Classifier

### 4.1 The 6 Permission Modes & Cycling (`types/permissions.ts`, `utils/permissions/`)
- **`EXTERNAL_PERMISSION_MODES`**: `default`, `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions`.
- **`INTERNAL_PERMISSION_MODES`**: adds `auto` (gated by `feature('TRANSCRIPT_CLASSIFIER')`, alongside internal type `'bubble'`).
- **Shift+Tab Cycling (`utils/permissions/getNextPermissionMode.ts`)**:
  - External users: `default` → `acceptEdits` → `plan` → (`bypassPermissions` if available, else `auto` if gate enabled) → `default`.
  - Internal (`USER_TYPE === 'ant'`): `default` → `bypassPermissions` / `auto` → `default`.
  - Transitions funnel through `transitionPermissionMode()` (`utils/permissions/permissionSetup.ts`), which manages plan-mode attachments, `setAutoModeActive()`, and **dangerous rule stripping**: `stripDangerousPermissionsForAutoMode()` stashes overly broad allow rules (e.g., `Bash(*)`, `Bash(python:*)`, `PowerShell(*)`, `Agent(*)`) in `strippedDangerousRules` when entering `auto` mode, and `restoreDangerousPermissions()` restores them upon exit.
- **Remote Killswitches (`utils/permissions/bypassPermissionsKillswitch.ts`, `autoModeState.ts`)**:
  - `checkAndDisableBypassPermissionsIfNeeded()` checks remote policy/Statsig gate once before the first query.
  - `checkAndDisableAutoModeIfNeeded()` / `verifyAutoModeGateAccess()` re-runs on mount and whenever model or fastMode changes; sets `autoModeCircuitBroken` in `utils/permissions/autoModeState.ts` if disabled via `tengu_auto_mode_config`.

### 4.2 Rule Grammar & Exact Evaluation Order (`utils/permissions/permissions.ts`, `permissionRuleParser.ts`)
Rules come from 8 sources (`PERMISSION_RULE_SOURCES`): `userSettings`, `projectSettings`, `localSettings`, `flagSettings`, `policySettings`, `cliArg`, `command`, `session` (with `shouldAllowManagedPermissionRulesOnly()` clearing all non-policy sources). Syntax supports `"ToolName"` or `"ToolName(content)"` with escaped parentheses (`\(`, `\)`, `\\`) and legacy tool aliases (`Task` → `Agent`, `KillShell` → `TaskStop`, etc.).

**Evaluation order in `hasPermissionsToUseToolInner` / `hasPermissionsToUseTool`:**
1. **Step 1a**: Tool-wide `deny` rule (`getDenyRuleForTool`) → immediate `deny`.
2. **Step 1b**: Tool-wide `ask` rule (`getAskRuleForTool`) → `ask` (except sandboxed `Bash` when `autoAllowBashIfSandboxed` is enabled).
3. **Step 1c**: Tool-specific `tool.checkPermissions(parsedInput, context)` (per-subcommand Bash parsing, path checks, `acceptEdits` working-directory check).
4. **Step 1d**: Tool returned `deny` → immediate `deny`.
5. **Step 1e**: `tool.requiresUserInteraction()` + `ask` → always prompts (even in `bypassPermissions`).
6. **Step 1f**: Content-specific `ask` rule (`decisionReason.type === 'rule'` & `ruleBehavior === 'ask'`) → bypass-immune `ask`.
7. **Step 1g**: Path safety checks (`decisionReason.type === 'safetyCheck'`, e.g., `.git/`, `.claude/`, `.vscode/`, shell configs) → bypass-immune `ask`.
8. **Step 2a**: `bypassPermissions` mode (or `plan` mode when started with `isBypassPermissionsModeAvailable`) → `allow`.
9. **Step 2b**: Tool-wide `allow` rule (`toolAlwaysAllowedRule`) → `allow`.
10. **Step 3**: Convert `passthrough` → `ask`.
11. **Post-inner mode handling** (on `ask` decisions):
    - `dontAsk` mode → automatic `deny` (`DONT_ASK_REJECT_MESSAGE`).
    - `auto` mode (when `TRANSCRIPT_CLASSIFIER` active):
      1. **PowerShell guard**: requires explicit approval unless `POWERSHELL_AUTO_MODE` is enabled.
      2. **`acceptEdits` fast path**: simulates `tool.checkPermissions` under `mode: 'acceptEdits'` (explicitly excluding `Agent` and `REPL` tools so glue JS or subagent spawns cannot bypass classification). If allowed → skips LLM classifier (`fastPath: 'acceptEdits'`).
      3. **Static safe-tool allowlist** (`SAFE_YOLO_ALLOWLISTED_TOOLS` in `utils/permissions/classifierDecision.ts`): read-only tools (`Read`, `Grep`, `Glob`, `LSP`, `ToolSearch`, MCP resource reads), task/todo metadata tools, plan/UI tools, swarm coordination (`TeamCreate`, `TeamDelete`, `SendMessage`), and `Sleep` → skips classifier (`fastPath: 'allowlist'`).
      4. **LLM Transcript Classifier (`classifyYoloAction` in `utils/permissions/yoloClassifier.ts`)**.
    - Headless/background agents (`shouldAvoidPermissionPrompts`): runs `PermissionRequest` hooks via `runPermissionRequestHooksForHeadlessAgent()`; if no hook decides → `deny` (`AUTO_REJECT_MESSAGE`).

### 4.3 Two-Stage Prompt-Cached XML Classifier & `DENIAL_LIMITS` (`yoloClassifier.ts`, `denialTracking.ts`)
- **Transcript Projection (`buildTranscriptEntries`)**: Serializes user text messages and assistant `tool_use` blocks (encoded via each tool's `toAutoClassifierInput`), **deliberately omitting assistant prose text** so the model cannot prompt-inject or socially engineer its own safety classifier.
- **Customizable Policy Rules (`AutoModeRules`)**: `settings.autoMode` supports `allow[]`, `soft_deny[]`, and `environment[]` arrays injected into `<user_*_to_replace>` tags in the classifier system prompt (`auto_mode_system_prompt.txt` + `permissions_external.txt` / `permissions_anthropic.txt`).
- **Two-Stage XML Classifier (`classifyYoloActionXml`)** (controlled by `tengu_auto_mode_config.twoStageClassifier`: `'both' | 'fast' | 'thinking'` or fallback single-stage `classify_result` tool_use):
  - **Stage 1 (`fast`)**: `max_tokens: 64`, `temperature: 0`, `stop_sequences: ['</block>']`, suffix `"Err on the side of blocking. <block> immediately."` If `<block>no</block>` → allows immediately with minimal latency.
  - **Stage 2 (`thinking`)**: Triggered only when Stage 1 blocks (or is unparseable) in `'both'` mode. Shares the exact prompt-cached system + transcript + action prefix (`cache_control` placed on the action block for a guaranteed Stage 2 cache hit), running with `max_tokens: 4096` and `<thinking>` chain-of-thought to clear false positives before emitting `<block>yes|no</block><reason>...</reason>`.
- **Fail-Closed & Denial Circuit Breaker (`utils/permissions/denialTracking.ts`)**:
  - Parse failures or API errors fail closed (`shouldBlock: true`; controlled by `tengu_iron_gate_closed` for unavailability).
  - `DENIAL_LIMITS`: `maxConsecutive: 3`, `maxTotal: 20`. When exceeded (`shouldFallbackToPrompting`), interactive sessions fall back to a human approval prompt (`handleDenialLimitExceeded`), while headless agents throw `AbortError`. Async subagents isolate counts in `context.localDenialTracking`.

```mermaid
sequenceDiagram
    participant Agent as "Main / Subagent Loop"
    participant Perm as "hasPermissionsToUseTool()"
    participant Fast as "acceptEdits / Safe Allowlist"
    participant S1 as "Classifier Stage 1 (Fast XML)"
    participant S2 as "Classifier Stage 2 (CoT XML)"
    participant Human as "User / Denial Tracker"

    Agent->>Perm: "Tool call (name, input)"
    Perm->>Perm: "Steps 1a-1g (Deny/Ask rules, SafetyChecks)"
    alt "Mode == auto & result == ask"
        Perm->>Fast: "Check acceptEdits sim & SAFE_YOLO_ALLOWLISTED_TOOLS"
        alt "Fast-path hit"
            Fast-->>Agent: "ALLOW (0 classifier tokens)"
        else "Needs classification"
            Perm->>S1: "Transcript (no assistant text) + Action + cache_control"
            alt "<block>no</block>"
                S1-->>Agent: "ALLOW (stage: fast)"
            else "<block>yes</block>"
                Perm->>S2: "Same cached prefix + XML_S2_SUFFIX (<thinking>)"
                alt "<block>no</block>"
                    S2-->>Agent: "ALLOW (false positive cleared)"
                else "<block>yes</block>"
                    S2->>Human: "recordDenial() (limits: 3 consec / 20 total)"
                    alt "Limit exceeded (interactive)"
                        Human-->>Agent: "Fallback to manual ASK prompt"
                    else "Under limit"
                        S2-->>Agent: "DENY with reason"
                    end
                end
            end
        end
    end
```

---

## 5. Model Selector, Effort Levels, Fast Mode & 529 Fallback

### 5.1 Priority Chain, Aliases & Runtime Routing (`utils/model/`)
- **Resolution Priority (`getUserSpecifiedModelSetting` & `getMainLoopModel` in `utils/model/model.ts`)**:
  1. In-session override (`getMainLoopModelOverride()` via `/model` or `/config`)
  2. Startup CLI flag (`--model`)
  3. `ANTHROPIC_MODEL` environment variable
  4. Persisted `settings.model`
  5. Subscription-aware default (`getDefaultMainLoopModelSetting()`): Opus 4.6 (`[1m]` when `isOpus1mMergeEnabled()`) for Max / Team Premium subscribers; Sonnet 4.6 (Sonnet 4.5 on 3P providers) for Pro / Team Standard / Enterprise / PAYG.
- **Model Aliases (`utils/model/aliases.ts`)**: `sonnet`, `opus`, `haiku`, `best`, `sonnet[1m]`, `opus[1m]`, `opusplan`.
- **Context-Aware Runtime Routing (`getRuntimeMainLoopModel` in `utils/model/model.ts`)**:
  - `opusplan` automatically routes to **Opus** during `permissionMode === 'plan'` (unless `exceeds200kTokens`) and Sonnet during execution.
  - `haiku` auto-upgrades to **Sonnet** in `plan` mode (`sonnetplan`).
- **Enterprise Allowlist (`utils/model/modelAllowlist.ts`)**: `isModelAllowed()` enforces `settings.availableModels` across three tiers: family wildcards (`opus`, `sonnet`, `haiku` — automatically narrowed if version-specific entries like `opus-4-5` coexist in the list), version prefixes (`opus-4-5`), and exact full IDs.
- **Live `/model` Command (`commands/model/model.tsx`)**: Opens `<ModelPicker>` or directly applies `/model <name|alias|default>`, validates custom IDs via `validateModel()`, checks 1M context entitlements (`checkOpus1mAccess`, `checkSonnet1mAccess`), updates `appState.mainLoopModel`, resets `mainLoopModelForSession`, and auto-toggles Fast Mode off if the newly selected model does not support it.

### 5.2 Effort Levels, Fast Mode Cooldown & 529 Fallback
- **Effort Levels (`utils/effort.ts`)**:
  - `EFFORT_LEVELS = ['low', 'medium', 'high', 'max']` (plus integer budgets for internal builds).
  - Precedence in `resolveAppliedEffort()`: `CLAUDE_CODE_EFFORT_LEVEL` env (`'unset'`/`'auto'` disables param) → `appState.effortValue` → `getDefaultEffortForModel(model)`.
  - Capability gating: `modelSupportsEffort()` (Opus 4.6, Sonnet 4.6, 3P overrides via `get3PModelCapabilityOverride`); `modelSupportsMaxEffort()` (Opus 4.6 only — `'max'` is session-scoped for external users via `toPersistableEffort()` and clamped to `'high'` on non-Opus models).
- **Fast Mode (`utils/fastMode.ts`)**:
  - 1P-only, Opus 4.6-only (`isFastModeSupportedByModel`), gated by org status, extra-usage billing, and GrowthBook killswitch (`tengu_penguins_off`).
  - **Automatic Cooldown State Machine**: `FastModeRuntimeState` transitions between `{ status: 'active' }` and `{ status: 'cooldown', resetAt, reason: 'rate_limit' | 'overloaded' }` via `triggerFastModeCooldown()`, emitting `onCooldownTriggered` / `onCooldownExpired` signals and automatically resuming fast mode once `Date.now() >= resetAt`.
- **Automatic 529 Fallback Model (`services/api/withRetry.ts` → `query.ts`)**:
  - In `withRetry.ts`, consecutive HTTP `529` overloaded errors increment `consecutive529Errors`; reaching `MAX_529_RETRIES` when `options.fallbackModel` is set throws `FallbackTriggeredError(originalModel, fallbackModel)`. Non-foreground background queries (`!shouldRetry529(querySource)`) drop immediately on 529 to avoid retry amplification.
  - `query.ts` catches `FallbackTriggeredError`: switches `currentModel` and `toolUseContext.options.mainLoopModel` to `fallbackModel`, emits synthetic missing `tool_result` blocks for any aborted stream (`yieldMissingToolResultBlocks`), discards and recreates `StreamingToolExecutor` so orphan `tool_use_id`s never leak, strips model-bound thinking signatures (`stripSignatureBlocks`), emits a user-visible warning system message, and retries cleanly.
- **Subagent Model Overrides (`utils/model/agent.ts`)**:
  - `getAgentModel(agentModel, parentModel, toolSpecifiedModel, permissionMode)` precedence: `CLAUDE_CODE_SUBAGENT_MODEL` env → `toolSpecifiedModel` → agent frontmatter `agentModel` → `'inherit'`.
  - **Tier-preservation & Bedrock Residency**: `aliasMatchesParentTier()` ensures bare family aliases (`opus`/`sonnet`/`haiku`) inherit the parent's exact version string (preventing unexpected downgrades on 3P providers), while `applyParentRegionPrefix()` propagates Bedrock cross-region prefixes (`us.`, `eu.`) unless the agent explicitly pinned its own region.

---

## 6. Point-in-Time `/rewind` & File Checkpointing

### 6.1 Per-Turn File Snapshot Engine (`utils/fileHistory.ts`)
Enabled by default in interactive sessions (`globalConfig.fileCheckpointingEnabled !== false`, opt-in for SDK via `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING`):
- **Data Structures**:
  - `FileHistoryState`: `{ snapshots: FileHistorySnapshot[], trackedFiles: Set<string>, snapshotSequence: number }` (capped at `MAX_SNAPSHOTS = 100` in memory; `snapshotSequence` increments monotonically for UI diff-stat reactivity).
  - `FileHistorySnapshot`: `{ messageId: UUID, trackedFileBackups: Record<trackingPath, FileHistoryBackup>, timestamp: Date }`.
  - `FileHistoryBackup`: `{ backupFileName: string | null, version: number, backupTime: Date }` (`null` represents a file that did not exist at that turn).
- **Disk Storage & Capture**:
  - Backups live at `~/.claude/file-history/<sessionId>/<sha256(filePath).slice(0,16)>@v<version>` using async `fs/promises.copyFile` + `chmod` (avoiding heap OOM on large files) with lazy `mkdir`.
  - **Pre-edit Capture (`fileHistoryTrackEdit`)**: Called *before* mutations in `FileEditTool.ts`, `FileWriteTool.ts`, `NotebookEditTool.ts`, and `BashTool.tsx`. Retroactively records the pre-edit `@v1` backup (or `null` for newly created files) into the most recent turn's snapshot and appends an update record to the session JSONL log via `recordFileHistorySnapshot(messageId, snapshot, true)`.
  - **Turn-Boundary Snapshots (`fileHistoryMakeSnapshot`)**: Called on every user prompt submission (`utils/handlePromptSubmit.ts`, `screens/REPL.tsx`, `QueryEngine.ts`). Checks every file in `trackedFiles` via `checkOriginFileChanged()` (fast-pathing on `mode`, `size`, and `mtimeMs < backupStats.mtimeMs` before content comparison); unchanged files reuse prior backup references, modified files create `@v(N+1)`, and deleted files record `backupFileName: null`. Also fire-and-forgets `notifyVscodeSnapshotFilesUpdated()`.
- **Session Resume Portability (`copyFileHistoryForResume`, `fileHistoryRestoreStateFromLog`)**: Hard-links (`fs/promises.link`, falling back to `copyFile`) backup files from `~/.claude/file-history/<oldSessionId>/` into `<newSessionId>/` and re-records snapshots in the new session log.

### 6.2 Rewind & Partial-Compact Flows (`commands/rewind/rewind.ts`, `components/MessageSelector.tsx`, `screens/REPL.tsx`)
Triggered via `/rewind` (or double-Escape), opening `<MessageSelector>` with all selectable user turns and inline per-turn diff stats (`computeDiffStatsBetweenMessages`, `fileHistoryGetDiffStats`):
1. `both` (**Restore code and conversation**): Runs `fileHistoryRewind()` then `handleRestoreMessage()`.
2. `conversation` (**Restore conversation only**): Calls `rewindConversationTo(message)` in `screens/REPL.tsx`, which slices `messages` to `prev.slice(0, messageIndex)`, mints a fresh `conversationId = randomUUID()`, resets `resetMicrocompactState()` & `resetContextCollapse()`, restores `toolPermissionContext.mode` from `message.permissionMode`, clears stale prompt suggestions, and repopulates the prompt input box (`setInputValue`, `setInputMode`) and pasted images (`setPastedContents`) for editing/resubmission.
3. `code` (**Restore code only**): Calls `fileHistoryRewind()` → `applySnapshot()`. For each file in `trackedFiles`, looks up the target snapshot's backup (or `getBackupFileNameFirstVersion()` if first edited *after* the target turn), unlinking the file if `backupFileName === null` or restoring content + mode via `restoreBackup()` when `checkOriginFileChanged()` is true.
4. `summarize` / `summarize_up_to` (**Summarize from here / up to here**): Runs `partialCompactConversation(compactMessages, messageIndex, ..., feedback, direction)` with optional inline user instructions, inserting a compact boundary marker without losing earlier turns.
5. `nevermind`: Cancels.
- **Prompt History (`history.ts`)**: Persists submitted prompts and paste references (`[Pasted text #N +M lines]`, `[Image #N]`) to `~/.claude/history.jsonl` with lockfile protection and external hash-addressed paste storage (`utils/pasteStore.ts`).

```mermaid
sequenceDiagram
    participant User
    participant REPL as "screens/REPL.tsx"
    participant Tools as "FileEdit / FileWrite / Bash"
    participant FH as "utils/fileHistory.ts"
    participant Disk as "~/.claude/file-history/"

    User->>REPL: "Submit Prompt (Turn T1, uuid=M1)"
    REPL->>FH: "fileHistoryMakeSnapshot(M1)"
    FH->>Disk: "Record snapshot M1 in session log"
    Tools->>FH: "fileHistoryTrackEdit(fileA, M1) [before edit]"
    FH->>Disk: "copyFile(fileA -> hash@v1) + chmod"
    User->>REPL: "Submit Prompt (Turn T2, uuid=M2)"
    REPL->>FH: "fileHistoryMakeSnapshot(M2)"
    FH->>Disk: "copyFile(fileA -> hash@v2)"
    User->>REPL: "/rewind -> Select M1 (Restore code and conversation)"
    REPL->>FH: "fileHistoryRewind(M1)"
    FH->>Disk: "applySnapshot(M1) -> restore hash@v1 (unlink where backup==null)"
    REPL->>REPL: "rewindConversationTo(M1) -> slice messages, reset microcompact, restore mode & input"
```

---

## 7. Extensibility: Marketplace Reconciler, Plugin/MCP Registries, Skills & Hooks

### 7.1 Marketplace Reconciler: Declarative Intent vs. Materialized State
Claude Code decouples plugin/marketplace configuration into two layers reconciled idempotently on startup:

| Layer | Storage Locations | Key Modules & Symbols |
| :--- | :--- | :--- |
| **Intent Layer** (what *should* exist) | Settings cascade (`userSettings`, `projectSettings`, `localSettings`, `flagSettings`, `policySettings`) + `--add-dir` (`extraKnownMarketplaces`, `enabledPlugins`) + implicit official fallback | `utils/plugins/marketplaceManager.ts` (`getDeclaredMarketplaces`, `saveMarketplaceToSettings`, `getMarketplaceDeclaringSource`) |
| **Materialized State Layer** (what *is* installed) | `~/.claude/plugins/known_marketplaces.json`, `~/.claude/plugins/installed_plugins.json` (V1→V2 multi-scope array), `~/.claude/plugins/cache/{marketplace}/{plugin}/{version}/` (plus ZIP cache & read-only seed dirs) | `utils/plugins/marketplaceManager.ts` (`loadKnownMarketplacesConfig`, `saveKnownMarketplacesConfig`, `addMarketplaceSource`), `utils/plugins/pluginLoader.ts` (`getVersionedCachePath`, `probeSeedCache`, `loadAllPlugins`, `loadAllPluginsCacheOnly`), `utils/plugins/installedPluginsManager.ts` (`loadInstalledPluginsV2`) |
| **Reconciler** | Diffs intent vs. state (canonicalizing git worktree paths via `findCanonicalGitRoot`), installs missing marketplaces or re-clones on `sourceChanged`, skips fallback declarations if already materialized | `utils/plugins/reconciler.ts` (`diffMarketplaces`, `reconcileMarketplaces`) |
| **Pure Operations API** | Shared by CLI (`claude plugin ...` in `cli/handlers/plugins.ts`) and interactive TUI (`/plugin` in `commands/plugin/plugin.tsx` → `PluginSettings.tsx` / `ManagePlugins.tsx` / `BrowseMarketplace.tsx`) | `services/plugins/pluginOperations.ts` (`installPluginOp`, `uninstallPluginOp`, `setPluginEnabledOp`, `enablePluginOp`, `disablePluginOp`, `updatePluginOp`) |

### 7.2 Catalog & Manifest Schemas (`utils/plugins/schemas.ts`)
All schemas use Zod v4 (`lazySchema` for startup performance). Unknown top-level fields on `PluginManifestSchema` and `PluginMarketplaceEntrySchema` are stripped rather than rejected so future fields do not break older clients; nested configs (`userConfig`, `channels`, `lspServers`) remain `.strict()`.
- **9 `MarketplaceSourceSchema` Variants** (discriminated union on `source`):
  1. `url`: Direct URL to `marketplace.json` + optional custom `headers`.
  2. `github`: `{ repo: "owner/repo", ref?, path?, sparsePaths? }` (cone-mode git sparse checkout for monorepos).
  3. `git`: `{ url, ref?, path?, sparsePaths? }` (supports Azure DevOps / CodeCommit URLs without `.git`).
  4. `npm`: `{ package }` (validated by `NpmPackageNameSchema`).
  5. `file`: Local read-only file path (`isLocalMarketplaceSource`).
  6. `directory`: Local read-only directory path (`isLocalMarketplaceSource`).
  7. `settings`: Inline synthetic marketplace declared directly inside `settings.json` (`{ name, plugins: SettingsMarketplacePluginSchema[], owner? }`).
  8. `hostPattern` *(policy-only matcher for `strictKnownMarketplaces` / `blockedMarketplaces`)*: Regex against extracted hostname via `extractHostFromSource`.
  9. `pathPattern` *(policy-only matcher)*: Regex against local `file`/`directory` paths.
- **6 `PluginSourceSchema` Variants** (per-plugin source in `marketplace.json`):
  1. `./relative-path` (local to marketplace root)
  2. `npm` (`package`, `version`, `registry`)
  3. `pip` (`package`, `version`, `registry`)
  4. `url` (git URL + `ref`/`sha`)
  5. `github` (`owner/repo` + `ref`/`sha`)
  6. `git-subdir` (`url`, `path`, `ref`, `sha` — cloned via partial clone `--filter=tree:0`)
- **`PluginMarketplaceSchema` (`marketplace.json`)**: `name` (`MarketplaceNameSchema`), `owner`, `plugins: PluginMarketplaceEntrySchema[]` (`strict` defaults to `true` requiring `plugin.json`; `strict: false` lets the marketplace entry provide the full manifest), `forceRemoveDeletedPlugins`, `metadata.{pluginRoot, version, description}`, and `allowCrossMarketplaceDependenciesOn` (non-transitive allowlist for cross-marketplace deps).
- **`PluginManifestSchema` (`plugin.json`)**:
  - Metadata: `name`, `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords`, `dependencies` (`DependencyRefSchema`).
  - Capabilities: `commands` (`CommandMetadataSchema`), `agents`, `skills`, `hooks` (`HooksSchema`), `outputStyles`, `mcpServers` (`.json`, `.mcpb`/`.dxt` `McpbPath`, inline `Record<string, McpServerConfig>`, or array supplementing `.mcp.json`), `lspServers` (`LspServerConfigSchema` with `stdio`/`socket` & `restartOnCrash`), `channels` (`notifications/claude/channel`), `userConfig` (non-sensitive persisted in `settings.json`, sensitive stored in OS keychain / `.credentials.json` and substituted as `${user_config.KEY}` / `CLAUDE_PLUGIN_OPTION_<KEY>`), and allowlisted `settings` (`PluginSettingsSchema`).
- **`InstalledPluginsFileSchemaV2`**: Maps `"plugin@marketplace"` (`PluginIdSchema`) to an **array** of `PluginInstallationEntrySchema` across scopes (`managed | user | project | local`), allowing multiple versions per project/scope.

### 7.3 Security Boundaries, Official MCP Registry, Skills & Hooks
- **Anti-Impersonation & Enterprise Policy**:
  - `ALLOWED_OFFICIAL_MARKETPLACE_NAMES` reserves official names (`claude-plugins-official`, `anthropic-marketplace`, `agent-skills`, etc.); `isBlockedOfficialName()` blocks non-ASCII homographs (`NON_ASCII_PATTERN`) and lookalike regexes (`BLOCKED_OFFICIAL_NAME_PATTERN`); `validateOfficialNameSource()` enforces that reserved names originate from `github.com/anthropics/`.
  - `utils/plugins/marketplaceHelpers.ts` (`getStrictKnownMarketplaces()`, `getBlockedMarketplaces()`, `isSourceAllowedByPolicy()`) and `utils/plugins/pluginPolicy.ts` (`isPluginBlockedByPolicy()`, `isRestrictedToPluginOnly()`) enforce org lock-downs across CLI, install, and UI.
- **Dependencies & Privilege Stripping**:
  - `utils/plugins/dependencyResolver.ts` (`resolveDependencyClosure`, `verifyAndDemote`, `findReverseDependents`) resolves transitive dependencies and demotes plugins whose dependencies fail to load.
  - **`utils/plugins/loadPluginAgents.ts` Security Boundary**: `loadAgentFromFile()` namespaces agents as `pluginName:[subdir:]agentName`, substitutes `${CLAUDE_PLUGIN_ROOT}` and non-sensitive `${user_config.X}`, and **explicitly strips `permissionMode`, `hooks`, and `mcpServers`** from plugin agent frontmatter so third-party agent markdown files cannot silently escalate privileges beyond install-time manifest approval.
- **Official MCP Registry & Transports**:
  - `services/mcp/officialRegistry.ts`: `prefetchOfficialMcpUrls()` fetches `https://api.anthropic.com/mcp-registry/v0/servers?version=latest&visibility=commercial` into a normalized URL set queried fail-closed by `isOfficialMcpUrl()`.
  - `utils/plugins/mcpPluginIntegration.ts` & `mcpbHandler.ts` merge `.mcp.json`, manifest `mcpServers`, and `.mcpb`/`.dxt` bundles.
  - `services/mcp/client.ts` connects to `stdio`, `sse`, `http` (`StreamableHTTPClientTransport`), `ws`, `sdk` (`SdkControlTransport`), `in-process` (`InProcessTransport`), IDE (`sse-ide`, `ws-ide`), and `claudeai-proxy` servers, supporting OAuth (`auth.ts`, `xaa.ts`) and URL elicitations (`elicitationHandler.ts`, `-32042` errors), refreshed between turns via `refreshTools()`.
- **Skills (`skills/loadSkillsDir.ts`, `bundledSkills.ts`, `mcpSkillBuilders.ts`)**: Loads markdown skills across 6 layers (`policySettings`, `userSettings` `~/.claude/skills`, `projectSettings` `.claude/skills`, `plugin`, `bundled`, `mcp`), deduplicating symlinks via `realpath()` (`getFileIdentity()`). Frontmatter supports `allowed-tools`, `model`, `effort`, `hooks`, and inline shell execution (`executeShellCommandsInPrompt()`), with full bodies loaded lazily.
- **Hooks (`utils/plugins/loadPluginHooks.ts`, `services/tools/toolHooks.ts`, `utils/hooks.ts`)**: Supports all 27 `HookEvent` types (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `PermissionDenied`, `SubagentStart`, `Stop`, `StopFailure`, `PreCompact`/`PostCompact`, `TeammateIdle`, `TaskCreated`, `WorktreeCreate`, `FileChanged`, etc.) with atomic `clearRegisteredPluginHooks()` + `registerHookCallbacks()` swaps and `pruneRemovedPluginHooks()` cleanup.

```mermaid
sequenceDiagram
    participant Settings as "Settings Cascade (Intent)"
    participant Reconciler as "reconciler.ts"
    participant Mgr as "marketplaceManager.ts"
    participant Loader as "pluginLoader.ts"
    participant Sub as "Agents / Hooks / MCP Loaders"

    Settings->>Reconciler: "getDeclaredMarketplaces()"
    Reconciler->>Mgr: "loadKnownMarketplacesConfig()"
    Reconciler->>Reconciler: "diffMarketplaces(declared, materialized)"
    loop "Missing or sourceChanged"
        Reconciler->>Mgr: "addMarketplaceSource(source)"
        Mgr->>Mgr: "isSourceAllowedByPolicy() + validateOfficialNameSource()"
        Mgr-->>Reconciler: "Clone/fetch to ~/.claude/plugins/marketplaces/"
    end
    Loader->>Mgr: "getPluginByIdCacheOnly(pluginId)"
    Loader->>Loader: "probeSeedCache() / copyPluginToVersionedCache()"
    Loader->>Loader: "verifyAndDemote(dependencies)"
    Loader->>Sub: "loadPluginAgents (strip perms/hooks/mcp) + loadPluginHooks + loadPluginMcpServers"
```

---

## 8. Terminal Diffs, Ink Renderer, 18-IDE Bridges & Remote Control

### 8.1 High-Performance Terminal Diffs & Custom Ink Renderer
- **Native Rust NAPI Syntax-Highlighted Diffs (`components/StructuredDiff.tsx`, `components/StructuredDiff/colorDiff.ts`)**:
  - Wraps `color-diff-napi` (`ColorDiff`, `ColorFile`, `getSyntaxTheme`), falling back to `StructuredDiffFallback` if disabled via `CLAUDE_CODE_SYNTAX_HIGHLIGHT=0` or `settings.syntaxHighlightingDisabled`.
  - Maintains a module-level `WeakMap<StructuredPatchHunk, Map<string, CachedRender>>` (`RENDER_CACHE`, capped at 4 width/dim variants per hunk) so toggling transcript mode (`Ctrl+O`) remounts diffs in $O(1)$ time.
  - **Two-Column `<NoSelect>` + `<RawAnsi>` Layout**: In fullscreen mode, pre-splits lines via `sliceAnsi` into a non-selectable gutter column (`<NoSelect fromLeftEdge><RawAnsi /></NoSelect>`) and a selectable code column (`<RawAnsi />`), replacing $6N$ Yoga layout nodes with 2 leaves while letting users drag-select code cleanly without copying line numbers.
- **Interactive `/diff` Dialog (`components/diff/DiffDialog.tsx`, `DiffFileList.tsx`, `DiffDetailView.tsx`)**: Switches between live `git diff` (`useDiffData`) and per-turn session diffs (`useTurnDiffs(messages)`), supporting file-list vs. word-level detail navigation (`diff:previousSource`, `diff:nextSource`, `diff:viewDetails`, `diff:back`) for untracked, binary, and large/truncated files.
- **In-Tree Custom Ink Engine (`ink/`)**: Implements a fullscreen 2D screen buffer & diffing engine (`screen.ts`, `frame.ts`, `optimizer.ts`), mouse hit-testing & native text selection (`selection.ts`, `hit-test.ts`), search highlighting (`searchHighlight.ts`), OSC 8 hyperlinks (`supports-hyperlinks.ts`), BiDi text (`bidi.ts`), Kitty/modern terminal I/O (`termio/`, `terminal-querier.ts`), and native terminal notifications (`useTerminalNotification.ts`).

### 8.2 18-IDE Lock Discovery & Bidirectional Diff Review (`utils/ide.ts`, `hooks/useDiffInIDE.ts`, `vscodeSdkMcp.ts`)
- **Lockfile Discovery (`utils/ide.ts`)**:
  - Supports **18 IDEs** (`vscode`, `cursor`, `windsurf`, and 15 JetBrains IDEs via `supportedIdeConfigs`).
  - IDE extensions write `~/.claude/ide/<port>.lock` containing `{ workspaceFolders, pid, ideName, transport: 'ws' | 'sse', runningInWindows, authToken }`.
  - `detectIDEs` cleans up stale lockfiles (PID liveness + TCP port probe), matches workspace folders (including Windows↔WSL path conversion via `WindowsToWSLConverter` & `checkWSLDistroMatch`), and verifies ancestor PID chains (`makeAncestorPidLookup`) to bind to the enclosing IDE instance.
- **Interactive IDE Diff Review (`hooks/useDiffInIDE.ts`)**: Calls IDE MCP RPC `openDiff` (`callIdeRpc('openDiff', ..., ideClient)`) to open proposed file edits in a side-by-side editor diff tab where the user can edit, accept, or reject, and closes the tab on resolution via `callIdeRpc('close_tab', { tab_name }, ideClient)`.
- **Bidirectional VS Code SDK MCP Channel (`services/mcp/vscodeSdkMcp.ts`)**: `setupVscodeSdkMcp()` attaches to `claude-vscode`, receives `log_event` telemetry, pushes `experiment_gates` (including `tengu_auto_mode_state`), and pushes real-time `file_updated` notifications (`notifyVscodeFileUpdated`) whenever file history snapshots change.

### 8.3 Remote Control / CCR Bridge & Direct Connect (`bridge/`, `server/`)
1. **Remote Control Bridge (`bridge/replBridge.ts`, `bridge/bridgeMain.ts`, `bridge/replBridgeTransport.ts`)**:
   - **Single-session REPL bridge (`replBridge.ts`)** mirrors an active interactive CLI session to claude.ai; **Multi-session daemon (`bridgeMain.ts`, `runBridgeLoop`)** polls `bridgeApi.ts` and spawns isolated child CLI processes (`sessionRunner.ts`, `createSessionSpawner()`, up to `SPAWN_SESSIONS_DEFAULT = 32`), optionally in isolated git worktrees (`createAgentWorktree()`), with JWT refresh (`createTokenRefreshScheduler()`) and `FlushGate` message ordering.
   - **Dual Transport Abstraction (`ReplBridgeTransport`)**:
     - **v1 (`createV1ReplTransport`)**: `HybridTransport` (`cli/transports/HybridTransport.ts` — WebSocket reads + HTTP POST writes to Session-Ingress).
     - **v2 CCR (`createV2ReplTransport`)**: `SSETransport` (reads with `from_sequence_num` / `Last-Event-ID` high-water mark carryover) + `CCRClient` (batched writes via `SerialBatchEventUploader`, 20s heartbeats, `PUT /worker` state including `requires_action` for pending permission prompts, and `POST /worker/events/{id}/delivery` ack tracking).
   - Handles inbound prompts, `control_request` (`can_use_tool`, `interrupt`, `set_model`, `set_permission_mode`, `set_max_thinking_tokens`), and bounded UUID deduplication (`BoundedUUIDSet`).
2. **Direct Connect Server (`server/directConnectManager.ts`, `createDirectConnectSession.ts`)**: `DirectConnectSessionManager` connects directly over WebSocket (`wsUrl` with optional Bearer token) speaking NDJSON `--input-format stream-json` / `StdoutMessage` (`user`, `control_request` / `can_use_tool`, `control_response`, `interrupt`) without cloud Session-Ingress relay.

---

## 9. Multi-Agent Teams, Swarms, Fork Subagents & Auto-Dream Memory

### 9.1 Subagents, Fork Prefix-Sharing & Task Registry
- **Unified Task Registry (`Task.ts`, `tasks.ts`, `tasks/`)**: Every async unit of work is tracked in `AppState` with a typed prefix ID (`b` = `local_bash`, `a` = `local_agent`, `r` = `remote_agent`, `t` = `in_process_teammate`, `w` = `local_workflow`, `m` = `monitor_mcp`, `d` = `dream`) and lifecycle status (`pending` | `running` | `completed` | `failed` | `killed`).
- **Subagent Execution (`tools/AgentTool/runAgent.ts`, `tasks/LocalAgentTask/LocalAgentTask.tsx`)**: `runAgent()` creates an isolated `ToolUseContext` via `createSubagentContext()` (no-op `setAppState` for async subagents, `setAppStateForTasks` pointing to root store, and isolated `localDenialTracking`), supports frontmatter `mcpServers` (`initializeAgentMcpServers()`) and hooks (`registerFrontmatterHooks()`), writes sidechain transcripts (`recordSidechainTranscript()`), and delivers background completions via scoped `<task-notification>` XML (`enqueuePendingNotification()`).
- **Fork Subagents (`tools/AgentTool/forkSubagent.ts`)**: Under `FORK_SUBAGENT` when `subagent_type` is omitted, `FORK_AGENT` inherits the parent's `renderedSystemPrompt`, exact tool pool (`useExactTools`), and conversation history. `buildForkedMessages()` substitutes a constant `FORK_PLACEHOLDER_RESULT` for all parent `tool_use` blocks so parallel fork children share a byte-identical KV-cache prefix, guarded against recursion via `isInForkChild()`.

### 9.2 Coordinator Mode vs. Agent Swarms / Teams

| Feature | Coordinator Mode (`coordinator/coordinatorMode.ts`) | Agent Swarms / Teams (`tools/TeamCreateTool/`, `tools/SendMessageTool/`, `utils/swarm/`) |
| :--- | :--- | :--- |
| **Activation** | `feature('COORDINATOR_MODE')` + `CLAUDE_CODE_COORDINATOR_MODE=1` (persisted per session via `matchSessionMode`) | `isAgentSwarmsEnabled()` + `TeamCreateTool` |
| **Topology** | Hub-and-spoke: coordinator has only `Agent`, `SendMessage`, `TaskStop`, PR subscriptions; spawns `worker` subagents enforcing Research → Synthesis → Implementation → Verification; workers return `<task-notification>` XML | Named peer team (`~/.claude/teams/<team>/config.json` `TeamFile`) with a `team-lead` and named teammates (`agent@team`) |
| **Execution Backends** | In-process async `LocalAgentTask` subagents | `utils/swarm/backends/registry.ts` (`detectAndGetBackend`): **tmux panes** (`TmuxBackend`), **iTerm2 native panes** (`ITermBackend` via `it2` CLI), or **in-process concurrent teammates** (`InProcessBackend` isolated via Node `AsyncLocalStorage` in `utils/teammateContext.ts`) |
| **Shared State & Coordination** | Optional permissionless scratchpad directory (`tengu_scratch`) injected by `getCoordinatorUserContext()` | Shared file-locked Task List (`~/.claude/tasks/<teamName>/*.json`) + per-agent file-locked Mailboxes (`~/.claude/teams/<team>/inboxes/<agent>.json`) |

- **File-Locked Mailboxes (`utils/teammateMailbox.ts`, `tools/SendMessageTool/SendMessageTool.ts`)**: Each teammate mailbox JSON is guarded by `proper-lockfile` (`LOCK_OPTIONS`: 10 retries, 5–100ms backoff). Supports point-to-point (`to: "researcher"`), broadcast (`to: "*"`), local Unix-domain-socket peers (`uds:<socket-path>` under `feature('UDS_INBOX')`), Remote Control peers (`bridge:<session-id>`), and structured protocol payloads (`shutdown_request`, `shutdown_response`, `plan_approval_response`).
- **Shared Task Graph (`utils/tasks.ts`)**: `TaskSchema` (`{ id, subject, description, activeForm?, owner?, status: 'pending' | 'in_progress' | 'completed', blocks, blockedBy, metadata? }`) stored as individual JSON files under `~/.claude/tasks/<taskListId>/` with a `.highwatermark` file preventing ID reuse and an exclusive lock (`retries: 30`, ~2.6s budget). `getTaskListId()` resolves in priority order: `CLAUDE_CODE_TASK_LIST_ID` → `AsyncLocalStorage` `teammateCtx.teamName` → `CLAUDE_CODE_TEAM_NAME` → `leaderTeamName` → `sessionId`.
- **Swarm Worker Permission Bubbling (`hooks/toolPermission/handlers/swarmWorkerHandler.ts`)**: When a worker needs tool approval, `handleSwarmWorkerPermission()` checks the bash classifier, registers a callback via `registerPermissionCallback()`, dispatches a request via `sendPermissionRequestViaMailbox()`, sets `pendingWorkerRequest` in UI state, and suspends until resolved (`createResolveOnce` + `abortController`).

### 9.3 Persistent Memory (`memdir/`), Team Memory Sync & Auto-Dream
- **Personal Auto Memory (`memdir/memdir.ts`, `memdir/memoryTypes.ts`, `context.ts`)**: Stored at `~/.claude/projects/<sanitized-cwd>/memory/` with `MEMORY.md` (`ENTRYPOINT_NAME`) capped at `MAX_ENTRYPOINT_LINES = 200` and `MAX_ENTRYPOINT_BYTES = 25_000` (`truncateEntrypointContent()`), acting as a one-line-per-topic index to typed markdown files (`user`, `feedback`, `project`, `reference`). During `queryLoop()`, `startRelevantMemoryPrefetch()` runs asynchronously once per turn and deduplicates against `readFileState` via `filterDuplicateMemoryAttachments()`. `context.ts` (`getUserContext()`) discovers `CLAUDE.md` and memory files (`getMemoryFiles()`, `getClaudeMds()`), respecting `CLAUDE_CODE_DISABLE_CLAUDE_MDS` and `--bare`.
- **Org-Wide Team Memory Sync (`memdir/teamMemPaths.ts`, `services/teamMemorySync/index.ts`, `secretScanner.ts`)**:
  - Stored locally at `<autoMemPath>/team/` (gated by `feature('TEAMMEM')` + `tengu_herring_clock`), scoped per GitHub repo slug.
  - **Hardened Path Validation (`teamMemPaths.ts`)**: Rejects null bytes, URL-encoded traversals, Unicode NFKC fullwidth traversal attacks (`．．／`), backslashes, and symlink escapes via `realpathDeepestExisting()`.
  - **Delta Sync Protocol**: `GET /api/claude_code/team_memory?repo={owner/repo}` (server wins per-key, ETag conditional requests) and `?view=hashes` (`sha256:<hex>` checksums); `PUT /api/claude_code/team_memory?repo={owner/repo}` uploads changed keys only after scanning via `scanForSecrets()`, enforcing `MAX_FILE_SIZE_BYTES = 250_000` and sequential `MAX_PUT_BODY_BYTES = 200_000` batches while dynamically adapting `serverMaxEntries` from structured 413 responses.
- **Auto-Dream Background Consolidation (`services/autoDream/autoDream.ts`, `consolidationPrompt.ts`, `tasks/DreamTask/DreamTask.ts`)**:
  - Spawns a forked read-restricted background subagent (`runForkedAgent` with `createAutoMemCanUseTool(memoryRoot)` and read-only Bash) after passing three ordered gates (cheapest first): (1) **Time gate** (`hoursSince >= minHours`, default 24h via `tengu_onyx_plover`), (2) **Session gate** (throttled to every 10 min; `listSessionsTouchedSince(lastAt)` excluding current session $\ge$ `minSessions`, default 5), and (3) **Cross-process lock** (`tryAcquireConsolidationLock()`, rolled back via `rollbackConsolidationLock()` on failure/kill).
  - Executes a **4-Phase Consolidation Prompt** (`buildConsolidationPrompt`): **Phase 1 Orient** → **Phase 2 Gather recent signal** → **Phase 3 Consolidate** (merge into topic files, resolve relative dates to absolute dates, drop contradictions) → **Phase 4 Prune and index** (`MEMORY.md` $\le$ 200 lines / 25KB).

```mermaid
sequenceDiagram
    participant Lead as "Team Lead (User + Agent)"
    participant TeamFS as "~/.claude/teams/ & tasks/"
    participant Worker as "Teammate (tmux / iTerm2 / AsyncLocalStorage)"
    participant Dream as "autoDream Forked Agent"
    participant Cloud as "Team Memory API"

    Lead->>TeamFS: "TeamCreateTool -> write config.json + resetTaskList()"
    Lead->>Worker: "Spawn teammate + assign task in tasks/<team>/1.json"
    Worker->>TeamFS: "Lock & claim task + writeToMailbox(team-lead)"
    Worker->>TeamFS: "sendPermissionRequestViaMailbox() [if tool needs approval]"
    Lead->>Worker: "Approve via mailbox -> Worker resumes tool execution"
    Note over Lead,Dream: "Post-turn housekeeping (>=24h & >=5 sessions & lock acquired)"
    Dream->>Dream: "Phase 1 Orient -> Phase 2 Gather -> Phase 3 Consolidate -> Phase 4 Prune MEMORY.md"
    Lead->>Cloud: "PUT /api/claude_code/team_memory (secret-scanned sha256 deltas <=200KB)"
```

---

## 10. Remote Containers, Teleport, OS Sandboxing & UpstreamProxy

### 10.1 Cloud Remote Sessions & Bi-Directional Teleport (`remote/`, `utils/teleport.tsx`, `utils/teleport/gitBundle.ts`)
- **Cloud Remote Session Client (`remote/RemoteSessionManager.ts`, `remote/SessionsWebSocket.ts`)**:
  - `SessionsWebSocket` connects to `wss://<api>/v1/sessions/ws/<sessionId>/subscribe?organization_uuid=...` with OAuth Bearer headers (supporting Bun native WebSocket and Node `ws` with corporate proxy + mTLS via `getWebSocketProxyAgent` / `getWebSocketTLSOptions`), 30s pings, permanent-reject detection (`4003`), and transient compaction retries (`4001`, up to 3x).
  - `RemoteSessionManager` receives `SDKMessage` streams and `control_request` (`can_use_tool`) / `control_cancel_request` frames over WS (bridged locally via `remotePermissionBridge.ts` and `sdkMessageAdapter.ts`), while sending user messages via HTTP POST (`sendEventToRemoteSession`). Supports `viewerOnly` mode (`claude assistant`).
- **Bi-Directional Teleport**:
  - **Local → Remote (`teleportToRemote`)**: Generates a title and `claude/<slug>` branch via Haiku (`generateTitleAndBranch`), optionally seeds the remote container via `createAndUploadGitBundle()`, and launches a remote session.
  - **3-Tier Git Bundle Seeding (`createAndUploadGitBundle`)**:
    1. Captures tracked WIP via `git stash create` → `git update-ref refs/seed/stash` without touching the working tree.
    2. Runs a 3-tier size-fallback chain (`_bundleWithFallback`, default cap `100MB` via `tengu_ccr_bundle_max_bytes`): `git bundle create --all` → `HEAD` + `refs/seed/stash` → parentless `git commit-tree` snapshot (`refs/seed/root`).
    3. Uploads to `/v1/files` (`uploadFile`), cleans `refs/seed/*`, and attaches `seed_bundle_file_id` to `SessionContext`.
  - **Remote → Local (`teleportResumeCodeSession`, `teleportFromSessionsAPI`)**: Validates clean git state (`validateGitState`), verifies repo match (`validateSessionRepository`), fetches session logs via OAuth (`getSessionLogsViaOAuth`), checks out the remote branch (`checkOutTeleportedSessionBranch`), and injects a synthetic resume meta message (`createTeleportResumeUserMessage`).

### 10.2 OS-Level Process Sandboxing (`utils/sandbox/sandbox-adapter.ts`)
Wraps `@anthropic-ai/sandbox-runtime` (`BaseSandboxManager`, `SandboxViolationStore`) using macOS Seatbelt (with automatic violation log monitoring) and Linux/WSL `bubblewrap` (`bwrap`) + `socat` (warning on unsupported Linux glob patterns via `getLinuxGlobPatternWarnings()`):
- **Unified Settings-to-Sandbox Translation (`convertToSandboxRuntimeConfig`)**:
  - Translates `WebFetch(domain:...)` rules and `sandbox.network.allowedDomains` into `NetworkRestrictionConfig`; enforces `allowManagedDomainsOnly` inside `wrappedCallback` so org policies cannot be bypassed interactively.
  - Translates `Edit`/`Read` rules (`resolvePathPatternForSandbox`) and `sandbox.filesystem.{allowWrite,denyWrite,allowRead,denyRead}` (`resolveSandboxFilesystemPath`) into `FsReadRestrictionConfig` / `FsWriteRestrictionConfig`.
  - **Anti-Escape Hardening**: Unconditionally adds all `settings.json` files (across `SETTING_SOURCES` + current `cwd`), `getManagedSettingsDropInDir()`, and `.claude/skills` to `denyWrite` so sandboxed bash commands cannot alter Claude's settings or inject auto-loaded skills.
  - Live-reloads config via `settingsChangeDetector.subscribe()` → `BaseSandboxManager.updateConfig()`, supports `autoAllowBashIfSandboxed`, `excludedCommands` (`addToExcludedCommands`), `areSandboxSettingsLockedByPolicy()`, and post-command bare-git scrubbing (`cleanupAfterCommand`).

### 10.3 Zero-Trust Container Credential Proxy (`upstreamproxy/upstreamproxy.ts`, `upstreamproxy/relay.ts`)
Inside a CCR cloud container (`CLAUDE_CODE_REMOTE=1` & `CCR_UPSTREAM_PROXY_ENABLED=1`), Claude Code injects org credentials into outbound HTTPS requests without ever exposing raw secrets to the container filesystem or agent:
1. **Heap-Only Token & Dump Lock (`initUpstreamProxy`)**: Reads `/run/ccr/session_token` into heap memory, then invokes Linux `prctl(PR_SET_DUMPABLE, 0)` via `bun:ffi` (`libc.so.6`) so a prompt-injected `gdb -p $PPID` or `ptrace` cannot dump the token from the parent process heap.
2. **MITM CA Trust Bundle (`downloadCaBundle`)**: Fetches the CCR upstreamproxy CA certificate and concatenates it with `/etc/ssl/certs/ca-certificates.crt` into `~/.ccr/ca-bundle.crt`.
3. **CONNECT-over-WebSocket Relay (`startUpstreamProxyRelay` in `relay.ts`)**: Binds an ephemeral loopback TCP server (`127.0.0.1:0`, supporting `Bun.listen` with explicit backpressure tail-queueing and Node `net.createServer`), accepts HTTP `CONNECT` requests, opens an authenticated WebSocket (`Bearer <token>`) to `wss://<baseUrl>/v1/code/upstreamproxy/ws`, injects `Proxy-Authorization: Basic base64(sessionId:token)`, and frames bidirectional TCP traffic in hand-encoded `UpstreamProxyChunk` protobuf messages (`0x0a <varint len> <bytes>`, capped at `MAX_CHUNK_BYTES = 512KB`, 30s keepalive pings).
4. **Token Erasure & Subprocess Env Injection**: Unlinks `/run/ccr/session_token` *only after* the relay is listening, then injects `HTTPS_PROXY`, `NO_PROXY` (excluding loopback, RFC1918, IMDS `169.254.0.0/16`, `*.anthropic.com`, GitHub, npm/PyPI/crates/Go registries), `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, and `CURL_CA_BUNDLE` into all Bash/MCP/LSP/hook subprocesses via `getUpstreamProxyEnv()`.

```mermaid
sequenceDiagram
    participant Container as "CCR Container Startup"
    participant Proxy as "upstreamproxy.ts + relay.ts"
    participant Sub as "Agent Subprocess (curl/gh/etc.)"
    participant CCR as "CCR UpstreamProxy Server"
    participant Target as "External API (e.g. Datadog)"

    Container->>Proxy: "initUpstreamProxy()"
    Proxy->>Proxy: "Read /run/ccr/session_token (heap-only)"
    Proxy->>Proxy: "prctl(PR_SET_DUMPABLE, 0) via bun:ffi"
    Proxy->>CCR: "Download MITM CA -> ~/.ccr/ca-bundle.crt"
    Proxy->>Proxy: "Bind local HTTP CONNECT relay on 127.0.0.1:<port>"
    Proxy->>Container: "unlink(/run/ccr/session_token)"
    Sub->>Proxy: "HTTP CONNECT api.datadoghq.com:443 (via HTTPS_PROXY)"
    Proxy->>CCR: "WS Upgrade (Bearer token) + UpstreamProxyChunk(CONNECT + Basic auth)"
    CCR-->>Proxy: "200 Connection Established"
    Sub<<->>CCR: "TLS (trusted via SSL_CERT_FILE) tunneled in UpstreamProxyChunk"
    CCR->>Target: "MITM decrypt -> inject org credentials -> forward HTTPS"
```

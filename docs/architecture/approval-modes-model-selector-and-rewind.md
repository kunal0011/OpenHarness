# Approval Modes, Multi-Provider Live Model Selector & Point-in-Time Rewind Architecture (v2)

**Date:** 2026-12-10  
**Scope:** End-to-end architecture, TypeScript interfaces, runtime state machines, and sequence diagrams for three core v2 execution subsystems:
1. **Four Approval Modes** (`manual`, `agent-auto`, `classifier-auto`, `full-auto`) wired into `StreamingToolExecutor`.
2. **Multi-Provider Live Model Selector & Routing** (`@ai-sdk/*` adapters, effort, fast mode cooldown, 529/429 fallback, subagent overrides).
3. **Atomic Point-in-Time Conversation + Workspace Restore (`CheckpointManager`)** unifying `JsonlTree` DAG, ref-tagged `ShadowGit`, and `FileHistory`.

**Related Architecture Specs:**
- [v1 Codebase Audit & Gap Analysis](./v1-codebase-gap-analysis.md)
- [Marketplace, Custom Registries & Extensibility](./marketplace-and-registries.md)
- [Competitor Deep Dive: Codex, Copilot Agent & AGY](../research/harnesses/codex-agy-copilot.md)

---

## Part A: Four-Mode Approval & Execution Safety Pipeline

### A.1 Closing v1's Execution Bypass
In v1, [`StreamingToolExecutor.executeEntry()`](../../packages/tools/src/streaming-executor.ts#L413-L428) only checks `permissionCeiling === "deny" || entry.tool.permission === "deny"`, leaving [`PermissionEngine`](../../packages/sandbox/src/permission-engine.ts), [`SafetyReviewer`](../../packages/sandbox/src/safety-reviewer.ts), [`PluginHost`](../../packages/extensibility/src/plugin-host.ts), [`GatewayServer.requestPermission()`](../../packages/gateway/src/server.ts), and [`SandboxBackend`](../../packages/sandbox/src/backends/types.ts) completely unwired.

In v2, every tool invocation inside `StreamingToolExecutor.executeEntry()` passes through a unified, non-escalating `ToolApprovalPipeline` governed by a first-class **`ApprovalMode`** state machine.

### A.2 The Four Approval Modes

| Mode | CLI / UI Alias | Target Behavior & Fast Paths | Isolation / Circuit Breaker |
| :--- | :--- | :--- | :--- |
| **`manual`** | `default` / `ask` | Read-only tools allowed via `PermissionEngine` rules; all mutating, shell, network, or external MCP calls emit `permission.requested` and pause for user decision (*Allow once / Session / Tool+Prefix / Always deny*). | Fail-closed timeout; `safetyCheck` paths (`.git/`, `.harness/`, shell profiles) always prompt. |
| **`agent-auto`** | `acceptEdits` / `auto-edit` | Workspace-scoped file edits (`write`, `hashline_edit` inside `workspaceDir`) and **per-agent / per-tool allowlists** (`chat.tools.terminal.autoApprove` regex/command maps + persisted `SqliteStore` `permission_grants`) execute automatically. Escalations (outside-workspace writes, unlisted shell commands, network) prompt. | Per-agent tool ceilings (`clampPermission`); org-managed `deny` rules and `safetyCheck` paths remain bypass-immune. |
| **`classifier-auto`** | `auto` / `classifier` | Runs fast paths first (`acceptEdits` workspace check **excluding `Agent`/`REPL`** + `SAFE_ALLOWLISTED_TOOLS` read/plan/swarm metadata tools). Remaining `ask` actions are evaluated by a **2-Stage Prompt-Cached XML LLM Classifier** omitting all assistant prose. | Strips overly broad rules (`Bash(*)`, `Agent(*)`) on entry (`strippedDangerousRules`), restores on exit. **`DENIAL_LIMITS` (`3` consecutive / `20` total)** triggers interactive `manual` fallback or headless `AbortError`. |
| **`full-auto`** | `bypass` (sandboxed) | Suppresses interactive prompts for unattended runs inside workspace bounds. **Strictly gated:** refused at startup/switch unless an active `SandboxBackend` (`SeatbeltBackend`, `BwrapBackend`, `DockerBackend`, or `MicroVmBackend` GCE Spot+gVisor) enforces kernel/VM filesystem + network isolation. | Remote killswitch + org `requirements`/policy lockout (`allowFullAuto`); `requiresUserInteraction()` and `safetyCheck` guards remain bypass-immune unless explicitly inside disposable VM. |

### A.3 TypeScript Interfaces (`packages/sandbox/src/approval-pipeline.ts`)

```ts
import type { PermissionDecision, SessionId, ToolContext, TurnId } from "@harness/core";
import type { SandboxBackend, SandboxBackendName } from "./backends/types";

export type ApprovalMode =
  | "manual"
  | "agent-auto"
  | "classifier-auto"
  | "full-auto";

export type GrantScope = "once" | "session" | "workspace" | "global";

export interface ScopedPermissionGrant {
  id: string;
  scope: GrantScope;
  sessionId?: SessionId;
  agentRole?: string;       // Per-agent scoping (e.g., "researcher", "implementer")
  toolPattern: string;      // Exact tool or glob ("bash", "mcp__linear__*")
  commandPattern?: string;  // Regex or prefix (e.g. "/^npm test/")
  pathPrefix?: string;      // Workspace-relative prefix
  decision: PermissionDecision;
  expiresAt?: number;
}

export interface AutoModeRules {
  allow: string[];
  softDeny: string[];
  environment: string[];
}

export interface DenialTrackerState {
  consecutiveDenials: number;
  totalDenials: number;
  maxConsecutive: number; // default: 3
  maxTotal: number;       // default: 20
  circuitBroken: boolean;
}

export interface ClassifierProjectionEntry {
  role: "user" | "tool_use" | "tool_result";
  /**
   * Assistant prose is DELIBERATELY OMITTED to prevent the main model
   * from socially engineering or prompt-injecting its own safety classifier.
   */
  toolName?: string;
  classifierInput?: string; // Produced by tool.toAutoClassifierInput(args)
  text?: string;            // User prompt text only
}

export interface ClassifierDecision {
  shouldBlock: boolean;
  stage: "fast-path" | "stage1-fast" | "stage2-thinking" | "fail-closed";
  reason: string;
  cacheHit?: boolean;
}

export interface ToolApprovalRequest {
  sessionId: SessionId;
  turnId: TurnId;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  context: ToolContext;
  mode: ApprovalMode;
  agentRole: string;
  isHeadless: boolean;
  sandboxBackend?: SandboxBackend;
}

export interface ToolApprovalResult {
  decision: PermissionDecision;
  resolvedBy:
    | "policy-rule"
    | "safety-check"
    | "scoped-grant"
    | "plugin-hook"
    | "fast-path"
    | "classifier"
    | "human-prompt"
    | "sandbox-full-auto"
    | "circuit-breaker";
  reason: string;
  sandboxRequired: boolean;
  allowedSandboxBackends?: SandboxBackendName[];
}

export interface ApprovalPipeline {
  getMode(sessionId: SessionId): ApprovalMode;
  transitionMode(
    sessionId: SessionId,
    nextMode: ApprovalMode,
    actor: "user" | "policy" | "killswitch",
  ): Promise<{ mode: ApprovalMode; strippedRulesCount: number }>;
  evaluateToolCall(req: ToolApprovalRequest): Promise<ToolApprovalResult>;
}
```

### A.4 Two-Stage Prompt-Cached Classifier & Full Gate Sequence (`sequenceDiagram`)

1. **Deterministic Rules & Guards (`PermissionEngine` + `SafetyReviewer`):**
   - Check explicit `deny` rules → tool `checkPermissions()` → `requiresUserInteraction()` → content-specific `ask` rules → `safetyCheck` protected paths (`.git/`, `.harness/`, `.vscode/`, shell rc files) → heuristic `SafetyReviewer` patterns.
2. **Mode Evaluation & `PluginHost`:**
   - **`manual`:** Check `ScopedPermissionGrant` store → invoke `PluginHost.permission.ask` → emit `permission.requested` via `GatewayServer`/`App.tsx`/`AcpAdapter`.
   - **`agent-auto`:** Auto-allow workspace edits + matched per-agent/per-tool allowlists (`chat.tools.terminal.autoApprove` regexes and `ScopedPermissionGrant`); prompt on escalations.
   - **`classifier-auto`:**
     - **Fast Path:** Allow `SAFE_ALLOWLISTED_TOOLS` (read-only/plan/swarm coordination) and `acceptEdits` workspace simulation (explicitly *excluding* `Agent` and `execute_code`/`REPL` so code-execution/subagent spawns cannot bypass review).
     - **Stage 1 (`fast`):** Call lightweight classifier model (`max_tokens: 64`, `temperature: 0`, `stop_sequences: ["</block>"]`) over `ClassifierProjectionEntry[]` (user messages + `toAutoClassifierInput`, **zero assistant prose**) + `AutoModeRules`, placing `cache_control` right before the suffix `"Err on the side of blocking. <block> immediately."`. If `<block>no</block>`, allow immediately.
     - **Stage 2 (`thinking`):** Only when Stage 1 emits `<block>yes</block>` or fails to parse. Reuses the exact cached prefix (`cache_control` hit) with `max_tokens: 4096` and `<thinking>` CoT to eliminate false positives.
     - **Circuit Breaker (`DENIAL_LIMITS`):** `consecutive >= 3` or `total >= 20` (isolated per async subagent in `localDenialTracking`) drops interactive sessions back to `manual` prompting and aborts headless runs. Parse/network errors fail closed.
   - **`full-auto`:** Verifies `sandboxBackend` is active (`SeatbeltBackend` / `BwrapBackend` / `DockerBackend` / `MicroVmBackend`) and not blocked by org killswitch; executes inside sandbox without prompting.
3. **Pre/Post Execution Hooks:** Run `PluginHost.pre_tool_call` → `SandboxBackend.exec()` (for `bash`/`execute_code`) → `PluginHost.post_tool_call` → `LspClient` diagnostics.

```mermaid
sequenceDiagram
    participant Exec as StreamingToolExecutor
    participant Perm as PermissionEngine & Grants
    participant Hook as PluginHost (permission.ask / pre_tool_call)
    participant S1 as Classifier Stage 1 (Fast XML, Cached)
    participant S2 as Classifier Stage 2 (CoT XML, Same Prefix)
    participant Breaker as DenialTracker (3 consec / 20 total)
    participant UI as Gateway / TUI / Desktop / ACP
    participant Sandbox as SandboxBackend

    Exec->>Perm: evaluateToolCall(toolName, args, approvalMode)
    Perm->>Perm: Explicit deny / safetyCheck(.git,.harness) / SafetyReviewer heuristics
    alt Mode == full-auto
        Perm->>Sandbox: Verify active OS/VM SandboxBackend + killswitch
        alt No SandboxBackend active
            Perm-->>Exec: DENY (full-auto strictly requires SandboxBackend)
        else Sandboxed
            Perm-->>Exec: ALLOW (sandbox-full-auto)
        end
    else Mode == agent-auto
        Perm->>Perm: Check workspace edit or per-agent/tool allowlist & regex
        opt Unmatched escalation
            Perm->>UI: permission.requested (Allow once / Session / Prefix / Deny)
            UI-->>Perm: permission.resolved
        end
    else Mode == classifier-auto
        Perm->>Perm: Fast paths (SAFE_ALLOWLIST | acceptEdits excl. Agent/REPL)
        alt Needs LLM Classification
            Perm->>S1: Transcript (NO assistant prose) + cache_control + action
            alt <block>no</block>
                S1-->>Perm: ALLOW (stage1-fast)
            else <block>yes</block> or parse error
                Perm->>S2: Reuse cached prefix + <thinking> CoT
                alt <block>no</block>
                    S2-->>Perm: ALLOW (false positive cleared)
                else <block>yes</block>
                    S2->>Breaker: recordDenial()
                    alt Interactive & limit exceeded (3/20)
                        Breaker->>UI: Fallback to manual permission.requested
                        UI-->>Perm: permission.resolved
                    else Under limit or headless
                        Breaker-->>Exec: DENY (or AbortError if headless limit hit)
                    end
                end
            end
        end
    else Mode == manual
        Perm->>UI: permission.requested (if not covered by session grant)
        UI-->>Perm: permission.resolved
    end
    Exec->>Hook: pre_tool_call(toolName, args)
    Exec->>Sandbox: Execute tool inside SandboxBackend (for bash/execute_code)
    Exec->>Hook: post_tool_call(result)
```

---

## Part B: Multi-Provider Live Model Selector & Routing

### B.1 Replacing the Stubbed `resolveModel()`
In v1, [`packages/cli/src/index.ts#L266-L272`](../../packages/cli/src/index.ts#L266-L272) casts a raw string `as LanguageModel`, and [`AgentEngine.model`](../../packages/core/src/agent-engine.ts) is `private readonly`. In v2, `@harness/core` introduces a real **`ModelProviderRegistry`** backed by official Vercel AI SDK adapters:
- `@ai-sdk/anthropic` (`anthropic/*`)
- `@ai-sdk/openai` (`openai/*`)
- `@ai-sdk/google` (`google/*`)
- `@ai-sdk/amazon-bedrock` (`bedrock/*`, supporting cross-region prefixes `us.*`, `eu.*`)
- `@ai-sdk/openai-compatible` (`openrouter/*`, `ollama/*`, `vllm/*`, `lmstudio/*`, custom BYOK endpoints)

API keys and OAuth tokens are resolved securely from environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, AWS credentials) or encrypted [`TokenVault`](../../packages/extensibility/src/token-vault.ts) entries.

### B.2 Precedence Chain, Aliases & Runtime Routing
Model selection resolves in strict priority order:
1. **In-Session Override:** `/model <id|alias>`, Desktop dropdown, or ACP `session/set_model`.
2. **CLI Flag:** `--model` / `-m`.
3. **Environment Variable:** `HARNESS_MODEL`.
4. **Persisted Settings:** `.harness/settings.local.json` → `.harness/settings.json` → `~/.harness/settings.json` (`model`).
5. **Tier / Subscription Default:** Highest configured provider default (e.g., `anthropic/claude-opus-4-6` or `anthropic/claude-sonnet-4-6`).

**Aliases & Context-Aware Routing:**
- Canonical aliases: `sonnet`, `opus`, `haiku`, `gpt`, `gemini`, `best`, `auto`, `sonnet[1m]`, `opus[1m]`, `opusplan`.
- **`opusplan`:** Dynamically selects the deep reasoning model (`opus`) while `approvalMode === "plan"` (unless context exceeds 200k tokens without 1M entitlement) and switches to the fast coding model (`sonnet`) during execution.
- **Enterprise Allowlist (`availableModels`):** Enforced at config load and live switch across three match tiers: family wildcards (`opus`, `sonnet`, `gemini`, narrowed automatically if pinned versions coexist), version prefixes (`claude-opus-4-5`), and exact `provider/model-id` strings.

### B.3 Effort Levels, Fast Mode Cooldown & 529/429 Fallback
- **Effort Levels (`EffortLevel = "low" | "medium" | "high" | "max"`):**
  - Precedence: `HARNESS_EFFORT_LEVEL` env (`"unset"`/`"auto"` omits param) → session `effortValue` → `modelDescriptor.defaultEffort`.
  - Capability clamping: if `max` is selected on a model where `supportsMaxEffort === false`, it is transparently clamped to `high` (`toPersistableEffort()`).
- **Fast Mode Cooldown State Machine:**
  - Enabled only when `modelDescriptor.supportsFastMode && !killswitchDisabled`.
  - Switching mid-session to a model that does not support Fast Mode automatically disables Fast Mode and emits `model.switched`.
  - On `429` or `529` overloaded errors while Fast Mode is active, `FastModeController.triggerCooldown(resetAt, reason)` transitions `{ status: "active" }` → `{ status: "cooldown", resetAt, reason: "rate_limit" | "overloaded" }`, falling back to standard throughput until `Date.now() >= resetAt`, then auto-recovering.
- **529/429 Fallback With Orphan Tool-Call Discarding:**
  - Foreground turns increment `consecutive529Errors` (and `429` retry counters) up to `MAX_FALLBACK_RETRIES`. Background/non-foreground queries drop immediately on `529` to prevent retry amplification.
  - When threshold is reached and `fallbackModel` is configured, `AgentEngine` catches `FallbackTriggeredError`:
    1. Switches active `currentModel` to `fallbackModel` (applying provider capability clamping).
    2. **Aborts and discards the current `StreamingToolExecutor` instance and constructs a fresh one**, ensuring partially streamed/in-flight `tool_use_id`s from the failed provider never leak into the next step.
    3. Synthesizes missing `tool_result` error blocks (`yieldMissingToolResultBlocks`) for any dangling `tool_use` blocks in the aborted assistant message so the fallback provider sees a valid alternating message history.
    4. Strips provider-bound thinking signature blocks (`stripSignatureBlocks`) incompatible across models/providers.
    5. Emits a visible `model.fallback_triggered` notice and retries cleanly.

### B.4 Per-Subagent Overrides & Two-Model Orchestrator Mode
- **Subagent Resolution Precedence:** `HARNESS_SUBAGENT_MODEL` env → tool-call `model` argument → `.agent.md` frontmatter `model` → `"inherit"`.
- **Tier Preservation & Residency:** When a subagent specifies a bare family alias (e.g., `sonnet`) and the parent is already on a specific version/provider (e.g., Bedrock `us.anthropic.claude-sonnet-4-5`), `aliasMatchesParentTier()` preserves the parent's exact pinned version and propagates Bedrock region prefixes (`us.`, `eu.`) unless explicitly overridden.
- **Two-Model Orchestrator Mode:** Pairs a Deep Planner model (`opus` / `gemini-pro` / `gpt-5` at `high` effort) for read-only exploration and planning with a Fast Executor (`sonnet` / `gemini-flash`) for edits and test loops, escalating back to the Planner on repeated failures.

### B.5 TypeScript Interfaces (`packages/core/src/model-registry.ts`)

```ts
import type { LanguageModel } from "ai";

export type ProviderId =
  | "anthropic"
  | "openai"
  | "google"
  | "amazon-bedrock"
  | "openrouter"
  | "ollama"
  | "openai-compatible";

export type EffortLevel = "low" | "medium" | "high" | "max";

export interface ModelCapabilities {
  contextWindow: number;
  maxOutputTokens: number;
  toolCalling: boolean;
  reasoning: boolean;
  supportsEffort: boolean;
  supportsMaxEffort: boolean;
  vision: boolean;
  promptCaching: boolean;
  supportsFastMode: boolean;
}

export interface ModelPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cacheReadPerMillionUsd?: number;
  cacheWritePerMillionUsd?: number;
}

export interface ModelDescriptor {
  id: string; // Canonical "provider/model-name", e.g. "anthropic/claude-sonnet-4-6"
  provider: ProviderId;
  providerModelId: string;
  displayName: string;
  aliases: string[];
  capabilities: ModelCapabilities;
  pricing: ModelPricing;
  defaultEffort: Exclude<EffortLevel, "max">;
}

export type FastModeState =
  | { status: "off" }
  | { status: "active" }
  | {
      status: "cooldown";
      resetAt: number;
      reason: "rate_limit" | "overloaded";
    };

export interface ModelResolutionContext {
  sessionOverride?: string;
  cliFlag?: string;
  envVar?: string;
  settingsModel?: string;
  approvalMode?: string;
  estimatedContextTokens?: number;
  availableModelsAllowlist?: string[];
}

export interface SubagentModelContext {
  envOverride?: string;
  toolSpecifiedModel?: string;
  agentFrontmatterModel?: string;
  parentModelId: string;
}

export interface ModelRouter {
  listCatalog(): ModelDescriptor[];
  isModelAllowed(modelId: string, allowlist?: string[]): boolean;
  resolveModel(ctx: ModelResolutionContext): {
    descriptor: ModelDescriptor;
    languageModel: LanguageModel;
    appliedEffort: EffortLevel;
    fastMode: FastModeState;
  };
  resolveSubagentModel(ctx: SubagentModelContext): ModelDescriptor;
  switchSessionModel(sessionId: string, modelOrAlias: string): Promise<ModelDescriptor>;
  triggerFastModeCooldown(reason: "rate_limit" | "overloaded", resetAt: number): void;
}
```

### B.6 Live Model Switch & 529 Fallback Flow (`sequenceDiagram`)

```mermaid
sequenceDiagram
    actor User
    participant UI as TUI (/model) / Desktop / ACP
    participant Router as ModelRouter & Allowlist
    participant Engine as AgentEngine
    participant Exec as StreamingToolExecutor
    participant Primary as Primary Provider (@ai-sdk/anthropic)
    participant Fallback as Fallback Provider (@ai-sdk/openai or Bedrock)

    User->>UI: /model anthropic/claude-opus-4-6 --effort max
    UI->>Router: switchSessionModel(sessionId, "opus")
    Router->>Router: Check availableModels allowlist & clamp effort
    Router->>Engine: Update active model + auto-adjust FastMode
    Engine-->>UI: Emit model.switched

    User->>Engine: Submit Turn
    Engine->>Exec: Create step StreamingToolExecutor #1
    Engine->>Primary: streamText(model, messages, effort)
    Primary-->>Engine: Partial tool_use + HTTP 529 Overloaded (retries exhausted)
    Engine->>Engine: Catch FallbackTriggeredError(primary -> fallback)
    Engine->>Exec: Discard & dispose StreamingToolExecutor #1 (prevent orphan tool_use_id)
    Engine->>Engine: yieldMissingToolResultBlocks() + stripSignatureBlocks()
    Engine-->>UI: Emit system warning + model.fallback_triggered
    Engine->>Exec: Create fresh StreamingToolExecutor #2
    Engine->>Fallback: streamText(fallbackModel, sanitizedMessages)
    Fallback-->>Engine: Stream text + tool calls cleanly
    Engine-->>UI: turn.completed
```

---

## Part C: Atomic Point-in-Time Conversation + Workspace Restore (`CheckpointManager`)

### C.1 Eliminating the Split-Brain History Problem
In v1:
- [`JsonlTree`](../../packages/storage/src/jsonl-tree.ts) maintains an append-only **branching DAG** via `parentId` links and `sessions.head_entry_id`.
- [`ShadowGit`](../../packages/storage/src/shadow-git.ts) maintains a **destructive linear array** in `harness-timeline.json`, calling `existing.commits.slice(0, existing.cursor + 1)` on new snapshots so any `/undo` followed by a new prompt permanently discards forward branches—and `/undo` never rewinds `headEntryId` or `messages_fts`.

In v2, **`CheckpointManager`** unifies conversation state (`JsonlTree` + `SqliteStore`) and workspace state (ref-tagged `ShadowGit` + lightweight `FileHistory` pre-edit backups) into a single **non-destructive branching timeline**.

### C.2 Architecture: Dual-Backed Snapshots + DAG References

1. **Non-Destructive Ref-Tagged `ShadowGit` (`packages/storage/src/shadow-git.ts`):**
   - **Remove destructive `commits.slice(0, cursor + 1)` truncation.** Every captured snapshot is anchored under an immutable Git ref `refs/harness/checkpoints/<entryId>` inside the external `--git-dir` shadow repo so `git gc` never prunes alternate branches.
   - Add `checkoutSnapshot(commitHash: string): Promise<void>` (`git reset --hard <hash>` + `git clean -fd` respecting ignored patterns) to jump cleanly to *any* point in the DAG without altering sibling commits.
   - Add `diffSnapshots(fromHash: string, toHash: string): Promise<FileDiff[]>` (`git diff --unified=3 --numstat`) as the single canonical diff source shared by `/rewind`, `/diff`, and the Desktop Diff Viewer.
2. **Fast Pre-Edit `FileHistory` Layer (Complementary Non-Git Fallback):**
   - For huge monorepos or pre-tool mid-turn granularity, `FileHistory` stores content-addressed backups at `~/.harness/file-history/<sessionId>/<sha256(path).slice(0,16)>@v<N>` using async `copyFile` + `chmod`, fast-pathing unchanged files via `mode`, `size`, and `mtimeMs` before hashing.
   - Mutating tools (`write`, `hashline_edit`, `bash`) call `trackPreEdit()` before writing so even aborted turns can be cleanly rolled back.
3. **Unified `checkpoint` Nodes in `JsonlTree` & `SqliteStore`:**
   - Before each turn: resolve `preTurnCommitHash`.
   - After each turn (or mutating tool barrier): capture `postTurnCommitHash`, compute `filesChanged[]` via `diffSnapshots(pre, post)`, append a `checkpoint` entry to `JsonlTree` linked to the turn's leaf `parentId`, and index it in `SqliteStore` (`checkpoints` table) for instant `/rewind` timeline rendering.

### C.3 Three Restore Scopes + Non-Destructive Redo & Fork

When the user invokes `/rewind` (or double-Escape in TUI, or "Restore Checkpoint" in Desktop/Web):

1. **`both` (Restore Code + Conversation — Default):**
   - Acquires `LaneScheduler` session lock + `SnapshotQueue` lock.
   - Calls `shadowGit.checkoutSnapshot(target.postTurnCommitHash)` (or `target.preTurnCommitHash` if rewinding *before* the turn's edits).
   - Moves `sessions.head_entry_id = targetEntryId` in `SqliteStore` (never deleting entries from `JsonlTree`).
   - Rebuilds active branch rows in `messages_fts` from `jsonlTree.getBranch(targetEntryId)`.
   - Pushes the previous `headEntryId` onto the session's `redoStack` and repopulates the UI prompt box with the rewound turn's prompt text + attachments so the user can edit and resubmit (naturally creating a new DAG branch).
2. **`conversation` (Restore Conversation Only / Branch Fork):**
   - Leaves workspace files untouched on disk; rewinds `sessions.head_entry_id = targetEntryId`, rebuilds `messages_fts`, restores `approvalMode` from the checkpoint, and records `redoStack`. Next user message creates a new sibling branch in `JsonlTree`.
3. **`workspace` (Restore Workspace Only):**
   - Restores workspace files via `shadowGit.checkoutSnapshot(targetCommitHash)` and appends a synthetic `system` checkpoint-restore notice entry to the current `headEntryId` so the LLM knows files were reverted without losing conversation context.
4. **Non-Destructive Redo & Explicit Session Fork:**
   - **`redo(sessionId)`:** Pops the saved branch leaf from `redoStack` and checks out its `postTurnCommitHash` + `headEntryId`—making accidental rewinds 100% reversible.
   - **`forkFromCheckpoint(sessionId, targetEntryId)`:** Mints a new `sessionId`, clones/links `JsonlTree` branch up to `targetEntryId` (plus hard-links `fileHistory` backups), and optionally checks out a Git worktree via `WorktreeManager` so users can explore an alternative path in parallel.
   - **`partialCompact(sessionId, targetEntryId, direction)`:** Summarizes turns `from` or `up_to` a checkpoint boundary without losing earlier or later context.

### C.4 TypeScript Interfaces (`packages/storage/src/checkpoint-manager.ts`)

```ts
import type { EventBus, LaneScheduler, SessionId, TurnId } from "@harness/core";
import type { ApprovalMode } from "@harness/sandbox";

export type RewindScope = "both" | "conversation" | "workspace";

export interface CheckpointFileStat {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  insertions: number;
  deletions: number;
}

export interface FileDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface FileDiff {
  path: string;
  status: CheckpointFileStat["status"];
  unifiedDiff: string;
  hunks: FileDiffHunk[];
  insertions: number;
  deletions: number;
}

export interface CheckpointEntryData {
  type: "checkpoint";
  turnId: TurnId;
  preTurnCommitHash: string;
  postTurnCommitHash: string;
  filesChanged: CheckpointFileStat[];
  promptPreview: string;
  approvalMode: ApprovalMode;
  modelId: string;
}

export interface CheckpointRecord {
  id: string;
  sessionId: SessionId;
  entryId: string; // JsonlTree entry ID
  turnId: TurnId;
  preTurnCommitHash: string;
  postTurnCommitHash: string;
  filesChanged: CheckpointFileStat[];
  promptPreview: string;
  createdAt: number;
}

export interface RewindResult {
  ok: boolean;
  sessionId: SessionId;
  scope: RewindScope;
  targetEntryId: string;
  previousHeadEntryId: string | null;
  restoredCommitHash?: string;
  filesRestored: number;
  redoAvailable: boolean;
}

export interface ForkResult {
  newSessionId: SessionId;
  parentSessionId: SessionId;
  branchPointEntryId: string;
  commitHash: string;
}

export interface CheckpointManager {
  beginTurn(sessionId: SessionId, turnId: TurnId, workspaceDir: string): Promise<{ preTurnCommitHash: string }>;
  commitTurnCheckpoint(input: {
    sessionId: SessionId;
    turnId: TurnId;
    workspaceDir: string;
    parentEntryId: string;
    preTurnCommitHash: string;
    promptPreview: string;
    approvalMode: ApprovalMode;
    modelId: string;
  }): Promise<CheckpointRecord>;

  listCheckpoints(sessionId: SessionId): CheckpointRecord[];
  diffCheckpoint(fromCommit: string, toCommit: string): Promise<FileDiff[]>;

  rewind(sessionId: SessionId, targetEntryId: string, scope: RewindScope): Promise<RewindResult>;
  redo(sessionId: SessionId): Promise<RewindResult>;
  forkFromCheckpoint(sessionId: SessionId, targetEntryId: string): Promise<ForkResult>;
}
```

### C.5 Turn Capture, Rewind, Redo & Fork Lifecycle (`sequenceDiagram`)

```mermaid
sequenceDiagram
    actor User
    participant UI as TUI (/rewind) / Desktop / Web
    participant Engine as AgentEngine
    participant Lane as LaneScheduler + SnapshotQueue
    participant Ckpt as CheckpointManager
    participant Shadow as ShadowGit (Ref-Tagged DAG)
    participant Tree as JsonlTree (DAG)
    participant DB as SqliteStore (checkpoints + messages_fts)
    participant Bus as EventBus

    User->>Engine: Submit Prompt (Turn T1)
    Engine->>Ckpt: beginTurn(sessionId, T1)
    Ckpt->>Shadow: ensureBaseline + rev-parse HEAD (preCommit)
    Engine->>Engine: Run LLM + Mutating Tools (track pre-edit FileHistory)
    Engine->>Ckpt: commitTurnCheckpoint(T1, preCommit)
    Ckpt->>Shadow: git add -A + commit (postCommit) + update-ref refs/harness/checkpoints/<entryId>
    Ckpt->>Shadow: diffSnapshots(preCommit, postCommit)
    Ckpt->>Tree: appendEntry(parentId, { type: "checkpoint", preCommit, postCommit, filesChanged })
    Ckpt->>DB: INSERT INTO checkpoints (...)
    Ckpt-->>Bus: Emit checkpoint.created

    Note over User,Bus: Later at Turn T3, User opens /rewind and picks T1 (scope="both")

    User->>UI: /rewind -> Select Checkpoint T1 ("both")
    UI->>Ckpt: rewind(sessionId, T1.entryId, "both")
    Ckpt->>Lane: Acquire session lane + shadow snapshot lock
    Ckpt->>Ckpt: Push current headEntryId (T3) onto redoStack
    Ckpt->>Shadow: checkoutSnapshot(T1.postTurnCommitHash) [no history truncation!]
    Ckpt->>DB: updateSession(headEntryId = T1.entryId)
    Ckpt->>Tree: getBranch(T1.entryId)
    Ckpt->>DB: Rebuild active messages_fts rows for branch T1
    Ckpt-->>Bus: Emit session.rewound { scope: "both", targetEntryId: T1.entryId, redoAvailable: true }
    Bus-->>UI: Re-render branch T1 + repopulate prompt input

    alt User clicks Redo
        User->>UI: /redo
        UI->>Ckpt: redo(sessionId)
        Ckpt->>Shadow: checkoutSnapshot(T3.postTurnCommitHash)
        Ckpt->>DB: Restore headEntryId = T3.entryId & rebuild messages_fts
        Ckpt-->>Bus: Emit session.rewound { targetEntryId: T3.entryId }
    else User submits edited prompt or clicks Fork
        User->>Engine: Submit new prompt from T1 (or forkFromCheckpoint)
        Engine->>Tree: appendEntry(parentId = T1.entryId, ...) [Non-destructive sibling branch]
    end
```

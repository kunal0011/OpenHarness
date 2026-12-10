import {
  APICallError,
  RetryError,
  streamText,
  tool,
  type FlexibleSchema,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai";
import {
  CompactionPipeline,
  type CompactionBudget,
  type CompactionResult,
  type CompactionTier,
} from "./compaction";
import type { EventBus } from "./event-bus";
import type { LaneScheduler } from "./lane-scheduler";
import { MemoryManager, type FrozenMemorySnapshot } from "./memory";
import {
  CostTracker,
  FastModeStateMachine,
  ModelRegistry,
} from "./model-registry";
import type {
  ApprovalMode,
  ChannelSource,
  EffortLevel,
  PermissionDecision,
  PlanMode,
  SessionId,
  TokenUsage,
  ToolCallId,
  ToolContext,
  TurnId,
} from "./types";

/** Structural interface matching `@harness/storage` `SessionRecord`. */
export interface SessionRecordLike {
  id: SessionId;
  headEntryId: string | null;
  workspaceDir: string | null;
  channel: ChannelSource;
}

/** Structural interface matching `@harness/storage` `SqliteStore`. */
export interface SessionStoreLike {
  getSession(id: SessionId): SessionRecordLike | null;
  createSession(input: {
    id?: SessionId;
    title?: string | null;
    channel?: ChannelSource;
    workspaceDir?: string | null;
    headEntryId?: string | null;
  }): SessionRecordLike;
  updateSession(
    id: SessionId,
    input: {
      headEntryId?: string | null;
      workspaceDir?: string | null;
    },
  ): unknown;
  indexMessage(input: {
    sessionId: SessionId;
    entryId: string;
    role: string;
    content: string;
    createdAt?: number;
  }): void;
}

/** Structural interface matching `@harness/storage` `JsonlEntry`. */
export interface JsonlEntryLike<T = Record<string, unknown>> {
  id: string;
  parentId: string | null;
  timestamp: number;
  data: T;
}

/** Structural interface matching `@harness/storage` `JsonlTree`. */
export interface TranscriptTreeLike {
  appendEntry(
    parentId: string | null,
    entry: Record<string, unknown>,
    options?: { id?: string; timestamp?: number },
  ): JsonlEntryLike;
  getBranch(leafId: string): JsonlEntryLike[];
}

export const DEFAULT_SYSTEM_PROMPT =
  "You are Harness, a helpful AI assistant. Answer conversational, general knowledge, and simple math questions directly in plain text without calling tools or printing raw JSON tool calls. Only invoke a tool when the user explicitly asks to read, write, edit, search, or run commands in the workspace, filesystem, shell, or web. When calling a tool, use the native tool-calling interface and omit optional parameters you do not need.";

/** Structural interface matching `@harness/tools` `AnyTool`. */
export interface ToolLike {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly permission?: PermissionDecision;
  readonly isReadOnly?: boolean;
  execute(input: unknown, context: ToolContext): Promise<unknown> | unknown;
}

/** Structural interface matching `@harness/tools` `ToolRegistry`. */
export interface ToolRegistryLike {
  list(options?: {
    includeDeferred?: boolean;
    sessionId?: SessionId;
  }): ToolLike[];
  get(name: string): ToolLike | undefined;
}

/** Structural interface matching `@harness/tools` `ToolExecutionResult`. */
export interface ToolExecutionResultLike {
  toolCallId: ToolCallId;
  toolName: string;
  ok: boolean;
  output?: unknown;
  error?: string;
  aborted: boolean;
  fatal?: boolean;
  durationMs: number;
}

/** Structural interface matching `@harness/tools` `StreamingToolExecutor`. */
export interface ToolExecutorLike {
  push(toolCall: {
    toolCallId: ToolCallId;
    toolName: string;
    args: Record<string, unknown>;
  }): void;
  flushOrderedResults(): Promise<ToolExecutionResultLike[]>;
  abort?(reason?: unknown): void;
}

/** Structural interface matching `@harness/tools` `ResultOffloader`. */
export interface ResultOffloaderLike {
  maybeOffload<T>(toolCallId: string, output: T): Promise<T | unknown>;
}

/** Interactive approval callback used when tool execution reaches `"ask"`. */
export type ToolInteractiveApprovalHandler = (req: {
  sessionId: SessionId;
  turnId: TurnId;
  toolCallId: ToolCallId;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
  abortSignal: AbortSignal;
}) =>
  | Promise<{ decision: PermissionDecision; reason?: string }>
  | { decision: PermissionDecision; reason?: string };

/** Factory creating a per-step `StreamingToolExecutor` instance. */
export type ToolExecutorFactory = (options: {
  sessionId: SessionId;
  turnId: TurnId;
  workspaceDir: string;
  abortSignal?: AbortSignal;
  permissionCeiling?: PermissionDecision;
  approvalMode?: ApprovalMode;
  agentDepth?: number;
  parentSessionId?: SessionId;
  eventBus?: EventBus;
  requestInteractiveApproval?: ToolInteractiveApprovalHandler;
}) => ToolExecutorLike;

/** Configuration for {@link AgentEngine}. */
export interface AgentEngineConfig {
  model?: LanguageModel;
  modelId?: string;
  fallbackModels?: Array<LanguageModel | string>;
  modelRegistry?: ModelRegistry;
  costTracker?: CostTracker;
  sessionSpendCapUsd?: number;
  effortLevel?: EffortLevel;
  planMode?: PlanMode;
  approvalMode?: ApprovalMode;
  permissionCeiling?: PermissionDecision;
  fastMode?: FastModeStateMachine;
  eventBus?: EventBus;
  laneScheduler?: LaneScheduler;
  store?: SessionStoreLike;
  tree?: TranscriptTreeLike;
  getTree?: (sessionId: SessionId) => TranscriptTreeLike;
  toolRegistry?: ToolRegistryLike;
  createToolExecutor?: ToolExecutorFactory;
  resultOffloader?: ResultOffloaderLike;
  memoryManager?: MemoryManager;
  compaction?: CompactionPipeline;
  workspaceDir?: string;
  systemPrompt?: string;
  maxSteps?: number;
  contextBudget?: CompactionBudget;
  maxRetries?: number;
}

/** Per-turn options for {@link AgentEngine.runTurn}. */
export interface RunTurnOptions {
  turnId?: TurnId;
  channel?: ChannelSource;
  workspaceDir?: string;
  abortSignal?: AbortSignal;
  permissionCeiling?: PermissionDecision;
  approvalMode?: ApprovalMode;
  effortLevel?: EffortLevel;
  planMode?: PlanMode;
  modelRegistry?: ModelRegistry;
  costTracker?: CostTracker;
  sessionSpendCapUsd?: number;
  agentDepth?: number;
  parentSessionId?: SessionId;
  messages?: ModelMessage[];
  contextBudget?: CompactionBudget;
  maxSteps?: number;
  bypassLane?: boolean;
  requestInteractiveApproval?: ToolInteractiveApprovalHandler;
}

/** Result returned when {@link AgentEngine.runTurn} completes. */
export interface RunTurnResult {
  sessionId: SessionId;
  turnId: TurnId;
  text: string;
  messages: ModelMessage[];
  usage: TokenUsage;
  steps: number;
  compacted: boolean;
  compactionTier: CompactionTier;
  handoffSummary?: string;
}

interface PendingToolCall {
  toolCallId: ToolCallId;
  toolName: string;
  input: Record<string, unknown>;
}

const DEFAULT_MAX_STEPS = 50;

function isRetryableStatus(statusCode: number | undefined): boolean {
  return (
    statusCode === 429 ||
    (statusCode !== undefined && statusCode >= 500 && statusCode < 600)
  );
}

function isRetryableModelError(error: unknown, depth = 0): boolean {
  if (depth > 4 || error == null) {
    return false;
  }
  if (APICallError.isInstance(error)) {
    return isRetryableStatus(error.statusCode);
  }
  if (RetryError.isInstance(error)) {
    return isRetryableModelError(error.lastError, depth + 1);
  }
  if (typeof error === "object") {
    const record = error as Record<string, unknown>;
    const status =
      typeof record.statusCode === "number"
        ? record.statusCode
        : typeof record.status === "number"
          ? record.status
          : undefined;
    if (isRetryableStatus(status)) {
      return true;
    }
    if (record.cause !== undefined) {
      return isRetryableModelError(record.cause, depth + 1);
    }
  }
  return false;
}

function extractRetryAfterMs(error: unknown): number | undefined {
  if (APICallError.isInstance(error) && error.responseHeaders) {
    const header =
      error.responseHeaders["retry-after"] ??
      error.responseHeaders["Retry-After"];
    if (header !== undefined) {
      const seconds = Number(header);
      if (Number.isFinite(seconds) && seconds >= 0) {
        return seconds * 1000;
      }
    }
  }
  return undefined;
}

function extractModelId(model: LanguageModel): string {
  if (typeof model === "string") {
    return model;
  }
  if (
    typeof model === "object" &&
    model !== null &&
    "modelId" in model &&
    typeof (model as { modelId?: unknown }).modelId === "string"
  ) {
    return (model as { modelId: string }).modelId;
  }
  return "unknown";
}

const THINKING_PART_TYPES = new Set([
  "reasoning",
  "reasoning-file",
  "thinking",
  "redacted_thinking",
]);

/**
 * Strips provider-specific reasoning/thinking blocks and signature metadata
 * from `messages` so a cross-provider or cross-model fallback retry cannot
 * fail signature validation.
 */
export function sanitizeMessagesForFallback(
  messages: readonly ModelMessage[],
): ModelMessage[] {
  return messages.map((message) => {
    const record = message as unknown as Record<string, unknown>;
    const { providerOptions: _msgOpts, ...baseMessage } = record;

    if (!Array.isArray(message.content)) {
      return baseMessage as unknown as ModelMessage;
    }

    const sanitizedParts: unknown[] = [];
    for (const part of message.content as readonly unknown[]) {
      if (typeof part !== "object" || part === null) {
        continue;
      }
      const partObj = part as Record<string, unknown>;
      const partType =
        typeof partObj.type === "string" ? partObj.type : undefined;
      if (partType && THINKING_PART_TYPES.has(partType)) {
        continue;
      }
      const {
        providerOptions: _pOpts,
        providerMetadata: _pMeta,
        signature: _sig,
        thoughtSignature: _tSig,
        ...cleanPart
      } = partObj;
      sanitizedParts.push(cleanPart);
    }

    if (message.role === "assistant" && sanitizedParts.length === 0) {
      return {
        ...baseMessage,
        role: "assistant",
        content: "",
      } as ModelMessage;
    }

    return {
      ...baseMessage,
      content: sanitizedParts,
    } as unknown as ModelMessage;
  });
}

function extractResponseBodyDetail(candidate: unknown): string | undefined {
  if (!candidate || typeof candidate !== "object") {
    return undefined;
  }
  const record = candidate as {
    responseBody?: unknown;
    lastError?: unknown;
    errors?: unknown[];
  };
  if (typeof record.responseBody === "string" && record.responseBody.trim()) {
    const raw = record.responseBody.trim();
    try {
      const parsed = JSON.parse(raw) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        return parsed.error.trim().slice(0, 300);
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        return parsed.message.trim().slice(0, 300);
      }
    } catch {
      // Fall through to raw body slice
    }
    return raw.slice(0, 300);
  }
  if (record.lastError) {
    return extractResponseBodyDetail(record.lastError);
  }
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    return extractResponseBodyDetail(record.errors[record.errors.length - 1]);
  }
  return undefined;
}

export function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const detail = extractResponseBodyDetail(error);
    if (detail && !error.message.includes(detail)) {
      return `${error.message} (${detail})`;
    }
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function normalizeInputRecord(input: unknown): Record<string, unknown> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return {};
}

function extractIndexableText(message: ModelMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  const chunks: string[] = [];
  for (const part of message.content) {
    if (part.type === "text") {
      chunks.push(part.text);
    } else if (part.type === "tool-call") {
      chunks.push(`${part.toolName} ${JSON.stringify(part.input)}`);
    } else if (part.type === "tool-result") {
      chunks.push(`${part.toolName} ${JSON.stringify(part.output)}`);
    }
  }
  return chunks.join("\n");
}

const READ_ONLY_TOOL_NAMES = new Set([
  "read",
  "glob",
  "grep",
  "web_search",
  "read_tool_result",
  "ToolSearch",
  "update_plan",
]);

function isToolAllowedInPlanMode(t: ToolLike): boolean {
  return t.isReadOnly === true || READ_ONLY_TOOL_NAMES.has(t.name);
}

function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  if (name === "AbortError") return true;
  const msg = error instanceof Error ? error.message.toLowerCase() : "";
  return msg.includes("aborted") || msg.includes("cancelled");
}

function buildAiToolSet(
  registry: ToolRegistryLike | undefined,
  sessionId: SessionId,
  planMode: PlanMode = "act",
): ToolSet | undefined {
  if (!registry) {
    return undefined;
  }
  const activeTools = registry
    .list({ includeDeferred: false, sessionId })
    .filter((t) => (planMode === "plan" ? isToolAllowedInPlanMode(t) : true));
  if (activeTools.length === 0) {
    return undefined;
  }
  const toolSet: ToolSet = {};
  for (const t of activeTools) {
    toolSet[t.name] = tool({
      description: t.description,
      inputSchema: t.inputSchema as FlexibleSchema<unknown>,
    });
  }
  return toolSet;
}

function syncActivatedTools(
  current: ToolSet | undefined,
  registry: ToolRegistryLike | undefined,
  sessionId: SessionId,
  planMode: PlanMode = "act",
): ToolSet | undefined {
  if (!registry) {
    return current;
  }
  const activeTools = registry
    .list({ includeDeferred: false, sessionId })
    .filter((t) => (planMode === "plan" ? isToolAllowedInPlanMode(t) : true));
  if (activeTools.length === 0) {
    return current;
  }
  const target: ToolSet = current ?? {};
  for (const t of activeTools) {
    if (!Object.prototype.hasOwnProperty.call(target, t.name)) {
      target[t.name] = tool({
        description: t.description,
        inputSchema: t.inputSchema as FlexibleSchema<unknown>,
      });
    }
  }
  return target;
}

function createInlineFallbackExecutor(options: {
  registry?: ToolRegistryLike;
  sessionId: SessionId;
  turnId: TurnId;
  workspaceDir: string;
  abortSignal?: AbortSignal;
  permissionCeiling: PermissionDecision;
  agentDepth?: number;
  parentSessionId?: SessionId;
  eventBus?: EventBus;
  requestInteractiveApproval?: ToolInteractiveApprovalHandler;
}): ToolExecutorLike {
  const queue: Array<{
    toolCallId: ToolCallId;
    toolName: string;
    args: Record<string, unknown>;
  }> = [];
  let aborted = false;
  const internalAbortController = new AbortController();

  const effectiveSignal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, internalAbortController.signal])
    : internalAbortController.signal;

  return {
    push(toolCall) {
      queue.push(toolCall);
    },
    abort(reason) {
      aborted = true;
      if (!internalAbortController.signal.aborted) {
        internalAbortController.abort(reason ?? new Error("Executor aborted"));
      }
    },
    async flushOrderedResults() {
      const results: ToolExecutionResultLike[] = [];
      for (const call of queue) {
        if (aborted || effectiveSignal.aborted) {
          results.push({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ok: false,
            error: "Tool execution aborted",
            aborted: true,
            durationMs: 0,
          });
          continue;
        }
        const startedAt = Date.now();
        options.eventBus?.emit({
          type: "tool.call_started",
          sessionId: options.sessionId,
          turnId: options.turnId,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          args: call.args,
          timestamp: startedAt,
        });

        const registered = options.registry?.get(call.toolName);
        if (!registered) {
          const err = `Unknown tool "${call.toolName}"`;
          const durationMs = Date.now() - startedAt;
          options.eventBus?.emit({
            type: "tool.call_completed",
            sessionId: options.sessionId,
            turnId: options.turnId,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ok: false,
            durationMs,
            error: err,
            timestamp: Date.now(),
          });
          results.push({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ok: false,
            error: err,
            aborted: false,
            durationMs,
          });
          continue;
        }

        if (
          (options.permissionCeiling === "ask" ||
            registered.permission === "ask") &&
          options.requestInteractiveApproval
        ) {
          const approval = await options.requestInteractiveApproval({
            sessionId: options.sessionId,
            turnId: options.turnId,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            args: call.args,
            abortSignal: effectiveSignal,
          });
          if (approval.decision !== "allow") {
            const err =
              approval.reason ??
              `Permission denied for tool "${call.toolName}"`;
            const durationMs = Date.now() - startedAt;
            options.eventBus?.emit({
              type: "tool.call_completed",
              sessionId: options.sessionId,
              turnId: options.turnId,
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              ok: false,
              durationMs,
              error: err,
              timestamp: Date.now(),
            });
            results.push({
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              ok: false,
              error: err,
              aborted: false,
              durationMs,
            });
            continue;
          }
        }

        if (
          options.permissionCeiling === "deny" ||
          registered.permission === "deny"
        ) {
          const err =
            options.permissionCeiling === "deny"
              ? `Permission denied for tool "${call.toolName}": session permission ceiling is "deny"`
              : `Permission denied for tool "${call.toolName}": tool permission is "deny"`;
          const durationMs = Date.now() - startedAt;
          options.eventBus?.emit({
            type: "tool.call_completed",
            sessionId: options.sessionId,
            turnId: options.turnId,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ok: false,
            durationMs,
            error: err,
            timestamp: Date.now(),
          });
          results.push({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ok: false,
            error: err,
            aborted: false,
            durationMs,
          });
          continue;
        }

        if (
          (options.permissionCeiling === "ask" ||
            registered.permission === "ask") &&
          options.requestInteractiveApproval
        ) {
          const approval = await options.requestInteractiveApproval({
            sessionId: options.sessionId,
            turnId: options.turnId,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            args: call.args,
            abortSignal: effectiveSignal,
          });
          if (approval.decision !== "allow") {
            const err =
              approval.reason ??
              `Permission denied for tool "${call.toolName}"`;
            const durationMs = Date.now() - startedAt;
            options.eventBus?.emit({
              type: "tool.call_completed",
              sessionId: options.sessionId,
              turnId: options.turnId,
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              ok: false,
              durationMs,
              error: err,
              timestamp: Date.now(),
            });
            results.push({
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              ok: false,
              error: err,
              aborted: false,
              durationMs,
            });
            continue;
          }
        }

        try {
          const context: ToolContext = {
            sessionId: options.sessionId,
            turnId: options.turnId,
            toolCallId: call.toolCallId,
            workspaceDir: options.workspaceDir,
            abortSignal: effectiveSignal,
            permissionCeiling: options.permissionCeiling,
            agentDepth: options.agentDepth,
            parentSessionId: options.parentSessionId,
            emit: options.eventBus
              ? (event) => options.eventBus!.emit(event)
              : undefined,
          };
          const output = await registered.execute(call.args, context);
          const durationMs = Date.now() - startedAt;
          options.eventBus?.emit({
            type: "tool.call_completed",
            sessionId: options.sessionId,
            turnId: options.turnId,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ok: true,
            durationMs,
            timestamp: Date.now(),
          });
          results.push({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ok: true,
            output,
            aborted: false,
            durationMs,
          });
        } catch (err) {
          const message = formatErrorMessage(err);
          const durationMs = Date.now() - startedAt;
          options.eventBus?.emit({
            type: "tool.call_completed",
            sessionId: options.sessionId,
            turnId: options.turnId,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ok: false,
            durationMs,
            error: message,
            timestamp: Date.now(),
          });
          results.push({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ok: false,
            error: message,
            aborted: false,
            durationMs,
          });
        }
      }
      return results;
    },
  };
}

/**
 * Core agent turn-loop orchestrator integrating Vercel AI SDK `streamText`,
 * `StreamingToolExecutor`, `LaneScheduler` mid-turn `steer` injection,
 * `CompactionPipeline`, `MemoryManager`, `JsonlTree`, and `SqliteStore`.
 */
export class AgentEngine {
  private currentModel: LanguageModel;
  private currentModelId: string;
  private readonly fallbackModels: ReadonlyArray<LanguageModel | string>;
  private readonly modelRegistry?: ModelRegistry;
  private readonly costTracker?: CostTracker;
  private readonly sessionSpendCapUsd?: number;
  private effortLevel: EffortLevel;
  private hasExplicitEffort: boolean;
  private planMode: PlanMode;
  private approvalMode: ApprovalMode;
  private readonly defaultPermissionCeiling: PermissionDecision;
  private readonly fastMode?: FastModeStateMachine;
  private readonly eventBus?: EventBus;
  private readonly laneScheduler?: LaneScheduler;
  private readonly store?: SessionStoreLike;
  private readonly tree?: TranscriptTreeLike;
  private readonly getTree?: (sessionId: SessionId) => TranscriptTreeLike;
  private readonly toolRegistry?: ToolRegistryLike;
  private readonly createToolExecutor?: ToolExecutorFactory;
  private readonly resultOffloader?: ResultOffloaderLike;
  private readonly memoryManager: MemoryManager;
  private readonly compaction: CompactionPipeline;
  private readonly workspaceDir: string;
  private readonly baseSystemPrompt?: string;
  private readonly maxSteps: number;
  private readonly contextBudget?: CompactionBudget;
  private readonly maxRetries?: number;
  private activeSessionId?: SessionId;

  constructor(config: AgentEngineConfig) {
    this.modelRegistry = config.modelRegistry;
    this.costTracker = config.costTracker;
    this.sessionSpendCapUsd = config.sessionSpendCapUsd;
    this.effortLevel = config.effortLevel ?? "medium";
    this.hasExplicitEffort = config.effortLevel !== undefined;
    this.planMode = config.planMode ?? "act";
    this.approvalMode = config.approvalMode ?? "manual";
    this.defaultPermissionCeiling = config.permissionCeiling ?? "ask";
    this.fastMode = config.fastMode;

    if (config.model) {
      this.currentModel = config.model;
      this.currentModelId = config.modelId ?? extractModelId(config.model);
    } else if (config.modelRegistry) {
      const targetId =
        config.modelId ?? config.modelRegistry.resolveModelId({});
      const resolved = config.modelRegistry.resolve(targetId, {
        effort: this.effortLevel,
      });
      this.currentModel = resolved.model;
      this.currentModelId = resolved.modelId;
    } else {
      throw new Error(
        "AgentEngine requires either `model` or `modelRegistry` in config",
      );
    }

    this.fallbackModels = config.fallbackModels ?? [];
    this.eventBus = config.eventBus;
    this.laneScheduler = config.laneScheduler;
    this.store = config.store;
    this.tree = config.tree;
    this.getTree = config.getTree;
    this.toolRegistry = config.toolRegistry;
    this.createToolExecutor = config.createToolExecutor;
    this.resultOffloader = config.resultOffloader;
    this.memoryManager = config.memoryManager ?? new MemoryManager();
    this.compaction = config.compaction ?? new CompactionPipeline();
    this.workspaceDir = config.workspaceDir ?? process.cwd();
    this.baseSystemPrompt = config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.maxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;
    this.contextBudget = config.contextBudget;
    this.maxRetries = config.maxRetries;
  }

  /** Switches the active model (by `LanguageModel` instance or registry ID) and emits `model.changed`. */
  setModel(modelOrId: LanguageModel | string, sessionId?: SessionId): void {
    const previousModelId = this.currentModelId;
    if (typeof modelOrId === "string") {
      const registry = this.modelRegistry ?? new ModelRegistry();
      const resolved = registry.resolve(modelOrId, {
        effort: this.effortLevel,
      });
      this.currentModel = resolved.model;
      this.currentModelId = resolved.modelId;
    } else {
      this.currentModel = modelOrId;
      this.currentModelId = extractModelId(modelOrId);
    }

    this.eventBus?.emit({
      type: "model.changed",
      sessionId: sessionId ?? this.activeSessionId ?? "default",
      modelId: this.currentModelId,
      previousModelId,
      effort: this.getEffortLevel(),
      timestamp: Date.now(),
    });
  }

  /** Returns the active model identifier. */
  getModelId(): string {
    return this.currentModelId;
  }

  /** Sets the desired reasoning effort level for subsequent model steps. */
  setEffortLevel(effort: EffortLevel): void {
    this.effortLevel = effort;
    this.hasExplicitEffort = true;
  }

  /** Returns the effective effort level, clamped to the active model's capabilities when a registry is configured. */
  getEffortLevel(): EffortLevel {
    if (this.modelRegistry) {
      return this.modelRegistry.clampEffort(
        this.currentModelId,
        this.effortLevel,
      );
    }
    return this.effortLevel;
  }

  /** Updates the session approval mode and emits `mode.changed`. */
  setApprovalMode(mode: ApprovalMode, sessionId?: SessionId): void {
    const previousMode = this.approvalMode;
    this.approvalMode = mode;
    this.eventBus?.emit({
      type: "mode.changed",
      sessionId: sessionId ?? this.activeSessionId ?? "default",
      mode,
      previousMode,
      timestamp: Date.now(),
    });
  }

  /** Returns the current approval mode. */
  getApprovalMode(): ApprovalMode {
    return this.approvalMode;
  }

  /** Sets Plan vs Act posture and emits `plan_mode.changed`. */
  setPlanMode(mode: PlanMode, sessionId?: SessionId): void {
    this.planMode = mode;
    this.eventBus?.emit({
      type: "plan_mode.changed",
      sessionId: sessionId ?? this.activeSessionId ?? "default",
      mode,
      timestamp: Date.now(),
    });
  }

  /** Returns the active Plan vs Act posture. */
  getPlanMode(): PlanMode {
    return this.planMode;
  }

  /** Runs context compaction immediately for `sessionId` using an explicit or aggressive budget. */
  async compactNow(
    sessionId: SessionId,
    forceBudget?: CompactionBudget,
  ): Promise<CompactionResult> {
    const tree = this.resolveTree(sessionId);
    let headEntryId = this.store?.getSession(sessionId)?.headEntryId ?? null;
    const messages = this.loadPriorMessages(tree, headEntryId);
    const budget: CompactionBudget = forceBudget ?? {
      maxTokens: Math.max(
        512,
        Math.floor((this.contextBudget?.maxTokens ?? 4096) * 0.25),
      ),
      targetTokens: Math.max(
        256,
        Math.floor((this.contextBudget?.maxTokens ?? 4096) * 0.15),
      ),
      keepRecentMessages: 2,
    };
    const result = await this.compaction.compactIfNeeded(messages, budget);
    if (result.compacted) {
      headEntryId = this.persistCompactionCheckpoint(
        sessionId,
        tree,
        headEntryId,
        result,
      );
      if (result.tier !== "none") {
        this.eventBus?.emit({
          type: "compaction.triggered",
          sessionId,
          tier: result.tier,
          tokensBefore: result.tokensBefore,
          tokensAfter: result.tokensAfter,
          timestamp: Date.now(),
        });
      }
    }
    return result;
  }

  /**
   * Executes an agent turn for `sessionId` with user `input`.
   * Serializes per-session execution through `LaneScheduler` when configured.
   */
  async runTurn(
    sessionId: SessionId,
    input: string,
    options: RunTurnOptions = {},
  ): Promise<RunTurnResult> {
    if (this.laneScheduler && !options.bypassLane) {
      return this.laneScheduler.enqueue(
        sessionId,
        () => this.executeTurn(sessionId, input, options),
        "followUp",
      );
    }
    return this.executeTurn(sessionId, input, options);
  }

  private resolveTree(sessionId: SessionId): TranscriptTreeLike | undefined {
    if (this.getTree) {
      return this.getTree(sessionId);
    }
    return this.tree;
  }

  private buildFrozenSystemPrompt(snapshot: FrozenMemorySnapshot): string | undefined {
    const parts: string[] = [];
    if (this.baseSystemPrompt && this.baseSystemPrompt.trim().length > 0) {
      parts.push(this.baseSystemPrompt.trimEnd());
    }
    if (snapshot.systemPromptPrefix.length > 0) {
      parts.push(snapshot.systemPromptPrefix);
    }
    return parts.length > 0 ? parts.join("\n\n") : undefined;
  }

  private persistMessage(
    sessionId: SessionId,
    tree: TranscriptTreeLike | undefined,
    headEntryId: string | null,
    message: ModelMessage,
  ): string | null {
    if (!tree) {
      return headEntryId;
    }
    const entry = tree.appendEntry(headEntryId, {
      type: "message",
      role: message.role,
      message,
    });
    this.store?.updateSession(sessionId, { headEntryId: entry.id });
    this.store?.indexMessage({
      sessionId,
      entryId: entry.id,
      role: message.role,
      content: extractIndexableText(message),
      createdAt: entry.timestamp,
    });
    return entry.id;
  }

  private persistCompactionCheckpoint(
    sessionId: SessionId,
    tree: TranscriptTreeLike | undefined,
    headEntryId: string | null,
    result: CompactionResult,
  ): string | null {
    if (!tree) {
      return headEntryId;
    }
    const entry = tree.appendEntry(headEntryId, {
      type: "compaction",
      tier: result.tier,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
      handoffSummary: result.handoffSummary,
      messages: result.messages,
    });
    this.store?.updateSession(sessionId, { headEntryId: entry.id });
    if (result.handoffSummary) {
      this.store?.indexMessage({
        sessionId,
        entryId: entry.id,
        role: "system",
        content: result.handoffSummary,
        createdAt: entry.timestamp,
      });
    }
    return entry.id;
  }

  private loadPriorMessages(
    tree: TranscriptTreeLike | undefined,
    headEntryId: string | null,
  ): ModelMessage[] {
    if (!tree || !headEntryId) {
      return [];
    }
    const branch = tree.getBranch(headEntryId);
    let startIndex = 0;
    let messages: ModelMessage[] = [];

    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i];
      if (
        entry?.data.type === "compaction" &&
        Array.isArray(entry.data.messages)
      ) {
        messages = [...(entry.data.messages as ModelMessage[])];
        startIndex = i + 1;
        break;
      }
    }

    for (let i = startIndex; i < branch.length; i += 1) {
      const entry = branch[i];
      if (
        entry?.data.type === "message" &&
        entry.data.message &&
        typeof entry.data.message === "object"
      ) {
        messages.push(entry.data.message as ModelMessage);
      }
    }
    return messages;
  }

  private async executeTurn(
    sessionId: SessionId,
    input: string,
    options: RunTurnOptions,
  ): Promise<RunTurnResult> {
    const turnId = options.turnId ?? crypto.randomUUID();
    const channel = options.channel ?? "cli";
    const workspaceDir = options.workspaceDir ?? this.workspaceDir;
    const permissionCeiling =
      options.permissionCeiling ?? this.defaultPermissionCeiling;
    const approvalMode = options.approvalMode ?? this.approvalMode;
    const effectivePlanMode = options.planMode ?? this.planMode;
    const requestedEffort =
      options.effortLevel ??
      (this.hasExplicitEffort ? this.effortLevel : undefined);
    const activeModelRegistry = options.modelRegistry ?? this.modelRegistry;
    const activeCostTracker = options.costTracker ?? this.costTracker;
    const activeSpendCapUsd =
      options.sessionSpendCapUsd ?? this.sessionSpendCapUsd;
    const maxSteps = options.maxSteps ?? this.maxSteps;
    const budget = options.contextBudget ?? this.contextBudget;
    const tree = this.resolveTree(sessionId);

    // 1. Freeze MEMORY.md / USER.md / AGENTS.md snapshot once at session start
    const snapshot = this.memoryManager.getOrLoadSessionSnapshot(
      sessionId,
      workspaceDir,
    );
    const basePrompt = this.buildFrozenSystemPrompt(snapshot);
    const systemPrompt =
      effectivePlanMode === "plan"
        ? `${basePrompt ? `${basePrompt}\n\n` : ""}[PLAN MODE ACTIVE] You are in read-only planning mode. Only inspect files, search code, and maintain a structured step list via \`update_plan\`. Do not modify files or run mutating shell commands until the user switches back to Act mode.`
        : basePrompt;

    // 2. Ensure session record exists in SqliteStore
    let headEntryId: string | null = null;
    if (this.store) {
      const existing = this.store.getSession(sessionId);
      if (existing) {
        headEntryId = existing.headEntryId;
      } else {
        const created = this.store.createSession({
          id: sessionId,
          channel,
          workspaceDir,
        });
        headEntryId = created.headEntryId;
      }
    }

    this.eventBus?.emit({
      type: "turn.started",
      sessionId,
      turnId,
      channel,
      timestamp: Date.now(),
    });

    const messages: ModelMessage[] = options.messages
      ? [...options.messages]
      : this.loadPriorMessages(tree, headEntryId);

    const userMessage: ModelMessage = { role: "user", content: input };
    messages.push(userMessage);
    headEntryId = this.persistMessage(sessionId, tree, headEntryId, userMessage);

    // Build static tool definitions once per turn for KV-cache prefix stability,
    // incrementally appending newly activated deferred tools on subsequent steps.
    let aiTools = buildAiToolSet(
      this.toolRegistry,
      sessionId,
      effectivePlanMode,
    );

    const totalUsage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    let fullText = "";
    let steps = 0;
    let compacted = false;
    let compactionTier: CompactionTier = "none";
    let handoffSummary: string | undefined;

    this.activeSessionId = sessionId;
    try {
      while (true) {
        if (options.abortSignal?.aborted) {
          throw new DOMException("Turn cancelled by user", "AbortError");
        }
        if (steps >= maxSteps) {
          throw new Error(`AgentEngine exceeded maxSteps (${maxSteps})`);
        }
        steps += 1;

        activeCostTracker?.assertWithinBudget(sessionId, activeSpendCapUsd);

        if (budget) {
          const compactResult = await this.compaction.compactIfNeeded(
            messages,
            budget,
          );
          if (compactResult.compacted) {
            compacted = true;
            compactionTier = compactResult.tier;
            handoffSummary = compactResult.handoffSummary;
            messages.splice(0, messages.length, ...compactResult.messages);
            headEntryId = this.persistCompactionCheckpoint(
              sessionId,
              tree,
              headEntryId,
              compactResult,
            );
            if (compactResult.tier !== "none") {
              this.eventBus?.emit({
                type: "compaction.triggered",
                sessionId,
                tier: compactResult.tier,
                tokensBefore: compactResult.tokensBefore,
                tokensAfter: compactResult.tokensAfter,
                timestamp: Date.now(),
              });
            }
          }
        }

        aiTools = syncActivatedTools(
          aiTools,
          this.toolRegistry,
          sessionId,
          effectivePlanMode,
        );

        const stepOutcome = await this.runStepWithFallback({
          sessionId,
          turnId,
          workspaceDir,
          permissionCeiling,
          approvalMode,
          effortLevel: requestedEffort,
          modelRegistry: activeModelRegistry,
          agentDepth: options.agentDepth,
          parentSessionId: options.parentSessionId,
          abortSignal: options.abortSignal,
          systemPrompt,
          messages,
          tools: aiTools,
          requestInteractiveApproval: options.requestInteractiveApproval,
        });

        activeCostTracker?.recordUsage(
          sessionId,
          stepOutcome.modelId,
          stepOutcome.usage,
        );
        const contextWindow =
          activeModelRegistry?.getCapabilities(stepOutcome.modelId)
            ?.contextWindow ?? 128_000;
        const costUsd = activeCostTracker?.getSessionSpendUsd(sessionId) ?? 0;
        const utilizationPct = Math.min(
          100,
          Math.round(
            (stepOutcome.usage.inputTokens / Math.max(1, contextWindow)) * 1000,
          ) / 10,
        );
        this.eventBus?.emit({
          type: "context.updated",
          sessionId,
          inputTokens: stepOutcome.usage.inputTokens,
          outputTokens: stepOutcome.usage.outputTokens,
          contextWindow,
          utilizationPct,
          costUsd,
          timestamp: Date.now(),
        });

        fullText += stepOutcome.text;
        totalUsage.inputTokens += stepOutcome.usage.inputTokens;
        totalUsage.outputTokens += stepOutcome.usage.outputTokens;
        totalUsage.cacheReadTokens =
          (totalUsage.cacheReadTokens ?? 0) +
          (stepOutcome.usage.cacheReadTokens ?? 0);
        totalUsage.cacheWriteTokens =
          (totalUsage.cacheWriteTokens ?? 0) +
          (stepOutcome.usage.cacheWriteTokens ?? 0);

        if (stepOutcome.toolCalls.length === 0) {
          const assistantMsg: ModelMessage = {
            role: "assistant",
            content: stepOutcome.text,
          };
          messages.push(assistantMsg);
          headEntryId = this.persistMessage(
            sessionId,
            tree,
            headEntryId,
            assistantMsg,
          );
          break;
        }

        // Persist assistant message containing text + tool calls
        const assistantParts: Array<
          | { type: "text"; text: string }
          | {
              type: "tool-call";
              toolCallId: string;
              toolName: string;
              input: Record<string, unknown>;
            }
        > = [];
        if (stepOutcome.text.length > 0) {
          assistantParts.push({ type: "text", text: stepOutcome.text });
        }
        for (const tc of stepOutcome.toolCalls) {
          assistantParts.push({
            type: "tool-call",
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: tc.input,
          });
        }

        const assistantMsg: ModelMessage = {
          role: "assistant",
          content: assistantParts,
        };
        messages.push(assistantMsg);
        headEntryId = this.persistMessage(
          sessionId,
          tree,
          headEntryId,
          assistantMsg,
        );

        // Build tool result message from ordered StreamingToolExecutor results
        const toolResultParts = await Promise.all(
          stepOutcome.toolResults.map(async (res) => {
            if (!res.ok) {
              return {
                type: "tool-result" as const,
                toolCallId: res.toolCallId,
                toolName: res.toolName,
                output: {
                  type: "error-text" as const,
                  value: res.error ?? "Tool execution failed",
                },
              };
            }
            const maybeOffloaded = this.resultOffloader
              ? await this.resultOffloader.maybeOffload(
                  res.toolCallId,
                  res.output,
                )
              : res.output;
            const serialized =
              typeof maybeOffloaded === "string"
                ? maybeOffloaded
                : JSON.stringify(maybeOffloaded ?? null);
            return {
              type: "tool-result" as const,
              toolCallId: res.toolCallId,
              toolName: res.toolName,
              output: {
                type: "text" as const,
                value: serialized,
              },
            };
          }),
        );

        const toolMsg: ModelMessage = {
          role: "tool",
          content: toolResultParts,
        };
        messages.push(toolMsg);
        headEntryId = this.persistMessage(sessionId, tree, headEntryId, toolMsg);

        // Drain mid-turn steer messages at tool boundaries
        if (this.laneScheduler) {
          const steerTasks = this.laneScheduler.drainSteer(sessionId);
          for (const task of steerTasks) {
            const taskResult = await task.run();
            const steerText =
              typeof task.payload === "string"
                ? task.payload
                : typeof taskResult === "string"
                  ? taskResult
                  : JSON.stringify(task.payload ?? taskResult ?? "");
            if (steerText.trim().length > 0) {
              const steerMsg: ModelMessage = {
                role: "user",
                content: steerText,
              };
              messages.push(steerMsg);
              headEntryId = this.persistMessage(
                sessionId,
                tree,
                headEntryId,
                steerMsg,
              );
            }
          }
        }
      }

      this.eventBus?.emit({
        type: "turn.completed",
        sessionId,
        turnId,
        usage: totalUsage,
        timestamp: Date.now(),
      });

      return {
        sessionId,
        turnId,
        text: fullText,
        messages,
        usage: totalUsage,
        steps,
        compacted,
        compactionTier,
        handoffSummary,
      };
    } catch (error) {
      if (options.abortSignal?.aborted || isAbortLikeError(error)) {
        this.eventBus?.emit({
          type: "turn.cancelled",
          sessionId,
          turnId,
          reason: formatErrorMessage(error),
          timestamp: Date.now(),
        });
        throw error;
      }
      this.eventBus?.emit({
        type: "turn.failed",
        sessionId,
        turnId,
        error: formatErrorMessage(error),
        recoverable: isRetryableModelError(error),
        timestamp: Date.now(),
      });
      throw error;
    } finally {
      this.activeSessionId = undefined;
    }
  }

  private resolveStepCandidates(
    registry: ModelRegistry | undefined,
    effortLevel: EffortLevel | undefined,
  ): Array<{ model: LanguageModel; modelId: string }> {
    const candidates: Array<{ model: LanguageModel; modelId: string }> = [
      { model: this.currentModel, modelId: this.currentModelId },
    ];
    for (const fb of this.fallbackModels) {
      if (typeof fb === "string") {
        const resolver = registry ?? new ModelRegistry();
        const resolved = resolver.resolve(fb, { effort: effortLevel });
        candidates.push({ model: resolved.model, modelId: resolved.modelId });
      } else {
        candidates.push({ model: fb, modelId: extractModelId(fb) });
      }
    }
    return candidates;
  }

  private async runStepWithFallback(params: {
    sessionId: SessionId;
    turnId: TurnId;
    workspaceDir: string;
    permissionCeiling: PermissionDecision;
    approvalMode?: ApprovalMode;
    effortLevel?: EffortLevel;
    modelRegistry?: ModelRegistry;
    agentDepth?: number;
    parentSessionId?: SessionId;
    abortSignal?: AbortSignal;
    systemPrompt?: string;
    messages: readonly ModelMessage[];
    tools?: ToolSet;
    requestInteractiveApproval?: ToolInteractiveApprovalHandler;
  }): Promise<{
    modelId: string;
    text: string;
    toolCalls: PendingToolCall[];
    toolResults: ToolExecutionResultLike[];
    usage: TokenUsage;
  }> {
    const candidates = this.resolveStepCandidates(
      params.modelRegistry,
      params.effortLevel,
    );
    const effectiveMaxRetries =
      this.maxRetries ?? (this.fallbackModels.length > 0 ? 0 : 2);

    let lastError: unknown;
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i]!;
      const isFallback = i > 0;
      const candidateMessages = isFallback
        ? sanitizeMessagesForFallback(params.messages)
        : params.messages;
      const candidateEffort =
        params.effortLevel !== undefined
          ? params.modelRegistry
            ? params.modelRegistry.clampEffort(
                candidate.modelId,
                params.effortLevel,
              )
            : params.effortLevel
          : undefined;

      try {
        const outcome = await this.executeSingleStep(candidate.model, {
          ...params,
          messages: candidateMessages,
          effortLevel: candidateEffort,
          maxRetries: effectiveMaxRetries,
        });
        return {
          ...outcome,
          modelId: candidate.modelId,
        };
      } catch (error) {
        lastError = error;
        if (isRetryableModelError(error)) {
          this.fastMode?.recordRateLimit(extractRetryAfterMs(error));
        }
        const hasMoreFallbacks = i < candidates.length - 1;
        if (hasMoreFallbacks && isRetryableModelError(error)) {
          continue;
        }
        throw error;
      }
    }

    throw lastError;
  }

  private async executeSingleStep(
    model: LanguageModel,
    params: {
      sessionId: SessionId;
      turnId: TurnId;
      workspaceDir: string;
      permissionCeiling: PermissionDecision;
      approvalMode?: ApprovalMode;
      effortLevel?: EffortLevel;
      agentDepth?: number;
      parentSessionId?: SessionId;
      abortSignal?: AbortSignal;
      systemPrompt?: string;
      messages: readonly ModelMessage[];
      tools?: ToolSet;
      maxRetries: number;
      requestInteractiveApproval?: ToolInteractiveApprovalHandler;
    },
  ): Promise<{
    text: string;
    toolCalls: PendingToolCall[];
    toolResults: ToolExecutionResultLike[];
    usage: TokenUsage;
  }> {
    const executor = this.createToolExecutor
      ? this.createToolExecutor({
          sessionId: params.sessionId,
          turnId: params.turnId,
          workspaceDir: params.workspaceDir,
          abortSignal: params.abortSignal,
          permissionCeiling: params.permissionCeiling,
          approvalMode: params.approvalMode,
          agentDepth: params.agentDepth,
          parentSessionId: params.parentSessionId,
          eventBus: this.eventBus,
          requestInteractiveApproval: params.requestInteractiveApproval,
        })
      : createInlineFallbackExecutor({
          registry: this.toolRegistry,
          sessionId: params.sessionId,
          turnId: params.turnId,
          workspaceDir: params.workspaceDir,
          abortSignal: params.abortSignal,
          permissionCeiling: params.permissionCeiling,
          agentDepth: params.agentDepth,
          parentSessionId: params.parentSessionId,
          eventBus: this.eventBus,
          requestInteractiveApproval: params.requestInteractiveApproval,
        });

    try {
      const result = streamText({
        model,
        system: params.systemPrompt,
        messages: [...params.messages],
        tools: params.tools,
        abortSignal: params.abortSignal,
        maxRetries: params.maxRetries,
        ...(params.effortLevel !== undefined
          ? { reasoning: params.effortLevel }
          : {}),
      });

      let text = "";
      const toolCalls: PendingToolCall[] = [];
      const usage: TokenUsage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };

      for await (const part of result.fullStream) {
        switch (part.type) {
          case "text-delta": {
            text += part.text;
            this.eventBus?.emit({
              type: "text.delta",
              sessionId: params.sessionId,
              turnId: params.turnId,
              delta: part.text,
              timestamp: Date.now(),
            });
            break;
          }
          case "reasoning-delta": {
            this.eventBus?.emit({
              type: "thinking.delta",
              sessionId: params.sessionId,
              turnId: params.turnId,
              delta: part.text,
              timestamp: Date.now(),
            });
            break;
          }
          case "tool-call": {
            const args = normalizeInputRecord(part.input);
            toolCalls.push({
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: args,
            });
            executor.push({
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              args,
            });
            break;
          }
          case "finish": {
            usage.inputTokens = part.totalUsage.inputTokens ?? 0;
            usage.outputTokens = part.totalUsage.outputTokens ?? 0;
            usage.cacheReadTokens =
              part.totalUsage.inputTokenDetails?.cacheReadTokens ?? 0;
            usage.cacheWriteTokens =
              part.totalUsage.inputTokenDetails?.cacheWriteTokens ?? 0;
            break;
          }
          case "abort": {
            throw new DOMException("Turn cancelled by user", "AbortError");
          }
          case "error": {
            throw part.error;
          }
        }
      }

      if (params.abortSignal?.aborted) {
        throw new DOMException("Turn cancelled by user", "AbortError");
      }

      const toolResults =
        toolCalls.length > 0 ? await executor.flushOrderedResults() : [];

      return {
        text,
        toolCalls,
        toolResults,
        usage,
      };
    } catch (error) {
      executor.abort?.(error);
      throw error;
    }
  }
}

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
  estimateMessageTokens,
  isContextLengthError,
  type CompactionBudget,
  type CompactionResult,
  type CompactionTier,
} from "./compaction";
import type { EventBus } from "./event-bus";
import type { LaneScheduler } from "./lane-scheduler";
import { MemoryManager, redactSecrets, type FrozenMemorySnapshot } from "./memory";
import {
  CostTracker,
  FastModeStateMachine,
  ModelRegistry,
  type ModelCapabilities,
} from "./model-registry";
import {
  SessionRuntimeRegistry,
  type SessionRuntimeState,
} from "./session-runtime-registry";
import type { NotificationQueue } from "./task-registry";
import { StreamingThinkTagParser } from "./think-parser";
import type {
  AgentMessageTurnItem,
  ApprovalMode,
  ChannelSource,
  CompactionTurnItem,
  DiffHunk,
  EffortLevel,
  HarnessEvent,
  ItemStatus,
  MaybePromise,
  NoticeTurnItem,
  PermissionDecision,
  PlanMode,
  ReasoningTurnItem,
  SessionId,
  TokenUsage,
  ToolCallId,
  ToolCallTurnItem,
  ToolContext,
  ToolKind,
  ToolOutputEvent,
  TurnId,
  TurnItem,
  TurnItemDiff,
  UserMessageTurnItem,
} from "./types";

/** Structural interface matching `@harness/storage` `SessionRecord`. */
export interface SessionRecordLike {
  id: SessionId;
  headEntryId: string | null;
  workspaceDir: string | null;
  channel: ChannelSource;
}

/** Structural interface matching `@harness/storage` `SqliteStore` and `StorageAdapter`. */
export interface SessionStoreLike {
  getSession(id: SessionId): MaybePromise<SessionRecordLike | null>;
  createSession(input: {
    id?: SessionId;
    title?: string | null;
    channel?: ChannelSource;
    workspaceDir?: string | null;
    headEntryId?: string | null;
  }): MaybePromise<SessionRecordLike>;
  updateSession(
    id: SessionId,
    input: {
      headEntryId?: string | null;
      workspaceDir?: string | null;
    },
  ): MaybePromise<unknown>;
  indexMessage(input: {
    sessionId: SessionId;
    entryId: string;
    role: string;
    content: string;
    createdAt?: number;
  }): MaybePromise<void>;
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
  ): MaybePromise<JsonlEntryLike>;
  getBranch(leafId: string): MaybePromise<JsonlEntryLike[]>;
}

export const DEFAULT_SYSTEM_PROMPT =
  "You are Harness, a helpful AI coding assistant. Answer conversational, general knowledge, and simple math questions directly in plain text without calling tools. If the [WORKSPACE] context below already answers the user's question (such as top-level files or workspace packages), answer directly from [WORKSPACE] without calling tools. Only call a tool (`read`, `glob`, `grep`, or `bash`) when you need file contents or details not already shown in [WORKSPACE]. Never invent files, packages, or ecosystems that are not in the workspace, and never print raw JSON tool calls in your response text.";

/** Structural interface matching `@harness/tools` `AnyTool`. */
export interface ToolLike {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly permission?: PermissionDecision;
  readonly isReadOnly?: boolean;
  readonly toolKind?: ToolKind;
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
  denied?: boolean;
  fatal?: boolean;
  durationMs: number;
}

/** Structural interface matching `@harness/tools` `StreamingToolExecutor`. */
export interface ToolExecutorLike {
  push(toolCall: {
    toolCallId: ToolCallId;
    toolName: string;
    args: Record<string, unknown>;
    itemId?: string;
  }): void;
  flushOrderedResults(): Promise<ToolExecutionResultLike[]>;
  abort?(reason?: unknown): void | Promise<void>;
}

/** Structural interface matching `@harness/tools` `ResultOffloader`. */
export interface ResultOffloaderLike {
  maybeOffload<T>(
    toolCallId: string,
    output: T,
    sessionId?: string,
  ): Promise<T | unknown>;
}

/** Interactive approval callback used when tool execution reaches `"ask"`. */
export type ToolInteractiveApprovalHandler = (req: {
  requestId?: string;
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
  parentItemId?: string;
  eventBus?: EventBus;
  toolRegistry?: ToolRegistryLike;
  requestInteractiveApproval?: ToolInteractiveApprovalHandler;
  allocOrdinal?: () => number;
  stepIndex?: number;
  onToolEmittedItem?: (item: TurnItem) => Promise<void> | void;
}) => ToolExecutorLike;

export interface InlinePermissionAskHookContext {
  sessionId: SessionId;
  toolName: string;
  args: Record<string, unknown>;
  currentDecision: PermissionDecision;
}

export interface InlinePreToolCallHookContext {
  sessionId: SessionId;
  toolCallId: ToolCallId;
  toolName: string;
  args: Record<string, unknown>;
}

export interface InlinePostToolCallHookContext {
  sessionId: SessionId;
  toolCallId: ToolCallId;
  toolName: string;
  args: Record<string, unknown>;
  output?: unknown;
  error?: string;
}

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
  sessionRuntimeRegistry?: SessionRuntimeRegistry;
  notificationQueue?: NotificationQueue;
  eventBus?: EventBus;
  laneScheduler?: LaneScheduler;
  store?: SessionStoreLike;
  tree?: TranscriptTreeLike;
  getTree?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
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
  /** Optional default temperature override passed to `streamText`. */
  temperature?: number;
  /** Optional frozen `<available_skills>` XML summary block appended to session prefix. */
  skillsIndexBlock?: string;
  /** Optional frozen Space context block appended to session prefix. */
  spaceContextBlock?: string;
  /** Maximum per-session entries retained in internal LRU caches. Defaults to `1000`. */
  maxCachedSessions?: number;
  /** Optional hooks and output redaction applied by the inline fallback executor. */
  runPermissionAskHook?: (
    ctx: InlinePermissionAskHookContext,
  ) => MaybePromise<{ decision?: PermissionDecision; reason?: string } | void>;
  runPreToolCallHook?: (
    ctx: InlinePreToolCallHookContext,
  ) => MaybePromise<{ args?: Record<string, unknown>; block?: boolean; reason?: string } | void>;
  runPostToolCallHook?: (
    ctx: InlinePostToolCallHookContext,
  ) => MaybePromise<{ output?: unknown; error?: string } | void>;
  redactOutput?: <T>(value: T) => T;
  /** Optional callback invoked when unexpected frozen prompt-prefix drift is detected. */
  onPromptCacheBreak?: (info: {
    sessionId: SessionId;
    previousHash: string;
    currentHash: string;
  }) => void;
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
  modelId?: string;
  modelRegistry?: ModelRegistry;
  costTracker?: CostTracker;
  sessionSpendCapUsd?: number;
  agentDepth?: number;
  parentSessionId?: SessionId;
  parentItemId?: string;
  messages?: ModelMessage[];
  contextBudget?: CompactionBudget;
  maxSteps?: number;
  bypassLane?: boolean;
  temperature?: number;
  /** Optional system prompt override (used by `.agent.md` personas and `ForkAgent` CacheSafeParams). */
  systemPrompt?: string;
  /** Optional scoped tool registry override for isolated subagent/fork turns. */
  toolRegistry?: ToolRegistryLike;
  /** Optional tool allowlist (only these tool names are exposed & executable on this turn). */
  allowedTools?: readonly string[];
  /** Optional tool denylist (excluded from exposure & execution on this turn). */
  disallowedTools?: readonly string[];
  /** Optional frozen `<available_skills>` summary block for this session. */
  skillsIndexBlock?: string;
  /** Optional frozen Space context block for this session. */
  spaceContextBlock?: string;
  requestInteractiveApproval?: ToolInteractiveApprovalHandler;
  runPermissionAskHook?: AgentEngineConfig["runPermissionAskHook"];
  runPreToolCallHook?: AgentEngineConfig["runPreToolCallHook"];
  runPostToolCallHook?: AgentEngineConfig["runPostToolCallHook"];
  redactOutput?: AgentEngineConfig["redactOutput"];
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
  providerOptions?: Record<string, Record<string, unknown>>;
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

function coerceNumericField(
  obj: Record<string, unknown>,
  key: string,
): void {
  const val = obj[key];
  if (typeof val === "string" && /^-?\d+(?:\.\d+)?$/.test(val.trim())) {
    const parsed = Number(val.trim());
    if (Number.isFinite(parsed)) {
      obj[key] = parsed;
    }
  }
}

export function repairToolCallArgs(
  toolName: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input };
  const hasNonEmptyString = (val: unknown): val is string =>
    typeof val === "string" && val.trim().length > 0;

  if (toolName === "glob") {
    if (!hasNonEmptyString(out.pattern)) {
      for (const alias of ["query", "glob", "filePattern", "filter", "match"]) {
        const candidate = out[alias];
        if (hasNonEmptyString(candidate)) {
          out.pattern = candidate.trim();
          break;
        }
      }
    }

    for (const dirAlias of ["path", "dir", "directory"]) {
      const candidate = out[dirAlias];
      if (!hasNonEmptyString(candidate)) continue;
      const trimmed = candidate.trim();
      if (!hasNonEmptyString(out.pattern) && /[*?[\]]/.test(trimmed)) {
        out.pattern = trimmed;
      } else if (!hasNonEmptyString(out.cwd)) {
        out.cwd = trimmed;
      }
    }

    if (!hasNonEmptyString(out.pattern)) {
      out.pattern = "*";
    }
    coerceNumericField(out, "limit");
    coerceNumericField(out, "offset");
    return out;
  }

  if (
    toolName === "read" ||
    toolName === "write" ||
    toolName === "edit" ||
    toolName === "hashline_edit"
  ) {
    if (!hasNonEmptyString(out.path)) {
      for (const alias of [
        "file_path",
        "filepath",
        "file",
        "filename",
        "target",
      ]) {
        const candidate = out[alias];
        if (hasNonEmptyString(candidate)) {
          out.path = candidate.trim();
          break;
        }
      }
    }
    if (toolName === "read") {
      if (out.offset === undefined) {
        for (const alias of ["start_line", "startLine", "from_line", "line"]) {
          if (out[alias] !== undefined) {
            out.offset = out[alias];
            break;
          }
        }
      }
      if (out.limit === undefined) {
        for (const alias of ["max_lines", "maxLines", "lines", "count"]) {
          if (out[alias] !== undefined) {
            out.limit = out[alias];
            break;
          }
        }
      }
      coerceNumericField(out, "offset");
      coerceNumericField(out, "limit");
    }
    if (toolName === "write") {
      if (typeof out.content !== "string") {
        for (const alias of ["contents", "text", "body", "data"]) {
          if (typeof out[alias] === "string") {
            out.content = out[alias];
            break;
          }
        }
      }
    }
    if (toolName === "edit") {
      if (typeof out.oldText !== "string") {
        for (const alias of ["old_text", "old_string", "oldString", "search"]) {
          if (typeof out[alias] === "string") {
            out.oldText = out[alias];
            break;
          }
        }
      }
      if (typeof out.newText !== "string") {
        for (const alias of ["new_text", "new_string", "newString", "replace"]) {
          if (typeof out[alias] === "string") {
            out.newText = out[alias];
            break;
          }
        }
      }
    }
    return out;
  }

  if (toolName === "bash") {
    if (!hasNonEmptyString(out.command)) {
      for (const alias of ["cmd", "script", "shell_command"]) {
        const candidate = out[alias];
        if (hasNonEmptyString(candidate)) {
          out.command = candidate.trim();
          break;
        }
      }
    }
    if (!hasNonEmptyString(out.cwd)) {
      for (const alias of ["dir", "directory", "workdir"]) {
        const candidate = out[alias];
        if (hasNonEmptyString(candidate)) {
          out.cwd = candidate.trim();
          break;
        }
      }
    }
    if (out.timeoutMs === undefined && out.timeout !== undefined) {
      out.timeoutMs = out.timeout;
    }
    if (out.yieldMs === undefined && out.yield_ms !== undefined) {
      out.yieldMs = out.yield_ms;
    }
    coerceNumericField(out, "timeoutMs");
    coerceNumericField(out, "yieldMs");
    return out;
  }

  if (toolName === "grep") {
    if (!hasNonEmptyString(out.pattern)) {
      for (const alias of ["query", "regex", "search", "term"]) {
        const candidate = out[alias];
        if (hasNonEmptyString(candidate)) {
          out.pattern = candidate.trim();
          break;
        }
      }
    }
    if (!hasNonEmptyString(out.path)) {
      for (const alias of ["dir", "directory", "cwd"]) {
        const candidate = out[alias];
        if (hasNonEmptyString(candidate)) {
          out.path = candidate.trim();
          break;
        }
      }
    }
    if (out.maxResults === undefined) {
      for (const alias of ["limit", "max_results", "count"]) {
        if (out[alias] !== undefined) {
          out.maxResults = out[alias];
          break;
        }
      }
    }
    coerceNumericField(out, "maxResults");
    return out;
  }

  if (toolName === "web_search") {
    if (!hasNonEmptyString(out.query)) {
      for (const alias of ["q", "search", "term"]) {
        const candidate = out[alias];
        if (hasNonEmptyString(candidate)) {
          out.query = candidate.trim();
          break;
        }
      }
    }
    if (out.maxResults === undefined) {
      for (const alias of ["limit", "max_results", "count"]) {
        if (out[alias] !== undefined) {
          out.maxResults = out[alias];
          break;
        }
      }
    }
    coerceNumericField(out, "maxResults");
    return out;
  }

  return out;
}

/**
 * Extracts structured tool calls leaked inside fenced code blocks (```` ```json ````),
 * `<tool_call>...</tool_call>` XML tags, or trailing JSON after a prose preamble.
 * Returns cleaned prose text plus any recovered tool calls.
 */
export function extractEmbeddedLeakedToolCalls(
  rawText: string,
  knownToolNames: ReadonlySet<string>,
): {
  cleanText: string;
  calls: Array<{ toolName: string; input: Record<string, unknown> }>;
  strippedMalformed: boolean;
} {
  const calls: Array<{ toolName: string; input: Record<string, unknown> }> = [];
  let strippedMalformed = false;
  let working = rawText;

  const tryParseCallObj = (
    rawJson: string,
  ): { toolName: string; input: Record<string, unknown> } | "malformed" | null => {
    const trimmed = rawJson.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const name =
          typeof obj.name === "string"
            ? obj.name
            : typeof obj.tool === "string"
              ? obj.tool
              : undefined;
        if (name && knownToolNames.has(name)) {
          const rawArgs =
            "parameters" in obj
              ? obj.parameters
              : "arguments" in obj
                ? obj.arguments
                : "input" in obj
                  ? obj.input
                  : undefined;
          if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
            return { toolName: name, input: normalizeInputRecord(rawArgs) };
          }
          if (rawArgs === undefined) {
            return { toolName: name, input: {} };
          }
          return "malformed";
        }
      }
    } catch {
      const nameMatch = trimmed.match(/"(?:name|tool)"\s*:\s*"([^"]+)"/);
      if (nameMatch?.[1] && knownToolNames.has(nameMatch[1])) {
        const repaired = repairTruncatedToolCallJson(trimmed);
        if (repaired) {
          const rName =
            typeof repaired.name === "string"
              ? repaired.name
              : typeof repaired.tool === "string"
                ? repaired.tool
                : undefined;
          const rArgs =
            "parameters" in repaired
              ? repaired.parameters
              : "arguments" in repaired
                ? repaired.arguments
                : "input" in repaired
                  ? repaired.input
                  : undefined;
          if (
            rName &&
            knownToolNames.has(rName) &&
            rArgs &&
            typeof rArgs === "object" &&
            !Array.isArray(rArgs)
          ) {
            return { toolName: rName, input: normalizeInputRecord(rArgs) };
          }
        }
        return "malformed";
      }
    }
    return null;
  };

  // 1. `<tool_call>...</tool_call>` XML tags (Qwen / Hermes / Ollama)
  working = working.replace(
    /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi,
    (match, inner: string) => {
      const parsed = tryParseCallObj(inner);
      if (parsed === "malformed") {
        strippedMalformed = true;
        return "";
      }
      if (parsed) {
        calls.push(parsed);
        return "";
      }
      return match;
    },
  );

  // 2. Fenced ```json / ```tool_call blocks containing tool call objects
  working = working.replace(
    /```(?:json|tool_call)?\s*\n([\s\S]*?)\n```/gi,
    (match, inner: string) => {
      const parsed = tryParseCallObj(inner);
      if (parsed === "malformed") {
        strippedMalformed = true;
        return "";
      }
      if (parsed) {
        calls.push(parsed);
        return "";
      }
      return match;
    },
  );

  // 3. Prose-preamble followed by a trailing JSON tool-call object at the end of the message
  if (calls.length === 0) {
    const trimmedEnd = working.trimEnd();
    if (trimmedEnd.endsWith("}")) {
      let depth = 0;
      let inStr = false;
      let startIdx = -1;
      for (let i = trimmedEnd.length - 1; i >= 0; i -= 1) {
        const ch = trimmedEnd[i]!;
        if (inStr) {
          if (ch === '"') {
            let backslashes = 0;
            for (let j = i - 1; j >= 0 && trimmedEnd[j] === "\\"; j -= 1) {
              backslashes += 1;
            }
            if (backslashes % 2 === 0) {
              inStr = false;
            }
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === "}") {
          depth += 1;
        } else if (ch === "{") {
          depth -= 1;
          if (depth === 0) {
            startIdx = i;
            break;
          }
        }
      }
      if (startIdx > 0) {
        const candidate = trimmedEnd.slice(startIdx);
        const parsed = tryParseCallObj(candidate);
        if (parsed && parsed !== "malformed") {
          calls.push(parsed);
          working = trimmedEnd.slice(0, startIdx).trimEnd();
        }
      }
    }
  }

  return {
    cleanText: working.trim(),
    calls,
    strippedMalformed,
  };
}

function canonicalizeToolSignature(
  toolName: string,
  args: Record<string, unknown>,
): string {
  const sortKeys = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(sortKeys);
    if (val && typeof val === "object") {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(val as Record<string, unknown>).sort()) {
        sorted[k] = sortKeys((val as Record<string, unknown>)[k]);
      }
      return sorted;
    }
    return val;
  };
  return `${toolName}:${JSON.stringify(sortKeys(args))}`;
}

function isAnthropicModelId(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return (
    lower.startsWith("anthropic/") ||
    lower.includes("claude-") ||
    (lower.startsWith("bedrock/") && lower.includes("claude"))
  );
}

export function isTruncatedOrMalformedToolCallError(
  error: unknown,
  depth = 0,
): boolean {
  if (depth > 4 || error == null || typeof error !== "object") {
    return false;
  }
  const rec = error as Record<string, unknown>;
  const data =
    rec.data && typeof rec.data === "object"
      ? (rec.data as Record<string, unknown>)
      : undefined;
  const text = [
    typeof rec.message === "string" ? rec.message : "",
    typeof data?.message === "string" ? data.message : "",
    typeof rec.responseBody === "string" ? rec.responseBody : "",
  ]
    .join(" ")
    .toLowerCase();
  if (
    text.includes("invalid tool call arguments") ||
    text.includes("unexpected end of json input")
  ) {
    return true;
  }
  return (
    isTruncatedOrMalformedToolCallError(rec.cause, depth + 1) ||
    isTruncatedOrMalformedToolCallError(rec.error, depth + 1)
  );
}

function isOllamaModelId(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.startsWith("ollama/") || lower.startsWith("openai-compatible/ollama");
}

function attachAnthropicCacheControl<T extends object>(target: T): T {
  const existing = (target as { providerOptions?: Record<string, unknown> })
    .providerOptions;
  return {
    ...target,
    providerOptions: {
      ...(existing ?? {}),
      anthropic: {
        ...((existing?.anthropic as Record<string, unknown> | undefined) ?? {}),
        cacheControl: { type: "ephemeral" },
      },
    },
  };
}

export function applyAnthropicCacheBreakpoints(
  messages: readonly ModelMessage[],
): ModelMessage[] {
  if (messages.length === 0) {
    return [];
  }
  const cloned = [...messages];
  // Attach explicit breakpoint on the penultimate message boundary (or single message if length === 1).
  const targetIdx = cloned.length >= 2 ? cloned.length - 2 : 0;
  cloned[targetIdx] = attachAnthropicCacheControl(cloned[targetIdx]!);
  return cloned;
}

function applyAnthropicToolCacheBreakpoint(
  tools: ToolSet | undefined,
  staticTailToolName?: string,
): ToolSet | undefined {
  if (!tools) {
    return undefined;
  }
  const keys = Object.keys(tools);
  if (keys.length === 0) {
    return tools;
  }
  const targetKey =
    staticTailToolName &&
    Object.prototype.hasOwnProperty.call(tools, staticTailToolName)
      ? staticTailToolName
      : keys[keys.length - 1]!;
  const cloned: ToolSet = { ...tools };
  const targetTool = cloned[targetKey];
  if (targetTool) {
    cloned[targetKey] = attachAnthropicCacheControl(targetTool);
  }
  return cloned;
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

const WORKSPACE_IGNORE_ENTRIES = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  ".DS_Store",
  ".turbo",
  ".cache",
  "coverage",
]);

const WORKSPACE_MAX_ENTRIES = 24;

function listDirectoryChildren(
  dir: string,
  options: { dirsOnly?: boolean } = {},
): { entries: string[]; totalCount: number } {
  const dirents = readdirSync(dir, { withFileTypes: true });
  const dirs: string[] = [];
  const files: string[] = [];

  for (const entry of dirents) {
    if (WORKSPACE_IGNORE_ENTRIES.has(entry.name)) {
      continue;
    }
    if (options.dirsOnly && entry.name.startsWith(".")) {
      continue;
    }
    if (entry.isDirectory()) {
      dirs.push(`${entry.name}/`);
    } else if (!options.dirsOnly) {
      files.push(entry.name);
    }
  }

  dirs.sort((a, b) => a.localeCompare(b));
  files.sort((a, b) => a.localeCompare(b));
  const combined = [...dirs, ...files];
  return {
    entries: combined.slice(0, WORKSPACE_MAX_ENTRIES),
    totalCount: combined.length,
  };
}

function formatCappedEntries(entries: string[], totalCount: number): string {
  if (entries.length === 0) {
    return "(empty)";
  }
  const suffix =
    totalCount > entries.length
      ? `, +${totalCount - entries.length} more`
      : "";
  return `${entries.join(", ")}${suffix}`;
}

/**
 * Builds a compact, grounded workspace orientation snapshot (~60-120 tokens)
 * for system-prompt injection, including top-level entries and expanded
 * `package.json` `workspaces` roots when present.
 */
export function buildWorkspaceSnapshot(workspaceDir: string): string {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    return "";
  }

  try {
    const top = listDirectoryChildren(workspaceDir);
    const lines: string[] = [
      "[WORKSPACE]",
      `Directory: ${workspaceDir}`,
      `Top-level: ${formatCappedEntries(top.entries, top.totalCount)}`,
    ];

    const pkgPath = join(workspaceDir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const raw = readFileSync(pkgPath, "utf8");
        const parsed = JSON.parse(raw) as {
          name?: unknown;
          workspaces?: unknown;
        };
        const pkgName =
          typeof parsed.name === "string" && parsed.name.trim().length > 0
            ? parsed.name.trim()
            : undefined;
        const rawWorkspaces = Array.isArray(parsed.workspaces)
          ? parsed.workspaces
          : parsed.workspaces &&
              typeof parsed.workspaces === "object" &&
              Array.isArray((parsed.workspaces as { packages?: unknown }).packages)
            ? (parsed.workspaces as { packages: unknown[] }).packages
            : [];
        const workspacePatterns = rawWorkspaces.filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0,
        );

        const pkgMetaParts: string[] = [];
        if (pkgName) {
          pkgMetaParts.push(`name="${pkgName}"`);
        }
        if (workspacePatterns.length > 0) {
          pkgMetaParts.push(`workspaces=${JSON.stringify(workspacePatterns)}`);
        }
        if (pkgMetaParts.length > 0) {
          lines.push(`Root package.json: ${pkgMetaParts.join(", ")}`);
        }

        const packageLines: string[] = [];
        for (const pattern of workspacePatterns) {
          const normalized = pattern.trim().replace(/\\/g, "/");
          if (!normalized.endsWith("/*")) {
            continue;
          }
          const rootRel = normalized.slice(0, -2).replace(/\/+$/, "");
          if (!rootRel) {
            continue;
          }
          const rootAbs = join(workspaceDir, rootRel);
          if (!existsSync(rootAbs)) {
            continue;
          }
          try {
            const children = listDirectoryChildren(rootAbs, { dirsOnly: true });
            if (children.entries.length > 0) {
              const cleanNames = children.entries.map((d) =>
                d.endsWith("/") ? d.slice(0, -1) : d,
              );
              packageLines.push(
                `- ${rootRel}/: ${formatCappedEntries(cleanNames, children.totalCount)}`,
              );
            }
          } catch {
            // Skip unreadable workspace root
          }
        }

        if (packageLines.length > 0) {
          lines.push("Workspace packages:");
          lines.push(...packageLines);
        }
      } catch {
        // Ignore malformed package.json
      }
    }

    return lines.join("\n");
  } catch {
    return "";
  }
}

const SMALL_LOCAL_MODEL_SIZE_RE =
  /(?:^|[:\-_])(?:0\.5|1|1\.5|2|3|4|6|7|8|9|10|11|12|13|14)b(?:$|[:\-_])/;
const SMALL_LOCAL_CONTEXT_WINDOW_THRESHOLD = 16_384;

/**
 * Returns `true` when `modelId` identifies a small local Ollama model whose
 * small context window (`<= 16_384`) or small-parameter tag benefits from a
 * focused core toolset. Classifies via `ModelCapabilities.contextWindow` when
 * available so large local models (e.g. `qwen3-coder:480b`) keep full tools.
 */
export function isSmallLocalModel(
  modelId: string,
  capabilities?: Pick<ModelCapabilities, "contextWindow"> | number,
): boolean {
  const id = modelId.trim().toLowerCase();
  if (!id) {
    return false;
  }
  const isOllama =
    id.startsWith("ollama/") || id.startsWith("openai-compatible/ollama");
  if (!isOllama || id.endsWith("-cloud")) {
    return false;
  }
  const ctx =
    typeof capabilities === "number"
      ? capabilities
      : capabilities?.contextWindow;
  if (ctx !== undefined && Number.isFinite(ctx) && ctx > 0) {
    return ctx <= SMALL_LOCAL_CONTEXT_WINDOW_THRESHOLD;
  }
  return SMALL_LOCAL_MODEL_SIZE_RE.test(id);
}

const SMALL_MODEL_EXCLUDED_TOOLS = new Set([
  "ToolSearch",
  "execute_code",
  "read_tool_result",
  "update_plan",
  "web_search",
  "task_output",
  "task_input",
  "task_stop",
  "task_list",
  "session_search",
  "render_canvas",
  "lsp_diagnostics",
]);

function createScopedToolRegistryView(
  base: ToolRegistryLike | undefined,
  allowedTools?: readonly string[],
  disallowedTools?: readonly string[],
): ToolRegistryLike | undefined {
  if (!base) {
    return undefined;
  }
  const hasAllow = Array.isArray(allowedTools) && allowedTools.length > 0;
  const hasDisallow =
    Array.isArray(disallowedTools) && disallowedTools.length > 0;
  if (!hasAllow && !hasDisallow) {
    return base;
  }
  const allowSet = hasAllow ? new Set(allowedTools) : null;
  const disallowSet = hasDisallow ? new Set(disallowedTools) : null;
  const isPermitted = (name: string): boolean => {
    if (allowSet && !allowSet.has(name)) return false;
    if (disallowSet && disallowSet.has(name)) return false;
    return true;
  };
  return {
    list(opts) {
      return base.list(opts).filter((tool) => isPermitted(tool.name));
    },
    get(name) {
      if (!isPermitted(name)) return undefined;
      return base.get(name);
    },
  };
}

function hasDeferredTools(
  registry: ToolRegistryLike,
  sessionId: SessionId,
): boolean {
  const all = registry.list({ includeDeferred: true, sessionId }).length;
  const active = registry.list({ includeDeferred: false, sessionId }).length;
  return all > active;
}

const MAX_LEAKED_TOOL_CALL_CHARS = 1500;
const LEAKED_NAME_KEY_PREFIX_RE = /^\s*(?:"(?:n(?:a(?:m(?:e)?)?)?)?)?$/;

export interface LeakedToolCallParseResult {
  status: "incomplete" | "none" | "matched";
  toolName?: string;
  input?: Record<string, unknown>;
  remainder?: string;
  malformed?: boolean;
}

/**
 * Inspects a buffered text prefix for a raw JSON tool call leaked into
 * assistant plain text (e.g. `{"name": "bash", "parameters": ...}`).
 */
function repairTruncatedToolCallJson(
  rawCandidate: string,
): Record<string, unknown> | null {
  let text = rawCandidate.trim().replace(/[“”]/g, '"');
  // Strip dangling trailing comma/quote/brace before balancing braces
  text = text.replace(/,\s*"?\s*\}?$/, "");

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
    }
  }
  if (inString) {
    text += '"';
  }
  while (depth > 0) {
    text += "}";
    depth -= 1;
  }

  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Unrepairable JSON
  }
  return null;
}

export function extractLeadingLeakedToolCall(
  buffer: string,
  knownToolNames: ReadonlySet<string>,
  finalize = false,
): LeakedToolCallParseResult {
  let idx = 0;
  while (idx < buffer.length && /\s/.test(buffer[idx]!)) {
    idx += 1;
  }
  if (buffer[idx] === "}") {
    idx += 1;
    while (idx < buffer.length && /\s/.test(buffer[idx]!)) {
      idx += 1;
    }
    if (idx >= buffer.length) {
      return !finalize && buffer.length < MAX_LEAKED_TOOL_CALL_CHARS
        ? { status: "incomplete" }
        : { status: "none" };
    }
  }
  if (idx >= buffer.length) {
    return !finalize && buffer.length < MAX_LEAKED_TOOL_CALL_CHARS
      ? { status: "incomplete" }
      : { status: "none" };
  }
  if (buffer[idx] !== "{") {
    return { status: "none" };
  }

  const openIdx = idx;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let endIdx = -1;

  for (let i = openIdx; i < buffer.length; i += 1) {
    const ch = buffer[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }

  if (endIdx === -1) {
    const rawCandidate = buffer.slice(openIdx);
    const nameMatch = rawCandidate.match(/"name"\s*:\s*"([^"]+)"/);
    if (
      finalize &&
      nameMatch?.[1] &&
      knownToolNames.has(nameMatch[1]) &&
      (rawCandidate.includes('"parameters"') ||
        rawCandidate.includes('"arguments"'))
    ) {
      const repaired = repairTruncatedToolCallJson(rawCandidate);
      if (repaired && typeof repaired.name === "string" && knownToolNames.has(repaired.name)) {
        const rawArgs =
          "parameters" in repaired ? repaired.parameters : repaired.arguments;
        if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
          return {
            status: "matched",
            toolName: repaired.name,
            input: normalizeInputRecord(rawArgs),
            remainder: "",
          };
        }
      }
      return { status: "matched", malformed: true, remainder: "" };
    }
    if (!finalize && buffer.length < MAX_LEAKED_TOOL_CALL_CHARS) {
      const inside = buffer.slice(openIdx + 1);
      if (
        inside.includes('"name"') ||
        LEAKED_NAME_KEY_PREFIX_RE.test(inside)
      ) {
        return { status: "incomplete" };
      }
    }
    return { status: "none" };
  }

  const candidate = buffer.slice(openIdx, endIdx + 1);
  const remainder = buffer.slice(endIdx + 1);

  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      const obj = parsed as Record<string, unknown>;
      if (
        typeof obj.name === "string" &&
        knownToolNames.has(obj.name) &&
        ("parameters" in obj || "arguments" in obj)
      ) {
        const rawArgs =
          "parameters" in obj ? obj.parameters : obj.arguments;
        if (
          rawArgs &&
          typeof rawArgs === "object" &&
          !Array.isArray(rawArgs)
        ) {
          return {
            status: "matched",
            toolName: obj.name,
            input: normalizeInputRecord(rawArgs),
            remainder,
          };
        }
        return { status: "matched", malformed: true, remainder };
      }
    }
    return { status: "none" };
  } catch {
    const nameMatch = candidate.match(/"name"\s*:\s*"([^"]+)"/);
    if (
      nameMatch?.[1] &&
      knownToolNames.has(nameMatch[1]) &&
      (candidate.includes('"parameters"') ||
        candidate.includes('"arguments"'))
    ) {
      return { status: "matched", malformed: true, remainder };
    }
    return { status: "none" };
  }
}

const READ_ONLY_TOOL_NAMES = new Set([
  "read",
  "glob",
  "grep",
  "web_search",
  "read_tool_result",
  "ToolSearch",
  "update_plan",
  "task_output",
  "task_list",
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

function shouldIncludeToolForModel(
  t: ToolLike,
  planMode: PlanMode,
  deferredPresent: boolean,
  smallLocal: boolean,
): boolean {
  if (planMode === "plan" && !isToolAllowedInPlanMode(t)) {
    return false;
  }
  if (t.name === "ToolSearch" && !deferredPresent) {
    return false;
  }
  if (smallLocal && SMALL_MODEL_EXCLUDED_TOOLS.has(t.name)) {
    if (!(planMode === "plan" && t.name === "update_plan")) {
      return false;
    }
  }
  return true;
}

const SMALL_MODEL_CORE_DESCRIPTIONS: Record<string, string> = {
  read: "Read the text contents of a file (for example package.json or README.md). Use this whenever asked about the contents of a specific file.",
  glob: 'Find file paths matching a glob pattern (for example "packages/*/package.json"). Searches filenames only, never file contents.',
  grep: "Search for a text or regex pattern inside workspace files.",
  bash: "Run a shell command in the workspace directory.",
  write: "Create or overwrite a file in the workspace.",
  hashline_edit: "Edit specific lines of a file.",
  spawn_subagent:
    "Delegate a task to an isolated subagent (supports fork, worktree isolation, or run_in_background).",
};

function getToolDescriptionForModel(t: ToolLike, smallLocal: boolean): string {
  if (smallLocal) {
    const concise = SMALL_MODEL_CORE_DESCRIPTIONS[t.name];
    if (concise) {
      return concise;
    }
  }
  return t.description;
}

/**
 * Formats tool outputs concisely before feeding them back to the model so small
 * context windows are not wasted on redundant JSON metadata like `read.lines`.
 */
export function formatToolOutputForModel(
  toolName: string,
  output: unknown,
): string {
  if (typeof output === "string") {
    return output;
  }
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    if (
      toolName === "read" &&
      typeof record.content === "string" &&
      typeof record.path === "string"
    ) {
      const offset = typeof record.offset === "number" ? record.offset : 1;
      const limitCount = typeof record.limit === "number" ? record.limit : 0;
      const endLine = limitCount > 0 ? offset + limitCount - 1 : offset;
      const totalLines =
        typeof record.totalLines === "number" ? record.totalLines : endLine;
      return `File: ${record.path} (lines ${offset}-${endLine} of ${totalLines}${record.truncated ? ", truncated" : ""})\n${record.content}`;
    }
    if (toolName === "glob" && Array.isArray(record.files)) {
      const files = record.files as string[];
      if (files.length === 0) {
        return `No files matched glob pattern "${String(record.pattern ?? "")}" in ${String(record.cwd ?? "")}. To inspect a specific file like package.json, use the read tool instead.`;
      }
      const maxEntries = 60;
      const shown = files.slice(0, maxEntries);
      const overflow =
        files.length > maxEntries ? `\n... (+${files.length - maxEntries} more)` : "";
      return `Matched ${Number(record.count ?? files.length)} files for "${String(record.pattern ?? "")}"${record.truncated ? " (truncated)" : ""}:\n${shown.join("\n")}${overflow}`;
    }
  }
  return JSON.stringify(output ?? null);
}

function buildAiToolSet(
  registry: ToolRegistryLike | undefined,
  sessionId: SessionId,
  planMode: PlanMode = "act",
  modelId?: string,
  modelCapabilities?: Pick<ModelCapabilities, "contextWindow">,
): { tools: ToolSet | undefined; staticTailToolName?: string } {
  if (!registry) {
    return { tools: undefined };
  }
  const deferredPresent = hasDeferredTools(registry, sessionId);
  const smallLocal = modelId
    ? isSmallLocalModel(modelId, modelCapabilities)
    : false;
  const activeTools = registry
    .list({ includeDeferred: false, sessionId })
    .filter((t) =>
      shouldIncludeToolForModel(t, planMode, deferredPresent, smallLocal),
    );
  if (activeTools.length === 0) {
    return { tools: undefined };
  }
  const toolSet: ToolSet = {};
  let staticTailToolName: string | undefined;
  for (const t of activeTools) {
    toolSet[t.name] = tool({
      description: getToolDescriptionForModel(t, smallLocal),
      inputSchema: t.inputSchema as FlexibleSchema<unknown>,
    });
    staticTailToolName = t.name;
  }
  return { tools: toolSet, staticTailToolName };
}

function syncActivatedTools(
  current: ToolSet | undefined,
  registry: ToolRegistryLike | undefined,
  sessionId: SessionId,
  planMode: PlanMode = "act",
  modelId?: string,
  modelCapabilities?: Pick<ModelCapabilities, "contextWindow">,
): ToolSet | undefined {
  if (!registry) {
    return current;
  }
  const deferredPresent = hasDeferredTools(registry, sessionId);
  const smallLocal = modelId
    ? isSmallLocalModel(modelId, modelCapabilities)
    : false;
  const activeTools = registry
    .list({ includeDeferred: false, sessionId })
    .filter((t) =>
      shouldIncludeToolForModel(t, planMode, deferredPresent, smallLocal),
    );
  if (activeTools.length === 0) {
    return current;
  }
  const target: ToolSet = current ?? {};
  for (const t of activeTools) {
    if (!Object.prototype.hasOwnProperty.call(target, t.name)) {
      target[t.name] = tool({
        description: getToolDescriptionForModel(t, smallLocal),
        inputSchema: t.inputSchema as FlexibleSchema<unknown>,
      });
    }
  }
  return target;
}

function inferFallbackToolKind(toolName: string, registered?: ToolLike): ToolKind {
  if (registered?.toolKind) {
    return registered.toolKind;
  }
  switch (toolName) {
    case "read":
    case "read_tool_result":
    case "task_output":
    case "task_list":
      return "read";
    case "glob":
    case "grep":
    case "ToolSearch":
      return "search";
    case "write":
    case "hashline_edit":
      return "edit";
    case "bash":
    case "execute_code":
    case "task_input":
    case "task_stop":
      return "exec";
    case "web_search":
    case "web_fetch":
      return "web";
    case "spawn_subagent":
      return "agent";
    case "canvas_render":
      return "canvas";
    default:
      return toolName.startsWith("mcp_") || toolName.includes("__")
        ? "mcp"
        : "other";
  }
}

function extractInlineDiffFromOutput(
  toolCallId: ToolCallId,
  output: unknown,
): TurnItemDiff | undefined {
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return undefined;
  }
  const rec = output as Record<string, unknown>;
  if (
    typeof rec.path !== "string" ||
    typeof rec.unifiedDiff !== "string" ||
    rec.unifiedDiff.length === 0 ||
    !Array.isArray(rec.hunks)
  ) {
    return undefined;
  }
  const hunks = rec.hunks as DiffHunk[];
  let additions = 0;
  let deletions = 0;
  for (const line of rec.unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return {
    path: rec.path,
    toolCallId,
    ...(typeof rec.before === "string" ? { before: rec.before } : {}),
    ...(typeof rec.after === "string" ? { after: rec.after } : {}),
    unifiedDiff: rec.unifiedDiff,
    hunks,
    additions,
    deletions,
  };
}

function summarizeToolResultPreview(output: unknown): string | undefined {
  if (output === undefined) return undefined;
  const limit = 4000;
  if (typeof output === "string") return output.slice(0, limit);
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const rec = output as Record<string, unknown>;
    if (typeof rec.stdout === "string" || typeof rec.stderr === "string") {
      const parts: string[] = [];
      if (typeof rec.stdout === "string" && rec.stdout) parts.push(rec.stdout);
      if (typeof rec.stderr === "string" && rec.stderr) parts.push(rec.stderr);
      const exitCode = typeof rec.exitCode === "number" ? rec.exitCode : 0;
      if (exitCode !== 0) parts.push(`[exit ${exitCode}]`);
      const text = parts.join("\n").trim();
      return (text || `exitCode: ${exitCode}`).slice(0, limit);
    }
  }
  try {
    const serialized = JSON.stringify(output);
    return serialized ? serialized.slice(0, limit) : undefined;
  } catch {
    return String(output).slice(0, limit);
  }
}

function isToolOutputEvent(
  event: HarnessEvent | ToolOutputEvent,
): event is ToolOutputEvent {
  return (
    event.type === "output" &&
    typeof (event as ToolOutputEvent).chunk === "string"
  );
}

const INLINE_DECISION_RANK: Record<PermissionDecision, number> = {
  deny: 0,
  ask: 1,
  allow: 2,
};

function clampInlinePermission(
  decision: PermissionDecision,
  ceiling: PermissionDecision,
): PermissionDecision {
  return INLINE_DECISION_RANK[decision] <= INLINE_DECISION_RANK[ceiling]
    ? decision
    : ceiling;
}

function isInlinePermissionDecision(value: unknown): value is PermissionDecision {
  return value === "allow" || value === "ask" || value === "deny";
}

function stripInlineNullishEntries(
  value: unknown,
  stripStringSentinels = false,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) =>
      stripInlineNullishEntries(item, stripStringSentinels),
    );
  }
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (v === null || v === undefined) continue;
        if (
          stripStringSentinels &&
          typeof v === "string" &&
          (v.trim().toLowerCase() === "null" ||
            v.trim().toLowerCase() === "undefined")
        ) {
          continue;
        }
        cleaned[k] = stripInlineNullishEntries(v, stripStringSentinels);
      }
      return cleaned;
    }
  }
  return value;
}

function coerceInlineAtPath(
  root: unknown,
  path: readonly (string | number)[],
  expected: string,
): boolean {
  if (path.length === 0 || root === null || typeof root !== "object") {
    return false;
  }
  let cursor: unknown = root;
  for (let i = 0; i < path.length - 1; i += 1) {
    if (cursor === null || typeof cursor !== "object") return false;
    cursor = (cursor as Record<string | number, unknown>)[path[i]!];
  }
  if (cursor === null || typeof cursor !== "object") return false;
  const leafKey = path[path.length - 1]!;
  const raw = (cursor as Record<string | number, unknown>)[leafKey];
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (expected === "number" && /^-?\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      (cursor as Record<string | number, unknown>)[leafKey] = num;
      return true;
    }
  } else if (expected === "boolean") {
    if (trimmed === "true") {
      (cursor as Record<string | number, unknown>)[leafKey] = true;
      return true;
    }
    if (trimmed === "false") {
      (cursor as Record<string | number, unknown>)[leafKey] = false;
      return true;
    }
  } else if (
    (expected === "object" && trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (expected === "array" && trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (
        (expected === "object" &&
          parsed !== null &&
          typeof parsed === "object" &&
          !Array.isArray(parsed)) ||
        (expected === "array" && Array.isArray(parsed))
      ) {
        (cursor as Record<string | number, unknown>)[leafKey] = parsed;
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

type SchemaLike = {
  safeParse?: (
    val: unknown,
  ) =>
    | { success: true; data: unknown }
    | {
        success: false;
        error: {
          message?: string;
          issues?: Array<{
            code?: string;
            received?: string;
            expected?: string;
            path?: Array<string | number>;
            message?: string;
          }>;
        };
      };
};

function validateInlineToolInput(
  schema: unknown,
  rawArgs: Record<string, unknown>,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  const zodLike = schema as SchemaLike | undefined;
  if (!zodLike || typeof zodLike.safeParse !== "function") {
    return { ok: true, data: rawArgs };
  }
  const direct = zodLike.safeParse(rawArgs);
  if (direct.success) {
    return { ok: true, data: normalizeInputRecord(direct.data) };
  }
  const strippedNulls = stripInlineNullishEntries(rawArgs, false);
  const retriedNulls = zodLike.safeParse(strippedNulls);
  if (retriedNulls.success) {
    return { ok: true, data: normalizeInputRecord(retriedNulls.data) };
  }
  const candidate = structuredClone(stripInlineNullishEntries(rawArgs, true));
  let retried = zodLike.safeParse(candidate);
  if (retried.success) {
    return { ok: true, data: normalizeInputRecord(retried.data) };
  }
  let mutated = false;
  for (const issue of retried.error.issues ?? []) {
    if (
      issue.code === "invalid_type" &&
      issue.received === "string" &&
      issue.expected &&
      Array.isArray(issue.path) &&
      issue.path.length > 0
    ) {
      if (coerceInlineAtPath(candidate, issue.path, issue.expected)) {
        mutated = true;
      }
    }
  }
  if (mutated) {
    retried = zodLike.safeParse(candidate);
    if (retried.success) {
      return { ok: true, data: normalizeInputRecord(retried.data) };
    }
  }
  const issueSummary = (direct.error.issues ?? [])
    .map((i) =>
      i.path && i.path.length > 0
        ? `${i.path.join(".")}: ${i.message ?? "invalid"}`
        : (i.message ?? "invalid"),
    )
    .join("; ");
  return {
    ok: false,
    error: issueSummary || direct.error.message || "Invalid tool arguments",
  };
}

function applyInlineRedaction(
  value: unknown,
  redactOutput?: <T>(val: T) => T,
): unknown {
  let out = value;
  if (redactOutput && out !== undefined) {
    out = redactOutput(out);
  }
  if (typeof out === "string") {
    return redactSecrets(out);
  }
  return out;
}

function createInlineFallbackExecutor(options: {
  registry?: ToolRegistryLike;
  sessionId: SessionId;
  turnId: TurnId;
  workspaceDir: string;
  abortSignal?: AbortSignal;
  permissionCeiling: PermissionDecision;
  approvalMode?: ApprovalMode;
  agentDepth?: number;
  parentSessionId?: SessionId;
  parentItemId?: string;
  eventBus?: EventBus;
  requestInteractiveApproval?: ToolInteractiveApprovalHandler;
  runPermissionAskHook?: AgentEngineConfig["runPermissionAskHook"];
  runPreToolCallHook?: AgentEngineConfig["runPreToolCallHook"];
  runPostToolCallHook?: AgentEngineConfig["runPostToolCallHook"];
  redactOutput?: AgentEngineConfig["redactOutput"];
  allocOrdinal?: () => number;
  stepIndex?: number;
  onToolEmittedItem?: (item: TurnItem) => Promise<void> | void;
}): ToolExecutorLike {
  const queue: Array<{
    toolCallId: ToolCallId;
    itemId: string;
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
      queue.push({
        ...toolCall,
        itemId: toolCall.itemId ?? toolCall.toolCallId,
      });
    },
    abort(reason) {
      aborted = true;
      if (!internalAbortController.signal.aborted) {
        internalAbortController.abort(reason ?? new Error("Executor aborted"));
      }
    },
    async flushOrderedResults() {
      const results: ToolExecutionResultLike[] = [];
      const emitFailure = (
        call: { toolCallId: ToolCallId; itemId: string; toolName: string },
        startedAt: number,
        rawError: string,
        opts: { aborted?: boolean; denied?: boolean; fatal?: boolean; output?: unknown } = {},
      ) => {
        const durationMs = Date.now() - startedAt;
        const safeError = String(
          applyInlineRedaction(rawError, options.redactOutput),
        );
        const safeOutput =
          opts.output !== undefined
            ? applyInlineRedaction(opts.output, options.redactOutput)
            : undefined;
        options.eventBus?.emit({
          type: "tool.call_completed",
          sessionId: options.sessionId,
          turnId: options.turnId,
          toolCallId: call.toolCallId,
          itemId: call.itemId,
          ...(options.parentItemId ? { parentItemId: options.parentItemId } : {}),
          toolName: call.toolName,
          ok: false,
          durationMs,
          error: safeError,
          timestamp: Date.now(),
        });
        results.push({
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          ok: false,
          ...(safeOutput !== undefined ? { output: safeOutput } : {}),
          error: safeError,
          aborted: opts.aborted ?? false,
          ...(opts.denied ? { denied: true } : {}),
          ...(opts.fatal ? { fatal: true } : {}),
          durationMs,
        });
      };

      for (const call of queue) {
        const startedAt = Date.now();
        options.eventBus?.emit({
          type: "tool.call_started",
          sessionId: options.sessionId,
          turnId: options.turnId,
          toolCallId: call.toolCallId,
          itemId: call.itemId,
          ...(options.parentItemId ? { parentItemId: options.parentItemId } : {}),
          toolName: call.toolName,
          args: call.args,
          timestamp: startedAt,
        });

        if (aborted || effectiveSignal.aborted) {
          emitFailure(call, startedAt, "Tool execution aborted", { aborted: true });
          continue;
        }

        const registered = options.registry?.get(call.toolName);
        if (!registered) {
          emitFailure(call, startedAt, `Unknown tool "${call.toolName}"`);
          continue;
        }

        const parsedInput = validateInlineToolInput(
          registered.inputSchema,
          call.args,
        );
        if (!parsedInput.ok) {
          emitFailure(
            call,
            startedAt,
            `Invalid arguments for tool "${call.toolName}": ${parsedInput.error}`,
          );
          continue;
        }
        let effectiveArgs = parsedInput.data;

        // Check hard deny strictly BEFORE prompting for interactive approval.
        if (
          options.permissionCeiling === "deny" ||
          registered.permission === "deny"
        ) {
          const err =
            options.permissionCeiling === "deny"
              ? `Permission denied for tool "${call.toolName}": session permission ceiling is "deny"`
              : `Permission denied for tool "${call.toolName}": tool permission is "deny"`;
          emitFailure(call, startedAt, err, { denied: true });
          continue;
        }

        const basePermission: PermissionDecision =
          registered.permission ?? "ask";
        let decision = clampInlinePermission(
          basePermission,
          options.permissionCeiling,
        );
        if (
          options.approvalMode === "full_auto" &&
          options.permissionCeiling === "allow"
        ) {
          decision = "allow";
        }
        let denialReason: string | undefined;

        if (options.runPermissionAskHook) {
          try {
            const hookRes = await options.runPermissionAskHook({
              sessionId: options.sessionId,
              toolName: call.toolName,
              args: effectiveArgs,
              currentDecision: decision,
            });
            if (hookRes?.reason !== undefined) {
              denialReason = hookRes.reason;
            }
            if (hookRes?.decision !== undefined) {
              if (!isInlinePermissionDecision(hookRes.decision)) {
                emitFailure(
                  call,
                  startedAt,
                  `Permission denied for tool "${call.toolName}": invalid permission.ask hook decision`,
                  { denied: true },
                );
                continue;
              }
              decision = clampInlinePermission(
                hookRes.decision,
                options.permissionCeiling,
              );
            }
          } catch (err) {
            emitFailure(
              call,
              startedAt,
              `Permission denied for tool "${call.toolName}": permission.ask hook failed (${formatErrorMessage(err)})`,
              { denied: true },
            );
            continue;
          }
        }

        if (decision === "deny") {
          emitFailure(
            call,
            startedAt,
            denialReason ?? `Permission denied for tool "${call.toolName}"`,
            { denied: true },
          );
          continue;
        }

        if (decision === "ask") {
          if (!options.requestInteractiveApproval) {
            emitFailure(
              call,
              startedAt,
              `Permission denied for tool "${call.toolName}": approval required ("ask") without interactive approval handler (fail-closed)`,
              { denied: true },
            );
            continue;
          }
          const requestId = crypto.randomUUID();
          options.eventBus?.emit({
            type: "permission.requested",
            sessionId: options.sessionId,
            turnId: options.turnId,
            requestId,
            toolCallId: call.toolCallId,
            itemId: call.itemId,
            ...(options.parentItemId ? { parentItemId: options.parentItemId } : {}),
            toolName: call.toolName,
            args: effectiveArgs,
            ...(denialReason ? { reason: denialReason } : {}),
            timestamp: Date.now(),
          });
          let approval: { decision: PermissionDecision; reason?: string };
          try {
            approval = await options.requestInteractiveApproval({
              requestId,
              sessionId: options.sessionId,
              turnId: options.turnId,
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              args: effectiveArgs,
              ...(denialReason ? { reason: denialReason } : {}),
              abortSignal: effectiveSignal,
            });
          } catch (err) {
            options.eventBus?.emit({
              type: "permission.resolved",
              sessionId: options.sessionId,
              turnId: options.turnId,
              requestId,
              toolCallId: call.toolCallId,
              itemId: call.itemId,
              decision: "deny",
              timestamp: Date.now(),
            });
            emitFailure(
              call,
              startedAt,
              `Interactive approval failed for tool "${call.toolName}": ${formatErrorMessage(err)}`,
              { denied: true },
            );
            continue;
          }
          options.eventBus?.emit({
            type: "permission.resolved",
            sessionId: options.sessionId,
            turnId: options.turnId,
            requestId,
            toolCallId: call.toolCallId,
            itemId: call.itemId,
            decision: approval.decision === "allow" ? "allow" : "deny",
            timestamp: Date.now(),
          });
          if (approval.decision !== "allow") {
            emitFailure(
              call,
              startedAt,
              approval.reason ??
                denialReason ??
                `Permission denied for tool "${call.toolName}"`,
              { denied: true },
            );
            continue;
          }
        }

        if (options.runPreToolCallHook) {
          try {
            const preRes = await options.runPreToolCallHook({
              sessionId: options.sessionId,
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              args: effectiveArgs,
            });
            if (preRes?.block) {
              emitFailure(
                call,
                startedAt,
                preRes.reason ??
                  `Tool "${call.toolName}" blocked by pre_tool_call hook`,
                { denied: true },
              );
              continue;
            }
            if (preRes?.args) {
              effectiveArgs = preRes.args;
            }
          } catch (err) {
            emitFailure(
              call,
              startedAt,
              `pre_tool_call hook failed for tool "${call.toolName}": ${formatErrorMessage(err)}`,
              { denied: true },
            );
            continue;
          }
        }

        try {
          let allocatedInTool = false;
          const toolAllocOrdinal = options.allocOrdinal
            ? () => {
                allocatedInTool = true;
                return options.allocOrdinal!();
              }
            : undefined;
          const context: ToolContext & {
            allocOrdinal?: () => number;
            stepIndex?: number;
          } = {
            sessionId: options.sessionId,
            turnId: options.turnId,
            toolCallId: call.toolCallId,
            workspaceDir: options.workspaceDir,
            abortSignal: effectiveSignal,
            permissionCeiling: options.permissionCeiling,
            agentDepth: options.agentDepth,
            parentSessionId: options.parentSessionId,
            parentItemId: call.itemId,
            ...(toolAllocOrdinal ? { allocOrdinal: toolAllocOrdinal } : {}),
            ...(options.stepIndex !== undefined
              ? { stepIndex: options.stepIndex }
              : {}),
            emit:
              options.eventBus || options.onToolEmittedItem
                ? (event) => {
                    if (isToolOutputEvent(event)) {
                      if (event.chunk.length > 0) {
                        options.eventBus?.emit({
                          type: "item.delta",
                          sessionId: options.sessionId,
                          turnId: options.turnId,
                          itemId: call.itemId,
                          ...(options.parentItemId
                            ? { parentItemId: options.parentItemId }
                            : {}),
                          field: "output",
                          delta: event.chunk,
                          ...(event.stream ? { stream: event.stream } : {}),
                          timestamp: Date.now(),
                        });
                      }
                      return;
                    }
                    if (
                      event.type === "item.started" ||
                      event.type === "item.completed"
                    ) {
                      const nextOrdinal = allocatedInTool
                        ? event.item.ordinal
                        : options.allocOrdinal
                          ? options.allocOrdinal()
                          : event.item.ordinal;
                      allocatedInTool = false;
                      const enrichedItem: TurnItem = {
                        ...event.item,
                        ordinal: nextOrdinal,
                        ...(options.stepIndex !== undefined
                          ? { stepIndex: options.stepIndex }
                          : {}),
                      };
                      if (
                        event.type === "item.completed" &&
                        options.onToolEmittedItem
                      ) {
                        void Promise.resolve(
                          options.onToolEmittedItem(enrichedItem),
                        ).catch(() => undefined);
                      }
                      options.eventBus?.emit({
                        ...event,
                        item: enrichedItem,
                      } as HarnessEvent);
                      return;
                    }
                    options.eventBus?.emit(event);
                  }
                : undefined,
          };
          let output = await registered.execute(effectiveArgs, context);
          let ok = true;
          let errorText: string | undefined;
          let fatal = false;

          if (
            output !== null &&
            typeof output === "object" &&
            !Array.isArray(output) &&
            (output as Record<string, unknown>).ok === false
          ) {
            const rec = output as Record<string, unknown>;
            ok = false;
            fatal = rec.fatal === true;
            errorText =
              typeof rec.error === "string"
                ? rec.error
                : typeof rec.exitCode === "number"
                  ? `Command exited with code ${rec.exitCode}`
                  : `Tool "${call.toolName}" returned ok: false`;
          }

          if (options.runPostToolCallHook) {
            try {
              const postRes = await options.runPostToolCallHook({
                sessionId: options.sessionId,
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                args: effectiveArgs,
                output,
                error: errorText,
              });
              if (postRes) {
                if (postRes.output !== undefined) {
                  output = postRes.output;
                }
                if (postRes.error !== undefined) {
                  errorText = postRes.error;
                  ok = false;
                }
              }
            } catch (err) {
              ok = false;
              output = undefined;
              errorText = `post_tool_call hook failed for tool "${call.toolName}": ${formatErrorMessage(err)}`;
            }
          }

          if (!ok) {
            emitFailure(
              call,
              startedAt,
              errorText ?? `Tool "${call.toolName}" failed`,
              { fatal, output },
            );
            continue;
          }

          const safeOutput = applyInlineRedaction(output, options.redactOutput);
          const durationMs = Date.now() - startedAt;
          options.eventBus?.emit({
            type: "tool.call_completed",
            sessionId: options.sessionId,
            turnId: options.turnId,
            toolCallId: call.toolCallId,
            itemId: call.itemId,
            ...(options.parentItemId ? { parentItemId: options.parentItemId } : {}),
            toolName: call.toolName,
            ok: true,
            durationMs,
            timestamp: Date.now(),
          });
          results.push({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ok: true,
            output: safeOutput,
            aborted: false,
            durationMs,
          });
        } catch (err) {
          emitFailure(call, startedAt, formatErrorMessage(err));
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
const DEFAULT_MAX_CACHED_SESSIONS = 1000;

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
  private readonly sessionRuntimeRegistry: SessionRuntimeRegistry;
  private readonly sessionModels = new Map<SessionId, LanguageModel>();
  private readonly notificationQueue?: NotificationQueue;
  private readonly eventBus?: EventBus;
  private readonly laneScheduler?: LaneScheduler;
  private readonly store?: SessionStoreLike;
  private readonly tree?: TranscriptTreeLike;
  private readonly getTree?: (
    sessionId: SessionId,
  ) => MaybePromise<TranscriptTreeLike>;
  private readonly toolRegistry?: ToolRegistryLike;
  private readonly createToolExecutor?: ToolExecutorFactory;
  private readonly resultOffloader?: ResultOffloaderLike;
  private readonly memoryManager: MemoryManager;
  private readonly workspaceSnapshots = new Map<SessionId, string>();
  private readonly compaction: CompactionPipeline;
  private readonly workspaceDir: string;
  private readonly baseSystemPrompt?: string;
  private readonly maxSteps: number;
  private readonly contextBudget?: CompactionBudget;
  private readonly maxRetries?: number;
  private readonly defaultTemperature?: number;
  private readonly defaultSkillsIndexBlock?: string;
  private readonly defaultSpaceContextBlock?: string;
  private readonly maxCachedSessions: number;
  private readonly runPermissionAskHook?: AgentEngineConfig["runPermissionAskHook"];
  private readonly runPreToolCallHook?: AgentEngineConfig["runPreToolCallHook"];
  private readonly runPostToolCallHook?: AgentEngineConfig["runPostToolCallHook"];
  private readonly redactOutput?: AgentEngineConfig["redactOutput"];
  private readonly onPromptCacheBreak?: AgentEngineConfig["onPromptCacheBreak"];
  private readonly promptPrefixHashBySession = new Map<SessionId, string>();

  constructor(config: AgentEngineConfig) {
    this.modelRegistry = config.modelRegistry;
    this.costTracker = config.costTracker;
    this.sessionSpendCapUsd = config.sessionSpendCapUsd;
    this.effortLevel = config.effortLevel ?? "medium";
    this.hasExplicitEffort = config.effortLevel !== undefined;
    this.planMode = config.planMode ?? "act";
    this.approvalMode = config.approvalMode ?? "manual";
    this.defaultPermissionCeiling = config.permissionCeiling ?? "allow";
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
    this.defaultTemperature = config.temperature;
    this.defaultSkillsIndexBlock = config.skillsIndexBlock;
    this.defaultSpaceContextBlock = config.spaceContextBlock;
    this.maxCachedSessions = Math.max(
      1,
      Math.floor(config.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS),
    );
    this.runPermissionAskHook = config.runPermissionAskHook;
    this.runPreToolCallHook = config.runPreToolCallHook;
    this.runPostToolCallHook = config.runPostToolCallHook;
    this.redactOutput = config.redactOutput;
    this.onPromptCacheBreak = config.onPromptCacheBreak;
    this.notificationQueue = config.notificationQueue;
    this.sessionRuntimeRegistry =
      config.sessionRuntimeRegistry ??
      new SessionRuntimeRegistry({
        workspaceDir: this.workspaceDir,
        modelId: this.currentModelId,
        effortLevel: this.effortLevel,
        hasExplicitEffort: this.hasExplicitEffort,
        planMode: this.planMode,
        approvalMode: this.approvalMode,
        contextBudgetTokens: config.contextBudget?.maxTokens,
      });
  }

  private setBoundedSessionMap<V>(
    map: Map<SessionId, V>,
    sessionId: SessionId,
    value: V,
  ): void {
    if (map.has(sessionId)) {
      map.delete(sessionId);
    }
    map.set(sessionId, value);
    while (map.size > this.maxCachedSessions) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /** Clears per-session cached models, snapshots, and runtime state. */
  clearSession(sessionId: SessionId): void {
    this.sessionModels.delete(sessionId);
    this.workspaceSnapshots.delete(sessionId);
    this.promptPrefixHashBySession.delete(sessionId);
    this.memoryManager.clearSession(sessionId);
    this.sessionRuntimeRegistry.delete(sessionId);
    this.notificationQueue?.clearSession(sessionId);
  }

  /** Returns the underlying per-session runtime state registry. */
  getSessionRuntimeRegistry(): SessionRuntimeRegistry {
    return this.sessionRuntimeRegistry;
  }

  /** Switches the active model (scoped to `sessionId` when provided, or fallback default) and emits `model.changed`. */
  setModel(modelOrId: LanguageModel | string, sessionId?: SessionId): void {
    const previousModelId = sessionId
      ? (this.sessionRuntimeRegistry.get(sessionId)?.modelId ??
        this.currentModelId)
      : this.currentModelId;
    const effectiveEffort = sessionId
      ? (this.sessionRuntimeRegistry.get(sessionId)?.effortLevel ??
        this.effortLevel)
      : this.effortLevel;

    let resolvedModel: LanguageModel;
    let resolvedModelId: string;
    if (typeof modelOrId === "string") {
      const registry = this.modelRegistry ?? new ModelRegistry();
      const resolved = registry.resolve(modelOrId, {
        effort: effectiveEffort,
      });
      resolvedModel = resolved.model;
      resolvedModelId = resolved.modelId;
    } else {
      resolvedModel = modelOrId;
      resolvedModelId = extractModelId(modelOrId);
    }

    const resolvedCaps =
      this.modelRegistry?.getRegisteredCapabilities(resolvedModelId) ??
      this.modelRegistry?.getCapabilities(resolvedModelId);
    const updatedBudgetTokens = resolvedCaps?.contextWindow;

    if (sessionId) {
      this.setBoundedSessionMap(this.sessionModels, sessionId, resolvedModel);
      this.sessionRuntimeRegistry.patch(sessionId, {
        modelId: resolvedModelId,
        ...(updatedBudgetTokens !== undefined
          ? { contextBudgetTokens: updatedBudgetTokens }
          : {}),
      });
    } else {
      this.currentModel = resolvedModel;
      this.currentModelId = resolvedModelId;
    }

    this.eventBus?.emit({
      type: "model.changed",
      sessionId: sessionId ?? "default",
      modelId: resolvedModelId,
      previousModelId,
      effort: this.getEffortLevel(sessionId),
      timestamp: Date.now(),
    });
  }

  /** Returns the active model identifier for `sessionId` (or engine default). */
  getModelId(sessionId?: SessionId): string {
    if (sessionId) {
      return (
        this.sessionRuntimeRegistry.get(sessionId)?.modelId ??
        this.currentModelId
      );
    }
    return this.currentModelId;
  }

  /** Sets the desired reasoning effort level (scoped to `sessionId` when provided). */
  setEffortLevel(effort: EffortLevel, sessionId?: SessionId): void {
    if (sessionId) {
      this.sessionRuntimeRegistry.patch(sessionId, {
        effortLevel: effort,
        hasExplicitEffort: true,
      });
      return;
    }
    this.effortLevel = effort;
    this.hasExplicitEffort = true;
  }

  /** Returns the effective effort level, clamped to the active model's capabilities when a registry is configured. */
  getEffortLevel(sessionId?: SessionId): EffortLevel {
    const modelId = this.getModelId(sessionId);
    const effort = sessionId
      ? (this.sessionRuntimeRegistry.get(sessionId)?.effortLevel ??
        this.effortLevel)
      : this.effortLevel;
    if (this.modelRegistry) {
      return this.modelRegistry.clampEffort(modelId, effort);
    }
    return effort;
  }

  /** Updates the session approval mode (scoped to `sessionId` when provided) and emits `mode.changed`. */
  setApprovalMode(mode: ApprovalMode, sessionId?: SessionId): void {
    const previousMode = sessionId
      ? (this.sessionRuntimeRegistry.get(sessionId)?.approvalMode ??
        this.approvalMode)
      : this.approvalMode;
    if (sessionId) {
      this.sessionRuntimeRegistry.patch(sessionId, { approvalMode: mode });
    } else {
      this.approvalMode = mode;
    }
    this.eventBus?.emit({
      type: "mode.changed",
      sessionId: sessionId ?? "default",
      mode,
      previousMode,
      timestamp: Date.now(),
    });
  }

  /** Returns the current approval mode for `sessionId` (or engine default). */
  getApprovalMode(sessionId?: SessionId): ApprovalMode {
    if (sessionId) {
      return (
        this.sessionRuntimeRegistry.get(sessionId)?.approvalMode ??
        this.approvalMode
      );
    }
    return this.approvalMode;
  }

  /** Sets Plan vs Act posture (scoped to `sessionId` when provided) and emits `plan_mode.changed`. */
  setPlanMode(mode: PlanMode, sessionId?: SessionId): void {
    if (sessionId) {
      this.sessionRuntimeRegistry.patch(sessionId, { planMode: mode });
    } else {
      this.planMode = mode;
    }
    this.eventBus?.emit({
      type: "plan_mode.changed",
      sessionId: sessionId ?? "default",
      mode,
      timestamp: Date.now(),
    });
  }

  /** Configures dedicated Plan-mode and/or Act-mode models for two-model routing (E13-S05). */
  setPlanActModels(
    models: { planModelId?: string; actModelId?: string },
    sessionId: SessionId,
  ): void {
    this.sessionRuntimeRegistry.patch(sessionId, {
      ...(models.planModelId !== undefined
        ? { planModelId: models.planModelId }
        : {}),
      ...(models.actModelId !== undefined
        ? { actModelId: models.actModelId }
        : {}),
    });
  }

  /** Returns the active Plan vs Act posture for `sessionId` (or engine default). */
  getPlanMode(sessionId?: SessionId): PlanMode {
    if (sessionId) {
      return (
        this.sessionRuntimeRegistry.get(sessionId)?.planMode ?? this.planMode
      );
    }
    return this.planMode;
  }

  /** Runs context compaction immediately for `sessionId` using an explicit or session-scoped budget via `LaneScheduler`. */
  async compactNow(
    sessionId: SessionId,
    forceBudget?: CompactionBudget,
  ): Promise<CompactionResult> {
    if (this.laneScheduler) {
      return this.laneScheduler.enqueue(
        sessionId,
        () => this.executeCompactNow(sessionId, forceBudget),
        "followUp",
      );
    }
    return this.executeCompactNow(sessionId, forceBudget);
  }

  private async executeCompactNow(
    sessionId: SessionId,
    forceBudget?: CompactionBudget,
  ): Promise<CompactionResult> {
    const tree = await this.resolveTree(sessionId);
    const existingSession = this.store
      ? await this.store.getSession(sessionId)
      : null;
    let headEntryId = existingSession?.headEntryId ?? null;
    const messages = await this.loadPriorMessages(tree, headEntryId);
    const sessionState = this.sessionRuntimeRegistry.get(sessionId);
    const sessionModelId = sessionState?.modelId ?? this.currentModelId;
    const sessionBudgetTokens =
      sessionState?.contextBudgetTokens ?? this.contextBudget?.maxTokens ?? 4096;
    const budget: CompactionBudget = forceBudget ?? {
      maxTokens: Math.max(512, Math.floor(sessionBudgetTokens * 0.25)),
      targetTokens: Math.max(256, Math.floor(sessionBudgetTokens * 0.15)),
      keepRecentMessages: 2,
      summarize: this.contextBudget?.summarize,
      preservePromptCachePrefix: isAnthropicModelId(sessionModelId),
    };
    const result = await this.compaction.compactIfNeeded(messages, budget);
    if (result.compacted) {
      headEntryId = await this.persistCompactionCheckpoint(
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

  private async resolveTree(
    sessionId: SessionId,
  ): Promise<TranscriptTreeLike | undefined> {
    if (this.getTree) {
      return await this.getTree(sessionId);
    }
    return this.tree;
  }

  private getOrLoadWorkspaceSnapshot(
    sessionId: SessionId,
    workspaceDir: string,
  ): string {
    const existing = this.workspaceSnapshots.get(sessionId);
    if (existing !== undefined) {
      this.setBoundedSessionMap(this.workspaceSnapshots, sessionId, existing);
      return existing;
    }
    const snapshot = buildWorkspaceSnapshot(workspaceDir);
    this.setBoundedSessionMap(this.workspaceSnapshots, sessionId, snapshot);
    return snapshot;
  }

  private buildFrozenSystemPrompt(
    snapshot: FrozenMemorySnapshot,
    workspaceSnapshot: string,
    overrides?: {
      systemPrompt?: string;
      skillsIndexBlock?: string;
      spaceContextBlock?: string;
    },
  ): string | undefined {
    const parts: string[] = [];
    const base = overrides?.systemPrompt ?? this.baseSystemPrompt;
    if (base && base.trim().length > 0) {
      parts.push(base.trimEnd());
    }
    if (workspaceSnapshot.length > 0) {
      parts.push(workspaceSnapshot);
    }
    if (snapshot.systemPromptPrefix.length > 0) {
      parts.push(snapshot.systemPromptPrefix);
    }
    const skillsBlock =
      overrides?.skillsIndexBlock ?? this.defaultSkillsIndexBlock;
    if (skillsBlock && skillsBlock.trim().length > 0) {
      parts.push(skillsBlock.trim());
    }
    const spaceBlock =
      overrides?.spaceContextBlock ?? this.defaultSpaceContextBlock;
    if (spaceBlock && spaceBlock.trim().length > 0) {
      parts.push(spaceBlock.trim());
    }
    return parts.length > 0 ? parts.join("\n\n") : undefined;
  }

  private async persistMessage(
    sessionId: SessionId,
    tree: TranscriptTreeLike | undefined,
    headEntryId: string | null,
    message: ModelMessage,
  ): Promise<string | null> {
    if (!tree) {
      return headEntryId;
    }
    const entry = await tree.appendEntry(headEntryId, {
      type: "message",
      role: message.role,
      message,
    });
    await this.store?.updateSession(sessionId, { headEntryId: entry.id });
    await this.store?.indexMessage({
      sessionId,
      entryId: entry.id,
      role: message.role,
      content: extractIndexableText(message),
      createdAt: entry.timestamp,
    });
    return entry.id;
  }

  private async persistCompactionCheckpoint(
    sessionId: SessionId,
    tree: TranscriptTreeLike | undefined,
    headEntryId: string | null,
    result: CompactionResult,
  ): Promise<string | null> {
    if (!tree) {
      return headEntryId;
    }
    const entry = await tree.appendEntry(headEntryId, {
      type: "compaction",
      tier: result.tier,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
      handoffSummary: result.handoffSummary,
      messages: result.messages,
    });
    await this.store?.updateSession(sessionId, { headEntryId: entry.id });
    if (result.handoffSummary) {
      await this.store?.indexMessage({
        sessionId,
        entryId: entry.id,
        role: "system",
        content: result.handoffSummary,
        createdAt: entry.timestamp,
      });
    }
    return entry.id;
  }

  private async loadPriorMessages(
    tree: TranscriptTreeLike | undefined,
    headEntryId: string | null,
  ): Promise<ModelMessage[]> {
    if (!tree || !headEntryId) {
      return [];
    }
    const branch = await tree.getBranch(headEntryId);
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

  private async persistTurnItem(
    sessionId: SessionId,
    tree: TranscriptTreeLike | undefined,
    headEntryId: string | null,
    item: TurnItem,
  ): Promise<string | null> {
    if (!tree) {
      return headEntryId;
    }
    const entry = await tree.appendEntry(headEntryId, {
      type: "turn_item",
      turnId: item.turnId,
      item,
    });
    await this.store?.updateSession(sessionId, { headEntryId: entry.id });
    return entry.id;
  }

  private async persistTurnMarker(
    sessionId: SessionId,
    tree: TranscriptTreeLike | undefined,
    headEntryId: string | null,
    marker: {
      turnId: TurnId;
      status: "in_progress" | "completed" | "interrupted" | "failed";
      reason?: string;
      error?: string;
    },
  ): Promise<string | null> {
    if (!tree) {
      return headEntryId;
    }
    const entry = await tree.appendEntry(headEntryId, {
      type: "turn_marker",
      ...marker,
    });
    await this.store?.updateSession(sessionId, { headEntryId: entry.id });
    return entry.id;
  }

  private resolvePrimaryModelForSession(
    sessionId: SessionId,
    sessionState: SessionRuntimeState | undefined,
    explicitModelId: string | undefined,
    effectivePlanMode: PlanMode,
    registry: ModelRegistry | undefined,
    effortLevel: EffortLevel | undefined,
  ): { model: LanguageModel; modelId: string } {
    if (explicitModelId) {
      const resolver = registry ?? new ModelRegistry();
      const resolved = resolver.resolve(explicitModelId, {
        effort: effortLevel,
        mode: effectivePlanMode === "plan" ? "plan" : "execute",
      });
      return { model: resolved.model, modelId: resolved.modelId };
    }
    // Two-model Plan/Act routing (E13-S05)
    const modeSpecificModelId =
      effectivePlanMode === "plan"
        ? sessionState?.planModelId
        : sessionState?.actModelId;
    if (modeSpecificModelId && registry) {
      const resolved = registry.resolve(modeSpecificModelId, {
        effort: effortLevel,
        mode: effectivePlanMode === "plan" ? "plan" : "execute",
      });
      return { model: resolved.model, modelId: resolved.modelId };
    }
    const directSessionModel = this.sessionModels.get(sessionId);
    if (directSessionModel) {
      return {
        model: directSessionModel,
        modelId: sessionState?.modelId ?? extractModelId(directSessionModel),
      };
    }
    if (
      sessionState?.modelId &&
      sessionState.modelId !== this.currentModelId &&
      registry
    ) {
      const resolved = registry.resolve(sessionState.modelId, {
        effort: effortLevel,
        mode: effectivePlanMode === "plan" ? "plan" : "execute",
      });
      return { model: resolved.model, modelId: resolved.modelId };
    }
    return { model: this.currentModel, modelId: this.currentModelId };
  }

  private resolveCompactionBudgetForSession(
    sessionState: SessionRuntimeState | undefined,
    primaryModelId: string,
    registry: ModelRegistry | undefined,
    explicitBudget?: CompactionBudget,
  ): CompactionBudget | undefined {
    const preservePromptCachePrefix = isAnthropicModelId(primaryModelId);
    if (explicitBudget) {
      return {
        ...explicitBudget,
        preservePromptCachePrefix:
          explicitBudget.preservePromptCachePrefix ?? preservePromptCachePrefix,
      };
    }

    const sessionMaxTokens = sessionState?.contextBudgetTokens;
    if (!this.contextBudget && sessionMaxTokens === undefined) {
      return undefined;
    }

    const maxTokens = sessionMaxTokens ?? this.contextBudget!.maxTokens;
    const rawMaxOutput =
      this.contextBudget?.maxOutputTokens ??
      registry?.getRegisteredCapabilities(primaryModelId)?.maxOutputTokens;
    const maxOutputTokens =
      rawMaxOutput !== undefined
        ? rawMaxOutput >= maxTokens * 0.5
          ? Math.max(128, Math.floor(maxTokens * 0.25))
          : rawMaxOutput
        : undefined;
    const targetTokens =
      this.contextBudget?.targetTokens !== undefined
        ? Math.min(this.contextBudget.targetTokens, maxTokens)
        : undefined;

    return {
      ...(this.contextBudget ?? {}),
      maxTokens,
      ...(targetTokens !== undefined ? { targetTokens } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      preservePromptCachePrefix,
    };
  }

  private async executeTurn(
    sessionId: SessionId,
    input: string,
    options: RunTurnOptions,
  ): Promise<RunTurnResult> {
    const turnId = options.turnId ?? crypto.randomUUID();
    const turnStartedAt = Date.now();
    const channel = options.channel ?? "cli";
    const parentItemId = options.parentItemId;
    const sessionState = this.sessionRuntimeRegistry.get(sessionId);
    const workspaceDir =
      options.workspaceDir ?? sessionState?.workspaceDir ?? this.workspaceDir;
    const permissionCeiling =
      options.permissionCeiling ?? this.defaultPermissionCeiling;
    const approvalMode =
      options.approvalMode ?? sessionState?.approvalMode ?? this.approvalMode;
    const effectivePlanMode =
      options.planMode ?? sessionState?.planMode ?? this.planMode;
    const requestedEffort =
      options.effortLevel ??
      (sessionState?.hasExplicitEffort ? sessionState.effortLevel : undefined) ??
      (this.hasExplicitEffort ? this.effortLevel : undefined);
    const activeModelRegistry = options.modelRegistry ?? this.modelRegistry;
    const activeCostTracker = options.costTracker ?? this.costTracker;
    const activeSpendCapUsd =
      options.sessionSpendCapUsd ?? this.sessionSpendCapUsd;
    const maxSteps = options.maxSteps ?? this.maxSteps;
    const tree = await this.resolveTree(sessionId);

    const primaryCandidate = this.resolvePrimaryModelForSession(
      sessionId,
      sessionState,
      options.modelId,
      effectivePlanMode,
      activeModelRegistry,
      requestedEffort,
    );
    const budget = this.resolveCompactionBudgetForSession(
      sessionState,
      primaryCandidate.modelId,
      activeModelRegistry,
      options.contextBudget,
    );

    // Re-enable wake notifications on fresh user turn
    this.notificationQueue?.resetWakeSuppression(sessionId);

    // 1. Freeze MEMORY.md / USER.md / AGENTS.md and workspace orientation once at session start.
    // Keep `systemPrompt` byte-stable across Plan/Act mode switches by placing dynamic
    // Plan-mode guidance into a tail `<system-reminder>` user block instead (E11-S01).
    const snapshot = await this.memoryManager.getOrLoadSessionSnapshot(
      sessionId,
      workspaceDir,
    );
    const workspaceSnapshot = this.getOrLoadWorkspaceSnapshot(
      sessionId,
      workspaceDir,
    );
    const systemPrompt = this.buildFrozenSystemPrompt(
      snapshot,
      workspaceSnapshot,
      {
        systemPrompt: options.systemPrompt,
        skillsIndexBlock: options.skillsIndexBlock,
        spaceContextBlock: options.spaceContextBlock,
      },
    );
    const effectiveToolRegistry = createScopedToolRegistryView(
      options.toolRegistry ?? this.toolRegistry,
      options.allowedTools,
      options.disallowedTools,
    );
    const planModeReminder =
      effectivePlanMode === "plan"
        ? "<system-reminder>\n[PLAN MODE ACTIVE] You are in read-only planning mode. Only inspect files, search code, and maintain a structured step list via `update_plan`. Do not modify files or run mutating shell commands until the user switches back to Act mode.\n</system-reminder>"
        : null;

    // 2. Ensure session record exists in store
    let headEntryId: string | null = null;
    if (this.store) {
      const existing = await this.store.getSession(sessionId);
      if (existing) {
        headEntryId = existing.headEntryId;
      } else {
        const created = await this.store.createSession({
          id: sessionId,
          channel,
          workspaceDir,
        });
        headEntryId = created.headEntryId;
      }
    }

    let persistChain: Promise<void> = Promise.resolve();
    const enqueuePersist = (
      fn: (currentHead: string | null) => Promise<string | null>,
    ): Promise<void> => {
      const next = persistChain.then(async () => {
        headEntryId = await fn(headEntryId);
      });
      persistChain = next.catch(() => undefined);
      return next;
    };

    this.eventBus?.emit({
      type: "turn.started",
      sessionId,
      turnId,
      ...(parentItemId ? { parentItemId } : {}),
      channel,
      timestamp: turnStartedAt,
    });

    const messages: ModelMessage[] = options.messages
      ? [...options.messages]
      : await this.loadPriorMessages(tree, headEntryId);

    // Track Turn Items v2 lifecycle, ordinals, open items, and cumulative diffs
    let nextOrdinal = 0;
    const openItems = new Map<string, TurnItem>();
    const turnDiffs: TurnItemDiff[] = [];

    const allocOrdinal = (): number => nextOrdinal++;

    const emitItemStarted = (item: TurnItem): void => {
      openItems.set(item.id, item);
      this.eventBus?.emit({
        type: "item.started",
        sessionId,
        turnId,
        itemId: item.id,
        ...(item.parentItemId ? { parentItemId: item.parentItemId } : {}),
        item,
        timestamp: item.startedAt,
      });
    };

    const emitItemDelta = (
      itemId: string,
      field: "text" | "summary" | "raw" | "output" | "argsJson",
      delta: string,
      extra?: { partIndex?: number; stream?: "stdout" | "stderr" },
    ): void => {
      if (delta.length === 0) return;
      this.eventBus?.emit({
        type: "item.delta",
        sessionId,
        turnId,
        itemId,
        ...(parentItemId ? { parentItemId } : {}),
        field,
        delta,
        ...(extra?.partIndex !== undefined
          ? { partIndex: extra.partIndex }
          : {}),
        ...(extra?.stream ? { stream: extra.stream } : {}),
        timestamp: Date.now(),
      });
    };

    const emitItemUpdated = (
      itemId: string,
      patch: Partial<TurnItem>,
    ): void => {
      const existing = openItems.get(itemId);
      if (existing) {
        openItems.set(itemId, { ...existing, ...patch } as TurnItem);
      }
      this.eventBus?.emit({
        type: "item.updated",
        sessionId,
        turnId,
        itemId,
        ...(parentItemId ? { parentItemId } : {}),
        patch,
        timestamp: Date.now(),
      });
    };

    const emitItemCompleted = (item: TurnItem): void => {
      openItems.delete(item.id);
      this.eventBus?.emit({
        type: "item.completed",
        sessionId,
        turnId,
        itemId: item.id,
        ...(item.parentItemId ? { parentItemId: item.parentItemId } : {}),
        item,
        timestamp: item.endedAt ?? Date.now(),
      });
      void enqueuePersist((head) =>
        this.persistTurnItem(sessionId, tree, head, item),
      ).catch(() => undefined);
    };

    const closeAllOpenItems = (
      terminalStatus: "cancelled" | "failed",
      errorMessage?: string,
    ): void => {
      const closedAt = Date.now();
      for (const item of Array.from(openItems.values())) {
        const settled: TurnItem =
          item.kind === "tool_call"
            ? {
                ...item,
                status: terminalStatus,
                endedAt: closedAt,
                durationMs: closedAt - item.startedAt,
                ...(errorMessage && !item.error ? { error: errorMessage } : {}),
              }
            : item.kind === "reasoning"
              ? {
                  ...item,
                  status: terminalStatus,
                  endedAt: closedAt,
                  durationMs: closedAt - item.startedAt,
                }
              : {
                  ...item,
                  status: terminalStatus,
                  endedAt: closedAt,
                };
        emitItemCompleted(settled);
      }
      openItems.clear();
    };

    await enqueuePersist((head) =>
      this.persistTurnMarker(sessionId, tree, head, {
        turnId,
        status: "in_progress",
      }),
    );

    const userMessage: ModelMessage = { role: "user", content: input };
    messages.push(userMessage);
    await enqueuePersist((head) =>
      this.persistMessage(sessionId, tree, head, userMessage),
    );

    const promptItem: UserMessageTurnItem = {
      id: `item_${crypto.randomUUID()}`,
      turnId,
      ordinal: allocOrdinal(),
      stepIndex: 0,
      kind: "user_message",
      origin: "prompt",
      text: input,
      status: "completed",
      startedAt: turnStartedAt,
      endedAt: turnStartedAt,
      ...(parentItemId ? { parentItemId } : {}),
    };
    emitItemCompleted(promptItem);

    // Build static tool definitions once per turn for KV-cache prefix stability,
    // incrementally appending newly activated deferred tools on subsequent steps.
    const primaryRegisteredCaps =
      activeModelRegistry?.getRegisteredCapabilities(primaryCandidate.modelId);
    const builtTools = buildAiToolSet(
      effectiveToolRegistry,
      sessionId,
      effectivePlanMode,
      primaryCandidate.modelId,
      primaryRegisteredCaps,
    );
    let aiTools = builtTools.tools;
    const staticTailToolName = builtTools.staticTailToolName;

    const totalUsage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    let fullText = "";
    let steps = 0;
    let retryCount = 0;
    let apiDurationMs = 0;
    let malformedRetries = 0;
    let reactiveCompactionRetries = 0;
    let compacted = false;
    let compactionTier: CompactionTier = "none";
    let handoffSummary: string | undefined;
    let loopBreakerSynthesisPending = false;
    const duplicateCallCounts = new Map<string, number>();
    const LOOP_BREAKER_THRESHOLD = 3;

    // Prompt-cache break detector: hash frozen systemPrompt per session across turns/steps
    const prefixHash = createHash("sha256")
      .update(systemPrompt ?? "", "utf8")
      .digest("hex");
    const prevPrefixHash = this.promptPrefixHashBySession.get(sessionId);
    if (prevPrefixHash !== undefined && prevPrefixHash !== prefixHash) {
      this.onPromptCacheBreak?.({
        sessionId,
        previousHash: prevPrefixHash,
        currentHash: prefixHash,
      });
      const breakTs = Date.now();
      const cacheNotice: NoticeTurnItem = {
        id: `item_${crypto.randomUUID()}`,
        turnId,
        ordinal: allocOrdinal(),
        stepIndex: 0,
        kind: "notice",
        level: "warning",
        message: "Detected frozen system prompt prefix drift (prompt cache break).",
        code: "prompt_cache_break",
        status: "completed",
        startedAt: breakTs,
        endedAt: breakTs,
        ...(parentItemId ? { parentItemId } : {}),
      };
      emitItemCompleted(cacheNotice);
    }
    this.setBoundedSessionMap(this.promptPrefixHashBySession, sessionId, prefixHash);

    try {
      while (true) {
        if (options.abortSignal?.aborted) {
          throw new DOMException("Turn cancelled by user", "AbortError");
        }
        if (steps >= maxSteps) {
          throw new Error(`AgentEngine exceeded maxSteps (${maxSteps})`);
        }
        const stepIndex = steps;
        steps += 1;
        const isLoopSynthesisStep = loopBreakerSynthesisPending;
        loopBreakerSynthesisPending = false;

        activeCostTracker?.assertWithinBudget(sessionId, activeSpendCapUsd);

        // Drain any background task notifications as tail <system-reminder> at step boundary
        // (never mutating the frozen system prompt prefix).
        const taskNotificationBlock =
          this.notificationQueue?.drainFormattedBlock(sessionId) ?? null;
        if (taskNotificationBlock) {
          messages.push({
            role: "user",
            content: taskNotificationBlock,
          });
        }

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
            await enqueuePersist((head) =>
              this.persistCompactionCheckpoint(
                sessionId,
                tree,
                head,
                compactResult,
              ),
            );
            if (compactResult.tier !== "none") {
              const compactNowTs = Date.now();
              this.eventBus?.emit({
                type: "compaction.triggered",
                sessionId,
                tier: compactResult.tier,
                tokensBefore: compactResult.tokensBefore,
                tokensAfter: compactResult.tokensAfter,
                timestamp: compactNowTs,
              });
              const compactionItem: CompactionTurnItem = {
                id: `item_${crypto.randomUUID()}`,
                turnId,
                ordinal: allocOrdinal(),
                stepIndex,
                kind: "compaction",
                tier: compactResult.tier,
                tokensBefore: compactResult.tokensBefore,
                tokensAfter: compactResult.tokensAfter,
                summary: compactResult.handoffSummary,
                status: "completed",
                startedAt: compactNowTs,
                endedAt: compactNowTs,
                ...(parentItemId ? { parentItemId } : {}),
              };
              emitItemCompleted(compactionItem);
            }
          }
        }

        if (!isLoopSynthesisStep) {
          aiTools = syncActivatedTools(
            aiTools,
            effectiveToolRegistry,
            sessionId,
            effectivePlanMode,
            primaryCandidate.modelId,
            primaryRegisteredCaps,
          );
        }

        const stepStartedAt = Date.now();
        this.eventBus?.emit({
          type: "step.started",
          sessionId,
          turnId,
          ...(parentItemId ? { parentItemId } : {}),
          stepIndex,
          modelId: primaryCandidate.modelId,
          timestamp: stepStartedAt,
        });

        const stepMessages: ModelMessage[] = planModeReminder
          ? [...messages, { role: "user", content: planModeReminder }]
          : messages;

        const runStepCall = (msgs: readonly ModelMessage[]) =>
          this.runStepWithFallback({
            sessionId,
            turnId,
            stepIndex,
            primaryCandidate,
            workspaceDir,
            permissionCeiling,
            approvalMode,
            effortLevel: requestedEffort,
            modelRegistry: activeModelRegistry,
            agentDepth: options.agentDepth,
            parentSessionId: options.parentSessionId,
            parentItemId,
            abortSignal: options.abortSignal,
            systemPrompt,
            messages: msgs,
            tools: isLoopSynthesisStep ? {} : aiTools,
            staticTailToolName: isLoopSynthesisStep
              ? undefined
              : staticTailToolName,
            toolsDisabled: isLoopSynthesisStep,
            toolRegistry: effectiveToolRegistry,
            temperature: options.temperature ?? this.defaultTemperature,
            requestInteractiveApproval: options.requestInteractiveApproval,
            runPermissionAskHook:
              options.runPermissionAskHook ?? this.runPermissionAskHook,
            runPreToolCallHook:
              options.runPreToolCallHook ?? this.runPreToolCallHook,
            runPostToolCallHook:
              options.runPostToolCallHook ?? this.runPostToolCallHook,
            redactOutput: options.redactOutput ?? this.redactOutput,
            allocOrdinal,
            onToolEmittedItem: (item) =>
              enqueuePersist((head) =>
                this.persistTurnItem(sessionId, tree, head, item),
              ).catch(() => undefined),
            emitItemStarted,
            emitItemDelta,
            emitItemUpdated,
            emitItemCompleted,
            onRetry: () => {
              retryCount += 1;
            },
            onDiff: (diff) => {
              turnDiffs.push(diff);
              let totalAdditions = 0;
              let totalDeletions = 0;
              for (const d of turnDiffs) {
                totalAdditions += d.additions;
                totalDeletions += d.deletions;
              }
              this.eventBus?.emit({
                type: "turn.diff_updated",
                sessionId,
                turnId,
                ...(parentItemId ? { parentItemId } : {}),
                diffs: [...turnDiffs],
                totalAdditions,
                totalDeletions,
                timestamp: Date.now(),
              });
            },
          });

        let stepOutcome: Awaited<ReturnType<typeof runStepCall>>;
        try {
          stepOutcome = await runStepCall(stepMessages);
        } catch (stepErr) {
          // Reactive 413 / prompt-too-long single-retry compaction (E11-S02),
          // plus recovery when llama-server/Ollama truncates tool call JSON mid-stream.
          const isCtxErr = isContextLengthError(stepErr);
          const isTruncatedToolErr =
            !isCtxErr && isTruncatedOrMalformedToolCallError(stepErr);
          if (
            (isCtxErr || isTruncatedToolErr) &&
            reactiveCompactionRetries < 1 &&
            messages.length > 2
          ) {
            reactiveCompactionRetries += 1;
            const currentEst = estimateMessageTokens(messages);
            const reactiveBudget: CompactionBudget = {
              maxTokens: Math.max(128, Math.floor(currentEst * 0.6)),
              targetTokens: Math.max(64, Math.floor(currentEst * 0.4)),
              keepRecentMessages: 2,
              summarize: budget?.summarize,
              preservePromptCachePrefix: isAnthropicModelId(
                primaryCandidate.modelId,
              ),
            };
            const compactResult = await this.compaction.compactIfNeeded(
              messages,
              reactiveBudget,
            );
            if (compactResult.compacted) {
              compacted = true;
              compactionTier = compactResult.tier;
              handoffSummary = compactResult.handoffSummary;
              messages.splice(0, messages.length, ...compactResult.messages);
              await enqueuePersist((head) =>
                this.persistCompactionCheckpoint(
                  sessionId,
                  tree,
                  head,
                  compactResult,
                ),
              );
              if (compactResult.tier !== "none") {
                const compactNowTs = Date.now();
                this.eventBus?.emit({
                  type: "compaction.triggered",
                  sessionId,
                  tier: compactResult.tier,
                  tokensBefore: compactResult.tokensBefore,
                  tokensAfter: compactResult.tokensAfter,
                  timestamp: compactNowTs,
                });
                const compactionItem: CompactionTurnItem = {
                  id: `item_${crypto.randomUUID()}`,
                  turnId,
                  ordinal: allocOrdinal(),
                  stepIndex,
                  kind: "compaction",
                  tier: compactResult.tier,
                  tokensBefore: compactResult.tokensBefore,
                  tokensAfter: compactResult.tokensAfter,
                  summary: compactResult.handoffSummary,
                  status: "completed",
                  startedAt: compactNowTs,
                  endedAt: compactNowTs,
                  ...(parentItemId ? { parentItemId } : {}),
                };
                emitItemCompleted(compactionItem);
              }
              const retriedMsgs: ModelMessage[] = planModeReminder
                ? [...messages, { role: "user", content: planModeReminder }]
                : messages;
              if (isTruncatedToolErr) {
                retriedMsgs.push({
                  role: "user",
                  content:
                    "Your previous tool call was truncated before completing valid JSON arguments. Keep tool call arguments concise and valid JSON, or break the task into smaller steps.",
                });
              }
              stepOutcome = await runStepCall(retriedMsgs);
            } else if (isTruncatedToolErr && malformedRetries < 1) {
              malformedRetries += 1;
              messages.push({
                role: "user",
                content:
                  "Your previous tool call had invalid or truncated JSON arguments. Invoke the tool with concise, valid JSON arguments, or answer directly.",
              });
              stepOutcome = await runStepCall(messages);
            } else {
              throw stepErr;
            }
          } else if (isTruncatedToolErr && malformedRetries < 1) {
            malformedRetries += 1;
            messages.push({
              role: "user",
              content:
                "Your previous tool call had invalid or truncated JSON arguments. Invoke the tool with concise, valid JSON arguments, or answer directly.",
            });
            stepOutcome = await runStepCall(messages);
          } else {
            throw stepErr;
          }
        }

        const stepDurationMs = Date.now() - stepStartedAt;
        apiDurationMs += stepOutcome.apiDurationMs;

        this.eventBus?.emit({
          type: "step.completed",
          sessionId,
          turnId,
          ...(parentItemId ? { parentItemId } : {}),
          stepIndex,
          modelId: stepOutcome.modelId,
          usage: stepOutcome.usage,
          durationMs: stepDurationMs,
          finishReason:
            stepOutcome.toolCalls.length > 0 ? "tool-calls" : "stop",
          timestamp: Date.now(),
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
        const usageTs = Date.now();
        this.eventBus?.emit({
          type: "context.updated",
          sessionId,
          inputTokens: stepOutcome.usage.inputTokens,
          outputTokens: stepOutcome.usage.outputTokens,
          contextWindow,
          utilizationPct,
          costUsd,
          timestamp: usageTs,
        });
        this.eventBus?.emit({
          type: "turn.usage_updated",
          sessionId,
          turnId,
          ...(parentItemId ? { parentItemId } : {}),
          usage: stepOutcome.usage,
          costUsd,
          contextWindow,
          utilizationPct,
          timestamp: usageTs,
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

        if (isLoopSynthesisStep || stepOutcome.toolCalls.length === 0) {
          if (
            !isLoopSynthesisStep &&
            stepOutcome.text.trim().length === 0 &&
            stepOutcome.strippedMalformedToolCall &&
            malformedRetries < 1
          ) {
            malformedRetries += 1;
            messages.push({
              role: "user",
              content:
                "Do not print raw JSON tool calls. Invoke the tool through the structured tool-calling interface with valid JSON arguments, or answer directly if no tool is needed.",
            });
            continue;
          }
          // Persist reasoning part alongside text in final-step branch (E04-S02)
          const assistantMsg: ModelMessage =
            stepOutcome.reasoning.length > 0
              ? {
                  role: "assistant",
                  content: [
                    { type: "reasoning", text: stepOutcome.reasoning },
                    ...(stepOutcome.text.length > 0
                      ? [{ type: "text" as const, text: stepOutcome.text }]
                      : []),
                  ],
                }
              : {
                  role: "assistant",
                  content: stepOutcome.text,
                };
          messages.push(assistantMsg);
          await enqueuePersist((head) =>
            this.persistMessage(sessionId, tree, head, assistantMsg),
          );
          break;
        }

        // Persist assistant message containing reasoning + text + tool calls (E04-S02)
        const assistantParts: Array<
          | { type: "reasoning"; text: string }
          | { type: "text"; text: string }
          | {
              type: "tool-call";
              toolCallId: string;
              toolName: string;
              input: Record<string, unknown>;
              providerOptions?: Record<string, Record<string, unknown>>;
            }
        > = [];
        if (stepOutcome.reasoning.length > 0) {
          assistantParts.push({
            type: "reasoning",
            text: stepOutcome.reasoning,
          });
        }
        if (stepOutcome.text.length > 0) {
          assistantParts.push({ type: "text", text: stepOutcome.text });
        }
        for (const tc of stepOutcome.toolCalls) {
          assistantParts.push({
            type: "tool-call",
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: tc.input,
            ...(tc.providerOptions ? { providerOptions: tc.providerOptions } : {}),
          });
        }

        const assistantMsg: ModelMessage = {
          role: "assistant",
          content: assistantParts as never,
        };
        messages.push(assistantMsg);
        await enqueuePersist((head) =>
          this.persistMessage(sessionId, tree, head, assistantMsg),
        );

        // Build tool result message from ordered StreamingToolExecutor results
        const toolResultParts = await Promise.all(
          stepOutcome.toolResults.map(async (res) => {
            if (!res.ok) {
              if (res.output !== undefined && !res.fatal) {
                const maybeOffloaded = this.resultOffloader
                  ? await this.resultOffloader.maybeOffload(
                      res.toolCallId,
                      res.output,
                      sessionId,
                    )
                  : res.output;
                const serialized = formatToolOutputForModel(
                  res.toolName,
                  maybeOffloaded,
                );
                const value =
                  res.error && !serialized.includes(res.error)
                    ? `${serialized}\n[error: ${res.error}]`
                    : serialized;
                return {
                  type: "tool-result" as const,
                  toolCallId: res.toolCallId,
                  toolName: res.toolName,
                  output: {
                    type: "error-text" as const,
                    value,
                  },
                };
              }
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
                  sessionId,
                )
              : res.output;
            const serialized = formatToolOutputForModel(
              res.toolName,
              maybeOffloaded,
            );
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
        await enqueuePersist((head) =>
          this.persistMessage(sessionId, tree, head, toolMsg),
        );

        // 3× duplicate `(toolName, canonicalArgs)` loop circuit breaker (E11-S04)
        let trippedLoopBreakerSig: string | null = null;
        for (const tc of stepOutcome.toolCalls) {
          const isMutating =
            tc.toolName === "write" ||
            tc.toolName === "edit" ||
            tc.toolName === "hashline_edit";
          if (isMutating) {
            duplicateCallCounts.clear();
            continue;
          }
          const sig = canonicalizeToolSignature(tc.toolName, tc.input);
          const nextCount = (duplicateCallCounts.get(sig) ?? 0) + 1;
          duplicateCallCounts.set(sig, nextCount);
          if (nextCount >= LOOP_BREAKER_THRESHOLD) {
            trippedLoopBreakerSig = sig;
          }
        }
        if (trippedLoopBreakerSig) {
          const loopTs = Date.now();
          const loopNotice: NoticeTurnItem = {
            id: `item_${crypto.randomUUID()}`,
            turnId,
            ordinal: allocOrdinal(),
            stepIndex,
            kind: "notice",
            level: "warning",
            message: `Loop circuit breaker triggered after ${LOOP_BREAKER_THRESHOLD} identical calls to ${trippedLoopBreakerSig}.`,
            code: "tool_loop_breaker",
            status: "completed",
            startedAt: loopTs,
            endedAt: loopTs,
            ...(parentItemId ? { parentItemId } : {}),
          };
          emitItemCompleted(loopNotice);
          messages.push({
            role: "user",
            content: `<system-reminder>\nYou have called the exact same tool with identical arguments ${LOOP_BREAKER_THRESHOLD} times (${trippedLoopBreakerSig}). Do not repeat this call again; tools are now disabled for this final response—synthesize your answer from the results already obtained.\n</system-reminder>`,
          });
          duplicateCallCounts.clear();
          loopBreakerSynthesisPending = true;
          continue;
        }

        // Drain mid-turn steer messages at tool boundaries and echo `user_message (origin="steer")`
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
              const steerTs = Date.now();
              const steerMsg: ModelMessage = {
                role: "user",
                content: steerText,
              };
              messages.push(steerMsg);
              await enqueuePersist((head) =>
                this.persistMessage(sessionId, tree, head, steerMsg),
              );
              const steerItem: UserMessageTurnItem = {
                id: `item_${crypto.randomUUID()}`,
                turnId,
                ordinal: allocOrdinal(),
                stepIndex,
                kind: "user_message",
                origin: "steer",
                text: steerText,
                status: "completed",
                startedAt: steerTs,
                endedAt: steerTs,
                ...(parentItemId ? { parentItemId } : {}),
              };
              emitItemCompleted(steerItem);
            }
          }
        }
      }

      // Close-All-Open Invariant: ensure zero open items survive past turn.completed
      closeAllOpenItems("cancelled");
      const completedAt = Date.now();
      const costUsd = activeCostTracker?.getSessionSpendUsd(sessionId) ?? 0;

      await enqueuePersist((head) =>
        this.persistTurnMarker(sessionId, tree, head, {
          turnId,
          status: "completed",
        }),
      );

      this.eventBus?.emit({
        type: "turn.completed",
        sessionId,
        turnId,
        ...(parentItemId ? { parentItemId } : {}),
        status: "completed",
        usage: totalUsage,
        costUsd,
        durationMs: completedAt - turnStartedAt,
        apiDurationMs,
        stepCount: steps,
        retryCount,
        timestamp: completedAt,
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
      const endedAt = Date.now();
      const costUsd = activeCostTracker?.getSessionSpendUsd(sessionId) ?? 0;
      const errMsg = formatErrorMessage(error);
      if (options.abortSignal?.aborted || isAbortLikeError(error)) {
        closeAllOpenItems("cancelled", errMsg);
        this.notificationQueue?.suppressAutoWake(sessionId);
        await enqueuePersist((head) =>
          this.persistTurnMarker(sessionId, tree, head, {
            turnId,
            status: "interrupted",
            reason: errMsg,
          }),
        ).catch(() => undefined);
        this.eventBus?.emit({
          type: "turn.completed",
          sessionId,
          turnId,
          ...(parentItemId ? { parentItemId } : {}),
          status: "interrupted",
          error: errMsg,
          usage: totalUsage,
          costUsd,
          durationMs: endedAt - turnStartedAt,
          apiDurationMs,
          stepCount: steps,
          retryCount,
          timestamp: endedAt,
        });
        this.eventBus?.emit({
          type: "turn.cancelled",
          sessionId,
          turnId,
          ...(parentItemId ? { parentItemId } : {}),
          reason: errMsg,
          timestamp: endedAt,
        });
        throw error;
      }
      closeAllOpenItems("failed", errMsg);
      await enqueuePersist((head) =>
        this.persistTurnMarker(sessionId, tree, head, {
          turnId,
          status: "failed",
          error: errMsg,
        }),
      ).catch(() => undefined);
      this.eventBus?.emit({
        type: "turn.completed",
        sessionId,
        turnId,
        ...(parentItemId ? { parentItemId } : {}),
        status: "failed",
        error: errMsg,
        usage: totalUsage,
        costUsd,
        durationMs: endedAt - turnStartedAt,
        apiDurationMs,
        stepCount: steps,
        retryCount,
        timestamp: endedAt,
      });
      this.eventBus?.emit({
        type: "turn.failed",
        sessionId,
        turnId,
        ...(parentItemId ? { parentItemId } : {}),
        error: errMsg,
        recoverable: isRetryableModelError(error),
        timestamp: endedAt,
      });
      throw error;
    }
  }

  private resolveStepCandidates(
    primaryCandidate: { model: LanguageModel; modelId: string },
    registry: ModelRegistry | undefined,
    effortLevel: EffortLevel | undefined,
  ): Array<{ model: LanguageModel; modelId: string }> {
    const candidates: Array<{ model: LanguageModel; modelId: string }> = [
      primaryCandidate,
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
    stepIndex: number;
    primaryCandidate: { model: LanguageModel; modelId: string };
    workspaceDir: string;
    permissionCeiling: PermissionDecision;
    approvalMode?: ApprovalMode;
    effortLevel?: EffortLevel;
    modelRegistry?: ModelRegistry;
    agentDepth?: number;
    parentSessionId?: SessionId;
    parentItemId?: string;
    abortSignal?: AbortSignal;
    systemPrompt?: string;
    messages: readonly ModelMessage[];
    tools?: ToolSet;
    staticTailToolName?: string;
    toolsDisabled?: boolean;
    toolRegistry?: ToolRegistryLike;
    temperature?: number;
    requestInteractiveApproval?: ToolInteractiveApprovalHandler;
    runPermissionAskHook?: AgentEngineConfig["runPermissionAskHook"];
    runPreToolCallHook?: AgentEngineConfig["runPreToolCallHook"];
    runPostToolCallHook?: AgentEngineConfig["runPostToolCallHook"];
    redactOutput?: AgentEngineConfig["redactOutput"];
    allocOrdinal: () => number;
    onToolEmittedItem?: (item: TurnItem) => Promise<void> | void;
    emitItemStarted: (item: TurnItem) => void;
    emitItemDelta: (
      itemId: string,
      field: "text" | "summary" | "raw" | "output" | "argsJson",
      delta: string,
      extra?: { partIndex?: number; stream?: "stdout" | "stderr" },
    ) => void;
    emitItemUpdated: (itemId: string, patch: Partial<TurnItem>) => void;
    emitItemCompleted: (item: TurnItem) => void;
    onRetry: () => void;
    onDiff: (diff: TurnItemDiff) => void;
  }): Promise<{
    modelId: string;
    text: string;
    reasoning: string;
    toolCalls: PendingToolCall[];
    toolResults: ToolExecutionResultLike[];
    usage: TokenUsage;
    apiDurationMs: number;
    strippedMalformedToolCall?: boolean;
  }> {
    const candidates = this.resolveStepCandidates(
      params.primaryCandidate,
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
          modelId: candidate.modelId,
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
        const retryAfterMs = extractRetryAfterMs(error);
        if (isRetryableModelError(error)) {
          this.fastMode?.recordRateLimit(retryAfterMs);
        }
        const hasMoreFallbacks = i < candidates.length - 1;
        if (hasMoreFallbacks && isRetryableModelError(error)) {
          params.onRetry();
          const nextCandidate = candidates[i + 1]!;
          const reason = formatErrorMessage(error);
          const ts = Date.now();
          this.eventBus?.emit({
            type: "step.retrying",
            sessionId: params.sessionId,
            turnId: params.turnId,
            ...(params.parentItemId ? { parentItemId: params.parentItemId } : {}),
            stepIndex: params.stepIndex,
            attempt: i + 1,
            maxAttempts: candidates.length,
            reason,
            retryAfterMs,
            fallbackModelId: nextCandidate.modelId,
            timestamp: ts,
          });
          const noticeItem: NoticeTurnItem = {
            id: `item_${crypto.randomUUID()}`,
            turnId: params.turnId,
            ordinal: params.allocOrdinal(),
            stepIndex: params.stepIndex,
            kind: "notice",
            level: "warning",
            message: `Retrying step with fallback model "${nextCandidate.modelId}" after error: ${reason}`,
            code: "step_retry",
            retryAttempt: i + 1,
            maxRetries: candidates.length - 1,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            status: "completed",
            startedAt: ts,
            endedAt: ts,
            ...(params.parentItemId ? { parentItemId: params.parentItemId } : {}),
          };
          params.emitItemCompleted(noticeItem);
          continue;
        }
        if (!hasMoreFallbacks && isRetryableModelError(error)) {
          const reason = formatErrorMessage(error);
          const isRateLimit =
            /429|rate.?limit|quota|resource_exhausted/i.test(reason) ||
            retryAfterMs !== undefined;
          if (isRateLimit) {
            const ts = Date.now();
            const noticeItem: NoticeTurnItem = {
              id: `item_${crypto.randomUUID()}`,
              turnId: params.turnId,
              ordinal: params.allocOrdinal(),
              stepIndex: params.stepIndex,
              kind: "notice",
              level: "error",
              message: `Rate limit / quota exceeded on "${candidate.modelId}": ${reason}`,
              code: "rate_limited",
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
              status: "completed",
              startedAt: ts,
              endedAt: ts,
              ...(params.parentItemId ? { parentItemId: params.parentItemId } : {}),
            };
            params.emitItemCompleted(noticeItem);
          }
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
      stepIndex: number;
      modelId: string;
      workspaceDir: string;
      permissionCeiling: PermissionDecision;
      approvalMode?: ApprovalMode;
      effortLevel?: EffortLevel;
      modelRegistry?: ModelRegistry;
      agentDepth?: number;
      parentSessionId?: SessionId;
      parentItemId?: string;
      abortSignal?: AbortSignal;
      systemPrompt?: string;
      messages: readonly ModelMessage[];
      tools?: ToolSet;
      staticTailToolName?: string;
      toolsDisabled?: boolean;
      toolRegistry?: ToolRegistryLike;
      temperature?: number;
      maxRetries: number;
      requestInteractiveApproval?: ToolInteractiveApprovalHandler;
      runPermissionAskHook?: AgentEngineConfig["runPermissionAskHook"];
      runPreToolCallHook?: AgentEngineConfig["runPreToolCallHook"];
      runPostToolCallHook?: AgentEngineConfig["runPostToolCallHook"];
      redactOutput?: AgentEngineConfig["redactOutput"];
      allocOrdinal: () => number;
      onToolEmittedItem?: (item: TurnItem) => Promise<void> | void;
      emitItemStarted: (item: TurnItem) => void;
      emitItemDelta: (
        itemId: string,
        field: "text" | "summary" | "raw" | "output" | "argsJson",
        delta: string,
        extra?: { partIndex?: number; stream?: "stdout" | "stderr" },
      ) => void;
      emitItemUpdated: (itemId: string, patch: Partial<TurnItem>) => void;
      emitItemCompleted: (item: TurnItem) => void;
      onDiff: (diff: TurnItemDiff) => void;
    },
  ): Promise<{
    text: string;
    reasoning: string;
    toolCalls: PendingToolCall[];
    toolResults: ToolExecutionResultLike[];
    usage: TokenUsage;
    apiDurationMs: number;
    strippedMalformedToolCall?: boolean;
  }> {
    const activeToolRegistry = params.toolRegistry ?? this.toolRegistry;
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
          parentItemId: params.parentItemId,
          eventBus: this.eventBus,
          toolRegistry: activeToolRegistry,
          requestInteractiveApproval: params.requestInteractiveApproval,
          allocOrdinal: params.allocOrdinal,
          stepIndex: params.stepIndex,
          onToolEmittedItem: params.onToolEmittedItem,
        })
      : createInlineFallbackExecutor({
          registry: activeToolRegistry,
          sessionId: params.sessionId,
          turnId: params.turnId,
          workspaceDir: params.workspaceDir,
          abortSignal: params.abortSignal,
          permissionCeiling: params.permissionCeiling,
          approvalMode: params.approvalMode,
          agentDepth: params.agentDepth,
          parentSessionId: params.parentSessionId,
          parentItemId: params.parentItemId,
          eventBus: this.eventBus,
          requestInteractiveApproval: params.requestInteractiveApproval,
          runPermissionAskHook: params.runPermissionAskHook,
          runPreToolCallHook: params.runPreToolCallHook,
          runPostToolCallHook: params.runPostToolCallHook,
          redactOutput: params.redactOutput,
          allocOrdinal: params.allocOrdinal,
          stepIndex: params.stepIndex,
          onToolEmittedItem: params.onToolEmittedItem,
        });

    const apiStartedAt = Date.now();
    try {
      const useAnthropicCaching = isAnthropicModelId(params.modelId);
      const useOllamaOptions = isOllamaModelId(params.modelId);
      const registeredCaps =
        params.modelRegistry?.getRegisteredCapabilities(params.modelId);
      const smallLocal = isSmallLocalModel(params.modelId, registeredCaps);
      const effectiveTemp =
        params.temperature !== undefined
          ? params.temperature
          : smallLocal
            ? 0.2
            : undefined;
      const ollamaNumCtx = useOllamaOptions
        ? (registeredCaps?.contextWindow ??
            this.sessionRuntimeRegistry.get(params.sessionId)
              ?.contextBudgetTokens)
        : undefined;

      const providerOptions: Record<string, Record<string, unknown>> | undefined =
        useAnthropicCaching
          ? { anthropic: { cacheControl: { type: "ephemeral" } } }
          : useOllamaOptions && ollamaNumCtx
            ? {
                openaiCompatible: { num_ctx: ollamaNumCtx },
                ollama: { num_ctx: ollamaNumCtx },
              }
            : undefined;

      const outboundMessages = useAnthropicCaching
        ? applyAnthropicCacheBreakpoints(params.messages)
        : [...params.messages];

      const outboundSystem =
        useAnthropicCaching && params.systemPrompt
          ? {
              role: "system" as const,
              content: params.systemPrompt,
              providerOptions: {
                anthropic: { cacheControl: { type: "ephemeral" } },
              },
            }
          : params.systemPrompt;

      const outboundTools = params.toolsDisabled
        ? {}
        : useAnthropicCaching
          ? applyAnthropicToolCacheBreakpoint(
              params.tools,
              params.staticTailToolName,
            )
          : params.tools;

      const result = streamText({
        model,
        system: outboundSystem,
        messages: outboundMessages,
        tools: outboundTools,
        abortSignal: params.abortSignal,
        maxRetries: params.maxRetries,
        ...(effectiveTemp !== undefined ? { temperature: effectiveTemp } : {}),
        ...(smallLocal
          ? { maxOutputTokens: (ollamaNumCtx ?? 0) >= 16_384 ? 4096 : 2048 }
          : {}),
        ...(providerOptions !== undefined
          ? { providerOptions: providerOptions as never }
          : {}),
        ...(params.effortLevel !== undefined
          ? { reasoning: params.effortLevel }
          : {}),
      });

      let text = "";
      let reasoning = "";
      let strippedMalformedToolCall = false;
      const toolCalls: PendingToolCall[] = [];
      const toolItemsById = new Map<string, ToolCallTurnItem>();
      const argsJsonBuffers = new Map<string, string>();
      const argsJsonLastEmit = new Map<string, number>();

      // Active streaming reasoning & agent_message item state (strictly 1 item per block, no duplicate bubbles)
      let activeReasoningItem: ReasoningTurnItem | null = null;
      let activeTextItem: AgentMessageTurnItem | null = null;

      const openReasoningItem = (): ReasoningTurnItem => {
        if (activeReasoningItem) {
          return activeReasoningItem;
        }
        const now = Date.now();
        const item: ReasoningTurnItem = {
          id: `item_${crypto.randomUUID()}`,
          turnId: params.turnId,
          ordinal: params.allocOrdinal(),
          stepIndex: params.stepIndex,
          kind: "reasoning",
          summary: [],
          raw: "",
          status: "in_progress",
          startedAt: now,
          ...(params.parentItemId ? { parentItemId: params.parentItemId } : {}),
        };
        activeReasoningItem = item;
        params.emitItemStarted(item);
        return item;
      };

      const closeReasoningItem = (): void => {
        if (!activeReasoningItem) return;
        const endedAt = Date.now();
        const completed: ReasoningTurnItem = {
          ...activeReasoningItem,
          status: "completed",
          endedAt,
          durationMs: endedAt - activeReasoningItem.startedAt,
        };
        activeReasoningItem = null;
        params.emitItemCompleted(completed);
      };

      const openTextItem = (): AgentMessageTurnItem => {
        if (activeTextItem) {
          return activeTextItem;
        }
        closeReasoningItem();
        const now = Date.now();
        const item: AgentMessageTurnItem = {
          id: `item_${crypto.randomUUID()}`,
          turnId: params.turnId,
          ordinal: params.allocOrdinal(),
          stepIndex: params.stepIndex,
          kind: "agent_message",
          text: "",
          status: "in_progress",
          startedAt: now,
          ...(params.parentItemId ? { parentItemId: params.parentItemId } : {}),
        };
        activeTextItem = item;
        params.emitItemStarted(item);
        return item;
      };

      const closeTextItem = (): void => {
        if (!activeTextItem) return;
        const endedAt = Date.now();
        const completed: AgentMessageTurnItem = {
          ...activeTextItem,
          status: "completed",
          endedAt,
        };
        activeTextItem = null;
        params.emitItemCompleted(completed);
      };

      try {

      const flushArgsJsonDelta = (toolCallId: string, force = false): void => {
        const pending = argsJsonBuffers.get(toolCallId);
        if (!pending || pending.length === 0) return;
        const now = Date.now();
        const last = argsJsonLastEmit.get(toolCallId) ?? 0;
        if (!force && now - last < 100 && Buffer.byteLength(pending, "utf8") < 8192) {
          return;
        }
        argsJsonBuffers.set(toolCallId, "");
        argsJsonLastEmit.set(toolCallId, now);
        params.emitItemDelta(toolCallId, "argsJson", pending);
      };

      const openOrUpdateToolItem = (
        toolCallId: ToolCallId,
        toolName: string,
        status: ItemStatus,
        args: Record<string, unknown>,
      ): ToolCallTurnItem => {
        closeReasoningItem();
        closeTextItem();
        const existing = toolItemsById.get(toolCallId);
        if (existing) {
          flushArgsJsonDelta(toolCallId, true);
          const updated: ToolCallTurnItem = {
            ...existing,
            status,
            args,
          };
          toolItemsById.set(toolCallId, updated);
          params.emitItemUpdated(toolCallId, { status, args });
          return updated;
        }
        const registered = activeToolRegistry?.get(toolName);
        const now = Date.now();
        const item: ToolCallTurnItem = {
          id: toolCallId,
          turnId: params.turnId,
          ordinal: params.allocOrdinal(),
          stepIndex: params.stepIndex,
          kind: "tool_call",
          toolCallId,
          toolName,
          toolKind: inferFallbackToolKind(toolName, registered),
          args,
          argsJson: "",
          status,
          startedAt: now,
          ...(params.parentItemId ? { parentItemId: params.parentItemId } : {}),
        };
        toolItemsById.set(toolCallId, item);
        params.emitItemStarted(item);
        return item;
      };

      const recoveredLeadingCalls: Array<{
        toolName: string;
        input: Record<string, unknown>;
      }> = [];
      const recoveredEmbeddedCalls: Array<{
        toolName: string;
        input: Record<string, unknown>;
      }> = [];
      const knownToolNames = new Set<string>(Object.keys(params.tools ?? {}));
      if (activeToolRegistry) {
        for (const registered of activeToolRegistry.list({
          includeDeferred: true,
          sessionId: params.sessionId,
        })) {
          knownToolNames.add(registered.name);
        }
      }
      let pendingPrefix = "";
      let prefixResolved = false;

      const emitTextDelta = (delta: string): void => {
        if (delta.length === 0) {
          return;
        }
        const item = openTextItem();
        item.text += delta;
        text += delta;
        params.emitItemDelta(item.id, "text", delta);
        this.eventBus?.emit({
          type: "text.delta",
          sessionId: params.sessionId,
          turnId: params.turnId,
          itemId: item.id,
          ...(params.parentItemId ? { parentItemId: params.parentItemId } : {}),
          delta,
          timestamp: Date.now(),
        });
      };

      const usage: TokenUsage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };

      const thinkParser = new StreamingThinkTagParser();

      const findBalancedObjectEnd = (src: string, openIdx: number): number => {
        let depth = 0;
        let inStr = false;
        let escaped = false;
        for (let i = openIdx; i < src.length; i += 1) {
          const ch = src[i]!;
          if (inStr) {
            if (escaped) {
              escaped = false;
            } else if (ch === "\\") {
              escaped = true;
            } else if (ch === '"') {
              inStr = false;
            }
            continue;
          }
          if (ch === '"') {
            inStr = true;
          } else if (ch === "{") {
            depth += 1;
          } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
              return i;
            }
          }
        }
        return -1;
      };

      const flushEmbeddedBuffer = (finalize: boolean): void => {
        while (pendingPrefix.length > 0) {
          const matchIdx = pendingPrefix.search(/[<`{]/);
          if (matchIdx === -1) {
            emitTextDelta(pendingPrefix);
            pendingPrefix = "";
            return;
          }

          let wsStart = matchIdx;
          while (wsStart > 0 && /\s/.test(pendingPrefix[wsStart - 1]!)) {
            wsStart -= 1;
          }
          if (wsStart > 0) {
            emitTextDelta(pendingPrefix.slice(0, wsStart));
            pendingPrefix = pendingPrefix.slice(wsStart);
            continue;
          }

          const triggerIdx = matchIdx;
          const tail = pendingPrefix.slice(triggerIdx);
          const leadChar = tail[0]!;

          if (leadChar === "<") {
            const lowerTail = tail.toLowerCase();
            if (lowerTail.length < 11 && "<tool_call>".startsWith(lowerTail)) {
              if (!finalize) {
                return;
              }
              emitTextDelta(pendingPrefix);
              pendingPrefix = "";
              return;
            }
            if (lowerTail.startsWith("<tool_call>")) {
              const closeIdx = lowerTail.indexOf("</tool_call>");
              if (closeIdx === -1) {
                if (
                  !finalize &&
                  pendingPrefix.length < MAX_LEAKED_TOOL_CALL_CHARS
                ) {
                  return;
                }
                emitTextDelta(pendingPrefix);
                pendingPrefix = "";
                return;
              }
              const closeEnd = closeIdx + "</tool_call>".length;
              const candidate = tail.slice(0, closeEnd);
              const embedded = extractEmbeddedLeakedToolCalls(
                candidate,
                knownToolNames,
              );
              if (embedded.strippedMalformed) {
                strippedMalformedToolCall = true;
              }
              if (embedded.calls.length > 0 || embedded.strippedMalformed) {
                recoveredEmbeddedCalls.push(...embedded.calls);
                const after = tail.slice(closeEnd);
                pendingPrefix =
                  text.length === 0 ? after.replace(/^\s+/, "") : after;
                continue;
              }
              emitTextDelta(pendingPrefix.slice(0, triggerIdx + closeEnd));
              pendingPrefix = tail.slice(closeEnd);
              continue;
            }
            emitTextDelta(pendingPrefix.slice(0, triggerIdx + 1));
            pendingPrefix = tail.slice(1);
            continue;
          }

          if (leadChar === "`") {
            if (tail.length < 3 && "```".startsWith(tail)) {
              if (!finalize) {
                return;
              }
              emitTextDelta(pendingPrefix);
              pendingPrefix = "";
              return;
            }
            if (!tail.startsWith("```")) {
              emitTextDelta(pendingPrefix.slice(0, triggerIdx + 1));
              pendingPrefix = tail.slice(1);
              continue;
            }
            const firstNl = tail.indexOf("\n");
            if (firstNl === -1) {
              if (
                !finalize &&
                pendingPrefix.length < MAX_LEAKED_TOOL_CALL_CHARS
              ) {
                return;
              }
              emitTextDelta(pendingPrefix);
              pendingPrefix = "";
              return;
            }
            const fenceLang = tail.slice(3, firstNl).trim().toLowerCase();
            if (
              fenceLang !== "" &&
              fenceLang !== "json" &&
              fenceLang !== "tool_call"
            ) {
              emitTextDelta(pendingPrefix.slice(0, triggerIdx + firstNl + 1));
              pendingPrefix = tail.slice(firstNl + 1);
              continue;
            }
            const closeFenceMatch = /\n```/.exec(tail.slice(firstNl));
            if (!closeFenceMatch) {
              if (
                !finalize &&
                pendingPrefix.length < MAX_LEAKED_TOOL_CALL_CHARS
              ) {
                return;
              }
              emitTextDelta(pendingPrefix);
              pendingPrefix = "";
              return;
            }
            const closeEnd =
              firstNl + closeFenceMatch.index + closeFenceMatch[0].length;
            const candidate = tail.slice(0, closeEnd);
            const embedded = extractEmbeddedLeakedToolCalls(
              candidate,
              knownToolNames,
            );
            if (embedded.strippedMalformed) {
              strippedMalformedToolCall = true;
            }
            if (embedded.calls.length > 0 || embedded.strippedMalformed) {
              recoveredEmbeddedCalls.push(...embedded.calls);
              const after = tail.slice(closeEnd);
              pendingPrefix =
                text.length === 0 ? after.replace(/^\s+/, "") : after;
              continue;
            }
            emitTextDelta(pendingPrefix.slice(0, triggerIdx + closeEnd));
            pendingPrefix = tail.slice(closeEnd);
            continue;
          }

          // leadChar === "{"
          const endIdx = findBalancedObjectEnd(pendingPrefix, triggerIdx);
          if (endIdx === -1) {
            if (
              !finalize &&
              pendingPrefix.length < MAX_LEAKED_TOOL_CALL_CHARS
            ) {
              return;
            }
            emitTextDelta(pendingPrefix.slice(0, triggerIdx + 1));
            pendingPrefix = tail.slice(1);
            continue;
          }
          const afterCandidate = pendingPrefix.slice(endIdx + 1);
          if (afterCandidate.trim().length > 0) {
            emitTextDelta(pendingPrefix.slice(0, endIdx + 1));
            pendingPrefix = afterCandidate;
            continue;
          }
          const candidate = pendingPrefix.slice(triggerIdx, endIdx + 1);
          const embedded = extractEmbeddedLeakedToolCalls(
            candidate,
            knownToolNames,
          );
          if (embedded.calls.length > 0 || embedded.strippedMalformed) {
            if (!finalize) {
              return;
            }
            if (embedded.strippedMalformed) {
              strippedMalformedToolCall = true;
            }
            recoveredEmbeddedCalls.push(...embedded.calls);
            pendingPrefix = "";
            return;
          }
          emitTextDelta(pendingPrefix.slice(0, endIdx + 1));
          pendingPrefix = afterCandidate;
        }
      };

      const processBufferedVisibleText = (finalize: boolean): void => {
        if (toolCalls.length > 0) {
          if (pendingPrefix.length > 0) {
            emitTextDelta(pendingPrefix);
            pendingPrefix = "";
          }
          prefixResolved = true;
          return;
        }
        while (pendingPrefix.length > 0 && !prefixResolved) {
          const parsed = extractLeadingLeakedToolCall(
            pendingPrefix,
            knownToolNames,
            finalize,
          );
          if (parsed.status === "incomplete") {
            return;
          }
          if (parsed.status === "none") {
            prefixResolved = true;
            break;
          }
          if (parsed.malformed) {
            strippedMalformedToolCall = true;
          } else if (
            parsed.toolName &&
            parsed.input &&
            params.tools &&
            Object.prototype.hasOwnProperty.call(
              params.tools,
              parsed.toolName,
            ) &&
            (parsed.remainder ?? "").trim().length === 0
          ) {
            recoveredLeadingCalls.push({
              toolName: parsed.toolName,
              input: parsed.input,
            });
          }
          pendingPrefix = (parsed.remainder ?? "").replace(/^\s+/, "");
        }
        if (prefixResolved && pendingPrefix.length > 0) {
          flushEmbeddedBuffer(finalize);
        }
      };

      const handleVisibleTextChunk = (chunkText: string): void => {
        if (chunkText.length === 0) {
          return;
        }
        if (toolCalls.length > 0) {
          if (pendingPrefix.length > 0) {
            emitTextDelta(pendingPrefix);
            pendingPrefix = "";
          }
          emitTextDelta(chunkText);
          return;
        }
        pendingPrefix += chunkText;
        processBufferedVisibleText(false);
      };

      const emitReasoningDeltaChunk = (deltaText: string): void => {
        if (deltaText.length === 0) return;
        const rItem = openReasoningItem();
        rItem.raw = (rItem.raw ?? "") + deltaText;
        reasoning += deltaText;
        params.emitItemDelta(rItem.id, "raw", deltaText);
        this.eventBus?.emit({
          type: "thinking.delta",
          sessionId: params.sessionId,
          turnId: params.turnId,
          itemId: rItem.id,
          ...(params.parentItemId
            ? { parentItemId: params.parentItemId }
            : {}),
          delta: deltaText,
          timestamp: Date.now(),
        });
      };

      const dispatchThinkChunks = (
        chunks: ReturnType<StreamingThinkTagParser["push"]>,
      ): void => {
        for (const chunk of chunks) {
          if (chunk.type === "reasoning-start") {
            openReasoningItem();
          } else if (chunk.type === "reasoning-delta") {
            emitReasoningDeltaChunk(chunk.text);
          } else if (chunk.type === "reasoning-end") {
            closeReasoningItem();
          } else if (chunk.type === "text-delta") {
            handleVisibleTextChunk(chunk.text);
          }
        }
      };

      for await (const part of result.fullStream) {
        const partAny = part as Record<string, unknown>;
        switch (part.type) {
          case "reasoning-start": {
            openReasoningItem();
            break;
          }
          case "reasoning-delta": {
            emitReasoningDeltaChunk(part.text);
            break;
          }
          case "reasoning-end": {
            closeReasoningItem();
            break;
          }
          case "text-start": {
            closeReasoningItem();
            break;
          }
          case "text-delta": {
            dispatchThinkChunks(thinkParser.push(part.text));
            break;
          }
          case "text-end": {
            dispatchThinkChunks(thinkParser.flush());
            processBufferedVisibleText(true);
            closeTextItem();
            break;
          }
          case "tool-input-start": {
            const toolCallId =
              typeof partAny.id === "string"
                ? partAny.id
                : typeof partAny.toolCallId === "string"
                  ? partAny.toolCallId
                  : crypto.randomUUID();
            const toolName =
              typeof partAny.toolName === "string"
                ? partAny.toolName
                : "unknown";
            openOrUpdateToolItem(toolCallId, toolName, "pending", {});
            break;
          }
          case "tool-input-delta": {
            const toolCallId =
              typeof partAny.id === "string"
                ? partAny.id
                : typeof partAny.toolCallId === "string"
                  ? partAny.toolCallId
                  : undefined;
            const delta =
              typeof partAny.delta === "string"
                ? partAny.delta
                : typeof partAny.argsTextDelta === "string"
                  ? partAny.argsTextDelta
                  : "";
            if (toolCallId && delta.length > 0) {
              const existing = toolItemsById.get(toolCallId);
              if (existing) {
                existing.argsJson = (existing.argsJson ?? "") + delta;
              }
              argsJsonBuffers.set(
                toolCallId,
                (argsJsonBuffers.get(toolCallId) ?? "") + delta,
              );
              flushArgsJsonDelta(toolCallId, false);
            }
            break;
          }
          case "tool-call": {
            if (params.toolsDisabled) {
              break;
            }
            if (pendingPrefix.length > 0) {
              processBufferedVisibleText(true);
              if (pendingPrefix.length > 0) {
                emitTextDelta(pendingPrefix);
                pendingPrefix = "";
              }
              prefixResolved = true;
            }
            const args = repairToolCallArgs(
              part.toolName,
              normalizeInputRecord(part.input),
            );
            openOrUpdateToolItem(
              part.toolCallId,
              part.toolName,
              "in_progress",
              args,
            );
            const rawProviderMeta =
              (partAny.providerMetadata ?? partAny.providerOptions) as
                | Record<string, Record<string, unknown>>
                | undefined;
            toolCalls.push({
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: args,
              ...(rawProviderMeta && typeof rawProviderMeta === "object"
                ? { providerOptions: rawProviderMeta }
                : {}),
            });
            executor.push({
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              args,
              itemId: part.toolCallId,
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

      dispatchThinkChunks(thinkParser.flush());
      const apiDurationMs = Date.now() - apiStartedAt;

      if (pendingPrefix.length > 0) {
        processBufferedVisibleText(true);
      }

      // If trailing visible prose followed a bare leading JSON call (e.g.
      // `{"name":"bash",...}Here are the packages.`), treat the leading JSON
      // as stripped leaked text rather than executing it.
      if (recoveredLeadingCalls.length > 0 && text.trim().length > 0) {
        recoveredLeadingCalls.length = 0;
      }

      const recoveredLeakedCalls = [
        ...recoveredLeadingCalls,
        ...recoveredEmbeddedCalls,
      ];

      // Also scan visible text for fenced ```json / <tool_call> XML / prose-preamble JSON calls
      if (toolCalls.length === 0 && recoveredLeakedCalls.length === 0 && text.trim().length > 0) {
        const embedded = extractEmbeddedLeakedToolCalls(text, knownToolNames);
        if (embedded.strippedMalformed) {
          strippedMalformedToolCall = true;
        }
        if (embedded.calls.length > 0) {
          text = embedded.cleanText;
          const currentTextItem = activeTextItem as AgentMessageTurnItem | null;
          if (currentTextItem) {
            currentTextItem.text = embedded.cleanText;
          }
          for (const call of embedded.calls) {
            recoveredLeakedCalls.push(call);
          }
        }
      }

      closeReasoningItem();
      closeTextItem();

      // Recover BOTH read-only AND mutating tool calls (mutating calls route through
      // StreamingToolExecutor so permission/approval checks remain strictly enforced).
      if (
        !params.toolsDisabled &&
        toolCalls.length === 0 &&
        recoveredLeakedCalls.length > 0
      ) {
        for (const call of recoveredLeakedCalls) {
          const hasTool =
            params.tools &&
            Object.prototype.hasOwnProperty.call(params.tools, call.toolName);
          if (hasTool) {
            const toolCallId = `recovered-${crypto.randomUUID()}`;
            const repairedInput = repairToolCallArgs(call.toolName, call.input);
            openOrUpdateToolItem(
              toolCallId,
              call.toolName,
              "in_progress",
              repairedInput,
            );
            toolCalls.push({
              toolCallId,
              toolName: call.toolName,
              input: repairedInput,
            });
            executor.push({
              toolCallId,
              toolName: call.toolName,
              args: repairedInput,
              itemId: toolCallId,
            });
          } else {
            strippedMalformedToolCall = true;
          }
        }
      }

      if (params.abortSignal?.aborted) {
        throw new DOMException("Turn cancelled by user", "AbortError");
      }

      const toolResults =
        toolCalls.length > 0 ? await executor.flushOrderedResults() : [];

      for (const res of toolResults) {
        const baseItem =
          toolItemsById.get(res.toolCallId) ??
          openOrUpdateToolItem(res.toolCallId, res.toolName, "in_progress", {});
        const endedAt = Date.now();
        const status: ItemStatus = res.ok
          ? "completed"
          : res.aborted
            ? "cancelled"
            : res.denied
              ? "rejected"
              : "failed";
        const inlineDiff = res.ok
          ? extractInlineDiffFromOutput(res.toolCallId, res.output)
          : undefined;
        const outputObj =
          res.output && typeof res.output === "object" && !Array.isArray(res.output)
            ? (res.output as Record<string, unknown>)
            : undefined;
        const completedItem: ToolCallTurnItem = {
          ...baseItem,
          status,
          endedAt,
          durationMs: res.durationMs,
          ...(res.ok
            ? {
                resultPreview: summarizeToolResultPreview(res.output),
                ...(typeof outputObj?.output === "string"
                  ? { output: outputObj.output }
                  : {}),
                ...(typeof outputObj?.semanticNote === "string"
                  ? { semanticNote: outputObj.semanticNote }
                  : {}),
                ...(outputObj?.backgrounded === true
                  ? { backgrounded: true }
                  : {}),
                ...(typeof outputObj?.taskId === "string"
                  ? { taskId: outputObj.taskId }
                  : {}),
                ...(typeof outputObj?.outputPath === "string"
                  ? { outputPath: outputObj.outputPath }
                  : {}),
              }
            : {
                error: res.error,
                ...(res.output !== undefined
                  ? { resultPreview: summarizeToolResultPreview(res.output) }
                  : {}),
              }),
          ...(inlineDiff ? { diff: inlineDiff } : {}),
        };
        params.emitItemCompleted(completedItem);
        if (inlineDiff) {
          params.onDiff(inlineDiff);
        }
      }

        return {
          text,
          reasoning,
          toolCalls,
          toolResults,
          usage,
          apiDurationMs,
          ...(strippedMalformedToolCall ? { strippedMalformedToolCall: true } : {}),
        };
      } catch (streamErr) {
        const isAborted =
          isAbortLikeError(streamErr) || Boolean(params.abortSignal?.aborted);
        closeReasoningItem();
        closeTextItem();
        const errMsg =
          streamErr instanceof Error ? streamErr.message : String(streamErr);
        for (const item of toolItemsById.values()) {
          if (item.status === "pending" || item.status === "in_progress") {
            const closedAt = Date.now();
            params.emitItemCompleted({
              ...item,
              status: isAborted ? "cancelled" : "failed",
              endedAt: closedAt,
              durationMs: closedAt - item.startedAt,
              error: errMsg,
            });
          }
        }
        throw streamErr;
      }
    } catch (error) {
      await executor.abort?.(error);
      throw error;
    }
  }
}

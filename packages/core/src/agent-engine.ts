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
import type {
  ChannelSource,
  PermissionDecision,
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

/** Structural interface matching `@harness/tools` `AnyTool`. */
export interface ToolLike {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly permission?: PermissionDecision;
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
}

/** Structural interface matching `@harness/tools` `ResultOffloader`. */
export interface ResultOffloaderLike {
  maybeOffload<T>(toolCallId: string, output: T): Promise<T | unknown>;
}

/** Factory creating a per-step `StreamingToolExecutor` instance. */
export type ToolExecutorFactory = (options: {
  sessionId: SessionId;
  turnId: TurnId;
  workspaceDir: string;
  abortSignal?: AbortSignal;
  permissionCeiling?: PermissionDecision;
  agentDepth?: number;
  parentSessionId?: SessionId;
  eventBus?: EventBus;
}) => ToolExecutorLike;

/** Configuration for {@link AgentEngine}. */
export interface AgentEngineConfig {
  model: LanguageModel;
  fallbackModels?: LanguageModel[];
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
  agentDepth?: number;
  parentSessionId?: SessionId;
  messages?: ModelMessage[];
  contextBudget?: CompactionBudget;
  maxSteps?: number;
  bypassLane?: boolean;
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

function isRetryableModelError(error: unknown): boolean {
  if (APICallError.isInstance(error)) {
    return isRetryableStatus(error.statusCode);
  }
  if (RetryError.isInstance(error)) {
    return isRetryableModelError(error.lastError);
  }
  if (typeof error === "object" && error !== null) {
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
  }
  return false;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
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

function buildAiToolSet(
  registry: ToolRegistryLike | undefined,
  sessionId: SessionId,
): ToolSet | undefined {
  if (!registry) {
    return undefined;
  }
  const activeTools = registry.list({ includeDeferred: false, sessionId });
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
): ToolSet | undefined {
  if (!registry) {
    return current;
  }
  const activeTools = registry.list({ includeDeferred: false, sessionId });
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
}): ToolExecutorLike {
  const queue: Array<{
    toolCallId: ToolCallId;
    toolName: string;
    args: Record<string, unknown>;
  }> = [];

  return {
    push(toolCall) {
      queue.push(toolCall);
    },
    async flushOrderedResults() {
      const results: ToolExecutionResultLike[] = [];
      for (const call of queue) {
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

        try {
          const context: ToolContext = {
            sessionId: options.sessionId,
            turnId: options.turnId,
            toolCallId: call.toolCallId,
            workspaceDir: options.workspaceDir,
            abortSignal:
              options.abortSignal ?? new AbortController().signal,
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
  private readonly model: LanguageModel;
  private readonly fallbackModels: readonly LanguageModel[];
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

  constructor(config: AgentEngineConfig) {
    this.model = config.model;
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
    this.baseSystemPrompt = config.systemPrompt;
    this.maxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;
    this.contextBudget = config.contextBudget;
    this.maxRetries = config.maxRetries;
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
    const permissionCeiling = options.permissionCeiling ?? "ask";
    const maxSteps = options.maxSteps ?? this.maxSteps;
    const budget = options.contextBudget ?? this.contextBudget;
    const tree = this.resolveTree(sessionId);

    // 1. Freeze MEMORY.md / USER.md / AGENTS.md snapshot once at session start
    const snapshot = this.memoryManager.getOrLoadSessionSnapshot(
      sessionId,
      workspaceDir,
    );
    const systemPrompt = this.buildFrozenSystemPrompt(snapshot);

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
    let aiTools = buildAiToolSet(this.toolRegistry, sessionId);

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

    try {
      while (true) {
        if (steps >= maxSteps) {
          throw new Error(`AgentEngine exceeded maxSteps (${maxSteps})`);
        }
        steps += 1;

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

        aiTools = syncActivatedTools(aiTools, this.toolRegistry, sessionId);

        const stepOutcome = await this.runStepWithFallback({
          sessionId,
          turnId,
          workspaceDir,
          permissionCeiling,
          agentDepth: options.agentDepth,
          parentSessionId: options.parentSessionId,
          abortSignal: options.abortSignal,
          systemPrompt,
          messages,
          tools: aiTools,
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
      this.eventBus?.emit({
        type: "turn.failed",
        sessionId,
        turnId,
        error: formatErrorMessage(error),
        recoverable: isRetryableModelError(error),
        timestamp: Date.now(),
      });
      throw error;
    }
  }

  private async runStepWithFallback(params: {
    sessionId: SessionId;
    turnId: TurnId;
    workspaceDir: string;
    permissionCeiling: PermissionDecision;
    agentDepth?: number;
    parentSessionId?: SessionId;
    abortSignal?: AbortSignal;
    systemPrompt?: string;
    messages: readonly ModelMessage[];
    tools?: ToolSet;
  }): Promise<{
    text: string;
    toolCalls: PendingToolCall[];
    toolResults: ToolExecutionResultLike[];
    usage: TokenUsage;
  }> {
    const models: LanguageModel[] = [this.model, ...this.fallbackModels];
    const effectiveMaxRetries =
      this.maxRetries ?? (this.fallbackModels.length > 0 ? 0 : 2);

    let lastError: unknown;
    for (let i = 0; i < models.length; i += 1) {
      const candidate = models[i]!;
      try {
        return await this.executeSingleStep(candidate, {
          ...params,
          maxRetries: effectiveMaxRetries,
        });
      } catch (error) {
        lastError = error;
        const hasMoreFallbacks = i < models.length - 1;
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
      agentDepth?: number;
      parentSessionId?: SessionId;
      abortSignal?: AbortSignal;
      systemPrompt?: string;
      messages: readonly ModelMessage[];
      tools?: ToolSet;
      maxRetries: number;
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
          agentDepth: params.agentDepth,
          parentSessionId: params.parentSessionId,
          eventBus: this.eventBus,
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
        });

    const result = streamText({
      model,
      system: params.systemPrompt,
      messages: [...params.messages],
      tools: params.tools,
      abortSignal: params.abortSignal,
      maxRetries: params.maxRetries,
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
        case "error": {
          throw part.error;
        }
      }
    }

    const toolResults =
      toolCalls.length > 0 ? await executor.flushOrderedResults() : [];

    return {
      text,
      toolCalls,
      toolResults,
      usage,
    };
  }
}

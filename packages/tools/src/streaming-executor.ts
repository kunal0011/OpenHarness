import type {
  EventBus,
  HarnessEvent,
  PermissionDecision,
  SessionId,
  ToolCallId,
  ToolContext,
  TurnId,
} from "@harness/core";
import type { AnyTool, InterruptBehavior, ToolRegistry } from "./tool";

const DEFAULT_MAX_CONCURRENCY = 10;
const PREVIEW_LIMIT = 200;

/** Error reason passed to `siblingAbortController.abort()` when a sibling tool fails fatally. */
export class SiblingAbortError extends Error {
  readonly toolCallId: ToolCallId;
  readonly toolName: string;
  readonly originalError: unknown;

  constructor(
    toolCallId: ToolCallId,
    toolName: string,
    originalError: unknown,
  ) {
    const detail = formatError(originalError);
    super(
      `Aborted sibling tools after fatal error in "${toolName}" (${toolCallId}): ${detail}`,
    );
    this.name = "SiblingAbortError";
    this.toolCallId = toolCallId;
    this.toolName = toolName;
    this.originalError = originalError;
  }
}

/** Tool call pushed into {@link StreamingToolExecutor.push}. */
export interface ToolCallInput<TArgs = Record<string, unknown>> {
  toolCallId: ToolCallId;
  toolName: string;
  args: TArgs;
  /** Optional direct tool instance; falls back to `registry.get(toolName)` when omitted. */
  tool?: AnyTool;
}

/** Ordered execution outcome returned by {@link StreamingToolExecutor.flushOrderedResults}. */
export interface ToolExecutionResult<TOutput = unknown> {
  toolCallId: ToolCallId;
  toolName: string;
  ok: boolean;
  output?: TOutput;
  error?: string;
  aborted: boolean;
  fatal?: boolean;
  durationMs: number;
}

/** Configuration for {@link StreamingToolExecutor}. */
export interface StreamingToolExecutorOptions {
  sessionId: SessionId;
  turnId: TurnId;
  workspaceDir: string;
  registry?: ToolRegistry;
  /** Maximum number of concurrent `isConcurrencySafe` tools. Defaults to 10. */
  maxConcurrency?: number;
  /** Parent turn abort signal (user cancel or interrupt). */
  abortSignal?: AbortSignal;
  /** Non-escalating permission ceiling for tool context. Defaults to `"ask"`. */
  permissionCeiling?: PermissionDecision;
  agentDepth?: number;
  parentSessionId?: SessionId;
  eventBus?: EventBus;
  emit?: (event: HarnessEvent) => void;
}

type EntryStatus = "queued" | "running" | "completed";

interface TrackedTool {
  toolCallId: ToolCallId;
  toolName: string;
  rawArgs: unknown;
  parsedArgs: unknown;
  validationError?: string;
  tool?: AnyTool;
  isConcurrencySafe: boolean;
  interruptBehavior: InterruptBehavior;
  status: EntryStatus;
  abortController: AbortController;
  cleanupAbortListeners?: () => void;
  completionPromise?: Promise<void>;
  result?: ToolExecutionResult;
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function buildResultPreview(output: unknown): string | undefined {
  if (output === undefined) {
    return undefined;
  }
  if (typeof output === "string") {
    return output.slice(0, PREVIEW_LIMIT);
  }
  try {
    const serialized = JSON.stringify(output);
    return serialized === undefined
      ? undefined
      : serialized.slice(0, PREVIEW_LIMIT);
  } catch {
    return String(output).slice(0, PREVIEW_LIMIT);
  }
}

function normalizeArgsRecord(rawArgs: unknown): Record<string, unknown> {
  if (typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  return {};
}

function shouldAbortOnParentReason(
  reason: unknown,
  interruptBehavior: InterruptBehavior,
): boolean {
  if (reason === "interrupt" && interruptBehavior === "block") {
    return false;
  }
  return true;
}

function isExplicitFatalOutput(
  value: unknown,
): value is { ok: false; fatal?: boolean; error?: string } {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return candidate.ok === false;
}

/**
 * Executes streaming tool calls with fail-closed serial barriers:
 * - Consecutive `isConcurrencySafe: true` tools run in parallel up to `maxConcurrency`.
 * - Non-concurrent (`isConcurrencySafe: false`) tools act as serial barriers.
 * - Fatal errors abort `siblingAbortController` to cancel in-flight siblings without
 *   aborting the parent turn signal, while `flushOrderedResults()` returns all results
 *   in original `push` order.
 */
export class StreamingToolExecutor {
  readonly siblingAbortController = new AbortController();

  private readonly sessionId: SessionId;
  private readonly turnId: TurnId;
  private readonly workspaceDir: string;
  private readonly registry?: ToolRegistry;
  private readonly maxConcurrency: number;
  private readonly parentAbortSignal?: AbortSignal;
  private readonly permissionCeiling: PermissionDecision;
  private readonly agentDepth?: number;
  private readonly parentSessionId?: SessionId;
  private readonly eventBus?: EventBus;
  private readonly externalEmit?: (event: HarnessEvent) => void;

  private readonly queue: TrackedTool[] = [];

  constructor(options: StreamingToolExecutorOptions) {
    this.sessionId = options.sessionId;
    this.turnId = options.turnId;
    this.workspaceDir = options.workspaceDir;
    this.registry = options.registry;
    this.maxConcurrency = Math.max(
      1,
      Math.floor(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY),
    );
    this.parentAbortSignal = options.abortSignal;
    this.permissionCeiling = options.permissionCeiling ?? "ask";
    this.agentDepth = options.agentDepth;
    this.parentSessionId = options.parentSessionId;
    this.eventBus = options.eventBus;
    this.externalEmit = options.emit;
  }

  get pendingCount(): number {
    return this.queue.filter((item) => item.status !== "completed").length;
  }

  get runningCount(): number {
    return this.queue.filter((item) => item.status === "running").length;
  }

  /**
   * Push a tool call into the streaming executor. Execution begins immediately
   * if scheduling rules allow (parallel for consecutive safe tools, barrier otherwise).
   */
  push(toolCall: ToolCallInput): void {
    const tool = toolCall.tool ?? this.registry?.get(toolCall.toolName);
    let parsedArgs: unknown = toolCall.args;
    let validationError: string | undefined;
    let isConcurrencySafe = false;
    const interruptBehavior: InterruptBehavior =
      tool?.interruptBehavior ?? "cancel";

    if (!tool) {
      validationError = `Unknown tool "${toolCall.toolName}"`;
    } else {
      const parsed = tool.inputSchema.safeParse(toolCall.args);
      if (!parsed.success) {
        validationError = `Invalid arguments for tool "${toolCall.toolName}": ${parsed.error.message}`;
      } else {
        parsedArgs = parsed.data;
        isConcurrencySafe = tool.canRunConcurrently(parsed.data);
      }
    }

    const abortController = new AbortController();
    const cleanupAbortListeners = this.wireAbortControllers(
      abortController,
      interruptBehavior,
    );

    const entry: TrackedTool = {
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      rawArgs: toolCall.args,
      parsedArgs,
      validationError,
      tool,
      isConcurrencySafe,
      interruptBehavior,
      status: "queued",
      abortController,
      cleanupAbortListeners,
    };

    this.queue.push(entry);
    this.processQueue();
  }

  /**
   * Abort all in-flight and queued sibling tools.
   */
  abort(reason?: unknown): void {
    if (!this.siblingAbortController.signal.aborted) {
      this.siblingAbortController.abort(reason ?? new Error("Executor aborted"));
    }
  }

  /**
   * Wait for all pushed tools to settle and return their results in original `push` order.
   */
  async flushOrderedResults(): Promise<ToolExecutionResult[]> {
    while (this.queue.some((item) => item.status !== "completed")) {
      this.processQueue();
      const pending = this.queue
        .map((item) => item.completionPromise)
        .filter((p): p is Promise<void> => p !== undefined);

      if (pending.length === 0) {
        await Promise.resolve();
        continue;
      }
      await Promise.all(pending);
    }

    const results = this.queue.map((item) => item.result!);
    this.queue.length = 0;
    return results;
  }

  private wireAbortControllers(
    toolController: AbortController,
    interruptBehavior: InterruptBehavior,
  ): () => void {
    const cleanups: Array<() => void> = [];

    const siblingSignal = this.siblingAbortController.signal;
    if (siblingSignal.aborted) {
      toolController.abort(siblingSignal.reason);
    } else {
      const onSiblingAbort = () => {
        if (!toolController.signal.aborted) {
          toolController.abort(siblingSignal.reason);
        }
      };
      siblingSignal.addEventListener("abort", onSiblingAbort, { once: true });
      cleanups.push(() =>
        siblingSignal.removeEventListener("abort", onSiblingAbort),
      );
    }

    if (this.parentAbortSignal) {
      const parentSignal = this.parentAbortSignal;
      if (parentSignal.aborted) {
        if (shouldAbortOnParentReason(parentSignal.reason, interruptBehavior)) {
          toolController.abort(parentSignal.reason);
        }
      } else {
        const onParentAbort = () => {
          if (
            !toolController.signal.aborted &&
            shouldAbortOnParentReason(parentSignal.reason, interruptBehavior)
          ) {
            toolController.abort(parentSignal.reason);
          }
        };
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
        cleanups.push(() =>
          parentSignal.removeEventListener("abort", onParentAbort),
        );
      }
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }

  private processQueue(): void {
    let runningCount = 0;
    let hasRunningBarrier = false;

    for (const item of this.queue) {
      if (item.status === "running") {
        runningCount += 1;
        if (!item.isConcurrencySafe) {
          hasRunningBarrier = true;
        }
      }
    }

    if (hasRunningBarrier) {
      return;
    }

    for (const item of this.queue) {
      if (item.status !== "queued") {
        continue;
      }

      if (!item.isConcurrencySafe) {
        // Non-concurrent barrier tool can only start when nothing else is running.
        if (runningCount === 0) {
          this.startEntry(item);
          runningCount += 1;
        }
        break;
      }

      if (runningCount >= this.maxConcurrency) {
        break;
      }

      this.startEntry(item);
      runningCount += 1;
    }
  }

  private startEntry(entry: TrackedTool): void {
    entry.status = "running";
    entry.completionPromise = this.executeEntry(entry).finally(() => {
      entry.cleanupAbortListeners?.();
      entry.status = "completed";
      this.processQueue();
    });
  }

  private async executeEntry(entry: TrackedTool): Promise<void> {
    const startedAt = Date.now();

    if (entry.abortController.signal.aborted) {
      const error = formatError(
        entry.abortController.signal.reason ?? "Tool execution aborted",
      );
      entry.result = {
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        ok: false,
        aborted: true,
        error,
        durationMs: 0,
      };
      this.emitCompleted(entry, entry.result);
      return;
    }

    if (entry.validationError !== undefined || !entry.tool) {
      const error = entry.validationError ?? `Unknown tool "${entry.toolName}"`;
      entry.result = {
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        ok: false,
        aborted: false,
        error,
        durationMs: 0,
      };
      this.emitCompleted(entry, entry.result);
      return;
    }

    if (this.permissionCeiling === "deny" || entry.tool.permission === "deny") {
      const error =
        this.permissionCeiling === "deny"
          ? `Permission denied for tool "${entry.toolName}": session permission ceiling is "deny"`
          : `Permission denied for tool "${entry.toolName}": tool permission is "deny"`;
      entry.result = {
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        ok: false,
        aborted: false,
        error,
        durationMs: 0,
      };
      this.emitCompleted(entry, entry.result);
      return;
    }

    this.emitEvent({
      type: "tool.call_started",
      sessionId: this.sessionId,
      turnId: this.turnId,
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      args: normalizeArgsRecord(entry.rawArgs),
      timestamp: startedAt,
    });

    const context: ToolContext = {
      sessionId: this.sessionId,
      turnId: this.turnId,
      toolCallId: entry.toolCallId,
      workspaceDir: this.workspaceDir,
      abortSignal: entry.abortController.signal,
      permissionCeiling: this.permissionCeiling,
      agentDepth: this.agentDepth,
      parentSessionId: this.parentSessionId,
      emit: (event) => this.emitEvent(event),
    };

    try {
      const output = await entry.tool.execute(entry.parsedArgs, context);
      const durationMs = Date.now() - startedAt;

      if (entry.abortController.signal.aborted) {
        entry.result = {
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          ok: false,
          aborted: true,
          error: formatError(
            entry.abortController.signal.reason ?? "Tool execution aborted",
          ),
          durationMs,
        };
      } else if (isExplicitFatalOutput(output)) {
        const fatal = Boolean(output.fatal);
        if (fatal && !this.siblingAbortController.signal.aborted) {
          this.siblingAbortController.abort(
            new SiblingAbortError(
              entry.toolCallId,
              entry.toolName,
              output.error ?? "Fatal tool failure",
            ),
          );
        }
        entry.result = {
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          ok: false,
          output,
          error: output.error ?? "Tool returned failure",
          aborted: false,
          fatal,
          durationMs,
        };
      } else {
        entry.result = {
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          ok: true,
          output,
          aborted: false,
          durationMs,
        };
      }
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const wasAborted = entry.abortController.signal.aborted;

      if (!wasAborted && !this.siblingAbortController.signal.aborted) {
        this.siblingAbortController.abort(
          new SiblingAbortError(entry.toolCallId, entry.toolName, err),
        );
      }

      entry.result = {
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        ok: false,
        error: formatError(err),
        aborted: wasAborted,
        fatal: !wasAborted,
        durationMs,
      };
    }

    this.emitCompleted(entry, entry.result);
  }

  private emitCompleted(entry: TrackedTool, result: ToolExecutionResult): void {
    this.emitEvent({
      type: "tool.call_completed",
      sessionId: this.sessionId,
      turnId: this.turnId,
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      ok: result.ok,
      durationMs: result.durationMs,
      resultPreview: result.ok ? buildResultPreview(result.output) : undefined,
      error: result.error,
      timestamp: Date.now(),
    });
  }

  private emitEvent(event: HarnessEvent): void {
    this.eventBus?.emit(event);
    this.externalEmit?.(event);
  }
}

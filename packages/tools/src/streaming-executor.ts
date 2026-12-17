import { randomUUID } from "node:crypto";
import type {
  EventBus,
  HarnessEvent,
  PermissionDecision,
  SessionId,
  ToolCallId,
  ToolContext,
  ToolOutputEvent,
  TurnId,
} from "@harness/core";
import {
  safeParseToolInput,
  type AnyTool,
  type InterruptBehavior,
  type ToolRegistry,
} from "./tool";

const DEFAULT_MAX_CONCURRENCY = 10;
const PREVIEW_LIMIT = 4000;
const OUTPUT_THROTTLE_MS = 100;
const OUTPUT_THROTTLE_BYTES = 8 * 1024;

const DECISION_RANK: Record<PermissionDecision, number> = {
  deny: 0,
  ask: 1,
  allow: 2,
};

function clampPermission(
  decision: PermissionDecision,
  ceiling: PermissionDecision,
): PermissionDecision {
  return DECISION_RANK[decision] <= DECISION_RANK[ceiling] ? decision : ceiling;
}

function isPermissionDecision(value: unknown): value is PermissionDecision {
  return value === "allow" || value === "ask" || value === "deny";
}

/**
 * Explicit fatal error marker that intentionally aborts sibling parallel tools
 * via `siblingAbortController`. Routine recoverable tool errors (`ENOENT`,
 * `SyntaxError`, `StaleFileError`, `HashlineMismatchError`, Zod/permission denials)
 * must NOT use this class.
 */
export class FatalToolError extends Error {
  readonly fatal = true;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FatalToolError";
  }
}

/**
 * Returns `true` ONLY when `err` carries an explicit fatal abort marker
 * (`FatalToolError`, `SiblingAbortError`, or `{ fatal: true }`).
 * Routine recoverable errors (`ENOENT`, `EACCES`, `SyntaxError`,
 * `HashlineMismatchError`, `StaleFileError`, Zod errors, etc.) return `false`
 * so sibling parallel tools keep running cleanly.
 */
export function isFatalToolError(err: unknown): boolean {
  if (err instanceof FatalToolError || err instanceof SiblingAbortError) {
    return true;
  }
  if (typeof err === "object" && err !== null && "fatal" in err) {
    return (err as { fatal?: unknown }).fatal === true;
  }
  return false;
}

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
  /** Optional Turn Items v2 item ID associated with this tool call (defaults to `toolCallId`). */
  itemId?: string;
}

/** Ordered execution outcome returned by {@link StreamingToolExecutor.flushOrderedResults}. */
export interface ToolExecutionResult<TOutput = unknown> {
  toolCallId: ToolCallId;
  toolName: string;
  ok: boolean;
  output?: TOutput;
  error?: string;
  aborted: boolean;
  denied?: boolean;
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
  parentItemId?: string;
  eventBus?: EventBus;
  emit?: (event: HarnessEvent) => void;
  evaluatePermission?: (
    tool: AnyTool,
    args: Record<string, unknown>,
    ceiling: PermissionDecision,
  ) =>
    | Promise<{ decision: PermissionDecision; reason?: string; source?: string }>
    | { decision: PermissionDecision; reason?: string; source?: string };
  runPermissionAskHook?: (ctx: {
    sessionId: SessionId;
    toolName: string;
    args: Record<string, unknown>;
    currentDecision: PermissionDecision;
  }) =>
    | Promise<{ decision?: PermissionDecision; reason?: string } | void>
    | { decision?: PermissionDecision; reason?: string }
    | void;
  reviewSafety?: (
    tool: AnyTool,
    args: Record<string, unknown>,
  ) =>
    | Promise<{
        safe: boolean;
        decision: "allow" | "deny";
        reason: string;
        source?: string;
      }>
    | {
        safe: boolean;
        decision: "allow" | "deny";
        reason: string;
        source?: string;
      };
  requestInteractiveApproval?: (req: {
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
  runPreToolCallHook?: (ctx: {
    sessionId: SessionId;
    toolCallId: ToolCallId;
    toolName: string;
    args: Record<string, unknown>;
  }) =>
    | Promise<{
        block?: boolean;
        reason?: string;
        args?: Record<string, unknown>;
      } | void>
    | {
        block?: boolean;
        reason?: string;
        args?: Record<string, unknown>;
      }
    | void;
  runPostToolCallHook?: (ctx: {
    sessionId: SessionId;
    toolCallId: ToolCallId;
    toolName: string;
    args: Record<string, unknown>;
    output?: unknown;
    error?: string;
  }) =>
    | Promise<{ output?: unknown; error?: string } | void>
    | { output?: unknown; error?: string }
    | void;
  redactOutput?: <T>(value: T) => T;
  /** Optional ordinal allocator for tool-emitted TurnItems (e.g. `render_canvas`). */
  allocOrdinal?: () => number;
  /** Current step index for tool-emitted TurnItems. */
  stepIndex?: number;
  /** Optional callback invoked when a tool emits a TurnItem (`item.started` / `item.completed`). */
  onToolEmittedItem?: (item: Extract<HarnessEvent, { type: "item.completed" }>["item"]) => Promise<void> | void;
}

type EntryStatus = "queued" | "running" | "completed";

interface TrackedTool {
  toolCallId: ToolCallId;
  itemId: string;
  toolName: string;
  rawArgs: unknown;
  parsedArgs: unknown;
  validationError?: string;
  tool?: AnyTool;
  isConcurrencySafe: boolean;
  interruptBehavior: InterruptBehavior;
  status: EntryStatus;
  emittedStarted: boolean;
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
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const rec = output as Record<string, unknown>;
    if (typeof rec.stdout === "string" || typeof rec.stderr === "string") {
      const parts: string[] = [];
      if (typeof rec.stdout === "string" && rec.stdout) parts.push(rec.stdout);
      if (typeof rec.stderr === "string" && rec.stderr) parts.push(rec.stderr);
      const exitCode = typeof rec.exitCode === "number" ? rec.exitCode : 0;
      if (exitCode !== 0) parts.push(`[exit ${exitCode}]`);
      const text = parts.join("\n").trim();
      return (text || `exitCode: ${exitCode}`).slice(0, PREVIEW_LIMIT);
    }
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
): value is { ok?: false; fatal: true; error?: string } {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return candidate.fatal === true && candidate.ok !== true;
}

function isToolOutputEvent(
  event: HarnessEvent | ToolOutputEvent,
): event is ToolOutputEvent {
  return (
    event.type === "output" &&
    typeof (event as ToolOutputEvent).chunk === "string"
  );
}

/**
 * Executes streaming tool calls with fail-closed serial barriers:
 * - Consecutive `isConcurrencySafe: true` tools run in parallel up to `maxConcurrency`.
 * - Non-concurrent (`isConcurrencySafe: false`) tools act as serial barriers.
 * - Routine recoverable errors (`ENOENT`, `SyntaxError`, `HashlineMismatchError`,
 *   `StaleFileError`, Zod/permission denials) fail ONLY that entry without aborting siblings.
 * - Explicit fatal errors (`FatalToolError` / `{ fatal: true }`) abort `siblingAbortController`.
 * - `tool.call_started` is ALWAYS emitted strictly before validation, approval, and completion.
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
  private readonly parentItemId?: string;
  private readonly eventBus?: EventBus;
  private readonly externalEmit?: (event: HarnessEvent) => void;
  private readonly evaluatePermission?: StreamingToolExecutorOptions["evaluatePermission"];
  private readonly runPermissionAskHook?: StreamingToolExecutorOptions["runPermissionAskHook"];
  private readonly reviewSafety?: StreamingToolExecutorOptions["reviewSafety"];
  private readonly requestInteractiveApproval?: StreamingToolExecutorOptions["requestInteractiveApproval"];
  private readonly runPreToolCallHook?: StreamingToolExecutorOptions["runPreToolCallHook"];
  private readonly runPostToolCallHook?: StreamingToolExecutorOptions["runPostToolCallHook"];
  private readonly redactOutput?: StreamingToolExecutorOptions["redactOutput"];
  private readonly allocOrdinal?: StreamingToolExecutorOptions["allocOrdinal"];
  private readonly stepIndex?: number;
  private readonly onToolEmittedItem?: StreamingToolExecutorOptions["onToolEmittedItem"];
  private fallbackItemOrdinal = 0;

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
    this.parentItemId = options.parentItemId;
    this.eventBus = options.eventBus;
    this.externalEmit = options.emit;
    this.evaluatePermission = options.evaluatePermission;
    this.runPermissionAskHook = options.runPermissionAskHook;
    this.reviewSafety = options.reviewSafety;
    this.requestInteractiveApproval = options.requestInteractiveApproval;
    this.runPreToolCallHook = options.runPreToolCallHook;
    this.runPostToolCallHook = options.runPostToolCallHook;
    this.redactOutput = options.redactOutput;
    this.allocOrdinal = options.allocOrdinal;
    this.stepIndex = options.stepIndex;
    this.onToolEmittedItem = options.onToolEmittedItem;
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
      const parsed = safeParseToolInput(tool.inputSchema, toolCall.args);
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
      itemId: toolCall.itemId ?? toolCall.toolCallId,
      toolName: toolCall.toolName,
      rawArgs: toolCall.args,
      parsedArgs,
      validationError,
      tool,
      isConcurrencySafe,
      interruptBehavior,
      status: "queued",
      emittedStarted: false,
      abortController,
      cleanupAbortListeners,
    };

    this.queue.push(entry);
    this.processQueue();
  }

  /**
   * Abort all in-flight and queued sibling tools and wait for in-flight entries to settle.
   */
  abort(reason?: unknown): Promise<void> | void {
    if (!this.siblingAbortController.signal.aborted) {
      this.siblingAbortController.abort(reason ?? new Error("Executor aborted"));
    }
    return this.awaitSettledTools();
  }

  private async awaitSettledTools(): Promise<void> {
    while (true) {
      const pending = this.queue
        .filter((e) => e.status !== "completed")
        .map((e) => e.completionPromise)
        .filter((p): p is Promise<void> => p !== undefined);
      if (pending.length === 0) {
        break;
      }
      await Promise.allSettled(pending);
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

  private emitStartedOnce(
    entry: TrackedTool,
    args: Record<string, unknown>,
  ): void {
    if (entry.emittedStarted) {
      return;
    }
    entry.emittedStarted = true;
    this.emitEvent({
      type: "tool.call_started",
      sessionId: this.sessionId,
      turnId: this.turnId,
      toolCallId: entry.toolCallId,
      itemId: entry.itemId,
      ...(this.parentItemId ? { parentItemId: this.parentItemId } : {}),
      toolName: entry.toolName,
      args,
      timestamp: Date.now(),
    });
  }

  private async executeEntry(entry: TrackedTool): Promise<void> {
    const startedAt = Date.now();
    const initialArgs = normalizeArgsRecord(entry.parsedArgs ?? entry.rawArgs);

    // Emit tool.call_started strictly BEFORE abort, validation, authorization,
    // hooks, or completion so tool.call_completed never fires for an unstarted call.
    this.emitStartedOnce(entry, initialArgs);

    if (entry.abortController.signal.aborted) {
      this.failEntry(
        entry,
        formatError(entry.abortController.signal.reason ?? "Tool execution aborted"),
        0,
        true,
      );
      return;
    }

    if (entry.validationError !== undefined || !entry.tool) {
      this.failEntry(
        entry,
        entry.validationError ?? `Unknown tool "${entry.toolName}"`,
        0,
      );
      return;
    }

    let typedArgs: unknown = entry.parsedArgs;
    let effectiveArgs = normalizeArgsRecord(entry.parsedArgs);

    const auth = await this.authorizeEntry(entry, effectiveArgs);
    if (!auth.allowed) {
      this.failEntry(
        entry,
        auth.reason,
        0,
        Boolean(auth.aborted),
        !auth.aborted,
      );
      return;
    }

    if (entry.abortController.signal.aborted) {
      this.failEntry(
        entry,
        formatError(entry.abortController.signal.reason ?? "Tool execution aborted"),
        0,
        true,
      );
      return;
    }

    // Step 5: pre_tool_call hook (block or rewrite + revalidate args)
    if (this.runPreToolCallHook) {
      try {
        const preRes = await this.runPreToolCallHook({
          sessionId: this.sessionId,
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          args: effectiveArgs,
        });
        if (preRes?.block) {
          this.failEntry(
            entry,
            preRes.reason ?? `Tool "${entry.toolName}" blocked by pre_tool_call hook`,
            0,
            false,
            true,
          );
          return;
        }
        if (preRes?.args !== undefined) {
          const revalidated = safeParseToolInput(
            entry.tool.inputSchema,
            preRes.args,
          );
          if (!revalidated.success) {
            this.failEntry(
              entry,
              `Invalid arguments from pre_tool_call hook for tool "${entry.toolName}": ${revalidated.error.message}`,
              0,
            );
            return;
          }
          typedArgs = revalidated.data;
          effectiveArgs = normalizeArgsRecord(revalidated.data);
        }
      } catch (err) {
        this.failEntry(
          entry,
          `pre_tool_call hook failed for tool "${entry.toolName}": ${formatError(err)}`,
          0,
        );
        return;
      }
    }

    if (entry.abortController.signal.aborted) {
      this.failEntry(
        entry,
        formatError(entry.abortController.signal.reason ?? "Tool execution aborted"),
        0,
        true,
      );
      return;
    }

    // Step 6: Execute tool with throttled ToolContext.emit -> item.delta (field="output")
    let pendingOut = "";
    let pendingStream: "stdout" | "stderr" | undefined;
    let outTimer: ReturnType<typeof setTimeout> | null = null;

    const flushOutputDelta = () => {
      if (outTimer !== null) {
        clearTimeout(outTimer);
        outTimer = null;
      }
      if (pendingOut.length > 0) {
        const delta = pendingOut;
        const stream = pendingStream;
        pendingOut = "";
        this.emitEvent({
          type: "item.delta",
          sessionId: this.sessionId,
          turnId: this.turnId,
          itemId: entry.itemId,
          ...(this.parentItemId ? { parentItemId: this.parentItemId } : {}),
          field: "output",
          delta,
          ...(stream ? { stream } : {}),
          timestamp: Date.now(),
        });
      }
    };

    const handleToolEmit = (event: HarnessEvent | ToolOutputEvent) => {
      if (isToolOutputEvent(event)) {
        if (!event.chunk) {
          return;
        }
        if (pendingOut.length > 0 && pendingStream !== event.stream) {
          flushOutputDelta();
        }
        pendingStream = event.stream;
        pendingOut += event.chunk;
        if (Buffer.byteLength(pendingOut, "utf8") >= OUTPUT_THROTTLE_BYTES) {
          flushOutputDelta();
        } else if (outTimer === null) {
          outTimer = setTimeout(flushOutputDelta, OUTPUT_THROTTLE_MS);
        }
        return;
      }
      if (event.type === "diff.proposed" && !event.toolCallId) {
        this.emitEvent({
          ...event,
          toolCallId: entry.toolCallId,
          itemId: entry.itemId,
        });
        return;
      }
      if (event.type === "item.completed" || event.type === "item.started") {
        const nextOrdinal = this.allocOrdinal
          ? this.allocOrdinal()
          : event.item.ordinal > 0
            ? event.item.ordinal
            : this.fallbackItemOrdinal++;
        const enrichedItem = {
          ...event.item,
          ordinal: nextOrdinal,
          ...(this.stepIndex !== undefined ? { stepIndex: this.stepIndex } : {}),
        };
        if (event.type === "item.completed" && this.onToolEmittedItem) {
          void Promise.resolve(this.onToolEmittedItem(enrichedItem)).catch(() => {});
        }
        this.emitEvent({
          ...event,
          item: enrichedItem,
        } as HarnessEvent);
        return;
      }
      this.emitEvent(event);
    };

    const context: ToolContext & {
      allocOrdinal?: () => number;
      stepIndex?: number;
    } = {
      sessionId: this.sessionId,
      turnId: this.turnId,
      toolCallId: entry.toolCallId,
      workspaceDir: this.workspaceDir,
      abortSignal: entry.abortController.signal,
      permissionCeiling: this.permissionCeiling,
      agentDepth: this.agentDepth,
      parentSessionId: this.parentSessionId,
      parentItemId: entry.itemId,
      emit: handleToolEmit,
      ...(this.allocOrdinal ? { allocOrdinal: this.allocOrdinal } : {}),
      ...(this.stepIndex !== undefined ? { stepIndex: this.stepIndex } : {}),
    };

    try {
      const output = await entry.tool.execute(typedArgs, context);
      flushOutputDelta();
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
        const fatal = output.fatal === true;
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
      flushOutputDelta();
      const durationMs = Date.now() - startedAt;
      const wasAborted = entry.abortController.signal.aborted;
      const fatal = !wasAborted && isFatalToolError(err);

      if (fatal && !this.siblingAbortController.signal.aborted) {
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
        fatal,
        durationMs,
      };
    } finally {
      flushOutputDelta();
    }

    // Step 7: post_tool_call hook + redactOutput
    if (!entry.result.aborted && this.runPostToolCallHook) {
      try {
        const postRes = await this.runPostToolCallHook({
          sessionId: this.sessionId,
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          args: effectiveArgs,
          output: entry.result.output,
          error: entry.result.error,
        });
        if (postRes) {
          if (postRes.output !== undefined) {
            entry.result.output = postRes.output;
          }
          if (postRes.error !== undefined) {
            entry.result.error = postRes.error;
            entry.result.ok = false;
          }
        }
      } catch (err) {
        entry.result = {
          ...entry.result,
          ok: false,
          output: undefined,
          error: `post_tool_call hook failed for tool "${entry.toolName}": ${formatError(err)}`,
        };
      }
    }

    entry.result = this.applyRedaction(entry.result);
    this.emitCompleted(entry, entry.result);
  }

  private async authorizeEntry(
    entry: TrackedTool,
    args: Record<string, unknown>,
  ): Promise<{ allowed: true } | { allowed: false; aborted?: boolean; reason: string }> {
    const tool = entry.tool!;

    // Step 1: Hard ceiling/tool "deny" guard + evaluatePermission
    if (this.permissionCeiling === "deny" || tool.permission === "deny") {
      return {
        allowed: false,
        reason:
          this.permissionCeiling === "deny"
            ? `Permission denied for tool "${entry.toolName}": session permission ceiling is "deny"`
            : `Permission denied for tool "${entry.toolName}": tool permission is "deny"`,
      };
    }

    let decision: PermissionDecision;
    let reason: string | undefined;

    if (this.evaluatePermission) {
      try {
        const evalRes = await this.evaluatePermission(
          tool,
          args,
          this.permissionCeiling,
        );
        if (!evalRes || !isPermissionDecision(evalRes.decision)) {
          return {
            allowed: false,
            reason: `Permission denied for tool "${entry.toolName}": invalid permission decision`,
          };
        }
        decision = evalRes.decision;
        reason = evalRes.reason;
      } catch (err) {
        return {
          allowed: false,
          reason: `Permission denied for tool "${entry.toolName}": ${formatError(err)}`,
        };
      }
    } else {
      decision = clampPermission(tool.permission, this.permissionCeiling);
    }

    if (decision === "deny") {
      return {
        allowed: false,
        reason: reason ?? `Permission denied for tool "${entry.toolName}"`,
      };
    }

    // Step 2: permission.ask hook (monotonic "deny"; fail closed on throw)
    if (this.runPermissionAskHook) {
      try {
        const hookRes = await this.runPermissionAskHook({
          sessionId: this.sessionId,
          toolName: entry.toolName,
          args,
          currentDecision: decision,
        });
        if (hookRes?.reason !== undefined) {
          reason = hookRes.reason;
        }
        if (hookRes?.decision !== undefined) {
          if (!isPermissionDecision(hookRes.decision)) {
            return {
              allowed: false,
              reason: `Permission denied for tool "${entry.toolName}": invalid permission.ask hook decision`,
            };
          }
          decision = clampPermission(hookRes.decision, this.permissionCeiling);
        }
      } catch (err) {
        return {
          allowed: false,
          reason: `Permission denied for tool "${entry.toolName}": permission.ask hook failed (${formatError(err)})`,
        };
      }
    }

    if (decision === "deny") {
      return {
        allowed: false,
        reason: reason ?? `Permission denied for tool "${entry.toolName}"`,
      };
    }

    // Step 3: Secondary safety review when decision is "ask"
    if (decision === "ask" && this.reviewSafety) {
      try {
        const safety = await this.reviewSafety(tool, args);
        if (!safety || !safety.safe || safety.decision === "deny") {
          return {
            allowed: false,
            reason:
              safety?.reason ??
              `Safety review blocked tool "${entry.toolName}"`,
          };
        }
      } catch (err) {
        return {
          allowed: false,
          reason: `Safety review failed for tool "${entry.toolName}": ${formatError(err)}`,
        };
      }
    }

    // Step 4: Interactive approval when decision is "ask" — generate ONE canonical requestId
    if (decision === "ask") {
      if (this.requestInteractiveApproval) {
        const requestId = randomUUID();
        this.emitEvent({
          type: "permission.requested",
          sessionId: this.sessionId,
          turnId: this.turnId,
          requestId,
          toolCallId: entry.toolCallId,
          itemId: entry.itemId,
          ...(this.parentItemId ? { parentItemId: this.parentItemId } : {}),
          toolName: entry.toolName,
          args,
          reason,
          timestamp: Date.now(),
        });
        this.emitEvent({
          type: "item.updated",
          sessionId: this.sessionId,
          turnId: this.turnId,
          itemId: entry.itemId,
          ...(this.parentItemId ? { parentItemId: this.parentItemId } : {}),
          patch: {
            status: "awaiting_approval",
            approval: {
              requestId,
              reason,
            },
          },
          timestamp: Date.now(),
        });

        try {
          const approval = await this.requestInteractiveApproval({
            requestId,
            sessionId: this.sessionId,
            turnId: this.turnId,
            toolCallId: entry.toolCallId,
            toolName: entry.toolName,
            args,
            reason,
            abortSignal: entry.abortController.signal,
          });

          if (entry.abortController.signal.aborted) {
            this.emitPermissionResolved(entry, requestId, "deny");
            return {
              allowed: false,
              aborted: true,
              reason: formatError(
                entry.abortController.signal.reason ?? "Tool execution aborted",
              ),
            };
          }

          if (approval?.decision === "allow") {
            this.emitPermissionResolved(entry, requestId, "allow");
            this.emitEvent({
              type: "item.updated",
              sessionId: this.sessionId,
              turnId: this.turnId,
              itemId: entry.itemId,
              ...(this.parentItemId ? { parentItemId: this.parentItemId } : {}),
              patch: {
                status: "in_progress",
                approval: {
                  requestId,
                  decision: "allow",
                  reason: approval.reason ?? reason,
                  resolvedAt: Date.now(),
                },
              },
              timestamp: Date.now(),
            });
            decision = "allow";
          } else {
            this.emitPermissionResolved(entry, requestId, "deny");
            this.emitEvent({
              type: "item.updated",
              sessionId: this.sessionId,
              turnId: this.turnId,
              itemId: entry.itemId,
              ...(this.parentItemId ? { parentItemId: this.parentItemId } : {}),
              patch: {
                status: "rejected",
                approval: {
                  requestId,
                  decision: "deny",
                  reason: approval?.reason ?? reason,
                  resolvedAt: Date.now(),
                },
              },
              timestamp: Date.now(),
            });
            return {
              allowed: false,
              reason:
                approval?.reason ??
                reason ??
                `Permission denied for tool "${entry.toolName}"`,
            };
          }
        } catch (err) {
          this.emitPermissionResolved(entry, requestId, "deny");
          if (entry.abortController.signal.aborted) {
            return {
              allowed: false,
              aborted: true,
              reason: formatError(
                entry.abortController.signal.reason ?? "Tool execution aborted",
              ),
            };
          }
          return {
            allowed: false,
            reason: `Interactive approval failed for tool "${entry.toolName}": ${formatError(err)}`,
          };
        }
      } else {
        return {
          allowed: false,
          reason: `Permission denied for tool "${entry.toolName}": approval required ("ask") without interactive approval handler${reason ? ` (${reason})` : ""}`,
        };
      }
    }

    return { allowed: true };
  }

  private emitPermissionResolved(
    entry: TrackedTool,
    requestId: string,
    decision: PermissionDecision,
  ): void {
    this.emitEvent({
      type: "permission.resolved",
      sessionId: this.sessionId,
      turnId: this.turnId,
      requestId,
      toolCallId: entry.toolCallId,
      itemId: entry.itemId,
      ...(this.parentItemId ? { parentItemId: this.parentItemId } : {}),
      decision,
      timestamp: Date.now(),
    });
  }

  private applyRedaction(result: ToolExecutionResult): ToolExecutionResult {
    if (!this.redactOutput) {
      return result;
    }
    try {
      return {
        ...result,
        output:
          result.output !== undefined
            ? this.redactOutput(result.output)
            : undefined,
        error:
          result.error !== undefined
            ? this.redactOutput(result.error)
            : undefined,
      };
    } catch {
      return {
        ...result,
        ok: false,
        output: undefined,
        error: "Output redaction failed",
      };
    }
  }

  private failEntry(
    entry: TrackedTool,
    error: string,
    startedAt: number,
    aborted = false,
    denied = false,
  ): void {
    const rawResult: ToolExecutionResult = {
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      ok: false,
      aborted,
      ...(denied ? { denied: true } : {}),
      error,
      durationMs: startedAt === 0 ? 0 : Date.now() - startedAt,
    };
    entry.result = this.applyRedaction(rawResult);
    this.emitCompleted(entry, entry.result);
  }

  private emitCompleted(entry: TrackedTool, result: ToolExecutionResult): void {
    // Enforce invariant: tool.call_started always precedes tool.call_completed
    if (!entry.emittedStarted) {
      this.emitStartedOnce(
        entry,
        normalizeArgsRecord(entry.parsedArgs ?? entry.rawArgs),
      );
    }
    this.emitEvent({
      type: "tool.call_completed",
      sessionId: this.sessionId,
      turnId: this.turnId,
      toolCallId: entry.toolCallId,
      itemId: entry.itemId,
      ...(this.parentItemId ? { parentItemId: this.parentItemId } : {}),
      toolName: entry.toolName,
      args: normalizeArgsRecord(entry.parsedArgs ?? entry.rawArgs),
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

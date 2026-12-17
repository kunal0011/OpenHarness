import type {
  PermissionDecision,
  SessionId,
  ToolContext,
  ToolKind,
} from "@harness/core";
import { z } from "zod";

/** Behavior when a mid-turn user interrupt signal fires while a tool is running. */
export type InterruptBehavior = "cancel" | "block";

/** Input specification passed to {@link defineTool}. */
export interface ToolSpec<
  TSchema extends z.ZodTypeAny = z.ZodTypeAny,
  TOutput = unknown,
> {
  name: string;
  description: string;
  inputSchema: TSchema;
  /**
   * Whether concurrent execution alongside other concurrency-safe tools is permitted.
   * Defaults to `false` (fail-closed).
   */
  isConcurrencySafe?: boolean | ((input: z.infer<TSchema>) => boolean);
  /**
   * Whether the tool only reads state without side effects.
   * Defaults to `false` (fail-closed).
   */
  isReadOnly?: boolean | ((input: z.infer<TSchema>) => boolean);
  /**
   * Default permission posture when no override rule matches.
   * Defaults to `"ask"` (fail-closed).
   */
  permission?: PermissionDecision;
  /**
   * Behavior when a parent `"interrupt"` abort signal arrives.
   * Defaults to `"cancel"`.
   */
  interruptBehavior?: InterruptBehavior;
  /**
   * Semantic category for Turn Items v2 rendering and grouping.
   * Inferred automatically from tool name when omitted.
   */
  toolKind?: ToolKind;
  /**
   * Whether the tool schema is deferred for on-demand activation via `ToolSearch`.
   * Defaults to `false`.
   */
  deferred?: boolean;
  execute: (
    input: z.infer<TSchema>,
    context: ToolContext,
  ) => Promise<TOutput> | TOutput;
}

/** Normalized tool definition produced by {@link defineTool}. */
export interface ToolDefinition<
  TSchema extends z.ZodTypeAny = z.ZodTypeAny,
  TOutput = unknown,
> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: TSchema;
  readonly isConcurrencySafe: boolean;
  readonly isReadOnly: boolean;
  readonly permission: PermissionDecision;
  readonly interruptBehavior: InterruptBehavior;
  readonly toolKind: ToolKind;
  readonly deferred: boolean;
  canRunConcurrently(input: z.infer<TSchema>): boolean;
  isReadOnlyInput(input: z.infer<TSchema>): boolean;
  execute(
    input: z.infer<TSchema>,
    context: ToolContext,
  ): Promise<TOutput> | TOutput;
}

/** Existential tool type suitable for heterogeneous registries and executors. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDefinition<any, any>;

/** Error thrown when registering a duplicate tool name without `overwrite: true`. */
export class DuplicateToolError extends Error {
  readonly toolName: string;

  constructor(toolName: string) {
    super(`Tool "${toolName}" is already registered`);
    this.name = "DuplicateToolError";
    this.toolName = toolName;
  }
}

function evaluateBooleanOrPredicate<T>(
  specValue: boolean | ((input: T) => boolean) | undefined,
  input: T,
): boolean {
  if (typeof specValue === "boolean") {
    return specValue;
  }
  if (typeof specValue === "function") {
    try {
      return Boolean(specValue(input));
    } catch {
      // Fail-closed if predicate throws
      return false;
    }
  }
  return false;
}

/**
 * Recursively strips `null`, `undefined`, and literal `"null"`/`"undefined"` string
 * sentinel properties from plain objects so OpenAI-compatible / local models that
 * emit explicit nullish placeholders for optional tool parameters pass Zod validation cleanly.
 */
export function stripNullishObjectEntries(
  value: unknown,
  stripStringNullSentinels = false,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) =>
      stripNullishObjectEntries(item, stripStringNullSentinels),
    );
  }
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (v === null || v === undefined) {
          continue;
        }
        if (
          stripStringNullSentinels &&
          typeof v === "string" &&
          (v.trim().toLowerCase() === "null" ||
            v.trim().toLowerCase() === "undefined")
        ) {
          continue;
        }
        cleaned[k] = stripNullishObjectEntries(v, stripStringNullSentinels);
      }
      return cleaned;
    }
  }
  return value;
}

function coerceAtPath(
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

  if (expected === "number") {
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        (cursor as Record<string | number, unknown>)[leafKey] = num;
        return true;
      }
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
  } else if (expected === "object" || expected === "array") {
    if (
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
  }
  return false;
}

function deleteZeroPlaceholderAtPath(
  root: unknown,
  path: readonly (string | number)[],
): boolean {
  if (path.length === 0 || root === null || typeof root !== "object") {
    return false;
  }
  let cursor: unknown = root;
  for (let i = 0; i < path.length - 1; i += 1) {
    if (cursor === null || typeof cursor !== "object") return false;
    cursor = (cursor as Record<string | number, unknown>)[path[i]!];
  }
  if (cursor === null || typeof cursor !== "object" || Array.isArray(cursor)) {
    return false;
  }
  const proto = Object.getPrototypeOf(cursor);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  const leafKey = path[path.length - 1]!;
  if (typeof leafKey !== "string") {
    return false;
  }
  const parent = cursor as Record<string, unknown>;
  const raw = parent[leafKey];
  if (raw === 0 || (typeof raw === "string" && raw.trim() === "")) {
    delete parent[leafKey];
    return true;
  }
  return false;
}

/**
 * Validates tool arguments against `schema`, retrying with nullish object entries
 * stripped and Zod-expected stringified scalars/JSON objects coerced when needed
 * (handling quirks from local/small OpenAI-compatible models such as Llama 3.2).
 */
export function safeParseToolInput<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  rawInput: unknown,
): z.SafeParseReturnType<z.input<TSchema>, z.output<TSchema>> {
  const direct = schema.safeParse(rawInput);
  if (direct.success) {
    return direct;
  }

  const strippedNulls = stripNullishObjectEntries(rawInput, false);
  const retriedNulls = schema.safeParse(strippedNulls);
  if (retriedNulls.success) {
    return retriedNulls;
  }

  const strippedSentinels = stripNullishObjectEntries(rawInput, true);
  const candidate: unknown = structuredClone(strippedSentinels);
  let retried = schema.safeParse(candidate);
  if (retried.success) {
    return retried;
  }

  let mutated = false;
  for (const issue of retried.error.issues) {
    if (
      issue.code === "invalid_type" &&
      issue.received === "string" &&
      Array.isArray(issue.path) &&
      issue.path.length > 0
    ) {
      if (coerceAtPath(candidate, issue.path, issue.expected)) {
        mutated = true;
      }
    }
  }
  if (mutated) {
    retried = schema.safeParse(candidate);
    if (retried.success) {
      return retried;
    }
  }

  let strippedZeroPlaceholders = false;
  for (const issue of retried.error.issues) {
    if (
      (issue.code === "too_small" || issue.code === "invalid_type") &&
      Array.isArray(issue.path) &&
      issue.path.length > 0
    ) {
      if (deleteZeroPlaceholderAtPath(candidate, issue.path)) {
        strippedZeroPlaceholders = true;
      }
    }
  }
  if (strippedZeroPlaceholders) {
    retried = schema.safeParse(candidate);
    if (retried.success) {
      return retried;
    }
  }

  return direct;
}

export function inferToolKind(name: string): ToolKind {
  switch (name) {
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
      if (name.startsWith("mcp_") || name.includes("__")) {
        return "mcp";
      }
      return "other";
  }
}

/**
 * Define a harness tool with fail-closed security defaults:
 * `isConcurrencySafe: false`, `isReadOnly: false`, `permission: "ask"`, `interruptBehavior: "cancel"`.
 */
export function defineTool<
  TSchema extends z.ZodTypeAny,
  TOutput = unknown,
>(spec: ToolSpec<TSchema, TOutput>): ToolDefinition<TSchema, TOutput> {
  const name = spec.name.trim();
  if (!name) {
    throw new Error("Tool name must be a non-empty string");
  }

  const staticConcurrencySafe =
    typeof spec.isConcurrencySafe === "boolean" ? spec.isConcurrencySafe : false;
  const staticReadOnly =
    typeof spec.isReadOnly === "boolean" ? spec.isReadOnly : false;
  const permission: PermissionDecision = spec.permission ?? "ask";
  const interruptBehavior: InterruptBehavior = spec.interruptBehavior ?? "cancel";
  const toolKind: ToolKind = spec.toolKind ?? inferToolKind(name);
  const deferred = spec.deferred ?? false;

  return {
    name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    isConcurrencySafe: staticConcurrencySafe,
    isReadOnly: staticReadOnly,
    permission,
    interruptBehavior,
    toolKind,
    deferred,
    canRunConcurrently(input: z.infer<TSchema>): boolean {
      return evaluateBooleanOrPredicate(spec.isConcurrencySafe, input);
    },
    isReadOnlyInput(input: z.infer<TSchema>): boolean {
      return evaluateBooleanOrPredicate(spec.isReadOnly, input);
    },
    execute: spec.execute,
  };
}

/** Options for {@link ToolRegistry.register}. */
export interface RegisterToolOptions {
  overwrite?: boolean;
}

/** Options for {@link ToolRegistry.list}. */
export interface ListToolsOptions {
  includeDeferred?: boolean;
  sessionId?: SessionId;
}

/**
 * Central registry for active and deferred harness tools.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, AnyTool>();
  private readonly activatedGlobal = new Set<string>();
  private readonly activatedBySession = new Map<SessionId, Set<string>>();

  register(tool: AnyTool, options?: RegisterToolOptions): void {
    if (!options?.overwrite && this.tools.has(tool.name)) {
      throw new DuplicateToolError(tool.name);
    }
    this.tools.set(tool.name, tool);
  }

  registerAll(tools: Iterable<AnyTool>, options?: RegisterToolOptions): void {
    for (const tool of tools) {
      this.register(tool, options);
    }
  }

  unregister(name: string): boolean {
    this.activatedGlobal.delete(name);
    for (const set of this.activatedBySession.values()) {
      set.delete(name);
    }
    return this.tools.delete(name);
  }

  get(name: string): AnyTool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /**
   * Activate one or more deferred tools globally or for a specific session.
   * Returns the registered tool names that were activated.
   */
  activate(names: string | Iterable<string>, sessionId?: SessionId): string[] {
    const list = typeof names === "string" ? [names] : Array.from(names);
    const activated: string[] = [];

    let sessionSet: Set<string> | undefined;
    if (sessionId !== undefined) {
      sessionSet = this.activatedBySession.get(sessionId);
      if (!sessionSet) {
        sessionSet = new Set<string>();
        this.activatedBySession.set(sessionId, sessionSet);
      }
    }

    for (const name of list) {
      if (!this.tools.has(name)) {
        continue;
      }
      if (sessionSet) {
        sessionSet.add(name);
      } else {
        this.activatedGlobal.add(name);
      }
      activated.push(name);
    }
    return activated;
  }

  /**
   * Whether `name` is registered and active (non-deferred or activated).
   */
  isActivated(name: string, sessionId?: SessionId): boolean {
    const tool = this.tools.get(name);
    if (!tool) {
      return false;
    }
    if (!tool.deferred || this.activatedGlobal.has(name)) {
      return true;
    }
    if (sessionId !== undefined) {
      return this.activatedBySession.get(sessionId)?.has(name) ?? false;
    }
    return false;
  }

  clearSession(sessionId: SessionId): void {
    this.activatedBySession.delete(sessionId);
  }

  list(options?: ListToolsOptions): AnyTool[] {
    const includeDeferred = options?.includeDeferred ?? false;
    const sessionId = options?.sessionId;
    const result: AnyTool[] = [];
    for (const tool of this.tools.values()) {
      if (!includeDeferred && !this.isActivated(tool.name, sessionId)) {
        continue;
      }
      result.push(tool);
    }
    return result;
  }

  search(query: string): AnyTool[] {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return this.list({ includeDeferred: true });
    }
    const matches: AnyTool[] = [];
    for (const tool of this.tools.values()) {
      if (
        tool.name.toLowerCase().includes(needle) ||
        tool.description.toLowerCase().includes(needle)
      ) {
        matches.push(tool);
      }
    }
    return matches;
  }

  get size(): number {
    return this.tools.size;
  }

  clear(): void {
    this.tools.clear();
    this.activatedGlobal.clear();
    this.activatedBySession.clear();
  }
}

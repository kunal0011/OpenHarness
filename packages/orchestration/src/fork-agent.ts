import type { ModelMessage } from "ai";
import type {
  AgentEngine,
  EffortLevel,
  EventBus,
  PermissionDecision,
  SessionId,
  TokenUsage,
  ToolRegistryLike,
} from "@harness/core";
import { clampPermission } from "@harness/sandbox";

/**
 * Parameters preserved byte-identically from the parent session into a forked
 * child so prompt caching (Anthropic ephemeral / provider KV-cache) hits the
 * shared prefix cleanly (`E13-S04`).
 */
export interface CacheSafeParams {
  systemPrompt?: string;
  modelId?: string;
  effortLevel?: EffortLevel;
  toolRegistry?: ToolRegistryLike;
  skillsIndexBlock?: string;
  spaceContextBlock?: string;
}

/**
 * Deterministic placeholder inserted for unresolved parent tool calls when
 * forking mid-turn, preserving exact KV-cache prefix stability.
 */
export const FORK_PLACEHOLDER_RESULT =
  "[fork-placeholder: tool result omitted in forked child]";

/** Marker tag injected into forked child prompts to detect and block recursive sub-forks. */
export const FORK_CHILD_MARKER = "<fork-child>";

/** Closing delimiter tag paired with {@link FORK_CHILD_MARKER}. */
export const FORK_CHILD_CLOSING_MARKER = "</fork-child>";

/** Exact header line immediately following {@link FORK_CHILD_MARKER} in forked child prompts. */
export const FORK_CHILD_HEADER =
  "You are running in a forked child session. Do not spawn recursive sub-forks.";

/** Error thrown when a forked child attempts to recursively fork another child. */
export class RecursiveForkError extends Error {
  constructor(
    message = "Recursive sub-forks are prohibited: already executing inside a fork child",
  ) {
    super(message);
    this.name = "RecursiveForkError";
  }
}

export interface ForkSubagentOptions {
  engine: Pick<AgentEngine, "runTurn">;
  parentSessionId: SessionId;
  parentMessages: readonly ModelMessage[];
  forkPrompt: string;
  childSessionId?: SessionId;
  role?: string;
  workspaceDir?: string;
  parentDepth?: number;
  parentPermissionCeiling?: PermissionDecision;
  permissionCeiling?: PermissionDecision;
  maxSteps?: number;
  abortSignal?: AbortSignal;
  eventBus?: EventBus;
  /** Explicit override indicating caller is already inside a forked child. */
  isForkChild?: boolean;
  /** Parent KV-cache-safe prefix parameters preserved verbatim in the forked child. */
  cacheSafeParams?: CacheSafeParams;
}

export interface ForkSubagentResult {
  childSessionId: SessionId;
  parentSessionId: SessionId;
  role: string;
  ok: boolean;
  isForkChild: true;
  text: string;
  messages: ModelMessage[];
  steps: number;
  usage: TokenUsage;
  permissionCeiling: PermissionDecision;
  durationMs: number;
  error?: string;
}

interface UnresolvedToolCall {
  toolCallId: string;
  toolName: string;
}

function extractMessageText(message: ModelMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  if (!Array.isArray(message.content)) {
    return "";
  }
  const chunks: string[] = [];
  for (const part of message.content) {
    if (typeof part === "object" && part !== null && "text" in part) {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") {
        chunks.push(text);
      }
    }
  }
  return chunks.join("\n");
}

function findUnresolvedTrailingToolCalls(
  parentMessages: readonly ModelMessage[],
): UnresolvedToolCall[] {
  if (parentMessages.length === 0) {
    return [];
  }

  // Collect toolCallIds already resolved after the last assistant message
  const resolvedIds = new Set<string>();
  let lastAssistantIdx = -1;

  for (let i = parentMessages.length - 1; i >= 0; i -= 1) {
    const msg = parentMessages[i];
    if (!msg) continue;
    if (msg.role === "tool" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          typeof part === "object" &&
          part !== null &&
          "toolCallId" in part &&
          typeof (part as { toolCallId?: unknown }).toolCallId === "string"
        ) {
          resolvedIds.add((part as { toolCallId: string }).toolCallId);
        }
      }
    } else if (msg.role === "assistant") {
      lastAssistantIdx = i;
      break;
    } else {
      break;
    }
  }

  if (lastAssistantIdx === -1) {
    return [];
  }

  const lastAssistant = parentMessages[lastAssistantIdx];
  if (!lastAssistant || !Array.isArray(lastAssistant.content)) {
    return [];
  }

  const unresolved: UnresolvedToolCall[] = [];
  for (const part of lastAssistant.content) {
    if (
      typeof part === "object" &&
      part !== null &&
      "type" in part &&
      (part as { type?: unknown }).type === "tool-call"
    ) {
      const tc = part as { toolCallId?: unknown; toolName?: unknown };
      if (
        typeof tc.toolCallId === "string" &&
        typeof tc.toolName === "string" &&
        !resolvedIds.has(tc.toolCallId)
      ) {
        unresolved.push({
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
        });
      }
    }
  }
  return unresolved;
}

function formatForkChildPrompt(forkPrompt: string): string {
  return `${FORK_CHILD_MARKER}\n${FORK_CHILD_HEADER}\n\n${forkPrompt}\n${FORK_CHILD_CLOSING_MARKER}`;
}

function hasExactForkChildEnvelope(text: string): boolean {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const expectedPrefix = `${FORK_CHILD_MARKER}\n${FORK_CHILD_HEADER}`;
  if (
    !normalized.startsWith(`${expectedPrefix}\n`) &&
    normalized !== expectedPrefix
  ) {
    return false;
  }
  return normalized.endsWith(`\n${FORK_CHILD_CLOSING_MARKER}`);
}

/**
 * Returns `true` if the given message history or context indicates execution
 * is already inside a forked child session, scoped strictly to exact
 * `<fork-child>...</fork-child>` delimiter/header envelopes on user messages.
 */
export function isInForkChild(
  input:
    | readonly ModelMessage[]
    | { isForkChild?: boolean; messages?: readonly ModelMessage[] },
): boolean {
  if (Array.isArray(input)) {
    return input.some(
      (msg) =>
        msg.role === "user" &&
        hasExactForkChildEnvelope(extractMessageText(msg)),
    );
  }
  const obj = input as {
    isForkChild?: boolean;
    messages?: readonly ModelMessage[];
  };
  if (obj.isForkChild === true) {
    return true;
  }
  if (obj.messages) {
    return isInForkChild(obj.messages);
  }
  return false;
}

/**
 * Builds a cache-sharing forked message sequence that preserves the exact
 * `parentMessages` prefix verbatim, appends deterministic
 * {@link FORK_PLACEHOLDER_RESULT} stubs for any unresolved trailing tool calls,
 * and appends the forked child user prompt.
 */
export function buildForkedMessages(
  parentMessages: readonly ModelMessage[],
  forkPrompt: string,
): ModelMessage[] {
  const prefix = buildForkPrefixWithPlaceholders(parentMessages);
  return [
    ...prefix,
    {
      role: "user",
      content: formatForkChildPrompt(forkPrompt),
    },
  ];
}

function buildForkPrefixWithPlaceholders(
  parentMessages: readonly ModelMessage[],
): ModelMessage[] {
  const prefix: ModelMessage[] = [...parentMessages];
  const unresolved = findUnresolvedTrailingToolCalls(parentMessages);

  if (unresolved.length > 0) {
    const placeholderToolMsg: ModelMessage = {
      role: "tool",
      content: unresolved.map((tc) => ({
        type: "tool-result" as const,
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        output: {
          type: "text" as const,
          value: FORK_PLACEHOLDER_RESULT,
        },
      })),
    };
    prefix.push(placeholderToolMsg);
  }

  return prefix;
}

/**
 * Spawns a cache-sharing forked subagent preserving the exact parent message
 * prefix, clamping permissions to the parent ceiling, and blocking recursive
 * sub-forks.
 */
export async function forkSubagent(
  options: ForkSubagentOptions,
): Promise<ForkSubagentResult> {
  if (
    isInForkChild({
      isForkChild: options.isForkChild,
      messages: options.parentMessages,
    })
  ) {
    throw new RecursiveForkError();
  }

  const parentCeiling = options.parentPermissionCeiling ?? "ask";
  const effectiveCeiling = clampPermission(
    options.permissionCeiling ?? parentCeiling,
    parentCeiling,
  );
  const role = options.role ?? "fork-child";
  const childDepth = (options.parentDepth ?? 0) + 1;
  const childSessionId =
    options.childSessionId ??
    `fork:${options.parentSessionId}:${crypto.randomUUID().slice(0, 8)}`;

  const prefixWithPlaceholders = buildForkPrefixWithPlaceholders(
    options.parentMessages,
  );
  const formattedPrompt = formatForkChildPrompt(options.forkPrompt);
  const startMs = Date.now();

  options.eventBus?.emit({
    type: "subagent.spawned",
    sessionId: options.parentSessionId,
    childSessionId,
    role,
    depth: childDepth,
    timestamp: startMs,
  });

  try {
    const turnResult = await options.engine.runTurn(
      childSessionId,
      formattedPrompt,
      {
        channel: "subagent",
        messages: prefixWithPlaceholders,
        workspaceDir: options.workspaceDir,
        abortSignal: options.abortSignal,
        permissionCeiling: effectiveCeiling,
        agentDepth: childDepth,
        parentSessionId: options.parentSessionId,
        maxSteps: options.maxSteps,
        ...(options.cacheSafeParams?.systemPrompt !== undefined
          ? { systemPrompt: options.cacheSafeParams.systemPrompt }
          : {}),
        ...(options.cacheSafeParams?.modelId !== undefined
          ? { modelId: options.cacheSafeParams.modelId }
          : {}),
        ...(options.cacheSafeParams?.effortLevel !== undefined
          ? { effortLevel: options.cacheSafeParams.effortLevel }
          : {}),
        ...(options.cacheSafeParams?.toolRegistry !== undefined
          ? { toolRegistry: options.cacheSafeParams.toolRegistry }
          : {}),
        ...(options.cacheSafeParams?.skillsIndexBlock !== undefined
          ? { skillsIndexBlock: options.cacheSafeParams.skillsIndexBlock }
          : {}),
        ...(options.cacheSafeParams?.spaceContextBlock !== undefined
          ? { spaceContextBlock: options.cacheSafeParams.spaceContextBlock }
          : {}),
      },
    );

    const durationMs = Date.now() - startMs;
    options.eventBus?.emit({
      type: "subagent.completed",
      sessionId: options.parentSessionId,
      childSessionId,
      ok: true,
      summary: turnResult.text.slice(0, 500),
      timestamp: Date.now(),
    });

    return {
      childSessionId,
      parentSessionId: options.parentSessionId,
      role,
      ok: true,
      isForkChild: true,
      text: turnResult.text,
      messages: turnResult.messages,
      steps: turnResult.steps,
      usage: turnResult.usage,
      permissionCeiling: effectiveCeiling,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const errorMessage = err instanceof Error ? err.message : String(err);

    options.eventBus?.emit({
      type: "subagent.completed",
      sessionId: options.parentSessionId,
      childSessionId,
      ok: false,
      summary: errorMessage,
      timestamp: Date.now(),
    });

    return {
      childSessionId,
      parentSessionId: options.parentSessionId,
      role,
      ok: false,
      isForkChild: true,
      text: "",
      messages: buildForkedMessages(options.parentMessages, options.forkPrompt),
      steps: 0,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      permissionCeiling: effectiveCeiling,
      durationMs,
      error: errorMessage,
    };
  }
}

export interface ForkAgentConfig {
  engine: Pick<AgentEngine, "runTurn">;
  eventBus?: EventBus;
  defaultPermissionCeiling?: PermissionDecision;
}

/**
 * Class wrapper around {@link forkSubagent} for stateful orchestration setups.
 */
export class ForkAgent {
  private readonly engine: Pick<AgentEngine, "runTurn">;
  private readonly eventBus?: EventBus;
  private readonly defaultPermissionCeiling: PermissionDecision;

  constructor(config: ForkAgentConfig) {
    this.engine = config.engine;
    this.eventBus = config.eventBus;
    this.defaultPermissionCeiling = config.defaultPermissionCeiling ?? "ask";
  }

  async fork(
    options: Omit<ForkSubagentOptions, "engine" | "eventBus"> & {
      eventBus?: EventBus;
    },
  ): Promise<ForkSubagentResult> {
    return forkSubagent({
      ...options,
      engine: this.engine,
      eventBus: options.eventBus ?? this.eventBus,
      parentPermissionCeiling:
        options.parentPermissionCeiling ?? this.defaultPermissionCeiling,
    });
  }
}

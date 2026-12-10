import type { PermissionDecision, SessionId, ToolCallId, TurnId } from "@harness/core";

export interface PreToolCallContext {
  sessionId: SessionId;
  turnId: TurnId;
  toolCallId: ToolCallId;
  toolName: string;
  args: Record<string, unknown>;
}

export interface PreToolCallHookResult {
  args?: Record<string, unknown>;
  block?: boolean;
  reason?: string;
}

export interface PreToolCallOutcome {
  blocked: boolean;
  reason?: string;
  args: Record<string, unknown>;
}

export interface PostToolCallContext {
  sessionId: SessionId;
  turnId: TurnId;
  toolCallId: ToolCallId;
  toolName: string;
  args: Record<string, unknown>;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface PermissionAskContext {
  sessionId: SessionId;
  toolName: string;
  args: Record<string, unknown>;
  currentDecision: PermissionDecision;
}

export interface PermissionAskHookResult {
  decision?: PermissionDecision;
  reason?: string;
}

export interface PermissionAskOutcome {
  decision: PermissionDecision;
  reason?: string;
}

export interface SessionCompactingContext {
  sessionId: SessionId;
  messageCount: number;
  tokensBefore?: number;
}

export interface SessionCompactingHookResult {
  additionalContext?: string;
}

export interface SessionCompactingOutcome {
  additionalContext?: string;
}

export interface ChatParamsContext {
  sessionId: SessionId;
  model: string;
  temperature?: number;
  maxTokens?: number;
  extra?: Record<string, unknown>;
}

export interface ChatParamsHookResult {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  extra?: Record<string, unknown>;
}

export interface ChatParamsOutcome {
  model: string;
  temperature?: number;
  maxTokens?: number;
  extra?: Record<string, unknown>;
}

/** Lifecycle hooks supported by TypeScript Harness plugins. */
export interface PluginHooks {
  pre_tool_call?: (
    ctx: PreToolCallContext,
  ) => Promise<PreToolCallHookResult | void> | PreToolCallHookResult | void;
  post_tool_call?: (ctx: PostToolCallContext) => Promise<void> | void;
  "permission.ask"?: (
    ctx: PermissionAskContext,
  ) => Promise<PermissionAskHookResult | void> | PermissionAskHookResult | void;
  "session.compacting"?: (
    ctx: SessionCompactingContext,
  ) =>
    | Promise<SessionCompactingHookResult | void>
    | SessionCompactingHookResult
    | void;
  "chat.params"?: (
    ctx: ChatParamsContext,
  ) => Promise<ChatParamsHookResult | void> | ChatParamsHookResult | void;
}

/** Contract implemented by a TypeScript plugin registered in {@link PluginHost}. */
export interface HarnessPlugin {
  name: string;
  version?: string;
  hooks: PluginHooks;
}

function isHarnessPlugin(value: unknown): value is HarnessPlugin {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    candidate.name.trim().length > 0 &&
    typeof candidate.hooks === "object" &&
    candidate.hooks !== null
  );
}

/**
 * Loads TypeScript plugins and executes lifecycle hooks in registration order.
 */
export class PluginHost {
  private readonly plugins = new Map<string, HarnessPlugin>();

  registerPlugin(plugin: HarnessPlugin): void {
    const name = plugin.name.trim();
    if (!name) {
      throw new Error("Plugin name must be a non-empty string");
    }
    this.plugins.set(name, plugin);
  }

  unregisterPlugin(name: string): boolean {
    return this.plugins.delete(name);
  }

  listPlugins(): readonly HarnessPlugin[] {
    return Array.from(this.plugins.values());
  }

  /**
   * Dynamically imports a TypeScript/JavaScript plugin module and registers it.
   * Accepts either `export default plugin` or `export const plugin = ...`.
   */
  async loadPlugin(modulePath: string): Promise<HarnessPlugin> {
    const mod = (await import(modulePath)) as Record<string, unknown>;
    const candidate = mod.default ?? mod.plugin;
    if (!isHarnessPlugin(candidate)) {
      throw new Error(
        `Module "${modulePath}" does not export a valid HarnessPlugin`,
      );
    }
    this.registerPlugin(candidate);
    return candidate;
  }

  async runPreToolCall(ctx: PreToolCallContext): Promise<PreToolCallOutcome> {
    let currentArgs: Record<string, unknown> = { ...ctx.args };

    for (const plugin of this.plugins.values()) {
      const hook = plugin.hooks.pre_tool_call;
      if (!hook) {
        continue;
      }
      const res = await hook({ ...ctx, args: currentArgs });
      if (!res) {
        continue;
      }
      if (res.args) {
        currentArgs = { ...res.args };
      }
      if (res.block) {
        return {
          blocked: true,
          reason: res.reason ?? `Blocked by plugin "${plugin.name}"`,
          args: currentArgs,
        };
      }
    }

    return {
      blocked: false,
      args: currentArgs,
    };
  }

  async runPostToolCall(ctx: PostToolCallContext): Promise<void> {
    for (const plugin of this.plugins.values()) {
      const hook = plugin.hooks.post_tool_call;
      if (!hook) {
        continue;
      }
      await hook(ctx);
    }
  }

  async runPermissionAsk(
    ctx: PermissionAskContext,
  ): Promise<PermissionAskOutcome> {
    let decision: PermissionDecision = ctx.currentDecision;
    let reason: string | undefined;

    // Monotonic deny: once denied, plugins cannot relax back to "ask" or "allow"
    if (decision === "deny") {
      return { decision: "deny" };
    }

    for (const plugin of this.plugins.values()) {
      const hook = plugin.hooks["permission.ask"];
      if (!hook) {
        continue;
      }
      const res = await hook({ ...ctx, currentDecision: decision });
      if (!res) {
        continue;
      }
      if (res.reason !== undefined) {
        reason = res.reason;
      }
      if (res.decision === "deny") {
        return { decision: "deny", reason };
      }
      if (res.decision) {
        decision = res.decision;
      }
    }

    return { decision, reason };
  }

  async runSessionCompacting(
    ctx: SessionCompactingContext,
  ): Promise<SessionCompactingOutcome> {
    const parts: string[] = [];

    for (const plugin of this.plugins.values()) {
      const hook = plugin.hooks["session.compacting"];
      if (!hook) {
        continue;
      }
      const res = await hook(ctx);
      if (res?.additionalContext && res.additionalContext.trim().length > 0) {
        parts.push(res.additionalContext);
      }
    }

    return {
      additionalContext: parts.length > 0 ? parts.join("\n\n") : undefined,
    };
  }

  async runChatParams(ctx: ChatParamsContext): Promise<ChatParamsOutcome> {
    let model = ctx.model;
    let temperature = ctx.temperature;
    let maxTokens = ctx.maxTokens;
    let extra: Record<string, unknown> | undefined = ctx.extra
      ? { ...ctx.extra }
      : undefined;

    for (const plugin of this.plugins.values()) {
      const hook = plugin.hooks["chat.params"];
      if (!hook) {
        continue;
      }
      const res = await hook({
        ...ctx,
        model,
        temperature,
        maxTokens,
        extra,
      });
      if (!res) {
        continue;
      }
      if (res.model !== undefined) {
        model = res.model;
      }
      if (res.temperature !== undefined) {
        temperature = res.temperature;
      }
      if (res.maxTokens !== undefined) {
        maxTokens = res.maxTokens;
      }
      if (res.extra) {
        extra = { ...(extra ?? {}), ...res.extra };
      }
    }

    return { model, temperature, maxTokens, extra };
  }
}

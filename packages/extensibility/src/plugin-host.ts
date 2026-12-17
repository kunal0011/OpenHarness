import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { PermissionDecision, SessionId, ToolCallId, TurnId } from "@harness/core";
import { isDangerousInjectionEnvKey, isSecretEnvKey } from "@harness/sandbox";
import {
  LspServerConfigSchema,
  type LspServerConfig,
  type OrgMarketplacePolicy,
  type PluginScope,
  type SidecarConfig,
  type UserConfigOption,
} from "./schemas";
import type { MarketplaceManager } from "./marketplace-manager";
import type { McpManager, McpServerConfig } from "./mcp-manager";
import type { McpbLoader } from "./mcpb-loader";
import { loadPluginManifestFromDir } from "./reconciler";
import { isPluginBlockedByPolicy, WorkspaceTrustStore } from "./trust-policy";
import type { TokenVault } from "./token-vault";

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

export interface RoutedUserConfigResult {
  nonSensitive: Record<string, unknown>;
  storedSecretKeys: string[];
}

/**
 * Validates plugin `userConfig` values against `schema`, stores `sensitive: true`
 * entries strictly inside {@link TokenVault} (`plugin:<pluginId>`), and returns only
 * non-sensitive values.
 */
export function routePluginUserConfig(
  pluginId: string,
  schema: Record<string, UserConfigOption>,
  values: Record<string, unknown>,
  tokenVault: TokenVault,
): RoutedUserConfigResult {
  const nonSensitive: Record<string, unknown> = {};
  const storedSecretKeys: string[] = [];

  for (const [key, option] of Object.entries(schema)) {
    const val = values[key] !== undefined ? values[key] : option.default;

    if (val === undefined || val === null || val === "") {
      if (option.required) {
        throw new Error(
          `Missing required userConfig field '${key}' for plugin '${pluginId}'`,
        );
      }
      continue;
    }

    if (
      (option.type === "string" ||
        option.type === "file" ||
        option.type === "directory") &&
      typeof val !== "string"
    ) {
      throw new Error(
        `Invalid userConfig '${key}' for plugin '${pluginId}': expected string`,
      );
    }
    if (option.type === "number" && typeof val !== "number") {
      throw new Error(
        `Invalid userConfig '${key}' for plugin '${pluginId}': expected number`,
      );
    }
    if (option.type === "boolean" && typeof val !== "boolean") {
      throw new Error(
        `Invalid userConfig '${key}' for plugin '${pluginId}': expected boolean`,
      );
    }
    if (option.enum && !option.enum.includes(val as string | number)) {
      throw new Error(
        `Invalid userConfig '${key}' for plugin '${pluginId}': expected one of ${option.enum.join(", ")}`,
      );
    }
    if (option.pattern && typeof val === "string") {
      if (!new RegExp(option.pattern).test(val)) {
        throw new Error(
          `Invalid userConfig '${key}' for plugin '${pluginId}': failed pattern '${option.pattern}'`,
        );
      }
    }

    if (option.sensitive) {
      tokenVault.storeToken({
        connectorId: `plugin:${pluginId}`,
        userId: key,
        accessToken: String(val),
      });
      storedSecretKeys.push(key);
    } else {
      nonSensitive[key] = val;
    }
  }

  return { nonSensitive, storedSecretKeys };
}

export interface LoadPluginOptions {
  /** Register the loaded plugin in this PluginHost (default: true). */
  register?: boolean;
  /**
   * Run the plugin inside an isolated subprocess/Worker sandbox (default: true).
   * Raw host `import()` is ONLY used when BOTH `sandbox === false` and `trusted === true`.
   */
  sandbox?: boolean;
  /** Explicit trust assertion required alongside `sandbox: false` to allow in-process import. */
  trusted?: boolean;
  /** Working directory for the sandboxed plugin subprocess. */
  cwd?: string;
  /** Explicit non-sensitive environment variables passed into the sandboxed plugin. */
  env?: Record<string, string>;
  /** Timeout in ms waiting for plugin initialization (default: 10000). */
  loadTimeoutMs?: number;
  /** Timeout in ms per hook invocation inside the sandbox (default: 5000). */
  hookTimeoutMs?: number;
  /** Workspace directory checked when `requireWorkspaceTrust` or `trustStore` is provided. */
  workspaceDir?: string;
  /** Optional WorkspaceTrustStore used to gate workspace plugin execution. */
  trustStore?: WorkspaceTrustStore;
  /** Fail closed if workspace is not trusted for plugins. */
  requireWorkspaceTrust?: boolean;
}

export interface DiscoveredPluginCommand {
  pluginId: string;
  name: string;
  filePath: string;
  content: string;
}

export interface DiscoveredPluginRule {
  pluginId: string;
  name: string;
  filePath: string;
  content: string;
}

export interface DiscoveredPluginLspServer {
  pluginId: string;
  name: string;
  config: LspServerConfig;
}

export interface DiscoveredPluginSidecar {
  pluginId: string;
  name: string;
  config: SidecarConfig;
}

export interface RegisteredPluginAssets {
  pluginId: string;
  installPath: string;
  skillsDir?: string;
  commands: DiscoveredPluginCommand[];
  rules: DiscoveredPluginRule[];
  lspServers: DiscoveredPluginLspServer[];
  sidecars: DiscoveredPluginSidecar[];
  mcpServerConfigs: McpServerConfig[];
}

const SAFE_SANDBOX_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "USER",
  "LOGNAME",
  "SHELL",
]);

function buildSanitizedPluginEnv(
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_SANDBOX_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string" && !isSecretEnvKey(key) && !isDangerousInjectionEnvKey(key)) {
      env[key] = val;
    }
  }
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (
        typeof val === "string" &&
        !isSecretEnvKey(key) &&
        !isDangerousInjectionEnvKey(key)
      ) {
        env[key] = val;
      }
    }
  }
  env.HARNESS_PLUGIN_SANDBOX = "1";
  return env;
}

function resolveBunExecutable(): string | null {
  const execName = basename(process.execPath).toLowerCase();
  if (execName === "bun" || execName === "bun.exe") {
    return process.execPath;
  }
  return Bun.which("bun");
}

const PLUGIN_SANDBOX_SUBPROCESS_SCRIPT = `
const rpcWrite = process.stdout.write.bind(process.stdout);
const sendRpc = (msg) => {
  rpcWrite(JSON.stringify(msg) + "\\n");
};
// Redirect plugin console output away from JSON-RPC stdout
console.log = (...args) => process.stderr.write(args.map(String).join(" ") + "\\n");
console.info = (...args) => process.stderr.write(args.map(String).join(" ") + "\\n");
console.warn = (...args) => process.stderr.write(args.map(String).join(" ") + "\\n");

const modPath = process.argv[1];
try {
  const mod = await import(modPath);
  const candidate = mod.default ?? mod.plugin;
  if (
    !candidate ||
    typeof candidate !== "object" ||
    typeof candidate.name !== "string" ||
    !candidate.name.trim() ||
    !candidate.hooks ||
    typeof candidate.hooks !== "object"
  ) {
    sendRpc({ type: "init_error", error: "Module does not export a valid HarnessPlugin" });
    process.exit(1);
  }
  const hookNames = Object.keys(candidate.hooks).filter(
    (k) => typeof candidate.hooks[k] === "function",
  );
  sendRpc({
    type: "init",
    name: candidate.name.trim(),
    version: typeof candidate.version === "string" ? candidate.version : undefined,
    hookNames,
  });

  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split("\\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let req;
      try {
        req = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (req.type === "shutdown") {
        process.exit(0);
      }
      if (req.type === "invoke" && typeof req.hookName === "string") {
        const fn = candidate.hooks[req.hookName];
        if (typeof fn !== "function") {
          sendRpc({ type: "result", id: req.id, result: undefined });
          continue;
        }
        try {
          const result = await fn(req.ctx);
          sendRpc({ type: "result", id: req.id, result });
        } catch (err) {
          sendRpc({
            type: "error",
            id: req.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }
} catch (err) {
  sendRpc({
    type: "init_error",
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
}
`;

const PLUGIN_SANDBOX_WORKER_SCRIPT = `
self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "init") {
    try {
      const mod = await import(msg.modulePath);
      const candidate = mod.default ?? mod.plugin;
      if (
        !candidate ||
        typeof candidate !== "object" ||
        typeof candidate.name !== "string" ||
        !candidate.name.trim() ||
        !candidate.hooks ||
        typeof candidate.hooks !== "object"
      ) {
        self.postMessage({ type: "init_error", error: "Module does not export a valid HarnessPlugin" });
        return;
      }
      self.__plugin = candidate;
      const hookNames = Object.keys(candidate.hooks).filter(
        (k) => typeof candidate.hooks[k] === "function",
      );
      self.postMessage({
        type: "init",
        name: candidate.name.trim(),
        version: typeof candidate.version === "string" ? candidate.version : undefined,
        hookNames,
      });
    } catch (err) {
      self.postMessage({
        type: "init_error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }
  if (msg.type === "invoke" && typeof msg.hookName === "string") {
    const candidate = self.__plugin;
    const fn = candidate?.hooks?.[msg.hookName];
    if (typeof fn !== "function") {
      self.postMessage({ type: "result", id: msg.id, result: undefined });
      return;
    }
    try {
      const result = await fn(msg.ctx);
      self.postMessage({ type: "result", id: msg.id, result });
    } catch (err) {
      self.postMessage({
        type: "error",
        id: msg.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
};
`;

interface PendingSandboxInvoke {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

async function loadPluginInSubprocess(
  modulePath: string,
  bunExec: string,
  options: LoadPluginOptions,
): Promise<{ plugin: HarnessPlugin; dispose: () => void }> {
  const absPath = resolve(modulePath);
  const loadTimeoutMs = Math.max(250, options.loadTimeoutMs ?? 10_000);
  const hookTimeoutMs = Math.max(100, options.hookTimeoutMs ?? 5_000);
  const proc = Bun.spawn(
    [bunExec, "-e", PLUGIN_SANDBOX_SUBPROCESS_SCRIPT, absPath],
    {
      cwd: options.cwd ?? dirname(absPath),
      env: buildSanitizedPluginEnv(options.env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  (proc as { unref?: () => void }).unref?.();

  let disposed = false;
  let nextCallId = 1;
  const pendingCalls = new Map<number, PendingSandboxInvoke>();
  const stderrChunks: string[] = [];

  const failAll = (err: Error) => {
    for (const [id, pending] of pendingCalls.entries()) {
      clearTimeout(pending.timer);
      pendingCalls.delete(id);
      pending.reject(err);
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    failAll(new Error(`Sandboxed plugin "${absPath}" was disposed`));
    try {
      if (proc.stdin && typeof proc.stdin !== "number") {
        proc.stdin.write(JSON.stringify({ type: "shutdown" }) + "\n");
        proc.stdin.end();
      }
    } catch {
      // Ignore
    }
    try {
      proc.kill();
    } catch {
      // Ignore
    }
  };

  if (proc.stderr && typeof proc.stderr !== "number") {
    void (async () => {
      const dec = new TextDecoder();
      try {
        for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
          if (stderrChunks.length < 32) {
            stderrChunks.push(dec.decode(chunk, { stream: true }));
          }
        }
      } catch {
        // Ignore
      }
    })();
  }

  const stdout = proc.stdout;
  if (!stdout || typeof stdout === "number") {
    dispose();
    throw new Error(`Failed to open sandbox stdout for plugin "${absPath}"`);
  }

  let initResolved = false;
  let resolveInit!: (meta: {
    name: string;
    version?: string;
    hookNames: string[];
  }) => void;
  let rejectInit!: (err: Error) => void;
  const initPromise = new Promise<{
    name: string;
    version?: string;
    hookNames: string[];
  }>((res, rej) => {
    resolveInit = res;
    rejectInit = rej;
  });

  const initTimer = setTimeout(() => {
    if (!initResolved) {
      initResolved = true;
      dispose();
      rejectInit(
        new Error(
          `Sandboxed plugin "${absPath}" timed out during load after ${loadTimeoutMs}ms`,
        ),
      );
    }
  }, loadTimeoutMs);
  (initTimer as { unref?: () => void }).unref?.();

  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of stdout as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(trimmed) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (msg.type === "init" && !initResolved) {
            initResolved = true;
            clearTimeout(initTimer);
            resolveInit({
              name: String(msg.name ?? ""),
              version: typeof msg.version === "string" ? msg.version : undefined,
              hookNames: Array.isArray(msg.hookNames)
                ? msg.hookNames.filter((h): h is string => typeof h === "string")
                : [],
            });
          } else if (msg.type === "init_error" && !initResolved) {
            initResolved = true;
            clearTimeout(initTimer);
            rejectInit(
              new Error(
                typeof msg.error === "string"
                  ? msg.error
                  : `Failed to load sandboxed plugin "${absPath}"`,
              ),
            );
          } else if (
            (msg.type === "result" || msg.type === "error") &&
            typeof msg.id === "number"
          ) {
            const pending = pendingCalls.get(msg.id);
            if (!pending) continue;
            pendingCalls.delete(msg.id);
            clearTimeout(pending.timer);
            if (msg.type === "error") {
              pending.reject(
                new Error(
                  typeof msg.error === "string" ? msg.error : "Plugin hook failed",
                ),
              );
            } else {
              pending.resolve(msg.result);
            }
          }
        }
      }
    } catch (err) {
      if (!initResolved) {
        initResolved = true;
        clearTimeout(initTimer);
        rejectInit(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      if (!initResolved) {
        initResolved = true;
        clearTimeout(initTimer);
        const stderrTail = stderrChunks.join("").trim();
        rejectInit(
          new Error(
            `Sandboxed plugin "${absPath}" exited before initialization${stderrTail ? `: ${stderrTail}` : ""}`,
          ),
        );
      }
      failAll(new Error(`Sandboxed plugin "${absPath}" exited unexpectedly`));
    }
  })();

  const meta = await initPromise;
  const invokeHook = <T>(hookName: keyof PluginHooks, ctx: unknown): Promise<T> => {
    if (disposed) {
      return Promise.reject(
        new Error(`Sandboxed plugin "${meta.name}" is disposed`),
      );
    }
    const stdin = proc.stdin;
    if (!stdin || typeof stdin === "number") {
      return Promise.reject(
        new Error(`Sandboxed plugin "${meta.name}" stdin is unavailable`),
      );
    }
    const id = nextCallId++;
    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        pendingCalls.delete(id);
        rejectCall(
          new Error(
            `Plugin "${meta.name}" hook "${String(hookName)}" timed out after ${hookTimeoutMs}ms`,
          ),
        );
      }, hookTimeoutMs);
      (timer as { unref?: () => void }).unref?.();
      pendingCalls.set(id, {
        resolve: (v) => resolveCall(v as T),
        reject: rejectCall,
        timer,
      });
      try {
        stdin.write(JSON.stringify({ type: "invoke", id, hookName, ctx }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        pendingCalls.delete(id);
        rejectCall(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const hooks: PluginHooks = {};
  for (const hookName of meta.hookNames) {
    if (hookName === "pre_tool_call") {
      hooks.pre_tool_call = (ctx) => invokeHook("pre_tool_call", ctx);
    } else if (hookName === "post_tool_call") {
      hooks.post_tool_call = (ctx) => invokeHook("post_tool_call", ctx);
    } else if (hookName === "permission.ask") {
      hooks["permission.ask"] = (ctx) => invokeHook("permission.ask", ctx);
    } else if (hookName === "session.compacting") {
      hooks["session.compacting"] = (ctx) =>
        invokeHook("session.compacting", ctx);
    } else if (hookName === "chat.params") {
      hooks["chat.params"] = (ctx) => invokeHook("chat.params", ctx);
    }
  }

  return {
    plugin: {
      name: meta.name,
      ...(meta.version ? { version: meta.version } : {}),
      hooks,
    },
    dispose,
  };
}

async function loadPluginInWorker(
  modulePath: string,
  options: LoadPluginOptions,
): Promise<{ plugin: HarnessPlugin; dispose: () => void }> {
  const absPath = resolve(modulePath);
  const loadTimeoutMs = Math.max(250, options.loadTimeoutMs ?? 10_000);
  const hookTimeoutMs = Math.max(100, options.hookTimeoutMs ?? 5_000);
  const blobUrl = URL.createObjectURL(
    new Blob([PLUGIN_SANDBOX_WORKER_SCRIPT], { type: "application/typescript" }),
  );
  const worker = new Worker(blobUrl, { type: "module" });
  URL.revokeObjectURL(blobUrl);

  let disposed = false;
  let nextCallId = 1;
  const pendingCalls = new Map<number, PendingSandboxInvoke>();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const [id, pending] of pendingCalls.entries()) {
      clearTimeout(pending.timer);
      pendingCalls.delete(id);
      pending.reject(new Error(`Worker plugin "${absPath}" was disposed`));
    }
    try {
      worker.terminate();
    } catch {
      // Ignore
    }
  };

  const meta = await new Promise<{
    name: string;
    version?: string;
    hookNames: string[];
  }>((resolveInit, rejectInit) => {
    const timer = setTimeout(() => {
      dispose();
      rejectInit(
        new Error(
          `Worker plugin "${absPath}" timed out during load after ${loadTimeoutMs}ms`,
        ),
      );
    }, loadTimeoutMs);
    (timer as { unref?: () => void }).unref?.();

    worker.onmessage = (event) => {
      const msg = event.data as Record<string, unknown>;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "init") {
        clearTimeout(timer);
        resolveInit({
          name: String(msg.name ?? ""),
          version: typeof msg.version === "string" ? msg.version : undefined,
          hookNames: Array.isArray(msg.hookNames)
            ? msg.hookNames.filter((h): h is string => typeof h === "string")
            : [],
        });
      } else if (msg.type === "init_error") {
        clearTimeout(timer);
        dispose();
        rejectInit(
          new Error(
            typeof msg.error === "string" ? msg.error : "Worker plugin init failed",
          ),
        );
      } else if (
        (msg.type === "result" || msg.type === "error") &&
        typeof msg.id === "number"
      ) {
        const pending = pendingCalls.get(msg.id);
        if (!pending) return;
        pendingCalls.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.type === "error") {
          pending.reject(
            new Error(
              typeof msg.error === "string" ? msg.error : "Plugin hook failed",
            ),
          );
        } else {
          pending.resolve(msg.result);
        }
      }
    };

    worker.onerror = (err) => {
      clearTimeout(timer);
      dispose();
      rejectInit(
        new Error(err instanceof Error ? err.message : String(err.message ?? err)),
      );
    };

    worker.postMessage({ type: "init", modulePath: absPath });
  });

  const invokeHook = <T>(hookName: keyof PluginHooks, ctx: unknown): Promise<T> => {
    if (disposed) {
      return Promise.reject(
        new Error(`Worker plugin "${meta.name}" is disposed`),
      );
    }
    const id = nextCallId++;
    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        pendingCalls.delete(id);
        rejectCall(
          new Error(
            `Plugin "${meta.name}" hook "${String(hookName)}" timed out after ${hookTimeoutMs}ms`,
          ),
        );
      }, hookTimeoutMs);
      (timer as { unref?: () => void }).unref?.();
      pendingCalls.set(id, {
        resolve: (v) => resolveCall(v as T),
        reject: rejectCall,
        timer,
      });
      worker.postMessage({ type: "invoke", id, hookName, ctx });
    });
  };

  const hooks: PluginHooks = {};
  for (const hookName of meta.hookNames) {
    if (hookName === "pre_tool_call") {
      hooks.pre_tool_call = (ctx) => invokeHook("pre_tool_call", ctx);
    } else if (hookName === "post_tool_call") {
      hooks.post_tool_call = (ctx) => invokeHook("post_tool_call", ctx);
    } else if (hookName === "permission.ask") {
      hooks["permission.ask"] = (ctx) => invokeHook("permission.ask", ctx);
    } else if (hookName === "session.compacting") {
      hooks["session.compacting"] = (ctx) =>
        invokeHook("session.compacting", ctx);
    } else if (hookName === "chat.params") {
      hooks["chat.params"] = (ctx) => invokeHook("chat.params", ctx);
    }
  }

  return {
    plugin: {
      name: meta.name,
      ...(meta.version ? { version: meta.version } : {}),
      hooks,
    },
    dispose,
  };
}

/**
 * Loads TypeScript plugins and executes lifecycle hooks in registration order.
 */
export class PluginHost {
  private readonly plugins = new Map<string, HarnessPlugin>();
  private readonly bundlePlugins = new Map<string, Set<string>>();
  private readonly sandboxHandles = new Map<
    string,
    { plugin: HarnessPlugin; dispose: () => void }
  >();
  private readonly pluginAssets = new Map<string, RegisteredPluginAssets>();

  registerPlugin(plugin: HarnessPlugin): void {
    const name = plugin.name.trim();
    if (!name) {
      throw new Error("Plugin name must be a non-empty string");
    }
    const existingHandle = this.sandboxHandles.get(name);
    if (existingHandle && existingHandle.plugin !== plugin) {
      this.sandboxHandles.delete(name);
      existingHandle.dispose();
    }
    this.plugins.set(name, plugin);
  }

  unregisterPlugin(name: string): boolean {
    const deleted = this.plugins.delete(name);
    const handle = this.sandboxHandles.get(name);
    if (handle) {
      this.sandboxHandles.delete(name);
      handle.dispose();
    }
    if (deleted) {
      for (const [bundleId, names] of this.bundlePlugins.entries()) {
        names.delete(name);
        if (names.size === 0) {
          this.bundlePlugins.delete(bundleId);
        }
      }
    }
    return deleted;
  }

  registerPluginAssets(assets: RegisteredPluginAssets): void {
    this.pluginAssets.set(assets.pluginId, assets);
  }

  getPluginAssets(pluginId?: string): RegisteredPluginAssets[] {
    if (pluginId !== undefined) {
      const entry = this.pluginAssets.get(pluginId);
      return entry ? [entry] : [];
    }
    return Array.from(this.pluginAssets.values());
  }

  listPluginCommands(): DiscoveredPluginCommand[] {
    const out: DiscoveredPluginCommand[] = [];
    for (const entry of this.pluginAssets.values()) {
      out.push(...entry.commands);
    }
    return out;
  }

  listPluginRules(): DiscoveredPluginRule[] {
    const out: DiscoveredPluginRule[] = [];
    for (const entry of this.pluginAssets.values()) {
      out.push(...entry.rules);
    }
    return out;
  }

  listPluginLspServers(): DiscoveredPluginLspServer[] {
    const out: DiscoveredPluginLspServer[] = [];
    for (const entry of this.pluginAssets.values()) {
      out.push(...entry.lspServers);
    }
    return out;
  }

  listPluginSidecars(): DiscoveredPluginSidecar[] {
    const out: DiscoveredPluginSidecar[] = [];
    for (const entry of this.pluginAssets.values()) {
      out.push(...entry.sidecars);
    }
    return out;
  }

  listPluginMcpServers(): McpServerConfig[] {
    const out: McpServerConfig[] = [];
    for (const entry of this.pluginAssets.values()) {
      out.push(...entry.mcpServerConfigs);
    }
    return out;
  }

  /**
   * Atomically replaces all plugins previously registered under `bundleId`.
   * Validates the incoming bundle before pruning previous entries.
   */
  registerPluginBundle(bundleId: string, plugins: HarnessPlugin[]): void {
    const trimmedBundleId = bundleId.trim();
    if (!trimmedBundleId) {
      throw new Error("Bundle ID must be a non-empty string");
    }

    const validatedNames: string[] = [];
    for (const plugin of plugins) {
      if (!isHarnessPlugin(plugin)) {
        throw new Error(
          `Bundle "${trimmedBundleId}" contains an invalid HarnessPlugin`,
        );
      }
      validatedNames.push(plugin.name.trim());
    }

    const incomingSet = new Set(plugins);
    const oldNames = this.bundlePlugins.get(trimmedBundleId);
    if (oldNames) {
      for (const name of Array.from(oldNames)) {
        const existing = this.plugins.get(name);
        if (existing && !incomingSet.has(existing)) {
          const handle = this.sandboxHandles.get(name);
          if (handle && handle.plugin === existing) {
            this.sandboxHandles.delete(name);
            handle.dispose();
          }
        }
        this.plugins.delete(name);
      }
      this.bundlePlugins.delete(trimmedBundleId);
    }

    const registeredSet = new Set<string>();
    for (let i = 0; i < plugins.length; i++) {
      const plugin = plugins[i]!;
      const name = validatedNames[i]!;
      this.registerPlugin(plugin);
      registeredSet.add(name);
    }
    if (registeredSet.size > 0) {
      this.bundlePlugins.set(trimmedBundleId, registeredSet);
    }
  }

  /** Unregisters all plugins belonging to `bundleId` and returns the count removed. */
  prunePluginBundle(bundleId: string): number {
    this.pluginAssets.delete(bundleId);
    const names = this.bundlePlugins.get(bundleId);
    if (!names) {
      return 0;
    }
    let removed = 0;
    for (const name of Array.from(names)) {
      const existing = this.plugins.get(name);
      const handle = this.sandboxHandles.get(name);
      if (handle && (!existing || handle.plugin === existing)) {
        this.sandboxHandles.delete(name);
        handle.dispose();
      }
      if (this.plugins.delete(name)) {
        removed += 1;
      }
    }
    this.bundlePlugins.delete(bundleId);
    return removed;
  }

  /** Clears all plugins registered through {@link registerPluginBundle}. */
  clearRegisteredPluginHooks(): void {
    this.pluginAssets.clear();
    for (const bundleId of Array.from(this.bundlePlugins.keys())) {
      this.prunePluginBundle(bundleId);
    }
  }

  /** Terminates any active plugin sandbox subprocesses/workers and clears hooks. */
  dispose(): void {
    for (const handle of this.sandboxHandles.values()) {
      handle.dispose();
    }
    this.sandboxHandles.clear();
    this.plugins.clear();
    this.bundlePlugins.clear();
    this.pluginAssets.clear();
  }

  /**
   * Discovers and loads workspace-local plugins under `<workspaceDir>/.harness/plugins`
   * (`.ts`/`.js`/`.mjs` files, `.mcpb`/`.dxt` archives, and manifest directories).
   * Fails closed unless `workspaceDir` is trusted in `trustStore` when
   * `requireWorkspaceTrust !== false`.
   */
  async loadWorkspacePlugins(
    workspaceDir: string,
    options: LoadWorkspacePluginsOptions = {},
  ): Promise<LoadInstalledPluginsResult> {
    return loadWorkspacePlugins(workspaceDir, {
      ...options,
      pluginHost: this,
    });
  }

  listPlugins(): readonly HarnessPlugin[] {
    return Array.from(this.plugins.values());
  }

  /**
   * Loads a TypeScript/JavaScript plugin module and optionally registers it.
   * Defaults to an isolated subprocess/Worker sandbox with timeout and sanitized
   * env; raw host `import()` requires explicit `sandbox: false` AND `trusted: true`.
   */
  async loadPlugin(
    modulePath: string,
    options: LoadPluginOptions = {},
  ): Promise<HarnessPlugin> {
    if (
      (options.requireWorkspaceTrust || options.trustStore) &&
      options.workspaceDir
    ) {
      const trustStore = options.trustStore ?? new WorkspaceTrustStore();
      if (!trustStore.isWorkspaceTrusted(options.workspaceDir, "plugins")) {
        throw new Error(
          `Workspace "${options.workspaceDir}" is not trusted; refusing to load plugin "${modulePath}"`,
        );
      }
    }

    const useSandbox = !(options.sandbox === false && options.trusted === true);
    let loadedPlugin: HarnessPlugin;
    let disposer: (() => void) | undefined;

    if (useSandbox) {
      const bunExec = resolveBunExecutable();
      const loaded = bunExec
        ? await loadPluginInSubprocess(modulePath, bunExec, options)
        : await loadPluginInWorker(modulePath, options);
      loadedPlugin = loaded.plugin;
      disposer = loaded.dispose;
    } else {
      const mod = (await import(modulePath)) as Record<string, unknown>;
      const candidate = mod.default ?? mod.plugin;
      if (!isHarnessPlugin(candidate)) {
        throw new Error(
          `Module "${modulePath}" does not export a valid HarnessPlugin`,
        );
      }
      loadedPlugin = candidate;
    }

    if (disposer) {
      const pluginKey = loadedPlugin.name.trim();
      const prevHandle = this.sandboxHandles.get(pluginKey);
      if (prevHandle) {
        prevHandle.dispose();
      }
      this.sandboxHandles.set(pluginKey, { plugin: loadedPlugin, dispose: disposer });
    }

    if (options.register !== false) {
      this.registerPlugin(loadedPlugin);
    }
    return loadedPlugin;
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

export interface LoadInstalledPluginsOptions {
  pluginHost: PluginHost;
  marketplaceManager: MarketplaceManager;
  mcpbLoader?: McpbLoader;
  mcpManager?: McpManager;
  tokenVault?: TokenVault;
  trustPolicy?: OrgMarketplacePolicy;
  trustStore?: WorkspaceTrustStore;
  requireWorkspaceTrust?: boolean;
  sandboxPlugins?: boolean;
  trusted?: boolean;
  loadTimeoutMs?: number;
  hookTimeoutMs?: number;
  expectedMcpbSha256?: Record<string, string>;
  userConfigValuesByPlugin?: Record<string, Record<string, unknown>>;
  requireMcpbSignature?: boolean;
  scope?: PluginScope;
  projectPath?: string;
  onRegisterCommands?: (
    pluginId: string,
    commands: DiscoveredPluginCommand[],
  ) => Promise<void> | void;
  onRegisterRules?: (
    pluginId: string,
    rules: DiscoveredPluginRule[],
  ) => Promise<void> | void;
  onRegisterLspServers?: (
    pluginId: string,
    servers: Record<string, LspServerConfig>,
  ) => Promise<void> | void;
  onRegisterSidecars?: (
    pluginId: string,
    sidecars: SidecarConfig[],
  ) => Promise<void> | void;
  onPluginAssetsDiscovered?: (assets: {
    pluginId: string;
    installPath: string;
    skillsDir?: string;
    mcpServers?: Record<string, unknown>;
    mcpServerConfigs?: McpServerConfig[];
    commands?: DiscoveredPluginCommand[];
    rules?: DiscoveredPluginRule[];
    lspServers?: DiscoveredPluginLspServer[];
    sidecars?: DiscoveredPluginSidecar[];
  }) => Promise<void> | void;
}

export interface LoadWorkspacePluginsOptions {
  mcpbLoader?: McpbLoader;
  mcpManager?: McpManager;
  tokenVault?: TokenVault;
  trustStore?: WorkspaceTrustStore;
  requireWorkspaceTrust?: boolean;
  sandboxPlugins?: boolean;
  trusted?: boolean;
  loadTimeoutMs?: number;
  hookTimeoutMs?: number;
  expectedMcpbSha256?: Record<string, string>;
  userConfigValuesByPlugin?: Record<string, Record<string, unknown>>;
  requireMcpbSignature?: boolean;
  onRegisterCommands?: (
    pluginId: string,
    commands: DiscoveredPluginCommand[],
  ) => Promise<void> | void;
  onRegisterRules?: (
    pluginId: string,
    rules: DiscoveredPluginRule[],
  ) => Promise<void> | void;
  onRegisterLspServers?: (
    pluginId: string,
    servers: Record<string, LspServerConfig>,
  ) => Promise<void> | void;
  onRegisterSidecars?: (
    pluginId: string,
    sidecars: SidecarConfig[],
  ) => Promise<void> | void;
  onPluginAssetsDiscovered?: LoadInstalledPluginsOptions["onPluginAssetsDiscovered"];
}

export interface LoadWorkspacePluginsStandaloneOptions
  extends LoadWorkspacePluginsOptions {
  pluginHost: PluginHost;
}

export interface LoadInstalledPluginsResult {
  loaded: Array<{ pluginId: string; pluginNames: string[]; installPath: string }>;
  blocked: Array<{ pluginId: string; reason: string }>;
  errors: Array<{ pluginId: string; error: string }>;
  skillDirs: string[];
  mcpbLoaded: string[];
  mcpServerConfigs: McpServerConfig[];
  commands: DiscoveredPluginCommand[];
  rules: DiscoveredPluginRule[];
  lspServers: DiscoveredPluginLspServer[];
  sidecars: DiscoveredPluginSidecar[];
}

function resolveContainedPath(baseDir: string, candidate: string): string | null {
  const base = resolve(baseDir);
  const full = isAbsolute(candidate) ? resolve(candidate) : resolve(base, candidate);
  if (full !== base && !full.startsWith(`${base}${sep}`)) {
    return null;
  }
  if (existsSync(base) && existsSync(full)) {
    try {
      const realBase = realpathSync(base);
      const realFull = realpathSync(full);
      if (realFull !== realBase && !realFull.startsWith(`${realBase}${sep}`)) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return full;
}

function collectMarkdownFiles(
  installPath: string,
  spec: string | string[] | undefined,
  extensions: readonly string[] = [".md"],
): Array<{ name: string; filePath: string; content: string }> {
  if (!spec) return [];
  const rawPaths = Array.isArray(spec) ? spec : [spec];
  const collected: Array<{ name: string; filePath: string; content: string }> = [];
  const seen = new Set<string>();

  for (const rel of rawPaths) {
    const contained = resolveContainedPath(installPath, rel);
    if (!contained || !existsSync(contained)) continue;
    const st = statSync(contained);
    if (st.isFile()) {
      if (!seen.has(contained)) {
        seen.add(contained);
        const content = readFileSync(contained, "utf8");
        const base = basename(contained).replace(/\.[^.]+$/, "");
        collected.push({ name: base, filePath: contained, content });
      }
    } else if (st.isDirectory()) {
      const entries = readdirSync(contained, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!extensions.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
          continue;
        }
        const filePath = resolveContainedPath(installPath, join(contained, entry.name));
        if (!filePath || seen.has(filePath)) continue;
        seen.add(filePath);
        const content = readFileSync(filePath, "utf8");
        const base = entry.name.replace(/\.[^.]+$/, "");
        collected.push({ name: base, filePath, content });
      }
    }
  }

  return collected;
}

function resolveDeclaredLspServers(
  pluginId: string,
  installPath: string,
  rawLsp: unknown,
): DiscoveredPluginLspServer[] {
  if (!rawLsp) return [];
  const out: DiscoveredPluginLspServer[] = [];

  const parseRecord = (record: Record<string, unknown>) => {
    for (const [name, rawCfg] of Object.entries(record)) {
      const parsed = LspServerConfigSchema.safeParse(rawCfg);
      if (parsed.success) {
        out.push({ pluginId, name, config: parsed.data });
      }
    }
  };

  if (typeof rawLsp === "string" || Array.isArray(rawLsp)) {
    const paths = Array.isArray(rawLsp) ? rawLsp : [rawLsp];
    for (const p of paths) {
      if (typeof p !== "string") continue;
      const contained = resolveContainedPath(installPath, p);
      if (!contained || !existsSync(contained) || !statSync(contained).isFile()) {
        continue;
      }
      const parsedJson = JSON.parse(readFileSync(contained, "utf8")) as unknown;
      if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
        const obj = parsedJson as Record<string, unknown>;
        const inner =
          obj.lspServers && typeof obj.lspServers === "object" && !Array.isArray(obj.lspServers)
            ? (obj.lspServers as Record<string, unknown>)
            : obj;
        parseRecord(inner);
      }
    }
  } else if (typeof rawLsp === "object" && !Array.isArray(rawLsp)) {
    parseRecord(rawLsp as Record<string, unknown>);
  }

  return out;
}

function resolveDeclaredSidecars(
  pluginId: string,
  rawSidecars: unknown,
): DiscoveredPluginSidecar[] {
  if (!rawSidecars) return [];
  const out: DiscoveredPluginSidecar[] = [];
  if (Array.isArray(rawSidecars)) {
    for (const entry of rawSidecars) {
      if (entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string") {
        const cfg = entry as SidecarConfig;
        out.push({ pluginId, name: cfg.name, config: cfg });
      }
    }
  } else if (typeof rawSidecars === "object") {
    for (const [name, entry] of Object.entries(rawSidecars as Record<string, unknown>)) {
      if (entry && typeof entry === "object") {
        const cfg = entry as SidecarConfig;
        out.push({ pluginId, name: cfg.name ?? name, config: cfg });
      }
    }
  }
  return out;
}

function readSidecarSha256(bundlePath: string): string | undefined {
  const shaPath = `${bundlePath}.sha256`;
  if (!existsSync(shaPath)) return undefined;
  try {
    const raw = readFileSync(shaPath, "utf8").trim();
    const token = raw.split(/\s+/)[0] ?? "";
    return /^[a-fA-F0-9]{64}$/.test(token) ? token.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function discoverHookEntryFiles(installPath: string, manifestHooks: unknown): string[] {
  const entries = new Set<string>();

  const addCandidate = (rawPath: string) => {
    const contained = resolveContainedPath(installPath, rawPath);
    if (!contained || !existsSync(contained)) return;
    const st = statSync(contained);
    if (st.isFile() && /\.(ts|tsx|js|mjs|cjs)$/.test(contained)) {
      entries.add(contained);
    } else if (st.isDirectory()) {
      for (const fallback of ["index.ts", "index.js", "index.mjs", "plugin.ts", "plugin.js"]) {
        const idxPath = join(contained, fallback);
        if (existsSync(idxPath) && statSync(idxPath).isFile()) {
          entries.add(idxPath);
          break;
        }
      }
    }
  };

  if (typeof manifestHooks === "string") {
    addCandidate(manifestHooks);
  } else if (Array.isArray(manifestHooks)) {
    for (const item of manifestHooks) {
      if (typeof item === "string") {
        addCandidate(item);
      }
    }
  }

  // Also check conventional entrypoints if manifest didn't declare explicit module paths
  if (entries.size === 0) {
    for (const rel of ["hooks/index.ts", "hooks/index.js", "hooks/index.mjs", "plugin.ts", "plugin.js", "index.ts", "index.js"]) {
      addCandidate(rel);
      if (entries.size > 0) break;
    }
  }

  return Array.from(entries);
}

interface LoadDirectoryPluginInput {
  pluginId: string;
  installPath: string;
  pluginHost: PluginHost;
  mcpbLoader?: McpbLoader;
  mcpManager?: McpManager;
  tokenVault?: TokenVault;
  userConfigValues?: Record<string, unknown>;
  expectedMcpbSha256?: Record<string, string>;
  requireMcpbSignature?: boolean;
  sandboxPlugins?: boolean;
  trusted?: boolean;
  loadTimeoutMs?: number;
  hookTimeoutMs?: number;
  workspaceDir?: string;
  trustStore?: WorkspaceTrustStore;
  requireWorkspaceTrust?: boolean;
  onRegisterCommands?: LoadInstalledPluginsOptions["onRegisterCommands"];
  onRegisterRules?: LoadInstalledPluginsOptions["onRegisterRules"];
  onRegisterLspServers?: LoadInstalledPluginsOptions["onRegisterLspServers"];
  onRegisterSidecars?: LoadInstalledPluginsOptions["onRegisterSidecars"];
  onPluginAssetsDiscovered?: LoadInstalledPluginsOptions["onPluginAssetsDiscovered"];
  loaded: LoadInstalledPluginsResult["loaded"];
  skillDirs: string[];
  mcpbLoaded: string[];
  mcpServerConfigs: McpServerConfig[];
  commands: DiscoveredPluginCommand[];
  rules: DiscoveredPluginRule[];
  lspServers: DiscoveredPluginLspServer[];
  sidecars: DiscoveredPluginSidecar[];
}

async function loadPluginDirectoryIntoHost(
  input: LoadDirectoryPluginInput,
): Promise<void> {
  const {
    pluginId,
    installPath,
    pluginHost,
    mcpbLoader,
    mcpManager,
    tokenVault,
    userConfigValues,
    expectedMcpbSha256,
    requireMcpbSignature,
    sandboxPlugins,
    trusted,
    loadTimeoutMs,
    hookTimeoutMs,
    workspaceDir,
    trustStore,
    requireWorkspaceTrust,
    onRegisterCommands,
    onRegisterRules,
    onRegisterLspServers,
    onRegisterSidecars,
    onPluginAssetsDiscovered,
    loaded,
    skillDirs,
    mcpbLoaded,
    mcpServerConfigs,
    commands,
    rules,
    lspServers,
    sidecars,
  } = input;

  const manifest = loadPluginManifestFromDir(installPath);
  const mergedUserConfig: Record<string, unknown> = {
    ...(userConfigValues ?? {}),
  };
  const nonSensitiveEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(mergedUserConfig)) {
    if (v !== undefined && v !== null) {
      nonSensitiveEnv[`HARNESS_PLUGIN_CONFIG_${k.toUpperCase()}`] = String(v);
    }
  }

  const pluginMcpConfigs: McpServerConfig[] = [];
  const unpackedBundles = new Set<string>();

  if (mcpbLoader) {
    const unpackOneBundle = async (
      bundlePath: string,
      serverName?: string,
      extraEnv?: Record<string, string>,
    ) => {
      const realBundlePath = resolveContainedPath(installPath, bundlePath);
      if (
        !realBundlePath ||
        !existsSync(realBundlePath) ||
        unpackedBundles.has(realBundlePath)
      ) {
        return;
      }
      unpackedBundles.add(realBundlePath);
      const bundleSlug = basename(realBundlePath).replace(/\.(mcpb|dxt)$/i, "");
      const targetDir = join(installPath, ".mcpb-unpacked", bundleSlug);
      const expectedSha256 =
        expectedMcpbSha256?.[pluginId] ??
        expectedMcpbSha256?.[bundleSlug] ??
        readSidecarSha256(realBundlePath);

      const unpacked = await mcpbLoader.unpack(realBundlePath, targetDir, {
        pluginName: pluginId,
        serverName: serverName ?? bundleSlug,
        userConfigValues: mergedUserConfig,
        tokenVault,
        expectedSha256,
        requireSignature: requireMcpbSignature,
      });
      mcpbLoaded.push(realBundlePath);

      const finalConfig: McpServerConfig = {
        ...unpacked.serverConfig,
        ...(extraEnv || unpacked.serverConfig.env
          ? {
              env: {
                ...(extraEnv ?? {}),
                ...(unpacked.serverConfig.env ?? {}),
              },
            }
          : {}),
      };
      pluginMcpConfigs.push(finalConfig);
      mcpServerConfigs.push(finalConfig);

      if (mcpManager) {
        await mcpManager.connect(finalConfig);
      }
    };

    if (
      manifest?.mcpServers &&
      typeof manifest.mcpServers === "object" &&
      !Array.isArray(manifest.mcpServers)
    ) {
      for (const [srvName, srvEntry] of Object.entries(manifest.mcpServers)) {
        if (
          srvEntry &&
          typeof srvEntry === "object" &&
          (srvEntry as { type?: unknown }).type === "bundle" &&
          typeof (srvEntry as { path?: unknown }).path === "string"
        ) {
          const bundleEntry = srvEntry as {
            path: string;
            env?: Record<string, string>;
          };
          await unpackOneBundle(bundleEntry.path, srvName, bundleEntry.env);
        }
      }
    }

    const dirEntries = readdirSync(installPath, { withFileTypes: true });
    for (const entry of dirEntries) {
      if (
        entry.isFile() &&
        (entry.name.endsWith(".mcpb") || entry.name.endsWith(".dxt"))
      ) {
        await unpackOneBundle(join(installPath, entry.name));
      }
    }
  }

  const hookEntries = discoverHookEntryFiles(installPath, manifest?.hooks);
  const bundlePlugins: HarnessPlugin[] = [];
  for (const entryPath of hookEntries) {
    const candidate = await pluginHost.loadPlugin(entryPath, {
      register: false,
      sandbox: sandboxPlugins ?? true,
      trusted,
      workspaceDir,
      trustStore,
      requireWorkspaceTrust,
      cwd: installPath,
      env: nonSensitiveEnv,
      loadTimeoutMs,
      hookTimeoutMs,
    });
    bundlePlugins.push(candidate);
  }

  if (bundlePlugins.length > 0) {
    pluginHost.registerPluginBundle(pluginId, bundlePlugins);
  }

  const skillsDirCandidate = join(installPath, "skills");
  const skillsDir = existsSync(skillsDirCandidate) ? skillsDirCandidate : undefined;
  if (skillsDir) {
    skillDirs.push(skillsDir);
  }

  const pluginCommands: DiscoveredPluginCommand[] = collectMarkdownFiles(
    installPath,
    manifest?.commands,
    [".md"],
  ).map((c) => ({ pluginId, ...c }));
  if (pluginCommands.length > 0) {
    commands.push(...pluginCommands);
    await onRegisterCommands?.(pluginId, pluginCommands);
  }

  const pluginRules: DiscoveredPluginRule[] = collectMarkdownFiles(
    installPath,
    manifest?.rules,
    [".md", ".txt"],
  ).map((r) => ({ pluginId, ...r }));
  if (pluginRules.length > 0) {
    rules.push(...pluginRules);
    await onRegisterRules?.(pluginId, pluginRules);
  }

  const pluginLspServers = resolveDeclaredLspServers(
    pluginId,
    installPath,
    manifest?.lspServers,
  );
  if (pluginLspServers.length > 0) {
    lspServers.push(...pluginLspServers);
    const lspRecord: Record<string, LspServerConfig> = {};
    for (const entry of pluginLspServers) {
      lspRecord[entry.name] = entry.config;
    }
    await onRegisterLspServers?.(pluginId, lspRecord);
  }

  const pluginSidecars = resolveDeclaredSidecars(pluginId, manifest?.sidecars);
  if (pluginSidecars.length > 0) {
    sidecars.push(...pluginSidecars);
    await onRegisterSidecars?.(
      pluginId,
      pluginSidecars.map((s) => s.config),
    );
  }

  const mcpServers =
    manifest?.mcpServers && typeof manifest.mcpServers === "object"
      ? (manifest.mcpServers as Record<string, unknown>)
      : undefined;

  pluginHost.registerPluginAssets({
    pluginId,
    installPath,
    skillsDir,
    commands: pluginCommands,
    rules: pluginRules,
    lspServers: pluginLspServers,
    sidecars: pluginSidecars,
    mcpServerConfigs: pluginMcpConfigs,
  });

  if (onPluginAssetsDiscovered) {
    await onPluginAssetsDiscovered({
      pluginId,
      installPath,
      skillsDir,
      mcpServers,
      ...(pluginMcpConfigs.length > 0
        ? { mcpServerConfigs: pluginMcpConfigs }
        : {}),
      ...(pluginCommands.length > 0 ? { commands: pluginCommands } : {}),
      ...(pluginRules.length > 0 ? { rules: pluginRules } : {}),
      ...(pluginLspServers.length > 0
        ? { lspServers: pluginLspServers }
        : {}),
      ...(pluginSidecars.length > 0 ? { sidecars: pluginSidecars } : {}),
    });
  }

  loaded.push({
    pluginId,
    pluginNames: bundlePlugins.map((p) => p.name),
    installPath,
  });
}

/**
 * Discovers and loads workspace-local plugins under `<workspaceDir>/.harness/plugins`
 * (`.ts`/`.js`/`.mjs` files, `.mcpb`/`.dxt` archives, and manifest directories).
 * Fails closed unless `workspaceDir` is trusted in `trustStore` when
 * `requireWorkspaceTrust !== false`.
 */
export async function loadWorkspacePlugins(
  workspaceDir: string,
  options: LoadWorkspacePluginsStandaloneOptions,
): Promise<LoadInstalledPluginsResult> {
  const {
    pluginHost,
    mcpbLoader,
    mcpManager,
    tokenVault,
    trustStore,
    requireWorkspaceTrust,
    sandboxPlugins,
    trusted,
    loadTimeoutMs,
    hookTimeoutMs,
    expectedMcpbSha256,
    userConfigValuesByPlugin,
    requireMcpbSignature,
    onRegisterCommands,
    onRegisterRules,
    onRegisterLspServers,
    onRegisterSidecars,
    onPluginAssetsDiscovered,
  } = options;

  const loaded: LoadInstalledPluginsResult["loaded"] = [];
  const blocked: LoadInstalledPluginsResult["blocked"] = [];
  const errors: LoadInstalledPluginsResult["errors"] = [];
  const skillDirs: string[] = [];
  const mcpbLoaded: string[] = [];
  const mcpServerConfigs: McpServerConfig[] = [];
  const commands: DiscoveredPluginCommand[] = [];
  const rules: DiscoveredPluginRule[] = [];
  const lspServers: DiscoveredPluginLspServer[] = [];
  const sidecars: DiscoveredPluginSidecar[] = [];

  const enforceTrust = requireWorkspaceTrust !== false;
  const effectiveTrustStore = trustStore ?? new WorkspaceTrustStore();
  if (enforceTrust && !effectiveTrustStore.isWorkspaceTrusted(workspaceDir, "plugins")) {
    blocked.push({
      pluginId: "workspace:.harness/plugins",
      reason: `Workspace '${workspaceDir}' is not trusted; refusing to load workspace plugins`,
    });
    return {
      loaded,
      blocked,
      errors,
      skillDirs,
      mcpbLoaded,
      mcpServerConfigs,
      commands,
      rules,
      lspServers,
      sidecars,
    };
  }

  const pluginsDir = resolveContainedPath(workspaceDir, join(".harness", "plugins"));
  if (!pluginsDir || !existsSync(pluginsDir)) {
    return {
      loaded,
      blocked,
      errors,
      skillDirs,
      mcpbLoaded,
      mcpServerConfigs,
      commands,
      rules,
      lspServers,
      sidecars,
    };
  }
  if (!statSync(pluginsDir).isDirectory()) {
    return {
      loaded,
      blocked,
      errors,
      skillDirs,
      mcpbLoaded,
      mcpServerConfigs,
      commands,
      rules,
      lspServers,
      sidecars,
    };
  }

  const entries = readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const entryPath = resolveContainedPath(pluginsDir, entry.name);
    if (!entryPath || !existsSync(entryPath)) {
      continue;
    }
    const pluginId = `workspace:${entry.name}`;
    try {
      const st = statSync(entryPath);
      if (st.isFile() && /\.(?:ts|tsx|js|mjs|cjs|mts)$/i.test(entry.name)) {
        const loadedPlugin = await pluginHost.loadPlugin(entryPath, {
          register: false,
          sandbox: sandboxPlugins ?? true,
          trusted,
          workspaceDir,
          trustStore: effectiveTrustStore,
          requireWorkspaceTrust: enforceTrust,
          cwd: workspaceDir,
          loadTimeoutMs,
          hookTimeoutMs,
        });
        pluginHost.registerPluginBundle(pluginId, [loadedPlugin]);
        loaded.push({
          pluginId,
          pluginNames: [loadedPlugin.name],
          installPath: entryPath,
        });
      } else if (st.isFile() && /\.(?:mcpb|dxt)$/i.test(entry.name)) {
        if (mcpbLoader) {
          const bundleSlug = entry.name.replace(/\.(mcpb|dxt)$/i, "");
          const targetDir = join(pluginsDir, ".mcpb-unpacked", bundleSlug);
          const expectedSha256 =
            expectedMcpbSha256?.[pluginId] ??
            expectedMcpbSha256?.[bundleSlug] ??
            readSidecarSha256(entryPath);
          const unpacked = await mcpbLoader.unpack(entryPath, targetDir, {
            pluginName: pluginId,
            serverName: bundleSlug,
            userConfigValues: userConfigValuesByPlugin?.[pluginId],
            tokenVault,
            expectedSha256,
            requireSignature: requireMcpbSignature,
          });
          mcpbLoaded.push(entryPath);
          mcpServerConfigs.push(unpacked.serverConfig);
          if (mcpManager) {
            await mcpManager.connect(unpacked.serverConfig);
          }
          loaded.push({
            pluginId,
            pluginNames: [],
            installPath: unpacked.installDir,
          });
        }
      } else if (st.isDirectory()) {
        await loadPluginDirectoryIntoHost({
          pluginId,
          installPath: entryPath,
          pluginHost,
          mcpbLoader,
          mcpManager,
          tokenVault,
          userConfigValues: userConfigValuesByPlugin?.[pluginId],
          expectedMcpbSha256,
          requireMcpbSignature,
          sandboxPlugins,
          trusted,
          loadTimeoutMs,
          hookTimeoutMs,
          workspaceDir,
          trustStore: effectiveTrustStore,
          requireWorkspaceTrust: enforceTrust,
          onRegisterCommands,
          onRegisterRules,
          onRegisterLspServers,
          onRegisterSidecars,
          onPluginAssetsDiscovered,
          loaded,
          skillDirs,
          mcpbLoaded,
          mcpServerConfigs,
          commands,
          rules,
          lspServers,
          sidecars,
        });
      }
    } catch (err) {
      errors.push({
        pluginId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    loaded,
    blocked,
    errors,
    skillDirs,
    mcpbLoaded,
    mcpServerConfigs,
    commands,
    rules,
    lspServers,
    sidecars,
  };
}

/**
 * Loads all enabled installed Marketplace plugins (and `.mcpb` bundles when
 * `mcpbLoader` is provided) into `pluginHost`, enforcing `trustPolicy`
 * fail-closed and reporting discovered skills / MCP server declarations.
 */
export async function loadInstalledPlugins(
  options: LoadInstalledPluginsOptions,
): Promise<LoadInstalledPluginsResult> {
  const {
    pluginHost,
    marketplaceManager,
    mcpbLoader,
    mcpManager,
    trustPolicy,
    trustStore,
    requireWorkspaceTrust,
    scope,
    projectPath,
    onRegisterCommands,
    onRegisterRules,
    onRegisterLspServers,
    onRegisterSidecars,
    onPluginAssetsDiscovered,
  } = options;

  const installed = await marketplaceManager.listInstalled({
    ...(scope ? { scope } : {}),
    ...(projectPath ? { projectPath } : {}),
  });

  const loaded: Array<{ pluginId: string; pluginNames: string[]; installPath: string }> = [];
  const blocked: Array<{ pluginId: string; reason: string }> = [];
  const errors: Array<{ pluginId: string; error: string }> = [];
  const skillDirs: string[] = [];
  const mcpbLoaded: string[] = [];
  const mcpServerConfigs: McpServerConfig[] = [];
  const commands: DiscoveredPluginCommand[] = [];
  const rules: DiscoveredPluginRule[] = [];
  const lspServers: DiscoveredPluginLspServer[] = [];
  const sidecars: DiscoveredPluginSidecar[] = [];

  const resolvedTokenVault = options.tokenVault ?? marketplaceManager.getTokenVault();
  const enforceWorkspaceTrust = requireWorkspaceTrust !== false;

  for (const item of installed) {
    if (trustPolicy && isPluginBlockedByPolicy(item.pluginId, trustPolicy)) {
      pluginHost.prunePluginBundle(item.pluginId);
      blocked.push({
        pluginId: item.pluginId,
        reason: `Plugin '${item.pluginId}' is blocked by organization trust policy`,
      });
      continue;
    }

    const isWorkspaceScoped =
      item.scope === "project" || item.scope === "local";
    const scopedWorkspaceDir =
      item.projectPath ?? projectPath ?? marketplaceManager.workspaceDir;
    const effectiveTrustStore = trustStore ?? new WorkspaceTrustStore();
    if (isWorkspaceScoped && enforceWorkspaceTrust) {
      if (!effectiveTrustStore.isWorkspaceTrusted(scopedWorkspaceDir, "plugins")) {
        pluginHost.prunePluginBundle(item.pluginId);
        blocked.push({
          pluginId: item.pluginId,
          reason: `Workspace '${scopedWorkspaceDir}' is not trusted; refusing to load plugin '${item.pluginId}'`,
        });
        continue;
      }
    }

    if (!existsSync(item.installPath)) {
      errors.push({
        pluginId: item.pluginId,
        error: `Install directory does not exist: ${item.installPath}`,
      });
      continue;
    }

    try {
      const savedUserConfig = marketplaceManager.getPluginUserConfig(
        item.pluginId,
        item.scope,
        item.projectPath,
      );
      const mergedUserConfig: Record<string, unknown> = {
        ...(savedUserConfig ?? {}),
        ...(options.userConfigValuesByPlugin?.[item.pluginId] ?? {}),
      };
      await loadPluginDirectoryIntoHost({
        pluginId: item.pluginId,
        installPath: item.installPath,
        pluginHost,
        mcpbLoader,
        mcpManager,
        tokenVault: resolvedTokenVault,
        userConfigValues: mergedUserConfig,
        expectedMcpbSha256: options.expectedMcpbSha256,
        requireMcpbSignature: options.requireMcpbSignature,
        sandboxPlugins: options.sandboxPlugins,
        trusted: options.trusted,
        loadTimeoutMs: options.loadTimeoutMs,
        hookTimeoutMs: options.hookTimeoutMs,
        workspaceDir: isWorkspaceScoped ? scopedWorkspaceDir : undefined,
        trustStore: effectiveTrustStore,
        requireWorkspaceTrust: isWorkspaceScoped ? enforceWorkspaceTrust : false,
        onRegisterCommands,
        onRegisterRules,
        onRegisterLspServers,
        onRegisterSidecars,
        onPluginAssetsDiscovered,
        loaded,
        skillDirs,
        mcpbLoaded,
        mcpServerConfigs,
        commands,
        rules,
        lspServers,
        sidecars,
      });
    } catch (err) {
      errors.push({
        pluginId: item.pluginId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    loaded,
    blocked,
    errors,
    skillDirs,
    mcpbLoaded,
    mcpServerConfigs,
    commands,
    rules,
    lspServers,
    sidecars,
  };
}

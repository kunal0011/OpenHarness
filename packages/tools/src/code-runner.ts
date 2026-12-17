import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionDecision, ToolContext } from "@harness/core";
import { killProcessTree } from "./process/process-manager";
import { readBoundedStream } from "./stream-utils";
import {
  safeParseToolInput,
  type AnyTool,
  type ToolRegistry,
} from "./tool";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;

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

function isValidBearerAuth(
  headerVal: string | null,
  expectedToken: string,
): boolean {
  if (!headerVal || !headerVal.startsWith("Bearer ")) {
    return false;
  }
  const presented = headerVal.slice("Bearer ".length).trim();
  if (presented.length !== expectedToken.length) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(presented, "utf8"),
    Buffer.from(expectedToken, "utf8"),
  );
}

/** Optional sandboxed child process runner for {@link runCodeInChildProcess}. */
export type CodeSandboxRunner = (
  cmd: string[],
  opts: {
    cwd: string;
    env?: Record<string, string>;
    allowEnvKeys?: string[];
    timeoutMs?: number;
    abortSignal?: AbortSignal;
    allowLoopbackPorts?: number[];
  },
) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}>;

/** Options for {@link runCodeInChildProcess}. */
export interface CodeRunnerOptions {
  registry: ToolRegistry;
  /** Optional allowlist of tool names callable from the child script. */
  allowedTools?: readonly string[];
  /** Optional predicate invoked before each RPC tool execution. */
  canInvokeTool?: (
    tool: AnyTool,
    args: unknown,
    context: ToolContext,
  ) => Promise<boolean> | boolean;
  /** Maximum execution duration in milliseconds. Defaults to `30_000`. */
  timeoutMs?: number;
  /** Maximum bytes captured per stdout/stderr stream. Defaults to `262_144`. */
  maxOutputBytes?: number;
  /** Optional sandbox runner to execute the child Bun process inside a SandboxBackend. */
  sandboxRunner?: CodeSandboxRunner;
  /** When `true`, fail closed if `sandboxRunner` is not configured. */
  sandboxRequired?: boolean;
  evaluatePermission?: (
    tool: AnyTool,
    args: Record<string, unknown>,
    ceiling: PermissionDecision,
  ) =>
    | Promise<{ decision: PermissionDecision; reason?: string; source?: string }>
    | { decision: PermissionDecision; reason?: string; source?: string };
  runPermissionAskHook?: (ctx: {
    sessionId: string;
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
    sessionId: string;
    turnId: string;
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    reason?: string;
    abortSignal: AbortSignal;
  }) =>
    | Promise<{ decision: PermissionDecision; reason?: string }>
    | { decision: PermissionDecision; reason?: string };
  runPreToolCallHook?: (ctx: {
    sessionId: string;
    toolCallId: string;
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
    sessionId: string;
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    output?: unknown;
    error?: string;
  }) =>
    | Promise<{ output?: unknown; error?: string } | void>
    | { output?: unknown; error?: string }
    | void;
  redactOutput?: <T>(value: T) => T;
}

/** Summary of a single tool invocation made over the HTTP RPC bridge. */
export interface CodeRunToolCallRecord {
  toolName: string;
  ok: boolean;
  durationMs: number;
}

/** Result returned by {@link runCodeInChildProcess}. */
export interface CodeRunResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  returnValue?: unknown;
  error?: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  toolCalls: CodeRunToolCallRecord[];
}

interface RpcToolRequest {
  id: string | number;
  tool: string;
  args?: unknown;
}

interface RpcReturnMessage {
  type: "__return__";
  ok: boolean;
  value?: unknown;
  error?: string;
}

function splitLeadingImports(code: string): { imports: string; body: string } {
  const lines = code.split(/\r?\n/);
  const importLines: string[] = [];
  let idx = 0;
  let inMultilineImport = false;
  let foundImport = false;

  while (idx < lines.length) {
    const line = lines[idx]!;
    const trimmed = line.trim();

    if (inMultilineImport) {
      importLines.push(line);
      if (trimmed.includes(";") || /from\s+["'][^"']+["']/.test(trimmed)) {
        inMultilineImport = false;
      }
      idx += 1;
      continue;
    }

    if (trimmed === "" || trimmed.startsWith("//")) {
      importLines.push(line);
      idx += 1;
      continue;
    }

    if (/^import(?:\s+|[*{"'])/.test(trimmed)) {
      foundImport = true;
      importLines.push(line);
      if (
        !trimmed.includes(";") &&
        !/from\s+["'][^"']+["']/.test(trimmed) &&
        !/^import\s*["'][^"']+["']/.test(trimmed)
      ) {
        inMultilineImport = true;
      }
      idx += 1;
      continue;
    }

    break;
  }

  if (!foundImport) {
    return { imports: "", body: code };
  }

  return {
    imports: importLines.join("\n"),
    body: lines.slice(idx).join("\n"),
  };
}

function buildRpcBridgeSource(embeddedToken: string): string {
  return `const rpcUrl = process.env.HARNESS_RPC_URL;
if (!rpcUrl) {
  throw new Error("Missing HARNESS_RPC_URL");
}
const rpcToken = process.env.HARNESS_RPC_TOKEN || ${JSON.stringify(embeddedToken)};

let nextId = 1;

export async function callTool<T = unknown>(
  tool: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const id = nextId++;
  const res = await fetch(\`\${rpcUrl}/rpc\`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: \`Bearer \${rpcToken}\`,
    },
    body: JSON.stringify({ id, tool, args }),
  });
  if (!res.ok) {
    throw new Error(\`RPC HTTP error \${res.status}\`);
  }
  const msg = (await res.json()) as {
    id: string | number;
    ok: boolean;
    result?: unknown;
    error?: string;
  };
  if (msg.ok) {
    return msg.result as T;
  }
  throw new Error(msg.error ?? "RPC tool call failed");
}

export const tools: Record<
  string,
  (args?: Record<string, unknown>) => Promise<unknown>
> = new Proxy(
  {},
  {
    get(_target, prop) {
      if (typeof prop !== "string") {
        return undefined;
      }
      return (args: Record<string, unknown> = {}) => callTool(prop, args);
    },
  },
);

export async function __sendReturn(
  ok: boolean,
  value?: unknown,
  error?: string,
): Promise<void> {
  let safeValue: unknown = value;
  if (value !== undefined) {
    try {
      JSON.stringify(value);
    } catch {
      safeValue = String(value);
    }
  }
  try {
    await fetch(\`\${rpcUrl}/return\`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: \`Bearer \${rpcToken}\`,
      },
      body: JSON.stringify({ type: "__return__", ok, value: safeValue, error }),
    });
  } catch {
    // Parent RPC server may already be shutting down on timeout/abort
  }
}
`;
}

function buildEntryScriptSource(code: string): string {
  const { imports, body } = splitLeadingImports(code);
  return `${imports}
import { callTool, tools, __sendReturn } from "./rpc-bridge.ts";

(globalThis as Record<string, unknown>).callTool = callTool;
(globalThis as Record<string, unknown>).tools = tools;

async function __harnessUserMain() {
${body}
}

try {
  const __result = await __harnessUserMain();
  await __sendReturn(true, __result);
  process.exit(0);
} catch (err) {
  const message =
    err instanceof Error ? (err.stack ?? err.message) : String(err);
  await __sendReturn(false, undefined, message);
  process.exit(1);
}
`;
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  return String(err);
}

/**
 * Execute a TypeScript/JavaScript snippet inside a child Bun process that communicates
 * with the parent harness over a per-run bearer-authenticated localhost HTTP-RPC bridge
 * to invoke allowed tools in `options.registry` within a single turn.
 */
export async function runCodeInChildProcess(
  code: string,
  context: ToolContext,
  options: CodeRunnerOptions,
): Promise<CodeRunResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(
    100,
    Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
  const maxOutputBytes = Math.max(
    1_024,
    Math.floor(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES),
  );

  if (options.sandboxRequired && !options.sandboxRunner) {
    throw new Error(
      "execute_code requires an active sandboxRunner when sandboxing is required (fail-closed)",
    );
  }

  if (context.abortSignal.aborted) {
    return {
      ok: false,
      exitCode: -1,
      stdout: "",
      stderr: "",
      error: formatError(context.abortSignal.reason ?? "Aborted"),
      timedOut: false,
      aborted: true,
      durationMs: 0,
      toolCalls: [],
    };
  }

  const rpcToken = randomBytes(32).toString("hex");
  const tempDir = await mkdtemp(join(tmpdir(), "hcr-"));
  const bridgePath = join(tempDir, "rpc-bridge.ts");
  const entryPath = join(tempDir, "entry.ts");

  await Promise.all([
    writeFile(bridgePath, buildRpcBridgeSource(rpcToken), {
      encoding: "utf8",
      mode: 0o600,
    }),
    writeFile(entryPath, buildEntryScriptSource(code), {
      encoding: "utf8",
      mode: 0o600,
    }),
  ]);

  const allowedSet = options.allowedTools
    ? new Set(options.allowedTools)
    : undefined;
  const toolCalls: CodeRunToolCallRecord[] = [];
  const inFlightRpcCalls = new Set<Promise<unknown>>();

  let scriptReturn: RpcReturnMessage | undefined;
  let timedOut = false;
  let aborted = false;
  let childProc: ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const executionAbort = new AbortController();
  const onParentAbort = () => {
    aborted = true;
    executionAbort.abort(context.abortSignal.reason);
    if (childProc?.pid) {
      void killProcessTree(childProc.pid, childProc.pid, 500);
    }
  };
  context.abortSignal.addEventListener("abort", onParentAbort, { once: true });

  const redact = <T>(val: T): T => {
    if (!options.redactOutput || val === undefined) {
      return val;
    }
    try {
      return options.redactOutput(val);
    } catch {
      return val;
    }
  };

  const handleRpcCall = async (
    req: RpcToolRequest,
  ): Promise<{ id: string | number; ok: boolean; result?: unknown; error?: string }> => {
    const callStartedAt = Date.now();
    try {
      if (executionAbort.signal.aborted) {
        throw new Error("Execution aborted");
      }

      const toolName = req.tool;
      if (typeof toolName !== "string" || toolName.length === 0) {
        throw new Error("Invalid tool name");
      }
      if (toolName === "execute_code") {
        throw new Error(
          'Tool "execute_code" is not allowed recursively inside execute_code',
        );
      }
      if (allowedSet && !allowedSet.has(toolName)) {
        throw new Error(
          `Tool "${toolName}" is not allowed in this execute_code invocation`,
        );
      }
      if (context.permissionCeiling === "deny") {
        throw new Error(
          `Tool "${toolName}" is forbidden under permissionCeiling "deny"`,
        );
      }

      const tool = options.registry.get(toolName);
      if (!tool) {
        throw new Error(`Unknown tool "${toolName}"`);
      }
      if (!options.registry.isActivated(toolName, context.sessionId)) {
        throw new Error(
          `Tool "${toolName}" is deferred and not activated for this session`,
        );
      }
      if (tool.permission === "deny") {
        throw new Error(`Tool "${toolName}" is forbidden by policy`);
      }

      const parsed = safeParseToolInput(tool.inputSchema, req.args ?? {});
      if (!parsed.success) {
        throw new Error(
          `Invalid arguments for "${toolName}": ${parsed.error.message}`,
        );
      }

      let typedArgs: unknown = parsed.data;
      let effectiveArgs =
        typeof parsed.data === "object" &&
        parsed.data !== null &&
        !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : {};

      const childContext: ToolContext = {
        ...context,
        toolCallId: `${context.toolCallId}:rpc:${req.id}`,
        abortSignal: executionAbort.signal,
      };

      const hasPolicyPipeline = Boolean(
        options.evaluatePermission ||
          options.runPermissionAskHook ||
          options.reviewSafety ||
          options.requestInteractiveApproval ||
          options.runPreToolCallHook,
      );

      if (hasPolicyPipeline) {
        let decision: PermissionDecision;
        let reason: string | undefined;
        if (options.evaluatePermission) {
          const evalRes = await options.evaluatePermission(
            tool,
            effectiveArgs,
            context.permissionCeiling,
          );
          if (!evalRes || !isPermissionDecision(evalRes.decision)) {
            throw new Error(`Permission denied for "${toolName}"`);
          }
          decision = evalRes.decision;
          reason = evalRes.reason;
        } else {
          decision = clampPermission(tool.permission, context.permissionCeiling);
        }

        if (decision === "deny") {
          throw new Error(reason ?? `Tool "${toolName}" is forbidden by policy`);
        }

        if (options.runPermissionAskHook) {
          const hookRes = await options.runPermissionAskHook({
            sessionId: context.sessionId,
            toolName,
            args: effectiveArgs,
            currentDecision: decision,
          });
          if (hookRes?.reason !== undefined) {
            reason = hookRes.reason;
          }
          if (hookRes?.decision !== undefined) {
            if (!isPermissionDecision(hookRes.decision)) {
              throw new Error(`Invalid permission.ask hook decision for "${toolName}"`);
            }
            decision = clampPermission(hookRes.decision, context.permissionCeiling);
          }
        }

        if (decision === "deny") {
          throw new Error(reason ?? `Tool "${toolName}" denied by permission hook`);
        }

        if (decision === "ask" && options.reviewSafety) {
          const safety = await options.reviewSafety(tool, effectiveArgs);
          if (!safety || !safety.safe || safety.decision === "deny") {
            throw new Error(
              safety?.reason ?? `Safety review blocked tool "${toolName}"`,
            );
          }
        }

        if (decision === "ask") {
          if (!options.requestInteractiveApproval) {
            throw new Error(
              `Tool "${toolName}" requires permission "${decision}" without an approval handler (fail-closed)`,
            );
          }
          const approval = await options.requestInteractiveApproval({
            sessionId: context.sessionId,
            turnId: context.turnId,
            toolCallId: childContext.toolCallId,
            toolName,
            args: effectiveArgs,
            reason,
            abortSignal: executionAbort.signal,
          });
          if (approval?.decision !== "allow") {
            throw new Error(
              approval?.reason ?? reason ?? `Permission denied for "${toolName}"`,
            );
          }
        }

        if (options.runPreToolCallHook) {
          const preRes = await options.runPreToolCallHook({
            sessionId: context.sessionId,
            toolCallId: childContext.toolCallId,
            toolName,
            args: effectiveArgs,
          });
          if (preRes?.block) {
            throw new Error(
              preRes.reason ?? `Tool "${toolName}" blocked by pre_tool_call hook`,
            );
          }
          if (preRes?.args !== undefined) {
            const revalidated = safeParseToolInput(tool.inputSchema, preRes.args);
            if (!revalidated.success) {
              throw new Error(
                `Invalid arguments from pre_tool_call hook for "${toolName}": ${revalidated.error.message}`,
              );
            }
            typedArgs = revalidated.data;
            effectiveArgs =
              typeof revalidated.data === "object" &&
              revalidated.data !== null &&
              !Array.isArray(revalidated.data)
                ? (revalidated.data as Record<string, unknown>)
                : {};
          }
        }
      } else if (
        tool.permission !== "allow" &&
        !options.canInvokeTool
      ) {
        throw new Error(
          `Tool "${toolName}" requires permission "${tool.permission}" under ceiling "${context.permissionCeiling}" without an approval handler (fail-closed)`,
        );
      }

      if (options.canInvokeTool) {
        const permitted = await options.canInvokeTool(
          tool,
          typedArgs,
          childContext,
        );
        if (!permitted) {
          throw new Error(`Tool "${toolName}" is not allowed`);
        }
      }

      let output = await tool.execute(typedArgs, childContext);
      if (options.runPostToolCallHook) {
        const postRes = await options.runPostToolCallHook({
          sessionId: context.sessionId,
          toolCallId: childContext.toolCallId,
          toolName,
          args: effectiveArgs,
          output,
        });
        if (postRes?.error !== undefined) {
          throw new Error(redact(postRes.error));
        }
        if (postRes?.output !== undefined) {
          output = postRes.output;
        }
      }

      const safeOutput = redact(output);
      toolCalls.push({
        toolName,
        ok: true,
        durationMs: Date.now() - callStartedAt,
      });
      return { id: req.id, ok: true, result: safeOutput };
    } catch (err) {
      if (typeof req.tool === "string" && req.tool.length > 0) {
        toolCalls.push({
          toolName: req.tool,
          ok: false,
          durationMs: Date.now() - callStartedAt,
        });
      }
      return { id: req.id, ok: false, error: redact(formatError(err)) };
    }
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!isValidBearerAuth(req.headers.get("authorization"), rpcToken)) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (req.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      const url = new URL(req.url);
      if (url.pathname === "/return") {
        try {
          const msg = (await req.json()) as RpcReturnMessage;
          if (msg && msg.type === "__return__") {
            scriptReturn = msg;
            return Response.json({ id: "__return__", ok: true });
          }
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
        }
        return Response.json({ ok: false, error: "Invalid return payload" }, { status: 400 });
      }
      if (url.pathname === "/rpc") {
        let parsedReq: RpcToolRequest;
        try {
          parsedReq = (await req.json()) as RpcToolRequest;
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
        }
        const rpcPromise = handleRpcCall(parsedReq).finally(() => {
          inFlightRpcCalls.delete(rpcPromise);
        });
        inFlightRpcCalls.add(rpcPromise);
        const payload = await rpcPromise;
        return Response.json(payload);
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const rpcUrl = `http://127.0.0.1:${server.port}`;

  try {
    const cmd = [process.execPath, "run", entryPath];
    const childEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      ...(process.env.BUN_INSTALL
        ? { BUN_INSTALL: process.env.BUN_INSTALL }
        : {}),
      HARNESS_RPC_URL: rpcUrl,
      HARNESS_RPC_TOKEN: rpcToken,
      HARNESS_WORKSPACE_DIR: context.workspaceDir,
      HARNESS_SESSION_ID: context.sessionId,
      HARNESS_TURN_ID: context.turnId,
      HARNESS_TOOL_SUBPROCESS: "1",
    };

    let stdout = "";
    let stderr = "";
    let exitCode = -1;
    let runnerDurationMs: number | undefined;

    if (options.sandboxRunner) {
      timer = setTimeout(() => {
        timedOut = true;
        executionAbort.abort(
          new Error(`execute_code timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);

      try {
        const sandboxResult = await options.sandboxRunner(cmd, {
          cwd: context.workspaceDir,
          env: childEnv,
          allowEnvKeys: ["HARNESS_RPC_TOKEN", "HARNESS_SESSION_ID"],
          timeoutMs,
          abortSignal: executionAbort.signal,
          ...(typeof server.port === "number" && server.port > 0
            ? { allowLoopbackPorts: [server.port] }
            : {}),
        });
        stdout = sandboxResult.stdout;
        stderr = sandboxResult.stderr;
        exitCode = sandboxResult.exitCode;
        timedOut = timedOut || sandboxResult.timedOut;
        aborted = aborted || sandboxResult.aborted;
        runnerDurationMs = sandboxResult.durationMs;
      } catch (err) {
        if (!aborted && !timedOut) {
          throw err;
        }
      }
    } else {
      childProc = spawn(cmd[0]!, cmd.slice(1), {
        cwd: context.workspaceDir,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        env: childEnv,
      });

      const nodeStreamToWeb = (
        readable: NodeJS.ReadableStream | null,
      ): ReadableStream<Uint8Array> | null => {
        if (!readable) return null;
        return new ReadableStream<Uint8Array>({
          start(controller) {
            readable.on("data", (chunk: Buffer | string) => {
              controller.enqueue(
                typeof chunk === "string"
                  ? Buffer.from(chunk, "utf8")
                  : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
              );
            });
            readable.on("end", () => controller.close());
            readable.on("error", (err) => controller.error(err));
          },
        });
      };

      const exitPromise = new Promise<number>((resolveExit) => {
        const childEmitter = childProc as unknown as NodeJS.EventEmitter;
        childEmitter.once("close", (code: number | null) =>
          resolveExit(code ?? -1),
        );
        childEmitter.once("error", () => resolveExit(-1));
      });

      timer = setTimeout(() => {
        timedOut = true;
        executionAbort.abort(
          new Error(`execute_code timed out after ${timeoutMs}ms`),
        );
        if (childProc?.pid) {
          void killProcessTree(childProc.pid, childProc.pid, 500);
        }
      }, timeoutMs);

      [stdout, stderr, exitCode] = await Promise.all([
        readBoundedStream(nodeStreamToWeb(childProc.stdout), maxOutputBytes),
        readBoundedStream(nodeStreamToWeb(childProc.stderr), maxOutputBytes),
        exitPromise,
      ]);
    }

    const ok =
      !timedOut &&
      !aborted &&
      exitCode === 0 &&
      (scriptReturn ? scriptReturn.ok : true);

    let error: string | undefined;
    if (aborted) {
      error = formatError(context.abortSignal.reason ?? "Execution aborted");
    } else if (timedOut) {
      error = `execute_code timed out after ${timeoutMs}ms`;
    } else if (scriptReturn && !scriptReturn.ok) {
      error = scriptReturn.error ?? "Script threw an error";
    } else if (exitCode !== 0) {
      error = stderr.trim() || `Script exited with code ${exitCode}`;
    }

    return {
      ok,
      exitCode,
      stdout: redact(stdout),
      stderr: redact(stderr),
      returnValue: scriptReturn?.ok ? redact(scriptReturn.value) : undefined,
      error: error !== undefined ? redact(error) : undefined,
      timedOut,
      aborted,
      durationMs: runnerDurationMs ?? Date.now() - startedAt,
      toolCalls,
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (!executionAbort.signal.aborted) {
      executionAbort.abort(new Error("Child process exited"));
    }
    context.abortSignal.removeEventListener("abort", onParentAbort);
    server.stop(true);
    if (inFlightRpcCalls.size > 0) {
      await Promise.allSettled(inFlightRpcCalls);
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

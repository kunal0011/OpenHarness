import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@harness/core";
import { readBoundedStream } from "./stream-utils";
import {
  safeParseToolInput,
  type AnyTool,
  type ToolRegistry,
} from "./tool";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;
const MAX_UNIX_SOCKET_PATH_BYTES = 95;

/** Optional sandboxed child process runner for {@link runCodeInChildProcess}. */
export type CodeSandboxRunner = (
  cmd: string[],
  opts: {
    cwd: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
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
}

/** Summary of a single tool invocation made over the UDS RPC bridge. */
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

type IncomingUdsMessage = RpcToolRequest | RpcReturnMessage;

function isReturnMessage(msg: IncomingUdsMessage): msg is RpcReturnMessage {
  return (msg as RpcReturnMessage).type === "__return__";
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

function buildRpcBridgeSource(): string {
  return `import { createConnection } from "node:net";

const socketPath = process.env.HARNESS_RPC_SOCKET;
if (!socketPath) {
  throw new Error("Missing HARNESS_RPC_SOCKET");
}

type PendingEntry = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
};

const pending = new Map<string | number, PendingEntry>();
let nextId = 1;
let buffer = "";
let closed = false;
let shuttingDown = false;

const socket = createConnection(socketPath);
const ready = new Promise<void>((resolve, reject) => {
  socket.once("connect", () => resolve());
  socket.once("error", (err) => reject(err));
});

socket.setEncoding("utf8");
socket.on("data", (chunk: string) => {
  buffer += chunk;
  let newlineIdx = buffer.indexOf("\\n");
  while (newlineIdx !== -1) {
    const line = buffer.slice(0, newlineIdx).trim();
    buffer = buffer.slice(newlineIdx + 1);
    if (line.length > 0) {
      const msg = JSON.parse(line) as {
        id: string | number;
        ok: boolean;
        result?: unknown;
        error?: string;
      };
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(new Error(msg.error ?? "RPC tool call failed"));
        }
      }
    }
    newlineIdx = buffer.indexOf("\\n");
  }
});

socket.on("close", () => {
  closed = true;
  if (!shuttingDown) {
    for (const [, entry] of pending) {
      entry.reject(new Error("RPC socket closed"));
    }
  }
  pending.clear();
});

export async function callTool<T = unknown>(
  tool: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  await ready;
  if (closed) {
    throw new Error("RPC socket is closed");
  }
  const id = nextId++;
  return await new Promise<T>((resolve, reject) => {
    pending.set(id, {
      resolve: (val) => resolve(val as T),
      reject,
    });
    const payload = JSON.stringify({ id, tool, args }) + "\\n";
    socket.write(payload);
  });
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
  await ready;
  if (closed) {
    return;
  }
  let safeValue: unknown = value;
  if (value !== undefined) {
    try {
      JSON.stringify(value);
    } catch {
      safeValue = String(value);
    }
  }
  const line =
    JSON.stringify({ type: "__return__", ok, value: safeValue, error }) + "\\n";
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      shuttingDown = true;
      clearTimeout(timer);
      pending.delete("__return__");
      socket.end(() => resolve());
    };
    const timer = setTimeout(finish, 1_000);
    pending.set("__return__", { resolve: finish, reject: finish });
    socket.write(line);
  });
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
} catch (err) {
  const message =
    err instanceof Error ? (err.stack ?? err.message) : String(err);
  await __sendReturn(false, undefined, message);
  process.exitCode = 1;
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
 * with the parent harness over a Unix domain socket (NDJSON RPC) to invoke allowed tools
 * in `options.registry` within a single turn.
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

  const tempDir = await mkdtemp(join(tmpdir(), "hcr-"));
  const candidateSocket = join(tempDir, "rpc.sock");
  const fallbackSocket = join(
    "/tmp",
    `hcr-${randomUUID().slice(0, 12)}.sock`,
  );
  const socketPath =
    Buffer.byteLength(candidateSocket, "utf8") <= MAX_UNIX_SOCKET_PATH_BYTES
      ? candidateSocket
      : fallbackSocket;

  const bridgePath = join(tempDir, "rpc-bridge.ts");
  const entryPath = join(tempDir, "entry.ts");

  await Promise.all([
    writeFile(bridgePath, buildRpcBridgeSource(), "utf8"),
    writeFile(entryPath, buildEntryScriptSource(code), "utf8"),
  ]);

  const allowedSet = options.allowedTools
    ? new Set(options.allowedTools)
    : undefined;
  const toolCalls: CodeRunToolCallRecord[] = [];
  const socketBuffers = new WeakMap<object, string>();
  const activeSockets = new Set<{ write(data: string): number }>();
  const inFlightRpcCalls = new Set<Promise<void>>();

  let scriptReturn: RpcReturnMessage | undefined;
  let timedOut = false;
  let aborted = false;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const executionAbort = new AbortController();
  const onParentAbort = () => {
    aborted = true;
    executionAbort.abort(context.abortSignal.reason);
    proc?.kill("SIGKILL");
  };
  context.abortSignal.addEventListener("abort", onParentAbort, { once: true });

  const handleRpcCall = async (
    socket: { write(data: string): number },
    req: RpcToolRequest,
  ) => {
    const callStartedAt = Date.now();
    const sendResponse = (payload: Record<string, unknown>) => {
      if (!activeSockets.has(socket)) {
        return;
      }
      try {
        socket.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // Socket already closed
      }
    };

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
      if (
        tool.permission !== "allow" &&
        context.permissionCeiling !== "allow" &&
        !options.canInvokeTool
      ) {
        throw new Error(
          `Tool "${toolName}" requires permission "${tool.permission}" under ceiling "${context.permissionCeiling}" without an approval handler`,
        );
      }

      const parsed = safeParseToolInput(tool.inputSchema, req.args ?? {});
      if (!parsed.success) {
        throw new Error(
          `Invalid arguments for "${toolName}": ${parsed.error.message}`,
        );
      }

      const childContext: ToolContext = {
        ...context,
        toolCallId: `${context.toolCallId}:rpc:${req.id}`,
        abortSignal: executionAbort.signal,
      };

      if (options.canInvokeTool) {
        const permitted = await options.canInvokeTool(
          tool,
          parsed.data,
          childContext,
        );
        if (!permitted) {
          throw new Error(`Tool "${toolName}" is not allowed`);
        }
      }

      const output = await tool.execute(parsed.data, childContext);
      toolCalls.push({
        toolName,
        ok: true,
        durationMs: Date.now() - callStartedAt,
      });
      sendResponse({ id: req.id, ok: true, result: output });
    } catch (err) {
      if (typeof req.tool === "string" && req.tool.length > 0) {
        toolCalls.push({
          toolName: req.tool,
          ok: false,
          durationMs: Date.now() - callStartedAt,
        });
      }
      sendResponse({ id: req.id, ok: false, error: formatError(err) });
    }
  };

  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open(socket) {
        activeSockets.add(socket);
        socketBuffers.set(socket, "");
      },
      data(socket, data) {
        const chunk = new TextDecoder().decode(data);
        let buf = (socketBuffers.get(socket) ?? "") + chunk;
        let newlineIdx = buf.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = buf.slice(0, newlineIdx).trim();
          buf = buf.slice(newlineIdx + 1);
          if (line.length > 0) {
            try {
              const msg = JSON.parse(line) as IncomingUdsMessage;
              if (isReturnMessage(msg)) {
                scriptReturn = msg;
                try {
                  socket.write(`${JSON.stringify({ id: "__return__", ok: true })}\n`);
                } catch {
                  // Socket already closed
                }
              } else {
                const rpcPromise = handleRpcCall(socket, msg).finally(() => {
                  inFlightRpcCalls.delete(rpcPromise);
                });
                inFlightRpcCalls.add(rpcPromise);
              }
            } catch {
              // Ignore malformed line
            }
          }
          newlineIdx = buf.indexOf("\n");
        }
        socketBuffers.set(socket, buf);
      },
      close(socket) {
        activeSockets.delete(socket);
        socketBuffers.delete(socket);
      },
      error(socket) {
        activeSockets.delete(socket);
        socketBuffers.delete(socket);
      },
    },
  });

  try {
    const cmd = [process.execPath, "run", entryPath];
    const childEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      ...(process.env.BUN_INSTALL
        ? { BUN_INSTALL: process.env.BUN_INSTALL }
        : {}),
      HARNESS_RPC_SOCKET: socketPath,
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
          timeoutMs,
          abortSignal: executionAbort.signal,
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
      proc = Bun.spawn(cmd, {
        cwd: context.workspaceDir,
        stdout: "pipe",
        stderr: "pipe",
        env: childEnv,
      });

      timer = setTimeout(() => {
        timedOut = true;
        executionAbort.abort(
          new Error(`execute_code timed out after ${timeoutMs}ms`),
        );
        proc?.kill("SIGKILL");
      }, timeoutMs);

      [stdout, stderr, exitCode] = await Promise.all([
        readBoundedStream(
          proc.stdout as ReadableStream<Uint8Array> | null,
          maxOutputBytes,
        ),
        readBoundedStream(
          proc.stderr as ReadableStream<Uint8Array> | null,
          maxOutputBytes,
        ),
        proc.exited,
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
      stdout,
      stderr,
      returnValue: scriptReturn?.ok ? scriptReturn.value : undefined,
      error,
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
    await rm(socketPath, { force: true }).catch(() => {});
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

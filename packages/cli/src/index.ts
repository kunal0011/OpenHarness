#!/usr/bin/env bun
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { LanguageModel } from "ai";
import {
  AcpAdapter,
  JsonRpcServer,
  capturePostTurnSnapshot,
  ensureBaselineSnapshot,
  mountWebUi,
  runInkTui,
} from "@harness/channels";
import {
  DEFAULT_GATEWAY_HOST,
  DEFAULT_GATEWAY_PORT,
  GatewayServer,
} from "@harness/gateway";
import {
  AgentEngine,
  EventBus,
  type HarnessEvent,
  LaneScheduler,
  type SessionId,
} from "@harness/core";
import { JsonlTree, ShadowGit, SqliteStore } from "@harness/storage";
import {
  ResultOffloader,
  StreamingToolExecutor,
  ToolRegistry,
  createBuiltinTools,
} from "@harness/tools";

const CLI_VERSION = "0.1.0";
const DEFAULT_MODEL = "anthropic/claude-sonnet-4-5";

export interface CliRuntimeOverrides {
  model?: LanguageModel;
  toolRegistry?: ToolRegistry;
  shadowGit?: ShadowGit;
  store?: SqliteStore;
  eventBus?: EventBus;
  laneScheduler?: LaneScheduler;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  abortSignal?: AbortSignal;
}

interface ParsedCliArgs {
  command:
    | "tui"
    | "ask"
    | "rpc"
    | "acp"
    | "web"
    | "gateway"
    | "undo"
    | "redo"
    | "help"
    | "version";
  json: boolean;
  sessionId?: string;
  modelId?: string;
  workspaceDir?: string;
  stateDir?: string;
  maxSteps?: number;
  host?: string;
  port?: number;
  prompt?: string;
  error?: string;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let command: ParsedCliArgs["command"] = "tui";
  let json = false;
  let sessionId: string | undefined;
  let modelId: string | undefined;
  let workspaceDir: string | undefined;
  let stateDir: string | undefined;
  let maxSteps: number | undefined;
  let host: string | undefined;
  let port: number | undefined;
  let promptFlag: string | undefined;
  const positional: string[] = [];

  const args = [...argv];
  let i = 0;

  if (args[0] && !args[0].startsWith("-")) {
    const first = args[0];
    if (
      first === "ask" ||
      first === "rpc" ||
      first === "acp" ||
      first === "web" ||
      first === "gateway" ||
      first === "tui" ||
      first === "undo" ||
      first === "redo"
    ) {
      command = first;
      i = 1;
    } else if (first === "help") {
      return { command: "help", json: false };
    }
  }

  while (i < args.length) {
    const token = args[i]!;
    if (token === "--help" || token === "-h") {
      return { command: "help", json: false };
    }
    if (token === "--version" || token === "-v") {
      return { command: "version", json: false };
    }
    if (token === "--json") {
      json = true;
      i += 1;
      continue;
    }

    const takeValue = (): string | undefined => {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return undefined;
      }
      i += 2;
      return next;
    };

    if (token === "--session" || token === "-s") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${token}` };
      sessionId = val;
      continue;
    }
    if (token === "--model" || token === "-m") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${token}` };
      modelId = val;
      continue;
    }
    if (token === "--workspace" || token === "-w") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${token}` };
      workspaceDir = val;
      continue;
    }
    if (token === "--state-dir") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${token}` };
      stateDir = val;
      continue;
    }
    if (token === "--max-steps") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${token}` };
      const parsed = Number.parseInt(val, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return { command, json, error: `Invalid --max-steps value: ${val}` };
      }
      maxSteps = parsed;
      continue;
    }
    if (token === "--prompt" || token === "-p") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${token}` };
      promptFlag = val;
      continue;
    }
    if (token === "--host") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${token}` };
      host = val;
      continue;
    }
    if (token === "--port") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${token}` };
      const parsedPort = Number.parseInt(val, 10);
      if (!Number.isFinite(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        return { command, json, error: `Invalid --port value: ${val}` };
      }
      port = parsedPort;
      continue;
    }
    if (token === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith("-")) {
      return { command, json, error: `Unknown flag: ${token}` };
    }

    positional.push(token);
    i += 1;
  }

  const prompt =
    promptFlag ?? (positional.length > 0 ? positional.join(" ") : undefined);

  return {
    command,
    json,
    sessionId,
    modelId,
    workspaceDir,
    stateDir,
    maxSteps,
    host,
    port,
    prompt,
  };
}

function formatHelpText(): string {
  return [
    `harness v${CLI_VERSION} — Universal Multi-Channel Agent Harness`,
    "",
    "Usage:",
    "  harness [options]                  Start interactive Ink TUI",
    "  harness ask [--json] <prompt>      Run a one-shot agent turn",
    "  harness rpc [options]              Start stdio JSON-RPC 2.0 server",
    "  harness acp [options]              Start IDE ACP stdio JSON-RPC 2.0 adapter",
    "  harness web [--port <n>]           Start Gateway with thin Web UI bundle",
    "  harness gateway [--port <n>]       Start local-first HTTP/SSE/WS Gateway",
    "  harness undo [--json]              Undo last ShadowGit workspace snapshot",
    "  harness redo [--json]              Redo last undone ShadowGit snapshot",
    "",
    "Options:",
    "  -s, --session <id>                 Session ID to resume or create",
    "  -m, --model <id>                   Language model ID (or HARNESS_MODEL)",
    "  -w, --workspace <dir>              Workspace root directory (default: cwd)",
    "      --state-dir <dir>              State storage directory (default: ~/.harness)",
    "      --max-steps <n>                Maximum agent loop steps per turn",
    "      --host <addr>                  Bind address for gateway/web (default: 127.0.0.1)",
    "      --port <n>                     Bind port for gateway/web (default: 18789)",
    "      --json                         Emit structured JSON output",
    "  -h, --help                         Show this help message",
    "  -v, --version                      Show version",
    "",
    "TUI & RPC Slash Commands:",
    "  /undo      Restore workspace to previous ShadowGit snapshot",
    "  /redo      Re-apply undone ShadowGit snapshot",
    "  /compact   Compact active session context",
    "  /handoff   Summarize session and seed a fresh handoff session",
    "  /clear     Clear transcript view (TUI)",
    "  /help      Show command help",
    "  /exit      Exit TUI",
    "",
  ].join("\n");
}

function createDefaultRegistry(stateDir: string): ToolRegistry {
  const registry = new ToolRegistry();
  const resultOffloader = new ResultOffloader({
    offloadDir: join(stateDir, "tool-results"),
  });
  for (const t of createBuiltinTools({ registry, resultOffloader })) {
    registry.register(t);
  }
  return registry;
}

function resolveModel(
  modelId: string | undefined,
  override?: LanguageModel,
): LanguageModel {
  if (override) return override;
  return (modelId ?? process.env.HARNESS_MODEL ?? DEFAULT_MODEL) as LanguageModel;
}

function createRuntime(
  parsed: ParsedCliArgs,
  overrides: CliRuntimeOverrides,
) {
  const workspaceDir = resolve(parsed.workspaceDir ?? process.cwd());
  const stateDir = resolve(parsed.stateDir ?? join(homedir(), ".harness"));
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(stateDir, "sessions"), { recursive: true });

  const ownsStore = !overrides.store;
  const store = overrides.store ?? new SqliteStore(join(stateDir, "state.db"));

  const ownsBus = !overrides.eventBus;
  const eventBus = overrides.eventBus ?? new EventBus();

  const ownsLane = !overrides.laneScheduler;
  const laneScheduler =
    overrides.laneScheduler ?? new LaneScheduler({ eventBus });

  const shadowGit =
    overrides.shadowGit ??
    new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir,
    });

  const registry = overrides.toolRegistry ?? createDefaultRegistry(stateDir);
  const resultOffloader = new ResultOffloader({
    offloadDir: join(stateDir, "tool-results"),
  });

  const trees = new Map<SessionId, JsonlTree>();
  const getTree = (sessionId: SessionId): JsonlTree => {
    const existing = trees.get(sessionId);
    if (existing) return existing;
    const tree = new JsonlTree(join(stateDir, "sessions", `${sessionId}.jsonl`));
    trees.set(sessionId, tree);
    return tree;
  };

  const model = resolveModel(parsed.modelId, overrides.model);

  const engine = new AgentEngine({
    model,
    eventBus,
    laneScheduler,
    store,
    getTree,
    toolRegistry: registry,
    resultOffloader,
    workspaceDir,
    maxSteps: parsed.maxSteps,
    createToolExecutor: (opts) =>
      new StreamingToolExecutor({
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        workspaceDir: opts.workspaceDir,
        registry,
        abortSignal: opts.abortSignal,
        permissionCeiling: opts.permissionCeiling,
        agentDepth: opts.agentDepth,
        parentSessionId: opts.parentSessionId,
        eventBus: opts.eventBus,
      }),
  });

  return {
    workspaceDir,
    stateDir,
    store,
    eventBus,
    laneScheduler,
    shadowGit,
    getTree,
    engine,
    cleanup() {
      if (ownsLane) laneScheduler.dispose();
      if (ownsBus) eventBus.clear();
      if (ownsStore) store.close();
    },
  };
}

/**
 * Main CLI entrypoint supporting interactive Ink TUI, `ask [--json]`, `rpc`,
 * `undo`, and `redo`.
 */
export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  overrides: CliRuntimeOverrides = {},
): Promise<number> {
  const stdout = overrides.stdout ?? process.stdout;
  const stderr = overrides.stderr ?? process.stderr;
  const stdin = overrides.stdin ?? process.stdin;

  const parsed = parseCliArgs(argv);

  if (parsed.error) {
    if (parsed.json) {
      stdout.write(`${JSON.stringify({ ok: false, error: parsed.error })}\n`);
    } else {
      stderr.write(`Error: ${parsed.error}\n`);
    }
    return 1;
  }

  if (parsed.command === "help") {
    stdout.write(formatHelpText());
    return 0;
  }

  if (parsed.command === "version") {
    stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }

  const runtime = createRuntime(parsed, overrides);

  try {
    if (parsed.command === "undo" || parsed.command === "redo") {
      const res =
        parsed.command === "undo"
          ? await runtime.shadowGit.undo()
          : await runtime.shadowGit.redo();
      if (parsed.json) {
        stdout.write(`${JSON.stringify(res)}\n`);
      } else if (res.ok) {
        stdout.write(
          `${parsed.command === "undo" ? "Undid" : "Redid"} snapshot ${res.index + 1}/${res.total} (${res.commitHash?.slice(0, 7) ?? ""})\n`,
        );
      } else {
        stderr.write(`${res.reason ?? `${parsed.command} failed`}\n`);
      }
      return res.ok ? 0 : 1;
    }

    if (parsed.command === "ask") {
      const prompt = parsed.prompt?.trim();
      if (!prompt) {
        const msg = "harness ask requires a prompt";
        if (parsed.json) {
          stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
        } else {
          stderr.write(`Error: ${msg}\n`);
        }
        return 1;
      }

      const sessionId = parsed.sessionId ?? crypto.randomUUID();
      const events: HarnessEvent[] = [];
      const toolCalls: Array<{
        toolCallId: string;
        toolName: string;
        ok: boolean;
        durationMs: number;
        error?: string;
      }> = [];

      const unsub = runtime.eventBus.subscribe("*", (event) => {
        if (event.sessionId !== sessionId) return;
        events.push(event);
        if (event.type === "text.delta" && !parsed.json) {
          stdout.write(event.delta);
        } else if (event.type === "tool.call_completed") {
          toolCalls.push({
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ok: event.ok,
            durationMs: event.durationMs,
            error: event.error,
          });
        }
      });

      try {
        await ensureBaselineSnapshot(runtime.shadowGit, runtime.workspaceDir);
        const result = await runtime.engine.runTurn(sessionId, prompt, {
          channel: "cli",
          workspaceDir: runtime.workspaceDir,
          maxSteps: parsed.maxSteps,
        });
        await capturePostTurnSnapshot(
          runtime.shadowGit,
          runtime.workspaceDir,
          result.turnId,
        );

        if (parsed.json) {
          stdout.write(
            `${JSON.stringify({
              ok: true,
              sessionId: result.sessionId,
              turnId: result.turnId,
              text: result.text,
              usage: result.usage,
              steps: result.steps,
              compacted: result.compacted,
              compactionTier: result.compactionTier,
              handoffSummary: result.handoffSummary,
              toolCalls,
              events,
            })}\n`,
          );
        } else if (!result.text.endsWith("\n")) {
          stdout.write("\n");
        }
        return 0;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (parsed.json) {
          stdout.write(
            `${JSON.stringify({ ok: false, sessionId, error: message, events })}\n`,
          );
        } else {
          stderr.write(`\nError: ${message}\n`);
        }
        return 1;
      } finally {
        unsub();
      }
    }

    if (parsed.command === "rpc") {
      const sessionId = parsed.sessionId ?? "default";
      const server = new JsonRpcServer({
        engine: runtime.engine,
        eventBus: runtime.eventBus,
        laneScheduler: runtime.laneScheduler,
        shadowGit: runtime.shadowGit,
        store: runtime.store,
        getTree: runtime.getTree,
        workspaceDir: runtime.workspaceDir,
        defaultSessionId: sessionId,
        input: stdin,
        output: stdout,
      });
      server.start();
      await server.waitUntilClosed();
      return 0;
    }

    if (parsed.command === "acp") {
      const acp = new AcpAdapter({
        engine: runtime.engine,
        eventBus: runtime.eventBus,
        laneScheduler: runtime.laneScheduler,
        workspaceDir: runtime.workspaceDir,
        input: stdin,
        output: stdout,
        agentVersion: CLI_VERSION,
      });
      acp.start();
      await acp.waitUntilClosed();
      return 0;
    }

    if (parsed.command === "web" || parsed.command === "gateway") {
      const gateway = new GatewayServer({
        hostname: parsed.host ?? DEFAULT_GATEWAY_HOST,
        port: parsed.port ?? DEFAULT_GATEWAY_PORT,
        eventBus: runtime.eventBus,
        laneScheduler: runtime.laneScheduler,
        agentEngine: runtime.engine,
        store: runtime.store,
      });
      if (parsed.command === "web") {
        mountWebUi(gateway, {
          defaultSessionId: parsed.sessionId ?? "web-default",
        });
      }
      const info = await gateway.start();
      stdout.write(
        parsed.json
          ? `${JSON.stringify({ ok: true, mode: parsed.command, ...info })}\n`
          : `Harness ${parsed.command} listening on ${info.url}\n`,
      );

      await new Promise<void>((resolve) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve();
        };
        if (overrides.abortSignal?.aborted) {
          resolve();
          return;
        }
        overrides.abortSignal?.addEventListener("abort", stop, { once: true });
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
      await gateway.stop();
      return 0;
    }

    // Default: interactive Ink TUI
    const sessionId = parsed.sessionId ?? "default";
    await runInkTui(
      {
        engine: runtime.engine,
        eventBus: runtime.eventBus,
        laneScheduler: runtime.laneScheduler,
        shadowGit: runtime.shadowGit,
        store: runtime.store,
        getTree: runtime.getTree,
        sessionId,
        workspaceDir: runtime.workspaceDir,
        initialPrompt: parsed.prompt,
      },
      {
        stdin: stdin as NodeJS.ReadStream,
        stdout: stdout as NodeJS.WriteStream,
        stderr: stderr as NodeJS.WriteStream,
      },
    );
    return 0;
  } finally {
    runtime.cleanup();
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) {
        process.exit(code);
      }
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal error: ${message}\n`);
      process.exit(1);
    });
}

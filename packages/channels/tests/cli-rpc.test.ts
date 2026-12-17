import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { MockLanguageModelV3 } from "ai/test";
import { render } from "ink";
import React from "react";
import { z } from "zod";
import {
  AgentEngine,
  EventBus,
  LaneScheduler,
} from "../../core/src/index";
import {
  CheckpointManager,
  JsonlTree,
  ShadowGit,
  SqliteStore,
} from "../../storage/src/index";
import {
  StreamingToolExecutor,
  ToolRegistry,
  defineTool,
} from "../../tools/src/index";
import {
  DEFAULT_DESKTOP_CORS_ORIGINS,
  createGatewayRuntime,
  createRuntime,
  parseCliArgs,
  runCli,
} from "../../cli/src/index";
import {
  App,
  JsonRpcServer,
  capturePostTurnSnapshot,
  ensureBaselineSnapshot,
  executeSlashCommand,
  isSlashCommand,
} from "../src/index";

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeTextStream(chunks: Array<Record<string, unknown>>) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function usageV3(input = 10, output = 5) {
  return {
    inputTokens: {
      total: input,
      noCache: input,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: {
      total: output,
      text: output,
      reasoning: 0,
    },
  };
}

class MemoryWritable extends PassThrough {
  private chunks: string[] = [];

  constructor() {
    super();
    this.on("data", (chunk: Buffer | string) => {
      this.chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
  }

  getText(): string {
    return this.chunks.join("");
  }

  getLines(): string[] {
    return this.getText()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 15,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe("CLI & Headless JSON-RPC", () => {
  test("harness ask --json runs a turn with tools and outputs structured JSON", async () => {
    const dir = createTempDir("harness-cli-ask-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "hello.txt"), "initial", "utf8");

    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "echo_tool",
        description: "Echoes text",
        inputSchema: z.object({ text: z.string() }),
        isConcurrencySafe: true,
        isReadOnly: true,
        permission: "allow",
        execute: async (input) => `echo:${input.text}`,
      }),
    );

    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "Checking... " },
              { type: "text-end", id: "t1" },
              {
                type: "tool-call",
                toolCallId: "tc-1",
                toolName: "echo_tool",
                input: JSON.stringify({ text: "ping" }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage: usageV3(12, 6),
              },
            ]),
          };
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "All good." },
            { type: "text-end", id: "t2" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(18, 4),
            },
          ]),
        };
      },
    });

    const stdout = new MemoryWritable();
    const stderr = new MemoryWritable();

    try {
      const code = await runCli(
        [
          "ask",
          "--json",
          "--workspace",
          workspace,
          "--state-dir",
          stateDir,
          "--session",
          "ask-sess-1",
          "Please",
          "echo",
          "ping",
        ],
        {
          model,
          toolRegistry: registry,
          stdout,
          stderr,
        },
      );

      expect(code).toBe(0);
      expect(stderr.getText()).toBe("");

      const payload = JSON.parse(stdout.getText().trim()) as {
        ok: boolean;
        sessionId: string;
        turnId: string;
        text: string;
        steps: number;
        usage: { inputTokens: number; outputTokens: number };
        toolCalls: Array<{ toolName: string; ok: boolean }>;
      };

      expect(payload.ok).toBe(true);
      expect(payload.sessionId).toBe("ask-sess-1");
      expect(payload.turnId).toBeTruthy();
      expect(payload.text).toBe("Checking... All good.");
      expect(payload.steps).toBe(2);
      expect(payload.usage.inputTokens).toBe(30);
      expect(payload.usage.outputTokens).toBe(10);
      expect(payload.toolCalls).toHaveLength(1);
      expect(payload.toolCalls[0]?.toolName).toBe("echo_tool");
      expect(payload.toolCalls[0]?.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("harness rpc streams EventBus notifications and handles /undo + /redo + /compact + /handoff", async () => {
    const dir = createTempDir("harness-rpc-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    const store = new SqliteStore(join(stateDir, "state.db"));
    const tree = new JsonlTree(join(stateDir, "sess-rpc.jsonl"));
    const shadowGit = new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir: workspace,
    });
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });

    try {
      writeFileSync(join(dir, "dummy"), "");
      await Bun.$`mkdir -p ${workspace}`.quiet();
      writeFileSync(join(workspace, "app.ts"), "export const v = 1;\n", "utf8");
      // Initial baseline snapshot
      await shadowGit.captureSnapshot(workspace, "baseline");

      const registry = new ToolRegistry();
      registry.register(
        defineTool({
          name: "bump_version",
          description: "Updates app.ts",
          inputSchema: z.object({ version: z.number() }),
          isConcurrencySafe: false,
          isReadOnly: false,
          permission: "allow",
          execute: async (input) => {
            writeFileSync(
              join(workspace, "app.ts"),
              `export const v = ${input.version};\n`,
              "utf8",
            );
            return `updated:${input.version}`;
          },
        }),
      );

      let step = 0;
      const model = new MockLanguageModelV3({
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              stream: makeTextStream([
                { type: "stream-start", warnings: [] },
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: "Updating " },
                { type: "text-end", id: "t1" },
                {
                  type: "tool-call",
                  toolCallId: "tc-bump",
                  toolName: "bump_version",
                  input: JSON.stringify({ version: 2 }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage: usageV3(15, 7),
                },
              ]),
            };
          }
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t2" },
              { type: "text-delta", id: "t2", delta: "done." },
              { type: "text-end", id: "t2" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(20, 5),
              },
            ]),
          };
        },
      });

      const engine = new AgentEngine({
        model,
        eventBus,
        laneScheduler,
        store,
        tree,
        toolRegistry: registry,
        workspaceDir: workspace,
        createToolExecutor: (opts) =>
          new StreamingToolExecutor({
            sessionId: opts.sessionId,
            turnId: opts.turnId,
            workspaceDir: opts.workspaceDir,
            registry,
            abortSignal: opts.abortSignal,
            permissionCeiling: opts.permissionCeiling,
            eventBus: opts.eventBus,
          }),
      });

      const input = new PassThrough();
      const output = new MemoryWritable();

      const server = new JsonRpcServer({
        engine,
        eventBus,
        laneScheduler,
        shadowGit,
        store,
        tree,
        workspaceDir: workspace,
        defaultSessionId: "sess-rpc",
        input,
        output,
      });
      server.start();

      // 1. Trigger turn.run
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "turn.run",
          params: { input: "Bump version to 2" },
        })}\n`,
      );

      await waitFor(() =>
        output.getLines().some((l) => {
          const parsed = JSON.parse(l) as { id?: number };
          return parsed.id === 1;
        }),
      );

      expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
        "export const v = 2;\n",
      );

      const messages1 = output.getLines().map((l) => JSON.parse(l) as Record<string, unknown>);
      const eventTypes = messages1
        .filter((m) => m.method === "event")
        .map((m) => (m.params as { type: string }).type);

      expect(eventTypes).toContain("turn.started");
      expect(eventTypes).toContain("text.delta");
      expect(eventTypes).toContain("tool.call_started");
      expect(eventTypes).toContain("tool.call_completed");
      expect(eventTypes).toContain("turn.completed");

      const turnResponse = messages1.find((m) => m.id === 1) as {
        result: { text: string; steps: number };
      };
      expect(turnResponse.result.text).toBe("Updating done.");
      expect(turnResponse.result.steps).toBe(2);

      // 2. Execute /undo via JSON-RPC command
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "command",
          params: { command: "/undo" },
        })}\n`,
      );

      await waitFor(() =>
        output.getLines().some((l) => {
          const parsed = JSON.parse(l) as { id?: number };
          return parsed.id === 2;
        }),
      );

      expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
        "export const v = 1;\n",
      );

      // 3. Execute /redo via JSON-RPC workspace.redo
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "workspace.redo",
        })}\n`,
      );

      await waitFor(() =>
        output.getLines().some((l) => {
          const parsed = JSON.parse(l) as { id?: number };
          return parsed.id === 3;
        }),
      );

      expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
        "export const v = 2;\n",
      );

      // 4. Execute /compact and /handoff
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "command",
          params: { command: "/compact", sessionId: "sess-rpc" },
        })}\n`,
      );
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "command",
          params: { command: "/handoff", sessionId: "sess-rpc" },
        })}\n`,
      );

      await waitFor(() =>
        output.getLines().some((l) => {
          const parsed = JSON.parse(l) as { id?: number };
          return parsed.id === 5;
        }),
      );

      const allMsgs = output.getLines().map((l) => JSON.parse(l) as Record<string, unknown>);
      const compactRes = allMsgs.find((m) => m.id === 4) as {
        result: { ok: boolean; command: string };
      };
      expect(compactRes.result.ok).toBe(true);

      const handoffRes = allMsgs.find((m) => m.id === 5) as {
        result: {
          ok: boolean;
          newSessionId: string;
          handoffSummary: string;
        };
      };
      expect(handoffRes.result.ok).toBe(true);
      expect(handoffRes.result.newSessionId).toBeTruthy();
      expect(handoffRes.result.handoffSummary.length).toBeGreaterThan(0);

      // 5. Unknown method + invalid JSON + shutdown
      input.write("not-valid-json\n");
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "nope" })}\n`,
      );
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "shutdown" })}\n`,
      );

      await server.waitUntilClosed();
      const finalMsgs = output.getLines().map((l) => JSON.parse(l) as Record<string, unknown>);
      const parseErr = finalMsgs.find(
        (m) => (m.error as { code?: number } | undefined)?.code === -32700,
      );
      const methodErr = finalMsgs.find((m) => m.id === 6) as {
        error: { code: number };
      };
      const shutdownRes = finalMsgs.find((m) => m.id === 7) as {
        result: { ok: boolean };
      };

      expect(parseErr).toBeDefined();
      expect(methodErr.error.code).toBe(-32601);
      expect(shutdownRes.result.ok).toBe(true);
    } finally {
      laneScheduler.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Ink App.tsx renders streaming output, tool status, and handles /undo slash command", async () => {
    const dir = createTempDir("harness-tui-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    const store = new SqliteStore(join(stateDir, "state.db"));
    const tree = new JsonlTree(join(stateDir, "sess-tui.jsonl"));
    const shadowGit = new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir: workspace,
    });
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });

    try {
      await Bun.$`mkdir -p ${workspace}`.quiet();
      writeFileSync(join(workspace, "note.txt"), "v1", "utf8");
      await shadowGit.captureSnapshot(workspace, "v1");

      const registry = new ToolRegistry();
      registry.register(
        defineTool({
          name: "edit_note",
          description: "Edits note.txt",
          inputSchema: z.object({ content: z.string() }),
          permission: "allow",
          execute: async (input) => {
            writeFileSync(join(workspace, "note.txt"), input.content, "utf8");
            return "note updated";
          },
        }),
      );

      let step = 0;
      const model = new MockLanguageModelV3({
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              stream: makeTextStream([
                { type: "stream-start", warnings: [] },
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: "Writing note... " },
                { type: "text-end", id: "t1" },
                {
                  type: "tool-call",
                  toolCallId: "tc-note",
                  toolName: "edit_note",
                  input: JSON.stringify({ content: "v2" }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage: usageV3(8, 4),
                },
              ]),
            };
          }
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t2" },
              { type: "text-delta", id: "t2", delta: "Finished!" },
              { type: "text-end", id: "t2" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(10, 3),
              },
            ]),
          };
        },
      });

      const engine = new AgentEngine({
        model,
        eventBus,
        laneScheduler,
        store,
        tree,
        toolRegistry: registry,
        workspaceDir: workspace,
        createToolExecutor: (opts) =>
          new StreamingToolExecutor({
            sessionId: opts.sessionId,
            turnId: opts.turnId,
            workspaceDir: opts.workspaceDir,
            registry,
            abortSignal: opts.abortSignal,
            permissionCeiling: opts.permissionCeiling,
            eventBus: opts.eventBus,
          }),
      });

      const stdout = new MemoryWritable() as unknown as NodeJS.WriteStream &
        MemoryWritable;
      const stderr = new MemoryWritable() as unknown as NodeJS.WriteStream &
        MemoryWritable;
      const stdin = new PassThrough() as unknown as NodeJS.ReadStream &
        PassThrough;
      Object.assign(stdout, { columns: 100, rows: 30, isTTY: true });
      Object.assign(stdin, { isTTY: true, setRawMode: () => {} });

      const instance = render(
        React.createElement(App, {
          engine,
          eventBus,
          laneScheduler,
          shadowGit,
          store,
          tree,
          sessionId: "sess-tui",
          workspaceDir: workspace,
          initialPrompt: "Update note",
        }),
        {
          stdout,
          stderr,
          stdin,
          patchConsole: false,
          debug: true,
        },
      );

      await waitFor(() => stdout.getText().includes("Finished!"));
      expect(stdout.getText()).toContain("edit_note");
      expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("v2");

      // Send /undo via stdin
      stdin.write("/undo\r");
      await waitFor(() => stdout.getText().includes("Undid workspace"));
      expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("v1");

      // Verify executeSlashCommand /redo
      const redoRes = await executeSlashCommand("/redo", {
        sessionId: "sess-tui",
        workspaceDir: workspace,
        shadowGit,
        store,
        tree,
        eventBus,
      });
      expect(redoRes.ok).toBe(true);
      expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("v2");

      instance.unmount();
    } finally {
      laneScheduler.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("harness rpc subprocess handles ping, /undo, and shutdown over stdio", async () => {
    const dir = createTempDir("harness-subproc-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    await Bun.$`mkdir -p ${workspace}`.quiet();
    writeFileSync(join(workspace, "file.txt"), "one", "utf8");

    const shadowGit = new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir: workspace,
    });
    await shadowGit.captureSnapshot(workspace, "snap-1");
    writeFileSync(join(workspace, "file.txt"), "two", "utf8");
    await shadowGit.captureSnapshot(workspace, "snap-2");

    const cliEntry = resolve(import.meta.dir, "../../cli/src/index.ts");
    const proc = Bun.spawn(
      [
        process.execPath,
        "run",
        cliEntry,
        "rpc",
        "--workspace",
        workspace,
        "--state-dir",
        stateDir,
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    try {
      const payload = [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "command",
          params: { command: "/undo" },
        }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "shutdown" }),
      ].join("\n") + "\n";

      proc.stdin.write(payload);
      proc.stdin.end();

      const [stdoutText, stderrText, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      expect(exitCode).toBe(0);
      expect(stderrText.trim()).toBe("");
      const lines = stdoutText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { id?: number; result?: Record<string, unknown> });

      expect(lines.find((l) => l.id === 1)?.result?.ok).toBe(true);
      expect(lines.find((l) => l.id === 2)?.result?.ok).toBe(true);
      expect(lines.find((l) => l.id === 3)?.result?.ok).toBe(true);
      expect(existsSync(join(workspace, "file.txt"))).toBe(true);
      expect(readFileSync(join(workspace, "file.txt"), "utf8")).toBe("one");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("harness ask --json reports structured error on failure and --help exits 0", async () => {
    const dir = createTempDir("harness-cli-err-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });

    const failingModel = new MockLanguageModelV3({
      doStream: async () => {
        throw new Error("Simulated model failure");
      },
    });

    const stdout = new MemoryWritable();
    const stderr = new MemoryWritable();

    try {
      const code = await runCli(
        [
          "ask",
          "--json",
          "--workspace",
          workspace,
          "--state-dir",
          stateDir,
          "fail please",
        ],
        {
          model: failingModel,
          stdout,
          stderr,
        },
      );
      expect(code).toBe(1);
      const errJson = JSON.parse(stdout.getText().trim()) as {
        ok: boolean;
        error: string;
      };
      expect(errJson.ok).toBe(false);
      expect(errJson.error).toContain("Simulated model failure");

      const helpOut = new MemoryWritable();
      const helpCode = await runCli(["--help"], { stdout: helpOut });
      expect(helpCode).toBe(0);
      expect(helpOut.getText()).toContain("harness ask [--json]");
      expect(helpOut.getText()).toContain("harness rpc");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("harness rpc supports mid-turn turn.steer injection", async () => {
    const dir = createTempDir("harness-rpc-steer-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });

    const store = new SqliteStore(join(stateDir, "state.db"));
    const tree = new JsonlTree(join(stateDir, "steer.jsonl"));
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });

    let toolStartedResolve!: () => void;
    const toolStarted = new Promise<void>((r) => {
      toolStartedResolve = r;
    });
    let allowToolFinishResolve!: () => void;
    const allowToolFinish = new Promise<void>((r) => {
      allowToolFinishResolve = r;
    });

    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "slow_tool",
        description: "Waits until released",
        inputSchema: z.object({}),
        permission: "allow",
        execute: async () => {
          toolStartedResolve();
          await allowToolFinish;
          return "slow-done";
        },
      }),
    );

    const seenMessages: unknown[] = [];
    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async (opts) => {
        step += 1;
        seenMessages.push(opts.prompt);
        if (step === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "tc-slow",
                toolName: "slow_tool",
                input: JSON.stringify({}),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage: usageV3(10, 4),
              },
            ]),
          };
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "Steered!" },
            { type: "text-end", id: "t2" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(12, 3),
            },
          ]),
        };
      },
    });

    const engine = new AgentEngine({
      model,
      eventBus,
      laneScheduler,
      store,
      tree,
      toolRegistry: registry,
      workspaceDir: workspace,
      createToolExecutor: (opts) =>
        new StreamingToolExecutor({
          sessionId: opts.sessionId,
          turnId: opts.turnId,
          workspaceDir: opts.workspaceDir,
          registry,
          abortSignal: opts.abortSignal,
          permissionCeiling: opts.permissionCeiling,
          eventBus: opts.eventBus,
        }),
    });

    const input = new PassThrough();
    const output = new MemoryWritable();
    const server = new JsonRpcServer({
      engine,
      eventBus,
      laneScheduler,
      store,
      tree,
      workspaceDir: workspace,
      defaultSessionId: "sess-steer",
      input,
      output,
    });

    try {
      server.start();
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "turn.run",
          params: { input: "Start slow work" },
        })}\n`,
      );

      await toolStarted;

      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "turn.steer",
          params: { input: "Focus on summary only" },
        })}\n`,
      );

      await waitFor(() =>
        output.getLines().some((l) => (JSON.parse(l) as { id?: number }).id === 2),
      );

      allowToolFinishResolve();

      await waitFor(() =>
        output.getLines().some((l) => (JSON.parse(l) as { id?: number }).id === 1),
      );

      const secondPromptJson = JSON.stringify(seenMessages[1]);
      expect(secondPromptJson).toContain("Focus on summary only");

      server.stop();
      await server.waitUntilClosed();
    } finally {
      laneScheduler.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serializes concurrent ShadowGit snapshot/undo/redo ops without index.lock failure", async () => {
    const dir = createTempDir("harness-shadow-lock-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "count.txt"), "0", "utf8");

    const shadowGit = new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir: workspace,
    });

    try {
      const ops = [
        ensureBaselineSnapshot(shadowGit, workspace),
        ensureBaselineSnapshot(shadowGit, workspace),
        capturePostTurnSnapshot(shadowGit, workspace, "t-1"),
        executeSlashCommand("/undo", {
          sessionId: "s-lock",
          workspaceDir: workspace,
          shadowGit,
        }),
        executeSlashCommand("/redo", {
          sessionId: "s-lock",
          workspaceDir: workspace,
          shadowGit,
        }),
      ];

      const results = await Promise.all(ops);
      const undoRes = results[3] as { ok: boolean };
      const redoRes = results[4] as { ok: boolean };
      expect(undoRes.ok).toBe(true);
      expect(redoRes.ok).toBe(true);

      const history = await shadowGit.getHistory();
      expect(history.commits).toHaveLength(2);
      expect(history.cursor).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("App.tsx routes pasted multi-line input sequentially into steer without launching concurrent turns", async () => {
    const dir = createTempDir("harness-tui-multiline-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "a.txt"), "init", "utf8");

    const store = new SqliteStore(join(stateDir, "state.db"));
    const tree = new JsonlTree(join(stateDir, "tui-ml.jsonl"));
    const shadowGit = new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir: workspace,
    });
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });

    let toolStartedResolve!: () => void;
    const toolStarted = new Promise<void>((r) => {
      toolStartedResolve = r;
    });
    let allowToolFinishResolve!: () => void;
    const allowToolFinish = new Promise<void>((r) => {
      allowToolFinishResolve = r;
    });

    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "pause_tool",
        description: "Pauses until released",
        inputSchema: z.object({}),
        permission: "allow",
        execute: async () => {
          toolStartedResolve();
          await allowToolFinish;
          return "resumed";
        },
      }),
    );

    let turnStartedCount = 0;
    eventBus.subscribe("turn.started", () => {
      turnStartedCount += 1;
    });

    const seenPrompts: unknown[] = [];
    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async (opts) => {
        step += 1;
        seenPrompts.push(opts.prompt);
        if (step === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "tc-pause",
                toolName: "pause_tool",
                input: JSON.stringify({}),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage: usageV3(10, 4),
              },
            ]),
          };
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "Multiline steered!" },
            { type: "text-end", id: "t2" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(12, 4),
            },
          ]),
        };
      },
    });

    const engine = new AgentEngine({
      model,
      eventBus,
      laneScheduler,
      store,
      tree,
      toolRegistry: registry,
      workspaceDir: workspace,
      createToolExecutor: (opts) =>
        new StreamingToolExecutor({
          sessionId: opts.sessionId,
          turnId: opts.turnId,
          workspaceDir: opts.workspaceDir,
          registry,
          abortSignal: opts.abortSignal,
          permissionCeiling: opts.permissionCeiling,
          eventBus: opts.eventBus,
        }),
    });

    const stdout = new MemoryWritable() as unknown as NodeJS.WriteStream &
      MemoryWritable;
    const stderr = new MemoryWritable() as unknown as NodeJS.WriteStream &
      MemoryWritable;
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream &
      PassThrough;
    Object.assign(stdout, { columns: 100, rows: 30, isTTY: true });
    Object.assign(stdin, { isTTY: true, setRawMode: () => {} });

    const instance = render(
      React.createElement(App, {
        engine,
        eventBus,
        laneScheduler,
        shadowGit,
        store,
        tree,
        sessionId: "sess-tui-ml",
        workspaceDir: workspace,
      }),
      {
        stdout,
        stderr,
        stdin,
        patchConsole: false,
        debug: true,
      },
    );

    try {
      // Paste two lines in one chunk while idle
      stdin.write("First line\nSecond steer line\r");

      await toolStarted;
      await waitFor(() => stdout.getText().includes("[steer] Second steer line"));
      expect(turnStartedCount).toBe(1);

      allowToolFinishResolve();
      await waitFor(() => stdout.getText().includes("Multiline steered!"));

      expect(turnStartedCount).toBe(1);
      expect(JSON.stringify(seenPrompts[1])).toContain("Second steer line");
      instance.unmount();
    } finally {
      laneScheduler.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("harness rpc rejects idle turn.steer and cancels all pipelined same-session turns on turn.cancel", async () => {
    const dir = createTempDir("harness-rpc-cancel-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });

    const store = new SqliteStore(join(stateDir, "state.db"));
    const tree = new JsonlTree(join(stateDir, "cancel.jsonl"));
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });

    let stepEnteredResolve!: () => void;
    const stepEntered = new Promise<void>((r) => {
      stepEnteredResolve = r;
    });

    const model = new MockLanguageModelV3({
      doStream: async (opts) => {
        stepEnteredResolve();
        await new Promise<void>((resolve, reject) => {
          const signal = opts.abortSignal;
          if (!signal) {
            resolve();
            return;
          }
          if (signal.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(1, 1),
            },
          ]),
        };
      },
    });

    const engine = new AgentEngine({
      model,
      eventBus,
      laneScheduler,
      store,
      tree,
      workspaceDir: workspace,
      maxRetries: 0,
    });

    const input = new PassThrough();
    const output = new MemoryWritable();
    const server = new JsonRpcServer({
      engine,
      eventBus,
      laneScheduler,
      store,
      tree,
      workspaceDir: workspace,
      defaultSessionId: "sess-cancel",
      input,
      output,
    });

    try {
      server.start();

      // 1. Idle turn.steer must not silently drop input or claim queued: true
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "turn.steer",
          params: { input: "Should not drop" },
        })}\n`,
      );
      await waitFor(() =>
        output.getLines().some((l) => (JSON.parse(l) as { id?: number }).id === 1),
      );
      const idleSteerRes = JSON.parse(
        output.getLines().find((l) => (JSON.parse(l) as { id?: number }).id === 1)!,
      ) as { result: { queued: boolean; reason?: string } };
      expect(idleSteerRes.result.queued).toBe(false);
      expect(idleSteerRes.result.reason).toBe("no_active_turn");

      // 2. Pipeline two turn.run calls on the same sessionId, then cancel
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "turn.run",
          params: { input: "First turn" },
        })}\n`,
      );
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "turn.run",
          params: { input: "Second pipelined turn" },
        })}\n`,
      );

      await stepEntered;

      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "turn.cancel",
        })}\n`,
      );

      await waitFor(() => {
        const ids = new Set(
          output
            .getLines()
            .map((l) => (JSON.parse(l) as { id?: number }).id)
            .filter((v): v is number => v !== undefined),
        );
        return ids.has(2) && ids.has(3) && ids.has(4);
      });

      const msgs = output.getLines().map((l) => JSON.parse(l) as Record<string, unknown>);
      const res2 = msgs.find((m) => m.id === 2) as { error?: { code: number } };
      const res3 = msgs.find((m) => m.id === 3) as { error?: { code: number } };
      const res4 = msgs.find((m) => m.id === 4) as { result?: { cancelled: boolean } };

      expect(res4.result?.cancelled).toBe(true);
      expect(res2.error).toBeDefined();
      expect(res3.error).toBeDefined();

      server.stop();
      await server.waitUntilClosed();
    } finally {
      laneScheduler.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("executeSlashCommand handles /mode and /model callbacks and validation", async () => {
    const dir = createTempDir("harness-slash-mode-");
    const modes: string[] = [];
    const models: string[] = [];

    try {
      const invalidMode = await executeSlashCommand("/mode bogus", {
        sessionId: "s-mode",
        workspaceDir: dir,
      });
      expect(invalidMode.handled).toBe(true);
      expect(invalidMode.ok).toBe(false);

      const okMode = await executeSlashCommand("/mode classifier_auto", {
        sessionId: "s-mode",
        workspaceDir: dir,
        onModeChange: (mode) => {
          modes.push(mode);
        },
      });
      expect(okMode.handled).toBe(true);
      expect(okMode.ok).toBe(true);
      expect(modes).toEqual(["classifier_auto"]);

      const deniedMode = await executeSlashCommand("/mode full_auto", {
        sessionId: "s-mode",
        workspaceDir: dir,
        onModeChange: () => {
          throw new Error("full_auto requires active sandbox");
        },
      });
      expect(deniedMode.handled).toBe(true);
      expect(deniedMode.ok).toBe(false);
      expect(deniedMode.message).toContain("sandbox");

      const okModel = await executeSlashCommand("/model claude-sonnet-4-6", {
        sessionId: "s-mode",
        workspaceDir: dir,
        onModelChange: (modelId) => {
          models.push(modelId);
        },
      });
      expect(okModel.handled).toBe(true);
      expect(okModel.ok).toBe(true);
      expect(models).toEqual(["claude-sonnet-4-6"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("App.tsx displays [mode]/[model], cycles modes on Shift+Tab, and handles interactive permission.requested prompts", async () => {
    const dir = createTempDir("harness-tui-approval-");
    const workspace = join(dir, "ws");
    mkdirSync(workspace, { recursive: true });

    const eventBus = new EventBus();
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: makeTextStream([
          { type: "stream-start", warnings: [] },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: usageV3(1, 1),
          },
        ]),
      }),
    });

    const engine = new AgentEngine({
      model,
      modelId: "claude-sonnet-4-6",
      eventBus,
      workspaceDir: workspace,
    });

    const stdout = new MemoryWritable() as unknown as NodeJS.WriteStream &
      MemoryWritable;
    const stderr = new MemoryWritable() as unknown as NodeJS.WriteStream &
      MemoryWritable;
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream &
      PassThrough;
    Object.assign(stdout, { columns: 120, rows: 30, isTTY: true });
    Object.assign(stdin, { isTTY: true, setRawMode: () => {} });

    const modeTransitions: string[] = [];
    const modelTransitions: string[] = [];
    const permissionResponses: Array<{ requestId: string; choice: string }> = [];
    const resolvedEvents: Array<{ requestId: string; decision: string }> = [];
    eventBus.subscribe("permission.resolved", (ev) => {
      resolvedEvents.push({ requestId: ev.requestId, decision: ev.decision });
    });

    const instance = render(
      React.createElement(App, {
        engine,
        eventBus,
        sessionId: "sess-tui-approval",
        workspaceDir: workspace,
        initialMode: "manual",
        initialModelId: "claude-sonnet-4-6",
        onModeChange: (nextMode) => {
          if (nextMode === "full_auto") {
            throw new Error("full_auto requires active sandbox");
          }
          modeTransitions.push(nextMode);
        },
        onModelChange: (nextModelId) => {
          modelTransitions.push(nextModelId);
        },
        onPermissionResponse: (req, choice) => {
          permissionResponses.push({ requestId: req.requestId, choice });
        },
      }),
      {
        stdout,
        stderr,
        stdin,
        patchConsole: false,
        debug: true,
      },
    );

    try {
      await waitFor(
        () =>
          stdout.getText().includes("[manual]") &&
          stdout.getText().includes("[claude-sonnet-4-6]"),
      );

      // Shift+Tab cycles manual -> agent_auto -> classifier_auto -> catches full_auto error
      stdin.write("\x1b[Z");
      await waitFor(() => stdout.getText().includes("[agent_auto]"));

      stdin.write("\x1b[Z");
      await waitFor(() => stdout.getText().includes("[classifier_auto]"));

      stdin.write("\x1b[Z");
      await waitFor(() =>
        stdout.getText().includes("full_auto requires active sandbox"),
      );
      expect(modeTransitions).toEqual(["agent_auto", "classifier_auto"]);

      // /model switches displayed model in status bar
      stdin.write("/model gpt-5.4\r");
      await waitFor(() => stdout.getText().includes("[gpt-5.4]"));
      expect(modelTransitions).toEqual(["gpt-5.4"]);

      // Emit permission.requested -> renders interactive prompt -> user responds 's' (Allow session)
      eventBus.emit({
        type: "permission.requested",
        sessionId: "sess-tui-approval",
        turnId: "t-perm-1",
        requestId: "req-perm-1",
        toolName: "Bash",
        args: { command: "bun test" },
        reason: "Requires approval",
        timestamp: Date.now(),
      });

      await waitFor(
        () =>
          stdout.getText().includes("[y] Allow once") &&
          stdout.getText().includes("[s] Allow session") &&
          stdout.getText().includes("[n] Deny"),
      );

      stdin.write("s");
      await waitFor(() => permissionResponses.length === 1);
      expect(permissionResponses[0]).toEqual({
        requestId: "req-perm-1",
        choice: "allow_session",
      });
      expect(resolvedEvents).toEqual([
        { requestId: "req-perm-1", decision: "allow" },
      ]);

      instance.unmount();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("executeSlashCommand handles /rewind, /rewind redo, and /fork", async () => {
    const dir = createTempDir("harness-slash-rewind-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });

    const store = new SqliteStore(join(stateDir, "store.db"));
    const trees = new Map<string, JsonlTree>();
    const getTree = (sid: string): JsonlTree => {
      let t = trees.get(sid);
      if (!t) {
        t = new JsonlTree(join(stateDir, `${sid}.jsonl`));
        trees.set(sid, t);
      }
      return t;
    };
    const shadowGit = new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir: workspace,
    });
    const eventBus = new EventBus();
    const checkpointManager = new CheckpointManager({
      store,
      getTree,
      shadowGit,
      eventBus,
      workspaceDir: workspace,
    });

    const sessionId = "sess-slash-rewind";
    try {
      store.createSession({
        id: sessionId,
        title: "Slash Rewind",
        channel: "cli",
        workspaceDir: workspace,
      });

      const tree = getTree(sessionId);
      writeFileSync(join(workspace, "file.txt"), "v0\n", "utf8");
      const s0 = await shadowGit.captureSnapshot(workspace, "base");

      const m1 = tree.appendEntry(null, {
        type: "message",
        role: "user",
        message: { role: "user", content: "Turn 1" },
      });
      writeFileSync(join(workspace, "file.txt"), "v1\n", "utf8");
      const s1 = await shadowGit.captureSnapshot(workspace, "t1");
      const cp1 = await checkpointManager.createCheckpoint({
        sessionId,
        entryId: m1.id,
        preTurnCommitHash: s0.commitHash,
        postTurnCommitHash: s1.commitHash,
        workspaceDir: workspace,
        promptPreview: "Turn 1 prompt",
      });

      const m2 = tree.appendEntry(cp1.entryId, {
        type: "message",
        role: "user",
        message: { role: "user", content: "Turn 2" },
      });
      writeFileSync(join(workspace, "file.txt"), "v2\n", "utf8");
      const s2 = await shadowGit.captureSnapshot(workspace, "t2");
      const cp2 = await checkpointManager.createCheckpoint({
        sessionId,
        entryId: m2.id,
        preTurnCommitHash: s1.commitHash,
        postTurnCommitHash: s2.commitHash,
        workspaceDir: workspace,
        promptPreview: "Turn 2 prompt",
      });

      // /rewind (no args) lists checkpoints
      const listRes = await executeSlashCommand("/rewind", {
        sessionId,
        workspaceDir: workspace,
        checkpointManager,
      });
      expect(listRes.handled).toBe(true);
      expect(listRes.ok).toBe(true);
      expect(listRes.message).toContain(cp1.id);
      expect(listRes.message).toContain("Turn 1 prompt");
      expect(listRes.message).toContain(cp2.id);

      // /rewind <id> both
      const rewindRes = await executeSlashCommand(`/rewind ${cp1.id} both`, {
        sessionId,
        workspaceDir: workspace,
        checkpointManager,
      });
      expect(rewindRes.handled).toBe(true);
      expect(rewindRes.ok).toBe(true);
      expect(readFileSync(join(workspace, "file.txt"), "utf8")).toBe("v1\n");
      expect(store.getSession(sessionId)?.headEntryId).toBe(cp1.entryId);

      // /rewind redo
      const redoRes = await executeSlashCommand("/rewind redo", {
        sessionId,
        workspaceDir: workspace,
        checkpointManager,
      });
      expect(redoRes.handled).toBe(true);
      expect(redoRes.ok).toBe(true);
      expect(readFileSync(join(workspace, "file.txt"), "utf8")).toBe("v2\n");
      expect(store.getSession(sessionId)?.headEntryId).toBe(cp2.entryId);

      // /fork <id> [title]
      let activeSession = sessionId;
      const forkRes = await executeSlashCommand(`/fork ${cp1.id} Experiment Branch`, {
        sessionId,
        workspaceDir: workspace,
        checkpointManager,
        onSessionChange: (nextId) => {
          activeSession = nextId;
        },
      });
      expect(forkRes.handled).toBe(true);
      expect(forkRes.ok).toBe(true);
      expect(forkRes.newSessionId).toBeTruthy();
      expect(activeSession).toBe(forkRes.newSessionId!);
      expect(store.getSession(activeSession)?.title).toBe("Experiment Branch");

      // Validation & isSlashCommand checks
      expect(isSlashCommand("/rewind")).toBe(true);
      expect(isSlashCommand("/fork")).toBe(true);

      const badScope = await executeSlashCommand(`/rewind ${cp1.id} bogus`, {
        sessionId,
        workspaceDir: workspace,
        checkpointManager,
      });
      expect(badScope.ok).toBe(false);

      const missingForkArg = await executeSlashCommand("/fork", {
        sessionId,
        workspaceDir: workspace,
        checkpointManager,
      });
      expect(missingForkArg.ok).toBe(false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("executeSlashCommand handles /plugin list|search|install|remove and harness marketplace CLI --json", async () => {
    const dir = createTempDir("harness-plugin-cli-");
    const stateDir = join(dir, "state");
    const workspace = join(dir, "workspace");
    const mktDir = join(dir, "mkt");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(mktDir, ".harness-plugin"), { recursive: true });
    mkdirSync(join(mktDir, "plugins", "demo", ".harness-plugin"), {
      recursive: true,
    });
    writeFileSync(
      join(mktDir, "plugins", "demo", ".harness-plugin", "plugin.json"),
      JSON.stringify({ name: "demo", version: "1.0.0", description: "Demo plugin" }),
      "utf8",
    );
    writeFileSync(
      join(mktDir, ".harness-plugin", "marketplace.json"),
      JSON.stringify({
        name: "acme",
        plugins: [
          {
            name: "demo",
            source: "./plugins/demo",
            description: "Demo helper plugin",
            version: "1.0.0",
            category: "utilities",
          },
        ],
      }),
      "utf8",
    );

    const captureStream = () => {
      let text = "";
      const stream = new PassThrough();
      stream.on("data", (chunk) => {
        text += chunk.toString("utf8");
      });
      return { stream, getText: () => text };
    };

    try {
      // Unconfigured /plugin returns clean handled error
      expect(isSlashCommand("/plugin")).toBe(true);
      const unconfigured = await executeSlashCommand("/plugin", {
        sessionId: "sess-plugin",
        workspaceDir: workspace,
      });
      expect(unconfigured.handled).toBe(true);
      expect(unconfigured.ok).toBe(false);

      // CLI: harness marketplace add ... --json
      const addOut = captureStream();
      const addErr = captureStream();
      const addCode = await runCli(
        [
          "marketplace",
          "add",
          "acme",
          mktDir,
          "--state-dir",
          stateDir,
          "--workspace",
          workspace,
          "--json",
        ],
        { stdout: addOut.stream, stderr: addErr.stream, sandboxActive: false },
      );
      expect(addCode).toBe(0);
      const addJson = JSON.parse(addOut.getText().trim());
      expect(addJson.ok).toBe(true);
      expect(addJson.name).toBe("acme");

      // CLI: harness marketplace search demo --json
      const searchOut = captureStream();
      const searchCode = await runCli(
        [
          "marketplace",
          "search",
          "demo",
          "--state-dir",
          stateDir,
          "--workspace",
          workspace,
          "--json",
        ],
        { stdout: searchOut.stream, stderr: captureStream().stream, sandboxActive: false },
      );
      expect(searchCode).toBe(0);
      const searchJson = JSON.parse(searchOut.getText().trim());
      expect(searchJson.ok).toBe(true);
      expect(searchJson.results.length).toBe(1);
      expect(searchJson.results[0].pluginId).toBe("demo@acme");

      // CLI: harness marketplace install demo@acme --scope project --json
      const installOut = captureStream();
      const installCode = await runCli(
        [
          "marketplace",
          "install",
          "demo@acme",
          "--scope",
          "project",
          "--state-dir",
          stateDir,
          "--workspace",
          workspace,
          "--json",
        ],
        { stdout: installOut.stream, stderr: captureStream().stream, sandboxActive: false },
      );
      expect(installCode).toBe(0);
      const installJson = JSON.parse(installOut.getText().trim());
      expect(installJson.ok).toBe(true);

      // CLI: harness marketplace list --json
      const listOut = captureStream();
      const listCode = await runCli(
        [
          "marketplace",
          "list",
          "--state-dir",
          stateDir,
          "--workspace",
          workspace,
          "--json",
        ],
        { stdout: listOut.stream, stderr: captureStream().stream, sandboxActive: false },
      );
      expect(listCode).toBe(0);
      const listJson = JSON.parse(listOut.getText().trim());
      expect(listJson.ok).toBe(true);
      expect(listJson.marketplaces.length).toBe(1);
      expect(listJson.installed.length).toBe(1);

      // CLI: harness marketplace verify --json
      const verifyOut = captureStream();
      const verifyCode = await runCli(
        [
          "marketplace",
          "verify",
          "--state-dir",
          stateDir,
          "--workspace",
          workspace,
          "--json",
        ],
        { stdout: verifyOut.stream, stderr: captureStream().stream, sandboxActive: false },
      );
      expect(verifyCode).toBe(0);
      const verifyJson = JSON.parse(verifyOut.getText().trim());
      expect(verifyJson.ok).toBe(true);
      expect(verifyJson.valid).toBe(true);

      // CLI: harness marketplace update acme --json
      const updateOut = captureStream();
      const updateCode = await runCli(
        [
          "marketplace",
          "update",
          "acme",
          "--state-dir",
          stateDir,
          "--workspace",
          workspace,
          "--json",
        ],
        { stdout: updateOut.stream, stderr: captureStream().stream, sandboxActive: false },
      );
      expect(updateCode).toBe(0);
      expect(JSON.parse(updateOut.getText().trim()).ok).toBe(true);

      // Slash command /plugin against MarketplaceManager
      const { MarketplaceManager } = await import("../../extensibility/src/index");
      const manager = new MarketplaceManager({ stateDir, workspaceDir: workspace });

      const slashList = await executeSlashCommand("/plugin list", {
        sessionId: "sess-plugin",
        workspaceDir: workspace,
        marketplaceManager: manager,
      });
      expect(slashList.handled).toBe(true);
      expect(slashList.ok).toBe(true);
      expect(slashList.message).toContain("demo@acme");
      expect(slashList.message).toContain("acme");

      const slashSearch = await executeSlashCommand("/plugin search demo", {
        sessionId: "sess-plugin",
        workspaceDir: workspace,
        marketplaceManager: manager,
      });
      expect(slashSearch.ok).toBe(true);
      expect(slashSearch.message).toContain("demo@acme");

      const slashRemove = await executeSlashCommand("/plugin remove demo@acme", {
        sessionId: "sess-plugin",
        workspaceDir: workspace,
        marketplaceManager: manager,
      });
      expect(slashRemove.ok).toBe(true);

      const slashInstall = await executeSlashCommand("/plugin install demo@acme", {
        sessionId: "sess-plugin",
        workspaceDir: workspace,
        marketplaceManager: manager,
      });
      expect(slashInstall.ok).toBe(true);

      // CLI: harness marketplace remove demo@acme --scope project --json
      const rmOut = captureStream();
      const rmCode = await runCli(
        [
          "marketplace",
          "remove",
          "demo@acme",
          "--scope",
          "project",
          "--state-dir",
          stateDir,
          "--workspace",
          workspace,
          "--json",
        ],
        { stdout: rmOut.stream, stderr: captureStream().stream, sandboxActive: false },
      );
      expect(rmCode).toBe(0);
      expect(JSON.parse(rmOut.getText().trim()).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("JsonRpcServer parity: mode/set, model/set, checkpoint/list, checkpoint/rewind, permission/resolve, marketplace/install, diff/resolve", async () => {
    const dir = createTempDir("harness-rpc-parity-");
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    const mktDir = join(dir, "mkt");
    const pluginDir = join(mktDir, "plugins", "demo");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(pluginDir, ".harness-plugin"), { recursive: true });

    writeFileSync(join(workspace, "file.txt"), "v1\n", "utf8");
    writeFileSync(
      join(mktDir, "marketplace.json"),
      JSON.stringify({
        name: "acme",
        plugins: [
          {
            name: "demo",
            source: "./plugins/demo",
            description: "Demo plugin",
            version: "1.0.0",
          },
        ],
      }),
    );
    writeFileSync(
      join(pluginDir, ".harness-plugin", "plugin.json"),
      JSON.stringify({
        name: "demo",
        version: "1.0.0",
        description: "Demo plugin",
      }),
    );

    const store = new SqliteStore(join(stateDir, "state.db"));
    const tree = new JsonlTree(join(stateDir, "sess-parity.jsonl"));
    const shadowGit = new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir: workspace,
    });
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });
    const checkpointManager = new CheckpointManager({
      store,
      tree,
      shadowGit,
      eventBus,
      workspaceDir: workspace,
    });
    const { MarketplaceManager } = await import("../../extensibility/src/index");
    const marketplaceManager = new MarketplaceManager({
      stateDir,
      workspaceDir: workspace,
    });
    await marketplaceManager.addMarketplace(
      "acme",
      { source: "directory", path: mktDir },
      "user",
    );

    const observedEvents: Array<{ type: string; [key: string]: unknown }> = [];
    const unsub = eventBus.subscribe("*", (ev) => {
      observedEvents.push(ev as unknown as { type: string; [key: string]: unknown });
    });

    const modeHistory: string[] = [];
    const modelHistory: string[] = [];
    const diffResolves: Array<Record<string, unknown>> = [];
    const permResolves: Array<Record<string, unknown>> = [];

    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        step += 1;
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: `t-${step}` },
            { type: "text-delta", id: `t-${step}`, delta: `reply-${step}` },
            { type: "text-end", id: `t-${step}` },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(10, 4),
            },
          ]),
        };
      },
    });

    const registry = new ToolRegistry();
    const engine = new AgentEngine({
      model,
      eventBus,
      laneScheduler,
      store,
      tree,
      toolRegistry: registry,
      workspaceDir: workspace,
    });

    const input = new PassThrough();
    const output = new MemoryWritable();

    const server = new JsonRpcServer({
      engine,
      eventBus,
      laneScheduler,
      shadowGit,
      checkpointManager,
      marketplaceManager,
      store,
      tree,
      workspaceDir: workspace,
      defaultSessionId: "sess-parity",
      onModeChange: (mode) => {
        modeHistory.push(mode);
        engine.setApprovalMode(mode, "sess-parity");
      },
      onModelChange: (modelId) => {
        modelHistory.push(modelId);
        engine.setModel(modelId, "sess-parity");
      },
      onDiffResolve: (payload) => {
        diffResolves.push(payload);
      },
      onPermissionResolve: (payload) => {
        permResolves.push(payload);
        return true;
      },
      input,
      output,
    });

    try {
      server.start();

      // Create two turns to generate checkpoints
      const sendRpc = async (id: number, method: string, params: Record<string, unknown>) => {
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        await waitFor(() =>
          output.getLines().some((l) => {
            const parsed = JSON.parse(l) as { id?: number };
            return parsed.id === id;
          }),
        );
        const line = output
          .getLines()
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .find((m) => m.id === id);
        return line as { result?: Record<string, unknown>; error?: { code: number; message: string } };
      };

      const baseCommit = await ensureBaselineSnapshot(shadowGit, workspace);
      await sendRpc(101, "turn.run", { sessionId: "sess-parity", input: "turn one" });
      writeFileSync(join(workspace, "file.txt"), "v2\n", "utf8");
      const post2 = await capturePostTurnSnapshot(shadowGit, workspace, "manual-2");
      const cp1 = (await checkpointManager.listCheckpoints("sess-parity"))[0];
      expect(cp1).toBeDefined();
      expect(baseCommit).toBeTruthy();
      expect(post2).toBeTruthy();

      const turn2 = await sendRpc(102, "turn.run", { sessionId: "sess-parity", input: "turn two" });
      expect(turn2.result).toBeDefined();

      // 1. mode/set
      const modeRes = await sendRpc(103, "mode/set", {
        sessionId: "sess-parity",
        mode: "agent_auto",
      });
      expect(modeRes.error).toBeUndefined();
      expect(modeRes.result?.mode).toBe("agent_auto");
      expect(modeHistory).toContain("agent_auto");
      expect(engine.getApprovalMode("sess-parity")).toBe("agent_auto");

      // 2. model/set
      const modelRes = await sendRpc(104, "model/set", {
        sessionId: "sess-parity",
        modelId: "claude-sonnet-4-6",
      });
      expect(modelRes.error).toBeUndefined();
      expect(modelRes.result?.modelId).toBe("claude-sonnet-4-6");
      expect(modelHistory).toContain("claude-sonnet-4-6");
      expect(engine.getModelId("sess-parity")).toBe("anthropic/claude-sonnet-4-6");

      // 3. checkpoint/list
      const cpListRes = await sendRpc(105, "checkpoint/list", {
        sessionId: "sess-parity",
      });
      expect(cpListRes.error).toBeUndefined();
      const checkpoints = cpListRes.result?.checkpoints as Array<{ id: string }>;
      expect(checkpoints.length).toBeGreaterThanOrEqual(2);

      // 4. checkpoint/rewind
      const targetCpId = checkpoints[0]!.id;
      const rewindRes = await sendRpc(106, "checkpoint/rewind", {
        sessionId: "sess-parity",
        checkpointId: targetCpId,
        scope: "both",
      });
      expect(rewindRes.error).toBeUndefined();
      expect(rewindRes.result?.ok).toBe(true);
      expect(rewindRes.result?.targetCheckpointId).toBe(targetCpId);

      // 5. permission/resolve (via built-in requestPermission AND onPermissionResolve)
      const permPromise = server.requestPermission({
        requestId: "req-rpc-1",
        sessionId: "sess-parity",
        turnId: "turn-rpc-1",
        toolName: "bash",
        args: { command: "ls" },
        timeoutMs: 2000,
      });
      const permRes = await sendRpc(107, "permission/resolve", {
        requestId: "req-rpc-1",
        decision: "allow",
        reason: "User approved in UI",
      });
      expect(permRes.error).toBeUndefined();
      expect(permRes.result?.ok).toBe(true);
      expect(await permPromise).toBe("allow");

      const extPermRes = await sendRpc(108, "permission/resolve", {
        requestId: "req-external-1",
        decision: "deny",
        reason: "Blocked",
        scope: "always_deny",
        rulePattern: "bash:rm *",
      });
      expect(extPermRes.error).toBeUndefined();
      expect(extPermRes.result?.ok).toBe(true);
      expect(permResolves).toEqual([
        {
          requestId: "req-external-1",
          decision: "deny",
          reason: "Blocked",
          scope: "always_deny",
          rulePattern: "bash:rm *",
        },
      ]);

      // 6. marketplace/install
      const installRes = await sendRpc(109, "marketplace/install", {
        id: "demo@acme",
        scope: "project",
        projectPath: workspace,
      });
      expect(installRes.error).toBeUndefined();
      expect(installRes.result?.ok).toBe(true);
      const installed = await marketplaceManager.listInstalled({
        scope: "project",
        projectPath: workspace,
      });
      expect(installed.some((p) => p.pluginId === "demo@acme")).toBe(true);

      // 7. diff/resolve
      const diffRes = await sendRpc(110, "diff/resolve", {
        sessionId: "sess-parity",
        path: "file.txt",
        hunkId: "hunk-1",
        resolution: "accepted",
        comment: "LGTM",
      });
      expect(diffRes.error).toBeUndefined();
      expect(diffRes.result?.ok).toBe(true);
      expect(diffResolves).toEqual([
        {
          sessionId: "sess-parity",
          path: "file.txt",
          hunkId: "hunk-1",
          resolution: "accepted",
          comment: "LGTM",
        },
      ]);
      expect(
        observedEvents.some(
          (ev) =>
            ev.type === "diff.hunk_resolved" &&
            ev.path === "file.txt" &&
            ev.hunkId === "hunk-1" &&
            ev.resolution === "accepted" &&
            ev.comment === "LGTM",
        ),
      ).toBe(true);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 111, method: "shutdown" })}\n`);
      await server.waitUntilClosed();
    } finally {
      unsub();
      laneScheduler.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseCliArgs accepts --token and createGatewayRuntime enables Desktop CORS & daemonToken auth", async () => {
    const dir = createTempDir("harness-cli-token-");
    const workspace = join(dir, "workspace");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });

    const parsed = parseCliArgs([
      "gateway",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--workspace",
      workspace,
      "--state-dir",
      stateDir,
      "--token=cli-secret-token",
    ]);
    expect(parsed.error).toBeUndefined();
    expect(parsed.command).toBe("gateway");
    expect(parsed.token).toBe("cli-secret-token");

    const runtime = await createRuntime(parsed, {
      model: new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.close();
            },
          }),
        }),
      }),
    });
    const gateway = createGatewayRuntime(runtime, {
      hostname: "127.0.0.1",
      port: 0,
      daemonToken: parsed.token,
    });

    try {
      const info = await gateway.start();
      const preflight = await fetch(`${info.url}/api/sessions`, {
        method: "OPTIONS",
        headers: { Origin: DEFAULT_DESKTOP_CORS_ORIGINS[2]! },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(
        DEFAULT_DESKTOP_CORS_ORIGINS[2]!,
      );

      const denied = await fetch(`${info.url}/api/sessions`);
      expect(denied.status).toBe(401);

      const allowed = await fetch(`${info.url}/api/sessions`, {
        headers: { Authorization: "Bearer cli-secret-token" },
      });
      expect(allowed.status).toBe(200);

      const listSpaces = await fetch(`${info.url}/api/spaces`, {
        headers: { Authorization: "Bearer cli-secret-token" },
      });
      expect(listSpaces.status).toBe(200);

      const createSpace = await fetch(`${info.url}/api/spaces`, {
        method: "POST",
        headers: {
          Authorization: "Bearer cli-secret-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          spaceId: "cli-space-1",
          name: "CLI Wired Space",
          ownerId: "alice",
        }),
      });
      expect(createSpace.status).toBe(201);

      const getSpace = await fetch(`${info.url}/api/spaces/cli-space-1`, {
        headers: { Authorization: "Bearer cli-secret-token" },
      });
      expect(getSpace.status).toBe(200);
    } finally {
      await gateway.stop();
      await runtime.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

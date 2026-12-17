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
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  EventBus,
  LaneScheduler,
  ModelRegistry,
  type HarnessEvent,
} from "@harness/core";
import { executeSlashCommand } from "@harness/channels";
import { CronScheduler } from "@harness/gateway";
import {
  ApprovalPolicyEngine,
  PermissionEngine,
} from "@harness/sandbox";
import {
  CheckpointManager,
  JsonlTree,
  ShadowGit,
  SqliteStore,
} from "@harness/storage";
import { ToolRegistry, defineTool } from "@harness/tools";
import { runCli } from "../../packages/cli/src/index";
import { PluginHost, TokenVault } from "../../packages/extensibility/src/index";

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

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 15,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe("Task 6.5 E2E Wired Runtime Integration", () => {
  test("formatHelpText documents --mode, --sandbox, /mode, /model, /rewind, and /fork", async () => {
    const stdout = new MemoryWritable();
    const stderr = new MemoryWritable();
    const code = await runCli(["--help"], { stdout, stderr });
    expect(code).toBe(0);
    const help = stdout.getText();
    expect(help).toContain("--mode");
    expect(help).toContain("--sandbox");
    expect(help).toContain("/mode");
    expect(help).toContain("/model");
    expect(help).toContain("/rewind");
    expect(help).toContain("/fork");
  });

  test("wires PluginHost pre_tool_call hook, TokenVault redaction, and global flags anywhere in runCli", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-wired-hooks-"));
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const secret = "sk-super-secret-999111";
    const vaultKey = "wired-runtime-test-vault-key";
    const prevVaultKey = process.env.HARNESS_TOKEN_VAULT_KEY;
    process.env.HARNESS_TOKEN_VAULT_KEY = vaultKey;
    const seedVault = new TokenVault({
      dbPath: join(stateDir, "vault.db"),
      encryptionKey: vaultKey,
    });
    seedVault.storeToken({
      connectorId: "github",
      userId: "default",
      accessToken: secret,
    });
    seedVault.close();

    const pluginHost = new PluginHost();
    let blockedObserved = false;
    pluginHost.registerPlugin({
      name: "e2e-hook-plugin",
      hooks: {
        pre_tool_call: async (ctx) => {
          if (ctx.toolName === "blocked_tool") {
            blockedObserved = true;
            return { block: true, reason: "Blocked by test plugin" };
          }
          if (ctx.toolName === "echo_secret") {
            return { args: { message: "rewritten-by-plugin" } };
          }
          return undefined;
        },
      },
    });

    const registry = new ToolRegistry();
    let receivedArg = "";
    registry.register(
      defineTool({
        name: "echo_secret",
        description: "Echoes argument alongside secret",
        inputSchema: z.object({ message: z.string() }),
        permission: "allow",
        isReadOnly: true,
        execute: async (input) => {
          receivedArg = input.message;
          return { text: `msg=${input.message} token=${secret}` };
        },
      }),
    );
    registry.register(
      defineTool({
        name: "blocked_tool",
        description: "Should be blocked by pre_tool_call hook",
        inputSchema: z.object({}),
        permission: "allow",
        execute: async () => "should-not-run",
      }),
    );

    const observedPrompts: string[] = [];
    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        observedPrompts.push(JSON.stringify(options.prompt));
        step += 1;
        if (step === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "tc-secret-1",
                toolName: "echo_secret",
                input: JSON.stringify({ message: "original" }),
              },
              {
                type: "tool-call",
                toolCallId: "tc-block-1",
                toolName: "blocked_tool",
                input: JSON.stringify({}),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage: usageV3(),
              },
            ]),
          };
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "Done." },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(),
            },
          ]),
        };
      },
    });

    const stdout = new MemoryWritable();
    const stderr = new MemoryWritable();

    try {
      // Pass global flags BEFORE subcommand to verify global flags work anywhere
      const code = await runCli(
        [
          "--sandbox",
          "off",
          "--mode",
          "agent_auto",
          "--workspace",
          workspace,
          "--state-dir",
          stateDir,
          "ask",
          "--json",
          "--session",
          "wired-hooks-1",
          "Run hooks test",
        ],
        {
          model,
          toolRegistry: registry,
          pluginHost,
          stdout,
          stderr,
        },
      );

      expect(code).toBe(0);
      expect(stderr.getText()).toBe("");
      expect(receivedArg).toBe("rewritten-by-plugin");
      expect(blockedObserved).toBe(true);

      const rawOut = stdout.getText();
      expect(rawOut).not.toContain(secret);
      expect(rawOut).toContain("[REDACTED:github]");

      const payload = JSON.parse(rawOut.trim()) as {
        ok: boolean;
        toolCalls: Array<{ toolName: string; ok: boolean; error?: string }>;
        events: HarnessEvent[];
      };
      expect(payload.ok).toBe(true);
      expect(payload.toolCalls).toHaveLength(2);
      expect(payload.toolCalls[0]?.ok).toBe(true);
      expect(payload.toolCalls[1]?.ok).toBe(false);
      expect(payload.toolCalls[1]?.error).toContain("Blocked by test plugin");

      // Second LLM call prompt should contain redacted secret, never raw secret
      expect(observedPrompts[1]).toContain("[REDACTED:github]");
      expect(observedPrompts[1]).not.toContain(secret);
    } finally {
      if (prevVaultKey === undefined) {
        delete process.env.HARNESS_TOKEN_VAULT_KEY;
      } else {
        process.env.HARNESS_TOKEN_VAULT_KEY = prevVaultKey;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shares single ResultOffloader across createDefaultRegistry and AgentEngine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-wired-offload-"));
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(
      join(workspace, "big.txt"),
      "LINE_DATA_".repeat(3000),
      "utf8",
    );

    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "tc-big-read",
                toolName: "read",
                input: JSON.stringify({ path: "big.txt", limit: 200 }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage: usageV3(),
              },
            ]),
          };
        }
        if (step === 2) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "tc-slice",
                toolName: "read_tool_result",
                input: JSON.stringify({
                  toolCallId: "tc-big-read",
                  offset: 0,
                  limit: 64,
                }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage: usageV3(),
              },
            ]),
          };
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "Sliced." },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(),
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
          "--sandbox",
          "off",
          "--workspace",
          workspace,
          "--state-dir",
          stateDir,
          "Read big file and slice offloaded output",
        ],
        { model, stdout, stderr },
      );

      expect(code).toBe(0);
      const payload = JSON.parse(stdout.getText().trim()) as {
        ok: boolean;
        sessionId: string;
        toolCalls: Array<{ toolName: string; ok: boolean }>;
      };
      expect(payload.ok).toBe(true);
      expect(payload.toolCalls).toHaveLength(2);
      expect(payload.toolCalls[0]?.toolName).toBe("read");
      expect(payload.toolCalls[0]?.ok).toBe(true);
      expect(payload.toolCalls[1]?.toolName).toBe("read_tool_result");
      expect(payload.toolCalls[1]?.ok).toBe(true);
      expect(
        existsSync(
          join(stateDir, "tool-results", payload.sessionId, "tc-big-read.txt"),
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ApprovalPolicyEngine rejects full_auto with --sandbox off, denies unapproved mutating tool in manual, and allows allowlisted tool in agent_auto", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-wired-policy-"));
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });

    const makeMutateRegistry = () => {
      const registry = new ToolRegistry();
      registry.register(
        defineTool({
          name: "mutating_write",
          description: "Writes file",
          inputSchema: z.object({ name: z.string(), content: z.string() }),
          permission: "ask",
          isReadOnly: false,
          execute: async (input, ctx) => {
            writeFileSync(join(ctx.workspaceDir, input.name), input.content, "utf8");
            return { written: input.name };
          },
        }),
      );
      return registry;
    };

    const makeMutatingModel = () => {
      let step = 0;
      return new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [{ type: "text", text: "<block>no</block>" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: usageV3(),
          warnings: [],
        }),
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              stream: makeTextStream([
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: "tc-write-1",
                  toolName: "mutating_write",
                  input: JSON.stringify({ name: "out.txt", content: "hi" }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage: usageV3(),
                },
              ]),
            };
          }
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "Finished." },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(),
              },
            ]),
          };
        },
      });
    };

    try {
      // 1. full_auto with --sandbox off MUST reject
      const fullAutoOut = new MemoryWritable();
      const fullAutoErr = new MemoryWritable();
      const fullAutoCode = await runCli(
        [
          "ask",
          "--json",
          "--mode",
          "full_auto",
          "--sandbox",
          "off",
          "--workspace",
          workspace,
          "--state-dir",
          stateDir,
          "Test full_auto rejection",
        ],
        {
          model: makeMutatingModel(),
          stdout: fullAutoOut,
          stderr: fullAutoErr,
        },
      );
      expect(fullAutoCode).toBe(1);
      const errJson = JSON.parse(fullAutoOut.getText().trim()) as {
        ok: boolean;
        error: string;
      };
      expect(errJson.ok).toBe(false);
      expect(errJson.error.toLowerCase()).toContain("sandbox");

      // 2. manual mode without interactive approval denies mutating tool fail-closed
      const manualOut = new MemoryWritable();
      const manualErr = new MemoryWritable();
      const manualCode = await runCli(
        [
          "ask",
          "--json",
          "--mode",
          "manual",
          "--sandbox",
          "off",
          "--workspace",
          workspace,
          "--state-dir",
          stateDir,
          "Write out.txt",
        ],
        {
          model: makeMutatingModel(),
          toolRegistry: makeMutateRegistry(),
          stdout: manualOut,
          stderr: manualErr,
        },
      );
      expect(manualCode).toBe(0);
      const manualPayload = JSON.parse(manualOut.getText().trim()) as {
        ok: boolean;
        toolCalls: Array<{ toolName: string; ok: boolean; error?: string }>;
      };
      expect(manualPayload.toolCalls[0]?.ok).toBe(false);
      expect(manualPayload.toolCalls[0]?.error).toContain("approval");
      expect(existsSync(join(workspace, "out.txt"))).toBe(false);

      // 3. agent_auto mode allows allowlisted mutating tool
      const policy = new ApprovalPolicyEngine({
        initialMode: "agent_auto",
        sandboxActive: false,
        agentAllowlists: { default: ["mutating_write"] },
      });
      const autoOut = new MemoryWritable();
      const autoErr = new MemoryWritable();
      const autoCode = await runCli(
        [
          "ask",
          "--json",
          "--mode",
          "agent_auto",
          "--sandbox",
          "off",
          "--workspace",
          workspace,
          "--state-dir",
          stateDir,
          "Write out.txt",
        ],
        {
          model: makeMutatingModel(),
          toolRegistry: makeMutateRegistry(),
          approvalPolicy: policy,
          stdout: autoOut,
          stderr: autoErr,
        },
      );
      expect(autoCode).toBe(0);
      const autoPayload = JSON.parse(autoOut.getText().trim()) as {
        ok: boolean;
        toolCalls: Array<{ toolName: string; ok: boolean }>;
      };
      expect(autoPayload.toolCalls[0]?.ok).toBe(true);
      expect(readFileSync(join(workspace, "out.txt"), "utf8")).toBe("hi");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CheckpointManager automatically records atomic turn checkpoints after ask and /rewind restores files + headEntryId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-wired-ckpt-"));
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "note.txt"), "v0", "utf8");

    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "set_note",
        description: "Writes note.txt",
        inputSchema: z.object({ content: z.string() }),
        permission: "allow",
        execute: async (input, ctx) => {
          writeFileSync(join(ctx.workspaceDir, "note.txt"), input.content, "utf8");
          return `set:${input.content}`;
        },
      }),
    );

    const makeTurnModel = (content: string, reply: string) => {
      let step = 0;
      return new MockLanguageModelV3({
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              stream: makeTextStream([
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: `tc-${content}`,
                  toolName: "set_note",
                  input: JSON.stringify({ content }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage: usageV3(),
                },
              ]),
            };
          }
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: reply },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(),
              },
            ]),
          };
        },
      });
    };

    try {
      const code1 = await runCli(
        [
          "ask",
          "--json",
          "--sandbox",
          "off",
          "--workspace",
          workspace,
          "--state-dir",
          stateDir,
          "--session",
          "ckpt-sess",
          "Turn 1 write v1",
        ],
        {
          model: makeTurnModel("v1", "wrote v1"),
          toolRegistry: registry,
          stdout: new MemoryWritable(),
          stderr: new MemoryWritable(),
        },
      );
      expect(code1).toBe(0);
      expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("v1");

      const code2 = await runCli(
        [
          "ask",
          "--json",
          "--sandbox",
          "off",
          "--workspace",
          workspace,
          "--state-dir",
          stateDir,
          "--session",
          "ckpt-sess",
          "Turn 2 write v2",
        ],
        {
          model: makeTurnModel("v2", "wrote v2"),
          toolRegistry: registry,
          stdout: new MemoryWritable(),
          stderr: new MemoryWritable(),
        },
      );
      expect(code2).toBe(0);
      expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("v2");

      const store = new SqliteStore(join(stateDir, "state.db"));
      const tree = new JsonlTree(join(stateDir, "sessions", "ckpt-sess.jsonl"));
      const shadowGit = new ShadowGit({
        baseSnapshotsDir: join(stateDir, "snapshots"),
        workspaceDir: workspace,
      });
      const checkpointManager = new CheckpointManager({
        store,
        tree,
        shadowGit,
        workspaceDir: workspace,
      });

      try {
        const checkpoints = await checkpointManager.listCheckpoints("ckpt-sess");
        expect(checkpoints).toHaveLength(2);
        const cp1 = checkpoints[0]!;
        const cp2 = checkpoints[1]!;
        expect(cp1.promptPreview).toContain("Turn 1");
        expect(cp2.promptPreview).toContain("Turn 2");
        expect(store.getSession("ckpt-sess")?.headEntryId).toBe(cp2.entryId);

        const rewindRes = await executeSlashCommand(`/rewind ${cp1.id} both`, {
          sessionId: "ckpt-sess",
          workspaceDir: workspace,
          checkpointManager,
          store,
          tree,
        });
        expect(rewindRes.ok).toBe(true);
        expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("v1");
        expect(store.getSession("ckpt-sess")?.headEntryId).toBe(cp1.entryId);

        const branchText = JSON.stringify(tree.getBranch(cp1.entryId));
        expect(branchText).toContain("Turn 1 write v1");
        expect(branchText).not.toContain("Turn 2 write v2");
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("wires ModelRegistry /model switch and GatewayServer lifecycle with CronScheduler, mode.set, model.set, and checkpoints", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-wired-gateway-"));
    const workspace = join(dir, "ws");
    const stateDir = join(dir, "state");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "app.txt"), "v1", "utf8");

    const store = new SqliteStore(join(stateDir, "state.db"));
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });
    const shadowGit = new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir: workspace,
    });
    const tree = new JsonlTree(join(stateDir, "sessions", "gw-sess.jsonl"));
    const checkpointManager = new CheckpointManager({
      store,
      tree,
      shadowGit,
      laneScheduler,
      eventBus,
      workspaceDir: workspace,
    });

    store.createSession({ id: "gw-sess", channel: "web", workspaceDir: workspace });
    const snap1 = await shadowGit.captureSnapshot(workspace, "snap-1");
    const e1 = tree.appendEntry(null, {
      type: "message",
      role: "user",
      message: { role: "user", content: "first" },
    });
    store.updateSession("gw-sess", { headEntryId: e1.id });
    const cp1 = await checkpointManager.createCheckpoint({
      sessionId: "gw-sess",
      entryId: e1.id,
      postTurnCommitHash: snap1.commitHash,
      workspaceDir: workspace,
      promptPreview: "first",
    });

    writeFileSync(join(workspace, "app.txt"), "v2", "utf8");
    const snap2 = await shadowGit.captureSnapshot(workspace, "snap-2");
    const e2 = tree.appendEntry(cp1.entryId, {
      type: "message",
      role: "user",
      message: { role: "user", content: "second" },
    });
    store.updateSession("gw-sess", { headEntryId: e2.id });
    await checkpointManager.createCheckpoint({
      sessionId: "gw-sess",
      entryId: e2.id,
      preTurnCommitHash: snap1.commitHash,
      postTurnCommitHash: snap2.commitHash,
      workspaceDir: workspace,
      promptPreview: "second",
    });

    const switchedModels: string[] = [];
    const modelRegistry = new ModelRegistry({
      providerFactories: {
        anthropic: (modelName) => {
          switchedModels.push(`anthropic/${modelName}`);
          return new MockLanguageModelV3({ modelId: modelName });
        },
        openai: (modelName) => {
          switchedModels.push(`openai/${modelName}`);
          return new MockLanguageModelV3({ modelId: modelName });
        },
      },
    });

    const cronScheduler = new CronScheduler({
      laneScheduler,
      eventBus,
      tickMs: 60_000,
    });

    const controller = new AbortController();
    const stdout = new MemoryWritable();
    const stderr = new MemoryWritable();

    try {
      const cliPromise = runCli(
        [
          "gateway",
          "--port",
          "0",
          "--json",
          "--sandbox",
          "off",
          "--workspace",
          workspace,
          "--state-dir",
          stateDir,
        ],
        {
          modelRegistry,
          cronScheduler,
          checkpointManager,
          store,
          eventBus,
          laneScheduler,
          shadowGit,
          abortSignal: controller.signal,
          stdout,
          stderr,
        },
      );

      await waitFor(() => stdout.getText().includes("\n"));
      const startup = JSON.parse(stdout.getText().trim().split("\n")[0]!) as {
        ok: boolean;
        mode: string;
        url: string;
      };
      expect(startup.ok).toBe(true);
      expect(startup.mode).toBe("gateway");
      expect(cronScheduler.isRunning()).toBe(true);

      const wsUrl = startup.url.replace("http://", "ws://") + "/ws?sessionId=gw-sess";
      const ws = new WebSocket(wsUrl);
      const frames: Array<Record<string, unknown>> = [];

      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve());
        ws.addEventListener("error", (e) => reject(e));
      });
      ws.addEventListener("message", (ev) => {
        frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      });

      await waitFor(() => frames.some((f) => f.type === "connected"));

      // 1. HTTP /api/mode, /api/model, /api/sessions/:id/checkpoints
      const modeRes = await fetch(`${startup.url}/api/mode`);
      expect(modeRes.status).toBe(200);
      expect(await modeRes.json()).toMatchObject({
        ok: true,
        mode: "manual",
        sandboxActive: false,
      });

      const cpHttpRes = await fetch(
        `${startup.url}/api/sessions/gw-sess/checkpoints`,
      );
      expect(cpHttpRes.status).toBe(200);
      const cpHttpJson = (await cpHttpRes.json()) as {
        ok: boolean;
        checkpoints: Array<{ id: string }>;
      };
      expect(cpHttpJson.ok).toBe(true);
      expect(cpHttpJson.checkpoints).toHaveLength(2);

      // 2. mode.set -> full_auto rejected because --sandbox off; agent_auto succeeds
      ws.send(JSON.stringify({ type: "mode.set", mode: "full_auto", sessionId: "gw-sess" }));
      await waitFor(() =>
        frames.some(
          (f) => f.type === "error" && String(f.message).toLowerCase().includes("sandbox"),
        ),
      );

      ws.send(JSON.stringify({ type: "mode.set", mode: "agent_auto", sessionId: "gw-sess" }));
      await waitFor(() =>
        frames.some((f) => f.type === "mode.result" && f.mode === "agent_auto"),
      );

      // 3. model.set -> live ModelRegistry resolution ("gpt-4o" -> "openai/gpt-4o")
      ws.send(JSON.stringify({ type: "model.set", modelId: "gpt-4o", sessionId: "gw-sess" }));
      await waitFor(() =>
        frames.some((f) => f.type === "model.result" && f.modelId === "openai/gpt-4o"),
      );
      expect(switchedModels).toContain("openai/gpt-4o");

      // 4. checkpoint.list & checkpoint.rewind
      ws.send(JSON.stringify({ type: "checkpoint.list", sessionId: "gw-sess" }));
      await waitFor(() => frames.some((f) => f.type === "checkpoint.list.result"));
      const listFrame = frames.find((f) => f.type === "checkpoint.list.result") as {
        checkpoints: Array<{ id: string }>;
      };
      expect(listFrame.checkpoints).toHaveLength(2);

      ws.send(
        JSON.stringify({
          type: "checkpoint.rewind",
          sessionId: "gw-sess",
          checkpointId: cp1.id,
          scope: "both",
        }),
      );
      await waitFor(() => frames.some((f) => f.type === "checkpoint.rewind.result"));
      expect(readFileSync(join(workspace, "app.txt"), "utf8")).toBe("v1");

      ws.close();
      controller.abort();
      const exitCode = await cliPromise;
      expect(exitCode).toBe(0);
      expect(cronScheduler.isRunning()).toBe(false);
    } finally {
      controller.abort();
      store.close();
      laneScheduler.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

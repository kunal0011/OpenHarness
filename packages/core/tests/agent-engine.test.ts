import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APICallError, type ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  AgentEngine,
  CompactionPipeline,
  CostTracker,
  EventBus,
  type HarnessEvent,
  LaneScheduler,
  MemoryManager,
  ModelRegistry,
  SpendCapExceededError,
  buildWorkspaceSnapshot,
  formatToolOutputForModel,
  isSmallLocalModel,
  repairToolCallArgs,
} from "../src/index";
import { JsonlTree, SqliteStore } from "../../storage/src/index";
import {
  StreamingToolExecutor,
  ToolRegistry,
  defineTool,
} from "../../tools/src/index";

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

describe("MemoryManager", () => {
  test("(e) loads MEMORY.md, USER.md, AGENTS.md and freezes snapshot per session for KV-cache stability", () => {
    const workspace = createTempDir("harness-mem-");
    try {
      writeFileSync(join(workspace, "MEMORY.md"), "Remember: prefer Bun.");
      writeFileSync(join(workspace, "USER.md"), "User: Kunal.");
      writeFileSync(join(workspace, "AGENTS.md"), "Agent rules: strict TS.");

      const staticSnapshot = MemoryManager.loadFrozenSnapshot(workspace);
      expect(staticSnapshot.files["MEMORY.md"]).toBe("Remember: prefer Bun.");
      expect(staticSnapshot.files["USER.md"]).toBe("User: Kunal.");
      expect(staticSnapshot.files["AGENTS.md"]).toBe("Agent rules: strict TS.");
      expect(staticSnapshot.systemPromptPrefix).toContain("Remember: prefer Bun.");
      expect(staticSnapshot.systemPromptPrefix).toContain("User: Kunal.");
      expect(staticSnapshot.systemPromptPrefix).toContain("Agent rules: strict TS.");

      const manager = new MemoryManager();
      const first = manager.getOrLoadSessionSnapshot("sess-1", workspace);

      // Mutate MEMORY.md on disk mid-session
      writeFileSync(join(workspace, "MEMORY.md"), "MUTATED MID-SESSION");
      const second = manager.getOrLoadSessionSnapshot("sess-1", workspace);

      // Frozen snapshot for sess-1 must remain byte-for-byte identical
      expect(second.systemPromptPrefix).toBe(first.systemPromptPrefix);
      expect(second.contentHash).toBe(first.contentHash);

      // A new session sees the updated file
      const freshSession = manager.getOrLoadSessionSnapshot("sess-2", workspace);
      expect(freshSession.systemPromptPrefix).toContain("MUTATED MID-SESSION");
      expect(freshSession.contentHash).not.toBe(first.contentHash);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("redacts accidental secret tokens from memory files (Zero-Secret Context)", () => {
    const workspace = createTempDir("harness-mem-sec-");
    try {
      writeFileSync(
        join(workspace, "MEMORY.md"),
        "API key was sk-1234567890abcdefghijklmnop and ghp_1234567890abcdefghijklmnop",
      );
      const snapshot = MemoryManager.loadFrozenSnapshot(workspace);
      expect(snapshot.systemPromptPrefix).not.toContain(
        "sk-1234567890abcdefghijklmnop",
      );
      expect(snapshot.systemPromptPrefix).not.toContain(
        "ghp_1234567890abcdefghijklmnop",
      );
      expect(snapshot.systemPromptPrefix).toContain("[REDACTED]");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("CompactionPipeline", () => {
  test("(c) executes tier 1 micro-prune -> tier 2 auto-summarize -> tier 3 handoff summary", async () => {
    const largeToolOutput = "X".repeat(2000);
    const messages: ModelMessage[] = [
      { role: "system", content: "System instructions." },
      { role: "user", content: "Step 1: inspect files" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-1",
            toolName: "read",
            input: { path: "a.ts" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc-1",
            toolName: "read",
            output: { type: "text", value: largeToolOutput },
          },
        ],
      },
      { role: "user", content: "Step 2: summarize" },
      { role: "assistant", content: "Here is a concise summary of a.ts." },
    ];

    // Tier 1: micro-prune old tool output fits within budget=400 tokens
    const tier1 = await CompactionPipeline.compactIfNeeded(messages, {
      maxTokens: 400,
      keepRecentMessages: 2,
    });
    expect(tier1.compacted).toBe(true);
    expect(tier1.tier).toBe("micro");
    expect(tier1.tokensAfter).toBeLessThanOrEqual(400);
    expect(JSON.stringify(tier1.messages)).toContain("[pruned tool output");
    expect(JSON.stringify(tier1.messages)).toContain(
      "Here is a concise summary of a.ts.",
    );

    // Tier 2: auto-summarize when even after pruning, history exceeds budget
    const longHistory: ModelMessage[] = [
      { role: "system", content: "Sys." },
      ...Array.from({ length: 12 }, (_, i) => ({
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `Turn ${i}: ${"detail ".repeat(40)}`,
      })),
    ];

    const tier2 = await CompactionPipeline.compactIfNeeded(longHistory, {
      maxTokens: 350,
      keepRecentMessages: 2,
      summarize: async () => "Summary of turns 0..9.",
    });
    expect(tier2.compacted).toBe(true);
    expect(tier2.tier).toBe("auto");
    expect(tier2.tokensAfter).toBeLessThanOrEqual(350);
    expect(JSON.stringify(tier2.messages)).toContain("Summary of turns 0..9.");

    // Tier 3: handoff when even auto-summary + recent messages exceed tight budget
    const tier3 = await CompactionPipeline.compactIfNeeded(longHistory, {
      maxTokens: 80,
      keepRecentMessages: 2,
      summarize: async (_msgs, mode) =>
        mode === "handoff"
          ? "Handoff: continue from Turn 11."
          : "Long auto summary that is still too big ".repeat(15),
    });
    expect(tier3.compacted).toBe(true);
    expect(tier3.tier).toBe("handoff");
    expect(tier3.handoffSummary).toBe("Handoff: continue from Turn 11.");
    expect(
      tier3.messages.some(
        (m) =>
          typeof m.content === "string" &&
          m.content.includes("Handoff: continue from Turn 11."),
      ),
    ).toBe(true);
  });

  test("never orphans tool-result messages across Tier 2 auto-summarize split boundary", async () => {
    const messages: ModelMessage[] = [
      { role: "system", content: "Sys." },
      { role: "user", content: `Old request ${"A".repeat(400)}` },
      { role: "assistant", content: `Old reply ${"B".repeat(400)}` },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-pair",
            toolName: "read",
            input: { path: "file.ts" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc-pair",
            toolName: "read",
            output: { type: "text", value: "short result" },
          },
        ],
      },
      { role: "assistant", content: "Final answer." },
    ];

    // keepRecentMessages=2 would naively slice at the `tool` message, orphaning it
    const result = await CompactionPipeline.compactIfNeeded(messages, {
      maxTokens: 180,
      keepRecentMessages: 2,
      summarize: async () => "Condensed earlier context.",
    });

    expect(result.compacted).toBe(true);
    expect(result.tier).toBe("auto");
    // Message immediately following [Conversation Summary] must be the assistant(tool-call), not tool
    const summaryIdx = result.messages.findIndex(
      (m) =>
        typeof m.content === "string" &&
        m.content.includes("[Conversation Summary]"),
    );
    expect(summaryIdx).toBeGreaterThan(-1);
    expect(result.messages[summaryIdx + 1]?.role).toBe("assistant");
    expect(result.messages[summaryIdx + 2]?.role).toBe("tool");
  });
});

describe("AgentEngine", () => {
  test("(a) runs multi-turn tool loop with StreamingToolExecutor, EventBus, JsonlTree, and SqliteStore", async () => {
    const dir = createTempDir("harness-engine-a-");
    const store = new SqliteStore(join(dir, "state.db"));
    try {
      const workspace = join(dir, "ws");
      writeFileSync(join(dir, "init.txt"), "ok"); // ensure dir exists
      const tree = new JsonlTree(join(dir, "transcript.jsonl"));
      const eventBus = new EventBus();
      const events: HarnessEvent[] = [];
      eventBus.subscribe("*", (e) => {
        events.push(e);
      });

      const registry = new ToolRegistry();
      const executed: string[] = [];
      registry.register(
        defineTool({
          name: "echo_tool",
          description: "Echoes text",
          inputSchema: z.object({ text: z.string() }),
          isConcurrencySafe: true,
          isReadOnly: true,
          permission: "allow",
          execute: async (input) => {
            executed.push(input.text);
            return `echo:${input.text}`;
          },
        }),
      );

      let callCount = 0;
      const model = new MockLanguageModelV3({
        doStream: async () => {
          callCount += 1;
          if (callCount === 1) {
            return {
              stream: makeTextStream([
                { type: "stream-start", warnings: [] },
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: "Calling tool... " },
                { type: "text-end", id: "t1" },
                {
                  type: "tool-call",
                  toolCallId: "call-1",
                  toolName: "echo_tool",
                  input: JSON.stringify({ text: "hello" }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage: usageV3(10, 5),
                },
              ]),
            };
          }
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t2" },
              { type: "text-delta", id: "t2", delta: "Done!" },
              { type: "text-end", id: "t2" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(20, 4),
              },
            ]),
          };
        },
      });

      const engine = new AgentEngine({
        model,
        eventBus,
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

      const result = await engine.runTurn("sess-a", "Please echo hello");
      expect(result.text).toBe("Calling tool... Done!");
      expect(result.steps).toBe(2);
      expect(executed).toEqual(["hello"]);

      // EventBus received turn.started, text.delta, tool.call_started, tool.call_completed, turn.completed
      expect(events.some((e) => e.type === "turn.started")).toBe(true);
      expect(events.some((e) => e.type === "text.delta")).toBe(true);
      expect(events.some((e) => e.type === "tool.call_started")).toBe(true);
      expect(events.some((e) => e.type === "tool.call_completed")).toBe(true);
      expect(events.some((e) => e.type === "turn.completed")).toBe(true);

      // Persisted to JsonlTree & SqliteStore (FTS5)
      const session = store.getSession("sess-a");
      expect(session?.headEntryId).toBeTruthy();
      const branch = tree.getBranch(session!.headEntryId!);
      expect(branch.length).toBeGreaterThanOrEqual(3); // user, assistant+tool, tool, assistant

      const ftsHits = store.sessionSearch("echo", { sessionId: "sess-a" });
      expect(ftsHits.length).toBeGreaterThan(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("(b) injects mid-turn steer messages via LaneScheduler.drainSteer at tool boundaries", async () => {
    const dir = createTempDir("harness-engine-b-");
    try {
      const laneScheduler = new LaneScheduler();
      const registry = new ToolRegistry();
      let resolveToolStarted!: () => void;
      const toolStarted = new Promise<void>((r) => {
        resolveToolStarted = r;
      });

      registry.register(
        defineTool({
          name: "slow_tool",
          description: "Slow tool",
          inputSchema: z.object({}),
          isConcurrencySafe: true,
          isReadOnly: true,
          permission: "allow",
          execute: async () => {
            resolveToolStarted();
            await Bun.sleep(25);
            return "slow-done";
          },
        }),
      );

      let step = 0;
      const seenPrompts: string[] = [];
      const model = new MockLanguageModelV3({
        doStream: async (options) => {
          step += 1;
          seenPrompts.push(JSON.stringify(options.prompt));
          if (step === 1) {
            return {
              stream: makeTextStream([
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: "call-slow",
                  toolName: "slow_tool",
                  input: "{}",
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
              { type: "text-start", id: "t2" },
              { type: "text-delta", id: "t2", delta: "Steered!" },
              { type: "text-end", id: "t2" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(),
              },
            ]),
          };
        },
      });

      const engine = new AgentEngine({
        model,
        laneScheduler,
        toolRegistry: registry,
        workspaceDir: dir,
        createToolExecutor: (opts) =>
          new StreamingToolExecutor({
            sessionId: opts.sessionId,
            turnId: opts.turnId,
            workspaceDir: opts.workspaceDir,
            registry,
          }),
      });

      const turnPromise = engine.runTurn("sess-steer", "Initial prompt");
      await toolStarted;

      // Enqueue a mid-turn steer message while the tool is running
      const steerPromise = laneScheduler.enqueue(
        "sess-steer",
        () => "Focus on security",
        "steer",
        { payload: "Focus on security" },
      );

      const result = await turnPromise;
      await steerPromise;

      expect(result.text).toBe("Steered!");
      expect(step).toBe(2);
      // Step 2 prompt must include the injected steer message
      expect(seenPrompts[1]).toContain("Focus on security");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("(d) retries on fallback model when primary fails with 429 or 5xx", async () => {
    const primaryModel = new MockLanguageModelV3({
      doStream: async () => {
        throw new APICallError({
          message: "Rate limit exceeded",
          url: "https://api.example.com/v1/chat",
          requestBodyValues: {},
          statusCode: 429,
          responseHeaders: {},
          isRetryable: true,
        });
      },
    });

    const fallback503Model = new MockLanguageModelV3({
      doStream: async () => {
        throw new APICallError({
          message: "Service unavailable",
          url: "https://api.example.com/v1/chat",
          requestBodyValues: {},
          statusCode: 503,
          responseHeaders: {},
          isRetryable: true,
        });
      },
    });

    const healthyFallback = new MockLanguageModelV3({
      doStream: async () => ({
        stream: makeTextStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Recovered via fallback" },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: usageV3(),
          },
        ]),
      }),
    });

    const engine = new AgentEngine({
      model: primaryModel,
      fallbackModels: [fallback503Model, healthyFallback],
    });

    const result = await engine.runTurn("sess-fallback", "Hello");
    expect(result.text).toBe("Recovered via fallback");
  });

  test("(e) AgentEngine keeps frozen MEMORY.md prefix stable across turns in the same session", async () => {
    const workspace = createTempDir("harness-engine-mem-");
    try {
      writeFileSync(join(workspace, "MEMORY.md"), "Initial frozen memory");
      const seenSystemPrompts: string[] = [];

      const model = new MockLanguageModelV3({
        doStream: async (options) => {
          const systemMsg = options.prompt.find((m) => m.role === "system");
          seenSystemPrompts.push(
            typeof systemMsg?.content === "string" ? systemMsg.content : "",
          );
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "ok" },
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

      const engine = new AgentEngine({
        model,
        workspaceDir: workspace,
        systemPrompt: "Base system.",
      });

      await engine.runTurn("sess-kv", "Turn 1");
      // Mutate MEMORY.md on disk between turns
      writeFileSync(join(workspace, "MEMORY.md"), "Changed memory mid-session");
      await engine.runTurn("sess-kv", "Turn 2");

      expect(seenSystemPrompts.length).toBe(2);
      expect(seenSystemPrompts[0]).toContain("Initial frozen memory");
      expect(seenSystemPrompts[1]).toBe(seenSystemPrompts[0]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("persists compaction checkpoints to JsonlTree/SqliteStore and resumes from checkpoint on next turn", async () => {
    const dir = createTempDir("harness-engine-compact-");
    const store = new SqliteStore(join(dir, "state.db"));
    try {
      const tree = new JsonlTree(join(dir, "transcript.jsonl"));
      const eventBus = new EventBus();
      const compactionEvents: HarnessEvent[] = [];
      eventBus.subscribe("compaction.triggered", (e) => {
        compactionEvents.push(e);
      });

      const seenPromptLengths: number[] = [];
      const model = new MockLanguageModelV3({
        doStream: async (options) => {
          seenPromptLengths.push(options.prompt.length);
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "ok" },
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

      const engine = new AgentEngine({
        model,
        eventBus,
        store,
        tree,
        workspaceDir: dir,
        contextBudget: {
          maxTokens: 120,
          keepRecentMessages: 1,
          summarize: async () => "Compacted summary.",
        },
      });

      // Seed prior uncompacted messages in tree & store
      let headId: string | null = null;
      store.createSession({ id: "sess-compact", channel: "cli", workspaceDir: dir });
      for (let i = 0; i < 6; i += 1) {
        const msg: ModelMessage = {
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Old turn ${i} ${"Z".repeat(200)}`,
        };
        const entry = tree.appendEntry(headId, {
          type: "message",
          role: msg.role,
          message: msg,
        });
        headId = entry.id;
      }
      store.updateSession("sess-compact", { headEntryId: headId });

      // Turn 1 triggers compaction and persists checkpoint
      await engine.runTurn("sess-compact", "New short turn");
      expect(compactionEvents.length).toBe(1);

      const sessionAfterTurn1 = store.getSession("sess-compact");
      const branchAfterTurn1 = tree.getBranch(sessionAfterTurn1!.headEntryId!);
      expect(
        branchAfterTurn1.some((e) => e.data.type === "compaction"),
      ).toBe(true);

      // Turn 2 loads from the persisted compaction checkpoint and does NOT re-trigger compaction
      await engine.runTurn("sess-compact", "Follow-up turn");
      expect(compactionEvents.length).toBe(1);
      // Prompt in Turn 2 should only have compacted messages + Turn 1 assistant + Turn 2 user (well below 7 seeded messages)
      expect(seenPromptLengths[1]).toBeLessThan(6);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces permissionCeiling='deny' and tool.permission='deny' in AgentEngine (inline fallback & StreamingToolExecutor)", async () => {
    let executedCount = 0;
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "read_secret",
        description: "Reads data",
        inputSchema: z.object({ path: z.string() }),
        isConcurrencySafe: true,
        permission: "allow",
        execute: async () => {
          executedCount += 1;
          return "secret-data";
        },
      }),
    );
    registry.register(
      defineTool({
        name: "blocked_tool",
        description: "Denied by tool metadata",
        inputSchema: z.object({}),
        permission: "deny",
        execute: async () => {
          executedCount += 1;
          return "should-not-run";
        },
      }),
    );

    const runScenario = async (useStreamingExecutor: boolean, ceiling: "deny" | "allow", toolName: string) => {
      let step = 0;
      const eventBus = new EventBus();
      const completed: HarnessEvent[] = [];
      eventBus.subscribe("tool.call_completed", (e) => {
        completed.push(e);
      });

      const model = new MockLanguageModelV3({
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              stream: makeTextStream([
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: "tc-deny-1",
                  toolName,
                  input: toolName === "read_secret" ? JSON.stringify({ path: "a.txt" }) : "{}",
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: usageV3(),
                },
              ]),
            };
          }
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "handled-denial" },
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

      const engine = new AgentEngine({
        model,
        eventBus,
        toolRegistry: registry,
        createToolExecutor: useStreamingExecutor
          ? (opts) =>
              new StreamingToolExecutor({
                ...opts,
                registry,
              })
          : undefined,
      });

      const result = await engine.runTurn("sess-deny", "Try tool", {
        permissionCeiling: ceiling,
      });

      expect(result.text).toBe("handled-denial");
      expect(executedCount).toBe(0);
      expect(completed).toHaveLength(1);
      const ev = completed[0]!;
      expect(ev.type).toBe("tool.call_completed");
      if (ev.type === "tool.call_completed") {
        expect(ev.ok).toBe(false);
        expect(ev.error).toContain("Permission denied");
      }
      const toolMsg = result.messages.find((m) => m.role === "tool");
      expect(toolMsg).toBeDefined();
      expect(JSON.stringify(toolMsg)).toContain("Permission denied");
    };

    await runScenario(false, "deny", "read_secret");
    await runScenario(true, "deny", "read_secret");
    await runScenario(false, "allow", "blocked_tool");
    await runScenario(true, "allow", "blocked_tool");
  });

  test("incrementally appends deferred tools activated via ToolSearch so they are callable on step N+1 of the same turn", async () => {
    const registry = new ToolRegistry();
    const toolSearch = defineTool({
      name: "ToolSearch",
      description: "Search and activate deferred tools",
      inputSchema: z.object({ query: z.string() }),
      isConcurrencySafe: true,
      isReadOnly: true,
      permission: "allow",
      execute: async ({ query }, ctx) => {
        const matches = registry.search(query).map((t) => t.name);
        const activated = registry.activate(matches, ctx.sessionId);
        return { activated };
      },
    });
    const deferredWeather = defineTool({
      name: "mcp_weather",
      description: "Get weather from MCP",
      inputSchema: z.object({ city: z.string() }),
      isConcurrencySafe: true,
      isReadOnly: true,
      permission: "allow",
      deferred: true,
      execute: async ({ city }) => ({ city, forecast: "sunny 22C" }),
    });

    registry.register(toolSearch);
    registry.register(deferredWeather);

    const seenToolNamesPerStep: string[][] = [];
    let step = 0;

    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        step += 1;
        seenToolNamesPerStep.push((options.tools ?? []).map((t) => t.name));

        if (step === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "tc-search",
                toolName: "ToolSearch",
                input: JSON.stringify({ query: "weather" }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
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
                toolCallId: "tc-weather",
                toolName: "mcp_weather",
                input: JSON.stringify({ city: "Tokyo" }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: usageV3(),
              },
            ]),
          };
        }

        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "Tokyo is sunny 22C." },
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

    const engine = new AgentEngine({
      model,
      toolRegistry: registry,
      createToolExecutor: (opts) =>
        new StreamingToolExecutor({
          ...opts,
          registry,
        }),
    });

    const result = await engine.runTurn("sess-deferred", "Weather in Tokyo?");

    expect(result.steps).toBe(3);
    expect(result.text).toBe("Tokyo is sunny 22C.");
    // Step 1 only has non-deferred ToolSearch
    expect(seenToolNamesPerStep[0]).toEqual(["ToolSearch"]);
    // Step 2 preserves ToolSearch prefix and appends newly activated mcp_weather
    expect(seenToolNamesPerStep[1]).toEqual(["ToolSearch", "mcp_weather"]);
    expect(seenToolNamesPerStep[2]).toEqual(["ToolSearch", "mcp_weather"]);
    // Tool result for mcp_weather is present in turn transcript
    const toolMessages = result.messages.filter((m) => m.role === "tool");
    expect(JSON.stringify(toolMessages)).toContain("sunny 22C");
  });

  test("supports mid-session setModel, setApprovalMode, and clamped setEffortLevel with EventBus events", async () => {
    const eventBus = new EventBus();
    const modelEvents: HarnessEvent[] = [];
    const modeEvents: HarnessEvent[] = [];
    eventBus.subscribe("model.changed", (e) => {
      modelEvents.push(e);
    });
    eventBus.subscribe("mode.changed", (e) => {
      modeEvents.push(e);
    });

    const seenModels: string[] = [];
    const registry = new ModelRegistry({
      providerFactories: {
        anthropic: (modelName) =>
          new MockLanguageModelV3({
            modelId: modelName,
            doStream: async () => {
              seenModels.push(modelName);
              return {
                stream: makeTextStream([
                  { type: "stream-start", warnings: [] },
                  { type: "text-start", id: "t1" },
                  { type: "text-delta", id: "t1", delta: `from:${modelName}` },
                  { type: "text-end", id: "t1" },
                  {
                    type: "finish",
                    finishReason: { unified: "stop", raw: "stop" },
                    usage: usageV3(),
                  },
                ]),
              };
            },
          }),
      },
    });

    const initial = registry.resolve("anthropic/claude-opus-4-6");
    const engine = new AgentEngine({
      model: initial.model,
      modelId: initial.modelId,
      modelRegistry: registry,
      eventBus,
      effortLevel: "max",
      approvalMode: "manual",
    });

    expect(engine.getModelId()).toBe("anthropic/claude-opus-4-6");
    expect(engine.getEffortLevel()).toBe("max");
    expect(engine.getApprovalMode()).toBe("manual");

    const turn1 = await engine.runTurn("sess-dyn", "Turn 1");
    expect(turn1.text).toBe("from:claude-opus-4-6");

    engine.setModel("anthropic/claude-haiku-4-5", "sess-dyn");
    engine.setApprovalMode("agent_auto", "sess-dyn");

    expect(engine.getModelId()).toBe("anthropic/claude-haiku-4-5");
    expect(engine.getEffortLevel()).toBe("high");
    expect(engine.getApprovalMode()).toBe("agent_auto");

    const turn2 = await engine.runTurn("sess-dyn", "Turn 2");
    expect(turn2.text).toBe("from:claude-haiku-4-5-20251001");
    expect(seenModels).toEqual([
      "claude-opus-4-6",
      "claude-haiku-4-5-20251001",
    ]);

    expect(modelEvents).toHaveLength(1);
    expect(modelEvents[0]).toMatchObject({
      type: "model.changed",
      sessionId: "sess-dyn",
      modelId: "anthropic/claude-haiku-4-5",
      previousModelId: "anthropic/claude-opus-4-6",
      effort: "high",
    });

    expect(modeEvents).toHaveLength(1);
    expect(modeEvents[0]).toMatchObject({
      type: "mode.changed",
      sessionId: "sess-dyn",
      mode: "agent_auto",
      previousMode: "manual",
    });
  });

  test("records step spend in CostTracker and throws SpendCapExceededError when sessionSpendCapUsd is exceeded", async () => {
    const costTracker = new CostTracker({
      customPricing: {
        "test/expensive-model": {
          inputCostPer1M: 1_000_000, // $1 per input token
          outputCostPer1M: 0,
        },
      },
    });

    let step = 0;
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "noop",
        description: "No-op",
        inputSchema: z.object({}),
        permission: "allow",
        execute: async () => "ok",
      }),
    );

    const model = new MockLanguageModelV3({
      modelId: "test/expensive-model",
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "tc-budget",
                toolName: "noop",
                input: "{}",
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: usageV3(2, 0), // $2.00
              },
            ]),
          };
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "should-not-run" },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(1, 0),
            },
          ]),
        };
      },
    });

    const engine = new AgentEngine({
      model,
      modelId: "test/expensive-model",
      toolRegistry: registry,
      costTracker,
      sessionSpendCapUsd: 1.5,
    });

    await expect(engine.runTurn("sess-cap", "Do work")).rejects.toThrow(
      SpendCapExceededError,
    );
    // Step 1 ran and spent $2.00; Step 2 was blocked before calling the model
    expect(step).toBe(1);
    expect(costTracker.getSessionSpendUsd("sess-cap")).toBeCloseTo(2.0, 6);
  });

  test("aborts StreamingToolExecutor and strips provider thinking/reasoning parts before 529 fallback retry", async () => {
    const registry = new ToolRegistry();
    let abortedObserved = false;
    let fallbackSawCleanToolExec = false;

    registry.register(
      defineTool({
        name: "slow_probe",
        description: "Checks abort signal",
        inputSchema: z.object({ tag: z.string() }),
        isConcurrencySafe: true,
        permission: "allow",
        execute: async ({ tag }, ctx) => {
          if (tag === "primary-mid-stream") {
            await new Promise<void>((resolve) => {
              if (ctx.abortSignal.aborted) {
                abortedObserved = true;
                resolve();
                return;
              }
              ctx.abortSignal.addEventListener(
                "abort",
                () => {
                  abortedObserved = true;
                  resolve();
                },
                { once: true },
              );
            });
            throw new Error("Aborted");
          }
          fallbackSawCleanToolExec = true;
          return `ran:${tag}`;
        },
      }),
    );

    let executorAbortCount = 0;
    const primaryModel = new MockLanguageModelV3({
      modelId: "anthropic/claude-opus-4-6",
      doStream: async () => ({
        stream: makeTextStream([
          { type: "stream-start", warnings: [] },
          {
            type: "tool-call",
            toolCallId: "tc-orphan",
            toolName: "slow_probe",
            input: JSON.stringify({ tag: "primary-mid-stream" }),
          },
          {
            type: "error",
            error: new APICallError({
              message: "Overloaded",
              url: "https://api.anthropic.com/v1/messages",
              requestBodyValues: {},
              statusCode: 529,
              responseHeaders: {},
              isRetryable: true,
            }),
          },
        ]),
      }),
    });

    const fallbackPrompts: unknown[] = [];
    let fallbackCall = 0;
    const fallbackModel = new MockLanguageModelV3({
      modelId: "openai/gpt-4o",
      doStream: async (options) => {
        fallbackCall += 1;
        fallbackPrompts.push(options.prompt);
        if (fallbackCall === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "tc-fallback",
                toolName: "slow_probe",
                input: JSON.stringify({ tag: "fallback-step" }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: usageV3(),
              },
            ]),
          };
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "fallback-complete" },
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

    const engine = new AgentEngine({
      model: primaryModel,
      fallbackModels: [fallbackModel],
      toolRegistry: registry,
      createToolExecutor: (opts) => {
        const exec = new StreamingToolExecutor({ ...opts, registry });
        const origAbort = exec.abort.bind(exec);
        exec.abort = (reason?: unknown) => {
          executorAbortCount += 1;
          origAbort(reason);
        };
        return exec;
      },
    });

    const priorWithThinking = [
      { role: "user", content: "Earlier question" },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "secret internal chain of thought",
            providerOptions: {
              anthropic: { signature: "sig-anthropic-123" },
            },
          },
          {
            type: "text",
            text: "Earlier answer",
            providerOptions: {
              google: { thoughtSignature: "sig-google-456" },
            },
          },
        ],
      },
    ] as unknown as ModelMessage[];

    const result = await engine.runTurn("sess-529", "Continue safely", {
      messages: priorWithThinking,
    });

    expect(result.text).toBe("fallback-complete");
    // Step 1 and Step 2 each attempted primaryModel, failed with 529, and aborted their executor before falling back.
    expect(executorAbortCount).toBe(2);
    expect(abortedObserved).toBe(true);
    expect(fallbackSawCleanToolExec).toBe(true);

    const firstFallbackPromptStr = JSON.stringify(fallbackPrompts[0]);
    expect(firstFallbackPromptStr).not.toContain("sig-anthropic-123");
    expect(firstFallbackPromptStr).not.toContain("sig-google-456");
    expect(firstFallbackPromptStr).not.toContain("secret internal chain of thought");
    expect(firstFallbackPromptStr).toContain("Earlier answer");
    // No orphaned tool result from tc-orphan in final messages
    expect(JSON.stringify(result.messages)).not.toContain("tc-orphan");
  });

  test("unwraps nested AI SDK lastError.responseBody JSON detail into turn.failed error message", async () => {
    const events: HarnessEvent[] = [];
    const bus = new EventBus();
    bus.subscribe({ type: "turn.failed" }, (ev) => {
      events.push(ev);
    });

    const upstreamErr = Object.assign(new Error("Failed after 3 attempts. Last error: AI_APICallError: Bad Gateway"), {
      lastError: Object.assign(new Error("Bad Gateway"), {
        responseBody: JSON.stringify({
          error: 'Post "https://ollama.com:443/v1/chat/completions": tls: failed to verify certificate',
        }),
      }),
    });

    const failingModel = new MockLanguageModelV3({
      doStream: async () => {
        throw upstreamErr;
      },
    });

    const engine = new AgentEngine({
      model: failingModel,
      toolRegistry: new ToolRegistry(),
      eventBus: bus,
    });

    await expect(engine.runTurn("sess-err", "Hello")).rejects.toThrow("Bad Gateway");
    expect(events).toHaveLength(1);
    const failedEv = events[0] as Extract<HarnessEvent, { type: "turn.failed" }>;
    expect(failedEv.error).toContain("tls: failed to verify certificate");
  });

  test("buildWorkspaceSnapshot summarizes workspace & freezes per-session system prompt", async () => {
    expect(buildWorkspaceSnapshot("")).toBe("");
    expect(buildWorkspaceSnapshot(join(tmpdir(), "nonexistent-harness-ws-xyz"))).toBe("");

    const ws = createTempDir("harness-ws-snap-");
    try {
      mkdirSync(join(ws, "packages", "core"), { recursive: true });
      mkdirSync(join(ws, "packages", "cli"), { recursive: true });
      mkdirSync(join(ws, "apps", "desktop"), { recursive: true });
      writeFileSync(
        join(ws, "package.json"),
        JSON.stringify({
          name: "my-monorepo",
          workspaces: ["packages/*", "apps/*"],
        }),
      );

      const snapshot = buildWorkspaceSnapshot(ws);
      expect(snapshot).toContain("[WORKSPACE]");
      expect(snapshot).toContain(`Directory: ${ws}`);
      expect(snapshot).toContain('Root package.json: name="my-monorepo"');
      expect(snapshot).toContain("- packages/: cli, core");
      expect(snapshot).toContain("- apps/: desktop");

      const seenSystems: unknown[] = [];
      const model = new MockLanguageModelV3({
        doStream: async (options) => {
          seenSystems.push(
            options.prompt.find((m) => m.role === "system")?.content,
          );
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "ok" },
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

      const engine = new AgentEngine({
        model,
        toolRegistry: new ToolRegistry(),
        workspaceDir: ws,
      });

      await engine.runTurn("sess-ws-freeze", "First");
      // Mutate workspace on disk mid-session
      mkdirSync(join(ws, "packages", "added-mid-session"), { recursive: true });
      await engine.runTurn("sess-ws-freeze", "Second");

      expect(String(seenSystems[0])).toContain("- packages/: cli, core");
      expect(String(seenSystems[1])).toBe(String(seenSystems[0]));
      expect(String(seenSystems[1])).not.toContain("added-mid-session");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("omits ToolSearch when no deferred tools exist and narrows small local model toolsets", async () => {
    const registry = new ToolRegistry();
    for (const name of [
      "read",
      "glob",
      "grep",
      "bash",
      "write",
      "hashline_edit",
      "ToolSearch",
      "execute_code",
      "read_tool_result",
      "spawn_subagent",
      "update_plan",
      "web_search",
    ]) {
      registry.register(
        defineTool({
          name,
          description: `${name} tool`,
          inputSchema: z.object({}),
          isReadOnly: name === "read" || name === "glob" || name === "grep" || name === "ToolSearch" || name === "update_plan" || name === "web_search" || name === "read_tool_result",
          permission: "allow",
          execute: async () => "ok",
        }),
      );
    }

    expect(isSmallLocalModel("ollama/llama3.2:3b")).toBe(true);
    expect(isSmallLocalModel("ollama/gemma4:31b-cloud")).toBe(false);
    expect(isSmallLocalModel("anthropic/claude-sonnet-4-6")).toBe(false);

    const cloudSeenTools: string[][] = [];
    const cloudModel = new MockLanguageModelV3({
      doStream: async (options) => {
        cloudSeenTools.push((options.tools ?? []).map((t) => t.name).sort());
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "cloud ok" },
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

    const cloudEngine = new AgentEngine({
      model: cloudModel,
      modelId: "anthropic/claude-sonnet-4-6",
      toolRegistry: registry,
    });
    await cloudEngine.runTurn("sess-cloud-tools", "Hi");
    expect(cloudSeenTools[0]).not.toContain("ToolSearch");
    expect(cloudSeenTools[0]).toContain("execute_code");
    expect(cloudSeenTools[0]).toContain("read");

    const localSeenTools: string[][] = [];
    const localModel = new MockLanguageModelV3({
      doStream: async (options) => {
        localSeenTools.push((options.tools ?? []).map((t) => t.name).sort());
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "local ok" },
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

    const localEngine = new AgentEngine({
      model: localModel,
      modelId: "ollama/llama3.2:3b",
      toolRegistry: registry,
    });
    await localEngine.runTurn("sess-local-tools", "Hi");
    expect(localSeenTools[0]).toEqual([
      "bash",
      "glob",
      "grep",
      "hashline_edit",
      "read",
      "write",
    ]);
  });

  test("strips malformed leaked JSON tool calls and recovers valid read-only calls while preserving user JSON", async () => {
    // 1. Malformed + trailing prose: strip JSON block, never execute bash, emit clean prose
    const bus = new EventBus();
    const deltas: string[] = [];
    bus.subscribe({ type: "text.delta" }, (ev) => {
      if (ev.type === "text.delta") {
        deltas.push(ev.delta);
      }
    });

    let bashCalled = false;
    let readCalledWith: string | undefined;
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "bash",
        description: "Run bash",
        inputSchema: z.object({ command: z.string() }),
        isReadOnly: false,
        permission: "allow",
        execute: async () => {
          bashCalled = true;
          return "ran";
        },
      }),
    );
    registry.register(
      defineTool({
        name: "read",
        description: "Read file",
        inputSchema: z.object({ path: z.string() }),
        isReadOnly: true,
        permission: "allow",
        execute: async ({ path }) => {
          readCalledWith = path;
          return '{"name":"my-repo"}';
        },
      }),
    );

    const leakedProseModel = new MockLanguageModelV3({
      doStream: async () => ({
        stream: makeTextStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "}\n\n" },
          {
            type: "text-delta",
            id: "t1",
            delta: '{"name": "bash", "parameters": {"command": "bad"}}',
          },
          { type: "text-delta", id: "t1", delta: "Here are the packages." },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: usageV3(),
          },
        ]),
      }),
    });

    const proseEngine = new AgentEngine({
      model: leakedProseModel,
      toolRegistry: registry,
      eventBus: bus,
    });
    const proseResult = await proseEngine.runTurn("sess-leak-strip", "List");
    expect(bashCalled).toBe(false);
    expect(proseResult.text).toBe("Here are the packages.");
    expect(deltas.join("")).toBe("Here are the packages.");

    // 2. Valid read-only leaked JSON call with no trailing prose recovers and executes natively
    let readStep = 0;
    const recoverReadModel = new MockLanguageModelV3({
      doStream: async () => {
        readStep += 1;
        if (readStep === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              {
                type: "text-delta",
                id: "t1",
                delta: '{"name": "read", "parameters": {"path": "package.json"}}',
              },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(),
              },
            ]),
          };
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "Package is my-repo." },
            { type: "text-end", id: "t2" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(),
            },
          ]),
        };
      },
    });

    const recoverEngine = new AgentEngine({
      model: recoverReadModel,
      toolRegistry: registry,
    });
    const recoverResult = await recoverEngine.runTurn("sess-leak-recover", "Read pkg");
    expect(readCalledWith).toBe("package.json");
    expect(recoverResult.steps).toBe(2);
    expect(recoverResult.text).toBe("Package is my-repo.");

    // 3. Regular user-requested JSON objects pass through untouched
    for (const jsonPayload of ['{"answer": 42}', '{"name": "Alice", "role": "dev"}']) {
      const jsonModel = new MockLanguageModelV3({
        doStream: async () => ({
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: jsonPayload },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(),
            },
          ]),
        }),
      });
      const jsonEngine = new AgentEngine({
        model: jsonModel,
        toolRegistry: registry,
      });
      const jsonRes = await jsonEngine.runTurn(`sess-json-${jsonPayload.length}`, "Return JSON");
      expect(jsonRes.text).toBe(jsonPayload);
    }
  });

  test("formatToolOutputForModel compacts read/glob outputs and small local models receive crisp tool descriptions", async () => {
    const compactRead = formatToolOutputForModel("read", {
      path: "/repo/package.json",
      offset: 1,
      limit: 2,
      totalLines: 2,
      truncated: false,
      fileHash: "deadbeef",
      mtimeMs: 12345,
      content: 'L1:abcd| {\nL2:ef01|   "name": "harness"',
      lines: [
        { line: 1, hash: "abcd", text: "{" },
        { line: 2, hash: "ef01", text: '  "name": "harness"' },
      ],
    });
    expect(compactRead).toContain("File: /repo/package.json (lines 1-2 of 2)");
    expect(compactRead).not.toContain('"lines"');
    expect(compactRead).not.toContain('"fileHash"');

    const emptyGlob = formatToolOutputForModel("glob", {
      cwd: "/repo",
      pattern: "workspace/*",
      files: [],
      count: 0,
      truncated: false,
    });
    expect(emptyGlob).toContain('No files matched glob pattern "workspace/*" in /repo');
    expect(emptyGlob).toContain("use the read tool instead");

    const nonEmptyGlob = formatToolOutputForModel("glob", {
      cwd: "/repo",
      pattern: "packages/*/package.json",
      files: ["packages/core/package.json", "packages/cli/package.json"],
      count: 2,
      truncated: false,
    });
    expect(nonEmptyGlob).toContain('Matched 2 files for "packages/*/package.json"');
    expect(nonEmptyGlob).toContain("packages/core/package.json");

    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "read",
        description: "Verbose original read description",
        inputSchema: z.object({ path: z.string() }),
        isReadOnly: true,
        permission: "allow",
        execute: async () => "ok",
      }),
    );
    registry.register(
      defineTool({
        name: "glob",
        description: "Verbose original glob description",
        inputSchema: z.object({ pattern: z.string() }),
        isReadOnly: true,
        permission: "allow",
        execute: async () => "ok",
      }),
    );

    const seenDescriptions: Record<string, string | undefined> = {};
    const localModel = new MockLanguageModelV3({
      doStream: async (options) => {
        for (const t of options.tools ?? []) {
          if (t.type === "function") {
            seenDescriptions[t.name] = t.description;
          }
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "ok" },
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

    const engine = new AgentEngine({
      model: localModel,
      modelId: "ollama/llama3.2:3b",
      toolRegistry: registry,
    });
    await engine.runTurn("sess-crisp-desc", "Hi");
    expect(seenDescriptions.read).toContain("contents of a file");
    expect(seenDescriptions.glob).toContain("Searches filenames only, never file contents");
  });

  test("repairs truncated curly-quote leaked read-only JSON tool call and retries once on unrepairable malformed JSON", async () => {
    const registry = new ToolRegistry();
    let seenPattern: string | undefined;
    registry.register(
      defineTool({
        name: "glob",
        description: "Find files",
        inputSchema: z.object({
          pattern: z.string(),
          cwd: z.string().optional(),
          dot: z.boolean().optional(),
          maxResults: z.number().nullable().optional(),
        }),
        isReadOnly: true,
        permission: "allow",
        execute: async (input) => {
          seenPattern = input.pattern;
          return {
            cwd: "/repo",
            pattern: input.pattern,
            files: ["packages/core/package.json", "packages/cli/package.json"],
            count: 2,
            truncated: false,
          };
        },
      }),
    );

    // 1. Truncated curly-quote glob JSON recovers and executes natively on finalize
    let stepA = 0;
    const repairModel = new MockLanguageModelV3({
      doStream: async () => {
        stepA += 1;
        if (stepA === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              {
                type: "text-delta",
                id: "t1",
                delta:
                  '{"name":"glob","parameters":{"pattern":"packages/**/*","cwd":"/repo","dot":false,"maxResults":null,”}',
              },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(),
              },
            ]),
          };
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "Found core and cli." },
            { type: "text-end", id: "t2" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(),
            },
          ]),
        };
      },
    });

    const repairEngine = new AgentEngine({
      model: repairModel,
      toolRegistry: registry,
    });
    const repairRes = await repairEngine.runTurn("sess-repair-glob", "List packages");
    expect(seenPattern).toBe("packages/**/*");
    expect(repairRes.steps).toBe(2);
    expect(repairRes.text).toBe("Found core and cli.");

    // 2. Unrepairable malformed JSON triggers 1-shot plain-text retry with zero raw JSON output
    let stepB = 0;
    const seenMessagesB: unknown[] = [];
    const retryModel = new MockLanguageModelV3({
      doStream: async (options) => {
        stepB += 1;
        seenMessagesB.push(options.prompt);
        if (stepB === 1) {
          return {
            stream: makeTextStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              {
                type: "text-delta",
                id: "t1",
                delta: '{"name":"glob","parameters":{corrupted_non_json!!!',
              },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(),
              },
            ]),
          };
        }
        return {
          stream: makeTextStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "Clean retry answer." },
            { type: "text-end", id: "t2" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(),
            },
          ]),
        };
      },
    });

    const retryEngine = new AgentEngine({
      model: retryModel,
      toolRegistry: registry,
    });
    const retryRes = await retryEngine.runTurn("sess-retry-malformed", "List packages");
    expect(retryRes.steps).toBe(2);
    expect(retryRes.text).toBe("Clean retry answer.");
    expect(JSON.stringify(seenMessagesB[1])).toContain("Do not print raw JSON tool calls");
  });

  test("repairToolCallArgs normalizes empty and aliased glob inputs", () => {
    expect(repairToolCallArgs("glob", {})).toEqual({ pattern: "*" });
    expect(repairToolCallArgs("glob", { path: "apps" })).toEqual({
      path: "apps",
      cwd: "apps",
      pattern: "*",
    });
    expect(repairToolCallArgs("glob", { path: "packages/*" })).toEqual({
      path: "packages/*",
      pattern: "packages/*",
    });
    expect(repairToolCallArgs("glob", { query: "*.ts" })).toEqual({
      query: "*.ts",
      pattern: "*.ts",
    });
    expect(repairToolCallArgs("glob", { pattern: "**/*.ts" })).toEqual({
      pattern: "**/*.ts",
    });
    expect(repairToolCallArgs("read", {})).toEqual({});
  });
});

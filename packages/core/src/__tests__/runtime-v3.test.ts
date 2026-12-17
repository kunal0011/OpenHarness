import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { z } from "zod";
import {
  AgentEngine,
  EventBus,
  LaneScheduler,
  NotificationQueue,
  SessionRuntimeRegistry,
  TaskRegistry,
  extractEmbeddedLeakedToolCalls,
  type HarnessEvent,
  type JsonlEntryLike,
  type SessionStoreLike,
  type ToolContext,
  type TranscriptTreeLike,
} from "../index";
import { JsonlTree, SqliteStore } from "@harness/storage";
import { SubagentOrchestrator } from "@harness/orchestration";
import {
  ResultOffloader,
  ToolRegistry,
  createRenderCanvasTool,
  defineTool,
} from "@harness/tools";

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

function makeStream(chunks: unknown[]) {
  return simulateReadableStream({ chunks: chunks as never[] });
}

describe("E01: SessionRuntimeRegistry & concurrent turn isolation", () => {
  test("isolates modelId, planMode, approvalMode, effortLevel, and classifier denials per session", () => {
    const reg = new SessionRuntimeRegistry({
      workspaceDir: "/repo/main",
      modelId: "anthropic/claude-sonnet-4-5",
      planMode: "act",
      approvalMode: "manual",
      effortLevel: "medium",
    });

    const a = reg.getOrCreate("sess-a", {
      workspaceDir: "/repo/wt-a",
      environment: "worktree",
    });
    const b = reg.getOrCreate("sess-b");

    reg.patch("sess-b", {
      modelId: "openai/gpt-4o",
      planMode: "plan",
      approvalMode: "full_auto",
      effortLevel: "high",
    });
    reg.recordClassifierDenial("sess-b");
    reg.recordClassifierDenial("sess-b");

    expect(reg.get("sess-a")?.modelId).toBe("anthropic/claude-sonnet-4-5");
    expect(reg.get("sess-a")?.planMode).toBe("act");
    expect(reg.get("sess-a")?.approvalMode).toBe("manual");
    expect(reg.get("sess-a")?.workspaceDir).toBe("/repo/wt-a");
    expect(reg.get("sess-a")?.totalClassifierDenials).toBe(0);

    expect(reg.get("sess-b")?.modelId).toBe("openai/gpt-4o");
    expect(reg.get("sess-b")?.planMode).toBe("plan");
    expect(reg.get("sess-b")?.approvalMode).toBe("full_auto");
    expect(reg.get("sess-b")?.consecutiveClassifierDenials).toBe(2);
    expect(a.environment).toBe("worktree");
    expect(b.environment).toBe("local");

    // Round-trip metadata serialization / hydration
    const serialized = reg.serializeMetadata("sess-b", { custom: "keep-me" });
    const reg2 = new SessionRuntimeRegistry();
    const hydrated = reg2.hydrateFromMetadata("sess-b", serialized);
    expect(hydrated.modelId).toBe("openai/gpt-4o");
    expect(hydrated.planMode).toBe("plan");
    expect(hydrated.approvalMode).toBe("full_auto");
    expect(hydrated.effortLevel).toBe("high");
    expect(hydrated.totalClassifierDenials).toBe(2);
    expect(serialized.custom).toBe("keep-me");
  });

  test("concurrent LaneScheduler turns on Session A and B do not bleed planMode, approvalMode, or modelId", async () => {
    const scheduler = new LaneScheduler({ maxGlobalConcurrent: 4 });
    const runtimeRegistry = new SessionRuntimeRegistry({
      planMode: "act",
      approvalMode: "manual",
    });

    let releaseSessionA!: () => void;
    const sessionAGate = new Promise<void>((r) => {
      releaseSessionA = r;
    });
    let sessionAStarted!: () => void;
    const sessionAEntered = new Promise<void>((r) => {
      sessionAStarted = r;
    });

    const seenSystemPrompts = new Map<string, string>();
    const seenApprovalModes = new Map<string, string | undefined>();

    const modelA = new MockLanguageModelV3({
      modelId: "model-a",
      doStream: async (opts) => {
        const promptText = JSON.stringify(opts.prompt);
        seenSystemPrompts.set("sess-a", promptText);
        sessionAStarted();
        await sessionAGate;
        return {
          stream: makeStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "reply-a" },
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

    const modelB = new MockLanguageModelV3({
      modelId: "model-b",
      doStream: async (opts) => {
        seenSystemPrompts.set("sess-b", JSON.stringify(opts.prompt));
        return {
          stream: makeStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "reply-b" },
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
      model: modelA,
      modelId: "model-a",
      laneScheduler: scheduler,
      sessionRuntimeRegistry: runtimeRegistry,
      createToolExecutor: (opts) => {
        seenApprovalModes.set(opts.sessionId, opts.approvalMode);
        return {
          push() {},
          async flushOrderedResults() {
            return [];
          },
        };
      },
    });

    const turnAPromise = engine.runTurn("sess-a", "Hello from A");
    await sessionAEntered;

    // Mutate Session B settings while Session A is mid-turn
    engine.setModel(modelB, "sess-b");
    engine.setPlanMode("plan", "sess-b");
    engine.setApprovalMode("full_auto", "sess-b");

    const turnB = await engine.runTurn("sess-b", "Hello from B");
    releaseSessionA();
    const turnA = await turnAPromise;

    expect(turnA.text).toBe("reply-a");
    expect(turnB.text).toBe("reply-b");
    expect(seenSystemPrompts.get("sess-a")).not.toContain("[PLAN MODE ACTIVE]");
    expect(seenSystemPrompts.get("sess-b")).toContain("[PLAN MODE ACTIVE]");
    expect(seenApprovalModes.get("sess-a")).toBe("manual");
    expect(seenApprovalModes.get("sess-b")).toBe("full_auto");
    expect(engine.getPlanMode("sess-a")).toBe("act");
    expect(engine.getPlanMode("sess-b")).toBe("plan");
  });

  test("inline fallback executor enforces deny BEFORE prompting and emits ONE canonical requestId", async () => {
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe("*", (e) => {
      events.push(e);
    });

    let promptCount = 0;
    const seenRequestIds: Array<string | undefined> = [];

    const toolsMap = new Map<
      string,
      {
        name: string;
        description: string;
        inputSchema: z.ZodTypeAny;
        permission: "deny" | "ask";
        execute: () => Promise<string>;
      }
    >([
      [
        "denied_tool",
        {
          name: "denied_tool",
          description: "Always denied",
          inputSchema: z.object({}),
          permission: "deny",
          execute: async () => "should-not-run",
        },
      ],
      [
        "ask_tool",
        {
          name: "ask_tool",
          description: "Requires approval",
          inputSchema: z.object({ x: z.string() }),
          permission: "ask",
          execute: async () => "approved-result",
        },
      ],
    ]);

    let step = 0;
    const model = new MockLanguageModelV3({
      modelId: "test/fallback",
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: makeStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "tc-deny",
                toolName: "denied_tool",
                input: "{}",
              },
              {
                type: "tool-call",
                toolCallId: "tc-ask",
                toolName: "ask_tool",
                input: JSON.stringify({ x: "ok" }),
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
          stream: makeStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "done" },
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
      eventBus: bus,
      toolRegistry: {
        list: () => Array.from(toolsMap.values()),
        get: (n) => toolsMap.get(n),
      },
    });

    await engine.runTurn("sess-fb", "Run both", {
      requestInteractiveApproval: async (req) => {
        promptCount += 1;
        seenRequestIds.push(req.requestId);
        return { decision: "allow" };
      },
    });

    // Prompted ONCE only for ask_tool (never for denied_tool, and no duplicate second prompt!)
    expect(promptCount).toBe(1);
    expect(seenRequestIds[0]).toBeTruthy();

    const reqEvents = events.filter((e) => e.type === "permission.requested");
    const resEvents = events.filter((e) => e.type === "permission.resolved");
    expect(reqEvents).toHaveLength(1);
    expect(resEvents).toHaveLength(1);
    expect(reqEvents[0]!.requestId).toBe(seenRequestIds[0]!);
    expect(resEvents[0]!.requestId).toBe(seenRequestIds[0]!);
  });
});

describe("E04: Turn Items v2 protocol, EventBus seq, AgentEngine emission & Close-All-Open", () => {
  test("EventBus assigns strictly increasing gap-free seq per session concurrently", () => {
    const bus = new EventBus();
    bus.hydrateSeq("s-b", 10);

    const aSeqs: number[] = [];
    const bSeqs: number[] = [];
    bus.subscribe({ sessionId: "s-a" }, (e) => {
      aSeqs.push(e.seq!);
    });
    bus.subscribe({ sessionId: "s-b" }, (e) => {
      bSeqs.push(e.seq!);
    });

    for (let i = 0; i < 5; i += 1) {
      const evA = bus.emit({
        type: "text.delta",
        sessionId: "s-a",
        turnId: "t1",
        delta: `a${i}`,
        timestamp: i,
      });
      const evB = bus.emit({
        type: "text.delta",
        sessionId: "s-b",
        turnId: "t2",
        delta: `b${i}`,
        timestamp: i,
      });
      expect(evA.v).toBe(2);
      expect(evB.v).toBe(2);
    }

    expect(aSeqs).toEqual([1, 2, 3, 4, 5]);
    expect(bSeqs).toEqual([11, 12, 13, 14, 15]);
    expect(bus.getSeq("s-a")).toBe(5);
    expect(bus.getSeq("s-b")).toBe(15);
  });

  test("multi-step turn emits interleaved ordered ordinals, persists reasoning in BOTH branches, streams output/argsJson, echoes steer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-v2-turn-"));
    const tree = new JsonlTree(join(dir, "transcript.jsonl"));
    const store = new SqliteStore(":memory:");
    const bus = new EventBus();
    const scheduler = new LaneScheduler();
    const events: HarnessEvent[] = [];
    bus.subscribe("*", (e) => {
      events.push(e);
    });

    try {
      const editTool = {
        name: "write",
        description: "Mock write with diff + streaming output",
        inputSchema: z.object({ path: z.string() }),
        permission: "allow" as const,
        toolKind: "edit" as const,
        execute: async (_args: unknown, ctx: ToolContext) => {
          ctx.emit?.({ type: "output", chunk: "writing chunk 1\n", stream: "stdout" });
          // Queue a steer message mid-tool execution
          void scheduler.enqueue("sess-v2", () => "focus on tests", "steer", {
            payload: "focus on tests",
          });
          return {
            path: "src/foo.ts",
            unifiedDiff: "--- a/src/foo.ts\n+++ b/src/foo.ts\n@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n",
            hunks: [
              {
                id: "h1",
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 2,
                header: "@@ -1,1 +1,2 @@",
                lines: [" const a = 1;", "+const b = 2;"],
                status: "pending",
              },
            ],
          };
        },
      };

      let step = 0;
      const model = new MockLanguageModelV3({
        modelId: "test/reasoning-model",
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              stream: makeStream([
                { type: "stream-start", warnings: [] },
                { type: "reasoning-start", id: "r1" },
                { type: "reasoning-delta", id: "r1", delta: "Thinking step 1" },
                { type: "reasoning-end", id: "r1" },
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: "Editing now." },
                { type: "text-end", id: "t1" },
                { type: "tool-input-start", id: "tc-1", toolName: "write" },
                { type: "tool-input-delta", id: "tc-1", delta: '{"path":"src/foo.ts"}' },
                {
                  type: "tool-call",
                  toolCallId: "tc-1",
                  toolName: "write",
                  input: JSON.stringify({ path: "src/foo.ts" }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: usageV3(20, 10),
                },
              ]),
            };
          }
          return {
            stream: makeStream([
              { type: "stream-start", warnings: [] },
              { type: "reasoning-start", id: "r2" },
              { type: "reasoning-delta", id: "r2", delta: "Final thought" },
              { type: "reasoning-end", id: "r2" },
              { type: "text-start", id: "t2" },
              { type: "text-delta", id: "t2", delta: "All done." },
              { type: "text-end", id: "t2" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(30, 12),
              },
            ]),
          };
        },
      });

      const engine = new AgentEngine({
        model,
        eventBus: bus,
        laneScheduler: scheduler,
        store,
        tree,
        toolRegistry: {
          list: () => [editTool],
          get: (n) => (n === "write" ? editTool : undefined),
        },
      });

      const res = await engine.runTurn("sess-v2", "Update foo.ts");
      expect(res.steps).toBe(2);

      // Verify monotonic gap-free seq across all events
      const seqs = events.map((e) => e.seq!);
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));

      // Verify step events
      expect(events.filter((e) => e.type === "step.started")).toHaveLength(2);
      expect(events.filter((e) => e.type === "step.completed")).toHaveLength(2);

      // Verify completed TurnItem kinds and strictly increasing ordinals
      const completedItems = events
        .filter((e) => e.type === "item.completed")
        .map((e) => (e as Extract<HarnessEvent, { type: "item.completed" }>).item);

      expect(completedItems.map((i) => i.kind)).toEqual([
        "user_message", // prompt
        "reasoning",    // step 1 reasoning
        "agent_message",// step 1 text
        "tool_call",    // step 1 write tool
        "user_message", // steer echo
        "reasoning",    // step 2 reasoning
        "agent_message",// step 2 final text
      ]);
      expect(completedItems.map((i) => i.ordinal)).toEqual([0, 1, 2, 3, 4, 5, 6]);

      // Verify steer echo origin
      const steerItem = completedItems[4]!;
      expect(steerItem.kind === "user_message" && steerItem.origin).toBe("steer");

      // Verify output delta + argsJson delta + inline diff + turn.diff_updated
      expect(
        events.some(
          (e) =>
            e.type === "item.delta" &&
            e.field === "output" &&
            e.delta.includes("writing chunk 1"),
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) => e.type === "item.delta" && e.field === "argsJson",
        ),
      ).toBe(true);
      const toolItem = completedItems[3]!;
      expect(toolItem.kind === "tool_call" && toolItem.diff?.additions).toBe(1);
      expect(events.some((e) => e.type === "turn.diff_updated")).toBe(true);

      // Verify reasoning persisted in BOTH tool-step and final-step assistant messages in JsonlTree
      const session = store.getSession("sess-v2")!;
      const branch = tree.getBranch(session.headEntryId!);
      const assistantMsgs = branch
        .filter((e) => e.data.type === "message" && e.data.role === "assistant")
        .map((e) => e.data.message as { content: unknown });
      expect(assistantMsgs).toHaveLength(2);
      expect(JSON.stringify(assistantMsgs[0]!.content)).toContain("Thinking step 1");
      expect(JSON.stringify(assistantMsgs[1]!.content)).toContain("Final thought");

      // Verify turn_item entries persisted in JsonlTree
      const persistedItems = branch.filter((e) => e.data.type === "turn_item");
      expect(persistedItems).toHaveLength(7);

      // Verify turn.completed carries v2 metadata
      const turnDone = events.find((e) => e.type === "turn.completed") as Extract<
        HarnessEvent,
        { type: "turn.completed" }
      >;
      expect(turnDone.status).toBe("completed");
      expect(turnDone.stepCount).toBe(2);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Close-All-Open Invariant closes open agent_message and pending tool_call with cancelled BEFORE turn.completed(interrupted)", async () => {
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe("*", (e) => {
      events.push(e);
    });

    const controller = new AbortController();
    const model = new MockLanguageModelV3({
      modelId: "test/abort-model",
      doStream: async () => {
        let step = 0;
        return {
          stream: new ReadableStream({
            async pull(ctrl) {
              step += 1;
              if (step === 1) {
                ctrl.enqueue({ type: "stream-start", warnings: [] } as never);
                ctrl.enqueue({ type: "text-start", id: "t1" } as never);
                ctrl.enqueue({
                  type: "text-delta",
                  id: "t1",
                  delta: "partial...",
                } as never);
                ctrl.enqueue({
                  type: "tool-input-start",
                  id: "tc-open",
                  toolName: "bash",
                } as never);
              } else {
                await new Promise((r) => setTimeout(r, 15));
                controller.abort(new Error("user pressed stop"));
                ctrl.enqueue({ type: "abort" } as never);
                ctrl.close();
              }
            },
          }),
        };
      },
    });

    const engine = new AgentEngine({ model, eventBus: bus });
    await expect(
      engine.runTurn("sess-abort", "Start long task", {
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow();

    const turnCompletedIdx = events.findIndex((e) => e.type === "turn.completed");
    expect(turnCompletedIdx).toBeGreaterThan(-1);
    const turnCompleted = events[turnCompletedIdx] as Extract<
      HarnessEvent,
      { type: "turn.completed" }
    >;
    expect(turnCompleted.status).toBe("interrupted");

    // Every item.started must have a matching item.completed BEFORE turn.completed
    const startedIds = events
      .filter((e) => e.type === "item.started")
      .map((e) => (e as Extract<HarnessEvent, { type: "item.started" }>).itemId);
    expect(startedIds.length).toBeGreaterThanOrEqual(2);

    for (const id of startedIds) {
      const completedIdx = events.findIndex(
        (e) => e.type === "item.completed" && e.itemId === id,
      );
      expect(completedIdx).toBeGreaterThan(-1);
      expect(completedIdx).toBeLessThan(turnCompletedIdx);
    }

    const cancelledTool = events.find(
      (e) => e.type === "item.completed" && e.itemId === "tc-open",
    ) as Extract<HarnessEvent, { type: "item.completed" }>;
    expect(cancelledTool.item.status).toBe("cancelled");
  });

  test("SubagentOrchestrator propagates parentItemId on subagent events and child turn events", async () => {
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe("*", (e) => {
      events.push(e);
    });

    const model = new MockLanguageModelV3({
      modelId: "test/child",
      doStream: async () => ({
        stream: makeStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "child done" },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: usageV3(),
          },
        ]),
      }),
    });

    const engine = new AgentEngine({ model, eventBus: bus });
    const orchestrator = new SubagentOrchestrator({
      engine,
      eventBus: bus,
    });

    const res = await orchestrator.spawnSubagent({
      parentSessionId: "sess-parent",
      parentTurnId: "turn-parent-1",
      parentItemId: "tc-spawn-42",
      role: "researcher",
      prompt: "Check docs",
    });

    expect(res.ok).toBe(true);
    expect(res.parentItemId).toBe("tc-spawn-42");

    const spawned = events.find((e) => e.type === "subagent.spawned");
    const completed = events.find((e) => e.type === "subagent.completed");
    const childTurnCompleted = events.find(
      (e) => e.type === "turn.completed" && e.sessionId === res.childSessionId,
    );

    expect(spawned?.parentItemId).toBe("tc-spawn-42");
    expect(completed?.parentItemId).toBe("tc-spawn-42");
    expect(childTurnCompleted?.parentItemId).toBe("tc-spawn-42");
  });
});

describe("E06: TaskRegistry, NotificationQueue, idle wake & reconcileOnBoot", () => {
  test("persists tasks to SQLite, injects <task-notification> at step boundary keeping prefix byte-stable, and reconciles boot orphans to lost", async () => {
    const store = new SqliteStore(":memory:");
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe("*", (e) => {
      events.push(e);
    });

    const wakes: Array<{ sessionId: string; block: string }> = [];
    const queue = new NotificationQueue({
      wakeOnTaskComplete: true,
      isSessionActive: () => false,
      onIdleWake: (sessionId, block) => {
        wakes.push({ sessionId, block });
      },
      maxConsecutiveFailureWakes: 2,
    });

    const registry = new TaskRegistry({
      store,
      eventBus: bus,
      notificationQueue: queue,
      terminateOrphan: async () => {},
    });

    try {
      // 1. Register + complete a background task -> emits events + triggers idle wake
      const t1 = await registry.register({
        kind: "bash",
        sessionId: "sess-bg",
        title: "bun test",
        command: "bun test",
        outputPath: "/tmp/t1.log",
      });
      await registry.finish(t1.id, "completed", {
        exitCode: 0,
        bytesWritten: 128,
        tail: "10 pass",
      });

      expect(events.some((e) => e.type === "task.started" && e.taskId === t1.id)).toBe(true);
      expect(events.some((e) => e.type === "task.completed" && e.taskId === t1.id)).toBe(true);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.block).toContain("<task-notification");
      expect(wakes[0]!.block).toContain("10 pass");

      // 2. Bounded failure wake loop prevention (maxConsecutiveFailureWakes = 2)
      for (let i = 0; i < 4; i += 1) {
        const tf = await registry.register({
          kind: "bash",
          sessionId: "sess-fail-loop",
          title: `fail-${i}`,
          outputPath: `/tmp/f${i}.log`,
        });
        await registry.finish(tf.id, "failed", { exitCode: 1 });
      }
      const failWakes = wakes.filter((w) => w.sessionId === "sess-fail-loop");
      expect(failWakes).toHaveLength(2);

      // 3. Pre-seed stale running task and verify reconcileOnBoot marks it "lost"
      store.upsertTask({
        id: "orphan-1",
        kind: "bash",
        sessionId: "sess-bg",
        title: "old dev server",
        command: "bun run dev",
        status: "running",
        pid: 999_999,
        pgid: 999_999,
        tty: false,
        outputPath: "/tmp/orphan-1.log",
        bytesWritten: 512,
        startedAt: Date.now() - 60_000,
      });

      const bootRegistry = new TaskRegistry({
        store,
        terminateOrphan: async () => {},
      });
      const reconciled = await bootRegistry.reconcileOnBoot();
      expect(reconciled).toHaveLength(1);
      expect(reconciled[0]!.id).toBe("orphan-1");
      expect(reconciled[0]!.status).toBe("lost");
      expect(reconciled[0]!.outputPath).toBe("/tmp/orphan-1.log");
      expect(store.getTask("orphan-1")?.status).toBe("lost");
    } finally {
      store.close();
    }
  });
});

describe("V4-E05-S01 & V4-E04-S01: Abort settlement, stream-strip gating, \\\\ scanner & async store", () => {
  test("awaits executor.abort() BEFORE emitting turn.completed(interrupted)", async () => {
    const bus = new EventBus();
    const order: string[] = [];
    bus.subscribe("*", (e) => {
      if (e.type === "turn.completed") {
        order.push(`turn.completed:${e.status}`);
      }
    });

    const controller = new AbortController();
    const model = new MockLanguageModelV3({
      modelId: "test/abort-await",
      doStream: async () => ({
        stream: new ReadableStream({
          async pull(ctrl) {
            ctrl.enqueue({ type: "stream-start", warnings: [] } as never);
            await new Promise((r) => setTimeout(r, 10));
            controller.abort(new Error("stop"));
            ctrl.enqueue({ type: "abort" } as never);
            ctrl.close();
          },
        }),
      }),
    });

    const engine = new AgentEngine({
      model,
      eventBus: bus,
      createToolExecutor: () => ({
        push: () => {},
        flushOrderedResults: async () => [],
        abort: async () => {
          await new Promise((r) => setTimeout(r, 20));
          order.push("executor.abort:settled");
        },
      }),
    });

    await expect(
      engine.runTurn("sess-await-abort", "Run", { abortSignal: controller.signal }),
    ).rejects.toThrow();

    expect(order).toEqual([
      "executor.abort:settled",
      "turn.completed:interrupted",
    ]);
  });

  test("buffers visible text.delta so stripped embedded leaked tool calls never reach live subscribers", async () => {
    const bus = new EventBus();
    const emittedTextDeltas: string[] = [];
    const emittedItemDeltas: string[] = [];
    bus.subscribe("*", (e) => {
      if (e.type === "text.delta") {
        emittedTextDeltas.push(e.delta);
      } else if (e.type === "item.delta" && e.field === "text") {
        emittedItemDeltas.push(e.delta);
      }
    });

    let readCalled = 0;
    let step = 0;
    const model = new MockLanguageModelV3({
      modelId: "test/stream-strip-gate",
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: new ReadableStream({
              start(ctrl) {
                ctrl.enqueue({ type: "stream-start", warnings: [] } as never);
                ctrl.enqueue({ type: "text-start", id: "t1" } as never);
                ctrl.enqueue({
                  type: "text-delta",
                  id: "t1",
                  delta: "Checking now.\n",
                } as never);
                ctrl.enqueue({
                  type: "text-delta",
                  id: "t1",
                  delta: "```json\n",
                } as never);
                ctrl.enqueue({
                  type: "text-delta",
                  id: "t1",
                  delta: '{"name":"read","arguments":{"path":"README.md"}}\n```',
                } as never);
                ctrl.enqueue({ type: "text-end", id: "t1" } as never);
                ctrl.enqueue({
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: usageV3(),
                } as never);
                ctrl.close();
              },
            }),
          };
        }
        return {
          stream: new ReadableStream({
            start(ctrl) {
              ctrl.enqueue({ type: "stream-start", warnings: [] } as never);
              ctrl.enqueue({ type: "text-start", id: "t2" } as never);
              ctrl.enqueue({ type: "text-delta", id: "t2", delta: "Done." } as never);
              ctrl.enqueue({ type: "text-end", id: "t2" } as never);
              ctrl.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: usageV3(),
              } as never);
              ctrl.close();
            },
          }),
        };
      },
    });

    const engine = new AgentEngine({
      model,
      eventBus: bus,
      toolRegistry: {
        list: () => [
          {
            name: "read",
            description: "read",
            inputSchema: z.object({ path: z.string() }),
            isReadOnly: true,
            permission: "allow",
            execute: () => {
              readCalled += 1;
              return "readme";
            },
          },
        ],
        get: (n) =>
          n === "read"
            ? {
                name: "read",
                description: "read",
                inputSchema: z.object({ path: z.string() }),
                isReadOnly: true,
                permission: "allow",
                execute: () => {
                  readCalled += 1;
                  return "readme";
                },
              }
            : undefined,
      },
    });

    const res = await engine.runTurn("sess-gate", "Inspect README");
    expect(readCalled).toBe(1);
    expect(res.text).toBe("Checking now.\nDone.");
    expect(emittedTextDeltas.join("")).toBe("Checking now.\nDone.");
    expect(emittedTextDeltas.join("")).not.toContain("```json");
    expect(emittedTextDeltas.join("")).not.toContain('"name":"read"');
    expect(emittedItemDeltas.join("")).not.toContain('"name":"read"');
  });

  test("extractEmbeddedLeakedToolCalls handles escaped trailing backslashes like \"foo\\\\\" cleanly", () => {
    const known = new Set(["read"]);
    const extracted = extractEmbeddedLeakedToolCalls(
      'Reading path:\n{"name":"read","arguments":{"path":"C:\\\\dir\\\\"}}',
      known,
    );
    expect(extracted.cleanText).toBe("Reading path:");
    expect(extracted.calls).toHaveLength(1);
    expect(extracted.calls[0]?.toolName).toBe("read");
    expect(extracted.calls[0]?.input).toEqual({ path: "C:\\dir\\" });
  });

  test("AgentEngine persists turns cleanly against Promise-returning async SessionStoreLike & TranscriptTreeLike", async () => {
    const sessions = new Map<
      string,
      { id: string; headEntryId: string | null; workspaceDir: string | null; channel: string }
    >();
    const indexed: Array<{ sessionId: string; entryId: string; role: string; content: string }> = [];
    const entries = new Map<string, JsonlEntryLike>();

    const asyncStore: SessionStoreLike = {
      getSession: async (id) => sessions.get(id) ?? null,
      createSession: async (input) => {
        const rec = {
          id: input.id ?? crypto.randomUUID(),
          headEntryId: input.headEntryId ?? null,
          workspaceDir: input.workspaceDir ?? null,
          channel: input.channel ?? "cli",
        };
        sessions.set(rec.id, rec);
        return rec;
      },
      updateSession: async (id, patch) => {
        const cur = sessions.get(id);
        if (!cur) return null;
        if (patch.headEntryId !== undefined) cur.headEntryId = patch.headEntryId;
        if (patch.workspaceDir !== undefined) cur.workspaceDir = patch.workspaceDir;
        return cur;
      },
      indexMessage: async (input) => {
        indexed.push({
          sessionId: input.sessionId,
          entryId: input.entryId,
          role: input.role,
          content: input.content,
        });
      },
    };

    const asyncTree: TranscriptTreeLike = {
      appendEntry: async (parentId, entry, opts) => {
        const rec: JsonlEntryLike = {
          id: opts?.id ?? crypto.randomUUID(),
          parentId,
          timestamp: opts?.timestamp ?? Date.now(),
          data: entry,
        };
        entries.set(rec.id, rec);
        return rec;
      },
      getBranch: async (leafId) => {
        const chain: JsonlEntryLike[] = [];
        let cur: string | null = leafId;
        while (cur) {
          const node = entries.get(cur);
          if (!node) break;
          chain.unshift(node);
          cur = node.parentId;
        }
        return chain;
      },
    };

    const model = new MockLanguageModelV3({
      modelId: "test/async-store",
      doStream: async () => ({
        stream: new ReadableStream({
          start(ctrl) {
            ctrl.enqueue({ type: "stream-start", warnings: [] } as never);
            ctrl.enqueue({ type: "text-start", id: "t1" } as never);
            ctrl.enqueue({ type: "text-delta", id: "t1", delta: "Async persisted!" } as never);
            ctrl.enqueue({ type: "text-end", id: "t1" } as never);
            ctrl.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: usageV3(),
            } as never);
            ctrl.close();
          },
        }),
      }),
    });

    const engine = new AgentEngine({
      model,
      store: asyncStore,
      tree: asyncTree,
    });
    const res = await engine.runTurn("sess-async", "Hello async");
    expect(res.text).toBe("Async persisted!");
    expect(sessions.get("sess-async")?.headEntryId).toBeTruthy();
    expect(indexed.length).toBeGreaterThanOrEqual(2);
    const branch = await asyncTree.getBranch(sessions.get("sess-async")!.headEntryId!);
    expect(branch.length).toBeGreaterThanOrEqual(4);
  });
});

describe("Gate 1 & Gate 2 Regressions: ResultOffloader sessionId & render_canvas ordinal persistence", () => {
  test("AgentEngine passes sessionId into ResultOffloader.maybeOffload and isolates Session B from Session A output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-offload-sess-"));
    try {
      const offloader = new ResultOffloader({
        offloadDir: dir,
        maxInlineBytes: 64,
        previewBytes: 24,
      });
      const seenCalls: Array<{ toolCallId: string; sessionId?: string }> = [];
      const wrappedOffloader = {
        maybeOffload: async (
          toolCallId: string,
          output: unknown,
          sessionId?: string,
        ) => {
          seenCalls.push({ toolCallId, sessionId });
          return await offloader.maybeOffload(toolCallId, output, sessionId);
        },
      };

      const registry = new ToolRegistry();
      registry.register(
        defineTool({
          name: "dump_big",
          description: "Returns large payload",
          inputSchema: z.object({}),
          permission: "allow",
          isReadOnly: true,
          isConcurrencySafe: true,
          execute: async () => ({ text: "A".repeat(256) }),
        }),
      );

      let step = 0;
      const model = new MockLanguageModelV3({
        modelId: "test/offload-sess",
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              stream: makeStream([
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: "tc-offload-1",
                  toolName: "dump_big",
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
            stream: makeStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "done" },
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
        resultOffloader: wrappedOffloader,
      });
      await engine.runTurn("sess-A", "Run big tool", { permissionCeiling: "allow" });

      expect(seenCalls).toEqual([
        { toolCallId: "tc-offload-1", sessionId: "sess-A" },
      ]);
      const okSlice = await offloader.readSlice({
        toolCallId: "tc-offload-1",
        sessionId: "sess-A",
      });
      expect(okSlice.content).toContain("AAAA");
      await expect(
        offloader.readSlice({ toolCallId: "tc-offload-1", sessionId: "sess-B" }),
      ).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("render_canvas inside AgentEngine receives allocOrdinal / stepIndex and persists CanvasTurnItem via onToolEmittedItem", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-canvas-ord-"));
    try {
      const store = new SqliteStore(join(dir, "state.sqlite"));
      const tree = new JsonlTree(join(dir, "canvas.jsonl"));
      const bus = new EventBus();
      const canvasCompleted: Array<{
        kind: string;
        ordinal: number;
        stepIndex: number;
        canvasId?: string;
      }> = [];
      bus.subscribe("item.completed", (evt) => {
        if (evt.item.kind === "canvas") {
          canvasCompleted.push({
            kind: evt.item.kind,
            ordinal: evt.item.ordinal,
            stepIndex: evt.item.stepIndex,
            canvasId: evt.item.canvasId,
          });
        }
      });

      const registry = new ToolRegistry();
      registry.register(createRenderCanvasTool());

      let step = 0;
      const model = new MockLanguageModelV3({
        modelId: "test/canvas-ordinal",
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              stream: makeStream([
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: "tc-canvas-1",
                  toolName: "render_canvas",
                  input: JSON.stringify({
                    canvasId: "c-ord-1",
                    title: "Metrics",
                    html: "<div>chart</div>",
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
            stream: makeStream([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "Rendered" },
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
        eventBus: bus,
        store,
        tree,
      });
      await engine.runTurn("sess-canvas-ord", "Render chart", {
        permissionCeiling: "allow",
      });

      expect(canvasCompleted).toHaveLength(1);
      expect(canvasCompleted[0]!.ordinal).toBeGreaterThanOrEqual(2);
      expect(canvasCompleted[0]!.stepIndex).toBe(0);
      expect(canvasCompleted[0]!.canvasId).toBe("c-ord-1");

      const entries = await tree.listEntries();
      const persistedCanvas = entries.find(
        (e) =>
          (e.data as { type?: string; item?: { kind?: string } }).type ===
            "turn_item" &&
          (e.data as { item?: { kind?: string } }).item?.kind === "canvas",
      );
      expect(persistedCanvas).toBeDefined();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

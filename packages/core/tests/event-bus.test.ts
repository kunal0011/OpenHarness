import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventBus,
  NotificationQueue,
  discoverHealthyDaemon,
  readDaemonDiscovery,
  writeDaemonDiscovery,
  type ApprovalMode,
  type EffortLevel,
  type HarnessEvent,
  type RewindScope,
  type SessionId,
  type ToolContext,
} from "../src/index";

describe("EventBus", () => {
  it("delivers typed events to matching subscribers", () => {
    const bus = new EventBus();
    const sessionId: SessionId = "session-1";
    const deltas: string[] = [];

    bus.subscribe({ type: "text.delta" }, (event) => {
      // Narrowed to text.delta event
      deltas.push(event.delta);
    });

    const deltaEvent: HarnessEvent = {
      type: "text.delta",
      sessionId,
      turnId: "turn-1",
      delta: "hello ",
      timestamp: Date.now(),
    };
    const startedEvent: HarnessEvent = {
      type: "turn.started",
      sessionId,
      turnId: "turn-1",
      channel: "cli",
      timestamp: Date.now(),
    };

    bus.emit(startedEvent);
    bus.emit(deltaEvent);
    bus.emit({
      type: "text.delta",
      sessionId,
      turnId: "turn-1",
      delta: "world",
      timestamp: Date.now(),
    });

    expect(deltas).toEqual(["hello ", "world"]);
  });

  it("supports wildcard subscriptions across all event types and sessions", () => {
    const bus = new EventBus();
    const received: HarnessEvent[] = [];

    bus.subscribe("*", (event) => {
      received.push(event);
    });

    const e1: HarnessEvent = {
      type: "turn.started",
      sessionId: "s-1",
      turnId: "t-1",
      channel: "cli",
      timestamp: 100,
    };
    const e2: HarnessEvent = {
      type: "tool.call_started",
      sessionId: "s-2",
      turnId: "t-2",
      toolCallId: "tc-1",
      toolName: "read",
      args: { path: "README.md" },
      timestamp: 200,
    };

    bus.emit(e1);
    bus.emit(e2);

    expect(received).toEqual([e1, e2]);
  });

  it("filters events by sessionId and combined type + sessionId", () => {
    const bus = new EventBus();
    const sessionAEvents: HarnessEvent[] = [];
    const sessionAToolResults: HarnessEvent[] = [];

    bus.subscribe({ sessionId: "session-a" }, (event) => {
      sessionAEvents.push(event);
    });

    bus.subscribe(
      { sessionId: "session-a", type: "tool.call_completed" },
      (event) => {
        sessionAToolResults.push(event);
      },
    );

    bus.emit({
      type: "turn.started",
      sessionId: "session-a",
      turnId: "t-1",
      channel: "cli",
      timestamp: 1,
    });
    bus.emit({
      type: "tool.call_completed",
      sessionId: "session-b",
      turnId: "t-2",
      toolCallId: "tc-b",
      toolName: "read",
      ok: true,
      durationMs: 5,
      timestamp: 2,
    });
    bus.emit({
      type: "tool.call_completed",
      sessionId: "session-a",
      turnId: "t-1",
      toolCallId: "tc-a",
      toolName: "bash",
      ok: true,
      durationMs: 12,
      timestamp: 3,
    });

    expect(sessionAEvents).toHaveLength(2);
    expect(sessionAEvents.map((e) => e.sessionId)).toEqual([
      "session-a",
      "session-a",
    ]);
    expect(sessionAToolResults).toHaveLength(1);
    expect(sessionAToolResults[0]?.type).toBe("tool.call_completed");
  });

  it("supports array type filters", () => {
    const bus = new EventBus();
    const lifecycle: string[] = [];

    bus.subscribe(
      { type: ["turn.started", "turn.completed"] },
      (event) => {
        lifecycle.push(event.type);
      },
    );

    bus.emit({
      type: "turn.started",
      sessionId: "s-1",
      turnId: "t-1",
      channel: "cli",
      timestamp: 1,
    });
    bus.emit({
      type: "text.delta",
      sessionId: "s-1",
      turnId: "t-1",
      delta: "ignored",
      timestamp: 2,
    });
    bus.emit({
      type: "turn.completed",
      sessionId: "s-1",
      turnId: "t-1",
      usage: { inputTokens: 10, outputTokens: 20 },
      timestamp: 3,
    });

    expect(lifecycle).toEqual(["turn.started", "turn.completed"]);
  });

  it("stops delivery after unsubscribe and cleans up safely", () => {
    const bus = new EventBus();
    const callsA: string[] = [];
    const callsB: string[] = [];

    let unsubA: () => void = () => {};
    unsubA = bus.subscribe({ type: "text.delta" }, (event) => {
      callsA.push(event.delta);
      unsubA();
    });

    const unsubB = bus.subscribe({ type: "text.delta" }, (event) => {
      callsB.push(event.delta);
    });

    expect(bus.listenerCount()).toBe(2);

    bus.emit({
      type: "text.delta",
      sessionId: "s-1",
      turnId: "t-1",
      delta: "first",
      timestamp: 1,
    });

    expect(bus.listenerCount()).toBe(1);

    bus.emit({
      type: "text.delta",
      sessionId: "s-1",
      turnId: "t-1",
      delta: "second",
      timestamp: 2,
    });

    // Idempotent unsubscribe
    unsubA();
    unsubB();
    unsubB();

    expect(bus.listenerCount()).toBe(0);

    bus.emit({
      type: "text.delta",
      sessionId: "s-1",
      turnId: "t-1",
      delta: "third",
      timestamp: 3,
    });

    expect(callsA).toEqual(["first"]);
    expect(callsB).toEqual(["first", "second"]);
  });

  it("supports predicate filters and clear()", () => {
    const bus = new EventBus();
    const errors: string[] = [];

    bus.subscribe(
      (event) => event.type === "error" && event.recoverable === false,
      (event) => {
        if (event.type === "error") {
          errors.push(event.message);
        }
      },
    );

    bus.emit({
      type: "error",
      sessionId: "s-1",
      message: "transient",
      recoverable: true,
      timestamp: 1,
    });
    bus.emit({
      type: "error",
      sessionId: "s-1",
      message: "fatal",
      recoverable: false,
      timestamp: 2,
    });

    expect(errors).toEqual(["fatal"]);
    expect(bus.listenerCount()).toBe(1);

    bus.clear();
    expect(bus.listenerCount()).toBe(0);

    bus.emit({
      type: "error",
      sessionId: "s-1",
      message: "after clear",
      recoverable: false,
      timestamp: 3,
    });
    expect(errors).toEqual(["fatal"]);
  });

  it("exports ToolContext type compatible with session execution", () => {
    const controller = new AbortController();
    const ctx: ToolContext = {
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "tc-1",
      workspaceDir: "/tmp/workspace",
      abortSignal: controller.signal,
      permissionCeiling: "ask",
    };

    expect(ctx.sessionId).toBe("session-1");
    expect(ctx.permissionCeiling).toBe("ask");
  });

  it("supports mode.changed, model.changed, checkpoint.created, and session.rewound events", () => {
    const bus = new EventBus();
    const captured: HarnessEvent[] = [];
    bus.subscribe("*", (e) => {
      captured.push(e);
    });

    const mode: ApprovalMode = "classifier_auto";
    const effort: EffortLevel = "high";
    const scope: RewindScope = "both";

    bus.emit({
      type: "mode.changed",
      sessionId: "s-1",
      mode,
      previousMode: "manual",
      reason: "user switch",
      timestamp: 1,
    });
    bus.emit({
      type: "model.changed",
      sessionId: "s-1",
      modelId: "claude-sonnet-4-6",
      previousModelId: "claude-haiku-4-5",
      effort,
      timestamp: 2,
    });
    bus.emit({
      type: "checkpoint.created",
      sessionId: "s-1",
      checkpointId: "cp-1",
      entryId: "e-1",
      postTurnCommitHash: "abc123",
      timestamp: 3,
    });
    bus.emit({
      type: "session.rewound",
      sessionId: "s-1",
      targetCheckpointId: "cp-1",
      scope,
      newHeadEntryId: "e-1",
      timestamp: 4,
    });

    expect(captured.map((e) => e.type)).toEqual([
      "mode.changed",
      "model.changed",
      "checkpoint.created",
      "session.rewound",
    ]);
  });

  it("isolates failing sync/async subscribers and evicts inactive seqBySession via LRU", async () => {
    const errors: unknown[] = [];
    const bus = new EventBus({
      maxSessionSeqEntries: 3,
      onHandlerError: (err) => errors.push(err),
    });

    const delivered: string[] = [];
    bus.subscribe("text.delta", () => {
      throw new Error("sync subscriber boom");
    });
    bus.subscribe("text.delta", async () => {
      throw new Error("async subscriber boom");
    });
    bus.subscribe("text.delta", (ev) => {
      delivered.push(ev.delta);
    });

    bus.emit({
      type: "text.delta",
      sessionId: "s-1",
      turnId: "t-1",
      delta: "still-delivered",
      timestamp: 1,
    });
    await new Promise((r) => setTimeout(r, 5));

    expect(delivered).toEqual(["still-delivered"]);
    expect(errors).toHaveLength(2);

    // LRU cap: s-1, s-2, s-3, touch s-1, then s-4 -> s-2 is evicted
    bus.nextSeq("s-2");
    bus.nextSeq("s-3");
    bus.nextSeq("s-1"); // refresh s-1
    bus.nextSeq("s-4"); // evicts s-2

    expect(bus.getSeq("s-2")).toBe(0);
    expect(bus.getSeq("s-1")).toBe(2);
    expect(bus.getSeq("s-3")).toBe(1);
    expect(bus.getSeq("s-4")).toBe(1);
  });
});

describe("V4 M7: NotificationQueue & Shared Daemon Discovery", () => {
  it("restores drained notifications when onIdleWake rejects and bounds seenKeys", async () => {
    const queue = new NotificationQueue({
      wakeOnTaskComplete: true,
      maxTrackedSessions: 2,
      maxSeenKeysPerSession: 2,
      onIdleWake: async () => {
        throw new Error("lane busy");
      },
    });

    const enqueued = queue.enqueue({
      sessionId: "s-wake",
      taskId: "task-1",
      kind: "bash",
      status: "completed",
      title: "Build",
      outputPath: "/tmp/out.log",
    });
    expect(enqueued).toBe(true);

    await new Promise((r) => setTimeout(r, 10));
    expect(queue.pendingCount("s-wake")).toBe(1);
    const block = queue.drainFormattedBlock("s-wake");
    expect(block).toContain("task-1");

    // Per-session seenKeys cap evicts oldest dedup key cleanly
    const q2 = new NotificationQueue({ maxSeenKeysPerSession: 2 });
    expect(
      q2.enqueue({
        sessionId: "s-bound",
        taskId: "t1",
        kind: "bash",
        status: "completed",
        title: "t1",
        outputPath: "/tmp/1",
      }),
    ).toBe(true);
    expect(
      q2.enqueue({
        sessionId: "s-bound",
        taskId: "t2",
        kind: "bash",
        status: "completed",
        title: "t2",
        outputPath: "/tmp/2",
      }),
    ).toBe(true);
    expect(
      q2.enqueue({
        sessionId: "s-bound",
        taskId: "t3",
        kind: "bash",
        status: "completed",
        title: "t3",
        outputPath: "/tmp/3",
      }),
    ).toBe(true);
    // t1 was evicted from the 2-key bound, while t3 is still deduplicated
    expect(
      q2.enqueue({
        sessionId: "s-bound",
        taskId: "t3",
        kind: "bash",
        status: "completed",
        title: "t3",
        outputPath: "/tmp/3",
      }),
    ).toBe(false);
    expect(
      q2.enqueue({
        sessionId: "s-bound",
        taskId: "t1",
        kind: "bash",
        status: "completed",
        title: "t1",
        outputPath: "/tmp/1",
      }),
    ).toBe(true);
  });

  it("writes/reads 0600 daemon.json with uiCapToken and cleans up stale records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-discovery-core-"));
    try {
      const filePath = writeDaemonDiscovery(
        {
          pid: process.pid,
          host: "127.0.0.1",
          port: 18789,
          url: "http://127.0.0.1:18789",
          wsUrl: "ws://127.0.0.1:18789/ws",
          token: "bearer-secret",
          uiCapToken: "ui-cap-secret",
          startedAt: Date.now(),
        },
        { stateDir: dir },
      );

      const mode = statSync(filePath).mode & 0o777;
      expect(mode).toBe(0o600);

      const readBack = readDaemonDiscovery({ stateDir: dir });
      expect(readBack?.token).toBe("bearer-secret");
      expect(readBack?.uiCapToken).toBe("ui-cap-secret");

      const healthy = await discoverHealthyDaemon({
        stateDir: dir,
        isAliveFn: () => true,
        fetchFn: (async () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
          })) as unknown as typeof fetch,
      });
      expect(healthy?.record.uiCapToken).toBe("ui-cap-secret");

      // Dead PID cleans up stale daemon.json
      const dead = await discoverHealthyDaemon({
        stateDir: dir,
        isAliveFn: () => false,
      });
      expect(dead).toBeNull();
      expect(readDaemonDiscovery({ stateDir: dir })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

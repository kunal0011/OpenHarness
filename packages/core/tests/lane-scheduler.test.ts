import { describe, expect, it } from "bun:test";
import {
  EventBus,
  LaneDisposedError,
  LaneScheduler,
  QueueOverflowError,
  type HarnessEvent,
} from "../src/index";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("LaneScheduler", () => {
  it("executes concurrent tasks on the same session strictly FIFO with concurrency cap 1", async () => {
    const scheduler = new LaneScheduler({ maxGlobalConcurrent: 4 });
    const timeline: string[] = [];
    let activeOnSession = 0;
    let maxConcurrentOnSession = 0;

    const firstGate = createDeferred<void>();

    const p1 = scheduler.enqueue(
      "session:abc",
      async () => {
        activeOnSession++;
        maxConcurrentOnSession = Math.max(maxConcurrentOnSession, activeOnSession);
        timeline.push("task1:start");
        await firstGate.promise;
        timeline.push("task1:end");
        activeOnSession--;
        return "first";
      },
      "followUp",
    );

    const p2 = scheduler.enqueue(
      "session:abc",
      async () => {
        activeOnSession++;
        maxConcurrentOnSession = Math.max(maxConcurrentOnSession, activeOnSession);
        timeline.push("task2:start");
        await sleep(10);
        timeline.push("task2:end");
        activeOnSession--;
        return "second";
      },
      "followUp",
    );

    const p3 = scheduler.enqueue(
      "session:abc",
      async () => {
        activeOnSession++;
        maxConcurrentOnSession = Math.max(maxConcurrentOnSession, activeOnSession);
        timeline.push("task3:start");
        timeline.push("task3:end");
        activeOnSession--;
        return "third";
      },
      "followUp",
    );

    // Wait a tick to ensure task2 and task3 had every chance to start if buggy
    await sleep(15);
    expect(timeline).toEqual(["task1:start"]);
    expect(maxConcurrentOnSession).toBe(1);

    firstGate.resolve();

    const results = await Promise.all([p1, p2, p3]);
    expect(results).toEqual(["first", "second", "third"]);
    expect(maxConcurrentOnSession).toBe(1);
    expect(timeline).toEqual([
      "task1:start",
      "task1:end",
      "task2:start",
      "task2:end",
      "task3:start",
      "task3:end",
    ]);
  });

  it("continues processing FIFO queue if an earlier task on the session rejects", async () => {
    const scheduler = new LaneScheduler();

    const p1 = scheduler.enqueue("session:err", async () => {
      throw new Error("boom");
    });
    const p2 = scheduler.enqueue("session:err", async () => "recovered");

    await expect(p1).rejects.toThrow("boom");
    await expect(p2).resolves.toBe("recovered");
    expect(scheduler.isActive("session:err")).toBe(false);
  });

  it("runs distinct sessions concurrently up to maxGlobalConcurrent", async () => {
    const scheduler = new LaneScheduler({ maxGlobalConcurrent: 2 });
    let activeGlobal = 0;
    let peakGlobal = 0;
    const started: string[] = [];

    const gates = [
      createDeferred<void>(),
      createDeferred<void>(),
      createDeferred<void>(),
      createDeferred<void>(),
    ];

    const tasks = ["session:1", "session:2", "session:3", "session:4"].map(
      (sessionKey, idx) =>
        scheduler.enqueue(sessionKey, async () => {
          activeGlobal++;
          peakGlobal = Math.max(peakGlobal, activeGlobal);
          started.push(sessionKey);
          await gates[idx]!.promise;
          activeGlobal--;
          return sessionKey;
        }),
    );

    await sleep(15);
    expect(started).toEqual(["session:1", "session:2"]);
    expect(peakGlobal).toBe(2);
    expect(scheduler.getActiveGlobalCount()).toBe(2);

    // Complete session:1 -> session:3 should start while session:2 is still running
    gates[0]!.resolve();
    await sleep(15);
    expect(started).toEqual(["session:1", "session:2", "session:3"]);
    expect(peakGlobal).toBe(2);

    // Complete remaining gates
    gates[1]!.resolve();
    gates[2]!.resolve();
    gates[3]!.resolve();

    const results = await Promise.all(tasks);
    expect(results).toEqual(["session:1", "session:2", "session:3", "session:4"]);
    expect(scheduler.getActiveGlobalCount()).toBe(0);
  });

  it("returns mid-turn steer messages via drainSteer() while followUp waits until turn end", async () => {
    const scheduler = new LaneScheduler();
    const turnGate = createDeferred<void>();
    const timeline: string[] = [];
    const drainedMidTurn: string[] = [];

    const turnPromise = scheduler.enqueue("session:abc", async () => {
      timeline.push("turn1:start");
      await turnGate.promise;
      const steers = scheduler.drainSteer("session:abc");
      for (const steer of steers) {
        const value = await steer.run();
        drainedMidTurn.push(String(value));
      }
      timeline.push("turn1:end");
      return "turn1-ok";
    });

    // Wait until turn1 is actively executing
    await sleep(10);
    expect(scheduler.isActive("session:abc")).toBe(true);

    const steerPromise = scheduler.enqueue(
      "session:abc",
      async () => {
        timeline.push("steer:executed");
        return "redirect-to-tests";
      },
      "steer",
    );

    const followUpPromise = scheduler.enqueue(
      "session:abc",
      async () => {
        timeline.push("followUp:executed");
        return "followUp-ok";
      },
      "followUp",
    );

    // While turn 1 is still blocked on turnGate, followUp must not have executed
    await sleep(10);
    expect(timeline).toEqual(["turn1:start"]);
    expect(scheduler.getQueueDepth("session:abc")).toEqual({
      steer: 1,
      followUp: 1,
      collect: 0,
    });

    // Release turn 1 -> turn 1 drains steer mid-turn, then finishes, then followUp runs
    turnGate.resolve();

    const [turnRes, steerRes, followRes] = await Promise.all([
      turnPromise,
      steerPromise,
      followUpPromise,
    ]);

    expect(turnRes).toBe("turn1-ok");
    expect(steerRes).toBe("redirect-to-tests");
    expect(followRes).toBe("followUp-ok");
    expect(drainedMidTurn).toEqual(["redirect-to-tests"]);
    expect(timeline).toEqual([
      "turn1:start",
      "steer:executed",
      "turn1:end",
      "followUp:executed",
    ]);
    expect(scheduler.drainSteer("session:abc")).toEqual([]);
  });

  it("schedules steer immediately when session is idle and drains unconsumed steer before followUp", async () => {
    const scheduler = new LaneScheduler();

    // Idle session: steer runs immediately
    const idleResult = await scheduler.enqueue(
      "session:idle",
      async () => "ran-immediately",
      "steer",
    );
    expect(idleResult).toBe("ran-immediately");
    expect(scheduler.drainSteer("session:idle")).toEqual([]);

    // Active turn that finishes WITHOUT calling drainSteer -> unconsumed steer runs before followUp
    const gate = createDeferred<void>();
    const order: string[] = [];

    const pTurn = scheduler.enqueue("session:race", async () => {
      await gate.promise;
      order.push("turn");
    });

    await sleep(10);
    const pFollow = scheduler.enqueue(
      "session:race",
      async () => {
        order.push("followUp");
      },
      "followUp",
    );
    const pSteer = scheduler.enqueue(
      "session:race",
      async () => {
        order.push("undrained-steer");
      },
      "steer",
    );

    gate.resolve();
    await Promise.all([pTurn, pFollow, pSteer]);
    expect(order).toEqual(["turn", "undrained-steer", "followUp"]);
  });

  it("supports explicit drainFollowUp() at turn end without double-executing", async () => {
    const scheduler = new LaneScheduler();
    const gate = createDeferred<void>();
    let followCount = 0;

    const pTurn = scheduler.enqueue("session:drain-fu", async () => {
      await gate.promise;
      const followUps = scheduler.drainFollowUp("session:drain-fu");
      expect(followUps).toHaveLength(1);
      return await followUps[0]!();
    });

    await sleep(10);
    const pFollow = scheduler.enqueue(
      "session:drain-fu",
      async () => {
        followCount++;
        return "handled-at-turn-end";
      },
      "followUp",
    );

    gate.resolve();
    const [turnResult, followResult] = await Promise.all([pTurn, pFollow]);
    expect(turnResult).toBe("handled-at-turn-end");
    expect(followResult).toBe("handled-at-turn-end");
    expect(followCount).toBe(1);
    expect(scheduler.drainFollowUp("session:drain-fu")).toEqual([]);
  });

  it("coalesces rapid collect bursts within debounceMs into a single execution", async () => {
    const scheduler = new LaneScheduler({ debounceMs: 40 });
    let executionCount = 0;
    let observedCount = 0;
    let observedPayloads: unknown[] = [];

    const p1 = scheduler.enqueue(
      "session:burst",
      async (ctx) => {
        executionCount++;
        observedCount = ctx.coalescedCount;
        observedPayloads = ctx.payloads;
        return "first";
      },
      "collect",
      { payload: "msg-1" },
    );

    await sleep(10);
    const p2 = scheduler.enqueue(
      "session:burst",
      async (ctx) => {
        executionCount++;
        observedCount = ctx.coalescedCount;
        observedPayloads = ctx.payloads;
        return "second";
      },
      "collect",
      { payload: "msg-2" },
    );

    await sleep(10);
    const p3 = scheduler.enqueue(
      "session:burst",
      async (ctx) => {
        executionCount++;
        observedCount = ctx.coalescedCount;
        observedPayloads = ctx.payloads;
        return `coalesced:${ctx.payloads.join("+")}`;
      },
      "collect",
      { payload: "msg-3" },
    );

    // Still within debounceMs after p3
    await sleep(15);
    expect(executionCount).toBe(0);

    const results = await Promise.all([p1, p2, p3]);
    expect(executionCount).toBe(1);
    expect(observedCount).toBe(3);
    expect(observedPayloads).toEqual(["msg-1", "msg-2", "msg-3"]);
    expect(results).toEqual([
      "coalesced:msg-1+msg-2+msg-3",
      "coalesced:msg-1+msg-2+msg-3",
      "coalesced:msg-1+msg-2+msg-3",
    ]);

    // A subsequent collect outside the debounce window triggers a new execution
    const p4 = await scheduler.enqueue(
      "session:burst",
      async (ctx) => {
        executionCount++;
        return `next:${ctx.coalescedCount}`;
      },
      "collect",
    );
    expect(executionCount).toBe(2);
    expect(p4).toBe("next:1");
  });

  it("emits session.queued events and enforces maxQueueDepth", async () => {
    const bus = new EventBus();
    const queuedEvents: HarnessEvent[] = [];
    bus.subscribe({ type: "session.queued" }, (e) => {
      queuedEvents.push(e);
    });

    const scheduler = new LaneScheduler({
      eventBus: bus,
      maxQueueDepth: 2,
    });
    const gate = createDeferred<void>();

    const p1 = scheduler.enqueue("session:cap", async () => {
      await gate.promise;
      return "done";
    });

    await sleep(10);
    const p2 = scheduler.enqueue("session:cap", async () => "q1", "followUp");
    const p3 = scheduler.enqueue("session:cap", async () => "q2", "steer");

    await expect(
      scheduler.enqueue("session:cap", async () => "overflow", "followUp"),
    ).rejects.toThrow(QueueOverflowError);

    expect(queuedEvents).toHaveLength(2);
    expect(queuedEvents[0]).toMatchObject({
      type: "session.queued",
      sessionId: "session:cap",
      mode: "followUp",
      queueDepth: 1,
    });
    expect(queuedEvents[1]).toMatchObject({
      type: "session.queued",
      sessionId: "session:cap",
      mode: "steer",
      queueDepth: 1,
    });

    gate.resolve();
    await Promise.all([p1, p2, p3]);
  });

  it("queues coalesced collect bursts behind an active turn and rejects pending tasks on dispose()", async () => {
    const scheduler = new LaneScheduler({
      maxGlobalConcurrent: 1,
      debounceMs: 25,
    });
    const gate = createDeferred<void>();
    const order: string[] = [];

    const p1 = scheduler.enqueue("session:active", async () => {
      order.push("turn1:start");
      await gate.promise;
      order.push("turn1:end");
      return "t1";
    });

    await sleep(10);
    const c1 = scheduler.enqueue(
      "session:active",
      async (ctx) => {
        order.push(`collect:${ctx.coalescedCount}`);
        return "c";
      },
      "collect",
    );
    const c2 = scheduler.enqueue(
      "session:active",
      async (ctx) => {
        order.push(`collect:${ctx.coalescedCount}`);
        return "c";
      },
      "collect",
    );

    // Debounce fires while turn1 is still active -> queued behind turn1
    await sleep(40);
    expect(order).toEqual(["turn1:start"]);

    gate.resolve();
    expect(await Promise.all([p1, c1, c2])).toEqual(["t1", "c", "c"]);
    expect(order).toEqual(["turn1:start", "turn1:end", "collect:2"]);

    // Verify dispose rejects queued and global-waiting tasks
    const gate2 = createDeferred<void>();
    const running = scheduler.enqueue("session:a", async () => {
      await gate2.promise;
      return "finished";
    });
    await sleep(10);
    const waitingGlobal = scheduler.enqueue("session:b", async () => "never");
    const waitingCollect = scheduler.enqueue("session:c", async () => "never", "collect");

    const wgResult = waitingGlobal.then(
      () => null,
      (err: unknown) => err,
    );
    const wcResult = waitingCollect.then(
      () => null,
      (err: unknown) => err,
    );
    scheduler.dispose();
    const [err1, err2] = await Promise.all([wgResult, wcResult]);
    expect(err1).toBeInstanceOf(LaneDisposedError);
    expect(err2).toBeInstanceOf(LaneDisposedError);

    gate2.resolve();
    await expect(running).resolves.toBe("finished");
  });
});

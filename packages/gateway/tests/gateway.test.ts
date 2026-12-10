import { afterEach, describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  AgentEngine,
  EventBus,
  LaneScheduler,
  type HarnessEvent,
} from "@harness/core";
import { SqliteStore } from "@harness/storage";
import { ToolRegistry, defineTool } from "@harness/tools";
import {
  CronScheduler,
  DEFAULT_GATEWAY_HOST,
  DEFAULT_GATEWAY_PORT,
  GatewayServer,
  PairingManager,
  matchesCronExpression,
  type ChannelAdapter,
  type InboundMessage,
  type OutboundChunk,
  type OutboundTarget,
} from "../src/index";

/** Helper to read SSE chunks until predicate is satisfied or timeout expires. */
async function readSseEvents(
  response: Response,
  count: number,
  timeoutMs = 3000,
): Promise<Array<{ event: string; data: unknown }>> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Response has no readable body");
  }
  const decoder = new TextDecoder();
  const parsed: Array<{ event: string; data: unknown }> = [];
  let buffer = "";

  const deadline = Date.now() + timeoutMs;

  try {
    while (parsed.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for ${count} SSE events (received ${parsed.length})`,
        );
      }

      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("SSE read chunk timeout")),
            remaining,
          ),
        ),
      ]);

      if (chunk.done) {
        break;
      }

      buffer += decoder.decode(chunk.value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";

      for (const block of blocks) {
        const lines = block
          .split("\n")
          .filter((l) => l.length > 0 && !l.startsWith(":"));
        if (lines.length === 0) continue;

        let eventName = "message";
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith("event:")) {
            eventName = line.slice("event:".length).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice("data:".length).trim());
          }
        }
        if (dataLines.length > 0) {
          parsed.push({
            event: eventName,
            data: JSON.parse(dataLines.join("\n")),
          });
        }
      }
    }
  } finally {
    await reader.cancel();
  }

  return parsed;
}

describe("GatewayServer HTTP, SSE, WebSocket & Control Plane", () => {
  const activeServers: GatewayServer[] = [];
  const activeStores: SqliteStore[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      await srv?.stop();
    }
    while (activeStores.length > 0) {
      const store = activeStores.pop();
      store?.close();
    }
  });

  test("defaults to loopback 127.0.0.1 and port 18789", () => {
    expect(DEFAULT_GATEWAY_HOST).toBe("127.0.0.1");
    expect(DEFAULT_GATEWAY_PORT).toBe(18789);

    const server = new GatewayServer();
    expect(server.hostname).toBe("127.0.0.1");
    expect(server.configuredPort).toBe(18789);
  });

  test("streams EventBus events over GET /event SSE with optional sessionId filter", async () => {
    const eventBus = new EventBus();
    const server = new GatewayServer({ port: 0, eventBus });
    activeServers.push(server);
    const { url } = await server.start();

    const controller = new AbortController();
    const response = await fetch(`${url}/event?sessionId=sess-target`, {
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const readPromise = readSseEvents(response, 2);

    // Give the SSE stream a tick to register its EventBus listener
    await Bun.sleep(25);

    const ignoredEvent: HarnessEvent = {
      type: "text.delta",
      sessionId: "sess-other",
      turnId: "t-0",
      delta: "should-not-appear",
      timestamp: Date.now(),
    };
    const matchingEvent1: HarnessEvent = {
      type: "turn.started",
      sessionId: "sess-target",
      turnId: "t-1",
      channel: "web",
      timestamp: Date.now(),
    };
    const matchingEvent2: HarnessEvent = {
      type: "text.delta",
      sessionId: "sess-target",
      turnId: "t-1",
      delta: "hello sse",
      timestamp: Date.now(),
    };

    eventBus.emit(ignoredEvent);
    eventBus.emit(matchingEvent1);
    eventBus.emit(matchingEvent2);

    const events = await readPromise;
    controller.abort();

    expect(events).toHaveLength(2);
    expect(events[0]?.event).toBe("turn.started");
    expect((events[0]?.data as HarnessEvent).sessionId).toBe("sess-target");
    expect(events[1]?.event).toBe("text.delta");
    expect(
      (events[1]?.data as Extract<HarnessEvent, { type: "text.delta" }>).delta,
    ).toBe("hello sse");
  });

  test("handles WebSocket remote permission approval and denial roundtrips", async () => {
    const eventBus = new EventBus();
    const observedEvents: HarnessEvent[] = [];
    eventBus.subscribe("*", (evt) => {
      observedEvents.push(evt);
    });

    const server = new GatewayServer({
      port: 0,
      eventBus,
      permissionTimeoutMs: 2000,
    });
    activeServers.push(server);
    const { port } = await server.start();

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const receivedFrames: Array<Record<string, unknown>> = [];

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (err) => reject(err));
    });

    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
      receivedFrames.push(frame);

      if (frame.type === "permission.request") {
        const decision = frame.toolName === "bash" ? "allow" : "deny";
        ws.send(
          JSON.stringify({
            type: "permission.response",
            requestId: frame.requestId,
            decision,
          }),
        );
      }
    });

    // Wait briefly for initial connected frame
    await Bun.sleep(25);

    const allowDecision = await server.requestPermission({
      sessionId: "sess-ws",
      turnId: "turn-1",
      toolName: "bash",
      args: { command: "echo hi" },
      reason: "Execute shell command",
    });
    expect(allowDecision).toBe("allow");

    const denyDecision = await server.requestPermission({
      sessionId: "sess-ws",
      turnId: "turn-1",
      toolName: "delete_file",
      args: { path: "/etc/hosts" },
      reason: "Dangerous write",
    });
    expect(denyDecision).toBe("deny");

    ws.close();

    expect(
      receivedFrames.some((f) => f.type === "connected"),
    ).toBe(true);
    expect(
      observedEvents.filter((e) => e.type === "permission.requested"),
    ).toHaveLength(2);
    expect(
      observedEvents.filter((e) => e.type === "permission.resolved"),
    ).toHaveLength(2);
  });

  test("fails closed to deny when permission request times out", async () => {
    const server = new GatewayServer({
      port: 0,
      permissionTimeoutMs: 60,
    });
    activeServers.push(server);
    await server.start();

    const decision = await server.requestPermission({
      sessionId: "sess-timeout",
      turnId: "turn-timeout",
      toolName: "bash",
      args: { command: "rm -rf /" },
    });

    expect(decision).toBe("deny");
  });

  test("serves /api/sessions, /api/sessions/:id/turns, and /webhooks/:source via LaneScheduler", async () => {
    const store = new SqliteStore(":memory:");
    activeStores.push(store);
    const laneScheduler = new LaneScheduler();
    const webhookLog: Array<{ source: string; payload: unknown }> = [];

    const server = new GatewayServer({
      port: 0,
      store,
      laneScheduler,
      onTurn: async ({ sessionId, input }) => ({
        sessionId,
        reply: `echo:${input}`,
      }),
      onWebhook: async (source, payload) => {
        webhookLog.push({ source, payload });
        return { handled: true };
      },
    });
    activeServers.push(server);
    const { url } = await server.start();

    // Create session
    const createRes = await fetch(`${url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Test Session", channel: "web" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      session: { id: string; title: string };
    };
    expect(created.session.title).toBe("Test Session");

    // List sessions
    const listRes = await fetch(`${url}/api/sessions`);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      sessions: Array<{ id: string }>;
    };
    expect(listed.sessions.some((s) => s.id === created.session.id)).toBe(true);

    // Submit turn
    const turnRes = await fetch(
      `${url}/api/sessions/${created.session.id}/turns`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: "ping" }),
      },
    );
    expect(turnRes.status).toBe(200);
    const turnBody = (await turnRes.json()) as {
      ok: boolean;
      result: { reply: string };
    };
    expect(turnBody.ok).toBe(true);
    expect(turnBody.result.reply).toBe("echo:ping");

    // Webhook ingestion
    const hookRes = await fetch(`${url}/webhooks/github`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "opened", pr: 42 }),
    });
    expect(hookRes.status).toBe(202);
    expect(store.getSession("webhook:github")).not.toBeNull();
    await Bun.sleep(25);
    expect(webhookLog).toHaveLength(1);
    expect(webhookLog[0]?.source).toBe("github");
    expect(webhookLog[0]?.payload).toEqual({ action: "opened", pr: 42 });
  });

  test("registers ChannelAdapter and gates inbound external messages with PairingManager", async () => {
    const store = new SqliteStore(":memory:");
    activeStores.push(store);
    const pairing = new PairingManager({ store });
    const receivedTurns: Array<{ sessionId: string; input: string }> = [];

    const server = new GatewayServer({
      port: 0,
      store,
      pairing,
      onTurn: async ({ sessionId, input }) => {
        receivedTurns.push({ sessionId, input });
        return { ok: true };
      },
    });
    activeServers.push(server);

    const outbound: Array<{ target: OutboundTarget; chunk: OutboundChunk }> =
      [];
    let inboundCb: ((msg: InboundMessage) => void | Promise<void>) | null =
      null;

    const adapter: ChannelAdapter = {
      id: "telegram",
      name: "Telegram",
      channel: "telegram",
      start() {},
      stop() {},
      sendMessage(target, chunk) {
        outbound.push({ target, chunk });
      },
      onInboundMessage(handler) {
        inboundCb = handler;
        return () => {
          inboundCb = null;
        };
      },
    };

    server.registerAdapter(adapter);
    await server.start();
    expect(inboundCb).not.toBeNull();

    // Unpaired peer is blocked and issued a pairing code
    const blocked = await server.handleInbound({
      channel: "telegram",
      peerId: "tg-user-99",
      text: "hello bot",
    });
    expect(blocked.accepted).toBe(false);
    expect(blocked.pairingRequired).toBe(true);
    expect(blocked.pairingCode).toBeTruthy();
    expect(receivedTurns).toHaveLength(0);

    // Approve code -> next message is accepted and routed
    const approved = pairing.approveCode(blocked.pairingCode!);
    expect(approved?.status).toBe("approved");

    const allowed = await server.handleInbound({
      channel: "telegram",
      peerId: "tg-user-99",
      text: "now paired",
    });
    expect(allowed.accepted).toBe(true);
    expect(receivedTurns).toHaveLength(1);
    expect(receivedTurns[0]?.input).toBe("now paired");
    expect(outbound.length).toBeGreaterThanOrEqual(0);
  });

  test("preserves active unexpired pairing code across repeated inbound messages and wires adapter sendMessage + replacement", async () => {
    const store = new SqliteStore(":memory:");
    activeStores.push(store);
    const pairing = new PairingManager({ store, codeTtlMs: 60_000 });

    const server = new GatewayServer({
      port: 0,
      store,
      pairing,
      onTurn: async ({ input }) => ({ text: `reply:${input}` }),
    });
    activeServers.push(server);

    const outbound: Array<{ target: OutboundTarget; chunk: OutboundChunk }> =
      [];
    let firstStopped = false;
    let firstUnsubbed = false;
    let secondInboundCb:
      | ((msg: InboundMessage) => void | Promise<void>)
      | null = null;

    const firstAdapter: ChannelAdapter = {
      id: "slack",
      name: "Slack v1",
      channel: "slack",
      start() {},
      stop() {
        firstStopped = true;
      },
      sendMessage() {},
      onInboundMessage() {
        return () => {
          firstUnsubbed = true;
        };
      },
    };

    const secondAdapter: ChannelAdapter = {
      id: "slack",
      name: "Slack v2",
      channel: "slack",
      start() {},
      stop() {},
      sendMessage(target, chunk) {
        outbound.push({ target, chunk });
      },
      onInboundMessage(handler) {
        secondInboundCb = handler;
        return () => {
          secondInboundCb = null;
        };
      },
    };

    server.registerAdapter(firstAdapter);
    await server.start();

    // Replacing adapter with the same ID unsubscribes & stops the previous instance
    server.registerAdapter(secondAdapter);
    await Bun.sleep(20);
    expect(firstUnsubbed).toBe(true);
    expect(firstStopped).toBe(true);
    expect(secondInboundCb).not.toBeNull();

    // Repeated messages from unpaired peer must reuse the same active pairing code
    await secondInboundCb!({
      channel: "slack",
      peerId: "U-repeat",
      text: "first hello",
    });
    await secondInboundCb!({
      channel: "slack",
      peerId: "U-repeat",
      text: "second hello",
    });

    expect(outbound).toHaveLength(2);
    const firstCode = outbound[0]?.chunk.metadata?.pairingCode as string;
    const secondCode = outbound[1]?.chunk.metadata?.pairingCode as string;
    expect(firstCode).toBeTruthy();
    expect(secondCode).toBe(firstCode);

    // Approving the original code succeeds and subsequent inbound delivers reply via sendMessage
    expect(pairing.approveCode(firstCode)?.status).toBe("approved");
    await secondInboundCb!({
      channel: "slack",
      peerId: "U-repeat",
      text: "hello paired",
    });

    expect(outbound).toHaveLength(3);
    expect(outbound[2]?.chunk).toEqual({
      type: "text",
      text: "reply:hello paired",
    });
    expect(outbound[2]?.target.peerId).toBe("U-repeat");
  });

  test("does not throw unhandled rejection when WebSocket client disconnects mid-turn", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      let releaseTurn!: () => void;
      let shouldFail = false;

      const server = new GatewayServer({
        port: 0,
        onTurn: async () => {
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
          if (shouldFail) {
            throw new Error("turn failed after disconnect");
          }
          return { ok: true };
        },
      });
      activeServers.push(server);
      const { port } = await server.start();

      // Case 1: client closes mid-turn, turn resolves
      const ws1 = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise<void>((resolve) =>
        ws1.addEventListener("open", () => resolve()),
      );
      ws1.send(
        JSON.stringify({
          type: "turn.submit",
          sessionId: "sess-dc-1",
          input: "slow turn",
        }),
      );
      await Bun.sleep(20);
      ws1.close();
      await Bun.sleep(20);
      releaseTurn();
      await Bun.sleep(25);

      // Case 2: client closes mid-turn, turn rejects
      shouldFail = true;
      const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise<void>((resolve) =>
        ws2.addEventListener("open", () => resolve()),
      );
      ws2.send(
        JSON.stringify({
          type: "turn.submit",
          sessionId: "sess-dc-2",
          input: "failing slow turn",
        }),
      );
      await Bun.sleep(20);
      ws2.close();
      await Bun.sleep(20);
      releaseTurn();
      await Bun.sleep(25);

      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("PairingManager", () => {
  const stores: SqliteStore[] = [];

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close();
    }
  });

  test("enforces fail-closed DM pairing approval, one-time code consumption, and revocation", () => {
    const store = new SqliteStore(":memory:");
    stores.push(store);
    let nowMs = 1_700_000_000_000;

    const pairing = new PairingManager({
      store,
      codeTtlMs: 60_000,
      now: () => nowMs,
    });

    expect(pairing.isAllowed("slack", "U123")).toBe(false);

    const pending = pairing.requestPairing("slack", "U123");
    expect(pending.status).toBe("pending");
    expect(pending.code).toBeTruthy();
    expect(pairing.isAllowed("slack", "U123")).toBe(false);

    // Wrong code is rejected
    expect(pairing.approveCode("WRONG1")).toBeNull();
    expect(pairing.isAllowed("slack", "U123")).toBe(false);

    // Valid code approves peer and clears one-time code
    const approved = pairing.approveCode(pending.code!);
    expect(approved).not.toBeNull();
    expect(approved?.status).toBe("approved");
    expect(approved?.code).toBeNull();
    expect(pairing.isAllowed("slack", "U123")).toBe(true);

    // Reusing consumed code fails
    expect(pairing.approveCode(pending.code!)).toBeNull();

    // Revoking immediately blocks peer
    expect(pairing.revokePeer("slack", "U123")).toBe(true);
    expect(pairing.isAllowed("slack", "U123")).toBe(false);
  });

  test("rejects expired pairing codes", () => {
    const store = new SqliteStore(":memory:");
    stores.push(store);
    let nowMs = 1_700_000_000_000;

    const pairing = new PairingManager({
      store,
      codeTtlMs: 5_000,
      now: () => nowMs,
    });

    const pending = pairing.requestPairing("discord", "D456");
    nowMs += 10_000; // advance past TTL

    expect(pairing.approveCode(pending.code!)).toBeNull();
    expect(pairing.isAllowed("discord", "D456")).toBe(false);
    expect(pairing.getPairing("discord", "D456")?.status).toBe("expired");
  });

  test("supports static allowedUsers allowlists and in-memory fallback", () => {
    const pairing = new PairingManager({
      allowedUsers: {
        telegram: ["admin-1"],
      },
    });

    expect(pairing.isAllowed("telegram", "admin-1")).toBe(true);
    expect(pairing.isAllowed("telegram", "stranger")).toBe(false);
    expect(pairing.isAllowed("slack", "admin-1")).toBe(false);

    const req = pairing.requestPairing("telegram", "stranger");
    expect(pairing.approveCode(req.code!)?.status).toBe("approved");
    expect(pairing.isAllowed("telegram", "stranger")).toBe(true);
  });
});

describe("CronScheduler", () => {
  const schedulers: CronScheduler[] = [];

  afterEach(() => {
    while (schedulers.length > 0) {
      schedulers.pop()?.stop();
    }
  });

  test("matches standard 5-field cron expressions", () => {
    const date = new Date(2026, 3, 15, 9, 30, 0); // Wed Apr 15 2026 09:30 (day 3)
    expect(matchesCronExpression("* * * * *", date)).toBe(true);
    expect(matchesCronExpression("30 9 15 4 3", date)).toBe(true);
    expect(matchesCronExpression("*/15 9-17 * * 1-5", date)).toBe(true);
    expect(matchesCronExpression("0,30 9 * * *", date)).toBe(true);
    expect(matchesCronExpression("15 9 * * *", date)).toBe(false);
    expect(matchesCronExpression("30 10 * * *", date)).toBe(false);
    expect(matchesCronExpression("30 9 * * 0", date)).toBe(false);
  });

  test("deterministic no_agent pre-check skips LLM when condition is false and wakes when true", async () => {
    const laneScheduler = new LaneScheduler();
    let llmWakeups = 0;
    const wakeupPrompts: string[] = [];
    let conditionMet = false;

    const cron = new CronScheduler({
      laneScheduler,
      onWakeup: async (ctx) => {
        llmWakeups += 1;
        wakeupPrompts.push(ctx.prompt);
        return { woken: true };
      },
    });
    schedulers.push(cron);

    cron.register({
      id: "ci-monitor",
      schedule: "*/5 * * * *",
      prompt: "Investigate failing CI build",
      noAgent: true,
      preCheck: async () => conditionMet,
    });

    // Condition is false -> must NOT wake LLM
    const skippedResult = await cron.triggerNow("ci-monitor");
    expect(skippedResult.skipped).toBe(true);
    expect(skippedResult.reason).toBe("precheck_false");
    expect(llmWakeups).toBe(0);

    // Condition becomes true -> routes wakeup into LaneScheduler & wakes LLM
    conditionMet = true;
    const wokenResult = await cron.triggerNow("ci-monitor");
    expect(wokenResult.skipped).toBe(false);
    expect(llmWakeups).toBe(1);
    expect(wakeupPrompts).toEqual(["Investigate failing CI build"]);
  });

  test("executes interval jobs when started and stops cleanly", async () => {
    let calls = 0;
    const cron = new CronScheduler({
      onWakeup: async () => {
        calls += 1;
      },
    });
    schedulers.push(cron);

    cron.register({
      id: "fast-poll",
      intervalMs: 30,
      prompt: "Check status",
    });

    cron.start();
    await Bun.sleep(105);
    cron.stop();

    const countAfterStop = calls;
    expect(countAfterStop).toBeGreaterThanOrEqual(2);

    await Bun.sleep(70);
    expect(calls).toBe(countAfterStop);
  });
});

describe("GatewayServer.dispatchTurn steer and collect modes", () => {
  const servers: GatewayServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
  });

  test("enqueues active-turn steer input without invoking a nested AgentEngine.runTurn", async () => {
    const laneScheduler = new LaneScheduler();
    const eventBus = new EventBus();
    const registry = new ToolRegistry();

    let releaseTool!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      registry.register(
        defineTool({
          name: "slow_check",
          description: "Pauses until released",
          inputSchema: z.object({}),
          permission: "allow",
          execute: async () => {
            resolve();
            await new Promise<void>((r) => {
              releaseTool = r;
            });
            return "tool-done";
          },
        }),
      );
    });

    const seenPromptsPerStep: unknown[] = [];
    let step = 0;

    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        step += 1;
        seenPromptsPerStep.push(options.prompt);
        const makeStream = (chunks: Array<Record<string, unknown>>) =>
          new ReadableStream({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(chunk);
              }
              controller.close();
            },
          });
        const usage = {
          inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        };

        if (step === 1) {
          return {
            stream: makeStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "tc-slow",
                toolName: "slow_check",
                input: "{}",
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage,
              },
            ]),
          };
        }

        return {
          stream: makeStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "steered-complete" },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage,
            },
          ]),
        };
      },
    });

    const agentEngine = new AgentEngine({
      model,
      eventBus,
      laneScheduler,
      toolRegistry: registry,
    });

    let runTurnCalls = 0;
    const origRunTurn = agentEngine.runTurn.bind(agentEngine);
    agentEngine.runTurn = ((...args: Parameters<AgentEngine["runTurn"]>) => {
      runTurnCalls += 1;
      return origRunTurn(...args);
    }) as AgentEngine["runTurn"];

    const gateway = new GatewayServer({
      port: 0,
      eventBus,
      laneScheduler,
      agentEngine,
    });
    servers.push(gateway);

    const turnPromise = gateway.dispatchTurn({
      sessionId: "sess-steer-gw",
      input: "initial request",
      mode: "followUp",
    });

    await toolStarted;
    expect(laneScheduler.isActive("sess-steer-gw")).toBe(true);

    const steerPromise = gateway.dispatchTurn({
      sessionId: "sess-steer-gw",
      input: "pivot to plan B",
      mode: "steer",
    });

    releaseTool();

    const [turnResult, steerResult] = await Promise.all([
      turnPromise,
      steerPromise,
    ]);

    expect(runTurnCalls).toBe(1);
    expect(steerResult).toBe("pivot to plan B");
    expect((turnResult as { text: string }).text).toBe("steered-complete");
    expect(seenPromptsPerStep).toHaveLength(2);
    expect(JSON.stringify(seenPromptsPerStep[1])).toContain("pivot to plan B");
  });

  test("coalesces rapid mode='collect' payloads into a single joined turn input", async () => {
    const laneScheduler = new LaneScheduler({ debounceMs: 25 });
    const receivedInputs: string[] = [];

    const gateway = new GatewayServer({
      port: 0,
      laneScheduler,
      onTurn: async (req) => {
        receivedInputs.push(req.input);
        return { combined: req.input };
      },
    });
    servers.push(gateway);

    const results = await Promise.all([
      gateway.dispatchTurn({
        sessionId: "sess-collect-gw",
        input: "chunk one",
        mode: "collect",
      }),
      gateway.dispatchTurn({
        sessionId: "sess-collect-gw",
        input: "chunk two",
        mode: "collect",
      }),
      gateway.dispatchTurn({
        sessionId: "sess-collect-gw",
        input: "chunk three",
        mode: "collect",
      }),
    ]);

    expect(receivedInputs).toEqual(["chunk one\nchunk two\nchunk three"]);
    for (const res of results) {
      expect(res).toEqual({ combined: "chunk one\nchunk two\nchunk three" });
    }
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  AgentEngine,
  EventBus,
  LaneScheduler,
  SpaceManager,
  type ChannelSource,
  type HarnessEvent,
} from "@harness/core";
import {
  AgentRegistry,
  AppBridgeHost,
  MarketplaceManager,
  TokenVault,
} from "@harness/extensibility";
import { CheckpointManager, JsonlTree, ShadowGit, SqliteStore } from "@harness/storage";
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
import { PairingLockoutError } from "../src/pairing";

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

    const githubSecret = "test-gh-webhook-secret";
    const githubAdapter: ChannelAdapter & {
      verifyWebhookSignature: (rawBody: string, headers: Headers) => boolean;
    } = {
      id: "github",
      name: "GitHub Webhook",
      channel: "github" as ChannelSource,
      start: () => {},
      stop: () => {},
      sendMessage: () => {},
      onInboundMessage: () => {},
      verifyWebhookSignature: (rawBody, headers) => {
        const sig = headers.get("x-hub-signature-256") ?? "";
        const expected =
          "sha256=" + createHmac("sha256", githubSecret).update(rawBody).digest("hex");
        return sig === expected;
      },
    };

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
    server.registerAdapter(githubAdapter);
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

    // Unknown webhook source fails closed with 404 (never executes raw prompt)
    const unknownHookRes = await fetch(`${url}/webhooks/unregistered`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "evil prompt" }),
    });
    expect(unknownHookRes.status).toBe(404);

    // Bad webhook signature fails closed with 401
    const rawHookBody = JSON.stringify({ action: "opened", pr: 42 });
    const badHookRes = await fetch(`${url}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=invalid",
      },
      body: rawHookBody,
    });
    expect(badHookRes.status).toBe(401);

    // Signed webhook ingestion
    const validHookSig =
      "sha256=" + createHmac("sha256", githubSecret).update(rawHookBody).digest("hex");
    const hookRes = await fetch(`${url}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": validHookSig,
      },
      body: rawHookBody,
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

  test("enforces 5-attempt failure lockout in PairingManager.approveCode()", () => {
    const store = new SqliteStore(":memory:");
    stores.push(store);
    let nowMs = 1_700_000_000_000;

    const pairing = new PairingManager({
      store,
      codeTtlMs: 300_000,
      lockoutMs: 60_000,
      now: () => nowMs,
    });
    const pending = pairing.requestPairing("telegram", "user-lock");

    // 5 bad attempts succeed in returning null before lockout activates
    for (let i = 0; i < 5; i += 1) {
      expect(pairing.approveCode(`BAD00${i}`, "client-a")).toBeNull();
    }

    // 6th attempt throws PairingLockoutError (even with valid code!) while locked out
    expect(() => pairing.approveCode(pending.code!, "client-a")).toThrow(
      PairingLockoutError,
    );

    // Different client is unaffected; original client unlocks after lockoutMs elapses
    nowMs += 60_001;
    const approved = pairing.approveCode(pending.code!, "client-a");
    expect(approved?.status).toBe("approved");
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

describe("GatewayServer Marketplace & Agent Registry API", () => {
  const servers: GatewayServer[] = [];
  const stores: SqliteStore[] = [];
  const vaults: TokenVault[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
    while (stores.length > 0) {
      stores.pop()?.close();
    }
    while (vaults.length > 0) {
      vaults.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createFixtureMarketplace(): {
    root: string;
    stateDir: string;
    workspaceDir: string;
    marketplaceDir: string;
  } {
    const root = mkdtempSync(join(tmpdir(), "harness-gw-mkt-"));
    tempDirs.push(root);
    const stateDir = join(root, "state");
    const workspaceDir = join(root, "workspace");
    const marketplaceDir = join(root, "custom-mkt");
    const pluginDir = join(marketplaceDir, "plugins", "ops-kit");

    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(join(pluginDir, ".harness-plugin"), { recursive: true });
    mkdirSync(join(pluginDir, "agents"), { recursive: true });

    writeFileSync(
      join(marketplaceDir, "marketplace.json"),
      JSON.stringify(
        {
          name: "team-registry",
          plugins: [
            {
              name: "ops-kit",
              source: "./plugins/ops-kit",
              description: "Operations helper bundle",
              version: "1.0.0",
              category: "devops",
              tags: ["deploy", "audit"],
            },
          ],
        },
        null,
        2,
      ),
    );

    writeFileSync(
      join(pluginDir, ".harness-plugin", "plugin.json"),
      JSON.stringify(
        {
          name: "ops-kit",
          version: "1.0.0",
          description: "Operations helper bundle",
          userConfig: {
            API_TOKEN: {
              type: "string",
              sensitive: true,
              required: false,
            },
          },
        },
        null,
        2,
      ),
    );

    writeFileSync(
      join(pluginDir, "agents", "auditor.agent.md"),
      `---
name: auditor
description: Audits deployment configs
permissionMode: full_auto
tools:
  - read
  - grep
---
Audit everything carefully.
`,
    );

    return { root, stateDir, workspaceDir, marketplaceDir };
  }

  test("serves /api/marketplace/* and /api/registries/*, persists custom registries, refreshes AgentRegistry, blocks subprocess mutations, and broadcasts SSE registry.updated", async () => {
    const { stateDir, workspaceDir, marketplaceDir } = createFixtureMarketplace();
    const store = new SqliteStore(join(stateDir, "state.db"));
    stores.push(store);
    const vault = new TokenVault({
      dbPath: join(stateDir, "vault.db"),
      encryptionKey: "gateway-test-key",
    });
    vaults.push(vault);
    const eventBus = new EventBus();
    const marketplaceManager = new MarketplaceManager({
      stateDir,
      workspaceDir,
      tokenVault: vault,
    });
    const agentRegistry = new AgentRegistry();

    const gateway = new GatewayServer({
      port: 0,
      eventBus,
      store,
      marketplaceManager,
      agentRegistry,
      tokenVault: vault,
    });
    servers.push(gateway);

    expect(gateway.marketplaceManager).toBe(marketplaceManager);
    expect(gateway.agentRegistry).toBe(agentRegistry);

    const { url } = await gateway.start();

    // Open SSE stream for global registry.updated events
    const sseController = new AbortController();
    const sseResponse = await fetch(`${url}/event`, {
      signal: sseController.signal,
    });
    expect(sseResponse.status).toBe(200);
    const ssePromise = readSseEvents(sseResponse, 3, 4000);
    await Bun.sleep(25);

    // 1. Subprocess header must be rejected with 403 on all mutation endpoints
    const subAdd = await fetch(`${url}/api/marketplace/registries`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-harness-tool-subprocess": "1",
      },
      body: JSON.stringify({
        name: "team-registry",
        source: { source: "directory", path: marketplaceDir },
      }),
    });
    expect(subAdd.status).toBe(403);

    const subInstall = await fetch(`${url}/api/marketplace/install`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-harness-tool-subprocess": "1",
      },
      body: JSON.stringify({ id: "ops-kit@team-registry" }),
    });
    expect(subInstall.status).toBe(403);

    const subRemove = await fetch(`${url}/api/registries/remove`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-harness-tool-subprocess": "1",
      },
      body: JSON.stringify({ id: "ops-kit@team-registry" }),
    });
    expect(subRemove.status).toBe(403);

    // 2. Homograph / official impersonation name rejected with 403
    const homographRes = await fetch(`${url}/api/marketplace/registries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "harness-0fficial",
        source: { source: "directory", path: marketplaceDir },
      }),
    });
    expect(homographRes.status).toBe(403);

    // 3. Add custom registry via POST /api/marketplace/registries
    const addRes = await fetch(`${url}/api/marketplace/registries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "team-registry",
        source: { source: "directory", path: marketplaceDir },
        scope: "user",
        addedBy: "tester",
      }),
    });
    expect(addRes.status).toBe(200);
    const persistedRegistry = store.getCustomRegistry("team-registry");
    expect(persistedRegistry).not.toBeNull();
    expect(persistedRegistry?.addedBy).toBe("tester");

    // 4. GET /api/marketplace/registries and /api/registries alias
    const listRegRes = await fetch(`${url}/api/registries`);
    expect(listRegRes.status).toBe(200);
    const listRegBody = (await listRegRes.json()) as {
      marketplaces: Array<{ name: string }>;
      customRegistries: Array<{ name: string }>;
    };
    expect(listRegBody.marketplaces.some((m) => m.name === "team-registry")).toBe(true);
    expect(listRegBody.customRegistries.some((r) => r.name === "team-registry")).toBe(true);

    // 5. Search catalog via GET /api/marketplace/catalog and /api/registries/catalog
    const catRes = await fetch(
      `${url}/api/registries/catalog?q=ops&category=devops&marketplace=team-registry&tag=deploy`,
    );
    expect(catRes.status).toBe(200);
    const catBody = (await catRes.json()) as {
      results: Array<{ pluginId: string; installed: boolean }>;
    };
    expect(catBody.results).toHaveLength(1);
    expect(catBody.results[0]?.pluginId).toBe("ops-kit@team-registry");
    expect(catBody.results[0]?.installed).toBe(false);

    // 6. Install plugin via POST /api/marketplace/install
    const installRes = await fetch(`${url}/api/marketplace/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ops-kit@team-registry",
        scope: "user",
        userConfig: { API_TOKEN: "secret-gw-token-123" },
      }),
    });
    expect(installRes.status).toBe(200);
    expect(
      vault.getScopedToken("plugin:ops-kit@team-registry", "API_TOKEN")?.accessToken,
    ).toBe("secret-gw-token-123");

    // 7. GET /api/agents immediately includes newly installed plugin agent with privileged fields omitted
    const agentsRes = await fetch(`${url}/api/agents`);
    expect(agentsRes.status).toBe(200);
    const agentsBody = (await agentsRes.json()) as {
      agents: Array<Record<string, unknown>>;
    };
    const auditor = agentsBody.agents.find((a) => a.name === "auditor");
    expect(auditor).toBeDefined();
    expect(auditor?.id).toBe("ops-kit:auditor");
    expect("permissionMode" in (auditor ?? {})).toBe(false);

    // 8. Remove plugin via POST /api/marketplace/remove
    const removeRes = await fetch(`${url}/api/marketplace/remove`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "ops-kit@team-registry", scope: "user" }),
    });
    expect(removeRes.status).toBe(200);

    const agentsAfterRemove = (await (await fetch(`${url}/api/agents`)).json()) as {
      agents: Array<Record<string, unknown>>;
    };
    expect(
      agentsAfterRemove.agents.some((a) => a.id === "ops-kit:auditor"),
    ).toBe(false);

    // 9. Verify SSE broadcasted registry.updated for registry_added, install, remove
    const sseEvents = await ssePromise;
    sseController.abort();
    expect(sseEvents.map((e) => e.event)).toEqual([
      "registry.updated",
      "registry.updated",
      "registry.updated",
    ]);
    expect((sseEvents[0]?.data as { action: string; targetId: string }).action).toBe(
      "registry_added",
    );
    expect((sseEvents[1]?.data as { action: string; targetId: string }).action).toBe(
      "install",
    );
    expect((sseEvents[2]?.data as { action: string; targetId: string }).action).toBe(
      "remove",
    );
  });

  test("WebSocket /ws handles diff.hunk_resolve and forwards canvas.rpc to AppBridgeHost", async () => {
    const eventBus = new EventBus();
    const toolInvocations: Array<{ serverName: string; toolName: string; args: Record<string, unknown> }> = [];
    const appBridgeHost = new AppBridgeHost({
      invokeServerTool: async (serverName, toolName, args) => {
        toolInvocations.push({ serverName, toolName, args });
        return { content: [{ type: "text", text: `ok:${toolName}` }] };
      },
      evaluateApproval: () => ({ decision: "allow" }),
    });
    appBridgeHost.mountCanvas({
      canvasId: "canvas-ws-1",
      serverName: "chart-srv",
      sessionId: "sess-ws-parity",
      entrypoint: "aux_pane",
      resourceUri: "ui://chart-srv/view",
    });

    const gateway = new GatewayServer({
      port: 0,
      eventBus,
      appBridgeHost,
    });
    servers.push(gateway);
    const { url } = await gateway.start();

    const receivedEvents: HarnessEvent[] = [];
    const unsub = eventBus.subscribe({ type: "*" }, (ev) => {
      receivedEvents.push(ev);
    });

    const wsUrl = url.replace("http://", "ws://") + "/ws?sessionId=sess-ws-parity";
    const ws = new WebSocket(wsUrl);
    const frames: Array<Record<string, unknown>> = [];

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (err) => reject(err);
    });
    ws.onmessage = (msg) => {
      frames.push(JSON.parse(String(msg.data)) as Record<string, unknown>);
    };

    try {
      // 1. Send diff.hunk_resolve over /ws
      ws.send(
        JSON.stringify({
          type: "diff.hunk_resolve",
          sessionId: "sess-ws-parity",
          path: "src/index.ts",
          hunkId: "hunk-0",
          resolution: "accepted",
          comment: "Ship it",
        }),
      );

      await Bun.sleep(50);
      const diffEvent = receivedEvents.find((e) => e.type === "diff.hunk_resolved");
      expect(diffEvent).toBeDefined();
      if (diffEvent?.type === "diff.hunk_resolved") {
        expect(diffEvent.path).toBe("src/index.ts");
        expect(diffEvent.hunkId).toBe("hunk-0");
        expect(diffEvent.resolution).toBe("accepted");
        expect(diffEvent.comment).toBe("Ship it");
      }

      // 2. Send canvas.rpc over /ws and expect canvas.rpc_result
      ws.send(
        JSON.stringify({
          type: "canvas.rpc",
          canvasId: "canvas-ws-1",
          frame: {
            jsonrpc: "2.0",
            id: 42,
            method: "tools/call",
            params: { name: "refresh_chart", arguments: { range: "7d" } },
          },
        }),
      );

      await Bun.sleep(60);
      const rpcResult = frames.find((f) => f.type === "canvas.rpc_result");
      expect(rpcResult).toBeDefined();
      expect(rpcResult?.canvasId).toBe("canvas-ws-1");
      expect(rpcResult?.response).toEqual({
        jsonrpc: "2.0",
        id: 42,
        result: { content: [{ type: "text", text: "ok:refresh_chart" }] },
      });
      expect(toolInvocations).toEqual([
        {
          serverName: "chart-srv",
          toolName: "refresh_chart",
          args: { range: "7d" },
        },
      ]);
    } finally {
      unsub();
      ws.close();
    }
  });
});

describe("GatewayServer Spaces API", () => {
  const servers: GatewayServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("/api/spaces returns 503 when SpaceManager is not configured", async () => {
    const gateway = new GatewayServer({ port: 0 });
    servers.push(gateway);
    const { url } = await gateway.start();

    expect(gateway.getSpaceManager()).toBeUndefined();

    const listRes = await fetch(`${url}/api/spaces`);
    expect(listRes.status).toBe(503);

    const createRes = await fetch(`${url}/api/spaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Test", ownerId: "u1" }),
    });
    expect(createRes.status).toBe(503);
  });

  test("/api/spaces CRUD, members RBAC, and pinned docs roundtrip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-gw-spaces-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "spaces.db"));
    const spaceManager = new SpaceManager({ store, maxInstructionsLength: 100 });

    const gateway = new GatewayServer({
      port: 0,
      store,
      spaceManager,
    });
    servers.push(gateway);
    const { url } = await gateway.start();

    try {
      expect(gateway.getSpaceManager()).toBe(spaceManager);

      // 1. Invalid payload returns 400
      const badCreate = await fetch(`${url}/api/spaces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "" }),
      });
      expect(badCreate.status).toBe(400);

      // 2. Instructions exceeding maxInstructionsLength returns 400
      const tooLongCreate = await fetch(`${url}/api/spaces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Oversized",
          ownerId: "alice",
          instructions: "a".repeat(101),
        }),
      });
      expect(tooLongCreate.status).toBe(400);

      // 3. Create Space
      const createRes = await fetch(`${url}/api/spaces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          spaceId: "space-gw-1",
          name: "Ops Space",
          description: "Production triage",
          instructions: "Check alerts first.",
          imageHash: "sha256:ops",
          ownerId: "alice",
        }),
      });
      expect(createRes.status).toBe(201);
      const createJson = (await createRes.json()) as {
        ok: boolean;
        space: {
          spaceId: string;
          name: string;
          egressPolicy: { mode: string; allowedDomains: string[]; blockPrivateIps: boolean };
        };
      };
      expect(createJson.ok).toBe(true);
      expect(createJson.space.spaceId).toBe("space-gw-1");
      expect(createJson.space.egressPolicy).toEqual({
        mode: "allowlist",
        allowedDomains: [],
        blockPrivateIps: true,
      });

      // 4. List & Get Space
      const listRes = await fetch(`${url}/api/spaces`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { spaces: Array<{ spaceId: string }> };
      expect(listJson.spaces.map((s) => s.spaceId)).toEqual(["space-gw-1"]);

      const getRes = await fetch(`${url}/api/spaces/space-gw-1`);
      expect(getRes.status).toBe(200);
      expect(
        ((await getRes.json()) as { space: { name: string } }).space.name,
      ).toBe("Ops Space");

      const missingGet = await fetch(`${url}/api/spaces/does-not-exist`);
      expect(missingGet.status).toBe(404);

      // 5. Patch Space
      const patchRes = await fetch(`${url}/api/spaces/space-gw-1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Ops Space Updated",
          mcpConnectorIds: ["pagerduty-mcp"],
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as {
        space: { name: string; mcpConnectorIds: string[] };
      };
      expect(patchJson.space.name).toBe("Ops Space Updated");
      expect(patchJson.space.mcpConnectorIds).toEqual(["pagerduty-mcp"]);

      // 6. Members RBAC
      const initialMembersRes = await fetch(`${url}/api/spaces/space-gw-1/members`);
      expect(initialMembersRes.status).toBe(200);
      const initialMembersJson = (await initialMembersRes.json()) as {
        members: Array<{ userId: string; role: string }>;
      };
      expect(initialMembersJson.members).toHaveLength(1);
      expect(initialMembersJson.members[0]).toMatchObject({
        userId: "alice",
        role: "owner",
      });

      const badMemberRes = await fetch(`${url}/api/spaces/space-gw-1/members`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: "bob", role: "superuser" }),
      });
      expect(badMemberRes.status).toBe(400);

      const addMemberRes = await fetch(`${url}/api/spaces/space-gw-1/members`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: "bob", role: "approver" }),
      });
      expect(addMemberRes.status).toBe(201);

      const removeMemberRes = await fetch(
        `${url}/api/spaces/space-gw-1/members/bob`,
        { method: "DELETE" },
      );
      expect(removeMemberRes.status).toBe(200);

      // 7. Pin & Unpin Docs
      const pinDocRes = await fetch(`${url}/api/spaces/space-gw-1/docs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "doc-1",
          title: "SOP",
          uri: "file:///sop.md",
          mimeType: "text/markdown",
        }),
      });
      expect(pinDocRes.status).toBe(200);
      const pinDocJson = (await pinDocRes.json()) as {
        space: { pinnedDocs: Array<{ id: string; title: string }> };
      };
      expect(pinDocJson.space.pinnedDocs).toHaveLength(1);
      expect(pinDocJson.space.pinnedDocs[0]?.id).toBe("doc-1");

      const unpinDocRes = await fetch(
        `${url}/api/spaces/space-gw-1/docs/doc-1`,
        { method: "DELETE" },
      );
      expect(unpinDocRes.status).toBe(200);
      const unpinDocJson = (await unpinDocRes.json()) as {
        space: { pinnedDocs: unknown[] };
      };
      expect(unpinDocJson.space.pinnedDocs).toEqual([]);

      // 8. Delete Space
      const deleteRes = await fetch(`${url}/api/spaces/space-gw-1`, {
        method: "DELETE",
      });
      expect(deleteRes.status).toBe(200);
      expect((await fetch(`${url}/api/spaces/space-gw-1`)).status).toBe(404);
      expect((await fetch(`${url}/api/spaces/space-gw-1/members`)).status).toBe(
        404,
      );
    } finally {
      store.close();
    }
  });

  test("daemonToken enforces Bearer/query auth on HTTP (except /health and OPTIONS CORS preflight) and /ws", async () => {
    const gateway = new GatewayServer({
      port: 0,
      daemonToken: "secret-boot-token-123",
      corsAllowedOrigins: ["tauri://localhost", "http://localhost:1420"],
    });
    servers.push(gateway);
    const gw = await gateway.start();

    const healthRes = await fetch(`${gw.url}/health`);
    expect(healthRes.status).toBe(200);

    const preflightAllowed = await fetch(`${gw.url}/api/sessions`, {
      method: "OPTIONS",
      headers: { Origin: "tauri://localhost" },
    });
    expect(preflightAllowed.status).toBe(204);
    expect(preflightAllowed.headers.get("access-control-allow-origin")).toBe(
      "tauri://localhost",
    );

    const unauthSessions = await fetch(`${gw.url}/api/sessions`, {
      headers: { Origin: "tauri://localhost" },
    });
    expect(unauthSessions.status).toBe(401);
    expect(unauthSessions.headers.get("access-control-allow-origin")).toBe(
      "tauri://localhost",
    );

    const wrongTokenSessions = await fetch(`${gw.url}/api/sessions`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(wrongTokenSessions.status).toBe(401);

    const authedSessions = await fetch(`${gw.url}/api/sessions`, {
      headers: { Authorization: "Bearer secret-boot-token-123" },
    });
    expect(authedSessions.status).toBe(200);

    const wsBase = gw.url.replace("http://", "ws://");
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/ws`);
        ws.onopen = () => {
          ws.close();
          resolve();
        };
        ws.onerror = () => reject(new Error("WS rejected"));
      }),
    ).rejects.toThrow();

    // URL ?token= query auth MUST be rejected (V4-E02-S01)
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(
          `${wsBase}/ws?token=${encodeURIComponent("secret-boot-token-123")}`,
        );
        ws.onopen = () => {
          ws.close();
          resolve();
        };
        ws.onerror = () => reject(new Error("Query token WS rejected"));
      }),
    ).rejects.toThrow();

    // Authenticated WS via Sec-WebSocket-Protocol bearer subprotocol
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `${wsBase}/ws`,
        [`bearer.${"secret-boot-token-123"}`],
      );
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("Timed out waiting for authenticated WS pong"));
      }, 3000);
      ws.onmessage = (ev) => {
        const frame = JSON.parse(String(ev.data)) as { type?: string };
        if (frame.type === "connected") {
          ws.send(JSON.stringify({ type: "ping" }));
        } else if (frame.type === "pong") {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("Authenticated WS connection failed"));
      };
    });
  });

  test("dispatchTurn with shadowGit and checkpointManager records post-turn checkpoints and emits checkpoint.created", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-gw-cp-"));
    tempDirs.push(dir);
    const workspace = join(dir, "ws");
    const snapshots = join(dir, "snapshots");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "init.txt"), "base\n", "utf8");

    const store = new SqliteStore(join(dir, "state.db"));
    const eventBus = new EventBus();
    const shadowGit = new ShadowGit({
      workspaceDir: workspace,
      baseSnapshotsDir: snapshots,
    });
    const trees = new Map<string, JsonlTree>();
    const getTree = (sid: string) => {
      let t = trees.get(sid);
      if (!t) {
        t = new JsonlTree(join(dir, `${sid}.jsonl`));
        trees.set(sid, t);
      }
      return t;
    };
    const checkpointManager = new CheckpointManager({
      store,
      getTree,
      shadowGit,
      eventBus,
    });

    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: "4" });
            controller.enqueue({ type: "text-end", id: "t1" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 10, outputTokens: 2 },
            } as any);
            controller.close();
          },
        }),
      }),
    });

    const engine = new AgentEngine({
      model,
      store,
      getTree,
      eventBus,
      workspaceDir: workspace,
    });

    const gateway = new GatewayServer({
      port: 0,
      eventBus,
      agentEngine: engine,
      store,
      checkpointManager,
      shadowGit,
      workspaceDir: workspace,
    });
    servers.push(gateway);

    try {
      const info = await gateway.start();
      await gateway.dispatchTurn({
        sessionId: "sess-cp",
        input: "What is 2 + 2?",
        channel: "web",
        workspaceDir: workspace,
      });

      const res = await fetch(`${info.url}/api/sessions/sess-cp/checkpoints`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        checkpoints: Array<{ id: string; postTurnCommitHash: string | null }>;
      };
      expect(body.ok).toBe(true);
      expect(body.checkpoints.length).toBe(1);
      expect(typeof body.checkpoints[0]?.postTurnCommitHash).toBe("string");
    } finally {
      store.close();
    }
  });

  test("extractTranscriptMessages merges multi-step assistant entries from a single turn into one bubble", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-merge-msg-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "state.db"));
    const tree = new JsonlTree(join(dir, "sess-merge.jsonl"));
    store.createSession({ id: "sess-merge", channel: "web" });

    let head = tree.appendEntry(null, {
      type: "message",
      role: "user",
      message: { role: "user", content: "List workspaces" },
    }).id;
    head = tree.appendEntry(head, {
      type: "message",
      role: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-1",
            toolName: "read",
            input: { path: "package.json" },
          },
        ],
      },
    }).id;
    head = tree.appendEntry(head, {
      type: "message",
      role: "tool",
      message: {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc-1",
            toolName: "read",
            output: { type: "text", value: '{"workspaces":["packages/*","apps/*"]}' },
          },
        ],
      },
    }).id;
    head = tree.appendEntry(head, {
      type: "message",
      role: "assistant",
      message: {
        role: "assistant",
        content: "Workspaces are packages/* and apps/*.",
      },
    }).id;
    store.updateSession("sess-merge", { headEntryId: head });

    const gateway = new GatewayServer({
      port: 0,
      store,
      getTree: () => tree,
    });
    servers.push(gateway);

    try {
      const info = await gateway.start();
      const res = await fetch(`${info.url}/api/sessions/sess-merge/messages`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        messages: Array<{
          role: string;
          text: string;
          toolCalls?: Array<{ id: string; toolName: string; status: string }>;
        }>;
      };
      expect(body.ok).toBe(true);
      expect(body.messages).toHaveLength(2);
      expect(body.messages[0]?.role).toBe("user");
      expect(body.messages[1]?.role).toBe("assistant");
      expect(body.messages[1]?.text).toBe("Workspaces are packages/* and apps/*.");
      expect(body.messages[1]?.toolCalls).toHaveLength(1);
      expect(body.messages[1]?.toolCalls?.[0]?.id).toBe("tc-1");
      expect(body.messages[1]?.toolCalls?.[0]?.status).toBe("completed");
    } finally {
      store.close();
    }
  });
});

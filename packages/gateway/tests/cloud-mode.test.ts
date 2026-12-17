import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, type HarnessEvent } from "@harness/core";
import { LocalSqliteStorageAdapter, SqliteStore } from "@harness/storage";
import { CronScheduler, GatewayServer } from "../src/index";

async function readSseRawEvents(
  response: Response,
  count: number,
  timeoutMs = 3000,
): Promise<Array<{ id?: string; event: string; data: unknown }>> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Response has no readable body");
  }
  const decoder = new TextDecoder();
  const parsed: Array<{ id?: string; event: string; data: unknown }> = [];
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
          setTimeout(() => reject(new Error("SSE read chunk timeout")), remaining),
        ),
      ]);
      if (chunk.done) break;

      buffer += decoder.decode(chunk.value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";

      for (const block of blocks) {
        const lines = block
          .split("\n")
          .filter((l) => l.length > 0 && !l.startsWith(":"));
        if (lines.length === 0) continue;

        let id: string | undefined;
        let eventName = "message";
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith("id:")) {
            id = line.slice("id:".length).trim();
          } else if (line.startsWith("event:")) {
            eventName = line.slice("event:".length).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice("data:".length).trim());
          }
        }
        if (dataLines.length > 0) {
          parsed.push({
            id,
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

describe("GatewayServer Cloud Run Hardening & Event Replay", () => {
  const activeServers: GatewayServer[] = [];
  const activeStores: SqliteStore[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()?.stop();
    }
    while (activeStores.length > 0) {
      activeStores.pop()?.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  test("cloudMode defaults hostname to 0.0.0.0 and port to PORT or 8080", () => {
    const prevPort = process.env.PORT;
    try {
      delete process.env.PORT;
      const defaultCloud = new GatewayServer({ cloudMode: true });
      expect(defaultCloud.hostname).toBe("0.0.0.0");
      expect(defaultCloud.configuredPort).toBe(8080);

      process.env.PORT = "9090";
      const envPortCloud = new GatewayServer({ cloudMode: true });
      expect(envPortCloud.hostname).toBe("0.0.0.0");
      expect(envPortCloud.configuredPort).toBe(9090);

      const localServer = new GatewayServer();
      expect(localServer.hostname).toBe("127.0.0.1");
      expect(localServer.configuredPort).toBe(18789);
    } finally {
      if (prevPort === undefined) {
        delete process.env.PORT;
      } else {
        process.env.PORT = prevPort;
      }
    }
  });

  test("strict corsAllowedOrigins emits Access-Control-Allow-Origin only for listed origins", async () => {
    const server = new GatewayServer({
      port: 0,
      cloudMode: true,
      hostname: "127.0.0.1",
      corsAllowedOrigins: ["https://app.harness.dev"],
    });
    activeServers.push(server);
    const { url } = await server.start();

    // Allowed origin GET
    const allowedGet = await fetch(`${url}/health`, {
      headers: { Origin: "https://app.harness.dev" },
    });
    expect(allowedGet.status).toBe(200);
    expect(allowedGet.headers.get("access-control-allow-origin")).toBe(
      "https://app.harness.dev",
    );
    expect(allowedGet.headers.get("vary")).toContain("Origin");

    // Allowed origin OPTIONS preflight
    const allowedPreflight = await fetch(`${url}/api/sessions`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://app.harness.dev",
        "Access-Control-Request-Method": "POST",
      },
    });
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get("access-control-allow-origin")).toBe(
      "https://app.harness.dev",
    );
    expect(allowedPreflight.headers.get("access-control-allow-methods")).toBeTruthy();
    expect(allowedPreflight.headers.get("access-control-allow-headers")).toBeTruthy();

    // Unlisted origin GET -> omit Access-Control-Allow-Origin
    const evilGet = await fetch(`${url}/api/sessions`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(evilGet.headers.get("access-control-allow-origin")).toBeNull();

    // Unlisted origin OPTIONS preflight -> rejected and header omitted
    const evilPreflight = await fetch(`${url}/api/sessions`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example.com",
        "Access-Control-Request-Method": "POST",
      },
    });
    expect(evilPreflight.status).toBe(403);
    expect(evilPreflight.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("rateLimit enforces 429 Too Many Requests with Retry-After while excluding /health", async () => {
    const server = new GatewayServer({
      port: 0,
      cloudMode: true,
      hostname: "127.0.0.1",
      trustProxy: true,
      rateLimit: { maxRequests: 2, windowMs: 10_000 },
    });
    activeServers.push(server);
    const { url } = await server.start();

    // Client A makes 2 allowed requests
    const r1 = await fetch(`${url}/api/sessions`, {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    const r2 = await fetch(`${url}/api/sessions`, {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    // 3rd request exceeds limit -> 429 + Retry-After
    const r3 = await fetch(`${url}/api/sessions`, {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    expect(r3.status).toBe(429);
    const retryAfter = Number(r3.headers.get("retry-after"));
    expect(Number.isFinite(retryAfter) && retryAfter >= 1).toBe(true);

    // Different client B is unaffected
    const clientB = await fetch(`${url}/api/sessions`, {
      headers: { "x-forwarded-for": "203.0.113.11" },
    });
    expect(clientB.status).toBe(200);

    // /health is excluded from rate limiting even for Client A
    for (let i = 0; i < 5; i++) {
      const health = await fetch(`${url}/health`, {
        headers: { "x-forwarded-for": "203.0.113.10" },
      });
      expect(health.status).toBe(200);
    }
  });

  test("ignores spoofed X-Forwarded-For unless trustProxy is true (V4-E02-S02)", async () => {
    const server = new GatewayServer({
      port: 0,
      cloudMode: true,
      hostname: "127.0.0.1",
      rateLimit: { maxRequests: 2, windowMs: 10_000 },
    });
    activeServers.push(server);
    const { url } = await server.start();

    const r1 = await fetch(`${url}/api/sessions`, {
      headers: { "x-forwarded-for": "198.51.100.1" },
    });
    const r2 = await fetch(`${url}/api/sessions`, {
      headers: { "x-forwarded-for": "198.51.100.2" },
    });
    // Rotating X-Forwarded-For headers must still hit the same socket bucket
    const r3 = await fetch(`${url}/api/sessions`, {
      headers: { "x-forwarded-for": "198.51.100.3" },
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
  });

  test("SSE /event includes monotonic id and replays missed events via Last-Event-ID or lastEventId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-gw-replay-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "replay.db"));
    activeStores.push(store);
    const storageAdapter = new LocalSqliteStorageAdapter(store);

    const eventBus = new EventBus();
    const server = new GatewayServer({
      port: 0,
      hostname: "127.0.0.1",
      eventBus,
      storageAdapter,
      maxReplayEvents: 100,
    });
    activeServers.push(server);
    const { url } = await server.start();

    const evt1: HarnessEvent = {
      type: "turn.started",
      sessionId: "sess-r1",
      turnId: "t1",
      channel: "web",
      timestamp: 1001,
    };
    const evt2: HarnessEvent = {
      type: "text.delta",
      sessionId: "sess-other",
      turnId: "t2",
      delta: "other",
      timestamp: 1002,
    };
    const evt3: HarnessEvent = {
      type: "text.delta",
      sessionId: "sess-r1",
      turnId: "t1",
      delta: "second",
      timestamp: 1003,
    };
    const evt4: HarnessEvent = {
      type: "turn.completed",
      sessionId: "sess-r1",
      turnId: "t1",
      timestamp: 1004,
    };

    eventBus.emit(evt1);
    eventBus.emit(evt2);
    eventBus.emit(evt3);
    eventBus.emit(evt4);

    // Wait a tick for async storageAdapter persistence
    await Bun.sleep(20);
    const persisted = await storageAdapter.listEventsSince("sess-r1", 0);
    // V4-E04-S03: raw text.delta stays in RAM replayBuffer only; durable log stores lifecycle events
    expect(
      persisted.map((e) => (e.event as { type?: string }).type),
    ).toEqual(["turn.started", "turn.completed"]);

    // Replay via Last-Event-ID header for sess-r1 after eventId 1 -> expects ids 3 and 4
    const c1 = new AbortController();
    const resHeader = await fetch(`${url}/event?sessionId=sess-r1`, {
      headers: { "Last-Event-ID": "1" },
      signal: c1.signal,
    });
    expect(resHeader.status).toBe(200);
    const replayedByHeader = await readSseRawEvents(resHeader, 2);
    c1.abort();

    expect(replayedByHeader.map((e) => e.id)).toEqual(["3", "4"]);
    expect(replayedByHeader.map((e) => e.event)).toEqual([
      "text.delta",
      "turn.completed",
    ]);

    // Replay via ?lastEventId=1 query param across all sessions -> expects ids 2, 3, 4
    const c2 = new AbortController();
    const resQuery = await fetch(`${url}/event?lastEventId=1`, {
      signal: c2.signal,
    });
    const replayedByQuery = await readSseRawEvents(resQuery, 3);
    c2.abort();

    expect(replayedByQuery.map((e) => e.id)).toEqual(["2", "3", "4"]);

    // V4-E04-S03 gate: streaming 1,000 deltas generates <= 10 durable writes
    for (let i = 0; i < 1_000; i += 1) {
      eventBus.emit({
        type: "text.delta",
        sessionId: "sess-delta-burst",
        turnId: "t-burst",
        delta: `tok-${i}`,
        timestamp: 2000 + i,
      });
    }
    eventBus.emit({
      type: "turn.completed",
      sessionId: "sess-delta-burst",
      turnId: "t-burst",
      timestamp: 5000,
    });
    await Bun.sleep(20);
    const burstPersisted = await storageAdapter.listEventsSince(
      "sess-delta-burst",
      0,
    );
    expect(burstPersisted.length).toBeLessThanOrEqual(10);
    expect(burstPersisted.length).toBe(1);
  });

  test("WebSocket /ws replays missed events via ?lastEventId and room.resume frame", async () => {
    const eventBus = new EventBus();
    const server = new GatewayServer({
      port: 0,
      hostname: "127.0.0.1",
      eventBus,
    });
    activeServers.push(server);
    const { port } = await server.start();

    eventBus.emit({
      type: "turn.started",
      sessionId: "sess-ws-replay",
      turnId: "t1",
      channel: "web",
      timestamp: 100,
    });
    eventBus.emit({
      type: "text.delta",
      sessionId: "sess-ws-replay",
      turnId: "t1",
      delta: "chunk-1",
      timestamp: 200,
    });
    eventBus.emit({
      type: "text.delta",
      sessionId: "sess-ws-replay",
      turnId: "t1",
      delta: "chunk-2",
      timestamp: 300,
    });

    // 1. Connect with ?lastEventId=1
    const wsQuery = new WebSocket(
      `ws://127.0.0.1:${port}/ws?sessionId=sess-ws-replay&lastEventId=1`,
    );
    const queryFrames: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      wsQuery.addEventListener("open", () => resolve());
      wsQuery.addEventListener("error", (e) => reject(e));
    });
    wsQuery.addEventListener("message", (m) => {
      queryFrames.push(JSON.parse(String(m.data)) as Record<string, unknown>);
    });
    await Bun.sleep(40);
    wsQuery.close();

    const replayedQueryEvents = queryFrames.filter((f) => f.type === "event");
    expect(replayedQueryEvents.map((f) => f.eventId)).toEqual([2, 3]);

    // 2. Connect normally, then send { type: "room.resume", lastEventId: 1 }
    const wsResume = new WebSocket(
      `ws://127.0.0.1:${port}/ws?sessionId=sess-ws-replay`,
    );
    const resumeFrames: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      wsResume.addEventListener("open", () => resolve());
      wsResume.addEventListener("error", (e) => reject(e));
    });
    wsResume.addEventListener("message", (m) => {
      resumeFrames.push(JSON.parse(String(m.data)) as Record<string, unknown>);
    });
    await Bun.sleep(20);

    wsResume.send(
      JSON.stringify({
        type: "room.resume",
        lastEventId: 1,
      }),
    );
    await Bun.sleep(40);
    wsResume.close();

    const resumedEvents = resumeFrames.filter((f) => f.type === "event");
    expect(resumedEvents.map((f) => f.eventId)).toEqual([2, 3]);
    expect(resumeFrames.some((f) => f.type === "room.resumed")).toBe(true);
  });

  test("logStructured emits single-line GCP Cloud Logging JSON and gracefulShutdown drains WS/SSE/Cron", async () => {
    const logs: string[] = [];
    const cron = new CronScheduler({
      onWakeup: async () => {},
    });
    cron.register({
      id: "job-1",
      schedule: "*/5 * * * *",
      sessionId: "sess-cron",
      prompt: "ping",
    });

    const server = new GatewayServer({
      port: 0,
      hostname: "127.0.0.1",
      cloudMode: true,
      cronScheduler: cron,
      structuredLogging: true,
      logSink: (line) => {
        logs.push(line);
      },
    });
    activeServers.push(server);
    const { url, port } = await server.start();

    server.logStructured("INFO", "cloud-ready", { region: "us-central1", port });
    expect(logs.some((l) => !l.includes("\n") && l.includes('"severity":"INFO"'))).toBe(
      true,
    );
    const customLogLine = logs.find((l) => l.includes('"message":"cloud-ready"'));
    expect(customLogLine).toBeTruthy();
    const parsedLog = JSON.parse(customLogLine!) as Record<string, unknown>;
    expect(parsedLog.severity).toBe("INFO");
    expect(parsedLog.message).toBe("cloud-ready");
    expect(typeof parsedLog.timestamp).toBe("string");
    expect(parsedLog.region).toBe("us-central1");

    // Connect an SSE stream and a WS client
    const sseController = new AbortController();
    const sseRes = await fetch(`${url}/event`, { signal: sseController.signal });
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body!.getReader();
    await sseReader.read(); // initial ": connected\n\n"

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const wsFrames: Array<Record<string, unknown>> = [];
    let closeEvent: { code: number; reason: string } | null = null;

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (e) => reject(e));
    });
    ws.addEventListener("message", (m) => {
      wsFrames.push(JSON.parse(String(m.data)) as Record<string, unknown>);
    });
    const closedPromise = new Promise<void>((resolve) => {
      ws.addEventListener("close", (ev) => {
        closeEvent = { code: ev.code, reason: ev.reason };
        resolve();
      });
    });

    await Bun.sleep(20);
    await server.gracefulShutdown("SIGTERM received");
    await closedPromise;

    expect(wsFrames.some((f) => f.type === "server.draining")).toBe(true);
    expect(closeEvent).not.toBeNull();
    // Bun's WebSocket client normalizes 1001 Going Away to 1000 while preserving the close reason
    expect([1000, 1001]).toContain(closeEvent!.code);
    expect(closeEvent!.reason).toBe("SIGTERM received");

    const sseEnd = await sseReader.read();
    expect(sseEnd.done).toBe(true);
    await sseReader.cancel();
    sseController.abort();

    expect(cron.isRunning()).toBe(false);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EventBus, TaskRegistry } from "@harness/core";
import { GatewayServer } from "@harness/gateway";
import {
  CloudStorageAdapter,
  JsonlTree,
  SqliteStore,
  type FirestoreClientLike,
  type FirestoreQueryOptions,
  type FirestoreTransactionLike,
  type GcsBucketLike,
} from "@harness/storage";
import type { ServerWebSocket } from "bun";
import {
  MAX_WS_BACKPRESSURE_BYTES,
  safeWsSend,
} from "../../packages/gateway/src/ws-handler";
import type {
  GatewayContext,
  WsClientData,
} from "../../packages/gateway/src/gateway-types";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function connectWs(url: string): Promise<{
  ws: WebSocket;
  frames: Array<Record<string, unknown>>;
  waitFor: (
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url);
    const frames: Array<Record<string, unknown>> = [];
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<(f: Record<string, unknown>) => void> = [];

    ws.addEventListener("message", (ev) => {
      const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
      frames.push(parsed);
      const w = waiters.shift();
      if (w) w(parsed);
      else queue.push(parsed);
    });

    ws.addEventListener("open", () => {
      const nextFrame = (timeoutMs = 3000) =>
        new Promise<Record<string, unknown>>((resolveFrame, rejectFrame) => {
          if (queue.length > 0) {
            resolveFrame(queue.shift()!);
            return;
          }
          const t = setTimeout(
            () => rejectFrame(new Error(`WS frame timeout (${timeoutMs}ms)`)),
            timeoutMs,
          );
          waiters.push((f) => {
            clearTimeout(t);
            resolveFrame(f);
          });
        });

      const waitFor = async (
        predicate: (frame: Record<string, unknown>) => boolean,
        timeoutMs = 3000,
      ) => {
        const deadline = Date.now() + timeoutMs;
        while (true) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error("Timed out waiting for matching WS frame");
          }
          const frame = await nextFrame(remaining);
          if (predicate(frame)) return frame;
        }
      };

      res({ ws, frames, waitFor, close: () => ws.close() });
    });

    ws.addEventListener("error", () => {
      rej(new Error(`Failed to open WS: ${url}`));
    });
  });
}

function createCountingCloudMocks(): {
  firestore: FirestoreClientLike;
  gcs: GcsBucketLike;
  writeCount: () => number;
} {
  const collections = new Map<string, Map<string, Record<string, unknown>>>();
  const objects = new Map<string, Uint8Array>();
  let writes = 0;

  const getCol = (name: string) => {
    let c = collections.get(name);
    if (!c) {
      c = new Map();
      collections.set(name, c);
    }
    return c;
  };

  const matchFilters = (
    doc: Record<string, unknown>,
    options?: FirestoreQueryOptions,
  ): boolean => {
    for (const f of options?.filters ?? []) {
      const val = doc[f.field];
      if (f.op === "==" && val !== f.value) return false;
      if (f.op === "!=" && val === f.value) return false;
      if (f.op === ">" && !(Number(val) > Number(f.value))) return false;
      if (f.op === ">=" && !(Number(val) >= Number(f.value))) return false;
      if (f.op === "<" && !(Number(val) < Number(f.value))) return false;
      if (f.op === "<=" && !(Number(val) <= Number(f.value))) return false;
      if (f.op === "in" && (!Array.isArray(f.value) || !f.value.includes(val))) {
        return false;
      }
      if (
        f.op === "array-contains" &&
        (!Array.isArray(val) || !val.includes(f.value))
      ) {
        return false;
      }
    }
    return true;
  };

  const firestore: FirestoreClientLike = {
    async getDoc<T extends Record<string, unknown>>(collection: string, docId: string) {
      const d = getCol(collection).get(docId);
      return d ? ({ ...d } as T) : null;
    },
    async setDoc(collection, docId, data) {
      writes += 1;
      getCol(collection).set(docId, { ...data });
    },
    async updateDoc(collection, docId, patch) {
      writes += 1;
      const col = getCol(collection);
      col.set(docId, { ...(col.get(docId) ?? {}), ...patch });
    },
    async deleteDoc(collection, docId) {
      getCol(collection).delete(docId);
    },
    async queryCollection<T extends Record<string, unknown>>(
      collection: string,
      options?: FirestoreQueryOptions,
    ) {
      let rows = Array.from(getCol(collection).values())
        .filter((d) => matchFilters(d, options))
        .map((d) => ({ ...d }) as T);
      for (const ord of [...(options?.orderBy ?? [])].reverse()) {
        const dir = ord.direction === "desc" ? -1 : 1;
        rows.sort((a, b) => {
          const av = a[ord.field];
          const bv = b[ord.field];
          if (av === bv) return 0;
          if (av === undefined || av === null) return -1 * dir;
          if (bv === undefined || bv === null) return 1 * dir;
          return av < bv ? -1 * dir : 1 * dir;
        });
      }
      if (options?.limit !== undefined && options.limit >= 0) {
        rows = rows.slice(0, options.limit);
      }
      return rows;
    },
    async runTransaction<R>(fn: (tx: FirestoreTransactionLike) => Promise<R>) {
      const tx: FirestoreTransactionLike = {
        get: (c, d) => firestore.getDoc(c, d),
        set: (c, d, data) => firestore.setDoc(c, d, data),
        update: (c, d, patch) => firestore.updateDoc(c, d, patch),
        delete: (c, d) => firestore.deleteDoc(c, d),
      };
      return await fn(tx);
    },
  };

  const gcs: GcsBucketLike = {
    async uploadObject(key, data) {
      writes += 1;
      objects.set(
        key,
        typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data),
      );
    },
    async downloadObject(key) {
      const buf = objects.get(key);
      return buf ? new Uint8Array(buf) : null;
    },
    async deleteObject(key) {
      return objects.delete(key);
    },
    async listObjects(prefix = "") {
      const out = [];
      for (const [key, buf] of objects.entries()) {
        if (!prefix || key.startsWith(prefix)) {
          out.push({ key, size: buf.byteLength });
        }
      }
      return out;
    },
  };

  return { firestore, gcs, writeCount: () => writes };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("V4-E09 & V4-E10: Crash Recovery (SIGKILL), Replay Gap Ring Wrap & WS Backpressure", () => {
  test("real SIGKILL mid-turn preserves SqliteStore WAL, heals JsonlTree truncated tail, and reconciles orphan running tasks to lost", async () => {
    const dir = makeTempDir("harness-sigkill-e2e-");
    const dbPath = join(dir, "state.sqlite");
    const jsonlPath = join(dir, "crash-s1.jsonl");

    const childScript = `
      import { appendFileSync } from "node:fs";
      import { JsonlTree, SqliteStore } from "@harness/storage";
      const [dbPath, jsonlPath] = process.argv.slice(1);
      const store = new SqliteStore(dbPath);
      store.createSession({ id: "crash-s1", channel: "cli", title: "SIGKILL recovery" });
      store.upsertTask({
        id: "orphan-crash-task",
        kind: "bash",
        sessionId: "crash-s1",
        title: "mid-turn task",
        command: "sleep 60",
        status: "running",
        pid: 999999,
        pgid: 999999,
        tty: false,
        outputPath: dbPath + ".task.log",
        bytesWritten: 64,
        startedAt: Date.now() - 1000,
      });
      const tree = new JsonlTree(jsonlPath);
      const e1 = tree.appendEntry(null, { type: "turn_item", turnId: "t1", text: "user prompt" });
      const e2 = tree.appendEntry(e1.id, { type: "turn_item", turnId: "t1", text: "partial stream" });
      store.updateSession("crash-s1", { headEntryId: e2.id });
      // Simulate mid-write crash bytes before SIGKILL
      appendFileSync(jsonlPath, '{"id":"corrupt-tail","type":"turn_item",', "utf8");
      process.stdout.write("CRASH_READY\\n");
      setInterval(() => {}, 1000);
    `;

    const proc = Bun.spawn(["bun", "-e", childScript, dbPath, jsonlPath], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });

    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let stdoutBuf = "";
    const deadline = Date.now() + 8000;
    while (!stdoutBuf.includes("CRASH_READY")) {
      if (Date.now() > deadline) {
        proc.kill("SIGKILL");
        throw new Error(`Child failed to reach CRASH_READY. Output: ${stdoutBuf}`);
      }
      const chunk = await reader.read();
      if (chunk.done) break;
      stdoutBuf += decoder.decode(chunk.value, { stream: true });
    }
    reader.releaseLock();

    proc.kill("SIGKILL");
    await proc.exited;

    // Reopen stores cleanly after abrupt SIGKILL
    const recoveredStore = new SqliteStore(dbPath);
    const warnings: string[] = [];
    const recoveredTree = new JsonlTree(jsonlPath, {
      onWarning: (msg) => warnings.push(msg),
    });

    try {
      const session = recoveredStore.getSession("crash-s1");
      expect(session).not.toBeNull();
      expect(session?.title).toBe("SIGKILL recovery");
      expect(session?.headEntryId).toBeTruthy();

      const entries = recoveredTree.listEntries();
      expect(entries).toHaveLength(2);
      expect(recoveredTree.getRecoveryStats().recoveredTruncatedTailBytes).toBeGreaterThan(0);
      expect(warnings.some((w) => w.includes("truncated"))).toBe(true);
      expect(readFileSync(jsonlPath, "utf8").endsWith("\n")).toBe(true);

      const registry = new TaskRegistry({
        store: recoveredStore,
        terminateOrphan: async () => {},
      });
      const reconciled = await registry.reconcileOnBoot();
      expect(reconciled.some((t) => t.id === "orphan-crash-task")).toBe(true);
      expect(recoveredStore.getTask("orphan-crash-task")?.status).toBe("lost");
    } finally {
      recoveredStore.close();
    }
  });

  test("ring-wraparound triggers 410 REPLAY_GAP (HTTP & WS) and safeWsSend enforces slow-consumer backpressure", async () => {
    const eventBus = new EventBus();
    const gateway = new GatewayServer({
      port: 0,
      eventBus,
      maxReplayEvents: 5,
    });
    const { url } = await gateway.start();
    const wsUrl = `${url.replace(/^http/, "ws")}/ws`;

    try {
      for (let seq = 1; seq <= 20; seq += 1) {
        eventBus.emit({
          v: 2,
          seq,
          type: "text.delta",
          sessionId: "ring-s1",
          turnId: "t1",
          itemId: "i1",
          delta: `chunk-${seq}`,
          timestamp: Date.now(),
        });
      }

      // HTTP catches wraparound -> 410 REPLAY_GAP (minSeq=16, maxSeq=20)
      const gapRes = await fetch(`${url}/api/sessions/ring-s1/events?sinceSeq=2`);
      expect(gapRes.status).toBe(410);
      const gapJson = (await gapRes.json()) as {
        code: string;
        minSeq: number;
        maxSeq: number;
      };
      expect(gapJson.code).toBe("REPLAY_GAP");
      expect(gapJson.minSeq).toBe(16);
      expect(gapJson.maxSeq).toBe(20);

      // WS reconnect with stale sinceSeq=2 receives room.replay_gap
      const wsGap = await connectWs(`${wsUrl}?sessionId=ring-s1&sinceSeq=2`);
      const gapFrame = await wsGap.waitFor((f) => f.type === "room.replay_gap");
      expect(gapFrame.sinceSeq).toBe(2);
      expect(gapFrame.minSeq).toBe(16);
      expect(gapFrame.maxSeq).toBe(20);
      wsGap.close();

      // WS reconnect inside retained ring (sinceSeq=18) receives seq 19 & 20 cleanly
      const wsOk = await connectWs(`${wsUrl}?sessionId=ring-s1&sinceSeq=18`);
      const f19 = await wsOk.waitFor((f) => f.type === "event" && f.seq === 19);
      const f20 = await wsOk.waitFor((f) => f.type === "event" && f.seq === 20);
      expect(f19.seq).toBe(19);
      expect(f20.seq).toBe(20);
      wsOk.close();

      // Direct WS slow-consumer backpressure contract (>4 MiB drops deltas, preserves lifecycle; >8 MiB closes 1008)
      const sent: string[] = [];
      const closedCalls: Array<{ code?: number; reason?: string }> = [];
      let buffered = MAX_WS_BACKPRESSURE_BYTES + 128;

      const fakeWs = {
        getBufferedAmount: () => buffered,
        send: (data: string) => {
          sent.push(data);
        },
        close: (code?: number, reason?: string) => {
          closedCalls.push({ code, reason });
        },
      } as unknown as ServerWebSocket<WsClientData>;

      const fakeCtx = {
        wsClients: new Set([fakeWs]),
      } as unknown as GatewayContext;

      const droppedDelta = safeWsSend(fakeCtx, fakeWs, {
        type: "event",
        event: { type: "text.delta", delta: "drop-me" },
      });
      expect(droppedDelta).toBe(false);
      expect(sent).toHaveLength(0);

      const keptLifecycle = safeWsSend(fakeCtx, fakeWs, {
        type: "event",
        event: { type: "turn.completed", status: "completed" },
      });
      expect(keptLifecycle).toBe(true);
      expect(sent).toHaveLength(1);
      expect(closedCalls).toHaveLength(0);

      buffered = MAX_WS_BACKPRESSURE_BYTES * 2 + 1024;
      const overloaded = safeWsSend(fakeCtx, fakeWs, {
        type: "event",
        event: { type: "turn.completed", status: "completed" },
      });
      expect(overloaded).toBe(false);
      expect(closedCalls).toEqual([
        { code: 1008, reason: "Slow consumer backpressure exceeded" },
      ]);
    } finally {
      await gateway.stop();
    }
  });

  test("1,000 streaming deltas produce <= 10 durable CloudStorageAdapter writes while WS delivers all events", async () => {
    const mocks = createCountingCloudMocks();
    const adapter = new CloudStorageAdapter(mocks);
    const eventBus = new EventBus();
    const gateway = new GatewayServer({
      port: 0,
      eventBus,
      storageAdapter: adapter,
    });
    const { url } = await gateway.start();
    const wsUrl = `${url.replace(/^http/, "ws")}/ws`;

    try {
      const baselineWrites = mocks.writeCount();
      const wsClient = await connectWs(`${wsUrl}?sessionId=delta-s1`);
      await wsClient.waitFor((f) => f.type === "connected");

      eventBus.emit({
        v: 2,
        seq: 1,
        type: "turn.started",
        sessionId: "delta-s1",
        turnId: "t-1k",
        channel: "web",
        timestamp: Date.now(),
      });
      for (let i = 0; i < 1000; i += 1) {
        eventBus.emit({
          v: 2,
          seq: i + 2,
          type: "text.delta",
          sessionId: "delta-s1",
          turnId: "t-1k",
          itemId: "item-1",
          delta: "x",
          timestamp: Date.now(),
        });
      }
      eventBus.emit({
        v: 2,
        seq: 1002,
        type: "turn.completed",
        sessionId: "delta-s1",
        turnId: "t-1k",
        status: "completed",
        timestamp: Date.now(),
      });

      await wsClient.waitFor(
        (f) =>
          f.type === "event" &&
          (f.event as { type?: string })?.type === "turn.completed",
      );
      await new Promise((r) => setTimeout(r, 60));

      const eventFrames = wsClient.frames.filter((f) => f.type === "event");
      expect(eventFrames.length).toBe(1002);

      const durableWrites = mocks.writeCount() - baselineWrites;
      expect(durableWrites).toBeLessThanOrEqual(10);

      const durableEvents = await adapter.listEventsSince("delta-s1", 0);
      expect(durableEvents.map((e) => e.event.type)).toEqual([
        "turn.started",
        "turn.completed",
      ]);

      wsClient.close();
    } finally {
      await gateway.stop();
    }
  });
});

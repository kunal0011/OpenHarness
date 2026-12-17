import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventBus,
  TaskRegistry,
  type HarnessEvent,
  type TurnItem,
} from "@harness/core";
import {
  CheckpointManager,
  CloudStorageAdapter,
  JsonlTree,
  SqliteStore,
  type FirestoreClientLike,
  type FirestoreQueryOptions,
  type FirestoreTransactionLike,
  type GcsBucketLike,
} from "@harness/storage";
import {
  AuthMiddleware,
  CronScheduler,
  GatewayServer,
  PtyHost,
  RoomManager,
  Y,
  hydrateTurnsFromJsonlEntries,
  projectV2EventToLegacy,
  searchWorkspace,
  type ChannelAdapter,
} from "../src";
import { SpaceManager } from "@harness/core";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race
    }
  }
});

describe("Turn Items v2 Adapter, Hydration, and Event Seq Replay", () => {
  test("projectV2EventToLegacy maps item.delta/item.started/item.completed cleanly", () => {
    const textLegacy = projectV2EventToLegacy({
      v: 2,
      seq: 1,
      type: "item.delta",
      sessionId: "s1",
      turnId: "t1",
      itemId: "i1",
      field: "text",
      delta: "Hello",
      timestamp: 1000,
    });
    expect(textLegacy).toHaveLength(1);
    expect(textLegacy[0]?.type).toBe("text.delta");

    const thinkingLegacy = projectV2EventToLegacy({
      v: 2,
      seq: 2,
      type: "item.delta",
      sessionId: "s1",
      turnId: "t1",
      itemId: "i2",
      field: "summary",
      delta: "Planning...",
      timestamp: 1001,
    });
    expect(thinkingLegacy).toHaveLength(1);
    expect(thinkingLegacy[0]?.type).toBe("thinking.delta");

    const toolStartLegacy = projectV2EventToLegacy({
      v: 2,
      seq: 3,
      type: "item.started",
      sessionId: "s1",
      turnId: "t1",
      itemId: "i3",
      item: {
        id: "i3",
        turnId: "t1",
        ordinal: 1,
        stepIndex: 0,
        status: "in_progress",
        startedAt: 1002,
        kind: "tool_call",
        toolCallId: "tc-1",
        toolName: "read",
        toolKind: "read",
        args: { path: "README.md" },
      },
      timestamp: 1002,
    });
    expect(toolStartLegacy[0]?.type).toBe("tool.call_started");
  });

  test("hydrateTurnsFromJsonlEntries hydrates persisted v2 turn_items AND synthesizes legacy messages", () => {
    const dir = makeTempDir("harness-gw-turns-");
    const v2Tree = new JsonlTree(join(dir, "v2.jsonl"));
    const userItem: TurnItem = {
      id: "item-u1",
      turnId: "turn-1",
      ordinal: 0,
      stepIndex: 0,
      status: "completed",
      startedAt: 100,
      endedAt: 100,
      kind: "user_message",
      origin: "prompt",
      text: "Check tests",
    };
    const agentItem: TurnItem = {
      id: "item-a1",
      turnId: "turn-1",
      ordinal: 1,
      stepIndex: 0,
      status: "completed",
      startedAt: 110,
      endedAt: 150,
      kind: "agent_message",
      text: "All tests pass.",
    };
    const e1 = v2Tree.appendEntry(null, { type: "turn_item", turnId: "turn-1", item: userItem });
    const e2 = v2Tree.appendEntry(e1.id, { type: "turn_item", turnId: "turn-1", item: agentItem });
    const e3 = v2Tree.appendEntry(e2.id, {
      type: "turn_marker",
      turnId: "turn-1",
      status: "completed",
      endedAt: 150,
      stepCount: 1,
    });

    const v2Turns = hydrateTurnsFromJsonlEntries("s-v2", v2Tree.getBranch(e3.id));
    expect(v2Turns).toHaveLength(1);
    expect(v2Turns[0]?.turnId).toBe("turn-1");
    expect(v2Turns[0]?.items.map((i) => i.kind)).toEqual(["user_message", "agent_message"]);

    // Legacy transcript synthesis
    const legacyTree = new JsonlTree(join(dir, "legacy.jsonl"));
    const l1 = legacyTree.appendEntry(null, {
      type: "message",
      message: { role: "user", content: "Legacy prompt" },
    });
    const l2 = legacyTree.appendEntry(l1.id, {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Thinking carefully" },
          { type: "tool-call", toolCallId: "tc-9", toolName: "read", input: { path: "a.ts" } },
          { type: "text", text: "Legacy reply" },
        ],
      },
    });

    const legacyTurns = hydrateTurnsFromJsonlEntries("s-legacy", legacyTree.getBranch(l2.id));
    expect(legacyTurns).toHaveLength(1);
    expect(legacyTurns[0]?.items.map((i) => i.kind)).toEqual([
      "user_message",
      "reasoning",
      "tool_call",
      "agent_message",
    ]);
  });

  test("GET /api/sessions/:id/turns paginates and GET /api/sessions/:id/events returns 410 REPLAY_GAP", async () => {
    const dir = makeTempDir("harness-gw-events-");
    const store = new SqliteStore(join(dir, "state.sqlite"));
    const tree = new JsonlTree(join(dir, "s1.jsonl"));
    let parentId: string | null = null;
    for (let i = 1; i <= 3; i += 1) {
      const e = tree.appendEntry(parentId, {
        type: "turn_item",
        turnId: `turn-${i}`,
        item: {
          id: `u-${i}`,
          turnId: `turn-${i}`,
          ordinal: 0,
          stepIndex: 0,
          status: "completed",
          startedAt: i * 100,
          kind: "user_message",
          origin: "prompt",
          text: `Prompt ${i}`,
        },
      });
      parentId = e.id;
    }
    store.createSession({ id: "s1", channel: "web", headEntryId: parentId });

    // Seed events with seq 10..12 so sinceSeq=2 triggers 410 REPLAY_GAP
    for (const seq of [10, 11, 12]) {
      store.appendEventLogV2(
        "s1",
        seq,
        { v: 2, seq, type: "text.delta", sessionId: "s1", turnId: "turn-1", delta: `d${seq}`, timestamp: Date.now() },
        Date.now(),
      );
    }

    const gateway = new GatewayServer({
      port: 0,
      store,
      getTree: () => tree,
    });
    const { url } = await gateway.start();

    try {
      const turnsPage = await fetch(`${url}/api/sessions/s1/turns?limit=2`).then((r) =>
        r.json() as Promise<{ ok: boolean; hasMore: boolean; turns: Array<{ turnId: string }> }>,
      );
      expect(turnsPage.ok).toBe(true);
      expect(turnsPage.hasMore).toBe(true);
      expect(turnsPage.turns.map((t) => t.turnId)).toEqual(["turn-2", "turn-3"]);

      const beforePage = await fetch(`${url}/api/sessions/s1/turns?before=turn-2&limit=5`).then((r) =>
        r.json() as Promise<{ ok: boolean; hasMore: boolean; turns: Array<{ turnId: string }> }>,
      );
      expect(beforePage.turns.map((t) => t.turnId)).toEqual(["turn-1"]);

      const okEvents = await fetch(`${url}/api/sessions/s1/events?sinceSeq=10`).then((r) =>
        r.json() as Promise<{ ok: boolean; events: Array<{ seq: number }> }>,
      );
      expect(okEvents.ok).toBe(true);
      expect(okEvents.events.map((e) => e.seq)).toEqual([11, 12]);

      const gapRes = await fetch(`${url}/api/sessions/s1/events?sinceSeq=2`);
      expect(gapRes.status).toBe(410);
      const gapBody = (await gapRes.json()) as { code: string; minSeq: number };
      expect(gapBody.code).toBe("REPLAY_GAP");
      expect(gapBody.minSeq).toBe(10);
    } finally {
      await gateway.stop();
      store.close();
    }
  });
});

describe("Gateway Security, Worktree/Cloud Isolation, Permissions, PTY, Cron, Room, Search & Webhooks", () => {
  test("enforces worktree mismatch 409, fail-closed cloud 503, health capabilities, and X-Harness-UI-Cap 403", async () => {
    const dir = makeTempDir("harness-gw-sec-");
    const wtDir = join(dir, "wt-1");
    const otherDir = join(dir, "other");
    mkdirSync(wtDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });

    const store = new SqliteStore(join(dir, "state.sqlite"));
    let secretsReloaded = false;
    let ollamaHostUpdated = "";

    const gateway = new GatewayServer({
      port: 0,
      store,
      workspaceDir: dir,
      uiCapabilityToken: "super-secret-ui-cap",
      onReloadSecrets: () => {
        secretsReloaded = true;
      },
      onUpdateOllamaHost: (host) => {
        ollamaHostUpdated = host;
      },
    });
    const { url } = await gateway.start();

    try {
      // /health exposes cloudSpaces capability
      const health = (await fetch(`${url}/health`).then((r) => r.json())) as {
        ok: boolean;
        capabilities: { cloudSpaces: { available: boolean } };
      };
      expect(health.ok).toBe(true);
      expect(health.capabilities.cloudSpaces.available).toBe(false);

      // environment: "cloud" fails closed with 503 CLOUD_SANDBOX_UNAVAILABLE
      const cloudRes = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ environment: "cloud", title: "Cloud Thread" }),
      });
      expect(cloudRes.status).toBe(503);
      const cloudBody = (await cloudRes.json()) as { code: string };
      expect(cloudBody.code).toBe("CLOUD_SANDBOX_UNAVAILABLE");

      // Worktree session fails closed if directory is not a git repo
      const badWtRes = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceDir: otherDir,
          metadata: { environment: "worktree" },
        }),
      });
      expect(badWtRes.status).toBe(400);

      // Bound worktree session rejects mismatched workspaceDir with 409
      store.createSession({
        id: "wt-sess",
        channel: "web",
        workspaceDir: wtDir,
        metadata: { worktree: true, worktreePath: wtDir },
      });
      store.upsertSessionWorktree({
        sessionId: "wt-sess",
        worktreePath: wtDir,
        branchName: "feat/wt-1",
        repoRoot: dir,
      });
      const mismatchRes = await fetch(`${url}/api/sessions/wt-sess/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: "hello", workspaceDir: otherDir }),
      });
      expect(mismatchRes.status).toBe(409);
      const mismatchBody = (await mismatchRes.json()) as { code: string };
      expect(mismatchBody.code).toBe("WORKTREE_WORKSPACE_MISMATCH");

      // X-Harness-UI-Cap blocks unauthorized privileged mutations with 403
      const noCapSecrets = await fetch(`${url}/api/secrets/reload`, { method: "POST" });
      expect(noCapSecrets.status).toBe(403);
      const noCapBody = (await noCapSecrets.json()) as { code: string };
      expect(noCapBody.code).toBe("FORBIDDEN_SUBPROCESS");

      const okSecrets = await fetch(`${url}/api/secrets/reload`, {
        method: "POST",
        headers: { "x-harness-ui-cap": "super-secret-ui-cap" },
      });
      expect(okSecrets.status).toBe(200);
      expect(secretsReloaded).toBe(true);

      const okOllama = await fetch(`${url}/api/models/ollama-host`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-harness-ui-cap": "super-secret-ui-cap",
        },
        body: JSON.stringify({ host: "http://127.0.0.1:11434" }),
      });
      expect(okOllama.status).toBe(200);
      expect(ollamaHostUpdated).toBe("http://127.0.0.1:11434");
    } finally {
      await gateway.stop();
      store.close();
    }
  });

  test("broadcasts background-session permissions to all control WS clients and persists scoped grants", async () => {
    const dir = makeTempDir("harness-gw-perm-");
    const store = new SqliteStore(join(dir, "state.sqlite"));
    const gateway = new GatewayServer({ port: 0, store });
    const { url } = await gateway.start();

    try {
      // Connect WS client subscribed ONLY to "focused-session"
      const ws = new WebSocket(`${url.replace("http", "ws")}/ws?sessionId=focused-session`);
      const frames: Record<string, unknown>[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (e) => reject(e);
      });
      ws.onmessage = (ev) => {
        frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      };

      // Trigger permission on a DIFFERENT background session
      const decisionPromise = gateway.requestPermission({
        requestId: "req-bg-1",
        sessionId: "background-session",
        turnId: "turn-bg-1",
        toolName: "bash",
        args: { command: "bun test" },
        skipEventBusEmit: true,
      });

      await Bun.sleep(40);
      const permFrame = frames.find(
        (f) => f.type === "permission.request" && f.requestId === "req-bg-1",
      );
      expect(permFrame).toBeDefined();
      expect(permFrame?.sessionId).toBe("background-session");

      // Resolve via HTTP POST /api/permissions/:requestId with scoped grant
      const res = await fetch(`${url}/api/permissions/req-bg-1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: "allow",
          scope: "allow_session",
          rulePattern: "bash:bun test:*",
        }),
      });
      expect(res.status).toBe(200);
      expect(await decisionPromise).toBe("allow");

      const grants = store.listPermissionGrants({ sessionId: "background-session" });
      expect(grants.length).toBeGreaterThanOrEqual(1);
      expect(grants[0]?.toolPattern).toBe("bash:bun test:*");
      ws.close();
    } finally {
      await gateway.stop();
      store.close();
    }
  });

  test("PtyHost HTTP CRUD, scrollback replay on /ws/pty?id=, detach != kill, and sanitized env", async () => {
    const dir = makeTempDir("harness-gw-pty-");
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-should-never-leak-to-pty";
    const ptyHost = new PtyHost();
    const gateway = new GatewayServer({ port: 0, workspaceDir: dir, ptyHost });
    const { url } = await gateway.start();

    try {
      const createRes = await fetch(`${url}/api/pty`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ shell: "/bin/sh" }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { ok: boolean; session: { id: string; alive: boolean } };
      expect(created.ok).toBe(true);
      expect(created.session.alive).toBe(true);
      const ptyId = created.session.id;

      // Attach WS client #1, run echo checking env sanitization, then detach
      const ws1 = new WebSocket(`${url.replace("http", "ws")}/ws/pty?id=${ptyId}`);
      let out1 = "";
      await new Promise<void>((resolve, reject) => {
        ws1.onopen = () => resolve();
        ws1.onerror = (e) => reject(e);
      });
      ws1.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type: string; data?: string };
        if (msg.type === "output" && msg.data) out1 += msg.data;
      };
      ws1.send(JSON.stringify({ type: "input", data: "echo PTY_MARKER_${OPENAI_API_KEY:-CLEAN}\n" }));
      await Bun.sleep(150);
      expect(out1).toContain("PTY_MARKER_CLEAN");
      expect(out1).not.toContain("sk-should-never-leak-to-pty");

      // Closing WS #1 must NOT kill the persistent PTY
      ws1.close();
      await Bun.sleep(50);
      expect(ptyHost.get(ptyId)?.alive).toBe(true);

      // Reattach WS #2 -> receives scrollback containing previous output
      const ws2 = new WebSocket(`${url.replace("http", "ws")}/ws/pty?id=${ptyId}`);
      let scrollback2 = "";
      await new Promise<void>((resolve, reject) => {
        ws2.onopen = () => resolve();
        ws2.onerror = (e) => reject(e);
      });
      ws2.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type: string; data?: string };
        if (msg.type === "scrollback" && msg.data) scrollback2 += msg.data;
      };
      await Bun.sleep(80);
      expect(scrollback2).toContain("PTY_MARKER_CLEAN");
      ws2.close();

      // Kill via DELETE /api/pty/:id
      const delRes = await fetch(`${url}/api/pty/${ptyId}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      expect(ptyHost.get(ptyId)).toBeNull();
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
      await gateway.stop();
    }
  });

  test("CronScheduler SQLite persistence + TaskRegistry + /api/tasks + RoomActor Yjs snapshot persistence", async () => {
    const dir = makeTempDir("harness-gw-cron-room-");
    const store = new SqliteStore(join(dir, "state.sqlite"));
    const bus = new EventBus();
    const taskRegistry = new TaskRegistry({ store, eventBus: bus });

    // Cron persistence across restarts
    const cron1 = new CronScheduler({
      store,
      taskRegistry,
      eventBus: bus,
      onWakeup: async () => "cron-ok",
    });
    cron1.register({
      id: "nightly-audit",
      name: "Nightly Audit",
      schedule: "0 2 * * *",
      prompt: "Audit repo",
      sessionId: "s-cron",
      enabled: true,
    });
    await cron1.triggerNow("nightly-audit");

    // Rehydrate into a fresh CronScheduler instance
    const cron2 = new CronScheduler({ store, taskRegistry, eventBus: bus });
    expect(cron2.getJob("nightly-audit")?.prompt).toBe("Audit repo");
    const tasks = await taskRegistry.list({ kind: "cron" });
    expect(tasks.length).toBe(1);
    expect(tasks[0]?.status).toBe("completed");

    // RoomActor Yjs persistence & rehydration
    const roomMgr1 = new RoomManager({ stateStore: store });
    const room1 = roomMgr1.getOrCreateRoom("space-persist");
    room1.doc.getText("notes").insert(0, "Persisted CRDT content");
    room1.persistState();

    const roomMgr2 = new RoomManager({ stateStore: store });
    const room2 = await roomMgr2.getOrCreateRoomAsync("space-persist");
    expect(room2.doc.getText("notes").toString()).toBe("Persisted CRDT content");

    // Gateway /api/tasks + /api/tasks/:id/output + /api/tasks/:id/stop
    const outputMap = new Map<string, string>([[tasks[0]!.outputPath, "audit output log"]]);
    const gateway = new GatewayServer({
      port: 0,
      store,
      taskRegistry,
      outputStore: { read: (id) => outputMap.get(id) ?? null },
    });
    const { url } = await gateway.start();
    try {
      const listRes = (await fetch(`${url}/api/tasks?kind=cron`).then((r) => r.json())) as {
        ok: boolean;
        tasks: Array<{ id: string }>;
      };
      expect(listRes.ok).toBe(true);
      expect(listRes.tasks).toHaveLength(1);

      const outRes = (await fetch(`${url}/api/tasks/${tasks[0]!.id}/output`).then((r) =>
        r.json(),
      )) as { ok: boolean; output: string };
      expect(outRes.ok).toBe(true);
      expect(outRes.output).toBe("audit output log");
    } finally {
      await gateway.stop();
      store.close();
    }
  });

  test("workspace search (>200 files & symbols), /exec-user, /fork, /redo, FileTime invalidation, and signed webhooks", async () => {
    const dir = makeTempDir("harness-gw-misc-");
    mkdirSync(join(dir, "src"), { recursive: true });
    for (let i = 0; i < 215; i += 1) {
      writeFileSync(join(dir, "src", `mod-${String(i).padStart(3, "0")}.ts`), `export const n${i} = ${i};\n`);
    }
    writeFileSync(
      join(dir, "src", "special.ts"),
      "export function computeSpecialValue(x: number) {\n  return x * 2;\n}\n",
    );

    const fileSearch = await searchWorkspace(dir, { kind: "files", limit: 250 });
    expect(fileSearch.files.length).toBeGreaterThanOrEqual(215);

    const symSearch = await searchWorkspace(dir, {
      q: "computeSpecialValue",
      kind: "symbols",
      limit: 20,
    });
    expect(symSearch.symbols.some((s) => s.name === "computeSpecialValue")).toBe(true);

    const invalidated: Array<{ sessionId: string; paths: readonly string[] }> = [];
    const store = new SqliteStore(join(dir, "state.sqlite"));
    const tree = new JsonlTree(join(dir, "s-fork.jsonl"));
    const e1 = tree.appendEntry(null, { type: "message", message: { role: "user", content: "hi" } });
    store.createSession({ id: "s-fork", channel: "web", workspaceDir: dir, headEntryId: e1.id });
    const checkpointMgr = new CheckpointManager({ store, getTree: () => tree, workspaceDir: dir });

    // Register a mock signed webhook channel adapter (Slack-like HMAC)
    const secret = "webhook-signing-secret";
    const receivedWebhookEvents: unknown[] = [];
    const signedAdapter: ChannelAdapter & {
      verifyWebhookSignature: (rawBody: string, headers: Headers) => boolean;
      handleEvent: (ev: unknown) => Promise<void>;
    } = {
      id: "slack-test",
      name: "Slack Test",
      channel: "slack",
      start: () => {},
      stop: () => {},
      sendMessage: () => {},
      onInboundMessage: () => {},
      verifyWebhookSignature: (rawBody, headers) => {
        const sig = headers.get("x-test-sig") ?? "";
        const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
        return sig === expected;
      },
      handleEvent: async (ev) => {
        receivedWebhookEvents.push(ev);
      },
    };

    const gateway = new GatewayServer({
      port: 0,
      store,
      workspaceDir: dir,
      getTree: () => tree,
      checkpointManager: checkpointMgr,
      fileTime: {
        invalidatePaths: (sessionId, paths) => {
          invalidated.push({ sessionId, paths });
          return paths.length;
        },
      },
    });
    gateway.registerAdapter(signedAdapter);
    const { url } = await gateway.start();

    try {
      // /api/workspace/search
      const wsSearchRes = (await fetch(
        `${url}/api/workspace/search?kind=symbols&q=computeSpecialValue`,
      ).then((r) => r.json())) as { ok: boolean; symbols: Array<{ name: string }> };
      expect(wsSearchRes.ok).toBe(true);
      expect(wsSearchRes.symbols.some((s) => s.name === "computeSpecialValue")).toBe(true);

      // /api/fs/write invalidates FileTime
      const writeRes = await fetch(`${url}/api/fs/write`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "s-fork",
          path: "src/special.ts",
          content: "export const updated = true;\n",
        }),
      });
      expect(writeRes.status).toBe(200);
      expect(readFileSync(join(dir, "src/special.ts"), "utf8")).toContain("updated = true");
      expect(invalidated.some((i) => i.sessionId === "s-fork")).toBe(true);

      // /api/sessions/:id/exec-user
      const execRes = (await fetch(`${url}/api/sessions/s-fork/exec-user`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: "echo EXEC_USER_OK" }),
      }).then((r) => r.json())) as { ok: boolean; stdout: string; exitCode: number };
      expect(execRes.ok).toBe(true);
      expect(execRes.stdout.trim()).toBe("EXEC_USER_OK");

      // /api/sessions/:id/fork
      const forkRes = await fetch(`${url}/api/sessions/s-fork/fork`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Forked Session" }),
      });
      expect(forkRes.status).toBe(201);
      const forkBody = (await forkRes.json()) as { ok: boolean; newSessionId: string };
      expect(forkBody.ok).toBe(true);
      expect(store.getSession(forkBody.newSessionId)?.title).toBe("Forked Session");

      // /api/sessions/:id/redo returns 409 when redo stack is empty
      const redoRes = await fetch(`${url}/api/sessions/s-fork/redo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "both" }),
      });
      expect(redoRes.status).toBe(409);

      // Signed webhook rejects forged signature (401) and accepts valid HMAC (200)
      const payloadStr = JSON.stringify({ type: "event_callback", event: { text: "hello" } });
      const badHook = await fetch(`${url}/webhooks/slack`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-sig": "deadbeef" },
        body: payloadStr,
      });
      expect(badHook.status).toBe(401);

      const goodSig = createHmac("sha256", secret).update(payloadStr).digest("hex");
      const goodHook = await fetch(`${url}/webhooks/slack`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-sig": goodSig },
        body: payloadStr,
      });
      expect(goodHook.status).toBe(200);
      await Bun.sleep(15);
      expect(receivedWebhookEvents).toEqual([{ text: "hello" }]);
    } finally {
      await gateway.stop();
      store.close();
    }
  });

  test("V4-E02-S02 & S04: X-Harness-UI-Cap mutations, PTY shell allowlist, CORS sanitization, and fail-closed webhooks", async () => {
    const dir = makeTempDir("harness-gw-sec-m3-");
    const store = new SqliteStore(join(dir, "state.sqlite"));
    const ptyHost = new PtyHost();
    const cron = new CronScheduler({ store, eventBus: new EventBus() });
    const unverifiedAdapter: ChannelAdapter = {
      id: "unverified-chan",
      name: "Unverified",
      channel: "discord",
      start: () => {},
      stop: () => {},
      sendMessage: () => {},
      onInboundMessage: () => {},
    };

    const gateway = new GatewayServer({
      port: 0,
      store,
      workspaceDir: dir,
      ptyHost,
      cronScheduler: cron,
      daemonToken: "sec-daemon-tok",
      uiCapabilityToken: "ui-cap-secret",
      whatsappVerifyToken: "wa-verify-secret-123",
      corsAllowedOrigins: [
        "*",
        "null",
        "https://*.wildcard.invalid",
        "https://app.harness.dev",
      ],
    });
    gateway.registerAdapter(unverifiedAdapter);
    const { url } = await gateway.start();

    try {
      const authHeaders = { Authorization: "Bearer sec-daemon-tok" };

      // CORS rejects "*" / "null" / wildcards and allows exact origin
      const nullOriginRes = await fetch(`${url}/health`, {
        headers: { Origin: "null" },
      });
      expect(nullOriginRes.headers.get("access-control-allow-origin")).toBeNull();
      const wildcardPreflight = await fetch(`${url}/api/sessions`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://sub.wildcard.invalid",
          "Access-Control-Request-Method": "GET",
        },
      });
      expect(wildcardPreflight.status).toBe(403);
      const validOriginRes = await fetch(`${url}/health`, {
        headers: { Origin: "https://app.harness.dev" },
      });
      expect(validOriginRes.headers.get("access-control-allow-origin")).toBe(
        "https://app.harness.dev",
      );

      // Missing X-Harness-UI-Cap fails closed (403) across privileged routes
      const noCapPty = await fetch(`${url}/api/pty`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(noCapPty.status).toBe(403);

      const noCapFsWrite = await fetch(`${url}/api/fs/write`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ path: "foo.txt", content: "bar" }),
      });
      expect(noCapFsWrite.status).toBe(403);

      const noCapCron = await fetch(`${url}/api/cron`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ schedule: "* * * * *", prompt: "hi" }),
      });
      expect(noCapCron.status).toBe(403);

      const noCapDiff = await fetch(`${url}/api/diff/apply-resolution`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ path: "foo.txt", before: "", hunks: [] }),
      });
      expect(noCapDiff.status).toBe(403);

      const noCapExec = await fetch(`${url}/api/sessions/s1/exec-user`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ command: "echo hi" }),
      });
      expect(noCapExec.status).toBe(403);

      // Approved UI cap enforces PTY shell allowlist (400 INVALID_PTY_SHELL)
      const badShellRes = await fetch(`${url}/api/pty`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "x-harness-ui-cap": "ui-cap-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({ shell: "/usr/bin/python3" }),
      });
      expect(badShellRes.status).toBe(400);
      expect(((await badShellRes.json()) as { code: string }).code).toBe(
        "INVALID_PTY_SHELL",
      );

      // Fail-closed webhooks (exempt from daemonToken bearer check)
      const unknownHook = await fetch(`${url}/webhooks/unknown-provider`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "run rm -rf" }),
      });
      expect(unknownHook.status).toBe(404);

      const missingVerifierHook = await fetch(`${url}/webhooks/discord`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: 1 }),
      });
      expect(missingVerifierHook.status).toBe(401);

      // GET /webhooks/whatsapp challenge handshake
      const badWa = await fetch(
        `${url}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=CHAL123`,
      );
      expect(badWa.status).toBe(403);
      const okWa = await fetch(
        `${url}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wa-verify-secret-123&hub.challenge=CHAL123`,
      );
      expect(okWa.status).toBe(200);
      expect(await okWa.text()).toBe("CHAL123");
    } finally {
      ptyHost.disposeAll();
      cron.stop();
      await gateway.stop();
      store.close();
    }
  });
});

function createSharedCloudMocks(): {
  firestore: FirestoreClientLike;
  gcs: GcsBucketLike;
} {
  const collections = new Map<string, Map<string, Record<string, unknown>>>();
  const objects = new Map<string, Uint8Array>();

  const getCol = (name: string): Map<string, Record<string, unknown>> => {
    let col = collections.get(name);
    if (!col) {
      col = new Map();
      collections.set(name, col);
    }
    return col;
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
      const doc = getCol(collection).get(docId);
      return doc ? ({ ...doc } as T) : null;
    },
    async setDoc(collection, docId, data) {
      getCol(collection).set(docId, { ...data });
    },
    async updateDoc(collection, docId, patch) {
      const col = getCol(collection);
      const prev = col.get(docId) ?? {};
      col.set(docId, { ...prev, ...patch });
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

  return { firestore, gcs };
}

function connectTestWs(
  url: string,
  protocols?: string[],
): Promise<{
  ws: WebSocket;
  nextFrame: (timeoutMs?: number) => Promise<Record<string, unknown>>;
  waitFor: (
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols);
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<(frame: Record<string, unknown>) => void> = [];
    let closedResolve!: (info: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((r) => {
      closedResolve = r;
    });

    ws.addEventListener("message", (ev) => {
      const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
      const w = waiters.shift();
      if (w) w(parsed);
      else queue.push(parsed);
    });
    ws.addEventListener("close", (ev) => {
      closedResolve({ code: ev.code, reason: ev.reason });
    });
    ws.addEventListener("open", () => {
      const nextFrame = (timeoutMs = 3000) =>
        new Promise<Record<string, unknown>>((res, rej) => {
          if (queue.length > 0) {
            res(queue.shift()!);
            return;
          }
          const t = setTimeout(
            () => rej(new Error(`Timed out waiting for WS frame (${timeoutMs}ms)`)),
            timeoutMs,
          );
          waiters.push((frame) => {
            clearTimeout(t);
            res(frame);
          });
        });
      const waitFor = async (
        predicate: (frame: Record<string, unknown>) => boolean,
        timeoutMs = 3000,
      ) => {
        const seen: Array<Record<string, unknown>> = [];
        const deadline = Date.now() + timeoutMs;
        while (true) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error(`Timed out in ws.waitFor(); seen=${JSON.stringify(seen)}`);
          }
          let f: Record<string, unknown>;
          try {
            f = await nextFrame(remaining);
          } catch (err) {
            throw new Error(
              `${err instanceof Error ? err.message : String(err)}; seen=${JSON.stringify(seen)}`,
            );
          }
          seen.push(f);
          if (predicate(f)) return f;
        }
      };
      resolve({
        ws,
        nextFrame,
        waitFor,
        closed,
        close: () => ws.close(),
      });
    });
    ws.addEventListener("error", () => {
      reject(new Error(`WebSocket connection failed: ${url}`));
    });
  });
}

describe("V4-E09 & V4-E10: Cloud Scale-to-Zero, 16-PTY Cap & 1x Scrollback Replay", () => {
  test("two GatewayServer instances sharing CloudStorageAdapter restore RoomActor Y.Doc + approvals across scale-to-zero", async () => {
    const shared = createSharedCloudMocks();
    const adapterA = new CloudStorageAdapter(shared);
    const adapterB = new CloudStorageAdapter(shared);

    const verifyJwt = async (token: string) => {
      if (token === "jwt-owner") {
        return { sub: "owner-1", email: "owner@harness.dev" };
      }
      throw new Error("Invalid test token");
    };

    const spaceMgrA = new SpaceManager({ store: adapterA });
    await spaceMgrA.createSpace({
      spaceId: "space-s2z",
      name: "Scale-to-Zero Space",
      ownerId: "owner-1",
    });

    const gatewayA = new GatewayServer({
      port: 0,
      storageAdapter: adapterA,
      spaceManager: spaceMgrA,
      roomManager: new RoomManager({ stateStore: adapterA }),
      authMiddleware: new AuthMiddleware({ spaceManager: spaceMgrA, verifyJwt }),
    });
    const { url: urlA } = await gatewayA.start();
    const wsUrlA = `${urlA.replace(/^http/, "ws")}/ws`;

    let approvalId = "";
    try {
      const clientA = await connectTestWs(wsUrlA, ["harness-v1", "bearer.jwt-owner"]);
      await clientA.waitFor((f) => f.type === "connected");

      clientA.ws.send(JSON.stringify({ type: "room.join", spaceId: "space-s2z" }));
      await clientA.waitFor((f) => f.type === "room.joined");

      const docA = new Y.Doc();
      docA.getText("doc").insert(0, "cloud-survives-scale-to-zero");
      clientA.ws.send(
        JSON.stringify({
          type: "room.yjs_update",
          spaceId: "space-s2z",
          update: Array.from(Y.encodeStateAsUpdate(docA)),
        }),
      );
      await clientA.waitFor((f) => f.type === "room.yjs_ack");

      clientA.ws.send(
        JSON.stringify({
          type: "room.approval_enqueue",
          spaceId: "space-s2z",
          toolCallId: "tc-s2z-1",
          toolName: "bash",
          args: { command: "echo hi" },
        }),
      );
      const enqueued = await clientA.waitFor(
        (f) => f.type === "room.approval_enqueued",
      );
      approvalId = String(enqueued.approvalId);
      clientA.close();
    } finally {
      // Scale-to-zero shutdown flushes RoomActor snapshot & approvals to CloudStorageAdapter
      await gatewayA.stop();
    }

    // Boot fresh stateless instance B backed only by shared Firestore + GCS
    const spaceMgrB = new SpaceManager({ store: adapterB });
    const gatewayB = new GatewayServer({
      port: 0,
      storageAdapter: adapterB,
      spaceManager: spaceMgrB,
      roomManager: new RoomManager({ stateStore: adapterB }),
      authMiddleware: new AuthMiddleware({ spaceManager: spaceMgrB, verifyJwt }),
    });
    const { url: urlB } = await gatewayB.start();
    const wsUrlB = `${urlB.replace(/^http/, "ws")}/ws`;

    try {
      const clientB = await connectTestWs(wsUrlB, ["harness-v1", "bearer.jwt-owner"]);
      await clientB.waitFor((f) => f.type === "connected");

      clientB.ws.send(JSON.stringify({ type: "room.join", spaceId: "space-s2z" }));
      const joinedB = await clientB.waitFor((f) => f.type === "room.joined");

      const docB = new Y.Doc();
      const snapshotArr = joinedB.snapshot as number[];
      Y.applyUpdate(docB, Uint8Array.from(snapshotArr));
      expect(docB.getText("doc").toString()).toBe("cloud-survives-scale-to-zero");

      const approvals = joinedB.approvals as Array<{
        approvalId: string;
        toolCallId?: string;
        status: string;
      }>;
      const restored = approvals.find((a) => a.approvalId === approvalId);
      expect(restored).toBeDefined();
      expect(restored?.toolCallId).toBe("tc-s2z-1");
      expect(restored?.status).toBe("pending");

      clientB.ws.send(
        JSON.stringify({
          type: "room.approval_resolve",
          spaceId: "space-s2z",
          approvalId,
          decision: "allow",
        }),
      );
      const resolved = await clientB.waitFor(
        (f) => f.type === "room.approval_resolved",
      );
      expect((resolved.approval as { status: string; decision: string }).status).toBe(
        "resolved",
      );
      expect(
        (resolved.approval as { status: string; decision: string }).decision,
      ).toBe("allow");
      clientB.close();
    } finally {
      await gatewayB.stop();
    }
  });

  test("enforces 16-PTY cap (HTTP 429 & WS 4429) and replays scrollback exactly once on reattach", async () => {
    const dir = makeTempDir("harness-pty-cap-");
    const ptyHost = new PtyHost({ maxPtys: 16 });
    const gateway = new GatewayServer({
      port: 0,
      daemonToken: "pty-cap-tok",
      uiCapabilityToken: "pty-ui-cap",
      ptyHost,
      workspaceDir: dir,
    });
    const { url } = await gateway.start();
    const wsUrl = `${url.replace(/^http/, "ws")}/ws`;
    const headers = {
      Authorization: "Bearer pty-cap-tok",
      "x-harness-ui-cap": "pty-ui-cap",
      "content-type": "application/json",
    };

    try {
      const ptyIds: string[] = [];
      for (let i = 0; i < 16; i += 1) {
        const res = await fetch(`${url}/api/pty`, {
          method: "POST",
          headers,
          body: JSON.stringify({ shell: "/bin/sh" }),
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as { session: { id: string } };
        ptyIds.push(body.session.id);
      }

      // Write to PTY #0 via WS so scrollback captures a unique marker, then detach
      const ptyBaseWs = `${wsUrl.replace(/\/ws$/, "")}/ws/pty`;
      const c1 = await connectTestWs(`${ptyBaseWs}?id=${ptyIds[0]}`, [
        "harness-v1",
        "bearer.pty-cap-tok",
      ]);
      await c1.waitFor((f) => f.type === "ready");
      c1.ws.send(
        JSON.stringify({
          type: "input",
          data: "echo SCROLLBACK_1X_MARKER\n",
        }),
      );
      await c1.waitFor(
        (f) =>
          f.type === "output" &&
          typeof f.data === "string" &&
          f.data.includes("SCROLLBACK_1X_MARKER"),
      );
      c1.close();
      await c1.closed;

      // Reattach and confirm scrollback arrives in `scrollback` exactly 1x and NOT duplicated in `output`
      const c2 = await connectTestWs(`${ptyBaseWs}?id=${ptyIds[0]}`, [
        "harness-v1",
        "bearer.pty-cap-tok",
      ]);
      const scrollFrame = await c2.waitFor((f) => f.type === "scrollback");
      const scrollText = String(scrollFrame.data ?? "");
      const markerMatches = scrollText.match(/SCROLLBACK_1X_MARKER/g) ?? [];
      expect(markerMatches.length).toBeGreaterThanOrEqual(1);
      // Confirm no extra output frame duplicates the marker after scrollback
      let extraOutputWithMarker = false;
      await Promise.race([
        c2
          .waitFor(
            (f) =>
              f.type === "output" &&
              typeof f.data === "string" &&
              f.data.includes("SCROLLBACK_1X_MARKER"),
            150,
          )
          .then(() => {
            extraOutputWithMarker = true;
          })
          .catch(() => {}),
        new Promise((r) => setTimeout(r, 180)),
      ]);
      expect(extraOutputWithMarker).toBe(false);
      c2.close();

      // 17th PTY via HTTP -> 429 PTY_LIMIT_EXCEEDED
      const res17 = await fetch(`${url}/api/pty`, {
        method: "POST",
        headers,
        body: JSON.stringify({ shell: "/bin/sh" }),
      });
      expect(res17.status).toBe(429);
      const body17 = (await res17.json()) as { code: string };
      expect(body17.code).toBe("PTY_LIMIT_EXCEEDED");

      // 17th PTY via WS auto-create (no ?id=) -> error + WS close code 4429
      const c17 = await connectTestWs(ptyBaseWs, [
        "harness-v1",
        "bearer.pty-cap-tok",
      ]);
      const errFrame = await c17.waitFor((f) => f.type === "error");
      expect(errFrame.code).toBe("PTY_LIMIT_EXCEEDED");
      const closeInfo = await c17.closed;
      expect(closeInfo.code).toBe(4429);
    } finally {
      ptyHost.disposeAll();
      await gateway.stop();
    }
  });

  test("GatewayServer restart hydrates EventBus.hydrateSeq across >500 sessions and stop() awaits pending async appendEventLog writes", async () => {
    const dir = makeTempDir("harness-gw-seq-500-");
    const store = new SqliteStore(join(dir, "state.sqlite"));

    for (let i = 1; i <= 505; i += 1) {
      const sid = `sess-${i}`;
      store.createSession({ id: sid, channel: "web" });
      for (const seq of [1, 2, 3]) {
        store.appendEventLogV2(
          sid,
          seq,
          {
            v: 2,
            seq,
            type: "turn.started",
            sessionId: sid,
            turnId: `t-${seq}`,
            channel: "web",
            timestamp: 1000 + seq,
          },
          1000 + seq,
        );
      }
    }

    const bus1 = new EventBus();
    const gw1 = new GatewayServer({ port: 0, store, eventBus: bus1 });
    const { url } = await gw1.start();
    try {
      // Connect WS to session 1 and session 505 to trigger hydrateSessionSeq on cold boot
      const wsUrl = `${url.replace(/^http/, "ws")}/ws`;
      const c1 = await connectTestWs(`${wsUrl}?sessionId=sess-1&sinceSeq=2`);
      await c1.waitFor((f) => f.type === "event" && f.seq === 3);
      const c505 = await connectTestWs(`${wsUrl}?sessionId=sess-505&sinceSeq=2`);
      await c505.waitFor((f) => f.type === "event" && f.seq === 3);

      const e1 = bus1.emit({
        v: 2,
        type: "turn.completed",
        sessionId: "sess-1",
        turnId: "t-next",
        status: "completed",
        timestamp: Date.now(),
      });
      const e505 = bus1.emit({
        v: 2,
        type: "turn.completed",
        sessionId: "sess-505",
        turnId: "t-next",
        status: "completed",
        timestamp: Date.now(),
      });
      expect(e1.seq).toBe(4);
      expect(e505.seq).toBe(4);

      c1.close();
      c505.close();
    } finally {
      await gw1.stop();
      store.close();
    }

    // Verify GatewayServer.stop() awaits in-flight async storageAdapter.appendEventLog writes
    const shared = createSharedCloudMocks();
    const baseAdapter = new CloudStorageAdapter(shared);
    let appendCompleted = false;
    const slowAdapter = new Proxy(baseAdapter, {
      get(target, prop, receiver) {
        if (prop === "appendEventLog") {
          return async (...args: Parameters<CloudStorageAdapter["appendEventLog"]>) => {
            await Bun.sleep(45);
            const res = await target.appendEventLog(...args);
            appendCompleted = true;
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const bus2 = new EventBus();
    const gw2 = new GatewayServer({ port: 0, eventBus: bus2, storageAdapter: slowAdapter });
    await gw2.start();
    bus2.emit({
      v: 2,
      seq: 1,
      type: "turn.completed",
      sessionId: "sess-flush",
      turnId: "t-flush",
      status: "completed",
      timestamp: Date.now(),
    });
    await gw2.stop();
    expect(appendCompleted).toBe(true);
  });
});

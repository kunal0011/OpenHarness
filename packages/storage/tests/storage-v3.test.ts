import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  CheckpointManager,
  clearGcpMetadataTokenCache,
  fetchGcpMetadataAccessToken,
  FileHistory,
  JsonlTree,
  LocalSqliteStorageAdapter,
  RestFirestoreClient,
  RestGcsBucket,
  ShadowGit,
  SqliteStore,
} from "../src/index";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("E01/E04: Crash-resilient JsonlTree", () => {
  test("recovers crash-truncated tail without throwing and preserves valid historical prefix bytes", () => {
    const dir = makeTempDir("harness-jsonl-recover-");
    const file = join(dir, "transcript.jsonl");
    const warnings: string[] = [];
    const tree = new JsonlTree(file, {
      onWarning: (msg) => warnings.push(msg),
    });

    const e1 = tree.appendEntry(null, { type: "message", role: "user", text: "first" });
    const e2 = tree.appendEntry(e1.id, { type: "message", role: "assistant", text: "second" });
    const validBytesBeforeCrash = readFileSync(file);

    // Simulate power loss mid-write with truncated trailing JSON
    appendFileSync(file, '{"id":"broken","type":"message",', "utf8");

    const recoveredTree = new JsonlTree(file, {
      onWarning: (msg) => warnings.push(msg),
    });

    expect(recoveredTree.listEntries().map((e) => e.id)).toEqual([e1.id, e2.id]);
    expect(recoveredTree.getRecoveryStats().recoveredTruncatedTailBytes).toBeGreaterThan(0);
    expect(warnings.some((w) => w.includes("truncated"))).toBe(true);

    // Valid historical prefix must remain byte-identical
    const repairedBytes = readFileSync(file);
    expect(Buffer.compare(repairedBytes, validBytesBeforeCrash)).toBe(0);
  });

  test("quarantines corrupt mid-file lines without bricking valid entries", () => {
    const dir = makeTempDir("harness-jsonl-mid-");
    const file = join(dir, "transcript.jsonl");

    const tree = new JsonlTree(file);
    const e1 = tree.appendEntry(null, { type: "message", text: "ok-1" });
    appendFileSync(file, "{corrupt middle line\n", "utf8");
    const e2 = {
      id: "e-after",
      parentId: e1.id,
      timestamp: Date.now(),
      data: { type: "message", text: "ok-2" },
    };
    appendFileSync(file, `${JSON.stringify(e2)}\n`, "utf8");

    const reloaded = new JsonlTree(file);
    expect(reloaded.listEntries().map((e) => e.id)).toEqual([e1.id, "e-after"]);
    expect(reloaded.getRecoveryStats().quarantinedLines).toHaveLength(1);
    expect(reloaded.getRecoveryStats().quarantinedLines[0]!.lineNumber).toBe(2);
  });

  test("serializes 100 concurrent appendEntryAsync calls in strict arrival order with valid framing", async () => {
    const dir = makeTempDir("harness-jsonl-stress-");
    const file = join(dir, "stress.jsonl");
    const tree = new JsonlTree(file, { deferLoad: true });
    await tree.initAsync();

    const root = await tree.appendEntryAsync(null, { seq: 0 });
    const promises = Array.from({ length: 100 }, (_, i) =>
      tree.appendEntryAsync(root.id, { seq: i + 1 }),
    );
    const results = await Promise.all(promises);
    expect(results).toHaveLength(100);

    const fresh = new JsonlTree(file);
    const loaded = fresh.listEntries();
    expect(loaded).toHaveLength(101);
    expect(loaded.slice(1).map((e) => e.data.seq)).toEqual(
      Array.from({ length: 100 }, (_, i) => i + 1),
    );
  });

  test("supports turn_item entries and reconcileInterruptedTurns()", () => {
    const dir = makeTempDir("harness-jsonl-reconcile-");
    const file = join(dir, "reconcile.jsonl");
    const tree = new JsonlTree(file);

    const m1 = tree.appendTurnMarker(null, {
      turnId: "turn-crashed",
      status: "in_progress",
    });
    tree.appendTurnItem(m1.id, {
      id: "item-1",
      turnId: "turn-crashed",
      ordinal: 0,
      stepIndex: 0,
      kind: "user_message",
      origin: "prompt",
      text: "Hello",
      status: "completed",
      startedAt: 100,
      endedAt: 100,
    });

    const reconciled = tree.reconcileInterruptedTurns();
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]!.data).toMatchObject({
      type: "turn_marker",
      turnId: "turn-crashed",
      status: "interrupted",
      reason: "daemon_crash_recovery",
    });

    // Running reconcile again is idempotent
    expect(tree.reconcileInterruptedTurns()).toHaveLength(0);
  });
});

describe("E01: Scoped ShadowGit without cross-workspace bleed", () => {
  test("explicit workspace per call isolates undo, redo, diffBetween, and checkoutSnapshot", async () => {
    const root = makeTempDir("harness-shadow-scoped-");
    const wsA = join(root, "ws-a");
    const wsB = join(root, "ws-b");
    const baseSnapshotsDir = join(root, "snapshots");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const shadow = new ShadowGit({ baseSnapshotsDir, workspaceDir: wsA });

    writeFileSync(join(wsA, "a.txt"), "A1\n");
    const a1 = await shadow.captureSnapshot(wsA, "a1");
    writeFileSync(join(wsA, "a.txt"), "A2\n");
    const a2 = await shadow.captureSnapshot(wsA, "a2");

    writeFileSync(join(wsB, "b.txt"), "B1\n");
    const b1 = await shadow.captureSnapshot(wsB, "b1");
    writeFileSync(join(wsB, "b.txt"), "B2\n");
    const b2 = await shadow.captureSnapshot(wsB, "b2");

    // Calling captureSnapshot(wsB) must NOT clobber wsA's default or explicit operations
    const diffA = await shadow.diffBetween(a1.commitHash, a2.commitHash, wsA);
    const diffB = await shadow.diffBetween(b1.commitHash, b2.commitHash, wsB);
    expect(diffA.filesChanged).toEqual(["a.txt"]);
    expect(diffB.filesChanged).toEqual(["b.txt"]);

    const undoB = await shadow.undo(wsB);
    expect(undoB.ok).toBe(true);
    expect(readFileSync(join(wsB, "b.txt"), "utf8")).toBe("B1\n");
    expect(readFileSync(join(wsA, "a.txt"), "utf8")).toBe("A2\n");
  });
});

describe("E04/E06: SqliteStore v3 tables & LocalSqliteStorageAdapter replay queries", () => {
  test("persists event_replay_log seq queries, pruning, tasks, checkpoint_redo_stack, session_worktrees, and cron_jobs", async () => {
    const store = new SqliteStore(":memory:");
    const adapter = new LocalSqliteStorageAdapter(store);

    try {
      // 1. event_replay_log v2 seq queries + pruning
      await adapter.appendEventLogV2("s1", 1, { type: "turn.started" }, 1000);
      await adapter.appendEventLogV2("s1", 2, { type: "item.started" }, 2000);
      await adapter.appendEventLogV2("s1", 3, { type: "turn.completed" }, 3000);

      expect(await adapter.getMaxEventSeq("s1")).toBe(3);
      expect(await adapter.getMinEventSeq("s1")).toBe(1);

      const since1 = await adapter.listEventsSinceSeq("s1", 1);
      expect(since1.map((e) => e.seq)).toEqual([2, 3]);

      const pruned = await adapter.pruneEventLog({
        sessionId: "s1",
        maxPerSession: 2,
      });
      expect(pruned).toBe(1);
      expect(await adapter.getMinEventSeq("s1")).toBe(2);

      // 2. tasks CRUD
      await adapter.upsertTask({
        id: "t-1",
        kind: "bash",
        sessionId: "s1",
        title: "build",
        command: "bun run build",
        status: "running",
        pid: 1234,
        pgid: 1234,
        tty: false,
        outputPath: "/tmp/t-1.log",
        bytesWritten: 42,
        startedAt: 1000,
      });
      expect((await adapter.getTask("t-1"))?.title).toBe("build");
      expect(await adapter.listTasks({ sessionId: "s1", status: "running" })).toHaveLength(1);

      // 3. checkpoint_redo_stack persists across CheckpointManager instances
      const dir = makeTempDir("harness-cp-redo-");
      const tree = new JsonlTree(join(dir, "t.jsonl"));
      const e1 = tree.appendEntry(null, { type: "message", role: "user", message: { role: "user", content: "m1" } });
      const e2 = tree.appendEntry(e1.id, { type: "message", role: "user", message: { role: "user", content: "m2" } });
      store.createSession({ id: "s-cp", headEntryId: e2.id });

      const cpMgr1 = new CheckpointManager({ store, tree });
      const cp1 = await cpMgr1.createCheckpoint({
        sessionId: "s-cp",
        entryId: e1.id,
        promptPreview: "m1",
      });
      await cpMgr1.rewind("s-cp", cp1.id, "conversation");
      expect(store.getCheckpointRedoDepth("s-cp")).toBe(1);

      // Brand-new CheckpointManager instance (simulating daemon restart) can still redo!
      const cpMgr2 = new CheckpointManager({ store, tree });
      const redone = await cpMgr2.redoRewind("s-cp", "conversation");
      expect(redone.ok).toBe(true);
      expect(store.getCheckpointRedoDepth("s-cp")).toBe(0);

      // 4. session_worktrees CRUD
      const wt = store.upsertSessionWorktree({
        sessionId: "s-wt",
        worktreePath: "/tmp/wt-1",
        branchName: "harness/wt-1",
        baseBranch: "main",
        repoRoot: "/tmp/repo",
      });
      expect(wt.status).toBe("active");
      expect(store.getSessionWorktree("s-wt")?.worktreePath).toBe("/tmp/wt-1");
      expect(store.listSessionWorktrees("active")).toHaveLength(1);
      expect(store.deleteSessionWorktree("s-wt")).toBe(true);

      // 5. cron_jobs CRUD
      const job = store.upsertCronJob({
        name: "nightly-tests",
        schedule: "0 2 * * *",
        prompt: "Run full test suite",
        workspaceDir: "/tmp/repo",
      });
      expect(job.enabled).toBe(true);
      expect(store.getCronJob(job.id)?.name).toBe("nightly-tests");
      expect(store.listCronJobs(true)).toHaveLength(1);
      expect(store.deleteCronJob(job.id)).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("E13-S01 & E14-S07: FileHistory Non-Destructive Rewind & GCP REST Clients", () => {
  test("FileHistory + CheckpointManager rewind reverts only agent-touched files, keeps untracked user files intact, invalidates FileTime, and persists Redo across restarts", async () => {
    const dir = makeTempDir("harness-fh-rewind-");
    const ws = join(dir, "workspace");
    const srcDir = join(ws, "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "a.ts"), "export const a = 1;\n", "utf8");
    // Untracked user scratch file MUST NEVER be deleted on rewind!
    writeFileSync(join(ws, "user-notes.txt"), "my precious scratch notes\n", "utf8");

    const dbPath = join(dir, "harness.sqlite");
    const historyDir = join(dir, "file-history");
    const store = new SqliteStore(dbPath);
    try {
      store.createSession({ id: "sess-fh", workspaceDir: ws });
      const fileHistory = new FileHistory({ baseDir: historyDir });
      const invalidated: Array<{ sessionId: string; paths: readonly string[] }> = [];

      const cpMgr1 = new CheckpointManager({
        store,
        fileHistory,
        invalidateFileTime: (sessionId, paths) => {
          invalidated.push({ sessionId, paths });
        },
      });

      // Baseline checkpoint before agent edits
      const cp0 = await cpMgr1.createCheckpoint({
        sessionId: "sess-fh",
        entryId: "entry-0",
        promptPreview: "Baseline before edits",
      });

      // Turn 1: record pre-edit backup of existing src/a.ts and non-existent src/b.ts
      await fileHistory.recordBeforeEdit("sess-fh", join(srcDir, "a.ts"));
      await fileHistory.recordBeforeEdit("sess-fh", join(srcDir, "b.ts"));
      writeFileSync(join(srcDir, "a.ts"), "export const a = 2;\n", "utf8");
      writeFileSync(join(srcDir, "b.ts"), "export const b = 99;\n", "utf8");

      const cp1 = await cpMgr1.createCheckpoint({
        sessionId: "sess-fh",
        entryId: "entry-1",
        promptPreview: "Edit a.ts and create b.ts",
      });
      expect(cp1.filesChanged.length).toBeGreaterThanOrEqual(2);

      // Rewind to cp0 (reverts cp1's agent-touched files via FileHistory!)
      const rewound = await cpMgr1.rewind("sess-fh", cp0.id, "both");
      expect(rewound.ok).toBe(true);
      expect(readFileSync(join(srcDir, "a.ts"), "utf8")).toBe("export const a = 1;\n");
      expect(existsSync(join(srcDir, "b.ts"))).toBe(false);
      // Untracked user file 100% untouched!
      expect(readFileSync(join(ws, "user-notes.txt"), "utf8")).toBe(
        "my precious scratch notes\n",
      );
      expect(invalidated.length).toBeGreaterThanOrEqual(1);
      expect(invalidated[0]?.sessionId).toBe("sess-fh");

      // Simulate daemon restart: brand new CheckpointManager against the same SQLite DB & FileHistory
      const cpMgr2 = new CheckpointManager({
        store,
        fileHistory: new FileHistory({ baseDir: historyDir }),
      });
      expect(store.getCheckpointRedoDepth("sess-fh")).toBe(1);
      const redone = await cpMgr2.redoRewind("sess-fh", "both");
      expect(redone.ok).toBe(true);
      expect(readFileSync(join(srcDir, "a.ts"), "utf8")).toBe("export const a = 2;\n");
      expect(readFileSync(join(srcDir, "b.ts"), "utf8")).toBe("export const b = 99;\n");
      expect(readFileSync(join(ws, "user-notes.txt"), "utf8")).toBe(
        "my precious scratch notes\n",
      );
    } finally {
      store.close();
    }
  });

  test("RestFirestoreClient & RestGcsBucket roundtrip structured JSON and binary objects via REST", async () => {
    const firestoreDocs = new Map<string, Record<string, unknown>>();
    const gcsObjects = new Map<string, Uint8Array>();

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("firestore.googleapis.com")) {
        if (url.includes(":runQuery") && method === "POST") {
          const rows = Array.from(firestoreDocs.values()).map((doc) => ({ document: doc }));
          return new Response(JSON.stringify(rows), { status: 200 });
        }
        const marker = "/documents/";
        const idx = url.indexOf(marker);
        const docPath = url.slice(idx + marker.length).split("?")[0]!;
        if (method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          firestoreDocs.set(docPath, {
            name: `projects/demo/databases/(default)/documents/${docPath}`,
            fields: body.fields ?? {},
          });
          return new Response(JSON.stringify(firestoreDocs.get(docPath)), { status: 200 });
        }
        if (method === "GET") {
          const exact = firestoreDocs.get(docPath);
          if (exact) {
            return new Response(JSON.stringify(exact), { status: 200 });
          }
          return new Response("Not Found", { status: 404 });
        }
        if (method === "DELETE") {
          firestoreDocs.delete(docPath);
          return new Response("{}", { status: 200 });
        }
      }

      if (url.includes("storage.googleapis.com")) {
        if (url.includes("/upload/storage/v1/b/")) {
          const parsed = new URL(url);
          const name = parsed.searchParams.get("name")!;
          const raw = init?.body;
          const bytes =
            raw instanceof Uint8Array
              ? raw
              : Buffer.from(String(raw ?? ""), "utf8");
          gcsObjects.set(name, bytes);
          return new Response(JSON.stringify({ name }), { status: 200 });
        }
        const parsed = new URL(url);
        if (method === "GET" && parsed.pathname.endsWith("/o")) {
          const prefix = parsed.searchParams.get("prefix") ?? "";
          const items = Array.from(gcsObjects.entries())
            .filter(([k]) => k.startsWith(prefix))
            .map(([name, buf]) => ({ name, size: String(buf.byteLength) }));
          return new Response(JSON.stringify({ items }), { status: 200 });
        }
        const match = url.match(/\/o\/([^?]+)/);
        const name = match ? decodeURIComponent(match[1]!) : "";
        if (method === "GET") {
          const buf = gcsObjects.get(name);
          if (!buf) return new Response("Not Found", { status: 404 });
          return new Response(new Uint8Array(buf), { status: 200 });
        }
        if (method === "DELETE") {
          const existed = gcsObjects.delete(name);
          return new Response(null, { status: existed ? 204 : 404 });
        }
      }

      return new Response("Unhandled", { status: 500 });
    }) as unknown as typeof fetch;

    const fsClient = new RestFirestoreClient({
      projectId: "demo",
      getAccessToken: () => "test-token",
      fetchFn: mockFetch,
    });
    await fsClient.setDoc("sessions", "s1", {
      title: "Cloud Thread",
      steps: 3,
      active: true,
      nested: { tags: ["a", "b"] },
    });
    const loaded = await fsClient.getDoc("sessions", "s1");
    expect(loaded).toEqual({
      title: "Cloud Thread",
      steps: 3,
      active: true,
      nested: { tags: ["a", "b"] },
    });
    const queried = await fsClient.queryCollection("sessions");
    expect(queried).toHaveLength(1);
    await fsClient.deleteDoc("sessions", "s1");
    expect(await fsClient.getDoc("sessions", "s1")).toBeNull();

    const gcs = new RestGcsBucket({
      bucketName: "harness-blobs",
      getAccessToken: () => "test-token",
      fetchFn: mockFetch,
    });
    await gcs.uploadObject("logs/s1.jsonl", Buffer.from("hello-gcs\n", "utf8"));
    const listed = await gcs.listObjects("logs/");
    expect(listed.map((o) => o.key)).toEqual(["logs/s1.jsonl"]);
    const dl = await gcs.downloadObject("logs/s1.jsonl");
    expect(Buffer.from(dl ?? []).toString("utf8")).toBe("hello-gcs\n");
    expect(await gcs.deleteObject("logs/s1.jsonl")).toBe(true);
    expect(await gcs.downloadObject("logs/s1.jsonl")).toBeNull();
  });
});

describe("V4-E04-S02 & V4-E04-S03: SqliteStore UNIQUE(session_id, seq), cascade deleteSession, redo txn & locks", () => {
  test("enforces UNIQUE(session_id, seq) on event_replay_log and cleans all child tables on deleteSession()", () => {
    const store = new SqliteStore(":memory:");
    try {
      store.createSession({ id: "sess-del", title: "To delete" });
      store.indexMessage({
        sessionId: "sess-del",
        entryId: "e-1",
        role: "user",
        content: "uniqueDeleteSearchToken",
      });
      store.insertCheckpoint({
        id: "cp-del",
        sessionId: "sess-del",
        entryId: "e-1",
        promptPreview: "hi",
      });
      store.pushCheckpointRedo("sess-del", {
        headEntryId: "e-1",
        workspaceCommitHash: null,
        checkpointId: "cp-del",
      });
      store.upsertPermissionGrant({
        id: "pg-del",
        sessionId: "sess-del",
        toolPattern: "bash",
        scope: "allow_session",
        decision: "allow",
      });
      store.upsertTask({
        id: "t-del",
        kind: "bash",
        sessionId: "sess-del",
        title: "run",
        status: "running",
        tty: false,
        outputPath: "/tmp/out.log",
        bytesWritten: 0,
        startedAt: 100,
      });
      store.upsertSessionWorktree({
        sessionId: "sess-del",
        worktreePath: "/tmp/wt-del",
        branchName: "b-del",
        repoRoot: "/tmp/repo",
      });
      store.appendEventLogV2("sess-del", 1, { type: "turn.started" }, 100);

      // Duplicate (session_id, seq) must fail with UNIQUE constraint
      expect(() =>
        store.appendEventLogV2("sess-del", 1, { type: "duplicate" }, 101),
      ).toThrow();

      // Separate session can use seq = 1 independently
      store.appendEventLogV2("sess-other", 1, { type: "turn.started" }, 102);

      // Delete sess-del and verify ALL 7 child tables are cleaned up
      expect(store.deleteSession("sess-del")).toBe(true);
      expect(store.getSession("sess-del")).toBeNull();
      expect(store.sessionSearch("uniqueDeleteSearchToken", { sessionId: "sess-del" })).toEqual([]);
      expect(store.listCheckpoints("sess-del")).toEqual([]);
      expect(store.getCheckpointRedoDepth("sess-del")).toBe(0);
      expect(store.listPermissionGrants({ sessionId: "sess-del" })).toEqual([]);
      expect(store.listTasks({ sessionId: "sess-del" })).toEqual([]);
      expect(store.listEventsSinceSeq("sess-del", 0)).toEqual([]);
      expect(store.getSessionWorktree("sess-del")).toBeNull();

      // Unrelated session untouched
      expect(store.listEventsSinceSeq("sess-other", 0)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("popCheckpointRedo is LIFO & transactional, and distributed/cron locks respect ownership and TTL", () => {
    const store = new SqliteStore(":memory:");
    try {
      store.pushCheckpointRedo("s-redo", {
        headEntryId: "h1",
        workspaceCommitHash: "c1",
        checkpointId: "cp1",
      });
      store.pushCheckpointRedo("s-redo", {
        headEntryId: "h2",
        workspaceCommitHash: "c2",
        checkpointId: "cp2",
      });
      expect(store.popCheckpointRedo("s-redo")?.checkpointId).toBe("cp2");
      expect(store.popCheckpointRedo("s-redo")?.checkpointId).toBe("cp1");
      expect(store.popCheckpointRedo("s-redo")).toBeNull();

      expect(store.tryAcquireCronLock("nightly", "pod-1", 5_000, 1000)).toBe(true);
      expect(store.tryAcquireCronLock("nightly", "pod-2", 5_000, 2000)).toBe(false);
      // Same owner can renew
      expect(store.tryAcquireCronLock("nightly", "pod-1", 5_000, 3000)).toBe(true);
      // Expired lease can be claimed by pod-2
      expect(store.tryAcquireCronLock("nightly", "pod-2", 5_000, 9000)).toBe(true);
      expect(store.releaseDistributedLock("cron:nightly", "pod-1")).toBe(false);
      expect(store.releaseDistributedLock("cron:nightly", "pod-2")).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("V4-E04-S04: Storage Client, Tree & History Hardening", () => {
  test("fetchGcpMetadataAccessToken caches tokens with 60s refresh buffer, deduplicates concurrent fetches, and passes AbortSignal timeout", async () => {
    clearGcpMetadataTokenCache();
    const prevEnvToken = process.env.GCP_ACCESS_TOKEN;
    delete process.env.GCP_ACCESS_TOKEN;

    try {
      let nowMs = 1_000_000;
      let fetchCalls = 0;
      const seenSignals: Array<AbortSignal | undefined> = [];
      const seenHeaders: Array<Record<string, string>> = [];

      const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        fetchCalls += 1;
        seenSignals.push(init?.signal ?? undefined);
        seenHeaders.push((init?.headers as Record<string, string>) ?? {});
        await new Promise((r) => setTimeout(r, 5));
        return new Response(
          JSON.stringify({
            access_token: `tok-${fetchCalls}`,
            expires_in: 120,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      // Concurrent initial calls share one metadata HTTP fetch
      const [t1, t2] = await Promise.all([
        fetchGcpMetadataAccessToken(mockFetch, { now: () => nowMs }),
        fetchGcpMetadataAccessToken(mockFetch, { now: () => nowMs }),
      ]);
      expect(t1).toBe("tok-1");
      expect(t2).toBe("tok-1");
      expect(fetchCalls).toBe(1);
      expect(seenHeaders[0]?.["Metadata-Flavor"]).toBe("Google");
      expect(seenSignals[0]).toBeInstanceOf(AbortSignal);

      // Still valid outside 60s refresh buffer (expiresAt = 1_120_000, buffer = 60_000 -> valid until 1_060_000)
      nowMs = 1_059_000;
      const t3 = await fetchGcpMetadataAccessToken(mockFetch, { now: () => nowMs });
      expect(t3).toBe("tok-1");
      expect(fetchCalls).toBe(1);

      // Inside 60s refresh buffer -> triggers refresh
      nowMs = 1_060_000;
      const t4 = await fetchGcpMetadataAccessToken(mockFetch, { now: () => nowMs });
      expect(t4).toBe("tok-2");
      expect(fetchCalls).toBe(2);
    } finally {
      if (prevEnvToken !== undefined) {
        process.env.GCP_ACCESS_TOKEN = prevEnvToken;
      }
      clearGcpMetadataTokenCache();
    }
  });

  test("RestFirestoreClient.runTransaction retries HTTP 409 ABORTED with exponential jittered backoff and rolls back failed attempts", async () => {
    let beginCount = 0;
    let commitCount = 0;
    const rollbacks: string[] = [];
    const delays: number[] = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes(":beginTransaction")) {
        beginCount += 1;
        return new Response(JSON.stringify({ transaction: `tx-${beginCount}` }), {
          status: 200,
        });
      }
      if (url.includes(":commit")) {
        commitCount += 1;
        if (commitCount <= 3) {
          return new Response(
            JSON.stringify({ error: { code: 409, status: "ABORTED", message: "Contention" } }),
            { status: 409 },
          );
        }
        return new Response(JSON.stringify({ writeResults: [{}] }), { status: 200 });
      }
      if (url.includes(":rollback")) {
        rollbacks.push(String(body.transaction));
        return new Response("{}", { status: 200 });
      }
      if (url.includes("/documents/")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response("Unhandled", { status: 500 });
    }) as unknown as typeof fetch;

    const client = new RestFirestoreClient({
      projectId: "demo",
      getAccessToken: () => "tok",
      fetchFn: mockFetch,
      transactionMaxRetries: 4,
      transactionBaseDelayMs: 10,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    });

    const result = await client.runTransaction(async (tx) => {
      await tx.get("counters", "c1");
      await tx.set("counters", "c1", { count: 1 });
      return "committed-ok";
    });

    expect(result).toBe("committed-ok");
    expect(beginCount).toBe(4);
    expect(commitCount).toBe(4);
    expect(rollbacks).toEqual(["tx-1", "tx-2", "tx-3"]);
    expect(delays).toHaveLength(3);
    expect(delays[0]).toBeGreaterThanOrEqual(5);
    expect(delays[1]).toBeGreaterThanOrEqual(10);
    expect(delays[2]).toBeGreaterThanOrEqual(20);

    // Exhausting retries throws and non-409 domain error does NOT retry
    let failAttempts = 0;
    const always409Client = new RestFirestoreClient({
      projectId: "demo",
      getAccessToken: () => "tok",
      transactionMaxRetries: 3,
      transactionBaseDelayMs: 5,
      sleepFn: async () => {},
      fetchFn: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes(":beginTransaction")) {
          failAttempts += 1;
          return new Response(JSON.stringify({ transaction: `tx-f-${failAttempts}` }), { status: 200 });
        }
        if (url.includes(":commit")) {
          return new Response(JSON.stringify({ error: { code: 409, status: "ABORTED" } }), { status: 409 });
        }
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });

    await expect(
      always409Client.runTransaction(async (tx) => {
        await tx.set("a", "b", { ok: true });
      }),
    ).rejects.toThrow(/aborted/i);
    expect(failAttempts).toBe(4);

    let domainAttempts = 0;
    await expect(
      client.runTransaction(async () => {
        domainAttempts += 1;
        throw new Error("domain conflict");
      }),
    ).rejects.toThrow("domain conflict");
    expect(domainAttempts).toBe(1);
  });

  test("RestGcsBucket.listObjects paginates >1000 objects via nextPageToken and uploadObject preserves options.metadata", async () => {
    const pages: Record<string, { items: Array<{ name: string; size: string }>; nextPageToken?: string }> = {
      "": {
        items: Array.from({ length: 600 }, (_, i) => ({
          name: `artifacts/item-${String(i).padStart(4, "0")}.txt`,
          size: "10",
        })),
        nextPageToken: "page-2",
      },
      "page-2": {
        items: Array.from({ length: 500 }, (_, i) => ({
          name: `artifacts/item-${String(600 + i).padStart(4, "0")}.txt`,
          size: "10",
        })),
        nextPageToken: "page-3",
      },
      "page-3": {
        items: Array.from({ length: 150 }, (_, i) => ({
          name: `artifacts/item-${String(1100 + i).padStart(4, "0")}.txt`,
          size: "10",
        })),
      },
    };

    let capturedUploadUrl = "";
    let capturedUploadContentType = "";
    let capturedUploadBody = "";

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (url.includes("/upload/storage/v1/b/")) {
        capturedUploadUrl = url;
        capturedUploadContentType =
          (init?.headers as Record<string, string>)?.["Content-Type"] ?? "";
        capturedUploadBody = Buffer.from(init?.body as Uint8Array).toString("utf8");
        return new Response(JSON.stringify({ name: "docs/spec.txt" }), { status: 200 });
      }
      if ((init?.method ?? "GET") === "GET" && parsed.pathname.endsWith("/o")) {
        const pt = parsed.searchParams.get("pageToken") ?? "";
        const page = pages[pt] ?? { items: [] };
        return new Response(JSON.stringify(page), { status: 200 });
      }
      return new Response("Unhandled", { status: 500 });
    }) as unknown as typeof fetch;

    const gcs = new RestGcsBucket({
      bucketName: "my-bucket",
      getAccessToken: () => "tok",
      fetchFn: mockFetch,
    });

    const listed = await gcs.listObjects("artifacts/");
    expect(listed).toHaveLength(1250);
    expect(listed[0]?.key).toBe("artifacts/item-0000.txt");
    expect(listed[1249]?.key).toBe("artifacts/item-1249.txt");

    await gcs.uploadObject("docs/spec.txt", "artifact-body", {
      contentType: "text/plain; charset=utf-8",
      metadata: { spaceId: "space-42", etag: "etag-9" },
    });
    expect(capturedUploadUrl).toContain("uploadType=multipart");
    expect(capturedUploadContentType).toContain("multipart/related; boundary=");
    expect(capturedUploadBody).toContain('"spaceId":"space-42"');
    expect(capturedUploadBody).toContain('"etag":"etag-9"');
    expect(capturedUploadBody).toContain("artifact-body");
  });

  test("JsonlTree defaults to deferLoad: true without blocking constructor read and unifies mixed sync/async writes on enqueuePathWrite", async () => {
    const dir = makeTempDir("harness-jsonl-defer-");
    const file = join(dir, "deferred.jsonl");

    // Pre-populate file with a valid entry + truncated crash tail
    const validEntry = {
      id: "pre-1",
      parentId: null,
      timestamp: 1000,
      data: { type: "turn_marker", turnId: "t-open", status: "in_progress" },
    };
    writeFileSync(file, `${JSON.stringify(validEntry)}\n{"id":"corrupt-tail`, "utf8");

    // Construction defaults to deferLoad: true -> file is NOT read or truncated in constructor
    const tree = new JsonlTree(file);
    expect(tree.isLoaded()).toBe(false);
    expect(readFileSync(file, "utf8")).toContain('{"id":"corrupt-tail');

    // initAsync() loads and repairs truncated tail asynchronously
    await tree.initAsync();
    expect(tree.isLoaded()).toBe(true);
    expect(tree.listEntries().map((e) => e.id)).toEqual(["pre-1"]);
    expect(tree.getRecoveryStats().recoveredTruncatedTailBytes).toBeGreaterThan(0);

    // Interleave async and sync appends while async queue is active
    const p1 = tree.appendEntryAsync("pre-1", { step: "async-1" });
    const syncNode = tree.appendEntry("pre-1", { step: "sync-during-async" });
    const p2 = tree.appendEntryAsync(syncNode.id, { step: "async-2" });
    const reconciled = await tree.reconcileInterruptedTurnsAsync();
    await Promise.all([p1, p2]);
    await tree.flush();

    expect(reconciled).toHaveLength(1);
    const reloaded = new JsonlTree(file);
    await reloaded.initAsync();
    const all = reloaded.listEntries();
    expect(all.map((e) => e.data.step ?? e.data.status)).toEqual([
      "in_progress",
      "async-1",
      "sync-during-async",
      "async-2",
      "interrupted",
    ]);
  });

  test("FileHistory deduplicates identical blobs by <sha256> and enforces retention/eviction caps safely", async () => {
    const dir = makeTempDir("harness-fh-dedup-");
    const ws = join(dir, "ws");
    const historyDir = join(dir, "history");
    mkdirSync(ws, { recursive: true });

    const fh = new FileHistory({
      baseDir: historyDir,
      maxRecordsPerSession: 2,
    });

    const f1 = join(ws, "one.txt");
    const f2 = join(ws, "two.txt");
    const f3 = join(ws, "three.txt");
    const f4 = join(ws, "four.txt");

    // Two distinct files with identical content share one <sha256> blob (no @vN suffix)
    writeFileSync(f1, "identical-content\n", "utf8");
    writeFileSync(f2, "identical-content\n", "utf8");
    const r1 = await fh.recordBeforeEdit("sess-dedup", f1);
    const r2 = await fh.recordBeforeEdit("sess-dedup", f2);

    expect(r1.contentHash).toBeTruthy();
    expect(r1.contentHash).toBe(r2.contentHash);
    expect(r1.backupPath).toBe(r2.backupPath);
    expect(basename(r1.backupPath!)).toBe(r1.contentHash!);

    const sessionFolder = join(historyDir, "sess-dedup");
    const blobsBeforeEvict = readdirSync(sessionFolder).filter(
      (n) => n !== "manifest.json" && !n.startsWith("redo-"),
    );
    expect(blobsBeforeEvict).toEqual([r1.contentHash!]);

    // Save a redo snapshot referencing r1's hash so eviction preserves referenced blob,
    // then add a distinct file f3 so r1 is evicted (only r2 and f3 remain in manifest).
    writeFileSync(f3, "unique-content-3\n", "utf8");
    const r3 = await fh.recordBeforeEdit("sess-dedup", f3);
    expect(fh.listBackups("sess-dedup").map((r) => r.id)).toEqual([r2.id, r3.id]);
    // Identical blob is STILL referenced by r2, so it must NOT have been deleted!
    expect(existsSync(r1.backupPath!)).toBe(true);

    // Now add two more unique files so both r2 and r3 are evicted
    writeFileSync(f4, "unique-content-4\n", "utf8");
    await fh.recordBeforeEdit("sess-dedup", f4);
    writeFileSync(f4, "unique-content-5\n", "utf8");
    await fh.recordBeforeEdit("sess-dedup", f4);

    const remaining = fh.listBackups("sess-dedup");
    expect(remaining).toHaveLength(2);
    // Unreferenced evicted blobs are cleaned from disk
    expect(existsSync(r1.backupPath!)).toBe(false);
    expect(existsSync(r3.backupPath!)).toBe(false);
    // Remaining blobs exist on disk
    for (const rec of remaining) {
      expect(existsSync(rec.backupPath!)).toBe(true);
    }

    // Reopening from manifest.json preserves records cleanly
    const fhReopened = new FileHistory({ baseDir: historyDir });
    expect(fhReopened.listBackups("sess-dedup")).toHaveLength(2);
  });

  test("ShadowGit excludes node_modules, .env (keeping templates), secret files, and oversized files, and enforces gitTimeoutMs", async () => {
    const root = makeTempDir("harness-shadow-exclude-");
    const ws = join(root, "ws");
    const snapshotDir = join(root, "shadow");
    mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(ws, "packages", "sub", "node_modules", "dep"), { recursive: true });
    mkdirSync(join(ws, "sub"), { recursive: true });

    writeFileSync(join(ws, "app.ts"), "export const v = 1;\n");
    writeFileSync(join(ws, ".env"), "API_KEY=super-secret\n");
    writeFileSync(join(ws, ".env.local"), "LOCAL_KEY=secret\n");
    writeFileSync(join(ws, ".env.example"), "API_KEY=\n");
    writeFileSync(join(ws, ".env.sample"), "API_KEY=sample\n");
    writeFileSync(join(ws, ".env.template"), "API_KEY=template\n");
    writeFileSync(join(ws, "sub", ".env"), "SUB_SECRET=1\n");
    writeFileSync(join(ws, "sub", ".env.example"), "SUB_SECRET=\n");
    writeFileSync(join(ws, "secret.pem"), "PRIVATE KEY\n");
    writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    writeFileSync(join(ws, "packages", "sub", "node_modules", "dep", "a.js"), "module.exports = 2;\n");
    writeFileSync(join(ws, "oversized.bin"), "X".repeat(2048));

    const shadow = new ShadowGit({
      snapshotDir,
      workspaceDir: ws,
      maxFileSizeBytes: 512,
    });

    const s1 = await shadow.captureSnapshot(ws, "snap-1");
    writeFileSync(join(ws, "app.ts"), "export const v = 2;\n");
    await shadow.captureSnapshot(ws, "snap-2");

    const lsProc = Bun.spawn(
      ["git", `--git-dir=${snapshotDir}`, "ls-tree", "-r", "--name-only", s1.commitHash],
      { stdout: "pipe", stderr: "pipe" },
    );
    const trackedText = await new Response(lsProc.stdout).text();
    expect(await lsProc.exited).toBe(0);
    const tracked = trackedText.split(/\r?\n/).filter(Boolean).sort();

    expect(tracked).toEqual([
      ".env.example",
      ".env.sample",
      ".env.template",
      "app.ts",
      "sub/.env.example",
    ]);

    // Undo preserves excluded .env and node_modules intact while reverting app.ts
    const undone = await shadow.undo(ws);
    expect(undone.ok).toBe(true);
    expect(readFileSync(join(ws, "app.ts"), "utf8")).toBe("export const v = 1;\n");
    expect(readFileSync(join(ws, ".env"), "utf8")).toBe("API_KEY=super-secret\n");
    expect(readFileSync(join(ws, "node_modules", "pkg", "index.js"), "utf8")).toBe(
      "module.exports = 1;\n",
    );

    // Bounded git subprocess timeout kills hung git cleanly
    const fakeBinDir = join(root, "fake-bin");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeGit = join(fakeBinDir, "git");
    writeFileSync(fakeGit, "#!/bin/sh\nsleep 5\n", "utf8");
    chmodSync(fakeGit, 0o755);

    const prevPath = process.env.PATH ?? "";
    process.env.PATH = `${fakeBinDir}:${prevPath}`;
    try {
      const slowShadow = new ShadowGit({
        snapshotDir: join(root, "slow-shadow"),
        workspaceDir: ws,
        gitTimeoutMs: 60,
      });
      await expect(slowShadow.captureSnapshot(ws, "slow")).rejects.toThrow(
        /timed out/i,
      );
    } finally {
      process.env.PATH = prevPath;
    }
  });

  test("V4-E04-S02 contract: deploy/terraform/firestore_gcs.tf defines composite indexes for every CloudStorageAdapter multi-field query", () => {
    const tfPath = resolve(import.meta.dir, "../../../deploy/terraform/firestore_gcs.tf");
    const tfSrc = readFileSync(tfPath, "utf8");

    const parsedIndexes: Array<{
      name: string;
      collection: string;
      fields: Array<{ fieldPath: string; order: string }>;
    }> = [];

    const blockRegex =
      /resource\s+"google_firestore_index"\s+"([^"]+)"\s*\{([\s\S]*?)\n\}/g;
    for (const match of tfSrc.matchAll(blockRegex)) {
      const name = match[1]!;
      const body = match[2]!;
      const colMatch = /collection\s*=\s*"([^"]+)"/.exec(body);
      const fields: Array<{ fieldPath: string; order: string }> = [];
      const fieldRegex =
        /fields\s*\{\s*field_path\s*=\s*"([^"]+)"\s*order\s*=\s*"([^"]+)"\s*\}/g;
      for (const f of body.matchAll(fieldRegex)) {
        fields.push({ fieldPath: f[1]!, order: f[2]! });
      }
      if (colMatch) {
        parsedIndexes.push({ name, collection: colMatch[1]!, fields });
      }
    }

    const requiredMultiFieldQueries: Array<{
      collection: string;
      fields: Array<{ fieldPath: string; order: "ASCENDING" | "DESCENDING" }>;
    }> = [
      {
        collection: "event_replay_log",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "eventId", order: "ASCENDING" },
        ],
      },
      {
        collection: "event_replay_log",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "seq", order: "ASCENDING" },
        ],
      },
      {
        collection: "event_replay_log",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "seq", order: "DESCENDING" },
        ],
      },
      {
        collection: "event_replay_log",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "timestamp", order: "ASCENDING" },
        ],
      },
      {
        collection: "shared_artifacts",
        fields: [
          { fieldPath: "spaceId", order: "ASCENDING" },
          { fieldPath: "aclTag", order: "ASCENDING" },
          { fieldPath: "updatedAt", order: "DESCENDING" },
        ],
      },
      {
        collection: "shared_artifacts",
        fields: [
          { fieldPath: "spaceId", order: "ASCENDING" },
          { fieldPath: "path", order: "ASCENDING" },
          { fieldPath: "aclTag", order: "ASCENDING" },
        ],
      },
      {
        collection: "audit_log",
        fields: [
          { fieldPath: "spaceId", order: "ASCENDING" },
          { fieldPath: "timestamp", order: "DESCENDING" },
        ],
      },
      {
        collection: "checkpoints",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "createdAt", order: "ASCENDING" },
        ],
      },
      {
        collection: "space_members",
        fields: [
          { fieldPath: "spaceId", order: "ASCENDING" },
          { fieldPath: "userId", order: "ASCENDING" },
        ],
      },
      {
        collection: "space_members",
        fields: [
          { fieldPath: "spaceId", order: "ASCENDING" },
          { fieldPath: "addedAt", order: "ASCENDING" },
        ],
      },
      {
        collection: "tasks",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "status", order: "ASCENDING" },
          { fieldPath: "startedAt", order: "DESCENDING" },
        ],
      },
      {
        collection: "tasks",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "startedAt", order: "DESCENDING" },
        ],
      },
      {
        collection: "permission_grants",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "scope", order: "ASCENDING" },
        ],
      },
      {
        collection: "permission_grants",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "createdAt", order: "ASCENDING" },
        ],
      },
      {
        collection: "permission_grants",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "agentId", order: "ASCENDING" },
          { fieldPath: "createdAt", order: "ASCENDING" },
        ],
      },
      {
        collection: "permission_grants",
        fields: [
          { fieldPath: "agentId", order: "ASCENDING" },
          { fieldPath: "createdAt", order: "ASCENDING" },
        ],
      },
      {
        collection: "auth_pairing",
        fields: [
          { fieldPath: "status", order: "ASCENDING" },
          { fieldPath: "createdAt", order: "DESCENDING" },
        ],
      },
      {
        collection: "session_worktrees",
        fields: [
          { fieldPath: "status", order: "ASCENDING" },
          { fieldPath: "updatedAt", order: "DESCENDING" },
        ],
      },
      {
        collection: "cron_jobs",
        fields: [
          { fieldPath: "enabled", order: "ASCENDING" },
          { fieldPath: "createdAt", order: "ASCENDING" },
        ],
      },
      {
        collection: "auth_pairing",
        fields: [
          { fieldPath: "code", order: "ASCENDING" },
          { fieldPath: "status", order: "ASCENDING" },
        ],
      },
      {
        collection: "custom_registries",
        fields: [
          { fieldPath: "scope", order: "ASCENDING" },
          { fieldPath: "name", order: "ASCENDING" },
        ],
      },
      {
        collection: "tasks",
        fields: [
          { fieldPath: "kind", order: "ASCENDING" },
          { fieldPath: "startedAt", order: "DESCENDING" },
        ],
      },
      {
        collection: "tasks",
        fields: [
          { fieldPath: "status", order: "ASCENDING" },
          { fieldPath: "startedAt", order: "DESCENDING" },
        ],
      },
      {
        collection: "tasks",
        fields: [
          { fieldPath: "kind", order: "ASCENDING" },
          { fieldPath: "status", order: "ASCENDING" },
          { fieldPath: "startedAt", order: "DESCENDING" },
        ],
      },
      {
        collection: "tasks",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "kind", order: "ASCENDING" },
          { fieldPath: "startedAt", order: "DESCENDING" },
        ],
      },
      {
        collection: "tasks",
        fields: [
          { fieldPath: "sessionId", order: "ASCENDING" },
          { fieldPath: "kind", order: "ASCENDING" },
          { fieldPath: "status", order: "ASCENDING" },
          { fieldPath: "startedAt", order: "DESCENDING" },
        ],
      },
    ];

    expect(parsedIndexes.some((idx) => idx.name === "checkpoints_session_created_asc")).toBe(
      true,
    );
    expect(parsedIndexes.length).toBeGreaterThanOrEqual(
      requiredMultiFieldQueries.length,
    );

    for (const req of requiredMultiFieldQueries) {
      const matched = parsedIndexes.some(
        (idx) =>
          idx.collection === req.collection &&
          idx.fields.length === req.fields.length &&
          idx.fields.every(
            (f, i) =>
              f.fieldPath === req.fields[i]!.fieldPath &&
              f.order === req.fields[i]!.order,
          ),
      );
      expect(matched).toBe(true);
    }
  });
});

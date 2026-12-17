import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, LaneScheduler, type HarnessEvent } from "@harness/core";
import {
  CheckpointManager,
  JsonlTree,
  LocalSqliteStorageAdapter,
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
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("CheckpointManager", () => {
  it("handles 3-checkpoint flow: rewind both/conversation/workspace, redoRewind, FTS5 rebuild, and forkFromCheckpoint", async () => {
    const root = makeTempDir("harness-cp-mgr-");
    const workspace = join(root, "ws");
    const stateDir = join(root, "state");
    mkdirSync(workspace, { recursive: true });

    const store = new SqliteStore(join(stateDir, "store.db"));
    const trees = new Map<string, JsonlTree>();
    const getTree = (sid: string): JsonlTree => {
      let t = trees.get(sid);
      if (!t) {
        t = new JsonlTree(join(stateDir, `${sid}.jsonl`));
        trees.set(sid, t);
      }
      return t;
    };

    const shadowGit = new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir: workspace,
    });
    const eventBus = new EventBus();
    const emitted: HarnessEvent[] = [];
    eventBus.subscribe("*", (ev) => {
      emitted.push(ev);
    });

    const manager = new CheckpointManager({
      store,
      getTree,
      shadowGit,
      eventBus,
      workspaceDir: workspace,
    });

    const sessionId = "sess-cp-flow";
    try {
      store.createSession({
        id: sessionId,
        title: "Main session",
        channel: "cli",
        workspaceDir: workspace,
      });

      const tree = getTree(sessionId);

      // Baseline workspace before turn 1
      writeFileSync(join(workspace, "app.ts"), "export const step = 0;\n", "utf8");
      const snap0 = await shadowGit.captureSnapshot(workspace, "baseline");

      // Turn 1
      const u1 = tree.appendEntry(null, {
        type: "message",
        role: "user",
        message: { role: "user", content: "Create step one alphaKeyword" },
      });
      store.indexMessage({
        sessionId,
        entryId: u1.id,
        role: "user",
        content: "Create step one alphaKeyword",
        createdAt: u1.timestamp,
      });
      const a1 = tree.appendEntry(u1.id, {
        type: "message",
        role: "assistant",
        message: { role: "assistant", content: "Done step one." },
      });
      store.indexMessage({
        sessionId,
        entryId: a1.id,
        role: "assistant",
        content: "Done step one.",
        createdAt: a1.timestamp,
      });
      writeFileSync(join(workspace, "app.ts"), "export const step = 1;\n", "utf8");
      const snap1 = await shadowGit.captureSnapshot(workspace, "turn-1");

      const cp1 = await manager.createCheckpoint({
        sessionId,
        entryId: a1.id,
        preTurnCommitHash: snap0.commitHash,
        postTurnCommitHash: snap1.commitHash,
        workspaceDir: workspace,
        promptPreview: "Create step one",
      });
      expect(cp1.filesChanged).toEqual(["app.ts"]);
      expect(store.getSession(sessionId)?.headEntryId).toBe(cp1.entryId);

      // Turn 2
      const u2 = tree.appendEntry(cp1.entryId, {
        type: "message",
        role: "user",
        message: { role: "user", content: "Add step two betaKeyword" },
      });
      store.indexMessage({
        sessionId,
        entryId: u2.id,
        role: "user",
        content: "Add step two betaKeyword",
        createdAt: u2.timestamp,
      });
      const a2 = tree.appendEntry(u2.id, {
        type: "message",
        role: "assistant",
        message: { role: "assistant", content: "Done step two." },
      });
      store.indexMessage({
        sessionId,
        entryId: a2.id,
        role: "assistant",
        content: "Done step two.",
        createdAt: a2.timestamp,
      });
      writeFileSync(join(workspace, "app.ts"), "export const step = 2;\n", "utf8");
      writeFileSync(join(workspace, "two.txt"), "file two\n", "utf8");
      const snap2 = await shadowGit.captureSnapshot(workspace, "turn-2");

      const cp2 = await manager.createCheckpoint({
        sessionId,
        entryId: a2.id,
        preTurnCommitHash: snap1.commitHash,
        postTurnCommitHash: snap2.commitHash,
        workspaceDir: workspace,
        promptPreview: "Add step two",
      });
      expect(cp2.filesChanged.sort()).toEqual(["app.ts", "two.txt"]);
      expect(cp2.parentCheckpointId).toBe(cp1.id);

      // Turn 3
      const u3 = tree.appendEntry(cp2.entryId, {
        type: "message",
        role: "user",
        message: { role: "user", content: "Add step three gammaKeyword" },
      });
      store.indexMessage({
        sessionId,
        entryId: u3.id,
        role: "user",
        content: "Add step three gammaKeyword",
        createdAt: u3.timestamp,
      });
      const a3 = tree.appendEntry(u3.id, {
        type: "message",
        role: "assistant",
        message: { role: "assistant", content: "Done step three." },
      });
      store.indexMessage({
        sessionId,
        entryId: a3.id,
        role: "assistant",
        content: "Done step three.",
        createdAt: a3.timestamp,
      });
      writeFileSync(join(workspace, "app.ts"), "export const step = 3;\n", "utf8");
      writeFileSync(join(workspace, "three.txt"), "file three\n", "utf8");
      const snap3 = await shadowGit.captureSnapshot(workspace, "turn-3");

      const cp3 = await manager.createCheckpoint({
        sessionId,
        entryId: a3.id,
        preTurnCommitHash: snap2.commitHash,
        postTurnCommitHash: snap3.commitHash,
        workspaceDir: workspace,
        promptPreview: "Add step three",
      });
      expect((await manager.listCheckpoints(sessionId)).map((c) => c.id)).toEqual([
        cp1.id,
        cp2.id,
        cp3.id,
      ]);

      // 1) Rewind to cp1 with scope="both" -> reverts files, headEntryId, and FTS5
      const rewoundBoth = await manager.rewind(sessionId, cp1.id, "both");
      expect(rewoundBoth.ok).toBe(true);
      expect(rewoundBoth.newHeadEntryId).toBe(cp1.entryId);
      expect(store.getSession(sessionId)?.headEntryId).toBe(cp1.entryId);
      expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
        "export const step = 1;\n",
      );
      expect(existsSync(join(workspace, "two.txt"))).toBe(false);
      expect(existsSync(join(workspace, "three.txt"))).toBe(false);
      expect(store.sessionSearch("alphaKeyword", { sessionId })).toHaveLength(1);
      expect(store.sessionSearch("betaKeyword", { sessionId })).toHaveLength(0);
      expect(store.sessionSearch("gammaKeyword", { sessionId })).toHaveLength(0);

      // Redo back to cp3 cleanly
      const redid = await manager.redoRewind(sessionId);
      expect(redid.ok).toBe(true);
      expect(redid.newHeadEntryId).toBe(cp3.entryId);
      expect(store.getSession(sessionId)?.headEntryId).toBe(cp3.entryId);
      expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
        "export const step = 3;\n",
      );
      expect(existsSync(join(workspace, "two.txt"))).toBe(true);
      expect(existsSync(join(workspace, "three.txt"))).toBe(true);
      expect(store.sessionSearch("gammaKeyword", { sessionId })).toHaveLength(1);

      // 2) Rewind with scope="conversation" -> leaves files intact, rewinds headEntryId & FTS5
      const rewoundConv = await manager.rewind(sessionId, cp1.id, "conversation");
      expect(rewoundConv.ok).toBe(true);
      expect(store.getSession(sessionId)?.headEntryId).toBe(cp1.entryId);
      expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
        "export const step = 3;\n",
      );
      expect(existsSync(join(workspace, "three.txt"))).toBe(true);
      expect(store.sessionSearch("gammaKeyword", { sessionId })).toHaveLength(0);

      await manager.redoRewind(sessionId, "conversation");
      expect(store.getSession(sessionId)?.headEntryId).toBe(cp3.entryId);

      // 3) Rewind with scope="workspace" -> reverts files while preserving headEntryId
      const rewoundWs = await manager.rewind(sessionId, cp2.id, "workspace");
      expect(rewoundWs.ok).toBe(true);
      expect(store.getSession(sessionId)?.headEntryId).toBe(cp3.entryId);
      expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
        "export const step = 2;\n",
      );
      expect(existsSync(join(workspace, "two.txt"))).toBe(true);
      expect(existsSync(join(workspace, "three.txt"))).toBe(false);

      // Redo workspace rewind restores cp3 files
      await manager.redoRewind(sessionId, "workspace");
      expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
        "export const step = 3;\n",
      );
      expect(existsSync(join(workspace, "three.txt"))).toBe(true);

      // 4) forkFromCheckpoint creates an independent branched session
      const forked = await manager.forkFromCheckpoint(
        sessionId,
        cp2.id,
        "Branched at step 2",
      );
      expect(forked.newSessionId).not.toBe(sessionId);
      expect(forked.headEntryId).toBeTruthy();
      expect(forked.forkedEntriesCount).toBe(tree.getBranch(cp2.entryId).length);

      const forkedSession = store.getSession(forked.newSessionId);
      expect(forkedSession?.title).toBe("Branched at step 2");
      expect(forkedSession?.headEntryId).toBe(forked.headEntryId);

      const forkedTree = getTree(forked.newSessionId);
      const forkedBranch = forkedTree.getBranch(forked.headEntryId!);
      expect(forkedBranch).toHaveLength(forked.forkedEntriesCount);
      expect(
        store.sessionSearch("betaKeyword", { sessionId: forked.newSessionId }),
      ).toHaveLength(1);
      expect(
        store.sessionSearch("gammaKeyword", { sessionId: forked.newSessionId }),
      ).toHaveLength(0);

      // Original session remains untouched
      expect(store.getSession(sessionId)?.headEntryId).toBe(cp3.entryId);

      // Verify EventBus events
      const createdEvents = emitted.filter((e) => e.type === "checkpoint.created");
      const rewoundEvents = emitted.filter((e) => e.type === "session.rewound");
      expect(createdEvents).toHaveLength(3);
      expect(rewoundEvents.length).toBeGreaterThanOrEqual(4);
    } finally {
      store.close();
    }
  });

  it("handles missing checkpoints, empty redoStack, and LaneScheduler + runWithShadowLock serialization", async () => {
    const root = makeTempDir("harness-cp-edge-");
    const workspace = join(root, "ws");
    const stateDir = join(root, "state");
    mkdirSync(workspace, { recursive: true });

    const store = new SqliteStore(join(stateDir, "store.db"));
    const tree = new JsonlTree(join(stateDir, "shared.jsonl"));
    const shadowGit = new ShadowGit({
      baseSnapshotsDir: join(stateDir, "snapshots"),
      workspaceDir: workspace,
    });
    const laneScheduler = new LaneScheduler();
    let lockCalls = 0;

    const manager = new CheckpointManager({
      store,
      tree,
      shadowGit,
      laneScheduler,
      runWithShadowLock: async (_sg, task) => {
        lockCalls += 1;
        return task();
      },
      workspaceDir: workspace,
    });

    try {
      store.createSession({ id: "s-edge", workspaceDir: workspace });

      const missingRewind = await manager.rewind("s-edge", "missing-id");
      expect(missingRewind.ok).toBe(false);
      expect(missingRewind.reason).toContain("not found");

      const emptyRedo = await manager.redoRewind("s-edge");
      expect(emptyRedo.ok).toBe(false);
      expect(emptyRedo.reason).toContain("Nothing to redo");

      await expect(
        manager.forkFromCheckpoint("s-edge", "missing-id"),
      ).rejects.toThrow("not found");

      // Shared single-tree fork copies branch cleanly without ID collisions
      writeFileSync(join(workspace, "a.txt"), "1", "utf8");
      const s0 = await shadowGit.captureSnapshot(workspace, "0");
      const m1 = tree.appendEntry(null, {
        type: "message",
        role: "user",
        message: { role: "user", content: "shared tree turn" },
      });
      writeFileSync(join(workspace, "a.txt"), "2", "utf8");
      const s1 = await shadowGit.captureSnapshot(workspace, "1");
      const cp = await manager.createCheckpoint({
        sessionId: "s-edge",
        entryId: m1.id,
        preTurnCommitHash: s0.commitHash,
        postTurnCommitHash: s1.commitHash,
        promptPreview: "shared turn",
      });
      expect(lockCalls).toBeGreaterThan(0);

      const forked = await manager.forkFromCheckpoint("s-edge", cp.id);
      expect(forked.forkedEntriesCount).toBe(2);
      expect(forked.headEntryId).toBeTruthy();
      expect(forked.headEntryId).not.toBe(cp.entryId);
    } finally {
      laneScheduler.dispose();
      store.close();
    }
  });

  it("works directly with async StorageAdapter (LocalSqliteStorageAdapter)", async () => {
    const root = makeTempDir("harness-cp-adapter-");
    const workspace = join(root, "ws");
    const stateDir = join(root, "state");
    mkdirSync(workspace, { recursive: true });

    const sqlite = new SqliteStore(join(stateDir, "store.db"));
    const adapter = new LocalSqliteStorageAdapter(sqlite);
    const tree = new JsonlTree(join(stateDir, "sess.jsonl"));
    const manager = new CheckpointManager({
      store: adapter,
      tree,
      workspaceDir: workspace,
    });

    try {
      await adapter.createSession({ id: "s-async-cp", workspaceDir: workspace });
      const u1 = tree.appendEntry(null, {
        type: "message",
        role: "user",
        message: { role: "user", content: "hello adapterKeyword" },
      });
      const cp1 = await manager.createCheckpoint({
        sessionId: "s-async-cp",
        entryId: u1.id,
        promptPreview: "hello",
      });
      const u2 = tree.appendEntry(cp1.entryId, {
        type: "message",
        role: "user",
        message: { role: "user", content: "second secondKeyword" },
      });
      await adapter.updateSession("s-async-cp", { headEntryId: u2.id });
      await manager.createCheckpoint({
        sessionId: "s-async-cp",
        entryId: u2.id,
        promptPreview: "second",
      });

      const list = await manager.listCheckpoints("s-async-cp");
      expect(list).toHaveLength(2);

      const rewound = await manager.rewind("s-async-cp", cp1.id, "conversation");
      expect(rewound.ok).toBe(true);
      expect(rewound.canRedo).toBe(true);
      expect(await adapter.sessionSearch("adapterKeyword", { sessionId: "s-async-cp" })).toHaveLength(1);
      expect(await adapter.sessionSearch("secondKeyword", { sessionId: "s-async-cp" })).toHaveLength(0);

      const redid = await manager.redoRewind("s-async-cp", "conversation");
      expect(redid.ok).toBe(true);
      expect(await adapter.sessionSearch("secondKeyword", { sessionId: "s-async-cp" })).toHaveLength(1);
    } finally {
      sqlite.close();
    }
  });
});

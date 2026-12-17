import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { SpaceManager } from "@harness/core";
import { SqliteStore } from "@harness/storage";
import {
  AuthMiddleware,
  ForbiddenError,
  GatewayServer,
  LeaseConflictError,
  RoomActor,
  RoomManager,
  StaleLeaseEpochError,
  UnauthorizedError,
  evaluateEffectivePermissions,
  type ActorIdentity,
} from "../src/index";

describe("AuthMiddleware and RBAC ∩ ReBAC", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createSpaceMgr() {
    const dir = mkdtempSync(join(tmpdir(), "harness-auth-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "test.db"));
    const spaceManager = new SpaceManager({ store });
    return { store, spaceManager };
  }

  test("evaluateEffectivePermissions enforces strict RBAC ∩ ReBAC intersection", () => {
    // CoderAgent ∩ viewer -> write MUST remain false
    expect(evaluateEffectivePermissions("CoderAgent", "viewer")).toEqual({
      read: true,
      write: false,
      approve: false,
      manage: false,
      aclTags: ["space:public", "space:viewer"],
    });

    // ResearchAgent ∩ owner -> read-only agent restricts owner's write/approve/manage
    expect(evaluateEffectivePermissions("ResearchAgent", "owner")).toEqual({
      read: true,
      write: false,
      approve: false,
      manage: false,
      aclTags: [
        "space:public",
        "space:viewer",
        "space:member",
        "space:editor",
        "space:owner",
      ],
    });

    // CoderAgent ∩ editor -> write: true
    expect(evaluateEffectivePermissions("CoderAgent", "editor")).toEqual({
      read: true,
      write: true,
      approve: false,
      manage: false,
      aclTags: [
        "space:public",
        "space:viewer",
        "space:member",
        "space:editor",
      ],
    });

    // Human (null) roles
    expect(evaluateEffectivePermissions(null, "approver")).toMatchObject({
      read: true,
      write: false,
      approve: true,
      manage: false,
    });
    expect(evaluateEffectivePermissions(null, "editor")).toEqual({
      read: true,
      write: true,
      approve: true,
      manage: false,
      aclTags: [
        "space:public",
        "space:viewer",
        "space:member",
        "space:editor",
      ],
    });
    expect(evaluateEffectivePermissions(null, "owner")).toEqual({
      read: true,
      write: true,
      approve: true,
      manage: true,
      aclTags: [
        "space:public",
        "space:viewer",
        "space:member",
        "space:editor",
        "space:owner",
      ],
    });
  });

  test("AuthMiddleware rejects invalid/expired JWT (401) and non-members (403)", async () => {
    const { store, spaceManager } = createSpaceMgr();
    try {
      const space = await spaceManager.createSpace({
        spaceId: "space-auth-1",
        name: "Auth Space",
        ownerId: "user-owner",
      });
      await spaceManager.addMember(space.spaceId, "user-editor", "editor");

      const auth = new AuthMiddleware({
        spaceManager,
        verifyJwt: async (token) => {
          if (token === "valid-editor") {
            return {
              sub: "user-editor",
              exp: Math.floor(Date.now() / 1000) + 3600,
            };
          }
          if (token === "valid-outsider") {
            return {
              sub: "user-outsider",
              exp: Math.floor(Date.now() / 1000) + 3600,
            };
          }
          if (token === "expired-token") {
            return {
              sub: "user-editor",
              exp: Math.floor(Date.now() / 1000) - 60,
            };
          }
          throw new Error("Invalid signature");
        },
      });

      await expect(auth.authenticateBearer(undefined, space.spaceId)).rejects.toBeInstanceOf(
        UnauthorizedError,
      );
      await expect(auth.authenticateBearer("Basic abc", space.spaceId)).rejects.toBeInstanceOf(
        UnauthorizedError,
      );
      await expect(auth.authenticateBearer("Bearer bad-jwt", space.spaceId)).rejects.toBeInstanceOf(
        UnauthorizedError,
      );
      await expect(
        auth.authenticateBearer("Bearer expired-token", space.spaceId),
      ).rejects.toBeInstanceOf(UnauthorizedError);

      await expect(
        auth.authenticateBearer("Bearer valid-outsider", space.spaceId),
      ).rejects.toBeInstanceOf(ForbiddenError);

      const identity = await auth.authenticateBearer(
        "Bearer valid-editor",
        space.spaceId,
      );
      expect(identity).toEqual({
        actorId: "user-editor",
        actorType: "human",
        userId: "user-editor",
        spaceRole: "editor",
      });
    } finally {
      store.close();
    }
  });
});

describe("RoomActor", () => {
  const owner: ActorIdentity = {
    actorId: "actor-owner",
    actorType: "human",
    userId: "user-owner",
    spaceRole: "owner",
  };
  const editorA: ActorIdentity = {
    actorId: "actor-editor-a",
    actorType: "human",
    userId: "user-a",
    spaceRole: "editor",
  };
  const editorB: ActorIdentity = {
    actorId: "actor-editor-b",
    actorType: "human",
    userId: "user-b",
    spaceRole: "editor",
  };
  const viewer: ActorIdentity = {
    actorId: "actor-viewer",
    actorType: "human",
    userId: "user-v",
    spaceRole: "viewer",
  };
  const approver: ActorIdentity = {
    actorId: "actor-approver",
    actorType: "human",
    userId: "user-app",
    spaceRole: "approver",
  };

  test("converges Y.Doc CRDT updates across two editors and rejects viewer writes", () => {
    const room = new RoomActor("space-crdt");

    const docA = new Y.Doc();
    const docB = new Y.Doc();

    docA.getText("content").insert(0, "Hello ");
    const updateA = Y.encodeStateAsUpdate(docA);

    // Viewer cannot apply Yjs updates
    expect(() => room.applyYjsUpdate(viewer, updateA)).toThrow(ForbiddenError);
    expect(() => room.applyYjsUpdate(approver, updateA)).toThrow(ForbiddenError);
    expect(room.doc.getText("content").toString()).toBe("");

    // Editor A applies update
    const resA = room.applyYjsUpdate(editorA, updateA);
    expect(resA.applied).toBe(true);
    expect(resA.stateVector).toBeInstanceOf(Uint8Array);

    // Editor B starts from snapshot or concurrent edit
    docB.getText("content").insert(0, "World!");
    const updateB = Y.encodeStateAsUpdate(docB);
    const resB = room.applyYjsUpdate(editorB, updateB);
    expect(resB.applied).toBe(true);

    // Sync room snapshot to both peers -> converged identical content
    const snapshot = room.getYjsStateSnapshot();
    Y.applyUpdate(docA, snapshot);
    Y.applyUpdate(docB, snapshot);
    expect(docA.getText("content").toString()).toBe(
      docB.getText("content").toString(),
    );
    expect(docA.getText("content").toString()).toContain("Hello ");
    expect(docA.getText("content").toString()).toContain("World!");

    // Load snapshot into a new RoomActor
    const restored = new RoomActor("space-crdt-restored");
    restored.loadYjsSnapshot(snapshot);
    expect(restored.doc.getText("content").toString()).toBe(
      room.doc.getText("content").toString(),
    );
  });

  test("prunes volatile awareness entries after 15s TTL without SQLite", () => {
    const room = new RoomActor("space-awareness");
    room.updateAwareness(
      editorA,
      {
        state: "editing",
        focus: { artifactId: "file:src/app.ts", range: [10, 25] },
        intent: "Refactoring auth",
        color: "#22c55e",
      },
      1_000,
    );
    room.updateAwareness(
      editorB,
      { state: "idle" },
      10_000,
    );

    expect(room.listActiveAwareness(16_000)).toHaveLength(2);

    // At 16_001, editorA (updatedAt=1000) is > 15_000ms old and pruned
    const active = room.listActiveAwareness(16_001);
    expect(active).toHaveLength(1);
    expect(active[0]!.actorId).toBe(editorB.actorId);
  });

  test("enforces TTL leases with monotonic lease_epoch fencing tokens and rejects zombie writes", () => {
    const room = new RoomActor("space-leases");

    expect(() =>
      room.acquireLease(viewer, "file:src/index.ts#main", 5_000, 1_000),
    ).toThrow(ForbiddenError);

    const lease1 = room.acquireLease(
      editorA,
      "file:src/index.ts#main",
      5_000,
      1_000,
    );
    expect(lease1.leaseEpoch).toBe(1);
    expect(lease1.holderActorId).toBe(editorA.actorId);

    // Conflicting lease while unexpired
    expect(() =>
      room.acquireLease(editorB, "file:src/index.ts#main", 5_000, 3_000),
    ).toThrow(LeaseConflictError);

    // Valid fencing token succeeds before expiry
    expect(
      room.assertValidFencingToken(
        "file:src/index.ts#main",
        1,
        editorA.actorId,
        4_000,
      ).leaseId,
    ).toBe(lease1.leaseId);

    // Renew extends TTL
    const renewed = room.renewLease(editorA, lease1.leaseId, 5_000, 4_000);
    expect(renewed.expiresAt).toBe(9_000);

    // After TTL expiry (t=10_000), editorB acquires monotonic epoch 2
    const lease2 = room.acquireLease(
      editorB,
      "file:src/index.ts#main",
      5_000,
      10_000,
    );
    expect(lease2.leaseEpoch).toBe(2);

    // Zombie write with stale epoch 1 MUST throw StaleLeaseEpochError
    expect(() =>
      room.assertValidFencingToken(
        "file:src/index.ts#main",
        1,
        editorA.actorId,
        10_500,
      ),
    ).toThrow(StaleLeaseEpochError);

    // Release lease
    expect(room.releaseLease(editorB, lease2.leaseId)).toBe(true);
    expect(() =>
      room.assertValidFencingToken(
        "file:src/index.ts#main",
        2,
        editorB.actorId,
        10_600,
      ),
    ).toThrow(StaleLeaseEpochError);
  });

  test("gates shadow-worktree patches into conflict_preview when headRevision !== baseRevision", () => {
    const room = new RoomActor("space-diff");

    expect(() =>
      room.submitStagedPatch({
        actor: viewer,
        path: "src/foo.ts",
        baseRevision: 1,
        headRevision: 1,
        unifiedDiff: "@@ -1 +1 @@\n-a\n+b",
        hunks: [],
      }),
    ).toThrow(ForbiddenError);

    const applied = room.submitStagedPatch({
      actor: editorA,
      path: "src/foo.ts",
      baseRevision: 1,
      headRevision: 1,
      unifiedDiff: "@@ -1 +1 @@\n-a\n+b",
      hunks: [],
    });
    expect(applied).toEqual({ status: "applied", newRevision: 2, content: "b\n" });

    const conflict = room.submitStagedPatch({
      actor: editorB,
      path: "src/foo.ts",
      baseRevision: 1,
      headRevision: 2,
      unifiedDiff: "@@ -1 +1 @@\n-a\n+c",
      hunks: [],
    });
    expect(conflict.status).toBe("conflict_preview");
    if (conflict.status !== "conflict_preview") {
      throw new Error("Expected conflict_preview");
    }

    expect(() =>
      room.resolveConflictPreview(viewer, conflict.previewId, "accept"),
    ).toThrow(ForbiddenError);

    const resolved = room.resolveConflictPreview(
      editorB,
      conflict.previewId,
      "accept",
    );
    expect(resolved.applied).toBe(true);
    expect(resolved.newRevision).toBe(3);
  });

  test("HITL approval queue rejects viewer and allows approver/editor/owner", () => {
    const room = new RoomActor("space-hitl");
    const approvalId = room.enqueueApproval({
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "rm -rf build" },
      requestedByActorId: editorA.actorId,
    });

    expect(() =>
      room.resolveApproval(viewer, approvalId, "allow"),
    ).toThrow(ForbiddenError);

    const resolved = room.resolveApproval(approver, approvalId, "allow");
    expect(resolved.decision).toBe("allow");
    expect(resolved.resolvedByActorId).toBe(approver.actorId);

    const approvalId2 = room.enqueueApproval({
      toolCallId: "tc-2",
      toolName: "write_file",
      args: { path: "x.ts" },
      requestedByActorId: editorA.actorId,
    });
    const denied = room.resolveApproval(owner, approvalId2, "deny");
    expect(denied.decision).toBe("deny");
  });
});

describe("GatewayServer WebSocket multiplayer room integration", () => {
  const tempDirs: string[] = [];
  const servers: GatewayServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function openWs(
    url: string,
    protocols?: string | string[],
  ): Promise<{
    ws: WebSocket;
    nextMessage: () => Promise<Record<string, unknown>>;
    close: () => void;
  }> {
    return new Promise((resolve, reject) => {
      const ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
      const queue: Array<Record<string, unknown>> = [];
      const waiters: Array<(msg: Record<string, unknown>) => void> = [];

      ws.onmessage = (ev) => {
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        const waiter = waiters.shift();
        if (waiter) {
          waiter(parsed);
        } else {
          queue.push(parsed);
        }
      };
      ws.onopen = () => {
        resolve({
          ws,
          nextMessage: () => {
            const existing = queue.shift();
            if (existing) {
              return Promise.resolve(existing);
            }
            return new Promise((res) => waiters.push(res));
          },
          close: () => ws.close(),
        });
      };
      ws.onerror = (err) => reject(err);
    });
  }

  test("handles room.join, room.yjs_update, room.awareness, room.lease_acquire, and room.approval_resolve over /ws", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-gw-room-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "gw.db"));
    const spaceManager = new SpaceManager({ store });
    const space = await spaceManager.createSpace({
      spaceId: "room-space-1",
      name: "Multiplayer Room",
      ownerId: "user-owner",
    });
    await spaceManager.addMember(space.spaceId, "user-editor", "editor");
    await spaceManager.addMember(space.spaceId, "user-viewer", "viewer");

    const authMiddleware = new AuthMiddleware({
      spaceManager,
      verifyJwt: async (token) => {
        if (token === "tok-editor") return { sub: "user-editor" };
        if (token === "tok-viewer") return { sub: "user-viewer" };
        if (token === "tok-outsider") return { sub: "user-outsider" };
        throw new Error("bad token");
      },
    });
    const roomManager = new RoomManager();
    const room = roomManager.getOrCreateRoom(space.spaceId);
    const approvalId = room.enqueueApproval({
      toolCallId: "tc-ws-1",
      toolName: "shell",
      args: { cmd: "ls" },
      requestedByActorId: "user-editor",
    });

    const gw = new GatewayServer({
      port: 0,
      store,
      spaceManager,
      roomManager,
      authMiddleware,
    });
    servers.push(gw);
    const info = await gw.start();
    const wsUrl = info.url.replace("http://", "ws://") + "/ws";

    // Unauthenticated /ws upgrade MUST be rejected when AuthMiddleware is configured
    await expect(openWs(wsUrl)).rejects.toThrow();
    await expect(openWs(wsUrl, ["bearer.invalid"])).rejects.toThrow();

    // Valid JWT for non-member upgrades /ws, but room.join fails closed (403)
    const clientOutsider = await openWs(wsUrl, ["bearer.tok-outsider"]);
    expect((await clientOutsider.nextMessage()).type).toBe("connected");
    clientOutsider.ws.send(
      JSON.stringify({
        type: "room.join",
        spaceId: space.spaceId,
        token: "tok-outsider",
      }),
    );
    const err403 = await clientOutsider.nextMessage();
    expect(err403.type).toBe("error");
    expect(err403.status).toBe(403);
    clientOutsider.close();

    const editorClient = await openWs(wsUrl, ["bearer.tok-editor"]);
    const viewerClient = await openWs(wsUrl, ["bearer.tok-viewer"]);
    await editorClient.nextMessage(); // connected
    await viewerClient.nextMessage(); // connected

    editorClient.ws.send(
      JSON.stringify({
        type: "room.join",
        spaceId: space.spaceId,
        authorization: "Bearer tok-editor",
      }),
    );
    const edJoined = await editorClient.nextMessage();
    expect(edJoined.type).toBe("room.joined");
    expect(edJoined.spaceId).toBe(space.spaceId);

    viewerClient.ws.send(
      JSON.stringify({
        type: "room.join",
        spaceId: space.spaceId,
        authorization: "Bearer tok-viewer",
      }),
    );
    const vwJoined = await viewerClient.nextMessage();
    expect(vwJoined.type).toBe("room.joined");

    // Editor sends Yjs update -> ack to editor, broadcast to viewer
    const localDoc = new Y.Doc();
    localDoc.getText("notes").insert(0, "CRDT sync");
    const update = Array.from(Y.encodeStateAsUpdate(localDoc));

    editorClient.ws.send(
      JSON.stringify({
        type: "room.yjs_update",
        spaceId: space.spaceId,
        update,
      }),
    );
    const edAck = await editorClient.nextMessage();
    expect(edAck.type).toBe("room.yjs_ack");
    expect(edAck.applied).toBe(true);

    const vwBroadcast = await viewerClient.nextMessage();
    expect(vwBroadcast.type).toBe("room.yjs_updated");
    expect(room.doc.getText("notes").toString()).toBe("CRDT sync");

    // Viewer cannot push Yjs update
    viewerClient.ws.send(
      JSON.stringify({
        type: "room.yjs_update",
        spaceId: space.spaceId,
        update,
      }),
    );
    const vwErr = await viewerClient.nextMessage();
    expect(vwErr.type).toBe("error");
    expect(vwErr.status).toBe(403);

    // Awareness broadcast
    editorClient.ws.send(
      JSON.stringify({
        type: "room.awareness",
        spaceId: space.spaceId,
        presence: { state: "typing", intent: "Editing notes" },
      }),
    );
    expect((await editorClient.nextMessage()).type).toBe("room.awareness_ack");
    expect((await viewerClient.nextMessage()).type).toBe(
      "room.awareness_updated",
    );

    // Lease acquire
    editorClient.ws.send(
      JSON.stringify({
        type: "room.lease_acquire",
        spaceId: space.spaceId,
        resourceKey: "file:notes.md",
      }),
    );
    const leaseMsg = await editorClient.nextMessage();
    expect(leaseMsg.type).toBe("room.lease_acquired");

    // Approval resolve: viewer rejected, editor allowed
    viewerClient.ws.send(
      JSON.stringify({
        type: "room.approval_resolve",
        spaceId: space.spaceId,
        approvalId,
        decision: "allow",
      }),
    );
    const vwAppErr = await viewerClient.nextMessage();
    expect(vwAppErr.type).toBe("error");
    expect(vwAppErr.status).toBe(403);

    editorClient.ws.send(
      JSON.stringify({
        type: "room.approval_resolve",
        spaceId: space.spaceId,
        approvalId,
        decision: "allow",
      }),
    );
    const edAppRes = await editorClient.nextMessage();
    expect(edAppRes.type).toBe("room.approval_resolved");

    editorClient.close();
    viewerClient.close();
    store.close();
  });

  test("cloudMode room.join rejects unauthenticated requests when AuthMiddleware is absent (V4-E02-S03)", async () => {
    const roomManager = new RoomManager();
    const gw = new GatewayServer({
      port: 0,
      hostname: "127.0.0.1",
      cloudMode: true,
      roomManager,
    });
    servers.push(gw);
    const info = await gw.start();
    const wsUrl = info.url.replace("http://", "ws://") + "/ws";

    const client = await openWs(wsUrl);
    expect((await client.nextMessage()).type).toBe("connected");
    client.ws.send(
      JSON.stringify({
        type: "room.join",
        spaceId: "room-spoof",
        actor: {
          actorId: "spoofed",
          userId: "spoofed",
          spaceRole: "owner",
        },
      }),
    );
    const err = await client.nextMessage();
    expect(err.type).toBe("error");
    expect(err.status).toBe(401);
    client.close();
  });

  test("concurrent RoomManager.getOrCreateRoomAsync returns the exact same RoomActor instance and rejects viewer room.approval_enqueue (403)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-gw-room-race-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "gw.db"));
    const spaceManager = new SpaceManager({ store });
    const space = await spaceManager.createSpace({
      spaceId: "room-race-space",
      name: "Race Room",
      ownerId: "user-owner",
    });
    await spaceManager.addMember(space.spaceId, "user-viewer", "viewer");

    const gate = { resolve: () => {} };
    const delayedStore = {
      upsertSharedArtifact: store.upsertSharedArtifact.bind(store),
      getSharedArtifact: async (
        sId: string,
        path: string,
        acls?: string[],
      ) => {
        await new Promise<void>((res) => {
          gate.resolve = res;
        });
        return store.getSharedArtifact(sId, path, acls as never);
      },
    };

    const roomManager = new RoomManager({ stateStore: delayedStore });
    const p1 = roomManager.getOrCreateRoomAsync(space.spaceId);
    const p2 = roomManager.getOrCreateRoomAsync(space.spaceId);
    await Bun.sleep(10);
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);

    const authMiddleware = new AuthMiddleware({
      spaceManager,
      verifyJwt: async (token) => {
        if (token === "tok-viewer") return { sub: "user-viewer" };
        throw new Error("bad token");
      },
    });
    const gw = new GatewayServer({
      port: 0,
      store,
      spaceManager,
      roomManager,
      authMiddleware,
    });
    servers.push(gw);
    const info = await gw.start();
    const wsUrl = info.url.replace("http://", "ws://") + "/ws";

    const viewerWs = await openWs(wsUrl, ["harness-v1", "bearer.tok-viewer"]);
    expect((await viewerWs.nextMessage()).type).toBe("connected");
    viewerWs.ws.send(JSON.stringify({ type: "room.join", spaceId: space.spaceId }));
    expect((await viewerWs.nextMessage()).type).toBe("room.joined");

    viewerWs.ws.send(
      JSON.stringify({
        type: "room.approval_enqueue",
        spaceId: space.spaceId,
        toolCallId: "tc-viewer-bad",
        toolName: "bash",
        args: { command: "rm -rf /" },
      }),
    );
    const err = await viewerWs.nextMessage();
    expect(err.type).toBe("error");
    expect(err.status).toBe(403);

    viewerWs.close();
    store.close();
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AutoDreamConsolidator,
  SharedArtifactManager,
  SpaceManager,
} from "@harness/core";
import { StreamCoalescer, type CoalescedCard } from "@harness/channels";
import {
  AuthMiddleware,
  GatewayServer,
  RoomManager,
  StaleLeaseEpochError,
  Y,
  evaluateEffectivePermissions,
  type ActorIdentity,
} from "@harness/gateway";
import {
  EgressProxy,
  PLACEHOLDER_PREFIX,
  PlaceholderRegistry,
  type TokenVaultLike,
} from "@harness/sandbox";
import { EtagConflictError, SqliteStore } from "@harness/storage";

function openWs(url: string, token?: string): Promise<{
  ws: WebSocket;
  nextMessage: () => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      url,
      token ? ["harness-v1", `bearer.${token}`] : undefined,
    );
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

describe("E2E Multiplayer Space full-stack flow", () => {
  const tempDirs: string[] = [];
  const stores: SqliteStore[] = [];
  const servers: GatewayServer[] = [];
  const proxies: EgressProxy[] = [];

  afterEach(async () => {
    while (proxies.length > 0) {
      await proxies.pop()?.stop();
    }
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
    while (stores.length > 0) {
      stores.pop()?.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  test("orchestrates Space API, JWT WS RoomActor CRDT/leases/conflict_preview, EgressProxy SSRF/placeholders, SharedArtifactManager ACLs/audit, AutoDream, and StreamCoalescer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-e2e-space-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "e2e-spaces.db"));
    stores.push(store);

    const spaceManager = new SpaceManager({ store });
    const roomManager = new RoomManager();
    const authMiddleware = new AuthMiddleware({
      spaceManager,
      verifyJwt: async (token) => {
        if (token === "jwt-owner") return { sub: "user-owner" };
        if (token === "jwt-editor-a") return { sub: "user-editor-a" };
        if (token === "jwt-editor-b") return { sub: "user-editor-b" };
        if (token === "jwt-viewer") return { sub: "user-viewer" };
        if (token === "jwt-approver") return { sub: "user-approver" };
        throw new Error("Invalid token");
      },
    });

    const gateway = new GatewayServer({
      port: 0,
      store,
      spaceManager,
      roomManager,
      authMiddleware,
    });
    servers.push(gateway);
    const gwInfo = await gateway.start();

    // 1. Provision Space + RBAC members via /api/spaces HTTP routes (unauthenticated rejected 401)
    const unauthCreateRes = await fetch(`${gwInfo.url}/api/spaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: "space-e2e-unauth",
        name: "Unauthorized",
        ownerId: "user-owner",
      }),
    });
    expect(unauthCreateRes.status).toBe(401);

    const createRes = await fetch(`${gwInfo.url}/api/spaces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer jwt-owner",
      },
      body: JSON.stringify({
        spaceId: "space-e2e-multi",
        name: "Platform Architecture",
        ownerId: "user-owner",
        instructions: "Collaborate safely on platform RFCs.",
        egressPolicy: {
          mode: "allowlist",
          allowedDomains: ["api.github.com"],
          blockPrivateIps: true,
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const createdSpace = ((await createRes.json()) as {
      space: { egressPolicy: { mode: string; allowedDomains: string[] } };
    }).space;
    expect(createdSpace.egressPolicy.mode).toBe("allowlist");

    for (const [userId, role] of [
      ["user-editor-a", "editor"],
      ["user-editor-b", "editor"],
      ["user-viewer", "viewer"],
      ["user-approver", "approver"],
    ] as const) {
      const addRes = await fetch(
        `${gwInfo.url}/api/spaces/space-e2e-multi/members`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer jwt-owner",
          },
          body: JSON.stringify({ userId, role }),
        },
      );
      expect(addRes.status).toBe(201);
    }

    // 2. Multiplayer /ws RoomActor: CRDT convergence, viewer blocked, TTL lease fencing, conflict_preview, HITL
    const wsUrl = gwInfo.url.replace("http://", "ws://") + "/ws";
    await expect(openWs(wsUrl)).rejects.toThrow();
    const editorAClient = await openWs(wsUrl, "jwt-editor-a");
    const editorBClient = await openWs(wsUrl, "jwt-editor-b");
    const viewerClient = await openWs(wsUrl, "jwt-viewer");
    await editorAClient.nextMessage();
    await editorBClient.nextMessage();
    await viewerClient.nextMessage();

    editorAClient.ws.send(
      JSON.stringify({
        type: "room.join",
        spaceId: "space-e2e-multi",
        authorization: "Bearer jwt-editor-a",
      }),
    );
    editorBClient.ws.send(
      JSON.stringify({
        type: "room.join",
        spaceId: "space-e2e-multi",
        authorization: "Bearer jwt-editor-b",
      }),
    );
    viewerClient.ws.send(
      JSON.stringify({
        type: "room.join",
        spaceId: "space-e2e-multi",
        authorization: "Bearer jwt-viewer",
      }),
    );

    expect((await editorAClient.nextMessage()).type).toBe("room.joined");
    expect((await editorBClient.nextMessage()).type).toBe("room.joined");
    expect((await viewerClient.nextMessage()).type).toBe("room.joined");

    const docA = new Y.Doc();
    docA.getText("rfc").insert(0, "RFC-1: ");
    const updateA = Array.from(Y.encodeStateAsUpdate(docA));

    // Viewer blocked from CRDT write
    viewerClient.ws.send(
      JSON.stringify({
        type: "room.yjs_update",
        spaceId: "space-e2e-multi",
        update: updateA,
      }),
    );
    const viewerWriteErr = await viewerClient.nextMessage();
    expect(viewerWriteErr.type).toBe("error");
    expect(viewerWriteErr.status).toBe(403);

    // Editor A & Editor B send concurrent CRDT updates and converge
    editorAClient.ws.send(
      JSON.stringify({
        type: "room.yjs_update",
        spaceId: "space-e2e-multi",
        update: updateA,
      }),
    );
    expect((await editorAClient.nextMessage()).type).toBe("room.yjs_ack");
    expect((await editorBClient.nextMessage()).type).toBe("room.yjs_updated");
    expect((await viewerClient.nextMessage()).type).toBe("room.yjs_updated");

    const docB = new Y.Doc();
    docB.getText("rfc").insert(0, "Multi-region");
    const updateB = Array.from(Y.encodeStateAsUpdate(docB));
    editorBClient.ws.send(
      JSON.stringify({
        type: "room.yjs_update",
        spaceId: "space-e2e-multi",
        update: updateB,
      }),
    );
    expect((await editorBClient.nextMessage()).type).toBe("room.yjs_ack");
    expect((await editorAClient.nextMessage()).type).toBe("room.yjs_updated");
    expect((await viewerClient.nextMessage()).type).toBe("room.yjs_updated");

    const room = roomManager.getRoom("space-e2e-multi")!;
    const roomSnapshot = room.getYjsStateSnapshot();
    Y.applyUpdate(docA, roomSnapshot);
    Y.applyUpdate(docB, roomSnapshot);
    expect(docA.getText("rfc").toString()).toBe(docB.getText("rfc").toString());
    expect(docA.getText("rfc").toString()).toContain("RFC-1:");
    expect(docA.getText("rfc").toString()).toContain("Multi-region");

    // Lease fencing: TTL expiry + zombie write blocked
    const editorAIdentity: ActorIdentity = {
      actorId: "user-editor-a",
      actorType: "human",
      userId: "user-editor-a",
      spaceRole: "editor",
    };
    const editorBIdentity: ActorIdentity = {
      actorId: "user-editor-b",
      actorType: "human",
      userId: "user-editor-b",
      spaceRole: "editor",
    };
    const lease1 = room.acquireLease(
      editorAIdentity,
      "file:src/rfc.md#sec1",
      1_000,
      10_000,
    );
    const lease2 = room.acquireLease(
      editorBIdentity,
      "file:src/rfc.md#sec1",
      5_000,
      12_000,
    );
    expect(lease2.leaseEpoch).toBeGreaterThan(lease1.leaseEpoch);
    expect(() =>
      room.assertValidFencingToken(
        "file:src/rfc.md#sec1",
        lease1.leaseEpoch,
        editorAIdentity.actorId,
        12_500,
      ),
    ).toThrow(StaleLeaseEpochError);

    // Shadow-worktree conflict_preview on concurrent edit
    const patch1 = room.submitStagedPatch({
      actor: editorAIdentity,
      path: "src/app.ts",
      baseRevision: 1,
      headRevision: 1,
      unifiedDiff: "@@ -1 +1 @@\n-old\n+newA",
      hunks: [],
    });
    expect(patch1).toEqual({ status: "applied", newRevision: 2, content: "newA\n" });

    const patch2 = room.submitStagedPatch({
      actor: editorBIdentity,
      path: "src/app.ts",
      baseRevision: 1,
      headRevision: 2,
      unifiedDiff: "@@ -1 +1 @@\n-old\n+newB",
      hunks: [],
    });
    expect(patch2.status).toBe("conflict_preview");

    editorAClient.close();
    editorBClient.close();
    viewerClient.close();

    // 3. EgressProxy: SSRF 169.254.169.254 blocked + host-bound harness_ph_ swap + response scrub
    const spaceBlueprint = (await spaceManager.getSpace("space-e2e-multi"))!;
    const placeholderRegistry = new PlaceholderRegistry();
    const realToken = "ghp_e2e_secret_github_token_999999";
    const tokenVault: TokenVaultLike = {
      getScopedToken(connectorId, userId) {
        if (connectorId === "github" && userId === "user-owner") {
          return realToken;
        }
        return null;
      },
    };
    const placeholder = placeholderRegistry.issuePlaceholder({
      connectorId: "github",
      userId: "user-owner",
      allowedHosts: ["api.github.com"],
    });
    expect(placeholder.startsWith(PLACEHOLDER_PREFIX)).toBe(true);

    let upstreamAuthSeen = null as string | null;
    const proxy = new EgressProxy({
      policy: spaceBlueprint.egressPolicy,
      placeholderRegistry,
      tokenVault,
      upstreamFetch: async (_input, init) => {
        const headers = new Headers(init?.headers);
        upstreamAuthSeen = headers.get("authorization");
        return new Response(
          JSON.stringify({ ok: true, echoed: upstreamAuthSeen }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
    });
    proxies.push(proxy);
    const proxyAddr = await proxy.start();

    const ssrfRes = await fetch(proxyAddr.url, {
      headers: {
        "x-target-url": "http://169.254.169.254/latest/meta-data",
        authorization: `Bearer ${placeholder}`,
      },
    });
    expect(ssrfRes.status).toBe(403);
    expect(upstreamAuthSeen).toBeNull();

    const okRes = await fetch(proxyAddr.url, {
      headers: {
        "x-target-url": "https://api.github.com/user",
        authorization: `Bearer ${placeholder}`,
      },
    });
    expect(okRes.status).toBe(200);
    expect(upstreamAuthSeen).toBe(`Bearer ${realToken}`);
    const scrubbedBody = await okRes.text();
    expect(scrubbedBody).not.toContain(realToken);
    expect(scrubbedBody).toContain("[REDACTED]");

    // 4. SharedArtifactManager: RBAC ∩ ReBAC ACL isolation + etag + dual-identity audit_log
    const artifactManager = new SharedArtifactManager({ store });
    const ownerDoc = await artifactManager.writeArtifact({
      spaceId: "space-e2e-multi",
      path: "vault/board-notes.md",
      content: "Confidential acquisition target: Acme Corp",
      aclTag: "space:owner",
      expectedEtag: null,
      actorId: "user-owner",
      actorType: "human",
      onBehalfOfUserId: "user-owner",
    });
    expect(ownerDoc.etag).toBeTruthy();

    const memberDoc = await artifactManager.writeArtifact({
      spaceId: "space-e2e-multi",
      path: "rfcs/platform.md",
      content: "Architecture notes with sk-leakedsecret1234567890abcdef",
      aclTag: "space:member",
      expectedEtag: null,
      actorId: "coder-agent-e2e",
      actorType: "agent",
      onBehalfOfUserId: "user-editor-a",
      approvedByUserId: "user-approver",
      roomEpoch: lease2.leaseEpoch,
      provenanceRefs: ["ws:yjs-1", "lease:" + lease2.leaseId],
    });
    expect(memberDoc.content).toContain("[REDACTED]");
    expect(memberDoc.content).not.toContain("sk-leakedsecret1234567890abcdef");

    // Stale etag fails
    await expect(
      artifactManager.writeArtifact({
        spaceId: "space-e2e-multi",
        path: "rfcs/platform.md",
        content: "overwrite",
        expectedEtag: "wrong-etag",
        actorId: "user-editor-a",
        actorType: "human",
        onBehalfOfUserId: "user-editor-a",
      }),
    ).rejects.toThrow(EtagConflictError);

    // CoderAgent acting for viewer cannot see owner or member artifacts
    const viewerAgentPerms = evaluateEffectivePermissions("CoderAgent", "viewer");
    expect(viewerAgentPerms.write).toBe(false);
    expect(
      await artifactManager.searchArtifacts({
        spaceId: "space-e2e-multi",
        allowedAclTags: viewerAgentPerms.aclTags,
        query: "Acme",
      }),
    ).toEqual([]);
    expect(
      await artifactManager.readArtifact({
        spaceId: "space-e2e-multi",
        path: "vault/board-notes.md",
        allowedAclTags: viewerAgentPerms.aclTags,
      }),
    ).toBeNull();

    // Dual-identity audit log verified
    const audits = await artifactManager.listAuditTrail("space-e2e-multi");
    const agentAudit = audits.find((a) => a.actorAgentId === "coder-agent-e2e");
    expect(agentAudit).toBeDefined();
    expect(agentAudit!.onBehalfOfUserId).toBe("user-editor-a");
    expect(agentAudit!.approvedByUserId).toBe("user-approver");
    expect(agentAudit!.roomEpoch).toBe(lease2.leaseEpoch);

    // 5. AutoDream consolidation + audit provenance
    const dream = new AutoDreamConsolidator({
      stateDir: join(dir, "dream-state"),
      workspaceDir: join(dir, "dream-workspace"),
      minIntervalMs: 0,
      minSessions: 2,
      artifactManager,
    });
    dream.recordSessionTouched("e2e-s1");
    dream.recordSessionTouched("e2e-s2");
    const dreamResult = await dream.run({
      recentSignals: ["Converged RFC-1 with Multi-region notes"],
      spaceId: "space-e2e-multi",
      actorId: "autodream-e2e",
      onBehalfOfUserId: "user-owner",
    });
    expect(dreamResult.ran).toBe(true);
    expect(dreamResult.phasesCompleted).toEqual([
      "orient",
      "gather",
      "consolidate",
      "prune_reindex",
    ]);

    // 6. StreamCoalescer: ANSI-stripped Telegram HITL status card
    const cards: CoalescedCard[] = [];
    const coalescer = new StreamCoalescer({
      flushIntervalMs: 50,
      maxChars: 500,
      onFlush: (card) => {
        cards.push(card);
      },
    });
    coalescer.push("\x1b[32m[Space: Platform Architecture]\x1b[0m ");
    coalescer.push("\x1b[1mTests passing\x1b[0m — awaiting approval\r\n");
    await coalescer.flushNow();
    coalescer.dispose();

    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toBe(
      "[Space: Platform Architecture] Tests passing — awaiting approval\n",
    );
    expect(cards[0]!.text).not.toContain("\x1b");
    expect(cards[0]!.actions.map((a) => a.id)).toEqual(["approve", "abort"]);
  });
});

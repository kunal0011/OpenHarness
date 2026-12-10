import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CloudStorageAdapter,
  EtagConflictError,
  LocalSqliteStorageAdapter,
  SqliteStore,
  type FirestoreClientLike,
  type FirestoreQueryOptions,
  type FirestoreTransactionLike,
  type GcsBucketLike,
  type GcsObjectInfo,
  type StorageAdapter,
} from "../src/index";

class InMemoryFirestoreFake implements FirestoreClientLike {
  readonly collections = new Map<string, Map<string, Record<string, unknown>>>();
  readonly queryLog: Array<{ collection: string; options?: FirestoreQueryOptions }> = [];
  private txChain: Promise<unknown> = Promise.resolve();

  private getCol(name: string): Map<string, Record<string, unknown>> {
    let col = this.collections.get(name);
    if (!col) {
      col = new Map();
      this.collections.set(name, col);
    }
    return col;
  }

  async getDoc<T extends Record<string, unknown>>(
    collection: string,
    docId: string,
  ): Promise<T | null> {
    const doc = this.getCol(collection).get(docId);
    return doc ? (structuredClone(doc) as T) : null;
  }

  async setDoc(
    collection: string,
    docId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    this.getCol(collection).set(docId, structuredClone(data));
  }

  async updateDoc(
    collection: string,
    docId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const col = this.getCol(collection);
    const existing = col.get(docId);
    if (!existing) {
      throw new Error(`Document '${collection}/${docId}' does not exist`);
    }
    col.set(docId, { ...structuredClone(existing), ...structuredClone(patch) });
  }

  async deleteDoc(collection: string, docId: string): Promise<void> {
    this.getCol(collection).delete(docId);
  }

  async queryCollection<T extends Record<string, unknown>>(
    collection: string,
    options?: FirestoreQueryOptions,
  ): Promise<T[]> {
    this.queryLog.push({ collection, options: structuredClone(options) });
    let items = Array.from(this.getCol(collection).values()).map((d) =>
      structuredClone(d),
    );

    if (options?.filters) {
      for (const f of options.filters) {
        items = items.filter((doc) => {
          const val = doc[f.field];
          switch (f.op) {
            case "==":
              return val === f.value;
            case "!=":
              return val !== f.value;
            case ">":
              return typeof val === "number" && typeof f.value === "number" && val > f.value;
            case ">=":
              return typeof val === "number" && typeof f.value === "number" && val >= f.value;
            case "<":
              return typeof val === "number" && typeof f.value === "number" && val < f.value;
            case "<=":
              return typeof val === "number" && typeof f.value === "number" && val <= f.value;
            case "in":
              return Array.isArray(f.value) && f.value.includes(val);
            case "array-contains":
              return Array.isArray(val) && val.includes(f.value);
            default:
              return false;
          }
        });
      }
    }

    if (options?.orderBy && options.orderBy.length > 0) {
      items.sort((a, b) => {
        for (const order of options.orderBy!) {
          const av = a[order.field];
          const bv = b[order.field];
          const dir = order.direction === "desc" ? -1 : 1;
          if (av === bv) continue;
          if (av === undefined || av === null) return -1 * dir;
          if (bv === undefined || bv === null) return 1 * dir;
          if (typeof av === "number" && typeof bv === "number") {
            return (av - bv) * dir;
          }
          return String(av).localeCompare(String(bv)) * dir;
        }
        return 0;
      });
    }

    if (options?.limit !== undefined) {
      items = items.slice(0, options.limit);
    }

    return items as T[];
  }

  async runTransaction<R>(
    fn: (tx: FirestoreTransactionLike) => Promise<R>,
  ): Promise<R> {
    const run = async (): Promise<R> => {
      const tx: FirestoreTransactionLike = {
        get: (collection, docId) => this.getDoc(collection, docId),
        set: (collection, docId, data) => this.setDoc(collection, docId, data),
        update: (collection, docId, patch) => this.updateDoc(collection, docId, patch),
        delete: (collection, docId) => this.deleteDoc(collection, docId),
      };
      return await fn(tx);
    };
    const next = this.txChain.then(run, run);
    this.txChain = next.catch(() => undefined);
    return next;
  }
}

class InMemoryGcsFake implements GcsBucketLike {
  readonly objects = new Map<
    string,
    { data: Uint8Array; contentType?: string; metadata?: Record<string, string>; updatedAt: number }
  >();
  readonly downloadCalls: string[] = [];

  async uploadObject(
    key: string,
    data: Uint8Array | string,
    options?: { contentType?: string; metadata?: Record<string, string> },
  ): Promise<void> {
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    this.objects.set(key, {
      data: bytes,
      contentType: options?.contentType,
      metadata: options?.metadata ? { ...options.metadata } : undefined,
      updatedAt: Date.now(),
    });
  }

  async downloadObject(key: string): Promise<Uint8Array | null> {
    this.downloadCalls.push(key);
    const entry = this.objects.get(key);
    return entry ? new Uint8Array(entry.data) : null;
  }

  async deleteObject(key: string): Promise<boolean> {
    return this.objects.delete(key);
  }

  async listObjects(prefix = ""): Promise<GcsObjectInfo[]> {
    const results: GcsObjectInfo[] = [];
    for (const [key, entry] of this.objects.entries()) {
      if (key.startsWith(prefix)) {
        results.push({
          key,
          size: entry.data.byteLength,
          contentType: entry.contentType,
          updatedAt: entry.updatedAt,
          metadata: entry.metadata,
        });
      }
    }
    return results.sort((a, b) => a.key.localeCompare(b.key));
  }
}

async function runStorageAdapterParitySuite(
  createAdapter: () => { adapter: StorageAdapter; cleanup: () => void },
) {
  const { adapter, cleanup } = createAdapter();
  try {
    // 1. Sessions CRUD
    const created = await adapter.createSession({
      id: "sess-1",
      title: "Initial Session",
      channel: "web",
      workspaceDir: "/tmp/ws",
      metadata: { env: "cloud" },
    });
    expect(created.id).toBe("sess-1");
    expect(created.title).toBe("Initial Session");
    expect(created.metadata).toEqual({ env: "cloud" });

    const fetched = await adapter.getSession("sess-1");
    expect(fetched?.title).toBe("Initial Session");

    const updated = await adapter.updateSession("sess-1", {
      title: "Updated Session",
      headEntryId: "entry-9",
    });
    expect(updated?.title).toBe("Updated Session");
    expect(updated?.headEntryId).toBe("entry-9");

    const list = await adapter.listSessions(10);
    expect(list.map((s) => s.id)).toContain("sess-1");

    // 2. Spaces & Members CRUD
    const space = await adapter.createSpace({
      spaceId: "space-1",
      name: "Cloud Space",
      ownerId: "user-owner",
      instructions: "Stay safe",
    });
    expect(space.spaceId).toBe("space-1");

    const updatedSpace = await adapter.updateSpace("space-1", {
      egressPolicy: { mode: "allowlist", allowedDomains: ["api.example.com"] },
    });
    expect(updatedSpace?.egressPolicy).toEqual({
      mode: "allowlist",
      allowedDomains: ["api.example.com"],
      blockPrivateIps: true,
    });

    await adapter.upsertSpaceMember("space-1", "user-owner", "owner", 100);
    await adapter.upsertSpaceMember("space-1", "user-ed", "editor", 200);
    expect(await adapter.getSpaceMemberRole("space-1", "user-ed")).toBe("editor");
    expect((await adapter.listSpaceMembers("space-1")).map((m) => m.userId)).toEqual([
      "user-owner",
      "user-ed",
    ]);
    expect(await adapter.removeSpaceMember("space-1", "user-ed")).toBe(true);
    expect(await adapter.getSpaceMemberRole("space-1", "user-ed")).toBeNull();

    // 3. Custom Registries
    const reg = await adapter.upsertCustomRegistry({
      name: "corp-plugins",
      source: { type: "git", url: "https://example.com/plugins.git" },
      scope: "managed",
      addedBy: "admin",
    });
    expect(reg.name).toBe("corp-plugins");
    expect((await adapter.getCustomRegistry("corp-plugins"))?.scope).toBe("managed");
    expect(await adapter.listCustomRegistries("managed")).toHaveLength(1);
    expect(await adapter.deleteCustomRegistry("corp-plugins")).toBe(true);
    expect(await adapter.getCustomRegistry("corp-plugins")).toBeNull();

    // 4. Checkpoints
    const cp = await adapter.insertCheckpoint({
      id: "cp-1",
      sessionId: "sess-1",
      entryId: "entry-9",
      filesChanged: ["src/index.ts"],
      promptPreview: "Implement adapter",
      createdAt: 1000,
    });
    expect(cp.id).toBe("cp-1");
    expect((await adapter.getCheckpoint("cp-1"))?.filesChanged).toEqual(["src/index.ts"]);
    expect(await adapter.listCheckpoints("sess-1")).toHaveLength(1);

    // 5. Shared Artifacts (ETag optimistic locking + ACL filtering)
    const art1 = await adapter.upsertSharedArtifact({
      spaceId: "space-1",
      path: "docs/secret.md",
      content: "Owner confidential roadmap",
      aclTag: "space:owner",
      expectedEtag: null,
      updatedByActorId: "agent-1",
      onBehalfOfUserId: "user-owner",
    });
    const art2 = await adapter.upsertSharedArtifact({
      spaceId: "space-1",
      path: "docs/public.md",
      content: "Public architecture notes",
      aclTag: "space:viewer",
      expectedEtag: null,
      updatedByActorId: "agent-1",
      onBehalfOfUserId: "user-owner",
    });

    await expect(
      Promise.resolve(
        adapter.upsertSharedArtifact({
          spaceId: "space-1",
          path: "docs/public.md",
          content: "Overwrite without etag",
          expectedEtag: "wrong-etag",
          updatedByActorId: "agent-2",
          onBehalfOfUserId: "user-owner",
        }),
      ),
    ).rejects.toBeInstanceOf(EtagConflictError);

    const art2Updated = await adapter.upsertSharedArtifact({
      spaceId: "space-1",
      path: "docs/public.md",
      content: "Public architecture notes v2",
      expectedEtag: art2.etag,
      updatedByActorId: "agent-2",
      onBehalfOfUserId: "user-owner",
    });
    expect(art2Updated.etag).not.toBe(art2.etag);
    expect(art2Updated.content).toBe("Public architecture notes v2");

    expect(
      await adapter.getSharedArtifact("space-1", "docs/secret.md", ["space:viewer"]),
    ).toBeNull();
    expect(
      (await adapter.getSharedArtifact("space-1", "docs/secret.md", ["space:owner"]))
        ?.id,
    ).toBe(art1.id);

    const viewerResults = await adapter.querySharedArtifacts({
      spaceId: "space-1",
      allowedAclTags: ["space:viewer"],
    });
    expect(viewerResults.map((a) => a.path)).toEqual(["docs/public.md"]);

    // 6. Audit logs
    await adapter.appendAuditLog({
      eventId: "audit-1",
      spaceId: "space-1",
      onBehalfOfUserId: "user-owner",
      actionType: "artifact.write",
      targetResource: "docs/public.md",
      timestamp: 500,
    });
    const audits = await adapter.listAuditLogs({ spaceId: "space-1" });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.eventId).toBe("audit-1");

    // 7. Event Replay Log
    await adapter.appendEventLog("sess-1", 1, { type: "turn.started", n: 1 }, 100);
    await adapter.appendEventLog("sess-2", 2, { type: "turn.started", n: 2 }, 200);
    await adapter.appendEventLog("sess-1", 3, { type: "text.delta", n: 3 }, 300);

    const replayedSess1 = await adapter.listEventsSince("sess-1", 1, 50);
    expect(replayedSess1.map((e) => e.eventId)).toEqual([3]);
    expect(replayedSess1[0]?.event).toEqual({ type: "text.delta", n: 3 });

    const replayedAll = await adapter.listEventsSince(undefined, 0, 50);
    expect(replayedAll.map((e) => e.eventId)).toEqual([1, 2, 3]);

    // 8. Delete space & session
    expect(await adapter.deleteSpace("space-1")).toBe(true);
    expect(await adapter.getSpace("space-1")).toBeNull();
    expect(await adapter.listSpaceMembers("space-1")).toEqual([]);
    expect(await adapter.deleteSession("sess-1")).toBe(true);
    expect(await adapter.getSession("sess-1")).toBeNull();
  } finally {
    cleanup();
  }
}

describe("CloudStorageAdapter (Firestore + GCS) & LocalSqliteStorageAdapter", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("LocalSqliteStorageAdapter passes full StorageAdapter parity suite", async () => {
    await runStorageAdapterParitySuite(() => {
      const dir = mkdtempSync(join(tmpdir(), "harness-local-adapter-"));
      tempDirs.push(dir);
      const store = new SqliteStore(join(dir, "harness.db"));
      const adapter = new LocalSqliteStorageAdapter(store);
      return {
        adapter,
        cleanup: () => store.close(),
      };
    });
  });

  test("CloudStorageAdapter passes full StorageAdapter parity suite", async () => {
    await runStorageAdapterParitySuite(() => {
      const firestore = new InMemoryFirestoreFake();
      const gcs = new InMemoryGcsFake();
      const adapter = new CloudStorageAdapter({ firestore, gcs });
      return {
        adapter,
        cleanup: () => {},
      };
    });
  });

  test("CloudStorageAdapter stores metadata in Firestore and offloads heavy blobs/bodies to GCS", async () => {
    const firestore = new InMemoryFirestoreFake();
    const gcs = new InMemoryGcsFake();
    const adapter = new CloudStorageAdapter({
      firestore,
      gcs,
      inlineArtifactThresholdBytes: 64,
    });

    // Heavy transcript upload & download
    const transcriptKey = await adapter.uploadTranscript(
      "sess-cloud-1",
      JSON.stringify({ entries: ["turn-1", "turn-2"] }),
    );
    expect(gcs.objects.has(transcriptKey)).toBe(true);
    const downloadedTranscript = await adapter.downloadTranscript("sess-cloud-1");
    expect(new TextDecoder().decode(downloadedTranscript!)).toContain("turn-2");

    // Litestream/ShadowGit snapshot bundle upload & download
    const bundleBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const bundleKey = await adapter.uploadSnapshotBundle("wal/frame-001.tar.zst", bundleBytes);
    expect(gcs.objects.has(bundleKey)).toBe(true);
    const downloadedBundle = await adapter.downloadSnapshotBundle("wal/frame-001.tar.zst");
    expect(Array.from(downloadedBundle!)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // Large shared artifact body (> 64 bytes) is offloaded to GCS, metadata kept in Firestore
    const largeBody = "A".repeat(256);
    const saved = await adapter.upsertSharedArtifact({
      spaceId: "space-gcs",
      path: "specs/large.md",
      content: largeBody,
      aclTag: "space:editor",
      expectedEtag: null,
      updatedByActorId: "coder-1",
      onBehalfOfUserId: "user-1",
    });
    expect(saved.content).toBe(largeBody);

    const firestoreCol = firestore.collections.get("shared_artifacts");
    expect(firestoreCol?.size).toBe(1);
    const storedMeta = Array.from(firestoreCol!.values())[0]!;
    expect(typeof storedMeta.gcsBodyKey).toBe("string");
    expect(storedMeta.content).toBe("");
    expect(gcs.objects.has(storedMeta.gcsBodyKey as string)).toBe(true);

    // Pre-retrieval ACL isolation: unauthorized ACL never downloads GCS body!
    gcs.downloadCalls.length = 0;
    const denied = await adapter.getSharedArtifact("space-gcs", "specs/large.md", [
      "space:viewer",
    ]);
    expect(denied).toBeNull();
    expect(gcs.downloadCalls).toHaveLength(0);

    // Verify Firestore query included pre-retrieval aclTag filter
    const lastQuery = firestore.queryLog[firestore.queryLog.length - 1]!;
    expect(lastQuery.collection).toBe("shared_artifacts");
    expect(lastQuery.options?.filters).toContainEqual({
      field: "aclTag",
      op: "in",
      value: ["space:viewer"],
    });

    // Authorized ACL hydrates body from GCS
    const allowed = await adapter.getSharedArtifact("space-gcs", "specs/large.md", [
      "space:editor",
    ]);
    expect(allowed?.content).toBe(largeBody);
    expect(gcs.downloadCalls).toHaveLength(1);
  });

  test("CloudStorageAdapter enforces EtagConflictError inside runTransaction on concurrent writes", async () => {
    const firestore = new InMemoryFirestoreFake();
    const gcs = new InMemoryGcsFake();
    const adapter = new CloudStorageAdapter({ firestore, gcs });

    const initial = await adapter.upsertSharedArtifact({
      spaceId: "space-tx",
      path: "memory.md",
      content: "v1",
      expectedEtag: null,
      updatedByActorId: "agent-a",
      onBehalfOfUserId: "user-1",
    });

    // Two concurrent writers racing on the same initial.etag — one succeeds, one throws EtagConflictError
    const results = await Promise.allSettled([
      adapter.upsertSharedArtifact({
        spaceId: "space-tx",
        path: "memory.md",
        content: "v2-a",
        expectedEtag: initial.etag,
        updatedByActorId: "agent-a",
        onBehalfOfUserId: "user-1",
      }),
      adapter.upsertSharedArtifact({
        spaceId: "space-tx",
        path: "memory.md",
        content: "v2-b",
        expectedEtag: initial.etag,
        updatedByActorId: "agent-b",
        onBehalfOfUserId: "user-1",
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      EtagConflictError,
    );
  });
});

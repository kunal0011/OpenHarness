import { createHash } from "node:crypto";
import {
  createDefaultSpaceEgressPolicy,
  type ChannelSource,
  type CreateSpaceInput,
  type SessionId,
  type SpaceBlueprint,
  type SpaceEgressPolicy,
  type SpaceMember,
  type SpaceRole,
  type UpdateSpaceInput,
} from "@harness/core";
import {
  EtagConflictError,
  type AppendAuditLogInput,
  type AuditLogRecord,
  type CheckpointRecord,
  type CreateCheckpointRecordInput,
  type CreateSessionInput,
  type CustomRegistryRecord,
  type ListAuditLogsInput,
  type QuerySharedArtifactsInput,
  type SessionRecord,
  type SharedArtifactRecord,
  type UpdateSessionInput,
  type UpsertCustomRegistryInput,
  type UpsertSharedArtifactInput,
} from "./sqlite-store";
import type { EventLogEntry, StorageAdapter } from "./storage-adapter";

/** Filter predicate accepted by {@link FirestoreClientLike.queryCollection}. */
export interface FirestoreQueryFilter {
  field: string;
  op: "==" | "!=" | ">" | ">=" | "<" | "<=" | "in" | "array-contains";
  value: unknown;
}

/** Query options accepted by {@link FirestoreClientLike.queryCollection}. */
export interface FirestoreQueryOptions {
  filters?: FirestoreQueryFilter[];
  orderBy?: Array<{ field: string; direction?: "asc" | "desc" }>;
  limit?: number;
}

/** Structural transaction context passed into `FirestoreClientLike.runTransaction`. */
export interface FirestoreTransactionLike {
  get<T extends Record<string, unknown>>(
    collection: string,
    docId: string,
  ): Promise<T | null>;
  set(
    collection: string,
    docId: string,
    data: Record<string, unknown>,
  ): Promise<void>;
  update(
    collection: string,
    docId: string,
    patch: Record<string, unknown>,
  ): Promise<void>;
  delete(collection: string, docId: string): Promise<void>;
}

/**
 * Injectable structural interface for Cloud Firestore clients (e.g., REST adapter,
 * `@google-cloud/firestore`, or in-memory test fakes) keeping `@harness/storage`
 * free of native GCP SDK dependencies for portable `bun build --compile` binaries.
 */
export interface FirestoreClientLike {
  getDoc<T extends Record<string, unknown>>(
    collection: string,
    docId: string,
  ): Promise<T | null>;
  setDoc(
    collection: string,
    docId: string,
    data: Record<string, unknown>,
  ): Promise<void>;
  updateDoc(
    collection: string,
    docId: string,
    patch: Record<string, unknown>,
  ): Promise<void>;
  deleteDoc(collection: string, docId: string): Promise<void>;
  queryCollection<T extends Record<string, unknown>>(
    collection: string,
    options?: FirestoreQueryOptions,
  ): Promise<T[]>;
  runTransaction<R>(fn: (tx: FirestoreTransactionLike) => Promise<R>): Promise<R>;
}

/** Object metadata returned by {@link GcsBucketLike.listObjects}. */
export interface GcsObjectInfo {
  key: string;
  size?: number;
  contentType?: string;
  updatedAt?: number;
  metadata?: Record<string, string>;
}

/**
 * Injectable structural interface for Google Cloud Storage buckets.
 */
export interface GcsBucketLike {
  uploadObject(
    key: string,
    data: Uint8Array | string,
    options?: { contentType?: string; metadata?: Record<string, string> },
  ): Promise<void>;
  downloadObject(key: string): Promise<Uint8Array | null>;
  deleteObject(key: string): Promise<boolean | void>;
  listObjects(prefix?: string): Promise<GcsObjectInfo[]>;
}

/** Configuration options for {@link CloudStorageAdapter}. */
export interface CloudStorageAdapterOptions {
  firestore: FirestoreClientLike;
  gcs: GcsBucketLike;
  collectionPrefix?: string;
  gcsPrefix?: string;
  /** Shared artifact bodies larger than this byte size are offloaded to GCS. Defaults to 32768 bytes. */
  inlineArtifactThresholdBytes?: number;
}

const DEFAULT_INLINE_ARTIFACT_THRESHOLD_BYTES = 32_768;
const FIRESTORE_IN_FILTER_MAX = 30;

interface FirestoreSharedArtifactDoc extends Record<string, unknown> {
  id: string;
  spaceId: string;
  path: string;
  content: string;
  gcsBodyKey: string | null;
  contentHash: string;
  etag: string;
  aclTag: string;
  updatedByActorId: string;
  onBehalfOfUserId: string;
  approvedByUserId: string | null;
  createdAt: number;
  updatedAt: number;
}

function encodeCompositeId(left: string, right: string): string {
  return `${encodeURIComponent(left)}__${encodeURIComponent(right)}`;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function toSessionRecord(doc: Record<string, unknown>): SessionRecord {
  return {
    id: String(doc.id),
    title: typeof doc.title === "string" ? doc.title : null,
    channel: (typeof doc.channel === "string"
      ? doc.channel
      : "cli") as ChannelSource,
    workspaceDir: typeof doc.workspaceDir === "string" ? doc.workspaceDir : null,
    headEntryId: typeof doc.headEntryId === "string" ? doc.headEntryId : null,
    createdAt: Number(doc.createdAt ?? 0),
    updatedAt: Number(doc.updatedAt ?? 0),
    metadata:
      doc.metadata &&
      typeof doc.metadata === "object" &&
      !Array.isArray(doc.metadata)
        ? (doc.metadata as Record<string, unknown>)
        : null,
  };
}

function toSpaceBlueprint(doc: Record<string, unknown>): SpaceBlueprint {
  const defaults = createDefaultSpaceEgressPolicy();
  const rawPolicy =
    doc.egressPolicy && typeof doc.egressPolicy === "object"
      ? (doc.egressPolicy as Partial<SpaceEgressPolicy>)
      : {};
  return {
    spaceId: String(doc.spaceId),
    name: String(doc.name ?? ""),
    ...(typeof doc.description === "string"
      ? { description: doc.description }
      : {}),
    instructions: String(doc.instructions ?? ""),
    imageHash: String(doc.imageHash ?? ""),
    egressPolicy: {
      mode:
        rawPolicy.mode === "deny_all" || rawPolicy.mode === "allowlist"
          ? rawPolicy.mode
          : defaults.mode,
      allowedDomains: Array.isArray(rawPolicy.allowedDomains)
        ? [...rawPolicy.allowedDomains]
        : [...defaults.allowedDomains],
      blockPrivateIps:
        typeof rawPolicy.blockPrivateIps === "boolean"
          ? rawPolicy.blockPrivateIps
          : defaults.blockPrivateIps,
    },
    pinnedDocs: Array.isArray(doc.pinnedDocs)
      ? (doc.pinnedDocs as SpaceBlueprint["pinnedDocs"]).map((d) => ({ ...d }))
      : [],
    mcpConnectorIds: Array.isArray(doc.mcpConnectorIds)
      ? [...(doc.mcpConnectorIds as string[])]
      : [],
    cronTriggers: Array.isArray(doc.cronTriggers)
      ? [...(doc.cronTriggers as string[])]
      : [],
    ownerId: String(doc.ownerId ?? ""),
    createdAt: Number(doc.createdAt ?? 0),
    updatedAt: Number(doc.updatedAt ?? 0),
  };
}

/**
 * Cloud Run `StorageAdapter` splitting persistence across:
 * - **Firestore**: high-concurrency mutable metadata (sessions, spaces, members,
 *   registries, checkpoints metadata, event replay log, shared artifact metadata & ACLs)
 * - **GCS**: heavy blobs (transcript archives, Litestream/ShadowGit snapshot bundles,
 *   and large shared artifact bodies) so Firestore stays well within Always Free limits.
 */
export class CloudStorageAdapter implements StorageAdapter {
  private readonly firestore: FirestoreClientLike;
  private readonly gcs: GcsBucketLike;
  private readonly collectionPrefix: string;
  private readonly gcsPrefix: string;
  private readonly inlineArtifactThresholdBytes: number;
  private readonly textDecoder = new TextDecoder();

  constructor(options: CloudStorageAdapterOptions) {
    this.firestore = options.firestore;
    this.gcs = options.gcs;
    this.collectionPrefix = options.collectionPrefix ?? "";
    this.gcsPrefix = options.gcsPrefix ?? "";
    this.inlineArtifactThresholdBytes =
      options.inlineArtifactThresholdBytes ??
      DEFAULT_INLINE_ARTIFACT_THRESHOLD_BYTES;
  }

  private col(name: string): string {
    return `${this.collectionPrefix}${name}`;
  }

  private objectKey(relativeKey: string): string {
    const clean = relativeKey.replace(/^\/+/, "");
    return `${this.gcsPrefix}${clean}`;
  }

  // ---------------------------------------------------------------------------
  // Heavy Blob Helpers (GCS)
  // ---------------------------------------------------------------------------

  /** Uploads a JSONL/JSON session transcript archive to GCS and returns its object key. */
  async uploadTranscript(
    sessionId: SessionId,
    data: Uint8Array | string,
  ): Promise<string> {
    const key = this.objectKey(
      `transcripts/${encodeURIComponent(sessionId)}.jsonl`,
    );
    await this.gcs.uploadObject(key, data, {
      contentType: "application/x-ndjson",
      metadata: { sessionId },
    });
    return key;
  }

  /** Downloads a session transcript archive from GCS, or null if absent. */
  async downloadTranscript(sessionId: SessionId): Promise<Uint8Array | null> {
    const key = this.objectKey(
      `transcripts/${encodeURIComponent(sessionId)}.jsonl`,
    );
    return this.gcs.downloadObject(key);
  }

  /** Uploads a Litestream WAL or ShadowGit snapshot bundle to GCS and returns its key. */
  async uploadSnapshotBundle(key: string, bytes: Uint8Array): Promise<string> {
    const normalizedKey = this.objectKey(`snapshots/${key.replace(/^\/+/, "")}`);
    await this.gcs.uploadObject(normalizedKey, bytes, {
      contentType: "application/octet-stream",
    });
    return normalizedKey;
  }

  /** Downloads a Litestream WAL or ShadowGit snapshot bundle from GCS, or null if absent. */
  async downloadSnapshotBundle(key: string): Promise<Uint8Array | null> {
    const normalizedKey = this.objectKey(`snapshots/${key.replace(/^\/+/, "")}`);
    return this.gcs.downloadObject(normalizedKey);
  }

  // ---------------------------------------------------------------------------
  // Sessions (Firestore)
  // ---------------------------------------------------------------------------

  async createSession(input: CreateSessionInput = {}): Promise<SessionRecord> {
    const now = Date.now();
    const record: SessionRecord = {
      id: input.id ?? crypto.randomUUID(),
      title: input.title ?? null,
      channel: input.channel ?? "cli",
      workspaceDir: input.workspaceDir ?? null,
      headEntryId: input.headEntryId ?? null,
      createdAt: now,
      updatedAt: now,
      metadata: input.metadata ?? null,
    };
    await this.firestore.setDoc(
      this.col("sessions"),
      record.id,
      record as unknown as Record<string, unknown>,
    );
    return record;
  }

  async getSession(id: SessionId): Promise<SessionRecord | null> {
    const doc = await this.firestore.getDoc(this.col("sessions"), id);
    return doc ? toSessionRecord(doc) : null;
  }

  async updateSession(
    id: SessionId,
    patch: UpdateSessionInput,
  ): Promise<SessionRecord | null> {
    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get(this.col("sessions"), id);
      if (!existing) {
        return null;
      }
      const next: SessionRecord = {
        ...toSessionRecord(existing),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.channel !== undefined ? { channel: patch.channel } : {}),
        ...(patch.workspaceDir !== undefined
          ? { workspaceDir: patch.workspaceDir }
          : {}),
        ...(patch.headEntryId !== undefined
          ? { headEntryId: patch.headEntryId }
          : {}),
        ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
        updatedAt: Date.now(),
      };
      await tx.set(
        this.col("sessions"),
        id,
        next as unknown as Record<string, unknown>,
      );
      return next;
    });
  }

  async listSessions(limit = 50): Promise<SessionRecord[]> {
    const docs = await this.firestore.queryCollection(this.col("sessions"), {
      orderBy: [{ field: "updatedAt", direction: "desc" }],
      limit,
    });
    return docs.map(toSessionRecord);
  }

  async deleteSession(id: SessionId): Promise<boolean> {
    const existing = await this.firestore.getDoc(this.col("sessions"), id);
    if (!existing) {
      return false;
    }
    await this.firestore.deleteDoc(this.col("sessions"), id);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Spaces & Members (Firestore)
  // ---------------------------------------------------------------------------

  async createSpace(input: CreateSpaceInput): Promise<SpaceBlueprint> {
    const now = Date.now();
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? createdAt;
    const spaceId = input.spaceId ?? crypto.randomUUID();
    const defaults = createDefaultSpaceEgressPolicy();
    const space: SpaceBlueprint = {
      spaceId,
      name: input.name,
      ...(input.description !== undefined && input.description !== null
        ? { description: input.description }
        : {}),
      instructions: input.instructions ?? "",
      imageHash: input.imageHash ?? "",
      egressPolicy: {
        mode: input.egressPolicy?.mode ?? defaults.mode,
        allowedDomains: [
          ...(input.egressPolicy?.allowedDomains ?? defaults.allowedDomains),
        ],
        blockPrivateIps:
          input.egressPolicy?.blockPrivateIps ?? defaults.blockPrivateIps,
      },
      pinnedDocs: input.pinnedDocs ? input.pinnedDocs.map((d) => ({ ...d })) : [],
      mcpConnectorIds: input.mcpConnectorIds ? [...input.mcpConnectorIds] : [],
      cronTriggers: input.cronTriggers ? [...input.cronTriggers] : [],
      ownerId: input.ownerId,
      createdAt,
      updatedAt,
    };

    await this.firestore.setDoc(
      this.col("spaces"),
      spaceId,
      space as unknown as Record<string, unknown>,
    );
    return space;
  }

  async getSpace(spaceId: string): Promise<SpaceBlueprint | null> {
    const doc = await this.firestore.getDoc(this.col("spaces"), spaceId);
    return doc ? toSpaceBlueprint(doc) : null;
  }

  async listSpaces(): Promise<SpaceBlueprint[]> {
    const docs = await this.firestore.queryCollection(this.col("spaces"), {
      orderBy: [{ field: "updatedAt", direction: "desc" }],
    });
    return docs.map(toSpaceBlueprint);
  }

  async updateSpace(
    spaceId: string,
    patch: UpdateSpaceInput,
  ): Promise<SpaceBlueprint | null> {
    return this.firestore.runTransaction(async (tx) => {
      const existingDoc = await tx.get(this.col("spaces"), spaceId);
      if (!existingDoc) {
        return null;
      }
      const existing = toSpaceBlueprint(existingDoc);
      const mergedPolicy: SpaceEgressPolicy = patch.egressPolicy
        ? {
            mode: patch.egressPolicy.mode ?? existing.egressPolicy.mode,
            allowedDomains: patch.egressPolicy.allowedDomains
              ? [...patch.egressPolicy.allowedDomains]
              : [...existing.egressPolicy.allowedDomains],
            blockPrivateIps:
              patch.egressPolicy.blockPrivateIps ??
              existing.egressPolicy.blockPrivateIps,
          }
        : existing.egressPolicy;

      const updated: SpaceBlueprint = {
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.instructions !== undefined
          ? { instructions: patch.instructions }
          : {}),
        ...(patch.imageHash !== undefined ? { imageHash: patch.imageHash } : {}),
        ...(patch.ownerId !== undefined ? { ownerId: patch.ownerId } : {}),
        ...(patch.pinnedDocs !== undefined
          ? { pinnedDocs: patch.pinnedDocs.map((d) => ({ ...d })) }
          : {}),
        ...(patch.mcpConnectorIds !== undefined
          ? { mcpConnectorIds: [...patch.mcpConnectorIds] }
          : {}),
        ...(patch.cronTriggers !== undefined
          ? { cronTriggers: [...patch.cronTriggers] }
          : {}),
        egressPolicy: mergedPolicy,
        updatedAt: Date.now(),
      };

      if (patch.description === null) {
        delete updated.description;
      } else if (patch.description !== undefined) {
        updated.description = patch.description;
      }

      await tx.set(
        this.col("spaces"),
        spaceId,
        updated as unknown as Record<string, unknown>,
      );
      return updated;
    });
  }

  async deleteSpace(spaceId: string): Promise<boolean> {
    const existing = await this.firestore.getDoc(this.col("spaces"), spaceId);
    if (!existing) {
      return false;
    }
    const members = await this.listSpaceMembers(spaceId);
    for (const member of members) {
      await this.firestore.deleteDoc(
        this.col("space_members"),
        encodeCompositeId(spaceId, member.userId),
      );
    }
    await this.firestore.deleteDoc(this.col("spaces"), spaceId);
    return true;
  }

  async upsertSpaceMember(
    spaceId: string,
    userId: string,
    role: SpaceRole,
    addedAt?: number,
  ): Promise<SpaceMember> {
    const docId = encodeCompositeId(spaceId, userId);
    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get(this.col("space_members"), docId);
      const record: SpaceMember = {
        spaceId,
        userId,
        role,
        addedAt:
          typeof existing?.addedAt === "number"
            ? existing.addedAt
            : (addedAt ?? Date.now()),
      };
      await tx.set(
        this.col("space_members"),
        docId,
        record as unknown as Record<string, unknown>,
      );
      return record;
    });
  }

  async listSpaceMembers(spaceId: string): Promise<SpaceMember[]> {
    const docs = await this.firestore.queryCollection(
      this.col("space_members"),
      {
        filters: [{ field: "spaceId", op: "==", value: spaceId }],
        orderBy: [{ field: "addedAt", direction: "asc" }],
      },
    );
    return docs.map((d) => ({
      spaceId: String(d.spaceId),
      userId: String(d.userId),
      role: d.role as SpaceRole,
      addedAt: Number(d.addedAt ?? 0),
    }));
  }

  async removeSpaceMember(spaceId: string, userId: string): Promise<boolean> {
    const docId = encodeCompositeId(spaceId, userId);
    const existing = await this.firestore.getDoc(
      this.col("space_members"),
      docId,
    );
    if (!existing) {
      return false;
    }
    await this.firestore.deleteDoc(this.col("space_members"), docId);
    return true;
  }

  async getSpaceMemberRole(
    spaceId: string,
    userId: string,
  ): Promise<SpaceRole | null> {
    const doc = await this.firestore.getDoc(
      this.col("space_members"),
      encodeCompositeId(spaceId, userId),
    );
    return doc ? (doc.role as SpaceRole) : null;
  }

  // ---------------------------------------------------------------------------
  // Custom Registries (Firestore)
  // ---------------------------------------------------------------------------

  async upsertCustomRegistry(
    input: UpsertCustomRegistryInput,
  ): Promise<CustomRegistryRecord> {
    const docId = encodeURIComponent(input.name);
    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get(this.col("custom_registries"), docId);
      const now = Date.now();
      const record: CustomRegistryRecord = {
        name: input.name,
        source: { ...input.source },
        scope: input.scope ?? "user",
        addedBy: input.addedBy ?? null,
        createdAt:
          typeof existing?.createdAt === "number"
            ? existing.createdAt
            : (input.createdAt ?? now),
        updatedAt: input.updatedAt ?? now,
      };
      await tx.set(
        this.col("custom_registries"),
        docId,
        record as unknown as Record<string, unknown>,
      );
      return record;
    });
  }

  async getCustomRegistry(name: string): Promise<CustomRegistryRecord | null> {
    const doc = await this.firestore.getDoc(
      this.col("custom_registries"),
      encodeURIComponent(name),
    );
    if (!doc) return null;
    return {
      name: String(doc.name),
      source: (doc.source as Record<string, unknown>) ?? {},
      scope: String(doc.scope ?? "user"),
      addedBy: typeof doc.addedBy === "string" ? doc.addedBy : null,
      createdAt: Number(doc.createdAt ?? 0),
      updatedAt: Number(doc.updatedAt ?? 0),
    };
  }

  async listCustomRegistries(scope?: string): Promise<CustomRegistryRecord[]> {
    const docs = await this.firestore.queryCollection(
      this.col("custom_registries"),
      {
        ...(scope !== undefined
          ? { filters: [{ field: "scope", op: "==", value: scope }] }
          : {}),
        orderBy: [{ field: "name", direction: "asc" }],
      },
    );
    return docs.map((doc) => ({
      name: String(doc.name),
      source: (doc.source as Record<string, unknown>) ?? {},
      scope: String(doc.scope ?? "user"),
      addedBy: typeof doc.addedBy === "string" ? doc.addedBy : null,
      createdAt: Number(doc.createdAt ?? 0),
      updatedAt: Number(doc.updatedAt ?? 0),
    }));
  }

  async deleteCustomRegistry(name: string): Promise<boolean> {
    const docId = encodeURIComponent(name);
    const existing = await this.firestore.getDoc(
      this.col("custom_registries"),
      docId,
    );
    if (!existing) return false;
    await this.firestore.deleteDoc(this.col("custom_registries"), docId);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Checkpoints (Firestore metadata)
  // ---------------------------------------------------------------------------

  async insertCheckpoint(
    input: CreateCheckpointRecordInput,
  ): Promise<CheckpointRecord> {
    const record: CheckpointRecord = {
      id: input.id ?? crypto.randomUUID(),
      sessionId: input.sessionId,
      entryId: input.entryId,
      parentCheckpointId: input.parentCheckpointId ?? null,
      preTurnCommitHash: input.preTurnCommitHash ?? null,
      postTurnCommitHash: input.postTurnCommitHash ?? null,
      filesChanged: input.filesChanged ? [...input.filesChanged] : [],
      promptPreview: input.promptPreview,
      createdAt: input.createdAt ?? Date.now(),
    };
    await this.firestore.setDoc(
      this.col("checkpoints"),
      record.id,
      record as unknown as Record<string, unknown>,
    );
    return record;
  }

  async getCheckpoint(id: string): Promise<CheckpointRecord | null> {
    const doc = await this.firestore.getDoc(this.col("checkpoints"), id);
    if (!doc) return null;
    return {
      id: String(doc.id),
      sessionId: String(doc.sessionId),
      entryId: String(doc.entryId),
      parentCheckpointId:
        typeof doc.parentCheckpointId === "string" ? doc.parentCheckpointId : null,
      preTurnCommitHash:
        typeof doc.preTurnCommitHash === "string" ? doc.preTurnCommitHash : null,
      postTurnCommitHash:
        typeof doc.postTurnCommitHash === "string" ? doc.postTurnCommitHash : null,
      filesChanged: Array.isArray(doc.filesChanged)
        ? [...(doc.filesChanged as string[])]
        : [],
      promptPreview: String(doc.promptPreview ?? ""),
      createdAt: Number(doc.createdAt ?? 0),
    };
  }

  async listCheckpoints(sessionId: SessionId): Promise<CheckpointRecord[]> {
    const docs = await this.firestore.queryCollection(this.col("checkpoints"), {
      filters: [{ field: "sessionId", op: "==", value: sessionId }],
      orderBy: [{ field: "createdAt", direction: "asc" }],
    });
    return docs.map((doc) => ({
      id: String(doc.id),
      sessionId: String(doc.sessionId),
      entryId: String(doc.entryId),
      parentCheckpointId:
        typeof doc.parentCheckpointId === "string" ? doc.parentCheckpointId : null,
      preTurnCommitHash:
        typeof doc.preTurnCommitHash === "string" ? doc.preTurnCommitHash : null,
      postTurnCommitHash:
        typeof doc.postTurnCommitHash === "string" ? doc.postTurnCommitHash : null,
      filesChanged: Array.isArray(doc.filesChanged)
        ? [...(doc.filesChanged as string[])]
        : [],
      promptPreview: String(doc.promptPreview ?? ""),
      createdAt: Number(doc.createdAt ?? 0),
    }));
  }

  // ---------------------------------------------------------------------------
  // Shared Artifacts (Firestore metadata + GCS large bodies + optimistic ETag)
  // ---------------------------------------------------------------------------

  async upsertSharedArtifact(
    input: UpsertSharedArtifactInput,
  ): Promise<SharedArtifactRecord> {
    const docId = encodeCompositeId(input.spaceId, input.path);
    const contentBytes = Buffer.byteLength(input.content, "utf8");
    const contentHash = createHash("sha256")
      .update(input.content, "utf8")
      .digest("hex");
    const etag = `${contentHash.slice(0, 16)}-${crypto.randomUUID().slice(0, 8)}`;

    let gcsBodyKey: string | null = null;
    if (contentBytes > this.inlineArtifactThresholdBytes) {
      gcsBodyKey = this.objectKey(
        `artifacts/${encodeURIComponent(input.spaceId)}/${encodeURIComponent(input.path)}/${etag}.txt`,
      );
      await this.gcs.uploadObject(gcsBodyKey, input.content, {
        contentType: "text/plain; charset=utf-8",
        metadata: {
          spaceId: input.spaceId,
          path: input.path,
          etag,
        },
      });
    }

    try {
      return await this.firestore.runTransaction(async (tx) => {
        const existing = await tx.get<FirestoreSharedArtifactDoc>(
          this.col("shared_artifacts"),
          docId,
        );

        if (input.expectedEtag !== undefined) {
          if (input.expectedEtag === null) {
            if (existing) {
              throw new EtagConflictError(
                input.spaceId,
                input.path,
                null,
                existing.etag,
              );
            }
          } else if (!existing || existing.etag !== input.expectedEtag) {
            throw new EtagConflictError(
              input.spaceId,
              input.path,
              input.expectedEtag,
              existing ? existing.etag : null,
            );
          }
        }

        const now = input.now ?? Date.now();
        const id = existing?.id ?? input.id ?? crypto.randomUUID();
        const createdAt = existing?.createdAt ?? now;
        const aclTag = input.aclTag ?? existing?.aclTag ?? "space:member";
        const approvedByUserId = input.approvedByUserId ?? null;

        const docToStore: FirestoreSharedArtifactDoc = {
          id,
          spaceId: input.spaceId,
          path: input.path,
          content: gcsBodyKey ? "" : input.content,
          gcsBodyKey,
          contentHash,
          etag,
          aclTag,
          updatedByActorId: input.updatedByActorId,
          onBehalfOfUserId: input.onBehalfOfUserId,
          approvedByUserId,
          createdAt,
          updatedAt: now,
        };

        await tx.set(this.col("shared_artifacts"), docId, docToStore);

        return {
          id,
          spaceId: input.spaceId,
          path: input.path,
          content: input.content,
          contentHash,
          etag,
          aclTag,
          updatedByActorId: input.updatedByActorId,
          onBehalfOfUserId: input.onBehalfOfUserId,
          approvedByUserId,
          createdAt,
          updatedAt: now,
        };
      });
    } catch (err) {
      if (gcsBodyKey) {
        await this.gcs.deleteObject(gcsBodyKey).catch(() => undefined);
      }
      throw err;
    }
  }

  private async hydrateSharedArtifact(
    doc: FirestoreSharedArtifactDoc,
  ): Promise<SharedArtifactRecord> {
    let content = typeof doc.content === "string" ? doc.content : "";
    if (typeof doc.gcsBodyKey === "string" && doc.gcsBodyKey.length > 0) {
      const bytes = await this.gcs.downloadObject(doc.gcsBodyKey);
      if (bytes) {
        content = this.textDecoder.decode(bytes);
      }
    }
    return {
      id: String(doc.id),
      spaceId: String(doc.spaceId),
      path: String(doc.path),
      content,
      contentHash: String(doc.contentHash),
      etag: String(doc.etag),
      aclTag: String(doc.aclTag),
      updatedByActorId: String(doc.updatedByActorId),
      onBehalfOfUserId: String(doc.onBehalfOfUserId),
      approvedByUserId:
        typeof doc.approvedByUserId === "string" ? doc.approvedByUserId : null,
      createdAt: Number(doc.createdAt ?? 0),
      updatedAt: Number(doc.updatedAt ?? 0),
    };
  }

  async getSharedArtifact(
    spaceId: string,
    path: string,
    allowedAclTags?: readonly string[],
  ): Promise<SharedArtifactRecord | null> {
    if (allowedAclTags !== undefined) {
      if (allowedAclTags.length === 0) {
        return null;
      }
      for (const tagChunk of chunkArray(allowedAclTags, FIRESTORE_IN_FILTER_MAX)) {
        const docs =
          await this.firestore.queryCollection<FirestoreSharedArtifactDoc>(
            this.col("shared_artifacts"),
            {
              filters: [
                { field: "spaceId", op: "==", value: spaceId },
                { field: "path", op: "==", value: path },
                { field: "aclTag", op: "in", value: tagChunk },
              ],
              limit: 1,
            },
          );
        if (docs.length > 0 && docs[0]) {
          return this.hydrateSharedArtifact(docs[0]);
        }
      }
      return null;
    }

    const doc = await this.firestore.getDoc<FirestoreSharedArtifactDoc>(
      this.col("shared_artifacts"),
      encodeCompositeId(spaceId, path),
    );
    return doc ? this.hydrateSharedArtifact(doc) : null;
  }

  async querySharedArtifacts(
    input: QuerySharedArtifactsInput,
  ): Promise<SharedArtifactRecord[]> {
    if (input.allowedAclTags.length === 0) {
      return [];
    }
    const limit = input.limit ?? 50;
    const trimmedQuery = input.query?.trim().toLowerCase() ?? "";

    const matchedDocs: FirestoreSharedArtifactDoc[] = [];
    for (const tagChunk of chunkArray(
      input.allowedAclTags,
      FIRESTORE_IN_FILTER_MAX,
    )) {
      const docs =
        await this.firestore.queryCollection<FirestoreSharedArtifactDoc>(
          this.col("shared_artifacts"),
          {
            filters: [
              { field: "spaceId", op: "==", value: input.spaceId },
              { field: "aclTag", op: "in", value: tagChunk },
            ],
            orderBy: [{ field: "updatedAt", direction: "desc" }],
            ...(trimmedQuery ? {} : { limit }),
          },
        );
      matchedDocs.push(...docs);
    }

    matchedDocs.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));

    const hydrated = await Promise.all(
      (trimmedQuery ? matchedDocs : matchedDocs.slice(0, limit)).map((doc) =>
        this.hydrateSharedArtifact(doc),
      ),
    );

    if (!trimmedQuery) {
      return hydrated;
    }

    return hydrated
      .filter(
        (artifact) =>
          artifact.path.toLowerCase().includes(trimmedQuery) ||
          artifact.content.toLowerCase().includes(trimmedQuery),
      )
      .slice(0, limit);
  }

  // ---------------------------------------------------------------------------
  // Audit Log (Firestore)
  // ---------------------------------------------------------------------------

  async appendAuditLog(entry: AppendAuditLogInput): Promise<AuditLogRecord> {
    const record: AuditLogRecord = {
      eventId: entry.eventId ?? crypto.randomUUID(),
      timestamp: entry.timestamp ?? Date.now(),
      spaceId: entry.spaceId,
      roomEpoch: entry.roomEpoch ?? null,
      actorAgentId: entry.actorAgentId ?? null,
      onBehalfOfUserId: entry.onBehalfOfUserId,
      approvedByUserId: entry.approvedByUserId ?? null,
      actionType: entry.actionType,
      targetResource: entry.targetResource,
      inputHash: entry.inputHash ?? null,
      outputDiffHash: entry.outputDiffHash ?? null,
      provenanceRefs: entry.provenanceRefs ? [...entry.provenanceRefs] : [],
    };
    await this.firestore.setDoc(
      this.col("audit_log"),
      record.eventId,
      record as unknown as Record<string, unknown>,
    );
    return record;
  }

  async listAuditLogs(input: ListAuditLogsInput): Promise<AuditLogRecord[]> {
    const limit = input.limit ?? 100;
    const docs = await this.firestore.queryCollection(this.col("audit_log"), {
      filters: [{ field: "spaceId", op: "==", value: input.spaceId }],
      orderBy: [{ field: "timestamp", direction: "desc" }],
      limit,
    });
    return docs.map((doc) => ({
      eventId: String(doc.eventId),
      timestamp: Number(doc.timestamp ?? 0),
      spaceId: String(doc.spaceId),
      roomEpoch: typeof doc.roomEpoch === "number" ? doc.roomEpoch : null,
      actorAgentId:
        typeof doc.actorAgentId === "string" ? doc.actorAgentId : null,
      onBehalfOfUserId: String(doc.onBehalfOfUserId),
      approvedByUserId:
        typeof doc.approvedByUserId === "string" ? doc.approvedByUserId : null,
      actionType: String(doc.actionType),
      targetResource: String(doc.targetResource),
      inputHash: typeof doc.inputHash === "string" ? doc.inputHash : null,
      outputDiffHash:
        typeof doc.outputDiffHash === "string" ? doc.outputDiffHash : null,
      provenanceRefs: Array.isArray(doc.provenanceRefs)
        ? [...(doc.provenanceRefs as string[])]
        : [],
    }));
  }

  // ---------------------------------------------------------------------------
  // Event Replay Log (Firestore)
  // ---------------------------------------------------------------------------

  async appendEventLog(
    sessionId: SessionId,
    eventId: number,
    event: Record<string, unknown>,
    timestamp = Date.now(),
  ): Promise<EventLogEntry> {
    const entry: EventLogEntry = {
      eventId,
      sessionId,
      event: { ...event },
      timestamp,
    };
    const docId = String(eventId).padStart(16, "0");
    await this.firestore.setDoc(
      this.col("event_replay_log"),
      docId,
      entry as unknown as Record<string, unknown>,
    );
    return entry;
  }

  async listEventsSince(
    sessionId: SessionId | undefined,
    lastEventId: number,
    limit = 500,
  ): Promise<EventLogEntry[]> {
    const safeLimit =
      Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 500;
    const filters: FirestoreQueryFilter[] = [
      { field: "eventId", op: ">", value: lastEventId },
    ];
    if (sessionId !== undefined && sessionId !== "*") {
      filters.push({ field: "sessionId", op: "==", value: sessionId });
    }
    const docs = await this.firestore.queryCollection(
      this.col("event_replay_log"),
      {
        filters,
        orderBy: [{ field: "eventId", direction: "asc" }],
        limit: safeLimit,
      },
    );
    return docs.map((doc) => ({
      eventId: Number(doc.eventId ?? 0),
      sessionId: String(doc.sessionId ?? ""),
      event:
        doc.event && typeof doc.event === "object" && !Array.isArray(doc.event)
          ? (doc.event as Record<string, unknown>)
          : {},
      timestamp: Number(doc.timestamp ?? 0),
    }));
  }
}

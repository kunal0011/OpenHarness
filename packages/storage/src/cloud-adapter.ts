import { createHash } from "node:crypto";
import {
  createDefaultSpaceEgressPolicy,
  type ChannelSource,
  type CreateSpaceInput,
  type PermissionDecision,
  type SessionId,
  type SpaceBlueprint,
  type SpaceEgressPolicy,
  type SpaceMember,
  type SpaceRole,
  type TaskKind,
  type TaskRecord,
  type TaskStatus,
  type UpdateSpaceInput,
} from "@harness/core";
import {
  EtagConflictError,
  type AppendAuditLogInput,
  type AuditLogRecord,
  type AuthPairingRecord,
  type CheckpointRecord,
  type CheckpointRedoRecord,
  type CreateCheckpointRecordInput,
  type CreatePairingInput,
  type CreateSessionInput,
  type CronJobRecord,
  type CustomRegistryRecord,
  type IndexMessageInput,
  type ListAuditLogsInput,
  type PairingStatus,
  type PermissionGrantFilter,
  type PermissionGrantRecord,
  type PermissionGrantScope,
  type QuerySharedArtifactsInput,
  type SessionRecord,
  type SessionSearchOptions,
  type SessionSearchResult,
  type SessionWorktreeRecord,
  type SharedArtifactRecord,
  type TaskFilter,
  type UpdateSessionInput,
  type UpsertCronJobInput,
  type UpsertCustomRegistryInput,
  type UpsertPermissionGrantInput,
  type UpsertSessionWorktreeInput,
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
  /** Maximum results returned by `querySharedArtifacts`. Defaults to 100. */
  maxQueryArtifactLimit?: number;
  /** Maximum candidate docs scanned during filtered `querySharedArtifacts` search. Defaults to 200. */
  maxQueryArtifactScan?: number;
  /** Maximum concurrent GCS downloads during `querySharedArtifacts` hydration. Defaults to 4. */
  queryHydrationConcurrency?: number;
}

const DEFAULT_INLINE_ARTIFACT_THRESHOLD_BYTES = 32_768;
const DEFAULT_MAX_QUERY_ARTIFACT_LIMIT = 100;
const DEFAULT_MAX_QUERY_ARTIFACT_SCAN = 200;
const DEFAULT_QUERY_HYDRATION_CONCURRENCY = 4;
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
  private readonly maxQueryArtifactLimit: number;
  private readonly maxQueryArtifactScan: number;
  private readonly queryHydrationConcurrency: number;
  private readonly textDecoder = new TextDecoder();

  constructor(options: CloudStorageAdapterOptions) {
    this.firestore = options.firestore;
    this.gcs = options.gcs;
    this.collectionPrefix = options.collectionPrefix ?? "";
    this.gcsPrefix = options.gcsPrefix ?? "";
    this.inlineArtifactThresholdBytes =
      options.inlineArtifactThresholdBytes ??
      DEFAULT_INLINE_ARTIFACT_THRESHOLD_BYTES;
    this.maxQueryArtifactLimit = Math.max(
      1,
      Math.floor(
        options.maxQueryArtifactLimit ?? DEFAULT_MAX_QUERY_ARTIFACT_LIMIT,
      ),
    );
    this.maxQueryArtifactScan = Math.max(
      this.maxQueryArtifactLimit,
      Math.floor(
        options.maxQueryArtifactScan ?? DEFAULT_MAX_QUERY_ARTIFACT_SCAN,
      ),
    );
    this.queryHydrationConcurrency = Math.max(
      1,
      Math.floor(
        options.queryHydrationConcurrency ?? DEFAULT_QUERY_HYDRATION_CONCURRENCY,
      ),
    );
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

    await this.removeSessionMessages(id);

    const checkpoints = await this.firestore.queryCollection(
      this.col("checkpoints"),
      { filters: [{ field: "sessionId", op: "==", value: id }] },
    );
    for (const cp of checkpoints) {
      await this.firestore.deleteDoc(this.col("checkpoints"), String(cp.id));
    }

    await this.clearCheckpointRedo(id);
    await this.clearSessionGrants(id);

    const tasks = await this.firestore.queryCollection(this.col("tasks"), {
      filters: [{ field: "sessionId", op: "==", value: id }],
    });
    for (const task of tasks) {
      await this.firestore.deleteDoc(
        this.col("tasks"),
        encodeURIComponent(String(task.id)),
      );
    }

    const events = await this.firestore.queryCollection(
      this.col("event_replay_log"),
      { filters: [{ field: "sessionId", op: "==", value: id }] },
    );
    for (const ev of events) {
      await this.firestore.deleteDoc(
        this.col("event_replay_log"),
        this.resolveEventDocId(ev),
      );
    }

    await this.deleteSessionWorktree(id);
    await this.firestore.deleteDoc(this.col("sessions"), id);
    await this.gcs
      .deleteObject(
        this.objectKey(`transcripts/${encodeURIComponent(id)}.jsonl`),
      )
      .catch(() => undefined);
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
    const artifacts =
      await this.firestore.queryCollection<FirestoreSharedArtifactDoc>(
        this.col("shared_artifacts"),
        { filters: [{ field: "spaceId", op: "==", value: spaceId }] },
      );
    for (const artifact of artifacts) {
      const artifactDocId = encodeCompositeId(spaceId, String(artifact.path));
      await this.firestore.deleteDoc(this.col("shared_artifacts"), artifactDocId);
      if (
        typeof artifact.gcsBodyKey === "string" &&
        artifact.gcsBodyKey.length > 0
      ) {
        await this.gcs.deleteObject(artifact.gcsBodyKey).catch(() => undefined);
      }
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

    let previousGcsBodyKey: string | null = null;
    try {
      const record = await this.firestore.runTransaction(async (tx) => {
        previousGcsBodyKey = null;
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

        if (
          typeof existing?.gcsBodyKey === "string" &&
          existing.gcsBodyKey.length > 0 &&
          existing.gcsBodyKey !== gcsBodyKey
        ) {
          previousGcsBodyKey = existing.gcsBodyKey;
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

      if (previousGcsBodyKey) {
        await this.gcs.deleteObject(previousGcsBodyKey).catch(() => undefined);
      }
      return record;
    } catch (err) {
      if (gcsBodyKey) {
        await this.gcs.deleteObject(gcsBodyKey).catch(() => undefined);
      }
      throw err;
    }
  }

  /**
   * Deletes a shared artifact from Firestore and best-effort deletes any
   * associated offloaded GCS body object.
   */
  async deleteSharedArtifact(
    spaceId: string,
    path: string,
  ): Promise<boolean> {
    const docId = encodeCompositeId(spaceId, path);
    const deletedGcsKey = await this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get<FirestoreSharedArtifactDoc>(
        this.col("shared_artifacts"),
        docId,
      );
      if (!existing) {
        return undefined;
      }
      await tx.delete(this.col("shared_artifacts"), docId);
      return typeof existing.gcsBodyKey === "string" &&
        existing.gcsBodyKey.length > 0
        ? existing.gcsBodyKey
        : null;
    });
    if (deletedGcsKey === undefined) {
      return false;
    }
    if (deletedGcsKey) {
      await this.gcs.deleteObject(deletedGcsKey).catch(() => undefined);
    }
    return true;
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
    const requestedLimit = input.limit ?? 50;
    if (!Number.isFinite(requestedLimit) || requestedLimit <= 0) {
      return [];
    }
    const safeLimit = Math.min(
      Math.floor(requestedLimit),
      this.maxQueryArtifactLimit,
    );
    const trimmedQuery = input.query?.trim().toLowerCase() ?? "";
    const perChunkLimit = trimmedQuery
      ? this.maxQueryArtifactScan
      : safeLimit;

    const matchedDocsById = new Map<string, FirestoreSharedArtifactDoc>();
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
            limit: perChunkLimit,
          },
        );
      for (const doc of docs) {
        matchedDocsById.set(String(doc.id), doc);
      }
    }

    const sortedDocs = Array.from(matchedDocsById.values()).sort(
      (a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0),
    );

    if (!trimmedQuery) {
      const targetDocs = sortedDocs.slice(0, safeLimit);
      const out: SharedArtifactRecord[] = [];
      for (let i = 0; i < targetDocs.length; i += this.queryHydrationConcurrency) {
        const batch = targetDocs.slice(i, i + this.queryHydrationConcurrency);
        const hydratedBatch = await Promise.all(
          batch.map((doc) => this.hydrateSharedArtifact(doc)),
        );
        out.push(...hydratedBatch);
      }
      return out;
    }

    const candidates = sortedDocs.slice(0, this.maxQueryArtifactScan);
    const matchedResults: SharedArtifactRecord[] = [];

    for (let i = 0; i < candidates.length; i += this.queryHydrationConcurrency) {
      if (matchedResults.length >= safeLimit) {
        break;
      }
      const batch = candidates.slice(i, i + this.queryHydrationConcurrency);
      const batchHydrated = await Promise.all(
        batch.map(async (doc) => {
          const pathMatches = String(doc.path ?? "")
            .toLowerCase()
            .includes(trimmedQuery);
          const inlineContent =
            typeof doc.content === "string" ? doc.content : "";
          const hasGcsBody =
            typeof doc.gcsBodyKey === "string" && doc.gcsBodyKey.length > 0;
          if (!pathMatches && !hasGcsBody) {
            return inlineContent.toLowerCase().includes(trimmedQuery)
              ? this.hydrateSharedArtifact(doc)
              : null;
          }
          const hydrated = await this.hydrateSharedArtifact(doc);
          if (
            pathMatches ||
            hydrated.content.toLowerCase().includes(trimmedQuery)
          ) {
            return hydrated;
          }
          return null;
        }),
      );
      for (const item of batchHydrated) {
        if (item) {
          matchedResults.push(item);
          if (matchedResults.length >= safeLimit) {
            break;
          }
        }
      }
    }

    return matchedResults.slice(0, safeLimit);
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
  // Event Replay Log (Firestore v1 + v2)
  // ---------------------------------------------------------------------------

  private eventDocIdV1(sessionId: SessionId, eventId: number): string {
    return `${encodeURIComponent(sessionId)}__${String(eventId).padStart(16, "0")}`;
  }

  private eventDocIdV2(sessionId: SessionId, seq: number): string {
    return `${encodeURIComponent(sessionId)}__v2__${String(seq).padStart(16, "0")}`;
  }

  private resolveEventDocId(doc: Record<string, unknown>): string {
    if (typeof doc._docId === "string" && doc._docId.length > 0) {
      return doc._docId;
    }
    const sid = String(doc.sessionId ?? "");
    const ev =
      doc.event && typeof doc.event === "object" && !Array.isArray(doc.event)
        ? (doc.event as Record<string, unknown>)
        : {};
    if (ev.v === 2 && typeof doc.seq === "number") {
      return this.eventDocIdV2(sid, doc.seq);
    }
    return this.eventDocIdV1(sid, Number(doc.eventId ?? 0));
  }

  private toEventLogEntry(doc: Record<string, unknown>): EventLogEntry {
    const event =
      doc.event && typeof doc.event === "object" && !Array.isArray(doc.event)
        ? (doc.event as Record<string, unknown>)
        : {};
    const eventId = Number(doc.eventId ?? 0);
    const seq =
      typeof doc.seq === "number" && Number.isFinite(doc.seq)
        ? doc.seq
        : typeof event.seq === "number" && Number.isFinite(event.seq)
          ? event.seq
          : undefined;
    return {
      eventId,
      ...(seq !== undefined ? { seq } : {}),
      sessionId: String(doc.sessionId ?? ""),
      event,
      timestamp: Number(doc.timestamp ?? 0),
    };
  }

  async appendEventLog(
    sessionId: SessionId,
    eventId: number,
    event: Record<string, unknown>,
    timestamp = Date.now(),
  ): Promise<EventLogEntry> {
    const clonedEvent = { ...event };
    const seq =
      typeof clonedEvent.seq === "number" && Number.isFinite(clonedEvent.seq)
        ? Math.floor(clonedEvent.seq)
        : eventId;
    const docId = this.eventDocIdV1(sessionId, eventId);
    const entry: EventLogEntry = {
      eventId,
      seq,
      sessionId,
      event: clonedEvent,
      timestamp,
    };
    await this.firestore.setDoc(this.col("event_replay_log"), docId, {
      ...(entry as unknown as Record<string, unknown>),
      _docId: docId,
    });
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
    return docs.map((doc) => this.toEventLogEntry(doc));
  }

  async appendEventLogV2(
    sessionId: SessionId,
    seq: number,
    event: Record<string, unknown>,
    timestamp = Date.now(),
  ): Promise<EventLogEntry> {
    const clonedEvent = { ...event, v: 2, seq };
    const docId = this.eventDocIdV2(sessionId, seq);
    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get(this.col("event_replay_log"), docId);
      if (existing) {
        throw new Error(
          `UNIQUE constraint failed: event_replay_log (${sessionId}, ${seq})`,
        );
      }
      const entry: EventLogEntry = {
        eventId: seq,
        seq,
        sessionId,
        event: clonedEvent,
        timestamp,
      };
      await tx.set(this.col("event_replay_log"), docId, {
        ...(entry as unknown as Record<string, unknown>),
        _docId: docId,
      });
      return entry;
    });
  }

  async listEventsSinceSeq(
    sessionId: SessionId,
    sinceSeq: number,
    limit = 500,
  ): Promise<EventLogEntry[]> {
    const safeLimit =
      Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 500;
    const docs = await this.firestore.queryCollection(
      this.col("event_replay_log"),
      {
        filters: [
          { field: "sessionId", op: "==", value: sessionId },
          { field: "seq", op: ">", value: sinceSeq },
        ],
        orderBy: [{ field: "seq", direction: "asc" }],
        limit: safeLimit,
      },
    );
    return docs.map((doc) => {
      const entry = this.toEventLogEntry(doc);
      return {
        ...entry,
        seq: entry.seq ?? entry.eventId,
      };
    });
  }

  async getMaxEventSeq(sessionId: SessionId): Promise<number> {
    const docs = await this.firestore.queryCollection(
      this.col("event_replay_log"),
      {
        filters: [{ field: "sessionId", op: "==", value: sessionId }],
        orderBy: [{ field: "seq", direction: "desc" }],
        limit: 1,
      },
    );
    if (docs.length === 0 || !docs[0]) {
      return 0;
    }
    return Number(docs[0].seq ?? docs[0].eventId ?? 0);
  }

  async getMinEventSeq(sessionId: SessionId): Promise<number | null> {
    const docs = await this.firestore.queryCollection(
      this.col("event_replay_log"),
      {
        filters: [{ field: "sessionId", op: "==", value: sessionId }],
        orderBy: [{ field: "seq", direction: "asc" }],
        limit: 1,
      },
    );
    if (docs.length === 0 || !docs[0]) {
      return null;
    }
    return Number(docs[0].seq ?? docs[0].eventId ?? 0);
  }

  async pruneEventLog(options: {
    sessionId?: SessionId;
    maxPerSession?: number;
    maxAgeMs?: number;
    now?: number;
  }): Promise<number> {
    const now = options.now ?? Date.now();
    const deletedDocIds = new Set<string>();

    if (options.maxAgeMs !== undefined && options.maxAgeMs > 0) {
      const cutoff = now - options.maxAgeMs;
      const filters: FirestoreQueryFilter[] = [
        { field: "timestamp", op: "<", value: cutoff },
      ];
      if (options.sessionId) {
        filters.unshift({
          field: "sessionId",
          op: "==",
          value: options.sessionId,
        });
      }
      const expired = await this.firestore.queryCollection(
        this.col("event_replay_log"),
        { filters },
      );
      for (const doc of expired) {
        const docId = this.resolveEventDocId(doc);
        if (!deletedDocIds.has(docId)) {
          await this.firestore.deleteDoc(this.col("event_replay_log"), docId);
          deletedDocIds.add(docId);
        }
      }
    }

    if (options.maxPerSession !== undefined && options.maxPerSession >= 0) {
      const keep = Math.floor(options.maxPerSession);
      const docs = await this.firestore.queryCollection(
        this.col("event_replay_log"),
        options.sessionId
          ? {
              filters: [
                { field: "sessionId", op: "==", value: options.sessionId },
              ],
              orderBy: [{ field: "seq", direction: "desc" }],
            }
          : {},
      );
      const bySession = new Map<string, Record<string, unknown>[]>();
      for (const doc of docs) {
        const docId = this.resolveEventDocId(doc);
        if (deletedDocIds.has(docId)) continue;
        const sid = String(doc.sessionId ?? "");
        const group = bySession.get(sid);
        if (group) {
          group.push(doc);
        } else {
          bySession.set(sid, [doc]);
        }
      }

      for (const group of bySession.values()) {
        group.sort((a, b) => {
          const seqDiff =
            Number(b.seq ?? b.eventId ?? 0) - Number(a.seq ?? a.eventId ?? 0);
          if (seqDiff !== 0) return seqDiff;
          return Number(b.eventId ?? 0) - Number(a.eventId ?? 0);
        });
        for (const toDelete of group.slice(keep)) {
          const docId = this.resolveEventDocId(toDelete);
          if (!deletedDocIds.has(docId)) {
            await this.firestore.deleteDoc(this.col("event_replay_log"), docId);
            deletedDocIds.add(docId);
          }
        }
      }
    }

    return deletedDocIds.size;
  }

  // ---------------------------------------------------------------------------
  // Tasks (Firestore `tasks`)
  // ---------------------------------------------------------------------------

  private toTaskRecord(doc: Record<string, unknown>): TaskRecord {
    return {
      id: String(doc.id),
      kind: doc.kind as TaskKind,
      sessionId: String(doc.sessionId),
      title: String(doc.title ?? ""),
      ...(typeof doc.command === "string" ? { command: doc.command } : {}),
      ...(typeof doc.cwd === "string" ? { cwd: doc.cwd } : {}),
      status: doc.status as TaskStatus,
      ...(typeof doc.pid === "number" ? { pid: doc.pid } : {}),
      ...(typeof doc.pgid === "number" ? { pgid: doc.pgid } : {}),
      tty: Boolean(doc.tty),
      outputPath: String(doc.outputPath ?? ""),
      bytesWritten: Number(doc.bytesWritten ?? 0),
      ...(doc.exitCode === null || typeof doc.exitCode === "number"
        ? { exitCode: doc.exitCode as number | null }
        : {}),
      ...(typeof doc.stalledReason === "string"
        ? { stalledReason: doc.stalledReason }
        : {}),
      startedAt: Number(doc.startedAt ?? 0),
      ...(typeof doc.endedAt === "number" ? { endedAt: doc.endedAt } : {}),
    };
  }

  async upsertTask(task: TaskRecord): Promise<TaskRecord> {
    const cloned = { ...task };
    await this.firestore.setDoc(
      this.col("tasks"),
      encodeURIComponent(task.id),
      cloned as unknown as Record<string, unknown>,
    );
    return cloned;
  }

  async getTask(id: string): Promise<TaskRecord | null> {
    const doc = await this.firestore.getDoc(
      this.col("tasks"),
      encodeURIComponent(id),
    );
    return doc ? this.toTaskRecord(doc) : null;
  }

  async listTasks(filter: TaskFilter = {}): Promise<TaskRecord[]> {
    const filters: FirestoreQueryFilter[] = [];
    if (filter.sessionId !== undefined) {
      filters.push({ field: "sessionId", op: "==", value: filter.sessionId });
    }
    if (filter.kind !== undefined) {
      filters.push({ field: "kind", op: "==", value: filter.kind });
    }
    if (filter.status !== undefined) {
      filters.push({ field: "status", op: "==", value: filter.status });
    }
    const docs = await this.firestore.queryCollection(this.col("tasks"), {
      ...(filters.length > 0 ? { filters } : {}),
      orderBy: [{ field: "startedAt", direction: "desc" }],
      ...(filter.limit !== undefined && filter.limit > 0
        ? { limit: Math.floor(filter.limit) }
        : {}),
    });
    return docs.map((d) => this.toTaskRecord(d));
  }

  async deleteTask(id: string): Promise<boolean> {
    const docId = encodeURIComponent(id);
    const existing = await this.firestore.getDoc(this.col("tasks"), docId);
    if (!existing) {
      return false;
    }
    await this.firestore.deleteDoc(this.col("tasks"), docId);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Message FTS & Session Search (Firestore `messages_fts`)
  // ---------------------------------------------------------------------------

  async indexMessage(input: IndexMessageInput): Promise<void> {
    const createdAt = input.createdAt ?? Date.now();
    await this.firestore.setDoc(
      this.col("messages_fts"),
      encodeURIComponent(input.entryId),
      {
        sessionId: input.sessionId,
        entryId: input.entryId,
        role: input.role,
        content: input.content,
        createdAt,
      },
    );
  }

  async removeSessionMessages(sessionId: SessionId): Promise<number> {
    const docs = await this.firestore.queryCollection(
      this.col("messages_fts"),
      {
        filters: [{ field: "sessionId", op: "==", value: sessionId }],
      },
    );
    for (const doc of docs) {
      await this.firestore.deleteDoc(
        this.col("messages_fts"),
        encodeURIComponent(String(doc.entryId)),
      );
    }
    return docs.length;
  }

  async rebuildSessionFts(
    sessionId: SessionId,
    entries: Array<{
      entryId: string;
      role: string;
      content: string;
      createdAt?: number;
    }>,
  ): Promise<void> {
    await this.removeSessionMessages(sessionId);
    const fallbackNow = Date.now();
    for (const entry of entries) {
      await this.indexMessage({
        sessionId,
        entryId: entry.entryId,
        role: entry.role,
        content: entry.content,
        createdAt: entry.createdAt ?? fallbackNow,
      });
    }
  }

  async sessionSearch(
    query: string,
    options: SessionSearchOptions = {},
  ): Promise<SessionSearchResult[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      return [];
    }
    const terms = trimmed
      .replace(/["']/g, " ")
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0 && t !== "and" && t !== "or");
    if (terms.length === 0) {
      return [];
    }

    const limit = options.limit ?? 20;
    const docs = await this.firestore.queryCollection(
      this.col("messages_fts"),
      options.sessionId
        ? {
            filters: [
              { field: "sessionId", op: "==", value: options.sessionId },
            ],
          }
        : undefined,
    );

    const results: SessionSearchResult[] = [];
    for (const doc of docs) {
      const content = String(doc.content ?? "");
      const lower = content.toLowerCase();
      let matches = 0;
      let firstIdx = -1;
      let firstLen = 0;
      let allMatched = true;
      for (const term of terms) {
        const idx = lower.indexOf(term);
        if (idx === -1) {
          allMatched = false;
          break;
        }
        if (firstIdx === -1 || idx < firstIdx) {
          firstIdx = idx;
          firstLen = term.length;
        }
        let scan = idx;
        while (scan !== -1) {
          matches += 1;
          scan = lower.indexOf(term, scan + term.length);
        }
      }
      if (!allMatched) {
        continue;
      }
      const start = Math.max(0, firstIdx - 24);
      const end = Math.min(content.length, firstIdx + firstLen + 48);
      const prefix = start > 0 ? "..." : "";
      const suffix = end < content.length ? "..." : "";
      const snippet = `${prefix}${content.slice(start, firstIdx)}[${content.slice(firstIdx, firstIdx + firstLen)}]${content.slice(firstIdx + firstLen, end)}${suffix}`;

      results.push({
        sessionId: String(doc.sessionId),
        entryId: String(doc.entryId),
        role: String(doc.role ?? "user"),
        content,
        snippet,
        rank: -matches,
        createdAt: Number(doc.createdAt ?? 0),
      });
    }

    results.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return b.createdAt - a.createdAt;
    });

    return results.slice(0, Math.max(0, limit));
  }

  // ---------------------------------------------------------------------------
  // Permission Grants (Firestore `permission_grants`)
  // ---------------------------------------------------------------------------

  private toPermissionGrantRecord(
    doc: Record<string, unknown>,
  ): PermissionGrantRecord {
    return {
      id: String(doc.id),
      sessionId: typeof doc.sessionId === "string" ? doc.sessionId : null,
      agentId: typeof doc.agentId === "string" ? doc.agentId : null,
      toolPattern: String(doc.toolPattern ?? ""),
      scope: doc.scope as PermissionGrantScope,
      decision: doc.decision as PermissionDecision,
      createdAt: Number(doc.createdAt ?? 0),
      expiresAt: typeof doc.expiresAt === "number" ? doc.expiresAt : null,
    };
  }

  async upsertPermissionGrant(
    input: UpsertPermissionGrantInput,
  ): Promise<PermissionGrantRecord> {
    const id = input.id ?? crypto.randomUUID();
    const record: PermissionGrantRecord = {
      id,
      sessionId: input.sessionId ?? null,
      agentId: input.agentId ?? null,
      toolPattern: input.toolPattern,
      scope: input.scope,
      decision: input.decision,
      createdAt: input.createdAt ?? Date.now(),
      expiresAt: input.expiresAt ?? null,
    };
    await this.firestore.setDoc(
      this.col("permission_grants"),
      encodeURIComponent(id),
      record as unknown as Record<string, unknown>,
    );
    return record;
  }

  async listPermissionGrants(
    filter: PermissionGrantFilter = {},
  ): Promise<PermissionGrantRecord[]> {
    const filters: FirestoreQueryFilter[] = [];
    if (filter.sessionId !== undefined) {
      filters.push({ field: "sessionId", op: "==", value: filter.sessionId });
    }
    if (filter.agentId !== undefined) {
      filters.push({ field: "agentId", op: "==", value: filter.agentId });
    }
    const docs = await this.firestore.queryCollection(
      this.col("permission_grants"),
      {
        ...(filters.length > 0 ? { filters } : {}),
        orderBy: [{ field: "createdAt", direction: "asc" }],
      },
    );
    return docs.map((d) => this.toPermissionGrantRecord(d));
  }

  async revokePermissionGrant(id: string): Promise<boolean> {
    const docId = encodeURIComponent(id);
    const existing = await this.firestore.getDoc(
      this.col("permission_grants"),
      docId,
    );
    if (!existing) {
      return false;
    }
    await this.firestore.deleteDoc(this.col("permission_grants"), docId);
    return true;
  }

  async clearSessionGrants(sessionId: string): Promise<number> {
    const docs = await this.firestore.queryCollection(
      this.col("permission_grants"),
      {
        filters: [{ field: "sessionId", op: "==", value: sessionId }],
      },
    );
    for (const doc of docs) {
      await this.firestore.deleteDoc(
        this.col("permission_grants"),
        encodeURIComponent(String(doc.id)),
      );
    }
    return docs.length;
  }

  // ---------------------------------------------------------------------------
  // Auth Pairing (Firestore `auth_pairing`)
  // ---------------------------------------------------------------------------

  private toAuthPairingRecord(doc: Record<string, unknown>): AuthPairingRecord {
    return {
      id: String(doc.id),
      channel: String(doc.channel) as ChannelSource,
      peerId: String(doc.peerId),
      code: typeof doc.code === "string" ? doc.code : null,
      status: doc.status as PairingStatus,
      expiresAt: Number(doc.expiresAt ?? 0),
      createdAt: Number(doc.createdAt ?? 0),
      approvedAt: typeof doc.approvedAt === "number" ? doc.approvedAt : null,
      metadata:
        doc.metadata &&
        typeof doc.metadata === "object" &&
        !Array.isArray(doc.metadata)
          ? (doc.metadata as Record<string, unknown>)
          : null,
    };
  }

  async createPairingRequest(
    input: CreatePairingInput,
  ): Promise<AuthPairingRecord> {
    const docId = encodeCompositeId(input.channel, input.peerId);
    const now = Date.now();
    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get(this.col("auth_pairing"), docId);
      const record: AuthPairingRecord = {
        id:
          typeof existing?.id === "string"
            ? existing.id
            : crypto.randomUUID(),
        channel: input.channel,
        peerId: input.peerId,
        code: input.code,
        status: "pending",
        expiresAt: input.expiresAt,
        createdAt: now,
        approvedAt: null,
        metadata: input.metadata ?? null,
      };
      await tx.set(
        this.col("auth_pairing"),
        docId,
        record as unknown as Record<string, unknown>,
      );
      return record;
    });
  }

  async approvePairingCode(
    code: string,
    now = Date.now(),
  ): Promise<AuthPairingRecord | null> {
    const matches = await this.firestore.queryCollection(
      this.col("auth_pairing"),
      {
        filters: [
          { field: "code", op: "==", value: code },
          { field: "status", op: "==", value: "pending" },
        ],
        limit: 1,
      },
    );
    if (matches.length === 0 || !matches[0]) {
      return null;
    }
    const candidate = this.toAuthPairingRecord(matches[0]);
    const docId = encodeCompositeId(candidate.channel, candidate.peerId);

    return this.firestore.runTransaction(async (tx) => {
      const freshDoc = await tx.get(this.col("auth_pairing"), docId);
      if (!freshDoc) return null;
      const fresh = this.toAuthPairingRecord(freshDoc);
      if (fresh.status !== "pending" || fresh.code !== code) {
        return null;
      }
      if (fresh.expiresAt <= now) {
        const expired: AuthPairingRecord = {
          ...fresh,
          status: "expired",
          code: null,
        };
        await tx.set(
          this.col("auth_pairing"),
          docId,
          expired as unknown as Record<string, unknown>,
        );
        return null;
      }
      const approved: AuthPairingRecord = {
        ...fresh,
        status: "approved",
        approvedAt: now,
        code: null,
      };
      await tx.set(
        this.col("auth_pairing"),
        docId,
        approved as unknown as Record<string, unknown>,
      );
      return approved;
    });
  }

  async rejectPairing(
    channel: ChannelSource,
    peerId: string,
  ): Promise<boolean> {
    const docId = encodeCompositeId(channel, peerId);
    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get(this.col("auth_pairing"), docId);
      if (!existing) {
        return false;
      }
      const current = this.toAuthPairingRecord(existing);
      const updated: AuthPairingRecord = {
        ...current,
        status: "rejected",
        code: null,
      };
      await tx.set(
        this.col("auth_pairing"),
        docId,
        updated as unknown as Record<string, unknown>,
      );
      return true;
    });
  }

  async getPairing(
    channel: ChannelSource,
    peerId: string,
  ): Promise<AuthPairingRecord | null> {
    const doc = await this.firestore.getDoc(
      this.col("auth_pairing"),
      encodeCompositeId(channel, peerId),
    );
    return doc ? this.toAuthPairingRecord(doc) : null;
  }

  async isPeerAllowed(
    channel: ChannelSource,
    peerId: string,
  ): Promise<boolean> {
    const pairing = await this.getPairing(channel, peerId);
    return pairing?.status === "approved";
  }

  async listPairings(status?: PairingStatus): Promise<AuthPairingRecord[]> {
    const docs = await this.firestore.queryCollection(
      this.col("auth_pairing"),
      {
        ...(status !== undefined
          ? { filters: [{ field: "status", op: "==", value: status }] }
          : {}),
        orderBy: [{ field: "createdAt", direction: "desc" }],
      },
    );
    return docs.map((d) => this.toAuthPairingRecord(d));
  }

  // ---------------------------------------------------------------------------
  // Checkpoint Redo Stack (Firestore transactional stack)
  // ---------------------------------------------------------------------------

  private redoEntryDocId(sessionId: SessionId, id: number): string {
    return `${encodeURIComponent(sessionId)}__${String(id).padStart(16, "0")}`;
  }

  async pushCheckpointRedo(
    sessionId: SessionId,
    entry: {
      headEntryId: string | null;
      workspaceCommitHash: string | null;
      checkpointId: string | null;
    },
    createdAt = Date.now(),
  ): Promise<CheckpointRedoRecord> {
    const metaDocId = encodeURIComponent(sessionId);
    return this.firestore.runTransaction(async (tx) => {
      const meta = await tx.get(this.col("checkpoint_redo_meta"), metaDocId);
      const lastId = typeof meta?.lastId === "number" ? meta.lastId : 0;
      const nextId = lastId + 1;
      const stackIds = Array.isArray(meta?.stackIds)
        ? (meta.stackIds as number[]).filter((n) => typeof n === "number")
        : [];
      stackIds.push(nextId);

      const record: CheckpointRedoRecord = {
        id: nextId,
        sessionId,
        headEntryId: entry.headEntryId,
        workspaceCommitHash: entry.workspaceCommitHash,
        checkpointId: entry.checkpointId,
        createdAt,
      };
      await tx.set(
        this.col("checkpoint_redo_stack"),
        this.redoEntryDocId(sessionId, nextId),
        record as unknown as Record<string, unknown>,
      );
      await tx.set(this.col("checkpoint_redo_meta"), metaDocId, {
        sessionId,
        lastId: nextId,
        stackIds,
      });
      return record;
    });
  }

  async popCheckpointRedo(
    sessionId: SessionId,
  ): Promise<CheckpointRedoRecord | null> {
    const metaDocId = encodeURIComponent(sessionId);
    return this.firestore.runTransaction(async (tx) => {
      const meta = await tx.get(this.col("checkpoint_redo_meta"), metaDocId);
      const stackIds = Array.isArray(meta?.stackIds)
        ? (meta.stackIds as number[]).filter((n) => typeof n === "number")
        : [];
      if (stackIds.length === 0) {
        return null;
      }
      const topId = stackIds.pop()!;
      const entryDocId = this.redoEntryDocId(sessionId, topId);
      const doc = await tx.get(this.col("checkpoint_redo_stack"), entryDocId);
      if (doc) {
        await tx.delete(this.col("checkpoint_redo_stack"), entryDocId);
      }
      await tx.set(this.col("checkpoint_redo_meta"), metaDocId, {
        sessionId,
        lastId: typeof meta?.lastId === "number" ? meta.lastId : topId,
        stackIds,
      });
      if (!doc) {
        return null;
      }
      return {
        id: Number(doc.id ?? topId),
        sessionId: String(doc.sessionId ?? sessionId),
        headEntryId:
          typeof doc.headEntryId === "string" ? doc.headEntryId : null,
        workspaceCommitHash:
          typeof doc.workspaceCommitHash === "string"
            ? doc.workspaceCommitHash
            : null,
        checkpointId:
          typeof doc.checkpointId === "string" ? doc.checkpointId : null,
        createdAt: Number(doc.createdAt ?? 0),
      };
    });
  }

  async getCheckpointRedoDepth(sessionId: SessionId): Promise<number> {
    const meta = await this.firestore.getDoc(
      this.col("checkpoint_redo_meta"),
      encodeURIComponent(sessionId),
    );
    return Array.isArray(meta?.stackIds) ? meta.stackIds.length : 0;
  }

  async clearCheckpointRedo(sessionId: SessionId): Promise<void> {
    const metaDocId = encodeURIComponent(sessionId);
    await this.firestore.runTransaction(async (tx) => {
      const meta = await tx.get(this.col("checkpoint_redo_meta"), metaDocId);
      const stackIds = Array.isArray(meta?.stackIds)
        ? (meta.stackIds as number[]).filter((n) => typeof n === "number")
        : [];
      for (const id of stackIds) {
        await tx.delete(
          this.col("checkpoint_redo_stack"),
          this.redoEntryDocId(sessionId, id),
        );
      }
      if (meta) {
        await tx.delete(this.col("checkpoint_redo_meta"), metaDocId);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Session Worktrees (Firestore `session_worktrees`)
  // ---------------------------------------------------------------------------

  private toSessionWorktreeRecord(
    doc: Record<string, unknown>,
  ): SessionWorktreeRecord {
    return {
      sessionId: String(doc.sessionId),
      worktreePath: String(doc.worktreePath),
      branchName: String(doc.branchName),
      baseBranch: typeof doc.baseBranch === "string" ? doc.baseBranch : null,
      repoRoot: String(doc.repoRoot),
      status: doc.status as "active" | "merged" | "removed",
      createdAt: Number(doc.createdAt ?? 0),
      updatedAt: Number(doc.updatedAt ?? 0),
    };
  }

  async upsertSessionWorktree(
    input: UpsertSessionWorktreeInput,
  ): Promise<SessionWorktreeRecord> {
    const docId = encodeURIComponent(input.sessionId);
    const now = Date.now();
    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get(this.col("session_worktrees"), docId);
      const record: SessionWorktreeRecord = {
        sessionId: input.sessionId,
        worktreePath: input.worktreePath,
        branchName: input.branchName,
        baseBranch: input.baseBranch ?? null,
        repoRoot: input.repoRoot,
        status: input.status ?? "active",
        createdAt:
          typeof existing?.createdAt === "number"
            ? existing.createdAt
            : (input.createdAt ?? now),
        updatedAt: input.updatedAt ?? now,
      };
      await tx.set(
        this.col("session_worktrees"),
        docId,
        record as unknown as Record<string, unknown>,
      );
      return record;
    });
  }

  async getSessionWorktree(
    sessionId: SessionId,
  ): Promise<SessionWorktreeRecord | null> {
    const doc = await this.firestore.getDoc(
      this.col("session_worktrees"),
      encodeURIComponent(sessionId),
    );
    return doc ? this.toSessionWorktreeRecord(doc) : null;
  }

  async listSessionWorktrees(
    status?: "active" | "merged" | "removed",
  ): Promise<SessionWorktreeRecord[]> {
    const docs = await this.firestore.queryCollection(
      this.col("session_worktrees"),
      {
        ...(status !== undefined
          ? { filters: [{ field: "status", op: "==", value: status }] }
          : {}),
        orderBy: [{ field: "updatedAt", direction: "desc" }],
      },
    );
    return docs.map((d) => this.toSessionWorktreeRecord(d));
  }

  async deleteSessionWorktree(sessionId: SessionId): Promise<boolean> {
    const docId = encodeURIComponent(sessionId);
    const existing = await this.firestore.getDoc(
      this.col("session_worktrees"),
      docId,
    );
    if (!existing) {
      return false;
    }
    await this.firestore.deleteDoc(this.col("session_worktrees"), docId);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Cron Jobs (Firestore `cron_jobs`)
  // ---------------------------------------------------------------------------

  private toCronJobRecord(doc: Record<string, unknown>): CronJobRecord {
    return {
      id: String(doc.id),
      name: String(doc.name),
      schedule: String(doc.schedule),
      prompt: String(doc.prompt),
      sessionId: typeof doc.sessionId === "string" ? doc.sessionId : null,
      workspaceDir:
        typeof doc.workspaceDir === "string" ? doc.workspaceDir : null,
      enabled: Boolean(doc.enabled),
      lastRunAt: typeof doc.lastRunAt === "number" ? doc.lastRunAt : null,
      nextRunAt: typeof doc.nextRunAt === "number" ? doc.nextRunAt : null,
      metadata:
        doc.metadata &&
        typeof doc.metadata === "object" &&
        !Array.isArray(doc.metadata)
          ? (doc.metadata as Record<string, unknown>)
          : null,
      createdAt: Number(doc.createdAt ?? 0),
      updatedAt: Number(doc.updatedAt ?? 0),
    };
  }

  async upsertCronJob(input: UpsertCronJobInput): Promise<CronJobRecord> {
    const id = input.id ?? crypto.randomUUID();
    const docId = encodeURIComponent(id);
    const now = Date.now();
    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get(this.col("cron_jobs"), docId);
      const record: CronJobRecord = {
        id,
        name: input.name,
        schedule: input.schedule,
        prompt: input.prompt,
        sessionId: input.sessionId ?? null,
        workspaceDir: input.workspaceDir ?? null,
        enabled: input.enabled !== false,
        lastRunAt: input.lastRunAt ?? null,
        nextRunAt: input.nextRunAt ?? null,
        metadata: input.metadata ?? null,
        createdAt:
          typeof existing?.createdAt === "number"
            ? existing.createdAt
            : (input.createdAt ?? now),
        updatedAt: input.updatedAt ?? now,
      };
      await tx.set(
        this.col("cron_jobs"),
        docId,
        record as unknown as Record<string, unknown>,
      );
      return record;
    });
  }

  async getCronJob(id: string): Promise<CronJobRecord | null> {
    const doc = await this.firestore.getDoc(
      this.col("cron_jobs"),
      encodeURIComponent(id),
    );
    return doc ? this.toCronJobRecord(doc) : null;
  }

  async listCronJobs(enabledOnly = false): Promise<CronJobRecord[]> {
    const docs = await this.firestore.queryCollection(this.col("cron_jobs"), {
      ...(enabledOnly
        ? { filters: [{ field: "enabled", op: "==", value: true }] }
        : {}),
      orderBy: [{ field: "createdAt", direction: "asc" }],
    });
    return docs.map((d) => this.toCronJobRecord(d));
  }

  async deleteCronJob(id: string): Promise<boolean> {
    const docId = encodeURIComponent(id);
    const existing = await this.firestore.getDoc(this.col("cron_jobs"), docId);
    if (!existing) {
      return false;
    }
    await this.firestore.deleteDoc(this.col("cron_jobs"), docId);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Distributed & Cron Locks (Firestore transactional lease locks)
  // ---------------------------------------------------------------------------

  async acquireDistributedLock(
    lockKey: string,
    ownerId: string,
    ttlMs: number,
    now = Date.now(),
  ): Promise<boolean> {
    const safeTtlMs =
      Number.isFinite(ttlMs) && ttlMs > 0 ? Math.floor(ttlMs) : 1;
    const expiresAt = now + safeTtlMs;
    const docId = encodeURIComponent(lockKey);
    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get(this.col("distributed_locks"), docId);
      if (
        existing &&
        Number(existing.expiresAt ?? 0) > now &&
        existing.ownerId !== ownerId
      ) {
        return false;
      }
      await tx.set(this.col("distributed_locks"), docId, {
        lockKey,
        ownerId,
        expiresAt,
        acquiredAt: now,
      });
      return true;
    });
  }

  async releaseDistributedLock(
    lockKey: string,
    ownerId: string,
  ): Promise<boolean> {
    const docId = encodeURIComponent(lockKey);
    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get(this.col("distributed_locks"), docId);
      if (!existing || existing.ownerId !== ownerId) {
        return false;
      }
      await tx.delete(this.col("distributed_locks"), docId);
      return true;
    });
  }

  async tryAcquireCronLock(
    jobId: string,
    ownerId: string,
    ttlMs: number,
    now = Date.now(),
  ): Promise<boolean> {
    return this.acquireDistributedLock(
      `cron:${jobId}`,
      ownerId,
      ttlMs,
      now,
    );
  }
}

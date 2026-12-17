import { createHash } from "node:crypto";
import { redactSecrets } from "./memory";
import type { MaybePromise } from "./types";

/** Persisted shared memory artifact record. */
export interface SharedArtifactRecord {
  id: string;
  spaceId: string;
  path: string;
  content: string;
  contentHash: string;
  etag: string;
  aclTag: string;
  updatedByActorId: string;
  onBehalfOfUserId: string;
  approvedByUserId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertSharedArtifactInput {
  id?: string;
  spaceId: string;
  path: string;
  content: string;
  aclTag?: string;
  expectedEtag?: string | null;
  updatedByActorId: string;
  onBehalfOfUserId: string;
  approvedByUserId?: string | null;
  now?: number;
}

export interface QuerySharedArtifactsInput {
  spaceId: string;
  allowedAclTags: readonly string[];
  query?: string;
  limit?: number;
}

/** Immutable dual-identity audit record for Space artifact mutations. */
export interface AuditLogRecord {
  eventId: string;
  timestamp: number;
  spaceId: string;
  roomEpoch: number | null;
  actorAgentId: string | null;
  onBehalfOfUserId: string;
  approvedByUserId: string | null;
  actionType: string;
  targetResource: string;
  inputHash: string | null;
  outputDiffHash: string | null;
  provenanceRefs: string[];
}

export interface AppendAuditLogInput {
  eventId?: string;
  timestamp?: number;
  spaceId: string;
  roomEpoch?: number | null;
  actorAgentId?: string | null;
  onBehalfOfUserId: string;
  approvedByUserId?: string | null;
  actionType: string;
  targetResource: string;
  inputHash?: string | null;
  outputDiffHash?: string | null;
  provenanceRefs?: readonly string[];
}

export interface ListAuditLogsInput {
  spaceId: string;
  limit?: number;
}

/** Structural store interface satisfied by `SqliteStore` and `StorageAdapter` for shared artifacts and audit logs. */
export interface SharedArtifactStoreLike {
  upsertSharedArtifact(
    input: UpsertSharedArtifactInput,
  ): MaybePromise<SharedArtifactRecord>;
  getSharedArtifact(
    spaceId: string,
    path: string,
    allowedAclTags?: readonly string[],
  ): MaybePromise<SharedArtifactRecord | null>;
  querySharedArtifacts(
    input: QuerySharedArtifactsInput,
  ): MaybePromise<SharedArtifactRecord[]>;
  appendAuditLog(entry: AppendAuditLogInput): MaybePromise<AuditLogRecord>;
  listAuditLogs(input: ListAuditLogsInput): MaybePromise<AuditLogRecord[]>;
}

/** Error thrown when a shared artifact path violates traversal or character safety rules. */
export class ArtifactPathError extends Error {
  readonly status = 400;
  readonly rawPath: string;

  constructor(rawPath: string, reason: string) {
    super(`Invalid shared artifact path '${rawPath}': ${reason}`);
    this.name = "ArtifactPathError";
    this.rawPath = rawPath;
  }
}

/** Error thrown in strict mode when raw secret tokens are detected in artifact content. */
export class ArtifactSecretLeakError extends Error {
  readonly status = 422;
  readonly path: string;

  constructor(path: string, message?: string) {
    super(
      message ??
        `Secret token detected in shared artifact '${path}' while rejectLeakedSecrets=true`,
    );
    this.name = "ArtifactSecretLeakError";
    this.path = path;
  }
}

/**
 * Normalizes a shared artifact path with Unicode NFKC and rejects null bytes,
 * Windows backslashes, absolute paths, and standard or fullwidth traversal segments.
 */
export function validateSafeArtifactPath(path: string): string {
  if (typeof path !== "string") {
    throw new ArtifactPathError(String(path), "path must be a string");
  }
  if (path.includes("\0")) {
    throw new ArtifactPathError(path, "null bytes are not allowed");
  }
  if (path.includes("\\")) {
    throw new ArtifactPathError(path, "backslashes are not allowed");
  }

  const normalized = path.normalize("NFKC").trim();
  if (!normalized) {
    throw new ArtifactPathError(path, "path must be non-empty");
  }
  if (normalized.includes("\0")) {
    throw new ArtifactPathError(path, "null bytes are not allowed");
  }
  if (normalized.includes("\\")) {
    throw new ArtifactPathError(path, "backslashes are not allowed");
  }
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new ArtifactPathError(path, "absolute paths are not allowed");
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new ArtifactPathError(
        path,
        `disallowed path segment '${segment || "<empty>"}'`,
      );
    }
  }

  return segments.join("/");
}

export interface SharedArtifactManagerOptions {
  store: SharedArtifactStoreLike;
  redactSecrets?: (input: string) => string;
  rejectLeakedSecrets?: boolean;
}

export interface WriteArtifactInput {
  spaceId: string;
  path: string;
  content: string;
  aclTag?: string;
  expectedEtag?: string | null;
  actorId: string;
  actorType: "human" | "agent";
  onBehalfOfUserId: string;
  approvedByUserId?: string | null;
  roomEpoch?: number | null;
  provenanceRefs?: readonly string[];
}

export interface ReadArtifactInput {
  spaceId: string;
  path: string;
  allowedAclTags: readonly string[];
}

export interface SearchArtifactsInput {
  spaceId: string;
  allowedAclTags: readonly string[];
  query?: string;
  limit?: number;
}

/**
 * Manages Space-scoped shared memory artifacts with optimistic `etag` locking,
 * path normalization/traversal prevention, secret scanning, pre-retrieval ACL
 * enforcement, and dual-identity audit logging.
 */
export class SharedArtifactManager {
  private readonly store: SharedArtifactStoreLike;
  private readonly redactFn: (input: string) => string;
  private readonly rejectLeakedSecrets: boolean;

  constructor(options: SharedArtifactManagerOptions) {
    this.store = options.store;
    this.redactFn = options.redactSecrets ?? redactSecrets;
    this.rejectLeakedSecrets = options.rejectLeakedSecrets ?? false;
  }

  async writeArtifact(input: WriteArtifactInput): Promise<SharedArtifactRecord> {
    const safePath = validateSafeArtifactPath(input.path);
    const sanitizedContent = this.redactFn(input.content);

    if (this.rejectLeakedSecrets && sanitizedContent !== input.content) {
      throw new ArtifactSecretLeakError(safePath);
    }

    const inputHash = createHash("sha256")
      .update(input.content, "utf8")
      .digest("hex");

    const record = await this.store.upsertSharedArtifact({
      spaceId: input.spaceId,
      path: safePath,
      content: sanitizedContent,
      aclTag: input.aclTag,
      expectedEtag: input.expectedEtag,
      updatedByActorId: input.actorId,
      onBehalfOfUserId: input.onBehalfOfUserId,
      approvedByUserId: input.approvedByUserId ?? null,
    });

    await this.store.appendAuditLog({
      spaceId: input.spaceId,
      roomEpoch: input.roomEpoch ?? null,
      actorAgentId: input.actorType === "agent" ? input.actorId : null,
      onBehalfOfUserId: input.onBehalfOfUserId,
      approvedByUserId: input.approvedByUserId ?? null,
      actionType: "artifact.write",
      targetResource: safePath,
      inputHash,
      outputDiffHash: record.contentHash,
      provenanceRefs: input.provenanceRefs ?? [],
    });

    return record;
  }

  async readArtifact(
    input: ReadArtifactInput,
  ): Promise<SharedArtifactRecord | null> {
    const safePath = validateSafeArtifactPath(input.path);
    if (input.allowedAclTags.length === 0) {
      return null;
    }
    return await this.store.getSharedArtifact(
      input.spaceId,
      safePath,
      input.allowedAclTags,
    );
  }

  async searchArtifacts(
    input: SearchArtifactsInput,
  ): Promise<SharedArtifactRecord[]> {
    if (input.allowedAclTags.length === 0) {
      return [];
    }
    return await this.store.querySharedArtifacts({
      spaceId: input.spaceId,
      allowedAclTags: input.allowedAclTags,
      query: input.query,
      limit: input.limit,
    });
  }

  async listAuditTrail(
    spaceId: string,
    limit?: number,
  ): Promise<AuditLogRecord[]> {
    return await this.store.listAuditLogs({ spaceId, limit });
  }
}

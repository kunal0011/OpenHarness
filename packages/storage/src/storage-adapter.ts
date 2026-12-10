import type {
  CreateSpaceInput,
  SessionId,
  SpaceBlueprint,
  SpaceMember,
  SpaceRole,
  UpdateSpaceInput,
} from "@harness/core";
import {
  SqliteStore,
  type AppendAuditLogInput,
  type AuditLogRecord,
  type CheckpointRecord,
  type CreateCheckpointRecordInput,
  type CreateSessionInput,
  type CustomRegistryRecord,
  type EventLogEntry,
  type ListAuditLogsInput,
  type QuerySharedArtifactsInput,
  type SessionRecord,
  type SharedArtifactRecord,
  type UpdateSessionInput,
  type UpsertCustomRegistryInput,
  type UpsertSharedArtifactInput,
} from "./sqlite-store";

export type { EventLogEntry };

/** Synchronous or asynchronous return value for unified storage adapters. */
export type MaybePromise<T> = T | Promise<T>;

/**
 * Unified persistence abstraction supporting both local SQLite (`LocalSqliteStorageAdapter`)
 * and Cloud Run Firestore + GCS (`CloudStorageAdapter`).
 */
export interface StorageAdapter {
  // Sessions
  createSession(input?: CreateSessionInput): MaybePromise<SessionRecord>;
  getSession(id: SessionId): MaybePromise<SessionRecord | null>;
  updateSession(
    id: SessionId,
    patch: UpdateSessionInput,
  ): MaybePromise<SessionRecord | null>;
  listSessions(limit?: number): MaybePromise<SessionRecord[]>;
  deleteSession(id: SessionId): MaybePromise<boolean>;

  // Spaces & Members
  createSpace(input: CreateSpaceInput): MaybePromise<SpaceBlueprint>;
  getSpace(spaceId: string): MaybePromise<SpaceBlueprint | null>;
  listSpaces(): MaybePromise<SpaceBlueprint[]>;
  updateSpace(
    spaceId: string,
    patch: UpdateSpaceInput,
  ): MaybePromise<SpaceBlueprint | null>;
  deleteSpace(spaceId: string): MaybePromise<boolean>;
  upsertSpaceMember(
    spaceId: string,
    userId: string,
    role: SpaceRole,
    addedAt?: number,
  ): MaybePromise<SpaceMember>;
  listSpaceMembers(spaceId: string): MaybePromise<SpaceMember[]>;
  removeSpaceMember(spaceId: string, userId: string): MaybePromise<boolean>;
  getSpaceMemberRole(
    spaceId: string,
    userId: string,
  ): MaybePromise<SpaceRole | null>;

  // Custom Registries
  upsertCustomRegistry(
    input: UpsertCustomRegistryInput,
  ): MaybePromise<CustomRegistryRecord>;
  getCustomRegistry(name: string): MaybePromise<CustomRegistryRecord | null>;
  listCustomRegistries(scope?: string): MaybePromise<CustomRegistryRecord[]>;
  deleteCustomRegistry(name: string): MaybePromise<boolean>;

  // Checkpoints
  insertCheckpoint(
    input: CreateCheckpointRecordInput,
  ): MaybePromise<CheckpointRecord>;
  getCheckpoint(id: string): MaybePromise<CheckpointRecord | null>;
  listCheckpoints(sessionId: SessionId): MaybePromise<CheckpointRecord[]>;

  // Shared Artifacts & Audit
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

  // Event Replay
  appendEventLog(
    sessionId: SessionId,
    eventId: number,
    event: Record<string, unknown>,
    timestamp?: number,
  ): MaybePromise<EventLogEntry>;
  listEventsSince(
    sessionId: SessionId | undefined,
    lastEventId: number,
    limit?: number,
  ): MaybePromise<EventLogEntry[]>;
}

/**
 * Local-first `StorageAdapter` implementation backed by `SqliteStore`.
 */
export class LocalSqliteStorageAdapter implements StorageAdapter {
  readonly store: SqliteStore;
  private readonly ownsStore: boolean;

  constructor(storeOrDbPath: SqliteStore | string) {
    if (typeof storeOrDbPath === "string") {
      this.store = new SqliteStore(storeOrDbPath);
      this.ownsStore = true;
    } else {
      this.store = storeOrDbPath;
      this.ownsStore = false;
    }
  }

  async createSession(input?: CreateSessionInput): Promise<SessionRecord> {
    return this.store.createSession(input);
  }

  async getSession(id: SessionId): Promise<SessionRecord | null> {
    return this.store.getSession(id);
  }

  async updateSession(
    id: SessionId,
    patch: UpdateSessionInput,
  ): Promise<SessionRecord | null> {
    return this.store.updateSession(id, patch);
  }

  async listSessions(limit?: number): Promise<SessionRecord[]> {
    return this.store.listSessions(limit);
  }

  async deleteSession(id: SessionId): Promise<boolean> {
    return this.store.deleteSession(id);
  }

  async createSpace(input: CreateSpaceInput): Promise<SpaceBlueprint> {
    return this.store.createSpace(input);
  }

  async getSpace(spaceId: string): Promise<SpaceBlueprint | null> {
    return this.store.getSpace(spaceId);
  }

  async listSpaces(): Promise<SpaceBlueprint[]> {
    return this.store.listSpaces();
  }

  async updateSpace(
    spaceId: string,
    patch: UpdateSpaceInput,
  ): Promise<SpaceBlueprint | null> {
    return this.store.updateSpace(spaceId, patch);
  }

  async deleteSpace(spaceId: string): Promise<boolean> {
    return this.store.deleteSpace(spaceId);
  }

  async upsertSpaceMember(
    spaceId: string,
    userId: string,
    role: SpaceRole,
    addedAt?: number,
  ): Promise<SpaceMember> {
    return this.store.upsertSpaceMember(spaceId, userId, role, addedAt);
  }

  async listSpaceMembers(spaceId: string): Promise<SpaceMember[]> {
    return this.store.listSpaceMembers(spaceId);
  }

  async removeSpaceMember(spaceId: string, userId: string): Promise<boolean> {
    return this.store.removeSpaceMember(spaceId, userId);
  }

  async getSpaceMemberRole(
    spaceId: string,
    userId: string,
  ): Promise<SpaceRole | null> {
    return this.store.getSpaceMemberRole(spaceId, userId);
  }

  async upsertCustomRegistry(
    input: UpsertCustomRegistryInput,
  ): Promise<CustomRegistryRecord> {
    return this.store.upsertCustomRegistry(input);
  }

  async getCustomRegistry(name: string): Promise<CustomRegistryRecord | null> {
    return this.store.getCustomRegistry(name);
  }

  async listCustomRegistries(scope?: string): Promise<CustomRegistryRecord[]> {
    return this.store.listCustomRegistries(scope);
  }

  async deleteCustomRegistry(name: string): Promise<boolean> {
    return this.store.deleteCustomRegistry(name);
  }

  async insertCheckpoint(
    input: CreateCheckpointRecordInput,
  ): Promise<CheckpointRecord> {
    return this.store.insertCheckpoint(input);
  }

  async getCheckpoint(id: string): Promise<CheckpointRecord | null> {
    return this.store.getCheckpoint(id);
  }

  async listCheckpoints(sessionId: SessionId): Promise<CheckpointRecord[]> {
    return this.store.listCheckpoints(sessionId);
  }

  async upsertSharedArtifact(
    input: UpsertSharedArtifactInput,
  ): Promise<SharedArtifactRecord> {
    return this.store.upsertSharedArtifact(input);
  }

  async getSharedArtifact(
    spaceId: string,
    path: string,
    allowedAclTags?: readonly string[],
  ): Promise<SharedArtifactRecord | null> {
    return this.store.getSharedArtifact(spaceId, path, allowedAclTags);
  }

  async querySharedArtifacts(
    input: QuerySharedArtifactsInput,
  ): Promise<SharedArtifactRecord[]> {
    return this.store.querySharedArtifacts(input);
  }

  async appendAuditLog(entry: AppendAuditLogInput): Promise<AuditLogRecord> {
    return this.store.appendAuditLog(entry);
  }

  async listAuditLogs(input: ListAuditLogsInput): Promise<AuditLogRecord[]> {
    return this.store.listAuditLogs(input);
  }

  async appendEventLog(
    sessionId: SessionId,
    eventId: number,
    event: Record<string, unknown>,
    timestamp?: number,
  ): Promise<EventLogEntry> {
    return this.store.appendEventLog(sessionId, eventId, event, timestamp);
  }

  async listEventsSince(
    sessionId: SessionId | undefined,
    lastEventId: number,
    limit?: number,
  ): Promise<EventLogEntry[]> {
    return this.store.listEventsSince(sessionId, lastEventId, limit);
  }

  close(): void {
    if (this.ownsStore) {
      this.store.close();
    }
  }
}

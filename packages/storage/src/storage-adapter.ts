import type {
  ChannelSource,
  CreateSpaceInput,
  MaybePromise,
  SessionId,
  SpaceBlueprint,
  SpaceMember,
  SpaceRole,
  TaskRecord,
  UpdateSpaceInput,
} from "@harness/core";
import {
  SqliteStore,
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
  type EventLogEntry,
  type IndexMessageInput,
  type ListAuditLogsInput,
  type PairingStatus,
  type PermissionGrantFilter,
  type PermissionGrantRecord,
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

export type { EventLogEntry, MaybePromise };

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

  // Event Replay (v1 + v2)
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
  appendEventLogV2(
    sessionId: SessionId,
    seq: number,
    event: Record<string, unknown>,
    timestamp?: number,
  ): MaybePromise<EventLogEntry>;
  listEventsSinceSeq(
    sessionId: SessionId,
    sinceSeq: number,
    limit?: number,
  ): MaybePromise<EventLogEntry[]>;
  getMaxEventSeq(sessionId: SessionId): MaybePromise<number>;
  getMinEventSeq(sessionId: SessionId): MaybePromise<number | null>;
  pruneEventLog(options: {
    sessionId?: SessionId;
    maxPerSession?: number;
    maxAgeMs?: number;
    now?: number;
  }): MaybePromise<number>;

  // Tasks
  upsertTask(task: TaskRecord): MaybePromise<TaskRecord>;
  getTask(id: string): MaybePromise<TaskRecord | null>;
  listTasks(filter?: TaskFilter): MaybePromise<TaskRecord[]>;
  deleteTask(id: string): MaybePromise<boolean>;

  // Message FTS & Session Search
  indexMessage(input: IndexMessageInput): MaybePromise<void>;
  removeSessionMessages(sessionId: SessionId): MaybePromise<number>;
  rebuildSessionFts(
    sessionId: SessionId,
    entries: Array<{
      entryId: string;
      role: string;
      content: string;
      createdAt?: number;
    }>,
  ): MaybePromise<void>;
  sessionSearch(
    query: string,
    options?: SessionSearchOptions,
  ): MaybePromise<SessionSearchResult[]>;

  // Permission Grants
  upsertPermissionGrant(
    input: UpsertPermissionGrantInput,
  ): MaybePromise<PermissionGrantRecord>;
  listPermissionGrants(
    filter?: PermissionGrantFilter,
  ): MaybePromise<PermissionGrantRecord[]>;
  revokePermissionGrant(id: string): MaybePromise<boolean>;
  clearSessionGrants(sessionId: string): MaybePromise<number>;

  // Auth Pairing
  createPairingRequest(
    input: CreatePairingInput,
  ): MaybePromise<AuthPairingRecord>;
  approvePairingCode(
    code: string,
    now?: number,
  ): MaybePromise<AuthPairingRecord | null>;
  rejectPairing(
    channel: ChannelSource,
    peerId: string,
  ): MaybePromise<boolean>;
  getPairing(
    channel: ChannelSource,
    peerId: string,
  ): MaybePromise<AuthPairingRecord | null>;
  isPeerAllowed(
    channel: ChannelSource,
    peerId: string,
  ): MaybePromise<boolean>;
  listPairings(status?: PairingStatus): MaybePromise<AuthPairingRecord[]>;

  // Checkpoint Redo Stack
  pushCheckpointRedo(
    sessionId: SessionId,
    entry: {
      headEntryId: string | null;
      workspaceCommitHash: string | null;
      checkpointId: string | null;
    },
    createdAt?: number,
  ): MaybePromise<CheckpointRedoRecord>;
  popCheckpointRedo(
    sessionId: SessionId,
  ): MaybePromise<CheckpointRedoRecord | null>;
  getCheckpointRedoDepth(sessionId: SessionId): MaybePromise<number>;
  clearCheckpointRedo(sessionId: SessionId): MaybePromise<void>;

  // Session Worktrees
  upsertSessionWorktree(
    input: UpsertSessionWorktreeInput,
  ): MaybePromise<SessionWorktreeRecord>;
  getSessionWorktree(
    sessionId: SessionId,
  ): MaybePromise<SessionWorktreeRecord | null>;
  listSessionWorktrees(
    status?: "active" | "merged" | "removed",
  ): MaybePromise<SessionWorktreeRecord[]>;
  deleteSessionWorktree(sessionId: SessionId): MaybePromise<boolean>;

  // Cron Jobs
  upsertCronJob(input: UpsertCronJobInput): MaybePromise<CronJobRecord>;
  getCronJob(id: string): MaybePromise<CronJobRecord | null>;
  listCronJobs(enabledOnly?: boolean): MaybePromise<CronJobRecord[]>;
  deleteCronJob(id: string): MaybePromise<boolean>;

  // Distributed & Cron Locks
  tryAcquireCronLock(
    jobId: string,
    ownerId: string,
    ttlMs: number,
    now?: number,
  ): MaybePromise<boolean>;
  acquireDistributedLock(
    lockKey: string,
    ownerId: string,
    ttlMs: number,
    now?: number,
  ): MaybePromise<boolean>;
  releaseDistributedLock(
    lockKey: string,
    ownerId: string,
  ): MaybePromise<boolean>;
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

  async appendEventLogV2(
    sessionId: SessionId,
    seq: number,
    event: Record<string, unknown>,
    timestamp?: number,
  ): Promise<EventLogEntry> {
    return this.store.appendEventLogV2(sessionId, seq, event, timestamp);
  }

  async listEventsSinceSeq(
    sessionId: SessionId,
    sinceSeq: number,
    limit?: number,
  ): Promise<EventLogEntry[]> {
    return this.store.listEventsSinceSeq(sessionId, sinceSeq, limit);
  }

  async getMaxEventSeq(sessionId: SessionId): Promise<number> {
    return this.store.getMaxEventSeq(sessionId);
  }

  async getMinEventSeq(sessionId: SessionId): Promise<number | null> {
    return this.store.getMinEventSeq(sessionId);
  }

  async pruneEventLog(options: {
    sessionId?: SessionId;
    maxPerSession?: number;
    maxAgeMs?: number;
    now?: number;
  }): Promise<number> {
    return this.store.pruneEventLog(options);
  }

  async upsertTask(task: TaskRecord): Promise<TaskRecord> {
    return this.store.upsertTask(task);
  }

  async getTask(id: string): Promise<TaskRecord | null> {
    return this.store.getTask(id);
  }

  async listTasks(filter?: TaskFilter): Promise<TaskRecord[]> {
    return this.store.listTasks(filter);
  }

  async deleteTask(id: string): Promise<boolean> {
    return this.store.deleteTask(id);
  }

  async indexMessage(input: IndexMessageInput): Promise<void> {
    this.store.indexMessage(input);
  }

  async removeSessionMessages(sessionId: SessionId): Promise<number> {
    return this.store.removeSessionMessages(sessionId);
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
    this.store.rebuildSessionFts(sessionId, entries);
  }

  async sessionSearch(
    query: string,
    options?: SessionSearchOptions,
  ): Promise<SessionSearchResult[]> {
    return this.store.sessionSearch(query, options);
  }

  async upsertPermissionGrant(
    input: UpsertPermissionGrantInput,
  ): Promise<PermissionGrantRecord> {
    return this.store.upsertPermissionGrant(input);
  }

  async listPermissionGrants(
    filter?: PermissionGrantFilter,
  ): Promise<PermissionGrantRecord[]> {
    return this.store.listPermissionGrants(filter);
  }

  async revokePermissionGrant(id: string): Promise<boolean> {
    return this.store.revokePermissionGrant(id);
  }

  async clearSessionGrants(sessionId: string): Promise<number> {
    return this.store.clearSessionGrants(sessionId);
  }

  async createPairingRequest(
    input: CreatePairingInput,
  ): Promise<AuthPairingRecord> {
    return this.store.createPairingRequest(input);
  }

  async approvePairingCode(
    code: string,
    now?: number,
  ): Promise<AuthPairingRecord | null> {
    return this.store.approvePairingCode(code, now);
  }

  async rejectPairing(
    channel: ChannelSource,
    peerId: string,
  ): Promise<boolean> {
    return this.store.rejectPairing(channel, peerId);
  }

  async getPairing(
    channel: ChannelSource,
    peerId: string,
  ): Promise<AuthPairingRecord | null> {
    return this.store.getPairing(channel, peerId);
  }

  async isPeerAllowed(
    channel: ChannelSource,
    peerId: string,
  ): Promise<boolean> {
    return this.store.isPeerAllowed(channel, peerId);
  }

  async listPairings(status?: PairingStatus): Promise<AuthPairingRecord[]> {
    return this.store.listPairings(status);
  }

  async pushCheckpointRedo(
    sessionId: SessionId,
    entry: {
      headEntryId: string | null;
      workspaceCommitHash: string | null;
      checkpointId: string | null;
    },
    createdAt?: number,
  ): Promise<CheckpointRedoRecord> {
    return this.store.pushCheckpointRedo(sessionId, entry, createdAt);
  }

  async popCheckpointRedo(
    sessionId: SessionId,
  ): Promise<CheckpointRedoRecord | null> {
    return this.store.popCheckpointRedo(sessionId);
  }

  async getCheckpointRedoDepth(sessionId: SessionId): Promise<number> {
    return this.store.getCheckpointRedoDepth(sessionId);
  }

  async clearCheckpointRedo(sessionId: SessionId): Promise<void> {
    this.store.clearCheckpointRedo(sessionId);
  }

  async upsertSessionWorktree(
    input: UpsertSessionWorktreeInput,
  ): Promise<SessionWorktreeRecord> {
    return this.store.upsertSessionWorktree(input);
  }

  async getSessionWorktree(
    sessionId: SessionId,
  ): Promise<SessionWorktreeRecord | null> {
    return this.store.getSessionWorktree(sessionId);
  }

  async listSessionWorktrees(
    status?: "active" | "merged" | "removed",
  ): Promise<SessionWorktreeRecord[]> {
    return this.store.listSessionWorktrees(status);
  }

  async deleteSessionWorktree(sessionId: SessionId): Promise<boolean> {
    return this.store.deleteSessionWorktree(sessionId);
  }

  async upsertCronJob(input: UpsertCronJobInput): Promise<CronJobRecord> {
    return this.store.upsertCronJob(input);
  }

  async getCronJob(id: string): Promise<CronJobRecord | null> {
    return this.store.getCronJob(id);
  }

  async listCronJobs(enabledOnly?: boolean): Promise<CronJobRecord[]> {
    return this.store.listCronJobs(enabledOnly);
  }

  async deleteCronJob(id: string): Promise<boolean> {
    return this.store.deleteCronJob(id);
  }

  async tryAcquireCronLock(
    jobId: string,
    ownerId: string,
    ttlMs: number,
    now?: number,
  ): Promise<boolean> {
    return this.store.tryAcquireCronLock(jobId, ownerId, ttlMs, now);
  }

  async acquireDistributedLock(
    lockKey: string,
    ownerId: string,
    ttlMs: number,
    now?: number,
  ): Promise<boolean> {
    return this.store.acquireDistributedLock(lockKey, ownerId, ttlMs, now);
  }

  async releaseDistributedLock(
    lockKey: string,
    ownerId: string,
  ): Promise<boolean> {
    return this.store.releaseDistributedLock(lockKey, ownerId);
  }

  close(): void {
    if (this.ownsStore) {
      this.store.close();
    }
  }
}

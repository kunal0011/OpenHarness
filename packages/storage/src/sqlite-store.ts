import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  createDefaultSpaceEgressPolicy,
  type ChannelSource,
  type CreateSpaceInput,
  type PermissionDecision,
  type SessionId,
  type SpaceBlueprint,
  type SpaceEgressPolicy,
  type SpaceMember,
  type SpacePinnedDoc,
  type SpaceRole,
  type TaskKind,
  type TaskRecord,
  type TaskStatus,
  type UpdateSpaceInput,
} from "@harness/core";

export type {
  CreateSpaceInput,
  SpaceBlueprint,
  SpaceEgressPolicy,
  SpaceMember,
  SpacePinnedDoc,
  SpaceRole,
  UpdateSpaceInput,
};

export interface SessionRecord {
  id: SessionId;
  title: string | null;
  channel: ChannelSource;
  workspaceDir: string | null;
  headEntryId: string | null;
  createdAt: number;
  updatedAt: number;
  metadata: Record<string, unknown> | null;
}

export interface CreateSessionInput {
  id?: SessionId;
  title?: string | null;
  channel?: ChannelSource;
  workspaceDir?: string | null;
  headEntryId?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface UpdateSessionInput {
  title?: string | null;
  channel?: ChannelSource;
  workspaceDir?: string | null;
  headEntryId?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface IndexMessageInput {
  sessionId: SessionId;
  entryId: string;
  role: string;
  content: string;
  createdAt?: number;
}

export interface SessionSearchOptions {
  sessionId?: SessionId;
  limit?: number;
}

export interface SessionSearchResult {
  sessionId: SessionId;
  entryId: string;
  role: string;
  content: string;
  snippet: string;
  rank: number;
  createdAt: number;
}

export type PairingStatus = "pending" | "approved" | "rejected" | "expired";

export interface AuthPairingRecord {
  id: string;
  channel: ChannelSource;
  peerId: string;
  code: string | null;
  status: PairingStatus;
  expiresAt: number;
  createdAt: number;
  approvedAt: number | null;
  metadata: Record<string, unknown> | null;
}

export interface CreatePairingInput {
  channel: ChannelSource;
  peerId: string;
  code: string;
  expiresAt: number;
  metadata?: Record<string, unknown> | null;
}

export type PermissionGrantScope =
  | "allow_once"
  | "allow_session"
  | "allow_tool_prefix"
  | "always_deny";

export interface PermissionGrantRecord {
  id: string;
  sessionId: string | null;
  agentId: string | null;
  toolPattern: string;
  scope: PermissionGrantScope;
  decision: PermissionDecision;
  createdAt: number;
  expiresAt: number | null;
}

export interface UpsertPermissionGrantInput {
  id?: string;
  sessionId?: string | null;
  agentId?: string | null;
  toolPattern: string;
  scope: PermissionGrantScope;
  decision: PermissionDecision;
  createdAt?: number;
  expiresAt?: number | null;
}

export interface PermissionGrantFilter {
  sessionId?: string;
  agentId?: string;
}

export interface CheckpointRecord {
  id: string;
  sessionId: SessionId;
  entryId: string;
  parentCheckpointId: string | null;
  preTurnCommitHash: string | null;
  postTurnCommitHash: string | null;
  filesChanged: string[];
  promptPreview: string;
  createdAt: number;
}

export interface CreateCheckpointRecordInput {
  id?: string;
  sessionId: SessionId;
  entryId: string;
  parentCheckpointId?: string | null;
  preTurnCommitHash?: string | null;
  postTurnCommitHash?: string | null;
  filesChanged?: string[];
  promptPreview: string;
  createdAt?: number;
}

export interface CustomRegistryRecord {
  name: string;
  source: Record<string, unknown>;
  scope: string;
  addedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertCustomRegistryInput {
  name: string;
  source: Record<string, unknown>;
  scope?: string;
  addedBy?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

/** Error thrown when an optimistic ETag precondition fails on a shared artifact write. */
export class EtagConflictError extends Error {
  readonly status = 409;
  readonly spaceId: string;
  readonly path: string;
  readonly expectedEtag: string | null;
  readonly actualEtag: string | null;

  constructor(
    spaceId: string,
    path: string,
    expectedEtag: string | null,
    actualEtag: string | null,
    message?: string,
  ) {
    super(
      message ??
        `ETag conflict for '${spaceId}:${path}': expected ${expectedEtag ?? "null"}, got ${actualEtag ?? "null"}`,
    );
    this.name = "EtagConflictError";
    this.spaceId = spaceId;
    this.path = path;
    this.expectedEtag = expectedEtag;
    this.actualEtag = actualEtag;
  }
}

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

export interface EventLogEntry {
  eventId: number;
  seq?: number;
  sessionId: SessionId;
  event: Record<string, unknown>;
  timestamp: number;
}

export interface CheckpointRedoRecord {
  id: number;
  sessionId: SessionId;
  headEntryId: string | null;
  workspaceCommitHash: string | null;
  checkpointId: string | null;
  createdAt: number;
}

export interface SessionWorktreeRecord {
  sessionId: SessionId;
  worktreePath: string;
  branchName: string;
  baseBranch: string | null;
  repoRoot: string;
  status: "active" | "merged" | "removed";
  createdAt: number;
  updatedAt: number;
}

export interface UpsertSessionWorktreeInput {
  sessionId: SessionId;
  worktreePath: string;
  branchName: string;
  baseBranch?: string | null;
  repoRoot: string;
  status?: "active" | "merged" | "removed";
  createdAt?: number;
  updatedAt?: number;
}

export interface CronJobRecord {
  id: string;
  name: string;
  schedule: string;
  prompt: string;
  sessionId: SessionId | null;
  workspaceDir: string | null;
  enabled: boolean;
  lastRunAt: number | null;
  nextRunAt: number | null;
  metadata: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertCronJobInput {
  id?: string;
  name: string;
  schedule: string;
  prompt: string;
  sessionId?: SessionId | null;
  workspaceDir?: string | null;
  enabled?: boolean;
  lastRunAt?: number | null;
  nextRunAt?: number | null;
  metadata?: Record<string, unknown> | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface TaskFilter {
  sessionId?: SessionId;
  kind?: TaskKind;
  status?: TaskStatus;
  limit?: number;
}

interface SessionRow {
  id: string;
  title: string | null;
  channel: string;
  workspace_dir: string | null;
  head_entry_id: string | null;
  created_at: number;
  updated_at: number;
  metadata: string | null;
}

interface PairingRow {
  id: string;
  channel: string;
  peer_id: string;
  code: string | null;
  status: PairingStatus;
  expires_at: number;
  created_at: number;
  approved_at: number | null;
  metadata: string | null;
}

interface PermissionGrantRow {
  id: string;
  session_id: string | null;
  agent_id: string | null;
  tool_pattern: string;
  scope: PermissionGrantScope;
  decision: PermissionDecision;
  created_at: number;
  expires_at: number | null;
}

interface CheckpointRow {
  id: string;
  session_id: string;
  entry_id: string;
  parent_checkpoint_id: string | null;
  pre_turn_commit_hash: string | null;
  post_turn_commit_hash: string | null;
  files_changed: string;
  prompt_preview: string;
  created_at: number;
}

interface CustomRegistryRow {
  name: string;
  source_json: string;
  scope: string;
  added_by: string | null;
  created_at: number;
  updated_at: number;
}

interface SpaceRow {
  space_id: string;
  name: string;
  description: string | null;
  instructions: string;
  image_hash: string;
  egress_policy_json: string;
  pinned_docs_json: string;
  mcp_connector_ids_json: string;
  cron_triggers_json: string;
  owner_id: string;
  created_at: number;
  updated_at: number;
}

interface SpaceMemberRow {
  space_id: string;
  user_id: string;
  role: SpaceRole;
  added_at: number;
}

interface SharedArtifactRow {
  id: string;
  space_id: string;
  path: string;
  content: string;
  content_hash: string;
  etag: string;
  acl_tag: string;
  updated_by_actor_id: string;
  on_behalf_of_user_id: string;
  approved_by_user_id: string | null;
  created_at: number;
  updated_at: number;
}

interface AuditLogRow {
  event_id: string;
  timestamp: number;
  space_id: string;
  room_epoch: number | null;
  actor_agent_id: string | null;
  on_behalf_of_user_id: string;
  approved_by_user_id: string | null;
  action_type: string;
  target_resource: string;
  input_hash: string | null;
  output_diff_hash: string | null;
  provenance_refs_json: string;
}

interface EventReplayLogRow {
  event_id: number;
  seq: number | null;
  session_id: string;
  event_json: string;
  timestamp: number;
}

interface TaskRow {
  id: string;
  kind: TaskKind;
  session_id: string;
  title: string;
  command: string | null;
  cwd: string | null;
  status: TaskStatus;
  pid: number | null;
  pgid: number | null;
  tty: number;
  output_path: string;
  bytes_written: number;
  exit_code: number | null;
  stalled_reason: string | null;
  started_at: number;
  ended_at: number | null;
}

interface CheckpointRedoRow {
  id: number;
  session_id: string;
  head_entry_id: string | null;
  workspace_commit_hash: string | null;
  checkpoint_id: string | null;
  created_at: number;
}

interface SessionWorktreeRow {
  session_id: string;
  worktree_path: string;
  branch_name: string;
  base_branch: string | null;
  repo_root: string;
  status: "active" | "merged" | "removed";
  created_at: number;
  updated_at: number;
}

interface CronJobRow {
  id: string;
  name: string;
  schedule: string;
  prompt: string;
  session_id: string | null;
  workspace_dir: string | null;
  enabled: number;
  last_run_at: number | null;
  next_run_at: number | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

interface SearchRow {
  sessionId: string;
  entryId: string;
  role: string;
  content: string;
  snippet: string;
  rank: number;
  createdAt: number;
}

function parseMetadata(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    title: row.title,
    channel: row.channel as ChannelSource,
    workspaceDir: row.workspace_dir,
    headEntryId: row.head_entry_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    metadata: parseMetadata(row.metadata),
  };
}

function mapPairingRow(row: PairingRow): AuthPairingRecord {
  return {
    id: row.id,
    channel: row.channel as ChannelSource,
    peerId: row.peer_id,
    code: row.code,
    status: row.status,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    approvedAt: row.approved_at,
    metadata: parseMetadata(row.metadata),
  };
}

function mapPermissionGrantRow(row: PermissionGrantRow): PermissionGrantRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    agentId: row.agent_id,
    toolPattern: row.tool_pattern,
    scope: row.scope,
    decision: row.decision,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function parseFilesChanged(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
    return [];
  } catch {
    return [];
  }
}

function mapCheckpointRow(row: CheckpointRow): CheckpointRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    entryId: row.entry_id,
    parentCheckpointId: row.parent_checkpoint_id,
    preTurnCommitHash: row.pre_turn_commit_hash,
    postTurnCommitHash: row.post_turn_commit_hash,
    filesChanged: parseFilesChanged(row.files_changed),
    promptPreview: row.prompt_preview,
    createdAt: row.created_at,
  };
}

function mapCustomRegistryRow(row: CustomRegistryRow): CustomRegistryRecord {
  return {
    name: row.name,
    source: parseMetadata(row.source_json) ?? {},
    scope: row.scope,
    addedBy: row.added_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseEgressPolicyJson(raw: string): SpaceEgressPolicy {
  const defaults = createDefaultSpaceEgressPolicy();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaults;
    }
    const obj = parsed as Record<string, unknown>;
    const mode =
      obj.mode === "deny_all" || obj.mode === "allowlist"
        ? obj.mode
        : defaults.mode;
    const allowedDomains = Array.isArray(obj.allowedDomains)
      ? obj.allowedDomains.filter((d): d is string => typeof d === "string")
      : [];
    const blockPrivateIps =
      typeof obj.blockPrivateIps === "boolean"
        ? obj.blockPrivateIps
        : defaults.blockPrivateIps;
    return { mode, allowedDomains, blockPrivateIps };
  } catch {
    return defaults;
  }
}

function parsePinnedDocsJson(raw: string): SpacePinnedDoc[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SpacePinnedDoc =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as SpacePinnedDoc).id === "string" &&
        typeof (item as SpacePinnedDoc).title === "string" &&
        typeof (item as SpacePinnedDoc).uri === "string",
    );
  } catch {
    return [];
  }
}

function mapSpaceRow(row: SpaceRow): SpaceBlueprint {
  return {
    spaceId: row.space_id,
    name: row.name,
    ...(row.description !== null ? { description: row.description } : {}),
    instructions: row.instructions,
    imageHash: row.image_hash,
    egressPolicy: parseEgressPolicyJson(row.egress_policy_json),
    pinnedDocs: parsePinnedDocsJson(row.pinned_docs_json),
    mcpConnectorIds: parseFilesChanged(row.mcp_connector_ids_json),
    cronTriggers: parseFilesChanged(row.cron_triggers_json),
    ownerId: row.owner_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSpaceMemberRow(row: SpaceMemberRow): SpaceMember {
  return {
    spaceId: row.space_id,
    userId: row.user_id,
    role: row.role,
    addedAt: row.added_at,
  };
}

function mapSharedArtifactRow(row: SharedArtifactRow): SharedArtifactRecord {
  return {
    id: row.id,
    spaceId: row.space_id,
    path: row.path,
    content: row.content,
    contentHash: row.content_hash,
    etag: row.etag,
    aclTag: row.acl_tag,
    updatedByActorId: row.updated_by_actor_id,
    onBehalfOfUserId: row.on_behalf_of_user_id,
    approvedByUserId: row.approved_by_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAuditLogRow(row: AuditLogRow): AuditLogRecord {
  return {
    eventId: row.event_id,
    timestamp: row.timestamp,
    spaceId: row.space_id,
    roomEpoch: row.room_epoch,
    actorAgentId: row.actor_agent_id,
    onBehalfOfUserId: row.on_behalf_of_user_id,
    approvedByUserId: row.approved_by_user_id,
    actionType: row.action_type,
    targetResource: row.target_resource,
    inputHash: row.input_hash,
    outputDiffHash: row.output_diff_hash,
    provenanceRefs: parseFilesChanged(row.provenance_refs_json),
  };
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Escapes arbitrary user search text into a safe FTS5 query string
 * when raw FTS5 syntax fails to parse.
 */
function toSafeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/"/g, '""').trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return "";
  return tokens.map((token) => `"${token}"`).join(" ");
}

/**
 * SQLite-backed persistence store using WAL mode (`busy_timeout=5000`),
 * FTS5 full-text message search, session metadata, and DM auth pairing state.
 */
export class SqliteStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });

    // Set busy_timeout first so concurrent initialization waits instead of failing immediately.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");

    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        channel TEXT NOT NULL DEFAULT 'cli',
        workspace_dir TEXT,
        head_entry_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        metadata TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_updated_at
        ON sessions(updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        session_id UNINDEXED,
        entry_id UNINDEXED,
        role UNINDEXED,
        content,
        created_at UNINDEXED,
        tokenize = 'porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS auth_pairing (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        code TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        approved_at INTEGER,
        metadata TEXT,
        UNIQUE(channel, peer_id)
      );

      CREATE INDEX IF NOT EXISTS idx_auth_pairing_code
        ON auth_pairing(code);

      CREATE INDEX IF NOT EXISTS idx_auth_pairing_status
        ON auth_pairing(status);

      CREATE TABLE IF NOT EXISTS permission_grants (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        agent_id TEXT,
        tool_pattern TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('allow_once', 'allow_session', 'allow_tool_prefix', 'always_deny')),
        decision TEXT NOT NULL CHECK (decision IN ('allow', 'ask', 'deny')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_permission_grants_session_agent
        ON permission_grants(session_id, agent_id);

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        parent_checkpoint_id TEXT,
        pre_turn_commit_hash TEXT,
        post_turn_commit_hash TEXT,
        files_changed TEXT NOT NULL,
        prompt_preview TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_checkpoints_session_created
        ON checkpoints(session_id, created_at);

      CREATE TABLE IF NOT EXISTS custom_registries (
        name TEXT PRIMARY KEY,
        source_json TEXT NOT NULL,
        scope TEXT NOT NULL,
        added_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS spaces (
        space_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        instructions TEXT NOT NULL,
        image_hash TEXT NOT NULL,
        egress_policy_json TEXT NOT NULL,
        pinned_docs_json TEXT NOT NULL,
        mcp_connector_ids_json TEXT NOT NULL,
        cron_triggers_json TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS space_members (
        space_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer', 'approver')),
        added_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_space_members_space
        ON space_members(space_id);

      CREATE TABLE IF NOT EXISTS shared_artifacts (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        path TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        etag TEXT NOT NULL,
        acl_tag TEXT NOT NULL DEFAULT 'space:member',
        updated_by_actor_id TEXT NOT NULL,
        on_behalf_of_user_id TEXT NOT NULL,
        approved_by_user_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(space_id, path)
      );

      CREATE INDEX IF NOT EXISTS idx_shared_artifacts_space_acl
        ON shared_artifacts(space_id, acl_tag);

      CREATE TABLE IF NOT EXISTS audit_log (
        event_id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        space_id TEXT NOT NULL,
        room_epoch INTEGER,
        actor_agent_id TEXT,
        on_behalf_of_user_id TEXT NOT NULL,
        approved_by_user_id TEXT,
        action_type TEXT NOT NULL,
        target_resource TEXT NOT NULL,
        input_hash TEXT,
        output_diff_hash TEXT,
        provenance_refs_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_log_space_ts
        ON audit_log(space_id, timestamp);

      CREATE TABLE IF NOT EXISTS event_replay_log (
        event_id INTEGER PRIMARY KEY,
        seq INTEGER,
        session_id TEXT NOT NULL,
        event_json TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        UNIQUE(session_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_event_replay_log_session_event
        ON event_replay_log(session_id, event_id);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('bash', 'subagent', 'cron', 'dream')),
        session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        command TEXT,
        cwd TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'killed', 'lost')),
        pid INTEGER,
        pgid INTEGER,
        tty INTEGER NOT NULL DEFAULT 0,
        output_path TEXT NOT NULL,
        bytes_written INTEGER NOT NULL DEFAULT 0,
        exit_code INTEGER,
        stalled_reason TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_session_status
        ON tasks(session_id, status, started_at DESC);

      CREATE INDEX IF NOT EXISTS idx_tasks_status
        ON tasks(status);

      CREATE TABLE IF NOT EXISTS checkpoint_redo_stack (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        head_entry_id TEXT,
        workspace_commit_hash TEXT,
        checkpoint_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_checkpoint_redo_stack_session
        ON checkpoint_redo_stack(session_id, id DESC);

      CREATE TABLE IF NOT EXISTS session_worktrees (
        session_id TEXT PRIMARY KEY,
        worktree_path TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        base_branch TEXT,
        repo_root TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'merged', 'removed')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cron_jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        schedule TEXT NOT NULL,
        prompt TEXT NOT NULL,
        session_id TEXT,
        workspace_dir TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        next_run_at INTEGER,
        metadata_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS distributed_locks (
        lock_key TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        acquired_at INTEGER NOT NULL
      );
    `);

    // Migrate pre-existing event_replay_log tables that predate the `seq` column
    const replayCols = this.db
      .query<{ name: string }, []>("PRAGMA table_info(event_replay_log);")
      .all();
    if (!replayCols.some((c) => c.name === "seq")) {
      this.db.exec("ALTER TABLE event_replay_log ADD COLUMN seq INTEGER;");
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_event_replay_log_session_seq ON event_replay_log(session_id, seq);",
    );
  }

  /** Returns active SQLite WAL and busy_timeout pragma values. */
  getPragmas(): { journalMode: string; busyTimeout: number } {
    const jm = this.db
      .query<{ journal_mode: string }, []>("PRAGMA journal_mode;")
      .get();
    const bt = this.db
      .query<{ timeout: number }, []>("PRAGMA busy_timeout;")
      .get();
    return {
      journalMode: (jm?.journal_mode ?? "").toLowerCase(),
      busyTimeout: bt?.timeout ?? 0,
    };
  }

  /** Creates a new session record and returns it. */
  createSession(input: CreateSessionInput = {}): SessionRecord {
    const now = Date.now();
    const id = input.id ?? crypto.randomUUID();
    const title = input.title ?? null;
    const channel = input.channel ?? "cli";
    const workspaceDir = input.workspaceDir ?? null;
    const headEntryId = input.headEntryId ?? null;
    const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;

    this.db
      .query(
        `INSERT INTO sessions (id, title, channel, workspace_dir, head_entry_id, created_at, updated_at, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        title,
        channel,
        workspaceDir,
        headEntryId,
        now,
        now,
        metadataJson,
      );

    return {
      id,
      title,
      channel,
      workspaceDir,
      headEntryId,
      createdAt: now,
      updatedAt: now,
      metadata: input.metadata ?? null,
    };
  }

  /** Fetches a session by ID, or null if not found. */
  getSession(id: SessionId): SessionRecord | null {
    const row = this.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?")
      .get(id);
    return row ? mapSessionRow(row) : null;
  }

  /** Lists sessions ordered by most recently updated. */
  listSessions(limit = 50): SessionRecord[] {
    const rows = this.db
      .query<SessionRow, [number]>(
        "SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?",
      )
      .all(limit);
    return rows.map(mapSessionRow);
  }

  /**
   * Atomically updates only the fields defined in `patch` (plus `updated_at`)
   * on an existing session and returns the updated record, or null if not found.
   */
  updateSession(
    id: SessionId,
    patch: UpdateSessionInput,
  ): SessionRecord | null {
    const now = Date.now();
    const setClauses: string[] = [];
    const params: (string | number | null)[] = [];

    if (patch.title !== undefined) {
      setClauses.push("title = ?");
      params.push(patch.title);
    }
    if (patch.channel !== undefined) {
      setClauses.push("channel = ?");
      params.push(patch.channel);
    }
    if (patch.workspaceDir !== undefined) {
      setClauses.push("workspace_dir = ?");
      params.push(patch.workspaceDir);
    }
    if (patch.headEntryId !== undefined) {
      setClauses.push("head_entry_id = ?");
      params.push(patch.headEntryId);
    }
    if (patch.metadata !== undefined) {
      setClauses.push("metadata = ?");
      params.push(patch.metadata ? JSON.stringify(patch.metadata) : null);
    }

    setClauses.push("updated_at = ?");
    params.push(now, id);

    const row = this.db
      .query<SessionRow, (string | number | null)[]>(
        `UPDATE sessions SET ${setClauses.join(", ")} WHERE id = ? RETURNING *`,
      )
      .get(...params);

    return row ? mapSessionRow(row) : null;
  }

  /** Deletes a session record and all session-scoped child rows atomically. Returns true if a session row was removed. */
  deleteSession(id: SessionId): boolean {
    const run = this.db.transaction(() => {
      this.db.query("DELETE FROM messages_fts WHERE session_id = ?").run(id);
      this.db.query("DELETE FROM checkpoints WHERE session_id = ?").run(id);
      this.db
        .query("DELETE FROM checkpoint_redo_stack WHERE session_id = ?")
        .run(id);
      this.db
        .query("DELETE FROM permission_grants WHERE session_id = ?")
        .run(id);
      this.db.query("DELETE FROM tasks WHERE session_id = ?").run(id);
      this.db
        .query("DELETE FROM event_replay_log WHERE session_id = ?")
        .run(id);
      this.db
        .query("DELETE FROM session_worktrees WHERE session_id = ?")
        .run(id);
      const result = this.db
        .query("DELETE FROM sessions WHERE id = ?")
        .run(id);
      return result.changes > 0;
    });
    return run();
  }

  /**
   * Indexes or updates a message entry in the FTS5 `messages_fts` virtual table.
   */
  indexMessage(input: IndexMessageInput): void {
    const createdAt = input.createdAt ?? Date.now();
    const run = this.db.transaction(() => {
      this.db
        .query("DELETE FROM messages_fts WHERE entry_id = ?")
        .run(input.entryId);
      this.db
        .query(
          `INSERT INTO messages_fts (session_id, entry_id, role, content, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          input.sessionId,
          input.entryId,
          input.role,
          input.content,
          String(createdAt),
        );
    });
    run();
  }

  /** Removes all indexed FTS5 messages for a session. */
  removeSessionMessages(sessionId: SessionId): number {
    const result = this.db
      .query("DELETE FROM messages_fts WHERE session_id = ?")
      .run(sessionId);
    return result.changes;
  }

  /**
   * Atomically replaces all FTS5 rows for `sessionId` with `entries` inside a
   * single SQLite transaction so rewound turns never leave ghost matches.
   */
  rebuildSessionFts(
    sessionId: SessionId,
    entries: Array<{
      entryId: string;
      role: string;
      content: string;
      createdAt?: number;
    }>,
  ): void {
    const run = this.db.transaction(() => {
      this.db
        .query("DELETE FROM messages_fts WHERE session_id = ?")
        .run(sessionId);
      const insertStmt = this.db.query(
        `INSERT INTO messages_fts (session_id, entry_id, role, content, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const fallbackNow = Date.now();
      for (const entry of entries) {
        insertStmt.run(
          sessionId,
          entry.entryId,
          entry.role,
          entry.content,
          String(entry.createdAt ?? fallbackNow),
        );
      }
    });
    run();
  }

  /**
   * Performs FTS5 full-text search across indexed session messages.
   * Gracefully falls back to quoted-token matching if raw FTS5 syntax fails.
   */
  sessionSearch(
    query: string,
    options: SessionSearchOptions = {},
  ): SessionSearchResult[] {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const limit = options.limit ?? 20;
    const sessionFilter = options.sessionId ?? null;

    const runQuery = (ftsExpr: string): SessionSearchResult[] => {
      if (!ftsExpr) return [];
      const rows = this.db
        .query<SearchRow, [string, string | null, string | null, number]>(
          `SELECT
             session_id AS sessionId,
             entry_id AS entryId,
             role,
             content,
             snippet(messages_fts, 3, '[', ']', '...', 16) AS snippet,
             bm25(messages_fts) AS rank,
             CAST(created_at AS INTEGER) AS createdAt
           FROM messages_fts
           WHERE messages_fts MATCH ?
             AND (? IS NULL OR session_id = ?)
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(ftsExpr, sessionFilter, sessionFilter, limit);
      return rows;
    };

    try {
      return runQuery(trimmed);
    } catch {
      const safeExpr = toSafeFtsQuery(trimmed);
      if (!safeExpr) return [];
      try {
        return runQuery(safeExpr);
      } catch {
        return [];
      }
    }
  }

  /** Creates or refreshes a pending DM pairing request for a channel/peer pair. */
  createPairingRequest(input: CreatePairingInput): AuthPairingRecord {
    const now = Date.now();
    const id = crypto.randomUUID();
    const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;

    this.db
      .query(
        `INSERT INTO auth_pairing (id, channel, peer_id, code, status, expires_at, created_at, approved_at, metadata)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL, ?)
         ON CONFLICT(channel, peer_id) DO UPDATE SET
           code = excluded.code,
           status = 'pending',
           expires_at = excluded.expires_at,
           created_at = excluded.created_at,
           approved_at = NULL,
           metadata = excluded.metadata`,
      )
      .run(
        id,
        input.channel,
        input.peerId,
        input.code,
        input.expiresAt,
        now,
        metadataJson,
      );

    const record = this.getPairing(input.channel, input.peerId);
    if (!record) {
      throw new Error("Failed to persist pairing request");
    }
    return record;
  }

  /**
   * Approves a pending pairing code if it has not expired.
   * Clears the one-time code upon approval and returns the updated record, or null.
   */
  approvePairingCode(
    code: string,
    now = Date.now(),
  ): AuthPairingRecord | null {
    const approve = this.db.transaction((): AuthPairingRecord | null => {
      const row = this.db
        .query<PairingRow, [string]>(
          "SELECT * FROM auth_pairing WHERE code = ? AND status = 'pending'",
        )
        .get(code);
      if (!row) return null;

      if (row.expires_at <= now) {
        this.db
          .query(
            "UPDATE auth_pairing SET status = 'expired', code = NULL WHERE id = ?",
          )
          .run(row.id);
        return null;
      }

      this.db
        .query(
          "UPDATE auth_pairing SET status = 'approved', approved_at = ?, code = NULL WHERE id = ?",
        )
        .run(now, row.id);

      const updated = this.db
        .query<PairingRow, [string]>("SELECT * FROM auth_pairing WHERE id = ?")
        .get(row.id);
      return updated ? mapPairingRow(updated) : null;
    });

    return approve();
  }

  /** Marks a peer's pairing record as rejected/revoked. */
  rejectPairing(channel: ChannelSource, peerId: string): boolean {
    const result = this.db
      .query(
        "UPDATE auth_pairing SET status = 'rejected', code = NULL WHERE channel = ? AND peer_id = ?",
      )
      .run(channel, peerId);
    return result.changes > 0;
  }

  /** Returns the pairing record for a specific channel + peer, or null. */
  getPairing(
    channel: ChannelSource,
    peerId: string,
  ): AuthPairingRecord | null {
    const row = this.db
      .query<PairingRow, [string, string]>(
        "SELECT * FROM auth_pairing WHERE channel = ? AND peer_id = ?",
      )
      .get(channel, peerId);
    return row ? mapPairingRow(row) : null;
  }

  /** Returns true only if the peer has an approved pairing record. */
  isPeerAllowed(channel: ChannelSource, peerId: string): boolean {
    const row = this.db
      .query<{ status: PairingStatus }, [string, string]>(
        "SELECT status FROM auth_pairing WHERE channel = ? AND peer_id = ?",
      )
      .get(channel, peerId);
    return row?.status === "approved";
  }

  /** Lists pairing records, optionally filtered by status. */
  listPairings(status?: PairingStatus): AuthPairingRecord[] {
    const rows = status
      ? this.db
          .query<PairingRow, [PairingStatus]>(
            "SELECT * FROM auth_pairing WHERE status = ? ORDER BY created_at DESC",
          )
          .all(status)
      : this.db
          .query<PairingRow, []>(
            "SELECT * FROM auth_pairing ORDER BY created_at DESC",
          )
          .all();
    return rows.map(mapPairingRow);
  }

  /** Inserts or updates a scoped permission grant record. */
  upsertPermissionGrant(input: UpsertPermissionGrantInput): PermissionGrantRecord {
    const id = input.id ?? crypto.randomUUID();
    const sessionId = input.sessionId ?? null;
    const agentId = input.agentId ?? null;
    const createdAt = input.createdAt ?? Date.now();
    const expiresAt = input.expiresAt ?? null;

    const row = this.db
      .query<
        PermissionGrantRow,
        [string, string | null, string | null, string, PermissionGrantScope, PermissionDecision, number, number | null]
      >(
        `INSERT INTO permission_grants (id, session_id, agent_id, tool_pattern, scope, decision, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           session_id = excluded.session_id,
           agent_id = excluded.agent_id,
           tool_pattern = excluded.tool_pattern,
           scope = excluded.scope,
           decision = excluded.decision,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at
         RETURNING *`,
      )
      .get(
        id,
        sessionId,
        agentId,
        input.toolPattern,
        input.scope,
        input.decision,
        createdAt,
        expiresAt,
      );

    if (!row) {
      throw new Error("Failed to persist permission grant");
    }
    return mapPermissionGrantRow(row);
  }

  /** Lists permission grants, optionally filtered by sessionId and/or agentId. */
  listPermissionGrants(filter?: PermissionGrantFilter): PermissionGrantRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];

    if (filter?.sessionId !== undefined) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter?.agentId !== undefined) {
      clauses.push("agent_id = ?");
      params.push(filter.agentId);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query<PermissionGrantRow, string[]>(
        `SELECT * FROM permission_grants ${whereClause} ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...params);
    return rows.map(mapPermissionGrantRow);
  }

  /** Revokes a permission grant by ID. Returns true if a grant was deleted. */
  revokePermissionGrant(id: string): boolean {
    const result = this.db
      .query("DELETE FROM permission_grants WHERE id = ?")
      .run(id);
    return result.changes > 0;
  }

  /** Removes all permission grants scoped to a session. Returns deleted count. */
  clearSessionGrants(sessionId: string): number {
    const result = this.db
      .query("DELETE FROM permission_grants WHERE session_id = ?")
      .run(sessionId);
    return result.changes;
  }

  /** Persists a checkpoint record and returns it. */
  insertCheckpoint(input: CreateCheckpointRecordInput): CheckpointRecord {
    const id = input.id ?? crypto.randomUUID();
    const parentCheckpointId = input.parentCheckpointId ?? null;
    const preTurnCommitHash = input.preTurnCommitHash ?? null;
    const postTurnCommitHash = input.postTurnCommitHash ?? null;
    const filesChanged = input.filesChanged ? [...input.filesChanged] : [];
    const createdAt = input.createdAt ?? Date.now();

    this.db
      .query(
        `INSERT INTO checkpoints (
           id, session_id, entry_id, parent_checkpoint_id,
           pre_turn_commit_hash, post_turn_commit_hash,
           files_changed, prompt_preview, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.entryId,
        parentCheckpointId,
        preTurnCommitHash,
        postTurnCommitHash,
        JSON.stringify(filesChanged),
        input.promptPreview,
        createdAt,
      );

    return {
      id,
      sessionId: input.sessionId,
      entryId: input.entryId,
      parentCheckpointId,
      preTurnCommitHash,
      postTurnCommitHash,
      filesChanged,
      promptPreview: input.promptPreview,
      createdAt,
    };
  }

  /** Fetches a checkpoint record by ID, or null if not found. */
  getCheckpoint(id: string): CheckpointRecord | null {
    const row = this.db
      .query<CheckpointRow, [string]>("SELECT * FROM checkpoints WHERE id = ?")
      .get(id);
    return row ? mapCheckpointRow(row) : null;
  }

  /** Lists checkpoints for a session ordered chronologically (oldest first). */
  listCheckpoints(sessionId: SessionId): CheckpointRecord[] {
    const rows = this.db
      .query<CheckpointRow, [string]>(
        "SELECT * FROM checkpoints WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
      )
      .all(sessionId);
    return rows.map(mapCheckpointRow);
  }

  /** Inserts or updates a persisted custom org/team registry entry. */
  upsertCustomRegistry(input: UpsertCustomRegistryInput): CustomRegistryRecord {
    const now = Date.now();
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? now;
    const scope = input.scope ?? "user";
    const addedBy = input.addedBy ?? null;
    const sourceJson = JSON.stringify(input.source);

    const row = this.db
      .query<
        CustomRegistryRow,
        [string, string, string, string | null, number, number]
      >(
        `INSERT INTO custom_registries (name, source_json, scope, added_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           source_json = excluded.source_json,
           scope = excluded.scope,
           added_by = excluded.added_by,
           updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get(input.name, sourceJson, scope, addedBy, createdAt, updatedAt);

    if (!row) {
      throw new Error(`Failed to persist custom registry '${input.name}'`);
    }
    return mapCustomRegistryRow(row);
  }

  /** Fetches a persisted custom registry by name, or null if not found. */
  getCustomRegistry(name: string): CustomRegistryRecord | null {
    const row = this.db
      .query<CustomRegistryRow, [string]>(
        "SELECT * FROM custom_registries WHERE name = ?",
      )
      .get(name);
    return row ? mapCustomRegistryRow(row) : null;
  }

  /** Lists persisted custom registries ordered alphabetically by name. */
  listCustomRegistries(scope?: string): CustomRegistryRecord[] {
    const rows = scope
      ? this.db
          .query<CustomRegistryRow, [string]>(
            "SELECT * FROM custom_registries WHERE scope = ? ORDER BY name ASC",
          )
          .all(scope)
      : this.db
          .query<CustomRegistryRow, []>(
            "SELECT * FROM custom_registries ORDER BY name ASC",
          )
          .all();
    return rows.map(mapCustomRegistryRow);
  }

  /** Deletes a persisted custom registry by name. Returns true if removed. */
  deleteCustomRegistry(name: string): boolean {
    const result = this.db
      .query("DELETE FROM custom_registries WHERE name = ?")
      .run(name);
    return result.changes > 0;
  }

  /** Persists a new Space blueprint and returns it. */
  createSpace(input: CreateSpaceInput): SpaceBlueprint {
    const now = Date.now();
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? createdAt;
    const spaceId = input.spaceId ?? crypto.randomUUID();
    const description = input.description ?? null;
    const instructions = input.instructions ?? "";
    const imageHash = input.imageHash ?? "";
    const defaults = createDefaultSpaceEgressPolicy();
    const egressPolicy: SpaceEgressPolicy = {
      mode: input.egressPolicy?.mode ?? defaults.mode,
      allowedDomains: [
        ...(input.egressPolicy?.allowedDomains ?? defaults.allowedDomains),
      ],
      blockPrivateIps:
        input.egressPolicy?.blockPrivateIps ?? defaults.blockPrivateIps,
    };
    const pinnedDocs = input.pinnedDocs
      ? input.pinnedDocs.map((d) => ({ ...d }))
      : [];
    const mcpConnectorIds = input.mcpConnectorIds
      ? [...input.mcpConnectorIds]
      : [];
    const cronTriggers = input.cronTriggers ? [...input.cronTriggers] : [];

    this.db
      .query(
        `INSERT INTO spaces (
           space_id, name, description, instructions, image_hash,
           egress_policy_json, pinned_docs_json, mcp_connector_ids_json,
           cron_triggers_json, owner_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        spaceId,
        input.name,
        description,
        instructions,
        imageHash,
        JSON.stringify(egressPolicy),
        JSON.stringify(pinnedDocs),
        JSON.stringify(mcpConnectorIds),
        JSON.stringify(cronTriggers),
        input.ownerId,
        createdAt,
        updatedAt,
      );

    return {
      spaceId,
      name: input.name,
      ...(description !== null ? { description } : {}),
      instructions,
      imageHash,
      egressPolicy,
      pinnedDocs,
      mcpConnectorIds,
      cronTriggers,
      ownerId: input.ownerId,
      createdAt,
      updatedAt,
    };
  }

  /** Fetches a Space blueprint by ID, or null if not found. */
  getSpace(spaceId: string): SpaceBlueprint | null {
    const row = this.db
      .query<SpaceRow, [string]>("SELECT * FROM spaces WHERE space_id = ?")
      .get(spaceId);
    return row ? mapSpaceRow(row) : null;
  }

  /** Lists all persisted Space blueprints ordered by most recently updated. */
  listSpaces(): SpaceBlueprint[] {
    const rows = this.db
      .query<SpaceRow, []>(
        "SELECT * FROM spaces ORDER BY updated_at DESC, rowid ASC",
      )
      .all();
    return rows.map(mapSpaceRow);
  }

  /** Updates specified fields on an existing Space blueprint, or returns null if not found. */
  updateSpace(
    spaceId: string,
    patch: UpdateSpaceInput,
  ): SpaceBlueprint | null {
    const run = this.db.transaction((): SpaceBlueprint | null => {
      const existing = this.getSpace(spaceId);
      if (!existing) {
        return null;
      }

      const now = Date.now();
      const setClauses: string[] = [];
      const params: (string | number | null)[] = [];

      if (patch.name !== undefined) {
        setClauses.push("name = ?");
        params.push(patch.name);
      }
      if (patch.description !== undefined) {
        setClauses.push("description = ?");
        params.push(patch.description);
      }
      if (patch.instructions !== undefined) {
        setClauses.push("instructions = ?");
        params.push(patch.instructions);
      }
      if (patch.imageHash !== undefined) {
        setClauses.push("image_hash = ?");
        params.push(patch.imageHash);
      }
      if (patch.egressPolicy !== undefined) {
        const mergedPolicy: SpaceEgressPolicy = {
          mode: patch.egressPolicy.mode ?? existing.egressPolicy.mode,
          allowedDomains: patch.egressPolicy.allowedDomains
            ? [...patch.egressPolicy.allowedDomains]
            : [...existing.egressPolicy.allowedDomains],
          blockPrivateIps:
            patch.egressPolicy.blockPrivateIps ??
            existing.egressPolicy.blockPrivateIps,
        };
        setClauses.push("egress_policy_json = ?");
        params.push(JSON.stringify(mergedPolicy));
      }
      if (patch.pinnedDocs !== undefined) {
        setClauses.push("pinned_docs_json = ?");
        params.push(JSON.stringify(patch.pinnedDocs));
      }
      if (patch.mcpConnectorIds !== undefined) {
        setClauses.push("mcp_connector_ids_json = ?");
        params.push(JSON.stringify(patch.mcpConnectorIds));
      }
      if (patch.cronTriggers !== undefined) {
        setClauses.push("cron_triggers_json = ?");
        params.push(JSON.stringify(patch.cronTriggers));
      }
      if (patch.ownerId !== undefined) {
        setClauses.push("owner_id = ?");
        params.push(patch.ownerId);
      }

      setClauses.push("updated_at = ?");
      params.push(now, spaceId);

      const row = this.db
        .query<SpaceRow, (string | number | null)[]>(
          `UPDATE spaces SET ${setClauses.join(", ")} WHERE space_id = ? RETURNING *`,
        )
        .get(...params);

      return row ? mapSpaceRow(row) : null;
    });

    return run();
  }

  /** Deletes a Space blueprint and its memberships atomically inside a transaction. */
  deleteSpace(spaceId: string): boolean {
    const run = this.db.transaction(() => {
      this.db
        .query("DELETE FROM space_members WHERE space_id = ?")
        .run(spaceId);
      const result = this.db
        .query("DELETE FROM spaces WHERE space_id = ?")
        .run(spaceId);
      return result.changes > 0;
    });
    return run();
  }

  /** Inserts or updates a member's RBAC role in a Space. */
  upsertSpaceMember(
    spaceId: string,
    userId: string,
    role: SpaceRole,
    addedAt?: number,
  ): SpaceMember {
    const ts = addedAt ?? Date.now();
    const row = this.db
      .query<SpaceMemberRow, [string, string, SpaceRole, number]>(
        `INSERT INTO space_members (space_id, user_id, role, added_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(space_id, user_id) DO UPDATE SET
           role = excluded.role
         RETURNING *`,
      )
      .get(spaceId, userId, role, ts);

    if (!row) {
      throw new Error(
        `Failed to persist space member '${userId}' for space '${spaceId}'`,
      );
    }
    return mapSpaceMemberRow(row);
  }

  /** Lists all members of a Space ordered by addedAt ascending. */
  listSpaceMembers(spaceId: string): SpaceMember[] {
    const rows = this.db
      .query<SpaceMemberRow, [string]>(
        "SELECT * FROM space_members WHERE space_id = ? ORDER BY added_at ASC, rowid ASC",
      )
      .all(spaceId);
    return rows.map(mapSpaceMemberRow);
  }

  /** Removes a member from a Space. Returns true if removed. */
  removeSpaceMember(spaceId: string, userId: string): boolean {
    const result = this.db
      .query("DELETE FROM space_members WHERE space_id = ? AND user_id = ?")
      .run(spaceId, userId);
    return result.changes > 0;
  }

  /** Returns the RBAC role for a user in a Space, or null if not a member. */
  getSpaceMemberRole(spaceId: string, userId: string): SpaceRole | null {
    const row = this.db
      .query<{ role: SpaceRole }, [string, string]>(
        "SELECT role FROM space_members WHERE space_id = ? AND user_id = ?",
      )
      .get(spaceId, userId);
    return row ? row.role : null;
  }

  /**
   * Optimistically upserts a shared memory artifact inside an `IMMEDIATE`
   * SQLite transaction, enforcing `expectedEtag` preconditions.
   */
  upsertSharedArtifact(input: UpsertSharedArtifactInput): SharedArtifactRecord {
    const run = this.db.transaction((): SharedArtifactRecord => {
      const existing = this.db
        .query<SharedArtifactRow, [string, string]>(
          "SELECT * FROM shared_artifacts WHERE space_id = ? AND path = ?",
        )
        .get(input.spaceId, input.path);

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
      const createdAt = existing?.created_at ?? now;
      const contentHash = createHash("sha256")
        .update(input.content, "utf8")
        .digest("hex");
      const etag = `${contentHash.slice(0, 16)}-${crypto.randomUUID().slice(0, 8)}`;
      const aclTag = input.aclTag ?? existing?.acl_tag ?? "space:member";
      const approvedByUserId = input.approvedByUserId ?? null;

      const row = this.db
        .query<
          SharedArtifactRow,
          [
            string,
            string,
            string,
            string,
            string,
            string,
            string,
            string,
            string,
            string | null,
            number,
            number,
          ]
        >(
          `INSERT INTO shared_artifacts (
             id, space_id, path, content, content_hash, etag, acl_tag,
             updated_by_actor_id, on_behalf_of_user_id, approved_by_user_id,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, path) DO UPDATE SET
             content = excluded.content,
             content_hash = excluded.content_hash,
             etag = excluded.etag,
             acl_tag = excluded.acl_tag,
             updated_by_actor_id = excluded.updated_by_actor_id,
             on_behalf_of_user_id = excluded.on_behalf_of_user_id,
             approved_by_user_id = excluded.approved_by_user_id,
             updated_at = excluded.updated_at
           RETURNING *`,
        )
        .get(
          id,
          input.spaceId,
          input.path,
          input.content,
          contentHash,
          etag,
          aclTag,
          input.updatedByActorId,
          input.onBehalfOfUserId,
          approvedByUserId,
          createdAt,
          now,
        );

      if (!row) {
        throw new Error(
          `Failed to persist shared artifact '${input.spaceId}:${input.path}'`,
        );
      }
      return mapSharedArtifactRow(row);
    });

    return run.immediate();
  }

  /**
   * Fetches a shared artifact by `(spaceId, path)`. When `allowedAclTags` is
   * provided, pre-filters via SQL `AND acl_tag IN (...)` and never returns unauthorized rows.
   */
  getSharedArtifact(
    spaceId: string,
    path: string,
    allowedAclTags?: readonly string[],
  ): SharedArtifactRecord | null {
    if (allowedAclTags !== undefined) {
      if (allowedAclTags.length === 0) {
        return null;
      }
      const placeholders = allowedAclTags.map(() => "?").join(", ");
      const row = this.db
        .query<SharedArtifactRow, string[]>(
          `SELECT * FROM shared_artifacts
           WHERE space_id = ? AND path = ? AND acl_tag IN (${placeholders})`,
        )
        .get(spaceId, path, ...allowedAclTags);
      return row ? mapSharedArtifactRow(row) : null;
    }

    const row = this.db
      .query<SharedArtifactRow, [string, string]>(
        "SELECT * FROM shared_artifacts WHERE space_id = ? AND path = ?",
      )
      .get(spaceId, path);
    return row ? mapSharedArtifactRow(row) : null;
  }

  /**
   * Searches shared artifacts with strict pre-retrieval SQL ACL filtering
   * (`WHERE space_id = ? AND acl_tag IN (...)`) before any keyword matching.
   */
  querySharedArtifacts(
    input: QuerySharedArtifactsInput,
  ): SharedArtifactRecord[] {
    if (input.allowedAclTags.length === 0) {
      return [];
    }

    const limit = input.limit ?? 50;
    const placeholders = input.allowedAclTags.map(() => "?").join(", ");
    const trimmedQuery = input.query?.trim() ?? "";

    if (!trimmedQuery) {
      const rows = this.db
        .query<SharedArtifactRow, (string | number)[]>(
          `SELECT * FROM shared_artifacts
           WHERE space_id = ? AND acl_tag IN (${placeholders})
           ORDER BY updated_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(input.spaceId, ...input.allowedAclTags, limit);
      return rows.map(mapSharedArtifactRow);
    }

    const likePattern = `%${escapeSqlLikePattern(trimmedQuery.toLowerCase())}%`;
    const rows = this.db
      .query<SharedArtifactRow, (string | number)[]>(
        `WITH allowed_artifacts AS (
           SELECT * FROM shared_artifacts
           WHERE space_id = ? AND acl_tag IN (${placeholders})
         )
         SELECT * FROM allowed_artifacts
         WHERE LOWER(path) LIKE ? ESCAPE '\\' OR LOWER(content) LIKE ? ESCAPE '\\'
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .all(
        input.spaceId,
        ...input.allowedAclTags,
        likePattern,
        likePattern,
        limit,
      );
    return rows.map(mapSharedArtifactRow);
  }

  /** Appends an immutable dual-identity audit event for a Space action. */
  appendAuditLog(entry: AppendAuditLogInput): AuditLogRecord {
    const eventId = entry.eventId ?? crypto.randomUUID();
    const timestamp = entry.timestamp ?? Date.now();
    const roomEpoch = entry.roomEpoch ?? null;
    const actorAgentId = entry.actorAgentId ?? null;
    const approvedByUserId = entry.approvedByUserId ?? null;
    const inputHash = entry.inputHash ?? null;
    const outputDiffHash = entry.outputDiffHash ?? null;
    const provenanceRefs = entry.provenanceRefs ? [...entry.provenanceRefs] : [];

    const row = this.db
      .query<
        AuditLogRow,
        [
          string,
          number,
          string,
          number | null,
          string | null,
          string,
          string | null,
          string,
          string,
          string | null,
          string | null,
          string,
        ]
      >(
        `INSERT INTO audit_log (
           event_id, timestamp, space_id, room_epoch, actor_agent_id,
           on_behalf_of_user_id, approved_by_user_id, action_type,
           target_resource, input_hash, output_diff_hash, provenance_refs_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get(
        eventId,
        timestamp,
        entry.spaceId,
        roomEpoch,
        actorAgentId,
        entry.onBehalfOfUserId,
        approvedByUserId,
        entry.actionType,
        entry.targetResource,
        inputHash,
        outputDiffHash,
        JSON.stringify(provenanceRefs),
      );

    if (!row) {
      throw new Error(`Failed to append audit log for space '${entry.spaceId}'`);
    }
    return mapAuditLogRow(row);
  }

  /** Lists audit log entries for a Space ordered most recent first. */
  listAuditLogs(input: ListAuditLogsInput): AuditLogRecord[] {
    const limit = input.limit ?? 100;
    const rows = this.db
      .query<AuditLogRow, [string, number]>(
        `SELECT * FROM audit_log
         WHERE space_id = ?
         ORDER BY timestamp DESC, rowid DESC
         LIMIT ?`,
      )
      .all(input.spaceId, limit);
    return rows.map(mapAuditLogRow);
  }

  /** Appends an ordered runtime event into the durable `event_replay_log` table. */
  appendEventLog(
    sessionId: SessionId,
    eventId: number,
    event: Record<string, unknown>,
    timestamp = Date.now(),
  ): EventLogEntry {
    const clonedEvent = { ...event };
    const seq =
      typeof clonedEvent.seq === "number" && Number.isFinite(clonedEvent.seq)
        ? Math.floor(clonedEvent.seq)
        : eventId;
    this.db
      .query(
        `INSERT INTO event_replay_log (event_id, seq, session_id, event_json, timestamp)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(event_id) DO UPDATE SET
           seq = excluded.seq,
           session_id = excluded.session_id,
           event_json = excluded.event_json,
           timestamp = excluded.timestamp`,
      )
      .run(eventId, seq, sessionId, JSON.stringify(clonedEvent), timestamp);

    return {
      eventId,
      seq,
      sessionId,
      event: clonedEvent,
      timestamp,
    };
  }

  /** Appends a Turn Items v2 event keyed by per-session monotonic `seq`. */
  appendEventLogV2(
    sessionId: SessionId,
    seq: number,
    event: Record<string, unknown>,
    timestamp = Date.now(),
  ): EventLogEntry {
    const clonedEvent = { ...event, v: 2, seq };
    const row = this.db
      .query<
        { event_id: number },
        [number, string, string, number]
      >(
        `INSERT INTO event_replay_log (seq, session_id, event_json, timestamp)
         VALUES (?, ?, ?, ?)
         RETURNING event_id`,
      )
      .get(seq, sessionId, JSON.stringify(clonedEvent), timestamp);

    return {
      eventId: row?.event_id ?? seq,
      seq,
      sessionId,
      event: clonedEvent,
      timestamp,
    };
  }

  /** Lists persisted replay events strictly after `lastEventId` in ascending order. */
  listEventsSince(
    sessionId: SessionId | undefined,
    lastEventId: number,
    limit = 500,
  ): EventLogEntry[] {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 500;
    const rows =
      sessionId !== undefined && sessionId !== "*"
        ? this.db
            .query<EventReplayLogRow, [string, number, number]>(
              `SELECT * FROM event_replay_log
               WHERE session_id = ? AND event_id > ?
               ORDER BY event_id ASC
               LIMIT ?`,
            )
            .all(sessionId, lastEventId, safeLimit)
        : this.db
            .query<EventReplayLogRow, [number, number]>(
              `SELECT * FROM event_replay_log
               WHERE event_id > ?
               ORDER BY event_id ASC
               LIMIT ?`,
            )
            .all(lastEventId, safeLimit);

    return rows.map((row) => ({
      eventId: row.event_id,
      ...(row.seq !== null ? { seq: row.seq } : {}),
      sessionId: row.session_id,
      event: parseMetadata(row.event_json) ?? {},
      timestamp: row.timestamp,
    }));
  }

  /** Lists persisted Turn Items v2 events for `sessionId` with `seq > sinceSeq`. */
  listEventsSinceSeq(
    sessionId: SessionId,
    sinceSeq: number,
    limit = 500,
  ): EventLogEntry[] {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 500;
    const rows = this.db
      .query<EventReplayLogRow, [string, number, number]>(
        `SELECT * FROM event_replay_log
         WHERE session_id = ? AND COALESCE(seq, event_id) > ?
         ORDER BY COALESCE(seq, event_id) ASC, event_id ASC
         LIMIT ?`,
      )
      .all(sessionId, sinceSeq, safeLimit);

    return rows.map((row) => ({
      eventId: row.event_id,
      seq: row.seq ?? row.event_id,
      sessionId: row.session_id,
      event: parseMetadata(row.event_json) ?? {},
      timestamp: row.timestamp,
    }));
  }

  /** Returns the maximum persisted sequence number for `sessionId` (0 if none). */
  getMaxEventSeq(sessionId: SessionId): number {
    const row = this.db
      .query<{ max_seq: number | null }, [string]>(
        `SELECT MAX(COALESCE(seq, event_id)) AS max_seq
         FROM event_replay_log
         WHERE session_id = ?`,
      )
      .get(sessionId);
    return row?.max_seq ?? 0;
  }

  /** Returns the minimum retained sequence number for `sessionId` (or `null` if empty). */
  getMinEventSeq(sessionId: SessionId): number | null {
    const row = this.db
      .query<{ min_seq: number | null }, [string]>(
        `SELECT MIN(COALESCE(seq, event_id)) AS min_seq
         FROM event_replay_log
         WHERE session_id = ?`,
      )
      .get(sessionId);
    return row?.min_seq ?? null;
  }

  /** Prunes old replay log entries by age and/or max count per session. */
  pruneEventLog(options: {
    sessionId?: SessionId;
    maxPerSession?: number;
    maxAgeMs?: number;
    now?: number;
  }): number {
    let deleted = 0;
    const now = options.now ?? Date.now();

    if (options.maxAgeMs !== undefined && options.maxAgeMs > 0) {
      const cutoff = now - options.maxAgeMs;
      const res = options.sessionId
        ? this.db
            .query(
              `DELETE FROM event_replay_log WHERE session_id = ? AND timestamp < ?`,
            )
            .run(options.sessionId, cutoff)
        : this.db
            .query(`DELETE FROM event_replay_log WHERE timestamp < ?`)
            .run(cutoff);
      deleted += res.changes;
    }

    if (options.maxPerSession !== undefined && options.maxPerSession >= 0) {
      const keep = Math.floor(options.maxPerSession);
      const sessionIds = options.sessionId
        ? [options.sessionId]
        : this.db
            .query<{ session_id: string }, []>(
              `SELECT DISTINCT session_id FROM event_replay_log`,
            )
            .all()
            .map((r) => r.session_id);

      for (const sid of sessionIds) {
        const res = this.db
          .query(
            `DELETE FROM event_replay_log
             WHERE session_id = ?
               AND event_id NOT IN (
                 SELECT event_id FROM event_replay_log
                 WHERE session_id = ?
                 ORDER BY COALESCE(seq, event_id) DESC, event_id DESC
                 LIMIT ?
               )`,
          )
          .run(sid, sid, keep);
        deleted += res.changes;
      }
    }

    return deleted;
  }

  // ---------------------------------------------------------------------------
  // Tasks (`tasks` table — unified TaskRegistry persistence)
  // ---------------------------------------------------------------------------

  upsertTask(task: TaskRecord): TaskRecord {
    this.db
      .query(
        `INSERT INTO tasks (
           id, kind, session_id, title, command, cwd, status,
           pid, pgid, tty, output_path, bytes_written, exit_code,
           stalled_reason, started_at, ended_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           session_id = excluded.session_id,
           title = excluded.title,
           command = excluded.command,
           cwd = excluded.cwd,
           status = excluded.status,
           pid = excluded.pid,
           pgid = excluded.pgid,
           tty = excluded.tty,
           output_path = excluded.output_path,
           bytes_written = excluded.bytes_written,
           exit_code = excluded.exit_code,
           stalled_reason = excluded.stalled_reason,
           started_at = excluded.started_at,
           ended_at = excluded.ended_at`,
      )
      .run(
        task.id,
        task.kind,
        task.sessionId,
        task.title,
        task.command ?? null,
        task.cwd ?? null,
        task.status,
        task.pid ?? null,
        task.pgid ?? null,
        task.tty ? 1 : 0,
        task.outputPath,
        task.bytesWritten,
        task.exitCode ?? null,
        task.stalledReason ?? null,
        task.startedAt,
        task.endedAt ?? null,
      );
    return { ...task };
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db
      .query<TaskRow, [string]>(`SELECT * FROM tasks WHERE id = ?`)
      .get(id);
    return row ? this.mapTaskRow(row) : null;
  }

  listTasks(filter: TaskFilter = {}): TaskRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.sessionId !== undefined) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.kind !== undefined) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.status !== undefined) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql =
      filter.limit !== undefined && filter.limit > 0 ? "LIMIT ?" : "";
    if (limitSql) {
      params.push(Math.floor(filter.limit!));
    }
    const rows = this.db
      .query<TaskRow, (string | number)[]>(
        `SELECT * FROM tasks ${where} ORDER BY started_at DESC ${limitSql}`,
      )
      .all(...params);
    return rows.map((row) => this.mapTaskRow(row));
  }

  deleteTask(id: string): boolean {
    const res = this.db.query(`DELETE FROM tasks WHERE id = ?`).run(id);
    return res.changes > 0;
  }

  private mapTaskRow(row: TaskRow): TaskRecord {
    return {
      id: row.id,
      kind: row.kind,
      sessionId: row.session_id,
      title: row.title,
      ...(row.command !== null ? { command: row.command } : {}),
      ...(row.cwd !== null ? { cwd: row.cwd } : {}),
      status: row.status,
      ...(row.pid !== null ? { pid: row.pid } : {}),
      ...(row.pgid !== null ? { pgid: row.pgid } : {}),
      tty: row.tty === 1,
      outputPath: row.output_path,
      bytesWritten: row.bytes_written,
      ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
      ...(row.stalled_reason !== null
        ? { stalledReason: row.stalled_reason }
        : {}),
      startedAt: row.started_at,
      ...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Checkpoint Redo Stack (`checkpoint_redo_stack`)
  // ---------------------------------------------------------------------------

  pushCheckpointRedo(
    sessionId: SessionId,
    entry: {
      headEntryId: string | null;
      workspaceCommitHash: string | null;
      checkpointId: string | null;
    },
    createdAt = Date.now(),
  ): CheckpointRedoRecord {
    const row = this.db
      .query<
        CheckpointRedoRow,
        [string, string | null, string | null, string | null, number]
      >(
        `INSERT INTO checkpoint_redo_stack (
           session_id, head_entry_id, workspace_commit_hash, checkpoint_id, created_at
         ) VALUES (?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get(
        sessionId,
        entry.headEntryId,
        entry.workspaceCommitHash,
        entry.checkpointId,
        createdAt,
      );
    if (!row) {
      throw new Error(`Failed to push checkpoint redo for session "${sessionId}"`);
    }
    return {
      id: row.id,
      sessionId: row.session_id,
      headEntryId: row.head_entry_id,
      workspaceCommitHash: row.workspace_commit_hash,
      checkpointId: row.checkpoint_id,
      createdAt: row.created_at,
    };
  }

  popCheckpointRedo(sessionId: SessionId): CheckpointRedoRecord | null {
    const run = this.db.transaction((): CheckpointRedoRecord | null => {
      const row = this.db
        .query<CheckpointRedoRow, [string]>(
          `SELECT * FROM checkpoint_redo_stack
           WHERE session_id = ?
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(sessionId);
      if (!row) {
        return null;
      }
      this.db
        .query(`DELETE FROM checkpoint_redo_stack WHERE id = ?`)
        .run(row.id);
      return {
        id: row.id,
        sessionId: row.session_id,
        headEntryId: row.head_entry_id,
        workspaceCommitHash: row.workspace_commit_hash,
        checkpointId: row.checkpoint_id,
        createdAt: row.created_at,
      };
    });
    return run.immediate();
  }

  getCheckpointRedoDepth(sessionId: SessionId): number {
    const row = this.db
      .query<{ cnt: number }, [string]>(
        `SELECT COUNT(*) AS cnt FROM checkpoint_redo_stack WHERE session_id = ?`,
      )
      .get(sessionId);
    return row?.cnt ?? 0;
  }

  clearCheckpointRedo(sessionId: SessionId): void {
    this.db
      .query(`DELETE FROM checkpoint_redo_stack WHERE session_id = ?`)
      .run(sessionId);
  }

  // ---------------------------------------------------------------------------
  // Session Worktrees (`session_worktrees`)
  // ---------------------------------------------------------------------------

  upsertSessionWorktree(
    input: UpsertSessionWorktreeInput,
  ): SessionWorktreeRecord {
    const now = Date.now();
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? now;
    const status = input.status ?? "active";
    const row = this.db
      .query<
        SessionWorktreeRow,
        [string, string, string, string | null, string, string, number, number]
      >(
        `INSERT INTO session_worktrees (
           session_id, worktree_path, branch_name, base_branch, repo_root, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           worktree_path = excluded.worktree_path,
           branch_name = excluded.branch_name,
           base_branch = excluded.base_branch,
           repo_root = excluded.repo_root,
           status = excluded.status,
           updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get(
        input.sessionId,
        input.worktreePath,
        input.branchName,
        input.baseBranch ?? null,
        input.repoRoot,
        status,
        createdAt,
        updatedAt,
      );
    if (!row) {
      throw new Error(
        `Failed to upsert session worktree for "${input.sessionId}"`,
      );
    }
    return {
      sessionId: row.session_id,
      worktreePath: row.worktree_path,
      branchName: row.branch_name,
      baseBranch: row.base_branch,
      repoRoot: row.repo_root,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getSessionWorktree(sessionId: SessionId): SessionWorktreeRecord | null {
    const row = this.db
      .query<SessionWorktreeRow, [string]>(
        `SELECT * FROM session_worktrees WHERE session_id = ?`,
      )
      .get(sessionId);
    if (!row) return null;
    return {
      sessionId: row.session_id,
      worktreePath: row.worktree_path,
      branchName: row.branch_name,
      baseBranch: row.base_branch,
      repoRoot: row.repo_root,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listSessionWorktrees(
    status?: "active" | "merged" | "removed",
  ): SessionWorktreeRecord[] {
    const rows = status
      ? this.db
          .query<SessionWorktreeRow, [string]>(
            `SELECT * FROM session_worktrees WHERE status = ? ORDER BY updated_at DESC`,
          )
          .all(status)
      : this.db
          .query<SessionWorktreeRow, []>(
            `SELECT * FROM session_worktrees ORDER BY updated_at DESC`,
          )
          .all();
    return rows.map((row) => ({
      sessionId: row.session_id,
      worktreePath: row.worktree_path,
      branchName: row.branch_name,
      baseBranch: row.base_branch,
      repoRoot: row.repo_root,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  deleteSessionWorktree(sessionId: SessionId): boolean {
    const res = this.db
      .query(`DELETE FROM session_worktrees WHERE session_id = ?`)
      .run(sessionId);
    return res.changes > 0;
  }

  // ---------------------------------------------------------------------------
  // Cron Jobs (`cron_jobs`)
  // ---------------------------------------------------------------------------

  upsertCronJob(input: UpsertCronJobInput): CronJobRecord {
    const now = Date.now();
    const id = input.id ?? crypto.randomUUID();
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? now;
    const row = this.db
      .query<
        CronJobRow,
        [
          string,
          string,
          string,
          string,
          string | null,
          string | null,
          number,
          number | null,
          number | null,
          string | null,
          number,
          number,
        ]
      >(
        `INSERT INTO cron_jobs (
           id, name, schedule, prompt, session_id, workspace_dir,
           enabled, last_run_at, next_run_at, metadata_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           schedule = excluded.schedule,
           prompt = excluded.prompt,
           session_id = excluded.session_id,
           workspace_dir = excluded.workspace_dir,
           enabled = excluded.enabled,
           last_run_at = excluded.last_run_at,
           next_run_at = excluded.next_run_at,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get(
        id,
        input.name,
        input.schedule,
        input.prompt,
        input.sessionId ?? null,
        input.workspaceDir ?? null,
        input.enabled === false ? 0 : 1,
        input.lastRunAt ?? null,
        input.nextRunAt ?? null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        createdAt,
        updatedAt,
      );
    if (!row) {
      throw new Error(`Failed to upsert cron job "${id}"`);
    }
    return this.mapCronJobRow(row);
  }

  getCronJob(id: string): CronJobRecord | null {
    const row = this.db
      .query<CronJobRow, [string]>(`SELECT * FROM cron_jobs WHERE id = ?`)
      .get(id);
    return row ? this.mapCronJobRow(row) : null;
  }

  listCronJobs(enabledOnly = false): CronJobRecord[] {
    const rows = enabledOnly
      ? this.db
          .query<CronJobRow, []>(
            `SELECT * FROM cron_jobs WHERE enabled = 1 ORDER BY created_at ASC`,
          )
          .all()
      : this.db
          .query<CronJobRow, []>(
            `SELECT * FROM cron_jobs ORDER BY created_at ASC`,
          )
          .all();
    return rows.map((row) => this.mapCronJobRow(row));
  }

  deleteCronJob(id: string): boolean {
    const res = this.db.query(`DELETE FROM cron_jobs WHERE id = ?`).run(id);
    return res.changes > 0;
  }

  private mapCronJobRow(row: CronJobRow): CronJobRecord {
    return {
      id: row.id,
      name: row.name,
      schedule: row.schedule,
      prompt: row.prompt,
      sessionId: row.session_id,
      workspaceDir: row.workspace_dir,
      enabled: row.enabled === 1,
      lastRunAt: row.last_run_at,
      nextRunAt: row.next_run_at,
      metadata: parseMetadata(row.metadata_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // ---------------------------------------------------------------------------
  // Distributed & Cron Locks (`distributed_locks`)
  // ---------------------------------------------------------------------------

  /**
   * Attempts to acquire (or renew if already owned or expired) an exclusive
   * lease lock inside an `IMMEDIATE` SQLite transaction.
   */
  acquireDistributedLock(
    lockKey: string,
    ownerId: string,
    ttlMs: number,
    now = Date.now(),
  ): boolean {
    const safeTtlMs =
      Number.isFinite(ttlMs) && ttlMs > 0 ? Math.floor(ttlMs) : 1;
    const expiresAt = now + safeTtlMs;
    const run = this.db.transaction((): boolean => {
      const existing = this.db
        .query<{ owner_id: string; expires_at: number }, [string]>(
          `SELECT owner_id, expires_at FROM distributed_locks WHERE lock_key = ?`,
        )
        .get(lockKey);
      if (
        existing &&
        existing.expires_at > now &&
        existing.owner_id !== ownerId
      ) {
        return false;
      }
      this.db
        .query(
          `INSERT INTO distributed_locks (lock_key, owner_id, expires_at, acquired_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(lock_key) DO UPDATE SET
             owner_id = excluded.owner_id,
             expires_at = excluded.expires_at,
             acquired_at = excluded.acquired_at`,
        )
        .run(lockKey, ownerId, expiresAt, now);
      return true;
    });
    return run.immediate();
  }

  /** Releases a distributed lock if currently held by `ownerId`. */
  releaseDistributedLock(lockKey: string, ownerId: string): boolean {
    const res = this.db
      .query(
        `DELETE FROM distributed_locks WHERE lock_key = ? AND owner_id = ?`,
      )
      .run(lockKey, ownerId);
    return res.changes > 0;
  }

  /** Acquires an exclusive cron execution lock for `jobId`. */
  tryAcquireCronLock(
    jobId: string,
    ownerId: string,
    ttlMs: number,
    now = Date.now(),
  ): boolean {
    return this.acquireDistributedLock(
      `cron:${jobId}`,
      ownerId,
      ttlMs,
      now,
    );
  }

  /** Closes the underlying SQLite connection. */
  close(): void {
    this.db.close();
  }
}

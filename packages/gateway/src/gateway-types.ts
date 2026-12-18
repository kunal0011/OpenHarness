import type { ServerWebSocket } from "bun";
import type {
  AgentEngine,
  ApprovalMode,
  ChannelSource,
  CostTracker,
  DiffHunk,
  EventBus,
  HarnessEvent,
  LaneScheduler,
  MaybePromise,
  ModelRegistry,
  PermissionDecision,
  QueueMode,
  RewindScope,
  SessionId,
  SpaceEgressPolicy,
  SpaceManager,
  SpacePinnedDoc,
  TaskRegistry,
  ToolRegistryLike,
  TranscriptTreeLike,
  TurnId,
} from "@harness/core";
import {
  SubprocessMutationBlockedError,
  type AgentRegistry,
  type AppBridgeHost,
  type MarketplaceManager,
  type McpManager,
  type RegisteredAgent,
  type SkillLoader,
  type TokenVault,
} from "@harness/extensibility";
import type {
  ApprovalPolicyEngine,
  SandboxBackend,
  SpaceSandboxSession,
  SpaceSandboxSessionOptions,
} from "@harness/sandbox";
import type {
  CheckpointManager,
  CreateSessionInput,
  EventLogEntry,
  PermissionGrantScope,
  SessionRecord,
  ShadowGit,
  SqliteStore,
  StorageAdapter,
} from "@harness/storage";
import type { ActorIdentity, AuthMiddleware } from "./auth-middleware";
import type { ChannelAdapter } from "./channel-adapter";
import type { CronScheduler } from "./cron";
import type { PairingManager } from "./pairing";
import type { PtyHost } from "./pty-host";
import type { QuotaManager } from "./quota-manager";
import type { RoomManager } from "./room-actor";
import type { StripeBillingService } from "./stripe-billing";

export const DEFAULT_GATEWAY_HOST = "127.0.0.1";
export const DEFAULT_GATEWAY_PORT = 18789;
export const DEFAULT_CLOUD_GATEWAY_HOST = "0.0.0.0";
export const DEFAULT_CLOUD_GATEWAY_PORT = 8080;
export const DEFAULT_MAX_REPLAY_EVENTS = 500;
export const DEFAULT_PERMISSION_TIMEOUT_MS = 60_000;

/** GCP Cloud Logging severity levels. */
export type LogSeverity =
  | "DEBUG"
  | "INFO"
  | "NOTICE"
  | "WARNING"
  | "ERROR"
  | "CRITICAL"
  | "ALERT"
  | "EMERGENCY";

/** Fixed-window per-client rate limiting configuration. */
export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
}

/** Request payload for submitting a turn through the Gateway. */
export interface GatewayTurnRequest {
  sessionId: SessionId;
  input: string;
  channel?: ChannelSource;
  turnId?: TurnId;
  mode?: QueueMode;
  workspaceDir?: string;
  permissionCeiling?: PermissionDecision;
  autoCheckpoints?: boolean;
}

/** Interactive permission prompt request sent to remote WebSocket clients. */
export interface PermissionPromptRequest {
  requestId?: string;
  sessionId: SessionId;
  turnId: TurnId;
  toolCallId?: string;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
  timeoutMs?: number;
  /** When true, avoids emitting a duplicate `permission.requested` event on `eventBus`. */
  skipEventBusEmit?: boolean;
}

/** Structural interface matching `@harness/tools` `FileTime`. */
export interface FileTimeLike {
  invalidatePaths(sessionId: SessionId, paths: readonly string[]): number;
  invalidateSession?(sessionId: SessionId): number;
}

/** Structural interface matching `@harness/tools` `ProcessManager`. */
export interface ProcessManagerLike {
  get?(id: string): unknown;
  list?(): MaybePromise<unknown[]>;
  readOutput?(
    id: string,
    opts?: { offset?: number; limit?: number },
  ): string | { output?: string; content?: string } | null;
  kill?(id: string): boolean | Promise<boolean>;
  stop?(id: string): boolean | Promise<boolean>;
}

/** Structural interface matching `@harness/tools` `OutputStore`. */
export interface OutputStoreLike {
  read?(id: string, opts?: { offset?: number; limit?: number }): string | null;
}

/** Error thrown when a turn targets a different workspace than its bound worktree. */
export class WorktreeWorkspaceMismatchError extends Error {
  readonly status = 409;
  readonly code = "WORKTREE_WORKSPACE_MISMATCH";

  constructor(
    readonly sessionId: SessionId,
    readonly boundWorkspaceDir: string,
    readonly requestedWorkspaceDir: string,
  ) {
    super(
      `Session "${sessionId}" is bound to worktree "${boundWorkspaceDir}" and cannot run in "${requestedWorkspaceDir}"`,
    );
    this.name = "WorktreeWorkspaceMismatchError";
  }
}

/** Structural interface matching `@harness/orchestration` `SubagentOrchestrator`. */
export interface SubagentOrchestratorLike {
  listTasks?(parentSessionId?: SessionId): unknown[];
  cancel?(taskId: string, reason?: string): boolean;
}

/** Structural worktree handle matching `@harness/orchestration` `WorktreeHandle`. */
export interface WorktreeHandleLike {
  readonly id: string;
  readonly repoDir: string;
  readonly path: string;
  readonly branchName: string;
  readonly baseRef: string;
  readonly createdAt: number;
}

/** Structural interface matching `@harness/orchestration` `WorktreeManager`. */
export interface WorktreeManagerLike {
  create(options?: {
    name?: string;
    branchName?: string;
    baseRef?: string;
  }): Promise<WorktreeHandleLike>;
  merge(
    worktreeOrId: WorktreeHandleLike | string,
    options?: {
      autoCommit?: boolean;
      commitMessage?: string;
      mergeMessage?: string;
    },
  ): Promise<{
    ok: boolean;
    merged: boolean;
    conflict: boolean;
    branchName: string;
    commitHash?: string;
    conflictedFiles?: string[];
    error?: string;
  }>;
  remove(
    worktreeOrId: WorktreeHandleLike | string,
    options?: { force?: boolean; deleteBranch?: boolean },
  ): Promise<void>;
}

/** Configuration options for {@link GatewayServer}. */
export interface GatewayServerOptions {
  /** Bind address. Defaults to `"127.0.0.1"` (loopback-only, fail-closed). */
  hostname?: string;
  /** Bind port. Defaults to `18789` (use `0` in tests for an ephemeral port). */
  port?: number;
  eventBus?: EventBus;
  laneScheduler?: LaneScheduler;
  agentEngine?: Pick<AgentEngine, "runTurn"> &
    Partial<
      Pick<
        AgentEngine,
        | "setApprovalMode"
        | "getApprovalMode"
        | "setModel"
        | "getModelId"
        | "setEffortLevel"
        | "getEffortLevel"
        | "setPlanMode"
        | "getPlanMode"
        | "compactNow"
      >
    >;
  store?: SqliteStore;
  getTree?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
  toolRegistry?: ToolRegistryLike;
  sandboxBackend?: SandboxBackend;
  costTracker?: CostTracker;
  worktreeManagerFactory?: (repoDir: string) => WorktreeManagerLike;
  pairing?: PairingManager;
  cron?: CronScheduler;
  cronScheduler?: CronScheduler;
  approvalPolicy?: ApprovalPolicyEngine;
  checkpointManager?: CheckpointManager;
  shadowGit?: ShadowGit;
  workspaceDir?: string;
  modelRegistry?: ModelRegistry;
  orchestrator?: SubagentOrchestratorLike;
  marketplaceManager?: MarketplaceManager;
  agentRegistry?: AgentRegistry;
  skillLoader?: SkillLoader;
  mcpManager?: McpManager;
  tokenVault?: TokenVault;
  quotaManager?: QuotaManager;
  stripeBilling?: StripeBillingService;
  appBridgeHost?: AppBridgeHost;
  spaceManager?: SpaceManager;
  roomManager?: RoomManager;
  authMiddleware?: AuthMiddleware;
  /** Enables Cloud Run defaults (`0.0.0.0` + `PORT ?? 8080`) and cloud hardening features. */
  cloudMode?: boolean;
  /** Optional local daemon bearer token enforced on HTTP routes (except `/health` and `OPTIONS`) and `/ws` upgrades. */
  daemonToken?: string;
  /** Strict CORS allowlist; `Access-Control-Allow-Origin` is emitted ONLY for matching origins. */
  corsAllowedOrigins?: string[];
  /** Per-client fixed-window HTTP rate limiter (excludes `/health`). */
  rateLimit?: RateLimitConfig;
  /** Trust `X-Forwarded-For` / `X-Real-IP` headers for rate limiting (default false, or `HARNESS_TRUST_PROXY=1`). */
  trustProxy?: boolean;
  /** Optional Meta WhatsApp webhook verification token for `GET /webhooks/whatsapp`. */
  whatsappVerifyToken?: string;
  /** Unified storage adapter for durable replay logs & session metadata (SQLite or Firestore+GCS). */
  storageAdapter?: StorageAdapter;
  /** Maximum number of events retained in the in-memory replay ring buffer. Defaults to 500. */
  maxReplayEvents?: number;
  /** When true, emits single-line GCP Cloud Logging JSON lifecycle logs. */
  structuredLogging?: boolean;
  /** Optional custom sink for `logStructured` output (defaults to `console.log`). */
  logSink?: (line: string) => void;
  /** Default fail-closed timeout (ms) for interactive permission prompts. Defaults to 60000ms. */
  permissionTimeoutMs?: number;
  /** Optional custom turn handler used when `agentEngine` is not provided. */
  onTurn?: (request: GatewayTurnRequest) => unknown | Promise<unknown>;
  /** Optional webhook handler invoked inside `LaneScheduler` for `POST /webhooks/:source`. */
  onWebhook?: (
    source: string,
    payload: unknown,
    headers: Record<string, string>,
  ) => unknown | Promise<unknown>;
  /** Per-daemon UI capability secret required via `X-Harness-UI-Cap` on sensitive mutation routes. */
  uiCapabilityToken?: string;
  /** Persistent daemon-owned PTY session host. Defaults to an internal `PtyHost`. */
  ptyHost?: PtyHost;
  /** Unified background task registry for `/api/tasks`. */
  taskRegistry?: TaskRegistry;
  /** Optional process manager for `/api/tasks/:id/output` and `/api/tasks/:id/stop`. */
  processManager?: ProcessManagerLike;
  /** Optional output store for reading persisted task outputs. */
  outputStore?: OutputStoreLike;
  /** Optional `FileTime` tracker invalidated after external `/api/fs/write` or diff hunk writes. */
  fileTime?: FileTimeLike;
  /** Optional cloud sandbox provisioning options for `environment: "cloud"` sessions. */
  spaceSandboxOptions?: Partial<
    Pick<
      SpaceSandboxSessionOptions,
      | "gceSpotProvider"
      | "envdEndpoint"
      | "envdExecClient"
      | "dockerBackend"
      | "fetchFn"
      | "allowNetwork"
    >
  >;
  /** Optional custom factory for provisioning cloud Space sandboxes (useful in tests/cloud). */
  spaceSandboxFactory?: (opts: {
    spaceId: string;
    sessionId: string;
    workspaceDir?: string | null;
    repoUrl?: string;
  }) => Promise<SpaceSandboxSession>;
  /** Whether to capture shadow-git/checkpoint snapshots on turns. Defaults to `true`. */
  autoCheckpoints?: boolean;
  /** Optional hook invoked by `POST /api/secrets/reload`. */
  onReloadSecrets?: (env?: Record<string, string>) => Promise<void> | void;
  /** Optional hook invoked by `POST /api/models/ollama-host`. */
  onUpdateOllamaHost?: (host: string) => Promise<void> | void;
  /** Optional hook invoked by `POST /api/models/test`. */
  onTestModel?: (payload: {
    provider: string;
    apiKey?: string;
    baseUrl?: string;
    modelId?: string;
  }) => Promise<{ ok: boolean; message?: string; models?: string[] }>;
  /** Optional hook invoked by `POST /api/settings`. */
  onUpdateSettings?: (patch: Record<string, unknown>) => Promise<void> | void;
  /** Optional fetch implementation used by `/api/models/test` probes. */
  fetchFn?: typeof fetch;
  /** Optional provider for active swarm snapshots returned by `GET /api/swarms`. */
  swarmProvider?: () => unknown[] | Promise<unknown[]>;
  /** Optional flush interval (ms) for channel adapter StreamCoalescer. Defaults to 1500ms. */
  adapterFlushIntervalMs?: number;
}

/** Alias for {@link GatewayServerOptions}. */
export type GatewayServerConfig = GatewayServerOptions;

/** Authenticated request actor metadata stored per HTTP/SSE/WS request. */
export interface RequestAuthContext {
  actor: ActorIdentity;
  isServiceAdmin: boolean;
  rawBearerToken?: string;
}

export interface CloudPtySession {
  id: string;
  sessionId: string;
  ownerUserId: string;
  sandbox: SpaceSandboxSession;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  createdAt: number;
  scrollback: string;
}

/** Per-connection metadata attached to Bun WebSocket clients. */
export interface WsClientData {
  kind?: "control" | "pty";
  clientId: string;
  sessionId?: SessionId;
  lastEventId?: number;
  sinceSeq?: number;
  lastSentEventId?: number;
  lastSentSeq?: number;
  replaying?: boolean;
  pendingReplayBuffer?: Array<{
    eventId: number;
    seq?: number;
    event: HarnessEvent;
  }>;
  roomSpaceId?: string;
  actor?: ActorIdentity;
  isServiceAdmin?: boolean;
  rawBearerToken?: string;
  ptyId?: string;
  ptyAutoCreated?: boolean;
  ptyDetach?: () => void;
  ptyCwd?: string;
  ptyCols?: number;
  ptyRows?: number;
  cloudPtyBuffer?: string;
}

export interface PendingPermission {
  requestId: string;
  sessionId: SessionId;
  turnId: TurnId;
  toolName?: string;
  args?: Record<string, unknown>;
  resolve: (decision: PermissionDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ActiveSseStream {
  sessionId?: SessionId;
  actor?: ActorIdentity;
  isServiceAdmin: boolean;
  lastSentEventId: number;
  lastSentSeq?: number;
  replaying?: boolean;
  pendingBuffer?: Array<{ eventId: number; seq?: number; event: HarnessEvent }>;
  sendEvent: (eventId: number, event: HarnessEvent) => void;
  close: () => void;
}

/** Internal context interface shared across decomposed Gateway route/WS/PTY modules. */
export interface GatewayContext {
  readonly hostname: string;
  readonly port: number;
  readonly cloudMode: boolean;
  readonly eventBus: EventBus;
  readonly laneScheduler: LaneScheduler;
  readonly pairing: PairingManager;
  readonly agentEngine?: GatewayServerOptions["agentEngine"];
  readonly store?: SqliteStore;
  readonly getTreeFn?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
  readonly toolRegistryInstance?: ToolRegistryLike;
  readonly sandboxBackendInstance?: SandboxBackend;
  readonly costTrackerInstance?: CostTracker;
  readonly worktreeManagerFactory?: (repoDir: string) => WorktreeManagerLike;
  readonly storageAdapterInstance?: StorageAdapter;
  readonly cron?: CronScheduler;
  readonly approvalPolicyEngine?: ApprovalPolicyEngine;
  readonly checkpointMgr?: CheckpointManager;
  readonly shadowGitInstance?: ShadowGit;
  workspaceDir?: string;
  readonly modelReg?: ModelRegistry;
  readonly orchestratorInstance?: SubagentOrchestratorLike;
  readonly marketplaceMgr?: MarketplaceManager;
  readonly agentReg?: AgentRegistry;
  readonly skillLoaderInstance?: SkillLoader;
  readonly mcpManagerInstance?: McpManager;
  readonly tokenVaultInstance?: TokenVault;
  readonly appBridgeHostInstance?: AppBridgeHost;
  readonly spaceMgr?: SpaceManager;
  readonly roomMgr?: RoomManager;
  readonly authMiddlewareInstance?: AuthMiddleware;
  readonly ptyHostInstance: PtyHost;
  readonly taskRegistryInstance?: TaskRegistry;
  readonly processManagerInstance?: ProcessManagerLike;
  readonly outputStoreInstance?: OutputStoreLike;
  readonly fileTimeInstance?: FileTimeLike;
  readonly spaceSandboxOptions?: GatewayServerOptions["spaceSandboxOptions"];
  readonly spaceSandboxFactory?: GatewayServerOptions["spaceSandboxFactory"];
  autoCheckpoints: boolean;
  readonly settingsState: Record<string, unknown>;
  readonly uiCapabilityToken?: string;
  readonly whatsappVerifyToken?: string;
  readonly maxReplayEvents: number;
  readonly structuredLogging: boolean;
  readonly onReloadSecrets?: (env?: Record<string, string>) => Promise<void> | void;
  readonly onUpdateOllamaHost?: (host: string) => Promise<void> | void;
  readonly onTestModel?: GatewayServerOptions["onTestModel"];
  readonly onUpdateSettings?: GatewayServerOptions["onUpdateSettings"];
  readonly fetchFn: typeof fetch;
  readonly swarmProvider?: () => unknown[] | Promise<unknown[]>;
  readonly onWebhook?: GatewayServerOptions["onWebhook"];

  readonly cloudSessionSandboxes: Map<SessionId, SpaceSandboxSession>;
  readonly cloudPtySessions: Map<string, CloudPtySession>;
  readonly ptyOwners: Map<string, string>;
  readonly wsClients: Set<ServerWebSocket<WsClientData>>;
  readonly sseStreams: Set<ActiveSseStream>;
  readonly pendingPermissions: Map<string, PendingPermission>;
  readonly activeTurnControllers: Map<
    SessionId,
    { turnId: TurnId; controller: AbortController }
  >;
  readonly sessionWorktrees: Map<
    SessionId,
    { manager: WorktreeManagerLike; handle: WorktreeHandleLike }
  >;
  readonly replayBuffer: EventLogEntry[];
  readonly nextEventId: number;

  getRequestAuth(rawReq: Request): RequestAuthContext;
  canAccessSession(
    auth: Pick<RequestAuthContext, "actor" | "isServiceAdmin">,
    session: SessionRecord,
    required?: "read" | "write" | "approve" | "manage",
  ): Promise<boolean>;
  canAccessSessionId(
    auth: Pick<RequestAuthContext, "actor" | "isServiceAdmin">,
    sessionId: SessionId,
    required?: "read" | "write" | "approve" | "manage",
    allowUncreated?: boolean,
  ): Promise<boolean>;
  checkUiCapability(
    headerVal: string | undefined,
    opts?: { requireInCloudMode?: boolean },
  ): { ok: false; code: string; error: string } | null;
  checkNotSubprocessHeader(
    headerVal: string | undefined,
  ): { ok: false; code: string; error: string } | null;
  resolveRateLimitKey(headers: Headers, rawReq?: Request): string;
  createSessionRecord(input: CreateSessionInput): Promise<SessionRecord>;
  getSessionRecord(id: SessionId): Promise<SessionRecord | null>;
  listSessionRecords(limit: number): Promise<SessionRecord[]>;
  deleteSessionRecord(id: SessionId): Promise<boolean>;
  ensureSessionRecord(
    sessionId: SessionId,
    channel: ChannelSource,
    workspaceDir?: string,
    metadata?: Record<string, unknown> | null,
  ): Promise<void>;
  clearSessionWorktreeRecord(sessionId: SessionId): Promise<void>;
  extractTranscriptMessages(
    sessionId: SessionId,
    headEntryId: string | null,
  ): Promise<
    Array<{
      id: string;
      role: "user" | "assistant" | "system";
      text: string;
      thinking?: string;
      toolCalls?: Array<{
        id: string;
        toolName: string;
        argsPreview: string;
        status: "completed" | "failed";
        output?: string;
      }>;
      timestamp: number;
    }>
  >;
  dispatchTurn(request: GatewayTurnRequest): Promise<unknown>;
  cancelSessionTurn(sessionId: SessionId, reason?: string): boolean;
  resolveSessionWorktree(session: SessionRecord): {
    manager: WorktreeManagerLike;
    handle: WorktreeHandleLike;
  } | null;
  resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    options?: {
      scope?: PermissionGrantScope | "allow_prefix" | "allow_workspace";
      rulePattern?: string;
    },
  ): boolean;
  setApprovalMode(
    mode: ApprovalMode,
    sessionId?: SessionId,
    reason?: string,
  ): ApprovalMode;
  setModel(modelId: string, sessionId?: SessionId): { modelId: string };
  refreshAgentRegistry(projectPath?: string): Promise<void>;
  findAdapterForWebhookSource(source: string): ChannelAdapter | undefined;
  recordWebhookEventDedup(key: string, now: number): boolean;
  getMinSessionSeq(sessionId: SessionId): Promise<number | null>;
  getMaxSessionSeq(sessionId: SessionId): Promise<number>;
  listEventsSinceSeqForSession(
    sessionId: SessionId,
    sinceSeq: number,
    limit: number,
  ): Promise<EventLogEntry[]>;
  getEventsSince(
    sessionId: SessionId | undefined,
    lastEventId: number,
  ): Promise<EventLogEntry[]>;
  scheduleRoomPersist(spaceId: string): void;
  hydrateSessionSeq(sessionId: SessionId): Promise<void>;
  quotaManager?: QuotaManager;
  stripeBilling?: StripeBillingService;
}

export function isValidPermissionDecision(
  value: unknown,
): value is PermissionDecision {
  return value === "allow" || value === "ask" || value === "deny";
}

export function isValidQueueMode(value: unknown): value is QueueMode {
  return value === "steer" || value === "followUp" || value === "collect";
}

export function isValidApprovalMode(value: unknown): value is ApprovalMode {
  return (
    value === "manual" ||
    value === "agent_auto" ||
    value === "classifier_auto" ||
    value === "full_auto"
  );
}

export function isValidRewindScope(value: unknown): value is RewindScope {
  return value === "both" || value === "conversation" || value === "workspace";
}

export function isRegistryPolicyOrSecurityError(err: unknown): boolean {
  if (err instanceof SubprocessMutationBlockedError) {
    return true;
  }
  if (!(err instanceof Error)) {
    return false;
  }
  const msg = err.message;
  return (
    msg.includes("blocked by organization policy") ||
    msg.includes("strictKnownMarketplaces") ||
    msg.includes("anti-impersonation") ||
    msg.includes("resembles reserved official marketplace") ||
    msg.includes("Official marketplace") ||
    msg.includes("impersonat") ||
    msg.includes("homograph") ||
    msg.includes("non-ASCII")
  );
}

export function sanitizeAgentForApi(
  agent: RegisteredAgent,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...agent };
  const stripped = new Set(agent.strippedPrivilegedFields);
  for (const field of ["permissionMode", "hooks", "mcpServers"] as const) {
    if (stripped.has(field) || out[field] === undefined) {
      delete out[field];
    }
  }
  return out;
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function parseSpacePinnedDoc(value: unknown): SpacePinnedDoc | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    !obj.id.trim() ||
    typeof obj.title !== "string" ||
    !obj.title.trim() ||
    typeof obj.uri !== "string" ||
    !obj.uri.trim()
  ) {
    return null;
  }
  if (obj.mimeType !== undefined && typeof obj.mimeType !== "string") {
    return null;
  }
  if (obj.sha256 !== undefined && typeof obj.sha256 !== "string") {
    return null;
  }
  if (obj.aclTag !== undefined && typeof obj.aclTag !== "string") {
    return null;
  }
  return {
    id: obj.id,
    title: obj.title,
    uri: obj.uri,
    ...(obj.mimeType !== undefined ? { mimeType: obj.mimeType } : {}),
    ...(obj.sha256 !== undefined ? { sha256: obj.sha256 } : {}),
    ...(obj.aclTag !== undefined ? { aclTag: obj.aclTag } : {}),
  };
}

export function parseSpacePinnedDocsArray(
  value: unknown,
): { docs: SpacePinnedDoc[] } | { error: string } {
  if (!Array.isArray(value)) {
    return { error: "Field 'pinnedDocs' must be an array" };
  }
  const docs: SpacePinnedDoc[] = [];
  for (const item of value) {
    const doc = parseSpacePinnedDoc(item);
    if (!doc) {
      return { error: "Invalid entry in 'pinnedDocs'" };
    }
    docs.push(doc);
  }
  return { docs };
}

export async function readJsonObjectBody(req: {
  json: () => Promise<unknown>;
}): Promise<{ body: Record<string, unknown> } | { error: string }> {
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "Request body must be a JSON object" };
    }
    return { body: parsed as Record<string, unknown> };
  } catch {
    return { error: "Invalid JSON body" };
  }
}

export function parsePartialEgressPolicy(
  value: unknown,
): Partial<SpaceEgressPolicy> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  const policy: Partial<SpaceEgressPolicy> = {};
  if (obj.mode !== undefined) {
    if (obj.mode !== "deny_all" && obj.mode !== "allowlist") {
      return null;
    }
    policy.mode = obj.mode;
  }
  if (obj.allowedDomains !== undefined) {
    if (!isStringArray(obj.allowedDomains)) {
      return null;
    }
    policy.allowedDomains = obj.allowedDomains;
  }
  if (obj.blockPrivateIps !== undefined) {
    if (typeof obj.blockPrivateIps !== "boolean") {
      return null;
    }
    policy.blockPrivateIps = obj.blockPrivateIps;
  }
  return policy;
}

export function extractDispatchText(result: unknown): string | undefined {
  if (typeof result === "string" && result.length > 0) {
    return result;
  }
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const text = (result as Record<string, unknown>).text;
    if (typeof text === "string" && text.length > 0) {
      return text;
    }
  }
  return undefined;
}

export function splitDiffRawLines(text: string): string[] {
  if (text.length === 0) return [];
  const raw: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      raw.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    raw.push(text.slice(start));
  }
  return raw;
}

export function applyDiffHunkResolutions(
  before: string,
  hunks: readonly DiffHunk[],
): string {
  if (hunks.length === 0) {
    return before;
  }
  const NO_NEWLINE_MARKER = "\\ No newline at end of file";
  const beforeLines = splitDiffRawLines(before);
  const sortedHunks = [...hunks].sort((a, b) =>
    a.oldStart !== b.oldStart
      ? a.oldStart - b.oldStart
      : a.oldLines - b.oldLines,
  );
  const output: string[] = [];
  let cursor = 0;
  for (const hunk of sortedHunks) {
    if (hunk.status === "rejected") continue;
    const rawStartIdx = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1;
    const startIdx = Math.max(cursor, Math.min(beforeLines.length, rawStartIdx));
    const endIdx = Math.max(
      startIdx,
      Math.min(beforeLines.length, startIdx + hunk.oldLines),
    );
    for (let k = cursor; k < startIdx; k += 1) {
      output.push(beforeLines[k]!);
    }
    for (let i = 0; i < hunk.lines.length; i += 1) {
      const line = hunk.lines[i]!;
      if (line === NO_NEWLINE_MARKER || line.startsWith("-")) continue;
      if (line.startsWith("+") || line.startsWith(" ")) {
        const hasNewline = hunk.lines[i + 1] !== NO_NEWLINE_MARKER;
        const text = line.slice(1);
        output.push(hasNewline ? `${text}\n` : text);
      }
    }
    cursor = endIdx;
  }
  for (let k = cursor; k < beforeLines.length; k += 1) {
    output.push(beforeLines[k]!);
  }
  return output.join("");
}

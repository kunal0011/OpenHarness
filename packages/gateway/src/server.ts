import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import type { Server, ServerWebSocket } from "bun";
import {
  EventBus,
  LaneScheduler,
  SpaceManager,
  SpaceNotFoundError,
  isValidSpaceRole,
  type AgentEngine,
  type ApprovalMode,
  type ChannelSource,
  type CostTracker,
  type CreateSpaceInput,
  type DiffHunk,
  type EffortLevel,
  type HarnessEvent,
  type ModelRegistry,
  type PermissionDecision,
  type PlanMode,
  type QueueMode,
  type RewindScope,
  type SessionId,
  type SpaceEgressPolicy,
  type SpacePinnedDoc,
  type TranscriptTreeLike,
  type TurnId,
  type Unsubscribe,
  type UpdateSpaceInput,
} from "@harness/core";
import {
  AgentRegistry,
  AppBridgeHost,
  MarketplaceManager,
  MarketplaceNameSchema,
  MarketplaceSourceSchema,
  PluginScopeSchema,
  SubprocessMutationBlockedError,
  TokenVault,
  assertNotSubprocessMutation,
  isBlockedOfficialName,
  isPluginBlockedByPolicy,
  isSourceAllowedByPolicy,
  validateOfficialNameSource,
  type MarketplaceSource,
  type McpManager,
  type PluginScope,
  type RegisteredAgent,
  type SkillLoader,
} from "@harness/extensibility";
import type { ApprovalPolicyEngine } from "@harness/sandbox";
import type {
  CheckpointManager,
  CreateSessionInput,
  EventLogEntry,
  PairingStatus,
  SessionRecord,
  ShadowGit,
  SqliteStore,
  StorageAdapter,
} from "@harness/storage";
import type {
  ChannelAdapter,
  GatewayHandle,
  InboundDispatchResult,
  InboundMessage,
  OutboundTarget,
} from "./channel-adapter";
import type { CronJobDefinition, CronScheduler } from "./cron";
import { PairingManager } from "./pairing";
import {
  WorkspaceAccessError,
  getWorkspaceGitDiff,
  getWorkspaceGitStatus,
  listWorkspaceTree,
  readWorkspaceFile,
  resolveWorkspacePath,
  writeWorkspaceFile,
} from "./workspace-api";
import {
  AuthMiddleware,
  ForbiddenError,
  UnauthorizedError,
  type ActorIdentity,
} from "./auth-middleware";
import {
  LeaseConflictError,
  RoomManager,
  StaleLeaseEpochError,
  type AwarenessPresence,
} from "./room-actor";

export const DEFAULT_GATEWAY_HOST = "127.0.0.1";
export const DEFAULT_GATEWAY_PORT = 18789;
export const DEFAULT_CLOUD_GATEWAY_HOST = "0.0.0.0";
export const DEFAULT_CLOUD_GATEWAY_PORT = 8080;
export const DEFAULT_MAX_REPLAY_EVENTS = 500;
const DEFAULT_PERMISSION_TIMEOUT_MS = 60_000;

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
}

/** Interactive permission prompt request sent to remote WebSocket clients. */
export interface PermissionPromptRequest {
  requestId?: string;
  sessionId: SessionId;
  turnId: TurnId;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
  timeoutMs?: number;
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
  getTree?: (sessionId: SessionId) => TranscriptTreeLike;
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
}

/** Alias for {@link GatewayServerOptions}. */
export type GatewayServerConfig = GatewayServerOptions;

/** Per-connection metadata attached to Bun WebSocket clients. */
interface WsClientData {
  kind?: "control" | "pty";
  clientId: string;
  sessionId?: SessionId;
  lastEventId?: number;
  lastSentEventId?: number;
  roomSpaceId?: string;
  actor?: ActorIdentity;
  ptyCwd?: string;
  ptyCols?: number;
  ptyRows?: number;
  ptyProc?: ReturnType<typeof Bun.spawn>;
}

interface PendingPermission {
  requestId: string;
  sessionId: SessionId;
  turnId: TurnId;
  resolve: (decision: PermissionDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveSseStream {
  sessionId?: SessionId;
  lastSentEventId: number;
  sendEvent: (eventId: number, event: HarnessEvent) => void;
  close: () => void;
}

function isValidPermissionDecision(value: unknown): value is PermissionDecision {
  return value === "allow" || value === "ask" || value === "deny";
}

function isValidQueueMode(value: unknown): value is QueueMode {
  return value === "steer" || value === "followUp" || value === "collect";
}

function isValidApprovalMode(value: unknown): value is ApprovalMode {
  return (
    value === "manual" ||
    value === "agent_auto" ||
    value === "classifier_auto" ||
    value === "full_auto"
  );
}

function isValidRewindScope(value: unknown): value is RewindScope {
  return value === "both" || value === "conversation" || value === "workspace";
}

function isRegistryPolicyOrSecurityError(err: unknown): boolean {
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

function sanitizeAgentForApi(agent: RegisteredAgent): Record<string, unknown> {
  const out: Record<string, unknown> = { ...agent };
  const stripped = new Set(agent.strippedPrivilegedFields);
  for (const field of ["permissionMode", "hooks", "mcpServers"] as const) {
    if (stripped.has(field) || out[field] === undefined) {
      delete out[field];
    }
  }
  return out;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseSpacePinnedDoc(value: unknown): SpacePinnedDoc | null {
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

function parseSpacePinnedDocsArray(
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

async function readJsonObjectBody(req: {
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

function parsePartialEgressPolicy(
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

function extractDispatchText(result: unknown): string | undefined {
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

/**
 * Local-first HTTP, SSE, and WebSocket control plane built on Hono and `Bun.serve`.
 * Default-binds to `127.0.0.1:18789`, streams `EventBus` events over `/event` and `/ws`,
 * mediates remote interactive permission approvals, routes sessions/webhooks into
 * `LaneScheduler`, and enforces zero-trust `PairingManager` checks for external channels.
 */
export class GatewayServer implements GatewayHandle {
  readonly hostname: string;
  readonly configuredPort: number;
  readonly cloudMode: boolean;
  readonly eventBus: EventBus;
  readonly laneScheduler: LaneScheduler;
  readonly pairing: PairingManager;
  readonly app: Hono;

  private readonly agentEngine?: GatewayServerOptions["agentEngine"];
  private readonly store?: SqliteStore;
  private readonly getTreeFn?: (sessionId: SessionId) => TranscriptTreeLike;
  private readonly costTrackerInstance?: CostTracker;
  private readonly worktreeManagerFactory?: (repoDir: string) => WorktreeManagerLike;
  private readonly storageAdapterInstance?: StorageAdapter;
  private readonly cron?: CronScheduler;
  private readonly approvalPolicyEngine?: ApprovalPolicyEngine;
  private readonly checkpointMgr?: CheckpointManager;
  private readonly shadowGitInstance?: ShadowGit;
  private workspaceDir?: string;
  private readonly modelReg?: ModelRegistry;
  private readonly orchestratorInstance?: SubagentOrchestratorLike;
  private readonly marketplaceMgr?: MarketplaceManager;
  private readonly agentReg?: AgentRegistry;
  private readonly skillLoaderInstance?: SkillLoader;
  private readonly mcpManagerInstance?: McpManager;
  private readonly tokenVaultInstance?: TokenVault;
  private readonly appBridgeHostInstance?: AppBridgeHost;
  private readonly spaceMgr?: SpaceManager;
  private readonly roomMgr?: RoomManager;
  private readonly authMiddlewareInstance?: AuthMiddleware;
  private readonly daemonToken?: string;
  private readonly corsAllowedOrigins: Set<string>;
  private readonly rateLimitConfig?: RateLimitConfig;
  private readonly maxReplayEvents: number;
  private readonly structuredLogging: boolean;
  private readonly logSink: (line: string) => void;
  private readonly permissionTimeoutMs: number;
  private readonly onTurn?: (
    request: GatewayTurnRequest,
  ) => unknown | Promise<unknown>;
  private readonly onWebhook?: (
    source: string,
    payload: unknown,
    headers: Record<string, string>,
  ) => unknown | Promise<unknown>;

  private readonly memorySessions = new Map<SessionId, SessionRecord>();
  private readonly adapters = new Map<string, ChannelAdapter>();
  private readonly adapterUnsubs = new Map<string, Unsubscribe>();
  private readonly wsClients = new Set<ServerWebSocket<WsClientData>>();
  private readonly sseStreams = new Set<ActiveSseStream>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly activeTurnControllers = new Map<
    SessionId,
    { turnId: TurnId; controller: AbortController }
  >();
  private readonly sessionWorktrees = new Map<
    SessionId,
    { manager: WorktreeManagerLike; handle: WorktreeHandleLike }
  >();
  private readonly rateLimitBuckets = new Map<
    string,
    { count: number; resetAt: number }
  >();
  private readonly replayBuffer: EventLogEntry[] = [];
  private snapshotQueue: Promise<unknown> = Promise.resolve();

  private nextEventId = 1;
  private eventBusReplayUnsub: Unsubscribe | null = null;
  private server: Server<WsClientData> | null = null;
  private started = false;

  constructor(options: GatewayServerOptions = {}) {
    this.cloudMode = options.cloudMode ?? false;
    const envPort =
      process.env.PORT !== undefined ? Number(process.env.PORT) : Number.NaN;
    const defaultCloudPort =
      Number.isFinite(envPort) && envPort >= 0
        ? envPort
        : DEFAULT_CLOUD_GATEWAY_PORT;
    this.hostname =
      options.hostname ??
      (this.cloudMode ? DEFAULT_CLOUD_GATEWAY_HOST : DEFAULT_GATEWAY_HOST);
    this.configuredPort =
      options.port ??
      (this.cloudMode ? defaultCloudPort : DEFAULT_GATEWAY_PORT);
    this.eventBus = options.eventBus ?? new EventBus();
    this.laneScheduler =
      options.laneScheduler ?? new LaneScheduler({ eventBus: this.eventBus });
    this.agentEngine = options.agentEngine;
    this.store = options.store;
    this.getTreeFn = options.getTree;
    this.costTrackerInstance = options.costTracker;
    this.worktreeManagerFactory = options.worktreeManagerFactory;
    this.storageAdapterInstance = options.storageAdapter;
    this.pairing =
      options.pairing ?? new PairingManager({ store: options.store });
    this.cron = options.cronScheduler ?? options.cron;
    this.approvalPolicyEngine = options.approvalPolicy;
    this.checkpointMgr = options.checkpointManager;
    this.shadowGitInstance = options.shadowGit;
    this.workspaceDir = options.workspaceDir;
    this.modelReg = options.modelRegistry;
    this.orchestratorInstance = options.orchestrator;
    this.marketplaceMgr = options.marketplaceManager;
    this.agentReg = options.agentRegistry;
    this.skillLoaderInstance = options.skillLoader;
    this.mcpManagerInstance = options.mcpManager;
    this.tokenVaultInstance = options.tokenVault;
    this.appBridgeHostInstance = options.appBridgeHost;
    this.spaceMgr = options.spaceManager;
    this.roomMgr = options.roomManager;
    this.authMiddlewareInstance = options.authMiddleware;
    const trimmedDaemonToken = options.daemonToken?.trim();
    this.daemonToken =
      trimmedDaemonToken && trimmedDaemonToken.length > 0
        ? trimmedDaemonToken
        : undefined;
    this.corsAllowedOrigins = new Set(options.corsAllowedOrigins ?? []);
    this.rateLimitConfig = options.rateLimit;
    this.maxReplayEvents =
      options.maxReplayEvents !== undefined && options.maxReplayEvents >= 0
        ? Math.floor(options.maxReplayEvents)
        : DEFAULT_MAX_REPLAY_EVENTS;
    this.structuredLogging = options.structuredLogging ?? false;
    this.logSink = options.logSink ?? ((line) => console.log(line));
    this.permissionTimeoutMs =
      options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    this.onTurn = options.onTurn;
    this.onWebhook = options.onWebhook;

    this.attachEventBusReplayListener();
    this.app = this.buildApp();
  }

  get approvalPolicy(): ApprovalPolicyEngine | undefined {
    return this.approvalPolicyEngine;
  }

  get checkpointManager(): CheckpointManager | undefined {
    return this.checkpointMgr;
  }

  get modelRegistry(): ModelRegistry | undefined {
    return this.modelReg;
  }

  get cronScheduler(): CronScheduler | undefined {
    return this.cron;
  }

  get orchestrator(): SubagentOrchestratorLike | undefined {
    return this.orchestratorInstance;
  }

  get marketplaceManager(): MarketplaceManager | undefined {
    return this.marketplaceMgr;
  }

  get agentRegistry(): AgentRegistry | undefined {
    return this.agentReg;
  }

  get tokenVault(): TokenVault | undefined {
    return this.tokenVaultInstance;
  }

  get appBridgeHost(): AppBridgeHost | undefined {
    return this.appBridgeHostInstance;
  }

  get spaceManager(): SpaceManager | undefined {
    return this.spaceMgr;
  }

  getSpaceManager(): SpaceManager | undefined {
    return this.spaceMgr;
  }

  get roomManager(): RoomManager | undefined {
    return this.roomMgr;
  }

  get authMiddleware(): AuthMiddleware | undefined {
    return this.authMiddlewareInstance;
  }

  get storageAdapter(): StorageAdapter | undefined {
    return this.storageAdapterInstance;
  }

  /**
   * Outputs a single-line GCP Cloud Logging structured JSON entry
   * (`{ severity, message, timestamp, ...fields }`).
   */
  logStructured(
    severity: LogSeverity | string,
    message: string,
    fields: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const entry: Record<string, unknown> = {
      ...fields,
      severity,
      message,
      timestamp: new Date().toISOString(),
    };
    this.logSink(JSON.stringify(entry));
    return entry;
  }

  /** Active bound port (available after `start()`). */
  get port(): number {
    return this.server?.port ?? this.configuredPort;
  }

  /** Base HTTP URL of the running gateway. */
  get url(): string {
    return `http://${this.hostname}:${this.port}`;
  }

  /** Starts the Hono HTTP/SSE/WS server, registered channel adapters, and optional CronScheduler. */
  async start(): Promise<{ hostname: string; port: number; url: string }> {
    if (this.started && this.server) {
      return {
        hostname: this.hostname,
        port: this.port,
        url: this.url,
      };
    }

    this.attachEventBusReplayListener();
    await this.hydrateReplayBufferFromStorage();

    const self = this;
    this.server = Bun.serve<WsClientData>({
      hostname: this.hostname,
      port: this.configuredPort,
      idleTimeout: 0,
      fetch(req, server) {
        const url = new URL(req.url);
        if (url.pathname === "/ws") {
          if (
            self.daemonToken &&
            !self.isValidDaemonToken(self.extractDaemonToken(req.headers, url))
          ) {
            return new Response("Unauthorized", { status: 401 });
          }
          const sessionId = url.searchParams.get("sessionId") ?? undefined;
          const rawLastEventId = url.searchParams.get("lastEventId");
          const parsedLastEventId =
            rawLastEventId !== null && rawLastEventId.trim() !== ""
              ? Number.parseInt(rawLastEventId, 10)
              : undefined;
          const lastEventId =
            parsedLastEventId !== undefined &&
            Number.isFinite(parsedLastEventId) &&
            parsedLastEventId >= 0
              ? parsedLastEventId
              : undefined;
          const upgraded = server.upgrade(req, {
            data: {
              clientId: crypto.randomUUID(),
              sessionId,
              lastEventId,
            },
          });
          if (upgraded) {
            return undefined;
          }
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
        if (url.pathname === "/ws/pty") {
          if (
            self.daemonToken &&
            !self.isValidDaemonToken(self.extractDaemonToken(req.headers, url))
          ) {
            return new Response("Unauthorized", { status: 401 });
          }
          const baseWorkspace = self.workspaceDir ?? process.cwd();
          let ptyCwd = baseWorkspace;
          const requestedCwd = url.searchParams.get("cwd");
          if (requestedCwd && requestedCwd.trim().length > 0) {
            try {
              ptyCwd = resolveWorkspacePath(baseWorkspace, requestedCwd);
            } catch {
              return new Response("Invalid PTY working directory", { status: 403 });
            }
          }
          const rawCols = Number.parseInt(url.searchParams.get("cols") ?? "80", 10);
          const rawRows = Number.parseInt(url.searchParams.get("rows") ?? "24", 10);
          const ptyCols = Number.isFinite(rawCols)
            ? Math.max(10, Math.min(400, rawCols))
            : 80;
          const ptyRows = Number.isFinite(rawRows)
            ? Math.max(4, Math.min(160, rawRows))
            : 24;
          const upgraded = server.upgrade(req, {
            data: {
              kind: "pty",
              clientId: crypto.randomUUID(),
              ptyCwd,
              ptyCols,
              ptyRows,
            },
          });
          if (upgraded) {
            return undefined;
          }
          return new Response("PTY WebSocket upgrade failed", { status: 400 });
        }
        return self.app.fetch(req);
      },
      websocket: {
        open(ws) {
          self.handleWsOpen(ws);
        },
        message(ws, message) {
          void self.handleWsMessage(ws, message);
        },
        close(ws) {
          self.handleWsClose(ws);
        },
      },
    });

    this.started = true;

    for (const adapter of this.adapters.values()) {
      await this.startAdapter(adapter);
    }

    this.cron?.start();

    if (this.structuredLogging) {
      this.logStructured("INFO", "GatewayServer started", {
        hostname: this.hostname,
        port: this.port,
        cloudMode: this.cloudMode,
      });
    }

    return {
      hostname: this.hostname,
      port: this.port,
      url: this.url,
    };
  }

  /**
   * Performs a SIGTERM-ready graceful shutdown: notifies active WS clients with
   * `{ type: "server.draining" }`, sends WebSocket close frames (`1001`),
   * closes SSE streams, stops `CronScheduler`, and shuts down the HTTP server.
   */
  async gracefulShutdown(reason = "Gateway draining for shutdown"): Promise<void> {
    if (this.structuredLogging) {
      this.logStructured("INFO", "Gateway graceful shutdown initiated", {
        reason,
        wsClients: this.wsClients.size,
        sseStreams: this.sseStreams.size,
      });
    }
    const notice = JSON.stringify({
      type: "server.draining",
      reason,
      timestamp: Date.now(),
    });
    for (const stream of Array.from(this.sseStreams)) {
      stream.close();
    }
    this.sseStreams.clear();

    for (const ws of Array.from(this.wsClients)) {
      this.safeWsSend(ws, notice);
      try {
        ws.close(1001, reason);
      } catch {
        // Ignore already-closed sockets
      }
    }
    // Allow queued draining + 1001 close frames and SSE EOF to flush before forced server teardown.
    const deadline = Date.now() + 100;
    while (this.wsClients.size > 0 && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    await Bun.sleep(5);
    await this.stop(reason);
  }

  /** Stops the HTTP/WS server, closes SSE streams, denies pending permissions, and stops adapters. */
  async stop(closeReason = "Gateway shutting down"): Promise<void> {
    if (!this.started) {
      this.eventBusReplayUnsub?.();
      this.eventBusReplayUnsub = null;
      return;
    }
    this.started = false;

    this.cron?.stop();

    // Fail-closed all pending permission requests
    for (const [requestId, pending] of this.pendingPermissions.entries()) {
      clearTimeout(pending.timer);
      this.pendingPermissions.delete(requestId);
      pending.resolve("deny");
    }

    // Close active SSE streams
    for (const stream of Array.from(this.sseStreams)) {
      stream.close();
    }
    this.sseStreams.clear();

    // Close active WS clients (and kill any active PTY shells)
    for (const ws of Array.from(this.wsClients)) {
      this.cleanupPtyClient(ws);
      try {
        ws.close(1001, closeReason);
      } catch {
        // Ignore already-closed sockets
      }
    }
    this.wsClients.clear();

    this.eventBusReplayUnsub?.();
    this.eventBusReplayUnsub = null;

    // Stop registered adapters
    for (const [id, unsub] of this.adapterUnsubs.entries()) {
      unsub();
      this.adapterUnsubs.delete(id);
    }
    for (const adapter of this.adapters.values()) {
      await adapter.stop();
    }

    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
  }

  /**
   * Registers a {@link ChannelAdapter}. If an adapter with the same `id` is already
   * registered, unsubscribes and stops the previous instance cleanly before replacing it.
   * Starts the new adapter immediately if the gateway is already running.
   */
  registerAdapter(adapter: ChannelAdapter): void {
    const previous = this.adapters.get(adapter.id);
    let stopPrevious: Promise<void> = Promise.resolve();

    if (previous) {
      this.adapterUnsubs.get(adapter.id)?.();
      this.adapterUnsubs.delete(adapter.id);
      stopPrevious = Promise.resolve(previous.stop()).catch((err) => {
        this.eventBus.emit({
          type: "error",
          sessionId: `adapter:${adapter.id}`,
          message: `Failed to stop replaced adapter "${adapter.id}": ${err instanceof Error ? err.message : String(err)}`,
          code: "ADAPTER_STOP_ERROR",
          recoverable: true,
          timestamp: Date.now(),
        });
      });
    }

    this.adapters.set(adapter.id, adapter);
    if (this.started) {
      void stopPrevious.then(() => {
        if (this.started && this.adapters.get(adapter.id) === adapter) {
          return this.startAdapter(adapter);
        }
        return undefined;
      });
    }
  }

  /** Unregisters and stops a {@link ChannelAdapter}. */
  async unregisterAdapter(adapterId: string): Promise<void> {
    const adapter = this.adapters.get(adapterId);
    if (!adapter) {
      return;
    }
    this.adapterUnsubs.get(adapterId)?.();
    this.adapterUnsubs.delete(adapterId);
    await adapter.stop();
    this.adapters.delete(adapterId);
  }

  getAdapter(adapterId: string): ChannelAdapter | undefined {
    return this.adapters.get(adapterId);
  }

  listAdapters(): ChannelAdapter[] {
    return Array.from(this.adapters.values());
  }

  /**
   * Routes an inbound channel message through zero-trust pairing checks
   * and into `LaneScheduler` / `AgentEngine`.
   */
  async handleInbound(message: InboundMessage): Promise<InboundDispatchResult> {
    if (!this.pairing.isAllowed(message.channel, message.peerId)) {
      const record = this.pairing.requestPairing(
        message.channel,
        message.peerId,
        message.metadata ?? null,
      );
      return {
        accepted: false,
        pairingRequired: true,
        pairingCode: record.code ?? undefined,
      };
    }

    const sessionId =
      message.sessionId ?? `${message.channel}:${message.peerId}`;
    await this.ensureSessionRecord(sessionId, message.channel);

    try {
      const result = await this.dispatchTurn({
        sessionId,
        input: message.text,
        channel: message.channel,
      });
      return {
        accepted: true,
        sessionId,
        result,
      };
    } catch (err) {
      return {
        accepted: false,
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Emits a `permission.requested` event, broadcasts a `permission.request` frame
   * over WebSocket, and awaits a remote `permission.response` (fail-closed to `"deny"` on timeout).
   */
  requestPermission(
    request: PermissionPromptRequest,
  ): Promise<PermissionDecision> {
    const requestId = request.requestId ?? crypto.randomUUID();
    const timeoutMs = request.timeoutMs ?? this.permissionTimeoutMs;
    const timestamp = Date.now();

    const event: HarnessEvent = {
      type: "permission.requested",
      sessionId: request.sessionId,
      turnId: request.turnId,
      requestId,
      toolName: request.toolName,
      args: request.args,
      reason: request.reason,
      timestamp,
    };
    this.eventBus.emit(event);

    const wsFrame = JSON.stringify({
      type: "permission.request",
      requestId,
      sessionId: request.sessionId,
      turnId: request.turnId,
      toolName: request.toolName,
      args: request.args,
      reason: request.reason,
      timestamp,
    });

    for (const ws of this.wsClients) {
      if (
        ws.data.sessionId === undefined ||
        ws.data.sessionId === request.sessionId
      ) {
        this.safeWsSend(ws, wsFrame);
      }
    }

    return new Promise<PermissionDecision>((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingPermissions.get(requestId);
        if (!pending) return;
        this.pendingPermissions.delete(requestId);
        this.eventBus.emit({
          type: "permission.resolved",
          sessionId: pending.sessionId,
          turnId: pending.turnId,
          requestId,
          decision: "deny",
          timestamp: Date.now(),
        });
        pending.resolve("deny");
      }, timeoutMs);

      this.pendingPermissions.set(requestId, {
        requestId,
        sessionId: request.sessionId,
        turnId: request.turnId,
        resolve,
        timer,
      });
    });
  }

  /** Resolves a pending interactive permission prompt and emits `permission.resolved`. */
  resolvePermission(requestId: string, decision: PermissionDecision): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      return false;
    }
    clearTimeout(pending.timer);
    this.pendingPermissions.delete(requestId);

    this.eventBus.emit({
      type: "permission.resolved",
      sessionId: pending.sessionId,
      turnId: pending.turnId,
      requestId,
      decision,
      timestamp: Date.now(),
    });
    pending.resolve(decision);
    return true;
  }

  private runWithSnapshotLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.snapshotQueue.then(task, task);
    this.snapshotQueue = run.catch(() => {});
    return run;
  }

  /** Dispatches a turn through `LaneScheduler` into `AgentEngine` or `onTurn`. */
  async dispatchTurn(request: GatewayTurnRequest): Promise<unknown> {
    const mode: QueueMode = request.mode ?? "followUp";
    const channel: ChannelSource = request.channel ?? "web";

    await this.ensureSessionRecord(request.sessionId, channel, request.workspaceDir);

    if (mode === "steer" && this.laneScheduler.isActive(request.sessionId)) {
      return this.laneScheduler.enqueue(
        request.sessionId,
        () => request.input,
        "steer",
        { payload: request.input },
      );
    }

    return this.laneScheduler.enqueue(
      request.sessionId,
      async (ctx) => {
        const effectiveInput =
          mode === "collect" && ctx.payloads.length > 0
            ? ctx.payloads
                .map((p) => (typeof p === "string" ? p : String(p)))
                .join("\n")
            : request.input;

        if (this.agentEngine) {
          const effectiveWorkspace =
            request.workspaceDir ?? this.workspaceDir ?? process.cwd();
          let preTurnCommitHash: string | null = null;
          if (this.checkpointMgr && this.shadowGitInstance) {
            try {
              preTurnCommitHash = await this.runWithSnapshotLock(async () => {
                const history = await this.shadowGitInstance!.getHistory();
                if (history.commits.length === 0) {
                  const snap = await this.shadowGitInstance!.captureSnapshot(
                    effectiveWorkspace,
                    "baseline",
                  );
                  return snap.commitHash;
                }
                return this.shadowGitInstance!.getHeadCommit(effectiveWorkspace);
              });
            } catch {
              preTurnCommitHash = null;
            }
          }

          const result = await this.runWithActiveController(
            request.sessionId,
            request.turnId,
            (signal) =>
              this.agentEngine!.runTurn(request.sessionId, effectiveInput, {
                turnId: request.turnId,
                channel,
                workspaceDir: effectiveWorkspace,
                permissionCeiling: request.permissionCeiling,
                abortSignal: signal,
                bypassLane: true,
              }),
          );

          if (this.checkpointMgr) {
            let postTurnCommitHash: string | null = null;
            if (this.shadowGitInstance) {
              try {
                postTurnCommitHash = await this.runWithSnapshotLock(async () => {
                  const snap = await this.shadowGitInstance!.captureSnapshot(
                    effectiveWorkspace,
                    `turn:${result.turnId}`,
                  );
                  return snap.commitHash;
                });
              } catch {
                postTurnCommitHash = null;
              }
            }
            const entryId =
              this.store?.getSession(request.sessionId)?.headEntryId ??
              result.turnId;
            const trimmed = effectiveInput.trim();
            const promptPreview =
              trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed;
            try {
              await this.runWithSnapshotLock(() =>
                this.checkpointMgr!.createCheckpoint({
                  sessionId: request.sessionId,
                  entryId,
                  preTurnCommitHash,
                  postTurnCommitHash,
                  workspaceDir: effectiveWorkspace,
                  promptPreview,
                }),
              );
            } catch {
              // Do not fail completed turn on auxiliary checkpoint error
            }
          }

          return result;
        }
        if (this.onTurn) {
          return this.onTurn({
            ...request,
            input: effectiveInput,
            channel,
            mode,
          });
        }
        return {
          sessionId: request.sessionId,
          turnId: request.turnId ?? crypto.randomUUID(),
          accepted: true,
        };
      },
      mode,
      { payload: request.input },
    );
  }

  /** Switches approval mode across `ApprovalPolicyEngine` and `AgentEngine`. */
  setApprovalMode(
    mode: ApprovalMode,
    sessionId?: SessionId,
    reason?: string,
  ): ApprovalMode {
    if (!isValidApprovalMode(mode)) {
      throw new Error(
        `Invalid approval mode "${String(mode)}". Expected one of: manual, agent_auto, classifier_auto, full_auto`,
      );
    }
    const previousMode =
      this.approvalPolicyEngine?.getMode() ??
      this.agentEngine?.getApprovalMode?.() ??
      "manual";
    const engineHasSetter =
      typeof this.agentEngine?.setApprovalMode === "function";

    if (this.approvalPolicyEngine) {
      this.approvalPolicyEngine.setMode(
        mode,
        engineHasSetter ? undefined : sessionId,
        reason,
      );
    }
    if (engineHasSetter) {
      this.agentEngine!.setApprovalMode!(mode, sessionId);
    } else if (!this.approvalPolicyEngine && mode !== previousMode) {
      this.eventBus.emit({
        type: "mode.changed",
        sessionId: sessionId ?? "default",
        mode,
        previousMode,
        reason,
        timestamp: Date.now(),
      });
    }
    return mode;
  }

  /** Switches active language model via `ModelRegistry` and/or `AgentEngine`. */
  setModel(modelId: string, sessionId?: SessionId): { modelId: string } {
    const trimmed = modelId.trim();
    if (!trimmed) {
      throw new Error("modelId must be a non-empty string");
    }
    const resolved = this.modelReg?.resolve(trimmed);
    const effectiveModelId = resolved ? resolved.modelId : trimmed;

    if (typeof this.agentEngine?.setModel === "function") {
      this.agentEngine.setModel(effectiveModelId, sessionId);
    } else {
      this.eventBus.emit({
        type: "model.changed",
        sessionId: sessionId ?? "default",
        modelId: effectiveModelId,
        effort: resolved?.effort,
        timestamp: Date.now(),
      });
    }

    return { modelId: effectiveModelId };
  }

  private async startAdapter(adapter: ChannelAdapter): Promise<void> {
    const maybeUnsub = adapter.onInboundMessage(async (msg) => {
      const fallbackSessionId =
        msg.sessionId ?? `${msg.channel}:${msg.peerId}`;
      try {
        const dispatch = await this.handleInbound(msg);
        const target: OutboundTarget = {
          channel: msg.channel,
          peerId: msg.peerId,
          sessionId: dispatch.sessionId ?? fallbackSessionId,
          threadId: msg.threadId,
          replyToMessageId: msg.messageId,
        };

        if (dispatch.pairingRequired && dispatch.pairingCode) {
          await adapter.sendMessage(target, {
            type: "text",
            text: `Pairing required. Approve code: ${dispatch.pairingCode}`,
            metadata: {
              pairingRequired: true,
              pairingCode: dispatch.pairingCode,
            },
          });
          return;
        }

        if (dispatch.accepted) {
          const text = extractDispatchText(dispatch.result);
          if (text !== undefined) {
            await adapter.sendMessage(target, {
              type: "text",
              text,
            });
          }
          return;
        }

        if (dispatch.error) {
          await adapter.sendMessage(target, {
            type: "error",
            error: dispatch.error,
          });
        }
      } catch (err) {
        this.eventBus.emit({
          type: "error",
          sessionId: fallbackSessionId,
          message: `Adapter "${adapter.id}" inbound dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
          code: "ADAPTER_INBOUND_ERROR",
          recoverable: true,
          timestamp: Date.now(),
        });
      }
    });
    if (typeof maybeUnsub === "function") {
      this.adapterUnsubs.set(adapter.id, maybeUnsub);
    }
    await adapter.start(this);
  }

  private extractDaemonToken(headers: Headers, url: URL): string | null {
    const auth = headers.get("authorization");
    if (auth) {
      const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (match?.[1]) {
        return match[1].trim();
      }
    }
    const queryToken = url.searchParams.get("token");
    if (queryToken && queryToken.trim().length > 0) {
      return queryToken.trim();
    }
    return null;
  }

  private isValidDaemonToken(candidate: string | null): boolean {
    if (!this.daemonToken || !candidate) {
      return false;
    }
    const expectedDigest = createHash("sha256")
      .update(this.daemonToken, "utf8")
      .digest();
    const candidateDigest = createHash("sha256")
      .update(candidate, "utf8")
      .digest();
    return timingSafeEqual(expectedDigest, candidateDigest);
  }

  private isCorsOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return false;
    if (this.corsAllowedOrigins.has(origin) || this.corsAllowedOrigins.has("*")) {
      return true;
    }
    for (const pattern of this.corsAllowedOrigins) {
      if (pattern.endsWith("*") && pattern.length > 1) {
        const prefix = pattern.slice(0, -1);
        if (origin.startsWith(prefix)) {
          return true;
        }
      }
    }
    return false;
  }

  private buildApp(): Hono {
    const app = new Hono();

    if (this.corsAllowedOrigins.size > 0) {
      app.use("*", async (c, next) => {
        const origin = c.req.header("origin");
        const isAllowed = this.isCorsOriginAllowed(origin);

        if (c.req.method === "OPTIONS") {
          const headers = new Headers();
          headers.set("Vary", "Origin");
          if (origin && !isAllowed) {
            return new Response(null, { status: 403, headers });
          }
          if (isAllowed && origin) {
            headers.set("Access-Control-Allow-Origin", origin);
            headers.set(
              "Access-Control-Allow-Methods",
              "GET, POST, PATCH, PUT, DELETE, OPTIONS",
            );
            headers.set(
              "Access-Control-Allow-Headers",
              "Content-Type, Authorization, Last-Event-ID, X-Harness-Tool-Subprocess",
            );
          }
          return new Response(null, { status: 204, headers });
        }

        await next();

        const existingVary = c.res.headers.get("vary");
        if (!existingVary) {
          c.res.headers.set("Vary", "Origin");
        } else if (!existingVary.toLowerCase().includes("origin")) {
          c.res.headers.set("Vary", `${existingVary}, Origin`);
        }

        if (isAllowed && origin) {
          c.res.headers.set("Access-Control-Allow-Origin", origin);
        } else {
          c.res.headers.delete("Access-Control-Allow-Origin");
        }
      });
    }

    if (this.daemonToken) {
      app.use("*", async (c, next) => {
        if (c.req.method === "OPTIONS" || c.req.path === "/health") {
          return next();
        }
        const candidate = this.extractDaemonToken(
          c.req.raw.headers,
          new URL(c.req.url),
        );
        if (!this.isValidDaemonToken(candidate)) {
          return c.json({ ok: false, error: "Unauthorized" }, 401);
        }
        return next();
      });
    }

    if (this.rateLimitConfig) {
      const { maxRequests, windowMs } = this.rateLimitConfig;
      app.use("*", async (c, next) => {
        if (c.req.path === "/health") {
          return next();
        }
        const clientKey = this.resolveRateLimitKey(c.req.raw.headers);
        const now = Date.now();
        let bucket = this.rateLimitBuckets.get(clientKey);
        if (!bucket || now >= bucket.resetAt) {
          bucket = { count: 1, resetAt: now + windowMs };
          this.rateLimitBuckets.set(clientKey, bucket);
        } else if (bucket.count >= maxRequests) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((bucket.resetAt - now) / 1000),
          );
          if (this.structuredLogging) {
            this.logStructured("WARNING", "Rate limit exceeded", {
              clientKey,
              path: c.req.path,
              retryAfterSeconds,
            });
          }
          return c.json(
            { ok: false, error: "Too Many Requests" },
            429,
            { "Retry-After": String(retryAfterSeconds) },
          );
        } else {
          bucket.count += 1;
        }
        return next();
      });
    }

    app.get("/health", (c) => {
      return c.json({
        ok: true,
        hostname: this.hostname,
        port: this.port,
      });
    });

    app.get("/event", async (c) => {
      const sessionId = c.req.query("sessionId") ?? undefined;
      const rawLastEventId =
        c.req.header("last-event-id") ?? c.req.query("lastEventId");
      let lastEventId: number | undefined;
      if (rawLastEventId !== undefined && rawLastEventId.trim() !== "") {
        const parsed = Number.parseInt(rawLastEventId, 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          lastEventId = parsed;
        }
      }

      const missedEvents =
        lastEventId !== undefined
          ? await this.getEventsSince(sessionId, lastEventId)
          : [];

      const encoder = new TextEncoder();
      let streamHandle: ActiveSseStream | null = null;

      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          let closed = false;
          let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

          const closeStream = () => {
            if (closed) return;
            closed = true;
            if (keepaliveTimer) {
              clearInterval(keepaliveTimer);
              keepaliveTimer = null;
            }
            if (streamHandle) {
              this.sseStreams.delete(streamHandle);
            }
            try {
              controller.close();
            } catch {
              // Already closed
            }
          };

          const sendSseFrame = (
            eventId: number,
            eventObj: Record<string, unknown>,
          ) => {
            if (closed) return;
            try {
              const type =
                typeof eventObj.type === "string" ? eventObj.type : "message";
              const payload = `id: ${eventId}\nevent: ${type}\ndata: ${JSON.stringify(eventObj)}\n\n`;
              controller.enqueue(encoder.encode(payload));
            } catch {
              closeStream();
            }
          };

          let initialLastSentId = this.nextEventId - 1;
          for (const entry of missedEvents) {
            if (entry.eventId > initialLastSentId) {
              initialLastSentId = entry.eventId;
            }
          }
          if (lastEventId !== undefined) {
            initialLastSentId = Math.max(lastEventId, 0);
          }

          streamHandle = {
            sessionId,
            lastSentEventId: initialLastSentId,
            sendEvent: (eventId, event) => {
              if (!streamHandle || eventId <= streamHandle.lastSentEventId) {
                return;
              }
              streamHandle.lastSentEventId = eventId;
              sendSseFrame(
                eventId,
                event as unknown as Record<string, unknown>,
              );
            },
            close: closeStream,
          };
          this.sseStreams.add(streamHandle);

          // Flush headers immediately with an SSE comment heartbeat
          controller.enqueue(encoder.encode(": connected\n\n"));

          keepaliveTimer = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              closeStream();
            }
          }, 15_000);
          keepaliveTimer.unref?.();

          for (const entry of missedEvents) {
            if (entry.eventId > streamHandle.lastSentEventId) {
              streamHandle.lastSentEventId = entry.eventId;
            }
            sendSseFrame(entry.eventId, entry.event);
          }

          c.req.raw.signal.addEventListener("abort", () => {
            closeStream();
          });
        },
        cancel: () => {
          streamHandle?.close();
        },
      });

      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        },
      });
    });

    app.get("/api/sessions", async (c) => {
      const limitParam = c.req.query("limit");
      const limit = limitParam ? Number.parseInt(limitParam, 10) : 50;
      const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 50;
      const sessions = await this.listSessionRecords(safeLimit);
      return c.json({ sessions });
    });

    app.post("/api/sessions", async (c) => {
      let body: Record<string, unknown> = {};
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        // Empty JSON body is allowed for creating a default session
      }

      const rawMetadata =
        body.metadata &&
        typeof body.metadata === "object" &&
        !Array.isArray(body.metadata)
          ? { ...(body.metadata as Record<string, unknown>) }
          : null;

      let effectiveWorkspaceDir =
        typeof body.workspaceDir === "string" ? body.workspaceDir : null;
      let resolvedMetadata = rawMetadata;
      const requestedId = typeof body.id === "string" ? body.id : undefined;
      const sessionId = requestedId ?? crypto.randomUUID();
      let createdWorktree: {
        manager: WorktreeManagerLike;
        handle: WorktreeHandleLike;
      } | null = null;

      if (
        rawMetadata?.environment === "worktree" &&
        this.worktreeManagerFactory
      ) {
        const baseRepoDir =
          effectiveWorkspaceDir ?? this.workspaceDir ?? process.cwd();
        if (existsSync(join(baseRepoDir, ".git"))) {
          try {
            const manager = this.worktreeManagerFactory(baseRepoDir);
            const wtName =
              typeof body.title === "string" && body.title.trim().length > 0
                ? body.title.trim()
                : sessionId.slice(0, 12);
            const handle = await manager.create({ name: wtName });
            createdWorktree = { manager, handle };
            effectiveWorkspaceDir = handle.path;
            resolvedMetadata = {
              ...rawMetadata,
              worktree: true,
              worktreeId: handle.id,
              worktreePath: handle.path,
              branchName: handle.branchName,
              baseRepoDir,
            };
          } catch {
            // Fall back cleanly to base workspace if worktree creation fails
          }
        }
      }

      const input: CreateSessionInput = {
        id: sessionId,
        title: typeof body.title === "string" ? body.title : null,
        channel:
          typeof body.channel === "string"
            ? (body.channel as ChannelSource)
            : "web",
        workspaceDir: effectiveWorkspaceDir,
        metadata: resolvedMetadata,
      };

      const session = await this.createSessionRecord(input);
      if (createdWorktree) {
        this.sessionWorktrees.set(session.id, createdWorktree);
      }
      return c.json({ session }, 201);
    });

    app.get("/api/sessions/:id", async (c) => {
      const id = c.req.param("id");
      const session = await this.getSessionRecord(id);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      return c.json({ session });
    });

    app.get("/api/sessions/:id/messages", async (c) => {
      const id = c.req.param("id");
      const session = await this.getSessionRecord(id);
      if (!session) {
        return c.json({ ok: false, error: "Session not found", messages: [] }, 404);
      }
      const messages = this.extractTranscriptMessages(id, session.headEntryId);
      return c.json({ ok: true, sessionId: id, messages });
    });

    app.post("/api/sessions/:id/cancel", async (c) => {
      const sessionId = c.req.param("id");
      let reason: string | undefined;
      try {
        const body = (await c.req.json()) as Record<string, unknown>;
        if (typeof body.reason === "string" && body.reason.trim()) {
          reason = body.reason.trim();
        }
      } catch {
        // Empty JSON body allowed
      }
      const cancelled = this.cancelSessionTurn(sessionId, reason);
      return c.json({ ok: true, sessionId, cancelled });
    });

    app.post("/api/sessions/:id/compact", async (c) => {
      const sessionId = c.req.param("id");
      if (typeof this.agentEngine?.compactNow !== "function") {
        return c.json(
          { ok: false, error: "AgentEngine compaction is not configured" },
          501,
        );
      }
      try {
        const result = await this.agentEngine.compactNow(sessionId);
        return c.json({
          ok: true,
          sessionId,
          compacted: result.compacted,
          tier: result.tier,
          tokensBefore: result.tokensBefore,
          tokensAfter: result.tokensAfter,
        });
      } catch (err) {
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          500,
        );
      }
    });

    app.get("/api/sessions/:id/worktree/diff", async (c) => {
      const sessionId = c.req.param("id");
      const session = await this.getSessionRecord(sessionId);
      if (!session) {
        return c.json({ ok: false, error: "Session not found" }, 404);
      }
      const resolved = this.resolveSessionWorktree(session);
      if (!resolved) {
        return c.json(
          { ok: false, error: "Session is not backed by an active worktree" },
          404,
        );
      }
      try {
        const [status, diff] = await Promise.all([
          getWorkspaceGitStatus(resolved.handle.path),
          getWorkspaceGitDiff(resolved.handle.path),
        ]);
        return c.json({
          ok: true,
          sessionId,
          branchName: resolved.handle.branchName,
          worktreePath: resolved.handle.path,
          baseRepoDir: resolved.handle.repoDir,
          status,
          ...diff,
        });
      } catch (err) {
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.post("/api/sessions/:id/worktree/merge", async (c) => {
      const sessionId = c.req.param("id");
      const session = await this.getSessionRecord(sessionId);
      if (!session) {
        return c.json({ ok: false, error: "Session not found" }, 404);
      }
      const resolved = this.resolveSessionWorktree(session);
      if (!resolved) {
        return c.json(
          { ok: false, error: "Session is not backed by an active worktree" },
          404,
        );
      }
      let mergeMessage: string | undefined;
      try {
        const body = (await c.req.json()) as Record<string, unknown>;
        if (typeof body.mergeMessage === "string" && body.mergeMessage.trim()) {
          mergeMessage = body.mergeMessage.trim();
        }
      } catch {
        // Optional body
      }
      try {
        const result = await resolved.manager.merge(resolved.handle, {
          autoCommit: true,
          mergeMessage,
        });
        return c.json(result, result.ok ? 200 : 409);
      } catch (err) {
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.delete("/api/sessions/:id/worktree", async (c) => {
      const sessionId = c.req.param("id");
      const session = await this.getSessionRecord(sessionId);
      if (!session) {
        return c.json({ ok: false, error: "Session not found" }, 404);
      }
      const resolved = this.resolveSessionWorktree(session);
      if (!resolved) {
        return c.json({ ok: true, removed: false });
      }
      try {
        await resolved.manager.remove(resolved.handle, {
          force: true,
          deleteBranch: true,
        });
        this.sessionWorktrees.delete(sessionId);
        return c.json({ ok: true, removed: true });
      } catch (err) {
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.post("/api/sessions/:id/turns", async (c) => {
      const sessionId = c.req.param("id");
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }

      const input = typeof body.input === "string" ? body.input : "";
      if (!input.trim()) {
        return c.json(
          { ok: false, error: "Field 'input' must be a non-empty string" },
          400,
        );
      }

      const mode = isValidQueueMode(body.mode) ? body.mode : "followUp";
      const channel: ChannelSource =
        typeof body.channel === "string"
          ? (body.channel as ChannelSource)
          : "web";
      const permissionCeiling = isValidPermissionDecision(
        body.permissionCeiling,
      )
        ? body.permissionCeiling
        : undefined;

      try {
        const result = await this.dispatchTurn({
          sessionId,
          input,
          channel,
          mode,
          turnId: typeof body.turnId === "string" ? body.turnId : undefined,
          workspaceDir:
            typeof body.workspaceDir === "string"
              ? body.workspaceDir
              : undefined,
          permissionCeiling,
        });
        return c.json({ ok: true, sessionId, result });
      } catch (err) {
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          500,
        );
      }
    });

    app.post("/webhooks/:source", async (c) => {
      const source = c.req.param("source");
      const contentType = c.req.header("content-type") ?? "";
      let payload: unknown;
      if (contentType.includes("application/json")) {
        try {
          payload = await c.req.json();
        } catch {
          return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
        }
      } else {
        payload = await c.req.text();
      }

      const headers: Record<string, string> = {};
      c.req.raw.headers.forEach((value, key) => {
        headers[key] = value;
      });

      const bodyObj =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : null;
      const sessionId: SessionId =
        bodyObj && typeof bodyObj.sessionId === "string"
          ? bodyObj.sessionId
          : `webhook:${source}`;

      await this.ensureSessionRecord(sessionId, "rpc");

      void this.laneScheduler
        .enqueue(
          sessionId,
          async () => {
            if (this.onWebhook) {
              return this.onWebhook(source, payload, headers);
            }
            if (this.agentEngine) {
              const prompt =
                bodyObj && typeof bodyObj.prompt === "string"
                  ? bodyObj.prompt
                  : `Webhook event from "${source}": ${typeof payload === "string" ? payload : JSON.stringify(payload)}`;
              return this.agentEngine.runTurn(sessionId, prompt, {
                channel: "rpc",
                bypassLane: true,
              });
            }
            return undefined;
          },
          "followUp",
          { payload },
        )
        .catch((err) => {
          this.eventBus.emit({
            type: "error",
            sessionId,
            message: `Webhook "${source}" failed: ${err instanceof Error ? err.message : String(err)}`,
            code: "WEBHOOK_ERROR",
            recoverable: true,
            timestamp: Date.now(),
          });
        });

      return c.json({ ok: true, source, sessionId, queued: true }, 202);
    });

    app.get("/api/pairing", (c) => {
      const statusParam = c.req.query("status");
      const status =
        statusParam === "pending" ||
        statusParam === "approved" ||
        statusParam === "rejected" ||
        statusParam === "expired"
          ? (statusParam as PairingStatus)
          : undefined;
      return c.json({ pairings: this.pairing.listPairings(status) });
    });

    app.post("/api/pairing/approve", async (c) => {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }

      const code = typeof body.code === "string" ? body.code : "";
      const approved = this.pairing.approveCode(code);
      if (!approved) {
        return c.json(
          { ok: false, error: "Invalid or expired pairing code" },
          404,
        );
      }
      return c.json({ ok: true, pairing: approved });
    });

    app.post("/api/pairing/revoke", async (c) => {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }

      const channel =
        typeof body.channel === "string" ? (body.channel as ChannelSource) : "";
      const peerId = typeof body.peerId === "string" ? body.peerId : "";
      if (!channel || !peerId) {
        return c.json(
          { ok: false, error: "Both 'channel' and 'peerId' are required" },
          400,
        );
      }
      const revoked = this.pairing.revokePeer(channel, peerId);
      return c.json({ ok: revoked });
    });

    app.get("/api/mode", (c) => {
      return c.json({
        ok: true,
        mode:
          this.approvalPolicyEngine?.getMode() ??
          this.agentEngine?.getApprovalMode?.() ??
          "manual",
        sandboxActive: this.approvalPolicyEngine?.isSandboxActive() ?? false,
      });
    });

    app.post("/api/mode", async (c) => {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      if (!isValidApprovalMode(body.mode)) {
        return c.json(
          {
            ok: false,
            error:
              "Field 'mode' must be one of: manual, agent_auto, classifier_auto, full_auto",
          },
          400,
        );
      }
      const sessionId =
        typeof body.sessionId === "string" ? body.sessionId : undefined;
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      try {
        const mode = this.setApprovalMode(body.mode, sessionId, reason);
        return c.json({ ok: true, mode });
      } catch (err) {
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          400,
        );
      }
    });

    app.get("/api/model", (c) => {
      return c.json({
        ok: true,
        modelId: this.agentEngine?.getModelId?.() ?? null,
        models: this.modelReg?.listModels() ?? [],
        effort: this.agentEngine?.getEffortLevel?.() ?? "medium",
        planMode: this.agentEngine?.getPlanMode?.() ?? "act",
      });
    });

    app.get("/api/effort", (c) => {
      return c.json({
        ok: true,
        effort: this.agentEngine?.getEffortLevel?.() ?? "medium",
      });
    });

    app.post("/api/effort", async (c) => {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const effort = body.effort;
      if (
        effort !== "low" &&
        effort !== "medium" &&
        effort !== "high" &&
        effort !== "max"
      ) {
        return c.json(
          {
            ok: false,
            error: "Field 'effort' must be one of: low, medium, high, max",
          },
          400,
        );
      }
      this.agentEngine?.setEffortLevel?.(effort);
      const effective = this.agentEngine?.getEffortLevel?.() ?? effort;
      return c.json({ ok: true, effort: effective });
    });

    app.get("/api/plan-mode", (c) => {
      return c.json({
        ok: true,
        mode: this.agentEngine?.getPlanMode?.() ?? "act",
      });
    });

    app.post("/api/plan-mode", async (c) => {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const mode = body.mode;
      if (mode !== "act" && mode !== "plan") {
        return c.json(
          { ok: false, error: "Field 'mode' must be one of: act, plan" },
          400,
        );
      }
      const sessionId =
        typeof body.sessionId === "string" ? body.sessionId : undefined;
      if (typeof this.agentEngine?.setPlanMode === "function") {
        this.agentEngine.setPlanMode(mode, sessionId);
      } else {
        this.eventBus.emit({
          type: "plan_mode.changed",
          sessionId: sessionId ?? "default",
          mode,
          timestamp: Date.now(),
        });
      }
      return c.json({ ok: true, mode });
    });

    app.post("/api/diff/apply-resolution", async (c) => {
      const activeRoot = this.workspaceDir ?? process.cwd();
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const relPath = typeof body.path === "string" ? body.path : "";
      const before = typeof body.before === "string" ? body.before : "";
      const hunks = Array.isArray(body.hunks) ? (body.hunks as DiffHunk[]) : [];
      if (!relPath.trim()) {
        return c.json({ ok: false, error: "Field 'path' is required" }, 400);
      }
      const sessionId =
        typeof body.sessionId === "string" ? body.sessionId : "default";
      try {
        const resolvedContent = applyDiffHunkResolutions(before, hunks);
        const saved = writeWorkspaceFile(activeRoot, relPath, resolvedContent);
        if (typeof body.hunkId === "string" && (body.resolution === "accepted" || body.resolution === "rejected")) {
          this.eventBus.emit({
            type: "diff.hunk_resolved",
            sessionId,
            path: relPath,
            hunkId: body.hunkId,
            resolution: body.resolution,
            comment: typeof body.comment === "string" ? body.comment : undefined,
            timestamp: Date.now(),
          });
        }
        return c.json({ ok: true, content: resolvedContent, file: saved });
      } catch (err) {
        if (err instanceof WorkspaceAccessError) {
          return c.json(
            { ok: false, error: err.message },
            err.status as 400 | 403 | 404,
          );
        }
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.post("/api/model", async (c) => {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const modelId = typeof body.modelId === "string" ? body.modelId : "";
      if (!modelId.trim()) {
        return c.json(
          { ok: false, error: "Field 'modelId' must be a non-empty string" },
          400,
        );
      }
      const sessionId =
        typeof body.sessionId === "string" ? body.sessionId : undefined;
      try {
        const res = this.setModel(modelId, sessionId);
        return c.json({ ok: true, modelId: res.modelId });
      } catch (err) {
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          400,
        );
      }
    });

    app.get("/api/sessions/:id/checkpoints", (c) => {
      if (!this.checkpointMgr) {
        return c.json(
          { ok: false, error: "CheckpointManager is not configured" },
          501,
        );
      }
      const sessionId = c.req.param("id");
      const checkpoints = this.checkpointMgr.listCheckpoints(sessionId);
      return c.json({ ok: true, sessionId, checkpoints });
    });

    app.post("/api/sessions/:id/rewind", async (c) => {
      if (!this.checkpointMgr) {
        return c.json(
          { ok: false, error: "CheckpointManager is not configured" },
          501,
        );
      }
      const sessionId = c.req.param("id");
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const checkpointId =
        typeof body.checkpointId === "string"
          ? body.checkpointId
          : typeof body.targetCheckpointId === "string"
            ? body.targetCheckpointId
            : "";
      if (!checkpointId) {
        return c.json(
          { ok: false, error: "Field 'checkpointId' is required" },
          400,
        );
      }
      const scope: RewindScope = isValidRewindScope(body.scope)
        ? body.scope
        : "both";
      const result = await this.checkpointMgr.rewind(
        sessionId,
        checkpointId,
        scope,
      );
      return c.json({ ok: result.ok, result }, result.ok ? 200 : 404);
    });

    const checkNotSubprocessHeader = (
      headerVal: string | undefined,
    ): { ok: false; code: string; error: string } | null => {
      try {
        assertNotSubprocessMutation(
          headerVal !== undefined
            ? { ...process.env, HARNESS_TOOL_SUBPROCESS: headerVal }
            : process.env,
        );
        return null;
      } catch (err) {
        return {
          ok: false,
          code: "ERR_SUBPROCESS_MUTATION_BLOCKED",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const handleCatalog = async (c: {
      req: { query: (name: string) => string | undefined };
      json: (data: unknown, status?: 200 | 501) => Response;
    }) => {
      if (!this.marketplaceMgr) {
        return c.json(
          { ok: false, error: "MarketplaceManager is not configured" },
          501,
        );
      }
      const q = c.req.query("q")?.trim() || undefined;
      const category = c.req.query("category")?.trim() || undefined;
      const marketplace = c.req.query("marketplace")?.trim() || undefined;
      const tag = c.req.query("tag")?.trim() || undefined;

      const results = await this.marketplaceMgr.searchCatalog(q, {
        category,
        marketplace,
        tag,
      });
      return c.json({ ok: true, query: q ?? null, results });
    };

    const handleListRegistries = async (c: {
      json: (data: unknown, status?: 200 | 501) => Response;
    }) => {
      const marketplaces = this.marketplaceMgr
        ? await this.marketplaceMgr.listMarketplaces()
        : [];
      const customRegistries = this.store
        ? this.store.listCustomRegistries()
        : [];
      return c.json({ ok: true, marketplaces, customRegistries });
    };

    const handleAddRegistry = async (c: {
      req: {
        header: (name: string) => string | undefined;
        json: () => Promise<unknown>;
      };
      json: (data: unknown, status?: 200 | 400 | 403 | 501) => Response;
    }) => {
      const subprocessErr = checkNotSubprocessHeader(
        c.req.header("x-harness-tool-subprocess"),
      );
      if (subprocessErr) {
        return c.json(subprocessErr, 403);
      }
      if (!this.marketplaceMgr) {
        return c.json(
          { ok: false, error: "MarketplaceManager is not configured" },
          501,
        );
      }

      let body: Record<string, unknown>;
      try {
        const parsed = await c.req.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return c.json({ ok: false, error: "Request body must be a JSON object" }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }

      const rawName = typeof body.name === "string" ? body.name : "";
      if (!rawName.trim()) {
        return c.json(
          { ok: false, error: "Field 'name' must be a non-empty string" },
          400,
        );
      }

      const blockedName = isBlockedOfficialName(rawName);
      if (blockedName.blocked) {
        return c.json(
          {
            ok: false,
            error:
              blockedName.reason ??
              `Marketplace name '${rawName}' is blocked by anti-impersonation policy`,
          },
          403,
        );
      }

      const parsedName = MarketplaceNameSchema.safeParse(rawName);
      if (!parsedName.success) {
        return c.json(
          {
            ok: false,
            error: parsedName.error.issues[0]?.message ?? "Invalid marketplace name",
          },
          400,
        );
      }

      const parsedSource = MarketplaceSourceSchema.safeParse(body.source);
      if (!parsedSource.success) {
        return c.json(
          {
            ok: false,
            error: parsedSource.error.issues[0]?.message ?? "Invalid marketplace source",
          },
          400,
        );
      }

      let scope: PluginScope = "user";
      if (body.scope !== undefined) {
        const parsedScope = PluginScopeSchema.safeParse(body.scope);
        if (!parsedScope.success) {
          return c.json(
            {
              ok: false,
              error:
                "Field 'scope' must be one of: user, project, local, managed",
            },
            400,
          );
        }
        scope = parsedScope.data;
      }

      const addedBy =
        typeof body.addedBy === "string" && body.addedBy.trim().length > 0
          ? body.addedBy.trim()
          : null;

      const policy = this.marketplaceMgr.getPolicy();
      const policyCheck = isSourceAllowedByPolicy(
        parsedName.data,
        parsedSource.data,
        policy,
      );
      if (!policyCheck.allowed) {
        return c.json(
          {
            ok: false,
            error:
              policyCheck.reason ??
              `Marketplace '${parsedName.data}' is blocked by organization policy`,
          },
          403,
        );
      }

      const originCheck = validateOfficialNameSource(
        parsedName.data,
        parsedSource.data,
        this.marketplaceMgr.getTrustedOfficialOrigins?.(),
      );
      if (!originCheck.valid) {
        return c.json(
          {
            ok: false,
            error:
              originCheck.reason ??
              `Official marketplace '${parsedName.data}' origin failed verification`,
          },
          403,
        );
      }

      try {
        const report = await this.marketplaceMgr.addMarketplace(
          parsedName.data,
          parsedSource.data as MarketplaceSource,
          scope,
        );
        if (this.store) {
          this.store.upsertCustomRegistry({
            name: parsedName.data,
            source: parsedSource.data as Record<string, unknown>,
            scope,
            addedBy,
          });
        }
        this.eventBus.emit({
          type: "registry.updated",
          sessionId: "global",
          action: "registry_added",
          targetId: parsedName.data,
          timestamp: Date.now(),
        });
        return c.json({
          ok: true,
          name: parsedName.data,
          source: parsedSource.data,
          scope,
          report,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return c.json(
          { ok: false, error: message },
          isRegistryPolicyOrSecurityError(err) ? 403 : 400,
        );
      }
    };

    const handleInstallPlugin = async (c: {
      req: {
        header: (name: string) => string | undefined;
        json: () => Promise<unknown>;
      };
      json: (data: unknown, status?: 200 | 400 | 403 | 501) => Response;
    }) => {
      const subprocessErr = checkNotSubprocessHeader(
        c.req.header("x-harness-tool-subprocess"),
      );
      if (subprocessErr) {
        return c.json(subprocessErr, 403);
      }
      if (!this.marketplaceMgr) {
        return c.json(
          { ok: false, error: "MarketplaceManager is not configured" },
          501,
        );
      }

      let body: Record<string, unknown>;
      try {
        const parsed = await c.req.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return c.json({ ok: false, error: "Request body must be a JSON object" }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }

      const id =
        typeof body.id === "string"
          ? body.id
          : typeof body.pluginId === "string"
            ? body.pluginId
            : "";
      if (!id.trim()) {
        return c.json(
          { ok: false, error: "Field 'id' must be a non-empty string" },
          400,
        );
      }

      let scope: PluginScope | undefined;
      if (body.scope !== undefined) {
        const parsedScope = PluginScopeSchema.safeParse(body.scope);
        if (!parsedScope.success) {
          return c.json(
            {
              ok: false,
              error:
                "Field 'scope' must be one of: user, project, local, managed",
            },
            400,
          );
        }
        scope = parsedScope.data;
      }

      const projectPath =
        typeof body.projectPath === "string" ? body.projectPath : undefined;
      const rawConfig = body.userConfig ?? body.userConfigValues;
      const userConfigValues =
        rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig)
          ? (rawConfig as Record<string, string | number | boolean>)
          : undefined;

      if (isPluginBlockedByPolicy(id, this.marketplaceMgr.getPolicy())) {
        return c.json(
          {
            ok: false,
            error: `Plugin '${id}' is blocked by organization policy (enabledPlugins)`,
          },
          403,
        );
      }

      try {
        const report = await this.marketplaceMgr.installPlugin(id, {
          scope,
          projectPath,
          userConfigValues,
          tokenVault: this.tokenVaultInstance,
        });
        await this.refreshAgentRegistry(projectPath);
        this.eventBus.emit({
          type: "registry.updated",
          sessionId: "global",
          action: "install",
          targetId: id,
          timestamp: Date.now(),
        });
        return c.json({
          ok: true,
          id,
          scope: scope ?? "user",
          report,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return c.json(
          { ok: false, error: message },
          isRegistryPolicyOrSecurityError(err) ? 403 : 400,
        );
      }
    };

    const handleRemovePlugin = async (c: {
      req: {
        header: (name: string) => string | undefined;
        json: () => Promise<unknown>;
      };
      json: (data: unknown, status?: 200 | 400 | 403 | 501) => Response;
    }) => {
      const subprocessErr = checkNotSubprocessHeader(
        c.req.header("x-harness-tool-subprocess"),
      );
      if (subprocessErr) {
        return c.json(subprocessErr, 403);
      }
      if (!this.marketplaceMgr) {
        return c.json(
          { ok: false, error: "MarketplaceManager is not configured" },
          501,
        );
      }

      let body: Record<string, unknown>;
      try {
        const parsed = await c.req.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return c.json({ ok: false, error: "Request body must be a JSON object" }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }

      const id =
        typeof body.id === "string"
          ? body.id
          : typeof body.pluginId === "string"
            ? body.pluginId
            : "";
      if (!id.trim()) {
        return c.json(
          { ok: false, error: "Field 'id' must be a non-empty string" },
          400,
        );
      }

      let scope: PluginScope | undefined;
      if (body.scope !== undefined) {
        const parsedScope = PluginScopeSchema.safeParse(body.scope);
        if (!parsedScope.success) {
          return c.json(
            {
              ok: false,
              error:
                "Field 'scope' must be one of: user, project, local, managed",
            },
            400,
          );
        }
        scope = parsedScope.data;
      }

      const projectPath =
        typeof body.projectPath === "string" ? body.projectPath : undefined;

      try {
        const report = await this.marketplaceMgr.removePlugin(id, {
          scope,
          projectPath,
        });
        if (this.agentReg) {
          this.agentReg.unregisterPlugin(id);
          await this.refreshAgentRegistry(projectPath);
        }
        this.eventBus.emit({
          type: "registry.updated",
          sessionId: "global",
          action: "remove",
          targetId: id,
          timestamp: Date.now(),
        });
        return c.json({
          ok: true,
          id,
          scope: scope ?? "user",
          report,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return c.json(
          { ok: false, error: message },
          isRegistryPolicyOrSecurityError(err) ? 403 : 400,
        );
      }
    };

    app.get("/api/marketplace/catalog", handleCatalog);
    app.get("/api/registries/catalog", handleCatalog);

    app.get("/api/marketplace/registries", handleListRegistries);
    app.get("/api/registries", handleListRegistries);

    app.post("/api/marketplace/registries", handleAddRegistry);
    app.post("/api/registries", handleAddRegistry);

    app.post("/api/marketplace/install", handleInstallPlugin);
    app.post("/api/registries/install", handleInstallPlugin);

    app.post("/api/marketplace/remove", handleRemovePlugin);
    app.post("/api/registries/remove", handleRemovePlugin);

    app.get("/api/agents", (c) => {
      const agents = this.agentReg
        ? this.agentReg.list().map(sanitizeAgentForApi)
        : [];
      return c.json({ ok: true, agents });
    });

    const spaceNotConfigured = (c: {
      json: (data: unknown, status?: 503) => Response;
    }) =>
      c.json({ ok: false, error: "SpaceManager is not configured" }, 503);

    const spaceNotFound = (c: {
      json: (data: unknown, status?: 404) => Response;
    }) => c.json({ ok: false, error: "Space not found" }, 404);

    app.get("/api/spaces", (c) => {
      if (!this.spaceMgr) return spaceNotConfigured(c);
      return c.json({ ok: true, spaces: this.spaceMgr.listSpaces() });
    });

    app.post("/api/spaces", async (c) => {
      if (!this.spaceMgr) return spaceNotConfigured(c);

      const parsedBody = await readJsonObjectBody(c.req);
      if ("error" in parsedBody) {
        return c.json({ ok: false, error: parsedBody.error }, 400);
      }
      const { body } = parsedBody;

      if (typeof body.name !== "string" || !body.name.trim()) {
        return c.json(
          { ok: false, error: "Field 'name' must be a non-empty string" },
          400,
        );
      }
      if (typeof body.ownerId !== "string" || !body.ownerId.trim()) {
        return c.json(
          { ok: false, error: "Field 'ownerId' must be a non-empty string" },
          400,
        );
      }
      if (
        body.spaceId !== undefined &&
        (typeof body.spaceId !== "string" || !body.spaceId.trim())
      ) {
        return c.json(
          { ok: false, error: "Field 'spaceId' must be a non-empty string" },
          400,
        );
      }
      if (
        body.description !== undefined &&
        typeof body.description !== "string"
      ) {
        return c.json(
          { ok: false, error: "Field 'description' must be a string" },
          400,
        );
      }
      if (
        body.instructions !== undefined &&
        typeof body.instructions !== "string"
      ) {
        return c.json(
          { ok: false, error: "Field 'instructions' must be a string" },
          400,
        );
      }
      if (body.imageHash !== undefined && typeof body.imageHash !== "string") {
        return c.json(
          { ok: false, error: "Field 'imageHash' must be a string" },
          400,
        );
      }

      let egressPolicy: Partial<SpaceEgressPolicy> | undefined;
      if (body.egressPolicy !== undefined) {
        const parsedPolicy = parsePartialEgressPolicy(body.egressPolicy);
        if (!parsedPolicy) {
          return c.json(
            { ok: false, error: "Invalid 'egressPolicy' payload" },
            400,
          );
        }
        egressPolicy = parsedPolicy;
      }

      let pinnedDocs: SpacePinnedDoc[] | undefined;
      if (body.pinnedDocs !== undefined) {
        const parsedDocs = parseSpacePinnedDocsArray(body.pinnedDocs);
        if ("error" in parsedDocs) {
          return c.json({ ok: false, error: parsedDocs.error }, 400);
        }
        pinnedDocs = parsedDocs.docs;
      }

      if (
        body.mcpConnectorIds !== undefined &&
        !isStringArray(body.mcpConnectorIds)
      ) {
        return c.json(
          {
            ok: false,
            error: "Field 'mcpConnectorIds' must be an array of strings",
          },
          400,
        );
      }
      if (
        body.cronTriggers !== undefined &&
        !isStringArray(body.cronTriggers)
      ) {
        return c.json(
          {
            ok: false,
            error: "Field 'cronTriggers' must be an array of strings",
          },
          400,
        );
      }

      const input: CreateSpaceInput = {
        ...(typeof body.spaceId === "string" ? { spaceId: body.spaceId } : {}),
        name: body.name,
        ...(typeof body.description === "string"
          ? { description: body.description }
          : {}),
        ...(typeof body.instructions === "string"
          ? { instructions: body.instructions }
          : {}),
        ...(typeof body.imageHash === "string"
          ? { imageHash: body.imageHash }
          : {}),
        ...(egressPolicy ? { egressPolicy } : {}),
        ...(pinnedDocs ? { pinnedDocs } : {}),
        ...(body.mcpConnectorIds
          ? { mcpConnectorIds: body.mcpConnectorIds as string[] }
          : {}),
        ...(body.cronTriggers
          ? { cronTriggers: body.cronTriggers as string[] }
          : {}),
        ownerId: body.ownerId,
      };

      try {
        const space = this.spaceMgr.createSpace(input);
        return c.json({ ok: true, space }, 201);
      } catch (err) {
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          400,
        );
      }
    });

    app.get("/api/spaces/:spaceId", (c) => {
      if (!this.spaceMgr) return spaceNotConfigured(c);
      const space = this.spaceMgr.getSpace(c.req.param("spaceId"));
      if (!space) return spaceNotFound(c);
      return c.json({ ok: true, space });
    });

    app.patch("/api/spaces/:spaceId", async (c) => {
      if (!this.spaceMgr) return spaceNotConfigured(c);
      const spaceId = c.req.param("spaceId");

      const parsedBody = await readJsonObjectBody(c.req);
      if ("error" in parsedBody) {
        return c.json({ ok: false, error: parsedBody.error }, 400);
      }
      const { body } = parsedBody;

      const patch: UpdateSpaceInput = {};
      if (body.name !== undefined) {
        if (typeof body.name !== "string" || !body.name.trim()) {
          return c.json(
            { ok: false, error: "Field 'name' must be a non-empty string" },
            400,
          );
        }
        patch.name = body.name;
      }
      if (body.description !== undefined) {
        if (body.description !== null && typeof body.description !== "string") {
          return c.json(
            { ok: false, error: "Field 'description' must be a string or null" },
            400,
          );
        }
        patch.description = body.description;
      }
      if (body.instructions !== undefined) {
        if (typeof body.instructions !== "string") {
          return c.json(
            { ok: false, error: "Field 'instructions' must be a string" },
            400,
          );
        }
        patch.instructions = body.instructions;
      }
      if (body.imageHash !== undefined) {
        if (typeof body.imageHash !== "string") {
          return c.json(
            { ok: false, error: "Field 'imageHash' must be a string" },
            400,
          );
        }
        patch.imageHash = body.imageHash;
      }
      if (body.ownerId !== undefined) {
        if (typeof body.ownerId !== "string" || !body.ownerId.trim()) {
          return c.json(
            { ok: false, error: "Field 'ownerId' must be a non-empty string" },
            400,
          );
        }
        patch.ownerId = body.ownerId;
      }
      if (body.egressPolicy !== undefined) {
        const parsedPolicy = parsePartialEgressPolicy(body.egressPolicy);
        if (!parsedPolicy) {
          return c.json(
            { ok: false, error: "Invalid 'egressPolicy' payload" },
            400,
          );
        }
        patch.egressPolicy = parsedPolicy;
      }
      if (body.pinnedDocs !== undefined) {
        const parsedDocs = parseSpacePinnedDocsArray(body.pinnedDocs);
        if ("error" in parsedDocs) {
          return c.json({ ok: false, error: parsedDocs.error }, 400);
        }
        patch.pinnedDocs = parsedDocs.docs;
      }
      if (body.mcpConnectorIds !== undefined) {
        if (!isStringArray(body.mcpConnectorIds)) {
          return c.json(
            {
              ok: false,
              error: "Field 'mcpConnectorIds' must be an array of strings",
            },
            400,
          );
        }
        patch.mcpConnectorIds = body.mcpConnectorIds;
      }
      if (body.cronTriggers !== undefined) {
        if (!isStringArray(body.cronTriggers)) {
          return c.json(
            {
              ok: false,
              error: "Field 'cronTriggers' must be an array of strings",
            },
            400,
          );
        }
        patch.cronTriggers = body.cronTriggers;
      }

      try {
        const updated = this.spaceMgr.updateSpace(spaceId, patch);
        if (!updated) return spaceNotFound(c);
        return c.json({ ok: true, space: updated });
      } catch (err) {
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          400,
        );
      }
    });

    app.delete("/api/spaces/:spaceId", (c) => {
      if (!this.spaceMgr) return spaceNotConfigured(c);
      const spaceId = c.req.param("spaceId");
      const deleted = this.spaceMgr.deleteSpace(spaceId);
      if (!deleted) return spaceNotFound(c);
      return c.json({ ok: true, deleted: true, spaceId });
    });

    app.get("/api/spaces/:spaceId/members", (c) => {
      if (!this.spaceMgr) return spaceNotConfigured(c);
      const spaceId = c.req.param("spaceId");
      if (!this.spaceMgr.getSpace(spaceId)) return spaceNotFound(c);
      return c.json({
        ok: true,
        spaceId,
        members: this.spaceMgr.listMembers(spaceId),
      });
    });

    app.post("/api/spaces/:spaceId/members", async (c) => {
      if (!this.spaceMgr) return spaceNotConfigured(c);
      const spaceId = c.req.param("spaceId");
      if (!this.spaceMgr.getSpace(spaceId)) return spaceNotFound(c);

      const parsedBody = await readJsonObjectBody(c.req);
      if ("error" in parsedBody) {
        return c.json({ ok: false, error: parsedBody.error }, 400);
      }
      const { body } = parsedBody;

      if (typeof body.userId !== "string" || !body.userId.trim()) {
        return c.json(
          { ok: false, error: "Field 'userId' must be a non-empty string" },
          400,
        );
      }
      if (!isValidSpaceRole(body.role)) {
        return c.json(
          {
            ok: false,
            error:
              "Field 'role' must be one of: owner, editor, viewer, approver",
          },
          400,
        );
      }

      try {
        const member = this.spaceMgr.addMember(spaceId, body.userId, body.role);
        return c.json({ ok: true, member }, 201);
      } catch (err) {
        if (err instanceof SpaceNotFoundError) {
          return spaceNotFound(c);
        }
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          400,
        );
      }
    });

    app.delete("/api/spaces/:spaceId/members/:userId", (c) => {
      if (!this.spaceMgr) return spaceNotConfigured(c);
      const spaceId = c.req.param("spaceId");
      const userId = c.req.param("userId");
      if (!this.spaceMgr.getSpace(spaceId)) return spaceNotFound(c);

      const removed = this.spaceMgr.removeMember(spaceId, userId);
      if (!removed) {
        return c.json({ ok: false, error: "Space member not found" }, 404);
      }
      return c.json({ ok: true, removed: true, spaceId, userId });
    });

    app.post("/api/spaces/:spaceId/docs", async (c) => {
      if (!this.spaceMgr) return spaceNotConfigured(c);
      const spaceId = c.req.param("spaceId");
      if (!this.spaceMgr.getSpace(spaceId)) return spaceNotFound(c);

      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }

      const doc = parseSpacePinnedDoc(body);
      if (!doc) {
        return c.json(
          {
            ok: false,
            error:
              "Pinned document requires non-empty string fields 'id', 'title', and 'uri'",
          },
          400,
        );
      }

      try {
        const space = this.spaceMgr.pinDoc(spaceId, doc);
        return c.json({ ok: true, space });
      } catch (err) {
        if (err instanceof SpaceNotFoundError) {
          return spaceNotFound(c);
        }
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          400,
        );
      }
    });

    app.delete("/api/spaces/:spaceId/docs/:docId", (c) => {
      if (!this.spaceMgr) return spaceNotConfigured(c);
      const spaceId = c.req.param("spaceId");
      const docId = c.req.param("docId");
      if (!this.spaceMgr.getSpace(spaceId)) return spaceNotFound(c);

      try {
        const space = this.spaceMgr.unpinDoc(spaceId, docId);
        return c.json({ ok: true, space });
      } catch (err) {
        if (err instanceof SpaceNotFoundError) {
          return spaceNotFound(c);
        }
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          400,
        );
      }
    });

    app.get("/api/workspace", async (c) => {
      const activeRoot = this.workspaceDir ?? process.cwd();
      try {
        const git = await getWorkspaceGitStatus(activeRoot);
        return c.json({ ok: true, workspaceDir: activeRoot, git });
      } catch (err) {
        return c.json(
          {
            ok: true,
            workspaceDir: activeRoot,
            git: { isGitRepo: false, branch: null, ahead: 0, behind: 0, files: [] },
            warning: err instanceof Error ? err.message : String(err),
          },
        );
      }
    });

    app.post("/api/workspace", async (c) => {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const nextDir =
        typeof body.workspaceDir === "string" ? body.workspaceDir.trim() : "";
      if (!nextDir || !existsSync(nextDir)) {
        return c.json(
          { ok: false, error: "Workspace directory does not exist" },
          400,
        );
      }
      try {
        if (!statSync(nextDir).isDirectory()) {
          return c.json(
            { ok: false, error: "Workspace path must be a directory" },
            400,
          );
        }
      } catch {
        return c.json(
          { ok: false, error: "Unable to inspect workspace directory" },
          400,
        );
      }
      this.workspaceDir = nextDir;
      const git = await getWorkspaceGitStatus(nextDir);
      return c.json({ ok: true, workspaceDir: nextDir, git });
    });

    app.get("/api/fs/tree", (c) => {
      const activeRoot = this.workspaceDir ?? process.cwd();
      const relPath = c.req.query("path") ?? ".";
      const rawDepth = Number.parseInt(c.req.query("depth") ?? "3", 10);
      const depth = Number.isFinite(rawDepth) ? rawDepth : 3;
      try {
        const nodes = listWorkspaceTree(activeRoot, relPath, depth);
        return c.json({ ok: true, workspaceDir: activeRoot, path: relPath, nodes });
      } catch (err) {
        if (err instanceof WorkspaceAccessError) {
          return c.json(
            { ok: false, error: err.message },
            err.status as 400 | 403 | 404,
          );
        }
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.get("/api/fs/read", (c) => {
      const activeRoot = this.workspaceDir ?? process.cwd();
      const relPath = c.req.query("path") ?? "";
      try {
        const file = readWorkspaceFile(activeRoot, relPath);
        return c.json({ ok: true, file });
      } catch (err) {
        if (err instanceof WorkspaceAccessError) {
          return c.json(
            { ok: false, error: err.message },
            err.status as 400 | 403 | 404 | 413,
          );
        }
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.post("/api/fs/write", async (c) => {
      const activeRoot = this.workspaceDir ?? process.cwd();
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const relPath = typeof body.path === "string" ? body.path : "";
      const content = typeof body.content === "string" ? body.content : null;
      if (content === null) {
        return c.json({ ok: false, error: "Field 'content' must be a string" }, 400);
      }
      try {
        const saved = writeWorkspaceFile(activeRoot, relPath, content);
        return c.json({ ok: true, file: saved });
      } catch (err) {
        if (err instanceof WorkspaceAccessError) {
          return c.json(
            { ok: false, error: err.message },
            err.status as 400 | 403 | 404,
          );
        }
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.get("/api/git/status", async (c) => {
      const activeRoot = this.workspaceDir ?? process.cwd();
      try {
        const status = await getWorkspaceGitStatus(activeRoot);
        return c.json({ ok: true, ...status });
      } catch (err) {
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.get("/api/git/diff", async (c) => {
      const activeRoot = this.workspaceDir ?? process.cwd();
      const relPath = c.req.query("path") ?? undefined;
      try {
        const diff = await getWorkspaceGitDiff(activeRoot, relPath);
        return c.json({ ok: true, ...diff });
      } catch (err) {
        if (err instanceof WorkspaceAccessError) {
          return c.json(
            { ok: false, error: err.message },
            err.status as 400 | 403 | 404,
          );
        }
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.get("/api/cron", (c) => {
      return c.json({
        ok: true,
        configured: Boolean(this.cron),
        running: this.cron?.isRunning() ?? false,
        jobs: this.cron ? this.cron.listJobs() : [],
      });
    });

    app.post("/api/cron", async (c) => {
      if (!this.cron) {
        return c.json({ ok: false, error: "CronScheduler is not configured" }, 503);
      }
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON body" }, 400);
      }
      const id =
        typeof body.id === "string" && body.id.trim().length > 0
          ? body.id.trim()
          : crypto.randomUUID().slice(0, 8);
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt) {
        return c.json({ ok: false, error: "Field 'prompt' is required" }, 400);
      }
      const job: CronJobDefinition = {
        id,
        ...(typeof body.name === "string" && body.name.trim()
          ? { name: body.name.trim() }
          : {}),
        ...(typeof body.schedule === "string" && body.schedule.trim()
          ? { schedule: body.schedule.trim() }
          : {}),
        ...(typeof body.intervalMs === "number" && body.intervalMs > 0
          ? { intervalMs: body.intervalMs }
          : {}),
        ...(typeof body.sessionId === "string" && body.sessionId.trim()
          ? { sessionId: body.sessionId.trim() }
          : {}),
        prompt,
        enabled: body.enabled !== false,
        ...(body.noAgent === true ? { noAgent: true } : {}),
      };
      try {
        this.cron.register(job);
        return c.json({ ok: true, job: this.cron.getJob(id) ?? job }, 201);
      } catch (err) {
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          400,
        );
      }
    });

    app.delete("/api/cron/:id", (c) => {
      if (!this.cron) {
        return c.json({ ok: false, error: "CronScheduler is not configured" }, 503);
      }
      const id = c.req.param("id");
      const removed = this.cron.unregister(id);
      return c.json({ ok: removed, id }, removed ? 200 : 404);
    });

    app.post("/api/cron/:id/run", async (c) => {
      if (!this.cron) {
        return c.json({ ok: false, error: "CronScheduler is not configured" }, 503);
      }
      const id = c.req.param("id");
      const result = await this.cron.triggerNow(id);
      return c.json({ ok: !result.skipped, result });
    });

    app.get("/api/skills", (c) => {
      const skills = this.skillLoaderInstance
        ? this.skillLoaderInstance.discover().map((s) => ({
            name: s.name,
            description: s.description,
            filePath: s.filePath,
            license: s.license,
          }))
        : [];
      return c.json({
        ok: true,
        roots: this.skillLoaderInstance ? this.skillLoaderInstance.getRoots() : [],
        skills,
      });
    });

    app.get("/api/mcp", (c) => {
      const servers = this.mcpManagerInstance
        ? this.mcpManagerInstance.listServers().map((name) => ({
            name,
            tools: this.mcpManagerInstance!.listRemoteTools(name).map((t) => ({
              name: t.name,
              description: t.description,
              visibility: t.visibility,
            })),
          }))
        : [];
      return c.json({ ok: true, servers });
    });

    return app;
  }

  private async refreshAgentRegistry(projectPath?: string): Promise<void> {
    if (!this.agentReg || !this.marketplaceMgr) {
      return;
    }
    const installed = await this.marketplaceMgr.listInstalled();
    this.agentReg.discover({
      workspaceDir: projectPath ?? this.marketplaceMgr.workspaceDir,
      userDir: join(this.marketplaceMgr.stateDir, "agents"),
      pluginDirs: installed.map((p) => ({
        pluginId: p.pluginId,
        dir: p.installPath,
      })),
    });
  }

  private resolveRateLimitKey(headers: Headers): string {
    const xff = headers.get("x-forwarded-for");
    if (xff) {
      const first = xff.split(",")[0]?.trim();
      if (first) return `ip:${first}`;
    }
    const realIp = headers.get("x-real-ip")?.trim();
    if (realIp) {
      return `ip:${realIp}`;
    }
    const auth = headers.get("authorization")?.trim();
    if (auth) {
      return `auth:${auth.slice(0, 64)}`;
    }
    return "ip:127.0.0.1";
  }

  private attachEventBusReplayListener(): void {
    if (this.eventBusReplayUnsub) {
      return;
    }
    this.eventBusReplayUnsub = this.eventBus.subscribe("*", (event) => {
      const eventId = this.nextEventId++;
      const entry: EventLogEntry = {
        eventId,
        sessionId: event.sessionId,
        event: event as unknown as Record<string, unknown>,
        timestamp: event.timestamp,
      };
      if (this.maxReplayEvents > 0) {
        this.replayBuffer.push(entry);
        if (this.replayBuffer.length > this.maxReplayEvents) {
          this.replayBuffer.splice(
            0,
            this.replayBuffer.length - this.maxReplayEvents,
          );
        }
      }
      if (this.storageAdapterInstance) {
        void Promise.resolve(
          this.storageAdapterInstance.appendEventLog(
            entry.sessionId,
            entry.eventId,
            entry.event,
            entry.timestamp,
          ),
        ).catch((err) => {
          if (this.structuredLogging) {
            this.logStructured("WARNING", "Failed to persist event replay log", {
              eventId: entry.eventId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });
      }
      this.dispatchLiveEventToStreams(eventId, event);
    });
  }

  private async hydrateReplayBufferFromStorage(): Promise<void> {
    if (!this.storageAdapterInstance) {
      return;
    }
    let cursor = 0;
    const batchSize = 500;
    const collected: EventLogEntry[] = [];
    for (let page = 0; page < 20; page++) {
      const batch = await this.storageAdapterInstance.listEventsSince(
        undefined,
        cursor,
        batchSize,
      );
      if (batch.length === 0) {
        break;
      }
      collected.push(...batch);
      const last = batch[batch.length - 1]!;
      cursor = last.eventId;
      if (last.eventId >= this.nextEventId) {
        this.nextEventId = last.eventId + 1;
      }
      if (batch.length < batchSize) {
        break;
      }
    }
    if (this.maxReplayEvents > 0 && collected.length > 0) {
      const merged = new Map<number, EventLogEntry>();
      for (const item of collected) {
        merged.set(item.eventId, item);
      }
      for (const item of this.replayBuffer) {
        merged.set(item.eventId, item);
      }
      const sorted = Array.from(merged.values()).sort(
        (a, b) => a.eventId - b.eventId,
      );
      const tail = sorted.slice(-this.maxReplayEvents);
      this.replayBuffer.splice(0, this.replayBuffer.length, ...tail);
    }
  }

  private async getEventsSince(
    sessionId: SessionId | undefined,
    lastEventId: number,
  ): Promise<EventLogEntry[]> {
    const merged = new Map<number, EventLogEntry>();
    for (const entry of this.replayBuffer) {
      if (
        entry.eventId > lastEventId &&
        (sessionId === undefined || entry.sessionId === sessionId)
      ) {
        merged.set(entry.eventId, entry);
      }
    }
    if (this.storageAdapterInstance) {
      const persisted = await this.storageAdapterInstance.listEventsSince(
        sessionId,
        lastEventId,
        this.maxReplayEvents > 0 ? this.maxReplayEvents : 500,
      );
      for (const entry of persisted) {
        if (
          entry.eventId > lastEventId &&
          (sessionId === undefined || entry.sessionId === sessionId)
        ) {
          merged.set(entry.eventId, entry);
        }
      }
    }
    return Array.from(merged.values()).sort((a, b) => a.eventId - b.eventId);
  }

  private dispatchLiveEventToStreams(
    eventId: number,
    event: HarnessEvent,
  ): void {
    for (const stream of Array.from(this.sseStreams)) {
      if (
        stream.sessionId === undefined ||
        stream.sessionId === event.sessionId
      ) {
        stream.sendEvent(eventId, event);
      }
    }

    for (const ws of Array.from(this.wsClients)) {
      if (
        ws.data.sessionId !== undefined &&
        ws.data.sessionId !== event.sessionId
      ) {
        continue;
      }
      if (
        ws.data.lastSentEventId !== undefined &&
        eventId <= ws.data.lastSentEventId
      ) {
        continue;
      }
      ws.data.lastSentEventId = eventId;
      this.safeWsSend(ws, { type: "event", eventId, event });
    }
  }

  private async replayWsEvents(
    ws: ServerWebSocket<WsClientData>,
    sessionId: SessionId | undefined,
    lastEventId: number,
  ): Promise<number> {
    const missed = await this.getEventsSince(sessionId, lastEventId);
    let sentCount = 0;
    for (const entry of missed) {
      if (
        ws.data.lastSentEventId !== undefined &&
        entry.eventId <= ws.data.lastSentEventId
      ) {
        continue;
      }
      ws.data.lastSentEventId = entry.eventId;
      if (
        this.safeWsSend(ws, {
          type: "event",
          eventId: entry.eventId,
          event: entry.event,
        })
      ) {
        sentCount += 1;
      }
    }
    return sentCount;
  }

  private safeWsSend(
    ws: ServerWebSocket<WsClientData>,
    payload: string | Record<string, unknown>,
  ): boolean {
    if (!this.wsClients.has(ws)) {
      return false;
    }
    try {
      const data = typeof payload === "string" ? payload : JSON.stringify(payload);
      ws.send(data);
      return true;
    } catch {
      return false;
    }
  }

  private cleanupPtyClient(ws: ServerWebSocket<WsClientData>): void {
    const proc = ws.data.ptyProc;
    ws.data.ptyProc = undefined;
    if (!proc) return;
    try {
      proc.terminal?.close();
    } catch {
      // Ignore terminal close errors
    }
    try {
      proc.kill();
    } catch {
      // Ignore already-exited subprocess
    }
  }

  private openPtySession(ws: ServerWebSocket<WsClientData>): void {
    const shell =
      process.env.SHELL ||
      (process.platform === "win32" ? "powershell.exe" : "/bin/zsh");
    const cwd = ws.data.ptyCwd ?? this.workspaceDir ?? process.cwd();
    const cols = ws.data.ptyCols ?? 80;
    const rows = ws.data.ptyRows ?? 24;
    const decoder = new TextDecoder();

    try {
      const proc = Bun.spawn([shell], {
        cwd,
        env: {
          ...process.env,
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
        },
        terminal: {
          cols,
          rows,
          name: "xterm-256color",
          data: (_terminal, chunk) => {
            const text =
              typeof chunk === "string"
                ? chunk
                : decoder.decode(chunk, { stream: true });
            if (text.length > 0) {
              this.safeWsSend(ws, { type: "output", data: text });
            }
          },
        },
      });
      ws.data.ptyProc = proc;
      this.safeWsSend(ws, {
        type: "ready",
        clientId: ws.data.clientId,
        cwd,
        shell,
        cols,
        rows,
      });
      void proc.exited.then((code) => {
        ws.data.ptyProc = undefined;
        this.safeWsSend(ws, { type: "exit", exitCode: code });
        try {
          ws.close(1000, "PTY exited");
        } catch {
          // Ignore closed socket
        }
      });
    } catch (err) {
      this.safeWsSend(ws, {
        type: "error",
        message: `Failed to spawn PTY: ${err instanceof Error ? err.message : String(err)}`,
      });
      try {
        ws.close(1011, "PTY spawn failed");
      } catch {
        // Ignore
      }
    }
  }

  private handleWsOpen(ws: ServerWebSocket<WsClientData>): void {
    this.wsClients.add(ws);
    if (ws.data.kind === "pty") {
      this.openPtySession(ws);
      return;
    }
    if (ws.data.lastEventId === undefined) {
      ws.data.lastSentEventId = this.nextEventId - 1;
    } else {
      ws.data.lastSentEventId = ws.data.lastEventId;
    }
    this.safeWsSend(ws, {
      type: "connected",
      clientId: ws.data.clientId,
      sessionId: ws.data.sessionId ?? null,
    });
    if (ws.data.lastEventId !== undefined) {
      if (this.storageAdapterInstance) {
        void this.replayWsEvents(ws, ws.data.sessionId, ws.data.lastEventId);
      } else {
        for (const entry of this.replayBuffer) {
          if (
            entry.eventId > ws.data.lastEventId &&
            (ws.data.sessionId === undefined ||
              entry.sessionId === ws.data.sessionId)
          ) {
            ws.data.lastSentEventId = Math.max(
              ws.data.lastSentEventId ?? 0,
              entry.eventId,
            );
            this.safeWsSend(ws, {
              type: "event",
              eventId: entry.eventId,
              event: entry.event,
            });
          }
        }
      }
    }
  }

  private async handleWsMessage(
    ws: ServerWebSocket<WsClientData>,
    raw: string | Buffer,
  ): Promise<void> {
    if (ws.data.kind === "pty") {
      const rawText = typeof raw === "string" ? raw : raw.toString("utf8");
      try {
        const frame = JSON.parse(rawText) as Record<string, unknown>;
        if (frame && typeof frame === "object" && !Array.isArray(frame)) {
          if (frame.type === "input" && typeof frame.data === "string") {
            ws.data.ptyProc?.terminal?.write(frame.data);
            return;
          }
          if (
            frame.type === "resize" &&
            typeof frame.cols === "number" &&
            typeof frame.rows === "number"
          ) {
            const cols = Math.max(10, Math.min(400, Math.floor(frame.cols)));
            const rows = Math.max(4, Math.min(160, Math.floor(frame.rows)));
            ws.data.ptyProc?.terminal?.resize(cols, rows);
            return;
          }
          if (frame.type === "kill") {
            this.cleanupPtyClient(ws);
            return;
          }
        }
      } catch {
        // Fallback: allow writing raw stdin text if non-JSON
        ws.data.ptyProc?.terminal?.write(rawText);
      }
      return;
    }
    let frame: Record<string, unknown>;
    try {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.safeWsSend(ws, { type: "error", message: "Invalid frame" });
        return;
      }
      frame = parsed as Record<string, unknown>;
    } catch {
      this.safeWsSend(ws, { type: "error", message: "Malformed JSON" });
      return;
    }

    switch (frame.type) {
      case "ping": {
        this.safeWsSend(ws, { type: "pong", timestamp: Date.now() });
        return;
      }

      case "subscribe": {
        ws.data.sessionId =
          typeof frame.sessionId === "string" && frame.sessionId.length > 0
            ? frame.sessionId
            : undefined;
        this.safeWsSend(ws, {
          type: "subscribed",
          sessionId: ws.data.sessionId ?? null,
        });
        return;
      }

      case "room.resume": {
        if (
          typeof frame.lastEventId !== "number" ||
          !Number.isFinite(frame.lastEventId) ||
          frame.lastEventId < 0
        ) {
          this.safeWsSend(ws, {
            type: "error",
            message: "room.resume requires non-negative numeric lastEventId",
          });
          return;
        }
        const effectiveSessionId =
          typeof frame.sessionId === "string" && frame.sessionId.length > 0
            ? frame.sessionId
            : ws.data.sessionId;
        if (typeof frame.sessionId === "string" && frame.sessionId.length > 0) {
          ws.data.sessionId = frame.sessionId;
        }
        ws.data.lastSentEventId = frame.lastEventId;
        const replayedCount = await this.replayWsEvents(
          ws,
          effectiveSessionId,
          frame.lastEventId,
        );
        this.safeWsSend(ws, {
          type: "room.resumed",
          lastEventId: frame.lastEventId,
          replayedCount,
          sessionId: effectiveSessionId ?? null,
        });
        return;
      }

      case "permission.response": {
        const requestId =
          typeof frame.requestId === "string" ? frame.requestId : "";
        const decision = frame.decision;
        if (!requestId || !isValidPermissionDecision(decision)) {
          this.safeWsSend(ws, {
            type: "error",
            message:
              "permission.response requires string requestId and decision ('allow' | 'ask' | 'deny')",
          });
          return;
        }
        const resolved = this.resolvePermission(requestId, decision);
        this.safeWsSend(ws, {
          type: "permission.ack",
          requestId,
          resolved,
        });
        return;
      }

      case "turn.submit": {
        const sessionId =
          typeof frame.sessionId === "string" ? frame.sessionId : "";
        const input = typeof frame.input === "string" ? frame.input : "";
        if (!sessionId || !input.trim()) {
          this.safeWsSend(ws, {
            type: "error",
            message: "turn.submit requires non-empty sessionId and input",
          });
          return;
        }
        try {
          const result = await this.dispatchTurn({
            sessionId,
            input,
            turnId: typeof frame.turnId === "string" ? frame.turnId : undefined,
            channel:
              typeof frame.channel === "string"
                ? (frame.channel as ChannelSource)
                : "web",
            mode: isValidQueueMode(frame.mode) ? frame.mode : "followUp",
          });
          this.safeWsSend(ws, {
            type: "turn.result",
            sessionId,
            result,
          });
        } catch (err) {
          this.safeWsSend(ws, {
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      case "mode.set": {
        if (!isValidApprovalMode(frame.mode)) {
          this.safeWsSend(ws, {
            type: "error",
            message:
              "mode.set requires mode ('manual' | 'agent_auto' | 'classifier_auto' | 'full_auto')",
          });
          return;
        }
        const sessionId =
          typeof frame.sessionId === "string"
            ? frame.sessionId
            : ws.data.sessionId;
        const reason =
          typeof frame.reason === "string" ? frame.reason : undefined;
        try {
          const mode = this.setApprovalMode(frame.mode, sessionId, reason);
          this.safeWsSend(ws, {
            type: "mode.result",
            ok: true,
            mode,
            sessionId: sessionId ?? null,
          });
        } catch (err) {
          this.safeWsSend(ws, {
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      case "model.set": {
        const modelId =
          typeof frame.modelId === "string" ? frame.modelId : "";
        if (!modelId.trim()) {
          this.safeWsSend(ws, {
            type: "error",
            message: "model.set requires non-empty string modelId",
          });
          return;
        }
        const sessionId =
          typeof frame.sessionId === "string"
            ? frame.sessionId
            : ws.data.sessionId;
        try {
          const res = this.setModel(modelId, sessionId);
          this.safeWsSend(ws, {
            type: "model.result",
            ok: true,
            modelId: res.modelId,
            sessionId: sessionId ?? null,
          });
        } catch (err) {
          this.safeWsSend(ws, {
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      case "checkpoint.list": {
        if (!this.checkpointMgr) {
          this.safeWsSend(ws, {
            type: "error",
            message: "CheckpointManager is not configured",
          });
          return;
        }
        const sessionId =
          typeof frame.sessionId === "string"
            ? frame.sessionId
            : ws.data.sessionId;
        if (!sessionId) {
          this.safeWsSend(ws, {
            type: "error",
            message: "checkpoint.list requires sessionId",
          });
          return;
        }
        const checkpoints = this.checkpointMgr.listCheckpoints(sessionId);
        this.safeWsSend(ws, {
          type: "checkpoint.list.result",
          ok: true,
          sessionId,
          checkpoints,
        });
        return;
      }

      case "checkpoint.rewind": {
        if (!this.checkpointMgr) {
          this.safeWsSend(ws, {
            type: "error",
            message: "CheckpointManager is not configured",
          });
          return;
        }
        const sessionId =
          typeof frame.sessionId === "string"
            ? frame.sessionId
            : ws.data.sessionId;
        const checkpointId =
          typeof frame.checkpointId === "string"
            ? frame.checkpointId
            : typeof frame.targetCheckpointId === "string"
              ? frame.targetCheckpointId
              : "";
        if (!sessionId || !checkpointId) {
          this.safeWsSend(ws, {
            type: "error",
            message: "checkpoint.rewind requires sessionId and checkpointId",
          });
          return;
        }
        const scope: RewindScope = isValidRewindScope(frame.scope)
          ? frame.scope
          : "both";
        const result = await this.checkpointMgr.rewind(
          sessionId,
          checkpointId,
          scope,
        );
        this.safeWsSend(ws, {
          type: "checkpoint.rewind.result",
          ok: result.ok,
          result,
        });
        return;
      }

      case "diff.hunk_resolve": {
        const sessionId =
          typeof frame.sessionId === "string" && frame.sessionId.length > 0
            ? frame.sessionId
            : ws.data.sessionId;
        const path = typeof frame.path === "string" ? frame.path : "";
        const hunkId = typeof frame.hunkId === "string" ? frame.hunkId : "";
        const resolution = frame.resolution;
        const comment =
          typeof frame.comment === "string" ? frame.comment : undefined;
        if (
          !sessionId ||
          !path ||
          !hunkId ||
          (resolution !== "accepted" && resolution !== "rejected") ||
          (frame.comment !== undefined && typeof frame.comment !== "string")
        ) {
          this.safeWsSend(ws, {
            type: "error",
            message:
              "diff.hunk_resolve requires sessionId, path, hunkId, and resolution ('accepted' | 'rejected')",
          });
          return;
        }
        this.eventBus.emit({
          type: "diff.hunk_resolved",
          sessionId,
          path,
          hunkId,
          resolution,
          ...(comment !== undefined ? { comment } : {}),
          timestamp: Date.now(),
        });
        this.safeWsSend(ws, {
          type: "diff.hunk_resolved.ack",
          ok: true,
          sessionId,
          path,
          hunkId,
          resolution,
          ...(comment !== undefined ? { comment } : {}),
        });
        return;
      }

      case "canvas.rpc": {
        if (!this.appBridgeHostInstance) {
          this.safeWsSend(ws, {
            type: "error",
            message: "AppBridgeHost is not configured",
          });
          return;
        }
        const canvasId =
          typeof frame.canvasId === "string" ? frame.canvasId : "";
        if (!canvasId || !("frame" in frame)) {
          this.safeWsSend(ws, {
            type: "error",
            message: "canvas.rpc requires canvasId and frame",
          });
          return;
        }
        const response = await this.appBridgeHostInstance.handleMessage(
          canvasId,
          frame.frame,
        );
        this.safeWsSend(ws, {
          type: "canvas.rpc_result",
          canvasId,
          response,
        });
        return;
      }

      case "room.join": {
        if (!this.roomMgr) {
          this.safeWsSend(ws, {
            type: "error",
            message: "RoomManager is not configured",
          });
          return;
        }
        const spaceId =
          typeof frame.spaceId === "string" ? frame.spaceId.trim() : "";
        if (!spaceId) {
          this.safeWsSend(ws, {
            type: "error",
            message: "room.join requires non-empty spaceId",
          });
          return;
        }

        let actor: ActorIdentity;
        if (this.authMiddlewareInstance) {
          const authHeader =
            typeof frame.authorization === "string"
              ? frame.authorization
              : typeof frame.token === "string"
                ? `Bearer ${frame.token}`
                : undefined;
          try {
            actor = await this.authMiddlewareInstance.authenticateBearer(
              authHeader,
              spaceId,
            );
          } catch (err) {
            this.sendRoomWsError(ws, err);
            return;
          }
        } else if (frame.actor && typeof frame.actor === "object") {
          const rawActor = frame.actor as Record<string, unknown>;
          const actorId =
            typeof rawActor.actorId === "string" ? rawActor.actorId : ws.data.clientId;
          const userId =
            typeof rawActor.userId === "string" ? rawActor.userId : actorId;
          const spaceRole = isValidSpaceRole(rawActor.spaceRole)
            ? rawActor.spaceRole
            : "viewer";
          actor = {
            actorId,
            actorType: rawActor.actorType === "agent" ? "agent" : "human",
            userId,
            spaceRole,
          };
        } else {
          actor = {
            actorId: ws.data.clientId,
            actorType: "human",
            userId: ws.data.clientId,
            spaceRole: "owner",
          };
        }

        const room = this.roomMgr.getOrCreateRoom(spaceId);
        ws.data.roomSpaceId = spaceId;
        ws.data.actor = actor;

        this.safeWsSend(ws, {
          type: "room.joined",
          spaceId,
          actor,
          snapshot: Array.from(room.getYjsStateSnapshot()),
          awareness: room.listActiveAwareness(),
        });
        return;
      }

      case "room.yjs_update": {
        const ctx = this.requireJoinedRoom(ws, frame.spaceId);
        if (!ctx) return;

        let updateBytes: Uint8Array | null = null;
        if (Array.isArray(frame.update)) {
          updateBytes = Uint8Array.from(
            frame.update.filter((n): n is number => typeof n === "number"),
          );
        } else if (typeof frame.update === "string") {
          updateBytes = new Uint8Array(Buffer.from(frame.update, "base64"));
        }
        if (!updateBytes) {
          this.safeWsSend(ws, {
            type: "error",
            message: "room.yjs_update requires update (number[] or base64 string)",
          });
          return;
        }

        try {
          const result = ctx.room.applyYjsUpdate(ctx.actor, updateBytes);
          this.safeWsSend(ws, {
            type: "room.yjs_ack",
            spaceId: ctx.spaceId,
            applied: result.applied,
            stateVector: Array.from(result.stateVector),
          });
          this.broadcastRoomFrame(
            ctx.spaceId,
            {
              type: "room.yjs_updated",
              spaceId: ctx.spaceId,
              actorId: ctx.actor.actorId,
              update: Array.from(updateBytes),
            },
            ws,
          );
        } catch (err) {
          this.sendRoomWsError(ws, err);
        }
        return;
      }

      case "room.awareness": {
        const ctx = this.requireJoinedRoom(ws, frame.spaceId);
        if (!ctx) return;
        const rawPresence = frame.presence;
        if (
          !rawPresence ||
          typeof rawPresence !== "object" ||
          Array.isArray(rawPresence)
        ) {
          this.safeWsSend(ws, {
            type: "error",
            message: "room.awareness requires presence object",
          });
          return;
        }
        const entry = ctx.room.updateAwareness(
          ctx.actor,
          rawPresence as AwarenessPresence,
        );
        this.safeWsSend(ws, {
          type: "room.awareness_ack",
          spaceId: ctx.spaceId,
          entry,
        });
        this.broadcastRoomFrame(
          ctx.spaceId,
          {
            type: "room.awareness_updated",
            spaceId: ctx.spaceId,
            entry,
          },
          ws,
        );
        return;
      }

      case "room.lease_acquire": {
        const ctx = this.requireJoinedRoom(ws, frame.spaceId);
        if (!ctx) return;
        const resourceKey =
          typeof frame.resourceKey === "string" ? frame.resourceKey.trim() : "";
        if (!resourceKey) {
          this.safeWsSend(ws, {
            type: "error",
            message: "room.lease_acquire requires non-empty resourceKey",
          });
          return;
        }
        const ttlMs =
          typeof frame.ttlMs === "number" && Number.isFinite(frame.ttlMs)
            ? frame.ttlMs
            : undefined;
        try {
          const lease = ctx.room.acquireLease(ctx.actor, resourceKey, ttlMs);
          this.safeWsSend(ws, {
            type: "room.lease_acquired",
            spaceId: ctx.spaceId,
            lease,
          });
        } catch (err) {
          this.sendRoomWsError(ws, err);
        }
        return;
      }

      case "room.approval_resolve": {
        const ctx = this.requireJoinedRoom(ws, frame.spaceId);
        if (!ctx) return;
        const approvalId =
          typeof frame.approvalId === "string" ? frame.approvalId.trim() : "";
        const decision = frame.decision;
        if (!approvalId || (decision !== "allow" && decision !== "deny")) {
          this.safeWsSend(ws, {
            type: "error",
            message:
              "room.approval_resolve requires approvalId and decision ('allow' | 'deny')",
          });
          return;
        }
        try {
          const approval = ctx.room.resolveApproval(
            ctx.actor,
            approvalId,
            decision,
          );
          this.safeWsSend(ws, {
            type: "room.approval_resolved",
            spaceId: ctx.spaceId,
            approval,
          });
          this.broadcastRoomFrame(
            ctx.spaceId,
            {
              type: "room.approval_resolved",
              spaceId: ctx.spaceId,
              approval,
            },
            ws,
          );
        } catch (err) {
          this.sendRoomWsError(ws, err);
        }
        return;
      }

      default: {
        this.safeWsSend(ws, {
          type: "error",
          message: `Unknown WebSocket frame type "${String(frame.type)}"`,
        });
      }
    }
  }

  private requireJoinedRoom(
    ws: ServerWebSocket<WsClientData>,
    frameSpaceId: unknown,
  ): {
    spaceId: string;
    actor: ActorIdentity;
    room: ReturnType<RoomManager["getOrCreateRoom"]>;
  } | null {
    if (!this.roomMgr) {
      this.safeWsSend(ws, {
        type: "error",
        message: "RoomManager is not configured",
      });
      return null;
    }
    const spaceId =
      typeof frameSpaceId === "string" && frameSpaceId.trim()
        ? frameSpaceId.trim()
        : ws.data.roomSpaceId;
    if (!spaceId || !ws.data.actor || ws.data.roomSpaceId !== spaceId) {
      this.safeWsSend(ws, {
        type: "error",
        code: "UNAUTHORIZED",
        status: 401,
        message: "WebSocket client must join the room before mutating state",
      });
      return null;
    }
    const room = this.roomMgr.getOrCreateRoom(spaceId);
    return { spaceId, actor: ws.data.actor, room };
  }

  private broadcastRoomFrame(
    spaceId: string,
    payload: Record<string, unknown>,
    excludeWs?: ServerWebSocket<WsClientData>,
  ): void {
    const encoded = JSON.stringify(payload);
    for (const client of this.wsClients) {
      if (client === excludeWs) continue;
      if (client.data.roomSpaceId === spaceId) {
        this.safeWsSend(client, encoded);
      }
    }
  }

  private sendRoomWsError(
    ws: ServerWebSocket<WsClientData>,
    err: unknown,
  ): void {
    if (err instanceof UnauthorizedError) {
      this.safeWsSend(ws, {
        type: "error",
        code: "UNAUTHORIZED",
        status: 401,
        message: err.message,
      });
      return;
    }
    if (err instanceof ForbiddenError) {
      this.safeWsSend(ws, {
        type: "error",
        code: "FORBIDDEN",
        status: 403,
        message: err.message,
      });
      return;
    }
    if (
      err instanceof LeaseConflictError ||
      err instanceof StaleLeaseEpochError
    ) {
      this.safeWsSend(ws, {
        type: "error",
        code: "CONFLICT",
        status: 409,
        message: err.message,
      });
      return;
    }
    this.safeWsSend(ws, {
      type: "error",
      status: 400,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  private handleWsClose(ws: ServerWebSocket<WsClientData>): void {
    this.cleanupPtyClient(ws);
    this.wsClients.delete(ws);
  }

  private async createSessionRecord(
    input: CreateSessionInput,
  ): Promise<SessionRecord> {
    if (this.store) {
      return this.store.createSession(input);
    }
    if (this.storageAdapterInstance) {
      return this.storageAdapterInstance.createSession(input);
    }
    const now = Date.now();
    const record: SessionRecord = {
      id: input.id ?? crypto.randomUUID(),
      title: input.title ?? null,
      channel: input.channel ?? "web",
      workspaceDir: input.workspaceDir ?? null,
      headEntryId: input.headEntryId ?? null,
      createdAt: now,
      updatedAt: now,
      metadata: input.metadata ?? null,
    };
    this.memorySessions.set(record.id, record);
    return { ...record };
  }

  private async getSessionRecord(id: SessionId): Promise<SessionRecord | null> {
    if (this.store) {
      return this.store.getSession(id);
    }
    if (this.storageAdapterInstance) {
      return this.storageAdapterInstance.getSession(id);
    }
    const rec = this.memorySessions.get(id);
    return rec ? { ...rec } : null;
  }

  private async listSessionRecords(limit: number): Promise<SessionRecord[]> {
    if (this.store) {
      return this.store.listSessions(limit);
    }
    if (this.storageAdapterInstance) {
      return this.storageAdapterInstance.listSessions(limit);
    }
    return Array.from(this.memorySessions.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  private async runWithActiveController<T>(
    sessionId: SessionId,
    turnId: TurnId | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const resolvedTurnId = turnId ?? crypto.randomUUID();
    this.activeTurnControllers.set(sessionId, {
      turnId: resolvedTurnId,
      controller,
    });
    try {
      return await fn(controller.signal);
    } finally {
      const current = this.activeTurnControllers.get(sessionId);
      if (current?.controller === controller) {
        this.activeTurnControllers.delete(sessionId);
      }
    }
  }

  /** Cancels the active in-flight turn for `sessionId` if present. */
  cancelSessionTurn(sessionId: SessionId, reason?: string): boolean {
    const entry = this.activeTurnControllers.get(sessionId);
    if (!entry) {
      return false;
    }
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new Error(reason ?? "Cancelled by user"));
    }
    return true;
  }

  private resolveSessionWorktree(session: SessionRecord): {
    manager: WorktreeManagerLike;
    handle: WorktreeHandleLike;
  } | null {
    const cached = this.sessionWorktrees.get(session.id);
    if (cached) {
      return cached;
    }
    const meta = session.metadata;
    if (
      !meta ||
      !this.worktreeManagerFactory ||
      typeof meta.worktreePath !== "string" ||
      typeof meta.branchName !== "string" ||
      typeof meta.baseRepoDir !== "string"
    ) {
      return null;
    }
    const handle: WorktreeHandleLike = {
      id: typeof meta.worktreeId === "string" ? meta.worktreeId : session.id,
      repoDir: meta.baseRepoDir,
      path: meta.worktreePath,
      branchName: meta.branchName,
      baseRef: "HEAD",
      createdAt: session.createdAt,
    };
    const manager = this.worktreeManagerFactory(meta.baseRepoDir);
    const entry = { manager, handle };
    this.sessionWorktrees.set(session.id, entry);
    return entry;
  }

  private extractTranscriptMessages(
    sessionId: SessionId,
    headEntryId: string | null,
  ): Array<{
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
  }> {
    if (!this.getTreeFn || !headEntryId) {
      return [];
    }
    let branch;
    try {
      branch = this.getTreeFn(sessionId).getBranch(headEntryId);
    } catch {
      return [];
    }

    const items: Array<{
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
    }> = [];
    const pendingToolCards = new Map<
      string,
      {
        id: string;
        toolName: string;
        argsPreview: string;
        status: "completed" | "failed";
        output?: string;
      }
    >();

    for (const entry of branch) {
      if (entry.data.type !== "message" || !entry.data.message || typeof entry.data.message !== "object") {
        continue;
      }
      const msg = entry.data.message as { role?: string; content?: unknown };
      if (msg.role === "user") {
        const text =
          typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content
                  .map((p: unknown) =>
                    p && typeof p === "object" && "text" in p && typeof (p as { text?: unknown }).text === "string"
                      ? (p as { text: string }).text
                      : "",
                  )
                  .join("")
              : "";
        if (text.trim().length > 0) {
          items.push({
            id: entry.id,
            role: "user",
            text,
            timestamp: entry.timestamp,
          });
        }
      } else if (msg.role === "assistant") {
        let text = "";
        let thinking = "";
        const toolCalls: Array<{
          id: string;
          toolName: string;
          argsPreview: string;
          status: "completed" | "failed";
          output?: string;
        }> = [];

        if (typeof msg.content === "string") {
          text = msg.content;
        } else if (Array.isArray(msg.content)) {
          for (const part of msg.content as Array<Record<string, unknown>>) {
            if (part.type === "text" && typeof part.text === "string") {
              text += part.text;
            } else if (part.type === "reasoning" && typeof part.text === "string") {
              thinking += part.text;
            } else if (part.type === "tool-call" && typeof part.toolCallId === "string") {
              const card = {
                id: part.toolCallId,
                toolName: String(part.toolName ?? "tool"),
                argsPreview: JSON.stringify(part.input ?? {}),
                status: "completed" as const,
              };
              toolCalls.push(card);
              pendingToolCards.set(part.toolCallId, card);
            }
          }
        } else {
          continue;
        }

        const prev = items[items.length - 1];
        if (prev && prev.role === "assistant") {
          if (text.length > 0) {
            prev.text = prev.text.length > 0 ? `${prev.text}\n\n${text}` : text;
          }
          if (thinking.length > 0) {
            prev.thinking = prev.thinking
              ? `${prev.thinking}\n\n${thinking}`
              : thinking;
          }
          if (toolCalls.length > 0) {
            prev.toolCalls = [...(prev.toolCalls ?? []), ...toolCalls];
          }
          prev.timestamp = entry.timestamp;
        } else {
          items.push({
            id: entry.id,
            role: "assistant",
            text,
            thinking: thinking || undefined,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            timestamp: entry.timestamp,
          });
        }
      } else if (msg.role === "tool" && Array.isArray(msg.content)) {
        for (const part of msg.content as Array<Record<string, unknown>>) {
          const idKey = typeof part.toolCallId === "string" ? part.toolCallId : "";
          const card = pendingToolCards.get(idKey);
          if (!card) continue;
          const outObj =
            part.output && typeof part.output === "object"
              ? (part.output as { type?: string; value?: unknown })
              : null;
          if (outObj?.type === "error-text") {
            card.status = "failed";
          }
          if (outObj && outObj.value !== undefined) {
            card.output =
              typeof outObj.value === "string"
                ? outObj.value
                : JSON.stringify(outObj.value);
          }
        }
      }
    }

    return items;
  }

  private async ensureSessionRecord(
    sessionId: SessionId,
    channel: ChannelSource,
    workspaceDir?: string,
  ): Promise<void> {
    if (await this.getSessionRecord(sessionId)) {
      return;
    }
    await this.createSessionRecord({
      id: sessionId,
      channel,
      workspaceDir: workspaceDir ?? null,
    });
  }
}

function splitDiffRawLines(text: string): string[] {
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

function applyDiffHunkResolutions(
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

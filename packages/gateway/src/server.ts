import { createHash, timingSafeEqual } from "node:crypto";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import type { Server, ServerWebSocket } from "bun";
import {
  EventBus,
  LaneScheduler,
  SpaceManager,
  TaskRegistry,
  type AgentEngine,
  type ApprovalMode,
  type ChannelSource,
  type CostTracker,
  type HarnessEvent,
  type MaybePromise,
  type ModelRegistry,
  type PermissionDecision,
  type QueueMode,
  type SessionId,
  type ToolRegistryLike,
  type TranscriptTreeLike,
  type TurnId,
  type Unsubscribe,
} from "@harness/core";
import {
  AgentRegistry,
  AppBridgeHost,
  MarketplaceManager,
  TokenVault,
  assertNotSubprocessMutation,
  type McpManager,
  type SkillLoader,
} from "@harness/extensibility";
import {
  SpaceSandboxSession,
  SpaceSandboxUnavailableError,
  checkSpaceSandboxCapabilities,
  type ApprovalPolicyEngine,
  type SandboxBackend,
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
import {
  AuthMiddleware,
  ForbiddenError,
  UnauthorizedError,
  evaluateEffectivePermissions,
  type ActorIdentity,
} from "./auth-middleware";
import type {
  ChannelAdapter,
  GatewayHandle,
  InboundDispatchResult,
  InboundMessage,
  OutboundTarget,
} from "./channel-adapter";
import type { CronScheduler } from "./cron";
import {
  DEFAULT_CLOUD_GATEWAY_HOST,
  DEFAULT_CLOUD_GATEWAY_PORT,
  DEFAULT_GATEWAY_HOST,
  DEFAULT_GATEWAY_PORT,
  DEFAULT_MAX_REPLAY_EVENTS,
  DEFAULT_PERMISSION_TIMEOUT_MS,
  WorktreeWorkspaceMismatchError,
  extractDispatchText,
  isValidApprovalMode,
  type ActiveSseStream,
  type CloudPtySession,
  type FileTimeLike,
  type GatewayContext,
  type GatewayServerConfig,
  type GatewayServerOptions,
  type GatewayTurnRequest,
  type LogSeverity,
  type OutputStoreLike,
  type PendingPermission,
  type PermissionPromptRequest,
  type ProcessManagerLike,
  type RateLimitConfig,
  type RequestAuthContext,
  type SubagentOrchestratorLike,
  type WorktreeHandleLike,
  type WorktreeManagerLike,
  type WsClientData,
} from "./gateway-types";
import { PairingManager } from "./pairing";
import {
  cleanupPtyClient,
  createCloudSandboxToolRegistry,
  registerPtyRoutes,
} from "./pty-handler";
import { PtyHost } from "./pty-host";
import type { RoomManager } from "./room-actor";
import { registerSessionRoutes } from "./routes-sessions";
import type { QuotaManager } from "./quota-manager";
import { registerBillingRoutes } from "./routes-billing";
import type { StripeBillingService } from "./stripe-billing";
import { registerSpacesAndWebhooksRoutes } from "./routes-spaces";
import { registerWorkspaceRoutes } from "./routes-workspace";
import { resolveWorkspacePath } from "./workspace-api";
import {
  dispatchLiveEventToStreams,
  handleWsClose,
  handleWsMessage,
  handleWsOpen,
  safeWsSend,
} from "./ws-handler";

export {
  DEFAULT_GATEWAY_HOST,
  DEFAULT_GATEWAY_PORT,
  DEFAULT_CLOUD_GATEWAY_HOST,
  DEFAULT_CLOUD_GATEWAY_PORT,
  DEFAULT_MAX_REPLAY_EVENTS,
  WorktreeWorkspaceMismatchError,
  type FileTimeLike,
  type GatewayServerConfig,
  type GatewayServerOptions,
  type GatewayTurnRequest,
  type LogSeverity,
  type OutputStoreLike,
  type PermissionPromptRequest,
  type ProcessManagerLike,
  type RateLimitConfig,
  type SubagentOrchestratorLike,
};

const DEFAULT_ADAPTER_FLUSH_INTERVAL_MS = 1500;
const DEFAULT_ADAPTER_MAX_CHARS = 3800;
const DEFAULT_ROOM_PERSIST_DEBOUNCE_MS = 50;
const DEFAULT_EVENT_LOG_PRUNE_INTERVAL_MS = 5 * 60_000;
const DEFAULT_DURABLE_MAX_EVENTS_PER_SESSION = 2_000;
const DEFAULT_DURABLE_EVENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_N_DURABLE_WRITES = 500;

const ANSI_OSC_RE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g;
const ANSI_DCS_RE = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g;
const ANSI_CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b(?:[ -/]+[@-~]|[@-Z\\-_~]|=|>)/g;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g;

function stripAnsiForAdapter(text: string): string {
  if (!text) return "";
  return text
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_DCS_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "")
    .replace(CONTROL_CHARS_RE, "");
}

function isDeltaEventRecord(event: Record<string, unknown> | undefined): boolean {
  const t = event?.type;
  return t === "item.delta" || t === "text.delta" || t === "thinking.delta";
}

interface AdapterActionButton {
  id: string;
  label: string;
  style?: "primary" | "danger" | "secondary";
}

interface AdapterCoalescedCard {
  text: string;
  truncated: boolean;
  flushIndex: number;
  actions: AdapterActionButton[];
}

class GatewayStreamCoalescer {
  private readonly flushIntervalMs: number;
  private readonly maxChars: number;
  private readonly actions: AdapterActionButton[];
  private readonly onFlush: (card: AdapterCoalescedCard) => Promise<void> | void;

  private buffer = "";
  private truncated = false;
  private flushCount = 0;
  private disposed = false;
  private sawV2TextDelta = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(options: {
    flushIntervalMs?: number;
    maxChars?: number;
    actions?: AdapterActionButton[];
    onFlush: (card: AdapterCoalescedCard) => Promise<void> | void;
  }) {
    this.flushIntervalMs = Math.max(
      1,
      Math.min(60_000, Math.floor(options.flushIntervalMs ?? DEFAULT_ADAPTER_FLUSH_INTERVAL_MS)),
    );
    this.maxChars = Math.max(1, Math.floor(options.maxChars ?? DEFAULT_ADAPTER_MAX_CHARS));
    this.actions = (
      options.actions ?? [
        { id: "approve", label: "Approve", style: "primary" },
        { id: "abort", label: "Abort", style: "danger" },
      ]
    ).map((b) => ({ ...b }));
    this.onFlush = options.onFlush;
  }

  push(chunk: string): void {
    if (this.disposed || !chunk) return;
    const cleaned = stripAnsiForAdapter(chunk);
    if (!cleaned) return;
    const combined = this.buffer + cleaned;
    if (combined.length > this.maxChars) {
      this.buffer = combined.slice(-this.maxChars);
      this.truncated = true;
    } else {
      this.buffer = combined;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flushNow();
      }, this.flushIntervalMs);
    }
  }

  feedEvent(event: HarnessEvent): void {
    if (this.disposed) return;
    switch (event.type) {
      case "turn.started": {
        this.sawV2TextDelta = false;
        break;
      }
      case "item.delta": {
        if (event.field === "text") {
          this.sawV2TextDelta = true;
          this.push(event.delta);
        }
        break;
      }
      case "text.delta": {
        if (!this.sawV2TextDelta) {
          this.push(event.delta);
        }
        break;
      }
      case "turn.completed":
      case "turn.failed": {
        this.sawV2TextDelta = false;
        void this.flushNow();
        break;
      }
    }
  }

  flushNow(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.disposed || this.buffer.length === 0) {
      return this.flushChain;
    }
    const card: AdapterCoalescedCard = {
      text: this.buffer,
      truncated: this.truncated,
      flushIndex: this.flushCount++,
      actions: this.actions.map((b) => ({ ...b })),
    };
    this.buffer = "";
    this.truncated = false;
    this.flushChain = this.flushChain.then(async () => {
      if (this.disposed) return;
      await this.onFlush(card);
    });
    return this.flushChain;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = "";
    this.truncated = false;
  }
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
  private readonly getTreeFn?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
  private readonly toolRegistryInstance?: ToolRegistryLike;
  private readonly sandboxBackendInstance?: SandboxBackend;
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
  private readonly quotaManagerInstance?: QuotaManager;
  private readonly stripeBillingInstance?: StripeBillingService;
  private readonly appBridgeHostInstance?: AppBridgeHost;
  private readonly spaceMgr?: SpaceManager;
  private readonly roomMgr?: RoomManager;
  private readonly authMiddlewareInstance?: AuthMiddleware;
  private readonly daemonToken?: string;
  private readonly corsAllowedOrigins: Set<string>;
  private readonly rateLimitConfig?: RateLimitConfig;
  private readonly trustProxy: boolean;
  private readonly whatsappVerifyToken?: string;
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
  private readonly uiCapabilityToken?: string;
  private readonly ptyHostInstance: PtyHost;
  private readonly ownsPtyHost: boolean;
  private readonly taskRegistryInstance?: TaskRegistry;
  private readonly processManagerInstance?: ProcessManagerLike;
  private readonly outputStoreInstance?: OutputStoreLike;
  private readonly fileTimeInstance?: FileTimeLike;
  private readonly spaceSandboxOptions?: GatewayServerOptions["spaceSandboxOptions"];
  private readonly spaceSandboxFactory?: GatewayServerOptions["spaceSandboxFactory"];
  private autoCheckpoints: boolean;
  private readonly settingsState: Record<string, unknown> = {};
  private readonly onReloadSecrets?: (env?: Record<string, string>) => Promise<void> | void;
  private readonly onUpdateOllamaHost?: (host: string) => Promise<void> | void;
  private readonly onTestModel?: GatewayServerOptions["onTestModel"];
  private readonly onUpdateSettings?: GatewayServerOptions["onUpdateSettings"];
  private readonly fetchFn: typeof fetch;
  private readonly swarmProvider?: () => unknown[] | Promise<unknown[]>;
  private readonly adapterFlushIntervalMs: number;

  private readonly cloudSessionSandboxes = new Map<
    SessionId,
    SpaceSandboxSession
  >();
  private readonly cloudPtySessions = new Map<string, CloudPtySession>();
  private readonly ptyOwners = new Map<string, string>();
  private readonly processedWebhookEvents = new Map<string, number>();
  private readonly requestAuthContexts = new WeakMap<
    Request,
    RequestAuthContext
  >();
  private readonly requestRemoteIps = new WeakMap<Request, string>();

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
  private readonly hydratedSeqSessions = new Set<SessionId>();
  private readonly hydratedSeqPromises = new Map<SessionId, Promise<void>>();
  private readonly roomPersistTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly roomPersistInflight = new Map<string, Promise<void>>();
  private readonly pendingReplayWrites = new Set<Promise<void>>();
  private snapshotQueue: Promise<unknown> = Promise.resolve();

  private nextEventId = 1;
  private durableWritesSincePrune = 0;
  private eventLogPruneTimer: ReturnType<typeof setInterval> | null = null;
  private eventBusReplayUnsub: Unsubscribe | null = null;
  private server: Server<WsClientData> | null = null;
  private started = false;
  private readonly ctx: GatewayContext;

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
    this.toolRegistryInstance = options.toolRegistry;
    this.sandboxBackendInstance = options.sandboxBackend;
    this.costTrackerInstance = options.costTracker;
    this.worktreeManagerFactory = options.worktreeManagerFactory;
    this.storageAdapterInstance = options.storageAdapter;
    this.pairing =
      options.pairing ??
      new PairingManager({ store: options.store ?? options.storageAdapter });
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
    this.quotaManagerInstance = options.quotaManager;
    this.stripeBillingInstance = options.stripeBilling;
    this.appBridgeHostInstance = options.appBridgeHost;
    this.spaceMgr = options.spaceManager;
    this.roomMgr = options.roomManager;
    this.authMiddlewareInstance = options.authMiddleware;
    const trimmedDaemonToken = options.daemonToken?.trim();
    this.daemonToken =
      trimmedDaemonToken && trimmedDaemonToken.length > 0
        ? trimmedDaemonToken
        : undefined;
    const sanitizedCors = (options.corsAllowedOrigins ?? [])
      .map((origin) => origin.trim())
      .filter(
        (origin) =>
          origin.length > 0 &&
          origin.toLowerCase() !== "null" &&
          !origin.includes("*"),
      );
    this.corsAllowedOrigins = new Set(sanitizedCors);
    this.rateLimitConfig = options.rateLimit;
    this.trustProxy =
      options.trustProxy ??
      (process.env.HARNESS_TRUST_PROXY === "1" ||
        process.env.HARNESS_TRUST_PROXY === "true");
    this.whatsappVerifyToken =
      options.whatsappVerifyToken ??
      (process.env.WHATSAPP_VERIFY_TOKEN?.trim() || undefined);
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
    const trimmedUiCap = options.uiCapabilityToken?.trim();
    this.uiCapabilityToken =
      trimmedUiCap && trimmedUiCap.length > 0 ? trimmedUiCap : undefined;
    this.ownsPtyHost = !options.ptyHost;
    this.ptyHostInstance = options.ptyHost ?? new PtyHost();
    this.taskRegistryInstance = options.taskRegistry;
    this.processManagerInstance = options.processManager;
    this.outputStoreInstance = options.outputStore;
    this.fileTimeInstance = options.fileTime;
    this.spaceSandboxOptions = options.spaceSandboxOptions;
    this.spaceSandboxFactory = options.spaceSandboxFactory;
    this.autoCheckpoints = options.autoCheckpoints ?? true;
    this.settingsState.autoCheckpoints = this.autoCheckpoints;
    this.onReloadSecrets = options.onReloadSecrets;
    this.onUpdateOllamaHost = options.onUpdateOllamaHost;
    this.onTestModel = options.onTestModel;
    this.onUpdateSettings = options.onUpdateSettings;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.swarmProvider = options.swarmProvider;
    this.adapterFlushIntervalMs =
      options.adapterFlushIntervalMs ?? DEFAULT_ADAPTER_FLUSH_INTERVAL_MS;

    this.ctx = this.createGatewayContext();
    this.attachEventBusReplayListener();
    this.app = this.buildApp();
  }

  private createGatewayContext(): GatewayContext {
    const self = this;
    return {
      hostname: this.hostname,
      get port() {
        return self.port;
      },
      cloudMode: this.cloudMode,
      eventBus: this.eventBus,
      laneScheduler: this.laneScheduler,
      pairing: this.pairing,
      agentEngine: this.agentEngine,
      store: this.store,
      getTreeFn: this.getTreeFn,
      toolRegistryInstance: this.toolRegistryInstance,
      sandboxBackendInstance: this.sandboxBackendInstance,
      costTrackerInstance: this.costTrackerInstance,
      worktreeManagerFactory: this.worktreeManagerFactory,
      storageAdapterInstance: this.storageAdapterInstance,
      cron: this.cron,
      approvalPolicyEngine: this.approvalPolicyEngine,
      checkpointMgr: this.checkpointMgr,
      shadowGitInstance: this.shadowGitInstance,
      get workspaceDir() {
        return self.workspaceDir;
      },
      set workspaceDir(dir: string | undefined) {
        self.workspaceDir = dir;
      },
      modelReg: this.modelReg,
      orchestratorInstance: this.orchestratorInstance,
      marketplaceMgr: this.marketplaceMgr,
      agentReg: this.agentReg,
      skillLoaderInstance: this.skillLoaderInstance,
      mcpManagerInstance: this.mcpManagerInstance,
      tokenVaultInstance: this.tokenVaultInstance,
      quotaManager: this.quotaManagerInstance,
      stripeBilling: this.stripeBillingInstance,
      appBridgeHostInstance: this.appBridgeHostInstance,
      spaceMgr: this.spaceMgr,
      roomMgr: this.roomMgr,
      authMiddlewareInstance: this.authMiddlewareInstance,
      ptyHostInstance: this.ptyHostInstance,
      taskRegistryInstance: this.taskRegistryInstance,
      processManagerInstance: this.processManagerInstance,
      outputStoreInstance: this.outputStoreInstance,
      fileTimeInstance: this.fileTimeInstance,
      spaceSandboxOptions: this.spaceSandboxOptions,
      spaceSandboxFactory: this.spaceSandboxFactory,
      get autoCheckpoints() {
        return self.autoCheckpoints;
      },
      set autoCheckpoints(val: boolean) {
        self.autoCheckpoints = val;
      },
      settingsState: this.settingsState,
      uiCapabilityToken: this.uiCapabilityToken,
      whatsappVerifyToken: this.whatsappVerifyToken,
      maxReplayEvents: this.maxReplayEvents,
      structuredLogging: this.structuredLogging,
      onReloadSecrets: this.onReloadSecrets,
      onUpdateOllamaHost: this.onUpdateOllamaHost,
      onTestModel: this.onTestModel,
      onUpdateSettings: this.onUpdateSettings,
      fetchFn: this.fetchFn,
      swarmProvider: this.swarmProvider,
      onWebhook: this.onWebhook,

      cloudSessionSandboxes: this.cloudSessionSandboxes,
      cloudPtySessions: this.cloudPtySessions,
      ptyOwners: this.ptyOwners,
      wsClients: this.wsClients,
      sseStreams: this.sseStreams,
      pendingPermissions: this.pendingPermissions,
      activeTurnControllers: this.activeTurnControllers,
      sessionWorktrees: this.sessionWorktrees,
      replayBuffer: this.replayBuffer,
      get nextEventId() {
        return self.nextEventId;
      },

      getRequestAuth: (rawReq) => this.getRequestAuth(rawReq),
      canAccessSession: (auth, session, required) =>
        this.canAccessSession(auth, session, required),
      canAccessSessionId: (auth, sessionId, required, allowUncreated) =>
        this.canAccessSessionId(auth, sessionId, required, allowUncreated),
      checkUiCapability: (headerVal, opts) =>
        this.checkUiCapability(headerVal, opts),
      checkNotSubprocessHeader: (headerVal) =>
        this.checkNotSubprocessHeader(headerVal),
      resolveRateLimitKey: (headers, rawReq) =>
        this.resolveRateLimitKey(headers, rawReq),
      createSessionRecord: (input) => this.createSessionRecord(input),
      getSessionRecord: (id) => this.getSessionRecord(id),
      listSessionRecords: (limit) => this.listSessionRecords(limit),
      deleteSessionRecord: (id) => this.deleteSessionRecord(id),
      ensureSessionRecord: (sessionId, channel, workspaceDir, metadata) =>
        this.ensureSessionRecord(sessionId, channel, workspaceDir, metadata),
      clearSessionWorktreeRecord: (sessionId) =>
        this.clearSessionWorktreeRecord(sessionId),
      extractTranscriptMessages: (sessionId, headEntryId) =>
        this.extractTranscriptMessages(sessionId, headEntryId),
      dispatchTurn: (request) => this.dispatchTurn(request),
      cancelSessionTurn: (sessionId, reason) =>
        this.cancelSessionTurn(sessionId, reason),
      resolveSessionWorktree: (session) => this.resolveSessionWorktree(session),
      resolvePermission: (requestId, decision, options) =>
        this.resolvePermission(requestId, decision, options),
      setApprovalMode: (mode, sessionId, reason) =>
        this.setApprovalMode(mode, sessionId, reason),
      setModel: (modelId, sessionId) => this.setModel(modelId, sessionId),
      refreshAgentRegistry: (projectPath) =>
        this.refreshAgentRegistry(projectPath),
      findAdapterForWebhookSource: (source) =>
        this.findAdapterForWebhookSource(source),
      recordWebhookEventDedup: (key, now) =>
        this.recordWebhookEventDedup(key, now),
      getMinSessionSeq: (sessionId) => this.getMinSessionSeq(sessionId),
      getMaxSessionSeq: (sessionId) => this.getMaxSessionSeq(sessionId),
      listEventsSinceSeqForSession: (sessionId, sinceSeq, limit) =>
        this.listEventsSinceSeqForSession(sessionId, sinceSeq, limit),
      getEventsSince: (sessionId, lastEventId) =>
        this.getEventsSince(sessionId, lastEventId),
      scheduleRoomPersist: (spaceId) => this.scheduleRoomPersist(spaceId),
      hydrateSessionSeq: (sessionId) => this.hydrateSessionSeq(sessionId),
    };
  }

  get ptyHost(): PtyHost {
    return this.ptyHostInstance;
  }

  get taskRegistry(): TaskRegistry | undefined {
    return this.taskRegistryInstance;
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
    this.startEventLogPruneTimer();

    const self = this;
    this.server = Bun.serve<WsClientData>({
      hostname: this.hostname,
      port: this.configuredPort,
      idleTimeout: 0,
      async fetch(req, server) {
        const remoteIp = server.requestIP(req)?.address;
        if (remoteIp) {
          self.requestRemoteIps.set(req, remoteIp);
        }
        const url = new URL(req.url);
        if (url.pathname === "/ws") {
          if (url.searchParams.has("token")) {
            return new Response("Unauthorized", { status: 401 });
          }
          const { token, selectedProtocol } = self.extractWsAuth(req.headers);
          let authCtx: RequestAuthContext;
          try {
            authCtx = await self.authenticateRequest(token);
          } catch (err) {
            if (err instanceof ForbiddenError) {
              return new Response("Forbidden", { status: 403 });
            }
            return new Response("Unauthorized", { status: 401 });
          }
          const sessionId = url.searchParams.get("sessionId")?.trim() || undefined;
          if (sessionId && !authCtx.isServiceAdmin) {
            const existing = await self.getSessionRecord(sessionId);
            if (
              !existing ||
              !(await self.canAccessSession(authCtx, existing, "read"))
            ) {
              return new Response("Forbidden", { status: 403 });
            }
          }
          if (sessionId) {
            await self.hydrateSessionSeq(sessionId);
          }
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
          const rawSinceSeq = url.searchParams.get("sinceSeq");
          const parsedSinceSeq =
            rawSinceSeq !== null && rawSinceSeq.trim() !== ""
              ? Number.parseInt(rawSinceSeq, 10)
              : undefined;
          const sinceSeq =
            parsedSinceSeq !== undefined &&
            Number.isFinite(parsedSinceSeq) &&
            parsedSinceSeq >= 0
              ? parsedSinceSeq
              : undefined;
          const upgraded = server.upgrade(req, {
            ...(selectedProtocol
              ? { headers: { "Sec-WebSocket-Protocol": selectedProtocol } }
              : {}),
            data: {
              clientId: crypto.randomUUID(),
              sessionId,
              lastEventId,
              sinceSeq,
              actor: authCtx.actor,
              isServiceAdmin: authCtx.isServiceAdmin,
              rawBearerToken: authCtx.rawBearerToken,
            },
          });
          if (upgraded) {
            return undefined;
          }
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
        if (url.pathname === "/ws/pty") {
          if (url.searchParams.has("token")) {
            return new Response("Unauthorized", { status: 401 });
          }
          const { token, selectedProtocol } = self.extractWsAuth(req.headers);
          let authCtx: RequestAuthContext;
          try {
            authCtx = await self.authenticateRequest(token);
          } catch (err) {
            if (err instanceof ForbiddenError) {
              return new Response("Forbidden", { status: 403 });
            }
            return new Response("Unauthorized", { status: 401 });
          }
          const requestedPtyId = url.searchParams.get("id")?.trim() || undefined;
          const requestedSessionId =
            url.searchParams.get("sessionId")?.trim() || undefined;
          if (requestedPtyId) {
            const cloudPty = self.cloudPtySessions.get(requestedPtyId);
            const ptyOwner =
              cloudPty?.ownerUserId ?? self.ptyOwners.get(requestedPtyId);
            if (
              !authCtx.isServiceAdmin &&
              ptyOwner !== undefined &&
              ptyOwner !== authCtx.actor.userId
            ) {
              return new Response("Forbidden", { status: 403 });
            }
            if (
              !authCtx.isServiceAdmin &&
              !cloudPty &&
              self.ptyHostInstance.get(requestedPtyId) &&
              ptyOwner === undefined
            ) {
              return new Response("Forbidden", { status: 403 });
            }
          } else {
            if (requestedSessionId) {
              const session = await self.getSessionRecord(requestedSessionId);
              if (
                !authCtx.isServiceAdmin &&
                (!session ||
                  !(await self.canAccessSession(authCtx, session, "write")))
              ) {
                return new Response("Forbidden", { status: 403 });
              }
              if (
                session?.metadata?.environment === "cloud" &&
                !self.cloudSessionSandboxes.has(requestedSessionId)
              ) {
                return new Response("Cloud sandbox unavailable", { status: 503 });
              }
            } else if (self.cloudMode) {
              return new Response(
                "Untracked host PTY is disabled in cloudMode; create a PTY via POST /api/pty",
                { status: 403 },
              );
            }
          }
          const baseWorkspace = self.workspaceDir ?? process.cwd();
          let ptyCwd = baseWorkspace;
          const requestedCwd = url.searchParams.get("cwd");
          if (requestedCwd && requestedCwd.trim().length > 0) {
            try {
              ptyCwd = resolveWorkspacePath(baseWorkspace, requestedCwd);
            } catch {
              return new Response("Invalid PTY working directory", {
                status: 403,
              });
            }
          }
          const rawCols = Number.parseInt(
            url.searchParams.get("cols") ?? "80",
            10,
          );
          const rawRows = Number.parseInt(
            url.searchParams.get("rows") ?? "24",
            10,
          );
          const ptyCols = Number.isFinite(rawCols)
            ? Math.max(10, Math.min(400, rawCols))
            : 80;
          const ptyRows = Number.isFinite(rawRows)
            ? Math.max(4, Math.min(160, rawRows))
            : 24;
          const upgraded = server.upgrade(req, {
            ...(selectedProtocol
              ? { headers: { "Sec-WebSocket-Protocol": selectedProtocol } }
              : {}),
            data: {
              kind: "pty",
              clientId: crypto.randomUUID(),
              sessionId: requestedSessionId,
              ptyId: requestedPtyId,
              ptyCwd,
              ptyCols,
              ptyRows,
              actor: authCtx.actor,
              isServiceAdmin: authCtx.isServiceAdmin,
              rawBearerToken: authCtx.rawBearerToken,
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
          handleWsOpen(self.ctx, ws);
        },
        message(ws, message) {
          void handleWsMessage(self.ctx, ws, message);
        },
        close(ws) {
          handleWsClose(self.ctx, ws);
        },
      },
    });

    this.started = true;

    for (const adapter of this.adapters.values()) {
      await this.startAdapter(adapter);
    }

    if (this.cron) {
      await this.cron.hydrateFromStoreAsync();
      this.cron.start();
    }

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
   * closes SSE streams, flushes persisted room state, stops `CronScheduler`,
   * and shuts down the HTTP server.
   */
  async gracefulShutdown(reason = "Gateway draining for shutdown"): Promise<void> {
    if (this.structuredLogging) {
      this.logStructured("INFO", "Gateway graceful shutdown initiated", {
        reason,
        wsClients: this.wsClients.size,
        sseStreams: this.sseStreams.size,
      });
    }
    await this.flushAllRoomPersistence();
    await this.flushPendingReplayWrites();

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
      safeWsSend(this.ctx, ws, notice);
      try {
        ws.close(1001, reason);
      } catch {
        // Ignore already-closed sockets
      }
    }
    const deadline = Date.now() + 100;
    while (this.wsClients.size > 0 && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    await Bun.sleep(5);
    await this.stop(reason);
  }

  /** Stops the HTTP/WS server, closes SSE streams, denies pending permissions, and stops adapters. */
  async stop(closeReason = "Gateway shutting down"): Promise<void> {
    this.stopEventLogPruneTimer();
    await this.flushAllRoomPersistence();
    await this.flushPendingReplayWrites();

    if (!this.started) {
      this.eventBusReplayUnsub?.();
      this.eventBusReplayUnsub = null;
      return;
    }
    this.started = false;

    this.cron?.stop();

    for (const [requestId, pending] of this.pendingPermissions.entries()) {
      clearTimeout(pending.timer);
      this.pendingPermissions.delete(requestId);
      pending.resolve("deny");
    }

    for (const stream of Array.from(this.sseStreams)) {
      stream.close();
    }
    this.sseStreams.clear();

    for (const ws of Array.from(this.wsClients)) {
      cleanupPtyClient(this.ctx, ws);
      try {
        ws.close(1001, closeReason);
      } catch {
        // Ignore already-closed sockets
      }
    }
    this.wsClients.clear();

    if (this.ownsPtyHost) {
      this.ptyHostInstance.disposeAll();
    }

    for (const [sid, sandbox] of this.cloudSessionSandboxes.entries()) {
      this.cloudSessionSandboxes.delete(sid);
      try {
        await sandbox.dispose();
      } catch {
        // Best-effort teardown on shutdown
      }
    }

    this.eventBusReplayUnsub?.();
    this.eventBusReplayUnsub = null;

    for (const [id, unsub] of this.adapterUnsubs.entries()) {
      unsub();
      this.adapterUnsubs.delete(id);
    }
    for (const adapter of this.adapters.values()) {
      await adapter.stop();
    }

    await this.flushPendingReplayWrites();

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
    if (!(await this.pairing.isAllowedAsync(message.channel, message.peerId))) {
      const record = await this.pairing.requestPairingAsync(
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
   * Emits a `permission.requested` event (unless `request.skipEventBusEmit` is true),
   * delivers a `permission.request` frame ONLY to WS clients authenticated as the
   * session owner / Space approver (or service admin), and awaits a remote
   * `permission.response` (fail-closed to `"deny"` on timeout).
   */
  async requestPermission(
    request: PermissionPromptRequest,
  ): Promise<PermissionDecision> {
    const requestId = request.requestId ?? crypto.randomUUID();
    const timeoutMs = request.timeoutMs ?? this.permissionTimeoutMs;
    const timestamp = Date.now();

    if (!request.skipEventBusEmit) {
      if (
        !this.hydratedSeqSessions.has(request.sessionId) &&
        (this.storageAdapterInstance || this.store)
      ) {
        await this.hydrateSessionSeq(request.sessionId);
      }
      const event: HarnessEvent = {
        type: "permission.requested",
        sessionId: request.sessionId,
        turnId: request.turnId,
        requestId,
        ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
        toolName: request.toolName,
        args: request.args,
        reason: request.reason,
        timestamp,
      };
      this.eventBus.emit(event);
    }

    const wsFrame = JSON.stringify({
      type: "permission.request",
      requestId,
      sessionId: request.sessionId,
      turnId: request.turnId,
      ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
      toolName: request.toolName,
      args: request.args,
      reason: request.reason,
      timestamp,
    });

    void this.deliverPermissionRequestToAuthorizedClients(
      request.sessionId,
      wsFrame,
    );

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
        toolName: request.toolName,
        args: request.args,
        resolve,
        timer,
      });
    });
  }

  private async deliverPermissionRequestToAuthorizedClients(
    sessionId: SessionId,
    wsFrame: string,
  ): Promise<void> {
    const clients = Array.from(this.wsClients).filter(
      (ws) => ws.data.kind !== "pty",
    );
    if (clients.length === 0) {
      return;
    }
    const hasNonAdmin = clients.some((ws) => ws.data.isServiceAdmin === false);
    const session = hasNonAdmin ? await this.getSessionRecord(sessionId) : null;

    for (const ws of clients) {
      if (ws.data.isServiceAdmin !== false) {
        safeWsSend(this.ctx, ws, wsFrame);
        continue;
      }
      if (!ws.data.actor || !session) {
        continue;
      }
      const allowed = await this.canAccessSession(
        { actor: ws.data.actor, isServiceAdmin: false },
        session,
        "approve",
      );
      if (allowed) {
        safeWsSend(this.ctx, ws, wsFrame);
      }
    }
  }

  /**
   * Resolves a pending interactive permission prompt, optionally persists a scoped
   * permission grant in SQLite / `ApprovalPolicyEngine`, and emits `permission.resolved`.
   */
  resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    options?: {
      scope?:
        | PermissionGrantScope
        | "allow_prefix"
        | "allow_workspace";
      rulePattern?: string;
    },
  ): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      return false;
    }
    clearTimeout(pending.timer);
    this.pendingPermissions.delete(requestId);

    const rawScope = options?.scope;
    const normalizedScope: PermissionGrantScope | undefined =
      rawScope === "allow_prefix"
        ? "allow_tool_prefix"
        : rawScope === "allow_workspace"
          ? "allow_session"
          : rawScope;
    const toolPattern =
      options?.rulePattern?.trim() || pending.toolName || "*";

    if (
      normalizedScope &&
      normalizedScope !== "allow_once" &&
      (decision === "allow" ||
        (decision === "deny" && normalizedScope === "always_deny"))
    ) {
      const grantSessionId =
        rawScope === "allow_workspace" ? null : pending.sessionId;
      try {
        if (this.storageAdapterInstance) {
          void Promise.resolve(
            this.storageAdapterInstance.upsertPermissionGrant({
              sessionId: grantSessionId,
              toolPattern,
              scope: normalizedScope,
              decision: normalizedScope === "always_deny" ? "deny" : decision,
            }),
          ).catch(() => {});
        } else {
          this.store?.upsertPermissionGrant({
            sessionId: grantSessionId,
            toolPattern,
            scope: normalizedScope,
            decision: normalizedScope === "always_deny" ? "deny" : decision,
          });
        }
      } catch {
        // Non-fatal persistence failure; still resolve the pending promise
      }
      const policy = this.approvalPolicyEngine as
        | {
            addGrant?: (grant: {
              sessionId: string;
              toolName: string;
              rulePattern: string;
              scope: string;
              decision: PermissionDecision;
            }) => void;
          }
        | undefined;
      if (policy && typeof policy.addGrant === "function" && pending.toolName) {
        try {
          policy.addGrant({
            sessionId: grantSessionId ?? "*",
            toolName: pending.toolName,
            rulePattern: toolPattern,
            scope: rawScope ?? normalizedScope,
            decision: normalizedScope === "always_deny" ? "deny" : decision,
          });
        } catch {
          // Ignore incompatible policy engine versions
        }
      }
    }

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

    await this.hydrateSessionSeq(request.sessionId);
    await this.ensureSessionRecord(
      request.sessionId,
      channel,
      request.workspaceDir,
    );
    const sessionRecord = await this.getSessionRecord(request.sessionId);

    const cloudSandbox = this.cloudSessionSandboxes.get(request.sessionId);
    if (sessionRecord?.metadata?.environment === "cloud" && !cloudSandbox) {
      throw new SpaceSandboxUnavailableError(
        `Cloud sandbox for session "${request.sessionId}" is unavailable`,
      );
    }

    const existingTitle = sessionRecord?.title?.trim() ?? "";
    if (!existingTitle || existingTitle === "New thread") {
      const nextTitle = this.summarizePromptTitle(request.input);
      if (nextTitle) {
        await this.updateSessionRecordTitle(request.sessionId, nextTitle);
      }
    }

    const worktreeRecord = this.storageAdapterInstance?.getSessionWorktree
      ? await this.storageAdapterInstance.getSessionWorktree(request.sessionId)
      : (this.store?.getSessionWorktree?.(request.sessionId) ?? null);
    const isWorktreeSession =
      Boolean(worktreeRecord && worktreeRecord.status === "active") ||
      Boolean(sessionRecord?.metadata?.worktree === true);
    const boundWorktreePath =
      worktreeRecord?.worktreePath ??
      (typeof sessionRecord?.metadata?.worktreePath === "string"
        ? sessionRecord.metadata.worktreePath
        : sessionRecord?.workspaceDir ?? null);

    if (
      isWorktreeSession &&
      boundWorktreePath &&
      typeof request.workspaceDir === "string" &&
      request.workspaceDir.trim().length > 0 &&
      resolve(request.workspaceDir) !== resolve(boundWorktreePath)
    ) {
      throw new WorktreeWorkspaceMismatchError(
        request.sessionId,
        boundWorktreePath,
        request.workspaceDir,
      );
    }

    const effectiveSessionWorkspace =
      cloudSandbox?.workspaceDir ??
      boundWorktreePath ??
      sessionRecord?.workspaceDir ??
      request.workspaceDir ??
      this.workspaceDir ??
      process.cwd();

    if (mode === "steer" && this.laneScheduler.isActive(request.sessionId)) {
      return this.laneScheduler.enqueue(
        request.sessionId,
        () => request.input,
        "steer",
        { payload: request.input },
      );
    }

    const shouldAutoCheckpoint = request.autoCheckpoints ?? this.autoCheckpoints;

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
          const effectiveWorkspace = effectiveSessionWorkspace;
          let preTurnCommitHash: string | null = null;
          if (
            !cloudSandbox &&
            shouldAutoCheckpoint &&
            this.checkpointMgr &&
            this.shadowGitInstance
          ) {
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

          const baseToolRegistry =
            this.toolRegistryInstance ??
            (
              this.agentEngine as unknown as {
                toolRegistry?: ToolRegistryLike;
              }
            )?.toolRegistry;
          const sandboxToolRegistry =
            cloudSandbox && baseToolRegistry
              ? createCloudSandboxToolRegistry(baseToolRegistry, cloudSandbox)
              : undefined;

          const result = await this.runWithActiveController(
            request.sessionId,
            request.turnId,
            (signal) =>
              this.agentEngine!.runTurn(request.sessionId, effectiveInput, {
                turnId: request.turnId,
                channel,
                workspaceDir: effectiveWorkspace,
                permissionCeiling: request.permissionCeiling,
                ...(sandboxToolRegistry ? { toolRegistry: sandboxToolRegistry } : {}),
                abortSignal: signal,
                bypassLane: true,
              }),
          );

          if (shouldAutoCheckpoint && this.checkpointMgr) {
            let postTurnCommitHash: string | null = null;
            if (!cloudSandbox && this.shadowGitInstance) {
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
              (await this.getSessionRecord(request.sessionId))?.headEntryId ??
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
            workspaceDir: effectiveSessionWorkspace,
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
      this.agentEngine?.getApprovalMode?.(sessionId) ??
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
      const meta = msg.metadata;

      if (meta && typeof meta === "object") {
        const actionId =
          typeof meta.actionId === "string"
            ? meta.actionId
            : typeof meta.approvalAction === "string"
              ? meta.approvalAction
              : undefined;
        const requestId =
          typeof meta.requestId === "string" ? meta.requestId : undefined;
        if (
          actionId &&
          (actionId === "approve" || actionId === "deny") &&
          requestId
        ) {
          this.resolvePermission(
            requestId,
            actionId === "approve" ? "allow" : "deny",
          );
          return;
        }
        if (actionId === "abort") {
          this.cancelSessionTurn(fallbackSessionId, "Aborted via channel action");
          return;
        }
      }

      const target: OutboundTarget = {
        channel: msg.channel,
        peerId: msg.peerId,
        sessionId: fallbackSessionId,
        threadId: msg.threadId,
        replyToMessageId: msg.messageId,
      };

      let streamedViaBus = false;
      const coalescer = new GatewayStreamCoalescer({
        flushIntervalMs: this.adapterFlushIntervalMs,
        maxChars: DEFAULT_ADAPTER_MAX_CHARS,
        onFlush: async (card) => {
          streamedViaBus = true;
          await adapter.sendMessage(target, {
            type: "delta",
            text: card.text,
            metadata: {
              truncated: card.truncated,
              flushIndex: card.flushIndex,
              actions: card.actions,
            },
          });
        },
      });

      const unsub = this.eventBus.subscribe(
        { sessionId: fallbackSessionId },
        (ev) => {
          if (ev.type === "permission.requested") {
            void Promise.resolve(
              adapter.sendMessage(target, {
                type: "permission_request",
                requestId: ev.requestId,
                toolName: ev.toolName,
                args: ev.args,
                reason: ev.reason,
                metadata: {
                  actions: [
                    {
                      id: "approve",
                      label: "Approve",
                      style: "primary",
                      requestId: ev.requestId,
                    },
                    {
                      id: "deny",
                      label: "Deny",
                      style: "danger",
                      requestId: ev.requestId,
                    },
                  ],
                },
              }),
            ).catch(() => {});
            return;
          }
          coalescer.feedEvent(ev);
        },
      );

      try {
        const dispatch = await this.handleInbound(msg);
        target.sessionId = dispatch.sessionId ?? fallbackSessionId;

        await coalescer.flushNow();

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
          if (!streamedViaBus) {
            const text = extractDispatchText(dispatch.result);
            if (text !== undefined) {
              await adapter.sendMessage(target, {
                type: "text",
                text,
              });
            }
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
      } finally {
        unsub();
        coalescer.dispose();
      }
    });
    if (typeof maybeUnsub === "function") {
      this.adapterUnsubs.set(adapter.id, maybeUnsub);
    }
    await adapter.start(this);
  }

  private extractBearerFromHeaders(headers: Headers): string | null {
    const auth = headers.get("authorization");
    if (auth) {
      const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (match?.[1]) {
        return match[1].trim();
      }
    }
    return null;
  }

  private extractWsAuth(headers: Headers): {
    token: string | null;
    selectedProtocol?: string;
  } {
    const bearer = this.extractBearerFromHeaders(headers);
    if (bearer) {
      return { token: bearer };
    }
    const rawProto = headers.get("sec-websocket-protocol");
    if (!rawProto) {
      return { token: null };
    }
    const protocols = rawProto
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    for (const proto of protocols) {
      const lower = proto.toLowerCase();
      if (lower.startsWith("bearer.")) {
        const token = proto.slice("bearer.".length).trim();
        if (token.length > 0) {
          return { token, selectedProtocol: proto };
        }
      } else if (lower.startsWith("harness-bearer.")) {
        const token = proto.slice("harness-bearer.".length).trim();
        if (token.length > 0) {
          return { token, selectedProtocol: proto };
        }
      } else if (lower.startsWith("harness-token.")) {
        const token = proto.slice("harness-token.".length).trim();
        if (token.length > 0) {
          return { token, selectedProtocol: proto };
        }
      }
    }
    return { token: null };
  }

  private async authenticateRequest(
    token: string | null,
  ): Promise<RequestAuthContext> {
    if (!this.daemonToken && !this.authMiddlewareInstance) {
      return {
        actor: {
          actorId: "local-daemon",
          actorType: "human",
          userId: "daemon",
          spaceRole: "owner",
        },
        isServiceAdmin: true,
      };
    }

    if (token && this.daemonToken && this.isValidDaemonToken(token)) {
      return {
        actor: {
          actorId: "daemon",
          actorType: "human",
          userId: "daemon",
          spaceRole: "owner",
        },
        isServiceAdmin: true,
      };
    }

    if (this.authMiddlewareInstance) {
      if (!token) {
        throw new UnauthorizedError("Missing Authorization Bearer token");
      }
      const actor = await this.authMiddlewareInstance.authenticateBearer(
        `Bearer ${token}`,
      );
      return {
        actor,
        isServiceAdmin: false,
        rawBearerToken: token,
      };
    }

    throw new UnauthorizedError("Unauthorized");
  }

  private getRequestAuth(rawReq: Request): RequestAuthContext {
    return (
      this.requestAuthContexts.get(rawReq) ?? {
        actor: {
          actorId: "local-daemon",
          actorType: "human",
          userId: "daemon",
          spaceRole: "owner",
        },
        isServiceAdmin: true,
      }
    );
  }

  private async canAccessSession(
    auth: Pick<RequestAuthContext, "actor" | "isServiceAdmin">,
    session: SessionRecord,
    required: "read" | "write" | "approve" | "manage" = "read",
  ): Promise<boolean> {
    if (auth.isServiceAdmin) {
      return true;
    }
    const ownerUserId =
      typeof session.metadata?.ownerUserId === "string"
        ? session.metadata.ownerUserId
        : undefined;
    if (ownerUserId === auth.actor.userId) {
      return true;
    }
    const spaceId =
      typeof session.metadata?.spaceId === "string"
        ? session.metadata.spaceId
        : undefined;
    if (spaceId && this.spaceMgr) {
      const role = await this.spaceMgr.getMemberRole(spaceId, auth.actor.userId);
      if (!role) {
        return false;
      }
      const perms = evaluateEffectivePermissions(
        auth.actor.agentRole ?? null,
        role,
      );
      return perms[required];
    }
    return false;
  }

  private async canAccessSessionId(
    auth: Pick<RequestAuthContext, "actor" | "isServiceAdmin">,
    sessionId: SessionId,
    required: "read" | "write" | "approve" | "manage" = "read",
    allowUncreated = false,
  ): Promise<boolean> {
    if (auth.isServiceAdmin) {
      return true;
    }
    const session = await this.getSessionRecord(sessionId);
    if (!session) {
      return allowUncreated;
    }
    return await this.canAccessSession(auth, session, required);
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

  private isValidUiCapabilityToken(
    candidate: string | undefined | null,
    requireInCloudMode = false,
  ): boolean {
    if (!this.uiCapabilityToken) {
      if (this.cloudMode && requireInCloudMode) {
        return false;
      }
      return true;
    }
    if (!candidate || candidate.trim().length === 0) {
      return false;
    }
    const expectedDigest = createHash("sha256")
      .update(this.uiCapabilityToken, "utf8")
      .digest();
    const candidateDigest = createHash("sha256")
      .update(candidate.trim(), "utf8")
      .digest();
    return timingSafeEqual(expectedDigest, candidateDigest);
  }

  private checkUiCapability(
    headerVal: string | undefined,
    opts?: { requireInCloudMode?: boolean },
  ): { ok: false; code: string; error: string } | null {
    if (this.isValidUiCapabilityToken(headerVal, opts?.requireInCloudMode)) {
      return null;
    }
    if (this.cloudMode && opts?.requireInCloudMode && !this.uiCapabilityToken) {
      return {
        ok: false,
        code: "FORBIDDEN_SUBPROCESS",
        error:
          "Privileged local host route is disabled in cloudMode unless uiCapabilityToken is configured",
      };
    }
    return {
      ok: false,
      code: "FORBIDDEN_SUBPROCESS",
      error:
        "Missing or invalid X-Harness-UI-Cap capability header required for privileged mutation",
    };
  }

  private checkNotSubprocessHeader(
    headerVal: string | undefined,
  ): { ok: false; code: string; error: string } | null {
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
  }

  private isCorsOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return false;
    const trimmed = origin.trim();
    if (!trimmed || trimmed.toLowerCase() === "null") {
      return false;
    }
    return this.corsAllowedOrigins.has(trimmed);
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
              "Content-Type, Authorization, Last-Event-ID, X-Harness-Tool-Subprocess, X-Harness-UI-Cap",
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

    app.use("*", async (c, next) => {
      const isWebhookRoute =
        (c.req.method === "POST" && /^\/webhooks\/[^/]+$/.test(c.req.path)) ||
        (c.req.method === "GET" && c.req.path === "/webhooks/whatsapp");
      if (
        c.req.method === "OPTIONS" ||
        (c.req.method === "GET" && c.req.path === "/health") ||
        isWebhookRoute
      ) {
        return next();
      }
      if (c.req.query("token") !== undefined) {
        return c.json(
          {
            ok: false,
            error: "URL ?token= query auth is not supported; use Authorization Bearer",
          },
          401,
        );
      }
      if (!this.daemonToken && !this.authMiddlewareInstance) {
        return next();
      }
      const token = this.extractBearerFromHeaders(c.req.raw.headers);
      try {
        const authCtx = await this.authenticateRequest(token);
        this.requestAuthContexts.set(c.req.raw, authCtx);
        return next();
      } catch (err) {
        if (err instanceof ForbiddenError) {
          return c.json({ ok: false, error: err.message }, 403);
        }
        return c.json({ ok: false, error: "Unauthorized" }, 401);
      }
    });

    if (this.rateLimitConfig) {
      const { maxRequests, windowMs } = this.rateLimitConfig;
      app.use("*", async (c, next) => {
        if (c.req.path === "/health") {
          return next();
        }
        const clientKey = this.resolveRateLimitKey(
          c.req.raw.headers,
          c.req.raw,
        );
        const now = Date.now();
        this.pruneRateLimitBuckets(now);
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

    app.get("/health", async (c) => {
      const spaceCaps =
        process.env.HARNESS_DISABLE_REMOTE_EXECUTION === "1"
          ? {
              available: false,
              backend: null,
              reason: "Remote execution is disabled via HARNESS_DISABLE_REMOTE_EXECUTION=1",
            }
          : this.spaceSandboxFactory
            ? { available: true, backend: "custom", reason: undefined }
            : await checkSpaceSandboxCapabilities(this.spaceSandboxOptions ?? {});
      return c.json({
        ok: true,
        hostname: this.hostname,
        port: this.port,
        capabilities: {
          cloudSpaces: {
            available: spaceCaps.available,
            backend: spaceCaps.backend ?? null,
            ...(spaceCaps.reason ? { reason: spaceCaps.reason } : {}),
          },
        },
      });
    });

    app.get("/event", async (c) => {
      const auth = this.getRequestAuth(c.req.raw);
      const sessionId = c.req.query("sessionId")?.trim() || undefined;
      if (!auth.isServiceAdmin) {
        if (!sessionId) {
          return c.json(
            { ok: false, error: "Query parameter 'sessionId' is required" },
            403,
          );
        }
        const existing = await this.getSessionRecord(sessionId);
        if (
          !existing ||
          !(await this.canAccessSession(auth, existing, "read"))
        ) {
          return c.json({ ok: false, error: "Forbidden" }, 403);
        }
      }
      if (sessionId) {
        await this.hydrateSessionSeq(sessionId);
      }
      const rawLastEventId =
        c.req.header("last-event-id") ?? c.req.query("lastEventId");
      let lastEventId: number | undefined;
      if (rawLastEventId !== undefined && rawLastEventId.trim() !== "") {
        const parsed = Number.parseInt(rawLastEventId, 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          lastEventId = parsed;
        }
      }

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

          const needsReplay = lastEventId !== undefined;
          const initialLastSentId =
            lastEventId !== undefined ? Math.max(lastEventId, 0) : this.nextEventId - 1;

          // Register live stream FIRST before awaiting async replay catch-up
          streamHandle = {
            sessionId,
            actor: auth.actor,
            isServiceAdmin: auth.isServiceAdmin,
            lastSentEventId: initialLastSentId,
            replaying: needsReplay,
            ...(needsReplay ? { pendingBuffer: [] } : {}),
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

          if (needsReplay && lastEventId !== undefined) {
            void this.getEventsSince(sessionId, lastEventId)
              .then((missedEvents) => {
                for (const entry of missedEvents) {
                  if (closed || !streamHandle) return;
                  if (entry.eventId <= streamHandle.lastSentEventId) {
                    continue;
                  }
                  streamHandle.lastSentEventId = entry.eventId;
                  sendSseFrame(entry.eventId, entry.event);
                }
              })
              .catch(() => {})
              .finally(() => {
                if (!streamHandle) return;
                const pending = streamHandle.pendingBuffer ?? [];
                streamHandle.replaying = false;
                streamHandle.pendingBuffer = undefined;
                for (const item of pending) {
                  if (closed) break;
                  if (item.eventId <= streamHandle.lastSentEventId) {
                    continue;
                  }
                  streamHandle.lastSentEventId = item.eventId;
                  sendSseFrame(
                    item.eventId,
                    item.event as unknown as Record<string, unknown>,
                  );
                }
              });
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

    registerSessionRoutes(app, this.ctx);
    registerBillingRoutes(app, this.ctx);
    registerSpacesAndWebhooksRoutes(app, this.ctx);
    registerWorkspaceRoutes(app, this.ctx);
    registerPtyRoutes(app, this.ctx);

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

  private resolveRateLimitKey(headers: Headers, rawReq?: Request): string {
    if (this.trustProxy) {
      const xff = headers.get("x-forwarded-for");
      if (xff) {
        const parts = xff
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean);
        const rightmost = parts.at(-1);
        if (rightmost) {
          return `ip:${rightmost}`;
        }
      }
      const realIp = headers.get("x-real-ip")?.trim();
      if (realIp) {
        return `ip:${realIp}`;
      }
    }
    const remoteIp = rawReq ? this.requestRemoteIps.get(rawReq) : undefined;
    if (remoteIp) {
      return `ip:${remoteIp}`;
    }
    const auth = headers.get("authorization")?.trim();
    if (auth) {
      const digest = createHash("sha256")
        .update(auth, "utf8")
        .digest("hex")
        .slice(0, 16);
      return `auth:${digest}`;
    }
    return "ip:127.0.0.1";
  }

  private pruneRateLimitBuckets(now: number): void {
    for (const [key, bucket] of this.rateLimitBuckets.entries()) {
      if (now >= bucket.resetAt) {
        this.rateLimitBuckets.delete(key);
      }
    }
    const MAX_BUCKETS = 10_000;
    while (this.rateLimitBuckets.size >= MAX_BUCKETS) {
      const oldestKey = this.rateLimitBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.rateLimitBuckets.delete(oldestKey);
    }
  }

  private findAdapterForWebhookSource(
    source: string,
  ): ChannelAdapter | undefined {
    const normalized = source.toLowerCase();
    for (const adapter of this.adapters.values()) {
      if (
        adapter.id.toLowerCase() === normalized ||
        adapter.channel?.toLowerCase() === normalized
      ) {
        return adapter;
      }
    }
    return undefined;
  }

  private scheduleRoomPersist(spaceId: string): void {
    const existing = this.roomPersistTimers.get(spaceId);
    if (existing !== undefined) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.roomPersistTimers.delete(spaceId);
      void this.persistRoomNow(spaceId);
    }, DEFAULT_ROOM_PERSIST_DEBOUNCE_MS);
    timer.unref?.();
    this.roomPersistTimers.set(spaceId, timer);
  }

  private persistRoomNow(spaceId: string): Promise<void> {
    const room = this.roomMgr?.getRoom(spaceId);
    if (!room) {
      return Promise.resolve();
    }
    const prev = this.roomPersistInflight.get(spaceId) ?? Promise.resolve();
    const next = prev
      .then(() => room.persistState())
      .then(() => undefined)
      .catch(() => {});
    this.roomPersistInflight.set(spaceId, next);
    return next;
  }

  private async flushAllRoomPersistence(): Promise<void> {
    const spaceIds = new Set<string>();
    for (const [spaceId, timer] of this.roomPersistTimers.entries()) {
      clearTimeout(timer);
      this.roomPersistTimers.delete(spaceId);
      spaceIds.add(spaceId);
    }
    if (this.roomMgr) {
      for (const spaceId of this.roomMgr.listRoomIds()) {
        spaceIds.add(spaceId);
      }
    }
    await Promise.all(
      Array.from(spaceIds).map((spaceId) => this.persistRoomNow(spaceId)),
    );
  }

  private async hydrateSessionSeq(sessionId: SessionId): Promise<void> {
    if (
      this.hydratedSeqSessions.has(sessionId) ||
      (!this.storageAdapterInstance && !this.store)
    ) {
      return;
    }
    const existing = this.hydratedSeqPromises.get(sessionId);
    if (existing) {
      await existing;
      return;
    }
    const promise = (async () => {
      try {
        const maxSeq = await this.getMaxSessionSeq(sessionId);
        if (maxSeq > 0) {
          this.eventBus.hydrateSeq(sessionId, maxSeq);
        }
        this.hydratedSeqSessions.add(sessionId);
      } finally {
        this.hydratedSeqPromises.delete(sessionId);
      }
    })();
    this.hydratedSeqPromises.set(sessionId, promise);
    await promise;
  }

  private async getMinSessionSeq(sessionId: SessionId): Promise<number | null> {
    if (this.storageAdapterInstance?.getMinEventSeq) {
      return await this.storageAdapterInstance.getMinEventSeq(sessionId);
    }
    if (this.store) {
      return this.store.getMinEventSeq(sessionId);
    }
    let min: number | null = null;
    for (const entry of this.replayBuffer) {
      if (entry.sessionId !== sessionId) continue;
      const s = entry.seq ?? entry.eventId;
      if (min === null || s < min) min = s;
    }
    return min;
  }

  private async getMaxSessionSeq(sessionId: SessionId): Promise<number> {
    if (this.storageAdapterInstance?.getMaxEventSeq) {
      return await this.storageAdapterInstance.getMaxEventSeq(sessionId);
    }
    if (this.storageAdapterInstance) {
      let max = 0;
      let cursor = 0;
      const batchSize = 500;
      while (true) {
        const batch = await this.storageAdapterInstance.listEventsSince(
          sessionId,
          cursor,
          batchSize,
        );
        if (batch.length === 0) {
          break;
        }
        for (const item of batch) {
          const s = item.seq ?? item.eventId;
          if (s > max) max = s;
        }
        const last = batch[batch.length - 1]!;
        if (last.eventId <= cursor || batch.length < batchSize) {
          break;
        }
        cursor = last.eventId;
      }
      return max;
    }
    if (this.store) {
      return this.store.getMaxEventSeq(sessionId);
    }
    let max = 0;
    for (const entry of this.replayBuffer) {
      if (entry.sessionId !== sessionId) continue;
      const s = entry.seq ?? entry.eventId;
      if (s > max) max = s;
    }
    return max;
  }

  private async listEventsSinceSeqForSession(
    sessionId: SessionId,
    sinceSeq: number,
    limit: number,
  ): Promise<EventLogEntry[]> {
    const merged = new Map<number, EventLogEntry>();
    for (const entry of this.replayBuffer) {
      if (entry.sessionId !== sessionId) continue;
      const seq = entry.seq ?? entry.eventId;
      if (seq > sinceSeq) {
        merged.set(seq, { ...entry, seq });
      }
    }
    if (this.storageAdapterInstance?.listEventsSinceSeq) {
      const persisted = await this.storageAdapterInstance.listEventsSinceSeq(
        sessionId,
        sinceSeq,
        limit,
      );
      for (const entry of persisted) {
        const seq = entry.seq ?? entry.eventId;
        if (seq > sinceSeq) {
          merged.set(seq, { ...entry, seq });
        }
      }
    } else if (this.store) {
      const persisted = this.store.listEventsSinceSeq(sessionId, sinceSeq, limit);
      for (const entry of persisted) {
        const seq = entry.seq ?? entry.eventId;
        if (seq > sinceSeq) {
          merged.set(seq, { ...entry, seq });
        }
      }
    }
    return Array.from(merged.values())
      .sort((a, b) => (a.seq ?? a.eventId) - (b.seq ?? b.eventId))
      .slice(0, limit);
  }

  private startEventLogPruneTimer(): void {
    if (
      this.eventLogPruneTimer !== null ||
      (!this.storageAdapterInstance && !this.store)
    ) {
      return;
    }
    this.eventLogPruneTimer = setInterval(() => {
      void this.runEventLogPrune();
    }, DEFAULT_EVENT_LOG_PRUNE_INTERVAL_MS);
    this.eventLogPruneTimer.unref?.();
  }

  private stopEventLogPruneTimer(): void {
    if (this.eventLogPruneTimer !== null) {
      clearInterval(this.eventLogPruneTimer);
      this.eventLogPruneTimer = null;
    }
  }

  private async runEventLogPrune(): Promise<void> {
    const opts = {
      maxPerSession: DEFAULT_DURABLE_MAX_EVENTS_PER_SESSION,
      maxAgeMs: DEFAULT_DURABLE_EVENT_MAX_AGE_MS,
    };
    try {
      if (this.storageAdapterInstance?.pruneEventLog) {
        await this.storageAdapterInstance.pruneEventLog(opts);
      } else if (this.store) {
        this.store.pruneEventLog(opts);
      }
    } catch {
      // Non-fatal periodic prune failure
    }
  }

  private async flushPendingReplayWrites(): Promise<void> {
    while (this.pendingReplayWrites.size > 0) {
      const pending = Array.from(this.pendingReplayWrites);
      await Promise.allSettled(pending);
    }
  }

  private attachEventBusReplayListener(): void {
    if (this.eventBusReplayUnsub) {
      return;
    }
    this.eventBusReplayUnsub = this.eventBus.subscribe("*", (event) => {
      const eventId = this.nextEventId++;
      const eventRecord = event as unknown as Record<string, unknown>;
      const rawSeq = eventRecord.seq;
      const seq =
        typeof rawSeq === "number" && Number.isFinite(rawSeq) && rawSeq > 0
          ? Math.floor(rawSeq)
          : undefined;
      const entry: EventLogEntry = {
        eventId,
        ...(seq !== undefined ? { seq } : {}),
        sessionId: event.sessionId,
        event: eventRecord,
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

      // Keep high-frequency delta chunks in the in-memory ring only;
      // persist lifecycle, tool, turn, and item.completed events durably.
      if (!isDeltaEventRecord(eventRecord)) {
        const persistedEvent =
          seq !== undefined ? { ...entry.event, v: 2, seq } : entry.event;
        let persistedDurable = false;
        if (this.storageAdapterInstance) {
          persistedDurable = true;
          if (typeof this.storageAdapterInstance.appendEventLog === "function") {
            const writePromise = Promise.resolve(
              this.storageAdapterInstance.appendEventLog(
                entry.sessionId,
                entry.eventId,
                persistedEvent,
                entry.timestamp,
              ),
            )
              .then(() => undefined)
              .catch((err) => {
                if (this.structuredLogging) {
                  this.logStructured(
                    "WARNING",
                    "Failed to persist event replay log",
                    {
                      eventId: entry.eventId,
                      ...(seq !== undefined ? { seq } : {}),
                      error: err instanceof Error ? err.message : String(err),
                    },
                  );
                }
              })
              .finally(() => {
                this.pendingReplayWrites.delete(writePromise);
              });
            this.pendingReplayWrites.add(writePromise);
          } else if (
            seq !== undefined &&
            this.storageAdapterInstance.appendEventLogV2
          ) {
            const writePromise = Promise.resolve(
              this.storageAdapterInstance.appendEventLogV2(
                entry.sessionId,
                seq,
                persistedEvent,
                entry.timestamp,
              ),
            )
              .then(() => undefined)
              .catch((err) => {
                if (this.structuredLogging) {
                  this.logStructured(
                    "WARNING",
                    "Failed to persist v2 event replay log",
                    {
                      eventId: entry.eventId,
                      seq,
                      error: err instanceof Error ? err.message : String(err),
                    },
                  );
                }
              })
              .finally(() => {
                this.pendingReplayWrites.delete(writePromise);
              });
            this.pendingReplayWrites.add(writePromise);
          }
        } else if (this.store) {
          persistedDurable = true;
          try {
            this.store.appendEventLog(
              entry.sessionId,
              entry.eventId,
              persistedEvent,
              entry.timestamp,
            );
          } catch {
            // Non-fatal persistence failure
          }
        }

        if (persistedDurable) {
          this.durableWritesSincePrune += 1;
          if (this.durableWritesSincePrune >= PRUNE_EVERY_N_DURABLE_WRITES) {
            this.durableWritesSincePrune = 0;
            void this.runEventLogPrune();
          }
        }
      }

      dispatchLiveEventToStreams(this.ctx, eventId, event);
    });
  }

  private async hydrateReplayBufferFromStorage(): Promise<void> {
    if (!this.storageAdapterInstance && !this.store) {
      return;
    }

    let cursor = 0;
    const batchSize = 500;
    let collected: EventLogEntry[] = [];
    const maxSeqBySession = new Map<SessionId, number>();

    while (true) {
      const batch = this.storageAdapterInstance
        ? await this.storageAdapterInstance.listEventsSince(
            undefined,
            cursor,
            batchSize,
          )
        : this.store!.listEventsSince(undefined, cursor, batchSize);
      if (batch.length === 0) {
        break;
      }
      if (this.maxReplayEvents > 0) {
        collected.push(...batch);
        if (collected.length > this.maxReplayEvents * 2) {
          collected = collected.slice(-this.maxReplayEvents);
        }
      }
      for (const item of batch) {
        const candidateSeq = item.seq ?? item.eventId;
        if (candidateSeq > (maxSeqBySession.get(item.sessionId) ?? 0)) {
          maxSeqBySession.set(item.sessionId, candidateSeq);
        }
      }
      const last = batch[batch.length - 1]!;
      if (last.eventId >= this.nextEventId) {
        this.nextEventId = last.eventId + 1;
      }
      if (last.eventId <= cursor || batch.length < batchSize) {
        break;
      }
      cursor = last.eventId;
    }

    for (const [sessionId, maxSeq] of maxSeqBySession.entries()) {
      this.hydratedSeqSessions.add(sessionId);
      this.eventBus.hydrateSeq(sessionId, maxSeq);
    }

    try {
      const sessions = await this.listSessionRecords(10_000);
      for (const session of sessions) {
        await this.hydrateSessionSeq(session.id);
      }
    } catch {
      // Best-effort session seq hydration
    }

    if (this.maxReplayEvents > 0 && collected.length > 0) {
      const merged = new Map<string, EventLogEntry>();
      for (const item of collected) {
        merged.set(`${item.sessionId}:${item.eventId}`, item);
      }
      for (const item of this.replayBuffer) {
        merged.set(`${item.sessionId}:${item.eventId}`, item);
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
    const seenSessionSeq = new Set<string>();
    const recordIfNew = (entry: EventLogEntry): void => {
      if (
        entry.eventId <= lastEventId ||
        (sessionId !== undefined && entry.sessionId !== sessionId)
      ) {
        return;
      }
      const seqKey =
        typeof entry.seq === "number" && Number.isFinite(entry.seq)
          ? `${entry.sessionId}\0${Math.floor(entry.seq)}`
          : undefined;
      if (merged.has(entry.eventId)) {
        return;
      }
      if (seqKey !== undefined && seenSessionSeq.has(seqKey)) {
        return;
      }
      merged.set(entry.eventId, entry);
      if (seqKey !== undefined) {
        seenSessionSeq.add(seqKey);
      }
    };

    for (const entry of this.replayBuffer) {
      recordIfNew(entry);
    }
    const limit = this.maxReplayEvents > 0 ? this.maxReplayEvents : 500;
    if (this.storageAdapterInstance) {
      const persisted = await this.storageAdapterInstance.listEventsSince(
        sessionId,
        lastEventId,
        limit,
      );
      for (const entry of persisted) {
        recordIfNew(entry);
      }
    } else if (this.store) {
      const persisted = this.store.listEventsSince(
        sessionId,
        lastEventId,
        limit,
      );
      for (const entry of persisted) {
        recordIfNew(entry);
      }
    }
    return Array.from(merged.values()).sort((a, b) => a.eventId - b.eventId);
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

  private summarizePromptTitle(prompt: string): string {
    const withoutAttachments = prompt.replace(/^Attached files:[^\n]*\n+/i, "");
    const normalized = withoutAttachments.replace(/\s+/g, " ").trim();
    if (!normalized) return "";
    if (normalized.length <= 60) return normalized;
    const slice = normalized.slice(0, 59);
    const lastSpace = slice.lastIndexOf(" ");
    const clipped = lastSpace >= 28 ? slice.slice(0, lastSpace) : slice;
    return `${clipped.trimEnd()}…`;
  }

  private async updateSessionRecordTitle(
    id: SessionId,
    title: string,
  ): Promise<void> {
    if (this.store) {
      this.store.updateSession(id, { title });
      return;
    }
    if (this.storageAdapterInstance) {
      await this.storageAdapterInstance.updateSession(id, { title });
      return;
    }
    const existing = this.memorySessions.get(id);
    if (existing) {
      existing.title = title;
      existing.updatedAt = Date.now();
    }
  }

  private async clearSessionWorktreeRecord(sessionId: SessionId): Promise<void> {
    try {
      if (this.storageAdapterInstance?.deleteSessionWorktree) {
        await this.storageAdapterInstance.deleteSessionWorktree(sessionId);
      } else if (this.store) {
        this.store.deleteSessionWorktree(sessionId);
      }
    } catch {
      // Non-fatal if store doesn't track worktrees
    }

    const session = await this.getSessionRecord(sessionId);
    if (!session) return;
    const meta = session.metadata;
    if (
      meta &&
      (meta.worktree !== undefined ||
        meta.worktreePath !== undefined ||
        meta.worktreeId !== undefined ||
        meta.branchName !== undefined ||
        meta.baseRepoDir !== undefined ||
        meta.environment === "worktree")
    ) {
      const baseRepoDir =
        typeof meta.baseRepoDir === "string" ? meta.baseRepoDir : null;
      const nextMeta: Record<string, unknown> = { ...meta };
      delete nextMeta.worktree;
      delete nextMeta.worktreeId;
      delete nextMeta.worktreePath;
      delete nextMeta.branchName;
      delete nextMeta.baseRepoDir;
      if (nextMeta.environment === "worktree") {
        delete nextMeta.environment;
      }
      if (this.store) {
        this.store.updateSession(sessionId, {
          workspaceDir: baseRepoDir,
          metadata: nextMeta,
        });
      } else if (this.storageAdapterInstance) {
        await this.storageAdapterInstance.updateSession(sessionId, {
          workspaceDir: baseRepoDir,
          metadata: nextMeta,
        });
      } else {
        const mem = this.memorySessions.get(sessionId);
        if (mem) {
          mem.workspaceDir = baseRepoDir;
          mem.metadata = nextMeta;
          mem.updatedAt = Date.now();
        }
      }
    }
  }

  private async deleteSessionRecord(id: SessionId): Promise<boolean> {
    this.cancelSessionTurn(id, "Session deleted");
    this.sessionWorktrees.delete(id);
    const cloudSandbox = this.cloudSessionSandboxes.get(id);
    if (cloudSandbox) {
      this.cloudSessionSandboxes.delete(id);
      await cloudSandbox.dispose().catch(() => {});
    }
    for (const [ptyId, pty] of this.cloudPtySessions.entries()) {
      if (pty.sessionId === id) {
        this.cloudPtySessions.delete(ptyId);
        this.ptyOwners.delete(ptyId);
      }
    }
    if (this.store) {
      return this.store.deleteSession(id);
    }
    if (this.storageAdapterInstance) {
      return this.storageAdapterInstance.deleteSession(id);
    }
    return this.memorySessions.delete(id);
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

  private async extractTranscriptMessages(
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
  > {
    if (!this.getTreeFn || !headEntryId) {
      return [];
    }
    let branch;
    try {
      const tree = await this.getTreeFn(sessionId);
      branch = await tree.getBranch(headEntryId);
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
      if (
        entry.data.type !== "message" ||
        !entry.data.message ||
        typeof entry.data.message !== "object"
      ) {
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
                    p &&
                    typeof p === "object" &&
                    "text" in p &&
                    typeof (p as { text?: unknown }).text === "string"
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
            } else if (
              part.type === "reasoning" &&
              typeof part.text === "string"
            ) {
              thinking += part.text;
            } else if (
              part.type === "tool-call" &&
              typeof part.toolCallId === "string"
            ) {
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
          const idKey =
            typeof part.toolCallId === "string" ? part.toolCallId : "";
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
    metadata?: Record<string, unknown> | null,
  ): Promise<void> {
    if (await this.getSessionRecord(sessionId)) {
      return;
    }
    await this.createSessionRecord({
      id: sessionId,
      channel,
      workspaceDir: workspaceDir ?? null,
      ...(metadata ? { metadata } : {}),
    });
  }

  private recordWebhookEventDedup(key: string, now: number): boolean {
    const DEDUP_TTL_MS = 10 * 60 * 1000;
    const MAX_DEDUP_KEYS = 10_000;
    for (const [existingKey, expiresAt] of this.processedWebhookEvents.entries()) {
      if (now >= expiresAt) {
        this.processedWebhookEvents.delete(existingKey);
      }
    }
    const existing = this.processedWebhookEvents.get(key);
    if (existing !== undefined && now < existing) {
      return true;
    }
    while (this.processedWebhookEvents.size >= MAX_DEDUP_KEYS) {
      const oldestKey = this.processedWebhookEvents.keys().next().value;
      if (oldestKey === undefined) break;
      this.processedWebhookEvents.delete(oldestKey);
    }
    this.processedWebhookEvents.set(key, now + DEDUP_TTL_MS);
    return false;
  }
}

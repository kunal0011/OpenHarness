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
  type CreateSpaceInput,
  type HarnessEvent,
  type ModelRegistry,
  type PermissionDecision,
  type QueueMode,
  type RewindScope,
  type SessionId,
  type SpaceEgressPolicy,
  type SpacePinnedDoc,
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
  type PluginScope,
  type RegisteredAgent,
} from "@harness/extensibility";
import type { ApprovalPolicyEngine } from "@harness/sandbox";
import type {
  CheckpointManager,
  CreateSessionInput,
  PairingStatus,
  SessionRecord,
  SqliteStore,
} from "@harness/storage";
import type {
  ChannelAdapter,
  GatewayHandle,
  InboundDispatchResult,
  InboundMessage,
  OutboundTarget,
} from "./channel-adapter";
import type { CronScheduler } from "./cron";
import { PairingManager } from "./pairing";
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
const DEFAULT_PERMISSION_TIMEOUT_MS = 60_000;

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
        "setApprovalMode" | "getApprovalMode" | "setModel" | "getModelId"
      >
    >;
  store?: SqliteStore;
  pairing?: PairingManager;
  cron?: CronScheduler;
  cronScheduler?: CronScheduler;
  approvalPolicy?: ApprovalPolicyEngine;
  checkpointManager?: CheckpointManager;
  modelRegistry?: ModelRegistry;
  orchestrator?: SubagentOrchestratorLike;
  marketplaceManager?: MarketplaceManager;
  agentRegistry?: AgentRegistry;
  tokenVault?: TokenVault;
  appBridgeHost?: AppBridgeHost;
  spaceManager?: SpaceManager;
  roomManager?: RoomManager;
  authMiddleware?: AuthMiddleware;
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
  clientId: string;
  sessionId?: SessionId;
  unsubscribe?: Unsubscribe;
  roomSpaceId?: string;
  actor?: ActorIdentity;
}

interface PendingPermission {
  requestId: string;
  sessionId: SessionId;
  turnId: TurnId;
  resolve: (decision: PermissionDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveSseStream {
  unsubscribe: Unsubscribe;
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
  readonly eventBus: EventBus;
  readonly laneScheduler: LaneScheduler;
  readonly pairing: PairingManager;
  readonly app: Hono;

  private readonly agentEngine?: GatewayServerOptions["agentEngine"];
  private readonly store?: SqliteStore;
  private readonly cron?: CronScheduler;
  private readonly approvalPolicyEngine?: ApprovalPolicyEngine;
  private readonly checkpointMgr?: CheckpointManager;
  private readonly modelReg?: ModelRegistry;
  private readonly orchestratorInstance?: SubagentOrchestratorLike;
  private readonly marketplaceMgr?: MarketplaceManager;
  private readonly agentReg?: AgentRegistry;
  private readonly tokenVaultInstance?: TokenVault;
  private readonly appBridgeHostInstance?: AppBridgeHost;
  private readonly spaceMgr?: SpaceManager;
  private readonly roomMgr?: RoomManager;
  private readonly authMiddlewareInstance?: AuthMiddleware;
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

  private server: Server<WsClientData> | null = null;
  private started = false;

  constructor(options: GatewayServerOptions = {}) {
    this.hostname = options.hostname ?? DEFAULT_GATEWAY_HOST;
    this.configuredPort = options.port ?? DEFAULT_GATEWAY_PORT;
    this.eventBus = options.eventBus ?? new EventBus();
    this.laneScheduler =
      options.laneScheduler ?? new LaneScheduler({ eventBus: this.eventBus });
    this.agentEngine = options.agentEngine;
    this.store = options.store;
    this.pairing =
      options.pairing ?? new PairingManager({ store: options.store });
    this.cron = options.cronScheduler ?? options.cron;
    this.approvalPolicyEngine = options.approvalPolicy;
    this.checkpointMgr = options.checkpointManager;
    this.modelReg = options.modelRegistry;
    this.orchestratorInstance = options.orchestrator;
    this.marketplaceMgr = options.marketplaceManager;
    this.agentReg = options.agentRegistry;
    this.tokenVaultInstance = options.tokenVault;
    this.appBridgeHostInstance = options.appBridgeHost;
    this.spaceMgr = options.spaceManager;
    this.roomMgr = options.roomManager;
    this.authMiddlewareInstance = options.authMiddleware;
    this.permissionTimeoutMs =
      options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    this.onTurn = options.onTurn;
    this.onWebhook = options.onWebhook;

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

    const self = this;
    this.server = Bun.serve<WsClientData>({
      hostname: this.hostname,
      port: this.configuredPort,
      fetch(req, server) {
        const url = new URL(req.url);
        if (url.pathname === "/ws") {
          const sessionId = url.searchParams.get("sessionId") ?? undefined;
          const upgraded = server.upgrade(req, {
            data: {
              clientId: crypto.randomUUID(),
              sessionId,
            },
          });
          if (upgraded) {
            return undefined;
          }
          return new Response("WebSocket upgrade failed", { status: 400 });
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

    return {
      hostname: this.hostname,
      port: this.port,
      url: this.url,
    };
  }

  /** Stops the HTTP/WS server, closes SSE streams, denies pending permissions, and stops adapters. */
  async stop(): Promise<void> {
    if (!this.started) {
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

    // Close active WS clients
    for (const ws of Array.from(this.wsClients)) {
      ws.data.unsubscribe?.();
      ws.data.unsubscribe = undefined;
      try {
        ws.close(1001, "Gateway shutting down");
      } catch {
        // Ignore already-closed sockets
      }
    }
    this.wsClients.clear();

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
    this.ensureSessionRecord(sessionId, message.channel);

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

  /** Dispatches a turn through `LaneScheduler` into `AgentEngine` or `onTurn`. */
  async dispatchTurn(request: GatewayTurnRequest): Promise<unknown> {
    const mode: QueueMode = request.mode ?? "followUp";
    const channel: ChannelSource = request.channel ?? "web";

    this.ensureSessionRecord(request.sessionId, channel, request.workspaceDir);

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
          return this.agentEngine.runTurn(request.sessionId, effectiveInput, {
            turnId: request.turnId,
            channel,
            workspaceDir: request.workspaceDir,
            permissionCeiling: request.permissionCeiling,
            bypassLane: true,
          });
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

  private buildApp(): Hono {
    const app = new Hono();

    app.get("/health", (c) => {
      return c.json({
        ok: true,
        hostname: this.hostname,
        port: this.port,
      });
    });

    app.get("/event", (c) => {
      const sessionId = c.req.query("sessionId") ?? undefined;
      const encoder = new TextEncoder();
      let streamHandle: ActiveSseStream | null = null;

      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          let closed = false;

          const closeStream = () => {
            if (closed) return;
            closed = true;
            if (streamHandle) {
              streamHandle.unsubscribe();
              this.sseStreams.delete(streamHandle);
            }
            try {
              controller.close();
            } catch {
              // Already closed
            }
          };

          const filter = sessionId ? { type: "*" as const, sessionId } : { type: "*" as const };
          const unsubscribe = this.eventBus.subscribe(filter, (event) => {
            if (closed) return;
            try {
              const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
              controller.enqueue(encoder.encode(payload));
            } catch {
              closeStream();
            }
          });

          streamHandle = { unsubscribe, close: closeStream };
          this.sseStreams.add(streamHandle);

          // Flush headers immediately with an SSE comment heartbeat
          controller.enqueue(encoder.encode(": connected\n\n"));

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

    app.get("/api/sessions", (c) => {
      const limitParam = c.req.query("limit");
      const limit = limitParam ? Number.parseInt(limitParam, 10) : 50;
      const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 50;
      const sessions = this.listSessionRecords(safeLimit);
      return c.json({ sessions });
    });

    app.post("/api/sessions", async (c) => {
      let body: Record<string, unknown> = {};
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        // Empty JSON body is allowed for creating a default session
      }

      const input: CreateSessionInput = {
        id: typeof body.id === "string" ? body.id : undefined,
        title: typeof body.title === "string" ? body.title : null,
        channel:
          typeof body.channel === "string"
            ? (body.channel as ChannelSource)
            : "web",
        workspaceDir:
          typeof body.workspaceDir === "string" ? body.workspaceDir : null,
        metadata:
          body.metadata &&
          typeof body.metadata === "object" &&
          !Array.isArray(body.metadata)
            ? (body.metadata as Record<string, unknown>)
            : null,
      };

      const session = this.createSessionRecord(input);
      return c.json({ session }, 201);
    });

    app.get("/api/sessions/:id", (c) => {
      const id = c.req.param("id");
      const session = this.getSessionRecord(id);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      return c.json({ session });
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

      this.ensureSessionRecord(sessionId, "rpc");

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
      });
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

  private handleWsOpen(ws: ServerWebSocket<WsClientData>): void {
    this.wsClients.add(ws);
    this.subscribeWsClient(ws);
    this.safeWsSend(ws, {
      type: "connected",
      clientId: ws.data.clientId,
      sessionId: ws.data.sessionId ?? null,
    });
  }

  private subscribeWsClient(ws: ServerWebSocket<WsClientData>): void {
    ws.data.unsubscribe?.();
    const filter = ws.data.sessionId
      ? { type: "*" as const, sessionId: ws.data.sessionId }
      : { type: "*" as const };
    ws.data.unsubscribe = this.eventBus.subscribe(filter, (event) => {
      this.safeWsSend(ws, { type: "event", event });
    });
  }

  private async handleWsMessage(
    ws: ServerWebSocket<WsClientData>,
    raw: string | Buffer,
  ): Promise<void> {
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
        this.subscribeWsClient(ws);
        this.safeWsSend(ws, {
          type: "subscribed",
          sessionId: ws.data.sessionId ?? null,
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
    ws.data.unsubscribe?.();
    ws.data.unsubscribe = undefined;
    this.wsClients.delete(ws);
  }

  private createSessionRecord(input: CreateSessionInput): SessionRecord {
    if (this.store) {
      return this.store.createSession(input);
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

  private getSessionRecord(id: SessionId): SessionRecord | null {
    if (this.store) {
      return this.store.getSession(id);
    }
    const rec = this.memorySessions.get(id);
    return rec ? { ...rec } : null;
  }

  private listSessionRecords(limit: number): SessionRecord[] {
    if (this.store) {
      return this.store.listSessions(limit);
    }
    return Array.from(this.memorySessions.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  private ensureSessionRecord(
    sessionId: SessionId,
    channel: ChannelSource,
    workspaceDir?: string,
  ): void {
    if (this.getSessionRecord(sessionId)) {
      return;
    }
    this.createSessionRecord({
      id: sessionId,
      channel,
      workspaceDir: workspaceDir ?? null,
    });
  }
}

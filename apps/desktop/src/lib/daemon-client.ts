import type {
  ApprovalMode,
  ChatMessageItem,
  CronJobRecord,
  DesktopCheckpointRecord,
  DesktopSessionRecord,
  DiffHunk,
  EffortLevel,
  GitStatusInfo,
  HarnessEvent,
  MarketplaceCatalogItem,
  MarketplaceRegistryRecord,
  McpServerSummary,
  PendingPermissionPrompt,
  PermissionDecision,
  PlanMode,
  PtySummary,
  RegisteredAgentSummary,
  RewindScope,
  SessionId,
  SkillSummary,
  SlashCommandEntry,
  SpaceSummary,
  TaskRecord,
  TurnView,
  WorkspaceInfo,
  WorkspaceSearchMatch,
  WorkspaceTreeNode,
  WorktreeDiffInfo,
} from "./types";

export const DEFAULT_LOCAL_DAEMON_URL = "http://127.0.0.1:18789";

export interface DaemonClientOptions {
  baseUrl?: string;
  token?: string;
  uiCapToken?: string;
  autoReconnect?: boolean;
}

export interface CreateSessionParams {
  id?: string;
  title?: string;
  channel?: string;
  workspaceDir?: string;
  metadata?: Record<string, unknown>;
}

export interface ResolveDiffHunkParams {
  sessionId: SessionId;
  path: string;
  hunkId: string;
  resolution: "accepted" | "rejected";
  comment?: string;
}

export interface InstallPluginParams {
  id: string;
  scope?: "user" | "project" | "local" | "managed";
  projectPath?: string;
  userConfig?: Record<string, string | number | boolean>;
}

export interface RewindCheckpointResult {
  ok: boolean;
  sessionId: SessionId;
  targetCheckpointId: string;
  scope: RewindScope;
  previousHeadEntryId: string | null;
  newHeadEntryId: string | null;
  restoredCommitHash: string | null;
  canRedo: boolean;
  reason?: string;
}

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "reconnecting"
  | "connected";

interface PendingWsFrame {
  matcher: (frame: Record<string, unknown>) => boolean;
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface RoomAwarenessEntry {
  actorId: string;
  actorType?: "human" | "agent";
  userId?: string;
  spaceRole?: string;
  cursor?: Record<string, unknown>;
  selection?: Record<string, unknown>;
  status?: string;
  updatedAt?: number;
}

export interface RoomApprovalRecord {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  requestedByActorId: string;
  status: "pending" | "allowed" | "denied";
  resolvedByActorId?: string;
  createdAt: number;
  resolvedAt?: number;
}

export type RoomWsEvent =
  | {
      type: "room.joined";
      spaceId: string;
      snapshot: number[];
      awareness: RoomAwarenessEntry[];
      approvals: RoomApprovalRecord[];
    }
  | {
      type: "room.yjs_updated";
      spaceId: string;
      actorId: string;
      update: number[];
    }
  | {
      type: "room.awareness_updated";
      spaceId: string;
      entry: RoomAwarenessEntry;
    }
  | {
      type: "room.approval_enqueued";
      spaceId: string;
      approvalId: string;
      approval: RoomApprovalRecord;
    }
  | {
      type: "room.approval_resolved";
      spaceId: string;
      approval: RoomApprovalRecord;
    };

export interface WorkspaceSearchResult {
  kind: "files" | "symbols";
  files: string[];
  symbols: Array<{ name: string; kind: string; path: string; line: number }>;
  totalMatched: number;
  truncated: boolean;
}

const RECONNECT_BACKOFF_MS = [250, 1000, 2000, 5000] as const;

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return DEFAULT_LOCAL_DAEMON_URL;
  return trimmed.replace(/\/+$/, "");
}

export function toWsUrl(
  baseUrl: string,
  sessionId?: string,
  _token?: string,
  options: { sinceSeq?: number; lastEventId?: number } = {},
): string {
  const wsBase = baseUrl.startsWith("https://")
    ? `wss://${baseUrl.slice("https://".length)}`
    : baseUrl.startsWith("http://")
      ? `ws://${baseUrl.slice("http://".length)}`
      : baseUrl;
  const params = new URLSearchParams();
  if (sessionId) {
    params.set("sessionId", sessionId);
  }
  if (typeof options.sinceSeq === "number" && options.sinceSeq > 0) {
    params.set("sinceSeq", String(options.sinceSeq));
  }
  if (typeof options.lastEventId === "number" && options.lastEventId > 0) {
    params.set("lastEventId", String(options.lastEventId));
  }
  const qs = params.toString();
  return qs ? `${wsBase}/ws?${qs}` : `${wsBase}/ws`;
}

/**
 * Single-transport auto-reconnecting daemon client connecting over one persistent
 * multiplexed WebSocket (with `?sinceSeq=` replay cursors & `X-Harness-UI-Cap`
 * capability auth) plus HTTP RPC for mutations and hydration.
 */
export class DaemonClient {
  private baseUrl: string;
  private token?: string;
  private uiCapToken?: string;
  private autoReconnect: boolean;
  private activeSessionId?: SessionId;
  private ws: WebSocket | null = null;
  private state: ConnectionState = "disconnected";
  private manualDisconnect = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastEventId = 0;
  private readonly sessionLastSeq = new Map<SessionId, number>();

  private readonly eventListeners = new Set<(event: HarnessEvent) => void>();
  private readonly roomListeners = new Set<(event: RoomWsEvent) => void>();
  private readonly permissionListeners = new Set<
    (prompt: PendingPermissionPrompt) => void
  >();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private readonly pendingFrames = new Set<PendingWsFrame>();

  constructor(options: DaemonClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_LOCAL_DAEMON_URL);
    this.token = options.token;
    this.uiCapToken = options.uiCapToken;
    this.autoReconnect = options.autoReconnect ?? true;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getToken(): string | undefined {
    return this.token;
  }

  getUiCapToken(): string | undefined {
    return this.uiCapToken;
  }

  getLastSeq(sessionId: SessionId): number {
    return this.sessionLastSeq.get(sessionId) ?? 0;
  }

  getWsProtocols(): string[] | undefined {
    const trimmed = this.token?.trim();
    if (!trimmed) return undefined;
    return ["harness-v1", `bearer.${trimmed}`];
  }

  getPtyWsUrl(cols = 80, rows = 24, cwd?: string, ptyId?: string): string {
    const wsBase = this.baseUrl.startsWith("https://")
      ? `wss://${this.baseUrl.slice("https://".length)}`
      : this.baseUrl.startsWith("http://")
        ? `ws://${this.baseUrl.slice("http://".length)}`
        : this.baseUrl;
    const params = new URLSearchParams();
    if (ptyId && ptyId.trim().length > 0) {
      params.set("id", ptyId.trim());
    }
    params.set("cols", String(Math.max(10, Math.floor(cols))));
    params.set("rows", String(Math.max(4, Math.floor(rows))));
    if (cwd && cwd.trim().length > 0) {
      params.set("cwd", cwd.trim());
    }
    return `${wsBase}/ws/pty?${params.toString()}`;
  }

  setTarget(baseUrl: string, token?: string, uiCapToken?: string): void {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    if (token !== undefined) {
      this.token = token;
    }
    if (uiCapToken !== undefined) {
      this.uiCapToken = uiCapToken;
    }
  }

  getConnectionState(): ConnectionState {
    return this.state;
  }

  onEvent(listener: (event: HarnessEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onRoomEvent(listener: (event: RoomWsEvent) => void): () => void {
    this.roomListeners.add(listener);
    return () => {
      this.roomListeners.delete(listener);
    };
  }

  onPermissionRequest(
    listener: (prompt: PendingPermissionPrompt) => void,
  ): () => void {
    this.permissionListeners.add(listener);
    return () => {
      this.permissionListeners.delete(listener);
    };
  }

  onConnectionChange(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private emitEvent(ev: HarnessEvent): void {
    if (ev.sessionId && typeof ev.seq === "number" && ev.seq > 0) {
      const prev = this.sessionLastSeq.get(ev.sessionId) ?? 0;
      if (ev.seq <= prev) {
        return;
      }
      this.sessionLastSeq.set(ev.sessionId, ev.seq);
    }
    for (const listener of this.eventListeners) {
      listener(ev);
    }
  }

  private emitPermissionPrompt(prompt: PendingPermissionPrompt): void {
    for (const listener of this.permissionListeners) {
      listener(prompt);
    }
  }

  /** Connects the single persistent multiplexed WebSocket transport. */
  async connect(sessionId?: SessionId): Promise<void> {
    this.disconnect();
    this.manualDisconnect = false;
    this.reconnectAttempt = 0;
    this.activeSessionId = sessionId;
    this.setState("connecting");
    await this.openWebSocket(sessionId);
  }

  private async openWebSocket(sessionId?: SessionId): Promise<void> {
    const sinceSeq = sessionId ? this.sessionLastSeq.get(sessionId) ?? 0 : 0;
    const wsUrl = toWsUrl(this.baseUrl, sessionId, undefined, {
      sinceSeq: sinceSeq > 0 ? sinceSeq : undefined,
      lastEventId: this.lastEventId > 0 ? this.lastEventId : undefined,
    });
    const protocols = this.getWsProtocols();

    await new Promise<void>((resolve, reject) => {
      const ws = protocols ? new WebSocket(wsUrl, protocols) : new WebSocket(wsUrl);
      this.ws = ws;
      let settled = false;

      ws.onopen = () => {
        if (!settled) {
          settled = true;
          this.reconnectAttempt = 0;
          this.setState("connected");
          resolve();
        }
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          this.setState("disconnected");
          reject(new Error(`Failed to connect WebSocket to ${wsUrl}`));
        }
      };

      ws.onclose = () => {
        if (this.ws === ws) {
          this.ws = null;
          this.rejectPendingFrames("WebSocket closed");
          if (!this.manualDisconnect && this.autoReconnect) {
            this.scheduleReconnect();
          } else {
            this.setState("disconnected");
          }
        }
      };

      ws.onmessage = (msg) => {
        this.handleWsFrame(String(msg.data));
      };
    });
  }

  private scheduleReconnect(): void {
    if (this.manualDisconnect || this.reconnectTimer) return;
    this.setState("reconnecting");
    const baseDelay =
      RECONNECT_BACKOFF_MS[
        Math.min(this.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)
      ]!;
    const jitter = Math.round(baseDelay * (0.15 * Math.random()));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualDisconnect) return;
      void this.openWebSocket(this.activeSessionId).catch(() => {
        if (!this.manualDisconnect && this.autoReconnect) {
          this.scheduleReconnect();
        }
      });
    }, baseDelay + jitter);
  }

  disconnect(): void {
    this.manualDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore already-closed WebSocket
      }
      this.ws = null;
    }
    this.rejectPendingFrames("Client disconnected");
    this.setState("disconnected");
  }

  /**
   * Switch subscription cleanly on the existing persistent WebSocket without
   * dropping background session listeners when `sessionId === undefined` (all sessions).
   */
  subscribeSession(sessionId?: SessionId): void {
    this.activeSessionId = sessionId;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const sinceSeq = sessionId ? this.sessionLastSeq.get(sessionId) ?? 0 : 0;
      this.ws.send(
        JSON.stringify({
          type: "subscribe",
          sessionId: sessionId ?? null,
          ...(sinceSeq > 0 ? { sinceSeq } : {}),
        }),
      );
    }
  }

  private handleWsFrame(raw: string): void {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    for (const pending of Array.from(this.pendingFrames)) {
      if (pending.matcher(frame)) {
        clearTimeout(pending.timer);
        this.pendingFrames.delete(pending);
        pending.resolve(frame);
      }
    }

    // Handle live & replayed Turn Items v2 / legacy HarnessEvent frames directly over WS
    if (
      frame.type === "event" &&
      frame.event &&
      typeof frame.event === "object"
    ) {
      if (typeof frame.eventId === "number" && frame.eventId > this.lastEventId) {
        this.lastEventId = frame.eventId;
      }
      const ev = frame.event as HarnessEvent;
      if (ev && typeof ev.type === "string") {
        this.emitEvent(ev);
      }
      return;
    }

    if (
      frame.type === "room.joined" ||
      frame.type === "room.yjs_updated" ||
      frame.type === "room.awareness_updated" ||
      frame.type === "room.approval_enqueued" ||
      frame.type === "room.approval_resolved"
    ) {
      for (const listener of this.roomListeners) {
        listener(frame as unknown as RoomWsEvent);
      }
      return;
    }

    if (frame.type === "permission.request" && typeof frame.requestId === "string") {
      this.emitPermissionPrompt({
        requestId: frame.requestId,
        sessionId:
          typeof frame.sessionId === "string"
            ? frame.sessionId
            : this.activeSessionId ?? "default",
        turnId: typeof frame.turnId === "string" ? frame.turnId : "unknown",
        toolCallId:
          typeof frame.toolCallId === "string" ? frame.toolCallId : undefined,
        toolName:
          typeof frame.toolName === "string" ? frame.toolName : "unknown",
        args:
          frame.args && typeof frame.args === "object" && !Array.isArray(frame.args)
            ? (frame.args as Record<string, unknown>)
            : {},
        reason: typeof frame.reason === "string" ? frame.reason : undefined,
      });
    }
  }

  private rejectPendingFrames(reason: string): void {
    for (const pending of Array.from(this.pendingFrames)) {
      clearTimeout(pending.timer);
      this.pendingFrames.delete(pending);
      pending.reject(new Error(reason));
    }
  }

  private sendWsAndAwait(
    payload: Record<string, unknown>,
    matcher: (frame: Record<string, unknown>) => boolean,
    timeoutMs = 5000,
  ): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("WebSocket is not connected"));
    }
    const rpcId =
      typeof payload.rpcId === "string" && payload.rpcId
        ? payload.rpcId
        : typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `rpc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const outbound = { ...payload, rpcId };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingFrames.delete(entry);
        reject(
          new Error(
            `Timed out waiting for WebSocket response (${String(payload.type)})`,
          ),
        );
      }, timeoutMs);
      const entry: PendingWsFrame = {
        matcher: (frame) => {
          if (typeof frame.rpcId === "string" && frame.rpcId !== rpcId) {
            return false;
          }
          if (frame.type === "error") {
            return frame.rpcId === rpcId;
          }
          if (frame.rpcId === rpcId) {
            return matcher(frame);
          }
          return frame.rpcId === undefined && matcher(frame);
        },
        resolve: (frame) => {
          if (frame.type === "error") {
            reject(new Error(String(frame.message ?? "WebSocket error")));
          } else {
            resolve(frame);
          }
        },
        reject,
        timer,
      };
      this.pendingFrames.add(entry);
      this.ws!.send(JSON.stringify(outbound));
    });
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    if (this.uiCapToken) {
      headers["x-harness-ui-cap"] = this.uiCapToken;
    }
    return headers;
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: this.buildHeaders({
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      }),
    });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    if (text) {
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {
        data = { raw: text };
      }
    }
    if (!res.ok) {
      const err = new Error(
        typeof data.error === "string"
          ? data.error
          : `Request ${path} failed with HTTP ${res.status}`,
      ) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return data as T;
  }

  async checkHealth(): Promise<{
    ok: boolean;
    hostname: string;
    port: number;
    capabilities?: { cloudSpaces?: boolean; ptyHost?: boolean };
  }> {
    return this.requestJson("/health");
  }

  async listSessions(limit = 50): Promise<DesktopSessionRecord[]> {
    const data = await this.requestJson<{ sessions: DesktopSessionRecord[] }>(
      `/api/sessions?limit=${limit}`,
    );
    return data.sessions ?? [];
  }

  async createSession(
    input: CreateSessionParams = {},
  ): Promise<DesktopSessionRecord> {
    const data = await this.requestJson<{ session: DesktopSessionRecord }>(
      "/api/sessions",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return data.session;
  }

  async deleteSession(
    sessionId: SessionId,
  ): Promise<{ ok: boolean; deleted: boolean }> {
    return this.requestJson<{ ok: boolean; deleted: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" },
    );
  }

  async submitTurn(
    sessionId: SessionId,
    input: string,
    options: {
      mode?: "steer" | "followUp" | "collect";
      workspaceDir?: string;
      autoCheckpoints?: boolean;
    } = {},
  ): Promise<unknown> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/turns`,
      {
        method: "POST",
        body: JSON.stringify({
          input,
          channel: "web",
          mode: options.mode ?? "followUp",
          ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
          ...(options.autoCheckpoints !== undefined
            ? { autoCheckpoints: options.autoCheckpoints }
            : {}),
        }),
      },
    );
  }

  /**
   * Fetch hydrated Turn Items v2 `TurnView[]` with graceful fallback when an older
   * gateway returns 404/405 for `GET /api/sessions/:id/turns`.
   */
  async getSessionTurns(
    sessionId: SessionId,
  ): Promise<{ turns: TurnView[] | null; lastSeq?: number }> {
    try {
      const data = await this.requestJson<{
        turns?: TurnView[];
        lastSeq?: number;
      }>(`/api/sessions/${encodeURIComponent(sessionId)}/turns`);
      if (Array.isArray(data.turns)) {
        if (typeof data.lastSeq === "number" && data.lastSeq > 0) {
          this.sessionLastSeq.set(sessionId, data.lastSeq);
        }
        return { turns: data.turns, lastSeq: data.lastSeq };
      }
      return { turns: null };
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 404 || status === 405) {
        return { turns: null };
      }
      return { turns: null };
    }
  }

  async getModeState(): Promise<{
    ok: boolean;
    mode: ApprovalMode;
    sandboxActive?: boolean;
  }> {
    return this.requestJson("/api/mode");
  }

  async setMode(
    sessionId: SessionId,
    mode: ApprovalMode,
    reason?: string,
  ): Promise<{ ok: boolean; mode: ApprovalMode }> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const frame = await this.sendWsAndAwait(
        { type: "mode.set", sessionId, mode, ...(reason ? { reason } : {}) },
        (f) => f.type === "mode.result",
      );
      return { ok: true, mode: frame.mode as ApprovalMode };
    }
    return this.requestJson("/api/mode", {
      method: "POST",
      body: JSON.stringify({ sessionId, mode, ...(reason ? { reason } : {}) }),
    });
  }

  async getModelState(): Promise<{
    ok: boolean;
    modelId: string;
    effort?: EffortLevel;
    planMode?: PlanMode;
    models: Array<{
      id: string;
      provider: string;
      modelName: string;
      contextWindow?: number;
    }>;
  }> {
    return this.requestJson("/api/model");
  }

  async getSessionMessages(sessionId: SessionId): Promise<ChatMessageItem[]> {
    const data = await this.requestJson<{ messages: ChatMessageItem[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    );
    return data.messages ?? [];
  }

  async cancelTurn(
    sessionId: SessionId,
    reason?: string,
  ): Promise<{ ok: boolean; cancelled: boolean }> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify(reason ? { reason } : {}),
      },
    );
  }

  async compactSession(sessionId: SessionId): Promise<{
    ok: boolean;
    compacted: boolean;
    tier: string;
    tokensBefore: number;
    tokensAfter: number;
  }> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/compact`,
      { method: "POST" },
    );
  }

  async setEffort(
    effort: EffortLevel,
    sessionId?: SessionId,
  ): Promise<{ ok: boolean; effort: EffortLevel }> {
    return this.requestJson("/api/effort", {
      method: "POST",
      body: JSON.stringify({ effort, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  async setPlanMode(
    mode: PlanMode,
    sessionId?: SessionId,
  ): Promise<{ ok: boolean; mode: PlanMode }> {
    return this.requestJson("/api/plan-mode", {
      method: "POST",
      body: JSON.stringify({ mode, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  async applyDiffResolution(params: {
    sessionId?: SessionId;
    path: string;
    before: string;
    hunks: readonly DiffHunk[];
    hunkId?: string;
    resolution?: "accepted" | "rejected";
    comment?: string;
  }): Promise<{ ok: boolean; content: string }> {
    return this.requestJson("/api/diff/apply-resolution", {
      method: "POST",
      body: JSON.stringify(params),
    });
  }

  async getWorktreeDiff(sessionId: SessionId): Promise<WorktreeDiffInfo> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/worktree/diff`,
    );
  }

  async mergeWorktree(
    sessionId: SessionId,
    mergeMessage?: string,
  ): Promise<{
    ok: boolean;
    merged: boolean;
    conflict: boolean;
    branchName: string;
    commitHash?: string;
    conflictedFiles?: string[];
    error?: string;
  }> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/worktree/merge`,
      {
        method: "POST",
        body: JSON.stringify(mergeMessage ? { mergeMessage } : {}),
      },
    );
  }

  async deleteWorktree(
    sessionId: SessionId,
  ): Promise<{ ok: boolean; removed: boolean }> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/worktree`,
      { method: "DELETE" },
    );
  }

  async setModel(
    sessionId: SessionId,
    modelId: string,
  ): Promise<{ ok: boolean; modelId: string }> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const frame = await this.sendWsAndAwait(
        { type: "model.set", sessionId, modelId },
        (f) => f.type === "model.result",
      );
      return { ok: true, modelId: String(frame.modelId) };
    }
    return this.requestJson("/api/model", {
      method: "POST",
      body: JSON.stringify({ sessionId, modelId }),
    });
  }

  async listCheckpoints(
    sessionId: SessionId,
  ): Promise<DesktopCheckpointRecord[]> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const frame = await this.sendWsAndAwait(
        { type: "checkpoint.list", sessionId },
        (f) => f.type === "checkpoint.list.result",
      );
      return (frame.checkpoints as DesktopCheckpointRecord[]) ?? [];
    }
    const data = await this.requestJson<{
      checkpoints: DesktopCheckpointRecord[];
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`);
    return data.checkpoints ?? [];
  }

  async rewindCheckpoint(
    sessionId: SessionId,
    checkpointId: string,
    scope: RewindScope = "both",
  ): Promise<RewindCheckpointResult> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const frame = await this.sendWsAndAwait(
        { type: "checkpoint.rewind", sessionId, checkpointId, scope },
        (f) => f.type === "checkpoint.rewind.result",
      );
      return frame.result as RewindCheckpointResult;
    }
    const data = await this.requestJson<{ result: RewindCheckpointResult }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/rewind`,
      {
        method: "POST",
        body: JSON.stringify({ checkpointId, scope }),
      },
    );
    return data.result;
  }

  async redoCheckpoint(
    sessionId: SessionId,
    scope: RewindScope = "both",
  ): Promise<RewindCheckpointResult> {
    const data = await this.requestJson<
      RewindCheckpointResult & { result?: RewindCheckpointResult }
    >(`/api/sessions/${encodeURIComponent(sessionId)}/redo`, {
      method: "POST",
      body: JSON.stringify({ scope }),
    });
    return data.result ?? data;
  }

  async forkCheckpoint(
    sessionId: SessionId,
    checkpointId?: string,
    title?: string,
  ): Promise<{ session: DesktopSessionRecord; checkpoint?: DesktopCheckpointRecord }> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
      {
        method: "POST",
        body: JSON.stringify({
          ...(checkpointId ? { checkpointId } : {}),
          ...(title ? { title } : {}),
        }),
      },
    );
  }

  async resolveDiffHunk(params: ResolveDiffHunkParams): Promise<void> {
    await this.sendWsAndAwait(
      {
        type: "diff.hunk_resolve",
        sessionId: params.sessionId,
        path: params.path,
        hunkId: params.hunkId,
        resolution: params.resolution,
        ...(params.comment !== undefined ? { comment: params.comment } : {}),
      },
      (f) =>
        f.type === "diff.hunk_resolved.ack" &&
        f.path === params.path &&
        f.hunkId === params.hunkId,
    );
  }

  async installPlugin(
    params: InstallPluginParams,
  ): Promise<{ ok: boolean; id: string; scope: string; report: unknown }> {
    return this.requestJson("/api/marketplace/install", {
      method: "POST",
      body: JSON.stringify(params),
    });
  }

  async respondPermission(
    requestId: string,
    decision: PermissionDecision,
    scope?: string,
  ): Promise<boolean> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const frame = await this.sendWsAndAwait(
        {
          type: "permission.response",
          requestId,
          decision,
          ...(scope ? { scope } : {}),
        },
        (f) => f.type === "permission.ack" && f.requestId === requestId,
      );
      return Boolean(frame.resolved);
    }
    const data = await this.requestJson<{ ok?: boolean; resolved?: boolean }>(
      `/api/permissions/${encodeURIComponent(requestId)}`,
      {
        method: "POST",
        body: JSON.stringify({ decision, ...(scope ? { scope } : {}) }),
      },
    );
    return Boolean(data.resolved ?? data.ok);
  }

  async sendCanvasRpc(
    canvasId: string,
    rpcFrame: Record<string, unknown>,
  ): Promise<unknown> {
    const frame = await this.sendWsAndAwait(
      { type: "canvas.rpc", canvasId, frame: rpcFrame },
      (f) => {
        if (f.type !== "canvas.rpc_result" || f.canvasId !== canvasId) {
          return false;
        }
        const rpcId = rpcFrame.id;
        if (rpcId === undefined) return true;
        const resp = f.response as Record<string, unknown> | null | undefined;
        return !resp || resp.id === undefined || resp.id === rpcId;
      },
    );
    return frame.response;
  }

  /* ----- Persistent PtyHost & Background Tasks API (E06/E07) ----- */

  async listPtys(): Promise<PtySummary[]> {
    try {
      const data = await this.requestJson<{
        ptys?: Array<PtySummary & { id?: string }>;
        sessions?: Array<PtySummary & { id?: string }>;
      }>("/api/pty");
      const rawList = data.sessions ?? data.ptys ?? [];
      return rawList.map((item) => ({
        ...item,
        ptyId: item.ptyId ?? item.id ?? "",
      }));
    } catch {
      return [];
    }
  }

  async createPty(opts: {
    sessionId?: SessionId;
    cwd?: string;
    cols?: number;
    rows?: number;
    attachTaskId?: string;
  } = {}): Promise<PtySummary | null> {
    try {
      const data = await this.requestJson<
        PtySummary & {
          id?: string;
          pty?: PtySummary & { id?: string };
          session?: PtySummary & { id?: string };
        }
      >("/api/pty", {
        method: "POST",
        body: JSON.stringify(opts),
      });
      const item = data.session ?? data.pty ?? data;
      const ptyId = item.ptyId ?? item.id;
      return ptyId ? { ...item, ptyId } : null;
    } catch {
      return null;
    }
  }

  async restartPty(ptyId: string): Promise<boolean> {
    try {
      const data = await this.requestJson<{ ok?: boolean }>(
        `/api/pty/${encodeURIComponent(ptyId)}/restart`,
        { method: "POST" },
      );
      return Boolean(data.ok);
    } catch {
      return false;
    }
  }

  async deletePty(ptyId: string): Promise<boolean> {
    try {
      const data = await this.requestJson<{ ok?: boolean }>(
        `/api/pty/${encodeURIComponent(ptyId)}`,
        { method: "DELETE" },
      );
      return Boolean(data.ok);
    } catch {
      return false;
    }
  }

  async listTasks(sessionId?: SessionId): Promise<TaskRecord[]> {
    try {
      const qs = sessionId
        ? `?${new URLSearchParams({ sessionId }).toString()}`
        : "";
      const data = await this.requestJson<{ tasks?: TaskRecord[] }>(
        `/api/tasks${qs}`,
      );
      return data.tasks ?? [];
    } catch {
      return [];
    }
  }

  async backgroundTask(taskId: string): Promise<boolean> {
    try {
      const data = await this.requestJson<{ ok?: boolean }>(
        `/api/tasks/${encodeURIComponent(taskId)}/background`,
        { method: "POST" },
      );
      return Boolean(data.ok);
    } catch {
      return false;
    }
  }

  async stopTask(taskId: string): Promise<boolean> {
    try {
      const data = await this.requestJson<{ ok?: boolean }>(
        `/api/tasks/${encodeURIComponent(taskId)}/stop`,
        { method: "POST" },
      );
      return Boolean(data.ok);
    } catch {
      return false;
    }
  }

  async getTaskOutput(taskId: string): Promise<{ output: string; truncated?: boolean }> {
    try {
      const data = await this.requestJson<{ output?: string; truncated?: boolean }>(
        `/api/tasks/${encodeURIComponent(taskId)}/output`,
      );
      return { output: data.output ?? "", truncated: data.truncated };
    } catch {
      return { output: "" };
    }
  }

  async execUserCommand(
    sessionId: SessionId,
    command: string,
  ): Promise<{
    ok: boolean;
    output?: string;
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    durationMs?: number;
    cwd?: string;
  }> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/exec-user`,
      {
        method: "POST",
        body: JSON.stringify({ command }),
      },
    );
  }

  async listCommands(): Promise<SlashCommandEntry[]> {
    try {
      const data = await this.requestJson<{ commands?: SlashCommandEntry[] }>(
        "/api/commands",
      );
      return data.commands ?? [];
    } catch {
      return [];
    }
  }

  async searchWorkspace(
    query: string,
    limit = 40,
    kind: "files" | "symbols" = "files",
    sessionId?: SessionId,
  ): Promise<WorkspaceSearchResult> {
    try {
      const qs = new URLSearchParams({
        q: query,
        limit: String(limit),
        kind,
        ...(sessionId ? { sessionId } : {}),
      });
      const data = await this.requestJson<{
        kind?: "files" | "symbols";
        files?: string[];
        symbols?: Array<{ name: string; kind: string; path: string; line: number }>;
        matches?: WorkspaceSearchMatch[];
        totalMatched?: number;
        truncated?: boolean;
      }>(`/api/workspace/search?${qs.toString()}`);
      const files = Array.isArray(data.files)
        ? data.files
        : Array.isArray(data.matches)
          ? data.matches.map((m) => m.path)
          : [];
      const symbols = Array.isArray(data.symbols) ? data.symbols : [];
      return {
        kind: data.kind ?? kind,
        files,
        symbols,
        totalMatched:
          data.totalMatched ?? (kind === "symbols" ? symbols.length : files.length),
        truncated: Boolean(data.truncated),
      };
    } catch {
      return {
        kind,
        files: [],
        symbols: [],
        totalMatched: 0,
        truncated: false,
      };
    }
  }

  async testProviderConnection(payload: {
    provider: string;
    apiKey?: string;
    baseUrl?: string;
  }): Promise<{ ok: boolean; message?: string; models?: string[] }> {
    try {
      return await this.requestJson("/api/models/test", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async updateOllamaHost(host: string): Promise<{ ok: boolean; models?: unknown[] }> {
    return this.requestJson("/api/models/ollama-host", {
      method: "POST",
      body: JSON.stringify({ host }),
    });
  }

  async reloadSecrets(
    env: Record<string, string>,
  ): Promise<{ ok: boolean; reloaded?: boolean }> {
    return this.requestJson("/api/secrets/reload", {
      method: "POST",
      body: JSON.stringify({ env }),
    });
  }

  async updateDaemonSettings(
    patch: Record<string, unknown>,
  ): Promise<{ ok: boolean }> {
    try {
      return await this.requestJson("/api/settings", {
        method: "POST",
        body: JSON.stringify(patch),
      });
    } catch {
      return { ok: false };
    }
  }

  /* ----- Workspace, Filesystem & Git ----- */

  async getWorkspace(): Promise<WorkspaceInfo> {
    const data = await this.requestJson<{
      ok: boolean;
      workspaceDir: string;
      git: GitStatusInfo;
    }>("/api/workspace");
    return { workspaceDir: data.workspaceDir, git: data.git };
  }

  async setWorkspace(workspaceDir: string): Promise<WorkspaceInfo> {
    const data = await this.requestJson<{
      ok: boolean;
      workspaceDir: string;
      git: GitStatusInfo;
    }>("/api/workspace", {
      method: "POST",
      body: JSON.stringify({ workspaceDir }),
    });
    return { workspaceDir: data.workspaceDir, git: data.git };
  }

  async listFsTree(relPath = ".", depth = 3): Promise<WorkspaceTreeNode[]> {
    const qs = new URLSearchParams({
      path: relPath,
      depth: String(depth),
    });
    const data = await this.requestJson<{ nodes: WorkspaceTreeNode[] }>(
      `/api/fs/tree?${qs.toString()}`,
    );
    return data.nodes ?? [];
  }

  async readFsFile(
    relPath: string,
    sessionId?: SessionId,
  ): Promise<{
    path: string;
    content: string;
    size: number;
    mtimeMs: number;
    language: string;
    binary: boolean;
  }> {
    const qs = new URLSearchParams({ path: relPath });
    if (sessionId) qs.set("sessionId", sessionId);
    const data = await this.requestJson<{
      file: {
        path: string;
        content: string;
        size: number;
        mtimeMs: number;
        language: string;
        binary: boolean;
      };
    }>(`/api/fs/read?${qs.toString()}`);
    return data.file;
  }

  async writeFsFile(
    relPath: string,
    content: string,
    sessionId?: SessionId,
  ): Promise<{ path: string; size: number; mtimeMs: number }> {
    const data = await this.requestJson<{
      file: { path: string; size: number; mtimeMs: number };
    }>("/api/fs/write", {
      method: "POST",
      body: JSON.stringify({
        path: relPath,
        content,
        ...(sessionId ? { sessionId } : {}),
      }),
    });
    return data.file;
  }

  async getGitStatus(): Promise<GitStatusInfo> {
    const data = await this.requestJson<GitStatusInfo & { ok: boolean }>(
      "/api/git/status",
    );
    return {
      isGitRepo: Boolean(data.isGitRepo),
      branch: data.branch ?? null,
      ahead: data.ahead ?? 0,
      behind: data.behind ?? 0,
      files: data.files ?? [],
    };
  }

  async getGitDiff(relPath?: string): Promise<{
    path: string | null;
    unifiedDiff: string;
    before: string;
    after: string;
  }> {
    const qs = relPath ? `?${new URLSearchParams({ path: relPath }).toString()}` : "";
    return this.requestJson(`/api/git/diff${qs}`);
  }

  /* ----- Marketplace, Agents, Skills, MCP, Spaces, Cron ----- */

  async listMarketplaceCatalog(query?: string): Promise<MarketplaceCatalogItem[]> {
    const qs = query ? `?${new URLSearchParams({ q: query }).toString()}` : "";
    const data = await this.requestJson<{
      results?: MarketplaceCatalogItem[];
      catalog?: MarketplaceCatalogItem[];
    }>(`/api/marketplace/catalog${qs}`);
    return data.results ?? data.catalog ?? [];
  }

  async listRegistries(): Promise<MarketplaceRegistryRecord[]> {
    const data = await this.requestJson<{
      marketplaces?: MarketplaceRegistryRecord[];
    }>("/api/marketplace/registries");
    return data.marketplaces ?? [];
  }

  async addRegistry(
    name: string,
    source: Record<string, unknown>,
    scope: "user" | "project" | "local" = "user",
  ): Promise<unknown> {
    return this.requestJson("/api/marketplace/registries", {
      method: "POST",
      body: JSON.stringify({ name, source, scope }),
    });
  }

  async removePlugin(
    id: string,
    scope: "user" | "project" | "local" = "user",
  ): Promise<unknown> {
    return this.requestJson("/api/marketplace/remove", {
      method: "POST",
      body: JSON.stringify({ id, scope }),
    });
  }

  async listAgents(): Promise<RegisteredAgentSummary[]> {
    const data = await this.requestJson<{ agents: RegisteredAgentSummary[] }>(
      "/api/agents",
    );
    return data.agents ?? [];
  }

  async listSkills(): Promise<SkillSummary[]> {
    const data = await this.requestJson<{ skills: SkillSummary[] }>(
      "/api/skills",
    );
    return data.skills ?? [];
  }

  async listMcpServers(): Promise<McpServerSummary[]> {
    const data = await this.requestJson<{ servers: McpServerSummary[] }>(
      "/api/mcp",
    );
    return data.servers ?? [];
  }

  async addMcpServer(config: {
    name: string;
    transport: "stdio" | "sse" | "http" | "ws";
    command?: string;
    args?: string[];
    url?: string;
    cwd?: string;
    headers?: Record<string, string>;
  }): Promise<{ ok: boolean; name: string; tools: unknown[] }> {
    return this.requestJson("/api/mcp", {
      method: "POST",
      body: JSON.stringify(config),
    });
  }

  async removeMcpServer(name: string): Promise<{ ok: boolean; disconnected: boolean }> {
    return this.requestJson(`/api/mcp/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
  }

  /* ----- Multiplayer Room CRDT & Approvals (`V4-E09-S01`) ----- */

  async joinRoom(
    spaceId: string,
    actor?: { actorId?: string; actorType?: "human" | "agent"; userId?: string },
  ): Promise<{
    spaceId: string;
    snapshot: number[];
    awareness: RoomAwarenessEntry[];
    approvals: RoomApprovalRecord[];
  }> {
    const frame = await this.sendWsAndAwait(
      {
        type: "room.join",
        spaceId,
        ...(actor ? { actor } : {}),
      },
      (f) => f.type === "room.joined" && f.spaceId === spaceId,
    );
    return {
      spaceId: String(frame.spaceId ?? spaceId),
      snapshot: Array.isArray(frame.snapshot) ? (frame.snapshot as number[]) : [],
      awareness: Array.isArray(frame.awareness)
        ? (frame.awareness as RoomAwarenessEntry[])
        : [],
      approvals: Array.isArray(frame.approvals)
        ? (frame.approvals as RoomApprovalRecord[])
        : [],
    };
  }

  async sendRoomYjsUpdate(
    spaceId: string,
    update: number[] | string,
  ): Promise<{ applied: boolean; stateVector: number[] }> {
    const frame = await this.sendWsAndAwait(
      { type: "room.yjs_update", spaceId, update },
      (f) => f.type === "room.yjs_ack" && f.spaceId === spaceId,
    );
    return {
      applied: Boolean(frame.applied),
      stateVector: Array.isArray(frame.stateVector)
        ? (frame.stateVector as number[])
        : [],
    };
  }

  async sendRoomAwareness(
    spaceId: string,
    presence: Record<string, unknown>,
  ): Promise<RoomAwarenessEntry | null> {
    const frame = await this.sendWsAndAwait(
      { type: "room.awareness", spaceId, presence },
      (f) => f.type === "room.awareness_ack" && f.spaceId === spaceId,
    );
    return (frame.entry as RoomAwarenessEntry) ?? null;
  }

  async listRoomApprovals(spaceId: string): Promise<RoomApprovalRecord[]> {
    const frame = await this.sendWsAndAwait(
      { type: "room.list_approvals", spaceId },
      (f) => f.type === "room.approvals" && f.spaceId === spaceId,
    );
    return Array.isArray(frame.approvals)
      ? (frame.approvals as RoomApprovalRecord[])
      : [];
  }

  async resolveRoomApproval(
    spaceId: string,
    approvalId: string,
    decision: "allow" | "deny",
  ): Promise<RoomApprovalRecord | null> {
    const frame = await this.sendWsAndAwait(
      { type: "room.approval_resolve", spaceId, approvalId, decision },
      (f) => f.type === "room.approval_resolved" && f.spaceId === spaceId,
    );
    return (frame.approval as RoomApprovalRecord) ?? null;
  }

  async listSpaces(): Promise<SpaceSummary[]> {
    const data = await this.requestJson<{ spaces: SpaceSummary[] }>("/api/spaces");
    return data.spaces ?? [];
  }

  async createSpace(input: {
    name: string;
    ownerId?: string;
    description?: string;
    repoUrl?: string;
  }): Promise<SpaceSummary> {
    const data = await this.requestJson<{ space: SpaceSummary }>("/api/spaces", {
      method: "POST",
      body: JSON.stringify({
        name: input.name,
        ownerId: input.ownerId ?? "desktop-user",
        ...(input.description ? { description: input.description } : {}),
        ...(input.repoUrl ? { repoUrl: input.repoUrl } : {}),
      }),
    });
    return data.space;
  }

  async deleteSpace(spaceId: string): Promise<boolean> {
    const data = await this.requestJson<{ ok: boolean }>(
      `/api/spaces/${encodeURIComponent(spaceId)}`,
      { method: "DELETE" },
    );
    return Boolean(data.ok);
  }

  async listCronJobs(): Promise<{
    configured: boolean;
    running: boolean;
    jobs: CronJobRecord[];
  }> {
    return this.requestJson("/api/cron");
  }

  async createCronJob(job: CronJobRecord): Promise<CronJobRecord> {
    const data = await this.requestJson<{ job: CronJobRecord }>("/api/cron", {
      method: "POST",
      body: JSON.stringify(job),
    });
    return data.job;
  }

  async deleteCronJob(id: string): Promise<boolean> {
    const data = await this.requestJson<{ ok: boolean }>(
      `/api/cron/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    return Boolean(data.ok);
  }

  async runCronJob(
    id: string,
  ): Promise<{ ok?: boolean; result?: { skipped?: boolean; reason?: string } }> {
    return this.requestJson(`/api/cron/${encodeURIComponent(id)}/run`, {
      method: "POST",
    });
  }
}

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
  RegisteredAgentSummary,
  RewindScope,
  SessionId,
  SkillSummary,
  SpaceSummary,
  WorkspaceInfo,
  WorkspaceTreeNode,
  WorktreeDiffInfo,
} from "./types";

export const DEFAULT_LOCAL_DAEMON_URL = "http://127.0.0.1:18789";

export interface DaemonClientOptions {
  baseUrl?: string;
  token?: string;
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

export type ConnectionState = "disconnected" | "connecting" | "connected";

interface PendingWsFrame {
  matcher: (frame: Record<string, unknown>) => boolean;
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return DEFAULT_LOCAL_DAEMON_URL;
  return trimmed.replace(/\/+$/, "");
}

export function toWsUrl(
  baseUrl: string,
  sessionId?: string,
  token?: string,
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
  if (token && token.trim().length > 0) {
    params.set("token", token.trim());
  }
  const qs = params.toString();
  return qs ? `${wsBase}/ws?${qs}` : `${wsBase}/ws`;
}

/**
 * Transport-agnostic daemon client connecting over HTTP + SSE + WebSocket to
 * either the local `harness-daemon` sidecar (`http://127.0.0.1:18789`) or a
 * remote Cloud Space endpoint (`https://...`).
 */
export class DaemonClient {
  private baseUrl: string;
  private token?: string;
  private activeSessionId?: SessionId;
  private ws: WebSocket | null = null;
  private sseAbort: AbortController | null = null;
  private eventSource: EventSource | null = null;
  private state: ConnectionState = "disconnected";

  private readonly eventListeners = new Set<(event: HarnessEvent) => void>();
  private readonly permissionListeners = new Set<
    (prompt: PendingPermissionPrompt) => void
  >();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private readonly pendingFrames = new Set<PendingWsFrame>();

  constructor(options: DaemonClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_LOCAL_DAEMON_URL);
    this.token = options.token;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getToken(): string | undefined {
    return this.token;
  }

  getPtyWsUrl(cols = 80, rows = 24, cwd?: string): string {
    const wsBase = this.baseUrl.startsWith("https://")
      ? `wss://${this.baseUrl.slice("https://".length)}`
      : this.baseUrl.startsWith("http://")
        ? `ws://${this.baseUrl.slice("http://".length)}`
        : this.baseUrl;
    const params = new URLSearchParams();
    params.set("cols", String(Math.max(10, Math.floor(cols))));
    params.set("rows", String(Math.max(4, Math.floor(rows))));
    if (cwd && cwd.trim().length > 0) {
      params.set("cwd", cwd.trim());
    }
    if (this.token && this.token.trim().length > 0) {
      params.set("token", this.token.trim());
    }
    return `${wsBase}/ws/pty?${params.toString()}`;
  }

  setTarget(baseUrl: string, token?: string): void {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    if (token !== undefined) {
      this.token = token;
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
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private emitEvent(ev: HarnessEvent): void {
    for (const listener of this.eventListeners) {
      listener(ev);
    }
  }

  private emitPermissionPrompt(prompt: PendingPermissionPrompt): void {
    for (const listener of this.permissionListeners) {
      listener(prompt);
    }
  }

  /** Connects both the WebSocket control channel and SSE event stream. */
  async connect(sessionId?: SessionId): Promise<void> {
    this.disconnect();
    this.activeSessionId = sessionId;
    this.setState("connecting");

    const wsUrl = toWsUrl(this.baseUrl, sessionId, this.token);
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      let settled = false;

      ws.onopen = () => {
        if (!settled) {
          settled = true;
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
          this.setState("disconnected");
        }
        this.rejectPendingFrames("WebSocket closed");
      };

      ws.onmessage = (msg) => {
        this.handleWsFrame(String(msg.data));
      };
    });

    await this.connectSse(sessionId);
  }

  private async connectSse(sessionId?: SessionId): Promise<void> {
    const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
    const sseUrl = `${this.baseUrl}/event${query}`;

    if (typeof EventSource !== "undefined" && !this.token) {
      const es = new EventSource(sseUrl);
      this.eventSource = es;
      const handleMsg = (msg: MessageEvent) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as HarnessEvent;
          if (parsed && typeof parsed.type === "string") {
            this.emitEvent(parsed);
          }
        } catch {
          // Ignore malformed SSE payload
        }
      };
      es.onmessage = handleMsg;
      for (const eventType of [
        "turn.started",
        "text.delta",
        "thinking.delta",
        "tool.call_started",
        "tool.call_completed",
        "permission.requested",
        "permission.resolved",
        "diff.proposed",
        "diff.hunk_resolved",
        "canvas.render",
        "canvas.update",
        "mode.changed",
        "model.changed",
        "checkpoint.created",
        "session.rewound",
        "subagent.spawned",
        "subagent.completed",
        "registry.updated",
        "plan.updated",
        "plan_mode.changed",
        "context.updated",
        "turn.completed",
        "turn.cancelled",
        "turn.failed",
        "error",
      ]) {
        es.addEventListener(eventType, handleMsg as EventListener);
      }
      return;
    }

    const controller = new AbortController();
    this.sseAbort = controller;
    const response = await fetch(sseUrl, {
      headers: this.buildHeaders(),
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`SSE stream failed with HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    void (async () => {
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLines = frame
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart());
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join("\n")) as HarnessEvent;
              if (parsed && typeof parsed.type === "string") {
                this.emitEvent(parsed);
              }
            } catch {
              // Ignore non-JSON SSE data
            }
          }
        }
      } catch {
        // Expected on abort/disconnect
      }
    })();
  }

  disconnect(): void {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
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

  subscribeSession(sessionId?: SessionId): void {
    this.activeSessionId = sessionId;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: "subscribe",
          sessionId: sessionId ?? null,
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

    if (frame.type === "permission.request" && typeof frame.requestId === "string") {
      this.emitPermissionPrompt({
        requestId: frame.requestId,
        sessionId:
          typeof frame.sessionId === "string"
            ? frame.sessionId
            : this.activeSessionId ?? "default",
        turnId: typeof frame.turnId === "string" ? frame.turnId : "unknown",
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
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingFrames.delete(entry);
        reject(new Error(`Timed out waiting for WebSocket response (${String(payload.type)})`));
      }, timeoutMs);
      const entry: PendingWsFrame = {
        matcher: (frame) => {
          if (frame.type === "error" && typeof frame.message === "string") {
            return true;
          }
          return matcher(frame);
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
      this.ws!.send(JSON.stringify(payload));
    });
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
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
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(
        typeof data.error === "string"
          ? data.error
          : `Request ${path} failed with HTTP ${res.status}`,
      );
    }
    return data as T;
  }

  async checkHealth(): Promise<{ ok: boolean; hostname: string; port: number }> {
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

  async submitTurn(
    sessionId: SessionId,
    input: string,
    options: { mode?: "steer" | "followUp" | "collect"; workspaceDir?: string } = {},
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
        }),
      },
    );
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

  async setEffort(effort: EffortLevel): Promise<{ ok: boolean; effort: EffortLevel }> {
    return this.requestJson("/api/effort", {
      method: "POST",
      body: JSON.stringify({ effort }),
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

  async deleteWorktree(sessionId: SessionId): Promise<{ ok: boolean; removed: boolean }> {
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
  ): Promise<boolean> {
    const frame = await this.sendWsAndAwait(
      { type: "permission.response", requestId, decision },
      (f) => f.type === "permission.ack" && f.requestId === requestId,
    );
    return Boolean(frame.resolved);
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

  async readFsFile(relPath: string): Promise<{
    path: string;
    content: string;
    size: number;
    mtimeMs: number;
    language: string;
    binary: boolean;
  }> {
    const qs = new URLSearchParams({ path: relPath });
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
  ): Promise<{ path: string; size: number; mtimeMs: number }> {
    const data = await this.requestJson<{
      file: { path: string; size: number; mtimeMs: number };
    }>("/api/fs/write", {
      method: "POST",
      body: JSON.stringify({ path: relPath, content }),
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

  async runCronJob(id: string): Promise<unknown> {
    return this.requestJson(`/api/cron/${encodeURIComponent(id)}/run`, {
      method: "POST",
    });
  }
}

import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AgentEngine,
  ApprovalMode,
  EventBus,
  HarnessEvent,
  LaneScheduler,
  MaybePromise,
  PermissionDecision,
  RewindScope,
  SessionId,
  SessionStoreLike,
  TokenUsage,
  TranscriptTreeLike,
  Unsubscribe,
} from "@harness/core";
import { hydrateTurnsFromJsonlEntries } from "@harness/gateway";
import type { CheckpointManagerLike } from "../cli/commands";
import { JSON_RPC_ERRORS, type JsonRpcId } from "../rpc/json-rpc-server";
import type { LazyLspManager, LspClient, LspDiagnostic } from "./lsp-client";

export interface AcpContentBlock {
  type: "text" | "resource" | "resource_link" | "image" | string;
  text?: string;
  uri?: string;
  resource?: { uri?: string; text?: string };
}

export interface AcpPromptContext {
  sessionId: SessionId;
  prompt: string;
  blocks: AcpContentBlock[];
  workspaceDir: string;
  abortSignal: AbortSignal;
}

export interface AcpPromptResult {
  text: string;
  turnId?: string;
  usage?: TokenUsage;
}

export interface AcpRequestPermissionOption {
  optionId: string;
  name: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface AcpRequestPermissionParams {
  sessionId: SessionId;
  toolCallId?: string;
  toolName: string;
  args?: Record<string, unknown>;
  reason?: string;
  options?: AcpRequestPermissionOption[];
  timeoutMs?: number;
}

export interface AcpRequestPermissionResult {
  decision: PermissionDecision;
  optionId?: string;
  scope?: "allow_once" | "allow_session" | "deny";
  reason?: string;
  timedOut?: boolean;
  disconnected?: boolean;
}

export interface AcpRewindContext {
  sessionId: SessionId;
  checkpointId: string;
  scope: RewindScope;
}

export interface AcpRewindResult {
  ok: boolean;
  sessionId?: SessionId;
  targetCheckpointId?: string;
  scope?: RewindScope;
  previousHeadEntryId?: string | null;
  newHeadEntryId?: string | null;
  restoredCommitHash?: string | null;
  canRedo?: boolean;
  reason?: string;
}

export interface AcpDiffResolveContext {
  sessionId: SessionId;
  path: string;
  hunkId: string;
  resolution: "accepted" | "rejected";
  comment?: string;
}

export interface AcpTurnDiagnosticsEntry {
  uri: string;
  summary: string;
  diagnostics: LspDiagnostic[];
}

export interface AcpRequestDiffOpenParams {
  path: string;
  before: string;
  after: string;
  hunks?: unknown[];
}

export interface AcpAdapterOptions {
  eventBus: EventBus;
  workspaceDir: string;
  engine?: Pick<AgentEngine, "runTurn"> &
    Partial<Pick<AgentEngine, "setApprovalMode" | "setModel">>;
  laneScheduler?: LaneScheduler;
  lspClient?: LspClient;
  /** Optional lazy multi-language LSP manager for automatic post-edit diagnostics. */
  lazyLspManager?: LazyLspManager;
  checkpointManager?: CheckpointManagerLike;
  store?: SessionStoreLike;
  tree?: TranscriptTreeLike;
  getTree?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
  onPrompt?: (ctx: AcpPromptContext) => Promise<AcpPromptResult>;
  onRewind?: (
    ctx: AcpRewindContext,
  ) => Promise<AcpRewindResult> | AcpRewindResult;
  onDiffResolve?: (ctx: AcpDiffResolveContext) => Promise<void> | void;
  onSetMode?: (ctx: {
    sessionId: SessionId;
    mode: ApprovalMode;
  }) => Promise<void> | void;
  onSetModel?: (ctx: {
    sessionId: SessionId;
    modelId: string;
  }) => Promise<void> | void;
  permissionTimeoutMs?: number;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  agentName?: string;
  agentVersion?: string;
  onShutdown?: () => void;
}

interface AcpSessionState {
  sessionId: SessionId;
  workspaceDir: string;
  createdAt: number;
  mode?: ApprovalMode;
  modelId?: string;
}

class AcpClientRpcError extends Error {
  constructor(
    readonly code: "DISCONNECTED" | "TIMEOUT" | "RPC_ERROR",
    message: string,
  ) {
    super(message);
    this.name = "AcpClientRpcError";
  }
}

interface PendingClientRequest {
  resolve: (result: unknown) => void;
  reject: (err: AcpClientRpcError) => void;
  timer: ReturnType<typeof setTimeout>;
}

const VALID_MODES = new Set<ApprovalMode>([
  "manual",
  "agent_auto",
  "classifier_auto",
  "full_auto",
]);

const VALID_REWIND_SCOPES = new Set<RewindScope>([
  "both",
  "conversation",
  "workspace",
]);

const EXTENSION_LANGUAGE_IDS: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascriptreact",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".json": "json",
  ".md": "markdown",
  ".css": "css",
  ".html": "html",
};

function toFileUri(workspaceDir: string, filePath: string): string {
  if (filePath.startsWith("file://")) {
    return filePath;
  }
  return pathToFileURL(resolve(workspaceDir, filePath)).href;
}

function inferLanguageId(uriOrPath: string): string {
  const ext = extname(uriOrPath).toLowerCase();
  return EXTENSION_LANGUAGE_IDS[ext] ?? "plaintext";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractPromptBlocks(raw: unknown): {
  text: string;
  blocks: AcpContentBlock[];
} {
  if (typeof raw === "string") {
    return { text: raw, blocks: [{ type: "text", text: raw }] };
  }
  if (!Array.isArray(raw)) {
    return { text: "", blocks: [] };
  }

  const blocks: AcpContentBlock[] = [];
  const parts: string[] = [];

  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== "string") continue;
    const block: AcpContentBlock = {
      type: item.type,
      text: typeof item.text === "string" ? item.text : undefined,
      uri: typeof item.uri === "string" ? item.uri : undefined,
      resource: isRecord(item.resource)
        ? {
            uri:
              typeof item.resource.uri === "string"
                ? item.resource.uri
                : undefined,
            text:
              typeof item.resource.text === "string"
                ? item.resource.text
                : undefined,
          }
        : undefined,
    };
    blocks.push(block);

    if (block.type === "text" && block.text) {
      parts.push(block.text);
    } else if (block.type === "resource" && block.resource?.text) {
      const header = block.resource.uri ? `[${block.resource.uri}]\n` : "";
      parts.push(`${header}${block.resource.text}`);
    }
  }

  return { text: parts.join("\n"), blocks };
}

/**
 * Agent Client Protocol (ACP) stdio JSON-RPC 2.0 adapter (`harness acp`)
 * for Zed, JetBrains, Neovim, and VS Code IDE integrations.
 *
 * Implements `initialize`, `session/new`, `session/load`, `session/prompt`,
 * `session/cancel`, and streams `EventBus` deltas and tool calls as
 * `session/update` JSON-RPC notifications.
 */
export class AcpAdapter {
  private readonly eventBus: EventBus;
  private readonly workspaceDir: string;
  private readonly engine?: Pick<AgentEngine, "runTurn"> &
    Partial<Pick<AgentEngine, "setApprovalMode" | "setModel">>;
  private readonly laneScheduler?: LaneScheduler;
  private readonly lspClient?: LspClient;
  private readonly lazyLspManager?: LazyLspManager;
  private readonly checkpointManager?: CheckpointManagerLike;
  private readonly store?: SessionStoreLike;
  private readonly tree?: TranscriptTreeLike;
  private readonly getTree?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
  private readonly onPrompt?: (ctx: AcpPromptContext) => Promise<AcpPromptResult>;
  private readonly onRewind?: (
    ctx: AcpRewindContext,
  ) => Promise<AcpRewindResult> | AcpRewindResult;
  private readonly onDiffResolve?: (
    ctx: AcpDiffResolveContext,
  ) => Promise<void> | void;
  private readonly onSetMode?: (ctx: {
    sessionId: SessionId;
    mode: ApprovalMode;
  }) => Promise<void> | void;
  private readonly onSetModel?: (ctx: {
    sessionId: SessionId;
    modelId: string;
  }) => Promise<void> | void;
  private readonly permissionTimeoutMs: number;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly agentName: string;
  private readonly agentVersion: string;
  private readonly onShutdown?: () => void;

  private started = false;
  private closed = false;
  private buffer = "";
  private nextOutboundId = 1;
  private readonly sessions = new Map<SessionId, AcpSessionState>();
  private readonly activeControllers = new Map<SessionId, Set<AbortController>>();
  private readonly activePromptSessions = new Set<SessionId>();
  private readonly pendingClientRequests = new Map<
    string | number,
    PendingClientRequest
  >();
  private readonly lspDocVersions = new Map<string, number>();
  private readonly lastTurnDiagnosticsBySession = new Map<
    SessionId,
    Map<string, AcpTurnDiagnosticsEntry>
  >();
  private mostRecentDiagnosticsSessionId: SessionId | null = null;
  private readonly sessionStreamState = new Map<
    SessionId,
    {
      textStreamMode: "none" | "v2" | "legacy";
      thinkingStreamMode: "none" | "v2" | "legacy";
      startedToolCallIds: Set<string>;
      completedToolCallIds: Set<string>;
      emittedDiffKeys: Set<string>;
      emittedPlanItemIds: Set<string>;
    }
  >();
  private lifecycleUnsub: Unsubscribe | null = null;
  private readonly pendingTasks = new Set<Promise<void>>();
  private readonly closeResolvers: Array<() => void> = [];
  private onDataHandler: ((chunk: Buffer | string) => void) | null = null;
  private onEndHandler: (() => void) | null = null;

  constructor(options: AcpAdapterOptions) {
    this.eventBus = options.eventBus;
    this.workspaceDir = options.workspaceDir;
    this.engine = options.engine;
    this.laneScheduler = options.laneScheduler;
    this.lspClient = options.lspClient;
    this.lazyLspManager = options.lazyLspManager;
    this.checkpointManager = options.checkpointManager;
    this.store = options.store;
    this.tree = options.tree;
    this.getTree = options.getTree;
    this.onPrompt = options.onPrompt;
    this.onRewind = options.onRewind;
    this.onDiffResolve = options.onDiffResolve;
    this.onSetMode = options.onSetMode;
    this.onSetModel = options.onSetModel;
    this.permissionTimeoutMs = options.permissionTimeoutMs ?? 30_000;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.agentName = options.agentName ?? "harness";
    this.agentVersion = options.agentVersion ?? "0.2.0";
    this.onShutdown = options.onShutdown;
  }

  /** Returns diagnostics collected during the most recent `session/prompt` turn (optionally scoped to `sessionId`). */
  getLastTurnDiagnostics(
    sessionId?: SessionId,
  ): Record<string, AcpTurnDiagnosticsEntry> {
    const targetId = sessionId ?? this.mostRecentDiagnosticsSessionId;
    if (!targetId) {
      return {};
    }
    const map = this.lastTurnDiagnosticsBySession.get(targetId);
    if (!map) {
      return {};
    }
    const out: Record<string, AcpTurnDiagnosticsEntry> = {};
    for (const [uri, entry] of map.entries()) {
      out[uri] = {
        uri: entry.uri,
        summary: entry.summary,
        diagnostics: [...entry.diagnostics],
      };
    }
    return out;
  }

  private getOrResetStreamState(sessionId: SessionId, reset = false) {
    let state = this.sessionStreamState.get(sessionId);
    if (!state) {
      state = {
        textStreamMode: "none",
        thinkingStreamMode: "none",
        startedToolCallIds: new Set(),
        completedToolCallIds: new Set(),
        emittedDiffKeys: new Set(),
        emittedPlanItemIds: new Set(),
      };
      if (this.sessionStreamState.size >= 500) {
        const oldest = this.sessionStreamState.keys().next().value;
        if (oldest !== undefined) {
          this.sessionStreamState.delete(oldest);
        }
      }
      this.sessionStreamState.set(sessionId, state);
    } else if (reset) {
      state.textStreamMode = "none";
      state.thinkingStreamMode = "none";
      state.startedToolCallIds.clear();
      state.completedToolCallIds.clear();
      state.emittedDiffKeys.clear();
      state.emittedPlanItemIds.clear();
    }
    return state;
  }

  /** Starts reading newline-delimited JSON-RPC 2.0 ACP requests from stdio. */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;

    this.onDataHandler = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.buffer += text;
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.dispatchLine(trimmed);
      }
    };

    this.onEndHandler = () => {
      const trailing = this.buffer.trim();
      this.buffer = "";
      if (trailing) {
        this.dispatchLine(trailing);
      }
      void this.drainAndStop();
    };

    this.input.on("data", this.onDataHandler);
    this.input.on("end", this.onEndHandler);
    this.input.on("close", this.onEndHandler);

    this.lifecycleUnsub = this.eventBus.subscribe(
      { type: ["checkpoint.created", "session.rewound", "diff.hunk_resolved"] },
      (event: HarnessEvent) => {
        if (
          this.sessions.has(event.sessionId) &&
          !this.activePromptSessions.has(event.sessionId)
        ) {
          this.forwardEventAsSessionUpdate(event.sessionId, event);
        }
      },
    );
  }

  /** Returns a promise that resolves once the ACP adapter has cleanly stopped. */
  waitUntilClosed(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      this.closeResolvers.push(resolve);
    });
  }

  /** Aborts any active prompts, detaches stream listeners, and shuts down. */
  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.started = false;

    if (this.onDataHandler) {
      this.input.off("data", this.onDataHandler);
      this.onDataHandler = null;
    }
    if (this.onEndHandler) {
      this.input.off("end", this.onEndHandler);
      this.input.off("close", this.onEndHandler);
      this.onEndHandler = null;
    }

    if (this.lifecycleUnsub) {
      this.lifecycleUnsub();
      this.lifecycleUnsub = null;
    }

    for (const controllers of this.activeControllers.values()) {
      for (const ctrl of controllers) {
        ctrl.abort(new Error("ACP adapter shutting down"));
      }
    }
    this.activeControllers.clear();

    for (const [id, pending] of this.pendingClientRequests.entries()) {
      clearTimeout(pending.timer);
      this.pendingClientRequests.delete(id);
      pending.reject(
        new AcpClientRpcError(
          "DISCONNECTED",
          "ACP client disconnected before response",
        ),
      );
    }

    if (this.lspClient) {
      await this.lspClient.shutdown();
    }
    if (this.lazyLspManager) {
      await this.lazyLspManager.shutdownAll();
    }

    this.onShutdown?.();
    for (const resolve of this.closeResolvers.splice(0)) {
      resolve();
    }
  }

  private async drainAndStop(): Promise<void> {
    if (this.pendingTasks.size > 0) {
      await Promise.allSettled(Array.from(this.pendingTasks));
    }
    await this.stop();
  }

  private dispatchLine(line: string): void {
    const task = this.handleLine(line).finally(() => {
      this.pendingTasks.delete(task);
    });
    this.pendingTasks.add(task);
  }

  /**
   * Sends a bidirectional JSON-RPC 2.0 request to the connected ACP client
   * with timeout and disconnect cleanup.
   */
  sendClientRequest<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new AcpClientRpcError("DISCONNECTED", "ACP adapter is closed"),
      );
    }

    const requestId = `acp-req-${this.nextOutboundId++}`;
    const effectiveTimeout = timeoutMs ?? this.permissionTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingClientRequests.get(requestId);
        if (!pending) return;
        this.pendingClientRequests.delete(requestId);
        pending.reject(
          new AcpClientRpcError(
            "TIMEOUT",
            `ACP client request "${method}" timed out after ${effectiveTimeout}ms`,
          ),
        );
      }, effectiveTimeout);

      this.pendingClientRequests.set(requestId, {
        resolve: (result) => resolve(result as T),
        reject,
        timer,
      });

      this.writeLine({
        jsonrpc: "2.0",
        id: requestId,
        method,
        params,
      });
    });
  }

  /** Requests the ACP client to read a text file (`fs/read_text_file`). */
  requestFsReadTextFile(
    uri: string,
    timeoutMs?: number,
  ): Promise<{ content: string } & Record<string, unknown>> {
    return this.sendClientRequest<{ content: string } & Record<string, unknown>>(
      "fs/read_text_file",
      { uri },
      timeoutMs,
    );
  }

  /** Requests the ACP client to write a text file (`fs/write_text_file`). */
  requestFsWriteTextFile(
    uri: string,
    content: string,
    timeoutMs?: number,
  ): Promise<unknown> {
    return this.sendClientRequest(
      "fs/write_text_file",
      { uri, content },
      timeoutMs,
    );
  }

  /** Requests the ACP client to spawn a terminal command (`terminal/create`). */
  requestTerminalCreate(
    command: string,
    cwd?: string,
    timeoutMs?: number,
  ): Promise<{ terminalId: string } & Record<string, unknown>> {
    return this.sendClientRequest<
      { terminalId: string } & Record<string, unknown>
    >(
      "terminal/create",
      {
        command,
        ...(cwd !== undefined ? { cwd } : {}),
      },
      timeoutMs,
    );
  }

  /** Requests the ACP client to open a diff preview (`diff/open`). */
  requestDiffOpen(
    params: AcpRequestDiffOpenParams,
    timeoutMs?: number,
  ): Promise<unknown> {
    return this.sendClientRequest(
      "diff/open",
      {
        path: params.path,
        before: params.before,
        after: params.after,
        hunks: params.hunks ?? [],
      },
      timeoutMs,
    );
  }

  /** Requests the ACP client to close a diff preview (`diff/close`). */
  requestDiffClose(path: string, timeoutMs?: number): Promise<unknown> {
    return this.sendClientRequest("diff/close", { path }, timeoutMs);
  }

  /**
   * Sends a bidirectional `session/request_permission` JSON-RPC 2.0 request to
   * the connected ACP client and awaits its decision. Fails closed to `"deny"`
   * on timeout, client disconnect, malformed response, or RPC error.
   */
  async requestPermission(
    params: AcpRequestPermissionParams,
  ): Promise<AcpRequestPermissionResult> {
    const fallbackToolCallId = `acp-perm-${this.nextOutboundId}`;
    try {
      const rawResult = await this.sendClientRequest<unknown>(
        "session/request_permission",
        {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: params.toolCallId ?? fallbackToolCallId,
            title: params.toolName,
            rawInput: params.args ?? {},
          },
          toolName: params.toolName,
          args: params.args ?? {},
          reason: params.reason,
          options: params.options ?? [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            {
              optionId: "allow_session",
              name: "Allow for session",
              kind: "allow_always",
            },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
        params.timeoutMs,
      );

      const res = isRecord(rawResult) ? rawResult : {};
      if (res.decision === "allow") {
        return { decision: "allow", scope: "allow_once" };
      }
      if (res.decision === "deny") {
        return { decision: "deny", scope: "deny" };
      }

      if (isRecord(res.outcome)) {
        if (res.outcome.outcome === "cancelled") {
          return {
            decision: "deny",
            scope: "deny",
            reason: "Permission prompt cancelled by ACP client",
          };
        }
        if (
          res.outcome.outcome === "selected" &&
          typeof res.outcome.optionId === "string"
        ) {
          const optionId = res.outcome.optionId;
          if (optionId.startsWith("allow")) {
            return {
              decision: "allow",
              optionId,
              scope:
                optionId === "allow_always" || optionId === "allow_session"
                  ? "allow_session"
                  : "allow_once",
            };
          }
          return { decision: "deny", optionId, scope: "deny" };
        }
      }

      return {
        decision: "deny",
        reason: "Unrecognized ACP permission response; failing closed",
      };
    } catch (err) {
      if (err instanceof AcpClientRpcError) {
        if (err.code === "TIMEOUT") {
          return {
            decision: "deny",
            timedOut: true,
            reason: err.message,
          };
        }
        if (err.code === "DISCONNECTED") {
          return {
            decision: "deny",
            disconnected: true,
            reason: err.message,
          };
        }
        return {
          decision: "deny",
          reason: err.message,
        };
      }
      return {
        decision: "deny",
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private handleClientResponse(
    id: string | number,
    payload: Record<string, unknown>,
  ): boolean {
    const pending = this.pendingClientRequests.get(id);
    if (!pending) return false;

    clearTimeout(pending.timer);
    this.pendingClientRequests.delete(id);

    if (isRecord(payload.error)) {
      pending.reject(
        new AcpClientRpcError(
          "RPC_ERROR",
          typeof payload.error.message === "string"
            ? payload.error.message
            : "ACP client returned RPC error",
        ),
      );
      return true;
    }

    pending.resolve(payload.result);
    return true;
  }

  private async handleLine(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.sendError(null, JSON_RPC_ERRORS.PARSE_ERROR, "Parse error");
      return;
    }

    if (
      isRecord(parsed) &&
      parsed.jsonrpc === "2.0" &&
      typeof parsed.method !== "string" &&
      (typeof parsed.id === "string" || typeof parsed.id === "number") &&
      ("result" in parsed || "error" in parsed)
    ) {
      this.handleClientResponse(parsed.id, parsed);
      return;
    }

    if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
      const id =
        isRecord(parsed) &&
        (typeof parsed.id === "string" || typeof parsed.id === "number")
          ? parsed.id
          : null;
      this.sendError(id, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
      return;
    }

    const hasId = "id" in parsed && parsed.id !== undefined;
    const id: JsonRpcId =
      typeof parsed.id === "string" || typeof parsed.id === "number"
        ? parsed.id
        : null;
    const params = isRecord(parsed.params) ? parsed.params : {};

    try {
      const result = await this.handleMethod(parsed.method, params);
      if (hasId) {
        this.sendResult(id, result);
      }
      if (parsed.method === "shutdown" || parsed.method === "exit") {
        await this.stop();
      }
    } catch (err) {
      if (hasId) {
        const rpcErr = err as { code?: number; message?: string };
        this.sendError(
          id,
          typeof rpcErr.code === "number"
            ? rpcErr.code
            : JSON_RPC_ERRORS.INTERNAL_ERROR,
          rpcErr.message ?? (err instanceof Error ? err.message : String(err)),
        );
      }
    }
  }

  private async handleMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const protocolVersion =
          typeof params.protocolVersion === "number" ||
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : 1;
        return {
          protocolVersion,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
              embeddedContext: true,
              image: true,
              audio: true,
            },
            checkpointCapabilities: {
              turnSnapshots: true,
              perHunkReview: true,
            },
            diffCapabilities: {
              multiTurnPreview: true,
            },
            mediaCapabilities: {
              image: true,
              audio: true,
            },
          },
          agentInfo: {
            name: this.agentName,
            version: this.agentVersion,
          },
          authMethods: [],
        };
      }

      case "session/new": {
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : `acp-${crypto.randomUUID()}`;
        const cwd =
          typeof params.cwd === "string" && params.cwd.length > 0
            ? params.cwd
            : this.workspaceDir;
        this.sessions.set(sessionId, {
          sessionId,
          workspaceDir: cwd,
          createdAt: Date.now(),
        });
        return { sessionId };
      }

      case "session/load": {
        const sessionId =
          typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sessionId) {
          throw {
            code: JSON_RPC_ERRORS.INVALID_PARAMS,
            message: "session/load requires string sessionId",
          };
        }
        const cwd =
          typeof params.cwd === "string" && params.cwd.length > 0
            ? params.cwd
            : this.workspaceDir;
        if (!this.sessions.has(sessionId)) {
          this.sessions.set(sessionId, {
            sessionId,
            workspaceDir: cwd,
            createdAt: Date.now(),
          });
        }

        const tree = this.getTree ? await this.getTree(sessionId) : this.tree;
        let loadedTurns = 0;
        if (tree) {
          let headEntryId =
            (await this.store?.getSession(sessionId))?.headEntryId ?? null;
          if (!headEntryId) {
            const treeWithLeaves = tree as TranscriptTreeLike & {
              getLeaves?: () => MaybePromise<Array<{ id: string }>>;
            };
            const leaves = await treeWithLeaves.getLeaves?.();
            if (leaves && leaves.length > 0) {
              headEntryId = leaves[leaves.length - 1]?.id ?? null;
            }
          }
          if (headEntryId) {
            let entries: readonly {
              id: string;
              timestamp: number;
              data: Record<string, unknown>;
            }[] = [];
            try {
              entries = await tree.getBranch(headEntryId);
            } catch {
              entries = [];
            }
            const turns = hydrateTurnsFromJsonlEntries(sessionId, entries);
            loadedTurns = turns.length;
            for (const turn of turns) {
              for (const item of turn.items) {
                switch (item.kind) {
                  case "user_message":
                    if (item.text.length > 0) {
                      this.sendNotification("session/update", {
                        sessionId,
                        update: {
                          sessionUpdate: "user_message_chunk",
                          itemId: item.id,
                          content: { type: "text", text: item.text },
                        },
                      });
                    }
                    break;
                  case "reasoning": {
                    const thought = item.raw || item.summary;
                    if (thought.length > 0) {
                      this.sendNotification("session/update", {
                        sessionId,
                        update: {
                          sessionUpdate: "agent_thought_chunk",
                          itemId: item.id,
                          content: { type: "text", text: thought },
                        },
                      });
                    }
                    break;
                  }
                  case "agent_message":
                    if (item.text.length > 0) {
                      this.sendNotification("session/update", {
                        sessionId,
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          itemId: item.id,
                          content: { type: "text", text: item.text },
                        },
                      });
                    }
                    break;
                  case "tool_call":
                    this.sendNotification("session/update", {
                      sessionId,
                      update: {
                        sessionUpdate: "tool_call",
                        itemId: item.id,
                        toolCallId: item.toolCallId,
                        title: item.toolName,
                        status: "in_progress",
                        rawInput: item.args,
                      },
                    });
                    if (item.status !== "in_progress") {
                      this.sendNotification("session/update", {
                        sessionId,
                        update: {
                          sessionUpdate: "tool_call_update",
                          itemId: item.id,
                          toolCallId: item.toolCallId,
                          title: item.toolName,
                          status: item.status === "completed" ? "completed" : "failed",
                          rawOutput: item.resultPreview ?? item.output,
                          error: item.error,
                        },
                      });
                    }
                    break;
                  case "plan":
                    this.sendNotification("session/update", {
                      sessionId,
                      update: {
                        sessionUpdate: "plan",
                        itemId: item.id,
                        entries: item.steps.map((s, idx) => ({
                          id: String(idx),
                          content: s.title,
                          status: s.status,
                        })),
                      },
                    });
                    break;
                }
              }
            }
          }
        }

        return loadedTurns > 0 ? { sessionId, loadedTurns } : { sessionId };
      }

      case "session/prompt": {
        return this.handleSessionPrompt(params);
      }

      case "session/cancel": {
        const sessionId =
          typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sessionId) {
          throw {
            code: JSON_RPC_ERRORS.INVALID_PARAMS,
            message: "session/cancel requires string sessionId",
          };
        }
        const cancelled = this.cancelSession(sessionId);
        return { cancelled };
      }

      case "session/set_mode": {
        const sessionId =
          typeof params.sessionId === "string" ? params.sessionId : "";
        const rawMode =
          typeof params.modeId === "string"
            ? params.modeId
            : typeof params.mode === "string"
              ? params.mode
              : "";
        if (!sessionId || !VALID_MODES.has(rawMode as ApprovalMode)) {
          throw {
            code: JSON_RPC_ERRORS.INVALID_PARAMS,
            message:
              "session/set_mode requires sessionId and valid modeId (manual|agent_auto|classifier_auto|full_auto)",
          };
        }
        const mode = rawMode as ApprovalMode;
        if (this.onSetMode) {
          await this.onSetMode({ sessionId, mode });
        } else {
          this.engine?.setApprovalMode?.(mode, sessionId);
        }
        const session = this.sessions.get(sessionId);
        if (session) {
          session.mode = mode;
        }
        return { sessionId, mode };
      }

      case "session/set_model": {
        const sessionId =
          typeof params.sessionId === "string" ? params.sessionId : "";
        const modelId =
          typeof params.modelId === "string"
            ? params.modelId
            : typeof params.model === "string"
              ? params.model
              : "";
        if (!sessionId || !modelId.trim()) {
          throw {
            code: JSON_RPC_ERRORS.INVALID_PARAMS,
            message: "session/set_model requires sessionId and non-empty modelId",
          };
        }
        const trimmedModelId = modelId.trim();
        if (this.onSetModel) {
          await this.onSetModel({ sessionId, modelId: trimmedModelId });
        } else {
          this.engine?.setModel?.(trimmedModelId, sessionId);
        }
        const session = this.sessions.get(sessionId);
        if (session) {
          session.modelId = trimmedModelId;
        }
        return { sessionId, modelId: trimmedModelId };
      }

      case "session/rewind": {
        return this.handleSessionRewind(params);
      }

      case "diff/resolve": {
        return this.handleDiffResolve(params);
      }

      case "shutdown":
      case "exit": {
        return { ok: true };
      }

      default: {
        throw {
          code: JSON_RPC_ERRORS.METHOD_NOT_FOUND,
          message: `Method not found: ${method}`,
        };
      }
    }
  }

  private ensureSession(sessionId: SessionId): AcpSessionState {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId,
        workspaceDir: this.workspaceDir,
        createdAt: Date.now(),
      };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private async handleSessionRewind(
    params: Record<string, unknown>,
  ): Promise<AcpRewindResult> {
    const sessionId =
      typeof params.sessionId === "string" ? params.sessionId : "";
    const checkpointId =
      typeof params.checkpointId === "string"
        ? params.checkpointId
        : typeof params.targetCheckpointId === "string"
          ? params.targetCheckpointId
          : "";
    const rawScope = params.scope;
    const scope: RewindScope =
      rawScope === undefined ? "both" : (rawScope as RewindScope);

    if (
      !sessionId ||
      !checkpointId ||
      !VALID_REWIND_SCOPES.has(scope)
    ) {
      throw {
        code: JSON_RPC_ERRORS.INVALID_PARAMS,
        message:
          "session/rewind requires sessionId, checkpointId, and optional valid scope (both|conversation|workspace)",
      };
    }

    if (!this.onRewind && !this.checkpointManager) {
      throw {
        code: JSON_RPC_ERRORS.INTERNAL_ERROR,
        message: "CheckpointManager or onRewind is not configured",
      };
    }

    this.ensureSession(sessionId);

    let sawRewoundEvent = false;
    const unsubCheck = this.eventBus.subscribe(
      { type: "session.rewound", sessionId },
      () => {
        sawRewoundEvent = true;
      },
    );

    let result: AcpRewindResult;
    try {
      result = this.onRewind
        ? await this.onRewind({ sessionId, checkpointId, scope })
        : await this.checkpointManager!.rewind(sessionId, checkpointId, scope);
    } finally {
      unsubCheck();
    }

    if (!sawRewoundEvent && result.ok !== false) {
      this.eventBus.emit({
        type: "session.rewound",
        sessionId,
        targetCheckpointId: result.targetCheckpointId ?? checkpointId,
        scope: result.scope ?? scope,
        newHeadEntryId: result.newHeadEntryId ?? null,
        timestamp: Date.now(),
      });
    }

    return result;
  }

  private async handleDiffResolve(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId =
      typeof params.sessionId === "string" ? params.sessionId : "";
    const path = typeof params.path === "string" ? params.path : "";
    const hunkId = typeof params.hunkId === "string" ? params.hunkId : "";
    const resolution = params.resolution;
    const comment =
      typeof params.comment === "string" ? params.comment : undefined;

    if (
      !sessionId ||
      !path ||
      !hunkId ||
      (resolution !== "accepted" && resolution !== "rejected") ||
      (params.comment !== undefined && typeof params.comment !== "string")
    ) {
      throw {
        code: JSON_RPC_ERRORS.INVALID_PARAMS,
        message:
          "diff/resolve requires sessionId, path, hunkId, and resolution (accepted|rejected)",
      };
    }

    this.ensureSession(sessionId);

    this.eventBus.emit({
      type: "diff.hunk_resolved",
      sessionId,
      path,
      hunkId,
      resolution,
      ...(comment !== undefined ? { comment } : {}),
      timestamp: Date.now(),
    });

    if (this.onDiffResolve) {
      await this.onDiffResolve({
        sessionId,
        path,
        hunkId,
        resolution,
        ...(comment !== undefined ? { comment } : {}),
      });
    }

    return {
      ok: true,
      sessionId,
      path,
      hunkId,
      resolution,
      ...(comment !== undefined ? { comment } : {}),
    };
  }

  private async handleSessionPrompt(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId =
      typeof params.sessionId === "string" ? params.sessionId : "";
    if (!sessionId) {
      throw {
        code: JSON_RPC_ERRORS.INVALID_PARAMS,
        message: "session/prompt requires string sessionId",
      };
    }

    const { text, blocks } = extractPromptBlocks(params.prompt);
    if (!text.trim()) {
      throw {
        code: JSON_RPC_ERRORS.INVALID_PARAMS,
        message: "session/prompt requires non-empty prompt content",
      };
    }

    const session = this.ensureSession(sessionId);

    const controller = new AbortController();
    let set = this.activeControllers.get(sessionId);
    if (!set) {
      set = new Set();
      this.activeControllers.set(sessionId, set);
    }
    set.add(controller);

    try {
      const execute = async (): Promise<AcpPromptResult> => {
        this.activePromptSessions.add(sessionId);
        this.getOrResetStreamState(sessionId, true);
        const turnDiagnostics = new Map<string, AcpTurnDiagnosticsEntry>();
        if (this.lastTurnDiagnosticsBySession.size >= 200) {
          const oldest = this.lastTurnDiagnosticsBySession.keys().next().value;
          if (oldest !== undefined && oldest !== sessionId) {
            this.lastTurnDiagnosticsBySession.delete(oldest);
          }
        }
        this.lastTurnDiagnosticsBySession.set(sessionId, turnDiagnostics);
        this.mostRecentDiagnosticsSessionId = sessionId;
        const turnTouchedUris = new Set<string>();
        let syncingLspUri: string | null = null;
        let emittedForSyncingUri = false;

        const recordAndEmitDiagnostics = (
          uri: string,
          diagnostics: LspDiagnostic[],
        ) => {
          const summary = this.lspClient?.getDiagnosticsSummary(uri) ?? "";
          const cloned = [...diagnostics];
          turnDiagnostics.set(uri, {
            uri,
            summary,
            diagnostics: cloned,
          });
          if (cloned.length > 0) {
            this.sendNotification("session/update", {
              sessionId,
              update: {
                sessionUpdate: "diagnostics",
                uri,
                summary,
                diagnostics: cloned,
              },
            });
          }
        };

        const unsubLsp: Unsubscribe | null = this.lspClient
          ? this.lspClient.onDiagnostics((uri, diagnostics) => {
              if (!turnTouchedUris.has(uri) && syncingLspUri !== uri) {
                return;
              }
              if (syncingLspUri === uri) {
                emittedForSyncingUri = true;
              }
              recordAndEmitDiagnostics(uri, diagnostics);
            })
          : null;

        this.getOrResetStreamState(sessionId, true);
        const unsub: Unsubscribe = this.eventBus.subscribe(
          { type: "*", sessionId },
          (event: HarnessEvent) => {
            this.forwardEventAsSessionUpdate(sessionId, event);
            if (event.type === "diff.proposed" && this.lspClient) {
              const uri = toFileUri(session.workspaceDir, event.path);
              turnTouchedUris.add(uri);
              syncingLspUri = uri;
              emittedForSyncingUri = false;
              try {
                const prevVersion = this.lspDocVersions.get(uri);
                if (prevVersion === undefined) {
                  this.lspDocVersions.set(uri, 1);
                  this.lspClient.didOpen({
                    uri,
                    languageId: inferLanguageId(uri),
                    version: 1,
                    text: event.after,
                  });
                } else {
                  const nextVersion = prevVersion + 1;
                  this.lspDocVersions.set(uri, nextVersion);
                  this.lspClient.didChange({
                    uri,
                    version: nextVersion,
                    text: event.after,
                  });
                }
                this.lspClient.didSave(uri, event.after);
                if (!emittedForSyncingUri) {
                  const currentDiags = this.lspClient.getDiagnostics(uri);
                  if (currentDiags.length > 0) {
                    recordAndEmitDiagnostics(uri, currentDiags);
                  }
                }
              } finally {
                syncingLspUri = null;
              }
            } else if (event.type === "diff.proposed" && this.lazyLspManager) {
              const uri = toFileUri(session.workspaceDir, event.path);
              void this.lazyLspManager
                .notifyFileEditedAndCollectErrors(event.path, event.after, {
                  workspaceDir: session.workspaceDir,
                })
                .then((res) => {
                  if (res.available && res.diagnostics.length > 0) {
                    const mapped: LspDiagnostic[] = res.diagnostics.map((d) => ({
                      severity: (d.severity === 1 || d.severity === 2 || d.severity === 3 || d.severity === 4
                        ? d.severity
                        : 1) as LspDiagnostic["severity"],
                      message: d.message,
                      source: d.source,
                      range: {
                        start: { line: Math.max(0, d.line - 1), character: Math.max(0, d.column - 1) },
                        end: { line: Math.max(0, d.line - 1), character: Math.max(0, d.column) },
                      },
                    }));
                    recordAndEmitDiagnostics(uri, mapped);
                  }
                })
                .catch(() => {
                  // Graceful no-op degradation when LSP server is unavailable
                });
            }
          },
        );
        try {
          if (this.onPrompt) {
            return await this.onPrompt({
              sessionId,
              prompt: text,
              blocks,
              workspaceDir: session.workspaceDir,
              abortSignal: controller.signal,
            });
          }
          if (this.engine) {
            const res = await this.engine.runTurn(sessionId, text, {
              channel: "acp",
              workspaceDir: session.workspaceDir,
              abortSignal: controller.signal,
              bypassLane: Boolean(this.laneScheduler),
            });
            return {
              text: res.text,
              turnId: res.turnId,
              usage: res.usage,
            };
          }
          throw new Error("AcpAdapter requires either engine or onPrompt");
        } finally {
          unsub();
          unsubLsp?.();
          this.activePromptSessions.delete(sessionId);
        }
      };

      const result = this.laneScheduler
        ? await this.laneScheduler.enqueue(sessionId, execute, "followUp", {
            payload: text,
          })
        : await execute();

      if (controller.signal.aborted) {
        return { stopReason: "cancelled", sessionId };
      }

      return {
        stopReason: "end_turn",
        sessionId,
        turnId: result.turnId,
        text: result.text,
        usage: result.usage,
      };
    } catch (err) {
      if (controller.signal.aborted) {
        return { stopReason: "cancelled", sessionId };
      }
      throw err;
    } finally {
      set.delete(controller);
      if (set.size === 0) {
        this.activeControllers.delete(sessionId);
      }
    }
  }

  private cancelSession(sessionId: SessionId): boolean {
    let cancelled = false;
    const controllers = this.activeControllers.get(sessionId);
    if (controllers) {
      for (const ctrl of controllers) {
        if (!ctrl.signal.aborted) {
          ctrl.abort(new Error("Cancelled by ACP client"));
          cancelled = true;
        }
      }
    }
    return cancelled;
  }

  private forwardEventAsSessionUpdate(
    sessionId: SessionId,
    event: HarnessEvent,
  ): void {
    const streamState = this.getOrResetStreamState(sessionId);

    switch (event.type) {
      case "turn.started": {
        this.getOrResetStreamState(sessionId, true);
        return;
      }

      case "text.delta": {
        if (streamState.textStreamMode === "v2") {
          return;
        }
        streamState.textStreamMode = "legacy";
        this.sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: event.delta,
            },
          },
        });
        return;
      }

      case "thinking.delta": {
        if (streamState.thinkingStreamMode === "v2") {
          return;
        }
        streamState.thinkingStreamMode = "legacy";
        this.sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: {
              type: "text",
              text: event.delta,
            },
          },
        });
        return;
      }

      case "tool.call_started": {
        if (streamState.startedToolCallIds.has(event.toolCallId)) {
          return;
        }
        streamState.startedToolCallIds.add(event.toolCallId);
        this.sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: event.toolCallId,
            title: event.toolName,
            status: "in_progress",
            rawInput: event.args,
          },
        });
        return;
      }

      case "tool.call_completed": {
        if (streamState.completedToolCallIds.has(event.toolCallId)) {
          return;
        }
        streamState.completedToolCallIds.add(event.toolCallId);
        this.sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: event.toolCallId,
            title: event.toolName,
            status: event.ok ? "completed" : "failed",
            rawOutput: event.resultPreview,
            error: event.error,
          },
        });
        return;
      }

      case "diff.proposed": {
        const diffKey = `${event.turnId ?? ""}::${event.path}`;
        if (streamState.emittedDiffKeys.has(diffKey)) {
          return;
        }
        streamState.emittedDiffKeys.add(diffKey);
        this.sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "diff_preview",
            path: event.path,
            unifiedDiff: event.unifiedDiff,
            hunks: event.hunks,
            before: event.before,
            after: event.after,
            turnId: event.turnId,
          },
        });
        return;
      }

      case "checkpoint.created": {
        this.sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "checkpoint_created",
            checkpointId: event.checkpointId,
            entryId: event.entryId,
            postTurnCommitHash: event.postTurnCommitHash,
          },
        });
        return;
      }

      case "session.rewound": {
        this.sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "checkpoint_restored",
            targetCheckpointId: event.targetCheckpointId,
            scope: event.scope,
            newHeadEntryId: event.newHeadEntryId,
          },
        });
        return;
      }

      case "item.delta": {
        if (event.field === "text") {
          if (streamState.textStreamMode === "legacy") {
            return;
          }
          streamState.textStreamMode = "v2";
          this.sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              itemId: event.itemId,
              content: {
                type: "text",
                text: event.delta,
              },
            },
          });
        } else if (event.field === "summary" || event.field === "raw") {
          if (streamState.thinkingStreamMode === "legacy") {
            return;
          }
          streamState.thinkingStreamMode = "v2";
          this.sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_thought_chunk",
              itemId: event.itemId,
              content: {
                type: "text",
                text: event.delta,
              },
            },
          });
        }
        return;
      }

      case "item.started": {
        const item = event.item;
        if (item.kind === "tool_call") {
          if (streamState.startedToolCallIds.has(item.toolCallId)) {
            return;
          }
          streamState.startedToolCallIds.add(item.toolCallId);
          this.sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              itemId: item.id,
              toolCallId: item.toolCallId,
              title: item.toolName,
              status: "in_progress",
              rawInput: item.args,
            },
          });
        } else if (item.kind === "plan") {
          if (streamState.emittedPlanItemIds.has(item.id)) {
            return;
          }
          streamState.emittedPlanItemIds.add(item.id);
          this.sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "plan",
              itemId: item.id,
              entries: item.steps.map((s, idx) => ({
                id: String(idx),
                content: s.title,
                status: s.status,
              })),
            },
          });
        }
        return;
      }

      case "item.completed": {
        const item = event.item;
        if (item.kind === "tool_call") {
          if (!streamState.completedToolCallIds.has(item.toolCallId)) {
            streamState.completedToolCallIds.add(item.toolCallId);
            this.sendNotification("session/update", {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                itemId: item.id,
                toolCallId: item.toolCallId,
                title: item.toolName,
                status: item.status === "completed" ? "completed" : "failed",
                rawOutput: item.resultPreview ?? item.output,
                error: item.error,
              },
            });
          }
          if (item.diff) {
            const diffKey = `${item.turnId ?? ""}::${item.diff.path}`;
            if (!streamState.emittedDiffKeys.has(diffKey)) {
              streamState.emittedDiffKeys.add(diffKey);
              this.sendNotification("session/update", {
                sessionId,
                update: {
                  sessionUpdate: "diff_preview",
                  itemId: item.id,
                  path: item.diff.path,
                  unifiedDiff: item.diff.unifiedDiff,
                  hunks: item.diff.hunks,
                  before: item.diff.before,
                  after: item.diff.after,
                  turnId: item.turnId,
                },
              });
            }
          }
        }
        return;
      }

      case "turn.plan_updated": {
        this.sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "plan",
            entries: event.steps.map((s, idx) => ({
              id: String(idx),
              content: s.title,
              status: s.status,
            })),
          },
        });
        return;
      }

      case "diff.hunk_resolved": {
        this.sendNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "diff_hunk_resolved",
            path: event.path,
            hunkId: event.hunkId,
            resolution: event.resolution,
            ...(event.comment !== undefined ? { comment: event.comment } : {}),
          },
        });
        return;
      }

      default:
        return;
    }
  }

  private writeLine(payload: Record<string, unknown>): void {
    if (this.closed) return;
    this.output.write(`${JSON.stringify(payload)}\n`);
  }

  private sendResult(id: JsonRpcId, result: unknown): void {
    this.writeLine({ jsonrpc: "2.0", id, result });
  }

  private sendError(id: JsonRpcId, code: number, message: string): void {
    this.writeLine({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private sendNotification(method: string, params: unknown): void {
    this.writeLine({ jsonrpc: "2.0", method, params });
  }
}

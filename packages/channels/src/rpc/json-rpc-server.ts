import type {
  AgentEngine,
  ApprovalMode,
  ChannelSource,
  CompactionBudget,
  CompactionPipeline,
  EventBus,
  HarnessEvent,
  LaneScheduler,
  MaybePromise,
  PermissionDecision,
  RewindScope,
  SessionId,
  SessionStoreLike,
  TranscriptTreeLike,
  TurnId,
  Unsubscribe,
} from "@harness/core";
import type { ShadowGit } from "@harness/storage";
import { hydrateTurnsFromJsonlEntries } from "@harness/gateway";
import {
  capturePostTurnSnapshot,
  ensureBaselineSnapshot,
  executeSlashCommand,
  recordPostTurnCheckpoint,
  runWithShadowLock,
  type CheckpointManagerLike,
  type MarketplaceManagerLike,
  type SlashCommandContext,
} from "../cli/commands";

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorPayload {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcErrorPayload;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export interface JsonRpcServerOptions {
  engine: AgentEngine;
  eventBus: EventBus;
  workspaceDir: string;
  defaultSessionId?: SessionId;
  laneScheduler?: LaneScheduler;
  shadowGit?: ShadowGit;
  checkpointManager?: CheckpointManagerLike;
  marketplaceManager?: MarketplaceManagerLike;
  store?: SessionStoreLike;
  tree?: TranscriptTreeLike;
  getTree?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
  compaction?: CompactionPipeline;
  contextBudget?: CompactionBudget;
  currentMode?: ApprovalMode;
  currentModelId?: string;
  onModeChange?: SlashCommandContext["onModeChange"];
  onModelChange?: SlashCommandContext["onModelChange"];
  onPermissionResolve?: (payload: {
    requestId: string;
    decision: PermissionDecision;
    reason?: string;
    scope?: string;
    rulePattern?: string;
  }) => boolean | void | Promise<boolean | void>;
  onDiffResolve?: (payload: {
    sessionId: SessionId;
    path: string;
    hunkId: string;
    resolution: "accepted" | "rejected";
    comment?: string;
  }) => void | Promise<void>;
  permissionTimeoutMs?: number;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  onShutdown?: () => void;
}

const VALID_APPROVAL_MODES = new Set<ApprovalMode>([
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

const VALID_PERMISSION_DECISIONS = new Set<PermissionDecision>([
  "allow",
  "ask",
  "deny",
]);

const VALID_PLUGIN_SCOPES = new Set(["managed", "user", "project", "local"]);

interface PendingRpcPermission {
  requestId: string;
  sessionId: SessionId;
  turnId: TurnId;
  resolve: (decision: PermissionDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Headless stdio line-delimited JSON-RPC 2.0 server that dispatches turns,
 * slash commands, and workspace undo/redo while streaming `EventBus` events
 * as JSON-RPC notifications.
 */
export class JsonRpcServer {
  private readonly engine: AgentEngine;
  private readonly eventBus: EventBus;
  private readonly workspaceDir: string;
  private activeSessionId: SessionId;
  private readonly laneScheduler?: LaneScheduler;
  private readonly shadowGit?: ShadowGit;
  private readonly checkpointManager?: CheckpointManagerLike;
  private readonly marketplaceManager?: MarketplaceManagerLike;
  private readonly store?: SessionStoreLike;
  private readonly tree?: TranscriptTreeLike;
  private readonly getTree?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
  private readonly compaction?: CompactionPipeline;
  private readonly contextBudget?: CompactionBudget;
  private currentMode?: ApprovalMode;
  private currentModelId?: string;
  private readonly onModeChange?: SlashCommandContext["onModeChange"];
  private readonly onModelChange?: SlashCommandContext["onModelChange"];
  private readonly onPermissionResolve?: JsonRpcServerOptions["onPermissionResolve"];
  private readonly onDiffResolve?: JsonRpcServerOptions["onDiffResolve"];
  private readonly permissionTimeoutMs: number;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly onShutdown?: () => void;

  private started = false;
  private closed = false;
  private buffer = "";
  private unsubscribeBus: Unsubscribe | null = null;
  private readonly activeTurns = new Map<SessionId, Set<AbortController>>();
  private readonly pendingDispatches = new Map<SessionId, Set<Promise<void>>>();
  private readonly pendingPermissions = new Map<string, PendingRpcPermission>();
  private readonly pending = new Set<Promise<void>>();
  private closeResolvers: Array<() => void> = [];
  private onDataHandler: ((chunk: Buffer | string) => void) | null = null;
  private onEndHandler: (() => void) | null = null;
  private onDrainHandler: (() => void) | null = null;
  private draining = false;
  private readonly writeQueue: Array<{ line: string; droppable: boolean }> = [];
  private drainWaiters: Array<() => void> = [];

  constructor(options: JsonRpcServerOptions) {
    this.engine = options.engine;
    this.eventBus = options.eventBus;
    this.workspaceDir = options.workspaceDir;
    this.activeSessionId = options.defaultSessionId ?? "default";
    this.laneScheduler = options.laneScheduler;
    this.shadowGit = options.shadowGit;
    this.checkpointManager = options.checkpointManager;
    this.marketplaceManager = options.marketplaceManager;
    this.store = options.store;
    this.tree = options.tree;
    this.getTree = options.getTree;
    this.compaction = options.compaction;
    this.contextBudget = options.contextBudget;
    this.currentMode =
      options.currentMode ??
      (typeof (options.engine as Partial<AgentEngine>).getApprovalMode ===
      "function"
        ? options.engine.getApprovalMode()
        : undefined);
    this.currentModelId =
      options.currentModelId ??
      (typeof (options.engine as Partial<AgentEngine>).getModelId === "function"
        ? options.engine.getModelId()
        : undefined);
    this.onModeChange = options.onModeChange;
    this.onModelChange = options.onModelChange;
    this.onPermissionResolve = options.onPermissionResolve;
    this.onDiffResolve = options.onDiffResolve;
    this.permissionTimeoutMs = options.permissionTimeoutMs ?? 60_000;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.onShutdown = options.onShutdown;
  }

  /** Starts listening for newline-delimited JSON-RPC requests and streaming EventBus events. */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;

    this.unsubscribeBus = this.eventBus.subscribe("*", (event: HarnessEvent) => {
      this.sendNotification("event", event);
    });

    this.onDataHandler = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.buffer += text;
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.enqueueLine(trimmed);
      }
    };

    this.onEndHandler = () => {
      const trailing = this.buffer.trim();
      this.buffer = "";
      if (trailing) {
        this.enqueueLine(trailing);
      }
      void this.drainAndStop();
    };

    this.onDrainHandler = () => {
      this.flushWriteQueue();
    };
    if (typeof (this.output as { on?: unknown }).on === "function") {
      this.output.on("drain", this.onDrainHandler);
    }

    this.input.on("data", this.onDataHandler);
    this.input.on("end", this.onEndHandler);
    this.input.on("close", this.onEndHandler);
    if (typeof (this.input as { resume?: () => void }).resume === "function") {
      (this.input as { resume: () => void }).resume();
    }
  }

  /** Stops the server immediately, aborting active turns and releasing listeners. */
  stop(): void {
    if (this.closed) return;
    this.closed = true;

    if (this.unsubscribeBus) {
      this.unsubscribeBus();
      this.unsubscribeBus = null;
    }

    if (this.onDataHandler) {
      this.input.off("data", this.onDataHandler);
      this.onDataHandler = null;
    }
    if (this.onEndHandler) {
      this.input.off("end", this.onEndHandler);
      this.input.off("close", this.onEndHandler);
      this.onEndHandler = null;
    }
    if (this.onDrainHandler && typeof (this.output as { off?: unknown }).off === "function") {
      this.output.off("drain", this.onDrainHandler);
    }
    this.onDrainHandler = null;
    this.draining = false;
    this.writeQueue.length = 0;
    for (const resolveDrain of this.drainWaiters.splice(0, this.drainWaiters.length)) {
      resolveDrain();
    }

    for (const [requestId, pendingPerm] of this.pendingPermissions.entries()) {
      clearTimeout(pendingPerm.timer);
      this.pendingPermissions.delete(requestId);
      pendingPerm.resolve("deny");
    }

    for (const controllers of this.activeTurns.values()) {
      for (const controller of controllers) {
        controller.abort();
      }
    }
    this.activeTurns.clear();
    this.pendingDispatches.clear();

    this.onShutdown?.();

    const resolvers = this.closeResolvers.splice(0, this.closeResolvers.length);
    for (const resolve of resolvers) {
      resolve();
    }
  }

  /**
   * Emits a `permission.requested` event and awaits resolution via `permission/resolve`
   * (failing closed to `"deny"` on timeout or server stop).
   */
  requestPermission(request: {
    requestId?: string;
    sessionId: SessionId;
    turnId: TurnId;
    toolName: string;
    args: Record<string, unknown>;
    reason?: string;
    timeoutMs?: number;
  }): Promise<PermissionDecision> {
    const requestId = request.requestId ?? crypto.randomUUID();
    const timeoutMs = request.timeoutMs ?? this.permissionTimeoutMs;

    this.eventBus.emit({
      type: "permission.requested",
      sessionId: request.sessionId,
      turnId: request.turnId,
      requestId,
      toolName: request.toolName,
      args: request.args,
      reason: request.reason,
      timestamp: Date.now(),
    });

    return new Promise<PermissionDecision>((resolve) => {
      const timer = setTimeout(() => {
        const pendingPerm = this.pendingPermissions.get(requestId);
        if (!pendingPerm) return;
        this.pendingPermissions.delete(requestId);
        this.eventBus.emit({
          type: "permission.resolved",
          sessionId: pendingPerm.sessionId,
          turnId: pendingPerm.turnId,
          requestId,
          decision: "deny",
          timestamp: Date.now(),
        });
        pendingPerm.resolve("deny");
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

  private async applyModeChange(
    nextMode: ApprovalMode,
    sessionId: SessionId,
  ): Promise<{ ok: boolean; message?: string } | undefined> {
    if (this.onModeChange) {
      const res = await this.onModeChange(nextMode);
      if (res && typeof res === "object" && res.ok === false) {
        return res;
      }
      this.currentMode = nextMode;
      return res ?? undefined;
    }
    if (
      typeof (this.engine as Partial<AgentEngine>).setApprovalMode === "function"
    ) {
      this.engine.setApprovalMode(nextMode, sessionId);
    }
    this.currentMode = nextMode;
    return undefined;
  }

  private async applyModelChange(
    nextModelId: string,
    sessionId: SessionId,
  ): Promise<{ ok: boolean; message?: string; modelId?: string } | undefined> {
    if (this.onModelChange) {
      const res = await this.onModelChange(nextModelId);
      if (res && typeof res === "object" && res.ok === false) {
        return res;
      }
      this.currentModelId =
        (res && typeof res === "object" && res.modelId) || nextModelId;
      return res ?? undefined;
    }
    if (typeof (this.engine as Partial<AgentEngine>).setModel === "function") {
      this.engine.setModel(nextModelId, sessionId);
      this.currentModelId =
        typeof (this.engine as Partial<AgentEngine>).getModelId === "function"
          ? this.engine.getModelId()
          : nextModelId;
    } else {
      this.currentModelId = nextModelId;
    }
    return undefined;
  }

  /** Resolves once the server shuts down or reaches EOF after draining in-flight requests. */
  waitUntilClosed(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.closeResolvers.push(resolve);
    });
  }

  private enqueueLine(line: string): void {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pending.add(gate);
    void this.handleLine(line, gate).finally(() => {
      this.pending.delete(gate);
      release();
    });
  }

  private async drainAndStop(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
    if (!this.closed && (this.draining || this.writeQueue.length > 0)) {
      await Promise.race([
        new Promise<void>((resolve) => {
          this.drainWaiters.push(resolve);
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
      ]);
    }
    this.stop();
  }

  private flushWriteQueue(): void {
    if (this.closed) {
      this.writeQueue.length = 0;
      this.draining = false;
      for (const resolveDrain of this.drainWaiters.splice(0, this.drainWaiters.length)) {
        resolveDrain();
      }
      return;
    }
    while (this.writeQueue.length > 0) {
      const next = this.writeQueue.shift()!;
      const canContinue = this.output.write(next.line);
      if (!canContinue) {
        this.draining = true;
        return;
      }
    }
    this.draining = false;
    for (const resolveDrain of this.drainWaiters.splice(0, this.drainWaiters.length)) {
      resolveDrain();
    }
  }

  private writeMessage(msg: JsonRpcResponse | JsonRpcNotification): void {
    if (this.closed) return;
    const line = `${JSON.stringify(msg)}\n`;
    const isNotification = "method" in msg && !("id" in msg);
    if (this.draining) {
      if (this.writeQueue.length >= 10_000) {
        const dropIdx = this.writeQueue.findIndex((item) => item.droppable);
        if (dropIdx !== -1) {
          this.writeQueue.splice(dropIdx, 1);
        } else if (isNotification) {
          return;
        } else {
          this.writeQueue.shift();
        }
      }
      this.writeQueue.push({ line, droppable: isNotification });
      return;
    }
    const ok = this.output.write(line);
    if (ok === false) {
      this.draining = true;
    }
  }

  private sendResult(id: JsonRpcId, result: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", id, result });
  }

  private sendError(
    id: JsonRpcId,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    this.writeMessage({
      jsonrpc: "2.0",
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    });
  }

  private sendNotification(method: string, params?: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  /** Parses and dispatches a single JSON-RPC 2.0 line. */
  async handleLine(line: string, selfGate?: Promise<void>): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.sendError(
        null,
        JSON_RPC_ERRORS.PARSE_ERROR,
        "Parse error",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    if (!isRecord(parsed)) {
      this.sendError(null, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
      return;
    }

    const hasId = "id" in parsed && parsed.id !== undefined;
    const id: JsonRpcId =
      typeof parsed.id === "string" ||
      typeof parsed.id === "number" ||
      parsed.id === null
        ? parsed.id
        : null;

    if (
      parsed.jsonrpc !== "2.0" ||
      typeof parsed.method !== "string" ||
      parsed.method.length === 0
    ) {
      if (hasId) {
        this.sendError(id, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
      }
      return;
    }

    if (
      parsed.params !== undefined &&
      !isRecord(parsed.params)
    ) {
      if (hasId) {
        this.sendError(
          id,
          JSON_RPC_ERRORS.INVALID_PARAMS,
          "params must be a JSON object",
        );
      }
      return;
    }

    const params = parsed.params ?? {};

    try {
      const result = await this.dispatchMethod(
        parsed.method,
        params,
        selfGate,
      );
      if (hasId) {
        this.sendResult(id, result);
      }
      if (parsed.method === "shutdown") {
        this.stop();
      }
    } catch (err) {
      if (!hasId) return;
      if (err instanceof RpcMethodError) {
        this.sendError(id, err.code, err.message, err.data);
      } else {
        this.sendError(
          id,
          JSON_RPC_ERRORS.INTERNAL_ERROR,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  private async dispatchMethod(
    method: string,
    params: Record<string, unknown>,
    selfGate?: Promise<void>,
  ): Promise<unknown> {
    switch (method) {
      case "ping": {
        return { ok: true, timestamp: Date.now() };
      }

      case "session/turns": {
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;
        const tree = this.getTree ? await this.getTree(sessionId) : this.tree;
        const headEntryId =
          (await this.store?.getSession(sessionId))?.headEntryId ?? null;
        let entries: readonly {
          id: string;
          timestamp: number;
          data: Record<string, unknown>;
        }[] = [];
        if (tree && headEntryId) {
          try {
            entries = await tree.getBranch(headEntryId);
          } catch {
            entries = [];
          }
        }
        const turns = hydrateTurnsFromJsonlEntries(sessionId, entries);
        return { ok: true, sessionId, turns };
      }

      case "shutdown": {
        const prior = [...this.pending].filter((p) => p !== selfGate);
        if (prior.length > 0) {
          await Promise.allSettled(prior);
        }
        return { ok: true };
      }

      case "turn.run": {
        const input = params.input;
        if (typeof input !== "string" || input.length === 0) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "turn.run requires a non-empty string 'input'",
          );
        }

        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;
        const workspaceDir =
          typeof params.workspaceDir === "string" &&
          params.workspaceDir.length > 0
            ? params.workspaceDir
            : this.workspaceDir;
        const channel: ChannelSource =
          typeof params.channel === "string" && params.channel.length > 0
            ? (params.channel as ChannelSource)
            : "rpc";
        const maxSteps =
          typeof params.maxSteps === "number" ? params.maxSteps : undefined;

        const controller = new AbortController();
        let controllers = this.activeTurns.get(sessionId);
        if (!controllers) {
          controllers = new Set();
          this.activeTurns.set(sessionId, controllers);
        }
        controllers.add(controller);

        let releaseDispatch!: () => void;
        const dispatchGate = new Promise<void>((resolve) => {
          releaseDispatch = resolve;
        });
        let gates = this.pendingDispatches.get(sessionId);
        if (!gates) {
          gates = new Set();
          this.pendingDispatches.set(sessionId, gates);
        }
        gates.add(dispatchGate);

        try {
          const preTurnCommitHash = await ensureBaselineSnapshot(
            this.shadowGit,
            workspaceDir,
          );
          if (controller.signal.aborted) {
            throw new Error("Turn cancelled");
          }
          const turnPromise = this.engine.runTurn(sessionId, input, {
            channel,
            workspaceDir,
            abortSignal: controller.signal,
            maxSteps,
            contextBudget: this.contextBudget,
          });
          releaseDispatch();
          const result = await turnPromise;
          if (controller.signal.aborted) {
            throw new Error("Turn cancelled");
          }
          const postTurnCommitHash = await capturePostTurnSnapshot(
            this.shadowGit,
            workspaceDir,
            result.turnId,
          );
          await recordPostTurnCheckpoint({
            checkpointManager: this.checkpointManager,
            store: this.store,
            sessionId,
            promptPreview: input,
            preTurnCommitHash,
            postTurnCommitHash,
            workspaceDir,
          });
          return result;
        } finally {
          releaseDispatch();
          gates.delete(dispatchGate);
          if (gates.size === 0) {
            this.pendingDispatches.delete(sessionId);
          }
          controllers.delete(controller);
          if (controllers.size === 0) {
            this.activeTurns.delete(sessionId);
          }
        }
      }

      case "turn.steer": {
        if (!this.laneScheduler) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INTERNAL_ERROR,
            "LaneScheduler is not configured",
          );
        }
        const input = params.input;
        if (typeof input !== "string" || input.trim().length === 0) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "turn.steer requires a non-empty string 'input'",
          );
        }
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;

        const gates = this.pendingDispatches.get(sessionId);
        if (gates && gates.size > 0) {
          await Promise.allSettled([...gates]);
        }

        if (!this.laneScheduler.isActive(sessionId)) {
          return { queued: false, sessionId, reason: "no_active_turn" };
        }

        const steerPromise = this.laneScheduler.enqueue(
          sessionId,
          () => input,
          "steer",
          { payload: input },
        );

        let immediateError: unknown;
        let hasImmediateError = false;
        let resolvedEarly = false;

        const tracked = steerPromise.then(
          () => {
            resolvedEarly = true;
          },
          (err: unknown) => {
            hasImmediateError = true;
            immediateError = err;
            return err;
          },
        );

        // Yield one microtask so synchronous/immediate enqueue rejections (e.g. QueueOverflowError)
        // surface cleanly before returning `{ queued: true }`.
        await Promise.resolve();
        if (hasImmediateError) {
          throw immediateError instanceof RpcMethodError
            ? immediateError
            : new RpcMethodError(
                JSON_RPC_ERRORS.INTERNAL_ERROR,
                immediateError instanceof Error
                  ? immediateError.message
                  : String(immediateError),
              );
        }

        // Surface deferred async rejections (e.g. LaneDisposedError mid-turn) via error notification.
        if (!resolvedEarly) {
          void tracked.then((maybeErr) => {
            if (hasImmediateError && !this.closed) {
              this.sendNotification("error", {
                sessionId,
                message:
                  maybeErr instanceof Error ? maybeErr.message : String(maybeErr),
              });
            }
          });
        }
        return { queued: true, sessionId };
      }

      case "turn.cancel": {
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;
        const controllers = this.activeTurns.get(sessionId);
        if (!controllers || controllers.size === 0) {
          return { cancelled: false, sessionId };
        }
        for (const controller of controllers) {
          controller.abort();
        }
        return { cancelled: true, sessionId };
      }

      case "command": {
        const command = params.command;
        if (typeof command !== "string" || command.trim().length === 0) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "command requires a non-empty string 'command'",
          );
        }
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;

        return executeSlashCommand(command, {
          sessionId,
          workspaceDir: this.workspaceDir,
          shadowGit: this.shadowGit,
          checkpointManager: this.checkpointManager,
          marketplaceManager: this.marketplaceManager,
          store: this.store,
          tree: this.tree,
          getTree: this.getTree,
          compaction: this.compaction,
          eventBus: this.eventBus,
          contextBudget: this.contextBudget,
          currentMode:
            this.currentMode ??
            (typeof (this.engine as Partial<AgentEngine>).getApprovalMode ===
            "function"
              ? this.engine.getApprovalMode()
              : undefined),
          currentModelId:
            this.currentModelId ??
            (typeof (this.engine as Partial<AgentEngine>).getModelId ===
            "function"
              ? this.engine.getModelId()
              : undefined),
          onModeChange: (nextMode) => this.applyModeChange(nextMode, sessionId),
          onModelChange: (nextModelId) =>
            this.applyModelChange(nextModelId, sessionId),
          onSessionChange: (newSessionId) => {
            if (sessionId === this.activeSessionId) {
              this.activeSessionId = newSessionId;
            }
          },
        });
      }

      case "workspace.undo": {
        return executeSlashCommand("/undo", {
          sessionId: this.activeSessionId,
          workspaceDir: this.workspaceDir,
          shadowGit: this.shadowGit,
          eventBus: this.eventBus,
        });
      }

      case "workspace.redo": {
        return executeSlashCommand("/redo", {
          sessionId: this.activeSessionId,
          workspaceDir: this.workspaceDir,
          shadowGit: this.shadowGit,
          eventBus: this.eventBus,
        });
      }

      case "session.compact": {
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;
        return executeSlashCommand("/compact", {
          sessionId,
          workspaceDir: this.workspaceDir,
          store: this.store,
          tree: this.tree,
          getTree: this.getTree,
          compaction: this.compaction,
          eventBus: this.eventBus,
          contextBudget: this.contextBudget,
        });
      }

      case "session.handoff": {
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;
        return executeSlashCommand("/handoff", {
          sessionId,
          workspaceDir: this.workspaceDir,
          store: this.store,
          tree: this.tree,
          getTree: this.getTree,
          compaction: this.compaction,
          eventBus: this.eventBus,
          contextBudget: this.contextBudget,
          onSessionChange: (newSessionId) => {
            if (sessionId === this.activeSessionId) {
              this.activeSessionId = newSessionId;
            }
          },
        });
      }

      case "session.history": {
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;
        const shadowGit = this.shadowGit;
        const shadowHistory = shadowGit
          ? await runWithShadowLock(shadowGit, () => shadowGit.getHistory())
          : null;
        const tree = this.getTree ? await this.getTree(sessionId) : this.tree;
        const headEntryId =
          (await this.store?.getSession(sessionId))?.headEntryId ?? null;
        const entries =
          tree && headEntryId ? await tree.getBranch(headEntryId) : [];
        return {
          sessionId,
          headEntryId,
          entries,
          shadowHistory,
        };
      }

      case "mode/set": {
        const rawMode = params.mode;
        if (
          typeof rawMode !== "string" ||
          !VALID_APPROVAL_MODES.has(rawMode as ApprovalMode)
        ) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "mode/set requires valid mode ('manual' | 'agent_auto' | 'classifier_auto' | 'full_auto')",
          );
        }
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;
        const mode = rawMode as ApprovalMode;
        const res = await this.applyModeChange(mode, sessionId);
        if (res && res.ok === false) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INTERNAL_ERROR,
            res.message ?? `Failed to switch approval mode to ${mode}`,
          );
        }
        return { ok: true, sessionId, mode };
      }

      case "model/set": {
        const rawModelId = params.modelId;
        if (typeof rawModelId !== "string" || rawModelId.trim().length === 0) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "model/set requires a non-empty string 'modelId'",
          );
        }
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;
        const trimmedModelId = rawModelId.trim();
        const res = await this.applyModelChange(trimmedModelId, sessionId);
        if (res && res.ok === false) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INTERNAL_ERROR,
            res.message ?? `Failed to switch model to ${trimmedModelId}`,
          );
        }
        return {
          ok: true,
          sessionId,
          modelId: this.currentModelId ?? trimmedModelId,
        };
      }

      case "checkpoint/list": {
        if (!this.checkpointManager) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INTERNAL_ERROR,
            "CheckpointManager is not configured",
          );
        }
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;
        const checkpoints = await this.checkpointManager.listCheckpoints(sessionId);
        return { ok: true, sessionId, checkpoints };
      }

      case "checkpoint/rewind": {
        if (!this.checkpointManager) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INTERNAL_ERROR,
            "CheckpointManager is not configured",
          );
        }
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : this.activeSessionId;
        const checkpointId =
          typeof params.checkpointId === "string"
            ? params.checkpointId
            : typeof params.targetCheckpointId === "string"
              ? params.targetCheckpointId
              : "";
        if (!checkpointId) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "checkpoint/rewind requires non-empty 'checkpointId'",
          );
        }
        const rawScope = params.scope;
        const scope: RewindScope =
          rawScope === undefined ? "both" : (rawScope as RewindScope);
        if (!VALID_REWIND_SCOPES.has(scope)) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "checkpoint/rewind scope must be 'both', 'conversation', or 'workspace'",
          );
        }
        return this.checkpointManager.rewind(sessionId, checkpointId, scope);
      }

      case "permission/resolve": {
        const requestId =
          typeof params.requestId === "string" ? params.requestId : "";
        const decision = params.decision;
        const reason =
          typeof params.reason === "string" ? params.reason : undefined;
        const scope =
          typeof params.scope === "string" && params.scope.trim().length > 0
            ? params.scope.trim()
            : undefined;
        const rulePattern =
          typeof params.rulePattern === "string" && params.rulePattern.trim().length > 0
            ? params.rulePattern.trim()
            : undefined;
        if (
          !requestId ||
          typeof decision !== "string" ||
          !VALID_PERMISSION_DECISIONS.has(decision as PermissionDecision) ||
          (params.reason !== undefined && typeof params.reason !== "string") ||
          (params.scope !== undefined &&
            (typeof params.scope !== "string" || params.scope.trim().length === 0)) ||
          (params.rulePattern !== undefined &&
            (typeof params.rulePattern !== "string" || params.rulePattern.trim().length === 0))
        ) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "permission/resolve requires string 'requestId', decision ('allow' | 'ask' | 'deny'), and optional string 'reason', 'scope', and 'rulePattern'",
          );
        }

        const typedDecision = decision as PermissionDecision;
        const pendingPerm = this.pendingPermissions.get(requestId);
        if (pendingPerm) {
          clearTimeout(pendingPerm.timer);
          this.pendingPermissions.delete(requestId);
          this.eventBus.emit({
            type: "permission.resolved",
            sessionId: pendingPerm.sessionId,
            turnId: pendingPerm.turnId,
            requestId,
            decision: typedDecision,
            timestamp: Date.now(),
          });
          pendingPerm.resolve(typedDecision);
          return {
            ok: true,
            resolved: true,
            requestId,
            decision: typedDecision,
            ...(reason !== undefined ? { reason } : {}),
            ...(scope !== undefined ? { scope } : {}),
            ...(rulePattern !== undefined ? { rulePattern } : {}),
          };
        }

        if (this.onPermissionResolve) {
          const cbResult = await this.onPermissionResolve({
            requestId,
            decision: typedDecision,
            ...(reason !== undefined ? { reason } : {}),
            ...(scope !== undefined ? { scope } : {}),
            ...(rulePattern !== undefined ? { rulePattern } : {}),
          });
          const resolved = cbResult !== false;
          return {
            ok: resolved,
            resolved,
            requestId,
            decision: typedDecision,
            ...(reason !== undefined ? { reason } : {}),
            ...(scope !== undefined ? { scope } : {}),
            ...(rulePattern !== undefined ? { rulePattern } : {}),
          };
        }

        return {
          ok: false,
          resolved: false,
          requestId,
          decision: typedDecision,
          ...(reason !== undefined ? { reason } : {}),
          ...(scope !== undefined ? { scope } : {}),
          ...(rulePattern !== undefined ? { rulePattern } : {}),
        };
      }

      case "marketplace/install": {
        if (!this.marketplaceManager) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INTERNAL_ERROR,
            "MarketplaceManager is not configured",
          );
        }
        const id =
          typeof params.id === "string"
            ? params.id.trim()
            : typeof params.pluginId === "string"
              ? params.pluginId.trim()
              : "";
        if (!id) {
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "marketplace/install requires non-empty string 'id'",
          );
        }
        let scope: "managed" | "user" | "project" | "local" | undefined;
        if (params.scope !== undefined) {
          if (
            typeof params.scope !== "string" ||
            !VALID_PLUGIN_SCOPES.has(params.scope)
          ) {
            throw new RpcMethodError(
              JSON_RPC_ERRORS.INVALID_PARAMS,
              "marketplace/install scope must be 'user', 'project', 'local', or 'managed'",
            );
          }
          scope = params.scope as "managed" | "user" | "project" | "local";
        }
        const projectPath =
          typeof params.projectPath === "string" &&
          params.projectPath.length > 0
            ? params.projectPath
            : this.workspaceDir;

        const report = await this.marketplaceManager.installPlugin(id, {
          ...(scope ? { scope } : {}),
          projectPath,
        });
        this.eventBus.emit({
          type: "registry.updated",
          sessionId: "global",
          action: "install",
          targetId: id,
          timestamp: Date.now(),
        });
        return {
          ok: true,
          id,
          scope: scope ?? "user",
          report,
        };
      }

      case "diff/resolve": {
        const sessionId =
          params.sessionId === undefined
            ? this.activeSessionId
            : typeof params.sessionId === "string" &&
                params.sessionId.length > 0
              ? params.sessionId
              : "";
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
          throw new RpcMethodError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "diff/resolve requires sessionId, path, hunkId, and resolution ('accepted' | 'rejected')",
          );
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

        await this.onDiffResolve?.({
          sessionId,
          path,
          hunkId,
          resolution,
          ...(comment !== undefined ? { comment } : {}),
        });

        return {
          ok: true,
          sessionId,
          path,
          hunkId,
          resolution,
          ...(comment !== undefined ? { comment } : {}),
        };
      }

      default: {
        throw new RpcMethodError(
          JSON_RPC_ERRORS.METHOD_NOT_FOUND,
          `Method not found: ${method}`,
        );
      }
    }
  }
}

class RpcMethodError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

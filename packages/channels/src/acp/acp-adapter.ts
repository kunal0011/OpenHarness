import type {
  AgentEngine,
  ApprovalMode,
  EventBus,
  HarnessEvent,
  LaneScheduler,
  PermissionDecision,
  SessionId,
  TokenUsage,
  Unsubscribe,
} from "@harness/core";
import { JSON_RPC_ERRORS, type JsonRpcId } from "../rpc/json-rpc-server";
import type { LspClient } from "./lsp-client";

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

export interface AcpAdapterOptions {
  eventBus: EventBus;
  workspaceDir: string;
  engine?: Pick<AgentEngine, "runTurn"> &
    Partial<Pick<AgentEngine, "setApprovalMode" | "setModel">>;
  laneScheduler?: LaneScheduler;
  lspClient?: LspClient;
  onPrompt?: (ctx: AcpPromptContext) => Promise<AcpPromptResult>;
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

interface PendingClientPermission {
  resolve: (result: AcpRequestPermissionResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

const VALID_MODES = new Set<ApprovalMode>([
  "manual",
  "agent_auto",
  "classifier_auto",
  "full_auto",
]);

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
  private readonly onPrompt?: (ctx: AcpPromptContext) => Promise<AcpPromptResult>;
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
  private readonly pendingClientPermissions = new Map<
    string | number,
    PendingClientPermission
  >();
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
    this.onPrompt = options.onPrompt;
    this.onSetMode = options.onSetMode;
    this.onSetModel = options.onSetModel;
    this.permissionTimeoutMs = options.permissionTimeoutMs ?? 30_000;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.agentName = options.agentName ?? "harness";
    this.agentVersion = options.agentVersion ?? "0.1.0";
    this.onShutdown = options.onShutdown;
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

    for (const controllers of this.activeControllers.values()) {
      for (const ctrl of controllers) {
        ctrl.abort(new Error("ACP adapter shutting down"));
      }
    }
    this.activeControllers.clear();

    for (const [id, pending] of this.pendingClientPermissions.entries()) {
      clearTimeout(pending.timer);
      this.pendingClientPermissions.delete(id);
      pending.resolve({
        decision: "deny",
        disconnected: true,
        reason: "ACP client disconnected before permission response",
      });
    }

    if (this.lspClient) {
      await this.lspClient.shutdown();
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
   * Sends a bidirectional `session/request_permission` JSON-RPC 2.0 request to
   * the connected ACP client and awaits its decision. Fails closed to `"deny"`
   * on timeout, client disconnect, malformed response, or RPC error.
   */
  requestPermission(
    params: AcpRequestPermissionParams,
  ): Promise<AcpRequestPermissionResult> {
    if (this.closed) {
      return Promise.resolve({
        decision: "deny",
        disconnected: true,
        reason: "ACP adapter is closed",
      });
    }

    const requestId = `acp-perm-${this.nextOutboundId++}`;
    const timeoutMs = params.timeoutMs ?? this.permissionTimeoutMs;

    return new Promise<AcpRequestPermissionResult>((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingClientPermissions.get(requestId);
        if (!pending) return;
        this.pendingClientPermissions.delete(requestId);
        pending.resolve({
          decision: "deny",
          timedOut: true,
          reason: `ACP permission request timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);

      this.pendingClientPermissions.set(requestId, { resolve, timer });

      this.writeLine({
        jsonrpc: "2.0",
        id: requestId,
        method: "session/request_permission",
        params: {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: params.toolCallId ?? requestId,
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
      });
    });
  }

  private handleClientResponse(
    id: string | number,
    payload: Record<string, unknown>,
  ): boolean {
    const pending = this.pendingClientPermissions.get(id);
    if (!pending) return false;

    clearTimeout(pending.timer);
    this.pendingClientPermissions.delete(id);

    if (isRecord(payload.error)) {
      pending.resolve({
        decision: "deny",
        reason:
          typeof payload.error.message === "string"
            ? payload.error.message
            : "ACP client returned permission error",
      });
      return true;
    }

    const res = isRecord(payload.result) ? payload.result : {};
    if (res.decision === "allow") {
      pending.resolve({ decision: "allow", scope: "allow_once" });
      return true;
    }
    if (res.decision === "deny") {
      pending.resolve({ decision: "deny", scope: "deny" });
      return true;
    }

    if (isRecord(res.outcome)) {
      if (res.outcome.outcome === "cancelled") {
        pending.resolve({
          decision: "deny",
          scope: "deny",
          reason: "Permission prompt cancelled by ACP client",
        });
        return true;
      }
      if (
        res.outcome.outcome === "selected" &&
        typeof res.outcome.optionId === "string"
      ) {
        const optionId = res.outcome.optionId;
        if (optionId.startsWith("allow")) {
          pending.resolve({
            decision: "allow",
            optionId,
            scope:
              optionId === "allow_always" || optionId === "allow_session"
                ? "allow_session"
                : "allow_once",
          });
          return true;
        }
        pending.resolve({ decision: "deny", optionId, scope: "deny" });
        return true;
      }
    }

    pending.resolve({
      decision: "deny",
      reason: "Unrecognized ACP permission response; failing closed",
    });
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
              image: false,
              audio: false,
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
        return { sessionId };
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

    const session = this.sessions.get(sessionId) ?? {
      sessionId,
      workspaceDir: this.workspaceDir,
      createdAt: Date.now(),
    };
    this.sessions.set(sessionId, session);

    const controller = new AbortController();
    let set = this.activeControllers.get(sessionId);
    if (!set) {
      set = new Set();
      this.activeControllers.set(sessionId, set);
    }
    set.add(controller);

    try {
      const execute = async (): Promise<AcpPromptResult> => {
        const unsub: Unsubscribe = this.eventBus.subscribe(
          { type: "*", sessionId },
          (event: HarnessEvent) => {
            this.forwardEventAsSessionUpdate(sessionId, event);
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
    switch (event.type) {
      case "text.delta": {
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

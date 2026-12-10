import type {
  AgentEngine,
  EventBus,
  HarnessEvent,
  LaneScheduler,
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

export interface AcpAdapterOptions {
  eventBus: EventBus;
  workspaceDir: string;
  engine?: Pick<AgentEngine, "runTurn">;
  laneScheduler?: LaneScheduler;
  lspClient?: LspClient;
  onPrompt?: (ctx: AcpPromptContext) => Promise<AcpPromptResult>;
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
  private readonly engine?: Pick<AgentEngine, "runTurn">;
  private readonly laneScheduler?: LaneScheduler;
  private readonly lspClient?: LspClient;
  private readonly onPrompt?: (ctx: AcpPromptContext) => Promise<AcpPromptResult>;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly agentName: string;
  private readonly agentVersion: string;
  private readonly onShutdown?: () => void;

  private started = false;
  private closed = false;
  private buffer = "";
  private readonly sessions = new Map<SessionId, AcpSessionState>();
  private readonly activeControllers = new Map<SessionId, Set<AbortController>>();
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

  private async handleLine(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.sendError(null, JSON_RPC_ERRORS.PARSE_ERROR, "Parse error");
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

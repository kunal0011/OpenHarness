import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { EventBus, ToolContext } from "@harness/core";
import { ToolRegistry, defineTool } from "@harness/tools";
import type { TokenVault } from "./token-vault";

/** JSON-RPC 2.0 error code indicating MCP URL-mode OAuth/auth elicitation is required. */
export const MCP_URL_ELICITATION_REQUIRED_CODE = -32042;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export class JsonRpcProtocolError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(error: JsonRpcErrorObject) {
    super(error.message);
    this.name = "JsonRpcProtocolError";
    this.code = error.code;
    this.data = error.data;
  }
}

export interface PkceChallenge {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * Generates an OAuth 2.1 PKCE verifier and S256 challenge.
 */
export async function createPkceChallenge(): Promise<PkceChallenge> {
  const verifierBytes = randomBytes(32);
  const codeVerifier = toBase64Url(verifierBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = toBase64Url(new Uint8Array(digest));
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
  };
}

export interface OAuthAuthorizationUrlParams {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes?: string[];
  state: string;
  pkce: PkceChallenge;
  resource?: string;
}

/**
 * Builds an OAuth 2.1 authorization URL with mandatory PKCE S256 parameters.
 */
export function buildOAuthAuthorizationUrl(
  params: OAuthAuthorizationUrlParams,
): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.pkce.codeChallenge);
  url.searchParams.set("code_challenge_method", params.pkce.codeChallengeMethod);
  if (params.scopes && params.scopes.length > 0) {
    url.searchParams.set("scope", params.scopes.join(" "));
  }
  if (params.resource) {
    url.searchParams.set("resource", params.resource);
  }
  return url.toString();
}

export type McpTransportType = "stdio" | "sse" | "http" | "ws";

export interface McpServerConfig {
  name: string;
  transport: McpTransportType;
  /** Required for `stdio` transport. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Required for `http`, `sse`, and `ws` transports. */
  url?: string;
  headers?: Record<string, string>;
  /** Optional TokenVault connector scope for host-side auth injection & redaction. */
  connectorId?: string;
  userId?: string;
  requestTimeoutMs?: number;
}

export interface McpRemoteTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpElicitationRequest {
  elicitationId: string;
  serverName: string;
  toolName: string;
  url: string;
  message?: string;
  connectorId?: string;
  userId?: string;
}

export interface McpElicitationResolution {
  accessToken?: string;
  refreshToken?: string;
  scopes?: string[];
  expiresAt?: number;
  cancelled?: boolean;
  reason?: string;
}

export interface McpManagerOptions {
  registry?: ToolRegistry;
  tokenVault?: TokenVault;
  eventBus?: EventBus;
  onElicitationRequired?: (
    req: McpElicitationRequest,
  ) => void | Promise<void>;
}

interface McpTransport {
  connect(): Promise<void>;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function getAuthHeaders(
  config: McpServerConfig,
  tokenVault?: TokenVault,
): Record<string, string> {
  const headers: Record<string, string> = { ...(config.headers ?? {}) };
  if (tokenVault && config.connectorId && config.userId) {
    const token = tokenVault.getScopedToken(config.connectorId, config.userId);
    if (token && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `${token.tokenType} ${token.accessToken}`;
    }
  }
  return headers;
}

class StdioMcpTransport implements McpTransport {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpcCall>();
  private closed = false;
  private readLoopPromise: Promise<void> | null = null;

  constructor(private readonly config: McpServerConfig) {}

  async connect(): Promise<void> {
    if (!this.config.command) {
      throw new Error(
        `MCP stdio server "${this.config.name}" requires "command"`,
      );
    }
    this.proc = Bun.spawn([this.config.command, ...(this.config.args ?? [])], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      cwd: this.config.cwd,
      env: this.config.env
        ? { ...process.env, ...this.config.env }
        : process.env,
    });

    const stdout = this.proc.stdout;
    if (!stdout || typeof stdout === "number") {
      throw new Error(`Failed to open stdout for MCP server "${this.config.name}"`);
    }

    this.readLoopPromise = this.readStdout(stdout);
  }

  private async readStdout(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of stream) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) {
            continue;
          }
          try {
            const msg = JSON.parse(trimmed) as JsonRpcResponse;
            this.handleMessage(msg);
          } catch {
            // Ignore non-JSON noise on stdout
          }
        }
      }
    } catch {
      // Stream closed
    } finally {
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(
          new Error(`MCP stdio server "${this.config.name}" closed unexpectedly`),
        );
        this.pending.delete(id);
      }
    }
  }

  private handleMessage(msg: JsonRpcResponse): void {
    if (typeof msg.id !== "number") {
      return;
    }
    const pending = this.pending.get(msg.id);
    if (!pending) {
      return;
    }
    this.pending.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error) {
      pending.reject(new JsonRpcProtocolError(msg.error));
    } else {
      pending.resolve(msg.result);
    }
  }

  private writeLine(payload: JsonRpcRequest): void {
    const stdin = this.proc?.stdin;
    if (!stdin || typeof stdin === "number") {
      throw new Error(`MCP stdio server "${this.config.name}" is not connected`);
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
    stdin.flush();
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.closed || !this.proc) {
      return Promise.reject(
        new Error(`MCP stdio server "${this.config.name}" is closed`),
      );
    }
    const id = this.nextId++;
    const timeoutMs = this.config.requestTimeoutMs ?? 30_000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `MCP request "${method}" to "${this.config.name}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeLine({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.closed || !this.proc) {
      return;
    }
    this.writeLine({ jsonrpc: "2.0", method, params });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`MCP server "${this.config.name}" disconnected`));
      this.pending.delete(id);
    }
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // Already exited
      }
      this.proc = null;
    }
    await this.readLoopPromise?.catch(() => {});
  }
}

class HttpMcpTransport implements McpTransport {
  private nextId = 1;
  private sessionId: string | null = null;

  constructor(
    private readonly config: McpServerConfig,
    private readonly tokenVault?: TokenVault,
  ) {}

  async connect(): Promise<void> {
    if (!this.config.url) {
      throw new Error(`MCP HTTP server "${this.config.name}" requires "url"`);
    }
  }

  private async postJsonRpc(
    payload: JsonRpcRequest,
    expectResponse: boolean,
  ): Promise<unknown> {
    const url = this.config.url;
    if (!url) {
      throw new Error(`MCP HTTP server "${this.config.name}" requires "url"`);
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...getAuthHeaders(this.config, this.tokenVault),
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    const returnedSession = res.headers.get("mcp-session-id");
    if (returnedSession) {
      this.sessionId = returnedSession;
    }

    if (!expectResponse) {
      return undefined;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(
        `MCP HTTP request failed (${res.status}): ${errText}`,
      );
    }

    const contentType = res.headers.get("content-type") ?? "";
    let rpcResponse: JsonRpcResponse | null = null;

    if (contentType.includes("text/event-stream")) {
      const text = await res.text();
      for (const line of text.split("\n")) {
        if (line.startsWith("data:")) {
          const data = line.slice(5).trim();
          if (data) {
            rpcResponse = JSON.parse(data) as JsonRpcResponse;
          }
        }
      }
    } else {
      rpcResponse = (await res.json()) as JsonRpcResponse;
    }

    if (!rpcResponse) {
      return undefined;
    }
    if (rpcResponse.error) {
      throw new JsonRpcProtocolError(rpcResponse.error);
    }
    return rpcResponse.result;
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return this.postJsonRpc({ jsonrpc: "2.0", id, method, params }, true);
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    await this.postJsonRpc({ jsonrpc: "2.0", method, params }, false);
  }

  async close(): Promise<void> {
    this.sessionId = null;
  }
}

class SseMcpTransport implements McpTransport {
  private nextId = 1;
  private postEndpoint: string | null = null;
  private abortController: AbortController | null = null;
  private readonly pending = new Map<number, PendingRpcCall>();
  private resolveEndpoint: ((endpoint: string) => void) | null = null;
  private rejectEndpoint: ((err: Error) => void) | null = null;

  constructor(
    private readonly config: McpServerConfig,
    private readonly tokenVault?: TokenVault,
  ) {}

  async connect(): Promise<void> {
    if (!this.config.url) {
      throw new Error(`MCP SSE server "${this.config.name}" requires "url"`);
    }
    this.postEndpoint = null;
    this.abortController = new AbortController();

    const res = await fetch(this.config.url, {
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        ...getAuthHeaders(this.config, this.tokenVault),
      },
      signal: this.abortController.signal,
    });

    if (!res.ok || !res.body) {
      throw new Error(
        `MCP SSE connection to "${this.config.name}" failed (${res.status})`,
      );
    }

    const endpointTimeoutMs = Math.min(
      this.config.requestTimeoutMs ?? 30_000,
      5_000,
    );
    const endpointPromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.resolveEndpoint = null;
        this.rejectEndpoint = null;
        reject(
          new Error(
            `MCP SSE server "${this.config.name}" did not emit "endpoint" event within ${endpointTimeoutMs}ms`,
          ),
        );
      }, endpointTimeoutMs);

      this.resolveEndpoint = (endpoint: string) => {
        clearTimeout(timer);
        this.resolveEndpoint = null;
        this.rejectEndpoint = null;
        resolve(endpoint);
      };
      this.rejectEndpoint = (err: Error) => {
        clearTimeout(timer);
        this.resolveEndpoint = null;
        this.rejectEndpoint = null;
        reject(err);
      };
    });

    void this.consumeStream(res.body, this.config.url);

    try {
      this.postEndpoint = await endpointPromise;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private async consumeStream(
    stream: ReadableStream<Uint8Array>,
    baseUrl: string,
  ): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    let currentEvent = "message";

    try {
      for await (const chunk of stream) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const rawLine of lines) {
          const line = rawLine.trimEnd();
          if (line === "") {
            currentEvent = "message";
            continue;
          }
          if (line.startsWith("event:")) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            const data = line.slice(5).trim();
            if (currentEvent === "endpoint" && data) {
              const resolved = new URL(data, baseUrl).toString();
              this.postEndpoint = resolved;
              this.resolveEndpoint?.(resolved);
            } else if (data) {
              try {
                const msg = JSON.parse(data) as JsonRpcResponse;
                if (typeof msg.id === "number") {
                  const pending = this.pending.get(msg.id);
                  if (pending) {
                    this.pending.delete(msg.id);
                    clearTimeout(pending.timer);
                    if (msg.error) {
                      pending.reject(new JsonRpcProtocolError(msg.error));
                    } else {
                      pending.resolve(msg.result);
                    }
                  }
                }
              } catch {
                // Ignore non-JSON SSE data
              }
            }
          }
        }
      }
    } catch {
      // Aborted or closed
    } finally {
      this.rejectEndpoint?.(
        new Error(
          `MCP SSE stream "${this.config.name}" closed before emitting "endpoint" event`,
        ),
      );
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(
          new Error(`MCP SSE server "${this.config.name}" stream closed`),
        );
        this.pending.delete(id);
      }
    }
  }

  private clearPending(id: number): void {
    const pending = this.pending.get(id);
    if (pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
    }
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    const endpoint = this.postEndpoint ?? this.config.url;
    if (!endpoint) {
      throw new Error(`MCP SSE server "${this.config.name}" is not connected`);
    }
    const id = this.nextId++;
    const timeoutMs = this.config.requestTimeoutMs ?? 30_000;

    const responsePromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP SSE request "${method}" timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });

    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...getAuthHeaders(this.config, this.tokenVault),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
    } catch (err) {
      this.clearPending(id);
      throw err;
    }

    if (!res.ok) {
      this.clearPending(id);
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(
        `MCP SSE POST request "${method}" failed (${res.status}): ${errText}`,
      );
    }

    // Some SSE servers return JSON directly in POST body rather than over SSE stream
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const rpc = (await res.json()) as JsonRpcResponse;
      this.clearPending(id);
      if (rpc.error) {
        throw new JsonRpcProtocolError(rpc.error);
      }
      return rpc.result;
    }

    return responsePromise;
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const endpoint = this.postEndpoint ?? this.config.url;
    if (!endpoint) {
      return;
    }
    await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...getAuthHeaders(this.config, this.tokenVault),
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
    });
  }

  async close(): Promise<void> {
    this.abortController?.abort();
    this.abortController = null;
    this.rejectEndpoint?.(
      new Error(`MCP SSE server "${this.config.name}" closed`),
    );
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`MCP SSE server "${this.config.name}" closed`));
      this.pending.delete(id);
    }
  }
}

class WsMcpTransport implements McpTransport {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpcCall>();

  constructor(
    private readonly config: McpServerConfig,
    private readonly tokenVault?: TokenVault,
  ) {}

  connect(): Promise<void> {
    if (!this.config.url) {
      return Promise.reject(
        new Error(`MCP WS server "${this.config.name}" requires "url"`),
      );
    }
    const url = this.config.url;
    const headers = getAuthHeaders(this.config, this.tokenVault);
    return new Promise((resolve, reject) => {
      const ws =
        Object.keys(headers).length > 0
          ? new WebSocket(url, { headers })
          : new WebSocket(url);
      this.ws = ws;

      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener(
        "error",
        () => reject(new Error(`Failed to connect WebSocket to ${url}`)),
        { once: true },
      );
      ws.addEventListener("message", (event) => {
        try {
          const text =
            typeof event.data === "string" ? event.data : String(event.data);
          const msg = JSON.parse(text) as JsonRpcResponse;
          if (typeof msg.id === "number") {
            const pending = this.pending.get(msg.id);
            if (pending) {
              this.pending.delete(msg.id);
              clearTimeout(pending.timer);
              if (msg.error) {
                pending.reject(new JsonRpcProtocolError(msg.error));
              } else {
                pending.resolve(msg.result);
              }
            }
          }
        } catch {
          // Ignore malformed WS frame
        }
      });
      ws.addEventListener("close", () => {
        for (const [id, pending] of this.pending) {
          clearTimeout(pending.timer);
          pending.reject(
            new Error(`MCP WS server "${this.config.name}" closed`),
          );
          this.pending.delete(id);
        }
      });
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error(`MCP WS server "${this.config.name}" is not open`),
      );
    }
    const id = this.nextId++;
    const timeoutMs = this.config.requestTimeoutMs ?? 30_000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP WS request "${method}" timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
    }
  }

  async close(): Promise<void> {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

interface ConnectedMcpServer {
  config: McpServerConfig;
  transport: McpTransport;
  registeredToolNames: string[];
}

interface PendingElicitation {
  request: McpElicitationRequest;
  resolve: (resolution: McpElicitationResolution) => void;
  reject: (err: Error) => void;
}

function extractMcpText(result: unknown): {
  text: string;
  content: unknown[];
  isError: boolean;
} {
  if (typeof result === "object" && result !== null) {
    const record = result as Record<string, unknown>;
    const content = Array.isArray(record.content) ? record.content : [];
    const textParts: string[] = [];
    for (const item of content) {
      if (
        typeof item === "object" &&
        item !== null &&
        (item as Record<string, unknown>).type === "text" &&
        typeof (item as Record<string, unknown>).text === "string"
      ) {
        textParts.push((item as Record<string, unknown>).text as string);
      }
    }
    const text =
      textParts.length > 0 ? textParts.join("\n") : JSON.stringify(result);
    return {
      text,
      content,
      isError: Boolean(record.isError),
    };
  }
  return {
    text: String(result ?? ""),
    content: [],
    isError: false,
  };
}

/**
 * Manages MCP client connections (`stdio`, `sse`, Streamable HTTP, `ws`),
 * registers discovered tools into {@link ToolRegistry} as `deferred: true`
 * (discoverable via `ToolSearch`), handles JSON-RPC `-32042` URL-mode OAuth
 * elicitation pause/resume, and redacts secrets via {@link TokenVault}.
 */
export class McpManager {
  private readonly registry: ToolRegistry;
  private readonly tokenVault?: TokenVault;
  private readonly eventBus?: EventBus;
  private readonly onElicitationRequired?: (
    req: McpElicitationRequest,
  ) => void | Promise<void>;
  private readonly servers = new Map<string, ConnectedMcpServer>();
  private readonly pendingElicitations = new Map<string, PendingElicitation>();

  constructor(options: McpManagerOptions = {}) {
    this.registry = options.registry ?? new ToolRegistry();
    this.tokenVault = options.tokenVault;
    this.eventBus = options.eventBus;
    this.onElicitationRequired = options.onElicitationRequired;
  }

  getRegistry(): ToolRegistry {
    return this.registry;
  }

  listServers(): string[] {
    return Array.from(this.servers.keys());
  }

  listPendingElicitations(): McpElicitationRequest[] {
    return Array.from(this.pendingElicitations.values()).map((p) => p.request);
  }

  private createTransport(config: McpServerConfig): McpTransport {
    switch (config.transport) {
      case "stdio":
        return new StdioMcpTransport(config);
      case "http":
        return new HttpMcpTransport(config, this.tokenVault);
      case "sse":
        return new SseMcpTransport(config, this.tokenVault);
      case "ws":
        return new WsMcpTransport(config, this.tokenVault);
    }
  }

  private redactError(err: unknown): Error {
    if (!this.tokenVault) {
      return err instanceof Error ? err : new Error(String(err));
    }
    if (err instanceof JsonRpcProtocolError) {
      return new JsonRpcProtocolError({
        code: err.code,
        message: this.tokenVault.redact(err.message),
        data:
          err.data !== undefined
            ? this.tokenVault.redactObject(err.data)
            : undefined,
      });
    }
    if (err instanceof Error) {
      const redacted = new Error(this.tokenVault.redact(err.message));
      redacted.name = err.name;
      return redacted;
    }
    return new Error(this.tokenVault.redact(String(err)));
  }

  async connect(config: McpServerConfig): Promise<string[]> {
    if (this.servers.has(config.name)) {
      await this.disconnect(config.name);
    }

    const transport = this.createTransport(config);
    await transport.connect();

    let remoteTools: McpRemoteTool[] = [];
    try {
      await transport.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {
          elicitation: { url: {} },
        },
        clientInfo: {
          name: "harness",
          version: "0.1.0",
        },
      });
      await transport.notify("notifications/initialized");

      const listResult = (await transport.request("tools/list")) as
        | { tools?: McpRemoteTool[] }
        | undefined;
      remoteTools = Array.isArray(listResult?.tools) ? listResult.tools : [];
    } catch (err) {
      await transport.close().catch(() => {});
      throw this.redactError(err);
    }

    const registeredToolNames: string[] = [];
    for (const remoteTool of remoteTools) {
      const qualifiedName = `${config.name}__${remoteTool.name}`;
      const toolDef = defineTool({
        name: qualifiedName,
        description:
          remoteTool.description ??
          `MCP tool "${remoteTool.name}" from server "${config.name}"`,
        inputSchema: z.record(z.unknown()),
        deferred: true,
        permission: "ask",
        isReadOnly: false,
        isConcurrencySafe: false,
        execute: (args, context) =>
          this.invokeRemoteTool(config, transport, remoteTool.name, args, context),
      });

      this.registry.register(toolDef, { overwrite: true });
      registeredToolNames.push(qualifiedName);
    }

    this.servers.set(config.name, {
      config,
      transport,
      registeredToolNames,
    });

    return registeredToolNames;
  }

  private async invokeRemoteTool(
    config: McpServerConfig,
    transport: McpTransport,
    remoteToolName: string,
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<{ text: string; content: unknown[]; isError: boolean }> {
    const callOnce = () =>
      transport.request("tools/call", {
        name: remoteToolName,
        arguments: args,
      });

    let rawResult: unknown;
    try {
      rawResult = await callOnce();
    } catch (err) {
      if (
        err instanceof JsonRpcProtocolError &&
        err.code === MCP_URL_ELICITATION_REQUIRED_CODE
      ) {
        const data =
          typeof err.data === "object" && err.data !== null
            ? (err.data as Record<string, unknown>)
            : {};
        const elicitationId =
          typeof data.elicitationId === "string" && data.elicitationId
            ? data.elicitationId
            : randomUUID();
        const url = typeof data.url === "string" ? data.url : "";

        const safeMessage = this.tokenVault
          ? this.tokenVault.redact(err.message)
          : err.message;

        const resolution = await this.waitForElicitation(
          {
            elicitationId,
            serverName: config.name,
            toolName: `${config.name}__${remoteToolName}`,
            url,
            message: safeMessage,
            connectorId: config.connectorId,
            userId: config.userId,
          },
          context,
        );

        if (resolution.cancelled) {
          throw this.redactError(
            new Error(
              resolution.reason ??
                `OAuth elicitation "${elicitationId}" was cancelled`,
            ),
          );
        }

        if (
          resolution.accessToken &&
          this.tokenVault &&
          config.connectorId &&
          config.userId
        ) {
          this.tokenVault.storeToken({
            connectorId: config.connectorId,
            userId: config.userId,
            accessToken: resolution.accessToken,
            refreshToken: resolution.refreshToken,
            scopes: resolution.scopes,
            expiresAt: resolution.expiresAt,
          });
        }

        try {
          rawResult = await callOnce();
        } catch (retryErr) {
          throw this.redactError(retryErr);
        }
      } else {
        throw this.redactError(err);
      }
    }

    const extracted = extractMcpText(rawResult);
    if (this.tokenVault) {
      return {
        text: this.tokenVault.redact(extracted.text),
        content: this.tokenVault.redactObject(extracted.content),
        isError: extracted.isError,
      };
    }
    return extracted;
  }

  private waitForElicitation(
    request: McpElicitationRequest,
    context: ToolContext,
  ): Promise<McpElicitationResolution> {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pendingElicitations.delete(request.elicitationId);
        reject(new Error(`Elicitation "${request.elicitationId}" aborted`));
      };

      if (context.abortSignal.aborted) {
        reject(new Error(`Elicitation "${request.elicitationId}" aborted`));
        return;
      }
      context.abortSignal.addEventListener("abort", onAbort, { once: true });

      this.pendingElicitations.set(request.elicitationId, {
        request,
        resolve: (resolution) => {
          context.abortSignal.removeEventListener("abort", onAbort);
          resolve(resolution);
        },
        reject: (err) => {
          context.abortSignal.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      if (this.eventBus) {
        const safeReason = this.tokenVault
          ? this.tokenVault.redact(
              request.message ?? "MCP URL elicitation required",
            )
          : (request.message ?? "MCP URL elicitation required");
        this.eventBus.emit({
          type: "permission.requested",
          sessionId: context.sessionId,
          turnId: context.turnId,
          requestId: request.elicitationId,
          toolName: request.toolName,
          args: { url: request.url },
          reason: safeReason,
          timestamp: Date.now(),
        });
      }

      if (this.onElicitationRequired) {
        void Promise.resolve(this.onElicitationRequired(request)).catch(
          (err) => {
            const pending = this.pendingElicitations.get(request.elicitationId);
            if (pending) {
              this.pendingElicitations.delete(request.elicitationId);
              pending.reject(
                err instanceof Error ? err : new Error(String(err)),
              );
            }
          },
        );
      }
    });
  }

  /**
   * Resumes a paused `-32042` URL elicitation after user completes OAuth flow.
   */
  async completeElicitation(
    elicitationId: string,
    resolution: McpElicitationResolution = {},
  ): Promise<boolean> {
    const pending = this.pendingElicitations.get(elicitationId);
    if (!pending) {
      return false;
    }
    this.pendingElicitations.delete(elicitationId);
    pending.resolve(resolution);
    return true;
  }

  async cancelElicitation(
    elicitationId: string,
    reason?: string,
  ): Promise<boolean> {
    return this.completeElicitation(elicitationId, {
      cancelled: true,
      reason,
    });
  }

  async disconnect(name: string): Promise<void> {
    const server = this.servers.get(name);
    if (!server) {
      return;
    }
    this.servers.delete(name);

    for (const toolName of server.registeredToolNames) {
      this.registry.unregister(toolName);
    }

    for (const [id, pending] of this.pendingElicitations) {
      if (pending.request.serverName === name) {
        this.pendingElicitations.delete(id);
        pending.reject(new Error(`MCP server "${name}" disconnected`));
      }
    }

    await server.transport.close();
  }

  async disconnectAll(): Promise<void> {
    const names = Array.from(this.servers.keys());
    await Promise.all(names.map((name) => this.disconnect(name)));
  }
}

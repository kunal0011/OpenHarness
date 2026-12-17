import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { jsonSchema } from "ai";
import { z } from "zod";
import type { CanvasEntrypoint, EventBus, ToolContext } from "@harness/core";
import { ToolRegistry, defineTool, type ToolDefinition } from "@harness/tools";
import type { McpOAuthConfig } from "./schemas";
import type { TokenVault } from "./token-vault";
import { WorkspaceTrustStore } from "./trust-policy";

/** Maximum retained stderr tail bytes per stdio MCP server (32 KiB bounded ring buffer). */
export const MAX_STDERR_RING_BYTES = 32 * 1024;

/** Maximum allowed size in bytes for a SEP-1865 MCP App `ui://` HTML resource (10 MiB). */
export const MAX_MCP_APP_HTML_BYTES = 10 * 1024 * 1024;

/** Maximum allowed size in bytes for an MCP tool trajectory payload (1 MiB). */
export const MAX_MCP_TOOL_RESULT_BYTES = 1 * 1024 * 1024;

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
  /** Optional OAuth 2.1 PKCE + token rotation configuration. */
  oauth?: McpOAuthConfig;
  requestTimeoutMs?: number;
  /** Per-server connect + initialize + tools/list timeout in ms (default: 15_000). */
  connectTimeoutMs?: number;
  /** Set by `discoverMcpConfigs` for workspace `.mcp.json` / `.harness/mcp.json` servers requiring workspace trust. */
  originWorkspaceDir?: string;
  /** Home directory associated with `originWorkspaceDir` trust lookup. */
  trustHomeDir?: string;
}

/** Bridged MCP tool definition preserving raw JSON Schema alongside Zod & AI SDK schema. */
export interface McpBridgedToolDefinition
  extends ToolDefinition<z.ZodTypeAny, { text: string; content: unknown[]; isError: boolean }> {
  readonly rawInputSchema: Record<string, unknown>;
  readonly aiSdkInputSchema: ReturnType<typeof jsonSchema>;
  readonly mcpServerName: string;
  readonly mcpRemoteToolName: string;
}

export interface DiscoveredMcpServer {
  config: McpServerConfig;
  source: string;
  trusted?: boolean;
}

export interface DiscoverMcpConfigsOptions {
  /** Additional plugin install directories whose `.mcp.json` or plugin manifest `mcpServers` should be scanned. */
  pluginDirs?: ReadonlyArray<{ pluginId: string; installPath: string }>;
  /** Default connect timeout attached to discovered configs. */
  defaultConnectTimeoutMs?: number;
  /** Explicit WorkspaceTrustStore used to evaluate workspace `.mcp.json` trust. */
  trustStore?: WorkspaceTrustStore;
  /** When true, omit untrusted workspace servers from `servers` and return them in `untrustedServers`. */
  enforceWorkspaceTrust?: boolean;
}

export interface DiscoverMcpConfigsResult {
  servers: DiscoveredMcpServer[];
  warnings: string[];
  untrustedServers?: DiscoveredMcpServer[];
}

export interface McpConnectBatchResult {
  connected: Array<{ name: string; tools: string[] }>;
  failed: Array<{ name: string; error: string }>;
}

/**
 * Wrap external MCP tool output in `<untrusted_external_content source="mcp:<server>">`
 * isolation delimiters, escaping any embedded closing tags.
 */
export function wrapUntrustedMcpContent(
  text: string,
  serverName: string,
): string {
  const safeServer = serverName.replace(/[^a-zA-Z0-9._:-]/g, "_");
  const escaped = text.replace(
    /<\/untrusted_external_content>/gi,
    "&lt;/untrusted_external_content&gt;",
  );
  return `<untrusted_external_content source="mcp:${safeServer}">\n${escaped}\n</untrusted_external_content>`;
}

/**
 * Convert a JSON Schema object from an MCP server's `tools/list` into a faithful
 * Zod schema (preserving property types, required fields, enums, arrays, nested
 * objects, and descriptions) so `ToolRegistry`, `ToolSearch`, and validation never
 * erase remote parameter shapes.
 */
export function jsonSchemaToZod(
  schema?: Record<string, unknown>,
  depth = 0,
): z.ZodTypeAny {
  if (!schema || typeof schema !== "object" || depth > 12) {
    return z.record(z.unknown());
  }

  const description =
    typeof schema.description === "string" ? schema.description : undefined;

  const applyDesc = (zodType: z.ZodTypeAny): z.ZodTypeAny =>
    description ? zodType.describe(description) : zodType;

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const literals = schema.enum;
    if (literals.every((v): v is string => typeof v === "string")) {
      return applyDesc(z.enum(literals as [string, ...string[]]));
    }
    const unionItems = literals.map((v) => z.literal(v as string | number | boolean | null));
    if (unionItems.length === 1) {
      return applyDesc(unionItems[0]!);
    }
    return applyDesc(
      z.union(
        unionItems as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]],
      ),
    );
  }

  const rawType = schema.type;
  const primaryType = Array.isArray(rawType)
    ? rawType.find((t) => t !== "null") ?? rawType[0]
    : rawType;
  const nullable = Array.isArray(rawType) && rawType.includes("null");

  let result: z.ZodTypeAny;
  switch (primaryType) {
    case "string":
      result = z.string();
      break;
    case "number":
      result = z.number();
      break;
    case "integer":
      result = z.number().int();
      break;
    case "boolean":
      result = z.boolean();
      break;
    case "array": {
      const items =
        schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)
          ? jsonSchemaToZod(schema.items as Record<string, unknown>, depth + 1)
          : z.unknown();
      result = z.array(items);
      break;
    }
    case "object":
    default: {
      const props =
        schema.properties &&
        typeof schema.properties === "object" &&
        !Array.isArray(schema.properties)
          ? (schema.properties as Record<string, unknown>)
          : undefined;
      if (props && Object.keys(props).length > 0) {
        const requiredSet = new Set(
          Array.isArray(schema.required)
            ? schema.required.filter((r): r is string => typeof r === "string")
            : [],
        );
        const shape: Record<string, z.ZodTypeAny> = {};
        for (const [key, propSchema] of Object.entries(props)) {
          const propZod =
            propSchema && typeof propSchema === "object"
              ? jsonSchemaToZod(propSchema as Record<string, unknown>, depth + 1)
              : z.unknown();
          shape[key] = requiredSet.has(key) ? propZod : propZod.optional();
        }
        const obj = z.object(shape);
        result =
          schema.additionalProperties === false ? obj.strict() : obj.passthrough();
      } else {
        result = z.record(z.unknown());
      }
      break;
    }
  }

  if (nullable) {
    result = result.nullable();
  }
  return applyDesc(result);
}

function parseRawMcpServerEntry(
  name: string,
  raw: unknown,
  defaultConnectTimeoutMs?: number,
): McpServerConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.disabled === true || obj.enabled === false) {
    return null;
  }

  const rawTransport =
    typeof obj.transport === "string"
      ? obj.transport
      : typeof obj.type === "string"
        ? obj.type
        : undefined;

  let transport: McpTransportType;
  if (
    rawTransport === "stdio" ||
    rawTransport === "http" ||
    rawTransport === "sse" ||
    rawTransport === "ws"
  ) {
    transport = rawTransport;
  } else if (rawTransport === "streamable-http" || rawTransport === "streamable_http") {
    transport = "http";
  } else if (typeof obj.command === "string" && obj.command.trim().length > 0) {
    transport = "stdio";
  } else if (typeof obj.url === "string" && obj.url.trim().length > 0) {
    transport = obj.url.startsWith("ws://") || obj.url.startsWith("wss://")
      ? "ws"
      : "http";
  } else {
    return null;
  }

  const config: McpServerConfig = {
    name,
    transport,
    ...(typeof obj.command === "string" ? { command: obj.command } : {}),
    ...(Array.isArray(obj.args)
      ? { args: obj.args.filter((a): a is string => typeof a === "string") }
      : {}),
    ...(obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)
      ? {
          env: Object.fromEntries(
            Object.entries(obj.env as Record<string, unknown>)
              .filter(([, v]) => typeof v === "string")
              .map(([k, v]) => [k, v as string]),
          ),
        }
      : {}),
    ...(typeof obj.cwd === "string" ? { cwd: obj.cwd } : {}),
    ...(typeof obj.url === "string" ? { url: obj.url } : {}),
    ...(obj.headers && typeof obj.headers === "object" && !Array.isArray(obj.headers)
      ? {
          headers: Object.fromEntries(
            Object.entries(obj.headers as Record<string, unknown>)
              .filter(([, v]) => typeof v === "string")
              .map(([k, v]) => [k, v as string]),
          ),
        }
      : {}),
    ...(typeof obj.connectorId === "string" ? { connectorId: obj.connectorId } : {}),
    ...(typeof obj.userId === "string" ? { userId: obj.userId } : {}),
    ...(obj.oauth && typeof obj.oauth === "object" && !Array.isArray(obj.oauth)
      ? { oauth: obj.oauth as McpOAuthConfig }
      : {}),
    ...(typeof obj.requestTimeoutMs === "number"
      ? { requestTimeoutMs: obj.requestTimeoutMs }
      : {}),
    ...(typeof obj.connectTimeoutMs === "number"
      ? { connectTimeoutMs: obj.connectTimeoutMs }
      : defaultConnectTimeoutMs !== undefined
        ? { connectTimeoutMs: defaultConnectTimeoutMs }
        : {}),
  };

  if (config.transport === "stdio" && !config.command) {
    return null;
  }
  if (config.transport !== "stdio" && !config.url) {
    return null;
  }
  return config;
}

function loadMcpServersRecordFromFile(
  filePath: string,
  sourceLabel: string,
  warnings: string[],
  defaultConnectTimeoutMs?: number,
): DiscoveredMcpServer[] {
  if (!existsSync(filePath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    const root = parsed as Record<string, unknown>;
    const serversObj =
      root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
        ? (root.mcpServers as Record<string, unknown>)
        : null;
    if (!serversObj) {
      return [];
    }
    const results: DiscoveredMcpServer[] = [];
    for (const [name, rawEntry] of Object.entries(serversObj)) {
      const trimmedName = name.trim();
      if (!trimmedName) continue;
      const cfg = parseRawMcpServerEntry(
        trimmedName,
        rawEntry,
        defaultConnectTimeoutMs,
      );
      if (cfg) {
        results.push({ config: cfg, source: sourceLabel });
      }
    }
    return results;
  } catch (err) {
    warnings.push(
      `Failed to parse MCP config at "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

/**
 * Discover MCP server definitions from `.mcp.json`, `.harness/mcp.json`,
 * `~/.harness/mcp.json`, and enabled plugin manifests. Earlier sources take
 * precedence on duplicate server names.
 */
export function discoverMcpConfigs(
  workspaceDir: string,
  homeDir = homedir(),
  options: DiscoverMcpConfigsOptions = {},
): DiscoverMcpConfigsResult {
  const warnings: string[] = [];
  const byName = new Map<string, DiscoveredMcpServer>();
  const untrustedServers: DiscoveredMcpServer[] = [];
  const ws = resolve(workspaceDir);
  const home = resolve(homeDir);
  const trustStore = options.trustStore ?? new WorkspaceTrustStore({ homeDir: home });
  const workspaceTrusted = trustStore.isWorkspaceTrusted(ws, "mcp");

  const candidateFiles: Array<{ path: string; label: string; isWorkspace: boolean }> = [
    { path: join(ws, ".mcp.json"), label: "workspace:.mcp.json", isWorkspace: true },
    { path: join(ws, ".harness", "mcp.json"), label: "workspace:.harness/mcp.json", isWorkspace: true },
    { path: join(home, ".harness", "mcp.json"), label: "user:~/.harness/mcp.json", isWorkspace: false },
  ];

  for (const plugin of options.pluginDirs ?? []) {
    const dir = resolve(plugin.installPath);
    candidateFiles.push(
      { path: join(dir, ".mcp.json"), label: `plugin:${plugin.pluginId}:.mcp.json`, isWorkspace: false },
      { path: join(dir, "plugin.json"), label: `plugin:${plugin.pluginId}:plugin.json`, isWorkspace: false },
      {
        path: join(dir, ".harness-plugin", "plugin.json"),
        label: `plugin:${plugin.pluginId}:.harness-plugin/plugin.json`,
        isWorkspace: false,
      },
      {
        path: join(dir, ".claude-plugin", "plugin.json"),
        label: `plugin:${plugin.pluginId}:.claude-plugin/plugin.json`,
        isWorkspace: false,
      },
    );
  }

  for (const file of candidateFiles) {
    const entries = loadMcpServersRecordFromFile(
      file.path,
      file.label,
      warnings,
      options.defaultConnectTimeoutMs,
    );
    for (const entry of entries) {
      if (file.isWorkspace) {
        entry.config.originWorkspaceDir = ws;
        entry.config.trustHomeDir = home;
        entry.trusted = workspaceTrusted;
        if (options.enforceWorkspaceTrust && !workspaceTrusted) {
          untrustedServers.push(entry);
          warnings.push(
            `Skipped untrusted workspace MCP server "${entry.config.name}" from ${file.label}`,
          );
          continue;
        }
      } else {
        entry.trusted = true;
      }
      if (!byName.has(entry.config.name)) {
        byName.set(entry.config.name, entry);
      }
    }
  }

  return {
    servers: Array.from(byName.values()),
    warnings,
    ...(untrustedServers.length > 0 ? { untrustedServers } : {}),
  };
}

export type McpToolVisibility = "model" | "app";

export interface McpUiCspMeta {
  resourceDomains?: string[];
  connectDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

export interface McpRemoteToolMeta {
  ui?: {
    resourceUri?: string;
    visibility?: McpToolVisibility[];
    csp?: McpUiCspMeta;
    [key: string]: unknown;
  };
  "harness/ui"?: {
    entrypoints?: CanvasEntrypoint[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface McpRemoteTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  _meta?: McpRemoteToolMeta;
  visibility?: McpToolVisibility[];
}

export interface McpUiResource {
  uri: string;
  mimeType: string;
  html: string;
  bytes: number;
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

export interface OAuthTokenResponse {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt?: number;
  scopes?: string[];
}

export interface PendingOAuthFlow {
  state: string;
  serverName: string;
  elicitationId?: string;
  pkce: PkceChallenge;
  oauth: McpOAuthConfig;
  redirectUri: string;
  connectorId?: string;
  userId?: string;
  createdAt: number;
}

export interface OAuthCallbackServerHandle {
  redirectUri: string;
  port: number;
  stop: () => void;
}

export interface McpManagerOptions {
  registry?: ToolRegistry;
  tokenVault?: TokenVault;
  eventBus?: EventBus;
  trustStore?: WorkspaceTrustStore;
  homeDir?: string;
  requireWorkspaceTrust?: boolean;
  fetchFn?: typeof fetch;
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

function resolveVaultScope(config: McpServerConfig): {
  connectorId?: string;
  userId?: string;
} {
  if (config.connectorId && config.userId) {
    return { connectorId: config.connectorId, userId: config.userId };
  }
  if (config.oauth) {
    return {
      connectorId: config.connectorId ?? `mcp:${config.name}`,
      userId: config.userId ?? "default",
    };
  }
  return { connectorId: config.connectorId, userId: config.userId };
}

function getAuthHeaders(
  config: McpServerConfig,
  tokenVault?: TokenVault,
): Record<string, string> {
  const headers: Record<string, string> = { ...(config.headers ?? {}) };
  const scope = resolveVaultScope(config);
  if (tokenVault && scope.connectorId && scope.userId) {
    const token = tokenVault.getScopedToken(scope.connectorId, scope.userId);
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
  private stderrLoopPromise: Promise<void> | null = null;
  private stderrRing: Buffer = Buffer.alloc(0);

  constructor(private readonly config: McpServerConfig) {}

  getStderrTail(): string {
    return this.stderrRing.toString("utf8");
  }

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

    const stderr = this.proc.stderr;
    if (stderr && typeof stderr !== "number") {
      this.stderrLoopPromise = this.drainStderr(stderr);
    }

    this.readLoopPromise = this.readStdout(stdout);
  }

  private async drainStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    try {
      for await (const chunk of stream) {
        if (!chunk || chunk.byteLength === 0) {
          continue;
        }
        if (chunk.byteLength >= MAX_STDERR_RING_BYTES) {
          this.stderrRing = Buffer.from(
            chunk.subarray(chunk.byteLength - MAX_STDERR_RING_BYTES),
          );
        } else {
          const combined = Buffer.concat([this.stderrRing, chunk]);
          this.stderrRing =
            combined.byteLength > MAX_STDERR_RING_BYTES
              ? combined.subarray(combined.byteLength - MAX_STDERR_RING_BYTES)
              : combined;
        }
      }
    } catch {
      // Stream closed
    }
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
      const tail = this.stderrRing.toString("utf8").trim();
      const suffix = tail ? ` (stderr: ${tail.slice(-512)})` : "";
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(
          new Error(
            `MCP stdio server "${this.config.name}" closed unexpectedly${suffix}`,
          ),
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
    await Promise.allSettled([
      this.readLoopPromise ?? Promise.resolve(),
      this.stderrLoopPromise ?? Promise.resolve(),
    ]);
  }
}

class HttpMcpTransport implements McpTransport {
  private nextId = 1;
  private sessionId: string | null = null;

  constructor(
    private readonly config: McpServerConfig,
    private readonly tokenVault?: TokenVault,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly ensureFreshAuth?: () => Promise<boolean>,
    private readonly onUnauthorized?: () => Promise<boolean>,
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

    if (this.ensureFreshAuth) {
      await this.ensureFreshAuth().catch(() => false);
    }

    const sendOnce = async () => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...getAuthHeaders(this.config, this.tokenVault),
      };
      if (this.sessionId) {
        headers["Mcp-Session-Id"] = this.sessionId;
      }

      return this.fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
    };

    let res = await sendOnce();
    if (res.status === 401 && this.onUnauthorized) {
      const refreshed = await this.onUnauthorized().catch(() => false);
      if (refreshed) {
        res = await sendOnce();
      }
    }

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
          ? new WebSocket(url, { headers } as unknown as string[])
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
  tools: Map<string, McpRemoteTool>;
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

function normalizeVisibility(raw: unknown): McpToolVisibility[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const filtered = raw.filter(
    (entry): entry is McpToolVisibility => entry === "model" || entry === "app",
  );
  return filtered.length > 0 ? filtered : undefined;
}

function normalizeRemoteTool(raw: McpRemoteTool): McpRemoteTool {
  const meta =
    raw._meta && typeof raw._meta === "object"
      ? (raw._meta as McpRemoteToolMeta)
      : undefined;
  const visibility =
    normalizeVisibility(raw.visibility) ?? normalizeVisibility(meta?.ui?.visibility);
  return {
    name: raw.name,
    description: raw.description,
    inputSchema: raw.inputSchema,
    ...(meta ? { _meta: meta } : {}),
    ...(visibility ? { visibility } : {}),
  };
}

function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  const buf = Buffer.from(value, "utf8");
  if (buf.byteLength <= maxBytes) {
    return value;
  }
  let end = maxBytes;
  // Back up over UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte codepoint
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

function isAllowedUiMimeType(mimeType: string): boolean {
  const normalized = mimeType.trim().toLowerCase().replace(/\s*;\s*/g, ";");
  return normalized === "text/html" || normalized === "text/html;profile=mcp-app";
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
  private readonly trustStore?: WorkspaceTrustStore;
  private readonly homeDir?: string;
  private readonly requireWorkspaceTrust: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly onElicitationRequired?: (
    req: McpElicitationRequest,
  ) => void | Promise<void>;
  private readonly servers = new Map<string, ConnectedMcpServer>();
  private readonly pendingElicitations = new Map<string, PendingElicitation>();
  private readonly pendingOAuthFlows = new Map<string, PendingOAuthFlow>();
  private readonly refreshInFlight = new Map<string, Promise<OAuthTokenResponse>>();
  private readonly activeOAuthServers = new Set<OAuthCallbackServerHandle>();

  constructor(options: McpManagerOptions = {}) {
    this.registry = options.registry ?? new ToolRegistry();
    this.tokenVault = options.tokenVault;
    this.eventBus = options.eventBus;
    this.trustStore = options.trustStore;
    this.homeDir = options.homeDir;
    this.requireWorkspaceTrust = options.requireWorkspaceTrust ?? true;
    this.fetchFn = options.fetchFn ?? fetch;
    this.onElicitationRequired = options.onElicitationRequired;
  }

  getRegistry(): ToolRegistry {
    return this.registry;
  }

  listServers(): string[] {
    return Array.from(this.servers.keys());
  }

  getStderrTail(serverName: string): string {
    const server = this.servers.get(serverName);
    if (server && server.transport instanceof StdioMcpTransport) {
      return server.transport.getStderrTail();
    }
    return "";
  }

  getRemoteTool(serverName: string, toolName: string): McpRemoteTool | undefined {
    return this.servers.get(serverName)?.tools.get(toolName);
  }

  listRemoteTools(serverName?: string): McpRemoteTool[] {
    if (serverName !== undefined) {
      const server = this.servers.get(serverName);
      return server ? Array.from(server.tools.values()) : [];
    }
    const all: McpRemoteTool[] = [];
    for (const server of this.servers.values()) {
      all.push(...server.tools.values());
    }
    return all;
  }

  listPendingElicitations(): McpElicitationRequest[] {
    return Array.from(this.pendingElicitations.values()).map((p) => p.request);
  }

  private assertWorkspaceTrustedIfNeeded(
    config: McpServerConfig,
    overrideTrustStore?: WorkspaceTrustStore,
  ): void {
    if (!this.requireWorkspaceTrust || !config.originWorkspaceDir) {
      return;
    }
    const store =
      overrideTrustStore ??
      this.trustStore ??
      new WorkspaceTrustStore({
        homeDir: config.trustHomeDir ?? this.homeDir,
      });
    if (!store.isWorkspaceTrusted(config.originWorkspaceDir, "mcp")) {
      throw new Error(
        `Workspace "${config.originWorkspaceDir}" is not trusted; refusing to auto-connect MCP server "${config.name}"`,
      );
    }
  }

  private async ensureFreshServerAuth(config: McpServerConfig): Promise<boolean> {
    const scope = resolveVaultScope(config);
    if (
      !this.tokenVault ||
      !scope.connectorId ||
      !scope.userId ||
      !config.oauth?.tokenUrl
    ) {
      return false;
    }
    const existing = this.tokenVault.getScopedToken(
      scope.connectorId,
      scope.userId,
    );
    if (
      !existing ||
      !existing.refreshToken ||
      !existing.expiresAt ||
      existing.expiresAt > Date.now() + 30_000
    ) {
      return false;
    }
    await this.refreshOAuthToken({
      tokenUrl: config.oauth.tokenUrl,
      clientId: config.oauth.clientId,
      refreshToken: existing.refreshToken,
      connectorId: scope.connectorId,
      userId: scope.userId,
      existingScopes: existing.scopes,
    });
    return true;
  }

  private async handleHttpUnauthorized(config: McpServerConfig): Promise<boolean> {
    const scope = resolveVaultScope(config);
    if (
      !this.tokenVault ||
      !scope.connectorId ||
      !scope.userId ||
      !config.oauth?.tokenUrl
    ) {
      return false;
    }
    const existing = this.tokenVault.getScopedToken(
      scope.connectorId,
      scope.userId,
    );
    if (!existing?.refreshToken) {
      return false;
    }
    await this.refreshOAuthToken({
      tokenUrl: config.oauth.tokenUrl,
      clientId: config.oauth.clientId,
      refreshToken: existing.refreshToken,
      connectorId: scope.connectorId,
      userId: scope.userId,
      existingScopes: existing.scopes,
    });
    return true;
  }

  private createTransport(config: McpServerConfig): McpTransport {
    switch (config.transport) {
      case "stdio":
        return new StdioMcpTransport(config);
      case "http":
        return new HttpMcpTransport(
          config,
          this.tokenVault,
          this.fetchFn,
          () => this.ensureFreshServerAuth(config),
          () => this.handleHttpUnauthorized(config),
        );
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

  async connect(
    config: McpServerConfig,
    options?: { trustStore?: WorkspaceTrustStore },
  ): Promise<string[]> {
    this.assertWorkspaceTrustedIfNeeded(config, options?.trustStore);

    if (this.servers.has(config.name)) {
      await this.disconnect(config.name);
    }

    const connectTimeoutMs = config.connectTimeoutMs ?? 15_000;
    const transport = this.createTransport(config);

    const runHandshake = async (): Promise<McpRemoteTool[]> => {
      await transport.connect();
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
      return Array.isArray(listResult?.tools)
        ? listResult.tools.map((tool) => normalizeRemoteTool(tool))
        : [];
    };

    let remoteTools: McpRemoteTool[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (connectTimeoutMs > 0 && Number.isFinite(connectTimeoutMs)) {
        remoteTools = await Promise.race([
          runHandshake(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(
                new Error(
                  `MCP server "${config.name}" connection timed out after ${connectTimeoutMs}ms`,
                ),
              );
            }, connectTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } else {
        remoteTools = await runHandshake();
      }
    } catch (err) {
      await transport.close().catch(() => {});
      throw this.redactError(err);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }

    const registeredToolNames: string[] = [];
    const toolsMap = new Map<string, McpRemoteTool>();
    for (const remoteTool of remoteTools) {
      toolsMap.set(remoteTool.name, remoteTool);
      const qualifiedName = `${config.name}__${remoteTool.name}`;
      const rawInputSchema: Record<string, unknown> =
        remoteTool.inputSchema && typeof remoteTool.inputSchema === "object"
          ? remoteTool.inputSchema
          : { type: "object", properties: {} };
      const zodInputSchema = jsonSchemaToZod(rawInputSchema);
      const aiSdkInputSchema = jsonSchema(rawInputSchema);

      const baseDef = defineTool({
        name: qualifiedName,
        description:
          remoteTool.description ??
          `MCP tool "${remoteTool.name}" from server "${config.name}"`,
        inputSchema: zodInputSchema,
        deferred: true,
        permission: "ask",
        isReadOnly: false,
        isConcurrencySafe: false,
        execute: (args, context) =>
          this.invokeRemoteTool(
            config,
            transport,
            remoteTool,
            (args ?? {}) as Record<string, unknown>,
            context,
          ),
      });

      const bridgedDef: McpBridgedToolDefinition = Object.assign(baseDef, {
        rawInputSchema,
        aiSdkInputSchema,
        mcpServerName: config.name,
        mcpRemoteToolName: remoteTool.name,
      });

      this.registry.register(bridgedDef, { overwrite: true });
      registeredToolNames.push(qualifiedName);
    }

    this.servers.set(config.name, {
      config,
      transport,
      registeredToolNames,
      tools: toolsMap,
    });

    return registeredToolNames;
  }

  /**
   * Connect multiple discovered MCP servers concurrently with per-server
   * timeout and failure isolation so an offline server never blocks boot.
   */
  async connectDiscovered(
    configs: readonly McpServerConfig[],
    options?: { connectTimeoutMs?: number; trustStore?: WorkspaceTrustStore },
  ): Promise<McpConnectBatchResult> {
    const connected: Array<{ name: string; tools: string[] }> = [];
    const failed: Array<{ name: string; error: string }> = [];

    await Promise.all(
      configs.map(async (cfg) => {
        try {
          const tools = await this.connect(
            {
              ...cfg,
              ...(options?.connectTimeoutMs !== undefined &&
              cfg.connectTimeoutMs === undefined
                ? { connectTimeoutMs: options.connectTimeoutMs }
                : {}),
            },
            { trustStore: options?.trustStore },
          );
          connected.push({ name: cfg.name, tools });
        } catch (err) {
          failed.push({
            name: cfg.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );

    return { connected, failed };
  }

  /**
   * Reads a SEP-1865 MCP App `ui://` HTML resource from a connected MCP server,
   * validating the `ui://` URI scheme, `text/html` MIME type, and 10 MiB size cap.
   */
  async readUiResource(
    serverName: string,
    resourceUri: string,
  ): Promise<McpUiResource> {
    if (typeof resourceUri !== "string" || !resourceUri.startsWith("ui://")) {
      throw new Error(
        `Invalid MCP App resource URI "${String(resourceUri)}": must start with "ui://"`,
      );
    }
    const server = this.servers.get(serverName);
    if (!server) {
      throw new Error(`MCP server "${serverName}" is not connected`);
    }

    let rawResponse: unknown;
    try {
      rawResponse = await server.transport.request("resources/read", {
        uri: resourceUri,
      });
    } catch (err) {
      throw this.redactError(err);
    }

    const contents =
      typeof rawResponse === "object" &&
      rawResponse !== null &&
      Array.isArray((rawResponse as Record<string, unknown>).contents)
        ? ((rawResponse as Record<string, unknown>).contents as unknown[])
        : [];
    const first =
      contents.length > 0 && typeof contents[0] === "object" && contents[0] !== null
        ? (contents[0] as Record<string, unknown>)
        : null;
    if (!first) {
      throw new Error(
        `MCP App resource "${resourceUri}" on "${serverName}" returned empty contents`,
      );
    }

    const mimeType = typeof first.mimeType === "string" ? first.mimeType : "";
    if (!isAllowedUiMimeType(mimeType)) {
      throw new Error(
        `MCP App resource "${resourceUri}" has unsupported MIME type "${mimeType || "(missing)"}"; expected "text/html" or "text/html;profile=mcp-app"`,
      );
    }

    let html: string;
    if (typeof first.text === "string") {
      html = first.text;
    } else if (typeof first.blob === "string") {
      const decoded = Buffer.from(first.blob, "base64");
      if (decoded.byteLength > MAX_MCP_APP_HTML_BYTES) {
        throw new Error(
          `MCP App resource "${resourceUri}" (${decoded.byteLength} bytes) exceeds ${MAX_MCP_APP_HTML_BYTES} byte limit`,
        );
      }
      html = decoded.toString("utf8");
    } else {
      throw new Error(
        `MCP App resource "${resourceUri}" missing text or blob content`,
      );
    }

    const bytes = Buffer.byteLength(html, "utf8");
    if (bytes > MAX_MCP_APP_HTML_BYTES) {
      throw new Error(
        `MCP App resource "${resourceUri}" (${bytes} bytes) exceeds ${MAX_MCP_APP_HTML_BYTES} byte limit`,
      );
    }

    return {
      uri: typeof first.uri === "string" ? first.uri : resourceUri,
      mimeType,
      html,
      bytes,
    };
  }

  /**
   * Invokes a tool strictly on the named connected MCP server (used by `AppBridgeHost`).
   */
  async callServerTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown> = {},
    context: Partial<ToolContext> = {},
  ): Promise<{ text: string; content: unknown[]; isError: boolean }> {
    const server = this.servers.get(serverName);
    if (!server) {
      throw new Error(`MCP server "${serverName}" is not connected`);
    }
    const remoteTool = server.tools.get(toolName) ?? { name: toolName };
    const fullContext: ToolContext = {
      sessionId: context.sessionId ?? "canvas",
      turnId: context.turnId ?? randomUUID(),
      toolCallId: context.toolCallId ?? randomUUID(),
      workspaceDir: context.workspaceDir ?? process.cwd(),
      abortSignal: context.abortSignal ?? new AbortController().signal,
      permissionCeiling: context.permissionCeiling ?? "ask",
      agentDepth: context.agentDepth,
      parentSessionId: context.parentSessionId,
      emit: context.emit,
    };
    return this.invokeRemoteTool(
      server.config,
      server.transport,
      remoteTool,
      args,
      fullContext,
      false,
    );
  }

  private enforceToolResultLimit(payload: {
    text: string;
    content: unknown[];
    isError: boolean;
  }): { text: string; content: unknown[]; isError: boolean } {
    const textBytes = Buffer.byteLength(payload.text, "utf8");
    if (textBytes > MAX_MCP_TOOL_RESULT_BYTES) {
      const warning = `\n[TRUNCATED: MCP tool result (${textBytes} bytes) exceeded ${MAX_MCP_TOOL_RESULT_BYTES} byte limit]`;
      const maxPrefixBytes =
        MAX_MCP_TOOL_RESULT_BYTES - Buffer.byteLength(warning, "utf8");
      const truncatedText =
        truncateUtf8ToBytes(payload.text, maxPrefixBytes) + warning;
      return {
        text: truncatedText,
        content: [{ type: "text", text: truncatedText }],
        isError: payload.isError,
      };
    }

    const contentBytes = Buffer.byteLength(
      JSON.stringify(payload.content),
      "utf8",
    );
    if (contentBytes > MAX_MCP_TOOL_RESULT_BYTES) {
      return {
        text: payload.text,
        content: [{ type: "text", text: payload.text }],
        isError: payload.isError,
      };
    }
    return payload;
  }

  private async invokeRemoteTool(
    config: McpServerConfig,
    transport: McpTransport,
    remoteTool: McpRemoteTool,
    args: Record<string, unknown>,
    context: ToolContext,
    wrapUntrusted = true,
  ): Promise<{ text: string; content: unknown[]; isError: boolean }> {
    const remoteToolName = remoteTool.name;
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

        const scope = resolveVaultScope(config);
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
            connectorId: scope.connectorId,
            userId: scope.userId,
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
          scope.connectorId &&
          scope.userId
        ) {
          this.tokenVault.storeToken({
            connectorId: scope.connectorId,
            userId: scope.userId,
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
    const redacted = this.tokenVault
      ? {
          text: this.tokenVault.redact(extracted.text),
          content: this.tokenVault.redactObject(extracted.content),
          isError: extracted.isError,
        }
      : extracted;
    const prepared = wrapUntrusted
      ? {
          text: wrapUntrustedMcpContent(redacted.text, config.name),
          content: redacted.content.map((item) => {
            if (
              item !== null &&
              typeof item === "object" &&
              (item as { type?: unknown }).type === "text" &&
              typeof (item as { text?: unknown }).text === "string"
            ) {
              return {
                ...(item as Record<string, unknown>),
                text: wrapUntrustedMcpContent(
                  (item as { text: string }).text,
                  config.name,
                ),
              };
            }
            return item;
          }),
          isError: redacted.isError,
        }
      : redacted;
    const bounded = this.enforceToolResultLimit(prepared);
    // Ensure closing delimiter tag is preserved even when truncated to MAX_MCP_TOOL_RESULT_BYTES
    const closingTag = "\n</untrusted_external_content>";
    if (wrapUntrusted && !bounded.text.endsWith(closingTag)) {
      const budget =
        MAX_MCP_TOOL_RESULT_BYTES - Buffer.byteLength(closingTag, "utf8");
      const fitted = truncateUtf8ToBytes(bounded.text, budget) + closingTag;
      bounded.text = fitted;
      bounded.content = [{ type: "text", text: fitted }];
    }

    const uiResourceUri = remoteTool._meta?.ui?.resourceUri;
    if (
      this.eventBus &&
      typeof uiResourceUri === "string" &&
      uiResourceUri.startsWith("ui://")
    ) {
      let hydratedResource: McpUiResource | undefined;
      let uiHydrationError: string | undefined;
      try {
        hydratedResource = await this.readUiResource(config.name, uiResourceUri);
      } catch (err) {
        uiHydrationError = err instanceof Error ? err.message : String(err);
      }

      const safeHtml =
        hydratedResource && this.tokenVault
          ? this.tokenVault.redact(hydratedResource.html)
          : hydratedResource?.html;

      const rawEntrypoint = remoteTool._meta?.["harness/ui"]?.entrypoints?.[0];
      const entrypoint: CanvasEntrypoint =
        rawEntrypoint === "inline" ||
        rawEntrypoint === "aux_pane" ||
        rawEntrypoint === "global"
          ? rawEntrypoint
          : "inline";
      this.eventBus.emit({
        type: "canvas.render",
        sessionId: context.sessionId,
        canvasId: randomUUID(),
        kind: "mcp_app",
        entrypoint,
        title: remoteTool.description ?? remoteTool.name,
        resourceUri: uiResourceUri,
        serverName: config.name,
        ...(safeHtml !== undefined ? { html: safeHtml } : {}),
        metadata: {
          toolName: remoteTool.name,
          qualifiedToolName: `${config.name}__${remoteTool.name}`,
          ...(remoteTool._meta?.ui ? { ui: remoteTool._meta.ui } : {}),
          ...(hydratedResource
            ? {
                mimeType: hydratedResource.mimeType,
                bytes: hydratedResource.bytes,
              }
            : {}),
          ...(uiHydrationError ? { uiHydrationError } : {}),
        },
        timestamp: Date.now(),
      });
    }

    return bounded;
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

  private pruneExpiredOAuthFlows(): void {
    const cutoff = Date.now() - 15 * 60_000;
    for (const [state, flow] of this.pendingOAuthFlows) {
      if (flow.createdAt < cutoff) {
        this.pendingOAuthFlows.delete(state);
      }
    }
    while (this.pendingOAuthFlows.size > 256) {
      const oldestKey = this.pendingOAuthFlows.keys().next().value;
      if (!oldestKey) break;
      this.pendingOAuthFlows.delete(oldestKey);
    }
  }

  /**
   * Starts a local loopback HTTP OAuth callback server bound to `127.0.0.1`
   * that routes callback requests to {@link handleOAuthCallback}.
   */
  startOAuthCallbackServer(
    options: { hostname?: string; port?: number; path?: string } = {},
  ): OAuthCallbackServerHandle {
    const hostname = options.hostname ?? "127.0.0.1";
    const port = options.port ?? 0;
    const callbackPath = options.path ?? "/oauth/callback";

    const server = Bun.serve({
      hostname,
      port,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (request.method !== "GET" || url.pathname !== callbackPath) {
          return new Response("Not Found", { status: 404 });
        }
        try {
          await this.handleOAuthCallback(url);
          return new Response(
            "<!doctype html><html><body><h1>Authorization complete</h1><p>You may close this window.</p></body></html>",
            { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const safeMsg = msg
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
          return new Response(
            `<!doctype html><html><body><h1>Authorization failed</h1><p>${safeMsg}</p></body></html>`,
            { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }
      },
    });

    const boundPort = server.port ?? port;
    const handle: OAuthCallbackServerHandle = {
      redirectUri: `http://${hostname}:${boundPort}${callbackPath}`,
      port: boundPort,
      stop: () => {
        this.activeOAuthServers.delete(handle);
        server.stop(true);
      },
    };
    this.activeOAuthServers.add(handle);
    return handle;
  }

  /**
   * Initiates an OAuth 2.1 PKCE S256 authorization flow for a server or config,
   * optionally starting a loopback callback server.
   */
  async startOAuthAuthorization(
    serverOrConfig: string | McpServerConfig,
    options: {
      elicitationId?: string;
      redirectUri?: string;
      resource?: string;
      startCallbackServer?: boolean;
    } = {},
  ): Promise<{
    authorizationUrl: string;
    state: string;
    redirectUri: string;
    codeVerifier: string;
    stopCallbackServer?: () => void;
  }> {
    const config =
      typeof serverOrConfig === "string"
        ? this.servers.get(serverOrConfig)?.config
        : serverOrConfig;
    if (!config) {
      throw new Error(`Unknown MCP server "${String(serverOrConfig)}"`);
    }
    const oauth = config.oauth;
    if (!oauth?.authorizationUrl || !oauth?.tokenUrl || !oauth?.clientId) {
      throw new Error(
        `MCP server "${config.name}" is missing OAuth authorizationUrl, tokenUrl, or clientId`,
      );
    }

    let callbackHandle: OAuthCallbackServerHandle | undefined;
    let redirectUri = options.redirectUri;
    if (!redirectUri) {
      if (options.startCallbackServer === false) {
        redirectUri = `http://127.0.0.1:${oauth.callbackPort ?? 8787}/oauth/callback`;
      } else {
        callbackHandle = this.startOAuthCallbackServer({
          port: oauth.callbackPort ?? 0,
        });
        redirectUri = callbackHandle.redirectUri;
      }
    }

    const scope = resolveVaultScope(config);
    const pkce = await createPkceChallenge();
    const state = toBase64Url(randomBytes(24));
    this.pruneExpiredOAuthFlows();
    this.pendingOAuthFlows.set(state, {
      state,
      serverName: config.name,
      elicitationId: options.elicitationId,
      pkce,
      oauth,
      redirectUri,
      connectorId: scope.connectorId,
      userId: scope.userId,
      createdAt: Date.now(),
    });

    const authorizationUrl = buildOAuthAuthorizationUrl({
      authorizationEndpoint: oauth.authorizationUrl,
      clientId: oauth.clientId,
      redirectUri,
      scopes: oauth.scopes,
      state,
      pkce,
      resource: options.resource,
    });

    return {
      authorizationUrl,
      state,
      redirectUri,
      codeVerifier: pkce.codeVerifier,
      ...(callbackHandle ? { stopCallbackServer: callbackHandle.stop } : {}),
    };
  }

  /**
   * Handles an OAuth 2.1 callback URL (`?code=...&state=...`), validates single-use
   * state, exchanges the authorization code with PKCE `code_verifier`, stores tokens
   * in TokenVault, and resolves any linked `-32042` elicitation.
   */
  async handleOAuthCallback(
    callbackUrl: string | URL,
  ): Promise<OAuthTokenResponse> {
    const url = typeof callbackUrl === "string" ? new URL(callbackUrl) : callbackUrl;
    const state = url.searchParams.get("state") ?? "";
    const flow = state ? this.pendingOAuthFlows.get(state) : undefined;
    if (!flow) {
      throw new Error("Invalid or expired OAuth state");
    }
    this.pendingOAuthFlows.delete(state);

    const oauthError = url.searchParams.get("error");
    if (oauthError) {
      const desc = url.searchParams.get("error_description") ?? oauthError;
      if (flow.elicitationId) {
        await this.cancelElicitation(flow.elicitationId, desc);
      }
      throw new Error(`OAuth authorization failed: ${desc}`);
    }

    const code = url.searchParams.get("code");
    if (!code) {
      if (flow.elicitationId) {
        await this.cancelElicitation(flow.elicitationId, "Missing authorization code");
      }
      throw new Error("OAuth callback missing authorization code");
    }

    if (!flow.oauth.tokenUrl) {
      throw new Error("OAuth flow missing tokenUrl");
    }

    const tokens = await this.exchangeAuthorizationCode({
      tokenUrl: flow.oauth.tokenUrl,
      clientId: flow.oauth.clientId,
      code,
      redirectUri: flow.redirectUri,
      codeVerifier: flow.pkce.codeVerifier,
      connectorId: flow.connectorId,
      userId: flow.userId,
    });

    if (flow.elicitationId) {
      await this.completeElicitation(flow.elicitationId, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        scopes: tokens.scopes,
        expiresAt: tokens.expiresAt,
      });
    }

    return tokens;
  }

  /**
   * Exchanges an OAuth 2.1 authorization code + PKCE `code_verifier` at `tokenUrl`.
   */
  async exchangeAuthorizationCode(params: {
    tokenUrl: string;
    clientId?: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
    connectorId?: string;
    userId?: string;
  }): Promise<OAuthTokenResponse> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    });
    if (params.clientId) {
      body.set("client_id", params.clientId);
    }

    const res = await this.fetchFn(params.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      throw new Error(`OAuth token exchange failed (${res.status}): ${text}`);
    }

    const payload = (await res.json()) as Record<string, unknown>;
    const accessToken =
      typeof payload.access_token === "string" ? payload.access_token : "";
    if (!accessToken) {
      throw new Error("OAuth token response missing access_token");
    }

    const refreshToken =
      typeof payload.refresh_token === "string" && payload.refresh_token.length > 0
        ? payload.refresh_token
        : undefined;
    const tokenType =
      typeof payload.token_type === "string" && payload.token_type.length > 0
        ? payload.token_type
        : "Bearer";
    const expiresIn =
      typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
        ? payload.expires_in
        : undefined;
    const expiresAt =
      expiresIn !== undefined ? Date.now() + expiresIn * 1000 : undefined;
    const scopes =
      typeof payload.scope === "string"
        ? payload.scope.split(/\s+/).filter(Boolean)
        : undefined;

    if (this.tokenVault && params.connectorId && params.userId) {
      this.tokenVault.storeToken({
        connectorId: params.connectorId,
        userId: params.userId,
        tokenType,
        accessToken,
        refreshToken,
        scopes,
        expiresAt,
      });
    }

    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      tokenType,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(scopes ? { scopes } : {}),
    };
  }

  /**
   * Refreshes an OAuth 2.1 access token using `refresh_token`, rotating any newly
   * issued `refresh_token` in {@link TokenVault} with single-flight deduplication.
   */
  async refreshOAuthToken(params: {
    tokenUrl: string;
    clientId?: string;
    refreshToken: string;
    connectorId?: string;
    userId?: string;
    existingScopes?: string[];
  }): Promise<OAuthTokenResponse> {
    const flightKey =
      params.connectorId && params.userId
        ? `${params.tokenUrl}:${params.connectorId}:${params.userId}`
        : `${params.tokenUrl}:${params.refreshToken}`;
    const inFlight = this.refreshInFlight.get(flightKey);
    if (inFlight) {
      return inFlight;
    }

    const task = (async (): Promise<OAuthTokenResponse> => {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: params.refreshToken,
      });
      if (params.clientId) {
        body.set("client_id", params.clientId);
      }

      const res = await this.fetchFn(params.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: body.toString(),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => res.statusText);
        throw new Error(`OAuth token refresh failed (${res.status}): ${text}`);
      }

      const payload = (await res.json()) as Record<string, unknown>;
      const accessToken =
        typeof payload.access_token === "string" ? payload.access_token : "";
      if (!accessToken) {
        throw new Error("OAuth refresh response missing access_token");
      }

      // Rotate refresh token when a new one is returned; otherwise retain current refresh token
      const rotatedRefreshToken =
        typeof payload.refresh_token === "string" && payload.refresh_token.length > 0
          ? payload.refresh_token
          : params.refreshToken;
      const tokenType =
        typeof payload.token_type === "string" && payload.token_type.length > 0
          ? payload.token_type
          : "Bearer";
      const expiresIn =
        typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
          ? payload.expires_in
          : undefined;
      const expiresAt =
        expiresIn !== undefined ? Date.now() + expiresIn * 1000 : undefined;
      const scopes =
        typeof payload.scope === "string"
          ? payload.scope.split(/\s+/).filter(Boolean)
          : params.existingScopes;

      if (this.tokenVault && params.connectorId && params.userId) {
        this.tokenVault.storeToken({
          connectorId: params.connectorId,
          userId: params.userId,
          tokenType,
          accessToken,
          refreshToken: rotatedRefreshToken,
          scopes,
          expiresAt,
        });
      }

      return {
        accessToken,
        refreshToken: rotatedRefreshToken,
        tokenType,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(scopes ? { scopes } : {}),
      };
    })();

    this.refreshInFlight.set(flightKey, task);
    try {
      return await task;
    } finally {
      this.refreshInFlight.delete(flightKey);
    }
  }

  /**
   * Refreshes the stored OAuth token for a connected MCP server and rotates its refresh token.
   */
  async refreshServerToken(serverName: string): Promise<OAuthTokenResponse> {
    const server = this.servers.get(serverName);
    if (!server) {
      throw new Error(`MCP server "${serverName}" is not connected`);
    }
    const { config } = server;
    const scope = resolveVaultScope(config);
    if (!this.tokenVault || !scope.connectorId || !scope.userId) {
      throw new Error(
        `MCP server "${serverName}" requires tokenVault, connectorId, and userId for token refresh`,
      );
    }
    if (!config.oauth?.tokenUrl) {
      throw new Error(`MCP server "${serverName}" is missing oauth.tokenUrl`);
    }
    const stored = this.tokenVault.getScopedToken(scope.connectorId, scope.userId);
    if (!stored?.refreshToken) {
      throw new Error(`No refresh token stored for MCP server "${serverName}"`);
    }
    return this.refreshOAuthToken({
      tokenUrl: config.oauth.tokenUrl,
      clientId: config.oauth.clientId,
      refreshToken: stored.refreshToken,
      connectorId: scope.connectorId,
      userId: scope.userId,
      existingScopes: stored.scopes,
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
    for (const handle of Array.from(this.activeOAuthServers)) {
      handle.stop();
    }
    this.activeOAuthServers.clear();
    const names = Array.from(this.servers.keys());
    await Promise.all(names.map((name) => this.disconnect(name)));
  }
}

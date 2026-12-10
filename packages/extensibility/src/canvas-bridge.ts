import type { CanvasEntrypoint } from "@harness/core";
import type { JsonRpcResponse, McpManager } from "./mcp-manager";

/** Maximum concurrent in-flight RPC calls allowed per mounted canvas. */
export const MAX_CANVAS_IN_FLIGHT_CALLS = 24;

/** Maximum allowed viewport dimension (in CSS px) for size-changed notifications. */
export const MAX_CANVAS_DIMENSION_PX = 16_384;

export interface SandboxCspOptions {
  resourceDomains?: string[];
  connectDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

const SAFE_CSP_DOMAIN_RE =
  /^(?:data:|blob:|(?:https?:\/\/|wss?:\/\/)?(?:\*\.)?[a-zA-Z0-9.-]+(?::\d{1,5})?(?:\/[a-zA-Z0-9._~:/?#[\]@!$&()+,=%-]*)?)$/;

function sanitizeCspDomains(domains?: string[]): string[] {
  if (!Array.isArray(domains)) {
    return [];
  }
  const clean: string[] = [];
  for (const raw of domains) {
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    // Reject CSP injection vectors: semicolons, newlines, NUL, whitespace, quotes, angle brackets
    if (/[;\r\n\0\s'"<>]/.test(trimmed)) {
      continue;
    }
    if (!SAFE_CSP_DOMAIN_RE.test(trimmed)) {
      continue;
    }
    // Reject dangerous schemes even if matched structurally
    const lower = trimmed.toLowerCase();
    if (
      lower.startsWith("javascript:") ||
      lower.startsWith("vbscript:") ||
      lower.startsWith("file:")
    ) {
      continue;
    }
    clean.push(trimmed);
  }
  return Array.from(new Set(clean));
}

/**
 * Builds a deny-by-default Content-Security-Policy string for sandboxed
 * SEP-1865 MCP App `srcdoc` iframes, sanitizing all allowlisted domains to
 * prevent CSP directive injection.
 */
export function buildSandboxCsp(options: SandboxCspOptions = {}): string {
  const directives: string[] = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
  ];

  const resourceDomains = sanitizeCspDomains(options.resourceDomains);
  if (resourceDomains.length > 0) {
    const joined = resourceDomains.join(" ");
    directives.push(`img-src ${joined}`);
    directives.push(`media-src ${joined}`);
    directives.push(`font-src ${joined}`);
  }

  const connectDomains = sanitizeCspDomains(options.connectDomains);
  if (connectDomains.length > 0) {
    directives.push(`connect-src ${connectDomains.join(" ")}`);
  }

  const frameDomains = sanitizeCspDomains(options.frameDomains);
  if (frameDomains.length > 0) {
    directives.push(`frame-src ${frameDomains.join(" ")}`);
  }

  const baseUriDomains = sanitizeCspDomains(options.baseUriDomains);
  if (baseUriDomains.length > 0) {
    directives.push(`base-uri ${baseUriDomains.join(" ")}`);
  } else {
    directives.push("base-uri 'none'");
  }

  return directives.join("; ");
}

export interface SidecarPillUriParts {
  sidecarId: string;
  viewPath: string;
}

const VALID_SIDECAR_ID_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Parses `sidecar://<sidecar-id>/<view-path>` pill URIs, rejecting malformed
 * schemes, empty segments, or path traversal (`..`, encoded `%2e%2e`, `\`).
 */
export function parseSidecarPillUri(uri: string): SidecarPillUriParts | null {
  if (typeof uri !== "string" || !uri.startsWith("sidecar://")) {
    return null;
  }
  const rest = uri.slice("sidecar://".length);
  if (!rest || rest.includes("\0") || rest.includes("\\")) {
    return null;
  }

  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) {
    return null;
  }

  const sidecarId = rest.slice(0, slashIdx);
  const rawViewPath = rest.slice(slashIdx + 1);
  if (
    !VALID_SIDECAR_ID_RE.test(sidecarId) ||
    sidecarId === "." ||
    sidecarId === ".." ||
    sidecarId.includes("..")
  ) {
    return null;
  }
  if (!rawViewPath) {
    return null;
  }

  // Validate path portion before optional query/hash
  const pathOnly = rawViewPath.split(/[?#]/, 1)[0] ?? "";
  let decodedPath: string;
  let decodedFull: string;
  try {
    decodedPath = decodeURIComponent(pathOnly);
    decodedFull = decodeURIComponent(rawViewPath);
  } catch {
    return null;
  }

  if (
    decodedFull.includes("\\") ||
    decodedFull.includes("\0") ||
    decodedPath.includes("\\")
  ) {
    return null;
  }

  const rawSegments = pathOnly.split("/");
  const decodedSegments = decodedPath.split("/");
  if (
    rawSegments.some((seg) => seg === "" || seg === "." || seg === "..") ||
    decodedSegments.some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    return null;
  }

  return {
    sidecarId,
    viewPath: rawViewPath,
  };
}

export interface AppBridgeMountInput {
  canvasId: string;
  serverName: string;
  sessionId: string;
  entrypoint: CanvasEntrypoint;
  resourceUri: string;
}

export interface MountedCanvasState extends AppBridgeMountInput {
  inFlightCalls: number;
  mountedAt: number;
}

export interface AppBridgeApprovalRequest {
  canvasId: string;
  sessionId: string;
  serverName: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface AppBridgeApprovalResult {
  decision: "allow" | "deny";
  reason?: string;
}

export interface AppBridgeHostOptions {
  mcpManager?: McpManager;
  invokeServerTool?: (
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    context: { canvasId: string; sessionId: string },
  ) => Promise<unknown>;
  evaluateApproval?: (
    req: AppBridgeApprovalRequest,
  ) => Promise<AppBridgeApprovalResult> | AppBridgeApprovalResult;
  onUiMessage?: (payload: {
    canvasId: string;
    sessionId: string;
    serverName: string;
    entrypoint: CanvasEntrypoint;
    message: unknown;
  }) => Promise<unknown> | unknown;
  onUpdateModelContext?: (payload: {
    canvasId: string;
    sessionId: string;
    serverName: string;
    entrypoint: CanvasEntrypoint;
    context: unknown;
  }) => Promise<unknown> | unknown;
  onOpenLink?: (payload: {
    canvasId: string;
    sessionId: string;
    serverName: string;
    url: string;
  }) => Promise<unknown> | unknown;
  onSizeChanged?: (payload: {
    canvasId: string;
    sessionId: string;
    width?: number;
    height?: number;
  }) => void | Promise<void>;
  maxInFlightCallsPerCanvas?: number;
}

function makeRpcResult(
  id: string | number | null,
  result: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

function makeRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function validateDimension(value: unknown): { ok: true; value?: number } | { ok: false } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_CANVAS_DIMENSION_PX
  ) {
    return { ok: false };
  }
  return { ok: true, value };
}

/**
 * Host-side security gate and RPC router for SEP-1865 MCP App `postMessage`
 * frames originating from sandboxed `ui://` iframes.
 */
export class AppBridgeHost {
  private readonly canvases = new Map<string, MountedCanvasState>();
  private readonly mcpManager?: McpManager;
  private readonly invokeServerTool?: AppBridgeHostOptions["invokeServerTool"];
  private readonly evaluateApproval?: AppBridgeHostOptions["evaluateApproval"];
  private readonly onUiMessage?: AppBridgeHostOptions["onUiMessage"];
  private readonly onUpdateModelContext?: AppBridgeHostOptions["onUpdateModelContext"];
  private readonly onOpenLink?: AppBridgeHostOptions["onOpenLink"];
  private readonly onSizeChanged?: AppBridgeHostOptions["onSizeChanged"];
  private readonly maxInFlightCalls: number;

  constructor(options: AppBridgeHostOptions = {}) {
    this.mcpManager = options.mcpManager;
    this.invokeServerTool = options.invokeServerTool;
    this.evaluateApproval = options.evaluateApproval;
    this.onUiMessage = options.onUiMessage;
    this.onUpdateModelContext = options.onUpdateModelContext;
    this.onOpenLink = options.onOpenLink;
    this.onSizeChanged = options.onSizeChanged;
    this.maxInFlightCalls =
      options.maxInFlightCallsPerCanvas ?? MAX_CANVAS_IN_FLIGHT_CALLS;
  }

  mountCanvas(input: AppBridgeMountInput): MountedCanvasState {
    if (!input.canvasId || typeof input.canvasId !== "string") {
      throw new Error("mountCanvas requires a non-empty canvasId");
    }
    if (!input.serverName || typeof input.serverName !== "string") {
      throw new Error("mountCanvas requires a non-empty serverName");
    }
    if (!input.sessionId || typeof input.sessionId !== "string") {
      throw new Error("mountCanvas requires a non-empty sessionId");
    }
    if (!input.resourceUri.startsWith("ui://")) {
      throw new Error(
        `mountCanvas requires a ui:// resourceUri (received "${input.resourceUri}")`,
      );
    }

    const state: MountedCanvasState = {
      ...input,
      inFlightCalls: 0,
      mountedAt: Date.now(),
    };
    this.canvases.set(input.canvasId, state);
    return state;
  }

  unmountCanvas(canvasId: string): boolean {
    return this.canvases.delete(canvasId);
  }

  getMountedCanvas(canvasId: string): MountedCanvasState | undefined {
    return this.canvases.get(canvasId);
  }

  async handleMessage(
    canvasId: string,
    frame: unknown,
  ): Promise<JsonRpcResponse | null> {
    if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
      return makeRpcError(null, -32600, "Invalid JSON-RPC 2.0 frame");
    }

    const req = frame as Record<string, unknown>;
    const hasId =
      req.id !== undefined &&
      req.id !== null &&
      (typeof req.id === "string" || typeof req.id === "number");
    const id: string | number | null = hasId
      ? (req.id as string | number)
      : null;

    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return makeRpcError(id, -32600, "Invalid JSON-RPC 2.0 Request");
    }

    const canvas = this.canvases.get(canvasId);
    if (!canvas) {
      return hasId
        ? makeRpcError(id, -32001, `Canvas "${canvasId}" is not mounted`)
        : null;
    }

    if (canvas.inFlightCalls >= this.maxInFlightCalls) {
      return hasId
        ? makeRpcError(
            id,
            -32029,
            `Canvas "${canvasId}" exceeded max concurrent in-flight calls (${this.maxInFlightCalls})`,
          )
        : null;
    }

    const params =
      typeof req.params === "object" &&
      req.params !== null &&
      !Array.isArray(req.params)
        ? (req.params as Record<string, unknown>)
        : {};

    canvas.inFlightCalls++;
    try {
      switch (req.method) {
        case "tools/call": {
          const toolName =
            typeof params.name === "string" && params.name.trim()
              ? params.name.trim()
              : typeof params.toolName === "string" && params.toolName.trim()
                ? params.toolName.trim()
                : "";
          if (!toolName) {
            return hasId
              ? makeRpcError(id, -32602, "tools/call requires non-empty name")
              : null;
          }

          // Enforce strict same-server scope
          if (
            params.serverName !== undefined &&
            params.serverName !== canvas.serverName
          ) {
            return makeRpcError(
              id,
              -32003,
              `Cross-server tool call denied: canvas "${canvasId}" is scoped to "${canvas.serverName}", cannot target "${String(params.serverName)}"`,
            );
          }

          const args =
            typeof params.arguments === "object" &&
            params.arguments !== null &&
            !Array.isArray(params.arguments)
              ? (params.arguments as Record<string, unknown>)
              : {};

          if (this.evaluateApproval) {
            let approval: AppBridgeApprovalResult;
            try {
              approval = await this.evaluateApproval({
                canvasId: canvas.canvasId,
                sessionId: canvas.sessionId,
                serverName: canvas.serverName,
                toolName,
                args,
              });
            } catch (err) {
              return makeRpcError(
                id,
                -32003,
                `Tool call denied (approval check failed): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            if (!approval || approval.decision !== "allow") {
              return makeRpcError(
                id,
                -32003,
                approval?.reason ??
                  `Tool call "${toolName}" denied by approval policy`,
              );
            }
          }

          let result: unknown;
          if (this.invokeServerTool) {
            result = await this.invokeServerTool(
              canvas.serverName,
              toolName,
              args,
              { canvasId: canvas.canvasId, sessionId: canvas.sessionId },
            );
          } else if (this.mcpManager) {
            result = await this.mcpManager.callServerTool(
              canvas.serverName,
              toolName,
              args,
              { sessionId: canvas.sessionId },
            );
          } else {
            return makeRpcError(
              id,
              -32603,
              "No MCP tool invoker configured on AppBridgeHost",
            );
          }

          return hasId ? makeRpcResult(id, result) : null;
        }

        case "ui/open-link": {
          const rawUrl = typeof params.url === "string" ? params.url : "";
          let parsed: URL;
          try {
            parsed = new URL(rawUrl);
          } catch {
            return makeRpcError(id, -32602, "ui/open-link requires a valid URL");
          }

          if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return makeRpcError(
              id,
              -32003,
              `Disallowed URL protocol "${parsed.protocol}"; only http: and https: are allowed`,
            );
          }

          await this.onOpenLink?.({
            canvasId: canvas.canvasId,
            sessionId: canvas.sessionId,
            serverName: canvas.serverName,
            url: parsed.toString(),
          });

          return hasId
            ? makeRpcResult(id, { ok: true, url: parsed.toString() })
            : null;
        }

        case "ui/message": {
          if (canvas.entrypoint === "global") {
            return makeRpcError(
              id,
              -32003,
              'ui/message is disabled for "global" canvas entrypoints',
            );
          }
          const result = await this.onUiMessage?.({
            canvasId: canvas.canvasId,
            sessionId: canvas.sessionId,
            serverName: canvas.serverName,
            entrypoint: canvas.entrypoint,
            message: params,
          });
          return hasId ? makeRpcResult(id, result ?? { ok: true }) : null;
        }

        case "ui/update-model-context": {
          if (canvas.entrypoint === "global") {
            return makeRpcError(
              id,
              -32003,
              'ui/update-model-context is disabled for "global" canvas entrypoints',
            );
          }
          const result = await this.onUpdateModelContext?.({
            canvasId: canvas.canvasId,
            sessionId: canvas.sessionId,
            serverName: canvas.serverName,
            entrypoint: canvas.entrypoint,
            context: params,
          });
          return hasId ? makeRpcResult(id, result ?? { ok: true }) : null;
        }

        case "ui/notifications/size-changed": {
          const widthCheck = validateDimension(params.width);
          const heightCheck = validateDimension(params.height);
          if (
            !widthCheck.ok ||
            !heightCheck.ok ||
            (widthCheck.value === undefined && heightCheck.value === undefined)
          ) {
            return hasId
              ? makeRpcError(
                  id,
                  -32602,
                  `ui/notifications/size-changed requires bounded finite width/height (0..${MAX_CANVAS_DIMENSION_PX})`,
                )
              : null;
          }

          await this.onSizeChanged?.({
            canvasId: canvas.canvasId,
            sessionId: canvas.sessionId,
            width: widthCheck.value,
            height: heightCheck.value,
          });

          return hasId ? makeRpcResult(id, { ok: true }) : null;
        }

        case "ui/initialize": {
          const allowContext = canvas.entrypoint !== "global";
          return hasId
            ? makeRpcResult(id, {
                protocolVersion: "2025-11-21",
                hostInfo: { name: "harness", version: "0.1.0" },
                hostCapabilities: {
                  openLinks: {},
                  serverTools: {},
                  ...(allowContext
                    ? { message: {}, updateModelContext: {} }
                    : {}),
                },
              })
            : null;
        }

        default: {
          return hasId
            ? makeRpcError(id, -32601, `Method not found: ${req.method}`)
            : null;
        }
      }
    } catch (err) {
      return hasId
        ? makeRpcError(
            id,
            -32603,
            err instanceof Error ? err.message : String(err),
          )
        : null;
    } finally {
      canvas.inFlightCalls = Math.max(0, canvas.inFlightCalls - 1);
    }
  }
}

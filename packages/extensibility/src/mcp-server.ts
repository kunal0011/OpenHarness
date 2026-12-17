import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { PermissionDecision, ToolContext } from "@harness/core";
import { clampPermission, type PermissionEngine } from "@harness/sandbox";
import type { AnyTool, ToolRegistry } from "@harness/tools";
import type { z } from "zod";
import type { JsonRpcRequest, JsonRpcResponse } from "./mcp-manager";
import type { TokenVault } from "./token-vault";

export interface McpServerOptions {
  name?: string;
  version?: string;
  registry: ToolRegistry;
  permissionEngine?: PermissionEngine;
  tokenVault?: TokenVault;
  workspaceDir?: string;
  permissionCeiling?: PermissionDecision;
  includeDeferred?: boolean;
  onPermissionAsk?: (req: {
    toolName: string;
    args: Record<string, unknown>;
  }) => Promise<boolean> | boolean;
}

export interface McpHttpServerOptions {
  hostname?: string;
  port?: number;
  path?: string;
  /** Bearer token required on every HTTP request (auto-generated if omitted; empty string throws). */
  authToken?: string;
  /** Explicit Origin header allowlist. When omitted, only loopback origins are accepted when Origin is sent. */
  allowedOrigins?: string[];
}

export interface McpHttpServerHandle {
  url: string;
  port: number;
  authToken: string;
  stop: () => void;
}

export interface McpStdioOptions {
  input?: ReadableStream<Uint8Array>;
  output?: { write: (chunk: string) => void };
}

function makeErrorResponse(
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

interface ZodDefLike {
  typeName?: string;
  description?: string;
  innerType?: z.ZodTypeAny;
  schema?: z.ZodTypeAny;
  type?: z.ZodTypeAny;
  in?: z.ZodTypeAny;
  defaultValue?: () => unknown;
  shape?: () => Record<string, z.ZodTypeAny>;
  unknownKeys?: string;
  valueType?: z.ZodTypeAny;
  options?: z.ZodTypeAny[] | Map<unknown, z.ZodTypeAny>;
  left?: z.ZodTypeAny;
  right?: z.ZodTypeAny;
  values?: readonly unknown[] | Record<string, string | number>;
  value?: unknown;
  items?: z.ZodTypeAny[];
  minLength?: { value: number } | null;
  maxLength?: { value: number } | null;
  exactLength?: { value: number } | null;
  checks?: Array<{
    kind?: string;
    value?: number;
    inclusive?: boolean;
    regex?: RegExp;
  }>;
}

function unwrapZodMeta(schema: z.ZodTypeAny): {
  inner: z.ZodTypeAny;
  optional: boolean;
  nullable: boolean;
  description?: string;
  hasDefault: boolean;
  defaultValue?: unknown;
} {
  let current: z.ZodTypeAny = schema;
  let optional = false;
  let nullable = false;
  let hasDefault = false;
  let defaultValue: unknown;
  let description: string | undefined = schema.description;

  for (let i = 0; i < 16; i += 1) {
    const def = (current as unknown as { _def?: ZodDefLike })._def;
    if (!def) break;
    if (!description && typeof def.description === "string") {
      description = def.description;
    }

    switch (def.typeName) {
      case "ZodOptional":
        optional = true;
        if (def.innerType) {
          current = def.innerType;
          continue;
        }
        break;
      case "ZodDefault":
        optional = true;
        hasDefault = true;
        if (typeof def.defaultValue === "function") {
          try {
            defaultValue = def.defaultValue();
          } catch {
            // ignore non-pure default factories
          }
        }
        if (def.innerType) {
          current = def.innerType;
          continue;
        }
        break;
      case "ZodNullable":
        nullable = true;
        if (def.innerType) {
          current = def.innerType;
          continue;
        }
        break;
      case "ZodReadonly":
      case "ZodCatch":
        if (def.innerType) {
          current = def.innerType;
          continue;
        }
        break;
      case "ZodEffects":
        if (def.schema) {
          current = def.schema;
          continue;
        }
        break;
      case "ZodBranded":
        if (def.type) {
          current = def.type;
          continue;
        }
        break;
      case "ZodPipeline":
        if (def.in) {
          current = def.in;
          continue;
        }
        break;
      default:
        break;
    }
    break;
  }

  if (!description) {
    description = current.description;
  }
  return { inner: current, optional, nullable, description, hasDefault, defaultValue };
}

function applyNullable(
  schemaObj: Record<string, unknown>,
  nullable: boolean,
): Record<string, unknown> {
  if (!nullable) {
    return schemaObj;
  }
  if (typeof schemaObj.type === "string" && schemaObj.type !== "null") {
    return { ...schemaObj, type: [schemaObj.type, "null"] };
  }
  if (Array.isArray(schemaObj.type) && !schemaObj.type.includes("null")) {
    return { ...schemaObj, type: [...schemaObj.type, "null"] };
  }
  return { anyOf: [schemaObj, { type: "null" }] };
}

export function zodToJsonSchema(
  schema: z.ZodTypeAny,
  depth = 0,
): Record<string, unknown> {
  if (!schema || depth > 16) {
    return {};
  }

  const { inner, nullable, description, hasDefault, defaultValue } =
    unwrapZodMeta(schema);
  const def = (inner as unknown as { _def?: ZodDefLike })._def;
  const typeName = def?.typeName;

  let out: Record<string, unknown>;

  switch (typeName) {
    case "ZodObject": {
      const shape =
        typeof def?.shape === "function" ? def.shape() : {};
      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      for (const [key, fieldSchema] of Object.entries(shape)) {
        const meta = unwrapZodMeta(fieldSchema);
        properties[key] = zodToJsonSchema(fieldSchema, depth + 1);
        if (!meta.optional) {
          required.push(key);
        }
      }

      out = {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
        ...(def?.unknownKeys === "strict" ? { additionalProperties: false } : {}),
      };
      break;
    }

    case "ZodArray": {
      const items = def?.type
        ? zodToJsonSchema(def.type, depth + 1)
        : {};
      out = {
        type: "array",
        items,
      };
      if (def?.minLength) out.minItems = def.minLength.value;
      if (def?.maxLength) out.maxItems = def.maxLength.value;
      if (def?.exactLength) {
        out.minItems = def.exactLength.value;
        out.maxItems = def.exactLength.value;
      }
      break;
    }

    case "ZodTuple": {
      const prefixItems = Array.isArray(def?.items)
        ? def.items.map((item) => zodToJsonSchema(item, depth + 1))
        : [];
      out = {
        type: "array",
        prefixItems,
        minItems: prefixItems.length,
        maxItems: prefixItems.length,
      };
      break;
    }

    case "ZodRecord": {
      out = {
        type: "object",
        additionalProperties: def?.valueType
          ? zodToJsonSchema(def.valueType, depth + 1)
          : {},
      };
      break;
    }

    case "ZodString": {
      out = { type: "string" };
      for (const check of def?.checks ?? []) {
        if (check.kind === "min" && typeof check.value === "number") {
          out.minLength = check.value;
        } else if (check.kind === "max" && typeof check.value === "number") {
          out.maxLength = check.value;
        } else if (check.kind === "length" && typeof check.value === "number") {
          out.minLength = check.value;
          out.maxLength = check.value;
        } else if (check.kind === "email") {
          out.format = "email";
        } else if (check.kind === "url") {
          out.format = "uri";
        } else if (check.kind === "uuid") {
          out.format = "uuid";
        } else if (check.kind === "regex" && check.regex) {
          out.pattern = check.regex.source;
        }
      }
      break;
    }

    case "ZodNumber": {
      const isInt = Boolean(def?.checks?.some((c) => c.kind === "int"));
      out = { type: isInt ? "integer" : "number" };
      for (const check of def?.checks ?? []) {
        if (check.kind === "min" && typeof check.value === "number") {
          if (check.inclusive === false) {
            out.exclusiveMinimum = check.value;
          } else {
            out.minimum = check.value;
          }
        } else if (check.kind === "max" && typeof check.value === "number") {
          if (check.inclusive === false) {
            out.exclusiveMaximum = check.value;
          } else {
            out.maximum = check.value;
          }
        }
      }
      break;
    }

    case "ZodBigInt":
      out = { type: "integer" };
      break;

    case "ZodBoolean":
      out = { type: "boolean" };
      break;

    case "ZodDate":
      out = { type: "string", format: "date-time" };
      break;

    case "ZodNull":
      out = { type: "null" };
      break;

    case "ZodEnum":
      out = {
        type: "string",
        enum: Array.isArray(def?.values) ? [...def.values] : [],
      };
      break;

    case "ZodNativeEnum": {
      const rawVals = def?.values ?? {};
      const values = Object.entries(rawVals)
        .filter(([k]) => typeof (rawVals as Record<string, unknown>)[(rawVals as Record<string, string>)[k]!] !== "number")
        .map(([, v]) => v);
      out = { enum: values };
      break;
    }

    case "ZodLiteral": {
      const val = def?.value;
      const litType =
        val === null
          ? "null"
          : typeof val === "number"
            ? Number.isInteger(val)
              ? "integer"
              : "number"
            : typeof val === "string" || typeof val === "boolean"
              ? typeof val
              : undefined;
      out = {
        ...(litType ? { type: litType } : {}),
        enum: [val],
      };
      break;
    }

    case "ZodUnion":
    case "ZodDiscriminatedUnion": {
      const rawOptions = Array.isArray(def?.options)
        ? def.options
        : def?.options instanceof Map
          ? Array.from(def.options.values())
          : [];
      out = {
        anyOf: rawOptions.map((opt) => zodToJsonSchema(opt, depth + 1)),
      };
      break;
    }

    case "ZodIntersection":
      out = {
        allOf: [
          ...(def?.left ? [zodToJsonSchema(def.left, depth + 1)] : []),
          ...(def?.right ? [zodToJsonSchema(def.right, depth + 1)] : []),
        ],
      };
      break;

    default:
      out = {};
      break;
  }

  out = applyNullable(out, nullable);
  if (description) {
    out.description = description;
  }
  if (hasDefault && defaultValue !== undefined) {
    try {
      JSON.stringify(defaultValue);
      out.default = defaultValue;
    } catch {
      // ignore unserializable defaults
    }
  }
  return out;
}

function describeToolInputSchema(tool: AnyTool): Record<string, unknown> {
  const raw = (tool as { rawInputSchema?: unknown }).rawInputSchema;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (!tool.inputSchema) {
    return { type: "object", properties: {} };
  }
  const converted = zodToJsonSchema(tool.inputSchema);
  if (converted.type === "object" || converted.anyOf || converted.allOf) {
    return converted;
  }
  return { type: "object", properties: {} };
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function isOriginAllowed(
  originHeader: string,
  allowedOrigins?: readonly string[],
): boolean {
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed === "null" || trimmed === "*") {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const canonicalOrigin = parsed.origin;
  if (allowedOrigins && allowedOrigins.length > 0) {
    return allowedOrigins.some((entry) => {
      try {
        return new URL(entry).origin === canonicalOrigin;
      } catch {
        return false;
      }
    });
  }
  const host = parsed.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

/**
 * MCP server (`harness mcp serve` backend) that exposes registered Harness tools
 * over stdio or Streamable HTTP JSON-RPC 2.0, enforcing PermissionEngine checks
 * and TokenVault output redaction.
 */
export class McpServer {
  private readonly name: string;
  private readonly version: string;
  private readonly registry: ToolRegistry;
  private readonly permissionEngine?: PermissionEngine;
  private readonly tokenVault?: TokenVault;
  private readonly workspaceDir: string;
  private readonly permissionCeiling: PermissionDecision;
  private readonly includeDeferred: boolean;
  private readonly onPermissionAsk?: McpServerOptions["onPermissionAsk"];

  constructor(options: McpServerOptions) {
    this.name = options.name ?? "harness";
    this.version = options.version ?? "0.1.0";
    this.registry = options.registry;
    this.permissionEngine = options.permissionEngine;
    this.tokenVault = options.tokenVault;
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.permissionCeiling = options.permissionCeiling ?? "allow";
    this.includeDeferred = options.includeDeferred ?? false;
    this.onPermissionAsk = options.onPermissionAsk;
  }

  async handleJsonRpc(rawRequest: unknown): Promise<JsonRpcResponse | null> {
    if (typeof rawRequest !== "object" || rawRequest === null) {
      return makeErrorResponse(null, -32600, "Invalid Request");
    }

    const req = rawRequest as Partial<JsonRpcRequest>;
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return makeErrorResponse(id, -32600, "Invalid JSON-RPC 2.0 Request");
    }

    // Notifications (no id) do not receive a JSON-RPC response
    if (!hasId || req.method.startsWith("notifications/")) {
      return null;
    }

    switch (req.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: this.name,
              version: this.version,
            },
          },
        };

      case "ping":
        return {
          jsonrpc: "2.0",
          id,
          result: {},
        };

      case "tools/list": {
        const tools = this.registry
          .list({ includeDeferred: this.includeDeferred })
          .map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: describeToolInputSchema(tool),
          }));
        return {
          jsonrpc: "2.0",
          id,
          result: { tools },
        };
      }

      case "tools/call": {
        const params = req.params ?? {};
        const toolName =
          typeof params.name === "string" ? params.name : undefined;
        const rawArgs =
          typeof params.arguments === "object" &&
          params.arguments !== null &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};

        if (!toolName) {
          return makeErrorResponse(id, -32602, 'Missing tool "name"');
        }

        const tool = this.registry.get(toolName);
        if (!tool) {
          return makeErrorResponse(id, -32602, `Unknown tool "${toolName}"`);
        }

        // Fail-closed permission check (always clamped against permissionCeiling)
        const decision = this.permissionEngine
          ? this.permissionEngine.evaluate(tool, rawArgs, this.permissionCeiling)
          : clampPermission(tool.permission, this.permissionCeiling);

        if (decision === "deny") {
          return makeErrorResponse(
            id,
            -32001,
            `Permission denied for tool "${toolName}"`,
          );
        }
        if (decision === "ask") {
          const approved = this.onPermissionAsk
            ? await this.onPermissionAsk({ toolName, args: rawArgs })
            : false;
          if (!approved) {
            return makeErrorResponse(
              id,
              -32001,
              `Approval required for tool "${toolName}" (fail-closed)`,
            );
          }
        }

        const parsed = tool.inputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeErrorResponse(
            id,
            -32602,
            `Invalid arguments for "${toolName}": ${parsed.error.message}`,
          );
        }

        const context: ToolContext = {
          sessionId: "mcp-server",
          turnId: randomUUID(),
          toolCallId: randomUUID(),
          workspaceDir: this.workspaceDir,
          abortSignal: new AbortController().signal,
          permissionCeiling: this.permissionCeiling,
        };

        try {
          const output = await tool.execute(parsed.data, context);
          const rawText =
            typeof output === "string" ? output : JSON.stringify(output);
          const safeText = this.tokenVault
            ? this.tokenVault.redact(rawText)
            : rawText;

          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: safeText }],
            },
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const safeMessage = this.tokenVault
            ? this.tokenVault.redact(message)
            : message;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: safeMessage }],
              isError: true,
            },
          };
        }
      }

      default:
        return makeErrorResponse(id, -32601, `Method not found: ${req.method}`);
    }
  }

  /**
   * Starts a Streamable HTTP MCP server endpoint with mandatory Bearer token
   * authentication and strict Origin header validation.
   */
  serveHttp(options: McpHttpServerOptions = {}): McpHttpServerHandle {
    const hostname = options.hostname ?? "127.0.0.1";
    const port = options.port ?? 0;
    const path = options.path ?? "/mcp";
    if (options.authToken !== undefined && options.authToken.trim().length === 0) {
      throw new Error("McpServer.serveHttp authToken must not be empty");
    }
    const authToken = options.authToken?.trim() || randomBytes(32).toString("hex");
    const allowedOrigins = options.allowedOrigins;

    const server = Bun.serve({
      hostname,
      port,
      fetch: async (request) => {
        const origin = request.headers.get("origin");
        if (origin !== null && !isOriginAllowed(origin, allowedOrigins)) {
          return Response.json(
            makeErrorResponse(null, -32001, "Forbidden Origin"),
            { status: 403 },
          );
        }

        const authHeader = request.headers.get("authorization") ?? "";
        const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
        if (!bearerMatch?.[1] || !constantTimeTokenMatch(bearerMatch[1].trim(), authToken)) {
          return Response.json(
            makeErrorResponse(null, -32001, "Unauthorized"),
            {
              status: 401,
              headers: { "WWW-Authenticate": "Bearer" },
            },
          );
        }

        const url = new URL(request.url);
        if (request.method !== "POST") {
          return new Response("Method Not Allowed", { status: 405 });
        }
        if (path && url.pathname !== path && url.pathname !== "/") {
          return new Response("Not Found", { status: 404 });
        }

        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return Response.json(
            makeErrorResponse(null, -32700, "Parse error"),
            { status: 400 },
          );
        }

        const rpcResponse = await this.handleJsonRpc(body);
        if (rpcResponse === null) {
          return new Response(null, { status: 202 });
        }
        return Response.json(rpcResponse);
      },
    });

    const boundPort = server.port ?? port;
    return {
      url: `http://${hostname}:${boundPort}${path}`,
      port: boundPort,
      authToken,
      stop: () => {
        server.stop(true);
      },
    };
  }

  /**
   * Serves newline-delimited JSON-RPC 2.0 over stdio (`harness mcp serve`).
   */
  async serveStdio(options: McpStdioOptions = {}): Promise<void> {
    const input = options.input ?? Bun.stdin.stream();
    const output = options.output ?? process.stdout;
    const decoder = new TextDecoder();
    let buffer = "";

    for await (const chunk of input) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          output.write(
            `${JSON.stringify(makeErrorResponse(null, -32700, "Parse error"))}\n`,
          );
          continue;
        }
        const response = await this.handleJsonRpc(parsed);
        if (response !== null) {
          output.write(`${JSON.stringify(response)}\n`);
        }
      }
    }
  }
}

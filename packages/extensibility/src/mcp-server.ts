import { randomUUID } from "node:crypto";
import type { PermissionDecision, ToolContext } from "@harness/core";
import { clampPermission, type PermissionEngine } from "@harness/sandbox";
import type { AnyTool, ToolRegistry } from "@harness/tools";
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
}

export interface McpHttpServerHandle {
  url: string;
  port: number;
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

function describeToolInputSchema(tool: AnyTool): Record<string, unknown> {
  const schema = tool.inputSchema as {
    _def?: {
      typeName?: string;
      shape?: () => Record<string, unknown>;
    };
  };
  if (schema?._def?.typeName === "ZodObject" && typeof schema._def.shape === "function") {
    const shape = schema._def.shape();
    const properties: Record<string, unknown> = {};
    for (const key of Object.keys(shape)) {
      properties[key] = {};
    }
    return {
      type: "object",
      properties,
    };
  }
  return { type: "object" };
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
          typeof params.arguments === "object" && params.arguments !== null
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
   * Starts a Streamable HTTP MCP server endpoint.
   */
  serveHttp(options: McpHttpServerOptions = {}): McpHttpServerHandle {
    const hostname = options.hostname ?? "localhost";
    const port = options.port ?? 0;
    const path = options.path ?? "/mcp";

    const server = Bun.serve({
      hostname,
      port,
      fetch: async (request) => {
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

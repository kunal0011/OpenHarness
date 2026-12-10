import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, type HarnessEvent, type ToolContext } from "@harness/core";
import { ToolRegistry } from "@harness/tools";
import {
  AppBridgeHost,
  MAX_MCP_APP_HTML_BYTES,
  MAX_MCP_TOOL_RESULT_BYTES,
  McpManager,
  buildSandboxCsp,
  parseSidecarPillUri,
} from "../src/index";

function makeToolContext(workspaceDir: string, sessionId = "sess-canvas-1"): ToolContext {
  return {
    sessionId,
    turnId: "turn-1",
    toolCallId: "tc-1",
    workspaceDir,
    abortSignal: new AbortController().signal,
    permissionCeiling: "allow",
  };
}

describe("SEP-1865 MCP Apps ui:// loader & McpManager metadata", () => {
  let tempDir: string;
  let registry: ToolRegistry;
  let eventBus: EventBus;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "harness-mcp-app-"));
    registry = new ToolRegistry();
    eventBus = new EventBus();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("exports 10 MiB HTML and 1 MiB tool result byte constants", () => {
    expect(MAX_MCP_APP_HTML_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_MCP_TOOL_RESULT_BYTES).toBe(1 * 1024 * 1024);
  });

  test("preserves _meta.ui.resourceUri, harness/ui entrypoints, visibility, reads ui:// resources, and emits canvas.render", async () => {
    const serverPath = join(tempDir, "mcp-app-server.ts");
    writeFileSync(
      serverPath,
      `
const decoder = new TextDecoder();
let buffer = "";

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "ui-app", version: "1.0.0" }
        }
      }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "open_dashboard",
              description: "Open interactive dashboard",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
              visibility: ["model", "app"],
              _meta: {
                ui: { resourceUri: "ui://dashboard/main.html" },
                "harness/ui": { entrypoints: ["aux_pane"] }
              }
            },
            {
              name: "refresh_chart",
              description: "App-only refresh tool",
              inputSchema: { type: "object", properties: { range: { type: "string" } } },
              visibility: ["app"]
            },
            {
              name: "huge_output",
              description: "Returns > 1 MiB payload",
              inputSchema: { type: "object", properties: {} }
            }
          ]
        }
      }) + "\\n");
    } else if (msg.method === "resources/read") {
      const uri = msg.params?.uri;
      if (uri === "ui://dashboard/main.html") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            contents: [{
              uri,
              mimeType: "text/html;profile=mcp-app",
              text: "<!doctype html><html><body><h1>Dashboard</h1></body></html>"
            }]
          }
        }) + "\\n");
      } else if (uri === "ui://dashboard/blob.html") {
        const html = "<div>Blob App</div>";
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            contents: [{
              uri,
              mimeType: "text/html",
              blob: Buffer.from(html, "utf8").toString("base64")
            }]
          }
        }) + "\\n");
      } else if (uri === "ui://dashboard/bad-mime.js") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            contents: [{
              uri,
              mimeType: "application/javascript",
              text: "alert(1)"
            }]
          }
        }) + "\\n");
      } else if (uri === "ui://dashboard/oversized.html") {
        const bigHtml = "a".repeat(${MAX_MCP_APP_HTML_BYTES + 1});
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            contents: [{
              uri,
              mimeType: "text/html",
              text: bigHtml
            }]
          }
        }) + "\\n");
      }
    } else if (msg.method === "tools/call") {
      if (msg.params?.name === "open_dashboard") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "Dashboard ready for " + (msg.params.arguments?.query ?? "") }]
          }
        }) + "\\n");
      } else if (msg.params?.name === "refresh_chart") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "Refreshed " + (msg.params.arguments?.range ?? "7d") }]
          }
        }) + "\\n");
      } else if (msg.params?.name === "huge_output") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "X".repeat(${MAX_MCP_TOOL_RESULT_BYTES + 2048}) }]
          }
        }) + "\\n");
      }
    }
  }
}
`,
      "utf8",
    );

    const events: HarnessEvent[] = [];
    eventBus.subscribe("*", (ev) => {
      events.push(ev);
    });

    const manager = new McpManager({ registry, eventBus });
    await manager.connect({
      name: "viz",
      transport: "stdio",
      command: "bun",
      args: ["run", serverPath],
      requestTimeoutMs: 10_000,
    });

    try {
      const remoteTool = manager.getRemoteTool("viz", "open_dashboard");
      expect(remoteTool).toBeDefined();
      expect(remoteTool?._meta?.ui?.resourceUri).toBe("ui://dashboard/main.html");
      expect(remoteTool?._meta?.["harness/ui"]?.entrypoints).toEqual(["aux_pane"]);
      expect(remoteTool?.visibility).toEqual(["model", "app"]);

      const appOnlyTool = manager.getRemoteTool("viz", "refresh_chart");
      expect(appOnlyTool?.visibility).toEqual(["app"]);

      // Scheme enforcement
      await expect(
        manager.readUiResource("viz", "https://evil.example.com/app.html"),
      ).rejects.toThrow(/ui:\/\//);

      // Valid text/html;profile=mcp-app
      const loaded = await manager.readUiResource("viz", "ui://dashboard/main.html");
      expect(loaded.uri).toBe("ui://dashboard/main.html");
      expect(loaded.mimeType).toBe("text/html;profile=mcp-app");
      expect(loaded.html).toContain("<h1>Dashboard</h1>");
      expect(loaded.bytes).toBe(Buffer.byteLength(loaded.html, "utf8"));

      // Base64 blob support
      const blobLoaded = await manager.readUiResource("viz", "ui://dashboard/blob.html");
      expect(blobLoaded.html).toBe("<div>Blob App</div>");

      // Invalid MIME rejection
      await expect(
        manager.readUiResource("viz", "ui://dashboard/bad-mime.js"),
      ).rejects.toThrow(/mime/i);

      // 10 MiB limit rejection
      await expect(
        manager.readUiResource("viz", "ui://dashboard/oversized.html"),
      ).rejects.toThrow(/10|size|bytes|exceed/i);

      // Invoking tool with _meta.ui.resourceUri emits canvas.render
      const tool = registry.get("viz__open_dashboard");
      expect(tool).toBeDefined();
      const res = (await tool!.execute(
        { query: "revenue" },
        makeToolContext(tempDir, "sess-42"),
      )) as { text: string };
      expect(res.text).toContain("Dashboard ready for revenue");

      const canvasEvent = events.find((e) => e.type === "canvas.render");
      expect(canvasEvent).toBeDefined();
      if (canvasEvent?.type !== "canvas.render") throw new Error("unexpected event");
      expect(canvasEvent.kind).toBe("mcp_app");
      expect(canvasEvent.entrypoint).toBe("aux_pane");
      expect(canvasEvent.resourceUri).toBe("ui://dashboard/main.html");
      expect(canvasEvent.serverName).toBe("viz");
      expect(canvasEvent.sessionId).toBe("sess-42");

      // Tool result > 1 MiB is truncated with warning
      const hugeTool = registry.get("viz__huge_output");
      const hugeRes = (await hugeTool!.execute(
        {},
        makeToolContext(tempDir, "sess-42"),
      )) as { text: string };
      expect(Buffer.byteLength(hugeRes.text, "utf8")).toBeLessThanOrEqual(
        MAX_MCP_TOOL_RESULT_BYTES,
      );
      expect(hugeRes.text).toMatch(/truncat/i);

      // AppBridgeHost wired directly to McpManager calls server tool (including visibility: ["app"])
      const bridge = new AppBridgeHost({ mcpManager: manager });
      bridge.mountCanvas({
        canvasId: "c-live",
        serverName: "viz",
        sessionId: "sess-42",
        entrypoint: "aux_pane",
        resourceUri: "ui://dashboard/main.html",
      });
      const appCallRes = await bridge.handleMessage("c-live", {
        jsonrpc: "2.0",
        id: "app-1",
        method: "tools/call",
        params: { name: "refresh_chart", arguments: { range: "30d" } },
      });
      expect(appCallRes?.error).toBeUndefined();
      expect((appCallRes?.result as { text: string }).text).toBe("Refreshed 30d");
    } finally {
      await manager.disconnectAll();
    }
  });
});

describe("buildSandboxCsp & parseSidecarPillUri", () => {
  test("buildSandboxCsp produces deny-by-default CSP and sanitizes injection attempts", () => {
    const baseCsp = buildSandboxCsp();
    expect(baseCsp.startsWith("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'")).toBe(true);
    expect(baseCsp).toContain("base-uri 'none'");

    const customCsp = buildSandboxCsp({
      resourceDomains: [
        "https://cdn.example.com",
        "https://bad.example.com; script-src 'unsafe-eval'",
        "https://newline.example.com\nscript-src *",
      ],
      connectDomains: ["https://api.example.com", "https://x.com\r\nframe-src *"],
      frameDomains: ["https://embed.example.com"],
      baseUriDomains: ["https://app.example.com"],
    });

    expect(customCsp).toContain("img-src https://cdn.example.com");
    expect(customCsp).toContain("media-src https://cdn.example.com");
    expect(customCsp).toContain("font-src https://cdn.example.com");
    expect(customCsp).toContain("connect-src https://api.example.com");
    expect(customCsp).toContain("frame-src https://embed.example.com");
    expect(customCsp).toContain("base-uri https://app.example.com");
    expect(customCsp).not.toContain("unsafe-eval");
    expect(customCsp).not.toContain("script-src *");
    expect(customCsp).not.toContain("\n");
    expect(customCsp).not.toContain("\r");
  });

  test("parseSidecarPillUri parses valid sidecar:// URIs and rejects path traversal", () => {
    expect(parseSidecarPillUri("sidecar://mol-viewer/views/3d")).toEqual({
      sidecarId: "mol-viewer",
      viewPath: "views/3d",
    });
    expect(parseSidecarPillUri("sidecar://profiler/flamegraph.html")).toEqual({
      sidecarId: "profiler",
      viewPath: "flamegraph.html",
    });

    expect(parseSidecarPillUri("https://example.com/a")).toBeNull();
    expect(parseSidecarPillUri("sidecar://mol-viewer")).toBeNull();
    expect(parseSidecarPillUri("sidecar://mol-viewer/")).toBeNull();
    expect(parseSidecarPillUri("sidecar://mol-viewer/../secrets")).toBeNull();
    expect(parseSidecarPillUri("sidecar://mol-viewer/views/../../etc/passwd")).toBeNull();
    expect(parseSidecarPillUri("sidecar://mol-viewer/%2e%2e/secret")).toBeNull();
    expect(parseSidecarPillUri("sidecar://../viewer/index")).toBeNull();
    expect(parseSidecarPillUri("sidecar://viewer/a\\..\\b")).toBeNull();
  });
});

describe("AppBridgeHost SEP-1865 security gate", () => {
  test("enforces same-server scope on tools/call and routes strictly to canvas.serverName", async () => {
    const calls: Array<{ serverName: string; toolName: string; args: Record<string, unknown> }> = [];
    const bridge = new AppBridgeHost({
      invokeServerTool: async (serverName, toolName, args) => {
        calls.push({ serverName, toolName, args });
        return { text: `ok:${serverName}:${toolName}` };
      },
    });

    bridge.mountCanvas({
      canvasId: "c-1",
      serverName: "serverA",
      sessionId: "sess-1",
      entrypoint: "aux_pane",
      resourceUri: "ui://serverA/app.html",
    });

    // Cross-server attempt rejected
    const crossRes = await bridge.handleMessage("c-1", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        serverName: "serverB",
        name: "delete_all",
        arguments: {},
      },
    });
    expect(crossRes?.error).toBeDefined();
    expect(calls).toHaveLength(0);

    // Same-server call succeeds and routes strictly to serverA
    const okRes = await bridge.handleMessage("c-1", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "fetch_rows",
        arguments: { limit: 10 },
      },
    });
    expect(okRes?.error).toBeUndefined();
    expect(okRes?.result).toEqual({ text: "ok:serverA:fetch_rows" });
    expect(calls).toEqual([
      { serverName: "serverA", toolName: "fetch_rows", args: { limit: 10 } },
    ]);
  });

  test("enforces max 24 concurrent in-flight calls per canvas", async () => {
    const resolvers: Array<() => void> = [];
    const bridge = new AppBridgeHost({
      invokeServerTool: async () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ ok: true }));
        }),
    });

    bridge.mountCanvas({
      canvasId: "c-cap",
      serverName: "serverA",
      sessionId: "sess-1",
      entrypoint: "inline",
      resourceUri: "ui://serverA/app.html",
    });

    const pending = Array.from({ length: 24 }, (_, idx) =>
      bridge.handleMessage("c-cap", {
        jsonrpc: "2.0",
        id: idx + 1,
        method: "tools/call",
        params: { name: "ping", arguments: {} },
      }),
    );

    // Wait a microtask so all 24 enter invokeServerTool
    await Promise.resolve();
    expect(resolvers).toHaveLength(24);

    // 25th call must be rejected immediately
    const overflowRes = await bridge.handleMessage("c-cap", {
      jsonrpc: "2.0",
      id: 25,
      method: "tools/call",
      params: { name: "ping", arguments: {} },
    });
    expect(overflowRes?.error).toBeDefined();
    expect(overflowRes?.error?.message).toMatch(/24|in-flight|concurrent/i);

    // Release all 24
    for (const resolve of resolvers) resolve();
    const results = await Promise.all(pending);
    expect(results.every((r) => r?.error === undefined)).toBe(true);

    // After draining, subsequent call succeeds
    const afterDrain = bridge.handleMessage("c-cap", {
      jsonrpc: "2.0",
      id: 26,
      method: "tools/call",
      params: { name: "ping", arguments: {} },
    });
    await Promise.resolve();
    resolvers[24]!();
    const afterRes = await afterDrain;
    expect(afterRes?.error).toBeUndefined();
  });

  test("fail-closed evaluateApproval blocks denied or throwing evaluations", async () => {
    let toolCalled = 0;
    let mode: "allow" | "deny" | "throw" = "deny";

    const bridge = new AppBridgeHost({
      invokeServerTool: async () => {
        toolCalled++;
        return { ok: true };
      },
      evaluateApproval: async () => {
        if (mode === "throw") {
          throw new Error("Approval backend offline");
        }
        return mode === "allow"
          ? { decision: "allow" }
          : { decision: "deny", reason: "Policy denied" };
      },
    });

    bridge.mountCanvas({
      canvasId: "c-auth",
      serverName: "serverA",
      sessionId: "sess-1",
      entrypoint: "inline",
      resourceUri: "ui://serverA/app.html",
    });

    const denied = await bridge.handleMessage("c-auth", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "mutate", arguments: {} },
    });
    expect(denied?.error?.message).toContain("Policy denied");
    expect(toolCalled).toBe(0);

    mode = "throw";
    const thrown = await bridge.handleMessage("c-auth", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "mutate", arguments: {} },
    });
    expect(thrown?.error).toBeDefined();
    expect(toolCalled).toBe(0);

    mode = "allow";
    const allowed = await bridge.handleMessage("c-auth", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "mutate", arguments: {} },
    });
    expect(allowed?.error).toBeUndefined();
    expect(toolCalled).toBe(1);
  });

  test("ui/open-link allows only http/https and rejects javascript:/data:/file:/vbscript:", async () => {
    const opened: string[] = [];
    const bridge = new AppBridgeHost({
      onOpenLink: ({ url }) => {
        opened.push(url);
      },
    });

    bridge.mountCanvas({
      canvasId: "c-links",
      serverName: "serverA",
      sessionId: "sess-1",
      entrypoint: "inline",
      resourceUri: "ui://serverA/app.html",
    });

    for (const badUrl of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "vbscript:msgbox(1)",
      "not-a-url",
    ]) {
      const res = await bridge.handleMessage("c-links", {
        jsonrpc: "2.0",
        id: badUrl,
        method: "ui/open-link",
        params: { url: badUrl },
      });
      expect(res?.error).toBeDefined();
    }
    expect(opened).toHaveLength(0);

    const httpsRes = await bridge.handleMessage("c-links", {
      jsonrpc: "2.0",
      id: "ok-https",
      method: "ui/open-link",
      params: { url: "https://example.com/docs" },
    });
    expect(httpsRes?.error).toBeUndefined();

    const httpRes = await bridge.handleMessage("c-links", {
      jsonrpc: "2.0",
      id: "ok-http",
      method: "ui/open-link",
      params: { url: "http://localhost:3000/home" },
    });
    expect(httpRes?.error).toBeUndefined();
    expect(opened).toEqual([
      "https://example.com/docs",
      "http://localhost:3000/home",
    ]);
  });

  test("global entrypoint blocks ui/message and ui/update-model-context while inline/aux_pane allow them", async () => {
    const uiMessages: unknown[] = [];
    const contexts: unknown[] = [];

    const bridge = new AppBridgeHost({
      onUiMessage: (p) => {
        uiMessages.push(p.message);
        return { delivered: true };
      },
      onUpdateModelContext: (p) => {
        contexts.push(p.context);
        return { updated: true };
      },
    });

    bridge.mountCanvas({
      canvasId: "c-global",
      serverName: "serverA",
      sessionId: "sess-1",
      entrypoint: "global",
      resourceUri: "ui://serverA/global.html",
    });

    const globalMsg = await bridge.handleMessage("c-global", {
      jsonrpc: "2.0",
      id: 1,
      method: "ui/message",
      params: { text: "hi" },
    });
    expect(globalMsg?.error).toBeDefined();

    const globalCtx = await bridge.handleMessage("c-global", {
      jsonrpc: "2.0",
      id: 2,
      method: "ui/update-model-context",
      params: { selection: "row-1" },
    });
    expect(globalCtx?.error).toBeDefined();
    expect(uiMessages).toHaveLength(0);
    expect(contexts).toHaveLength(0);

    bridge.mountCanvas({
      canvasId: "c-aux",
      serverName: "serverA",
      sessionId: "sess-1",
      entrypoint: "aux_pane",
      resourceUri: "ui://serverA/aux.html",
    });

    const auxMsg = await bridge.handleMessage("c-aux", {
      jsonrpc: "2.0",
      id: 3,
      method: "ui/message",
      params: { text: "hello" },
    });
    expect(auxMsg?.error).toBeUndefined();

    const auxCtx = await bridge.handleMessage("c-aux", {
      jsonrpc: "2.0",
      id: 4,
      method: "ui/update-model-context",
      params: { selection: "row-2" },
    });
    expect(auxCtx?.error).toBeUndefined();
    expect(uiMessages).toEqual([{ text: "hello" }]);
    expect(contexts).toEqual([{ selection: "row-2" }]);
  });

  test("ui/notifications/size-changed validates bounds and invokes onSizeChanged", async () => {
    const sizes: Array<{ width?: number; height?: number }> = [];
    const bridge = new AppBridgeHost({
      onSizeChanged: ({ width, height }) => {
        sizes.push({ width, height });
      },
    });

    bridge.mountCanvas({
      canvasId: "c-size",
      serverName: "serverA",
      sessionId: "sess-1",
      entrypoint: "inline",
      resourceUri: "ui://serverA/inline.html",
    });

    const notifyRes = await bridge.handleMessage("c-size", {
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { width: 640, height: 320 },
    });
    expect(notifyRes).toBeNull();
    expect(sizes).toEqual([{ width: 640, height: 320 }]);

    const badSize = await bridge.handleMessage("c-size", {
      jsonrpc: "2.0",
      id: 99,
      method: "ui/notifications/size-changed",
      params: { width: -10, height: 999999 },
    });
    expect(badSize?.error).toBeDefined();
    expect(sizes).toHaveLength(1);
  });
});

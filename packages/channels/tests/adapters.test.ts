import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { EventBus, LaneScheduler } from "@harness/core";
import { GatewayServer, PairingManager } from "@harness/gateway";
import {
  AcpAdapter,
  ChunkedStreamer,
  DiscordAdapter,
  LspClient,
  PLATFORM_CHAR_LIMITS,
  SlackAdapter,
  TelegramAdapter,
  WhatsAppAdapter,
  mountWebUi,
  renderWebUiHtml,
  splitMarkdownChunks,
} from "../src/index";
import type {
  DiscordOutboundPayload,
  SlackOutboundPayload,
  TelegramOutboundPayload,
  WhatsAppOutboundPayload,
} from "../src/index";

function createLineCollector(stream: PassThrough) {
  const messages: Record<string, unknown>[] = [];
  let buffer = "";
  const waiters: Array<() => void> = [];

  stream.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      messages.push(JSON.parse(trimmed) as Record<string, unknown>);
    }
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  });

  async function waitFor(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 2000,
  ): Promise<Record<string, unknown>> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = messages.find(predicate);
      if (found) return found;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    throw new Error(
      `Timed out waiting for JSON-RPC message. Received: ${JSON.stringify(messages)}`,
    );
  }

  return { messages, waitFor };
}

function encodeLspFrame(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "utf8");
  return Buffer.concat([header, body]);
}

function createLspFrameCollector(stream: PassThrough) {
  const frames: Record<string, unknown>[] = [];
  let buffer = Buffer.alloc(0);
  const waiters: Array<() => void> = [];

  stream.on("data", (chunk: Buffer | string) => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    buffer = Buffer.concat([buffer, buf]);

    while (true) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerText = buffer.subarray(0, headerEnd).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(headerText);
      if (!match) break;
      const length = Number.parseInt(match[1]!, 10);
      const bodyStart = headerEnd + 4;
      if (buffer.byteLength < bodyStart + length) break;
      const body = buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      buffer = buffer.subarray(bodyStart + length);
      frames.push(JSON.parse(body) as Record<string, unknown>);
    }
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  });

  async function waitFor(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 2000,
  ): Promise<Record<string, unknown>> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = frames.find(predicate);
      if (found) return found;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    throw new Error(
      `Timed out waiting for LSP frame. Received: ${JSON.stringify(frames)}`,
    );
  }

  return { frames, waitFor };
}

describe("ACP Adapter (JSON-RPC 2.0 stdio)", () => {
  test("handles initialize, session/new, session/prompt, and streams session/update notifications", async () => {
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });
    const input = new PassThrough();
    const output = new PassThrough();
    const collector = createLineCollector(output);

    const acp = new AcpAdapter({
      eventBus,
      laneScheduler,
      workspaceDir: "/tmp/harness-acp-test",
      input,
      output,
      onPrompt: async ({ sessionId, prompt, abortSignal }) => {
        expect(abortSignal.aborted).toBe(false);
        eventBus.emit({
          type: "text.delta",
          sessionId,
          turnId: "turn-1",
          delta: "Hello ",
          timestamp: Date.now(),
        });
        eventBus.emit({
          type: "tool.call_started",
          sessionId,
          turnId: "turn-1",
          toolCallId: "tc-1",
          toolName: "read_file",
          args: { path: "README.md" },
          timestamp: Date.now(),
        });
        eventBus.emit({
          type: "tool.call_completed",
          sessionId,
          turnId: "turn-1",
          toolCallId: "tc-1",
          toolName: "read_file",
          ok: true,
          resultPreview: "# Harness",
          durationMs: 12,
          timestamp: Date.now(),
        });
        eventBus.emit({
          type: "text.delta",
          sessionId,
          turnId: "turn-1",
          delta: `from ACP (${prompt})`,
          timestamp: Date.now(),
        });
        return {
          text: `Hello from ACP (${prompt})`,
          turnId: "turn-1",
          usage: { inputTokens: 10, outputTokens: 8 },
        };
      },
    });

    acp.start();

    // 1. initialize
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientInfo: { name: "zed", version: "0.1" } },
      })}\n`,
    );
    const initRes = await collector.waitFor((m) => m.id === 1);
    expect(initRes.error).toBeUndefined();
    const initResult = initRes.result as Record<string, unknown>;
    expect(initResult.protocolVersion).toBe(1);
    expect((initResult.agentInfo as Record<string, unknown>).name).toBe("harness");

    // 2. session/new
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: "/tmp/harness-acp-test" },
      })}\n`,
    );
    const newRes = await collector.waitFor((m) => m.id === 2);
    const sessionId = (newRes.result as Record<string, unknown>).sessionId as string;
    expect(typeof sessionId).toBe("string");
    expect(sessionId.length).toBeGreaterThan(0);

    // 3. session/prompt
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [{ type: "text", text: "explain this repo" }],
        },
      })}\n`,
    );

    const promptRes = await collector.waitFor((m) => m.id === 3);
    expect(promptRes.error).toBeUndefined();
    expect((promptRes.result as Record<string, unknown>).stopReason).toBe("end_turn");

    const updates = collector.messages.filter((m) => m.method === "session/update");
    expect(updates.length).toBeGreaterThanOrEqual(4);
    const updateKinds = updates.map(
      (u) =>
        ((u.params as Record<string, unknown>).update as Record<string, unknown>)
          .sessionUpdate,
    );
    expect(updateKinds).toContain("agent_message_chunk");
    expect(updateKinds).toContain("tool_call");
    expect(updateKinds).toContain("tool_call_update");

    await acp.stop();
    laneScheduler.dispose();
  });

  test("session/cancel aborts an in-flight session/prompt", async () => {
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });
    const input = new PassThrough();
    const output = new PassThrough();
    const collector = createLineCollector(output);

    let promptStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      promptStarted = resolve;
    });

    const acp = new AcpAdapter({
      eventBus,
      laneScheduler,
      workspaceDir: "/tmp/harness-acp-cancel",
      input,
      output,
      onPrompt: async ({ abortSignal }) => {
        promptStarted();
        await new Promise<void>((resolve, reject) => {
          if (abortSignal.aborted) {
            reject(new Error("Aborted"));
            return;
          }
          abortSignal.addEventListener("abort", () => {
            reject(new Error("Aborted"));
          });
        });
        return { text: "never", turnId: "t-cancel" };
      },
    });

    acp.start();

    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "session/new", params: {} })}\n`,
    );
    const newRes = await collector.waitFor((m) => m.id === 10);
    const sessionId = (newRes.result as Record<string, unknown>).sessionId as string;

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "long task" }] },
      })}\n`,
    );
    await startedPromise;

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId },
      })}\n`,
    );

    const promptRes = await collector.waitFor((m) => m.id === 11);
    expect((promptRes.result as Record<string, unknown>).stopReason).toBe("cancelled");

    await acp.stop();
    laneScheduler.dispose();
  });

  test("shutdown sends JSON-RPC response before closing the adapter", async () => {
    const eventBus = new EventBus();
    const input = new PassThrough();
    const output = new PassThrough();
    const collector = createLineCollector(output);

    const acp = new AcpAdapter({
      eventBus,
      workspaceDir: "/tmp/harness-acp-shutdown",
      input,
      output,
    });
    acp.start();

    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "shutdown", params: {} })}\n`,
    );

    const shutdownRes = await collector.waitFor((m) => m.id === 99);
    expect(shutdownRes.error).toBeUndefined();
    expect((shutdownRes.result as Record<string, unknown>).ok).toBe(true);
    await acp.waitUntilClosed();
  });

  test("concurrent session/prompt calls serialize via LaneScheduler without duplicate session/update notifications", async () => {
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });
    const input = new PassThrough();
    const output = new PassThrough();
    const collector = createLineCollector(output);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const acp = new AcpAdapter({
      eventBus,
      laneScheduler,
      workspaceDir: "/tmp/harness-acp-concurrent",
      input,
      output,
      onPrompt: async ({ sessionId, prompt }) => {
        if (prompt === "first") {
          firstStarted();
          await firstGate;
        }
        eventBus.emit({
          type: "text.delta",
          sessionId,
          turnId: `turn-${prompt}`,
          delta: `chunk-${prompt}`,
          timestamp: Date.now(),
        });
        return { text: `done-${prompt}`, turnId: `turn-${prompt}` };
      },
    });
    acp.start();

    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 20, method: "session/new", params: {} })}\n`,
    );
    const newRes = await collector.waitFor((m) => m.id === 20);
    const sessionId = (newRes.result as Record<string, unknown>).sessionId as string;

    // Send two concurrent prompts to the same session
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "first" }] },
      })}\n`,
    );
    await firstStartedPromise;

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 22,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "second" }] },
      })}\n`,
    );

    // Allow the second request to queue behind the first before releasing
    await new Promise((r) => setTimeout(r, 20));
    releaseFirst();

    await collector.waitFor((m) => m.id === 21);
    await collector.waitFor((m) => m.id === 22);

    const chunkTexts = collector.messages
      .filter((m) => m.method === "session/update")
      .map(
        (m) =>
          (
            ((m.params as Record<string, unknown>).update as Record<string, unknown>)
              .content as Record<string, unknown>
          ).text,
      );

    expect(chunkTexts).toEqual(["chunk-first", "chunk-second"]);

    await acp.stop();
    laneScheduler.dispose();
  });

  test("handles session/set_mode, session/set_model, and bidirectional session/request_permission with fail-closed timeout/disconnect", async () => {
    const eventBus = new EventBus();
    const input = new PassThrough();
    const output = new PassThrough();
    const collector = createLineCollector(output);

    const setModes: Array<{ sessionId: string; mode: string }> = [];
    const setModels: Array<{ sessionId: string; modelId: string }> = [];

    const acp = new AcpAdapter({
      eventBus,
      workspaceDir: "/tmp/harness-acp-modes",
      input,
      output,
      onSetMode: async ({ sessionId, mode }) => {
        setModes.push({ sessionId, mode });
      },
      onSetModel: async ({ sessionId, modelId }) => {
        setModels.push({ sessionId, modelId });
      },
    });
    acp.start();

    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { sessionId: "acp-s1" } })}\n`,
    );
    await collector.waitFor((m) => m.id === 1);

    // 1. session/set_mode (valid & invalid)
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/set_mode", params: { sessionId: "acp-s1", modeId: "classifier_auto" } })}\n`,
    );
    const modeRes = await collector.waitFor((m) => m.id === 2);
    expect(modeRes.error).toBeUndefined();
    expect((modeRes.result as Record<string, unknown>).mode).toBe("classifier_auto");
    expect(setModes).toEqual([{ sessionId: "acp-s1", mode: "classifier_auto" }]);

    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/set_mode", params: { sessionId: "acp-s1", modeId: "invalid_mode" } })}\n`,
    );
    const badModeRes = await collector.waitFor((m) => m.id === 3);
    expect((badModeRes.error as { code: number }).code).toBe(-32602);

    // 2. session/set_model
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "session/set_model", params: { sessionId: "acp-s1", modelId: "gpt-5.4" } })}\n`,
    );
    const modelRes = await collector.waitFor((m) => m.id === 4);
    expect(modelRes.error).toBeUndefined();
    expect((modelRes.result as Record<string, unknown>).modelId).toBe("gpt-5.4");
    expect(setModels).toEqual([{ sessionId: "acp-s1", modelId: "gpt-5.4" }]);

    // 3. Bidirectional session/request_permission -> client allows
    const allowPromise = acp.requestPermission({
      sessionId: "acp-s1",
      toolName: "Bash",
      args: { command: "bun test" },
      reason: "Needs approval",
      timeoutMs: 2000,
    });
    const permReq1 = await collector.waitFor(
      (m) => m.method === "session/request_permission",
    );
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: permReq1.id,
        result: { outcome: { outcome: "selected", optionId: "allow_once" } },
      })}\n`,
    );
    const allowRes = await allowPromise;
    expect(allowRes.decision).toBe("allow");

    // 4. Timeout fails closed to "deny"
    const timeoutRes = await acp.requestPermission({
      sessionId: "acp-s1",
      toolName: "write",
      args: { path: "x.ts" },
      timeoutMs: 30,
    });
    expect(timeoutRes.decision).toBe("deny");
    expect(timeoutRes.timedOut).toBe(true);

    // 5. Client disconnect while pending fails closed to "deny"
    const disconnectPromise = acp.requestPermission({
      sessionId: "acp-s1",
      toolName: "Bash",
      args: { command: "echo bye" },
      timeoutMs: 5000,
    });
    await collector.waitFor(
      (m) =>
        m.method === "session/request_permission" &&
        ((m.params as Record<string, unknown>).toolName === "Bash" ||
          ((m.params as Record<string, unknown>).toolCall as Record<string, unknown>)?.title === "Bash") &&
        m.id !== permReq1.id,
    );
    await acp.stop();
    const disconnectRes = await disconnectPromise;
    expect(disconnectRes.decision).toBe("deny");
    expect(disconnectRes.disconnected).toBe(true);
  });
});

describe("LSP Client (stdio Content-Length JSON-RPC)", () => {
  test("initializes, sends didOpen/didChange, and collects publishDiagnostics", async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const serverInbox = createLspFrameCollector(clientToServer);

    const lsp = new LspClient({
      input: serverToClient,
      output: clientToServer,
    });
    lsp.start();

    // Start initialize handshake
    const initPromise = lsp.initialize({ rootUri: "file:///workspace" });
    const initReq = await serverInbox.waitFor((m) => m.method === "initialize");
    expect(initReq.id).toBeDefined();

    // Respond from mock LSP server
    serverToClient.write(
      encodeLspFrame({
        jsonrpc: "2.0",
        id: initReq.id,
        result: { capabilities: { textDocumentSync: 1 } },
      }),
    );

    const initResult = await initPromise;
    expect(initResult.capabilities).toBeDefined();
    await serverInbox.waitFor((m) => m.method === "initialized");

    // didOpen + didChange (including multi-byte UTF-8)
    const uri = "file:///workspace/src/app.ts";
    lsp.didOpen({
      uri,
      languageId: "typescript",
      version: 1,
      text: "const greeting = 'héllo 🚀';\n",
    });
    await serverInbox.waitFor((m) => m.method === "textDocument/didOpen");

    lsp.didChange({
      uri,
      version: 2,
      text: "const x: number = 'oops';\n",
    });
    await serverInbox.waitFor((m) => m.method === "textDocument/didChange");

    // Server publishes diagnostics
    const receivedDiags: Array<{ uri: string; count: number }> = [];
    lsp.onDiagnostics((u, diags) => {
      receivedDiags.push({ uri: u, count: diags.length });
    });

    serverToClient.write(
      encodeLspFrame({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri,
          diagnostics: [
            {
              range: {
                start: { line: 0, character: 6 },
                end: { line: 0, character: 7 },
              },
              severity: 1,
              code: "2322",
              source: "ts",
              message: "Type 'string' is not assignable to type 'number'.",
            },
          ],
        },
      }),
    );

    // Wait a tick for stream processing
    await new Promise((r) => setTimeout(r, 20));
    const diags = lsp.getDiagnostics(uri);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toContain("not assignable");
    expect(receivedDiags).toEqual([{ uri, count: 1 }]);

    // Shutdown cleanly
    const shutdownPromise = lsp.shutdown();
    const shutdownReq = await serverInbox.waitFor((m) => m.method === "shutdown");
    serverToClient.write(
      encodeLspFrame({ jsonrpc: "2.0", id: shutdownReq.id, result: null }),
    );
    await shutdownPromise;
    await serverInbox.waitFor((m) => m.method === "exit");
  });
});

describe("Web UI thin bundle", () => {
  test("mounts on GatewayServer and serves self-contained SSE/WS UI HTML", async () => {
    const gateway = new GatewayServer({ port: 0 });
    mountWebUi(gateway, { title: "Harness Control Plane" });
    const { url } = await gateway.start();

    try {
      const html = renderWebUiHtml({ title: "Harness Control Plane" });
      expect(html).toContain("<!DOCTYPE html>");
      expect(html).toContain("/event");
      expect(html).toContain("/ws");
      expect(html).toContain("permission.response");

      const res = await fetch(`${url}/`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const body = await res.text();
      expect(body).toContain("Harness Control Plane");
      expect(body).toContain("EventSource");
      expect(body).toContain("WebSocket");
      // Must register named SSE event listeners matching GatewayServer's `event: <type>` frames
      expect(body).toContain("addEventListener");
      expect(body).toContain('"text.delta"');
      expect(body).toContain('"permission.requested"');
    } finally {
      await gateway.stop();
    }
  });

  test("honors basePath for mounted routes and client-side /event, /ws, and /api URLs", async () => {
    const gateway = new GatewayServer({ port: 0 });
    mountWebUi(gateway, { title: "Prefixed UI", basePath: "/console/" });
    const { url } = await gateway.start();

    try {
      const res = await fetch(`${url}/console/`);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain('const BASE_PATH = "/console";');
      expect(body).toContain('BASE_PATH + "/event"');
      expect(body).toContain('BASE_PATH + "/ws"');
      expect(body).toContain('BASE_PATH + "/api/sessions/"');
    } finally {
      await gateway.stop();
    }
  });

  test("renders diff.proposed hunk controls and sandboxed Canvas Aux Pane iframe without allow-same-origin", () => {
    const html = renderWebUiHtml({ title: "Canvas & Diff UI" });

    // SSE listeners for diff and canvas events
    expect(html).toContain('"diff.proposed"');
    expect(html).toContain('"diff.hunk_resolved"');
    expect(html).toContain('"canvas.render"');
    expect(html).toContain('"canvas.update"');

    // Structured diff hunk accept/reject actions over /ws
    expect(html).toContain("diff.hunk_resolve");
    expect(html).toContain("Accept");
    expect(html).toContain("Reject");

    // Sandboxed iframe with allow-scripts ONLY and NEVER allow-same-origin
    expect(html).toMatch(/<iframe[^>]*sandbox="allow-scripts"/);
    expect(html).not.toContain("allow-same-origin");

    // srcdoc CSP injection and postMessage RPC relay
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('window.addEventListener("message"');
  });
});

describe("ChunkedStreamer (code-fence-aware markdown splitting)", () => {
  test("splits long fenced code blocks while closing and reopening fences within maxLength", () => {
    const codeLines = Array.from(
      { length: 20 },
      (_, i) => `export const value_${i} = ${i} * 2; // line ${i}`,
    ).join("\n");
    const markdown = `Intro paragraph.\n\n\`\`\`ts\n${codeLines}\n\`\`\`\n\nOutro paragraph.`;
    const limit = 160;

    const chunks = splitMarkdownChunks(markdown, limit);
    expect(chunks.length).toBeGreaterThan(2);

    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(limit);
      // Every chunk must have balanced ``` fences!
      const fenceLines = chunk
        .split("\n")
        .filter((line) => line.trimStart().startsWith("```"));
      expect(fenceLines.length % 2).toBe(0);
    }

    // Reopened code chunks preserve the `ts` language info string
    const codeChunks = chunks.filter((c) => c.includes("value_"));
    expect(codeChunks.length).toBeGreaterThan(1);
    for (const chunk of codeChunks) {
      expect(chunk).toContain("```ts\n");
      expect(chunk).toContain("\n```");
    }
  });

  test("ChunkedStreamer accumulates deltas and flushes balanced chunks", () => {
    const streamer = new ChunkedStreamer(80);
    streamer.push("First line\n\n```py\n");
    for (let i = 0; i < 8; i++) {
      streamer.push(`print("row ${i}")\n`);
    }
    streamer.push("```\nDone.");

    const chunks = streamer.flush();
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(80);
      const fences = chunk
        .split("\n")
        .filter((line) => line.trimStart().startsWith("```"));
      expect(fences.length % 2).toBe(0);
    }
  });

  test("defines standard platform character limits", () => {
    expect(PLATFORM_CHAR_LIMITS.telegram).toBe(4096);
    expect(PLATFORM_CHAR_LIMITS.discord).toBe(2000);
    expect(PLATFORM_CHAR_LIMITS.slack).toBe(4000);
    expect(PLATFORM_CHAR_LIMITS.whatsapp).toBe(4096);
  });
});

describe("Messaging Adapters -> PairingManager -> LaneScheduler -> Chunked Reply", () => {
  test("TelegramAdapter enforces PairingManager, routes via LaneScheduler, and chunks replies", async () => {
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });
    const pairing = new PairingManager();
    const receivedTurns: Array<{ sessionId: string; input: string }> = [];

    const longCodeReply = [
      "Here is the generated code:",
      "",
      "```ts",
      ...Array.from({ length: 12 }, (_, i) => `console.log("telegram line ${i}");`),
      "```",
    ].join("\n");

    const gateway = new GatewayServer({
      port: 0,
      eventBus,
      laneScheduler,
      pairing,
      onTurn: async (req) => {
        receivedTurns.push({ sessionId: req.sessionId, input: req.input });
        return { text: longCodeReply };
      },
    });

    const sent: TelegramOutboundPayload[] = [];
    const secretToken = "tg-super-secret-bot-token-999";
    const telegram = new TelegramAdapter({
      botToken: secretToken,
      maxChunkLength: 140,
      transport: {
        sendMessage: async (payload) => {
          sent.push(payload);
        },
      },
    });

    gateway.registerAdapter(telegram);
    await gateway.start();

    try {
      // 1. Unpaired user -> blocked by PairingManager, receives pairing code
      await telegram.handleUpdate({
        update_id: 100,
        message: {
          message_id: 1,
          chat: { id: 4242, type: "private" },
          from: { id: 4242, username: "alice" },
          text: "hello harness",
        },
      });

      expect(receivedTurns).toHaveLength(0);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.chatId).toBe("4242");
      expect(sent[0]!.text).toContain("Pairing required");

      const codeMatch = /Approve code:\s*([A-Z0-9-]+)/i.exec(sent[0]!.text);
      expect(codeMatch).not.toBeNull();
      const pairingCode = codeMatch![1]!;

      // 2. Approve pairing code
      const approved = pairing.approveCode(pairingCode);
      expect(approved).not.toBeNull();

      // 3. Approved user -> routed through LaneScheduler -> chunked code-fence-aware reply
      sent.length = 0;
      await telegram.handleUpdate({
        update_id: 101,
        message: {
          message_id: 2,
          chat: { id: 4242, type: "private" },
          from: { id: 4242, username: "alice" },
          text: "generate snippet",
        },
      });

      expect(receivedTurns).toHaveLength(1);
      expect(receivedTurns[0]!.sessionId).toBe("telegram:4242");
      expect(receivedTurns[0]!.input).toBe("generate snippet");
      // Secret token must NEVER leak into turns or outbound payloads
      expect(JSON.stringify(receivedTurns)).not.toContain(secretToken);

      expect(sent.length).toBeGreaterThan(1);
      for (const msg of sent) {
        expect(msg.chatId).toBe("4242");
        expect(msg.text.length).toBeLessThanOrEqual(140);
        const fences = msg.text
          .split("\n")
          .filter((l) => l.trimStart().startsWith("```"));
        expect(fences.length % 2).toBe(0);
      }
    } finally {
      await gateway.stop();
      laneScheduler.dispose();
    }
  });

  test("SlackAdapter enforces PairingManager, ignores bots, preserves threads, and chunks replies", async () => {
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ eventBus });
    const pairing = new PairingManager();

    const gateway = new GatewayServer({
      port: 0,
      eventBus,
      laneScheduler,
      pairing,
      onTurn: async (req) => ({
        text: `Slack reply to "${req.input}": ${"word ".repeat(30)}`,
      }),
    });

    const sent: SlackOutboundPayload[] = [];
    const slack = new SlackAdapter({
      botToken: "xoxb-secret-slack-token",
      maxChunkLength: 90,
      transport: {
        postMessage: async (payload) => {
          sent.push(payload);
        },
      },
    });

    gateway.registerAdapter(slack);
    await gateway.start();

    try {
      // Bot message should be ignored
      await slack.handleEvent({
        type: "message",
        channel: "D123",
        user: "U_BOT",
        bot_id: "B999",
        text: "bot chatter",
        ts: "1700000000.000100",
      });
      expect(sent).toHaveLength(0);

      // Unpaired user -> pairing prompt in thread
      await slack.handleEvent({
        type: "message",
        channel: "D123",
        user: "U_BOB",
        text: "hi from slack",
        ts: "1700000001.000200",
        thread_ts: "1700000001.000200",
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.threadTs).toBe("1700000001.000200");
      const code = /Approve code:\s*([A-Z0-9-]+)/i.exec(sent[0]!.text)![1]!;
      pairing.approveCode(code);

      // Paired user -> chunked reply in same thread
      sent.length = 0;
      await slack.handleEvent({
        type: "message",
        channel: "D123",
        user: "U_BOB",
        text: "run report",
        ts: "1700000002.000300",
        thread_ts: "1700000001.000200",
      });

      expect(sent.length).toBeGreaterThan(1);
      for (const msg of sent) {
        expect(msg.channel).toBe("D123");
        expect(msg.threadTs).toBe("1700000001.000200");
        expect(msg.text.length).toBeLessThanOrEqual(90);
      }
    } finally {
      await gateway.stop();
      laneScheduler.dispose();
    }
  });

  test("DiscordAdapter and WhatsAppAdapter route through PairingManager and chunk replies", async () => {
    const pairing = new PairingManager();
    const gateway = new GatewayServer({
      port: 0,
      pairing,
      onTurn: async (req) => ({ text: `Echo(${req.channel}): ${"abc ".repeat(25)}` }),
    });

    const discordSent: DiscordOutboundPayload[] = [];
    const discord = new DiscordAdapter({
      botToken: "discord-secret-token",
      maxChunkLength: 70,
      transport: {
        sendMessage: async (p) => {
          discordSent.push(p);
        },
      },
    });

    const whatsappSent: WhatsAppOutboundPayload[] = [];
    const whatsapp = new WhatsAppAdapter({
      accessToken: "wa-secret-token",
      phoneNumberId: "123456789",
      maxChunkLength: 70,
      transport: {
        sendMessage: async (p) => {
          whatsappSent.push(p);
        },
      },
    });

    gateway.registerAdapter(discord);
    gateway.registerAdapter(whatsapp);
    await gateway.start();

    try {
      // Pre-approve peers directly via pairing flow
      const dPending = pairing.requestPairing("discord", "disc-user-1");
      pairing.approveCode(dPending.code!);

      const wPending = pairing.requestPairing("whatsapp", "+15551234567");
      pairing.approveCode(wPending.code!);

      // Discord ignores bots
      await discord.handleMessage({
        id: "m-bot",
        channelId: "ch-1",
        authorId: "bot-1",
        authorIsBot: true,
        content: "ignore me",
      });
      expect(discordSent).toHaveLength(0);

      // Discord approved user
      await discord.handleMessage({
        id: "m-1",
        channelId: "ch-1",
        authorId: "disc-user-1",
        authorIsBot: false,
        content: "ping discord",
      });
      expect(discordSent.length).toBeGreaterThan(1);
      for (const msg of discordSent) {
        expect(msg.channelId).toBe("ch-1");
        expect(msg.content.length).toBeLessThanOrEqual(70);
      }

      // WhatsApp approved user
      await whatsapp.handleMessage({
        id: "wamid-1",
        from: "+15551234567",
        text: "ping whatsapp",
      });
      expect(whatsappSent.length).toBeGreaterThan(1);
      for (const msg of whatsappSent) {
        expect(msg.to).toBe("+15551234567");
        expect(msg.body.length).toBeLessThanOrEqual(70);
      }
    } finally {
      await gateway.stop();
    }
  });
});

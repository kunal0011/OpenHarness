import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Hono } from "hono";
import { EventBus, type AgentEngine, type HarnessEvent } from "@harness/core";
import { JsonlTree, SqliteStore } from "@harness/storage";
import {
  AcpAdapter,
  JsonRpcServer,
  LazyLspManager,
  StreamCoalescer,
  mountWebUi,
  renderWebUiHtml,
  executeSlashCommand,
  executeUserShellCommand,
  isDirectShellCommand,
  type CoalescedCard,
} from "../src";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  }
});

describe("Channels Turn Items v2, !cmd Shell Escape, and LazyLspManager", () => {
  test("commands.ts handles !cmd direct shell execution with sanitized env and custom delegate", async () => {
    const dir = makeTempDir("harness-ch-bang-");
    expect(isDirectShellCommand("!echo hi")).toBe(true);
    expect(isDirectShellCommand("!")).toBe(false);
    expect(isDirectShellCommand("/help")).toBe(false);

    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-never-leak";
    try {
      const res = await executeSlashCommand("!echo BANG_${ANTHROPIC_API_KEY:-STRIPPED}", {
        sessionId: "s1",
        workspaceDir: dir,
      });
      expect(res.handled).toBe(true);
      expect(res.ok).toBe(true);
      expect(res.command).toBe("!");
      expect(res.shellExec?.stdout.trim()).toBe("BANG_STRIPPED");
      expect(res.message).not.toContain("sk-ant-never-leak");
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }

    // Custom delegate (e.g. Gateway /exec-user)
    const delegated = await executeUserShellCommand("!git status", {
      sessionId: "s1",
      workspaceDir: dir,
      onExecUserCommand: async (command) => ({
        ok: true,
        command,
        exitCode: 0,
        stdout: "clean tree",
        stderr: "",
        durationMs: 4,
      }),
    });
    expect(delegated.ok).toBe(true);
    expect(delegated.message).toContain("clean tree");
  });

  test("StreamCoalescer.feedEvent consumes Turn Items v2 item.delta and deduplicates dual-emitted legacy text.delta", async () => {
    const cards: CoalescedCard[] = [];
    const coalescer = new StreamCoalescer({
      flushIntervalMs: 500,
      onFlush: (card) => {
        cards.push(card);
      },
    });

    coalescer.feedEvent({
      type: "turn.started",
      sessionId: "s1",
      turnId: "t1",
      channel: "slack",
      timestamp: 1,
    });
    coalescer.feedEvent({
      v: 2,
      seq: 1,
      type: "item.delta",
      sessionId: "s1",
      turnId: "t1",
      itemId: "i1",
      field: "text",
      delta: "Hello v2",
      timestamp: 2,
    });
    // Dual-emitted legacy text.delta in same turn should NOT duplicate
    coalescer.feedEvent({
      type: "text.delta",
      sessionId: "s1",
      turnId: "t1",
      delta: "Hello v2",
      timestamp: 3,
    });
    coalescer.feedEvent({
      type: "turn.completed",
      sessionId: "s1",
      turnId: "t1",
      usage: { inputTokens: 1, outputTokens: 2 },
      timestamp: 4,
    });

    await Bun.sleep(20);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.text).toBe("Hello v2");
    coalescer.dispose();
  });

  test("JsonRpcServer serves session/turns hydrating Turn Items v2 from JsonlTree", async () => {
    const dir = makeTempDir("harness-rpc-v2-");
    const store = new SqliteStore(join(dir, "state.sqlite"));
    const tree = new JsonlTree(join(dir, "s1.jsonl"));
    const e1 = tree.appendEntry(null, {
      type: "turn_item",
      turnId: "turn-rpc-1",
      item: {
        id: "item-1",
        turnId: "turn-rpc-1",
        ordinal: 0,
        stepIndex: 0,
        status: "completed",
        startedAt: 1000,
        kind: "user_message",
        origin: "prompt",
        text: "Run diagnostics",
      },
    });
    store.createSession({ id: "s1", channel: "rpc", headEntryId: e1.id });

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Record<string, unknown>[] = [];
    output.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) {
        if (line.trim()) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const bus = new EventBus();
    const server = new JsonRpcServer({
      engine: { runTurn: async () => ({ turnId: "t", text: "", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, steps: 0, toolCalls: [] }) } as unknown as AgentEngine,
      eventBus: bus,
      workspaceDir: dir,
      defaultSessionId: "s1",
      store,
      getTree: () => tree,
      input,
      output,
    });
    server.start();

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/turns", params: { sessionId: "s1" } })}\n`);
    await Bun.sleep(30);

    const resp = lines.find((l) => l.id === 1) as {
      result?: { ok: boolean; turns: Array<{ turnId: string; items: Array<{ kind: string }> }> };
    };
    expect(resp?.result?.ok).toBe(true);
    expect(resp?.result?.turns[0]?.turnId).toBe("turn-rpc-1");
    expect(resp?.result?.turns[0]?.items[0]?.kind).toBe("user_message");

    server.stop();
    store.close();
  });

  test("AcpAdapter forwards Turn Items v2 events to session/update and wires LazyLspManager gracefully", async () => {
    const dir = makeTempDir("harness-acp-v2-");
    const bus = new EventBus();
    const input = new PassThrough();
    const output = new PassThrough();
    const messages: Record<string, unknown>[] = [];
    output.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) {
        if (line.trim()) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const lazyLsp = new LazyLspManager({ specs: [] });
    const acp = new AcpAdapter({
      eventBus: bus,
      workspaceDir: dir,
      lazyLspManager: lazyLsp,
      input,
      output,
      onPrompt: async (ctx) => {
        const emit = (ev: HarnessEvent) => bus.emit(ev);
        emit({
          v: 2,
          seq: 1,
          type: "item.delta",
          sessionId: ctx.sessionId,
          turnId: "t-acp",
          itemId: "a-1",
          field: "text",
          delta: "ACP v2 stream",
          timestamp: Date.now(),
        });
        emit({
          v: 2,
          seq: 2,
          type: "item.started",
          sessionId: ctx.sessionId,
          turnId: "t-acp",
          itemId: "tc-item-1",
          item: {
            id: "tc-item-1",
            turnId: "t-acp",
            ordinal: 1,
            stepIndex: 0,
            status: "in_progress",
            startedAt: Date.now(),
            kind: "tool_call",
            toolCallId: "tc-1",
            toolName: "read",
            toolKind: "read",
            args: { path: "index.ts" },
          },
          timestamp: Date.now(),
        });
        emit({
          v: 2,
          seq: 3,
          type: "turn.plan_updated",
          sessionId: ctx.sessionId,
          turnId: "t-acp",
          steps: [{ title: "Verify build", status: "in_progress" }],
          timestamp: Date.now(),
        });
        emit({
          type: "diff.proposed",
          sessionId: ctx.sessionId,
          turnId: "t-acp",
          path: "index.ts",
          before: "a",
          after: "b",
          unifiedDiff: "@@ -1 +1 @@\n-a\n+b",
          hunks: [],
          timestamp: Date.now(),
        });
        return { text: "ACP v2 stream", turnId: "t-acp" };
      },
    });
    acp.start();

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } })}\n`);
    await Bun.sleep(20);
    const created = messages.find((m) => m.id === 1) as { result?: { sessionId: string } };
    const sessionId = created?.result?.sessionId;
    expect(sessionId).toBeTruthy();

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "Hello" }] },
      })}\n`,
    );
    await Bun.sleep(50);

    const updates = messages
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as { update: { sessionUpdate: string } }).update.sessionUpdate);
    expect(updates).toContain("agent_message_chunk");
    expect(updates).toContain("tool_call");
    expect(updates).toContain("plan");
    expect(updates).toContain("diff_preview");

    await acp.stop();
  });

  test("web-ui.ts includes Turn Items v2 SSE listeners and handlers", () => {
    const html = renderWebUiHtml({ title: "Test UI" });
    expect(html).toContain('"item.started"');
    expect(html).toContain('"item.delta"');
    expect(html).toContain('"item.completed"');
    expect(html).toContain('"turn.plan_updated"');
    expect(html).toContain('"canvas.rpc_result"');
    expect(html).toContain('Authorization: "Bearer " + token');
  });

  test("AcpAdapter delivers 1x delta when both item.delta and legacy text.delta fire, and mountWebUi emits nonce CSP", async () => {
    const dir = makeTempDir("harness-acp-1x-");
    const bus = new EventBus();
    const input = new PassThrough();
    const output = new PassThrough();
    const messages: Record<string, unknown>[] = [];
    output.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) {
        if (line.trim()) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const acp = new AcpAdapter({
      eventBus: bus,
      workspaceDir: dir,
      input,
      output,
      onPrompt: async (ctx) => {
        bus.emit({
          v: 2,
          seq: 1,
          type: "item.delta",
          sessionId: ctx.sessionId,
          turnId: "t-1x",
          itemId: "msg-1",
          field: "text",
          delta: "HelloOnce",
          timestamp: Date.now(),
        });
        bus.emit({
          type: "text.delta",
          sessionId: ctx.sessionId,
          turnId: "t-1x",
          delta: "HelloOnce",
          timestamp: Date.now(),
        });
        return { text: "HelloOnce", turnId: "t-1x" };
      },
    });
    acp.start();

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } })}\n`);
    await Bun.sleep(20);
    const sessionId = (messages.find((m) => m.id === 1) as { result?: { sessionId: string } })?.result?.sessionId!;
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "go" }] },
      })}\n`,
    );
    await Bun.sleep(40);
    await acp.stop();

    const textChunks = messages
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as { update: { sessionUpdate: string; content?: { text?: string } } }).update)
      .filter((u) => u.sessionUpdate === "agent_message_chunk");
    expect(textChunks).toHaveLength(1);
    expect(textChunks[0]?.content?.text).toBe("HelloOnce");

    // mountWebUi serves strict per-request nonce CSP without 'unsafe-inline' script-src
    const app = new Hono();
    mountWebUi(app, { title: "Nonce UI" });
    const res = await app.fetch(new Request("http://localhost/ui"));
    expect(res.status).toBe(200);
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    const nonceMatch = /script-src 'nonce-([^']+)'/.exec(csp);
    expect(nonceMatch).not.toBeNull();
    expect(csp).not.toContain("script-src 'unsafe-inline'");
    const body = await res.text();
    expect(body).toContain(`<script nonce="${nonceMatch![1]}">`);
  });

  test("AcpAdapter deduplicates legacy-before-v2 text deltas and web-ui.ts enforces tool card dedup & strips untrusted connectDomains", async () => {
    const bus = new EventBus();
    const input = new PassThrough();
    const output = new PassThrough();
    let outBuf = "";
    const notifications: Array<Record<string, unknown>> = [];
    output.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      const lines = outBuf.split("\n");
      outBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        notifications.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const acp = new AcpAdapter({
      workspaceDir: "/tmp",
      eventBus: bus,
      input,
      output,
      onPrompt: async ({ sessionId }) => {
        // Legacy text.delta arrives FIRST, followed by item.delta(field="text")
        bus.emit({
          v: 2,
          type: "text.delta",
          sessionId,
          turnId: "t-leg-first",
          itemId: "i-1",
          delta: "HelloLegacyFirst",
          timestamp: Date.now(),
        });
        bus.emit({
          v: 2,
          type: "item.delta",
          sessionId,
          turnId: "t-leg-first",
          itemId: "i-1",
          field: "text",
          delta: "HelloLegacyFirst",
          timestamp: Date.now(),
        });
        return { text: "HelloLegacyFirst", turnId: "t-leg-first" };
      },
    });
    acp.start();

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1 },
      })}\n`,
    );
    await Bun.sleep(20);
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: "/tmp" },
      })}\n`,
    );
    await Bun.sleep(20);
    const sessReply = notifications.find((m) => m.id === 2);
    const sessionId = (sessReply?.result as { sessionId: string }).sessionId;

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "go" }] },
      })}\n`,
    );
    await Bun.sleep(40);
    await acp.stop();

    const textChunks = notifications
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as { update: { sessionUpdate: string; content?: { text?: string } } }).update)
      .filter((u) => u.sessionUpdate === "agent_message_chunk");
    expect(textChunks).toHaveLength(1);
    expect(textChunks[0]?.content?.text).toBe("HelloLegacyFirst");

    // web-ui.ts contains tool-card deduplication (startedToolCallIds / completedToolCallIds) & strips untrusted connectDomains
    const app = new Hono();
    mountWebUi(app, { title: "Dedup & CSP UI" });
    const res = await app.fetch(new Request("http://localhost/ui"));
    const html = await res.text();
    expect(html).toContain("recordSeenId(startedToolCallIds, tcId)");
    expect(html).toContain("recordSeenId(completedToolCallIds, tcId)");
    expect(html).toContain("connectDomains: undefined, trustConnectDomains: false");
  });
});

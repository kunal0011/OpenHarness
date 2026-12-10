import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { EventBus } from "@harness/core";
import * as channels from "../src/index";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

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
        const timer = setTimeout(resolve, 20);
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
  const header = Buffer.from(
    `Content-Length: ${body.byteLength}\r\n\r\n`,
    "utf8",
  );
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
      const body = buffer
        .subarray(bodyStart, bodyStart + length)
        .toString("utf8");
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
        const timer = setTimeout(resolve, 20);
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

describe("IDE Lockfile Bridge & IdeDiffClient", () => {
  test("discoverIdeLockfiles validates schema, filters dead PIDs with optional pruneDead, and matches workspaceFolders", () => {
    const ideDir = makeTempDir("harness-ide-locks-");
    const nonExistent = join(ideDir, "missing-subdir");

    // Missing directory returns [] cleanly
    expect(channels.discoverIdeLockfiles(nonExistent)).toEqual([]);

    const aliveMatchingPath = join(ideDir, "51001.lock");
    const aliveOtherWorkspacePath = join(ideDir, "51002.lock");
    const deadPath = join(ideDir, "51003.lock");
    const invalidPath = join(ideDir, "bad.lock");

    writeFileSync(
      aliveMatchingPath,
      JSON.stringify({
        port: 51001,
        workspaceFolders: ["/Users/dev/repos/harness"],
        pid: 1001,
        ideName: "VS Code",
        transport: "ws",
        authToken: "secret-1",
      }),
    );
    writeFileSync(
      aliveOtherWorkspacePath,
      JSON.stringify({
        port: 51002,
        workspaceFolders: ["/Users/dev/repos/other"],
        pid: 1002,
        ideName: "Cursor",
        transport: "sse",
      }),
    );
    writeFileSync(
      deadPath,
      JSON.stringify({
        port: 51003,
        workspaceFolders: ["/Users/dev/repos/harness"],
        pid: 999999,
        ideName: "JetBrains",
        transport: "ws",
      }),
    );
    writeFileSync(invalidPath, "{not valid json");

    // Validate IdeLockfileSchema directly
    const parsed = channels.IdeLockfileSchema.safeParse({
      port: 51001,
      workspaceFolders: ["/Users/dev/repos/harness"],
      pid: 1001,
      ideName: "VS Code",
      transport: "ws",
    });
    expect(parsed.success).toBe(true);

    // Filter dead PIDs without pruning first
    const allAlive = channels.discoverIdeLockfiles(ideDir, {
      isPidAlive: (pid) => pid === 1001 || pid === 1002,
      pruneDead: false,
    });
    expect(allAlive.map((d) => d.port).sort()).toEqual([51001, 51002]);
    expect(existsSync(deadPath)).toBe(true);

    // Filter by workspaceDir prefix AND prune dead PIDs
    const matched = channels.discoverIdeLockfiles(ideDir, {
      workspaceDir: "/Users/dev/repos/harness/packages/channels",
      isPidAlive: (pid) => pid === 1001 || pid === 1002,
      pruneDead: true,
    });
    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatchObject({
      lockfilePath: aliveMatchingPath,
      port: 51001,
      ideName: "VS Code",
      transport: "ws",
      workspaceFolders: ["/Users/dev/repos/harness"],
      pid: 1001,
      authToken: "secret-1",
    });
    expect(existsSync(deadPath)).toBe(false);
    expect(existsSync(aliveOtherWorkspacePath)).toBe(true);
  });

  test("IdeDiffClient invokes openDiff and close_tab over injected RPC sender", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const client = new channels.IdeDiffClient(async (method, params) => {
      calls.push({ method, params });
      return { ok: true, method };
    });

    const openRes = await client.openDiff({
      path: "src/app.ts",
      before: "const a = 1;\n",
      after: "const a = 2;\n",
      hunks: [
        {
          id: "h1",
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          header: "@@ -1,1 +1,1 @@",
          lines: ["-const a = 1;", "+const a = 2;"],
          status: "pending",
        },
      ],
    });
    expect(openRes).toEqual({ ok: true, method: "openDiff" });

    const closeRes = await client.closeTab({ path: "src/app.ts" });
    expect(closeRes).toEqual({ ok: true, method: "close_tab" });

    expect(calls[0]!.method).toBe("openDiff");
    expect(calls[0]!.params.path).toBe("src/app.ts");
    expect(calls[0]!.params.before).toBe("const a = 1;\n");
    expect(calls[0]!.params.after).toBe("const a = 2;\n");
    expect(Array.isArray(calls[0]!.params.hunks)).toBe(true);

    expect(calls[1]!.method).toBe("close_tab");
    expect(calls[1]!.params.path).toBe("src/app.ts");
  });
});

describe("LspClient incremental sync, didSave, watched files, diagnostics summary, and spawn errors", () => {
  test("supports incremental contentChanges didChange, didSave, didChangeWatchedFiles, and getDiagnosticsSummary", async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const serverInbox = createLspFrameCollector(clientToServer);

    const lsp = new channels.LspClient({
      input: serverToClient,
      output: clientToServer,
    });
    lsp.start();

    const uri = "file:///workspace/src/index.ts";

    // Incremental didChange (syncKind: 2)
    lsp.didChange({
      uri,
      version: 2,
      contentChanges: [
        {
          range: {
            start: { line: 3, character: 6 },
            end: { line: 3, character: 12 },
          },
          rangeLength: 6,
          text: "number",
        },
      ],
    });
    const incFrame = await serverInbox.waitFor(
      (m) => m.method === "textDocument/didChange",
    );
    expect(incFrame.params).toEqual({
      textDocument: { uri, version: 2 },
      contentChanges: [
        {
          range: {
            start: { line: 3, character: 6 },
            end: { line: 3, character: 12 },
          },
          rangeLength: 6,
          text: "number",
        },
      ],
    });

    // Backward-compatible full-text didChange
    lsp.didChange({
      uri,
      version: 3,
      text: "export const x: number = 1;\n",
    });
    const fullFrame = await serverInbox.waitFor(
      (m) =>
        m.method === "textDocument/didChange" &&
        ((m.params as Record<string, unknown>).textDocument as Record<string, unknown>)
          .version === 3,
    );
    expect(fullFrame.params).toEqual({
      textDocument: { uri, version: 3 },
      contentChanges: [{ text: "export const x: number = 1;\n" }],
    });

    // didSave
    lsp.didSave(uri, "export const x: number = 1;\n");
    const saveFrame = await serverInbox.waitFor(
      (m) => m.method === "textDocument/didSave",
    );
    expect(saveFrame.params).toEqual({
      textDocument: { uri },
      text: "export const x: number = 1;\n",
    });

    // didChangeWatchedFiles
    lsp.didChangeWatchedFiles([
      { uri: "file:///workspace/src/new-file.ts", type: 1 },
      { uri, type: 2 },
      { uri: "file:///workspace/src/old.ts", type: 3 },
    ]);
    const watchFrame = await serverInbox.waitFor(
      (m) => m.method === "workspace/didChangeWatchedFiles",
    );
    expect(watchFrame.params).toEqual({
      changes: [
        { uri: "file:///workspace/src/new-file.ts", type: 1 },
        { uri, type: 2 },
        { uri: "file:///workspace/src/old.ts", type: 3 },
      ],
    });

    // Empty diagnostics summary
    expect(lsp.getDiagnosticsSummary(uri)).toBe("");

    // Publish diagnostics and format concise summary
    serverToClient.write(
      encodeLspFrame({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri,
          diagnostics: [
            {
              range: {
                start: { line: 0, character: 13 },
                end: { line: 0, character: 14 },
              },
              severity: 1,
              message: "Type 'string' is not assignable to type 'number'.",
            },
            {
              range: {
                start: { line: 4, character: 0 },
                end: { line: 4, character: 5 },
              },
              severity: 2,
              message: "Unused variable.",
            },
          ],
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 20));
    const summary = lsp.getDiagnosticsSummary(uri);
    expect(summary).toContain("1:14");
    expect(summary).toContain("error");
    expect(summary).toContain("Type 'string' is not assignable to type 'number'.");
    expect(summary).toContain("5:1");
    expect(summary).toContain("warning");
    expect(summary).toContain("Unused variable.");

    const shutdownPromise = lsp.shutdown();
    const shutdownReq = await serverInbox.waitFor((m) => m.method === "shutdown");
    serverToClient.write(
      encodeLspFrame({ jsonrpc: "2.0", id: shutdownReq.id, result: null }),
    );
    await shutdownPromise;
    await serverInbox.waitFor((m) => m.method === "exit");
  });

  test("rejects pending requests cleanly when spawning a non-existent LSP binary fails", async () => {
    const lsp = new channels.LspClient({
      command: "/nonexistent/harness-lsp-binary-does-not-exist",
      requestTimeoutMs: 5000,
    });

    await expect(
      lsp.initialize({ rootUri: "file:///tmp/workspace" }),
    ).rejects.toThrow();

    await lsp.shutdown();
  });
});

describe("AcpAdapter bidirectional capabilities, rewind, diff/resolve, and LSP diagnostics sync", () => {
  test("initialize advertises checkpointCapabilities, diffCapabilities, and mediaCapabilities", async () => {
    const eventBus = new EventBus();
    const input = new PassThrough();
    const output = new PassThrough();
    const collector = createLineCollector(output);

    const acp = new channels.AcpAdapter({
      eventBus,
      workspaceDir: "/tmp/acp-caps",
      input,
      output,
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

    const res = await collector.waitFor((m) => m.id === 1);
    const result = res.result as Record<string, unknown>;
    const caps = result.agentCapabilities as Record<string, unknown>;

    expect(caps.checkpointCapabilities).toEqual({
      turnSnapshots: true,
      perHunkReview: true,
    });
    expect(caps.diffCapabilities).toEqual({
      multiTurnPreview: true,
    });
    expect(caps.mediaCapabilities).toEqual({
      image: true,
      audio: true,
    });

    await acp.stop();
  });

  test("diff.proposed forwards diff_preview, syncs LspClient didOpen/didChange/didSave, and emits diagnostics", async () => {
    const eventBus = new EventBus();
    const input = new PassThrough();
    const output = new PassThrough();
    const collector = createLineCollector(output);

    const lspIn = new PassThrough();
    const lspOut = new PassThrough();
    const lspServerInbox = createLspFrameCollector(lspOut);
    const lspClient = new channels.LspClient({
      input: lspIn,
      output: lspOut,
    });
    lspClient.start();

    const workspaceDir = "/tmp/acp-lsp-sync";
    const acp = new channels.AcpAdapter({
      eventBus,
      workspaceDir,
      lspClient,
      input,
      output,
      onPrompt: async ({ sessionId, prompt }) => {
        if (prompt === "first edit") {
          eventBus.emit({
            type: "diff.proposed",
            sessionId,
            turnId: "turn-1",
            path: "src/math.ts",
            before: "export const n: number = 1;\n",
            after: "export const n: number = 'bad';\n",
            unifiedDiff: "--- a/src/math.ts\n+++ b/src/math.ts\n",
            hunks: [
              {
                id: "h-1",
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                header: "@@ -1,1 +1,1 @@",
                lines: [
                  "-export const n: number = 1;",
                  "+export const n: number = 'bad';",
                ],
                status: "pending",
              },
            ],
            timestamp: Date.now(),
          });

          // Simulate LSP server publishing a diagnostic for the edited file
          lspIn.write(
            encodeLspFrame({
              jsonrpc: "2.0",
              method: "textDocument/publishDiagnostics",
              params: {
                uri: `file://${workspaceDir}/src/math.ts`,
                diagnostics: [
                  {
                    range: {
                      start: { line: 0, character: 13 },
                      end: { line: 0, character: 14 },
                    },
                    severity: 1,
                    message: "Type 'string' is not assignable to type 'number'.",
                  },
                ],
              },
            }),
          );
          await new Promise((r) => setTimeout(r, 30));
          return { text: "done-1", turnId: "turn-1" };
        }

        // Second edit to the same file should trigger didChange (not didOpen)
        eventBus.emit({
          type: "diff.proposed",
          sessionId,
          turnId: "turn-2",
          path: "src/math.ts",
          before: "export const n: number = 'bad';\n",
          after: "export const n: number = 42;\n",
          unifiedDiff: "--- a/src/math.ts\n+++ b/src/math.ts\n",
          hunks: [],
          timestamp: Date.now(),
        });
        return { text: "done-2", turnId: "turn-2" };
      },
    });
    acp.start();

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: { sessionId: "s-lsp", cwd: workspaceDir },
      })}\n`,
    );
    await collector.waitFor((m) => m.id === 1);

    // Turn 1: should trigger diff_preview, didOpen, didSave, and diagnostics update
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: {
          sessionId: "s-lsp",
          prompt: [{ type: "text", text: "first edit" }],
        },
      })}\n`,
    );
    await collector.waitFor((m) => m.id === 2);

    const diffPreviewUpdate = await collector.waitFor(
      (m) =>
        m.method === "session/update" &&
        ((m.params as Record<string, unknown>).update as Record<string, unknown>)
          .sessionUpdate === "diff_preview",
    );
    const diffUpdate = (diffPreviewUpdate.params as Record<string, unknown>)
      .update as Record<string, unknown>;
    expect(diffUpdate.path).toBe("src/math.ts");
    expect(diffUpdate.turnId).toBe("turn-1");
    expect(diffUpdate.before).toBe("export const n: number = 1;\n");
    expect(diffUpdate.after).toBe("export const n: number = 'bad';\n");

    const openMsg = await lspServerInbox.waitFor(
      (m) => m.method === "textDocument/didOpen",
    );
    expect(
      ((openMsg.params as Record<string, unknown>).textDocument as Record<string, unknown>)
        .uri,
    ).toBe(`file://${workspaceDir}/src/math.ts`);

    const saveMsg1 = await lspServerInbox.waitFor(
      (m) => m.method === "textDocument/didSave",
    );
    expect((saveMsg1.params as Record<string, unknown>).text).toBe(
      "export const n: number = 'bad';\n",
    );

    const diagUpdateMsg = await collector.waitFor(
      (m) =>
        m.method === "session/update" &&
        ((m.params as Record<string, unknown>).update as Record<string, unknown>)
          .sessionUpdate === "diagnostics",
    );
    const diagUpdate = (diagUpdateMsg.params as Record<string, unknown>)
      .update as Record<string, unknown>;
    expect(diagUpdate.uri).toBe(`file://${workspaceDir}/src/math.ts`);
    expect(diagUpdate.summary).toContain("Type 'string' is not assignable");

    const lastDiags = acp.getLastTurnDiagnostics();
    expect(lastDiags[`file://${workspaceDir}/src/math.ts`]?.diagnostics).toHaveLength(
      1,
    );

    // Turn 2: subsequent diff.proposed on same file should trigger didChange + didSave
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: {
          sessionId: "s-lsp",
          prompt: [{ type: "text", text: "second edit" }],
        },
      })}\n`,
    );
    await collector.waitFor((m) => m.id === 3);

    const changeMsg = await lspServerInbox.waitFor(
      (m) => m.method === "textDocument/didChange",
    );
    expect(
      ((changeMsg.params as Record<string, unknown>).textDocument as Record<string, unknown>)
        .version,
    ).toBe(2);

    const stopPromise = acp.stop();
    const shutdownReq = await lspServerInbox.waitFor(
      (m) => m.method === "shutdown",
    );
    lspIn.write(
      encodeLspFrame({ jsonrpc: "2.0", id: shutdownReq.id, result: null }),
    );
    await stopPromise;
  });

  test("forwards checkpoint.created, handles session/rewind -> checkpoint_restored, and handles diff/resolve -> diff.hunk_resolved", async () => {
    const eventBus = new EventBus();
    const input = new PassThrough();
    const output = new PassThrough();
    const collector = createLineCollector(output);

    const resolvedHunks: channels.AcpDiffResolveContext[] = [];
    const rewindCalls: Array<Record<string, unknown>> = [];

    const acp = new channels.AcpAdapter({
      eventBus,
      workspaceDir: "/tmp/acp-checkpoints",
      input,
      output,
      onRewind: async ({ sessionId, checkpointId, scope }) => {
        rewindCalls.push({ sessionId, checkpointId, scope });
        eventBus.emit({
          type: "session.rewound",
          sessionId,
          targetCheckpointId: checkpointId,
          scope,
          newHeadEntryId: "entry-0",
          timestamp: Date.now(),
        });
        return {
          ok: true,
          sessionId,
          targetCheckpointId: checkpointId,
          scope,
          previousHeadEntryId: "entry-2",
          newHeadEntryId: "entry-0",
          restoredCommitHash: "abc1234",
          canRedo: true,
        };
      },
      onDiffResolve: (res) => {
        resolvedHunks.push(res);
      },
      onPrompt: async ({ sessionId }) => {
        eventBus.emit({
          type: "checkpoint.created",
          sessionId,
          checkpointId: "cp-1",
          entryId: "entry-1",
          postTurnCommitHash: "deadbeef",
          timestamp: Date.now(),
        });
        return { text: "ok", turnId: "t-1" };
      },
    });
    acp.start();

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: { sessionId: "s-cp" },
      })}\n`,
    );
    await collector.waitFor((m) => m.id === 1);

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: { sessionId: "s-cp", prompt: [{ type: "text", text: "go" }] },
      })}\n`,
    );
    await collector.waitFor((m) => m.id === 2);

    const cpUpdate = await collector.waitFor(
      (m) =>
        m.method === "session/update" &&
        ((m.params as Record<string, unknown>).update as Record<string, unknown>)
          .sessionUpdate === "checkpoint_created",
    );
    expect((cpUpdate.params as Record<string, unknown>).update).toMatchObject({
      sessionUpdate: "checkpoint_created",
      checkpointId: "cp-1",
      entryId: "entry-1",
      postTurnCommitHash: "deadbeef",
    });

    // session/rewind
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "session/rewind",
        params: { sessionId: "s-cp", checkpointId: "cp-1", scope: "both" },
      })}\n`,
    );
    const rewindRes = await collector.waitFor((m) => m.id === 3);
    expect(rewindRes.error).toBeUndefined();
    expect(rewindRes.result).toMatchObject({
      ok: true,
      targetCheckpointId: "cp-1",
      scope: "both",
      newHeadEntryId: "entry-0",
    });
    expect(rewindCalls).toEqual([
      { sessionId: "s-cp", checkpointId: "cp-1", scope: "both" },
    ]);

    const restoredUpdate = await collector.waitFor(
      (m) =>
        m.method === "session/update" &&
        ((m.params as Record<string, unknown>).update as Record<string, unknown>)
          .sessionUpdate === "checkpoint_restored",
    );
    expect((restoredUpdate.params as Record<string, unknown>).update).toMatchObject({
      sessionUpdate: "checkpoint_restored",
      targetCheckpointId: "cp-1",
      scope: "both",
      newHeadEntryId: "entry-0",
    });

    // diff/resolve emits diff.hunk_resolved on EventBus and forwards diff_hunk_resolved
    const busEvents: Array<Record<string, unknown>> = [];
    eventBus.subscribe({ type: "diff.hunk_resolved", sessionId: "s-cp" }, (ev) => {
      busEvents.push(ev as unknown as Record<string, unknown>);
    });

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "diff/resolve",
        params: {
          sessionId: "s-cp",
          path: "src/app.ts",
          hunkId: "h-1",
          resolution: "accepted",
          comment: "looks good",
        },
      })}\n`,
    );
    const resolveRes = await collector.waitFor((m) => m.id === 4);
    expect(resolveRes.error).toBeUndefined();
    expect(busEvents).toHaveLength(1);
    expect(busEvents[0]).toMatchObject({
      type: "diff.hunk_resolved",
      sessionId: "s-cp",
      path: "src/app.ts",
      hunkId: "h-1",
      resolution: "accepted",
      comment: "looks good",
    });
    expect(resolvedHunks).toHaveLength(1);

    const hunkUpdate = await collector.waitFor(
      (m) =>
        m.method === "session/update" &&
        ((m.params as Record<string, unknown>).update as Record<string, unknown>)
          .sessionUpdate === "diff_hunk_resolved",
    );
    expect((hunkUpdate.params as Record<string, unknown>).update).toMatchObject({
      sessionUpdate: "diff_hunk_resolved",
      path: "src/app.ts",
      hunkId: "h-1",
      resolution: "accepted",
    });

    await acp.stop();
  });

  test("bidirectional fs/read_text_file, fs/write_text_file, terminal/create, diff/open, and diff/close roundtrips", async () => {
    const eventBus = new EventBus();
    const input = new PassThrough();
    const output = new PassThrough();
    const collector = createLineCollector(output);

    const acp = new channels.AcpAdapter({
      eventBus,
      workspaceDir: "/tmp/acp-bidir",
      input,
      output,
    });
    acp.start();

    // 1. fs/read_text_file
    const readPromise = acp.requestFsReadTextFile("file:///tmp/acp-bidir/a.ts");
    const readReq = await collector.waitFor((m) => m.method === "fs/read_text_file");
    expect(readReq.params).toEqual({ uri: "file:///tmp/acp-bidir/a.ts" });
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: readReq.id,
        result: { content: "export const a = 1;\n" },
      })}\n`,
    );
    expect(await readPromise).toEqual({ content: "export const a = 1;\n" });

    // 2. fs/write_text_file
    const writePromise = acp.requestFsWriteTextFile(
      "file:///tmp/acp-bidir/a.ts",
      "export const a = 2;\n",
    );
    const writeReq = await collector.waitFor(
      (m) => m.method === "fs/write_text_file",
    );
    expect(writeReq.params).toEqual({
      uri: "file:///tmp/acp-bidir/a.ts",
      content: "export const a = 2;\n",
    });
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: writeReq.id,
        result: { ok: true },
      })}\n`,
    );
    expect(await writePromise).toEqual({ ok: true });

    // 3. terminal/create
    const termPromise = acp.requestTerminalCreate("bun test", "/tmp/acp-bidir");
    const termReq = await collector.waitFor((m) => m.method === "terminal/create");
    expect(termReq.params).toEqual({
      command: "bun test",
      cwd: "/tmp/acp-bidir",
    });
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: termReq.id,
        result: { terminalId: "term-1" },
      })}\n`,
    );
    expect(await termPromise).toEqual({ terminalId: "term-1" });

    // 4. diff/open
    const diffOpenPromise = acp.requestDiffOpen({
      path: "a.ts",
      before: "old",
      after: "new",
      hunks: [{ id: "h1" }],
    });
    const diffOpenReq = await collector.waitFor((m) => m.method === "diff/open");
    expect(diffOpenReq.params).toEqual({
      path: "a.ts",
      before: "old",
      after: "new",
      hunks: [{ id: "h1" }],
    });
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: diffOpenReq.id,
        result: { opened: true },
      })}\n`,
    );
    expect(await diffOpenPromise).toEqual({ opened: true });

    // 5. diff/close
    const diffClosePromise = acp.requestDiffClose("a.ts");
    const diffCloseReq = await collector.waitFor((m) => m.method === "diff/close");
    expect(diffCloseReq.params).toEqual({ path: "a.ts" });
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: diffCloseReq.id,
        result: { closed: true },
      })}\n`,
    );
    expect(await diffClosePromise).toEqual({ closed: true });

    // 6. Timeout and disconnect reject cleanly on sendClientRequest helpers
    await expect(
      acp.requestFsReadTextFile("file:///tmp/acp-bidir/slow.ts", 25),
    ).rejects.toThrow(/timed out/i);

    const pendingWrite = acp.requestFsWriteTextFile(
      "file:///tmp/acp-bidir/disconnect.ts",
      "x",
      5000,
    );
    await collector.waitFor(
      (m) =>
        m.method === "fs/write_text_file" &&
        (m.params as Record<string, unknown>).uri ===
          "file:///tmp/acp-bidir/disconnect.ts",
    );
    await acp.stop();
    await expect(pendingWrite).rejects.toThrow(/disconnected/i);
  });
});

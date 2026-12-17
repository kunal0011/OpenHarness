import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { PathGuardError, type SandboxBackend } from "@harness/sandbox";
import type { CanvasTurnItem, HarnessEvent, ToolContext } from "@harness/core";
import {
  EventBus,
  NotificationQueue,
  SessionRuntimeRegistry,
  TaskRegistry,
} from "@harness/core";
import {
  FileTime,
  OutputStore,
  ProcessManager,
  StaleFileError,
  StreamingToolExecutor,
  ToolRegistry,
  createBashTool,
  createEditTool,
  createLspDiagnosticsTool,
  createReadTool,
  createRenderCanvasTool,
  createSessionSearchTool,
  createTaskTools,
  defineTool,
  detectPromptStall,
  getSanitizedLoginEnv,
  interpretCommandExitCode,
  killProcessTree,
  readBoundedStream,
} from "../src/index";

const tempDirs: string[] = [];
const managers: ProcessManager[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCtx(
  workspaceDir: string,
  overrides: Partial<ToolContext> = {},
): ToolContext {
  return {
    sessionId: "sess-1",
    turnId: "turn-1",
    toolCallId: "tc-1",
    workspaceDir,
    abortSignal: new AbortController().signal,
    permissionCeiling: "allow",
    ...overrides,
  };
}

afterEach(async () => {
  while (managers.length > 0) {
    await managers.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("E01: Session-namespaced FileTime isolation & invalidation", () => {
  test("namespaces reads by sessionId and supports invalidatePaths & invalidateSession", async () => {
    const dir = makeTempDir("harness-ft-iso-");
    const fileA = join(dir, "a.txt");
    const fileB = join(dir, "b.txt");
    writeFileSync(fileA, "hello", "utf8");
    writeFileSync(fileB, "world", "utf8");

    const ft = new FileTime();
    await ft.recordReadFromDisk(fileA, "sess-1");
    await ft.recordReadFromDisk(fileB, "sess-1");

    // sess-2 has NOT read fileA, so it must reject with StaleFileError("unread")
    await expect(
      ft.assertAndLock(fileA, () => "nope", { sessionId: "sess-2" }),
    ).rejects.toBeInstanceOf(StaleFileError);

    // sess-1 succeeds
    expect(
      await ft.assertAndLock(fileA, () => "ok", { sessionId: "sess-1" }),
    ).toBe("ok");

    // invalidatePaths clears fileA only
    expect(ft.invalidatePaths("sess-1", [fileA])).toBe(1);
    expect(ft.getRead(fileA, "sess-1")).toBeUndefined();
    expect(ft.getRead(fileB, "sess-1")).toBeDefined();

    // invalidateSession clears remaining reads for sess-1
    expect(ft.invalidateSession("sess-1")).toBe(1);
    expect(ft.getRead(fileB, "sess-1")).toBeUndefined();
  });
});

describe("E01/E04: StreamingToolExecutor error isolation, event ordering & single-UUID approval", () => {
  test("routine errors (ENOENT, SyntaxError, StaleFileError) do NOT abort healthy parallel siblings", async () => {
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe("*", (e) => {
      events.push(e);
    });

    const makeReadTool = (name: string, failWith?: Error) =>
      defineTool({
        name,
        description: name,
        inputSchema: z.object({}),
        isConcurrencySafe: true,
        isReadOnly: true,
        permission: "allow",
        execute: async () => {
          if (failWith) {
            throw failWith;
          }
          await new Promise((r) => setTimeout(r, 15));
          return `ok:${name}`;
        },
      });

    const enoent = Object.assign(new Error("ENOENT: missing"), { code: "ENOENT" });
    const executor = new StreamingToolExecutor({
      sessionId: "sess-err",
      turnId: "turn-err",
      workspaceDir: "/tmp",
      eventBus: bus,
      permissionCeiling: "allow",
    });

    executor.push({ toolCallId: "c1", toolName: "r1", tool: makeReadTool("r1"), args: {} });
    executor.push({ toolCallId: "c2", toolName: "r2", tool: makeReadTool("r2", enoent), args: {} });
    executor.push({ toolCallId: "c3", toolName: "r3", tool: makeReadTool("r3", new SyntaxError("bad regex")), args: {} });
    executor.push({ toolCallId: "c4", toolName: "r4", tool: makeReadTool("r4"), args: {} });

    const results = await executor.flushOrderedResults();
    expect(executor.siblingAbortController.signal.aborted).toBe(false);
    expect(results[0]!.ok).toBe(true);
    expect(results[0]!.output).toBe("ok:r1");
    expect(results[1]!.ok).toBe(false);
    expect(results[1]!.aborted).toBe(false);
    expect(results[2]!.ok).toBe(false);
    expect(results[2]!.aborted).toBe(false);
    expect(results[3]!.ok).toBe(true);
    expect(results[3]!.output).toBe("ok:r4");
  });

  test("tool.call_started strictly precedes permission.requested & tool.call_completed across every failure/approval path and uses ONE canonical requestId", async () => {
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe("*", (e) => {
      events.push(e);
    });

    const seenReqIds: Array<string | undefined> = [];
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "strict_tool",
        description: "Strict schema + ask permission",
        inputSchema: z.object({ n: z.number() }),
        permission: "ask",
        execute: async ({ n }, ctx) => {
          ctx.emit?.({ type: "output", chunk: `running ${n}\n`, stream: "stdout" });
          return { n };
        },
      }),
    );

    const executor = new StreamingToolExecutor({
      sessionId: "sess-ord",
      turnId: "turn-ord",
      workspaceDir: "/tmp",
      registry,
      eventBus: bus,
      permissionCeiling: "ask",
      requestInteractiveApproval: async (req) => {
        seenReqIds.push(req.requestId);
        return { decision: "allow" };
      },
    });

    // 1. Invalid Zod args
    executor.push({ toolCallId: "tc-zod", toolName: "strict_tool", args: { n: "bad" } });
    // 2. Valid args requiring interactive approval + streaming output
    executor.push({ toolCallId: "tc-ok", toolName: "strict_tool", args: { n: 7 } });

    const results = await executor.flushOrderedResults();
    expect(results[0]!.ok).toBe(false);
    expect(results[1]!.ok).toBe(true);

    // Check strict ordering for tc-zod
    const zodStart = events.findIndex((e) => e.type === "tool.call_started" && e.toolCallId === "tc-zod");
    const zodEnd = events.findIndex((e) => e.type === "tool.call_completed" && e.toolCallId === "tc-zod");
    expect(zodStart).toBeGreaterThan(-1);
    expect(zodStart).toBeLessThan(zodEnd);

    // Check strict ordering + single canonical requestId for tc-ok
    const okStart = events.findIndex((e) => e.type === "tool.call_started" && e.toolCallId === "tc-ok");
    const okPermReq = events.findIndex((e) => e.type === "permission.requested" && e.toolCallId === "tc-ok");
    const okPermRes = events.findIndex((e) => e.type === "permission.resolved" && e.toolCallId === "tc-ok");
    const okOutputDelta = events.findIndex((e) => e.type === "item.delta" && e.itemId === "tc-ok" && e.field === "output");
    const okEnd = events.findIndex((e) => e.type === "tool.call_completed" && e.toolCallId === "tc-ok");

    expect(okStart).toBeLessThan(okPermReq);
    expect(okPermReq).toBeLessThan(okPermRes);
    expect(okPermRes).toBeLessThan(okOutputDelta);
    expect(okOutputDelta).toBeLessThan(okEnd);

    const reqEv = events[okPermReq] as Extract<HarnessEvent, { type: "permission.requested" }>;
    const resEv = events[okPermRes] as Extract<HarnessEvent, { type: "permission.resolved" }>;
    expect(reqEv.requestId).toBe(seenReqIds[0]!);
    expect(resEv.requestId).toBe(seenReqIds[0]!);
  });
});

describe("E06: ProcessManager, OutputStore, command-semantics, bash & task tools", () => {
  test("killProcessTree leaves 0 surviving descendant PIDs", async () => {
    const dir = makeTempDir("harness-tree-kill-");
    const pidFile = join(dir, "pids.txt");
    const pm = new ProcessManager({ useProcessEnvOnly: true, killGraceMs: 200 });
    managers.push(pm);

    const started = await pm.runCommand({
      sessionId: "sess-kill",
      workspaceDir: dir,
      command: `sleep 60 & echo $! >> "${pidFile}"; sleep 60 & echo $! >> "${pidFile}"; wait`,
      background: true,
    });

    expect(started.backgrounded).toBe(true);
    // Wait briefly for child PIDs to be written
    for (let i = 0; i < 40; i += 1) {
      try {
        const lines = readFileSync(pidFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
        if (lines.length >= 2) break;
      } catch {
        // Wait
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    const childPids = readFileSync(pidFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 1);
    expect(childPids.length).toBeGreaterThanOrEqual(2);

    await pm.stopTask(started.taskId!);
    await new Promise((r) => setTimeout(r, 150));

    for (const pid of childPids) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
  });

  test("persists per-session cwd via pwd -P without polluting stdout", async () => {
    const dir = makeTempDir("harness-cwd-");
    const subDir = join(dir, "packages", "core");
    mkdirSync(subDir, { recursive: true });

    const runtimeReg = new SessionRuntimeRegistry({ workspaceDir: dir });
    const pm = new ProcessManager({
      sessionRuntimeRegistry: runtimeReg,
      useProcessEnvOnly: true,
    });
    managers.push(pm);
    const bash = createBashTool({ processManager: pm });
    const ctx = makeCtx(dir, { sessionId: "sess-cwd" });

    const r1 = await bash.execute({ command: "cd packages/core" }, ctx);
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout).toBe("");

    const r2 = await bash.execute({ command: "pwd -P" }, ctx);
    expect(r2.exitCode).toBe(0);
    expect(r2.stdout.trim().endsWith("/packages/core")).toBe(true);
  });

  test("sanitized login env strips ANTHROPIC_API_KEY and AWS secrets while keeping PATH and HARNESS_TOOL_SUBPROCESS", async () => {
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-secret";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    try {
      const env = await getSanitizedLoginEnv({ forceRefresh: true });
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.HARNESS_TOOL_SUBPROCESS).toBe("1");
      expect(env.PATH).toBeTruthy();
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    }
  });

  test("OutputStore & readBoundedStream preserve head + FATAL_TAIL_ERROR on massive logs and spill full log to disk", async () => {
    const dir = makeTempDir("harness-output-store-");
    const store = new OutputStore({
      sessionId: "sess-big",
      taskId: "task-big",
      workspaceDir: dir,
    });

    const headMarker = "HEAD_START_MARKER\n";
    const filler = `${"A".repeat(1023)}\n`;
    store.append(headMarker);
    for (let i = 0; i < 600; i += 1) {
      store.append(filler);
    }
    store.append("FATAL_TAIL_ERROR: build failed on line 999\n");
    await store.flush();

    const summary = store.getInlineSummary();
    expect(summary).toContain("HEAD_START_MARKER");
    expect(summary).toContain("bytes elided");
    expect(summary).toContain("FATAL_TAIL_ERROR: build failed on line 999");

    // Full log exists on disk and is readable via readRange
    const fullDisk = readFileSync(store.outputPath, "utf8");
    expect(fullDisk.length).toBeGreaterThan(600_000);
    expect(fullDisk).toContain("FATAL_TAIL_ERROR");

    const range = await store.readRange(0, 64);
    expect(range.content.startsWith("HEAD_START_MARKER")).toBe(true);
    expect(range.hasMore).toBe(true);

    // Also verify readBoundedStream head+tail preservation
    const bigText = `${headMarker}${"B".repeat(50_000)}FATAL_STREAM_TAIL`;
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(Buffer.from(bigText, "utf8"));
        ctrl.close();
      },
    });
    const bounded = await readBoundedStream(stream, 8192);
    expect(bounded).toContain("HEAD_START_MARKER");
    expect(bounded).toContain("FATAL_STREAM_TAIL");
  });

  test("adaptive yieldMs auto-backgrounds long commands, emits >=2 live output deltas, and works with task_output/task_list/task_stop/task_input", async () => {
    const dir = makeTempDir("harness-bg-");
    const bus = new EventBus();
    const taskRegistry = new TaskRegistry({ eventBus: bus });
    const pm = new ProcessManager({
      taskRegistry,
      useProcessEnvOnly: true,
      killGraceMs: 200,
    });
    managers.push(pm);

    const bash = createBashTool({ processManager: pm });
    const [taskOutput, taskInput, taskStop, taskList] = createTaskTools(pm);
    expect(taskInput!.permission).toBe("ask");

    const deltas: string[] = [];
    const ctx = makeCtx(dir, {
      sessionId: "sess-bg",
      emit: (ev) => {
        if (ev.type === "output") {
          deltas.push(ev.chunk);
        }
      },
    });

    // Long command auto-backgrounds after yieldMs=350 while streaming output deltas
    const bgRes = await bash.execute(
      {
        command: `${process.execPath} -e 'let i=0; setInterval(()=>{ console.log("ready-"+(++i)); }, 80)'`,
        yieldMs: 350,
      },
      ctx,
    );

    expect(bgRes.backgrounded).toBe(true);
    expect(bgRes.taskId).toBeTruthy();
    expect(deltas.length).toBeGreaterThanOrEqual(2);

    // task_output returns lines from OutputStore
    const outRes = (await taskOutput!.execute(
      { taskId: bgRes.taskId!, sinceOffset: 0, block: true, timeoutMs: 1000 },
      ctx,
    )) as { content: string; status: string };
    expect(outRes.content).toContain("ready-");

    // task_input rejects non-TTY task cleanly
    await expect(
      taskInput!.execute({ taskId: bgRes.taskId!, chars: "y\n" }, ctx),
    ).rejects.toThrow(/tty: true/i);

    // task_list shows active task
    const listRes = (await taskList!.execute({}, ctx)) as {
      tasks: Array<{ id: string; status: string }>;
    };
    expect(listRes.tasks.some((t) => t.id === bgRes.taskId)).toBe(true);

    // task_stop kills process group and marks killed
    const stopRes = (await taskStop!.execute(
      { taskId: bgRes.taskId! },
      ctx,
    )) as { ok: boolean; status: string };
    expect(stopRes.ok).toBe(true);
    expect(stopRes.status).toBe("killed");
    expect((await taskRegistry.get(bgRes.taskId!))?.status).toBe("killed");
  });

  test("task_output blocks on running TaskRegistry subagent tasks and returns resolved output", async () => {
    const dir = makeTempDir("harness-subagent-taskout-");
    const taskRegistry = new TaskRegistry();
    let resolvedText = "";
    const pm = new ProcessManager({
      taskRegistry,
      outputBaseDir: join(dir, "tasks"),
      useProcessEnvOnly: true,
      taskOutputResolver: (task) => (task.status === "completed" ? resolvedText : undefined),
    });
    const record = await taskRegistry.register({
      id: "subagent-task-1",
      kind: "subagent",
      sessionId: "sess-parent",
      title: "subagent:architect",
      outputPath: "subagent://child-sess-1",
    });
    setTimeout(() => {
      resolvedText = "Architecture summary complete.";
      void taskRegistry.finish(record.id, "completed", {
        exitCode: 0,
        tail: resolvedText,
        notify: false,
      });
    }, 150);

    const out = await pm.readTaskOutput(record.id, {
      block: true,
      timeoutMs: 2000,
    });
    expect(out.status).toBe("completed");
    expect(out.content).toBe("Architecture summary complete.");
    expect(out.totalBytes).toBe(Buffer.byteLength("Architecture summary complete."));
  });

  test("stall detector flags silent interactive prompt and queues NotificationQueue entry", async () => {
    const dir = makeTempDir("harness-stall-");
    const queue = new NotificationQueue();
    const taskRegistry = new TaskRegistry({ notificationQueue: queue });
    const stalledIds: string[] = [];

    const pm = new ProcessManager({
      taskRegistry,
      useProcessEnvOnly: true,
      stallThresholdMs: 150,
      killGraceMs: 200,
      onStall: (taskId) => stalledIds.push(taskId),
    });
    managers.push(pm);

    expect(detectPromptStall("Continue? [y/N] ")).toBeTruthy();
    expect(detectPromptStall("Password: ")).toBeTruthy();
    expect(detectPromptStall("regular log line\n")).toBeNull();

    const started = await pm.runCommand({
      sessionId: "sess-stall",
      workspaceDir: dir,
      command: `printf "Continue? [y/N] "; sleep 10`,
      background: true,
    });

    await new Promise((r) => setTimeout(r, 350));
    expect(stalledIds).toContain(started.taskId!);
    const notifications = queue.drain("sess-stall");
    expect(notifications.some((n) => n.status === "stalled")).toBe(true);

    await pm.stopTask(started.taskId!);
  });

  test("command-semantics classifies grep/diff/test exit 1 as neutral ok=true with semanticNote", async () => {
    expect(interpretCommandExitCode("grep -q nonexistent package.json", 1)).toEqual({
      ok: true,
      isError: false,
      semanticNote: "No matches found (exit 1)",
    });
    expect(interpretCommandExitCode("diff a.txt b.txt", 1)).toEqual({
      ok: true,
      isError: false,
      semanticNote: "Differences found (exit 1)",
    });
    expect(interpretCommandExitCode("git diff --exit-code", 1)).toEqual({
      ok: true,
      isError: false,
      semanticNote: "Differences found (exit 1)",
    });
    expect(interpretCommandExitCode("grep -q missing", 2).ok).toBe(false);

    // End-to-end bash execution of grep exit 1
    const dir = makeTempDir("harness-sem-");
    writeFileSync(join(dir, "sample.txt"), "hello world\n", "utf8");
    const pm = new ProcessManager({ useProcessEnvOnly: true });
    managers.push(pm);
    const bash = createBashTool({ processManager: pm });

    const res = await bash.execute(
      { command: "grep -q definitely_not_present sample.txt" },
      makeCtx(dir),
    );
    expect(res.exitCode).toBe(1);
    expect(res.ok).toBe(true);
    expect(res.semanticNote).toBe("No matches found (exit 1)");
  });

  test("killProcessTree handles already-exited PID (ESRCH) cleanly", async () => {
    await expect(killProcessTree(999_999, 999_999, 50)).resolves.toBeUndefined();
  });
});

describe("Slice 2A Tools: fuzzy edit, session_search, render_canvas & lsp_diagnostics", () => {
  test("edit tool supports exact & fuzzy trimmed-line match, enforces FileTime, and invokes onBeforeEdit + onAfterEdit diagnostics", async () => {
    const dir = makeTempDir("harness-edit-v3-");
    const target = join(dir, "app.ts");
    writeFileSync(
      target,
      "export function greet(name: string) {\n    return `Hello ${name}`;\n}\n",
      "utf8",
    );

    const ft = new FileTime();
    const readTool = createReadTool(ft);
    const backedUp: string[] = [];
    const editTool = createEditTool(ft, {
      onBeforeEdit: ({ filePath }) => {
        backedUp.push(filePath);
      },
      onAfterEdit: ({ filePath }) => ({
        diagnostics: [
          {
            file: filePath,
            line: 2,
            character: 12,
            severity: "error",
            message: "Mock type warning",
          },
        ],
        xmlBlock: "<new_diagnostics>app.ts:2:12 Mock type warning</new_diagnostics>",
      }),
    });

    const ctx = makeCtx(dir);
    await readTool.execute({ path: "app.ts" }, ctx);

    // Fuzzy indentation match (6 spaces vs 4 spaces in file)
    const result = await editTool.execute(
      {
        path: "app.ts",
        oldText: "      return `Hello ${name}`;",
        newText: "    return `Hi ${name}!`;",
      },
      ctx,
    );

    expect(result.replacements).toBe(1);
    expect(result.matchStrategy).toBe("trimmed_lines");
    expect(result.additions).toBe(1);
    expect(result.deletions).toBe(1);
    expect(backedUp).toEqual([realpathSync(target)]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnosticsXml).toContain("<new_diagnostics>");
    expect(readFileSync(target, "utf8")).toContain("return `Hi ${name}!`;");
  });

  test("session_search, render_canvas, and lsp_diagnostics tools work cleanly", async () => {
    const dir = makeTempDir("harness-new-tools-");
    const emitted: HarnessEvent[] = [];
    const ctx: ToolContext = {
      ...makeCtx(dir),
      emit: (ev) => {
        if (ev.type !== "output") {
          emitted.push(ev);
        }
      },
    };

    // session_search (scoped strictly to context.sessionId)
    const searchTool = createSessionSearchTool({
      searchMessages: (query, opts) => [
        {
          sessionId: opts?.sessionId ?? "sess-1",
          entryId: "e1",
          role: "assistant",
          snippet: `Found ${query} in history`,
          createdAt: 1000,
        },
      ],
    });
    const searchRes = await searchTool.execute({ query: "PostgreSQL" }, ctx);
    expect(searchRes.total).toBe(1);
    expect(searchRes.hits[0]?.sessionId).toBe(ctx.sessionId);

    // render_canvas emits both v2 item.completed(canvas) and legacy canvas.render
    const canvasTool = createRenderCanvasTool();
    const canvasRes = await canvasTool.execute(
      { title: "Architecture Diagram", html: "<svg><circle r='10'/></svg>" },
      ctx,
    );
    expect(canvasRes.rendered).toBe(true);
    expect(
      emitted.some(
        (e) => e.type === "item.completed" && e.item.kind === "canvas",
      ),
    ).toBe(true);
    expect(emitted.some((e) => e.type === "canvas.render")).toBe(true);

    // lsp_diagnostics with provider and without provider
    const lspUnconfigured = createLspDiagnosticsTool();
    const unconfRes = await lspUnconfigured.execute({}, ctx);
    expect(unconfRes.available).toBe(false);
    expect(unconfRes.diagnostics).toEqual([]);

    const lspTool = createLspDiagnosticsTool(() => [
      { file: "a.ts", line: 1, character: 1, severity: "error", message: "TS2322" },
      { file: "a.ts", line: 2, character: 1, severity: "warning", message: "Unused" },
    ]);
    const errOnly = await lspTool.execute({ severity: "error" }, ctx);
    expect(errOnly.available).toBe(true);
    expect(errOnly.total).toBe(1);
    expect(errOnly.diagnostics[0]?.message).toBe("TS2322");
  });
});

describe("M6 ProcessManager, bash containment, OutputStore & render_canvas", () => {
  test("bash enforces PathGuard on input.cwd (outside workspace, .git/hooks, .harness)", async () => {
    const ws = makeTempDir("bash-cwd-guard-");
    const outside = makeTempDir("bash-cwd-outside-");
    mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
    mkdirSync(join(ws, ".harness"), { recursive: true });

    const pm = new ProcessManager({ outputBaseDir: ws, useProcessEnvOnly: true });
    managers.push(pm);
    const bash = createBashTool({ processManager: pm });
    const ctx = makeCtx(ws);

    await expect(bash.execute({ command: "pwd", cwd: outside }, ctx)).rejects.toBeInstanceOf(
      PathGuardError,
    );
    await expect(bash.execute({ command: "pwd", cwd: ".git/hooks" }, ctx)).rejects.toBeInstanceOf(
      PathGuardError,
    );
    await expect(bash.execute({ command: "pwd", cwd: ".harness" }, ctx)).rejects.toBeInstanceOf(
      PathGuardError,
    );
  });

  test("ProcessManager strips dangerous injection & secret env vars after merging options.env and blocks PATH override when sandboxed", async () => {
    const ws = makeTempDir("pm-env-strip-");
    const capturedEnvs: Record<string, string | undefined>[] = [];
    const pm = new ProcessManager({
      outputBaseDir: ws,
      useProcessEnvOnly: true,
      sandboxRequired: true,
      sandboxBackend: {
        name: "bwrap",
        supportsTty: false,
        async isAvailable() {
          return true;
        },
        buildCommand(cmd, opts) {
          capturedEnvs.push({ ...(opts?.env ?? {}) });
          return ["/bin/sh", "-c", cmd];
        },
        async exec(_cmd, opts) {
          capturedEnvs.push({ ...(opts?.env ?? {}) });
          return {
            exitCode: 0,
            stdout: `path=${opts?.env?.PATH ?? ""}|safe=${opts?.env?.SAFE_VAR ?? ""}|preload=${opts?.env?.LD_PRELOAD ?? ""}`,
            stderr: "",
            timedOut: false,
            backend: "bwrap",
          };
        },
      } satisfies SandboxBackend,
    });
    managers.push(pm);

    const res = await pm.runCommand({
      command: "env",
      workspaceDir: ws,
      cwd: ws,
      sessionId: "sess-env",
      env: {
        SAFE_VAR: "hello",
        LD_PRELOAD: "/tmp/evil.so",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        NODE_OPTIONS: "--require /tmp/evil.js",
        BUN_OPTIONS: "--preload /tmp/evil.ts",
        BASH_ENV: "/tmp/evil.sh",
        ENV: "/tmp/evil2.sh",
        IFS: "x",
        PROMPT_COMMAND: "id",
        OPENAI_API_KEY: "sk-secret",
        PATH: "/tmp/evil-bin",
      },
    });

    expect(res.ok).toBe(true);
    expect(capturedEnvs).toHaveLength(1);
    const env = capturedEnvs[0]!;
    expect(env.SAFE_VAR).toBe("hello");
    expect(env.LD_PRELOAD).toBeUndefined();
    expect(env.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.BUN_OPTIONS).toBeUndefined();
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.ENV).toBeUndefined();
    expect(env.IFS).toBeUndefined();
    expect(env.PROMPT_COMMAND).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.PATH).not.toBe("/tmp/evil-bin");
  });

  test("bash routes background=true through SandboxBackend and fails closed on tty=true when sandbox lacks TTY support", async () => {
    const ws = makeTempDir("pm-bg-tty-");
    let buildCalls = 0;
    const backend: SandboxBackend = {
      name: "bwrap",
      supportsTty: false,
      async isAvailable() {
        return true;
      },
      buildCommand(cmd) {
        buildCalls += 1;
        return ["/bin/sh", "-c", `echo sb-bg && ${cmd}`];
      },
      async exec() {
        return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false, backend: "bwrap" };
      },
    };
    const pm = new ProcessManager({
      outputBaseDir: ws,
      useProcessEnvOnly: true,
      sandboxBackend: backend,
      sandboxRequired: true,
      sandboxSupportsTty: false,
    });
    managers.push(pm);

    const bash = createBashTool({
      processManager: pm,
      sandboxBackend: backend,
      sandboxRequired: true,
      sandboxSupportsTty: false,
    });
    const ctx = makeCtx(ws, { sessionId: "sess-bg" });

    // tty=true must fail closed when active sandbox lacks TTY support
    await expect(bash.execute({ command: "echo hi", tty: true }, ctx)).rejects.toThrow(/TTY|PTY/i);

    // background=true routes through SandboxBackend.buildCommand
    const bgRes = await bash.execute({ command: "sleep 0.05 && echo done", background: true }, ctx);
    expect(buildCalls).toBe(1);
    expect(bgRes.backgrounded).toBe(true);
    expect(typeof bgRes.taskId).toBe("string");

    // Wait for completion and verify sandboxed wrapper output was captured
    let out = "";
    for (let i = 0; i < 40; i++) {
      const read = await pm.readTaskOutput(bgRes.taskId!, {
        sinceOffset: 0,
        maxBytes: 4096,
        sessionId: "sess-bg",
      });
      out = read.content;
      if (read.status === "completed") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(out).toContain("sb-bg");
    expect(out).toContain("done");
  });

  test("ProcessManager enforces timeoutMs both before yieldMs and after yieldMs promotion via -pgid kill", async () => {
    const ws = makeTempDir("pm-timeout-");
    const pm = new ProcessManager({ outputBaseDir: ws, useProcessEnvOnly: true });
    managers.push(pm);

    // 1) timeoutMs < yieldMs
    const syncTimeout = await pm.runCommand({
      command: "sleep 5",
      workspaceDir: ws,
      cwd: ws,
      sessionId: "sess-to",
      timeoutMs: 80,
      yieldMs: 2000,
    });
    expect(syncTimeout.ok).toBe(false);
    expect(syncTimeout.timedOut).toBe(true);
    expect(syncTimeout.exitCode).toBeNull();

    // 2) timeoutMs > yieldMs: promotes to background first, then kills -pgid when timeoutMs fires
    const bgPromoted = await pm.runCommand({
      command: "sleep 5",
      workspaceDir: ws,
      cwd: ws,
      sessionId: "sess-to",
      yieldMs: 40,
      timeoutMs: 140,
    });
    expect(bgPromoted.backgrounded).toBe(true);
    expect(typeof bgPromoted.taskId).toBe("string");

    let finalStatus: string | undefined;
    for (let i = 0; i < 40; i++) {
      const state = await pm.readTaskOutput(bgPromoted.taskId!, {
        sinceOffset: 0,
        maxBytes: 1024,
        sessionId: "sess-to",
      });
      finalStatus = state.status;
      if (finalStatus !== "running") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(finalStatus).toBe("failed");
  });

  test("ProcessManager bounds process history and sessionCwds LRU maps", async () => {
    const ws = makeTempDir("pm-lru-");
    mkdirSync(join(ws, "a"), { recursive: true });
    mkdirSync(join(ws, "b"), { recursive: true });
    mkdirSync(join(ws, "c"), { recursive: true });

    const pm = new ProcessManager({
      outputBaseDir: ws,
      useProcessEnvOnly: true,
      maxProcessHistory: 2,
      maxSessionCwds: 2,
    });
    managers.push(pm);

    await pm.runCommand({ command: "cd a", workspaceDir: ws, cwd: ws, sessionId: "s1" });
    await pm.runCommand({ command: "cd b", workspaceDir: ws, cwd: ws, sessionId: "s2" });
    await pm.runCommand({ command: "cd c", workspaceDir: ws, cwd: ws, sessionId: "s3" });

    expect((pm as unknown as { processes: Map<string, unknown> }).processes.size).toBeLessThanOrEqual(2);
    expect(pm.getSessionCwd("s1")).toBeUndefined();
    expect(pm.getSessionCwd("s3")).toBe(realpathSync(join(ws, "c")));
  });

  test("OutputStore coalesces writes and trims partial UTF-8 lead/continuation bytes in readRange", async () => {
    const dir = makeTempDir("out-utf8-");
    const store = new OutputStore({
      baseDir: dir,
      workspaceDir: dir,
      sessionId: "sess-utf8",
      taskId: "utf8-task",
    });
    const text = "A🚀B🚀C"; // 🚀 is 4 bytes in UTF-8
    store.append(text);
    await store.flush();

    const buf = Buffer.from(text, "utf8");
    expect(buf.length).toBe(11); // 1 + 4 + 1 + 4 + 1

    // Slice starting inside first 4-byte emoji (offset 2) and ending inside second emoji (len 6 -> end 8)
    const slice = await store.readRange(2, 6);
    expect(slice.content).toBe("B");
    expect(slice.content).not.toContain("\uFFFD");
    expect(slice.nextOffset).toBe(6); // stops right before incomplete trailing emoji
  });

  test("render_canvas increments ordinal monotonically and invokes onCanvasRendered/onItemCompleted", async () => {
    const ws = makeTempDir("render-canvas-ord-");
    const rendered: Array<{ id: string; ordinal: number; title: string }> = [];
    let nextOrd = 10;
    const tool = createRenderCanvasTool({
      allocOrdinal: () => nextOrd++,
      onCanvasRendered: (item) => {
        rendered.push({ id: item.id, ordinal: item.ordinal, title: item.title });
      },
    });

    const emitted: HarnessEvent[] = [];
    const ctx: ToolContext & {
      onItemCompleted?: (item: CanvasTurnItem) => Promise<void> | void;
    } = {
      ...makeCtx(ws, { sessionId: "sess-canvas", turnId: "turn-canvas" }),
      emit: (ev) => {
        if (ev.type !== "output") {
          emitted.push(ev);
        }
      },
      onItemCompleted: async (item) => {
        rendered.push({ id: item.id, ordinal: item.ordinal, title: item.title + ":hook" });
      },
    };

    const r1 = await tool.execute({ title: "First", kind: "generative_ui", html: "<p>1</p>" }, ctx);
    const r2 = await tool.execute({ title: "Second", kind: "generative_ui", html: "<p>2</p>" }, ctx);
    expect(r1.ordinal).toBe(10);
    expect(r2.ordinal).toBe(11);
    expect(rendered).toHaveLength(4);
    expect(rendered[0]?.ordinal).toBe(10);
    expect(rendered[2]?.ordinal).toBe(11);
    expect(emitted.filter((e) => e.type === "item.completed")).toHaveLength(2);
  });
});

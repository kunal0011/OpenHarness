import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { EventBus, type HarnessEvent, type ToolContext } from "@harness/core";
import { defineTool, ToolRegistry } from "../src/tool";
import { FileTime, StaleFileError } from "../src/file-time";
import { FatalToolError, StreamingToolExecutor } from "../src/streaming-executor";

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("defineTool & ToolRegistry (fail-closed defaults)", () => {
  test("defaults isConcurrencySafe=false, isReadOnly=false, permission='ask', interruptBehavior='cancel'", () => {
    const tool = defineTool({
      name: "write_file",
      description: "Writes a file",
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }) => `wrote ${path}`,
    });

    expect(tool.name).toBe("write_file");
    expect(tool.isConcurrencySafe).toBe(false);
    expect(tool.isReadOnly).toBe(false);
    expect(tool.permission).toBe("ask");
    expect(tool.interruptBehavior).toBe("cancel");
    expect(tool.deferred).toBe(false);
    expect(tool.canRunConcurrently({ path: "a.ts" })).toBe(false);
  });

  test("preserves explicit concurrency, readonly, permission, and predicate checks fail-closed", () => {
    const readTool = defineTool({
      name: "read_file",
      description: "Reads a file",
      inputSchema: z.object({ path: z.string(), mode: z.enum(["read", "lock"]).optional() }),
      isConcurrencySafe: true,
      isReadOnly: true,
      permission: "allow",
      execute: async ({ path }) => `read ${path}`,
    });

    expect(readTool.isConcurrencySafe).toBe(true);
    expect(readTool.isReadOnly).toBe(true);
    expect(readTool.permission).toBe("allow");
    expect(readTool.canRunConcurrently({ path: "a.ts" })).toBe(true);

    const throwingPredicateTool = defineTool({
      name: "dynamic_tool",
      description: "Dynamic concurrency check",
      inputSchema: z.object({ mode: z.string() }),
      isConcurrencySafe: (input) => {
        if (input.mode === "boom") {
          throw new Error("predicate failure");
        }
        return input.mode === "safe";
      },
      execute: async () => "ok",
    });

    expect(throwingPredicateTool.isConcurrencySafe).toBe(false);
    expect(throwingPredicateTool.canRunConcurrently({ mode: "safe" })).toBe(true);
    expect(throwingPredicateTool.canRunConcurrently({ mode: "write" })).toBe(false);
    expect(throwingPredicateTool.canRunConcurrently({ mode: "boom" })).toBe(false);
  });

  test("ToolRegistry manages registration, lookup, search, and deferred filtering", () => {
    const registry = new ToolRegistry();
    const t1 = defineTool({
      name: "glob",
      description: "Find files by pattern",
      inputSchema: z.object({ pattern: z.string() }),
      isConcurrencySafe: true,
      isReadOnly: true,
      execute: async () => [],
    });
    const t2 = defineTool({
      name: "mcp_github_issue",
      description: "Create GitHub issue",
      inputSchema: z.object({ title: z.string() }),
      deferred: true,
      execute: async () => ({}),
    });

    registry.register(t1);
    registry.register(t2);

    expect(registry.size).toBe(2);
    expect(registry.get("glob")).toBe(t1);
    expect(registry.list()).toEqual([t1]);
    expect(registry.list({ includeDeferred: true })).toEqual([t1, t2]);
    expect(registry.search("github")).toEqual([t2]);
    expect(() => registry.register(t1)).toThrow();
  });
});

describe("StreamingToolExecutor", () => {
  test("(a) executes consecutive isConcurrencySafe: true tools in parallel and returns results in push order", async () => {
    const gate1 = deferred<void>();
    const gate2 = deferred<void>();
    const gate3 = deferred<void>();
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;

    const makeSafeTool = (label: string, gate: ReturnType<typeof deferred<void>>) =>
      defineTool({
        name: `safe_${label}`,
        description: "Safe read tool",
        inputSchema: z.object({ id: z.string() }),
        isConcurrencySafe: true,
        isReadOnly: true,
        permission: "allow",
        execute: async ({ id }) => {
          started.push(label);
          active += 1;
          maxActive = Math.max(maxActive, active);
          await gate.promise;
          active -= 1;
          return `result:${label}:${id}`;
        },
      });

    const executor = new StreamingToolExecutor({
      sessionId: "sess-1",
      turnId: "turn-1",
      workspaceDir: "/tmp/ws",
      permissionCeiling: "allow",
    });

    executor.push({ toolCallId: "tc-1", toolName: "safe_1", tool: makeSafeTool("1", gate1), args: { id: "a" } });
    executor.push({ toolCallId: "tc-2", toolName: "safe_2", tool: makeSafeTool("2", gate2), args: { id: "b" } });
    executor.push({ toolCallId: "tc-3", toolName: "safe_3", tool: makeSafeTool("3", gate3), args: { id: "c" } });

    // Yield microtasks so all 3 start concurrently
    await Promise.resolve();
    await Promise.resolve();

    expect(started).toEqual(["1", "2", "3"]);
    expect(maxActive).toBe(3);

    // Complete out of order: 3 -> 1 -> 2
    gate3.resolve();
    await new Promise((r) => setTimeout(r, 5));
    gate1.resolve();
    await new Promise((r) => setTimeout(r, 5));
    gate2.resolve();

    const results = await executor.flushOrderedResults();
    expect(results.map((r) => r.toolCallId)).toEqual(["tc-1", "tc-2", "tc-3"]);
    expect(results.map((r) => r.output)).toEqual(["result:1:a", "result:2:b", "result:3:c"]);
    expect(results.every((r) => r.ok)).toBe(true);
  });

  test("caps concurrent safe tools at maxConcurrency", async () => {
    const gates = [deferred(), deferred(), deferred(), deferred()];
    let active = 0;
    let maxActive = 0;
    const started: number[] = [];

    const executor = new StreamingToolExecutor({
      sessionId: "sess-cap",
      turnId: "turn-1",
      workspaceDir: "/tmp/ws",
      maxConcurrency: 2,
      requestInteractiveApproval: async () => ({ decision: "allow" }),
    });

    gates.forEach((gate, i) => {
      const tool = defineTool({
        name: `read_${i}`,
        description: "Safe",
        inputSchema: z.object({}),
        isConcurrencySafe: true,
        isReadOnly: true,
        execute: async () => {
          started.push(i);
          active += 1;
          maxActive = Math.max(maxActive, active);
          await gate.promise;
          active -= 1;
          return i;
        },
      });
      executor.push({ toolCallId: `tc-${i}`, toolName: tool.name, tool, args: {} });
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(started).toEqual([0, 1]);
    expect(maxActive).toBe(2);

    gates[0]!.resolve();
    await new Promise((r) => setTimeout(r, 5));
    expect(started).toEqual([0, 1, 2]);
    expect(maxActive).toBe(2);

    gates[1]!.resolve();
    gates[2]!.resolve();
    gates[3]!.resolve();

    const results = await executor.flushOrderedResults();
    expect(results.map((r) => r.output)).toEqual([0, 1, 2, 3]);
  });

  test("(b) acts as a serial barrier when a mutating (isConcurrencySafe: false) tool arrives", async () => {
    const events: string[] = [];
    const safe1Gate = deferred<void>();
    const safe2Gate = deferred<void>();
    const barrierGate = deferred<void>();
    const safe3Gate = deferred<void>();
    const safe4Gate = deferred<void>();
    let active = 0;
    let barrierActiveOverlap = 0;

    const makeTool = (
      name: string,
      isConcurrencySafe: boolean,
      gate: ReturnType<typeof deferred<void>>,
    ) =>
      defineTool({
        name,
        description: name,
        inputSchema: z.object({}),
        isConcurrencySafe,
        isReadOnly: isConcurrencySafe,
        execute: async () => {
          active += 1;
          if (!isConcurrencySafe) {
            barrierActiveOverlap = active;
          }
          events.push(`start:${name}`);
          await gate.promise;
          events.push(`end:${name}`);
          active -= 1;
          return name;
        },
      });

    const executor = new StreamingToolExecutor({
      sessionId: "sess-barrier",
      turnId: "turn-1",
      workspaceDir: "/tmp/ws",
      requestInteractiveApproval: async () => ({ decision: "allow" }),
    });

    executor.push({ toolCallId: "1", toolName: "safe1", tool: makeTool("safe1", true, safe1Gate), args: {} });
    executor.push({ toolCallId: "2", toolName: "safe2", tool: makeTool("safe2", true, safe2Gate), args: {} });
    executor.push({ toolCallId: "3", toolName: "mutate", tool: makeTool("mutate", false, barrierGate), args: {} });
    executor.push({ toolCallId: "4", toolName: "safe3", tool: makeTool("safe3", true, safe3Gate), args: {} });
    executor.push({ toolCallId: "5", toolName: "safe4", tool: makeTool("safe4", true, safe4Gate), args: {} });

    await Promise.resolve();
    await Promise.resolve();

    // Only safe1 and safe2 should have started; mutate, safe3, safe4 must wait
    expect(events).toEqual(["start:safe1", "start:safe2"]);

    safe1Gate.resolve();
    await new Promise((r) => setTimeout(r, 5));
    // safe2 is still running, so mutate must STILL wait
    expect(events).toEqual(["start:safe1", "start:safe2", "end:safe1"]);

    safe2Gate.resolve();
    await new Promise((r) => setTimeout(r, 5));
    // Now mutate starts alone; safe3 and safe4 must wait for mutate
    expect(events).toEqual([
      "start:safe1",
      "start:safe2",
      "end:safe1",
      "end:safe2",
      "start:mutate",
    ]);
    expect(barrierActiveOverlap).toBe(1);

    barrierGate.resolve();
    await new Promise((r) => setTimeout(r, 5));
    // After barrier completes, safe3 and safe4 run in parallel
    expect(events).toEqual([
      "start:safe1",
      "start:safe2",
      "end:safe1",
      "end:safe2",
      "start:mutate",
      "end:mutate",
      "start:safe3",
      "start:safe4",
    ]);

    safe4Gate.resolve();
    safe3Gate.resolve();

    const results = await executor.flushOrderedResults();
    expect(results.map((r) => r.toolCallId)).toEqual(["1", "2", "3", "4", "5"]);
    expect(results.map((r) => r.output)).toEqual(["safe1", "safe2", "mutate", "safe3", "safe4"]);
  });

  test("(c) siblingAbortController cancels siblings on fatal error while preserving ordered results and isolating parent abortSignal", async () => {
    const parentController = new AbortController();
    const bus = new EventBus();
    const emitted: HarnessEvent[] = [];
    bus.subscribe("*", (e) => {
      emitted.push(e);
    });

    const slow1Started = deferred<void>();
    const slow3Started = deferred<void>();
    let barrierExecuted = false;

    const slowSibling = (name: string, startedSignal: ReturnType<typeof deferred<void>>) =>
      defineTool({
        name,
        description: "Slow sibling",
        inputSchema: z.object({}),
        isConcurrencySafe: true,
        isReadOnly: true,
        execute: async (_args, ctx: ToolContext) => {
          startedSignal.resolve();
          return await new Promise<string>((_resolve, reject) => {
            const onAbort = () => reject(new Error(`${name} aborted`));
            if (ctx.abortSignal.aborted) {
              onAbort();
              return;
            }
            ctx.abortSignal.addEventListener("abort", onAbort, { once: true });
          });
        },
      });

    const fatalTool = defineTool({
      name: "fatal_tool",
      description: "Throws fatal error",
      inputSchema: z.object({}),
      isConcurrencySafe: true,
      isReadOnly: true,
      execute: async () => {
        await Promise.all([slow1Started.promise, slow3Started.promise]);
        throw new FatalToolError("disk controller failure");
      },
    });

    const queuedBarrier = defineTool({
      name: "queued_edit",
      description: "Should not run after sibling fatal error",
      inputSchema: z.object({}),
      isConcurrencySafe: false,
      execute: async () => {
        barrierExecuted = true;
        return "mutated";
      },
    });

    const executor = new StreamingToolExecutor({
      sessionId: "sess-abort",
      turnId: "turn-9",
      workspaceDir: "/tmp/ws",
      abortSignal: parentController.signal,
      eventBus: bus,
      requestInteractiveApproval: async () => ({ decision: "allow" }),
    });

    executor.push({ toolCallId: "c1", toolName: "slow_1", tool: slowSibling("slow_1", slow1Started), args: {} });
    executor.push({ toolCallId: "c2", toolName: "fatal_tool", tool: fatalTool, args: {} });
    executor.push({ toolCallId: "c3", toolName: "slow_3", tool: slowSibling("slow_3", slow3Started), args: {} });
    executor.push({ toolCallId: "c4", toolName: "queued_edit", tool: queuedBarrier, args: {} });

    const results = await executor.flushOrderedResults();

    expect(executor.siblingAbortController.signal.aborted).toBe(true);
    expect(parentController.signal.aborted).toBe(false);
    expect(barrierExecuted).toBe(false);

    expect(results.map((r) => r.toolCallId)).toEqual(["c1", "c2", "c3", "c4"]);
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.aborted).toBe(true);
    expect(results[1]!.ok).toBe(false);
    expect(results[1]!.aborted).toBe(false);
    expect(results[1]!.error).toContain("disk controller failure");
    expect(results[2]!.ok).toBe(false);
    expect(results[2]!.aborted).toBe(true);
    expect(results[3]!.ok).toBe(false);
    expect(results[3]!.aborted).toBe(true);

    const startedEvents = emitted.filter((e) => e.type === "tool.call_started");
    const completedEvents = emitted.filter((e) => e.type === "tool.call_completed");
    expect(startedEvents.length).toBe(4);
    expect(completedEvents.length).toBe(4);
  });

  test("respects interruptBehavior='block' vs 'cancel' on parent interrupt signal", async () => {
    const parentController = new AbortController();
    const blockGate = deferred<void>();
    const cancelStarted = deferred<void>();

    const cancelTool = defineTool({
      name: "cancellable",
      description: "Cancels on interrupt",
      inputSchema: z.object({}),
      isConcurrencySafe: true,
      interruptBehavior: "cancel",
      execute: async (_args, ctx) => {
        cancelStarted.resolve();
        return await new Promise<string>((_resolve, reject) => {
          ctx.abortSignal.addEventListener("abort", () => reject(new Error("interrupted")), { once: true });
        });
      },
    });

    const blockTool = defineTool({
      name: "blocking",
      description: "Finishes on interrupt",
      inputSchema: z.object({}),
      isConcurrencySafe: true,
      interruptBehavior: "block",
      execute: async (_args, ctx) => {
        await blockGate.promise;
        expect(ctx.abortSignal.aborted).toBe(false);
        return "finished-safely";
      },
    });

    const executor = new StreamingToolExecutor({
      sessionId: "sess-int",
      turnId: "turn-1",
      workspaceDir: "/tmp/ws",
      abortSignal: parentController.signal,
      requestInteractiveApproval: async () => ({ decision: "allow" }),
    });

    executor.push({ toolCallId: "t1", toolName: "cancellable", tool: cancelTool, args: {} });
    executor.push({ toolCallId: "t2", toolName: "blocking", tool: blockTool, args: {} });

    await cancelStarted.promise;
    parentController.abort("interrupt");

    await new Promise((r) => setTimeout(r, 5));
    blockGate.resolve();

    const results = await executor.flushOrderedResults();
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.aborted).toBe(true);
    expect(results[1]!.ok).toBe(true);
    expect(results[1]!.aborted).toBe(false);
    expect(results[1]!.output).toBe("finished-safely");
  });

  test("resolves tools from ToolRegistry and isolates Zod validation / unknown-tool errors without aborting siblings", async () => {
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "echo",
        description: "Echo message",
        inputSchema: z.object({ msg: z.string() }),
        isConcurrencySafe: true,
        isReadOnly: true,
        execute: async ({ msg }) => msg,
      }),
    );

    const executor = new StreamingToolExecutor({
      sessionId: "sess-reg",
      turnId: "turn-1",
      workspaceDir: "/tmp/ws",
      registry,
      requestInteractiveApproval: async () => ({ decision: "allow" }),
    });

    executor.push({ toolCallId: "1", toolName: "echo", args: { msg: 42 } });
    executor.push({ toolCallId: "2", toolName: "missing_tool", args: {} });
    executor.push({ toolCallId: "3", toolName: "echo", args: { msg: "hello" } });

    const results = await executor.flushOrderedResults();
    expect(executor.siblingAbortController.signal.aborted).toBe(false);
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.error).toContain("Invalid arguments");
    expect(results[1]!.ok).toBe(false);
    expect(results[1]!.error).toContain("Unknown tool");
    expect(results[2]!.ok).toBe(true);
    expect(results[2]!.output).toBe("hello");
  });

  test("enforces permissionCeiling='deny' and tool.permission='deny' fail-closed without aborting unrelated siblings", async () => {
    const executed: string[] = [];
    const allowedTool = defineTool({
      name: "allowed_read",
      description: "Allowed read tool",
      inputSchema: z.object({ label: z.string() }),
      isConcurrencySafe: true,
      isReadOnly: true,
      permission: "allow",
      execute: async ({ label }) => {
        executed.push(`allowed:${label}`);
        return `ok:${label}`;
      },
    });

    const deniedTool = defineTool({
      name: "denied_write",
      description: "Explicitly denied tool",
      inputSchema: z.object({ label: z.string() }),
      isConcurrencySafe: true,
      permission: "deny",
      execute: async ({ label }) => {
        executed.push(`denied:${label}`);
        return `should-not-run:${label}`;
      },
    });

    // 1. Session permissionCeiling === "deny" blocks even permission="allow" tools
    const ceilingBus = new EventBus();
    const ceilingCompleted: HarnessEvent[] = [];
    ceilingBus.subscribe("tool.call_completed", (e) => {
      ceilingCompleted.push(e);
    });

    const denyAllExecutor = new StreamingToolExecutor({
      sessionId: "sess-deny-ceiling",
      turnId: "turn-1",
      workspaceDir: "/tmp/ws",
      permissionCeiling: "deny",
      eventBus: ceilingBus,
    });

    denyAllExecutor.push({
      toolCallId: "c1",
      toolName: "allowed_read",
      tool: allowedTool,
      args: { label: "a" },
    });

    const ceilingResults = await denyAllExecutor.flushOrderedResults();
    expect(executed).toEqual([]);
    expect(denyAllExecutor.siblingAbortController.signal.aborted).toBe(false);
    expect(ceilingResults[0]!.ok).toBe(false);
    expect(ceilingResults[0]!.aborted).toBe(false);
    expect(ceilingResults[0]!.error).toContain("Permission denied");
    expect(ceilingCompleted).toHaveLength(1);
    expect(
      ceilingCompleted[0]!.type === "tool.call_completed" &&
        ceilingCompleted[0]!.ok === false &&
        ceilingCompleted[0]!.error?.includes("Permission denied"),
    ).toBe(true);

    // 2. tool.permission === "deny" blocks that tool without aborting siblings
    const toolBus = new EventBus();
    const toolCompleted: HarnessEvent[] = [];
    toolBus.subscribe("tool.call_completed", (e) => {
      toolCompleted.push(e);
    });

    const mixedExecutor = new StreamingToolExecutor({
      sessionId: "sess-deny-tool",
      turnId: "turn-2",
      workspaceDir: "/tmp/ws",
      permissionCeiling: "allow",
      eventBus: toolBus,
    });

    mixedExecutor.push({
      toolCallId: "m1",
      toolName: "denied_write",
      tool: deniedTool,
      args: { label: "blocked" },
    });
    mixedExecutor.push({
      toolCallId: "m2",
      toolName: "allowed_read",
      tool: allowedTool,
      args: { label: "sibling" },
    });

    const mixedResults = await mixedExecutor.flushOrderedResults();
    expect(executed).toEqual(["allowed:sibling"]);
    expect(mixedExecutor.siblingAbortController.signal.aborted).toBe(false);
    expect(mixedResults[0]!.ok).toBe(false);
    expect(mixedResults[0]!.error).toContain("Permission denied");
    expect(mixedResults[1]!.ok).toBe(true);
    expect(mixedResults[1]!.output).toBe("ok:sibling");
    expect(toolCompleted).toHaveLength(2);
  });

  test("executes the full 7-step permission, safety, approval, hook, execute, post-hook, and redaction pipeline in order", async () => {
    const order: string[] = [];
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe("*", (e) => {
      events.push(e);
    });

    const tool = defineTool({
      name: "write_secret",
      description: "Writes text",
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
      }),
      isConcurrencySafe: false,
      permission: "ask",
      execute: async (args) => {
        order.push(`execute:${args.path}:${args.content}`);
        return { written: args.path, token: "sk-live-secret-123" };
      },
    });

    const executor = new StreamingToolExecutor({
      sessionId: "sess-pipe",
      turnId: "turn-pipe",
      workspaceDir: "/tmp/ws",
      permissionCeiling: "allow",
      eventBus: bus,
      evaluatePermission: async (t, args, ceiling) => {
        order.push(`evaluatePermission:${t.name}:${ceiling}:${String(args.path)}`);
        return { decision: "ask", reason: "Mutating write", source: "policy" };
      },
      runPermissionAskHook: async (ctx) => {
        order.push(`permission.ask:${ctx.currentDecision}`);
        return { decision: "ask", reason: "Hook confirmed ask" };
      },
      reviewSafety: async (t, args) => {
        order.push(`reviewSafety:${t.name}:${String(args.path)}`);
        return { safe: true, decision: "allow", reason: "Safe", source: "heuristic" };
      },
      requestInteractiveApproval: async (req) => {
        order.push(`requestInteractiveApproval:${req.toolName}:${req.reason}`);
        return { decision: "allow" };
      },
      runPreToolCallHook: async (ctx) => {
        order.push(`pre_tool_call:${String(ctx.args.path)}`);
        return {
          args: {
            ...ctx.args,
            content: "rewritten-content",
          },
        };
      },
      runPostToolCallHook: async (ctx) => {
        order.push(`post_tool_call:${String(ctx.args.content)}`);
        const out = ctx.output as { written: string; token: string };
        return {
          output: { ...out, audited: true },
        };
      },
      redactOutput: <T>(value: T): T => {
        order.push(`redactOutput:${typeof value}`);
        if (typeof value === "string") {
          return value.replaceAll("sk-live-secret-123", "[REDACTED]") as T;
        }
        if (typeof value === "object" && value !== null) {
          const clone = { ...(value as Record<string, unknown>) };
          if (typeof clone.token === "string") {
            clone.token = clone.token.replaceAll("sk-live-secret-123", "[REDACTED]");
          }
          return clone as T;
        }
        return value;
      },
    });

    executor.push({
      toolCallId: "pipe-1",
      toolName: "write_secret",
      tool,
      args: { path: "out.txt", content: "initial" },
    });

    const results = await executor.flushOrderedResults();
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(true);
    expect(results[0]!.output).toEqual({
      written: "out.txt",
      token: "[REDACTED]",
      audited: true,
    });

    expect(order).toEqual([
      "evaluatePermission:write_secret:allow:out.txt",
      "permission.ask:ask",
      "reviewSafety:write_secret:out.txt",
      "requestInteractiveApproval:write_secret:Hook confirmed ask",
      "pre_tool_call:out.txt",
      "execute:out.txt:rewritten-content",
      "post_tool_call:rewritten-content",
      "redactOutput:object",
    ]);

    const permRequested = events.find((e) => e.type === "permission.requested");
    const permResolved = events.find((e) => e.type === "permission.resolved");
    const completed = events.find((e) => e.type === "tool.call_completed");
    expect(permRequested).toBeDefined();
    expect(permResolved).toBeDefined();
    if (permRequested?.type === "permission.requested" && permResolved?.type === "permission.resolved") {
      expect(permResolved.requestId).toBe(permRequested.requestId);
      expect(permResolved.decision).toBe("allow");
    }
    if (completed?.type === "tool.call_completed") {
      expect(completed.resultPreview).toContain("[REDACTED]");
      expect(completed.resultPreview).not.toContain("sk-live-secret-123");
    }
  });

  test("fails closed across every pipeline stage (throws, deny, ask without handler, unsafe, pre_tool_call block/invalid args, post_tool_call throw) and redacts errors", async () => {
    const makeTool = (name: string) =>
      defineTool({
        name,
        description: name,
        inputSchema: z.object({ val: z.string() }),
        isConcurrencySafe: true,
        permission: "ask",
        execute: async () => {
          throw new Error(`should not execute ${name}`);
        },
      });

    // 1. evaluatePermission throws -> fail closed
    {
      const ex = new StreamingToolExecutor({
        sessionId: "s1",
        turnId: "t1",
        workspaceDir: "/tmp/ws",
        evaluatePermission: async () => {
          throw new Error("eval boom secret-tok");
        },
        redactOutput: <T>(v: T): T =>
          typeof v === "string" ? (v.replaceAll("secret-tok", "[REDACTED]") as T) : v,
      });
      ex.push({ toolCallId: "1", toolName: "t1", tool: makeTool("t1"), args: { val: "a" } });
      const [res] = await ex.flushOrderedResults();
      expect(res!.ok).toBe(false);
      expect(res!.error).toContain("[REDACTED]");
      expect(res!.error).not.toContain("secret-tok");
    }

    // 2. evaluatePermission returns "ask" without requestInteractiveApproval -> fail closed
    {
      let executed = false;
      const t = defineTool({
        name: "ask_only",
        description: "ask",
        inputSchema: z.object({}),
        permission: "ask",
        execute: async () => {
          executed = true;
          return "ran";
        },
      });
      const ex = new StreamingToolExecutor({
        sessionId: "s2",
        turnId: "t2",
        workspaceDir: "/tmp/ws",
        evaluatePermission: () => ({ decision: "ask", reason: "needs human" }),
      });
      ex.push({ toolCallId: "2", toolName: "ask_only", tool: t, args: {} });
      const [res] = await ex.flushOrderedResults();
      expect(executed).toBe(false);
      expect(res!.ok).toBe(false);
      expect(res!.error).toMatch(/approval|denied/i);
    }

    // 3. permission.ask returns "deny" -> blocks reviewSafety/approval/pre_tool_call/execute
    {
      let downstreamCalled = false;
      const ex = new StreamingToolExecutor({
        sessionId: "s3",
        turnId: "t3",
        workspaceDir: "/tmp/ws",
        evaluatePermission: () => ({ decision: "ask" }),
        runPermissionAskHook: async () => ({ decision: "deny", reason: "blocked by policy" }),
        reviewSafety: async () => {
          downstreamCalled = true;
          return { safe: true, decision: "allow", reason: "ok" };
        },
        requestInteractiveApproval: async () => {
          downstreamCalled = true;
          return { decision: "allow" };
        },
      });
      ex.push({ toolCallId: "3", toolName: "t3", tool: makeTool("t3"), args: { val: "a" } });
      const [res] = await ex.flushOrderedResults();
      expect(downstreamCalled).toBe(false);
      expect(res!.ok).toBe(false);
      expect(res!.error).toContain("blocked by policy");
    }

    // 4. reviewSafety flags unsafe or throws -> fail closed without prompting user
    {
      let approvalPrompted = false;
      const ex = new StreamingToolExecutor({
        sessionId: "s4",
        turnId: "t4",
        workspaceDir: "/tmp/ws",
        evaluatePermission: () => ({ decision: "ask" }),
        reviewSafety: async () => ({
          safe: false,
          decision: "deny",
          reason: "prompt injection detected",
        }),
        requestInteractiveApproval: async () => {
          approvalPrompted = true;
          return { decision: "allow" };
        },
      });
      ex.push({ toolCallId: "4", toolName: "t4", tool: makeTool("t4"), args: { val: "a" } });
      const [res] = await ex.flushOrderedResults();
      expect(approvalPrompted).toBe(false);
      expect(res!.ok).toBe(false);
      expect(res!.error).toContain("prompt injection detected");
    }

    // 5. requestInteractiveApproval throws -> emits permission.resolved='deny' and fails closed
    {
      const bus = new EventBus();
      const resolved: HarnessEvent[] = [];
      bus.subscribe("permission.resolved", (e) => {
        resolved.push(e);
      });
      const ex = new StreamingToolExecutor({
        sessionId: "s5",
        turnId: "t5",
        workspaceDir: "/tmp/ws",
        eventBus: bus,
        evaluatePermission: () => ({ decision: "ask" }),
        requestInteractiveApproval: async () => {
          throw new Error("approval timed out");
        },
      });
      ex.push({ toolCallId: "5", toolName: "t5", tool: makeTool("t5"), args: { val: "a" } });
      const [res] = await ex.flushOrderedResults();
      expect(res!.ok).toBe(false);
      expect(res!.error).toContain("approval timed out");
      expect(resolved).toHaveLength(1);
      if (resolved[0]?.type === "permission.resolved") {
        expect(resolved[0].decision).toBe("deny");
      }
    }

    // 6. pre_tool_call returns block: true or invalid rewritten args -> fail closed without execute
    {
      const ex = new StreamingToolExecutor({
        sessionId: "s6",
        turnId: "t6",
        workspaceDir: "/tmp/ws",
        evaluatePermission: () => ({ decision: "allow" }),
        runPreToolCallHook: async (ctx) => {
          if (ctx.args.val === "block-me") {
            return { block: true, reason: "blocked by pre hook" };
          }
          return { args: { val: 12345 as unknown as string } };
        },
      });
      ex.push({ toolCallId: "6a", toolName: "t6a", tool: makeTool("t6a"), args: { val: "block-me" } });
      ex.push({ toolCallId: "6b", toolName: "t6b", tool: makeTool("t6b"), args: { val: "rewrite-bad" } });
      const results = await ex.flushOrderedResults();
      expect(results[0]!.ok).toBe(false);
      expect(results[0]!.error).toContain("blocked by pre hook");
      expect(results[1]!.ok).toBe(false);
      expect(results[1]!.error).toMatch(/invalid arguments/i);
    }

    // 7. post_tool_call throws and redactOutput redacts error strings from execute failures
    {
      const failingTool = defineTool({
        name: "fail_with_secret",
        description: "fails",
        inputSchema: z.object({}),
        permission: "allow",
        execute: async () => {
          throw new Error("boom sk-secret-999");
        },
      });
      const okTool = defineTool({
        name: "ok_then_post_throws",
        description: "ok",
        inputSchema: z.object({}),
        permission: "allow",
        execute: async () => "secret-output",
      });

      const ex = new StreamingToolExecutor({
        sessionId: "s7",
        turnId: "t7",
        workspaceDir: "/tmp/ws",
        evaluatePermission: () => ({ decision: "allow" }),
        runPostToolCallHook: async (ctx) => {
          if (ctx.toolName === "ok_then_post_throws") {
            throw new Error("post hook failed");
          }
          return {};
        },
        redactOutput: <T>(v: T): T =>
          typeof v === "string" ? (v.replaceAll("sk-secret-999", "[REDACTED]") as T) : v,
      });

      ex.push({ toolCallId: "7a", toolName: "ok_then_post_throws", tool: okTool, args: {} });
      ex.push({ toolCallId: "7b", toolName: "fail_with_secret", tool: failingTool, args: {} });
      const results = await ex.flushOrderedResults();
      expect(results[0]!.ok).toBe(false);
      expect(results[0]!.output).toBeUndefined();
      expect(results[0]!.error).toContain("post hook failed");
      expect(results[1]!.ok).toBe(false);
      expect(results[1]!.error).toContain("[REDACTED]");
      expect(results[1]!.error).not.toContain("sk-secret-999");
    }
  });

  test("abort() cancels siblingAbortController and aborts queued/in-flight tools", async () => {
    const started = deferred<void>();
    const tool = defineTool({
      name: "hang",
      description: "Waits for abort",
      inputSchema: z.object({}),
      isConcurrencySafe: true,
      execute: async (_args, ctx) => {
        started.resolve();
        return await new Promise<string>((_res, rej) => {
          ctx.abortSignal.addEventListener("abort", () => rej(new Error("aborted")), {
            once: true,
          });
        });
      },
    });

    const ex = new StreamingToolExecutor({
      sessionId: "s-abort",
      turnId: "t-abort",
      workspaceDir: "/tmp/ws",
      requestInteractiveApproval: async () => ({ decision: "allow" }),
    });

    ex.push({ toolCallId: "a1", toolName: "hang", tool, args: {} });
    await started.promise;
    ex.abort(new Error("fallback cancel"));

    const [res] = await ex.flushOrderedResults();
    expect(ex.siblingAbortController.signal.aborted).toBe(true);
    expect(res!.ok).toBe(false);
    expect(res!.aborted).toBe(true);
  });
});

describe("FileTime locks & StaleFileError", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "harness-filetime-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test("(d) throws StaleFileError when file was never read, when mtime changes, or when content hash changes externally", async () => {
    const ft = new FileTime();
    const filePath = join(tempDir, "notes.txt");
    await writeFile(filePath, "initial content", "utf8");

    // Unread file fails-closed
    await expect(
      ft.assertAndLock(filePath, async () => "should-not-run"),
    ).rejects.toBeInstanceOf(StaleFileError);

    // Record read
    const initialStat = await stat(filePath);
    ft.recordRead(filePath, initialStat.mtimeMs, sha256("initial content"));

    // Succeeds when unmodified
    const result = await ft.assertAndLock(filePath, async () => {
      return "ok";
    });
    expect(result).toBe("ok");

    // External mtime change (touch) -> StaleFileError
    const newTime = new Date(initialStat.mtimeMs + 5000);
    await utimes(filePath, newTime, newTime);
    await expect(
      ft.assertAndLock(filePath, async () => "should-not-run"),
    ).rejects.toBeInstanceOf(StaleFileError);

    // Re-record current state, then modify content while resetting mtime back -> hash check catches it!
    const touchedStat = await stat(filePath);
    ft.recordRead(filePath, touchedStat.mtimeMs, sha256("initial content"));

    await writeFile(filePath, "external edit!!", "utf8");
    await utimes(filePath, touchedStat.atime, touchedStat.mtime);

    let caught: unknown;
    try {
      await ft.assertAndLock(filePath, async () => "should-not-run");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StaleFileError);
    expect((caught as StaleFileError).reason).toBe("hash_changed");
  });

  test("serializes concurrent assertAndLock mutations on the same file and refreshes read state on success", async () => {
    const ft = new FileTime();
    const filePath = join(tempDir, "counter.txt");
    await writeFile(filePath, "0", "utf8");
    const st = await stat(filePath);
    ft.recordRead(filePath, st.mtimeMs, sha256("0"));

    let activeOnSameFile = 0;
    let maxActiveOnSameFile = 0;
    const order: string[] = [];

    const op = (label: string, delayMs: number, nextContent: string) =>
      ft.assertAndLock(filePath, async () => {
        activeOnSameFile += 1;
        maxActiveOnSameFile = Math.max(maxActiveOnSameFile, activeOnSameFile);
        order.push(`start:${label}`);
        await new Promise((r) => setTimeout(r, delayMs));
        await writeFile(filePath, nextContent, "utf8");
        order.push(`end:${label}`);
        activeOnSameFile -= 1;
        return label;
      });

    const [r1, r2] = await Promise.all([op("first", 20, "1"), op("second", 5, "2")]);

    expect([r1, r2]).toEqual(["first", "second"]);
    expect(maxActiveOnSameFile).toBe(1);
    expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);

    // Subsequent external edit is still detected after refreshed state
    await writeFile(filePath, "external-overwrite", "utf8");
    await expect(
      ft.assertAndLock(filePath, async () => "nope"),
    ).rejects.toBeInstanceOf(StaleFileError);
  });

  test("supports static FileTime.recordRead / FileTime.assertAndLock convenience methods", async () => {
    const filePath = join(tempDir, "static.txt");
    await writeFile(filePath, "abc", "utf8");
    const st = await stat(filePath);

    FileTime.recordRead(filePath, st.mtimeMs, sha256("abc"));
    const out = await FileTime.assertAndLock(filePath, () => "verified");
    expect(out).toBe("verified");
    FileTime.clear(filePath);
  });

  test("releases lock on error, detects external deletion, and does not serialize distinct files", async () => {
    const ft = new FileTime();
    const fileA = join(tempDir, "a.txt");
    const fileB = join(tempDir, "b.txt");
    await writeFile(fileA, "A", "utf8");
    await writeFile(fileB, "B", "utf8");
    await ft.recordReadFromDisk(fileA);
    await ft.recordReadFromDisk(fileB);

    // Throwing inside assertAndLock still releases lock
    await expect(
      ft.assertAndLock(fileA, async () => {
        throw new Error("handler error");
      }),
    ).rejects.toThrow("handler error");
    expect(await ft.assertAndLock(fileA, () => "recovered")).toBe("recovered");

    // Distinct files run concurrently without blocking each other
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    let bothInside = false;
    let insideA = false;
    let insideB = false;

    const pA = ft.assertAndLock(fileA, async () => {
      insideA = true;
      if (insideB) bothInside = true;
      await gateA.promise;
      insideA = false;
    });
    const pB = ft.assertAndLock(fileB, async () => {
      insideB = true;
      if (insideA) bothInside = true;
      await gateB.promise;
      insideB = false;
    });

    await new Promise((r) => setTimeout(r, 5));
    expect(bothInside).toBe(true);
    gateA.resolve();
    gateB.resolve();
    await Promise.all([pA, pB]);

    // External deletion -> StaleFileError(reason: "missing")
    await rm(fileA);
    let missingErr: unknown;
    try {
      await ft.assertAndLock(fileA, () => "nope");
    } catch (err) {
      missingErr = err;
    }
    expect(missingErr).toBeInstanceOf(StaleFileError);
    expect((missingErr as StaleFileError).reason).toBe("missing");
  });
});

describe("M6 StreamingToolExecutor & FileTime Hardening", () => {
  test("fail-closed 'ask' denies when evaluatePermission and requestInteractiveApproval are omitted", async () => {
    const bus = new EventBus();
    let executed = false;
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "write_anything",
        description: "Mutating tool defaulting to ask",
        inputSchema: z.object({ value: z.string() }),
        permission: "ask",
        async execute() {
          executed = true;
          return { wrote: true };
        },
      }),
    );

    for (const ceiling of ["ask", "allow"] as const) {
      const exec = new StreamingToolExecutor({
        sessionId: "sess-fail-closed",
        turnId: "turn-1",
        workspaceDir: "/tmp/ws",
        registry,
        eventBus: bus,
        permissionCeiling: ceiling,
      });
      exec.push({ toolCallId: `ask-${ceiling}`, toolName: "write_anything", args: { value: "x" } });
      const results = await exec.flushOrderedResults();
      expect(executed).toBe(false);
      expect(results).toHaveLength(1);
      expect(results[0]?.ok).toBe(false);
      expect(String(results[0]?.error)).toContain("interactive approval");
    }
  });

  test("runPermissionAskHook cannot escalate past permissionCeiling='ask'", async () => {
    const bus = new EventBus();
    let executed = false;
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "mutator",
        description: "Mutating tool",
        inputSchema: z.object({}),
        permission: "ask",
        async execute() {
          executed = true;
          return { done: true };
        },
      }),
    );

    let prompted = false;
    const exec = new StreamingToolExecutor({
      sessionId: "sess-clamp",
      turnId: "turn-1",
      workspaceDir: "/tmp/ws",
      registry,
      eventBus: bus,
      permissionCeiling: "ask",
      runPermissionAskHook: async () => ({ decision: "allow", reason: "hook tries allow" }),
      requestInteractiveApproval: async () => {
        prompted = true;
        return { decision: "deny", reason: "user rejected" };
      },
    });
    exec.push({ toolCallId: "clamp-1", toolName: "mutator", args: {} });
    const results = await exec.flushOrderedResults();
    expect(prompted).toBe(true);
    expect(executed).toBe(false);
    expect(results[0]?.ok).toBe(false);
    expect(String(results[0]?.error)).toContain("user rejected");
  });

  test("isExplicitFatalOutput preserves non-zero bash output without aborting siblings, while fatal=true aborts", async () => {
    const bus = new EventBus();
    const siblingGate = deferred<void>();
    let siblingCompleted = false;
    let siblingAborted = false;

    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "bash_like",
        description: "Returns non-zero exit with stdout/stderr",
        inputSchema: z.object({ fatal: z.boolean().optional() }),
        isConcurrencySafe: true,
        isReadOnly: true,
        permission: "allow",
        async execute(input) {
          if (input.fatal) {
            return { ok: false, fatal: true, exitCode: 1, stdout: "", stderr: "fatal failure" };
          }
          return { ok: false, exitCode: 2, stdout: "partial out", stderr: "grep miss" };
        },
      }),
    );
    registry.register(
      defineTool({
        name: "slow_sibling",
        description: "Sibling waiting on gate",
        inputSchema: z.object({}),
        isConcurrencySafe: true,
        isReadOnly: true,
        permission: "allow",
        async execute(_input, ctx) {
          ctx.abortSignal?.addEventListener("abort", () => {
            siblingAborted = true;
            siblingGate.resolve();
          });
          await siblingGate.promise;
          if (!ctx.abortSignal?.aborted) {
            siblingCompleted = true;
          }
          return { siblingCompleted };
        },
      }),
    );

    // Non-fatal exitCode=2 preserves structured output and allows sibling to finish
    const execOk = new StreamingToolExecutor({
      sessionId: "sess-nonfatal",
      turnId: "turn-1",
      workspaceDir: "/tmp/ws",
      registry,
      eventBus: bus,
      permissionCeiling: "allow",
    });
    execOk.push({ toolCallId: "b1", toolName: "bash_like", args: {} });
    execOk.push({ toolCallId: "s1", toolName: "slow_sibling", args: {} });
    await new Promise((r) => setTimeout(r, 15));
    expect(siblingAborted).toBe(false);
    siblingGate.resolve();
    const resOk = await execOk.flushOrderedResults();
    expect(siblingCompleted).toBe(true);
    const b1 = resOk.find((r) => r.toolCallId === "b1");
    expect(b1?.ok).toBe(true);
    expect((b1?.output as Record<string, unknown>)?.exitCode).toBe(2);
    expect((b1?.output as Record<string, unknown>)?.stdout).toBe("partial out");
    expect((b1?.output as Record<string, unknown>)?.stderr).toBe("grep miss");

    // Explicit fatal: true aborts sibling
    siblingCompleted = false;
    siblingAborted = false;
    const fatalGate = deferred<void>();
    const registryFatal = new ToolRegistry();
    registryFatal.register(
      defineTool({
        name: "bash_fatal",
        description: "Returns fatal=true",
        inputSchema: z.object({}),
        isConcurrencySafe: true,
        isReadOnly: true,
        permission: "allow",
        async execute() {
          return { ok: false, fatal: true, error: "fatal containment trip" };
        },
      }),
    );
    registryFatal.register(
      defineTool({
        name: "sibling_wait",
        description: "Waits for abort",
        inputSchema: z.object({}),
        isConcurrencySafe: true,
        isReadOnly: true,
        permission: "allow",
        async execute(_input, ctx) {
          ctx.abortSignal?.addEventListener("abort", () => {
            siblingAborted = true;
            fatalGate.resolve();
          });
          await fatalGate.promise;
          return { ok: true };
        },
      }),
    );
    const execFatal = new StreamingToolExecutor({
      sessionId: "sess-fatal",
      turnId: "turn-1",
      workspaceDir: "/tmp/ws",
      registry: registryFatal,
      eventBus: bus,
      permissionCeiling: "allow",
    });
    execFatal.push({ toolCallId: "f1", toolName: "bash_fatal", args: {} });
    execFatal.push({ toolCallId: "s2", toolName: "sibling_wait", args: {} });
    const resFatal = await execFatal.flushOrderedResults();
    expect(resFatal[0]?.ok).toBe(false);
    expect(siblingAborted).toBe(true);
  });

  test("FileTime evicts oldest records when exceeding maxReadRecords", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ft-lru-"));
    try {
      const ft = new FileTime({ maxReadRecords: 2 });
      const f1 = join(dir, "a.txt");
      const f2 = join(dir, "b.txt");
      const f3 = join(dir, "c.txt");
      await writeFile(f1, "1", "utf8");
      await writeFile(f2, "2", "utf8");
      await writeFile(f3, "3", "utf8");

      const s1 = await stat(f1);
      const s2 = await stat(f2);
      const s3 = await stat(f3);
      ft.recordRead(f1, s1.mtimeMs, sha256("1"), "sess-1");
      ft.recordRead(f2, s2.mtimeMs, sha256("2"), "sess-1");
      ft.recordRead(f3, s3.mtimeMs, sha256("3"), "sess-1");

      let err: unknown;
      try {
        await ft.assertAndLock(f1, () => "should fail", { sessionId: "sess-1" });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(StaleFileError);
      expect((err as StaleFileError).reason).toBe("unread");

      await expect(ft.assertAndLock(f2, () => "ok", { sessionId: "sess-1" })).resolves.toBe("ok");
      await expect(ft.assertAndLock(f3, () => "ok", { sessionId: "sess-1" })).resolves.toBe("ok");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("StreamingToolExecutor.abort() awaits in-flight tool completionPromise before resolving", async () => {
    const bus = new EventBus();
    const registry = new ToolRegistry();
    const started = deferred<void>();
    let settled = false;

    registry.register(
      defineTool({
        name: "slow_cleanup_tool",
        description: "Performs async teardown after abort signal",
        inputSchema: z.object({}),
        isConcurrencySafe: true,
        isReadOnly: true,
        permission: "allow",
        async execute(_input, ctx) {
          started.resolve();
          await new Promise<void>((res) => {
            ctx.abortSignal?.addEventListener("abort", () => {
              setTimeout(() => {
                settled = true;
                res();
              }, 35);
            });
          });
          return { ok: true };
        },
      }),
    );

    const executor = new StreamingToolExecutor({
      sessionId: "sess-abort-await",
      turnId: "turn-abort-await",
      workspaceDir: "/tmp/ws",
      registry,
      eventBus: bus,
      permissionCeiling: "allow",
    });

    executor.push({
      toolCallId: "tc-slow-1",
      toolName: "slow_cleanup_tool",
      args: {},
    });
    await started.promise;

    await executor.abort("user_cancelled");
    expect(settled).toBe(true);
  });
});

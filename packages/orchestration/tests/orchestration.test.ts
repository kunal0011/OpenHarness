import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  AgentEngine,
  EventBus,
  LaneScheduler,
  type HarnessEvent,
} from "@harness/core";
import { PermissionEngine } from "@harness/sandbox";
import {
  StreamingToolExecutor,
  ToolRegistry,
  defineTool,
} from "@harness/tools";
import {
  CoordinatorMode,
  FORK_PLACEHOLDER_RESULT,
  ForkAgent,
  RecursiveForkError,
  StepBudget,
  StepBudgetExceededError,
  SubagentConcurrencyError,
  SubagentDepthError,
  SubagentOrchestrator,
  WorktreeManager,
  buildForkedMessages,
  forkSubagent,
  formatTaskNotification,
  isInForkChild,
  parseTaskNotification,
  spawnSubagent,
} from "../src/index";

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function usageV3(input = 10, output = 5) {
  return {
    inputTokens: {
      total: input,
      noCache: input,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: {
      total: output,
      text: output,
      reasoning: 0,
    },
  };
}

function makeTextStream(text: string, delayMs = 0) {
  return new ReadableStream({
    async start(controller) {
      if (delayMs > 0) {
        await Bun.sleep(delayMs);
      }
      controller.enqueue({ type: "text-start", id: "t1" });
      controller.enqueue({ type: "text-delta", id: "t1", delta: text });
      controller.enqueue({ type: "text-end", id: "t1" });
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: usageV3(),
      });
      controller.close();
    },
  });
}

function makeMockModel(
  handler: (
    prompt: unknown[],
    callIndex: number,
  ) => string | { text: string; delayMs?: number },
): MockLanguageModelV3 {
  let callIndex = 0;
  return new MockLanguageModelV3({
    doStream: async (options) => {
      const idx = callIndex++;
      const res = handler(options.prompt as unknown[], idx);
      const { text, delayMs } =
        typeof res === "string" ? { text: res, delayMs: 0 } : res;
      return {
        stream: makeTextStream(text, delayMs),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });
}

function buildSanitizedGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_COMMON_DIR;
  return env;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: buildSanitizedGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${exitCode}): ${stderr}`);
  }
  return stdout.trim();
}

async function createTempGitRepo(prefix: string): Promise<string> {
  const dir = createTempDir(prefix);
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Harness Test"]);
  await runGit(dir, ["config", "user.email", "test@harness.local"]);
  writeFileSync(join(dir, "README.md"), "# Harness Test Repo\n");
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "--no-gpg-sign", "-m", "initial commit"]);
  return dir;
}

describe("SubagentOrchestrator", () => {
  test("(a) isolated subagent executes synchronously and returns a structured summary", async () => {
    const eventBus = new EventBus();
    const events: HarnessEvent[] = [];
    eventBus.subscribe("*", (e) => {
      events.push(e);
    });

    const model = makeMockModel(() => "Analyzed auth module: 0 critical issues found.");
    const engine = new AgentEngine({ model, eventBus });

    const result = await spawnSubagent(engine, {
      parentSessionId: "parent-sess-1",
      role: "security-auditor",
      prompt: "Audit src/auth.ts for token leaks.",
      parentPermissionCeiling: "allow",
      permissionCeiling: "ask",
      eventBus,
    });

    expect(result.ok).toBe(true);
    expect(result.parentSessionId).toBe("parent-sess-1");
    expect(result.childSessionId).not.toBe("parent-sess-1");
    expect(result.role).toBe("security-auditor");
    expect(result.depth).toBe(1);
    expect(result.permissionCeiling).toBe("ask");
    expect(result.summary).toContain("Analyzed auth module");
    expect(result.text).toContain("0 critical issues found");
    expect(result.steps).toBe(1);
    expect(events.some((e) => e.type === "subagent.spawned")).toBe(true);
    expect(events.some((e) => e.type === "subagent.completed" && e.ok)).toBe(true);
  });

  test("(b) async spawn delivers <task-notification> back to parent session and supports collect, steer, cancel, list", async () => {
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ maxGlobalConcurrent: 4 });
    const notifications: Array<{ parentSessionId: string; message: string }> = [];

    const model = makeMockModel((_prompt, idx) => ({
      text: `Background task #${idx + 1} completed cleanly.`,
      delayMs: 30,
    }));
    const engine = new AgentEngine({ model, eventBus, laneScheduler });

    const orchestrator = new SubagentOrchestrator({
      engine,
      eventBus,
      laneScheduler,
      maxDepth: 3,
      maxConcurrentChildren: 4,
      onTaskNotification: (parentSessionId, message) => {
        notifications.push({ parentSessionId, message });
      },
    });

    try {
      const handle = orchestrator.spawn({
        parentSessionId: "parent-async",
        role: "doc-writer",
        prompt: "Draft API changelog",
      });

      expect(handle.status).toBe("running");
      expect(orchestrator.list({ parentSessionId: "parent-async" })).toHaveLength(1);

      // Steer the running child
      const steered = await orchestrator.steer(
        handle.taskId,
        "Include migration notes for v2.",
      );
      expect(steered).toBe(true);

      // Collect result
      const result = await orchestrator.collect(handle.taskId);
      expect(result.ok).toBe(true);
      expect(result.summary).toContain("Background task");

      // Verify <task-notification> delivery and round-trip parsing
      expect(notifications).toHaveLength(1);
      const delivered = notifications[0]!;
      expect(delivered.parentSessionId).toBe("parent-async");
      expect(delivered.message).toContain("<task-notification");
      expect(delivered.message).toContain(`task-id="${handle.taskId}"`);
      expect(delivered.message).toContain('status="completed"');

      const parsed = parseTaskNotification(delivered.message);
      expect(parsed).not.toBeNull();
      expect(parsed!.taskId).toBe(handle.taskId);
      expect(parsed!.role).toBe("doc-writer");
      expect(parsed!.status).toBe("completed");
      expect(parsed!.summary).toContain("Background task");

      // Verify cancel lifecycle on a slower child
      const slowModel = makeMockModel(() => ({
        text: "Should be cancelled",
        delayMs: 500,
      }));
      const slowEngine = new AgentEngine({ model: slowModel, eventBus });
      const cancelOrch = new SubagentOrchestrator({
        engine: slowEngine,
        eventBus,
      });
      const slowHandle = cancelOrch.spawn({
        parentSessionId: "parent-cancel",
        role: "slow-worker",
        prompt: "Take a long time",
      });

      const cancelled = cancelOrch.cancel(slowHandle.taskId, "user aborted");
      expect(cancelled).toBe(true);
      const cancelResult = await cancelOrch.collect(slowHandle.taskId);
      expect(cancelResult.ok).toBe(false);
      expect(cancelResult.status).toBe("cancelled");
      expect(formatTaskNotification(cancelResult)).toContain('status="cancelled"');
    } finally {
      laneScheduler.dispose();
    }
  });

  test("(e) enforces non-escalating permission ceiling, maxDepth, maxConcurrentChildren, and shared step budget", async () => {
    const eventBus = new EventBus();
    const observedCeilings: string[] = [];
    const completedToolEvents: Array<{ ok: boolean; error?: string }> = [];
    eventBus.subscribe("tool.call_completed", (e) => {
      completedToolEvents.push({ ok: e.ok, error: e.error });
    });
    const registry = new ToolRegistry();
    const permissionEngine = new PermissionEngine({
      rules: [{ tool: "dangerous_exec", decision: "allow" }],
    });

    registry.register(
      defineTool({
        name: "dangerous_exec",
        description: "Privileged tool",
        inputSchema: z.object({ cmd: z.string() }),
        permission: "ask",
        execute: async (_input, ctx) => {
          observedCeilings.push(ctx.permissionCeiling);
          const decision = permissionEngine.evaluate(
            { name: "dangerous_exec", permission: "ask" },
            {},
            ctx.permissionCeiling,
          );
          return { decision, ceiling: ctx.permissionCeiling };
        },
      }),
    );

    let stepCall = 0;
    const toolCallingModel = new MockLanguageModelV3({
      doStream: async () => {
        stepCall += 1;
        if (stepCall === 1) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: "tc-perm-1",
                  toolName: "dangerous_exec",
                  input: JSON.stringify({ cmd: "rm -rf /tmp/x" }),
                });
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: usageV3(),
                });
                controller.close();
              },
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: makeTextStream("Done after tool check"),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const engine = new AgentEngine({
      model: toolCallingModel,
      eventBus,
      toolRegistry: registry,
      createToolExecutor: (opts) =>
        new StreamingToolExecutor({
          ...opts,
          registry,
        }),
    });

    const stepBudget = new StepBudget(3);
    const orchestrator = new SubagentOrchestrator({
      engine,
      eventBus,
      permissionEngine,
      maxDepth: 2,
      maxConcurrentChildren: 1,
      stepBudget,
    });

    // Child requests "allow" while parent only has "deny" -> MUST clamp to "deny"
    const clampedResult = await orchestrator.spawnSubagent({
      parentSessionId: "parent-ceil",
      role: "untrusted-child",
      prompt: "Run privileged tool",
      parentPermissionCeiling: "deny",
      permissionCeiling: "allow",
      parentDepth: 0,
    });

    expect(clampedResult.permissionCeiling).toBe("deny");
    // Clamped "deny" ceiling must block tool execution fail-closed
    expect(observedCeilings).toEqual([]);
    expect(completedToolEvents).toHaveLength(1);
    expect(completedToolEvents[0]!.ok).toBe(false);
    expect(completedToolEvents[0]!.error).toContain("Permission denied");
    // Also verify orchestrator's permission evaluation helper never escalates
    expect(
      orchestrator.evaluateToolPermission(
        clampedResult.taskId,
        { name: "dangerous_exec", permission: "allow" },
        {},
      ),
    ).toBe("deny");

    // Step budget: 2 steps consumed (tool call + final text), 1 remaining
    expect(stepBudget.used).toBe(2);
    expect(stepBudget.remaining).toBe(1);

    // maxDepth enforcement: parentDepth=2 -> child depth=3 > maxDepth(2) -> throws SubagentDepthError
    await expect(
      orchestrator.spawnSubagent({
        parentSessionId: "deep-parent",
        role: "too-deep",
        prompt: "Should fail depth check",
        parentDepth: 2,
      }),
    ).rejects.toBeInstanceOf(SubagentDepthError);

    // maxConcurrentChildren enforcement (limit = 1)
    const slowEngine = new AgentEngine({
      model: makeMockModel(() => ({ text: "slow", delayMs: 80 })),
      eventBus,
    });
    const concOrch = new SubagentOrchestrator({
      engine: slowEngine,
      maxConcurrentChildren: 1,
    });
    const first = concOrch.spawn({
      parentSessionId: "conc-parent",
      role: "worker-1",
      prompt: "Work 1",
    });
    expect(() =>
      concOrch.spawn({
        parentSessionId: "conc-parent",
        role: "worker-2",
        prompt: "Work 2",
      }),
    ).toThrow(SubagentConcurrencyError);
    await concOrch.collect(first.taskId);

    // Exhaust remaining step budget (1 step left) then verify next spawn rejects
    const fastEngine = new AgentEngine({
      model: makeMockModel(() => "1 step"),
    });
    const budgetOrch = new SubagentOrchestrator({
      engine: fastEngine,
      stepBudget,
    });
    await budgetOrch.spawnSubagent({
      parentSessionId: "budget-parent",
      role: "last-step",
      prompt: "Consume final step",
    });
    expect(stepBudget.remaining).toBe(0);
    await expect(
      budgetOrch.spawnSubagent({
        parentSessionId: "budget-parent",
        role: "over-budget",
        prompt: "Should fail budget",
      }),
    ).rejects.toBeInstanceOf(StepBudgetExceededError);
  });
});

describe("ForkAgent", () => {
  test("(c) buildForkedMessages and forkSubagent preserve exact parent message prefix with FORK_PLACEHOLDER_RESULT and block recursive forks", async () => {
    const parentMessages: ModelMessage[] = [
      { role: "user", content: "Inspect the repository layout." },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me list files and spawn a fork." },
          {
            type: "tool-call",
            toolCallId: "tc-fork-1",
            toolName: "fork_agent",
            input: { prompt: "Check tests" },
          },
        ],
      },
    ];

    const forked = buildForkedMessages(
      parentMessages,
      "Inspect all test files and summarize coverage.",
    );

    // Exact prefix preservation for KV-cache stability
    expect(forked.slice(0, parentMessages.length)).toEqual(parentMessages);
    expect(JSON.stringify(forked.slice(0, parentMessages.length))).toBe(
      JSON.stringify(parentMessages),
    );

    // Placeholder tool-result appended for unresolved tool call
    const toolMsg = forked[parentMessages.length];
    expect(toolMsg?.role).toBe("tool");
    const toolContent = toolMsg?.content as Array<{
      type: string;
      toolCallId: string;
      toolName: string;
      output: { type: string; value: string };
    }>;
    expect(toolContent).toHaveLength(1);
    expect(toolContent[0]!.toolCallId).toBe("tc-fork-1");
    expect(toolContent[0]!.output.value).toBe(FORK_PLACEHOLDER_RESULT);

    // Final user message carries fork prompt and fork-child marker
    const lastMsg = forked[forked.length - 1];
    expect(lastMsg?.role).toBe("user");
    expect(String(lastMsg?.content)).toContain(
      "Inspect all test files and summarize coverage.",
    );
    expect(isInForkChild(forked)).toBe(true);
    expect(isInForkChild(parentMessages)).toBe(false);

    // Verify forkSubagent executes with exact prefix sent to the model
    let capturedPrompt: unknown[] = [];
    const model = makeMockModel((prompt) => {
      capturedPrompt = prompt;
      return "Test coverage summary: 42 specs passing.";
    });
    const engine = new AgentEngine({ model });

    const forkResult = await forkSubagent({
      engine,
      parentSessionId: "parent-fork-sess",
      parentMessages,
      forkPrompt: "Inspect all test files and summarize coverage.",
      parentPermissionCeiling: "ask",
      permissionCeiling: "allow", // must clamp to "ask"
    });

    expect(forkResult.ok).toBe(true);
    expect(forkResult.isForkChild).toBe(true);
    expect(forkResult.permissionCeiling).toBe("ask");
    expect(forkResult.text).toContain("42 specs passing");
    // Prompt sent to model includes parent prefix + placeholder + fork user message
    expect(capturedPrompt.length).toBeGreaterThanOrEqual(parentMessages.length + 2);

    // Recursive sub-fork MUST be rejected
    const forkAgent = new ForkAgent({ engine });
    await expect(
      forkAgent.fork({
        parentSessionId: forkResult.childSessionId,
        parentMessages: forkResult.messages,
        forkPrompt: "Attempt recursive fork",
      }),
    ).rejects.toBeInstanceOf(RecursiveForkError);
  });
});

describe("WorktreeManager", () => {
  test("(d) isolates parallel file edits across two workers without conflict and merges cleanly", async () => {
    const repoDir = await createTempGitRepo("harness-wt-repo-");
    const manager = new WorktreeManager({ repoDir });

    try {
      const [wtA, wtB] = await Promise.all([
        manager.create({ name: "worker-a" }),
        manager.create({ name: "worker-b" }),
      ]);

      expect(wtA.path).not.toBe(wtB.path);
      expect(wtA.path).not.toBe(repoDir);
      expect(existsSync(wtA.path)).toBe(true);
      expect(existsSync(wtB.path)).toBe(true);

      // Parallel writes in isolated worktrees
      await Promise.all([
        Bun.write(join(wtA.path, "feature-a.ts"), "export const a = 1;\n"),
        Bun.write(join(wtB.path, "feature-b.ts"), "export const b = 2;\n"),
      ]);

      // Neither worktree sees the other's uncommitted file
      expect(existsSync(join(wtA.path, "feature-b.ts"))).toBe(false);
      expect(existsSync(join(wtB.path, "feature-a.ts"))).toBe(false);

      // Merge both back into main repo cleanly
      const mergeA = await manager.merge(wtA, { commitMessage: "feat: add feature A" });
      const mergeB = await manager.merge(wtB, { commitMessage: "feat: add feature B" });

      expect(mergeA.ok).toBe(true);
      expect(mergeA.merged).toBe(true);
      expect(mergeA.conflict).toBe(false);
      expect(mergeB.ok).toBe(true);
      expect(mergeB.merged).toBe(true);
      expect(mergeB.conflict).toBe(false);

      expect(readFileSync(join(repoDir, "feature-a.ts"), "utf8")).toBe(
        "export const a = 1;\n",
      );
      expect(readFileSync(join(repoDir, "feature-b.ts"), "utf8")).toBe(
        "export const b = 2;\n",
      );

      // Test conflict handling: both edit README.md differently
      const wtC1 = await manager.create({ name: "conflict-1" });
      const wtC2 = await manager.create({ name: "conflict-2" });
      writeFileSync(join(wtC1.path, "README.md"), "# Version from C1\n");
      writeFileSync(join(wtC2.path, "README.md"), "# Version from C2\n");

      const mergeC1 = await manager.merge(wtC1);
      expect(mergeC1.ok).toBe(true);

      const mergeC2 = await manager.merge(wtC2);
      expect(mergeC2.ok).toBe(false);
      expect(mergeC2.conflict).toBe(true);

      // Main repo must remain clean (merge was aborted cleanly)
      const status = await runGit(repoDir, ["status", "--porcelain"]);
      expect(status).toBe("");
    } finally {
      await manager.cleanupAll();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe("CoordinatorMode", () => {
  test("orchestrates parallel mutating workers in isolated worktrees and synthesizes results", async () => {
    const repoDir = await createTempGitRepo("harness-coord-repo-");
    const worktreeManager = new WorktreeManager({ repoDir });
    const eventBus = new EventBus();
    const registry = new ToolRegistry();

    registry.register(
      defineTool({
        name: "write_file",
        description: "Write a file relative to workspaceDir",
        inputSchema: z.object({
          path: z.string(),
          content: z.string(),
        }),
        permission: "allow",
        execute: async (input, ctx) => {
          writeFileSync(join(ctx.workspaceDir, input.path), input.content);
          return { written: input.path, workspaceDir: ctx.workspaceDir };
        },
      }),
    );

    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        const promptText = JSON.stringify(options.prompt);
        const alreadyCalledTool = promptText.includes('"role":"tool"');

        if (!alreadyCalledTool && promptText.includes("Create module alpha")) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: "tc-alpha",
                  toolName: "write_file",
                  input: JSON.stringify({
                    path: "alpha.ts",
                    content: "export const alpha = 'ok';\n",
                  }),
                });
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: usageV3(),
                });
                controller.close();
              },
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }

        if (!alreadyCalledTool && promptText.includes("Create module beta")) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: "tc-beta",
                  toolName: "write_file",
                  input: JSON.stringify({
                    path: "beta.ts",
                    content: "export const beta = 'ok';\n",
                  }),
                });
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: usageV3(),
                });
                controller.close();
              },
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }

        if (promptText.includes("Synthesize the worker outcomes")) {
          return {
            stream: makeTextStream("Synthesis complete: alpha.ts and beta.ts merged."),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }

        return {
          stream: makeTextStream("Worker finished file creation."),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const engine = new AgentEngine({
      model,
      eventBus,
      workspaceDir: repoDir,
      toolRegistry: registry,
      createToolExecutor: (opts) =>
        new StreamingToolExecutor({
          ...opts,
          registry,
        }),
    });

    const orchestrator = new SubagentOrchestrator({
      engine,
      eventBus,
      maxConcurrentChildren: 4,
    });

    const coordinator = new CoordinatorMode({
      orchestrator,
      worktreeManager,
      engine,
      eventBus,
    });

    try {
      const outcome = await coordinator.run({
        parentSessionId: "coord-sess-1",
        goal: "Implement alpha and beta modules in parallel",
        parentPermissionCeiling: "allow",
        synthesize: true,
        workers: [
          {
            id: "w-alpha",
            role: "alpha-implementer",
            prompt: "Create module alpha",
            mutating: true,
          },
          {
            id: "w-beta",
            role: "beta-implementer",
            prompt: "Create module beta",
            mutating: true,
          },
        ],
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.workers).toHaveLength(2);
      expect(outcome.mergeConflicts).toEqual([]);
      expect(outcome.synthesis).toContain("Synthesis complete");
      expect(readFileSync(join(repoDir, "alpha.ts"), "utf8")).toBe(
        "export const alpha = 'ok';\n",
      );
      expect(readFileSync(join(repoDir, "beta.ts"), "utf8")).toBe(
        "export const beta = 'ok';\n",
      );
      // All temporary worktrees should be cleaned up automatically
      expect(worktreeManager.getTracked()).toHaveLength(0);
    } finally {
      await worktreeManager.cleanupAll();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("StepBudget reserves slices atomically to prevent concurrent over-commit and releases unused steps", async () => {
    const budget = new StepBudget(3);
    const engine = new AgentEngine({
      model: makeMockModel((_p, idx) => ({
        text: `child-${idx + 1} done`,
        delayMs: 40,
      })),
    });

    const orchestrator = new SubagentOrchestrator({
      engine,
      maxConcurrentChildren: 4,
      stepBudget: budget,
    });

    // Child 1 reserves 2 of 3 steps -> remaining = 1
    const h1 = orchestrator.spawn({
      parentSessionId: "conc-budget-parent",
      role: "w1",
      prompt: "task 1",
      maxSteps: 2,
    });
    expect(budget.reserved).toBe(2);
    expect(budget.remaining).toBe(1);

    // Child 2 asks for 2 steps -> capped to remaining 1 -> remaining = 0
    const h2 = orchestrator.spawn({
      parentSessionId: "conc-budget-parent",
      role: "w2",
      prompt: "task 2",
      maxSteps: 2,
    });
    expect(budget.reserved).toBe(3);
    expect(budget.remaining).toBe(0);

    // Concurrent child 3 MUST fail immediately instead of over-committing
    expect(() =>
      orchestrator.spawn({
        parentSessionId: "conc-budget-parent",
        role: "w3",
        prompt: "task 3",
        maxSteps: 1,
      }),
    ).toThrow(StepBudgetExceededError);

    // After h1 & h2 finish (1 step each = 2 used), 1 unused reserved step is released
    const [r1, r2] = await Promise.all([h1.done, h2.done]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(budget.used).toBe(2);
    expect(budget.reserved).toBe(0);
    expect(budget.remaining).toBe(1);

    // Released step can now be consumed by a subsequent child
    const r3 = await orchestrator.spawnSubagent({
      parentSessionId: "conc-budget-parent",
      role: "w3-retry",
      prompt: "task 3",
      maxSteps: 1,
    });
    expect(r3.ok).toBe(true);
    expect(budget.used).toBe(3);
    expect(budget.remaining).toBe(0);
  });

  test("CoordinatorMode cancels and awaits already-spawned workers before cleaning up worktrees on partial-spawn failure", async () => {
    const repoDir = await createTempGitRepo("harness-coord-partial-");
    const worktreeManager = new WorktreeManager({ repoDir });
    const eventBus = new EventBus();
    const events: string[] = [];

    const originalRemove = worktreeManager.remove.bind(worktreeManager);
    worktreeManager.remove = async (wt, opts) => {
      events.push("worktree.remove");
      return originalRemove(wt, opts);
    };

    const engine = new AgentEngine({
      model: makeMockModel(() => ({ text: "slow worker", delayMs: 500 })),
      eventBus,
    });

    eventBus.subscribe("subagent.completed", () => {
      events.push("subagent.completed");
    });

    const orchestrator = new SubagentOrchestrator({
      engine,
      eventBus,
      maxConcurrentChildren: 1, // second worker spawn will throw SubagentConcurrencyError
    });

    const coordinator = new CoordinatorMode({
      orchestrator,
      worktreeManager,
      eventBus,
    });

    try {
      await expect(
        coordinator.run({
          parentSessionId: "coord-partial-sess",
          goal: "Trigger partial spawn failure",
          workers: [
            { id: "w1", role: "first", prompt: "First work", mutating: true },
            { id: "w2", role: "second", prompt: "Second work", mutating: true },
          ],
        }),
      ).rejects.toBeInstanceOf(SubagentConcurrencyError);

      // First worker must have been cancelled & settled BEFORE any worktree removal
      const completedIdx = events.indexOf("subagent.completed");
      const firstRemoveIdx = events.indexOf("worktree.remove");
      expect(completedIdx).toBeGreaterThanOrEqual(0);
      expect(firstRemoveIdx).toBeGreaterThan(completedIdx);

      const tasks = orchestrator.list({ parentSessionId: "coord-partial-sess" });
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.status).toBe("cancelled");
      expect(worktreeManager.getTracked()).toHaveLength(0);
    } finally {
      await worktreeManager.cleanupAll();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("CoordinatorMode reports ok: false on non-conflict git merge failures", async () => {
    const repoDir = await createTempGitRepo("harness-coord-dirty-");
    const worktreeManager = new WorktreeManager({ repoDir });
    const registry = new ToolRegistry();

    registry.register(
      defineTool({
        name: "edit_readme",
        description: "Modifies README.md in workspaceDir",
        inputSchema: z.object({ content: z.string() }),
        permission: "allow",
        execute: async (input, ctx) => {
          writeFileSync(join(ctx.workspaceDir, "README.md"), input.content);
          return { ok: true };
        },
      }),
    );

    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        const promptText = JSON.stringify(options.prompt);
        if (!promptText.includes('"role":"tool"')) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: "tc-readme",
                  toolName: "edit_readme",
                  input: JSON.stringify({ content: "# Worker README update\n" }),
                });
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: usageV3(),
                });
                controller.close();
              },
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: makeTextStream("Updated README.md"),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const engine = new AgentEngine({
      model,
      workspaceDir: repoDir,
      toolRegistry: registry,
      createToolExecutor: (opts) =>
        new StreamingToolExecutor({ ...opts, registry }),
    });

    const orchestrator = new SubagentOrchestrator({ engine });
    const coordinator = new CoordinatorMode({ orchestrator, worktreeManager });

    try {
      // Dirty README.md in main repo so git merge fails with non-conflict overwrite error
      writeFileSync(join(repoDir, "README.md"), "# Uncommitted dirty local edit\n");

      const outcome = await coordinator.run({
        parentSessionId: "coord-dirty-sess",
        goal: "Update README in dirty repo",
        parentPermissionCeiling: "allow",
        workers: [
          {
            id: "w-readme",
            role: "docs",
            prompt: "Update README.md",
            mutating: true,
          },
        ],
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.mergeConflicts).toEqual([]);
      expect(outcome.workers[0]!.worktree?.merged).toBe(false);
      expect(outcome.workers[0]!.worktree?.conflict).toBe(false);
      expect(outcome.workers[0]!.worktree?.mergeError).toBeTruthy();
      expect(worktreeManager.getTracked()).toHaveLength(0);
    } finally {
      await worktreeManager.cleanupAll();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

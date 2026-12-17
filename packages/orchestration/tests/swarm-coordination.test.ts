import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { AgentEngine, EventBus } from "@harness/core";
import { StreamingToolExecutor, ToolRegistry, defineTool } from "@harness/tools";
import {
  CoordinatorMode,
  CyclicDependencyError,
  SharedTaskGraph,
  SubagentOrchestrator,
  SwarmMailbox,
  TaskDependencyError,
} from "../src/index";

function usageV3() {
  return {
    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
}

function makeTextStream(text: string) {
  return new ReadableStream({
    start(controller) {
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

describe("SwarmMailbox, SharedTaskGraph, and CoordinatorMode coordination", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  test("SwarmMailbox supports atomic sendMessage, readUnread, acknowledge, and concurrent writes", async () => {
    const dir = makeTempDir("harness-mailbox-");
    const mailbox = new SwarmMailbox({ dir });

    // Parallel sends must serialize cleanly via async mutex without data loss
    const sent = await Promise.all([
      mailbox.sendMessage("coordinator", "worker-1", "task-a", { step: 1 }),
      mailbox.sendMessage("coordinator", "worker-1", "task-b", { step: 2 }),
      mailbox.sendMessage("worker-2", "worker-1", "handoff", "ready"),
    ]);
    expect(sent).toHaveLength(3);

    const unread = await mailbox.readUnread("worker-1");
    expect(unread).toHaveLength(3);
    expect(unread.map((m) => m.subject).sort()).toEqual([
      "handoff",
      "task-a",
      "task-b",
    ]);

    // Acknowledge first two messages
    const ackedCount = await mailbox.acknowledge("worker-1", [
      unread[0]!.id,
      unread[1]!.id,
    ]);
    expect(ackedCount).toBe(2);

    const remainingUnread = await mailbox.readUnread("worker-1");
    expect(remainingUnread).toHaveLength(1);
    expect(remainingUnread[0]!.id).toBe(unread[2]!.id);

    // Reload from same directory verifies persistence
    const reloaded = new SwarmMailbox({ dir });
    expect(await reloaded.readUnread("worker-1")).toHaveLength(1);
  });

  test("SharedTaskGraph enforces DFS cycle detection and dependency gating", async () => {
    const dir = makeTempDir("harness-dag-");
    const filePath = join(dir, "tasks.json");
    const graph = new SharedTaskGraph({ filePath });

    await graph.addTask({ id: "t1", title: "Design API" });
    await graph.addTask({
      id: "t2",
      title: "Implement API",
      dependsOn: ["t1"],
    });
    await graph.addTask({
      id: "t3",
      title: "Write tests",
      dependsOn: ["t2"],
    });

    // Self-dependency cycle rejected
    await expect(
      graph.addTask({ id: "t-self", title: "Self", dependsOn: ["t-self"] }),
    ).rejects.toBeInstanceOf(CyclicDependencyError);

    // Missing dependsOn ID rejected fail-closed with TaskDependencyError
    await expect(
      graph.addTask({ id: "bad-dep", title: "Bad Dep", dependsOn: ["missing-id"] }),
    ).rejects.toBeInstanceOf(TaskDependencyError);

    // Cycle across existing nodes rejected via addTasks batch
    await expect(
      graph.addTasks([
        { id: "c1", title: "Cycle 1", dependsOn: ["c3"] },
        { id: "c2", title: "Cycle 2", dependsOn: ["c1"] },
        { id: "c3", title: "Cycle 3", dependsOn: ["c2"] },
      ]),
    ).rejects.toBeInstanceOf(CyclicDependencyError);

    // Ready tasks before t1 completes: only t1
    const ready0 = await graph.getReadyTasks();
    expect(ready0.map((t) => t.id)).toEqual(["t1"]);

    // Claiming t2 before t1 is completed MUST reject
    await expect(graph.claimTask("t2", "worker-2")).rejects.toBeInstanceOf(
      TaskDependencyError,
    );

    // Claim and complete t1
    const claimed1 = await graph.claimTask("t1", "worker-1");
    expect(claimed1.status).toBe("in_progress");
    expect(claimed1.assigneeWorkerId).toBe("worker-1");

    await graph.completeTask("t1", { spec: "v1" });

    // Now t2 is ready
    const ready1 = await graph.getReadyTasks();
    expect(ready1.map((t) => t.id)).toEqual(["t2"]);

    // Claim and fail t2 -> t3 remains blocked
    await graph.claimTask("t2", "worker-2");
    await graph.failTask("t2", "Compile error");
    await expect(graph.claimTask("t3", "worker-3")).rejects.toBeInstanceOf(
      TaskDependencyError,
    );

    // Reload from disk verifies persistence
    const reloaded = new SharedTaskGraph({ filePath });
    const all = await reloaded.listTasks();
    expect(all.find((t) => t.id === "t1")?.status).toBe("completed");
    expect(all.find((t) => t.id === "t2")?.status).toBe("failed");
  });

  test("CoordinatorMode integrates mailbox, taskGraph, and bubbles worker permission escalation requests", async () => {
    const dir = makeTempDir("harness-coord-swarm-");
    const mailbox = new SwarmMailbox({ dir: join(dir, "mailboxes") });
    const taskGraph = new SharedTaskGraph({
      filePath: join(dir, "tasks.json"),
    });
    const eventBus = new EventBus();
    const registry = new ToolRegistry();

    let executedCount = 0;
    registry.register(
      defineTool({
        name: "sensitive_action",
        description: "Needs permission approval",
        inputSchema: z.object({ action: z.string() }),
        permission: "ask",
        execute: async (input) => {
          executedCount += 1;
          return { done: input.action };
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
                  toolCallId: "tc-sens-1",
                  toolName: "sensitive_action",
                  input: JSON.stringify({
                    action: promptText.includes("allowed-worker")
                      ? "deploy"
                      : "destroy",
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
        return {
          stream: makeTextStream(`tool-result:${promptText}`),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const engine = new AgentEngine({
      model,
      workspaceDir: dir,
      toolRegistry: registry,
      eventBus,
      createToolExecutor: (opts) =>
        new StreamingToolExecutor({ ...opts, registry }),
    });

    const orchestrator = new SubagentOrchestrator({ engine, eventBus });
    const escalatedRequests: Array<{
      workerId: string;
      role: string;
      toolName: string;
      args: Record<string, unknown>;
    }> = [];

    const coordinator = new CoordinatorMode({
      orchestrator,
      eventBus,
      mailbox,
      taskGraph,
      onWorkerPermissionRequest: async (req) => {
        escalatedRequests.push({
          workerId: req.workerId,
          role: req.role,
          toolName: req.toolName,
          args: req.args,
        });
        return req.args.action === "deploy" ? "allow" : "deny";
      },
    });

    expect(coordinator.mailbox).toBe(mailbox);
    expect(coordinator.taskGraph).toBe(taskGraph);

    const outcome = await coordinator.run({
      parentSessionId: "coord-swarm-sess",
      goal: "Bubble worker permission requests",
      parentPermissionCeiling: "ask",
      workers: [
        {
          id: "w-allow",
          role: "deployer",
          prompt: "Run allowed-worker task",
        },
        {
          id: "w-deny",
          role: "cleaner",
          prompt: "Run denied-worker task",
        },
      ],
    });

    expect(outcome.ok).toBe(true);
    expect(escalatedRequests).toHaveLength(2);
    expect(escalatedRequests.map((r) => r.workerId).sort()).toEqual([
      "w-allow",
      "w-deny",
    ]);
    // Only the allowed worker's tool actually executed
    expect(executedCount).toBe(1);
    expect(outcome.workers[0]!.result.text).toContain("deploy");
    expect(outcome.workers[1]!.result.text).toContain("denied");
  });
});

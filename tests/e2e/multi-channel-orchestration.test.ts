import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  AgentEngine,
  EventBus,
  LaneScheduler,
  type HarnessEvent,
} from "@harness/core";
import {
  TelegramAdapter,
  type TelegramOutboundPayload,
  type TelegramUpdate,
} from "@harness/channels";
import { GatewayServer, PairingManager } from "@harness/gateway";
import {
  CoordinatorMode,
  SubagentOrchestrator,
  WorktreeManager,
} from "@harness/orchestration";
import { SqliteStore } from "@harness/storage";
import {
  StreamingToolExecutor,
  ToolRegistry,
  defineTool,
} from "@harness/tools";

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
  const dir = mkdtempSync(join(tmpdir(), prefix));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Harness E2E"]);
  await runGit(dir, ["config", "user.email", "e2e@harness.local"]);
  writeFileSync(join(dir, "README.md"), "# E2E Multi-Channel Repo\n");
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "--no-gpg-sign", "-m", "initial commit"]);
  return dir;
}

function usageV3(input = 12, output = 6) {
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

describe("E2E Multi-Channel Orchestration", () => {
  test("Telegram inbound -> GatewayServer -> AgentEngine -> CoordinatorMode parallel worktrees -> SSE events & Telegram reply", async () => {
    const repoDir = await createTempGitRepo("harness-e2e-repo-");
    const dbDir = mkdtempSync(join(tmpdir(), "harness-e2e-db-"));
    const store = new SqliteStore(join(dbDir, "harness.sqlite"));
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler({ maxGlobalConcurrent: 8 });
    const pairing = new PairingManager({ store });
    const worktreeManager = new WorktreeManager({ repoDir });

    const observedEvents: HarnessEvent[] = [];
    eventBus.subscribe("*", (event) => {
      observedEvents.push(event);
    });

    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "write_workspace_file",
        description: "Writes a file into the active workspace/worktree",
        inputSchema: z.object({
          path: z.string(),
          content: z.string(),
        }),
        permission: "allow",
        execute: async (input, ctx) => {
          writeFileSync(join(ctx.workspaceDir, input.path), input.content);
          return { ok: true, file: input.path };
        },
      }),
    );

    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        const promptText = JSON.stringify(options.prompt);
        const hasToolResult = promptText.includes('"role":"tool"');

        if (!hasToolResult && promptText.includes("Build backend and frontend")) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: "tc-coord-1",
                  toolName: "delegate_parallel_build",
                  input: JSON.stringify({
                    goal: "Build backend and frontend in isolated worktrees",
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

        if (!hasToolResult && promptText.includes("Implement backend.ts")) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: "tc-backend",
                  toolName: "write_workspace_file",
                  input: JSON.stringify({
                    path: "backend.ts",
                    content: "export const backendReady = true;\n",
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

        if (!hasToolResult && promptText.includes("Implement frontend.ts")) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: "tc-frontend",
                  toolName: "write_workspace_file",
                  input: JSON.stringify({
                    path: "frontend.ts",
                    content: "export const frontendReady = true;\n",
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
            stream: makeTextStream("Both backend.ts and frontend.ts built and merged."),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }

        if (hasToolResult && promptText.includes("Build backend and frontend")) {
          return {
            stream: makeTextStream(
              "All parallel workers succeeded and merged backend.ts + frontend.ts.",
            ),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }

        return {
          stream: makeTextStream("Subagent file write complete."),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const engine = new AgentEngine({
      model,
      eventBus,
      laneScheduler,
      store,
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
      laneScheduler,
      maxDepth: 3,
      maxConcurrentChildren: 4,
    });

    const coordinator = new CoordinatorMode({
      orchestrator,
      worktreeManager,
      engine,
      eventBus,
    });

    registry.register(
      defineTool({
        name: "delegate_parallel_build",
        description: "Runs parallel backend & frontend workers in isolated git worktrees",
        inputSchema: z.object({ goal: z.string() }),
        permission: "allow",
        execute: async (input, ctx) => {
          const result = await coordinator.run({
            parentSessionId: ctx.sessionId,
            goal: input.goal,
            parentDepth: ctx.agentDepth ?? 0,
            parentPermissionCeiling: ctx.permissionCeiling,
            synthesize: true,
            workers: [
              {
                id: "backend-worker",
                role: "backend",
                prompt: "Implement backend.ts",
                mutating: true,
              },
              {
                id: "frontend-worker",
                role: "frontend",
                prompt: "Implement frontend.ts",
                mutating: true,
              },
            ],
          });
          return {
            ok: result.ok,
            synthesis: result.synthesis,
            workerCount: result.workers.length,
          };
        },
      }),
    );

    const sentTelegramMessages: TelegramOutboundPayload[] = [];
    let pushUpdate: ((update: TelegramUpdate) => Promise<void>) | undefined;

    const telegram = new TelegramAdapter({
      transport: {
        async sendMessage(payload) {
          sentTelegramMessages.push(payload);
        },
        startPolling(onUpdate) {
          pushUpdate = onUpdate;
        },
      },
    });

    const gateway = new GatewayServer({
      hostname: "127.0.0.1",
      port: 0,
      eventBus,
      laneScheduler,
      agentEngine: engine,
      store,
      pairing,
    });

    gateway.registerAdapter(telegram);

    try {
      await gateway.start();

      // Pre-pair Telegram peer "chat-42" (zero-trust pairing flow)
      const challenge = pairing.requestPairing("telegram", "chat-42");
      expect(challenge.code).not.toBeNull();
      const approved = pairing.approveCode(challenge.code!);
      expect(approved?.status).toBe("approved");

      // Connect an SSE observer on GatewayServer to verify real-time event streaming
      const sseController = new AbortController();
      const sseResponse = await fetch(`${gateway.url}/event`, {
        signal: sseController.signal,
      });
      expect(sseResponse.ok).toBe(true);

      const sseChunks: string[] = [];
      const sseReader = sseResponse.body!.getReader();
      const decoder = new TextDecoder();
      const readLoop = (async () => {
        try {
          while (true) {
            const { value, done } = await sseReader.read();
            if (done) break;
            sseChunks.push(decoder.decode(value, { stream: true }));
          }
        } catch {
          // aborted on teardown
        }
      })();

      // Simulate inbound Telegram message from paired user
      expect(pushUpdate).toBeDefined();
      await pushUpdate!({
        update_id: 1001,
        message: {
          message_id: 77,
          chat: { id: "chat-42", type: "private" },
          from: { id: "user-42", username: "kunal" },
          text: "Build backend and frontend in parallel",
        },
      });

      // Allow SSE chunks to flush
      await Bun.sleep(50);
      sseController.abort();
      await readLoop;

      // 1. Both parallel worktree edits were merged into the main git repo without conflict
      expect(readFileSync(join(repoDir, "backend.ts"), "utf8")).toBe(
        "export const backendReady = true;\n",
      );
      expect(readFileSync(join(repoDir, "frontend.ts"), "utf8")).toBe(
        "export const frontendReady = true;\n",
      );

      // 2. All temporary git worktrees were cleaned up
      expect(worktreeManager.getTracked()).toHaveLength(0);

      // 3. Telegram received the final assistant response
      expect(sentTelegramMessages.length).toBeGreaterThanOrEqual(1);
      const replyText = sentTelegramMessages.map((m) => m.text).join("\n");
      expect(replyText).toContain("All parallel workers succeeded");

      // 4. EventBus & Gateway SSE observed subagent lifecycle + turn completion
      expect(observedEvents.some((e) => e.type === "subagent.spawned")).toBe(true);
      expect(observedEvents.some((e) => e.type === "subagent.completed")).toBe(true);
      const sseStreamText = sseChunks.join("");
      expect(sseStreamText).toContain("subagent.spawned");
      expect(sseStreamText).toContain("subagent.completed");
      expect(sseStreamText).toContain("turn.completed");
    } finally {
      await gateway.stop();
      await worktreeManager.cleanupAll();
      laneScheduler.dispose();
      store.close();
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});

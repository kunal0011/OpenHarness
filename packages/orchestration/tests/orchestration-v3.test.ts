import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunTurnOptions, RunTurnResult } from "@harness/core";
import {
  EventBus,
  SharedArtifactManager,
  TaskRegistry,
} from "@harness/core";
import {
  CoordinatorMode,
  FileLockManager,
  ForkAgent,
  SharedTaskGraph,
  SubagentOrchestrator,
  SwarmMailbox,
  WorktreeManager,
  type SessionWorktreeStoreLike,
} from "../src/index";

async function initGitRepo(dir: string): Promise<void> {
  const run = async (args: string[]) => {
    const p = Bun.spawn(["git", ...args], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await p.exited;
    if (code !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${await new Response(p.stderr).text()}`);
    }
  };
  await run(["init"]);
  await run(["config", "user.name", "Test"]);
  await run(["config", "user.email", "test@harness.local"]);
  await writeFile(join(dir, "README.md"), "# Repo\n", "utf8");
  await writeFile(join(dir, "shared.txt"), "initial\n", "utf8");
  await run(["add", "-A"]);
  await run(["commit", "--no-gpg-sign", "-m", "initial"]);
}

function fakeTurnResult(sessionId: string, text: string): RunTurnResult {
  return {
    sessionId,
    turnId: `turn_${crypto.randomUUID().slice(0, 8)}`,
    text,
    messages: [],
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    steps: 1,
    compacted: false,
    compactionTier: "none",
  };
}

describe("E13-S03..S05 Worktree Subagents, Personas, CacheSafeParams Fork & CoordinatorMode", () => {
  let tmpDir: string;
  let repoDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "harness-orch-v3-"));
    repoDir = join(tmpDir, "repo");
    await mkdir(repoDir, { recursive: true });
    await initGitRepo(repoDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("WorktreeManager symlinks node_modules, runs .harness/worktree-setup.sh, and restores from SQLite store", async () => {
    await mkdir(join(repoDir, "node_modules", "demo-pkg"), { recursive: true });
    await writeFile(join(repoDir, "node_modules", "demo-pkg", "index.js"), "module.exports = 1;");
    await mkdir(join(repoDir, ".harness"), { recursive: true });
    const setupScript = join(repoDir, ".harness", "worktree-setup.sh");
    await writeFile(setupScript, "#!/bin/sh\necho setup-ran > .worktree-ready\n", "utf8");
    await chmod(setupScript, 0o755);

    const rows = new Map<
      string,
      {
        sessionId: string;
        repoRoot: string;
        worktreePath: string;
        branchName: string;
        baseBranch: string | null;
        createdAt: number;
      }
    >();
    const store: SessionWorktreeStoreLike = {
      upsertSessionWorktree(input) {
        rows.set(input.sessionId, {
          sessionId: input.sessionId,
          repoRoot: input.repoRoot,
          worktreePath: input.worktreePath,
          branchName: input.branchName,
          baseBranch: input.baseBranch ?? null,
          createdAt: input.createdAt ?? Date.now(),
        });
      },
      listSessionWorktrees() {
        return Array.from(rows.values());
      },
      deleteSessionWorktree(sessionId) {
        rows.delete(sessionId);
      },
    };

    // Fail-closed default: untrusted workspace blocks .harness/worktree-setup.sh
    const untrustedMgr = new WorktreeManager({
      repoDir,
      baseDir: join(tmpDir, "wt-untrusted"),
    });
    const untrustedWt = await untrustedMgr.create({
      name: "worker-untrusted",
      sessionId: "sess-wt-untrusted",
    });
    expect(Boolean(untrustedWt.setupScriptRan)).toBe(false);
    expect(existsSync(join(untrustedWt.path, ".worktree-ready"))).toBe(false);
    await untrustedMgr.remove(untrustedWt);

    const mgr1 = new WorktreeManager({
      repoDir,
      baseDir: join(tmpDir, "wt"),
      worktreeStore: store,
      trustedWorkspace: true,
    });
    const wt = await mgr1.create({ name: "worker-a", sessionId: "sess-wt-1" });
    expect(wt.nodeModulesLinked).toBe(true);
    expect(wt.setupScriptRan).toBe(true);
    expect(lstatSync(join(wt.path, "node_modules")).isSymbolicLink()).toBe(true);
    expect(await readFile(join(wt.path, ".worktree-ready"), "utf8")).toContain("setup-ran");

    // Simulate daemon restart with a brand-new WorktreeManager reading the same store
    const mgr2 = new WorktreeManager({
      repoDir,
      baseDir: join(tmpDir, "wt"),
      worktreeStore: store,
    });
    const restored = mgr2.restoreFromStore();
    expect(restored).toHaveLength(1);
    expect(restored[0]?.path).toBe(wt.path);
    expect(restored[0]?.sessionId).toBe("sess-wt-1");

    await mgr2.remove(restored[0]!);
    expect(rows.size).toBe(0);
    expect(existsSync(wt.path)).toBe(false);
  });

  test("SubagentOrchestrator isolates 3 parallel worktree subagents, runs background tasks in TaskRegistry, and enforces persona allowlists", async () => {
    const wtMgr = new WorktreeManager({
      repoDir,
      baseDir: join(tmpDir, "wt-sub"),
    });
    const bus = new EventBus();
    const taskRegistry = new TaskRegistry({ eventBus: bus });

    const seenRunOptions: Array<{ sessionId: string; opts?: RunTurnOptions }> = [];
    const mockEngine = {
      async runTurn(
        sessionId: string,
        prompt: string,
        opts?: RunTurnOptions,
      ): Promise<RunTurnResult> {
        seenRunOptions.push({ sessionId, opts });
        if (opts?.workspaceDir && opts.workspaceDir !== repoDir) {
          await writeFile(
            join(opts.workspaceDir, "shared.txt"),
            `edited by ${sessionId}: ${prompt}\n`,
            "utf8",
          );
        }
        await new Promise((r) => setTimeout(r, 15));
        return fakeTurnResult(sessionId, `done:${prompt}`);
      },
    };

    const orchestrator = new SubagentOrchestrator({
      engine: mockEngine,
      eventBus: bus,
      worktreeManager: wtMgr,
      taskRegistry,
      defaultPermissionCeiling: "ask",
      agentPersonaResolver: (name) =>
        name === "explorer"
          ? {
              name: "explorer",
              systemPrompt: "You are a read-only explorer.",
              modelId: "ollama/qwen3:8b",
              effortLevel: "low",
              allowedTools: ["read", "grep", "glob"],
              permissionCeiling: "allow", // Must be clamped to parent "ask"!
            }
          : null,
    });

    // 1. Three parallel worktree-isolated subagents modifying overlapping shared.txt
    const results = await Promise.all([
      orchestrator.spawnSubagent({
        parentSessionId: "parent-1",
        role: "impl-1",
        prompt: "p1",
        isolation: "worktree",
      }),
      orchestrator.spawnSubagent({
        parentSessionId: "parent-1",
        role: "impl-2",
        prompt: "p2",
        isolation: "worktree",
      }),
      orchestrator.spawnSubagent({
        parentSessionId: "parent-1",
        role: "impl-3",
        prompt: "p3",
        isolation: "worktree",
      }),
    ]);

    expect(results.every((r) => r.ok && Boolean(r.worktreePath))).toBe(true);
    // Parent repo remained 100% untouched!
    expect(await readFile(join(repoDir, "shared.txt"), "utf8")).toBe("initial\n");

    // 2. Background subagent via dispatchForTool returns immediately and updates TaskRegistry
    const bg = await orchestrator.dispatchForTool({
      parentSessionId: "parent-bg",
      role: "explorer",
      agent: "explorer",
      prompt: "scan",
      run_in_background: true,
      parentPermissionCeiling: "ask",
    });
    expect(bg.backgrounded).toBe(true);
    expect(bg.status).toBe("running");

    const bgDone = await orchestrator.collect(bg.taskId);
    expect(bgDone.ok).toBe(true);
    // Persona ceiling "allow" was clamped to parent "ask" (fail-closed!)
    expect(bgDone.permissionCeiling).toBe("ask");

    const explorerCall = seenRunOptions.find((c) => c.sessionId === bg.childSessionId);
    expect(explorerCall?.opts?.systemPrompt).toBe("You are a read-only explorer.");
    expect(explorerCall?.opts?.modelId).toBe("ollama/qwen3:8b");
    expect(explorerCall?.opts?.allowedTools).toEqual(["read", "grep", "glob"]);

    const taskRecord = await taskRegistry.get(bg.taskId);
    expect(taskRecord?.kind).toBe("subagent");
    expect(taskRecord?.status).toBe("completed");
    expect(orchestrator.drainNotifications("parent-bg")).toHaveLength(1);

    await wtMgr.cleanupAll();
  });

  test("ForkAgent forwards CacheSafeParams verbatim to preserve parent KV-cache prefix", async () => {
    let capturedOpts: RunTurnOptions | undefined;
    const forkAgent = new ForkAgent({
      engine: {
        async runTurn(sessionId, _prompt, opts) {
          capturedOpts = opts;
          return fakeTurnResult(sessionId, "forked ok");
        },
      },
    });

    const res = await forkAgent.fork({
      parentSessionId: "parent-fork",
      parentMessages: [{ role: "user", content: "Hello" }],
      forkPrompt: "Explore alternative",
      cacheSafeParams: {
        systemPrompt: "FROZEN_PARENT_PROMPT",
        modelId: "anthropic/claude-sonnet-4-6",
        effortLevel: "high",
        skillsIndexBlock: "<available_skills />",
      },
    });

    expect(res.ok).toBe(true);
    expect(capturedOpts?.systemPrompt).toBe("FROZEN_PARENT_PROMPT");
    expect(capturedOpts?.modelId).toBe("anthropic/claude-sonnet-4-6");
    expect(capturedOpts?.effortLevel).toBe("high");
    expect(capturedOpts?.skillsIndexBlock).toBe("<available_skills />");
  });

  test("CoordinatorMode integrates WorktreeManager, SwarmMailbox, SharedTaskGraph, FileLockManager, and SharedArtifactManager", async () => {
    const wtMgr = new WorktreeManager({
      repoDir,
      baseDir: join(tmpDir, "wt-coord"),
    });
    const mailbox = new SwarmMailbox({
      dir: join(tmpDir, "swarm-mailbox"),
    });
    const taskGraph = new SharedTaskGraph({
      filePath: join(tmpDir, "swarm-tasks.json"),
    });
    const fileLockManager = new FileLockManager();
    const artifacts = new Map<string, any>();
    const sharedArtifactManager = new SharedArtifactManager({
      store: {
        upsertSharedArtifact(input) {
          const rec = {
            id: input.id ?? crypto.randomUUID(),
            spaceId: input.spaceId,
            path: input.path,
            content: input.content,
            contentHash: "hash",
            etag: crypto.randomUUID(),
            aclTag: input.aclTag ?? "default",
            updatedByActorId: input.updatedByActorId,
            onBehalfOfUserId: input.onBehalfOfUserId,
            approvedByUserId: input.approvedByUserId ?? null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          artifacts.set(`${input.spaceId}:${input.path}`, rec);
          return rec;
        },
        getSharedArtifact(spaceId, path) {
          return artifacts.get(`${spaceId}:${path}`) ?? null;
        },
        querySharedArtifacts({ spaceId }) {
          return Array.from(artifacts.values()).filter((a) => a.spaceId === spaceId);
        },
        appendAuditLog(entry) {
          return {
            eventId: entry.eventId ?? crypto.randomUUID(),
            timestamp: entry.timestamp ?? Date.now(),
            spaceId: entry.spaceId,
            roomEpoch: entry.roomEpoch ?? null,
            actorAgentId: entry.actorAgentId ?? null,
            onBehalfOfUserId: entry.onBehalfOfUserId,
            approvedByUserId: entry.approvedByUserId ?? null,
            actionType: entry.actionType,
            targetResource: entry.targetResource,
            inputHash: entry.inputHash ?? null,
            outputDiffHash: entry.outputDiffHash ?? null,
            provenanceRefs: [...(entry.provenanceRefs ?? [])],
          };
        },
        listAuditLogs() {
          return [];
        },
      },
    });

    await taskGraph.addTask({ id: "t1", title: "Create module A" });
    await taskGraph.addTask({ id: "t2", title: "Create module B" });

    const orchestrator = new SubagentOrchestrator({
      engine: {
        async runTurn(sessionId, prompt, opts) {
          if (opts?.workspaceDir) {
            const filename = prompt.includes("module-a") ? "a.ts" : "b.ts";
            fileLockManager.acquire(join(opts.workspaceDir, filename), sessionId);
            await writeFile(join(opts.workspaceDir, filename), `export const v = "${filename}";\n`);
          }
          await mailbox.sendMessage(
            sessionId,
            "coordinator",
            "done",
            `Finished ${prompt}`,
          );
          sharedArtifactManager.writeArtifact({
            spaceId: "swarm-1",
            path: `${prompt}.md`,
            content: `artifact for ${prompt}`,
            actorId: sessionId,
            actorType: "agent",
            onBehalfOfUserId: "user-1",
          });
          return fakeTurnResult(sessionId, `Built ${prompt}`);
        },
      },
    });

    const coordinator = new CoordinatorMode({
      orchestrator,
      worktreeManager: wtMgr,
      mailbox,
      taskGraph,
      fileLockManager,
      sharedArtifactManager,
    });

    const outcome = await coordinator.run({
      parentSessionId: "coord-parent",
      goal: "Build modules A and B",
      workers: [
        { id: "w1", role: "builder", prompt: "module-a", taskId: "t1", mutating: true },
        { id: "w2", role: "builder", prompt: "module-b", taskId: "t2", mutating: true },
      ],
    });

    expect(outcome.ok).toBe(true);
    expect(existsSync(join(repoDir, "a.ts"))).toBe(true);
    expect(existsSync(join(repoDir, "b.ts"))).toBe(true);
    expect((await taskGraph.listTasks()).every((t) => t.status === "completed")).toBe(true);
    expect((await mailbox.readUnread("coordinator")).length).toBe(2);
    expect(
      (
        await sharedArtifactManager.searchArtifacts({
          spaceId: "swarm-1",
          allowedAclTags: ["default"],
        })
      ).length,
    ).toBe(2);
    expect(fileLockManager.listLocks().length).toBe(0);
  });

  test("CoordinatorMode forwards workerContext and schedules intra-batch DAG waves topologically", async () => {
    const wtMgr = new WorktreeManager({
      repoDir,
      baseDir: join(tmpDir, "wt-wave"),
    });
    const mailbox = new SwarmMailbox({ dir: join(tmpDir, "wave-mailbox") });
    const taskGraph = new SharedTaskGraph({ filePath: join(tmpDir, "wave-tasks.json") });
    await taskGraph.addTasks([
      { id: "wave-t1", title: "Step 1" },
      { id: "wave-t2", title: "Step 2", dependsOn: ["wave-t1"] },
      { id: "wave-t3", title: "Step 3", dependsOn: ["wave-t2"] },
    ]);

    const order: string[] = [];
    const seenWorkerCtx: Array<{ workerId?: string; hasMailbox: boolean; hasGraph: boolean }> = [];
    const orchestrator = new SubagentOrchestrator({
      toolRegistryFactory: (_persona, workerCtx) => {
        seenWorkerCtx.push({
          workerId: workerCtx?.workerId,
          hasMailbox: Boolean(workerCtx?.mailbox),
          hasGraph: Boolean(workerCtx?.taskGraph),
        });
        return undefined;
      },
      engine: {
        async runTurn(sessionId, prompt) {
          order.push(prompt);
          if (prompt === "step-2-fail") {
            throw new Error("Simulated wave-2 failure");
          }
          return fakeTurnResult(sessionId, `ok:${prompt}`);
        },
      },
    });

    const coordinator = new CoordinatorMode({
      orchestrator,
      worktreeManager: wtMgr,
      mailbox,
      taskGraph,
    });

    const outcome = await coordinator.run({
      parentSessionId: "coord-wave-parent",
      goal: "Wave DAG test",
      mergeWorktrees: false,
      workers: [
        { id: "w3", role: "tester", prompt: "step-3", taskId: "wave-t3" },
        { id: "w2", role: "builder", prompt: "step-2-fail", taskId: "wave-t2" },
        { id: "w1", role: "designer", prompt: "step-1", taskId: "wave-t1" },
      ],
    });

    expect(order).toEqual(["step-1", "step-2-fail"]);
    expect(seenWorkerCtx).toEqual([
      { workerId: "w1", hasMailbox: true, hasGraph: true },
      { workerId: "w2", hasMailbox: true, hasGraph: true },
    ]);
    expect(outcome.workers.find((w) => w.workerId === "w3")?.result.error).toContain(
      "Skipped due to failed upstream dependency",
    );
  });
});

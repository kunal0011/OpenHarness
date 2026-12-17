import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import {
  AgentEngine,
  CostTracker,
  EventBus,
  LaneScheduler,
  ModelRegistry,
  type HarnessEvent,
} from "@harness/core";
import { WorktreeManager } from "@harness/orchestration";
import { JsonlTree, SqliteStore } from "@harness/storage";
import {
  ToolRegistry,
  computeUnifiedDiff,
  createBuiltinTools,
} from "@harness/tools";
import { GatewayServer } from "../src/server";

const tempDirs: string[] = [];
const stores: SqliteStore[] = [];
const servers: GatewayServer[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTextStreamResult(text: string, inputTokens = 120, outputTokens = 24) {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "text-start", id: "t1" });
        controller.enqueue({ type: "text-delta", id: "t1", delta: text });
        controller.enqueue({ type: "text-end", id: "t1" });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: outputTokens, text: outputTokens, reasoning: 0 },
          },
        });
        controller.close();
      },
    }),
  };
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop();
  }
  while (stores.length > 0) {
    const st = stores.pop();
    if (st) st.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Flagship Harness Runtime & Gateway Control Plane", () => {
  test("hydrates messages via GET /api/sessions/:id/messages, sets effort & plan-mode, emits context.updated, and compacts", async () => {
    const dir = createTempDir("harness-flagship-gw-");
    const store = new SqliteStore(join(dir, "state.db"));
    stores.push(store);
    const eventBus = new EventBus();
    const events: HarnessEvent[] = [];
    eventBus.subscribe("*", (ev) => {
      events.push(ev);
    });

    const trees = new Map<string, JsonlTree>();
    const getTree = (sid: string) => {
      let t = trees.get(sid);
      if (!t) {
        t = new JsonlTree(join(dir, `${sid}.jsonl`));
        trees.set(sid, t);
      }
      return t;
    };

    const registry = new ToolRegistry();
    registry.registerAll(createBuiltinTools({ registry }));
    const modelRegistry = new ModelRegistry();
    const costTracker = new CostTracker();

    let lastStepTools: Array<{ name: string }> = [];
    const mockModel = new MockLanguageModelV3({
      doStream: async (opts) => {
        lastStepTools = Array.isArray(opts.tools)
          ? (opts.tools as Array<{ name: string }>)
          : [];
        return makeTextStreamResult("Planned step cleanly.", 450, 35);
      },
    });

    const engine = new AgentEngine({
      model: mockModel,
      modelId: "anthropic/claude-sonnet-4-6",
      modelRegistry,
      costTracker,
      eventBus,
      store,
      getTree,
      toolRegistry: registry,
      workspaceDir: dir,
      contextBudget: { maxTokens: 1200, targetTokens: 600, keepRecentMessages: 2 },
    });

    const gw = new GatewayServer({
      hostname: "127.0.0.1",
      port: 0,
      eventBus,
      store,
      getTree,
      costTracker,
      modelRegistry,
      agentEngine: engine,
      workspaceDir: dir,
    });
    servers.push(gw);
    const { url } = await gw.start();

    // Effort endpoint
    const effRes = await fetch(`${url}/api/effort`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ effort: "high" }),
    });
    expect(effRes.status).toBe(200);
    expect(((await effRes.json()) as { effort: string }).effort).toBe("high");

    // Plan mode filters out mutating tools (bash, write, hashline_edit) while keeping update_plan
    const planRes = await fetch(`${url}/api/plan-mode`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "plan", sessionId: "s-flag" }),
    });
    expect(planRes.status).toBe(200);
    expect(engine.getPlanMode("s-flag")).toBe("plan");

    await fetch(`${url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "s-flag", title: "Flagship Session" }),
    });

    const turnRes = await fetch(`${url}/api/sessions/s-flag/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "Inspect architecture" }),
    });
    expect(turnRes.status).toBe(200);

    // Mutating tools stripped in plan mode; update_plan kept
    const toolNames = lastStepTools.map((t) => t.name);
    expect(toolNames.includes("update_plan")).toBe(true);
    expect(toolNames.includes("bash")).toBe(false);
    expect(toolNames.includes("write")).toBe(false);

    // context.updated emitted
    expect(events.some((e) => e.type === "context.updated")).toBe(true);

    // Transcript hydration restores both user and assistant messages
    const msgsRes = await fetch(`${url}/api/sessions/s-flag/messages`);
    expect(msgsRes.status).toBe(200);
    const msgsBody = (await msgsRes.json()) as {
      ok: boolean;
      messages: Array<{ role: string; text: string }>;
    };
    expect(msgsBody.ok).toBe(true);
    expect(msgsBody.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgsBody.messages[0]?.text).toBe("Inspect architecture");
    expect(msgsBody.messages[1]?.text).toBe("Planned step cleanly.");

    // Manual compaction endpoint works
    const compactRes = await fetch(`${url}/api/sessions/s-flag/compact`, {
      method: "POST",
    });
    expect(compactRes.status).toBe(200);
    const compactJson = (await compactRes.json()) as { ok: boolean };
    expect(compactJson.ok).toBe(true);
  });

  test("cancels active in-flight turn via POST /api/sessions/:id/cancel and emits turn.cancelled", async () => {
    const dir = createTempDir("harness-cancel-gw-");
    const store = new SqliteStore(join(dir, "state.db"));
    stores.push(store);
    const eventBus = new EventBus();
    const events: HarnessEvent[] = [];
    eventBus.subscribe("*", (ev) => {
      events.push(ev);
    });

    const blockingModel = new MockLanguageModelV3({
      doStream: async ({ abortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted by user", "AbortError"));
          });
        }),
    });

    const engine = new AgentEngine({
      model: blockingModel,
      modelId: "anthropic/claude-sonnet-4-6",
      eventBus,
      laneScheduler: new LaneScheduler({ eventBus }),
      store,
      workspaceDir: dir,
    });

    const gw = new GatewayServer({
      hostname: "127.0.0.1",
      port: 0,
      eventBus,
      store,
      agentEngine: engine,
      workspaceDir: dir,
    });
    servers.push(gw);
    const { url } = await gw.start();

    const turnPromise = fetch(`${url}/api/sessions/s-cancel/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "Long running turn" }),
    });

    await new Promise((r) => setTimeout(r, 40));

    const cancelRes = await fetch(`${url}/api/sessions/s-cancel/cancel`, {
      method: "POST",
    });
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as { cancelled: boolean }).cancelled).toBe(true);

    await turnPromise;
    expect(events.some((e) => e.type === "turn.cancelled")).toBe(true);
    expect(events.some((e) => e.type === "turn.failed")).toBe(false);
  });

  test("applies partial diff hunk resolution via POST /api/diff/apply-resolution", async () => {
    const dir = createTempDir("harness-diff-apply-");
    const targetFile = join(dir, "sample.txt");
    const before = "line1\nline2\nline3\n";
    const after = "line1\nline2-edited\nline3\n";
    writeFileSync(targetFile, after, "utf8");
    const { hunks } = computeUnifiedDiff("sample.txt", before, after);

    const gw = new GatewayServer({
      hostname: "127.0.0.1",
      port: 0,
      workspaceDir: dir,
    });
    servers.push(gw);
    const { url } = await gw.start();

    const rejectedHunks = hunks.map((h) => ({ ...h, status: "rejected" }));
    const res = await fetch(`${url}/api/diff/apply-resolution`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "s-diff",
        path: "sample.txt",
        before,
        hunks: rejectedHunks,
        hunkId: hunks[0]?.id,
        resolution: "rejected",
      }),
    });
    expect(res.status).toBe(200);
    expect(readFileSync(targetFile, "utf8")).toBe(before);
  });

  test("creates, inspects diff, merges, and deletes real isolated Git worktree sessions", async () => {
    const repoDir = createTempDir("harness-wt-repo-");
    execFileSync("git", ["init"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@harness.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Harness Test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "README.md"), "base\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const store = new SqliteStore(join(repoDir, ".state.db"));
    stores.push(store);

    const gw = new GatewayServer({
      hostname: "127.0.0.1",
      port: 0,
      store,
      workspaceDir: repoDir,
      worktreeManagerFactory: (dir) => new WorktreeManager({ repoDir: dir }),
    });
    servers.push(gw);
    const { url } = await gw.start();

    const createRes = await fetch(`${url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "wt-sess-1",
        title: "Feature A",
        workspaceDir: repoDir,
        metadata: { environment: "worktree" },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as {
      session: {
        id: string;
        workspaceDir: string;
        metadata: { branchName: string; worktreePath: string; baseRepoDir: string };
      };
    }).session;
    expect(created.metadata.branchName).toContain("harness/wt-");
    expect(created.workspaceDir).toBe(created.metadata.worktreePath);

    // Edit inside isolated worktree without polluting base repo
    writeFileSync(join(created.workspaceDir, "feature.txt"), "hello worktree\n", "utf8");
    expect(() => readFileSync(join(repoDir, "feature.txt"), "utf8")).toThrow();

    const diffRes = await fetch(`${url}/api/sessions/wt-sess-1/worktree/diff`);
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as { ok: boolean; branchName: string };
    expect(diffJson.ok).toBe(true);

    const mergeRes = await fetch(`${url}/api/sessions/wt-sess-1/worktree/merge`, {
      method: "POST",
    });
    expect(mergeRes.status).toBe(200);
    const mergeJson = (await mergeRes.json()) as { ok: boolean; merged: boolean };
    expect(mergeJson.merged).toBe(true);
    expect(readFileSync(join(repoDir, "feature.txt"), "utf8")).toBe("hello worktree\n");

    const delRes = await fetch(`${url}/api/sessions/wt-sess-1/worktree`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { removed: boolean }).removed).toBe(true);
  });
});

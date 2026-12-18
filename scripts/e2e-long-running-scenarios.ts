#!/usr/bin/env bun
/**
 * Extensive Live E2E Real-World Scenario Suite (Local + Remote Cloud `envd`)
 *
 * Exercises 12 realistic long-running agentic workflows against a live Gateway
 * (`:18789`), live `apps/envd` (`:49983`), and a real LLM (e.g., openai/gpt-oss-120b):
 *
 *   LOCAL (Host Workspace):
 *     L1. Multi-step real coding + Bun unit test execution (agentic tool loop)
 *     L2. Multi-turn iterative feature addition + refactor + test verification
 *     L3. Long-running streaming task (5s) + mid-flight LLM turn cancellation
 *     L4. Multi-turn Fork & branch isolation (all turns copied, parent untouched)
 *     L5. Live Interactive PTY WebSocket + scrollback replay on reconnect
 *     L6. Local PathGuard & traversal security boundaries
 *
 *   REMOTE CLOUD (`environment: "cloud"` via `envd`):
 *     R1. Remote cloud multi-step coding + Bun unit test execution (strict isolation)
 *     R2. Remote cloud multi-turn iterative extension & debugging
 *     R3. Remote cloud long-running streaming task (5s) + secret stripping check
 *     R4. Remote cloud interactive PTY WebSocket (`sandboxed: true`)
 *     R5. Remote cloud FS RPC (`write`/`read`/`tree`) + traversal guard
 *     R6. Remote cloud multi-turn Fork + mid-flight cancel + clean teardown
 *
 * Usage:
 *   NO_PROXY=localhost,127.0.0.1 bun scripts/e2e-long-running-scenarios.ts [--suite=local|remote|all]
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const BASE = (process.env.HARNESS_TEST_GATEWAY_URL ?? "http://127.0.0.1:18789").replace(/\/+$/, "");
const TOKEN = process.env.HARNESS_DAEMON_TOKEN ?? "aiharness-local-token";
const UI_CAP = process.env.HARNESS_UI_CAP_TOKEN ?? "aiharness-ui-cap";
const TEST_MODEL = process.env.HARNESS_MODEL ?? "openai-compatible/openai/gpt-oss-120b";
const ENVD_WORKSPACE = process.env.HARNESS_WORKSPACE_DIR ?? "/tmp/aiharness-cloud-sandbox-test";
const HOST_REPO = process.cwd();
const LOCAL_SCRATCH = join(HOST_REPO, ".e2e-local-scratch");

const suiteArg = process.argv.find((a) => a.startsWith("--suite="))?.split("=")[1] ?? "all";

const HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  Authorization: `Bearer ${TOKEN}`,
  "X-Harness-UI-Cap": UI_CAP,
};

interface ScenarioResult {
  id: string;
  suite: "local" | "remote";
  name: string;
  passed: boolean;
  durationMs: number;
  detail: string;
  error?: string;
}

const results: ScenarioResult[] = [];

async function runScenario(
  id: string,
  suite: "local" | "remote",
  name: string,
  fn: () => Promise<string>,
): Promise<void> {
  const started = Date.now();
  process.stdout.write(`\n▶ [${id}] ${name}...\n`);
  try {
    const detail = await fn();
    const durationMs = Date.now() - started;
    results.push({ id, suite, name, passed: true, durationMs, detail });
    console.log(`  ✅ PASS (${(durationMs / 1000).toFixed(1)}s): ${detail}`);
  } catch (err) {
    const durationMs = Date.now() - started;
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ id, suite, name, passed: false, durationMs, detail: "", error: msg });
    console.log(`  ❌ FAIL (${(durationMs / 1000).toFixed(1)}s): ${msg}`);
  }
}

async function apiJson<T = Record<string, unknown>>(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; ok: boolean; data: T }> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { ...HEADERS, ...(init.headers as Record<string, string> | undefined) },
  });
  const text = await res.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    data = { raw: text } as unknown as T;
  }
  return { status: res.status, ok: res.ok, data };
}

async function setSessionMode(sessionId: string, mode: string): Promise<void> {
  const res = await apiJson("/api/mode", {
    method: "POST",
    body: JSON.stringify({ sessionId, mode }),
  });
  if (!res.ok) {
    throw new Error(`Failed to set mode=${mode}: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  }
  const modelRes = await apiJson("/api/model", {
    method: "POST",
    body: JSON.stringify({ sessionId, modelId: TEST_MODEL }),
  });
  if (!modelRes.ok) {
    throw new Error(`Failed to set model=${TEST_MODEL}: HTTP ${modelRes.status} ${JSON.stringify(modelRes.data)}`);
  }
}

async function getMessages(sessionId: string): Promise<Array<{ role: string; text?: string; content?: string }>> {
  const res = await apiJson<{ messages?: Array<{ role: string; text?: string; content?: string }> }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
  );
  return res.data.messages ?? [];
}

async function testPtyWebSocket(
  ptyId: string,
  command: string,
  expectedMarker: string,
): Promise<{ output: string; replayed: string }> {
  const wsBase = BASE.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
  const wsUrl = `${wsBase}/ws/pty?id=${encodeURIComponent(ptyId)}`;
  const protocols = ["harness-v1", `bearer.${TOKEN}`];

  const collect = (sendCmd?: string, waitMs = 2500): Promise<string> =>
    new Promise((resolve, reject) => {
      let buf = "";
      const ws = new WebSocket(wsUrl, protocols);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        resolve(buf);
      }, waitMs);

      ws.onopen = () => {
        if (sendCmd) {
          ws.send(JSON.stringify({ type: "input", data: `${sendCmd}\r` }));
        }
      };
      ws.onmessage = (ev) => {
        const raw = typeof ev.data === "string" ? ev.data : "";
        try {
          const parsed = JSON.parse(raw) as { type?: string; data?: string };
          if (typeof parsed.data === "string") buf += parsed.data;
        } catch {
          buf += raw;
        }
        if (buf.includes(expectedMarker) && sendCmd) {
          clearTimeout(timer);
          setTimeout(() => {
            try {
              ws.close();
            } catch {}
            resolve(buf);
          }, 250);
        }
      };
      ws.onerror = (err) => {
        clearTimeout(timer);
        reject(new Error(`PTY WebSocket error: ${String(err)}`));
      };
    });

  const output = await collect(command, 4000);
  if (!output.includes(expectedMarker)) {
    throw new Error(`PTY output missing "${expectedMarker}". Got: ${JSON.stringify(output.slice(0, 300))}`);
  }
  const replayed = await collect(undefined, 1500);
  return { output, replayed };
}

/* ============================================================================
 * LOCAL SCENARIOS
 * ========================================================================== */

async function runLocalSuite(): Promise<void> {
  console.log("\n============================================================");
  console.log("  LOCAL LONG-RUNNING REAL-WORLD SCENARIOS");
  console.log("============================================================");

  rmSync(LOCAL_SCRATCH, { recursive: true, force: true });
  mkdirSync(LOCAL_SCRATCH, { recursive: true });

  const created = await apiJson<{ session?: { id: string } }>("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      title: "E2E Local Long-Running Scenario",
      workspaceDir: HOST_REPO,
      metadata: { environment: "local" },
    }),
  });
  const localSid = created.data.session?.id;
  if (!created.ok || !localSid) {
    throw new Error(`Failed to create local session: ${JSON.stringify(created)}`);
  }
  await setSessionMode(localSid, "full_auto");

  const cleanupIds: string[] = [localSid];

  try {
    // L1: Real multi-step coding + test execution
    await runScenario("L1", "local", "Multi-step real TypeScript coding + Bun test execution", async () => {
      const turn = await apiJson<{ ok?: boolean }>(`/api/sessions/${encodeURIComponent(localSid)}/turns`, {
        method: "POST",
        body: JSON.stringify({
          input:
            "Create two files inside `.e2e-local-scratch/`: " +
            "1) `.e2e-local-scratch/stats.ts` exporting `mean(nums: number[]): number` and `stdDev(nums: number[]): number` (throw on empty array). " +
            "2) `.e2e-local-scratch/stats.test.ts` using `bun:test` testing both functions. " +
            "Then run `bun test .e2e-local-scratch/stats.test.ts` with bash to verify all tests pass, and reply with DONE_L1.",
        }),
      });
      if (!turn.ok) {
        throw new Error(`Turn failed: HTTP ${turn.status} ${JSON.stringify(turn.data)}`);
      }
      const statsPath = join(LOCAL_SCRATCH, "stats.ts");
      const testPath = join(LOCAL_SCRATCH, "stats.test.ts");
      if (!existsSync(statsPath) || !existsSync(testPath)) {
        throw new Error(`Expected files missing: stats.ts=${existsSync(statsPath)}, stats.test.ts=${existsSync(testPath)}`);
      }
      const proc = Bun.spawnSync(["bun", "test", testPath], { cwd: HOST_REPO });
      if (proc.exitCode !== 0) {
        throw new Error(`Independent bun test failed: ${proc.stderr.toString()}`);
      }
      return `Created stats.ts + stats.test.ts and independent bun test exited 0`;
    });

    // L2: Multi-turn iterative feature addition + verification
    await runScenario("L2", "local", "Multi-turn iterative feature addition (median + percentile)", async () => {
      const turn = await apiJson<{ ok?: boolean }>(`/api/sessions/${encodeURIComponent(localSid)}/turns`, {
        method: "POST",
        body: JSON.stringify({
          input:
            "Now extend `.e2e-local-scratch/stats.ts` by adding exported `median(nums: number[]): number` and `percentile(nums: number[], p: number): number`. " +
            "Add unit tests for both (including even and odd array lengths) in `.e2e-local-scratch/stats.test.ts`, run `bun test .e2e-local-scratch/stats.test.ts`, and reply with DONE_L2.",
        }),
      });
      if (!turn.ok) {
        throw new Error(`Turn 2 failed: HTTP ${turn.status} ${JSON.stringify(turn.data)}`);
      }
      const code = await Bun.file(join(LOCAL_SCRATCH, "stats.ts")).text();
      if (!code.includes("median") || !code.includes("percentile")) {
        throw new Error("Expected median & percentile in stats.ts");
      }
      const proc = Bun.spawnSync(["bun", "test", join(LOCAL_SCRATCH, "stats.test.ts")], { cwd: HOST_REPO });
      if (proc.exitCode !== 0) {
        throw new Error(`Extended bun test failed: ${proc.stderr.toString()}`);
      }
      return `Extended stats.ts with median+percentile and all Bun tests pass`;
    });

    // L3: Long-running 5s streaming task + mid-flight LLM turn cancellation
    await runScenario("L3", "local", "Long-running 5s streaming task + mid-flight turn cancel (no 500)", async () => {
      const t0 = Date.now();
      const ex = await apiJson<{ ok?: boolean; exitCode?: number; stdout?: string }>(
        `/api/sessions/${encodeURIComponent(localSid)}/exec-user`,
        {
          method: "POST",
          body: JSON.stringify({
            command: 'for i in 1 2 3 4 5; do echo "local-tick-$i"; sleep 1; done',
            timeoutMs: 15_000,
          }),
        },
      );
      const execMs = Date.now() - t0;
      if (!ex.ok || ex.data.exitCode !== 0 || !ex.data.stdout?.includes("local-tick-5")) {
        throw new Error(`Long-running exec failed: ${JSON.stringify(ex)}`);
      }
      if (execMs < 4_500) {
        throw new Error(`Expected >=4.5s execution, got ${execMs}ms`);
      }

      // Now test mid-flight turn cancel (verifies P0 #4 fix: returns 200, never 500)
      const turnPromise = apiJson(`/api/sessions/${encodeURIComponent(localSid)}/turns`, {
        method: "POST",
        body: JSON.stringify({
          input: "Write a 1500-word detailed essay on distributed consensus algorithms step by step.",
        }),
      });
      await Bun.sleep(600);
      const cancelRes = await apiJson(`/api/sessions/${encodeURIComponent(localSid)}/cancel`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      const turnAfterCancel = await turnPromise;
      if (turnAfterCancel.status >= 500) {
        throw new Error(`Abort race returned HTTP ${turnAfterCancel.status}: ${JSON.stringify(turnAfterCancel.data)}`);
      }
      return `5s streaming exec completed in ${(execMs / 1000).toFixed(1)}s; mid-flight cancel returned HTTP ${cancelRes.status}, turn HTTP ${turnAfterCancel.status}`;
    });

    // L4: Multi-turn Fork & branch isolation
    await runScenario("L4", "local", "Multi-turn Fork preserves all turns & isolates parent branch", async () => {
      const parentBefore = await getMessages(localSid);
      const forkRes = await apiJson<{ session?: { id: string } }>(
        `/api/sessions/${encodeURIComponent(localSid)}/fork`,
        {
          method: "POST",
          body: JSON.stringify({ title: "E2E Local Forked Branch" }),
        },
      );
      const forkSid = forkRes.data.session?.id;
      if (!forkRes.ok || !forkSid) {
        throw new Error(`Fork failed: HTTP ${forkRes.status} ${JSON.stringify(forkRes.data)}`);
      }
      cleanupIds.push(forkSid);

      const forkMsgs = await getMessages(forkSid);
      if (forkMsgs.length < 4) {
        throw new Error(`Expected >=4 messages in fork (Turn 1 + Turn 2), got ${forkMsgs.length}`);
      }

      await apiJson(`/api/sessions/${encodeURIComponent(forkSid)}/turns`, {
        method: "POST",
        body: JSON.stringify({ input: "Reply with exactly: FORK_BRANCH_ONLY" }),
      });
      const parentAfter = await getMessages(localSid);
      const forkAfter = await getMessages(forkSid);
      if (parentAfter.length !== parentBefore.length) {
        throw new Error(`Parent mutated on fork turn: before=${parentBefore.length}, after=${parentAfter.length}`);
      }
      return `Fork copied ${forkMsgs.length} msgs; fork grew to ${forkAfter.length} while parent stayed at ${parentAfter.length}`;
    });

    // L5: Live Interactive PTY WebSocket + scrollback replay
    await runScenario("L5", "local", "Interactive Local PTY WebSocket + scrollback replay", async () => {
      const ptyRes = await apiJson<{ session?: { id: string } }>("/api/pty", {
        method: "POST",
        body: JSON.stringify({ sessionId: localSid }),
      });
      const ptyId = ptyRes.data.session?.id;
      if (!ptyRes.ok || !ptyId) {
        throw new Error(`PTY create failed: ${JSON.stringify(ptyRes)}`);
      }
      try {
        const { output, replayed } = await testPtyWebSocket(
          ptyId,
          "echo LOCAL_PTY_VERIFIED_99",
          "LOCAL_PTY_VERIFIED_99",
        );
        return `PTY ${ptyId.slice(0, 8)} executed cleanly (${output.length}B live, ${replayed.length}B replayed)`;
      } finally {
        await apiJson(`/api/pty/${encodeURIComponent(ptyId)}`, { method: "DELETE" });
      }
    });

    // L6: Local PathGuard & traversal security
    await runScenario("L6", "local", "PathGuard rejects traversal & sensitive files fail-closed", async () => {
      const travRead = await apiJson(`/api/fs/read?sessionId=${encodeURIComponent(localSid)}&path=../../etc/passwd`);
      if (travRead.ok || (travRead.status !== 403 && travRead.status !== 400)) {
        throw new Error(`Expected 403/400 on traversal read, got HTTP ${travRead.status}`);
      }
      const travWrite = await apiJson("/api/fs/write", {
        method: "POST",
        body: JSON.stringify({ sessionId: localSid, path: "../escape_probe.txt", content: "bad" }),
      });
      if (travWrite.ok || (travWrite.status !== 403 && travWrite.status !== 400)) {
        throw new Error(`Expected 403/400 on traversal write, got HTTP ${travWrite.status}`);
      }
      return `Blocked traversal read (HTTP ${travRead.status}) & traversal write (HTTP ${travWrite.status})`;
    });
  } finally {
    for (const id of cleanupIds) {
      await apiJson(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
    }
    rmSync(LOCAL_SCRATCH, { recursive: true, force: true });
  }
}

/* ============================================================================
 * REMOTE CLOUD (`envd`) SCENARIOS
 * ========================================================================== */

async function runRemoteSuite(): Promise<void> {
  console.log("\n============================================================");
  console.log("  REMOTE CLOUD (`envd`) LONG-RUNNING REAL-WORLD SCENARIOS");
  console.log("============================================================");

  const health = await apiJson<{ capabilities?: { cloudSpaces?: { available?: boolean; backend?: string } } }>("/health");
  if (!health.data.capabilities?.cloudSpaces?.available) {
    throw new Error(`Cloud spaces unavailable on ${BASE}: ${JSON.stringify(health.data.capabilities?.cloudSpaces)}`);
  }

  const created = await apiJson<{ session?: { id: string; metadata?: Record<string, unknown> } }>("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      title: "E2E Remote Cloud Long-Running Scenario",
      metadata: { environment: "cloud" },
    }),
  });
  const cloudSid = created.data.session?.id;
  if (!created.ok || !cloudSid) {
    throw new Error(`Failed to create remote cloud session: ${JSON.stringify(created)}`);
  }
  await setSessionMode(cloudSid, "full_auto");

  const cleanupIds: string[] = [cloudSid];

  try {
    // R1: Remote Cloud multi-step real coding + test execution (strict isolation!)
    await runScenario("R1", "remote", "Remote Cloud multi-step coding + Bun test execution (isolated)", async () => {
      const turn = await apiJson<{ ok?: boolean }>(`/api/sessions/${encodeURIComponent(cloudSid)}/turns`, {
        method: "POST",
        body: JSON.stringify({
          input:
            "Inside the current cloud workspace, create two files: " +
            "1) `queue.ts` exporting a class `TaskQueue` with `enqueue(item: string)`, `dequeue(): string | undefined`, and `size(): number`. " +
            "2) `queue.test.ts` using `bun:test` testing FIFO order and empty dequeue. " +
            "Then run `bun test queue.test.ts` using bash to verify tests pass, and reply with DONE_R1.",
        }),
      });
      if (!turn.ok) {
        throw new Error(`Remote Turn 1 failed: HTTP ${turn.status} ${JSON.stringify(turn.data)}`);
      }
      // Verify files exist in envd via Gateway FS RPC
      const readQ = await apiJson<{ file?: { content?: string } }>(
        `/api/fs/read?sessionId=${encodeURIComponent(cloudSid)}&path=queue.ts`,
      );
      const readT = await apiJson<{ file?: { content?: string } }>(
        `/api/fs/read?sessionId=${encodeURIComponent(cloudSid)}&path=queue.test.ts`,
      );
      if (!readQ.ok || !readT.ok) {
        throw new Error(`Remote files not found via envd FS RPC: queue.ts=${readQ.status}, queue.test.ts=${readT.status}`);
      }
      // Strict host isolation check
      if (existsSync(join(HOST_REPO, "queue.ts")) || existsSync(join(HOST_REPO, "queue.test.ts"))) {
        throw new Error("ISOLATION BREACH: queue.ts or queue.test.ts leaked to host repo!");
      }
      // Independently run bun test inside the remote cloud sandbox
      const testRun = await apiJson<{ ok?: boolean; exitCode?: number; stdout?: string; stderr?: string }>(
        `/api/sessions/${encodeURIComponent(cloudSid)}/exec-user`,
        {
          method: "POST",
          body: JSON.stringify({ command: "bun test queue.test.ts" }),
        },
      );
      if (!testRun.ok || testRun.data.exitCode !== 0) {
        throw new Error(`Remote bun test failed: ${JSON.stringify(testRun.data)}`);
      }
      return `Created queue.ts + queue.test.ts strictly inside envd (0 host leak) & bun test passed`;
    });

    // R2: Remote Cloud multi-turn iterative extension & debugging
    await runScenario("R2", "remote", "Remote Cloud multi-turn iterative extension (peek + clear)", async () => {
      const turn = await apiJson<{ ok?: boolean }>(`/api/sessions/${encodeURIComponent(cloudSid)}/turns`, {
        method: "POST",
        body: JSON.stringify({
          input:
            "Extend `queue.ts` by adding `peek(): string | undefined` and `clear(): void` methods to `TaskQueue`. " +
            "Add tests for `peek` and `clear` in `queue.test.ts`, run `bun test queue.test.ts`, and reply with DONE_R2.",
        }),
      });
      if (!turn.ok) {
        throw new Error(`Remote Turn 2 failed: HTTP ${turn.status} ${JSON.stringify(turn.data)}`);
      }
      const readQ = await apiJson<{ file?: { content?: string } }>(
        `/api/fs/read?sessionId=${encodeURIComponent(cloudSid)}&path=queue.ts`,
      );
      if (!readQ.data.file?.content?.includes("peek") || !readQ.data.file?.content?.includes("clear")) {
        throw new Error("Expected peek() and clear() in remote queue.ts");
      }
      const testRun = await apiJson<{ ok?: boolean; exitCode?: number }>(
        `/api/sessions/${encodeURIComponent(cloudSid)}/exec-user`,
        {
          method: "POST",
          body: JSON.stringify({ command: "bun test queue.test.ts" }),
        },
      );
      if (!testRun.ok || testRun.data.exitCode !== 0) {
        throw new Error(`Extended remote bun test failed: ${JSON.stringify(testRun.data)}`);
      }
      return `Extended remote queue.ts with peek+clear across turns & all tests pass in envd`;
    });

    // R3: Remote Cloud long-running 5s streaming task + secret stripping
    await runScenario("R3", "remote", "Remote Cloud 5s long-running task + secret env stripping", async () => {
      const t0 = Date.now();
      const ex = await apiJson<{ ok?: boolean; exitCode?: number; stdout?: string }>(
        `/api/sessions/${encodeURIComponent(cloudSid)}/exec-user`,
        {
          method: "POST",
          body: JSON.stringify({
            command:
              'for i in 1 2 3 4 5; do echo "cloud-tick-$i"; sleep 1; done; ' +
              'echo "ENVD_TOK=${HARNESS_ENVD_TOKEN:-STRIPPED}"; ' +
              'echo "API_KEY=${OPENAI_COMPATIBLE_API_KEY:-STRIPPED}"; pwd',
            timeoutMs: 15_000,
          }),
        },
      );
      const execMs = Date.now() - t0;
      const out = ex.data.stdout ?? "";
      if (!ex.ok || ex.data.exitCode !== 0 || !out.includes("cloud-tick-5")) {
        throw new Error(`Remote 5s exec failed: ${JSON.stringify(ex.data)}`);
      }
      if (execMs < 4_500) {
        throw new Error(`Expected >=4.5s execution, got ${execMs}ms`);
      }
      if (!out.includes("ENVD_TOK=STRIPPED") || !out.includes("API_KEY=STRIPPED")) {
        throw new Error(`Secret leaked in remote cloud env! stdout=${out}`);
      }
      if (out.includes(HOST_REPO)) {
        throw new Error(`Remote exec ran in host repo instead of envd! stdout=${out}`);
      }
      return `5s remote streaming task finished in ${(execMs / 1000).toFixed(1)}s; secrets STRIPPED; isolated cwd`;
    });

    // R4: Remote Cloud Interactive PTY WebSocket
    await runScenario("R4", "remote", "Remote Cloud Interactive PTY WebSocket (sandboxed)", async () => {
      const ptyRes = await apiJson<{ session?: { id: string; sandboxed?: boolean } }>("/api/pty", {
        method: "POST",
        body: JSON.stringify({ sessionId: cloudSid }),
      });
      const ptyId = ptyRes.data.session?.id;
      if (!ptyRes.ok || !ptyId || !ptyRes.data.session?.sandboxed) {
        throw new Error(`Remote Cloud PTY create failed: ${JSON.stringify(ptyRes)}`);
      }
      try {
        const { output, replayed } = await testPtyWebSocket(
          ptyId,
          "echo REMOTE_CLOUD_PTY_OK_88",
          "REMOTE_CLOUD_PTY_OK_88",
        );
        return `Cloud PTY ${ptyId.slice(0, 8)} (sandboxed=true) verified (${output.length}B live, ${replayed.length}B replay)`;
      } finally {
        await apiJson(`/api/pty/${encodeURIComponent(ptyId)}`, { method: "DELETE" });
      }
    });

    // R5: Remote Cloud FS RPC + traversal guard
    await runScenario("R5", "remote", "Remote Cloud FS RPC (write/read/tree) + traversal guard", async () => {
      const w = await apiJson(`/api/fs/write?sessionId=${encodeURIComponent(cloudSid)}`, {
        method: "POST",
        body: JSON.stringify({ path: "nested/remote_check.txt", content: "cloud-fs-rpc-ok\n" }),
      });
      if (!w.ok) throw new Error(`Remote fs/write failed: ${JSON.stringify(w)}`);

      const r = await apiJson<{ file?: { content?: string } }>(
        `/api/fs/read?sessionId=${encodeURIComponent(cloudSid)}&path=nested/remote_check.txt`,
      );
      if (!r.ok || r.data.file?.content?.trim() !== "cloud-fs-rpc-ok") {
        throw new Error(`Remote fs/read mismatch: ${JSON.stringify(r)}`);
      }

      const tree = await apiJson<{ nodes?: Array<{ path: string }> }>(
        `/api/fs/tree?sessionId=${encodeURIComponent(cloudSid)}`,
      );
      if (!tree.ok || !tree.data.nodes?.some((n) => n.path.includes("remote_check.txt"))) {
        throw new Error(`Remote fs/tree missing remote_check.txt: ${JSON.stringify(tree)}`);
      }

      const trav = await apiJson(`/api/fs/read?sessionId=${encodeURIComponent(cloudSid)}&path=../../etc/passwd`);
      if (trav.ok) throw new Error(`Remote traversal read should fail, got HTTP ${trav.status}`);

      if (existsSync(join(HOST_REPO, "nested/remote_check.txt"))) {
        throw new Error("ISOLATION BREACH: nested/remote_check.txt leaked to host repo!");
      }
      return `Remote FS write/read/tree succeeded (0 host leak); traversal blocked (HTTP ${trav.status})`;
    });

    // R6: Remote Cloud Multi-Turn Fork + mid-flight cancel + cleanup
    await runScenario("R6", "remote", "Remote Cloud Multi-Turn Fork + mid-flight cancel + teardown", async () => {
      const forkRes = await apiJson<{ session?: { id: string } }>(
        `/api/sessions/${encodeURIComponent(cloudSid)}/fork`,
        {
          method: "POST",
          body: JSON.stringify({ title: "E2E Remote Cloud Fork" }),
        },
      );
      const forkSid = forkRes.data.session?.id;
      if (!forkRes.ok || !forkSid) {
        throw new Error(`Remote fork failed: HTTP ${forkRes.status} ${JSON.stringify(forkRes.data)}`);
      }
      cleanupIds.push(forkSid);

      const forkMsgs = await getMessages(forkSid);
      if (forkMsgs.length < 4) {
        throw new Error(`Expected >=4 msgs in remote fork, got ${forkMsgs.length}`);
      }

      // Mid-flight cancel on cloud session (no 500)
      const turnPromise = apiJson(`/api/sessions/${encodeURIComponent(cloudSid)}/turns`, {
        method: "POST",
        body: JSON.stringify({
          input: "Write a 1500-word exhaustive guide to Kubernetes networking internals.",
        }),
      });
      await Bun.sleep(600);
      const cancelRes = await apiJson(`/api/sessions/${encodeURIComponent(cloudSid)}/cancel`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      const turnAfterCancel = await turnPromise;
      if (turnAfterCancel.status >= 500) {
        throw new Error(`Remote cancel race returned HTTP ${turnAfterCancel.status}`);
      }
      return `Remote fork preserved ${forkMsgs.length} msgs; mid-flight cancel HTTP ${cancelRes.status}, turn HTTP ${turnAfterCancel.status}`;
    });
  } finally {
    for (const id of cleanupIds) {
      await apiJson(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
    }
    // Clean up files created inside envd scratch workspace
    for (const f of ["queue.ts", "queue.test.ts", "nested"]) {
      rmSync(join(ENVD_WORKSPACE, f), { recursive: true, force: true });
    }
  }
}

async function main(): Promise<void> {
  const started = Date.now();
  if (suiteArg === "local" || suiteArg === "all") {
    await runLocalSuite();
  }
  if (suiteArg === "remote" || suiteArg === "all") {
    await runRemoteSuite();
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log("\n============================================================");
  console.log(`  SUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  console.log("============================================================");
  for (const r of results) {
    console.log(
      `  ${r.passed ? "✅" : "❌"} [${r.id}] (${r.suite}) ${r.name} — ${(r.durationMs / 1000).toFixed(1)}s${r.error ? ` :: ${r.error}` : ""}`,
    );
  }
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});

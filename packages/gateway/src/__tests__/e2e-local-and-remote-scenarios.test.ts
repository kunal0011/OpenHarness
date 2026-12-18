import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvdServer } from "../../../../apps/envd/src/index";
import { EventBus, LaneScheduler } from "@harness/core";
import { JsonlTree, SqliteStore } from "@harness/storage";
import { GatewayServer } from "../server";

const DAEMON_TOKEN = "test-e2e-daemon-token";
const UI_CAP_TOKEN = "test-e2e-ui-cap-token";
const ENVD_TOKEN = "test-e2e-envd-secret-token";

const HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  Authorization: `Bearer ${DAEMON_TOKEN}`,
  "X-Harness-UI-Cap": UI_CAP_TOKEN,
};

async function runPtyCommand(
  baseUrl: string,
  ptyId: string,
  cmd: string,
  marker: string,
): Promise<{ live: string; replay: string }> {
  const wsUrl = `${baseUrl.replace(/^http:/, "ws:")}/ws/pty?id=${encodeURIComponent(ptyId)}`;
  const protocols = ["harness-v1", `bearer.${DAEMON_TOKEN}`];

  const collect = (send?: string, timeoutMs = 2500): Promise<string> =>
    new Promise((resolve, reject) => {
      let buf = "";
      const ws = new WebSocket(wsUrl, protocols);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        resolve(buf);
      }, timeoutMs);
      ws.onopen = () => {
        if (send) {
          ws.send(JSON.stringify({ type: "input", data: `${send}\r` }));
        }
      };
      ws.onmessage = (ev) => {
        const raw = typeof ev.data === "string" ? ev.data : "";
        try {
          const parsed = JSON.parse(raw) as { data?: string };
          if (typeof parsed.data === "string") buf += parsed.data;
        } catch {
          buf += raw;
        }
        if (send && buf.includes(marker)) {
          clearTimeout(timer);
          setTimeout(() => {
            try {
              ws.close();
            } catch {}
            resolve(buf);
          }, 150);
        }
      };
      ws.onerror = (err) => {
        clearTimeout(timer);
        reject(new Error(`PTY WS error: ${String(err)}`));
      };
    });

  const live = await collect(cmd, 3500);
  const replay = await collect(undefined, 1000);
  return { live, replay };
}

describe("Extensive Local & Remote Cloud (`envd`) Long-Running E2E Suite", () => {
  let rootDir: string;
  let hostWorkspace: string;
  let envdWorkspace: string;
  let dbPath: string;
  let store: SqliteStore;
  let envd: EnvdServer;
  let gateway: GatewayServer;
  let baseUrl: string;

  beforeAll(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "harness-e2e-local-remote-"));
    hostWorkspace = join(rootDir, "host-workspace");
    envdWorkspace = join(rootDir, "envd-workspace");
    dbPath = join(rootDir, "gateway.sqlite");
    mkdirSync(hostWorkspace, { recursive: true });
    mkdirSync(envdWorkspace, { recursive: true });

    envd = new EnvdServer({
      hostname: "127.0.0.1",
      port: 0,
      token: ENVD_TOKEN,
      workspaceDir: envdWorkspace,
    });
    await envd.start();

    store = new SqliteStore(dbPath);
    const eventBus = new EventBus();
    const laneScheduler = new LaneScheduler();
    const trees = new Map<string, JsonlTree>();
    const getTree = (sid: string) => {
      let t = trees.get(sid);
      if (!t) {
        t = new JsonlTree(join(rootDir, `${sid}.jsonl`));
        trees.set(sid, t);
      }
      return t;
    };

    // Deterministic AgentEngine stub simulating multi-turn & cancellable long-running turns
    const mockEngine = {
      getModelId: () => "openai-compatible/test-model",
      setModelId: () => {},
      runTurn: async (
        sessionId: string,
        input: string,
        opts: { abortSignal?: AbortSignal; workspaceDir?: string },
      ) => {
        if (input.includes("LONG_ABORTABLE_TURN")) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 10_000);
            opts.abortSignal?.addEventListener("abort", () => {
              clearTimeout(timer);
              const err = new Error("Turn aborted by user");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        const tree = getTree(sessionId);
        const turnId = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const parentId = store.getSession(sessionId)?.headEntryId ?? null;
        const userEntry = tree.appendEntry(parentId, {
          type: "message",
          message: { role: "user", content: input },
        });
        const asstEntry = tree.appendEntry(userEntry.id, {
          type: "message",
          message: {
            role: "assistant",
            content: `ACK(${opts.workspaceDir ?? "."}): ${input}`,
          },
        });
        store.updateSession(sessionId, { headEntryId: asstEntry.id });
        return {
          turnId,
          sessionId,
          output: `ACK(${opts.workspaceDir ?? "."}): ${input}`,
          status: "completed" as const,
        };
      },
    };

    gateway = new GatewayServer({
      hostname: "127.0.0.1",
      port: 0,
      daemonToken: DAEMON_TOKEN,
      uiCapabilityToken: UI_CAP_TOKEN,
      eventBus,
      laneScheduler,
      store,
      getTree,
      workspaceDir: hostWorkspace,
      agentEngine: mockEngine as unknown as never,
      spaceSandboxOptions: {
        envdEndpoint: {
          wsUrl: `ws://127.0.0.1:${envd.port}`,
          token: ENVD_TOKEN,
        },
      },
    });
    await gateway.start();
    baseUrl = `http://127.0.0.1:${gateway.port}`;
  });

  afterAll(async () => {
    await gateway?.stop().catch(() => {});
    await envd?.shutdown().catch(() => {});
    store?.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("health advertises live envd cloudSpaces capability", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      capabilities?: { cloudSpaces?: { available?: boolean; backend?: string } };
    };
    expect(body.capabilities?.cloudSpaces?.available).toBe(true);
    expect(body.capabilities?.cloudSpaces?.backend).toBe("envd");
  });

  test("LOCAL: multi-turn, long-running exec, mid-flight cancel (HTTP 200), fork isolation, PTY, and PathGuard", async () => {
    const createRes = await fetch(`${baseUrl}/api/sessions`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        title: "CI Local Long-Running",
        workspaceDir: hostWorkspace,
        metadata: { environment: "local" },
      }),
    });
    expect(createRes.status).toBe(201);
    const { session } = (await createRes.json()) as { session: { id: string } };
    const sid = session.id;

    // FS write/read/tree in host workspace
    const wRes = await fetch(`${baseUrl}/api/fs/write?sessionId=${sid}`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ path: "local_app.ts", content: "export const x = 42;\n" }),
    });
    expect(wRes.status).toBe(200);
    expect(existsSync(join(hostWorkspace, "local_app.ts"))).toBe(true);
    expect(existsSync(join(envdWorkspace, "local_app.ts"))).toBe(false);

    // Multi-turn + full-history fork (P0 #3)
    expect(
      (
        await fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
          method: "POST",
          headers: HEADERS,
          body: JSON.stringify({ input: "LOCAL_TURN_1" }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
          method: "POST",
          headers: HEADERS,
          body: JSON.stringify({ input: "LOCAL_TURN_2" }),
        })
      ).status,
    ).toBe(200);

    const forkRes = await fetch(`${baseUrl}/api/sessions/${sid}/fork`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ title: "CI Local Fork" }),
    });
    expect(forkRes.status).toBe(201);
    const { session: forked } = (await forkRes.json()) as { session: { id: string } };
    const forkMsgs = (await (
      await fetch(`${baseUrl}/api/sessions/${forked.id}/messages`, { headers: HEADERS })
    ).json()) as { messages: unknown[] };
    expect(forkMsgs.messages.length).toBe(4);

    // Long-running local streaming exec (2s)
    const t0 = Date.now();
    const exRes = await fetch(`${baseUrl}/api/sessions/${sid}/exec-user`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ command: "echo tick-1 && sleep 1 && echo tick-2" }),
    });
    const exJson = (await exRes.json()) as { ok: boolean; stdout: string };
    expect(exRes.status).toBe(200);
    expect(exJson.ok).toBe(true);
    expect(exJson.stdout).toContain("tick-2");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);

    // Mid-flight cancel returns 200 (never 500 - P0 #4)
    const turnPromise = fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ input: "LONG_ABORTABLE_TURN" }),
    });
    await Bun.sleep(150);
    const cancelRes = await fetch(`${baseUrl}/api/sessions/${sid}/cancel`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(cancelRes.status).toBe(200);
    const turnAfterCancel = await turnPromise;
    expect(turnAfterCancel.status).toBe(200);

    // Live local PTY + scrollback replay
    const ptyRes = await fetch(`${baseUrl}/api/pty`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ sessionId: sid }),
    });
    expect(ptyRes.status).toBe(201);
    const { session: pty } = (await ptyRes.json()) as { session: { id: string } };
    const { live, replay } = await runPtyCommand(
      baseUrl,
      pty.id,
      "echo LOCAL_CI_PTY_OK",
      "LOCAL_CI_PTY_OK",
    );
    expect(live).toContain("LOCAL_CI_PTY_OK");
    expect(replay).toContain("LOCAL_CI_PTY_OK");
    await fetch(`${baseUrl}/api/pty/${pty.id}`, { method: "DELETE", headers: HEADERS });

    // PathGuard traversal rejection
    const travRes = await fetch(
      `${baseUrl}/api/fs/read?sessionId=${sid}&path=../../etc/passwd`,
      { headers: HEADERS },
    );
    expect(travRes.status).toBe(403);
  });

  test("REMOTE CLOUD (`envd`): strict FS/exec isolation, secret stripping, multi-turn fork, cancel (HTTP 200), and sandboxed PTY", async () => {
    const createRes = await fetch(`${baseUrl}/api/sessions`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        title: "CI Remote Cloud Long-Running",
        metadata: { environment: "cloud" },
      }),
    });
    expect(createRes.status).toBe(201);
    const { session } = (await createRes.json()) as {
      session: { id: string; metadata?: Record<string, unknown> };
    };
    const sid = session.id;
    expect(session.metadata?.environment).toBe("cloud");
    expect(session.metadata?.cloudSandboxBackend).toBe("envd");

    // Write via ?sessionId= query param must route strictly to envd, NEVER hostWorkspace
    const wRes = await fetch(`${baseUrl}/api/fs/write?sessionId=${sid}`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ path: "cloud_only.ts", content: "export const cloud = true;\n" }),
    });
    expect(wRes.status).toBe(200);
    expect(existsSync(join(envdWorkspace, "cloud_only.ts"))).toBe(true);
    expect(existsSync(join(hostWorkspace, "cloud_only.ts"))).toBe(false);

    // Read & Tree from envd
    const rRes = await fetch(
      `${baseUrl}/api/fs/read?sessionId=${sid}&path=cloud_only.ts`,
      { headers: HEADERS },
    );
    expect(rRes.status).toBe(200);
    const rJson = (await rRes.json()) as { file: { content: string } };
    expect(rJson.file.content).toContain("cloud = true");

    const treeRes = await fetch(`${baseUrl}/api/fs/tree?sessionId=${sid}`, {
      headers: HEADERS,
    });
    expect(treeRes.status).toBe(200);
    const treeJson = (await treeRes.json()) as { nodes: Array<{ path: string }> };
    expect(treeJson.nodes.some((n) => n.path === "cloud_only.ts")).toBe(true);

    // /exec-user executes strictly inside envd (not host) & strips HARNESS_ENVD_TOKEN
    const exRes = await fetch(`${baseUrl}/api/sessions/${sid}/exec-user`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        command: 'echo cloud-1 && sleep 1 && echo cloud-2 && cat cloud_only.ts && echo TOK=${HARNESS_ENVD_TOKEN:-STRIPPED}',
      }),
    });
    expect(exRes.status).toBe(200);
    const exJson = (await exRes.json()) as { ok: boolean; stdout: string };
    expect(exJson.ok).toBe(true);
    expect(exJson.stdout).toContain("cloud-2");
    expect(exJson.stdout).toContain("cloud = true");
    expect(exJson.stdout).toContain("TOK=STRIPPED");

    // Multi-turn + full-history fork + mid-flight cancel (HTTP 200)
    await fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ input: "CLOUD_TURN_1" }),
    });
    await fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ input: "CLOUD_TURN_2" }),
    });

    const forkRes = await fetch(`${baseUrl}/api/sessions/${sid}/fork`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ title: "CI Cloud Fork" }),
    });
    expect(forkRes.status).toBe(201);
    const { session: forked } = (await forkRes.json()) as { session: { id: string } };
    const forkMsgs = (await (
      await fetch(`${baseUrl}/api/sessions/${forked.id}/messages`, { headers: HEADERS })
    ).json()) as { messages: unknown[] };
    expect(forkMsgs.messages.length).toBe(4);

    const abortTurn = fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ input: "LONG_ABORTABLE_TURN" }),
    });
    await Bun.sleep(150);
    await fetch(`${baseUrl}/api/sessions/${sid}/cancel`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect((await abortTurn).status).toBe(200);

    // Sandboxed Cloud PTY + scrollback replay
    const ptyRes = await fetch(`${baseUrl}/api/pty`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ sessionId: sid }),
    });
    expect(ptyRes.status).toBe(201);
    const { session: pty } = (await ptyRes.json()) as {
      session: { id: string; sandboxed?: boolean };
    };
    expect(pty.sandboxed).toBe(true);
    const { live } = await runPtyCommand(
      baseUrl,
      pty.id,
      "echo REMOTE_CI_PTY_OK",
      "REMOTE_CI_PTY_OK",
    );
    expect(live).toContain("REMOTE_CI_PTY_OK");
    await fetch(`${baseUrl}/api/pty/${pty.id}`, { method: "DELETE", headers: HEADERS });

    // Traversal guard on remote envd
    const travRes = await fetch(
      `${baseUrl}/api/fs/read?sessionId=${sid}&path=../../etc/passwd`,
      { headers: HEADERS },
    );
    expect(travRes.ok).toBe(false);
  });
});

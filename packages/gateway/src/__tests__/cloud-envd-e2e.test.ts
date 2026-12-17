import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, SpaceManager, TaskRegistry } from "@harness/core";
import { createEnvdWssExecClient, type SpaceSandboxSession } from "@harness/sandbox";
import { LocalSqliteStorageAdapter, SqliteStore } from "@harness/storage";
import { EnvdServer } from "../../../../apps/envd/src/index";
import { AuthMiddleware } from "../auth-middleware";
import { GatewayServer } from "../server";

describe("Phase 1 Remote Cloud E2E: GatewayServer (cloudMode) <-> live apps/envd", () => {
  const tempDirs: string[] = [];
  const envdServers: EnvdServer[] = [];
  const gateways: GatewayServer[] = [];

  afterEach(async () => {
    while (gateways.length > 0) {
      await gateways.pop()?.stop();
    }
    while (envdServers.length > 0) {
      await envdServers.pop()?.shutdown();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("boots real EnvdServer + Cloud Gateway, verifies WSS exec, secret guards, Space lifecycle, and tenant isolation", async () => {
    const root = mkdtempSync(join(tmpdir(), "harness-cloud-envd-e2e-"));
    tempDirs.push(root);
    const sandboxWorkspace = join(root, "sandbox-workspace");
    mkdirSync(sandboxWorkspace, { recursive: true });
    writeFileSync(join(sandboxWorkspace, "hello.txt"), "hello-from-remote-sandbox\n");

    const envdToken = "e2e-envd-secret-token-123456";
    const envd = new EnvdServer({
      token: envdToken,
      hostname: "127.0.0.1",
      port: 0,
      workspaceDir: sandboxWorkspace,
    });
    await envd.start();
    envdServers.push(envd);
    const envdUrl = `http://127.0.0.1:${envd.port}`;
    const envdWsUrl = `ws://127.0.0.1:${envd.port}`;

    // 1. Verify EnvdServer rejects unauthenticated requests (fail-closed)
    const unauthList = await fetch(`${envdUrl}/fs/list`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(unauthList.status).toBe(401);

    // 2. Verify authenticated WSS exec client runs real commands inside EnvdServer
    const wssClient = createEnvdWssExecClient({
      url: envdWsUrl,
      token: envdToken,
    });
    const execRes = await wssClient.exec("echo remote-envd-ok && cat hello.txt", {
      cwd: sandboxWorkspace,
      timeoutMs: 10_000,
    });
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdout).toContain("remote-envd-ok");
    expect(execRes.stdout).toContain("hello-from-remote-sandbox");

    // 3. Verify EnvdServer protects secret paths (.env) from sandbox API writes
    const secretWrite = await fetch(`${envdUrl}/fs/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${envdToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path: ".env", content: "SECRET=1" }),
    });
    expect(secretWrite.status).toBeGreaterThanOrEqual(400);
    expect(secretWrite.status).toBeLessThan(500);

    // 4. Boot real Cloud GatewayServer wired to live EnvdServer
    const eventBus = new EventBus();
    const store = new SqliteStore(join(root, "cloud-e2e.db"));
    const storageAdapter = new LocalSqliteStorageAdapter(store);
    const spaceManager = new SpaceManager({ store: storageAdapter });
    const taskRegistry = new TaskRegistry({ store: storageAdapter });
    const authMiddleware = new AuthMiddleware({
      spaceManager,
      verifyJwt: async (token) => {
        if (token === "jwt-alice") {
          return { sub: "alice", email: "alice@novalo.in", exp: Math.floor(Date.now() / 1000) + 3600 };
        }
        if (token === "jwt-bob") {
          return { sub: "bob", email: "bob@novalo.in", exp: Math.floor(Date.now() / 1000) + 3600 };
        }
        throw new Error("Invalid JWT");
      },
    });

    const server = new GatewayServer({
      port: 0,
      hostname: "127.0.0.1",
      cloudMode: true,
      workspaceDir: sandboxWorkspace,
      eventBus,
      storageAdapter,
      spaceManager,
      taskRegistry,
      authMiddleware,
      spaceSandboxFactory: async ({ spaceId, sessionId }) =>
        ({
          spaceId,
          sessionId,
          workspaceDir: sandboxWorkspace,
          backend: "docker" as const,
          getStatus: () => ({
            spaceId,
            sessionId,
            backend: "docker" as const,
            workspaceDir: sandboxWorkspace,
            ready: true,
            repoCloned: false,
          }),
          exec: async (cmd: string) => {
            const r = await wssClient.exec(cmd, { cwd: sandboxWorkspace, timeoutMs: 10_000 });
            return { ...r, backend: "docker" as const };
          },
          readFile: async (relPath: string) => {
            const res = await fetch(
              `${envdUrl}/fs/read?path=${encodeURIComponent(relPath)}`,
              { headers: { Authorization: `Bearer ${envdToken}` } },
            );
            const data = (await res.json()) as { content?: string };
            return data.content ?? "";
          },
          writeFile: async (relPath: string, content: string) => {
            await fetch(`${envdUrl}/fs/write`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${envdToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ path: relPath, content }),
            });
          },
          dispose: async () => {},
        }) as unknown as SpaceSandboxSession,
    });
    gateways.push(server);
    const { url } = await server.start();

    // 5. Verify /health reports cloudSpaces available
    const health = (await (await fetch(`${url}/health`)).json()) as {
      ok: boolean;
      capabilities?: { cloudSpaces?: { available?: boolean } };
    };
    expect(health.ok).toBe(true);
    expect(health.capabilities?.cloudSpaces?.available).toBe(true);

    // 6. Verify Alice can create a Cloud Space and Bob is blocked (403)
    const createSpaceRes = await fetch(`${url}/api/spaces`, {
      method: "POST",
      headers: {
        Authorization: "Bearer jwt-alice",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Alice Cloud Repo" }),
    });
    expect(createSpaceRes.status).toBe(201);
    const createdSpace = (await createSpaceRes.json()) as {
      ok: boolean;
      space: { spaceId: string };
    };
    expect(createdSpace.ok).toBe(true);
    const spaceId = createdSpace.space.spaceId;

    const bobReadRes = await fetch(`${url}/api/spaces/${encodeURIComponent(spaceId)}`, {
      headers: { Authorization: "Bearer jwt-bob" },
    });
    expect(bobReadRes.status).toBe(403);

    // 7. Verify host shell /exec-user is permanently disabled in cloud mode
    const execUserRes = await fetch(`${url}/api/sessions/sess-alice/exec-user`, {
      method: "POST",
      headers: {
        Authorization: "Bearer jwt-alice",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ command: "id" }),
    });
    expect(execUserRes.status).toBe(403);

    // 8. Verify file written via EnvdServer persists cleanly in sandboxWorkspace
    const fsWriteRes = await fetch(`${envdUrl}/fs/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${envdToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path: "created-by-cloud.txt", content: "cloud-ok\n" }),
    });
    expect(fsWriteRes.status).toBe(200);
    expect(readFileSync(join(sandboxWorkspace, "created-by-cloud.txt"), "utf8")).toBe(
      "cloud-ok\n",
    );
  });
});

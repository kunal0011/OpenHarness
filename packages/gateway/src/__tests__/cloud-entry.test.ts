import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  EventBus,
  SpaceManager,
  TaskRegistry,
  type ToolRegistryLike,
} from "@harness/core";
import type { SpaceSandboxSession } from "@harness/sandbox";
import { CloudStorageAdapter, LocalSqliteStorageAdapter, SqliteStore } from "@harness/storage";
import {
  CloudGatewayConfigError,
  createCloudGatewayFromEnv,
} from "../cloud-entry";
import { AuthMiddleware } from "../auth-middleware";
import { GatewayServer } from "../server";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const activeServers: GatewayServer[] = [];
const activeStores: SqliteStore[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()?.stop();
  }
  while (activeStores.length > 0) {
    activeStores.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function signTestJwt(
  payload: Record<string, unknown>,
  secret: string,
  headerOverride: Record<string, unknown> = { alg: "HS256", typ: "JWT" },
): string {
  const header = Buffer.from(JSON.stringify(headerOverride)).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  if (headerOverride.alg === "none") {
    return `${header}.${body}.`;
  }
  const sig = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

function createMockGcpFetch() {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("metadata.google.internal")) {
      return new Response(JSON.stringify({ access_token: "mock-gcp-token" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes(":runQuery")) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;
}

describe("E14-S07: createCloudGatewayFromEnv", () => {
  test("fails fast with CloudGatewayConfigError when auth env vars are missing", async () => {
    await expect(
      createCloudGatewayFromEnv({
        HARNESS_FIRESTORE_PROJECT_ID: "demo-project",
        HARNESS_GCS_BUCKET: "demo-bucket",
        HARNESS_TOKEN_VAULT_KEY: "test-vault-secret",
      }),
    ).rejects.toBeInstanceOf(CloudGatewayConfigError);
  });

  test("fails fast with CloudGatewayConfigError when GCP storage env vars are missing in cloud mode", async () => {
    await expect(
      createCloudGatewayFromEnv({
        HARNESS_DAEMON_TOKEN: "secret-token",
        HARNESS_TOKEN_VAULT_KEY: "test-vault-secret",
      }),
    ).rejects.toBeInstanceOf(CloudGatewayConfigError);
  });

  test("fails fast with CloudGatewayConfigError when HARNESS_TOKEN_VAULT_KEY is missing (V4-E08-S02)", async () => {
    await expect(
      createCloudGatewayFromEnv({
        HARNESS_DAEMON_TOKEN: "secret-token",
        HARNESS_FIRESTORE_PROJECT_ID: "demo-project",
        HARNESS_GCS_BUCKET: "demo-bucket",
      }),
    ).rejects.toBeInstanceOf(CloudGatewayConfigError);
  });

  test("wires AgentEngine, AuthMiddleware, CloudStorageAdapter (REST Firestore+GCS), and GCP Spot/Cloud Run Job providers without SQLite split-brain", async () => {
    const stateDir = makeTempDir("harness-cloud-gw-");
    const jwtSecret = "super-secret-jwt-key";

    const mockModel = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: "cloud ok" });
            controller.enqueue({ type: "text-end", id: "t1" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 2, text: 2, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      }),
    });

    const mockFetch = createMockGcpFetch();

    const runtime = await createCloudGatewayFromEnv(
      {
        HARNESS_STATE_DIR: stateDir,
        HARNESS_WORKSPACE_DIR: stateDir,
        HARNESS_DAEMON_TOKEN: "cloud-bearer-token",
        HARNESS_JWT_SECRET: jwtSecret,
        HARNESS_JWT_ISSUER: "https://auth.harness.dev",
        HARNESS_JWT_AUDIENCE: "harness-cloud",
        HARNESS_TOKEN_VAULT_KEY: "cloud-test-vault-encryption-key-32b",
        HARNESS_FIRESTORE_PROJECT_ID: "my-gcp-proj",
        HARNESS_GCS_BUCKET: "my-harness-bucket",
        HARNESS_GCE_ZONE: "us-central1-a",
        HARNESS_CLOUD_RUN_REGION: "us-central1",
        PORT: "0",
      },
      {
        model: mockModel,
        fetchFn: mockFetch,
      },
    );

    try {
      expect(runtime.engine).toBeDefined();
      expect(runtime.authMiddleware).toBeDefined();
      expect(runtime.storageAdapter).toBeInstanceOf(CloudStorageAdapter);
      expect(runtime.store).toBeUndefined();
      expect(existsSync(join(stateDir, "state.db"))).toBe(false);
      expect(runtime.gceSpotProvider).toBeDefined();
      expect(runtime.cloudRunJobProvider).toBeDefined();

      // Valid HS256 JWT with exp, nbf, iss, aud, and agentRole
      const nowSec = Math.floor(Date.now() / 1000);
      const validJwt = signTestJwt(
        {
          sub: "user-123",
          exp: nowSec + 3600,
          nbf: nowSec - 10,
          iss: "https://auth.harness.dev",
          aud: "harness-cloud",
          agentRole: "ResearchAgent",
        },
        jwtSecret,
      );
      const actor = await runtime.authMiddleware!.authenticateBearer(
        `Bearer ${validJwt}`,
      );
      expect(actor.userId).toBe("user-123");
      expect(actor.agentRole).toBe("ResearchAgent");

      // Strict JWT rejections: alg=none, alg=RS256, missing exp, future nbf, bad iss, bad aud, bad sig
      await expect(
        runtime.authMiddleware!.authenticateBearer(
          `Bearer ${signTestJwt({ sub: "u", exp: nowSec + 60, iss: "https://auth.harness.dev", aud: "harness-cloud" }, jwtSecret, { alg: "none", typ: "JWT" })}`,
        ),
      ).rejects.toThrow();
      await expect(
        runtime.authMiddleware!.authenticateBearer(
          `Bearer ${signTestJwt({ sub: "u", exp: nowSec + 60, iss: "https://auth.harness.dev", aud: "harness-cloud" }, jwtSecret, { alg: "RS256", typ: "JWT" })}`,
        ),
      ).rejects.toThrow();
      await expect(
        runtime.authMiddleware!.authenticateBearer(
          `Bearer ${signTestJwt({ sub: "u", iss: "https://auth.harness.dev", aud: "harness-cloud" }, jwtSecret)}`,
        ),
      ).rejects.toThrow();
      await expect(
        runtime.authMiddleware!.authenticateBearer(
          `Bearer ${signTestJwt({ sub: "u", exp: nowSec + 600, nbf: nowSec + 300, iss: "https://auth.harness.dev", aud: "harness-cloud" }, jwtSecret)}`,
        ),
      ).rejects.toThrow();
      await expect(
        runtime.authMiddleware!.authenticateBearer(
          `Bearer ${signTestJwt({ sub: "u", exp: nowSec + 60, iss: "https://wrong.issuer", aud: "harness-cloud" }, jwtSecret)}`,
        ),
      ).rejects.toThrow();
      await expect(
        runtime.authMiddleware!.authenticateBearer(
          `Bearer ${signTestJwt({ sub: "u", exp: nowSec + 60, iss: "https://auth.harness.dev", aud: "wrong-aud" }, jwtSecret)}`,
        ),
      ).rejects.toThrow();

      // Expired or tampered JWT fails closed
      const badJwt = signTestJwt(
        { sub: "user-123", exp: nowSec + 3600 },
        "wrong-secret",
      );
      await expect(
        runtime.authMiddleware!.authenticateBearer(`Bearer ${badJwt}`),
      ).rejects.toThrow();

      // Server starts cleanly and responds on /health
      const started = await runtime.server.start();
      const healthRes = await fetch(`http://127.0.0.1:${started.port}/health`);
      expect(healthRes.status).toBe(200);
    } finally {
      await runtime.close();
    }
  });

  test("V4-E02-S01 & S03: enforces global JWT-only auth, tenant ACLs, permission WS isolation, and SpaceSandboxSession routing in cloudMode", async () => {
    const dir = makeTempDir("harness-cloud-acl-");
    const store = new SqliteStore(join(dir, "adapter.db"));
    activeStores.push(store);
    const storageAdapter = new LocalSqliteStorageAdapter(store);
    const spaceManager = new SpaceManager({ store: storageAdapter });
    const taskRegistry = new TaskRegistry({ store: storageAdapter });
    const eventBus = new EventBus();

    const authMiddleware = new AuthMiddleware({
      spaceManager,
      verifyJwt: async (token) => {
        if (token === "jwt-alice") {
          return { sub: "alice", exp: Math.floor(Date.now() / 1000) + 3600 };
        }
        if (token === "jwt-bob") {
          return { sub: "bob", exp: Math.floor(Date.now() / 1000) + 3600 };
        }
        throw new Error("Invalid JWT");
      },
    });

    const sandboxCalls: Array<{ op: string; arg: string }> = [];
    let disposedCount = 0;
    const mockSandbox = {
      spaceId: "sp-cloud",
      sessionId: "sess-alice",
      workspaceDir: "/sandbox/ws",
      backend: "docker" as const,
      getStatus: () => ({
        spaceId: "sp-cloud",
        sessionId: "sess-alice",
        backend: "docker" as const,
        workspaceDir: "/sandbox/ws",
        ready: true,
        repoCloned: false,
      }),
      exec: async (cmd: string) => {
        sandboxCalls.push({ op: "exec", arg: cmd });
        return {
          exitCode: 0,
          stdout: `sandbox:${cmd}\n`,
          stderr: "",
          timedOut: false,
          backend: "docker" as const,
        };
      },
      readFile: async (relPath: string) => {
        sandboxCalls.push({ op: "readFile", arg: relPath });
        return `sandbox-content:${relPath}`;
      },
      writeFile: async (relPath: string, content: string) => {
        sandboxCalls.push({ op: "writeFile", arg: `${relPath}=${content}` });
      },
      dispose: async () => {
        disposedCount += 1;
      },
    } as unknown as SpaceSandboxSession;

    const baseToolRegistry: ToolRegistryLike = {
      list: () => [
        {
          name: "bash",
          description: "Run bash command",
          inputSchema: {},
          execute: async () => {
            throw new Error("Host bash must never execute for cloud sessions");
          },
        },
        {
          name: "read",
          description: "Read file",
          inputSchema: {},
          execute: async () => {
            throw new Error("Host read must never execute for cloud sessions");
          },
        },
      ],
      get: (name: string) => baseToolRegistry.list().find((t) => t.name === name),
    };

    const server = new GatewayServer({
      port: 0,
      hostname: "127.0.0.1",
      cloudMode: true,
      workspaceDir: dir,
      eventBus,
      storageAdapter,
      spaceManager,
      taskRegistry,
      authMiddleware,
      toolRegistry: baseToolRegistry,
      spaceSandboxFactory: async () => mockSandbox,
      onTurn: async () => ({ ok: true }),
    });
    activeServers.push(server);
    const { url } = await server.start();
    const wsUrl = url.replace("http://", "ws://");

    // 1. Unauthenticated requests fail closed across HTTP, SSE, WS, PTY (even without daemonToken!)
    expect((await fetch(`${url}/health`)).status).toBe(200);
    expect((await fetch(`${url}/api/sessions`)).status).toBe(401);
    expect((await fetch(`${url}/api/sessions?token=jwt-alice`)).status).toBe(401);
    expect((await fetch(`${url}/event?sessionId=sess-alice`)).status).toBe(401);

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${wsUrl}/ws?token=jwt-alice`);
        ws.onopen = () => {
          ws.close();
          resolve();
        };
        ws.onerror = () => reject(new Error("Rejected"));
      }),
    ).rejects.toThrow();

    // 2. Privileged host mutations fail closed (403) in cloudMode without uiCapabilityToken
    const aliceHeaders = {
      Authorization: "Bearer jwt-alice",
      "content-type": "application/json",
    };
    const bobHeaders = {
      Authorization: "Bearer jwt-bob",
      "content-type": "application/json",
    };

    expect(
      (
        await fetch(`${url}/api/workspace`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({ workspaceDir: dir }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${url}/api/secrets/reload`, {
          method: "POST",
          headers: aliceHeaders,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${url}/api/models/ollama-host`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({ host: "http://127.0.0.1:11434" }),
        })
      ).status,
    ).toBe(403);

    // 3. Alice creates an environment="cloud" session
    const createRes = await fetch(`${url}/api/sessions`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        id: "sess-alice",
        title: "Alice Cloud Session",
        environment: "cloud",
      }),
    });
    expect(createRes.status).toBe(201);

    // exec-user disabled in cloudMode
    expect(
      (
        await fetch(`${url}/api/sessions/sess-alice/exec-user`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({ command: "id" }),
        })
      ).status,
    ).toBe(403);

    // 4. Tenant isolation: Bob cannot read, list, turn, FS-access, or PTY-create Alice's session
    const bobList = (await (
      await fetch(`${url}/api/sessions`, { headers: bobHeaders })
    ).json()) as { sessions: Array<{ id: string }> };
    expect(bobList.sessions.some((s) => s.id === "sess-alice")).toBe(false);

    expect(
      (await fetch(`${url}/api/sessions/sess-alice`, { headers: bobHeaders })).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${url}/api/sessions/sess-alice/turns`, {
          method: "POST",
          headers: bobHeaders,
          body: JSON.stringify({ input: "hijack" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${url}/api/fs/read?sessionId=sess-alice&path=app.ts`, {
          headers: bobHeaders,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${url}/api/pty`, {
          method: "POST",
          headers: bobHeaders,
          body: JSON.stringify({ sessionId: "sess-alice" }),
        })
      ).status,
    ).toBe(403);

    // 5. Alice FS and cloud PTY route cleanly through SpaceSandboxSession
    const writeFs = await fetch(`${url}/api/fs/write`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        sessionId: "sess-alice",
        path: "app.ts",
        content: "export const ok = true;\n",
      }),
    });
    expect(writeFs.status).toBe(200);
    const readFs = await fetch(
      `${url}/api/fs/read?sessionId=sess-alice&path=app.ts`,
      { headers: aliceHeaders },
    );
    expect(readFs.status).toBe(200);
    const readBody = (await readFs.json()) as { file: { content: string } };
    expect(readBody.file.content).toBe("sandbox-content:app.ts");
    expect(sandboxCalls.some((c) => c.op === "writeFile")).toBe(true);
    expect(sandboxCalls.some((c) => c.op === "readFile")).toBe(true);

    const ptyCreate = await fetch(`${url}/api/pty`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ sessionId: "sess-alice", shell: "/bin/sh" }),
    });
    expect(ptyCreate.status).toBe(201);
    const ptyInfo = (await ptyCreate.json()) as {
      session: { id: string; sandboxed: boolean };
    };
    expect(ptyInfo.session.sandboxed).toBe(true);

    // Bob cannot attach to Alice's PTY over WS
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(
          `${wsUrl}/ws/pty?id=${ptyInfo.session.id}`,
          ["bearer.jwt-bob"],
        );
        ws.onopen = () => {
          ws.close();
          resolve();
        };
        ws.onerror = () => reject(new Error("Forbidden PTY"));
      }),
    ).rejects.toThrow();

    // Alice attaches to cloud PTY over WS and runs command inside SpaceSandboxSession
    const ptyOut = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(
        `${wsUrl}/ws/pty?id=${ptyInfo.session.id}`,
        ["bearer.jwt-alice"],
      );
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("Cloud PTY timeout"));
      }, 3000);
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "input", data: "whoami\n" }));
      };
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type?: string; data?: string };
        if (msg.type === "output" && msg.data?.includes("sandbox:whoami")) {
          clearTimeout(timer);
          ws.close();
          resolve(msg.data);
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("Alice cloud PTY failed"));
      };
    });
    expect(ptyOut).toContain("sandbox:whoami");

    // 6. requestPermission delivers ONLY to Alice's WS, never Bob's, and rejects Bob's resolution
    const aliceFrames: Array<Record<string, unknown>> = [];
    const bobFrames: Array<Record<string, unknown>> = [];
    const aliceWs = new WebSocket(`${wsUrl}/ws`, ["bearer.jwt-alice"]);
    const bobWs = new WebSocket(`${wsUrl}/ws`, ["bearer.jwt-bob"]);
    await Promise.all([
      new Promise<void>((res) => {
        aliceWs.onopen = () => res();
      }),
      new Promise<void>((res) => {
        bobWs.onopen = () => res();
      }),
    ]);
    aliceWs.onmessage = (ev) => {
      aliceFrames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
    bobWs.onmessage = (ev) => {
      bobFrames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };

    const permPromise = server.requestPermission({
      requestId: "perm-cloud-1",
      sessionId: "sess-alice",
      turnId: "turn-1",
      toolName: "bash",
      args: { command: "ls" },
      skipEventBusEmit: true,
    });
    await Bun.sleep(40);
    expect(
      aliceFrames.some(
        (f) => f.type === "permission.request" && f.requestId === "perm-cloud-1",
      ),
    ).toBe(true);
    expect(
      bobFrames.some(
        (f) => f.type === "permission.request" && f.requestId === "perm-cloud-1",
      ),
    ).toBe(false);

    // Bob's HTTP & WS permission resolutions are rejected (403)
    expect(
      (
        await fetch(`${url}/api/permissions/perm-cloud-1`, {
          method: "POST",
          headers: bobHeaders,
          body: JSON.stringify({ decision: "allow" }),
        })
      ).status,
    ).toBe(403);
    bobWs.send(
      JSON.stringify({
        type: "permission.response",
        requestId: "perm-cloud-1",
        decision: "allow",
      }),
    );
    await Bun.sleep(25);
    expect(
      bobFrames.some((f) => f.type === "error" && f.status === 403),
    ).toBe(true);

    // Alice resolves cleanly
    expect(
      (
        await fetch(`${url}/api/permissions/perm-cloud-1`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({ decision: "allow" }),
        })
      ).status,
    ).toBe(200);
    expect(await permPromise).toBe("allow");
    aliceWs.close();
    bobWs.close();

    // 7. Deleting cloud session disposes SpaceSandboxSession
    const delRes = await fetch(`${url}/api/sessions/sess-alice`, {
      method: "DELETE",
      headers: aliceHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(disposedCount).toBe(1);
  });

  test("Gate 1/2 regression: HARNESS_APP_CONFIG_JSON, cloud toolRegistry+approvalPolicy execution, cross-tenant 403s, POSIX single-quoted fs/tree, and fork ownerUserId", async () => {
    const dir = makeTempDir("harness-cloud-r-suite-");
    const wsDir = join(dir, "cloud-ws");
    const jwtSecret = "gate-regression-jwt-secret-12345";
    const sandboxCalls: Array<{ op: string; arg?: string }> = [];

    const toolMockModel = new MockLanguageModelV3({
      modelId: "mock/cloud-r",
      doStream: async () => {
        if (sandboxCalls.some((c) => c.arg === "echo cloud-tool-ok")) {
          return {
            stream: new ReadableStream({
              start(ctrl) {
                ctrl.enqueue({ type: "stream-start", warnings: [] } as never);
                ctrl.enqueue({ type: "text-start", id: "t1" } as never);
                ctrl.enqueue({ type: "text-delta", id: "t1", delta: "cloud done" } as never);
                ctrl.enqueue({ type: "text-end", id: "t1" } as never);
                ctrl.enqueue({
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: {
                    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 2, text: 2, reasoning: 0 },
                  },
                } as never);
                ctrl.close();
              },
            }),
          };
        }
        return {
          stream: new ReadableStream({
            start(ctrl) {
              ctrl.enqueue({ type: "stream-start", warnings: [] } as never);
              ctrl.enqueue({
                type: "tool-call",
                toolCallId: "tc-cloud-bash-1",
                toolName: "bash",
                input: JSON.stringify({ command: "echo cloud-tool-ok" }),
              } as never);
              ctrl.enqueue({
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage: {
                  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
              } as never);
              ctrl.close();
            },
          }),
        };
      },
    });

    const runtime = await createCloudGatewayFromEnv(
      {
        PORT: "0",
        HARNESS_STORAGE_MODE: "sqlite",
        HARNESS_STATE_DIR: dir,
        HARNESS_APP_CONFIG_JSON: JSON.stringify({
          workspaceDir: wsDir,
          HARNESS_JWT_SECRET: jwtSecret,
          HARNESS_TOKEN_VAULT_KEY: "vault-key-regression",
          uiCapToken: "cap-secret-1",
        }),
      },
      {
        fetchFn: createMockGcpFetch(),
        model: toolMockModel,
      },
    );
    activeServers.push(runtime.server);

    const { url } = await runtime.server.start();
    const wsUrl = url.replace("http://", "ws://");
    const aliceToken = signTestJwt(
      { sub: "alice", email: "alice@harness.dev", exp: Math.floor(Date.now() / 1000) + 3600 },
      jwtSecret,
    );
    const bobToken = signTestJwt(
      { sub: "bob", email: "bob@harness.dev", exp: Math.floor(Date.now() / 1000) + 3600 },
      jwtSecret,
    );
    const aliceHeaders = {
      Authorization: `Bearer ${aliceToken}`,
      "x-harness-ui-cap": "cap-secret-1",
      "content-type": "application/json",
    };
    const bobHeaders = {
      Authorization: `Bearer ${bobToken}`,
      "x-harness-ui-cap": "cap-secret-1",
      "content-type": "application/json",
    };

    try {
      expect(existsSync(wsDir)).toBe(true);
      expect(runtime.server.approvalPolicy).toBeDefined();
      expect(runtime.engine).toBeDefined();

      // Alice creates a cloud session -> workspaceDir escape to "/etc" fails closed (403)
      const escapeRes = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: bobHeaders,
        body: JSON.stringify({
          id: "sess-escape",
          workspaceDir: "/etc",
          metadata: { environment: "cloud" },
        }),
      });
      expect(escapeRes.status).toBe(403);

      const createAlice = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({
          id: "sess-alice-r",
        }),
      });
      expect(createAlice.status).toBe(201);

      // Non-admin GET /api/workspace does not leak host container workspaceDir in cloudMode
      const wsInfoRes = await fetch(`${url}/api/workspace?sessionId=sess-alice-r`, {
        headers: aliceHeaders,
      });
      expect(wsInfoRes.status).toBe(200);
      const wsInfoJson = (await wsInfoRes.json()) as { workspaceDir?: string | null };
      expect(wsInfoJson.workspaceDir).toBeNull();

      // Create checkpoint then fork with checkpointId -> preserves ownerUserId = "alice"
      const cp = await runtime.checkpointManager.createCheckpoint({
        sessionId: "sess-alice-r",
        entryId: "entry-1",
        preTurnCommitHash: "pre-1",
        promptPreview: "cloud cp",
      });
      const forkRes = await fetch(`${url}/api/sessions/sess-alice-r/fork`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ checkpointId: cp.id, title: "Forked Cloud" }),
      });
      expect(forkRes.status).toBe(201);
      const forkJson = (await forkRes.json()) as {
        session: { metadata?: { ownerUserId?: string } };
      };
      expect(forkJson.session.metadata?.ownerUserId).toBe("alice");

      // Cross-tenant / non-admin restrictions -> 403 across all sensitive endpoints
      for (const [method, path, body] of [
        ["POST", "/api/mode", { mode: "full_auto", sessionId: "sess-alice-r" }],
        ["POST", "/api/mode", { mode: "full_auto" }],
        ["POST", "/api/model", { modelId: "openai/gpt-4o", sessionId: "sess-alice-r" }],
        ["POST", "/api/model", { modelId: "openai/gpt-4o" }],
        ["POST", "/api/effort", { effort: "high", sessionId: "sess-alice-r" }],
        ["POST", "/api/effort", { effort: "high" }],
        ["POST", "/api/plan-mode", { mode: "plan", sessionId: "sess-alice-r" }],
        ["POST", "/api/plan-mode", { mode: "plan" }],
        ["GET", "/api/pairing", undefined],
        ["POST", "/api/pairing/approve", { code: "123456" }],
        ["POST", "/api/pairing/revoke", { channel: "cli", peerId: "p1" }],
        ["GET", "/api/swarms", undefined],
        ["POST", "/api/models/test", { provider: "ollama" }],
      ] as const) {
        const res = await fetch(`${url}${path}`, {
          method,
          headers: bobHeaders,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        expect(res.status).toBe(403);
      }

      // Cross-tenant /ws without sessionId cannot invoke canvas.rpc or read uncreated sessionId
      const bobWsFrames: Array<Record<string, unknown>> = [];
      const bobWs2 = new WebSocket(`${wsUrl}/ws`, ["harness-v1", `bearer.${bobToken}`]);
      await new Promise<void>((res, rej) => {
        bobWs2.onopen = () => res();
        bobWs2.onerror = () => rej(new Error("bobWs2 failed"));
      });
      bobWs2.onmessage = (ev) => {
        bobWsFrames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      };
      bobWs2.send(
        JSON.stringify({
          type: "canvas.rpc",
          canvasId: "c1",
          sessionId: "sess-alice-r",
          frame: { jsonrpc: "2.0", id: 1, method: "ping" },
        }),
      );
      bobWs2.send(
        JSON.stringify({
          type: "canvas.rpc",
          canvasId: "c1",
          frame: { jsonrpc: "2.0", id: 2, method: "ping" },
        }),
      );
      await Bun.sleep(40);
      const err403Count = bobWsFrames.filter(
        (f) => f.type === "error" && f.status === 403,
      ).length;
      expect(err403Count).toBeGreaterThanOrEqual(2);
      bobWs2.close();

      // Uncreated sessionId on /ws in non-admin JWT mode is rejected (close or 403)
      await expect(
        new Promise<void>((res, rej) => {
          const ws = new WebSocket(`${wsUrl}/ws?sessionId=uncreated-foreign`, [
            "harness-v1",
            `bearer.${bobToken}`,
          ]);
          ws.onopen = () => {
            ws.close();
            res();
          };
          ws.onerror = () => rej(new Error("Rejected uncreated sessionId WS"));
        }),
      ).rejects.toThrow();
    } finally {
      await runtime.close();
    }

    // Separate cloudSessionSandboxes + toolRegistry + approvalPolicy + POSIX single-quoting fs/tree test
    const sbDir = makeTempDir("harness-cloud-sb-exec-");
    const sbStore = new SqliteStore(join(sbDir, "sb.sqlite"));
    activeStores.push(sbStore);
    const sbAdapter = new LocalSqliteStorageAdapter(sbStore);
    const sbSpaceMgr = new SpaceManager({ store: sbAdapter });
    const sbAuth = new AuthMiddleware({
      spaceManager: sbSpaceMgr,
      verifyJwt: async (tok) =>
        tok === aliceToken ? { sub: "alice", email: "alice@harness.dev" } : Promise.reject(new Error("401")),
    });
    const sbCalls: string[] = [];
    const sbRegistry: ToolRegistryLike = {
      list: () => [
        {
          name: "bash",
          description: "Run shell command",
          inputSchema: z.object({ command: z.string() }),
          permission: "allow",
          isReadOnly: false,
          execute: async () => "host-never",
        },
      ],
      get: (name: string) => sbRegistry.list().find((t) => t.name === name),
    };
    const { AgentEngine } = await import("@harness/core");
    const { ApprovalPolicyEngine } = await import("@harness/sandbox");
    const sbEngine = new AgentEngine({
      model: toolMockModel,
      store: sbAdapter,
    });
    const sbApproval = new ApprovalPolicyEngine({ sandboxActive: true });
    sbApproval.setMode("full_auto");
    const sbServer = new GatewayServer({
      port: 0,
      hostname: "127.0.0.1",
      cloudMode: true,
      workspaceDir: sbDir,
      storageAdapter: sbAdapter,
      spaceManager: sbSpaceMgr,
      authMiddleware: sbAuth,
      agentEngine: sbEngine,
      toolRegistry: sbRegistry,
      approvalPolicy: sbApproval,
      spaceSandboxFactory: async ({ sessionId }) =>
        ({
          sessionId,
          spaceId: "default",
          workspaceDir: "/sandbox/workspace",
          isAlive: () => true,
          getStatus: () => ({ backend: "gce-spot", ready: true }),
          exec: async (cmd: string) => {
            sbCalls.push(cmd);
            sandboxCalls.push({ op: "exec", arg: cmd });
            return { exitCode: 0, stdout: "d\tsafe\n", stderr: "", timedOut: false };
          },
          readFile: async () => "",
          writeFile: async () => {},
          dispose: async () => {},
        }) as unknown as SpaceSandboxSession,
    });
    activeServers.push(sbServer);
    const { url: sbUrl } = await sbServer.start();
    const sbCreate = await fetch(`${sbUrl}/api/sessions`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ id: "sess-sb-1", metadata: { environment: "cloud" } }),
    });
    expect(sbCreate.status).toBe(201);

    const sbTurn = await fetch(`${sbUrl}/api/sessions/sess-sb-1/turns`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ input: "run echo", permissionCeiling: "allow" }),
    });
    expect(sbTurn.status).toBe(200);
    expect(sbCalls.includes("echo cloud-tool-ok")).toBe(true);

    const sbTree = await fetch(
      `${sbUrl}/api/fs/tree?sessionId=sess-sb-1&path=${encodeURIComponent("$(touch /tmp/pwn)")}`,
      { headers: aliceHeaders },
    );
    expect(sbTree.status).toBe(200);
    expect(sbCalls.some((c) => c.includes("find '$(touch /tmp/pwn)'"))).toBe(true);
  });
});

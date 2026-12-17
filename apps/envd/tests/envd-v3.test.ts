import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUDGET_ALERT_ENVD_IDLE_TIMEOUT_MS,
  DEFAULT_ENVD_IDLE_TIMEOUT_MS,
  EnvdServer,
  MAX_BASELINE_BYTES,
  MAX_BASELINE_FILES,
  buildSanitizedEnvdChildEnv,
  resolveEnvdAuthToken,
} from "../src/index";

const tempDirs: string[] = [];
const activeServers: EnvdServer[] = [];

function makeTempDir(prefix = "harness-envd-v3-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.shutdown();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function openWs(
  url: string,
  options?: { headers?: Record<string, string>; protocols?: string[] },
): Promise<WebSocket> {
  const ws = new WebSocket(
    url,
    options as unknown as string[] | undefined,
  );
  await new Promise<void>((resolveOpen, rejectOpen) => {
    const onOpen = () => {
      cleanup();
      resolveOpen();
    };
    const onError = () => {
      cleanup();
      rejectOpen(new Error("WebSocket connection error"));
    };
    const onClose = (ev: CloseEvent) => {
      cleanup();
      rejectOpen(new Error(`WebSocket closed before open (${ev.code})`));
    };
    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
  return ws;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(15);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("EnvdServer V3/V4 hardening (auth, env strip, isolation, FS RPC, bounds, streaming proxy & WS HMR)", () => {
  test("fails closed when auth token is empty or HARNESS_ENVD_TOKEN is unset", () => {
    expect(() => resolveEnvdAuthToken(undefined, {})).toThrow();
    expect(() => resolveEnvdAuthToken("   ", {})).toThrow();
    expect(() => new EnvdServer({ token: "" })).toThrow();
    expect(() => new EnvdServer({ token: "   " })).toThrow();
    expect(resolveEnvdAuthToken(undefined, { HARNESS_ENVD_TOKEN: "tok-123" })).toBe(
      "tok-123",
    );
  });

  test("strips HARNESS_ENVD_TOKEN, secret keys, and LD_*/DYLD_* injection vars from child exec & pty.spawn", async () => {
    const sanitized = buildSanitizedEnvdChildEnv(
      {
        SAFE_APP_ENV: "development",
        LD_PRELOAD: "/tmp/evil.so",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        NODE_OPTIONS: "--require=/tmp/evil.js",
        CUSTOM_API_KEY: "secret-key",
        HARNESS_ENVD_TOKEN: "leaked-override",
      },
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/harness",
        HARNESS_ENVD_TOKEN: "super-secret-envd-token",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
      },
    );

    expect(sanitized.SAFE_APP_ENV).toBe("development");
    expect(sanitized.HOME).toBe("/home/harness");
    expect(sanitized.HARNESS_ENVD_TOKEN).toBeUndefined();
    expect(sanitized.ANTHROPIC_API_KEY).toBeUndefined();
    expect(sanitized.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(sanitized.LD_PRELOAD).toBeUndefined();
    expect(sanitized.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(sanitized.NODE_OPTIONS).toBeUndefined();
    expect(sanitized.CUSTOM_API_KEY).toBeUndefined();

    // Live subprocess test via WebSocket exec
    const prevToken = process.env.HARNESS_ENVD_TOKEN;
    const prevApiKey = process.env.ANTHROPIC_API_KEY;
    process.env.HARNESS_ENVD_TOKEN = "live-envd-secret-token";
    process.env.ANTHROPIC_API_KEY = "sk-ant-live-secret";

    try {
      const wsDir = makeTempDir();
      const server = new EnvdServer({
        token: "live-envd-secret-token",
        workspaceDir: wsDir,
        port: 0,
      });
      await server.start();
      activeServers.push(server);

      const ws = await openWs(`ws://127.0.0.1:${server.port}`, {
        headers: { Authorization: "Bearer live-envd-secret-token" },
      });
      const frames: Array<Record<string, unknown>> = [];
      ws.addEventListener("message", (ev) => {
        frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      });

      ws.send(
        JSON.stringify({
          type: "exec",
          id: "env-check",
          cmd: "printf 'ENVD=%s|ANT=%s|SAFE=%s|LD=%s' \"$HARNESS_ENVD_TOKEN\" \"$ANTHROPIC_API_KEY\" \"$SAFE_VAR\" \"$LD_PRELOAD\"",
          env: {
            SAFE_VAR: "allowed-value",
            LD_PRELOAD: "/tmp/pwn.so",
            HARNESS_ENVD_TOKEN: "injected",
          },
        }),
      );

      await waitFor(() =>
        frames.some((f) => f.type === "pty.exit" && f.id === "env-check"),
      );
      const output = frames
        .filter((f) => f.type === "pty.output" && f.id === "env-check")
        .map((f) => String(f.data ?? ""))
        .join("");

      expect(output).toBe("ENVD=|ANT=|SAFE=allowed-value|LD=");
      ws.close();
    } finally {
      if (prevToken === undefined) delete process.env.HARNESS_ENVD_TOKEN;
      else process.env.HARNESS_ENVD_TOKEN = prevToken;
      if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevApiKey;
    }
  });

  test("isolates broadcast() by sessionId and ownerClientId and rejects duplicate active process ids with 409", async () => {
    const wsDir = makeTempDir();
    const server = new EnvdServer({
      token: "iso-token",
      workspaceDir: wsDir,
      port: 0,
      debounceMs: 50,
    });
    await server.start();
    activeServers.push(server);

    const wsA = await openWs(`ws://127.0.0.1:${server.port}?sessionId=sess-a`, {
      headers: { Authorization: "Bearer iso-token" },
    });
    const wsB = await openWs(`ws://127.0.0.1:${server.port}?sessionId=sess-b`, {
      headers: { Authorization: "Bearer iso-token" },
    });

    const framesA: Array<Record<string, unknown>> = [];
    const framesB: Array<Record<string, unknown>> = [];
    wsA.addEventListener("message", (ev) => {
      framesA.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });
    wsB.addEventListener("message", (ev) => {
      framesB.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });

    // Spawn long-running process from Client A
    wsA.send(
      JSON.stringify({
        type: "exec",
        id: "proc-shared-id",
        cmd: "printf 'secret-from-A'; sleep 1",
      }),
    );

    await waitFor(() =>
      framesA.some(
        (f) =>
          f.type === "pty.output" &&
          String(f.data ?? "").includes("secret-from-A"),
      ),
    );

    // Duplicate active ID from Client A (or B) must be rejected with 409 error and NOT overwrite PID
    wsA.send(
      JSON.stringify({
        type: "exec",
        id: "proc-shared-id",
        cmd: "echo should-not-run",
      }),
    );
    await waitFor(() =>
      framesA.some((f) => f.type === "error" && f.id === "proc-shared-id"),
    );
    const dupErr = framesA.find(
      (f) => f.type === "error" && f.id === "proc-shared-id",
    );
    expect(dupErr?.code).toBe(409);
    expect(server.activeProcessCount).toBe(1);

    // Client B cannot inject input into Client A's process
    wsB.send(
      JSON.stringify({
        type: "pty.input",
        id: "proc-shared-id",
        data: "hijack\n",
      }),
    );
    await waitFor(() =>
      framesB.some((f) => f.type === "error" && f.code === 403),
    );

    // Client A writes a file -> Client B must NOT receive file.changed for sess-a's write
    wsA.send(
      JSON.stringify({
        type: "fs.write",
        id: "w-iso",
        path: "private-a.txt",
        content: "hello-a\n",
      }),
    );
    await Bun.sleep(150);

    expect(
      framesB.some(
        (f) => f.type === "pty.output" && f.id === "proc-shared-id",
      ),
    ).toBe(false);
    expect(
      framesB.some(
        (f) => f.type === "file.changed" && f.path === "private-a.txt",
      ),
    ).toBe(false);

    // Wait for proc-shared-id exit and verify Client B never received pty.exit either
    await waitFor(() =>
      framesA.some((f) => f.type === "pty.exit" && f.id === "proc-shared-id"),
    );
    expect(
      framesB.some((f) => f.type === "pty.exit" && f.id === "proc-shared-id"),
    ).toBe(false);

    wsA.close();
    wsB.close();
  });

  test("authenticated HTTP & WS fs.read/write/stat/list/mkdir/delete/rename & chunked transfer work; fs.stat('.') works; PathGuard secrets & symlink cwd blocked", async () => {
    const ws = makeTempDir();
    const outside = makeTempDir("harness-envd-out-");
    writeFileSync(join(outside, "secret.txt"), "top-secret");
    mkdirSync(join(outside, "dir"), { recursive: true });
    symlinkSync(join(outside, "secret.txt"), join(ws, "escape.txt"));
    symlinkSync(join(outside, "dir"), join(ws, "escape-dir"));

    // Create protected files inside workspace
    mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
    writeFileSync(join(ws, ".git", "config"), "[core]\n");
    writeFileSync(join(ws, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
    writeFileSync(join(ws, ".env"), "API_KEY=supersecret\n");
    writeFileSync(join(ws, ".env.example"), "API_KEY=\n");
    writeFileSync(join(ws, "server.key"), "PRIVATE KEY\n");

    const syncCalls: string[] = [];
    const server = new EnvdServer({
      token: "fs-rpc-token",
      workspaceDir: ws,
      port: 0,
      onSnapshotSync: ({ reason }) => {
        syncCalls.push(reason);
      },
    });
    await server.start();
    activeServers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const headers = {
      Authorization: "Bearer fs-rpc-token",
      "Content-Type": "application/json",
    };

    // fs.stat(".") must succeed
    const statRootRes = await fetch(`${base}/fs/stat?path=.`, { headers });
    expect(statRootRes.status).toBe(200);
    const statRootJson = (await statRootRes.json()) as {
      ok: boolean;
      path: string;
      exists: boolean;
      isDirectory: boolean;
    };
    expect(statRootJson.ok).toBe(true);
    expect(statRootJson.path).toBe(".");
    expect(statRootJson.exists).toBe(true);
    expect(statRootJson.isDirectory).toBe(true);

    // .env.example remains readable
    const envExampleRes = await fetch(`${base}/fs/read?path=.env.example`, {
      headers,
    });
    expect(envExampleRes.status).toBe(200);

    // fs.mkdir + fs.write + fs.list + fs.rename + fs.delete over HTTP
    const mkdirRes = await fetch(`${base}/fs/mkdir`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "src/nested" }),
    });
    expect(mkdirRes.status).toBe(200);

    const writeRes = await fetch(`${base}/fs/write`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "src/hello.txt", content: "hello envd\n" }),
    });
    expect(writeRes.status).toBe(200);
    expect(((await writeRes.json()) as { bytesWritten: number }).bytesWritten).toBe(11);

    const listRes = await fetch(`${base}/fs/list?path=.&recursive=true`, {
      headers,
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      ok: boolean;
      entries: Array<{ path: string }>;
    };
    expect(listJson.entries.some((e) => e.path === "src/hello.txt")).toBe(true);
    expect(listJson.entries.some((e) => e.path === ".env")).toBe(false);
    expect(listJson.entries.some((e) => e.path.startsWith(".git"))).toBe(false);

    const renameRes = await fetch(`${base}/fs/rename`, {
      method: "POST",
      headers,
      body: JSON.stringify({ from: "src/hello.txt", to: "src/renamed.txt" }),
    });
    expect(renameRes.status).toBe(200);

    // Read renamed file back
    const readRes = await fetch(`${base}/fs/read?path=src/renamed.txt`, { headers });
    expect(readRes.status).toBe(200);
    expect(((await readRes.json()) as { content: string }).content).toBe("hello envd\n");

    // Chunked HTTP fs.write (offset + append) & chunked fs.read on a >2 MiB file
    const bigText = "A".repeat(1_500_000) + "B".repeat(1_000_000);
    await fetch(`${base}/fs/write`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        path: "big.txt",
        content: bigText.slice(0, 1_500_000),
      }),
    });
    await fetch(`${base}/fs/write`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        path: "big.txt",
        content: bigText.slice(1_500_000),
        append: true,
      }),
    });
    // Unchunked read >2 MiB returns 413
    const tooBig = await fetch(`${base}/fs/read?path=big.txt`, { headers });
    expect(tooBig.status).toBe(413);
    // Chunked read reads tail cleanly
    const chunkRes = await fetch(
      `${base}/fs/read?path=big.txt&offset=1499998&length=6`,
      { headers },
    );
    expect(chunkRes.status).toBe(200);
    const chunkJson = (await chunkRes.json()) as {
      content: string;
      eof: boolean;
      bytesRead: number;
    };
    expect(chunkJson.content).toBe("AABBBB");
    expect(chunkJson.bytesRead).toBe(6);
    expect(chunkJson.eof).toBe(false);

    // Delete file
    const delRes = await fetch(`${base}/fs/delete?path=big.txt`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);

    // Reject path traversal, symlink escape, and PathGuard protected files
    for (const bad of [
      "../outside.txt",
      "escape.txt",
      ".git/config",
      ".GIT/HOOKS/pre-commit",
      ".env",
      ".env.local",
      "server.key",
      ".ssh/id_rsa",
      ".kube/config",
      ".docker/config.json",
    ]) {
      const badRead = await fetch(`${base}/fs/read?path=${encodeURIComponent(bad)}`, { headers });
      expect(badRead.status).toBe(400);
      const badWrite = await fetch(`${base}/fs/write`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: bad, content: "pwn" }),
      });
      expect(badWrite.status).toBe(400);
    }

    // Snapshot sync over HTTP
    const syncRes = await fetch(`${base}/snapshot/sync`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "checkpoint" }),
    });
    expect(syncRes.status).toBe(200);
    expect(syncCalls).toEqual(["checkpoint"]);

    // WS RPC: fs.stat("."), chunked fs.read, fs.mkdir/list/rename/delete, and invalid symlink cwd
    const wsClient = await openWs(`ws://127.0.0.1:${server.port}`, {
      headers: { Authorization: "Bearer fs-rpc-token" },
    });
    const frames: Array<Record<string, unknown>> = [];
    wsClient.addEventListener("message", (ev) => {
      frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });

    wsClient.send(JSON.stringify({ type: "fs.stat", id: "st-dot", path: "." }));
    wsClient.send(
      JSON.stringify({
        type: "fs.read",
        id: "r-chunk",
        path: "src/renamed.txt",
        chunkSize: 5,
      }),
    );
    wsClient.send(JSON.stringify({ type: "fs.read", id: "r2", path: "../../etc/passwd" }));
    wsClient.send(
      JSON.stringify({
        type: "exec",
        id: "bad-cwd-symlink",
        cmd: "pwd",
        cwd: "escape-dir",
      }),
    );
    wsClient.send(
      JSON.stringify({
        type: "exec",
        id: "bad-cwd-hooks",
        cmd: "pwd",
        cwd: ".git/hooks",
      }),
    );
    wsClient.send(JSON.stringify({ type: "snapshot.sync", id: "s1", reason: "ws-flush" }));

    await waitFor(() => frames.some((f) => f.id === "s1"));
    await waitFor(() =>
      frames.some((f) => f.id === "r-chunk" && f.type === "fs.result"),
    );

    const stDot = frames.find((f) => f.id === "st-dot");
    expect(stDot?.ok).toBe(true);
    expect(stDot?.isDirectory).toBe(true);

    const chunks = frames.filter(
      (f) => f.id === "r-chunk" && f.type === "fs.chunk",
    );
    expect(chunks.map((c) => c.data).join("")).toBe("hello envd\n");
    expect(chunks.length).toBe(3);

    const r2 = frames.find((f) => f.id === "r2");
    expect(r2?.ok).toBe(false);

    const badSymlinkCwd = frames.find(
      (f) => f.id === "bad-cwd-symlink" && f.type === "error",
    );
    const badHooksCwd = frames.find(
      (f) => f.id === "bad-cwd-hooks" && f.type === "error",
    );
    expect(badSymlinkCwd).toBeDefined();
    expect(badHooksCwd).toBeDefined();

    expect(syncCalls).toEqual(["checkpoint", "ws-flush"]);
    expect(readFileSync(join(ws, "src", "renamed.txt"), "utf8")).toBe("hello envd\n");
    wsClient.close();
  });

  test("bounds scanBaselineDir by MAX_BASELINE_FILES / MAX_BASELINE_BYTES and skips node_modules and .git", async () => {
    expect(MAX_BASELINE_FILES).toBe(10_000);
    expect(MAX_BASELINE_BYTES).toBe(50 * 1024 * 1024);

    const ws = makeTempDir();
    mkdirSync(join(ws, ".git"), { recursive: true });
    mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    for (let i = 0; i < 6; i += 1) {
      writeFileSync(join(ws, `file-${i}.txt`), "0123456789");
    }

    const server = new EnvdServer({
      token: "bounds-token",
      workspaceDir: ws,
      port: 0,
      maxBaselineFiles: 4,
      maxBaselineBytes: 35,
    });
    await server.start();
    activeServers.push(server);

    expect(server.watchedFileCount).toBeLessThanOrEqual(4);
    expect(server.watchedBytesCount).toBeLessThanOrEqual(35);
    expect(server.watchedFileCount).toBe(3); // 3 * 10 bytes = 30 <= 35
  });

  test("localhost HTTP proxy streams bodies and WebSocket /proxy/:port/* tunnels 101 upgrades for HMR", async () => {
    const ws = makeTempDir();
    let seenAuthHeader: string | null = null;
    const upstream = Bun.serve<{ path: string }>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        seenAuthHeader = req.headers.get("authorization");
        const u = new URL(req.url);
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const proto = req.headers.get("sec-websocket-protocol");
          const ok = srv.upgrade(req, {
            data: { path: u.pathname },
            ...(proto ? { headers: { "sec-websocket-protocol": proto } } : {}),
          });
          if (ok) return undefined;
          return new Response("Upgrade failed", { status: 400 });
        }
        if (req.method === "POST" && u.pathname === "/stream") {
          return new Response(req.body, {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        }
        return Response.json({
          path: u.pathname,
          q: u.searchParams.get("foo"),
          tokenParam: u.searchParams.get("token"),
        });
      },
      websocket: {
        open(sock) {
          sock.send(JSON.stringify({ type: "connected", path: sock.data.path }));
        },
        message(sock, msg) {
          sock.send(`hmr-ack:${typeof msg === "string" ? msg : new TextDecoder().decode(msg)}`);
        },
      },
    });

    try {
      const server = new EnvdServer({
        token: "proxy-secret-token",
        workspaceDir: ws,
        port: 0,
      });
      await server.start();
      activeServers.push(server);

      // Standard GET proxy
      const res = await fetch(
        `http://127.0.0.1:${server.port}/proxy/${upstream.port}/hello/world?foo=bar`,
        { headers: { Authorization: "Bearer proxy-secret-token" } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        path: string;
        q: string;
        tokenParam: string | null;
      };
      expect(body).toEqual({ path: "/hello/world", q: "bar", tokenParam: null });
      expect(seenAuthHeader).toBeNull();

      // Streaming POST request & response body through proxy
      const streamBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("chunk-1|"));
          controller.enqueue(new TextEncoder().encode("chunk-2"));
          controller.close();
        },
      });
      const streamRes = await fetch(
        `http://127.0.0.1:${server.port}/proxy/${upstream.port}/stream`,
        {
          method: "POST",
          headers: { Authorization: "Bearer proxy-secret-token" },
          body: streamBody,
        },
      );
      expect(streamRes.status).toBe(200);
      expect(await streamRes.text()).toBe("chunk-1|chunk-2");

      // Self-loop port blocked with 403
      const loopRes = await fetch(
        `http://127.0.0.1:${server.port}/proxy/${server.port}/health`,
        { headers: { Authorization: "Bearer proxy-secret-token" } },
      );
      expect(loopRes.status).toBe(403);

      // WebSocket 101 HMR proxy tunnel (preserving subprotocol and stripping envd auth)
      const hmrWs = await openWs(
        `ws://127.0.0.1:${server.port}/proxy/${upstream.port}/vite-hmr?token=proxy-secret-token`,
        { protocols: ["vite-hmr"] },
      );
      expect(hmrWs.protocol).toBe("vite-hmr");
      const hmrMessages: string[] = [];
      hmrWs.addEventListener("message", (ev) => {
        hmrMessages.push(String(ev.data));
      });
      hmrWs.send("ping-hmr");
      await waitFor(() => hmrMessages.includes("hmr-ack:ping-hmr"));
      expect(hmrMessages.some((m) => m.includes('"/vite-hmr"'))).toBe(true);
      hmrWs.close();
    } finally {
      upstream.stop(true);
    }
  });

  test("supports 15m default / 5m budget-alert idle shutdown and SIGTERM 30s Spot preemption flush", async () => {
    const ws = makeTempDir();
    const defaultSrv = new EnvdServer({ token: "t1", workspaceDir: ws });
    expect(defaultSrv.effectiveIdleTimeoutMs).toBe(DEFAULT_ENVD_IDLE_TIMEOUT_MS);
    defaultSrv.setBudgetAlertActive(true);
    expect(defaultSrv.effectiveIdleTimeoutMs).toBe(BUDGET_ALERT_ENVD_IDLE_TIMEOUT_MS);

    let idleTriggered = false;
    const fastIdle = new EnvdServer({
      token: "t-idle",
      workspaceDir: ws,
      port: 0,
      idleTimeoutMs: 60,
      onIdleShutdown: () => {
        idleTriggered = true;
      },
    });
    await fastIdle.start();
    activeServers.push(fastIdle);
    await Bun.sleep(150);
    expect(idleTriggered).toBe(true);
    expect(fastIdle.isRunning).toBe(false);

    // Preemption flush hook invoked before shutdown
    let flushedSignal = "";
    const preemptSrv = new EnvdServer({
      token: "t-preempt",
      workspaceDir: ws,
      port: 0,
      onPreemptionFlush: async ({ signal }) => {
        flushedSignal = signal;
      },
    });
    await preemptSrv.start();
    activeServers.push(preemptSrv);
    await preemptSrv.handlePreemptionSignal("SIGTERM");
    expect(flushedSignal).toBe("SIGTERM");
    expect(preemptSrv.isRunning).toBe(false);
  });
});

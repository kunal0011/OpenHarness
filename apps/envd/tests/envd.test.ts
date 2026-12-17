import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvdServer, bootstrapFromTokenFile } from "../src/index";

const tempDirs: string[] = [];
const activeServers: EnvdServer[] = [];

function makeTempDir(prefix = "harness-envd-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.shutdown();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface WsFrame {
  type: string;
  id?: string;
  stream?: string;
  data?: string;
  exitCode?: number;
  path?: string;
  unifiedDiff?: string;
  hunks?: Array<{ id: string; header: string; lines: string[] }>;
}

function connectWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      url,
      headers ? ({ headers } as unknown as string[]) : undefined,
    );
    const onOpen = () => {
      cleanup();
      resolve(ws);
    };
    const onError = () => {
      cleanup();
      reject(new Error("WebSocket connection failed"));
    };
    const onClose = (ev: CloseEvent) => {
      cleanup();
      reject(new Error(`WebSocket closed before open (${ev.code})`));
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
}

describe("EnvdServer", () => {
  test("enforces bearer-token auth on HTTP /health and WebSocket upgrades (401 on missing/wrong token)", async () => {
    const workspaceDir = makeTempDir();
    const server = new EnvdServer({
      token: "super-secret-envd-token",
      workspaceDir,
      port: 0,
    });
    await server.start();
    activeServers.push(server);

    const baseHttp = `http://127.0.0.1:${server.port}`;
    const baseWs = `ws://127.0.0.1:${server.port}`;

    // Missing token -> 401
    const resNoAuth = await fetch(`${baseHttp}/health`);
    expect(resNoAuth.status).toBe(401);

    // Wrong bearer token -> 401
    const resWrongBearer = await fetch(`${baseHttp}/health`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(resWrongBearer.status).toBe(401);

    // Wrong query token -> 401
    const resWrongQuery = await fetch(`${baseHttp}/health?token=wrong-token`);
    expect(resWrongQuery.status).toBe(401);

    // Valid bearer token -> 200
    const resOkBearer = await fetch(`${baseHttp}/health`, {
      headers: { Authorization: "Bearer super-secret-envd-token" },
    });
    expect(resOkBearer.status).toBe(200);
    const body = (await resOkBearer.json()) as { ok: boolean; status: string };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("healthy");

    // Valid query token -> 200
    const resOkQuery = await fetch(`${baseHttp}/health?token=super-secret-envd-token`);
    expect(resOkQuery.status).toBe(200);

    // WS upgrade without or with wrong token fails
    await expect(connectWs(baseWs)).rejects.toThrow();
    await expect(
      connectWs(baseWs, { Authorization: "Bearer wrong-token" }),
    ).rejects.toThrow();
    await expect(connectWs(`${baseWs}?token=wrong-token`)).rejects.toThrow();

    // WS upgrade with valid bearer token or query token succeeds
    const ws1 = await connectWs(baseWs, {
      Authorization: "Bearer super-secret-envd-token",
    });
    ws1.close();

    const ws2 = await connectWs(`${baseWs}?token=super-secret-envd-token`);
    ws2.close();
  });

  test("multiplexes pty.spawn, pty.resize, pty.input, exec, and pty.kill over authenticated WebSocket", async () => {
    const workspaceDir = makeTempDir();
    const server = new EnvdServer({
      token: "ws-mux-token",
      workspaceDir,
      port: 0,
    });
    await server.start();
    activeServers.push(server);

    const ws = await connectWs(`ws://127.0.0.1:${server.port}`, {
      Authorization: "Bearer ws-mux-token",
    });

    const frames: WsFrame[] = [];
    ws.addEventListener("message", (ev) => {
      frames.push(JSON.parse(String(ev.data)) as WsFrame);
    });

    // 1. exec simple command
    ws.send(
      JSON.stringify({
        type: "exec",
        id: "exec-1",
        cmd: "printf 'hello-exec'",
      }),
    );

    await waitFor(
      () => frames.some((f) => f.type === "pty.exit" && f.id === "exec-1"),
      3000,
    );
    const execOutput = frames
      .filter((f) => f.type === "pty.output" && f.id === "exec-1")
      .map((f) => f.data ?? "")
      .join("");
    expect(execOutput).toContain("hello-exec");
    expect(frames.find((f) => f.type === "pty.exit" && f.id === "exec-1")?.exitCode).toBe(0);

    // 2. interactive pty.spawn + pty.resize + pty.input
    ws.send(
      JSON.stringify({
        type: "pty.spawn",
        id: "pty-1",
        cmd: "stty size; read line; stty size; echo got:$line",
        cols: 80,
        rows: 24,
      }),
    );

    await waitFor(
      () =>
        frames
          .filter((f) => f.type === "pty.output" && f.id === "pty-1")
          .map((f) => f.data ?? "")
          .join("")
          .includes("24 80"),
      3000,
    );

    ws.send(
      JSON.stringify({
        type: "pty.resize",
        id: "pty-1",
        cols: 120,
        rows: 40,
      }),
    );
    ws.send(
      JSON.stringify({
        type: "pty.input",
        id: "pty-1",
        data: "ping-pty\n",
      }),
    );

    await waitFor(
      () => frames.some((f) => f.type === "pty.exit" && f.id === "pty-1"),
      3000,
    );

    const ptyOutput = frames
      .filter((f) => f.type === "pty.output" && f.id === "pty-1")
      .map((f) => f.data ?? "")
      .join("");
    expect(ptyOutput).toContain("24 80");
    expect(ptyOutput).toContain("40 120");
    expect(ptyOutput).toContain("got:ping-pty");

    // 3. pty.kill terminates a long-running process promptly
    ws.send(
      JSON.stringify({
        type: "pty.spawn",
        id: "pty-kill-1",
        cmd: "sleep 30",
        cols: 80,
        rows: 24,
      }),
    );

    await Bun.sleep(50);
    ws.send(
      JSON.stringify({
        type: "pty.kill",
        id: "pty-kill-1",
      }),
    );

    await waitFor(
      () => frames.some((f) => f.type === "pty.exit" && f.id === "pty-kill-1"),
      3000,
    );

    ws.close();
  });

  test("debounces fs.watch workspace changes and emits file.changed with unifiedDiff and hunks", async () => {
    const workspaceDir = makeTempDir();
    const targetFile = join(workspaceDir, "note.txt");
    writeFileSync(targetFile, "alpha\nbeta\ngamma\n", "utf8");

    const server = new EnvdServer({
      token: "fs-watch-token",
      workspaceDir,
      port: 0,
      debounceMs: 75,
    });
    await server.start();
    activeServers.push(server);

    const ws = await connectWs(`ws://127.0.0.1:${server.port}?token=fs-watch-token`);
    const frames: WsFrame[] = [];
    ws.addEventListener("message", (ev) => {
      frames.push(JSON.parse(String(ev.data)) as WsFrame);
    });

    // Rapid burst of writes within debounce window should coalesce into 1 diff
    writeFileSync(targetFile, "alpha\nbeta-1\ngamma\n", "utf8");
    await Bun.sleep(20);
    writeFileSync(targetFile, "alpha\nbeta-final\ngamma\n", "utf8");

    await waitFor(
      () => frames.some((f) => f.type === "file.changed" && f.path === "note.txt"),
      3000,
    );

    // Give extra time to ensure burst didn't fire duplicate diffs
    await Bun.sleep(150);
    const noteChanges = frames.filter(
      (f) => f.type === "file.changed" && f.path === "note.txt",
    );
    expect(noteChanges.length).toBe(1);
    const change = noteChanges[0]!;
    expect(change.unifiedDiff).toContain("--- a/note.txt");
    expect(change.unifiedDiff).toContain("+++ b/note.txt");
    expect(change.unifiedDiff).toContain("-beta");
    expect(change.unifiedDiff).toContain("+beta-final");
    expect(change.hunks?.length).toBeGreaterThanOrEqual(1);

    ws.close();
  });

  test("gracefully drains active child processes and FS watchers on shutdown", async () => {
    const workspaceDir = makeTempDir();
    const server = new EnvdServer({
      token: "shutdown-token",
      workspaceDir,
      port: 0,
    });
    await server.start();
    activeServers.push(server);

    const ws = await connectWs(`ws://127.0.0.1:${server.port}?token=shutdown-token`);
    ws.send(
      JSON.stringify({
        type: "exec",
        id: "bg-1",
        cmd: "sleep 30",
      }),
    );

    await Bun.sleep(50);
    expect(server.activeProcessCount).toBe(1);

    const shutdownRes = await fetch(`http://127.0.0.1:${server.port}/shutdown`, {
      method: "POST",
      headers: { Authorization: "Bearer shutdown-token" },
    });
    expect(shutdownRes.status).toBe(200);
    await waitFor(
      () => !server.isRunning && server.activeProcessCount === 0,
      3000,
    );
    expect(server.activeProcessCount).toBe(0);
    expect(server.isRunning).toBe(false);
  });

  test("bootstrapFromTokenFile loads token, binds server, and unlinks token file ONLY after bind", async () => {
    const workspaceDir = makeTempDir();
    const tokenPath = join(workspaceDir, "envd.token");
    writeFileSync(tokenPath, "bootstrapped-secret-123\n", "utf8");

    const server = await bootstrapFromTokenFile(tokenPath, {
      workspaceDir,
      port: 0,
    });
    activeServers.push(server);

    expect(existsSync(tokenPath)).toBe(false);
    expect(server.isRunning).toBe(true);

    const res = await fetch(`http://127.0.0.1:${server.port}/health`, {
      headers: { Authorization: "Bearer bootstrapped-secret-123" },
    });
    expect(res.status).toBe(200);

    // If binding fails (e.g. port already in use), token file must NOT be unlinked
    const conflictTokenPath = join(workspaceDir, "conflict.token");
    writeFileSync(conflictTokenPath, "keep-me-on-failure", "utf8");

    await expect(
      bootstrapFromTokenFile(conflictTokenPath, {
        workspaceDir,
        port: server.port,
      }),
    ).rejects.toThrow();
    expect(existsSync(conflictTokenPath)).toBe(true);

    // Empty token file fails closed
    const emptyTokenPath = join(workspaceDir, "empty.token");
    writeFileSync(emptyTokenPath, "   \n", "utf8");
    await expect(
      bootstrapFromTokenFile(emptyTokenPath, {
        workspaceDir,
        port: 0,
      }),
    ).rejects.toThrow();
  });

  test("isolates pty.output by ownerClientId when multiple clients connect without sessionId", async () => {
    const workspaceDir = makeTempDir();
    const server = new EnvdServer({
      token: "client-iso-token",
      workspaceDir,
      port: 0,
    });
    await server.start();
    activeServers.push(server);

    const ws1 = await connectWs(`ws://127.0.0.1:${server.port}`, {
      Authorization: "Bearer client-iso-token",
    });
    const ws2 = await connectWs(`ws://127.0.0.1:${server.port}`, {
      Authorization: "Bearer client-iso-token",
    });

    const frames1: WsFrame[] = [];
    const frames2: WsFrame[] = [];
    ws1.addEventListener("message", (ev) => {
      frames1.push(JSON.parse(String(ev.data)) as WsFrame);
    });
    ws2.addEventListener("message", (ev) => {
      frames2.push(JSON.parse(String(ev.data)) as WsFrame);
    });

    ws1.send(
      JSON.stringify({
        type: "exec",
        id: "c1-exec",
        cmd: "printf 'only-for-client-1'",
      }),
    );

    await waitFor(
      () => frames1.some((f) => f.type === "pty.exit" && f.id === "c1-exec"),
      3000,
    );
    expect(
      frames1
        .filter((f) => f.type === "pty.output" && f.id === "c1-exec")
        .map((f) => f.data ?? "")
        .join(""),
    ).toContain("only-for-client-1");
    expect(frames2.some((f) => f.id === "c1-exec")).toBe(false);

    ws1.close();
    ws2.close();
  });
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(15);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

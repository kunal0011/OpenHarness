import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "@harness/core";
import { McpManager, SkillLoader } from "@harness/extensibility";
import {
  CronScheduler,
  GatewayServer,
  WorkspaceAccessError,
  resolveWorkspacePath,
} from "../src";

describe("GatewayServer workspace FS, Git, Cron, Skills/MCP, and PTY", () => {
  const servers: GatewayServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveWorkspacePath blocks .., absolute paths, and symlink escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-ws-sec-"));
    const outside = mkdtempSync(join(tmpdir(), "harness-ws-outside-"));
    tempDirs.push(dir, outside);
    writeFileSync(join(outside, "secret.txt"), "top-secret");
    symlinkSync(join(outside, "secret.txt"), join(dir, "leak.txt"));

    expect(() => resolveWorkspacePath(dir, "../escape.txt")).toThrow(
      WorkspaceAccessError,
    );
    expect(() => resolveWorkspacePath(dir, "/etc/passwd")).toThrow(
      WorkspaceAccessError,
    );
    expect(() => resolveWorkspacePath(dir, "leak.txt")).toThrow(
      WorkspaceAccessError,
    );
  });

  test("HTTP workspace, fs tree/read/write, git status/diff, cron, skills, and mcp endpoints work end-to-end", async () => {
    const ws = mkdtempSync(join(tmpdir(), "harness-ws-api-"));
    const altWs = mkdtempSync(join(tmpdir(), "harness-ws-alt-"));
    const skillsRoot = mkdtempSync(join(tmpdir(), "harness-skills-root-"));
    tempDirs.push(ws, altWs, skillsRoot);

    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "index.ts"), 'export const hello = "world";\n');
    writeFileSync(join(ws, "README.md"), "# Sample\n");

    // Initialize a real git repo in ws
    Bun.spawnSync(["git", "init"], { cwd: ws });
    Bun.spawnSync(["git", "config", "user.email", "test@harness.dev"], { cwd: ws });
    Bun.spawnSync(["git", "config", "user.name", "Harness Test"], { cwd: ws });
    Bun.spawnSync(["git", "add", "."], { cwd: ws });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: ws });

    // Create dirty change
    writeFileSync(
      join(ws, "src", "index.ts"),
      'export const hello = "updated";\n',
    );

    mkdirSync(join(skillsRoot, "demo-skill"), { recursive: true });
    writeFileSync(
      join(skillsRoot, "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill\n---\nInstructions\n",
    );

    const eventBus = new EventBus();
    let cronWakeups = 0;
    const cron = new CronScheduler({
      eventBus,
      onWakeup: () => {
        cronWakeups += 1;
        return { triggered: true };
      },
    });
    const skillLoader = new SkillLoader({ roots: [skillsRoot] });
    const mcpManager = new McpManager();

    const gateway = new GatewayServer({
      port: 0,
      daemonToken: "ws-secret",
      workspaceDir: ws,
      eventBus,
      cron,
      skillLoader,
      mcpManager,
    });
    servers.push(gateway);
    const { url } = await gateway.start();

    const headers = { Authorization: "Bearer ws-secret" };

    // Unauthorized without token
    const unauth = await fetch(`${url}/api/workspace`);
    expect(unauth.status).toBe(401);

    const wsRes = await fetch(`${url}/api/workspace`, { headers });
    expect(wsRes.status).toBe(200);
    const wsJson = (await wsRes.json()) as {
      ok: boolean;
      workspaceDir: string;
      git: { isGitRepo: boolean; files: Array<{ path: string }> };
    };
    expect(wsJson.ok).toBe(true);
    expect(wsJson.git.isGitRepo).toBe(true);
    expect(wsJson.git.files.some((f) => f.path === "src/index.ts")).toBe(true);

    // Tree & Read & Traversal Rejection & Write
    const treeRes = await fetch(`${url}/api/fs/tree?depth=3`, { headers });
    expect(treeRes.status).toBe(200);
    const treeJson = (await treeRes.json()) as {
      nodes: Array<{ name: string; type: string; children?: unknown[] }>;
    };
    expect(treeJson.nodes.some((n) => n.name === "src" && n.type === "dir")).toBe(
      true,
    );

    const escapeRes = await fetch(`${url}/api/fs/read?path=../escape`, {
      headers,
    });
    expect(escapeRes.status).toBe(403);

    const readRes = await fetch(`${url}/api/fs/read?path=src/index.ts`, {
      headers,
    });
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as {
      file: { language: string; content: string; binary: boolean };
    };
    expect(readJson.file.language).toBe("typescript");
    expect(readJson.file.content).toContain("updated");

    const writeRes = await fetch(`${url}/api/fs/write`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "src/created.ts",
        content: "export const created = 1;\n",
      }),
    });
    expect(writeRes.status).toBe(200);

    // Git diff for modified file
    const diffRes = await fetch(`${url}/api/git/diff?path=src/index.ts`, {
      headers,
    });
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as {
      before: string;
      after: string;
      unifiedDiff: string;
    };
    expect(diffJson.before).toContain("world");
    expect(diffJson.after).toContain("updated");

    // Cron CRUD + trigger
    const cronCreate = await fetch(`${url}/api/cron`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "audit-job",
        name: "Nightly audit",
        schedule: "0 2 * * *",
        prompt: "Run test suite",
      }),
    });
    expect(cronCreate.status).toBe(201);

    const cronRun = await fetch(`${url}/api/cron/audit-job/run`, {
      method: "POST",
      headers,
    });
    expect(cronRun.status).toBe(200);
    expect(cronWakeups).toBe(1);

    const cronDel = await fetch(`${url}/api/cron/audit-job`, {
      method: "DELETE",
      headers,
    });
    expect(cronDel.status).toBe(200);

    // Skills & MCP
    const skillsRes = await fetch(`${url}/api/skills`, { headers });
    const skillsJson = (await skillsRes.json()) as {
      skills: Array<{ name: string }>;
    };
    expect(skillsJson.skills.some((s) => s.name === "demo-skill")).toBe(true);

    const mcpRes = await fetch(`${url}/api/mcp`, { headers });
    expect(mcpRes.status).toBe(200);

    // Switch workspace
    const switchRes = await fetch(`${url}/api/workspace`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceDir: altWs }),
    });
    expect(switchRes.status).toBe(200);
    const switchJson = (await switchRes.json()) as { workspaceDir: string };
    expect(switchJson.workspaceDir).toBe(altWs);
  });

  test("live /ws/pty executes commands, handles resize, and enforces token auth", async () => {
    const ws = mkdtempSync(join(tmpdir(), "harness-ws-pty-"));
    tempDirs.push(ws);

    const gateway = new GatewayServer({
      port: 0,
      daemonToken: "pty-token",
      workspaceDir: ws,
    });
    servers.push(gateway);
    const { port } = await gateway.start();

    // Missing token -> reject WebSocket upgrade
    await expect(
      new Promise<void>((resolve, reject) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws/pty`);
        badWs.onopen = () => {
          badWs.close();
          resolve();
        };
        badWs.onerror = () => reject(new Error("Rejected"));
      }),
    ).rejects.toThrow();

    // URL ?token= query parameter MUST be rejected (V4-E02-S01)
    await expect(
      new Promise<void>((resolve, reject) => {
        const queryTokenWs = new WebSocket(
          `ws://127.0.0.1:${port}/ws/pty?token=pty-token`,
        );
        queryTokenWs.onopen = () => {
          queryTokenWs.close();
          resolve();
        };
        queryTokenWs.onerror = () => reject(new Error("Rejected query token"));
      }),
    ).rejects.toThrow();

    // Authorized PTY connection via Sec-WebSocket-Protocol bearer subprotocol
    const frames: Array<Record<string, unknown>> = [];
    let outputBuffer = "";

    await new Promise<void>((resolve, reject) => {
      const ptyWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws/pty?cols=100&rows=30`,
        ["bearer.pty-token"],
      );
      const timeout = setTimeout(() => {
        ptyWs.close();
        reject(new Error(`PTY timeout. Output so far: ${outputBuffer}`));
      }, 6000);

      ptyWs.onopen = () => {
        ptyWs.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
        ptyWs.send(
          JSON.stringify({ type: "input", data: "echo HARNESS_PTY_OK\n" }),
        );
      };

      ptyWs.onmessage = (ev) => {
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        frames.push(parsed);
        if (parsed.type === "output" && typeof parsed.data === "string") {
          outputBuffer += parsed.data;
          if (outputBuffer.includes("HARNESS_PTY_OK")) {
            clearTimeout(timeout);
            ptyWs.close();
            resolve();
          }
        }
      };

      ptyWs.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("PTY WebSocket error"));
      };
    });

    expect(frames.some((f) => f.type === "ready")).toBe(true);
    expect(outputBuffer).toContain("HARNESS_PTY_OK");
  });
});

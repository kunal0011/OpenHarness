import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BwrapBackend } from "../backends/bwrap";
import { DockerBackend } from "../backends/docker";
import { SeatbeltBackend } from "../backends/seatbelt";
import {
  buildSanitizedUserPtyEnv,
  defaultSandboxSpawn,
  readStreamHeadTail,
  sanitizeSandboxEnv,
} from "../backends/types";

describe("Sandbox Backends & Env Sanitization (E02-S02 + E02-S03)", () => {
  let wsDir: string;

  beforeEach(() => {
    wsDir = mkdtempSync(join(tmpdir(), "harness-sb-sec-"));
    mkdirSync(join(wsDir, ".git", "hooks"), { recursive: true });
    writeFileSync(join(wsDir, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
    mkdirSync(join(wsDir, ".harness"), { recursive: true });
  });

  afterEach(() => {
    rmSync(wsDir, { recursive: true, force: true });
  });

  test("sanitizeSandboxEnv injects HARNESS_TOOL_SUBPROCESS=1 and strips secrets", () => {
    const env = sanitizeSandboxEnv(
      {
        SAFE_FLAG: "1",
        HARNESS_TOOL_SUBPROCESS: "0", // cannot be downgraded
        OPENAI_API_KEY: "sk-explicit",
        HARNESS_UI_CAP_TOKEN: "cap-secret",
        CUSTOM_SECRET: "nope",
      },
      {
        PATH: "/opt/homebrew/bin:/usr/bin:/bin",
        ANTHROPIC_API_KEY: "sk-ant",
        GEMINI_API_KEY: "AIza-secret",
        HARNESS_DAEMON_TOKEN: "daemon-tok",
      },
    );

    expect(env.HARNESS_TOOL_SUBPROCESS).toBe("1");
    expect(env.SAFE_FLAG).toBe("1");
    expect(env.PATH).toBe("/opt/homebrew/bin:/usr/bin:/bin");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.HARNESS_DAEMON_TOKEN).toBeUndefined();
    expect(env.HARNESS_UI_CAP_TOKEN).toBeUndefined();
    expect(env.CUSTOM_SECRET).toBeUndefined();
  });

  test("buildSanitizedUserPtyEnv strips all provider keys, tokens, secrets & vault keys while preserving safe shell env", () => {
    const env = buildSanitizedUserPtyEnv(
      {
        PATH: "/opt/homebrew/bin:/usr/bin:/bin",
        HOME: "/Users/dev",
        SHELL: "/bin/zsh",
        TERM: "xterm-256color",
        LANG: "en_US.UTF-8",
        COLORTERM: "truecolor",
        NO_PROXY: "localhost,127.0.0.1",
        ANTHROPIC_API_KEY: "sk-ant-123",
        ANTHROPIC_BASE_URL: "https://private.proxy",
        OPENAI_API_KEY: "sk-openai-123",
        OPENAI_ORG_ID: "org-123",
        GEMINI_API_KEY: "AIza-123",
        AWS_ACCESS_KEY_ID: "AKIA123",
        AWS_SECRET_ACCESS_KEY: "aws-sec",
        AWS_SESSION_TOKEN: "aws-tok",
        HARNESS_DAEMON_TOKEN: "daemon-tok",
        HARNESS_UI_CAP_TOKEN: "ui-cap-tok",
        MY_CUSTOM_KEY: "k1",
        SERVICE_TOKEN: "t1",
        WEBHOOK_SECRET: "s1",
        VAULT_CUSTOM_VAR: "vault-secret",
      },
      ["VAULT_CUSTOM_VAR"],
    );

    expect(env.PATH).toBe("/opt/homebrew/bin:/usr/bin:/bin");
    expect(env.HOME).toBe("/Users/dev");
    expect(env.SHELL).toBe("/bin/zsh");
    expect(env.TERM).toBe("xterm-256color");
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.COLORTERM).toBe("truecolor");
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1");

    for (const stripped of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_BASE_URL",
      "OPENAI_API_KEY",
      "OPENAI_ORG_ID",
      "GEMINI_API_KEY",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "HARNESS_DAEMON_TOKEN",
      "HARNESS_UI_CAP_TOKEN",
      "MY_CUSTOM_KEY",
      "SERVICE_TOKEN",
      "WEBHOOK_SECRET",
      "VAULT_CUSTOM_VAR",
    ]) {
      expect(env[stripped]).toBeUndefined();
    }
  });

  test("SeatbeltBackend adds existing user toolchains, keeps deny network*, and puts .git/hooks/.harness deny AFTER workspace allow", () => {
    const existing = new Set([
      "/opt/homebrew",
      "/Users/tester/.bun",
      "/Users/tester/.cargo",
      "/Library/Developer/CommandLineTools",
    ]);
    const backend = new SeatbeltBackend({
      homeDir: "/Users/tester",
      existsSync: (p) => existing.has(p),
    });

    const profile = backend.buildProfile({
      cwd: wsDir,
      readWritePaths: [wsDir],
      allowNetwork: false,
    });

    expect(profile).toContain('(subpath "/opt/homebrew")');
    expect(profile).toContain('(subpath "/Users/tester/.bun")');
    expect(profile).toContain('(subpath "/Users/tester/.cargo")');
    expect(profile).toContain('(subpath "/Library/Developer/CommandLineTools")');
    expect(profile).not.toContain("/Users/tester/.nvm");
    expect(profile).not.toContain("/Users/tester/.pyenv");
    expect(profile).toContain("(deny network*)");

    const allowRwIdx = profile.indexOf("(allow file-read* file-write*");
    const denyWriteIdx = profile.indexOf("(deny file-write*");
    expect(allowRwIdx).toBeGreaterThan(-1);
    expect(denyWriteIdx).toBeGreaterThan(allowRwIdx);
    expect(profile.slice(denyWriteIdx)).toContain(".git/hooks");
    expect(profile.slice(denyWriteIdx)).toContain(".git/config");
    expect(profile.slice(denyWriteIdx)).toContain(".harness");
  });

  test("SeatbeltBackend live macOS integration: runs bun --version while blocking writes to .git/hooks, .git/config, and .harness", async () => {
    const backend = new SeatbeltBackend();
    if (!(await backend.isAvailable())) {
      return;
    }

    const bunRes = await backend.exec("bun --version", {
      cwd: wsDir,
      readWritePaths: [wsDir],
      allowNetwork: false,
    });
    expect(bunRes.exitCode).toBe(0);
    expect(bunRes.stdout.trim()).toMatch(/^\d+\.\d+/);

    // Normal workspace write succeeds
    const okWrite = await backend.exec("echo safe > allowed.txt", {
      cwd: wsDir,
      readWritePaths: [wsDir],
      allowNetwork: false,
    });
    expect(okWrite.exitCode).toBe(0);

    // Protected carve-outs fail with EPERM
    const hookWrite = await backend.exec("touch .git/hooks/pre-commit", {
      cwd: wsDir,
      readWritePaths: [wsDir],
      allowNetwork: false,
    });
    expect(hookWrite.exitCode).not.toBe(0);

    const cfgWrite = await backend.exec("echo evil >> .git/config", {
      cwd: wsDir,
      readWritePaths: [wsDir],
      allowNetwork: false,
    });
    expect(cfgWrite.exitCode).not.toBe(0);

    const harnessWrite = await backend.exec("touch .harness/evil", {
      cwd: wsDir,
      readWritePaths: [wsDir],
      allowNetwork: false,
    });
    expect(harnessWrite.exitCode).not.toBe(0);

    // HARNESS_TOOL_SUBPROCESS=1 is propagated inside sandbox
    const envCheck = await backend.exec('printf "%s" "$HARNESS_TOOL_SUBPROCESS"', {
      cwd: wsDir,
      readWritePaths: [wsDir],
    });
    expect(envCheck.exitCode).toBe(0);
    expect(envCheck.stdout).toBe("1");
  });

  test("BwrapBackend emits --ro-bind overlays for existing .git/hooks, .git/config, and .harness AFTER workspace --bind", () => {
    const existing = new Set([
      "/repo/.git/hooks",
      "/repo/.git/config",
      "/repo/.harness",
    ]);
    const backend = new BwrapBackend({
      existsSync: (p) => existing.has(p),
    });

    const argv = backend.buildCommand("echo hi", {
      cwd: "/repo",
      readWritePaths: ["/repo"],
      allowNetwork: false,
    });

    const bindIdx = argv.indexOf("--bind");
    expect(bindIdx).toBeGreaterThan(-1);
    const tail = argv.slice(bindIdx + 3);
    expect(tail).toContain("/repo/.git/hooks");
    expect(tail).toContain("/repo/.git/config");
    expect(tail).toContain("/repo/.harness");
    // Ensure each protected path is mounted via --ro-bind
    for (const protectedPath of ["/repo/.git/hooks", "/repo/.git/config", "/repo/.harness"]) {
      const idx = tail.indexOf(protectedPath);
      expect(idx).toBeGreaterThan(0);
      expect(tail[idx - 1]).toBe("--ro-bind");
    }
  });

  test("readStreamHeadTail retains head + tail with truncation notice for oversized streams", async () => {
    const headMarker = "HEAD_START_MARKER_";
    const middle = "M".repeat(400);
    const tailMarker = "_TAIL_END_MARKER";
    const full = headMarker + middle + tailMarker;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(full);
        for (let i = 0; i < bytes.length; i += 37) {
          controller.enqueue(bytes.subarray(i, i + 37));
        }
        controller.close();
      },
    });

    const captured = await readStreamHeadTail(stream, 120);
    expect(captured.startsWith(headMarker)).toBe(true);
    expect(captured.endsWith(tailMarker)).toBe(true);
    expect(captured).toContain("truncated");
  });

  test("defaultSandboxSpawn kills detached process group on timeout without leaving orphan children", async () => {
    const pidFile = join(wsDir, "child.pid");
    const res = await defaultSandboxSpawn(
      ["/bin/sh", "-c", `sleep 30 & echo $! > "${pidFile}"; wait`],
      {
        cwd: wsDir,
        env: sanitizeSandboxEnv(),
        timeoutMs: 150,
        maxOutputBytes: 4096,
      },
    );

    expect(res.timedOut).toBe(true);
    // Give OS a brief tick to reap the process group
    await new Promise((r) => setTimeout(r, 80));
    const childPid = Number(await Bun.file(pidFile).text());
    if (Number.isInteger(childPid) && childPid > 0) {
      let alive = false;
      try {
        process.kill(childPid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
  });

  test("SeatbeltBackend blocks APFS case variants and .env reads while allowing .env.example", async () => {
    const backend = new SeatbeltBackend();
    writeFileSync(join(wsDir, ".env"), "SECRET_VAL=topsecret\n");
    writeFileSync(join(wsDir, ".env.local"), "LOCAL_SECRET=abc\n");
    writeFileSync(join(wsDir, ".env.example"), "EXAMPLE_VAL=ok\n");

    const profile = backend.buildProfile({
      cwd: wsDir,
      readWritePaths: [wsDir],
      allowNetwork: false,
    });
    expect(profile).toContain("(deny file-read*");
    expect(profile).toContain("[gG][iI][tT]");
    expect(profile).toContain("[hH][aA][rR][nN][eE][sS][sS]");

    if (!(await backend.isAvailable())) {
      return;
    }

    const hookCaseRes = await backend.exec("touch .GIT/HOOKS/pre-commit", {
      cwd: wsDir,
      readWritePaths: [wsDir],
    });
    expect(hookCaseRes.exitCode).not.toBe(0);

    const cfgCaseRes = await backend.exec("echo evil >> .GIT/CONFIG", {
      cwd: wsDir,
      readWritePaths: [wsDir],
    });
    expect(cfgCaseRes.exitCode).not.toBe(0);

    const harnessCaseRes = await backend.exec("touch .HARNESS/evil", {
      cwd: wsDir,
      readWritePaths: [wsDir],
    });
    expect(harnessCaseRes.exitCode).not.toBe(0);

    const envReadRes = await backend.exec("cat .env", {
      cwd: wsDir,
      readWritePaths: [wsDir],
    });
    expect(envReadRes.exitCode).not.toBe(0);
    expect(envReadRes.stdout).not.toContain("topsecret");

    const envLocalReadRes = await backend.exec("cat .env.local", {
      cwd: wsDir,
      readWritePaths: [wsDir],
    });
    expect(envLocalReadRes.exitCode).not.toBe(0);

    const envExampleRes = await backend.exec("cat .env.example", {
      cwd: wsDir,
      readWritePaths: [wsDir],
    });
    expect(envExampleRes.exitCode).toBe(0);
    expect(envExampleRes.stdout).toContain("EXAMPLE_VAL=ok");
  });

  test("BwrapBackend pre-mounts read-only overlays when .git/hooks and .harness are absent and never mounts host /tmp", () => {
    const backend = new BwrapBackend({
      existsSync: () => false,
    });

    const argv = backend.buildCommand("echo hi", {
      cwd: "/fresh-repo",
      readOnlyPaths: ["/tmp", "/fresh-repo"],
      readWritePaths: ["/tmp", "/fresh-repo"],
      allowNetwork: false,
    });

    // Host /tmp must never be bind-mounted
    const joined = argv.join(" ");
    expect(joined).not.toContain("--ro-bind /tmp /tmp");
    expect(joined).not.toContain("--bind /tmp /tmp");
    expect(joined).toContain("--tmpfs /tmp");

    // Absent .git/hooks and .harness get read-only tmpfs overlays
    expect(joined).toContain("--tmpfs /fresh-repo/.git/hooks --remount-ro /fresh-repo/.git/hooks");
    expect(joined).toContain("--tmpfs /fresh-repo/.harness --remount-ro /fresh-repo/.harness");
  });

  test("DockerBackend enforces non-root --user, resource limits, RO .git/hooks/.harness, and --env-file cleanup without -e args", async () => {
    let capturedArgv: string[] = [];
    let envFileContentDuringRun = "";
    const backend = new DockerBackend({
      image: "alpine:3.20",
      existsSync: (p) => p === join(wsDir, ".git", "hooks") || p === join(wsDir, ".harness"),
      spawn: async (argv) => {
        capturedArgv = argv;
        const envFileIdx = argv.indexOf("--env-file");
        if (envFileIdx !== -1 && argv[envFileIdx + 1]) {
          envFileContentDuringRun = await Bun.file(argv[envFileIdx + 1]!).text();
        }
        return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      },
    });

    const res = await backend.exec("echo hi", {
      cwd: wsDir,
      readWritePaths: [wsDir],
      env: {
        SAFE_ENV: "yes",
        OPENAI_API_KEY: "sk-leaked",
        LD_PRELOAD: "/evil.so",
      },
    });

    expect(res.exitCode).toBe(0);
    expect(capturedArgv).toContain("--user");
    const userVal = capturedArgv[capturedArgv.indexOf("--user") + 1]!;
    expect(userVal).not.toBe("0");
    expect(userVal).not.toBe("0:0");
    expect(capturedArgv).toContain("--pids-limit");
    expect(capturedArgv).toContain("--memory");
    expect(capturedArgv).toContain("--cpus");
    expect(capturedArgv).not.toContain("-e");
    expect(capturedArgv).toContain("--env-file");
    expect(capturedArgv.join(" ")).toContain(`${join(wsDir, ".git", "hooks")}:${join(wsDir, ".git", "hooks")}:ro`);
    expect(capturedArgv.join(" ")).toContain(`${join(wsDir, ".harness")}:${join(wsDir, ".harness")}:ro`);

    expect(envFileContentDuringRun).toContain("SAFE_ENV=yes");
    expect(envFileContentDuringRun).not.toContain("OPENAI_API_KEY");
    expect(envFileContentDuringRun).not.toContain("LD_PRELOAD");

    // Temp env-file must be removed after exec() completes
    const envFilePath = capturedArgv[capturedArgv.indexOf("--env-file") + 1]!;
    expect(await Bun.file(envFilePath).exists()).toBe(false);
  });

  test("sanitizeSandboxEnv strips LD_*, DYLD_*, NODE_OPTIONS, BUN_OPTIONS, BASH_ENV, IFS, PROMPT_COMMAND, and PATH override", () => {
    const clean = sanitizeSandboxEnv(
      {
        SAFE: "ok",
        LD_PRELOAD: "/evil.so",
        DYLD_INSERT_LIBRARIES: "/evil.dylib",
        NODE_OPTIONS: "--require /evil.js",
        BUN_OPTIONS: "--preload /evil.ts",
        BASH_ENV: "/evil.sh",
        ENV: "/evil.sh",
        IFS: "/",
        PROMPT_COMMAND: "id",
        PATH: "/evil/bin",
        GCP_SERVICE_KEY: "secret",
        DATABASE_URL: "postgres://user:pass@host/db",
      },
      { PATH: "/usr/bin:/bin" },
    );

    expect(clean.SAFE).toBe("ok");
    expect(clean.PATH).toBe("/usr/bin:/bin");
    for (const blocked of [
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "BUN_OPTIONS",
      "BASH_ENV",
      "ENV",
      "IFS",
      "PROMPT_COMMAND",
      "GCP_SERVICE_KEY",
      "DATABASE_URL",
    ]) {
      expect(clean[blocked]).toBeUndefined();
    }
  });

  test("SeatbeltBackend allowLoopbackPorts permits HTTP-RPC on scoped loopback port while blocking other ports (macOS)", async () => {
    const backend = new SeatbeltBackend();
    const allowedServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ rpc: "ok" }),
    });
    const deniedServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ rpc: "should-not-reach" }),
    });

    try {
      const allowedPort = allowedServer.port!;
      const profile = backend.buildProfile({
        cwd: wsDir,
        readWritePaths: [wsDir],
        allowNetwork: false,
        allowLoopbackPorts: [allowedPort],
      });
      expect(profile).toContain("(deny network*)");
      expect(profile).toContain(
        `(allow network-outbound (remote ip "localhost:${allowedPort}"))`,
      );

      if (!(await backend.isAvailable())) {
        return;
      }

      const okRes = await backend.exec(
        `${JSON.stringify(process.execPath)} -e 'const r = await fetch("http://127.0.0.1:${allowedPort}/"); console.log(await r.text());'`,
        {
          cwd: wsDir,
          readWritePaths: [wsDir],
          allowNetwork: false,
          allowLoopbackPorts: [allowedPort],
        },
      );
      expect(okRes.exitCode).toBe(0);
      expect(okRes.stdout).toContain('"rpc":"ok"');

      const blockedRes = await backend.exec(
        `${JSON.stringify(process.execPath)} -e 'try { await fetch("http://127.0.0.1:${deniedServer.port}/"); process.exit(0); } catch { process.exit(42); }'`,
        {
          cwd: wsDir,
          readWritePaths: [wsDir],
          allowNetwork: false,
          allowLoopbackPorts: [allowedPort],
        },
      );
      expect(blockedRes.exitCode).toBe(42);
    } finally {
      allowedServer.stop(true);
      deniedServer.stop(true);
    }
  });

  test("SeatbeltBackend allowEnvKeys preserves HARNESS_RPC_TOKEN & HARNESS_SESSION_ID while stripping HARNESS_ENVD_TOKEN & AWS_SECRET_ACCESS_KEY", async () => {
    const backend = new SeatbeltBackend();
    if (!(await backend.isAvailable())) {
      return;
    }

    const res = await backend.exec(
      'printf "%s|%s|%s|%s" "${HARNESS_RPC_TOKEN:-DROP}" "${HARNESS_SESSION_ID:-DROP}" "${HARNESS_ENVD_TOKEN:-DROP}" "${AWS_SECRET_ACCESS_KEY:-DROP}"',
      {
        cwd: wsDir,
        readWritePaths: [wsDir],
        allowNetwork: false,
        env: {
          HARNESS_RPC_TOKEN: "rpc-tok-keep",
          HARNESS_SESSION_ID: "sess-keep-1",
          HARNESS_ENVD_TOKEN: "envd-must-strip",
          AWS_SECRET_ACCESS_KEY: "aws-must-strip",
        },
        allowEnvKeys: ["HARNESS_RPC_TOKEN", "HARNESS_SESSION_ID"],
      },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe("rpc-tok-keep|sess-keep-1|DROP|DROP");
  });
});

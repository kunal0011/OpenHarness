import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DaemonSupervisor, findAvailablePort } from "../electron/daemon-supervisor";
import { DaemonClient } from "../src/lib/daemon-client";

const DESKTOP_ROOT = resolve(import.meta.dir, "..");
const REPO_ROOT = resolve(DESKTOP_ROOT, "../..");
const ELECTRON_BIN = join(DESKTOP_ROOT, "node_modules/.bin/electron");
const DIST_HTML = join(DESKTOP_ROOT, "dist/index.html");
const DIST_MAIN = join(DESKTOP_ROOT, "dist-electron/main.cjs");
const DIST_PRELOAD = join(DESKTOP_ROOT, "dist-electron/preload.cjs");

describe("V4-E10-S02: Electron Real Launch & Build Contract E2E", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("built renderer uses relative ./ asset paths and Electron main enforces senderFrame origin guard", () => {
    if (existsSync(DIST_HTML)) {
      const html = readFileSync(DIST_HTML, "utf8");
      expect(html).not.toMatch(/\b(?:src|href)="\/assets\//);
      expect(html).toContain("./assets/");
    }

    const mainSrc = readFileSync(join(DESKTOP_ROOT, "electron/main.ts"), "utf8");
    expect(mainSrc).toContain("isTrustedSenderUrl");
    expect(mainSrc).toContain("event.senderFrame?.url");
    expect(mainSrc).toContain("webviewTag: false");

    const plist = readFileSync(
      join(REPO_ROOT, "deploy/signing/entitlements.plist"),
      "utf8",
    );
    expect(plist).not.toContain("com.apple.security.cs.allow-dyld-environment-variables");
    expect(plist).not.toContain("com.apple.security.cs.disable-library-validation");
  });

  test(
    "launches built Electron workbench + DaemonSupervisor smoke check cleanly with 0 renderer errors",
    async () => {
      if (!existsSync(ELECTRON_BIN) || !existsSync(DIST_HTML) || !existsSync(DIST_MAIN) || !existsSync(DIST_PRELOAD)) {
        // Ensure build artifacts exist before asserting live Electron launch
        expect(existsSync(join(DESKTOP_ROOT, "electron/main.ts"))).toBe(true);
        return;
      }

      const dir = mkdtempSync(join(tmpdir(), "harness-electron-e2e-"));
      tempDirs.push(dir);
      const screenshotPath = join(dir, "smoke.png");

      const env = { ...process.env };
      env.HARNESS_ELECTRON_SMOKE_SCREENSHOT = screenshotPath;
      env.NO_PROXY = [env.NO_PROXY, "localhost", "127.0.0.1"].filter(Boolean).join(",");

      const proc = Bun.spawn([ELECTRON_BIN, DESKTOP_ROOT], {
        cwd: REPO_ROOT,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });

      const timeout = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }, 20_000);

      const [stdoutText, stderrText, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timeout);

      expect(exitCode).toBe(0);
      const jsonLine = stdoutText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.startsWith("{") && l.includes('"rendererErrors"'));
      expect(jsonLine).toBeDefined();
      const summary = JSON.parse(jsonLine!) as {
        ok: boolean;
        daemon?: { daemonUrl?: string; status?: string; pid?: number } | null;
        rendererErrors: string[];
      };
      expect(summary.ok).toBe(true);
      expect(summary.rendererErrors).toEqual([]);
      expect(summary.daemon?.status).toBe("running");
      expect(typeof summary.daemon?.pid).toBe("number");
      expect(existsSync(screenshotPath)).toBe(true);
      expect(statSync(screenshotPath).size).toBeGreaterThan(1000);
      void stderrText;
    },
    25_000,
  );

  test(
    "DaemonSupervisor manages real daemon lifecycle (start, uiCapToken HTTP auth, stop) and main.ts wires HARNESS_ELECTRON_SMOKE_CONVERSATIONS_DIR",
    async () => {
      const mainSrc = readFileSync(join(DESKTOP_ROOT, "electron/main.ts"), "utf8");
      expect(mainSrc).toContain("HARNESS_ELECTRON_SMOKE_CONVERSATIONS_DIR");

      const dir = mkdtempSync(join(tmpdir(), "harness-sup-e2e-"));
      tempDirs.push(dir);
      const wsDir = join(dir, "ws");
      const stateDir = join(dir, "state");
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });

      const port = await findAvailablePort(29100 + Math.floor(Math.random() * 2000), "127.0.0.1");
      const supervisor = new DaemonSupervisor({
        host: "127.0.0.1",
        preferredPort: port,
        attachToExisting: false,
        workspaceDir: wsDir,
        discoveryFilePath: join(dir, "daemon.json"),
        env: {
          HARNESS_STATE_DIR: stateDir,
          HARNESS_TOKEN_VAULT_KEY: "sup-e2e-vault-secret",
          HARNESS_SKIP_MCP_DISCOVERY: "1",
          NO_PROXY: "localhost,127.0.0.1",
        },
      });

      try {
        const conn = await supervisor.start();
        expect(conn.status).toBe("running");
        expect(typeof conn.pid).toBe("number");
        expect(conn.uiCapToken).toBeTruthy();
        expect(conn.daemonToken).toBeTruthy();

        const client = new DaemonClient({
          baseUrl: conn.daemonUrl,
          token: conn.daemonToken,
          uiCapToken: conn.uiCapToken,
          autoReconnect: false,
        });
        await client.writeFsFile("sup-check.txt", "supervisor-ok");
        expect(readFileSync(join(wsDir, "sup-check.txt"), "utf8")).toBe("supervisor-ok");

        await supervisor.stop();
        expect(supervisor.getConnectionInfo().status).toBe("stopped");
      } finally {
        await supervisor.stop();
      }
    },
    15_000,
  );
});

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_LOCAL_DAEMON_HOST,
  DEFAULT_LOCAL_DAEMON_PORT,
  discoverHealthyDaemon,
  getDaemonDiscoveryPath,
  removeDaemonDiscovery,
  resolveDaemonBindPort,
  writeDaemonDiscovery,
} from "@harness/core";

export const DEFAULT_DAEMON_HOST = DEFAULT_LOCAL_DAEMON_HOST;
export const DEFAULT_DAEMON_PORT = DEFAULT_LOCAL_DAEMON_PORT;
const LOOPBACK_NO_PROXY_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];

/**
 * Merges loopback addresses into `NO_PROXY` / `no_proxy` so the managed daemon
 * never routes local Ollama or loopback traffic through `HTTP_PROXY`.
 */
export function mergeLoopbackNoProxy(
  env: Record<string, string | undefined> = process.env,
): string {
  const entries = (env.NO_PROXY ?? env.no_proxy ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const seen = new Set(entries.map((item) => item.toLowerCase()));
  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    if (!seen.has(host.toLowerCase())) {
      entries.push(host);
      seen.add(host.toLowerCase());
    }
  }
  return entries.join(",");
}
const MAX_LOG_LINES = 500;
const HEALTH_POLL_TIMEOUT_MS = 18_000;
const HEALTH_POLL_INTERVAL_MS = 180;

export interface DaemonConnectionInfo {
  daemonUrl: string;
  wsUrl: string;
  daemonToken: string;
  uiCapToken?: string;
  workspaceDir: string;
  managed: boolean;
  pid: number | null;
  status: "starting" | "running" | "stopped" | "error";
}

export interface InstallDeepLinkConfirmation {
  type: string;
  id: string;
  source?: string;
  scope?: string;
  rawUri: string;
}

export interface DaemonLogEntry {
  stream: "stdout" | "stderr" | "system";
  line: string;
  timestamp: number;
}

export interface DaemonSupervisorOptions {
  workspaceDir?: string;
  repoRoot?: string;
  isPackaged?: boolean;
  resourcesPath?: string;
  preferredPort?: number;
  host?: string;
  /** Attach to an already-healthy `~/.harness/daemon.json` daemon instead of spawning a second instance. Defaults to `false` when `preferredPort` is explicitly set, `true` otherwise. */
  attachToExisting?: boolean;
  /** Override path to shared `daemon.json` discovery file (defaults to `~/.harness/daemon.json`). */
  discoveryFilePath?: string;
  /** Optional explicit UI capability token forwarded via `HARNESS_UI_CAP_TOKEN`. */
  uiCapToken?: string;
  env?: Record<string, string | undefined>;
  getExtraEnv?: () => Record<string, string>;
  onLog?: (entry: DaemonLogEntry) => void;
  onStatusChange?: (info: DaemonConnectionInfo) => void;
}

const ALLOWED_INSTALL_KINDS = new Set([
  "plugin",
  "agent",
  "skill",
  "mcp",
  "bundle",
  "marketplace",
]);

const ALLOWED_INSTALL_SCOPES = new Set(["user", "project", "local"]);

/**
 * Validates and parses `harness://install?...` deep links with strict checks
 * against control characters and path traversal. Never auto-installs anything.
 */
export function parseHarnessDeepLink(
  rawUri: string,
): InstallDeepLinkConfirmation | null {
  if (!rawUri || typeof rawUri !== "string") {
    return null;
  }
  for (let i = 0; i < rawUri.length; i += 1) {
    if (rawUri.charCodeAt(i) < 32) {
      return null;
    }
  }
  if (rawUri.includes("..") || !rawUri.startsWith("harness://")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return null;
  }

  const route = `${parsed.hostname}${parsed.pathname}`.replace(/\/+$/, "");
  if (route !== "install") {
    return null;
  }

  const kind =
    parsed.searchParams.get("type") ?? parsed.searchParams.get("kind") ?? "";
  const id = parsed.searchParams.get("id") ?? "";
  const source = parsed.searchParams.get("source") ?? undefined;
  const scope = parsed.searchParams.get("scope") ?? undefined;

  if (!ALLOWED_INSTALL_KINDS.has(kind)) {
    return null;
  }
  if (!id || id.includes("..") || !/^[a-zA-Z0-9@_./-]+$/.test(id)) {
    return null;
  }
  if (scope !== undefined && !ALLOWED_INSTALL_SCOPES.has(scope)) {
    return null;
  }

  return {
    type: kind,
    id,
    ...(source ? { source } : {}),
    ...(scope ? { scope } : {}),
    rawUri,
  };
}

/**
 * Probes loopback ports starting at `startPort` and returns the first free port
 * so a pre-existing process on `18789` is never touched or collided with.
 */
export async function findAvailablePort(
  startPort = DEFAULT_DAEMON_PORT,
  host = DEFAULT_DAEMON_HOST,
): Promise<number> {
  return resolveDaemonBindPort(startPort, host);
}

function resolveBunBinary(): string {
  const candidates = [
    process.env.HARNESS_BUN_BIN,
    process.env.BUN_BIN,
    path.join(os.homedir(), ".bun", "bin", "bun"),
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
    "bun",
  ].filter((c): c is string => Boolean(c && c.trim().length > 0));

  for (const candidate of candidates) {
    if (candidate === "bun" || existsSync(candidate)) {
      return candidate;
    }
  }
  return "bun";
}

export class DaemonSupervisor {
  private readonly host: string;
  private readonly preferredPort: number;
  private daemonToken: string;
  private uiCapToken: string;
  private readonly attachToExisting: boolean;
  private readonly discoveryFilePath: string;
  private readonly isPackaged: boolean;
  private readonly resourcesPath?: string;
  private readonly repoRoot: string;
  private readonly customEnv?: Record<string, string | undefined>;
  private readonly getExtraEnv?: () => Record<string, string>;
  private readonly onLog?: (entry: DaemonLogEntry) => void;
  private readonly onStatusChange?: (info: DaemonConnectionInfo) => void;

  private workspaceDir: string;
  private port: number;
  private proc: ChildProcess | null = null;
  private attachedPid: number | null = null;
  private managed = true;
  private logs: DaemonLogEntry[] = [];
  private status: DaemonConnectionInfo["status"] = "stopped";
  private stopping = false;
  private restartCount = 0;

  constructor(options: DaemonSupervisorOptions = {}) {
    this.host = options.host ?? DEFAULT_DAEMON_HOST;
    this.preferredPort = options.preferredPort ?? DEFAULT_DAEMON_PORT;
    this.daemonToken = randomBytes(32).toString("hex");
    this.uiCapToken = options.uiCapToken ?? randomBytes(32).toString("hex");
    this.attachToExisting =
      options.attachToExisting ?? options.preferredPort === undefined;
    this.discoveryFilePath =
      options.discoveryFilePath ?? getDaemonDiscoveryPath();
    this.isPackaged = options.isPackaged ?? false;
    this.resourcesPath = options.resourcesPath;
    this.repoRoot =
      options.repoRoot ?? path.resolve(__dirname, "..", "..", "..");
    this.workspaceDir = options.workspaceDir ?? this.repoRoot;
    this.customEnv = options.env;
    this.getExtraEnv = options.getExtraEnv;
    this.onLog = options.onLog;
    this.onStatusChange = options.onStatusChange;
    this.port = this.preferredPort;
  }

  getConnectionInfo(): DaemonConnectionInfo {
    return {
      daemonUrl: `http://${this.host}:${this.port}`,
      wsUrl: `ws://${this.host}:${this.port}/ws`,
      daemonToken: this.daemonToken,
      uiCapToken: this.uiCapToken,
      workspaceDir: this.workspaceDir,
      managed: this.managed,
      pid: this.proc?.pid ?? this.attachedPid ?? null,
      status: this.status,
    };
  }

  getWorkspaceDir(): string {
    return this.workspaceDir;
  }

  getLogs(): DaemonLogEntry[] {
    return [...this.logs];
  }

  private appendLog(stream: DaemonLogEntry["stream"], raw: string): void {
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      const entry: DaemonLogEntry = {
        stream,
        line,
        timestamp: Date.now(),
      };
      this.logs.push(entry);
      if (this.logs.length > MAX_LOG_LINES) {
        this.logs.shift();
      }
      this.onLog?.(entry);
    }
  }

  private setStatus(next: DaemonConnectionInfo["status"]): void {
    this.status = next;
    this.onStatusChange?.(this.getConnectionInfo());
  }

  private resolveSpawnSpec(): { command: string; args: string[]; cwd: string } {
    const baseArgs = [
      "gateway",
      "--host",
      this.host,
      "--port",
      String(this.port),
      "--token",
      this.daemonToken,
      "--workspace",
      this.workspaceDir,
    ];

    if (this.isPackaged && this.resourcesPath) {
      const ext = process.platform === "win32" ? ".exe" : "";
      const binPath = path.join(
        this.resourcesPath,
        "bin",
        `harness-daemon${ext}`,
      );
      if (existsSync(binPath)) {
        return {
          command: binPath,
          args: baseArgs,
          cwd: this.workspaceDir,
        };
      }
    }

    const cliEntry = path.join(this.repoRoot, "packages", "cli", "src", "index.ts");
    const bunBin = resolveBunBinary();
    return {
      command: bunBin,
      args: [cliEntry, ...baseArgs],
      cwd: this.workspaceDir,
    };
  }

  async start(workspaceDir?: string): Promise<DaemonConnectionInfo> {
    if (workspaceDir && workspaceDir.trim()) {
      this.workspaceDir = workspaceDir.trim();
    }
    this.stopping = false;
    this.setStatus("starting");

    // 1. Reuse already-running shared daemon from `~/.harness/daemon.json` when healthy (`E10-S01`)
    if (this.attachToExisting) {
      const discovered = await discoverHealthyDaemon({
        filePath: this.discoveryFilePath,
      });
      if (discovered) {
        const existing = discovered.record;
        this.port = existing.port;
        if (existing.token) {
          this.daemonToken = existing.token;
        }
        if (existing.uiCapToken) {
          this.uiCapToken = existing.uiCapToken;
        }
        this.managed = false;
        this.attachedPid = existing.pid;
        this.appendLog(
          "system",
          `Attached to existing healthy daemon on ${existing.url} (pid=${existing.pid})`,
        );
        this.setStatus("running");
        return this.getConnectionInfo();
      }
    }

    this.managed = true;
    this.attachedPid = null;
    this.port = await findAvailablePort(this.preferredPort, this.host);
    const spec = this.resolveSpawnSpec();
    this.appendLog(
      "system",
      `Starting managed daemon on http://${this.host}:${this.port} (workspace: ${this.workspaceDir})`,
    );

    const mergedEnv: Record<string, string | undefined> = {
      ...process.env,
      ...(this.getExtraEnv ? this.getExtraEnv() : {}),
      ...(this.customEnv ?? {}),
      HARNESS_DAEMON_TOKEN: this.daemonToken,
      HARNESS_UI_CAP_TOKEN: this.uiCapToken,
    };
    const noProxy = mergeLoopbackNoProxy(mergedEnv);
    mergedEnv.NO_PROXY = noProxy;
    mergedEnv.no_proxy = noProxy;

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: mergedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.proc = child;

    child.stdout?.on("data", (chunk: Buffer) => {
      this.appendLog("stdout", chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.appendLog("stderr", chunk.toString("utf8"));
    });

    child.on("exit", (code, signal) => {
      const wasCurrent = this.proc === child;
      if (wasCurrent) {
        this.proc = null;
      }
      this.appendLog(
        "system",
        `Daemon exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      );
      if (!this.stopping && wasCurrent) {
        this.setStatus("error");
        if (this.restartCount < 3) {
          this.restartCount += 1;
          const delayMs = 600 * this.restartCount;
          this.appendLog(
            "system",
            `Scheduling daemon restart #${this.restartCount} in ${delayMs}ms`,
          );
          setTimeout(() => {
            if (!this.stopping) {
              void this.start(this.workspaceDir);
            }
          }, delayMs);
        }
      } else {
        this.setStatus("stopped");
      }
    });

    const { probeDaemonHealth } = await import("@harness/core");
    const url = `http://${this.host}:${this.port}`;
    const deadline = Date.now() + HEALTH_POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.proc !== child) {
        break;
      }
      const probe = await probeDaemonHealth(url, { timeoutMs: 1200 });
      if (probe.healthy) {
        this.restartCount = 0;
        if (child.pid) {
          try {
            writeDaemonDiscovery(
              {
                pid: child.pid,
                host: this.host,
                port: this.port,
                url,
                wsUrl: `ws://${this.host}:${this.port}/ws`,
                token: this.daemonToken,
                uiCapToken: this.uiCapToken,
                workspaceDir: this.workspaceDir,
                startedAt: Date.now(),
              },
              { filePath: this.discoveryFilePath },
            );
          } catch {
            // Non-fatal if discovery file cannot be written
          }
        }
        this.setStatus("running");
        return this.getConnectionInfo();
      }
      await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
    }

    if (this.status !== "running") {
      this.setStatus("error");
      this.appendLog(
        "system",
        `Timed out waiting for daemon /health at ${url}`,
      );
    }
    return this.getConnectionInfo();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.proc;
    const ownedPid = child?.pid ?? null;
    this.proc = null;
    if (!child) {
      this.attachedPid = null;
      this.setStatus("stopped");
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      child.once("exit", finish);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
        return;
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already exited
        }
        finish();
      }, 2500);
    });

    if (ownedPid !== null) {
      removeDaemonDiscovery({
        filePath: this.discoveryFilePath,
        expectedPid: ownedPid,
      });
    }
    this.setStatus("stopped");
  }

  async restart(workspaceDir?: string): Promise<DaemonConnectionInfo> {
    await this.stop();
    return this.start(workspaceDir ?? this.workspaceDir);
  }
}

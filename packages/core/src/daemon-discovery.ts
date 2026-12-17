import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ensureLoopbackNoProxy } from "./model-registry";

export const DEFAULT_LOCAL_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_LOCAL_DAEMON_PORT = 18789;
export const FALLBACK_LOCAL_DAEMON_PORT = 18790;

export interface DaemonDiscoveryRecord {
  pid: number;
  host: string;
  port: number;
  url: string;
  wsUrl: string;
  token?: string;
  uiCapToken?: string;
  workspaceDir?: string;
  startedAt: number;
  version?: string;
}

export interface DaemonHealthProbeResult {
  healthy: boolean;
  statusCode?: number;
  payload?: Record<string, unknown>;
}

export interface DiscoverDaemonResult {
  record: DaemonDiscoveryRecord;
  health: DaemonHealthProbeResult;
}

export function getDaemonDiscoveryPath(stateDir?: string): string {
  const base = stateDir ? resolve(stateDir) : join(homedir(), ".harness");
  return join(base, "daemon.json");
}

/** Checks whether a POSIX PID is currently alive (best-effort, signal 0). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/**
 * Atomically writes `~/.harness/daemon.json` with strict `0600` permissions
 * so the daemon bearer token and UI capability secret are never world-readable.
 */
export function writeDaemonDiscovery(
  record: DaemonDiscoveryRecord,
  options?: { stateDir?: string; filePath?: string },
): string {
  const filePath =
    options?.filePath ?? getDaemonDiscoveryPath(options?.stateDir);
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on platforms without POSIX chmod
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort
  }
  return filePath;
}

/** Reads and validates `~/.harness/daemon.json`, returning `null` if missing or invalid. */
export function readDaemonDiscovery(options?: {
  stateDir?: string;
  filePath?: string;
}): DaemonDiscoveryRecord | null {
  const filePath =
    options?.filePath ?? getDaemonDiscoveryPath(options?.stateDir);
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonDiscoveryRecord>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.port !== "number" ||
      typeof parsed.url !== "string" ||
      !parsed.url.trim()
    ) {
      return null;
    }
    const host =
      typeof parsed.host === "string" && parsed.host.trim()
        ? parsed.host.trim()
        : DEFAULT_LOCAL_DAEMON_HOST;
    return {
      pid: parsed.pid,
      host,
      port: parsed.port,
      url: parsed.url.trim(),
      wsUrl:
        typeof parsed.wsUrl === "string" && parsed.wsUrl.trim()
          ? parsed.wsUrl.trim()
          : parsed.url.replace(/^http/i, "ws").replace(/\/+$/, "") + "/ws",
      ...(typeof parsed.token === "string" && parsed.token.length > 0
        ? { token: parsed.token }
        : {}),
      ...(typeof parsed.uiCapToken === "string" && parsed.uiCapToken.length > 0
        ? { uiCapToken: parsed.uiCapToken }
        : {}),
      ...(typeof parsed.workspaceDir === "string"
        ? { workspaceDir: parsed.workspaceDir }
        : {}),
      startedAt:
        typeof parsed.startedAt === "number" ? parsed.startedAt : Date.now(),
      ...(typeof parsed.version === "string"
        ? { version: parsed.version }
        : {}),
    };
  } catch {
    return null;
  }
}

/** Removes `~/.harness/daemon.json`, optionally verifying ownership by `expectedPid`. */
export function removeDaemonDiscovery(options?: {
  stateDir?: string;
  filePath?: string;
  expectedPid?: number;
}): boolean {
  const filePath =
    options?.filePath ?? getDaemonDiscoveryPath(options?.stateDir);
  if (!existsSync(filePath)) {
    return false;
  }
  if (options?.expectedPid !== undefined) {
    const current = readDaemonDiscovery({ filePath });
    if (current && current.pid !== options.expectedPid) {
      return false;
    }
  }
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Probes `GET <url>/health` bypassing proxy variables for loopback hosts. */
export async function probeDaemonHealth(
  url: string,
  options?: { timeoutMs?: number; fetchFn?: typeof fetch },
): Promise<DaemonHealthProbeResult> {
  ensureLoopbackNoProxy(process.env);
  const fetchFn = options?.fetchFn ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 1200;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const cleanUrl = url.replace(/\/+$/, "");
    const res = await fetchFn(`${cleanUrl}/health`, {
      method: "GET",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      return { healthy: false, statusCode: res.status };
    }
    let payload: Record<string, unknown> | undefined;
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      // Plain-text 200 OK is still healthy
    }
    return { healthy: true, statusCode: res.status, payload };
  } catch {
    return { healthy: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Discovers a running, healthy local daemon from `~/.harness/daemon.json`.
 * Automatically cleans up stale records whose PID is dead or unreachable.
 */
export async function discoverHealthyDaemon(options?: {
  stateDir?: string;
  filePath?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  isAliveFn?: (pid: number) => boolean;
}): Promise<DiscoverDaemonResult | null> {
  const filePath =
    options?.filePath ?? getDaemonDiscoveryPath(options?.stateDir);
  const record = readDaemonDiscovery({ filePath });
  if (!record) {
    return null;
  }

  const checkAlive = options?.isAliveFn ?? isPidAlive;
  if (!checkAlive(record.pid)) {
    removeDaemonDiscovery({ filePath, expectedPid: record.pid });
    return null;
  }

  const health = await probeDaemonHealth(record.url, {
    timeoutMs: options?.timeoutMs,
    fetchFn: options?.fetchFn,
  });
  if (!health.healthy) {
    removeDaemonDiscovery({ filePath, expectedPid: record.pid });
    return null;
  }

  return { record, health };
}

function canBindLoopbackPort(
  port: number,
  host: string,
): Promise<number | null> {
  return new Promise((resolvePort) => {
    const srv = net.createServer();
    srv.unref();
    (srv as unknown as NodeJS.EventEmitter).once("error", () =>
      resolvePort(null),
    );
    srv.listen(port, host, () => {
      const addr = srv.address();
      const bound =
        addr && typeof addr === "object" ? addr.port : port || null;
      srv.close(() => resolvePort(bound));
    });
  });
}

/**
 * Selects an open loopback port starting at `preferredPort` (default `18789`),
 * falling back cleanly to `18790`+ if occupied. Pass `0` to request an ephemeral port.
 */
export async function resolveDaemonBindPort(
  preferredPort = DEFAULT_LOCAL_DAEMON_PORT,
  host = DEFAULT_LOCAL_DAEMON_HOST,
): Promise<number> {
  if (preferredPort === 0) {
    return 0;
  }
  for (
    let candidate = preferredPort;
    candidate < preferredPort + 15;
    candidate += 1
  ) {
    const bound = await canBindLoopbackPort(candidate, host);
    if (bound !== null) {
      return bound;
    }
  }
  const ephemeral = await canBindLoopbackPort(0, host);
  if (ephemeral !== null) {
    return ephemeral;
  }
  throw new Error(
    `Unable to bind loopback port near ${preferredPort} on ${host}`,
  );
}

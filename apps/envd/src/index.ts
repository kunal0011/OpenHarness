import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  writeSync,
  type FSWatcher,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DiffHunk } from "@harness/core";
import { computeUnifiedDiff } from "@harness/tools";

const MAX_WATCHED_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const DEFAULT_CHUNK_SIZE = 64 * 1024;
const DEFAULT_FS_LIST_LIMIT = 1_000;
const PR_SET_DUMPABLE = 4;
const MAX_SYMLINK_DEPTH = 40;

export const MAX_BASELINE_FILES = 10_000;
export const MAX_BASELINE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_ENVD_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const BUDGET_ALERT_ENVD_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_PREEMPTION_GRACE_MS = 30_000;

const SAFE_ENV_FILENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const PROTECTED_DIR_SEGMENTS = new Set([
  ".git",
  ".harness",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
]);

const PROTECTED_EXACT_FILENAMES = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  "application_default_credentials.json",
]);

const PROTECTED_EXTENSIONS = [".pem", ".key", ".p12"] as const;

const SAFE_CHILD_BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "TZ",
  "NO_PROXY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "HARNESS_WORKSPACE_DIR",
] as const;

const SECRET_ENV_KEY_PATTERN =
  /(secret|token|password|passwd|api_key|apikey|private_key|access_key|credential|credentials|auth|cookie|session|(^|_)key$|^aws_|^openai_|^anthropic_|^google_api|^google_oauth|^gemini_|^azure_openai_|^cohere_|^mistral_|^groq_|^openrouter_|^deepseek_|^perplexity_|^tavily_|^brave_api|^exa_api|^slack_|^discord_|^telegram_|^stripe_|^gcp_|^firebase_|^database_url$|^harness_envd_token|^harness_daemon_token$|^harness_ui_cap_token$)/i;

const DANGEROUS_INJECTION_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "BASH_ENV",
  "ENV",
  "IFS",
  "PROMPT_COMMAND",
  "HARNESS_ENVD_TOKEN",
  "HARNESS_ENVD_TOKEN_FILE",
  "HARNESS_DAEMON_TOKEN",
  "HARNESS_UI_CAP_TOKEN",
]);

function isDangerousEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (
    upper.startsWith("LD_") ||
    upper.startsWith("DYLD_") ||
    DANGEROUS_INJECTION_ENV_KEYS.has(upper)
  ) {
    return true;
  }
  return SECRET_ENV_KEY_PATTERN.test(key);
}

/**
 * Builds a sanitized child process environment that strips `HARNESS_ENVD_TOKEN`,
 * secret/credential env vars, and dynamic-linker/shell injection variables from
 * both host `baseEnv` and caller-supplied `explicitEnv`.
 */
export function buildSanitizedEnvdChildEnv(
  explicitEnv: Record<string, string | undefined> = {},
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    TERM: "xterm-256color",
  };

  for (const key of SAFE_CHILD_BASE_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0 && !isDangerousEnvKey(key)) {
      clean[key] = val;
    }
  }

  for (const [key, val] of Object.entries(baseEnv)) {
    if (
      key.startsWith("LC_") &&
      typeof val === "string" &&
      val.length > 0 &&
      !isDangerousEnvKey(key)
    ) {
      clean[key] = val;
    }
  }

  for (const [key, val] of Object.entries(explicitEnv)) {
    if (typeof val === "string" && !isDangerousEnvKey(key)) {
      clean[key] = val;
    }
  }

  if (!clean.TERM) {
    clean.TERM = "xterm-256color";
  }

  return clean;
}

/**
 * Resolves the required `envd` bearer token from explicit input or `HARNESS_ENVD_TOKEN`,
 * failing closed if unset or whitespace-only.
 */
export function resolveEnvdAuthToken(
  explicitToken?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const candidate =
    typeof explicitToken === "string"
      ? explicitToken.trim()
      : (env.HARNESS_ENVD_TOKEN ?? "").trim();
  if (candidate.length === 0) {
    throw new Error(
      "EnvdServer requires a non-empty HARNESS_ENVD_TOKEN / bearer token (fail-closed)",
    );
  }
  return candidate;
}

export interface EnvdServerOptions {
  /** Bearer token required on all HTTP and WebSocket connections (or falls back to HARNESS_ENVD_TOKEN if omitted? No: pass explicitly or via resolveEnvdAuthToken). */
  token: string;
  /** Optional session ID scoping this envd server / workspace watcher. */
  sessionId?: string;
  /** Bind host address (default: "127.0.0.1"). */
  hostname?: string;
  /** Bind port (default: 0 for OS-assigned ephemeral port). */
  port?: number;
  /** Workspace root monitored for FS changes and used as default cwd. */
  workspaceDir?: string;
  /** Debounce window in milliseconds for FS watch diffs (clamped to 50..150, default 80). */
  debounceMs?: number;
  /** Maximum baseline files cached in RAM during initial scan (default: 10,000). */
  maxBaselineFiles?: number;
  /** Maximum total baseline bytes cached in RAM during initial scan (default: 50 MiB). */
  maxBaselineBytes?: number;
  /** Idle timeout in ms before invoking `onIdleShutdown` and shutting down (default: 15m). */
  idleTimeoutMs?: number;
  /** Tighter idle timeout used when `budgetAlertActive` is true (default: 5m). */
  budgetAlertIdleTimeoutMs?: number;
  /** Whether Tier-1 budget alert tighter idle timeout is active. */
  budgetAlertActive?: boolean;
  /** Optional callback invoked when the idle timer triggers before shutdown. */
  onIdleShutdown?: () => Promise<void> | void;
  /** Optional callback invoked on `snapshot.sync` RPC. */
  onSnapshotSync?: (info: {
    reason: string;
    workspaceDir: string;
  }) => Promise<void> | void;
  /** Optional callback invoked on GCE Spot `SIGTERM` preemption flush (30s default grace). */
  onPreemptionFlush?: (info: {
    signal: string;
    workspaceDir: string;
    deadlineMs: number;
  }) => Promise<void> | void;
  /** Preemption flush grace window in milliseconds (default: 30_000). */
  preemptionGraceMs?: number;
  /** Register a process-level `SIGTERM` handler when `true` (default: false). */
  trapSigterm?: boolean;
  /** Optional allowlist of localhost ports permitted for `/proxy/:port/*`. */
  allowedProxyPorts?: number[];
  /** Injectable fetch implementation for localhost port-forwarding proxy. */
  proxyFetch?: typeof fetch;
}

export interface EnvdFsListEntry {
  name: string;
  path: string;
  isFile: boolean;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
}

export type EnvdInboundMessage =
  | {
      type: "pty.spawn";
      id?: string;
      cmd: string | string[];
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      cols?: number;
      rows?: number;
    }
  | {
      type: "exec";
      id?: string;
      cmd: string | string[];
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
    }
  | {
      type: "pty.input";
      id: string;
      data: string;
    }
  | {
      type: "pty.resize";
      id: string;
      cols: number;
      rows: number;
    }
  | {
      type: "pty.kill";
      id: string;
      signal?: NodeJS.Signals | number;
    }
  | {
      type: "fs.read";
      id?: string;
      path: string;
      offset?: number;
      length?: number;
      chunkSize?: number;
      encoding?: "utf8" | "base64";
    }
  | {
      type: "fs.write";
      id?: string;
      path: string;
      content: string;
      createDirectories?: boolean;
      offset?: number;
      append?: boolean;
      truncate?: boolean;
      encoding?: "utf8" | "base64";
    }
  | {
      type: "fs.stat";
      id?: string;
      path: string;
    }
  | {
      type: "fs.list";
      id?: string;
      path?: string;
      recursive?: boolean;
      limit?: number;
    }
  | {
      type: "fs.mkdir";
      id?: string;
      path: string;
      recursive?: boolean;
    }
  | {
      type: "fs.delete";
      id?: string;
      path: string;
      recursive?: boolean;
    }
  | {
      type: "fs.rename";
      id?: string;
      from: string;
      to: string;
      overwrite?: boolean;
    }
  | {
      type: "snapshot.sync";
      id?: string;
      reason?: string;
    }
  | {
      type: "shutdown";
    };

export type EnvdOutboundMessage =
  | {
      type: "pty.output";
      id: string;
      stream: "stdout" | "stderr" | "pty";
      data: string;
    }
  | {
      type: "pty.exit";
      id: string;
      exitCode: number;
    }
  | {
      type: "file.changed";
      path: string;
      unifiedDiff: string;
      hunks: DiffHunk[];
    }
  | {
      type: "fs.chunk";
      id?: string;
      op: "read";
      path: string;
      chunkIndex: number;
      offset: number;
      data: string;
      encoding: "utf8" | "base64";
      eof: boolean;
    }
  | {
      type: "fs.result";
      id?: string;
      op: "read" | "write" | "stat" | "list" | "mkdir" | "delete" | "rename";
      ok: boolean;
      path: string;
      content?: string;
      encoding?: "utf8" | "base64";
      offset?: number;
      bytesRead?: number;
      eof?: boolean;
      bytesWritten?: number;
      exists?: boolean;
      isFile?: boolean;
      isDirectory?: boolean;
      size?: number;
      mtimeMs?: number;
      entries?: EnvdFsListEntry[];
      truncated?: boolean;
      created?: boolean;
      deleted?: boolean;
      from?: string;
      to?: string;
      error?: string;
    }
  | {
      type: "snapshot.synced";
      id?: string;
      ok: boolean;
      timestamp: number;
      error?: string;
    }
  | {
      type: "error";
      id?: string;
      code?: number;
      message: string;
    };

interface ActiveProcess {
  id: string;
  proc: Bun.Subprocess;
  cols: number;
  rows: number;
  isPty: boolean;
  ownerClientId: string;
  ownerSessionId?: string;
}

interface ProxyWsState {
  upstream: WebSocket;
  clientWs: Bun.ServerWebSocket<WsData> | null;
  pendingUpstreamFrames: Array<{ data: string | Uint8Array }>;
  closed: boolean;
}

type WsData = {
  clientId: string;
  sessionId?: string;
  proxyState?: ProxyWsState;
};

interface BroadcastScope {
  ownerClientId?: string;
  sessionId?: string;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function tokensEqual(expected: string, candidate: string | null): boolean {
  if (!expected || !candidate) return false;
  return timingSafeEqual(sha256Digest(expected), sha256Digest(candidate));
}

function extractToken(req: Request, url: URL): string | null {
  const auth = req.headers.get("authorization");
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  const protocolHeader = req.headers.get("sec-websocket-protocol");
  if (protocolHeader) {
    for (const part of protocolHeader.split(",")) {
      const trimmed = part.trim();
      if (trimmed.startsWith("bearer.")) {
        return trimmed.slice("bearer.".length).trim();
      }
      if (trimmed.startsWith("harness-token.")) {
        return trimmed.slice("harness-token.".length).trim();
      }
    }
  }
  const queryToken = url.searchParams.get("token");
  if (queryToken && queryToken.length > 0) {
    return queryToken;
  }
  return null;
}

function extractSessionId(req: Request, url: URL): string | undefined {
  const headerSid = req.headers.get("x-harness-session-id")?.trim();
  if (headerSid) return headerSid;
  const querySid = url.searchParams.get("sessionId")?.trim();
  return querySid || undefined;
}

function clampDim(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(1000, Math.floor(value)));
}

function buildArgv(cmd: string | string[], args?: string[]): string[] {
  if (Array.isArray(cmd)) {
    return cmd;
  }
  if (args && args.length > 0) {
    return [cmd, ...args];
  }
  return ["/bin/sh", "-c", cmd];
}

function isInsideOrEqual(target: string, dir: string): boolean {
  const rel = relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function resolveSafeRealPath(
  targetPath: string,
  baseDir: string,
  depth = 0,
): string {
  const absPath = resolve(baseDir, targetPath);
  try {
    return realpathSync(absPath);
  } catch {
    // Path does not exist yet or is a dangling symlink; walk upward.
  }

  const remainingSegments: string[] = [];
  let cursor = absPath;

  while (true) {
    if (depth < MAX_SYMLINK_DEPTH) {
      try {
        const lstat = lstatSync(cursor);
        if (lstat.isSymbolicLink()) {
          const linkTarget = readlinkSync(cursor);
          const resolvedLink = isAbsolute(linkTarget)
            ? linkTarget
            : resolve(dirname(cursor), linkTarget);
          const realTarget = resolveSafeRealPath(
            resolvedLink,
            baseDir,
            depth + 1,
          );
          return remainingSegments.length > 0
            ? join(realTarget, ...remainingSegments)
            : realTarget;
        }
      } catch {
        // Does not exist yet; continue walking upward.
      }
    }

    try {
      const realAncestor = realpathSync(cursor);
      return remainingSegments.length > 0
        ? join(realAncestor, ...remainingSegments)
        : realAncestor;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {
        return absPath;
      }
      const segment = cursor.slice(parent.length).replace(/^[\\/]+/, "");
      if (segment.length > 0) {
        remainingSegments.unshift(segment);
      }
      cursor = parent;
    }
  }
}

function checkProtectedRelPath(posixRel: string): string | null {
  if (!posixRel || posixRel === ".") {
    return null;
  }
  const segments = posixRel.split("/").filter(Boolean);
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (PROTECTED_DIR_SEGMENTS.has(lower)) {
      return `Protected directory segment "${segment}" is not accessible`;
    }
  }

  const base = segments[segments.length - 1] ?? "";
  const baseLower = base.toLowerCase();
  if (
    baseLower === ".env" ||
    (baseLower.startsWith(".env.") && !SAFE_ENV_FILENAMES.has(baseLower))
  ) {
    return `Secret environment file "${base}" is protected`;
  }
  if (baseLower.startsWith("id_rsa") || baseLower.startsWith("id_ed25519")) {
    return `SSH private key file "${base}" is protected`;
  }
  if (PROTECTED_EXACT_FILENAMES.has(baseLower)) {
    return `Protected credential file "${base}" is not accessible`;
  }
  for (const ext of PROTECTED_EXTENSIONS) {
    if (baseLower.endsWith(ext)) {
      return `Protected key/certificate file "${base}" is not accessible`;
    }
  }

  return null;
}

function normalizeWatchRelPath(
  workspaceDir: string,
  targetPath: string,
): string | null {
  const resolved = resolve(workspaceDir, targetPath);
  const rel = relative(workspaceDir, resolved);
  if (
    rel.length === 0 ||
    rel === "." ||
    rel.startsWith("..") ||
    isAbsolute(rel)
  ) {
    return null;
  }
  const posixRel = rel.split(sep).join("/");
  if (
    posixRel === ".git" ||
    posixRel.startsWith(".git/") ||
    posixRel === "node_modules" ||
    posixRel.startsWith("node_modules/")
  ) {
    return null;
  }
  if (checkProtectedRelPath(posixRel) !== null) {
    return null;
  }
  return posixRel;
}

function readRegularUtf8(absPath: string): string | null {
  try {
    if (!existsSync(absPath)) return "";
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_WATCHED_FILE_BYTES) {
      return null;
    }
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

function makeStatusError(message: string, statusCode: number): Error & {
  statusCode: number;
} {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

function normalizeWsCloseCode(code?: number): number {
  if (
    typeof code === "number" &&
    Number.isInteger(code) &&
    (code === 1000 || (code >= 3000 && code <= 4999))
  ) {
    return code;
  }
  return 1000;
}

/**
 * In-sandbox daemon hosted on `Bun.serve` providing bearer-authenticated
 * PTY/process multiplexing, debounced workspace FS diff streaming, chunked FS RPCs,
 * streaming HTTP/WebSocket localhost port proxy, and graceful shutdown draining.
 */
export class EnvdServer {
  private readonly token: string;
  private readonly serverSessionId?: string;
  private readonly hostname: string;
  private readonly requestedPort: number;
  readonly workspaceDir: string;
  readonly debounceMs: number;
  private readonly maxBaselineFiles: number;
  private readonly maxBaselineBytes: number;
  private readonly normalIdleTimeoutMs: number;
  private readonly budgetAlertIdleTimeoutMs: number;
  private readonly onIdleShutdown?: () => Promise<void> | void;
  private readonly onSnapshotSync?: EnvdServerOptions["onSnapshotSync"];
  private readonly onPreemptionFlush?: EnvdServerOptions["onPreemptionFlush"];
  private readonly preemptionGraceMs: number;
  private readonly trapSigterm: boolean;
  private readonly allowedProxyPorts?: Set<number>;
  private readonly proxyFetch: typeof fetch;

  private budgetAlertActive: boolean;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private sigtermHandler: (() => void) | null = null;
  private preemptionPromise: Promise<void> | null = null;
  private lastActivityAt = 0;

  private server: ReturnType<typeof Bun.serve<WsData>> | null = null;
  private readonly clients = new Set<Bun.ServerWebSocket<WsData>>();
  private readonly processes = new Map<string, ActiveProcess>();
  private readonly baselines = new Map<string, string>();
  private baselineBytes = 0;
  private readonly lastFileActor = new Map<
    string,
    { ownerClientId?: string; sessionId?: string; timestamp: number }
  >();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private fsWatcher: FSWatcher | null = null;
  private startedAt = 0;
  private draining = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: EnvdServerOptions) {
    this.token = resolveEnvdAuthToken(options.token);
    this.serverSessionId = options.sessionId?.trim() || undefined;
    this.hostname = options.hostname ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.workspaceDir = resolve(options.workspaceDir ?? process.cwd());
    this.debounceMs = Math.max(
      50,
      Math.min(150, Math.floor(options.debounceMs ?? 80)),
    );
    this.maxBaselineFiles =
      typeof options.maxBaselineFiles === "number" && options.maxBaselineFiles > 0
        ? Math.floor(options.maxBaselineFiles)
        : MAX_BASELINE_FILES;
    this.maxBaselineBytes =
      typeof options.maxBaselineBytes === "number" && options.maxBaselineBytes > 0
        ? Math.floor(options.maxBaselineBytes)
        : MAX_BASELINE_BYTES;
    this.normalIdleTimeoutMs =
      typeof options.idleTimeoutMs === "number" && options.idleTimeoutMs > 0
        ? options.idleTimeoutMs
        : DEFAULT_ENVD_IDLE_TIMEOUT_MS;
    this.budgetAlertIdleTimeoutMs =
      typeof options.budgetAlertIdleTimeoutMs === "number" &&
      options.budgetAlertIdleTimeoutMs > 0
        ? options.budgetAlertIdleTimeoutMs
        : BUDGET_ALERT_ENVD_IDLE_TIMEOUT_MS;
    this.budgetAlertActive = options.budgetAlertActive ?? false;
    this.onIdleShutdown = options.onIdleShutdown;
    this.onSnapshotSync = options.onSnapshotSync;
    this.onPreemptionFlush = options.onPreemptionFlush;
    this.preemptionGraceMs =
      typeof options.preemptionGraceMs === "number" && options.preemptionGraceMs > 0
        ? options.preemptionGraceMs
        : DEFAULT_PREEMPTION_GRACE_MS;
    this.trapSigterm = options.trapSigterm ?? false;
    this.allowedProxyPorts = options.allowedProxyPorts
      ? new Set(options.allowedProxyPorts)
      : undefined;
    this.proxyFetch = options.proxyFetch ?? globalThis.fetch;
  }

  get effectiveIdleTimeoutMs(): number {
    return this.budgetAlertActive
      ? this.budgetAlertIdleTimeoutMs
      : this.normalIdleTimeoutMs;
  }

  setBudgetAlertActive(active: boolean): void {
    this.budgetAlertActive = active;
    if (this.server && !this.draining) {
      this.resetIdleTimer();
    }
  }

  get port(): number {
    if (!this.server) {
      throw new Error("EnvdServer has not been started");
    }
    return this.server.port ?? this.requestedPort;
  }

  get isRunning(): boolean {
    return this.server !== null && !this.draining;
  }

  get activeProcessCount(): number {
    return this.processes.size;
  }

  get watchedFileCount(): number {
    return this.baselines.size;
  }

  get watchedBytesCount(): number {
    return this.baselineBytes;
  }

  /** Starts the HTTP/WebSocket server and workspace file watcher. */
  async start(): Promise<void> {
    if (this.server) {
      return;
    }
    if (!this.token || this.token.trim().length === 0) {
      throw new Error("EnvdServer cannot start without a non-empty auth token");
    }
    this.draining = false;
    this.shutdownPromise = null;
    this.startedAt = Date.now();

    this.server = Bun.serve<WsData>({
      hostname: this.hostname,
      port: this.requestedPort,
      fetch: (req, server) => this.handleHttpRequest(req, server),
      websocket: {
        open: (ws) => {
          const proxyState = ws.data.proxyState;
          if (proxyState) {
            proxyState.clientWs = ws;
            for (const pending of proxyState.pendingUpstreamFrames) {
              try {
                ws.send(pending.data);
              } catch {
                // Ignore send errors on closing tunnel
              }
            }
            proxyState.pendingUpstreamFrames.length = 0;
            if (proxyState.closed) {
              try {
                ws.close(1000, "Upstream closed");
              } catch {
                // Ignore
              }
            }
            return;
          }
          this.clients.add(ws);
        },
        message: (ws, message) => {
          const proxyState = ws.data.proxyState;
          if (proxyState) {
            if (proxyState.upstream.readyState === WebSocket.OPEN) {
              try {
                if (typeof message === "string") {
                  proxyState.upstream.send(message);
                } else {
                  proxyState.upstream.send(new Uint8Array(message));
                }
              } catch {
                // Upstream closed
              }
            }
            return;
          }
          this.handleWsMessage(ws, message);
        },
        close: (ws, code, reason) => {
          const proxyState = ws.data.proxyState;
          if (proxyState) {
            proxyState.closed = true;
            proxyState.clientWs = null;
            if (
              proxyState.upstream.readyState === WebSocket.OPEN ||
              proxyState.upstream.readyState === WebSocket.CONNECTING
            ) {
              try {
                proxyState.upstream.close(
                  normalizeWsCloseCode(code),
                  reason || undefined,
                );
              } catch {
                // Ignore close error
              }
            }
            return;
          }
          this.clients.delete(ws);
        },
      },
    });

    this.scanBaselineDir(this.getRealWorkspaceDir());
    this.startFsWatcher();
    this.lastActivityAt = Date.now();
    this.resetIdleTimer();

    if (this.trapSigterm && !this.sigtermHandler) {
      this.sigtermHandler = () => {
        void this.handlePreemptionSignal("SIGTERM");
      };
      process.on("SIGTERM", this.sigtermHandler);
    }
  }

  /**
   * Handles GCE Spot 30-second ACPI `SIGTERM` preemption: invokes `onPreemptionFlush`
   * within the grace window to flush dirty workspace diffs to GCS, then shuts down cleanly.
   */
  async handlePreemptionSignal(signal = "SIGTERM"): Promise<void> {
    if (this.preemptionPromise) {
      return this.preemptionPromise;
    }
    this.preemptionPromise = (async () => {
      this.clearIdleTimer();
      if (this.onPreemptionFlush) {
        const deadlineMs = Date.now() + this.preemptionGraceMs;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.resolve(
              this.onPreemptionFlush({
                signal,
                workspaceDir: this.workspaceDir,
                deadlineMs,
              }),
            ),
            new Promise<void>((resolveTimer) => {
              graceTimer = setTimeout(resolveTimer, this.preemptionGraceMs);
              graceTimer.unref?.();
            }),
          ]);
        } catch {
          // Always proceed to shutdown even if preemption flush throws
        } finally {
          if (graceTimer) {
            clearTimeout(graceTimer);
          }
        }
      }
      await this.shutdown();
    })();
    return this.preemptionPromise;
  }

  private touchActivity(): void {
    this.lastActivityAt = Date.now();
    if (this.server && !this.draining) {
      this.resetIdleTimer();
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    const timeoutMs = this.effectiveIdleTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.draining || !this.server) return;
      if (this.processes.size > 0) {
        this.resetIdleTimer();
        return;
      }
      void (async () => {
        try {
          await this.onIdleShutdown?.();
        } catch {
          // Proceed to shutdown even if callback fails
        }
        await this.shutdown();
      })();
    }, timeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** Gracefully drains child processes, FS watchers, WebSockets, and HTTP server. */
  async shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    this.draining = true;
    this.clearIdleTimer();

    if (this.sigtermHandler) {
      process.off("SIGTERM", this.sigtermHandler);
      this.sigtermHandler = null;
    }

    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    if (this.fsWatcher) {
      try {
        this.fsWatcher.close();
      } catch {
        // Ignore close errors during shutdown
      }
      this.fsWatcher = null;
    }

    const active = [...this.processes.values()];
    for (const entry of active) {
      this.terminateProcess(entry, "SIGTERM");
    }

    if (active.length > 0) {
      await Promise.race([
        Promise.allSettled(active.map((entry) => entry.proc.exited)),
        Bun.sleep(100),
      ]);
      for (const entry of [...this.processes.values()]) {
        this.terminateProcess(entry, "SIGKILL");
      }
      await Promise.race([
        Promise.allSettled(active.map((entry) => entry.proc.exited)),
        Bun.sleep(100),
      ]);
      this.processes.clear();
    }

    for (const ws of [...this.clients]) {
      try {
        ws.close(1001, "Server shutting down");
      } catch {
        // Ignore close errors
      }
    }
    this.clients.clear();

    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
  }

  private handleHttpRequest(
    req: Request,
    server: Bun.Server<WsData>,
  ): Response | Promise<Response> | undefined {
    const url = new URL(req.url);
    const providedToken = extractToken(req, url);

    if (!this.token || !tokensEqual(this.token, providedToken)) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: {
          "content-type": "application/json",
          "www-authenticate": 'Bearer realm="harness-envd"',
        },
      });
    }

    const reqSessionId = extractSessionId(req, url);
    if (this.serverSessionId && reqSessionId && reqSessionId !== this.serverSessionId) {
      return new Response(JSON.stringify({ error: "Forbidden: session mismatch" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }

    this.touchActivity();

    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (this.draining) {
        return new Response("Service Unavailable", { status: 503 });
      }
      if (url.pathname.startsWith("/proxy/")) {
        return this.handleWsPortProxyUpgrade(
          req,
          server,
          url,
          reqSessionId,
        ) as Promise<Response>;
      }
      const selectedProto = this.selectAuthSubprotocol(req);
      const upgraded = server.upgrade(req, {
        data: {
          clientId: randomUUID(),
          sessionId: reqSessionId ?? this.serverSessionId,
        },
        ...(selectedProto
          ? { headers: { "sec-websocket-protocol": selectedProto } }
          : {}),
      });
      if (upgraded) {
        return undefined;
      }
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        status: this.draining ? "draining" : "healthy",
        activeProcesses: this.processes.size,
        watchedFiles: this.baselines.size,
        watchedBytes: this.baselineBytes,
        uptimeMs: Date.now() - this.startedAt,
        idleTimeoutMs: this.effectiveIdleTimeoutMs,
        lastActivityAt: this.lastActivityAt,
      });
    }

    if (req.method === "POST" && url.pathname === "/shutdown") {
      queueMicrotask(() => {
        void this.shutdown();
      });
      return Response.json({ ok: true, status: "draining" });
    }

    if (url.pathname === "/fs/read" && (req.method === "GET" || req.method === "POST")) {
      return this.handleHttpFsRead(req, url);
    }

    if (url.pathname === "/fs/write" && req.method === "POST") {
      return this.handleHttpFsWrite(req, reqSessionId);
    }

    if (url.pathname === "/fs/stat" && (req.method === "GET" || req.method === "POST")) {
      return this.handleHttpFsStat(req, url);
    }

    if (url.pathname === "/fs/list" && (req.method === "GET" || req.method === "POST")) {
      return this.handleHttpFsList(req, url);
    }

    if (url.pathname === "/fs/mkdir" && req.method === "POST") {
      return this.handleHttpFsMkdir(req, reqSessionId);
    }

    if (
      url.pathname === "/fs/delete" &&
      (req.method === "POST" || req.method === "DELETE")
    ) {
      return this.handleHttpFsDelete(req, url, reqSessionId);
    }

    if (url.pathname === "/fs/rename" && req.method === "POST") {
      return this.handleHttpFsRename(req, reqSessionId);
    }

    if (url.pathname === "/snapshot/sync" && req.method === "POST") {
      return this.handleHttpSnapshotSync(req);
    }

    if (url.pathname.startsWith("/proxy/")) {
      return this.handleHttpPortProxy(req, url);
    }

    return new Response("Not Found", { status: 404 });
  }

  private selectAuthSubprotocol(req: Request): string | undefined {
    const protocolHeader = req.headers.get("sec-websocket-protocol");
    if (!protocolHeader) return undefined;
    for (const part of protocolHeader.split(",")) {
      const trimmed = part.trim();
      if (
        trimmed.startsWith("bearer.") ||
        trimmed.startsWith("harness-token.")
      ) {
        return trimmed;
      }
    }
    return undefined;
  }

  private getRealWorkspaceDir(): string {
    return existsSync(this.workspaceDir)
      ? realpathSync(this.workspaceDir)
      : this.workspaceDir;
  }

  private resolveSafeFsPath(
    requestedPath: string,
    options: { allowRoot?: boolean } = {},
  ): {
    relPath: string;
    absPath: string;
  } {
    if (typeof requestedPath !== "string" || requestedPath.trim().length === 0) {
      throw makeStatusError("File path must be a non-empty string", 400);
    }
    const trimmed = requestedPath.trim();
    if (trimmed.startsWith("~")) {
      throw makeStatusError(
        `Path "${requestedPath}" is outside workspace or restricted`,
        400,
      );
    }

    const realWs = this.getRealWorkspaceDir();
    const realTarget = resolveSafeRealPath(trimmed, realWs);
    if (!isInsideOrEqual(realTarget, realWs)) {
      throw makeStatusError(
        `Path "${requestedPath}" is outside workspace or escapes via symlink`,
        400,
      );
    }

    const rel = relative(realWs, realTarget);
    const posixRel = rel === "" ? "." : rel.split(sep).join("/");
    if (posixRel === ".") {
      if (!options.allowRoot) {
        throw makeStatusError(
          `Path "${requestedPath}" cannot target workspace root`,
          400,
        );
      }
      return { relPath: ".", absPath: realWs };
    }

    const protectedReason = checkProtectedRelPath(posixRel);
    if (protectedReason) {
      throw makeStatusError(protectedReason, 400);
    }

    return { relPath: posixRel, absPath: realTarget };
  }

  private resolveSafeCwd(requested?: string): string {
    const realWs = this.getRealWorkspaceDir();
    if (!requested || requested.trim() === "" || requested.trim() === ".") {
      return realWs;
    }
    const { absPath } = this.resolveSafeFsPath(requested, { allowRoot: true });
    if (!existsSync(absPath)) {
      throw makeStatusError(`cwd "${requested}" does not exist`, 400);
    }
    const st = statSync(absPath);
    if (!st.isDirectory()) {
      throw makeStatusError(`cwd "${requested}" is not a directory`, 400);
    }
    return absPath;
  }

  private setBaseline(relPath: string, content: string): void {
    if (relPath === "." || checkProtectedRelPath(relPath) !== null) {
      return;
    }
    const nextBytes = Buffer.byteLength(content, "utf8");
    if (nextBytes > MAX_WATCHED_FILE_BYTES) {
      return;
    }
    const existing = this.baselines.get(relPath);
    if (existing !== undefined) {
      const prevBytes = Buffer.byteLength(existing, "utf8");
      if (this.baselineBytes - prevBytes + nextBytes > this.maxBaselineBytes) {
        this.baselines.delete(relPath);
        this.baselineBytes -= prevBytes;
        return;
      }
      this.baselines.set(relPath, content);
      this.baselineBytes = this.baselineBytes - prevBytes + nextBytes;
      return;
    }
    if (
      this.baselines.size >= this.maxBaselineFiles ||
      this.baselineBytes + nextBytes > this.maxBaselineBytes
    ) {
      return;
    }
    this.baselines.set(relPath, content);
    this.baselineBytes += nextBytes;
  }

  private deleteBaseline(relPath: string): void {
    const existing = this.baselines.get(relPath);
    if (existing !== undefined) {
      this.baselineBytes -= Buffer.byteLength(existing, "utf8");
      this.baselines.delete(relPath);
    }
  }

  private recordFileActor(
    relPath: string,
    actor?: { ownerClientId?: string; sessionId?: string },
  ): void {
    if (!actor || (!actor.ownerClientId && !actor.sessionId)) return;
    this.lastFileActor.set(relPath, {
      ownerClientId: actor.ownerClientId,
      sessionId: actor.sessionId,
      timestamp: Date.now(),
    });
    if (this.lastFileActor.size > 10_000) {
      const oldest = this.lastFileActor.keys().next().value;
      if (oldest) this.lastFileActor.delete(oldest);
    }
  }

  private execFsRead(
    requestedPath: string,
    options: {
      offset?: number;
      length?: number;
      encoding?: "utf8" | "base64";
    } = {},
  ): {
    path: string;
    content: string;
    size: number;
    mtimeMs: number;
    offset: number;
    bytesRead: number;
    eof: boolean;
    encoding: "utf8" | "base64";
  } {
    const { relPath, absPath } = this.resolveSafeFsPath(requestedPath);
    if (!existsSync(absPath)) {
      throw makeStatusError(`File not found: ${relPath}`, 404);
    }
    const st = statSync(absPath);
    if (!st.isFile()) {
      throw makeStatusError(`Path is not a file: ${relPath}`, 400);
    }

    const encoding: "utf8" | "base64" =
      options.encoding === "base64" ? "base64" : "utf8";
    const isChunked =
      options.offset !== undefined || options.length !== undefined;

    if (!isChunked) {
      if (st.size > MAX_WATCHED_FILE_BYTES) {
        throw makeStatusError(
          `File "${relPath}" (${st.size} bytes) exceeds ${MAX_WATCHED_FILE_BYTES} byte limit`,
          413,
        );
      }
      const raw = readFileSync(absPath);
      const content =
        encoding === "base64" ? raw.toString("base64") : raw.toString("utf8");
      return {
        path: relPath,
        content,
        size: st.size,
        mtimeMs: st.mtimeMs,
        offset: 0,
        bytesRead: raw.byteLength,
        eof: true,
        encoding,
      };
    }

    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const maxLen =
      options.length !== undefined
        ? Math.max(0, Math.min(MAX_CHUNK_BYTES, Math.floor(options.length)))
        : MAX_CHUNK_BYTES;

    if (offset >= st.size || maxLen === 0) {
      return {
        path: relPath,
        content: "",
        size: st.size,
        mtimeMs: st.mtimeMs,
        offset,
        bytesRead: 0,
        eof: offset >= st.size,
        encoding,
      };
    }

    const toRead = Math.min(maxLen, st.size - offset);
    const buf = Buffer.alloc(toRead);
    const fd = openSync(absPath, "r");
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, buf, 0, toRead, offset);
    } finally {
      closeSync(fd);
    }
    const slice = buf.subarray(0, bytesRead);
    return {
      path: relPath,
      content:
        encoding === "base64" ? slice.toString("base64") : slice.toString("utf8"),
      size: st.size,
      mtimeMs: st.mtimeMs,
      offset,
      bytesRead,
      eof: offset + bytesRead >= st.size,
      encoding,
    };
  }

  private execFsWrite(
    requestedPath: string,
    content: string,
    createDirectories = true,
    options: {
      offset?: number;
      append?: boolean;
      truncate?: boolean;
      encoding?: "utf8" | "base64";
      actor?: { ownerClientId?: string; sessionId?: string };
    } = {},
  ): { path: string; bytesWritten: number; offset?: number } {
    if (typeof content !== "string") {
      throw makeStatusError("fs.write requires string content", 400);
    }
    const encoding: "utf8" | "base64" =
      options.encoding === "base64" ? "base64" : "utf8";
    const buf = Buffer.from(content, encoding);
    if (buf.byteLength > MAX_CHUNK_BYTES) {
      throw makeStatusError(
        `Write payload (${buf.byteLength} bytes) exceeds ${MAX_CHUNK_BYTES} byte limit`,
        413,
      );
    }
    const { relPath, absPath } = this.resolveSafeFsPath(requestedPath);
    if (createDirectories) {
      mkdirSync(dirname(absPath), { recursive: true });
    }

    this.recordFileActor(relPath, options.actor);

    const isChunkedOrAppend =
      options.append === true || options.offset !== undefined;
    if (!isChunkedOrAppend) {
      writeFileSync(absPath, buf);
      if (encoding === "utf8") {
        this.setBaseline(relPath, content);
      } else if (buf.byteLength <= MAX_WATCHED_FILE_BYTES) {
        this.setBaseline(relPath, buf.toString("utf8"));
      }
      return { path: relPath, bytesWritten: buf.byteLength };
    }

    if (options.append) {
      const fd = openSync(absPath, "a");
      let written = 0;
      try {
        written = writeSync(fd, buf, 0, buf.byteLength);
      } finally {
        closeSync(fd);
      }
      const st = statSync(absPath);
      if (st.size <= MAX_WATCHED_FILE_BYTES) {
        const text = readRegularUtf8(absPath);
        if (text !== null) this.setBaseline(relPath, text);
      }
      return { path: relPath, bytesWritten: written };
    }

    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const flag = options.truncate ? "w+" : existsSync(absPath) ? "r+" : "w+";
    const fd = openSync(absPath, flag);
    let written = 0;
    try {
      written = writeSync(fd, buf, 0, buf.byteLength, offset);
    } finally {
      closeSync(fd);
    }
    const st = statSync(absPath);
    if (st.size <= MAX_WATCHED_FILE_BYTES) {
      const text = readRegularUtf8(absPath);
      if (text !== null) this.setBaseline(relPath, text);
    }
    return { path: relPath, bytesWritten: written, offset };
  }

  private execFsStat(requestedPath: string): {
    path: string;
    exists: boolean;
    isFile: boolean;
    isDirectory: boolean;
    size: number;
    mtimeMs: number;
  } {
    const { relPath, absPath } = this.resolveSafeFsPath(requestedPath, {
      allowRoot: true,
    });
    if (!existsSync(absPath)) {
      return {
        path: relPath,
        exists: false,
        isFile: false,
        isDirectory: false,
        size: 0,
        mtimeMs: 0,
      };
    }
    const st = statSync(absPath);
    return {
      path: relPath,
      exists: true,
      isFile: st.isFile(),
      isDirectory: st.isDirectory(),
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  }

  private execFsList(
    requestedPath = ".",
    options: { recursive?: boolean; limit?: number } = {},
  ): {
    path: string;
    entries: EnvdFsListEntry[];
    truncated: boolean;
  } {
    const { relPath, absPath } = this.resolveSafeFsPath(requestedPath || ".", {
      allowRoot: true,
    });
    if (!existsSync(absPath)) {
      throw makeStatusError(`Directory not found: ${relPath}`, 404);
    }
    const st = statSync(absPath);
    if (!st.isDirectory()) {
      throw makeStatusError(`Path is not a directory: ${relPath}`, 400);
    }

    const realWs = this.getRealWorkspaceDir();
    const limit = Math.max(
      1,
      Math.min(10_000, Math.floor(options.limit ?? DEFAULT_FS_LIST_LIMIT)),
    );
    const recursive = options.recursive === true;
    const entries: EnvdFsListEntry[] = [];
    let truncated = false;

    const walk = (dir: string) => {
      if (truncated) return;
      const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const item of dirents) {
        if (entries.length >= limit) {
          truncated = true;
          return;
        }
        if (item.isSymbolicLink()) continue;
        const childAbs = join(dir, item.name);
        const childRel = relative(realWs, childAbs).split(sep).join("/");
        if (checkProtectedRelPath(childRel) !== null) {
          continue;
        }
        let childStat;
        try {
          childStat = statSync(childAbs);
        } catch {
          continue;
        }
        entries.push({
          name: item.name,
          path: childRel,
          isFile: childStat.isFile(),
          isDirectory: childStat.isDirectory(),
          size: childStat.size,
          mtimeMs: childStat.mtimeMs,
        });
        if (
          recursive &&
          childStat.isDirectory() &&
          item.name !== "node_modules"
        ) {
          walk(childAbs);
        }
      }
    };

    walk(absPath);
    return { path: relPath, entries, truncated };
  }

  private execFsMkdir(
    requestedPath: string,
    recursive = true,
  ): { path: string; created: boolean } {
    const { relPath, absPath } = this.resolveSafeFsPath(requestedPath);
    mkdirSync(absPath, { recursive });
    return { path: relPath, created: true };
  }

  private execFsDelete(
    requestedPath: string,
    recursive = false,
    actor?: { ownerClientId?: string; sessionId?: string },
  ): { path: string; deleted: boolean } {
    const { relPath, absPath } = this.resolveSafeFsPath(requestedPath);
    if (!existsSync(absPath)) {
      throw makeStatusError(`Path not found: ${relPath}`, 404);
    }
    const st = lstatSync(absPath);
    if (st.isDirectory() && !recursive) {
      const children = readdirSync(absPath);
      if (children.length > 0) {
        throw makeStatusError(
          `Directory "${relPath}" is not empty; pass recursive=true to delete`,
          400,
        );
      }
    }
    this.recordFileActor(relPath, actor);
    rmSync(absPath, { recursive, force: false });
    this.deleteBaseline(relPath);
    if (st.isDirectory()) {
      const prefix = `${relPath}/`;
      for (const key of [...this.baselines.keys()]) {
        if (key.startsWith(prefix)) {
          this.deleteBaseline(key);
        }
      }
    }
    return { path: relPath, deleted: true };
  }

  private execFsRename(
    fromPath: string,
    toPath: string,
    overwrite = true,
    actor?: { ownerClientId?: string; sessionId?: string },
  ): { from: string; to: string } {
    const fromResolved = this.resolveSafeFsPath(fromPath);
    const toResolved = this.resolveSafeFsPath(toPath);
    if (!existsSync(fromResolved.absPath)) {
      throw makeStatusError(`Source path not found: ${fromResolved.relPath}`, 404);
    }
    if (!overwrite && existsSync(toResolved.absPath)) {
      throw makeStatusError(
        `Destination path already exists: ${toResolved.relPath}`,
        409,
      );
    }
    mkdirSync(dirname(toResolved.absPath), { recursive: true });
    this.recordFileActor(fromResolved.relPath, actor);
    this.recordFileActor(toResolved.relPath, actor);
    renameSync(fromResolved.absPath, toResolved.absPath);

    const oldContent = this.baselines.get(fromResolved.relPath);
    if (oldContent !== undefined) {
      this.deleteBaseline(fromResolved.relPath);
      this.setBaseline(toResolved.relPath, oldContent);
    }
    return { from: fromResolved.relPath, to: toResolved.relPath };
  }

  private async handleHttpFsRead(req: Request, url: URL): Promise<Response> {
    try {
      let targetPath = url.searchParams.get("path") ?? "";
      const offsetParam = url.searchParams.get("offset");
      const lengthParam = url.searchParams.get("length");
      const encodingParam = url.searchParams.get("encoding");
      let offset =
        offsetParam !== null ? Number.parseInt(offsetParam, 10) : undefined;
      let length =
        lengthParam !== null ? Number.parseInt(lengthParam, 10) : undefined;
      let encoding: "utf8" | "base64" | undefined =
        encodingParam === "base64" || encodingParam === "utf8"
          ? encodingParam
          : undefined;

      if (req.method === "POST") {
        const body = (await req.json()) as {
          path?: string;
          offset?: number;
          length?: number;
          encoding?: "utf8" | "base64";
        };
        targetPath = body.path ?? targetPath;
        offset = body.offset ?? offset;
        length = body.length ?? length;
        encoding = body.encoding ?? encoding;
      }
      const res = this.execFsRead(targetPath, { offset, length, encoding });
      return Response.json({ ok: true, ...res });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status },
      );
    }
  }

  private async handleHttpFsWrite(
    req: Request,
    sessionId?: string,
  ): Promise<Response> {
    try {
      const body = (await req.json()) as {
        path?: string;
        content?: string;
        createDirectories?: boolean;
        offset?: number;
        append?: boolean;
        truncate?: boolean;
        encoding?: "utf8" | "base64";
      };
      const res = this.execFsWrite(
        body.path ?? "",
        body.content as string,
        body.createDirectories ?? true,
        {
          offset: body.offset,
          append: body.append,
          truncate: body.truncate,
          encoding: body.encoding,
          actor: sessionId ? { sessionId } : undefined,
        },
      );
      return Response.json({ ok: true, ...res });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status },
      );
    }
  }

  private async handleHttpFsStat(req: Request, url: URL): Promise<Response> {
    try {
      let targetPath = url.searchParams.get("path") ?? "";
      if (req.method === "POST") {
        const body = (await req.json()) as { path?: string };
        targetPath = body.path ?? targetPath;
      }
      const res = this.execFsStat(targetPath);
      return Response.json({ ok: true, ...res });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status },
      );
    }
  }

  private async handleHttpFsList(req: Request, url: URL): Promise<Response> {
    try {
      let targetPath = url.searchParams.get("path") ?? ".";
      let recursive = url.searchParams.get("recursive") === "true";
      const limitParam = url.searchParams.get("limit");
      let limit =
        limitParam !== null ? Number.parseInt(limitParam, 10) : undefined;
      if (req.method === "POST") {
        const body = (await req.json()) as {
          path?: string;
          recursive?: boolean;
          limit?: number;
        };
        targetPath = body.path ?? targetPath;
        recursive = body.recursive ?? recursive;
        limit = body.limit ?? limit;
      }
      const res = this.execFsList(targetPath, { recursive, limit });
      return Response.json({ ok: true, ...res });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status },
      );
    }
  }

  private async handleHttpFsMkdir(
    req: Request,
    _sessionId?: string,
  ): Promise<Response> {
    try {
      const body = (await req.json()) as {
        path?: string;
        recursive?: boolean;
      };
      const res = this.execFsMkdir(body.path ?? "", body.recursive ?? true);
      return Response.json({ ok: true, ...res });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status },
      );
    }
  }

  private async handleHttpFsDelete(
    req: Request,
    url: URL,
    sessionId?: string,
  ): Promise<Response> {
    try {
      let targetPath = url.searchParams.get("path") ?? "";
      let recursive = url.searchParams.get("recursive") === "true";
      if (req.method === "POST" || (req.method === "DELETE" && !targetPath)) {
        const body = (await req.json().catch(() => ({}))) as {
          path?: string;
          recursive?: boolean;
        };
        targetPath = body.path ?? targetPath;
        recursive = body.recursive ?? recursive;
      }
      const res = this.execFsDelete(
        targetPath,
        recursive,
        sessionId ? { sessionId } : undefined,
      );
      return Response.json({ ok: true, ...res });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status },
      );
    }
  }

  private async handleHttpFsRename(
    req: Request,
    sessionId?: string,
  ): Promise<Response> {
    try {
      const body = (await req.json()) as {
        from?: string;
        to?: string;
        overwrite?: boolean;
      };
      const res = this.execFsRename(
        body.from ?? "",
        body.to ?? "",
        body.overwrite ?? true,
        sessionId ? { sessionId } : undefined,
      );
      return Response.json({ ok: true, ...res });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status },
      );
    }
  }

  private async handleHttpSnapshotSync(req: Request): Promise<Response> {
    try {
      let reason = "http_rpc";
      try {
        const body = (await req.json()) as { reason?: string };
        if (typeof body.reason === "string" && body.reason.trim()) {
          reason = body.reason.trim();
        }
      } catch {
        // Optional empty body
      }
      if (this.onSnapshotSync) {
        await this.onSnapshotSync({
          reason,
          workspaceDir: this.workspaceDir,
        });
      }
      return Response.json({ ok: true, synced: true, timestamp: Date.now() });
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status: 500 },
      );
    }
  }

  private parseProxyTarget(
    url: URL,
  ): { targetPort: number; forwardPath: string } | Response {
    const match = /^\/proxy\/(\d+)(\/.*)?$/.exec(url.pathname);
    if (!match?.[1]) {
      return Response.json(
        { ok: false, error: "Invalid proxy path; expected /proxy/:port/*" },
        { status: 400 },
      );
    }
    const targetPort = Number.parseInt(match[1], 10);
    if (
      !Number.isInteger(targetPort) ||
      targetPort < 1 ||
      targetPort > 65535 ||
      (this.server && targetPort === this.port)
    ) {
      return Response.json(
        { ok: false, error: `Proxy target port ${targetPort} is not allowed` },
        { status: 403 },
      );
    }
    if (this.allowedProxyPorts && !this.allowedProxyPorts.has(targetPort)) {
      return Response.json(
        {
          ok: false,
          error: `Proxy target port ${targetPort} is not in allowlist`,
        },
        { status: 403 },
      );
    }
    return { targetPort, forwardPath: match[2] ?? "/" };
  }

  private async handleWsPortProxyUpgrade(
    req: Request,
    server: Bun.Server<WsData>,
    url: URL,
    sessionId?: string,
  ): Promise<Response | undefined> {
    const parsed = this.parseProxyTarget(url);
    if (parsed instanceof Response) {
      return parsed;
    }

    const { targetPort, forwardPath } = parsed;
    const upstreamUrl = new URL(`ws://127.0.0.1:${targetPort}${forwardPath}`);
    for (const [k, v] of url.searchParams.entries()) {
      if (k !== "token" && k !== "sessionId") {
        upstreamUrl.searchParams.append(k, v);
      }
    }

    const rawProtocols = req.headers.get("sec-websocket-protocol");
    const protocols = rawProtocols
      ? rawProtocols
          .split(",")
          .map((p) => p.trim())
          .filter(
            (p) =>
              p.length > 0 &&
              !p.startsWith("bearer.") &&
              !p.startsWith("harness-token."),
          )
      : [];

    const forwardHeaders: Record<string, string> = {};
    req.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (
        lower === "authorization" ||
        lower === "host" ||
        lower === "connection" ||
        lower === "upgrade" ||
        lower === "sec-websocket-key" ||
        lower === "sec-websocket-version" ||
        lower === "sec-websocket-extensions" ||
        lower === "sec-websocket-protocol" ||
        lower === "content-length" ||
        lower === "x-harness-session-id"
      ) {
        return;
      }
      forwardHeaders[key] = val;
    });

    const upstream = await new Promise<WebSocket | null>((resolveOpen) => {
      let settled = false;
      const wsOpts: { headers?: Record<string, string>; protocols?: string[] } = {};
      if (Object.keys(forwardHeaders).length > 0) {
        wsOpts.headers = forwardHeaders;
      }
      if (protocols.length > 0) {
        wsOpts.protocols = protocols;
      }

      const upstreamWs = new WebSocket(
        upstreamUrl.toString(),
        Object.keys(wsOpts).length > 0
          ? (wsOpts as unknown as string[])
          : undefined,
      );
      upstreamWs.binaryType = "arraybuffer";

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          upstreamWs.close();
        } catch {
          // Ignore
        }
        resolveOpen(null);
      }, 5000);
      timer.unref?.();

      upstreamWs.addEventListener(
        "open",
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveOpen(upstreamWs);
        },
        { once: true },
      );

      upstreamWs.addEventListener(
        "error",
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveOpen(null);
        },
        { once: true },
      );

      upstreamWs.addEventListener(
        "close",
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveOpen(null);
        },
        { once: true },
      );
    });

    if (!upstream) {
      return Response.json(
        {
          ok: false,
          error: `WebSocket proxy tunnel to 127.0.0.1:${targetPort} failed`,
        },
        { status: 502 },
      );
    }

    const proxyState: ProxyWsState = {
      upstream,
      clientWs: null,
      pendingUpstreamFrames: [],
      closed: false,
    };

    upstream.addEventListener("message", (ev) => {
      const payload =
        typeof ev.data === "string"
          ? ev.data
          : ev.data instanceof ArrayBuffer
            ? new Uint8Array(ev.data)
            : new Uint8Array(ev.data as Uint8Array);
      if (proxyState.clientWs) {
        try {
          proxyState.clientWs.send(payload);
        } catch {
          proxyState.closed = true;
        }
      } else {
        proxyState.pendingUpstreamFrames.push({ data: payload });
      }
    });

    upstream.addEventListener("close", (ev) => {
      proxyState.closed = true;
      if (proxyState.clientWs) {
        try {
          proxyState.clientWs.close(
            normalizeWsCloseCode(ev.code),
            ev.reason || undefined,
          );
        } catch {
          // Ignore close error
        }
      }
    });

    upstream.addEventListener("error", () => {
      proxyState.closed = true;
      if (proxyState.clientWs) {
        try {
          proxyState.clientWs.close(1011, "Upstream WebSocket error");
        } catch {
          // Ignore
        }
      }
    });

    const upgradeHeaders: Record<string, string> = {};
    if (upstream.protocol) {
      upgradeHeaders["sec-websocket-protocol"] = upstream.protocol;
    }

    const upgraded = server.upgrade(req, {
      data: {
        clientId: randomUUID(),
        sessionId: sessionId ?? this.serverSessionId,
        proxyState,
      },
      ...(Object.keys(upgradeHeaders).length > 0
        ? { headers: upgradeHeaders }
        : {}),
    });

    if (upgraded) {
      return undefined;
    }

    try {
      upstream.close(1011, "Upgrade failed");
    } catch {
      // Ignore
    }
    return new Response("WebSocket upgrade failed", { status: 400 });
  }

  private async handleHttpPortProxy(req: Request, url: URL): Promise<Response> {
    const parsed = this.parseProxyTarget(url);
    if (parsed instanceof Response) {
      return parsed;
    }
    const { targetPort, forwardPath } = parsed;

    const upstreamUrl = new URL(`http://127.0.0.1:${targetPort}${forwardPath}`);
    // Strip envd auth query token before forwarding to local dev server
    for (const [k, v] of url.searchParams.entries()) {
      if (k !== "token" && k !== "sessionId") {
        upstreamUrl.searchParams.append(k, v);
      }
    }

    const forwardHeaders = new Headers();
    req.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (
        lower === "authorization" ||
        lower === "host" ||
        lower === "connection" ||
        lower === "content-length" ||
        lower === "x-harness-session-id"
      ) {
        return;
      }
      forwardHeaders.set(key, val);
    });

    try {
      const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body !== null;
      const upstreamRes = await this.proxyFetch(upstreamUrl.toString(), {
        method: req.method,
        headers: forwardHeaders,
        body: hasBody ? req.body : undefined,
        ...(hasBody ? { duplex: "half" } : {}),
      } as RequestInit);
      const responseHeaders = new Headers(upstreamRes.headers);
      responseHeaders.delete("content-encoding");
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: responseHeaders,
      });
    } catch (err) {
      return Response.json(
        {
          ok: false,
          error: `Localhost proxy to 127.0.0.1:${targetPort} failed: ${err instanceof Error ? err.message : String(err)}`,
        },
        { status: 502 },
      );
    }
  }

  private handleWsMessage(
    ws: Bun.ServerWebSocket<WsData>,
    rawMessage: string | Buffer,
  ): void {
    let msg: EnvdInboundMessage;
    try {
      const text =
        typeof rawMessage === "string"
          ? rawMessage
          : new TextDecoder().decode(rawMessage);
      msg = JSON.parse(text) as EnvdInboundMessage;
    } catch {
      this.sendTo(ws, { type: "error", message: "Invalid JSON frame" });
      return;
    }

    if (this.draining) {
      this.sendTo(ws, { type: "error", message: "Server is shutting down" });
      return;
    }

    this.touchActivity();
    const actor = {
      ownerClientId: ws.data.clientId,
      sessionId: ws.data.sessionId,
    };

    switch (msg.type) {
      case "pty.spawn":
        this.spawnProcess(ws, msg, true);
        break;
      case "exec":
        this.spawnProcess(ws, msg, false);
        break;
      case "pty.input":
        this.writeProcessInput(ws, msg.id, msg.data);
        break;
      case "pty.resize":
        this.resizeProcess(ws, msg.id, msg.cols, msg.rows);
        break;
      case "pty.kill":
        this.killProcess(ws, msg.id, msg.signal);
        break;
      case "fs.read": {
        try {
          if (typeof msg.chunkSize === "number" && msg.chunkSize > 0) {
            const chunkSize = Math.max(
              1,
              Math.min(MAX_CHUNK_BYTES, Math.floor(msg.chunkSize)),
            );
            const encoding: "utf8" | "base64" =
              msg.encoding === "base64" ? "base64" : "utf8";
            let currentOffset = Math.max(0, Math.floor(msg.offset ?? 0));
            const maxLength =
              typeof msg.length === "number" && msg.length >= 0
                ? Math.floor(msg.length)
                : Number.POSITIVE_INFINITY;
            let totalBytesRead = 0;
            let chunkIndex = 0;
            let lastResult: ReturnType<EnvdServer["execFsRead"]> | null = null;

            while (true) {
              const remaining =
                maxLength === Number.POSITIVE_INFINITY
                  ? chunkSize
                  : Math.min(chunkSize, maxLength - totalBytesRead);
              if (remaining <= 0) break;
              const slice = this.execFsRead(msg.path, {
                offset: currentOffset,
                length: remaining,
                encoding,
              });
              lastResult = slice;
              totalBytesRead += slice.bytesRead;
              currentOffset += slice.bytesRead;
              const done = slice.eof || totalBytesRead >= maxLength || slice.bytesRead === 0;
              this.sendTo(ws, {
                type: "fs.chunk",
                id: msg.id,
                op: "read",
                path: slice.path,
                chunkIndex,
                offset: slice.offset,
                data: slice.content,
                encoding,
                eof: done,
              });
              chunkIndex += 1;
              if (done) break;
            }

            this.sendTo(ws, {
              type: "fs.result",
              id: msg.id,
              op: "read",
              ok: true,
              path: lastResult?.path ?? msg.path,
              size: lastResult?.size ?? 0,
              mtimeMs: lastResult?.mtimeMs ?? 0,
              offset: Math.max(0, Math.floor(msg.offset ?? 0)),
              bytesRead: totalBytesRead,
              eof: lastResult?.eof ?? true,
              encoding,
            });
          } else {
            const res = this.execFsRead(msg.path, {
              offset: msg.offset,
              length: msg.length,
              encoding: msg.encoding,
            });
            this.sendTo(ws, {
              type: "fs.result",
              id: msg.id,
              op: "read",
              ok: true,
              path: res.path,
              content: res.content,
              size: res.size,
              mtimeMs: res.mtimeMs,
              offset: res.offset,
              bytesRead: res.bytesRead,
              eof: res.eof,
              encoding: res.encoding,
            });
          }
        } catch (err) {
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "read",
            ok: false,
            path: msg.path,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case "fs.write": {
        try {
          const res = this.execFsWrite(
            msg.path,
            msg.content,
            msg.createDirectories ?? true,
            {
              offset: msg.offset,
              append: msg.append,
              truncate: msg.truncate,
              encoding: msg.encoding,
              actor,
            },
          );
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "write",
            ok: true,
            path: res.path,
            bytesWritten: res.bytesWritten,
            ...(res.offset !== undefined ? { offset: res.offset } : {}),
          });
        } catch (err) {
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "write",
            ok: false,
            path: msg.path,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case "fs.stat": {
        try {
          const res = this.execFsStat(msg.path);
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "stat",
            ok: true,
            ...res,
          });
        } catch (err) {
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "stat",
            ok: false,
            path: msg.path,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case "fs.list": {
        try {
          const res = this.execFsList(msg.path ?? ".", {
            recursive: msg.recursive,
            limit: msg.limit,
          });
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "list",
            ok: true,
            path: res.path,
            entries: res.entries,
            truncated: res.truncated,
          });
        } catch (err) {
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "list",
            ok: false,
            path: msg.path ?? ".",
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case "fs.mkdir": {
        try {
          const res = this.execFsMkdir(msg.path, msg.recursive ?? true);
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "mkdir",
            ok: true,
            path: res.path,
            created: res.created,
          });
        } catch (err) {
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "mkdir",
            ok: false,
            path: msg.path,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case "fs.delete": {
        try {
          const res = this.execFsDelete(msg.path, msg.recursive ?? false, actor);
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "delete",
            ok: true,
            path: res.path,
            deleted: res.deleted,
          });
        } catch (err) {
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "delete",
            ok: false,
            path: msg.path,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case "fs.rename": {
        try {
          const res = this.execFsRename(
            msg.from,
            msg.to,
            msg.overwrite ?? true,
            actor,
          );
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "rename",
            ok: true,
            path: res.to,
            from: res.from,
            to: res.to,
          });
        } catch (err) {
          this.sendTo(ws, {
            type: "fs.result",
            id: msg.id,
            op: "rename",
            ok: false,
            path: msg.to,
            from: msg.from,
            to: msg.to,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case "snapshot.sync": {
        void (async () => {
          try {
            if (this.onSnapshotSync) {
              await this.onSnapshotSync({
                reason: msg.reason ?? "ws_rpc",
                workspaceDir: this.workspaceDir,
              });
            }
            this.sendTo(ws, {
              type: "snapshot.synced",
              id: msg.id,
              ok: true,
              timestamp: Date.now(),
            });
          } catch (err) {
            this.sendTo(ws, {
              type: "snapshot.synced",
              id: msg.id,
              ok: false,
              timestamp: Date.now(),
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        break;
      }
      case "shutdown":
        void this.shutdown();
        break;
      default:
        this.sendTo(ws, { type: "error", message: "Unknown message type" });
        break;
    }
  }

  private spawnProcess(
    ws: Bun.ServerWebSocket<WsData>,
    msg: Extract<EnvdInboundMessage, { type: "pty.spawn" | "exec" }>,
    usePty: boolean,
  ): void {
    const id = msg.id ?? randomUUID();
    if (typeof id !== "string" || id.trim().length === 0) {
      this.sendTo(ws, {
        type: "error",
        code: 400,
        message: "Process id must be a non-empty string",
      });
      return;
    }

    if (this.processes.has(id)) {
      this.sendTo(ws, {
        type: "error",
        id,
        code: 409,
        message: `Process "${id}" is already active`,
      });
      return;
    }

    let cwd: string;
    try {
      cwd = this.resolveSafeCwd(msg.cwd);
    } catch (err) {
      this.sendTo(ws, {
        type: "error",
        id,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const argv = buildArgv(msg.cmd, msg.args);
    const cols = usePty && "cols" in msg ? clampDim(msg.cols, 80) : 80;
    const rows = usePty && "rows" in msg ? clampDim(msg.rows, 24) : 24;
    const env = buildSanitizedEnvdChildEnv(msg.env, process.env);
    const scope: BroadcastScope = {
      ownerClientId: ws.data.clientId,
      sessionId: ws.data.sessionId,
    };

    if (usePty) {
      this.spawnPtyProcess(id, argv, cwd, env, cols, rows, scope);
    } else {
      this.spawnPipedProcess(id, argv, cwd, env, scope);
    }
  }

  private spawnPtyProcess(
    id: string,
    argv: string[],
    cwd: string,
    env: Record<string, string>,
    cols: number,
    rows: number,
    scope: BroadcastScope,
  ): void {
    const decoder = new TextDecoder();
    const proc = Bun.spawn(argv, {
      cwd,
      env,
      terminal: {
        cols,
        rows,
        data: (_term, chunk) => {
          const text = decoder.decode(chunk, { stream: true });
          if (text.length > 0) {
            this.broadcast(
              {
                type: "pty.output",
                id,
                stream: "pty",
                data: text,
              },
              scope,
            );
          }
        },
      },
    });

    const entry: ActiveProcess = {
      id,
      proc,
      cols,
      rows,
      isPty: true,
      ownerClientId: scope.ownerClientId!,
      ownerSessionId: scope.sessionId,
    };
    this.processes.set(id, entry);

    void proc.exited.then((exitCode) => {
      const tail = decoder.decode();
      if (tail.length > 0) {
        this.broadcast(
          { type: "pty.output", id, stream: "pty", data: tail },
          scope,
        );
      }
      if (this.processes.get(id) === entry) {
        this.processes.delete(id);
      }
      try {
        proc.terminal?.close();
      } catch {
        // Ignore already-closed terminal
      }
      this.broadcast({ type: "pty.exit", id, exitCode }, scope);
    });
  }

  private spawnPipedProcess(
    id: string,
    argv: string[],
    cwd: string,
    env: Record<string, string>,
    scope: BroadcastScope,
  ): void {
    const proc = Bun.spawn(argv, {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const entry: ActiveProcess = {
      id,
      proc,
      cols: 80,
      rows: 24,
      isPty: false,
      ownerClientId: scope.ownerClientId!,
      ownerSessionId: scope.sessionId,
    };
    this.processes.set(id, entry);

    const pump = async (
      stream: ReadableStream<Uint8Array> | number | null | undefined,
      streamName: "stdout" | "stderr",
    ) => {
      if (!stream || typeof stream === "number") return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const text = decoder.decode(value, { stream: true });
          if (text.length > 0) {
            this.broadcast(
              {
                type: "pty.output",
                id,
                stream: streamName,
                data: text,
              },
              scope,
            );
          }
        }
        const tail = decoder.decode();
        if (tail.length > 0) {
          this.broadcast(
            {
              type: "pty.output",
              id,
              stream: streamName,
              data: tail,
            },
            scope,
          );
        }
      } catch {
        // Stream closed during kill/drain
      } finally {
        reader.releaseLock();
      }
    };

    void Promise.all([
      pump(proc.stdout, "stdout"),
      pump(proc.stderr, "stderr"),
      proc.exited,
    ]).then(([, , exitCode]) => {
      if (this.processes.get(id) === entry) {
        this.processes.delete(id);
      }
      this.broadcast({ type: "pty.exit", id, exitCode }, scope);
    });
  }

  private canControlProcess(
    ws: Bun.ServerWebSocket<WsData>,
    entry: ActiveProcess,
  ): boolean {
    if (entry.ownerSessionId) {
      return ws.data.sessionId === entry.ownerSessionId;
    }
    return ws.data.clientId === entry.ownerClientId;
  }

  private writeProcessInput(
    ws: Bun.ServerWebSocket<WsData>,
    id: string,
    data: string,
  ): void {
    const entry = this.processes.get(id);
    if (!entry) {
      this.sendTo(ws, { type: "error", id, message: `Unknown process "${id}"` });
      return;
    }
    if (!this.canControlProcess(ws, entry)) {
      this.sendTo(ws, {
        type: "error",
        id,
        code: 403,
        message: `Forbidden: process "${id}" belongs to another client/session`,
      });
      return;
    }
    if (entry.isPty && entry.proc.terminal) {
      entry.proc.terminal.write(data);
      return;
    }
    const stdin = entry.proc.stdin;
    if (stdin && typeof stdin !== "number") {
      stdin.write(data);
      void stdin.flush();
    }
  }

  private resizeProcess(
    ws: Bun.ServerWebSocket<WsData>,
    id: string,
    cols: number,
    rows: number,
  ): void {
    const entry = this.processes.get(id);
    if (!entry) return;
    if (!this.canControlProcess(ws, entry)) {
      this.sendTo(ws, {
        type: "error",
        id,
        code: 403,
        message: `Forbidden: process "${id}" belongs to another client/session`,
      });
      return;
    }
    entry.cols = clampDim(cols, entry.cols);
    entry.rows = clampDim(rows, entry.rows);
    if (entry.isPty && entry.proc.terminal) {
      entry.proc.terminal.resize(entry.cols, entry.rows);
    }
  }

  private killProcess(
    ws: Bun.ServerWebSocket<WsData>,
    id: string,
    signal?: NodeJS.Signals | number,
  ): void {
    const entry = this.processes.get(id);
    if (!entry) return;
    if (!this.canControlProcess(ws, entry)) {
      this.sendTo(ws, {
        type: "error",
        id,
        code: 403,
        message: `Forbidden: process "${id}" belongs to another client/session`,
      });
      return;
    }
    this.terminateProcess(entry, signal ?? "SIGTERM");
  }

  private terminateProcess(
    entry: ActiveProcess,
    signal: NodeJS.Signals | number,
  ): void {
    try {
      entry.proc.kill(signal);
    } catch {
      // Process already exited
    }
    if (entry.isPty && entry.proc.terminal) {
      try {
        entry.proc.terminal.close();
      } catch {
        // Ignore already-closed terminal
      }
    }
  }

  private scanBaselineDir(dir: string): void {
    if (
      !existsSync(dir) ||
      this.baselines.size >= this.maxBaselineFiles ||
      this.baselineBytes >= this.maxBaselineBytes
    ) {
      return;
    }
    const realWs = this.getRealWorkspaceDir();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of entries) {
      if (
        this.baselines.size >= this.maxBaselineFiles ||
        this.baselineBytes >= this.maxBaselineBytes
      ) {
        return;
      }
      if (
        item.isSymbolicLink() ||
        item.name === ".git" ||
        item.name === "node_modules"
      ) {
        continue;
      }
      const absPath = join(dir, item.name);
      const relPath = normalizeWatchRelPath(realWs, absPath);
      if (!relPath) continue;
      if (item.isDirectory()) {
        this.scanBaselineDir(absPath);
      } else if (item.isFile()) {
        try {
          const st = statSync(absPath);
          if (
            st.size > MAX_WATCHED_FILE_BYTES ||
            this.baselineBytes + st.size > this.maxBaselineBytes
          ) {
            continue;
          }
          const content = readFileSync(absPath, "utf8");
          this.setBaseline(relPath, content);
        } catch {
          // Skip unreadable files
        }
      }
    }
  }

  private startFsWatcher(): void {
    const realWs = this.getRealWorkspaceDir();
    if (!existsSync(realWs)) return;
    try {
      this.fsWatcher = watch(
        realWs,
        { recursive: true },
        (_eventType, rawFilename) => {
          if (this.draining || !rawFilename) return;
          const name = Buffer.isBuffer(rawFilename)
            ? rawFilename.toString("utf8")
            : rawFilename;
          const relPath = normalizeWatchRelPath(realWs, name);
          if (!relPath) return;
          this.scheduleFsDiff(relPath);
        },
      );
    } catch {
      // Fallback gracefully if recursive watching is unsupported on host FS
      this.fsWatcher = null;
    }
  }

  private scheduleFsDiff(relPath: string): void {
    const existing = this.debounceTimers.get(relPath);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.debounceTimers.delete(relPath);
      this.emitFsDiff(relPath);
    }, this.debounceMs);
    this.debounceTimers.set(relPath, timer);
  }

  private resolveFsDiffScope(relPath: string): BroadcastScope | null {
    const recorded = this.lastFileActor.get(relPath);
    if (recorded && Date.now() - recorded.timestamp < 5_000) {
      return {
        ownerClientId: recorded.ownerClientId,
        sessionId: recorded.sessionId,
      };
    }
    if (this.serverSessionId) {
      return { sessionId: this.serverSessionId };
    }
    // If active processes all belong to a single client/session, scope FS diff to them.
    if (this.processes.size > 0) {
      const owners = new Set<string>();
      let sample: ActiveProcess | undefined;
      for (const proc of this.processes.values()) {
        sample = proc;
        owners.add(proc.ownerSessionId ?? proc.ownerClientId);
      }
      if (owners.size === 1 && sample) {
        return {
          ownerClientId: sample.ownerClientId,
          sessionId: sample.ownerSessionId,
        };
      }
      // Multiple distinct active process owners: fail closed and suppress cross-session broadcast.
      return null;
    }
    // Without active processes, scope only if all connected WS clients belong to a single owner/session.
    if (this.clients.size > 0) {
      const clientOwners = new Set<string>();
      let sampleClient: Bun.ServerWebSocket<WsData> | undefined;
      for (const client of this.clients) {
        sampleClient = client;
        clientOwners.add(client.data.sessionId ?? client.data.clientId);
      }
      if (clientOwners.size === 1 && sampleClient) {
        return {
          ownerClientId: sampleClient.data.clientId,
          sessionId: sampleClient.data.sessionId,
        };
      }
    }
    return null;
  }

  private emitFsDiff(relPath: string): void {
    if (this.draining) return;
    const realWs = this.getRealWorkspaceDir();
    const absPath = join(realWs, relPath);
    const after = readRegularUtf8(absPath);
    if (after === null) return;

    const before = this.baselines.get(relPath) ?? "";
    if (before === after) return;

    const { unifiedDiff, hunks } = computeUnifiedDiff(relPath, before, after);
    if (existsSync(absPath)) {
      this.setBaseline(relPath, after);
    } else {
      this.deleteBaseline(relPath);
    }

    if (hunks.length > 0) {
      const scope = this.resolveFsDiffScope(relPath);
      if (!scope) {
        return;
      }
      this.broadcast(
        {
          type: "file.changed",
          path: relPath,
          unifiedDiff,
          hunks,
        },
        scope,
      );
    }
  }

  private sendTo(
    ws: Bun.ServerWebSocket<WsData>,
    frame: EnvdOutboundMessage,
  ): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      this.clients.delete(ws);
    }
  }

  private matchesScope(
    ws: Bun.ServerWebSocket<WsData>,
    scope?: BroadcastScope,
  ): boolean {
    if (!scope) {
      return true;
    }
    if (scope.sessionId) {
      return ws.data.sessionId === scope.sessionId;
    }
    if (scope.ownerClientId) {
      return ws.data.clientId === scope.ownerClientId;
    }
    return true;
  }

  private broadcast(frame: EnvdOutboundMessage, scope?: BroadcastScope): void {
    const payload = JSON.stringify(frame);
    for (const ws of this.clients) {
      if (!this.matchesScope(ws, scope)) {
        continue;
      }
      try {
        ws.send(payload);
      } catch {
        this.clients.delete(ws);
      }
    }
  }
}

async function disableCoreDumpsOnLinux(): Promise<void> {
  if (process.platform !== "linux") {
    return;
  }
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const libc = dlopen("libc.so.6", {
      prctl: {
        args: [
          FFIType.i32,
          FFIType.u64,
          FFIType.u64,
          FFIType.u64,
          FFIType.u64,
        ],
        returns: FFIType.i32,
      },
    });
    try {
      libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
    } finally {
      libc.close();
    }
  } catch {
    // Safe no-op if libc.so.6 or prctl symbol is unavailable
  }
}

/**
 * Reads the bootstrap token from `tokenPath` into heap memory, disables core dumps
 * on Linux via `prctl(PR_SET_DUMPABLE, 0)`, binds `EnvdServer`, and unlinks
 * `tokenPath` ONLY after the server has successfully bound.
 */
export async function bootstrapFromTokenFile(
  tokenPath: string,
  startOptions: Omit<EnvdServerOptions, "token"> = {},
): Promise<EnvdServer> {
  const token = readFileSync(tokenPath, "utf8").trim();
  if (token.length === 0) {
    throw new Error(`Bootstrap token file "${tokenPath}" is empty`);
  }

  await disableCoreDumpsOnLinux();

  const server = new EnvdServer({
    ...startOptions,
    token,
  });

  await server.start();
  unlinkSync(tokenPath);
  return server;
}

if (import.meta.main) {
  const hostname = process.env.HARNESS_ENVD_HOST ?? "127.0.0.1";
  const port = Number.parseInt(process.env.HARNESS_ENVD_PORT ?? "49983", 10);
  const workspaceDir = process.env.HARNESS_WORKSPACE_DIR ?? process.cwd();
  const tokenFile = process.env.HARNESS_ENVD_TOKEN_FILE;

  const server = tokenFile
    ? await bootstrapFromTokenFile(tokenFile, {
        hostname,
        port,
        workspaceDir,
        trapSigterm: true,
      })
    : new EnvdServer({
        token: resolveEnvdAuthToken(process.env.HARNESS_ENVD_TOKEN),
        hostname,
        port,
        workspaceDir,
        trapSigterm: true,
      });

  if (!tokenFile) {
    await server.start();
  }
}

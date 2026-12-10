import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { DiffHunk } from "@harness/core";
import { computeUnifiedDiff } from "@harness/tools";

const MAX_WATCHED_FILE_BYTES = 2 * 1024 * 1024;
const PR_SET_DUMPABLE = 4;

export interface EnvdServerOptions {
  /** Bearer token required on all HTTP and WebSocket connections. */
  token: string;
  /** Bind host address (default: "127.0.0.1"). */
  hostname?: string;
  /** Bind port (default: 0 for OS-assigned ephemeral port). */
  port?: number;
  /** Workspace root monitored for FS changes and used as default cwd. */
  workspaceDir?: string;
  /** Debounce window in milliseconds for FS watch diffs (clamped to 50..150, default 80). */
  debounceMs?: number;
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
      type: "error";
      id?: string;
      message: string;
    };

interface ActiveProcess {
  id: string;
  proc: Bun.Subprocess;
  cols: number;
  rows: number;
  isPty: boolean;
}

type WsData = {
  clientId: string;
};

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function tokensEqual(expected: string, candidate: string | null): boolean {
  if (!candidate) return false;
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
  const queryToken = url.searchParams.get("token");
  if (queryToken && queryToken.length > 0) {
    return queryToken;
  }
  return null;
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

function normalizeRelPath(workspaceDir: string, targetPath: string): string | null {
  const resolved = resolve(workspaceDir, targetPath);
  const rel = relative(workspaceDir, resolved);
  if (rel.length === 0 || rel === "." || rel.startsWith("..") || rel.startsWith(sep)) {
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
  return posixRel;
}

function readRegularUtf8(absPath: string): string | null {
  try {
    if (!existsSync(absPath)) return "";
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_WATCHED_FILE_BYTES) {
      return null;
    }
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

/**
 * In-sandbox daemon hosted on `Bun.serve` providing bearer-authenticated
 * PTY/process multiplexing, debounced workspace FS diff streaming, and
 * graceful shutdown draining.
 */
export class EnvdServer {
  private readonly token: string;
  private readonly hostname: string;
  private readonly requestedPort: number;
  readonly workspaceDir: string;
  readonly debounceMs: number;

  private server: ReturnType<typeof Bun.serve<WsData>> | null = null;
  private readonly clients = new Set<Bun.ServerWebSocket<WsData>>();
  private readonly processes = new Map<string, ActiveProcess>();
  private readonly baselines = new Map<string, string>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private fsWatcher: FSWatcher | null = null;
  private startedAt = 0;
  private draining = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: EnvdServerOptions) {
    if (!options.token || options.token.trim().length === 0) {
      throw new Error("EnvdServer requires a non-empty bearer token");
    }
    this.token = options.token;
    this.hostname = options.hostname ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.workspaceDir = resolve(options.workspaceDir ?? process.cwd());
    this.debounceMs = Math.max(
      50,
      Math.min(150, Math.floor(options.debounceMs ?? 80)),
    );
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

  /** Starts the HTTP/WebSocket server and workspace file watcher. */
  async start(): Promise<void> {
    if (this.server) {
      return;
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
          this.clients.add(ws);
        },
        message: (ws, message) => {
          this.handleWsMessage(ws, message);
        },
        close: (ws) => {
          this.clients.delete(ws);
        },
      },
    });

    this.scanBaselineDir(this.workspaceDir);
    this.startFsWatcher();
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
  ): Response | undefined {
    const url = new URL(req.url);
    const providedToken = extractToken(req, url);

    if (!tokensEqual(this.token, providedToken)) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: {
          "content-type": "application/json",
          "www-authenticate": 'Bearer realm="harness-envd"',
        },
      });
    }

    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (this.draining) {
        return new Response("Service Unavailable", { status: 503 });
      }
      const upgraded = server.upgrade(req, {
        data: { clientId: randomUUID() },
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
        uptimeMs: Date.now() - this.startedAt,
      });
    }

    if (req.method === "POST" && url.pathname === "/shutdown") {
      queueMicrotask(() => {
        void this.shutdown();
      });
      return Response.json({ ok: true, status: "draining" });
    }

    return new Response("Not Found", { status: 404 });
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
        this.resizeProcess(msg.id, msg.cols, msg.rows);
        break;
      case "pty.kill":
        this.killProcess(msg.id, msg.signal);
        break;
      case "shutdown":
        void this.shutdown();
        break;
      default:
        this.sendTo(ws, { type: "error", message: "Unknown message type" });
        break;
    }
  }

  private resolveSafeCwd(requested?: string): string {
    if (!requested) return this.workspaceDir;
    const resolved = resolve(this.workspaceDir, requested);
    const rel = relative(this.workspaceDir, resolved);
    if (rel.startsWith("..") || rel.startsWith(sep)) {
      throw new Error(`cwd "${requested}" escapes workspaceDir`);
    }
    return resolved;
  }

  private spawnProcess(
    ws: Bun.ServerWebSocket<WsData>,
    msg: Extract<EnvdInboundMessage, { type: "pty.spawn" | "exec" }>,
    usePty: boolean,
  ): void {
    const id = msg.id ?? randomUUID();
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
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...msg.env,
      TERM: msg.env?.TERM ?? "xterm-256color",
    };

    if (usePty) {
      this.spawnPtyProcess(id, argv, cwd, env, cols, rows);
    } else {
      this.spawnPipedProcess(id, argv, cwd, env);
    }
  }

  private spawnPtyProcess(
    id: string,
    argv: string[],
    cwd: string,
    env: Record<string, string | undefined>,
    cols: number,
    rows: number,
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
            this.broadcast({
              type: "pty.output",
              id,
              stream: "pty",
              data: text,
            });
          }
        },
      },
    });

    const entry: ActiveProcess = { id, proc, cols, rows, isPty: true };
    this.processes.set(id, entry);

    void proc.exited.then((exitCode) => {
      const tail = decoder.decode();
      if (tail.length > 0) {
        this.broadcast({ type: "pty.output", id, stream: "pty", data: tail });
      }
      this.processes.delete(id);
      try {
        proc.terminal?.close();
      } catch {
        // Ignore already-closed terminal
      }
      this.broadcast({ type: "pty.exit", id, exitCode });
    });
  }

  private spawnPipedProcess(
    id: string,
    argv: string[],
    cwd: string,
    env: Record<string, string | undefined>,
  ): void {
    const proc = Bun.spawn(argv, {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const entry: ActiveProcess = { id, proc, cols: 80, rows: 24, isPty: false };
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
            this.broadcast({
              type: "pty.output",
              id,
              stream: streamName,
              data: text,
            });
          }
        }
        const tail = decoder.decode();
        if (tail.length > 0) {
          this.broadcast({
            type: "pty.output",
            id,
            stream: streamName,
            data: tail,
          });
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
      this.processes.delete(id);
      this.broadcast({ type: "pty.exit", id, exitCode });
    });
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

  private resizeProcess(id: string, cols: number, rows: number): void {
    const entry = this.processes.get(id);
    if (!entry) return;
    entry.cols = clampDim(cols, entry.cols);
    entry.rows = clampDim(rows, entry.rows);
    if (entry.isPty && entry.proc.terminal) {
      entry.proc.terminal.resize(entry.cols, entry.rows);
    }
  }

  private killProcess(id: string, signal?: NodeJS.Signals | number): void {
    const entry = this.processes.get(id);
    if (!entry) return;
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
    if (!existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of entries) {
      const absPath = join(dir, item.name);
      const relPath = normalizeRelPath(this.workspaceDir, absPath);
      if (!relPath) continue;
      if (item.isDirectory()) {
        this.scanBaselineDir(absPath);
      } else if (item.isFile()) {
        const content = readRegularUtf8(absPath);
        if (content !== null) {
          this.baselines.set(relPath, content);
        }
      }
    }
  }

  private startFsWatcher(): void {
    if (!existsSync(this.workspaceDir)) return;
    try {
      this.fsWatcher = watch(
        this.workspaceDir,
        { recursive: true },
        (_eventType, rawFilename) => {
          if (this.draining || !rawFilename) return;
          const name = Buffer.isBuffer(rawFilename)
            ? rawFilename.toString("utf8")
            : rawFilename;
          const relPath = normalizeRelPath(this.workspaceDir, name);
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

  private emitFsDiff(relPath: string): void {
    if (this.draining) return;
    const absPath = join(this.workspaceDir, relPath);
    const after = readRegularUtf8(absPath);
    if (after === null) return;

    const before = this.baselines.get(relPath) ?? "";
    if (before === after) return;

    const { unifiedDiff, hunks } = computeUnifiedDiff(relPath, before, after);
    if (existsSync(absPath)) {
      this.baselines.set(relPath, after);
    } else {
      this.baselines.delete(relPath);
    }

    if (hunks.length > 0) {
      this.broadcast({
        type: "file.changed",
        path: relPath,
        unifiedDiff,
        hunks,
      });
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

  private broadcast(frame: EnvdOutboundMessage): void {
    const payload = JSON.stringify(frame);
    for (const ws of this.clients) {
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

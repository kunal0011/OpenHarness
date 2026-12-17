import { randomUUID } from "node:crypto";
import { buildSanitizedUserPtyEnv } from "@harness/sandbox";

export const DEFAULT_PTY_SCROLLBACK_BYTES = 64 * 1024;
export const DEFAULT_MAX_PTYS = 16;

export class PtyLimitExceededError extends Error {
  readonly status = 429;
  readonly code = "PTY_LIMIT_EXCEEDED";

  constructor(maxPtys: number) {
    super(`Maximum active PTY limit (${maxPtys}) reached`);
    this.name = "PtyLimitExceededError";
  }
}

export interface CreatePtySessionOptions {
  id?: string;
  cwd: string;
  shell?: string;
  cols?: number;
  rows?: number;
  sessionId?: string;
  title?: string;
  extraSensitiveEnvKeys?: Iterable<string>;
}

export interface PtySessionInfo {
  id: string;
  sessionId?: string;
  title: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  pid?: number;
  alive: boolean;
  exitCode: number | null;
  createdAt: number;
  restartedAt?: number;
  scrollbackBytes: number;
  attachedClients: number;
}

export interface PtyClientListener {
  onData: (chunk: string) => void;
  onExit?: (exitCode: number) => void;
}

interface InternalPtySession {
  id: string;
  sessionId?: string;
  title: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  createdAt: number;
  restartedAt?: number;
  alive: boolean;
  exitCode: number | null;
  proc: Bun.Subprocess | null;
  scrollbackChunks: Uint8Array[];
  scrollbackBytes: number;
  listeners: Set<PtyClientListener>;
  extraSensitiveEnvKeys?: string[];
}

function clampColsRows(val: number | undefined, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(2, Math.min(500, Math.floor(val)));
}

/**
 * Persistent PTY host decoupled from WebSocket lifetimes:
 * - Detaching a WebSocket client NEVER kills the underlying shell.
 * - Reattaching replays up to 64 KiB of bounded scrollback ring buffer.
 * - All PTY shells run with `buildSanitizedUserPtyEnv()` (zero provider API keys or daemon tokens).
 */
export class PtyHost {
  private readonly sessions = new Map<string, InternalPtySession>();
  private readonly maxScrollbackBytes: number;
  private readonly maxPtys: number;
  private readonly extraSensitiveEnvKeys?: string[];

  constructor(options?: {
    maxScrollbackBytes?: number;
    maxPtys?: number;
    extraSensitiveEnvKeys?: Iterable<string>;
  }) {
    this.maxScrollbackBytes =
      options?.maxScrollbackBytes ?? DEFAULT_PTY_SCROLLBACK_BYTES;
    this.maxPtys = Math.max(1, Math.floor(options?.maxPtys ?? DEFAULT_MAX_PTYS));
    this.extraSensitiveEnvKeys = options?.extraSensitiveEnvKeys
      ? Array.from(options.extraSensitiveEnvKeys)
      : undefined;
  }

  create(options: CreatePtySessionOptions): PtySessionInfo {
    const id = options.id?.trim() || randomUUID();
    const existing = this.sessions.get(id);
    if (existing && existing.alive) {
      return this.toInfo(existing);
    }

    let activeCount = 0;
    for (const s of this.sessions.values()) {
      if (s.alive) activeCount += 1;
    }
    if (activeCount >= this.maxPtys) {
      throw new PtyLimitExceededError(this.maxPtys);
    }

    const shell =
      options.shell ||
      process.env.SHELL ||
      (process.platform === "win32" ? "cmd.exe" : "/bin/zsh");
    const cols = clampColsRows(options.cols, 100);
    const rows = clampColsRows(options.rows, 30);

    const record: InternalPtySession = {
      id,
      sessionId: options.sessionId,
      title: options.title ?? `Terminal ${this.sessions.size + 1}`,
      cwd: options.cwd,
      shell,
      cols,
      rows,
      createdAt: Date.now(),
      alive: false,
      exitCode: null,
      proc: null,
      scrollbackChunks: [],
      scrollbackBytes: 0,
      listeners: new Set(),
      extraSensitiveEnvKeys: options.extraSensitiveEnvKeys
        ? Array.from(options.extraSensitiveEnvKeys)
        : this.extraSensitiveEnvKeys,
    };

    this.sessions.set(id, record);
    this.spawnShell(record);
    return this.toInfo(record);
  }

  list(sessionId?: string): PtySessionInfo[] {
    const list: PtySessionInfo[] = [];
    for (const s of this.sessions.values()) {
      if (sessionId !== undefined && s.sessionId !== sessionId) {
        continue;
      }
      list.push(this.toInfo(s));
    }
    return list;
  }

  get(id: string): PtySessionInfo | null {
    const s = this.sessions.get(id);
    return s ? this.toInfo(s) : null;
  }

  getScrollback(id: string): string {
    const s = this.sessions.get(id);
    if (!s || s.scrollbackChunks.length === 0) {
      return "";
    }
    return Buffer.concat(s.scrollbackChunks).toString("utf8");
  }

  /**
   * Attaches a WebSocket/UI listener to an existing PTY, immediately replaying
   * its bounded 64 KiB scrollback buffer, and returns a detach callback that
   * leaves the PTY alive.
   */
  attach(
    id: string,
    listener: PtyClientListener,
    options?: { replayScrollback?: boolean },
  ): () => void {
    const s = this.sessions.get(id);
    if (!s) {
      throw new Error(`PTY session "${id}" not found`);
    }
    if (options?.replayScrollback !== false) {
      const replay = this.getScrollback(id);
      if (replay.length > 0) {
        listener.onData(replay);
      }
    }
    s.listeners.add(listener);
    if (!s.alive && s.exitCode !== null) {
      listener.onExit?.(s.exitCode);
    }
    return () => {
      s.listeners.delete(listener);
    };
  }

  write(id: string, data: string): boolean {
    const s = this.sessions.get(id);
    if (!s || !s.alive || !s.proc) {
      return false;
    }
    if (s.proc.terminal) {
      s.proc.terminal.write(data);
      return true;
    }
    const stdin = s.proc.stdin;
    if (stdin && typeof stdin !== "number") {
      stdin.write(data);
      void stdin.flush();
      return true;
    }
    return false;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.cols = clampColsRows(cols, s.cols);
    s.rows = clampColsRows(rows, s.rows);
    if (s.proc?.terminal) {
      try {
        s.proc.terminal.resize(s.cols, s.rows);
      } catch {
        // Ignore resize on closed terminal
      }
    }
    return true;
  }

  restart(id: string): PtySessionInfo | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    this.terminateProc(s);
    s.scrollbackChunks = [];
    s.scrollbackBytes = 0;
    s.restartedAt = Date.now();
    this.spawnShell(s);
    return this.toInfo(s);
  }

  kill(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    this.terminateProc(s);
    s.listeners.clear();
    this.sessions.delete(id);
    return true;
  }

  disposeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.kill(id);
    }
  }

  private pushScrollback(s: InternalPtySession, text: string): void {
    const bytes = Buffer.from(text, "utf8");
    if (bytes.byteLength === 0) return;

    if (bytes.byteLength >= this.maxScrollbackBytes) {
      s.scrollbackChunks = [
        bytes.subarray(bytes.byteLength - this.maxScrollbackBytes),
      ];
      s.scrollbackBytes = this.maxScrollbackBytes;
      return;
    }

    s.scrollbackChunks.push(bytes);
    s.scrollbackBytes += bytes.byteLength;
    while (s.scrollbackBytes > this.maxScrollbackBytes && s.scrollbackChunks.length > 0) {
      const excess = s.scrollbackBytes - this.maxScrollbackBytes;
      const first = s.scrollbackChunks[0]!;
      if (first.byteLength <= excess) {
        s.scrollbackChunks.shift();
        s.scrollbackBytes -= first.byteLength;
      } else {
        s.scrollbackChunks[0] = first.subarray(excess);
        s.scrollbackBytes -= excess;
      }
    }
  }

  private spawnShell(s: InternalPtySession): void {
    const env = buildSanitizedUserPtyEnv(process.env, s.extraSensitiveEnvKeys);
    const decoder = new TextDecoder();
    const args = process.platform === "win32" ? [] : ["-i"];

    const proc = Bun.spawn([s.shell, ...args], {
      cwd: s.cwd,
      env,
      terminal: {
        cols: s.cols,
        rows: s.rows,
        data: (_term, chunk) => {
          const text = decoder.decode(chunk, { stream: true });
          if (!text) return;
          this.pushScrollback(s, text);
          for (const listener of s.listeners) {
            try {
              listener.onData(text);
            } catch {
              // Isolate listener failure
            }
          }
        },
      },
    });

    s.proc = proc;
    s.alive = true;
    s.exitCode = null;

    void proc.exited.then((code) => {
      if (s.proc !== proc) {
        // Superseded by restart()
        return;
      }
      const tail = decoder.decode();
      if (tail) {
        this.pushScrollback(s, tail);
        for (const listener of s.listeners) {
          try {
            listener.onData(tail);
          } catch {
            // Ignore
          }
        }
      }
      s.alive = false;
      s.exitCode = code;
      try {
        proc.terminal?.close();
      } catch {
        // Ignore
      }
      for (const listener of s.listeners) {
        try {
          listener.onExit?.(code);
        } catch {
          // Ignore
        }
      }
    });
  }

  private terminateProc(s: InternalPtySession): void {
    const proc = s.proc;
    s.proc = null;
    s.alive = false;
    if (!proc) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      // Already exited
    }
    try {
      proc.terminal?.close();
    } catch {
      // Ignore
    }
  }

  private toInfo(s: InternalPtySession): PtySessionInfo {
    return {
      id: s.id,
      sessionId: s.sessionId,
      title: s.title,
      cwd: s.cwd,
      shell: s.shell,
      cols: s.cols,
      rows: s.rows,
      pid: s.proc?.pid,
      alive: s.alive,
      exitCode: s.exitCode,
      createdAt: s.createdAt,
      restartedAt: s.restartedAt,
      scrollbackBytes: s.scrollbackBytes,
      attachedClients: s.listeners.size,
    };
  }
}

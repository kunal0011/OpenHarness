import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import type {
  SessionId,
  SessionRuntimeRegistry,
  TaskRecord,
  TaskRegistry,
} from "@harness/core";
import {
  classifyPath,
  sanitizeSandboxEnv,
  type SandboxBackend,
} from "@harness/sandbox";
import { interpretCommandExitCode } from "./command-semantics";
import { OutputStore, type OutputReadRangeResult } from "./output-store";

export const DEFAULT_YIELD_MS = 10_000;
export const DEFAULT_STALL_THRESHOLD_MS = 45_000;
export const DEFAULT_KILL_GRACE_MS = 2_000;
export const OUTPUT_DELTA_INTERVAL_MS = 100;
export const OUTPUT_DELTA_MAX_BYTES = 8 * 1024;
const DEFAULT_MAX_EXITED_PROCESSES = 200;
const DEFAULT_MAX_SESSION_CWDS = 1_000;

const STALL_PROMPT_PATTERNS: readonly RegExp[] = [
  /\[[yYnN]\/[yYnN]\]\s*$/,
  /\(yes\/no(?:\/\[fingerprint\])?\)\s*:?\s*$/i,
  /\bpassword(?:\s+for\s+[^\n:]+)?\s*:\s*$/i,
  /\bpassphrase(?:\s+for\s+[^\n:]+)?\s*:\s*$/i,
  /--More--(?:\(\d+%\))?\s*$/,
  /\(END\)\s*$/,
  /\bPress (?:any key|ENTER|RETURN)\b/i,
  /\?\s*$/,
];

/** Strips sensitive secret/API-key/cloud/HARNESS environment variables cleanly. */
export function sanitizeEnvMap(
  raw: Record<string, string | undefined>,
): Record<string, string> {
  return sanitizeSandboxEnv({}, raw, { preserveBaseEnv: true });
}

let cachedLoginEnvPromise: Promise<Record<string, string>> | null = null;

/**
 * Captures a one-time sanitized login-shell environment snapshot (`$SHELL -lc 'env -0'`)
 * so user toolchains (`~/.bun/bin`, `nvm`, `pyenv`, `PATH`) resolve reliably without
 * ever leaking API keys, tokens, AWS credentials, or `HARNESS_*` secrets.
 */
export async function getSanitizedLoginEnv(options?: {
  forceRefresh?: boolean;
  baseEnv?: Record<string, string>;
  extraEnv?: Record<string, string>;
  stripExplicitPath?: boolean;
}): Promise<Record<string, string>> {
  if (options?.forceRefresh || !cachedLoginEnvPromise) {
    cachedLoginEnvPromise = captureLoginEnvSnapshot();
  }
  const snapshot = await cachedLoginEnvPromise;
  const withBase = options?.baseEnv
    ? sanitizeSandboxEnv(options.baseEnv, snapshot, {
        preserveBaseEnv: true,
        stripExplicitPath: false,
      })
    : { ...snapshot, HARNESS_TOOL_SUBPROCESS: "1" };

  return sanitizeSandboxEnv(options?.extraEnv ?? {}, withBase, {
    preserveBaseEnv: true,
    stripExplicitPath: options?.stripExplicitPath ?? false,
  });
}

/** Resets cached login env snapshot (useful in tests). */
export function resetCachedLoginEnv(): void {
  cachedLoginEnvPromise = null;
}

async function captureLoginEnvSnapshot(): Promise<Record<string, string>> {
  const fallback = sanitizeEnvMap(process.env);
  if (process.platform === "win32") {
    return fallback;
  }
  const shell = process.env.SHELL || "/bin/bash";
  try {
    const proc = Bun.spawn([shell, "-lc", "env -0"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: fallback,
    });

    const timeout = new Promise<null>((res) => setTimeout(() => res(null), 2500));
    const result = await Promise.race([
      (async () => {
        const raw = await new Response(proc.stdout).text();
        const code = await proc.exited;
        return code === 0 ? raw : null;
      })(),
      timeout,
    ]);

    if (result === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore
      }
      return fallback;
    }

    const parsed: Record<string, string> = {};
    const rawMap: Record<string, string> = {};
    for (const entry of result.split("\0")) {
      if (!entry) continue;
      const eq = entry.indexOf("=");
      if (eq <= 0) continue;
      const k = entry.slice(0, eq);
      const v = entry.slice(eq + 1);
      rawMap[k] = v;
    }
    Object.assign(
      parsed,
      sanitizeSandboxEnv({}, rawMap, { preserveBaseEnv: true }),
    );

    // Merge fallback PATH entries if login shell omitted process PATH segments
    if (fallback.PATH && parsed.PATH && !parsed.PATH.includes(fallback.PATH)) {
      const seen = new Set(parsed.PATH.split(":"));
      const extra = fallback.PATH.split(":").filter((p) => p && !seen.has(p));
      if (extra.length > 0) {
        parsed.PATH = `${parsed.PATH}:${extra.join(":")}`;
      }
    }

    return Object.keys(parsed).length > 0 ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function isProcessGroupAlive(pid: number, pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EPERM") return true;
    if (code === "ESRCH") {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err2) {
        return (err2 as NodeJS.ErrnoException)?.code === "EPERM";
      }
    }
    return false;
  }
}

/**
 * Terminates an entire detached process group cleanly:
 * `process.kill(-pgid, "SIGTERM")` -> grace period (default 2s) -> `process.kill(-pgid, "SIGKILL")`.
 * Treats `ESRCH` as cleanly terminated.
 */
export async function killProcessTree(
  pid: number,
  pgid = pid,
  graceMs = DEFAULT_KILL_GRACE_MS,
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) {
    return;
  }
  const targetPgid = Number.isInteger(pgid) && pgid > 1 ? pgid : pid;

  const sendSignal = (sig: NodeJS.Signals): boolean => {
    let signaled = false;
    try {
      process.kill(-targetPgid, sig);
      signaled = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ESRCH") {
        // Fallback to direct PID if process is not a group leader
        try {
          process.kill(pid, sig);
          signaled = true;
        } catch {
          // Ignore ESRCH
        }
      }
    }
    if (!signaled) {
      try {
        process.kill(pid, sig);
        signaled = true;
      } catch {
        // Already exited
      }
    }
    return signaled;
  };

  if (!sendSignal("SIGTERM")) {
    return;
  }

  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid, targetPgid)) {
      return;
    }
    await new Promise((res) => setTimeout(res, 25));
  }

  if (isProcessGroupAlive(pid, targetPgid)) {
    sendSignal("SIGKILL");
  }
}

/**
 * Inspects the trailing output of a silent running command and returns a
 * human-readable stall reason if it looks like an interactive prompt waiting
 * for stdin input.
 */
export function detectPromptStall(tailText: string): string | null {
  if (!tailText) {
    return null;
  }
  const trimmedEnd = tailText.replace(/[\r\n]+$/, "");
  if (!trimmedEnd) {
    return null;
  }
  const lastLine = trimmedEnd.split(/\r?\n/).pop() ?? "";
  for (const pattern of STALL_PROMPT_PATTERNS) {
    if (pattern.test(lastLine)) {
      return `Process appears stalled waiting for interactive input ("${lastLine.trim().slice(0, 80)}"); use task_stop or re-run with tty: true`;
    }
  }
  return null;
}

function escapeSingleQuotedShell(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function wrapCommandWithCwdCapture(command: string, cwdFile: string): string {
  const safePath = escapeSingleQuotedShell(cwdFile);
  return `${command}\n__harness_rc=$?\npwd -P > '${safePath}' 2>/dev/null || true\nexit $__harness_rc`;
}

export interface RunCommandOptions {
  sessionId: SessionId;
  command: string;
  description?: string;
  workspaceDir: string;
  cwd?: string;
  env?: Record<string, string>;
  baseEnv?: Record<string, string>;
  timeoutMs?: number;
  /** Milliseconds to wait before transitioning a running command into a background task. Defaults to 10_000 (0 = immediate background). */
  yieldMs?: number;
  /** When `true`, immediately start as a background task. */
  background?: boolean;
  /** When `true`, allocate an interactive stdin/PTY stream accepting `sendInput`. Defaults to `false` (`/dev/null`). */
  tty?: boolean;
  abortSignal?: AbortSignal;
  /** Throttled live output callback (100ms / 8 KB). */
  onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
  /** Optional custom taskId. */
  taskId?: string;
  /** Optional SandboxBackend wrapping this execution (including background/tty). */
  sandboxBackend?: SandboxBackend;
  /** Whether sandboxing is mandatory (fail closed if backend/runner absent or lacks TTY). */
  sandboxRequired?: boolean;
  /** Override whether the active sandbox backend supports PTY/TTY. */
  sandboxSupportsTty?: boolean;
  /** Sandbox mode requested by the tool call. */
  sandboxMode?: "default" | "escalate";
  /** Optional sandboxed async runner used when `sandboxBackend.buildCommand` is unavailable (e.g. MicroVM). */
  sandboxedAsyncRunner?: (params: {
    command: string;
    cwd: string;
    timeoutMs: number;
    env: Record<string, string>;
    abortSignal: AbortSignal;
    sandbox?: "default" | "escalate";
  }) => Promise<{
    exitCode: number;
    ok?: boolean;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    aborted: boolean;
  }>;
}

export interface ManagedCommandResult {
  exitCode: number | null;
  ok: boolean;
  stdout: string;
  stderr: string;
  output: string;
  cwd: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  semanticNote?: string;
  backgrounded: boolean;
  taskId?: string;
  outputPath?: string;
  tail?: string;
}

export interface ProcessManagerOptions {
  taskRegistry?: TaskRegistry;
  sessionRuntimeRegistry?: SessionRuntimeRegistry;
  /** Base directory for output spill logs (defaults to `<workspaceDir>/.harness/tasks`). */
  outputBaseDir?: string;
  /** Silence duration before checking prompt heuristics. Defaults to 45_000 ms. */
  stallThresholdMs?: number;
  /** SIGTERM -> SIGKILL grace period in ms. Defaults to 2_000 ms. */
  killGraceMs?: number;
  /** Optional PathGuard validator invoked before persisting or reusing session `cwd`. */
  validateCwd?: (cwd: string, workspaceDir: string) => boolean;
  /** Skip login shell capture (faster in isolated unit tests). */
  useProcessEnvOnly?: boolean;
  /** Optional stall callback invoked alongside TaskRegistry.markStalled. */
  onStall?: (taskId: string, reason: string, tail: string) => void;
  /** Optional fallback output resolver for non-process tasks (e.g. subagents). */
  taskOutputResolver?: (
    task: TaskRecord,
  ) => Promise<string | undefined> | string | undefined;
  /** Optional default SandboxBackend for all commands (including background/tty). */
  sandboxBackend?: SandboxBackend;
  /** Fail closed if sandboxing is required and no backend/runner is configured. */
  sandboxRequired?: boolean;
  /** Override TTY support flag for the configured sandboxBackend. */
  sandboxSupportsTty?: boolean;
  /** Maximum exited process records retained in memory (default: 200). */
  maxProcessHistory?: number;
  /** Maximum session cwd entries retained in LRU order (default: 1_000). */
  maxSessionCwds?: number;
}

interface ManagedProcessEntry {
  taskId: string;
  sessionId: SessionId;
  command: string;
  title: string;
  cwd: string;
  workspaceDir: string;
  tty: boolean;
  pid: number;
  pgid: number;
  startedAt: number;
  outputStore: OutputStore;
  child?: ChildProcess;
  ptyTerminal?: { write(data: string): void; close?(): void };
  ptyProc?: { pid: number; kill(sig?: number | NodeJS.Signals): void; exited: Promise<number> };
  stdinWrite?: (chars: string) => void;
  abortController?: AbortController;
  exited: boolean;
  exitCode: number | null;
  killed: boolean;
  timedOut: boolean;
  backgrounded: boolean;
  lastOutputAt: number;
  stalledNotified: boolean;
  stallTimer?: ReturnType<typeof setInterval>;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  exitPromise: Promise<number>;
  outputWaiters: Set<() => void>;
}

/**
 * Production process execution & background task manager:
 * - Detached process groups with full `kill(-pgid)` SIGTERM -> 2s -> SIGKILL tree termination
 * - `/dev/null` stdin by default unless `tty: true`
 * - Per-session `pwd -P` `cwd` persistence
 * - Sanitized login-shell env snapshot stripping secrets
 * - Disk-backed `OutputStore` with head (4 KB) + tail (16 KB) inline summaries
 * - Adaptive `yieldMs` auto-backgrounding, throttled live deltas, and 45s prompt-stall detection
 */
export class ProcessManager {
  private readonly processes = new Map<string, ManagedProcessEntry>();
  private readonly sessionCwds = new Map<SessionId, string>();
  private readonly taskRegistry?: TaskRegistry;
  private readonly sessionRuntimeRegistry?: SessionRuntimeRegistry;
  private readonly outputBaseDir?: string;
  private readonly stallThresholdMs: number;
  private readonly killGraceMs: number;
  private readonly validateCwd?: (cwd: string, workspaceDir: string) => boolean;
  private readonly useProcessEnvOnly: boolean;
  private readonly onStall?: (taskId: string, reason: string, tail: string) => void;
  private taskOutputResolver?: (
    task: TaskRecord,
  ) => Promise<string | undefined> | string | undefined;
  private readonly sandboxBackend?: SandboxBackend;
  private readonly sandboxRequired: boolean;
  private readonly sandboxSupportsTty?: boolean;
  private readonly maxProcessHistory: number;
  private readonly maxSessionCwds: number;

  constructor(options: ProcessManagerOptions = {}) {
    this.taskRegistry = options.taskRegistry;
    this.sessionRuntimeRegistry = options.sessionRuntimeRegistry;
    this.outputBaseDir = options.outputBaseDir;
    this.stallThresholdMs =
      options.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.validateCwd = options.validateCwd;
    this.useProcessEnvOnly = options.useProcessEnvOnly ?? false;
    this.onStall = options.onStall;
    this.taskOutputResolver = options.taskOutputResolver;
    this.sandboxBackend = options.sandboxBackend;
    this.sandboxRequired = options.sandboxRequired ?? false;
    this.sandboxSupportsTty = options.sandboxSupportsTty;
    this.maxProcessHistory = Math.max(
      1,
      Math.floor(options.maxProcessHistory ?? DEFAULT_MAX_EXITED_PROCESSES),
    );
    this.maxSessionCwds = Math.max(
      1,
      Math.floor(options.maxSessionCwds ?? DEFAULT_MAX_SESSION_CWDS),
    );
  }

  private setSessionCwd(sessionId: SessionId, cwd: string): void {
    this.sessionCwds.delete(sessionId);
    this.sessionCwds.set(sessionId, cwd);
    while (this.sessionCwds.size > this.maxSessionCwds) {
      const oldest = this.sessionCwds.keys().next().value;
      if (oldest === undefined) break;
      this.sessionCwds.delete(oldest);
    }
  }

  private evictExitedProcesses(): void {
    if (this.processes.size <= this.maxProcessHistory) {
      return;
    }
    for (const [id, entry] of this.processes) {
      if (this.processes.size <= this.maxProcessHistory) {
        break;
      }
      if (entry.exited) {
        this.processes.delete(id);
      }
    }
  }

  /** Registers or updates the fallback output resolver for non-process tasks (e.g. subagents). */
  setTaskOutputResolver(
    resolver: (
      task: TaskRecord,
    ) => Promise<string | undefined> | string | undefined,
  ): void {
    this.taskOutputResolver = resolver;
  }

  /** Returns the current persisted working directory for `sessionId`, if any. */
  getSessionCwd(sessionId: SessionId): string | undefined {
    return (
      this.sessionRuntimeRegistry?.getCwd(sessionId) ??
      this.sessionCwds.get(sessionId)
    );
  }

  /** Resolves the effective working directory for a command execution. */
  resolveCwd(
    sessionId: SessionId,
    workspaceDir: string,
    explicitCwd?: string,
  ): string {
    const persisted = this.getSessionCwd(sessionId);
    const base =
      persisted && this.isValidCwd(persisted, workspaceDir)
        ? persisted
        : workspaceDir;
    if (!explicitCwd) {
      return base;
    }
    return resolve(base, explicitCwd);
  }

  private isValidCwd(candidate: string, workspaceDir: string): boolean {
    if (!candidate || !existsSync(candidate)) {
      return false;
    }
    try {
      if (!statSync(candidate).isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
    if (this.validateCwd) {
      if (!this.validateCwd(candidate, workspaceDir)) {
        return false;
      }
    } else if (classifyPath(candidate, workspaceDir).zone !== "workspace") {
      return false;
    }
    return true;
  }

  /** Executes a shell command with adaptive auto-backgrounding and disk-backed output capture. */
  async runCommand(options: RunCommandOptions): Promise<ManagedCommandResult> {
    const startedAt = Date.now();
    const taskId = options.taskId ?? `task_${randomUUID().slice(0, 12)}`;
    const tty = options.tty === true;
    const immediateBackground =
      options.background === true || options.yieldMs === 0;
    const yieldMs = immediateBackground
      ? 0
      : Math.max(1, options.yieldMs ?? DEFAULT_YIELD_MS);
    const cwd = this.resolveCwd(
      options.sessionId,
      options.workspaceDir,
      options.cwd,
    );

    if (options.abortSignal?.aborted) {
      return {
        exitCode: -1,
        ok: false,
        stdout: "",
        stderr: "",
        output: "",
        cwd,
        timedOut: false,
        aborted: true,
        durationMs: 0,
        backgrounded: false,
      };
    }

    const activeSandbox =
      options.sandboxMode === "escalate"
        ? undefined
        : (options.sandboxBackend ?? this.sandboxBackend);
    const sandboxRequired = options.sandboxRequired ?? this.sandboxRequired;
    const isSandboxed =
      Boolean(activeSandbox) || Boolean(options.sandboxedAsyncRunner);

    if (sandboxRequired && !isSandboxed) {
      throw new Error(
        "Sandboxing is required for bash execution but no SandboxBackend is configured (fail-closed)",
      );
    }

    if (tty && (sandboxRequired || isSandboxed)) {
      const ttySupported =
        (options.sandboxSupportsTty ??
          this.sandboxSupportsTty ??
          activeSandbox?.supportsTty) === true &&
        typeof activeSandbox?.buildCommand === "function";
      if (!ttySupported) {
        throw new Error(
          "Interactive tty: true execution is not supported by the active sandbox backend (fail-closed)",
        );
      }
    }

    const baseProcessSnapshot = this.useProcessEnvOnly
      ? sanitizeSandboxEnv({}, process.env, { preserveBaseEnv: true })
      : await getSanitizedLoginEnv();
    const withCallerBaseEnv = options.baseEnv
      ? sanitizeSandboxEnv(options.baseEnv, baseProcessSnapshot, {
          preserveBaseEnv: true,
          stripExplicitPath: false,
        })
      : baseProcessSnapshot;
    const env = sanitizeSandboxEnv(options.env ?? {}, withCallerBaseEnv, {
      preserveBaseEnv: true,
      stripExplicitPath: isSandboxed,
    });

    const outputStore = new OutputStore({
      sessionId: options.sessionId,
      taskId,
      workspaceDir: options.workspaceDir,
      baseDir: this.outputBaseDir,
    });

    const captureCwd = !immediateBackground && !tty;
    const cwdFile = captureCwd
      ? join(tmpdir(), `harness-cwd-${randomUUID()}.tmp`)
      : undefined;
    const shellCommand = cwdFile
      ? wrapCommandWithCwdCapture(options.command, cwdFile)
      : options.command;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutCapturedBytes = 0;
    let stderrCapturedBytes = 0;
    const INLINE_STREAM_CAPTURE_CAP = 64 * 1024;

    // Throttled live output emitter (100ms / 8 KB)
    let pendingDeltaBuf = "";
    let pendingDeltaStream: "stdout" | "stderr" = "stdout";
    let deltaTimer: ReturnType<typeof setTimeout> | null = null;
    const flushLiveDelta = () => {
      if (deltaTimer !== null) {
        clearTimeout(deltaTimer);
        deltaTimer = null;
      }
      if (pendingDeltaBuf.length > 0 && options.onOutput) {
        const chunk = pendingDeltaBuf;
        const stream = pendingDeltaStream;
        pendingDeltaBuf = "";
        options.onOutput(chunk, stream);
      }
    };
    const pushLiveDelta = (chunk: string, stream: "stdout" | "stderr") => {
      if (!options.onOutput || chunk.length === 0) {
        return;
      }
      if (pendingDeltaBuf.length > 0 && pendingDeltaStream !== stream) {
        flushLiveDelta();
      }
      pendingDeltaStream = stream;
      pendingDeltaBuf += chunk;
      if (Buffer.byteLength(pendingDeltaBuf, "utf8") >= OUTPUT_DELTA_MAX_BYTES) {
        flushLiveDelta();
      } else if (deltaTimer === null) {
        deltaTimer = setTimeout(flushLiveDelta, OUTPUT_DELTA_INTERVAL_MS);
      }
    };

    const title = options.description?.trim() || options.command.slice(0, 80);

    let entry!: ManagedProcessEntry;
    let resolveExit!: (code: number) => void;
    const exitPromise = new Promise<number>((res) => {
      resolveExit = res;
    });

    const onChunk = (data: Uint8Array | string, stream: "stdout" | "stderr") => {
      const buf =
        typeof data === "string"
          ? Buffer.from(data, "utf8")
          : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      if (buf.byteLength === 0) return;

      outputStore.append(buf);
      if (entry) {
        entry.lastOutputAt = Date.now();
        entry.stalledNotified = false;
        for (const notify of entry.outputWaiters) {
          notify();
        }
      }

      if (stream === "stdout") {
        if (stdoutCapturedBytes < INLINE_STREAM_CAPTURE_CAP) {
          stdoutChunks.push(buf);
          stdoutCapturedBytes += buf.byteLength;
        }
      } else if (stderrCapturedBytes < INLINE_STREAM_CAPTURE_CAP) {
        stderrChunks.push(buf);
        stderrCapturedBytes += buf.byteLength;
      }

      pushLiveDelta(buf.toString("utf8"), stream);
    };

    let pid = 0;
    let pgid = 0;
    let child: ChildProcess | undefined;
    let stdinWrite: ((chars: string) => void) | undefined;
    let ptyTerminal: ManagedProcessEntry["ptyTerminal"];
    let ptyProc: ManagedProcessEntry["ptyProc"];
    const asyncAbortController = new AbortController();

    const useSandboxedBuildCmd =
      activeSandbox && typeof activeSandbox.buildCommand === "function";
    const spawnCmdArgv = useSandboxedBuildCmd
      ? activeSandbox.buildCommand!(shellCommand, {
          cwd,
          env,
          readWritePaths: [
            options.workspaceDir,
            cwd,
            ...(cwdFile ? [dirname(cwdFile)] : []),
          ],
          allowNetwork: false,
        })
      : ["bash", "-c", shellCommand];

    if (options.sandboxedAsyncRunner && !useSandboxedBuildCmd) {
      const runnerTimeout = options.timeoutMs ?? 600_000;
      void options
        .sandboxedAsyncRunner({
          command: shellCommand,
          cwd,
          timeoutMs: runnerTimeout,
          env,
          abortSignal: asyncAbortController.signal,
          sandbox: options.sandboxMode,
        })
        .then((res) => {
          if (res.stdout) onChunk(res.stdout, "stdout");
          if (res.stderr) onChunk(res.stderr, "stderr");
          if (res.timedOut && entry) {
            entry.timedOut = true;
          }
          resolveExit(res.exitCode);
        })
        .catch((err) => {
          onChunk(
            err instanceof Error ? err.message : String(err),
            "stderr",
          );
          resolveExit(1);
        });
    } else if (tty) {
      let spawnedPty = false;
      try {
        // Attempt Bun native PTY terminal when available
        const bunSpawn = Bun.spawn as unknown as (
          cmd: string[],
          opts: Record<string, unknown>,
        ) => {
          pid: number;
          terminal?: { write(data: string): void; close?(): void };
          kill(sig?: number | NodeJS.Signals): void;
          exited: Promise<number>;
        };
        const proc = bunSpawn(spawnCmdArgv, {
          cwd,
          env,
          terminal: {
            cols: 120,
            rows: 36,
            data(_terminal: unknown, data: Uint8Array | string) {
              onChunk(data, "stdout");
            },
          },
        });
        if (proc.terminal) {
          spawnedPty = true;
          ptyProc = proc;
          ptyTerminal = proc.terminal;
          pid = proc.pid;
          pgid = proc.pid;
          stdinWrite = (chars: string) => {
            proc.terminal?.write(chars);
          };
          void proc.exited.then((code) => {
            resolveExit(typeof code === "number" ? code : -1);
          });
        }
      } catch {
        spawnedPty = false;
      }

      if (!spawnedPty) {
        child = spawn(spawnCmdArgv[0]!, spawnCmdArgv.slice(1), {
          cwd,
          env,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        pid = child.pid ?? 0;
        pgid = pid;
        stdinWrite = (chars: string) => {
          child?.stdin?.write(chars);
        };
      }
    } else {
      child = spawn(spawnCmdArgv[0]!, spawnCmdArgv.slice(1), {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      pid = child.pid ?? 0;
      pgid = pid;
    }

    entry = {
      taskId,
      sessionId: options.sessionId,
      command: options.command,
      title,
      cwd,
      workspaceDir: options.workspaceDir,
      tty,
      pid,
      pgid,
      startedAt,
      outputStore,
      child,
      ptyTerminal,
      ptyProc,
      stdinWrite,
      abortController: asyncAbortController,
      exited: false,
      exitCode: null,
      killed: false,
      timedOut: false,
      backgrounded: immediateBackground,
      lastOutputAt: startedAt,
      stalledNotified: false,
      exitPromise,
      outputWaiters: new Set(),
    };

    this.processes.set(taskId, entry);
    this.evictExitedProcesses();

    if (child) {
      child.stdout?.on("data", (buf: Buffer) => onChunk(buf, "stdout"));
      child.stderr?.on("data", (buf: Buffer) => onChunk(buf, "stderr"));
      const childEmitter = child as unknown as NodeJS.EventEmitter;
      childEmitter.once("error", (err: Error) => {
        onChunk(err.message, "stderr");
        resolveExit(1);
      });
      childEmitter.once("close", (code: number | null) => {
        resolveExit(code ?? (entry.killed ? 137 : 0));
      });
    }

    // Start 45s interactive-prompt stall detector
    const pollMs = Math.min(
      5_000,
      Math.max(25, Math.floor(this.stallThresholdMs / 4)),
    );
    entry.stallTimer = setInterval(() => {
      if (entry.exited || entry.stalledNotified) {
        return;
      }
      if (Date.now() - entry.lastOutputAt >= this.stallThresholdMs) {
        const tail = entry.outputStore.getTail(1024);
        const stallReason = detectPromptStall(tail);
        if (stallReason) {
          entry.stalledNotified = true;
          void this.taskRegistry?.markStalled(taskId, stallReason, tail);
          this.onStall?.(taskId, stallReason, tail);
        }
      }
    }, pollMs);
    if (typeof entry.stallTimer.unref === "function") {
      entry.stallTimer.unref();
    }

    await this.taskRegistry?.register({
      id: taskId,
      kind: "bash",
      sessionId: options.sessionId,
      title,
      command: options.command,
      cwd,
      pid,
      pgid,
      tty,
      outputPath: outputStore.outputPath,
      startedAt,
    });

    let onTimeoutRaceCallback: (() => void) | undefined;
    if (options.timeoutMs !== undefined) {
      entry.timeoutTimer = setTimeout(() => {
        if (entry.exited || entry.timedOut) {
          return;
        }
        entry.timedOut = true;
        entry.abortController?.abort(
          new Error(`Command timed out after ${options.timeoutMs}ms`),
        );
        void killProcessTree(entry.pid, entry.pgid, this.killGraceMs);
        entry.ptyTerminal?.close?.();
        onTimeoutRaceCallback?.();
      }, options.timeoutMs);
      if (typeof entry.timeoutTimer.unref === "function") {
        entry.timeoutTimer.unref();
      }
    }

    // Background completion handler (runs whenever the process eventually exits)
    void exitPromise.then(async (code) => {
      entry.exited = true;
      entry.exitCode = entry.timedOut ? null : code;
      if (entry.stallTimer) {
        clearInterval(entry.stallTimer);
        entry.stallTimer = undefined;
      }
      if (entry.timeoutTimer) {
        clearTimeout(entry.timeoutTimer);
        entry.timeoutTimer = undefined;
      }
      flushLiveDelta();
      await outputStore.flush();
      for (const notify of entry.outputWaiters) {
        notify();
      }
      entry.outputWaiters.clear();
      this.evictExitedProcesses();

      if (entry.backgrounded) {
        const semantic = interpretCommandExitCode(options.command, code);
        const terminalStatus = entry.timedOut
          ? "failed"
          : entry.killed
            ? "killed"
            : semantic.ok
              ? "completed"
              : "failed";
        await this.taskRegistry?.finish(taskId, terminalStatus, {
          exitCode: entry.timedOut ? null : code,
          bytesWritten: outputStore.bytesWritten,
          tail: outputStore.getTail(4096),
          notify: true,
          userCancelled: entry.killed && !entry.timedOut,
        });
      }
      if (cwdFile && entry.backgrounded) {
        await rm(cwdFile, { force: true }).catch(() => {});
      }
    });

    if (immediateBackground) {
      // Unref child so detached background tasks do not leak uncleaned handles if disposed
      child?.unref?.();
      return {
        exitCode: 0,
        ok: true,
        stdout: "",
        stderr: "",
        output: "",
        cwd,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - startedAt,
        backgrounded: true,
        taskId,
        outputPath: outputStore.outputPath,
        tail: outputStore.getTail(4096),
      };
    }

    let aborted = false;

    type RaceWinner = "exited" | "yield" | "aborted" | "timeout";

    let yieldTimer: ReturnType<typeof setTimeout> | undefined;

    const raceOutcome = await new Promise<RaceWinner>((resolveRace) => {
      let settled = false;
      const done = (winner: RaceWinner) => {
        if (settled) return;
        settled = true;
        resolveRace(winner);
      };

      if (entry.timedOut) {
        done("timeout");
        return;
      }

      onTimeoutRaceCallback = () => done("timeout");

      void exitPromise.then(() => done("exited"));

      const onAbort = () => {
        aborted = true;
        done("aborted");
      };
      if (options.abortSignal) {
        if (options.abortSignal.aborted) {
          onAbort();
          return;
        }
        options.abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      yieldTimer = setTimeout(() => {
        done("yield");
      }, yieldMs);

      void exitPromise.finally(() => {
        options.abortSignal?.removeEventListener("abort", onAbort);
      });
    });

    onTimeoutRaceCallback = undefined;
    if (yieldTimer !== undefined) clearTimeout(yieldTimer);

    if (raceOutcome === "aborted") {
      entry.killed = true;
      if (entry.timeoutTimer) {
        clearTimeout(entry.timeoutTimer);
        entry.timeoutTimer = undefined;
      }
      entry.abortController?.abort(options.abortSignal?.reason);
      await killProcessTree(entry.pid, entry.pgid, this.killGraceMs);
      await Promise.race([
        exitPromise,
        new Promise((res) => setTimeout(res, 500)),
      ]);
      flushLiveDelta();
      await outputStore.flush();
      if (cwdFile) {
        await rm(cwdFile, { force: true }).catch(() => {});
      }
      await this.taskRegistry?.finish(taskId, "killed", {
        exitCode: entry.exitCode ?? -1,
        bytesWritten: outputStore.bytesWritten,
        notify: false,
        userCancelled: true,
      });
      return {
        exitCode: entry.exitCode ?? -1,
        ok: false,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        output: outputStore.getInlineSummary(),
        cwd,
        timedOut: false,
        aborted: true,
        durationMs: Date.now() - startedAt,
        backgrounded: false,
        taskId,
        outputPath: outputStore.outputPath,
      };
    }

    if (raceOutcome === "timeout") {
      entry.timedOut = true;
      if (entry.timeoutTimer) {
        clearTimeout(entry.timeoutTimer);
        entry.timeoutTimer = undefined;
      }
      entry.abortController?.abort(
        new Error(`Command timed out after ${options.timeoutMs}ms`),
      );
      await killProcessTree(entry.pid, entry.pgid, this.killGraceMs);
      entry.ptyTerminal?.close?.();
      await Promise.race([
        exitPromise,
        new Promise((res) => setTimeout(res, 500)),
      ]);
      flushLiveDelta();
      await outputStore.flush();
      if (cwdFile) {
        await rm(cwdFile, { force: true }).catch(() => {});
      }
      await this.taskRegistry?.finish(taskId, "failed", {
        exitCode: null,
        bytesWritten: outputStore.bytesWritten,
        tail: outputStore.getTail(4096),
        notify: false,
      });
      return {
        exitCode: null,
        ok: false,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        output: outputStore.getInlineSummary(),
        cwd,
        timedOut: true,
        aborted: false,
        durationMs: Date.now() - startedAt,
        backgrounded: false,
        taskId,
        outputPath: outputStore.outputPath,
      };
    }

    if (raceOutcome === "yield") {
      entry.backgrounded = true;
      flushLiveDelta();
      await outputStore.flush();
      return {
        exitCode: 0,
        ok: true,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        output: outputStore.getInlineSummary(),
        cwd,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - startedAt,
        backgrounded: true,
        taskId,
        outputPath: outputStore.outputPath,
        tail: outputStore.getTail(4096),
      };
    }

    // Exited within yieldMs -> finalize inline result & persist cwd
    const exitCode = await exitPromise;
    flushLiveDelta();
    await outputStore.flush();

    let effectiveCwd = cwd;
    if (cwdFile) {
      try {
        const captured = (await readFile(cwdFile, "utf8")).trim();
        if (captured && this.isValidCwd(captured, options.workspaceDir)) {
          effectiveCwd = captured;
          this.setSessionCwd(options.sessionId, captured);
          this.sessionRuntimeRegistry?.setCwd(options.sessionId, captured);
        }
      } catch {
        // Ignore if command exited early before pwd trailer ran
      } finally {
        await rm(cwdFile, { force: true }).catch(() => {});
      }
    }

    const semantic = interpretCommandExitCode(options.command, exitCode);
    await this.taskRegistry?.finish(taskId, semantic.ok ? "completed" : "failed", {
      exitCode,
      bytesWritten: outputStore.bytesWritten,
      notify: false,
    });

    const summaryOutput = outputStore.getInlineSummary();
    const inlineStdout =
      outputStore.bytesWritten > INLINE_STREAM_CAPTURE_CAP
        ? summaryOutput
        : Buffer.concat(stdoutChunks).toString("utf8");
    const inlineStderr = Buffer.concat(stderrChunks).toString("utf8");

    return {
      exitCode,
      ok: semantic.ok,
      stdout: inlineStdout,
      stderr: inlineStderr,
      output: summaryOutput,
      cwd: effectiveCwd,
      timedOut: false,
      aborted: false,
      durationMs: Date.now() - startedAt,
      ...(semantic.semanticNote ? { semanticNote: semantic.semanticNote } : {}),
      backgrounded: false,
      taskId,
      outputPath: outputStore.outputPath,
    };
  }

  /** Reads incremental bytes from a managed task's `OutputStore`, optionally blocking for new data. */
  async readTaskOutput(
    taskId: string,
    options?: {
      sinceOffset?: number;
      maxBytes?: number;
      block?: boolean;
      timeoutMs?: number;
      sessionId?: SessionId;
    },
  ): Promise<
    OutputReadRangeResult & {
      taskId: string;
      status: string;
      exitCode?: number | null;
      outputPath?: string;
    }
  > {
    const entry = this.processes.get(taskId);
    const sinceOffset = Math.max(0, options?.sinceOffset ?? 0);
    const maxBytes = options?.maxBytes ?? 32 * 1024;

    if (!entry) {
      let record = await this.taskRegistry?.get(taskId);
      if (!record) {
        throw new Error(`Unknown task "${taskId}"`);
      }
      if (options?.sessionId && record.sessionId !== options.sessionId) {
        throw new Error(
          `Access denied: task "${taskId}" belongs to another session`,
        );
      }
      if (options?.block && record.status === "running") {
        const waitMs = Math.max(
          10,
          Math.min(options.timeoutMs ?? 30_000, 60_000),
        );
        const deadline = Date.now() + waitMs;
        while (record && record.status === "running" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
          record = await this.taskRegistry?.get(taskId);
        }
        if (!record) {
          throw new Error(`Unknown task "${taskId}"`);
        }
      }
      if (!record.outputPath || !existsSync(record.outputPath)) {
        const resolvedText = this.taskOutputResolver
          ? await this.taskOutputResolver(record)
          : undefined;
        if (typeof resolvedText === "string" && resolvedText.length > 0) {
          const raw = Buffer.from(resolvedText, "utf8");
          const slice = raw.subarray(sinceOffset, sinceOffset + maxBytes);
          const nextOffset = sinceOffset + slice.byteLength;
          return {
            taskId,
            status: record.status,
            exitCode: record.exitCode,
            outputPath: record.outputPath,
            content: slice.toString("utf8"),
            nextOffset,
            totalBytes: raw.byteLength,
            hasMore: nextOffset < raw.byteLength,
          };
        }
        return {
          taskId,
          status: record.status,
          exitCode: record.exitCode,
          outputPath: record.outputPath,
          content: "",
          nextOffset: sinceOffset,
          totalBytes: record.bytesWritten,
          hasMore: false,
        };
      }
      const raw = await readFile(record.outputPath);
      const slice = raw.subarray(sinceOffset, sinceOffset + maxBytes);
      const nextOffset = sinceOffset + slice.byteLength;
      return {
        taskId,
        status: record.status,
        exitCode: record.exitCode,
        outputPath: record.outputPath,
        content: slice.toString("utf8"),
        nextOffset,
        totalBytes: raw.byteLength,
        hasMore: nextOffset < raw.byteLength,
      };
    }

    if (options?.sessionId && entry.sessionId !== options.sessionId) {
      throw new Error(
        `Access denied: task "${taskId}" belongs to another session`,
      );
    }

    if (
      options?.block &&
      !entry.exited &&
      entry.outputStore.bytesWritten <= sinceOffset
    ) {
      const waitMs = Math.max(10, Math.min(options.timeoutMs ?? 5_000, 60_000));
      await new Promise<void>((resolveWait) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          entry.outputWaiters.delete(finish);
          resolveWait();
        };
        const timer = setTimeout(finish, waitMs);
        entry.outputWaiters.add(finish);
        if (entry.exited || entry.outputStore.bytesWritten > sinceOffset) {
          finish();
        }
      });
    }

    const range = await entry.outputStore.readRange(sinceOffset, maxBytes);
    const status = entry.exited
      ? entry.timedOut
        ? "failed"
        : entry.killed
          ? "killed"
          : entry.exitCode === 0
            ? "completed"
            : "failed"
      : "running";

    return {
      ...range,
      taskId,
      status,
      exitCode: entry.exitCode,
      outputPath: entry.outputStore.outputPath,
    };
  }

  /** Sends characters/control sequences to an active `tty: true` task. */
  sendInput(
    taskId: string,
    chars: string,
    options?: { sessionId?: SessionId },
  ): { ok: true; bytesSent: number } {
    const entry = this.processes.get(taskId);
    if (!entry) {
      throw new Error(`Unknown task "${taskId}"`);
    }
    if (options?.sessionId && entry.sessionId !== options.sessionId) {
      throw new Error(
        `Access denied: task "${taskId}" belongs to another session`,
      );
    }
    if (entry.exited) {
      throw new Error(`Task "${taskId}" has already exited`);
    }
    if (!entry.tty || !entry.stdinWrite) {
      throw new Error(
        `Task "${taskId}" was not started with tty: true and cannot accept interactive input`,
      );
    }
    entry.stdinWrite(chars);
    return { ok: true, bytesSent: Buffer.byteLength(chars, "utf8") };
  }

  /** Terminates a running background task's entire process group and marks it `"killed"`. */
  async stopTask(
    taskId: string,
    options?: { sessionId?: SessionId },
  ): Promise<{
    ok: boolean;
    taskId: string;
    status: string;
    outputPath?: string;
  }> {
    const entry = this.processes.get(taskId);
    if (!entry) {
      const record = await this.taskRegistry?.get(taskId);
      if (!record) {
        throw new Error(`Unknown task "${taskId}"`);
      }
      if (options?.sessionId && record.sessionId !== options.sessionId) {
        throw new Error(
          `Access denied: task "${taskId}" belongs to another session`,
        );
      }
      if (record.status === "running" && record.pid) {
        await killProcessTree(record.pid, record.pgid ?? record.pid, this.killGraceMs);
        await this.taskRegistry?.finish(taskId, "killed", {
          userCancelled: true,
          notify: true,
        });
      }
      return {
        ok: true,
        taskId,
        status: "killed",
        outputPath: record.outputPath,
      };
    }

    if (options?.sessionId && entry.sessionId !== options.sessionId) {
      throw new Error(
        `Access denied: task "${taskId}" belongs to another session`,
      );
    }

    if (!entry.exited) {
      entry.killed = true;
      entry.abortController?.abort(new Error("Task stopped"));
      await killProcessTree(entry.pid, entry.pgid, this.killGraceMs);
      await Promise.race([
        entry.exitPromise,
        new Promise((res) => setTimeout(res, 500)),
      ]);
    }
    entry.ptyTerminal?.close?.();
    if (entry.stallTimer) {
      clearInterval(entry.stallTimer);
      entry.stallTimer = undefined;
    }
    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = undefined;
    }

    await this.taskRegistry?.finish(taskId, "killed", {
      exitCode: entry.exitCode ?? -1,
      bytesWritten: entry.outputStore.bytesWritten,
      tail: entry.outputStore.getTail(4096),
      userCancelled: true,
      notify: true,
    });

    return {
      ok: true,
      taskId,
      status: "killed",
      outputPath: entry.outputStore.outputPath,
    };
  }

  /** Lists active and recent tasks across `TaskRegistry` and in-memory managed processes. */
  async listTasks(sessionId?: SessionId): Promise<TaskRecord[]> {
    if (this.taskRegistry) {
      return await this.taskRegistry.list(sessionId ? { sessionId } : undefined);
    }
    const items: TaskRecord[] = [];
    for (const entry of this.processes.values()) {
      if (sessionId && entry.sessionId !== sessionId) {
        continue;
      }
      items.push({
        id: entry.taskId,
        kind: "bash",
        sessionId: entry.sessionId,
        title: entry.title,
        command: entry.command,
        cwd: entry.cwd,
        status: entry.exited
          ? entry.timedOut
            ? "failed"
            : entry.killed
              ? "killed"
              : entry.exitCode === 0
                ? "completed"
                : "failed"
          : "running",
        pid: entry.pid,
        pgid: entry.pgid,
        tty: entry.tty,
        outputPath: entry.outputStore.outputPath,
        bytesWritten: entry.outputStore.bytesWritten,
        exitCode: entry.exitCode,
        startedAt: entry.startedAt,
      });
    }
    items.sort((a, b) => b.startedAt - a.startedAt);
    return items;
  }

  /** Terminates all running managed processes (for clean shutdown / test teardown). */
  async dispose(): Promise<void> {
    const running = Array.from(this.processes.values()).filter(
      (entry) => !entry.exited,
    );
    await Promise.all(
      running.map(async (entry) => {
        entry.killed = true;
        entry.abortController?.abort(new Error("ProcessManager disposed"));
        if (entry.stallTimer) {
          clearInterval(entry.stallTimer);
          entry.stallTimer = undefined;
        }
        if (entry.timeoutTimer) {
          clearTimeout(entry.timeoutTimer);
          entry.timeoutTimer = undefined;
        }
        await killProcessTree(entry.pid, entry.pgid, 200);
        entry.ptyTerminal?.close?.();
      }),
    );
    this.processes.clear();
  }
}

export type SandboxBackendName = "seatbelt" | "bwrap" | "docker" | "microvm";

export interface SandboxExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Exact non-injection env keys allowed through `sanitizeSandboxEnv` even if matching `SECRET_ENV_KEY_PATTERN`. */
  allowEnvKeys?: readonly string[];
  readOnlyPaths?: string[];
  readWritePaths?: string[];
  /** Network access is disabled by default (fail-closed). */
  allowNetwork?: boolean;
  /** Scoped loopback TCP ports (1-65535) allowed even when `allowNetwork` is false. */
  allowLoopbackPorts?: readonly number[];
  /** Execution timeout in milliseconds. Defaults to 30_000 ms. */
  timeoutMs?: number;
  /** Maximum stdout/stderr bytes to retain. Defaults to 1_048_576 (1 MiB). */
  maxOutputBytes?: number;
  abortSignal?: AbortSignal;
}

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  backend: SandboxBackendName;
}

export interface SandboxBackend {
  readonly name: SandboxBackendName;
  readonly supportsTty?: boolean;
  isAvailable(): Promise<boolean>;
  buildCommand?(cmd: string, opts?: SandboxExecOptions): string[];
  exec(cmd: string, opts?: SandboxExecOptions): Promise<SandboxExecResult>;
}

/** Injectable spawn function used by CLI-backed sandboxes for testing and execution. */
export type SandboxSpawnFn = (
  argv: string[],
  opts: { cwd?: string; env: Record<string, string>; timeoutMs: number; abortSignal?: AbortSignal; maxOutputBytes: number },
) => Promise<Omit<SandboxExecResult, "backend">> | Omit<SandboxExecResult, "backend">;

const SAFE_BASE_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TERM"] as const;

export const SECRET_ENV_KEY_PATTERN =
  /(secret|token|password|passwd|api_key|apikey|private_key|credential|auth|cookie|session|(^|_)(key|token|secret|password|passwd|credential|auth|cookie|private|cert)($|_)|^(aws_|azure_|gcp_|google_application_|google_api_|openai_|anthropic_|gemini_|deepseek_|openrouter_|github_|gh_|npm_|pypi_|docker_|database_url|redis_url|stripe_|slack_|discord_|telegram_|sentry_|xai_|mistral_|cohere_|harness_daemon_token$|harness_ui_cap_token$|harness_jwt_secret$|harness_envd_token$|harness_token_vault_key$|harness_auth))/i;

export const DANGEROUS_INJECTION_ENV_PATTERN =
  /^(LD_|DYLD_|__DYLD_|NODE_OPTIONS$|BUN_OPTIONS$|BASH_ENV$|ENV$|IFS$|PROMPT_COMMAND$)/i;

const PTY_SENSITIVE_KEY_PATTERN =
  /((^|_)(key|token|secret|password|passwd|credential|credentials|apikey|private_key|access_key|auth|cookie)$|^(anthropic_|openai_|gemini_|google_api|aws_|azure_openai_|cohere_|mistral_|groq_|openrouter_|deepseek_|perplexity_|tavily_|brave_api|exa_api|slack_|discord_|telegram_|stripe_|harness_daemon_token|harness_ui_cap_token|harness_auth|harness_tool_subprocess))/i;

export interface SanitizeSandboxEnvOptions {
  /** Preserve non-secret baseline environment keys (e.g. `HOME`, `SHELL`, `BUN_INSTALL`) from `baseEnv`. */
  preserveBaseEnv?: boolean;
  /** Allow `PATH` from `explicitEnv` when `false` (defaults to `true` so `explicitEnv` cannot hijack `PATH`). */
  stripExplicitPath?: boolean;
  /** Exact env key names allowed through `explicitEnv` even if matching `SECRET_ENV_KEY_PATTERN` (still blocked if matching `DANGEROUS_INJECTION_ENV_PATTERN`). */
  allowKeys?: readonly string[];
}

export function isSecretEnvKey(key: string): boolean {
  return SECRET_ENV_KEY_PATTERN.test(key);
}

export function isDangerousInjectionEnvKey(key: string): boolean {
  return DANGEROUS_INJECTION_ENV_PATTERN.test(key);
}

/**
 * Build a zero-secret child environment for sandboxed agent tool subprocesses:
 * only safe baseline keys (or non-secret keys when `preserveBaseEnv` is true)
 * are inherited from `baseEnv`, secret-like keys and loader/shell injection keys
 * (`LD_*`, `DYLD_*`, `NODE_OPTIONS`, `BUN_OPTIONS`, `BASH_ENV`, `ENV`, `IFS`,
 * `PROMPT_COMMAND`) are stripped post-merge, and `HARNESS_TOOL_SUBPROCESS="1"`
 * is always injected.
 */
export function sanitizeSandboxEnv(
  explicitEnv: Record<string, string> = {},
  baseEnv: Record<string, string | undefined> = process.env,
  options: SanitizeSandboxEnvOptions = {},
): Record<string, string> {
  const clean: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    TERM: "xterm-256color",
  };

  if (options.preserveBaseEnv) {
    for (const [key, val] of Object.entries(baseEnv)) {
      if (
        typeof val === "string" &&
        key.length > 0 &&
        !isSecretEnvKey(key) &&
        !isDangerousInjectionEnvKey(key)
      ) {
        clean[key] = val;
      }
    }
  } else {
    for (const key of SAFE_BASE_ENV_KEYS) {
      const val = baseEnv[key];
      if (typeof val === "string" && val.length > 0) {
        clean[key] = val;
      }
    }
  }

  const allowedKeys = options.allowKeys
    ? new Set(options.allowKeys)
    : undefined;
  const stripExplicitPath = options.stripExplicitPath ?? true;
  for (const [key, val] of Object.entries(explicitEnv)) {
    if (typeof val !== "string" || !key) {
      continue;
    }
    if (isDangerousInjectionEnvKey(key)) {
      continue;
    }
    if (stripExplicitPath && key === "PATH") {
      continue;
    }
    if (isSecretEnvKey(key) && !allowedKeys?.has(key)) {
      continue;
    }
    clean[key] = val;
  }

  clean.HARNESS_TOOL_SUBPROCESS = "1";

  return clean;
}

/**
 * Build a sanitized environment for interactive user PTYs (`/ws/pty` & `PtyHost`):
 * preserves safe shell convenience variables (`PATH`, `HOME`, `SHELL`, `TERM`,
 * `LANG`, `LC_*`, `COLORTERM`, `NO_PROXY`, etc.) while stripping all `*_KEY`,
 * `*_TOKEN`, `*_SECRET`, `ANTHROPIC_*`, `OPENAI_*`, `GEMINI_*`, `AWS_*`,
 * `HARNESS_DAEMON_TOKEN`, `HARNESS_UI_CAP_TOKEN`, and any extra SecretVault keys.
 */
export function buildSanitizedUserPtyEnv(
  baseEnv: Record<string, string | undefined> = process.env,
  extraSensitiveKeys?: Iterable<string>,
): Record<string, string> {
  const extraBlocked = new Set<string>();
  if (extraSensitiveKeys) {
    for (const k of extraSensitiveKeys) {
      extraBlocked.add(k.toUpperCase());
    }
  }

  const clean: Record<string, string> = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (typeof val !== "string") {
      continue;
    }
    if (extraBlocked.has(key.toUpperCase())) {
      continue;
    }
    if (PTY_SENSITIVE_KEY_PATTERN.test(key)) {
      continue;
    }
    clean[key] = val;
  }

  if (!clean.PATH) {
    clean.PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  }
  if (!clean.TERM) {
    clean.TERM = "xterm-256color";
  }

  return clean;
}

/**
 * Read a Web `ReadableStream<Uint8Array>` with bounded head+tail retention so
 * both initial context and trailing errors/exit diagnostics survive large outputs
 * without unbounded memory growth.
 */
export async function readStreamHeadTail(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  if (!stream || maxBytes <= 0) {
    return "";
  }

  const reader = stream.getReader();
  const headBudget = Math.floor(maxBytes / 2);
  const tailBudget = Math.max(0, maxBytes - headBudget);

  // Before overflow we accumulate raw chunks up to maxBytes so small outputs
  // are returned verbatim with zero overhead.
  let overflowed = false;
  const rawChunks: Uint8Array[] = [];
  let totalBytes = 0;

  let headBuf = Buffer.alloc(0);
  const tailChunks: Uint8Array[] = [];
  let tailBytes = 0;

  const pushTail = (slice: Uint8Array) => {
    if (tailBudget <= 0 || slice.byteLength === 0) {
      return;
    }
    if (slice.byteLength >= tailBudget) {
      tailChunks.length = 0;
      tailChunks.push(slice.subarray(slice.byteLength - tailBudget));
      tailBytes = tailBudget;
      return;
    }
    tailChunks.push(slice);
    tailBytes += slice.byteLength;
    while (tailBytes > tailBudget && tailChunks.length > 0) {
      const excess = tailBytes - tailBudget;
      const first = tailChunks[0]!;
      if (first.byteLength <= excess) {
        tailChunks.shift();
        tailBytes -= first.byteLength;
      } else {
        tailChunks[0] = first.subarray(excess);
        tailBytes -= excess;
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }

      if (!overflowed) {
        if (totalBytes + value.byteLength <= maxBytes) {
          rawChunks.push(value);
          totalBytes += value.byteLength;
        } else {
          // Transition to head+tail mode
          overflowed = true;
          const combined = Buffer.concat([...rawChunks, value]);
          rawChunks.length = 0;
          totalBytes = combined.byteLength;
          headBuf = combined.subarray(0, headBudget);
          pushTail(combined.subarray(headBudget));
        }
      } else {
        totalBytes += value.byteLength;
        pushTail(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (!overflowed) {
    return new TextDecoder().decode(Buffer.concat(rawChunks));
  }

  const tailBuf = Buffer.concat(tailChunks);
  const droppedBytes = Math.max(0, totalBytes - headBuf.byteLength - tailBuf.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const headText = decoder.decode(headBuf);
  const tailText = decoder.decode(tailBuf);
  return `${headText}\n... [truncated ${droppedBytes} bytes] ...\n${tailText}`;
}

function killProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
  fallbackKill: (sig?: NodeJS.Signals) => void,
): void {
  if (process.platform !== "win32" && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process group may already have exited or not be a group leader; fall back.
    }
  }
  try {
    fallbackKill(signal);
  } catch {
    // Already exited.
  }
}

/** Default `Bun.spawn` runner with detached process-group kill, timeout, abort signal, and head+tail output cap. */
export const defaultSandboxSpawn: SandboxSpawnFn = async (
  argv,
  { cwd, env, timeoutMs, abortSignal, maxOutputBytes },
) => {
  if (abortSignal?.aborted) {
    return {
      exitCode: 130,
      stdout: "",
      stderr: "Aborted before execution",
      timedOut: false,
    };
  }

  const spawnOptions: Parameters<typeof Bun.spawn>[1] & { detached?: boolean } = {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    ...(process.platform !== "win32" ? { detached: true } : {}),
  };

  const proc = Bun.spawn(argv, spawnOptions);

  let timedOut = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  const terminateGroup = () => {
    killProcessGroup(proc.pid, "SIGTERM", (sig) => proc.kill(sig));
    if (!forceKillTimer) {
      forceKillTimer = setTimeout(() => {
        killProcessGroup(proc.pid, "SIGKILL", (sig) => proc.kill(sig));
      }, 250);
      forceKillTimer.unref?.();
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    terminateGroup();
  }, timeoutMs);

  const onAbort = () => {
    terminateGroup();
  };
  abortSignal?.addEventListener("abort", onAbort, { once: true });

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readStreamHeadTail(
        proc.stdout as ReadableStream<Uint8Array> | null,
        maxOutputBytes,
      ),
      readStreamHeadTail(
        proc.stderr as ReadableStream<Uint8Array> | null,
        maxOutputBytes,
      ),
      proc.exited,
    ]);

    return {
      exitCode,
      stdout,
      stderr,
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
    }
    abortSignal?.removeEventListener("abort", onAbort);
  }
};

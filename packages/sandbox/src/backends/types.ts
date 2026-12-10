export type SandboxBackendName = "seatbelt" | "bwrap" | "docker" | "microvm";

export interface SandboxExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  readOnlyPaths?: string[];
  readWritePaths?: string[];
  /** Network access is disabled by default (fail-closed). */
  allowNetwork?: boolean;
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
  isAvailable(): Promise<boolean>;
  exec(cmd: string, opts?: SandboxExecOptions): Promise<SandboxExecResult>;
}

/** Injectable spawn function used by CLI-backed sandboxes for testing and execution. */
export type SandboxSpawnFn = (
  argv: string[],
  opts: { cwd?: string; env: Record<string, string>; timeoutMs: number; abortSignal?: AbortSignal; maxOutputBytes: number },
) => Promise<Omit<SandboxExecResult, "backend">> | Omit<SandboxExecResult, "backend">;

const SAFE_BASE_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TERM"] as const;

const SECRET_ENV_KEY_PATTERN =
  /(secret|token|password|passwd|api_key|apikey|private_key|credential|auth|cookie|session|^aws_|^openai_|^anthropic_|^google_api|^gemini_)/i;

/**
 * Build a zero-secret child environment: only safe baseline keys are inherited
 * from `baseEnv`, and any secret-like keys are stripped from both `baseEnv` and `explicitEnv`.
 */
export function sanitizeSandboxEnv(
  explicitEnv: Record<string, string> = {},
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    TERM: "xterm-256color",
  };

  for (const key of SAFE_BASE_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0) {
      clean[key] = val;
    }
  }

  for (const [key, val] of Object.entries(explicitEnv)) {
    if (typeof val === "string" && !SECRET_ENV_KEY_PATTERN.test(key)) {
      clean[key] = val;
    }
  }

  return clean;
}

async function readStreamCapped(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  if (!stream) {
    return "";
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      if (total < maxBytes) {
        const remaining = maxBytes - total;
        chunks.push(value.length <= remaining ? value : value.subarray(0, remaining));
        total += Math.min(value.length, remaining);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Default `Bun.spawn` runner with timeout, abort signal, and output cap. */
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

  const proc = Bun.spawn(argv, {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);

  const onAbort = () => {
    proc.kill();
  };
  abortSignal?.addEventListener("abort", onAbort, { once: true });

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readStreamCapped(proc.stdout, maxOutputBytes),
      readStreamCapped(proc.stderr, maxOutputBytes),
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
    abortSignal?.removeEventListener("abort", onAbort);
  }
};

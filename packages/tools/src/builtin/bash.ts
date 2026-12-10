import { resolve } from "node:path";
import { z } from "zod";
import { readBoundedStream } from "../stream-utils";
import { defineTool } from "../tool";

const DEFAULT_BASH_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;

const ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TERM",
  "LANG",
  "USER",
  "LOGNAME",
  "SHELL",
  "TZ",
  "PWD",
  "COLORTERM",
]);

function buildSanitizedBashEnv(
  baseEnv?: Record<string, string>,
  inputEnv?: Record<string, string>,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    if (ALLOWED_ENV_KEYS.has(key) || key.startsWith("LC_")) {
      sanitized[key] = value;
    }
  }
  return {
    ...sanitized,
    ...baseEnv,
    ...inputEnv,
    HARNESS_TOOL_SUBPROCESS: "1",
  };
}

export const bashInputSchema = z.object({
  command: z.string().min(1),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().min(100).max(600_000).optional(),
  env: z.record(z.string()).optional(),
});

export interface BashExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

export type BashCommandRunner = (params: {
  command: string;
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
  abortSignal: AbortSignal;
}) => Promise<BashExecutionResult>;

export interface CreateBashToolOptions {
  defaultTimeoutMs?: number;
  maxOutputBytes?: number;
  runner?: BashCommandRunner;
  baseEnv?: Record<string, string>;
}

export function createBashTool(options?: CreateBashToolOptions) {
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS;
  const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  return defineTool({
    name: "bash",
    description:
      "Execute a shell command in the workspace directory with bounded output capture, timeout, and abort cancellation.",
    inputSchema: bashInputSchema,
    isReadOnly: false,
    isConcurrencySafe: false,
    permission: "ask",
    async execute(input, context): Promise<BashExecutionResult> {
      const cwd = input.cwd
        ? resolve(context.workspaceDir, input.cwd)
        : context.workspaceDir;
      const timeoutMs = input.timeoutMs ?? defaultTimeoutMs;

      if (context.abortSignal.aborted) {
        return {
          exitCode: -1,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: true,
          durationMs: 0,
        };
      }

      if (options?.runner) {
        return await options.runner({
          command: input.command,
          cwd,
          timeoutMs,
          env: input.env,
          abortSignal: context.abortSignal,
        });
      }

      const startedAt = Date.now();
      let timedOut = false;
      let aborted = false;

      const proc = Bun.spawn(["bash", "-c", input.command], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        env: buildSanitizedBashEnv(options?.baseEnv, input.env),
      });

      const onAbort = () => {
        aborted = true;
        proc.kill("SIGKILL");
      };
      context.abortSignal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL");
      }, timeoutMs);

      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          readBoundedStream(
            proc.stdout as ReadableStream<Uint8Array> | null,
            maxOutputBytes,
          ),
          readBoundedStream(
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
          aborted,
          durationMs: Date.now() - startedAt,
        };
      } finally {
        clearTimeout(timer);
        context.abortSignal.removeEventListener("abort", onAbort);
      }
    },
  });
}

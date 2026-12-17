import { access } from "node:fs/promises";
import { resolve } from "node:path";
import {
  classifyPath,
  sanitizeSandboxEnv,
  type PathGuardOptions,
  type SandboxBackend,
} from "@harness/sandbox";
import { z } from "zod";
import { interpretCommandExitCode } from "../process/command-semantics";
import {
  DEFAULT_YIELD_MS,
  ProcessManager,
} from "../process/process-manager";
import { defineTool } from "../tool";
import { assertPathAuthorized, type PathAccessAuthorizer } from "./read";

const DEFAULT_BASH_TIMEOUT_MS = 30_000;

export const bashInputSchema = z.object({
  command: z.string().min(1),
  description: z.string().max(240).optional(),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().min(100).max(600_000).optional(),
  yieldMs: z.number().int().min(0).max(600_000).optional(),
  background: z.boolean().optional(),
  tty: z.boolean().optional(),
  sandbox: z.enum(["default", "escalate"]).optional(),
  env: z.record(z.string()).optional(),
});

export interface BashExecutionResult {
  exitCode: number | null;
  ok?: boolean;
  stdout: string;
  stderr: string;
  output?: string;
  cwd?: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  semanticNote?: string;
  backgrounded?: boolean;
  taskId?: string;
  outputPath?: string;
  tail?: string;
}

export type BashCommandRunner = (params: {
  command: string;
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
  abortSignal: AbortSignal;
  sandbox?: "default" | "escalate";
}) => Promise<BashExecutionResult>;

export type BashFilesChangedHook = (params: {
  sessionId: string;
  turnId: string;
  workspaceDir: string;
  changedPaths: string[];
}) => Promise<void> | void;

export interface CreateBashToolOptions {
  defaultTimeoutMs?: number;
  defaultYieldMs?: number;
  maxOutputBytes?: number;
  runner?: BashCommandRunner;
  processManager?: ProcessManager;
  baseEnv?: Record<string, string>;
  /** Optional SandboxBackend used for foreground, background, and tty executions. */
  sandboxBackend?: SandboxBackend;
  /** When `true`, fail closed if no sandbox runner/backend is configured. */
  sandboxRequired?: boolean;
  /** Override whether the active sandbox supports `tty: true`. */
  sandboxSupportsTty?: boolean;
  pathGuardOptions?: PathGuardOptions;
  authorizePath?: PathAccessAuthorizer;
  /**
   * Optional hook invoked when `bash` finishes and modified/created files in a
   * git workspace are detected (powers lightweight `FileHistory` tracking).
   */
  onFilesChanged?: BashFilesChangedHook;
}

async function listGitDirtyPaths(workspaceDir: string): Promise<Set<string> | null> {
  try {
    await access(resolve(workspaceDir, ".git"));
  } catch {
    return null;
  }
  try {
    const proc = Bun.spawn(["git", "status", "--porcelain", "-uall"], {
      cwd: workspaceDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) return null;
    const paths = new Set<string>();
    for (const line of stdout.split("\n")) {
      if (line.length < 4) continue;
      let pathPart = line.slice(3).trim();
      const arrow = pathPart.indexOf(" -> ");
      if (arrow !== -1) {
        pathPart = pathPart.slice(arrow + 4).trim();
      }
      if (pathPart.startsWith('"') && pathPart.endsWith('"')) {
        pathPart = pathPart.slice(1, -1);
      }
      if (pathPart) {
        paths.add(resolve(workspaceDir, pathPart));
      }
    }
    return paths;
  } catch {
    return null;
  }
}

export function createBashTool(options?: CreateBashToolOptions) {
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS;
  const defaultYieldMs = options?.defaultYieldMs ?? DEFAULT_YIELD_MS;
  const processManager = options?.processManager ?? new ProcessManager();

  return defineTool({
    name: "bash",
    description:
      "Execute a shell command in the workspace directory with persistent session cwd, disk-backed output capture, live streaming, semantic exit codes, and adaptive backgrounding after yieldMs.",
    inputSchema: bashInputSchema,
    toolKind: "exec",
    isReadOnly: false,
    isConcurrencySafe: false,
    permission: "ask",
    async execute(input, context): Promise<BashExecutionResult> {
      const timeoutMs = input.timeoutMs ?? defaultTimeoutMs;
      const sessionBaseCwd =
        processManager.getSessionCwd(context.sessionId) ?? context.workspaceDir;
      const candidateCwd = input.cwd
        ? resolve(sessionBaseCwd, input.cwd)
        : sessionBaseCwd;

      const cwdCheck = classifyPath(
        candidateCwd,
        context.workspaceDir,
        options?.pathGuardOptions,
      );
      await assertPathAuthorized(
        cwdCheck,
        "write",
        context,
        options?.authorizePath,
      );
      const resolvedCwd = cwdCheck.resolvedPath;

      const sandboxActive =
        input.sandbox !== "escalate" &&
        (Boolean(options?.sandboxBackend) ||
          Boolean(options?.runner) ||
          options?.sandboxRequired === true);

      if (
        options?.sandboxRequired === true &&
        input.sandbox !== "escalate" &&
        !options?.runner &&
        !options?.sandboxBackend
      ) {
        throw new Error(
          "Sandboxing is required for bash execution but no SandboxBackend or runner is configured (fail-closed)",
        );
      }

      if (input.tty === true && sandboxActive) {
        const ttySupported =
          (options?.sandboxSupportsTty ?? options?.sandboxBackend?.supportsTty) ===
            true && typeof options?.sandboxBackend?.buildCommand === "function";
        if (!ttySupported) {
          throw new Error(
            "Interactive tty: true execution is not supported by the active sandbox backend (fail-closed)",
          );
        }
      }

      if (context.abortSignal.aborted) {
        return {
          exitCode: -1,
          ok: false,
          stdout: "",
          stderr: "",
          output: "",
          cwd: resolvedCwd,
          timedOut: false,
          aborted: true,
          durationMs: 0,
        };
      }

      const dirtyBefore = options?.onFilesChanged
        ? await listGitDirtyPaths(context.workspaceDir)
        : null;

      const notifyChangedFiles = async (): Promise<void> => {
        if (!options?.onFilesChanged || !dirtyBefore) return;
        const dirtyAfter = await listGitDirtyPaths(context.workspaceDir);
        if (!dirtyAfter) return;
        const newlyChanged: string[] = [];
        for (const p of dirtyAfter) {
          if (!dirtyBefore.has(p)) {
            newlyChanged.push(p);
          }
        }
        if (newlyChanged.length > 0) {
          try {
            await options.onFilesChanged({
              sessionId: context.sessionId,
              turnId: context.turnId,
              workspaceDir: context.workspaceDir,
              changedPaths: newlyChanged,
            });
          } catch {
            // Best-effort tracking only
          }
        }
      };

      const sanitizeEnvForRunner = (
        extraEnv?: Record<string, string>,
      ): Record<string, string> => {
        const withBase = options?.baseEnv
          ? sanitizeSandboxEnv(options.baseEnv, process.env, {
              preserveBaseEnv: true,
              stripExplicitPath: false,
            })
          : sanitizeSandboxEnv({}, process.env, { preserveBaseEnv: true });
        return sanitizeSandboxEnv(extraEnv ?? {}, withBase, {
          preserveBaseEnv: true,
          stripExplicitPath: sandboxActive,
        });
      };

      // Foreground custom runner path (e.g., SandboxBackend runner)
      if (options?.runner && !input.background && !input.tty) {
        const res = await options.runner({
          command: input.command,
          cwd: resolvedCwd,
          timeoutMs,
          env: sanitizeEnvForRunner(input.env),
          abortSignal: context.abortSignal,
          sandbox: input.sandbox,
        });
        await notifyChangedFiles();
        const semantic = interpretCommandExitCode(
          input.command,
          res.exitCode ?? -1,
        );
        return {
          ...res,
          ok: res.ok ?? (!res.timedOut && !res.aborted && semantic.ok),
          cwd: res.cwd ?? resolvedCwd,
          ...(semantic.semanticNote && !res.semanticNote
            ? { semanticNote: semantic.semanticNote }
            : {}),
        };
      }

      const effectiveYieldMs =
        input.background === true
          ? 0
          : input.yieldMs !== undefined
            ? input.yieldMs
            : defaultYieldMs;

      const managed = await processManager.runCommand({
        sessionId: context.sessionId,
        command: input.command,
        description: input.description,
        workspaceDir: context.workspaceDir,
        cwd: resolvedCwd,
        env: input.env,
        baseEnv: options?.baseEnv,
        timeoutMs: input.timeoutMs,
        yieldMs: effectiveYieldMs,
        background: input.background,
        tty: input.tty,
        abortSignal: context.abortSignal,
        sandboxBackend: options?.sandboxBackend,
        sandboxRequired: options?.sandboxRequired,
        sandboxSupportsTty: options?.sandboxSupportsTty,
        sandboxMode: input.sandbox,
        sandboxedAsyncRunner:
          options?.runner && input.sandbox !== "escalate"
            ? async (params) => {
                const res = await options.runner!({
                  command: params.command,
                  cwd: params.cwd,
                  timeoutMs: params.timeoutMs,
                  env: params.env,
                  abortSignal: params.abortSignal,
                  sandbox: params.sandbox,
                });
                return {
                  exitCode: res.exitCode ?? -1,
                  ok: res.ok,
                  stdout: res.stdout,
                  stderr: res.stderr,
                  timedOut: res.timedOut,
                  aborted: res.aborted,
                };
              }
            : undefined,
        onOutput: context.emit
          ? (chunk, stream) => {
              context.emit?.({
                type: "output",
                chunk,
                stream,
              });
            }
          : undefined,
      });

      if (!managed.backgrounded) {
        await notifyChangedFiles();
      }

      return {
        exitCode: managed.exitCode,
        ok: managed.ok,
        stdout: managed.stdout,
        stderr: managed.stderr,
        output: managed.output,
        cwd: managed.cwd,
        timedOut: managed.timedOut,
        aborted: managed.aborted,
        durationMs: managed.durationMs,
        ...(managed.semanticNote ? { semanticNote: managed.semanticNote } : {}),
        ...(managed.backgrounded ? { backgrounded: true } : {}),
        ...(managed.taskId ? { taskId: managed.taskId } : {}),
        ...(managed.outputPath ? { outputPath: managed.outputPath } : {}),
        ...(managed.tail !== undefined ? { tail: managed.tail } : {}),
      };
    },
  });
}

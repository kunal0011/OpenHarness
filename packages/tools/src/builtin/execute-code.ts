import { z } from "zod";
import {
  runCodeInChildProcess,
  type CodeRunResult,
  type CodeRunnerOptions,
} from "../code-runner";
import { defineTool, type ToolRegistry } from "../tool";

export const executeCodeInputSchema = z.object({
  code: z.string().min(1),
  allowedTools: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
});

export interface CreateExecuteCodeToolOptions {
  registry: ToolRegistry;
  allowedTools?: readonly string[];
  canInvokeTool?: CodeRunnerOptions["canInvokeTool"];
  timeoutMs?: number;
  maxOutputBytes?: number;
  sandboxRunner?: CodeRunnerOptions["sandboxRunner"];
}

function intersectAllowlists(
  base?: readonly string[],
  requested?: readonly string[],
): string[] | undefined {
  if (!base && !requested) {
    return undefined;
  }
  if (!base) {
    return [...requested!];
  }
  if (!requested) {
    return [...base];
  }
  const baseSet = new Set(base);
  return requested.filter((name) => baseSet.has(name));
}

export function createExecuteCodeTool(options: CreateExecuteCodeToolOptions) {
  return defineTool({
    name: "execute_code",
    description:
      "Execute a TypeScript/JavaScript program in an isolated Bun child process that can chain allowed tools via `tools.<name>(args)` or `callTool(name, args)` over a Unix domain socket RPC bridge.",
    inputSchema: executeCodeInputSchema,
    isReadOnly: false,
    isConcurrencySafe: false,
    permission: "ask",
    async execute(input, context): Promise<CodeRunResult> {
      const allowedTools = intersectAllowlists(
        options.allowedTools,
        input.allowedTools,
      );

      return await runCodeInChildProcess(input.code, context, {
        registry: options.registry,
        allowedTools,
        canInvokeTool: options.canInvokeTool,
        timeoutMs: input.timeoutMs ?? options.timeoutMs,
        maxOutputBytes: options.maxOutputBytes,
        sandboxRunner: options.sandboxRunner,
      });
    },
  });
}

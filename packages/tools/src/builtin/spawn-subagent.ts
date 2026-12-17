import { z } from "zod";
import type { ToolContext } from "@harness/core";
import { defineTool } from "../tool";

export const spawnSubagentInputSchema = z.object({
  role: z.string().min(1).max(80),
  prompt: z.string().min(1),
  maxSteps: z.number().int().min(1).max(40).optional(),
  /** Workspace isolation strategy: `"worktree"` creates an isolated git worktree; `"inherit"` shares parent workspace. */
  isolation: z.enum(["inherit", "worktree"]).optional(),
  /** When true, returns `{ taskId, childSessionId, status: "running" }` immediately and delivers `<task-notification>` on completion. */
  run_in_background: z.boolean().optional(),
  /** Optional `.agent.md` persona name (defaults to `role` lookup in `AgentRegistry`). */
  agent: z.string().min(1).max(80).optional(),
  /** When true, forks parent conversation via `CacheSafeParams` for KV-cache sharing. */
  fork: z.boolean().optional(),
});

export type SpawnSubagentRunner = (input: {
  role: string;
  prompt: string;
  maxSteps?: number;
  isolation?: "inherit" | "worktree";
  run_in_background?: boolean;
  agent?: string;
  fork?: boolean;
  context: ToolContext;
}) => Promise<{
  taskId: string;
  childSessionId: string;
  status: string;
  ok: boolean;
  summary: string;
  text: string;
  worktreePath?: string;
  branchName?: string;
  backgrounded?: boolean;
}>;

/**
 * Exposes `SubagentOrchestrator` as a first-class runtime tool so the primary
 * agent can delegate scoped research or subtask execution to child sessions,
 * optionally isolated in a git worktree or running in the background.
 */
export function createSpawnSubagentTool(runner: SpawnSubagentRunner) {
  return defineTool({
    name: "spawn_subagent",
    description:
      "Delegate an independent subtask to a scoped subagent session with a dedicated role/persona, optional git worktree isolation, or async background execution.",
    inputSchema: spawnSubagentInputSchema,
    toolKind: "agent",
    isReadOnly: false,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context) {
      return runner({
        role: input.role,
        prompt: input.prompt,
        maxSteps: input.maxSteps,
        isolation: input.isolation,
        run_in_background: input.run_in_background,
        agent: input.agent,
        fork: input.fork,
        context,
      });
    },
  });
}

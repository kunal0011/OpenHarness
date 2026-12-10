import { z } from "zod";
import type { ToolContext } from "@harness/core";
import { defineTool } from "../tool";

export const spawnSubagentInputSchema = z.object({
  role: z.string().min(1).max(80),
  prompt: z.string().min(1),
  maxSteps: z.number().int().min(1).max(40).optional(),
});

export type SpawnSubagentRunner = (input: {
  role: string;
  prompt: string;
  maxSteps?: number;
  context: ToolContext;
}) => Promise<{
  taskId: string;
  childSessionId: string;
  status: string;
  ok: boolean;
  summary: string;
  text: string;
}>;

/**
 * Exposes `SubagentOrchestrator` as a first-class runtime tool so the primary
 * agent can delegate scoped research or subtask execution to child sessions.
 */
export function createSpawnSubagentTool(runner: SpawnSubagentRunner) {
  return defineTool({
    name: "spawn_subagent",
    description:
      "Delegate an independent subtask to a scoped subagent session with a dedicated role and prompt, returning its summary and final response.",
    inputSchema: spawnSubagentInputSchema,
    isReadOnly: false,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context) {
      return runner({
        role: input.role,
        prompt: input.prompt,
        maxSteps: input.maxSteps,
        context,
      });
    },
  });
}

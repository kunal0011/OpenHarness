import { z } from "zod";
import { defineTool } from "../tool";

const planStepSchema = z.object({
  title: z.string().min(1).max(200),
  status: z.enum(["pending", "in_progress", "done", "skipped", "failed"]),
});

export const updatePlanInputSchema = z.object({
  steps: z.array(planStepSchema).min(1).max(12),
});

export interface UpdatePlanOutput {
  ok: true;
  stepCount: number;
  steps: Array<{
    title: string;
    status: "pending" | "in_progress" | "done" | "skipped" | "failed";
  }>;
}

/**
 * Publishes structured task/plan progress updates (`plan.updated` event) so
 * desktop, CLI, and web channels can render a live pinned checklist.
 */
export function createUpdatePlanTool() {
  return defineTool({
    name: "update_plan",
    description:
      "Update the visible multi-step execution plan for the current turn. Always keep at most one step `in_progress` and mark completed steps `done`.",
    inputSchema: updatePlanInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<UpdatePlanOutput> {
      context.emit?.({
        type: "plan.updated",
        sessionId: context.sessionId,
        turnId: context.turnId,
        steps: input.steps,
        timestamp: Date.now(),
      });

      return {
        ok: true,
        stepCount: input.steps.length,
        steps: input.steps,
      };
    },
  });
}

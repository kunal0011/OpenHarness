import { z } from "zod";
import type { ProcessManager } from "../process/process-manager";
import { defineTool, type AnyTool } from "../tool";

export const taskOutputInputSchema = z.object({
  taskId: z.string().min(1),
  sinceOffset: z.number().int().min(0).optional(),
  maxBytes: z.number().int().min(256).max(262_144).optional(),
  block: z.boolean().optional(),
  timeoutMs: z.number().int().min(50).max(60_000).optional(),
});

export const taskInputInputSchema = z.object({
  taskId: z.string().min(1),
  chars: z.string().min(1),
});

export const taskStopInputSchema = z.object({
  taskId: z.string().min(1),
});

export const taskListInputSchema = z.object({
  sessionId: z.string().optional(),
});

/**
 * Reads incremental output from a background task's disk-backed `OutputStore`,
 * optionally waiting up to `timeoutMs` for new bytes when `block: true`.
 */
export function createTaskOutputTool(processManager: ProcessManager) {
  return defineTool({
    name: "task_output",
    description:
      "Read incremental stdout/stderr output from a running or completed background task by taskId, with optional byte offset pagination and blocking wait.",
    inputSchema: taskOutputInputSchema,
    toolKind: "read",
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context) {
      return processManager.readTaskOutput(input.taskId, {
        sinceOffset: input.sinceOffset,
        maxBytes: input.maxBytes,
        block: input.block,
        timeoutMs: input.timeoutMs,
        sessionId: context.sessionId,
      });
    },
  });
}

/**
 * Sends characters or control sequences (e.g., `y\n`, `\x03`) to an active
 * `tty: true` background task. Strictly gated with `permission: "ask"`.
 */
export function createTaskInputTool(processManager: ProcessManager) {
  return defineTool({
    name: "task_input",
    description:
      "Send interactive stdin characters or control sequences (e.g., 'y\\n' or '\\x03') to an active background task started with tty: true.",
    inputSchema: taskInputInputSchema,
    toolKind: "exec",
    isReadOnly: false,
    isConcurrencySafe: false,
    permission: "ask",
    async execute(input, context) {
      return processManager.sendInput(input.taskId, input.chars, {
        sessionId: context.sessionId,
      });
    },
  });
}

/**
 * Terminates a running background task's entire process group (`kill(-pgid)`)
 * and marks it `"killed"` in `TaskRegistry`.
 */
export function createTaskStopTool(processManager: ProcessManager) {
  return defineTool({
    name: "task_stop",
    description:
      "Stop a running background task by terminating its entire process group cleanly (SIGTERM -> SIGKILL) and updating TaskRegistry status to 'killed'.",
    inputSchema: taskStopInputSchema,
    toolKind: "exec",
    isReadOnly: false,
    isConcurrencySafe: false,
    permission: "ask",
    async execute(input, context) {
      return processManager.stopTask(input.taskId, {
        sessionId: context.sessionId,
      });
    },
  });
}

/**
 * Lists active and recent background tasks (`bash`, `subagent`, `cron`, `dream`).
 */
export function createTaskListTool(processManager: ProcessManager) {
  return defineTool({
    name: "task_list",
    description:
      "List active and recent background tasks (bash, subagent, cron, dream) for the current or specified session.",
    inputSchema: taskListInputSchema,
    toolKind: "read",
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context) {
      if (input.sessionId !== undefined && input.sessionId !== context.sessionId) {
        throw new Error(
          `Access denied: cannot list tasks for session "${input.sessionId}" from session "${context.sessionId}"`,
        );
      }
      const sessionId = context.sessionId;
      const tasks = await processManager.listTasks(sessionId);
      return {
        sessionId,
        count: tasks.length,
        tasks,
      };
    },
  });
}

/** Convenience factory instantiating all 4 background task management tools. */
export function createTaskTools(processManager: ProcessManager): AnyTool[] {
  return [
    createTaskOutputTool(processManager),
    createTaskInputTool(processManager),
    createTaskStopTool(processManager),
    createTaskListTool(processManager),
  ];
}

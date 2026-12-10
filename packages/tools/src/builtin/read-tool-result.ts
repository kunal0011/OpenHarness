import { z } from "zod";
import type { ResultOffloader, ToolResultSlice } from "../result-offloader";
import { defineTool } from "../tool";

export const readToolResultInputSchema = z
  .object({
    toolCallId: z.string().min(1).optional(),
    filePath: z.string().min(1).optional(),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(1_048_576).optional(),
  })
  .refine(
    (val) => val.toolCallId !== undefined || val.filePath !== undefined,
    { message: "Either toolCallId or filePath must be provided" },
  );

export function createReadToolResultTool(resultOffloader: ResultOffloader) {
  return defineTool({
    name: "read_tool_result",
    description:
      "Read a bounded UTF-8 byte-range slice `[offset, offset + limit)` from an offloaded tool result file.",
    inputSchema: readToolResultInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<ToolResultSlice> {
      if (context.abortSignal.aborted) {
        throw new Error("read_tool_result aborted");
      }
      return await resultOffloader.readSlice({
        toolCallId: input.toolCallId,
        filePath: input.filePath,
        offset: input.offset,
        limit: input.limit,
      });
    },
  });
}

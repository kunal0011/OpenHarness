import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { StaleFileError, type FileTime } from "../file-time";
import { defineTool } from "../tool";

export const writeInputSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  createDirectories: z.boolean().optional(),
});

export interface WriteToolOutput {
  path: string;
  bytesWritten: number;
  created: boolean;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return false;
    }
    throw err;
  }
}

export function createWriteTool(fileTime: FileTime) {
  return defineTool({
    name: "write",
    description:
      "Write content to a file. Creates new files (and parent directories by default); existing files must be read first and pass FileTime freshness verification.",
    inputSchema: writeInputSchema,
    isReadOnly: false,
    isConcurrencySafe: false,
    permission: "ask",
    async execute(input, context): Promise<WriteToolOutput> {
      if (context.abortSignal.aborted) {
        throw new Error("write aborted");
      }

      const filePath = resolve(context.workspaceDir, input.path);
      const existedBefore = await fileExists(filePath);
      const allowUnread = !existedBefore;

      return await fileTime.assertAndLock(
        filePath,
        async (record) => {
          const existsNow = await fileExists(filePath);
          if (existsNow && !record) {
            throw new StaleFileError({
              filePath,
              reason: "unread",
              message: `Cannot overwrite existing file "${filePath}" before reading it`,
            });
          }

          if (input.createDirectories !== false) {
            await mkdir(dirname(filePath), { recursive: true });
          }

          await writeFile(filePath, input.content, "utf8");
          return {
            path: filePath,
            bytesWritten: Buffer.byteLength(input.content, "utf8"),
            created: !existsNow,
          };
        },
        { allowUnread },
      );
    },
  });
}

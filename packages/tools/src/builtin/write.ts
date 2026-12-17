import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { DiffHunk } from "@harness/core";
import { classifyPath, type PathGuardOptions } from "@harness/sandbox";
import { z } from "zod";
import { computeUnifiedDiff } from "../diff-utils";
import { StaleFileError, type FileTime } from "../file-time";
import { defineTool } from "../tool";
import {
  countDiffChanges,
  type PostEditDiagnosticsHook,
  type PostEditDiagnosticsResult,
  type PreEditBackupHook,
} from "./edit";
import {
  assertNotSymlinkTarget,
  assertPathAuthorized,
  invokeBeforeWriteHooks,
  type AcquireFileLockHook,
  type BeforeWriteFileHook,
  type PathAccessAuthorizer,
} from "./read";

export const writeInputSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  createDirectories: z.boolean().optional(),
});

export interface WriteToolOutput {
  path: string;
  bytesWritten: number;
  created: boolean;
  unifiedDiff: string;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  diagnostics?: PostEditDiagnosticsResult["diagnostics"];
  diagnosticsXml?: string;
}

export interface WriteToolOptions {
  pathGuardOptions?: PathGuardOptions;
  authorizePath?: PathAccessAuthorizer;
  /** Pre-edit backup hook (e.g. `FileHistory.recordBeforeEdit`). */
  onBeforeEdit?: PreEditBackupHook;
  /** Post-edit compiler/LSP diagnostics hook (bounded timeout, non-blocking on error). */
  onAfterEdit?: PostEditDiagnosticsHook;
  /** Optional write-guard / file-lock hook invoked before mutating files. */
  onBeforeWriteFile?: BeforeWriteFileHook;
  /** Optional file-lock acquisition hook invoked before mutating files. */
  acquireFileLock?: AcquireFileLockHook;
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

export function createWriteTool(
  fileTime: FileTime,
  options?: WriteToolOptions,
) {
  return defineTool({
    name: "write",
    description:
      "Write content to a file. Creates new files (and parent directories by default); existing files must be read first and pass FileTime freshness verification.",
    inputSchema: writeInputSchema,
    toolKind: "edit",
    isReadOnly: false,
    isConcurrencySafe: false,
    permission: "ask",
    async execute(input, context): Promise<WriteToolOutput> {
      if (context.abortSignal.aborted) {
        throw new Error("write aborted");
      }

      const pathCheck = classifyPath(
        input.path,
        context.workspaceDir,
        options?.pathGuardOptions,
      );
      await assertPathAuthorized(
        pathCheck,
        "write",
        context,
        options?.authorizePath,
      );

      const filePath = pathCheck.resolvedPath;
      await assertNotSymlinkTarget(filePath, pathCheck, "write");

      const existedBefore = await fileExists(filePath);
      const allowUnread = !existedBefore;

      return await fileTime.assertAndLock(
        filePath,
        async (record) => {
          await assertNotSymlinkTarget(filePath, pathCheck, "write");
          const releaseLock = await invokeBeforeWriteHooks(
            filePath,
            context,
            options,
          );
          try {
            const existsNow = await fileExists(filePath);
            if (existsNow && !record) {
              throw new StaleFileError({
                filePath,
                reason: "unread",
                message: `Cannot overwrite existing file "${filePath}" before reading it`,
              });
            }

            const before = existsNow ? await readFile(filePath, "utf8") : "";
            const { unifiedDiff, hunks } = computeUnifiedDiff(
              filePath,
              before,
              input.content,
            );
            const { additions, deletions } = countDiffChanges(hunks);

            if (options?.onBeforeEdit) {
              await options.onBeforeEdit({
                sessionId: context.sessionId,
                turnId: context.turnId,
                filePath,
              });
            }

            if (input.createDirectories !== false) {
              await mkdir(dirname(filePath), { recursive: true });
            }

            await assertNotSymlinkTarget(filePath, pathCheck, "write");
            await writeFile(filePath, input.content, "utf8");

            context.emit?.({
              type: "diff.proposed",
              sessionId: context.sessionId,
              turnId: context.turnId,
              toolCallId: context.toolCallId,
              path: filePath,
              before,
              after: input.content,
              unifiedDiff,
              hunks,
              additions,
              deletions,
              timestamp: Date.now(),
            });

            let postDiag: PostEditDiagnosticsResult | null | undefined;
            if (options?.onAfterEdit) {
              try {
                postDiag = await options.onAfterEdit({
                  workspaceDir: context.workspaceDir,
                  filePath,
                  content: input.content,
                });
              } catch {
                // Never fail a completed write due to LSP errors
              }
            }

            return {
              path: filePath,
              bytesWritten: Buffer.byteLength(input.content, "utf8"),
              created: !existsNow,
              unifiedDiff,
              hunks,
              additions,
              deletions,
              ...(postDiag && postDiag.diagnostics.length > 0
                ? {
                    diagnostics: postDiag.diagnostics,
                    ...(postDiag.xmlBlock ? { diagnosticsXml: postDiag.xmlBlock } : {}),
                  }
                : {}),
            };
          } finally {
            await releaseLock();
          }
        },
        { allowUnread, sessionId: context.sessionId },
      );
    },
  });
}

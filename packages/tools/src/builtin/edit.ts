import { readFile, writeFile } from "node:fs/promises";
import type { DiffHunk } from "@harness/core";
import { classifyPath, type PathGuardOptions } from "@harness/sandbox";
import { z } from "zod";
import { computeUnifiedDiff } from "../diff-utils";
import type { FileTime } from "../file-time";
import { defineTool } from "../tool";
import {
  assertNotSymlinkTarget,
  assertPathAuthorized,
  invokeBeforeWriteHooks,
  type AcquireFileLockHook,
  type BeforeWriteFileHook,
  type PathAccessAuthorizer,
} from "./read";

export const editInputSchema = z.object({
  path: z.string().min(1),
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
});

export interface PostEditDiagnosticsResult {
  diagnostics: Array<{
    file: string;
    line: number;
    character: number;
    severity?: string;
    message: string;
  }>;
  xmlBlock?: string;
}

export type PreEditBackupHook = (params: {
  sessionId: string;
  turnId: string;
  filePath: string;
}) => Promise<void> | void;

export type PostEditDiagnosticsHook = (params: {
  workspaceDir: string;
  filePath: string;
  content: string;
}) => Promise<PostEditDiagnosticsResult | null | undefined> | PostEditDiagnosticsResult | null | undefined;

export interface EditToolOptions {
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

export interface EditToolOutput {
  path: string;
  replacements: number;
  matchStrategy: "exact" | "trimmed_lines" | "whitespace_collapsed";
  unifiedDiff: string;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  diagnostics?: PostEditDiagnosticsResult["diagnostics"];
  diagnosticsXml?: string;
}

export function countDiffChanges(hunks: readonly DiffHunk[]): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) {
        additions += 1;
      } else if (line.startsWith("-")) {
        deletions += 1;
      }
    }
  }
  return { additions, deletions };
}

function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function restoreEol(text: string, useCrlf: boolean): string {
  return useCrlf ? text.replace(/\n/g, "\r\n") : text;
}

function applyFuzzyLineReplacement(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): {
  updated: string;
  replacements: number;
  matchStrategy: "exact" | "trimmed_lines" | "whitespace_collapsed";
} {
  const useCrlf = content.includes("\r\n");
  const normContent = normalizeEol(content);
  const normOld = normalizeEol(oldText);
  const normNew = normalizeEol(newText);

  // 1. Exact substring match
  if (normContent.includes(normOld)) {
    const parts = normContent.split(normOld);
    const occurrences = parts.length - 1;
    if (occurrences > 1 && !replaceAll) {
      throw new Error(
        `oldText matched ${occurrences} locations in file. Provide more surrounding context or set replaceAll: true.`,
      );
    }
    const updated = replaceAll
      ? parts.join(normNew)
      : normContent.replace(normOld, normNew);
    return {
      updated: restoreEol(updated, useCrlf),
      replacements: replaceAll ? occurrences : 1,
      matchStrategy: "exact",
    };
  }

  // 2. Line-trimmed match (tolerant of indentation drift)
  const contentLines = normContent.split("\n");
  const oldLines = normOld.split("\n");
  const trimmedOld = oldLines.map((l) => l.trim());
  const matchStarts: number[] = [];

  if (trimmedOld.length > 0 && trimmedOld.some((l) => l.length > 0)) {
    for (let i = 0; i <= contentLines.length - trimmedOld.length; i += 1) {
      let ok = true;
      for (let j = 0; j < trimmedOld.length; j += 1) {
        if (contentLines[i + j]!.trim() !== trimmedOld[j]!) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matchStarts.push(i);
      }
    }
  }

  if (matchStarts.length > 0) {
    if (matchStarts.length > 1 && !replaceAll) {
      throw new Error(
        `Fuzzy trimmed-line match found ${matchStarts.length} locations. Provide more context or set replaceAll: true.`,
      );
    }
    const newLines = normNew.split("\n");
    const nextLines = [...contentLines];
    const indicesToApply = replaceAll
      ? [...matchStarts].reverse()
      : [matchStarts[0]!];
    for (const startIdx of indicesToApply) {
      nextLines.splice(startIdx, oldLines.length, ...newLines);
    }
    return {
      updated: restoreEol(nextLines.join("\n"), useCrlf),
      replacements: indicesToApply.length,
      matchStrategy: "trimmed_lines",
    };
  }

  // 3. Collapsed-whitespace line match (tolerant of minor spacing differences)
  const collapse = (s: string) => s.trim().replace(/\s+/g, " ");
  const collapsedOld = oldLines.map(collapse);
  const collapsedStarts: number[] = [];

  if (collapsedOld.length > 0 && collapsedOld.some((l) => l.length > 0)) {
    for (let i = 0; i <= contentLines.length - collapsedOld.length; i += 1) {
      let ok = true;
      for (let j = 0; j < collapsedOld.length; j += 1) {
        if (collapse(contentLines[i + j]!) !== collapsedOld[j]!) {
          ok = false;
          break;
        }
      }
      if (ok) {
        collapsedStarts.push(i);
      }
    }
  }

  if (collapsedStarts.length > 0) {
    if (collapsedStarts.length > 1 && !replaceAll) {
      throw new Error(
        `Fuzzy whitespace match found ${collapsedStarts.length} locations. Provide more context or set replaceAll: true.`,
      );
    }
    const newLines = normNew.split("\n");
    const nextLines = [...contentLines];
    const indicesToApply = replaceAll
      ? [...collapsedStarts].reverse()
      : [collapsedStarts[0]!];
    for (const startIdx of indicesToApply) {
      nextLines.splice(startIdx, oldLines.length, ...newLines);
    }
    return {
      updated: restoreEol(nextLines.join("\n"), useCrlf),
      replacements: indicesToApply.length,
      matchStrategy: "whitespace_collapsed",
    };
  }

  throw new Error(
    `Could not find matching text in file. Re-read the file and provide an exact snippet for oldText.`,
  );
}

/**
 * Simple string-replace `edit` tool with exact -> trimmed-line -> collapsed-whitespace
 * fallback matching, PathGuard protection, FileTime freshness locking, pre-edit
 * `FileHistory` backup hook, and optional post-edit LSP diagnostics feedback.
 */
export function createEditTool(
  fileTime: FileTime,
  options?: EditToolOptions,
) {
  return defineTool({
    name: "edit",
    description:
      "Replace a snippet of text (`oldText` -> `newText`) in an existing file. Must read the file first. Supports exact matching with safe whitespace/indentation fallback.",
    inputSchema: editInputSchema,
    toolKind: "edit",
    isReadOnly: false,
    isConcurrencySafe: false,
    permission: "ask",
    async execute(input, context): Promise<EditToolOutput> {
      if (context.abortSignal.aborted) {
        throw new Error("edit aborted");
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

      return await fileTime.assertAndLock(
        filePath,
        async () => {
          await assertNotSymlinkTarget(filePath, pathCheck, "write");
          const releaseLock = await invokeBeforeWriteHooks(
            filePath,
            context,
            options,
          );
          try {
            const before = await readFile(filePath, "utf8");
            const { updated, replacements, matchStrategy } =
              applyFuzzyLineReplacement(
                before,
                input.oldText,
                input.newText,
                input.replaceAll ?? false,
              );

            if (options?.onBeforeEdit) {
              await options.onBeforeEdit({
                sessionId: context.sessionId,
                turnId: context.turnId,
                filePath,
              });
            }

            const { unifiedDiff, hunks } = computeUnifiedDiff(
              filePath,
              before,
              updated,
            );
            const { additions, deletions } = countDiffChanges(hunks);

            await assertNotSymlinkTarget(filePath, pathCheck, "write");
            await writeFile(filePath, updated, "utf8");

            context.emit?.({
              type: "diff.proposed",
              sessionId: context.sessionId,
              turnId: context.turnId,
              toolCallId: context.toolCallId,
              path: filePath,
              before,
              after: updated,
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
                  content: updated,
                });
              } catch {
                // Never fail a completed file edit due to LSP errors
              }
            }

            return {
              path: filePath,
              replacements,
              matchStrategy,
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
        { sessionId: context.sessionId },
      );
    },
  });
}

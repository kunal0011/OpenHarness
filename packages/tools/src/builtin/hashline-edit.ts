import { readFile, writeFile } from "node:fs/promises";
import type { DiffHunk } from "@harness/core";
import { classifyPath, type PathGuardOptions } from "@harness/sandbox";
import { z } from "zod";
import { computeUnifiedDiff } from "../diff-utils";
import { computeFileHash, type FileTime } from "../file-time";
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
import {
  HashlineMismatchError,
  computeLineHash,
  formatHashline,
  joinPreservingNewline,
  parseHashlineAnchor,
  splitPreservingNewline,
} from "./hashline";

const editOperationSchema = z.object({
  anchor: z.string().min(1).optional(),
  endAnchor: z.string().min(1).optional(),
  line: z.number().int().min(1).optional(),
  hash: z.string().min(4).optional(),
  endLine: z.number().int().min(1).optional(),
  endHash: z.string().min(4).optional(),
  operation: z
    .enum(["replace", "insert_before", "insert_after", "delete"])
    .optional(),
  newContent: z.string().optional(),
});

export const hashlineEditInputSchema = z.object({
  path: z.string().min(1),
  edits: z.array(editOperationSchema).min(1),
});

export interface HashlineEditOutput {
  path: string;
  editsApplied: number;
  totalLines: number;
  fileHash: string;
  preview: string;
  unifiedDiff: string;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  diagnostics?: PostEditDiagnosticsResult["diagnostics"];
  diagnosticsXml?: string;
}

export interface HashlineEditToolOptions {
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

interface ResolvedEdit {
  startLine: number;
  startHash: string;
  endLine: number;
  endHash: string;
  operation: "replace" | "insert_before" | "insert_after" | "delete";
  replacementLines: string[];
}

function resolveEditSpec(
  raw: z.infer<typeof editOperationSchema>,
): ResolvedEdit {
  const operation = raw.operation ?? "replace";
  if (operation !== "delete" && raw.newContent === undefined) {
    throw new Error(
      `hashline_edit operation "${operation}" requires newContent`,
    );
  }

  let startLine: number;
  let startHash: string;
  if (raw.anchor !== undefined) {
    const parsed = parseHashlineAnchor(raw.anchor);
    startLine = parsed.line;
    startHash = parsed.hash;
  } else if (raw.line !== undefined && raw.hash !== undefined) {
    startLine = raw.line;
    startHash = raw.hash.toLowerCase();
  } else {
    throw new Error(
      "Each edit must provide either `anchor` (e.g. 'L3:a1b2') or both `line` and `hash`",
    );
  }

  let endLine = startLine;
  let endHash = startHash;
  if (raw.endAnchor !== undefined) {
    const parsedEnd = parseHashlineAnchor(raw.endAnchor);
    endLine = parsedEnd.line;
    endHash = parsedEnd.hash;
  } else if (raw.endLine !== undefined || raw.endHash !== undefined) {
    if (raw.endLine === undefined || raw.endHash === undefined) {
      throw new Error("Both `endLine` and `endHash` must be provided together");
    }
    endLine = raw.endLine;
    endHash = raw.endHash.toLowerCase();
  }

  if (endLine < startLine) {
    throw new Error(
      `Invalid edit range: endLine (${endLine}) < startLine (${startLine})`,
    );
  }
  if (
    (operation === "insert_before" || operation === "insert_after") &&
    endLine !== startLine
  ) {
    throw new Error(
      `Operation "${operation}" targets a single anchor line, not a range`,
    );
  }

  const replacementLines =
    operation === "delete"
      ? []
      : (raw.newContent ?? "").replace(/\r\n/g, "\n").split("\n");

  return {
    startLine,
    startHash,
    endLine,
    endHash,
    operation,
    replacementLines,
  };
}

function hashesMatch(expected: string, actual: string): boolean {
  const normExpected = expected.toLowerCase();
  const normActual = actual.toLowerCase();
  return normActual === normExpected || normActual.startsWith(normExpected);
}

function assertNoOverlappingEdits(sortedAscending: readonly ResolvedEdit[]): void {
  for (let i = 1; i < sortedAscending.length; i += 1) {
    const prev = sortedAscending[i - 1]!;
    const curr = sortedAscending[i]!;
    if (curr.startLine <= prev.endLine) {
      if (
        curr.startLine === prev.startLine &&
        ((prev.operation === "insert_before" && curr.operation === "insert_after") ||
          (prev.operation === "insert_after" && curr.operation === "insert_before"))
      ) {
        continue;
      }
      throw new Error(
        `Overlapping hashline_edit targets around lines ${prev.startLine}-${prev.endLine} and ${curr.startLine}-${curr.endLine}`,
      );
    }
  }
}

export function createHashlineEditTool(
  fileTime: FileTime,
  options?: HashlineEditToolOptions,
) {
  return defineTool({
    name: "hashline_edit",
    description:
      "Apply hash-anchored line edits (`L<line>:<hash4>`) to a previously read file, guarded by FileTime staleness verification and per-file locking.",
    inputSchema: hashlineEditInputSchema,
    toolKind: "edit",
    isReadOnly: false,
    isConcurrencySafe: false,
    permission: "ask",
    async execute(input, context): Promise<HashlineEditOutput> {
      if (context.abortSignal.aborted) {
        throw new Error("hashline_edit aborted");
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
      const resolvedEdits = input.edits.map(resolveEditSpec);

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
            const rawText = await readFile(filePath, "utf8");
            const { lines, eol, hadTrailingNewline } =
              splitPreservingNewline(rawText);

            for (const edit of resolvedEdits) {
              if (edit.startLine > lines.length) {
                throw new HashlineMismatchError({
                  filePath,
                  line: edit.startLine,
                  expectedHash: edit.startHash,
                  message: `Line ${edit.startLine} is out of range (file has ${lines.length} lines)`,
                });
              }

              const startText = lines[edit.startLine - 1]!;
              const actualStartHash = computeLineHash(startText);
              if (!hashesMatch(edit.startHash, actualStartHash)) {
                throw new HashlineMismatchError({
                  filePath,
                  line: edit.startLine,
                  expectedHash: edit.startHash,
                  actualHash: actualStartHash,
                  message: `Hash mismatch at line ${edit.startLine} of "${filePath}": expected ${edit.startHash}, got ${actualStartHash} ("${startText}")`,
                });
              }

              if (edit.endLine !== edit.startLine) {
                if (edit.endLine > lines.length) {
                  throw new HashlineMismatchError({
                    filePath,
                    line: edit.endLine,
                    expectedHash: edit.endHash,
                    message: `End line ${edit.endLine} is out of range (file has ${lines.length} lines)`,
                  });
                }
                const endText = lines[edit.endLine - 1]!;
                const actualEndHash = computeLineHash(endText);
                if (!hashesMatch(edit.endHash, actualEndHash)) {
                  throw new HashlineMismatchError({
                    filePath,
                    line: edit.endLine,
                    expectedHash: edit.endHash,
                    actualHash: actualEndHash,
                    message: `Hash mismatch at end line ${edit.endLine} of "${filePath}": expected ${edit.endHash}, got ${actualEndHash} ("${endText}")`,
                  });
                }
              }
            }

            const opOrder = (op: ResolvedEdit["operation"]): number => {
              if (op === "insert_before") return 0;
              if (op === "replace" || op === "delete") return 1;
              return 2;
            };

            const sortedAsc = [...resolvedEdits].sort((a, b) => {
              if (a.startLine !== b.startLine) {
                return a.startLine - b.startLine;
              }
              return opOrder(a.operation) - opOrder(b.operation);
            });
            assertNoOverlappingEdits(sortedAsc);

            const nextLines = [...lines];
            // Apply bottom-up so earlier line indices remain stable.
            for (let i = sortedAsc.length - 1; i >= 0; i -= 1) {
              const edit = sortedAsc[i]!;
              const startIdx = edit.startLine - 1;
              const span = edit.endLine - edit.startLine + 1;

              if (edit.operation === "replace") {
                nextLines.splice(startIdx, span, ...edit.replacementLines);
              } else if (edit.operation === "delete") {
                nextLines.splice(startIdx, span);
              } else if (edit.operation === "insert_before") {
                nextLines.splice(startIdx, 0, ...edit.replacementLines);
              } else if (edit.operation === "insert_after") {
                nextLines.splice(startIdx + 1, 0, ...edit.replacementLines);
              }
            }

            const updatedText = joinPreservingNewline(
              nextLines,
              eol,
              hadTrailingNewline,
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
              rawText,
              updatedText,
            );
            const { additions, deletions } = countDiffChanges(hunks);
            await assertNotSymlinkTarget(filePath, pathCheck, "write");
            await writeFile(filePath, updatedText, "utf8");

            context.emit?.({
              type: "diff.proposed",
              sessionId: context.sessionId,
              turnId: context.turnId,
              toolCallId: context.toolCallId,
              path: filePath,
              before: rawText,
              after: updatedText,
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
                  content: updatedText,
                });
              } catch {
                // Never fail a completed hashline edit due to LSP errors
              }
            }

            const fileHash = computeFileHash(updatedText);
            const preview = nextLines
              .slice(0, 40)
              .map((lineText, idx) => formatHashline(idx + 1, lineText, true))
              .join("\n");

            return {
              path: filePath,
              editsApplied: resolvedEdits.length,
              totalLines: nextLines.length,
              fileHash,
              preview,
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

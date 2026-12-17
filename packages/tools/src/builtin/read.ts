import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { PermissionDecision, ToolContext } from "@harness/core";
import {
  PathGuardError,
  classifyPath,
  type PathAction,
  type PathCheckResult,
  type PathGuardOptions,
} from "@harness/sandbox";
import { z } from "zod";
import { computeFileHash, type FileTime } from "../file-time";
import { defineTool } from "../tool";
import {
  computeLineHash,
  formatHashline,
  splitPreservingNewline,
} from "./hashline";

const DEFAULT_READ_LINE_LIMIT = 2_000;

export const readInputSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(10_000).optional(),
  includeHashes: z.boolean().optional(),
});

export interface ReadLineEntry {
  line: number;
  hash: string;
  text: string;
}

export interface ReadToolOutput {
  path: string;
  totalLines: number;
  offset: number;
  limit: number;
  truncated: boolean;
  fileHash: string;
  mtimeMs: number;
  content: string;
  lines: ReadLineEntry[];
}

export type PathAccessAuthorizer = (
  check: PathCheckResult,
  action: PathAction,
  context: ToolContext,
) => Promise<boolean | PermissionDecision> | boolean | PermissionDecision;

export type BeforeWriteFileHook = (
  filePath: string,
  sessionId: string,
) =>
  | Promise<void | boolean | { release?: () => Promise<void> | void }>
  | void
  | boolean
  | { release?: () => Promise<void> | void };

export type AcquireFileLockHook = (
  filePath: string,
  holderId: string,
) =>
  | Promise<
      | (() => Promise<void> | void)
      | { release?: () => Promise<void> | void }
      | void
    >
  | (() => Promise<void> | void)
  | { release?: () => Promise<void> | void }
  | void;

export interface ToolContextWithFileHooks extends ToolContext {
  approvedPaths?: ReadonlySet<string>;
  onBeforeWriteFile?: BeforeWriteFileHook;
  acquireFileLock?: AcquireFileLockHook;
}

export interface ReadToolOptions {
  pathGuardOptions?: PathGuardOptions;
  authorizePath?: PathAccessAuthorizer;
}

/** Shared fail-closed path authorization helper for all workspace FS/search/exec tools. */
export async function assertPathAuthorized(
  check: PathCheckResult,
  action: PathAction,
  context: ToolContext,
  authorizePath?: PathAccessAuthorizer,
): Promise<void> {
  if (check.zone === "workspace") {
    return;
  }
  const approvedPaths = (context as ToolContextWithFileHooks).approvedPaths;
  if (approvedPaths?.has(check.resolvedPath)) {
    return;
  }
  if (authorizePath) {
    const res = await authorizePath(check, action, context);
    if (res === true || res === "allow") {
      return;
    }
  }
  throw new PathGuardError(check, action);
}

/** Verify that a resolved target path was not swapped with a symlink after `classifyPath` (TOCTOU guard). */
export async function assertNotSymlinkTarget(
  resolvedPath: string,
  check: PathCheckResult,
  action: PathAction,
): Promise<void> {
  try {
    const st = await lstat(resolvedPath);
    if (st.isSymbolicLink()) {
      throw new PathGuardError(
        check,
        action,
        `Refusing ${action} on symlink target "${resolvedPath}" (TOCTOU guard)`,
      );
    }
    const real = await realpath(resolvedPath);
    if (real !== resolvedPath) {
      throw new PathGuardError(
        check,
        action,
        `Refusing ${action}: canonical path changed from "${resolvedPath}" to "${real}"`,
      );
    }
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      // For new files, verify parent directory if it exists wasn't swapped to a symlink
      const parent = dirname(resolvedPath);
      try {
        const parentReal = await realpath(parent);
        if (parentReal !== parent) {
          throw new PathGuardError(
            check,
            action,
            `Refusing ${action}: parent directory symlink changed at "${parent}"`,
          );
        }
      } catch (parentErr) {
        if (parentErr instanceof PathGuardError) {
          throw parentErr;
        }
      }
      return;
    }
    throw err;
  }
}

/** Invoke `onBeforeWriteFile` / `acquireFileLock` hooks from `ToolContext` or tool options, returning a release callback. */
export async function invokeBeforeWriteHooks(
  filePath: string,
  context: ToolContext,
  options?: {
    onBeforeWriteFile?: BeforeWriteFileHook;
    acquireFileLock?: AcquireFileLockHook;
  },
): Promise<() => Promise<void>> {
  const ctxWithHooks = context as ToolContextWithFileHooks;
  const releasers: Array<() => Promise<void> | void> = [];

  const beforeHook = options?.onBeforeWriteFile ?? ctxWithHooks.onBeforeWriteFile;
  if (beforeHook) {
    const res = await beforeHook(filePath, context.sessionId);
    if (res === false) {
      throw new Error(
        `Write blocked by onBeforeWriteFile hook for "${filePath}"`,
      );
    }
    if (res && typeof res === "object" && typeof res.release === "function") {
      releasers.push(() => res.release!());
    }
  }

  const lockHook = options?.acquireFileLock ?? ctxWithHooks.acquireFileLock;
  if (lockHook) {
    const lockHandle = await lockHook(filePath, context.sessionId);
    if (typeof lockHandle === "function") {
      releasers.push(lockHandle);
    } else if (
      lockHandle &&
      typeof lockHandle === "object" &&
      typeof lockHandle.release === "function"
    ) {
      releasers.push(() => lockHandle.release!());
    }
  }

  return async () => {
    for (let i = releasers.length - 1; i >= 0; i -= 1) {
      try {
        await releasers[i]!();
      } catch {
        // Best-effort lock release
      }
    }
  };
}

export function createReadTool(fileTime: FileTime, options?: ReadToolOptions) {
  return defineTool({
    name: "read",
    description:
      "Read a text file with line numbers and 4-char content hashes (`L<line>:<hash4>| <text>`) for anchored edits, recording FileTime staleness state.",
    inputSchema: readInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<ReadToolOutput> {
      if (context.abortSignal.aborted) {
        throw new Error("read aborted");
      }

      const pathCheck = classifyPath(
        input.path,
        context.workspaceDir,
        options?.pathGuardOptions,
      );
      await assertPathAuthorized(
        pathCheck,
        "read",
        context,
        options?.authorizePath,
      );

      const filePath = pathCheck.resolvedPath;
      await assertNotSymlinkTarget(filePath, pathCheck, "read");

      const [fileStat, rawBytes] = await Promise.all([
        stat(filePath),
        readFile(filePath),
      ]);

      const fileHash = computeFileHash(rawBytes);
      fileTime.recordRead(
        filePath,
        fileStat.mtimeMs,
        fileHash,
        context.sessionId,
      );

      const text = rawBytes.toString("utf8");
      const { lines: allLines } = splitPreservingNewline(text);
      const totalLines = allLines.length;

      const offset = input.offset ?? 1;
      const limit = input.limit ?? DEFAULT_READ_LINE_LIMIT;
      const includeHashes = input.includeHashes ?? true;

      const startIndex = Math.min(offset - 1, totalLines);
      const endIndex = Math.min(startIndex + limit, totalLines);
      const slice = allLines.slice(startIndex, endIndex);

      const lineEntries: ReadLineEntry[] = slice.map((lineText, idx) => ({
        line: startIndex + idx + 1,
        hash: computeLineHash(lineText),
        text: lineText,
      }));

      const content = lineEntries
        .map((entry) => formatHashline(entry.line, entry.text, includeHashes))
        .join("\n");

      return {
        path: filePath,
        totalLines,
        offset,
        limit: lineEntries.length,
        truncated: endIndex < totalLines,
        fileHash,
        mtimeMs: fileStat.mtimeMs,
        content,
        lines: lineEntries,
      };
    },
  });
}

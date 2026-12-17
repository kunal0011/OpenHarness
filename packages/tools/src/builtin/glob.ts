import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ToolContext } from "@harness/core";
import {
  classifyPath,
  type PathGuardOptions,
} from "@harness/sandbox";
import { shouldIgnoreDefaultDir } from "../stream-utils";
import { defineTool } from "../tool";
import { assertPathAuthorized, type PathAccessAuthorizer } from "./read";

const DEFAULT_GLOB_MAX_RESULTS = 1_000;
const MAX_MTIME_STAT_ITEMS = 2_000;
const MAX_FALLBACK_SCAN_ITEMS = 20_000;
const STAT_BATCH_CONCURRENCY = 64;

import { z } from "zod";

export const globInputSchema = z.object({
  pattern: z.string().min(1),
  cwd: z.string().optional(),
  dot: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(10_000).optional(),
  limit: z.number().int().min(1).max(10_000).optional(),
  offset: z.number().int().min(0).optional(),
  includeIgnored: z.boolean().optional(),
});

export interface GlobToolOutput {
  cwd: string;
  pattern: string;
  files: string[];
  count: number;
  truncated: boolean;
  totalMatched?: number;
  offset?: number;
  engine?: "rg" | "fallback";
}

export interface CreateGlobToolOptions {
  /** Override `rg` binary path (`null` forces bounded pure-JS fallback). */
  rgPath?: string | null;
  pathGuardOptions?: PathGuardOptions;
  authorizePath?: PathAccessAuthorizer;
}

async function loadSimpleGitignoreMatchers(rootDir: string): Promise<RegExp[]> {
  const gitignorePath = join(rootDir, ".gitignore");
  try {
    const raw = await readFile(gitignorePath, "utf8");
    const matchers: RegExp[] = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("!")) {
        continue;
      }
      const isDirOnly = line.endsWith("/");
      const stripped = line.replace(/^\/+/, "").replace(/\/+$/, "");
      if (!stripped) {
        continue;
      }
      const escaped = stripped
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "___GLOBSTAR___")
        .replace(/\*/g, "[^/]*")
        .replace(/___GLOBSTAR___/g, ".*");
      const anchored = line.startsWith("/");
      const prefix = anchored ? "^" : "(^|/)";
      const suffix = isDirOnly ? "(/|$)" : "(/|$)";
      matchers.push(new RegExp(`${prefix}${escaped}${suffix}`));
    }
    return matchers;
  } catch {
    return [];
  }
}

function isIgnoredByMatchers(relPath: string, matchers: readonly RegExp[]): boolean {
  if (matchers.length === 0) {
    return false;
  }
  const posix = relPath.replace(/\\/g, "/");
  return matchers.some((re) => re.test(posix));
}

async function runRgFiles(params: {
  rgBin: string;
  cwd: string;
  pattern: string;
  dot: boolean;
  includeIgnored: boolean;
  abortSignal: AbortSignal;
}): Promise<string[] | null> {
  // Note: Do NOT pass a positive `--glob` to `rg --files` because ripgrep gives
  // positive `--glob` flags higher precedence than `.gitignore`. Instead let `rg --files`
  // perform fast `.gitignore`-compliant traversal and filter matches with `Bun.Glob`.
  const args: string[] = [params.rgBin, "--files", "--color=never"];
  if (params.includeIgnored) {
    args.push("--no-ignore");
  } else {
    args.push("--no-require-git");
  }
  if (params.dot) {
    args.push("--hidden");
  }
  if (!params.pattern.includes(".git")) {
    args.push("--glob", "!.git/**");
  }

  const proc = Bun.spawn(args, {
    cwd: params.cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const onAbort = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already exited
    }
  };
  params.abortSignal.addEventListener("abort", onAbort, { once: true });

  try {
    const [stdoutText, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (params.abortSignal.aborted) {
      throw new Error("glob aborted");
    }
    // rg --files exits 0 when files found, 1 when no files matched; >=2 indicates an error.
    if (exitCode !== 0 && exitCode !== 1) {
      return null;
    }
    if (!stdoutText.trim()) {
      return [];
    }
    const matcher = new Bun.Glob(params.pattern);
    return stdoutText
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^\.\//, ""))
      .filter((line) => line.length > 0 && matcher.match(line));
  } finally {
    params.abortSignal.removeEventListener("abort", onAbort);
  }
}

async function sortFilesByMtimeDesc(
  cwd: string,
  files: string[],
): Promise<string[]> {
  if (files.length <= 1 || files.length > MAX_MTIME_STAT_ITEMS) {
    return [...files].sort((a, b) => a.localeCompare(b));
  }
  const withMtime: Array<{ rel: string; mtimeMs: number }> = new Array(
    files.length,
  );
  for (let i = 0; i < files.length; i += STAT_BATCH_CONCURRENCY) {
    const batch = files.slice(i, i + STAT_BATCH_CONCURRENCY);
    const stats = await Promise.all(
      batch.map(async (rel) => {
        try {
          const st = await stat(resolve(cwd, rel));
          return { rel, mtimeMs: st.mtimeMs };
        } catch {
          return { rel, mtimeMs: 0 };
        }
      }),
    );
    for (let j = 0; j < stats.length; j += 1) {
      withMtime[i + j] = stats[j]!;
    }
  }
  withMtime.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs;
    }
    return a.rel.localeCompare(b.rel);
  });
  return withMtime.map((item) => item.rel);
}

export function createGlobTool(options?: CreateGlobToolOptions) {
  return defineTool({
    name: "glob",
    description:
      "Find files matching a glob pattern inside the workspace directory using ripgrep (`rg --files`) honoring `.gitignore` and PathGuard boundaries.",
    inputSchema: globInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<GlobToolOutput> {
      if (context.abortSignal.aborted) {
        throw new Error("glob aborted");
      }

      const cwd = input.cwd
        ? resolve(context.workspaceDir, input.cwd)
        : context.workspaceDir;

      const rootCheck = classifyPath(
        cwd,
        context.workspaceDir,
        options?.pathGuardOptions,
      );
      await assertPathAuthorized(
        rootCheck,
        "search",
        context,
        options?.authorizePath,
      );

      const limit = input.limit ?? input.maxResults ?? DEFAULT_GLOB_MAX_RESULTS;
      const offset = input.offset ?? 0;
      const dot = input.dot ?? false;
      const includeIgnored = input.includeIgnored ?? false;
      const collectCap = Math.max(MAX_FALLBACK_SCAN_ITEMS, offset + limit);

      const rgBin =
        options?.rgPath !== undefined ? options.rgPath : Bun.which("rg");

      let engine: "rg" | "fallback" = "fallback";
      let collected: string[] = [];

      const isSafeWorkspaceEntry = (relPath: string): boolean => {
        const abs = resolve(cwd, relPath);
        const check = classifyPath(
          abs,
          context.workspaceDir,
          options?.pathGuardOptions,
        );
        return check.zone === "workspace";
      };

      if (rgBin) {
        const rgFiles = await runRgFiles({
          rgBin,
          cwd,
          pattern: input.pattern,
          dot,
          includeIgnored,
          abortSignal: context.abortSignal,
        });
        if (rgFiles !== null) {
          engine = "rg";
          for (const match of rgFiles) {
            if (collected.length >= collectCap) {
              break;
            }
            if (shouldIgnoreDefaultDir(match, input.pattern)) {
              continue;
            }
            if (!isSafeWorkspaceEntry(match)) {
              continue;
            }
            collected.push(match);
          }
        }
      }

      if (engine === "fallback") {
        const ignoreMatchers = includeIgnored
          ? []
          : await loadSimpleGitignoreMatchers(cwd);
        const glob = new Bun.Glob(input.pattern);
        let scanned = 0;
        for await (const match of glob.scan({
          cwd,
          dot,
          onlyFiles: true,
        })) {
          if (context.abortSignal.aborted) {
            throw new Error("glob aborted");
          }
          scanned += 1;
          if (scanned > MAX_FALLBACK_SCAN_ITEMS || collected.length >= collectCap) {
            break;
          }
          if (shouldIgnoreDefaultDir(match, input.pattern)) {
            continue;
          }
          if (isIgnoredByMatchers(match, ignoreMatchers)) {
            continue;
          }
          if (!isSafeWorkspaceEntry(match)) {
            continue;
          }
          collected.push(match);
        }
      }

      let isDirectoryFallback = false;
      if (collected.length === 0) {
        const ignoreMatchers = includeIgnored
          ? []
          : await loadSimpleGitignoreMatchers(cwd);
        const glob = new Bun.Glob(input.pattern);
        let dirScanned = 0;
        for await (const match of glob.scan({
          cwd,
          dot,
          onlyFiles: false,
        })) {
          if (context.abortSignal.aborted) {
            throw new Error("glob aborted");
          }
          dirScanned += 1;
          if (
            dirScanned > MAX_FALLBACK_SCAN_ITEMS ||
            collected.length >= Math.max(limit + offset, 1_000)
          ) {
            break;
          }
          if (shouldIgnoreDefaultDir(match, input.pattern)) {
            continue;
          }
          if (isIgnoredByMatchers(match, ignoreMatchers)) {
            continue;
          }
          if (!isSafeWorkspaceEntry(match)) {
            continue;
          }
          try {
            if ((await stat(resolve(cwd, match))).isDirectory()) {
              collected.push(`${match.replace(/\/+$/, "")}/`);
              isDirectoryFallback = true;
            }
          } catch {
            // Skip unreadable entry
          }
        }
      }

      const sorted = isDirectoryFallback
        ? [...collected].sort((a, b) => a.localeCompare(b))
        : await sortFilesByMtimeDesc(cwd, collected);

      const totalMatched = sorted.length;
      const files = sorted.slice(offset, offset + limit);
      const truncated = offset + files.length < totalMatched;

      return {
        cwd,
        pattern: input.pattern,
        files,
        count: files.length,
        truncated,
        totalMatched,
        offset,
        engine,
      };
    },
  });
}

import { statSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { shouldIgnoreDefaultDir } from "../stream-utils";
import { defineTool } from "../tool";

const DEFAULT_GLOB_MAX_RESULTS = 1_000;

export const globInputSchema = z.object({
  pattern: z.string().min(1),
  cwd: z.string().optional(),
  dot: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(10_000).optional(),
});

export interface GlobToolOutput {
  cwd: string;
  pattern: string;
  files: string[];
  count: number;
  truncated: boolean;
}

export function createGlobTool() {
  return defineTool({
    name: "glob",
    description:
      "Find files matching a glob pattern inside the workspace directory.",
    inputSchema: globInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<GlobToolOutput> {
      const cwd = input.cwd
        ? resolve(context.workspaceDir, input.cwd)
        : context.workspaceDir;
      const maxResults = input.maxResults ?? DEFAULT_GLOB_MAX_RESULTS;
      const glob = new Bun.Glob(input.pattern);

      const collected: string[] = [];
      for await (const match of glob.scan({
        cwd,
        dot: input.dot ?? false,
        onlyFiles: true,
      })) {
        if (context.abortSignal.aborted) {
          throw new Error("glob aborted");
        }
        if (shouldIgnoreDefaultDir(match, input.pattern)) {
          continue;
        }
        collected.push(match);
      }

      if (collected.length === 0) {
        for await (const match of glob.scan({
          cwd,
          dot: input.dot ?? false,
          onlyFiles: false,
        })) {
          if (context.abortSignal.aborted) {
            throw new Error("glob aborted");
          }
          if (shouldIgnoreDefaultDir(match, input.pattern)) {
            continue;
          }
          try {
            if (statSync(resolve(cwd, match)).isDirectory()) {
              collected.push(`${match.replace(/\/+$/, "")}/`);
            }
          } catch {
            // Skip unreadable entry
          }
        }
      }

      collected.sort((a, b) => a.localeCompare(b));
      const truncated = collected.length > maxResults;
      const files = truncated ? collected.slice(0, maxResults) : collected;

      return {
        cwd,
        pattern: input.pattern,
        files,
        count: files.length,
        truncated,
      };
    },
  });
}

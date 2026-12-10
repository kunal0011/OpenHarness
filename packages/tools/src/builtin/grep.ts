import { readFile, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { z } from "zod";
import { shouldIgnoreDefaultDir } from "../stream-utils";
import { defineTool } from "../tool";

const DEFAULT_GREP_MAX_RESULTS = 200;

export const grepInputSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
  glob: z.string().optional(),
  caseSensitive: z.boolean().optional(),
  literal: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(5_000).optional(),
});

export interface GrepMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export interface GrepToolOutput {
  matches: GrepMatch[];
  count: number;
  truncated: boolean;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8_192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

export function createGrepTool() {
  return defineTool({
    name: "grep",
    description:
      "Search text files in the workspace for a regex or literal pattern and return matching lines with file path, line, and column.",
    inputSchema: grepInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<GrepToolOutput> {
      const targetRoot = input.path
        ? resolve(context.workspaceDir, input.path)
        : context.workspaceDir;
      const maxResults = input.maxResults ?? DEFAULT_GREP_MAX_RESULTS;
      const caseSensitive = input.caseSensitive ?? true;
      const flags = caseSensitive ? "" : "i";
      const source = input.literal
        ? escapeRegExp(input.pattern)
        : input.pattern;
      const regex = new RegExp(source, flags);

      const targetStat = await stat(targetRoot);
      const fileEntries: Array<{ absPath: string; displayPath: string }> = [];

      if (targetStat.isFile()) {
        fileEntries.push({
          absPath: targetRoot,
          displayPath: relative(context.workspaceDir, targetRoot) || targetRoot,
        });
      } else {
        const globPattern = input.glob ?? "**/*";
        const scanner = new Bun.Glob(globPattern);
        for await (const rel of scanner.scan({
          cwd: targetRoot,
          dot: false,
          onlyFiles: true,
        })) {
          if (context.abortSignal.aborted) {
            throw new Error("grep aborted");
          }
          if (shouldIgnoreDefaultDir(rel, globPattern)) {
            continue;
          }
          const absPath = join(targetRoot, rel);
          fileEntries.push({
            absPath,
            displayPath: relative(context.workspaceDir, absPath),
          });
        }
        fileEntries.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
      }

      const matches: GrepMatch[] = [];
      let truncated = false;

      for (const entry of fileEntries) {
        if (context.abortSignal.aborted) {
          throw new Error("grep aborted");
        }
        const raw = await readFile(entry.absPath);
        if (isBinaryBuffer(raw)) {
          continue;
        }
        const lines = raw.toString("utf8").split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx += 1) {
          const lineText = lines[idx]!;
          const m = regex.exec(lineText);
          if (m) {
            matches.push({
              path: entry.displayPath,
              line: idx + 1,
              column: m.index + 1,
              text: lineText,
            });
            if (matches.length >= maxResults) {
              truncated = true;
              break;
            }
          }
        }
        if (truncated) {
          break;
        }
      }

      return {
        matches,
        count: matches.length,
        truncated,
      };
    },
  });
}

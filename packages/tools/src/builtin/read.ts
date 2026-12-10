import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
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

export function createReadTool(fileTime: FileTime) {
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

      const filePath = resolve(context.workspaceDir, input.path);
      const [fileStat, rawBytes] = await Promise.all([
        stat(filePath),
        readFile(filePath),
      ]);

      const fileHash = computeFileHash(rawBytes);
      fileTime.recordRead(filePath, fileStat.mtimeMs, fileHash);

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

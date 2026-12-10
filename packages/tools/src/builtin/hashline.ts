import { createHash } from "node:crypto";

export interface SplitLinesResult {
  lines: string[];
  eol: "\n" | "\r\n";
  hadTrailingNewline: boolean;
}

/** Error thrown when a `hashline_edit` anchor does not match the current line content. */
export class HashlineMismatchError extends Error {
  readonly filePath: string;
  readonly line: number;
  readonly expectedHash: string;
  readonly actualHash?: string;

  constructor(options: {
    filePath: string;
    line: number;
    expectedHash: string;
    actualHash?: string;
    message: string;
  }) {
    super(options.message);
    this.name = "HashlineMismatchError";
    this.filePath = options.filePath;
    this.line = options.line;
    this.expectedHash = options.expectedHash;
    this.actualHash = options.actualHash;
  }
}

/** Compute the 4-character SHA-256 hex anchor hash for a single line's content. */
export function computeLineHash(line: string): string {
  return createHash("sha256").update(line, "utf8").digest("hex").slice(0, 4);
}

/** Format a 1-based line with its `L<line>:<hash4>| <content>` anchor. */
export function formatHashline(
  lineNumber: number,
  lineText: string,
  includeHash = true,
): string {
  if (!includeHash) {
    return `${lineNumber}| ${lineText}`;
  }
  return `L${lineNumber}:${computeLineHash(lineText)}| ${lineText}`;
}

/** Parse `"L12:a3f9"` or `"12:a3f9"` into `{ line, hash }`. */
export function parseHashlineAnchor(anchor: string): {
  line: number;
  hash: string;
} {
  const match = /^L?(\d+):([0-9a-fA-F]{4,64})$/.exec(anchor.trim());
  if (!match) {
    throw new Error(
      `Invalid hashline anchor "${anchor}"; expected format "L<line>:<hash4>"`,
    );
  }
  const line = Number(match[1]);
  if (!Number.isInteger(line) || line < 1) {
    throw new Error(`Invalid line number in anchor "${anchor}"`);
  }
  return { line, hash: match[2]!.toLowerCase() };
}

/** Split file text into logical lines while preserving EOL style and trailing newline state. */
export function splitPreservingNewline(text: string): SplitLinesResult {
  const eol: "\n" | "\r\n" = text.includes("\r\n") ? "\r\n" : "\n";
  if (text.length === 0) {
    return { lines: [], eol, hadTrailingNewline: false };
  }

  const hadTrailingNewline = text.endsWith("\n");
  const normalized = text.replace(/\r\n/g, "\n");
  const body = hadTrailingNewline ? normalized.slice(0, -1) : normalized;
  const lines = body.length === 0 && hadTrailingNewline ? [""] : body.split("\n");

  return { lines, eol, hadTrailingNewline };
}

/** Reassemble logical lines using the original EOL style and trailing newline state. */
export function joinPreservingNewline(
  lines: readonly string[],
  eol: "\n" | "\r\n",
  hadTrailingNewline: boolean,
): string {
  if (lines.length === 0) {
    return "";
  }
  const joined = lines.join(eol);
  return hadTrailingNewline ? `${joined}${eol}` : joined;
}

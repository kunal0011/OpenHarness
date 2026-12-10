import type { DiffHunk } from "@harness/core";

const NO_NEWLINE_MARKER = "\\ No newline at end of file";
const MAX_DP_CELLS = 4_000_000;

type EditOp =
  | {
      type: "equal";
      oldIdx: number;
      newIdx: number;
      oldBefore: number;
      newBefore: number;
      raw: string;
    }
  | {
      type: "delete";
      oldIdx: number;
      oldBefore: number;
      newBefore: number;
      raw: string;
    }
  | {
      type: "insert";
      newIdx: number;
      oldBefore: number;
      newBefore: number;
      raw: string;
    };

type RawStep =
  | { type: "equal"; aOffset: number; bOffset: number; raw: string }
  | { type: "delete"; aOffset: number; raw: string }
  | { type: "insert"; bOffset: number; raw: string };

/** Split text into raw lines preserving each line's trailing LF (if present). */
function splitRawLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
}

/** Compute minimal LCS edit steps between two line arrays. */
function computeLineEditOps(
  beforeLines: readonly string[],
  afterLines: readonly string[],
): EditOp[] {
  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] ===
      afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMid = beforeLines.slice(prefix, beforeLines.length - suffix);
  const bMid = afterLines.slice(prefix, afterLines.length - suffix);
  const m = aMid.length;
  const n = bMid.length;

  const midSteps: RawStep[] = [];

  if (m === 0) {
    for (let j = 0; j < n; j += 1) {
      midSteps.push({ type: "insert", bOffset: j, raw: bMid[j]! });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i += 1) {
      midSteps.push({ type: "delete", aOffset: i, raw: aMid[i]! });
    }
  } else if (m * n <= MAX_DP_CELLS) {
    const cols = n + 1;
    const dp = new Uint32Array((m + 1) * cols);

    for (let i = 1; i <= m; i += 1) {
      const aLine = aMid[i - 1]!;
      const rowOffset = i * cols;
      const prevRowOffset = (i - 1) * cols;
      for (let j = 1; j <= n; j += 1) {
        if (aLine === bMid[j - 1]) {
          dp[rowOffset + j] = dp[prevRowOffset + j - 1]! + 1;
        } else {
          const up = dp[prevRowOffset + j]!;
          const left = dp[rowOffset + j - 1]!;
          dp[rowOffset + j] = up >= left ? up : left;
        }
      }
    }

    let i = m;
    let j = n;
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && aMid[i - 1] === bMid[j - 1]) {
        midSteps.push({
          type: "equal",
          aOffset: i - 1,
          bOffset: j - 1,
          raw: aMid[i - 1]!,
        });
        i -= 1;
        j -= 1;
      } else if (
        j > 0 &&
        (i === 0 || dp[i * cols + (j - 1)]! >= dp[(i - 1) * cols + j]!)
      ) {
        // Emit inserts last in reverse order so deletions precede insertions forward.
        midSteps.push({ type: "insert", bOffset: j - 1, raw: bMid[j - 1]! });
        j -= 1;
      } else {
        midSteps.push({ type: "delete", aOffset: i - 1, raw: aMid[i - 1]! });
        i -= 1;
      }
    }
    midSteps.reverse();
  } else {
    for (let i = 0; i < m; i += 1) {
      midSteps.push({ type: "delete", aOffset: i, raw: aMid[i]! });
    }
    for (let j = 0; j < n; j += 1) {
      midSteps.push({ type: "insert", bOffset: j, raw: bMid[j]! });
    }
  }

  const ops: EditOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({
      type: "equal",
      oldIdx: i,
      newIdx: i,
      oldBefore: i,
      newBefore: i,
      raw: beforeLines[i]!,
    });
  }

  let oldCursor = prefix;
  let newCursor = prefix;
  for (const step of midSteps) {
    if (step.type === "equal") {
      ops.push({
        type: "equal",
        oldIdx: oldCursor,
        newIdx: newCursor,
        oldBefore: oldCursor,
        newBefore: newCursor,
        raw: step.raw,
      });
      oldCursor += 1;
      newCursor += 1;
    } else if (step.type === "delete") {
      ops.push({
        type: "delete",
        oldIdx: oldCursor,
        oldBefore: oldCursor,
        newBefore: newCursor,
        raw: step.raw,
      });
      oldCursor += 1;
    } else {
      ops.push({
        type: "insert",
        newIdx: newCursor,
        oldBefore: oldCursor,
        newBefore: newCursor,
        raw: step.raw,
      });
      newCursor += 1;
    }
  }

  for (let s = 0; s < suffix; s += 1) {
    ops.push({
      type: "equal",
      oldIdx: oldCursor,
      newIdx: newCursor,
      oldBefore: oldCursor,
      newBefore: newCursor,
      raw: beforeLines[oldCursor]!,
    });
    oldCursor += 1;
    newCursor += 1;
  }

  return ops;
}

function appendFormattedDiffLine(
  target: string[],
  prefix: " " | "-" | "+",
  raw: string,
): void {
  if (raw.endsWith("\n")) {
    target.push(`${prefix}${raw.slice(0, -1)}`);
  } else {
    target.push(`${prefix}${raw}`);
    target.push(NO_NEWLINE_MARKER);
  }
}

/**
 * Compute a standard unified diff and structured `DiffHunk[]` entries between
 * `before` and `after` using a pure-TypeScript LCS line diff.
 */
export function computeUnifiedDiff(
  path: string,
  before: string,
  after: string,
  contextLines = 3,
): { unifiedDiff: string; hunks: DiffHunk[] } {
  if (before === after) {
    return { unifiedDiff: "", hunks: [] };
  }

  const beforeLines = splitRawLines(before);
  const afterLines = splitRawLines(after);
  const ops = computeLineEditOps(beforeLines, afterLines);

  const ctx = Math.max(0, Math.floor(contextLines));
  const hunkRanges: Array<{ start: number; end: number }> = [];

  let i = 0;
  while (i < ops.length) {
    if (ops[i]!.type === "equal") {
      i += 1;
      continue;
    }
    const clusterStart = i;
    while (i < ops.length && ops[i]!.type !== "equal") {
      i += 1;
    }
    const clusterEnd = i - 1;
    const expandedStart = Math.max(0, clusterStart - ctx);
    const expandedEnd = Math.min(ops.length - 1, clusterEnd + ctx);

    const prev = hunkRanges[hunkRanges.length - 1];
    if (prev && expandedStart <= prev.end + 1) {
      prev.end = expandedEnd;
    } else {
      hunkRanges.push({ start: expandedStart, end: expandedEnd });
    }
  }

  if (hunkRanges.length === 0) {
    return { unifiedDiff: "", hunks: [] };
  }

  const hunks: DiffHunk[] = hunkRanges.map((range, index) => {
    const slice = ops.slice(range.start, range.end + 1);
    let oldLines = 0;
    let newLines = 0;
    let firstOldIdx: number | null = null;
    let firstNewIdx: number | null = null;
    const lines: string[] = [];

    for (const op of slice) {
      if (op.type === "equal") {
        if (firstOldIdx === null) firstOldIdx = op.oldIdx;
        if (firstNewIdx === null) firstNewIdx = op.newIdx;
        oldLines += 1;
        newLines += 1;
        appendFormattedDiffLine(lines, " ", op.raw);
      } else if (op.type === "delete") {
        if (firstOldIdx === null) firstOldIdx = op.oldIdx;
        oldLines += 1;
        appendFormattedDiffLine(lines, "-", op.raw);
      } else {
        if (firstNewIdx === null) firstNewIdx = op.newIdx;
        newLines += 1;
        appendFormattedDiffLine(lines, "+", op.raw);
      }
    }

    const firstOp = slice[0]!;
    const oldStart =
      oldLines > 0 && firstOldIdx !== null ? firstOldIdx + 1 : firstOp.oldBefore;
    const newStart =
      newLines > 0 && firstNewIdx !== null ? firstNewIdx + 1 : firstOp.newBefore;
    const header = `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`;

    return {
      id: `hunk-${index + 1}`,
      oldStart,
      oldLines,
      newStart,
      newLines,
      header,
      lines,
      status: "pending",
    };
  });

  const unifiedLines = [
    `--- a/${path}`,
    `+++ b/${path}`,
    ...hunks.flatMap((h) => [h.header, ...h.lines]),
  ];

  return {
    unifiedDiff: `${unifiedLines.join("\n")}\n`,
    hunks,
  };
}

/**
 * Reconstruct file contents from `before` and `hunks`, applying every hunk
 * whose status is not `"rejected"` (`"accepted"` or `"pending"`) and leaving
 * rejected hunk line ranges reverted to `before`.
 */
export function applyHunkResolutions(
  before: string,
  hunks: readonly DiffHunk[],
): string {
  if (hunks.length === 0) {
    return before;
  }

  const beforeLines = splitRawLines(before);
  const sortedHunks = [...hunks].sort((a, b) => {
    if (a.oldStart !== b.oldStart) {
      return a.oldStart - b.oldStart;
    }
    return a.oldLines - b.oldLines;
  });

  const output: string[] = [];
  let cursor = 0;

  for (const hunk of sortedHunks) {
    if (hunk.status === "rejected") {
      continue;
    }

    const rawStartIdx = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1;
    const startIdx = Math.max(cursor, Math.min(beforeLines.length, rawStartIdx));
    const endIdx = Math.max(
      startIdx,
      Math.min(beforeLines.length, startIdx + hunk.oldLines),
    );

    for (let k = cursor; k < startIdx; k += 1) {
      output.push(beforeLines[k]!);
    }

    for (let i = 0; i < hunk.lines.length; i += 1) {
      const line = hunk.lines[i]!;
      if (line === NO_NEWLINE_MARKER || line.startsWith("-")) {
        continue;
      }
      if (line.startsWith("+") || line.startsWith(" ")) {
        const hasNewline = hunk.lines[i + 1] !== NO_NEWLINE_MARKER;
        const text = line.slice(1);
        output.push(hasNewline ? `${text}\n` : text);
      }
    }

    cursor = endIdx;
  }

  for (let k = cursor; k < beforeLines.length; k += 1) {
    output.push(beforeLines[k]!);
  }

  return output.join("");
}

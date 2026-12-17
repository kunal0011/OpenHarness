export const DEFAULT_HEAD_BYTES = 4 * 1024;
export const DEFAULT_TAIL_BYTES = 16 * 1024;

/**
 * Slices up to `maxBytes` from the start of `buf` without splitting a multi-byte
 * UTF-8 codepoint at the trailing boundary.
 */
export function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || buf.byteLength === 0) {
    return "";
  }
  if (buf.byteLength <= maxBytes) {
    return buf.toString("utf8");
  }
  let end = maxBytes;
  // Walk back past any incomplete multi-byte sequence at `end`
  let seqStart = end - 1;
  while (seqStart >= 0 && (buf[seqStart]! & 0xc0) === 0x80) {
    seqStart -= 1;
  }
  if (seqStart >= 0) {
    const lead = buf[seqStart]!;
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (seqStart + expectedLen > end) {
      end = seqStart;
    }
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Slices up to `maxBytes` from the end of `buf` without starting in the middle
 * of a multi-byte UTF-8 codepoint.
 */
export function sliceUtf8Tail(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || buf.byteLength === 0) {
    return "";
  }
  if (buf.byteLength <= maxBytes) {
    return buf.toString("utf8");
  }
  let start = buf.byteLength - maxBytes;
  // Skip UTF-8 continuation bytes (10xxxxxx) at the leading cut
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf8");
}

/**
 * Formats a truncated output using **head + tail** preservation so fatal errors
 * printed at the end of large build/test logs are never dropped.
 */
export function formatHeadTailOutput(input: {
  head: Buffer;
  tail: Buffer;
  totalBytes: number;
  headBytes?: number;
  tailBytes?: number;
  outputPath?: string;
}): string {
  const headLimit = input.headBytes ?? DEFAULT_HEAD_BYTES;
  const tailLimit = input.tailBytes ?? DEFAULT_TAIL_BYTES;
  const headText = sliceUtf8Head(input.head, headLimit);
  const tailText = sliceUtf8Tail(input.tail, tailLimit);
  const keptBytes =
    Buffer.byteLength(headText, "utf8") + Buffer.byteLength(tailText, "utf8");
  const elidedBytes = Math.max(0, input.totalBytes - keptBytes);
  const pathHint = input.outputPath
    ? `, full output at ${input.outputPath}; use read_tool_result or task_output`
    : "";
  return `${headText}\n[... ${elidedBytes} bytes elided${pathHint} ...]\n${tailText}`;
}

export interface ReadBoundedStreamOptions {
  headBytes?: number;
  tailBytes?: number;
  outputPath?: string;
}

/**
 * Read a Web `ReadableStream<Uint8Array>` with **head + tail** truncation when
 * output exceeds `maxBytes`, preserving both the opening context (default 4 KB)
 * and the trailing error tail (default 16 KB) cleanly across UTF-8 boundaries.
 */
export async function readBoundedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  options?: ReadBoundedStreamOptions,
): Promise<string> {
  if (!stream) {
    return "";
  }

  const headBudget = Math.max(
    1,
    Math.min(
      options?.headBytes ?? DEFAULT_HEAD_BYTES,
      Math.max(1, Math.floor(maxBytes / 4)),
    ),
  );
  const tailBudget = Math.max(
    1,
    Math.min(
      options?.tailBytes ?? DEFAULT_TAIL_BYTES,
      Math.max(1, maxBytes - headBudget),
    ),
  );

  const reader = stream.getReader();
  const fullChunks: Buffer[] = [];
  const headChunks: Buffer[] = [];
  let headStored = 0;
  let tailRing = Buffer.alloc(0);
  let totalBytes = 0;
  let exceeded = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      totalBytes += buf.byteLength;

      if (!exceeded && totalBytes <= maxBytes) {
        fullChunks.push(buf);
      } else {
        if (!exceeded) {
          exceeded = true;
          const prior = Buffer.concat(fullChunks);
          fullChunks.length = 0;
          if (prior.byteLength > 0) {
            const headPart = prior.subarray(
              0,
              Math.min(prior.byteLength, headBudget),
            );
            headChunks.push(headPart);
            headStored = headPart.byteLength;
            tailRing =
              prior.byteLength > tailBudget
                ? Buffer.from(prior.subarray(prior.byteLength - tailBudget))
                : Buffer.from(prior);
          }
        }

        if (headStored < headBudget) {
          const take = Math.min(headBudget - headStored, buf.byteLength);
          headChunks.push(Buffer.from(buf.subarray(0, take)));
          headStored += take;
        }

        if (buf.byteLength >= tailBudget) {
          tailRing = Buffer.from(buf.subarray(buf.byteLength - tailBudget));
        } else {
          const combined = Buffer.concat([tailRing, buf]);
          tailRing =
            combined.byteLength > tailBudget
              ? combined.subarray(combined.byteLength - tailBudget)
              : combined;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (!exceeded) {
    return Buffer.concat(fullChunks).toString("utf8");
  }

  return formatHeadTailOutput({
    head: Buffer.concat(headChunks),
    tail: tailRing,
    totalBytes,
    headBytes: headBudget,
    tailBytes: tailBudget,
    outputPath: options?.outputPath,
  });
}

/**
 * Skip `.git` and `node_modules` directories by default during workspace scans
 * unless the glob pattern explicitly targets them.
 */
export function shouldIgnoreDefaultDir(
  relPath: string,
  pattern: string,
): boolean {
  const parts = relPath.split(/[\\/]/);
  if (!pattern.includes(".git") && parts.includes(".git")) {
    return true;
  }
  if (!pattern.includes("node_modules") && parts.includes("node_modules")) {
    return true;
  }
  return false;
}

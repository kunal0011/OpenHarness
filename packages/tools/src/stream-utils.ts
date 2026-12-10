/**
 * Read a Web `ReadableStream<Uint8Array>` up to `maxBytes`, appending a truncation
 * marker if the stream exceeds the byte budget.
 */
export async function readBoundedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  if (!stream) {
    return "";
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      if (total < maxBytes) {
        const remaining = maxBytes - total;
        const slice =
          value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(slice);
        total += slice.byteLength;
        if (value.byteLength > remaining) {
          truncated = true;
        }
      } else {
        truncated = true;
      }
    }
  } finally {
    reader.releaseLock();
  }

  const text = Buffer.concat(chunks).toString("utf8");
  return truncated ? `${text}\n...[truncated]` : text;
}

/**
 * Skip `.git` and `node_modules` directories by default during workspace scans
 * unless the glob pattern explicitly targets them.
 */
export function shouldIgnoreDefaultDir(relPath: string, pattern: string): boolean {
  const parts = relPath.split(/[\\/]/);
  if (!pattern.includes(".git") && parts.includes(".git")) {
    return true;
  }
  if (!pattern.includes("node_modules") && parts.includes("node_modules")) {
    return true;
  }
  return false;
}

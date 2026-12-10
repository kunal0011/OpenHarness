/** Platform character limits for messaging adapters. */
export const PLATFORM_CHAR_LIMITS = {
  telegram: 4096,
  discord: 2000,
  slack: 4000,
  whatsapp: 4096,
} as const;

export type MessagingPlatform = keyof typeof PLATFORM_CHAR_LIMITS;

interface OpenFence {
  char: "`" | "~";
  length: number;
  marker: string;
  info: string;
}

const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

function matchFenceClose(line: string, fence: OpenFence): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.length) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fence.char) return false;
  }
  return true;
}

function matchFenceOpen(line: string): OpenFence | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  const char = marker[0] as "`" | "~";
  const info = (match[2] ?? "").trim();
  // CommonMark: backtick info strings cannot contain backticks
  if (char === "`" && info.includes("`")) return null;
  return {
    char,
    length: marker.length,
    marker,
    info,
  };
}

function sliceLinePieces(line: string, maxLen: number): string[] {
  if (maxLen <= 0) return [line];
  if (line.length <= maxLen) return [line];

  const pieces: string[] = [];
  let remaining = line;

  while (remaining.length > maxLen) {
    // Prefer splitting at the last whitespace within maxLen
    let splitAt = -1;
    for (let i = maxLen; i > 0; i -= 1) {
      if (remaining[i] === " " || remaining[i] === "\t") {
        splitAt = i;
        break;
      }
    }

    if (splitAt > 0) {
      pieces.push(remaining.slice(0, splitAt));
      remaining = remaining.slice(splitAt + 1);
    } else {
      pieces.push(remaining.slice(0, maxLen));
      remaining = remaining.slice(maxLen);
    }
  }

  if (remaining.length > 0) {
    pieces.push(remaining);
  }
  return pieces;
}

/**
 * Splits markdown text into chunks no longer than `maxLength`, keeping fenced
 * code blocks (` ``` ` and `~~~`) balanced across every chunk by closing open
 * fences at chunk boundaries and reopening them with the original language info
 * string on the next chunk.
 */
export function splitMarkdownChunks(text: string, maxLength: number): string[] {
  if (!text) return [];
  const limit = Math.max(16, Math.floor(maxLength));
  if (text.length <= limit) return [text];

  const lines = text.split("\n");
  const chunks: string[] = [];
  let current = "";
  let openFence: OpenFence | null = null;

  const closingSuffix = (fence: OpenFence | null): string =>
    fence ? `\n${fence.marker}` : "";

  const openingPrefix = (fence: OpenFence | null): string =>
    fence ? `${fence.marker}${fence.info}` : "";

  const flushChunk = (reopenFence: OpenFence | null): void => {
    if (current.length > 0) {
      const suffix = closingSuffix(reopenFence);
      chunks.push(`${current}${suffix}`);
    }
    current = openingPrefix(reopenFence);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;

    // Determine whether this line toggles a fence
    const isClosing = openFence !== null && matchFenceClose(rawLine, openFence);
    const maybeOpen: OpenFence | null =
      openFence === null ? matchFenceOpen(rawLine) : null;

    if (isClosing) {
      const candidate = current.length > 0 ? `${current}\n${rawLine}` : rawLine;
      if (candidate.length <= limit) {
        current = candidate;
      } else {
        // Close current chunk (which already adds the closing marker) and drop duplicate close
        flushChunk(openFence);
        current = "";
      }
      openFence = null;
      continue;
    }

    if (maybeOpen) {
      // Reserve space for the opening fence + at least 1 newline + closing fence
      const minNeeded = rawLine.length + 1 + maybeOpen.marker.length;
      const candidate = current.length > 0 ? `${current}\n${rawLine}` : rawLine;
      if (current.length > 0 && candidate.length + 1 + maybeOpen.marker.length > limit) {
        flushChunk(null);
      }
      if (minNeeded <= limit) {
        current = current.length > 0 ? `${current}\n${rawLine}` : rawLine;
      } else {
        current = rawLine.slice(0, limit);
      }
      openFence = maybeOpen;
      continue;
    }

    const reserve = closingSuffix(openFence).length;
    const prefixLen = current.length > 0 ? current.length + 1 : 0;

    if (prefixLen + rawLine.length + reserve <= limit) {
      current = current.length > 0 ? `${current}\n${rawLine}` : rawLine;
      continue;
    }

    // Current chunk cannot fit this line; flush if it has meaningful content
    const fenceHeaderOnly =
      openFence !== null && current === openingPrefix(openFence);
    if (current.length > 0 && !fenceHeaderOnly) {
      flushChunk(openFence);
    }

    // Check if the line fits now in the fresh chunk
    const freshPrefixLen = current.length > 0 ? current.length + 1 : 0;
    const available = Math.max(1, limit - freshPrefixLen - reserve);

    if (rawLine.length <= available) {
      current = current.length > 0 ? `${current}\n${rawLine}` : rawLine;
      continue;
    }

    // Split overly long line across multiple chunks
    const pieces = sliceLinePieces(rawLine, available);
    for (let p = 0; p < pieces.length; p += 1) {
      const piece = pieces[p]!;
      const pPrefixLen = current.length > 0 ? current.length + 1 : 0;
      if (pPrefixLen + piece.length + reserve > limit && current.length > 0) {
        flushChunk(openFence);
      }
      current = current.length > 0 ? `${current}\n${piece}` : piece;
      if (p < pieces.length - 1) {
        flushChunk(openFence);
      }
    }
  }

  if (current.length > 0) {
    // If we ended while still inside an unclosed fence, close it cleanly
    const suffix = closingSuffix(openFence);
    if (openFence && current === openingPrefix(openFence)) {
      // Avoid emitting an empty fence-only chunk
    } else if (current.length + suffix.length <= limit) {
      chunks.push(`${current}${suffix}`);
    } else {
      chunks.push(current.slice(0, limit - suffix.length) + suffix);
    }
  }

  return chunks.filter((c) => c.length > 0);
}

/**
 * Stateful code-fence-aware streaming chunker for messaging platforms
 * (Telegram 4096, Discord 2000, Slack 4000, WhatsApp 4096).
 */
export class ChunkedStreamer {
  readonly maxLength: number;
  private buffer = "";

  constructor(maxLength: number = PLATFORM_CHAR_LIMITS.telegram) {
    this.maxLength = Math.max(16, Math.floor(maxLength));
  }

  /** Appends incoming text delta to the internal buffer. */
  push(delta: string): void {
    if (!delta) return;
    this.buffer += delta;
  }

  /** Splits the accumulated buffer into balanced chunks and resets the buffer. */
  flush(): string[] {
    const text = this.buffer;
    this.buffer = "";
    return splitMarkdownChunks(text, this.maxLength);
  }

  /** Splits an arbitrary complete message without mutating the stream buffer. */
  split(text: string): string[] {
    return splitMarkdownChunks(text, this.maxLength);
  }

  /** Splits `text` and delivers each chunk sequentially to `sendChunk`. */
  async stream(
    text: string,
    sendChunk: (chunk: string, index: number, total: number) => Promise<void> | void,
  ): Promise<string[]> {
    const chunks = splitMarkdownChunks(text, this.maxLength);
    for (let i = 0; i < chunks.length; i += 1) {
      await sendChunk(chunks[i]!, i, chunks.length);
    }
    return chunks;
  }

  /** Clears any buffered content. */
  reset(): void {
    this.buffer = "";
  }
}

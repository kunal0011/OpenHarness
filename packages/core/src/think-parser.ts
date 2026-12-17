/** Incremental token emitted by {@link StreamingThinkTagParser}. */
export type ThinkParserChunk =
  | { type: "reasoning-start" }
  | { type: "reasoning-delta"; text: string }
  | { type: "reasoning-end" }
  | { type: "text-delta"; text: string };

const OPEN_TAG = "<think>";
const CLOSE_TAG = "</think>";

/**
 * Chunk-safe incremental parser extracting inline `<think>...</think>` reasoning
 * blocks emitted by local Ollama / Qwen / DeepSeek / inkling models across
 * arbitrary UTF-8 chunk boundaries.
 */
export class StreamingThinkTagParser {
  private inThink = false;
  private buffer = "";

  /** Feeds a streamed text delta and returns zero or more normalized chunks. */
  push(delta: string): ThinkParserChunk[] {
    if (!delta) {
      return [];
    }
    this.buffer += delta;
    return this.drain(false);
  }

  /** Flushes any buffered tail at end-of-stream and closes open `<think>` blocks cleanly. */
  flush(): ThinkParserChunk[] {
    const out = this.drain(true);
    if (this.inThink) {
      this.inThink = false;
      out.push({ type: "reasoning-end" });
    }
    return out;
  }

  private drain(final: boolean): ThinkParserChunk[] {
    const out: ThinkParserChunk[] = [];

    while (this.buffer.length > 0) {
      if (!this.inThink) {
        const lower = this.buffer.toLowerCase();
        const openIdx = lower.indexOf(OPEN_TAG);
        if (openIdx !== -1) {
          const before = this.buffer.slice(0, openIdx);
          if (before.length > 0) {
            out.push({ type: "text-delta", text: before });
          }
          this.buffer = this.buffer.slice(openIdx + OPEN_TAG.length);
          this.inThink = true;
          out.push({ type: "reasoning-start" });
          continue;
        }

        if (!final) {
          const partialLen = trailingPartialTagLength(lower, OPEN_TAG);
          const safeLen = this.buffer.length - partialLen;
          if (safeLen > 0) {
            out.push({
              type: "text-delta",
              text: this.buffer.slice(0, safeLen),
            });
            this.buffer = this.buffer.slice(safeLen);
          }
          break;
        }

        out.push({ type: "text-delta", text: this.buffer });
        this.buffer = "";
      } else {
        const lower = this.buffer.toLowerCase();
        const closeIdx = lower.indexOf(CLOSE_TAG);
        if (closeIdx !== -1) {
          const reasoningText = this.buffer.slice(0, closeIdx);
          if (reasoningText.length > 0) {
            out.push({ type: "reasoning-delta", text: reasoningText });
          }
          this.buffer = this.buffer.slice(closeIdx + CLOSE_TAG.length);
          this.inThink = false;
          out.push({ type: "reasoning-end" });
          // Strip a single immediate newline after `</think>` for clean prose start
          if (this.buffer.startsWith("\r\n")) {
            this.buffer = this.buffer.slice(2);
          } else if (this.buffer.startsWith("\n")) {
            this.buffer = this.buffer.slice(1);
          }
          continue;
        }

        if (!final) {
          const partialLen = trailingPartialTagLength(lower, CLOSE_TAG);
          const safeLen = this.buffer.length - partialLen;
          if (safeLen > 0) {
            out.push({
              type: "reasoning-delta",
              text: this.buffer.slice(0, safeLen),
            });
            this.buffer = this.buffer.slice(safeLen);
          }
          break;
        }

        out.push({ type: "reasoning-delta", text: this.buffer });
        this.buffer = "";
      }
    }

    return out;
  }
}

function trailingPartialTagLength(lowerText: string, tag: string): number {
  const maxCheck = Math.min(tag.length - 1, lowerText.length);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (lowerText.endsWith(tag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

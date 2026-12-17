import type { HarnessEvent } from "@harness/core";

export interface CoalescedActionButton {
  id: string;
  label: string;
  style?: "primary" | "danger" | "secondary";
}

export interface CoalescedCard {
  text: string;
  truncated: boolean;
  flushIndex: number;
  actions: CoalescedActionButton[];
}

export interface StreamCoalescerOptions {
  /** Coalescing flush interval in ms (default: 1500). */
  flushIntervalMs?: number;
  /** Maximum characters retained in the tail ring buffer (default: 3800). */
  maxChars?: number;
  /** Optional HITL action buttons attached to emitted cards (default: Approve / Abort). */
  actions?: CoalescedActionButton[];
  /** Callback invoked with each coalesced card. */
  onFlush: (card: CoalescedCard) => Promise<void> | void;
}

const DEFAULT_FLUSH_INTERVAL_MS = 1500;
const DEFAULT_MAX_CHARS = 3800;
const DEFAULT_ACTIONS: readonly CoalescedActionButton[] = [
  { id: "approve", label: "Approve", style: "primary" },
  { id: "abort", label: "Abort", style: "danger" },
];

// Matches OSC, DCS/SOS/PM/APC, CSI, and standalone ESC sequences (7-bit & 8-bit).
const ANSI_OSC_RE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g;
const ANSI_DCS_RE = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g;
const ANSI_CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b(?:[ -/]+[@-~]|[@-Z\\-_~]|=|>)/g;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g;

/**
 * Strips ANSI/VT100 CSI, OSC, DCS, and control escape sequences cleanly
 * while preserving readable text, newlines (`\n`), and tabs (`\t`).
 */
export function stripAnsi(text: string): string {
  if (!text) return "";
  return text
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_DCS_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "")
    .replace(CONTROL_CHARS_RE, "");
}

/**
 * Coalesces high-frequency terminal/agent output bursts for multi-client chat
 * channels using a bounded tail ring buffer and fixed-interval timer flushing.
 */
export class StreamCoalescer {
  readonly flushIntervalMs: number;
  readonly maxChars: number;
  private readonly actions: CoalescedActionButton[];
  private readonly onFlush: (card: CoalescedCard) => Promise<void> | void;

  private buffer = "";
  private truncated = false;
  private flushCount = 0;
  private disposed = false;
  private sawV2TextDelta = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(options: StreamCoalescerOptions) {
    const interval = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    if (!Number.isFinite(interval) || interval <= 0) {
      throw new RangeError("flushIntervalMs must be a positive finite number");
    }
    const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
    if (!Number.isFinite(maxChars) || maxChars <= 0) {
      throw new RangeError("maxChars must be a positive finite number");
    }

    this.flushIntervalMs = Math.max(1, Math.min(60_000, Math.floor(interval)));
    this.maxChars = Math.floor(maxChars);
    this.actions = (options.actions ?? DEFAULT_ACTIONS).map((btn) => ({ ...btn }));
    this.onFlush = options.onFlush;
  }

  /**
   * Strips ANSI sequences, appends to the bounded tail buffer (keeping the
   * most recent `maxChars`), and schedules at most one flush per interval.
   */
  push(chunk: string): void {
    if (this.disposed || !chunk) return;
    const cleaned = stripAnsi(chunk);
    if (cleaned.length === 0) return;

    const combined = this.buffer + cleaned;
    if (combined.length > this.maxChars) {
      this.buffer = combined.slice(-this.maxChars);
      this.truncated = true;
    } else {
      this.buffer = combined;
    }

    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flushNow();
      }, this.flushIntervalMs);
    }
  }

  /**
   * Consumes a {@link HarnessEvent} (supporting Turn Items v2 `item.delta`
   * and legacy `text.delta` without duplicating dual-emitted deltas).
   */
  feedEvent(event: HarnessEvent): void {
    if (this.disposed) return;
    switch (event.type) {
      case "turn.started": {
        this.sawV2TextDelta = false;
        break;
      }
      case "item.delta": {
        if (event.field === "text") {
          this.sawV2TextDelta = true;
          this.push(event.delta);
        }
        break;
      }
      case "text.delta": {
        if (!this.sawV2TextDelta) {
          this.push(event.delta);
        }
        break;
      }
      case "turn.completed":
      case "turn.failed": {
        this.sawV2TextDelta = false;
        void this.flushNow();
        break;
      }
    }
  }

  /** Immediately emits any pending buffered text as a coalesced HITL card. */
  flushNow(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.disposed || this.buffer.length === 0) {
      return this.flushChain;
    }

    const card: CoalescedCard = {
      text: this.buffer,
      truncated: this.truncated,
      flushIndex: this.flushCount++,
      actions: this.actions.map((btn) => ({ ...btn })),
    };

    this.buffer = "";
    this.truncated = false;

    this.flushChain = this.flushChain.then(async () => {
      if (this.disposed) return;
      await this.onFlush(card);
    });

    return this.flushChain;
  }

  /** Clears pending timers and discards unsent buffered text. */
  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = "";
    this.truncated = false;
  }
}

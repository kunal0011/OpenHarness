import { afterEach, describe, expect, test } from "bun:test";
import {
  StreamCoalescer,
  stripAnsi,
  type CoalescedCard,
} from "../src/index";

const coalescers: StreamCoalescer[] = [];

afterEach(() => {
  while (coalescers.length > 0) {
    coalescers.pop()!.dispose();
  }
});

describe("stripAnsi", () => {
  test("strips CSI, OSC, and VT100 control escape sequences while preserving text, tabs, and newlines", () => {
    const dirty =
      "\x1b]0;Terminal Title\x07" +
      "\x1b[1;32mPASS\x1b[0m\t" +
      "\x1b]8;;https://example.com\x1b\\details\x1b]8;;\x1b\\\n" +
      "\x1b[2K\x1b[?25hline two\x07\x08!";

    expect(stripAnsi(dirty)).toBe("PASS\tdetails\nline two!");
  });
});

describe("StreamCoalescer", () => {
  test("coalesces bursts to at most 1 timer flush per flushIntervalMs and strips ANSI", async () => {
    const cards: CoalescedCard[] = [];
    const coalescer = new StreamCoalescer({
      flushIntervalMs: 50,
      onFlush: (card) => {
        cards.push(card);
      },
    });
    coalescers.push(coalescer);

    coalescer.push("\x1b[31mchunk-1 ");
    coalescer.push("chunk-2\x1b[0m ");
    coalescer.push("chunk-3");

    expect(cards).toHaveLength(0);

    await Bun.sleep(80);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toBe("chunk-1 chunk-2 chunk-3");
    expect(cards[0]!.truncated).toBe(false);
    expect(cards[0]!.flushIndex).toBe(0);
    expect(cards[0]!.actions).toEqual([
      { id: "approve", label: "Approve", style: "primary" },
      { id: "abort", label: "Abort", style: "danger" },
    ]);
  });

  test("retains most recent maxChars in bounded tail ring buffer and marks truncated = true", async () => {
    const cards: CoalescedCard[] = [];
    const coalescer = new StreamCoalescer({
      flushIntervalMs: 1000,
      maxChars: 10,
      actions: [{ id: "continue", label: "Continue", style: "secondary" }],
      onFlush: (card) => {
        cards.push(card);
      },
    });
    coalescers.push(coalescer);

    coalescer.push("012345");
    coalescer.push("6789ABCDEF");
    await coalescer.flushNow();

    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toBe("6789ABCDEF");
    expect(cards[0]!.truncated).toBe(true);
    expect(cards[0]!.flushIndex).toBe(0);
    expect(cards[0]!.actions).toEqual([
      { id: "continue", label: "Continue", style: "secondary" },
    ]);

    // Subsequent smaller push is not truncated and increments flushIndex
    coalescer.push("next");
    await coalescer.flushNow();
    expect(cards).toHaveLength(2);
    expect(cards[1]!.text).toBe("next");
    expect(cards[1]!.truncated).toBe(false);
    expect(cards[1]!.flushIndex).toBe(1);
  });

  test("dispose cancels pending timer without flushing", async () => {
    const cards: CoalescedCard[] = [];
    const coalescer = new StreamCoalescer({
      flushIntervalMs: 40,
      onFlush: (card) => {
        cards.push(card);
      },
    });

    coalescer.push("should not flush");
    coalescer.dispose();

    await Bun.sleep(80);
    expect(cards).toHaveLength(0);
  });

  test("validates flushIntervalMs and maxChars bounds", () => {
    expect(
      () =>
        new StreamCoalescer({
          flushIntervalMs: 0,
          onFlush: () => {},
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new StreamCoalescer({
          maxChars: -5,
          onFlush: () => {},
        }),
    ).toThrow(RangeError);
  });
});

import type { ModelMessage } from "ai";

/** Budget and hooks controlling multi-tier context compaction. */
export interface CompactionBudget {
  /** Maximum allowed token budget before compaction triggers. */
  maxTokens: number;
  /** Target token count after compaction. Defaults to effective `maxTokens`. */
  targetTokens?: number;
  /** Output token headroom reserved from `maxTokens` before triggering compaction. */
  maxOutputTokens?: number;
  /** Number of most recent non-system messages to preserve verbatim. Defaults to 4. */
  keepRecentMessages?: number;
  /**
   * When `true` (e.g. Anthropic prompt caching active), skips Tier 1
   * `micro` tool-output pruning so the cached historical prefix is not
   * invalidated before Tier 2/3 compaction is actually required.
   */
  preservePromptCachePrefix?: boolean;
  /** Optional custom/LLM summarizer for Tier 2 (`auto`) and Tier 3 (`handoff`). */
  summarize?: (
    messages: readonly ModelMessage[],
    mode: "auto" | "handoff",
  ) => Promise<string> | string;
  /** Optional custom token estimator. Defaults to ~3.2 chars per token. */
  estimateTokens?: (messages: readonly ModelMessage[]) => number;
}

export type CompactionTier = "none" | "micro" | "auto" | "handoff";

/** Outcome returned by {@link CompactionPipeline.compactIfNeeded}. */
export interface CompactionResult {
  messages: ModelMessage[];
  compacted: boolean;
  tier: CompactionTier;
  tokensBefore: number;
  tokensAfter: number;
  handoffSummary?: string;
  /** `true` when the LLM summarizer circuit breaker fell back to deterministic summary. */
  summarizerCircuitOpen?: boolean;
}

const CHARS_PER_TOKEN = 3.2;
const PER_MESSAGE_OVERHEAD_TOKENS = 4;
export const MAX_SUMMARIZER_FAILURES = 3;

/**
 * Returns `true` when an LLM provider error indicates HTTP 413 / prompt-too-long
 * / context-window overflow, qualifying for a single reactive compaction retry.
 */
export function isContextLengthError(error: unknown, depth = 0): boolean {
  if (depth > 4 || error == null) {
    return false;
  }
  if (typeof error === "object") {
    const rec = error as Record<string, unknown>;
    const status =
      typeof rec.statusCode === "number"
        ? rec.statusCode
        : typeof rec.status === "number"
          ? rec.status
          : undefined;
    if (status === 413) {
      return true;
    }
    const text = [
      typeof rec.message === "string" ? rec.message : "",
      typeof rec.responseBody === "string" ? rec.responseBody : "",
      typeof rec.code === "string" ? rec.code : "",
    ]
      .join(" ")
      .toLowerCase();
    if (
      text.includes("prompt is too long") ||
      text.includes("context_length_exceeded") ||
      text.includes("maximum context length") ||
      text.includes("context window") ||
      text.includes("request entity too large") ||
      text.includes("input is too long")
    ) {
      return true;
    }
    if (rec.cause !== undefined && isContextLengthError(rec.cause, depth + 1)) {
      return true;
    }
    if (
      rec.lastError !== undefined &&
      isContextLengthError(rec.lastError, depth + 1)
    ) {
      return true;
    }
  }
  if (typeof error === "string") {
    const lower = error.toLowerCase();
    return (
      lower.includes("prompt is too long") ||
      lower.includes("context_length_exceeded") ||
      lower.includes("maximum context length") ||
      lower.includes("413")
    );
  }
  return false;
}

/** Default heuristic token estimator (~4 UTF-16 code units per token). */
export function estimateMessageTokens(messages: readonly ModelMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += PER_MESSAGE_OVERHEAD_TOKENS;
    if (typeof msg.content === "string") {
      total += Math.ceil(msg.content.length / CHARS_PER_TOKEN);
    } else {
      const serialized = JSON.stringify(msg.content);
      total += Math.ceil(serialized.length / CHARS_PER_TOKEN);
    }
  }
  return total;
}

function summarizeMessageText(msg: ModelMessage): string {
  if (typeof msg.content === "string") {
    return msg.content.replace(/\s+/g, " ").trim();
  }
  const parts: string[] = [];
  for (const part of msg.content) {
    if (part.type === "text") {
      parts.push(part.text.replace(/\s+/g, " ").trim());
    } else if (part.type === "tool-call") {
      parts.push(`call:${part.toolName}`);
    } else if (part.type === "tool-result") {
      parts.push(`result:${part.toolName}`);
    }
  }
  return parts.join(" ");
}

function deterministicSummary(
  messages: readonly ModelMessage[],
  mode: "auto" | "handoff",
): string {
  const maxLines = mode === "handoff" ? 6 : 10;
  const maxCharsPerLine = mode === "handoff" ? 100 : 160;
  const lines: string[] = [];
  for (const msg of messages.slice(-maxLines)) {
    const snippet = summarizeMessageText(msg).slice(0, maxCharsPerLine);
    if (snippet) {
      lines.push(`- ${msg.role}: ${snippet}`);
    }
  }
  if (lines.length === 0) {
    return mode === "handoff"
      ? "Fresh session handoff: continue from prior task context."
      : "Earlier turns compacted.";
  }
  return lines.join("\n");
}

function pruneOldToolOutputs(
  messages: readonly ModelMessage[],
  keepRecentMessages: number,
): ModelMessage[] {
  const cutoff = Math.max(0, messages.length - keepRecentMessages);
  return messages.map((msg, idx) => {
    if (idx >= cutoff || msg.role !== "tool" || typeof msg.content === "string") {
      return msg;
    }

    const prunedParts = msg.content.map((part) => {
      if (part.type !== "tool-result") {
        return part;
      }
      const rawOutput = JSON.stringify(part.output);
      const placeholder = `[pruned tool output: ${part.toolName} (${rawOutput.length} chars)]`;
      if (rawOutput.length <= placeholder.length + 20) {
        return part;
      }
      return {
        ...part,
        output: {
          type: "text" as const,
          value: placeholder,
        },
      };
    });

    return {
      ...msg,
      content: prunedParts,
    };
  });
}

function splitLeadingSystem(messages: readonly ModelMessage[]): {
  system: ModelMessage[];
  rest: ModelMessage[];
} {
  let splitIdx = 0;
  while (splitIdx < messages.length && messages[splitIdx]?.role === "system") {
    splitIdx += 1;
  }
  return {
    system: messages.slice(0, splitIdx),
    rest: messages.slice(splitIdx),
  };
}

function findSafeSplitIndex(
  rest: readonly ModelMessage[],
  keepRecent: number,
): number {
  if (rest.length <= keepRecent) {
    return 0;
  }
  let splitIdx = rest.length - keepRecent;
  // Never start `recent` on a `tool` message, which would orphan its tool-result
  // from the preceding assistant tool-call message.
  while (splitIdx > 0 && rest[splitIdx]?.role === "tool") {
    splitIdx -= 1;
  }
  return splitIdx;
}

function mergeMessageContent(
  prefixText: string,
  msg: ModelMessage,
): ModelMessage {
  if (typeof msg.content === "string") {
    return {
      ...msg,
      content: msg.content.length > 0 ? `${prefixText}\n\n${msg.content}` : prefixText,
    } as ModelMessage;
  }
  if (Array.isArray(msg.content)) {
    return {
      ...msg,
      content: [{ type: "text" as const, text: prefixText }, ...msg.content],
    } as ModelMessage;
  }
  return msg;
}

function buildAutoCompactedMessages(
  system: readonly ModelMessage[],
  summaryText: string,
  recent: readonly ModelMessage[],
): ModelMessage[] {
  const summaryBlock = `[Conversation Summary]\n${summaryText}`;

  // Strip any leading non-assistant/non-user (e.g., orphaned tool) defensively,
  // and ensure the first non-system message is always `role: "user"` with strict
  // user/assistant alternation (never emitting an orphaned `role: "assistant"` summary).
  let trimmedRecent = [...recent];
  while (trimmedRecent.length > 0 && trimmedRecent[0]?.role === "tool") {
    trimmedRecent.shift();
  }

  if (trimmedRecent.length === 0) {
    return [
      ...system,
      { role: "user", content: summaryBlock },
    ];
  }

  if (trimmedRecent[0]?.role === "user") {
    const mergedFirst = mergeMessageContent(summaryBlock, trimmedRecent[0]);
    return [...system, mergedFirst, ...trimmedRecent.slice(1)];
  }

  // `trimmedRecent[0]` is `assistant`: placing `summaryBlock` as `user` yields
  // strict `[...system, user(summary), assistant, ...]` alternation.
  return [
    ...system,
    { role: "user", content: summaryBlock },
    ...trimmedRecent,
  ];
}

interface SummarizerCircuitState {
  consecutiveFailures: number;
  circuitOpen: boolean;
}

async function runSummarizerWithBreaker(
  messages: readonly ModelMessage[],
  mode: "auto" | "handoff",
  summarize: CompactionBudget["summarize"],
  breaker: SummarizerCircuitState,
): Promise<{ text: string; circuitOpen: boolean }> {
  if (!summarize || breaker.circuitOpen) {
    return {
      text: deterministicSummary(messages, mode),
      circuitOpen: breaker.circuitOpen,
    };
  }
  try {
    const out = await summarize(messages, mode);
    breaker.consecutiveFailures = 0;
    return { text: out, circuitOpen: false };
  } catch {
    breaker.consecutiveFailures += 1;
    if (breaker.consecutiveFailures >= MAX_SUMMARIZER_FAILURES) {
      breaker.circuitOpen = true;
    }
    return {
      text: deterministicSummary(messages, mode),
      circuitOpen: breaker.circuitOpen,
    };
  }
}

/**
 * Multi-tier context compaction pipeline with output-token headroom reservation
 * and a 3-failure LLM summarizer circuit breaker:
 * 1. `micro`: prune old tool outputs while keeping recent messages intact.
 * 2. `auto`: summarize older turns while preserving leading system + recent messages.
 * 3. `handoff`: produce a concise handoff summary for a fresh session reset.
 */
export class CompactionPipeline {
  private readonly defaultOptions: Partial<CompactionBudget>;
  private readonly breaker: SummarizerCircuitState = {
    consecutiveFailures: 0,
    circuitOpen: false,
  };

  constructor(defaultOptions: Partial<CompactionBudget> = {}) {
    this.defaultOptions = defaultOptions;
  }

  /** Returns whether the 3-failure LLM summarizer circuit breaker is currently open. */
  isSummarizerCircuitOpen(): boolean {
    return this.breaker.circuitOpen;
  }

  /** Resets the LLM summarizer circuit breaker failure counters. */
  resetSummarizerCircuit(): void {
    this.breaker.consecutiveFailures = 0;
    this.breaker.circuitOpen = false;
  }

  /**
   * Compacts `messages` if estimated tokens exceed `budget.maxTokens - maxOutputTokens`.
   */
  static async compactIfNeeded(
    messages: readonly ModelMessage[],
    budget: CompactionBudget,
    breaker: SummarizerCircuitState = {
      consecutiveFailures: 0,
      circuitOpen: false,
    },
  ): Promise<CompactionResult> {
    const estimate = budget.estimateTokens ?? estimateMessageTokens;
    const headroom = Math.max(0, budget.maxOutputTokens ?? 0);
    const effectiveMaxTokens =
      headroom > 0
        ? Math.max(128, budget.maxTokens - headroom)
        : budget.maxTokens;
    const targetTokens = Math.min(
      effectiveMaxTokens,
      budget.targetTokens ?? effectiveMaxTokens,
    );
    const keepRecent = Math.max(1, budget.keepRecentMessages ?? 4);
    const tokensBefore = estimate(messages);

    if (tokensBefore <= effectiveMaxTokens) {
      return {
        messages: [...messages],
        compacted: false,
        tier: "none",
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    }

    // Tier 1: Micro-prune old tool outputs (skipped when Anthropic prompt cache
    // preservation is active so historical prefix messages stay immutable).
    const microMessages = budget.preservePromptCachePrefix
      ? [...messages]
      : pruneOldToolOutputs(messages, keepRecent);
    const microChanged =
      !budget.preservePromptCachePrefix &&
      microMessages.some((msg, idx) => msg !== messages[idx]);
    const microTokens = budget.preservePromptCachePrefix
      ? tokensBefore
      : estimate(microMessages);
    if (!budget.preservePromptCachePrefix && microTokens <= targetTokens) {
      return {
        messages: microMessages,
        compacted: true,
        tier: "micro",
        tokensBefore,
        tokensAfter: microTokens,
      };
    }

    // Tier 2: Auto-summarize middle history
    const { system, rest } = splitLeadingSystem(microMessages);
    const splitIdx = findSafeSplitIndex(rest, keepRecent);

    // Guard `splitIdx === 0`: there is no older history before the current turn;
    // retain the recent turn safely instead of wiping it via Tier 3 handoff.
    if (splitIdx === 0) {
      return {
        messages: microMessages,
        compacted: microChanged,
        tier: microChanged ? "micro" : "none",
        tokensBefore,
        tokensAfter: microTokens,
      };
    }

    const older = rest.slice(0, splitIdx);
    const recent = rest.slice(splitIdx);

    let summarizerCircuitOpen = breaker.circuitOpen;
    if (older.length > 0) {
      const summarized = await runSummarizerWithBreaker(
        older,
        "auto",
        budget.summarize,
        breaker,
      );
      summarizerCircuitOpen = summarized.circuitOpen;

      const autoMessages = buildAutoCompactedMessages(
        system,
        summarized.text,
        recent,
      );
      const autoTokens = estimate(autoMessages);
      if (autoTokens <= targetTokens) {
        return {
          messages: autoMessages,
          compacted: true,
          tier: "auto",
          tokensBefore,
          tokensAfter: autoTokens,
          ...(summarizerCircuitOpen ? { summarizerCircuitOpen: true } : {}),
        };
      }
    }

    // Tier 3: Explicit handoff summary for a fresh session
    const handoffSummarized = await runSummarizerWithBreaker(
      rest,
      "handoff",
      budget.summarize,
      breaker,
    );
    summarizerCircuitOpen = handoffSummarized.circuitOpen;

    const handoffMessages: ModelMessage[] = [
      ...system,
      {
        role: "user",
        content: `[Session Handoff Summary]\n${handoffSummarized.text}`,
      },
    ];
    const handoffTokens = estimate(handoffMessages);

    return {
      messages: handoffMessages,
      compacted: true,
      tier: "handoff",
      tokensBefore,
      tokensAfter: handoffTokens,
      handoffSummary: handoffSummarized.text,
      ...(summarizerCircuitOpen ? { summarizerCircuitOpen: true } : {}),
    };
  }

  /** Instance delegate using constructor defaults merged with per-call `budget`. */
  async compactIfNeeded(
    messages: readonly ModelMessage[],
    budget: CompactionBudget,
  ): Promise<CompactionResult> {
    return CompactionPipeline.compactIfNeeded(
      messages,
      {
        ...this.defaultOptions,
        ...budget,
      },
      this.breaker,
    );
  }
}

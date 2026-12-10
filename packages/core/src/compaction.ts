import type { ModelMessage } from "ai";

/** Budget and hooks controlling multi-tier context compaction. */
export interface CompactionBudget {
  /** Maximum allowed token budget before compaction triggers. */
  maxTokens: number;
  /** Target token count after compaction. Defaults to `maxTokens`. */
  targetTokens?: number;
  /** Number of most recent non-system messages to preserve verbatim. Defaults to 4. */
  keepRecentMessages?: number;
  /** Optional custom/LLM summarizer for Tier 2 (`auto`) and Tier 3 (`handoff`). */
  summarize?: (
    messages: readonly ModelMessage[],
    mode: "auto" | "handoff",
  ) => Promise<string> | string;
  /** Optional custom token estimator. Defaults to ~4 chars per token. */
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
}

const CHARS_PER_TOKEN = 4;
const PER_MESSAGE_OVERHEAD_TOKENS = 4;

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
  const recentCount = Math.min(keepRecent, Math.max(0, rest.length - 1));
  let splitIdx = rest.length - recentCount;
  // Never start `recent` on a `tool` message, which would orphan its tool-result
  // from the preceding assistant tool-call message.
  while (splitIdx > 0 && rest[splitIdx]?.role === "tool") {
    splitIdx -= 1;
  }
  return splitIdx;
}

/**
 * Multi-tier context compaction pipeline:
 * 1. `micro`: prune old tool outputs while keeping recent messages intact.
 * 2. `auto`: summarize older turns while preserving leading system + recent messages.
 * 3. `handoff`: produce a concise handoff summary for a fresh session reset.
 */
export class CompactionPipeline {
  private readonly defaultOptions: Partial<CompactionBudget>;

  constructor(defaultOptions: Partial<CompactionBudget> = {}) {
    this.defaultOptions = defaultOptions;
  }

  /**
   * Compacts `messages` if estimated tokens exceed `budget.maxTokens`.
   */
  static async compactIfNeeded(
    messages: readonly ModelMessage[],
    budget: CompactionBudget,
  ): Promise<CompactionResult> {
    const estimate = budget.estimateTokens ?? estimateMessageTokens;
    const targetTokens = budget.targetTokens ?? budget.maxTokens;
    const keepRecent = Math.max(1, budget.keepRecentMessages ?? 4);
    const tokensBefore = estimate(messages);

    if (tokensBefore <= budget.maxTokens) {
      return {
        messages: [...messages],
        compacted: false,
        tier: "none",
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    }

    // Tier 1: Micro-prune old tool outputs
    const microMessages = pruneOldToolOutputs(messages, keepRecent);
    const microTokens = estimate(microMessages);
    if (microTokens <= targetTokens) {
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
    const older = rest.slice(0, splitIdx);
    const recent = rest.slice(splitIdx);

    if (older.length > 0) {
      const summaryText = budget.summarize
        ? await budget.summarize(older, "auto")
        : deterministicSummary(older, "auto");

      const autoMessages: ModelMessage[] = [
        ...system,
        {
          role: "assistant",
          content: `[Conversation Summary]\n${summaryText}`,
        },
        ...recent,
      ];
      const autoTokens = estimate(autoMessages);
      if (autoTokens <= targetTokens) {
        return {
          messages: autoMessages,
          compacted: true,
          tier: "auto",
          tokensBefore,
          tokensAfter: autoTokens,
        };
      }
    }

    // Tier 3: Explicit handoff summary for a fresh session
    const handoffSummary = budget.summarize
      ? await budget.summarize(rest, "handoff")
      : deterministicSummary(rest, "handoff");

    const handoffMessages: ModelMessage[] = [
      ...system,
      {
        role: "user",
        content: `[Session Handoff Summary]\n${handoffSummary}`,
      },
    ];
    const handoffTokens = estimate(handoffMessages);

    return {
      messages: handoffMessages,
      compacted: true,
      tier: "handoff",
      tokensBefore,
      tokensAfter: handoffTokens,
      handoffSummary,
    };
  }

  /** Instance delegate using constructor defaults merged with per-call `budget`. */
  async compactIfNeeded(
    messages: readonly ModelMessage[],
    budget: CompactionBudget,
  ): Promise<CompactionResult> {
    return CompactionPipeline.compactIfNeeded(messages, {
      ...this.defaultOptions,
      ...budget,
    });
  }
}

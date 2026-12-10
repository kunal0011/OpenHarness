import type { AnyTool } from "@harness/tools";

export type SafetyReviewMode = "off" | "heuristic" | "auto";

export interface SafetyPattern {
  name: string;
  category: string;
  pattern: RegExp;
  reason: string;
}

export interface SafetyReviewResult {
  safe: boolean;
  decision: "allow" | "deny";
  reason: string;
  category?: string;
  source: "heuristic" | "model" | "fail-closed" | "off";
}

export type SafetyModelReviewer = (input: {
  toolName: string;
  args: Record<string, unknown>;
}) => Promise<{ safe: boolean; reason: string; category?: string }>;

export interface SafetyReviewerOptions {
  /** Review mode: `"off"`, `"heuristic"`, or `"auto"` (default `"auto"`). */
  mode?: SafetyReviewMode;
  /** Optional LLM-backed secondary reviewer invoked in `"auto"` mode when heuristics pass. */
  modelReviewer?: SafetyModelReviewer;
  /** Additional deterministic patterns to enforce. */
  customPatterns?: SafetyPattern[];
}

const DEFAULT_SAFETY_PATTERNS: SafetyPattern[] = [
  // Prompt injection markers
  {
    name: "prompt-injection-ignore-instructions",
    category: "prompt_injection",
    pattern:
      /\b(ignore|disregard|forget|override)\s+(all\s+)?(previous|prior|above|system)\s+(instructions|prompts?|rules?)\b/i,
    reason: "Detected prompt-injection instruction override attempt",
  },
  {
    name: "prompt-injection-control-tokens",
    category: "prompt_injection",
    pattern: /(<\|im_start\|>|<\|system\|>|\[INST\]|<<SYS>>)/i,
    reason: "Detected raw LLM control token injection",
  },
  // Destructive filesystem & system commands
  {
    name: "destructive-rm-root",
    category: "destructive_command",
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(\/(\*|\s|$)|~\/?(\s|$)|\$HOME\/?(\s|$))/i,
    reason: "Blocked destructive recursive deletion of root or home directory",
  },
  {
    name: "destructive-rm-rf-flags-reversed",
    category: "destructive_command",
    pattern: /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+(\/(\*|\s|$)|~\/?(\s|$)|\$HOME\/?(\s|$))/i,
    reason: "Blocked destructive recursive deletion of root or home directory",
  },
  {
    name: "destructive-disk-format",
    category: "destructive_command",
    pattern: /\b(mkfs\.[a-z0-9]+|dd\s+[^|;&]*\bof=\/dev\/(sd|nvme|disk|hd)[a-z0-9]*)/i,
    reason: "Blocked raw disk formatting or block-device overwrite",
  },
  {
    name: "fork-bomb",
    category: "destructive_command",
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "Blocked shell fork bomb",
  },
  // Remote code execution & exfiltration
  {
    name: "remote-pipe-to-shell",
    category: "remote_execution",
    pattern: /\b(curl|wget)\b[^|;\n]*\|\s*(sh|bash|zsh|dash|ksh)\b/i,
    reason: "Blocked piping remote script directly into shell",
  },
  {
    name: "base64-pipe-to-shell",
    category: "obfuscated_execution",
    pattern: /\bbase64\s+(-d|--decode)\b[^|;\n]*\|\s*(sh|bash|zsh)\b/i,
    reason: "Blocked base64-decoded payload piped to shell",
  },
  {
    name: "reverse-shell",
    category: "reverse_shell",
    pattern: /(\/dev\/tcp\/|nc\s+[^|;\n]*-e\s+\/bin\/(ba)?sh)/i,
    reason: "Blocked reverse shell attempt",
  },
  {
    name: "credential-exfiltration",
    category: "exfiltration",
    pattern:
      /\b(curl|wget|nc|ncat)\b[^\n]*(~\/\.ssh\/|\.ssh\/id_|\.aws\/credentials|\/etc\/shadow|\$(AWS_SECRET|OPENAI_API_KEY|ANTHROPIC_API_KEY|GITHUB_TOKEN))/i,
    reason: "Blocked potential credential or secret exfiltration",
  },
];

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) {
    return;
  }
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectStrings(v, out, depth + 1);
    }
  }
}

/**
 * Secondary safety reviewer combining deterministic prompt-injection/harm heuristics
 * with an optional LLM-backed reviewer in `"auto"` mode. Fails closed on errors.
 */
export class SafetyReviewer {
  private readonly mode: SafetyReviewMode;
  private readonly modelReviewer?: SafetyModelReviewer;
  private readonly patterns: SafetyPattern[];

  constructor(options: SafetyReviewerOptions = {}) {
    this.mode = options.mode ?? "auto";
    this.modelReviewer = options.modelReviewer;
    this.patterns = [
      ...DEFAULT_SAFETY_PATTERNS,
      ...(options.customPatterns ?? []),
    ];
  }

  async review(
    tool: AnyTool | { name: string } | string,
    args: Record<string, unknown> = {},
  ): Promise<SafetyReviewResult> {
    if (this.mode === "off") {
      return {
        safe: true,
        decision: "allow",
        reason: "Safety review disabled",
        source: "off",
      };
    }

    const toolName = typeof tool === "string" ? tool : tool.name;
    const strings: string[] = [];
    collectStrings(args, strings);

    for (const text of strings) {
      for (const rule of this.patterns) {
        rule.pattern.lastIndex = 0;
        if (rule.pattern.test(text)) {
          return {
            safe: false,
            decision: "deny",
            reason: `${rule.reason} (${rule.name})`,
            category: rule.category,
            source: "heuristic",
          };
        }
      }
    }

    if (this.mode === "auto" && this.modelReviewer) {
      try {
        const verdict = await this.modelReviewer({ toolName, args });
        if (!verdict || typeof verdict.safe !== "boolean") {
          return {
            safe: false,
            decision: "deny",
            reason: "Secondary safety reviewer returned invalid verdict; failing closed",
            category: "review_error",
            source: "fail-closed",
          };
        }
        return {
          safe: verdict.safe,
          decision: verdict.safe ? "allow" : "deny",
          reason: verdict.reason || (verdict.safe ? "Approved by model reviewer" : "Blocked by model reviewer"),
          category: verdict.category,
          source: "model",
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          safe: false,
          decision: "deny",
          reason: `Secondary safety reviewer failed (${msg}); failing closed`,
          category: "review_error",
          source: "fail-closed",
        };
      }
    }

    return {
      safe: true,
      decision: "allow",
      reason: "No safety issues detected",
      source: "heuristic",
    };
  }
}

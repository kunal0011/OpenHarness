import type { PermissionDecision } from "@harness/core";
import type { AnyTool } from "@harness/tools";

/** Numeric rank for non-escalating permission comparison: deny < ask < allow. */
const DECISION_RANK: Record<PermissionDecision, number> = {
  deny: 0,
  ask: 1,
  allow: 2,
};

/** Optional argument pattern matcher on a specific argument field. */
export interface PermissionArgPattern {
  field: string;
  pattern: string | RegExp;
}

/** Rule evaluated by {@link PermissionEngine} in last-match-wins order. */
export interface PermissionRule {
  /** Exact tool name, `"*"` wildcard, or glob pattern using `*`. */
  tool: string;
  decision: PermissionDecision;
  argPattern?: PermissionArgPattern;
  match?: (args: Record<string, unknown>, tool: PermissionToolTarget) => boolean;
  reason?: string;
}

/** Minimal tool shape accepted by {@link PermissionEngine.evaluate}. */
export type PermissionToolTarget =
  | AnyTool
  | {
      name: string;
      permission?: PermissionDecision;
    };

/** Detailed result returned by {@link PermissionEngine.evaluateDetailed}. */
export interface PermissionEvaluation {
  decision: PermissionDecision;
  matchedRule?: PermissionRule;
  clampedByCeiling: boolean;
  reason: string;
}

export interface PermissionEngineOptions {
  rules?: PermissionRule[];
  /** Default decision when no rule matches and tool has no declared permission. Defaults to `"ask"`. */
  defaultDecision?: PermissionDecision;
}

/** Clamp a permission decision so it never exceeds `ceiling` (`deny < ask < allow`). */
export function clampPermission(
  decision: PermissionDecision,
  ceiling?: PermissionDecision,
): PermissionDecision {
  if (!ceiling) {
    return decision;
  }
  return DECISION_RANK[decision] <= DECISION_RANK[ceiling] ? decision : ceiling;
}

function matchesToolPattern(pattern: string, toolName: string): boolean {
  if (pattern === "*") {
    return true;
  }
  if (!pattern.includes("*")) {
    return pattern === toolName;
  }
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(toolName);
}

function matchesArgPattern(
  argPattern: PermissionArgPattern,
  args: Record<string, unknown>,
): boolean {
  const value = args[argPattern.field];
  if (value === undefined || value === null) {
    return false;
  }
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof argPattern.pattern === "string") {
    return text.includes(argPattern.pattern);
  }
  // Reset lastIndex for global/sticky regexes
  argPattern.pattern.lastIndex = 0;
  return argPattern.pattern.test(text);
}

/**
 * Fail-closed permission engine with last-match-wins rule precedence
 * and non-escalating ceiling enforcement (`deny < ask < allow`).
 */
export class PermissionEngine {
  private rules: PermissionRule[];
  private readonly defaultDecision: PermissionDecision;

  constructor(options: PermissionEngineOptions = {}) {
    this.rules = [...(options.rules ?? [])];
    this.defaultDecision = options.defaultDecision ?? "ask";
  }

  addRule(rule: PermissionRule): void {
    this.rules.push(rule);
  }

  setRules(rules: PermissionRule[]): void {
    this.rules = [...rules];
  }

  getRules(): readonly PermissionRule[] {
    return this.rules;
  }

  evaluate(
    tool: PermissionToolTarget,
    args: Record<string, unknown> = {},
    ceiling?: PermissionDecision,
  ): PermissionDecision {
    return this.evaluateDetailed(tool, args, ceiling).decision;
  }

  evaluateDetailed(
    tool: PermissionToolTarget,
    args: Record<string, unknown> = {},
    ceiling?: PermissionDecision,
  ): PermissionEvaluation {
    let matchedRule: PermissionRule | undefined;
    let baseDecision: PermissionDecision | undefined;
    let reason = "";

    // Last-match-wins: scan from the end of the rule list
    for (let i = this.rules.length - 1; i >= 0; i--) {
      const rule = this.rules[i];
      if (!rule) {
        continue;
      }
      if (!matchesToolPattern(rule.tool, tool.name)) {
        continue;
      }
      if (rule.argPattern && !matchesArgPattern(rule.argPattern, args)) {
        continue;
      }
      if (rule.match) {
        try {
          if (!rule.match(args, tool)) {
            continue;
          }
        } catch {
          // Fail-closed if a rule predicate throws
          const clamped = clampPermission("deny", ceiling);
          return {
            decision: clamped,
            matchedRule: rule,
            clampedByCeiling: clamped !== "deny",
            reason: "Permission rule predicate threw; failing closed to deny",
          };
        }
      }

      matchedRule = rule;
      baseDecision = rule.decision;
      reason = rule.reason ?? `Matched permission rule for "${rule.tool}"`;
      break;
    }

    if (!baseDecision) {
      baseDecision = tool.permission ?? this.defaultDecision;
      reason = tool.permission
        ? `Using tool default permission "${tool.permission}"`
        : `No rule matched; using fail-closed default "${this.defaultDecision}"`;
    }

    const finalDecision = clampPermission(baseDecision, ceiling);
    return {
      decision: finalDecision,
      matchedRule,
      clampedByCeiling: finalDecision !== baseDecision,
      reason,
    };
  }
}

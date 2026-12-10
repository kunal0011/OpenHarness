import type {
  ApprovalMode,
  EventBus,
  PermissionDecision,
  SessionId,
} from "@harness/core";
import type { AnyTool } from "@harness/tools";
import {
  DenialCircuitBreaker,
  SafetyReviewer,
  type TwoStageXmlSafetyClassifier,
} from "./safety-reviewer";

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

export type PermissionGrantScope =
  | "allow_once"
  | "allow_session"
  | "allow_tool_prefix"
  | "always_deny";

export interface PermissionGrantRecord {
  id: string;
  sessionId: string | null;
  agentId: string | null;
  toolPattern: string;
  scope: PermissionGrantScope;
  decision: PermissionDecision;
  createdAt: number;
  expiresAt: number | null;
}

export interface UpsertPermissionGrantInput {
  id?: string;
  sessionId?: string | null;
  agentId?: string | null;
  toolPattern: string;
  scope: PermissionGrantScope;
  decision: PermissionDecision;
  createdAt?: number;
  expiresAt?: number | null;
}

/** Structural persistence contract matching `SqliteStore` permission grant methods. */
export interface PermissionGrantStoreLike {
  upsertPermissionGrant(input: UpsertPermissionGrantInput): PermissionGrantRecord;
  listPermissionGrants(filter?: {
    sessionId?: string;
    agentId?: string;
  }): PermissionGrantRecord[];
  revokePermissionGrant(id: string): boolean;
  clearSessionGrants(sessionId: string): number;
}

/** Error thrown when an approval mode transition is disallowed by policy or killswitches. */
export class ApprovalPolicyError extends Error {
  readonly code: string;

  constructor(message: string, code = "APPROVAL_POLICY_ERROR") {
    super(message);
    this.name = "ApprovalPolicyError";
    this.code = code;
  }
}

export interface ApprovalPolicyEngineOptions {
  permissionEngine?: PermissionEngine;
  safetyReviewer?: SafetyReviewer;
  xmlClassifier?: TwoStageXmlSafetyClassifier;
  circuitBreaker?: DenialCircuitBreaker;
  grantStore?: PermissionGrantStoreLike;
  eventBus?: EventBus;
  initialMode?: ApprovalMode;
  sandboxActive?: boolean;
  disableFullAuto?: boolean;
  disableClassifierAuto?: boolean;
  agentAllowlists?: Record<string, string[]>;
}

export interface ApprovalEvaluateInput {
  tool: PermissionToolTarget;
  args: Record<string, unknown>;
  ceiling?: PermissionDecision;
  sessionId?: SessionId;
  agentId?: string;
  userMessages?: readonly string[];
}

export type ApprovalDecisionSource =
  | "permission_engine"
  | "grant_store"
  | "protected_path"
  | "agent_allowlist"
  | "xml_classifier"
  | "safety_reviewer"
  | "circuit_breaker"
  | "full_auto"
  | "fail_closed";

export interface ApprovalPolicyEvaluation {
  decision: PermissionDecision;
  mode: ApprovalMode;
  reason: string;
  source: ApprovalDecisionSource;
  clampedByCeiling: boolean;
  circuitBreakerTripped?: boolean;
  matchedGrant?: PermissionGrantRecord;
}

const PROTECTED_PATH_PATTERN = /(^|[\\/])\.(git|harness)([\\/]|$)/i;

function isReadOnlyTarget(
  tool: PermissionToolTarget,
  args: Record<string, unknown>,
): boolean {
  const candidate = tool as Partial<AnyTool>;
  if (typeof candidate.isReadOnlyInput === "function") {
    try {
      return candidate.isReadOnlyInput(args);
    } catch {
      return false;
    }
  }
  return candidate.isReadOnly === true;
}

function collectArgStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectArgStrings(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectArgStrings(v, out, depth + 1);
    }
  }
}

function targetsProtectedPath(
  tool: PermissionToolTarget,
  args: Record<string, unknown>,
): boolean {
  if (isReadOnlyTarget(tool, args)) {
    return false;
  }
  const strings: string[] = [];
  collectArgStrings(args, strings);
  for (const text of strings) {
    // Check path tokens as well as raw string for shell commands mentioning .git/ or .harness/
    const tokens = text.split(/\s+/);
    for (const token of tokens) {
      const cleaned = token.replace(/^['"]|['"]$/g, "");
      if (PROTECTED_PATH_PATTERN.test(cleaned)) {
        return true;
      }
    }
    if (PROTECTED_PATH_PATTERN.test(text)) {
      return true;
    }
  }
  return false;
}

function matchesGrantPattern(
  grant: PermissionGrantRecord,
  toolName: string,
): boolean {
  if (
    grant.scope === "allow_tool_prefix" &&
    !grant.toolPattern.includes("*")
  ) {
    return (
      toolName === grant.toolPattern ||
      toolName.startsWith(grant.toolPattern)
    );
  }
  return matchesToolPattern(grant.toolPattern, toolName);
}

/**
 * 4-mode fail-closed approval policy orchestrator (`manual`, `agent_auto`,
 * `classifier_auto`, `full_auto`) combining `PermissionEngine`, scoped
 * `PermissionGrantStoreLike`, protected-path guardrails, `TwoStageXmlSafetyClassifier`,
 * `SafetyReviewer`, and `DenialCircuitBreaker`.
 */
export class ApprovalPolicyEngine {
  private readonly permissionEngine: PermissionEngine;
  private readonly safetyReviewer: SafetyReviewer;
  private readonly xmlClassifier?: TwoStageXmlSafetyClassifier;
  private readonly circuitBreaker: DenialCircuitBreaker;
  private readonly grantStore?: PermissionGrantStoreLike;
  private readonly eventBus?: EventBus;
  private readonly disableFullAuto: boolean;
  private readonly disableClassifierAuto: boolean;
  private readonly agentAllowlists: Record<string, string[]>;

  private sandboxActive: boolean;
  private mode: ApprovalMode;

  constructor(options: ApprovalPolicyEngineOptions = {}) {
    this.permissionEngine = options.permissionEngine ?? new PermissionEngine();
    this.safetyReviewer = options.safetyReviewer ?? new SafetyReviewer();
    this.xmlClassifier = options.xmlClassifier;
    this.circuitBreaker = options.circuitBreaker ?? new DenialCircuitBreaker();
    this.grantStore = options.grantStore;
    this.eventBus = options.eventBus;
    this.sandboxActive = options.sandboxActive ?? false;
    this.disableFullAuto = options.disableFullAuto ?? false;
    this.disableClassifierAuto = options.disableClassifierAuto ?? false;
    this.agentAllowlists = options.agentAllowlists ?? {};

    const initial = options.initialMode ?? "manual";
    this.assertModeAllowed(initial);
    this.mode = initial;
  }

  getMode(): ApprovalMode {
    return this.mode;
  }

  isSandboxActive(): boolean {
    return this.sandboxActive;
  }

  private assertModeAllowed(mode: ApprovalMode): void {
    if (mode === "full_auto") {
      if (this.disableFullAuto) {
        throw new ApprovalPolicyError(
          'Approval mode "full_auto" is disabled by policy killswitch',
          "FULL_AUTO_DISABLED",
        );
      }
      if (!this.sandboxActive) {
        throw new ApprovalPolicyError(
          'Approval mode "full_auto" requires an active sandbox (sandboxActive=true)',
          "SANDBOX_REQUIRED",
        );
      }
    }
    if (mode === "classifier_auto" && this.disableClassifierAuto) {
      throw new ApprovalPolicyError(
        'Approval mode "classifier_auto" is disabled by policy killswitch',
        "CLASSIFIER_AUTO_DISABLED",
      );
    }
  }

  private emitModeChanged(
    sessionId: SessionId | undefined,
    mode: ApprovalMode,
    previousMode: ApprovalMode,
    reason?: string,
  ): void {
    if (!sessionId || !this.eventBus) return;
    this.eventBus.emit({
      type: "mode.changed",
      sessionId,
      mode,
      previousMode,
      reason,
      timestamp: Date.now(),
    });
  }

  setMode(mode: ApprovalMode, sessionId?: SessionId, reason?: string): void {
    this.assertModeAllowed(mode);
    const previousMode = this.mode;
    this.mode = mode;
    if (mode !== previousMode) {
      this.emitModeChanged(sessionId, mode, previousMode, reason);
    }
  }

  setSandboxActive(active: boolean, sessionId?: SessionId): void {
    this.sandboxActive = active;
    if (!active && this.mode === "full_auto") {
      const previousMode = this.mode;
      this.mode = "manual";
      this.emitModeChanged(
        sessionId,
        "manual",
        previousMode,
        "Sandbox deactivated; downgraded from full_auto to manual",
      );
    }
  }

  private makeResult(
    baseDecision: PermissionDecision,
    ceiling: PermissionDecision | undefined,
    source: ApprovalDecisionSource,
    reason: string,
    extra?: {
      circuitBreakerTripped?: boolean;
      matchedGrant?: PermissionGrantRecord;
    },
  ): ApprovalPolicyEvaluation {
    const decision = clampPermission(baseDecision, ceiling);
    return {
      decision,
      mode: this.mode,
      reason,
      source,
      clampedByCeiling: decision !== baseDecision,
      circuitBreakerTripped: extra?.circuitBreakerTripped,
      matchedGrant: extra?.matchedGrant,
    };
  }

  private findApplicableGrants(
    toolName: string,
    sessionId?: SessionId,
    agentId?: string,
  ): PermissionGrantRecord[] {
    if (!this.grantStore) return [];
    const now = Date.now();
    return this.grantStore.listPermissionGrants().filter((grant) => {
      if (grant.expiresAt !== null && grant.expiresAt <= now) {
        return false;
      }
      if (grant.sessionId !== null && grant.sessionId !== sessionId) {
        return false;
      }
      if (grant.agentId !== null && grant.agentId !== agentId) {
        return false;
      }
      return matchesGrantPattern(grant, toolName);
    });
  }

  async evaluate(input: ApprovalEvaluateInput): Promise<ApprovalPolicyEvaluation> {
    const { tool, args, ceiling, sessionId, agentId, userMessages } = input;

    // 1. Respect hard ceiling or explicit tool/rule "deny" first in all modes.
    const ruleEval = this.permissionEngine.evaluateDetailed(tool, args, ceiling);
    if (
      ruleEval.decision === "deny" ||
      ruleEval.matchedRule?.decision === "deny" ||
      tool.permission === "deny"
    ) {
      return this.makeResult(
        "deny",
        ceiling,
        "permission_engine",
        ruleEval.reason,
      );
    }

    // 2. Check persisted grant store for always_deny before any allow path.
    const grants = this.findApplicableGrants(tool.name, sessionId, agentId);
    const denyGrant = grants.find(
      (g) => g.scope === "always_deny" || g.decision === "deny",
    );
    if (denyGrant) {
      return this.makeResult(
        "deny",
        ceiling,
        "grant_store",
        `Blocked by "${denyGrant.scope}" grant (${denyGrant.toolPattern})`,
        { matchedGrant: denyGrant },
      );
    }

    // 3. Protected path guardrails (.git/, .harness/ writes never auto-approved).
    if (targetsProtectedPath(tool, args)) {
      return this.makeResult(
        "ask",
        ceiling,
        "protected_path",
        `Protected path write (.git/ or .harness/) requires explicit approval for "${tool.name}"`,
      );
    }

    // 4. Persisted allow grants (session / prefix / one-time).
    const persistentAllow = grants.find(
      (g) =>
        (g.scope === "allow_session" || g.scope === "allow_tool_prefix") &&
        g.decision === "allow",
    );
    if (persistentAllow) {
      return this.makeResult(
        "allow",
        ceiling,
        "grant_store",
        `Approved by "${persistentAllow.scope}" grant (${persistentAllow.toolPattern})`,
        { matchedGrant: persistentAllow },
      );
    }

    const onceAllow = grants.find(
      (g) => g.scope === "allow_once" && g.decision === "allow",
    );
    if (onceAllow) {
      if (clampPermission("allow", ceiling) === "allow") {
        this.grantStore?.revokePermissionGrant(onceAllow.id);
      }
      return this.makeResult(
        "allow",
        ceiling,
        "grant_store",
        `Approved once by "allow_once" grant (${onceAllow.toolPattern})`,
        { matchedGrant: onceAllow },
      );
    }

    // 5. Mode-specific policy evaluation.
    switch (this.mode) {
      case "manual": {
        return this.makeResult(
          ruleEval.decision,
          ceiling,
          "permission_engine",
          ruleEval.reason,
        );
      }

      case "agent_auto": {
        if (ruleEval.decision === "allow") {
          return this.makeResult(
            "allow",
            ceiling,
            "permission_engine",
            ruleEval.reason,
          );
        }
        const patterns = agentId ? (this.agentAllowlists[agentId] ?? []) : [];
        const matched = patterns.some((pattern) =>
          matchesToolPattern(pattern, tool.name),
        );
        if (matched) {
          return this.makeResult(
            "allow",
            ceiling,
            "agent_allowlist",
            `Auto-approved for agent "${agentId}" allowlist`,
          );
        }
        return this.makeResult(
          "ask",
          ceiling,
          "permission_engine",
          `Tool "${tool.name}" is not in agent "${agentId ?? "unknown"}" allowlist`,
        );
      }

      case "classifier_auto": {
        if (isReadOnlyTarget(tool, args) || ruleEval.decision === "allow") {
          return this.makeResult(
            "allow",
            ceiling,
            "permission_engine",
            `Fast-pathed safe/read-only tool "${tool.name}"`,
          );
        }

        const safetyVerdict = this.xmlClassifier
          ? await this.xmlClassifier.classify({
              userMessages: userMessages ?? [],
              toolName: tool.name,
              args,
            })
          : await this.safetyReviewer.review(tool, args);

        const allowed = safetyVerdict.safe && safetyVerdict.decision === "allow";
        const breaker = this.circuitBreaker.recordDecision(allowed);

        if (breaker.tripped) {
          const previousMode = this.mode;
          this.mode = "manual";
          this.emitModeChanged(
            sessionId,
            "manual",
            previousMode,
            breaker.reason,
          );
          return this.makeResult(
            "deny",
            ceiling,
            "circuit_breaker",
            breaker.reason ?? "Denial circuit breaker tripped; downgraded to manual",
            { circuitBreakerTripped: true },
          );
        }

        if (!allowed) {
          return this.makeResult(
            "deny",
            ceiling,
            this.xmlClassifier ? "xml_classifier" : "safety_reviewer",
            safetyVerdict.reason,
          );
        }

        return this.makeResult(
          "allow",
          ceiling,
          this.xmlClassifier ? "xml_classifier" : "safety_reviewer",
          safetyVerdict.reason,
        );
      }

      case "full_auto": {
        if (!this.sandboxActive) {
          const previousMode = this.mode;
          this.mode = "manual";
          this.emitModeChanged(
            sessionId,
            "manual",
            previousMode,
            "Sandbox inactive in full_auto; failing closed to manual",
          );
          return this.makeResult(
            ruleEval.decision,
            ceiling,
            "fail_closed",
            "Sandbox inactive in full_auto; failed closed to manual",
          );
        }
        return this.makeResult(
          "allow",
          ceiling,
          "full_auto",
          `Auto-approved "${tool.name}" in sandboxed full_auto mode`,
        );
      }
    }
  }
}

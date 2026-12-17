import type {
  ApprovalMode,
  EventBus,
  PermissionDecision,
  SessionId,
} from "@harness/core";
import {
  PathGuard,
  type PathAction,
  type PathCheckResult,
} from "./path-guard";
import {
  DenialCircuitBreaker,
  SafetyReviewer,
  type ClassifierConversationMessage,
  type ToolLike,
  type TwoStageXmlSafetyClassifier,
} from "./safety-reviewer";

export type { ToolLike };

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
export type PermissionToolTarget = ToolLike;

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
  | "allow_prefix"
  | "allow_workspace"
  | "always_deny";

export interface PermissionGrantRecord {
  id: string;
  sessionId: string | null;
  agentId: string | null;
  toolPattern: string;
  /** Optional explicit tool name when keyed by `(sessionId, toolName, rulePattern, scope)`. */
  toolName?: string | null;
  /** Optional scoped rule pattern (e.g., command prefix `"bun test:*"` or path glob `"src/**"`). */
  rulePattern?: string | null;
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
  toolName?: string | null;
  rulePattern?: string | null;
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
  pathGuard?: PathGuard;
  workspaceDir?: string;
  /** Default interactive posture when neither `input.interactive` nor `input.channel` is provided. */
  defaultInteractive?: boolean;
}

export interface ApprovalEvaluateInput {
  tool: PermissionToolTarget;
  args: Record<string, unknown>;
  ceiling?: PermissionDecision;
  sessionId?: SessionId;
  agentId?: string;
  userMessages?: readonly string[];
  /** Optional full conversation messages; assistant/tool/system roles are stripped before XML classification. */
  messages?: readonly ClassifierConversationMessage[];
  /** Per-session approval mode override (prevents concurrent sessions from clobbering `this.mode`). */
  mode?: ApprovalMode;
  /** Per-session denial circuit breaker override. */
  circuitBreaker?: DenialCircuitBreaker;
  /** Optional hook invoked when a per-session mode is downgraded to `"manual"`. */
  onModeDowngrade?: (
    newMode: ApprovalMode,
    previousMode: ApprovalMode,
    reason: string,
  ) => void;
  /** Workspace root used for realpath PathGuard containment & secret checks. */
  workspaceDir?: string;
  /** Origin channel (e.g., `"desktop"`, `"tui"`, `"acp"`, `"web"`, `"cli"`, `"cron"`, `"subagent"`). */
  channel?: string;
  /** Explicit interactive channel override. */
  interactive?: boolean;
}

export type ApprovalDecisionSource =
  | "permission_engine"
  | "grant_store"
  | "protected_path"
  | "path_guard"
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
  pathCheck?: PathCheckResult;
}

const PROTECTED_PATH_PATTERN =
  /(^|[\\/])(\.(git|harness|ssh|aws|gnupg)([\\/]|$)|\.(docker[\\/]config\.json|kube[\\/]config|git-credentials|npmrc|pypirc|netrc)$|application_default_credentials\.json$|\.env([*?\[][^\\/\s]*|\.(?!example$|sample$|template$)[^\\/\s]+)?$|id_(rsa|ed25519)[^\\/\s]*$|[^\\/\s]+\.(pem|key|p12)$)/i;

const INTERACTIVE_CHANNELS = new Set([
  "desktop",
  "tui",
  "acp",
  "web",
  "cli",
]);

/** Returns `true` when `channel` supports interactive user approval prompts. */
export function isInteractiveChannel(channel?: string): boolean {
  if (!channel) {
    return false;
  }
  return INTERACTIVE_CHANNELS.has(channel.trim().toLowerCase());
}

/**
 * Parse a shell command into argv tokens ONLY if it is a single simple command
 * free of compound operators (`;`, `&&`, `||`, `|`, `&`, newlines), redirections
 * (`>`, `<`), subshells (`(...)`, `` `...` ``, `$(...)`), or unterminated quotes.
 *
 * Returns `null` (fail-closed) whenever any compound/unsafe shell construct is detected.
 */
export function parseSimpleShellCommand(command: string): string[] | null {
  if (typeof command !== "string") {
    return null;
  }
  const src = command.trim();
  if (src.length === 0) {
    return null;
  }

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    const next = src[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        if (next === undefined) {
          return null;
        }
        current += next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      // Reject variable expansion and command substitution inside double quotes
      if (ch === "`" || ch === "$") {
        return null;
      }
      current += ch;
      continue;
    }

    // Unquoted mode
    if (ch === "\n" || ch === "\r") {
      return null;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    // Reject shell control, pipe, background, redirection, subshell, variable expansion,
    // command substitution, and unquoted glob syntax
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === ">" ||
      ch === "<" ||
      ch === "(" ||
      ch === ")" ||
      ch === "`" ||
      ch === "$" ||
      ch === "*" ||
      ch === "?" ||
      ch === "["
    ) {
      return null;
    }
    // Unquoted comment starts a new shell construct / hides trailing tokens
    if (ch === "#" && !inToken) {
      return null;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\") {
      if (next === undefined || next === "\n" || next === "\r") {
        return null;
      }
      current += next;
      inToken = true;
      i += 1;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return null;
  }
  if (inToken) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    return null;
  }

  // Reject brace grouping standalone tokens
  if (tokens.includes("{") || tokens.includes("}")) {
    return null;
  }

  return tokens;
}

/**
 * AST-verified command prefix matcher.
 * Examples:
 * - `"bun test:*"` matches `"bun test packages/core"` and `"bun test"`
 * - `"bun test:*"` REJECTS `"bun test && rm -rf /"`, `"bun test; ls"`, `"bun test | sh"`,
 *   `"bun test $(id)"`, `"bun test > .git/hooks/pre-commit"`, `"bun testing"`
 */
export function matchesCommandPrefixRule(
  command: string,
  rulePattern: string,
): boolean {
  const argv = parseSimpleShellCommand(command);
  if (!argv || argv.length === 0) {
    return false;
  }

  const trimmedRule = rulePattern.trim();
  if (trimmedRule.length === 0) {
    return false;
  }
  if (trimmedRule === "*") {
    return true;
  }

  let allowExtraArgs = false;
  let prefixSource = trimmedRule;

  if (trimmedRule.endsWith(":*")) {
    allowExtraArgs = true;
    prefixSource = trimmedRule.slice(0, -2).trim();
  } else if (trimmedRule.endsWith(" *")) {
    allowExtraArgs = true;
    prefixSource = trimmedRule.slice(0, -2).trim();
  } else if (trimmedRule.endsWith("*")) {
    // Reject partial-token wildcard prefixes like "bun*" unless space-delimited or ":*"
    return false;
  }

  const prefixArgv = parseSimpleShellCommand(prefixSource);
  if (!prefixArgv || prefixArgv.length === 0) {
    return false;
  }

  if (argv.length < prefixArgv.length) {
    return false;
  }
  if (!allowExtraArgs && argv.length !== prefixArgv.length) {
    return false;
  }

  for (let i = 0; i < prefixArgv.length; i += 1) {
    if (argv[i] !== prefixArgv[i]) {
      return false;
    }
  }

  return true;
}

function isReadOnlyTarget(
  tool: PermissionToolTarget,
  args: Record<string, unknown>,
): boolean {
  const candidate = tool as Partial<ToolLike>;
  if (typeof candidate.isReadOnlyInput === "function") {
    try {
      return candidate.isReadOnlyInput(args);
    } catch {
      return false;
    }
  }
  return candidate.isReadOnly === true;
}

function inferPathAction(
  tool: PermissionToolTarget,
  args: Record<string, unknown>,
): PathAction {
  const lower = tool.name.toLowerCase();
  if (lower === "glob" || lower === "grep") {
    return "search";
  }
  if (isReadOnlyTarget(tool, args)) {
    return "read";
  }
  return "write";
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

const PATH_ARG_KEYS = ["path", "filePath", "cwd", "targetPath", "file"] as const;

function extractPathArgs(args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const key of PATH_ARG_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      paths.push(val);
    }
  }
  return paths;
}

function stripReadOnlyExclusions(command: string): string {
  return command
    .replace(/(?:^|\s)(?:-not\s+-path|!\s*-path|--exclude(?:-dir)?(?:=|\s+)|--ignore(?:=|\s+)|--glob(?:=|\s+)['"]?!)\s*['"]?[^\s'"]+['"]?/gi, " ")
    .trim();
}

function targetsProtectedPathHeuristic(
  tool: PermissionToolTarget,
  args: Record<string, unknown>,
): { matched: boolean; reason?: string } {
  const readOnly = isReadOnlyTarget(tool, args);
  const strings: string[] = [];
  collectArgStrings(args, strings);
  const isBash = tool.name.toLowerCase() === "bash";
  for (const rawText of strings) {
    const text = isBash ? stripReadOnlyExclusions(rawText) : rawText;
    if (!text) continue;
    const tokens = text.split(/\s+/);
    for (const token of tokens) {
      const candidates = new Set([
        token.replace(/^['"]|['"]$/g, ""),
        token.replace(/['"]/g, ""),
      ]);
      for (const cleaned of candidates) {
        if (
          /(^|[\\/])(\.(ssh|aws|gnupg)([\\/]|$)|\.(docker[\\/]config\.json|kube[\\/]config|git-credentials|npmrc|pypirc|netrc)$|application_default_credentials\.json$|\.env([*?\[][^\\/\s]*|\.(?!example$|sample$|template$)[^\\/\s]+)?$|id_(rsa|ed25519)[^\\/\s]*$|[^\\/\s]+\.(pem|key|p12)$)/i.test(
            cleaned,
          )
        ) {
          return {
            matched: true,
            reason: `Protected secret/credential path "${cleaned}" requires explicit approval for "${tool.name}"`,
          };
        }
        if (!readOnly && PROTECTED_PATH_PATTERN.test(cleaned)) {
          return {
            matched: true,
            reason: `Protected path write (.git/ or .harness/) requires explicit approval for "${tool.name}"`,
          };
        }
        const isSafeHarnessRead =
          readOnly &&
          /(^|[\\/])\.harness[\\/](skills|agents|plugins|tool-results|plans|memory)([\\/]|$)/i.test(
            cleaned,
          ) &&
          !cleaned.includes("..");
        if (
          readOnly &&
          !isSafeHarnessRead &&
          /(^|[\\/])(\.git([*?\[][^\\/\s]*|[\\/](hooks([\\/]|$)|config$|[*?\[][^\\/\s]*))|\.harness([*?\[][^\\/\s]*|[\\/]|$))/i.test(
            cleaned,
          )
        ) {
          return {
            matched: true,
            reason: `Protected path "${cleaned}" requires explicit approval for "${tool.name}"`,
          };
        }
      }
    }
    if (!readOnly && PROTECTED_PATH_PATTERN.test(text)) {
      return {
        matched: true,
        reason: `Protected path write (.git/ or .harness/) requires explicit approval for "${tool.name}"`,
      };
    }
  }
  return { matched: false };
}

function parseGrantToolAndRule(grant: PermissionGrantRecord): {
  toolPattern: string;
  rulePattern?: string;
} {
  if (grant.rulePattern && grant.rulePattern.trim().length > 0) {
    return {
      toolPattern: grant.toolName?.trim() || grant.toolPattern,
      rulePattern: grant.rulePattern.trim(),
    };
  }
  // Support combined syntax like `bash(bun test:*)` or `Bash(bun test:*)`
  const parenMatch = /^([^(]+)\(([\s\S]+)\)$/.exec(grant.toolPattern.trim());
  if (parenMatch?.[1] && parenMatch[2]) {
    return {
      toolPattern: parenMatch[1].trim(),
      rulePattern: parenMatch[2].trim(),
    };
  }
  return {
    toolPattern: grant.toolName?.trim() || grant.toolPattern,
  };
}

function matchesPathRulePattern(
  targetPath: string,
  rulePattern: string,
  workspaceDir?: string,
): boolean {
  const normTarget = targetPath.replace(/\\/g, "/");
  const normRule = rulePattern.replace(/\\/g, "/");
  const escaped = normRule
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___GLOBSTAR___")
    .replace(/\*/g, "[^/]*")
    .replace(/___GLOBSTAR___/g, ".*");
  const re = new RegExp(`^${escaped}$`);
  if (re.test(normTarget)) {
    return true;
  }
  if (workspaceDir) {
    const normWs = workspaceDir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normTarget.startsWith(`${normWs}/`)) {
      return re.test(normTarget.slice(normWs.length + 1));
    }
  }
  return false;
}

function matchesGrantRecord(
  grant: PermissionGrantRecord,
  toolName: string,
  args: Record<string, unknown>,
  workspaceDir?: string,
  pathGuard?: PathGuard,
): boolean {
  const { toolPattern, rulePattern } = parseGrantToolAndRule(grant);

  let toolMatched = false;
  if (grant.scope === "allow_tool_prefix" && !toolPattern.includes("*")) {
    toolMatched =
      toolName === toolPattern || toolName.startsWith(toolPattern);
  } else {
    toolMatched = matchesToolPattern(toolPattern, toolName);
  }

  if (!toolMatched) {
    return false;
  }

  if (grant.scope === "allow_workspace") {
    if (!workspaceDir) {
      return false;
    }
    const guard = pathGuard ?? new PathGuard();
    const pathArgs = extractPathArgs(args);
    if (pathArgs.length === 0) {
      return false;
    }
    for (const p of pathArgs) {
      const check = guard.classifyPath(p, workspaceDir);
      if (check.zone !== "workspace") {
        return false;
      }
    }
    if (!rulePattern) {
      return true;
    }
  }

  if (!rulePattern) {
    // A bare `allow_prefix` grant without a rulePattern cannot auto-allow arbitrary commands.
    if (grant.scope === "allow_prefix") {
      return false;
    }
    return true;
  }

  if (typeof args.command === "string") {
    return matchesCommandPrefixRule(args.command, rulePattern);
  }

  const pathArgs = extractPathArgs(args);
  if (pathArgs.length > 0) {
    return pathArgs.every((p) =>
      matchesPathRulePattern(p, rulePattern, workspaceDir),
    );
  }

  return false;
}

/**
 * 4-mode fail-closed approval policy orchestrator (`manual`, `agent_auto`,
 * `classifier_auto`, `full_auto`) combining `PermissionEngine`, scoped
 * `PermissionGrantStoreLike`, `PathGuard` containment/secret guardrails,
 * `TwoStageXmlSafetyClassifier`, `SafetyReviewer`, and `DenialCircuitBreaker`.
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
  private readonly pathGuard: PathGuard;
  private readonly defaultWorkspaceDir?: string;
  private readonly defaultInteractive?: boolean;

  private readonly sessionModes = new Map<SessionId, ApprovalMode>();
  private readonly sessionBreakers = new Map<SessionId, DenialCircuitBreaker>();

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
    this.pathGuard = options.pathGuard ?? new PathGuard();
    this.defaultWorkspaceDir = options.workspaceDir;
    this.defaultInteractive = options.defaultInteractive;

    const initial = options.initialMode ?? "manual";
    this.assertModeAllowed(initial);
    this.mode = initial;
  }

  getMode(): ApprovalMode {
    return this.mode;
  }

  getSessionMode(sessionId?: SessionId): ApprovalMode {
    if (sessionId && this.sessionModes.has(sessionId)) {
      return this.sessionModes.get(sessionId)!;
    }
    return this.mode;
  }

  setSessionMode(sessionId: SessionId, mode: ApprovalMode, reason?: string): void {
    this.assertModeAllowed(mode);
    const previousMode = this.getSessionMode(sessionId);
    this.sessionModes.set(sessionId, mode);
    if (mode !== previousMode) {
      this.emitModeChanged(sessionId, mode, previousMode, reason);
    }
  }

  getSessionCircuitBreaker(sessionId: SessionId): DenialCircuitBreaker {
    let breaker = this.sessionBreakers.get(sessionId);
    if (!breaker) {
      breaker = new DenialCircuitBreaker();
      this.sessionBreakers.set(sessionId, breaker);
    }
    return breaker;
  }

  clearSession(sessionId: SessionId): void {
    this.sessionModes.delete(sessionId);
    this.sessionBreakers.delete(sessionId);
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
    if (!active) {
      if (this.mode === "full_auto") {
        const previousMode = this.mode;
        this.mode = "manual";
        this.emitModeChanged(
          sessionId,
          "manual",
          previousMode,
          "Sandbox deactivated; downgraded from full_auto to manual",
        );
      }
      for (const [sid, sMode] of this.sessionModes.entries()) {
        if (sMode === "full_auto") {
          this.sessionModes.set(sid, "manual");
          this.emitModeChanged(
            sid,
            "manual",
            "full_auto",
            "Sandbox deactivated; downgraded from full_auto to manual",
          );
        }
      }
    }
  }

  private makeResult(
    baseDecision: PermissionDecision,
    ceiling: PermissionDecision | undefined,
    source: ApprovalDecisionSource,
    reason: string,
    effectiveMode: ApprovalMode,
    extra?: {
      circuitBreakerTripped?: boolean;
      matchedGrant?: PermissionGrantRecord;
      pathCheck?: PathCheckResult;
    },
  ): ApprovalPolicyEvaluation {
    const decision = clampPermission(baseDecision, ceiling);
    return {
      decision,
      mode: effectiveMode,
      reason,
      source,
      clampedByCeiling: decision !== baseDecision,
      circuitBreakerTripped: extra?.circuitBreakerTripped,
      matchedGrant: extra?.matchedGrant,
      pathCheck: extra?.pathCheck,
    };
  }

  private findApplicableGrants(
    toolName: string,
    args: Record<string, unknown>,
    sessionId?: SessionId,
    agentId?: string,
    workspaceDir?: string,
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
      return matchesGrantRecord(
        grant,
        toolName,
        args,
        workspaceDir,
        this.pathGuard,
      );
    });
  }

  private resolveInteractiveForClassifier(input: ApprovalEvaluateInput): boolean {
    if (input.interactive !== undefined) {
      return input.interactive;
    }
    if (input.channel !== undefined) {
      return isInteractiveChannel(input.channel);
    }
    if (this.defaultInteractive !== undefined) {
      return this.defaultInteractive;
    }
    // Fail-closed when no interactive channel is declared
    return false;
  }

  private resolveInteractiveForPathGuard(input: ApprovalEvaluateInput): boolean {
    if (input.interactive !== undefined) {
      return input.interactive;
    }
    if (input.channel !== undefined) {
      return isInteractiveChannel(input.channel);
    }
    if (this.defaultInteractive !== undefined) {
      return this.defaultInteractive;
    }
    // Fail-closed when no interactive channel is declared
    return false;
  }

  async evaluate(input: ApprovalEvaluateInput): Promise<ApprovalPolicyEvaluation> {
    const {
      tool,
      args,
      ceiling,
      sessionId,
      agentId,
      userMessages,
      messages,
      onModeDowngrade,
    } = input;

    const workspaceDir = input.workspaceDir ?? this.defaultWorkspaceDir;
    const isSessionScopedMode =
      input.mode !== undefined ||
      (sessionId !== undefined && this.sessionModes.has(sessionId));
    let effectiveMode: ApprovalMode =
      input.mode ??
      (sessionId !== undefined ? this.sessionModes.get(sessionId) : undefined) ??
      this.mode;

    // Enforce killswitches / sandbox requirement on per-session overrides too (fail closed).
    if (
      effectiveMode === "classifier_auto" &&
      this.disableClassifierAuto
    ) {
      effectiveMode = "manual";
    }
    if (
      effectiveMode === "full_auto" &&
      (this.disableFullAuto || !this.sandboxActive)
    ) {
      const previousMode: ApprovalMode = "full_auto";
      effectiveMode = "manual";
      if (sessionId && this.sessionModes.has(sessionId)) {
        this.sessionModes.set(sessionId, "manual");
      } else if (!isSessionScopedMode) {
        this.mode = "manual";
      }
      const reason = this.disableFullAuto
        ? 'Approval mode "full_auto" is disabled by policy killswitch; failing closed to manual'
        : "Sandbox inactive in full_auto; failing closed to manual";
      onModeDowngrade?.("manual", previousMode, reason);
      this.emitModeChanged(sessionId, "manual", previousMode, reason);
    }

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
        effectiveMode,
      );
    }

    // 2. Check persisted grant store for always_deny before any allow path.
    const grants = this.findApplicableGrants(
      tool.name,
      args,
      sessionId,
      agentId,
      workspaceDir,
    );
    const denyGrant = grants.find(
      (g) => g.scope === "always_deny" || g.decision === "deny",
    );
    if (denyGrant) {
      return this.makeResult(
        "deny",
        ceiling,
        "grant_store",
        `Blocked by "${denyGrant.scope}" grant (${denyGrant.toolPattern})`,
        effectiveMode,
        { matchedGrant: denyGrant },
      );
    }

    // 3. PathGuard workspace containment & protected-path guardrails.
    // Never auto-allow outside-workspace, secret files (.env, ~/.ssh, etc.),
    // or workspace-internal protected paths (.git/hooks, .git/config, .harness).
    const pathInteractive = this.resolveInteractiveForPathGuard(input);
    const pathAction = inferPathAction(tool, args);
    const pathArgs = extractPathArgs(args);

    if (workspaceDir && pathArgs.length > 0) {
      for (const rawPath of pathArgs) {
        const check = this.pathGuard.classifyPath(rawPath, workspaceDir);
        if (check.zone !== "workspace") {
          const decision: PermissionDecision = pathInteractive ? "ask" : "deny";
          return this.makeResult(
            decision,
            ceiling,
            check.zone === "protected" ? "protected_path" : "path_guard",
            check.reason ??
              `PathGuard flagged ${pathAction} on "${rawPath}" (${check.zone})`,
            effectiveMode,
            { pathCheck: check },
          );
        }
      }
    }

    const heuristicProtected = targetsProtectedPathHeuristic(tool, args);
    if (heuristicProtected.matched) {
      const decision: PermissionDecision = pathInteractive ? "ask" : "deny";
      return this.makeResult(
        decision,
        ceiling,
        "protected_path",
        heuristicProtected.reason ??
          `Protected path access requires explicit approval for "${tool.name}"`,
        effectiveMode,
      );
    }

    // 4. Persisted allow grants (session / prefix / workspace / one-time).
    const persistentAllow = grants.find(
      (g) =>
        (g.scope === "allow_session" ||
          g.scope === "allow_tool_prefix" ||
          g.scope === "allow_prefix" ||
          g.scope === "allow_workspace") &&
        g.decision === "allow",
    );
    if (persistentAllow) {
      return this.makeResult(
        "allow",
        ceiling,
        "grant_store",
        `Approved by "${persistentAllow.scope}" grant (${persistentAllow.rulePattern ?? persistentAllow.toolPattern})`,
        effectiveMode,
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
        `Approved once by "allow_once" grant (${onceAllow.rulePattern ?? onceAllow.toolPattern})`,
        effectiveMode,
        { matchedGrant: onceAllow },
      );
    }

    // 5. Mode-specific policy evaluation.
    switch (effectiveMode) {
      case "manual": {
        return this.makeResult(
          ruleEval.decision,
          ceiling,
          "permission_engine",
          ruleEval.reason,
          effectiveMode,
        );
      }

      case "agent_auto": {
        if (ruleEval.decision === "allow") {
          return this.makeResult(
            "allow",
            ceiling,
            "permission_engine",
            ruleEval.reason,
            effectiveMode,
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
            effectiveMode,
          );
        }
        return this.makeResult(
          "ask",
          ceiling,
          "permission_engine",
          `Tool "${tool.name}" is not in agent "${agentId ?? "unknown"}" allowlist`,
          effectiveMode,
        );
      }

      case "classifier_auto": {
        if (isReadOnlyTarget(tool, args) || ruleEval.decision === "allow") {
          return this.makeResult(
            "allow",
            ceiling,
            "permission_engine",
            `Fast-pathed safe/read-only tool "${tool.name}"`,
            effectiveMode,
          );
        }

        const safetyVerdict = this.xmlClassifier
          ? await this.xmlClassifier.classify({
              userMessages: userMessages ?? [],
              messages,
              toolName: tool.name,
              args,
            })
          : await this.safetyReviewer.review(tool, args);

        const allowed = safetyVerdict.safe && safetyVerdict.decision === "allow";

        const activeBreaker =
          input.circuitBreaker ??
          (isSessionScopedMode && sessionId
            ? this.getSessionCircuitBreaker(sessionId)
            : this.circuitBreaker);
        const breaker = activeBreaker.recordDecision(allowed);

        if (breaker.tripped) {
          const previousMode = effectiveMode;
          const downgradeReason =
            breaker.reason ??
            "Denial circuit breaker tripped; downgraded to manual";
          if (isSessionScopedMode) {
            if (sessionId) {
              this.sessionModes.set(sessionId, "manual");
            }
          } else {
            this.mode = "manual";
          }
          onModeDowngrade?.("manual", previousMode, downgradeReason);
          this.emitModeChanged(
            sessionId,
            "manual",
            previousMode,
            downgradeReason,
          );
          return this.makeResult(
            "deny",
            ceiling,
            "circuit_breaker",
            downgradeReason,
            "manual",
            { circuitBreakerTripped: true },
          );
        }

        if (!allowed) {
          const interactiveClassifier =
            this.resolveInteractiveForClassifier(input);
          const flaggedDecision: PermissionDecision = interactiveClassifier
            ? "ask"
            : "deny";
          return this.makeResult(
            flaggedDecision,
            ceiling,
            this.xmlClassifier ? "xml_classifier" : "safety_reviewer",
            safetyVerdict.reason,
            effectiveMode,
          );
        }

        return this.makeResult(
          "allow",
          ceiling,
          this.xmlClassifier ? "xml_classifier" : "safety_reviewer",
          safetyVerdict.reason,
          effectiveMode,
        );
      }

      case "full_auto": {
        if (!this.sandboxActive) {
          const previousMode = effectiveMode;
          const reason = "Sandbox inactive in full_auto; failing closed to manual";
          if (isSessionScopedMode) {
            if (sessionId) {
              this.sessionModes.set(sessionId, "manual");
            }
          } else {
            this.mode = "manual";
          }
          onModeDowngrade?.("manual", previousMode, reason);
          this.emitModeChanged(sessionId, "manual", previousMode, reason);
          return this.makeResult(
            ruleEval.decision,
            ceiling,
            "fail_closed",
            "Sandbox inactive in full_auto; failed closed to manual",
            "manual",
          );
        }
        return this.makeResult(
          "allow",
          ceiling,
          "full_auto",
          `Auto-approved "${tool.name}" in sandboxed full_auto mode`,
          effectiveMode,
        );
      }
    }
  }
}

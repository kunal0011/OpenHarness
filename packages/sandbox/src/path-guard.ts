import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ApprovalMode, PermissionDecision } from "@harness/core";

export type PathZone = "workspace" | "protected" | "outside_workspace";

export type PathAction = "read" | "write" | "search";

export interface PathCheckResult {
  resolvedPath: string;
  zone: PathZone;
  reason?: string;
  matchedRule?: string;
  /** True when the target matched a secret/credential rule (`.env*`, `~/.ssh`, etc.). */
  isSecret?: boolean;
  /** True when the target matched a workspace-internal protected path (`.git/hooks`, `.git/config`, `.harness`). */
  isWorkspaceInternal?: boolean;
}

export interface PathGuardOptions {
  homeDir?: string;
  extraProtectedPatterns?: ReadonlyArray<string | RegExp>;
}

export interface PathAccessOptions {
  /** Whether the current channel can prompt interactively. Defaults to `true`. */
  interactive?: boolean;
  /** Session approval mode governing non-protected in-workspace writes. */
  approvalMode?: ApprovalMode;
}

export interface PathAccessDecision {
  decision: PermissionDecision;
  reason: string;
  check: PathCheckResult;
}

/** Error thrown when a filesystem tool fails closed on a protected or outside-workspace path. */
export class PathGuardError extends Error {
  readonly code: "PATH_GUARD_PROTECTED" | "PATH_GUARD_OUTSIDE_WORKSPACE";
  readonly check: PathCheckResult;
  readonly action: PathAction;

  constructor(check: PathCheckResult, action: PathAction, message?: string) {
    const defaultMsg =
      check.zone === "protected"
        ? `PathGuard blocked ${action} of protected path "${check.resolvedPath}"${check.reason ? `: ${check.reason}` : ""}`
        : `PathGuard blocked ${action} outside workspace "${check.resolvedPath}"${check.reason ? `: ${check.reason}` : ""}`;
    super(message ?? defaultMsg);
    this.name = "PathGuardError";
    this.code =
      check.zone === "protected"
        ? "PATH_GUARD_PROTECTED"
        : "PATH_GUARD_OUTSIDE_WORKSPACE";
    this.check = check;
    this.action = action;
  }
}

/** Safe template `.env.*` filenames that remain readable inside the workspace. */
const SAFE_ENV_FILENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const HOME_SECRET_DIRS = [".ssh", ".aws", ".gnupg"] as const;
const HOME_SECRET_FILES = [
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
] as const;
const HOME_SECRET_SUBPATHS = [
  [".docker", "config.json"],
  [".kube", "config"],
] as const;
const PROTECTED_CERT_EXTENSIONS = [".pem", ".key", ".p12"] as const;

const MAX_SYMLINK_DEPTH = 40;

function toPosixPath(p: string): string {
  return p.split(sep).join("/");
}

function expandTilde(rawPath: string, home: string): string {
  if (rawPath === "~") {
    return home;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(home, rawPath.slice(2));
  }
  return rawPath;
}

function isInsideOrEqual(target: string, dir: string): boolean {
  const rel = relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function getBasename(posixPath: string): string {
  const trimmed = posixPath.endsWith("/") && posixPath.length > 1
    ? posixPath.slice(0, -1)
    : posixPath;
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

/**
 * Resolve a filesystem path to its canonical real path, resolving existing
 * ancestors for non-existent write targets and following dangling symlinks so
 * symlink escapes outside the workspace cannot bypass containment.
 */
export function resolveSafeRealPath(
  targetPath: string,
  baseDir?: string,
  homeDirOverride?: string,
  depth = 0,
): string {
  const home = homeDirOverride ?? homedir();
  const expanded = expandTilde(targetPath, home);
  const absPath = baseDir ? resolve(baseDir, expanded) : resolve(expanded);

  try {
    return realpathSync(absPath);
  } catch {
    // Path does not exist or is a dangling symlink; walk ancestors.
  }

  const remainingSegments: string[] = [];
  let cursor = absPath;

  while (true) {
    // Check if cursor itself is a symlink (including a dangling symlink).
    if (depth < MAX_SYMLINK_DEPTH) {
      try {
        const lstat = lstatSync(cursor);
        if (lstat.isSymbolicLink()) {
          const linkTarget = readlinkSync(cursor);
          const resolvedLink = isAbsolute(linkTarget)
            ? linkTarget
            : resolve(dirname(cursor), linkTarget);
          const realTarget = resolveSafeRealPath(
            resolvedLink,
            undefined,
            home,
            depth + 1,
          );
          return remainingSegments.length > 0
            ? join(realTarget, ...remainingSegments)
            : realTarget;
        }
      } catch {
        // Does not exist yet; continue walking upward.
      }
    }

    try {
      const realAncestor = realpathSync(cursor);
      return remainingSegments.length > 0
        ? join(realAncestor, ...remainingSegments)
        : realAncestor;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {
        return absPath;
      }
      const segment = cursor.slice(parent.length).replace(/^[\\/]+/, "");
      if (segment.length > 0) {
        remainingSegments.unshift(segment);
      }
      cursor = parent;
    }
  }
}

function matchesExtraPattern(
  posixPath: string,
  relPosix: string,
  pattern: string | RegExp,
): boolean {
  if (pattern instanceof RegExp) {
    pattern.lastIndex = 0;
    return pattern.test(posixPath) || pattern.test(relPosix);
  }
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___GLOBSTAR___")
    .replace(/\*/g, "[^/]*")
    .replace(/___GLOBSTAR___/g, ".*");
  const re = new RegExp(`(^|/)${escaped}$`, "i");
  return re.test(posixPath) || re.test(relPosix);
}

function checkSecretRules(
  realTarget: string,
  rawExpanded: string,
  realHome: string,
  rawHome: string,
): { matchedRule: string; reason: string } | null {
  const posixReal = toPosixPath(realTarget);
  const baseLower = getBasename(posixReal).toLowerCase();

  // 1. **/.env and **/.env.* (allowing .env.example / .env.sample / .env.template)
  if (
    baseLower === ".env" ||
    (baseLower.startsWith(".env.") && !SAFE_ENV_FILENAMES.has(baseLower))
  ) {
    return {
      matchedRule: "**/.env*",
      reason: `Secret environment file "${getBasename(posixReal)}" is protected`,
    };
  }

  // 2. **/id_rsa* and **/id_ed25519*
  if (baseLower.startsWith("id_rsa") || baseLower.startsWith("id_ed25519")) {
    return {
      matchedRule: baseLower.startsWith("id_rsa")
        ? "**/id_rsa*"
        : "**/id_ed25519*",
      reason: `SSH private key file "${getBasename(posixReal)}" is protected`,
    };
  }

  // 3. ~/.ssh/**, ~/.aws/**, ~/.gnupg/**
  for (const dirName of HOME_SECRET_DIRS) {
    const realSecretDir = join(realHome, dirName);
    const rawSecretDir = join(rawHome, dirName);
    if (
      isInsideOrEqual(realTarget, realSecretDir) ||
      isInsideOrEqual(rawExpanded, rawSecretDir)
    ) {
      return {
        matchedRule: `~/${dirName}/**`,
        reason: `Credential directory "~/${dirName}" is protected`,
      };
    }
    const segRe = new RegExp(`(^|/)${dirName.replace(".", "\\.")}(/|$)`, "i");
    if (segRe.test(posixReal)) {
      return {
        matchedRule: `~/${dirName}/**`,
        reason: `Credential directory "${dirName}" is protected`,
      };
    }
  }

  // 4. ~/.npmrc, ~/.pypirc, ~/.netrc, ~/.git-credentials
  for (const fileName of HOME_SECRET_FILES) {
    const realSecretFile = join(realHome, fileName);
    const rawSecretFile = join(rawHome, fileName);
    if (
      realTarget.toLowerCase() === realSecretFile.toLowerCase() ||
      rawExpanded.toLowerCase() === rawSecretFile.toLowerCase() ||
      baseLower === fileName
    ) {
      return {
        matchedRule: `~/${fileName}`,
        reason: `Credential file "${fileName}" is protected`,
      };
    }
  }

  // 5. ~/.docker/config.json, ~/.kube/config
  for (const parts of HOME_SECRET_SUBPATHS) {
    const joinedRel = parts.join("/");
    const realSecretSubpath = join(realHome, ...parts);
    const rawSecretSubpath = join(rawHome, ...parts);
    if (
      realTarget.toLowerCase() === realSecretSubpath.toLowerCase() ||
      rawExpanded.toLowerCase() === rawSecretSubpath.toLowerCase() ||
      posixReal.toLowerCase().endsWith(`/${joinedRel}`)
    ) {
      return {
        matchedRule: `~/${joinedRel}`,
        reason: `Credential file "~/${joinedRel}" is protected`,
      };
    }
  }

  // 6. GCP ADC credentials & private key / certificate bundles
  if (baseLower === "application_default_credentials.json") {
    return {
      matchedRule: "**/application_default_credentials.json",
      reason: `Credential file "${getBasename(posixReal)}" is protected`,
    };
  }

  for (const ext of PROTECTED_CERT_EXTENSIONS) {
    if (baseLower.endsWith(ext)) {
      return {
        matchedRule: `**/*${ext}`,
        reason: `Private key / certificate file "${getBasename(posixReal)}" is protected`,
      };
    }
  }

  return null;
}

function isInsideOrEqualIgnoreCase(target: string, dir: string): boolean {
  return isInsideOrEqual(target.toLowerCase(), dir.toLowerCase());
}

function checkWorkspaceInternalRules(
  realTarget: string,
  realWorkspace: string,
): { matchedRule: string; reason: string } | null {
  const gitHooksDir = join(realWorkspace, ".git", "hooks");
  if (isInsideOrEqualIgnoreCase(realTarget, gitHooksDir)) {
    return {
      matchedRule: ".git/hooks/**",
      reason: "Workspace .git/hooks is protected against unauthorized access",
    };
  }

  const gitConfigFile = join(realWorkspace, ".git", "config");
  const gitConfigLockFile = join(realWorkspace, ".git", "config.lock");
  if (
    realTarget.toLowerCase() === gitConfigFile.toLowerCase() ||
    realTarget.toLowerCase() === gitConfigLockFile.toLowerCase()
  ) {
    return {
      matchedRule: ".git/config",
      reason: "Workspace .git/config is protected against unauthorized access",
    };
  }

  const harnessDir = join(realWorkspace, ".harness");
  if (isInsideOrEqualIgnoreCase(realTarget, harnessDir)) {
    return {
      matchedRule: ".harness/**",
      reason: "Workspace .harness metadata directory is protected",
    };
  }

  // Also catch nested or external repo .git/hooks, .git/config, or .harness paths (case-insensitive for APFS)
  const rel = toPosixPath(relative(realWorkspace, realTarget));
  if (!rel.startsWith("..") && !isAbsolute(rel)) {
    if (/(^|\/)\.git\/hooks(\/|$)/i.test(rel)) {
      return {
        matchedRule: ".git/hooks/**",
        reason: "Nested .git/hooks path is protected",
      };
    }
    if (/(^|\/)\.git\/config(\.lock)?$/i.test(rel)) {
      return {
        matchedRule: ".git/config",
        reason: "Nested .git/config file is protected",
      };
    }
    if (/(^|\/)\.harness(\/|$)/i.test(rel)) {
      return {
        matchedRule: ".harness/**",
        reason: "Nested .harness directory is protected",
      };
    }
  }

  const posixReal = toPosixPath(realTarget);
  if (/(^|\/)\.git\/hooks(\/|$)/i.test(posixReal)) {
    return {
      matchedRule: ".git/hooks/**",
      reason: "Repository .git/hooks path is protected",
    };
  }
  if (/(^|\/)\.git\/config(\.lock)?$/i.test(posixReal)) {
    return {
      matchedRule: ".git/config",
      reason: "Repository .git/config file is protected",
    };
  }

  return null;
}

/**
 * Classify `targetPath` relative to `workspaceDir` into `"workspace"`,
 * `"protected"`, or `"outside_workspace"` after canonical symlink resolution.
 */
export function classifyPath(
  targetPath: string,
  workspaceDir: string,
  options: PathGuardOptions = {},
): PathCheckResult {
  const rawHome = options.homeDir ?? homedir();
  const realHome = resolveSafeRealPath(rawHome, undefined, rawHome);
  const realWorkspace = resolveSafeRealPath(workspaceDir, undefined, rawHome);
  const rawExpanded = resolve(workspaceDir, expandTilde(targetPath, rawHome));
  const realTarget = resolveSafeRealPath(targetPath, workspaceDir, rawHome);

  // 1. Secret files & credential directories are always protected regardless of location.
  const secretHit = checkSecretRules(realTarget, rawExpanded, realHome, rawHome);
  if (secretHit) {
    return {
      resolvedPath: realTarget,
      zone: "protected",
      reason: secretHit.reason,
      matchedRule: secretHit.matchedRule,
      isSecret: true,
    };
  }

  // 2. Workspace-internal protected paths (.git/hooks/**, .git/config, .harness/**).
  const internalHit = checkWorkspaceInternalRules(realTarget, realWorkspace);
  if (internalHit) {
    return {
      resolvedPath: realTarget,
      zone: "protected",
      reason: internalHit.reason,
      matchedRule: internalHit.matchedRule,
      isWorkspaceInternal: true,
    };
  }

  // 3. Optional caller-supplied extra protected patterns.
  if (options.extraProtectedPatterns && options.extraProtectedPatterns.length > 0) {
    const posixReal = toPosixPath(realTarget);
    const relPosix = toPosixPath(relative(realWorkspace, realTarget));
    for (const pattern of options.extraProtectedPatterns) {
      if (matchesExtraPattern(posixReal, relPosix, pattern)) {
        return {
          resolvedPath: realTarget,
          zone: "protected",
          reason: `Path matched protected rule "${String(pattern)}"`,
          matchedRule: String(pattern),
        };
      }
    }
  }

  // 4. Workspace containment check (catches `..` traversal & symlink escapes).
  if (!isInsideOrEqual(realTarget, realWorkspace)) {
    return {
      resolvedPath: realTarget,
      zone: "outside_workspace",
      reason: `Resolved path "${realTarget}" is outside workspace "${realWorkspace}"`,
    };
  }

  return {
    resolvedPath: realTarget,
    zone: "workspace",
  };
}

/**
 * Evaluate fail-closed permission posture for a classified path and action.
 * `protected` and `outside_workspace` targets NEVER return unconditional `"allow"`.
 */
export function evaluatePathAccess(
  checkOrZone: PathCheckResult | PathZone,
  action: PathAction,
  options: PathAccessOptions = {},
): PathAccessDecision {
  const check: PathCheckResult =
    typeof checkOrZone === "string"
      ? { resolvedPath: "", zone: checkOrZone }
      : checkOrZone;
  const interactive = options.interactive ?? true;

  if (check.zone === "protected") {
    const decision: PermissionDecision = interactive ? "ask" : "deny";
    return {
      decision,
      reason:
        check.reason ??
        `Protected path access (${action}) requires explicit approval`,
      check,
    };
  }

  if (check.zone === "outside_workspace") {
    const decision: PermissionDecision = interactive ? "ask" : "deny";
    return {
      decision,
      reason:
        check.reason ??
        `Outside-workspace path access (${action}) requires explicit approval`,
      check,
    };
  }

  // Non-protected workspace path
  if (action === "read" || action === "search") {
    return {
      decision: "allow",
      reason: `Allowed in-workspace ${action}`,
      check,
    };
  }

  // Workspace writes follow session approval mode (fail-closed default: "ask").
  const mode = options.approvalMode ?? "manual";
  if (mode === "full_auto" || mode === "agent_auto") {
    return {
      decision: "allow",
      reason: `Allowed in-workspace write under ${mode} mode`,
      check,
    };
  }

  return {
    decision: "ask",
    reason: `In-workspace write requires approval under ${mode} mode`,
    check,
  };
}

/**
 * Convenience class wrapper around `resolveSafeRealPath`, `classifyPath`, and
 * `evaluatePathAccess` with pre-bound options (e.g., custom `homeDir` or extra rules).
 */
export class PathGuard {
  private readonly options: PathGuardOptions;

  constructor(options: PathGuardOptions = {}) {
    this.options = options;
  }

  resolveSafeRealPath(targetPath: string, baseDir?: string): string {
    return resolveSafeRealPath(targetPath, baseDir, this.options.homeDir);
  }

  classifyPath(targetPath: string, workspaceDir: string): PathCheckResult {
    return classifyPath(targetPath, workspaceDir, this.options);
  }

  evaluateAccess(
    targetPath: string,
    workspaceDir: string,
    action: PathAction,
    accessOptions?: PathAccessOptions,
  ): PathAccessDecision {
    const check = this.classifyPath(targetPath, workspaceDir);
    return evaluatePathAccess(check, action, accessOptions);
  }

  assertWorkspacePath(
    targetPath: string,
    workspaceDir: string,
    action: PathAction,
  ): PathCheckResult {
    const check = this.classifyPath(targetPath, workspaceDir);
    if (check.zone !== "workspace") {
      throw new PathGuardError(check, action);
    }
    return check;
  }
}

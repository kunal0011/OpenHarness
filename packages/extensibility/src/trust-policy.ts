import { createHash, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import type { MarketplaceSource, OrgMarketplacePolicy } from "./schemas";

/** Reserved official marketplace names protected against impersonation. */
export const ALLOWED_OFFICIAL_MARKETPLACE_NAMES: ReadonlySet<string> = new Set([
  "harness-official",
  "harness-plugins-official",
  "agent-skills",
]);

/** Canonical verified origins allowed for each reserved official marketplace name. */
export const OFFICIAL_MARKETPLACE_ORIGINS: Readonly<
  Record<string, readonly string[]>
> = {
  "harness-official": [
    "harness-ai/harness-official",
    "github:harness-ai/harness-official",
    "https://github.com/harness-ai/harness-official",
    "https://github.com/harness-ai/harness-official.git",
  ],
  "harness-plugins-official": [
    "harness-ai/harness-plugins-official",
    "github:harness-ai/harness-plugins-official",
    "https://github.com/harness-ai/harness-plugins-official",
    "https://github.com/harness-ai/harness-plugins-official.git",
  ],
  "agent-skills": [
    "harness-ai/agent-skills",
    "github:harness-ai/agent-skills",
    "https://github.com/harness-ai/agent-skills",
    "https://github.com/harness-ai/agent-skills.git",
  ],
};

function normalizeSeparators(input: string): string {
  return input.trim().toLowerCase().replace(/[-_.\s]+/g, "-");
}

function toConfusableSkeleton(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[-_.\s]+/g, "")
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/0/g, "o")
    .replace(/[1l|!]/g, "i")
    .replace(/3/g, "e")
    .replace(/[4@]/g, "a")
    .replace(/[5$]/g, "s")
    .replace(/7/g, "t")
    .replace(/8/g, "b")
    .replace(/9/g, "g");
}

function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);

  for (let i = 0; i <= m; i++) {
    dp[i * stride] = i;
  }
  for (let j = 0; j <= n; j++) {
    dp[j] = j;
  }

  for (let i = 1; i <= m; i++) {
    const aChar = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const bChar = b.charCodeAt(j - 1);
      const cost = aChar === bChar ? 0 : 1;

      const del = dp[(i - 1) * stride + j]! + 1;
      const ins = dp[i * stride + (j - 1)]! + 1;
      const sub = dp[(i - 1) * stride + (j - 1)]! + cost;
      let best = Math.min(del, ins, sub);

      if (
        i > 1 &&
        j > 1 &&
        aChar === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === bChar
      ) {
        const trans = dp[(i - 2) * stride + (j - 2)]! + cost;
        if (trans < best) {
          best = trans;
        }
      }

      dp[i * stride + j] = best;
    }
  }

  return dp[m * stride + n]!;
}

/**
 * Checks whether a marketplace name impersonates an official marketplace name via
 * Unicode homographs, NFKC compatibility forms, ASCII leet/confusables, separator swaps,
 * case variants, or close edit-distance typos.
 *
 * Exact canonical names in `ALLOWED_OFFICIAL_MARKETPLACE_NAMES` are NOT blocked here
 * (their source origin must be verified via `validateOfficialNameSource`).
 */
export function isBlockedOfficialName(name: string): {
  blocked: boolean;
  reason?: string;
} {
  const nfkc = name.normalize("NFKC");

  // Reject any non-ASCII codepoints either before or after NFKC normalization
  // (catches Cyrillic/Greek homographs as well as fullwidth/ligature compatibility chars).
  if (/[^\x00-\x7F]/.test(name) || /[^\x00-\x7F]/.test(nfkc)) {
    return {
      blocked: true,
      reason: `Marketplace name '${name}' contains non-ASCII characters (potential homograph impersonation)`,
    };
  }

  if (ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has(nfkc)) {
    return { blocked: false };
  }

  const normalized = normalizeSeparators(nfkc);
  const skeleton = toConfusableSkeleton(nfkc);

  for (const official of ALLOWED_OFFICIAL_MARKETPLACE_NAMES) {
    const officialNormalized = normalizeSeparators(official);
    const officialSkeleton = toConfusableSkeleton(official);

    if (
      normalized === officialNormalized ||
      skeleton === officialSkeleton ||
      damerauLevenshtein(normalized, officialNormalized) <= 2 ||
      damerauLevenshtein(skeleton, officialSkeleton) <= 2
    ) {
      return {
        blocked: true,
        reason: `Marketplace name '${name}' resembles reserved official marketplace '${official}'`,
      };
    }
  }

  return { blocked: false };
}

function extractGitHubRepoFromUrl(rawUrl: string): string | null {
  const sshMatch = rawUrl.match(/^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  if (sshMatch?.[1]) {
    return sshMatch[1].toLowerCase();
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.toLowerCase() !== "github.com") {
      return null;
    }
    const trimmedPath = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    const segments = trimmedPath.split("/");
    if (segments.length === 2 && segments[0] && segments[1]) {
      return `${segments[0]}/${segments[1]}`.toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeGitUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const sshMatch = trimmed.match(/^git@([^:]+):(.+?)(?:\.git)?\/?$/i);
  if (sshMatch?.[1] && sshMatch[2]) {
    return `ssh://${sshMatch[1].toLowerCase()}/${sshMatch[2].replace(/\/+$/, "")}`;
  }
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${cleanPath}`;
  } catch {
    return trimmed.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
  }
}

function normalizeHttpUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${cleanPath}${parsed.search}`;
  } catch {
    return rawUrl.trim().replace(/\/+$/, "");
  }
}

function matchesTrustedOriginUrl(candidateUrl: string, originEntry: string): boolean {
  try {
    const candidate = new URL(candidateUrl);
    const origin = new URL(originEntry);
    if (
      candidate.protocol.toLowerCase() !== origin.protocol.toLowerCase() ||
      candidate.host.toLowerCase() !== origin.host.toLowerCase()
    ) {
      return false;
    }
    const candPath = candidate.pathname.replace(/\/+$/, "");
    const origPath = origin.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    if (!origPath) {
      return true;
    }
    return candPath === origPath || candPath.startsWith(`${origPath}/`);
  } catch {
    return false;
  }
}

function matchesGitHubRepo(repo: string, originEntry: string): boolean {
  const normalizedRepo = repo.trim().replace(/\.git$/i, "").toLowerCase();
  const normalizedOrigin = originEntry.trim().toLowerCase();
  if (normalizedOrigin === normalizedRepo) {
    return true;
  }
  if (normalizedOrigin === `github:${normalizedRepo}`) {
    return true;
  }
  const urlRepo = extractGitHubRepoFromUrl(originEntry);
  return urlRepo !== null && urlRepo === normalizedRepo;
}

/**
 * Validates that a reserved official marketplace name resolves strictly to one of its
 * verified official origins, and rejects blocked lookalike names outright.
 */
export function validateOfficialNameSource(
  name: string,
  source: MarketplaceSource,
  trustedOrigins?: Record<string, string[]>,
): { valid: boolean; reason?: string } {
  const blockedCheck = isBlockedOfficialName(name);
  if (blockedCheck.blocked) {
    return { valid: false, reason: blockedCheck.reason };
  }

  const canonicalName = name.normalize("NFKC");
  if (!ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has(canonicalName)) {
    return { valid: true };
  }

  const origins =
    trustedOrigins?.[canonicalName] ??
    OFFICIAL_MARKETPLACE_ORIGINS[canonicalName] ??
    [];

  if (origins.length === 0) {
    return {
      valid: false,
      reason: `No verified origins configured for official marketplace '${canonicalName}'`,
    };
  }

  switch (source.source) {
    case "github": {
      if (origins.some((origin) => matchesGitHubRepo(source.repo, origin))) {
        return { valid: true };
      }
      return {
        valid: false,
        reason: `Official marketplace '${canonicalName}' cannot point to unverified GitHub repo '${source.repo}'`,
      };
    }
    case "git": {
      const ghRepo = extractGitHubRepoFromUrl(source.url);
      const normGit = normalizeGitUrl(source.url);
      const matched = origins.some((origin) => {
        if (ghRepo && matchesGitHubRepo(ghRepo, origin)) {
          return true;
        }
        return normalizeGitUrl(origin) === normGit;
      });
      if (matched) {
        return { valid: true };
      }
      return {
        valid: false,
        reason: `Official marketplace '${canonicalName}' cannot point to unverified git URL '${source.url}'`,
      };
    }
    case "url": {
      const matched = origins.some((origin) =>
        matchesTrustedOriginUrl(source.url, origin),
      );
      if (matched) {
        return { valid: true };
      }
      return {
        valid: false,
        reason: `Official marketplace '${canonicalName}' cannot point to unverified URL '${source.url}'`,
      };
    }
    default: {
      return {
        valid: false,
        reason: `Official marketplace '${canonicalName}' requires a verified remote origin, got '${source.source}'`,
      };
    }
  }
}

function compilePatternMatcher(pattern: string, isPathPattern: boolean): RegExp | null {
  const trimmed = pattern.trim();
  if (trimmed.startsWith("/") && trimmed.endsWith("/") && trimmed.length > 2) {
    try {
      return new RegExp(trimmed.slice(1, -1), isPathPattern ? undefined : "i");
    } catch {
      return null;
    }
  }

  let regexStr = "^";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "*") {
      if (isPathPattern && trimmed[i + 1] === "*") {
        regexStr += ".*";
        i += 1;
      } else {
        regexStr += isPathPattern ? "[^/]*" : ".*";
      }
    } else if (ch === "?") {
      regexStr += isPathPattern ? "[^/]" : ".";
    } else if (/[\\^$.|+()[\]{}]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += "$";

  return new RegExp(regexStr, isPathPattern ? undefined : "i");
}

function extractSourceHost(source: MarketplaceSource): string | null {
  switch (source.source) {
    case "github":
      return "github.com";
    case "url": {
      try {
        return new URL(source.url).hostname.toLowerCase();
      } catch {
        return null;
      }
    }
    case "git": {
      const sshMatch = source.url.trim().match(/^git@([^:]+):/i);
      if (sshMatch?.[1]) {
        return sshMatch[1].toLowerCase();
      }
      try {
        return new URL(source.url).hostname.toLowerCase();
      } catch {
        return null;
      }
    }
    case "npm": {
      if (!source.registry) {
        return "registry.npmjs.org";
      }
      try {
        return new URL(source.registry).hostname.toLowerCase();
      } catch {
        return null;
      }
    }
    default:
      return null;
  }
}

function extractSourcePaths(source: MarketplaceSource): string[] {
  switch (source.source) {
    case "file":
    case "directory":
      return [source.path, resolve(source.path)];
    case "github":
      return source.path ? [source.repo, `${source.repo}/${source.path}`] : [source.repo];
    case "git": {
      const sshMatch = source.url.trim().match(/^git@[^:]+:(.+?)(?:\.git)?\/?$/i);
      if (sshMatch?.[1]) {
        return [sshMatch[1], `/${sshMatch[1]}`];
      }
      try {
        const pathname = new URL(source.url).pathname;
        return [pathname, pathname.replace(/^\/+/, "")];
      } catch {
        return [source.url];
      }
    }
    case "url": {
      try {
        return [new URL(source.url).pathname];
      } catch {
        return [];
      }
    }
    case "npm":
      return [source.package];
    default:
      return [];
  }
}

function matchesPolicyRule(
  name: string,
  source: MarketplaceSource,
  rule: MarketplaceSource,
): boolean {
  if (rule.source === "hostPattern") {
    const host = extractSourceHost(source);
    if (!host) return false;
    const matcher = compilePatternMatcher(rule.hostPattern, false);
    return matcher ? matcher.test(host) : false;
  }

  if (rule.source === "pathPattern") {
    const paths = extractSourcePaths(source);
    if (paths.length === 0) return false;
    const matcher = compilePatternMatcher(rule.pathPattern, true);
    return matcher ? paths.some((p) => matcher.test(p)) : false;
  }

  if (source.source !== rule.source) {
    return false;
  }

  switch (rule.source) {
    case "url":
      return (
        source.source === "url" &&
        normalizeHttpUrl(source.url) === normalizeHttpUrl(rule.url)
      );
    case "github":
      return (
        source.source === "github" &&
        source.repo.toLowerCase() === rule.repo.toLowerCase() &&
        (rule.ref === undefined || source.ref === rule.ref) &&
        (rule.path === undefined || source.path === rule.path)
      );
    case "git":
      return (
        source.source === "git" &&
        normalizeGitUrl(source.url) === normalizeGitUrl(rule.url) &&
        (rule.ref === undefined || source.ref === rule.ref) &&
        (rule.path === undefined || source.path === rule.path)
      );
    case "npm":
      return (
        source.source === "npm" &&
        source.package === rule.package &&
        (rule.version === undefined || source.version === rule.version) &&
        (rule.registry === undefined || source.registry === rule.registry)
      );
    case "file":
      return (
        source.source === "file" &&
        resolve(source.path) === resolve(rule.path)
      );
    case "directory":
      return (
        source.source === "directory" &&
        resolve(source.path) === resolve(rule.path)
      );
    case "settings":
      return (
        source.source === "settings" &&
        (rule.name === undefined || (source.name ?? name) === rule.name)
      );
  }
}

/**
 * Evaluates whether a marketplace source is permitted by enterprise policy:
 * 1. `blockedMarketplaces` is evaluated first (exact match + `hostPattern` + `pathPattern`).
 * 2. When `strictKnownMarketplaces` is non-empty, acts as a fail-closed allowlist.
 */
export function isSourceAllowedByPolicy(
  name: string,
  source: MarketplaceSource,
  policy?: OrgMarketplacePolicy,
): { allowed: boolean; reason?: string } {
  if (!policy) {
    return { allowed: true };
  }

  if (policy.blockedMarketplaces) {
    for (const rule of policy.blockedMarketplaces) {
      if (matchesPolicyRule(name, source, rule)) {
        return {
          allowed: false,
          reason: `Marketplace '${name}' (${source.source}) is blocked by organization policy`,
        };
      }
    }
  }

  if (policy.strictKnownMarketplaces && policy.strictKnownMarketplaces.length > 0) {
    const matched = policy.strictKnownMarketplaces.some((rule) =>
      matchesPolicyRule(name, source, rule),
    );
    if (!matched) {
      return {
        allowed: false,
        reason: `Marketplace '${name}' (${source.source}) is not in strictKnownMarketplaces allowlist`,
      };
    }
  }

  return { allowed: true };
}

/** Returns `true` when `policy.enabledPlugins[pluginId]` explicitly disables the plugin (`=== false`). */
export function isPluginBlockedByPolicy(
  pluginId: string,
  policy?: OrgMarketplacePolicy,
): boolean {
  return policy?.enabledPlugins?.[pluginId] === false;
}

/** Constant-time SHA-256 verification against a 64-character hex digest. */
export function verifySha256(
  content: Uint8Array | string,
  expectedHex: string,
): boolean {
  const trimmed = expectedHex.trim();
  if (!/^[a-fA-F0-9]{64}$/.test(trimmed)) {
    return false;
  }

  const actualDigest = createHash("sha256").update(content).digest();
  const expectedDigest = Buffer.from(trimmed, "hex");
  if (actualDigest.length !== expectedDigest.length) {
    return false;
  }

  return timingSafeEqual(actualDigest, expectedDigest);
}

/** Error thrown when a tool subprocess attempts to mutate marketplace or plugin state. */
export class SubprocessMutationBlockedError extends Error {
  readonly code = "ERR_SUBPROCESS_MUTATION_BLOCKED";

  constructor(
    message = "Marketplace or plugin configuration mutations are blocked inside tool subprocesses (HARNESS_TOOL_SUBPROCESS=1).",
  ) {
    super(message);
    this.name = "SubprocessMutationBlockedError";
  }
}

/** Fails closed if executed inside a tool subprocess (`HARNESS_TOOL_SUBPROCESS === "1"`). */
export function assertNotSubprocessMutation(
  env: Record<string, string | undefined> = process.env,
): void {
  if (env.HARNESS_TOOL_SUBPROCESS === "1") {
    throw new SubprocessMutationBlockedError();
  }
}

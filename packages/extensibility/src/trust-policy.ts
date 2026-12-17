import {
  X509Certificate,
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

export type WorkspaceTrustCapability = "mcp" | "plugins";

export interface TrustedWorkspaceRecord {
  path: string;
  trustedAt: string;
  trustMcp: boolean;
  trustPlugins: boolean;
  grantedBy?: string;
}

export interface TrustedWorkspacesFile {
  version: 1;
  workspaces: Record<string, TrustedWorkspaceRecord>;
}

export interface WorkspaceTrustStoreOptions {
  filePath?: string;
  stateDir?: string;
  homeDir?: string;
}

export const DEFAULT_TRUSTED_WORKSPACES_FILENAME = "trusted-workspaces.json";

export function normalizeTrustedWorkspacePath(workspaceDir: string): string {
  const abs = resolve(workspaceDir);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  return abs;
}

/**
 * Persisted workspace trust store (`~/.harness/trusted-workspaces.json` by default).
 * Fails closed: any missing, malformed, or unlisted workspace is untrusted.
 */
export class WorkspaceTrustStore {
  readonly filePath: string;

  constructor(options: WorkspaceTrustStoreOptions = {}) {
    if (options.filePath) {
      this.filePath = resolve(options.filePath);
    } else {
      const stateDir = options.stateDir
        ? resolve(options.stateDir)
        : join(resolve(options.homeDir ?? homedir()), ".harness");
      this.filePath = join(stateDir, DEFAULT_TRUSTED_WORKSPACES_FILENAME);
    }
  }

  private readStore(): TrustedWorkspacesFile {
    if (!existsSync(this.filePath)) {
      return { version: 1, workspaces: {} };
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { version: 1, workspaces: {} };
      }
      const record = raw as Record<string, unknown>;
      const rawMap =
        record.workspaces &&
        typeof record.workspaces === "object" &&
        !Array.isArray(record.workspaces)
          ? (record.workspaces as Record<string, unknown>)
          : {};
      const workspaces: Record<string, TrustedWorkspaceRecord> = {};
      for (const [key, entry] of Object.entries(rawMap)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          continue;
        }
        const e = entry as Record<string, unknown>;
        if (typeof e.path !== "string" || typeof e.trustedAt !== "string") {
          continue;
        }
        const normalizedKey = normalizeTrustedWorkspacePath(key);
        workspaces[normalizedKey] = {
          path: normalizeTrustedWorkspacePath(e.path),
          trustedAt: e.trustedAt,
          trustMcp: e.trustMcp !== false,
          trustPlugins: e.trustPlugins !== false,
          ...(typeof e.grantedBy === "string" ? { grantedBy: e.grantedBy } : {}),
        };
      }
      return { version: 1, workspaces };
    } catch {
      // Fail closed on corrupt store
      return { version: 1, workspaces: {} };
    }
  }

  private writeStore(store: TrustedWorkspacesFile): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmpPath, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore chmod failures on filesystems that don't support POSIX modes
    }
  }

  isWorkspaceTrusted(
    workspaceDir: string,
    capability?: WorkspaceTrustCapability,
  ): boolean {
    if (!workspaceDir || !workspaceDir.trim()) {
      return false;
    }
    const store = this.readStore();
    const candidates = [
      normalizeTrustedWorkspacePath(workspaceDir),
      resolve(workspaceDir),
    ];
    for (const candidate of candidates) {
      const entry = store.workspaces[candidate];
      if (!entry) {
        continue;
      }
      if (capability === "mcp") {
        return entry.trustMcp === true;
      }
      if (capability === "plugins") {
        return entry.trustPlugins === true;
      }
      return entry.trustMcp || entry.trustPlugins;
    }
    return false;
  }

  trustWorkspace(
    workspaceDir: string,
    options: {
      trustMcp?: boolean;
      trustPlugins?: boolean;
      grantedBy?: string;
    } = {},
  ): TrustedWorkspaceRecord {
    const canonical = normalizeTrustedWorkspacePath(workspaceDir);
    const store = this.readStore();
    const record: TrustedWorkspaceRecord = {
      path: canonical,
      trustedAt: new Date().toISOString(),
      trustMcp: options.trustMcp ?? true,
      trustPlugins: options.trustPlugins ?? true,
      ...(options.grantedBy ? { grantedBy: options.grantedBy } : {}),
    };
    store.workspaces[canonical] = record;
    this.writeStore(store);
    return record;
  }

  revokeWorkspace(workspaceDir: string): boolean {
    const store = this.readStore();
    const canonical = normalizeTrustedWorkspacePath(workspaceDir);
    const resolved = resolve(workspaceDir);
    const existed =
      Boolean(store.workspaces[canonical]) || Boolean(store.workspaces[resolved]);
    delete store.workspaces[canonical];
    delete store.workspaces[resolved];
    if (existed) {
      this.writeStore(store);
    }
    return existed;
  }

  listTrustedWorkspaces(): TrustedWorkspaceRecord[] {
    const store = this.readStore();
    return Object.values(store.workspaces).sort((a, b) =>
      a.path.localeCompare(b.path),
    );
  }
}

export function isWorkspaceTrusted(
  workspaceDir: string,
  options?: WorkspaceTrustStoreOptions & { capability?: WorkspaceTrustCapability },
): boolean {
  return new WorkspaceTrustStore(options).isWorkspaceTrusted(
    workspaceDir,
    options?.capability,
  );
}

export function trustWorkspace(
  workspaceDir: string,
  options?: WorkspaceTrustStoreOptions & {
    trustMcp?: boolean;
    trustPlugins?: boolean;
    grantedBy?: string;
  },
): TrustedWorkspaceRecord {
  return new WorkspaceTrustStore(options).trustWorkspace(workspaceDir, options);
}

export function revokeWorkspace(
  workspaceDir: string,
  options?: WorkspaceTrustStoreOptions,
): boolean {
  return new WorkspaceTrustStore(options).revokeWorkspace(workspaceDir);
}

function decodeSignatureBytes(signature: string): Buffer | null {
  const trimmed = signature.trim();
  if (!trimmed) {
    return null;
  }
  if (/^[a-fA-F0-9]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    return Buffer.from(trimmed, "hex");
  }
  if (/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    return Buffer.from(normalized, "base64");
  }
  return null;
}

/**
 * Verifies an Ed25519 signature over `content` using a PEM SPKI public key.
 * Fails closed on malformed keys or signatures.
 */
export function verifyEd25519Signature(
  content: Uint8Array | string,
  signature: string,
  publicKeyPem: string,
): boolean {
  try {
    const sigBytes = decodeSignatureBytes(signature);
    if (!sigBytes || sigBytes.length === 0) {
      return false;
    }
    const keyObj = createPublicKey(publicKeyPem);
    if (keyObj.asymmetricKeyType !== "ed25519") {
      return false;
    }
    const payload = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    return cryptoVerify(null, payload, keyObj, sigBytes);
  } catch {
    return false;
  }
}

export interface VerifySigstoreBundleOptions {
  /** Trusted PEM-encoded SPKI public key (required unless `trustedRoot` / `allowSelfSignedBundle` is supplied). */
  publicKeyPem?: string;
  /** Optional trusted root CA PEM or custom verifier hook (e.g., Fulcio CA chain + Rekor transparency log). */
  trustedRoot?:
    | string
    | {
        trustedRootPem?: string;
        verifyBundle?: (
          bundle: Record<string, unknown>,
          embeddedKeyPem: string | undefined,
        ) => boolean;
      };
  /** Explicitly opt in to trusting self-signed key material embedded inside `bundle.verificationMaterial`. */
  allowSelfSignedBundle?: boolean;
}

function verifyCertificateChainAgainstRoot(
  certPems: string[],
  trustedRootPem: string,
): string | null {
  if (certPems.length === 0) {
    return null;
  }
  const rootCert = new X509Certificate(trustedRootPem);
  const certs = certPems.map((pem) => new X509Certificate(pem));
  const now = Date.now();

  for (const cert of certs) {
    const from = cert.validFromDate.getTime();
    const to = cert.validToDate.getTime();
    if (Number.isFinite(from) && now < from) return null;
    if (Number.isFinite(to) && now > to) return null;
  }

  for (let i = 0; i < certs.length - 1; i += 1) {
    const child = certs[i]!;
    const issuer = certs[i + 1]!;
    if (!issuer.ca || !child.checkIssued(issuer) || !child.verify(issuer.publicKey)) {
      return null;
    }
  }

  const topCert = certs[certs.length - 1]!;
  const issuedByRoot =
    topCert.fingerprint256 === rootCert.fingerprint256 ||
    (topCert.checkIssued(rootCert) && topCert.verify(rootCert.publicKey));
  if (!issuedByRoot) {
    return null;
  }

  return certs[0]!.publicKey.export({ type: "spki", format: "pem" }).toString();
}

/**
 * Verifies a Sigstore-compatible bundle (`messageSignature` or `dsseEnvelope`)
 * over `content`. Fails closed unless a trusted `publicKeyPem`, `trustedRoot`,
 * or explicit `allowSelfSignedBundle: true` is supplied.
 */
export function verifySigstoreBundle(
  content: Uint8Array | string,
  bundle: unknown,
  keyOrOptions?: string | VerifySigstoreBundleOptions,
): boolean {
  try {
    if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
      return false;
    }
    const b = bundle as Record<string, unknown>;
    const payload = typeof content === "string" ? Buffer.from(content, "utf8") : content;

    const opts: VerifySigstoreBundleOptions =
      typeof keyOrOptions === "string"
        ? { publicKeyPem: keyOrOptions }
        : keyOrOptions && typeof keyOrOptions === "object"
          ? keyOrOptions
          : {};

    const vm =
      b.verificationMaterial && typeof b.verificationMaterial === "object"
        ? (b.verificationMaterial as Record<string, unknown>)
        : undefined;

    const embeddedCertPems: string[] = [];
    let embeddedKeyPem: string | undefined;
    if (vm) {
      if (typeof vm.publicKeyPem === "string" && vm.publicKeyPem.trim().length > 0) {
        embeddedKeyPem = vm.publicKeyPem;
      } else if (
        vm.publicKey &&
        typeof vm.publicKey === "object" &&
        typeof (vm.publicKey as Record<string, unknown>).rawBytes === "string"
      ) {
        const rawB64 = (vm.publicKey as Record<string, unknown>).rawBytes as string;
        const der = Buffer.from(rawB64, "base64");
        embeddedKeyPem = createPublicKey({ key: der, format: "der", type: "spki" })
          .export({ type: "spki", format: "pem" })
          .toString();
      } else if (
        vm.x509CertificateChain &&
        typeof vm.x509CertificateChain === "object" &&
        Array.isArray((vm.x509CertificateChain as Record<string, unknown>).certificates)
      ) {
        const certs = (vm.x509CertificateChain as Record<string, unknown>)
          .certificates as Array<Record<string, unknown>>;
        for (const cert of certs) {
          const raw = cert?.rawBytes;
          if (typeof raw === "string" && raw.trim().length > 0) {
            const pemCert = raw.includes("-----BEGIN CERTIFICATE-----")
              ? raw
              : `-----BEGIN CERTIFICATE-----\n${raw}\n-----END CERTIFICATE-----\n`;
            embeddedCertPems.push(pemCert);
          }
        }
        if (embeddedCertPems[0]) {
          embeddedKeyPem = createPublicKey(embeddedCertPems[0])
            .export({ type: "spki", format: "pem" })
            .toString();
        }
      }
    }

    let keyPem: string | undefined;
    if (typeof opts.publicKeyPem === "string" && opts.publicKeyPem.trim().length > 0) {
      keyPem = opts.publicKeyPem;
    } else if (opts.trustedRoot !== undefined) {
      if (typeof opts.trustedRoot === "string") {
        keyPem = verifyCertificateChainAgainstRoot(embeddedCertPems, opts.trustedRoot) ?? undefined;
      } else if (opts.trustedRoot && typeof opts.trustedRoot === "object") {
        if (typeof opts.trustedRoot.verifyBundle === "function") {
          if (!opts.trustedRoot.verifyBundle(b, embeddedKeyPem)) {
            return false;
          }
          keyPem = embeddedKeyPem;
        }
        if (!keyPem && typeof opts.trustedRoot.trustedRootPem === "string") {
          keyPem =
            verifyCertificateChainAgainstRoot(
              embeddedCertPems,
              opts.trustedRoot.trustedRootPem,
            ) ?? undefined;
        }
      }
    } else if (opts.allowSelfSignedBundle === true) {
      keyPem = embeddedKeyPem;
    }

    if (!keyPem) {
      return false;
    }
    const keyObj = createPublicKey(keyPem);

    // 1) Sigstore messageSignature: { messageDigest: { algorithm, digest }, signature }
    if (b.messageSignature && typeof b.messageSignature === "object") {
      const ms = b.messageSignature as Record<string, unknown>;
      const sigStr = typeof ms.signature === "string" ? ms.signature : "";
      const sigBytes = decodeSignatureBytes(sigStr);
      if (!sigBytes) {
        return false;
      }

      if (ms.messageDigest && typeof ms.messageDigest === "object") {
        const md = ms.messageDigest as Record<string, unknown>;
        const expectedDigestB64 = typeof md.digest === "string" ? md.digest : "";
        const actualDigest = createHash("sha256").update(payload).digest();
        const expectedDigest = decodeSignatureBytes(expectedDigestB64);
        if (
          !expectedDigest ||
          expectedDigest.length !== actualDigest.length ||
          !timingSafeEqual(actualDigest, expectedDigest)
        ) {
          return false;
        }
      }

      const alg = keyObj.asymmetricKeyType === "ed25519" ? null : "sha256";
      return cryptoVerify(alg, payload, keyObj, sigBytes);
    }

    // 2) Sigstore DSSE envelope (in-toto statement with sha256 subject digest)
    if (b.dsseEnvelope && typeof b.dsseEnvelope === "object") {
      const dsse = b.dsseEnvelope as Record<string, unknown>;
      const payloadType = typeof dsse.payloadType === "string" ? dsse.payloadType : "";
      const payloadB64 = typeof dsse.payload === "string" ? dsse.payload : "";
      const signatures = Array.isArray(dsse.signatures) ? dsse.signatures : [];
      if (!payloadType || !payloadB64 || signatures.length === 0) {
        return false;
      }
      const decodedStatementRaw = Buffer.from(payloadB64, "base64");
      const statement = JSON.parse(decodedStatementRaw.toString("utf8")) as {
        subject?: Array<{ digest?: { sha256?: string } }>;
      };
      const actualHex = createHash("sha256").update(payload).digest("hex");
      const subjectMatches = Array.isArray(statement.subject) &&
        statement.subject.some(
          (subj) =>
            typeof subj?.digest?.sha256 === "string" &&
            verifySha256(payload, subj.digest.sha256),
        );
      if (!subjectMatches || !actualHex) {
        return false;
      }

      // PAE: "DSSEv1 " + len(type) + " " + type + " " + len(body) + " " + body
      const pae = Buffer.concat([
        Buffer.from(
          `DSSEv1 ${Buffer.byteLength(payloadType, "utf8")} ${payloadType} ${decodedStatementRaw.byteLength} `,
          "utf8",
        ),
        decodedStatementRaw,
      ]);

      const alg = keyObj.asymmetricKeyType === "ed25519" ? null : "sha256";
      return signatures.some((entry) => {
        if (!entry || typeof entry !== "object") return false;
        const sig = (entry as Record<string, unknown>).sig;
        if (typeof sig !== "string") return false;
        const sigBytes = decodeSignatureBytes(sig);
        return sigBytes ? cryptoVerify(alg, pae, keyObj, sigBytes) : false;
      });
    }

    return false;
  } catch {
    return false;
  }
}

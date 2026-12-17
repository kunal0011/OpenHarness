import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { SpaceEgressPolicy } from "@harness/core";

export const PLACEHOLDER_PREFIX = "harness_ph_";

const PLACEHOLDER_TOKEN_REGEX = /harness_ph_[a-f0-9]+/gi;

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "x-target-url",
]);

const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<DnsLookupAddress[]>;

export type ConnectFn = (
  options: net.NetConnectOpts,
  connectionListener?: () => void,
) => net.Socket;

export interface DomainPolicyCheckOptions {
  allowMultiLevelWildcards?: boolean;
}

/**
 * Structural interface satisfied by host-side credential vaults (including
 * `@harness/extensibility`'s `TokenVault` or lightweight test doubles) without
 * introducing a circular package dependency.
 */
export interface TokenVaultLike {
  getScopedToken(
    connectorId: string,
    userId: string,
  ): string | { accessToken: string } | null;
}

export interface HostBlockResult {
  blocked: boolean;
  reason?: string;
}

export interface PolicyCheckResult {
  allowed: boolean;
  reason?: string;
}

export interface IssuePlaceholderInput {
  connectorId: string;
  userId: string;
  allowedHosts: string[];
}

export interface ResolvePlaceholderResult {
  allowed: boolean;
  realSecret?: string;
  reason?: string;
}

export type UpstreamFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface EgressProxyAddress {
  hostname: string;
  port: number;
  url: string;
}

export interface EgressEvaluationResult {
  allowed: boolean;
  status: 200 | 403;
  reason?: string;
  targetUrl: string;
  targetHost: string;
  rewrittenUrl?: string;
  rewrittenHeaders?: Headers;
  swappedSecrets: string[];
}

export interface EgressProxyOptions {
  policy: SpaceEgressPolicy;
  placeholderRegistry: PlaceholderRegistry;
  tokenVault: TokenVaultLike;
  hostname?: string;
  port?: number;
  upstreamFetch?: UpstreamFetchFn;
  lookupFn?: DnsLookupFn;
  connectFn?: ConnectFn;
  allowConnectTunnel?: boolean;
  maxRedirects?: number;
  allowMultiLevelWildcards?: boolean;
}

interface PlaceholderEntry {
  connectorId: string;
  userId: string;
  allowedHosts: string[];
}

/** Normalizes a host or authority token by stripping brackets, port, zone ID, and trailing dots. */
export function normalizeHost(rawHost: string): string {
  let host = rawHost.trim().toLowerCase();
  if (!host) {
    return "";
  }

  if (host.startsWith("[")) {
    const closeIdx = host.indexOf("]");
    if (closeIdx !== -1) {
      host = host.slice(1, closeIdx);
    } else {
      host = host.slice(1);
    }
  } else {
    const firstColon = host.indexOf(":");
    const lastColon = host.lastIndexOf(":");
    // Only strip :port when there is a single colon (IPv4 or hostname, not raw IPv6).
    if (firstColon !== -1 && firstColon === lastColon) {
      host = host.slice(0, firstColon);
    }
  }

  // Strip IPv6 zone identifier (e.g. fe80::1%eth0).
  const zoneIdx = host.indexOf("%");
  if (zoneIdx !== -1) {
    host = host.slice(0, zoneIdx);
  }

  // Strip trailing DNS root dot(s).
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }

  return host;
}

function parseIpv4Part(part: string): number | null {
  if (!part) {
    return null;
  }
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const val = Number.parseInt(part.slice(2), 16);
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const val = Number.parseInt(part, 8);
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null;
  }
  if (/^(?:0|[1-9]\d*)$/.test(part)) {
    const val = Number(part);
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null;
  }
  return null;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  if (!host || host.includes(":")) {
    return null;
  }
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) {
    return null;
  }

  const nums: number[] = [];
  for (const part of parts) {
    const val = parseIpv4Part(part);
    if (val === null) {
      return null;
    }
    nums.push(val);
  }

  if (nums.length === 1) {
    const v = nums[0]!;
    return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  }
  if (nums.length === 2) {
    const [a, b] = nums as [number, number];
    if (a > 0xff || b > 0xffffff) {
      return null;
    }
    return [a, (b >>> 16) & 0xff, (b >>> 8) & 0xff, b & 0xff];
  }
  if (nums.length === 3) {
    const [a, b, c] = nums as [number, number, number];
    if (a > 0xff || b > 0xff || c > 0xffff) {
      return null;
    }
    return [a, b, (c >>> 8) & 0xff, c & 0xff];
  }

  const [a, b, c, d] = nums as [number, number, number, number];
  if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) {
    return null;
  }
  return [a, b, c, d];
}

function parseIpv6Words(host: string): Uint16Array | null {
  if (!host.includes(":")) {
    return null;
  }

  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSegmentList = (segmentStr: string, allowIpv4Tail: boolean): number[] | null => {
    if (!segmentStr) {
      return [];
    }
    const rawParts = segmentStr.split(":");
    const words: number[] = [];
    for (let i = 0; i < rawParts.length; i++) {
      const part = rawParts[i]!;
      if (!part) {
        return null;
      }
      if (part.includes(".")) {
        if (!allowIpv4Tail || i !== rawParts.length - 1) {
          return null;
        }
        const ipv4 = parseIpv4Octets(part);
        if (!ipv4) {
          return null;
        }
        words.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) {
          return null;
        }
        words.push(parseInt(part, 16));
      }
    }
    return words;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSegmentList(doubleColonParts[0]!, false);
    const right = parseSegmentList(doubleColonParts[1]!, true);
    if (!left || !right) {
      return null;
    }
    const zeroCount = 8 - (left.length + right.length);
    if (zeroCount < 1) {
      return null;
    }
    const out = new Uint16Array(8);
    let idx = 0;
    for (const w of left) out[idx++] = w;
    idx += zeroCount;
    for (const w of right) out[idx++] = w;
    return out;
  }

  const words = parseSegmentList(host, true);
  if (!words || words.length !== 8) {
    return null;
  }
  return Uint16Array.from(words);
}

/**
 * Checks whether a host or IP literal points to loopback, private (RFC1918),
 * link-local, cloud metadata, or private/IPv4-mapped IPv6 addresses.
 */
export function isBlockedIpOrHost(host: string): HostBlockResult {
  const normalized = normalizeHost(host);
  if (!normalized) {
    return { blocked: true, reason: "Empty target host" };
  }

  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return { blocked: true, reason: `Blocked localhost target '${normalized}'` };
  }

  if (
    normalized === "metadata.google.internal" ||
    normalized.endsWith(".metadata.google.internal") ||
    normalized === "metadata.goog" ||
    normalized.endsWith(".metadata.goog")
  ) {
    return {
      blocked: true,
      reason: `Blocked cloud metadata host '${normalized}'`,
    };
  }

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) {
    const [a, b, c, d] = ipv4;
    if (a === 127) {
      return { blocked: true, reason: `Blocked IPv4 loopback address '${normalized}'` };
    }
    if (a === 0) {
      return { blocked: true, reason: `Blocked IPv4 unspecified network '${normalized}'` };
    }
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return { blocked: true, reason: `Blocked RFC1918 private IPv4 '${normalized}'` };
    }
    if (a === 100 && b >= 64 && b <= 127) {
      return { blocked: true, reason: `Blocked CGNAT IPv4 '${normalized}'` };
    }
    if (a === 169 && b === 254) {
      const label =
        c === 169 && d === 254
          ? "cloud metadata IPv4 '169.254.169.254'"
          : `link-local IPv4 '${normalized}'`;
      return { blocked: true, reason: `Blocked ${label}` };
    }
    return { blocked: false };
  }

  const ipv6 = parseIpv6Words(normalized);
  if (ipv6) {
    const allZero = ipv6.every((w) => w === 0);
    if (allZero) {
      return { blocked: true, reason: "Blocked IPv6 unspecified address '::'" };
    }

    const isLoopback =
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0 &&
      ipv6[6] === 0 &&
      ipv6[7] === 1;
    if (isLoopback) {
      return { blocked: true, reason: "Blocked IPv6 loopback address '::1'" };
    }

    if ((ipv6[0]! & 0xfe00) === 0xfc00) {
      return { blocked: true, reason: `Blocked IPv6 unique local address '${normalized}'` };
    }

    if ((ipv6[0]! & 0xffc0) === 0xfe80) {
      return { blocked: true, reason: `Blocked IPv6 link-local address '${normalized}'` };
    }

    const isIpv4Mapped =
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0xffff;
    const isIpv4Compatible =
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0 &&
      (ipv6[6] !== 0 || ipv6[7]! > 1);

    if (isIpv4Mapped || isIpv4Compatible) {
      const hi = ipv6[6]!;
      const lo = ipv6[7]!;
      const embeddedIpv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      const nested = isBlockedIpOrHost(embeddedIpv4);
      if (nested.blocked) {
        return {
          blocked: true,
          reason: `Blocked IPv4-mapped IPv6 '${normalized}' (${nested.reason})`,
        };
      }
    }
  }

  return { blocked: false };
}

function matchesDomainPattern(
  normalizedHost: string,
  rawPattern: string,
  allowMultiLevelWildcards = false,
): boolean {
  const pattern = normalizeHost(rawPattern);
  if (!pattern) {
    return false;
  }
  if (pattern === "*") {
    return true;
  }
  if (pattern.startsWith("**.")) {
    const suffix = pattern.slice(2); // ".example.com"
    return (
      normalizedHost.length > suffix.length &&
      normalizedHost.endsWith(suffix)
    );
  }
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".example.com"
    if (
      normalizedHost.length <= suffix.length ||
      !normalizedHost.endsWith(suffix)
    ) {
      return false;
    }
    if (allowMultiLevelWildcards) {
      return true;
    }
    const subdomain = normalizedHost.slice(0, normalizedHost.length - suffix.length);
    return subdomain.length > 0 && !subdomain.includes(".");
  }
  return normalizedHost === pattern;
}

/** Evaluates whether `host` is permitted under a {@link SpaceEgressPolicy}. */
export function isHostAllowedByPolicy(
  host: string,
  policy: SpaceEgressPolicy,
  options?: DomainPolicyCheckOptions,
): PolicyCheckResult {
  const normalizedHost = normalizeHost(host);
  if (!normalizedHost) {
    return { allowed: false, reason: "Empty target host" };
  }

  if (policy.blockPrivateIps !== false) {
    const blockCheck = isBlockedIpOrHost(normalizedHost);
    if (blockCheck.blocked) {
      return { allowed: false, reason: blockCheck.reason };
    }
  }

  if (policy.mode === "deny_all") {
    return { allowed: false, reason: "Egress policy mode is 'deny_all'" };
  }

  if (policy.mode === "allowlist") {
    const allowMultiLevel = options?.allowMultiLevelWildcards ?? false;
    const matched = policy.allowedDomains.some((domain) =>
      matchesDomainPattern(normalizedHost, domain, allowMultiLevel),
    );
    if (!matched) {
      return {
        allowed: false,
        reason: `Host '${normalizedHost}' is not in SpaceEgressPolicy allowlist`,
      };
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: `Unsupported egress policy mode '${String(policy.mode)}'`,
  };
}

/**
 * Host-side registry mapping opaque sandbox-safe `harness_ph_*` placeholders
 * to scoped `(connectorId, userId, allowedHosts)` bindings.
 */
export class PlaceholderRegistry {
  private readonly entries = new Map<string, PlaceholderEntry>();

  issuePlaceholder(input: IssuePlaceholderInput): string {
    if (!input.connectorId.trim()) {
      throw new Error("Placeholder 'connectorId' must be non-empty");
    }
    if (!input.userId.trim()) {
      throw new Error("Placeholder 'userId' must be non-empty");
    }
    const allowedHosts = input.allowedHosts
      .map((h) => normalizeHost(h))
      .filter((h) => h.length > 0);
    if (allowedHosts.length === 0) {
      throw new Error("Placeholder 'allowedHosts' must contain at least one host");
    }

    const token = `${PLACEHOLDER_PREFIX}${randomBytes(12).toString("hex")}`;
    this.entries.set(token, {
      connectorId: input.connectorId,
      userId: input.userId,
      allowedHosts,
    });
    return token;
  }

  revokePlaceholder(placeholder: string): boolean {
    return this.entries.delete(placeholder);
  }

  resolveForHost(
    placeholder: string,
    targetHost: string,
    tokenVault: TokenVaultLike,
  ): ResolvePlaceholderResult {
    const entry = this.entries.get(placeholder);
    if (!entry) {
      return {
        allowed: false,
        reason: "Unknown or revoked secret placeholder",
      };
    }

    const normalizedTarget = normalizeHost(targetHost);
    const hostAllowed = entry.allowedHosts.some((pattern) =>
      matchesDomainPattern(normalizedTarget, pattern),
    );
    if (!hostAllowed) {
      // Strictly return before querying tokenVault so no secret lookup occurs.
      return {
        allowed: false,
        reason: `Placeholder host scope mismatch: '${normalizedTarget}' not allowed`,
      };
    }

    const stored = tokenVault.getScopedToken(entry.connectorId, entry.userId);
    const realSecret =
      typeof stored === "string"
        ? stored
        : stored && typeof stored.accessToken === "string"
          ? stored.accessToken
          : null;

    if (!realSecret) {
      return {
        allowed: false,
        reason: `No token available in vault for connector '${entry.connectorId}'`,
      };
    }

    return {
      allowed: true,
      realSecret,
    };
  }
}

function parseTargetUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Empty target URL");
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return new URL(trimmed);
  }
  // Support CONNECT authority targets like "api.github.com:443" or "[::1]:443".
  if (!trimmed.includes("://")) {
    const scheme = trimmed.endsWith(":80") ? "http" : "https";
    return new URL(`${scheme}://${trimmed}`);
  }
  throw new Error(`Unsupported URL scheme in '${trimmed}'`);
}

function scrubBufferWithSecrets(
  input: Buffer,
  sortedSecrets: string[],
): Buffer {
  let current = input;
  const redaction = Buffer.from("[REDACTED]", "utf8");
  for (const secret of sortedSecrets) {
    if (!secret) continue;
    const needle = Buffer.from(secret, "utf8");
    if (needle.length === 0 || current.indexOf(needle) === -1) {
      continue;
    }
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < current.length) {
      const idx = current.indexOf(needle, offset);
      if (idx === -1) {
        chunks.push(current.subarray(offset));
        break;
      }
      if (idx > offset) {
        chunks.push(current.subarray(offset, idx));
      }
      chunks.push(redaction);
      offset = idx + needle.length;
    }
    current = Buffer.concat(chunks);
  }
  return current;
}

function scrubStringWithSecrets(input: string, sortedSecrets: string[]): string {
  let out = input;
  for (const secret of sortedSecrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return new Uint8Array(bytes);
}

/**
 * Host-side MITM / forward-proxy egress boundary enforcing SSRF blocks,
 * `SpaceEgressPolicy` allowlists, host-scoped secret placeholder swapping, and
 * response secret scrubbing.
 */
export class EgressProxy {
  private readonly policy: SpaceEgressPolicy;
  private readonly placeholderRegistry: PlaceholderRegistry;
  private readonly tokenVault: TokenVaultLike;
  private readonly hostname: string;
  private readonly configuredPort: number;
  private readonly upstreamFetch: UpstreamFetchFn;
  private readonly lookupFn: DnsLookupFn;
  private readonly connectFn: ConnectFn;
  private readonly allowConnectTunnel: boolean;
  private readonly maxRedirects: number;
  private readonly allowMultiLevelWildcards: boolean;
  private server: http.Server | null = null;
  private boundPort: number | null = null;
  private readonly activeTunnelSockets = new Set<Duplex>();

  constructor(options: EgressProxyOptions) {
    this.policy = options.policy;
    this.placeholderRegistry = options.placeholderRegistry;
    this.tokenVault = options.tokenVault;
    this.hostname = options.hostname ?? "127.0.0.1";
    this.configuredPort = options.port ?? 0;
    this.upstreamFetch = options.upstreamFetch ?? globalThis.fetch;
    this.lookupFn =
      options.lookupFn ??
      ((hostname, opts) => dnsLookup(hostname, opts));
    this.connectFn = options.connectFn ?? net.connect;
    this.allowConnectTunnel = options.allowConnectTunnel ?? true;
    this.maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    this.allowMultiLevelWildcards = options.allowMultiLevelWildcards ?? false;
  }

  getAddress(): EgressProxyAddress {
    if (!this.server) {
      throw new Error("EgressProxy is not running");
    }
    const addr = this.server.address();
    const port =
      (addr && typeof addr === "object" ? addr.port : this.boundPort) ??
      this.configuredPort;
    return {
      hostname: this.hostname,
      port,
      url: `http://${this.hostname}:${port}`,
    };
  }

  async start(): Promise<EgressProxyAddress> {
    if (this.server) {
      return this.getAddress();
    }

    const server = http.createServer((nodeReq, nodeRes) => {
      void this.handleNodeHttpRequest(nodeReq, nodeRes);
    });

    server.on("connect", (nodeReq, clientSocket, head) => {
      void this.handleConnectRequest(nodeReq, clientSocket, head);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.configuredPort, this.hostname, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    this.server = server;
    const addr = server.address();
    this.boundPort = addr && typeof addr === "object" ? addr.port : this.configuredPort;

    return this.getAddress();
  }

  async stop(): Promise<void> {
    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.boundPort = null;
      for (const sock of this.activeTunnelSockets) {
        if (!sock.destroyed) {
          sock.destroy();
        }
      }
      this.activeTunnelSockets.clear();
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
  }

  /**
   * Evaluates a target URL and headers against SSRF blocks, SpaceEgressPolicy,
   * and PlaceholderRegistry host bindings without issuing any upstream fetch.
   */
  evaluateRequest(
    url: string | URL,
    headers?: Headers | Record<string, string>,
  ): EgressEvaluationResult {
    let parsedUrl: URL;
    const rawUrl = url instanceof URL ? url.toString() : url;
    try {
      parsedUrl = url instanceof URL ? new URL(url.toString()) : parseTargetUrl(url);
    } catch (err) {
      return {
        allowed: false,
        status: 403,
        reason: err instanceof Error ? err.message : "Invalid target URL",
        targetUrl: rawUrl,
        targetHost: "",
        swappedSecrets: [],
      };
    }

    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return {
        allowed: false,
        status: 403,
        reason: `Unsupported protocol '${parsedUrl.protocol}'`,
        targetUrl: parsedUrl.toString(),
        targetHost: normalizeHost(parsedUrl.hostname),
        swappedSecrets: [],
      };
    }

    const targetHost = normalizeHost(parsedUrl.hostname);

    // 1. Unconditional SSRF / private IP / metadata block
    const blockResult = isBlockedIpOrHost(targetHost);
    if (blockResult.blocked) {
      return {
        allowed: false,
        status: 403,
        reason: blockResult.reason,
        targetUrl: parsedUrl.toString(),
        targetHost,
        swappedSecrets: [],
      };
    }

    // 2. Space egress policy check
    const policyResult = isHostAllowedByPolicy(targetHost, this.policy, {
      allowMultiLevelWildcards: this.allowMultiLevelWildcards,
    });
    if (!policyResult.allowed) {
      return {
        allowed: false,
        status: 403,
        reason: policyResult.reason,
        targetUrl: parsedUrl.toString(),
        targetHost,
        swappedSecrets: [],
      };
    }

    // 3. Scan headers and URL query parameters for harness_ph_* placeholders
    const incomingHeaders = new Headers(headers);
    const resolvedCache = new Map<string, string>();
    const swappedSecretSet = new Set<string>();

    const resolvePlaceholder = (ph: string): string | { error: string } => {
      const normalizedPh = ph.toLowerCase();
      const cached = resolvedCache.get(normalizedPh);
      if (cached !== undefined) {
        return cached;
      }
      const resolution = this.placeholderRegistry.resolveForHost(
        normalizedPh,
        targetHost,
        this.tokenVault,
      );
      if (!resolution.allowed || !resolution.realSecret) {
        return { error: resolution.reason ?? "Placeholder resolution failed" };
      }
      resolvedCache.set(normalizedPh, resolution.realSecret);
      swappedSecretSet.add(resolution.realSecret);
      return resolution.realSecret;
    };

    const rewrittenHeaders = new Headers();
    for (const [key, value] of incomingHeaders.entries()) {
      if (HOP_BY_HOP_REQUEST_HEADERS.has(key.toLowerCase())) {
        continue;
      }
      const matches = value.match(PLACEHOLDER_TOKEN_REGEX);
      if (!matches) {
        rewrittenHeaders.append(key, value);
        continue;
      }
      let nextValue = value;
      for (const match of matches) {
        const resolved = resolvePlaceholder(match);
        if (typeof resolved !== "string") {
          return {
            allowed: false,
            status: 403,
            reason: resolved.error,
            targetUrl: parsedUrl.toString(),
            targetHost,
            swappedSecrets: [],
          };
        }
        nextValue = nextValue.split(match).join(resolved);
      }
      rewrittenHeaders.append(key, nextValue);
    }

    // Scan and rewrite URL search params
    const paramEntries = Array.from(parsedUrl.searchParams.entries());
    if (paramEntries.length > 0) {
      const rewrittenParams = new URLSearchParams();
      for (const [paramKey, paramValue] of paramEntries) {
        let nextKey = paramKey;
        let nextVal = paramValue;

        const keyMatches = paramKey.match(PLACEHOLDER_TOKEN_REGEX);
        if (keyMatches) {
          for (const match of keyMatches) {
            const resolved = resolvePlaceholder(match);
            if (typeof resolved !== "string") {
              return {
                allowed: false,
                status: 403,
                reason: resolved.error,
                targetUrl: parsedUrl.toString(),
                targetHost,
                swappedSecrets: [],
              };
            }
            nextKey = nextKey.split(match).join(resolved);
          }
        }

        const valMatches = paramValue.match(PLACEHOLDER_TOKEN_REGEX);
        if (valMatches) {
          for (const match of valMatches) {
            const resolved = resolvePlaceholder(match);
            if (typeof resolved !== "string") {
              return {
                allowed: false,
                status: 403,
                reason: resolved.error,
                targetUrl: parsedUrl.toString(),
                targetHost,
                swappedSecrets: [],
              };
            }
            nextVal = nextVal.split(match).join(resolved);
          }
        }

        rewrittenParams.append(nextKey, nextVal);
      }
      parsedUrl.search = rewrittenParams.toString();
    }

    const swappedSecrets = Array.from(swappedSecretSet).sort(
      (a, b) => b.length - a.length,
    );

    return {
      allowed: true,
      status: 200,
      targetUrl: url instanceof URL ? url.toString() : rawUrl,
      targetHost,
      rewrittenUrl: parsedUrl.toString(),
      rewrittenHeaders,
      swappedSecrets,
    };
  }

  private async resolveAndValidateHost(
    host: string,
  ): Promise<{ allowed: boolean; addresses: string[]; reason?: string }> {
    const normalized = normalizeHost(host);
    if (!normalized) {
      return { allowed: false, addresses: [], reason: "Empty target host" };
    }

    if (
      parseIpv4Octets(normalized) !== null ||
      parseIpv6Words(normalized) !== null
    ) {
      if (this.policy.blockPrivateIps !== false) {
        const blockCheck = isBlockedIpOrHost(normalized);
        if (blockCheck.blocked) {
          return { allowed: false, addresses: [], reason: blockCheck.reason };
        }
      }
      return { allowed: true, addresses: [normalized] };
    }

    let records: DnsLookupAddress[];
    try {
      records = await this.lookupFn(normalized, { all: true });
    } catch (err) {
      return {
        allowed: false,
        addresses: [],
        reason: `DNS lookup failed for '${normalized}': ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!Array.isArray(records) || records.length === 0) {
      return {
        allowed: false,
        addresses: [],
        reason: `DNS lookup returned no addresses for '${normalized}'`,
      };
    }

    const validatedAddresses: string[] = [];
    for (const record of records) {
      const addr = normalizeHost(record?.address ?? "");
      if (
        !addr ||
        (parseIpv4Octets(addr) === null && parseIpv6Words(addr) === null)
      ) {
        return {
          allowed: false,
          addresses: [],
          reason: `DNS lookup returned invalid IP '${String(record?.address ?? "")}' for '${normalized}'`,
        };
      }
      if (this.policy.blockPrivateIps !== false) {
        const blockCheck = isBlockedIpOrHost(addr);
        if (blockCheck.blocked) {
          return {
            allowed: false,
            addresses: [],
            reason: `DNS resolved '${normalized}' to blocked address '${addr}' (${blockCheck.reason})`,
          };
        }
      }
      validatedAddresses.push(addr);
    }

    return { allowed: true, addresses: validatedAddresses };
  }

  private resolveTargetFromParts(
    method: string,
    rawUrl: string,
    headers: Headers,
  ): string | null {
    const headerTarget = headers.get("x-target-url")?.trim();
    if (headerTarget) {
      return headerTarget;
    }

    if (method.toUpperCase() === "CONNECT") {
      return rawUrl;
    }

    if (/^https?:\/\//i.test(rawUrl)) {
      const addr = this.server
        ? `${this.hostname}:${this.boundPort ?? this.configuredPort}`
        : "";
      try {
        const parsed = new URL(rawUrl);
        const reqHostPort = parsed.port
          ? `${normalizeHost(parsed.hostname)}:${parsed.port}`
          : normalizeHost(parsed.hostname);
        const isSelfTargeted =
          reqHostPort === addr ||
          (parsed.port === String(this.boundPort ?? "") &&
            (normalizeHost(parsed.hostname) === "127.0.0.1" ||
              normalizeHost(parsed.hostname) === "localhost"));
        if (isSelfTargeted) {
          const pathTarget = parsed.pathname.slice(1);
          if (/^https?:\/\//i.test(pathTarget)) {
            return `${pathTarget}${parsed.search}`;
          }
          return null;
        }
      } catch {
        // fall through to returning rawUrl
      }
      return rawUrl;
    }

    if (rawUrl.startsWith("/")) {
      const pathTarget = rawUrl.slice(1);
      if (/^https?:\/\//i.test(pathTarget)) {
        return pathTarget;
      }
    }

    return null;
  }

  private async executeProxyFetch(
    method: string,
    targetUrl: string,
    originalHeaders: Headers,
    bodyBuffer?: Uint8Array,
  ): Promise<Response> {
    if (method.toUpperCase() === "CONNECT") {
      if (!this.allowConnectTunnel) {
        return Response.json(
          { error: "CONNECT tunneling is disabled" },
          { status: 405 },
        );
      }
      const evaluation = this.evaluateRequest(targetUrl, originalHeaders);
      if (!evaluation.allowed) {
        return Response.json(
          { error: evaluation.reason ?? "Egress request blocked" },
          { status: 403 },
        );
      }
      const dnsCheck = await this.resolveAndValidateHost(evaluation.targetHost);
      if (!dnsCheck.allowed) {
        return Response.json(
          { error: dnsCheck.reason ?? "Egress DNS blocked" },
          { status: 403 },
        );
      }
      return new Response("Connection Established", { status: 200 });
    }

    let currentUrl = targetUrl;
    let currentMethod = method.toUpperCase();
    let currentBody: Uint8Array | undefined = bodyBuffer;
    const allSwappedSecrets = new Set<string>();
    let upstreamRes: Response | null = null;

    for (let hop = 0; ; hop += 1) {
      const evaluation = this.evaluateRequest(currentUrl, originalHeaders);
      if (!evaluation.allowed) {
        return Response.json(
          { error: evaluation.reason ?? "Egress request blocked" },
          { status: 403 },
        );
      }

      const dnsCheck = await this.resolveAndValidateHost(evaluation.targetHost);
      if (!dnsCheck.allowed) {
        return Response.json(
          { error: dnsCheck.reason ?? "Egress DNS blocked" },
          { status: 403 },
        );
      }

      for (const secret of evaluation.swappedSecrets) {
        allSwappedSecrets.add(secret);
      }

      upstreamRes = await this.upstreamFetch(evaluation.rewrittenUrl!, {
        method: currentMethod,
        headers: evaluation.rewrittenHeaders,
        redirect: "manual",
        ...(currentBody !== undefined
          ? { body: toArrayBufferView(currentBody) }
          : {}),
      });

      if (!REDIRECT_STATUSES.has(upstreamRes.status)) {
        break;
      }

      const location = upstreamRes.headers.get("location");
      if (!location) {
        break;
      }

      await upstreamRes.body?.cancel?.().catch(() => {});

      if (hop >= this.maxRedirects) {
        return Response.json(
          { error: `Egress redirect limit (${this.maxRedirects}) exceeded` },
          { status: 403 },
        );
      }

      let nextUrl: string;
      try {
        nextUrl = new URL(location, evaluation.rewrittenUrl!).toString();
      } catch {
        return Response.json(
          { error: `Invalid redirect Location '${location}'` },
          { status: 403 },
        );
      }

      currentUrl = nextUrl;
      if (
        upstreamRes.status === 303 ||
        ((upstreamRes.status === 301 || upstreamRes.status === 302) &&
          currentMethod !== "GET" &&
          currentMethod !== "HEAD")
      ) {
        currentMethod = "GET";
        currentBody = undefined;
      }
    }

    if (!upstreamRes) {
      return Response.json({ error: "Upstream fetch failed" }, { status: 502 });
    }

    const sortedSecrets = Array.from(allSwappedSecrets).sort(
      (a, b) => b.length - a.length,
    );
    if (sortedSecrets.length === 0) {
      return upstreamRes;
    }

    // 5. Scrub any occurrences of swappedSecrets from response headers and body
    const scrubbedHeaders = new Headers();
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key.toLowerCase() === "content-length") {
        continue;
      }
      scrubbedHeaders.append(
        key,
        scrubStringWithSecrets(value, sortedSecrets),
      );
    }

    if (NULL_BODY_STATUSES.has(upstreamRes.status)) {
      return new Response(null, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: scrubbedHeaders,
      });
    }

    const rawBody = Buffer.from(await upstreamRes.arrayBuffer());
    const scrubbedBody = scrubBufferWithSecrets(rawBody, sortedSecrets);

    return new Response(toArrayBufferView(scrubbedBody), {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: scrubbedHeaders,
    });
  }

  private async handleNodeHttpRequest(
    nodeReq: http.IncomingMessage,
    nodeRes: http.ServerResponse,
  ): Promise<void> {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(nodeReq.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) {
            headers.append(k, item);
          }
        } else {
          headers.append(k, v);
        }
      }

      const method = (nodeReq.method ?? "GET").toUpperCase();
      const targetUrl = this.resolveTargetFromParts(
        method,
        nodeReq.url ?? "/",
        headers,
      );

      let response: Response;
      if (!targetUrl) {
        response = Response.json(
          { error: "Missing target URL (provide proxy URL or x-target-url header)" },
          { status: 400 },
        );
      } else {
        let bodyBuffer: Uint8Array | undefined;
        if (method !== "GET" && method !== "HEAD") {
          const chunks: Buffer[] = [];
          for await (const chunk of nodeReq) {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          }
          if (chunks.length > 0) {
            bodyBuffer = Buffer.concat(chunks);
          }
        }
        response = await this.executeProxyFetch(
          method,
          targetUrl,
          headers,
          bodyBuffer,
        );
      }

      const outHeaders: Record<string, string | string[]> = {};
      for (const [key, value] of response.headers.entries()) {
        if (key.toLowerCase() === "transfer-encoding") {
          continue;
        }
        const existing = outHeaders[key];
        if (existing === undefined) {
          outHeaders[key] = value;
        } else if (Array.isArray(existing)) {
          existing.push(value);
        } else {
          outHeaders[key] = [existing, value];
        }
      }

      nodeRes.writeHead(response.status, response.statusText, outHeaders);
      if (NULL_BODY_STATUSES.has(response.status) || method === "HEAD") {
        nodeRes.end();
        return;
      }
      const resBuf = Buffer.from(await response.arrayBuffer());
      nodeRes.end(resBuf);
    } catch (err) {
      if (!nodeRes.headersSent) {
        nodeRes.writeHead(502, { "content-type": "application/json" });
        nodeRes.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : "Proxy request failed",
          }),
        );
      } else {
        nodeRes.destroy();
      }
    }
  }

  private async handleConnectRequest(
    nodeReq: http.IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const sendTunnelError = (
      statusCode: number,
      statusText: string,
      message: string,
    ): void => {
      if (!clientSocket.destroyed) {
        const body = JSON.stringify({ error: message });
        clientSocket.write(
          `HTTP/1.1 ${statusCode} ${statusText}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
        clientSocket.destroy();
      }
    };

    if (!this.allowConnectTunnel) {
      sendTunnelError(405, "Method Not Allowed", "CONNECT tunneling is disabled");
      return;
    }

    const rawAuthority = (nodeReq.url ?? "").trim();
    if (!rawAuthority) {
      sendTunnelError(400, "Bad Request", "Missing CONNECT target authority");
      return;
    }

    let parsedPort = 443;
    try {
      const parsed = parseTargetUrl(rawAuthority);
      if (parsed.port) {
        const portNum = Number(parsed.port);
        if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
          sendTunnelError(400, "Bad Request", "Invalid CONNECT port");
          return;
        }
        parsedPort = portNum;
      }
    } catch (err) {
      sendTunnelError(
        403,
        "Forbidden",
        err instanceof Error ? err.message : "Invalid CONNECT authority",
      );
      return;
    }

    const headers = new Headers();
    for (const [k, v] of Object.entries(nodeReq.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else {
        headers.append(k, v);
      }
    }

    const evaluation = this.evaluateRequest(rawAuthority, headers);
    if (!evaluation.allowed) {
      sendTunnelError(
        403,
        "Forbidden",
        evaluation.reason ?? "CONNECT target blocked",
      );
      return;
    }

    const dnsCheck = await this.resolveAndValidateHost(evaluation.targetHost);
    if (!dnsCheck.allowed || dnsCheck.addresses.length === 0) {
      sendTunnelError(
        403,
        "Forbidden",
        dnsCheck.reason ?? "CONNECT DNS resolution blocked",
      );
      return;
    }

    if (clientSocket.destroyed) {
      return;
    }

    const targetIp = dnsCheck.addresses[0]!;
    const upstreamSocket = this.connectFn({
      host: targetIp,
      port: parsedPort,
    });

    this.activeTunnelSockets.add(clientSocket);
    this.activeTunnelSockets.add(upstreamSocket);

    const cleanup = (): void => {
      this.activeTunnelSockets.delete(clientSocket);
      this.activeTunnelSockets.delete(upstreamSocket);
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
    };

    upstreamSocket.once("connect", () => {
      if (clientSocket.destroyed) {
        cleanup();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.once("error", (err) => {
      if (!clientSocket.destroyed && !clientSocket.writableEnded) {
        sendTunnelError(
          502,
          "Bad Gateway",
          `Tunnel connection failed: ${err.message}`,
        );
      }
      cleanup();
    });

    clientSocket.once("error", cleanup);
    upstreamSocket.once("close", cleanup);
    clientSocket.once("close", cleanup);
  }
}

import { randomBytes } from "node:crypto";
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

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const dotted = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (dotted) {
    const octets: number[] = [];
    for (let i = 1; i <= 4; i++) {
      const part = dotted[i]!;
      if (part.length > 1 && part.startsWith("0")) {
        return null;
      }
      const val = Number(part);
      if (!Number.isInteger(val) || val < 0 || val > 255) {
        return null;
      }
      octets.push(val);
    }
    return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
  }

  // Block integer/hex IPv4 representations (e.g. 2130706433 or 0x7f000001).
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/.test(host)) {
    const num = Number(host);
    if (Number.isInteger(num) && num >= 0 && num <= 0xffffffff) {
      return [
        (num >>> 24) & 0xff,
        (num >>> 16) & 0xff,
        (num >>> 8) & 0xff,
        num & 0xff,
      ];
    }
  }

  return null;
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

function matchesDomainPattern(normalizedHost: string, rawPattern: string): boolean {
  const pattern = normalizeHost(rawPattern);
  if (!pattern) {
    return false;
  }
  if (pattern === "*") {
    return true;
  }
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".example.com"
    return (
      normalizedHost.length > suffix.length &&
      normalizedHost.endsWith(suffix)
    );
  }
  return normalizedHost === pattern;
}

/** Evaluates whether `host` is permitted under a {@link SpaceEgressPolicy}. */
export function isHostAllowedByPolicy(
  host: string,
  policy: SpaceEgressPolicy,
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
    const matched = policy.allowedDomains.some((domain) =>
      matchesDomainPattern(normalizedHost, domain),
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
  private server: ReturnType<typeof Bun.serve> | null = null;

  constructor(options: EgressProxyOptions) {
    this.policy = options.policy;
    this.placeholderRegistry = options.placeholderRegistry;
    this.tokenVault = options.tokenVault;
    this.hostname = options.hostname ?? "127.0.0.1";
    this.configuredPort = options.port ?? 0;
    this.upstreamFetch = options.upstreamFetch ?? globalThis.fetch;
  }

  getAddress(): EgressProxyAddress {
    if (!this.server) {
      throw new Error("EgressProxy is not running");
    }
    const port = this.server.port ?? this.configuredPort;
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

    this.server = Bun.serve({
      hostname: this.hostname,
      port: this.configuredPort,
      fetch: (req) => this.handleIncomingRequest(req),
    });

    return this.getAddress();
  }

  async stop(): Promise<void> {
    if (this.server) {
      this.server.stop(true);
      this.server = null;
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
    const policyResult = isHostAllowedByPolicy(targetHost, this.policy);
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

  private resolveTargetFromRequest(req: Request): string | null {
    const headerTarget = req.headers.get("x-target-url")?.trim();
    if (headerTarget) {
      return headerTarget;
    }

    if (req.method.toUpperCase() === "CONNECT") {
      return req.url;
    }

    const addr = this.server
      ? `${this.hostname}:${this.server.port ?? this.configuredPort}`
      : "";

    try {
      const parsed = new URL(req.url);
      const reqHostPort = parsed.port
        ? `${normalizeHost(parsed.hostname)}:${parsed.port}`
        : normalizeHost(parsed.hostname);

      const isSelfTargeted =
        reqHostPort === addr ||
        (parsed.port === String(this.server?.port ?? "") &&
          (normalizeHost(parsed.hostname) === "127.0.0.1" ||
            normalizeHost(parsed.hostname) === "localhost"));

      if (isSelfTargeted) {
        const pathTarget = parsed.pathname.slice(1);
        if (/^https?:\/\//i.test(pathTarget)) {
          return `${pathTarget}${parsed.search}`;
        }
        return null;
      }

      // Forward-proxy HTTP request with absolute URL in request line.
      return req.url;
    } catch {
      return req.url || null;
    }
  }

  private async handleIncomingRequest(req: Request): Promise<Response> {
    const targetUrl = this.resolveTargetFromRequest(req);
    if (!targetUrl) {
      return Response.json(
        { error: "Missing target URL (provide proxy URL or x-target-url header)" },
        { status: 400 },
      );
    }

    const evaluation = this.evaluateRequest(targetUrl, req.headers);
    if (!evaluation.allowed) {
      return Response.json(
        { error: evaluation.reason ?? "Egress request blocked" },
        { status: 403 },
      );
    }

    if (req.method.toUpperCase() === "CONNECT") {
      return new Response("Connection Established", { status: 200 });
    }

    const method = req.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD" && req.body !== null;
    const bodyBuffer = hasBody ? await req.arrayBuffer() : undefined;

    const upstreamRes = await this.upstreamFetch(evaluation.rewrittenUrl!, {
      method,
      headers: evaluation.rewrittenHeaders,
      ...(bodyBuffer !== undefined ? { body: bodyBuffer } : {}),
    });

    if (evaluation.swappedSecrets.length === 0) {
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
        scrubStringWithSecrets(value, evaluation.swappedSecrets),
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
    const scrubbedBody = scrubBufferWithSecrets(
      rawBody,
      evaluation.swappedSecrets,
    );

    return new Response(scrubbedBody, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: scrubbedHeaders,
    });
  }
}

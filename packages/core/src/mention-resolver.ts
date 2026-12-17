import { lookup as dnsLookup } from "node:dns/promises";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { MaybePromise } from "./types";

export type MentionKind =
  | "file"
  | "folder"
  | "symbol"
  | "git"
  | "diagnostics"
  | "url";

export interface MentionToken {
  kind: MentionKind;
  raw: string;
  ref: string;
  startLine?: number;
  endLine?: number;
}

export interface MentionPathValidationResult {
  allowed: boolean;
  resolvedPath?: string;
  reason?: string;
}

export interface MentionDiagnosticEntry {
  file: string;
  line: number;
  character: number;
  severity?: string;
  message: string;
}

export interface MentionDnsAddress {
  address: string;
  family: number;
}

export type MentionDnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<MentionDnsAddress[]>;

export interface ResolveMentionsOptions {
  workspaceDir: string;
  /** Session context window budget in tokens; attachments are capped at <=25% of budget. */
  contextBudgetTokens?: number;
  /** Explicit maximum total attachment bytes (defaults to min(128KB, 25% of contextBudgetTokens)). */
  maxTotalBytes?: number;
  /** Explicit per-attachment byte cap (defaults to 32KB). */
  maxPerAttachmentBytes?: number;
  /** Optional PathGuard validator callback (e.g. wrapping `@harness/sandbox`'s `classifyPath`). */
  validatePath?: (
    targetPath: string,
    workspaceDir: string,
  ) => MaybePromise<MentionPathValidationResult>;
  /** Optional LSP diagnostics provider powering `@diagnostics`. */
  getDiagnostics?: () =>
    | Promise<readonly MentionDiagnosticEntry[]>
    | readonly MentionDiagnosticEntry[];
  /** Optional git command runner powering `@git`. */
  runGit?: (args: string[], cwd: string) => Promise<string>;
  /** Must be true (or provide `fetchUrl`) to allow `@url` fetching. Fail-closed by default. */
  allowUrls?: boolean;
  /** Optional URL fetcher powering `@url` (always wrapped in `<untrusted_external_content>`). */
  fetchUrl?: (url: string) => Promise<string>;
  /** Optional fetch implementation used for SSRF-hardened `@url` fetching when `fetchUrl` is omitted. */
  fetchFn?: typeof fetch;
  /** Optional DNS lookup function used for SSRF IP validation on `@url`. */
  lookupFn?: MentionDnsLookupFn;
  /** Timeout for `@url` fetches in ms (clamped to `<= 10_000`). Defaults to `10_000`. */
  urlTimeoutMs?: number;
  /** Max response bytes read for `@url` fetches (clamped to `<= 256 KiB`). Defaults to `256 KiB`. */
  maxUrlResponseBytes?: number;
}

export interface ResolvedMentionAttachment {
  kind: MentionKind;
  ref: string;
  content: string;
  truncated: boolean;
  bytes: number;
  untrusted?: boolean;
  error?: string;
}

export interface ResolveMentionsResult {
  tokens: MentionToken[];
  attachments: ResolvedMentionAttachment[];
  /** Formatted `<context_attachment>` blocks ready for injection into the user turn message. */
  contextBlock: string;
  totalBytes: number;
  truncatedCount: number;
}

const DEFAULT_MAX_PER_ATTACHMENT_BYTES = 32 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024;
const MAX_URL_RESPONSE_BYTES = 256 * 1024;
const MAX_URL_TIMEOUT_MS = 10_000;
const MAX_URL_REDIRECTS = 5;
const MAX_FOLDER_ENTRIES = 200;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const PROTECTED_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env(\.(?!example$|sample$|template$).*)?$/i,
  /(^|\/)\.git\/(config|hooks(\/|$)|credentials)/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|\/)\.aws\/credentials$/i,
  /(^|\/)\.harness\/secrets(\/|$)/i,
  /(^|\/)\.docker\/config\.json$/i,
  /(^|\/)\.kube\/config$/i,
  /(^|\/)\.git-credentials$/i,
  /(^|\/)application_default_credentials\.json$/i,
  /\.(pem|key|p12)$/i,
];

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeContextDelimiters(value: string): string {
  return value
    .replace(/<\/?untrusted_external_content\b/gi, (m) => `&lt;${m.slice(1)}`)
    .replace(/<\/?context_attachment\b/gi, (m) => `&lt;${m.slice(1)}`);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function normalizeHost(rawHost: string): string {
  let host = rawHost.trim().toLowerCase();
  if (!host) {
    return "";
  }
  if (host.startsWith("[")) {
    const closeIdx = host.indexOf("]");
    host = closeIdx !== -1 ? host.slice(1, closeIdx) : host.slice(1);
  } else {
    const firstColon = host.indexOf(":");
    const lastColon = host.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      host = host.slice(0, firstColon);
    }
  }
  const zoneIdx = host.indexOf("%");
  if (zoneIdx !== -1) {
    host = host.slice(0, zoneIdx);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function parseIpv4Part(part: string): number | null {
  if (!part) return null;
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
  if (!host || host.includes(":")) return null;
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    const val = parseIpv4Part(part);
    if (val === null) return null;
    nums.push(val);
  }
  if (nums.length === 1) {
    const v = nums[0]!;
    return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  }
  if (nums.length === 2) {
    const [a, b] = nums as [number, number];
    if (a > 0xff || b > 0xffffff) return null;
    return [a, (b >>> 16) & 0xff, (b >>> 8) & 0xff, b & 0xff];
  }
  if (nums.length === 3) {
    const [a, b, c] = nums as [number, number, number];
    if (a > 0xff || b > 0xff || c > 0xffff) return null;
    return [a, b, (c >>> 8) & 0xff, c & 0xff];
  }
  const [a, b, c, d] = nums as [number, number, number, number];
  if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) return null;
  return [a, b, c, d];
}

function parseIpv6Words(host: string): Uint16Array | null {
  if (!host.includes(":")) return null;
  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (
    segmentStr: string,
    allowIpv4Tail: boolean,
  ): number[] | null => {
    if (!segmentStr) return [];
    const rawParts = segmentStr.split(":");
    const words: number[] = [];
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = rawParts[i]!;
      if (!part) return null;
      if (part.includes(".")) {
        if (!allowIpv4Tail || i !== rawParts.length - 1) return null;
        const ipv4 = parseIpv4Octets(part);
        if (!ipv4) return null;
        words.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        words.push(Number.parseInt(part, 16));
      }
    }
    return words;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSegmentList(doubleColonParts[0]!, false);
    const right = parseSegmentList(doubleColonParts[1]!, true);
    if (!left || !right) return null;
    const zeroCount = 8 - (left.length + right.length);
    if (zeroCount < 1) return null;
    const out = new Uint16Array(8);
    let idx = 0;
    for (const w of left) out[idx++] = w;
    idx += zeroCount;
    for (const w of right) out[idx++] = w;
    return out;
  }

  const words = parseSegmentList(host, true);
  if (!words || words.length !== 8) return null;
  return Uint16Array.from(words);
}

function isBlockedIpv4Octets(
  ipv4: [number, number, number, number],
  labelHost: string,
): string | null {
  const [a, b, c, d] = ipv4;
  if (a === 127) return `Blocked IPv4 loopback address '${labelHost}'`;
  if (a === 0) return `Blocked IPv4 unspecified network '${labelHost}'`;
  if (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  ) {
    return `Blocked RFC1918 private IPv4 '${labelHost}'`;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return `Blocked CGNAT IPv4 '${labelHost}'`;
  }
  if (a === 169 && b === 254) {
    return c === 169 && d === 254
      ? "Blocked cloud metadata IPv4 '169.254.169.254'"
      : `Blocked link-local IPv4 '${labelHost}'`;
  }
  return null;
}

/**
 * Checks whether a host or IP literal resolves to loopback, RFC1918, link-local,
 * cloud metadata, CGNAT, ULA, or IPv4-mapped private ranges.
 */
export function isBlockedMentionHost(host: string): {
  blocked: boolean;
  reason?: string;
} {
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
    const reason = isBlockedIpv4Octets(ipv4, normalized);
    return reason ? { blocked: true, reason } : { blocked: false };
  }

  const ipv6 = parseIpv6Words(normalized);
  if (ipv6) {
    if (ipv6.every((w) => w === 0)) {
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
      return {
        blocked: true,
        reason: `Blocked IPv6 unique local address '${normalized}'`,
      };
    }
    if ((ipv6[0]! & 0xffc0) === 0xfe80) {
      return {
        blocked: true,
        reason: `Blocked IPv6 link-local address '${normalized}'`,
      };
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
      ipv6[5] === 0;
    if (isIpv4Mapped || isIpv4Compatible) {
      const mapped: [number, number, number, number] = [
        (ipv6[6]! >>> 8) & 0xff,
        ipv6[6]! & 0xff,
        (ipv6[7]! >>> 8) & 0xff,
        ipv6[7]! & 0xff,
      ];
      const reason = isBlockedIpv4Octets(mapped, normalized);
      if (reason) {
        return { blocked: true, reason };
      }
    }
    return { blocked: false };
  }

  return { blocked: false };
}

async function validateMentionUrlTarget(
  rawUrl: string,
  options: { lookupFn?: MentionDnsLookupFn; skipDnsWhenCustomFetcher?: boolean },
): Promise<URL> {
  const parsedUrl = new URL(rawUrl);
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error(`Unsupported URL protocol "${parsedUrl.protocol}"`);
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error("Blocked URL containing embedded credentials");
  }
  const hostCheck = isBlockedMentionHost(parsedUrl.hostname);
  if (hostCheck.blocked) {
    throw new Error(hostCheck.reason ?? `Blocked URL host "${parsedUrl.hostname}"`);
  }

  const normalized = normalizeHost(parsedUrl.hostname);
  const isIpLiteral =
    parseIpv4Octets(normalized) !== null || parseIpv6Words(normalized) !== null;

  if (!isIpLiteral && (options.lookupFn || !options.skipDnsWhenCustomFetcher)) {
    const lookup = options.lookupFn ?? (dnsLookup as unknown as MentionDnsLookupFn);
    let addresses: MentionDnsAddress[];
    try {
      addresses = await lookup(normalized, { all: true });
    } catch (err) {
      throw new Error(
        `DNS resolution failed for "${normalized}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new Error(`DNS resolution returned no addresses for "${normalized}"`);
    }
    for (const addr of addresses) {
      const addrCheck = isBlockedMentionHost(addr.address);
      if (addrCheck.blocked) {
        throw new Error(
          addrCheck.reason ??
            `DNS resolved "${normalized}" to blocked IP "${addr.address}"`,
        );
      }
    }
  }

  return parsedUrl;
}

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength <= maxBytes) {
      return { text: Buffer.from(buf).toString("utf8"), truncated: false };
    }
    return {
      text: sliceUtf8ToBytes(Buffer.from(buf.subarray(0, maxBytes)).toString("utf8"), maxBytes),
      truncated: true,
    };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const take = maxBytes - total;
        if (take > 0) {
          chunks.push(value.subarray(0, take));
          total += take;
        }
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = Buffer.concat(chunks, total);
  // Decode avoiding trailing incomplete multi-byte UTF-8 sequences if truncated
  let decoded = merged.toString("utf8");
  if (truncated) {
    decoded = decoded.replace(/\uFFFD+$/g, "");
  }
  return { text: decoded, truncated };
}

async function fetchSafeUrlBody(
  rawUrl: string,
  options: ResolveMentionsOptions,
): Promise<string> {
  if (options.fetchUrl) {
    await validateMentionUrlTarget(rawUrl, {
      lookupFn: options.lookupFn,
      skipDnsWhenCustomFetcher: !options.lookupFn,
    });
    return await options.fetchUrl(rawUrl);
  }

  const fetchImpl = options.fetchFn ?? fetch;
  const timeoutMs = Math.max(
    100,
    Math.min(MAX_URL_TIMEOUT_MS, options.urlTimeoutMs ?? MAX_URL_TIMEOUT_MS),
  );
  const maxBytes = Math.max(
    1024,
    Math.min(
      MAX_URL_RESPONSE_BYTES,
      options.maxUrlResponseBytes ?? MAX_URL_RESPONSE_BYTES,
    ),
  );

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_URL_REDIRECTS; hop += 1) {
    await validateMentionUrlTarget(currentUrl, {
      lookupFn: options.lookupFn,
      skipDnsWhenCustomFetcher: false,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let res: Response;
    try {
      res = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new Error(`HTTP ${res.status} redirect missing Location header`);
      }
      if (hop >= MAX_URL_REDIRECTS) {
        throw new Error(`Exceeded maximum ${MAX_URL_REDIRECTS} URL redirects`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${res.status} fetching URL`);
    }

    const { text, truncated } = await readBoundedResponseText(res, maxBytes);
    return truncated
      ? `${text}\n[... truncated at ${maxBytes} bytes ...]`
      : text;
  }

  throw new Error(`Exceeded maximum ${MAX_URL_REDIRECTS} URL redirects`);
}

function sliceUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let used = 0;
  let out = "";
  for (const ch of text) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

async function defaultValidateWorkspacePath(
  targetPath: string,
  workspaceDir: string,
): Promise<MentionPathValidationResult> {
  const wsAbs = resolve(workspaceDir);
  let wsReal = wsAbs;
  try {
    wsReal = await realpath(wsAbs);
  } catch {
    // Keep lexical path if workspace does not exist yet
  }

  const candidate = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(wsAbs, targetPath);

  let candidateReal = candidate;
  if (await pathExists(candidate)) {
    try {
      candidateReal = await realpath(candidate);
    } catch {
      return { allowed: false, reason: "Failed to resolve symlink realpath" };
    }
  }

  const rel = relative(wsReal, candidateReal).replace(/\\/g, "/");
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return {
      allowed: false,
      resolvedPath: candidateReal,
      reason: `Path "${targetPath}" escapes workspace root`,
    };
  }

  for (const pattern of PROTECTED_PATH_PATTERNS) {
    if (pattern.test(rel) || pattern.test(candidateReal.replace(/\\/g, "/"))) {
      return {
        allowed: false,
        resolvedPath: candidateReal,
        reason: `Path "${targetPath}" is a protected secret/config path`,
      };
    }
  }

  return { allowed: true, resolvedPath: candidateReal };
}

function truncateUtf8(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const bufLen = Buffer.byteLength(text, "utf8");
  if (bufLen <= maxBytes) {
    return { text, truncated: false };
  }
  const notice = `\n[... truncated to ${maxBytes} bytes ...]`;
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  const contentBudget = Math.max(0, maxBytes - noticeBytes);
  const slice = sliceUtf8ToBytes(text, contentBudget);
  return {
    text: maxBytes >= noticeBytes ? `${slice}${notice}` : sliceUtf8ToBytes(text, maxBytes),
    truncated: true,
  };
}

function parseLineRange(ref: string): {
  path: string;
  startLine?: number;
  endLine?: number;
} {
  const match = ref.match(/^(.*?)#L(\d+)(?:-L?(\d+))?$/);
  if (!match) {
    return { path: ref };
  }
  const startLine = Number.parseInt(match[2]!, 10);
  const endLine = match[3] ? Number.parseInt(match[3], 10) : startLine;
  return {
    path: match[1]!,
    startLine: Math.max(1, startLine),
    endLine: Math.max(startLine, endLine),
  };
}

/**
 * Extracts structured `@` mention tokens from a user prompt:
 * - `@file:path#L10-40` or bare `@path/to/file.ts#L10-40`
 * - `@folder:path`
 * - `@symbol:IdentifierName`
 * - `@git` / `@git:diff` / `@git:staged` / `@git:HEAD~1`
 * - `@diagnostics`
 * - `@url:https://...`
 */
export function parseMentions(text: string): MentionToken[] {
  const tokens: MentionToken[] = [];
  const seen = new Set<string>();

  const mentionRe =
    /(?:^|[\s([{"'])(@(?:(file|folder|symbol|git|diagnostics|url)(?::([^\s,;)"']+))?|([A-Za-z0-9_./-]+\.[A-Za-z0-9_-]+(?:#L\d+(?:-L?\d+)?)?)))/g;

  let match: RegExpExecArray | null;
  while ((match = mentionRe.exec(text)) !== null) {
    let raw = match[1]!;
    const explicitKind = match[2] as MentionKind | undefined;
    let explicitRef = match[3];
    const bareFile = match[4];

    // Strip trailing `]` only when brackets are unbalanced (preserving IPv6 URLs like http://[::1]:8080)
    if (explicitRef) {
      while (explicitRef.endsWith("]")) {
        const opens = (explicitRef.match(/\[/g) ?? []).length;
        const closes = (explicitRef.match(/\]/g) ?? []).length;
        if (closes > opens) {
          explicitRef = explicitRef.slice(0, -1);
          raw = raw.slice(0, -1);
        } else {
          break;
        }
      }
    }

    let token: MentionToken | null = null;

    if (explicitKind) {
      if (explicitKind === "diagnostics") {
        token = { kind: "diagnostics", raw, ref: explicitRef ?? "workspace" };
      } else if (explicitKind === "git") {
        token = { kind: "git", raw, ref: explicitRef ?? "diff" };
      } else if (explicitRef) {
        if (explicitKind === "file") {
          const parsed = parseLineRange(explicitRef);
          token = {
            kind: "file",
            raw,
            ref: parsed.path,
            startLine: parsed.startLine,
            endLine: parsed.endLine,
          };
        } else {
          token = { kind: explicitKind, raw, ref: explicitRef };
        }
      }
    } else if (bareFile) {
      // Avoid matching domain-only strings with no slash unless they look like code files
      if (!bareFile.includes("/") && !bareFile.includes("#L")) {
        const ext = basename(bareFile).split(".").pop()?.toLowerCase() ?? "";
        const commonCodeExts = new Set([
          "ts",
          "tsx",
          "js",
          "jsx",
          "mjs",
          "cjs",
          "json",
          "md",
          "py",
          "rs",
          "go",
          "toml",
          "yaml",
          "yml",
          "css",
          "html",
          "sql",
          "sh",
        ]);
        if (!commonCodeExts.has(ext)) {
          continue;
        }
      }
      const parsed = parseLineRange(bareFile);
      token = {
        kind: "file",
        raw,
        ref: parsed.path,
        startLine: parsed.startLine,
        endLine: parsed.endLine,
      };
    }

    if (token) {
      const dedupeKey = `${token.kind}:${token.ref}:${token.startLine ?? ""}:${token.endLine ?? ""}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        tokens.push(token);
      }
    }
  }

  return tokens;
}

async function buildFolderListing(
  dirPath: string,
  workspaceDir: string,
  validatePath: (
    targetPath: string,
    workspaceDir: string,
  ) => MaybePromise<MentionPathValidationResult>,
  maxDepth = 3,
): Promise<string> {
  const lines: string[] = [];
  const walk = async (current: string, depth: number) => {
    if (depth > maxDepth || lines.length >= MAX_FOLDER_ENTRIES) return;
    let entries;
    try {
      entries = (await readdir(current, { withFileTypes: true })).sort(
        (a, b) => a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const entry of entries) {
      if (lines.length >= MAX_FOLDER_ENTRIES) break;
      if (
        entry.name === ".git" ||
        entry.name === "node_modules" ||
        entry.name === "dist"
      ) {
        continue;
      }
      const full = join(current, entry.name);
      const rel = relative(workspaceDir, full).replace(/\\/g, "/");
      const check = await validatePath(rel, workspaceDir);
      if (!check.allowed) {
        continue;
      }
      lines.push(entry.isDirectory() ? `${rel}/` : rel);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      }
    }
  };
  await walk(dirPath, 0);
  if (lines.length >= MAX_FOLDER_ENTRIES) {
    lines.push(`[... capped at ${MAX_FOLDER_ENTRIES} entries ...]`);
  }
  return lines.join("\n");
}

async function findSymbolSnippets(
  symbolName: string,
  workspaceDir: string,
  validatePath: (
    targetPath: string,
    workspaceDir: string,
  ) => MaybePromise<MentionPathValidationResult>,
): Promise<string> {
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const defRe = new RegExp(
    `\\b(?:export\\s+)?(?:async\\s+)?(?:function|class|interface|type|const|let|var|enum|def|struct|fn|trait)\\s+${escaped}\\b`,
  );
  const matches: string[] = [];
  const visitedFiles = { count: 0 };

  const walk = async (dir: string, depth: number) => {
    if (depth > 6 || matches.length >= 5 || visitedFiles.count >= 1500) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (matches.length >= 5 || visitedFiles.count >= 1500) break;
      if (
        entry.name.startsWith(".") ||
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === "target"
      ) {
        continue;
      }
      const full = join(dir, entry.name);
      const rel = relative(workspaceDir, full).replace(/\\/g, "/");
      const check = await validatePath(rel, workspaceDir);
      if (!check.allowed || !check.resolvedPath) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(check.resolvedPath, depth + 1);
      } else if (entry.isFile()) {
        visitedFiles.count += 1;
        try {
          const st = await stat(check.resolvedPath);
          if (st.size > 512 * 1024) continue;
          const content = await readFile(check.resolvedPath, "utf8");
          if (!content.includes(symbolName)) continue;
          const lines = content.split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            if (defRe.test(lines[i]!)) {
              const start = Math.max(0, i);
              const end = Math.min(lines.length, i + 20);
              const snippet = lines
                .slice(start, end)
                .map((l, idx) => `${start + idx + 1}: ${l}`)
                .join("\n");
              matches.push(`// ${rel}#L${start + 1}-${end}\n${snippet}`);
              break;
            }
          }
        } catch {
          // Ignore unreadable files
        }
      }
    }
  };

  const rootCheck = await validatePath(".", workspaceDir);
  if (!rootCheck.allowed || !rootCheck.resolvedPath) {
    return `Blocked symbol search: ${rootCheck.reason ?? "workspace access denied"}`;
  }
  await walk(rootCheck.resolvedPath, 0);
  return matches.length > 0
    ? matches.join("\n\n")
    : `No definition found for symbol "${symbolName}" in workspace.`;
}

async function defaultRunGit(args: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(
      stderr.trim() || `git ${args.join(" ")} exited with ${exitCode}`,
    );
  }
  return stdout;
}

/**
 * Resolves structured `@` mentions in `prompt` server-side into bounded
 * `<context_attachment>` blocks suitable for appending to the turn's user
 * message without mutating the frozen session `systemPrompt`.
 */
export async function resolveMentions(
  prompt: string,
  options: ResolveMentionsOptions,
): Promise<ResolveMentionsResult> {
  const tokens = parseMentions(prompt);
  if (tokens.length === 0) {
    return {
      tokens: [],
      attachments: [],
      contextBlock: "",
      totalBytes: 0,
      truncatedCount: 0,
    };
  }

  const budgetBasedBytes =
    options.contextBudgetTokens !== undefined
      ? Math.max(4096, Math.floor(options.contextBudgetTokens * 0.25 * 4))
      : DEFAULT_MAX_TOTAL_BYTES;
  const maxTotalBytes =
    options.maxTotalBytes ?? Math.min(DEFAULT_MAX_TOTAL_BYTES, budgetBasedBytes);
  const maxPerAttachmentBytes =
    options.maxPerAttachmentBytes ?? DEFAULT_MAX_PER_ATTACHMENT_BYTES;
  const validatePath = options.validatePath ?? defaultValidateWorkspacePath;
  const runGit = options.runGit ?? defaultRunGit;

  const attachments: ResolvedMentionAttachment[] = [];
  let remainingBytes = maxTotalBytes;
  let totalBytes = 0;
  let truncatedCount = 0;

  for (const token of tokens) {
    if (remainingBytes <= 0) {
      truncatedCount += 1;
      attachments.push({
        kind: token.kind,
        ref: token.ref,
        content: "[omitted: mention attachment budget exhausted]",
        truncated: true,
        bytes: 0,
      });
      continue;
    }

    const allowance = Math.min(maxPerAttachmentBytes, remainingBytes);

    try {
      if (token.kind === "file") {
        const check = await validatePath(token.ref, options.workspaceDir);
        if (!check.allowed || !check.resolvedPath) {
          attachments.push({
            kind: "file",
            ref: token.ref,
            content: `[blocked by PathGuard: ${check.reason ?? "access denied"}]`,
            truncated: false,
            bytes: 0,
            error: check.reason ?? "access denied",
          });
          continue;
        }
        const rawContent = await readFile(check.resolvedPath, "utf8");
        let excerpt = rawContent;
        let refLabel = token.ref;
        if (token.startLine !== undefined) {
          const allLines = rawContent.split("\n");
          const start = Math.max(1, token.startLine);
          const end = Math.min(
            allLines.length,
            token.endLine ?? token.startLine,
          );
          excerpt = allLines
            .slice(start - 1, end)
            .map((line, i) => `${start + i}: ${line}`)
            .join("\n");
          refLabel = `${token.ref}#L${start}-${end}`;
        }
        const bounded = truncateUtf8(
          escapeContextDelimiters(excerpt),
          allowance,
        );
        const bytes = Buffer.byteLength(bounded.text, "utf8");
        remainingBytes -= bytes;
        totalBytes += bytes;
        if (bounded.truncated) truncatedCount += 1;
        attachments.push({
          kind: "file",
          ref: refLabel,
          content: bounded.text,
          truncated: bounded.truncated,
          bytes,
        });
      } else if (token.kind === "folder") {
        const check = await validatePath(token.ref, options.workspaceDir);
        if (!check.allowed || !check.resolvedPath) {
          attachments.push({
            kind: "folder",
            ref: token.ref,
            content: `[blocked by PathGuard: ${check.reason ?? "access denied"}]`,
            truncated: false,
            bytes: 0,
            error: check.reason ?? "access denied",
          });
          continue;
        }
        const listing = await buildFolderListing(
          check.resolvedPath,
          options.workspaceDir,
          validatePath,
        );
        const bounded = truncateUtf8(
          escapeContextDelimiters(listing),
          allowance,
        );
        const bytes = Buffer.byteLength(bounded.text, "utf8");
        remainingBytes -= bytes;
        totalBytes += bytes;
        if (bounded.truncated) truncatedCount += 1;
        attachments.push({
          kind: "folder",
          ref: token.ref,
          content: bounded.text,
          truncated: bounded.truncated,
          bytes,
        });
      } else if (token.kind === "symbol") {
        const snippets = await findSymbolSnippets(
          token.ref,
          options.workspaceDir,
          validatePath,
        );
        const bounded = truncateUtf8(
          escapeContextDelimiters(snippets),
          allowance,
        );
        const bytes = Buffer.byteLength(bounded.text, "utf8");
        remainingBytes -= bytes;
        totalBytes += bytes;
        if (bounded.truncated) truncatedCount += 1;
        attachments.push({
          kind: "symbol",
          ref: token.ref,
          content: bounded.text,
          truncated: bounded.truncated,
          bytes,
        });
      } else if (token.kind === "git") {
        let gitArgs: string[];
        if (token.ref === "staged") {
          gitArgs = ["diff", "--cached"];
        } else if (token.ref === "status") {
          gitArgs = ["status", "--short"];
        } else if (token.ref === "diff") {
          gitArgs = ["diff"];
        } else {
          // Validate ref looks safe (prevent argument injection starting with `-`)
          if (token.ref.startsWith("-")) {
            throw new Error(`Invalid git ref "${token.ref}"`);
          }
          gitArgs = ["show", "--stat", "--patch", token.ref];
        }
        const gitOut = await runGit(gitArgs, options.workspaceDir);
        const bounded = truncateUtf8(
          escapeContextDelimiters(gitOut.trim() || "(no git diff output)"),
          allowance,
        );
        const bytes = Buffer.byteLength(bounded.text, "utf8");
        remainingBytes -= bytes;
        totalBytes += bytes;
        if (bounded.truncated) truncatedCount += 1;
        attachments.push({
          kind: "git",
          ref: token.ref,
          content: bounded.text,
          truncated: bounded.truncated,
          bytes,
        });
      } else if (token.kind === "diagnostics") {
        const entries = options.getDiagnostics
          ? await options.getDiagnostics()
          : [];
        const formatted =
          entries.length > 0
            ? entries
                .slice(0, 50)
                .map(
                  (d) =>
                    `${d.file}:${d.line}:${d.character} [${d.severity ?? "error"}] ${d.message}`,
                )
                .join("\n")
            : "(no active diagnostics)";
        const bounded = truncateUtf8(
          escapeContextDelimiters(formatted),
          allowance,
        );
        const bytes = Buffer.byteLength(bounded.text, "utf8");
        remainingBytes -= bytes;
        totalBytes += bytes;
        if (bounded.truncated) truncatedCount += 1;
        attachments.push({
          kind: "diagnostics",
          ref: token.ref,
          content: bounded.text,
          truncated: bounded.truncated,
          bytes,
        });
      } else if (token.kind === "url") {
        if (!options.allowUrls && !options.fetchUrl) {
          attachments.push({
            kind: "url",
            ref: token.ref,
            content:
              "[blocked: @url fetching requires explicit approval/policy]",
            truncated: false,
            bytes: 0,
            untrusted: true,
            error: "url fetching disabled",
          });
          continue;
        }
        const rawBody = await fetchSafeUrlBody(token.ref, options);
        const sanitizedBody = escapeContextDelimiters(rawBody);
        const bounded = truncateUtf8(sanitizedBody, allowance);
        const wrapped = `<untrusted_external_content source="url:${escapeXmlAttr(token.ref)}">\n${bounded.text}\n</untrusted_external_content>`;
        const bytes = Buffer.byteLength(wrapped, "utf8");
        remainingBytes -= bytes;
        totalBytes += bytes;
        if (bounded.truncated) truncatedCount += 1;
        attachments.push({
          kind: "url",
          ref: token.ref,
          content: wrapped,
          truncated: bounded.truncated,
          bytes,
          untrusted: true,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      attachments.push({
        kind: token.kind,
        ref: token.ref,
        content: `[error resolving @${token.kind}:${token.ref}: ${escapeContextDelimiters(msg)}]`,
        truncated: false,
        bytes: 0,
        error: msg,
      });
    }
  }

  const contextBlock = attachments
    .map(
      (att) =>
        `<context_attachment type="${escapeXmlAttr(att.kind)}" ref="${escapeXmlAttr(att.ref)}">\n${att.content}\n</context_attachment>`,
    )
    .join("\n\n");

  return {
    tokens,
    attachments,
    contextBlock,
    totalBytes,
    truncatedCount,
  };
}

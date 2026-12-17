import { Database } from "bun:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Options for constructing a host-side {@link TokenVault}. */
export interface TokenVaultOptions {
  /** SQLite database path, or `":memory:"`. Defaults to `~/.harness/vault.db`. */
  dbPath?: string;
  /** Required non-empty secret passphrase used to derive the AES-256-GCM key via scrypt. */
  encryptionKey?: string;
}

/** Input payload for storing or updating a scoped connector token. */
export interface StoreTokenInput {
  connectorId: string;
  userId: string;
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  scopes?: string[];
  expiresAt?: number;
}

/** Full token record returned only to host-side callers (never to LLM context). */
export interface StoredToken {
  connectorId: string;
  userId: string;
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  scopes: string[];
  expiresAt?: number;
  updatedAt: number;
}

/** Safe connector metadata suitable for inspection without exposing raw secrets. */
export interface ConnectorMetadata {
  connectorId: string;
  userId: string;
  tokenType: string;
  scopes: string[];
  expiresAt?: number;
  updatedAt: number;
  expired: boolean;
}

interface TokenRow {
  connector_id: string;
  user_id: string;
  access_token: string;
  refresh_token: string | null;
  token_type: string;
  scopes: string;
  expires_at: number | null;
  updated_at: number;
}

const ENCRYPTED_PREFIX_V1 = "enc:v1:";
const ENCRYPTED_PREFIX_V2 = "enc:v2:";
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SALT_BYTES = 32;

interface RedactionMatch {
  start: number;
  end: number;
  len: number;
  replacement: string;
}

/**
 * Compiled Aho-Corasick automaton for single-pass `O(text)` secret redaction.
 */
class AhoCorasickRedactor {
  private readonly next: Array<Map<number, number>> = [new Map()];
  private readonly fail: Int32Array;
  private readonly out: Array<Array<{ len: number; replacement: string }>> = [[]];
  private readonly hasPatterns: boolean;

  constructor(entries: Array<{ secret: string; replacement: string }>) {
    const seen = new Set<string>();
    let count = 0;

    for (const { secret, replacement } of entries) {
      if (!secret || seen.has(secret)) {
        continue;
      }
      seen.add(secret);
      count += 1;
      let state = 0;
      for (let i = 0; i < secret.length; i++) {
        const ch = secret.charCodeAt(i);
        let nxt = this.next[state]!.get(ch);
        if (nxt === undefined) {
          nxt = this.next.length;
          this.next[state]!.set(ch, nxt);
          this.next.push(new Map());
          this.out.push([]);
        }
        state = nxt;
      }
      this.out[state]!.push({ len: secret.length, replacement });
    }

    this.hasPatterns = count > 0;
    this.fail = new Int32Array(this.next.length);

    if (!this.hasPatterns) {
      return;
    }

    const queue: number[] = [];
    for (const [, nxt] of this.next[0]!) {
      this.fail[nxt] = 0;
      queue.push(nxt);
    }

    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++]!;
      for (const [ch, nxt] of this.next[curr]!) {
        let f = this.fail[curr]!;
        while (f !== 0 && !this.next[f]!.has(ch)) {
          f = this.fail[f]!;
        }
        const failTarget = this.next[f]!.get(ch) ?? 0;
        this.fail[nxt] = failTarget;
        const failOut = this.out[failTarget]!;
        if (failOut.length > 0) {
          for (let i = 0; i < failOut.length; i++) {
            this.out[nxt]!.push(failOut[i]!);
          }
        }
        queue.push(nxt);
      }
    }
  }

  redact(text: string): string {
    if (!text || !this.hasPatterns) {
      return text;
    }

    let state = 0;
    const matches: RedactionMatch[] = [];

    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      while (state !== 0 && !this.next[state]!.has(ch)) {
        state = this.fail[state]!;
      }
      state = this.next[state]!.get(ch) ?? 0;
      const outs = this.out[state]!;
      if (outs.length > 0) {
        for (let j = 0; j < outs.length; j++) {
          const m = outs[j]!;
          matches.push({
            start: i - m.len + 1,
            end: i + 1,
            len: m.len,
            replacement: m.replacement,
          });
        }
      }
    }

    if (matches.length === 0) {
      return text;
    }

    if (matches.length === 1) {
      const m = matches[0]!;
      return text.slice(0, m.start) + m.replacement + text.slice(m.end);
    }

    // Longer matches take precedence over shorter overlapping matches; tie-break leftmost
    matches.sort((a, b) => b.len - a.len || a.start - b.start);

    const chosen: RedactionMatch[] = [];
    if (matches.length > 32 && text.length <= 1_048_576) {
      const occupied = new Uint8Array(text.length);
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i]!;
        let overlaps = false;
        for (let k = m.start; k < m.end; k++) {
          if (occupied[k] === 1) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) {
          for (let k = m.start; k < m.end; k++) {
            occupied[k] = 1;
          }
          chosen.push(m);
        }
      }
    } else {
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i]!;
        let overlaps = false;
        for (let j = 0; j < chosen.length; j++) {
          const c = chosen[j]!;
          if (m.start < c.end && m.end > c.start) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) {
          chosen.push(m);
        }
      }
    }

    chosen.sort((a, b) => a.start - b.start);

    let output = "";
    let pos = 0;
    for (let i = 0; i < chosen.length; i++) {
      const m = chosen[i]!;
      if (m.start > pos) {
        output += text.slice(pos, m.start);
      }
      output += m.replacement;
      pos = m.end;
    }
    if (pos < text.length) {
      output += text.slice(pos);
    }
    return output;
  }
}

function parsePositiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : fallback;
}

function decryptPayloadWithKey(
  stored: string,
  prefix: string,
  keyBuffer: Buffer,
): string {
  const payload = stored.slice(prefix.length);
  const parts = payload.split(":");
  if (parts.length !== 3) {
    throw new Error("Corrupted encrypted token payload");
  }
  const [ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error("Corrupted encrypted token payload");
  }
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const data = Buffer.from(dataB64, "base64");
  const decipher = createDecipheriv("aes-256-gcm", keyBuffer, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

function encryptPayloadWithKey(
  plaintext: string,
  prefix: string,
  keyBuffer: Buffer,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBuffer, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${prefix}${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

/**
 * Host-side SQLite credential store enforcing Zero-Secret Context:
 * OAuth tokens and API secrets stay in the host vault and are redacted
 * before any tool output or serialized payload enters LLM context.
 */
export class TokenVault {
  private readonly db: Database;
  private readonly keyBuffer: Buffer;
  private redactionCache: AhoCorasickRedactor | null = null;
  private closed = false;

  constructor(options: TokenVaultOptions = {}) {
    if (
      typeof options.encryptionKey !== "string" ||
      options.encryptionKey.trim().length === 0
    ) {
      throw new Error(
        "TokenVault requires a non-empty encryptionKey (plaintext fallback is disabled)",
      );
    }

    const encryptionKey = options.encryptionKey;
    const dbPath =
      options.dbPath ?? join(homedir(), ".harness", "vault.db");

    if (dbPath !== ":memory:") {
      const parentDir = dirname(dbPath);
      if (!existsSync(parentDir)) {
        mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      }
    }

    this.db = new Database(dbPath, { create: true });

    if (dbPath !== ":memory:" && existsSync(dbPath)) {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // Best-effort restrictive permissions on platforms supporting POSIX modes
      }
    }

    this.db.run(`
      CREATE TABLE IF NOT EXISTS tokens (
        connector_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        token_type TEXT NOT NULL DEFAULT 'Bearer',
        scopes TEXT NOT NULL DEFAULT '[]',
        expires_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (connector_id, user_id)
      )
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS vault_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);

    this.keyBuffer = this.initializeKeyAndMigrateLegacy(encryptionKey);
  }

  private getMeta(key: string): string | null {
    const row = this.db
      .prepare(`SELECT value FROM vault_meta WHERE key = ?1`)
      .get(key) as { value: string } | null;
    return row ? row.value : null;
  }

  private initializeKeyAndMigrateLegacy(encryptionKey: string): Buffer {
    const existingSaltHex = this.getMeta("kdf_salt");
    const existingAlg = this.getMeta("kdf_alg");

    if (existingSaltHex !== null) {
      if (existingAlg !== null && existingAlg !== "scrypt") {
        throw new Error(`Unsupported TokenVault KDF algorithm: ${existingAlg}`);
      }
      const salt = Buffer.from(existingSaltHex, "hex");
      if (salt.length < 16 || existingSaltHex.length !== salt.length * 2) {
        throw new Error("Corrupted TokenVault kdf_salt metadata");
      }

      let n = SCRYPT_N;
      let r = SCRYPT_R;
      let p = SCRYPT_P;
      let keylen = SCRYPT_KEYLEN;
      const paramsRaw = this.getMeta("kdf_params");
      if (paramsRaw !== null) {
        try {
          const parsed = JSON.parse(paramsRaw) as Record<string, unknown>;
          n = parsePositiveInt(parsed.N, SCRYPT_N);
          r = parsePositiveInt(parsed.r, SCRYPT_R);
          p = parsePositiveInt(parsed.p, SCRYPT_P);
          keylen = parsePositiveInt(parsed.keylen, SCRYPT_KEYLEN);
        } catch {
          throw new Error("Corrupted TokenVault kdf_params metadata");
        }
      }

      return scryptSync(encryptionKey, salt, keylen, { N: n, r, p });
    }

    // No kdf_salt in vault_meta: either a brand-new vault or a pre-scrypt legacy vault
    const salt = randomBytes(SALT_BYTES);
    const derivedKey = scryptSync(encryptionKey, salt, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    });
    const kdfParamsJson = JSON.stringify({
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      keylen: SCRYPT_KEYLEN,
    });

    const legacyRows = this.db
      .prepare(
        `SELECT connector_id, user_id, access_token, refresh_token FROM tokens`,
      )
      .all() as Array<{
      connector_id: string;
      user_id: string;
      access_token: string;
      refresh_token: string | null;
    }>;

    const migratedRows: Array<{
      connectorId: string;
      userId: string;
      accessToken: string;
      refreshToken: string | null;
    }> = [];

    if (legacyRows.length > 0) {
      const legacySha256Key = createHash("sha256")
        .update(encryptionKey)
        .digest();

      for (const row of legacyRows) {
        let plainAccess: string;
        if (row.access_token.startsWith(ENCRYPTED_PREFIX_V1)) {
          plainAccess = decryptPayloadWithKey(
            row.access_token,
            ENCRYPTED_PREFIX_V1,
            legacySha256Key,
          );
        } else if (row.access_token.startsWith(ENCRYPTED_PREFIX_V2)) {
          plainAccess = decryptPayloadWithKey(
            row.access_token,
            ENCRYPTED_PREFIX_V2,
            derivedKey,
          );
        } else {
          // Legacy unencrypted row written prior to removing plaintext fallback
          plainAccess = row.access_token;
        }

        let plainRefresh: string | null = null;
        if (row.refresh_token !== null) {
          if (row.refresh_token.startsWith(ENCRYPTED_PREFIX_V1)) {
            plainRefresh = decryptPayloadWithKey(
              row.refresh_token,
              ENCRYPTED_PREFIX_V1,
              legacySha256Key,
            );
          } else if (row.refresh_token.startsWith(ENCRYPTED_PREFIX_V2)) {
            plainRefresh = decryptPayloadWithKey(
              row.refresh_token,
              ENCRYPTED_PREFIX_V2,
              derivedKey,
            );
          } else {
            plainRefresh = row.refresh_token;
          }
        }

        migratedRows.push({
          connectorId: row.connector_id,
          userId: row.user_id,
          accessToken: encryptPayloadWithKey(
            plainAccess,
            ENCRYPTED_PREFIX_V2,
            derivedKey,
          ),
          refreshToken:
            plainRefresh !== null
              ? encryptPayloadWithKey(
                  plainRefresh,
                  ENCRYPTED_PREFIX_V2,
                  derivedKey,
                )
              : null,
        });
      }
    }

    const commitSetup = this.db.transaction(() => {
      if (migratedRows.length > 0) {
        const updateStmt = this.db.prepare(`
          UPDATE tokens
          SET access_token = ?1, refresh_token = ?2
          WHERE connector_id = ?3 AND user_id = ?4
        `);
        for (const m of migratedRows) {
          updateStmt.run(m.accessToken, m.refreshToken, m.connectorId, m.userId);
        }
      }

      const metaStmt = this.db.prepare(`
        INSERT INTO vault_meta (key, value)
        VALUES (?1, ?2)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `);
      metaStmt.run("kdf_alg", "scrypt");
      metaStmt.run("kdf_salt", salt.toString("hex"));
      metaStmt.run("kdf_params", kdfParamsJson);
    });
    commitSetup();

    return derivedKey;
  }

  private encrypt(plaintext: string): string {
    return encryptPayloadWithKey(plaintext, ENCRYPTED_PREFIX_V2, this.keyBuffer);
  }

  private decrypt(stored: string): string {
    if (!stored.startsWith(ENCRYPTED_PREFIX_V2)) {
      throw new Error("Corrupted or unencrypted token payload");
    }
    return decryptPayloadWithKey(stored, ENCRYPTED_PREFIX_V2, this.keyBuffer);
  }

  private invalidateRedactionCache(): void {
    this.redactionCache = null;
  }

  private getRedactionCache(): AhoCorasickRedactor {
    if (this.redactionCache !== null) {
      return this.redactionCache;
    }

    const rows = this.db
      .prepare(
        `SELECT connector_id, access_token, refresh_token FROM tokens ORDER BY connector_id ASC, user_id ASC`,
      )
      .all() as Array<{
      connector_id: string;
      access_token: string;
      refresh_token: string | null;
    }>;

    const entries: Array<{ secret: string; replacement: string }> = [];
    for (const row of rows) {
      const replacement = `[REDACTED:${row.connector_id}]`;
      const access = this.decrypt(row.access_token);
      if (access.length > 0) {
        entries.push({ secret: access, replacement });
      }
      if (row.refresh_token !== null) {
        const refresh = this.decrypt(row.refresh_token);
        if (refresh.length > 0) {
          entries.push({ secret: refresh, replacement });
        }
      }
    }

    this.redactionCache = new AhoCorasickRedactor(entries);
    return this.redactionCache;
  }

  storeToken(input: StoreTokenInput): void {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO tokens (
        connector_id, user_id, access_token, refresh_token,
        token_type, scopes, expires_at, updated_at
      )
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
      ON CONFLICT(connector_id, user_id) DO UPDATE SET
        access_token = excluded.access_token,
        refresh_token = excluded.refresh_token,
        token_type = excluded.token_type,
        scopes = excluded.scopes,
        expires_at = excluded.expires_at,
        updated_at = excluded.updated_at
    `);

    stmt.run(
      input.connectorId,
      input.userId,
      this.encrypt(input.accessToken),
      input.refreshToken !== undefined ? this.encrypt(input.refreshToken) : null,
      input.tokenType ?? "Bearer",
      JSON.stringify(input.scopes ?? []),
      input.expiresAt ?? null,
      now,
    );
    this.invalidateRedactionCache();
  }

  getScopedToken(connectorId: string, userId: string): StoredToken | null {
    const stmt = this.db.prepare(`
      SELECT connector_id, user_id, access_token, refresh_token,
             token_type, scopes, expires_at, updated_at
      FROM tokens
      WHERE connector_id = ?1 AND user_id = ?2
    `);
    const row = stmt.get(connectorId, userId) as TokenRow | null;
    if (!row) {
      return null;
    }

    let scopes: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.scopes);
      if (Array.isArray(parsed)) {
        scopes = parsed.filter((s): s is string => typeof s === "string");
      }
    } catch {
      scopes = [];
    }

    return {
      connectorId: row.connector_id,
      userId: row.user_id,
      accessToken: this.decrypt(row.access_token),
      refreshToken:
        row.refresh_token !== null ? this.decrypt(row.refresh_token) : undefined,
      tokenType: row.token_type,
      scopes,
      expiresAt: row.expires_at ?? undefined,
      updatedAt: row.updated_at,
    };
  }

  listConnectors(userId?: string): ConnectorMetadata[] {
    const rows = (
      userId !== undefined
        ? this.db
            .prepare(`
              SELECT connector_id, user_id, token_type, scopes, expires_at, updated_at
              FROM tokens
              WHERE user_id = ?1
              ORDER BY connector_id ASC
            `)
            .all(userId)
        : this.db
            .prepare(`
              SELECT connector_id, user_id, token_type, scopes, expires_at, updated_at
              FROM tokens
              ORDER BY connector_id ASC, user_id ASC
            `)
            .all()
    ) as Array<Omit<TokenRow, "access_token" | "refresh_token">>;

    const now = Date.now();
    return rows.map((row) => {
      let scopes: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.scopes);
        if (Array.isArray(parsed)) {
          scopes = parsed.filter((s): s is string => typeof s === "string");
        }
      } catch {
        scopes = [];
      }

      return {
        connectorId: row.connector_id,
        userId: row.user_id,
        tokenType: row.token_type,
        scopes,
        expiresAt: row.expires_at ?? undefined,
        updatedAt: row.updated_at,
        expired: row.expires_at !== null && row.expires_at <= now,
      };
    });
  }

  revokeToken(connectorId: string, userId: string): boolean {
    const stmt = this.db.prepare(`
      DELETE FROM tokens WHERE connector_id = ?1 AND user_id = ?2
    `);
    const result = stmt.run(connectorId, userId);
    if (result.changes > 0) {
      this.invalidateRedactionCache();
      return true;
    }
    return false;
  }

  /**
   * Redacts all stored secret tokens from `text`, replacing occurrences with
   * `[REDACTED:<connectorId>]` in `O(text)` using a cached Aho-Corasick trie.
   */
  redact(text: string): string {
    if (!text) {
      return text;
    }
    if (this.closed) {
      throw new Error("TokenVault is closed");
    }
    return this.getRedactionCache().redact(text);
  }

  /**
   * Deeply redacts all string values within an arbitrary object/array structure.
   */
  redactObject<T>(value: T): T {
    const seen = new WeakMap<object, unknown>();

    const walk = (node: unknown): unknown => {
      if (typeof node === "string") {
        return this.redact(node);
      }
      if (node === null || typeof node !== "object") {
        return node;
      }
      if (seen.has(node)) {
        return seen.get(node);
      }
      if (Array.isArray(node)) {
        const out: unknown[] = [];
        seen.set(node, out);
        for (const item of node) {
          out.push(walk(item));
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      seen.set(node, out);
      for (const [key, val] of Object.entries(node)) {
        out[key] = walk(val);
      }
      return out;
    };

    return walk(value) as T;
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.redactionCache = null;
      this.keyBuffer.fill(0);
      this.db.close();
    }
  }
}

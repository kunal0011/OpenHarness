import { Database } from "bun:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Options for constructing a host-side {@link TokenVault}. */
export interface TokenVaultOptions {
  /** SQLite database path, or `":memory:"`. Defaults to `~/.harness/vault.db`. */
  dbPath?: string;
  /** Optional secret passphrase used to AES-256-GCM encrypt token values at rest. */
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

const ENCRYPTED_PREFIX = "enc:v1:";

/**
 * Host-side SQLite credential store enforcing Zero-Secret Context:
 * OAuth tokens and API secrets stay in the host vault and are redacted
 * before any tool output or serialized payload enters LLM context.
 */
export class TokenVault {
  private readonly db: Database;
  private readonly keyBuffer: Buffer | null;
  private closed = false;

  constructor(options: TokenVaultOptions = {}) {
    const dbPath =
      options.dbPath ?? join(homedir(), ".harness", "vault.db");

    if (dbPath !== ":memory:") {
      const parentDir = dirname(dbPath);
      if (!existsSync(parentDir)) {
        mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      }
    }

    this.keyBuffer = options.encryptionKey
      ? createHash("sha256").update(options.encryptionKey).digest()
      : null;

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
  }

  private encrypt(plaintext: string): string {
    if (!this.keyBuffer) {
      return plaintext;
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.keyBuffer, iv);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return `${ENCRYPTED_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
  }

  private decrypt(stored: string): string {
    if (!stored.startsWith(ENCRYPTED_PREFIX)) {
      return stored;
    }
    if (!this.keyBuffer) {
      throw new Error("TokenVault encryptionKey is required to decrypt stored token");
    }
    const payload = stored.slice(ENCRYPTED_PREFIX.length);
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
    const decipher = createDecipheriv("aes-256-gcm", this.keyBuffer, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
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
    return result.changes > 0;
  }

  /**
   * Redacts all stored secret tokens from `text`, replacing occurrences with
   * `[REDACTED:<connectorId>]`.
   */
  redact(text: string): string {
    if (!text) {
      return text;
    }

    const rows = this.db
      .prepare(`SELECT connector_id, access_token, refresh_token FROM tokens`)
      .all() as Array<{
      connector_id: string;
      access_token: string;
      refresh_token: string | null;
    }>;

    const secrets: Array<{ secret: string; connectorId: string }> = [];
    for (const row of rows) {
      const access = this.decrypt(row.access_token);
      if (access.length > 0) {
        secrets.push({ secret: access, connectorId: row.connector_id });
      }
      if (row.refresh_token !== null) {
        const refresh = this.decrypt(row.refresh_token);
        if (refresh.length > 0) {
          secrets.push({ secret: refresh, connectorId: row.connector_id });
        }
      }
    }

    // Replace longer secrets first to avoid partial masking
    secrets.sort((a, b) => b.secret.length - a.secret.length);

    let output = text;
    for (const { secret, connectorId } of secrets) {
      if (output.includes(secret)) {
        output = output.split(secret).join(`[REDACTED:${connectorId}]`);
      }
    }
    return output;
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
      this.db.close();
    }
  }
}

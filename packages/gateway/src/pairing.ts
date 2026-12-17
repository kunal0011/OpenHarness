import type { ChannelSource, MaybePromise } from "@harness/core";
import type {
  AuthPairingRecord,
  CreatePairingInput,
  PairingStatus,
  SqliteStore,
  StorageAdapter,
} from "@harness/storage";

/** Error thrown when `PairingManager.approveCode` exceeds the failed-attempt lockout threshold. */
export class PairingLockoutError extends Error {
  readonly status = 429;
  readonly code = "PAIRING_LOCKOUT";
  readonly retryAfterSeconds: number;

  constructor(retryAfterMs: number) {
    const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    super(`Too many failed pairing attempts; try again in ${seconds}s`);
    this.name = "PairingLockoutError";
    this.retryAfterSeconds = seconds;
  }
}

/** Structural subset of {@link SqliteStore} / {@link StorageAdapter} used by {@link PairingManager}. */
export interface PairingStoreLike {
  createPairingRequest(input: CreatePairingInput): MaybePromise<AuthPairingRecord>;
  approvePairingCode(
    code: string,
    now?: number,
  ): MaybePromise<AuthPairingRecord | null>;
  rejectPairing(channel: ChannelSource, peerId: string): MaybePromise<boolean>;
  getPairing(
    channel: ChannelSource,
    peerId: string,
  ): MaybePromise<AuthPairingRecord | null>;
  isPeerAllowed(channel: ChannelSource, peerId: string): MaybePromise<boolean>;
  listPairings(status?: PairingStatus): MaybePromise<AuthPairingRecord[]>;
}

export interface PairingManagerOptions {
  /** Persistent SQLite store or `StorageAdapter` (`auth_pairing`). Falls back to in-memory storage if omitted. */
  store?: SqliteStore | StorageAdapter | PairingStoreLike;
  /**
   * Static per-channel allowlists (`{ telegram: ["user-1"], "*": ["global-admin"] }`).
   * Peers present here bypass pairing code checks.
   */
  allowedUsers?: Record<string, readonly string[]>;
  /** Pairing code validity window in milliseconds. Defaults to 10 minutes. */
  codeTtlMs?: number;
  /** Length of generated pairing codes. Defaults to 6. */
  codeLength?: number;
  /** Maximum consecutive failed `approveCode` attempts before lockout. Defaults to 5. */
  maxFailedAttempts?: number;
  /** Lockout duration in milliseconds after exceeding `maxFailedAttempts`. Defaults to 15 minutes. */
  lockoutMs?: number;
  /** Clock provider (defaults to `Date.now`). Useful for deterministic tests. */
  now?: () => number;
}

const DEFAULT_CODE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_CODE_LENGTH = 6;
const DEFAULT_MAX_FAILED_ATTEMPTS = 5;
const DEFAULT_LOCKOUT_MS = 15 * 60 * 1000;
const MAX_FAILURE_BUCKETS = 10_000;
// Unambiguous uppercase alphanumeric alphabet (excludes 0, O, 1, I, L)
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

function isPromiseLike<T>(value: MaybePromise<T>): value is Promise<T> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as PromiseLike<T>).then === "function"
  );
}

function unwrapSync<T>(value: MaybePromise<T>, method: string): T {
  if (isPromiseLike(value)) {
    throw new Error(
      `PairingManager.${method}() cannot be called synchronously with an async StorageAdapter; use ${method}Async()`,
    );
  }
  return value;
}

function generatePairingCode(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    const byte = bytes[i] ?? 0;
    out += CODE_ALPHABET[byte % CODE_ALPHABET.length] ?? "A";
  }
  return out;
}

function peerKey(channel: ChannelSource, peerId: string): string {
  return `${channel}\u0000${peerId}`;
}

/**
 * Zero-trust DM pairing and allowlist manager.
 * Fail-closed: unknown external peers are denied until either explicitly listed in
 * `allowedUsers` or approved via a time-limited one-time pairing code.
 */
export class PairingManager {
  private readonly store?: PairingStoreLike;
  private readonly codeTtlMs: number;
  private readonly codeLength: number;
  private readonly maxFailedAttempts: number;
  private readonly lockoutMs: number;
  private readonly now: () => number;
  private readonly allowlist = new Map<string, Set<string>>();
  private readonly memoryRecords = new Map<string, AuthPairingRecord>();
  private readonly failedAttempts = new Map<
    string,
    { failures: number; lockedUntil: number; updatedAt: number }
  >();

  constructor(options: PairingManagerOptions = {}) {
    this.store = options.store;
    this.codeTtlMs = options.codeTtlMs ?? DEFAULT_CODE_TTL_MS;
    this.codeLength = options.codeLength ?? DEFAULT_CODE_LENGTH;
    this.maxFailedAttempts =
      options.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS;
    this.lockoutMs = options.lockoutMs ?? DEFAULT_LOCKOUT_MS;
    this.now = options.now ?? (() => Date.now());

    if (options.allowedUsers) {
      for (const [channel, peers] of Object.entries(options.allowedUsers)) {
        const set = new Set<string>(peers);
        this.allowlist.set(channel, set);
      }
    }
  }

  /** Returns `true` if `clientKey` is currently locked out from approving codes. */
  isLockedOut(clientKey = "default"): boolean {
    const entry = this.failedAttempts.get(clientKey);
    if (!entry) return false;
    const nowMs = this.now();
    if (entry.lockedUntil > nowMs) {
      return true;
    }
    if (entry.lockedUntil > 0 && entry.lockedUntil <= nowMs) {
      this.failedAttempts.delete(clientKey);
    }
    return false;
  }

  private assertNotLockedOut(clientKey: string, nowMs: number): void {
    const entry = this.failedAttempts.get(clientKey);
    if (!entry) return;
    if (entry.lockedUntil > nowMs) {
      throw new PairingLockoutError(entry.lockedUntil - nowMs);
    }
    if (entry.lockedUntil > 0 && entry.lockedUntil <= nowMs) {
      this.failedAttempts.delete(clientKey);
    }
  }

  private recordApproveFailure(clientKey: string, nowMs: number): void {
    if (this.failedAttempts.size >= MAX_FAILURE_BUCKETS) {
      for (const [key, val] of this.failedAttempts.entries()) {
        if (
          (val.lockedUntil > 0 && val.lockedUntil <= nowMs) ||
          nowMs - val.updatedAt > this.lockoutMs
        ) {
          this.failedAttempts.delete(key);
        }
      }
      while (this.failedAttempts.size >= MAX_FAILURE_BUCKETS) {
        const oldest = this.failedAttempts.keys().next().value;
        if (oldest === undefined) break;
        this.failedAttempts.delete(oldest);
      }
    }
    const existing = this.failedAttempts.get(clientKey);
    const failures =
      existing && nowMs - existing.updatedAt <= this.lockoutMs
        ? existing.failures + 1
        : 1;
    const lockedUntil =
      failures >= this.maxFailedAttempts ? nowMs + this.lockoutMs : 0;
    this.failedAttempts.set(clientKey, {
      failures,
      lockedUntil,
      updatedAt: nowMs,
    });
  }

  private clearApproveFailures(clientKey: string): void {
    this.failedAttempts.delete(clientKey);
  }

  /**
   * Returns the existing unexpired pending pairing request for `(channel, peerId)` if one
   * is still active; otherwise creates or refreshes a pending time-limited DM pairing request.
   */
  requestPairing(
    channel: ChannelSource,
    peerId: string,
    metadata?: Record<string, unknown> | null,
  ): AuthPairingRecord {
    const createdAt = this.now();
    const existing = this.getPairing(channel, peerId);
    if (
      existing &&
      existing.status === "pending" &&
      existing.code !== null &&
      existing.expiresAt > createdAt
    ) {
      return existing;
    }

    const expiresAt = createdAt + this.codeTtlMs;
    const code = generatePairingCode(this.codeLength);

    if (this.store) {
      return unwrapSync(
        this.store.createPairingRequest({
          channel,
          peerId,
          code,
          expiresAt,
          metadata: metadata ?? null,
        }),
        "requestPairing",
      );
    }

    const record: AuthPairingRecord = {
      id: crypto.randomUUID(),
      channel,
      peerId,
      code,
      status: "pending",
      expiresAt,
      createdAt,
      approvedAt: null,
      metadata: metadata ?? null,
    };
    this.memoryRecords.set(peerKey(channel, peerId), record);
    return { ...record };
  }

  async requestPairingAsync(
    channel: ChannelSource,
    peerId: string,
    metadata?: Record<string, unknown> | null,
  ): Promise<AuthPairingRecord> {
    const createdAt = this.now();
    const existing = await this.getPairingAsync(channel, peerId);
    if (
      existing &&
      existing.status === "pending" &&
      existing.code !== null &&
      existing.expiresAt > createdAt
    ) {
      return existing;
    }

    const expiresAt = createdAt + this.codeTtlMs;
    const code = generatePairingCode(this.codeLength);

    if (this.store) {
      return await this.store.createPairingRequest({
        channel,
        peerId,
        code,
        expiresAt,
        metadata: metadata ?? null,
      });
    }

    const record: AuthPairingRecord = {
      id: crypto.randomUUID(),
      channel,
      peerId,
      code,
      status: "pending",
      expiresAt,
      createdAt,
      approvedAt: null,
      metadata: metadata ?? null,
    };
    this.memoryRecords.set(peerKey(channel, peerId), record);
    return { ...record };
  }

  /**
   * Approves a pending one-time pairing code if it exists and has not expired.
   * Enforces a 5-attempt failure lockout per `clientKey` (throwing {@link PairingLockoutError}).
   * Returns the approved record or `null` if invalid/expired.
   */
  approveCode(
    code: string,
    clientKey = "default",
  ): AuthPairingRecord | null {
    const nowMs = this.now();
    this.assertNotLockedOut(clientKey, nowMs);

    const normalized = code.trim().toUpperCase();
    if (!normalized) {
      this.recordApproveFailure(clientKey, nowMs);
      return null;
    }

    if (this.store) {
      const approved = unwrapSync(
        this.store.approvePairingCode(normalized, nowMs),
        "approveCode",
      );
      if (!approved) {
        this.recordApproveFailure(clientKey, nowMs);
        return null;
      }
      this.clearApproveFailures(clientKey);
      return approved;
    }

    const approved = this.approveInMemory(normalized, nowMs);
    if (!approved) {
      this.recordApproveFailure(clientKey, nowMs);
      return null;
    }
    this.clearApproveFailures(clientKey);
    return approved;
  }

  async approveCodeAsync(
    code: string,
    clientKey = "default",
  ): Promise<AuthPairingRecord | null> {
    const nowMs = this.now();
    this.assertNotLockedOut(clientKey, nowMs);

    const normalized = code.trim().toUpperCase();
    if (!normalized) {
      this.recordApproveFailure(clientKey, nowMs);
      return null;
    }

    if (this.store) {
      const approved = await this.store.approvePairingCode(normalized, nowMs);
      if (!approved) {
        this.recordApproveFailure(clientKey, nowMs);
        return null;
      }
      this.clearApproveFailures(clientKey);
      return approved;
    }

    const approved = this.approveInMemory(normalized, nowMs);
    if (!approved) {
      this.recordApproveFailure(clientKey, nowMs);
      return null;
    }
    this.clearApproveFailures(clientKey);
    return approved;
  }

  private approveInMemory(
    normalized: string,
    nowMs: number,
  ): AuthPairingRecord | null {
    for (const [key, record] of this.memoryRecords.entries()) {
      if (record.status === "pending" && record.code === normalized) {
        if (record.expiresAt <= nowMs) {
          const expired: AuthPairingRecord = {
            ...record,
            status: "expired",
            code: null,
          };
          this.memoryRecords.set(key, expired);
          return null;
        }

        const approved: AuthPairingRecord = {
          ...record,
          status: "approved",
          approvedAt: nowMs,
          code: null,
        };
        this.memoryRecords.set(key, approved);
        return { ...approved };
      }
    }

    return null;
  }

  /**
   * Revokes/rejects a peer's pairing record and removes them from the runtime allowlist.
   */
  revokePeer(channel: ChannelSource, peerId: string): boolean {
    const removedFromAllowlist = this.removeAllowedUser(channel, peerId);

    if (this.store) {
      return (
        unwrapSync(this.store.rejectPairing(channel, peerId), "revokePeer") ||
        removedFromAllowlist
      );
    }

    const key = peerKey(channel, peerId);
    const existing = this.memoryRecords.get(key);
    if (!existing) {
      return removedFromAllowlist;
    }
    this.memoryRecords.set(key, {
      ...existing,
      status: "rejected",
      code: null,
    });
    return true;
  }

  async revokePeerAsync(
    channel: ChannelSource,
    peerId: string,
  ): Promise<boolean> {
    const removedFromAllowlist = this.removeAllowedUser(channel, peerId);

    if (this.store) {
      return (
        (await this.store.rejectPairing(channel, peerId)) ||
        removedFromAllowlist
      );
    }

    const key = peerKey(channel, peerId);
    const existing = this.memoryRecords.get(key);
    if (!existing) {
      return removedFromAllowlist;
    }
    this.memoryRecords.set(key, {
      ...existing,
      status: "rejected",
      code: null,
    });
    return true;
  }

  /**
   * Returns `true` only if `(channel, peerId)` is in `allowedUsers` (or `"*"`)
   * or has an approved pairing record. Fail-closed by default.
   */
  isAllowed(channel: ChannelSource, peerId: string): boolean {
    if (
      this.allowlist.get(channel)?.has(peerId) ||
      this.allowlist.get("*")?.has(peerId)
    ) {
      return true;
    }

    if (this.store) {
      return unwrapSync(
        this.store.isPeerAllowed(channel, peerId),
        "isAllowed",
      );
    }

    const record = this.memoryRecords.get(peerKey(channel, peerId));
    return record?.status === "approved";
  }

  async isAllowedAsync(
    channel: ChannelSource,
    peerId: string,
  ): Promise<boolean> {
    if (
      this.allowlist.get(channel)?.has(peerId) ||
      this.allowlist.get("*")?.has(peerId)
    ) {
      return true;
    }

    if (this.store) {
      return await this.store.isPeerAllowed(channel, peerId);
    }

    const record = this.memoryRecords.get(peerKey(channel, peerId));
    return record?.status === "approved";
  }

  /** Returns the stored pairing record for `(channel, peerId)`, or `null`. */
  getPairing(
    channel: ChannelSource,
    peerId: string,
  ): AuthPairingRecord | null {
    if (this.store) {
      return unwrapSync(this.store.getPairing(channel, peerId), "getPairing");
    }
    const record = this.memoryRecords.get(peerKey(channel, peerId));
    return record ? { ...record } : null;
  }

  async getPairingAsync(
    channel: ChannelSource,
    peerId: string,
  ): Promise<AuthPairingRecord | null> {
    if (this.store) {
      return await this.store.getPairing(channel, peerId);
    }
    const record = this.memoryRecords.get(peerKey(channel, peerId));
    return record ? { ...record } : null;
  }

  /** Lists pairing records, optionally filtered by status. */
  listPairings(status?: PairingStatus): AuthPairingRecord[] {
    if (this.store) {
      return unwrapSync(this.store.listPairings(status), "listPairings");
    }
    const all = Array.from(this.memoryRecords.values());
    const filtered = status ? all.filter((r) => r.status === status) : all;
    return filtered
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => ({ ...r }));
  }

  async listPairingsAsync(status?: PairingStatus): Promise<AuthPairingRecord[]> {
    if (this.store) {
      return await this.store.listPairings(status);
    }
    const all = Array.from(this.memoryRecords.values());
    const filtered = status ? all.filter((r) => r.status === status) : all;
    return filtered
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => ({ ...r }));
  }

  /** Adds a peer to the runtime allowlist for `channel` (or `"*"` for all channels). */
  addAllowedUser(channel: string, peerId: string): void {
    let set = this.allowlist.get(channel);
    if (!set) {
      set = new Set<string>();
      this.allowlist.set(channel, set);
    }
    set.add(peerId);
  }

  /** Removes a peer from the runtime allowlist for `channel`. */
  removeAllowedUser(channel: string, peerId: string): boolean {
    const set = this.allowlist.get(channel);
    if (!set) {
      return false;
    }
    return set.delete(peerId);
  }
}

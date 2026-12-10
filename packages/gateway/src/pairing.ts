import type { ChannelSource } from "@harness/core";
import type {
  AuthPairingRecord,
  CreatePairingInput,
  PairingStatus,
  SqliteStore,
} from "@harness/storage";

/** Structural subset of {@link SqliteStore} used by {@link PairingManager}. */
export interface PairingStoreLike {
  createPairingRequest(input: CreatePairingInput): AuthPairingRecord;
  approvePairingCode(code: string, now?: number): AuthPairingRecord | null;
  rejectPairing(channel: ChannelSource, peerId: string): boolean;
  getPairing(channel: ChannelSource, peerId: string): AuthPairingRecord | null;
  isPeerAllowed(channel: ChannelSource, peerId: string): boolean;
  listPairings(status?: PairingStatus): AuthPairingRecord[];
}

export interface PairingManagerOptions {
  /** Persistent SQLite store (`auth_pairing` table). Falls back to in-memory storage if omitted. */
  store?: SqliteStore | PairingStoreLike;
  /**
   * Static per-channel allowlists (`{ telegram: ["user-1"], "*": ["global-admin"] }`).
   * Peers present here bypass pairing code checks.
   */
  allowedUsers?: Record<string, readonly string[]>;
  /** Pairing code validity window in milliseconds. Defaults to 10 minutes. */
  codeTtlMs?: number;
  /** Length of generated pairing codes. Defaults to 6. */
  codeLength?: number;
  /** Clock provider (defaults to `Date.now`). Useful for deterministic tests. */
  now?: () => number;
}

const DEFAULT_CODE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_CODE_LENGTH = 6;
// Unambiguous uppercase alphanumeric alphabet (excludes 0, O, 1, I, L)
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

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
  private readonly now: () => number;
  private readonly allowlist = new Map<string, Set<string>>();
  private readonly memoryRecords = new Map<string, AuthPairingRecord>();

  constructor(options: PairingManagerOptions = {}) {
    this.store = options.store;
    this.codeTtlMs = options.codeTtlMs ?? DEFAULT_CODE_TTL_MS;
    this.codeLength = options.codeLength ?? DEFAULT_CODE_LENGTH;
    this.now = options.now ?? (() => Date.now());

    if (options.allowedUsers) {
      for (const [channel, peers] of Object.entries(options.allowedUsers)) {
        const set = new Set<string>(peers);
        this.allowlist.set(channel, set);
      }
    }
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
      return this.store.createPairingRequest({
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
   * Returns the approved record or `null` if invalid/expired.
   */
  approveCode(code: string): AuthPairingRecord | null {
    const normalized = code.trim().toUpperCase();
    if (!normalized) {
      return null;
    }

    const nowMs = this.now();
    if (this.store) {
      return this.store.approvePairingCode(normalized, nowMs);
    }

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
      return this.store.rejectPairing(channel, peerId) || removedFromAllowlist;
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
      return this.store.isPeerAllowed(channel, peerId);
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
      return this.store.getPairing(channel, peerId);
    }
    const record = this.memoryRecords.get(peerKey(channel, peerId));
    return record ? { ...record } : null;
  }

  /** Lists pairing records, optionally filtered by status. */
  listPairings(status?: PairingStatus): AuthPairingRecord[] {
    if (this.store) {
      return this.store.listPairings(status);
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

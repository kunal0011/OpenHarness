import * as Y from "yjs";
import type { DiffHunk } from "@harness/core";
import type { StorageAdapter } from "@harness/storage";
import {
  ForbiddenError,
  evaluateEffectivePermissions,
  type ActorIdentity,
} from "./auth-middleware";

export const ROOM_SNAPSHOT_ARTIFACT_PATH = "__room_state__/snapshot.json";

export type RoomStateStoreLike = Pick<
  StorageAdapter,
  "upsertSharedArtifact" | "getSharedArtifact"
>;

export const DEFAULT_AWARENESS_TTL_MS = 15_000;
export const DEFAULT_LEASE_TTL_MS = 30_000;
export const MAX_YJS_UPDATE_BYTES = 1024 * 1024;

function applyUnifiedHunksToText(
  before: string,
  hunks: readonly DiffHunk[],
  unifiedDiff?: string,
): string {
  const effectiveHunks: DiffHunk[] =
    hunks.length > 0 ? [...hunks] : parseUnifiedDiffToHunks(unifiedDiff ?? "");
  if (effectiveHunks.length === 0) {
    return before;
  }
  const NO_NEWLINE_MARKER = "\\ No newline at end of file";
  const beforeLines: string[] = [];
  let start = 0;
  for (let i = 0; i < before.length; i += 1) {
    if (before[i] === "\n") {
      beforeLines.push(before.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < before.length) {
    beforeLines.push(before.slice(start));
  }
  const sortedHunks = [...effectiveHunks].sort((a, b) =>
    a.oldStart !== b.oldStart
      ? a.oldStart - b.oldStart
      : a.oldLines - b.oldLines,
  );
  const output: string[] = [];
  let cursor = 0;
  for (const hunk of sortedHunks) {
    if (hunk.status === "rejected") continue;
    const rawStartIdx =
      hunk.oldLines === 0 ? hunk.oldStart : Math.max(0, hunk.oldStart - 1);
    const startIdx = Math.max(cursor, Math.min(beforeLines.length, rawStartIdx));
    const endIdx = Math.max(
      startIdx,
      Math.min(beforeLines.length, startIdx + hunk.oldLines),
    );
    for (let k = cursor; k < startIdx; k += 1) {
      output.push(beforeLines[k]!);
    }
    for (let i = 0; i < hunk.lines.length; i += 1) {
      const line = hunk.lines[i]!;
      if (line === NO_NEWLINE_MARKER || line.startsWith("-")) continue;
      if (line.startsWith("+") || line.startsWith(" ")) {
        const hasNewline = hunk.lines[i + 1] !== NO_NEWLINE_MARKER;
        const text = line.slice(1);
        output.push(hasNewline ? `${text}\n` : text);
      }
    }
    cursor = endIdx;
  }
  for (let k = cursor; k < beforeLines.length; k += 1) {
    output.push(beforeLines[k]!);
  }
  return output.join("");
}

function parseUnifiedDiffToHunks(unifiedDiff: string): DiffHunk[] {
  if (!unifiedDiff.trim()) return [];
  const lines = unifiedDiff.split(/\r?\n/);
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let hunkIdx = 0;
  for (const line of lines) {
    const m = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
    if (m) {
      if (current) hunks.push(current);
      current = {
        id: `hunk-${hunkIdx++}`,
        oldStart: Number.parseInt(m[1]!, 10),
        oldLines: m[2] !== undefined ? Number.parseInt(m[2], 10) : 1,
        newStart: Number.parseInt(m[3]!, 10),
        newLines: m[4] !== undefined ? Number.parseInt(m[4], 10) : 1,
        header: line,
        lines: [],
        status: "pending",
      };
      continue;
    }
    if (
      current &&
      (line.startsWith("+") ||
        line.startsWith("-") ||
        line.startsWith(" ") ||
        line === "\\ No newline at end of file")
    ) {
      current.lines.push(line);
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

/** Error thrown when a write or fencing-token check presents a missing, expired, or stale `leaseEpoch`. */
export class StaleLeaseEpochError extends Error {
  readonly status = 409;
  readonly resourceKey: string;
  readonly receivedEpoch: number;
  readonly expectedEpoch: number | null;

  constructor(
    resourceKey: string,
    receivedEpoch: number,
    expectedEpoch: number | null,
    reason?: string,
  ) {
    super(
      reason ??
        `Stale or invalid lease epoch ${receivedEpoch} for '${resourceKey}' (active epoch: ${expectedEpoch ?? "none"})`,
    );
    this.name = "StaleLeaseEpochError";
    this.resourceKey = resourceKey;
    this.receivedEpoch = receivedEpoch;
    this.expectedEpoch = expectedEpoch;
  }
}

/** Error thrown when attempting to acquire a lease currently held by another actor. */
export class LeaseConflictError extends Error {
  readonly status = 409;
  readonly resourceKey: string;
  readonly holderActorId: string;
  readonly expiresAt: number;

  constructor(resourceKey: string, holderActorId: string, expiresAt: number) {
    super(
      `Resource '${resourceKey}' is leased by '${holderActorId}' until ${expiresAt}`,
    );
    this.name = "LeaseConflictError";
    this.resourceKey = resourceKey;
    this.holderActorId = holderActorId;
    this.expiresAt = expiresAt;
  }
}

/** Ephemeral presence state for an actor in a Space room. */
export interface AwarenessPresence {
  state: "idle" | "typing" | "editing" | "running";
  focus?: { artifactId: string; range?: [number, number] };
  intent?: string;
  color?: string;
}

/** Stored volatile awareness entry for an active room participant. */
export interface AwarenessEntry {
  actorId: string;
  actorType: "human" | "agent";
  userId: string;
  presence: AwarenessPresence;
  updatedAt: number;
}

/** Fenced TTL lease record for a block or AST resource key. */
export interface LeaseRecord {
  leaseId: string;
  resourceKey: string;
  holderActorId: string;
  leaseEpoch: number;
  acquiredAt: number;
  expiresAt: number;
}

/** Input payload for submitting a shadow-worktree patch through the conflict gate. */
export interface StagedPatchInput {
  actor: ActorIdentity;
  path: string;
  baseRevision: number;
  headRevision: number;
  unifiedDiff: string;
  hunks: DiffHunk[];
  baseContent?: string;
}

/** Result returned by {@link RoomActor.submitStagedPatch}. */
export type StagedPatchResult =
  | { status: "applied"; newRevision: number; content?: string }
  | { status: "conflict_preview"; previewId: string };

/** Stored diff preview awaiting conflict resolution. */
export interface PendingDiffPreview {
  previewId: string;
  actorId: string;
  path: string;
  baseRevision: number;
  headRevision: number;
  unifiedDiff: string;
  hunks: DiffHunk[];
  createdAt: number;
}

/** Result returned by {@link RoomActor.resolveConflictPreview}. */
export interface ConflictPreviewResolutionResult {
  previewId: string;
  resolution: "accept" | "discard";
  applied: boolean;
  newRevision?: number;
  content?: string;
}

/** Input payload for enqueueing a tool approval in the room HITL queue. */
export interface EnqueueApprovalInput {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  requestedByActorId: string;
  actor?: ActorIdentity;
}

/** Approval record tracked in a room's shared HITL queue. */
export interface RoomApprovalRecord {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  requestedByActorId: string;
  status: "pending" | "resolved";
  decision?: "allow" | "deny";
  resolvedByActorId?: string;
  createdAt: number;
  resolvedAt?: number;
}

/** Options for {@link RoomActor}. */
export interface RoomActorOptions {
  awarenessTtlMs?: number;
  defaultLeaseTtlMs?: number;
  /** Optional StorageAdapter / SqliteStore for persisting Yjs snapshots & approvals across scale-to-zero. */
  stateStore?: RoomStateStoreLike;
}

function assertWritePermission(actor: ActorIdentity, action: string): void {
  const perms = evaluateEffectivePermissions(
    actor.agentRole ?? null,
    actor.spaceRole,
  );
  if (!perms.write) {
    throw new ForbiddenError(
      `Actor '${actor.actorId}' (role=${actor.spaceRole}${actor.agentRole ? `, agentRole=${actor.agentRole}` : ""}) lacks write permission to ${action}`,
    );
  }
}

function assertApprovePermission(actor: ActorIdentity, action: string): void {
  const perms = evaluateEffectivePermissions(
    actor.agentRole ?? null,
    actor.spaceRole,
  );
  if (!perms.approve) {
    throw new ForbiddenError(
      `Actor '${actor.actorId}' (role=${actor.spaceRole}${actor.agentRole ? `, agentRole=${actor.agentRole}` : ""}) lacks approval permission to ${action}`,
    );
  }
}

/**
 * Single-writer authoritative state actor for a collaborative Space room.
 * Hosts an authoritative `Y.Doc` CRDT peer, volatile awareness presence,
 * monotonic fenced TTL leases, a shadow-worktree conflict gate, and a shared HITL queue.
 */
export class RoomActor {
  readonly spaceId: string;
  readonly doc: Y.Doc;

  private readonly awarenessTtlMs: number;
  private readonly defaultLeaseTtlMs: number;
  private readonly stateStore?: RoomStateStoreLike;
  private readonly awareness = new Map<string, AwarenessEntry>();
  private readonly leasesByResource = new Map<string, LeaseRecord>();
  private readonly leasesById = new Map<string, LeaseRecord>();
  private readonly fileRevisions = new Map<string, number>();
  private readonly fileContents = new Map<string, string>();
  private readonly pendingDiffPreviews = new Map<string, PendingDiffPreview>();
  private readonly approvals = new Map<string, RoomApprovalRecord>();
  private epochCounter = 0;

  constructor(spaceId: string, options: RoomActorOptions = {}) {
    this.spaceId = spaceId;
    this.doc = new Y.Doc();
    this.awarenessTtlMs = options.awarenessTtlMs ?? DEFAULT_AWARENESS_TTL_MS;
    this.defaultLeaseTtlMs = options.defaultLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.stateStore = options.stateStore;
  }

  /**
   * Persists the room's authoritative `Y.Doc` snapshot, file revisions, pending
   * diff previews, and shared HITL approval roster to `stateStore`.
   */
  async persistState(): Promise<boolean> {
    if (!this.stateStore) {
      return false;
    }
    const now = Date.now();
    const activeLeases = Array.from(this.leasesById.values())
      .filter((l) => l.expiresAt > now)
      .map((l) => ({ ...l }));
    const payload = {
      version: 1,
      yjsSnapshotBase64: Buffer.from(this.getYjsStateSnapshot()).toString("base64"),
      fileRevisions: Object.fromEntries(this.fileRevisions.entries()),
      fileContents: Object.fromEntries(this.fileContents.entries()),
      approvals: Array.from(this.approvals.values()),
      pendingDiffPreviews: Array.from(this.pendingDiffPreviews.values()),
      leases: activeLeases,
      epochCounter: this.epochCounter,
      persistedAt: now,
    };
    await this.stateStore.upsertSharedArtifact({
      spaceId: this.spaceId,
      path: ROOM_SNAPSHOT_ARTIFACT_PATH,
      content: JSON.stringify(payload),
      aclTag: "system",
      updatedByActorId: "room-actor",
      onBehalfOfUserId: "system",
    });
    return true;
  }

  /**
   * Hydrates the room's `Y.Doc` snapshot, file revisions, pending diff previews,
   * and HITL approval roster from `stateStore` (e.g. after Cloud Run scale-to-zero).
   */
  async hydrateState(): Promise<boolean> {
    if (!this.stateStore) {
      return false;
    }
    const artifact = await this.stateStore.getSharedArtifact(
      this.spaceId,
      ROOM_SNAPSHOT_ARTIFACT_PATH,
      ["system"],
    );
    if (!artifact?.content) {
      return false;
    }
    try {
      const parsed = JSON.parse(artifact.content) as {
        yjsSnapshotBase64?: string;
        fileRevisions?: Record<string, number>;
        fileContents?: Record<string, string>;
        approvals?: RoomApprovalRecord[];
        pendingDiffPreviews?: PendingDiffPreview[];
        leases?: LeaseRecord[];
        epochCounter?: number;
      };
      if (typeof parsed.yjsSnapshotBase64 === "string" && parsed.yjsSnapshotBase64.length > 0) {
        const snapshot = new Uint8Array(
          Buffer.from(parsed.yjsSnapshotBase64, "base64"),
        );
        if (snapshot.byteLength > 0) {
          this.loadYjsSnapshot(snapshot);
        }
      }
      if (parsed.fileRevisions && typeof parsed.fileRevisions === "object") {
        for (const [path, rev] of Object.entries(parsed.fileRevisions)) {
          if (typeof rev === "number") {
            this.fileRevisions.set(path, rev);
          }
        }
      }
      if (parsed.fileContents && typeof parsed.fileContents === "object") {
        for (const [path, content] of Object.entries(parsed.fileContents)) {
          if (typeof content === "string") {
            this.fileContents.set(path, content);
          }
        }
      }
      if (Array.isArray(parsed.approvals)) {
        for (const approval of parsed.approvals) {
          if (approval?.approvalId) {
            this.approvals.set(approval.approvalId, { ...approval });
          }
        }
      }
      if (Array.isArray(parsed.pendingDiffPreviews)) {
        for (const preview of parsed.pendingDiffPreviews) {
          if (preview?.previewId) {
            this.pendingDiffPreviews.set(preview.previewId, { ...preview });
          }
        }
      }
      if (Array.isArray(parsed.leases)) {
        const now = Date.now();
        for (const lease of parsed.leases) {
          if (
            lease?.leaseId &&
            lease?.resourceKey &&
            typeof lease.expiresAt === "number" &&
            lease.expiresAt > now
          ) {
            const copy = { ...lease };
            this.leasesById.set(copy.leaseId, copy);
            this.leasesByResource.set(copy.resourceKey, copy);
          }
        }
      }
      if (typeof parsed.epochCounter === "number" && parsed.epochCounter > this.epochCounter) {
        this.epochCounter = parsed.epochCounter;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Applies an encoded Yjs CRDT update after verifying write permission and size bounds. */
  applyYjsUpdate(
    actor: ActorIdentity,
    update: Uint8Array,
  ): { applied: true; stateVector: Uint8Array } {
    assertWritePermission(actor, "apply Yjs update");
    if (update.byteLength > MAX_YJS_UPDATE_BYTES) {
      throw new Error(
        `Yjs update exceeds maximum allowed size (${update.byteLength} > ${MAX_YJS_UPDATE_BYTES} bytes)`,
      );
    }
    Y.applyUpdate(this.doc, update);
    return {
      applied: true,
      stateVector: Y.encodeStateVector(this.doc),
    };
  }

  /** Encodes the room's full Yjs document state as a binary snapshot. */
  getYjsStateSnapshot(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }

  /** Hydrates the room's `Y.Doc` from an encoded snapshot. */
  loadYjsSnapshot(snapshot: Uint8Array): void {
    Y.applyUpdate(this.doc, snapshot);
  }

  /** Updates volatile in-memory awareness presence for `actor` without SQLite persistence. */
  updateAwareness(
    actor: ActorIdentity,
    presence: AwarenessPresence,
    now = Date.now(),
  ): AwarenessEntry {
    const entry: AwarenessEntry = {
      actorId: actor.actorId,
      actorType: actor.actorType,
      userId: actor.userId,
      presence: {
        ...presence,
        ...(presence.focus
          ? {
              focus: {
                artifactId: presence.focus.artifactId,
                ...(presence.focus.range
                  ? { range: [...presence.focus.range] as [number, number] }
                  : {}),
              },
            }
          : {}),
      },
      updatedAt: now,
    };
    this.awareness.set(actor.actorId, entry);
    return { ...entry };
  }

  /** Prunes expired awareness entries (`now - updatedAt > ttlMs`) and returns active ones. */
  listActiveAwareness(now = Date.now()): AwarenessEntry[] {
    const active: AwarenessEntry[] = [];
    for (const [actorId, entry] of this.awareness.entries()) {
      if (now - entry.updatedAt > this.awarenessTtlMs) {
        this.awareness.delete(actorId);
        continue;
      }
      active.push({ ...entry });
    }
    return active;
  }

  /** Acquires a fenced TTL lease on `resourceKey`, bumping monotonic `leaseEpoch`. */
  acquireLease(
    actor: ActorIdentity,
    resourceKey: string,
    ttlMs = this.defaultLeaseTtlMs,
    now = Date.now(),
  ): LeaseRecord {
    assertWritePermission(actor, `acquire lease for '${resourceKey}'`);

    const existing = this.leasesByResource.get(resourceKey);
    if (existing) {
      if (now <= existing.expiresAt && existing.holderActorId !== actor.actorId) {
        throw new LeaseConflictError(
          resourceKey,
          existing.holderActorId,
          existing.expiresAt,
        );
      }
      this.leasesById.delete(existing.leaseId);
      this.leasesByResource.delete(resourceKey);
    }

    this.epochCounter += 1;
    const lease: LeaseRecord = {
      leaseId: crypto.randomUUID(),
      resourceKey,
      holderActorId: actor.actorId,
      leaseEpoch: this.epochCounter,
      acquiredAt: now,
      expiresAt: now + ttlMs,
    };
    this.leasesByResource.set(resourceKey, lease);
    this.leasesById.set(lease.leaseId, lease);
    return { ...lease };
  }

  /** Renews an active unexpired lease held by `actor`. */
  renewLease(
    actor: ActorIdentity,
    leaseId: string,
    ttlMs = this.defaultLeaseTtlMs,
    now = Date.now(),
  ): LeaseRecord {
    assertWritePermission(actor, "renew lease");
    const lease = this.leasesById.get(leaseId);
    if (!lease) {
      throw new StaleLeaseEpochError(
        leaseId,
        0,
        null,
        `Lease '${leaseId}' not found`,
      );
    }
    if (now > lease.expiresAt) {
      this.leasesById.delete(leaseId);
      if (this.leasesByResource.get(lease.resourceKey)?.leaseId === leaseId) {
        this.leasesByResource.delete(lease.resourceKey);
      }
      throw new StaleLeaseEpochError(
        lease.resourceKey,
        lease.leaseEpoch,
        null,
        `Lease '${leaseId}' for '${lease.resourceKey}' has expired`,
      );
    }
    if (lease.holderActorId !== actor.actorId) {
      throw new ForbiddenError(
        `Actor '${actor.actorId}' cannot renew lease held by '${lease.holderActorId}'`,
      );
    }
    lease.expiresAt = now + ttlMs;
    return { ...lease };
  }

  /** Releases a lease held by `actor` (or by a Space `owner`). */
  releaseLease(actor: ActorIdentity, leaseId: string): boolean {
    const lease = this.leasesById.get(leaseId);
    if (!lease) {
      return false;
    }
    if (
      lease.holderActorId !== actor.actorId &&
      actor.spaceRole !== "owner"
    ) {
      throw new ForbiddenError(
        `Actor '${actor.actorId}' cannot release lease held by '${lease.holderActorId}'`,
      );
    }
    this.leasesById.delete(leaseId);
    if (this.leasesByResource.get(lease.resourceKey)?.leaseId === leaseId) {
      this.leasesByResource.delete(lease.resourceKey);
    }
    return true;
  }

  /** Verifies that `leaseEpoch` matches the active unexpired lease on `resourceKey`. */
  assertValidFencingToken(
    resourceKey: string,
    leaseEpoch: number,
    actorId?: string,
    now = Date.now(),
  ): LeaseRecord {
    const active = this.leasesByResource.get(resourceKey);
    if (!active) {
      throw new StaleLeaseEpochError(
        resourceKey,
        leaseEpoch,
        null,
        `No active lease for '${resourceKey}'`,
      );
    }
    if (now > active.expiresAt) {
      this.leasesById.delete(active.leaseId);
      this.leasesByResource.delete(resourceKey);
      throw new StaleLeaseEpochError(
        resourceKey,
        leaseEpoch,
        null,
        `Lease for '${resourceKey}' expired at ${active.expiresAt}`,
      );
    }
    if (actorId !== undefined && active.holderActorId !== actorId) {
      throw new StaleLeaseEpochError(
        resourceKey,
        leaseEpoch,
        active.leaseEpoch,
        `Lease for '${resourceKey}' is held by '${active.holderActorId}', not '${actorId}'`,
      );
    }
    if (leaseEpoch !== active.leaseEpoch) {
      throw new StaleLeaseEpochError(
        resourceKey,
        leaseEpoch,
        active.leaseEpoch,
      );
    }
    return { ...active };
  }

  getFileContent(path: string): string | undefined {
    return this.fileContents.get(path);
  }

  getFileRevision(path: string): number {
    return this.fileRevisions.get(path) ?? 0;
  }

  /**
   * Gates a shadow-worktree patch against the room's revision state.
   * Clean fast-forward patches apply unified-diff hunks immediately; stale-base patches enter `conflict_preview`.
   */
  submitStagedPatch(input: StagedPatchInput): StagedPatchResult {
    assertWritePermission(input.actor, `submit staged patch for '${input.path}'`);
    if (input.baseContent !== undefined && !this.fileContents.has(input.path)) {
      this.fileContents.set(input.path, input.baseContent);
    }
    const tracked = this.fileRevisions.get(input.path);
    const effectiveHead =
      tracked !== undefined
        ? Math.max(input.headRevision, tracked)
        : input.headRevision;

    if (effectiveHead === input.baseRevision) {
      const before = this.fileContents.get(input.path) ?? input.baseContent ?? "";
      const nextContent = applyUnifiedHunksToText(
        before,
        input.hunks,
        input.unifiedDiff,
      );
      this.fileContents.set(input.path, nextContent);
      this.doc.getMap<string>("files").set(input.path, nextContent);
      const newRevision = effectiveHead + 1;
      this.fileRevisions.set(input.path, newRevision);
      return { status: "applied", newRevision, content: nextContent };
    }

    const previewId = crypto.randomUUID();
    this.pendingDiffPreviews.set(previewId, {
      previewId,
      actorId: input.actor.actorId,
      path: input.path,
      baseRevision: input.baseRevision,
      headRevision: effectiveHead,
      unifiedDiff: input.unifiedDiff,
      hunks: input.hunks.map((h) => ({ ...h, lines: [...h.lines] })),
      createdAt: Date.now(),
    });
    return { status: "conflict_preview", previewId };
  }

  /** Resolves a pending diff conflict preview (`accept` or `discard`). */
  resolveConflictPreview(
    actor: ActorIdentity,
    previewId: string,
    resolution: "accept" | "discard",
  ): ConflictPreviewResolutionResult {
    assertWritePermission(actor, `resolve conflict preview '${previewId}'`);
    const preview = this.pendingDiffPreviews.get(previewId);
    if (!preview) {
      throw new Error(`Conflict preview '${previewId}' not found`);
    }
    this.pendingDiffPreviews.delete(previewId);

    if (resolution === "discard") {
      return { previewId, resolution, applied: false };
    }

    const before = this.fileContents.get(preview.path) ?? "";
    const nextContent = applyUnifiedHunksToText(
      before,
      preview.hunks,
      preview.unifiedDiff,
    );
    this.fileContents.set(preview.path, nextContent);
    this.doc.getMap<string>("files").set(preview.path, nextContent);
    const currentRev =
      this.fileRevisions.get(preview.path) ?? preview.headRevision;
    const newRevision = currentRev + 1;
    this.fileRevisions.set(preview.path, newRevision);
    return { previewId, resolution, applied: true, newRevision, content: nextContent };
  }

  listPendingDiffPreviews(): PendingDiffPreview[] {
    return Array.from(this.pendingDiffPreviews.values()).map((p) => ({
      ...p,
      hunks: p.hunks.map((h) => ({ ...h, lines: [...h.lines] })),
    }));
  }

  /** Asserts that `actor` holds effective room write permission (`403` otherwise). */
  assertWritePermission(actor: ActorIdentity, action = "modify room state"): void {
    assertWritePermission(actor, action);
  }

  /** Enqueues a pending HITL approval request into the room queue and returns its `approvalId`. */
  enqueueApproval(input: EnqueueApprovalInput): string {
    if (input.actor) {
      assertWritePermission(input.actor, "enqueue approval");
    }
    const approvalId = crypto.randomUUID();
    this.approvals.set(approvalId, {
      approvalId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      args: { ...input.args },
      requestedByActorId: input.requestedByActorId,
      status: "pending",
      createdAt: Date.now(),
    });
    return approvalId;
  }

  /** Resolves a queued HITL approval request (`owner | editor | approver` only). */
  resolveApproval(
    actor: ActorIdentity,
    approvalId: string,
    decision: "allow" | "deny",
  ): RoomApprovalRecord {
    assertApprovePermission(actor, `resolve approval '${approvalId}'`);
    const record = this.approvals.get(approvalId);
    if (!record) {
      throw new Error(`Approval '${approvalId}' not found`);
    }
    record.status = "resolved";
    record.decision = decision;
    record.resolvedByActorId = actor.actorId;
    record.resolvedAt = Date.now();
    return { ...record, args: { ...record.args } };
  }

  getApproval(approvalId: string): RoomApprovalRecord | undefined {
    const record = this.approvals.get(approvalId);
    return record ? { ...record, args: { ...record.args } } : undefined;
  }

  listApprovals(): RoomApprovalRecord[] {
    return Array.from(this.approvals.values()).map((record) => ({
      ...record,
      args: { ...record.args },
    }));
  }
}

/** Registry managing active {@link RoomActor} instances keyed by `spaceId`. */
export class RoomManager {
  private readonly rooms = new Map<string, RoomActor>();
  private readonly inFlightHydrations = new Map<string, Promise<RoomActor>>();
  private readonly defaultOptions: RoomActorOptions;

  constructor(options: RoomActorOptions = {}) {
    this.defaultOptions = options;
  }

  getOrCreateRoom(spaceId: string): RoomActor {
    let room = this.rooms.get(spaceId);
    if (!room) {
      room = new RoomActor(spaceId, this.defaultOptions);
      this.rooms.set(spaceId, room);
    }
    return room;
  }

  /** Gets or creates a room and hydrates persisted Yjs/approval state from `stateStore` on wake. */
  async getOrCreateRoomAsync(spaceId: string): Promise<RoomActor> {
    const existing = this.rooms.get(spaceId);
    if (existing) {
      return existing;
    }
    const inFlight = this.inFlightHydrations.get(spaceId);
    if (inFlight) {
      return inFlight;
    }
    const hydrationPromise = (async () => {
      const room = new RoomActor(spaceId, this.defaultOptions);
      await room.hydrateState();
      const raced = this.rooms.get(spaceId);
      if (raced) {
        room.doc.destroy();
        return raced;
      }
      this.rooms.set(spaceId, room);
      return room;
    })().finally(() => {
      if (this.inFlightHydrations.get(spaceId) === hydrationPromise) {
        this.inFlightHydrations.delete(spaceId);
      }
    });
    this.inFlightHydrations.set(spaceId, hydrationPromise);
    return hydrationPromise;
  }

  getRoom(spaceId: string): RoomActor | undefined {
    return this.rooms.get(spaceId);
  }

  deleteRoom(spaceId: string): boolean {
    const room = this.rooms.get(spaceId);
    if (!room) {
      return false;
    }
    room.doc.destroy();
    return this.rooms.delete(spaceId);
  }

  listRoomIds(): string[] {
    return Array.from(this.rooms.keys());
  }
}

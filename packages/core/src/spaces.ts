import type { MaybePromise } from "./types";

export const DEFAULT_MAX_INSTRUCTIONS_LENGTH = 8192;

/** RBAC roles for members of a Space. */
export type SpaceRole = "owner" | "editor" | "viewer" | "approver";

/** Network egress policy attached to a Space blueprint (fail-closed by default). */
export interface SpaceEgressPolicy {
  mode: "deny_all" | "allowlist";
  allowedDomains: string[];
  blockPrivateIps: boolean;
}

/** Reference document pinned to a Space blueprint. */
export interface SpacePinnedDoc {
  id: string;
  title: string;
  uri: string;
  mimeType?: string;
  sha256?: string;
  aclTag?: string;
}

/** Persistent Space blueprint defining instructions, runtime image, egress, docs, connectors, and schedules. */
export interface SpaceBlueprint {
  spaceId: string;
  name: string;
  description?: string;
  instructions: string;
  imageHash: string;
  egressPolicy: SpaceEgressPolicy;
  pinnedDocs: SpacePinnedDoc[];
  mcpConnectorIds: string[];
  cronTriggers: string[];
  ownerId: string;
  createdAt: number;
  updatedAt: number;
}

/** Membership record linking a user to a Space with an RBAC role. */
export interface SpaceMember {
  spaceId: string;
  userId: string;
  role: SpaceRole;
  addedAt: number;
}

/** Input payload for creating a new Space blueprint. */
export interface CreateSpaceInput {
  spaceId?: string;
  name: string;
  description?: string;
  instructions?: string;
  imageHash?: string;
  egressPolicy?: Partial<SpaceEgressPolicy>;
  pinnedDocs?: SpacePinnedDoc[];
  mcpConnectorIds?: string[];
  cronTriggers?: string[];
  ownerId: string;
  createdAt?: number;
  updatedAt?: number;
}

/** Partial patch payload for updating an existing Space blueprint. */
export interface UpdateSpaceInput {
  name?: string;
  description?: string | null;
  instructions?: string;
  imageHash?: string;
  egressPolicy?: Partial<SpaceEgressPolicy>;
  pinnedDocs?: SpacePinnedDoc[];
  mcpConnectorIds?: string[];
  cronTriggers?: string[];
  ownerId?: string;
}

/** Structural persistence interface satisfied by `SqliteStore` and `StorageAdapter` for Space management. */
export interface SpaceStoreLike {
  createSpace(input: CreateSpaceInput): MaybePromise<SpaceBlueprint>;
  getSpace(spaceId: string): MaybePromise<SpaceBlueprint | null>;
  listSpaces(): MaybePromise<SpaceBlueprint[]>;
  updateSpace(
    spaceId: string,
    patch: UpdateSpaceInput,
  ): MaybePromise<SpaceBlueprint | null>;
  deleteSpace(spaceId: string): MaybePromise<boolean>;
  upsertSpaceMember(
    spaceId: string,
    userId: string,
    role: SpaceRole,
    addedAt?: number,
  ): MaybePromise<SpaceMember>;
  listSpaceMembers(spaceId: string): MaybePromise<SpaceMember[]>;
  removeSpaceMember(spaceId: string, userId: string): MaybePromise<boolean>;
  getSpaceMemberRole(
    spaceId: string,
    userId: string,
  ): MaybePromise<SpaceRole | null>;
}

/** Configuration options for {@link SpaceManager}. */
export interface SpaceManagerOptions {
  store: SpaceStoreLike;
  maxInstructionsLength?: number;
}

/** Error thrown when referencing a Space that does not exist. */
export class SpaceNotFoundError extends Error {
  readonly spaceId: string;

  constructor(spaceId: string) {
    super(`Space '${spaceId}' not found`);
    this.name = "SpaceNotFoundError";
    this.spaceId = spaceId;
  }
}

/** Returns true if `value` is a valid {@link SpaceRole}. */
export function isValidSpaceRole(value: unknown): value is SpaceRole {
  return (
    value === "owner" ||
    value === "editor" ||
    value === "viewer" ||
    value === "approver"
  );
}

/** Returns a fail-closed default {@link SpaceEgressPolicy}. */
export function createDefaultSpaceEgressPolicy(): SpaceEgressPolicy {
  return {
    mode: "allowlist",
    allowedDomains: [],
    blockPrivateIps: true,
  };
}

function normalizeEgressPolicy(
  input?: Partial<SpaceEgressPolicy>,
  base?: SpaceEgressPolicy,
): SpaceEgressPolicy {
  const defaults = base ?? createDefaultSpaceEgressPolicy();
  if (!input) {
    return {
      mode: defaults.mode,
      allowedDomains: [...defaults.allowedDomains],
      blockPrivateIps: defaults.blockPrivateIps,
    };
  }

  const mode = input.mode ?? defaults.mode;
  if (mode !== "deny_all" && mode !== "allowlist") {
    throw new Error(
      `Invalid egressPolicy.mode '${String(mode)}': must be 'deny_all' or 'allowlist'`,
    );
  }

  const rawDomains = input.allowedDomains ?? defaults.allowedDomains;
  if (
    !Array.isArray(rawDomains) ||
    rawDomains.some((d) => typeof d !== "string")
  ) {
    throw new Error("egressPolicy.allowedDomains must be an array of strings");
  }

  const blockPrivateIps = input.blockPrivateIps ?? defaults.blockPrivateIps;
  if (typeof blockPrivateIps !== "boolean") {
    throw new Error("egressPolicy.blockPrivateIps must be a boolean");
  }

  return {
    mode,
    allowedDomains: [...rawDomains],
    blockPrivateIps,
  };
}

function validatePinnedDoc(doc: SpacePinnedDoc): SpacePinnedDoc {
  if (!doc || typeof doc !== "object") {
    throw new Error("Pinned document must be an object");
  }
  if (typeof doc.id !== "string" || !doc.id.trim()) {
    throw new Error("Pinned document 'id' must be a non-empty string");
  }
  if (typeof doc.title !== "string" || !doc.title.trim()) {
    throw new Error("Pinned document 'title' must be a non-empty string");
  }
  if (typeof doc.uri !== "string" || !doc.uri.trim()) {
    throw new Error("Pinned document 'uri' must be a non-empty string");
  }
  return {
    id: doc.id,
    title: doc.title,
    uri: doc.uri,
    ...(doc.mimeType !== undefined ? { mimeType: doc.mimeType } : {}),
    ...(doc.sha256 !== undefined ? { sha256: doc.sha256 } : {}),
    ...(doc.aclTag !== undefined ? { aclTag: doc.aclTag } : {}),
  };
}

/**
 * Manages persistent Space blueprints, fail-closed egress defaults,
 * pinned reference documents, MCP connector bindings, and RBAC memberships.
 */
export class SpaceManager {
  private readonly store: SpaceStoreLike;
  private readonly maxInstructionsLength: number;

  constructor(options: SpaceManagerOptions) {
    this.store = options.store;
    const maxLen =
      options.maxInstructionsLength ?? DEFAULT_MAX_INSTRUCTIONS_LENGTH;
    if (!Number.isFinite(maxLen) || maxLen <= 0) {
      throw new Error(
        `maxInstructionsLength must be a positive number (got ${String(maxLen)})`,
      );
    }
    this.maxInstructionsLength = maxLen;
  }

  /** Creates and persists a Space blueprint and automatically adds `ownerId` as `"owner"`. */
  async createSpace(input: CreateSpaceInput): Promise<SpaceBlueprint> {
    if (typeof input.name !== "string" || !input.name.trim()) {
      throw new Error("Space 'name' must be a non-empty string");
    }
    if (typeof input.ownerId !== "string" || !input.ownerId.trim()) {
      throw new Error("Space 'ownerId' must be a non-empty string");
    }

    const instructions = input.instructions ?? "";
    if (typeof instructions !== "string") {
      throw new Error("Space 'instructions' must be a string");
    }
    this.assertInstructionsWithinLimit(instructions);

    const spaceId =
      typeof input.spaceId === "string" && input.spaceId.trim().length > 0
        ? input.spaceId.trim()
        : crypto.randomUUID();

    const egressPolicy = normalizeEgressPolicy(input.egressPolicy);
    const pinnedDocs = (input.pinnedDocs ?? []).map(validatePinnedDoc);
    const mcpConnectorIds = [...(input.mcpConnectorIds ?? [])];
    const cronTriggers = [...(input.cronTriggers ?? [])];

    const space = await this.store.createSpace({
      spaceId,
      name: input.name,
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
      instructions,
      imageHash: input.imageHash ?? "",
      egressPolicy,
      pinnedDocs,
      mcpConnectorIds,
      cronTriggers,
      ownerId: input.ownerId,
      ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
      ...(input.updatedAt !== undefined ? { updatedAt: input.updatedAt } : {}),
    });

    await this.store.upsertSpaceMember(
      space.spaceId,
      space.ownerId,
      "owner",
      space.createdAt,
    );

    return space;
  }

  /** Retrieves a Space blueprint by ID, or null if not found. */
  async getSpace(spaceId: string): Promise<SpaceBlueprint | null> {
    return await this.store.getSpace(spaceId);
  }

  /** Lists all persisted Space blueprints. */
  async listSpaces(): Promise<SpaceBlueprint[]> {
    return await this.store.listSpaces();
  }

  /** Updates fields on an existing Space blueprint, returning the updated record or null if missing. */
  async updateSpace(
    spaceId: string,
    patch: UpdateSpaceInput,
  ): Promise<SpaceBlueprint | null> {
    if (
      patch.name !== undefined &&
      (typeof patch.name !== "string" || !patch.name.trim())
    ) {
      throw new Error("Space 'name' must be a non-empty string");
    }
    if (
      patch.ownerId !== undefined &&
      (typeof patch.ownerId !== "string" || !patch.ownerId.trim())
    ) {
      throw new Error("Space 'ownerId' must be a non-empty string");
    }
    if (patch.instructions !== undefined) {
      if (typeof patch.instructions !== "string") {
        throw new Error("Space 'instructions' must be a string");
      }
      this.assertInstructionsWithinLimit(patch.instructions);
    }

    const normalizedPatch: UpdateSpaceInput = { ...patch };
    if (patch.egressPolicy !== undefined) {
      const existing = await this.store.getSpace(spaceId);
      if (!existing) {
        return null;
      }
      normalizedPatch.egressPolicy = normalizeEgressPolicy(
        patch.egressPolicy,
        existing.egressPolicy,
      );
    }
    if (patch.pinnedDocs !== undefined) {
      normalizedPatch.pinnedDocs = patch.pinnedDocs.map(validatePinnedDoc);
    }

    return await this.store.updateSpace(spaceId, normalizedPatch);
  }

  /** Deletes a Space blueprint and its memberships. Returns true if the Space existed. */
  async deleteSpace(spaceId: string): Promise<boolean> {
    return await this.store.deleteSpace(spaceId);
  }

  /** Adds or updates an RBAC member on a Space. */
  async addMember(
    spaceId: string,
    userId: string,
    role: SpaceRole,
  ): Promise<SpaceMember> {
    if (typeof userId !== "string" || !userId.trim()) {
      throw new Error("Member 'userId' must be a non-empty string");
    }
    if (!isValidSpaceRole(role)) {
      throw new Error(
        `Invalid SpaceRole '${String(role)}': must be owner, editor, viewer, or approver`,
      );
    }
    await this.requireSpace(spaceId);
    return await this.store.upsertSpaceMember(spaceId, userId, role);
  }

  /** Removes a member from a Space. Returns true if the member was present. */
  async removeMember(spaceId: string, userId: string): Promise<boolean> {
    await this.requireSpace(spaceId);
    return await this.store.removeSpaceMember(spaceId, userId);
  }

  /** Lists all members of a Space. */
  async listMembers(spaceId: string): Promise<SpaceMember[]> {
    return await this.store.listSpaceMembers(spaceId);
  }

  /** Returns the RBAC role for a user in a Space, or null if not a member. */
  async getMemberRole(
    spaceId: string,
    userId: string,
  ): Promise<SpaceRole | null> {
    return await this.store.getSpaceMemberRole(spaceId, userId);
  }

  /** Pins (or updates by `doc.id`) a reference document on a Space. */
  async pinDoc(spaceId: string, doc: SpacePinnedDoc): Promise<SpaceBlueprint> {
    const validated = validatePinnedDoc(doc);
    const space = await this.requireSpace(spaceId);
    const pinnedDocs = [
      ...space.pinnedDocs.filter((d) => d.id !== validated.id),
      validated,
    ];
    const updated = await this.store.updateSpace(spaceId, { pinnedDocs });
    if (!updated) {
      throw new SpaceNotFoundError(spaceId);
    }
    return updated;
  }

  /** Unpins a reference document by `docId` from a Space. */
  async unpinDoc(spaceId: string, docId: string): Promise<SpaceBlueprint> {
    const space = await this.requireSpace(spaceId);
    const pinnedDocs = space.pinnedDocs.filter((d) => d.id !== docId);
    const updated = await this.store.updateSpace(spaceId, { pinnedDocs });
    if (!updated) {
      throw new SpaceNotFoundError(spaceId);
    }
    return updated;
  }

  /** Binds an MCP connector ID to a Space (deduplicated). */
  async bindConnector(
    spaceId: string,
    connectorId: string,
  ): Promise<SpaceBlueprint> {
    if (typeof connectorId !== "string" || !connectorId.trim()) {
      throw new Error("Connector 'connectorId' must be a non-empty string");
    }
    const space = await this.requireSpace(spaceId);
    const mcpConnectorIds = space.mcpConnectorIds.includes(connectorId)
      ? [...space.mcpConnectorIds]
      : [...space.mcpConnectorIds, connectorId];
    const updated = await this.store.updateSpace(spaceId, { mcpConnectorIds });
    if (!updated) {
      throw new SpaceNotFoundError(spaceId);
    }
    return updated;
  }

  /** Unbinds an MCP connector ID from a Space. */
  async unbindConnector(
    spaceId: string,
    connectorId: string,
  ): Promise<SpaceBlueprint> {
    const space = await this.requireSpace(spaceId);
    const mcpConnectorIds = space.mcpConnectorIds.filter(
      (id) => id !== connectorId,
    );
    const updated = await this.store.updateSpace(spaceId, { mcpConnectorIds });
    if (!updated) {
      throw new SpaceNotFoundError(spaceId);
    }
    return updated;
  }

  private async requireSpace(spaceId: string): Promise<SpaceBlueprint> {
    const space = await this.store.getSpace(spaceId);
    if (!space) {
      throw new SpaceNotFoundError(spaceId);
    }
    return space;
  }

  private assertInstructionsWithinLimit(instructions: string): void {
    if (instructions.length > this.maxInstructionsLength) {
      throw new Error(
        `Space instructions length (${instructions.length}) exceeds maximum allowed length (${this.maxInstructionsLength})`,
      );
    }
  }
}

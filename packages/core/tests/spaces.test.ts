import { describe, expect, test } from "bun:test";
import {
  SpaceManager,
  type CreateSpaceInput,
  type SpaceBlueprint,
  type SpaceMember,
  type SpaceRole,
  type SpaceStoreLike,
  type UpdateSpaceInput,
} from "../src/index";

function createInMemorySpaceStore(): SpaceStoreLike {
  const spaces = new Map<string, SpaceBlueprint>();
  const members = new Map<string, Map<string, SpaceMember>>();

  return {
    createSpace(input: CreateSpaceInput): SpaceBlueprint {
      const now = input.createdAt ?? Date.now();
      const updatedAt = input.updatedAt ?? now;
      const spaceId = input.spaceId ?? crypto.randomUUID();
      const record: SpaceBlueprint = {
        spaceId,
        name: input.name,
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
        instructions: input.instructions ?? "",
        imageHash: input.imageHash ?? "",
        egressPolicy: {
          mode: input.egressPolicy?.mode ?? "allowlist",
          allowedDomains: [...(input.egressPolicy?.allowedDomains ?? [])],
          blockPrivateIps: input.egressPolicy?.blockPrivateIps ?? true,
        },
        pinnedDocs: input.pinnedDocs ? input.pinnedDocs.map((d) => ({ ...d })) : [],
        mcpConnectorIds: input.mcpConnectorIds ? [...input.mcpConnectorIds] : [],
        cronTriggers: input.cronTriggers ? [...input.cronTriggers] : [],
        ownerId: input.ownerId,
        createdAt: now,
        updatedAt,
      };
      spaces.set(spaceId, record);
      return structuredClone(record);
    },

    getSpace(spaceId: string): SpaceBlueprint | null {
      const found = spaces.get(spaceId);
      return found ? structuredClone(found) : null;
    },

    listSpaces(): SpaceBlueprint[] {
      return Array.from(spaces.values())
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((s) => structuredClone(s));
    },

    updateSpace(spaceId: string, patch: UpdateSpaceInput): SpaceBlueprint | null {
      const existing = spaces.get(spaceId);
      if (!existing) return null;
      const updated: SpaceBlueprint = {
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.instructions !== undefined
          ? { instructions: patch.instructions }
          : {}),
        ...(patch.imageHash !== undefined ? { imageHash: patch.imageHash } : {}),
        ...(patch.egressPolicy !== undefined
          ? {
              egressPolicy: {
                mode: patch.egressPolicy.mode ?? existing.egressPolicy.mode,
                allowedDomains: patch.egressPolicy.allowedDomains
                  ? [...patch.egressPolicy.allowedDomains]
                  : [...existing.egressPolicy.allowedDomains],
                blockPrivateIps:
                  patch.egressPolicy.blockPrivateIps ??
                  existing.egressPolicy.blockPrivateIps,
              },
            }
          : {}),
        ...(patch.pinnedDocs !== undefined
          ? { pinnedDocs: patch.pinnedDocs.map((d) => ({ ...d })) }
          : {}),
        ...(patch.mcpConnectorIds !== undefined
          ? { mcpConnectorIds: [...patch.mcpConnectorIds] }
          : {}),
        ...(patch.cronTriggers !== undefined
          ? { cronTriggers: [...patch.cronTriggers] }
          : {}),
        ...(patch.ownerId !== undefined ? { ownerId: patch.ownerId } : {}),
        updatedAt: Date.now(),
      };
      if (patch.description === null) {
        delete updated.description;
      } else if (patch.description !== undefined) {
        updated.description = patch.description;
      }
      spaces.set(spaceId, updated);
      return structuredClone(updated);
    },

    deleteSpace(spaceId: string): boolean {
      members.delete(spaceId);
      return spaces.delete(spaceId);
    },

    upsertSpaceMember(
      spaceId: string,
      userId: string,
      role: SpaceRole,
      addedAt?: number,
    ): SpaceMember {
      let spaceMap = members.get(spaceId);
      if (!spaceMap) {
        spaceMap = new Map<string, SpaceMember>();
        members.set(spaceId, spaceMap);
      }
      const existing = spaceMap.get(userId);
      const member: SpaceMember = {
        spaceId,
        userId,
        role,
        addedAt: addedAt ?? existing?.addedAt ?? Date.now(),
      };
      spaceMap.set(userId, member);
      return { ...member };
    },

    listSpaceMembers(spaceId: string): SpaceMember[] {
      const spaceMap = members.get(spaceId);
      if (!spaceMap) return [];
      return Array.from(spaceMap.values()).map((m) => ({ ...m }));
    },

    removeSpaceMember(spaceId: string, userId: string): boolean {
      const spaceMap = members.get(spaceId);
      if (!spaceMap) return false;
      return spaceMap.delete(userId);
    },

    getSpaceMemberRole(spaceId: string, userId: string): SpaceRole | null {
      return members.get(spaceId)?.get(userId)?.role ?? null;
    },
  };
}

describe("SpaceManager", () => {
  test("creates a Space with generated spaceId, fail-closed egressPolicy, and automatic owner membership", async () => {
    const store = createInMemorySpaceStore();
    const manager = new SpaceManager({ store });

    const space = await manager.createSpace({
      name: "Security Ops",
      description: "Incident response workspace",
      instructions: "Always inspect logs before proposing remediation.",
      imageHash: "sha256:abc123",
      ownerId: "user-alice",
    });

    expect(space.spaceId.length).toBeGreaterThan(0);
    expect(space.name).toBe("Security Ops");
    expect(space.description).toBe("Incident response workspace");
    expect(space.egressPolicy).toEqual({
      mode: "allowlist",
      allowedDomains: [],
      blockPrivateIps: true,
    });
    expect(space.pinnedDocs).toEqual([]);
    expect(space.mcpConnectorIds).toEqual([]);
    expect(space.cronTriggers).toEqual([]);

    expect(await manager.getMemberRole(space.spaceId, "user-alice")).toBe("owner");
    expect(await manager.listMembers(space.spaceId)).toHaveLength(1);
    expect((await manager.getSpace(space.spaceId))?.name).toBe("Security Ops");
    expect(await manager.listSpaces()).toHaveLength(1);
  });

  test("enforces maxInstructionsLength on createSpace and updateSpace", async () => {
    const store = createInMemorySpaceStore();
    const manager = new SpaceManager({ store, maxInstructionsLength: 32 });

    await expect(
      manager.createSpace({
        name: "Too Long",
        instructions: "x".repeat(33),
        imageHash: "sha256:def",
        ownerId: "user-1",
      }),
    ).rejects.toThrow(/instructions/i);

    const created = await manager.createSpace({
      spaceId: "space-len-ok",
      name: "Valid",
      instructions: "x".repeat(32),
      imageHash: "sha256:def",
      ownerId: "user-1",
    });
    expect(created.instructions).toHaveLength(32);

    await expect(
      manager.updateSpace("space-len-ok", {
        instructions: "y".repeat(33),
      }),
    ).rejects.toThrow(/instructions/i);
  });

  test("supports doc pinning/unpinning and connector binding/unbinding", async () => {
    const store = createInMemorySpaceStore();
    const manager = new SpaceManager({ store });

    const space = await manager.createSpace({
      spaceId: "space-docs",
      name: "Knowledge Base",
      instructions: "Use pinned docs.",
      imageHash: "sha256:111",
      ownerId: "owner-1",
    });

    const withDoc1 = await manager.pinDoc(space.spaceId, {
      id: "doc-1",
      title: "Runbook",
      uri: "file:///docs/runbook.md",
      mimeType: "text/markdown",
      sha256: "deadbeef",
      aclTag: "internal",
    });
    expect(withDoc1.pinnedDocs).toHaveLength(1);
    expect(withDoc1.pinnedDocs[0]?.title).toBe("Runbook");

    // Re-pinning same id upserts rather than duplicating
    const updatedDoc1 = await manager.pinDoc(space.spaceId, {
      id: "doc-1",
      title: "Runbook v2",
      uri: "file:///docs/runbook-v2.md",
    });
    expect(updatedDoc1.pinnedDocs).toHaveLength(1);
    expect(updatedDoc1.pinnedDocs[0]?.title).toBe("Runbook v2");

    const afterUnpin = await manager.unpinDoc(space.spaceId, "doc-1");
    expect(afterUnpin.pinnedDocs).toEqual([]);

    const bound = await manager.bindConnector(space.spaceId, "github-mcp");
    expect(bound.mcpConnectorIds).toEqual(["github-mcp"]);
    // Binding twice deduplicates
    const boundAgain = await manager.bindConnector(space.spaceId, "github-mcp");
    expect(boundAgain.mcpConnectorIds).toEqual(["github-mcp"]);

    const boundTwo = await manager.bindConnector(space.spaceId, "linear-mcp");
    expect(boundTwo.mcpConnectorIds).toEqual(["github-mcp", "linear-mcp"]);

    const unbound = await manager.unbindConnector(space.spaceId, "github-mcp");
    expect(unbound.mcpConnectorIds).toEqual(["linear-mcp"]);
  });

  test("manages RBAC member roles (owner, editor, viewer, approver) and deletion", async () => {
    const store = createInMemorySpaceStore();
    const manager = new SpaceManager({ store });

    const space = await manager.createSpace({
      spaceId: "space-rbac",
      name: "RBAC Space",
      instructions: "Test roles",
      imageHash: "sha256:222",
      ownerId: "u-owner",
    });

    await manager.addMember(space.spaceId, "u-editor", "editor");
    await manager.addMember(space.spaceId, "u-viewer", "viewer");
    await manager.addMember(space.spaceId, "u-approver", "approver");

    expect(await manager.getMemberRole(space.spaceId, "u-owner")).toBe("owner");
    expect(await manager.getMemberRole(space.spaceId, "u-editor")).toBe("editor");
    expect(await manager.getMemberRole(space.spaceId, "u-viewer")).toBe("viewer");
    expect(await manager.getMemberRole(space.spaceId, "u-approver")).toBe("approver");
    expect(await manager.getMemberRole(space.spaceId, "u-unknown")).toBeNull();
    expect(await manager.listMembers(space.spaceId)).toHaveLength(4);

    // Promote viewer to editor
    await manager.addMember(space.spaceId, "u-viewer", "editor");
    expect(await manager.getMemberRole(space.spaceId, "u-viewer")).toBe("editor");

    expect(await manager.removeMember(space.spaceId, "u-editor")).toBe(true);
    expect(await manager.removeMember(space.spaceId, "u-editor")).toBe(false);
    expect(await manager.listMembers(space.spaceId)).toHaveLength(3);

    expect(await manager.deleteSpace(space.spaceId)).toBe(true);
    expect(await manager.getSpace(space.spaceId)).toBeNull();
    expect(await manager.listMembers(space.spaceId)).toEqual([]);
  });

  test("supports async Promise-returning SpaceStoreLike implementations", async () => {
    const syncStore = createInMemorySpaceStore();
    const asyncStore: SpaceStoreLike = {
      createSpace: async (input) => syncStore.createSpace(input),
      getSpace: async (id) => syncStore.getSpace(id),
      listSpaces: async () => syncStore.listSpaces(),
      updateSpace: async (id, patch) => syncStore.updateSpace(id, patch),
      deleteSpace: async (id) => syncStore.deleteSpace(id),
      upsertSpaceMember: async (sid, uid, role, addedAt) =>
        syncStore.upsertSpaceMember(sid, uid, role, addedAt),
      listSpaceMembers: async (sid) => syncStore.listSpaceMembers(sid),
      removeSpaceMember: async (sid, uid) => syncStore.removeSpaceMember(sid, uid),
      getSpaceMemberRole: async (sid, uid) => syncStore.getSpaceMemberRole(sid, uid),
    };
    const manager = new SpaceManager({ store: asyncStore });
    const space = await manager.createSpace({
      spaceId: "async-space",
      name: "Async Space",
      ownerId: "user-async",
    });
    expect(await manager.getMemberRole(space.spaceId, "user-async")).toBe("owner");
    expect((await manager.listSpaces()).map((s) => s.spaceId)).toEqual(["async-space"]);
  });
});

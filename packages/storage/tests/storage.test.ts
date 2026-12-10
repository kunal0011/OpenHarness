import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlTree, ShadowGit, SqliteStore } from "../src/index";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SqliteStore", () => {
  it("configures WAL mode and busy_timeout=5000 and supports concurrent reads/writes", async () => {
    const dir = makeTempDir("harness-sqlite-");
    const dbPath = join(dir, "harness.db");

    const writerA = new SqliteStore(dbPath);
    const writerB = new SqliteStore(dbPath);
    const reader = new SqliteStore(dbPath);

    try {
      expect(writerA.getPragmas()).toEqual({
        journalMode: "wal",
        busyTimeout: 5000,
      });
      expect(writerB.getPragmas().busyTimeout).toBe(5000);

      // Interleaved concurrent writes & reads across separate connections
      await Promise.all([
        Promise.resolve().then(() => {
          for (let i = 0; i < 25; i++) {
            writerA.createSession({
              id: `session-a-${i}`,
              title: `Alpha ${i}`,
              channel: "cli",
              workspaceDir: dir,
            });
          }
        }),
        Promise.resolve().then(() => {
          for (let i = 0; i < 25; i++) {
            writerB.createSession({
              id: `session-b-${i}`,
              title: `Beta ${i}`,
              channel: "telegram",
              workspaceDir: dir,
            });
          }
        }),
        Promise.resolve().then(() => {
          // Concurrent reads while writes occur
          return reader.listSessions(100);
        }),
      ]);

      const sessions = reader.listSessions(100);
      expect(sessions).toHaveLength(50);

      const one = reader.getSession("session-a-12");
      expect(one?.title).toBe("Alpha 12");
      expect(one?.channel).toBe("cli");

      const updated = writerA.updateSession("session-a-12", {
        title: "Alpha Updated",
        headEntryId: "entry-99",
      });
      expect(updated?.title).toBe("Alpha Updated");
      expect(updated?.headEntryId).toBe("entry-99");

      // Disjoint concurrent patches from two connections preserve both fields atomically
      writerA.createSession({
        id: "session-concurrent-patch",
        title: "Initial",
        channel: "cli",
        headEntryId: "entry-0",
      });
      const afterTitle = writerA.updateSession("session-concurrent-patch", {
        title: "Patched Title",
      });
      const afterHead = writerB.updateSession("session-concurrent-patch", {
        headEntryId: "entry-42",
      });
      expect(afterTitle?.title).toBe("Patched Title");
      expect(afterHead?.title).toBe("Patched Title");
      expect(afterHead?.headEntryId).toBe("entry-42");
      expect(writerA.updateSession("missing-session", { title: "Nope" })).toBeNull();
    } finally {
      writerA.close();
      writerB.close();
      reader.close();
    }
  });

  it("indexes messages in FTS5 and supports sessionSearch with snippets and session filtering", () => {
    const dir = makeTempDir("harness-fts-");
    const store = new SqliteStore(join(dir, "fts.db"));

    try {
      store.createSession({ id: "s1", title: "Auth bug", channel: "cli" });
      store.createSession({ id: "s2", title: "Shadow git", channel: "tui" });

      store.indexMessage({
        sessionId: "s1",
        entryId: "e1",
        role: "user",
        content: "Please fix the OAuth token refresh failure in gateway.",
      });
      store.indexMessage({
        sessionId: "s1",
        entryId: "e2",
        role: "assistant",
        content: "Updated PKCE verifier handling and token rotation logic.",
      });
      store.indexMessage({
        sessionId: "s2",
        entryId: "e3",
        role: "user",
        content: "Verify ShadowGit undo restores deleted files cleanly.",
      });

      const oauthHits = store.sessionSearch("OAuth refresh");
      expect(oauthHits).toHaveLength(1);
      expect(oauthHits[0]?.sessionId).toBe("s1");
      expect(oauthHits[0]?.entryId).toBe("e1");
      expect(oauthHits[0]?.snippet.length).toBeGreaterThan(0);

      // Punctuation / special characters must not crash FTS5
      const specialHits = store.sessionSearch("token-rotation C++");
      expect(Array.isArray(specialHits)).toBe(true);

      // Session filter scopes search
      store.indexMessage({
        sessionId: "s2",
        entryId: "e4",
        role: "assistant",
        content: "No token issues remain in shadow git.",
      });
      const scoped = store.sessionSearch("token", { sessionId: "s2" });
      expect(scoped).toHaveLength(1);
      expect(scoped[0]?.sessionId).toBe("s2");
      expect(scoped[0]?.entryId).toBe("e4");
    } finally {
      store.close();
    }
  });

  it("manages auth_pairing requests, expiration, approval, and allowlists", () => {
    const dir = makeTempDir("harness-pairing-");
    const store = new SqliteStore(join(dir, "pairing.db"));

    try {
      const now = 1_000_000;
      store.createPairingRequest({
        channel: "telegram",
        peerId: "tg-user-1",
        code: "123456",
        expiresAt: now + 60_000,
      });

      expect(store.isPeerAllowed("telegram", "tg-user-1")).toBe(false);

      // Expired code cannot be approved
      store.createPairingRequest({
        channel: "slack",
        peerId: "slack-user-2",
        code: "999999",
        expiresAt: now - 1,
      });
      expect(store.approvePairingCode("999999", now)).toBeNull();
      expect(store.isPeerAllowed("slack", "slack-user-2")).toBe(false);

      // Valid code approves peer
      const approved = store.approvePairingCode("123456", now + 1000);
      expect(approved?.status).toBe("approved");
      expect(store.isPeerAllowed("telegram", "tg-user-1")).toBe(true);

      // Cannot reuse approved code
      expect(store.approvePairingCode("123456", now + 2000)).toBeNull();

      // Revoke / reject removes allowlist status
      expect(store.rejectPairing("telegram", "tg-user-1")).toBe(true);
      expect(store.isPeerAllowed("telegram", "tg-user-1")).toBe(false);
    } finally {
      store.close();
    }
  });

  it("manages scoped permission_grants (upsert, filter, revoke, clearSessionGrants)", () => {
    const dir = makeTempDir("harness-grants-");
    const store = new SqliteStore(join(dir, "grants.db"));

    try {
      const g1 = store.upsertPermissionGrant({
        id: "grant-1",
        sessionId: "s1",
        agentId: "agent-a",
        toolPattern: "Bash",
        scope: "allow_session",
        decision: "allow",
      });
      expect(g1.id).toBe("grant-1");
      expect(g1.scope).toBe("allow_session");
      expect(g1.decision).toBe("allow");

      store.upsertPermissionGrant({
        id: "grant-2",
        sessionId: "s1",
        agentId: "agent-b",
        toolPattern: "mcp__github",
        scope: "allow_tool_prefix",
        decision: "allow",
      });

      store.upsertPermissionGrant({
        id: "grant-3",
        sessionId: "s2",
        agentId: null,
        toolPattern: "write",
        scope: "allow_once",
        decision: "allow",
      });

      store.upsertPermissionGrant({
        id: "grant-4",
        sessionId: null,
        agentId: null,
        toolPattern: "rm_rf",
        scope: "always_deny",
        decision: "deny",
      });

      expect(store.listPermissionGrants()).toHaveLength(4);
      expect(store.listPermissionGrants({ sessionId: "s1" })).toHaveLength(2);
      expect(
        store.listPermissionGrants({ sessionId: "s1", agentId: "agent-a" }).map((g) => g.id),
      ).toEqual(["grant-1"]);
      expect(
        store.listPermissionGrants({ agentId: "agent-b" }).map((g) => g.id),
      ).toEqual(["grant-2"]);

      // Upsert on existing ID updates record in place
      const updated = store.upsertPermissionGrant({
        id: "grant-1",
        sessionId: "s1",
        agentId: "agent-a",
        toolPattern: "Bash",
        scope: "always_deny",
        decision: "deny",
      });
      expect(updated.scope).toBe("always_deny");
      expect(updated.decision).toBe("deny");

      // Revoke individual grant
      expect(store.revokePermissionGrant("grant-3")).toBe(true);
      expect(store.revokePermissionGrant("missing-grant")).toBe(false);
      expect(store.listPermissionGrants()).toHaveLength(3);

      // Clear session grants removes s1 grants while preserving global grant-4
      expect(store.clearSessionGrants("s1")).toBe(2);
      expect(store.listPermissionGrants().map((g) => g.id)).toEqual(["grant-4"]);
    } finally {
      store.close();
    }
  });

  it("manages checkpoints CRUD and rebuildSessionFts removes ghost FTS5 matches", () => {
    const dir = makeTempDir("harness-checkpoints-sql-");
    const store = new SqliteStore(join(dir, "checkpoints.db"));

    try {
      store.createSession({ id: "s-cp", title: "Checkpoint session", channel: "cli" });

      const cp1 = store.insertCheckpoint({
        id: "cp-1",
        sessionId: "s-cp",
        entryId: "entry-1",
        parentCheckpointId: null,
        preTurnCommitHash: "aaa111",
        postTurnCommitHash: "bbb222",
        filesChanged: ["src/a.ts"],
        promptPreview: "Add feature A",
        createdAt: 1000,
      });
      const cp2 = store.insertCheckpoint({
        id: "cp-2",
        sessionId: "s-cp",
        entryId: "entry-2",
        parentCheckpointId: "cp-1",
        preTurnCommitHash: "bbb222",
        postTurnCommitHash: "ccc333",
        filesChanged: ["src/a.ts", "src/b.ts"],
        promptPreview: "Add feature B",
        createdAt: 2000,
      });

      expect(cp1.filesChanged).toEqual(["src/a.ts"]);
      expect(store.getCheckpoint("cp-1")).toEqual(cp1);
      expect(store.getCheckpoint("missing-cp")).toBeNull();
      expect(store.listCheckpoints("s-cp").map((c) => c.id)).toEqual(["cp-1", "cp-2"]);

      store.indexMessage({
        sessionId: "s-cp",
        entryId: "e1",
        role: "user",
        content: "Implement alpha module",
        createdAt: 100,
      });
      store.indexMessage({
        sessionId: "s-cp",
        entryId: "e2",
        role: "assistant",
        content: "Implemented phantom beta logic",
        createdAt: 200,
      });

      expect(store.sessionSearch("phantom", { sessionId: "s-cp" })).toHaveLength(1);

      store.rebuildSessionFts("s-cp", [
        {
          entryId: "e1",
          role: "user",
          content: "Implement alpha module",
          createdAt: 100,
        },
      ]);

      expect(store.sessionSearch("alpha", { sessionId: "s-cp" })).toHaveLength(1);
      expect(store.sessionSearch("phantom", { sessionId: "s-cp" })).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("manages custom_registries CRUD (upsertCustomRegistry, getCustomRegistry, listCustomRegistries, deleteCustomRegistry)", () => {
    const dir = makeTempDir("harness-custom-registries-");
    const store = new SqliteStore(join(dir, "registries.db"));

    try {
      const created = store.upsertCustomRegistry({
        name: "acme-plugins",
        source: { source: "directory", path: "/opt/acme-marketplace" },
        scope: "project",
        addedBy: "alice@acme.dev",
        createdAt: 1000,
        updatedAt: 1000,
      });

      expect(created.name).toBe("acme-plugins");
      expect(created.source).toEqual({
        source: "directory",
        path: "/opt/acme-marketplace",
      });
      expect(created.scope).toBe("project");
      expect(created.addedBy).toBe("alice@acme.dev");
      expect(created.createdAt).toBe(1000);
      expect(created.updatedAt).toBe(1000);

      expect(store.getCustomRegistry("acme-plugins")).toEqual(created);
      expect(store.getCustomRegistry("missing-reg")).toBeNull();

      store.upsertCustomRegistry({
        name: "team-tools",
        source: { source: "github", repo: "acme/team-tools" },
        scope: "user",
        addedBy: null,
        createdAt: 2000,
        updatedAt: 2000,
      });

      expect(store.listCustomRegistries().map((r) => r.name)).toEqual([
        "acme-plugins",
        "team-tools",
      ]);

      // Upserting existing registry preserves createdAt and updates source/scope/updatedAt
      const updated = store.upsertCustomRegistry({
        name: "acme-plugins",
        source: { source: "url", url: "https://registry.acme.dev/marketplace.json" },
        scope: "user",
        addedBy: "bob@acme.dev",
        updatedAt: 3000,
      });
      expect(updated.createdAt).toBe(1000);
      expect(updated.updatedAt).toBe(3000);
      expect(updated.scope).toBe("user");
      expect(updated.addedBy).toBe("bob@acme.dev");
      expect(updated.source).toEqual({
        source: "url",
        url: "https://registry.acme.dev/marketplace.json",
      });

      expect(store.deleteCustomRegistry("acme-plugins")).toBe(true);
      expect(store.deleteCustomRegistry("acme-plugins")).toBe(false);
      expect(store.getCustomRegistry("acme-plugins")).toBeNull();
      expect(store.listCustomRegistries().map((r) => r.name)).toEqual([
        "team-tools",
      ]);
    } finally {
      store.close();
    }
  });

  it("persists spaces and space_members and cascades deleteSpace inside a transaction", () => {
    const dir = makeTempDir("harness-spaces-");
    const dbPath = join(dir, "spaces.db");
    const store = new SqliteStore(dbPath);

    try {
      const created = store.createSpace({
        spaceId: "space-persist-1",
        name: "Engineering",
        description: "Core repo space",
        instructions: "Follow TDD strictly.",
        imageHash: "sha256:img-1",
        pinnedDocs: [
          {
            id: "doc-arch",
            title: "Architecture",
            uri: "file:///docs/arch.md",
            mimeType: "text/markdown",
            sha256: "abc",
            aclTag: "eng",
          },
        ],
        mcpConnectorIds: ["git-mcp"],
        cronTriggers: ["0 9 * * 1-5"],
        ownerId: "alice",
      });

      expect(created.spaceId).toBe("space-persist-1");
      expect(created.egressPolicy).toEqual({
        mode: "allowlist",
        allowedDomains: [],
        blockPrivateIps: true,
      });
      expect(created.pinnedDocs).toHaveLength(1);
      expect(created.mcpConnectorIds).toEqual(["git-mcp"]);
      expect(created.cronTriggers).toEqual(["0 9 * * 1-5"]);

      const fetched = store.getSpace("space-persist-1");
      expect(fetched).toEqual(created);
      expect(store.listSpaces()).toHaveLength(1);

      const patched = store.updateSpace("space-persist-1", {
        name: "Engineering v2",
        egressPolicy: {
          mode: "allowlist",
          allowedDomains: ["api.github.com"],
          blockPrivateIps: true,
        },
      });
      expect(patched?.name).toBe("Engineering v2");
      expect(patched?.egressPolicy.allowedDomains).toEqual(["api.github.com"]);
      expect(patched?.description).toBe("Core repo space");

      store.upsertSpaceMember("space-persist-1", "alice", "owner");
      store.upsertSpaceMember("space-persist-1", "bob", "editor");
      store.upsertSpaceMember("space-persist-1", "carol", "approver");
      expect(store.getSpaceMemberRole("space-persist-1", "bob")).toBe("editor");
      expect(store.listSpaceMembers("space-persist-1")).toHaveLength(3);

      // Upsert existing member updates role
      store.upsertSpaceMember("space-persist-1", "bob", "viewer");
      expect(store.getSpaceMemberRole("space-persist-1", "bob")).toBe("viewer");

      expect(store.removeSpaceMember("space-persist-1", "carol")).toBe(true);
      expect(store.removeSpaceMember("space-persist-1", "carol")).toBe(false);
      expect(store.listSpaceMembers("space-persist-1")).toHaveLength(2);

      // Re-open DB from disk to confirm persistence
      store.close();
      const reopened = new SqliteStore(dbPath);
      try {
        expect(reopened.getSpace("space-persist-1")?.name).toBe("Engineering v2");
        expect(reopened.listSpaceMembers("space-persist-1")).toHaveLength(2);

        // deleteSpace removes space AND cascades space_members cleanup
        expect(reopened.deleteSpace("space-persist-1")).toBe(true);
        expect(reopened.deleteSpace("space-persist-1")).toBe(false);
        expect(reopened.getSpace("space-persist-1")).toBeNull();
        expect(reopened.listSpaceMembers("space-persist-1")).toEqual([]);
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
    }
  });
});

describe("JsonlTree", () => {
  it("appends entries, branches via parentId, and returns ordered root-to-leaf branches", () => {
    const dir = makeTempDir("harness-jsonl-");
    const treePath = join(dir, "nested", "session.jsonl");

    const tree = new JsonlTree<{ role: string; text: string }>(treePath);
    const root = tree.appendEntry(null, { role: "user", text: "root prompt" });
    const a1 = tree.appendEntry(root.id, { role: "assistant", text: "answer A1" });
    const a2 = tree.appendEntry(a1.id, { role: "user", text: "follow-up A2" });

    // Branch off root independently
    const b1 = tree.appendEntry(root.id, { role: "assistant", text: "branch B1" });

    expect(tree.getBranch(a2.id).map((n) => n.data.text)).toEqual([
      "root prompt",
      "answer A1",
      "follow-up A2",
    ]);
    expect(tree.getBranch(b1.id).map((n) => n.data.text)).toEqual([
      "root prompt",
      "branch B1",
    ]);
    expect(tree.getBranch("missing-id")).toEqual([]);
    expect(tree.getLeaves().map((n) => n.id).sort()).toEqual([a2.id, b1.id].sort());

    // Rejects unknown parentId
    expect(() =>
      tree.appendEntry("non-existent", { role: "user", text: "orphan" }),
    ).toThrow();

    // Reloads cleanly from disk in a fresh JsonlTree instance
    const reloaded = new JsonlTree<{ role: string; text: string }>(treePath);
    expect(reloaded.getBranch(a2.id).map((n) => n.id)).toEqual([
      root.id,
      a1.id,
      a2.id,
    ]);
    expect(reloaded.getChildren(root.id).map((n) => n.id).sort()).toEqual(
      [a1.id, b1.id].sort(),
    );
  });
});

describe("ShadowGit", () => {
  async function runGit(cwd: string, args: string[]): Promise<string> {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const code = await proc.exited;
    if (code !== 0) {
      throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr}`);
    }
    return stdout.trim();
  }

  it("captures snapshots, undoes, and redoes without touching the user's .git repository", async () => {
    const root = makeTempDir("harness-shadowgit-");
    const workspace = join(root, "workspace");
    const snapshotDir = join(root, "shadow-repo");
    mkdirSync(workspace, { recursive: true });

    // Initialize a real user git repository inside workspace
    await runGit(workspace, ["init"]);
    await runGit(workspace, ["config", "user.name", "User"]);
    await runGit(workspace, ["config", "user.email", "user@example.com"]);
    writeFileSync(join(workspace, "app.ts"), "export const version = 1;\n");
    await runGit(workspace, ["add", "app.ts"]);
    await runGit(workspace, ["commit", "-m", "initial user commit"]);

    const userHeadBefore = await runGit(workspace, ["rev-parse", "HEAD"]);
    const userLogCountBefore = await runGit(workspace, [
      "rev-list",
      "--count",
      "HEAD",
    ]);

    const shadow = new ShadowGit({ snapshotDir });

    // Snapshot 0: initial workspace state
    const s0 = await shadow.captureSnapshot(workspace, "before edit");
    expect(s0.index).toBe(0);
    expect(existsSync(join(workspace, ".git"))).toBe(true);

    // Mutate workspace: edit app.ts and add extra.txt
    writeFileSync(join(workspace, "app.ts"), "export const version = 2;\n");
    writeFileSync(join(workspace, "extra.txt"), "added in step 1\n");
    const s1 = await shadow.captureSnapshot(workspace, "after edit 1");
    expect(s1.index).toBe(1);

    // Mutate workspace again: edit app.ts and delete extra.txt
    writeFileSync(join(workspace, "app.ts"), "export const version = 3;\n");
    rmSync(join(workspace, "extra.txt"));
    const s2 = await shadow.captureSnapshot(workspace, "after edit 2");
    expect(s2.index).toBe(2);

    // Undo to s1
    const undo1 = await shadow.undo();
    expect(undo1.ok).toBe(true);
    expect(undo1.index).toBe(1);
    expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
      "export const version = 2;\n",
    );
    expect(readFileSync(join(workspace, "extra.txt"), "utf8")).toBe(
      "added in step 1\n",
    );

    // Undo to s0
    const undo2 = await shadow.undo();
    expect(undo2.ok).toBe(true);
    expect(undo2.index).toBe(0);
    expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
      "export const version = 1;\n",
    );
    expect(existsSync(join(workspace, "extra.txt"))).toBe(false);

    // Undo past beginning returns ok: false cleanly
    const undoPastStart = await shadow.undo();
    expect(undoPastStart.ok).toBe(false);

    // Redo to s1
    const redo1 = await shadow.redo();
    expect(redo1.ok).toBe(true);
    expect(redo1.index).toBe(1);
    expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
      "export const version = 2;\n",
    );
    expect(existsSync(join(workspace, "extra.txt"))).toBe(true);

    // Redo to s2
    const redo2 = await shadow.redo();
    expect(redo2.ok).toBe(true);
    expect(redo2.index).toBe(2);
    expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
      "export const version = 3;\n",
    );
    expect(existsSync(join(workspace, "extra.txt"))).toBe(false);

    // Redo past end returns ok: false cleanly
    const redoPastEnd = await shadow.redo();
    expect(redoPastEnd.ok).toBe(false);

    // Undo back to s0 restores clean working tree matching user's initial commit
    await shadow.undo();
    await shadow.undo();
    expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe(
      "export const version = 1;\n",
    );

    // Capturing a new snapshot after undo discards the old redo tail
    writeFileSync(join(workspace, "app.ts"), "export const version = 99;\n");
    const sBranch = await shadow.captureSnapshot(workspace, "branched edit");
    expect(sBranch.index).toBe(1);
    const redoAfterBranch = await shadow.redo();
    expect(redoAfterBranch.ok).toBe(false);

    // Undo back to s0 again to verify user's git working tree is clean
    const backToS0 = await shadow.undo();
    expect(backToS0.ok).toBe(true);

    // User's .git repo must be completely untouched
    const userHeadAfter = await runGit(workspace, ["rev-parse", "HEAD"]);
    const userLogCountAfter = await runGit(workspace, [
      "rev-list",
      "--count",
      "HEAD",
    ]);
    const userStatusAfter = await runGit(workspace, ["status", "--porcelain"]);

    expect(userHeadAfter).toBe(userHeadBefore);
    expect(userLogCountAfter).toBe(userLogCountBefore);
    expect(userStatusAfter).toBe("");
  });

  it("derives deterministic hashed snapshotDir under baseSnapshotsDir and persists timeline across instances", async () => {
    const root = makeTempDir("harness-shadowgit-persist-");
    const workspace = join(root, "ws");
    const baseSnapshotsDir = join(root, "snapshots");
    mkdirSync(workspace, { recursive: true });

    writeFileSync(join(workspace, "note.txt"), "v1\n");
    const shadow1 = new ShadowGit({ baseSnapshotsDir });
    const s0 = await shadow1.captureSnapshot(workspace, "v1");
    expect(s0.snapshotDir.startsWith(baseSnapshotsDir)).toBe(true);

    writeFileSync(join(workspace, "note.txt"), "v2\n");
    await shadow1.captureSnapshot(workspace, "v2");

    // New ShadowGit instance pointing at the same workspace + baseSnapshotsDir
    const shadow2 = new ShadowGit({
      workspaceDir: workspace,
      baseSnapshotsDir,
    });
    const history = await shadow2.getHistory();
    expect(history.commits).toHaveLength(2);
    expect(history.cursor).toBe(1);

    const undone = await shadow2.undo();
    expect(undone.ok).toBe(true);
    expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("v1\n");
  });

  it("isolates snapshot directories when one ShadowGit({ baseSnapshotsDir }) instance captures multiple workspaces", async () => {
    const root = makeTempDir("harness-shadowgit-multi-");
    const workspaceA = join(root, "ws-a");
    const workspaceB = join(root, "ws-b");
    const baseSnapshotsDir = join(root, "snapshots");
    mkdirSync(workspaceA, { recursive: true });
    mkdirSync(workspaceB, { recursive: true });

    writeFileSync(join(workspaceA, "a.txt"), "A-v1\n");
    writeFileSync(join(workspaceB, "b.txt"), "B-v1\n");

    const shadow = new ShadowGit({ baseSnapshotsDir });
    const snapA1 = await shadow.captureSnapshot(workspaceA, "A1");
    writeFileSync(join(workspaceA, "a.txt"), "A-v2\n");
    const snapA2 = await shadow.captureSnapshot(workspaceA, "A2");

    const snapB1 = await shadow.captureSnapshot(workspaceB, "B1");
    expect(snapB1.snapshotDir).not.toBe(snapA1.snapshotDir);
    expect(snapB1.index).toBe(0);

    // Workspace A timeline must remain intact and independent of workspace B
    const shadowA = new ShadowGit({
      workspaceDir: workspaceA,
      baseSnapshotsDir,
    });
    const historyA = await shadowA.getHistory();
    expect(historyA.commits).toEqual([snapA1.commitHash, snapA2.commitHash]);
    expect(historyA.cursor).toBe(1);

    const undoA = await shadowA.undo();
    expect(undoA.ok).toBe(true);
    expect(readFileSync(join(workspaceA, "a.txt"), "utf8")).toBe("A-v1\n");
    expect(readFileSync(join(workspaceB, "b.txt"), "utf8")).toBe("B-v1\n");
  });

  it("supports tagRef, checkoutSnapshot (non-truncating), diffSnapshots, and getHeadCommit", async () => {
    const root = makeTempDir("harness-shadowgit-refs-");
    const workspace = join(root, "ws");
    const snapshotDir = join(root, "shadow");
    mkdirSync(workspace, { recursive: true });

    const shadow = new ShadowGit({ snapshotDir, workspaceDir: workspace });
    expect(await shadow.getHeadCommit(workspace)).toBeNull();

    writeFileSync(join(workspace, "a.ts"), "export const a = 1;\n");
    const s1 = await shadow.captureSnapshot(workspace, "turn-1");
    expect(await shadow.getHeadCommit(workspace)).toBe(s1.commitHash);

    writeFileSync(join(workspace, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(workspace, "extra.ts"), "export const extra = true;\n");
    const s2 = await shadow.captureSnapshot(workspace, "turn-2");

    await shadow.tagRef("cp-1", s1.commitHash, workspace);
    await shadow.tagRef("cp-2", s2.commitHash, workspace);

    // Verify refs/harness/checkpoints/* exist in shadow repo
    const refProc = Bun.spawn(
      ["git", `--git-dir=${snapshotDir}`, "rev-parse", "refs/harness/checkpoints/cp-1"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const resolvedRef = (await new Response(refProc.stdout).text()).trim();
    expect(await refProc.exited).toBe(0);
    expect(resolvedRef).toBe(s1.commitHash);

    const diff = await shadow.diffSnapshots(s1.commitHash, s2.commitHash, workspace);
    expect(diff.filesChanged.sort()).toEqual(["a.ts", "extra.ts"]);
    expect(diff.unifiedDiff).toContain("export const a = 2;");

    // Non-destructive checkoutSnapshot back to s1 cleans untracked/new files without truncating commits[]
    const checkoutRes = await shadow.checkoutSnapshot(s1.commitHash, workspace);
    expect(checkoutRes).toEqual({ ok: true, commitHash: s1.commitHash });
    expect(readFileSync(join(workspace, "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(existsSync(join(workspace, "extra.ts"))).toBe(false);
    expect(await shadow.getHeadCommit(workspace)).toBe(s1.commitHash);

    const historyAfter = await shadow.getHistory();
    expect(historyAfter.commits).toEqual([s1.commitHash, s2.commitHash]);
  });
});

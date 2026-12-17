import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTO_DREAM_MAX_BYTES,
  AUTO_DREAM_MAX_LINES,
  ArtifactPathError,
  ArtifactSecretLeakError,
  AutoDreamConsolidator,
  EventBus,
  SharedArtifactManager,
  SpaceManager,
  validateSafeArtifactPath,
} from "../src/index";
import {
  CronScheduler,
  evaluateEffectivePermissions,
} from "@harness/gateway";
import { EtagConflictError, SqliteStore } from "@harness/storage";

describe("SharedArtifactManager & SqliteStore shared_artifacts / audit_log", () => {
  const tempDirs: string[] = [];
  const stores: SqliteStore[] = [];

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), "harness-shared-artifacts-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "artifacts.db"));
    stores.push(store);
    const spaceManager = new SpaceManager({ store });
    const space = await spaceManager.createSpace({
      spaceId: "space-artifacts-1",
      name: "Shared Artifacts Space",
      ownerId: "user-owner",
    });
    const manager = new SharedArtifactManager({ store });
    return { dir, store, spaceManager, space, manager };
  }

  test("enforces optimistic etag locking (EtagConflictError on stale/mismatched expectedEtag)", async () => {
    const { space, manager } = await setup();

    // Creating with non-existent path and bogus expectedEtag fails
    await expect(
      manager.writeArtifact({
        spaceId: space.spaceId,
        path: "docs/spec.md",
        content: "v1",
        expectedEtag: "stale-etag",
        actorId: "user-owner",
        actorType: "human",
        onBehalfOfUserId: "user-owner",
      }),
    ).rejects.toThrow(EtagConflictError);

    // Creating with expectedEtag: null succeeds
    const created = await manager.writeArtifact({
      spaceId: space.spaceId,
      path: "docs/spec.md",
      content: "v1",
      expectedEtag: null,
      actorId: "user-owner",
      actorType: "human",
      onBehalfOfUserId: "user-owner",
    });
    expect(created.path).toBe("docs/spec.md");
    expect(created.etag).toBeTruthy();

    // Re-creating with expectedEtag: null throws EtagConflictError
    await expect(
      manager.writeArtifact({
        spaceId: space.spaceId,
        path: "docs/spec.md",
        content: "v2-conflict",
        expectedEtag: null,
        actorId: "user-owner",
        actorType: "human",
        onBehalfOfUserId: "user-owner",
      }),
    ).rejects.toThrow(EtagConflictError);

    // Updating with matching etag succeeds and rotates etag
    const updated = await manager.writeArtifact({
      spaceId: space.spaceId,
      path: "docs/spec.md",
      content: "v2",
      expectedEtag: created.etag,
      actorId: "coder-agent-1",
      actorType: "agent",
      onBehalfOfUserId: "user-editor",
    });
    expect(updated.content).toBe("v2");
    expect(updated.etag).not.toBe(created.etag);

    // Stale etag from v1 now fails with EtagConflictError
    await expect(
      manager.writeArtifact({
        spaceId: space.spaceId,
        path: "docs/spec.md",
        content: "v3-stale",
        expectedEtag: created.etag,
        actorId: "user-owner",
        actorType: "human",
        onBehalfOfUserId: "user-owner",
      }),
    ).rejects.toThrow(EtagConflictError);
  });

  test("rejects path traversal, NFKC fullwidth traversal, absolute paths, backslashes, and null bytes", () => {
    const invalidPaths = [
      "",
      "   ",
      "../secret.md",
      "docs/../../etc/passwd",
      "/etc/passwd",
      "docs\\secret.md",
      "docs/bad\0file.md",
      "\uFF0E\uFF0E/secret.md", // fullwidth ．．/secret.md
      "docs/\uFF0E\uFF0E\uFF0Fsecret.md", // fullwidth ．．／
      "\u2025/secret.md", // two dot leader ‥/secret.md
      "\uFF0Fetc/passwd", // fullwidth ／etc/passwd
      "docs/\uFF3Csecret.md", // fullwidth ＼
      "C:\\Windows\\system.ini",
      "./relative.md",
    ];

    for (const bad of invalidPaths) {
      expect(() => validateSafeArtifactPath(bad)).toThrow(ArtifactPathError);
    }

    expect(validateSafeArtifactPath("notes/design.md")).toBe("notes/design.md");
    expect(validateSafeArtifactPath("notes/v1..v2.md")).toBe(
      "notes/v1..v2.md",
    );
  });

  test("redacts leaked secrets by default or throws ArtifactSecretLeakError in strict mode, and logs dual-identity audit trail", async () => {
    const { store, space, manager } = await setup();
    const leakedSecret = "sk-proj-secret1234567890abcdef";
    const rawContent = `API token: ${leakedSecret}\nNotes: keep safe`;

    const redacted = await manager.writeArtifact({
      spaceId: space.spaceId,
      path: "notes/keys.md",
      content: rawContent,
      actorId: "agent-coder-7",
      actorType: "agent",
      onBehalfOfUserId: "user-alice",
      approvedByUserId: "user-approver-1",
      roomEpoch: 42,
      provenanceRefs: ["turn:t-1", "msg:m-9"],
    });
    expect(redacted.content).not.toContain(leakedSecret);
    expect(redacted.content).toContain("[REDACTED]");

    const audit = await manager.listAuditTrail(space.spaceId);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actorAgentId).toBe("agent-coder-7");
    expect(audit[0]!.onBehalfOfUserId).toBe("user-alice");
    expect(audit[0]!.approvedByUserId).toBe("user-approver-1");
    expect(audit[0]!.roomEpoch).toBe(42);
    expect(audit[0]!.actionType).toBe("artifact.write");
    expect(audit[0]!.targetResource).toBe("notes/keys.md");
    expect(audit[0]!.inputHash).toBeTruthy();
    expect(audit[0]!.outputDiffHash).toBeTruthy();
    expect(audit[0]!.provenanceRefs).toEqual(["turn:t-1", "msg:m-9"]);

    // Strict mode throws ArtifactSecretLeakError and does not persist
    const strictManager = new SharedArtifactManager({
      store,
      rejectLeakedSecrets: true,
    });
    await expect(
      strictManager.writeArtifact({
        spaceId: space.spaceId,
        path: "notes/blocked.md",
        content: "ghp_1234567890abcdefghij123456",
        actorId: "agent-coder-7",
        actorType: "agent",
        onBehalfOfUserId: "user-alice",
      }),
    ).rejects.toThrow(ArtifactSecretLeakError);

    expect(
      await strictManager.readArtifact({
        spaceId: space.spaceId,
        path: "notes/blocked.md",
        allowedAclTags: ["space:owner", "space:member"],
      }),
    ).toBeNull();
  });

  test("confused-deputy prevention: owner-only artifact is invisible to CoderAgent acting for viewer", async () => {
    const { space, manager } = await setup();

    await manager.writeArtifact({
      spaceId: space.spaceId,
      path: "secret-roadmap.md",
      content: "Project Helios acquisition budget is $50M",
      aclTag: "space:owner",
      actorId: "user-owner",
      actorType: "human",
      onBehalfOfUserId: "user-owner",
    });

    await manager.writeArtifact({
      spaceId: space.spaceId,
      path: "team-notes.md",
      content: "Project Helios sprint retrospective",
      aclTag: "space:member",
      actorId: "user-editor",
      actorType: "human",
      onBehalfOfUserId: "user-editor",
    });

    await manager.writeArtifact({
      spaceId: space.spaceId,
      path: "public-readme.md",
      content: "Project Helios public overview",
      aclTag: "space:viewer",
      actorId: "user-owner",
      actorType: "human",
      onBehalfOfUserId: "user-owner",
    });

    const viewerAgentPerms = evaluateEffectivePermissions("CoderAgent", "viewer");
    expect(viewerAgentPerms.write).toBe(false);
    expect(viewerAgentPerms.aclTags).toEqual(["space:public", "space:viewer"]);

    // Confused-deputy search for "Helios" MUST only return space:viewer/space:public rows
    const searchResults = await manager.searchArtifacts({
      spaceId: space.spaceId,
      allowedAclTags: viewerAgentPerms.aclTags,
      query: "Helios",
    });
    expect(searchResults.map((r) => r.path)).toEqual(["public-readme.md"]);

    // Direct read of owner-only artifact MUST return null
    expect(
      await manager.readArtifact({
        spaceId: space.spaceId,
        path: "secret-roadmap.md",
        allowedAclTags: viewerAgentPerms.aclTags,
      }),
    ).toBeNull();

    // Empty allowedAclTags returns empty immediately
    expect(
      await manager.searchArtifacts({
        spaceId: space.spaceId,
        allowedAclTags: [],
        query: "Helios",
      }),
    ).toEqual([]);

    // Owner CAN see all three
    const ownerPerms = evaluateEffectivePermissions("ResearchAgent", "owner");
    const ownerResults = await manager.searchArtifacts({
      spaceId: space.spaceId,
      allowedAclTags: ownerPerms.aclTags,
      query: "Helios",
    });
    expect(ownerResults.map((r) => r.path).sort()).toEqual([
      "public-readme.md",
      "secret-roadmap.md",
      "team-notes.md",
    ]);
  });
});

describe("AutoDreamConsolidator", () => {
  const tempDirs: string[] = [];
  const stores: SqliteStore[] = [];
  const schedulers: CronScheduler[] = [];

  afterEach(() => {
    while (schedulers.length > 0) {
      schedulers.pop()?.stop();
    }
    while (stores.length > 0) {
      stores.pop()?.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setupDream(opts?: {
    minIntervalMs?: number;
    minSessions?: number;
    lockStaleMs?: number;
  }) {
    const dir = mkdtempSync(join(tmpdir(), "harness-autodream-"));
    tempDirs.push(dir);
    const stateDir = join(dir, "state");
    const workspaceDir = join(dir, "workspace");
    const store = new SqliteStore(join(dir, "dream.db"));
    stores.push(store);
    const spaceManager = new SpaceManager({ store });
    const space = await spaceManager.createSpace({
      spaceId: "space-dream",
      name: "Dream Space",
      ownerId: "user-owner",
    });
    const artifactManager = new SharedArtifactManager({ store });
    const eventBus = new EventBus();

    const dream = new AutoDreamConsolidator({
      stateDir,
      workspaceDir,
      minIntervalMs: opts?.minIntervalMs ?? 24 * 60 * 60 * 1000,
      minSessions: opts?.minSessions ?? 5,
      lockStaleMs: opts?.lockStaleMs ?? 10 * 60 * 1000,
      artifactManager,
      eventBus,
    });

    return { dir, stateDir, workspaceDir, store, space, artifactManager, dream };
  }

  test("evaluates all 3 gates in order: interval, sessions, locked", async () => {
    const { stateDir, dream } = await setupDream({
      minIntervalMs: 60_000,
      minSessions: 3,
      lockStaleMs: 30_000,
    });

    // Gate 2 fails initially (lastRunAt=0 bootstrap allows Gate 1, sessions=0 < 3)
    expect(dream.checkGates(1_000)).toMatchObject({
      eligible: false,
      failedGate: "sessions",
    });

    // Duplicate session IDs only count once
    dream.recordSessionTouched("sess-1");
    dream.recordSessionTouched("sess-1");
    dream.recordSessionTouched("sess-2");
    expect(dream.checkGates(1_000)).toMatchObject({
      eligible: false,
      failedGate: "sessions",
    });

    dream.recordSessionTouched("sess-3");

    // Gate 3 fails when lock file is held by a live PID within lockStaleMs
    const lockPath = join(stateDir, "autodream.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, acquiredAt: 1_000 }),
      "utf8",
    );
    expect(dream.checkGates(5_000)).toMatchObject({
      eligible: false,
      failedGate: "locked",
    });

    // Stale lock past lockStaleMs becomes eligible
    expect(dream.checkGates(40_000)).toMatchObject({
      eligible: true,
    });

    // Run consolidation at t=40_000
    const res = await dream.run({
      now: 40_000,
      recentSignals: ["Fact A", "Fact B"],
    });
    expect(res.ran).toBe(true);
    expect(res.phasesCompleted).toEqual([
      "orient",
      "gather",
      "consolidate",
      "prune_reindex",
    ]);
    expect(existsSync(lockPath)).toBe(false);

    // Now Gate 1 fails because interval (60_000) hasn't elapsed since lastRunAt=40_000
    dream.recordSessionTouched("sess-4");
    dream.recordSessionTouched("sess-5");
    dream.recordSessionTouched("sess-6");
    expect(dream.checkGates(70_000)).toMatchObject({
      eligible: false,
      failedGate: "interval",
    });

    const skippedRun = await dream.run({ now: 70_000 });
    expect(skippedRun).toMatchObject({
      ran: false,
      phasesCompleted: [],
    });

    // After interval elapses, Gate 1 passes
    expect(dream.checkGates(100_000)).toMatchObject({ eligible: true });
  });

  test("enforces 200-line and 25 KB caps during 4-phase consolidation and audits provenance", async () => {
    const { workspaceDir, space, artifactManager, dream } = await setupDream({
      minIntervalMs: 0,
      minSessions: 2,
    });

    dream.recordSessionTouched("s1");
    dream.recordSessionTouched("s2");

    // Test 200-line cap
    const manyLines = Array.from(
      { length: 260 },
      (_, i) => `- Memory item #${i + 1}`,
    );
    const resLines = await dream.run({
      now: 10_000,
      recentSignals: manyLines,
      spaceId: space.spaceId,
      actorId: "autodream-worker",
      onBehalfOfUserId: "user-owner",
    });
    expect(resLines.ran).toBe(true);
    expect(resLines.linesCount).toBeLessThanOrEqual(AUTO_DREAM_MAX_LINES);
    expect(resLines.bytesCount).toBeLessThanOrEqual(AUTO_DREAM_MAX_BYTES);

    const written = readFileSync(join(workspaceDir, "MEMORY.md"), "utf8");
    expect(written.split("\n").length).toBeLessThanOrEqual(AUTO_DREAM_MAX_LINES);
    expect(Buffer.byteLength(written, "utf8")).toBeLessThanOrEqual(
      AUTO_DREAM_MAX_BYTES,
    );

    // Audit trail persisted via SharedArtifactManager
    const audits = await artifactManager.listAuditTrail(space.spaceId);
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(audits[0]!.targetResource).toBe("MEMORY.md");

    // Test 25 KB byte cap with long lines
    dream.recordSessionTouched("s3");
    dream.recordSessionTouched("s4");
    const hugeSignals = Array.from(
      { length: 50 },
      (_, i) => `- Entry ${i}: ${"x".repeat(1000)}`,
    );
    const resBytes = await dream.run({
      now: 20_000,
      recentSignals: hugeSignals,
    });
    expect(resBytes.ran).toBe(true);
    expect(resBytes.bytesCount).toBeLessThanOrEqual(AUTO_DREAM_MAX_BYTES);
    expect(resBytes.linesCount).toBeLessThanOrEqual(AUTO_DREAM_MAX_LINES);
  });

  test("integrates with CronScheduler via noAgent preCheck without waking LLM", async () => {
    const { workspaceDir, space, dream } = await setupDream({
      minIntervalMs: 0,
      minSessions: 2,
    });

    let llmCalls = 0;
    const cron = new CronScheduler({
      onWakeup: async () => {
        llmCalls += 1;
      },
    });
    schedulers.push(cron);

    const jobConfig = dream.createCronJobConfig({
      id: "dream-nightly",
      schedule: "* * * * *",
      spaceId: space.spaceId,
    });
    expect(jobConfig.noAgent).toBe(true);
    cron.register(jobConfig);

    // Gates not met -> skipped before onTrigger or LLM
    const skipped = await cron.triggerNow("dream-nightly");
    expect(skipped.skipped).toBe(true);
    expect(skipped.reason).toBe("precheck_false");
    expect(llmCalls).toBe(0);

    // Satisfy session gate -> runs consolidation deterministically without waking LLM
    dream.recordSessionTouched("cron-s1");
    dream.recordSessionTouched("cron-s2");

    const executed = await cron.triggerNow("dream-nightly");
    expect(executed.skipped).toBe(false);
    expect(llmCalls).toBe(0);
    expect((executed.result as { ran: boolean }).ran).toBe(true);
    expect(existsSync(join(workspaceDir, "MEMORY.md"))).toBe(true);
  });

  test("supports distributed lock coordination via SqliteStore without double-running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-autodream-dist-"));
    tempDirs.push(dir);
    const stateDir = join(dir, "state");
    const workspaceDir = join(dir, "workspace");
    const store = new SqliteStore(join(dir, "dist.db"));
    stores.push(store);

    const dreamA = new AutoDreamConsolidator({
      stateDir,
      workspaceDir,
      minIntervalMs: 0,
      minSessions: 1,
      lockStaleMs: 30_000,
      distributedLock: store,
      ownerId: "replica-a",
    });
    const dreamB = new AutoDreamConsolidator({
      stateDir,
      workspaceDir,
      minIntervalMs: 0,
      minSessions: 1,
      lockStaleMs: 30_000,
      distributedLock: store,
      ownerId: "replica-b",
    });

    dreamA.recordSessionTouched("s1");
    expect(store.acquireDistributedLock("autodream", "replica-a", 30_000, 1000)).toBe(true);
    const blocked = await dreamB.run({ now: 2000 });
    expect(blocked.ran).toBe(false);
    expect(blocked.reason).toContain("distributed lock");
    store.releaseDistributedLock("autodream", "replica-a");

    const allowed = await dreamB.run({ now: 2000, recentSignals: ["Distributed fact"] });
    expect(allowed.ran).toBe(true);
  });
});

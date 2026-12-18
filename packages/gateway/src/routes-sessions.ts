import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Hono } from "hono";
import type {
  ChannelSource,
  RewindScope,
  SessionId,
} from "@harness/core";
import {
  SpaceSandboxSession,
  SpaceSandboxUnavailableError,
  buildSanitizedUserPtyEnv,
  checkSpaceSandboxCapabilities,
  classifyPath,
} from "@harness/sandbox";
import type {
  CreateSessionInput,
  PairingStatus,
  SessionRecord,
} from "@harness/storage";
import { evaluateEffectivePermissions } from "./auth-middleware";
import {
  WorktreeWorkspaceMismatchError,
  isValidPermissionDecision,
  isValidQueueMode,
  isValidRewindScope,
  type GatewayContext,
  type WorktreeHandleLike,
  type WorktreeManagerLike,
} from "./gateway-types";
import { PairingLockoutError } from "./pairing";
import { hydrateTurnsFromJsonlEntries } from "./v2-legacy-adapter";
import { getWorkspaceGitDiff, getWorkspaceGitStatus } from "./workspace-api";

function expandAttachedFilesContext(
  rawInput: string,
  workspaceDir: string | undefined,
): string {
  if (!workspaceDir) return rawInput;
  const headerMatch = rawInput.match(/^Attached files:\s*([^\n]+)\n+/i);
  if (!headerMatch) return rawInput;
  const rawTokens = headerMatch[1]!
    .split(",")
    .map((t) => t.trim().replace(/^@/, ""))
    .filter((t) => t.length > 0 && !t.includes(".."));
  if (rawTokens.length === 0) return rawInput;

  const MAX_FILE_BYTES = 16 * 1024;
  const MAX_TOTAL_BYTES = 32 * 1024;
  let totalBytes = 0;
  const blocks: string[] = [];

  for (const relPath of rawTokens) {
    if (totalBytes >= MAX_TOTAL_BYTES) break;
    if (/(^|\/)(\.env(\.|$)|\.git\/|id_rsa|id_ed25519|\.(pem|key|p12)$)/i.test(relPath)) {
      continue;
    }
    const absPath = resolve(workspaceDir, relPath);
    const check = classifyPath(absPath, workspaceDir);
    if (check.zone !== "workspace") continue;
    try {
      const st = statSync(absPath);
      if (!st.isFile() || st.size === 0) continue;
      const buf = readFileSync(absPath);
      if (buf.subarray(0, Math.min(buf.length, 512)).includes(0)) continue; // skip binary
      const remaining = Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - totalBytes);
      const sliced = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      const content = sliced.toString("utf8");
      totalBytes += sliced.length;
      const truncatedNote =
        buf.length > sliced.length
          ? `\n... [truncated ${buf.length - sliced.length} bytes]`
          : "";
      blocks.push(`<attached_file path="${relPath}">\n${content}${truncatedNote}\n</attached_file>`);
    } catch {
      // File may not exist on disk yet; leave raw reference untouched
    }
  }

  if (blocks.length === 0) return rawInput;
  return `${rawInput}\n\n${blocks.join("\n\n")}`;
}

export function registerSessionRoutes(app: Hono, ctx: GatewayContext): void {
  app.get("/api/sessions", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const limitParam = c.req.query("limit");
    const limit = limitParam ? Number.parseInt(limitParam, 10) : 50;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 50;
    const sessions = await ctx.listSessionRecords(safeLimit);
    if (auth.isServiceAdmin) {
      return c.json({ sessions });
    }
    const visible: SessionRecord[] = [];
    for (const s of sessions) {
      if (await ctx.canAccessSession(auth, s, "read")) {
        visible.push(s);
      }
    }
    return c.json({ sessions: visible });
  });

  app.post("/api/sessions", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      // Empty JSON body is allowed for creating a default session
    }

    const rawMetadata =
      body.metadata &&
      typeof body.metadata === "object" &&
      !Array.isArray(body.metadata)
        ? { ...(body.metadata as Record<string, unknown>) }
        : null;

    let effectiveWorkspaceDir =
      typeof body.workspaceDir === "string" ? body.workspaceDir : null;
    let resolvedMetadata = rawMetadata;
    const requestedId = typeof body.id === "string" ? body.id : undefined;
    const sessionId = requestedId ?? crypto.randomUUID();
    let createdWorktree: {
      manager: WorktreeManagerLike;
      handle: WorktreeHandleLike;
    } | null = null;

    const requestedSpaceId =
      typeof body.spaceId === "string" && body.spaceId.trim()
        ? body.spaceId.trim()
        : typeof rawMetadata?.spaceId === "string" && rawMetadata.spaceId.trim()
          ? rawMetadata.spaceId.trim()
          : undefined;

    if (!auth.isServiceAdmin) {
      if (requestedSpaceId) {
        if (!ctx.spaceMgr) {
          return c.json({ ok: false, error: "Forbidden" }, 403);
        }
        const memberRole = await ctx.spaceMgr.getMemberRole(
          requestedSpaceId,
          auth.actor.userId,
        );
        if (
          !memberRole ||
          !evaluateEffectivePermissions(auth.actor.agentRole ?? null, memberRole)
            .write
        ) {
          return c.json({ ok: false, error: "Forbidden" }, 403);
        }
      }
      if (ctx.cloudMode && effectiveWorkspaceDir && ctx.workspaceDir) {
        const pathCheck = classifyPath(effectiveWorkspaceDir, ctx.workspaceDir);
        if (pathCheck.zone !== "workspace") {
          return c.json(
            {
              ok: false,
              code: "PATH_DENIED",
              error:
                pathCheck.reason ??
                "Workspace directory escapes configured gateway workspace",
            },
            403,
          );
        }
      }
    }

    const environment =
      typeof body.environment === "string"
        ? body.environment
        : typeof rawMetadata?.environment === "string"
          ? rawMetadata.environment
          : undefined;

    if (environment === "worktree") {
      if (!ctx.worktreeManagerFactory) {
        return c.json(
          {
            ok: false,
            code: "WORKTREE_UNAVAILABLE",
            error: "Worktree isolation is not configured on this gateway",
          },
          400,
        );
      }
      const baseRepoDir =
        effectiveWorkspaceDir ?? ctx.workspaceDir ?? process.cwd();
      if (!existsSync(join(baseRepoDir, ".git"))) {
        return c.json(
          {
            ok: false,
            code: "WORKTREE_NOT_GIT_REPO",
            error: `Cannot create worktree: "${baseRepoDir}" is not a git repository`,
          },
          400,
        );
      }
      try {
        const manager = ctx.worktreeManagerFactory(baseRepoDir);
        const wtName =
          typeof body.title === "string" && body.title.trim().length > 0
            ? body.title.trim()
            : sessionId.slice(0, 12);
        const handle = await manager.create({ name: wtName });
        createdWorktree = { manager, handle };
        effectiveWorkspaceDir = handle.path;
        resolvedMetadata = {
          ...(rawMetadata ?? {}),
          environment: "worktree",
          worktree: true,
          worktreeId: handle.id,
          worktreePath: handle.path,
          branchName: handle.branchName,
          baseRepoDir,
        };
      } catch (err) {
        return c.json(
          {
            ok: false,
            code: "WORKTREE_CREATE_FAILED",
            error: `Failed to create worktree: ${err instanceof Error ? err.message : String(err)}`,
          },
          500,
        );
      }
    }

    let provisionedCloudSandbox: SpaceSandboxSession | null = null;
    if (environment === "cloud") {
      const spaceId = requestedSpaceId ?? sessionId;
      const repoUrl =
        typeof body.repoUrl === "string"
          ? body.repoUrl
          : typeof rawMetadata?.repoUrl === "string"
            ? rawMetadata.repoUrl
            : undefined;
      try {
        let sandbox: SpaceSandboxSession;
        if (ctx.spaceSandboxFactory) {
          sandbox = await ctx.spaceSandboxFactory({
            spaceId,
            sessionId,
            workspaceDir: effectiveWorkspaceDir,
            repoUrl,
          });
        } else {
          const caps = await checkSpaceSandboxCapabilities(
            ctx.spaceSandboxOptions ?? {},
          );
          if (!caps.available) {
            return c.json(
              {
                ok: false,
                code: "CLOUD_SANDBOX_UNAVAILABLE",
                error:
                  caps.reason ??
                  "Cloud sandbox provisioning is not configured on this gateway",
              },
              503,
            );
          }
          sandbox = await SpaceSandboxSession.provision({
            ...(ctx.spaceSandboxOptions ?? {}),
            spaceId,
            sessionId,
            workspaceDir:
              effectiveWorkspaceDir ??
              (caps.backend === "docker" ? (ctx.workspaceDir ?? "/workspace") : "."),
            ...(repoUrl ? { repoUrl } : {}),
          });
        }
        provisionedCloudSandbox = sandbox;
        ctx.cloudSessionSandboxes.set(sessionId, sandbox);
        const status = sandbox.getStatus();
        resolvedMetadata = {
          ...(rawMetadata ?? {}),
          environment: "cloud",
          spaceId,
          cloudSandboxBackend: status.backend,
          cloudSandboxReady: status.ready,
        };
      } catch (err) {
        return c.json(
          {
            ok: false,
            code: "CLOUD_SANDBOX_UNAVAILABLE",
            error: `Cloud sandbox provisioning failed: ${err instanceof Error ? err.message : String(err)}`,
          },
          503,
        );
      }
    }

    if (!auth.isServiceAdmin) {
      resolvedMetadata = {
        ...(resolvedMetadata ?? {}),
        ownerUserId: auth.actor.userId,
      };
    }

    const input: CreateSessionInput = {
      id: sessionId,
      title: typeof body.title === "string" ? body.title : null,
      channel:
        typeof body.channel === "string"
          ? (body.channel as ChannelSource)
          : "web",
      workspaceDir: effectiveWorkspaceDir,
      metadata: resolvedMetadata,
    };

    let session: SessionRecord;
    try {
      session = await ctx.createSessionRecord(input);
    } catch (err) {
      if (provisionedCloudSandbox) {
        ctx.cloudSessionSandboxes.delete(sessionId);
        await provisionedCloudSandbox.dispose().catch(() => {});
      }
      throw err;
    }

    if (createdWorktree) {
      ctx.sessionWorktrees.set(session.id, createdWorktree);
      try {
        if (ctx.storageAdapterInstance?.upsertSessionWorktree) {
          await ctx.storageAdapterInstance.upsertSessionWorktree({
            sessionId: session.id,
            worktreePath: createdWorktree.handle.path,
            branchName: createdWorktree.handle.branchName,
            baseBranch: createdWorktree.handle.baseRef,
            repoRoot: createdWorktree.handle.repoDir,
            status: "active",
          });
        } else {
          ctx.store?.upsertSessionWorktree({
            sessionId: session.id,
            worktreePath: createdWorktree.handle.path,
            branchName: createdWorktree.handle.branchName,
            baseBranch: createdWorktree.handle.baseRef,
            repoRoot: createdWorktree.handle.repoDir,
            status: "active",
          });
        }
      } catch {
        // Non-fatal if store doesn't support worktree persistence
      }
    }
    return c.json({ session }, 201);
  });

  app.get("/api/sessions/:id", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const id = c.req.param("id");
    const session = await ctx.getSessionRecord(id);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    if (!(await ctx.canAccessSession(auth, session, "read"))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    return c.json({ session });
  });

  app.delete("/api/sessions/:id", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const id = c.req.param("id");
    const existing = await ctx.getSessionRecord(id);
    if (!existing) {
      return c.json({ ok: false, deleted: false, error: "Session not found" }, 404);
    }
    if (!(await ctx.canAccessSession(auth, existing, "manage"))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    const deleted = await ctx.deleteSessionRecord(id);
    if (!deleted) {
      return c.json({ ok: false, deleted: false, error: "Session not found" }, 404);
    }
    return c.json({ ok: true, deleted: true, sessionId: id });
  });

  app.get("/api/sessions/:id/messages", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const id = c.req.param("id");
    const session = await ctx.getSessionRecord(id);
    if (!session) {
      return c.json({ ok: false, error: "Session not found", messages: [] }, 404);
    }
    if (!(await ctx.canAccessSession(auth, session, "read"))) {
      return c.json({ ok: false, error: "Forbidden", messages: [] }, 403);
    }
    const messages = await ctx.extractTranscriptMessages(id, session.headEntryId);
    return c.json({ ok: true, sessionId: id, messages });
  });

  app.get("/api/sessions/:id/turns", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const id = c.req.param("id");
    const session = await ctx.getSessionRecord(id);
    if (!session) {
      return c.json({ ok: false, error: "Session not found", turns: [] }, 404);
    }
    if (!(await ctx.canAccessSession(auth, session, "read"))) {
      return c.json({ ok: false, error: "Forbidden", turns: [] }, 403);
    }
    const before = c.req.query("before")?.trim() || undefined;
    const limitParam = c.req.query("limit");
    const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : 50;
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(200, parsedLimit)
        : 50;

    let entries: readonly {
      id: string;
      timestamp: number;
      data: Record<string, unknown>;
    }[] = [];
    if (ctx.getTreeFn && session.headEntryId) {
      try {
        const tree = await ctx.getTreeFn(id);
        entries = await tree.getBranch(session.headEntryId);
      } catch {
        entries = [];
      }
    }

    let turns = hydrateTurnsFromJsonlEntries(id, entries);
    const activeController = ctx.activeTurnControllers.get(id);
    if (activeController) {
      turns = turns.map((t) =>
        t.turnId === activeController.turnId
          ? { ...t, status: "running" as const, endedAt: undefined }
          : t,
      );
    }
    if (before) {
      const idx = turns.findIndex((t) => t.turnId === before);
      if (idx >= 0) {
        turns = turns.slice(0, idx);
      }
    }
    const hasMore = turns.length > limit;
    const page = hasMore ? turns.slice(turns.length - limit) : turns;
    return c.json({
      ok: true,
      sessionId: id,
      turns: page,
      hasMore,
    });
  });

  app.get("/api/sessions/:id/events", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const id = c.req.param("id");
    if (!auth.isServiceAdmin) {
      const session = await ctx.getSessionRecord(id);
      if (!session) {
        return c.json({ ok: false, error: "Session not found" }, 404);
      }
      if (!(await ctx.canAccessSession(auth, session, "read"))) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const rawSinceSeq = c.req.query("sinceSeq") ?? c.req.query("since") ?? "0";
    const parsedSinceSeq = Number.parseInt(rawSinceSeq, 10);
    const sinceSeq =
      Number.isFinite(parsedSinceSeq) && parsedSinceSeq >= 0
        ? parsedSinceSeq
        : 0;
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 500;
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(2000, parsedLimit)
        : 500;

    const minSeq = await ctx.getMinSessionSeq(id);
    const maxSeq = await ctx.getMaxSessionSeq(id);
    if (sinceSeq > 0 && minSeq !== null && sinceSeq < minSeq - 1) {
      return c.json(
        {
          ok: false,
          code: "REPLAY_GAP",
          error: `Requested sinceSeq=${sinceSeq} predates retained event window (minSeq=${minSeq})`,
          sessionId: id,
          minSeq,
          maxSeq,
        },
        410,
      );
    }

    const events = await ctx.listEventsSinceSeqForSession(id, sinceSeq, limit);
    return c.json({
      ok: true,
      sessionId: id,
      sinceSeq,
      minSeq,
      maxSeq,
      events,
    });
  });

  app.post("/api/sessions/:id/fork", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sourceSessionId = c.req.param("id");
    const sourceSession = await ctx.getSessionRecord(sourceSessionId);
    if (!sourceSession) {
      return c.json({ ok: false, error: "Session not found" }, 404);
    }
    if (!(await ctx.canAccessSession(auth, sourceSession, "write"))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      // Optional body
    }
    const checkpointId =
      typeof body.checkpointId === "string" && body.checkpointId.trim()
        ? body.checkpointId.trim()
        : undefined;
    const title =
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim()
        : undefined;

    if (checkpointId && ctx.checkpointMgr) {
      try {
        const forked = await ctx.checkpointMgr.forkFromCheckpoint(
          sourceSessionId,
          checkpointId,
          title,
        );
        let session = await ctx.getSessionRecord(forked.newSessionId);
        if (session && (!auth.isServiceAdmin || sourceSession.metadata)) {
          const nextMetadata = {
            ...(sourceSession.metadata ?? {}),
            ...(session.metadata ?? {}),
            ...(!auth.isServiceAdmin ? { ownerUserId: auth.actor.userId } : {}),
          };
          if (ctx.store) {
            ctx.store.updateSession(forked.newSessionId, {
              metadata: nextMetadata,
            });
          } else if (ctx.storageAdapterInstance) {
            await ctx.storageAdapterInstance.updateSession(forked.newSessionId, {
              metadata: nextMetadata,
            });
          }
          session = await ctx.getSessionRecord(forked.newSessionId);
        }
        return c.json({ ok: true, session, ...forked }, 201);
      } catch (err) {
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          404,
        );
      }
    }

    const targetEntryId =
      typeof body.entryId === "string" && body.entryId.trim()
        ? body.entryId.trim()
        : sourceSession.headEntryId;
    const newSessionId = crypto.randomUUID();
    let newHeadEntryId: string | null = targetEntryId;
    let forkedEntriesCount = 0;

    if (ctx.getTreeFn && targetEntryId) {
      try {
        const sourceTree = await ctx.getTreeFn(sourceSessionId);
        const targetTree = await ctx.getTreeFn(newSessionId);
        const branch = await sourceTree.getBranch(targetEntryId);
        const sameTree = sourceTree === targetTree;
        let prevId: string | null = null;
        for (const entry of branch) {
          const cloned = await targetTree.appendEntry(
            prevId,
            structuredClone(entry.data),
            sameTree
              ? { timestamp: entry.timestamp }
              : { id: entry.id, timestamp: entry.timestamp },
          );
          prevId = cloned.id;
        }
        newHeadEntryId = prevId;
        forkedEntriesCount = branch.length;
      } catch {
        // Best-effort tree clone
      }
    }

    const session = await ctx.createSessionRecord({
      id: newSessionId,
      title:
        title ??
        (sourceSession.title
          ? `${sourceSession.title} (fork)`
          : `Fork of ${sourceSessionId.slice(0, 8)}`),
      channel: sourceSession.channel,
      workspaceDir: sourceSession.workspaceDir,
      headEntryId: newHeadEntryId,
      metadata: {
        ...(sourceSession.metadata ?? {}),
        forkedFromSessionId: sourceSessionId,
        ...(targetEntryId ? { forkedFromEntryId: targetEntryId } : {}),
        ...(!auth.isServiceAdmin ? { ownerUserId: auth.actor.userId } : {}),
      },
    });
    return c.json(
      {
        ok: true,
        session,
        newSessionId: session.id,
        headEntryId: newHeadEntryId,
        forkedEntriesCount,
      },
      201,
    );
  });

  app.post("/api/sessions/:id/exec-user", async (c) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"), {
      requireInCloudMode: true,
    });
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    if (ctx.cloudMode) {
      return c.json(
        {
          ok: false,
          code: "EXEC_USER_DISABLED_IN_CLOUD",
          error: "Host shell execution (/exec-user) is disabled in cloud mode",
        },
        403,
      );
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.param("id");
    const session = await ctx.getSessionRecord(sessionId);
    if (!auth.isServiceAdmin) {
      if (!session || !(await ctx.canAccessSession(auth, session, "write"))) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const activeWorkspace =
      session?.workspaceDir ?? ctx.workspaceDir ?? process.cwd();
    const guardRoot = ctx.workspaceDir ?? activeWorkspace;
    const pathCheck = classifyPath(activeWorkspace, guardRoot);
    if (
      pathCheck.zone === "protected" ||
      (ctx.workspaceDir && pathCheck.zone === "outside_workspace")
    ) {
      return c.json(
        {
          ok: false,
          code: "PATH_DENIED",
          error: pathCheck.reason ?? "Workspace path denied by PathGuard",
        },
        403,
      );
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const command = typeof body.command === "string" ? body.command.trim() : "";
    if (!command) {
      return c.json(
        { ok: false, error: "Field 'command' must be a non-empty string" },
        400,
      );
    }
    const rawTimeout =
      typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs)
        ? body.timeoutMs
        : 30_000;
    const timeoutMs = Math.max(500, Math.min(120_000, Math.floor(rawTimeout)));
    const startedAt = Date.now();
    if (session?.metadata?.environment === "cloud") {
      const cloudSandbox = ctx.cloudSessionSandboxes.get(sessionId);
      if (!cloudSandbox) {
        return c.json(
          {
            ok: false,
            code: "CLOUD_SANDBOX_UNAVAILABLE",
            error: `Cloud sandbox session "${sessionId}" is not active`,
          },
          503,
        );
      }
      const res = await cloudSandbox.exec(command, { timeoutMs });
      return c.json({
        ok: res.exitCode === 0,
        sessionId,
        command,
        cwd: cloudSandbox.workspaceDir,
        exitCode: res.exitCode,
        timedOut: Boolean(res.timedOut),
        stdout: res.stdout,
        stderr: res.stderr,
        durationMs: Date.now() - startedAt,
      });
    }
    if (ctx.sandboxBackendInstance) {
      let sandboxAvailable = false;
      try {
        sandboxAvailable = await ctx.sandboxBackendInstance.isAvailable();
      } catch {
        sandboxAvailable = false;
      }
      if (sandboxAvailable) {
        try {
          const res = await ctx.sandboxBackendInstance.exec(command, {
            cwd: activeWorkspace,
            timeoutMs,
          });
          const durationMs = Date.now() - startedAt;
          return c.json({
            ok: !res.timedOut && res.exitCode === 0,
            sessionId,
            command,
            cwd: activeWorkspace,
            exitCode: res.exitCode,
            timedOut: res.timedOut,
            stdout: res.stdout,
            stderr: res.stderr,
            durationMs,
            sandboxed: true,
          });
        } catch (err) {
          return c.json(
            {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            },
            500,
          );
        }
      }
    }
    const shell =
      process.platform === "win32"
        ? ["powershell.exe", "-NoProfile", "-Command", command]
        : ["/bin/sh", "-c", command];
    try {
      const proc = Bun.spawn(shell, {
        cwd: activeWorkspace,
        env: buildSanitizedUserPtyEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // Ignore
        }
      }, timeoutMs);
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      return c.json({
        ok: !timedOut && exitCode === 0,
        sessionId,
        command,
        cwd: activeWorkspace,
        exitCode: timedOut ? 124 : exitCode,
        timedOut,
        stdout,
        stderr,
        durationMs,
      });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        500,
      );
    }
  });

  app.post("/api/sessions/:id/cancel", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.param("id");
    if (!(await ctx.canAccessSessionId(auth, sessionId, "write", false))) {
      if (!auth.isServiceAdmin) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    let reason: string | undefined;
    try {
      const body = (await c.req.json()) as Record<string, unknown>;
      if (typeof body.reason === "string" && body.reason.trim()) {
        reason = body.reason.trim();
      }
    } catch {
      // Empty JSON body allowed
    }
    const cancelled = ctx.cancelSessionTurn(sessionId, reason);
    return c.json({ ok: true, sessionId, cancelled });
  });

  app.post("/api/sessions/:id/compact", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.param("id");
    if (!auth.isServiceAdmin) {
      if (!(await ctx.canAccessSessionId(auth, sessionId, "write", false))) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    if (typeof ctx.agentEngine?.compactNow !== "function") {
      return c.json(
        { ok: false, error: "AgentEngine compaction is not configured" },
        501,
      );
    }
    try {
      const result = await ctx.agentEngine.compactNow(sessionId);
      return c.json({
        ok: true,
        sessionId,
        compacted: result.compacted,
        tier: result.tier,
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
      });
    } catch (err) {
      if (err instanceof WorktreeWorkspaceMismatchError) {
        return c.json(
          {
            ok: false,
            code: err.code,
            error: err.message,
            boundWorkspaceDir: err.boundWorkspaceDir,
            requestedWorkspaceDir: err.requestedWorkspaceDir,
          },
          409,
        );
      }
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        500,
      );
    }
  });

  app.get("/api/sessions/:id/worktree/diff", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.param("id");
    const session = await ctx.getSessionRecord(sessionId);
    if (!session) {
      return c.json({ ok: false, error: "Session not found" }, 404);
    }
    if (!(await ctx.canAccessSession(auth, session, "read"))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    const resolved = ctx.resolveSessionWorktree(session);
    if (!resolved) {
      return c.json(
        { ok: false, error: "Session is not backed by an active worktree" },
        404,
      );
    }
    try {
      const [status, diff] = await Promise.all([
        getWorkspaceGitStatus(resolved.handle.path),
        getWorkspaceGitDiff(resolved.handle.path),
      ]);
      return c.json({
        ok: true,
        sessionId,
        branchName: resolved.handle.branchName,
        worktreePath: resolved.handle.path,
        baseRepoDir: resolved.handle.repoDir,
        status,
        ...diff,
      });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/api/sessions/:id/worktree/merge", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.param("id");
    const session = await ctx.getSessionRecord(sessionId);
    if (!session) {
      return c.json({ ok: false, error: "Session not found" }, 404);
    }
    if (!(await ctx.canAccessSession(auth, session, "write"))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    const resolved = ctx.resolveSessionWorktree(session);
    if (!resolved) {
      return c.json(
        { ok: false, error: "Session is not backed by an active worktree" },
        404,
      );
    }
    let mergeMessage: string | undefined;
    try {
      const body = (await c.req.json()) as Record<string, unknown>;
      if (typeof body.mergeMessage === "string" && body.mergeMessage.trim()) {
        mergeMessage = body.mergeMessage.trim();
      }
    } catch {
      // Optional body
    }
    try {
      const result = await resolved.manager.merge(resolved.handle, {
        autoCommit: true,
        mergeMessage,
      });
      return c.json(result, result.ok ? 200 : 409);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.delete("/api/sessions/:id/worktree", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.param("id");
    const session = await ctx.getSessionRecord(sessionId);
    if (!session) {
      return c.json({ ok: false, error: "Session not found" }, 404);
    }
    if (!(await ctx.canAccessSession(auth, session, "manage"))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    const resolved = ctx.resolveSessionWorktree(session);
    if (!resolved) {
      await ctx.clearSessionWorktreeRecord(sessionId);
      return c.json({ ok: true, removed: false });
    }
    try {
      await resolved.manager.remove(resolved.handle, {
        force: true,
        deleteBranch: true,
      });
      ctx.sessionWorktrees.delete(sessionId);
      await ctx.clearSessionWorktreeRecord(sessionId);
      return c.json({ ok: true, removed: true });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/api/sessions/:id/turns", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.param("id");
    if (!(await ctx.canAccessSessionId(auth, sessionId, "write", true))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const input = typeof body.input === "string" ? body.input : "";
    if (!input.trim()) {
      return c.json(
        { ok: false, error: "Field 'input' must be a non-empty string" },
        400,
      );
    }

    const mode = isValidQueueMode(body.mode) ? body.mode : "followUp";
    const channel: ChannelSource =
      typeof body.channel === "string"
        ? (body.channel as ChannelSource)
        : "web";
    const permissionCeiling = isValidPermissionDecision(body.permissionCeiling)
      ? body.permissionCeiling
      : undefined;
    const autoCheckpoints =
      typeof body.autoCheckpoints === "boolean"
        ? body.autoCheckpoints
        : undefined;

    const requestedWorkspaceDir =
      typeof body.workspaceDir === "string" ? body.workspaceDir : undefined;
    if (
      !auth.isServiceAdmin &&
      ctx.cloudMode &&
      requestedWorkspaceDir &&
      ctx.workspaceDir
    ) {
      const pathCheck = classifyPath(requestedWorkspaceDir, ctx.workspaceDir);
      if (pathCheck.zone !== "workspace") {
        return c.json(
          {
            ok: false,
            code: "PATH_DENIED",
            error:
              pathCheck.reason ??
              "Workspace directory escapes configured gateway workspace",
          },
          403,
        );
      }
    }

    if (!auth.isServiceAdmin) {
      await ctx.ensureSessionRecord(sessionId, channel, requestedWorkspaceDir, {
        ownerUserId: auth.actor.userId,
      });
    }

    const effectiveWorkspaceForAttachments =
      requestedWorkspaceDir ?? ctx.workspaceDir;
    const groundedInput = expandAttachedFilesContext(
      input,
      effectiveWorkspaceForAttachments,
    );

    try {
      const result = await ctx.dispatchTurn({
        sessionId,
        input: groundedInput,
        channel,
        mode,
        turnId: typeof body.turnId === "string" ? body.turnId : undefined,
        workspaceDir: requestedWorkspaceDir,
        permissionCeiling,
        ...(autoCheckpoints !== undefined ? { autoCheckpoints } : {}),
      });
      return c.json({ ok: true, sessionId, result });
    } catch (err) {
      if (err instanceof SpaceSandboxUnavailableError) {
        return c.json(
          {
            ok: false,
            code: "CLOUD_SANDBOX_UNAVAILABLE",
            error: err.message,
          },
          503,
        );
      }
      if (err instanceof WorktreeWorkspaceMismatchError) {
        return c.json(
          {
            ok: false,
            code: err.code,
            error: err.message,
            boundWorkspaceDir: err.boundWorkspaceDir,
            requestedWorkspaceDir: err.requestedWorkspaceDir,
          },
          409,
        );
      }
      const errObj = err as {
        statusCode?: unknown;
        responseBody?: unknown;
        message?: unknown;
      };
      const rawMsg =
        err instanceof Error ? err.message : String(err);
      const isAborted =
        (err instanceof Error && err.name === "AbortError") ||
        /\b(abort(?:ed)?|cancel(?:led|ed)?|interrupted|user stopped)\b/i.test(rawMsg);
      if (isAborted) {
        return c.json({
          ok: true,
          sessionId,
          cancelled: true,
          reason: rawMsg,
        });
      }
      const responseBody =
        typeof errObj?.responseBody === "string" ? errObj.responseBody : "";
      const isRateLimited =
        errObj?.statusCode === 429 ||
        /429|RESOURCE_EXHAUSTED|quota exceeded|rate.?limit/i.test(
          `${rawMsg} ${responseBody}`,
        );
      if (isRateLimited) {
        const retryMatch =
          `${rawMsg} ${responseBody}`.match(/retryDelay["']?\s*[:=]\s*["']?(\d+)s/i) ??
          `${rawMsg} ${responseBody}`.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
        const retryAfterMs = retryMatch
          ? Math.round(Number(retryMatch[1]) * 1000)
          : undefined;
        return c.json(
          {
            ok: false,
            code: "RATE_LIMITED",
            error: rawMsg,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          },
          429,
        );
      }
      return c.json(
        {
          ok: false,
          error: rawMsg,
        },
        500,
      );
    }
  });

  app.get("/api/sessions/:id/checkpoints", async (c) => {
    if (!ctx.checkpointMgr) {
      return c.json(
        { ok: false, error: "CheckpointManager is not configured" },
        501,
      );
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.param("id");
    if (!auth.isServiceAdmin) {
      if (!(await ctx.canAccessSessionId(auth, sessionId, "read", false))) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const checkpoints = await ctx.checkpointMgr.listCheckpoints(sessionId);
    return c.json({ ok: true, sessionId, checkpoints });
  });

  app.post("/api/sessions/:id/rewind", async (c) => {
    if (!ctx.checkpointMgr) {
      return c.json(
        { ok: false, error: "CheckpointManager is not configured" },
        501,
      );
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.param("id");
    if (!auth.isServiceAdmin) {
      if (!(await ctx.canAccessSessionId(auth, sessionId, "write", false))) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const checkpointId =
      typeof body.checkpointId === "string"
        ? body.checkpointId
        : typeof body.targetCheckpointId === "string"
          ? body.targetCheckpointId
          : "";
    if (!checkpointId) {
      return c.json(
        { ok: false, error: "Field 'checkpointId' is required" },
        400,
      );
    }
    const scope: RewindScope = isValidRewindScope(body.scope)
      ? body.scope
      : "both";
    const result = await ctx.checkpointMgr.rewind(sessionId, checkpointId, scope);
    return c.json({ ok: result.ok, result }, result.ok ? 200 : 404);
  });

  app.post("/api/sessions/:id/redo", async (c) => {
    if (!ctx.checkpointMgr) {
      return c.json(
        { ok: false, error: "CheckpointManager is not configured" },
        501,
      );
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.param("id");
    if (!auth.isServiceAdmin) {
      if (!(await ctx.canAccessSessionId(auth, sessionId, "write", false))) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    let scope: RewindScope = "both";
    try {
      const body = (await c.req.json()) as Record<string, unknown>;
      if (isValidRewindScope(body.scope)) {
        scope = body.scope;
      }
    } catch {
      // Empty JSON body allowed
    }
    const result = await ctx.checkpointMgr.redoRewind(sessionId, scope);
    return c.json({ ok: result.ok, result }, result.ok ? 200 : 409);
  });

  app.get("/api/permissions", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const pending: Array<{
      requestId: string;
      sessionId: SessionId;
      turnId: string;
      toolName: string | null;
      args: Record<string, unknown>;
    }> = [];
    for (const p of ctx.pendingPermissions.values()) {
      if (
        !auth.isServiceAdmin &&
        !(await ctx.canAccessSessionId(auth, p.sessionId, "approve", false))
      ) {
        continue;
      }
      pending.push({
        requestId: p.requestId,
        sessionId: p.sessionId,
        turnId: p.turnId,
        toolName: p.toolName ?? null,
        args: p.args ?? {},
      });
    }
    return c.json({ ok: true, pending });
  });

  app.post("/api/permissions/:requestId", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const requestId = c.req.param("requestId");
    const pending = ctx.pendingPermissions.get(requestId);
    if (!pending) {
      return c.json({ ok: false, requestId, resolved: false }, 404);
    }
    if (
      !auth.isServiceAdmin &&
      !(await ctx.canAccessSessionId(auth, pending.sessionId, "approve", false))
    ) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const decision = body.decision;
    if (!isValidPermissionDecision(decision)) {
      return c.json(
        {
          ok: false,
          error: "Field 'decision' must be one of: allow, ask, deny",
        },
        400,
      );
    }
    const rawScope = typeof body.scope === "string" ? body.scope : undefined;
    const scope =
      rawScope === "allow_once" ||
      rawScope === "allow_session" ||
      rawScope === "allow_tool_prefix" ||
      rawScope === "allow_prefix" ||
      rawScope === "allow_workspace" ||
      rawScope === "always_deny"
        ? rawScope
        : undefined;
    const rulePattern =
      typeof body.rulePattern === "string" ? body.rulePattern : undefined;

    const resolved = ctx.resolvePermission(requestId, decision, {
      scope,
      rulePattern,
    });
    return c.json(
      { ok: resolved, requestId, decision, resolved },
      resolved ? 200 : 404,
    );
  });

  app.get("/api/pairing", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    if (!auth.isServiceAdmin) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    const statusParam = c.req.query("status");
    const status =
      statusParam === "pending" ||
      statusParam === "approved" ||
      statusParam === "rejected" ||
      statusParam === "expired"
        ? (statusParam as PairingStatus)
        : undefined;
    return c.json({ pairings: await ctx.pairing.listPairingsAsync(status) });
  });

  app.post("/api/pairing/approve", async (c) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    if (!auth.isServiceAdmin) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const code = typeof body.code === "string" ? body.code : "";
    const attemptKey = ctx.resolveRateLimitKey(c.req.raw.headers, c.req.raw);
    try {
      const approved = await ctx.pairing.approveCodeAsync(code, attemptKey);
      if (!approved) {
        return c.json(
          { ok: false, error: "Invalid or expired pairing code" },
          404,
        );
      }
      return c.json({ ok: true, pairing: approved });
    } catch (err) {
      if (err instanceof PairingLockoutError) {
        return c.json(
          {
            ok: false,
            code: err.code,
            error: err.message,
            retryAfterSeconds: err.retryAfterSeconds,
          },
          429,
          { "Retry-After": String(err.retryAfterSeconds) },
        );
      }
      throw err;
    }
  });

  app.post("/api/pairing/revoke", async (c) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    if (!auth.isServiceAdmin) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const channel =
      typeof body.channel === "string" ? (body.channel as ChannelSource) : "";
    const peerId = typeof body.peerId === "string" ? body.peerId : "";
    if (!channel || !peerId) {
      return c.json(
        { ok: false, error: "Both 'channel' and 'peerId' are required" },
        400,
      );
    }
    const revoked = await ctx.pairing.revokePeerAsync(channel, peerId);
    return c.json({ ok: revoked });
  });
}

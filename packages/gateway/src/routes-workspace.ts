import { lookup } from "node:dns/promises";
import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Hono } from "hono";
import {
  discoverSlashCommands,
  type DiffHunk,
  type TaskKind,
  type TaskRecord,
  type TaskStatus,
} from "@harness/core";
import {
  MarketplaceNameSchema,
  MarketplaceSourceSchema,
  PluginScopeSchema,
  isBlockedOfficialName,
  isPluginBlockedByPolicy,
  isSourceAllowedByPolicy,
  validateOfficialNameSource,
  type MarketplaceSource,
  type McpServerConfig,
  type PluginScope,
} from "@harness/extensibility";
import {
  checkSpaceSandboxCapabilities,
  isBlockedIpOrHost,
} from "@harness/sandbox";
import type { CronJobDefinition } from "./cron";
import {
  applyDiffHunkResolutions,
  isRegistryPolicyOrSecurityError,
  isValidApprovalMode,
  sanitizeAgentForApi,
  type GatewayContext,
} from "./gateway-types";
import {
  WorkspaceAccessError,
  detectMonacoLanguage,
  getWorkspaceGitDiff,
  getWorkspaceGitStatus,
  listWorkspaceTree,
  readWorkspaceFile,
  searchWorkspace,
  writeWorkspaceFile,
  type WorkspaceTreeNode,
} from "./workspace-api";

export function registerWorkspaceRoutes(app: Hono, ctx: GatewayContext): void {
  const canAccessWorkspaceControlSession = async (
    rawReq: Request,
    sessionId: string | undefined,
    required: "read" | "write",
  ): Promise<boolean> => {
    const auth = ctx.getRequestAuth(rawReq);
    if (auth.isServiceAdmin) {
      return true;
    }
    if (!sessionId) {
      return false;
    }
    return await ctx.canAccessSessionId(auth, sessionId, required, false);
  };

  app.get("/api/mode", async (c) => {
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    if (!(await canAccessWorkspaceControlSession(c.req.raw, sessionId, "read"))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    return c.json({
      ok: true,
      mode:
        ctx.approvalPolicyEngine?.getMode() ??
        ctx.agentEngine?.getApprovalMode?.(sessionId) ??
        "manual",
      sandboxActive: ctx.approvalPolicyEngine?.isSandboxActive() ?? false,
    });
  });

  app.post("/api/mode", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    if (!isValidApprovalMode(body.mode)) {
      return c.json(
        {
          ok: false,
          error:
            "Field 'mode' must be one of: manual, agent_auto, classifier_auto, full_auto",
        },
        400,
      );
    }
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : c.req.query("sessionId")?.trim() || undefined;
    if (
      !(await canAccessWorkspaceControlSession(c.req.raw, sessionId, "write"))
    ) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    try {
      const mode = ctx.setApprovalMode(body.mode, sessionId, reason);
      return c.json({ ok: true, mode });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        400,
      );
    }
  });

  app.get("/api/model", async (c) => {
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    if (!(await canAccessWorkspaceControlSession(c.req.raw, sessionId, "read"))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    return c.json({
      ok: true,
      modelId: ctx.agentEngine?.getModelId?.(sessionId) ?? null,
      models: ctx.modelReg?.listModels() ?? [],
      effort: ctx.agentEngine?.getEffortLevel?.(sessionId) ?? "medium",
      planMode: ctx.agentEngine?.getPlanMode?.(sessionId) ?? "act",
    });
  });

  app.post("/api/model", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const modelId = typeof body.modelId === "string" ? body.modelId : "";
    if (!modelId.trim()) {
      return c.json(
        { ok: false, error: "Field 'modelId' must be a non-empty string" },
        400,
      );
    }
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : c.req.query("sessionId")?.trim() || undefined;
    if (
      !(await canAccessWorkspaceControlSession(c.req.raw, sessionId, "write"))
    ) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    try {
      const res = ctx.setModel(modelId, sessionId);
      return c.json({ ok: true, modelId: res.modelId });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        400,
      );
    }
  });

  app.get("/api/effort", async (c) => {
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    if (!(await canAccessWorkspaceControlSession(c.req.raw, sessionId, "read"))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    return c.json({
      ok: true,
      effort: ctx.agentEngine?.getEffortLevel?.(sessionId) ?? "medium",
    });
  });

  app.post("/api/effort", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const effort = body.effort;
    if (
      effort !== "low" &&
      effort !== "medium" &&
      effort !== "high" &&
      effort !== "max"
    ) {
      return c.json(
        {
          ok: false,
          error: "Field 'effort' must be one of: low, medium, high, max",
        },
        400,
      );
    }
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : c.req.query("sessionId")?.trim() || undefined;
    if (
      !(await canAccessWorkspaceControlSession(c.req.raw, sessionId, "write"))
    ) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    ctx.agentEngine?.setEffortLevel?.(effort, sessionId);
    const effective = ctx.agentEngine?.getEffortLevel?.(sessionId) ?? effort;
    return c.json({ ok: true, effort: effective });
  });

  app.get("/api/plan-mode", async (c) => {
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    if (!(await canAccessWorkspaceControlSession(c.req.raw, sessionId, "read"))) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    return c.json({
      ok: true,
      mode: ctx.agentEngine?.getPlanMode?.(sessionId) ?? "act",
    });
  });

  app.post("/api/plan-mode", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const mode = body.mode;
    if (mode !== "act" && mode !== "plan") {
      return c.json(
        { ok: false, error: "Field 'mode' must be one of: act, plan" },
        400,
      );
    }
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : c.req.query("sessionId")?.trim() || undefined;
    if (
      !(await canAccessWorkspaceControlSession(c.req.raw, sessionId, "write"))
    ) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    if (sessionId) {
      await ctx.hydrateSessionSeq(sessionId);
    }
    if (typeof ctx.agentEngine?.setPlanMode === "function") {
      ctx.agentEngine.setPlanMode(mode, sessionId);
    } else {
      ctx.eventBus.emit({
        type: "plan_mode.changed",
        sessionId: sessionId ?? "default",
        mode,
        timestamp: Date.now(),
      });
    }
    return c.json({ ok: true, mode });
  });

  app.post("/api/diff/apply-resolution", async (c) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const relPath = typeof body.path === "string" ? body.path : "";
    const before = typeof body.before === "string" ? body.before : "";
    const hunks = Array.isArray(body.hunks) ? (body.hunks as DiffHunk[]) : [];
    if (!relPath.trim()) {
      return c.json({ ok: false, error: "Field 'path' is required" }, 400);
    }
    const rawSessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : undefined;
    if (!auth.isServiceAdmin) {
      if (
        !rawSessionId ||
        !(await ctx.canAccessSessionId(auth, rawSessionId, "write", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const sessionId = rawSessionId ?? "default";
    const sessionRecord = rawSessionId
      ? await ctx.getSessionRecord(rawSessionId)
      : null;
    const cloudSandbox = rawSessionId
      ? ctx.cloudSessionSandboxes.get(rawSessionId)
      : undefined;
    if (sessionRecord?.metadata?.environment === "cloud" && !cloudSandbox) {
      return c.json(
        {
          ok: false,
          code: "CLOUD_SANDBOX_UNAVAILABLE",
          error: `Cloud sandbox session "${rawSessionId}" is not active`,
        },
        503,
      );
    }
    const activeRoot =
      sessionRecord?.workspaceDir ?? ctx.workspaceDir ?? process.cwd();
    try {
      const resolvedContent = applyDiffHunkResolutions(before, hunks);
      let saved: {
        path: string;
        size: number;
        mtimeMs?: number;
        language?: string;
      };
      if (cloudSandbox) {
        await cloudSandbox.writeFile(relPath, resolvedContent);
        saved = {
          path: relPath,
          size: Buffer.byteLength(resolvedContent, "utf8"),
          language: detectMonacoLanguage(relPath),
        };
      } else {
        saved = await writeWorkspaceFile(activeRoot, relPath, resolvedContent);
      }
      if (
        typeof body.hunkId === "string" &&
        (body.resolution === "accepted" || body.resolution === "rejected")
      ) {
        ctx.eventBus.emit({
          type: "diff.hunk_resolved",
          sessionId,
          path: relPath,
          hunkId: body.hunkId,
          resolution: body.resolution,
          comment: typeof body.comment === "string" ? body.comment : undefined,
          timestamp: Date.now(),
        });
      }
      return c.json({ ok: true, content: resolvedContent, file: saved });
    } catch (err) {
      if (err instanceof WorkspaceAccessError) {
        return c.json(
          { ok: false, error: err.message },
          err.status as 400 | 403 | 404,
        );
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  const handleCatalog = async (c: {
    req: { query: (name: string) => string | undefined };
    json: (data: unknown, status?: 200 | 501) => Response;
  }) => {
    if (!ctx.marketplaceMgr) {
      return c.json(
        { ok: false, error: "MarketplaceManager is not configured" },
        501,
      );
    }
    const q = c.req.query("q")?.trim() || undefined;
    const category = c.req.query("category")?.trim() || undefined;
    const marketplace = c.req.query("marketplace")?.trim() || undefined;
    const tag = c.req.query("tag")?.trim() || undefined;

    const results = await ctx.marketplaceMgr.searchCatalog(q, {
      category,
      marketplace,
      tag,
    });
    return c.json({ ok: true, query: q ?? null, results });
  };

  const handleListRegistries = async (c: {
    json: (data: unknown, status?: 200 | 501) => Response;
  }) => {
    const marketplaces = ctx.marketplaceMgr
      ? await ctx.marketplaceMgr.listMarketplaces()
      : [];
    const customRegistries = ctx.storageAdapterInstance?.listCustomRegistries
      ? await ctx.storageAdapterInstance.listCustomRegistries()
      : ctx.store
        ? ctx.store.listCustomRegistries()
        : [];
    return c.json({ ok: true, marketplaces, customRegistries });
  };

  const handleAddRegistry = async (c: {
    req: {
      raw: Request;
      header: (name: string) => string | undefined;
      json: () => Promise<unknown>;
    };
    json: (data: unknown, status?: 200 | 400 | 403 | 501) => Response;
  }) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    if (ctx.cloudMode && !auth.isServiceAdmin) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    if (!ctx.marketplaceMgr) {
      return c.json(
        { ok: false, error: "MarketplaceManager is not configured" },
        501,
      );
    }

    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json(
          { ok: false, error: "Request body must be a JSON object" },
          400,
        );
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const rawName = typeof body.name === "string" ? body.name : "";
    if (!rawName.trim()) {
      return c.json(
        { ok: false, error: "Field 'name' must be a non-empty string" },
        400,
      );
    }

    const blockedName = isBlockedOfficialName(rawName);
    if (blockedName.blocked) {
      return c.json(
        {
          ok: false,
          error:
            blockedName.reason ??
            `Marketplace name '${rawName}' is blocked by anti-impersonation policy`,
        },
        403,
      );
    }

    const parsedName = MarketplaceNameSchema.safeParse(rawName);
    if (!parsedName.success) {
      return c.json(
        {
          ok: false,
          error: parsedName.error.issues[0]?.message ?? "Invalid marketplace name",
        },
        400,
      );
    }

    const parsedSource = MarketplaceSourceSchema.safeParse(body.source);
    if (!parsedSource.success) {
      return c.json(
        {
          ok: false,
          error:
            parsedSource.error.issues[0]?.message ?? "Invalid marketplace source",
        },
        400,
      );
    }

    let scope: PluginScope = "user";
    if (body.scope !== undefined) {
      const parsedScope = PluginScopeSchema.safeParse(body.scope);
      if (!parsedScope.success) {
        return c.json(
          {
            ok: false,
            error: "Field 'scope' must be one of: user, project, local, managed",
          },
          400,
        );
      }
      scope = parsedScope.data;
    }

    const addedBy =
      typeof body.addedBy === "string" && body.addedBy.trim().length > 0
        ? body.addedBy.trim()
        : null;

    const policy = ctx.marketplaceMgr.getPolicy();
    const policyCheck = isSourceAllowedByPolicy(
      parsedName.data,
      parsedSource.data,
      policy,
    );
    if (!policyCheck.allowed) {
      return c.json(
        {
          ok: false,
          error:
            policyCheck.reason ??
            `Marketplace '${parsedName.data}' is blocked by organization policy`,
        },
        403,
      );
    }

    const originCheck = validateOfficialNameSource(
      parsedName.data,
      parsedSource.data,
      ctx.marketplaceMgr.getTrustedOfficialOrigins?.(),
    );
    if (!originCheck.valid) {
      return c.json(
        {
          ok: false,
          error:
            originCheck.reason ??
            `Official marketplace '${parsedName.data}' origin failed verification`,
        },
        403,
      );
    }

    try {
      const report = await ctx.marketplaceMgr.addMarketplace(
        parsedName.data,
        parsedSource.data as MarketplaceSource,
        scope,
      );
      if (ctx.storageAdapterInstance?.upsertCustomRegistry) {
        await ctx.storageAdapterInstance.upsertCustomRegistry({
          name: parsedName.data,
          source: parsedSource.data as Record<string, unknown>,
          scope,
          addedBy,
        });
      } else if (ctx.store) {
        ctx.store.upsertCustomRegistry({
          name: parsedName.data,
          source: parsedSource.data as Record<string, unknown>,
          scope,
          addedBy,
        });
      }
      ctx.eventBus.emit({
        type: "registry.updated",
        sessionId: "global",
        action: "registry_added",
        targetId: parsedName.data,
        timestamp: Date.now(),
      });
      return c.json({
        ok: true,
        name: parsedName.data,
        source: parsedSource.data,
        scope,
        report,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json(
        { ok: false, error: message },
        isRegistryPolicyOrSecurityError(err) ? 403 : 400,
      );
    }
  };

  const handleInstallPlugin = async (c: {
    req: {
      raw: Request;
      header: (name: string) => string | undefined;
      json: () => Promise<unknown>;
    };
    json: (data: unknown, status?: 200 | 400 | 403 | 501) => Response;
  }) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    if (ctx.cloudMode && !auth.isServiceAdmin) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    if (!ctx.marketplaceMgr) {
      return c.json(
        { ok: false, error: "MarketplaceManager is not configured" },
        501,
      );
    }

    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json(
          { ok: false, error: "Request body must be a JSON object" },
          400,
        );
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const id =
      typeof body.id === "string"
        ? body.id
        : typeof body.pluginId === "string"
          ? body.pluginId
          : "";
    if (!id.trim()) {
      return c.json(
        { ok: false, error: "Field 'id' must be a non-empty string" },
        400,
      );
    }

    let scope: PluginScope | undefined;
    if (body.scope !== undefined) {
      const parsedScope = PluginScopeSchema.safeParse(body.scope);
      if (!parsedScope.success) {
        return c.json(
          {
            ok: false,
            error: "Field 'scope' must be one of: user, project, local, managed",
          },
          400,
        );
      }
      scope = parsedScope.data;
    }

    const projectPath =
      typeof body.projectPath === "string" ? body.projectPath : undefined;
    const rawConfig = body.userConfig ?? body.userConfigValues;
    const userConfigValues =
      rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig)
        ? (rawConfig as Record<string, string | number | boolean>)
        : undefined;

    if (isPluginBlockedByPolicy(id, ctx.marketplaceMgr.getPolicy())) {
      return c.json(
        {
          ok: false,
          error: `Plugin '${id}' is blocked by organization policy (enabledPlugins)`,
        },
        403,
      );
    }

    try {
      const report = await ctx.marketplaceMgr.installPlugin(id, {
        scope,
        projectPath,
        userConfigValues,
        tokenVault: ctx.tokenVaultInstance,
      });
      await ctx.refreshAgentRegistry(projectPath);
      ctx.eventBus.emit({
        type: "registry.updated",
        sessionId: "global",
        action: "install",
        targetId: id,
        timestamp: Date.now(),
      });
      return c.json({
        ok: true,
        id,
        scope: scope ?? "user",
        report,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json(
        { ok: false, error: message },
        isRegistryPolicyOrSecurityError(err) ? 403 : 400,
      );
    }
  };

  const handleRemovePlugin = async (c: {
    req: {
      raw: Request;
      header: (name: string) => string | undefined;
      json: () => Promise<unknown>;
    };
    json: (data: unknown, status?: 200 | 400 | 403 | 501) => Response;
  }) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    if (ctx.cloudMode && !auth.isServiceAdmin) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    if (!ctx.marketplaceMgr) {
      return c.json(
        { ok: false, error: "MarketplaceManager is not configured" },
        501,
      );
    }

    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json(
          { ok: false, error: "Request body must be a JSON object" },
          400,
        );
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const id =
      typeof body.id === "string"
        ? body.id
        : typeof body.pluginId === "string"
          ? body.pluginId
          : "";
    if (!id.trim()) {
      return c.json(
        { ok: false, error: "Field 'id' must be a non-empty string" },
        400,
      );
    }

    let scope: PluginScope | undefined;
    if (body.scope !== undefined) {
      const parsedScope = PluginScopeSchema.safeParse(body.scope);
      if (!parsedScope.success) {
        return c.json(
          {
            ok: false,
            error: "Field 'scope' must be one of: user, project, local, managed",
          },
          400,
        );
      }
      scope = parsedScope.data;
    }

    const projectPath =
      typeof body.projectPath === "string" ? body.projectPath : undefined;

    try {
      const report = await ctx.marketplaceMgr.removePlugin(id, {
        scope,
        projectPath,
      });
      if (ctx.agentReg) {
        ctx.agentReg.unregisterPlugin(id);
        await ctx.refreshAgentRegistry(projectPath);
      }
      ctx.eventBus.emit({
        type: "registry.updated",
        sessionId: "global",
        action: "remove",
        targetId: id,
        timestamp: Date.now(),
      });
      return c.json({
        ok: true,
        id,
        scope: scope ?? "user",
        report,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json(
        { ok: false, error: message },
        isRegistryPolicyOrSecurityError(err) ? 403 : 400,
      );
    }
  };

  app.get("/api/marketplace/catalog", handleCatalog);
  app.get("/api/registries/catalog", handleCatalog);
  app.get("/api/marketplace/registries", handleListRegistries);
  app.get("/api/registries", handleListRegistries);
  app.post("/api/marketplace/registries", handleAddRegistry);
  app.post("/api/registries", handleAddRegistry);
  app.post("/api/marketplace/install", handleInstallPlugin);
  app.post("/api/registries/install", handleInstallPlugin);
  app.post("/api/marketplace/remove", handleRemovePlugin);
  app.post("/api/registries/remove", handleRemovePlugin);

  app.get("/api/agents", (c) => {
    const agents = ctx.agentReg
      ? ctx.agentReg.list().map(sanitizeAgentForApi)
      : [];
    return c.json({ ok: true, agents });
  });

  app.get("/api/workspace", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    if (ctx.cloudMode && !auth.isServiceAdmin) {
      return c.json({
        ok: true,
        workspaceDir: null,
        git: { isGitRepo: false, branch: null, ahead: 0, behind: 0, files: [] },
      });
    }
    const activeRoot = ctx.workspaceDir ?? process.cwd();
    try {
      const git = await getWorkspaceGitStatus(activeRoot);
      return c.json({ ok: true, workspaceDir: activeRoot, git });
    } catch (err) {
      return c.json({
        ok: true,
        workspaceDir: activeRoot,
        git: { isGitRepo: false, branch: null, ahead: 0, behind: 0, files: [] },
        warning: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post("/api/workspace", async (c) => {
    if (ctx.cloudMode) {
      return c.json(
        {
          ok: false,
          code: "WORKSPACE_MUTATION_DISABLED_IN_CLOUD",
          error: "Global workspace directory mutation is disabled in cloud mode",
        },
        403,
      );
    }
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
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
    const nextDir =
      typeof body.workspaceDir === "string" ? body.workspaceDir.trim() : "";
    if (!nextDir || !existsSync(nextDir)) {
      return c.json(
        { ok: false, error: "Workspace directory does not exist" },
        400,
      );
    }
    try {
      if (!statSync(nextDir).isDirectory()) {
        return c.json(
          { ok: false, error: "Workspace path must be a directory" },
          400,
        );
      }
    } catch {
      return c.json(
        { ok: false, error: "Unable to inspect workspace directory" },
        400,
      );
    }
    ctx.workspaceDir = nextDir;
    const git = await getWorkspaceGitStatus(nextDir);
    return c.json({ ok: true, workspaceDir: nextDir, git });
  });

  app.get("/api/fs/tree", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.query("sessionId")?.trim();
    if (!auth.isServiceAdmin) {
      if (
        !sessionId ||
        !(await ctx.canAccessSessionId(auth, sessionId, "read", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const sessionRecord = sessionId ? await ctx.getSessionRecord(sessionId) : null;
    const cloudSandbox = sessionId
      ? ctx.cloudSessionSandboxes.get(sessionId)
      : undefined;
    if (sessionRecord?.metadata?.environment === "cloud" && !cloudSandbox) {
      return c.json(
        {
          ok: false,
          code: "CLOUD_SANDBOX_UNAVAILABLE",
          error: `Cloud sandbox session "${sessionId}" is not active`,
        },
        503,
      );
    }
    const relPath = c.req.query("path") ?? ".";
    const rawDepth = Number.parseInt(c.req.query("depth") ?? "3", 10);
    const depth = Number.isFinite(rawDepth)
      ? Math.max(1, Math.min(10, rawDepth))
      : 3;
    if (cloudSandbox) {
      try {
        const rawTarget = relPath.trim() || ".";
        if (rawTarget.includes("..") || rawTarget.includes("\0")) {
          return c.json({ ok: false, error: "Invalid path traversal" }, 403);
        }
        const safeTarget = rawTarget.startsWith("-") ? `./${rawTarget}` : rawTarget;
        const quotedTarget = `'${safeTarget.replace(/'/g, `'\\''`)}'`;
        const cmd = `find ${quotedTarget} -maxdepth ${depth} -mindepth 1 -printf '%y\\t%P\\n' 2>/dev/null || find ${quotedTarget} -maxdepth ${depth} -mindepth 1`;
        const res = await cloudSandbox.exec(cmd, { timeoutMs: 10_000 });
        const nodes: WorkspaceTreeNode[] = res.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, 2_000)
          .map((line) => {
            const tabIdx = line.indexOf("\t");
            const kindChar = tabIdx >= 0 ? line.slice(0, tabIdx) : "f";
            const pathPart = tabIdx >= 0 ? line.slice(tabIdx + 1) : line;
            const normalized = pathPart.replace(/^\.\//, "");
            const isDir = kindChar === "d";
            return {
              name: basename(normalized) || normalized,
              path: normalized,
              type: isDir ? "dir" : "file",
              ...(isDir ? { children: [] } : {}),
            };
          });
        return c.json({
          ok: true,
          workspaceDir: cloudSandbox.workspaceDir,
          path: relPath,
          nodes,
        });
      } catch (err) {
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    }
    const activeRoot =
      sessionRecord?.workspaceDir ?? ctx.workspaceDir ?? process.cwd();
    try {
      const nodes = await listWorkspaceTree(activeRoot, relPath, depth);
      return c.json({ ok: true, workspaceDir: activeRoot, path: relPath, nodes });
    } catch (err) {
      if (err instanceof WorkspaceAccessError) {
        return c.json(
          { ok: false, error: err.message },
          err.status as 400 | 403 | 404,
        );
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.get("/api/fs/read", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.query("sessionId")?.trim();
    if (!auth.isServiceAdmin) {
      if (
        !sessionId ||
        !(await ctx.canAccessSessionId(auth, sessionId, "read", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const sessionRecord = sessionId ? await ctx.getSessionRecord(sessionId) : null;
    const cloudSandbox = sessionId
      ? ctx.cloudSessionSandboxes.get(sessionId)
      : undefined;
    if (sessionRecord?.metadata?.environment === "cloud" && !cloudSandbox) {
      return c.json(
        {
          ok: false,
          code: "CLOUD_SANDBOX_UNAVAILABLE",
          error: `Cloud sandbox session "${sessionId}" is not active`,
        },
        503,
      );
    }
    const activeRoot =
      sessionRecord?.workspaceDir ?? ctx.workspaceDir ?? process.cwd();
    const relPath = c.req.query("path") ?? "";
    if (cloudSandbox) {
      try {
        const content = await cloudSandbox.readFile(relPath);
        return c.json({
          ok: true,
          file: {
            path: relPath,
            content,
            size: Buffer.byteLength(content, "utf8"),
            language: detectMonacoLanguage(relPath),
          },
        });
      } catch (err) {
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          400,
        );
      }
    }
    try {
      const file = await readWorkspaceFile(activeRoot, relPath);
      return c.json({ ok: true, file });
    } catch (err) {
      if (err instanceof WorkspaceAccessError) {
        return c.json(
          { ok: false, error: err.message },
          err.status as 400 | 403 | 404 | 413,
        );
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/api/fs/write", async (c) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : c.req.query("sessionId")?.trim() || undefined;
    if (!auth.isServiceAdmin) {
      if (
        !sessionId ||
        !(await ctx.canAccessSessionId(auth, sessionId, "write", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const sessionRecord = sessionId ? await ctx.getSessionRecord(sessionId) : null;
    const cloudSandbox = sessionId
      ? ctx.cloudSessionSandboxes.get(sessionId)
      : undefined;
    if (sessionRecord?.metadata?.environment === "cloud" && !cloudSandbox) {
      return c.json(
        {
          ok: false,
          code: "CLOUD_SANDBOX_UNAVAILABLE",
          error: `Cloud sandbox session "${sessionId}" is not active`,
        },
        503,
      );
    }
    const activeRoot =
      sessionRecord?.workspaceDir ?? ctx.workspaceDir ?? process.cwd();
    const relPath = typeof body.path === "string" ? body.path : "";
    const content = typeof body.content === "string" ? body.content : null;
    if (content === null) {
      return c.json(
        { ok: false, error: "Field 'content' must be a string" },
        400,
      );
    }
    if (cloudSandbox) {
      try {
        await cloudSandbox.writeFile(relPath, content);
        return c.json({
          ok: true,
          file: {
            path: relPath,
            size: Buffer.byteLength(content, "utf8"),
            language: detectMonacoLanguage(relPath),
          },
        });
      } catch (err) {
        return c.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          400,
        );
      }
    }
    try {
      const saved = await writeWorkspaceFile(activeRoot, relPath, content);
      if (ctx.fileTimeInstance) {
        const targetPaths = [saved.path, resolve(activeRoot, saved.path)];
        if (sessionId) {
          ctx.fileTimeInstance.invalidatePaths(sessionId, targetPaths);
        } else {
          ctx.fileTimeInstance.invalidatePaths("default", targetPaths);
        }
      }
      return c.json({ ok: true, file: saved });
    } catch (err) {
      if (err instanceof WorkspaceAccessError) {
        return c.json(
          { ok: false, error: err.message },
          err.status as 400 | 403 | 404,
        );
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.get("/api/git/status", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.query("sessionId")?.trim();
    if (!auth.isServiceAdmin) {
      if (
        !sessionId ||
        !(await ctx.canAccessSessionId(auth, sessionId, "read", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const sessionRecord = sessionId ? await ctx.getSessionRecord(sessionId) : null;
    const activeRoot =
      sessionRecord?.workspaceDir ?? ctx.workspaceDir ?? process.cwd();
    try {
      const status = await getWorkspaceGitStatus(activeRoot);
      return c.json({ ok: true, ...status });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.get("/api/git/diff", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.query("sessionId")?.trim();
    if (!auth.isServiceAdmin) {
      if (
        !sessionId ||
        !(await ctx.canAccessSessionId(auth, sessionId, "read", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const sessionRecord = sessionId ? await ctx.getSessionRecord(sessionId) : null;
    const activeRoot =
      sessionRecord?.workspaceDir ?? ctx.workspaceDir ?? process.cwd();
    const relPath = c.req.query("path") ?? undefined;
    try {
      const diff = await getWorkspaceGitDiff(activeRoot, relPath);
      return c.json({ ok: true, ...diff });
    } catch (err) {
      if (err instanceof WorkspaceAccessError) {
        return c.json(
          { ok: false, error: err.message },
          err.status as 400 | 403 | 404 | 413,
        );
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.get("/api/cron", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const allJobs = ctx.cron ? ctx.cron.listJobs() : [];
    if (auth.isServiceAdmin) {
      return c.json({
        ok: true,
        configured: Boolean(ctx.cron),
        running: ctx.cron?.isRunning() ?? false,
        jobs: allJobs,
      });
    }
    const visible = [];
    for (const job of allJobs) {
      if (
        job.sessionId &&
        (await ctx.canAccessSessionId(auth, job.sessionId, "read", false))
      ) {
        visible.push(job);
      }
    }
    return c.json({
      ok: true,
      configured: Boolean(ctx.cron),
      running: ctx.cron?.isRunning() ?? false,
      jobs: visible,
    });
  });

  app.post("/api/cron", async (c) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    if (!ctx.cron) {
      return c.json({ ok: false, error: "CronScheduler is not configured" }, 503);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const id =
      typeof body.id === "string" && body.id.trim().length > 0
        ? body.id.trim()
        : crypto.randomUUID().slice(0, 8);
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) {
      return c.json({ ok: false, error: "Field 'prompt' is required" }, 400);
    }
    const jobSessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : undefined;
    if (!auth.isServiceAdmin) {
      if (
        !jobSessionId ||
        !(await ctx.canAccessSessionId(auth, jobSessionId, "write", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const job: CronJobDefinition = {
      id,
      ...(typeof body.name === "string" && body.name.trim()
        ? { name: body.name.trim() }
        : {}),
      ...(typeof body.schedule === "string" && body.schedule.trim()
        ? { schedule: body.schedule.trim() }
        : {}),
      ...(typeof body.intervalMs === "number" && body.intervalMs > 0
        ? { intervalMs: body.intervalMs }
        : {}),
      ...(jobSessionId ? { sessionId: jobSessionId } : {}),
      prompt,
      enabled: body.enabled !== false,
      ...(body.noAgent === true ? { noAgent: true } : {}),
    };
    try {
      ctx.cron.register(job);
      return c.json({ ok: true, job: ctx.cron.getJob(id) ?? job }, 201);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/cron/:id", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    if (!ctx.cron) {
      return c.json({ ok: false, error: "CronScheduler is not configured" }, 503);
    }
    const id = c.req.param("id");
    if (!auth.isServiceAdmin) {
      const job = ctx.cron.getJob(id);
      if (!job) {
        return c.json({ ok: false, id }, 404);
      }
      if (
        !job.sessionId ||
        !(await ctx.canAccessSessionId(auth, job.sessionId, "write", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const removed = ctx.cron.unregister(id);
    return c.json({ ok: removed, id }, removed ? 200 : 404);
  });

  app.post("/api/cron/:id/run", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    if (!ctx.cron) {
      return c.json({ ok: false, error: "CronScheduler is not configured" }, 503);
    }
    const id = c.req.param("id");
    if (!auth.isServiceAdmin) {
      const job = ctx.cron.getJob(id);
      if (!job) {
        return c.json({ ok: false, error: "Cron job not found" }, 404);
      }
      if (
        !job.sessionId ||
        !(await ctx.canAccessSessionId(auth, job.sessionId, "write", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const result = await ctx.cron.triggerNow(id);
    return c.json({ ok: !result.skipped, result });
  });

  app.get("/api/commands", (c) => {
    const activeRoot = ctx.workspaceDir ?? process.cwd();
    const commands = [...discoverSlashCommands({ workspaceDir: activeRoot })];
    const seen = new Set(commands.map((cmd) => cmd.name.toLowerCase()));
    if (ctx.skillLoaderInstance) {
      for (const skill of ctx.skillLoaderInstance.discover()) {
        const slashName = `/${skill.name}`;
        if (!seen.has(slashName.toLowerCase())) {
          seen.add(slashName.toLowerCase());
          commands.push({
            name: slashName,
            description: skill.description || `Run skill ${skill.name}`,
            source: "skill",
          });
        }
      }
    }
    return c.json({ ok: true, commands });
  });

  app.get("/api/skills", (c) => {
    const skills = ctx.skillLoaderInstance
      ? ctx.skillLoaderInstance.discover().map((s) => ({
          name: s.name,
          description: s.description,
          filePath: s.filePath,
          license: s.license,
        }))
      : [];
    return c.json({
      ok: true,
      roots: ctx.skillLoaderInstance ? ctx.skillLoaderInstance.getRoots() : [],
      skills,
    });
  });

  app.get("/api/mcp", (c) => {
    const servers = ctx.mcpManagerInstance
      ? ctx.mcpManagerInstance.listServers().map((name) => ({
          name,
          tools: ctx.mcpManagerInstance!.listRemoteTools(name).map((t) => ({
            name: t.name,
            description: t.description,
            visibility: t.visibility,
          })),
        }))
      : [];
    return c.json({ ok: true, servers });
  });

  app.post("/api/mcp", async (c) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    if (ctx.cloudMode && !auth.isServiceAdmin) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    if (!ctx.mcpManagerInstance) {
      return c.json({ ok: false, error: "McpManager is not configured" }, 501);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const transport = body.transport;
    if (
      !name ||
      (transport !== "stdio" &&
        transport !== "sse" &&
        transport !== "http" &&
        transport !== "ws")
    ) {
      return c.json(
        {
          ok: false,
          error:
            "Fields 'name' and 'transport' ('stdio' | 'sse' | 'http' | 'ws') are required",
        },
        400,
      );
    }
    const config: McpServerConfig = {
      name,
      transport,
      ...(typeof body.command === "string" ? { command: body.command } : {}),
      ...(Array.isArray(body.args)
        ? { args: body.args.filter((a): a is string => typeof a === "string") }
        : {}),
      ...(body.env && typeof body.env === "object" && !Array.isArray(body.env)
        ? { env: body.env as Record<string, string> }
        : {}),
      ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
      ...(typeof body.url === "string" ? { url: body.url } : {}),
      ...(body.headers &&
      typeof body.headers === "object" &&
      !Array.isArray(body.headers)
        ? { headers: body.headers as Record<string, string> }
        : {}),
    };
    try {
      const tools = await ctx.mcpManagerInstance.connect(config);
      return c.json({ ok: true, name, tools }, 201);
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        400,
      );
    }
  });

  app.delete("/api/mcp/:name", async (c) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    if (ctx.cloudMode && !auth.isServiceAdmin) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    if (!ctx.mcpManagerInstance) {
      return c.json({ ok: false, error: "McpManager is not configured" }, 501);
    }
    const name = c.req.param("name");
    try {
      await ctx.mcpManagerInstance.disconnect(name);
      return c.json({ ok: true, name, disconnected: true });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        400,
      );
    }
  });

  app.get("/api/workspace/search", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    if (!auth.isServiceAdmin) {
      if (
        !sessionId ||
        !(await ctx.canAccessSessionId(auth, sessionId, "read", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const session = sessionId ? await ctx.getSessionRecord(sessionId) : null;
    const activeRoot = session?.workspaceDir ?? ctx.workspaceDir ?? process.cwd();
    const q = c.req.query("q") ?? "";
    const rawKind = c.req.query("kind");
    const kind = rawKind === "symbols" ? "symbols" : "files";
    const rawLimit = Number.parseInt(c.req.query("limit") ?? "100", 10);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 100;
    try {
      const result = await searchWorkspace(activeRoot, { q, kind, limit });
      return c.json({
        ok: true,
        workspaceDir: activeRoot,
        ...result,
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

  app.get("/api/tasks", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    if (!auth.isServiceAdmin && sessionId) {
      if (!(await ctx.canAccessSessionId(auth, sessionId, "read", false))) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const kindParam = c.req.query("kind")?.trim() || undefined;
    const statusParam = c.req.query("status")?.trim() || undefined;
    const filter = {
      ...(sessionId ? { sessionId } : {}),
      ...(kindParam ? { kind: kindParam as TaskKind } : {}),
      ...(statusParam ? { status: statusParam as TaskStatus } : {}),
    };
    const allTasks = ctx.taskRegistryInstance
      ? await ctx.taskRegistryInstance.list(filter)
      : ctx.storageAdapterInstance?.listTasks
        ? await ctx.storageAdapterInstance.listTasks(filter)
        : ctx.store
          ? ctx.store.listTasks(filter)
          : [];
    if (auth.isServiceAdmin) {
      return c.json({ ok: true, tasks: allTasks });
    }
    const visible: TaskRecord[] = [];
    for (const t of allTasks) {
      if (await ctx.canAccessSessionId(auth, t.sessionId, "read", false)) {
        visible.push(t);
      }
    }
    return c.json({ ok: true, tasks: visible });
  });

  app.get("/api/tasks/:id/output", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const id = c.req.param("id");
    const rawOffset = Number.parseInt(c.req.query("offset") ?? "0", 10);
    const rawLimit = Number.parseInt(c.req.query("limit") ?? "65536", 10);
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(512 * 1024, rawLimit)
        : 65536;

    const task = ctx.taskRegistryInstance
      ? await ctx.taskRegistryInstance.get(id)
      : ctx.storageAdapterInstance?.getTask
        ? await ctx.storageAdapterInstance.getTask(id)
        : (ctx.store?.getTask(id) ?? null);

    if (!auth.isServiceAdmin) {
      if (
        !task ||
        !(await ctx.canAccessSessionId(auth, task.sessionId, "read", false))
      ) {
        return c.json(
          { ok: false, error: task ? "Forbidden" : `Task "${id}" not found` },
          task ? 403 : 404,
        );
      }
    }

    let output: string | null = null;
    if (ctx.processManagerInstance?.readOutput) {
      const raw = ctx.processManagerInstance.readOutput(id, { offset, limit });
      if (typeof raw === "string") {
        output = raw;
      } else if (raw && typeof raw === "object") {
        output =
          typeof raw.output === "string"
            ? raw.output
            : typeof raw.content === "string"
              ? raw.content
              : null;
      }
    }
    if (output === null && ctx.outputStoreInstance?.read) {
      output = ctx.outputStoreInstance.read(id, { offset, limit });
    }
    if (output === null && task?.outputPath && ctx.outputStoreInstance?.read) {
      output = ctx.outputStoreInstance.read(task.outputPath, { offset, limit });
    }
    if (output === null && !task) {
      return c.json({ ok: false, error: `Task "${id}" not found` }, 404);
    }

    // Fallback synthesis when no raw process/stream log exists (e.g. cron jobs like AutoDream,
    // persisted subagent tasks after restart, or completed tasks with 0 bytes of stdout).
    if ((!output || output.length === 0) && task) {
      const lines: string[] = [];
      const durationMs =
        typeof task.endedAt === "number" && typeof task.startedAt === "number"
          ? Math.max(0, task.endedAt - task.startedAt)
          : undefined;
      lines.push(`Task: ${task.title} (${task.kind})`);
      lines.push(
        `Status: ${task.status}${
          task.exitCode !== undefined ? ` (exit code ${task.exitCode})` : ""
        }${durationMs !== undefined ? ` · ${durationMs}ms` : ""}`,
      );
      if (task.command) {
        lines.push(
          `${task.kind === "cron" ? "Schedule" : "Command"}: ${task.command}`,
        );
      }
      if (task.cwd) {
        lines.push(`CWD: ${task.cwd}`);
      }
      if (task.startedAt) {
        lines.push(`Started: ${new Date(task.startedAt).toISOString()}`);
      }
      if (task.endedAt) {
        lines.push(`Ended: ${new Date(task.endedAt).toISOString()}`);
      }

      if (task.kind === "cron" && ctx.cron) {
        const cronId = (task.outputPath || task.sessionId || "").replace(
          /^cron:/,
          "",
        );
        const job = ctx.cron
          .listJobs()
          .find((j) => j.id === cronId || j.name === task.title);
        if (job) {
          lines.push("");
          lines.push(`Cron Job ID: ${job.id}`);
          lines.push(`Enabled: ${job.enabled ? "yes" : "no"}`);
          if (job.prompt) {
            lines.push(`Prompt: ${job.prompt}`);
          }
          if (task.status === "completed") {
            lines.push(
              `Result: Completed cleanly${
                job.id === "autodream-consolidation"
                  ? " (AutoDream 3-gate check & memory consolidation)"
                  : ""
              }.`,
            );
          }
        }
      } else if (task.kind === "subagent" && task.outputPath?.startsWith("subagent://")) {
        const childSessionId = task.outputPath.slice("subagent://".length);
        lines.push(`Child Session: ${childSessionId}`);
        try {
          const tree = ctx.getTreeFn ? await ctx.getTreeFn(childSessionId) : undefined;
          const rec = ctx.store?.getSession(childSessionId);
          const entries =
            tree && rec?.headEntryId ? await tree.getBranch(rec.headEntryId) : [];
          if (entries.length > 0) {
            lines.push("");
            for (const entry of entries) {
              const d = entry.data as Record<string, unknown>;
              if (d.type === "turn_item" && d.item && typeof d.item === "object") {
                const it = d.item as Record<string, unknown>;
                if (it.kind === "tool_call") {
                  lines.push(
                    `[tool] ${String(it.toolName ?? "tool")} (${String(it.status ?? "")})`,
                  );
                } else if (it.kind === "agent_message" && typeof it.text === "string" && it.text.trim()) {
                  lines.push("");
                  lines.push(it.text.trim());
                }
              }
            }
          }
        } catch {
          // Best-effort transcript readout
        }
      } else if (task.status !== "running") {
        lines.push("");
        lines.push("No stdout/stderr output was emitted by this task.");
      }

      if (task.status !== "running" || lines.length > 2) {
        output = lines.join("\n");
      }
    }

    return c.json({
      ok: true,
      id,
      task,
      output: output ?? "",
      offset,
    });
  });

  app.post("/api/tasks/:id/stop", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const id = c.req.param("id");
    const existing = ctx.taskRegistryInstance
      ? await ctx.taskRegistryInstance.get(id)
      : ctx.storageAdapterInstance?.getTask
        ? await ctx.storageAdapterInstance.getTask(id)
        : (ctx.store?.getTask(id) ?? null);
    if (!auth.isServiceAdmin) {
      if (
        !existing ||
        !(await ctx.canAccessSessionId(auth, existing.sessionId, "write", false))
      ) {
        return c.json(
          { ok: false, error: existing ? "Forbidden" : `Task "${id}" not found` },
          existing ? 403 : 404,
        );
      }
    }
    let stopped = false;
    if (ctx.processManagerInstance?.kill) {
      stopped = (await ctx.processManagerInstance.kill(id)) || stopped;
    } else if (ctx.processManagerInstance?.stop) {
      stopped = (await ctx.processManagerInstance.stop(id)) || stopped;
    }
    if (ctx.orchestratorInstance?.cancel) {
      stopped = ctx.orchestratorInstance.cancel(id, "Stopped via API") || stopped;
    }
    if (ctx.taskRegistryInstance) {
      if (existing) {
        await ctx.taskRegistryInstance.finish(id, "killed", {
          userCancelled: true,
        });
        stopped = true;
      }
    } else if (ctx.storageAdapterInstance?.upsertTask && existing) {
      await ctx.storageAdapterInstance.upsertTask({
        ...existing,
        status: "killed",
        endedAt: Date.now(),
      });
      stopped = true;
    } else if (ctx.store && existing) {
      ctx.store.upsertTask({
        ...existing,
        status: "killed",
        endedAt: Date.now(),
      });
      stopped = true;
    }
    if (!stopped) {
      return c.json({ ok: false, error: `Task "${id}" not found` }, 404);
    }
    return c.json({ ok: true, id, stopped: true });
  });

  app.post("/api/secrets/reload", async (c) => {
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
    let envUpdates: Record<string, string> | undefined;
    try {
      const parsed = (await c.req.json()) as Record<string, unknown>;
      if (
        parsed?.env &&
        typeof parsed.env === "object" &&
        !Array.isArray(parsed.env)
      ) {
        envUpdates = {};
        for (const [k, v] of Object.entries(parsed.env)) {
          if (typeof v === "string") {
            envUpdates[k] = v;
          }
        }
      }
    } catch {
      // Optional JSON body
    }
    try {
      await ctx.onReloadSecrets?.(envUpdates);
      return c.json({ ok: true, reloaded: true });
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

  app.post("/api/models/ollama-host", async (c) => {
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
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const host = typeof body.host === "string" ? body.host.trim() : "";
    if (!host) {
      return c.json(
        { ok: false, error: "Field 'host' must be a non-empty URL string" },
        400,
      );
    }
    try {
      new URL(host);
    } catch {
      return c.json(
        { ok: false, error: "Field 'host' must be a valid URL" },
        400,
      );
    }
    try {
      await ctx.onUpdateOllamaHost?.(host);
      return c.json({ ok: true, host });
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

  app.post("/api/models/test", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    if ((ctx.cloudMode || ctx.authMiddlewareInstance) && !auth.isServiceAdmin) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const provider =
      typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    if (!provider) {
      return c.json(
        { ok: false, message: "Field 'provider' is required" },
        400,
      );
    }
    const apiKey =
      typeof body.apiKey === "string" && body.apiKey.trim()
        ? body.apiKey.trim()
        : undefined;
    const baseUrl =
      typeof body.baseUrl === "string" && body.baseUrl.trim()
        ? body.baseUrl.trim()
        : typeof body.host === "string" && body.host.trim()
          ? body.host.trim()
          : undefined;
    const modelId =
      typeof body.modelId === "string" && body.modelId.trim()
        ? body.modelId.trim()
        : undefined;

    if (baseUrl && (ctx.cloudMode || !auth.isServiceAdmin)) {
      let parsedBase: URL;
      try {
        parsedBase = new URL(baseUrl);
      } catch {
        return c.json({ ok: false, message: "Invalid baseUrl" }, 400);
      }
      if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
        return c.json(
          { ok: false, message: "Unsupported baseUrl protocol" },
          400,
        );
      }
      const hostCheck = isBlockedIpOrHost(parsedBase.hostname);
      if (hostCheck.blocked) {
        return c.json(
          {
            ok: false,
            error: hostCheck.reason ?? "Blocked private or metadata host",
          },
          403,
        );
      }
      try {
        const resolved = await lookup(parsedBase.hostname, { all: true });
        for (const rec of resolved) {
          const ipCheck = isBlockedIpOrHost(rec.address);
          if (ipCheck.blocked) {
            return c.json(
              {
                ok: false,
                error: ipCheck.reason ?? "Blocked private or metadata IP",
              },
              403,
            );
          }
        }
      } catch {
        // Non-resolvable host will fail normally on fetch
      }
    }

    if (ctx.onTestModel) {
      try {
        const res = await ctx.onTestModel({
          provider,
          apiKey,
          baseUrl,
          modelId,
        });
        return c.json(res);
      } catch (err) {
        return c.json({
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (provider === "ollama") {
      const targetBase = (
        baseUrl ??
        process.env.OLLAMA_HOST ??
        "http://127.0.0.1:11434"
      ).replace(/\/+$/, "");
      let parsedOllama: URL;
      try {
        parsedOllama = new URL(targetBase);
      } catch {
        return c.json({ ok: false, message: "Invalid Ollama baseUrl" }, 400);
      }
      if (ctx.cloudMode) {
        const hostCheck = isBlockedIpOrHost(parsedOllama.hostname);
        if (hostCheck.blocked) {
          return c.json(
            {
              ok: false,
              error: hostCheck.reason ?? "Blocked private or metadata host",
            },
            403,
          );
        }
      }
      try {
        const res = await ctx.fetchFn(`${targetBase}/api/tags`, {
          method: "GET",
          signal: AbortSignal.timeout(3_000),
        });
        if (!res.ok) {
          return c.json({
            ok: false,
            message: `Ollama responded with HTTP ${res.status}`,
          });
        }
        const json = (await res.json()) as {
          models?: Array<{ name?: string; model?: string }>;
        };
        const models = (json.models ?? [])
          .map((m) => m.name ?? m.model ?? "")
          .filter(Boolean);
        return c.json({
          ok: true,
          message: `Connected to Ollama (${models.length} model${models.length === 1 ? "" : "s"})`,
          models,
        });
      } catch (err) {
        return c.json({
          ok: false,
          message: err instanceof Error ? err.message : "Failed to reach Ollama",
        });
      }
    }

    if (provider === "openai-compatible") {
      const targetBase = (
        baseUrl ??
        process.env.OPENAI_COMPATIBLE_BASE_URL ??
        ""
      ).replace(/\/+$/, "");
      if (!targetBase) {
        return c.json({
          ok: false,
          message: "Missing OpenAI-Compatible base URL",
        });
      }
      const resolvedCompatKey =
        apiKey ?? process.env.OPENAI_COMPATIBLE_API_KEY?.trim();
      const modelsUrl = targetBase.endsWith("/v1")
        ? `${targetBase}/models`
        : `${targetBase}/v1/models`;
      const headers: Record<string, string> = {};
      if (resolvedCompatKey) {
        headers.authorization = `Bearer ${resolvedCompatKey}`;
      }
      try {
        const res = await ctx.fetchFn(modelsUrl, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(4_000),
        });
        if (!res.ok) {
          return c.json({
            ok: false,
            message: `OpenAI-Compatible endpoint returned HTTP ${res.status}`,
          });
        }
        const payload = (await res.json().catch(() => ({}))) as {
          data?: unknown[];
        };
        const count = Array.isArray(payload.data) ? payload.data.length : undefined;
        return c.json({
          ok: true,
          message:
            count !== undefined
              ? `Connected to OpenAI-Compatible API (${count} model${count === 1 ? "" : "s"})`
              : "Connected to OpenAI-Compatible API",
        });
      } catch (err) {
        return c.json({
          ok: false,
          message:
            err instanceof Error
              ? err.message
              : "Failed to reach OpenAI-Compatible endpoint",
        });
      }
    }

    const envKeyMap: Record<string, string> = {
      anthropic: "ANTHROPIC_API_KEY",
      openai: "OPENAI_API_KEY",
      google: "GOOGLE_GENERATIVE_AI_API_KEY",
      gemini: "GEMINI_API_KEY",
      openrouter: "OPENROUTER_API_KEY",
      deepseek: "DEEPSEEK_API_KEY",
      xai: "XAI_API_KEY",
      groq: "GROQ_API_KEY",
      mistral: "MISTRAL_API_KEY",
    };
    const envVar = envKeyMap[provider];
    const resolvedKey =
      apiKey ??
      (envVar ? process.env[envVar]?.trim() : undefined) ??
      (provider === "gemini"
        ? process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()
        : undefined);
    if (!resolvedKey) {
      return c.json({
        ok: false,
        message: `Missing API key for provider "${provider}"`,
      });
    }

    try {
      let probeUrl = "";
      const probeHeaders: Record<string, string> = {};
      if (provider === "anthropic") {
        const root = (baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
        probeUrl = `${root}/v1/models`;
        probeHeaders["x-api-key"] = resolvedKey;
        probeHeaders["anthropic-version"] = "2023-06-01";
      } else if (provider === "openai") {
        const root = (baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
        probeUrl = `${root}/v1/models`;
        probeHeaders.authorization = `Bearer ${resolvedKey}`;
      } else if (provider === "google" || provider === "gemini") {
        const root = (baseUrl ?? "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
        probeUrl = `${root}/v1beta/models?key=${encodeURIComponent(resolvedKey)}`;
      } else {
        return c.json({
          ok: true,
          message: `API key present for "${provider}"`,
        });
      }

      const probeRes = await ctx.fetchFn(probeUrl, {
        method: "GET",
        headers: probeHeaders,
        signal: AbortSignal.timeout(4_000),
      });
      if (!probeRes.ok) {
        return c.json({
          ok: false,
          message: `${provider} API returned HTTP ${probeRes.status}`,
        });
      }
      const payload = (await probeRes.json().catch(() => ({}))) as {
        data?: unknown[];
        models?: unknown[];
      };
      const count = Array.isArray(payload.data)
        ? payload.data.length
        : Array.isArray(payload.models)
          ? payload.models.length
          : undefined;
      return c.json({
        ok: true,
        message:
          count !== undefined
            ? `Connected to ${provider} API (${count} models)`
            : `Connected to ${provider} API`,
      });
    } catch (err) {
      return c.json({
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : `Failed to reach ${provider} API`,
      });
    }
  });

  app.post("/api/settings", async (c) => {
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
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        { ok: false, error: "Settings payload must be a JSON object" },
        400,
      );
    }
    if (typeof body.autoCheckpoints === "boolean") {
      ctx.autoCheckpoints = body.autoCheckpoints;
    }
    if (isValidApprovalMode(body.defaultApprovalMode)) {
      ctx.setApprovalMode(body.defaultApprovalMode);
    }
    if (typeof body.openaiCompatibleBaseUrl === "string") {
      const nextUrl = body.openaiCompatibleBaseUrl.trim();
      if (nextUrl) {
        process.env.OPENAI_COMPATIBLE_BASE_URL = nextUrl;
      }
    }
    if (typeof body.openaiCompatibleApiKey === "string") {
      const nextKey = body.openaiCompatibleApiKey.trim();
      if (nextKey) {
        process.env.OPENAI_COMPATIBLE_API_KEY = nextKey;
      }
      delete body.openaiCompatibleApiKey;
    }
    Object.assign(ctx.settingsState, body);
    await ctx.onUpdateSettings?.(body);
    if (ctx.storageAdapterInstance) {
      try {
        await ctx.storageAdapterInstance.upsertSharedArtifact({
          spaceId: "__gateway__",
          path: "__settings__.json",
          content: JSON.stringify(ctx.settingsState),
          aclTag: "system",
          updatedByActorId: auth.actor.actorId,
          onBehalfOfUserId: auth.actor.userId,
        });
      } catch {
        // Best-effort settings persistence when no __gateway__ space constraint applies
      }
    }
    return c.json({ ok: true, settings: { ...ctx.settingsState } });
  });

  app.get("/api/health/diagnostics", async (c) => {
    const spaceCaps =
      process.env.HARNESS_DISABLE_REMOTE_EXECUTION === "1"
        ? {
            available: false,
            backend: null,
            reason: "Remote execution is disabled via HARNESS_DISABLE_REMOTE_EXECUTION=1",
          }
        : ctx.spaceSandboxFactory
          ? { available: true, backend: "custom", reason: undefined }
          : await checkSpaceSandboxCapabilities(ctx.spaceSandboxOptions ?? {});
    return c.json({
      ok: true,
      hostname: ctx.hostname,
      port: ctx.port,
      cloudMode: ctx.cloudMode,
      workspaceDir: ctx.workspaceDir ?? null,
      wsClients: ctx.wsClients.size,
      sseStreams: ctx.sseStreams.size,
      pendingPermissions: ctx.pendingPermissions.size,
      activeTurns: ctx.activeTurnControllers.size,
      ptySessions: ctx.ptyHostInstance.list().length + ctx.cloudPtySessions.size,
      capabilities: {
        cloudSpaces: spaceCaps,
        mcp: Boolean(ctx.mcpManagerInstance),
        cron: Boolean(ctx.cron),
        checkpoints: Boolean(ctx.checkpointMgr),
        uiCapabilityEnforced: Boolean(ctx.uiCapabilityToken),
      },
    });
  });

  app.get("/api/swarms", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    if (!auth.isServiceAdmin) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    const swarms = ctx.swarmProvider ? await ctx.swarmProvider() : [];
    return c.json({ ok: true, swarms });
  });
}

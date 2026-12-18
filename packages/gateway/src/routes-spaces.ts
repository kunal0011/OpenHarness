import { createHash, timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import { QuotaExceededError } from "./quota-manager";
import {
  SpaceNotFoundError,
  isValidSpaceRole,
  type CreateSpaceInput,
  type DiffHunk,
  type SessionId,
  type SpaceEgressPolicy,
  type SpacePinnedDoc,
  type UpdateSpaceInput,
} from "@harness/core";
import {
  ForbiddenError,
  evaluateEffectivePermissions,
  type ActorIdentity,
} from "./auth-middleware";
import type { ChannelAdapter } from "./channel-adapter";
import {
  isStringArray,
  parsePartialEgressPolicy,
  parseSpacePinnedDoc,
  parseSpacePinnedDocsArray,
  readJsonObjectBody,
  type GatewayContext,
} from "./gateway-types";
import { LeaseConflictError, StaleLeaseEpochError } from "./room-actor";

export function registerSpacesAndWebhooksRoutes(
  app: Hono,
  ctx: GatewayContext,
): void {
  app.get("/webhooks/whatsapp", (c) => {
    const mode = c.req.query("hub.mode");
    const token = c.req.query("hub.verify_token") ?? "";
    const challenge = c.req.query("hub.challenge") ?? "";
    const adapter = ctx.findAdapterForWebhookSource("whatsapp") as
      | (ChannelAdapter & {
          verifyToken?: string;
          getVerifyToken?: () => string | undefined;
        })
      | undefined;
    const expectedToken =
      ctx.whatsappVerifyToken ??
      (typeof adapter?.getVerifyToken === "function"
        ? adapter.getVerifyToken()
        : adapter?.verifyToken);
    if (!expectedToken) {
      return c.json(
        { ok: false, error: "WhatsApp webhook verify token is not configured" },
        404,
      );
    }
    if (mode !== "subscribe" || !token) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    const expectedDigest = createHash("sha256")
      .update(expectedToken, "utf8")
      .digest();
    const tokenDigest = createHash("sha256").update(token, "utf8").digest();
    if (!timingSafeEqual(expectedDigest, tokenDigest)) {
      return c.json({ ok: false, error: "Forbidden" }, 403);
    }
    return c.text(challenge, 200);
  });

  app.post("/webhooks/:source", async (c) => {
    const source = c.req.param("source");
    const contentType = c.req.header("content-type") ?? "";
    const rawBody = await c.req.text();
    let payload: unknown;
    if (contentType.includes("application/json")) {
      try {
        payload = rawBody.length > 0 ? JSON.parse(rawBody) : {};
      } catch {
        return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
      }
    } else {
      payload = rawBody;
    }

    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((value, key) => {
      headers[key] = value;
    });

    const bodyObj =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : null;

    const matchingAdapter = ctx.findAdapterForWebhookSource(source) as
      | (ChannelAdapter & {
          verifyWebhookSignature?: (
            ...args: unknown[]
          ) => boolean | Promise<boolean>;
          handleWebhookPayload?: (payload: unknown) => Promise<unknown>;
          handleUpdate?: (update: unknown) => Promise<void>;
          handleEvent?: (event: unknown) => Promise<void>;
          handleMessage?: (msg: unknown) => Promise<void>;
        })
      | undefined;

    if (!matchingAdapter) {
      return c.json(
        {
          ok: false,
          code: "WEBHOOK_SOURCE_NOT_FOUND",
          error: `No webhook adapter registered for source "${source}"`,
        },
        404,
      );
    }

    if (typeof matchingAdapter.verifyWebhookSignature !== "function") {
      return c.json(
        {
          ok: false,
          code: "MISSING_WEBHOOK_VERIFIER",
          error: `Adapter for "${source}" does not implement webhook signature verification`,
        },
        401,
      );
    }

    const isTelegram =
      matchingAdapter.channel === "telegram" ||
      source.toLowerCase() === "telegram";
    let verified = false;
    try {
      verified = isTelegram
        ? Boolean(await matchingAdapter.verifyWebhookSignature(c.req.raw.headers))
        : Boolean(
            await matchingAdapter.verifyWebhookSignature(
              rawBody,
              c.req.raw.headers,
            ),
          );
    } catch {
      verified = false;
    }
    if (!verified) {
      return c.json(
        {
          ok: false,
          code: "INVALID_WEBHOOK_SIGNATURE",
          error: `Webhook signature verification failed for "${source}"`,
        },
        401,
      );
    }

    if (
      bodyObj &&
      bodyObj.type === "url_verification" &&
      typeof bodyObj.challenge === "string"
    ) {
      return c.json({ challenge: bodyObj.challenge }, 200);
    }
    if (
      (matchingAdapter.channel === "discord" ||
        source.toLowerCase() === "discord") &&
      bodyObj &&
      bodyObj.type === 1
    ) {
      return c.json({ type: 1 }, 200);
    }

    const eventId =
      (typeof bodyObj?.event_id === "string" && bodyObj.event_id) ||
      (typeof bodyObj?.id === "string" && bodyObj.id) ||
      (typeof bodyObj?.update_id === "number" && String(bodyObj.update_id)) ||
      (c.req.header("x-slack-request-timestamp")
        ? `${c.req.header("x-slack-request-timestamp")}:${createHash("sha256").update(rawBody).digest("hex")}`
        : undefined);
    if (eventId && ctx.recordWebhookEventDedup(`${source}:${eventId}`, Date.now())) {
      return c.json(
        { ok: true, source, verified: true, duplicate: true },
        200,
      );
    }

    const hasAdapterHandler =
      typeof matchingAdapter.handleWebhookPayload === "function" ||
      typeof matchingAdapter.handleUpdate === "function" ||
      typeof matchingAdapter.handleEvent === "function" ||
      typeof matchingAdapter.handleMessage === "function";

    if (hasAdapterHandler) {
      void Promise.resolve()
        .then(async () => {
          if (typeof matchingAdapter.handleWebhookPayload === "function") {
            await matchingAdapter.handleWebhookPayload(payload);
          } else if (typeof matchingAdapter.handleUpdate === "function") {
            await matchingAdapter.handleUpdate(payload);
          } else if (typeof matchingAdapter.handleEvent === "function") {
            const slackEvent =
              bodyObj &&
              bodyObj.type === "event_callback" &&
              bodyObj.event &&
              typeof bodyObj.event === "object"
                ? bodyObj.event
                : payload;
            await matchingAdapter.handleEvent(slackEvent);
          } else if (typeof matchingAdapter.handleMessage === "function") {
            await matchingAdapter.handleMessage(payload);
          }
        })
        .catch((err) => {
          ctx.eventBus.emit({
            type: "error",
            sessionId: `webhook:${source}`,
            message: `Webhook "${source}" failed: ${err instanceof Error ? err.message : String(err)}`,
            code: "WEBHOOK_ERROR",
            recoverable: true,
            timestamp: Date.now(),
          });
        });
      return c.json(
        { ok: true, source, verified: true, handled: true, queued: true },
        200,
      );
    }

    if (ctx.onWebhook) {
      const sessionId: SessionId = `webhook:${source}`;
      await ctx.ensureSessionRecord(sessionId, "rpc");
      void ctx.laneScheduler
        .enqueue(
          sessionId,
          async () => ctx.onWebhook!(source, payload, headers),
          "followUp",
          { payload },
        )
        .catch((err) => {
          ctx.eventBus.emit({
            type: "error",
            sessionId,
            message: `Webhook "${source}" failed: ${err instanceof Error ? err.message : String(err)}`,
            code: "WEBHOOK_ERROR",
            recoverable: true,
            timestamp: Date.now(),
          });
        });
      return c.json(
        { ok: true, source, verified: true, sessionId, queued: true },
        202,
      );
    }

    return c.json({ ok: true, source, verified: true, handled: false }, 202);
  });

  const spaceNotConfigured = (c: {
    json: (data: unknown, status?: 503) => Response;
  }) => c.json({ ok: false, error: "SpaceManager is not configured" }, 503);

  const spaceNotFound = (c: {
    json: (data: unknown, status?: 404) => Response;
  }) => c.json({ ok: false, error: "Space not found" }, 404);

  app.get("/api/spaces", async (c) => {
    if (!ctx.spaceMgr) return spaceNotConfigured(c);
    const auth = ctx.getRequestAuth(c.req.raw);
    const allSpaces = await ctx.spaceMgr.listSpaces();
    if (auth.isServiceAdmin) {
      return c.json({ ok: true, spaces: allSpaces });
    }
    const visible = [];
    for (const space of allSpaces) {
      const role = await ctx.spaceMgr.getMemberRole(
        space.spaceId,
        auth.actor.userId,
      );
      if (role !== null) {
        visible.push(space);
      }
    }
    return c.json({ ok: true, spaces: visible });
  });

  app.post("/api/spaces", async (c) => {
    if (process.env.HARNESS_DISABLE_REMOTE_EXECUTION === "1") {
      return c.json(
        {
          ok: false,
          code: "REMOTE_EXECUTION_DISABLED",
          error:
            "Remote execution is disabled via HARNESS_DISABLE_REMOTE_EXECUTION=1.",
        },
        503,
      );
    }
    if (!ctx.spaceMgr) return spaceNotConfigured(c);
    const auth = ctx.getRequestAuth(c.req.raw);

    const parsedBody = await readJsonObjectBody(c.req);
    if ("error" in parsedBody) {
      return c.json({ ok: false, error: parsedBody.error }, 400);
    }
    const { body } = parsedBody;

    if (typeof body.name !== "string" || !body.name.trim()) {
      return c.json(
        { ok: false, error: "Field 'name' must be a non-empty string" },
        400,
      );
    }
    let effectiveOwnerId =
      typeof body.ownerId === "string" && body.ownerId.trim()
        ? body.ownerId.trim()
        : "";
    if (!auth.isServiceAdmin) {
      if (effectiveOwnerId && effectiveOwnerId !== auth.actor.userId) {
        return c.json(
          { ok: false, error: "Cannot create a space owned by another user" },
          403,
        );
      }
      effectiveOwnerId = auth.actor.userId;
      if (ctx.quotaManager && ctx.stripeBilling) {
        try {
          await ctx.quotaManager.assertCanSpawnSpotVm(effectiveOwnerId);
        } catch (err) {
          if (err instanceof QuotaExceededError) {
            return c.json(
              { ok: false, code: err.code, error: err.message },
              err.status,
            );
          }
          throw err;
        }
      }
    } else if (!effectiveOwnerId) {
      return c.json(
        { ok: false, error: "Field 'ownerId' must be a non-empty string" },
        400,
      );
    }
    if (
      body.spaceId !== undefined &&
      (typeof body.spaceId !== "string" || !body.spaceId.trim())
    ) {
      return c.json(
        { ok: false, error: "Field 'spaceId' must be a non-empty string" },
        400,
      );
    }
    if (body.description !== undefined && typeof body.description !== "string") {
      return c.json(
        { ok: false, error: "Field 'description' must be a string" },
        400,
      );
    }
    if (
      body.instructions !== undefined &&
      typeof body.instructions !== "string"
    ) {
      return c.json(
        { ok: false, error: "Field 'instructions' must be a string" },
        400,
      );
    }
    if (body.imageHash !== undefined && typeof body.imageHash !== "string") {
      return c.json(
        { ok: false, error: "Field 'imageHash' must be a string" },
        400,
      );
    }

    let egressPolicy: Partial<SpaceEgressPolicy> | undefined;
    if (body.egressPolicy !== undefined) {
      const parsedPolicy = parsePartialEgressPolicy(body.egressPolicy);
      if (!parsedPolicy) {
        return c.json(
          { ok: false, error: "Invalid 'egressPolicy' payload" },
          400,
        );
      }
      egressPolicy = parsedPolicy;
    }

    let pinnedDocs: SpacePinnedDoc[] | undefined;
    if (body.pinnedDocs !== undefined) {
      const parsedDocs = parseSpacePinnedDocsArray(body.pinnedDocs);
      if ("error" in parsedDocs) {
        return c.json({ ok: false, error: parsedDocs.error }, 400);
      }
      pinnedDocs = parsedDocs.docs;
    }

    if (
      body.mcpConnectorIds !== undefined &&
      !isStringArray(body.mcpConnectorIds)
    ) {
      return c.json(
        {
          ok: false,
          error: "Field 'mcpConnectorIds' must be an array of strings",
        },
        400,
      );
    }
    if (body.cronTriggers !== undefined && !isStringArray(body.cronTriggers)) {
      return c.json(
        {
          ok: false,
          error: "Field 'cronTriggers' must be an array of strings",
        },
        400,
      );
    }

    const input: CreateSpaceInput = {
      ...(typeof body.spaceId === "string" ? { spaceId: body.spaceId } : {}),
      name: body.name,
      ...(typeof body.description === "string"
        ? { description: body.description }
        : {}),
      ...(typeof body.instructions === "string"
        ? { instructions: body.instructions }
        : {}),
      ...(typeof body.imageHash === "string"
        ? { imageHash: body.imageHash }
        : {}),
      ...(egressPolicy ? { egressPolicy } : {}),
      ...(pinnedDocs ? { pinnedDocs } : {}),
      ...(body.mcpConnectorIds
        ? { mcpConnectorIds: body.mcpConnectorIds as string[] }
        : {}),
      ...(body.cronTriggers
        ? { cronTriggers: body.cronTriggers as string[] }
        : {}),
      ownerId: effectiveOwnerId,
    };

    try {
      const space = await ctx.spaceMgr.createSpace(input);
      return c.json({ ok: true, space }, 201);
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

  app.get("/api/spaces/:spaceId", async (c) => {
    if (!ctx.spaceMgr) return spaceNotConfigured(c);
    const auth = ctx.getRequestAuth(c.req.raw);
    const spaceId = c.req.param("spaceId");
    const space = await ctx.spaceMgr.getSpace(spaceId);
    if (!space) return spaceNotFound(c);
    if (!auth.isServiceAdmin) {
      const role = await ctx.spaceMgr.getMemberRole(spaceId, auth.actor.userId);
      if (!role) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    return c.json({ ok: true, space });
  });

  app.patch("/api/spaces/:spaceId", async (c) => {
    if (!ctx.spaceMgr) return spaceNotConfigured(c);
    const auth = ctx.getRequestAuth(c.req.raw);
    const spaceId = c.req.param("spaceId");
    if (!auth.isServiceAdmin) {
      const existing = await ctx.spaceMgr.getSpace(spaceId);
      if (!existing) return spaceNotFound(c);
      const role = await ctx.spaceMgr.getMemberRole(spaceId, auth.actor.userId);
      if (
        !role ||
        !evaluateEffectivePermissions(auth.actor.agentRole ?? null, role).write
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }

    const parsedBody = await readJsonObjectBody(c.req);
    if ("error" in parsedBody) {
      return c.json({ ok: false, error: parsedBody.error }, 400);
    }
    const { body } = parsedBody;

    const patch: UpdateSpaceInput = {};
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim()) {
        return c.json(
          { ok: false, error: "Field 'name' must be a non-empty string" },
          400,
        );
      }
      patch.name = body.name;
    }
    if (body.description !== undefined) {
      if (body.description !== null && typeof body.description !== "string") {
        return c.json(
          { ok: false, error: "Field 'description' must be a string or null" },
          400,
        );
      }
      patch.description = body.description;
    }
    if (body.instructions !== undefined) {
      if (typeof body.instructions !== "string") {
        return c.json(
          { ok: false, error: "Field 'instructions' must be a string" },
          400,
        );
      }
      patch.instructions = body.instructions;
    }
    if (body.imageHash !== undefined) {
      if (typeof body.imageHash !== "string") {
        return c.json(
          { ok: false, error: "Field 'imageHash' must be a string" },
          400,
        );
      }
      patch.imageHash = body.imageHash;
    }
    if (body.ownerId !== undefined) {
      if (typeof body.ownerId !== "string" || !body.ownerId.trim()) {
        return c.json(
          { ok: false, error: "Field 'ownerId' must be a non-empty string" },
          400,
        );
      }
      patch.ownerId = body.ownerId;
    }
    if (body.egressPolicy !== undefined) {
      const parsedPolicy = parsePartialEgressPolicy(body.egressPolicy);
      if (!parsedPolicy) {
        return c.json(
          { ok: false, error: "Invalid 'egressPolicy' payload" },
          400,
        );
      }
      patch.egressPolicy = parsedPolicy;
    }
    if (body.pinnedDocs !== undefined) {
      const parsedDocs = parseSpacePinnedDocsArray(body.pinnedDocs);
      if ("error" in parsedDocs) {
        return c.json({ ok: false, error: parsedDocs.error }, 400);
      }
      patch.pinnedDocs = parsedDocs.docs;
    }
    if (body.mcpConnectorIds !== undefined) {
      if (!isStringArray(body.mcpConnectorIds)) {
        return c.json(
          {
            ok: false,
            error: "Field 'mcpConnectorIds' must be an array of strings",
          },
          400,
        );
      }
      patch.mcpConnectorIds = body.mcpConnectorIds;
    }
    if (body.cronTriggers !== undefined) {
      if (!isStringArray(body.cronTriggers)) {
        return c.json(
          {
            ok: false,
            error: "Field 'cronTriggers' must be an array of strings",
          },
          400,
        );
      }
      patch.cronTriggers = body.cronTriggers;
    }

    try {
      const updated = await ctx.spaceMgr.updateSpace(spaceId, patch);
      if (!updated) return spaceNotFound(c);
      return c.json({ ok: true, space: updated });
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

  app.delete("/api/spaces/:spaceId", async (c) => {
    if (!ctx.spaceMgr) return spaceNotConfigured(c);
    const auth = ctx.getRequestAuth(c.req.raw);
    const spaceId = c.req.param("spaceId");
    if (!auth.isServiceAdmin) {
      const existing = await ctx.spaceMgr.getSpace(spaceId);
      if (!existing) return spaceNotFound(c);
      const role = await ctx.spaceMgr.getMemberRole(spaceId, auth.actor.userId);
      if (
        !role ||
        !evaluateEffectivePermissions(auth.actor.agentRole ?? null, role).manage
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const deleted = await ctx.spaceMgr.deleteSpace(spaceId);
    if (!deleted) return spaceNotFound(c);
    return c.json({ ok: true, deleted: true, spaceId });
  });

  app.get("/api/spaces/:spaceId/members", async (c) => {
    if (!ctx.spaceMgr) return spaceNotConfigured(c);
    const auth = ctx.getRequestAuth(c.req.raw);
    const spaceId = c.req.param("spaceId");
    if (!(await ctx.spaceMgr.getSpace(spaceId))) return spaceNotFound(c);
    if (!auth.isServiceAdmin) {
      const role = await ctx.spaceMgr.getMemberRole(spaceId, auth.actor.userId);
      if (!role) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    return c.json({
      ok: true,
      spaceId,
      members: await ctx.spaceMgr.listMembers(spaceId),
    });
  });

  app.post("/api/spaces/:spaceId/members", async (c) => {
    if (!ctx.spaceMgr) return spaceNotConfigured(c);
    const auth = ctx.getRequestAuth(c.req.raw);
    const spaceId = c.req.param("spaceId");
    if (!(await ctx.spaceMgr.getSpace(spaceId))) return spaceNotFound(c);
    if (!auth.isServiceAdmin) {
      const role = await ctx.spaceMgr.getMemberRole(spaceId, auth.actor.userId);
      if (
        !role ||
        !evaluateEffectivePermissions(auth.actor.agentRole ?? null, role).manage
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }

    const parsedBody = await readJsonObjectBody(c.req);
    if ("error" in parsedBody) {
      return c.json({ ok: false, error: parsedBody.error }, 400);
    }
    const { body } = parsedBody;

    if (typeof body.userId !== "string" || !body.userId.trim()) {
      return c.json(
        { ok: false, error: "Field 'userId' must be a non-empty string" },
        400,
      );
    }
    if (!isValidSpaceRole(body.role)) {
      return c.json(
        {
          ok: false,
          error: "Field 'role' must be one of: owner, editor, viewer, approver",
        },
        400,
      );
    }

    try {
      const member = await ctx.spaceMgr.addMember(
        spaceId,
        body.userId,
        body.role,
      );
      return c.json({ ok: true, member }, 201);
    } catch (err) {
      if (err instanceof SpaceNotFoundError) {
        return spaceNotFound(c);
      }
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        400,
      );
    }
  });

  app.delete("/api/spaces/:spaceId/members/:userId", async (c) => {
    if (!ctx.spaceMgr) return spaceNotConfigured(c);
    const auth = ctx.getRequestAuth(c.req.raw);
    const spaceId = c.req.param("spaceId");
    const userId = c.req.param("userId");
    if (!(await ctx.spaceMgr.getSpace(spaceId))) return spaceNotFound(c);
    if (!auth.isServiceAdmin) {
      const role = await ctx.spaceMgr.getMemberRole(spaceId, auth.actor.userId);
      if (
        !role ||
        !evaluateEffectivePermissions(auth.actor.agentRole ?? null, role).manage
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }

    const removed = await ctx.spaceMgr.removeMember(spaceId, userId);
    if (!removed) {
      return c.json({ ok: false, error: "Space member not found" }, 404);
    }
    return c.json({ ok: true, removed: true, spaceId, userId });
  });

  app.post("/api/spaces/:spaceId/docs", async (c) => {
    if (!ctx.spaceMgr) return spaceNotConfigured(c);
    const auth = ctx.getRequestAuth(c.req.raw);
    const spaceId = c.req.param("spaceId");
    if (!(await ctx.spaceMgr.getSpace(spaceId))) return spaceNotFound(c);
    if (!auth.isServiceAdmin) {
      const role = await ctx.spaceMgr.getMemberRole(spaceId, auth.actor.userId);
      if (
        !role ||
        !evaluateEffectivePermissions(auth.actor.agentRole ?? null, role).write
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const doc = parseSpacePinnedDoc(body);
    if (!doc) {
      return c.json(
        {
          ok: false,
          error:
            "Pinned document requires non-empty string fields 'id', 'title', and 'uri'",
        },
        400,
      );
    }

    try {
      const space = await ctx.spaceMgr.pinDoc(spaceId, doc);
      return c.json({ ok: true, space });
    } catch (err) {
      if (err instanceof SpaceNotFoundError) {
        return spaceNotFound(c);
      }
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        400,
      );
    }
  });

  app.delete("/api/spaces/:spaceId/docs/:docId", async (c) => {
    if (!ctx.spaceMgr) return spaceNotConfigured(c);
    const auth = ctx.getRequestAuth(c.req.raw);
    const spaceId = c.req.param("spaceId");
    const docId = c.req.param("docId");
    if (!(await ctx.spaceMgr.getSpace(spaceId))) return spaceNotFound(c);
    if (!auth.isServiceAdmin) {
      const role = await ctx.spaceMgr.getMemberRole(spaceId, auth.actor.userId);
      if (
        !role ||
        !evaluateEffectivePermissions(auth.actor.agentRole ?? null, role).write
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }

    try {
      const space = await ctx.spaceMgr.unpinDoc(spaceId, docId);
      return c.json({ ok: true, space });
    } catch (err) {
      if (err instanceof SpaceNotFoundError) {
        return spaceNotFound(c);
      }
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        400,
      );
    }
  });

  // HTTP mirror routes for RoomActor collaboration state (`V4-E09-S01`)
  const resolveRoomActorForHttp = async (
    rawReq: Request,
    spaceId: string,
  ): Promise<
    | { ok: true; actor: ActorIdentity }
    | { ok: false; status: 401 | 403 | 501 | 503; error: string }
  > => {
    if (!ctx.roomMgr) {
      return { ok: false, status: 503, error: "RoomManager is not configured" };
    }
    const auth = ctx.getRequestAuth(rawReq);
    if (auth.isServiceAdmin) {
      return { ok: true, actor: auth.actor };
    }
    if (!ctx.spaceMgr) {
      return { ok: false, status: 403, error: "Forbidden" };
    }
    const memberRole = await ctx.spaceMgr.getMemberRole(
      spaceId,
      auth.actor.userId,
    );
    if (!memberRole) {
      return {
        ok: false,
        status: 403,
        error: `User '${auth.actor.userId}' is not a member of space '${spaceId}'`,
      };
    }
    return {
      ok: true,
      actor: {
        ...auth.actor,
        spaceRole: memberRole,
      },
    };
  };

  app.get("/api/spaces/:spaceId/room/state", async (c) => {
    const spaceId = c.req.param("spaceId");
    const access = await resolveRoomActorForHttp(c.req.raw, spaceId);
    if (!access.ok) {
      return c.json({ ok: false, error: access.error }, access.status);
    }
    const room = await ctx.roomMgr!.getOrCreateRoomAsync(spaceId);
    return c.json({
      ok: true,
      spaceId,
      snapshotBase64: Buffer.from(room.getYjsStateSnapshot()).toString("base64"),
      awareness: room.listActiveAwareness(),
      approvals: room.listApprovals(),
      pendingDiffPreviews: room.listPendingDiffPreviews(),
    });
  });

  app.post("/api/spaces/:spaceId/room/leases/acquire", async (c) => {
    const spaceId = c.req.param("spaceId");
    const access = await resolveRoomActorForHttp(c.req.raw, spaceId);
    if (!access.ok) {
      return c.json({ ok: false, error: access.error }, access.status);
    }
    const parsedBody = await readJsonObjectBody(c.req);
    if ("error" in parsedBody) {
      return c.json({ ok: false, error: parsedBody.error }, 400);
    }
    const resourceKey =
      typeof parsedBody.body.resourceKey === "string"
        ? parsedBody.body.resourceKey.trim()
        : "";
    if (!resourceKey) {
      return c.json(
        { ok: false, error: "Field 'resourceKey' is required" },
        400,
      );
    }
    const ttlMs =
      typeof parsedBody.body.ttlMs === "number" &&
      Number.isFinite(parsedBody.body.ttlMs)
        ? parsedBody.body.ttlMs
        : undefined;
    const room = await ctx.roomMgr!.getOrCreateRoomAsync(spaceId);
    try {
      const lease = room.acquireLease(access.actor, resourceKey, ttlMs);
      ctx.scheduleRoomPersist(spaceId);
      return c.json({ ok: true, lease }, 201);
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return c.json({ ok: false, error: err.message }, 403);
      }
      if (err instanceof LeaseConflictError) {
        return c.json({ ok: false, error: err.message }, 409);
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/spaces/:spaceId/room/leases/renew", async (c) => {
    const spaceId = c.req.param("spaceId");
    const access = await resolveRoomActorForHttp(c.req.raw, spaceId);
    if (!access.ok) {
      return c.json({ ok: false, error: access.error }, access.status);
    }
    const parsedBody = await readJsonObjectBody(c.req);
    if ("error" in parsedBody) {
      return c.json({ ok: false, error: parsedBody.error }, 400);
    }
    const leaseId =
      typeof parsedBody.body.leaseId === "string"
        ? parsedBody.body.leaseId.trim()
        : "";
    if (!leaseId) {
      return c.json({ ok: false, error: "Field 'leaseId' is required" }, 400);
    }
    const ttlMs =
      typeof parsedBody.body.ttlMs === "number" &&
      Number.isFinite(parsedBody.body.ttlMs)
        ? parsedBody.body.ttlMs
        : undefined;
    const room = await ctx.roomMgr!.getOrCreateRoomAsync(spaceId);
    try {
      const lease = room.renewLease(access.actor, leaseId, ttlMs);
      ctx.scheduleRoomPersist(spaceId);
      return c.json({ ok: true, lease });
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return c.json({ ok: false, error: err.message }, 403);
      }
      if (err instanceof StaleLeaseEpochError) {
        return c.json({ ok: false, error: err.message }, 409);
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/spaces/:spaceId/room/leases/release", async (c) => {
    const spaceId = c.req.param("spaceId");
    const access = await resolveRoomActorForHttp(c.req.raw, spaceId);
    if (!access.ok) {
      return c.json({ ok: false, error: access.error }, access.status);
    }
    const parsedBody = await readJsonObjectBody(c.req);
    if ("error" in parsedBody) {
      return c.json({ ok: false, error: parsedBody.error }, 400);
    }
    const leaseId =
      typeof parsedBody.body.leaseId === "string"
        ? parsedBody.body.leaseId.trim()
        : "";
    if (!leaseId) {
      return c.json({ ok: false, error: "Field 'leaseId' is required" }, 400);
    }
    const room = await ctx.roomMgr!.getOrCreateRoomAsync(spaceId);
    try {
      const released = room.releaseLease(access.actor, leaseId);
      ctx.scheduleRoomPersist(spaceId);
      return c.json({ ok: true, leaseId, released });
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return c.json({ ok: false, error: err.message }, 403);
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/spaces/:spaceId/room/staged-patch", async (c) => {
    const spaceId = c.req.param("spaceId");
    const access = await resolveRoomActorForHttp(c.req.raw, spaceId);
    if (!access.ok) {
      return c.json({ ok: false, error: access.error }, access.status);
    }
    const parsedBody = await readJsonObjectBody(c.req);
    if ("error" in parsedBody) {
      return c.json({ ok: false, error: parsedBody.error }, 400);
    }
    const { body } = parsedBody;
    const path = typeof body.path === "string" ? body.path.trim() : "";
    if (!path) {
      return c.json({ ok: false, error: "Field 'path' is required" }, 400);
    }
    const baseRevision =
      typeof body.baseRevision === "number" ? body.baseRevision : 0;
    const headRevision =
      typeof body.headRevision === "number" ? body.headRevision : baseRevision;
    const unifiedDiff =
      typeof body.unifiedDiff === "string" ? body.unifiedDiff : "";
    const hunks = Array.isArray(body.hunks) ? (body.hunks as DiffHunk[]) : [];
    const room = await ctx.roomMgr!.getOrCreateRoomAsync(spaceId);
    try {
      const result = room.submitStagedPatch({
        actor: access.actor,
        path,
        baseRevision,
        headRevision,
        unifiedDiff,
        hunks,
        ...(typeof body.baseContent === "string"
          ? { baseContent: body.baseContent }
          : {}),
      });
      ctx.scheduleRoomPersist(spaceId);
      return c.json({ ok: true, path, ...result });
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return c.json({ ok: false, error: err.message }, 403);
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/spaces/:spaceId/room/conflicts/:previewId/resolve", async (c) => {
    const spaceId = c.req.param("spaceId");
    const previewId = c.req.param("previewId");
    const access = await resolveRoomActorForHttp(c.req.raw, spaceId);
    if (!access.ok) {
      return c.json({ ok: false, error: access.error }, access.status);
    }
    const parsedBody = await readJsonObjectBody(c.req);
    if ("error" in parsedBody) {
      return c.json({ ok: false, error: parsedBody.error }, 400);
    }
    const resolution = parsedBody.body.resolution;
    if (resolution !== "accept" && resolution !== "discard") {
      return c.json(
        { ok: false, error: "Field 'resolution' must be 'accept' or 'discard'" },
        400,
      );
    }
    const room = await ctx.roomMgr!.getOrCreateRoomAsync(spaceId);
    try {
      const result = room.resolveConflictPreview(
        access.actor,
        previewId,
        resolution,
      );
      ctx.scheduleRoomPersist(spaceId);
      return c.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return c.json({ ok: false, error: err.message }, 403);
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        404,
      );
    }
  });

  app.get("/api/spaces/:spaceId/room/approvals", async (c) => {
    const spaceId = c.req.param("spaceId");
    const access = await resolveRoomActorForHttp(c.req.raw, spaceId);
    if (!access.ok) {
      return c.json({ ok: false, error: access.error }, access.status);
    }
    const room = await ctx.roomMgr!.getOrCreateRoomAsync(spaceId);
    return c.json({ ok: true, spaceId, approvals: room.listApprovals() });
  });

  app.post("/api/spaces/:spaceId/room/approvals", async (c) => {
    const spaceId = c.req.param("spaceId");
    const access = await resolveRoomActorForHttp(c.req.raw, spaceId);
    if (!access.ok) {
      return c.json({ ok: false, error: access.error }, access.status);
    }
    const parsedBody = await readJsonObjectBody(c.req);
    if ("error" in parsedBody) {
      return c.json({ ok: false, error: parsedBody.error }, 400);
    }
    const toolCallId =
      typeof parsedBody.body.toolCallId === "string"
        ? parsedBody.body.toolCallId.trim()
        : "";
    const toolName =
      typeof parsedBody.body.toolName === "string"
        ? parsedBody.body.toolName.trim()
        : "";
    if (!toolCallId || !toolName) {
      return c.json(
        { ok: false, error: "Fields 'toolCallId' and 'toolName' are required" },
        400,
      );
    }
    const args =
      parsedBody.body.args &&
      typeof parsedBody.body.args === "object" &&
      !Array.isArray(parsedBody.body.args)
        ? (parsedBody.body.args as Record<string, unknown>)
        : {};
    const room = await ctx.roomMgr!.getOrCreateRoomAsync(spaceId);
    try {
      room.assertWritePermission(access.actor, "enqueue approval");
      const approvalId = room.enqueueApproval({
        toolCallId,
        toolName,
        args,
        requestedByActorId: access.actor.actorId,
        actor: access.actor,
      });
      ctx.scheduleRoomPersist(spaceId);
      return c.json(
        { ok: true, approvalId, approval: room.getApproval(approvalId) },
        201,
      );
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return c.json({ ok: false, error: err.message }, 403);
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.post("/api/spaces/:spaceId/room/approvals/:approvalId/resolve", async (c) => {
    const spaceId = c.req.param("spaceId");
    const approvalId = c.req.param("approvalId");
    const access = await resolveRoomActorForHttp(c.req.raw, spaceId);
    if (!access.ok) {
      return c.json({ ok: false, error: access.error }, access.status);
    }
    const parsedBody = await readJsonObjectBody(c.req);
    if ("error" in parsedBody) {
      return c.json({ ok: false, error: parsedBody.error }, 400);
    }
    const decision = parsedBody.body.decision;
    if (decision !== "allow" && decision !== "deny") {
      return c.json(
        { ok: false, error: "Field 'decision' must be 'allow' or 'deny'" },
        400,
      );
    }
    const room = await ctx.roomMgr!.getOrCreateRoomAsync(spaceId);
    try {
      const approval = room.resolveApproval(access.actor, approvalId, decision);
      ctx.scheduleRoomPersist(spaceId);
      return c.json({ ok: true, approval });
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return c.json({ ok: false, error: err.message }, 403);
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        404,
      );
    }
  });
}

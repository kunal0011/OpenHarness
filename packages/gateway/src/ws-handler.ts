import { resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import {
  isValidSpaceRole,
  type ChannelSource,
  type DiffHunk,
  type HarnessEvent,
  type RewindScope,
  type SessionId,
} from "@harness/core";
import { SpaceSandboxUnavailableError } from "@harness/sandbox";
import {
  ForbiddenError,
  UnauthorizedError,
  type ActorIdentity,
} from "./auth-middleware";
import {
  applyDiffHunkResolutions,
  isValidApprovalMode,
  isValidPermissionDecision,
  isValidQueueMode,
  isValidRewindScope,
  type GatewayContext,
  type WsClientData,
} from "./gateway-types";
import {
  cleanupPtyClient,
  handlePtyWsMessage,
  openPtySession,
} from "./pty-handler";
import {
  LeaseConflictError,
  MAX_YJS_UPDATE_BYTES,
  StaleLeaseEpochError,
  type AwarenessPresence,
  type RoomManager,
} from "./room-actor";
import { writeWorkspaceFile } from "./workspace-api";

export const MAX_WS_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const MAX_WS_REPLAY_BUFFER = 2_000;

function isDeltaEvent(event: Record<string, unknown> | undefined): boolean {
  const t = event?.type;
  return t === "item.delta" || t === "text.delta" || t === "thinking.delta";
}

export function safeWsSend(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
  payload: string | Record<string, unknown>,
): boolean {
  if (!ctx.wsClients.has(ws)) {
    return false;
  }
  const buffered =
    typeof ws.getBufferedAmount === "function" ? ws.getBufferedAmount() : 0;
  if (buffered > MAX_WS_BACKPRESSURE_BYTES * 2) {
    try {
      ws.close(1008, "Slow consumer backpressure exceeded");
    } catch {
      // Ignore
    }
    return false;
  }
  if (
    buffered > MAX_WS_BACKPRESSURE_BYTES &&
    typeof payload === "object" &&
    payload.type === "event" &&
    isDeltaEvent(payload.event as Record<string, unknown> | undefined)
  ) {
    return false;
  }
  try {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    ws.send(data);
    return true;
  } catch {
    return false;
  }
}

export function dispatchLiveEventToStreams(
  ctx: GatewayContext,
  eventId: number,
  event: HarnessEvent,
): void {
  const seq =
    typeof event.seq === "number" && Number.isFinite(event.seq)
      ? event.seq
      : undefined;

  for (const stream of Array.from(ctx.sseStreams)) {
    if (!stream.isServiceAdmin && stream.sessionId === undefined) {
      continue;
    }
    if (
      stream.sessionId !== undefined &&
      stream.sessionId !== event.sessionId
    ) {
      continue;
    }
    if (stream.replaying) {
      stream.pendingBuffer ??= [];
      if (stream.pendingBuffer.length < MAX_WS_REPLAY_BUFFER) {
        stream.pendingBuffer.push({ eventId, seq, event });
      }
      continue;
    }
    stream.sendEvent(eventId, event);
  }

  for (const ws of Array.from(ctx.wsClients)) {
    if (ws.data.kind === "pty") {
      continue;
    }
    if (!ws.data.isServiceAdmin && ws.data.sessionId === undefined) {
      continue;
    }
    if (
      ws.data.sessionId !== undefined &&
      ws.data.sessionId !== event.sessionId
    ) {
      continue;
    }
    if (ws.data.replaying) {
      ws.data.pendingReplayBuffer ??= [];
      if (ws.data.pendingReplayBuffer.length < MAX_WS_REPLAY_BUFFER) {
        ws.data.pendingReplayBuffer.push({ eventId, seq, event });
      }
      continue;
    }
    if (
      ws.data.lastSentEventId !== undefined &&
      eventId <= ws.data.lastSentEventId
    ) {
      continue;
    }
    if (
      seq !== undefined &&
      ws.data.sessionId !== undefined &&
      ws.data.lastSentSeq !== undefined &&
      seq <= ws.data.lastSentSeq
    ) {
      continue;
    }
    ws.data.lastSentEventId = eventId;
    if (seq !== undefined && ws.data.sessionId !== undefined) {
      ws.data.lastSentSeq = seq;
    }
    safeWsSend(ctx, ws, {
      type: "event",
      eventId,
      ...(seq !== undefined ? { seq } : {}),
      event,
    });
  }
}

async function replayWsEvents(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
  sessionId: SessionId | undefined,
  lastEventId: number,
): Promise<number> {
  if (!ws.data.isServiceAdmin && !ws.data.actor) {
    return 0;
  }
  const missed = await ctx.getEventsSince(sessionId, lastEventId);
  let sentCount = 0;
  const sessionAccessCache = new Map<string, boolean>();
  for (const entry of missed) {
    if (!ws.data.isServiceAdmin) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) {
        continue;
      }
      let allowed = sessionAccessCache.get(entry.sessionId);
      if (allowed === undefined) {
        allowed = await ctx.canAccessSessionId(
          { actor: ws.data.actor!, isServiceAdmin: false },
          entry.sessionId,
          "read",
          false,
        );
        sessionAccessCache.set(entry.sessionId, allowed);
      }
      if (!allowed) {
        continue;
      }
    }
    if (
      ws.data.lastSentEventId !== undefined &&
      entry.eventId <= ws.data.lastSentEventId
    ) {
      continue;
    }
    ws.data.lastSentEventId = entry.eventId;
    if (entry.seq !== undefined && sessionId !== undefined) {
      ws.data.lastSentSeq = Math.max(ws.data.lastSentSeq ?? 0, entry.seq);
    }
    if (
      safeWsSend(ctx, ws, {
        type: "event",
        eventId: entry.eventId,
        ...(entry.seq !== undefined ? { seq: entry.seq } : {}),
        event: entry.event,
      })
    ) {
      sentCount += 1;
    }
  }
  return sentCount;
}

async function replayWsEventsSinceSeq(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
  sessionId: SessionId,
  sinceSeq: number,
): Promise<{
  replayedCount: number;
  gap: boolean;
  minSeq: number | null;
  maxSeq: number;
}> {
  const minSeq = await ctx.getMinSessionSeq(sessionId);
  const maxSeq = await ctx.getMaxSessionSeq(sessionId);
  if (sinceSeq > 0 && minSeq !== null && sinceSeq < minSeq - 1) {
    return { replayedCount: 0, gap: true, minSeq, maxSeq };
  }
  const missed = await ctx.listEventsSinceSeqForSession(
    sessionId,
    sinceSeq,
    ctx.maxReplayEvents > 0 ? ctx.maxReplayEvents : 500,
  );
  let sentCount = 0;
  for (const entry of missed) {
    const seq = entry.seq ?? entry.eventId;
    if (ws.data.lastSentSeq !== undefined && seq <= ws.data.lastSentSeq) {
      continue;
    }
    ws.data.lastSentSeq = seq;
    ws.data.lastSentEventId = Math.max(ws.data.lastSentEventId ?? 0, entry.eventId);
    if (
      safeWsSend(ctx, ws, {
        type: "event",
        eventId: entry.eventId,
        seq,
        event: entry.event,
      })
    ) {
      sentCount += 1;
    }
  }
  return { replayedCount: sentCount, gap: false, minSeq, maxSeq };
}

function flushPendingWsReplayBuffer(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
): void {
  const pending = ws.data.pendingReplayBuffer;
  ws.data.replaying = false;
  ws.data.pendingReplayBuffer = undefined;
  if (!pending || pending.length === 0) return;
  for (const item of pending) {
    if (
      ws.data.lastSentEventId !== undefined &&
      item.eventId <= ws.data.lastSentEventId
    ) {
      continue;
    }
    if (
      item.seq !== undefined &&
      ws.data.sessionId !== undefined &&
      ws.data.lastSentSeq !== undefined &&
      item.seq <= ws.data.lastSentSeq
    ) {
      continue;
    }
    ws.data.lastSentEventId = item.eventId;
    if (item.seq !== undefined && ws.data.sessionId !== undefined) {
      ws.data.lastSentSeq = item.seq;
    }
    safeWsSend(ctx, ws, {
      type: "event",
      eventId: item.eventId,
      ...(item.seq !== undefined ? { seq: item.seq } : {}),
      event: item.event,
    });
  }
}

export function handleWsOpen(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
): void {
  // Register live listener FIRST before awaiting any async replay catchup
  ctx.wsClients.add(ws);
  if (ws.data.kind === "pty") {
    openPtySession(ctx, ws, (target, data) => safeWsSend(ctx, target, data));
    return;
  }

  const needsSeqReplay =
    ws.data.sinceSeq !== undefined && ws.data.sessionId !== undefined;
  const needsLegacyStorageReplay =
    !needsSeqReplay &&
    ws.data.lastEventId !== undefined &&
    (ws.data.isServiceAdmin || ws.data.sessionId !== undefined);

  if (needsSeqReplay || needsLegacyStorageReplay) {
    ws.data.replaying = true;
    ws.data.pendingReplayBuffer = [];
  }

  if (ws.data.lastEventId === undefined) {
    ws.data.lastSentEventId = ctx.nextEventId - 1;
  } else {
    ws.data.lastSentEventId = ws.data.lastEventId;
  }
  if (ws.data.sinceSeq !== undefined) {
    ws.data.lastSentSeq = ws.data.sinceSeq;
  }

  safeWsSend(ctx, ws, {
    type: "connected",
    clientId: ws.data.clientId,
    sessionId: ws.data.sessionId ?? null,
  });

  if (needsSeqReplay && ws.data.sessionId) {
    void replayWsEventsSinceSeq(ctx, ws, ws.data.sessionId, ws.data.sinceSeq!)
      .then((res) => {
        if (res.gap) {
          safeWsSend(ctx, ws, {
            type: "room.replay_gap",
            sessionId: ws.data.sessionId,
            sinceSeq: ws.data.sinceSeq,
            minSeq: res.minSeq,
            maxSeq: res.maxSeq,
          });
        }
      })
      .finally(() => {
        flushPendingWsReplayBuffer(ctx, ws);
      });
    return;
  }

  if (ws.data.lastEventId !== undefined) {
    if (!ws.data.isServiceAdmin && ws.data.sessionId === undefined) {
      // Non-admin WS clients without a bound sessionId never receive unfiltered replay.
      return;
    }
    void replayWsEvents(ctx, ws, ws.data.sessionId, ws.data.lastEventId).finally(
      () => {
        flushPendingWsReplayBuffer(ctx, ws);
      },
    );
    return;
  }
}

export function handleWsClose(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
): void {
  cleanupPtyClient(ctx, ws);
  ctx.wsClients.delete(ws);
}

async function requireWsSessionAccess(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
  sessionId: SessionId,
  required: "read" | "write" | "approve" | "manage" = "write",
  allowUncreated = false,
  rpcMeta: Record<string, unknown> = {},
): Promise<boolean> {
  if (ws.data.isServiceAdmin) {
    return true;
  }
  if (!ws.data.actor) {
    safeWsSend(ctx, ws, {
      ...rpcMeta,
      type: "error",
      code: "FORBIDDEN",
      status: 403,
      message: "Forbidden",
    });
    return false;
  }
  const allowed = await ctx.canAccessSessionId(
    { actor: ws.data.actor, isServiceAdmin: false },
    sessionId,
    required,
    allowUncreated,
  );
  if (!allowed) {
    safeWsSend(ctx, ws, {
      ...rpcMeta,
      type: "error",
      code: "FORBIDDEN",
      status: 403,
      message: "Forbidden",
    });
    return false;
  }
  return true;
}

async function requireJoinedRoom(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
  frameSpaceId: unknown,
  rpcMeta: Record<string, unknown> = {},
): Promise<{
  spaceId: string;
  actor: ActorIdentity;
  room: ReturnType<RoomManager["getOrCreateRoom"]>;
} | null> {
  if (!ctx.roomMgr) {
    safeWsSend(ctx, ws, {
      ...rpcMeta,
      type: "error",
      message: "RoomManager is not configured",
    });
    return null;
  }
  const spaceId =
    typeof frameSpaceId === "string" && frameSpaceId.trim()
      ? frameSpaceId.trim()
      : ws.data.roomSpaceId;
  if (!spaceId || !ws.data.actor || ws.data.roomSpaceId !== spaceId) {
    safeWsSend(ctx, ws, {
      ...rpcMeta,
      type: "error",
      code: "UNAUTHORIZED",
      status: 401,
      message: "WebSocket client must join the room before mutating state",
    });
    return null;
  }
  const room = await ctx.roomMgr.getOrCreateRoomAsync(spaceId);
  return { spaceId, actor: ws.data.actor, room };
}

function broadcastRoomFrame(
  ctx: GatewayContext,
  spaceId: string,
  payload: Record<string, unknown>,
  excludeWs?: ServerWebSocket<WsClientData>,
): void {
  const encoded = JSON.stringify(payload);
  for (const client of ctx.wsClients) {
    if (client === excludeWs) continue;
    if (client.data.roomSpaceId === spaceId) {
      safeWsSend(ctx, client, encoded);
    }
  }
}

function sendRoomWsError(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
  err: unknown,
  rpcMeta: Record<string, unknown> = {},
): void {
  if (err instanceof UnauthorizedError) {
    safeWsSend(ctx, ws, {
      ...rpcMeta,
      type: "error",
      code: "UNAUTHORIZED",
      status: 401,
      message: err.message,
    });
    return;
  }
  if (err instanceof ForbiddenError) {
    safeWsSend(ctx, ws, {
      ...rpcMeta,
      type: "error",
      code: "FORBIDDEN",
      status: 403,
      message: err.message,
    });
    return;
  }
  if (
    err instanceof LeaseConflictError ||
    err instanceof StaleLeaseEpochError
  ) {
    safeWsSend(ctx, ws, {
      ...rpcMeta,
      type: "error",
      code: "CONFLICT",
      status: 409,
      message: err.message,
    });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  const status = message.includes("maximum allowed size") ? 413 : 400;
  safeWsSend(ctx, ws, {
    ...rpcMeta,
    type: "error",
    status,
    message,
  });
}

export async function handleWsMessage(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
  raw: string | Buffer,
): Promise<void> {
  if (ws.data.kind === "pty") {
    await handlePtyWsMessage(ctx, ws, raw, (target, data) =>
      safeWsSend(ctx, target, data),
    );
    return;
  }

  let frame: Record<string, unknown>;
  try {
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      safeWsSend(ctx, ws, { type: "error", message: "Invalid frame" });
      return;
    }
    frame = parsed as Record<string, unknown>;
  } catch {
    safeWsSend(ctx, ws, { type: "error", message: "Malformed JSON" });
    return;
  }

  const rpcMeta: Record<string, unknown> =
    typeof frame.rpcId === "string" ? { rpcId: frame.rpcId } : {};

  switch (frame.type) {
    case "ping": {
      safeWsSend(ctx, ws, { ...rpcMeta, type: "pong", timestamp: Date.now() });
      return;
    }

    case "subscribe": {
      const targetSessionId =
        typeof frame.sessionId === "string" && frame.sessionId.length > 0
          ? frame.sessionId
          : undefined;
      if (targetSessionId) {
        if (
          !(await requireWsSessionAccess(
            ctx,
            ws,
            targetSessionId,
            "read",
            false,
            rpcMeta,
          ))
        ) {
          return;
        }
      }
      ws.data.sessionId = targetSessionId;
      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "subscribed",
        sessionId: ws.data.sessionId ?? null,
      });
      return;
    }

    case "room.resume": {
      const hasSinceSeq =
        typeof frame.sinceSeq === "number" &&
        Number.isFinite(frame.sinceSeq) &&
        frame.sinceSeq >= 0;
      const hasLastEventId =
        typeof frame.lastEventId === "number" &&
        Number.isFinite(frame.lastEventId) &&
        frame.lastEventId >= 0;
      if (!hasSinceSeq && !hasLastEventId) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message:
            "room.resume requires non-negative numeric lastEventId or sinceSeq",
        });
        return;
      }
      const effectiveSessionId =
        typeof frame.sessionId === "string" && frame.sessionId.length > 0
          ? frame.sessionId
          : ws.data.sessionId;
      if (!ws.data.isServiceAdmin) {
        if (!effectiveSessionId) {
          safeWsSend(ctx, ws, {
            ...rpcMeta,
            type: "error",
            code: "FORBIDDEN",
            status: 403,
            message: "Forbidden",
          });
          return;
        }
        if (
          !(await requireWsSessionAccess(
            ctx,
            ws,
            effectiveSessionId,
            "read",
            false,
            rpcMeta,
          ))
        ) {
          return;
        }
      }
      if (typeof frame.sessionId === "string" && frame.sessionId.length > 0) {
        ws.data.sessionId = frame.sessionId;
      }
      if (hasSinceSeq && effectiveSessionId) {
        const res = await replayWsEventsSinceSeq(
          ctx,
          ws,
          effectiveSessionId,
          frame.sinceSeq as number,
        );
        if (res.gap) {
          safeWsSend(ctx, ws, {
            ...rpcMeta,
            type: "room.replay_gap",
            sessionId: effectiveSessionId,
            sinceSeq: frame.sinceSeq,
            minSeq: res.minSeq,
            maxSeq: res.maxSeq,
          });
          return;
        }
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "room.resumed",
          sinceSeq: frame.sinceSeq,
          replayedCount: res.replayedCount,
          sessionId: effectiveSessionId,
        });
        return;
      }
      const lastEventId = frame.lastEventId as number;
      ws.data.lastSentEventId = lastEventId;
      const replayedCount = await replayWsEvents(
        ctx,
        ws,
        effectiveSessionId,
        lastEventId,
      );
      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "room.resumed",
        lastEventId,
        replayedCount,
        sessionId: effectiveSessionId ?? null,
      });
      return;
    }

    case "permission.response": {
      const requestId =
        typeof frame.requestId === "string" ? frame.requestId : "";
      const decision = frame.decision;
      if (!requestId || !isValidPermissionDecision(decision)) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message:
            "permission.response requires string requestId and decision ('allow' | 'ask' | 'deny')",
        });
        return;
      }
      const pending = ctx.pendingPermissions.get(requestId);
      if (
        pending &&
        !(await requireWsSessionAccess(
          ctx,
          ws,
          pending.sessionId,
          "approve",
          false,
          rpcMeta,
        ))
      ) {
        return;
      }
      const rawScope = typeof frame.scope === "string" ? frame.scope : undefined;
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
        typeof frame.rulePattern === "string" ? frame.rulePattern : undefined;
      const resolved = ctx.resolvePermission(requestId, decision, {
        scope,
        rulePattern,
      });
      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "permission.ack",
        requestId,
        resolved,
      });
      return;
    }

    case "turn.submit": {
      const sessionId =
        typeof frame.sessionId === "string" ? frame.sessionId : "";
      const input = typeof frame.input === "string" ? frame.input : "";
      if (!sessionId || !input.trim()) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "turn.submit requires non-empty sessionId and input",
        });
        return;
      }
      if (
        !(await requireWsSessionAccess(
          ctx,
          ws,
          sessionId,
          "write",
          true,
          rpcMeta,
        ))
      ) {
        return;
      }
      const channel: ChannelSource =
        typeof frame.channel === "string"
          ? (frame.channel as ChannelSource)
          : "web";
      if (!ws.data.isServiceAdmin && ws.data.actor) {
        await ctx.ensureSessionRecord(sessionId, channel, undefined, {
          ownerUserId: ws.data.actor.userId,
        });
      }
      try {
        const result = await ctx.dispatchTurn({
          sessionId,
          input,
          turnId: typeof frame.turnId === "string" ? frame.turnId : undefined,
          channel,
          mode: isValidQueueMode(frame.mode) ? frame.mode : "followUp",
          ...(typeof frame.autoCheckpoints === "boolean"
            ? { autoCheckpoints: frame.autoCheckpoints }
            : {}),
        });
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "turn.result",
          sessionId,
          result,
        });
      } catch (err) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          ...(err instanceof SpaceSandboxUnavailableError
            ? { code: "CLOUD_SANDBOX_UNAVAILABLE" }
            : {}),
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    case "mode.set": {
      if (!isValidApprovalMode(frame.mode)) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message:
            "mode.set requires mode ('manual' | 'agent_auto' | 'classifier_auto' | 'full_auto')",
        });
        return;
      }
      const sessionId =
        typeof frame.sessionId === "string"
          ? frame.sessionId
          : ws.data.sessionId;
      if (!ws.data.isServiceAdmin) {
        if (
          !sessionId ||
          !(await requireWsSessionAccess(
            ctx,
            ws,
            sessionId,
            "write",
            false,
            rpcMeta,
          ))
        ) {
          return;
        }
      }
      const reason = typeof frame.reason === "string" ? frame.reason : undefined;
      try {
        const mode = ctx.setApprovalMode(frame.mode, sessionId, reason);
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "mode.result",
          ok: true,
          mode,
          sessionId: sessionId ?? null,
        });
      } catch (err) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    case "model.set": {
      const modelId = typeof frame.modelId === "string" ? frame.modelId : "";
      if (!modelId.trim()) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "model.set requires non-empty string modelId",
        });
        return;
      }
      const sessionId =
        typeof frame.sessionId === "string"
          ? frame.sessionId
          : ws.data.sessionId;
      if (!ws.data.isServiceAdmin) {
        if (
          !sessionId ||
          !(await requireWsSessionAccess(
            ctx,
            ws,
            sessionId,
            "write",
            false,
            rpcMeta,
          ))
        ) {
          return;
        }
      }
      try {
        const res = ctx.setModel(modelId, sessionId);
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "model.result",
          ok: true,
          modelId: res.modelId,
          sessionId: sessionId ?? null,
        });
      } catch (err) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    case "checkpoint.list": {
      if (!ctx.checkpointMgr) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "CheckpointManager is not configured",
        });
        return;
      }
      const sessionId =
        typeof frame.sessionId === "string"
          ? frame.sessionId
          : ws.data.sessionId;
      if (!sessionId) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "checkpoint.list requires sessionId",
        });
        return;
      }
      if (
        !(await requireWsSessionAccess(
          ctx,
          ws,
          sessionId,
          "read",
          false,
          rpcMeta,
        ))
      ) {
        return;
      }
      const checkpoints = await ctx.checkpointMgr.listCheckpoints(sessionId);
      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "checkpoint.list.result",
        ok: true,
        sessionId,
        checkpoints,
      });
      return;
    }

    case "checkpoint.rewind": {
      if (!ctx.checkpointMgr) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "CheckpointManager is not configured",
        });
        return;
      }
      const sessionId =
        typeof frame.sessionId === "string"
          ? frame.sessionId
          : ws.data.sessionId;
      const checkpointId =
        typeof frame.checkpointId === "string"
          ? frame.checkpointId
          : typeof frame.targetCheckpointId === "string"
            ? frame.targetCheckpointId
            : "";
      if (!sessionId || !checkpointId) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "checkpoint.rewind requires sessionId and checkpointId",
        });
        return;
      }
      if (
        !(await requireWsSessionAccess(
          ctx,
          ws,
          sessionId,
          "write",
          false,
          rpcMeta,
        ))
      ) {
        return;
      }
      const scope: RewindScope = isValidRewindScope(frame.scope)
        ? frame.scope
        : "both";
      const result = await ctx.checkpointMgr.rewind(
        sessionId,
        checkpointId,
        scope,
      );
      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "checkpoint.rewind.result",
        ok: result.ok,
        result,
      });
      return;
    }

    case "diff.hunk_resolve": {
      const sessionId =
        typeof frame.sessionId === "string" && frame.sessionId.length > 0
          ? frame.sessionId
          : ws.data.sessionId;
      const path = typeof frame.path === "string" ? frame.path : "";
      const hunkId = typeof frame.hunkId === "string" ? frame.hunkId : "";
      const resolution = frame.resolution;
      const comment =
        typeof frame.comment === "string" ? frame.comment : undefined;
      if (
        !sessionId ||
        !path ||
        !hunkId ||
        (resolution !== "accepted" && resolution !== "rejected") ||
        (frame.comment !== undefined && typeof frame.comment !== "string")
      ) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message:
            "diff.hunk_resolve requires sessionId, path, hunkId, and resolution ('accepted' | 'rejected')",
        });
        return;
      }
      if (
        !(await requireWsSessionAccess(
          ctx,
          ws,
          sessionId,
          "write",
          false,
          rpcMeta,
        ))
      ) {
        return;
      }
      let diskApplied = false;
      if (typeof frame.before === "string" && Array.isArray(frame.hunks)) {
        const session = await ctx.getSessionRecord(sessionId);
        const cloudSandbox = ctx.cloudSessionSandboxes.get(sessionId);
        const activeRoot =
          session?.workspaceDir ?? ctx.workspaceDir ?? process.cwd();
        const updatedHunks: DiffHunk[] = (frame.hunks as DiffHunk[]).map((h) =>
          h.id === hunkId ? { ...h, status: resolution } : h,
        );
        const resolvedContent = applyDiffHunkResolutions(
          frame.before,
          updatedHunks,
        );
        try {
          if (cloudSandbox) {
            await cloudSandbox.writeFile(path, resolvedContent);
            diskApplied = true;
          } else if (session?.metadata?.environment !== "cloud") {
            const saved = await writeWorkspaceFile(
              activeRoot,
              path,
              resolvedContent,
            );
            diskApplied = true;
            ctx.fileTimeInstance?.invalidatePaths(sessionId, [
              saved.path,
              resolve(activeRoot, saved.path),
            ]);
          }
        } catch {
          // PathGuard/workspace errors leave disk untouched while keeping event semantics
        }
      }
      await ctx.hydrateSessionSeq(sessionId);
      ctx.eventBus.emit({
        type: "diff.hunk_resolved",
        sessionId,
        path,
        hunkId,
        resolution,
        ...(comment !== undefined ? { comment } : {}),
        timestamp: Date.now(),
      });
      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "diff.hunk_resolved.ack",
        ok: true,
        sessionId,
        path,
        hunkId,
        resolution,
        diskApplied,
        ...(comment !== undefined ? { comment } : {}),
      });
      return;
    }

    case "canvas.rpc": {
      if (!ctx.appBridgeHostInstance) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "AppBridgeHost is not configured",
        });
        return;
      }
      if (!ws.data.isServiceAdmin) {
        const targetSessionId =
          typeof frame.sessionId === "string" && frame.sessionId.trim()
            ? frame.sessionId.trim()
            : ws.data.sessionId;
        if (!targetSessionId) {
          safeWsSend(ctx, ws, {
            ...rpcMeta,
            type: "error",
            code: "FORBIDDEN",
            status: 403,
            message: "Forbidden",
          });
          return;
        }
        if (
          !(await requireWsSessionAccess(
            ctx,
            ws,
            targetSessionId,
            "write",
            false,
            rpcMeta,
          ))
        ) {
          return;
        }
      }
      const canvasId = typeof frame.canvasId === "string" ? frame.canvasId : "";
      if (!canvasId || !("frame" in frame)) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "canvas.rpc requires canvasId and frame",
        });
        return;
      }
      const response = await ctx.appBridgeHostInstance.handleMessage(
        canvasId,
        frame.frame,
      );
      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "canvas.rpc_result",
        canvasId,
        response,
      });
      return;
    }

    case "room.join": {
      if (!ctx.roomMgr) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "RoomManager is not configured",
        });
        return;
      }
      const spaceId =
        typeof frame.spaceId === "string" ? frame.spaceId.trim() : "";
      if (!spaceId) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "room.join requires non-empty spaceId",
        });
        return;
      }
      if (ctx.cloudMode && !ctx.authMiddlewareInstance) {
        sendRoomWsError(
          ctx,
          ws,
          new UnauthorizedError("Cloud room.join requires AuthMiddleware"),
          rpcMeta,
        );
        return;
      }

      let actor: ActorIdentity;
      if (ctx.authMiddlewareInstance) {
        const authHeader =
          typeof frame.authorization === "string"
            ? frame.authorization
            : typeof frame.token === "string"
              ? `Bearer ${frame.token}`
              : ws.data.rawBearerToken
                ? `Bearer ${ws.data.rawBearerToken}`
                : undefined;
        try {
          actor = await ctx.authMiddlewareInstance.authenticateBearer(
            authHeader,
            spaceId,
          );
        } catch (err) {
          sendRoomWsError(ctx, ws, err, rpcMeta);
          return;
        }
      } else if (frame.actor && typeof frame.actor === "object") {
        const rawActor = frame.actor as Record<string, unknown>;
        const actorId =
          typeof rawActor.actorId === "string"
            ? rawActor.actorId
            : ws.data.clientId;
        const userId =
          typeof rawActor.userId === "string" ? rawActor.userId : actorId;
        const spaceRole = isValidSpaceRole(rawActor.spaceRole)
          ? rawActor.spaceRole
          : "viewer";
        actor = {
          actorId,
          actorType: rawActor.actorType === "agent" ? "agent" : "human",
          userId,
          spaceRole,
        };
      } else {
        actor = {
          actorId: ws.data.clientId,
          actorType: "human",
          userId: ws.data.clientId,
          spaceRole: "owner",
        };
      }

      const room = await ctx.roomMgr.getOrCreateRoomAsync(spaceId);
      ws.data.roomSpaceId = spaceId;
      ws.data.actor = actor;

      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "room.joined",
        spaceId,
        actor,
        snapshot: Array.from(room.getYjsStateSnapshot()),
        awareness: room.listActiveAwareness(),
        approvals: room.listApprovals(),
        pendingDiffPreviews: room.listPendingDiffPreviews(),
      });
      return;
    }

    case "room.yjs_update": {
      const joined = await requireJoinedRoom(ctx, ws, frame.spaceId, rpcMeta);
      if (!joined) return;

      let updateBytes: Uint8Array | null = null;
      if (Array.isArray(frame.update)) {
        if (frame.update.length > MAX_YJS_UPDATE_BYTES) {
          safeWsSend(ctx, ws, {
            ...rpcMeta,
            type: "error",
            status: 413,
            message: `Yjs update exceeds maximum allowed size (${MAX_YJS_UPDATE_BYTES} bytes)`,
          });
          return;
        }
        updateBytes = Uint8Array.from(
          frame.update.filter((n): n is number => typeof n === "number"),
        );
      } else if (typeof frame.update === "string") {
        updateBytes = new Uint8Array(Buffer.from(frame.update, "base64"));
      }
      if (!updateBytes) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "room.yjs_update requires update (number[] or base64 string)",
        });
        return;
      }

      try {
        const result = joined.room.applyYjsUpdate(joined.actor, updateBytes);
        ctx.scheduleRoomPersist(joined.spaceId);
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "room.yjs_ack",
          spaceId: joined.spaceId,
          applied: result.applied,
          stateVector: Array.from(result.stateVector),
        });
        broadcastRoomFrame(
          ctx,
          joined.spaceId,
          {
            type: "room.yjs_updated",
            spaceId: joined.spaceId,
            actorId: joined.actor.actorId,
            update: Array.from(updateBytes),
          },
          ws,
        );
      } catch (err) {
        sendRoomWsError(ctx, ws, err, rpcMeta);
      }
      return;
    }

    case "room.awareness": {
      const joined = await requireJoinedRoom(ctx, ws, frame.spaceId, rpcMeta);
      if (!joined) return;
      const rawPresence = frame.presence;
      if (
        !rawPresence ||
        typeof rawPresence !== "object" ||
        Array.isArray(rawPresence)
      ) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "room.awareness requires presence object",
        });
        return;
      }
      const entry = joined.room.updateAwareness(
        joined.actor,
        rawPresence as AwarenessPresence,
      );
      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "room.awareness_ack",
        spaceId: joined.spaceId,
        entry,
      });
      broadcastRoomFrame(
        ctx,
        joined.spaceId,
        {
          type: "room.awareness_updated",
          spaceId: joined.spaceId,
          entry,
        },
        ws,
      );
      return;
    }

    case "room.lease_acquire": {
      const joined = await requireJoinedRoom(ctx, ws, frame.spaceId, rpcMeta);
      if (!joined) return;
      const resourceKey =
        typeof frame.resourceKey === "string" ? frame.resourceKey.trim() : "";
      if (!resourceKey) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "room.lease_acquire requires non-empty resourceKey",
        });
        return;
      }
      const ttlMs =
        typeof frame.ttlMs === "number" && Number.isFinite(frame.ttlMs)
          ? frame.ttlMs
          : undefined;
      try {
        const lease = joined.room.acquireLease(joined.actor, resourceKey, ttlMs);
        ctx.scheduleRoomPersist(joined.spaceId);
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "room.lease_acquired",
          spaceId: joined.spaceId,
          lease,
        });
      } catch (err) {
        sendRoomWsError(ctx, ws, err, rpcMeta);
      }
      return;
    }

    case "room.lease_renew": {
      const joined = await requireJoinedRoom(ctx, ws, frame.spaceId, rpcMeta);
      if (!joined) return;
      const leaseId =
        typeof frame.leaseId === "string" ? frame.leaseId.trim() : "";
      if (!leaseId) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "room.lease_renew requires non-empty leaseId",
        });
        return;
      }
      const ttlMs =
        typeof frame.ttlMs === "number" && Number.isFinite(frame.ttlMs)
          ? frame.ttlMs
          : undefined;
      try {
        const lease = joined.room.renewLease(joined.actor, leaseId, ttlMs);
        ctx.scheduleRoomPersist(joined.spaceId);
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "room.lease_renewed",
          spaceId: joined.spaceId,
          lease,
        });
      } catch (err) {
        sendRoomWsError(ctx, ws, err, rpcMeta);
      }
      return;
    }

    case "room.lease_release": {
      const joined = await requireJoinedRoom(ctx, ws, frame.spaceId, rpcMeta);
      if (!joined) return;
      const leaseId =
        typeof frame.leaseId === "string" ? frame.leaseId.trim() : "";
      if (!leaseId) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "room.lease_release requires non-empty leaseId",
        });
        return;
      }
      try {
        const released = joined.room.releaseLease(joined.actor, leaseId);
        ctx.scheduleRoomPersist(joined.spaceId);
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "room.lease_released",
          spaceId: joined.spaceId,
          leaseId,
          released,
        });
      } catch (err) {
        sendRoomWsError(ctx, ws, err, rpcMeta);
      }
      return;
    }

    case "room.staged_patch": {
      const joined = await requireJoinedRoom(ctx, ws, frame.spaceId, rpcMeta);
      if (!joined) return;
      const path = typeof frame.path === "string" ? frame.path.trim() : "";
      const baseRevision =
        typeof frame.baseRevision === "number" ? frame.baseRevision : 0;
      const headRevision =
        typeof frame.headRevision === "number" ? frame.headRevision : baseRevision;
      const unifiedDiff =
        typeof frame.unifiedDiff === "string" ? frame.unifiedDiff : "";
      const hunks = Array.isArray(frame.hunks) ? (frame.hunks as DiffHunk[]) : [];
      if (!path) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "room.staged_patch requires non-empty path",
        });
        return;
      }
      try {
        const res = joined.room.submitStagedPatch({
          actor: joined.actor,
          path,
          baseRevision,
          headRevision,
          unifiedDiff,
          hunks,
          ...(typeof frame.baseContent === "string"
            ? { baseContent: frame.baseContent }
            : {}),
        });
        ctx.scheduleRoomPersist(joined.spaceId);
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "room.staged_patch_result",
          spaceId: joined.spaceId,
          path,
          ...res,
        });
        broadcastRoomFrame(
          ctx,
          joined.spaceId,
          {
            type: "room.staged_patch_result",
            spaceId: joined.spaceId,
            path,
            ...res,
          },
          ws,
        );
      } catch (err) {
        sendRoomWsError(ctx, ws, err, rpcMeta);
      }
      return;
    }

    case "room.conflict_resolve":
    case "room.resolve_conflict": {
      const joined = await requireJoinedRoom(ctx, ws, frame.spaceId, rpcMeta);
      if (!joined) return;
      const previewId =
        typeof frame.previewId === "string" ? frame.previewId.trim() : "";
      const resolution = frame.resolution;
      if (!previewId || (resolution !== "accept" && resolution !== "discard")) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message:
            "room.resolve_conflict requires previewId and resolution ('accept' | 'discard')",
        });
        return;
      }
      try {
        const result = joined.room.resolveConflictPreview(
          joined.actor,
          previewId,
          resolution,
        );
        ctx.scheduleRoomPersist(joined.spaceId);
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "room.conflict_resolved",
          spaceId: joined.spaceId,
          ...result,
        });
        broadcastRoomFrame(
          ctx,
          joined.spaceId,
          {
            type: "room.conflict_resolved",
            spaceId: joined.spaceId,
            ...result,
          },
          ws,
        );
      } catch (err) {
        sendRoomWsError(ctx, ws, err, rpcMeta);
      }
      return;
    }

    case "room.approval_enqueue":
    case "room.enqueue_approval": {
      const joined = await requireJoinedRoom(ctx, ws, frame.spaceId, rpcMeta);
      if (!joined) return;
      const toolCallId =
        typeof frame.toolCallId === "string" ? frame.toolCallId.trim() : "";
      const toolName =
        typeof frame.toolName === "string" ? frame.toolName.trim() : "";
      const args =
        frame.args && typeof frame.args === "object" && !Array.isArray(frame.args)
          ? (frame.args as Record<string, unknown>)
          : {};
      if (!toolCallId || !toolName) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message: "room.enqueue_approval requires toolCallId and toolName",
        });
        return;
      }
      try {
        joined.room.assertWritePermission(joined.actor, "enqueue approval");
        const approvalId = joined.room.enqueueApproval({
          toolCallId,
          toolName,
          args,
          requestedByActorId: joined.actor.actorId,
          actor: joined.actor,
        });
        ctx.scheduleRoomPersist(joined.spaceId);
        const record = joined.room.getApproval(approvalId);
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "room.approval_enqueued",
          spaceId: joined.spaceId,
          approvalId,
          approval: record,
        });
        broadcastRoomFrame(
          ctx,
          joined.spaceId,
          {
            type: "room.approval_enqueued",
            spaceId: joined.spaceId,
            approvalId,
            approval: record,
          },
          ws,
        );
      } catch (err) {
        sendRoomWsError(ctx, ws, err, rpcMeta);
      }
      return;
    }

    case "room.list_approvals": {
      const joined = await requireJoinedRoom(ctx, ws, frame.spaceId, rpcMeta);
      if (!joined) return;
      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "room.approvals",
        spaceId: joined.spaceId,
        approvals: joined.room.listApprovals(),
      });
      return;
    }

    case "room.approval_resolve": {
      const joined = await requireJoinedRoom(ctx, ws, frame.spaceId, rpcMeta);
      if (!joined) return;
      const approvalId =
        typeof frame.approvalId === "string" ? frame.approvalId.trim() : "";
      const decision = frame.decision;
      if (!approvalId || (decision !== "allow" && decision !== "deny")) {
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "error",
          message:
            "room.approval_resolve requires approvalId and decision ('allow' | 'deny')",
        });
        return;
      }
      try {
        const approval = joined.room.resolveApproval(
          joined.actor,
          approvalId,
          decision,
        );
        ctx.scheduleRoomPersist(joined.spaceId);
        safeWsSend(ctx, ws, {
          ...rpcMeta,
          type: "room.approval_resolved",
          spaceId: joined.spaceId,
          approval,
        });
        broadcastRoomFrame(
          ctx,
          joined.spaceId,
          {
            type: "room.approval_resolved",
            spaceId: joined.spaceId,
            approval,
          },
          ws,
        );
      } catch (err) {
        sendRoomWsError(ctx, ws, err, rpcMeta);
      }
      return;
    }

    default: {
      safeWsSend(ctx, ws, {
        ...rpcMeta,
        type: "error",
        message: `Unknown WebSocket frame type "${String(frame.type)}"`,
      });
    }
  }
}

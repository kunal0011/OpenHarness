import type {
  AgentMessageTurnItem,
  HarnessEvent,
  ReasoningTurnItem,
  SessionId,
  ToolCallTurnItem,
  TurnId,
  TurnItem,
  TurnStatus,
  TurnView,
  UserMessageTurnItem,
} from "@harness/core";
import type { JsonlEntry } from "@harness/storage";

/**
 * Projects a Turn Items v2 `HarnessEvent` onto equivalent legacy event(s) for
 * backwards-compatible SSE/WS/channel consumers. Non-v2 events pass through unchanged.
 */
export function projectV2EventToLegacy(event: HarnessEvent): HarnessEvent[] {
  const ts = event.timestamp ?? Date.now();
  const baseMeta = {
    ...(event.v !== undefined ? { v: event.v } : {}),
    ...(event.seq !== undefined ? { seq: event.seq } : {}),
  };

  switch (event.type) {
    case "item.delta": {
      if (event.field === "text") {
        return [
          {
            ...baseMeta,
            type: "text.delta",
            sessionId: event.sessionId,
            turnId: event.turnId,
            delta: event.delta,
            timestamp: ts,
          },
        ];
      }
      if (event.field === "summary" || event.field === "raw") {
        return [
          {
            ...baseMeta,
            type: "thinking.delta",
            sessionId: event.sessionId,
            turnId: event.turnId,
            delta: event.delta,
            timestamp: ts,
          },
        ];
      }
      return [];
    }

    case "item.started": {
      const item = event.item;
      if (item.kind === "tool_call") {
        return [
          {
            ...baseMeta,
            type: "tool.call_started",
            sessionId: event.sessionId,
            turnId: event.turnId,
            toolCallId: item.toolCallId,
            toolName: item.toolName,
            args: item.args,
            timestamp: ts,
          },
        ];
      }
      if (item.kind === "subagent") {
        return [
          {
            ...baseMeta,
            type: "subagent.spawned",
            sessionId: event.sessionId,
            childSessionId: item.childSessionId,
            role: item.role,
            depth: item.depth,
            parentItemId: item.parentItemId,
            timestamp: ts,
          },
        ];
      }
      if (item.kind === "canvas") {
        return [
          {
            ...baseMeta,
            type: "canvas.render",
            sessionId: event.sessionId,
            canvasId: item.canvasId,
            kind: item.canvasKind,
            entrypoint: item.entrypoint,
            title: item.title,
            resourceUri: item.resourceUri,
            serverName: item.serverName,
            html: item.html,
            metadata: item.metadata,
            timestamp: ts,
          },
        ];
      }
      return [];
    }

    case "item.completed": {
      const item = event.item;
      if (item.kind === "tool_call") {
        const out: HarnessEvent[] = [
          {
            ...baseMeta,
            type: "tool.call_completed",
            sessionId: event.sessionId,
            turnId: event.turnId,
            toolCallId: item.toolCallId,
            toolName: item.toolName,
            args: item.args,
            ok: item.status === "completed",
            durationMs: item.durationMs ?? 0,
            resultPreview: item.resultPreview,
            error: item.error,
            timestamp: ts,
          },
        ];
        if (item.diff) {
          const d = item.diff;
          out.push({
            ...baseMeta,
            type: "diff.proposed" as const,
            sessionId: event.sessionId,
            turnId: event.turnId,
            path: d.path,
            before: "",
            after: "",
            unifiedDiff: d.unifiedDiff,
            hunks: d.hunks,
            timestamp: ts,
          });
        }
        return out;
      }
      if (item.kind === "subagent") {
        return [
          {
            ...baseMeta,
            type: "subagent.completed",
            sessionId: event.sessionId,
            childSessionId: item.childSessionId,
            ok: item.ok ?? item.status === "completed",
            summary: item.summary,
            timestamp: ts,
          },
        ];
      }
      if (item.kind === "compaction") {
        return [
          {
            ...baseMeta,
            type: "compaction.triggered",
            sessionId: event.sessionId,
            tier: item.tier,
            tokensBefore: item.tokensBefore,
            tokensAfter: item.tokensAfter,
            timestamp: ts,
          },
        ];
      }
      if (item.kind === "checkpoint") {
        return [
          {
            ...baseMeta,
            type: "checkpoint.created",
            sessionId: event.sessionId,
            checkpointId: item.checkpointId,
            entryId: item.entryId,
            postTurnCommitHash: item.postTurnCommitHash,
            timestamp: ts,
          },
        ];
      }
      if (item.kind === "plan") {
        return [
          {
            ...baseMeta,
            type: "plan.updated",
            sessionId: event.sessionId,
            turnId: event.turnId,
            steps: item.steps,
            timestamp: ts,
          },
        ];
      }
      return [];
    }

    case "item.updated": {
      const patch = event.patch as Record<string, unknown>;
      const out: HarnessEvent[] = [];
      if (patch.diff && typeof patch.diff === "object") {
        const d = patch.diff as {
          path: string;
          unifiedDiff: string;
          hunks: import("@harness/core").DiffHunk[];
        };
        out.push({
          ...baseMeta,
          type: "diff.proposed" as const,
          sessionId: event.sessionId,
          turnId: event.turnId,
          path: d.path,
          before: "",
          after: "",
          unifiedDiff: d.unifiedDiff,
          hunks: d.hunks,
          timestamp: ts,
        });
      }
      if (Array.isArray(patch.diffs) && patch.diffs.length > 0) {
        for (const d of patch.diffs as Array<{
          path: string;
          unifiedDiff: string;
          hunks: import("@harness/core").DiffHunk[];
        }>) {
          out.push({
            ...baseMeta,
            type: "diff.proposed" as const,
            sessionId: event.sessionId,
            turnId: event.turnId,
            path: d.path,
            before: "",
            after: "",
            unifiedDiff: d.unifiedDiff,
            hunks: d.hunks,
            timestamp: ts,
          });
        }
      }
      if (Array.isArray(patch.steps)) {
        out.push({
          ...baseMeta,
          type: "plan.updated",
          sessionId: event.sessionId,
          turnId: event.turnId,
          steps: patch.steps as import("@harness/core").PlanStepItem[],
          timestamp: ts,
        });
      }
      return out;
    }

    case "turn.plan_updated":
      return [
        {
          ...baseMeta,
          type: "plan.updated",
          sessionId: event.sessionId,
          turnId: event.turnId,
          steps: event.steps,
          timestamp: ts,
        },
      ];

    case "turn.diff_updated":
      return event.diffs.map((d) => ({
        ...baseMeta,
        type: "diff.proposed" as const,
        sessionId: event.sessionId,
        turnId: event.turnId,
        path: d.path,
        before: "",
        after: "",
        unifiedDiff: d.unifiedDiff,
        hunks: d.hunks,
        timestamp: ts,
      }));

    default:
      return [event];
  }
}

function isTurnItemObject(value: unknown): value is TurnItem {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { kind?: unknown }).kind === "string"
  );
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (
          part &&
          typeof part === "object" &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          return (part as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** Minimal structural transcript entry matching `JsonlEntry`. */
export interface TranscriptEntryLike {
  id: string;
  parentId?: string | null;
  timestamp: number;
  data: Record<string, unknown>;
}

/**
 * Hydrates ordered `TurnView[]` from JSONL tree entries:
 * - Uses persisted `turn_item` and `turn_marker` entries directly when present.
 * - Synthesizes clean ordered `TurnItem[]` from legacy `message`-only transcripts
 *   so `/api/sessions/:id/turns` works uniformly across v2 and legacy sessions.
 */
export function hydrateTurnsFromJsonlEntries(
  sessionId: SessionId,
  entries: readonly (JsonlEntry | TranscriptEntryLike)[],
): TurnView[] {
  const getEntryType = (e: JsonlEntry | TranscriptEntryLike): string => {
    const d = e.data as Record<string, unknown>;
    return typeof d.type === "string" ? d.type : "";
  };

  const hasV2Entries = entries.some((e) => {
    const t = getEntryType(e);
    return t === "turn_item" || t === "turn_marker";
  });

  const turns: TurnView[] = [];
  const turnsById = new Map<TurnId, TurnView>();
  const itemsByTurn = new Map<TurnId, Map<string, TurnItem>>();

  const ensureV2Turn = (turnId: TurnId, startedAt: number): TurnView => {
    let turn = turnsById.get(turnId);
    if (!turn) {
      turn = {
        turnId,
        sessionId,
        status: "completed",
        startedAt,
        items: [],
      };
      turnsById.set(turnId, turn);
      turns.push(turn);
      itemsByTurn.set(turnId, new Map());
    }
    return turn;
  };

  let currentLegacyTurn: TurnView | null = null;
  let legacyOrdinal = 0;
  const legacyToolItemsByCallId = new Map<string, ToolCallTurnItem>();

  const startLegacyTurn = (turnId: TurnId, ts: number): TurnView => {
    const turn: TurnView = {
      turnId,
      sessionId,
      status: "completed",
      startedAt: ts,
      endedAt: ts,
      items: [],
    };
    turns.push(turn);
    turnsById.set(turnId, turn);
    legacyOrdinal = 0;
    return turn;
  };

  for (const entry of entries) {
    const entryType = getEntryType(entry);
    if (entryType === "turn_item") {
      currentLegacyTurn = null;
      const data = entry.data as Record<string, unknown>;
      const rawItem = data.item;
      if (!isTurnItemObject(rawItem)) continue;
      const turnId =
        (typeof data.turnId === "string" && data.turnId) ||
        rawItem.turnId ||
        `turn-${entry.id}`;
      const turn = ensureV2Turn(turnId, rawItem.startedAt || entry.timestamp);
      if (rawItem.startedAt && rawItem.startedAt < turn.startedAt) {
        turn.startedAt = rawItem.startedAt;
      }
      itemsByTurn.get(turnId)!.set(rawItem.id, rawItem);
      continue;
    }

    if (entryType === "turn_marker") {
      currentLegacyTurn = null;
      const data = entry.data as Record<string, unknown>;
      const turnId = typeof data.turnId === "string" ? data.turnId : "";
      if (!turnId) continue;
      const turn = ensureV2Turn(turnId, entry.timestamp);
      if (
        data.status === "running" ||
        data.status === "completed" ||
        data.status === "failed" ||
        data.status === "cancelled" ||
        data.status === "interrupted"
      ) {
        turn.status = data.status as TurnStatus;
      }
      if (typeof data.endedAt === "number") turn.endedAt = data.endedAt;
      if (typeof data.durationMs === "number") turn.durationMs = data.durationMs;
      if (typeof data.apiDurationMs === "number") turn.apiDurationMs = data.apiDurationMs;
      if (typeof data.stepCount === "number") turn.stepCount = data.stepCount;
      if (typeof data.retryCount === "number") turn.retryCount = data.retryCount;
      if (typeof data.costUsd === "number") turn.costUsd = data.costUsd;
      if (typeof data.error === "string") turn.error = data.error;
      if (data.usage && typeof data.usage === "object") {
        turn.usage = data.usage as TurnView["usage"];
      }
      continue;
    }

    if (entryType !== "message") continue;
    // When v2 turn_items/turn_markers exist in this session, ignore legacy raw LLM message entries
    // (persistMessage does not always carry turnId, so synthesizing them would duplicate v2 turns).
    if (hasV2Entries) {
      continue;
    }
    const rawData = entry.data as Record<string, unknown>;
    const msgObj =
      rawData.message && typeof rawData.message === "object"
        ? (rawData.message as Record<string, unknown>)
        : rawData;
    const role = typeof msgObj.role === "string" ? msgObj.role : "";
    const text = extractMessageText(msgObj.content);
    const ts = entry.timestamp || Date.now();

    if (role === "user") {
      const explicitTurnId =
        typeof rawData.turnId === "string" && rawData.turnId
          ? rawData.turnId
          : `legacy-${entry.id}`;
      if (hasV2Entries && turnsById.has(explicitTurnId)) {
        continue;
      }
      const turn = startLegacyTurn(explicitTurnId, ts);
      currentLegacyTurn = turn;
      const userItem: UserMessageTurnItem = {
        id: `item-${entry.id}`,
        turnId: turn.turnId,
        ordinal: legacyOrdinal++,
        stepIndex: 0,
        status: "completed",
        startedAt: ts,
        endedAt: ts,
        kind: "user_message",
        origin: "prompt",
        text,
      };
      turn.items.push(userItem);
    } else if (role === "assistant") {
      const turn: TurnView = currentLegacyTurn ?? startLegacyTurn(`legacy-${entry.id}`, ts);
      currentLegacyTurn = turn;
      turn.endedAt = ts;

      const thinkingText =
        typeof msgObj.thinking === "string"
          ? msgObj.thinking
          : Array.isArray(msgObj.content)
            ? msgObj.content
                .map((p: unknown) =>
                  p &&
                  typeof p === "object" &&
                  (p as { type?: unknown }).type === "reasoning" &&
                  typeof (p as { text?: unknown }).text === "string"
                    ? (p as { text: string }).text
                    : "",
                )
                .filter(Boolean)
                .join("\n")
            : "";

      if (thinkingText.trim().length > 0) {
        const reasoningItem: ReasoningTurnItem = {
          id: `item-${entry.id}-thinking`,
          turnId: turn.turnId,
          ordinal: legacyOrdinal++,
          stepIndex: 0,
          status: "completed",
          startedAt: ts,
          endedAt: ts,
          kind: "reasoning",
          summary: [thinkingText.trim().slice(0, 160)],
          raw: thinkingText,
        };
        turn.items.push(reasoningItem);
      }

      const rawToolCalls: Array<Record<string, unknown>> = Array.isArray(
        msgObj.toolCalls,
      )
        ? (msgObj.toolCalls as Array<Record<string, unknown>>)
        : Array.isArray(msgObj.content)
          ? (msgObj.content as Array<Record<string, unknown>>).filter(
              (p) => p && typeof p === "object" && p.type === "tool-call",
            )
          : [];

      for (let i = 0; i < rawToolCalls.length; i += 1) {
        const tc = rawToolCalls[i]!;
        const tcId =
          typeof tc.toolCallId === "string"
            ? tc.toolCallId
            : typeof tc.id === "string"
              ? tc.id
              : `${entry.id}-tc-${i}`;
        const toolName =
          typeof tc.toolName === "string"
            ? tc.toolName
            : typeof tc.name === "string"
              ? tc.name
              : "tool";
        const rawArgs = tc.args ?? tc.input;
        const args =
          rawArgs && typeof rawArgs === "object"
            ? (rawArgs as Record<string, unknown>)
            : {};
        const tcItem: ToolCallTurnItem = {
          id: `item-${tcId}`,
          turnId: turn.turnId,
          ordinal: legacyOrdinal++,
          stepIndex: 0,
          status: "completed",
          startedAt: ts,
          endedAt: ts,
          kind: "tool_call",
          toolCallId: tcId,
          toolName,
          toolKind: "other",
          args,
        };
        legacyToolItemsByCallId.set(tcId, tcItem);
        turn.items.push(tcItem);
      }

      if (text.length > 0) {
        const agentItem: AgentMessageTurnItem = {
          id: `item-${entry.id}`,
          turnId: turn.turnId,
          ordinal: legacyOrdinal++,
          stepIndex: 0,
          status: "completed",
          startedAt: ts,
          endedAt: ts,
          kind: "agent_message",
          text,
        };
        turn.items.push(agentItem);
      }
    } else if (role === "tool" && Array.isArray(msgObj.content)) {
      if (currentLegacyTurn) {
        currentLegacyTurn.endedAt = ts;
      }
      for (const part of msgObj.content as Array<Record<string, unknown>>) {
        const idKey =
          typeof part.toolCallId === "string" ? part.toolCallId : "";
        const tcItem = idKey ? legacyToolItemsByCallId.get(idKey) : undefined;
        if (!tcItem) continue;
        const outObj =
          part.output && typeof part.output === "object"
            ? (part.output as { type?: string; value?: unknown })
            : null;
        const rawVal = outObj?.value;
        const preview =
          typeof rawVal === "string"
            ? rawVal
            : rawVal !== undefined
              ? JSON.stringify(rawVal)
              : "";
        if (outObj?.type === "error-text") {
          tcItem.status = "failed";
          if (preview) tcItem.error = preview;
        } else {
          tcItem.status = "completed";
          if (preview) tcItem.resultPreview = preview;
        }
        tcItem.endedAt = ts;
      }
    }
  }

  return turns.map((turn) => {
    const v2Map = itemsByTurn.get(turn.turnId);
    if (!v2Map || v2Map.size === 0) {
      return turn;
    }
    const items = Array.from(v2Map.values()).sort((a, b) => {
      if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
      return a.startedAt - b.startedAt;
    });
    return {
      ...turn,
      items,
    };
  });
}

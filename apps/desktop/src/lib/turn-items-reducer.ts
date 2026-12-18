import type {
  AgentMessageTurnItem,
  ChatMessageItem,
  HarnessEvent,
  ItemStatus,
  NoticeTurnItem,
  ReasoningTurnItem,
  SessionId,
  TaskRecord,
  ToolCallTurnItem,
  ToolKind,
  TurnId,
  TurnItem,
  TurnItemDiff,
  TurnView,
  UserMessageOrigin,
  UserMessageTurnItem,
} from "./types";

export type TimelineSessionStatus =
  | "idle"
  | "running"
  | "needs_input"
  | "failed"
  | "done_recent";

export interface SessionTimelineState {
  sessionId: SessionId;
  lastSeq: number;
  turns: TurnView[];
  status: TimelineSessionStatus;
  activeTurnId?: TurnId;
  tasks: TaskRecord[];
  /** Tracks turnIds that have emitted canonical v2 `item.*` events so legacy deltas don't duplicate them. */
  v2TurnIds: ReadonlySet<TurnId>;
}

export type TimelineStoreState = ReadonlyMap<SessionId, SessionTimelineState>;

export function createEmptyTimelineStore(): TimelineStoreState {
  return new Map<SessionId, SessionTimelineState>();
}

export function createEmptySessionTimeline(
  sessionId: SessionId,
): SessionTimelineState {
  return {
    sessionId,
    lastSeq: 0,
    turns: [],
    status: "idle",
    tasks: [],
    v2TurnIds: new Set<TurnId>(),
  };
}

export function inferToolKind(toolName: string): ToolKind {
  const lower = toolName.toLowerCase();
  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    return "read";
  }
  if (
    lower === "glob" ||
    lower === "grep" ||
    lower === "grep_search" ||
    lower === "find_by_name" ||
    lower === "tool_search" ||
    lower === "session_search" ||
    lower.startsWith("lsp_")
  ) {
    return "search";
  }
  if (
    lower === "write" ||
    lower === "edit" ||
    lower === "hashline_edit" ||
    lower === "write_file" ||
    lower === "edit_file" ||
    lower === "multi_edit"
  ) {
    return "edit";
  }
  if (
    lower === "bash" ||
    lower === "exec" ||
    lower === "shell" ||
    lower === "run_command" ||
    lower === "execute_code" ||
    lower.startsWith("task_")
  ) {
    return "exec";
  }
  if (lower.startsWith("web_") || lower === "fetch" || lower === "browser") {
    return "web";
  }
  if (lower.includes("subagent") || lower === "spawn_agent" || lower === "agent") {
    return "agent";
  }
  if (lower.startsWith("canvas")) {
    return "canvas";
  }
  if (lower.startsWith("mcp__") || lower.includes(":")) {
    return "mcp";
  }
  return "other";
}

function sortItemsByOrdinal(items: readonly TurnItem[]): TurnItem[] {
  return [...items].sort((a, b) => {
    if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
    return a.startedAt - b.startedAt;
  });
}

function upsertItemInTurn(turn: TurnView, incoming: TurnItem): TurnView {
  const idx = turn.items.findIndex((i) => i.id === incoming.id);
  const nextItems =
    idx >= 0
      ? turn.items.map((item, i) => (i === idx ? incoming : item))
      : [...turn.items, incoming];
  return {
    ...turn,
    items: sortItemsByOrdinal(nextItems),
  };
}

function ensureTurn(
  turns: readonly TurnView[],
  sessionId: SessionId,
  turnId: TurnId,
  startedAt: number,
): { turns: TurnView[]; index: number } {
  const existingIdx = turns.findIndex((t) => t.turnId === turnId);
  if (existingIdx >= 0) {
    return { turns: [...turns], index: existingIdx };
  }
  const created: TurnView = {
    turnId,
    sessionId,
    status: "running",
    startedAt,
    stepCount: 0,
    retryCount: 0,
    items: [],
  };
  return { turns: [...turns, created], index: turns.length };
}

function nextOrdinal(turn: TurnView): number {
  if (turn.items.length === 0) return 0;
  return Math.max(...turn.items.map((i) => i.ordinal)) + 1;
}

/**
 * Remove superseded optimistic user messages or legacy tool_call items
 * matching an incoming canonical TurnItem by content or toolCallId.
 */
function dedupeIncomingItem(turn: TurnView, incoming: TurnItem): TurnView {
  if (incoming.kind === "user_message") {
    const incomingText = incoming.text.trim();
    const incomingOrigin = incoming.origin;
    return {
      ...turn,
      items: turn.items.filter(
        (i) =>
          !(
            i.kind === "user_message" &&
            i.id.startsWith("optimistic-") &&
            i.origin === incomingOrigin &&
            i.text.trim() === incomingText
          ),
      ),
    };
  }
  if (incoming.kind === "tool_call") {
    return {
      ...turn,
      items: turn.items.filter(
        (i) =>
          !(
            i.kind === "tool_call" &&
            i.id !== incoming.id &&
            i.toolCallId === incoming.toolCallId
          ),
      ),
    };
  }
  return turn;
}

function closeOpenItems(
  items: readonly TurnItem[],
  terminalStatus: "completed" | "interrupted" | "failed",
  endedAt: number,
): TurnItem[] {
  const itemEndStatus: ItemStatus =
    terminalStatus === "completed"
      ? "completed"
      : terminalStatus === "interrupted"
        ? "cancelled"
        : "failed";
  return items.map((item) => {
    if (
      item.status === "pending" ||
      item.status === "in_progress" ||
      item.status === "awaiting_approval"
    ) {
      return {
        ...item,
        status: itemEndStatus,
        endedAt: item.endedAt ?? endedAt,
      };
    }
    return item;
  });
}

function computeSessionStatus(
  turns: readonly TurnView[],
  previous: TimelineSessionStatus,
): TimelineSessionStatus {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    if (turn.items.some((item) => item.status === "awaiting_approval")) {
      return "needs_input";
    }
    if (turn.status === "running") {
      return "running";
    }
  }
  const lastTurn = turns[turns.length - 1];
  if (!lastTurn) return "idle";
  if (lastTurn.status === "failed") return "failed";
  if (lastTurn.status === "completed") {
    return previous === "running" || previous === "needs_input"
      ? "done_recent"
      : previous === "done_recent"
        ? "done_recent"
        : "idle";
  }
  return "idle";
}

function withUpdatedSession(
  store: TimelineStoreState,
  sessionId: SessionId,
  nextSession: SessionTimelineState,
): TimelineStoreState {
  const next = new Map(store);
  next.set(sessionId, nextSession);
  return next;
}

/**
 * Optimistically insert a user prompt (or steer/queued_follow_up) into a session timeline
 * before the daemon echoes `turn.started` / `item.started`.
 */
export function appendOptimisticUserPrompt(
  store: TimelineStoreState,
  sessionId: SessionId,
  text: string,
  options: { turnId?: TurnId; origin?: UserMessageOrigin; timestamp?: number } = {},
): TimelineStoreState {
  const trimmed = text.trim();
  if (!trimmed) return store;
  const session = store.get(sessionId) ?? createEmptySessionTimeline(sessionId);
  const now = options.timestamp ?? Date.now();
  const origin: UserMessageOrigin = options.origin ?? "prompt";

  // If steering an active running turn, attach inside the running turn
  if (origin === "steer" && session.activeTurnId) {
    const idx = session.turns.findIndex((t) => t.turnId === session.activeTurnId);
    if (idx >= 0) {
      const target = session.turns[idx]!;
      const steerItem: UserMessageTurnItem = {
        id: `optimistic-steer-${now}`,
        turnId: target.turnId,
        ordinal: nextOrdinal(target),
        stepIndex: target.stepCount ?? 0,
        status: "completed",
        startedAt: now,
        endedAt: now,
        kind: "user_message",
        origin: "steer",
        text: trimmed,
      };
      const nextTurns = session.turns.map((t, i) =>
        i === idx ? upsertItemInTurn(t, steerItem) : t,
      );
      return withUpdatedSession(store, sessionId, {
        ...session,
        turns: nextTurns,
      });
    }
  }

  const turnId = options.turnId ?? `optimistic-turn-${now}`;
  const userItem: UserMessageTurnItem = {
    id: `optimistic-user-${now}`,
    turnId,
    ordinal: 0,
    stepIndex: 0,
    status: "completed",
    startedAt: now,
    endedAt: now,
    kind: "user_message",
    origin,
    text: trimmed,
  };
  const newTurn: TurnView = {
    turnId,
    sessionId,
    status: "running",
    startedAt: now,
    stepCount: 0,
    retryCount: 0,
    items: [userItem],
  };

  return withUpdatedSession(store, sessionId, {
    ...session,
    turns: [...session.turns, newTurn],
    activeTurnId: turnId,
    status: "running",
  });
}

/**
 * Clears any stuck optimistic/running turn state for a session when turn submission fails
 * or when the user stops a turn that is no longer active on the gateway.
 */
export function abortActiveTurnInTimeline(
  store: TimelineStoreState,
  sessionId: SessionId,
  finalStatus: "failed" | "interrupted",
): TimelineStoreState {
  const session = store.get(sessionId);
  if (!session) return store;
  const now = Date.now();
  const nextTurns: TurnView[] = session.turns.map((t) =>
    t.status === "running"
      ? { ...t, status: finalStatus, endedAt: t.endedAt ?? now }
      : t,
  );
  return withUpdatedSession(store, sessionId, {
    ...session,
    turns: nextTurns,
    activeTurnId: undefined,
    status: finalStatus === "failed" ? "failed" : "idle",
  });
}

/**
 * Replace a session's timeline with canonical hydrated `TurnView[]` from `GET /api/sessions/:id/turns`.
 */
export function hydrateSessionTurns(
  store: TimelineStoreState,
  sessionId: SessionId,
  turns: readonly TurnView[],
  lastSeq?: number,
): TimelineStoreState {
  const existing = store.get(sessionId) ?? createEmptySessionTimeline(sessionId);
  const existingByTurnId = new Map(existing.turns.map((t) => [t.turnId, t]));
  const normalizedTurns = turns.map((turn) => {
    const live = existingByTurnId.get(turn.turnId);
    if (live && live.status === "running" && turn.status === "running") {
      return live.items.length >= (turn.items?.length ?? 0)
        ? live
        : {
            ...turn,
            sessionId: turn.sessionId ?? sessionId,
            stepCount: turn.stepCount ?? live.stepCount ?? 0,
            retryCount: turn.retryCount ?? live.retryCount ?? 0,
            items: sortItemsByOrdinal(turn.items ?? []),
          };
    }
    return {
      ...turn,
      sessionId: turn.sessionId ?? sessionId,
      stepCount: turn.stepCount ?? 0,
      retryCount: turn.retryCount ?? 0,
      items: sortItemsByOrdinal(turn.items ?? []),
    };
  });
  const hydratedIds = new Set(normalizedTurns.map((t) => t.turnId));
  for (const live of existing.turns) {
    if (live.status === "running" && !hydratedIds.has(live.turnId)) {
      normalizedTurns.push(live);
    }
  }
  const v2TurnIds = new Set(existing.v2TurnIds);
  for (const t of normalizedTurns) {
    v2TurnIds.add(t.turnId);
  }
  const activeTurn = [...normalizedTurns].reverse().find((t) => t.status === "running");

  return withUpdatedSession(store, sessionId, {
    ...existing,
    lastSeq:
      typeof lastSeq === "number" && lastSeq > existing.lastSeq
        ? lastSeq
        : existing.lastSeq,
    turns: normalizedTurns,
    activeTurnId: activeTurn?.turnId,
    status: computeSessionStatus(normalizedTurns, "idle"),
    v2TurnIds,
  });
}

/**
 * Hydrate a session's timeline from legacy `/api/sessions/:id/messages` when `/turns`
 * is not available yet.
 */
export function hydrateSessionFromLegacyMessages(
  store: TimelineStoreState,
  sessionId: SessionId,
  messages: readonly ChatMessageItem[],
): TimelineStoreState {
  const existing = store.get(sessionId) ?? createEmptySessionTimeline(sessionId);
  const turns: TurnView[] = [];
  let currentTurn: TurnView | null = null;
  let turnCounter = 0;

  for (const msg of messages) {
    const ts = msg.timestamp ?? Date.now();
    if (msg.role === "user") {
      turnCounter += 1;
      const turnId = msg.turnId ?? `legacy-turn-${turnCounter}`;
      const userItem: UserMessageTurnItem = {
        id: msg.id || `${turnId}-user`,
        turnId,
        ordinal: 0,
        stepIndex: 0,
        status: "completed",
        startedAt: ts,
        endedAt: ts,
        kind: "user_message",
        origin: "prompt",
        text: msg.text,
      };
      currentTurn = {
        turnId,
        sessionId,
        status: "completed",
        startedAt: ts,
        endedAt: ts,
        stepCount: 0,
        retryCount: 0,
        items: [userItem],
      };
      turns.push(currentTurn);
      continue;
    }

    if (!currentTurn) {
      turnCounter += 1;
      const turnId = msg.turnId ?? `legacy-turn-${turnCounter}`;
      currentTurn = {
        turnId,
        sessionId,
        status: "completed",
        startedAt: ts,
        endedAt: ts,
        stepCount: 0,
        retryCount: 0,
        items: [],
      };
      turns.push(currentTurn);
    }

    if (msg.role === "system") {
      const notice: NoticeTurnItem = {
        id: msg.id || `${currentTurn.turnId}-notice-${nextOrdinal(currentTurn)}`,
        turnId: currentTurn.turnId,
        ordinal: nextOrdinal(currentTurn),
        stepIndex: 0,
        status: "completed",
        startedAt: ts,
        endedAt: ts,
        kind: "notice",
        level: "info",
        message: msg.text,
      };
      currentTurn.items.push(notice);
      continue;
    }

    // Assistant message: thinking -> toolCalls -> text
    if (msg.thinking && msg.thinking.trim()) {
      const reasoning: ReasoningTurnItem = {
        id: `${msg.id}-thinking`,
        turnId: currentTurn.turnId,
        ordinal: nextOrdinal(currentTurn),
        stepIndex: 0,
        status: "completed",
        startedAt: ts,
        endedAt: ts,
        kind: "reasoning",
        summary: [],
        raw: msg.thinking,
      };
      currentTurn.items.push(reasoning);
    }

    if (msg.toolCalls && msg.toolCalls.length > 0) {
      for (const tc of msg.toolCalls) {
        let parsedArgs: Record<string, unknown> = tc.args ?? {};
        if (!tc.args && tc.argsPreview) {
          try {
            const p = JSON.parse(tc.argsPreview);
            if (p && typeof p === "object" && !Array.isArray(p)) {
              parsedArgs = p as Record<string, unknown>;
            }
          } catch {
            // keep empty args
          }
        }
        const toolItem: ToolCallTurnItem = {
          id: tc.id,
          turnId: currentTurn.turnId,
          ordinal: nextOrdinal(currentTurn),
          stepIndex: 0,
          status:
            tc.status === "running"
              ? "in_progress"
              : tc.status === "failed"
                ? "failed"
                : "completed",
          startedAt: ts,
          endedAt: tc.durationMs !== undefined ? ts + tc.durationMs : ts,
          kind: "tool_call",
          toolCallId: tc.id,
          toolName: tc.toolName,
          toolKind: tc.toolKind ?? inferToolKind(tc.toolName),
          args: parsedArgs,
          argsJson: tc.argsPreview,
          output: tc.output,
          durationMs: tc.durationMs,
        };
        currentTurn.items.push(toolItem);
      }
    }

    if (msg.text) {
      const agentItem: AgentMessageTurnItem = {
        id: msg.id || `${currentTurn.turnId}-agent-${nextOrdinal(currentTurn)}`,
        turnId: currentTurn.turnId,
        ordinal: nextOrdinal(currentTurn),
        stepIndex: 0,
        status: "completed",
        startedAt: ts,
        endedAt: ts,
        kind: "agent_message",
        text: msg.text,
      };
      currentTurn.items.push(agentItem);
    }

    if (msg.usage) {
      currentTurn.usage = {
        inputTokens: msg.usage.inputTokens ?? 0,
        outputTokens: msg.usage.outputTokens ?? 0,
      };
      currentTurn.costUsd = msg.usage.costUsd;
    }
  }

  return withUpdatedSession(store, sessionId, {
    ...existing,
    turns,
    status: "idle",
    activeTurnId: undefined,
  });
}

export function clearSessionDoneRecent(
  store: TimelineStoreState,
  sessionId: SessionId,
): TimelineStoreState {
  const existing = store.get(sessionId);
  if (!existing || existing.status !== "done_recent") {
    return store;
  }
  return withUpdatedSession(store, sessionId, {
    ...existing,
    status: "idle",
  });
}

export function hydrateSessionTasks(
  store: TimelineStoreState,
  sessionId: SessionId,
  tasks: readonly TaskRecord[],
): TimelineStoreState {
  const existing = store.get(sessionId) ?? createEmptySessionTimeline(sessionId);
  return withUpdatedSession(store, sessionId, {
    ...existing,
    tasks: [...tasks],
  });
}

/**
 * Pure per-session reducer applying any Turn Items v2 or legacy `HarnessEvent`.
 * Deduplicates strictly by `event.seq <= session.lastSeq` and isolates every sessionId.
 */
export function extractParentSessionId(sessionId: string): string | null {
  if (!sessionId.startsWith("subagent:")) return null;
  const rest = sessionId.slice("subagent:".length);
  const colonIdx = rest.indexOf(":");
  return colonIdx > 0 ? rest.slice(0, colonIdx) : null;
}

export function reduceTimelineEvent(
  store: TimelineStoreState,
  event: HarnessEvent,
): TimelineStoreState {
  const sessionId = event.sessionId;
  if (!sessionId) return store;

  const session = store.get(sessionId) ?? createEmptySessionTimeline(sessionId);

  // Monotonic seq deduplication for Turn Items v2 envelopes
  if (typeof event.seq === "number" && event.seq > 0) {
    if (event.seq <= session.lastSeq) {
      return store;
    }
  }

  const nextLastSeq =
    typeof event.seq === "number" && event.seq > session.lastSeq
      ? event.seq
      : session.lastSeq;

  switch (event.type) {
    case "turn.started": {
      // Adopt pending optimistic turn if its only item is an optimistic user_message
      const lastTurn = session.turns[session.turns.length - 1];
      let nextTurns: TurnView[];
      if (
        lastTurn &&
        lastTurn.turnId.startsWith("optimistic-turn-") &&
        lastTurn.status === "running"
      ) {
        const adoptedItems = lastTurn.items.map((item) => ({
          ...item,
          turnId: event.turnId,
        }));
        nextTurns = session.turns.map((t, i) =>
          i === session.turns.length - 1
            ? {
                ...t,
                turnId: event.turnId,
                startedAt: event.timestamp,
                items: adoptedItems,
              }
            : t,
        );
      } else {
        const ensured = ensureTurn(
          session.turns,
          sessionId,
          event.turnId,
          event.timestamp,
        );
        nextTurns = ensured.turns;
      }
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns: nextTurns,
        activeTurnId: event.turnId,
        status: "running",
      });
    }

    case "step.started": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      turns[index] = {
        ...target,
        stepCount: Math.max(target.stepCount ?? 0, event.stepIndex + 1),
      };
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
      });
    }

    case "step.retrying": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      const retryNotice: NoticeTurnItem = {
        id: `retry-${event.turnId}-${event.stepIndex}-${event.attempt}`,
        turnId: event.turnId,
        ordinal: nextOrdinal(target),
        stepIndex: event.stepIndex,
        status: "completed",
        startedAt: event.timestamp,
        endedAt: event.timestamp,
        kind: "notice",
        level: "warning",
        message: event.reason,
        retryAttempt: event.attempt,
        maxRetries: event.maxAttempts,
        retryAfterMs: event.retryAfterMs,
      };
      turns[index] = upsertItemInTurn(
        {
          ...target,
          retryCount: (target.retryCount ?? 0) + 1,
        },
        retryNotice,
      );
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
      });
    }

    case "step.completed": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      turns[index] = {
        ...target,
        stepCount: Math.max(target.stepCount ?? 0, event.stepIndex + 1),
        usage: event.usage ?? target.usage,
      };
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
      });
    }

    case "item.started": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      let target = turns[index]!;
      target = dedupeIncomingItem(target, event.item);
      turns[index] = upsertItemInTurn(target, event.item);
      const v2TurnIds = new Set(session.v2TurnIds);
      v2TurnIds.add(event.turnId);
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        v2TurnIds,
        status: computeSessionStatus(turns, session.status),
      });
    }

    case "item.delta": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      const itemIdx = target.items.findIndex((i) => i.id === event.itemId);
      if (itemIdx < 0) {
        return withUpdatedSession(store, sessionId, {
          ...session,
          lastSeq: nextLastSeq,
        });
      }
      const current = target.items[itemIdx]!;
      let updated: TurnItem = current;

      if (
        (current.kind === "agent_message" || current.kind === "user_message") &&
        event.field === "text"
      ) {
        updated = { ...current, text: current.text + event.delta };
      } else if (current.kind === "reasoning") {
        if (event.field === "summary") {
          const partIdx = event.partIndex ?? 0;
          const nextSummary = [...current.summary];
          while (nextSummary.length <= partIdx) {
            nextSummary.push("");
          }
          nextSummary[partIdx] = (nextSummary[partIdx] ?? "") + event.delta;
          updated = { ...current, summary: nextSummary };
        } else if (event.field === "raw" || event.field === "text") {
          updated = { ...current, raw: (current.raw ?? "") + event.delta };
        }
      } else if (current.kind === "tool_call") {
        if (event.field === "output") {
          updated = { ...current, output: (current.output ?? "") + event.delta };
        } else if (event.field === "argsJson") {
          updated = { ...current, argsJson: (current.argsJson ?? "") + event.delta };
        }
      }

      const nextItems = target.items.map((item, i) =>
        i === itemIdx ? updated : item,
      );
      turns[index] = { ...target, items: nextItems };
      const v2TurnIds = new Set(session.v2TurnIds);
      v2TurnIds.add(event.turnId);
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        v2TurnIds,
      });
    }

    case "item.updated": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      const itemIdx = target.items.findIndex((i) => i.id === event.itemId);
      if (itemIdx >= 0) {
        const merged = {
          ...target.items[itemIdx]!,
          ...event.patch,
        } as TurnItem;
        turns[index] = upsertItemInTurn(target, merged);
      }
      const v2TurnIds = new Set(session.v2TurnIds);
      v2TurnIds.add(event.turnId);
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        v2TurnIds,
        status: computeSessionStatus(turns, session.status),
      });
    }

    case "item.completed": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      let target = turns[index]!;
      target = dedupeIncomingItem(target, event.item);
      let completedItem = event.item;
      if (completedItem.kind === "tool_call") {
        const completedId = completedItem.id;
        const completedToolCallId = completedItem.toolCallId;
        const prev = target.items.find(
          (i): i is ToolCallTurnItem =>
            i.kind === "tool_call" &&
            (i.id === completedId ||
              i.toolCallId === completedToolCallId),
        );
        if (prev) {
          completedItem = {
            ...completedItem,
            output: completedItem.output ?? prev.output,
            approval: completedItem.approval ?? prev.approval,
            diff: completedItem.diff ?? prev.diff,
          };
        }
      }
      turns[index] = upsertItemInTurn(target, completedItem);
      const v2TurnIds = new Set(session.v2TurnIds);
      v2TurnIds.add(event.turnId);
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        v2TurnIds,
        status: computeSessionStatus(turns, session.status),
      });
    }

    case "turn.diff_updated": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      const diffByToolId = new Map<string, TurnItemDiff>();
      for (const d of event.diffs) {
        if (d.toolCallId) diffByToolId.set(d.toolCallId, d);
      }
      const nextItems = target.items.map((item) => {
        if (item.kind === "tool_call") {
          const matched =
            diffByToolId.get(item.toolCallId) ??
            event.diffs.find(
              (d) =>
                !d.toolCallId &&
                typeof item.args?.path === "string" &&
                item.args.path === d.path,
            );
          if (matched) {
            return { ...item, diff: matched };
          }
        }
        return item;
      });
      turns[index] = { ...target, items: nextItems };
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
      });
    }

    case "turn.usage_updated": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      turns[index] = {
        ...turns[index]!,
        usage: event.usage,
        costUsd: event.costUsd,
      };
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
      });
    }

    case "turn.completed": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      const terminalStatus = event.status ?? "completed";
      turns[index] = {
        ...target,
        status: terminalStatus,
        endedAt: event.timestamp,
        durationMs:
          event.durationMs ?? Math.max(0, event.timestamp - target.startedAt),
        apiDurationMs: event.apiDurationMs ?? target.apiDurationMs,
        stepCount: event.stepCount ?? target.stepCount,
        retryCount: event.retryCount ?? target.retryCount,
        usage: event.usage ?? target.usage,
        costUsd: event.costUsd ?? target.costUsd,
        error: event.error ?? target.error,
        items: closeOpenItems(target.items, terminalStatus, event.timestamp),
      };
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        activeTurnId:
          session.activeTurnId === event.turnId ? undefined : session.activeTurnId,
        status: computeSessionStatus(turns, session.status),
      });
    }

    case "turn.failed": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      turns[index] = {
        ...target,
        status: "failed",
        endedAt: event.timestamp,
        durationMs: Math.max(0, event.timestamp - target.startedAt),
        error: event.error,
        items: closeOpenItems(target.items, "failed", event.timestamp),
      };
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        activeTurnId:
          session.activeTurnId === event.turnId ? undefined : session.activeTurnId,
        status: "failed",
      });
    }

    case "turn.cancelled": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      turns[index] = {
        ...target,
        status: "interrupted",
        endedAt: event.timestamp,
        durationMs: Math.max(0, event.timestamp - target.startedAt),
        error: event.reason,
        items: closeOpenItems(target.items, "interrupted", event.timestamp),
      };
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        activeTurnId:
          session.activeTurnId === event.turnId ? undefined : session.activeTurnId,
        status: computeSessionStatus(turns, "idle"),
      });
    }

    /* ----- Legacy event fallback (ignored if the turn already streams v2 items) ----- */
    case "thinking.delta": {
      if (session.v2TurnIds.has(event.turnId)) {
        return withUpdatedSession(store, sessionId, {
          ...session,
          lastSeq: nextLastSeq,
        });
      }
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      const lastItem = target.items[target.items.length - 1];
      if (lastItem && lastItem.kind === "reasoning" && lastItem.status === "in_progress") {
        const nextItem: ReasoningTurnItem = {
          ...lastItem,
          raw: (lastItem.raw ?? "") + event.delta,
        };
        turns[index] = upsertItemInTurn(target, nextItem);
      } else {
        const nextItem: ReasoningTurnItem = {
          id: `legacy-reasoning-${event.turnId}-${nextOrdinal(target)}`,
          turnId: event.turnId,
          ordinal: nextOrdinal(target),
          stepIndex: target.stepCount ?? 0,
          status: "in_progress",
          startedAt: event.timestamp,
          kind: "reasoning",
          summary: [],
          raw: event.delta,
        };
        turns[index] = upsertItemInTurn(target, nextItem);
      }
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        status: "running",
      });
    }

    case "text.delta": {
      if (session.v2TurnIds.has(event.turnId)) {
        return withUpdatedSession(store, sessionId, {
          ...session,
          lastSeq: nextLastSeq,
        });
      }
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      let target = turns[index]!;
      // Close any open reasoning item when assistant prose begins
      target = {
        ...target,
        items: target.items.map((item) =>
          item.kind === "reasoning" && item.status === "in_progress"
            ? {
                ...item,
                status: "completed" as const,
                endedAt: event.timestamp,
                durationMs: Math.max(0, event.timestamp - item.startedAt),
              }
            : item,
        ),
      };
      const lastItem = target.items[target.items.length - 1];
      if (
        lastItem &&
        lastItem.kind === "agent_message" &&
        lastItem.status === "in_progress"
      ) {
        turns[index] = upsertItemInTurn(target, {
          ...lastItem,
          text: lastItem.text + event.delta,
        });
      } else {
        const agentItem: AgentMessageTurnItem = {
          id: `legacy-agent-${event.turnId}-${nextOrdinal(target)}`,
          turnId: event.turnId,
          ordinal: nextOrdinal(target),
          stepIndex: target.stepCount ?? 0,
          status: "in_progress",
          startedAt: event.timestamp,
          kind: "agent_message",
          text: event.delta,
        };
        turns[index] = upsertItemInTurn(target, agentItem);
      }
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        status: "running",
      });
    }

    case "tool.call_started": {
      if (session.v2TurnIds.has(event.turnId)) {
        return withUpdatedSession(store, sessionId, {
          ...session,
          lastSeq: nextLastSeq,
        });
      }
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      let target = turns[index]!;
      // Close open prose/reasoning blocks before tool call so interleaving stays chronological
      target = {
        ...target,
        items: target.items.map((item) =>
          (item.kind === "reasoning" || item.kind === "agent_message") &&
          item.status === "in_progress"
            ? { ...item, status: "completed" as const, endedAt: event.timestamp }
            : item,
        ),
      };
      const existingByCallId = target.items.find(
        (i): i is ToolCallTurnItem =>
          i.kind === "tool_call" && i.toolCallId === event.toolCallId,
      );
      if (existingByCallId) {
        return withUpdatedSession(store, sessionId, {
          ...session,
          lastSeq: nextLastSeq,
        });
      }
      const toolItem: ToolCallTurnItem = {
        id: event.toolCallId,
        turnId: event.turnId,
        ordinal: nextOrdinal(target),
        stepIndex: target.stepCount ?? 0,
        status: "in_progress",
        startedAt: event.timestamp,
        kind: "tool_call",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        toolKind: inferToolKind(event.toolName),
        args: event.args ?? {},
        argsJson: JSON.stringify(event.args ?? {}),
      };
      turns[index] = upsertItemInTurn(target, toolItem);
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        status: "running",
      });
    }

    case "tool.call_completed": {
      if (session.v2TurnIds.has(event.turnId)) {
        return withUpdatedSession(store, sessionId, {
          ...session,
          lastSeq: nextLastSeq,
        });
      }
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      const existing = target.items.find(
        (i): i is ToolCallTurnItem =>
          i.kind === "tool_call" && i.toolCallId === event.toolCallId,
      );
      const updatedTool: ToolCallTurnItem = existing
        ? {
            ...existing,
            status: event.ok ? "completed" : "failed",
            endedAt: event.timestamp,
            durationMs: event.durationMs,
            resultPreview: event.resultPreview ?? existing.resultPreview,
            output: event.resultPreview ?? existing.output,
            error: event.error,
          }
        : {
            id: event.toolCallId,
            turnId: event.turnId,
            ordinal: nextOrdinal(target),
            stepIndex: target.stepCount ?? 0,
            status: event.ok ? "completed" : "failed",
            startedAt: event.timestamp - event.durationMs,
            endedAt: event.timestamp,
            kind: "tool_call",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            toolKind: inferToolKind(event.toolName),
            args: event.args ?? {},
            durationMs: event.durationMs,
            resultPreview: event.resultPreview,
            output: event.resultPreview,
            error: event.error,
          };
      turns[index] = upsertItemInTurn(target, updatedTool);
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
      });
    }

    case "permission.requested": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      const matchingByRequestId = target.items.find(
        (i): i is ToolCallTurnItem =>
          i.kind === "tool_call" && i.approval?.requestId === event.requestId,
      );
      const matchingTool =
        matchingByRequestId ??
        (event.toolCallId
          ? target.items.find(
              (i): i is ToolCallTurnItem =>
                i.kind === "tool_call" && i.toolCallId === event.toolCallId,
            )
          : [...target.items]
              .reverse()
              .find(
                (i): i is ToolCallTurnItem =>
                  i.kind === "tool_call" &&
                  i.toolName === event.toolName &&
                  (i.status === "pending" ||
                    i.status === "in_progress" ||
                    i.status === "awaiting_approval"),
              ));

      const approvalMeta = {
        requestId: event.requestId,
        reason: event.reason,
      };

      if (matchingTool) {
        turns[index] = upsertItemInTurn(target, {
          ...matchingTool,
          status: "awaiting_approval",
          approval: approvalMeta,
        });
      } else {
        const syntheticTool: ToolCallTurnItem = {
          id: event.toolCallId ?? `approval-${event.requestId}`,
          turnId: event.turnId,
          ordinal: nextOrdinal(target),
          stepIndex: target.stepCount ?? 0,
          status: "awaiting_approval",
          startedAt: event.timestamp,
          kind: "tool_call",
          toolCallId: event.toolCallId ?? `approval-${event.requestId}`,
          toolName: event.toolName,
          toolKind: inferToolKind(event.toolName),
          args: event.args ?? {},
          approval: approvalMeta,
        };
        turns[index] = upsertItemInTurn(target, syntheticTool);
      }

      let nextStore = withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        status: "needs_input",
      });
      const parentSessionId = extractParentSessionId(sessionId);
      if (parentSessionId) {
        const parentSession = nextStore.get(parentSessionId);
        if (parentSession && parentSession.turns.length > 0) {
          const parentTurnIdx = parentSession.turns.findIndex(
            (t) => t.status === "running",
          );
          const targetIdx =
            parentTurnIdx >= 0 ? parentTurnIdx : parentSession.turns.length - 1;
          const parentTarget = parentSession.turns[targetIdx]!;
          const syntheticChildApproval: ToolCallTurnItem = {
            id: `approval-${event.requestId}`,
            turnId: parentTarget.turnId,
            ordinal: nextOrdinal(parentTarget),
            stepIndex: parentTarget.stepCount ?? 0,
            status: "awaiting_approval",
            startedAt: event.timestamp,
            kind: "tool_call",
            toolCallId: `approval-${event.requestId}`,
            toolName: event.toolName,
            toolKind: inferToolKind(event.toolName),
            args: event.args ?? {},
            approval: approvalMeta,
          };
          const nextParentTurns = [...parentSession.turns];
          nextParentTurns[targetIdx] = upsertItemInTurn(
            parentTarget,
            syntheticChildApproval,
          );
          nextStore = withUpdatedSession(nextStore, parentSessionId, {
            ...parentSession,
            turns: nextParentTurns,
            status: "needs_input",
          });
        }
      }
      return nextStore;
    }

    case "permission.resolved": {
      const turns = session.turns.map((turn) => {
        if (turn.turnId !== event.turnId) return turn;
        const nextItems = turn.items.map((item) => {
          if (
            item.kind === "tool_call" &&
            (item.approval?.requestId === event.requestId ||
              (event.toolCallId && item.toolCallId === event.toolCallId))
          ) {
            return {
              ...item,
              status:
                event.decision === "deny"
                  ? ("rejected" as const)
                  : ("in_progress" as const),
              approval: {
                requestId: event.requestId,
                ...item.approval,
                decision: event.decision,
                resolvedAt: event.timestamp,
              },
            };
          }
          return item;
        });
        return { ...turn, items: nextItems };
      });
      let nextStore = withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
        status: computeSessionStatus(turns, session.status),
      });
      const parentSessionId = extractParentSessionId(sessionId);
      if (parentSessionId) {
        const parentSession = nextStore.get(parentSessionId);
        if (parentSession) {
          const nextParentTurns = parentSession.turns.map((turn) => ({
            ...turn,
            items: turn.items.map((item) => {
              if (
                item.kind === "tool_call" &&
                item.approval?.requestId === event.requestId
              ) {
                return {
                  ...item,
                  status:
                    event.decision === "deny"
                      ? ("rejected" as const)
                      : ("completed" as const),
                  endedAt: event.timestamp,
                  approval: {
                    ...item.approval,
                    requestId: event.requestId,
                    decision: event.decision,
                    resolvedAt: event.timestamp,
                  },
                };
              }
              return item;
            }),
          }));
          nextStore = withUpdatedSession(nextStore, parentSessionId, {
            ...parentSession,
            turns: nextParentTurns,
            status: computeSessionStatus(nextParentTurns, parentSession.status),
          });
        }
      }
      return nextStore;
    }

    case "diff.proposed": {
      const { turns, index } = ensureTurn(
        session.turns,
        sessionId,
        event.turnId,
        event.timestamp,
      );
      const target = turns[index]!;
      const additions =
        event.additions ??
        event.hunks.reduce(
          (sum, h) => sum + h.lines.filter((l) => l.startsWith("+")).length,
          0,
        );
      const deletions =
        event.deletions ??
        event.hunks.reduce(
          (sum, h) => sum + h.lines.filter((l) => l.startsWith("-")).length,
          0,
        );
      const diffPayload: TurnItemDiff = {
        path: event.path,
        toolCallId: event.toolCallId,
        before: event.before,
        after: event.after,
        unifiedDiff: event.unifiedDiff,
        hunks: event.hunks,
        additions,
        deletions,
      };
      const match = event.toolCallId
        ? target.items.find(
            (i): i is ToolCallTurnItem =>
              i.kind === "tool_call" && i.toolCallId === event.toolCallId,
          )
        : [...target.items]
            .reverse()
            .find(
              (i): i is ToolCallTurnItem =>
                i.kind === "tool_call" &&
                i.toolKind === "edit" &&
                (!i.diff || i.diff.path === event.path),
            );
      if (match) {
        turns[index] = upsertItemInTurn(target, { ...match, diff: diffPayload });
      }
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        turns,
      });
    }

    case "task.started": {
      const record: TaskRecord = {
        id: event.taskId,
        kind: event.kind,
        sessionId,
        title: event.title,
        command: event.command,
        cwd: event.cwd,
        status: "running",
        tty: event.tty,
        outputPath: event.outputPath,
        bytesWritten: 0,
        startedAt: event.timestamp,
      };
      const nextTasks = [
        ...session.tasks.filter((t) => t.id !== record.id),
        record,
      ];
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        tasks: nextTasks,
      });
    }

    case "task.updated": {
      const nextTasks = session.tasks.map((t) =>
        t.id === event.taskId
          ? {
              ...t,
              status: event.status,
              bytesWritten: event.bytesWritten ?? t.bytesWritten,
              stalledReason: event.stalledReason ?? t.stalledReason,
            }
          : t,
      );
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        tasks: nextTasks,
      });
    }

    case "task.completed": {
      const exists = session.tasks.some((t) => t.id === event.taskId);
      const nextTasks: TaskRecord[] = exists
        ? session.tasks.map((t) =>
            t.id === event.taskId
              ? {
                  ...t,
                  status: event.status,
                  exitCode: event.exitCode,
                  endedAt: event.timestamp,
                }
              : t,
          )
        : [
            ...session.tasks,
            {
              id: event.taskId,
              kind: event.kind,
              sessionId,
              title: event.title,
              status: event.status,
              tty: false,
              outputPath: event.outputPath,
              bytesWritten: 0,
              exitCode: event.exitCode,
              startedAt: event.timestamp,
              endedAt: event.timestamp,
            },
          ];
      return withUpdatedSession(store, sessionId, {
        ...session,
        lastSeq: nextLastSeq,
        tasks: nextTasks,
      });
    }

    default: {
      if (nextLastSeq !== session.lastSeq) {
        return withUpdatedSession(store, sessionId, {
          ...session,
          lastSeq: nextLastSeq,
        });
      }
      return store;
    }
  }
}

/**
 * Project TurnView[] back to legacy ChatMessageItem[] for utilities or tests expecting flat messages.
 */
export function projectTurnsToLegacyMessages(
  turns: readonly TurnView[],
): ChatMessageItem[] {
  const result: ChatMessageItem[] = [];
  for (const turn of turns) {
    const userItems = turn.items.filter(
      (i): i is UserMessageTurnItem => i.kind === "user_message",
    );
    for (const u of userItems) {
      result.push({
        id: u.id,
        role: "user",
        text: u.text,
        turnId: turn.turnId,
        timestamp: u.startedAt,
      });
    }
    const thinking = turn.items
      .filter((i): i is ReasoningTurnItem => i.kind === "reasoning")
      .map((r) => r.raw || r.summary.join("\n"))
      .filter(Boolean)
      .join("\n\n");
    const toolCalls = turn.items
      .filter((i): i is ToolCallTurnItem => i.kind === "tool_call")
      .map((tc) => ({
        id: tc.toolCallId,
        turnId: turn.turnId,
        toolName: tc.toolName,
        toolKind: tc.toolKind,
        argsPreview: tc.argsJson ?? JSON.stringify(tc.args ?? {}),
        args: tc.args,
        status: (tc.status === "failed" || tc.status === "rejected"
          ? "failed"
          : tc.status === "completed"
            ? "completed"
            : "running") as "running" | "completed" | "failed",
        output: tc.output ?? tc.resultPreview ?? tc.error,
        durationMs: tc.durationMs,
      }));
    const text = turn.items
      .filter((i): i is AgentMessageTurnItem => i.kind === "agent_message")
      .map((a) => a.text)
      .join("\n\n");
    if (text || thinking || toolCalls.length > 0) {
      result.push({
        id: `${turn.turnId}-assistant`,
        role: "assistant",
        text,
        thinking: thinking || undefined,
        turnId: turn.turnId,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        usage: turn.usage
          ? {
              inputTokens: turn.usage.inputTokens,
              outputTokens: turn.usage.outputTokens,
              costUsd: turn.costUsd,
            }
          : undefined,
        timestamp: turn.startedAt,
      });
    }
  }
  return result;
}

/** Synchronous or asynchronous return value for unified storage contracts. */
export type MaybePromise<T> = T | Promise<T>;

/** Unique identifier for a conversation or agent session. */
export type SessionId = string;

/** Unique identifier for a single agent turn within a session. */
export type TurnId = string;

/** Unique identifier for a tool invocation within a turn. */
export type ToolCallId = string;

/** Origin channel for a turn or user input. */
export type ChannelSource =
  | "cli"
  | "tui"
  | "acp"
  | "web"
  | "telegram"
  | "slack"
  | "discord"
  | "whatsapp"
  | "cron"
  | "rpc"
  | "subagent"
  | (string & {});

/** Fail-closed permission evaluation outcome. */
export type PermissionDecision = "allow" | "ask" | "deny";

/** Session approval posture governing tool permission evaluation. */
export type ApprovalMode =
  | "manual"
  | "agent_auto"
  | "classifier_auto"
  | "full_auto";

/** Model reasoning effort level. */
export type EffortLevel = "low" | "medium" | "high" | "max";

/** Agent execution posture controlling whether mutating tools are permitted. */
export type PlanMode = "act" | "plan";

/** Semantic category for a tool definition in Turn Items v2. */
export type ToolKind =
  | "read"
  | "search"
  | "edit"
  | "exec"
  | "web"
  | "mcp"
  | "agent"
  | "canvas"
  | "other";

/** Lifecycle state of a TurnItem (especially tool calls and subagents). */
export type ItemStatus =
  | "pending"
  | "awaiting_approval"
  | "in_progress"
  | "completed"
  | "failed"
  | "rejected"
  | "cancelled";

/** Terminal or active status of a turn. */
export type TurnStatus = "running" | "completed" | "interrupted" | "failed";

/** Origin of a user message turn item. */
export type UserMessageOrigin = "prompt" | "steer" | "queued_follow_up";

/** Streamable delta field name for `item.delta` events. */
export type ItemDeltaField = "text" | "summary" | "raw" | "output" | "argsJson";

/** Execution status for a structured step item in a live plan card. */
export type PlanStepStatus =
  | "pending"
  | "in_progress"
  | "done"
  | "skipped"
  | "failed";

/** Structured live step tracked during a turn via `update_plan`. */
export interface PlanStepItem {
  title: string;
  status: PlanStepStatus;
}

/** Target scope for rewinding session state to a checkpoint. */
export type RewindScope = "both" | "conversation" | "workspace";

/** A single unified-diff hunk with per-hunk acceptance state. */
export interface DiffHunk {
  id: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: string[];
  status: "pending" | "accepted" | "rejected";
}

/** Placement entrypoint for a rendered canvas surface. */
export type CanvasEntrypoint = "inline" | "aux_pane" | "global";

/** Rendering kind for a canvas surface. */
export type CanvasKind = "mcp_app" | "sidecar" | "generative_ui";

/** Token usage statistics reported at the end of a turn or model call. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** Inline interactive approval metadata attached to a `tool_call` TurnItem. */
export interface TurnItemApproval {
  requestId: string;
  decision?: PermissionDecision;
  reason?: string;
  scope?: string;
  resolvedAt?: number;
}

/** Inline file diff payload attached to a `tool_call` TurnItem and `turn.diff_updated`. */
export interface TurnItemDiff {
  path: string;
  toolCallId?: ToolCallId;
  before?: string;
  after?: string;
  unifiedDiff: string;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
}

/** Common fields shared by every Turn Items v2 item. */
export interface TurnItemBase {
  id: string;
  turnId: TurnId;
  ordinal: number;
  stepIndex: number;
  status: ItemStatus;
  startedAt: number;
  endedAt?: number;
  parentItemId?: string;
}

export interface UserMessageTurnItem extends TurnItemBase {
  kind: "user_message";
  origin: UserMessageOrigin;
  text: string;
}

export interface AgentMessageTurnItem extends TurnItemBase {
  kind: "agent_message";
  text: string;
}

export interface ReasoningTurnItem extends TurnItemBase {
  kind: "reasoning";
  summary: string[];
  raw?: string;
  redacted?: boolean;
  durationMs?: number;
}

export interface ToolCallTurnItem extends TurnItemBase {
  kind: "tool_call";
  toolCallId: ToolCallId;
  toolName: string;
  toolKind: ToolKind;
  args: Record<string, unknown>;
  argsJson?: string;
  output?: string;
  outputTruncated?: boolean;
  resultRef?: string;
  resultPreview?: string;
  error?: string;
  durationMs?: number;
  approval?: TurnItemApproval;
  diff?: TurnItemDiff;
  semanticNote?: string;
  backgrounded?: boolean;
  taskId?: string;
  outputPath?: string;
}

export interface PlanTurnItem extends TurnItemBase {
  kind: "plan";
  steps: PlanStepItem[];
  explanation?: string;
}

export interface SubagentTurnItem extends TurnItemBase {
  kind: "subagent";
  taskId: string;
  childSessionId: SessionId;
  role: string;
  depth: number;
  prompt?: string;
  summary?: string;
  ok?: boolean;
  error?: string;
}

export interface CompactionTurnItem extends TurnItemBase {
  kind: "compaction";
  tier: "micro" | "auto" | "handoff";
  tokensBefore: number;
  tokensAfter: number;
  summary?: string;
}

export interface CanvasTurnItem extends TurnItemBase {
  kind: "canvas";
  canvasId: string;
  canvasKind: CanvasKind;
  entrypoint: CanvasEntrypoint;
  title: string;
  resourceUri: string;
  serverName?: string;
  html?: string;
  metadata?: Record<string, unknown>;
}

export interface NoticeTurnItem extends TurnItemBase {
  kind: "notice";
  level: "info" | "warning" | "error";
  message: string;
  code?: string;
  retryAttempt?: number;
  maxRetries?: number;
  retryAfterMs?: number;
}

export interface CheckpointTurnItem extends TurnItemBase {
  kind: "checkpoint";
  checkpointId: string;
  entryId: string;
  postTurnCommitHash?: string;
  filesChanged?: string[];
  promptPreview?: string;
}

/** Discriminated union of all 10 Turn Items v2 item kinds. */
export type TurnItem =
  | UserMessageTurnItem
  | AgentMessageTurnItem
  | ReasoningTurnItem
  | ToolCallTurnItem
  | PlanTurnItem
  | SubagentTurnItem
  | CompactionTurnItem
  | CanvasTurnItem
  | NoticeTurnItem
  | CheckpointTurnItem;

/** Union of all valid TurnItem kind discriminants. */
export type TurnItemKind = TurnItem["kind"];

/** Hydrated view of a single turn and its ordered items for `/api/sessions/:id/turns`. */
export interface TurnView {
  turnId: TurnId;
  sessionId: SessionId;
  status: TurnStatus;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  apiDurationMs?: number;
  stepCount?: number;
  retryCount?: number;
  usage?: TokenUsage;
  costUsd?: number;
  error?: string;
  items: TurnItem[];
}

/** Unified background task category managed by `TaskRegistry`. */
export type TaskKind = "bash" | "subagent" | "cron" | "dream";

/** Lifecycle state of a tracked background task. */
export type TaskStatus = "running" | "completed" | "failed" | "killed" | "lost";

/** Durable background task record stored in SQLite `tasks` table. */
export interface TaskRecord {
  id: string;
  kind: TaskKind;
  sessionId: SessionId;
  title: string;
  command?: string;
  cwd?: string;
  status: TaskStatus;
  pid?: number;
  pgid?: number;
  tty: boolean;
  outputPath: string;
  bytesWritten: number;
  exitCode?: number | null;
  stalledReason?: string;
  startedAt: number;
  endedAt?: number;
}

/** Lightweight streaming output event emitted by tools via `ToolContext.emit`. */
export interface ToolOutputEvent {
  type: "output";
  chunk: string;
  stream?: "stdout" | "stderr";
}

/**
 * Execution context passed to tools during a turn.
 * Carries session identity, workspace root, cancellation signal, and the
 * non-escalating permission ceiling.
 */
export interface ToolContext {
  sessionId: SessionId;
  turnId: TurnId;
  toolCallId: ToolCallId;
  workspaceDir: string;
  abortSignal: AbortSignal;
  permissionCeiling: PermissionDecision;
  agentDepth?: number;
  parentSessionId?: SessionId;
  parentItemId?: string;
  emit?: (event: HarnessEvent | ToolOutputEvent) => void;
}

/** Optional Turn Items v2 envelope metadata stamped on every emitted HarnessEvent. */
export interface HarnessEventEnvelopeMeta {
  v?: 2;
  seq?: number;
  itemId?: string;
  parentItemId?: string;
}

/** Raw event variants before v2 envelope metadata distribution. */
export type HarnessEventPayload =
  | {
      type: "turn.started";
      sessionId: SessionId;
      turnId: TurnId;
      channel: ChannelSource;
      timestamp: number;
    }
  | {
      type: "turn.completed";
      sessionId: SessionId;
      turnId: TurnId;
      status?: Exclude<TurnStatus, "running">;
      error?: string;
      usage?: TokenUsage;
      costUsd?: number;
      durationMs?: number;
      apiDurationMs?: number;
      stepCount?: number;
      retryCount?: number;
      timestamp: number;
    }
  | {
      type: "turn.failed";
      sessionId: SessionId;
      turnId: TurnId;
      error: string;
      recoverable: boolean;
      timestamp: number;
    }
  | {
      type: "turn.cancelled";
      sessionId: SessionId;
      turnId: TurnId;
      reason?: string;
      timestamp: number;
    }
  | {
      type: "step.started";
      sessionId: SessionId;
      turnId: TurnId;
      stepIndex: number;
      modelId?: string;
      timestamp: number;
    }
  | {
      type: "step.retrying";
      sessionId: SessionId;
      turnId: TurnId;
      stepIndex: number;
      attempt: number;
      maxAttempts: number;
      reason: string;
      retryAfterMs?: number;
      fallbackModelId?: string;
      timestamp: number;
    }
  | {
      type: "step.completed";
      sessionId: SessionId;
      turnId: TurnId;
      stepIndex: number;
      modelId?: string;
      usage?: TokenUsage;
      durationMs: number;
      finishReason?: string;
      timestamp: number;
    }
  | {
      type: "item.started";
      sessionId: SessionId;
      turnId: TurnId;
      itemId: string;
      item: TurnItem;
      timestamp: number;
    }
  | {
      type: "item.delta";
      sessionId: SessionId;
      turnId: TurnId;
      itemId: string;
      field: ItemDeltaField;
      delta: string;
      partIndex?: number;
      stream?: "stdout" | "stderr";
      timestamp: number;
    }
  | {
      type: "item.updated";
      sessionId: SessionId;
      turnId: TurnId;
      itemId: string;
      patch: Partial<TurnItem>;
      timestamp: number;
    }
  | {
      type: "item.completed";
      sessionId: SessionId;
      turnId: TurnId;
      itemId: string;
      item: TurnItem;
      timestamp: number;
    }
  | {
      type: "turn.plan_updated";
      sessionId: SessionId;
      turnId: TurnId;
      steps: PlanStepItem[];
      timestamp: number;
    }
  | {
      type: "turn.diff_updated";
      sessionId: SessionId;
      turnId: TurnId;
      diffs: TurnItemDiff[];
      totalAdditions: number;
      totalDeletions: number;
      timestamp: number;
    }
  | {
      type: "turn.usage_updated";
      sessionId: SessionId;
      turnId: TurnId;
      usage: TokenUsage;
      costUsd: number;
      contextWindow: number;
      utilizationPct: number;
      timestamp: number;
    }
  | {
      type: "plan.updated";
      sessionId: SessionId;
      turnId: TurnId;
      steps: PlanStepItem[];
      timestamp: number;
    }
  | {
      type: "plan_mode.changed";
      sessionId: SessionId;
      mode: PlanMode;
      timestamp: number;
    }
  | {
      type: "context.updated";
      sessionId: SessionId;
      inputTokens: number;
      outputTokens: number;
      contextWindow: number;
      utilizationPct: number;
      costUsd: number;
      timestamp: number;
    }
  | {
      type: "text.delta";
      sessionId: SessionId;
      turnId: TurnId;
      delta: string;
      timestamp: number;
    }
  | {
      type: "thinking.delta";
      sessionId: SessionId;
      turnId: TurnId;
      delta: string;
      timestamp: number;
    }
  | {
      type: "tool.call_started";
      sessionId: SessionId;
      turnId: TurnId;
      toolCallId: ToolCallId;
      toolName: string;
      args: Record<string, unknown>;
      timestamp: number;
    }
  | {
      type: "tool.call_completed";
      sessionId: SessionId;
      turnId: TurnId;
      toolCallId: ToolCallId;
      toolName: string;
      args?: Record<string, unknown>;
      ok: boolean;
      durationMs: number;
      resultPreview?: string;
      error?: string;
      timestamp: number;
    }
  | {
      type: "permission.requested";
      sessionId: SessionId;
      turnId: TurnId;
      requestId: string;
      toolCallId?: ToolCallId;
      toolName: string;
      args: Record<string, unknown>;
      reason?: string;
      timestamp: number;
    }
  | {
      type: "permission.resolved";
      sessionId: SessionId;
      turnId: TurnId;
      requestId: string;
      toolCallId?: ToolCallId;
      decision: PermissionDecision;
      timestamp: number;
    }
  | {
      type: "compaction.triggered";
      sessionId: SessionId;
      tier: "micro" | "auto" | "handoff";
      tokensBefore: number;
      tokensAfter: number;
      timestamp: number;
    }
  | {
      type: "subagent.spawned";
      sessionId: SessionId;
      turnId?: TurnId;
      taskId?: string;
      childSessionId: SessionId;
      role: string;
      depth: number;
      timestamp: number;
    }
  | {
      type: "subagent.completed";
      sessionId: SessionId;
      turnId?: TurnId;
      taskId?: string;
      childSessionId: SessionId;
      ok: boolean;
      summary?: string;
      timestamp: number;
    }
  | {
      type: "task.started";
      sessionId: SessionId;
      taskId: string;
      kind: TaskKind;
      title: string;
      command?: string;
      cwd?: string;
      tty: boolean;
      outputPath: string;
      timestamp: number;
    }
  | {
      type: "task.updated";
      sessionId: SessionId;
      taskId: string;
      kind: TaskKind;
      status: TaskStatus;
      bytesWritten?: number;
      stalledReason?: string;
      timestamp: number;
    }
  | {
      type: "task.completed";
      sessionId: SessionId;
      taskId: string;
      kind: TaskKind;
      status: Exclude<TaskStatus, "running">;
      title: string;
      exitCode?: number | null;
      outputPath: string;
      tail?: string;
      timestamp: number;
    }
  | {
      type: "session.queued";
      sessionId: SessionId;
      mode: "steer" | "followUp" | "collect";
      queueDepth: number;
      timestamp: number;
    }
  | {
      type: "mode.changed";
      sessionId: SessionId;
      mode: ApprovalMode;
      previousMode?: ApprovalMode;
      reason?: string;
      timestamp: number;
    }
  | {
      type: "model.changed";
      sessionId: SessionId;
      modelId: string;
      previousModelId?: string;
      effort?: EffortLevel;
      timestamp: number;
    }
  | {
      type: "checkpoint.created";
      sessionId: SessionId;
      checkpointId: string;
      entryId: string;
      postTurnCommitHash?: string;
      timestamp: number;
    }
  | {
      type: "session.rewound";
      sessionId: SessionId;
      targetCheckpointId: string;
      scope: RewindScope;
      newHeadEntryId: string | null;
      timestamp: number;
    }
  | {
      type: "registry.updated";
      sessionId: SessionId;
      action: "install" | "remove" | "sync" | "registry_added";
      targetId: string;
      timestamp: number;
    }
  | {
      type: "diff.proposed";
      sessionId: SessionId;
      turnId: TurnId;
      toolCallId?: ToolCallId;
      path: string;
      before: string;
      after: string;
      unifiedDiff: string;
      hunks: DiffHunk[];
      additions?: number;
      deletions?: number;
      timestamp: number;
    }
  | {
      type: "diff.hunk_resolved";
      sessionId: SessionId;
      path: string;
      hunkId: string;
      resolution: "accepted" | "rejected";
      comment?: string;
      timestamp: number;
    }
  | {
      type: "canvas.render";
      sessionId: SessionId;
      canvasId: string;
      kind: CanvasKind;
      entrypoint: CanvasEntrypoint;
      title: string;
      resourceUri: string;
      serverName?: string;
      html?: string;
      metadata?: Record<string, unknown>;
      timestamp: number;
    }
  | {
      type: "canvas.update";
      sessionId: SessionId;
      canvasId: string;
      payload: Record<string, unknown>;
      timestamp: number;
    }
  | {
      type: "error";
      sessionId: SessionId;
      message: string;
      code?: string;
      recoverable?: boolean;
      timestamp: number;
    };

type DistributeEnvelopeMeta<U> = U extends unknown
  ? U & HarnessEventEnvelopeMeta
  : never;

/** Discriminated union of all runtime events emitted on the Harness EventBus. */
export type HarnessEvent = DistributeEnvelopeMeta<HarnessEventPayload>;

/**
 * Turn Items v2 stamped envelope guaranteed to carry `v: 2` and a monotonic
 * per-session `seq` assigned by `EventBus`.
 */
export type HarnessEventEnvelopeV2<E extends HarnessEvent = HarnessEvent> =
  E & {
    v: 2;
    seq: number;
    sessionId: SessionId;
    turnId?: TurnId;
    itemId?: string;
    parentItemId?: string;
    timestamp: number;
  };

/** Union of all valid HarnessEvent discriminant strings. */
export type HarnessEventType = HarnessEvent["type"];

/** Narrows HarnessEvent to the variant(s) matching event type T. */
export type HarnessEventByType<T extends HarnessEventType> = Extract<
  HarnessEvent,
  { type: T }
>;

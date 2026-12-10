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
  emit?: (event: HarnessEvent) => void;
}

/** Discriminated union of all runtime events emitted on the Harness EventBus. */
export type HarnessEvent =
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
      usage?: TokenUsage;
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
      childSessionId: SessionId;
      role: string;
      depth: number;
      timestamp: number;
    }
  | {
      type: "subagent.completed";
      sessionId: SessionId;
      childSessionId: SessionId;
      ok: boolean;
      summary?: string;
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
      path: string;
      before: string;
      after: string;
      unifiedDiff: string;
      hunks: DiffHunk[];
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

/** Union of all valid HarnessEvent discriminant strings. */
export type HarnessEventType = HarnessEvent["type"];

/** Narrows HarnessEvent to the variant(s) matching event type T. */
export type HarnessEventByType<T extends HarnessEventType> = Extract<
  HarnessEvent,
  { type: T }
>;

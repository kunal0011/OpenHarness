import type {
  ApprovalMode,
  CanvasEntrypoint,
  CanvasKind,
  ChannelSource,
  DiffHunk,
  HarnessEvent,
  PermissionDecision,
  RewindScope,
  SessionId,
  TurnId,
} from "@harness/core";

export type {
  ApprovalMode,
  CanvasEntrypoint,
  CanvasKind,
  ChannelSource,
  DiffHunk,
  HarnessEvent,
  PermissionDecision,
  RewindScope,
  SessionId,
  TurnId,
};

export interface DesktopSessionRecord {
  id: SessionId;
  title: string | null;
  channel: ChannelSource;
  workspaceDir: string | null;
  headEntryId: string | null;
  createdAt: number;
  updatedAt: number;
  metadata: Record<string, unknown> | null;
}

export interface DesktopCheckpointRecord {
  id: string;
  sessionId: SessionId;
  entryId: string;
  parentCheckpointId: string | null;
  preTurnCommitHash: string | null;
  postTurnCommitHash: string | null;
  filesChanged: string[];
  promptPreview: string;
  createdAt: number;
}

export interface ProposedDiffEntry {
  path: string;
  before: string;
  after: string;
  unifiedDiff: string;
  hunks: DiffHunk[];
  comments?: Record<string, string[]>;
}

export interface CanvasSurfaceItem {
  canvasId: string;
  sessionId: SessionId;
  kind: CanvasKind;
  entrypoint: CanvasEntrypoint;
  title: string;
  resourceUri: string;
  serverName?: string;
  html?: string;
  metadata?: Record<string, unknown>;
}

export interface PendingPermissionPrompt {
  requestId: string;
  sessionId: SessionId;
  turnId: TurnId;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
}

export interface InstallDeepLinkConfirmation {
  type: string;
  id: string;
  source?: string;
  scope?: string;
  rawUri: string;
}

export interface SubagentInboxItem {
  childSessionId: SessionId;
  role: string;
  status: "running" | "completed" | "failed";
  summary?: string;
  depth?: number;
}

export interface TerminalLogEntry {
  id: string;
  toolName: string;
  status: "running" | "completed" | "failed";
  argsPreview?: string;
  output?: string;
  durationMs?: number;
  timestamp: number;
}

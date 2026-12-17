import type {
  AgentMessageTurnItem,
  ApprovalMode,
  CanvasEntrypoint,
  CanvasKind,
  CanvasTurnItem,
  ChannelSource,
  CheckpointTurnItem,
  CompactionTurnItem,
  DiffHunk,
  EffortLevel,
  HarnessEvent,
  ItemStatus,
  NoticeTurnItem,
  PermissionDecision,
  PlanMode,
  PlanStepItem,
  PlanStepStatus,
  PlanTurnItem,
  ReasoningTurnItem,
  RewindScope,
  SessionId,
  SubagentTurnItem,
  TaskKind,
  TaskRecord,
  TaskStatus,
  TokenUsage,
  ToolCallTurnItem,
  ToolKind,
  TurnId,
  TurnItem,
  TurnItemApproval,
  TurnItemDiff,
  TurnItemKind,
  TurnStatus,
  TurnView,
  UserMessageOrigin,
  UserMessageTurnItem,
} from "@harness/core";

export type {
  AgentMessageTurnItem,
  ApprovalMode,
  CanvasEntrypoint,
  CanvasKind,
  CanvasTurnItem,
  ChannelSource,
  CheckpointTurnItem,
  CompactionTurnItem,
  DiffHunk,
  EffortLevel,
  HarnessEvent,
  ItemStatus,
  NoticeTurnItem,
  PermissionDecision,
  PlanMode,
  PlanStepItem,
  PlanStepStatus,
  PlanTurnItem,
  ReasoningTurnItem,
  RewindScope,
  SessionId,
  SubagentTurnItem,
  TaskKind,
  TaskRecord,
  TaskStatus,
  TokenUsage,
  ToolCallTurnItem,
  ToolKind,
  TurnId,
  TurnItem,
  TurnItemApproval,
  TurnItemDiff,
  TurnItemKind,
  TurnStatus,
  TurnView,
  UserMessageOrigin,
  UserMessageTurnItem,
};

export type ActivityView =
  | "agent"
  | "inbox"
  | "explorer"
  | "git"
  | "marketplace"
  | "spaces"
  | "automations"
  | "settings";

export type LayoutPreset = "agent" | "ide" | "review";

export type BottomTab = "pty" | "tasks" | "tools" | "logs";

export type InspectorTab =
  | "diffs"
  | "code"
  | "preview"
  | "canvas"
  | "checkpoints"
  | "subagent"
  | "terminal";

export interface InspectorTabItem {
  id: string;
  kind: InspectorTab;
  title: string;
  filePath?: string;
  canvasId?: string;
  subagent?: {
    childSessionId: string;
    role: string;
    prompt?: string;
    loading?: boolean;
  };
  taskId?: string;
}

export type ThreadProgressState =
  | "idle"
  | "running"
  | "approval"
  | "unread_done"
  | "error";

export type AccessPreset = "ask_first" | "auto_edit" | "full_access";

export type ResponsiveBreakpoint = "wide" | "medium" | "compact" | "narrow";

export interface ProjectEntry {
  path: string;
  name: string;
  addedAt: number;
}

export interface ContextTelemetry {
  inputTokens: number;
  outputTokens: number;
  contextWindow: number;
  utilizationPct: number;
  costUsd: number;
  systemTokens?: number;
  toolsTokens?: number;
  memoryTokens?: number;
  historyTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitPct?: number;
}

export interface SlashCommandEntry {
  name: string;
  description: string;
  source?: "builtin" | "project" | "user";
  template?: string;
}

export interface PtySummary {
  ptyId: string;
  pid?: number;
  cwd?: string;
  createdAt?: number;
  sessionId?: SessionId;
  attachTaskId?: string;
}

export interface WorkspaceSearchMatch {
  path: string;
  line: number;
  column?: number;
  text: string;
}

export interface WorktreeDiffInfo {
  ok: boolean;
  sessionId: SessionId;
  branchName: string;
  worktreePath: string;
  baseRepoDir: string;
  status: GitStatusInfo;
  diff: string;
}

export interface ProviderSecretStatus {
  envVar:
    | "ANTHROPIC_API_KEY"
    | "OPENAI_API_KEY"
    | "GOOGLE_GENERATIVE_AI_API_KEY"
    | "OLLAMA_API_KEY"
    | "HARNESS_CLOUD_TOKEN"
    | "AWS_ACCESS_KEY_ID"
    | "AWS_SECRET_ACCESS_KEY"
    | "AWS_REGION";
  label: string;
  configured: boolean;
  maskedHint?: string;
  updatedAt?: number;
  source?: string;
}

export interface FileContextActionPayload {
  action: "open" | "attach" | "diff" | "new-window";
  relativePath: string;
}

export interface WorkspaceChangePayload {
  workspaceDir: string;
  paths: string[];
}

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
  toolCallId?: string;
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

export interface ToolCallCardItem {
  id: string;
  turnId?: string;
  toolName: string;
  toolKind?: ToolKind;
  argsPreview: string;
  args?: Record<string, unknown>;
  status: "running" | "completed" | "failed";
  output?: string;
  durationMs?: number;
  recovered?: boolean;
}

export interface ChatMessageItem {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  thinking?: string;
  turnId?: string;
  toolCalls?: ToolCallCardItem[];
  attachedFiles?: string[];
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
  };
  timestamp?: number;
}

export interface WorkspaceTreeNode {
  name: string;
  path: string;
  type: "file" | "dir";
  size?: number;
  extension?: string;
  children?: WorkspaceTreeNode[];
}

export interface GitFileStatusEntry {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
}

export interface GitStatusInfo {
  isGitRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: GitFileStatusEntry[];
  dirty?: number;
}

export interface WorkspaceInfo {
  workspaceDir: string;
  git: GitStatusInfo;
}

export interface OpenEditorTab {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  language: string;
  binary: boolean;
  dirty: boolean;
}

export interface MarketplaceCatalogItem {
  pluginId: string;
  marketplace: string;
  installed: boolean;
  scope?: string;
  entry: {
    name: string;
    version?: string;
    description?: string;
    author?: string;
    source?: unknown;
  };
}

export interface MarketplaceRegistryRecord {
  name: string;
  source: Record<string, unknown>;
  scope: string;
  pluginCount: number;
}

export interface RegisteredAgentSummary {
  id: string;
  name: string;
  description?: string;
  model?: string;
  source?: string;
  pluginId?: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  filePath: string;
  license?: string;
}

export interface McpServerSummary {
  name: string;
  tools: Array<{
    name: string;
    description?: string;
    visibility?: string[];
  }>;
}

export interface SpaceSummary {
  spaceId: string;
  name: string;
  ownerId: string;
  description?: string;
  repoUrl?: string;
  createdAt?: number;
  updatedAt?: number;
  egressPolicy?: Record<string, unknown>;
  pinnedDocs?: Array<{ docId: string; title: string }>;
  members?: Array<{ userId: string; role: string }>;
}

export interface CronJobRecord {
  id: string;
  name?: string;
  schedule?: string;
  intervalMs?: number;
  sessionId?: string;
  prompt: string;
  noAgent?: boolean;
  enabled?: boolean;
  lastRunAt?: number;
  nextRunAt?: number;
  lastStatus?: string;
}

export interface DaemonLogRecord {
  stream: "stdout" | "stderr" | "system";
  line: string;
  timestamp: number;
}

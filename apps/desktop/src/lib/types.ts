import type {
  ApprovalMode,
  CanvasEntrypoint,
  CanvasKind,
  ChannelSource,
  DiffHunk,
  EffortLevel,
  HarnessEvent,
  PermissionDecision,
  PlanMode,
  PlanStepItem,
  PlanStepStatus,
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
  EffortLevel,
  HarnessEvent,
  PermissionDecision,
  PlanMode,
  PlanStepItem,
  PlanStepStatus,
  RewindScope,
  SessionId,
  TurnId,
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

export type BottomTab = "pty" | "tools" | "logs";

export type InspectorTab =
  | "diffs"
  | "code"
  | "preview"
  | "canvas"
  | "checkpoints";

export type ThreadProgressState =
  | "idle"
  | "running"
  | "approval"
  | "unread_done"
  | "error";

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
    | "HARNESS_CLOUD_TOKEN";
  label: string;
  configured: boolean;
  maskedHint?: string;
  updatedAt?: number;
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
  argsPreview: string;
  status: "running" | "completed" | "failed";
  output?: string;
  durationMs?: number;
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
}

export interface DaemonLogRecord {
  stream: "stdout" | "stderr" | "system";
  line: string;
  timestamp: number;
}

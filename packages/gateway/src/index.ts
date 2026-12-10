export {
  GatewayServer,
  DEFAULT_GATEWAY_HOST,
  DEFAULT_GATEWAY_PORT,
  DEFAULT_CLOUD_GATEWAY_HOST,
  DEFAULT_CLOUD_GATEWAY_PORT,
  DEFAULT_MAX_REPLAY_EVENTS,
  type GatewayServerConfig,
  type GatewayServerOptions,
  type GatewayTurnRequest,
  type LogSeverity,
  type PermissionPromptRequest,
  type RateLimitConfig,
  type SubagentOrchestratorLike,
} from "./server";

export type {
  ChannelAdapter,
  GatewayHandle,
  InboundDispatchResult,
  InboundMessage,
  InboundMessageHandler,
  OutboundChunk,
  OutboundTarget,
} from "./channel-adapter";

export {
  PairingManager,
  type PairingManagerOptions,
  type PairingStoreLike,
} from "./pairing";

export {
  CronScheduler,
  matchesCronExpression,
  type CronJobDefinition,
  type CronRunResult,
  type CronSchedulerOptions,
  type CronWakeupContext,
} from "./cron";

export {
  AuthMiddleware,
  ForbiddenError,
  UnauthorizedError,
  evaluateEffectivePermissions,
  type ActorIdentity,
  type AgentCapabilityRole,
  type AuthMiddlewareOptions,
  type EffectivePermissions,
  type VerifiedJwtClaims,
} from "./auth-middleware";

export * as Y from "yjs";

export {
  DEFAULT_AWARENESS_TTL_MS,
  DEFAULT_LEASE_TTL_MS,
  LeaseConflictError,
  RoomActor,
  RoomManager,
  StaleLeaseEpochError,
  type AwarenessEntry,
  type AwarenessPresence,
  type ConflictPreviewResolutionResult,
  type EnqueueApprovalInput,
  type LeaseRecord,
  type PendingDiffPreview,
  type RoomActorOptions,
  type RoomApprovalRecord,
  type StagedPatchInput,
  type StagedPatchResult,
} from "./room-actor";

export {
  createCloudGatewayFromEnv,
  type CloudGatewayRuntime,
} from "./cloud-entry";

export {
  WorkspaceAccessError,
  detectMonacoLanguage,
  getWorkspaceGitDiff,
  getWorkspaceGitStatus,
  listWorkspaceTree,
  readWorkspaceFile,
  resolveWorkspacePath,
  writeWorkspaceFile,
  type GitFileStatusEntry,
  type WorkspaceFileReadResult,
  type WorkspaceFileWriteResult,
  type WorkspaceGitDiffResult,
  type WorkspaceGitStatusResult,
  type WorkspaceTreeNode,
} from "./workspace-api";

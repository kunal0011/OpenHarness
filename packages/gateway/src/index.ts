export {
  GatewayServer,
  WorktreeWorkspaceMismatchError,
  DEFAULT_GATEWAY_HOST,
  DEFAULT_GATEWAY_PORT,
  DEFAULT_CLOUD_GATEWAY_HOST,
  DEFAULT_CLOUD_GATEWAY_PORT,
  DEFAULT_MAX_REPLAY_EVENTS,
  type FileTimeLike,
  type GatewayServerConfig,
  type GatewayServerOptions,
  type GatewayTurnRequest,
  type LogSeverity,
  type OutputStoreLike,
  type PermissionPromptRequest,
  type ProcessManagerLike,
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
  type CronJobStoreLike,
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

export {
  createFirebaseJwtVerifier,
  FIREBASE_X509_CERTS_URL,
  type FirebaseJwtVerifierOptions,
} from "./firebase-auth";

export {
  QuotaManager,
  QuotaExceededError,
  InMemoryQuotaStore,
  FirestoreQuotaStore,
  PLAN_LIMITS,
  type BillingPlanId,
  type PlanLimits,
  type UserEntitlement,
  type MonthlyUsageRecord,
  type QuotaStoreLike,
  type QuotaManagerOptions,
} from "./quota-manager";

export {
  StripeBillingService,
  StripeSignatureError,
  verifyStripeWebhookSignature,
  type StripeBillingOptions,
  type StripeWebhookEvent,
} from "./stripe-billing";

export * as Y from "yjs";

export {
  DEFAULT_AWARENESS_TTL_MS,
  DEFAULT_LEASE_TTL_MS,
  ROOM_SNAPSHOT_ARTIFACT_PATH,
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
  type RoomStateStoreLike,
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
  searchWorkspace,
  writeWorkspaceFile,
  type GitFileStatusEntry,
  type WorkspaceFileReadResult,
  type WorkspaceFileWriteResult,
  type WorkspaceGitDiffResult,
  type WorkspaceGitStatusResult,
  type WorkspaceSearchResult,
  type WorkspaceSymbolMatch,
  type WorkspaceTreeNode,
} from "./workspace-api";

export {
  PtyHost,
  DEFAULT_PTY_SCROLLBACK_BYTES,
  type CreatePtySessionOptions,
  type PtyClientListener,
  type PtySessionInfo,
} from "./pty-host";

export {
  hydrateTurnsFromJsonlEntries,
  projectV2EventToLegacy,
  type TranscriptEntryLike,
} from "./v2-legacy-adapter";

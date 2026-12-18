export {
  PathGuard,
  PathGuardError,
  classifyPath,
  evaluatePathAccess,
  resolveSafeRealPath,
  type PathAccessDecision,
  type PathAccessOptions,
  type PathAction,
  type PathCheckResult,
  type PathGuardOptions,
  type PathZone,
} from "./path-guard";

export {
  ApprovalPolicyEngine,
  ApprovalPolicyError,
  PermissionEngine,
  clampPermission,
  isInteractiveChannel,
  matchesCommandPrefixRule,
  parseSimpleShellCommand,
  type ApprovalDecisionSource,
  type ApprovalEvaluateInput,
  type ApprovalPolicyEngineOptions,
  type ApprovalPolicyEvaluation,
  type PermissionArgPattern,
  type PermissionEngineOptions,
  type PermissionEvaluation,
  type PermissionGrantRecord,
  type PermissionGrantScope,
  type PermissionGrantStoreLike,
  type PermissionRule,
  type PermissionToolTarget,
  type UpsertPermissionGrantInput,
} from "./permission-engine";

export {
  DENIAL_LIMITS,
  DenialCircuitBreaker,
  SafetyReviewer,
  TwoStageXmlSafetyClassifier,
  stripAssistantProse,
  type CircuitBreakerStatus,
  type ClassifierConversationMessage,
  type ClassifierModelCaller,
  type DenialCircuitBreakerOptions,
  type SafetyModelReviewer,
  type SafetyPattern,
  type SafetyReviewMode,
  type SafetyReviewResult,
  type SafetyReviewerOptions,
  type TwoStageXmlSafetyClassifierOptions,
  type XmlClassifierInput,
  type XmlClassifierResult,
} from "./safety-reviewer";

export {
  DANGEROUS_INJECTION_ENV_PATTERN,
  SECRET_ENV_KEY_PATTERN,
  buildSanitizedUserPtyEnv,
  isDangerousInjectionEnvKey,
  isSecretEnvKey,
  sanitizeSandboxEnv,
  readStreamHeadTail,
  defaultSandboxSpawn,
  type SanitizeSandboxEnvOptions,
  type SandboxBackend,
  type SandboxBackendName,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxSpawnFn,
} from "./backends/types";

export {
  SeatbeltBackend,
  type SeatbeltBackendOptions,
  type SeatbeltExecOptions,
} from "./backends/seatbelt";
export { BwrapBackend, type BwrapBackendOptions } from "./backends/bwrap";
export { DockerBackend, type DockerBackendOptions } from "./backends/docker";
export {
  MicroVmBackend,
  createSandboxBackend,
  type CreateSandboxBackendOptions,
  type MicroVmProvider,
} from "./backends/microvm";
export {
  GceSpotGvisorProvider,
  buildTenantWorkspaceGcsPrefix,
  createEnvdWssExecClient,
  mintEphemeralEnvdToken,
  type EnvdExecClient,
  type GceSpotClient,
  type GceSpotGvisorProviderOptions,
  type GceSpotMachineType,
  type GceSpotStartConfig,
  type GceSpotStopConfig,
  type GceSpotVmState,
  type GcsSyncClient,
  type GcsSyncOptions,
} from "./backends/gce-spot";
export {
  CloudRunJobProvider,
  type CloudRunJobClient,
  type CloudRunJobExecutionRequest,
  type CloudRunJobProviderOptions,
} from "./backends/cloud-run-job";
export {
  GcpCloudRunJobClient,
  GcpComputeSpotClient,
  createGcpAccessTokenProvider,
  type GcpAccessTokenProvider,
  type GcpAuthOptions,
  type GcpCloudRunJobClientOptions,
  type GcpComputeSpotClientOptions,
} from "./backends/gcp-compute-client";
export {
  SpaceSandboxSession,
  SpaceSandboxUnavailableError,
  checkSpaceSandboxCapabilities,
  type EnvdEndpointConfig,
  type SpaceSandboxBackendKind,
  type SpaceSandboxCapabilityStatus,
  type SpaceSandboxSessionOptions,
  type SpaceSandboxStatus,
} from "./space-sandbox-session";

export {
  EgressProxy,
  PLACEHOLDER_PREFIX,
  PlaceholderRegistry,
  isBlockedIpOrHost,
  isHostAllowedByPolicy,
  normalizeHost,
  type EgressEvaluationResult,
  type EgressProxyAddress,
  type EgressProxyOptions,
  type HostBlockResult,
  type IssuePlaceholderInput,
  type PolicyCheckResult,
  type ResolvePlaceholderResult,
  type TokenVaultLike,
  type UpstreamFetchFn,
} from "./egress-proxy";

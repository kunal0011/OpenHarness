export {
  ApprovalPolicyEngine,
  ApprovalPolicyError,
  PermissionEngine,
  clampPermission,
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
  type CircuitBreakerStatus,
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
  sanitizeSandboxEnv,
  defaultSandboxSpawn,
  type SandboxBackend,
  type SandboxBackendName,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxSpawnFn,
} from "./backends/types";

export { SeatbeltBackend, type SeatbeltBackendOptions } from "./backends/seatbelt";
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
  createEnvdWssExecClient,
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

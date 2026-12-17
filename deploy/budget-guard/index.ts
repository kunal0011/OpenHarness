export type BudgetTier =
  | "ok"
  | "tier1_warn"
  | "tier2_throttle"
  | "tier3_hard_cap";

export interface BudgetAlertPayload {
  budgetDisplayName?: string;
  costAmount: number;
  costIntervalStart?: string;
  budgetAmount: number;
  budgetAmountType?: string;
  alertThresholdExceeded?: number;
  forecastThresholdExceeded?: number;
  currencyCode?: string;
}

export interface OperatorAlert {
  tier: BudgetTier;
  costAmount: number;
  budgetAmount: number;
  currencyCode: string;
  message: string;
}

export interface BudgetGuardActions {
  sendOperatorAlert(alert: OperatorAlert): Promise<void> | void;
  setIdleTimeoutMinutes(minutes: number): Promise<void> | void;
  pauseNonCriticalJobs(): Promise<void> | void;
  stopAllSpotVms(): Promise<void> | void;
  clampCloudRunMaxInstances(maxInstances: number): Promise<void> | void;
  setRemoteSpacesEnabled(enabled: boolean): Promise<void> | void;
  detachBillingAccount(): Promise<void> | void;
}

export interface HandleBudgetAlertOptions {
  enableBillingKillswitch?: boolean;
}

export interface HandleBudgetAlertResult {
  tier: BudgetTier;
  payload: BudgetAlertPayload;
  actionsTaken: string[];
}

export type CostProfileName = "idle_solo" | "moderate_team" | "e2_micro_solo";

export interface CustomUsageProfile {
  e2MicroAlwaysFree?: boolean;
  cloudRunGatewayHours?: number;
  cloudRunJobsHours?: number;
  spotVmType?: "e2-medium" | "e2-standard-2";
  spotVmHours?: number;
  spotDiskType?: "pd-standard" | "pd-balanced";
  spotDiskGb?: number;
  spotUseEphemeralIpv4?: boolean;
  firestoreExtraReads100k?: number;
  firestoreExtraWrites100k?: number;
  firestoreExtraDeletes100k?: number;
  firestoreExtraGiB?: number;
  gcsTotalGb?: number;
  gcsOpsUsd?: number;
  artifactRegistryTotalGb?: number;
  secretManagerActiveVersions?: number;
  networkEgressGb?: number;
  budgetCapUsd?: number;
}

export interface MonthlyCostBreakdown {
  profile: CostProfileName | "custom";
  items: {
    cloudRunGateway: number;
    cloudRunJobs: number;
    gceSpotSandbox: number;
    firestore: number;
    gcs: number;
    artifactRegistry: number;
    secretManager: number;
    firebaseHostingAndGitHub: number;
    firebaseAuth: number;
    cloudLogging: number;
    networkEgress: number;
  };
  totalUsd: number;
  budgetCapUsd: number;
  withinBudgetCap: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBase64Json(encoded: string): unknown {
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  return JSON.parse(decoded) as unknown;
}

function extractPayloadCandidate(raw: unknown): unknown {
  if (typeof raw === "string") {
    return JSON.parse(raw) as unknown;
  }
  if (!isRecord(raw)) {
    throw new Error("Budget alert payload must be a JSON object or Pub/Sub envelope");
  }

  // CloudEvent v2 wrapper: { data: { message: { data: "<base64>" } } }
  if (isRecord(raw.data) && isRecord(raw.data.message) && typeof raw.data.message.data === "string") {
    return decodeBase64Json(raw.data.message.data);
  }

  // Standard Pub/Sub push envelope: { message: { data: "<base64>" } }
  if (isRecord(raw.message) && typeof raw.message.data === "string") {
    return decodeBase64Json(raw.message.data);
  }

  // Direct Pub/Sub message object: { data: "<base64>" }
  if (typeof raw.data === "string" && !("costAmount" in raw)) {
    return decodeBase64Json(raw.data);
  }

  return raw;
}

function assertFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid budget alert field "${field}": expected finite number`);
  }
  return value;
}

/**
 * Parses a direct Cloud Billing budget JSON payload, Pub/Sub push message
 * (`message.data` base64), or CloudEvent v2 Pub/Sub wrapper.
 */
export function parseBudgetPubSubMessage(raw: unknown): BudgetAlertPayload {
  let candidate: unknown;
  try {
    candidate = extractPayloadCandidate(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to decode Cloud Billing Pub/Sub message: ${detail}`);
  }

  if (!isRecord(candidate)) {
    throw new Error("Decoded budget alert payload must be an object");
  }

  const costAmount = assertFiniteNumber(candidate.costAmount, "costAmount");
  const budgetAmount = assertFiniteNumber(candidate.budgetAmount, "budgetAmount");

  const alertThresholdExceeded =
    candidate.alertThresholdExceeded === undefined
      ? undefined
      : assertFiniteNumber(candidate.alertThresholdExceeded, "alertThresholdExceeded");

  const forecastThresholdExceeded =
    candidate.forecastThresholdExceeded === undefined
      ? undefined
      : assertFiniteNumber(candidate.forecastThresholdExceeded, "forecastThresholdExceeded");

  return {
    budgetDisplayName:
      typeof candidate.budgetDisplayName === "string"
        ? candidate.budgetDisplayName
        : undefined,
    costAmount,
    costIntervalStart:
      typeof candidate.costIntervalStart === "string"
        ? candidate.costIntervalStart
        : undefined,
    budgetAmount,
    budgetAmountType:
      typeof candidate.budgetAmountType === "string"
        ? candidate.budgetAmountType
        : undefined,
    alertThresholdExceeded,
    forecastThresholdExceeded,
    currencyCode:
      typeof candidate.currencyCode === "string" ? candidate.currencyCode : "USD",
  };
}

/**
 * Evaluates a parsed Cloud Billing alert into one of the 4 guardrail tiers:
 * - >= 100% (`$40` on `$40` budget): `"tier3_hard_cap"`
 * - >= 87.5% (`$35` on `$40` budget): `"tier2_throttle"`
 * - >= 62.5% (`$25` on `$40` budget): `"tier1_warn"`
 * - otherwise: `"ok"`
 */
export function evaluateBudgetTier(payload: BudgetAlertPayload): BudgetTier {
  const threshold = payload.alertThresholdExceeded ?? 0;
  const ratio =
    payload.budgetAmount > 0
      ? payload.costAmount / payload.budgetAmount
      : payload.costAmount > 0
        ? 1
        : 0;
  const effectiveRatio = Math.max(ratio, threshold);

  if (effectiveRatio >= 1.0) {
    return "tier3_hard_cap";
  }
  if (effectiveRatio >= 0.875) {
    return "tier2_throttle";
  }
  if (effectiveRatio >= 0.625) {
    return "tier1_warn";
  }
  return "ok";
}

/**
 * Executes deterministic 3-tier budget mitigation actions for a Cloud Billing
 * Pub/Sub alert. Billing detachment in Tier 3 is strictly gated behind
 * `options.enableBillingKillswitch === true`.
 */
export async function handleBudgetAlert(
  rawMessage: unknown,
  actions: BudgetGuardActions,
  options: HandleBudgetAlertOptions = {},
): Promise<HandleBudgetAlertResult> {
  const payload = parseBudgetPubSubMessage(rawMessage);
  const tier = evaluateBudgetTier(payload);
  const currencyCode = payload.currencyCode ?? "USD";
  const actionsTaken: string[] = [];

  if (tier === "ok") {
    return { tier, payload, actionsTaken };
  }

  if (tier === "tier1_warn") {
    await actions.sendOperatorAlert({
      tier,
      costAmount: payload.costAmount,
      budgetAmount: payload.budgetAmount,
      currencyCode,
      message: `Tier 1 budget warning: spend ${payload.costAmount.toFixed(2)} ${currencyCode} reached >=62.5% of ${payload.budgetAmount.toFixed(2)} ${currencyCode}. Tightening idle timeout to 5m and pausing non-critical jobs.`,
    });
    actionsTaken.push("sendOperatorAlert");

    await actions.setIdleTimeoutMinutes(5);
    actionsTaken.push("setIdleTimeoutMinutes:5");

    await actions.pauseNonCriticalJobs();
    actionsTaken.push("pauseNonCriticalJobs");

    return { tier, payload, actionsTaken };
  }

  // Tier 2 and Tier 3 both execute full Space stop + Cloud Run clamp
  const isHardCap = tier === "tier3_hard_cap";
  await actions.sendOperatorAlert({
    tier,
    costAmount: payload.costAmount,
    budgetAmount: payload.budgetAmount,
    currencyCode,
    message: isHardCap
      ? `Tier 3 HARD CAP: spend ${payload.costAmount.toFixed(2)} ${currencyCode} reached >=100% of ${payload.budgetAmount.toFixed(2)} ${currencyCode}. Stopping all Spot VMs, clamping Cloud Run max=1, disabling Remote Spaces.`
      : `Tier 2 throttle: spend ${payload.costAmount.toFixed(2)} ${currencyCode} reached >=87.5% of ${payload.budgetAmount.toFixed(2)} ${currencyCode}. Stopping all Spot VMs, clamping Cloud Run max=1, disabling Remote Spaces.`,
  });
  actionsTaken.push("sendOperatorAlert");

  await actions.stopAllSpotVms();
  actionsTaken.push("stopAllSpotVms");

  await actions.clampCloudRunMaxInstances(1);
  actionsTaken.push("clampCloudRunMaxInstances:1");

  await actions.setRemoteSpacesEnabled(false);
  actionsTaken.push("setRemoteSpacesEnabled:false");

  if (isHardCap && options.enableBillingKillswitch === true) {
    await actions.detachBillingAccount();
    actionsTaken.push("detachBillingAccount");
  }

  return { tier, payload, actionsTaken };
}

/** Alias for {@link handleBudgetAlert} used by the Cloud Run Pub/Sub HTTP server. */
export const evaluateAndEnforceBudget = handleBudgetAlert;

export { budgetGuardHandler } from "./server";

function roundUsd(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

const PRESET_PROFILES: Record<CostProfileName, CustomUsageProfile> = {
  idle_solo: {
    cloudRunGatewayHours: 80,
    cloudRunJobsHours: 0,
    spotVmType: "e2-medium",
    spotVmHours: 60,
    spotDiskType: "pd-standard",
    spotDiskGb: 30,
    spotUseEphemeralIpv4: true,
    gcsTotalGb: 10,
    gcsOpsUsd: 0,
    artifactRegistryTotalGb: 0.4,
    secretManagerActiveVersions: 1,
    networkEgressGb: 5,
    budgetCapUsd: 40,
  },
  moderate_team: {
    cloudRunGatewayHours: 200,
    cloudRunJobsHours: 30,
    spotVmType: "e2-standard-2",
    spotVmHours: 120,
    spotDiskType: "pd-balanced",
    spotDiskGb: 50,
    spotUseEphemeralIpv4: true,
    firestoreExtraWrites100k: 2,
    firestoreExtraGiB: 1,
    gcsTotalGb: 30,
    gcsOpsUsd: 0.25,
    artifactRegistryTotalGb: 2,
    secretManagerActiveVersions: 10,
    networkEgressGb: 20,
    budgetCapUsd: 40,
  },
  e2_micro_solo: {
    e2MicroAlwaysFree: true,
    cloudRunGatewayHours: 0,
    cloudRunJobsHours: 0,
    spotVmHours: 0,
    spotDiskGb: 0,
    gcsTotalGb: 5,
    artifactRegistryTotalGb: 0.4,
    secretManagerActiveVersions: 1,
    networkEgressGb: 0,
    budgetCapUsd: 40,
  },
};

/**
 * Estimates itemized monthly GCP costs in `us-central1` based on verified
 * Always Free tier allowances and pay-as-you-go rates.
 */
export function estimateMonthlyCostUsd(
  profileOrCustom: CostProfileName | CustomUsageProfile,
): MonthlyCostBreakdown {
  const isPreset = typeof profileOrCustom === "string";
  const profileName: CostProfileName | "custom" = isPreset ? profileOrCustom : "custom";
  const usage: CustomUsageProfile = isPreset
    ? PRESET_PROFILES[profileOrCustom]
    : profileOrCustom;

  if (usage.e2MicroAlwaysFree) {
    return {
      profile: profileName,
      items: {
        cloudRunGateway: 0,
        cloudRunJobs: 0,
        gceSpotSandbox: 0,
        firestore: 0,
        gcs: 0,
        artifactRegistry: 0,
        secretManager: 0,
        firebaseHostingAndGitHub: 0,
        firebaseAuth: 0,
        cloudLogging: 0,
        networkEgress: 0,
      },
      totalUsd: 0,
      budgetCapUsd: usage.budgetCapUsd ?? 40,
      withinBudgetCap: true,
    };
  }

  // Cloud Run Gateway: 1 vCPU, 512 MiB (0.5 GiB). Free tier: 180k vCPU-s, 360k GiB-s.
  const gwSeconds = Math.max(0, (usage.cloudRunGatewayHours ?? 0) * 3600);
  const gwBillableCpuSec = Math.max(0, gwSeconds - 180_000);
  const gwBillableMemGiBSec = Math.max(0, gwSeconds * 0.5 - 360_000);
  const cloudRunGateway = roundUsd(
    gwBillableCpuSec * 0.000024 + gwBillableMemGiBSec * 0.0000025,
  );

  // Cloud Run Jobs: 1 vCPU, 1 GiB. Instance-based billing rate ($0.000018/vCPU-s + $0.000002/GiB-s).
  const jobSeconds = Math.max(0, (usage.cloudRunJobsHours ?? 0) * 3600);
  const cloudRunJobs = roundUsd(jobSeconds * (0.000018 + 0.000002));

  // GCE Spot Sandbox Host
  const spotVmHours = Math.max(0, usage.spotVmHours ?? 0);
  const spotRatePerHr = usage.spotVmType === "e2-standard-2" ? 0.0402 : 0.015;
  const spotDiskRate = usage.spotDiskType === "pd-balanced" ? 0.1 : 0.04;
  const spotDiskGb = Math.max(0, usage.spotDiskGb ?? 0);
  const ephemeralIpv4Cost =
    (usage.spotUseEphemeralIpv4 ?? true) ? spotVmHours * 0.005 : 0;
  const gceSpotSandbox = roundUsd(
    spotVmHours * spotRatePerHr + spotDiskGb * spotDiskRate + ephemeralIpv4Cost,
  );

  // Cloud Firestore Native (overages beyond 1 GiB, 50k R/day, 20k W/day, 20k D/day)
  const firestore = roundUsd(
    Math.max(0, usage.firestoreExtraReads100k ?? 0) * 0.06 +
      Math.max(0, usage.firestoreExtraWrites100k ?? 0) * 0.18 +
      Math.max(0, usage.firestoreExtraDeletes100k ?? 0) * 0.02 +
      Math.max(0, usage.firestoreExtraGiB ?? 0) * 0.18,
  );

  // Cloud Storage Standard (5 GB free, $0.020/GB-mo)
  const billableGcsGb = Math.max(0, (usage.gcsTotalGb ?? 0) - 5);
  const gcs = roundUsd(billableGcsGb * 0.02 + Math.max(0, usage.gcsOpsUsd ?? 0));

  // Artifact Registry (0.5 GB free, $0.10/GiB-mo)
  const billableArGb = Math.max(0, (usage.artifactRegistryTotalGb ?? 0) - 0.5);
  const artifactRegistry = roundUsd(billableArGb * 0.1);

  // Secret Manager (6 active versions free, $0.06/version-mo)
  const billableSecrets = Math.max(0, (usage.secretManagerActiveVersions ?? 0) - 6);
  const secretManager = roundUsd(billableSecrets * 0.06);

  // Network Egress ($0.12/GB)
  const networkEgress = roundUsd(Math.max(0, usage.networkEgressGb ?? 0) * 0.12);

  const items = {
    cloudRunGateway,
    cloudRunJobs,
    gceSpotSandbox,
    firestore,
    gcs,
    artifactRegistry,
    secretManager,
    firebaseHostingAndGitHub: 0,
    firebaseAuth: 0,
    cloudLogging: 0,
    networkEgress,
  };

  const totalUsd = roundUsd(
    Object.values(items).reduce((sum, val) => sum + val, 0),
  );
  const budgetCapUsd = usage.budgetCapUsd ?? 40;

  return {
    profile: profileName,
    items,
    totalUsd,
    budgetCapUsd,
    withinBudgetCap: totalUsd < budgetCapUsd,
  };
}

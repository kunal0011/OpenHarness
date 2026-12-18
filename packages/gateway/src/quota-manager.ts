import type { FirestoreClientLike } from "@harness/storage";

/** Subscription plan tiers for Managed Novalo Cloud. */
export type BillingPlanId = "free" | "pro" | "team";

export interface PlanLimits {
  planId: BillingPlanId;
  displayName: string;
  monthlyPriceUsd: number;
  maxConcurrentSpotVms: number;
  monthlySpotVmMinutes: number;
  maxStorageBytes: number;
  idleShutdownSeconds: number;
  maxSessionWallClockSeconds: number;
  allowManagedCloud: boolean;
}

export const PLAN_LIMITS: Record<BillingPlanId, PlanLimits> = {
  free: {
    planId: "free",
    displayName: "Free (Local + BYO Cloud)",
    monthlyPriceUsd: 0,
    maxConcurrentSpotVms: 0,
    monthlySpotVmMinutes: 0,
    maxStorageBytes: 0,
    idleShutdownSeconds: 600,
    maxSessionWallClockSeconds: 0,
    allowManagedCloud: false,
  },
  pro: {
    planId: "pro",
    displayName: "Pro",
    monthlyPriceUsd: 20,
    maxConcurrentSpotVms: 1,
    monthlySpotVmMinutes: 20 * 60, // 20 hrs/mo
    maxStorageBytes: 5 * 1024 * 1024 * 1024, // 5 GB
    idleShutdownSeconds: 600, // 10 min
    maxSessionWallClockSeconds: 2 * 3600, // 2h ceiling
    allowManagedCloud: true,
  },
  team: {
    planId: "team",
    displayName: "Team",
    monthlyPriceUsd: 49,
    maxConcurrentSpotVms: 3,
    monthlySpotVmMinutes: 60 * 60, // 60 hrs/mo
    maxStorageBytes: 25 * 1024 * 1024 * 1024, // 25 GB
    idleShutdownSeconds: 900, // 15 min
    maxSessionWallClockSeconds: 4 * 3600, // 4h ceiling
    allowManagedCloud: true,
  },
};

export interface UserEntitlement {
  userId: string;
  planId: BillingPlanId;
  status: "active" | "past_due" | "canceled";
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  updatedAt: number;
}

export interface MonthlyUsageRecord {
  userId: string;
  periodKey: string; // YYYY-MM
  spotVmMinutes: number;
  cloudRunJobs: number;
  storageBytes: number;
  apiRequests: number;
  updatedAt: number;
}

export class QuotaExceededError extends Error {
  readonly status: 402 | 429;
  readonly code:
    | "PLAN_UPGRADE_REQUIRED"
    | "MONTHLY_COMPUTE_QUOTA_EXCEEDED"
    | "CONCURRENT_SANDBOX_LIMIT"
    | "STORAGE_QUOTA_EXCEEDED";

  constructor(
    message: string,
    status: 402 | 429,
    code: QuotaExceededError["code"],
  ) {
    super(message);
    this.name = "QuotaExceededError";
    this.status = status;
    this.code = code;
  }
}

export interface QuotaStoreLike {
  getEntitlement(userId: string): Promise<UserEntitlement | null>;
  saveEntitlement(record: UserEntitlement): Promise<void>;
  getUsage(userId: string, periodKey: string): Promise<MonthlyUsageRecord | null>;
  saveUsage(record: MonthlyUsageRecord): Promise<void>;
}

/** In-memory QuotaStore implementation for local dev and unit tests. */
export class InMemoryQuotaStore implements QuotaStoreLike {
  private readonly entitlements = new Map<string, UserEntitlement>();
  private readonly usage = new Map<string, MonthlyUsageRecord>();

  async getEntitlement(userId: string): Promise<UserEntitlement | null> {
    return this.entitlements.get(userId) ?? null;
  }

  async saveEntitlement(record: UserEntitlement): Promise<void> {
    this.entitlements.set(record.userId, { ...record });
  }

  async getUsage(
    userId: string,
    periodKey: string,
  ): Promise<MonthlyUsageRecord | null> {
    return this.usage.get(`${userId}:${periodKey}`) ?? null;
  }

  async saveUsage(record: MonthlyUsageRecord): Promise<void> {
    this.usage.set(`${record.userId}:${record.periodKey}`, { ...record });
  }
}

/**
 * Durable Firestore-backed {@link QuotaStoreLike} for multi-instance Cloud Run
 * deployments (survives cold starts and horizontal autoscaling).
 */
export class FirestoreQuotaStore implements QuotaStoreLike {
  private readonly firestore: FirestoreClientLike;
  private readonly entitlementsCollection: string;
  private readonly usageCollection: string;

  constructor(
    firestore: FirestoreClientLike,
    options: { collectionPrefix?: string } = {},
  ) {
    this.firestore = firestore;
    const prefix = options.collectionPrefix?.trim()
      ? `${options.collectionPrefix.trim()}_`
      : "";
    this.entitlementsCollection = `${prefix}billing_entitlements`;
    this.usageCollection = `${prefix}billing_usage`;
  }

  private sanitizeDocId(raw: string): string {
    return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128);
  }

  async getEntitlement(userId: string): Promise<UserEntitlement | null> {
    const doc = await this.firestore.getDoc<Record<string, unknown>>(
      this.entitlementsCollection,
      this.sanitizeDocId(userId),
    );
    if (!doc) return null;
    const planId =
      doc.planId === "pro" || doc.planId === "team" ? doc.planId : "free";
    const status =
      doc.status === "past_due" || doc.status === "canceled"
        ? doc.status
        : "active";
    return {
      userId: typeof doc.userId === "string" ? doc.userId : userId,
      planId,
      status,
      stripeCustomerId:
        typeof doc.stripeCustomerId === "string"
          ? doc.stripeCustomerId
          : undefined,
      stripeSubscriptionId:
        typeof doc.stripeSubscriptionId === "string"
          ? doc.stripeSubscriptionId
          : undefined,
      updatedAt: typeof doc.updatedAt === "number" ? doc.updatedAt : Date.now(),
    };
  }

  async saveEntitlement(record: UserEntitlement): Promise<void> {
    await this.firestore.setDoc(
      this.entitlementsCollection,
      this.sanitizeDocId(record.userId),
      {
        userId: record.userId,
        planId: record.planId,
        status: record.status,
        ...(record.stripeCustomerId
          ? { stripeCustomerId: record.stripeCustomerId }
          : {}),
        ...(record.stripeSubscriptionId
          ? { stripeSubscriptionId: record.stripeSubscriptionId }
          : {}),
        updatedAt: record.updatedAt,
      },
    );
  }

  async getUsage(
    userId: string,
    periodKey: string,
  ): Promise<MonthlyUsageRecord | null> {
    const docId = `${this.sanitizeDocId(userId)}__${this.sanitizeDocId(periodKey)}`;
    const doc = await this.firestore.getDoc<Record<string, unknown>>(
      this.usageCollection,
      docId,
    );
    if (!doc) return null;
    return {
      userId: typeof doc.userId === "string" ? doc.userId : userId,
      periodKey: typeof doc.periodKey === "string" ? doc.periodKey : periodKey,
      spotVmMinutes:
        typeof doc.spotVmMinutes === "number" ? doc.spotVmMinutes : 0,
      cloudRunJobs: typeof doc.cloudRunJobs === "number" ? doc.cloudRunJobs : 0,
      storageBytes: typeof doc.storageBytes === "number" ? doc.storageBytes : 0,
      apiRequests: typeof doc.apiRequests === "number" ? doc.apiRequests : 0,
      updatedAt: typeof doc.updatedAt === "number" ? doc.updatedAt : Date.now(),
    };
  }

  async saveUsage(record: MonthlyUsageRecord): Promise<void> {
    const docId = `${this.sanitizeDocId(record.userId)}__${this.sanitizeDocId(record.periodKey)}`;
    await this.firestore.setDoc(this.usageCollection, docId, {
      userId: record.userId,
      periodKey: record.periodKey,
      spotVmMinutes: record.spotVmMinutes,
      cloudRunJobs: record.cloudRunJobs,
      storageBytes: record.storageBytes,
      apiRequests: record.apiRequests,
      updatedAt: record.updatedAt,
    });
  }
}

export interface QuotaManagerOptions {
  store?: QuotaStoreLike;
  defaultPlan?: BillingPlanId;
  nowMs?: () => number;
}

/**
 * Enforces fail-closed per-user plan entitlements, concurrent sandbox limits,
 * and monthly compute/storage quotas for Managed Novalo Cloud.
 */
export class QuotaManager {
  private readonly store: QuotaStoreLike;
  private readonly defaultPlan: BillingPlanId;
  private readonly nowMs: () => number;
  private readonly activeSandboxes = new Map<string, Set<string>>();

  constructor(options: QuotaManagerOptions = {}) {
    this.store = options.store ?? new InMemoryQuotaStore();
    this.defaultPlan = options.defaultPlan ?? "free";
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  getCurrentPeriodKey(): string {
    const d = new Date(this.nowMs());
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    return `${y}-${m}`;
  }

  async getEntitlement(userId: string): Promise<UserEntitlement> {
    const existing = await this.store.getEntitlement(userId);
    if (existing) return existing;
    return {
      userId,
      planId: this.defaultPlan,
      status: "active",
      updatedAt: this.nowMs(),
    };
  }

  async setEntitlement(
    userId: string,
    update: Partial<Omit<UserEntitlement, "userId" | "updatedAt">> & {
      planId: BillingPlanId;
    },
  ): Promise<UserEntitlement> {
    const prev = await this.store.getEntitlement(userId);
    const next: UserEntitlement = {
      userId,
      planId: update.planId,
      status: update.status ?? prev?.status ?? "active",
      stripeCustomerId: update.stripeCustomerId ?? prev?.stripeCustomerId,
      stripeSubscriptionId:
        update.stripeSubscriptionId ?? prev?.stripeSubscriptionId,
      updatedAt: this.nowMs(),
    };
    await this.store.saveEntitlement(next);
    return next;
  }

  async getUsage(userId: string): Promise<MonthlyUsageRecord> {
    const periodKey = this.getCurrentPeriodKey();
    const existing = await this.store.getUsage(userId, periodKey);
    if (existing) return existing;
    return {
      userId,
      periodKey,
      spotVmMinutes: 0,
      cloudRunJobs: 0,
      storageBytes: 0,
      apiRequests: 0,
      updatedAt: this.nowMs(),
    };
  }

  getActiveSandboxCount(userId: string): number {
    return this.activeSandboxes.get(userId)?.size ?? 0;
  }

  registerActiveSandbox(userId: string, spaceId: string): void {
    let set = this.activeSandboxes.get(userId);
    if (!set) {
      set = new Set<string>();
      this.activeSandboxes.set(userId, set);
    }
    set.add(spaceId);
  }

  releaseActiveSandbox(userId: string, spaceId: string): void {
    const set = this.activeSandboxes.get(userId);
    if (!set) return;
    set.delete(spaceId);
    if (set.size === 0) this.activeSandboxes.delete(userId);
  }

  /** Fail-closed check before provisioning or starting a GCE Spot gVisor sandbox. */
  async assertCanSpawnSpotVm(userId: string): Promise<PlanLimits> {
    const entitlement = await this.getEntitlement(userId);
    const limits = PLAN_LIMITS[entitlement.planId];

    if (entitlement.status !== "active" || !limits.allowManagedCloud) {
      throw new QuotaExceededError(
        `Managed Cloud sandboxes require an active Pro or Team plan (current: ${entitlement.planId}, status: ${entitlement.status}).`,
        402,
        "PLAN_UPGRADE_REQUIRED",
      );
    }

    const active = this.getActiveSandboxCount(userId);
    if (active >= limits.maxConcurrentSpotVms) {
      throw new QuotaExceededError(
        `Concurrent sandbox limit reached (${active}/${limits.maxConcurrentSpotVms} on ${limits.displayName}). Stop an active Space or upgrade your plan.`,
        429,
        "CONCURRENT_SANDBOX_LIMIT",
      );
    }

    const usage = await this.getUsage(userId);
    if (usage.spotVmMinutes >= limits.monthlySpotVmMinutes) {
      throw new QuotaExceededError(
        `Monthly cloud compute quota reached (${usage.spotVmMinutes}/${limits.monthlySpotVmMinutes} min on ${limits.displayName}).`,
        402,
        "MONTHLY_COMPUTE_QUOTA_EXCEEDED",
      );
    }

    if (usage.storageBytes > limits.maxStorageBytes) {
      throw new QuotaExceededError(
        `Cloud workspace storage quota exceeded (${limits.displayName}).`,
        402,
        "STORAGE_QUOTA_EXCEEDED",
      );
    }

    return limits;
  }

  async recordUsage(
    userId: string,
    delta: Partial<
      Pick<
        MonthlyUsageRecord,
        "spotVmMinutes" | "cloudRunJobs" | "storageBytes" | "apiRequests"
      >
    >,
  ): Promise<MonthlyUsageRecord> {
    const current = await this.getUsage(userId);
    const next: MonthlyUsageRecord = {
      ...current,
      spotVmMinutes: current.spotVmMinutes + (delta.spotVmMinutes ?? 0),
      cloudRunJobs: current.cloudRunJobs + (delta.cloudRunJobs ?? 0),
      storageBytes:
        delta.storageBytes !== undefined
          ? Math.max(0, delta.storageBytes)
          : current.storageBytes,
      apiRequests: current.apiRequests + (delta.apiRequests ?? 0),
      updatedAt: this.nowMs(),
    };
    await this.store.saveUsage(next);
    return next;
  }

  async getSummary(userId: string) {
    const entitlement = await this.getEntitlement(userId);
    const limits = PLAN_LIMITS[entitlement.planId];
    const usage = await this.getUsage(userId);
    return {
      entitlement,
      limits,
      usage,
      activeSpotVms: this.getActiveSandboxCount(userId),
    };
  }
}

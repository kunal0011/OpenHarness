import { describe, expect, test } from "bun:test";
import type { FirestoreClientLike } from "@harness/storage";
import {
  FirestoreQuotaStore,
  QuotaExceededError,
  QuotaManager,
} from "../quota-manager";

describe("QuotaManager", () => {
  test("free users cannot spawn managed Spot VMs (402 PLAN_UPGRADE_REQUIRED)", async () => {
    const qm = new QuotaManager({ defaultPlan: "free" });
    await expect(qm.assertCanSpawnSpotVm("user-free")).rejects.toThrow(
      QuotaExceededError,
    );
    try {
      await qm.assertCanSpawnSpotVm("user-free");
    } catch (err) {
      expect(err).toBeInstanceOf(QuotaExceededError);
      expect((err as QuotaExceededError).status).toBe(402);
      expect((err as QuotaExceededError).code).toBe("PLAN_UPGRADE_REQUIRED");
    }
  });

  test("pro users can spawn 1 concurrent Spot VM and fail closed on 2nd (429) or compute cap (402)", async () => {
    const qm = new QuotaManager({ defaultPlan: "free" });
    await qm.setEntitlement("user-pro", { planId: "pro", status: "active" });

    const limits = await qm.assertCanSpawnSpotVm("user-pro");
    expect(limits.maxConcurrentSpotVms).toBe(1);
    expect(limits.monthlySpotVmMinutes).toBe(1200);

    qm.registerActiveSandbox("user-pro", "space-1");
    try {
      await qm.assertCanSpawnSpotVm("user-pro");
      throw new Error("Expected concurrent sandbox limit error");
    } catch (err) {
      expect(err).toBeInstanceOf(QuotaExceededError);
      expect((err as QuotaExceededError).status).toBe(429);
      expect((err as QuotaExceededError).code).toBe("CONCURRENT_SANDBOX_LIMIT");
    }

    qm.releaseActiveSandbox("user-pro", "space-1");
    await qm.recordUsage("user-pro", { spotVmMinutes: 1200 });
    try {
      await qm.assertCanSpawnSpotVm("user-pro");
      throw new Error("Expected monthly compute quota error");
    } catch (err) {
      expect(err).toBeInstanceOf(QuotaExceededError);
      expect((err as QuotaExceededError).status).toBe(402);
      expect((err as QuotaExceededError).code).toBe(
        "MONTHLY_COMPUTE_QUOTA_EXCEEDED",
      );
    }
  });

  test("FirestoreQuotaStore persists entitlements and usage across cold-start instances", async () => {
    const docs = new Map<string, Record<string, unknown>>();
    const mockFirestore: FirestoreClientLike = {
      async getDoc<T extends Record<string, unknown>>(col: string, id: string) {
        return (docs.get(`${col}/${id}`) as T | undefined) ?? null;
      },
      async setDoc(col: string, id: string, data: Record<string, unknown>) {
        docs.set(`${col}/${id}`, { ...data });
      },
      async updateDoc() {},
      async deleteDoc(col: string, id: string) {
        docs.delete(`${col}/${id}`);
      },
      async queryCollection() {
        return [];
      },
      async runTransaction<R>(fn: (tx: never) => Promise<R>) {
        return fn(undefined as never);
      },
    };

    const qm1 = new QuotaManager({
      store: new FirestoreQuotaStore(mockFirestore, { collectionPrefix: "prod" }),
    });
    await qm1.setEntitlement("uid-durable", {
      planId: "team",
      status: "active",
      stripeCustomerId: "cus_durable_1",
    });
    await qm1.recordUsage("uid-durable", { spotVmMinutes: 90, apiRequests: 12 });

    // Simulate fresh Cloud Run cold start reading from same Firestore backend
    const qm2 = new QuotaManager({
      store: new FirestoreQuotaStore(mockFirestore, { collectionPrefix: "prod" }),
    });
    const summary = await qm2.getSummary("uid-durable");
    expect(summary.entitlement.planId).toBe("team");
    expect(summary.entitlement.stripeCustomerId).toBe("cus_durable_1");
    expect(summary.usage.spotVmMinutes).toBe(90);
    expect(summary.usage.apiRequests).toBe(12);
  });
});

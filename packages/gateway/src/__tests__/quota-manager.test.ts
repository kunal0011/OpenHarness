import { describe, expect, test } from "bun:test";
import { QuotaExceededError, QuotaManager } from "../quota-manager";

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
});

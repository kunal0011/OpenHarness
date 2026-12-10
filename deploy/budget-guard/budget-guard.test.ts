import { describe, expect, test } from "bun:test";
import {
  type BudgetAlertPayload,
  type BudgetGuardActions,
  type BudgetTier,
  estimateMonthlyCostUsd,
  evaluateBudgetTier,
  handleBudgetAlert,
  parseBudgetPubSubMessage,
} from "./index";

function createMockActions() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const actions: BudgetGuardActions = {
    sendOperatorAlert: async (alert) => {
      calls.push({ method: "sendOperatorAlert", args: [alert] });
    },
    setIdleTimeoutMinutes: async (minutes) => {
      calls.push({ method: "setIdleTimeoutMinutes", args: [minutes] });
    },
    pauseNonCriticalJobs: async () => {
      calls.push({ method: "pauseNonCriticalJobs", args: [] });
    },
    stopAllSpotVms: async () => {
      calls.push({ method: "stopAllSpotVms", args: [] });
    },
    clampCloudRunMaxInstances: async (maxInstances) => {
      calls.push({ method: "clampCloudRunMaxInstances", args: [maxInstances] });
    },
    setRemoteSpacesEnabled: async (enabled) => {
      calls.push({ method: "setRemoteSpacesEnabled", args: [enabled] });
    },
    detachBillingAccount: async () => {
      calls.push({ method: "detachBillingAccount", args: [] });
    },
  };
  return { actions, calls };
}

function encodePubSubPush(payload: BudgetAlertPayload) {
  return {
    message: {
      data: Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
      messageId: "msg-123",
      publishTime: "2026-12-10T12:00:00Z",
    },
    subscription: "projects/test-proj/subscriptions/budget-guard-sub",
  };
}

describe("parseBudgetPubSubMessage", () => {
  test("parses direct JSON object payload", () => {
    const parsed = parseBudgetPubSubMessage({
      budgetDisplayName: "harness-monthly-40",
      costAmount: 25.5,
      budgetAmount: 40,
      alertThresholdExceeded: 0.625,
      currencyCode: "USD",
    });

    expect(parsed.costAmount).toBe(25.5);
    expect(parsed.budgetAmount).toBe(40);
    expect(parsed.alertThresholdExceeded).toBe(0.625);
    expect(parsed.currencyCode).toBe("USD");
  });

  test("decodes base64-encoded Cloud Billing Pub/Sub message.data", () => {
    const envelope = encodePubSubPush({
      budgetDisplayName: "harness-monthly-40",
      costAmount: 35.2,
      budgetAmount: 40,
      alertThresholdExceeded: 0.875,
      currencyCode: "USD",
    });

    const parsed = parseBudgetPubSubMessage(envelope);
    expect(parsed.costAmount).toBe(35.2);
    expect(parsed.budgetAmount).toBe(40);
    expect(parsed.alertThresholdExceeded).toBe(0.875);
  });

  test("decodes CloudEvent v2 Pub/Sub wrapper", () => {
    const cloudEvent = {
      specversion: "1.0",
      type: "google.cloud.pubsub.topic.v1.messagePublished",
      data: encodePubSubPush({
        costAmount: 40,
        budgetAmount: 40,
        alertThresholdExceeded: 1.0,
      }),
    };

    const parsed = parseBudgetPubSubMessage(cloudEvent);
    expect(parsed.costAmount).toBe(40);
    expect(parsed.budgetAmount).toBe(40);
    expect(parsed.alertThresholdExceeded).toBe(1.0);
  });

  test("throws on malformed or non-numeric budget payloads", () => {
    expect(() => parseBudgetPubSubMessage(null)).toThrow();
    expect(() => parseBudgetPubSubMessage({ message: { data: "not-json" } })).toThrow();
    expect(() =>
      parseBudgetPubSubMessage({ costAmount: "invalid", budgetAmount: 40 }),
    ).toThrow();
  });
});

describe("evaluateBudgetTier", () => {
  test("maps $10, $25, $35, $40 against $40 budget to the 4 expected tiers", () => {
    const cases: Array<[number, number | undefined, BudgetTier]> = [
      [10, undefined, "ok"],
      [24.99, 0.5, "ok"],
      [25, 0.625, "tier1_warn"],
      [34.99, 0.625, "tier1_warn"],
      [35, 0.875, "tier2_throttle"],
      [39.99, 0.875, "tier2_throttle"],
      [40, 1.0, "tier3_hard_cap"],
      [45, 1.125, "tier3_hard_cap"],
    ];

    for (const [costAmount, alertThresholdExceeded, expected] of cases) {
      expect(
        evaluateBudgetTier({
          costAmount,
          budgetAmount: 40,
          alertThresholdExceeded,
        }),
      ).toBe(expected);
    }
  });

  test("respects alertThresholdExceeded even when costAmount lags slightly", () => {
    expect(
      evaluateBudgetTier({
        costAmount: 24,
        budgetAmount: 40,
        alertThresholdExceeded: 0.625,
      }),
    ).toBe("tier1_warn");
    expect(
      evaluateBudgetTier({
        costAmount: 34,
        budgetAmount: 40,
        alertThresholdExceeded: 0.875,
      }),
    ).toBe("tier2_throttle");
    expect(
      evaluateBudgetTier({
        costAmount: 39,
        budgetAmount: 40,
        alertThresholdExceeded: 1.0,
      }),
    ).toBe("tier3_hard_cap");
  });
});

describe("handleBudgetAlert", () => {
  test("$10 (ok): takes zero mitigation actions", async () => {
    const { actions, calls } = createMockActions();
    const res = await handleBudgetAlert(
      encodePubSubPush({ costAmount: 10, budgetAmount: 40 }),
      actions,
    );

    expect(res.tier).toBe("ok");
    expect(calls).toHaveLength(0);
  });

  test("$25 (tier1_warn): alerts operator, sets 5-min idle timeout, pauses non-critical jobs", async () => {
    const { actions, calls } = createMockActions();
    const res = await handleBudgetAlert(
      encodePubSubPush({
        costAmount: 25,
        budgetAmount: 40,
        alertThresholdExceeded: 0.625,
      }),
      actions,
    );

    expect(res.tier).toBe("tier1_warn");
    expect(calls.map((c) => c.method)).toEqual([
      "sendOperatorAlert",
      "setIdleTimeoutMinutes",
      "pauseNonCriticalJobs",
    ]);
    expect(calls[1]?.args).toEqual([5]);
  });

  test("$35 (tier2_throttle): alerts operator, stops Spot VMs, clamps Cloud Run max=1, disables Remote Spaces", async () => {
    const { actions, calls } = createMockActions();
    const res = await handleBudgetAlert(
      encodePubSubPush({
        costAmount: 35,
        budgetAmount: 40,
        alertThresholdExceeded: 0.875,
      }),
      actions,
    );

    expect(res.tier).toBe("tier2_throttle");
    expect(calls.map((c) => c.method)).toEqual([
      "sendOperatorAlert",
      "stopAllSpotVms",
      "clampCloudRunMaxInstances",
      "setRemoteSpacesEnabled",
    ]);
    expect(calls[2]?.args).toEqual([1]);
    expect(calls[3]?.args).toEqual([false]);
  });

  test("$40 (tier3_hard_cap): does NOT detach billing when enableBillingKillswitch is false or omitted", async () => {
    const { actions, calls } = createMockActions();
    const resDefault = await handleBudgetAlert(
      encodePubSubPush({
        costAmount: 40,
        budgetAmount: 40,
        alertThresholdExceeded: 1.0,
      }),
      actions,
    );

    expect(resDefault.tier).toBe("tier3_hard_cap");
    expect(calls.map((c) => c.method)).toEqual([
      "sendOperatorAlert",
      "stopAllSpotVms",
      "clampCloudRunMaxInstances",
      "setRemoteSpacesEnabled",
    ]);
    expect(calls.some((c) => c.method === "detachBillingAccount")).toBe(false);

    const { actions: actionsFalse, calls: callsFalse } = createMockActions();
    await handleBudgetAlert(
      { costAmount: 40, budgetAmount: 40, alertThresholdExceeded: 1.0 },
      actionsFalse,
      { enableBillingKillswitch: false },
    );
    expect(callsFalse.some((c) => c.method === "detachBillingAccount")).toBe(false);
  });

  test("$40 (tier3_hard_cap): detaches billing account ONLY when enableBillingKillswitch is true", async () => {
    const { actions, calls } = createMockActions();
    const res = await handleBudgetAlert(
      encodePubSubPush({
        costAmount: 40,
        budgetAmount: 40,
        alertThresholdExceeded: 1.0,
      }),
      actions,
      { enableBillingKillswitch: true },
    );

    expect(res.tier).toBe("tier3_hard_cap");
    expect(calls.map((c) => c.method)).toEqual([
      "sendOperatorAlert",
      "stopAllSpotVms",
      "clampCloudRunMaxInstances",
      "setRemoteSpacesEnabled",
      "detachBillingAccount",
    ]);
  });
});

describe("estimateMonthlyCostUsd", () => {
  test("matches verified Idle/Solo ($5.69/mo), Moderate Team ($29.62/mo), and e2-micro Solo ($0.00/mo) profiles", () => {
    const idleSolo = estimateMonthlyCostUsd("idle_solo");
    expect(idleSolo.items.cloudRunGateway).toBe(2.59);
    expect(idleSolo.items.cloudRunJobs).toBe(0);
    expect(idleSolo.items.gceSpotSandbox).toBe(2.4);
    expect(idleSolo.items.firestore).toBe(0);
    expect(idleSolo.items.gcs).toBe(0.1);
    expect(idleSolo.items.artifactRegistry).toBe(0);
    expect(idleSolo.items.secretManager).toBe(0);
    expect(idleSolo.items.networkEgress).toBe(0.6);
    expect(idleSolo.totalUsd).toBe(5.69);
    expect(idleSolo.totalUsd).toBeLessThan(40);

    const moderateTeam = estimateMonthlyCostUsd("moderate_team");
    expect(moderateTeam.items.cloudRunGateway).toBe(12.96);
    expect(moderateTeam.items.cloudRunJobs).toBe(2.16);
    expect(moderateTeam.items.gceSpotSandbox).toBe(10.42);
    expect(moderateTeam.items.firestore).toBe(0.54);
    expect(moderateTeam.items.gcs).toBe(0.75);
    expect(moderateTeam.items.artifactRegistry).toBe(0.15);
    expect(moderateTeam.items.secretManager).toBe(0.24);
    expect(moderateTeam.items.networkEgress).toBe(2.4);
    expect(moderateTeam.totalUsd).toBe(29.62);
    expect(moderateTeam.totalUsd).toBeLessThan(40);

    const e2MicroSolo = estimateMonthlyCostUsd("e2_micro_solo");
    expect(e2MicroSolo.totalUsd).toBe(0);
    expect(e2MicroSolo.items.cloudRunGateway).toBe(0);
    expect(e2MicroSolo.items.gceSpotSandbox).toBe(0);
    expect(e2MicroSolo.items.networkEgress).toBe(0);
  });

  test("supports CustomUsageProfile calculations within us-central1 pricing rules", () => {
    const custom = estimateMonthlyCostUsd({
      cloudRunGatewayHours: 80,
      cloudRunJobsHours: 0,
      spotVmType: "e2-medium",
      spotVmHours: 60,
      spotDiskType: "pd-standard",
      spotDiskGb: 30,
      gcsTotalGb: 10,
      networkEgressGb: 5,
    });

    expect(custom.totalUsd).toBe(5.69);
    expect(custom.withinBudgetCap).toBe(true);
  });
});

import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { QuotaManager } from "../quota-manager";
import {
  StripeBillingService,
  StripeSignatureError,
  verifyStripeWebhookSignature,
} from "../stripe-billing";

function signStripePayload(
  rawBody: string,
  secret: string,
  timestamp: number,
): string {
  const sig = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

describe("StripeBillingService", () => {
  const secret = "whsec_test_novalo_12345";
  const now = 1_800_000_000;

  test("verifies valid Stripe signature and rejects tampered or expired timestamps", () => {
    const body = JSON.stringify({ id: "evt_1", type: "ping", data: { object: {} } });
    const validSig = signStripePayload(body, secret, now);
    expect(() =>
      verifyStripeWebhookSignature(body, validSig, secret, { nowSec: () => now }),
    ).not.toThrow();

    expect(() =>
      verifyStripeWebhookSignature(body + "tamper", validSig, secret, {
        nowSec: () => now,
      }),
    ).toThrow(StripeSignatureError);

    const staleSig = signStripePayload(body, secret, now - 600);
    expect(() =>
      verifyStripeWebhookSignature(body, staleSig, secret, { nowSec: () => now }),
    ).toThrow(/replay window/i);
  });

  test("upgrades user to pro on checkout.session.completed and downgrades on subscription.deleted", async () => {
    const qm = new QuotaManager({ defaultPlan: "free" });
    const billing = new StripeBillingService(qm, {
      webhookSecret: secret,
      nowSec: () => now,
    });

    const checkoutEvent = JSON.stringify({
      id: "evt_checkout_1",
      type: "checkout.session.completed",
      data: {
        object: {
          customer: "cus_abc123",
          subscription: "sub_xyz789",
          metadata: { userId: "uid-42", planId: "pro" },
        },
      },
    });
    const res1 = await billing.handleWebhook(
      checkoutEvent,
      signStripePayload(checkoutEvent, secret, now),
    );
    expect(res1.handled).toBe(true);
    expect(res1.planId).toBe("pro");
    expect((await qm.getEntitlement("uid-42")).planId).toBe("pro");
    expect((await qm.getEntitlement("uid-42")).stripeCustomerId).toBe("cus_abc123");

    const cancelEvent = JSON.stringify({
      id: "evt_cancel_1",
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_xyz789",
          customer: "cus_abc123",
          metadata: { userId: "uid-42" },
        },
      },
    });
    const res2 = await billing.handleWebhook(
      cancelEvent,
      signStripePayload(cancelEvent, secret, now),
    );
    expect(res2.handled).toBe(true);
    expect((await qm.getEntitlement("uid-42")).planId).toBe("free");
    expect((await qm.getEntitlement("uid-42")).status).toBe("canceled");
  });
});

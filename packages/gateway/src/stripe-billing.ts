import { createHmac, timingSafeEqual } from "node:crypto";
import type { BillingPlanId, QuotaManager } from "./quota-manager";

export interface StripeBillingOptions {
  webhookSecret: string;
  apiSecretKey?: string;
  /** Map Stripe Price IDs (e.g. price_pro_monthly) to AIHarness BillingPlanId. */
  priceToPlan?: Record<string, BillingPlanId>;
  /** Maximum signature age in seconds for replay protection (default: 300s). */
  toleranceSeconds?: number;
  nowSec?: () => number;
  fetchFn?: typeof fetch;
}

export class StripeSignatureError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "StripeSignatureError";
  }
}

export interface StripeWebhookEvent {
  id: string;
  type: string;
  data: {
    object: Record<string, unknown>;
  };
}

/**
 * Verifies a `Stripe-Signature` header (`t=<ts>,v1=<hex>`) using constant-time
 * HMAC-SHA256 comparison and a replay protection window.
 */
export function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  webhookSecret: string,
  options: { toleranceSeconds?: number; nowSec?: () => number } = {},
): void {
  if (!signatureHeader || !webhookSecret) {
    throw new StripeSignatureError("Missing Stripe-Signature header or webhook secret");
  }

  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const [k, v] = part.trim().split("=", 2);
    if (k === "t" && v) {
      const parsed = Number.parseInt(v, 10);
      if (Number.isFinite(parsed)) timestamp = parsed;
    } else if (k === "v1" && v) {
      signatures.push(v);
    }
  }

  if (timestamp === null || signatures.length === 0) {
    throw new StripeSignatureError("Malformed Stripe-Signature header");
  }

  const now = (options.nowSec ?? (() => Math.floor(Date.now() / 1000)))();
  const tolerance = options.toleranceSeconds ?? 300;
  if (Math.abs(now - timestamp) > tolerance) {
    throw new StripeSignatureError("Stripe webhook timestamp outside replay window");
  }

  const expectedHex = createHmac("sha256", webhookSecret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "utf8");

  const matched = signatures.some((sig) => {
    const actualBuf = Buffer.from(sig, "utf8");
    return (
      actualBuf.length === expectedBuf.length &&
      timingSafeEqual(actualBuf, expectedBuf)
    );
  });

  if (!matched) {
    throw new StripeSignatureError("Invalid Stripe webhook signature");
  }
}

/**
 * Processes verified Stripe subscription/checkout webhooks and updates
 * per-user entitlements in {@link QuotaManager}.
 */
export class StripeBillingService {
  private readonly webhookSecret: string;
  private readonly apiSecretKey?: string;
  private readonly priceToPlan: Record<string, BillingPlanId>;
  private readonly toleranceSeconds: number;
  private readonly nowSec: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly quotaManager: QuotaManager;

  constructor(quotaManager: QuotaManager, options: StripeBillingOptions) {
    this.quotaManager = quotaManager;
    this.webhookSecret = options.webhookSecret;
    this.apiSecretKey = options.apiSecretKey;
    this.priceToPlan = options.priceToPlan ?? {};
    this.toleranceSeconds = options.toleranceSeconds ?? 300;
    this.nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  private resolvePlanFromObject(obj: Record<string, unknown>): BillingPlanId {
    const metadata = obj.metadata as Record<string, unknown> | undefined;
    const metaPlan = metadata?.planId;
    if (metaPlan === "free" || metaPlan === "pro" || metaPlan === "team") {
      return metaPlan;
    }
    const items = (obj.items as { data?: Array<{ price?: { id?: string } }> } | undefined)?.data;
    const priceId = items?.[0]?.price?.id;
    if (priceId && this.priceToPlan[priceId]) {
      return this.priceToPlan[priceId]!;
    }
    return "pro";
  }

  async handleWebhook(
    rawBody: string,
    signatureHeader: string | null | undefined,
  ): Promise<{ handled: boolean; eventType: string; userId?: string; planId?: BillingPlanId }> {
    verifyStripeWebhookSignature(rawBody, signatureHeader, this.webhookSecret, {
      toleranceSeconds: this.toleranceSeconds,
      nowSec: this.nowSec,
    });

    let event: StripeWebhookEvent;
    try {
      event = JSON.parse(rawBody) as StripeWebhookEvent;
    } catch {
      throw new StripeSignatureError("Invalid Stripe webhook JSON body");
    }

    const obj = event.data?.object ?? {};
    const metadata = (obj.metadata as Record<string, unknown> | undefined) ?? {};
    const userId =
      (typeof metadata.userId === "string" && metadata.userId.trim()) ||
      (typeof obj.client_reference_id === "string" &&
        obj.client_reference_id.trim()) ||
      undefined;

    if (!userId) {
      return { handled: false, eventType: event.type };
    }

    const customerId =
      typeof obj.customer === "string" ? obj.customer : undefined;
    const subscriptionId =
      typeof obj.subscription === "string"
        ? obj.subscription
        : typeof obj.id === "string" && event.type.startsWith("customer.subscription")
          ? obj.id
          : undefined;

    switch (event.type) {
      case "checkout.session.completed": {
        const planId = this.resolvePlanFromObject(obj);
        await this.quotaManager.setEntitlement(userId, {
          planId,
          status: "active",
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
        });
        return { handled: true, eventType: event.type, userId, planId };
      }
      case "customer.subscription.created":
      case "customer.subscription.updated": {
        const planId = this.resolvePlanFromObject(obj);
        const stripeStatus = String(obj.status ?? "active");
        const status =
          stripeStatus === "active" || stripeStatus === "trialing"
            ? "active"
            : stripeStatus === "past_due" || stripeStatus === "unpaid"
              ? "past_due"
              : "canceled";
        await this.quotaManager.setEntitlement(userId, {
          planId: status === "canceled" ? "free" : planId,
          status,
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
        });
        return { handled: true, eventType: event.type, userId, planId };
      }
      case "customer.subscription.deleted": {
        await this.quotaManager.setEntitlement(userId, {
          planId: "free",
          status: "canceled",
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
        });
        return { handled: true, eventType: event.type, userId, planId: "free" };
      }
      case "invoice.payment_failed": {
        const current = await this.quotaManager.getEntitlement(userId);
        await this.quotaManager.setEntitlement(userId, {
          planId: current.planId,
          status: "past_due",
          stripeCustomerId: customerId,
        });
        return {
          handled: true,
          eventType: event.type,
          userId,
          planId: current.planId,
        };
      }
      default:
        return { handled: false, eventType: event.type, userId };
    }
  }

  /** Creates a Stripe Customer Billing Portal session URL for the user. */
  async createBillingPortalUrl(
    customerId: string,
    returnUrl: string,
  ): Promise<string> {
    if (!this.apiSecretKey) {
      throw new Error("Stripe API secret key is not configured");
    }
    const body = new URLSearchParams({
      customer: customerId,
      return_url: returnUrl,
    });
    const res = await this.fetchFn(
      "https://api.stripe.com/v1/billing_portal/sessions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiSecretKey}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      },
    );
    if (!res.ok) {
      throw new Error(`Stripe billing portal request failed (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { url?: string };
    if (!data.url) {
      throw new Error("Stripe billing portal response missing url");
    }
    return data.url;
  }
}

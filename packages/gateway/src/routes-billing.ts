import type { Hono } from "hono";
import type { GatewayContext } from "./gateway-types";
import { QuotaExceededError } from "./quota-manager";
import { StripeSignatureError } from "./stripe-billing";

/**
 * Registers Managed Novalo Cloud billing, quota usage, and Stripe webhook routes.
 */
export function registerBillingRoutes(app: Hono, ctx: GatewayContext): void {
  app.get("/api/billing/usage", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const userId = auth.actor?.userId ?? (auth.isServiceAdmin ? "admin" : undefined);
    if (!userId) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }
    if (!ctx.quotaManager) {
      return c.json({
        ok: true,
        managedBillingEnabled: false,
        summary: null,
      });
    }
    const summary = await ctx.quotaManager.getSummary(userId);
    return c.json({
      ok: true,
      managedBillingEnabled: true,
      summary,
    });
  });

  app.post("/api/billing/portal", async (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const userId = auth.actor?.userId;
    if (!userId) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }
    if (!ctx.quotaManager || !ctx.stripeBilling) {
      return c.json(
        { ok: false, error: "Managed billing is not configured on this gateway" },
        503,
      );
    }
    let body: { returnUrl?: string } = {};
    try {
      body = (await c.req.json()) as { returnUrl?: string };
    } catch {
      // Optional body
    }
    const entitlement = await ctx.quotaManager.getEntitlement(userId);
    if (!entitlement.stripeCustomerId) {
      return c.json(
        { ok: false, error: "No Stripe billing customer linked to this account" },
        404,
      );
    }
    try {
      const url = await ctx.stripeBilling.createBillingPortalUrl(
        entitlement.stripeCustomerId,
        body.returnUrl?.trim() || "https://ai.novalo.in",
      );
      return c.json({ ok: true, url });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        502,
      );
    }
  });

  app.post("/webhooks/stripe", async (c) => {
    if (!ctx.stripeBilling) {
      return c.json({ ok: false, error: "Stripe webhooks not configured" }, 503);
    }
    const rawBody = await c.req.text();
    const signature = c.req.header("stripe-signature");
    try {
      const result = await ctx.stripeBilling.handleWebhook(rawBody, signature);
      return c.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof StripeSignatureError) {
        return c.json({ ok: false, error: err.message }, 400);
      }
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });
}

export function isQuotaExceededError(err: unknown): err is QuotaExceededError {
  return err instanceof QuotaExceededError;
}

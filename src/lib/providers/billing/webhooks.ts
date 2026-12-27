import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia, t } from "elysia";

import { BILLING_WEBHOOK_SECRET } from "lib/config/env.config";
import describeError from "lib/logging/describeError";
import { billing } from "lib/providers";
import parseJsonObject from "lib/util/parseJsonObject";

interface BillingWebhookPayload {
  eventType: string;
  entityType: string;
  entityId: string;
  productId: string;
  featureKey?: string;
  value?: unknown;
  version: number;
  timestamp: string;
  billingAccountId?: string;
}

/**
 * Verify HMAC-SHA256 signature from the billing service.
 */
const verifySignature = (
  payload: string,
  signature: string,
  secret: string,
): boolean => {
  try {
    const expectedSignature = createHmac("sha256", secret)
      .update(payload)
      .digest("hex");

    const signatureBuffer = Buffer.from(signature, "hex");
    const expectedBuffer = Buffer.from(expectedSignature, "hex");

    if (signatureBuffer.length !== expectedBuffer.length) {
      return false;
    }

    return timingSafeEqual(signatureBuffer, expectedBuffer);
  } catch {
    return false;
  }
};

/**
 * Billing webhook receiver.
 * Receives entitlement change events from the billing service.
 *
 * This handler:
 * 1. Refuses every request when no signing secret is configured (fail closed)
 * 2. Verifies the HMAC-SHA256 signature
 * 3. Invalidates local billing cache
 */
const billingWebhook = new Elysia().post(
  "/billing",
  async ({ body: rawBody, headers, set }) => {
    const signature = headers["x-billing-signature"];
    // The signature covers the raw bytes, so the body is taken as text: with
    // the server's other hooks in place it is read before this runs
    const payload = typeof rawBody === "string" ? rawBody : "";

    // Without a secret no sender can be authenticated, so nothing is accepted
    if (!BILLING_WEBHOOK_SECRET) {
      console.warn("BILLING_WEBHOOK_SECRET not set, billing webhook refused");
      set.status = 503;
      return { error: "Service Unavailable" };
    }

    if (!signature) {
      set.status = 401;
      return { error: "Missing signature" };
    }

    try {
      if (!verifySignature(payload, signature, BILLING_WEBHOOK_SECRET)) {
        set.status = 401;
        return { error: "Invalid signature" };
      }

      const body = parseJsonObject<BillingWebhookPayload>(payload);
      if (!body) {
        set.status = 400;
        return { error: "Invalid body" };
      }

      // Handle events - invalidate local cache
      switch (body.eventType) {
        case "entitlement.created":
        case "entitlement.updated":
        case "entitlement.deleted":
          // Invalidate all cached entitlements for this entity
          billing.invalidateCache?.(body.entityType, body.entityId);
          break;
        default:
          break;
      }

      set.status = 200;
      return { received: true };
    } catch (err) {
      console.error("Error processing billing webhook:", describeError(err));
      set.status = 500;
      return { error: "Internal Server Error" };
    }
  },
  {
    headers: t.Object({
      "x-billing-signature": t.Optional(t.String()),
    }),
    parse: "text",
  },
);

export default billingWebhook;

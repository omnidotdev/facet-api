import { describe, expect, mock, test } from "bun:test";

// the real providers need live service config; the webhook only touches the cache
mock.module("lib/providers", () => ({
  billing: { invalidateCache: () => undefined },
}));

const { default: billingWebhook } = await import("./webhooks");

describe("billing webhook", () => {
  test("refuses every request when no signing secret is configured", async () => {
    // the test environment sets no BILLING_WEBHOOK_SECRET
    const res = await billingWebhook.handle(
      new Request("http://test/billing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          eventType: "entitlement.updated",
          entityType: "user",
          entityId: "u1",
        }),
      }),
    );
    expect(res.status).toBe(503);
  });
});

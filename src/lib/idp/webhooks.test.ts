import { describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";

import { Elysia } from "elysia";
import { rateLimit } from "elysia-rate-limit";

import { createIdpWebhook } from "lib/idp/webhooks";

const SECRET = "test-idp-secret";
const SUBJECT = "6b1f4a52-8a4e-4f0c-9d4e-3f2a1b0c9d8e";

const sign = (body: string, secret = SECRET) =>
  createHmac("sha256", secret).update(body).digest("hex");

/** A database that records which tables the handler deleted from */
const recordingDb = () => {
  const deletes: unknown[] = [];
  const tx = {
    // the deletion record's lock and row
    execute: async () => ({ rows: [{ isolation: "read committed" }] }),
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({ returning: async () => [] }),
      }),
    }),
    delete: (table: unknown) => {
      deletes.push(table);
      return { where: () => ({ returning: async () => [] }) };
    },
  };
  const db = {
    transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as Parameters<typeof createIdpWebhook>[0]["db"];

  return { db, deletes };
};

/**
 * Mounted the way the server mounts it: behind the global rate limiter,
 * whose body-reading hook made Elysia consume the body before a handler
 * calling `request.text()` could read it
 */
const mount = ({ secret }: { secret?: string } = { secret: SECRET }) => {
  const { db, deletes } = recordingDb();
  const app = new Elysia()
    .use(rateLimit({ max: 100, duration: 60_000 }))
    .use(
      new Elysia({ prefix: "/webhooks" }).use(createIdpWebhook({ db, secret })),
    );

  return { app, deletes };
};

const post = (
  app: ReturnType<typeof mount>["app"],
  body: string,
  signature?: string,
) =>
  app.handle(
    new Request("http://localhost/webhooks/idp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-idp-event": "user.deleted",
        ...(signature ? { "x-idp-signature": signature } : {}),
      },
      body,
    }),
  );

const userDeleted = JSON.stringify({
  eventType: "user.deleted",
  userId: SUBJECT,
  deletedAt: "2026-12-25T00:00:00.000Z",
  timestamp: "2026-12-25T00:00:00.000Z",
});

describe("IDP webhook", () => {
  it("deletes the account's data for a signed user.deleted", async () => {
    const { app, deletes } = mount();
    const response = await post(app, userDeleted, sign(userDeleted));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });
    // generation jobs, then the user row
    expect(deletes).toHaveLength(2);
  });

  it("refuses an unsigned request", async () => {
    const { app, deletes } = mount();
    const response = await post(app, userDeleted);

    expect(response.status).toBe(401);
    expect(deletes).toHaveLength(0);
  });

  it("refuses a bad signature", async () => {
    const { app, deletes } = mount();
    const response = await post(
      app,
      userDeleted,
      sign(userDeleted, "another-secret"),
    );

    expect(response.status).toBe(401);
    expect(deletes).toHaveLength(0);
  });

  it("refuses a signature over a different body", async () => {
    const { app, deletes } = mount();
    const response = await post(app, userDeleted, sign(`${userDeleted} `));

    expect(response.status).toBe(401);
    expect(deletes).toHaveLength(0);
  });

  it("refuses every event when no secret is configured", async () => {
    const { app, deletes } = mount({});
    const response = await post(app, userDeleted, sign(userDeleted));

    expect(response.status).toBe(503);
    expect(deletes).toHaveLength(0);
  });

  it("rejects a signed body that is not JSON", async () => {
    const { app } = mount();
    const response = await post(app, "not json", sign("not json"));

    expect(response.status).toBe(400);
  });

  it("rejects a signed body it cannot act on", async () => {
    const { app, deletes } = mount();

    for (const body of [
      "null",
      "{}",
      JSON.stringify({ eventType: "user.deleted" }),
      JSON.stringify({ eventType: "user.deleted", userId: "" }),
      JSON.stringify({ eventType: "organization.deleted" }),
      JSON.stringify({ eventType: "organization.deleted", organizationId: "" }),
    ])
      expect((await post(app, body, sign(body))).status).toBe(400);

    expect(deletes).toHaveLength(0);
  });

  it("acknowledges an event it does not handle", async () => {
    const { app, deletes } = mount();
    const body = JSON.stringify({ eventType: "user.updated", userId: SUBJECT });
    const response = await post(app, body, sign(body));

    expect(response.status).toBe(200);
    expect(deletes).toHaveLength(0);
  });
});

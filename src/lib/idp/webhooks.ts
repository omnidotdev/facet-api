/**
 * IDP webhook handler for identity lifecycle events.
 *
 * Receives signed events from the IDP (relayed by Vortex). `user.deleted`
 * deletes everything Facet keeps for the deleted Omni account: its user row
 * (posts cascade off it) and its queued or finished generation jobs, which
 * are keyed by the IDP subject with no foreign key. Facet has no team
 * workspace content, so nothing is kept and detached.
 *
 * Billing rows (generation charges, refund usage, daily spend) belong to a
 * workspace, or to no one, and hold no prompt, code or personal data, so an
 * account's deletion leaves them
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { recordDeletedIdentity } from "@omnidotdev/providers/deleted-identity";
import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { AUTH_WEBHOOK_SECRET } from "lib/config/env.config";
import { dbPool } from "lib/db";
import { generationJobTable, userTable } from "lib/db/schema";
import { describeError } from "lib/logging/describeError";

interface OrganizationDeletedPayload {
  eventType: "organization.deleted";
  organizationId: string;
  deletedAt: string;
}

interface UserDeletedPayload {
  eventType: "user.deleted";
  userId: string;
  deletedAt: string;
  timestamp?: string;
}

type IdpWebhookPayload =
  | OrganizationDeletedPayload
  | UserDeletedPayload
  | { eventType: string };

type IdpDb = Pick<typeof dbPool, "transaction">;

/** The user table keys accounts by IDP subject in a uuid column */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Verify HMAC-SHA256 signature from the IDP.
 */
export const verifySignature = (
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
 * Record an Omni account as deleted, so nothing creates its user again, and
 * delete what Facet keeps for it, in one transaction. The record comes first:
 * it takes the account's identity lock before any row lock, so a sign-in
 * creating the user either commits before the delete reads it, or waits and is
 * refused. An account Facet never saw is recorded too. Idempotent: the IDP
 * redelivers `user.deleted`, and a second run finds nothing left to delete
 */
export const deleteUserData = async (
  db: IdpDb,
  identityProviderId: string,
): Promise<{ users: number; generationJobs: number }> =>
  db.transaction(
    async (tx) => {
      await recordDeletedIdentity(tx, identityProviderId);

      const generationJobs = await tx
        .delete(generationJobTable)
        .where(eq(generationJobTable.userId, identityProviderId))
        .returning({ id: generationJobTable.id });

      // posts cascade off the user row
      const users = UUID_PATTERN.test(identityProviderId)
        ? await tx
            .delete(userTable)
            .where(eq(userTable.identityProviderId, identityProviderId))
            .returning({ id: userTable.id })
        : [];

      return { users: users.length, generationJobs: generationJobs.length };
    },
    // the identity lock needs it, whatever the database default
    { isolationLevel: "read committed" },
  );

/**
 * Create the IDP webhook receiver. Fails closed: without a secret no caller
 * can be authenticated, so every event is refused
 */
export const createIdpWebhook = ({
  db,
  secret,
}: {
  db: IdpDb;
  secret: string | undefined;
}) =>
  new Elysia().post(
    "/idp",
    async ({ body, headers, set }) => {
      if (!secret) {
        console.warn("AUTH_WEBHOOK_SECRET not set, refusing IDP webhook");
        set.status = 503;
        return { error: "Webhook not configured" };
      }

      const signature = headers["x-idp-signature"];
      if (!signature) {
        set.status = 401;
        return { error: "Missing signature" };
      }

      // The raw body, as signed: parsed as text by the route, since a global
      // hook that reads the body makes Elysia consume it before the handler
      const rawBody = typeof body === "string" ? body : "";
      if (!verifySignature(rawBody, signature, secret)) {
        set.status = 401;
        return { error: "Invalid signature" };
      }

      let payload: IdpWebhookPayload;
      try {
        payload = JSON.parse(rawBody) as IdpWebhookPayload;
      } catch {
        set.status = 400;
        return { error: "Invalid payload" };
      }

      if (typeof payload?.eventType !== "string") {
        set.status = 400;
        return { error: "Invalid payload" };
      }

      try {
        switch (payload.eventType) {
          case "user.deleted": {
            const { userId } = payload as UserDeletedPayload;
            if (typeof userId !== "string" || !userId) {
              set.status = 400;
              return { error: "Invalid payload" };
            }

            const deleted = await deleteUserData(db, userId);

            // biome-ignore lint/suspicious/noConsole: structured logging
            console.log(
              JSON.stringify({
                type: "idp_webhook_processed",
                event: "user.deleted",
                deletedUsers: deleted.users,
                deletedGenerationJobs: deleted.generationJobs,
                timestamp: new Date().toISOString(),
              }),
            );
            break;
          }
          case "organization.deleted": {
            const { organizationId } = payload as OrganizationDeletedPayload;
            if (typeof organizationId !== "string" || !organizationId) {
              set.status = 400;
              return { error: "Invalid payload" };
            }

            // biome-ignore lint/suspicious/noConsole: structured logging
            console.log(
              JSON.stringify({
                type: "idp_webhook_processed",
                event: "organization.deleted",
                timestamp: new Date().toISOString(),
              }),
            );
            break;
          }
          default:
            console.warn(
              `Unknown IDP event type: ${payload.eventType.slice(0, 64)}`,
            );
        }

        set.status = 200;
        return { received: true };
      } catch (err) {
        console.error("Error processing IDP webhook:", describeError(err));
        set.status = 500;
        return { error: "Internal Server Error" };
      }
    },
    {
      parse: "text",
      headers: t.Object({
        "x-idp-signature": t.Optional(t.String()),
        "x-idp-event": t.Optional(t.String()),
      }),
    },
  );

const idpWebhook = createIdpWebhook({
  db: dbPool,
  secret: AUTH_WEBHOOK_SECRET,
});

export default idpWebhook;

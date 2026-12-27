import { useGenericAuth } from "@envelop/generic-auth";
import { AuthenticationError } from "@omnidotdev/providers";
import { upsertActiveUser } from "@omnidotdev/providers/deleted-identity";
import { eq } from "drizzle-orm";

import { accessTokenVerifier } from "lib/auth/authenticateUser";
import { userTable } from "lib/db/schema";
import { isTokenRefused, sessionUnavailable } from "lib/graphql/sessionErrors";
import describeError from "lib/logging/describeError";

import type { ResolveUserFn } from "@envelop/generic-auth";
import type { AccessTokenVerifier } from "@omnidotdev/providers";
import type { InsertUser, SelectUser } from "lib/db/schema";
import type { GraphQLContext } from "lib/graphql/createGraphqlContext";

/**
 * Create or refresh the signed-in user.
 *
 * An existing user is refreshed with no identity lock: `user.deleted` records
 * the account and deletes its user in one transaction, so a user found here
 * belongs to an account not yet deleted. A missing one is created under the
 * identity lock, and refused once the account was deleted, since its token can
 * outlive the deletion. Every path that creates a user row must go through
 * `upsertActiveUser`, or the lookup would let a deleted account back in
 * @returns The user, or null once the account was deleted
 */
const recordUser = async (
  db: GraphQLContext["db"],
  insertedUser: InsertUser,
): Promise<SelectUser | null> => {
  const { identityProviderId, ...rest } = insertedUser;
  const refreshed = { ...rest, updatedAt: new Date().toISOString() };

  const [existing] = await db
    .update(userTable)
    .set(refreshed)
    .where(eq(userTable.identityProviderId, identityProviderId))
    .returning();

  if (existing) return existing;

  return upsertActiveUser(db, identityProviderId, async (tx) => {
    const [user] = await tx
      .insert(userTable)
      .values(insertedUser)
      .onConflictDoUpdate({
        target: userTable.identityProviderId,
        set: refreshed,
      })
      .returning();
    if (!user) throw new Error("user upsert returned no row");

    return user;
  });
};

/**
 * Create the user resolver: validate the bearer token with the given verifier
 * and resolve (upsert) the user if it is accepted
 * @param verifier - Bearer token verifier
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth#getting-started
 */
export const createResolveUser =
  (verifier: AccessTokenVerifier): ResolveUserFn<SelectUser, GraphQLContext> =>
  async (ctx) => {
    try {
      const accessToken = ctx.request.headers
        .get("authorization")
        ?.split("Bearer ")[1];

      if (!accessToken) {
        if (process.env.PROTECT_ROUTES !== "true") return null;

        throw new AuthenticationError(
          "Invalid or missing access token",
          "MISSING_TOKEN",
        );
      }

      // Resolve the token into user claims: a JWT must be minted for this API,
      // an opaque token is checked by userinfo. A refused token throws
      const { claims } = await verifier.verify(accessToken);

      if (!claims) {
        if (process.env.PROTECT_ROUTES !== "true") return null;

        throw new AuthenticationError(
          "Invalid access token or request failed",
          "INVALID_CLAIMS",
        );
      }

      const insertedUser: InsertUser = {
        identityProviderId: claims.sub,
      };

      const user = await recordUser(ctx.db, insertedUser);

      if (!user)
        console.warn("[Auth] Sign-in refused: the account was deleted");

      return user;
    } catch (err) {
      if (err instanceof AuthenticationError) {
        console.error(`[Auth] ${err.code}: ${err.message}`);
      } else {
        console.error("[Auth] Unexpected error:", describeError(err));
      }

      // A refused token reads as signed out. Anything else (the identity
      // provider or the database failing) says nothing about the caller, so the
      // request fails and their session is kept
      if (isTokenRefused(err)) return null;

      throw sessionUnavailable();
    }
  };

/**
 * Create authentication plugin.
 * Factory function to ensure mode is evaluated at runtime, not module load time.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth
 */
const createAuthenticationPlugin = ({
  verifier = accessTokenVerifier,
}: {
  /** Bearer token verifier (tests pass one with their own policy) */
  verifier?: AccessTokenVerifier;
} = {}) =>
  useGenericAuth({
    contextFieldName: "observer",
    resolveUserFn: createResolveUser(verifier),
    mode:
      process.env.PROTECT_ROUTES === "true" ? "protect-all" : "resolve-only",
  });

export default createAuthenticationPlugin;

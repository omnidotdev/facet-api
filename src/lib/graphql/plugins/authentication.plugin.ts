import { useGenericAuth } from "@envelop/generic-auth";
import { AuthenticationError } from "@omnidotdev/providers";

import { accessTokenVerifier } from "lib/auth/authenticateUser";
import { userTable } from "lib/db/schema";

import type { ResolveUserFn } from "@envelop/generic-auth";
import type { AccessTokenVerifier } from "@omnidotdev/providers";
import type { InsertUser, SelectUser } from "lib/db/schema";
import type { GraphQLContext } from "lib/graphql/createGraphqlContext";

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

      const { identityProviderId, ...rest } = insertedUser;

      const [user] = await ctx.db
        .insert(userTable)
        .values(insertedUser)
        .onConflictDoUpdate({
          target: userTable.identityProviderId,
          set: {
            ...rest,
            updatedAt: new Date().toISOString(),
          },
        })
        .returning();

      return user;
    } catch (err) {
      if (err instanceof AuthenticationError) {
        console.error(`[Auth] ${err.code}: ${err.message}`);
      } else {
        console.error("[Auth] Unexpected error:", err);
      }

      return null;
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

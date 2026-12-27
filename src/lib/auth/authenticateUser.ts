import {
  AuthenticationError,
  createAccessTokenVerifier,
  extractOrgClaims,
  resolveAccessTokenMode,
} from "@omnidotdev/providers";
import { isDeletedIdentity } from "@omnidotdev/providers/deleted-identity";

import {
  AUTH_AUDIENCE,
  AUTH_AUDIENCE_MODE,
  AUTH_BASE_URL,
  AUTH_CLIENT_IDS,
} from "lib/config/env.config";
import { dbPool } from "lib/db";
import { isTokenRefused } from "lib/graphql/sessionErrors";
import describeError from "lib/logging/describeError";
import { ERROR_CODES } from "lib/routes/errorCodes";

import type {
  AccessTokenVerifier,
  UserInfoClaims,
} from "@omnidotdev/providers";

/**
 * The bearer token check shared by the GraphQL API and the managed AI routes:
 * a JWT must be minted for this API (its own audience), an opaque token is
 * checked through userinfo and, when client ids are set, must come from
 * facet-app's client. Claims are cached per token for 30 seconds, with a 5
 * minute grace while the identity provider cannot answer. In `log` mode (the
 * default) a token refused only by that policy is still accepted and logged
 */
export const accessTokenVerifier = createAccessTokenVerifier({
  authBaseUrl: AUTH_BASE_URL,
  audience: AUTH_AUDIENCE,
  clientIds: AUTH_CLIENT_IDS,
  mode: resolveAccessTokenMode(AUTH_AUDIENCE_MODE),
});

/**
 * The signed-in user's personal workspace: the Omni organization Gatekeeper
 * auto-creates for every user (`type: "personal"`), 1:1 with the user and
 * never deletable. Facet bills managed AI to it, the same billing account the
 * account hub's plan checkout puts a paid plan and its included credits on
 */
export interface PersonalWorkspace {
  /** Organization id (the Aether billing entity id) */
  id: string;
  /** Organization slug (for account-hub links) */
  slug: string;
}

/** A resolved Omni identity */
export interface AuthenticatedUser {
  /** Gatekeeper user id: identity concerns (whitelist, consent, telemetry) */
  userId: string;
  /**
   * The user's personal workspace, the billing scope for managed AI. Null when
   * the userinfo response carries no personal organization (e.g. a token issued
   * without the `organization` scope), in which case managed AI fails closed
   */
  personalWorkspace: PersonalWorkspace | null;
  /**
   * Whether the user has turned on "Help improve Omni's AI" on their Omni
   * account. Read from the live userinfo claims, so a change made on any
   * surface shows here on the next request. False unless the claim is exactly
   * `true`
   */
  aiTrainingConsent: boolean;
}

/** Resolve the signed-in Omni identity for a request, or null when absent/invalid */
export type Authenticate = (
  request: Request,
) => Promise<AuthenticatedUser | null>;

const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/**
 * The Omni account's AI-training decision, as Gatekeeper emits it on access
 * tokens, ID tokens, and userinfo. `true` only when the user opted in
 */
export const AI_TRAINING_CLAIM =
  "https://manifold.omni.dev/@omni/claims/ai_training";

/**
 * Read the account-wide AI-training decision from userinfo claims. Only a
 * literal `true` counts: an absent, malformed, or false claim reads as off
 */
export const resolveAiTrainingConsent = (claims: UserInfoClaims): boolean =>
  (claims as Record<string, unknown>)[AI_TRAINING_CLAIM] === true;

/**
 * The bearer token a request carries in its `Authorization` header, or null
 * when the header is absent, uses another scheme, or holds no token. Never log
 * the returned value
 */
export const readBearerToken = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  if (!header) return null;

  const [scheme, ...rest] = header.split(" ");
  if (!scheme || scheme.toLowerCase() !== "bearer") return null;

  const token = rest.join(" ").trim();
  return token || null;
};

/**
 * Pick the personal workspace out of Gatekeeper's userinfo claims. Userinfo
 * always carries the rich organizations claim (id, slug, type), read through the
 * shared fleet helper. Entries are validated defensively, so a malformed claim
 * resolves to null (fail closed) rather than a partial workspace
 */
export const resolvePersonalWorkspace = (
  claims: UserInfoClaims,
): PersonalWorkspace | null => {
  // the claim is untrusted wire data, so guard the array shape too
  const claimed: unknown = extractOrgClaims(claims);
  if (!Array.isArray(claimed)) return null;

  for (const org of claimed) {
    if (typeof org !== "object" || org === null) continue;
    const { id, slug, type } = org as Record<string, unknown>;
    if (type === "personal" && nonEmptyString(id) && nonEmptyString(slug)) {
      return { id, slug };
    }
  }

  return null;
};

/**
 * Resolve the signed-in Omni identity for a request.
 *
 * A browser user authenticates to the fleet with a Better Auth / Gatekeeper
 * access token sent as `Authorization: Bearer <token>`. The token is resolved
 * through the same verifier as the GraphQL authentication plugin
 * (`accessTokenVerifier`): a JWT is verified locally via the Gatekeeper JWKS
 * and must be minted for this API, then every token is validated against the
 * userinfo endpoint, so the managed path uses the fleet's real mechanism rather
 * than a bespoke scheme. The userinfo claims the verifier returns also name the
 * user's personal workspace (see `resolvePersonalWorkspace`) and carry the
 * account's AI-training decision (see `resolveAiTrainingConsent`).
 *
 * Returns null for a missing, malformed, or refused credential so the caller can
 * answer a generic 401 without leaking why. Throws {@link IdentityUnavailableError}
 * when the token could not be checked
 * @param verifier - Bearer token verifier
 */
export const createAuthenticateUser =
  (verifier: AccessTokenVerifier): Authenticate =>
  async (request) => {
    const token = readBearerToken(request);
    if (!token) return null;

    if (!AUTH_BASE_URL) return null;

    try {
      const { claims } = await verifier.verify(token);

      if (!claims?.sub) return null;

      return {
        userId: claims.sub,
        personalWorkspace: resolvePersonalWorkspace(claims),
        aiTrainingConsent: resolveAiTrainingConsent(claims),
      };
    } catch (err) {
      console.error(
        "[Auth] Identity resolution failed:",
        err instanceof AuthenticationError
          ? `${err.code}: ${err.message}`
          : describeError(err),
      );
      // Only a refused token reads as signed out. When the identity provider
      // cannot answer, the caller may well be signed in
      if (isTokenRefused(err)) return null;

      throw new IdentityUnavailableError();
    }
  };

/**
 * The caller's account could not be checked. Elysia answers a route that lets
 * it through with this 503, never a 401: clients take a 401 as an expired
 * session and sign the user out
 */
export class IdentityUnavailableError extends Error {
  readonly status = 503;

  toResponse() {
    return Response.json(
      {
        error: "This is temporarily unavailable. Please try again later.",
        code: ERROR_CODES.unavailable,
      },
      { status: this.status },
    );
  }
}

/**
 * Read a failed identity resolution as signed out, unless the account could
 * not be checked, which is no answer about the caller
 */
export const signedOutUnlessUnavailable = (err: unknown): null => {
  if (err instanceof IdentityUnavailableError) throw err;
  return null;
};

/**
 * Refuse a deleted account, whose token can outlive it. The managed AI routes
 * act on the token alone (they bill a workspace and store prompts), so no
 * missing user row stops them. Fails closed when the check cannot run, by
 * throwing {@link IdentityUnavailableError}
 * @param authenticate - Identity resolver to guard
 * @param isDeleted - Whether an account was deleted
 */
export const refuseDeletedAccounts =
  (
    authenticate: Authenticate,
    isDeleted: (userId: string) => Promise<boolean>,
  ): Authenticate =>
  async (request) => {
    const user = await authenticate(request);
    if (!user) return null;

    try {
      return (await isDeleted(user.userId)) ? null : user;
    } catch (err) {
      console.error("[Auth] Deleted account check failed:", describeError(err));
      throw new IdentityUnavailableError();
    }
  };

/** Resolve the signed-in Omni identity for a request with the server's verifier */
export const authenticateUser = refuseDeletedAccounts(
  createAuthenticateUser(accessTokenVerifier),
  (userId) => isDeletedIdentity(dbPool, userId),
);

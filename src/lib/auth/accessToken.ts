/**
 * User access-token checks, shared by the GraphQL API and the managed AI
 * routes.
 *
 * On Omni's identity provider (Gatekeeper) a JWT access token must name this
 * API in its audience, so a token minted for another Omni API, or for a
 * third-party app a user approved for another product, is refused before
 * userinfo is asked. Opaque access tokens (what facet-app gets on the web and
 * on desktop, as its OAuth client has no registered resource) are still checked
 * by userinfo. On any other identity provider (local development) tokens are
 * resolved as before: signature and issuer for a JWT, then userinfo.
 *
 * The audience check rolls out in two modes: `log` accepts a JWT for another
 * audience the old way and logs its `aud` and `azp`, `enforce` refuses it.
 * Every other refusal applies in both modes
 */

import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAccessTokenVerifier,
  resolveAccessToken,
} from "@omnidotdev/providers";
import { QueryClient } from "@tanstack/query-core";
import { decodeJwt } from "jose";
import ms from "ms";

import { fetchWithOutageGrace } from "lib/auth/userInfoOutage";
import {
  AUTH_AUDIENCE,
  AUTH_AUDIENCE_MODE,
  AUTH_BASE_URL,
} from "lib/config/env.config";

import type { UserInfoClaims } from "@omnidotdev/providers";
import type { JWTVerifyGetKey } from "jose";

/** Issuer of Omni's identity provider, the only one audiences are checked for */
export const GATEKEEPER_ISSUER = "https://identity.omni.dev";

/** This API's own audience, the production default of `AUTH_AUDIENCE` */
export const DEFAULT_AUTH_AUDIENCE = "https://api.facet.omni.dev";

/** How a JWT for another audience is handled */
export type AudienceMode = "log" | "enforce";

const normalize = (value: string): string => value.replace(/\/+$/, "");

/** Whether the configured issuer is Omni's identity provider */
const isGatekeeperIssuer = (authBaseUrl: string): boolean =>
  normalize(authBaseUrl) === GATEKEEPER_ISSUER;

/**
 * Parse the comma-separated `AUTH_AUDIENCE` value, falling back to this API's
 * own audience when unset or empty
 */
export const parseAudiences = (raw: string | undefined): string[] => {
  const audiences = (raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  return audiences.length ? audiences : [DEFAULT_AUTH_AUDIENCE];
};

/** Parse `AUTH_AUDIENCE_MODE`; anything but `enforce` means `log` */
export const parseAudienceMode = (raw: string | undefined): AudienceMode =>
  raw?.trim().toLowerCase() === "enforce" ? "enforce" : "log";

interface UserTokenResolverOptions {
  /** Identity provider base URL, also the expected issuer */
  authBaseUrl: string;
  /** Audiences a JWT access token must name one of */
  audience: readonly string[];
  /** Whether a JWT for another audience is logged or refused */
  mode: AudienceMode;
  /** Userinfo claims cache, shared with the pre-audience lookup */
  queryClient: QueryClient;
  /**
   * Resolve a token the pre-audience way (signature and issuer for a JWT, then
   * userinfo)
   */
  resolveWithoutAudience: (accessToken: string) => Promise<UserInfoClaims>;
  /** Key set override (tests) */
  jwks?: JWTVerifyGetKey;
  /** Fetch override (tests) */
  fetch?: typeof fetch;
}

/**
 * Create the resolver for a user's bearer access token: its userinfo claims,
 * or a throw when the token is refused or cannot be checked
 */
export const createUserTokenResolver = (
  options: UserTokenResolverOptions,
): ((accessToken: string) => Promise<UserInfoClaims>) => {
  if (!isGatekeeperIssuer(options.authBaseUrl))
    return options.resolveWithoutAudience;

  // never empty: an empty list would refuse every JWT before its signature is
  // checked, and log mode relies on the signature and issuer being verified
  const audience = options.audience.length
    ? options.audience
    : [DEFAULT_AUTH_AUDIENCE];

  const verifier = createAccessTokenVerifier({
    authBaseUrl: options.authBaseUrl,
    audience,
    queryClient: options.queryClient,
    jwks: options.jwks,
    fetch: options.fetch,
  });

  return async (accessToken) => {
    try {
      return (await verifier.verify(accessToken)).claims;
    } catch (err) {
      if (
        options.mode !== "log" ||
        !(err instanceof AuthenticationError) ||
        err.code !== ACCESS_TOKEN_ERROR.invalidAudience
      )
        throw err;

      // The verifier checked signature, issuer and expiry before refusing the
      // audience; an ID token is still refused here
      const payload = decodeJwt(accessToken);

      if (typeof payload.scope !== "string")
        throw new AuthenticationError(
          "Token is not an access token",
          ACCESS_TOKEN_ERROR.notAccessToken,
        );

      console.warn(
        `[Auth] Accepted an access token for another audience (log mode): aud=${JSON.stringify(payload.aud)} azp=${JSON.stringify(payload.azp ?? null)}`,
      );

      const claims = await options.resolveWithoutAudience(accessToken);

      if (claims.sub !== payload.sub)
        throw new AuthenticationError(
          "Userinfo subject does not match the token",
          ACCESS_TOKEN_ERROR.subjectMismatch,
        );

      return claims;
    }
  };
};

/**
 * Caches each token's userinfo claims for 30 seconds, so a token the IDP stops
 * honoring (expired, or revoked at sign-out) stops resolving within that
 * window. `gcTime` drops unused entries after a minute; on a server TanStack
 * Query otherwise keeps them for the life of the process
 */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: ms("30s"),
      gcTime: ms("1m"),
    },
  },
});

/**
 * Resolve a user's bearer access token into userinfo claims, for the GraphQL
 * API and the managed AI routes alike
 * @throws When the token is refused or the identity provider cannot answer
 */
export const resolveUserToken = createUserTokenResolver({
  authBaseUrl: AUTH_BASE_URL,
  audience: parseAudiences(AUTH_AUDIENCE),
  mode: parseAudienceMode(AUTH_AUDIENCE_MODE),
  queryClient,
  // fetchQuery honors staleTime, so a token is re-checked at most 30 seconds
  // after its last check; ensureQueryData returns any cached claims regardless
  resolveWithoutAudience: (accessToken) =>
    fetchWithOutageGrace(queryClient, {
      queryKey: ["UserInfo", { accessToken }],
      queryFn: () =>
        resolveAccessToken(accessToken, {
          authBaseUrl: AUTH_BASE_URL,
          userinfoUrl: `${AUTH_BASE_URL}/oauth2/userinfo`,
        }),
    }),
});

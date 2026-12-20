import { createAccessTokenVerifier } from "@omnidotdev/providers";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";

import { AUTH_AUDIENCE } from "lib/config/env.config";

import type {
  AccessTokenMode,
  UserInfoClaims,
} from "@omnidotdev/providers";
import type { JWTPayload } from "jose";

/**
 * A stand-in Gatekeeper for access token policy tests: a local signing key, a
 * fake userinfo endpoint, and verifiers with this API's production audience
 * and facet-app's client id
 */

export const ISSUER = "https://identity.test";
/** This API's audience (the production default) */
export const AUDIENCE = AUTH_AUDIENCE[0] as string;
/** facet-app's Gatekeeper client (public PKCE, web and desktop) */
export const FACET_APP_CLIENT = "e5ae6c967aa2049e1fd7f905a7786244";

const pair = await generateKeyPair("EdDSA", { crv: "Ed25519" });
const jwks = createLocalJWKSet({
  keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "EdDSA" }],
});

/** Userinfo claims served per token; a token absent from the map is refused */
export const userinfoClaims = new Map<string, UserInfoClaims>();

/** Whether userinfo answers 503, as during an identity provider outage */
export const userinfoState = { down: false };

const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
  if (userinfoState.down) return new Response(null, { status: 503 });

  const headers = (init?.headers ?? {}) as Record<string, string>;
  const claims = userinfoClaims.get(
    String(headers.Authorization).replace("Bearer ", ""),
  );

  return claims
    ? Response.json(claims)
    : Response.json({ error: "invalid_token" }, { status: 401 });
}) as typeof fetch;

/** Sign a token the way Gatekeeper does, served by userinfo as `sub` */
export const signToken = async (payload: JWTPayload): Promise<string> => {
  const token = await new SignJWT({ sub: "user-1", ...payload })
    .setProtectedHeader({ alg: "EdDSA", kid: "k1" })
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(pair.privateKey);
  userinfoClaims.set(token, { sub: String(payload.sub ?? "user-1") });

  return token;
};

/** A JWT access token Gatekeeper minted for the given audience */
export const accessJwt = (audience: string, azp = FACET_APP_CLIENT) =>
  signToken({
    aud: [audience, `${ISSUER}/oauth2/userinfo`],
    azp,
    scope: "openid profile email",
  });

/**
 * A JWT for this API's audience signed with RS256 rather than Gatekeeper's
 * EdDSA, served by userinfo like any other token
 */
export const rs256Jwt = async (audience: string): Promise<string> => {
  const rsa = await generateKeyPair("RS256");
  const token = await new SignJWT({
    sub: "user-1",
    aud: [audience, `${ISSUER}/oauth2/userinfo`],
    azp: FACET_APP_CLIENT,
    scope: "openid profile email",
  })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(rsa.privateKey);
  userinfoClaims.set(token, { sub: "user-1" });

  return token;
};

/** An ID token: audience is the client id, no scope */
export const idToken = () => signToken({ aud: FACET_APP_CLIENT, nonce: "n" });

/**
 * An opaque token userinfo attributes to the given client, or to none (no
 * `azp`, as before Gatekeeper sent it) when `azp` is null
 */
export const opaqueToken = (token: string, azp: string | null): string => {
  userinfoClaims.set(token, {
    sub: "user-1",
    ...(azp === null ? {} : { azp }),
  } as UserInfoClaims);

  return token;
};

/**
 * A verifier with this API's policy in the given mode, recording warnings
 * @param mode - Policy mode
 * @param audience - Accepted audiences (defaults to this API's)
 * @param clientIds - Sign-in clients (defaults to facet-app's; `null` for none,
 * as when `AUTH_CLIENT_IDS` is unset)
 */
export const verifierFor = (
  mode: AccessTokenMode,
  audience: string[] = AUTH_AUDIENCE,
  clientIds: string | null = FACET_APP_CLIENT,
) => {
  const warnings: string[] = [];
  const errors: string[] = [];
  const verifier = createAccessTokenVerifier({
    authBaseUrl: ISSUER,
    audience,
    ...(clientIds === null ? {} : { clientIds }),
    mode,
    jwks,
    fetch: fakeFetch,
    logger: {
      info: () => {},
      warn: (message) => warnings.push(message),
      error: (message) => errors.push(message),
    },
  });

  return { verifier, warnings, errors };
};

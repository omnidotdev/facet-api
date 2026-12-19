import { beforeAll, describe, expect, it, spyOn } from "bun:test";

import { ACCESS_TOKEN_ERROR } from "@omnidotdev/providers";
import { QueryClient } from "@tanstack/query-core";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";

import {
  DEFAULT_AUTH_AUDIENCE,
  GATEKEEPER_ISSUER,
  createUserTokenResolver,
  parseAudienceMode,
  parseAudiences,
} from "./accessToken";

import type { UserInfoClaims } from "@omnidotdev/providers";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { AudienceMode } from "./accessToken";

const USERINFO = `${GATEKEEPER_ISSUER}/oauth2/userinfo`;

let privateKey: CryptoKey;
let jwks: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" };
  jwks = createLocalJWKSet({ keys: [jwk] });
});

const sign = (payload: JWTPayload) =>
  new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(privateKey);

/** A Gatekeeper JWT access token for the given resource */
const accessToken = (resource: string, overrides: JWTPayload = {}) =>
  sign({
    iss: GATEKEEPER_ISSUER,
    sub: "user-1",
    aud: [resource, USERINFO],
    azp: "some-client",
    scope: "openid profile email",
    ...overrides,
  });

type Userinfo = { status: number; body?: unknown } | "network-error";

/** Fake userinfo endpoint that records the tokens it was asked about */
const fakeUserinfo = (
  respond: (token: string) => Userinfo = () => ({
    status: 200,
    body: { sub: "user-1", email: "user@example.dev" },
  }),
) => {
  const calls: string[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const token = String(headers.Authorization).replace("Bearer ", "");
    calls.push(token);
    const result = respond(token);
    if (result === "network-error") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(result.body ?? {}), {
      status: result.status,
    });
  }) as typeof fetch;

  return { calls, fetchFn };
};

const setup = (
  options: {
    mode?: AudienceMode;
    authBaseUrl?: string;
    respond?: (token: string) => Userinfo;
    staleTime?: number;
  } = {},
) => {
  const userinfo = fakeUserinfo(options.respond);
  const legacyCalls: string[] = [];
  const resolve = createUserTokenResolver({
    authBaseUrl: options.authBaseUrl ?? GATEKEEPER_ISSUER,
    audience: [DEFAULT_AUTH_AUDIENCE],
    mode: options.mode ?? "enforce",
    queryClient: new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: options.staleTime ?? 30_000,
          gcTime: 60_000,
        },
      },
    }),
    resolveWithoutAudience: async (token) => {
      legacyCalls.push(token);
      return { sub: "user-1" } as UserInfoClaims;
    },
    jwks,
    fetch: userinfo.fetchFn,
  });

  return { resolve, userinfoCalls: userinfo.calls, legacyCalls };
};

const refusedWith = async (promise: Promise<unknown>, code: string) =>
  expect(promise).rejects.toMatchObject({ code });

describe("parseAudiences", () => {
  it("defaults to this API's own audience", () => {
    expect(parseAudiences(undefined)).toEqual([DEFAULT_AUTH_AUDIENCE]);
    expect(parseAudiences(" , ")).toEqual([DEFAULT_AUTH_AUDIENCE]);
  });

  it("reads a comma-separated list", () => {
    expect(parseAudiences("https://a.dev, https://b.dev")).toEqual([
      "https://a.dev",
      "https://b.dev",
    ]);
  });
});

describe("parseAudienceMode", () => {
  it("is log unless enforce is set", () => {
    expect(parseAudienceMode(undefined)).toBe("log");
    expect(parseAudienceMode("nonsense")).toBe("log");
    expect(parseAudienceMode(" Enforce ")).toBe("enforce");
  });
});

describe("createUserTokenResolver on Gatekeeper", () => {
  it("accepts a JWT minted for this API", async () => {
    const { resolve, userinfoCalls } = setup();
    const token = await accessToken(DEFAULT_AUTH_AUDIENCE);

    await expect(resolve(token)).resolves.toMatchObject({ sub: "user-1" });
    expect(userinfoCalls).toEqual([token]);
  });

  it("accepts this API's audience with a trailing slash", async () => {
    const { resolve } = setup();
    const token = await accessToken(`${DEFAULT_AUTH_AUDIENCE}/`);

    await expect(resolve(token)).resolves.toMatchObject({ sub: "user-1" });
  });

  it("accepts an opaque token through userinfo", async () => {
    const { resolve, userinfoCalls } = setup();

    await expect(resolve("opaque-token")).resolves.toMatchObject({
      sub: "user-1",
    });
    expect(userinfoCalls).toEqual(["opaque-token"]);
  });

  it("refuses an opaque token userinfo rejects", async () => {
    const { resolve } = setup({ respond: () => ({ status: 401 }) });

    await refusedWith(
      resolve("revoked-token"),
      ACCESS_TOKEN_ERROR.userinfoRejected,
    );
  });

  it.each([
    ["another API", "https://api.keystone.omni.dev"],
    ["an MCP server", "https://mcp.runa.omni.dev/"],
  ])("refuses a JWT for %s without asking userinfo", async (_label, resource) => {
    const { resolve, userinfoCalls, legacyCalls } = setup();

    await refusedWith(
      resolve(await accessToken(resource)),
      ACCESS_TOKEN_ERROR.invalidAudience,
    );
    expect(userinfoCalls).toEqual([]);
    expect(legacyCalls).toEqual([]);
  });

  it("refuses a userinfo-only JWT without asking userinfo", async () => {
    const { resolve, userinfoCalls } = setup();
    const token = await sign({
      iss: GATEKEEPER_ISSUER,
      sub: "user-1",
      aud: USERINFO,
      azp: "dynamic-client",
      scope: "openid",
    });

    await refusedWith(resolve(token), ACCESS_TOKEN_ERROR.invalidAudience);
    expect(userinfoCalls).toEqual([]);
  });

  it.each<[AudienceMode, string]>([
    ["log", ACCESS_TOKEN_ERROR.notAccessToken],
    ["enforce", ACCESS_TOKEN_ERROR.invalidAudience],
  ])("refuses an ID token in %s mode", async (mode, code) => {
    const { resolve, userinfoCalls, legacyCalls } = setup({ mode });
    const token = await sign({
      iss: GATEKEEPER_ISSUER,
      sub: "user-1",
      aud: "e5ae6c967aa2049e1fd7f905a7786244",
      nonce: "n",
    });

    await refusedWith(resolve(token), code);
    expect(userinfoCalls).toEqual([]);
    expect(legacyCalls).toEqual([]);
  });

  it.each<AudienceMode>([
    "log",
    "enforce",
  ])("refuses a JWT with a bad signature in %s mode", async (mode) => {
    const { resolve, legacyCalls } = setup({ mode });
    const other = await generateKeyPair("RS256");
    const token = await new SignJWT({
      iss: GATEKEEPER_ISSUER,
      sub: "user-1",
      aud: "https://api.keystone.omni.dev",
      scope: "openid",
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setExpirationTime("10m")
      .sign(other.privateKey);

    await refusedWith(resolve(token), ACCESS_TOKEN_ERROR.invalidToken);
    expect(legacyCalls).toEqual([]);
  });

  it("log mode accepts a JWT for another audience and warns", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { resolve, legacyCalls } = setup({ mode: "log" });
    const token = await accessToken("https://api.keystone.omni.dev", {
      azp: "keystone-client",
    });

    try {
      await expect(resolve(token)).resolves.toMatchObject({ sub: "user-1" });
      expect(legacyCalls).toEqual([token]);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain("https://api.keystone.omni.dev");
      expect(line).toContain("keystone-client");
      expect(line).not.toContain(token);
    } finally {
      warn.mockRestore();
    }
  });

  it("enforce mode refuses a JWT for another audience", async () => {
    const { resolve, legacyCalls } = setup({ mode: "enforce" });

    await refusedWith(
      resolve(await accessToken("https://api.keystone.omni.dev")),
      ACCESS_TOKEN_ERROR.invalidAudience,
    );
    expect(legacyCalls).toEqual([]);
  });

  it("reports a userinfo outage as unavailable, not a refusal", async () => {
    const { resolve } = setup({ respond: () => ({ status: 503 }) });

    await refusedWith(
      resolve(await accessToken(DEFAULT_AUTH_AUDIENCE)),
      ACCESS_TOKEN_ERROR.userinfoUnavailable,
    );
  });

  it("serves a token's verified claims through a short userinfo outage", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let down = false;
    // claims go stale at once, so the second lookup asks userinfo again
    const { resolve, userinfoCalls } = setup({
      staleTime: 0,
      respond: () =>
        down ? "network-error" : { status: 200, body: { sub: "user-1" } },
    });
    const token = await accessToken(DEFAULT_AUTH_AUDIENCE);

    try {
      await resolve(token);
      down = true;

      await expect(resolve(token)).resolves.toMatchObject({ sub: "user-1" });
      expect(userinfoCalls).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("createUserTokenResolver on another OIDC provider", () => {
  it("keeps the pre-audience path, with no audience check", async () => {
    const { resolve, legacyCalls, userinfoCalls } = setup({
      authBaseUrl: "https://auth.self-hosted.example",
    });
    const token = await accessToken("https://api.keystone.omni.dev");

    await expect(resolve(token)).resolves.toMatchObject({ sub: "user-1" });
    expect(legacyCalls).toEqual([token]);
    expect(userinfoCalls).toEqual([]);
  });
});

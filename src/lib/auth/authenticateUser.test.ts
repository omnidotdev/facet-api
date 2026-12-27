import {
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import {
  OMNI_CLAIMS_NAMESPACE,
  resolveAccessTokenMode,
} from "@omnidotdev/providers";
import {
  AUDIENCE,
  FACET_APP_CLIENT,
  accessJwt,
  idToken,
  opaqueToken,
  rs256Jwt,
  userinfoClaims,
  userinfoState,
  verifierFor,
} from "test/util/accessTokens";

import {
  AI_TRAINING_CLAIM,
  IdentityUnavailableError,
  authenticateUser,
  createAuthenticateUser,
  readBearerToken,
  resolveAiTrainingConsent,
  resolvePersonalWorkspace,
} from "./authenticateUser";

import type { UserInfoClaims } from "@omnidotdev/providers";

/**
 * Only the credential-guard paths are exercised here. They short-circuit before
 * any network call, so they run without live Gatekeeper infra. The happy path
 * (a real token resolved against the Gatekeeper JWKS/userinfo) requires live
 * infra and is covered at the route level with an injected fake authenticate
 */
const requestWith = (headers: Record<string, string> = {}): Request =>
  new Request("http://test/generate", { method: "POST", headers });

describe("authenticateUser credential guards", () => {
  test("returns null when no Authorization header is present", async () => {
    expect(await authenticateUser(requestWith())).toBeNull();
  });

  test("returns null for a non-bearer scheme", async () => {
    expect(
      await authenticateUser(requestWith({ authorization: "Basic abc123" })),
    ).toBeNull();
  });

  test("returns null for a bearer scheme with an empty token", async () => {
    expect(
      await authenticateUser(requestWith({ authorization: "Bearer   " })),
    ).toBeNull();
  });
});

/** Userinfo claims carrying the given organizations claim */
const userinfo = (organizations?: unknown): UserInfoClaims =>
  ({
    sub: "user-1",
    ...(organizations !== undefined
      ? { [OMNI_CLAIMS_NAMESPACE]: organizations }
      : {}),
  }) as UserInfoClaims;

const PERSONAL = {
  id: "0b6f3c1e-8f0a-4d7e-9a51-2c4d6e8f0a1b",
  name: "Ada",
  slug: "ada",
  type: "personal",
  roles: ["owner"],
  teams: [],
};

const TEAM = {
  id: "9d2e4f6a-1b3c-4d5e-8f7a-0b1c2d3e4f5a",
  name: "Acme",
  slug: "acme",
  type: "team",
  roles: ["member"],
  teams: [],
};

describe("resolvePersonalWorkspace", () => {
  test("reads the namespaced organizations claim key", () => {
    expect(OMNI_CLAIMS_NAMESPACE).toBe(
      "https://manifold.omni.dev/@omni/claims/organizations",
    );
  });

  test("picks the personal organization, not a team one", () => {
    expect(resolvePersonalWorkspace(userinfo([TEAM, PERSONAL]))).toEqual({
      id: PERSONAL.id,
      slug: PERSONAL.slug,
    });
  });

  test("null when the claim is absent (token without the organization scope)", () => {
    expect(resolvePersonalWorkspace(userinfo())).toBeNull();
  });

  test("null when the user only has team organizations", () => {
    expect(resolvePersonalWorkspace(userinfo([TEAM]))).toBeNull();
  });

  test("null for a slim (id-only) personal entry, never a partial workspace", () => {
    expect(
      resolvePersonalWorkspace(userinfo([{ id: PERSONAL.id }])),
    ).toBeNull();
    expect(
      resolvePersonalWorkspace(
        userinfo([{ id: PERSONAL.id, type: "personal" }]),
      ),
    ).toBeNull();
  });

  test("ignores malformed entries and a non-array claim", () => {
    expect(resolvePersonalWorkspace(userinfo("nope"))).toBeNull();
    expect(
      resolvePersonalWorkspace(userinfo([null, 7, { ...PERSONAL, id: "" }])),
    ).toBeNull();
  });
});

describe("access token policy on the managed AI routes", () => {
  const bearer = (token: string) =>
    requestWith({ authorization: `Bearer ${token}` });

  afterEach(() => {
    userinfoState.down = false;
    setSystemTime();
  });

  /** Mute the routes' failure log, which a refused token writes */
  const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      return await run();
    } finally {
      error.mockRestore();
    }
  };

  test("the mode is log when AUTH_AUDIENCE_MODE is unset", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(resolveAccessTokenMode(undefined)).toBe("log");
    } finally {
      warn.mockRestore();
    }
  });

  test("accepts a JWT minted for this API in both modes", async () => {
    const token = await accessJwt(AUDIENCE);

    for (const mode of ["log", "enforce"] as const) {
      const { verifier, warnings } = verifierFor(mode);
      const user = await createAuthenticateUser(verifier)(bearer(token));

      expect(user?.userId).toBe("user-1");
      expect(warnings).toEqual([]);
    }
  });

  for (const [kind, audience] of [
    ["another API", "https://api.keystone.omni.dev"],
    ["an MCP client", "https://mcp.runa.omni.dev"],
  ] as const) {
    test(`logs a JWT minted for ${kind} in log mode and refuses it in enforce mode`, async () => {
      const token = await accessJwt(audience, "other-client");

      const log = verifierFor("log");
      expect(
        (await createAuthenticateUser(log.verifier)(bearer(token)))?.userId,
      ).toBe("user-1");
      expect(log.warnings).toHaveLength(1);
      expect(log.warnings[0]).toContain("INVALID_TOKEN_AUDIENCE");
      expect(log.warnings[0]).toContain(audience);

      const enforce = verifierFor("enforce");
      expect(
        await quietly(() =>
          createAuthenticateUser(enforce.verifier)(bearer(token)),
        ),
      ).toBeNull();
    });
  }

  test("accepts an opaque token from facet-app in enforce mode", async () => {
    const token = opaqueToken("opaque-facet-app", FACET_APP_CLIENT);
    const { verifier, warnings } = verifierFor("enforce");

    expect(
      (await createAuthenticateUser(verifier)(bearer(token)))?.userId,
    ).toBe("user-1");
    expect(warnings).toEqual([]);
  });

  test("logs an opaque token from another client in log mode and refuses it in enforce mode", async () => {
    const token = opaqueToken("opaque-other-client", "keystone-client");

    const log = verifierFor("log");
    expect(
      (await createAuthenticateUser(log.verifier)(bearer(token)))?.userId,
    ).toBe("user-1");
    expect(log.warnings).toHaveLength(1);
    expect(log.warnings[0]).toContain("INVALID_TOKEN_CLIENT");
    expect(log.warnings[0]).toContain("keystone-client");

    const enforce = verifierFor("enforce");
    expect(
      await quietly(() =>
        createAuthenticateUser(enforce.verifier)(bearer(token)),
      ),
    ).toBeNull();
  });

  test("refuses an ID token", async () => {
    const { verifier } = verifierFor("enforce");

    expect(
      await quietly(async () =>
        createAuthenticateUser(verifier)(bearer(await idToken())),
      ),
    ).toBeNull();
  });

  test("logs an opaque token whose userinfo names no client in log mode and refuses it in enforce mode", async () => {
    const token = opaqueToken("opaque-no-azp", null);

    const log = verifierFor("log");
    expect(
      (await createAuthenticateUser(log.verifier)(bearer(token)))?.userId,
    ).toBe("user-1");
    expect(log.warnings).toHaveLength(1);
    expect(log.warnings[0]).toContain("INVALID_TOKEN_CLIENT");

    const enforce = verifierFor("enforce");
    expect(
      await quietly(() =>
        createAuthenticateUser(enforce.verifier)(bearer(token)),
      ),
    ).toBeNull();
  });

  test("a userinfo outage keeps a recently verified token and is unavailable to an unknown one", async () => {
    const token = opaqueToken("opaque-outage", FACET_APP_CLIENT);
    const unknown = opaqueToken("opaque-unknown-outage", FACET_APP_CLIENT);
    const authenticate = createAuthenticateUser(
      verifierFor("enforce").verifier,
    );
    const start = Date.now();

    expect((await authenticate(bearer(token)))?.userId).toBe("user-1");

    // userinfo goes down past the 30 second cache: the token's last verified
    // claims carry it through, while one never verified
    // cannot be checked, which is no answer about the caller
    userinfoState.down = true;
    setSystemTime(new Date(start + 31_000));

    expect((await authenticate(bearer(token)))?.userId).toBe("user-1");
    await expect(
      quietly(() => authenticate(bearer(unknown))),
    ).rejects.toBeInstanceOf(IdentityUnavailableError);
  });
  test("refuses a JWT signed with anything but EdDSA, Gatekeeper's algorithm", async () => {
    const token = await rs256Jwt(AUDIENCE);

    for (const mode of ["log", "enforce"] as const) {
      const authenticate = createAuthenticateUser(verifierFor(mode).verifier);
      expect(await quietly(() => authenticate(bearer(token)))).toBeNull();
    }
  });

  test("enforce mode with no client ids refuses opaque tokens and says so at boot", async () => {
    const token = opaqueToken("opaque-no-client-ids", FACET_APP_CLIENT);
    const { verifier, errors } = verifierFor("enforce", undefined, null);
    const authenticate = createAuthenticateUser(verifier);

    expect(errors.some((message) => message.includes("AUTH_CLIENT_IDS"))).toBe(
      true,
    );
    expect(await quietly(() => authenticate(bearer(token)))).toBeNull();
    // A JWT minted for this API is still accepted
    expect(
      (await authenticate(bearer(await accessJwt(AUDIENCE))))?.userId,
    ).toBe("user-1");
  });

  test("log mode with no client ids accepts an opaque token with a warning", async () => {
    const token = opaqueToken("opaque-log-no-client-ids", FACET_APP_CLIENT);
    const { verifier, warnings } = verifierFor("log", undefined, null);

    expect(
      (await createAuthenticateUser(verifier)(bearer(token)))?.userId,
    ).toBe("user-1");
    expect(
      warnings.some((message) => message.includes("AUTH_CLIENT_IDS")),
    ).toBe(true);
  });

  test("carries the account AI-training claim from the verified userinfo", async () => {
    const { verifier } = verifierFor("enforce");

    const optedIn = opaqueToken("opaque-ai-opted-in", FACET_APP_CLIENT);
    userinfoClaims.set(optedIn, {
      sub: "user-1",
      azp: FACET_APP_CLIENT,
      [AI_TRAINING_CLAIM]: true,
    } as UserInfoClaims);
    expect(
      (await createAuthenticateUser(verifier)(bearer(optedIn)))
        ?.aiTrainingConsent,
    ).toBe(true);

    const undecided = opaqueToken("opaque-ai-undecided", FACET_APP_CLIENT);
    expect(
      (await createAuthenticateUser(verifier)(bearer(undecided)))
        ?.aiTrainingConsent,
    ).toBe(false);
  });
});

describe("resolveAiTrainingConsent", () => {
  const withClaim = (value: unknown): UserInfoClaims =>
    ({ sub: "user-1", [AI_TRAINING_CLAIM]: value }) as UserInfoClaims;

  test("reads the namespaced account claim key", () => {
    expect(AI_TRAINING_CLAIM).toBe(
      "https://manifold.omni.dev/@omni/claims/ai_training",
    );
  });

  test("true only when the claim is exactly true", () => {
    expect(resolveAiTrainingConsent(withClaim(true))).toBe(true);
  });

  test("off when the claim is absent, false, or not a boolean", () => {
    expect(resolveAiTrainingConsent(userinfo())).toBe(false);
    expect(resolveAiTrainingConsent(withClaim(false))).toBe(false);
    expect(resolveAiTrainingConsent(withClaim("true"))).toBe(false);
    expect(resolveAiTrainingConsent(withClaim(1))).toBe(false);
  });
});

describe("readBearerToken", () => {
  test("returns the token of a bearer header, any scheme case", () => {
    expect(
      readBearerToken(requestWith({ authorization: "Bearer tok-1" })),
    ).toBe("tok-1");
    expect(
      readBearerToken(requestWith({ authorization: "bearer tok-2" })),
    ).toBe("tok-2");
  });

  test("null without a header, for another scheme, or an empty token", () => {
    expect(readBearerToken(requestWith())).toBeNull();
    expect(
      readBearerToken(requestWith({ authorization: "Basic abc123" })),
    ).toBeNull();
    expect(
      readBearerToken(requestWith({ authorization: "Bearer   " })),
    ).toBeNull();
  });
});

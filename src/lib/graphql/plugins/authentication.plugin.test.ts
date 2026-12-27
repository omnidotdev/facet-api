import { describe, expect, spyOn, test } from "bun:test";

import {
  AUDIENCE,
  FACET_APP_CLIENT,
  accessJwt,
  idToken,
  opaqueToken,
  verifierFor,
} from "test/util/accessTokens";

import { createResolveUser } from "./authentication.plugin";

import type { AccessTokenVerifier } from "@omnidotdev/providers";

/**
 * The GraphQL authentication plugin's token check. The user upsert is stubbed
 * (the suite has no database), recording which user would be stored
 */
const resolveWith = async (verifier: AccessTokenVerifier, token: string) => {
  const stored: string[] = [];
  const tx = {
    // the identity lock, then no deletion record
    execute: async () => ({ rows: [{ isolation: "read committed" }] }),
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    }),
    insert: () => ({
      values: (row: { identityProviderId: string }) => ({
        onConflictDoUpdate: () => ({
          returning: async () => {
            stored.push(row.identityProviderId);
            return [
              { id: "row-1", identityProviderId: row.identityProviderId },
            ];
          },
        }),
      }),
    }),
  };
  const db = {
    // no user yet
    update: () => ({
      set: () => ({ where: () => ({ returning: async () => [] }) }),
    }),
    transaction: async (work: (t: typeof tx) => Promise<unknown>) => work(tx),
  };
  const request = new Request("http://test/graphql", {
    headers: { authorization: `Bearer ${token}` },
  });
  const error = spyOn(console, "error").mockImplementation(() => {});

  try {
    const resolveUser = createResolveUser(verifier);
    // the plugin reads only the request and the database from its context
    const user = await resolveUser({ request, db } as unknown as Parameters<
      typeof resolveUser
    >[0]);

    return { user, stored };
  } finally {
    error.mockRestore();
  }
};

describe("GraphQL authentication plugin access token policy", () => {
  test("resolves the user for a JWT minted for this API", async () => {
    const { verifier } = verifierFor("enforce");
    const { user, stored } = await resolveWith(
      verifier,
      await accessJwt(AUDIENCE),
    );

    expect(user?.identityProviderId).toBe("user-1");
    expect(stored).toEqual(["user-1"]);
  });

  test("logs a JWT minted for another API in log mode and refuses it in enforce mode", async () => {
    const token = await accessJwt("https://api.keystone.omni.dev", "other");

    const log = verifierFor("log");
    expect((await resolveWith(log.verifier, token)).user).not.toBeNull();
    expect(log.warnings[0]).toContain("INVALID_TOKEN_AUDIENCE");

    const enforce = verifierFor("enforce");
    const refused = await resolveWith(enforce.verifier, token);
    expect(refused.user).toBeNull();
    expect(refused.stored).toEqual([]);
  });

  test("refuses an opaque token from another client in enforce mode", async () => {
    const { verifier } = verifierFor("enforce");

    expect(
      (
        await resolveWith(
          verifier,
          opaqueToken("gql-facet-app", FACET_APP_CLIENT),
        )
      ).user,
    ).not.toBeNull();
    expect(
      (await resolveWith(verifier, opaqueToken("gql-other", "keystone-client")))
        .user,
    ).toBeNull();
  });

  test("refuses an ID token", async () => {
    const { verifier } = verifierFor("enforce");

    expect((await resolveWith(verifier, await idToken())).user).toBeNull();
  });
});

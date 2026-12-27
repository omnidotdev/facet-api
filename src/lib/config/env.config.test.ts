import { describe, expect, test } from "bun:test";

import { accessJwt, verifierFor } from "test/util/accessTokens";

import { AUTH_AUDIENCE, splitList } from "./env.config";

describe("AUTH_AUDIENCE parsing", () => {
  test("splits a comma-separated value, trimming entries and dropping blanks", () => {
    expect(splitList("a, b")).toEqual(["a", "b"]);
    expect(splitList(" a ,, b ,")).toEqual(["a", "b"]);
    expect(splitList(undefined)).toEqual([]);
  });

  test("defaults to this API's own audience", () => {
    expect(AUTH_AUDIENCE).toEqual(["https://api.facet.omni.dev"]);
  });

  test("accepts a JWT for the second of several configured audiences", async () => {
    const audiences = splitList(
      "https://api.other.omni.dev, https://api.facet.omni.dev",
    );
    const { verifier, warnings } = verifierFor("enforce", audiences);

    const { claims } = await verifier.verify(
      await accessJwt("https://api.facet.omni.dev"),
    );

    expect(claims.sub).toBe("user-1");
    expect(warnings).toEqual([]);
  });
});

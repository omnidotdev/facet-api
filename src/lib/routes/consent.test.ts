import { describe, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { createConsentRoute } from "./consent";

type Deps = Parameters<typeof createConsentRoute>[0];
type Authenticate = Deps["authenticate"];
type SetConsent = NonNullable<Deps["setConsent"]>;

/** A ledger stub that records each write with the token it carried */
const makeLedger = () => {
  const calls: { token: string; granted: boolean }[] = [];
  const setConsent: SetConsent = async (token, granted) => {
    calls.push({ token, granted });
  };
  return { setConsent, calls };
};

interface Overrides {
  authenticate?: Authenticate;
  /** `null` leaves the ledger unconfigured */
  setConsent?: SetConsent | null;
}

const BEARER = { authorization: "Bearer tok-123" };

const makeApp = (overrides: Overrides = {}) => {
  const app = new Elysia().use(
    createConsentRoute({
      authenticate:
        overrides.authenticate ?? (async () => ({ userId: "user-1" })),
      setConsent:
        overrides.setConsent === null
          ? undefined
          : (overrides.setConsent ?? makeLedger().setConsent),
    }),
  );
  return (body: unknown, headers: Record<string, string> = BEARER) =>
    app.handle(
      new Request("http://test/consent", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
};

describe("POST /consent", () => {
  test("records a grant in the ledger with the caller's token", async () => {
    const { setConsent, calls } = makeLedger();
    const res = await makeApp({ setConsent })({ consent: true });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ consent: true });
    expect(calls).toEqual([{ token: "tok-123", granted: true }]);
  });

  test("records a withdrawal", async () => {
    const { setConsent, calls } = makeLedger();
    const res = await makeApp({ setConsent })({ consent: false });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ consent: false });
    expect(calls).toEqual([{ token: "tok-123", granted: false }]);
  });

  test("rejects a non-boolean consent value without writing", async () => {
    const { setConsent, calls } = makeLedger();
    const res = await makeApp({ setConsent })({ consent: "yes" });

    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("rejects an unauthenticated request, writing nothing", async () => {
    const { setConsent, calls } = makeLedger();
    const res = await makeApp({
      authenticate: async () => null,
      setConsent,
    })({ consent: true });

    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test("a failing authenticate is a 401, never a 500", async () => {
    const res = await makeApp({
      authenticate: async () => {
        throw new Error("idp down");
      },
    })({ consent: true });

    expect(res.status).toBe(401);
  });

  test("a ledger failure is a 500 with a generic message, so the toggle reverts", async () => {
    const res = await makeApp({
      setConsent: async () => {
        throw new Error("ledger down");
      },
    })({ consent: true });

    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Could not update the setting. Please try again.");
    expect(body.error).not.toContain("ledger");
  });

  test("an unconfigured ledger is a 503 with a generic message", async () => {
    const res = await makeApp({ setConsent: null })({ consent: true });

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe(
      "This setting is temporarily unavailable. Please try again later.",
    );
  });
});

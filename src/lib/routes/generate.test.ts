import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createSpendBreaker } from "@omnidotdev/providers";
import {
  SynapseProvisionError,
  SynapseRequestError,
} from "@omnidotdev/providers/ai";
import { Elysia } from "elysia";

import { createRateLimiter } from "lib/cost/rateLimit";
import { createFacetProvisioner } from "lib/synapse/provisioner";
import { createGenerateRoute } from "./generate";

import type { SpendBreaker } from "@omnidotdev/providers";
import type { WorkspaceFunding } from "lib/billing/facetBilling";
import type { RateLimiter } from "lib/cost/rateLimit";
import type { ManagedKeyProvisioner } from "lib/synapse/provisioner";

const CODE = "const part = cube(10);\nreturn part;";
const FENCED = `Here you go:\n\`\`\`ts\n${CODE}\n\`\`\``;

type Caller = Parameters<typeof createGenerateRoute>[0]["callSynapse"];
type Authenticate = Parameters<typeof createGenerateRoute>[0]["authenticate"];

type Events = NonNullable<Parameters<typeof createGenerateRoute>[0]["events"]>;

interface Overrides {
  caller?: Caller;
  breaker?: SpendBreaker;
  rateLimiter?: RateLimiter;
  authenticate?: Authenticate;
  events?: Events;
  /** null removes the provisioner (provisioning not configured) */
  provisioner?: ManagedKeyProvisioner | null;
  tier?: string;
  /** The workspace's funding, or an error the funding lookup throws */
  funding?: WorkspaceFunding | Error;
}

/** A free-tier workspace that has bought credits (the default managed user) */
const FUNDED: WorkspaceFunding = {
  billingAccountId: "acct-1",
  paidCreditsUsd: 10,
  isPayingCustomer: true,
  cardVerified: false,
};

/** A free-tier workspace that never paid but whose owner verified a card */
const CARD_VERIFIED: WorkspaceFunding = {
  billingAccountId: "acct-1",
  paidCreditsUsd: 0,
  isPayingCustomer: false,
  cardVerified: true,
};

/** A free-tier workspace that never paid (only free grants, if any) */
const NOT_FUNDED: WorkspaceFunding = {
  billingAccountId: "acct-1",
  paidCreditsUsd: 0,
  isPayingCustomer: false,
  cardVerified: false,
};

/** A breaker spy that counts every touch, never tripped */
const makeBreakerSpy = () => {
  const touched = { isTripped: 0, record: 0 };
  const breaker: SpendBreaker = {
    async isTripped() {
      touched.isTripped += 1;
      return false;
    },
    async record() {
      touched.record += 1;
    },
    async spentTodayCents() {
      return 0;
    },
  };
  return { breaker, touched };
};

/** Build an events stub that records every emitted event. */
const makeEvents = () => {
  const emitted: {
    type: string;
    data: Record<string, unknown>;
    subject?: string;
    correlationId?: string;
  }[] = [];
  const events: Events = {
    async emit(event) {
      emitted.push(event);
      return undefined;
    },
  };
  return { events, emitted };
};

/** A provisioner fake that records each resolveKey call and returns a scoped key */
const makeProvisioner = () => {
  const calls: unknown[][] = [];
  const provisioner: ManagedKeyProvisioner = {
    async resolveKey(...args) {
      calls.push(args);
      return `sk-scoped-${args[0]}`;
    },
  };
  return { provisioner, calls };
};

/**
 * Build an authenticate stub that records how many times it ran. A signed-in
 * identity defaults to a personal workspace `ws-<userId>`; pass
 * `personalWorkspace: null` for a user without one. The account's AI-training
 * switch is off unless `aiTrainingConsent: true`
 */
const makeAuthenticator = (
  identity: {
    userId: string;
    personalWorkspace?: { id: string; slug: string } | null;
    aiTrainingConsent?: boolean;
  } | null,
) => {
  const calls: { count: number } = { count: 0 };
  const authenticate: Authenticate = async () => {
    calls.count += 1;
    return (
      identity && {
        userId: identity.userId,
        personalWorkspace:
          identity.personalWorkspace === undefined
            ? { id: `ws-${identity.userId}`, slug: identity.userId }
            : identity.personalWorkspace,
        aiTrainingConsent: identity.aiTrainingConsent === true,
      }
    );
  };
  return { authenticate, calls };
};

const makeCaller = (
  text: string,
  costCents = 1.4,
  outputTokens = 50,
): { caller: Caller; calls: { apiKey?: string; maxTokens?: number }[] } => {
  const calls: { apiKey?: string; maxTokens?: number }[] = [];
  const caller = (async (input: { apiKey?: string; maxTokens?: number }) => {
    calls.push({ apiKey: input.apiKey, maxTokens: input.maxTokens });
    return {
      text,
      usage: { inputTokens: 100, outputTokens, costCents },
      stopReason: "end_turn",
      chargeIds: [],
    };
  }) as Caller;
  return { caller, calls };
};

/** A caller that fails the way the gateway does, with its HTTP status */
const refusingCaller = (status: number) => {
  const calls: { apiKey?: string }[] = [];
  const caller = (async (input: { apiKey?: string }) => {
    calls.push({ apiKey: input.apiKey });
    throw new SynapseRequestError(
      `synapse request failed: status ${status}`,
      status,
    );
  }) as Caller;
  return { caller, calls };
};

const makeApp = (overrides: Overrides = {}) => {
  const caller = overrides.caller ?? makeCaller(FENCED).caller;
  const tierCalls: string[] = [];
  const fundingCalls: string[] = [];
  const app = new Elysia().use(
    createGenerateRoute({
      callSynapse: caller,
      breaker: overrides.breaker ?? createSpendBreaker(500),
      rateLimiter:
        overrides.rateLimiter ??
        createRateLimiter({ windowMs: 60_000, max: 100 }),
      // default to a valid identity so managed-path tests proceed
      authenticate:
        overrides.authenticate ??
        makeAuthenticator({ userId: "user-1" }).authenticate,
      events: overrides.events,
      provisioner:
        overrides.provisioner === null
          ? undefined
          : (overrides.provisioner ?? makeProvisioner().provisioner),
      resolveTier: async (workspaceId) => {
        tierCalls.push(workspaceId);
        return overrides.tier ?? "free";
      },
      resolveFunding: async (workspaceId) => {
        fundingCalls.push(workspaceId);
        const funding = overrides.funding ?? FUNDED;
        if (funding instanceof Error) throw funding;
        return funding;
      },
    }),
  );

  const request = (body: unknown, headers: Record<string, string> = {}) =>
    app.handle(
      new Request("http://test/generate", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
  return Object.assign(request, { tierCalls, fundingCalls });
};

const ENV_KEYS = [
  "SYNAPSE_API_URL",
  "SYNAPSE_GATEWAY_SECRET",
  "MAX_PROMPT_CHARS",
  "MAX_CODE_CHARS",
  "MAX_OUTPUT_TOKENS",
  "MAX_REPAIR_ATTEMPTS",
  "FACET_MANAGED_ALLOWLIST",
] as const;
let snapshot: Record<string, string | undefined> = {};

beforeEach(() => {
  snapshot = {};
  // Snapshot, then clear every toggled key so the file is hermetic: a value
  // left set by an earlier test file (the suite runs them in one process) must
  // not bleed in, or e.g. a leaked FACET_MANAGED_ALLOWLIST gates the happy path
  for (const k of ENV_KEYS) {
    snapshot[k] = process.env[k];
    delete process.env[k];
  }
  // managed path enabled by default (product-scoped provisioning configured)
  process.env.SYNAPSE_API_URL = "https://api.synapse.test";
  process.env.SYNAPSE_GATEWAY_SECRET = "gw-secret";
  process.env.MAX_PROMPT_CHARS = "2000";
  process.env.MAX_REPAIR_ATTEMPTS = "2";
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (snapshot[k] === undefined) delete process.env[k];
    else process.env[k] = snapshot[k];
  }
});

describe("POST /generate", () => {
  test("happy path extracts the fenced code and reports no local credit math", async () => {
    const request = makeApp();
    const res = await request({ prompt: "a 10mm cube" });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.code).toBe(CODE);
    // billing is the gateway's: the response carries no locally computed credits
    expect(json.usage).toBeUndefined();
    expect(JSON.stringify(json)).not.toContain("credits");
  });

  describe("product-scoped managed key", () => {
    test("provisions the user's key billed to their personal workspace and calls the gateway with it", async () => {
      const { provisioner, calls: provisionCalls } = makeProvisioner();
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({ caller, provisioner });

      const res = await request({ prompt: "a 10mm cube" });

      expect(res.status).toBe(200);
      expect(provisionCalls).toEqual([
        [
          "user-1",
          undefined,
          { entityType: "organization", entityId: "ws-user-1" },
        ],
      ]);
      expect(calls[0]!.apiKey).toBe("sk-scoped-user-1");
    });

    test("the provisioning request is scoped to the facet app and the personal workspace", async () => {
      const userId = "6f1c2a8e-4b7d-4e2a-9c1f-0a1b2c3d4e5f";
      const workspaceId = "0b6f3c1e-8f0a-4d7e-9a51-2c4d6e8f0a1b";
      const bodies: Record<string, unknown>[] = [];
      const provisioner = createFacetProvisioner({
        apiUrl: "https://api.synapse.test",
        gatewaySecret: "gw-secret",
        fetchImpl: (async (_url: string, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ apiKey: "sk-facet-user" }));
        }) as unknown as typeof fetch,
      });
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({
        caller,
        provisioner,
        authenticate: makeAuthenticator({
          userId,
          personalWorkspace: { id: workspaceId, slug: "ada" },
        }).authenticate,
      });

      const res = await request({ prompt: "a 10mm cube" });

      expect(res.status).toBe(200);
      expect(bodies).toEqual([
        {
          identityProviderId: userId,
          source: "Facet",
          appId: "facet",
          billingEntity: { entityType: "organization", entityId: workspaceId },
        },
      ]);
      expect(calls[0]!.apiKey).toBe("sk-facet-user");
    });

    test("a provisioning failure is a 503 with no gateway call (never a shared key)", async () => {
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({
        caller,
        provisioner: {
          resolveKey: async () => {
            throw new Error("synapse-api down");
          },
        },
      });

      const res = await request({ prompt: "a 10mm cube" });

      expect(res.status).toBe(503);
      expect(calls).toHaveLength(0);
    });

    test("managed generation is a 503 when provisioning is not configured", async () => {
      delete process.env.SYNAPSE_GATEWAY_SECRET;
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({ caller });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(503);
      expect(calls).toHaveLength(0);
    });

    test("a token without a personal workspace is a re-auth 401, never billing the user entity", async () => {
      const { provisioner, calls: provisionCalls } = makeProvisioner();
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({
        caller,
        provisioner,
        authenticate: makeAuthenticator({
          userId: "user-1",
          personalWorkspace: null,
        }).authenticate,
      });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe(
        "Sign in again to keep using AI generation.",
      );
      expect(provisionCalls).toHaveLength(0);
      expect(request.tierCalls).toHaveLength(0);
      expect(calls).toHaveLength(0);
    });

    test("a provisioning 403 (plan denies API access) is a plan-related 403 with no call", async () => {
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({
        caller,
        provisioner: {
          resolveKey: async () => {
            throw new SynapseProvisionError(
              "provision-managed-key failed: 403",
              403,
            );
          },
        },
      });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toMatch(/plan/i);
      expect(text).not.toContain("provision");
      expect(calls).toHaveLength(0);
    });

    test("managed generation is a 503 when no provisioner is wired", async () => {
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({ caller, provisioner: null });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(503);
      expect(calls).toHaveLength(0);
    });
  });

  describe("gateway refusals", () => {
    test("a gateway 402 (empty balance) surfaces as the out-of-credits 402", async () => {
      const { caller, calls } = refusingCaller(402);
      const breaker = createSpendBreaker(500);
      const request = makeApp({ caller, breaker });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(402);
      const json = await res.json();
      expect(json.error).toMatch(/out of AI credits/i);
      // a stable code lets the client tell an empty balance from a non-payer
      expect(json.code).toBe("out_of_credits");
      expect(calls).toHaveLength(1);
      // nothing was spent, so nothing is recorded
      expect(await breaker.spentTodayCents()).toBe(0);
    });

    test("a gateway 429 (monthly usage meter) surfaces as a usage-limit 429", async () => {
      const breaker = createSpendBreaker(500);
      const request = makeApp({ caller: refusingCaller(429).caller, breaker });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(429);
      const text = await res.text();
      expect(text).toMatch(/usage limit/i);
      expect(text).not.toContain("synapse");
      expect(await breaker.spentTodayCents()).toBe(0);
    });

    test("a gateway 403 (entitlement denied) surfaces as a plan-related 403", async () => {
      const request = makeApp({ caller: refusingCaller(403).caller });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toMatch(/plan/i);
      expect(text).not.toContain("synapse");
    });

    test("a gateway 503 surfaces as temporarily unavailable", async () => {
      const request = makeApp({ caller: refusingCaller(503).caller });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(503);
      const json = await res.json();
      expect(json.error).toMatch(/temporarily unavailable/i);
    });

    test("any other gateway failure is a generic 502 that never leaks detail", async () => {
      const caller = (async () => {
        throw new Error("synapse request failed: status 500 provider xyz");
      }) as Caller;
      const request = makeApp({ caller });
      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).not.toContain("provider xyz");
      expect(text).not.toContain("synapse");
    });
  });

  describe("managed allowlist (limited preview)", () => {
    test("refuses a signed-in user who is not on the allowlist", async () => {
      process.env.FACET_MANAGED_ALLOWLIST = "owner-123, owner-456";
      const { caller, calls } = makeCaller(FENCED);
      const { provisioner, calls: provisionCalls } = makeProvisioner();
      const request = makeApp({
        caller,
        provisioner,
        authenticate: makeAuthenticator({ userId: "random-user" }).authenticate,
      });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(403);
      expect(calls).toHaveLength(0);
      expect(provisionCalls).toHaveLength(0);
    });

    test("allows a user who is on the allowlist", async () => {
      process.env.FACET_MANAGED_ALLOWLIST = "owner-123, random-user";
      const request = makeApp({
        authenticate: makeAuthenticator({ userId: "random-user" }).authenticate,
      });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(200);
    });

    test("does not restrict anyone when the allowlist is unset", async () => {
      const request = makeApp({
        authenticate: makeAuthenticator({ userId: "anyone" }).authenticate,
      });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(200);
    });
  });

  describe("managed AI is for paying customers only", () => {
    test("a paid tier is eligible without a funding lookup", async () => {
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({ caller, tier: "pro", funding: NOT_FUNDED });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(request.fundingCalls).toHaveLength(0);
    });

    test("a free workspace that bought credits is eligible", async () => {
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({ caller, funding: FUNDED });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(request.fundingCalls).toEqual(["ws-user-1"]);
    });

    test("a free, never-paid workspace is refused with 402 payment_required before the breaker, provisioning, or any call", async () => {
      const { caller, calls } = makeCaller(FENCED);
      const { provisioner, calls: provisionCalls } = makeProvisioner();
      const { breaker, touched } = makeBreakerSpy();
      const request = makeApp({
        caller,
        provisioner,
        breaker,
        funding: NOT_FUNDED,
      });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(402);
      expect(await res.json()).toEqual({
        error:
          "AI generation uses Omni credits. Buy credits or upgrade to Pro to start, or use your own key.",
        code: "payment_required",
      });
      expect(provisionCalls).toHaveLength(0);
      expect(calls).toHaveLength(0);
      expect(touched).toEqual({ isTripped: 0, record: 0 });
    });

    test("a funding lookup failure fails closed (402, nothing provisioned or called)", async () => {
      const { caller, calls } = makeCaller(FENCED);
      const { provisioner, calls: provisionCalls } = makeProvisioner();
      const request = makeApp({
        caller,
        provisioner,
        funding: new Error("aether down"),
      });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(402);
      expect((await res.json()).code).toBe("payment_required");
      expect(provisionCalls).toHaveLength(0);
      expect(calls).toHaveLength(0);
    });

    test("the tier and funding are resolved for the personal workspace, not the user", async () => {
      const request = makeApp({
        authenticate: makeAuthenticator({ userId: "user-42" }).authenticate,
      });

      await request({ prompt: "a cube" });

      expect(request.tierCalls).toEqual(["ws-user-42"]);
      expect(request.fundingCalls).toEqual(["ws-user-42"]);
    });
  });

  describe("free-tier daily breaker (belt-and-braces, never blocks a payer)", () => {
    test("a free-tier paying customer is served even when the breaker is tripped", async () => {
      const breaker = createSpendBreaker(100);
      await breaker.record(100);
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({ caller, breaker, funding: FUNDED });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
    });

    test("a paid tier is served even when the breaker is tripped", async () => {
      const breaker = createSpendBreaker(100);
      await breaker.record(100);
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({ caller, breaker, tier: "pro" });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
    });

    test("a paying customer's spend is never recorded against the breaker", async () => {
      const { breaker, touched } = makeBreakerSpy();
      const request = makeApp({
        caller: makeCaller(FENCED, 5).caller,
        breaker,
        funding: FUNDED,
      });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(200);
      expect(touched).toEqual({ isTripped: 0, record: 0 });
    });
  });

  describe("card-verified free allowance", () => {
    test("a free workspace with a verified card is served", async () => {
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({ caller, funding: CARD_VERIFIED });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
    });

    test("its spend counts toward the free-tier breaker", async () => {
      const { breaker, touched } = makeBreakerSpy();
      const request = makeApp({
        caller: makeCaller(FENCED, 5).caller,
        breaker,
        funding: CARD_VERIFIED,
      });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(200);
      expect(touched.isTripped).toBe(1);
      expect(touched.record).toBe(1);
    });

    test("a tripped breaker refuses it before any call", async () => {
      const breaker = createSpendBreaker(100);
      await breaker.record(100);
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({ caller, breaker, funding: CARD_VERIFIED });

      const res = await request({ prompt: "a cube" });

      expect(res.status).toBe(503);
      expect(calls).toHaveLength(0);
    });
  });

  describe("BYOK (unchanged: the caller's own key, no managed gating)", () => {
    test("forwards the caller's key and skips auth, tier, funding, breaker and provisioning", async () => {
      delete process.env.SYNAPSE_GATEWAY_SECRET; // managed path disabled
      process.env.FACET_MANAGED_ALLOWLIST = "owner-123";
      const breaker = createSpendBreaker(100);
      await breaker.record(100); // tripped
      const { authenticate, calls: authCalls } = makeAuthenticator(null);
      const { provisioner, calls: provisionCalls } = makeProvisioner();
      const { caller, calls } = makeCaller(FENCED);
      const request = makeApp({ caller, breaker, authenticate, provisioner });

      const res = await request({ prompt: "a cube", byokKey: "byok-xyz" });

      expect(res.status).toBe(200);
      expect(calls.map((c) => c.apiKey)).toEqual(["byok-xyz"]);
      expect(authCalls.count).toBe(0);
      expect(provisionCalls).toHaveLength(0);
      expect(request.tierCalls).toHaveLength(0);
      // a free, never-paid user can still use their own key
      expect(request.fundingCalls).toHaveLength(0);
      // BYOK spend is not recorded against our breaker
      expect(await breaker.spentTodayCents()).toBe(100);
    });

    test("a BYOK upstream failure stays a generic 502", async () => {
      const request = makeApp({ caller: refusingCaller(402).caller });

      const res = await request({ prompt: "a cube", byokKey: "byok-xyz" });

      expect(res.status).toBe(502);
    });
  });

  test("emits facet.generation.completed with usage metadata (no prompt/code, no credits)", async () => {
    const { events, emitted } = makeEvents();
    const request = makeApp({ events });
    const res = await request({ prompt: "a 10mm cube" });

    expect(res.status).toBe(200);
    // the emit is fire-and-forget, so let the microtask settle
    await Promise.resolve();
    expect(emitted).toHaveLength(1);
    const event = emitted[0]!;
    expect(event.type).toBe("facet.generation.completed");
    expect(event.subject).toBe("user-1");
    expect(event.data).toMatchObject({
      byok: false,
      userId: "user-1",
      inputTokens: 100,
      outputTokens: 50,
      repaired: false,
    });
    expect(event.data.credits).toBeUndefined();
    // never leak the prompt or the generated code into telemetry
    const serialized = JSON.stringify(event.data);
    expect(serialized).not.toContain("10mm cube");
    expect(serialized).not.toContain(CODE);
  });

  test("returns a generation id and emits it as the event correlation id", async () => {
    const { events, emitted } = makeEvents();
    const request = makeApp({ events });
    const res = await request({ prompt: "a 10mm cube" });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(typeof json.generationId).toBe("string");
    expect(json.generationId.length).toBeGreaterThan(0);

    await Promise.resolve();
    expect(emitted[0]!.correlationId).toBe(json.generationId);
  });

  test("reuses a client-supplied generation id so a refine stays one chain", async () => {
    const { events, emitted } = makeEvents();
    const request = makeApp({ events });
    const res = await request({
      prompt: "scorpio symbol",
      generationId: "gen-abc-123",
      refine: {
        code: "return cube(10);",
        suggestion: "add a curved tail",
      },
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.generationId).toBe("gen-abc-123");

    await Promise.resolve();
    expect(emitted[0]!.correlationId).toBe("gen-abc-123");
    // a refine pass is marked as such for the funnel
    expect(emitted[0]!.data.refined).toBe(true);
  });

  test("a failed generation emits no event", async () => {
    const { events, emitted } = makeEvents();
    const request = makeApp({
      events,
      caller: makeCaller("no code here").caller,
    });
    const res = await request({ prompt: "a 10mm cube" });

    expect(res.status).toBe(422);
    await Promise.resolve();
    expect(emitted).toHaveLength(0);
  });

  test("rejects an empty prompt with a user-safe 400", async () => {
    const { caller, calls } = makeCaller(FENCED);
    const request = makeApp({ caller });
    const res = await request({ prompt: "   " });

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(typeof json.error).toBe("string");
    expect(calls).toHaveLength(0);
  });

  test("rejects an oversize prompt with a user-safe 400 and never calls Synapse", async () => {
    process.env.MAX_PROMPT_CHARS = "10";
    const { caller, calls } = makeCaller(FENCED);
    const request = makeApp({ caller });
    const res = await request({ prompt: "x".repeat(50) });

    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("managed path with no identity returns a generic 401 and never calls Synapse", async () => {
    const { authenticate, calls: authCalls } = makeAuthenticator(null);
    const { caller, calls } = makeCaller(FENCED);
    const request = makeApp({ caller, authenticate });
    const res = await request({ prompt: "a cube" });

    expect(res.status).toBe(401);
    const json = await res.json();
    expect(typeof json.error).toBe("string");
    expect(authCalls.count).toBe(1);
    expect(calls).toHaveLength(0);
  });

  test("returns 422 when the model emits no fenced code block", async () => {
    const { caller } = makeCaller("Sorry, I cannot do that.");
    const request = makeApp({ caller });
    const res = await request({ prompt: "a cube" });

    expect(res.status).toBe(422);
    const json = await res.json();
    expect(typeof json.error).toBe("string");
  });

  test("reports a truncated generation when the output hits the token ceiling", async () => {
    process.env.MAX_OUTPUT_TOKENS = "4096";
    const { caller } = makeCaller("```ts\nconst a = cube(", 1.4, 4096);
    const request = makeApp({ caller });
    const res = await request({ prompt: "a very detailed gearbox" });

    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.code).toBe("truncated");
    expect(typeof json.error).toBe("string");
  });

  test("asks the model for the configured output ceiling", async () => {
    process.env.MAX_OUTPUT_TOKENS = "4096";
    const { caller, calls } = makeCaller(FENCED);
    const request = makeApp({ caller });
    await request({ prompt: "a cube" });

    expect(calls[0]?.maxTokens).toBe(4096);
  });

  test("returns 429 when the per-IP rate limit is exceeded", async () => {
    const rateLimiter = createRateLimiter({ windowMs: 60_000, max: 1 });
    const request = makeApp({ rateLimiter });
    const headers = { "x-forwarded-for": "9.9.9.9" };

    expect((await request({ prompt: "a cube" }, headers)).status).toBe(200);
    expect((await request({ prompt: "a cube" }, headers)).status).toBe(429);
    // A client-written entry left of the ingress's gets no fresh bucket
    expect(
      (
        await request(
          { prompt: "a cube" },
          { "x-forwarded-for": "1.2.3.4, 9.9.9.9" },
        )
      ).status,
    ).toBe(429);
  });

  test("never echoes the managed key in the response", async () => {
    const request = makeApp();
    const res = await request({ prompt: "a cube" });
    const text = await res.text();
    expect(text).not.toContain("sk-scoped");
  });

  test("forwards repair context and enforces the repair-attempt ceiling", async () => {
    process.env.MAX_REPAIR_ATTEMPTS = "1";
    const { caller, calls } = makeCaller(FENCED);
    const request = makeApp({ caller });

    // attempt within the ceiling is allowed
    const ok = await request({
      prompt: "a cube",
      previous: { code: "bad", error: "boom" },
      attempt: 1,
    });
    expect(ok.status).toBe(200);
    expect(calls).toHaveLength(1);

    // attempt beyond the ceiling is refused without calling Synapse
    const refused = await request({
      prompt: "a cube",
      previous: { code: "bad", error: "boom" },
      attempt: 2,
    });
    expect(refused.status).toBe(429);
    expect(calls).toHaveLength(1);
  });

  test("forwards refine context: prior code + the critic's suggestion, not an error", async () => {
    // Capture the messages the route builds, to prove the refine turn carries
    // the critique and is framed as a visual mismatch, never a thrown error
    const seen: { messages: { role: string; content: string }[] }[] = [];
    const caller = (async (input: {
      apiKey?: string;
      messages: { role: string; content: string }[];
    }) => {
      seen.push({ messages: input.messages });
      return {
        text: FENCED,
        usage: { inputTokens: 100, outputTokens: 50, costCents: 1.4 },
        stopReason: "end_turn",
        chargeIds: [],
      };
    }) as Caller;
    const request = makeApp({ caller });

    const res = await request({
      prompt: "scorpio symbol",
      refine: {
        code: "return cube(10);",
        suggestion: "Add a curved tail with an arrow stinger at the end.",
      },
    });

    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    const text = seen[0]!.messages.map((m) => m.content).join("\n");
    expect(text).toContain("cube(10)");
    expect(text).toContain("curved tail");
    expect(text).not.toMatch(/threw|error/i);
  });

  describe("edits", () => {
    // Capture the messages the route builds for each call
    const recording = () => {
      const seen: { role: string; content: string }[][] = [];
      const caller = (async (input: {
        apiKey?: string;
        messages: { role: string; content: string }[];
      }) => {
        seen.push(input.messages);
        return {
          text: FENCED,
          usage: { inputTokens: 100, outputTokens: 50, costCents: 1.4 },
          stopReason: "end_turn",
          chargeIds: [],
        };
      }) as Caller;
      return { seen, caller };
    };

    test("opens on the user's model and the change they asked for", async () => {
      const { seen, caller } = recording();
      const request = makeApp({ caller });

      const res = await request({
        prompt: "make the ring thicker",
        edit: { code: "const ring = cylinder(20, 5);\nreturn ring;" },
      });

      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      const messages = seen[0]!;
      expect(messages[0]!.role).toBe("user");
      expect(messages[0]!.content).toContain("cylinder(20, 5)");
      expect(messages[0]!.content).toContain("make the ring thicker");
    });

    test("carries the slider values into the edit, and refuses malformed ones", async () => {
      const { seen, caller } = recording();
      const request = makeApp({ caller });

      const ok = await request({
        prompt: "make the ring thicker",
        edit: { code: "return cube(10);", params: { "sun teeth": 17 } },
      });
      expect(ok.status).toBe(200);
      expect(seen[0]![0]!.content).toContain('"sun teeth" = 17');

      for (const params of [
        "sun teeth=17",
        [17],
        { "sun teeth": { nested: true } },
        { "sun teeth": Number.POSITIVE_INFINITY },
        Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, i])),
      ]) {
        const res = await request({
          prompt: "make the ring thicker",
          edit: { code: "return cube(10);", params },
        });
        expect(res.status).toBe(400);
      }
      expect(seen).toHaveLength(1);
    });

    test("a repair of an edit keeps the edit's model and request", async () => {
      const { seen, caller } = recording();
      const request = makeApp({ caller });

      const res = await request({
        prompt: "make the ring thicker",
        edit: { code: "const ring = cylinder(20, 5);\nreturn ring;" },
        previous: { code: "return rnig;", error: "ReferenceError: rnig" },
        attempt: 1,
      });

      expect(res.status).toBe(200);
      const text = seen[0]!.map((m) => m.content).join("\n");
      expect(text).toContain("cylinder(20, 5)");
      expect(text).toContain("make the ring thicker");
      expect(text).toContain("ReferenceError: rnig");
    });

    test("missing, empty, or oversized edit code is 400 without calling Synapse", async () => {
      process.env.MAX_CODE_CHARS = "50";
      const { seen, caller } = recording();
      const request = makeApp({ caller });

      for (const edit of [{}, { code: "  " }, { code: "x".repeat(51) }]) {
        const res = await request({ prompt: "make it taller", edit });
        expect(res.status).toBe(400);
      }
      expect(seen).toHaveLength(0);
    });

    test("is marked as an edit in telemetry", async () => {
      const { events, emitted } = makeEvents();
      const request = makeApp({ events });

      const res = await request({
        prompt: "make it taller",
        edit: { code: "return cube(10);" },
      });

      expect(res.status).toBe(200);
      await Promise.resolve();
      expect(emitted[0]!.data).toMatchObject({ edited: true, refined: false });
    });
  });

  describe("the user's token for the gateway", () => {
    /** A caller recording the user token each call carried */
    const tokenCaller = () => {
      const tokens: (string | undefined)[] = [];
      const caller = (async (input: { userToken?: string }) => {
        tokens.push(input.userToken);
        return {
          text: FENCED,
          usage: { inputTokens: 100, outputTokens: 50, costCents: 1 },
          stopReason: "end_turn",
          chargeIds: [],
        };
      }) as Caller;
      return { caller, tokens };
    };

    /** A signed-in user who turned on Help improve Omni's AI */
    const optedIn = makeAuthenticator({
      userId: "user-1",
      aiTrainingConsent: true,
    }).authenticate;

    test("a managed generation forwards the caller's bearer token", async () => {
      const { caller, tokens } = tokenCaller();
      const request = makeApp({ caller, authenticate: optedIn });

      const res = await request(
        { prompt: "a 10mm cube" },
        { authorization: "Bearer user-tok" },
      );

      expect(res.status).toBe(200);
      expect(tokens).toEqual(["user-tok"]);
    });

    test("forwards no token when the account has not opted in", async () => {
      const { caller, tokens } = tokenCaller();
      const request = makeApp({ caller });

      const res = await request(
        { prompt: "a 10mm cube" },
        { authorization: "Bearer user-tok" },
      );

      expect(res.status).toBe(200);
      expect(tokens).toEqual([undefined]);
    });

    test("an edit forwards no token, so it is never kept for training", async () => {
      const { caller, tokens } = tokenCaller();
      const request = makeApp({ caller, authenticate: optedIn });

      const res = await request(
        { prompt: "make it taller", edit: { code: "return cube(10);" } },
        { authorization: "Bearer user-tok" },
      );

      expect(res.status).toBe(200);
      expect(tokens).toEqual([undefined]);
    });

    test("a repair of an edit forwards no token either", async () => {
      const { caller, tokens } = tokenCaller();
      const request = makeApp({ caller, authenticate: optedIn });

      const res = await request(
        {
          prompt: "make it taller",
          edit: { code: "return cube(10);" },
          previous: { code: "broken()", error: "boom" },
          attempt: 1,
        },
        { authorization: "Bearer user-tok" },
      );

      expect(res.status).toBe(200);
      expect(tokens).toEqual([undefined]);
    });

    test("a repair or refine forwards the token", async () => {
      const { caller, tokens } = tokenCaller();
      const request = makeApp({ caller, authenticate: optedIn });

      await request(
        {
          prompt: "a 10mm cube",
          previous: { code: "broken()", error: "boom" },
          attempt: 1,
        },
        { authorization: "Bearer user-tok" },
      );
      await request(
        {
          prompt: "a 10mm cube",
          refine: { code: "return cube(9);", suggestion: "make it 10mm" },
        },
        { authorization: "Bearer user-tok" },
      );

      expect(tokens).toEqual(["user-tok", "user-tok"]);
    });

    test("a BYOK generation forwards no token", async () => {
      const { caller, tokens } = tokenCaller();
      const request = makeApp({ caller, authenticate: optedIn });

      const res = await request(
        { prompt: "a 10mm cube", byokKey: "sk-byok" },
        { authorization: "Bearer user-tok" },
      );

      expect(res.status).toBe(200);
      expect(tokens).toEqual([undefined]);
    });
  });
});

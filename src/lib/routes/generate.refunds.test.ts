import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createSpendBreaker } from "@omnidotdev/providers";
import { SynapseRequestError } from "@omnidotdev/providers/ai";
import { Elysia } from "elysia";

import { codeHash } from "lib/billing/generationChargeStore";
import { createRateLimiter } from "lib/cost/rateLimit";
import { createGenerateRoute } from "./generate";

import type {
  GenerationChargeStore,
  ReturnedAnswer,
} from "lib/billing/generationChargeStore";
import type {
  ChargeRefundReason,
  ChargedCall,
  GenerationRefunds,
} from "lib/billing/generationRefunds";

/**
 * An unusable answer (blank, no code, broken code, a no-op, cut off, refused)
 * is asked for once more and never handed to the app as a result, and the
 * managed calls the user cannot use are refunded
 */

type Deps = Parameters<typeof createGenerateRoute>[0];
type Caller = Deps["callSynapse"];

const CODE = "const part = cube(10);\nreturn part;";
const fenced = (code: string) => `\`\`\`ts\n${code}\n\`\`\``;

interface Answer {
  text: string;
  stopReason?: string;
  outputTokens?: number;
}

/** A caller that gives each answer in turn, charging each call `c<n>` */
const scriptedCaller = (answers: (Answer | Error)[]) => {
  const seen: { role: string; content: string }[][] = [];
  const caller = (async (input: {
    messages: { role: string; content: string }[];
  }) => {
    seen.push(input.messages);
    const next = answers[Math.min(seen.length, answers.length) - 1]!;
    if (next instanceof Error) throw next;
    return {
      text: next.text,
      usage: {
        inputTokens: 100,
        outputTokens: next.outputTokens ?? 50,
        costCents: 1.4,
      },
      stopReason: next.stopReason ?? "end_turn",
      chargeIds: [`c${seen.length}`],
    };
  }) as Caller;
  return { caller, seen };
};

/** A refunder that records every refund it is asked for */
const makeRefunds = (granted = true) => {
  const refunded: {
    workspaceId: string;
    calls: ChargedCall[];
    reason: ChargeRefundReason;
  }[] = [];
  const refunds: GenerationRefunds = {
    async refund(workspaceId, calls, reason) {
      refunded.push({ workspaceId, calls, reason });
      return granted;
    },
  };
  return { refunds, refunded };
};

/** An in-memory charge store with the real release semantics */
const makeCharges = () => {
  const rows: (ReturnedAnswer & { released: boolean })[] = [];
  const charges: GenerationChargeStore = {
    async record(answer) {
      if (answer.call.chargeIds.length > 0) {
        rows.push({ ...answer, released: false });
      }
    },
    async release(generationId, workspaceId, code) {
      const row = rows
        .filter(
          (r) =>
            r.generationId === generationId &&
            r.workspaceId === workspaceId &&
            codeHash(r.code) === codeHash(code) &&
            !r.released,
        )
        .at(-1);
      if (!row) return null;
      row.released = true;
      return row.call;
    },
    async purgeExpired() {
      return 0;
    },
  };
  return { charges, rows };
};

const makeApp = (
  caller: Caller,
  extra: Partial<Deps> = {},
): ((body: unknown, path?: string) => Promise<Response>) => {
  const app = new Elysia().use(
    createGenerateRoute({
      callSynapse: caller,
      breaker: createSpendBreaker(500),
      rateLimiter: createRateLimiter({ windowMs: 60_000, max: 100 }),
      authenticate: async () => ({
        userId: "user-1",
        personalWorkspace: { id: "ws-1", slug: "user-1" },
        aiTrainingConsent: false,
      }),
      provisioner: { resolveKey: async () => "sk-scoped" },
      resolveTier: async () => "pro",
      resolveFunding: async () => ({
        billingAccountId: "acct-1",
        paidCreditsUsd: 10,
        isPayingCustomer: true,
        cardVerified: false,
      }),
      ...extra,
    }),
  );
  return (body, path = "/generate") =>
    app.handle(
      new Request(`http://test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
};

const ENV_KEYS = [
  "SYNAPSE_API_URL",
  "SYNAPSE_GATEWAY_SECRET",
  "MAX_OUTPUT_TOKENS",
  "MAX_REPAIR_ATTEMPTS",
  "FACET_MANAGED_ALLOWLIST",
] as const;
let snapshot: Record<string, string | undefined> = {};

beforeEach(() => {
  snapshot = {};
  for (const k of ENV_KEYS) {
    snapshot[k] = process.env[k];
    delete process.env[k];
  }
  process.env.SYNAPSE_API_URL = "https://api.synapse.test";
  process.env.SYNAPSE_GATEWAY_SECRET = "gw-secret";
  process.env.MAX_OUTPUT_TOKENS = "4096";
  process.env.MAX_REPAIR_ATTEMPTS = "2";
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (snapshot[k] === undefined) delete process.env[k];
    else process.env[k] = snapshot[k];
  }
});

describe("POST /generate with an unusable answer", () => {
  test.each([
    ["a blank reply", ""],
    ["a stray mark", "x"],
    ["an error-only reply", "Error: something went wrong."],
    ["a blank code block", "```ts\n  \n```"],
    ["code that does not parse", fenced("const a = cube(10;\nreturn a;")],
    ["code that never returns a shape", fenced("const a = cube(10);")],
  ])("asks once more after %s, keeps the retry, and refunds the discarded call", async (_, text) => {
    const { caller, seen } = scriptedCaller([{ text }, { text: fenced(CODE) }]);
    const { refunds, refunded } = makeRefunds();
    const { charges, rows } = makeCharges();
    const res = await makeApp(caller, { refunds, charges })({
      prompt: "a cube",
    });

    expect(res.status).toBe(200);
    expect((await res.json()).code).toBe(CODE);
    expect(seen).toHaveLength(2);
    expect(refunded).toEqual([
      {
        workspaceId: "ws-1",
        calls: [{ chargeIds: ["c1"], realCents: 2 }],
        reason: "answer_retried",
      },
    ]);
    // the kept answer is charged and noted for a later refund
    expect(rows.map((r) => r.call.chargeIds)).toEqual([["c2"]]);
  });

  test("tells the model what was wrong on the retry", async () => {
    const { caller, seen } = scriptedCaller([
      { text: fenced("const a = cube(10;\nreturn a;") },
      { text: fenced(CODE) },
    ]);
    await makeApp(caller)({ prompt: "a cube" });

    const retry = seen[1]!;
    expect(retry.at(-2)).toEqual({
      role: "assistant",
      content: fenced("const a = cube(10;\nreturn a;"),
    });
    expect(retry.at(-1)?.content).toContain("could not be run");
  });

  test("a second unusable answer fails clearly and refunds both calls", async () => {
    const { caller, seen } = scriptedCaller([{ text: "x" }]);
    const { refunds, refunded } = makeRefunds();
    const { charges, rows } = makeCharges();
    const res = await makeApp(caller, { refunds, charges })({
      prompt: "a cube",
    });

    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.code).toBe("no_code");
    expect(json.error).toBe(
      "Could not generate valid code. Try rephrasing your request.",
    );
    expect(seen).toHaveLength(2);
    expect(refunded).toEqual([
      {
        workspaceId: "ws-1",
        calls: [
          { chargeIds: ["c1"], realCents: 2 },
          { chargeIds: ["c2"], realCents: 2 },
        ],
        reason: "generation_failed",
      },
    ]);
    expect(rows).toHaveLength(0);
  });

  test("an edit that returns the model unchanged is retried, then fails as unchanged", async () => {
    const { caller, seen } = scriptedCaller([{ text: fenced(CODE) }]);
    const { refunds, refunded } = makeRefunds();
    const res = await makeApp(caller, { refunds })({
      prompt: "make it taller",
      edit: { code: CODE },
    });

    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.code).toBe("unchanged");
    expect(json.error).not.toMatch(/model|token|synapse/i);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.at(-1)?.content).toContain("identical");
    expect(refunded[0]?.reason).toBe("generation_failed");
    expect(refunded[0]?.calls).toHaveLength(2);
  });

  test("a repair that returns the failing code unchanged is not a result", async () => {
    const broken = "return cub(10);";
    const { caller } = scriptedCaller([
      { text: fenced(broken) },
      { text: fenced(CODE) },
    ]);
    const res = await makeApp(caller)({
      prompt: "a cube",
      previous: { code: broken, error: "ReferenceError: cub" },
      attempt: 1,
    });

    expect(res.status).toBe(200);
    expect((await res.json()).code).toBe(CODE);
  });

  test("a cut-off answer is retried but keeps its charge", async () => {
    const { caller, seen } = scriptedCaller([
      { text: "```ts\nconst a = cube(", stopReason: "max_tokens" },
      { text: fenced(CODE) },
    ]);
    const { refunds, refunded } = makeRefunds();
    const res = await makeApp(caller, { refunds })({ prompt: "a gearbox" });

    expect(res.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.at(-1)?.content).toContain("cut off");
    expect(refunded).toHaveLength(0);
  });

  test("a generation cut off twice fails as truncated with its charges standing", async () => {
    const { caller } = scriptedCaller([
      { text: "```ts\nconst a = cube(", stopReason: "max_tokens" },
    ]);
    const { refunds, refunded } = makeRefunds();
    const res = await makeApp(caller, { refunds })({ prompt: "a gearbox" });

    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("truncated");
    expect(refunded).toHaveLength(0);
  });

  test("a refusal is not asked again and keeps its charge", async () => {
    const { caller, seen } = scriptedCaller([
      { text: "I can't help with that.", stopReason: "refusal" },
    ]);
    const { refunds, refunded } = makeRefunds();
    const res = await makeApp(caller, { refunds })({ prompt: "a cube" });

    expect(res.status).toBe(422);
    expect(seen).toHaveLength(1);
    expect(refunded).toHaveLength(0);
  });

  test("a gateway failure on the retry refunds the unusable first answer", async () => {
    const { caller } = scriptedCaller([
      { text: "x" },
      new SynapseRequestError("synapse request failed: status 503", 503),
    ]);
    const { refunds, refunded } = makeRefunds();
    const res = await makeApp(caller, { refunds })({ prompt: "a cube" });

    expect(res.status).toBe(503);
    expect(refunded).toEqual([
      {
        workspaceId: "ws-1",
        calls: [{ chargeIds: ["c1"], realCents: 2 }],
        reason: "generation_failed",
      },
    ]);
  });

  test("a withheld refund (budget spent) still fails clearly", async () => {
    const { caller } = scriptedCaller([{ text: "" }]);
    const { refunds, refunded } = makeRefunds(false);
    const res = await makeApp(caller, { refunds })({ prompt: "a cube" });

    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("no_code");
    expect(refunded).toHaveLength(1);
  });

  test("a BYOK generation is retried but never refunded (the caller's own key)", async () => {
    const { caller, seen } = scriptedCaller([{ text: "x" }]);
    const { refunds, refunded } = makeRefunds();
    const { charges, rows } = makeCharges();
    const res = await makeApp(caller, { refunds, charges })({
      prompt: "a cube",
      byokKey: "sk-own",
    });

    expect(res.status).toBe(422);
    expect(seen).toHaveLength(2);
    expect(refunded).toHaveLength(0);
    expect(rows).toHaveLength(0);
  });
});

describe("refunds for code the app could not run", () => {
  test("a repair refunds the answer it repairs, once", async () => {
    const broken = "return cub(10);";
    const { caller } = scriptedCaller([
      { text: fenced(broken) },
      { text: fenced(CODE) },
    ]);
    const { refunds, refunded } = makeRefunds();
    const { charges } = makeCharges();
    const request = makeApp(caller, { refunds, charges });

    const draft = await request({ prompt: "a cube", generationId: "gen-1" });
    expect((await draft.json()).code).toBe(broken);
    expect(refunded).toHaveLength(0);

    const repair = {
      prompt: "a cube",
      generationId: "gen-1",
      previous: { code: broken, error: "ReferenceError: cub" },
      attempt: 1,
    };
    expect((await request(repair)).status).toBe(200);
    expect(refunded).toEqual([
      {
        workspaceId: "ws-1",
        calls: [{ chargeIds: ["c1"], realCents: 2 }],
        reason: "answer_retried",
      },
    ]);

    // repairing the same code again refunds nothing more
    await request({ ...repair, attempt: 2 });
    expect(refunded).toHaveLength(1);
  });

  test("a repair of code this workspace was never given refunds nothing", async () => {
    const { caller } = scriptedCaller([{ text: fenced(CODE) }]);
    const { refunds, refunded } = makeRefunds();
    const { charges } = makeCharges();
    await makeApp(caller, { refunds, charges })({
      prompt: "a cube",
      generationId: "gen-1",
      previous: { code: "return made(up);", error: "boom" },
      attempt: 1,
    });
    expect(refunded).toHaveLength(0);
  });

  test("POST /generate/failed refunds the last answer that never ran, once", async () => {
    const { caller } = scriptedCaller([{ text: fenced(CODE) }]);
    const { refunds, refunded } = makeRefunds();
    const { charges } = makeCharges();
    const request = makeApp(caller, { refunds, charges });
    await request({ prompt: "a cube", generationId: "gen-1" });

    const report = { generationId: "gen-1", code: CODE };
    const res = await request(report, "/generate/failed");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(refunded).toEqual([
      {
        workspaceId: "ws-1",
        calls: [{ chargeIds: ["c1"], realCents: 2 }],
        reason: "generation_failed",
      },
    ]);

    // a second report, or one for another chain, refunds nothing
    await request(report, "/generate/failed");
    await request({ generationId: "gen-2", code: CODE }, "/generate/failed");
    expect(refunded).toHaveLength(1);
  });

  test("POST /generate/failed answers the same whether or not anything was refunded", async () => {
    const { caller } = scriptedCaller([{ text: fenced(CODE) }]);
    const res = await makeApp(caller, makeCharges())(
      { generationId: "unknown", code: CODE },
      "/generate/failed",
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test("POST /generate/failed needs a sign-in and a valid report", async () => {
    const { caller } = scriptedCaller([{ text: fenced(CODE) }]);
    const anonymous = makeApp(caller, { authenticate: async () => null });
    expect(
      (
        await anonymous(
          { generationId: "gen-1", code: CODE },
          "/generate/failed",
        )
      ).status,
    ).toBe(401);

    const request = makeApp(caller);
    for (const body of [{}, { generationId: "gen-1" }, { code: CODE }]) {
      expect((await request(body, "/generate/failed")).status).toBe(400);
    }
  });
});

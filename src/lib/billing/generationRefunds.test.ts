import { describe, expect, test } from "bun:test";

import { chargedCall, createGenerationRefunds } from "./generationRefunds";

import type { ChargeReversalResult } from "@omnidotdev/providers/billing";
import type { RefundBudget } from "./refundBudget";

const reversed: ChargeReversalResult = {
  status: "reversed",
  amount: 1,
  balance: 10,
  duplicate: false,
};

const setup = (
  options: {
    claim?: RefundBudget["claim"];
    reverse?: (chargeId: string) => ChargeReversalResult;
    noReverse?: boolean;
  } = {},
) => {
  const reversals: { entity: string; chargeId: string; reason?: string }[] = [];
  const claims: { workspaceId: string; cents: number; failedTurn: boolean }[] =
    [];
  const logs: string[] = [];
  const refunds = createGenerationRefunds({
    billing: options.noReverse
      ? {}
      : {
          async reverseCharge(entityType, entityId, chargeId, opts) {
            reversals.push({
              entity: `${entityType}:${entityId}`,
              chargeId,
              reason: opts?.reason,
            });
            return options.reverse?.(chargeId) ?? reversed;
          },
        },
    budget: (workspaceId) => ({
      async claim(cents, { failedTurn }, nowMs) {
        claims.push({ workspaceId, cents, failedTurn });
        return options.claim
          ? options.claim(cents, { failedTurn }, nowMs)
          : true;
      },
    }),
    logFailure: (reason) => logs.push(reason),
  });
  return { refunds, reversals, claims, logs };
};

describe("createGenerationRefunds", () => {
  test("reverses every charge on the workspace within the budget", async () => {
    const { refunds, reversals, claims } = setup();
    const ok = await refunds.refund(
      "ws-1",
      [
        { chargeIds: ["c1", "c2"], realCents: 3 },
        { chargeIds: ["c3"], realCents: 2 },
      ],
      "generation_failed",
    );

    expect(ok).toBe(true);
    expect(claims).toEqual([
      { workspaceId: "ws-1", cents: 5, failedTurn: true },
    ]);
    expect(reversals).toEqual([
      {
        entity: "organization:ws-1",
        chargeId: "c1",
        reason: "generation_failed",
      },
      {
        entity: "organization:ws-1",
        chargeId: "c2",
        reason: "generation_failed",
      },
      {
        entity: "organization:ws-1",
        chargeId: "c3",
        reason: "generation_failed",
      },
    ]);
  });

  test("a discarded attempt is not counted as a failed generation", async () => {
    const { refunds, claims } = setup();
    await refunds.refund(
      "ws-1",
      [{ chargeIds: ["c1"], realCents: 2 }],
      "answer_retried",
    );
    expect(claims[0]?.failedTurn).toBe(false);
  });

  test("nothing charged means nothing to refund and no budget spent", async () => {
    const { refunds, claims, reversals } = setup();
    const ok = await refunds.refund(
      "ws-1",
      [{ chargeIds: [], realCents: 2 }],
      "generation_failed",
    );
    expect(ok).toBe(false);
    expect(claims).toHaveLength(0);
    expect(reversals).toHaveLength(0);
  });

  test("a spent daily budget withholds the refund, and the charges stand", async () => {
    const { refunds, reversals, logs } = setup({ claim: async () => false });
    const ok = await refunds.refund(
      "ws-1",
      [{ chargeIds: ["c1"], realCents: 2 }],
      "generation_failed",
    );
    expect(ok).toBe(false);
    expect(reversals).toHaveLength(0);
    expect(logs.join("\n")).toContain("daily refund budget spent");
  });

  test("an unreachable budget withholds the refund rather than refunding blind", async () => {
    const { refunds, reversals, logs } = setup({
      claim: async () => {
        throw new Error("db down");
      },
    });
    expect(
      await refunds.refund(
        "ws-1",
        [{ chargeIds: ["c1"], realCents: 2 }],
        "generation_failed",
      ),
    ).toBe(false);
    expect(reversals).toHaveLength(0);
    expect(logs.join("\n")).toContain("refund budget unavailable");
  });

  test("an unavailable reversal is tried again, then logged, never thrown", async () => {
    const { refunds, reversals, logs } = setup({
      reverse: () => ({ status: "unavailable", error: "HTTP 503" }),
    });
    const ok = await refunds.refund(
      "ws-1",
      [{ chargeIds: ["c1"], realCents: 2 }],
      "generation_failed",
    );
    expect(ok).toBe(false);
    expect(reversals).toHaveLength(2);
    expect(logs.join("\n")).toContain("could not refund charges");
  });

  test("a charge Aether never settled has nothing to refund", async () => {
    const { refunds, reversals } = setup({
      reverse: () => ({ status: "not_found" }),
    });
    expect(
      await refunds.refund(
        "ws-1",
        [{ chargeIds: ["c1"], realCents: 2 }],
        "generation_failed",
      ),
    ).toBe(true);
    expect(reversals).toHaveLength(1);
  });

  test("billing that cannot reverse charges withholds the refund", async () => {
    const { refunds, claims } = setup({ noReverse: true });
    expect(
      await refunds.refund(
        "ws-1",
        [{ chargeIds: ["c1"], realCents: 2 }],
        "generation_failed",
      ),
    ).toBe(false);
    expect(claims).toHaveLength(0);
  });
});

describe("chargedCall", () => {
  test("reads a call's charges and rounds its real spend up to whole cents", () => {
    expect(
      chargedCall({ chargeIds: ["c1"], usage: { costCents: 1.2 } }),
    ).toEqual({ chargeIds: ["c1"], realCents: 2 });
    expect(chargedCall({ usage: { costCents: 0 } })).toEqual({
      chargeIds: [],
      realCents: 0,
    });
  });
});

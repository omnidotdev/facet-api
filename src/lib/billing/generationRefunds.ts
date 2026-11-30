import { workspaceBillingEntity } from "lib/billing/facetBilling";
import { wholeCents } from "lib/billing/refundBudget";

import type { BillingProvider } from "@omnidotdev/providers";
import type { RefundBudget } from "lib/billing/refundBudget";

/**
 * Why a generation's charges are refunded: the generation failed with no
 * usable answer, or an answer was discarded for another attempt
 */
export type ChargeRefundReason = "generation_failed" | "answer_retried";

/** One completed managed model call: its gateway charges and its real spend */
export interface ChargedCall {
  chargeIds: string[];
  /** Real model spend, in whole US cents (rounded up) */
  realCents: number;
}

/** A completed call's charges, read off a Synapse result */
export const chargedCall = (result: {
  chargeIds?: string[];
  usage: { costCents: number };
}): ChargedCall => ({
  chargeIds: result.chargeIds ?? [],
  realCents: wholeCents(result.usage.costCents),
});

/** Refunds a managed generation's unused charges */
export interface GenerationRefunds {
  /**
   * Refund `calls` billed to `workspaceId`, within the workspace's daily
   * refund budget. Never throws: a refund that is withheld or fails is
   * logged, and the charge stands (it can be reversed later by its id).
   * Answers whether the charges were refunded
   */
  refund: (
    workspaceId: string,
    calls: ChargedCall[],
    reason: ChargeRefundReason,
  ) => Promise<boolean>;
}

/** Tries per charge: a reversal is idempotent on its id, so retrying is safe */
const ATTEMPTS = 2;

interface GenerationRefundsDeps {
  billing: Pick<BillingProvider, "reverseCharge">;
  /** The workspace's daily refund budget, on every tier (paid included) */
  budget: (workspaceId: string) => RefundBudget;
  /** Server-side log, never carrying secrets, prompts, or code */
  logFailure: (reason: string) => void;
}

const errorText = (err: unknown) =>
  err instanceof Error ? err.message : "unknown error";

/**
 * Build the refunder. Each charge is reversed in full through Aether, at most
 * once (the reversal is idempotent on the charge id). A refund costs real
 * model spend, so it must fit the workspace's daily budget first, and the
 * budget failing to answer withholds the refund rather than refunding blind.
 * A charge Aether does not know (never settled) has nothing to refund
 */
export const createGenerationRefunds = (
  deps: GenerationRefundsDeps,
): GenerationRefunds => ({
  async refund(workspaceId, calls, reason) {
    const charged = calls.filter((call) => call.chargeIds.length > 0);
    const chargeIds = charged.flatMap((call) => call.chargeIds);
    if (chargeIds.length === 0) return false;

    const reverse = deps.billing.reverseCharge?.bind(deps.billing);
    if (!reverse) {
      deps.logFailure(
        `refund withheld, charges stand: billing cannot reverse charges (${reason})`,
      );
      return false;
    }

    try {
      const claimed = await deps.budget(workspaceId).claim(
        charged.reduce((sum, call) => sum + call.realCents, 0),
        { failedTurn: reason === "generation_failed" },
      );
      if (!claimed) {
        deps.logFailure(
          `refund withheld, charges stand: daily refund budget spent (${reason}, ${chargeIds.join(", ")})`,
        );
        return false;
      }
    } catch (err) {
      deps.logFailure(
        `refund withheld, charges stand: refund budget unavailable (${reason}, ${chargeIds.join(", ")}): ${errorText(err)}`,
      );
      return false;
    }

    const { entityType, entityId } = workspaceBillingEntity(workspaceId);
    const unreversed: string[] = [];
    for (const chargeId of chargeIds) {
      let reversed = false;
      for (let attempt = 0; attempt < ATTEMPTS && !reversed; attempt++) {
        try {
          const result = await reverse(entityType, entityId, chargeId, {
            reason,
          });
          reversed = result.status !== "unavailable";
        } catch {
          reversed = false;
        }
      }
      if (!reversed) unreversed.push(chargeId);
    }

    if (unreversed.length > 0) {
      deps.logFailure(
        `could not refund charges (${reason}): ${unreversed.join(", ")}`,
      );
      return false;
    }
    return true;
  },
});

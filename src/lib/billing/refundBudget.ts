import { utcDayKey } from "@omnidotdev/providers";
import { and, lt, sql } from "drizzle-orm";

import { workspaceRefundUsageTable } from "lib/db/schema";

import type { dbPool } from "lib/db";

/**
 * Most failed generations one workspace is refunded per UTC day. Past this, a
 * failed generation's charges stand: the model provider bills the real spend
 * either way, so unlimited refunds would let a workspace (paid tiers included)
 * run model work nobody pays for by forcing failures. A backstop: answers the
 * request causes (a refusal, a cut-off) are never refunded at all
 */
export const MAX_REFUNDED_TURNS_PER_DAY = 10;

/**
 * Most real model spend (whole US cents, pre-margin, never credits) one
 * workspace is refunded per UTC day, across failed generations and discarded
 * attempts. Past this, charges stand
 */
export const MAX_REFUNDED_CENTS_PER_DAY = 500;

/** Whole US cents, rounded up, never negative or fractional */
export const wholeCents = (cents: number): number =>
  Number.isFinite(cents) && cents > 0 ? Math.ceil(cents) : 0;

/**
 * A workspace's daily refund budget: refunds are fair to customers for
 * answers they could not use, but capped, because every refund is real model
 * spend the provider still bills
 */
export interface RefundBudget {
  /**
   * Claim a refund of `realCents` of model spend, for a failed generation
   * (`failedTurn`) or a discarded attempt. Answers false, and records nothing,
   * once the day's budget is spent (the claim that crosses a limit is still
   * granted)
   */
  claim: (
    realCents: number,
    options: { failedTurn: boolean },
    nowMs?: number,
  ) => Promise<boolean>;
}

/** Database surface the refund budget needs, narrowed for injection */
type RefundDb = Pick<typeof dbPool, "insert">;

/**
 * Durable, Postgres-backed {@link RefundBudget} per workspace, so the limits
 * hold across replicas and restarts. A claim is one atomic upsert that only
 * increments while the day is under both limits, so concurrent generations
 * cannot overshoot them by more than the crossing claim
 */
export const createDbRefundBudget =
  (db: RefundDb) =>
  (workspaceId: string): RefundBudget => ({
    async claim(realCents, { failedTurn }, nowMs = Date.now()) {
      const cents = wholeCents(realCents);
      const turns = failedTurn ? 1 : 0;

      const claimed = await db
        .insert(workspaceRefundUsageTable)
        .values({
          workspaceId,
          day: utcDayKey(nowMs),
          refundedCents: cents,
          refundedTurns: turns,
        })
        .onConflictDoUpdate({
          target: [
            workspaceRefundUsageTable.workspaceId,
            workspaceRefundUsageTable.day,
          ],
          set: {
            refundedCents: sql`${workspaceRefundUsageTable.refundedCents} + ${cents}`,
            refundedTurns: sql`${workspaceRefundUsageTable.refundedTurns} + ${turns}`,
            updatedAt: sql`now()`,
          },
          setWhere: and(
            lt(
              workspaceRefundUsageTable.refundedCents,
              MAX_REFUNDED_CENTS_PER_DAY,
            ),
            lt(
              workspaceRefundUsageTable.refundedTurns,
              MAX_REFUNDED_TURNS_PER_DAY,
            ),
          ),
        })
        .returning({ id: workspaceRefundUsageTable.id });

      return claimed.length > 0;
    },
  });

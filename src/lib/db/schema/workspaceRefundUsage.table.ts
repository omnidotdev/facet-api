import { integer, pgTable, text, unique } from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferSelectModel } from "drizzle-orm";

/**
 * Per-workspace daily count of refunded generation charges, one row per
 * workspace per UTC day, on every tier (paid included).
 *
 * Backs the refund budget (`lib/billing/refundBudget`): a model call whose
 * answer could not be used is refunded so the user does not pay for it, but
 * the model provider still bills the real spend, so refunds are capped per
 * workspace per day. Real (pre-margin) model cents, never credits
 */
export const workspaceRefundUsageTable = pgTable(
  "workspace_refund_usage",
  {
    id: generateDefaultId(),
    /** Workspace (Omni organization id) the refunded charges were billed to */
    workspaceId: text().notNull(),
    /** UTC day key, "YYYY-MM-DD" */
    day: text().notNull(),
    /** Real model spend refunded on this day, in whole US cents (rounded up) */
    refundedCents: integer().notNull().default(0),
    /** Failed generations refunded on this day */
    refundedTurns: integer().notNull().default(0),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [unique().on(table.workspaceId, table.day)],
);

export type SelectWorkspaceRefundUsage = InferSelectModel<
  typeof workspaceRefundUsageTable
>;

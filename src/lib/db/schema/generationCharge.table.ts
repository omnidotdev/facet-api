import { index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferSelectModel } from "drizzle-orm";

/**
 * Generation charge: the gateway charges of one managed model answer that was
 * handed to the app, kept so the answer can be refunded once the app finds
 * its code does not run (the kernel runs code in the browser, out of the
 * server's sight). A repair of that code, or the app reporting that the last
 * attempt never ran, releases the row for a refund, at most once.
 *
 * Holds no prompt and no code, only a hash of the returned code to name the
 * answer, its charge ids, and its real spend. Rows are deleted two days after
 * they are written, past the refund window
 */
export const generationChargeTable = pgTable(
  "generation_charge",
  {
    id: generateDefaultId(),
    /** The generation chain the answer belongs to */
    generationId: text().notNull(),
    /** Workspace (Omni organization id) the charges were billed to */
    workspaceId: text().notNull(),
    /** SHA-256 of the returned code, trimmed */
    codeHash: text().notNull(),
    /** The gateway's charge ids for the call */
    chargeIds: text().array().notNull(),
    /** Real model spend of the call, in whole US cents (rounded up) */
    realCents: integer().notNull().default(0),
    /** When the row was taken for a refund (granted or withheld) */
    releasedAt: timestamp({ precision: 6, mode: "string", withTimezone: true }),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    index().on(table.generationId, table.workspaceId),
    index().on(table.createdAt),
  ],
);

export type SelectGenerationCharge = InferSelectModel<
  typeof generationChargeTable
>;

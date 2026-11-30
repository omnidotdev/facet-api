import { createHash } from "node:crypto";

import { and, desc, eq, gt, isNull, lte, sql } from "drizzle-orm";

import { generationChargeTable } from "lib/db/schema";

import type { ChargedCall } from "lib/billing/generationRefunds";
import type { dbPool } from "lib/db";

/** How long an answer can still be released for a refund after it was returned */
const RELEASE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** How long a row is kept, past the release window, before it is deleted */
const RETENTION_MS = 2 * RELEASE_WINDOW_MS;

/** Name an answer by its code, without keeping the code */
export const codeHash = (code: string): string =>
  createHash("sha256").update(code.trim()).digest("hex");

/** A managed answer handed to the app, and what it was charged */
export interface ReturnedAnswer {
  generationId: string;
  workspaceId: string;
  code: string;
  call: ChargedCall;
}

/**
 * The charges of managed answers the app has been given, so an answer whose
 * code then fails to run in the app's kernel can be refunded. Each answer is
 * released for a refund at most once
 */
export interface GenerationChargeStore {
  /** Note an answer the app was given; an answer with no charge is skipped */
  record: (answer: ReturnedAnswer) => Promise<void>;
  /**
   * Take the newest unreleased answer of a generation chain with this code,
   * for a refund, or null when there is none (never returned, already
   * released, or past the window)
   */
  release: (
    generationId: string,
    workspaceId: string,
    code: string,
    now?: Date,
  ) => Promise<ChargedCall | null>;
  /** Delete rows past retention */
  purgeExpired: (now?: Date) => Promise<number>;
}

type ChargeDb = Pick<typeof dbPool, "select" | "insert" | "update" | "delete">;

const iso = (date: Date) => date.toISOString();

export const createGenerationChargeStore = (
  db: ChargeDb,
): GenerationChargeStore => {
  const t = generationChargeTable;

  return {
    async record({ generationId, workspaceId, code, call }) {
      if (call.chargeIds.length === 0) return;
      await db.insert(t).values({
        generationId,
        workspaceId,
        codeHash: codeHash(code),
        chargeIds: call.chargeIds,
        realCents: call.realCents,
      });
    },

    async release(generationId, workspaceId, code, now = new Date()) {
      const next = db
        .select({ id: t.id })
        .from(t)
        .where(
          and(
            eq(t.generationId, generationId),
            eq(t.workspaceId, workspaceId),
            eq(t.codeHash, codeHash(code)),
            isNull(t.releasedAt),
            gt(t.createdAt, iso(new Date(now.getTime() - RELEASE_WINDOW_MS))),
          ),
        )
        .orderBy(desc(t.createdAt))
        .limit(1)
        .for("update", { skipLocked: true });
      // a scalar `= (subquery)` takes exactly one row, and the released check
      // keeps two concurrent releases from both taking it
      const [row] = await db
        .update(t)
        .set({ releasedAt: iso(now) })
        .where(and(sql`${t.id} = (${next})`, isNull(t.releasedAt)))
        .returning({ chargeIds: t.chargeIds, realCents: t.realCents });
      return row
        ? { chargeIds: row.chargeIds, realCents: row.realCents }
        : null;
    },

    async purgeExpired(now = new Date()) {
      const rows = await db
        .delete(t)
        .where(lte(t.createdAt, iso(new Date(now.getTime() - RETENTION_MS))))
        .returning({ id: t.id });
      return rows.length;
    },
  };
};

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { createTestDatabase } from "test/setup/createTestDatabase";
import {
  cleanupOrphanedContainers,
  startPostgresContainer,
  stopPostgresContainer,
} from "test/setup/startPostgresContainer";

import { createGenerationChargeStore } from "lib/billing/generationChargeStore";
import {
  MAX_REFUNDED_CENTS_PER_DAY,
  MAX_REFUNDED_TURNS_PER_DAY,
  createDbRefundBudget,
} from "lib/billing/refundBudget";
import {
  generationChargeTable,
  workspaceRefundUsageTable,
} from "lib/db/schema";

import type { TestDatabase } from "test/setup/createTestDatabase";

// The refund budget and the answer charges are money paths: the budget must
// hold across replicas (an atomic, limit-guarded upsert per workspace and UTC
// day), and an answer must be released for a refund at most once. Exercise
// the real queries against Postgres, like the spend breaker's test
const envDbUrl = process.env.TEST_DATABASE_URL;
const hasDocker =
  !envDbUrl && Bun.spawnSync({ cmd: ["docker", "info"] }).exitCode === 0;
const canRun = Boolean(envDbUrl) || hasDocker;

const at = (iso: string) => new Date(iso).getTime();

describe.skipIf(!canRun)("refunds (Postgres)", () => {
  let ctx: TestDatabase;
  let startedContainer = false;

  beforeAll(async () => {
    let uri = envDbUrl;
    if (!uri) {
      const container = await startPostgresContainer();
      startedContainer = true;
      uri = container.getConnectionUri();
    }
    ctx = await createTestDatabase(uri);
  }, 60_000);

  afterAll(async () => {
    await ctx?.cleanup();
    if (startedContainer) {
      await stopPostgresContainer();
      await cleanupOrphanedContainers();
    }
  });

  beforeEach(async () => {
    await ctx.db.delete(workspaceRefundUsageTable);
    await ctx.db.delete(generationChargeTable);
  });

  describe("createDbRefundBudget", () => {
    test("grants failed generations up to the daily count, then withholds", async () => {
      const budget = createDbRefundBudget(ctx.db)("ws-1");
      const now = at("2026-11-29T12:00:00Z");
      for (let i = 0; i < MAX_REFUNDED_TURNS_PER_DAY; i++) {
        expect(await budget.claim(1, { failedTurn: true }, now)).toBe(true);
      }
      expect(await budget.claim(1, { failedTurn: true }, now)).toBe(false);
      // another workspace, and the next UTC day, have their own budget
      expect(
        await createDbRefundBudget(ctx.db)("ws-2").claim(
          1,
          { failedTurn: true },
          now,
        ),
      ).toBe(true);
      expect(
        await budget.claim(1, { failedTurn: true }, at("2026-11-30T00:10:00Z")),
      ).toBe(true);
    });

    test("withholds once the day's refunded spend reaches the cap", async () => {
      const budget = createDbRefundBudget(ctx.db)("ws-1");
      const now = at("2026-11-29T12:00:00Z");
      // the claim that crosses the cap is still granted
      expect(
        await budget.claim(
          MAX_REFUNDED_CENTS_PER_DAY + 1,
          { failedTurn: false },
          now,
        ),
      ).toBe(true);
      expect(await budget.claim(1, { failedTurn: false }, now)).toBe(false);
    });

    test("concurrent claims cannot overshoot the daily count", async () => {
      const budget = createDbRefundBudget(ctx.db)("ws-1");
      const now = at("2026-11-29T12:00:00Z");
      const results = await Promise.all(
        Array.from({ length: 25 }, () =>
          budget.claim(1, { failedTurn: true }, now),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(MAX_REFUNDED_TURNS_PER_DAY);
    });
  });

  describe("createGenerationChargeStore", () => {
    const answer = {
      generationId: "gen-1",
      workspaceId: "ws-1",
      code: "return cube(10);",
      call: { chargeIds: ["c1", "c2"], realCents: 3 },
    };

    test("releases an answer by its chain, workspace, and code, at most once", async () => {
      const store = createGenerationChargeStore(ctx.db);
      await store.record(answer);

      expect(await store.release("gen-1", "ws-2", answer.code)).toBeNull();
      expect(await store.release("gen-2", "ws-1", answer.code)).toBeNull();
      expect(
        await store.release("gen-1", "ws-1", "return cube(11);"),
      ).toBeNull();

      const [first, second] = await Promise.all([
        store.release("gen-1", "ws-1", `  ${answer.code}\n`),
        store.release("gen-1", "ws-1", answer.code),
      ]);
      expect([first, second].filter(Boolean)).toEqual([
        { chargeIds: ["c1", "c2"], realCents: 3 },
      ]);
    });

    test("an answer with no charge is not kept", async () => {
      const store = createGenerationChargeStore(ctx.db);
      await store.record({ ...answer, call: { chargeIds: [], realCents: 0 } });
      expect(await ctx.db.select().from(generationChargeTable)).toHaveLength(0);
    });

    test("an answer past the refund window is not released, and is purged later", async () => {
      const store = createGenerationChargeStore(ctx.db);
      await store.record(answer);
      const later = new Date(Date.now() + 25 * 3_600_000);
      expect(
        await store.release("gen-1", "ws-1", answer.code, later),
      ).toBeNull();

      expect(await store.purgeExpired(new Date())).toBe(0);
      expect(
        await store.purgeExpired(new Date(Date.now() + 49 * 3_600_000)),
      ).toBe(1);
    });
  });
});

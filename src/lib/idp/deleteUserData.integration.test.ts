import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";
import { createTestDatabase } from "test/setup/createTestDatabase";
import {
  cleanupOrphanedContainers,
  startPostgresContainer,
  stopPostgresContainer,
} from "test/setup/startPostgresContainer";

import { generationJobTable, postTable, userTable } from "lib/db/schema";
import { deleteUserData } from "lib/idp/webhooks";
import { createGenerationJobStore } from "lib/jobs/generationJobStore";

import type { TestDatabase } from "test/setup/createTestDatabase";

// The deletion is real SQL (the post cascade, the subject-keyed jobs with no
// foreign key), which only a real Postgres verifies. Same harness as the job
// store test: TEST_DATABASE_URL when CI provides one, else a throwaway Docker
// container, else skipped
const envDbUrl = process.env.TEST_DATABASE_URL;
const hasDocker =
  !envDbUrl && Bun.spawnSync({ cmd: ["docker", "info"] }).exitCode === 0;
const canRun = Boolean(envDbUrl) || hasDocker;

const DELETED = "6b1f4a52-8a4e-4f0c-9d4e-3f2a1b0c9d8e";
const OTHER = "0d6c2f7e-1b3a-4c5d-8e9f-a0b1c2d3e4f5";

describe.skipIf(!canRun)("deleteUserData (Postgres)", () => {
  let ctx: TestDatabase;
  let startedContainer = false;

  const seed = async (identityProviderId: string) => {
    const [user] = await ctx.db
      .insert(userTable)
      .values({ identityProviderId })
      .returning();
    if (!user) throw new Error("user not inserted");

    await ctx.db
      .insert(postTable)
      .values({ title: "a bracket", authorId: user.id });

    const enqueued = await createGenerationJobStore(ctx.db).enqueue(
      {
        userId: identityProviderId,
        workspaceId: `ws-${identityProviderId}`,
        isPayingCustomer: true,
        request: {
          prompt: "a 10mm cube",
          kind: "draft",
          attempt: 0,
          generationId: crypto.randomUUID(),
        },
      },
      3,
    );
    if (!enqueued.ok) throw new Error("job not enqueued");
  };

  const countFor = async (identityProviderId: string) => {
    const users = await ctx.db
      .select()
      .from(userTable)
      .where(eq(userTable.identityProviderId, identityProviderId));
    const posts = users[0]
      ? await ctx.db
          .select()
          .from(postTable)
          .where(eq(postTable.authorId, users[0].id))
      : [];
    const jobs = await ctx.db
      .select()
      .from(generationJobTable)
      .where(eq(generationJobTable.userId, identityProviderId));

    return { users: users.length, posts: posts.length, jobs: jobs.length };
  };

  beforeAll(async () => {
    let uri = envDbUrl;
    if (!uri) {
      const container = await startPostgresContainer();
      startedContainer = true;
      uri = container.getConnectionUri();
    }
    ctx = await createTestDatabase(uri);
    // a cold container start can outlast the default hook timeout
  }, 60_000);

  afterAll(async () => {
    await ctx?.cleanup();
    if (startedContainer) {
      await stopPostgresContainer();
      await cleanupOrphanedContainers();
    }
  });

  beforeEach(async () => {
    await ctx.db.delete(generationJobTable);
    await ctx.db.delete(postTable);
    await ctx.db.delete(userTable);
  });

  test("deletes the account's user row, posts and generation jobs", async () => {
    await seed(DELETED);

    expect(await deleteUserData(ctx.db, DELETED)).toEqual({
      users: 1,
      generationJobs: 1,
    });
    expect(await countFor(DELETED)).toEqual({ users: 0, posts: 0, jobs: 0 });
    // no orphaned post survives the cascade
    expect(await ctx.db.select().from(postTable)).toHaveLength(0);
  });

  test("leaves every other account's data alone", async () => {
    await seed(DELETED);
    await seed(OTHER);

    await deleteUserData(ctx.db, DELETED);

    expect(await countFor(OTHER)).toEqual({ users: 1, posts: 1, jobs: 1 });
  });

  test("changes nothing when the event is redelivered", async () => {
    await seed(DELETED);
    await seed(OTHER);

    await deleteUserData(ctx.db, DELETED);
    expect(await deleteUserData(ctx.db, DELETED)).toEqual({
      users: 0,
      generationJobs: 0,
    });
    expect(await countFor(OTHER)).toEqual({ users: 1, posts: 1, jobs: 1 });
  });

  test("deletes the jobs of an account Facet never stored a user row for", async () => {
    await seed(OTHER);
    await createGenerationJobStore(ctx.db).enqueue(
      {
        userId: DELETED,
        workspaceId: `ws-${DELETED}`,
        isPayingCustomer: false,
        request: {
          prompt: "a hook",
          kind: "draft",
          attempt: 0,
          generationId: crypto.randomUUID(),
        },
      },
      3,
    );

    expect(await deleteUserData(ctx.db, DELETED)).toEqual({
      users: 0,
      generationJobs: 1,
    });
    expect(await countFor(OTHER)).toEqual({ users: 1, posts: 1, jobs: 1 });
  });
});

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";

import { cors } from "@elysiajs/cors";
import {
  deletedIdentityContractMismatches,
  deletedIdentityHash,
  isDeletedIdentity,
  lockIdentity,
} from "@omnidotdev/providers/deleted-identity";
import { eq, sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { schema } from "generated/graphql/schema.executable";
import { printSchema } from "graphql";
import { createTestDatabase } from "test/setup/createTestDatabase";
import {
  cleanupOrphanedContainers,
  startPostgresContainer,
  stopPostgresContainer,
} from "test/setup/startPostgresContainer";

import {
  createAuthenticateUser,
  refuseDeletedAccounts,
} from "lib/auth/authenticateUser";
import { deletedIdentityTable, userTable } from "lib/db/schema";
import { createResolveUser } from "lib/graphql/plugins/authentication.plugin";
import { createIdpWebhook } from "lib/idp/webhooks";
import { createCapabilitiesRoute } from "lib/routes/capabilities";
import { createConsentRoute } from "lib/routes/consent";
import { createCritiqueRoute } from "lib/routes/critique";
import { createGenerateRoute } from "lib/routes/generate";
import { createGenerationsRoute } from "lib/routes/generations";
import { createImportRoute } from "lib/routes/import";

import type { AccessTokenVerifier } from "@omnidotdev/providers";
import type { TestDatabase } from "test/setup/createTestDatabase";

/**
 * Deleted accounts: once `user.deleted` arrives, signing in with a token that
 * is still valid does not bring the account back, whichever side of a race
 * commits first. Only the token check is faked. Same database harness as the
 * job store test
 */

const envDbUrl = process.env.TEST_DATABASE_URL;
const hasDocker =
  !envDbUrl && Bun.spawnSync({ cmd: ["docker", "info"] }).exitCode === 0;
const canRun = Boolean(envDbUrl) || hasDocker;

let ctx: TestDatabase;
let startedContainer = false;

beforeAll(async () => {
  if (!canRun) return;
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

const SECRET = "test-idp-secret";

/** A token is its own subject, always valid */
const verifier = {
  verify: async (token: string) => ({ claims: { sub: token } }),
} as unknown as AccessTokenVerifier;

const requestAs = (identity: string) =>
  new Request("http://test/graphql", {
    headers: { authorization: `Bearer ${identity}` },
  });

/** Sign in as an account through the GraphQL plugin; whether it was let in */
const signIn = async (identity: string) => {
  const resolveUser = createResolveUser(verifier);
  // the plugin reads only the request and the database from its context
  const user = await resolveUser({
    request: requestAs(identity),
    db: ctx.db,
  } as unknown as Parameters<typeof resolveUser>[0]);

  return user !== null;
};

type Database = TestDatabase["db"];

/** Deliver a signed `user.deleted`; the response status */
const deleteAccount = async (userId: string, db: Database = ctx.db) => {
  const body = JSON.stringify({ eventType: "user.deleted", userId });

  return (
    await createIdpWebhook({ db, secret: SECRET }).handle(
      new Request("http://test/idp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-idp-signature": createHmac("sha256", SECRET)
            .update(body)
            .digest("hex"),
        },
        body,
      }),
    )
  ).status;
};

const usersOf = (identity: string) =>
  ctx.db
    .select()
    .from(userTable)
    .where(eq(userTable.identityProviderId, identity));

const recordsOf = (identity: string) =>
  ctx.db
    .select()
    .from(deletedIdentityTable)
    .where(
      eq(deletedIdentityTable.identityHash, deletedIdentityHash(identity)),
    );

/** Wait until a statement is blocked on a lock of this type */
const waitForBlocked = async (locktype: "advisory" | "transactionid") => {
  for (let i = 0; i < 200; i++) {
    const { rows } = await ctx.db.execute(
      sql`select 1 from pg_locks where not granted and locktype = ${locktype}`,
    );
    if (rows.length > 0) return;
    await Bun.sleep(10);
  }
  throw new Error(`nothing blocked on a ${locktype} lock`);
};

/**
 * Run `work` in a transaction left open until `finish` is called, which rolls
 * it back when asked to
 */
const holdOpen = async (work: (tx: Database) => Promise<unknown>) => {
  const worked = Promise.withResolvers<void>();
  const held = Promise.withResolvers<{ rollback: boolean }>();

  const transaction = ctx.db
    .transaction(async (tx) => {
      await work(tx as unknown as Database);
      worked.resolve();
      if ((await held.promise).rollback) throw new Error("rollback");
    })
    .catch((err) => {
      worked.reject(err);
      if (err.message !== "rollback") throw err;
    });
  await worked.promise;

  return async (rollback = false) => {
    held.resolve({ rollback });
    await transaction;
  };
};

describe("deleted identity table", () => {
  test("matches the contract the shared guard reads and writes", () => {
    expect(deletedIdentityContractMismatches(deletedIdentityTable)).toEqual([]);
  });

  test("stays out of the GraphQL schema", () => {
    expect(printSchema(schema)).not.toMatch(/deletedIdentit/i);
  });
});

describe.skipIf(!canRun)("sign-in after user.deleted", () => {
  test("is refused, creates no user and logs nothing about the person", async () => {
    const identity = randomUUID();
    expect(await signIn(identity)).toBe(true);
    expect(await usersOf(identity)).toHaveLength(1);

    expect(await deleteAccount(identity)).toBe(200);

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await signIn(identity)).toBe(false);
      expect(warn.mock.calls).toEqual([
        ["[Auth] Sign-in refused: the account was deleted"],
      ]);
      expect(error.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
    expect(await usersOf(identity)).toHaveLength(0);
  });

  test("still works for another account, new or returning", async () => {
    await deleteAccount(randomUUID());
    const identity = randomUUID();

    expect(await signIn(identity)).toBe(true);
    const [first] = await usersOf(identity);
    expect(await signIn(identity)).toBe(true);
    expect((await usersOf(identity)).map((user) => user.id)).toEqual([
      first!.id,
    ]);
  });

  test("an existing user signs in without waiting for the identity lock", async () => {
    const identity = randomUUID();
    await signIn(identity);

    const finish = await holdOpen((tx) => lockIdentity(tx, identity));
    try {
      expect(await signIn(identity)).toBe(true);
    } finally {
      await finish();
    }
  });

  test("waits for a deletion in progress, then is refused", async () => {
    const identity = randomUUID();
    // a savepoint of the held transaction, so nothing is committed yet
    const finish = await holdOpen((tx) => deleteAccount(identity, tx));

    const signingIn = signIn(identity);
    await waitForBlocked("advisory");
    await finish();

    expect(await signingIn).toBe(false);
    expect(await usersOf(identity)).toHaveLength(0);
  });

  test("that got in first is deleted by the deletion that waited", async () => {
    const identity = randomUUID();
    // an uncommitted row for the same account stops the sign-in mid-insert,
    // while it holds the identity lock
    const finish = await holdOpen((tx) =>
      tx.insert(userTable).values({ identityProviderId: identity }),
    );

    const signingIn = signIn(identity);
    await waitForBlocked("transactionid");
    const deletion = deleteAccount(identity);
    await waitForBlocked("advisory");
    await finish(true);

    expect(await signingIn).toBe(true);
    expect(await deletion).toBe(200);
    expect(await usersOf(identity)).toHaveLength(0);
    expect(await signIn(identity)).toBe(false);
  });
});

describe.skipIf(!canRun)("the deletion record", () => {
  test("is written once however often the event arrives", async () => {
    const identity = randomUUID();
    await signIn(identity);

    expect(await deleteAccount(identity)).toBe(200);
    const recorded = await recordsOf(identity);
    expect(recorded).toHaveLength(1);

    expect(await deleteAccount(identity)).toBe(200);
    expect(await recordsOf(identity)).toEqual(recorded);
  });

  test("is written for an account Facet never saw", async () => {
    const identity = randomUUID();

    expect(await deleteAccount(identity)).toBe(200);
    expect(await recordsOf(identity)).toHaveLength(1);
    expect(await signIn(identity)).toBe(false);
  });
});

/** Managed AI has to be configured for its routes to reach the sign-in check */
const MANAGED_ENV = {
  SYNAPSE_API_URL: "https://api.synapse.test",
  SYNAPSE_GATEWAY_SECRET: "gw-secret",
};
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const [key, value] of Object.entries(MANAGED_ENV)) {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The signed-in routes, mounted behind CORS as the server mounts them */
const routesWith = (isDeleted: (userId: string) => Promise<boolean>) => {
  const authenticate = refuseDeletedAccounts(
    createAuthenticateUser(verifier),
    isDeleted,
  );
  // refused before any other dependency is reached
  const deps = {
    authenticate,
    rateLimiter: { allow: () => true },
    provisioner: {},
  };

  return new Elysia()
    .use(cors({ origin: "https://facet.test" }))
    .use(createGenerateRoute(deps as never))
    .use(createCritiqueRoute(deps as never))
    .use(createGenerationsRoute(deps as never))
    .use(createImportRoute(deps as never))
    .use(createConsentRoute(deps))
    .use(createCapabilitiesRoute(deps as never));
};

const SIGNED_IN_ROUTES: [method: string, path: string, body?: unknown][] = [
  ["POST", "/generate", { prompt: "a cube" }],
  ["POST", "/generations", { prompt: "a cube" }],
  [
    "POST",
    "/critique",
    {
      prompt: "a cube",
      code: "cube(1)",
      image: { mediaType: "image/png", data: "AAAA" },
    },
  ],
  ["GET", "/generations"],
  ["GET", `/generations/${randomUUID()}`],
  ["DELETE", `/generations/${randomUUID()}`],
  ["POST", "/generate/failed", { generationId: "g", code: "cube(1)" }],
  ["POST", "/import", { url: "https://art.test/a.svg" }],
  ["POST", "/consent", { consent: true }],
];

const callAs = (
  app: ReturnType<typeof routesWith>,
  identity: string,
  [method, path, body]: (typeof SIGNED_IN_ROUTES)[number],
) =>
  app.handle(
    new Request(`http://test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${identity}`,
        origin: "https://facet.test",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }),
  );

describe.skipIf(!canRun)("the signed-in REST routes", () => {
  test("answer 401 for a deleted account's token, which resolves no user row", async () => {
    const identity = randomUUID();
    await deleteAccount(identity);
    const app = routesWith((userId) => isDeletedIdentity(ctx.db, userId));

    for (const route of SIGNED_IN_ROUTES)
      expect((await callAs(app, identity, route)).status).toBe(401);

    const probe = await callAs(app, identity, ["GET", "/capabilities"]);
    expect(await probe.json()).toMatchObject({ signedIn: false });
  });

  test("let another account through", async () => {
    await deleteAccount(randomUUID());
    const authenticate = refuseDeletedAccounts(
      createAuthenticateUser(verifier),
      (userId) => isDeletedIdentity(ctx.db, userId),
    );
    const identity = randomUUID();

    expect((await authenticate(requestAs(identity)))?.userId).toBe(identity);
  });
});

describe("the signed-in REST routes while the check cannot run", () => {
  test("refuse everyone with a 503, never a 401 that signs them out", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = routesWith(async () => {
        throw new Error("database unavailable");
      });

      for (const route of [
        ...SIGNED_IN_ROUTES,
        ["GET", "/capabilities"] as [string, string],
      ]) {
        const response = await callAs(app, randomUUID(), route);
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ code: "unavailable" });
        // without it the browser hides the response from the app
        expect(response.headers.get("access-control-allow-origin")).toBe(
          "https://facet.test",
        );
      }
    } finally {
      error.mockRestore();
    }
  });
});

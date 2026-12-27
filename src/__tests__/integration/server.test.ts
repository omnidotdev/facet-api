import { createHmac } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { http, passthrough } from "msw";

import { mswServer } from "test/setup/mswServer";

/**
 * The server itself, started as it runs, with a failing route and a
 * failing GraphQL field added (see failingRoute.ts and failingField.ts): an unexpected error answers one generic message, and the
 * log says only what the error is
 */

const ORIGIN = "https://app.test";
const BILLING_SECRET = "test-billing-webhook-secret";

describe("the server", () => {
  let server: Bun.Subprocess<"ignore", "pipe", "pipe">;
  let baseUrl: string;
  let log = "";

  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream)
      log += decoder.decode(chunk, { stream: true });
  };

  beforeAll(async () => {
    server = Bun.spawn(
      [
        process.execPath,
        "--preload",
        "./src/test/util/failingRoute.ts",
        "--preload",
        "./src/test/util/failingField.ts",
        "src/server.ts",
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: "test",
          AUTH_WEBHOOK_SECRET: "test-idp-webhook-secret",
          BILLING_WEBHOOK_SECRET: BILLING_SECRET,
          CORS_ALLOWED_ORIGINS: ORIGIN,
          // The failing field is asked for signed out
          PROTECT_ROUTES: "false",
          PORT: "0",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    void collect(server.stdout);
    void collect(server.stderr);

    for (;;) {
      const url = /running at (http:\/\/[^\s/]+)/.exec(log)?.[1];
      if (url) {
        baseUrl = url;
        // Real requests, past the suite's network mocks
        mswServer.use(http.all(`${baseUrl}/*`, () => passthrough()));
        return;
      }
      if (server.exitCode !== null) throw new Error(`Server exited: ${log}`);
      await Bun.sleep(50);
    }
  }, 60_000);

  afterAll(async () => {
    mswServer.resetHandlers();
    server?.kill();
    await server?.exited;
  });

  const get = (path: string) =>
    fetch(`${baseUrl}${path}`, { headers: { origin: ORIGIN } });

  test("answers and logs an unexpected error without its message", async () => {
    const response = await get("/test/fails/private-id");

    expect({ status: response.status, body: await response.text() }).toEqual({
      status: 500,
      body: '{"error":"An error occurred"}',
    });
    // Still readable by the app's origin
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);

    while (!log.includes("[Error]")) await Bun.sleep(10);
    expect(log).toContain("[Error] GET /test/fails/:id: Error\n");
    expect(log).not.toMatch(/private|secret-token|failed query/i);
  });

  test("leaves its other answers as they are", async () => {
    expect((await get("/health")).status).toBe(200);

    const unknown = await get("/no-such-route");
    expect([unknown.status, await unknown.text()]).toEqual([404, "NOT_FOUND"]);

    const unsigned = await fetch(`${baseUrl}/webhooks/idp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(unsigned.status).toBe(401);
  });

  test("logs a masked GraphQL error without its message", async () => {
    const response = await fetch(`${baseUrl}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ testFails }" }),
    });
    const body = await response.text();

    expect(body).toContain("Unexpected error.");
    expect(body).not.toMatch(/private|secret-token/i);

    while (!log.includes("failingField.ts")) await Bun.sleep(10);
    expect(log).not.toMatch(/private|secret-token|failed query/i);
  });

  test.each([
    ["/webhooks/billing", "x-billing-signature", BILLING_SECRET],
  ])("%s refuses a signed body that is not a JSON object", async (path, header, secret) => {
    const deliver = (body: string) =>
      fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [header]: createHmac("sha256", secret).update(body).digest("hex"),
        },
        body,
      }).then(({ status }) => status);

    expect(await deliver("not json")).toBe(400);
    expect(await deliver("null")).toBe(400);
    // An event it does not act on is acknowledged
    expect(await deliver('{"eventType":"test.ignored"}')).toBe(200);
  });
});

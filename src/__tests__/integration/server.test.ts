import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { http, passthrough } from "msw";

import { mswServer } from "test/setup/mswServer";

/**
 * The server itself, started as it runs, with one failing route added (see
 * failingRoute.ts): an unexpected error answers one generic message, and the
 * log says only what the error is
 */

const ORIGIN = "https://app.test";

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
        "src/server.ts",
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: "test",
          AUTH_WEBHOOK_SECRET: "test-idp-webhook-secret",
          CORS_ALLOWED_ORIGINS: ORIGIN,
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
});

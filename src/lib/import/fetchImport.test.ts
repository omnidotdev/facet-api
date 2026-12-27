import { describe, expect, test } from "bun:test";

import { fetchImport } from "./fetchImport";
import { ImportError } from "./ssrf";

import type { Transport } from "@omnidotdev/providers/net";
import type { FetchImportDeps } from "./fetchImport";

const publicResolver = async () => ["93.184.216.34"];

/** A server stand-in: answers each checked request with a Response */
type Responder = (url: URL) => Response | Promise<Response>;

const transportFrom =
  (respond: Responder): Transport =>
  async ({ url }) => {
    const response = await respond(url);
    return {
      status: response.status,
      headers: response.headers,
      body: response.body ?? (async function* () {})(),
      close: () => {},
    };
  };

/** fetchImport with a stand-in server and resolver */
const fetchVia = (
  url: string,
  {
    fetchImpl,
    resolveHost,
    ...limits
  }: Omit<FetchImportDeps, "transport" | "resolve"> & {
    fetchImpl: Responder;
    resolveHost: (host: string) => Promise<string[]>;
  },
) =>
  fetchImport(url, {
    ...limits,
    resolve: resolveHost,
    transport: transportFrom(fetchImpl),
  });

const res = (
  body: string | Uint8Array,
  init: { status?: number; headers?: Record<string, string> } = {},
) =>
  new Response(body as BodyInit, {
    status: init.status ?? 200,
    headers: init.headers ?? {},
  });

describe("fetchImport", () => {
  test("returns SVG text for an image/svg+xml response", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0 L1 0 L1 1 Z"/></svg>`;
    const result = await fetchVia("https://example.com/icon.svg", {
      resolveHost: publicResolver,
      fetchImpl: async () =>
        res(svg, { headers: { "content-type": "image/svg+xml" } }),
    });
    expect(result).toEqual({ kind: "svg", svg });
  });

  test("returns base64 image data for a raster response", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const result = await fetchVia("https://example.com/logo.png", {
      resolveHost: publicResolver,
      fetchImpl: async () =>
        res(bytes, { headers: { "content-type": "image/png" } }),
    });
    expect(result.kind).toBe("image");
    if (result.kind === "image") {
      expect(result.contentType).toBe("image/png");
      expect(Buffer.from(result.dataBase64, "base64")).toEqual(
        Buffer.from(bytes),
      );
    }
  });

  test("rejects a disallowed content type (e.g. text/html)", async () => {
    await expect(
      fetchVia("https://example.com/page", {
        resolveHost: publicResolver,
        fetchImpl: async () =>
          res("<html></html>", { headers: { "content-type": "text/html" } }),
      }),
    ).rejects.toBeInstanceOf(ImportError);
  });

  test("rejects when Content-Length exceeds the cap", async () => {
    await expect(
      fetchVia("https://example.com/huge.png", {
        resolveHost: publicResolver,
        maxBytes: 100,
        fetchImpl: async () =>
          res(new Uint8Array(10), {
            headers: { "content-type": "image/png", "content-length": "99999" },
          }),
      }),
    ).rejects.toBeInstanceOf(ImportError);
  });

  test("rejects when the body is larger than the cap (no Content-Length)", async () => {
    await expect(
      fetchVia("https://example.com/huge.svg", {
        resolveHost: publicResolver,
        maxBytes: 8,
        fetchImpl: async () =>
          res("x".repeat(64), { headers: { "content-type": "image/svg+xml" } }),
      }),
    ).rejects.toBeInstanceOf(ImportError);
  });

  test("blocks a non-public target before fetching", async () => {
    let fetched = false;
    await expect(
      fetchVia("http://169.254.169.254/latest/meta-data", {
        resolveHost: publicResolver,
        fetchImpl: async () => {
          fetched = true;
          return res("secret");
        },
      }),
    ).rejects.toBeInstanceOf(ImportError);
    expect(fetched).toBe(false);
  });

  test("follows a redirect but re-validates the hop (blocks redirect to internal)", async () => {
    await expect(
      fetchVia("https://example.com/icon.svg", {
        resolveHost: publicResolver,
        fetchImpl: async () =>
          res("", {
            status: 302,
            headers: { location: "http://169.254.169.254/" },
          }),
      }),
    ).rejects.toBeInstanceOf(ImportError);
  });

  test("follows a redirect to a public SVG and returns it", async () => {
    const svg = `<svg><rect x="0" y="0" width="2" height="2"/></svg>`;
    let hop = 0;
    const result = await fetchVia("https://example.com/start", {
      resolveHost: publicResolver,
      fetchImpl: async (input) => {
        hop += 1;
        if (hop === 1)
          return res("", {
            status: 301,
            headers: { location: "https://cdn.example.com/icon.svg" },
          });
        expect(String(input)).toContain("cdn.example.com");
        return res(svg, { headers: { "content-type": "image/svg+xml" } });
      },
    });
    expect(result).toEqual({ kind: "svg", svg });
  });

  test("stops after too many redirects", async () => {
    await expect(
      fetchVia("https://example.com/loop", {
        resolveHost: publicResolver,
        maxRedirects: 2,
        fetchImpl: async () =>
          res("", {
            status: 302,
            headers: { location: "https://example.com/loop" },
          }),
      }),
    ).rejects.toBeInstanceOf(ImportError);
  });

  test("refuses a non-http(s) scheme or embedded credentials", async () => {
    for (const url of [
      "file:///etc/passwd",
      "https://user:pass@example.com/x.svg",
    ])
      await expect(
        fetchVia(url, {
          resolveHost: publicResolver,
          fetchImpl: () => res("<svg/>"),
        }),
      ).rejects.toBeInstanceOf(ImportError);
  });

  test("refuses a literal private IP without resolving", async () => {
    const error = await fetchVia("http://127.0.0.1/x.svg", {
      resolveHost: async () => {
        throw new Error("resolver must not be consulted for a literal IP");
      },
      fetchImpl: () => res("<svg/>"),
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ImportError);
    expect((error as ImportError).status).toBe(403);
  });

  test("refuses a hostname that resolves to any private IP (DNS rebind guard)", async () => {
    const error = await fetchVia("https://evil.example/x.svg", {
      resolveHost: async () => ["8.8.8.8", "127.0.0.1"],
      fetchImpl: () => res("<svg/>"),
    }).catch((err: unknown) => err);

    expect((error as ImportError).status).toBe(403);
  });

  test("refuses a host that does not resolve", async () => {
    const error = await fetchVia("https://nope.example/x.svg", {
      resolveHost: async () => [],
      fetchImpl: () => res("<svg/>"),
    }).catch((err: unknown) => err);

    expect((error as ImportError).message).toBe("Could not resolve that host.");
  });

  test("maps an error status to a generic 502", async () => {
    const error = await fetchVia("https://example.com/missing.svg", {
      resolveHost: publicResolver,
      fetchImpl: () => res("nope", { status: 404 }),
    }).catch((err: unknown) => err);

    expect((error as ImportError).status).toBe(502);
    expect((error as ImportError).message).toBe(
      "That URL could not be fetched.",
    );
  });
});

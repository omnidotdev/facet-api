/**
 * The import proxy's guarded fetch. Fetches a user URL server-side through the
 * shared SSRF guard (@omnidotdev/providers/net): http or https on any port,
 * public addresses only, the connection pinned to the checked address, every
 * redirect hop re-validated, one deadline, and a byte cap. Then it enforces a
 * content-type whitelist and returns either SVG text or base64 raster bytes for
 * the client to vectorize. Every rejection is an ImportError carrying a
 * generic, user-safe message.
 */

import { SafeFetchError, safeFetch } from "@omnidotdev/providers/net";

import { ImportError, importErrorFrom } from "./ssrf";

import type { Resolver, Transport } from "@omnidotdev/providers/net";

export type ImportResult =
  | { kind: "svg"; svg: string }
  | { kind: "image"; contentType: string; dataBase64: string };

export interface FetchImportDeps {
  /** Injectable transport for the checked request (tests) */
  transport?: Transport;
  /** Resolve a hostname to its IPs, defaulting to a real DNS lookup. */
  resolve?: Resolver;
  /** Max response size in bytes (default 3 MB). */
  maxBytes?: number;
  /** Deadline for the whole fetch, redirects included, in ms (default 8000). */
  timeoutMs?: number;
  /** Max redirects to follow (default 4). */
  maxRedirects?: number;
}

/** Raster content types the client can vectorize. */
const RASTER_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/bmp",
]);

export async function fetchImport(
  rawUrl: string,
  deps: FetchImportDeps = {},
): Promise<ImportResult> {
  let response: Awaited<ReturnType<typeof safeFetch>>;
  try {
    response = await safeFetch(rawUrl, {
      requireHttps: false,
      allowedPorts: "any",
      allowIpLiterals: true,
      maxRedirects: deps.maxRedirects ?? 4,
      timeoutMs: deps.timeoutMs ?? 8000,
      maxBytes: deps.maxBytes ?? 3_000_000,
      requireOk: true,
      headers: { accept: "image/svg+xml,image/*" },
      ...(deps.resolve ? { resolve: deps.resolve } : {}),
      ...(deps.transport ? { transport: deps.transport } : {}),
    });
  } catch (err) {
    if (err instanceof SafeFetchError) throw importErrorFrom(err);
    throw err;
  }

  const { contentType: type, body: buf, url } = response;

  const looksSvg =
    type === "image/svg+xml" ||
    ((type === "text/xml" ||
      type === "application/xml" ||
      type === "text/plain" ||
      type === "") &&
      /\.svg(\?|$)/i.test(url.pathname));
  if (looksSvg) return { kind: "svg", svg: new TextDecoder().decode(buf) };

  if (RASTER_TYPES.has(type))
    return {
      kind: "image",
      contentType: type,
      dataBase64: Buffer.from(buf).toString("base64"),
    };

  throw new ImportError("That URL is not an SVG or image we can import.", 415);
}

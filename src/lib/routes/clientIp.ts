import { clientIpKey } from "@omnidotdev/providers";

/**
 * Trusted proxies in front of facet-api. api.facet.omni.dev resolves straight
 * to the Fractal edge, which sets `x-forwarded-for` (and `x-real-ip`,
 * `cf-connecting-ip`) to the one client address it derived, so the right-most
 * entry is the client. Reading from the right also holds behind a proxy that
 * adds to the header instead of replacing it
 */
export const TRUSTED_PROXY_HOPS = 1;

/**
 * Rate-limit key for the real client address (`ip:<addr>`, an IPv6 client
 * counted as its /64).
 *
 * Reads the right-most `x-forwarded-for` entry, never entries to its left,
 * `x-real-ip` or `cf-connecting-ip`, the same way as the global limiter. The
 * Fractal edge already replaces those headers, so this is defense in depth: a
 * client still cannot mint a fresh bucket by rewriting headers if the API ever
 * sits behind a proxy that passes them through. A request with no
 * `x-forwarded-for` (local dev) shares one bucket. Suits rate limiting, never
 * authorization
 */
export const clientIp = (request: Request): string =>
  clientIpKey({
    headers: request.headers,
    trustedProxyHops: TRUSTED_PROXY_HOPS,
  });

/** The part of a Bun server the key needs */
interface SocketSource {
  requestIP(request: Request): { address: string } | null;
}

/**
 * The global rate limiter's bucket key: the same client address, falling back
 * to the socket address for a request with no `x-forwarded-for` (an in-cluster
 * call). Keying on the socket address alone would put every caller behind the
 * edge in one bucket
 * @param request - The request
 * @param server - The server, for the socket address fallback
 */
export const rateLimitKey = (
  request: Request,
  server: SocketSource | null | undefined,
): string =>
  clientIpKey({
    headers: request.headers,
    socketIp: server?.requestIP(request)?.address,
    trustedProxyHops: TRUSTED_PROXY_HOPS,
  });

import { clientIpKey } from "@omnidotdev/providers";

/**
 * Trusted proxies in front of facet-api that append to `x-forwarded-for`.
 * api.facet.omni.dev resolves straight to the Fractal ingress (no Cloudflare
 * in front), and the ingress appends the address it saw, so the right-most
 * entry is the client. A CDN in front would make this 2
 */
export const TRUSTED_PROXY_HOPS = 1;

/**
 * Rate-limit key for the real client address (`ip:<addr>`, an IPv6 client
 * counted as its /64).
 *
 * Reads the `x-forwarded-for` entry the ingress appended, never the
 * client-written entries to its left, `x-real-ip` or `cf-connecting-ip`, so a
 * client cannot mint a fresh bucket per request by rewriting headers. A
 * request with no `x-forwarded-for` (local dev) shares one bucket. Suits rate
 * limiting, never authorization
 */
export const clientIp = (request: Request): string =>
  clientIpKey({
    headers: request.headers,
    trustedProxyHops: TRUSTED_PROXY_HOPS,
  });

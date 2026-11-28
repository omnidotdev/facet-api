/** Key shared by requests whose client address cannot be determined */
const UNKNOWN_CLIENT = "unknown";

/**
 * The real client address for rate limiting.
 *
 * Reads only `cf-connecting-ip`: the Cloudflare edge sets it to the connecting
 * client and overwrites any value the client sent. `x-forwarded-for` and
 * `x-real-ip` are never read, because a client can put any value there and get
 * a fresh rate-limit bucket per request. A request with no edge header (local
 * dev, or a caller that skipped the edge) shares one bucket. Suits rate
 * limiting, never authorization
 */
export const clientIp = (request: Request): string =>
  request.headers.get("cf-connecting-ip")?.trim() || UNKNOWN_CLIENT;

/**
 * Sliding-window per-client rate limiter.
 *
 * Keeps request timestamps per client key and allows a request only when fewer
 * than `max` hits fall inside the trailing `windowMs`. In-memory.
 *
 * Phase C left this in-memory on purpose. A shared sliding window needs a
 * store with per-key expiry, which is more than a small change; the gateway's
 * per-user credit check and the durable free-tier breaker are the abuse bounds,
 * and this limiter is a per-instance throttle on top of them.
 *
 * Memory is bounded: keys whose hits have all aged out are swept at most once
 * per window, and the map never holds more than `maxKeys` clients (the oldest
 * inserted keys are dropped first), so a flood of distinct keys cannot grow it
 * without limit
 * TODO: add a per-user dimension and back this with a shared store so the limit
 * holds across instances
 */

export interface RateLimiter {
  /** Test and, when allowed, record a hit for this client. Returns whether it is allowed. */
  allow(key: string, nowMs?: number): boolean;
}

/** The in-memory limiter, which also reports how many clients it tracks */
interface InMemoryRateLimiter extends RateLimiter {
  /** Number of client keys currently tracked (for tests and diagnostics). */
  size(): number;
}

interface RateLimitOptions {
  windowMs: number;
  max: number;
  /** Most client keys held at once; defaults to 50,000 */
  maxKeys?: number;
}

const DEFAULT_MAX_KEYS = 50_000;

/**
 * Create an in-memory sliding-window limiter. A non-positive `max` disables
 * limiting (every request is allowed)
 */
export const createRateLimiter = (
  opts: RateLimitOptions,
): InMemoryRateLimiter => {
  const hits = new Map<string, number[]>();
  const maxKeys = Math.max(1, opts.maxKeys ?? DEFAULT_MAX_KEYS);
  let lastSweepMs = Number.NEGATIVE_INFINITY;

  // drop every key with no hit inside the window
  const sweep = (cutoff: number) => {
    for (const [key, times] of hits) {
      const latest = times[times.length - 1];
      if (latest === undefined || latest <= cutoff) hits.delete(key);
    }
  };

  // drop the oldest inserted keys until there is room for one more
  const trim = () => {
    for (const key of hits.keys()) {
      if (hits.size < maxKeys) break;
      hits.delete(key);
    }
  };

  return {
    allow(key, nowMs = Date.now()) {
      if (opts.max <= 0) return true;

      const cutoff = nowMs - opts.windowMs;

      if (nowMs - lastSweepMs >= opts.windowMs) {
        sweep(cutoff);
        lastSweepMs = nowMs;
      }

      const recent = (hits.get(key) ?? []).filter((t) => t > cutoff);

      if (recent.length >= opts.max) {
        hits.set(key, recent);
        return false;
      }

      recent.push(nowMs);
      if (!hits.has(key)) trim();
      hits.set(key, recent);
      return true;
    },
    size: () => hits.size,
  };
};

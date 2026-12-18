/**
 * Hands a signed-in user's access token from the request that queued a
 * background generation to the worker that runs it, in process memory only.
 *
 * The worker forwards the token to the AI gateway so it can honor the user's
 * account-wide AI-training switch. A token is a credential, so it is never
 * written to the job row or anywhere else: the route puts it here at enqueue,
 * and the worker takes it (read and delete) when it runs that job. Entries
 * expire after a short TTL and the map is size-bounded, evicting the oldest
 * first. When another replica claims the job, or the entry has expired, there
 * is simply no token and the gateway keeps nothing, which is the safe default
 */

/** How long a token waits for its job to start */
const DEFAULT_TTL_MS = 10 * 60_000;

/** The most tokens held at once */
const DEFAULT_MAX_ENTRIES = 1_000;

export interface UserTokenHandoff {
  /** Hold a job's user token until the worker takes it */
  put: (jobId: string, token: string) => void;
  /** Return and forget a job's user token, or undefined when absent or expired */
  take: (jobId: string) => string | undefined;
}

interface UserTokenHandoffOptions {
  /** How long a token is held, in milliseconds */
  ttlMs?: number;
  /** The most tokens held at once; the oldest is evicted past it */
  maxEntries?: number;
  /** Clock, injectable for tests */
  now?: () => number;
}

export const createUserTokenHandoff = (
  options: UserTokenHandoffOptions = {},
): UserTokenHandoff => {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const now = options.now ?? Date.now;

  // insertion order is expiry order, since every entry gets the same TTL
  const entries = new Map<string, { token: string; expiresAt: number }>();

  const purgeExpired = (at: number) => {
    for (const [jobId, entry] of entries) {
      if (entry.expiresAt > at) break;
      entries.delete(jobId);
    }
  };

  return {
    put(jobId, token) {
      const at = now();
      purgeExpired(at);
      // re-inserting moves the entry to the back, keeping expiry order
      entries.delete(jobId);
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(jobId, { token, expiresAt: at + ttlMs });
    },
    take(jobId) {
      const entry = entries.get(jobId);
      if (!entry) return undefined;
      entries.delete(jobId);
      return entry.expiresAt > now() ? entry.token : undefined;
    },
  };
};

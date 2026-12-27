import { Elysia } from "elysia";

import {
  readBearerToken,
  signedOutUnlessUnavailable,
} from "lib/auth/authenticateUser";

/**
 * POST /consent - set the caller's "Help improve Omni's AI" switch.
 *
 * The switch is an Omni account setting shared by every Omni product, recorded
 * in the platform consent ledger (omni-api). Facet's account menu keeps its
 * toggle as a shortcut to it: this route writes the ledger with the caller's
 * own access token and stores nothing locally. The ledger is the only record,
 * so a failed write is a 500 and the client reverts the toggle. Facet itself no
 * longer keeps prompts or results; the AI gateway decides what to keep from the
 * account claim the ledger feeds.
 *
 * Unlike `/disposition`, this route is authenticated: the switch belongs to an
 * account, so an unauthenticated request is refused rather than recording a
 * decision against no one. The body is a single boolean
 */

interface ConsentDeps {
  authenticate: (request: Request) => Promise<{ userId: string } | null>;
  /**
   * Record the decision in the platform consent ledger for the user the access
   * token identifies. Absent when the ledger is not configured, in which case
   * the route answers 503
   */
  setConsent?: (accessToken: string, granted: boolean) => Promise<void>;
}

interface ConsentBody {
  consent?: unknown;
}

/** Generic, user-safe messages. Technical detail is logged server-side only. */
const MESSAGES = {
  badInput: "Missing or invalid consent value.",
  unauthorized: "Sign in to change this setting.",
  unavailable:
    "This setting is temporarily unavailable. Please try again later.",
  failed: "Could not update the setting. Please try again.",
} as const;

const logFailure = (reason: string): void => {
  // biome-ignore lint/suspicious/noConsole: server-side failure log, no secrets
  console.error(`[consent] ${reason}`);
};

export const createConsentRoute = (deps: ConsentDeps) =>
  new Elysia().post("/consent", async ({ body, request, set }) => {
    const input = (body ?? {}) as ConsentBody;

    // 1. the body must carry an explicit boolean, never a coerced value
    if (typeof input.consent !== "boolean") {
      set.status = 400;
      return { error: MESSAGES.badInput };
    }

    // 2. the switch belongs to an account: an unauthenticated request has no
    // one to record it against, so it is refused
    const identity = await deps
      .authenticate(request)
      .catch(signedOutUnlessUnavailable);
    const accessToken = readBearerToken(request);
    if (!identity || !accessToken) {
      set.status = 401;
      return { error: MESSAGES.unauthorized };
    }

    // 3. without the ledger there is nowhere to record the decision
    if (!deps.setConsent) {
      set.status = 503;
      return { error: MESSAGES.unavailable };
    }

    // 4. record the decision in the ledger, the only place it lives. A failure
    // is reported so the client reverts the toggle instead of showing a state
    // that was never saved
    try {
      await deps.setConsent(accessToken, input.consent);
    } catch (err) {
      logFailure(
        `consent ledger write failed: ${
          err instanceof Error ? err.message : "unknown error"
        }`,
      );
      set.status = 500;
      return { error: MESSAGES.failed };
    }

    return { consent: input.consent };
  });

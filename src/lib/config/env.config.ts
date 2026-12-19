/**
 * Environment variables.
 *
 * Read through a `process.env` alias rather than a destructuring export or the
 * literal `process.env.NODE_ENV`. Two bundler pitfalls this avoids under
 * `bun build --target node`:
 *   1. `export const { ... } = process.env` compiles to a deferred destructuring
 *      assignment that throws `ReferenceError: X is not defined` at runtime,
 *      crash-looping the production server
 *   2. the literal `process.env.NODE_ENV` is inlined to a build-time constant,
 *      which freezes NODE_ENV and can wrongly enable dev-only behavior (e.g.
 *      local TLS) in production
 * Aliasing keeps every read at runtime
 */
const env = process.env;

export const NODE_ENV = env.NODE_ENV;
export const PORT = env.PORT ?? 4000;
// https://stackoverflow.com/a/68578294
export const HOST = env.HOST ?? "0.0.0.0";
export const DATABASE_URL = env.DATABASE_URL;
export const AUTH_BASE_URL = env.AUTH_BASE_URL ?? "https://localhost:8000";
/**
 * Split a comma-separated env value into its trimmed, non-empty entries
 * @param value - The raw env value
 */
export const splitList = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

/**
 * Audiences a Gatekeeper JWT access token must name (comma-separated in env),
 * defaulting to this API's own. Passed to the verifier as a list, since it
 * reads a single string as one audience
 */
export const AUTH_AUDIENCE = splitList(env.AUTH_AUDIENCE).length
  ? splitList(env.AUTH_AUDIENCE)
  : ["https://api.facet.omni.dev"];
/**
 * Gatekeeper client ids (comma-separated) an opaque access token must come
 * from; unset accepts any client
 */
export const AUTH_CLIENT_IDS = env.AUTH_CLIENT_IDS;
/**
 * `log` (default when unset) accepts a token for another audience or client
 * and logs it, `enforce` refuses it. Before `enforce`: confirm Gatekeeper
 * returns `azp` from userinfo in production (gatekeeper#307, merged; check it
 * is deployed) and that `AUTH_CLIENT_IDS` is set (infra#943), or every opaque
 * token from facet-app is refused
 */
export const AUTH_AUDIENCE_MODE = env.AUTH_AUDIENCE_MODE;
export const GRAPHQL_MAX_COMPLEXITY_COST = env.GRAPHQL_MAX_COMPLEXITY_COST;
export const CORS_ALLOWED_ORIGINS = env.CORS_ALLOWED_ORIGINS;
/**
 * Browser origins allowed by CORS. Optional: when unset the API still boots
 * (degrades gracefully per the startup-warnings convention) and defaults to the
 * local app origin, logging a warning. Set it explicitly in production.
 */
export const corsAllowedOrigins = ((): string[] => {
  if (!CORS_ALLOWED_ORIGINS) {
    console.warn(
      "CORS_ALLOWED_ORIGINS not set, defaulting to https://localhost:3000",
    );
    return ["https://localhost:3000"];
  }
  return CORS_ALLOWED_ORIGINS.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
})();
/** Secret for verifying auth webhook signatures */
export const AUTH_WEBHOOK_SECRET = env.AUTH_WEBHOOK_SECRET;
/** Secret for verifying billing webhook signatures */
export const BILLING_WEBHOOK_SECRET = env.BILLING_WEBHOOK_SECRET;
/** Billing/entitlements service base URL */
export const BILLING_BASE_URL = env.BILLING_BASE_URL;
/** Service API key for Aether (balance and entitlement reads) */
export const BILLING_SERVICE_API_KEY = env.BILLING_SERVICE_API_KEY;
/** Authorization PDP API URL */
export const AUTHZ_API_URL = env.AUTHZ_API_URL;
/** Enable authorization checks */
export const AUTHZ_ENABLED = env.AUTHZ_ENABLED;
/** Protect GraphQL routes (require authentication) */
export const PROTECT_ROUTES = env.PROTECT_ROUTES;
/** Vortex event streaming API URL */
export const VORTEX_API_URL = env.VORTEX_API_URL;
/** Vortex event streaming API key */
export const VORTEX_API_KEY = env.VORTEX_API_KEY;
/** Shared secret for service-to-service auth */
export const INTERNAL_SERVICE_KEY = env.INTERNAL_SERVICE_KEY;
/** Organization ID for service-key authenticated requests */
export const SERVICE_ORGANIZATION_ID = env.SERVICE_ORGANIZATION_ID;
/**
 * Omni platform GraphQL API (omni-api), the authoritative fleet-wide consent
 * ledger. Facet forwards each AI-training opt-in change the user makes in Studio
 * here, so the decision is recorded centrally and reflected everywhere (e.g. the
 * account hub's preference center). Optional: unset (local/dev) simply skips the
 * forward, and the local capture-gate still works
 */
export const OMNI_API_URL = env.OMNI_API_URL;
/**
 * Shared secret for verifying Vortex deliveries of `platform.consent.changed`,
 * so a withdrawal made on another surface (e.g. the account hub) erases this
 * user's stored samples here too. Must equal the hmacSecret on the Vortex
 * subscription. Unset: the receiver refuses every delivery (cannot verify), and
 * a boot warning is logged
 */
export const CONSENT_WEBHOOK_SECRET = env.CONSENT_WEBHOOK_SECRET;

export const isDevEnv = NODE_ENV === "development",
  isProdEnv = NODE_ENV === "production",
  protectRoutes = PROTECT_ROUTES === "true";

if (!GRAPHQL_MAX_COMPLEXITY_COST)
  console.warn(
    "GRAPHQL_MAX_COMPLEXITY_COST not set, using the default query cost limit",
  );

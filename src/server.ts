import { readFileSync } from "node:fs";

import { cors } from "@elysiajs/cors";
import { yoga } from "@elysiajs/graphql-yoga";
import { useOpenTelemetry } from "@envelop/opentelemetry";
import { useParserCache } from "@envelop/parser-cache";
import { useValidationCache } from "@envelop/validation-cache";
import { useDisableIntrospection } from "@graphql-yoga/plugin-disable-introspection";
import { trace } from "@opentelemetry/api";
import { sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { schema } from "generated/graphql/schema.executable";
import { useGrafast } from "grafast/envelop";
import webhooks from "webhooks";

import { authenticateUser } from "lib/auth/authenticateUser";
import {
  createCardOfferResolver,
  createFundingResolver,
  createTierResolver,
} from "lib/billing/facetBilling";
import { createGenerationChargeStore } from "lib/billing/generationChargeStore";
import { createGenerationRefunds } from "lib/billing/generationRefunds";
import { createDbRefundBudget } from "lib/billing/refundBudget";
import { getAiConfig } from "lib/config/ai.config";
import appConfig from "lib/config/app.config";
import {
  BILLING_BASE_URL,
  BILLING_SERVICE_API_KEY,
  OMNI_API_URL,
  PORT,
  corsAllowedOrigins,
  isDevEnv,
  isProdEnv,
} from "lib/config/env.config";
import { createRateLimiter } from "lib/cost/rateLimit";
import { createDrizzleSpendBreaker } from "lib/cost/spendBreaker.drizzle";
import { dbPool, pgPool } from "lib/db";
import ensureDatabase from "lib/db/ensureDatabase";
import errorHandler from "lib/errors/errorHandler";
import createGraphqlContext from "lib/graphql/createGraphqlContext";
import { armorPlugin, createAuthenticationPlugin } from "lib/graphql/plugins";
import { createGenerationJobStore } from "lib/jobs/generationJobStore";
import { createGenerationWorker } from "lib/jobs/generationWorker";
import { createUserTokenHandoff } from "lib/jobs/userTokenHandoff";
import describeError from "lib/logging/describeError";
import safeYogaLogger from "lib/logging/safeYogaLogger";
import { createPlatformConsentClient } from "lib/platform/consentClient";
import { billing, events } from "lib/providers";
import { refundingRateLimit } from "lib/rateLimit/refundingRateLimit";
import { createCapabilitiesRoute } from "lib/routes/capabilities";
import { rateLimitKey } from "lib/routes/clientIp";
import { createConsentRoute } from "lib/routes/consent";
import { createCritiqueRoute } from "lib/routes/critique";
import { createDispositionRoute } from "lib/routes/disposition";
import { createGenerateRoute } from "lib/routes/generate";
import { createGenerationsRoute } from "lib/routes/generations";
import { createImportRoute } from "lib/routes/import";
import { callSynapse } from "lib/synapse/client";
import { createFacetProvisioner } from "lib/synapse/provisioner";

const commit = (() => {
  try {
    return readFileSync("/app/.git-sha", "utf-8").trim();
  } catch {
    return "unknown";
  }
})();

// ensure database exists before starting
// Phase A has no DB-backed behavior, so a missing database must not block boot
// (the AI gateway and BYOK still work). The DB is wired for real in Phase C
try {
  await ensureDatabase();
} catch (err) {
  console.warn(
    `[startup] database unavailable, DB-backed features disabled: ${describeError(err)}`,
  );
}

// AI gateway singletons.
// Managed AI is billed by the Synapse gateway: each managed call uses a
// product-scoped key for the facet Aether app, billed to the pooled credit
// balance of the user's personal workspace, where the account hub puts a paid
// plan (the gateway refuses with 402 before spend when it is empty).
// There is no shared managed key: without provisioning configured, the managed
// path answers 503 and BYOK keeps working. Managed AI is for paying customers
// only (402 otherwise). The global daily spend breaker is DB-backed (durable
// across instances and restarts) and is belt-and-braces for non-paying calls
// only, so it never blocks a payer. The per-IP rate limiter stays in-memory: a sliding window across
// instances needs a shared store, and the gateway's credit check plus the
// durable breaker already bound worst-case loss (see the TODO in rateLimit.ts)
const aiConfig = getAiConfig();
if (!aiConfig.managedEnabled) {
  console.warn(
    "SYNAPSE_API_URL or SYNAPSE_GATEWAY_SECRET not set, managed AI generation disabled",
  );
}
const spendBreaker = createDrizzleSpendBreaker(
  dbPool,
  aiConfig.dailySpendCeilingCents,
);
const aiRateLimiter = createRateLimiter({
  windowMs: aiConfig.rateLimitWindowMs,
  max: aiConfig.rateLimitMax,
});
// Managed AI is for paying customers only: a paid tier, or a workspace that
// bought credits (its funding). Tier, funding, and the balance /capabilities
// reports are all the personal workspace's and come from Aether; without it
// every user reads as a free non-payer, so managed AI is refused (BYOK works)
if (!BILLING_BASE_URL) {
  console.warn(
    "BILLING_BASE_URL not set, tier, funding, and credit balance disabled (managed AI refused for everyone)",
  );
} else if (!BILLING_SERVICE_API_KEY) {
  console.warn(
    "BILLING_SERVICE_API_KEY not set, Aether credit balance and funding reads will be refused (only paid tiers get managed AI)",
  );
}
const resolveTier = createTierResolver(billing);
// The shared billing provider has no funding read, so this is a small typed
// fetch against the same Aether base URL and service key. Fails closed
const resolveFunding = createFundingResolver({
  baseUrl: BILLING_BASE_URL,
  serviceApiKey: BILLING_SERVICE_API_KEY,
  onError: (reason) => console.error(`[billing] ${reason}`),
});
// Whether Aether offers card-verified free AI credits (public read), so the
// app offers "Add a card" to a refused user only while the offer is live
const resolveCardOffer = createCardOfferResolver({ baseUrl: BILLING_BASE_URL });
// Refunds for managed answers the user could not use (no code, code that does
// not parse or run, a no-op change, a result nobody received): each gateway
// charge is reversed through Aether, within the workspace's daily refund
// budget. A refused or cut-off answer keeps its charge. The charges of answers
// the app was given are kept for two days, so one whose code then fails in
// the app's kernel can still be refunded
const answerRefunds = {
  charges: createGenerationChargeStore(dbPool),
  refunds: createGenerationRefunds({
    billing,
    budget: createDbRefundBudget(dbPool),
    logFailure: (reason) => console.error(`[refunds] ${reason}`),
  }),
};
// The account-wide "Help improve Omni's AI" switch lives in the platform
// consent ledger (omni-api); Facet's toggle writes it there and stores nothing.
// Without OMNI_API_URL the toggle answers 503. The AI gateway keeps prompts and
// results only for opted-in users, read from the user token each call forwards
if (!OMNI_API_URL) {
  console.warn(
    "OMNI_API_URL not set, the AI-training setting cannot be changed from Facet",
  );
}
const platformConsent = OMNI_API_URL
  ? createPlatformConsentClient(OMNI_API_URL)
  : undefined;
// Queued generations get the user's token in process memory only (never
// stored with the job), so the gateway can honor the account's switch
const tokenHandoff = createUserTokenHandoff();
const provisioner =
  aiConfig.managedEnabled &&
  aiConfig.synapseApiUrl &&
  aiConfig.synapseGatewaySecret
    ? createFacetProvisioner({
        apiUrl: aiConfig.synapseApiUrl,
        gatewaySecret: aiConfig.synapseGatewaySecret,
      })
    : undefined;

// Background managed generation (POST /generations): jobs live in the database
// and an in-process worker runs them with bounded concurrency, so a generation
// keeps going (and its result waits) when the user closes the panel or leaves.
// Claims are replica-safe; a job is never retried after its Synapse call, and
// one left running by a dead process is failed as interrupted by the sweep.
// The worker only runs when managed AI is configured (nothing can be queued
// otherwise). A job's prompt and result are deleted on dismissal or after 24
// hours, whichever comes first
const jobStore = createGenerationJobStore(dbPool);
const generationWorker = provisioner
  ? createGenerationWorker({
      store: jobStore,
      callSynapse,
      breaker: spendBreaker,
      events,
      ...answerRefunds,
      provisioner,
      tokenHandoff,
      concurrency: aiConfig.jobWorkerConcurrency,
    })
  : undefined;
generationWorker?.start();

/**
 * Elysia server.
 */
const app = new Elysia({
  ...(isDevEnv && {
    serve: {
      // https://elysiajs.com/patterns/configuration#serve-tls
      // https://bun.sh/guides/http/tls
      // NB: Elysia (and Bun) trust the well-known CA list curated by Mozilla (https://wiki.mozilla.org/CA/Included_Certificates), but they can be customized here if needed (`tls.ca` option)
      tls: {
        certFile: "cert.pem",
        keyFile: "key.pem",
      },
    },
  }),
})
  // generic answer to unexpected errors, ahead of the rate limiter and routes
  .use(errorHandler)
  // security headers
  .onAfterHandle(({ set }) => {
    set.headers["X-Content-Type-Options"] = "nosniff";
    set.headers["X-Frame-Options"] = "DENY";
    set.headers["X-XSS-Protection"] = "1; mode=block";
    set.headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
  })
  .use(
    cors({
      origin: corsAllowedOrigins,
      methods: ["GET", "POST", "DELETE"],
    }),
  )
  // rate limiting
  .use(
    refundingRateLimit({
      max: 100,
      duration: 60_000,
      // the real client address, not the ingress's (see rateLimitKey)
      generator: (request, server) => rateLimitKey(request, server),
    }),
  )
  // health check endpoint
  .get("/health", () => ({
    status: "ok",
    timestamp: Date.now(),
    service: appConfig.name,
    commit,
  }))
  // readiness endpoint
  .get("/ready", async ({ set }) => {
    try {
      await dbPool.execute(sql`SELECT 1`);

      return {
        status: "ready",
        database: "connected",
        timestamp: Date.now(),
      };
    } catch {
      set.status = 503;

      return {
        status: "not ready",
        database: "disconnected",
        timestamp: Date.now(),
      };
    }
  })
  // AI generation gateway (the money-spending route)
  .use(
    createGenerateRoute({
      callSynapse,
      breaker: spendBreaker,
      rateLimiter: aiRateLimiter,
      authenticate: authenticateUser,
      events,
      ...answerRefunds,
      provisioner,
      resolveTier,
      resolveFunding,
    }),
  )
  // Background managed generation: the same gates as /generate, then a queued
  // job the worker runs, plus the caller's own job list, read, and dismiss
  .use(
    createGenerationsRoute({
      store: jobStore,
      breaker: spendBreaker,
      rateLimiter: aiRateLimiter,
      authenticate: authenticateUser,
      provisioner,
      resolveTier,
      resolveFunding,
      tokenHandoff,
      onEnqueued: () => generationWorker?.notify(),
    }),
  )
  // AI vision critique (a money-spending route; same gating as /generate). Grounds
  // the generation loop by scoring a render of the result against the request
  .use(
    createCritiqueRoute({
      callSynapse,
      breaker: spendBreaker,
      rateLimiter: aiRateLimiter,
      authenticate: authenticateUser,
      events,
      refunds: answerRefunds.refunds,
      provisioner,
      resolveTier,
      resolveFunding,
    }),
  )
  // Generation disposition: the human-in-the-loop signal (kept / discarded /
  // regenerated) the server cannot see on its own. Spends no money, stores
  // nothing, emits one metadata-only event correlated to the generation
  .use(
    createDispositionRoute({
      rateLimiter: aiRateLimiter,
      authenticate: authenticateUser,
      events,
    }),
  )
  // The account-wide AI-training switch: Facet's toggle is a shortcut that
  // writes the platform consent ledger with the caller's own token.
  // Authenticated (unlike disposition), spends no money, stores nothing here
  .use(
    createConsentRoute({
      authenticate: authenticateUser,
      setConsent: platformConsent?.setConsent,
    }),
  )
  // SVG/image import proxy: fetches user-supplied art by URL server-side (the
  // browser can't, cross-origin), SSRF-guarded. Spends no AI money; bounded by
  // sign-in and the per-IP limiter
  .use(
    createImportRoute({
      rateLimiter: aiRateLimiter,
      authenticate: authenticateUser,
    }),
  )
  // Client capability probe: lets the Studio show the AI panel only to users
  // who may actually use managed generation (env allowlist and a paying
  // customer), never hardcoded, with their tier and pooled credit balance, or
  // `paymentRequired` so the app can offer buy credits, upgrade, or BYOK
  .use(
    createCapabilitiesRoute({
      authenticate: authenticateUser,
      billing,
      resolveTier,
      resolveFunding,
      resolveCardOffer,
    }),
  )
  .use(webhooks)
  .use(
    yoga({
      schema,
      context: createGraphqlContext,
      graphiql: isDevEnv,
      // without the messages of the errors it masks
      logging: safeYogaLogger,
      plugins: [
        ...armorPlugin,
        createAuthenticationPlugin(),
        // disable GraphQL schema introspection in production to mitigate reverse engineering
        isProdEnv && useDisableIntrospection(),
        // Record operation names and timing only: variables, results, the
        // document, and resolver args carry secrets and personal data. The global
        // provider is passed so spans never fall back to the plugin's console
        // exporter, which prints them into the logs
        useOpenTelemetry(
          {
            variables: false,
            result: false,
            document: false,
            resolvers: false,
          },
          trace.getTracerProvider(),
        ),
        // parser and validation caches recommended for Grafast (https://grafast.org/grafast/servers#envelop)
        useParserCache(),
        useValidationCache(),
        useGrafast(),
      ],
    }),
  )
  .listen(PORT);

// biome-ignore lint/suspicious/noConsole: root logging
console.log(
  `🦊 ${appConfig.name} Elysia server running at ${app.server?.url.toString().slice(0, -1)}`,
);

// biome-ignore lint/suspicious/noConsole: root logging
console.log(
  `🧘 ${appConfig.name} GraphQL Yoga API running at ${app.server?.url}graphql`,
);

/**
 * Graceful shutdown handler.
 */
const shutdown = async (signal: string) => {
  // biome-ignore lint/suspicious/noConsole: shutdown logging
  console.log(`[Server] Received ${signal}, shutting down gracefully...`);

  // Stop accepting new connections
  app.stop();

  // Stop claiming jobs and fail this instance's in-flight ones as interrupted
  // (never silently re-run; the user retries)
  await generationWorker?.stop();

  // Close database pool
  await pgPool.end();

  // biome-ignore lint/suspicious/noConsole: shutdown logging
  console.log("[Server] Shutdown complete");
  process.exit(0);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

import { Elysia } from "elysia";

import { readBearerToken } from "lib/auth/authenticateUser";
import { chargedCall } from "lib/billing/generationRefunds";
import { getAiConfig } from "lib/config/ai.config";
import { clientIp } from "lib/routes/clientIp";
import { ERROR_CODES } from "lib/routes/errorCodes";
import {
  classifyUpstreamFailure,
  recordFreeSpend,
  resolveManagedAccess,
} from "lib/routes/managedAccess";
import { resolveGenerationId } from "lib/routes/telemetry";

import type {
  ChargedCall,
  GenerationRefunds,
} from "lib/billing/generationRefunds";
import type { RateLimiter } from "lib/cost/rateLimit";
import type { ErrorReason } from "lib/routes/errorCodes";
import type { ManagedDeps } from "lib/routes/managedAccess";
import type { GenerationEvents } from "lib/routes/telemetry";
import type { SynapseContentBlock, callSynapse } from "lib/synapse/client";

/**
 * POST /critique - a money-spending route: hand a rendered image of a generated
 * part to a vision model and ask whether it matches the user's request. This is
 * the grounding step of the render-and-critique generation loop: instead of the
 * model guessing blindly, it reacts to what its code actually produced.
 *
 * Money-safety is IDENTICAL to /generate (the same shared managed gating in
 * `managedAccess.ts`): a signed-in Omni identity, the limited-preview
 * whitelist, the paying-customer gate (402 `payment_required` for a free,
 * never-paid workspace), the belt-and-braces free-tier daily breaker, a
 * product-scoped key billed by the
 * gateway against the user's personal workspace balance (no shared-key
 * fallback), the per-IP limiter, and per-request caps. BYOK bypasses all of it
 * at zero cost to us. Keep this in lockstep with generate.ts
 */

interface CritiqueDeps extends ManagedDeps {
  callSynapse: typeof callSynapse;
  rateLimiter: RateLimiter;
  /**
   * Optional events provider for fleet AI-usage telemetry. A completed critique
   * emits `facet.generation.critiqued` with the verdict (ok, score, issue
   * count) and usage metadata only, never the prompt or code. Fire-and-forget:
   * a failure never affects the response
   */
  events?: GenerationEvents;
  /**
   * Refunds a managed verdict that could not be read, within the workspace's
   * daily refund budget. Absent turns refunds off
   */
  refunds?: GenerationRefunds;
}

/** Model calls per critique: the first verdict, and one more when it cannot be read */
const MAX_VERDICT_ATTEMPTS = 2;

/** What to tell the model when asking again after a verdict that could not be read */
const VERDICT_RETRY_NOTE =
  "Your previous answer was not a usable JSON verdict. Reply with exactly one JSON object in the format above and nothing else.";

interface CritiqueImage {
  /** Base64 (no data: prefix) of a PNG/JPEG/WebP render of the result. */
  data?: unknown;
  mediaType?: unknown;
}

interface CritiqueBody {
  prompt?: unknown;
  code?: unknown;
  image?: CritiqueImage;
  byokKey?: unknown;
  /** The generation id of the chain being critiqued, echoed from the draft. */
  generationId?: unknown;
}

/** The structured verdict returned to the client. */
interface Critique {
  ok: boolean;
  score: number;
  issues: string[];
  suggestedFix: string | null;
}

/** Generic, user-safe messages. Technical detail is logged server-side only. */
const MESSAGES = {
  badInput: "Missing prompt, code, or render image.",
  rateLimited: "Too many requests. Please slow down and try again.",
  unauthorized: "Sign in to use managed AI critique, or provide your own key.",
  reauth: "Sign in again to keep using AI generation.",
  notAllowed: "Managed AI generation is in limited preview.",
  paymentRequired:
    "AI generation uses Omni credits. Buy credits or upgrade to Pro to start, or use your own key.",
  planRequired:
    "Your plan does not include managed AI critique. Upgrade your plan, or provide your own key.",
  usageLimited:
    "You have reached your AI usage limit. Try again later or upgrade your plan, or provide your own key.",
  outOfCredits:
    "You are out of AI credits. Buy more credits to keep going, or provide your own key.",
  unavailable: "AI critique is temporarily unavailable.",
  failed: "AI critique failed. Please try again.",
} as const satisfies Partial<Record<ErrorReason, string>>;

/**
 * A user-safe error body: the human message plus a stable `code` the client
 * branches on (e.g. `payment_required` versus `out_of_credits`)
 */
const errorBody = (reason: keyof typeof MESSAGES) => ({
  error: MESSAGES[reason],
  code: ERROR_CODES[reason],
});

const ALLOWED_MEDIA = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/** Length of the base64 encoding of `bytes` bytes (padded) */
const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4;

const logFailure = (reason: string): void => {
  // biome-ignore lint/suspicious/noConsole: server-side failure log, no secrets
  console.error(`[critique] ${reason}`);
};

/** Parse the model's JSON verdict defensively; null if it is not usable. */
const parseCritique = (text: string): Critique | null => {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const ok = r.ok === true;
  const score =
    typeof r.score === "number" && Number.isFinite(r.score)
      ? Math.max(0, Math.min(1, r.score))
      : ok
        ? 1
        : 0;
  const issues = Array.isArray(r.issues)
    ? r.issues.filter((i): i is string => typeof i === "string").slice(0, 10)
    : [];
  const suggestedFix =
    typeof r.suggestedFix === "string" && r.suggestedFix.trim().length > 0
      ? r.suggestedFix
      : null;
  return { ok, score, issues, suggestedFix };
};

const CRITIQUE_SYSTEM = [
  "You are a strict reviewer of generated 3D CAD parts.",
  "You are given the user's request, the code that was generated, and a rendered image of the resulting geometry.",
  "Judge ONLY whether the rendered result matches the user's request. Be concrete and visual.",
  "Reply with exactly one JSON object and nothing else:",
  '{ "ok": boolean, "score": number (0..1), "issues": string[], "suggestedFix": string }',
  "ok is true only when the result clearly matches the request. issues are short, concrete observations.",
  "suggestedFix is one actionable sentence describing how to change the code to fix the biggest issue (empty string if ok).",
].join("\n");

export const createCritiqueRoute = (deps: CritiqueDeps) =>
  new Elysia().post("/critique", async ({ body, request, set }) => {
    const cfg = getAiConfig();
    const input = (body ?? {}) as CritiqueBody;
    const generationId = resolveGenerationId(input.generationId);

    // 1. validate inputs
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    const code = typeof input.code === "string" ? input.code : "";
    const imgData =
      typeof input.image?.data === "string" ? input.image.data : "";
    const mediaType =
      typeof input.image?.mediaType === "string"
        ? input.image.mediaType
        : "image/png";
    if (
      prompt.trim().length === 0 ||
      prompt.length > cfg.maxPromptChars ||
      code.trim().length === 0 ||
      code.length > cfg.maxCodeChars ||
      imgData.length === 0 ||
      imgData.length > base64Length(cfg.maxImageBytes) ||
      !ALLOWED_MEDIA.has(mediaType)
    ) {
      set.status = 400;
      return errorBody("badInput");
    }

    // 2. per-IP rate limit
    if (!deps.rateLimiter.allow(clientIp(request))) {
      set.status = 429;
      return errorBody("rateLimited");
    }

    // 3. managed-path gating and the product-scoped key (BYOK bypasses every
    // managed check) - mirrors generate
    const byokKey =
      typeof input.byokKey === "string" && input.byokKey.length > 0
        ? input.byokKey
        : undefined;
    const access = byokKey
      ? undefined
      : await resolveManagedAccess(deps, request, logFailure);
    if (access && !access.ok) {
      set.status = access.status;
      return errorBody(access.reason);
    }
    const grant = access?.ok ? access : undefined;
    const apiKey = byokKey ?? grant?.apiKey;
    if (!apiKey) {
      set.status = 503;
      return errorBody("unavailable");
    }
    // a signed-in user's own token rides along so the gateway can honor their
    // account's AI-training switch (never logged)
    const userToken = grant ? readBearerToken(request) : null;

    // 4. build the multimodal critique turn (text + the render)
    const content: SynapseContentBlock[] = [
      {
        type: "text",
        text: `Request:\n${prompt}\n\nGenerated code:\n${code}\n\nDoes the rendered result match the request?`,
      },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: mediaType as "image/png",
          data: imgData,
        },
      },
    ];

    // 5. call the (multimodal) model, asking once more for a verdict that
    // cannot be read; never let provider detail reach the client. Every
    // completed call whose verdict could not be read is noted with whether its
    // charge stands (a refusal or a cut-off follows from the request)
    const unread: { call: ChargedCall; stands: boolean }[] = [];
    const refund = async (reason: "generation_failed" | "answer_retried") => {
      const owed = unread.filter((entry) => !entry.stands);
      if (!grant || !deps.refunds || owed.length === 0) return;
      await deps.refunds.refund(
        grant.workspaceId,
        owed.map((entry) => entry.call),
        reason,
      );
    };

    let result: Awaited<ReturnType<typeof callSynapse>> | null = null;
    let critique: Critique | null = null;
    for (let attempt = 1; attempt <= MAX_VERDICT_ATTEMPTS; attempt++) {
      const note: SynapseContentBlock[] =
        attempt > 1 ? [{ type: "text", text: VERDICT_RETRY_NOTE }] : [];
      try {
        result = await deps.callSynapse({
          system: CRITIQUE_SYSTEM,
          messages: [{ role: "user", content: [...content, ...note] }],
          maxTokens: cfg.maxOutputTokens,
          apiKey,
          ...(userToken ? { userToken } : {}),
        });
      } catch (err) {
        logFailure(
          err instanceof Error ? err.message : "unknown upstream error",
        );
        // an unreadable first verdict is refunded when asking again fails
        await refund("generation_failed");
        const failure = grant
          ? classifyUpstreamFailure(err)
          : { status: 502, reason: "failed" as const };
        set.status = failure.status;
        return errorBody(failure.reason);
      }

      if (grant) {
        await recordFreeSpend(
          deps.breaker,
          grant,
          result.usage.costCents,
          logFailure,
        );
      }

      critique = parseCritique(result.text);
      if (critique) break;

      const refused = result.stopReason === "refusal";
      logFailure(
        refused
          ? "critic declined the request"
          : "critic returned no usable verdict",
      );
      unread.push({
        call: chargedCall(result),
        stands: refused || result.stopReason === "max_tokens",
      });
      // a refusal is not asked again
      if (refused) break;
    }

    if (!critique || !result) {
      // a verdict that never came is refunded, unless the request caused it
      await refund("generation_failed");
      set.status = 422;
      return errorBody("failed");
    }

    // a verdict discarded for the retry is refunded
    await refund("answer_retried");

    const userId = grant?.userId;
    void deps.events
      ?.emit({
        type: "facet.generation.critiqued",
        correlationId: generationId,
        data: {
          byok: Boolean(byokKey),
          userId: userId ?? null,
          model: cfg.model,
          ok: critique.ok,
          score: critique.score,
          issueCount: critique.issues.length,
          costCents: result.usage.costCents,
        },
        ...(userId ? { subject: userId } : {}),
      })
      .catch((err: unknown) => {
        logFailure(
          `event emit failed: ${
            err instanceof Error ? err.message : "unknown error"
          }`,
        );
      });

    return critique;
  });

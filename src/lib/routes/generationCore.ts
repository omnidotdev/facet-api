import { refundReturnedAnswer } from "lib/billing/answerRefunds";
import { chargedCall } from "lib/billing/generationRefunds";
import { getAiConfig } from "lib/config/ai.config";
import { logSafeError } from "lib/logging/logSafeError";
import {
  buildEditMessages,
  buildRefineMessages,
  buildRepairMessages,
  buildRetryMessages,
  buildSystemPrompt,
  retryNote,
} from "lib/prompt/facetSystemPrompt";
import {
  chargeStands,
  isRetryable,
  readAnswer,
} from "lib/routes/answerReading";
import { ERROR_CODES } from "lib/routes/errorCodes";
import {
  classifyUpstreamFailure,
  recordFreeSpend,
} from "lib/routes/managedAccess";
import { resolveGenerationId } from "lib/routes/telemetry";

import type { SpendBreaker } from "@omnidotdev/providers";
import type { AnswerRefundDeps } from "lib/billing/answerRefunds";
import type { ChargedCall } from "lib/billing/generationRefunds";
import type { GenerationJobKind } from "lib/db/schema";
import type { AnswerReading, UnusableKind } from "lib/routes/answerReading";
import type { ErrorReason } from "lib/routes/errorCodes";
import type { ManagedGrant } from "lib/routes/managedAccess";
import type { SampleStore } from "lib/routes/sampleStore";
import type { GenerationEvents } from "lib/routes/telemetry";
import type { callSynapse } from "lib/synapse/client";

/**
 * The generation itself, shared by the synchronous `POST /generate` route and
 * the background job worker so both do exactly the same thing: build the
 * grounded conversation, call Synapse, record non-paying spend, read the code
 * out of the reply (asking once more when the answer cannot be used), refund
 * what the user cannot use, emit usage telemetry, and capture a consented
 * sample. Gating (auth, payment, breaker, rate limit, caps) happens before this,
 * in the route that accepts the request
 */

/** Generic, user-safe messages. Technical detail is logged server-side only. */
export const GENERATE_MESSAGES = {
  badPrompt: "Prompt is missing or too long.",
  badReport: "Missing or invalid generation.",
  badInput: "Background generation is not available with your own key.",
  rateLimited: "Too many requests. Please slow down and try again.",
  repairLimited:
    "Too many repair attempts. Please adjust your prompt and try again.",
  tooManyJobs:
    "You already have the most generations running at once. Wait for one to finish, then try again.",
  unauthorized:
    "Sign in to use managed AI generation, or provide your own key.",
  reauth: "Sign in again to keep using AI generation.",
  notAllowed: "Managed AI generation is in limited preview.",
  notFound: "That generation was not found.",
  paymentRequired:
    "AI generation uses Omni credits. Buy credits or upgrade to Pro to start, or use your own key.",
  planRequired:
    "Your plan does not include managed AI generation. Upgrade your plan, or provide your own key.",
  usageLimited:
    "You have reached your AI usage limit. Try again later or upgrade your plan, or provide your own key.",
  outOfCredits:
    "You are out of AI credits. Buy more credits to keep generating, or provide your own key.",
  unavailable: "AI generation is temporarily unavailable.",
  interrupted: "Generation was interrupted. Try again.",
  noCode: "Could not generate valid code. Try rephrasing your request.",
  unchanged:
    "That request did not change the part. Try describing the change differently.",
  truncated:
    "That part was too complex to finish in one go. Try describing a simpler version, then add detail.",
  failed: "AI generation failed. Please try again.",
} as const satisfies Partial<Record<ErrorReason, string>>;

export type GenerateReason = keyof typeof GENERATE_MESSAGES;

/**
 * A user-safe error body: the human message plus a stable `code` the client
 * branches on (e.g. `payment_required` versus `out_of_credits`)
 */
export const errorBody = (reason: GenerateReason) => ({
  error: GENERATE_MESSAGES[reason],
  code: ERROR_CODES[reason],
});

/** The request body both generation routes accept */
export interface GenerationBody {
  prompt?: unknown;
  byokKey?: unknown;
  previous?: { code?: unknown; error?: unknown };
  /** A render-critic refine pass: prior code plus the critic's visual suggestion. */
  refine?: { code?: unknown; suggestion?: unknown };
  /**
   * An edit: the model open in the user's editor, which the prompt asks to
   * change. Kept on that edit's repairs too, so a fix still knows the request
   */
  edit?: { code?: unknown; params?: unknown };
  attempt?: unknown;
  /**
   * The generation id of the chain this call belongs to. The client echoes the
   * id from the original draft on a refine or repair re-entry so the whole loop
   * correlates in telemetry; absent on a first draft (one is minted)
   */
  generationId?: unknown;
}

/** Parameter slider values by name, as an edit sends them */
export type EditParams = Record<string, number | boolean | string>;

// How many parameter values an edit may carry, and how long a name or a text
// value may be, so the field cannot be used to smuggle a large input
const MAX_EDIT_PARAMS = 64;
const MAX_PARAM_NAME = 80;
const MAX_PARAM_TEXT = 200;

/** Read an edit's parameter values, or null when they are malformed */
const parseEditParams = (input: unknown): EditParams | null => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const entries = Object.entries(input);
  if (entries.length > MAX_EDIT_PARAMS) return null;
  const params: EditParams = {};
  for (const [name, value] of entries) {
    if (name.length === 0 || name.length > MAX_PARAM_NAME) return null;
    const ok =
      (typeof value === "number" && Number.isFinite(value)) ||
      typeof value === "boolean" ||
      (typeof value === "string" && value.length <= MAX_PARAM_TEXT);
    if (!ok) return null;
    params[name] = value;
  }
  return params;
};

/**
 * What a request does. An edit runs only in the foreground (`POST /generate`),
 * so it is not a background job kind
 */
export type GenerationKind = GenerationJobKind | "edit";

/** A validated generation request, the same whether it runs now or as a job */
export interface GenerationRequest {
  prompt: string;
  kind: GenerationKind;
  /** Prior code plus its kernel error, on a repair */
  previous?: { code: string; error: string };
  /** Prior code plus the critic's suggestion, on a refine */
  refine?: { code: string; suggestion: string };
  /**
   * The open model the prompt asks to change, on an edit and its repairs, with
   * the values its parameter sliders are set to right now
   */
  edit?: { code: string; params?: EditParams };
  attempt: number;
  generationId: string;
}

/** A request a background job can run: anything but an edit */
export type QueuedGenerationRequest = GenerationRequest & {
  kind: GenerationJobKind;
  edit?: undefined;
};

/** Whether a request can run as a background job (an edit cannot) */
export const isQueueable = (
  request: GenerationRequest,
): request is QueuedGenerationRequest =>
  request.kind !== "edit" && request.edit === undefined;

/**
 * Read a generation request from a body, or null when the prompt is missing or
 * over the cap, or an edit's code is empty or over its cap. Two mutually
 * exclusive follow-up paths extend the original user turn: a kernel-error
 * repair (prior code plus the thrown error) or a render-critic refine (prior
 * code plus a visual suggestion). Repair wins if both are somehow present,
 * since an error is the harder stop. An edit (the open model plus a requested
 * change) replaces the original user turn, and a repair of the edited code
 * keeps it
 */
export const parseGenerationRequest = (
  input: GenerationBody,
): GenerationRequest | null => {
  const cfg = getAiConfig();
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  if (prompt.trim().length === 0 || prompt.length > cfg.maxPromptChars) {
    return null;
  }

  const attempt =
    typeof input.attempt === "number" && Number.isFinite(input.attempt)
      ? input.attempt
      : 0;
  // the correlation id for this generation chain: minted on a first draft,
  // echoed by the client on a refine or repair re-entry so the whole loop
  // (draft, critique, refine) threads together in telemetry
  const generationId = resolveGenerationId(input.generationId);
  const { previous, refine } = input;

  let edit: GenerationRequest["edit"];
  if (input.edit !== undefined) {
    const code = input.edit?.code;
    if (
      typeof code !== "string" ||
      code.trim().length === 0 ||
      code.length > cfg.maxCodeChars
    ) {
      return null;
    }
    edit = { code };
    if (input.edit?.params !== undefined) {
      const params = parseEditParams(input.edit.params);
      if (!params) return null;
      if (Object.keys(params).length > 0) edit.params = params;
    }
  }

  if (
    previous &&
    typeof previous.code === "string" &&
    typeof previous.error === "string"
  ) {
    return {
      prompt,
      kind: "repair",
      previous: { code: previous.code, error: previous.error },
      ...(edit ? { edit } : {}),
      attempt,
      generationId,
    };
  }
  if (
    refine &&
    typeof refine.code === "string" &&
    typeof refine.suggestion === "string"
  ) {
    return {
      prompt,
      kind: "refine",
      refine: { code: refine.code, suggestion: refine.suggestion },
      attempt,
      generationId,
    };
  }
  if (edit) return { prompt, kind: "edit", edit, attempt, generationId };
  return { prompt, kind: "draft", attempt, generationId };
};

/** Build the grounded conversation for a request */
const buildMessages = (
  request: GenerationRequest,
): { role: "user" | "assistant"; content: string }[] => {
  // an edit opens on the user's model and the change they asked for
  const opening = request.edit
    ? buildEditMessages(request.edit.code, request.prompt, request.edit.params)
    : [{ role: "user" as const, content: request.prompt }];
  if (request.previous) {
    return [
      ...opening,
      ...buildRepairMessages(request.previous.code, request.previous.error),
    ];
  }
  if (request.refine) {
    return [
      ...opening,
      ...buildRefineMessages(request.refine.code, request.refine.suggestion),
    ];
  }
  return opening;
};

export interface GenerationCoreDeps extends AnswerRefundDeps {
  callSynapse: typeof callSynapse;
  /** Free-tier daily spend breaker; only a non-paying grant is recorded */
  breaker: SpendBreaker;
  /**
   * Optional events provider for fleet AI-usage telemetry. A successful
   * generation emits `facet.generation.completed` (usage metadata only, never
   * the prompt or code). Fire-and-forget: a failure never affects the result
   */
  events?: GenerationEvents;
  /**
   * Optional consented-sample store. A successful managed generation persists
   * the prompt and final code as AI training/eval data, but ONLY for a
   * signed-in user who has opted in (the store enforces the consent gate).
   * Fire-and-forget: a failure never affects the result
   */
  samples?: Pick<SampleStore, "capture">;
}

/** Who pays for a call: the caller's own key, or a granted managed key */
export type GenerationAuth = { byokKey: string } | { grant: ManagedGrant };

/** How a generation ended: the code, or the status and reason to report */
type GenerationOutcome =
  | { ok: true; code: string }
  | { ok: false; status: number; reason: GenerateReason };

const errorText = (err: unknown) =>
  err instanceof Error ? err.message : "unknown error";

/** Model calls per generation: the first answer, and one more when it cannot be used */
const MAX_ANSWER_ATTEMPTS = 2;

/** The model the request asks to change, so an identical answer is a no-op */
const priorCode = (request: GenerationRequest): string | undefined =>
  request.previous?.code ?? request.refine?.code ?? request.edit?.code;

/**
 * The user-safe reason for an answer that still cannot be used. Only an edit
 * the user asked for reads as unchanged; a repair or refine that changed
 * nothing simply produced no usable code
 */
const unusableReason = (
  kind: UnusableKind,
  request: GenerationRequest,
): GenerateReason => {
  if (kind === "truncated") return "truncated";
  if (kind === "unchanged" && request.kind === "edit") return "unchanged";
  return "noCode";
};

/**
 * The conversation for asking again after an unusable answer: its code shown
 * back with what is wrong, or (with no code worth showing) a note on the last
 * user turn
 */
const retryMessages = (
  messages: { role: "user" | "assistant"; content: string }[],
  reading: Extract<AnswerReading, { ok: false }>,
): { role: "user" | "assistant"; content: string }[] => {
  if (reading.code && reading.kind === "unchanged") {
    return [...messages, ...buildRetryMessages(reading.code, "unchanged")];
  }
  if (reading.code && reading.error) {
    return [
      ...messages,
      ...buildRetryMessages(reading.code, { error: reading.error }),
    ];
  }
  const note = retryNote(reading.kind === "truncated" ? "truncated" : "noCode");
  const last = messages.at(-1);
  return last?.role === "user"
    ? [
        ...messages.slice(0, -1),
        { role: "user", content: `${last.content}\n\n${note}` },
      ]
    : [...messages, { role: "user", content: note }];
};

/**
 * Run one generation. An answer that cannot be used (no code, blank code,
 * code that does not parse or never returns a shape, the model it was asked
 * to change returned as is, or code cut off at the output limit) is asked for
 * once more with a note saying what was wrong; a refusal is not. Never throws
 * for an upstream failure; the outcome carries the user-safe reason and the
 * status the synchronous route answers with.
 *
 * On the managed path every completed call is charged by the gateway, so the
 * calls the user cannot use are refunded, within the workspace's daily refund
 * budget: an answer discarded for a retry, and every call of a generation that
 * failed. A refused or cut-off answer keeps its charge, since the request
 * caused it. A repair also refunds the answer it repairs, whose code the app
 * found does not run. Real spend still counts on the free-tier breaker when a
 * charge is refunded, since the breaker caps model dollars
 */
export const runGeneration = async (
  deps: GenerationCoreDeps,
  request: GenerationRequest,
  auth: GenerationAuth,
  logFailure: (reason: string) => void,
): Promise<GenerationOutcome> => {
  const cfg = getAiConfig();
  const grant = "grant" in auth ? auth.grant : undefined;
  const byok = "byokKey" in auth;
  const apiKey = grant ? grant.apiKey : (auth as { byokKey: string }).byokKey;

  // a repair means the app ran the answer being repaired and it failed, so
  // that answer is refunded whatever this attempt brings
  const repaired =
    grant && request.previous
      ? refundReturnedAnswer(
          deps,
          {
            generationId: request.generationId,
            workspaceId: grant.workspaceId,
            code: request.previous.code,
          },
          "answer_retried",
          logFailure,
        )
      : Promise.resolve(false);

  // every completed call, and whether its charge stands (a refusal or cut-off)
  const calls: { call: ChargedCall; stands: boolean }[] = [];
  const refund = async (
    refunded: typeof calls,
    reason: "generation_failed" | "answer_retried",
  ) => {
    const owed = refunded.filter((entry) => !entry.stands);
    if (!grant || !deps.refunds || owed.length === 0) return;
    await deps.refunds.refund(
      grant.workspaceId,
      owed.map((entry) => entry.call),
      reason,
    );
  };

  const settle = async (outcome: GenerationOutcome) => {
    await repaired;
    return outcome;
  };

  let messages = buildMessages(request);
  let reading: AnswerReading | null = null;
  let result: Awaited<ReturnType<typeof callSynapse>> | null = null;

  for (let attempt = 1; attempt <= MAX_ANSWER_ATTEMPTS; attempt++) {
    // call Synapse with the BYOK key or the product-scoped managed key (never
    // let provider detail reach the client)
    try {
      result = await deps.callSynapse({
        system: buildSystemPrompt(),
        messages,
        maxTokens: cfg.maxOutputTokens,
        apiKey,
      });
    } catch (err) {
      logFailure(err instanceof Error ? err.message : "unknown upstream error");
      // an unusable first answer is refunded when asking again fails
      await refund(calls, "generation_failed");
      // BYOK failures stay generic; a managed refusal maps the gateway status
      // (402 out of credits, 403 plan, 429 usage limit, 503 unavailable) onto
      // the user's next step
      return settle({
        ok: false,
        ...(grant
          ? classifyUpstreamFailure(err)
          : { status: 502, reason: "failed" as const }),
      });
    }

    // record non-paying spend against the breaker (real cents from the
    // gateway when reported, else the estimate; a paying customer's spend is
    // never recorded). The call already happened, so this runs even when the
    // output carries no code
    if (grant) {
      await recordFreeSpend(
        deps.breaker,
        grant,
        result.usage.costCents,
        logFailure,
      );
    }

    reading = readAnswer(result, {
      maxOutputTokens: cfg.maxOutputTokens,
      prior: priorCode(request),
    });
    if (reading.ok) break;

    logFailure(reading.detail);
    calls.push({
      call: chargedCall(result),
      stands: chargeStands(reading.kind),
    });
    if (!isRetryable(reading.kind)) break;
    messages = retryMessages(messages, reading);
  }

  if (!reading?.ok || !result) {
    // nothing usable came back: refund every call the request did not cause
    await refund(calls, "generation_failed");
    const kind = reading && !reading.ok ? reading.kind : "noCode";
    return settle({
      ok: false,
      status: 422,
      reason: unusableReason(kind, request),
    });
  }

  const { code } = reading;

  // an answer discarded for the retry is refunded; the kept one is charged,
  // and noted so it can still be refunded if the app finds it does not run
  await refund(calls, "answer_retried");
  if (grant && deps.charges) {
    await deps.charges
      .record({
        generationId: request.generationId,
        workspaceId: grant.workspaceId,
        code,
        call: chargedCall(result),
      })
      .catch((err: unknown) => {
        logFailure(`charge record failed: ${logSafeError(err)}`);
      });
  }

  // emit an AI-usage event for fleet analytics (fire-and-forget). Usage
  // metadata only, no prompt or code, and no credits: the gateway owns billing
  const userId = grant?.userId;
  void deps.events
    ?.emit({
      type: "facet.generation.completed",
      correlationId: request.generationId,
      data: {
        byok,
        userId: userId ?? null,
        model: cfg.model,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        costCents: result.usage.costCents,
        repaired: request.attempt > 0,
        refined: request.kind === "refine",
        edited: request.edit !== undefined,
      },
      ...(userId ? { subject: userId } : {}),
    })
    .catch((err: unknown) => {
      logFailure(`event emit failed: ${errorText(err)}`);
    });

  // consented eval capture: retain the prompt and final code as AI training
  // data, but ONLY for a signed-in managed user who opted in (the store
  // enforces the consent gate). A BYOK call (no `userId`) never reaches it.
  // An edit is not captured: its prompt is a change to code the sample would
  // not hold, and the consent covers prompts and the models generated from them
  if (userId && !request.edit) {
    void deps.samples
      ?.capture({
        generationId: request.generationId,
        userId,
        prompt: request.prompt,
        code,
        model: cfg.model,
      })
      .catch((err: unknown) => {
        logFailure(`sample capture failed: ${logSafeError(err)}`);
      });
  }

  return settle({ ok: true, code });
};

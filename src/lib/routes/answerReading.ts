/**
 * Read one model answer into the model code it carries, or say why it cannot
 * be used. Shared by every generation so a blank, empty, cut-off, refused,
 * malformed, or no-op answer is never handed to the app as a result (and
 * never charged as one)
 */

/**
 * Why an answer could not be used:
 * - `refused`: the model declined the request
 * - `truncated`: the answer ran past the output limit before its code finished
 * - `noCode`: no fenced code block, or a blank one (an error-only or prose reply)
 * - `malformed`: the code does not parse, or never returns a shape
 * - `unchanged`: the code is the model it was asked to change, so it does nothing
 */
export type UnusableKind =
  | "refused"
  | "truncated"
  | "noCode"
  | "malformed"
  | "unchanged";

export type AnswerReading =
  | { ok: true; code: string }
  | {
      ok: false;
      kind: UnusableKind;
      /** Server-side detail for the log, never shown to the user */
      detail: string;
      /** The code the answer carried, when it had any */
      code?: string;
      /** What is wrong with malformed code, told to the model on a retry */
      error?: string;
    };

/** The model answer fields the reading needs */
interface ModelAnswer {
  text: string;
  stopReason?: string | null;
  usage: { outputTokens: number };
}

/** Extract the first fenced code block (ts/js tagged or untagged); null if none */
const extractCode = (text: string): string | null => {
  const match = text.match(
    /```(?:ts|tsx|typescript|js|jsx|javascript)?[ \t]*\r?\n([\s\S]*?)```/,
  );
  const code = match?.[1]?.trim();
  return code ? code : null;
};

/**
 * The parse error of model code, or null when it parses. The app runs model
 * code as the body of a strict-mode function, so it is parsed exactly that
 * way here. The function is only compiled, never called, so nothing in the
 * code runs on the server
 */
export const syntaxError = (code: string): string | null => {
  try {
    new Function(`"use strict";\n${code}`);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "the code does not parse";
  }
};

/** Code compared as a model, ignoring whitespace-only differences */
const normalized = (code: string): string => code.replace(/\s+/g, " ").trim();

/** Whether answered code is the model it was asked to change */
const isUnchanged = (code: string, prior: string | undefined): boolean =>
  prior !== undefined && normalized(code) === normalized(prior);

/**
 * Read an answer. `prior` is the model the request asked to change (an edit,
 * a repair, or a refine), so code identical to it is a no-op
 */
export const readAnswer = (
  answer: ModelAnswer,
  options: { maxOutputTokens: number; prior?: string },
): AnswerReading => {
  if (answer.stopReason === "refusal") {
    return { ok: false, kind: "refused", detail: "model declined the request" };
  }

  const code = extractCode(answer.text);
  if (!code) {
    // the model's hidden thinking counts toward the output ceiling, so a
    // response that used the whole budget was cut off before its code
    // finished, which is a different fix than a model that answered without
    // code
    const truncated =
      answer.stopReason === "max_tokens" ||
      answer.usage.outputTokens >= options.maxOutputTokens;
    return truncated
      ? {
          ok: false,
          kind: "truncated",
          detail: `output truncated at the ${options.maxOutputTokens}-token ceiling`,
        }
      : {
          ok: false,
          kind: "noCode",
          detail: "model returned no fenced code block",
        };
  }

  const parseError = syntaxError(code);
  if (parseError) {
    return {
      ok: false,
      kind: "malformed",
      detail: `model code does not parse: ${parseError}`,
      code,
      error: parseError,
    };
  }

  // the app needs the model to return its shape; code with no return at all
  // can never render
  if (!/\breturn\b/.test(code)) {
    return {
      ok: false,
      kind: "malformed",
      detail: "model code never returns a shape",
      code,
      error:
        "The code never returns a shape. Its last statement must `return` the final Shape.",
    };
  }

  if (isUnchanged(code, options.prior)) {
    return {
      ok: false,
      kind: "unchanged",
      detail: "model returned the code it was given unchanged",
      code,
    };
  }

  return { ok: true, code };
};

/**
 * Whether an unusable answer's charge stands. A refusal or a cut-off follows
 * from the request (what it asked for, or how much), so the model work is
 * charged; an answer with no code, broken code, or no change is Facet's to
 * absorb
 */
export const chargeStands = (kind: UnusableKind): boolean =>
  kind === "refused" || kind === "truncated";

/** Whether asking again could help: never for a refusal */
export const isRetryable = (kind: UnusableKind): boolean => kind !== "refused";

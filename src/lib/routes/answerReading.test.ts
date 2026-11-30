import { describe, expect, test } from "bun:test";

import {
  chargeStands,
  isRetryable,
  readAnswer,
  syntaxError,
} from "./answerReading";

const MAX = 4096;
const CODE = "const part = cube(10);\nreturn part;";
const fenced = (code: string) => `\`\`\`ts\n${code}\n\`\`\``;
const answer = (
  text: string,
  extra: { stopReason?: string | null; outputTokens?: number } = {},
) => ({
  text,
  stopReason: extra.stopReason ?? "end_turn",
  usage: { outputTokens: extra.outputTokens ?? 50 },
});

describe("readAnswer", () => {
  test("reads fenced model code", () => {
    expect(readAnswer(answer(fenced(CODE)), { maxOutputTokens: MAX })).toEqual({
      ok: true,
      code: CODE,
    });
  });

  test.each([
    ["an empty reply", ""],
    ["a whitespace-only reply", "  \n\t "],
    ["a stray mark", "x"],
    ["an error-only reply", "Error: I could not build that part."],
    ["a blank fenced block", "```ts\n   \n```"],
  ])("%s has no code", (_, text) => {
    const reading = readAnswer(answer(text), { maxOutputTokens: MAX });
    expect(reading.ok).toBe(false);
    if (!reading.ok) expect(reading.kind).toBe("noCode");
  });

  test("an answer cut off at the output limit is truncated", () => {
    const cut = readAnswer(
      answer("```ts\nconst a = cube(", { stopReason: "max_tokens" }),
      {
        maxOutputTokens: MAX,
      },
    );
    expect(cut.ok).toBe(false);
    if (!cut.ok) expect(cut.kind).toBe("truncated");

    // the gateway may not report a stop reason; the token count still tells
    const counted = readAnswer(
      answer("```ts\nconst a = cube(", { stopReason: null, outputTokens: MAX }),
      { maxOutputTokens: MAX },
    );
    expect(counted.ok).toBe(false);
    if (!counted.ok) expect(counted.kind).toBe("truncated");
  });

  test("a refusal is refused, even with text", () => {
    const reading = readAnswer(
      answer("I can't help with that.", { stopReason: "refusal" }),
      { maxOutputTokens: MAX },
    );
    expect(reading.ok).toBe(false);
    if (!reading.ok) expect(reading.kind).toBe("refused");
  });

  test("code that does not parse is malformed, with the parse error for the model", () => {
    const reading = readAnswer(
      answer(fenced("const a = cube(10;\nreturn a;")),
      {
        maxOutputTokens: MAX,
      },
    );
    expect(reading.ok).toBe(false);
    if (!reading.ok) {
      expect(reading.kind).toBe("malformed");
      expect(reading.code).toContain("cube(10;");
      expect(reading.error).toBeTruthy();
    }
  });

  test("code that never returns a shape is malformed", () => {
    const reading = readAnswer(
      answer(fenced("// a cube\nconst a = cube(10);")),
      {
        maxOutputTokens: MAX,
      },
    );
    expect(reading.ok).toBe(false);
    if (!reading.ok) {
      expect(reading.kind).toBe("malformed");
      expect(reading.error).toContain("return");
    }
  });

  test("code identical to the model it was asked to change is unchanged", () => {
    const reading = readAnswer(answer(fenced(CODE)), {
      maxOutputTokens: MAX,
      // whitespace-only differences still change nothing
      prior: "const part   = cube(10);\n\n  return part;\n",
    });
    expect(reading.ok).toBe(false);
    if (!reading.ok) expect(reading.kind).toBe("unchanged");
  });

  test("a real change to the prior model is kept", () => {
    expect(
      readAnswer(answer(fenced(CODE)), {
        maxOutputTokens: MAX,
        prior: "const part = cube(5);\nreturn part;",
      }).ok,
    ).toBe(true);
  });
});

describe("syntaxError", () => {
  test("parses model code as a strict function body, top-level return included", () => {
    expect(syntaxError("return cube(10);")).toBeNull();
    expect(syntaxError("with (Math) { return cube(PI); }")).not.toBeNull();
  });

  test("never runs the code", () => {
    let ran = false;
    (globalThis as { __facetRan?: () => void }).__facetRan = () => {
      ran = true;
    };
    expect(syntaxError("globalThis.__facetRan();\nreturn 1;")).toBeNull();
    expect(ran).toBe(false);
    delete (globalThis as { __facetRan?: () => void }).__facetRan;
  });
});

describe("refund policy", () => {
  test("a refusal or a cut-off keeps its charge; the rest are refunded", () => {
    expect(chargeStands("refused")).toBe(true);
    expect(chargeStands("truncated")).toBe(true);
    expect(chargeStands("noCode")).toBe(false);
    expect(chargeStands("malformed")).toBe(false);
    expect(chargeStands("unchanged")).toBe(false);
  });

  test("only a refusal is never asked again", () => {
    expect(isRetryable("refused")).toBe(false);
    expect(isRetryable("truncated")).toBe(true);
    expect(isRetryable("noCode")).toBe(true);
  });
});

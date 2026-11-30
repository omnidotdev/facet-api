import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { getAiConfig } from "./ai.config";

const KEYS = [
  "SYNAPSE_BASE_URL",
  "SYNAPSE_API_URL",
  "SYNAPSE_GATEWAY_SECRET",
  "FACET_AI_MODEL",
  "MAX_PROMPT_CHARS",
  "MAX_OUTPUT_TOKENS",
  "DAILY_SPEND_CEILING_CENTS",
  "RATE_LIMIT_WINDOW_MS",
  "RATE_LIMIT_MAX",
] as const;

let snapshot: Record<string, string | undefined> = {};

beforeEach(() => {
  snapshot = {};
  for (const k of KEYS) {
    snapshot[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of KEYS) {
    if (snapshot[k] === undefined) delete process.env[k];
    else process.env[k] = snapshot[k];
  }
});

describe("getAiConfig", () => {
  test("boots with safe defaults and the managed path disabled when provisioning is unset", () => {
    const cfg = getAiConfig();
    expect(cfg.managedEnabled).toBe(false);
    expect(cfg.model).toBe("auto");
    expect(cfg.fallbackModel).toBe("anthropic/claude-sonnet-5-5");
    expect(cfg.maxPromptChars).toBe(2000);
    expect(cfg.maxOutputTokens).toBe(8192);
    expect(cfg.dailySpendCeilingCents).toBe(500);
    expect(cfg.maxRepairAttempts).toBe(2);
    expect(cfg.rateLimitWindowMs).toBe(60_000);
    expect(cfg.rateLimitMax).toBe(20);
  });

  test("defaults to Synapse smart routing with a concrete, rated fallback", () => {
    // The default routed model is the virtual `auto`, so Synapse picks the
    // model per request. The concrete fallback (used if the gateway refuses the
    // virtual model) must still be a provider-prefixed id with an explicit rate:
    // a bare id like "claude-sonnet-5-5" 404s at the gateway, which only accepts
    // provider-prefixed ids (e.g. anthropic/...), and the rate must not be the
    // conservative default
    const cfg = getAiConfig();
    expect(cfg.model).toBe("auto");
    expect(cfg.fallbackModel).toMatch(/^[a-z0-9-]+\/.+/);
    expect(cfg.fallbackRate).not.toEqual({
      inputCentsPerMTok: 400,
      outputCentsPerMTok: 2000,
    });
  });

  test("the default fallback is the Sonnet 5.5 replacement, never a retired model", () => {
    // Sonnet 4.5 was shut down 2026-11-30, see
    // https://platform.claude.com/docs/en/about-claude/model-deprecations
    const cfg = getAiConfig();
    expect(cfg.fallbackModel).not.toContain("claude-sonnet-4-5");
    expect(cfg.fallbackRate).toEqual({
      inputCentsPerMTok: 200,
      outputCentsPerMTok: 1000,
    });
  });

  test("rates every 5.5 model Synapse allows for Facet", () => {
    for (const [model, rate] of [
      [
        "anthropic/claude-opus-5-5",
        { inputCentsPerMTok: 400, outputCentsPerMTok: 2000 },
      ],
      [
        "anthropic/claude-sonnet-5-5",
        { inputCentsPerMTok: 200, outputCentsPerMTok: 1000 },
      ],
      [
        "anthropic/claude-haiku-5-5",
        { inputCentsPerMTok: 10, outputCentsPerMTok: 50 },
      ],
    ] as const) {
      process.env.FACET_AI_MODEL = model;
      expect(getAiConfig().rate).toEqual(rate);
    }
  });

  test("enables the managed path only when provisioning is fully configured", () => {
    process.env.SYNAPSE_API_URL = "https://api.synapse.test/";
    expect(getAiConfig().managedEnabled).toBe(false);

    process.env.SYNAPSE_GATEWAY_SECRET = "gw-secret";
    const cfg = getAiConfig();
    expect(cfg.managedEnabled).toBe(true);
    expect(cfg.synapseApiUrl).toBe("https://api.synapse.test");
  });

  test("strips a trailing slash from the base url", () => {
    process.env.SYNAPSE_BASE_URL = "https://synapse.example.com/";
    expect(getAiConfig().synapseBaseUrl).toBe("https://synapse.example.com");
  });

  test("falls back to the default for non-positive or invalid numeric env", () => {
    process.env.MAX_PROMPT_CHARS = "0";
    process.env.MAX_OUTPUT_TOKENS = "not-a-number";
    const cfg = getAiConfig();
    expect(cfg.maxPromptChars).toBe(2000);
    expect(cfg.maxOutputTokens).toBe(8192);
  });

  test("resolves the breaker estimate rate for the active model with a conservative fallback", () => {
    process.env.FACET_AI_MODEL = "anthropic/claude-haiku-4-5-20251001";
    expect(getAiConfig().rate).toEqual({
      inputCentsPerMTok: 100,
      outputCentsPerMTok: 500,
    });

    process.env.FACET_AI_MODEL = "some-unknown-model";
    expect(getAiConfig().rate).toEqual({
      inputCentsPerMTok: 400,
      outputCentsPerMTok: 2000,
    });
  });
});

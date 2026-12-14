import { describe, expect, it } from "bun:test";

import { DrizzleQueryError } from "drizzle-orm";

import { logSafeError } from "./logSafeError";

describe("logSafeError", () => {
  it("never logs a failed query's parameters", () => {
    const error = new DrizzleQueryError(
      'update "generation_job" set "result_code" = $1',
      ["cube(private_design)"],
      new Error("deadlock detected"),
    );

    const logged = logSafeError(error);

    expect(logged).toBe("failed query: deadlock detected");
    expect(logged).not.toContain("private_design");
  });

  it("names any other error by its message", () => {
    expect(logSafeError(new TypeError("boom"))).toBe("TypeError: boom");
    expect(logSafeError("thrown string")).toBe("unknown error");
  });
});

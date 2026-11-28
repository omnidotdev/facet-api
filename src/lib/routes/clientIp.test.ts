import { describe, expect, test } from "bun:test";

import { clientIp } from "./clientIp";

const req = (headers: Record<string, string>) =>
  new Request("http://test/", { headers });

describe("clientIp", () => {
  test("reads the edge's cf-connecting-ip", () => {
    expect(clientIp(req({ "cf-connecting-ip": "203.0.113.7" }))).toBe(
      "203.0.113.7",
    );
  });

  test("never trusts a client-set x-forwarded-for or x-real-ip", () => {
    expect(
      clientIp(
        req({
          "cf-connecting-ip": "203.0.113.7",
          "x-forwarded-for": "1.2.3.4",
          "x-real-ip": "5.6.7.8",
        }),
      ),
    ).toBe("203.0.113.7");
    expect(
      clientIp(req({ "x-forwarded-for": "1.2.3.4", "x-real-ip": "5.6.7.8" })),
    ).toBe("unknown");
  });
});

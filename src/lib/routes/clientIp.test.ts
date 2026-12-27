import { describe, expect, test } from "bun:test";

import { TRUSTED_PROXY_HOPS, clientIp, rateLimitKey } from "./clientIp";

const req = (headers: Record<string, string>) =>
  new Request("http://test/", { headers });

describe("clientIp", () => {
  test("trusts one proxy hop: the Fractal ingress", () => {
    expect(TRUSTED_PROXY_HOPS).toBe(1);
  });

  test("keys on the address the ingress appended", () => {
    expect(clientIp(req({ "x-forwarded-for": "203.0.113.7" }))).toBe(
      "ip:203.0.113.7",
    );
  });

  test("ignores client-written x-forwarded-for entries to the left", () => {
    expect(
      clientIp(req({ "x-forwarded-for": "1.2.3.4, 9.9.9.9, 203.0.113.7" })),
    ).toBe("ip:203.0.113.7");
  });

  test("never reads a client-set x-real-ip or cf-connecting-ip", () => {
    expect(
      clientIp(
        req({
          "x-forwarded-for": "203.0.113.7",
          "x-real-ip": "5.6.7.8",
          "cf-connecting-ip": "6.7.8.9",
        }),
      ),
    ).toBe("ip:203.0.113.7");
    expect(
      clientIp(req({ "x-real-ip": "5.6.7.8", "cf-connecting-ip": "6.7.8.9" })),
    ).toBe("ip:unknown");
  });

  test("counts an IPv6 client as its /64", () => {
    expect(
      clientIp(req({ "x-forwarded-for": "2001:db8:abcd:12:1:2:3:4" })),
    ).toBe(clientIp(req({ "x-forwarded-for": "2001:db8:abcd:12:ffff::9" })));
  });
});

describe("rateLimitKey", () => {
  const server = (address: string | null) => ({
    requestIP: () => (address ? { address } : null),
  });
  const ingress = server("10.0.0.12");

  test("keys on the address the ingress appended, not the ingress's own", () => {
    expect(
      rateLimitKey(req({ "x-forwarded-for": "203.0.113.7" }), ingress),
    ).toBe("ip:203.0.113.7");
  });

  test("ignores forged entries to the left, x-real-ip and cf-connecting-ip", () => {
    expect(
      rateLimitKey(
        req({
          "x-forwarded-for": "198.51.100.1, 203.0.113.7",
          "x-real-ip": "10.9.9.9",
          "cf-connecting-ip": "10.9.9.8",
        }),
        ingress,
      ),
    ).toBe("ip:203.0.113.7");
  });

  test("gives separate clients behind the same ingress separate buckets", () => {
    expect(
      rateLimitKey(req({ "x-forwarded-for": "203.0.113.7" }), ingress),
    ).not.toBe(
      rateLimitKey(req({ "x-forwarded-for": "203.0.113.8" }), ingress),
    );
  });

  test("an in-cluster call keys on its socket address", () => {
    expect(rateLimitKey(req({}), server("10.1.2.3"))).toBe("ip:10.1.2.3");
    expect(rateLimitKey(req({}), null)).toBe("ip:unknown");
  });
});

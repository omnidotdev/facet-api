import { describe, expect, test } from "bun:test";

import { createUserTokenHandoff } from "./userTokenHandoff";

/** A handoff on a hand-driven clock */
const makeHandoff = (options: { ttlMs?: number; maxEntries?: number } = {}) => {
  let clock = 1_000;
  const handoff = createUserTokenHandoff({ ...options, now: () => clock });
  return {
    handoff,
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

describe("createUserTokenHandoff", () => {
  test("hands a job's token to the worker once", () => {
    const { handoff } = makeHandoff();
    handoff.put("job-1", "tok-1");

    expect(handoff.take("job-1")).toBe("tok-1");
    expect(handoff.take("job-1")).toBeUndefined();
  });

  test("has nothing for a job it never saw", () => {
    const { handoff } = makeHandoff();
    expect(handoff.take("job-unknown")).toBeUndefined();
  });

  test("keeps tokens apart per job", () => {
    const { handoff } = makeHandoff();
    handoff.put("job-1", "tok-1");
    handoff.put("job-2", "tok-2");

    expect(handoff.take("job-2")).toBe("tok-2");
    expect(handoff.take("job-1")).toBe("tok-1");
  });

  test("a token past its TTL is gone", () => {
    const { handoff, advance } = makeHandoff({ ttlMs: 10_000 });
    handoff.put("job-1", "tok-1");

    advance(10_000);
    expect(handoff.take("job-1")).toBeUndefined();
  });

  test("a token within its TTL is still handed over", () => {
    const { handoff, advance } = makeHandoff({ ttlMs: 10_000 });
    handoff.put("job-1", "tok-1");

    advance(9_999);
    expect(handoff.take("job-1")).toBe("tok-1");
  });

  test("expired tokens are purged on the next put, freeing room", () => {
    const { handoff, advance } = makeHandoff({ ttlMs: 10_000, maxEntries: 2 });
    handoff.put("job-1", "tok-1");
    handoff.put("job-2", "tok-2");

    advance(10_000);
    handoff.put("job-3", "tok-3");
    handoff.put("job-4", "tok-4");

    expect(handoff.take("job-3")).toBe("tok-3");
    expect(handoff.take("job-4")).toBe("tok-4");
  });

  test("past the size bound the oldest token is evicted", () => {
    const { handoff } = makeHandoff({ maxEntries: 2 });
    handoff.put("job-1", "tok-1");
    handoff.put("job-2", "tok-2");
    handoff.put("job-3", "tok-3");

    expect(handoff.take("job-1")).toBeUndefined();
    expect(handoff.take("job-2")).toBe("tok-2");
    expect(handoff.take("job-3")).toBe("tok-3");
  });

  test("putting a job again replaces its token and its place in line", () => {
    const { handoff } = makeHandoff({ maxEntries: 2 });
    handoff.put("job-1", "tok-old");
    handoff.put("job-2", "tok-2");
    handoff.put("job-1", "tok-new");
    handoff.put("job-3", "tok-3");

    // job-2 was the oldest once job-1 was refreshed
    expect(handoff.take("job-2")).toBeUndefined();
    expect(handoff.take("job-1")).toBe("tok-new");
    expect(handoff.take("job-3")).toBe("tok-3");
  });
});

import { describe, expect, it, mock } from "bun:test";

import { EnvelopArmor } from "@escape.tech/graphql-armor";
import { createSchema, createYoga } from "graphql-yoga";

import armorPlugin, {
  DEFAULT_MAX_COST,
  armorConfig,
  resolveMaxCost,
} from "./armor.plugin";

const schema = createSchema({
  typeDefs: /* GraphQL */ `
    type Node {
      a: String
      b: String
      c: String
      d: String
      e: String
      f: String
      g: String
      h: String
      child: Node
      children(first: Int): [Node]
    }

    type Query {
      node: Node
    }
  `,
  resolvers: { Query: { node: () => null } },
});

/** Run a query through the given armor plugins, returning its error messages */
const errorsFor = async (plugins: typeof armorPlugin, query: string) => {
  const yoga = createYoga({ schema, plugins, maskedErrors: false });
  const response = await yoga.fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const body = (await response.json()) as {
    errors?: { message: string }[];
  };
  return (body.errors ?? []).map((e) => e.message);
};

// exercise the shipped cost settings under a 1000 limit, above the default
// (deep test queries then stay under the cost limit, so the depth limit is
// what refuses them)
const { plugins: limitedArmorPlugin } = new EnvelopArmor({
  ...armorConfig,
  costLimit: { ...armorConfig.costLimit, maxCost: 1000 },
}).protect();

describe("armor cost limit", () => {
  it("prices a selection written with fragments like the same selection inlined", async () => {
    // scores ~2300 when each spread counts as an extra nesting level (over a
    // 1000 limit), and ~640 flattened
    const query = /* GraphQL */ `
      query Fragments {
        node {
          children(first: 10) {
            ...Outer
          }
        }
      }
      fragment Outer on Node {
        a b c d e f g h
        child {
          ...Inner
        }
      }
      fragment Inner on Node {
        a b c d e f g h
      }
    `;

    expect(await errorsFor(limitedArmorPlugin, query)).toEqual([]);
  });

  it("still rejects a query whose real cost is over the limit", async () => {
    const errors = await errorsFor(
      limitedArmorPlugin,
      "{ node { children(first: 500) { a b c } } }",
    );

    expect(errors.some((m) => m.includes("Query Cost limit"))).toBe(true);
  });
});

describe("armor depth limit", () => {
  it("measures depth through fragments like the same selection inlined", async () => {
    // five levels of real nesting; each spread used to add a level, which put
    // this at 16, over the depth limit of 10
    const query = /* GraphQL */ `
      query Deep {
        node { ...L1 }
      }
      fragment L1 on Node { child { ...L2 } }
      fragment L2 on Node { child { ...L3 } }
      fragment L3 on Node { child { ...L4 } }
      fragment L4 on Node { child { ...L5 } }
      fragment L5 on Node { a }
    `;

    expect(await errorsFor(armorPlugin, query)).toEqual([]);
  });

  it("still rejects a query whose real depth is over the limit", async () => {
    const errors = await errorsFor(
      limitedArmorPlugin,
      "{ node { child { child { child { child { child { child { child { child { child { child { a } } } } } } } } } } } }",
    );

    expect(errors.some((m) => m.includes("Query depth limit"))).toBe(true);
  });
});

describe("armor default cost limit", () => {
  it("falls back to the default for a missing or malformed limit", () => {
    for (const raw of [undefined, "", "abc", "0", "-5", "Infinity"])
      expect(resolveMaxCost(raw)).toBe(DEFAULT_MAX_COST);
  });

  it("uses a configured limit", () => {
    expect(resolveMaxCost("2500")).toBe(2500);
  });

  it("refuses an over-limit query when no limit is configured", async () => {
    // load a copy of the plugin with the env var unset, as in production, then
    // restore the real env module
    const realEnv = { ...(await import("lib/config/env.config")) };

    mock.module("lib/config/env.config", () => ({
      ...realEnv,
      GRAPHQL_MAX_COMPLEXITY_COST: undefined,
    }));

    const { default: unsetArmor }: typeof import("./armor.plugin") =
      await import(`./armor.plugin?${"env-unset"}`);

    mock.module("lib/config/env.config", () => realEnv);

    const unsetYoga = createYoga({
      schema: createSchema({ typeDefs: "type Query { a: String }" }),
      plugins: unsetArmor,
      maskedErrors: false,
    });

    const messagesFor = async (query: string) => {
      const response = await unsetYoga.fetch("http://localhost/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      });
      const body = (await response.json()) as {
        errors?: { message: string }[];
      };

      return (body.errors ?? []).map((e) => e.message);
    };

    // each level spreads the next four times: few tokens, but a real
    // (flattened) cost of ~24000
    const fanOut = [
      "query FanOut { ...B1 }",
      ...[1, 2, 3, 4, 5].map(
        (i) => `fragment B${i} on Query { ${`...B${i + 1} `.repeat(4)}}`,
      ),
      "fragment B6 on Query { __typename }",
    ].join("\n");

    expect(await messagesFor("{ __typename }")).toEqual([]);
    expect(
      (await messagesFor(fanOut)).some((m) =>
        m.includes(`Query Cost limit of ${DEFAULT_MAX_COST} exceeded`),
      ),
    ).toBe(true);
  });
});

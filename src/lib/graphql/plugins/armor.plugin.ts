import { EnvelopArmor } from "@escape.tech/graphql-armor";

import { GRAPHQL_MAX_COMPLEXITY_COST, isProdEnv } from "lib/config/env.config";

/**
 * Cost limit used when GRAPHQL_MAX_COMPLEXITY_COST is unset or malformed. An
 * unset or non-numeric value must never disable the limit (it parses to NaN,
 * which every query passes), so the limit fails closed to this instead. Sized
 * at over 2x the most expensive operation facet-api's clients send (none send GraphQL today; facet-app does not use it)
 */
export const DEFAULT_MAX_COST = 400;

/**
 * Resolve the cost limit from the raw env value, falling back to the default
 * for a missing, non-numeric, or non-positive value
 */
export const resolveMaxCost = (raw: string | undefined): number => {
  const parsed = raw ? Number(raw) : Number.NaN;

  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_COST;
};

/**
 * GraphQL Armor settings, exported so tests can exercise them under a chosen
 * cost limit
 */
export const armorConfig = {
  // https://escape.tech/graphql-armor/docs/plugins/block-field-suggestions
  blockFieldSuggestion: {
    enabled: isProdEnv,
  },
  // https://escape.tech/graphql-armor/docs/plugins/max-depth
  maxDepth: {
    enabled: true,
    n: 10,
    // Measure depth through a fragment spread by the fields it selects.
    // Unflattened, every spread counts as one extra level, so a selection
    // written with fragments (the codegen norm) reads deeper than the identical
    // selection inlined, which protects nothing since inlining sidesteps it
    flattenFragments: true,
  },
  // https://escape.tech/graphql-armor/docs/plugins/cost-limit
  costLimit: {
    enabled: true,
    maxCost: resolveMaxCost(GRAPHQL_MAX_COMPLEXITY_COST),
    objectCost: 2,
    scalarCost: 1,
    depthCostFactor: 1.5,
    // Price a fragment spread as the fields it selects, at the depth they sit.
    // Unflattened, every spread counts as one extra nesting level, so a
    // selection written with fragments costs 1.5x per spread more than the
    // identical selection inlined. That surcharge protects nothing, since
    // inlining sidesteps it, and it can reject real app queries
    flattenFragments: true,
    ignoreIntrospection: true,
  },
};

/**
 * GraphQL Armor security plugin.
 * @see https://github.com/escape-technologies/graphql-armor
 */
const armor = new EnvelopArmor(armorConfig);

const { plugins: armorPlugin } = armor.protect();

export default armorPlugin;

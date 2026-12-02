import { EnvelopArmor } from "@escape.tech/graphql-armor";
import { createQueryLimitsPlugin } from "@omnidotdev/providers/graphql";

import { GRAPHQL_MAX_COMPLEXITY_COST, isProdEnv } from "lib/config/env.config";

/**
 * Cost limit used when GRAPHQL_MAX_COMPLEXITY_COST is unset or malformed, so
 * the limit fails closed instead of letting every query through. Lists are
 * priced at the rows they read (`first`/`last`, or the default page size of 100
 * when left out). 10,000 holds a page of 100 rows with ~40 fields and refuses
 * two nested lists of 100; no client in the fleet sends facet-api GraphQL
 * operations yet
 */
export const DEFAULT_MAX_COST = 10_000;

/**
 * Resolve the cost limit from the raw env value, falling back to the default
 * for a missing, non-numeric, or non-positive value
 */
export const resolveMaxCost = (raw: string | undefined): number => {
  const parsed = raw ? Number(raw) : Number.NaN;

  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_COST;
};

/** GraphQL Armor settings (the cost limit is the query limits plugin's) */
const armorConfig = {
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
  // priced by the query limits plugin below instead, which reads `first`
  // from the variables; armor's own cost limit counts a variable or omitted
  // `first` as one row
  costLimit: {
    enabled: false,
  },
};

/**
 * GraphQL Armor security plugin.
 * @see https://github.com/escape-technologies/graphql-armor
 */
const armor = new EnvelopArmor(armorConfig);

/**
 * Armor plus the query limits under a cost limit: `first`/`last` over 100 is
 * refused, a list queried with neither gets 100 rows, and an operation
 * costing more than `maxCost` (lists priced at the rows they read) is
 * refused. Exported so tests can exercise them under other limits
 */
export const armorPluginsFor = (maxCost: number) => [
  ...armor.protect().plugins,
  createQueryLimitsPlugin({
    maxCost,
    objectCost: 2,
    scalarCost: 1,
    depthCostFactor: 1.5,
  }),
];

const armorPlugin = armorPluginsFor(
  resolveMaxCost(GRAPHQL_MAX_COMPLEXITY_COST),
);

export default armorPlugin;

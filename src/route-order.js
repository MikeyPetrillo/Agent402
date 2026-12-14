// The order /api/route applies to candidates, in ONE place.
//
// routeQuery (src/x402-index.js) sorts by match score, then its `tiebreak`
// comparator: crawl health, distinct payers over the last 30 days as the
// Bazaar measures them (skipped for a local row with no measurement), cheapest
// known price, the Bazaar's curated flag, shorter slug. Every result's
// `why.tiebreaks` (an API contract field) reads this list, so it can never name
// an order the sort does not apply. A leaf module: no imports.
//
// The order is a contract field, never page prose: public pages say only that
// the router chooses among the sellers listed for the task
// (routerChoiceSentence, src/routing-proof.js; scripts/test-router-recipe-copy.js).
//
// test-route-order.js pins this list against the comparator's own source, so a
// step added to or moved in the sort without a change here fails CI.
export const ROUTE_ORDER = Object.freeze([
  { key: "score", label: "score" },
  { key: "health", label: "health" },
  { key: "bazaarPayers30d", label: "distinct payers, last 30 days (Bazaar)" },
  { key: "price", label: "cheapest known price" },
  { key: "bazaarCurated", label: "curated (Bazaar)" },
  { key: "slugLength", label: "shorter slug" },
]);

/** The labels in sort order, as `why.tiebreaks` publishes them. */
export function routeTiebreakLabels() {
  return ROUTE_ORDER.map((o) => o.label);
}

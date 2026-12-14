// The repeat-use tools: the routes a buyer's software calls on a schedule
// (a bot's polling cycle, an agent's every turn), named one by one. Three
// rules read this list:
//
//   - their answers never change shape in place: each published example's
//     field set is pinned (scripts/repeat-use-shapes.json), and a change to
//     it ships as a new versioned route (scripts/test-repeat-use-shapes.js);
//   - a scheduled paid check buys each one once a day and pages one fixed-text
//     issue when an answer comes back degraded (scripts/repeat-use-check.js,
//     .github/workflows/repeat-use-check.yml);
//   - their 402 lists the Base accept first and the Solana accept second
//     (src/payments.js acceptsForItem), every other accept after them in the
//     order it always had.
//
// A slug joins by being added here; scripts/test-repeat-use-shapes.js --write
// then pins its example. A slug leaves only with an owner decision, never to
// let a shape change through.

export const REPEAT_USE_SLUGS = Object.freeze([
  // Perpetuals: funding, open interest, basis, book and candles, polled per cycle.
  "perp-markets", "perp-funding", "perp-funding-screener", "perp-open-interest",
  "perp-klines", "perp-orderbook", "perp-basis",
  // The decision-ready signal over the perp legs (src/tools/signal-feed-kit.js).
  "perp-signal",
  // Onchain SQL, run in bursts by analytics loops, and its lean tier; the v2
  // routes give integer columns as JSON numbers (the v1 answers stay as pinned).
  "onchain-sql", "onchain-sql-lean", "onchain-sql-v2", "onchain-sql-lean-v2",
  // Crypto and token prices.
  "crypto-price", "coin-price-by-contract", "sol-price",
  // The chat tiers an agent pays on every turn.
  "v1-chat-metered", "v1-chat-nano", "v1-chat",
]);

const SET = new Set(REPEAT_USE_SLUGS);
/** Whether a catalog slug is a repeat-use tool. */
export const isRepeatUseSlug = (slug) => typeof slug === "string" && SET.has(slug);

/** The networks a repeat-use route's 402 lists first, in this order. */
export const REPEAT_USE_FIRST_NETWORKS = Object.freeze(["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);

/** Reorder a route's accepts so the plain `exact` accept on each network of
 *  REPEAT_USE_FIRST_NETWORKS comes first, in that order; every other accept
 *  keeps its relative order behind them. Nothing is added or removed. */
export function baseSolanaFirst(accepts) {
  if (!Array.isArray(accepts)) return accepts;
  const picked = new Set();
  const head = [];
  for (const net of REPEAT_USE_FIRST_NETWORKS) {
    const i = accepts.findIndex((a, k) => !picked.has(k) && a && a.scheme === "exact" && a.network === net && !a.extra?.name);
    if (i >= 0) { picked.add(i); head.push(accepts[i]); }
  }
  return [...head, ...accepts.filter((_, k) => !picked.has(k))];
}

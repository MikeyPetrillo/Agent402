// THE POLLING TOOLS MPP SESSIONS ARE OFFERED ON (a narrow named list).
//
// A session (src/mpp-sessions.js) pays many small calls from one deposit, so
// it fits the routes a buyer's software reads on a schedule: prices, perp
// legs, gas, rates and weather. A slug is on this list when all of these hold:
//
//   - it is a polling read: an answer a bot or agent asks for again every
//     cycle (the repeat-use tools of src/repeat-use-tools.js, and the market,
//     rate, gas and weather reads polled the same way);
//   - the server's own session predicate passes for it (server.js
//     mppSessionEligible: fixed price, not model-backed, not identity-bound,
//     no lasting effect, pays no outside seller, spends nothing upstream
//     before settlement, not settle-first, not long-running, not x402-EVM
//     only) and its price is at or under the per-channel cap;
//   - it does not owe back an unread share of a partial answer
//     (UNREAD_SHARE_CLASSES, src/tools/crawl-large-price.js): a session call
//     keeps its full charge, so such a tool stays on the rails that repay it.
//
// scripts/test-mpp-sessions-server.js boots the server and holds every rule
// above for every slug here, and holds that every repeat-use tool that passes
// them is listed.
//
// While MPP_SESSION_SLUGS is set, a session is offered on its slugs AND these;
// unset, every eligible route is offered one, as before. A listed slug that
// fails the predicate is simply not offered: the predicate decides, this list
// only widens the allowlist.
export const MPP_SESSION_POLLING_SLUGS = Object.freeze([
  // Crypto and token prices.
  "crypto-price", "token-price", "sol-price", "price-coingecko", "coin-price-by-contract", "token-price-history",
  // Perpetuals, centralized and onchain, and the signal over them.
  "perp-markets", "perp-funding", "perp-funding-screener", "perp-open-interest", "perp-klines", "perp-orderbook",
  "perp-basis", "perp-dexs", "perp-dex-markets", "perp-dex-limits", "rwa-perps", "perp-signal",
  // Pools, venues, rates and pegs.
  "dex-pool", "dex-pool-health", "exchange-tickers", "exchange-rates", "lending-rates", "stablecoin-peg",
  "stablecoin-depeg-watch",
  // Gas.
  "gas-estimate", "gas-snapshot", "l2-gas-comparison",
  // Currency rates.
  "fx-rate", "fx-timeseries",
  // Onchain SQL's lean tiers (v1 and v2) and its schema read.
  "onchain-sql-lean", "onchain-sql-lean-v2", "onchain-sql-schema",
  // Weather.
  "weather-current", "weather-hourly", "weather-forecast",
]);

const SET = new Set(MPP_SESSION_POLLING_SLUGS);
/** Whether a slug is on the named polling list. */
export const isMppSessionPollingSlug = (slug) => typeof slug === "string" && SET.has(slug);

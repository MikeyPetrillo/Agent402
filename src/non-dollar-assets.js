// The accepted tokens whose base units are not dollars (CASHCAT on Robinhood
// Chain, src/cashcat-accept.js). Import-free, so any reader of an amount can
// ask before it derives a dollar figure from one: none is ever derived from
// such a token's amount.
export const NON_DOLLAR_ASSETS = Object.freeze({
  "eip155:4663": Object.freeze(["0x020bfc650a365f8bb26819deaabf3e21291018b4"]),
});
/** Each such token's symbol and decimals, by lowercased address, for a reader
 *  that shows a token amount beside its dollars (src/revenue-sources.js).
 *  scripts/test-revenue-sources.js holds it equal to src/cashcat-quote.js CASHCAT. */
export const NON_DOLLAR_ASSET_META = Object.freeze({
  "0x020bfc650a365f8bb26819deaabf3e21291018b4": Object.freeze({ symbol: "CASHCAT", decimals: 18, network: "eip155:4663" }),
});
/** True when `asset` on `network` is a token whose base units are not dollars. Pure. */
export const isNonDollarAsset = (network, asset) => (NON_DOLLAR_ASSETS[String(network || "")] || []).includes(String(asset || "").toLowerCase());

// The accepted tokens a buyer can pay only through Permit2 (no EIP-3009, no
// EIP-2612): CASHCAT on Robinhood Chain and USDT on BNB Chain (a dollar token,
// src/bnb-rail.js). Every payment in such a token draws
// on the payer's Permit2 allowance as well as its balance, so the in-flight
// cover (src/inflight-cover.js) judges such a ledger on the lower of the two.
export const PERMIT2_ONLY_ASSETS = Object.freeze({ ...NON_DOLLAR_ASSETS, "eip155:56": Object.freeze(["0x55d398326f99059ff775485246999027b3197955"]) });
/** The canonical Permit2 contract (the same address on every chain). */
export const PERMIT2_CONTRACT = "0x000000000022d473030f116ddee9f6b43ac78ba3";
/** True when `asset` on `network` is paid only through Permit2. Pure. */
export const isPermit2OnlyAsset = (network, asset) => (PERMIT2_ONLY_ASSETS[String(network || "")] || []).includes(String(asset || "").toLowerCase());

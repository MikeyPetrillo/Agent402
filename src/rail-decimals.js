// How many decimals the dollar token of a payment network carries: the one
// place a raw base-unit amount is turned into dollars by its NETWORK. USDC and
// USDG are 6 on every chain we settle, USDC is 7 on Stellar, and the dollar
// tokens on BNB Chain (src/bnb-rail.js) are 18. A reader that assumed 6 there
// would book a $0.001 sale as $1,000,000,000.
//
// A token whose base units are not dollars is not read here
// (src/non-dollar-assets.js). Dependency-free.

const EVM_DECIMALS = Object.freeze({ "eip155:56": 18 });

/** Decimals of the dollar token a network's accept is priced in. */
export function railDecimals(network) {
  const n = typeof network === "string" ? network : "";
  if (n.startsWith("stellar:")) return 7;
  return Object.hasOwn(EVM_DECIMALS, n) ? EVM_DECIMALS[n] : 6;
}

/** A base-unit amount (a whole number) on a network, in dollars. The decimal
 *  string is read once, so an amount past 2 ** 53 base units (under one cent
 *  at 18 decimals) is rounded once, not twice. NaN when it is not a whole
 *  number. */
export function railUnitsToUsd(units, network) {
  return unitsToUsd(units, railDecimals(network));
}

/** The same, for a token whose decimals are already known. */
export function unitsToUsd(units, decimals) {
  const s = String(units ?? "");
  if (!/^\d+$/.test(s)) return NaN;
  const p = s.padStart(decimals + 1, "0");
  return Number(`${p.slice(0, p.length - decimals)}.${p.slice(p.length - decimals)}`);
}

// The most accepts one 402 may carry, and how a list over it is trimmed.
// Shared by the paywall builder (src/payments.js) and the Lightning entry
// added after it (src/x402-lnbtc.js), so the final header is held to it.

// Coinbase's x402 validator (POST /platform/v2/x402/validate, the check the
// Bazaar listing runs, scripts/bazaar-validate.js) refuses a 402 whose
// `accepts` list holds more than 16 items: "payment-required OpenAPI
// validation failed: accepts: maximum number of items is 16". Every route's
// list is held to it (capAccepts below; scripts/test-accepts-cap.js).
export const MAX_ACCEPTS_PER_402 = 16;

/** The plain accepts a list over the cap gives up first, in order (owner's
 *  choice, 2026-12-11): OP Mainnet's plain exact accept, which no outside buyer
 *  has used. Only when the list is still over the cap is the tail cut. */
export const CAP_DROP_FIRST = Object.freeze([{ scheme: "exact", network: "eip155:10" }]);

/** A route's accepts held to MAX_ACCEPTS_PER_402. A list over the cap first
 *  loses the accepts named in CAP_DROP_FIRST (a plain exact accept only; a
 *  Gateway batched accept, which carries extra.verifyingContract, is kept),
 *  then its tail: every
 *  optional accept is built LAST (the Gateway batched accepts, the channel,
 *  CASHCAT), so a cut keeps every plain accept a stock client takes first. */
export function capAccepts(list) {
  let out = list;
  for (const d of CAP_DROP_FIRST) {
    if (out.length <= MAX_ACCEPTS_PER_402) break;
    const i = out.findIndex((a) => a && a.scheme === d.scheme && a.network === d.network && !a.extra?.verifyingContract);
    if (i >= 0) out = [...out.slice(0, i), ...out.slice(i + 1)];
  }
  return out.length > MAX_ACCEPTS_PER_402 ? out.slice(0, MAX_ACCEPTS_PER_402) : out;
}

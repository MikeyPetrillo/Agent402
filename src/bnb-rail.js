// BNB Chain (eip155:56) as an x402 `exact` rail, off unless BNB_RAIL=on.
//
// A gated rail (src/rails.js GATED_RAILS): a runtime surface names and counts
// it only while the 402 offers it. It is counted in the hosted service's
// static text (hostedRails(), owner decision 2026-12-25), and stays outside
// RAILS until a payment has settled on it. On, it joins any
// multi-chain offer (no PAYMENT_NETWORKS edit), is settled by one facilitator
// (PayAI) and by no other, and FAILS CLOSED: it is offered only when that
// facilitator's own /supported answer lists exact on eip155:56 at boot.
//
// THE TOKENS. All have 18 DECIMALS, unlike every other dollar token this
// server settles: amounts are minted through the money parser in
// src/payments.js and read back through src/rail-decimals.js.
//   u, usd1  EIP-3009: the buyer signs a transfer and needs no BNB and no
//            approval. Their EIP-712 domains are pinned to the tokens' own
//            DOMAIN_SEPARATOR in src/evm-usdc-domain.js.
//
// BNB_PAYMENT_TOKENS names the ONE token offered (no default). Its accept is a
// regular one: on every route whose 402 carries the multi-chain offer, like
// every other chain's plain accept. READ THE ISSUER'S TERMS
// before turning a token on: those of `u` exclude U.S. persons from holding
// the token (read 2026-12-04).
//
// Exact only: the facilitator lists no `upto` and no batch settlement here.
// Dependency-free.

export const BNB_CAIP2 = "eip155:56";
export const BNB_FACILITATOR_LABEL = "PayAI";

export const BNB_TOKENS = Object.freeze({
  usd1: Object.freeze({ symbol: "USD1", asset: "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d", decimals: 18, name: "World Liberty Financial USD", version: "1" }),
  u: Object.freeze({ symbol: "U", asset: "0xcE24439F2D9C6a2289f741120FE202248B666666", decimals: 18, name: "United Stables", version: "1", notice: "its issuer's terms exclude U.S. persons and some territories from holding or receiving it; confirm they allow the receiving wallet's owner" }),
});

/** The setting: a BNB_TOKENS key, or null when it names none. */
function tokenKey(env) {
  const raw = String(env.BNB_PAYMENT_TOKENS || "").trim().toLowerCase();
  return Object.hasOwn(BNB_TOKENS, raw) ? raw : null;
}

/** The token the rail is offered in (usd1's record when the setting is
 *  refused; bnbRailEnabled is false then, so it is never offered). */
export function bnbToken(env = process.env) {
  return BNB_TOKENS[tokenKey(env) || "usd1"];
}

/** Why the switch does not turn the rail on: null when it does, "off" when it
 *  is not asked for, else the reason. */
export function bnbRailRefusal(env = process.env) {
  if (!/^on$/i.test(String(env.BNB_RAIL || "").trim())) return "off";
  if (!tokenKey(env)) return "BNB_PAYMENT_TOKENS must be u or usd1 (no default: read the issuer's terms first)";
  return null;
}
export const bnbRailEnabled = (env = process.env) => bnbRailRefusal(env) === null;

/** The JSON one accept in `token` adds to a 402, its comma and a 21-digit
 *  amount included. Counted before the Gateway batched accepts past the
 *  default networks are judged for a route's room (src/payments.js); the
 *  accept itself is never left off for that room. */
export function bnbAcceptJsonBytes(token) {
  const address = `0x${"0".repeat(40)}`;
  return 1 + JSON.stringify({ scheme: "exact", network: BNB_CAIP2, amount: "9".repeat(21), asset: address, payTo: address, maxTimeoutSeconds: 300, extra: { name: token.name, version: token.version } }).length;
}

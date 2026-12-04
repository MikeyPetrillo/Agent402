// BNB Chain (eip155:56) as an x402 `exact` rail, off unless BNB_RAIL=on.
//
// A gated rail (src/rails.js GATED_RAILS): no static copy names it, and a
// runtime surface names it only while the 402 offers it. On, it joins any
// multi-chain offer (no PAYMENT_NETWORKS edit), is settled by one facilitator
// (PayAI) and by no other, and FAILS CLOSED: it is offered only when that
// facilitator's own /supported answer lists exact on eip155:56 at boot.
//
// THE TOKENS. Both are dollar stablecoins with EIP-3009, so the buyer signs a
// transfer and needs no BNB and no approval. Both have 18 DECIMALS, unlike
// every other dollar token this server settles: amounts are minted through
// the money parser in src/payments.js and read back through
// src/rail-decimals.js. The addresses and EIP-712 domains are pinned to the
// tokens' own DOMAIN_SEPARATOR in src/evm-usdc-domain.js.
//
// ONE token is offered (BNB_PAYMENT_TOKEN), because a 402's headers have room
// for one more accept at most. Read the issuer's terms before changing it: the
// terms of `u` exclude U.S. persons from holding or receiving the token (read
// 2026-12-04), so `usd1` is the default.
//
// Exact only: the facilitator lists no `upto` and no batch settlement here.
// Dependency-free.

export const BNB_CAIP2 = "eip155:56";
export const BNB_FACILITATOR_LABEL = "PayAI";

export const BNB_TOKENS = Object.freeze({
  usd1: Object.freeze({ symbol: "USD1", asset: "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d", decimals: 18, name: "World Liberty Financial USD", version: "1" }),
  u: Object.freeze({ symbol: "U", asset: "0xcE24439F2D9C6a2289f741120FE202248B666666", decimals: 18, name: "United Stables", version: "1" }),
});
export const BNB_DEFAULT_TOKEN = "usd1";

/** The setting as written: a BNB_TOKENS key, or null when it names none. */
function tokenKey(env) {
  const raw = String(env.BNB_PAYMENT_TOKEN || "").trim().toLowerCase();
  if (!raw) return BNB_DEFAULT_TOKEN;
  return Object.hasOwn(BNB_TOKENS, raw) ? raw : null;
}

/** The token the rail is offered in (the default when the setting names none
 *  we know; bnbRailEnabled is false then, so it is never offered). */
export function bnbToken(env = process.env) {
  return BNB_TOKENS[tokenKey(env) || BNB_DEFAULT_TOKEN];
}

/** Why the switch does not turn the rail on: null when it does, "off" when it
 *  is not asked for, else the reason. */
export function bnbRailRefusal(env = process.env) {
  if (!/^on$/i.test(String(env.BNB_RAIL || "").trim())) return "off";
  if (!tokenKey(env)) return `BNB_PAYMENT_TOKEN names no known token (${Object.keys(BNB_TOKENS).join(" or ")})`;
  return null;
}
export const bnbRailEnabled = (env = process.env) => bnbRailRefusal(env) === null;

/** The JSON one BNB accept adds to a 402, rounded up (its token's EIP-712 name
 *  is long and its amount has up to 21 digits). Charged to a route's budget:
 *  a route whose listing leaves no room for it is not offered the accept. */
export const BNB_ACCEPT_JSON_BYTES = 300;

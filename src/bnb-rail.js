// BNB Chain (eip155:56) as an x402 `exact` rail, off unless BNB_RAIL=on.
//
// A gated rail (src/rails.js GATED_RAILS): no static copy names it, and a
// runtime surface names it only while the 402 offers it. On, it joins any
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
//   usdt     no EIP-3009: paid the x402 Permit2 way. The buyer first approves
//            the canonical Permit2 contract for USDT, once, in a transaction
//            paid in BNB; after that it signs each payment.
//
// BNB_PAYMENT_TOKENS names what is offered: one EIP-3009 token (no default),
// and optionally `usdt` after it ("u,usdt"). A 402's headers have room for few
// more accepts: each is added to a route only while it fits beside the
// listing, the EIP-3009 one first. READ THE ISSUER'S TERMS before turning a
// token on: those of `u` and `usdt` exclude U.S. persons from holding the token
// (read 2026-12-04).
//
// Exact only: the facilitator lists no `upto` and no batch settlement here.
// Dependency-free.

export const BNB_CAIP2 = "eip155:56";
export const BNB_FACILITATOR_LABEL = "PayAI";

export const BNB_TOKENS = Object.freeze({
  usd1: Object.freeze({ symbol: "USD1", asset: "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d", decimals: 18, name: "World Liberty Financial USD", version: "1" }),
  u: Object.freeze({ symbol: "U", asset: "0xcE24439F2D9C6a2289f741120FE202248B666666", decimals: 18, name: "United Stables", version: "1", notice: "its issuer's terms exclude U.S. persons and some territories from holding or receiving it; confirm they allow the receiving wallet's owner" }),
  usdt: Object.freeze({ symbol: "USDT", asset: "0x55d398326f99059fF775485246999027B3197955", decimals: 18, permit2: true, notice: "its issuer's terms exclude U.S. persons from holding the token" }),
});

/** The setting as a list of BNB_TOKENS keys, or null when it is not one
 *  EIP-3009 token optionally followed by a Permit2 one. */
function tokenKeys(env) {
  const list = String(env.BNB_PAYMENT_TOKENS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  const ok = list.length >= 1 && list.length <= 2 && list.every((k, i) => Object.hasOwn(BNB_TOKENS, k) && !!BNB_TOKENS[k].permit2 === (i === 1));
  return ok ? list : null;
}

/** The EIP-3009 token the rail is offered in (usd1's record when the setting is
 *  refused; bnbRailEnabled is false then, so it is never offered). */
export function bnbToken(env = process.env) {
  return BNB_TOKENS[(tokenKeys(env) || ["usd1"])[0]];
}
/** The Permit2 token offered after it, or null. */
export function bnbPermit2Token(env = process.env) {
  return BNB_TOKENS[(tokenKeys(env) || [])[1]] || null;
}

/** Why the switch does not turn the rail on: null when it does, "off" when it
 *  is not asked for, else the reason. */
export function bnbRailRefusal(env = process.env) {
  if (!/^on$/i.test(String(env.BNB_RAIL || "").trim())) return "off";
  if (!tokenKeys(env)) return "BNB_PAYMENT_TOKENS must be u or usd1, optionally followed by usdt (no default: read the issuer's terms first)";
  return null;
}
export const bnbRailEnabled = (env = process.env) => bnbRailRefusal(env) === null;

/** The JSON one accept in `token` adds to a 402, its comma and a 21-digit
 *  amount included. Charged to a route's budget: an accept the route's listing
 *  leaves no room for is not offered there. */
export function bnbAcceptJsonBytes(token) {
  const address = `0x${"0".repeat(40)}`;
  const extra = token.permit2 ? { assetTransferMethod: "permit2" } : { name: token.name, version: token.version };
  return 1 + JSON.stringify({ scheme: "exact", network: BNB_CAIP2, amount: "9".repeat(21), asset: address, payTo: address, maxTimeoutSeconds: 300, extra }).length;
}

// The routes whose effect outlives the answer, as one list with no imports, so
// a script that runs before any install (scripts/lib/keepalive-plan.js, read
// by the heartbeat and the keep-alive plan step) reads the same list the
// server does. src/hangup-forgiveness.js re-exports it and explains each
// entry; scripts/test-hangup-settlement.js and scripts/test-gateway-nanopayments.js
// check it against the booted catalog's flags (spendsOwnWallet,
// paysThirdPartySeller).
const LASTING_EFFECT_SLUGS = new Set([
  "memory-write", "memory-incr", "memory-cas", "memory-grant", "memory-revoke", "memory-remember", "memory-forget",
  "attest",
  "feedback",
  "route-execute", "route-execute-plus", "route-execute-mid", "route-execute-max", "route-execute-pro",
  "seller-payability",
  "flight-search", "flight-status",
  "decide-execute",
  // A registration that is kept and later delivered to (src/price-webhooks.js).
  "price-webhook",
  // An alert that is kept and later delivered to (src/coin-alerts.js).
  "coin-alert",
  // A policy alert that is kept, read daily and delivered to (src/policy-alerts.js).
  "policy-alert",
  // A form inbox is kept and takes posts after the answer (src/form-inbox.js).
  "form-inbox",
  // A browser session stays open after the answer, and a step's click or
  // submit acts on the remote site (src/tools/browser-session.js).
  "browser-session",
  // A testnet faucet drip is sent before the answer and spends the faucet
  // allowance this server shares with every caller (src/tools/cdp-kit.js).
  "testnet-fund",
]);
// scripts/test-lasting-effect-guard.js reads every tool kit that reaches an
// effect sink (a faucet, a mint, a send, a kept registration or store write)
// and fails a slug defined there that is neither on this list nor named in its
// reviewed list with the reason its effect ends with the answer.
export const LASTING_EFFECT_SLUG_LIST = Object.freeze([...LASTING_EFFECT_SLUGS]);

/** True for a slug whose effect outlives an undelivered answer. */
export function hasLastingEffect(slug) {
  return typeof slug === "string" && LASTING_EFFECT_SLUGS.has(slug);
}

// Access policy helpers for the facilitator's startup check and auth gate.
// Dependency-free (node:crypto only) so they are testable without the
// facilitator's own node_modules.
import { createHash, timingSafeEqual } from "node:crypto";

/**
 * A mainnet facilitator with no bearer token and no payTo allowlist settles
 * for any caller, to any payTo, with this signer paying the fees. Returns the
 * refusal message for that case (startup exits with it), or null when the
 * facilitator is gated, not on mainnet, or the operator opted in with BOTH
 * FACILITATOR_ALLOW_OPEN=1 and FACILITATOR_RELAY_ONLY=on: an open mainnet
 * facilitator runs only as a relay (relayOnlyRefusal below).
 */
export function openFacilitatorRefusal({ network, authToken, allowedPayTo, allowOpen, relayOnly = false }) {
  if (network !== "stellar:pubnet") return null;
  if (authToken || (allowedPayTo && allowedPayTo.length)) return null;
  if (allowOpen && relayOnly) return null;
  if (allowOpen) {
    return [
      "[startup] Refusing to start: FACILITATOR_ALLOW_OPEN=1 on pubnet also needs FACILITATOR_RELAY_ONLY=on.",
      "[startup] An open mainnet facilitator only relays: it submits the transfer the buyer signed,",
      "[startup] straight to the requested payTo, and never moves value from or to a wallet of its own.",
    ].join("\n");
  }
  return [
    "[startup] Refusing to start: FACILITATOR_NETWORK=pubnet with neither FACILITATOR_AUTH_TOKEN",
    "[startup] nor FACILITATOR_ALLOWED_PAYTO set would let any caller settle to any payTo with",
    "[startup] this signer paying the fees. Set one of the two. To run an intentionally open",
    "[startup] mainnet facilitator, opt in explicitly with FACILITATOR_ALLOW_OPEN=1.",
  ].join("\n");
}

/** True for FACILITATOR_RELAY_ONLY=on (on, 1, true or yes). */
export const relayOnlySwitch = (v) => /^(on|1|true|yes)$/i.test(String(v ?? "").trim());
/** A comma list of Stellar addresses, trimmed (never case-folded). */
export const addressList = (v) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/**
 * Relay-only mode (FACILITATOR_RELAY_ONLY=on): the facilitator only submits
 * a transfer the buyer signed, whose payee is the payTo the request names,
 * and never one that moves value from or to a wallet of its own. Answers the
 * refusal reason, or null when the relay may proceed:
 *   relay_payer_unknown    verification named no payer;
 *   relay_payee_mismatch   the signed transfer's payee is not the requested payTo;
 *   relay_self_transfer    payer and payee are one address;
 *   relay_own_wallet       either party is the signer or a listed own wallet;
 *   relay_party_screened   either party is on the screened list.
 * `payee` is the transfer's destination when the caller read it (the exact
 * scheme's verify already holds it to payTo); omitted, payTo stands for it.
 */
export function relayOnlyRefusal({ payer, payee = undefined, payTo, signerAddress = "", ownWallets = [], screened = [] }) {
  const p = String(payer ?? "").trim(), to = String(payTo ?? "").trim();
  const dest = payee === undefined ? to : String(payee ?? "").trim();
  if (!p) return "relay_payer_unknown";
  if (!to || dest !== to) return "relay_payee_mismatch";
  if (p === to) return "relay_self_transfer";
  const own = new Set([signerAddress, ...ownWallets].map((a) => String(a ?? "").trim()).filter(Boolean));
  if (own.has(p) || own.has(to)) return "relay_own_wallet";
  const deny = new Set(screened.map((a) => String(a ?? "").trim()).filter(Boolean));
  if (deny.has(p) || deny.has(to)) return "relay_party_screened";
  return null;
}

/**
 * Constant-time bearer token compare. Both sides are hashed to a fixed length
 * first, so neither the content nor the length of the expected token shows in
 * the timing. An empty expected token never matches.
 */
export function tokenMatches(got, expected) {
  const e = String(expected ?? "");
  if (!e) return false;
  const g = String(got ?? "");
  const a = createHash("sha256").update(g).digest();
  const b = createHash("sha256").update(e).digest();
  return timingSafeEqual(a, b) && g.length === e.length;
}

const HALT_OFF = new Set(["", "0", "false", "no", "off"]);
/** SIGNING_HALTED as the main server reads it (src/signing-halt.js): anything but an off value halts. */
export function signingHalted(env = process.env) { return !HALT_OFF.has(String(env.SIGNING_HALTED ?? "").trim().toLowerCase()); }

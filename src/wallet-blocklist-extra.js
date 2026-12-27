import { isHostedService, operatorContactText } from "./operator-identity.js";
// Wallets blocked at run time, beside WALLET_BLOCKLIST (src/payments.js
// blockedPayerFromPayload reads both). Filled by the child-safety events
// store (src/child-safety-events.js): a wallet on an event the operator
// marked reported is blocked here at once on the process that took the mark,
// and on every process at boot and on each re-read of the store (every 30 s
// with a state database, so other replicas converge), so /terms' "we block the
// wallet" holds without a variable edit. Addresses are kept in
// their normalized form (EVM lower case; base58, Stellar and Algorand case
// exact, src/payer.js normalizePayerAddress).
import { normalizePayerAddress } from "./payer.js";

const blocked = new Set();

/** Block one wallet; answers the normalized address, or null when it is not a wallet. */
export function addBlockedWallet(address) {
  const n = normalizePayerAddress(address);
  if (!n) return null;
  blocked.add(n);
  return n;
}
/** True when this normalized address is blocked here. */
export const isRuntimeBlockedWallet = (normalized) => typeof normalized === "string" && blocked.has(normalized);
/** How many wallets are blocked here (operator view). */
export const runtimeBlockedWalletCount = () => blocked.size;
/** The first of `addresses` that is blocked, by WALLET_BLOCKLIST or at run
 *  time, in normalized form; null when none is. Every rail that names a payer
 *  reads it: the x402 settle hook (src/payments.js), the Tempo relay and
 *  session screen (src/payer-screen-rails.js), Tempo direct mode
 *  (src/mpp-tempo.js) and subscriptions (src/mpp-subscriptions.js). */
export function blockedWalletAmong(addresses) {
  const raw = String(process.env.WALLET_BLOCKLIST || "").trim();
  if (!raw && blocked.size === 0) return null;
  const listed = new Set(raw ? raw.split(",").map((s) => normalizePayerAddress(s.trim())).filter(Boolean) : []);
  for (const a of Array.isArray(addresses) ? addresses : []) {
    const n = normalizePayerAddress(a);
    if (n && (listed.has(n) || blocked.has(n))) return n;
  }
  return null;
}
/** The refusal every rail gives a blocked wallet: nothing is charged. */
// The hosted service names its own terms and address; a server run by someone
// else names its own /terms and its operator's contact (src/operator-identity.js).
export const WALLET_BLOCKED_DETAIL = isHostedService()
  ? "This wallet is blocked for terms-of-service violations (see https://agent402.tools/terms). Contact help@agent402.tools."
  : `This wallet is blocked by this server's operator${process.env.BASE_URL ? ` (see ${new URL("/terms", process.env.BASE_URL).href})` : ""}. Contact ${operatorContactText()}.`;
/** Test hook. */
export function __resetRuntimeBlockedWallets() { blocked.clear(); }

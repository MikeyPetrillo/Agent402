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
/** Test hook. */
export function __resetRuntimeBlockedWallets() { blocked.clear(); }

// Is an inbound transfer a payment from an outside buyer?
//
// The scanners' shared rule (isExternalPayment, scripts/revenue-scan-solana.js)
// answers from the transfer alone: not one of our wallets, not a mint, and at
// most the per-call ceiling (MAX_CALL_USD). A larger transfer is usually
// funding (a bridge, a top-up), so the ceiling stays; but tools priced above
// it are sold too, so a larger transfer counts on PROOF that it was a
// purchase: its settlement transaction stands behind an outside sale in the
// sales ledger, for an amount that sale explains.
//
// The proof is read when a figure is read, never stored on the transfer: the
// transfer and its sale are written by different loops (and containers) in
// either order, and a sale later marked as ours stops proving anything.
//
// The sales ledger imports src/revenue-live.js, which uses this rule, so the
// lookup is handed in (src/revenue-ledger.js does it at load) instead of
// imported here. Without one, only the ceiling applies.
import { isExternalPayment } from "../scripts/revenue-scan-solana.js";

let outsideSaleUsd = () => null;
/** Give the rule its sale lookup: tx -> the dollars of the outside sale it settled, or null. */
export function setOutsideSaleLookup(fn) { outsideSaleUsd = typeof fn === "function" ? fn : () => null; }

// Outside purchases above the ceiling that settled before the sales ledger
// began (2026-07-03), each checked by hand as a buyer paying a tool's price:
// transaction hashes, separated by commas, in REVENUE_EARLIER_PURCHASES. A
// setting and not code, because a hash names its payer on chain and we never
// publish an outside buyer's. Anything later has a sale row.
const EARLIER_PURCHASES = new Set(String(process.env.REVENUE_EARLIER_PURCHASES || "").toLowerCase().split(",").map((x) => x.trim()).filter((x) => /^0x[0-9a-f]{64}$/.test(x)));

// How far above the booked price a transfer may be and still be that sale's:
// a chain's price premium was not always in the booked price. A top-up that
// shares a transaction with a small sale stays out.
const SALE_AMOUNT_SLACK = 1.25;

/** True when `tx` is proven to have settled an outside purchase of about `usd`. */
function provenPurchase(tx, usd) {
  const t = String(tx || "");
  if (!t) return false;
  const sold = Number(outsideSaleUsd(t));
  return (sold > 0 && usd <= sold * SALE_AMOUNT_SLACK) || EARLIER_PURCHASES.has(t.toLowerCase());
}

/** A transfer above the ceiling, not ours and not a mint, that settled a
 *  proven outside purchase. False for anything at or under the ceiling. */
export function isOverCapPurchase({ payer, usd, tx }, { ourWallets, maxUsd }) {
  return usd > maxUsd && isExternalPayment({ payer, usd }, { ourWallets, maxUsd: Infinity }) && provenPurchase(tx, usd);
}

/** The rule for a transfer read live: call-sized and not ours, or a proven
 *  larger purchase. */
export function isExternalInbound(row, rule) {
  return isExternalPayment(row, rule) || isOverCapPurchase(row, rule);
}

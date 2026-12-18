// The one rule for paying again after a 402 to a paid call, read by every
// script that buys (scripts/registry-listing-pass.js, scripts/refresh-bazaar.js).
//
// A 402 can name money that already moved: a settlement that confirmed late
// and is booked as owed, a transfer, a receipt. Signing a second payment then
// pays twice for one call, so a new one is signed only when the answer asks
// for it and names none of these.

/**
 * Pure: did a 402 refuse this payment uncharged and ask for a new one? True
 * only on `retry: "fresh-authorization"` with nothing in the answer naming
 * money that moved: no charge, debt, transfer or receipt of one. An answer
 * that cannot be read, or that names any of these, is false.
 */
export function wantsFreshPayment(status, text, receipt = null) {
  if (status !== 402) return false;
  let b = null;
  try { b = JSON.parse(text); } catch { return false; }
  if (!b || typeof b !== "object" || b.retry !== "fresh-authorization") return false;
  return !b.charged && !b.refundOwed && !b.refundStatusUrl && !b.transaction && !(Array.isArray(b.transactions) ? b.transactions.length : b.transactions)
    && b.reason !== "settled-refund-owed" && !receipt?.success && !receipt?.transaction;
}

/** The settlement receipt a response carries, decoded: null with none, and a
 *  receipt that does not decode reads as one that may have settled. */
export function receiptOfResponse(res) {
  const h = res?.headers?.get?.("payment-response") || res?.headers?.get?.("x-payment-response");
  if (!h) return null;
  try { return JSON.parse(Buffer.from(h, "base64").toString("utf8")) || null; } catch { return { success: true, transaction: null }; }
}

// The operator's backfill of card refunds and disputes into the sale ledger.
//
// The card payments line (cardSales in src/sales-ledger.js) leaves out a card
// charge that was fully refunded or is held or lost in a dispute, and counts
// what was kept of a partial refund. The card processor's webhook marks a
// charge from the day that rule shipped; a charge refunded or disputed before
// then carries no mark. This reads each card sale row's payment from the card
// processor (a PaymentIntent for a report or a credit pack, an invoice for a
// monitor subscription) and sets the same marks the webhook would.
//
// Read-only unless `write` is true. Idempotent: a row whose marks already
// match the processor is left alone, and a refunded total never goes down.
// Its answer is counts and dollars per kind and outcome only: no payment id,
// customer or email is ever returned, logged or thrown (a failed read is
// counted by its HTTP status alone).
import { readInvoicePayments } from "./stripe-invoice-payments.js";
import { cardSaleReversalRows, markCardChargeReversed, markCardDisputeClosed } from "./sales-ledger.js";

/** A dispute that keeps the money away from us: open (any stage) or lost. A
 *  won dispute and an inquiry closed without a chargeback do not. */
export const DISPUTE_KEPT_STATUSES = Object.freeze(["won", "warning_closed"]);
export const disputeHolds = (status) => !DISPUTE_KEPT_STATUSES.includes(String(status || ""));

const KINDS = Object.freeze(["reports", "invoices", "packs"]);
const kindOf = (row) => (row.rail === "card-prepaid" ? "packs" : row.wire === "stripe-subscription" ? "invoices" : "reports");
const cents = (usd) => Math.round(Number(usd || 0) * 100);
const usd2 = (c) => Math.round(c) / 100;

/**
 * What the card processor says of one payment: { refundedCents, fullyRefunded,
 * disputed } or null when it names no charge. `stripe` is a client from
 * newStripeClient (src/stripe-api-version.js), or a stub with the same calls.
 */
export async function readPaymentReversal(stripe, paymentId) {
  if (!paymentId.startsWith("in_")) return readIntentReversal(stripe, paymentId);
  // Every payment that paid the invoice (src/stripe-invoice-payments.js).
  const { paid } = await readInvoicePayments(stripe, paymentId);
  const each = [];
  for (const p of paid) each.push(p.pi ? await readIntentReversal(stripe, p.pi) : null);
  if (!each.length || each.some((x) => !x)) return null;
  return { refundedCents: each.reduce((n, x) => n + x.refundedCents, 0), fullyRefunded: each.every((x) => x.fullyRefunded), disputed: each.some((x) => x.disputed) };
}
async function readIntentReversal(stripe, pi) {
  const intent = await stripe.paymentIntents.retrieve(pi, { expand: ["latest_charge"] });
  const charge = intent?.latest_charge && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  if (!charge) return null;
  const disputes = await stripe.disputes.list({ payment_intent: pi, limit: 100 });
  const disputed = (disputes?.data || []).some((d) => disputeHolds(d?.status));
  return { refundedCents: Math.max(0, Number(charge.amount_refunded) || 0), fullyRefunded: charge.refunded === true, disputed };
}

const blankKind = () => ({ rows: 0, priceUsd: 0, unchanged: 0, unreadable: 0, refundedPartly: { rows: 0, refundedUsd: 0 }, refundedFully: { rows: 0, priceUsd: 0 }, disputed: { rows: 0, priceUsd: 0 }, disputeCleared: { rows: 0, priceUsd: 0 } });

/**
 * Compare every card sale row with the processor and, with `write`, set the
 * marks. Answers { write, rows, kinds: { reports, invoices, packs }, readErrors:
 * { [status]: n } }, counts and dollars only. `limit` caps the payments read.
 */
export async function backfillCardReversals({ stripe, write = false, limit = 5000, rows = null, mark = { reversed: markCardChargeReversed, disputeClosed: markCardDisputeClosed } } = {}) {
  if (!stripe) throw new Error("a card processor client is required");
  const all = rows || cardSaleReversalRows();
  // One read per payment id (two rows can name one payment).
  const byId = new Map();
  for (const r of all) { const list = byId.get(r.tx) || []; list.push(r); byId.set(r.tx, list); }
  const kinds = Object.fromEntries(KINDS.map((k) => [k, blankKind()]));
  const readErrors = {};
  let read = 0;
  for (const [id, list] of byId) {
    if (read >= limit) break;
    read += 1;
    let state = null;
    try { state = await readPaymentReversal(stripe, id); }
    catch (e) { const k = String(Number(e?.statusCode) || "error"); readErrors[k] = (readErrors[k] || 0) + 1; state = undefined; }
    for (const row of list) {
      const k = kinds[kindOf(row)];
      const priceC = cents(row.priceUsd);
      k.rows += 1; k.priceUsd = usd2(cents(k.priceUsd) + priceC);
      if (!state) { k.unreadable += 1; continue; }
      const haveRefC = cents(row.refundedUsd);
      const wantRefC = state.fullyRefunded ? priceC : Math.min(priceC, state.refundedCents);
      const refundNews = wantRefC > haveRefC;
      const haveDis = Number(row.disputed) === 1;
      const disputeNews = state.disputed && !haveDis;
      const clearNews = !state.disputed && haveDis;
      if (!refundNews && !disputeNews && !clearNews) { k.unchanged += 1; continue; }
      if (refundNews) {
        if (wantRefC >= priceC) { k.refundedFully.rows += 1; k.refundedFully.priceUsd = usd2(cents(k.refundedFully.priceUsd) + priceC); }
        else { k.refundedPartly.rows += 1; k.refundedPartly.refundedUsd = usd2(cents(k.refundedPartly.refundedUsd) + wantRefC); }
      }
      if (disputeNews) { k.disputed.rows += 1; k.disputed.priceUsd = usd2(cents(k.disputed.priceUsd) + priceC); }
      if (clearNews) { k.disputeCleared.rows += 1; k.disputeCleared.priceUsd = usd2(cents(k.disputeCleared.priceUsd) + priceC); }
    }
    if (!write || !state) continue;
    const first = list[0];
    const priceC = cents(first.priceUsd);
    const wantRefC = state.fullyRefunded ? priceC : Math.min(priceC, state.refundedCents);
    if (wantRefC > cents(first.refundedUsd)) await mark.reversed([id], { refundedUsd: usd2(state.refundedCents), fullyRefunded: state.fullyRefunded || wantRefC >= priceC });
    if (state.disputed && list.some((r) => Number(r.disputed) !== 1)) await mark.reversed([id], { disputed: true });
    if (!state.disputed && list.some((r) => Number(r.disputed) === 1)) await mark.disputeClosed([id], { won: true });
  }
  return { write: write === true, rows: all.length, payments: byId.size, paymentsRead: read, kinds, readErrors };
}

// THE UNREAD SHARE OF A PARTIAL ANSWER, owed back (a narrow named list:
// UNREAD_SHARE_CLASSES in src/tools/crawl-large-price.js).
//
// A tool on that list that answers a partial result (the funding screener's
// scan that stopped early, onchain-sql's day walk that read some of its days)
// was paid for the whole and read only part of it. The share it did not read
// goes back to the buyer by the large crawl's own rule (src/tools/
// crawl-large-kit.js), which this module generalizes:
//
//   - an x402 exact payment settled the whole price: the unread share of what
//     it paid on its chain is booked owed to the paying wallet once the
//     payment settles on a final 200 whose receipt proves the charge, one
//     `<tx>#unread` row a settlement (src/refund-ledger.js keeps it beside any
//     whole-charge debt of the same payment, so the two never exceed the
//     charge), repaid by the human-run refund job like every owed row;
//   - a prepaid-credits call is debited only the read share
//     (src/actual-charge.js, credits: true);
//   - an upto payment is settled for the read share (the same override);
//   - any other rail, a referral copy, a step of another answer and a call
//     with no payment answer the fields with nothing owed.
//
// The answer says so in fields (src/partial-answer.js: a partial answer says
// so in fields, not in a note): `unreadShare` (what was read, of how much, in
// which unit), `payment`, `owedUsd`, and while something is owed `refund:
// "owed"` and `refundStatusUrl` (the free lookup, with the transaction from
// the PAYMENT-RESPONSE receipt).
import { unreadClassOf } from "./tools/crawl-large-price.js";
import { paymentHeaderOf, payerFromPaymentResponse, payerFromRequest } from "./payer.js";
import { chargesActualSpend, setActualCharge } from "./actual-charge.js";
import { isRouteCall } from "./not-charged.js";
import { inReferralRun } from "./referral-run.js";

const REFUND_STATUS_PATH = "/api/refunds?tx={transaction}";
/** Where a buyer reads an owed refund's state. */
export const unreadRefundStatusUrl = () => `${String(process.env.BASE_URL || "").replace(/(?<!\/)\/+$/, "")}${REFUND_STATUS_PATH}`;
const usd6 = (n) => Math.round(n * 1e6) / 1e6;
/** The smallest owed amount booked: one base unit of a 6-decimal stablecoin. */
export const UNREAD_MIN_OWED_USD = 0.000001;

let bookOwed = async (row) => (await import("./refund-ledger.js")).recordRefundOwed(row);
// The charge this request settles on its own chain (the signed amount on an
// EVM rail, else the price through that chain's premium and floor).
let chargeOf = async (basePriceUsd, paymentHeader) => (await import("./paid-price.js")).ticketPriceUsd({ basePriceUsd, paymentHeader });
const onSettled = (req, fn) => { if (req && typeof req === "object") (req.__onSettled ||= []).push(fn); };

/** A catalog price string ("$0.005") as a number of USD, 0 when unreadable. */
export function listPriceUsdOf(price) {
  const n = Number(String(price ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** How this request pays: "upto", "credits", "exact" (an x402 payment whose
 *  amount the 402 fixed), or null (no payment, or a rail with no x402 header). */
export function unreadPaymentKindOf(req) {
  // A step of another answer (a bundle leg, a pack step) is handed its
  // parent's request: the parent's payment is not this tool's. A referral
  // copy settles on its own gate, which books nothing here.
  if (!isRouteCall(req) || inReferralRun()) return null;
  if (chargesActualSpend(req)) return "upto";
  if (req?.creditsSettled === true) return "credits";
  return paymentHeaderOf(req) ? "exact" : null;
}

/**
 * The unread share of a partial answer. `read` of `of` units were read (a
 * complete answer is read === of). Returns the fields to spread into the
 * answer and `apply(result)`, which names the read share's charge on a credits
 * or upto call (call it on the final answer object). On an exact payment it
 * arms the booking, which runs only on a settled final 200.
 */
export async function unreadShare(req, { slug, listPriceUsd, read, of, unit, note }) {
  const total = Math.max(0, Math.floor(Number(of) || 0));
  const done = Math.min(total, Math.max(0, Math.floor(Number(read) || 0)));
  const unreadFraction = total > 0 ? (total - done) / total : 0;
  const kind = unreadPaymentKindOf(req);
  const list = Number(listPriceUsd) || 0;
  const fields = { unreadShare: { read: done, of: total, unit: String(unit || "units"), unreadFraction: Math.round(unreadFraction * 1e4) / 1e4 }, payment: kind || "none", owedUsd: 0 };
  let apply = (result) => result;
  if (!(unreadFraction > 0) || !(list > 0) || !unreadClassOf(slug)) return { fields, apply };
  if (kind === "credits" || kind === "upto") {
    // Charged the read share only; nothing to owe back.
    const base = kind === "credits" && Number(req?.creditsPriceUsd) > 0 ? Number(req.creditsPriceUsd) : list;
    const chargedUsd = usd6(base * (1 - unreadFraction));
    fields.chargedUsd = chargedUsd;
    apply = (result) => setActualCharge(result, chargedUsd, req, { credits: kind === "credits" });
    return { fields, apply };
  }
  if (kind !== "exact") return { fields, apply };
  const header = paymentHeaderOf(req);
  let paid = list;
  try { const p = Number(await chargeOf(list, header)); if (p > 0) paid = p; } catch { /* the list price */ }
  const owedUsd = usd6(paid * unreadFraction);
  if (!(owedUsd >= UNREAD_MIN_OWED_USD)) return { fields, apply };
  fields.owedUsd = owedUsd;
  fields.refund = "owed";
  fields.refundStatusUrl = unreadRefundStatusUrl();
  const cls = unreadClassOf(slug);
  const rowNote = `${cls}: ${done} of ${total} ${fields.unreadShare.unit} read${note ? `; ${String(note).slice(0, 120)}` : ""}`;
  onSettled(req, (settledOk, res) => {
    // Only a settled final 200 whose receipt proves the charge books a row,
    // keyed `<tx>#unread` on its settlement transaction (one such row a
    // transaction: a resend, a replay or a second final books nothing more).
    if (!settledOk || res?.statusCode !== 200) return;
    const paymentResponse = String(res?.getHeader?.("payment-response") || "");
    let receipt = null;
    try { receipt = JSON.parse(Buffer.from(paymentResponse, "base64").toString("utf-8")); } catch { receipt = null; }
    if (receipt?.success !== true) { console.error(`[${slug}] unread share ($${owedUsd}) not booked: the receipt does not prove a settled charge`); return; }
    const tx = typeof receipt?.transaction === "string" && receipt.transaction.trim() ? receipt.transaction.trim() : null;
    // The settlement's own payer (the receipt, else the signed authorization), never an address the request names.
    const payer = payerFromPaymentResponse(paymentResponse) || payerFromRequest(req) || null;
    const rowText = tx ? rowNote : `${rowNote}; no transaction in the receipt`;
    Promise.resolve(bookOwed({ slug, network: receipt?.network ?? null, payer, priceUsd: owedUsd, tx, ...(tx ? { crawlPart: "unread" } : { requestId: typeof req?.debtKey === "string" ? req.debtKey : null }), httpStatus: 200, note: rowText }))
      .catch((e) => console.error(`[${slug}] unread share ($${owedUsd}) NOT booked as owed (${String(e?.message || e).slice(0, 120)}); book it by hand`));
  });
  return { fields, apply };
}

export const __test = {
  setBookOwed: (fn) => { const prev = bookOwed; bookOwed = fn; return prev; },
  setChargeOf: (fn) => { const prev = chargeOf; chargeOf = fn; return prev; },
};

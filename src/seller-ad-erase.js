// A person's seller-ad orders on an erasure request (scripts/erase-subject.js),
// decided from the stored body alone. It follows what /privacy says under
// "Sellers who advertise their own service" (src/seller-ads-copy.js), and the
// same times the daily job keeps (src/seller-ads.js):
//   - an order that was never paid is deleted, with what was kept of a payment
//     that did not go through (`payTry`). One whose payment is being confirmed
//     right now is left and named, for a second run once the payment is decided.
//     An unpaid order whose card page may still be open is deleted only after
//     that page is closed at the card processor (closeCardPage): deleted with
//     the page open, it could still be paid, and that payment would be owed
//     back (src/seller-ads.js claim). While the processor does not say the
//     page is closed, the order is left and named;
//   - an order that was paid, or a free ad that was placed, is a record
//     /privacy says is kept: the email until SELLER_AD_EMAIL_KEEP_DAYS days
//     after the ad ends (or until a refund still open then is sent and mailed
//     about), the rest ADVERTISER_RECORD_KEEP_YEARS years after it ends. What is
//     past its time is deleted here; what /privacy keeps only for an unpaid
//     order (`payTry`, the checkout's address digests) is removed;
//     every kept order is named with what is kept, why and until when.
// Orders are found by their email. A paid order whose email was already
// deleted cannot be matched to an address, and is counted so the run says so.
import { ADVERTISER_RECORD_KEEP_YEARS, SELLER_AD_EMAIL_KEEP_DAYS } from "./sponsored-switch.js";

const DAY_MS = 86_400_000;
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const ms = (v) => (typeof v === "string" ? Date.parse(v) : NaN);
const day = (t) => new Date(t).toISOString().slice(0, 10);
export const SELLER_AD_PRIVACY_SECTION = "Sellers who advertise their own service";
/** What /privacy says is kept of an order, by the field that holds it. */
const KEPT_FIELDS = [
  ["legalName", "legal name"], ["country", "country"], ["vatId", "tax number"], ["regNumber", "registration number"],
  ["url", "the site and address advertised"], ["page", "the page for people"], ["text", "the ad's words"],
  ["agreedAt", "when the terms were accepted"], ["record", "the record that proved control of the site"], ["check", "the results of our checks"],
  ["billing", "billing country and postal code"], ["pi", "payment and refund references"],
  ["invite", "the invitation it used"], ["publishAgreed", "when and to what words you agreed that we may publish its results"],
];
/** Kept only while an order is unpaid. */
const UNPAID_ONLY = [["payTry", "what was kept of a payment that did not go through"], ["holds", "the digests kept while an unpaid checkout held a place"]];
const recordEnd = (ended) => { const d = new Date(ended); d.setUTCFullYear(d.getUTCFullYear() + ADVERTISER_RECORD_KEEP_YEARS); return d.getTime(); };

/** The card page of an unpaid order that nothing stored says is closed, failed or decided: its session id, else null. It may still be payable at the card processor. */
export function openCardPage(a) {
  if (!isObj(a) || a.status !== "draft" || typeof a.sessionId !== "string" || !a.sessionId) return null;
  if (isObj(a.sessions) && Object.hasOwn(a.sessions, a.sessionId)) return null;
  return a.failedSession === a.sessionId || a.closedSession === a.sessionId ? null : a.sessionId;
}
/** A completed checkout whose payment is still being confirmed: the payment's own event decides the order. */
const confirmingNow = (a, now) => Boolean((a.payingSession && a.payingSession === a.sessionId && a.failedSession !== a.sessionId) || ms(a.payingUntil) > now);
/** The card pages to close before this person's unpaid orders are deleted: `[{ id, session }]`. */
export function subjectCardPages(ads, isSubject, { now = Date.now() } = {}) {
  const out = [];
  if (!isObj(ads)) return out;
  for (const [id, a] of Object.entries(ads)) {
    if (!isObj(a) || a.status !== "draft" || !isSubject(a.email) || confirmingNow(a, now)) continue;
    const session = openCardPage(a);
    if (session) out.push({ id, session });
  }
  return out;
}
/**
 * Close one card page at the card processor (`stripe`: a Stripe client), so nobody can pay it any more.
 * "closed" only when the processor says the page has expired; "paid" when it was paid first; "confirming" when it
 * completed and the payment is not decided; "unread" when the processor said none of these or did not answer.
 */
export async function closeCardPage(stripe, session) {
  let s = null;
  try { s = await stripe.checkout.sessions.expire(session); } catch {
    // A page that is no longer open cannot be expired: what it is now is read instead.
    try { s = await stripe.checkout.sessions.retrieve(session); } catch { return "unread"; }
  }
  if (s?.payment_status === "paid") return "paid";
  if (s?.status === "complete") return "confirming";
  return s?.status === "expired" ? "closed" : "unread";
}

/**
 * Edits `ads` (the store's `ads` map) in place for the person `isSubject(email)` names.
 * `pages`: a Map of card page (session id) to what closeCardPage said of it. With it, an unpaid order whose card page
 * may still be open is deleted only when its page reads "closed"; any other is left and listed in `pageLeft` with
 * what was read ("unread" for a page the map does not hold, such as one opened since). Without it (a dry run) such an
 * order is deleted as any other and counted in `openPages`.
 * @returns {{ drafts: number, payTries: number, expired: number, confirming: string[], noEmail: number, origins: string[],
 *   openPages: number, pagesClosed: number, pageLeft: Array<{ id: string, state: string }>,
 *   kept: Array<{ id: string, status: string, keeps: string[], why: string, until: string, email: string, erased: string[] }> }}
 */
export function eraseSubjectAds(ads, isSubject, { now = Date.now(), pages = null } = {}) {
  const out = { drafts: 0, payTries: 0, expired: 0, confirming: [], noEmail: 0, origins: [], kept: [], openPages: 0, pagesClosed: 0, pageLeft: [] };
  if (!isObj(ads)) return out;
  for (const [id, a] of Object.entries(ads)) {
    if (!isObj(a)) continue;
    if (a.status !== "draft" && !a.email) out.noEmail++;
    if (!isSubject(a.email)) continue;
    if (typeof a.origin === "string" && !out.origins.includes(a.origin)) out.origins.push(a.origin);
    if (a.status === "draft") {
      // A completed checkout whose payment is still being confirmed: the payment's own event decides the order.
      if (confirmingNow(a, now)) { out.confirming.push(id); continue; }
      const page = openCardPage(a);
      if (page && pages) {
        const state = pages.get(page) || "unread";
        if (state !== "closed") { out.pageLeft.push({ id, state }); continue; }
        out.pagesClosed++;
      } else if (page) out.openPages++;
      if (a.payTry) out.payTries++;
      delete ads[id]; out.drafts++;
      continue;
    }
    const ended = ms(a.endedAt), over = Number.isFinite(ended);
    const open = Array.isArray(a.refunds) && a.refunds.some((r) => r?.state !== "done" && r?.state !== "held");
    const mailOwed = Boolean(a.owedMail) || (Array.isArray(a.refunds) && a.refunds.some((r) => r?.owedMail));
    if (over && !open && recordEnd(ended) <= now) { delete ads[id]; out.expired++; continue; }
    const erased = [];
    for (const [f, label] of UNPAID_ONLY) if (f in a) { delete a[f]; erased.push(label); }
    let email;
    if (over && !open && !mailOwed && now - ended > SELLER_AD_EMAIL_KEEP_DAYS * DAY_MS) { delete a.email; email = "deleted now"; }
    else email = `kept until ${!over ? `${SELLER_AD_EMAIL_KEEP_DAYS} days after the ad ends` : open || mailOwed ? "its open refund is sent and we have emailed about it" : `${day(ended + SELLER_AD_EMAIL_KEEP_DAYS * DAY_MS)} (${SELLER_AD_EMAIL_KEEP_DAYS} days after the ad ended)`}`;
    out.kept.push({
      id, status: String(a.status), erased, email,
      keeps: KEPT_FIELDS.filter(([f]) => a[f] !== undefined && a[f] !== null).map(([, label]) => label),
      why: a.invite || a.free ? "our record of the ad and of what you agreed to" : "tax and accounting records",
      until: over ? `${day(recordEnd(ended))} (${ADVERTISER_RECORD_KEEP_YEARS} years after the ad ended)` : `${ADVERTISER_RECORD_KEEP_YEARS} years after the ad ends`,
    });
  }
  return out;
}

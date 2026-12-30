// stripe-subscriptions - the recurring engine. Sells
// MONITORING subscriptions (re-run a report on a cadence, alert on change) via
// Stripe Checkout in subscription mode, tracks subscribers in a durable store,
// keeps the store in sync through a signature-verified webhook, and hands
// subscribers the Stripe Customer Portal to self-manage.
//
// Design:
// - Checkout uses inline price_data with recurring:{interval:"month"}, so no
//   pre-created Price objects are needed (matches the one-shot flow).
// - Provisioning is belt-and-suspenders: the success page records the sub
//   immediately (so it works even before the webhook secret is set), AND the
//   webhook keeps status/renewals/cancellations in sync (the reliable path).
// - The webhook is only VERIFIED when STRIPE_WEBHOOK_SECRET is set; until then
//   it refuses unverified events (never trusts an unsigned body).
// - The handler reads every release of the pinned API's train: an endpoint's
//   API version is set on Stripe's side, apart from the version our own
//   requests send (src/stripe-api-version.js), and the two move at
//   different moments.
// Rollout switch = STRIPE_SECRET_KEY (same key as the one-shot checkout).
import { invoicesOfPayment, unread as unreadAs } from "./stripe-invoice-payments.js";
import { liveRefundsOf, refundRow } from "./stripe-refused.js";
import { dataRoot } from "./data-root.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { trackStoreReady, stateDbSchema, stateQuery } from "./state-db.js";
import { createDeadLetter, everyMs } from "./ledger-mirror.js";
import { rugcheckEnabled } from "./rugcheck-switch.js";
import { cleanSaleSource } from "./sale-source.js";
import { appendPeriodReceipt } from "./receipt-signing.js";
import { shared } from "./shared-limits.js";
import { assertReportSoldHere } from "./report-sale-region.js";
import { createWithConsent, autoRenewField, START_NOW_FIELD, monitorRenewalStatement, consentRecordOf } from "./checkout-consent.js";
import { checkoutTaxFields, lineTaxFields, productTaxFields } from "./checkout-tax.js";
import { cardCaseTypeOf } from "./card-case.js";
import { creditsGuards } from "./credits-guards.js";

// The monitoring products. Each subscribes to a `target` (a domain, a fund,
// etc.) and re-runs a report kind on a cadence (src/monitor-scheduler.js).
// `slug` = the paid report handler the scheduler runs; price in cents, monthly.
export const MONITOR_PRODUCTS_ALL = {
  "domain-monitor": {
    label: "Domain security monitor", price: 500, kind: "domain", slug: "domain-audit",
    inputField: "domain", inputLabel: "a domain, e.g. example.com",
    blurb: "Monthly re-audit of your domain's email auth, TLS and security headers, with an alert from the daily check when your certificate nears expiry or your config drifts.",
  },
  "filing-monitor": {
    label: "SEC filing watch", price: 500, kind: "filing", slug: "filing-report",
    inputField: "ticker", inputLabel: "a US stock ticker",
    blurb: "We check this company's SEC filings index every day and email you a fresh cited report when anything new lands, an 8-K, a 10-Q, a 10-K, a proxy or a registration statement, with the new document read and explained.",
  },
  "token-monitor": {
    label: "Solana token facts watch", price: 500, kind: "token", slug: "token-brief",
    inputField: "mint", inputLabel: "a Solana token mint address",
    blurb: "We re-check this token's mint and freeze authorities, LP lock and holder concentration every day, and email you a fresh cited brief of its on-chain facts when any of them changes.",
  },
  "fund-monitor": {
    label: "Fund 13F watch", price: 500, kind: "fund", slug: "fund-report",
    inputField: "manager", inputLabel: "a fund name, ticker, or CIK",
    blurb: "We watch this manager's SEC 13F filings and email you a fresh holdings + changes report when they file.",
  },
  "recall-monitor": {
    label: "FDA recall watch", price: 500, kind: "recall", slug: "recall-report",
    inputField: "query", inputLabel: "a drug, food, brand or device, e.g. losartan",
    blurb: "We check the FDA drug, food and device recall feeds for your term every day and email you a fresh cited report when a new recall appears.",
  },
  "insider-monitor": {
    label: "Insider flow watch", price: 500, kind: "insider", slug: "insider-report",
    inputField: "ticker", inputLabel: "a US stock ticker",
    blurb: "We watch Form 4 filings against this company every day and email you a fresh insider-flow report (buys, sells, who and how much) when a new filing lands.",
  },
  "research-monitor": {
    label: "Research question watch", price: 500, kind: "research", slug: "research",
    inputField: "query", inputLabel: "your research question",
    blurb: "Your question researched again about once a week from live sources, within the monthly report cap: a fresh, fully cited deep-research report in your inbox, so you see what changed since last time. The same report sold at /reports, run on a schedule.",
  },
  "ipo-monitor": {
    label: "IPO pipeline watch", price: 500, kind: "ipo", slug: "ipo-report",
    inputField: "keyword", inputLabel: "a keyword in the filer's name, or \"all\"",
    blurb: "A weekly digest of every IPO that priced (424B4) and every new S-1 registration on SEC EDGAR, filtered to your keyword or the whole market. Filing facts only, no guessing.",
  },
};
// What is sold today. The token watch needs the RugCheck reads
// (RUGCHECK_TOOLS=on); while they are off it takes no new subscribers, and
// existing ones stay active and are looked up in MONITOR_PRODUCTS_ALL.
export const MONITOR_PRODUCTS = Object.fromEntries(Object.entries(MONITOR_PRODUCTS_ALL).filter(([k]) => k !== "token-monitor" || rugcheckEnabled()));

// The renewal terms, one sentence, shown beside every Subscribe button on
// /monitors and above the pay button on the Stripe Checkout page, so the two
// never say different things.
export const RENEWAL_TERMS = "Renews each month until you cancel. Cancel anytime from the manage link in your monitor emails.";
// What canceling does, as the Stripe portal is set to do it (cancel at the
// end of the paid period, no proration): one sentence the welcome email, the
// thanks page and /terms all mean.
export const CANCEL_EFFECT = "Canceling keeps your subscription active until the end of the period you already paid for, and it is not renewed; there is no partial refund for the remaining days.";
// The Checkout version (custom_text.submit.message, Markdown links, at most
// 1200 characters): the same sentence, where to get a new manage link, and
// the terms.
export function renewalCheckoutMessage(baseUrl) {
  const b = String(baseUrl || "").replace(/\/+$/, "");
  let host = b;
  try { host = new URL(b).host; } catch { /* the base as given */ }
  return `${RENEWAL_TERMS} Without those emails, request a new link at [${host}/monitors](${b}/monitors#manage). [Terms of Service](${b}/terms)`;
}
// Statuses a subscriber can still manage in the portal (change the card, or
// cancel). A canceled or expired subscription has nothing left to manage.
const MANAGEABLE = new Set(["active", "trialing", "past_due", "unpaid"]);
// The billing period lives on the subscription item (older API versions put
// it on the subscription itself).
const periodEndOf = (sub) => sub?.items?.data?.[0]?.current_period_end ?? sub?.current_period_end ?? null;
// The PaymentIntent an invoice event names. Events of the current versions
// name none (src/stripe-invoice-payments.js): a refund or dispute then looks
// its invoice up (invoicesOf below).
const invoicePaymentIntentOf = (inv) => {
  const direct = inv?.payment_intent;
  if (direct) return typeof direct === "string" ? direct : direct.id || null;
  const p = inv?.payments?.data?.[0]?.payment?.payment_intent;
  return p ? (typeof p === "string" ? p : p.id || null) : null;
};
const normEmail = (e) => String(e ?? "").trim().toLowerCase();
// The paid periods' signed receipts a buyer is shown (the thanks page, the
// monitor emails): each receipt with the period statement its answer digest
// covers, newest last.
export function publicReceipts(rec) {
  const list = Array.isArray(rec?.signedReceipts) ? rec.signedReceipts : [];
  return list.filter((r) => r && typeof r.receipt === "string" && typeof r.statement === "string")
    .map((r) => ({ receipt: r.receipt, statement: r.statement, period: r.period ?? null, settlement: r.settlement ?? null, at: r.at ?? null }));
}

export function subscriptionsEnabled() {
  return Boolean((process.env.STRIPE_SECRET_KEY || "").trim());
}
// The signing secrets a delivery may be verified with. Each webhook endpoint
// on Stripe's side has its own secret and its own API version, and an
// endpoint's version cannot be edited: moving it means a second endpoint
// beside the first. While both deliver, STRIPE_WEBHOOK_SECRET_NEXT holds the
// second endpoint's secret; once the first endpoint is disabled the second
// secret moves into STRIPE_WEBHOOK_SECRET and the extra variable is unset.
/** The mode this server's own key is of: true live, false test, null when the key does not say. */
const ownLivemode = () => { const m = /^[sr]k_(live|test)_/.exec((process.env.STRIPE_SECRET_KEY || "").trim()); return m ? m[1] === "live" : null; };
const webhookSecrets = () => [process.env.STRIPE_WEBHOOK_SECRET, process.env.STRIPE_WEBHOOK_SECRET_NEXT].map((s) => (s || "").trim()).filter(Boolean);

const STORE_PATH = () => join(dataRoot(), "stripe-subscriptions.json");
const MAX_STORE = 20000;

// Every record carries its own id: the map key is the id, and a record
// loaded without one (written before every upsert set it) takes it from
// its key in memory. A record that already has it is returned as it is.
const isRec = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const withId = (k, v) => (isRec(v) && v.subId !== k ? { ...v, subId: k } : v);
const toMap = (j) => (isRec(j) ? new Map(Object.entries(j).map(([k, v]) => [k, withId(k, v)])) : new Map());
// The ids a subscription has been paid with (newest last), kept so a
// dispute on an earlier month's charge still finds its subscription.
const MAX_PAID_IDS = 24;
const pushId = (list, id) => (id ? [...(Array.isArray(list) ? list : []).filter((x) => x !== id), id].slice(-MAX_PAID_IDS) : (Array.isArray(list) ? list : []));
const idOf = (v) => (typeof v === "string" ? v : v?.id || null);
// The invoice each payment paid, kept on the record (the newest MAX_PAID_IDS),
// so a refund or dispute that names only its PaymentIntent finds the invoice
// the sale ledger booked (src/sales-ledger.js markCardChargeReversed).
const pushInvoiceOf = (map, pi, invoiceId) => {
  const cur = map && typeof map === "object" && !Array.isArray(map) ? map : {};
  if (!pi || !invoiceId) return cur;
  const entries = Object.entries(cur).filter(([k]) => k !== pi);
  entries.push([pi, invoiceId]);
  return Object.fromEntries(entries.slice(-MAX_PAID_IDS));
};
// The subscription invoices a payment paid, read from the records: the map
// above, else a record whose newest payment it was (a record written before
// the map existed).
function invoicesPaidBy(records, pi) {
  const out = new Set();
  if (!pi) return [];
  for (const rec of records) {
    if (!isRec(rec)) continue;
    const m = rec.invoiceOfPayment;
    if (m && typeof m === "object" && typeof m[pi] === "string") out.add(m[pi]);
    else if (rec.lastPaymentIntent === pi && typeof rec.lastInvoiceId === "string") out.add(rec.lastInvoiceId);
  }
  return [...out];
}
// The payment a dispute named, kept on the record of the invoice it paid, so
// the dispute's later events find the record without another read.
const learnedPayment = (rec, pi, invoiceIds) => {
  const inv = pi ? invoiceIds.find((id) => rec?.lastInvoiceId === id || rec?.paidInvoiceIds?.includes(id)) : null;
  return inv ? { paidPaymentIntents: pushId(rec.paidPaymentIntents, pi), invoiceOfPayment: pushInvoiceOf(rec.invoiceOfPayment, pi, inv), ...(rec.lastInvoiceId === inv ? { lastPaymentIntent: pi } : {}) } : {};
};
// Whether a record was paid with this charge, payment or invoice.
function paidWith(rec, { pi, charge, invoiceIds = [] }) {
  if (!isRec(rec)) return false;
  return Boolean((pi && (rec.lastPaymentIntent === pi || rec.paidPaymentIntents?.includes(pi)))
    || (charge && (rec.lastCharge === charge || rec.paidCharges?.includes(charge)))
    || invoiceIds.some((id) => rec.lastInvoiceId === id || rec.paidInvoiceIds?.includes(id)));
}
// Stripe delivers status events in no fixed order. A status event older than
// the status on the record (its event time, or a live read's time) is not
// applied, so a late update never reactivates a canceled subscription.
const statusStale = (cur, evAt) => isRec(cur) && Number.isFinite(evAt) && Number(cur.statusEventAt) > evAt;
const nowSec = () => Math.floor(Date.now() / 1000);
// A live read is stamped this many seconds before our clock: a webhook's
// `created` is Stripe's clock, so an event just before or after the read can
// carry an earlier time than ours. Stamping early lets such an event (a
// cancellation) apply; the next pre-run read corrects any older one.
export const LIVE_READ_SKEW_S = 60;
const liveReadAt = () => nowSec() - LIVE_READ_SKEW_S;
// The newer of two records of one subscription (by updatedAt; ISO strings compare as strings).
const newer = (a, b) => (!a ? b : !b ? a : String(b.updatedAt || "") > String(a.updatedAt || "") ? b : a);

// Webhook receipt tally. The handler is otherwise silent on success, so
// nothing on our side could say whether Stripe is DELIVERING events at all
// (the restricted prod key deliberately lacks webhook_read, so the dashboard
// is the only other witness). Persisted beside the store so a deploy does not
// reset it to a reassuring-looking zero. Counts only, never event bodies.
/** A refund or dispute whose monitor could not be read is read again this often. */
const REREAD_MS = 15 * 60_000;
// How long a refund or dispute stays kept before the operator is told of it.
// How long one delivery holds its event while it is worked on, how long a second one waits for it, and how long a finished one is remembered.
export const EVENT_WORKING_MS = 10 * 60_000;
const SENT_AGAIN_MS = 60_000; // an event younger than this is a first delivery, or one sent together with it
export const EVENT_WAIT_MS = 4_000;
const EVENT_DONE_MS = 86_400_000;
export const UNREAD_TELL_MS = 24 * 3_600_000;
// An event still answered 503 this long after its first failure is told to the operator, in at most one mail per FAILING_MAIL_GAP_MS.
export const FAILING_TELL_MS = 3 * 3_600_000;
export const FAILING_MAIL_GAP_MS = 6 * 3_600_000;
const FAILING_KEEP_MS = 7 * 86_400_000; // Stripe stops sending an event again after three days
const FAILING_MAX = 500;
const TALLY_SUFFIX = ".webhooks.json";
const emptyTally = () => ({ received: 0, verified: 0, rejected: 0, unconfigured: 0, byType: {}, lastAt: null, lastType: null, lastRejectAt: null, lastRejectReason: null, since: new Date().toISOString() });
const shapeTally = (t) => (t && typeof t === "object" ? { ...emptyTally(), ...t, byType: t.byType || {} } : emptyTally());

/**
 * @param {object} deps
 * @param {import("stripe")} deps.stripe
 * @param {string} deps.baseUrl
 * @param {string} [deps.storePath]  override for tests
 * @param {(p:object)=>object|null} [deps.signPeriod]  a signed receipt for a
 *   paid period (src/receipt-signing.js createSubscriptionReceipt), or null
 *   while signing is off; called on invoice.paid with an amount paid, and the
 *   answer is kept on the record (`signedReceipts`, the newest last)
 */
export function createStripeSubscriptions({ stripe, baseUrl, storePath, validateTarget = {}, onInvoicePaid, onPaymentSession, onPaymentSessionFailed = null, onChargeReversed, onChargeTotal = null, onRefundUnread = null, onUnreadLong = null, onEventFailing = null, clock = Date.now, eventWorkingMs = EVENT_WORKING_MS, eventWaitMs = EVENT_WAIT_MS, onDisputeClosed, onDisputeFundsWithdrawn = null, onRefundUpdated, onFraudWarning = null, onPaymentFailed = null, onPaymentTryFailed = null, onCheckoutExpired = null, onTaxIdUpdated = null, signPeriod = null }) {
  const path = storePath || STORE_PATH();
  const doc = createJsonDocument({ file: path, log: () => {} });
  const tallyDoc = createJsonDocument({ file: path + TALLY_SUFFIX, log: () => {} });
  // Refunds and disputes whose monitor could not be read yet (reversed below).
  const unreadDoc = createJsonDocument({ file: `${path}.unread.json`, log: () => {} });
  const failingDoc = createJsonDocument({ file: `${path}.failing.json`, log: () => {} });
  const store = toMap(doc.loadSync(null));          // subId -> record
  const tally = shapeTally(tallyDoc.loadSync(null));
  // In the state database the first load is asynchronous: the maps fill when
  // the rows arrive (the file is imported once); the server awaits every
  // store before it listens.
  const ready = trackStoreReady(doc.backend === "pg"
    ? Promise.all([doc.load(null), tallyDoc.load(null)]).then(([j, t]) => {
      for (const [k, v] of toMap(j)) if (!store.has(k)) store.set(k, v);
      // Counts bumped before the row arrived are deltas on top of it.
      const row = shapeTally(t);
      for (const [k, v] of Object.entries(row)) {
        if (k === "byType") { for (const [ty, n] of Object.entries(v || {})) tally.byType[ty] = (tally.byType[ty] || 0) + (Number(n) || 0); }
        else if (typeof v === "number") tally[k] = (Number(tally[k]) || 0) + v;
        else if (tally[k] == null && v != null) tally[k] = v;
      }
    })
    : Promise.resolve());
  // With the database two containers count webhooks at once: each saves the
  // counts it added since its last save (a delta) onto the row, a versioned
  // read-modify-write, never its whole tally over the other's.
  const TPG = tallyDoc.backend === "pg";
  let delta = { counts: {}, byType: {}, fields: {} };
  const addDelta = (into, d) => {
    for (const [k, n] of Object.entries(d.counts)) into.counts[k] = (into.counts[k] || 0) + n;
    for (const [k, n] of Object.entries(d.byType)) into.byType[k] = (into.byType[k] || 0) + n;
    for (const [k, v] of Object.entries(d.fields)) if (!(k in into.fields)) into.fields[k] = v;
  };
  let tallySaving = null, tallyAgain = false;
  function saveTally() {
    if (!TPG) { void tallyDoc.save(tally); return; }
    if (tallySaving) { tallyAgain = true; return; }
    tallySaving = (async () => {
      do {
        tallyAgain = false;
        const sent = delta; delta = { counts: {}, byType: {}, fields: {} };
        const r = await tallyDoc.update((b) => {
          const t = shapeTally(b);
          for (const [k, n] of Object.entries(sent.counts)) t[k] = (Number(t[k]) || 0) + n;
          for (const [k, n] of Object.entries(sent.byType)) if (Object.hasOwn(t.byType, k) || Object.keys(t.byType).length < MAX_TYPES) t.byType[k] = (t.byType[k] || 0) + n;
          // The newest event wins the "last" fields (ISO times compare as strings).
          if (sent.fields.lastAt && (!t.lastAt || sent.fields.lastAt >= t.lastAt)) { t.lastAt = sent.fields.lastAt; t.lastType = sent.fields.lastType ?? t.lastType; }
          if (sent.fields.lastRejectAt && (!t.lastRejectAt || sent.fields.lastRejectAt >= t.lastRejectAt)) { t.lastRejectAt = sent.fields.lastRejectAt; t.lastRejectReason = sent.fields.lastRejectReason ?? t.lastRejectReason; }
          return t;
        }, { fallback: null });
        if (!r.ok) { const back = { counts: {}, byType: {}, fields: {} }; addDelta(back, delta); addDelta(back, sent); delta = back; break; }
        // The row now, plus what was counted here since this save began.
        const now = shapeTally(r.body);
        for (const [k, n] of Object.entries(delta.counts)) now[k] = (Number(now[k]) || 0) + n;
        for (const [k, n] of Object.entries(delta.byType)) now.byType[k] = (now.byType[k] || 0) + n;
        Object.assign(now, delta.fields);
        for (const k of Object.keys(tally)) delete tally[k];
        Object.assign(tally, now);
      } while (tallyAgain);
      tallySaving = null;
    })();
  }
  const MAX_TYPES = 64;
  // Verified events persist at once; the unauthenticated counters (received,
  // rejected, unconfigured) persist on a 5 s debounce so an unsigned flood costs
  // memory increments, not a disk write per hit (audit 2026-08-26).
  let saveTimer = null;
  function bump(kind, extra) {
    tally[kind] += 1;
    Object.assign(tally, extra);
    if (TPG) { delta.counts[kind] = (delta.counts[kind] || 0) + 1; Object.assign(delta.fields, extra); }
    if (kind === "verified") { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } saveTally(); return; }
    if (!saveTimer) { saveTimer = setTimeout(() => { saveTimer = null; saveTally(); }, 5000); saveTimer.unref?.(); }
  }

  // On the state database a record whose merge did not land (a paid
  // subscription, a cancellation) is kept on local disk beside the store
  // file and replayed on a timer, so a restart before the database answers
  // again loses none; the replay writes it only over an older copy of the
  // same subscription (by updatedAt), never over a newer one.
  const PG = doc.backend === "pg";
  // With REDIS_URL set the journal lives in Redis (shared by every container
  // on this database), the file beside the store is the fallback.
  const pending = PG ? createDeadLetter({ file: `${path}.pending.ndjson`, name: "subscriptions", journalKey: `${stateDbSchema()}:subscriptions:${doc.name}` }) : null;
  const unsaved = new Set(); // subIds whose latest record has not landed
  // One sale per paid invoice. On the state database the invoice id is
  // claimed with an insert-if-absent in the shared records table, so a
  // redelivery to the other container, or after a restart, books nothing.
  // On the file the subscription record's lastInvoiceId (persisted) is the
  // mark. True: this delivery books the sale; false: already booked.
  const INVOICE_SALES = "stripe-invoice-sales";
  async function claimInvoiceSale(invoiceId, seenOnRecord) {
    if (!invoiceId) return !seenOnRecord;
    if (!PG) return !seenOnRecord;
    const r = await stateQuery(
      `INSERT INTO ${stateDbSchema()}.records (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO NOTHING RETURNING id`,
      [INVOICE_SALES, String(invoiceId).slice(0, 200), JSON.stringify({ at: new Date().toISOString() })],
    );
    return r.rows.length > 0;
  }
  // Resolves false only in database mode when the record did not reach the
  // database (it waits in the local journal); the webhook then answers 503
  // so Stripe delivers the event again.
  //
  // `patch` is the fields this change sets, or a function of the STORED
  // record (null when there is none) that returns them, or null to change
  // nothing. The fields are merged onto the stored record inside a versioned
  // read-modify-write of the document (on a conflict the row is read again
  // and the function runs again), so a change another container made since
  // this one read the record (a dispute, a cancellation) is never written
  // over with this container's older copy. Every write carries the id.
  async function upsert(subId, patch) {
    if (!subId) return true;
    const at = new Date().toISOString();
    const fieldsFor = (cur) => (typeof patch === "function" ? patch(isRec(cur) ? cur : null) : patch);
    let r;
    try {
      r = await doc.update((b) => {
        const body = isRec(b) ? b : {};
        const cur = isRec(body[subId]) ? body[subId] : null;
        const fields = fieldsFor(cur);
        if (!fields) return SKIP_UPDATE;
        body[subId] = { ...(cur || {}), ...fields, subId, updatedAt: at };
        const keys = Object.keys(body);
        if (keys.length > MAX_STORE) for (const k of keys.slice(0, keys.length - MAX_STORE)) if (k !== subId) delete body[k];
        return body;
      }, { fallback: {} });
    } catch (e) { r = { ok: false, error: String(e?.message || e) }; }
    if (r.ok) {
      const stored = isRec(r.body) ? r.body[subId] : null;
      if (isRec(stored)) store.set(subId, withId(subId, stored));
      unsaved.delete(subId);
      return true;
    }
    // The document could not be written: the change is applied to this
    // container's copy, and in database mode kept in the journal (with the
    // fields it set) until it lands.
    const fields = fieldsFor(store.get(subId) || null);
    if (!fields) return true;
    const rec = { ...(store.get(subId) || {}), ...fields, subId, updatedAt: at };
    store.set(subId, rec);
    if (!PG) { console.error(`[subscriptions] the record of ${subId} could not be written: ${String(r.error || "").slice(0, 120)}`); return true; }
    unsaved.add(subId);
    if (!pending.add("sub", { subId, rec, fields })) console.error(`[subscriptions] the record of ${subId} could not be kept on local disk`);
    return false;
  }
  // One replay at a time: a call that finds one in flight (the timer tick,
  // or an explicit call during it) joins it, so a caller that awaits
  // replayPending reads the store after that drain has merged its records.
  let replaying = null;
  function replayPending() {
    if (replaying) return replaying;
    if (!pending || !pending.size()) return Promise.resolve(0);
    replaying = replayPendingNow().finally(() => { replaying = null; });
    return replaying;
  }
  // A journaled change lands only over an older copy of its subscription (by
  // updatedAt), never over a newer one. An entry that names the fields it set
  // merges just those onto the stored record; an entry from before that (a
  // whole record) replaces the older copy, as it always did.
  async function replayPendingNow() {
    let landed = 0;
    {
      landed = await pending.drain(async (e) => {
        const { subId, rec, fields } = e.payload || {};
        if (!subId || !rec) return "drop";
        const mine = isRec(fields) ? { ...rec, subId } : newer(rec, unsaved.has(subId) ? store.get(subId) : null);
        const r = await doc.update((b) => {
          const body = isRec(b) ? b : {};
          const cur = isRec(body[subId]) ? body[subId] : null;
          if (isRec(fields) && cur) {
            if (String(cur.updatedAt || "") >= String(mine.updatedAt || "")) return SKIP_UPDATE;
            body[subId] = { ...cur, ...fields, subId, updatedAt: mine.updatedAt };
          } else body[subId] = withId(subId, newer(cur, mine));
          return body;
        }, { fallback: {} });
        if (!r.ok) return "stop"; // the database is still away: the next tick retries
        const stored = isRec(r.body) ? withId(subId, r.body[subId]) : null;
        if (stored) store.set(subId, stored);
        if (stored && String(stored.updatedAt || "") >= String(mine.updatedAt || "")) unsaved.delete(subId);
        return "landed";
      });
    }
    if (landed) console.log(`[subscriptions] landed ${landed} record(s) kept on local disk`);
    return landed;
  }
  if (PG) {
    ready.then(() => replayPending()).catch(() => {});
    everyMs(() => replayPending(), Number(process.env.SUBSCRIPTIONS_REPLAY_MS) || 15_000);
  }
  everyMs(() => rereadUnread().catch(() => {}), REREAD_MS);
  // Reads the stored records again (database mode): a subscription another
  // container recorded since this one loaded is seen, and the newer copy of
  // each wins. The monitor scheduler calls it inside its lease, before a tick
  // reads listActive. Resolves how many records changed here.
  async function reload() {
    if (!PG) return 0;
    await replayPending().catch(() => 0);
    const r = await doc.read();
    if (!r.ok) return 0;
    let changed = 0;
    for (const [k, v] of toMap(r.exists ? r.body : null)) {
      const cur = store.get(k);
      const win = newer(cur, v);
      if (win !== cur) { store.set(k, win); changed++; }
    }
    return changed;
  }

  // Create a subscription Checkout Session for a monitor product + target.
  // `source`: the named source the visit arrived from (src/sale-source.js);
  // anything not on its list is dropped here, before the session is made.
  async function createCheckout(productKey, targetValue, { source = null } = {}) {
    const from = cleanSaleSource(source);
    const p = Object.hasOwn(MONITOR_PRODUCTS, String(productKey)) ? MONITOR_PRODUCTS[productKey] : null;
    if (!p) { const e = new Error("Unknown monitor product"); e.statusCode = 400; throw e; }
    assertReportSoldHere(p.slug);
    let target = String(targetValue ?? "").trim();
    if (!target) { const e = new Error(`Please provide ${p.inputLabel}.`); e.statusCode = 400; throw e; }
    if (target.length > 200) { const e = new Error("Input is too long."); e.statusCode = 400; throw e; }
    // Validate (and normalize) the target BEFORE taking a recurring payment: a
    // domain that does not parse or a manager EDGAR cannot resolve would
    // otherwise be billed monthly for nothing. validateTarget[kind] returns the
    // canonical target or throws a 4xx with a buyer-facing message.
    const v = validateTarget[p.kind];  // errors from here may quote an upstream body - see the relay guard below
    if (typeof v === "function") {
      try { const t = await v(target); if (typeof t === "string" && t.trim()) target = t.trim().slice(0, 200); }
      // NEVER relay the validator's message verbatim: an EDGAR/upstream helper
      // puts a slice of the upstream BODY into it, and this route is
      // unauthenticated. Only a message we minted ourselves (buyerSafe) passes.
      catch (err) { const e = new Error(err?.buyerSafe ? String(err.message).slice(0, 200) : `We could not validate ${p.inputLabel}. Check it and try again.`); e.statusCode = err?.statusCode && err.statusCode < 500 ? err.statusCode : 400; if (err?.retryAfter) e.retryAfter = err.retryAfter; throw e; }
    }
    // Consent (src/checkout-consent.js): the Terms checkbox, and a separate,
    // required automatic-renewal consent naming the monthly price and the
    // price after any promotional first month; both are kept on the
    // subscription's record when it is provisioned.
    const session = await createWithConsent(stripe, {
      mode: "subscription",
      custom_fields: [autoRenewField(p.price), START_NOW_FIELD],
      // Monitors are sold by card: the account's stablecoin method is
      // excluded, as the report and credits checkouts do.
      excluded_payment_method_types: ["crypto"],
      // The least billing location, a tax ID field, and the computed tax only
      // while STRIPE_AUTOMATIC_TAX=true (src/checkout-tax.js).
      ...checkoutTaxFields({ mode: "subscription" }),
      line_items: [{
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: p.price,
          recurring: { interval: "month" },
          ...lineTaxFields(),
          product_data: { name: p.label, description: `Monitoring: ${target.slice(0, 120)}`, ...productTaxFields() },
        },
      }],
      // metadata rides on BOTH the session and the subscription, so either the
      // success page or the webhook can recover product + target.
      metadata: { product: productKey, target: target.slice(0, 180), ...(from ? { source: from } : {}) },
      subscription_data: { metadata: { product: productKey, target: target.slice(0, 180), ...(from ? { source: from } : {}) } },
      success_url: `${baseUrl}/monitors/thanks?session={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/monitors?canceled=1`,
      // A promotion code may discount the first month. One that makes it free
      // is a free trial: the subscriber is emailed before the first full
      // charge (src/monitor-scheduler.js trialEndNotices).
      allow_promotion_codes: true,
      custom_text: { submit: { message: `${monitorRenewalStatement(p.price, baseUrl)} ${renewalCheckoutMessage(baseUrl)}`.slice(0, 1200) } },
    }, baseUrl);
    return { id: session.id, url: session.url };
  }

  // Called by the success page: verify the session is a PAID subscription and
  // record it immediately (does not depend on the webhook being configured).
  // The Checkout Session stays paid/complete FOREVER, so it must never be the
  // source of the subscription's CURRENT status: a canceled subscriber reloading
  // the thanks page must not flip themselves back to active. Status comes from
  // the live Subscription object; if that read fails, an existing record keeps
  // its status and only a first-time provisioning assumes active.
  const negative = new Map();   // unknown ids are not re-asked of Stripe for 60s
  // A promotion code changes what the buyer pays, so the subscriber's emails
  // state Stripe's figures, never a typed one: the first period from the
  // Checkout Session (subtotal less its discount, before tax) and the renewal
  // from Stripe's preview of the next invoice. Nothing is read or stored for a
  // session with no discount, which pays the catalog price.
  async function promoPricesOf(session, subId) {
    const disc = Number(session?.total_details?.amount_discount);
    if (!(Number.isFinite(disc) && disc > 0)) return {};
    const out = {};
    const subtotal = Number(session?.amount_subtotal);
    if (Number.isFinite(subtotal)) out.firstPeriodCents = Math.max(0, Math.round(subtotal - disc));
    try {
      const inv = await stripe.invoices.createPreview({ subscription: subId });
      const c = Number(inv?.total_excluding_tax ?? inv?.total);
      if (Number.isFinite(c) && c >= 0) out.renewalCents = Math.round(c);
    } catch { /* the email then names the billing portal for the renewal amount */ }
    return out;
  }
  const keepPromo = (cur, promo) => (cur && (cur.firstPeriodCents != null || cur.renewalCents != null) ? {} : promo);
  async function recordFromSession(sessionId) {
    if (typeof sessionId !== "string" || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return { status: "invalid" };
    const n = negative.get(sessionId);
    if (n && n > Date.now()) return { status: "not_found" };
    let session;
    try { session = await stripe.checkout.sessions.retrieve(sessionId); }
    catch { if (negative.size > 5000) negative.clear(); negative.set(sessionId, Date.now() + 60_000); return { status: "not_found" }; }
    if (!session || session.mode !== "subscription") return { status: "invalid" };
    if (session.payment_status !== "paid" && session.status !== "complete") return { status: "unpaid" };
    const subId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
    if (!subId) return { status: "pending" };
    let live = null, readAt = null;
    try {
      const sub = await stripe.subscriptions.retrieve(subId);
      if (sub?.status) { live = sub.status; readAt = liveReadAt(); }
    } catch { /* keep existing status (or first-time active) */ }
    const promo = store.get(subId)?.firstPeriodCents != null ? {} : await promoPricesOf(session, subId);
    // Built from the stored record inside the write: the live status when it
    // was read, else the stored one, else (first provisioning) active.
    await upsert(subId, (cur) => ({
      ...keepPromo(cur, promo),
      consent: cur?.consent || consentRecordOf(session, { priceCents: MONITOR_PRODUCTS_ALL[session.metadata?.product]?.price ?? null }),
      customer: session.customer || cur?.customer || null,
      status: live || cur?.status || "active",
      ...(live ? { statusEventAt: Math.max(Number(cur?.statusEventAt) || 0, readAt) } : {}),
      product: cur?.product || session.metadata?.product || null,
      target: cur?.target || session.metadata?.target || null,
      // A canceled subscription keeps no email (/privacy: for the life of
      // the subscription); a late read of its checkout never puts it back.
      email: cur?.status === "canceled" ? null : session.customer_details?.email || session.customer_email || cur?.email || null,
      createdAt: cur?.createdAt || new Date().toISOString(),
    }));
    const rec = store.get(subId) || {};
    const status = rec.status || live || "active";
    const p = MONITOR_PRODUCTS_ALL[rec.product];
    return {
      status, subId, customer: rec.customer ?? session.customer, product: rec.product ?? null, label: p?.label || "monitor", target: rec.target ?? null,
      priceCents: p?.price ?? null,
      ...(Number.isFinite(rec.firstPeriodCents) ? { firstPeriodCents: rec.firstPeriodCents } : {}),
      ...(Number.isFinite(rec.renewalCents) ? { renewalCents: rec.renewalCents } : {}),
      signedReceipts: publicReceipts(rec),
    };
  }

  // A paid invoice's signed receipt (the first period and every renewal):
  // only for an invoice that collected money (a 100% promotion paid nothing),
  // signed once per invoice (a redelivery keeps the receipt already kept).
  // Never throws: a receipt that cannot be signed leaves the record as it was.
  function periodReceiptPatch(cur, inv, subId, paidAt) {
    if (typeof signPeriod !== "function" || !inv?.id || !(Number(inv.amount_paid) > 0)) return {};
    const kept = Array.isArray(cur?.signedReceipts) ? cur.signedReceipts : [];
    if (kept.some((r) => r?.settlement === inv.id)) return {};
    const meta = inv.parent?.subscription_details?.metadata || inv.subscription_details?.metadata || {};
    try {
      const r = signPeriod({
        rail: "card-subscription", network: null, payer: null, subscription: subId,
        product: cur?.product || meta.product || null, target: cur?.target || meta.target || null,
        period: inv.id, settlement: inv.id, priceUsd: Number(inv.amount_paid) / 100, paidAt,
      });
      return r && typeof r.receipt === "string" ? { signedReceipts: appendPeriodReceipt(kept, r) } : {};
    } catch { return {}; }
  }

  // The invoices a refunded or disputed payment paid: those the event or our
  // records name, else read from Stripe, since neither the payment nor its
  // charge names one. `why`: they could not be read, which is never "none".
  // `again`: the event is asked for again too; not for a read Stripe refuses
  // outright (a key without the permission), which a repeat cannot mend.
  async function invoicesOf(pi, named) {
    const known = [...new Set([...(named ? [named] : []), ...(pi ? invoicesPaidBy(store.values(), pi) : [])])];
    if (known.length || !pi) return { ids: known, again: false };
    try { return { ids: await invoicesOfPayment(stripe, pi, { timeout: 8000, maxNetworkRetries: 1 }), again: false }; }
    catch (e) {
      const refused = readRefused(e);
      console.error(`[stripe] the invoices of a refunded or disputed payment could not be read (${e?.statusCode || e?.unread || e?.type || "error"}); kept as not known, and read again${refused ? "" : " when the event is sent again"}`);
      return { ids: [], again: !refused, why: readWhy(e) };
    }
  }

  // What the card network says kind of case a dispute was, or null (docs.stripe.com/api/disputes/object, payment_method_details.card.case_type).
  const caseTypeOf = cardCaseTypeOf;
  // A payment refunded, disputed, or its dispute closed: the hooks, and the
  // monitor it paid for. Resolves false when the event must be sent again.
  // While its invoices cannot be read, what the event said is kept (noteUnread)
  // and read again here: "not known" is never taken as "paid for no monitor".
  // `onlyTotal`: no refund stands on the charge, or one failed: the sale follows the charge's total, and nothing else moves.
  // `failed`: the refund whose failure this reading follows ({ id, amountCents }), handed to onChargeTotal.
  async function reversedNow(type, obj, onlyTotal = false, failed = null) {
    if (onlyTotal && typeof onChargeTotal !== "function") return { stored: true, why: null };
    let stored = true, why = null;
    if (type !== "charge.dispute.closed") {
      // Money went back (or is contested): let the credits store claw back
      // (a charge says how much of it was refunded, and whether all of it).
      const pi = idOf(obj?.payment_intent);
      const reversal = type === "charge.refunded"
        ? { amountRefundedCents: Number.isFinite(Number(obj?.amount_refunded)) ? Number(obj.amount_refunded) : null, fullyRefunded: obj?.refunded === true, chargeCents: Number.isSafeInteger(obj?.amount) ? obj.amount : null, refunds: obj.live_refunds || [] }
        : { amountRefundedCents: null, fullyRefunded: true, disputeId: typeof obj?.id === "string" ? obj.id : null };
      // The subscription invoices this payment paid (the charge's own
      // invoice when it names one), so the sale ledger finds an invoice sale.
      await reload().catch(() => 0);
      const paid = await invoicesOf(pi, idOf(obj?.invoice));
      if (paid.again) stored = false; // the hooks still run now: each is the same on a repeat
      why = paid.why;
      if (pi) reversal.invoiceIds = paid.ids;
      if (onlyTotal) { if (pi) await onChargeTotal(pi, failed ? { ...reversal, failedRefund: failed } : reversal); return { stored, why }; }
      if (pi && typeof onChargeReversed === "function") { try { await onChargeReversed(pi, type, reversal); } catch (e) { if (e?.retryEvent) stored = false; /* any other failure never fails the webhook */ } }
      // A disputed subscription payment stops its fulfillment: the record
      // is marked (its status still follows Stripe) and listActive drops it.
      // Any month's payment matches (its payment, charge or invoice id).
      if (type === "charge.dispute.created") {
        const ids = { pi, charge: idOf(obj?.charge), invoiceIds: paid.ids };
        for (const [subId, rec] of [...store]) {
          if (rec?.disputed || !paidWith(rec, ids)) continue;
          stored = stored && await upsert(subId, (cur) => (cur?.disputed || !paidWith(cur, ids) ? null : { ...learnedPayment(cur, pi, paid.ids), disputed: true, disputedAt: new Date().toISOString(), disputeOutcome: null }));
        }
      }
    } else {
      // The dispute ended. Won, or an inquiry closed without a chargeback
      // (warning_closed): the money stayed, so the hold on fulfillment ends
      // and the credits key the dispute disabled is enabled again (the
      // hook). Lost: the record stays disputed and the outcome is noted;
      // the hook takes the disputed amount off a credits balance. The
      // credits hook settles every other status too (src/credits.js
      // disputeClosed), and a close that arrives before its create.
      const pi = idOf(obj?.payment_intent);
      const outcome = typeof obj?.status === "string" ? obj.status.slice(0, 40) : "unknown";
      const won = outcome === "won" || outcome === "warning_closed";
      const amountCents = Number.isFinite(Number(obj?.amount)) ? Number(obj.amount) : null;
      // What the dispute took off our balance, less anything it gave back (its balance_transactions).
      const withdrawnCents = Array.isArray(obj?.balance_transactions) ? Math.max(0, -obj.balance_transactions.reduce((n, b) => n + (Number(b?.amount) || 0), 0)) : null;
      await reload().catch(() => 0);
      const { ids: invoiceIds, again, why: unread } = await invoicesOf(pi, idOf(obj?.invoice));
      if (again) stored = false;
      why = unread;
      const ids = { pi, charge: idOf(obj?.charge), invoiceIds };
      if (pi && typeof onDisputeClosed === "function") { try { await onDisputeClosed(pi, { won, status: outcome, amountCents, currency: typeof obj?.currency === "string" ? obj.currency : null, withdrawnCents, caseType: caseTypeOf(obj), disputeId: typeof obj?.id === "string" ? obj.id : null, invoiceIds }); } catch (e) { if (e?.retryEvent) stored = false; /* any other failure never fails the webhook */ } }
      for (const [subId, rec] of [...store]) {
        if (!rec?.disputed || !paidWith(rec, ids)) continue;
        stored = stored && await upsert(subId, (cur) => (!cur?.disputed || !paidWith(cur, ids) ? null
          : won ? { disputed: false, disputeOutcome: outcome, disputeClosedAt: new Date().toISOString() } : { disputeOutcome: outcome, disputeClosedAt: new Date().toISOString() }));
      }
    }
    return { stored, why };
  }
  const slim = (o) => ({ id: idOf(o), payment_intent: idOf(o?.payment_intent), charge: idOf(o?.charge), invoice: idOf(o?.invoice), amount: o?.amount ?? null, amount_refunded: o?.amount_refunded ?? null, refunded: o?.refunded === true, status: typeof o?.status === "string" ? o.status : null, currency: o?.currency ?? null, ...(caseTypeOf(o) ? { payment_method_details: { card: { case_type: caseTypeOf(o) } } } : {}), ...(Array.isArray(o?.balance_transactions) ? { balance_transactions: o.balance_transactions.map((b) => ({ amount: b?.amount ?? null })) } : {}) });
  // A read Stripe refuses outright, which sending the event again cannot mend, and the word for a failed one.
  const readRefused = (e) => [400, 401, 403, 404].includes(e?.statusCode);
  const readWhy = (e) => String(e?.statusCode ? `stripe_${e.statusCode}` : e?.unread || e?.type || "stripe_unread").slice(0, 60);
  // A refunded charge as it stands now, with the refunds that stand on its payment. Its event names the total of its
  // own day, and Stripe can send that again after a refund failed. Throws when Stripe does not say.
  async function refundedNow(obj) {
    const pi = idOf(obj.payment_intent), asks = { timeout: 8000, maxNetworkRetries: 1 };
    const [c, live] = await Promise.all([stripe.charges.retrieve(idOf(obj), {}, asks), pi ? liveRefundsOf(stripe, pi, asks) : []]);
    if (c?.id !== idOf(obj) || !Number.isSafeInteger(c.amount_refunded) || c.amount_refunded < 0) throw unreadAs("charge_shape");
    return { ...obj, amount: c.amount ?? obj.amount, amount_refunded: c.amount_refunded, refunded: c.refunded === true,
      live_refunds: live.map(refundRow) };
  }
  // One charge at a time, so that an older reading never lands after a newer one.
  const lanes = new Map();
  function inLane(id, work) {
    const run = (lanes.get(id) || Promise.resolve()).then(work), end = run.catch(() => {}).then(() => { if (lanes.get(id) === end) lanes.delete(id); });
    lanes.set(id, end);
    return run;
  }
  // A refund failed: its charge's total is lower than what the sale was marked with.
  // The invoices it paid could not be read: the reading is kept like a refund's own event, and made again.
  const refundFell = (r) => inLane(idOf(r.charge), async () => {
    const obj = await refundedNow({ id: idOf(r.charge), payment_intent: idOf(r.payment_intent) });
    const out = await reversedNow("charge.refunded", obj, true, typeof r.id === "string" && Number.isSafeInteger(r.amount) ? { id: r.id, amountCents: r.amount } : null);
    return out.why ? await keepUnread(idOf(r.charge), "charge.refunded", obj, out.why) && out.stored : out.stored;
  });
  // What an event said is kept until it can be applied. Answers whether it was written.
  const keepUnread = (id, type, obj, why) => unreadDoc.update((b) => {
    const body = isRec(b) ? b : {}, cur = isRec(body[id]) ? body[id] : null, at = new Date().toISOString();
    body[id] = { ...cur, since: cur?.since || at, last: at, tries: (Number(cur?.tries) || 0) + 1, why, events: { ...cur?.events, [type]: slim(obj) } };
    return body;
  }, { fallback: {} }).then((r) => r.ok === true, () => false);
  const reversed = (type, obj) => (idOf(obj) ? inLane(idOf(obj), () => reversedIn(type, obj)) : reversedIn(type, obj));
  async function reversedIn(type, obj) {
    const id = idOf(obj);
    if (!id) return type === "charge.refunded" ? false : (await reversedNow(type, obj)).stored; // a charge with no id cannot be read
    const rows = await unreadRows();
    const kept = isRec(rows?.[id]) ? rows[id] : null, START = "charge.dispute.created", END = "charge.dispute.closed";
    // What was kept of the same dispute is applied with it, its start before its close.
    const steps = type === END && kept?.events?.[START] ? [[START, kept.events[START]], [type, obj]] : type === START && kept?.events?.[END] ? [[type, obj], [END, kept.events[END]]] : [[type, obj]];
    let stored = rows !== null, why = null;
    // What a refund's event says it came to is never applied: the charge is read on every delivery and every reading of a
    // kept one. Not read: nothing is applied, the event is kept, and it is asked for again.
    if (type === "charge.refunded") {
      try { obj = await refundedNow(obj); steps.splice(0, steps.length, [type, obj, obj.amount_refunded === 0]); }
      catch (e) {
        console.error(`[stripe] what a refund's charge shows now could not be read (${readWhy(e)}); its event is kept, and read again`);
        why = readWhy(e); stored = false; steps.length = 0;
        // Meanwhile the credit the event names is not spent (the hook); nothing is taken until the charge is read.
        const pi = idOf(obj?.payment_intent);
        if (pi && typeof onRefundUnread === "function") await Promise.resolve(onRefundUnread(pi, { amountRefundedCents: Number.isSafeInteger(obj?.amount_refunded) ? obj.amount_refunded : null })).catch(() => {});
      }
    }
    for (const [t, o, none] of steps) { const r = await reversedNow(t, o, none); stored = stored && r.stored; why ||= r.why; }
    if (!why && !kept) return stored;
    const r = await unreadDoc.update((b) => {
      const body = isRec(b) ? b : {}, cur = isRec(body[id]) ? body[id] : null, at = new Date().toISOString();
      if (!why) { if (!cur || !stored) return SKIP_UPDATE; delete body[id]; return body; }
      body[id] = { ...cur, since: cur?.since || at, last: at, tries: (Number(cur?.tries) || 0) + 1, why, events: { ...cur?.events, [type]: slim(obj) } };
      return body;
    }, { fallback: {} }).catch(() => ({ ok: false }));
    return stored && r.ok === true;
  }
  /** The kept rows, or null when they could not be read. */
  async function unreadRows() {
    const r = await unreadDoc.read().catch(() => null);
    return r?.ok ? (r.exists && isRec(r.body) ? r.body : {}) : null;
  }
  /** The refunds and disputes whose monitor is not known yet: each is read again. */
  let rereading = null;
  const rereadUnread = () => (rereading ||= (async () => {
    // The least tried first, so that one that is never answered holds up no other.
    for (const id of Object.entries(await unreadRows() || {}).sort((a, b) => (Number(a[1]?.tries) || 0) - (Number(b[1]?.tries) || 0)).map(([x]) => x)) {
      const row = (await unreadRows())?.[id]; // as it stands now: an event may have settled it since
      const type = ["charge.dispute.closed", "charge.dispute.created", "charge.refunded"].find((x) => row?.events?.[x]);
      if (type) await reversed(type, row.events[type]).catch(() => {});
    }
    await tellOfOld().catch(() => {});
  })().finally(() => { rereading = null; }));
  // Rows kept for a day are told to the operator once (onUnreadLong): marked before it is told, so that no other server
  // tells it too, and unmarked when it was not sent, so that the next reading tries again. The rows stay.
  const saidOld = new Set();
  async function tellOfOld() {
    if (typeof onUnreadLong !== "function") return;
    let mine = {};
    const old = (r) => isRec(r) && !r.toldAt && Date.now() - Date.parse(r.since) >= UNREAD_TELL_MS;
    if (!Object.values(await unreadRows() || {}).some(old)) return;
    const at = new Date().toISOString();
    const r = await unreadDoc.update((b) => { mine = {}; for (const [id, x] of Object.entries(isRec(b) ? b : {})) if (old(x)) { x.toldAt = at; mine[id] = x; } return Object.keys(mine).length ? b : SKIP_UPDATE; }, { fallback: {} });
    const rows = Object.values(mine).map((x) => ({ events: Object.keys(x.events || {}), since: x.since, why: x.why }));
    if (!r?.ok || !rows.length) return;
    // Said once in this process for each row, however often its mail is tried.
    const fresh = Object.keys(mine).filter((id) => !saidOld.has(id));
    for (const id of fresh) { if (saidOld.size >= 1_000) saidOld.delete(saidOld.values().next().value); saidOld.add(id); }
    if (fresh.length) console.error(`[stripe] ${rows.length} refund or dispute event(s) kept for over a day; see reversalsNotMatched on the operator's monitors read`);
    if (await Promise.resolve(onUnreadLong(rows)).catch(() => false) !== false) return;
    await unreadDoc.update((b) => { for (const id of Object.keys(mine)) if (isRec(b?.[id]) && b[id].toldAt === at) delete b[id].toldAt; return b; }, { fallback: {} });
  }
  /** For the operator: each payment a refund or a dispute was told of while its invoice could not be read. */
  async function listUnread() {
    const all = await unreadRows();
    if (!all) throw new Error("the kept refunds and disputes could not be read");
    return Object.entries(all).map(([id, r]) => ({ id, payment: Object.values(r.events || {})[0]?.payment_intent || null, events: Object.keys(r.events || {}), since: r.since, lastTry: r.last, tries: r.tries, why: r.why }));
  }

  // EVENTS THAT KEEP FAILING. Each delivery answered 503 is counted under its
  // event id (since when, how often, its type; nothing of what it carries), in
  // a document every server shares and in this process's memory, which stands
  // in while the database is what fails. One failing for FAILING_TELL_MS is
  // told to the operator once (onEventFailing), with every other that has.
  // Marked before it is told, unmarked when the mail was not sent. A refund or
  // dispute kept because Stripe has not answered is onUnreadLong's to tell.
  let failingHere = {};
  const failingRow = (a, b) => ({ type: a?.type || b?.type, since: Math.min(a?.since ?? Infinity, b?.since ?? Infinity), last: Math.max(a?.last || 0, b?.last || 0), tries: Math.max(a?.tries || 0, b?.tries || 0), ...(a?.toldAt || b?.toldAt ? { toldAt: Math.max(a?.toldAt || 0, b?.toldAt || 0) } : {}) });
  async function noteFailing(id, event) {
    if (!id) return;
    const at = clock(), type = String(event.type || "unknown").slice(0, 64), obj = event.data?.object;
    if (["charge.refunded", "charge.dispute.created", "charge.dispute.closed"].includes(type)) {
      const row = (await unreadRows())?.[type === "charge.refunded" ? obj?.id : idOf(obj?.charge)];
      if (row?.events?.[type]) return;
    }
    const count = (body) => {
      const all = {};
      for (const [k, r] of Object.entries(body)) if (isRec(r) && at - r.last < FAILING_KEEP_MS) all[k] = r;
      const cur = all[id];
      all[id] = { ...cur, type, since: cur?.since ?? at, last: at, tries: (cur?.tries || 0) + 1 };
      for (const k of Object.keys(all).sort((a, b) => all[a].last - all[b].last).slice(0, Math.max(0, Object.keys(all).length - FAILING_MAX))) delete all[k];
      let mine = {};
      if (typeof onEventFailing === "function" && !Object.values(all).some((r) => at - (r.toldAt || -Infinity) < FAILING_MAIL_GAP_MS)) {
        mine = Object.fromEntries(Object.entries(all).filter(([, r]) => !r.toldAt && r.last - r.since >= FAILING_TELL_MS));
        for (const r of Object.values(mine)) r.toldAt = at;
      }
      return { all, mine };
    };
    let got = null;
    const before = failingHere;
    const r = await failingDoc.update((b) => {
      const body = isRec(b) ? { ...b } : {};
      // What only this process counted while the document could not be written.
      for (const [k, x] of Object.entries(before)) body[k] = failingRow(body[k], x);
      got = count(body);
      return got.all;
    }, { fallback: {} }).catch(() => null);
    if (r?.ok) { for (const k of Object.keys(before)) if (failingHere[k] === before[k]) delete failingHere[k]; }
    else { got = count(before); failingHere = got.all; }
    const rows = Object.entries(got.mine).map(([event, x]) => ({ event, type: x.type, tries: x.tries, since: new Date(x.since).toISOString() }));
    if (!rows.length) return;
    console.error(`[stripe] ${rows.length} webhook event(s) still failing hours after the first delivery: ${rows.map((x) => `${x.event} (${x.type}, ${x.tries} tries)`).join(", ").slice(0, 600)}`);
    if (await Promise.resolve(onEventFailing(rows)).catch(() => false) !== false) return;
    const untell = (b) => { for (const { event } of rows) if (isRec(b?.[event]) && b[event].toldAt === at) delete b[event].toldAt; return b; };
    if (r?.ok) await failingDoc.update((b) => untell(isRec(b) ? b : {}), { fallback: {} }).catch(() => {});
    else untell(failingHere);
  }
  // The answer never waits long on the count: the database may be what fails.
  async function countFailing(id, event) {
    let timer = null;
    await Promise.race([noteFailing(id, event).catch(() => {}), new Promise((r) => { timer = setTimeout(r, 3_000); timer.unref?.(); })]);
    clearTimeout(timer);
  }
  // An event old enough to be one sent again: only such a one has its count taken off when it goes through.
  const sentAgain = (event) => clock() - Number(event.created) * 1000 > SENT_AGAIN_MS;
  // An event that went through is counted no longer. Only one sent again can be: a first delivery reads nothing.
  async function noteDone(id, event) {
    if (!id) return;
    delete failingHere[id];
    if (!sentAgain(event)) return;
    const r = await failingDoc.read();
    if (r?.ok && isRec(r.body) && r.body[id]) await failingDoc.update((b) => { if (!b?.[id]) return SKIP_UPDATE; delete b[id]; return b; }, { fallback: {} });
  }

  // Signature-verified webhook. Never trusts an unverified body: without the
  // secret it refuses (401), and a bad signature 400s.
  //
  // ONE EVENT, ONE HANDLER. An id is held for EVENT_WORKING_MS while its
  // handler runs, and remembered for a day only once it was finished, so a
  // server that dies partway leaves an event that Stripe's next delivery
  // applies. Kept in this process (seenEvents) and in the shared store: the
  // counter's first claimant is the holder, and the flag's time says which it
  // is (a day ahead: finished; inside twice EVENT_WORKING_MS: being worked on).
  // A server of the earlier release writes the day's flag at the start.
  const seenEvents = new Map(); // id -> { at, done }
  async function takeEvent(id) {
    const here = seenEvents.get(id);
    if (here?.done && Date.now() - here.at < EVENT_DONE_MS) return { done: true };
    if (here && !here.done && Date.now() - here.at < eventWorkingMs) return { busy: true };
    // Held here before the first wait: a second delivery at the same moment must find it.
    const mine = { at: Date.now(), done: false };
    seenEvents.set(id, mine);
    const leave = (r) => { if (seenEvents.get(id) === mine) seenEvents.delete(id); return r; };
    // Across servers the claim is ONE atomic step on the shared store (a
    // counter the first claimant takes to 1), never a read and then a write:
    // two replicas reading "unseen" together would both apply the event.
    // An unreadable store falls back to this process's memory alone.
    const claim = await shared.counterAdd("stripe-event-claim", id, 1, eventWorkingMs).catch(() => null);
    const flag = await shared.flagGet("stripe-event", id).catch(() => null);
    const ahead = flag?.ok ? flag.until - Date.now() : 0;
    if (ahead > 0 || (claim?.ok && claim.value > 1)) {
      if (claim?.ok && claim.value === 1) await shared.counterClear("stripe-event-claim", id).catch(() => null);
      return leave(ahead > 2 * eventWorkingMs ? { done: true } : { busy: true });
    }
    await shared.flagSet("stripe-event", id, Date.now() + eventWorkingMs).catch(() => null);
    if (seenEvents.size > 5000) for (const [k, x] of seenEvents) { if (x !== mine && (x.done || Date.now() - x.at > eventWorkingMs)) seenEvents.delete(k); if (seenEvents.size <= 5000) break; }
    return { mine };
  }
  /** Finished: remembered for a day. The counter runs out by itself; the flag answers from here on. */
  async function finishEvent(id, mine) {
    if (!mine) return;
    clearTimeout(mine.stuck);
    seenEvents.set(id, { at: Date.now(), done: true });
    await shared.flagSet("stripe-event", id, Date.now() + EVENT_DONE_MS).catch(() => null);
  }
  /** Not finished: forgotten, unless its time ran out and another delivery may hold it by now. */
  async function dropEvent(id, mine) {
    if (!mine) return;
    clearTimeout(mine.stuck);
    if (seenEvents.get(id) === mine) seenEvents.delete(id);
    if (Date.now() - mine.at >= eventWorkingMs) return;
    await shared.flagSet("stripe-event", id, 0).catch(() => null);
    await shared.counterClear("stripe-event-claim", id).catch(() => null);
  }
  /** When the processor made an event, in ms: its own `created`, or now. */
  const eventMs = (event) => (Number.isFinite(Number(event?.created)) && Number(event.created) > 0 ? Number(event.created) * 1000 : Date.now());
  async function handleWebhook(rawBody, signature) {
    const secrets = webhookSecrets();
    const now = new Date().toISOString();
    bump("received");
    if (!secrets.length) { bump("unconfigured", { lastRejectAt: now, lastRejectReason: "unconfigured" }); const e = new Error("Webhook not configured on this server"); e.statusCode = 401; throw e; }
    // A delivery is verified with the secret of the endpoint that sent it:
    // each configured secret is tried, and the first that verifies wins.
    let event, verified = false;
    for (const secret of secrets) {
      try { event = stripe.webhooks.constructEvent(rawBody, signature, secret); verified = true; break; } catch { /* the next secret */ }
    }
    // A fixed answer: the library's own message can describe the signing
    // secret (its length and last characters), and this answer goes to
    // whoever sent the request.
    if (!verified) { bump("rejected", { lastRejectAt: now, lastRejectReason: "bad-signature" }); const e = new Error("Webhook signature verification failed"); e.statusCode = 400; throw e; }
    // A signed event of the other mode (a test endpoint's delivery on the live server, or the reverse), or one that
    // names an account (a connected account's: this server has none), is not ours to apply. Fixed answers, as above.
    const mode = ownLivemode(), wrong = typeof event.livemode === "boolean" && mode !== null && event.livemode !== mode ? "wrong-mode" : event.account != null && event.account !== "" ? "other-account" : null;
    if (wrong) { bump("rejected", { lastRejectAt: now, lastRejectReason: wrong }); const e = new Error(wrong === "wrong-mode" ? "This event is of another mode than this server's" : "This event is for another account"); e.statusCode = 400; throw e; }
    const type = String(event.type || "unknown").slice(0, 64);
    if (Object.hasOwn(tally.byType, type) || Object.keys(tally.byType).length < MAX_TYPES) { tally.byType[type] = (tally.byType[type] || 0) + 1; if (TPG) delta.byType[type] = (delta.byType[type] || 0) + 1; }
    bump("verified", { lastAt: now, lastType: type });
    // Stripe's signature tolerance is 300 s: a captured delivery replays for
    // five minutes. Handlers are idempotent on their records, but a replayed
    // invoice.paid would book a second sale - remember event ids for a day.
    // The ids are kept in the shared store as well, so a delivery another
    // server already applied is answered as a duplicate here too.
    const eventKey = event.id ? String(event.id).slice(0, 80) : null;
    let mine = null;
    if (eventKey) {
      // One that is being worked on now is waited for a moment (two endpoints,
      // one per API version, deliver the same event together), and then asked
      // for again: only an event that was finished is answered as a duplicate.
      for (const until = Date.now() + eventWaitMs; ;) {
        const got = await takeEvent(eventKey);
        if (got.done) return { received: true, type, duplicate: true };
        if (got.mine) { mine = got.mine; break; }
        if (Date.now() >= until) {
          // Counted only when the first delivery's success would take the count off again (noteDone).
          if (sentAgain(event)) await countFailing(eventKey, event);
          throw Object.assign(new Error("This event is being worked on; send it again later"), { statusCode: 503 });
        }
        await new Promise((r) => setTimeout(r, Math.min(250, eventWaitMs)));
      }
      // One whose handler never ends is counted as failing too.
      mine.stuck = setTimeout(() => { void countFailing(eventKey, event); }, eventWorkingMs);
      mine.stuck.unref?.();
    }
    let stored = true; // every record this event writes reached the database
    // The id is held before handling (takeEvent), and forgotten again on any
    // throw, so the retry Stripe sends for an unacknowledged event is applied,
    // never dropped.
    try {
      switch (event.type) {
        case "checkout.session.completed": {
          const s = event.data.object;
          // One-shot PAYMENT sessions (credit packs, reports) reach the optional
          // hook so a buyer whose success redirect never loaded still gets
          // fulfilled (credits: key minted + emailed) - claim is idempotent.
          if (s.mode === "payment" && typeof onPaymentSession === "function") { try { await onPaymentSession(s); } catch (e) { if (e?.retryEvent) stored = false; /* decided on a later delivery; any other failure never fails the webhook */ } }
          if (s.mode === "subscription" && s.subscription) {
            const id = idOf(s.subscription);
            const promo = store.get(id)?.firstPeriodCents != null ? {} : await promoPricesOf(s, id);
            // Stripe retries and reorders events: a completed-checkout event must
            // never overwrite a status the subscription lifecycle already set.
            stored = stored && await upsert(id, (cur) => ({
              ...keepPromo(cur, promo),
              consent: cur?.consent || consentRecordOf(s, { priceCents: MONITOR_PRODUCTS_ALL[s.metadata?.product]?.price ?? null }),
              customer: s.customer || cur?.customer || null, status: cur?.status || "active",
              product: s.metadata?.product || cur?.product || null, target: s.metadata?.target || cur?.target || null,
              email: cur?.status === "canceled" ? null : s.customer_details?.email || s.customer_email || cur?.email || null,
              createdAt: cur?.createdAt || new Date().toISOString(),
            }));
          }
          break;
        }
        // A delayed payment method (a bank debit, a stablecoin) completes the
        // checkout unpaid (payment_status "unpaid"), so the claim above issued
        // nothing; this event says the payment landed. The payment session takes
        // the same claim (it reads the session again and issues once, under the
        // same checks and booking). A subscription's first payment is booked by
        // its invoice.paid, so only payment sessions are handed on here.
        case "checkout.session.async_payment_succeeded": {
          const s = event.data.object;
          if (s?.mode === "payment" && typeof onPaymentSession === "function") { try { await onPaymentSession(s); } catch (e) { if (e?.retryEvent) stored = false; /* decided on a later delivery; any other failure never fails the webhook */ } }
          break;
        }
        // The delayed payment failed: nothing was issued and nothing is.
        case "checkout.session.async_payment_failed": {
          const s = event.data.object;
          console.warn(`[stripe] delayed checkout payment failed (${String(s?.mode || "unknown").slice(0, 16)}); nothing issued`);
          if (s?.mode === "payment" && typeof onPaymentSessionFailed === "function") { try { await onPaymentSessionFailed(s); } catch (e) { if (e?.retryEvent) stored = false; /* any other failure never fails the webhook */ } }
          break;
        }
        // A seller ad's card page ended unpaid. The hook is handed the order, the
        // session's id and three times, and nothing else of the session.
        case "checkout.session.expired": {
          const s = event.data.object, order = s?.metadata?.seller_ad;
          if (s?.mode === "payment" && typeof order === "string" && typeof onCheckoutExpired === "function") {
            try { await onCheckoutExpired({ order, session: String(s.id || ""), openedAt: Number(s.created) * 1000, expiresAt: Number(s.expires_at) * 1000, at: eventMs(event) }); } catch (e) { if (e?.retryEvent) stored = false; /* any other failure never fails the webhook */ }
          }
          break;
        }
        // A charge on a seller ad's payment failed. Only whether the processor's own
        // check stopped it is read: the outcome's type, against the types the private
        // table lists (src/credits-guards.js flagged.outcomeTypes; with no table it
        // reads as declined). The attempt is counted from
        // payment_intent.payment_failed below, which is sent for each of them.
        case "charge.failed": {
          const obj = event.data.object, order = obj?.metadata?.seller_ad;
          if (typeof order === "string" && typeof onPaymentTryFailed === "function") {
            try { await onPaymentTryFailed({ order, outcome: creditsGuards()?.flagged?.outcomeTypes.includes(String(obj?.outcome?.type)) ? "blocked" : "declined", counts: false, at: eventMs(event) }); } catch (e) { if (e?.retryEvent) stored = false; /* any other failure never fails the webhook */ }
          }
          break;
        }
        case "customer.subscription.created":
        case "customer.subscription.updated": {
          const sub = event.data.object;
          const evAt = Number(event.created);
          stored = stored && await upsert(sub.id, (cur) => {
            const ids = {
              customer: sub.customer || cur?.customer || null,
              product: sub.metadata?.product || cur?.product || null,
              target: sub.metadata?.target || cur?.target || null,
            };
            // An event older than the status on the record fills only what
            // the record lacks.
            if (statusStale(cur, evAt)) return ids;
            return {
              ...ids, status: sub.status, currentPeriodEnd: periodEndOf(sub), cancelAtPeriodEnd: !!sub.cancel_at_period_end,
              // Canceled by any path: the email goes, as on the deleted event.
              ...(sub.status === "canceled" ? { email: null } : {}),
              ...(Number.isFinite(evAt) ? { statusEventAt: Math.max(Number(cur?.statusEventAt) || 0, evAt) } : {}),
            };
          });
          break;
        }
        case "customer.subscription.deleted": {
          const sub = event.data.object;
          const evAt = Number(event.created);
          // The email was kept to send the monitor's reports and notices; a
          // canceled subscription is sent neither, so it is deleted here.
          stored = stored && await upsert(sub.id, (cur) => ({
            status: "canceled", email: null,
            ...(Number.isFinite(evAt) ? { statusEventAt: Math.max(Number(cur?.statusEventAt) || 0, evAt) } : {}),
          }));
          break;
        }
        case "invoice.paid": {
          // Recurring revenue lands here (the first invoice too). Hand it to the
          // accounting hook so /revenue and the operator surfaces see card
          // subscriptions, not only x402 settlements. Booked once per invoice
          // id, across containers and restarts (claimInvoiceSale).
          const inv = event.data.object;
          const subId = idOf(inv.subscription) || inv.parent?.subscription_details?.subscription || null;
          const pi = invoicePaymentIntentOf(inv);
          const charge = idOf(inv.charge);
          // Whether the stored record already booked this invoice (the file's
          // sale mark), read inside the write from the stored record.
          let seenOnRecord = false;
          // The record first: an event answered 503 (its record not stored) is
          // delivered again, so the sale is booked on the delivery that stores
          // it, never once per delivery. Every payment's ids are kept, so a
          // dispute on any of them finds this subscription.
          if (subId) {
            const paidAt = new Date().toISOString();
            stored = stored && await upsert(subId, (cur) => {
              seenOnRecord = !!inv.id && cur?.lastInvoiceId === inv.id;
              return {
                lastInvoiceId: inv.id, lastPaymentIntent: pi || cur?.lastPaymentIntent || null, lastPaidAt: paidAt,
                paidInvoiceIds: pushId(cur?.paidInvoiceIds, inv.id), paidPaymentIntents: pushId(cur?.paidPaymentIntents, pi),
                ...(pi && inv.id ? { invoiceOfPayment: pushInvoiceOf(cur?.invoiceOfPayment, pi, inv.id) } : {}),
                ...(charge ? { lastCharge: charge, paidCharges: pushId(cur?.paidCharges, charge) } : {}),
                ...periodReceiptPatch(cur, inv, subId, paidAt),
              };
            });
          }
          if (stored && typeof onInvoicePaid === "function" && inv.amount_paid > 0) {
            let first;
            try { first = await claimInvoiceSale(inv.id, seenOnRecord); } catch { first = null; }
            // The claim could not be read: not acknowledged, so Stripe delivers
            // the event again and the claim decides then.
            if (first === null) { stored = false; break; }
            if (first) { try { onInvoicePaid({ invoiceId: inv.id, subId, product: (subId && store.get(subId)?.product) || null, amountUsd: inv.amount_paid / 100, customer: inv.customer, source: cleanSaleSource((inv.parent?.subscription_details?.metadata || inv.subscription_details?.metadata || {}).source), billing: inv.customer_address || null, email: inv.customer_email || null }); } catch { /* accounting never breaks the webhook */ } }
          }
          break;
        }
        case "charge.refunded":
        case "charge.dispute.created":
        case "charge.dispute.closed":
          stored = stored && await reversed(event.type, event.data.object);
          break;
        case "refund.updated":
        case "refund.failed":
        case "charge.refund.updated": {
          // A refund changed status (pending -> succeeded, failed or canceled).
          // The credits store settles a refund it sent on request by this event
          // (matched by the refund's metadata and payment). A hook that throws
          // leaves the event unacknowledged, so Stripe delivers it again; the
          // hook is idempotent on a repeat.
          // A credits refund said to have succeeded is read as it stands now: Stripe can send that again after it failed.
          let obj = event.data.object;
          if (obj?.id && typeof onRefundUpdated === "function") {
            try {
              if (obj.status === "succeeded" && obj.metadata?.credits_refund_request) {
                const r = await stripe.refunds.retrieve(obj.id, {}, { timeout: 8000, maxNetworkRetries: 1 });
                if (r?.id !== obj.id || typeof r.status !== "string") throw unreadAs("refund_shape");
                obj = { ...obj, status: r.status };
              }
              await onRefundUpdated(obj);
            } catch { stored = false; }
          }
          if (["failed", "canceled"].includes(obj?.status) && idOf(obj.charge) && idOf(obj.payment_intent) && typeof onChargeTotal === "function") {
            try { if (!await refundFell(obj)) stored = false; } catch { stored = false; }
          }
          break;
        }
        case "radar.early_fraud_warning.created": {
          // The card network warned that a payment may be fraudulent. A credits
          // key that payment loaded is frozen and its unspent balance listed
          // for a person (the hook; refunded with no person only for a case the
          // network stopped itself, src/card-case.js, which a warning names
          // only if Stripe sends it). A hook that throws, or a refund that must wait for a
          // running call, leaves the event unacknowledged, so Stripe delivers it
          // again; the hook is idempotent on a repeat.
          const obj = event.data.object;
          const pi = idOf(obj?.payment_intent);
          if (pi && typeof onFraudWarning === "function") {
            try { const r = await onFraudWarning(pi, { warningId: obj?.id || null, caseType: caseTypeOf(obj) }); if (r && (r.status === "in_flight" || r.status === "retry" || r.status === "error")) stored = false; }
            catch { stored = false; }
          }
          break;
        }
        case "payment_intent.payment_failed": {
          // A credits payment that did not go through counts against its
          // purchase checks (the hook); other payments are not read.
          const obj = event.data.object;
          if (obj?.metadata?.credits_pack && typeof onPaymentFailed === "function") {
            const card = obj?.last_payment_error?.payment_method?.card || null;
            try { await onPaymentFailed({ source: typeof obj.metadata.ref_source === "string" ? obj.metadata.ref_source : null, cardFingerprint: card?.fingerprint || null }); } catch { /* never fail the webhook on a hook */ }
          }
          // A seller ad's payment that did not go through: one attempt on its order.
          // The hook is handed the order, a coarse word and the event's time: no
          // error, code, card or holder of the payment leaves this handler.
          const order = obj?.metadata?.seller_ad;
          if (typeof order === "string" && typeof onPaymentTryFailed === "function") {
            try { await onPaymentTryFailed({ order, outcome: "declined", counts: true, at: eventMs(event) }); } catch (e) { if (e?.retryEvent) stored = false; /* any other failure never fails the webhook */ }
          }
          break;
        }
        case "customer.tax_id.updated": {
          // A tax ID's check with the authority finished (verified or not):
          // a credits session held for it is claimed again (the hook).
          const obj = event.data.object;
          const customer = idOf(obj?.customer);
          if (customer && typeof onTaxIdUpdated === "function") { try { await onTaxIdUpdated(customer); } catch { /* never fail the webhook on a hook */ } }
          break;
        }
        case "charge.dispute.funds_withdrawn": {
          // The disputed amount left our balance. A backstop for a create that
          // never arrived: the credits key that payment loaded is frozen when
          // no dispute on it is recorded yet (src/credits.js
          // disputeFundsWithdrawn). A hook that throws leaves the event
          // unacknowledged, so Stripe delivers it again.
          const obj = event.data.object;
          const pi = idOf(obj?.payment_intent);
          if (pi && typeof onDisputeFundsWithdrawn === "function") {
            try { await onDisputeFundsWithdrawn(pi, { disputeId: typeof obj?.id === "string" ? obj.id : null }); } catch { stored = false; }
          }
          break;
        }
        default: break; // ignore unrelated events
      }
    } catch (e) {
      await dropEvent(eventKey, mine);
      await countFailing(eventKey, event);
      throw e;
    }
    if (!stored) {
      // Database mode: a record waits in the local journal (a backstop). The
      // event is not acknowledged until the record is in the database, so
      // Stripe delivers it again; its id is forgotten so that retry is applied.
      await dropEvent(eventKey, mine);
      await countFailing(eventKey, event);
      const e = new Error("Webhook received; its record is not stored yet, retry later");
      e.statusCode = 503;
      throw e;
    }
    await finishEvent(eventKey, mine);
    await noteDone(eventKey, event).catch(() => {});
    return { received: true, type: event.type };
  }

  // Re-read a subscription's CURRENT status from Stripe and store it. The
  // scheduler calls this before every PAID run so a cancellation/card failure
  // the webhook has not (yet) delivered still stops fulfillment. Returns the
  // status, or null when Stripe could not be read (caller decides).
  async function refreshStatus(subId) {
    if (!subId) return null;
    try {
      const sub = await stripe.subscriptions.retrieve(subId);
      if (sub?.status) { const at = liveReadAt(); await upsert(subId, (cur) => ({ status: sub.status, currentPeriodEnd: periodEndOf(sub), cancelAtPeriodEnd: !!sub.cancel_at_period_end, statusEventAt: Math.max(Number(cur?.statusEventAt) || 0, at), ...(sub.status === "canceled" ? { email: null } : {}) })); return sub.status; }
    } catch { /* unreadable */ }
    return null;
  }

  // Stripe-hosted Customer Portal for self-serve manage/cancel.
  async function portalSession(customerId) {
    if (!customerId) { const e = new Error("No customer"); e.statusCode = 400; throw e; }
    const s = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: `${baseUrl}/monitors` });
    return { url: s.url };
  }

  // Active subscriptions for a given product kind (the scheduler in 2b reads these).
  function listActive(kind) {
    const out = [];
    for (const rec of store.values()) {
      if (rec.status === "active" && !rec.disputed && (!kind || MONITOR_PRODUCTS_ALL[rec.product]?.kind === kind)) out.push(rec);
    }
    return out;
  }
  // Subscriptions a dispute holds out of fulfillment (the operator view):
  // Stripe may still bill one whose dispute ended without the closed event
  // reaching us, so each is listed with what is known of the dispute.
  function listDisputed() {
    const out = [];
    for (const rec of store.values()) {
      if (rec?.disputed !== true) continue;
      out.push({ subId: rec.subId, product: rec.product || null, target: rec.target || null, status: rec.status || null, disputedAt: rec.disputedAt || null, disputeOutcome: rec.disputeOutcome || null, lastPaymentIntent: rec.lastPaymentIntent || null, lastInvoiceId: rec.lastInvoiceId || null });
    }
    return out.sort((a, b) => String(b.disputedAt || "").localeCompare(String(a.disputedAt || "")));
  }
  const get = (subId) => store.get(subId) || null;
  // Card subscriptions a checkout email can still manage (the "Already
  // subscribed?" form on /monitors). Reads the stored records only, never
  // Stripe; in database mode it reloads first so a subscription recorded by
  // the other container is found.
  async function findManageableByEmail(email) {
    const want = normEmail(email);
    if (!want) return [];
    await reload().catch(() => 0);
    const out = [];
    for (const [subId, rec] of store) {
      if (rec?.customer && MANAGEABLE.has(rec.status) && normEmail(rec.email) === want) out.push({ ...rec, subId });
    }
    return out;
  }

  // One card subscription by id, when it can still be managed (the fresh-link
  // action on an expired manage link). Stored records only, never Stripe;
  // reloads when the id is not held, as the lookup by email does.
  async function manageableById(subId) {
    if (!subId) return null;
    let rec = store.get(subId) || null;
    if (!rec) { await reload().catch(() => 0); rec = store.get(subId) || null; }
    return rec?.customer && MANAGEABLE.has(rec.status) ? { ...rec, subId } : null;
  }

  // Operator surface: is Stripe delivering, and are we accepting? A snapshot
  // (never the live object), counts + timestamps only.
  function webhookStats() {
    return { ...tally, byType: { ...tally.byType }, configured: webhookSecrets().length > 0 };
  }

  return { createCheckout, recordFromSession, handleWebhook, portalSession, listActive, listDisputed, listUnread, rereadUnread, get, findManageableByEmail, manageableById, refreshStatus, webhookStats, reload, replayPending, ready: () => ready, _store: store };
}

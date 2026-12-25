// The wind-down run: the code path behind the /terms promise "If the service
// stops". Run only by a person, while the wind-down switch is on
// (src/wind-down.js), through the operator routes
// (GET /__operator/wind-down/refunds.json, POST /__operator/wind-down/refunds)
// that scripts/credits-winddown-refund.js drives, dry run first.
//
//   - Prepaid credits: each unspent balance is refunded to the payments
//     that loaded it, newest first, never more than a payment has left, under
//     one Stripe idempotency key per part and after reading what the charge
//     already shows (src/credits.js windDownRefund, the same send a holder's
//     own refund request makes). The key is disabled as `refunded-winddown`
//     and its balance is zero. A refund the card refuses (closed or expired,
//     or a charge too old to refund) is listed as needs-other-method and
//     never sent again here; the operator then records it paid by another
//     method or hands it back to the balance, where unclaimed it follows the
//     unclaimed-property path.
//   - Prepaid credits a wallet paid for (a top-up over MPP,
//     src/credits-purchase.js): the unspent share each wallet payment still
//     funds is booked as owed in the refund ledger to the wallet that paid,
//     keyed on that payment's transaction (so a second pass books nothing),
//     and the existing human-run refund job repays it. Nothing is sent from
//     here. Such a key reads `owed-by-hand` once every share is booked, and
//     its request closes when the ledger shows the share paid.
//   - Only Stripe's own refusal (src/stripe-refused.js), or a refund it made
//     that failed, lists anything as needs-other-method. After a timeout, a
//     lost connection, a 409, a 429 or a 5xx the outcome is not known: a later
//     pass reads the payment's refunds and repeats the same request.
//   - The needs-other-method list says, for each payment, which refunds Stripe
//     has on it now. A live pass marks a listed row done when ours is among
//     them, and sends nothing for it.
//   - Card monitors: the unused part of the period paid, measured from the
//     wind-down's start (stamped once in the run's book by the first live
//     pass, so every pass and replica computes the same amount for the same
//     idempotency key; cleared when the switch is turned off or a new
//     wind-down starts, so a later wind-down never reads an old start), is
//     refunded (rounded down to the cent), then the subscription is canceled.
//     What was paid is read from Stripe: the invoice's own amount_paid and
//     every payment behind it, which must add up
//     (src/stripe-invoice-payments.js). An answer that is missing, cut short
//     or does not add up is "not known yet": the monitor keeps its
//     subscription and an `error` row, and a later pass reads again.
//   - A refund is split over the invoice's payments, one idempotency key per
//     subscription, invoice and payment, each amount fixed in the book before
//     it is sent. Refunds already on a payment lower what it has left, and
//     those made since the wind-down's start count toward what is owed.
//   - A card monitor is done when Stripe says every refund succeeded, or when
//     nothing is owed and the row says why (`proof`). While Stripe holds a
//     refund as pending the row stays open and is read again.
//   - Wallet (MPP) monitors: the unused part of the period paid, measured
//     from the same start, is booked as
//     owed in the refund ledger, keyed on the period's own transaction (so a
//     second pass books nothing), and the existing human-run refund job
//     repays it; the subscription ends at once.
//   - The dry run prices from the stored start too, or from now when no live
//     pass has stamped one (its `pricedFrom` says which).
//   - One live pass at a time in a process: a second pass while one runs is
//     refused (409), so two passes never send one refund with two amounts.
//   - A balance or period disabled for a refund or a dispute is skipped, as
//     /terms says; a key with a call in flight waits for the next pass.
//
// Counts and totals only in anything a log or a workflow prints; key ids and
// subscription ids only in the operator's needs-other-method view.
import { SKIP_UPDATE } from "./json-document.js";
import { refusedByStripe, tooSoonToRepeat, liveRefundsOf, refundsOf } from "./stripe-refused.js";
import { readInvoicePayments, unread } from "./stripe-invoice-payments.js";

const GONE_REFUND = new Set(["failed", "canceled"]);
const MANAGED_CARD = new Set(["active", "trialing", "past_due", "unpaid", "incomplete"]);
const idOf = (x) => (typeof x === "string" ? x : x?.id || null);
// The invoices that bill a period: any other (a change of plan, one made by
// hand) does not say what the period cost.
const PERIOD_REASONS = new Set(["subscription_create", "subscription_cycle"]);
const word = (e) => String(e?.unread || (e?.statusCode ? `stripe_${e.statusCode}` : "stripe_unread")).slice(0, 60);
// ---- a card monitor's row in the book: { state, invoiceId, cents, parts }.
// A part is one payment's share: { pi, cents, key, state, refundId, first, last }.
// Rows written before parts existed name one payment, or none.
const oldKey = (b) => `winddown-sub-${b.subId}-${b.invoiceId}`;
const partsOf = (b) => (Array.isArray(b?.parts) ? b.parts : b?.pi ? [{ pi: b.pi, cents: b.cents, key: oldKey(b), state: b.state, refundId: b.refundId || null, ...(b.first ? { first: b.first, last: b.last } : {}) }] : []);
const STATE_ORDER = ["error", "pending", "needs-other-method", "skipped"];
const stateOf = (parts) => STATE_ORDER.find((x) => parts.some((p) => (p.state || "error") === x)) || "done";
const centsIn = (b, state) => (Array.isArray(b.parts) ? b.parts.filter((p) => p.state === state).reduce((n, p) => n + p.cents, 0) : b.state === state ? Number(b.cents) || 0 : 0);
// Nothing more to do for it: a done row names its refund, or the proof that
// nothing was owed. Any other done row is read again.
const settled = (b) => b?.state === "skipped" || b?.state === "needs-other-method" || (b?.state === "done" && Boolean(b.refundId || b.proof));
// The billing period lives on the subscription item (older API versions put
// it on the subscription itself).
const periodOf = (sub) => {
  const item = sub?.items?.data?.[0];
  const start = Number(item?.current_period_start ?? sub?.current_period_start);
  const end = Number(item?.current_period_end ?? sub?.current_period_end);
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start: start * 1000, end: end * 1000 } : null;
};
// A refund that succeeded can still fail, up to 30 days later
// (docs.stripe.com/refunds, read 2026-12-24): a done row's refund is read
// again by a pass, once a day at most, for this long.
const RECHECK_MS = 60 * 86_400_000;
const START_ID = "meta:start";
const usd = (cents) => Math.round(Number(cents) || 0) / 100;
const sumUsd = (xs) => Number(xs.reduce((a, x) => a + (Number(x) || 0), 0).toFixed(2));

/**
 * @param {object} d
 * @param {object} [d.credits]     the credits store (src/credits.js)
 * @param {object} [d.subs]        the card subscription store (src/stripe-subscriptions.js)
 * @param {object} [d.mppSubs]     the MPP subscription engine (src/mpp-subscriptions.js)
 * @param {object} [d.stripe]      a Stripe client
 * @param {(row)=>Promise<string>|string} [d.recordOwed]  recordRefundOwedVerdict (src/refund-ledger.js)
 * @param {object} d.book          { get(id), put(id, rec), all() }: the run's own record of each monitor it handled
 * @param {()=>number} [d.now]
 */
export function createWindDownRun({ credits = null, subs = null, mppSubs = null, stripe = null, recordOwed = null, book, now = () => Date.now(), log = console.log }) {
  // One skipped for a dispute is open again once the dispute is decided for us.
  const closed = (b) => settled(b) && !(b.state === "skipped" && subs?._store?.get(b.subId)?.disputed === false);
  // ---- card monitors -------------------------------------------------------
  // The managed subscriptions, and any with a refund whose outcome is not
  // known yet (`error` in the book), whatever became of the subscription.
  async function cardCandidates() {
    if (!subs?._store) return [];
    const out = [];
    for (const [subId, rec] of subs._store) {
      if (!rec || !MANAGED_CARD.has(rec.status)) continue;
      out.push({ subId, disputed: rec.disputed === true });
    }
    const rows = (await book.all()).filter((b) => b.kind === "card" && !b.earlier);
    const listed = new Set(out.map((c) => c.subId));
    for (const b of rows) if (!closed(b) && !listed.has(b.subId)) out.push({ subId: b.subId, disputed: subs._store.get(b.subId)?.disputed === true });
    // Those never tried come first, then the longest waiting, so a monitor
    // that cannot be settled yet never keeps a pass from the others.
    const at = new Map(rows.map((b) => [b.subId, String(b.at || "")]));
    return out.sort((a, b) => { const x = at.get(a.subId) || "", y = at.get(b.subId) || ""; return x < y ? -1 : x > y ? 1 : 0; });
  }
  // What is owed on one invoice: { parts } to refund, or { proof } that
  // nothing is. Throws (`unread`) whenever Stripe's answers do not say.
  async function cardOwed(subId, sub, startMs) {
    const period = periodOf(sub);
    if (!period) throw unread("no_period");
    const fraction = Math.min(1, Math.max(0, (period.end - startMs) / (period.end - period.start)));
    if (fraction === 0) return { parts: [], proof: "period_used" };
    const invoiceId = idOf(sub.latest_invoice);
    const { invoice, paid, open } = await readInvoicePayments(stripe, invoiceId);
    if (!["open", "paid", "uncollectible", "void"].includes(invoice.status)) throw unread("invoice_not_final");
    if (invoice.billing_reason && !PERIOD_REASONS.has(invoice.billing_reason)) throw unread("invoice_for_something_else");
    // A payment still on its way is not "nothing paid".
    if (invoice.status === "open") {
      for (const o of open) {
        const pi = idOf(o.payment?.payment_intent);
        const st = pi ? (await stripe.paymentIntents.retrieve(pi))?.status : null;
        if (!st || st === "processing" || st === "succeeded" || st === "requires_capture") throw unread("payment_on_its_way");
      }
    }
    if (!paid.length) return { parts: [], proof: "nothing_paid" };
    let owed = Math.floor(invoice.amount_paid * fraction);
    if (owed === 0) return { parts: [], proof: "under_one_cent" };
    const shares = [];
    for (const p of paid) {
      // Ours are found again when the part is settled.
      const others = p.pi ? (await refundsOf(stripe, p.pi)).filter((x) => !GONE_REFUND.has(x?.status) && !oursOn(x, subId, invoiceId)) : [];
      if (others.some((x) => x?.status !== "succeeded" || !Number.isSafeInteger(x.amount))) throw unread("earlier_refund_open");
      const back = (xs) => xs.reduce((n, x) => n + x.amount, 0);
      owed -= back(others.filter((x) => Number(x.created) * 1000 >= startMs));
      shares.push({ pi: p.pi, left: Math.max(0, p.cents - back(others)) });
    }
    const parts = [];
    for (const { pi, left } of shares) {
      const cents = Math.min(left, owed);
      if (!(cents > 0)) continue;
      owed -= cents;
      parts.push(pi ? { pi, cents, key: `winddown-sub-${subId}-${invoiceId}-${pi}` } : { pi: null, cents, state: "needs-other-method", why: "paid_outside_stripe" });
    }
    return parts.length ? { parts } : { parts, proof: "already_refunded" };
  }
  const oursOn = (x, subId, invoiceId) => x?.metadata?.winddown_sub === subId && x?.metadata?.winddown_invoice === String(invoiceId || "");
  // One part's refund: found on its payment, or sent. `save` writes the try in
  // the book first, so a pass that never learns the outcome leaves what the
  // next one repeats: the same amount under the same key.
  // `send` false (its payment is disputed): only what became of a try is read.
  async function settlePart(subId, invoiceId, part, save, send = true) {
    if (part.state === "done" || part.state === "needs-other-method") return part;
    const readAt = now();
    let all;
    try { all = await refundsOf(stripe, part.pi); } catch (e) { return { ...part, state: "error", why: word(e) }; }
    const ours = all.filter((x) => oursOn(x, subId, invoiceId));
    let r = ours.find((x) => x.status === "succeeded") || ours.find((x) => !GONE_REFUND.has(x.status)) || ours[0] || null;
    if (!r) {
      // An hour after the last try, a refund it made is in the list: none was.
      if (!send) return part.refundId || (part.last && readAt - part.last < 3_600_000) ? { ...part, state: "error", why: "not_confirmed" } : { ...part, state: "skipped", why: "disputed" };
      if (part.refundId || tooSoonToRepeat(part.first ? part : null, readAt)) return { ...part, state: "error", why: "not_confirmed" };
      // Someone refunded this payment since our first try: a person decides.
      if (part.first && all.some((x) => !GONE_REFUND.has(x?.status) && Number(x.created) * 1000 >= part.first)) return { ...part, state: "needs-other-method", why: "refunded_by_hand" };
      const t = now();
      part = { ...part, state: "error", why: "not_confirmed", first: part.first ?? t, last: t };
      await save(part);
      try { r = await stripe.refunds.create({ payment_intent: part.pi, amount: part.cents, metadata: { winddown_sub: subId, winddown_invoice: String(invoiceId || "") } }, { idempotencyKey: part.key }); }
      catch (e) { return refusedByStripe(e) ? { ...part, state: "needs-other-method", why: String(e?.code || e?.raw?.code || "refused").slice(0, 60) } : part; }
      if (!r?.id) return part;
    }
    const { why: _why, ...rest } = part;
    const got = { ...rest, refundId: r.id, cents: Number.isSafeInteger(r.amount) && r.amount > 0 ? r.amount : part.cents };
    if (r.status === "succeeded") return { ...got, state: "done" };
    return GONE_REFUND.has(r.status) ? { ...got, state: "needs-other-method", why: `refund_${r.status}` } : { ...got, state: "pending" };
  }
  const cardRow = (subId, invoiceId, parts, more = {}) => {
    const why = parts.find((p) => p.why)?.why;
    return { kind: "card", subId, state: stateOf(parts), invoiceId: invoiceId || null, cents: parts.reduce((n, p) => n + p.cents, 0), refundId: parts.find((p) => p.refundId)?.refundId || null, pi: parts[0]?.pi || null, parts, ...(why ? { why } : {}), at: new Date(now()).toISOString(), ...more };
  };
  // Every part of one invoice, one after the other. Resolves the row.
  async function settleParts(subId, invoiceId, from, send = true) {
    const parts = [...from];
    for (let i = 0; i < parts.length; i++) {
      parts[i] = await settlePart(subId, invoiceId, parts[i], (p) => book.put(`card:${subId}`, cardRow(subId, invoiceId, parts.map((x, j) => (j === i ? p : x)), { state: "error" })), send);
    }
    return cardRow(subId, invoiceId, parts);
  }
  async function cardRun(subId, { disputed }, startMs) {
    const id = `card:${subId}`, prior = await book.get(id);
    if (closed(prior)) return prior.state;
    const tried = partsOf(prior).length && prior.state !== "done" ? prior : null;
    let row, sub;
    try {
      sub = await stripe.subscriptions.retrieve(subId);
      if (!sub?.status) throw unread("subscription_shape");
      const invoiceId = idOf(sub.latest_invoice);
      // Nothing is sent beside a dispute; what a try before it did is read, so a refund it made is known.
      if (disputed) row = tried ? await settleParts(subId, tried.invoiceId, partsOf(tried), false) : cardRow(subId, invoiceId, [], { state: "skipped", why: "disputed" });
      else {
        // The subscription renewed since that try: the earlier invoice's
        // refund is settled first, on a record of its own.
        if (tried && tried.invoiceId !== invoiceId) {
          const r = await settleParts(subId, tried.invoiceId, partsOf(tried));
          if (r.state === "error" || r.state === "pending") { await book.put(id, r); return r.state; }
          await book.put(`${id}:${tried.invoiceId}`, { ...r, earlier: true });
        }
        // The same invoice is asked for the same amounts as before.
        const { parts, proof } = tried?.invoiceId === invoiceId ? { parts: partsOf(tried) } : await cardOwed(subId, sub, startMs);
        row = parts.length ? await settleParts(subId, invoiceId, parts) : cardRow(subId, invoiceId, [], { proof });
      }
    } catch (e) {
      // Not known yet: nothing is sent, canceled or done. A try already in the
      // book keeps its amounts.
      const now1 = await book.get(id);
      await book.put(id, partsOf(now1).length && now1.state !== "done" ? { ...now1, at: new Date(now()).toISOString() } : cardRow(subId, idOf(sub?.latest_invoice), [], { state: "error", why: word(e) }));
      return "error";
    }
    // Before the cancel, so a later pass still finds what is not settled.
    if (row.state === "error") { await book.put(id, row); return "error"; }
    if (MANAGED_CARD.has(sub.status)) {
      try { await stripe.subscriptions.cancel(subId, { invoice_now: false, prorate: false }); }
      catch { await book.put(id, { ...row, state: "error", why: "not_canceled" }); return "error"; }
    }
    await book.put(id, row);
    return row.state;
  }

  // ---- wallet (MPP) monitors ----------------------------------------------
  function walletCandidates(at = now()) {
    if (!mppSubs?.windDownPeriods) return [];
    return mppSubs.windDownPeriods(at).filter((x) => !x.ended);
  }
  async function walletRun(x) {
    const done = await book.get(`mpp:${x.subId}`);
    if (done?.state === "done" || done?.state === "needs-other-method") {
      await mppSubs.endForWindDown(x.subId).catch(() => false);
      return done.state;
    }
    const priced = Number(x.priceUsd) > 0 && Number.isFinite(Number(x.fraction));
    const cents = priced ? Math.floor(Number(x.priceUsd) * 100 * x.fraction) : 0;
    let state = "done", why = null;
    // With no price on its record, what is owed is not known: a person finds what the wallet paid.
    if (!priced) { state = "needs-other-method"; why = "unknown_price"; }
    else if (cents > 0) {
      if (!x.tx || !x.payer || !recordOwed) { state = "needs-other-method"; why = "no_payment_record"; }
      else {
        let v;
        try { v = await recordOwed({ slug: `monitor-${x.product || "unknown"}`, network: x.network, payer: x.payer, priceUsd: usd(cents), tx: x.tx, wire: "mpp-subscription", note: "winddown-period" }); }
        catch { v = "failed"; }
        if (v === "failed") return "error";
      }
    }
    await book.put(`mpp:${x.subId}`, { kind: "mpp", subId: x.subId, state, cents: priced ? cents : null, ...(priced && !cents ? { proof: "under_one_cent" } : {}), ...(why ? { why } : {}), ...(state === "needs-other-method" ? { product: x.product || null, payer: x.payer || null, tx: x.tx || null, network: x.network || null, fraction: x.fraction } : {}), at: new Date(now()).toISOString() });
    await mppSubs.endForWindDown(x.subId).catch(() => false);
    return state;
  }

  // ---- the plan (dry run) and one bounded pass ------------------------------
  /** Counts and totals only. Moves nothing. */
  async function plan() {
    const startMs = await storedStart();
    const keys = credits ? await credits.windDownPlan() : [];
    const by = (cls) => keys.filter((k) => k.cls === cls);
    const bucket = (xs) => ({ count: xs.length, usd: sumUsd(xs.map((x) => usd(x.cents))) });
    const booked = await book.all();
    const card = await cardCandidates();
    const cardDone = booked.filter((b) => b.kind === "card");
    const cardOpen = card.filter((c) => !cardDone.some((b) => b.subId === c.subId && !b.earlier && closed(b)));
    // Those a pass has tried and not settled, with the reasons.
    const waits = cardDone.filter((b) => !b.earlier && !closed(b)), why = {};
    for (const b of waits) { const k = b.state === "pending" ? "refund_pending" : b.why || "not_confirmed"; why[k] = (why[k] || 0) + 1; }
    const refunded = cardDone.filter((b) => b.state === "done" && settled(b));
    const wallet = walletCandidates(startMs ?? now());
    const walletDone = booked.filter((b) => b.kind === "mpp");
    const walletOpen = wallet.filter((w) => !walletDone.some((b) => b.subId === w.subId && (b.state === "done" || b.state === "needs-other-method")));
    // Wallet top-ups still settling: not on any balance yet, so nothing of them is
    // refunded, and the run is not over until each is credited or booked as owed.
    const settling = (await credits?.walletTopup?.reservations?.()) || [];
    const needs = [...by("needs-other-method").map((k) => usd(k.cents)), ...booked.filter((b) => b.state === "needs-other-method").map((b) => usd(b.kind === "card" ? centsIn(b, "needs-other-method") : b.cents))];
    return {
      credits: { refund: bucket(by("refund")), pending: bucket(by("pending")), held: bucket(by("held")), skipped: bucket(by("skipped")), needsOtherMethod: bucket(by("needs-other-method")), done: bucket(by("done")), owedByHand: bucket(by("owed-by-hand")), settling: { count: settling.length, usd: sumUsd(settling.map((r) => r.micro / 1e6)) } },
      cardMonitors: { toRefund: cardOpen.filter((c) => !c.disputed).length, disputedSkipped: cardOpen.filter((c) => c.disputed).length, refunded: { count: refunded.length, usd: sumUsd(cardDone.map((b) => usd(centsIn(b, "done")))) }, waiting: { count: waits.length, why }, needsOtherMethod: cardDone.filter((b) => b.state === "needs-other-method").length },
      walletMonitors: { toBook: walletOpen.length, usd: sumUsd(walletOpen.map((w) => Math.floor((Number(w.priceUsd) || 0) * 100 * w.fraction) / 100)), booked: walletDone.filter((b) => b.state === "done").length, needsOtherMethod: walletDone.filter((b) => b.state === "needs-other-method").length },
      needsOtherMethod: { count: needs.length, usd: sumUsd(needs) },
      remaining: by("refund").length + by("pending").length + by("held").length + cardOpen.length + walletOpen.length + settling.length,
      // Monitor periods are priced from the stored start, or from now when
      // no live pass has stamped one yet.
      pricedFrom: { source: startMs == null ? "now" : "wind-down-start", at: new Date(startMs ?? now()).toISOString() },
    };
  }
  // The wind-down's start: stamped once in the book by the first live pass
  // and read by every later one (a book without putOnce stamps on a miss).
  // The stored start without stamping one (the dry run), or null.
  async function storedStart() {
    const t = Date.parse((await book.get(START_ID))?.at);
    return Number.isFinite(t) ? t : null;
  }
  /** Forget the stored start: the switch was turned off or a new wind-down
   *  starts, so the next live pass stamps its own. */
  async function clearStart() { await book.remove(START_ID); }
  async function startedAt() {
    const rec = { kind: "meta", at: new Date(now()).toISOString() };
    const stored = typeof book.putOnce === "function" ? await book.putOnce(START_ID, rec) : ((await book.get(START_ID)) || (await book.put(START_ID, rec), rec));
    const t = Date.parse(stored?.at);
    return Number.isFinite(t) ? t : Date.parse(rec.at);
  }
  /** One pass of at most `limit` items. Answers counts only. Refused (an
   *  Error with statusCode 409) while another pass runs in this process. */
  let running = false;
  async function run(opts = {}) {
    if (running) throw Object.assign(new Error("a wind-down pass is already running"), { statusCode: 409 });
    running = true;
    try { return await runPass(opts); } finally { running = false; }
  }
  async function runPass({ limit = 20 } = {}) {
    const startMs = await startedAt();
    const out = { credits: { refunded: 0, pending: 0, skipped: 0, inFlight: 0, waiting: 0, needsOtherMethod: 0, bookedOwed: 0, errors: 0, usd: 0 }, cardMonitors: { done: 0, sent: 0, pending: 0, skipped: 0, needsOtherMethod: 0, errors: 0 }, walletMonitors: { booked: 0, needsOtherMethod: 0, errors: 0 } };
    await correctListed();
    await recheckDone();
    let n = 0;
    const keys = credits ? (await credits.windDownPlan()).filter((k) => k.cls === "refund" || k.cls === "pending") : [];
    const sent = new Set();
    for (const k of keys) {
      if (n >= limit) break;
      n++;
      let r;
      try { r = await credits.windDownRefund(k.keyId); } catch { out.credits.errors++; continue; }
      const st = r?.status;
      if (st === "refunded") { out.credits.refunded++; out.credits.usd = Number((out.credits.usd + (Number(r.refundedUsd) || 0)).toFixed(2)); }
      // `blocked`: a wallet that paid into the key is on a sanctions list (the
      // key is frozen and held for a person): skipped, as the plan then reads it.
      else if (st === "skipped" || st === "disputed" || st === "blocked") out.credits.skipped++;
      // `waiting`: a paying wallet could not be screened, so nothing was sent; the next pass asks again.
      else if (st === "in_flight") out.credits.inFlight++;
      else if (st === "waiting") out.credits.waiting++;
      else if (st === "pending" && r.unconfirmed) out.credits.errors++;
      else if (st === "pending") sent.add(k.keyId);
      else if (st !== "nothing_to_refund") out.credits.errors++;
    }
    // A request still open after its send either waits on Stripe (pending) or
    // was refused by the card (needs another method), as the records now read.
    if (sent.size) {
      for (const k of await credits.windDownPlan()) {
        if (!sent.has(k.keyId)) continue;
        if (k.cls === "needs-other-method") out.credits.needsOtherMethod++;
        // Every share left is booked as owed to the wallet that paid: the hand-run refund repays it.
        else if (k.cls === "owed-by-hand") out.credits.bookedOwed++;
        else out.credits.pending++;
      }
    }
    if (stripe && subs) {
      for (const c of await cardCandidates()) {
        if (n >= limit) break;
        const prior = await book.get(`card:${c.subId}`);
        if (closed(prior)) continue;
        n++;
        let st;
        try { st = await cardRun(c.subId, c, startMs); } catch { st = "error"; }
        if (st === "done") out.cardMonitors.done++;
        else if (st === "pending") { out.cardMonitors.pending++; if (prior?.state !== "pending") out.cardMonitors.sent++; }
        else if (st === "skipped") out.cardMonitors.skipped++;
        else if (st === "needs-other-method") out.cardMonitors.needsOtherMethod++;
        else out.cardMonitors.errors++;
      }
    }
    for (const w of walletCandidates(startMs)) {
      if (n >= limit) break;
      n++;
      let st;
      try { st = await walletRun(w); } catch { st = "error"; }
      if (st === "done") out.walletMonitors.booked++;
      else if (st === "needs-other-method") out.walletMonitors.needsOtherMethod++;
      else out.walletMonitors.errors++;
    }
    log(`[wind-down] pass: credits refunded ${out.credits.refunded} ($${out.credits.usd.toFixed(2)}), pending ${out.credits.pending}, needs another method ${out.credits.needsOtherMethod}; card monitors ${out.cardMonitors.done}; wallet monitors booked ${out.walletMonitors.booked}`);
    return { ...out, plan: await plan() };
  }
  // The payments of a card monitor's row that need another method; those of a
  // row written before rows named them are read from its invoice.
  async function paymentsOf(b) {
    const parts = partsOf(b);
    if (parts.length || !b.invoiceId) return parts.length ? parts.filter((p) => p.state === "needs-other-method") : [{ pi: null, cents: b.cents }];
    const { paid } = await readInvoicePayments(stripe, b.invoiceId);
    return paid.length ? paid.map((p) => ({ pi: p.pi, cents: Math.min(p.cents, b.cents) })) : [{ pi: null, cents: b.cents }];
  }
  async function monitorRead(b) {
    let payments;
    try { payments = await paymentsOf(b); } catch { return [{ payment: null, owedUsd: usd(b.cents), stripe: "could not be read", refunds: [] }]; }
    return Promise.all(payments.map((p) => refundsRead(async () => p.pi, p.cents, (x) => oursOn(x, b.subId, b.invoiceId))));
  }
  // The refunds Stripe has on one payment now. Reads only.
  async function refundsRead(getPi, owedCents, isOurs) {
    let payment = null;
    try {
      payment = await getPi();
      if (!payment) return { payment: null, owedUsd: usd(owedCents), stripe: "no payment named", refunds: [] };
      const live = await liveRefundsOf(stripe, payment);
      return { payment, owedUsd: usd(owedCents), stripe: live.length ? "refund found" : "no refund", refunds: live.map((x) => ({ id: x.id, status: x.status, usd: usd(x.amount), ours: isOurs(x) })), live };
    } catch { return { payment, owedUsd: usd(owedCents), stripe: "could not be read", refunds: [] }; }
  }
  const DISPUTED_NEXT = "the buyer disputes this payment, so Stripe refuses a refund: do not pay it by hand while the dispute is open or if the bank returned the money";
  // A share a wallet paid for (a top-up over MPP) was never a payment at Stripe.
  const WALLET_PAID = "paid from a wallet, not by card";
  const NEXT = {
    [WALLET_PAID]: "read the refund ledger for this transaction before you pay anything: Stripe holds nothing of it",
    "refund found": "Stripe already has a refund on this payment: do not pay it by hand before you have checked it there",
    "could not be read": "Stripe could not be read: do not pay it by hand until this list says what Stripe has",
    "no payment named": "the record names no payment: look the customer up in Stripe before you pay it by hand",
    "no refund": "Stripe lists no refund on this payment",
  };
  /** Every row needing another method, each with what Stripe has on its payments, five read at a time. */
  async function listed(skip = () => false) {
    const keys = credits ? (await credits.windDownPlan()).filter((k) => k.cls === "needs-other-method").map((k) => ({ row: { kind: "credits", keyId: k.keyId, usd: usd(k.cents), why: k.why || null }, read: () => Promise.all((k.payments || []).map((p) => (p.wallet ? { payment: p.tx, owedUsd: usd(p.cents), stripe: WALLET_PAID, refunds: [] } : refundsRead(async () => p.pi, p.cents, (x) => x.metadata?.credits_refund_request === k.keyId)))) })) : [];
    const mons = (await book.all()).filter((b) => b.state === "needs-other-method").map((b) => ({ row: { kind: b.kind === "card" ? "card-monitor" : "wallet-monitor", subId: b.subId, usd: b.why === "unknown_price" ? null : usd(b.kind === "card" ? centsIn(b, "needs-other-method") : b.cents), why: b.why || null, ...(b.kind === "mpp" && b.why ? { next: b.why === "unknown_price" ? "its record holds no price: read what the wallet paid from its last payment, then pay back the unused part" : "its record names no payment: find what the wallet paid before you pay it back", product: b.product ?? null, payer: b.payer ?? null, tx: b.tx ?? null, network: b.network ?? null, unusedFraction: b.fraction ?? null } : {}) }, book: b, ...(b.kind === "card" ? { read: () => monitorRead(b) } : {}) }));
    const todo = [...keys, ...mons].filter((x) => !skip(x));
    let out = [];
    for (let i = 0; i < todo.length; i += 5) {
      out = out.concat(await Promise.all(todo.slice(i, i + 5).map(async (x) => {
        if (!x.read) return { ...x, payments: null };
        const payments = await x.read();
        const word = ["refund found", "could not be read", WALLET_PAID, "no payment named"].find((w) => payments.some((p) => p.stripe === w)) || (payments.length ? "no refund" : "no payment named");
        return { ...x, payments, word };
      })));
    }
    return out;
  }
  // A listed row whose refund of ours Stripe holds is written as what it is.
  // Part of a live pass, each row read once an hour at most; sends nothing.
  const readRows = new Map();
  async function correctListed() {
    if (!stripe) return;
    const idOfRow = (x) => (x.book ? `${x.book.subId}:${x.book.invoiceId}` : x.row.keyId);
    const rows = await listed((x) => !x.read || now() - (readRows.get(idOfRow(x)) ?? -Infinity) < 3_600_000);
    for (const x of rows) {
      readRows.set(idOfRow(x), now());
      if (x.book) { await correctMonitor(x.book, x.payments); continue; }
      for (const p of x.payments) for (const r of (p.live || []).filter((y, i) => p.refunds[i].ours)) await credits.settleRefund({ ...r, payment_intent: p.payment });
    }
  }
  async function correctMonitor(b, payments) {
    const found = new Map();
    for (const p of payments) { const mine = (p.live || []).filter((_, i) => p.refunds[i].ours); const r = mine.find((y) => y.status === "succeeded") || mine[0]; if (r) found.set(p.payment, r); }
    if (!found.size) return;
    const have = partsOf(b).length ? partsOf(b) : [...found.keys()].map((pi) => ({ pi, cents: b.cents, key: oldKey(b), state: b.state }));
    const parts = have.map((p) => { const r = p.state === "needs-other-method" ? found.get(p.pi) : null; return r ? { ...p, state: r.status === "succeeded" ? "done" : "pending", refundId: r.id, cents: r.amount, why: "found_at_stripe" } : p; });
    // One still pending is read again by the next passes; an earlier invoice's
    // row is not, so it stays listed until Stripe has settled its refund.
    if (b.earlier && stateOf(parts) === "pending") return;
    await book.put(b.earlier ? `card:${b.subId}:${b.invoiceId}` : `card:${b.subId}`, cardRow(b.subId, b.invoiceId, parts, b.earlier ? { earlier: true } : {}));
  }
  // A refund of ours that Stripe now says failed or was canceled: its row is
  // owed again, listed for another method, and never sent again here.
  // Resolves true when it changed the row.
  async function reopen(b, refund) {
    let moved = false;
    const parts = partsOf(b).map((p) => {
      if (!GONE_REFUND.has(refund.status) || p.refundId !== refund.id || p.state === "needs-other-method") return p;
      moved = true;
      return { ...p, state: "needs-other-method", why: `refund_${refund.status}` };
    });
    if (!moved) return false;
    await book.put(b.earlier ? `card:${b.subId}:${b.invoiceId}` : `card:${b.subId}`, cardRow(b.subId, b.invoiceId, parts, b.earlier ? { earlier: true } : {}));
    log("[wind-down] a card monitor's refund did not go through after it was made; it is owed again and listed for another method");
    return true;
  }
  /** Stripe's word on a refund (the webhook). True when the refund is one of a card monitor's here. */
  async function refundUpdated(refund) {
    const subId = refund?.metadata?.winddown_sub;
    if (!subId || !refund.id) return false;
    for (const b of (await book.all()).filter((x) => x.kind === "card" && x.subId === subId)) await reopen(b, refund);
    return true;
  }
  // The refunds of done rows, read again. A payment that cannot be read is left for the next pass.
  async function recheckDone() {
    if (!stripe) return;
    const rows = (await book.all()).filter((b) => b.kind === "card" && partsOf(b).some((p) => p.state === "done" && p.refundId) && now() - Date.parse(b.at) < RECHECK_MS && now() - (readRows.get(`done:${b.subId}:${b.invoiceId}`) ?? -Infinity) >= 86_400_000);
    for (const b of rows) {
      const gone = [];
      try { for (const p of partsOf(b)) if (p.state === "done" && p.refundId) gone.push((await refundsOf(stripe, p.pi)).find((x) => x?.id === p.refundId && GONE_REFUND.has(x.status))); } catch { continue; }
      readRows.set(`done:${b.subId}:${b.invoiceId}`, now());
      for (const r of gone) if (r) await reopen(await book.get(b.earlier ? `card:${b.subId}:${b.invoiceId}` : `card:${b.subId}`) || b, r);
    }
  }
  /** The card monitors a pass tried and did not settle: ids, amounts and the
   *  reason. Reads the book only; the operator's view, never printed. */
  async function waiting() {
    return (await book.all()).filter((b) => b.kind === "card" && !b.earlier && !closed(b)).map((b) => ({ subId: b.subId, invoiceId: b.invoiceId || null, state: b.state === "pending" ? "refund pending at Stripe" : "not known yet, tried again by the next pass", why: b.state === "pending" ? "refund_pending" : b.why || "not_confirmed", ...(partsOf(b).length ? { usd: usd(b.cents), payments: partsOf(b).map((p) => ({ payment: p.pi, usd: usd(p.cents), refundId: p.refundId || null, state: p.state || "error" })) } : { usd: null }) }));
  }
  /** The operator's list: every balance and period that could not be
   *  refunded to its card or wallet, with ids and amounts, and for a card
   *  payment the refunds Stripe has on it at this moment (`stripe`,
   *  `payments`, `next`), to read before anyone pays a row by hand. Reads
   *  only. Never printed by the script or a workflow. */
  async function needsOtherMethod() {
    return (await listed()).map(({ row, payments, word }) => (payments ? { ...row, stripe: word, next: word === "no refund" && row.why === "charge_disputed" ? DISPUTED_NEXT : NEXT[word], payments: payments.map(({ live: _live, ...p }) => p) } : row));
  }
  return { plan, run, needsOtherMethod, waiting, clearStart, refundUpdated };
}

/** The run's book in a json-document (src/json-document.js): one body,
 *  { [id]: record }, shared across replicas through the state database. */
export function windDownBook(doc) {
  const bodyOf = (b) => (b && typeof b === "object" && !Array.isArray(b) ? b : {});
  const read = async () => bodyOf(doc.backend === "pg" ? await doc.load(null) : doc.loadSync(null));
  return {
    async get(id) { return (await read())[id] || null; },
    async put(id, rec) { const r = await doc.update((b) => ({ ...bodyOf(b), [id]: rec }), { fallback: null }); if (!r?.ok) throw new Error("the wind-down book could not be written"); },
    /** Write rec under id only when nothing is stored there; resolves what is stored. */
    async putOnce(id, rec) {
      const r = await doc.update((b) => (bodyOf(b)[id] ? SKIP_UPDATE : { ...bodyOf(b), [id]: rec }), { fallback: null });
      if (!r?.ok) throw new Error("the wind-down book could not be written");
      return bodyOf(r.body)[id] || rec;
    },
    async remove(id) { const r = await doc.update((b) => (bodyOf(b)[id] === undefined ? SKIP_UPDATE : (({ [id]: _drop, ...rest }) => rest)(bodyOf(b))), { fallback: null }); if (!r?.ok) throw new Error("the wind-down book could not be written"); },
    async all() { return Object.values(await read()); },
  };
}
/** An in-memory book (tests). */
export function memoryWindDownBook() {
  const m = new Map();
  return { async get(id) { return m.get(id) || null; }, async put(id, rec) { m.set(id, rec); }, async putOnce(id, rec) { if (!m.has(id)) m.set(id, rec); return m.get(id); }, async remove(id) { m.delete(id); }, async all() { return [...m.values()]; } };
}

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
//     refunded on that invoice's payment (rounded down
//     to the cent, never more than paid, one
//     idempotency key per subscription and invoice, a refund already on the
//     charge is found and not sent again), then the subscription is canceled.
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
import { refusedByStripe, tooSoonToRepeat, liveRefundsOf } from "./stripe-refused.js";

const LIVE_REFUND = new Set(["succeeded", "pending", "requires_action"]);
const MANAGED_CARD = new Set(["active", "trialing", "past_due", "unpaid", "incomplete"]);
const idOf = (x) => (typeof x === "string" ? x : x?.id || null);
const invoicePaymentIntentOf = (inv) => {
  const direct = inv?.payment_intent;
  if (direct) return idOf(direct);
  const p = inv?.payments?.data?.[0]?.payment?.payment_intent;
  return p ? idOf(p) : null;
};
// The billing period lives on the subscription item (older API versions put
// it on the subscription itself).
const periodOf = (sub) => {
  const item = sub?.items?.data?.[0];
  const start = Number(item?.current_period_start ?? sub?.current_period_start);
  const end = Number(item?.current_period_end ?? sub?.current_period_end);
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start: start * 1000, end: end * 1000 } : null;
};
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
    for (const b of await book.all()) {
      if (b.kind === "card" && b.state === "error" && !out.some((c) => c.subId === b.subId)) out.push({ subId: b.subId, disputed: subs._store.get(b.subId)?.disputed === true });
    }
    return out;
  }
  async function cardPlanOne(subId, startMs) {
    const sub = await stripe.subscriptions.retrieve(subId, { expand: ["latest_invoice"] });
    const inv = sub?.latest_invoice && typeof sub.latest_invoice === "object" ? sub.latest_invoice : (sub?.latest_invoice ? await stripe.invoices.retrieve(idOf(sub.latest_invoice)) : null);
    const period = periodOf(sub);
    const paid = Math.max(0, Number(inv?.amount_paid) || 0);
    const pi = invoicePaymentIntentOf(inv);
    const t = Number.isFinite(startMs) ? startMs : now();
    const fraction = period ? Math.min(1, Math.max(0, (period.end - t) / (period.end - period.start))) : 0;
    const cents = pi && paid > 0 ? Math.min(paid, Math.floor(paid * fraction)) : 0;
    return { sub, invoiceId: inv?.id || null, pi, cents, status: sub?.status || null };
  }
  const cardKey = (subId, invoiceId) => `winddown-sub-${subId}-${invoiceId}`;
  // One invoice's refund: found on the payment, or sent. The try is written in
  // the book first (`error`, with its payment, amount and times), so a pass
  // that never learns the outcome leaves what the next one repeats. Null
  // while the outcome is not known.
  async function refundInvoice(subId, { pi, invoiceId, cents }, tried) {
    const meta = { winddown_sub: subId, winddown_invoice: String(invoiceId || "") };
    const readAt = now();
    let r = null;
    try {
      const list = await stripe.refunds.list({ payment_intent: pi, limit: 100 });
      const ours = (list?.data || []).filter((x) => x?.metadata?.winddown_sub === subId && x?.metadata?.winddown_invoice === meta.winddown_invoice);
      r = ours.find((x) => LIVE_REFUND.has(x.status)) || ours[0] || null;
    } catch { return null; }
    if (!r) {
      if (tooSoonToRepeat(tried, readAt)) return null;
      const t = now();
      await book.put(`card:${subId}`, { kind: "card", subId, state: "error", cents, refundId: null, pi, invoiceId, why: "not_confirmed", first: tried?.first ?? t, last: t, at: new Date(t).toISOString() });
      try { r = await stripe.refunds.create({ payment_intent: pi, amount: cents, metadata: meta }, { idempotencyKey: cardKey(subId, invoiceId) }); }
      catch (e) { return refusedByStripe(e) ? { state: "needs-other-method", refundId: null, why: String(e?.code || e?.raw?.code || "refused").slice(0, 60) } : null; }
      if (!r?.id) return null;
    }
    return LIVE_REFUND.has(String(r.status || "")) ? { state: "done", refundId: r.id } : { state: "needs-other-method", refundId: r.id, why: `refund_${String(r.status || "failed")}` };
  }
  async function cardRun(subId, { disputed }, startMs) {
    const done = await book.get(`card:${subId}`);
    if (done?.state === "done" || done?.state === "needs-other-method" || done?.state === "skipped") return done.state;
    const tried = done?.state === "error" && done.pi ? done : null;
    const p = await cardPlanOne(subId, startMs);
    const finished = (x, r) => ({ kind: "card", subId, state: r.state, cents: x.cents, refundId: r.refundId || null, pi: x.pi, invoiceId: x.invoiceId, ...(r.why ? { why: r.why } : {}), at: new Date(now()).toISOString() });
    // The subscription renewed since that try: the earlier invoice's refund is
    // settled first, on a record of its own.
    if (!disputed && tried && tried.invoiceId !== p.invoiceId) {
      const r = await refundInvoice(subId, tried, tried);
      if (!r) return "error";
      await book.put(`card:${subId}:${tried.invoiceId}`, { ...finished(tried, r), earlier: true });
    }
    // The same invoice is asked for the same amount as before.
    const same = tried && tried.invoiceId === p.invoiceId ? tried : null;
    const item = { pi: same?.pi ?? p.pi, invoiceId: p.invoiceId, cents: same?.cents ?? p.cents };
    let r = { state: "done" };
    if (disputed) r = { state: "skipped" };
    else if (item.cents > 0) {
      r = await refundInvoice(subId, item, same);
      if (!r) return "error"; // before the cancel, so a later pass still finds it
    }
    if (p.status && MANAGED_CARD.has(p.status)) {
      try { await stripe.subscriptions.cancel(subId, { invoice_now: false, prorate: false }); }
      catch { return "error"; }
    }
    await book.put(`card:${subId}`, finished(item, r));
    return r.state;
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
    const cents = Math.floor((Number(x.priceUsd) || 0) * 100 * x.fraction);
    let state = "done", why = null;
    if (cents > 0) {
      if (!x.tx || !x.payer || !recordOwed) { state = "needs-other-method"; why = "no_payment_record"; }
      else {
        let v;
        try { v = await recordOwed({ slug: `monitor-${x.product || "unknown"}`, network: x.network, payer: x.payer, priceUsd: usd(cents), tx: x.tx, wire: "mpp-subscription", note: "winddown-period" }); }
        catch { v = "failed"; }
        if (v === "failed") return "error";
      }
    }
    await book.put(`mpp:${x.subId}`, { kind: "mpp", subId: x.subId, state, cents, ...(why ? { why } : {}), at: new Date(now()).toISOString() });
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
    const cardOpen = card.filter((c) => !cardDone.some((b) => b.subId === c.subId && !b.earlier && (b.state === "done" || b.state === "needs-other-method" || b.state === "skipped")));
    const wallet = walletCandidates(startMs ?? now());
    const walletDone = booked.filter((b) => b.kind === "mpp");
    const walletOpen = wallet.filter((w) => !walletDone.some((b) => b.subId === w.subId && (b.state === "done" || b.state === "needs-other-method")));
    const needs = [...by("needs-other-method").map((k) => usd(k.cents)), ...booked.filter((b) => b.state === "needs-other-method").map((b) => usd(b.cents))];
    return {
      credits: { refund: bucket(by("refund")), pending: bucket(by("pending")), held: bucket(by("held")), skipped: bucket(by("skipped")), needsOtherMethod: bucket(by("needs-other-method")), done: bucket(by("done")) },
      cardMonitors: { toRefund: cardOpen.filter((c) => !c.disputed).length, disputedSkipped: cardOpen.filter((c) => c.disputed).length, refunded: { count: cardDone.filter((b) => b.state === "done").length, usd: sumUsd(cardDone.filter((b) => b.state === "done").map((b) => usd(b.cents))) }, needsOtherMethod: cardDone.filter((b) => b.state === "needs-other-method").length },
      walletMonitors: { toBook: walletOpen.length, usd: sumUsd(walletOpen.map((w) => Math.floor((Number(w.priceUsd) || 0) * 100 * w.fraction) / 100)), booked: walletDone.filter((b) => b.state === "done").length, needsOtherMethod: walletDone.filter((b) => b.state === "needs-other-method").length },
      needsOtherMethod: { count: needs.length, usd: sumUsd(needs) },
      remaining: by("refund").length + by("pending").length + by("held").length + cardOpen.length + walletOpen.length,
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
    const out = { credits: { refunded: 0, pending: 0, skipped: 0, inFlight: 0, needsOtherMethod: 0, errors: 0, usd: 0 }, cardMonitors: { done: 0, skipped: 0, needsOtherMethod: 0, errors: 0 }, walletMonitors: { booked: 0, needsOtherMethod: 0, errors: 0 } };
    await correctListed();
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
      else if (st === "skipped" || st === "disputed") out.credits.skipped++;
      else if (st === "in_flight") out.credits.inFlight++;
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
        else out.credits.pending++;
      }
    }
    if (stripe && subs) {
      for (const c of await cardCandidates()) {
        if (n >= limit) break;
        const prior = await book.get(`card:${c.subId}`);
        if (prior && prior.state !== "error") continue;
        n++;
        let st;
        try { st = await cardRun(c.subId, c, startMs); } catch { st = "error"; }
        if (st === "done") out.cardMonitors.done++;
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
  // The payment of a card monitor's row; one written before rows named it is
  // read from its invoice.
  async function paymentOf(b) {
    if (b.pi) return b.pi;
    if (!b.invoiceId) return null;
    return invoicePaymentIntentOf(await stripe.invoices.retrieve(b.invoiceId, { expand: ["payments"] }));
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
  const NEXT = {
    "refund found": "Stripe already has a refund on this payment: do not pay it by hand before you have checked it there",
    "could not be read": "Stripe could not be read: do not pay it by hand until this list says what Stripe has",
    "no payment named": "the record names no payment: look the customer up in Stripe before you pay it by hand",
    "no refund": "Stripe lists no refund on this payment",
  };
  /** Every row needing another method, each with what Stripe has on its payments, five read at a time. */
  async function listed(skip = () => false) {
    const keys = credits ? (await credits.windDownPlan()).filter((k) => k.cls === "needs-other-method").map((k) => ({ row: { kind: "credits", keyId: k.keyId, usd: usd(k.cents), why: k.why || null }, read: () => Promise.all((k.payments || []).map((p) => refundsRead(async () => p.pi, p.cents, (x) => x.metadata?.credits_refund_request === k.keyId))) })) : [];
    const mons = (await book.all()).filter((b) => b.state === "needs-other-method").map((b) => ({ row: { kind: b.kind === "card" ? "card-monitor" : "wallet-monitor", subId: b.subId, usd: usd(b.cents), why: b.why || null }, book: b, ...(b.kind === "card" ? { read: async () => [await refundsRead(() => paymentOf(b), b.cents, (x) => x.metadata?.winddown_sub === b.subId && x.metadata?.winddown_invoice === String(b.invoiceId || ""))] } : {}) }));
    const todo = [...keys, ...mons].filter((x) => !skip(x));
    let out = [];
    for (let i = 0; i < todo.length; i += 5) {
      out = out.concat(await Promise.all(todo.slice(i, i + 5).map(async (x) => {
        if (!x.read) return { ...x, payments: null };
        const payments = await x.read();
        const word = ["refund found", "could not be read", "no payment named"].find((w) => payments.some((p) => p.stripe === w)) || (payments.length ? "no refund" : "no payment named");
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
      for (const p of x.payments) for (const r of (p.live || []).filter((y, i) => p.refunds[i].ours)) {
        if (x.book) await book.put(x.book.earlier ? `card:${x.book.subId}:${x.book.invoiceId}` : `card:${x.book.subId}`, { ...x.book, state: "done", refundId: r.id, pi: p.payment, why: "found_at_stripe", at: new Date(now()).toISOString() });
        else await credits.settleRefund({ ...r, payment_intent: p.payment });
      }
    }
  }
  /** The operator's list: every balance and period that could not be
   *  refunded to its card or wallet, with ids and amounts, and for a card
   *  payment the refunds Stripe has on it at this moment (`stripe`,
   *  `payments`, `next`), to read before anyone pays a row by hand. Reads
   *  only. Never printed by the script or a workflow. */
  async function needsOtherMethod() {
    return (await listed()).map(({ row, payments, word }) => (payments ? { ...row, stripe: word, next: NEXT[word], payments: payments.map(({ live: _live, ...p }) => p) } : row));
  }
  return { plan, run, needsOtherMethod, clearStart };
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

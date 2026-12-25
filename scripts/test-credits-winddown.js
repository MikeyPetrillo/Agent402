// The wind-down (src/wind-down.js, src/credits-winddown.js,
// scripts/credits-winddown-refund.js): the code path behind /terms "If the
// service stops". Offline, file backend, a Stripe stub.
//   - a dry run moves nothing;
//   - a live pass refunds exactly a key's unspent balance across its packs,
//     newest payment first, never more than a payment has left;
//   - a second pass refunds nothing more, and neither does a pass whose own
//     book was lost (the charge's refunds are read first);
//   - a card that refuses the refund lands in needs-other-method and is not
//     sent again; the operator records it paid another way or hands it back
//     to the balance, where it follows the unclaimed-property path;
//   - only a refusal by Stripe lists a row there: a send whose outcome is not
//     known is repeated under its key, and the list, a settle and a pass read
//     what Stripe has on the payment;
//   - a balance disabled for a dispute is skipped, a call in flight waits;
//   - card monitors: the unused part of the paid period is refunded on that
//     invoice, the subscription canceled, once; a disputed one is not refunded;
//   - wallet monitors: the unused part is booked owed once, the subscription ended;
//   - one live pass at a time (a second is refused 409), and a card monitor's
//     refund is measured from the wind-down start stamped once in the book,
//     so passes at different times send the same amount;
//   - the switch stops credit and monitor sales and every offering surface,
//     while a key already issued keeps its holder surfaces;
//   - the script prints counts and totals only and moves nothing on a dry run.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { stripeInvoices } from "./lib/stripe-invoices.js";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "credits-winddown-"));
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));
process.env.WIND_DOWN_FILE = join(DIR, "wind-down.json");
process.env.EMAIL_STATUS_FILE = join(DIR, "email-status.json");
delete process.env.SERVICE_WIND_DOWN;
delete process.env.CREDITS_BALANCE_MAX_USD;
process.env.CREDITS_SALES = "on";
looseCreditsChecks();

const { createCredits, hashKey, CREDIT_PACKS } = await import("../src/credits.js");
const { createWindDownRun, memoryWindDownBook, windDownBook } = await import("../src/credits-winddown.js");
const W = await import("../src/wind-down.js");
const S = await import("../src/credits-sales.js");
const { windDownMain, planLines } = await import("./credits-winddown-refund.js");
const serverSourceText = async () => (await import("./lib/server-source.js")).serverSource();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- a Stripe stub ----------------------------------------------------------
let clock = Date.parse("2026-12-01T12:00:00Z");
const sessions = {}, charges = {}, made = {}, byIdem = {};
const refusing = new Set(); // payment intents whose card refuses a refund
const tooOld = new Set();   // payment intents Stripe will not refund at all
let seq = 0;
let createAttempts = 0;
const paid = (id, pack, pi, email, meta = {}) => {
  sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email }, metadata: { credits_pack: pack, ...meta } };
  charges[pi] = { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0 };
};
const subsStripe = { subs: {}, invoices: {}, canceled: [] };
const stripe = {
  checkout: { sessions: { retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
  paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: c.amount_refunded } : null }; } },
  refunds: {
    create: async (a, opts = {}) => {
      createAttempts++;
      if (opts.idempotencyKey && byIdem[opts.idempotencyKey]) return { ...made[byIdem[opts.idempotencyKey]] };
      if (tooOld.has(a.payment_intent)) { const e = new Error("charge too old"); e.statusCode = 400; e.code = "charge_expired_for_refund"; throw e; }
      const c = charges[a.payment_intent];
      if (c.amount_refunded + a.amount > c.amount) throw new Error("amount exceeds charge");
      const status = refusing.has(a.payment_intent) ? "failed" : "succeeded";
      const r = { id: `re_${++seq}`, amount: a.amount, status, payment_intent: a.payment_intent, metadata: a.metadata || {} };
      made[r.id] = r; if (opts.idempotencyKey) byIdem[opts.idempotencyKey] = r.id;
      if (status === "succeeded") c.amount_refunded += a.amount;
      return { ...r };
    },
    retrieve: async (id) => ({ ...made[id] }),
    list: async ({ payment_intent }) => ({ data: Object.values(made).filter((r) => r.payment_intent === payment_intent).map((r) => ({ ...r })) }),
  },
  subscriptions: {
    retrieve: async (id) => { const s = subsStripe.subs[id]; if (!s) throw new Error("no sub"); return { ...s }; },
    cancel: async (id) => { subsStripe.canceled.push(id); subsStripe.subs[id].status = "canceled"; return { id, status: "canceled" }; },
  },
  ...stripeInvoices(subsStripe.invoices),
};
const refundsOn = (pi) => Object.values(made).filter((r) => r.payment_intent === pi && r.status === "succeeded").reduce((a, r) => a + r.amount, 0);
const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(DIR, "credits"), log: () => {}, now: () => clock });
const recOf = (key) => JSON.parse(readFileSync(join(DIR, "credits", `k_${hashKey(key)}.json`), "utf8"));
const spend = (key, usd) => { const a = cr.authorize(key, usd); if (!a.ok) throw new Error(`authorize ${a.reason}`); return cr.settle(a.hash, a.heldMicro, "whois"); };

// K1: a $20 pack, then a $50 top-up, $1 spent: $69 left over two payments.
paid("cs_1", "credits-20", "pi_1", "one@x.com");
const K1 = await cr.claim("cs_1");
paid("cs_1t", "credits-50", "pi_1t", "one@x.com", { credits_topup: K1.keyId, credits_account: "one@x.com" });
ok((await cr.claim("cs_1t")).status === "topped_up", "setup: K1 is topped up");
spend(K1.key, 1);
ok(cr.balance(K1.key).balanceUsd === 69, "setup: K1 holds $69 over two payments");
// K2: disputed. K3: a call in flight. K4: the card refuses refunds. K5: a charge too old.
paid("cs_2", "credits-20", "pi_2", "two@x.com"); const K2 = await cr.claim("cs_2");
cr.disableByPaymentIntent("pi_2", "disputed", { disputeId: "dp_1" });
paid("cs_3", "credits-10", "pi_3", "three@x.com"); const K3 = await cr.claim("cs_3");
const hold3 = cr.authorize(K3.key, 0.5);
ok(hold3.ok, "setup: K3 has a call in flight");
paid("cs_4", "credits-10", "pi_4", "four@x.com"); const K4 = await cr.claim("cs_4");
refusing.add("pi_4");
paid("cs_5", "credits-5", "pi_5", "five@x.com"); const K5 = await cr.claim("cs_5");
tooOld.add("pi_5");

// Card monitors: one mid-period, one disputed; wallet monitors: one mid-period.
const DAY = 86_400_000;
const subsStore = new Map([["sub_a", { subId: "sub_a", status: "active" }], ["sub_d", { subId: "sub_d", status: "active", disputed: true }], ["sub_old", { subId: "sub_old", status: "canceled" }]]);
const periodFor = (startMs, days) => ({ items: { data: [{ current_period_start: Math.floor(startMs / 1000), current_period_end: Math.floor((startMs + days * DAY) / 1000) }] } });
subsStripe.subs.sub_a = { id: "sub_a", status: "active", latest_invoice: "in_a", ...periodFor(clock - 10 * DAY, 30) };
subsStripe.subs.sub_d = { id: "sub_d", status: "active", latest_invoice: "in_d", ...periodFor(clock - 10 * DAY, 30) };
subsStripe.invoices.in_a = { id: "in_a", amount_paid: 500, payment_intent: "pi_sub_a" };
subsStripe.invoices.in_d = { id: "in_d", amount_paid: 500, payment_intent: "pi_sub_d" };
charges.pi_sub_a = { amount: 500, amount_refunded: 0 };
charges.pi_sub_d = { amount: 500, amount_refunded: 0 };
const owedBooked = [];
const ended = new Set();
const mppSubs = {
  windDownPeriods: () => (ended.has("ms_1") ? [] : [{ subId: "ms_1", product: "domain-monitor", payer: "0x" + "ab".repeat(20), tx: "0x" + "cd".repeat(32), network: "eip155:4217", priceUsd: 5, fraction: 0.5, paidThrough: "x" }]),
  endForWindDown: async (id) => { const was = ended.has(id); ended.add(id); return !was; },
};
const evidence = new Set();
const recordOwed = async (row) => { if (evidence.has(row.tx)) return "exists"; evidence.add(row.tx); owedBooked.push(row); return "minted"; };
const logs = [];
const book = memoryWindDownBook();
const run = createWindDownRun({ credits: cr, subs: { _store: subsStore }, mppSubs, stripe, recordOwed, book, now: () => clock, log: (l) => logs.push(l) });

// ---- 1. the dry run moves nothing --------------------------------------------
const before = JSON.stringify({ made, charges, b1: cr.balance(K1.key), b4: cr.balance(K4.key) });
const p0 = await run.plan();
ok(JSON.stringify({ made, charges, b1: cr.balance(K1.key), b4: cr.balance(K4.key) }) === before && subsStripe.canceled.length === 0 && owedBooked.length === 0, "a dry run (the plan) refunds, cancels and books nothing");
ok(p0.credits.refund.count === 3 && p0.credits.refund.usd === 69 + 10 + 5 && p0.credits.skipped.count === 1 && p0.credits.held.count === 1, `the plan counts the balances to refund, the disputed one skipped and the one in flight (${JSON.stringify(p0.credits)})`);
ok(p0.cardMonitors.toRefund === 1 && p0.cardMonitors.disputedSkipped === 1 && p0.walletMonitors.toBook === 1 && p0.walletMonitors.usd === 2.5, "the plan counts the card and wallet monitor periods");
ok(!/[0-9a-f]{12}/.test(JSON.stringify(p0)) && !JSON.stringify(p0).includes("sub_") && !JSON.stringify(p0).includes("@"), "the plan carries no key id, subscription id or email");

// ---- 2. a live pass -----------------------------------------------------------
const r1 = await run.run({ limit: 50 });
ok(refundsOn("pi_1t") === 5000 && refundsOn("pi_1") === 1900, `K1's $69 is refunded across both payments, newest first ($50 on the top-up, $19 on the pack; got ${refundsOn("pi_1t")} and ${refundsOn("pi_1")})`);
ok(charges.pi_1.amount_refunded <= charges.pi_1.amount && charges.pi_1t.amount_refunded <= charges.pi_1t.amount, "no payment is refunded more than it was paid");
const rec1 = recOf(K1.key);
ok(rec1.balanceMicro === 0 && rec1.disabled === true && rec1.disabledReason === "refunded-winddown" && rec1.refundRequest.state === "done" && rec1.refundRequest.cause === "winddown", "K1 reads zero, disabled as refunded-winddown, its request done");
ok(Object.values(made).filter((r) => r.payment_intent.startsWith("pi_1")).every((r) => r.metadata.credits_winddown === "1" && r.metadata.credits_refund_request === K1.keyId), "each card refund names the key and the wind-down in its metadata");
ok(refundsOn("pi_2") === 0 && recOf(K2.key).balanceMicro > 0 && recOf(K2.key).disabledReason === "disputed", "the disputed balance is skipped, as /terms says");
ok(refundsOn("pi_3") === 0 && recOf(K3.key).refundRequest === undefined, "the key with a call in flight waits for the next pass");
ok(recOf(K4.key).refundRequest.state === "failed" && recOf(K4.key).balanceMicro === 0 && refundsOn("pi_4") === 0, "a card that refuses the refund leaves the request failed and nothing refunded");
ok(recOf(K5.key).refundRequest.state === "failed", "a charge too old to refund leaves the request failed");
const nom = await run.needsOtherMethod();
ok(nom.some((x) => x.kind === "credits" && x.keyId === K4.keyId && x.usd === 10) && nom.some((x) => x.kind === "credits" && x.keyId === K5.keyId && x.usd === 5), "both land in the operator's needs-other-method list, with the key id and amount");
ok(r1.credits.refunded === 1 && r1.credits.usd === 69 && r1.credits.needsOtherMethod === 2 && r1.credits.pending === 0 && r1.plan.credits.skipped.count === 1 && r1.plan.credits.held.count === 1, `the pass counts what it did (${JSON.stringify(r1.credits)})`);
ok(refundsOn("pi_sub_a") === Math.floor(500 * (20 / 30)) && subsStripe.canceled.includes("sub_a"), `the card monitor's unused 20 of 30 days are refunded (${refundsOn("pi_sub_a")} cents) and the subscription canceled`);
ok(refundsOn("pi_sub_d") === 0 && subsStripe.canceled.includes("sub_d") && !subsStripe.canceled.includes("sub_old"), "a disputed card monitor is canceled with no refund; a canceled one is left alone");
ok(owedBooked.length === 1 && owedBooked[0].priceUsd === 2.5 && owedBooked[0].note === "winddown-period" && ended.has("ms_1"), "the wallet monitor's unused half period is booked owed for the refund run, and the subscription ended");
ok(!logs.some((l) => /[0-9a-f]{12}|sub_|ms_1|@/.test(l)), "the run's log line names no key, subscription or email");

// ---- 3. a second pass refunds nothing more ----------------------------------
const nRefunds = Object.keys(made).length, nCancels = subsStripe.canceled.length;
await run.run({ limit: 50 });
ok(Object.keys(made).length === nRefunds && owedBooked.length === 1, "a second pass sends no refund and books nothing more");
ok(recOf(K4.key).refundRequest.parts[0].failedIds === undefined || recOf(K4.key).refundRequest.parts.every((p) => p.state === "failed"), "the refused card is not sent again");
// The run's own book lost, and past Stripe's idempotency window (its keys
// last 24 hours): the charge's refunds are read first, so nothing is sent twice.
subsStripe.subs.sub_a.status = "active";
for (const k of Object.keys(byIdem)) delete byIdem[k];
const run2 = createWindDownRun({ credits: cr, subs: { _store: subsStore }, mppSubs, stripe, recordOwed, book: memoryWindDownBook(), now: () => clock, log: () => {} });
const attempts0 = createAttempts;
await run2.run({ limit: 50 });
ok(createAttempts === attempts0 && refundsOn("pi_sub_a") === Math.floor(500 * (20 / 30)) && Object.keys(made).length === nRefunds, "a pass with its book lost finds the monitor refund already on the charge and sends none");
ok(subsStripe.canceled.length >= nCancels, "control: that pass did run (it canceled the subscription again)");

// ---- 4. the key in flight, then the operator's needs-other-method actions ----
cr.release(hold3.hash, hold3.heldMicro);
await run.run({ limit: 50 });
ok(refundsOn("pi_3") === 1000 && recOf(K3.key).disabledReason === "refunded-winddown", "once its call ends, the next pass refunds K3 in full");
ok((await cr.windDownSettle(K1.keyId, { action: "paid-other", note: "x" })).status === "not_listed", "a balance refunded to its card is not in the needs-other-method list");
ok((await cr.windDownSettle(K4.keyId, { action: "return-to-balance", note: "" })).status === "invalid", "an action needs a note");
const back = await cr.windDownSettle(K4.keyId, { action: "return-to-balance", note: "card closed, holder unreachable" });
ok(back.status === "returned" && recOf(K4.key).balanceMicro === 10_000_000 && recOf(K4.key).disabled === true && !(await cr.refundRequestsOwed()).includes(K4.keyId), "handed back, the amount is the disabled key's balance again (the unclaimed-property path) and no longer owed");
const { creditDormantBy } = await import("../src/refund-dormancy.js");
ok(creditDormantBy(recOf(K4.key), clock + 3 * 366 * DAY) && !creditDormantBy(recOf(K4.key), clock - DAY), "that balance is listed by the unclaimed-property rule after three years without activity");
const other = await cr.windDownSettle(K5.keyId, { action: "paid-other", note: "paid by bank transfer" });
ok(other.status === "paid-other" && recOf(K5.key).refundRequest.state === "done" && !(await cr.refundRequestsOwed()).includes(K5.keyId), "paid another way, the request is done and not owed");
const nAfter = Object.keys(made).length;
await run.run({ limit: 50 });
ok(Object.keys(made).length === nAfter && (await run.plan()).credits.refund.count === 0, `a pass after both actions sends nothing, and the balance handed back is not refunded again (${JSON.stringify(Object.values(made).slice(nAfter))})`);

// ---- 4b. one pass at a time; amounts from the stamped start ----------------------
{
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = createWindDownRun({ credits: { windDownPlan: async () => { await gate; return []; } }, book: memoryWindDownBook(), now: () => clock, log: () => {} });
  const first = slow.run({ limit: 5 });
  let second = null;
  try { await Promise.race([slow.run({ limit: 5 }), new Promise((r) => setTimeout(r, 200))]); } catch (e) { second = e; }
  ok(second?.statusCode === 409 && /already running/.test(second.message), "a second live pass while one runs is refused 409");
  release();
  const r = await first;
  ok(r && r.credits, "the first pass finishes");
  let third = null;
  try { third = await slow.run({ limit: 5 }); } catch (e) { third = e; }
  ok(third && third.credits, "after it ends, a new pass runs");
  ok(/res\.status\(e\?\.statusCode === 409 \? 409 : 503\)/.test(await serverSourceText()), "the operator route answers the refusal 409");

  const book4 = memoryWindDownBook();
  const store4 = new Map();
  const t0 = clock;
  const at = (t) => createWindDownRun({ subs: { _store: store4 }, stripe, book: book4, now: () => t, log: () => {} });
  await at(t0).run({ limit: 5 });
  const stamp = (await book4.get("meta:start"))?.at;
  ok(stamp === new Date(t0).toISOString(), "the first live pass stamps the wind-down start in the book");
  store4.set("sub_b", { subId: "sub_b", status: "active" });
  subsStripe.subs.sub_b = { id: "sub_b", status: "active", latest_invoice: "in_b", ...periodFor(t0 - 10 * DAY, 30) };
  subsStripe.invoices.in_b = { id: "in_b", amount_paid: 300, payment_intent: "pi_sub_b" };
  charges.pi_sub_b = { amount: 300, amount_refunded: 0 };
  await at(t0 + 5 * DAY).run({ limit: 5 });
  ok(refundsOn("pi_sub_b") === Math.floor(300 * (20 / 30)), `a pass five days later refunds from the stamped start, not its own clock (${refundsOn("pi_sub_b")} cents, not ${Math.floor(300 * (15 / 30))})`);
  ok((await book4.get("meta:start"))?.at === stamp, "a later pass never moves the stamp");
  const { createJsonDocument } = await import("../src/json-document.js");
  const docBook = windDownBook(createJsonDocument({ name: "wind-down-book-test", file: join(DIR, "wind-down-book.json"), log: () => {} }));
  const once1 = await docBook.putOnce("meta:start", { kind: "meta", at: "2026-12-01T00:00:00.000Z" });
  const once2 = await docBook.putOnce("meta:start", { kind: "meta", at: "2026-12-09T00:00:00.000Z" });
  ok(once1.at === "2026-12-01T00:00:00.000Z" && once2.at === once1.at && (await docBook.get("meta:start")).at === once1.at, "the stored book writes the start once and hands back the first stamp");
  ok(!(await at(t0).needsOtherMethod()).some((x) => x.subId === undefined) && (await at(t0).plan()).cardMonitors.refunded.count === 1, "the stamp is not read as a monitor in the plan or the list");

  // The dry run prices from the same stored start, or from now (labeled) when none is stored.
  const end6 = t0 + 20 * DAY;
  const asked = [];
  const mpp6 = { windDownPeriods: (when) => { asked.push(when); return [{ subId: "ms_6", product: "domain-monitor", payer: "0x" + "ef".repeat(20), tx: "0x" + "12".repeat(32), network: "eip155:4217", priceUsd: 3, fraction: Math.min(1, (end6 - when) / (30 * DAY)) }]; }, endForWindDown: async () => true };
  const book6 = memoryWindDownBook();
  const booked6 = [];
  const at6 = (t) => createWindDownRun({ mppSubs: mpp6, recordOwed: async (row) => { booked6.push(row); return "minted"; }, book: book6, now: () => t, log: () => {} });
  const dry0 = await at6(t0).plan();
  ok(dry0.pricedFrom?.source === "now" && dry0.pricedFrom.at === new Date(t0).toISOString() && dry0.walletMonitors.usd === 2, `with no stored start the dry run prices from now and says so (${JSON.stringify(dry0.pricedFrom)}, $${dry0.walletMonitors.usd})`);
  ok(planLines(dry0).at(-1).includes("now (no live pass"), "the script labels a dry run priced from now");
  await book6.put("meta:start", { kind: "meta", at: new Date(t0).toISOString() });
  const dry5 = await at6(t0 + 5 * DAY).plan();
  ok(dry5.pricedFrom?.source === "wind-down-start" && dry5.pricedFrom.at === new Date(t0).toISOString() && dry5.walletMonitors.usd === 2, `a dry run five days on prices from the stored start, as the live pass does ($${dry5.walletMonitors.usd}, not $1.50)`);
  ok(planLines(dry5).at(-1).includes("stored wind-down start"), "the script labels a dry run priced from the stored start");
  await at6(t0 + 5 * DAY).run({ limit: 5 });
  ok(booked6.length === 1 && booked6[0].priceUsd === 2, `the live pass books the wallet period from the stored start too ($${booked6[0]?.priceUsd})`);
  ok((await book6.get("meta:start"))?.at === new Date(t0).toISOString(), "the dry run never stamps or moves the start");
  // Turning the wind-down off (or starting a new one) clears the start.
  await at6(t0).clearStart();
  ok((await book6.get("meta:start")) === null && (await at6(t0 + 9 * DAY).plan()).pricedFrom.source === "now", "a cleared start reads none: the dry run prices from now again");
  await at6(t0 + 9 * DAY).run({ limit: 5 });
  ok((await book6.get("meta:start"))?.at === new Date(t0 + 9 * DAY).toISOString(), "the next live pass after a clear stamps its own start, never the old one");
  await docBook.remove("meta:start");
  ok((await docBook.get("meta:start")) === null && (await docBook.putOnce("meta:start", { kind: "meta", at: "2026-12-20T00:00:00.000Z" })).at === "2026-12-20T00:00:00.000Z", "the stored book forgets a cleared start and takes a new one");
  const src = await serverSourceText();
  ok(/const was = windDownOn\(\);[\s\S]{0,400}if \(!st\.on \|\| !was\) startCleared = await windDownRun\(\)\.clearStart\(\)/.test(src), "the switch route clears the start when the wind-down ends or a new one starts");
}

// ---- 4c. a send whose outcome is not known, and rows listed before one was told apart ----
{
  const HOUR = 3_600_000;
  // As Stripe keeps a key: its first answer, a saved error included, for 24 hours; a request under a key still in hand is a 409.
  const world = () => {
    const w = { t: Date.parse("2026-12-05T12:00:00Z"), pay: {}, refunds: [], keys: new Map(), sends: [], faults: [], canceled: [], listDown: false, sessions: {}, subs: {}, invoices: {} };
    const fail = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code, type: statusCode === 409 ? "StripeIdempotencyError" : statusCode === 429 ? "StripeRateLimitError" : statusCode >= 500 ? "StripeAPIError" : "StripeInvalidRequestError" });
    const standing = (pi) => w.refunds.filter((r) => r.payment_intent === pi && r.status !== "failed").reduce((n, r) => n + r.amount, 0);
    w.standing = standing;
    w.stripe = {
      checkout: { sessions: { retrieve: async (id) => w.sessions[id] } },
      paymentIntents: { retrieve: async (pi) => ({ id: pi, status: w.intents?.[pi] || "succeeded", latest_charge: { amount: w.pay[pi], amount_refunded: standing(pi) } }) },
      ...stripeInvoices(w.invoices),
      subscriptions: {
        retrieve: async (id) => ({ id, status: w.subs[id].status, latest_invoice: w.subs[id].invoice, ...periodFor(w.subs[id].from, 30) }),
        cancel: async (id) => { w.canceled.push(id); w.subs[id].status = "canceled"; return { id }; },
      },
      refunds: {
        retrieve: async (id) => structuredClone(w.refunds.find((r) => r.id === id)),
        list: async ({ payment_intent, limit = 10, starting_after }) => {
          if (w.listDown) throw fail(503, "unavailable");
          const all = w.refunds.filter((r) => r.payment_intent === payment_intent), from = starting_after ? all.findIndex((r) => r.id === starting_after) + 1 : 0, n = w.refundPage || limit;
          return { object: "list", data: structuredClone(all.slice(from, from + n)), has_more: from + n < all.length };
        },
        create: async (a, o) => {
          const k = o.idempotencyKey, had = w.keys.get(k), fault = w.faults.shift();
          w.sends.push({ key: k, pi: a.payment_intent, amount: a.amount });
          if (fault === "never") throw Object.assign(new Error("connection lost"), { type: "StripeConnectionError" });
          if (fault === 409 || fault === 429 || fault === 401) throw fail(fault, "not now");
          if (had && w.t - had.at < DAY) { if (had.error) throw had.error; if (had.a.amount !== a.amount) throw fail(400, "other parameters under this key"); return structuredClone(had.r); }
          const keep = { at: w.t, a }; w.keys.set(k, keep);
          if (fault === 500) throw keep.error = fail(500, "an error on our side");
          if (fault === "refused") throw keep.error = fail(400, "too old", "charge_expired_for_refund");
          if (standing(a.payment_intent) + a.amount > w.pay[a.payment_intent]) throw keep.error = fail(400, "more than is left", "charge_already_refunded");
          const r = { id: `re_w${w.refunds.length + 1}`, object: "refund", created: Math.floor(w.t / 1000), status: fault === "pending" ? "pending" : "succeeded", amount: a.amount, payment_intent: a.payment_intent, metadata: a.metadata };
          w.refunds.push(r); keep.r = structuredClone(r);
          if (fault === "lost") throw Object.assign(new Error("connection lost"), { type: "StripeConnectionError" });
          return structuredClone(r);
        },
      },
    };
    const dir = mkdtempSync(join(DIR, "w-"));
    w.cr = createCredits({ stripe: w.stripe, baseUrl: "https://agent402.tools", storeDir: dir, log: () => {}, now: () => w.t });
    w.store = new Map(); w.book = memoryWindDownBook();
    w.make = () => createWindDownRun({ credits: w.cr, subs: { _store: w.store }, stripe: w.stripe, book: w.book, now: () => w.t, log: () => {} });
    w.run = w.make();
    w.pass = () => w.make().run({ limit: 50 });
    w.keysSent = () => new Set(w.sends.map((x) => x.key)).size;
    w.rec = (K) => JSON.parse(readFileSync(join(dir, `k_${hashKey(K.key)}.json`), "utf8"));
    w.save = (K, f) => { const file = join(dir, `k_${hashKey(K.key)}.json`), rec = w.rec(K); f(rec); writeFileSync(file, JSON.stringify(rec)); w.cr = createCredits({ stripe: w.stripe, baseUrl: "https://agent402.tools", storeDir: dir, log: () => {}, now: () => w.t }); };
    // A key with $20 on it, $15 spent: $5 of the payment is owed, so a second refund of it would fit.
    w.key = async (n = 1) => { w.sessions[`cs_${n}`] = { id: `cs_${n}`, mode: "payment", payment_status: "paid", payment_intent: `pi_k${n}`, customer_details: { email: `k${n}@x.test` }, metadata: { credits_pack: "credits-20" } }; w.pay[`pi_k${n}`] = CREDIT_PACKS["credits-20"].cents; const K = await w.cr.claim(`cs_${n}`); for (let i = 0; i < 3; i++) { const a = w.cr.authorize(K.key, 5); w.cr.settle(a.hash, a.heldMicro, "whois"); } return K; };
    // A card monitor 20 days into its 30: a third of the period is owed.
    w.sub = (id = "sub_1") => { w.store.set(id, { subId: id, status: "active" }); w.subs[id] = { status: "active", invoice: `in_${id}`, from: w.t - 20 * DAY }; w.invoices[`in_${id}`] = { amount_paid: 600, payment_intent: `pi_${id}` }; w.pay[`pi_${id}`] = 600; };
    return w;
  };
  const listOf = async (w) => (await w.make().needsOtherMethod());
  for (const fault of ["lost", "never", 500, 409, 429, 401]) {
    const w = world(); w.sub(); w.faults = [fault]; const one = await w.pass();
    ok(one.cardMonitors.errors === 1 && one.cardMonitors.needsOtherMethod === 0 && one.plan.remaining === 1 && (await listOf(w)).length === 0 && w.canceled.length === 0, `card monitor, ${fault}: nothing is listed for another method, and it waits for the next pass`);
    if (fault === 500) w.t += 25 * HOUR;
    await w.pass(); await w.pass();
    ok(w.standing("pi_sub_1") === 200 && w.keysSent() === 1 && w.canceled.length === 1 && (await w.book.get("card:sub_1")).state === "done", `card monitor, ${fault}: a later pass refunds it once, under the same key`);
    const c = world(), K = await c.key(); c.faults = [fault]; const two = await c.pass();
    ok(two.credits.errors === 1 && two.credits.needsOtherMethod === 0 && two.plan.credits.pending.count === 1 && (await listOf(c)).length === 0 && c.rec(K).refundRequest.state === "pending", `credits, ${fault}: nothing is listed for another method, and it waits for the next pass`);
    ok((await c.cr.windDownSettle(K.keyId, { action: "paid-other", note: "x" })).status === "not_listed", `credits, ${fault}: it cannot be recorded as paid another way`);
    ok((await c.cr.refundRequestsOwed()).includes(K.keyId), `credits, ${fault}: it is on the owed list at once`); if (fault === 500) c.t += 25 * HOUR;
    await c.pass(); await c.pass();
    ok(c.standing("pi_k1") === 500 && c.keysSent() === 1 && c.rec(K).refundRequest.state === "done", `credits, ${fault}: a later pass refunds it once, under the same key`);
  }
  {
    const w = world(); w.sub(); const K = await w.key(); w.faults = ["refused", "refused"]; const r = await w.pass(), l = await listOf(w);
    ok(r.cardMonitors.needsOtherMethod === 1 && r.credits.needsOtherMethod === 1 && l.length === 2 && l.every((x) => x.stripe === "no refund" && x.payments.length === 1 && x.payments[0].refunds.length === 0) && l.some((x) => x.keyId === K.keyId && x.payments[0].payment === "pi_k1" && x.payments[0].owedUsd === 5) && l.some((x) => x.subId === "sub_1" && x.payments[0].payment === "pi_sub_1"), "refused by Stripe: both are listed, each with its payment and no refund on it");
    const n = w.sends.length; await w.pass(); ok(w.sends.length === n, "and neither is sent again");
  }
  {
    // The try is in the book before Stripe is asked, so a process that stops there leaves what the next pass repeats.
    const w = world(); w.sub(); const create = w.stripe.refunds.create; let at = null;
    w.stripe.refunds.create = async (a, o) => { at ??= structuredClone(await w.book.get("card:sub_1")); return create(a, o); };
    await w.pass();
    ok(at?.state === "error" && at.parts?.[0]?.pi === "pi_sub_1" && at.parts[0].cents === 200 && at.parts[0].first === w.t && w.sends[0]?.key === at.parts[0].key, `card monitor: the amount, its key and the time are written before the refund is sent (${JSON.stringify(at?.parts?.[0] ?? null)})`);
  }
  // Tries near the end of a key's life.
  for (const what of ["card", "credits"]) {
    const w = world(); if (what === "card") w.sub(); else await w.key(); const pi = what === "card" ? "pi_sub_1" : "pi_k1", owed = what === "card" ? 200 : 500;
    w.faults = ["never", "never"]; await w.pass(); w.t += 22 * HOUR + 50 * 60_000; await w.pass(); w.t += 20 * 60_000; await w.pass();
    ok(w.sends.length === 2 && w.standing(pi) === 0, `${what}: 23 hours after the first try, with one less than an hour old, nothing is sent`);
    w.t += HOUR; await w.pass(); ok(w.sends.length === 3 && w.standing(pi) === owed, `${what}: an hour after that try, it is sent once`);
  }
  // The subscription is gone, or renewed, before the outcome is known.
  {
    const w = world(); w.sub(); w.faults = ["never"]; await w.pass(); w.store.get("sub_1").status = "canceled"; w.subs.sub_1.status = "canceled";
    ok((await w.run.plan()).remaining === 1, "a monitor canceled meanwhile still counts as remaining"); await w.pass(); ok(w.standing("pi_sub_1") === 200 && (await w.run.plan()).remaining === 0, "and is refunded by the next pass");
    const x = world(); x.sub(); x.faults = ["lost"]; await x.pass(); x.t += 11 * DAY; Object.assign(x.subs.sub_1, { invoice: "in_next", from: x.t - DAY }); x.invoices.in_next = { amount_paid: 600, payment_intent: "pi_next" }; x.pay.pi_next = 600; await x.pass();
    ok(x.standing("pi_sub_1") === 200 && x.standing("pi_next") === 600 && (await x.book.get("card:sub_1:in_sub_1")).state === "done" && x.canceled.length === 1, "one renewed meanwhile: the earlier refund is found and kept, and the new period is refunded");
    const y = world(); y.sub(); y.faults = ["never"]; await y.pass(); await y.make().clearStart(); y.t += 5 * DAY; await y.pass();
    ok(y.standing("pi_sub_1") === 200, "a start stamped anew does not change an amount already asked for");
  }
  // Rows listed by an earlier build, which wrote them after any error.
  {
    const w = world(); w.sub("sub_1"); w.sub("sub_2"); const A = await w.key(1), B = await w.key(2);
    w.faults = ["lost", "lost"]; await w.cr.windDownRefund(A.keyId); await w.cr.windDownRefund(B.keyId); // each made at Stripe
    w.refunds = w.refunds.filter((r) => r.payment_intent !== "pi_k2");
    for (const K of [A, B]) w.save(K, (rec) => { rec.refundRequest.state = "failed"; for (const p of rec.refundRequest.parts) { p.state = "failed"; p.why = "send_failed"; delete p.send; } });
    w.refunds.push({ id: "re_old", status: "succeeded", amount: 200, payment_intent: "pi_sub_1", metadata: { winddown_sub: "sub_1", winddown_invoice: "in_sub_1" } }, { id: "re_hand", status: "pending", amount: 200, payment_intent: "pi_sub_2", metadata: {} });
    for (const id of ["sub_1", "sub_2"]) { await w.book.put(`card:${id}`, { kind: "card", subId: id, state: "needs-other-method", cents: 200, refundId: null, invoiceId: `in_${id}`, why: "send_failed", at: "2026-12-05T11:00:00.000Z" }); w.store.get(id).status = "canceled"; }
    await w.book.put("mpp:ms_9", { kind: "mpp", subId: "ms_9", state: "needs-other-method", cents: 100, why: "no_payment_record" });
    const n = w.sends.length, was = JSON.stringify([w.rec(A), await w.book.all()]), l = await listOf(w), row = (id) => l.find((x) => x.keyId === id || x.subId === id);
    ok(row(A.keyId).stripe === "refund found" && row(A.keyId).payments[0].refunds[0].ours === true && row(A.keyId).payments[0].refunds[0].usd === 5 && /do not pay it by hand/.test(row(A.keyId).next), "an earlier credits row Stripe did refund: the list says so");
    ok(row(B.keyId).stripe === "no refund" && row(B.keyId).payments[0].payment === "pi_k2", "one it did not: the list says there is none");
    ok(row("sub_1").stripe === "refund found" && row("sub_1").payments[0].payment === "pi_sub_1" && row("sub_1").payments[0].refunds[0].ours === true && row("sub_2").stripe === "refund found" && row("sub_2").payments[0].refunds[0].ours === false && row("sub_2").payments[0].refunds[0].status === "pending", "card monitors too, the payment read from the invoice, a refund made by hand included");
    ok(!("stripe" in row("ms_9")), "a wallet period has no card payment to read");
    ok(w.sends.length === n && JSON.stringify([w.rec(A), await w.book.all()]) === was, "reading the list sends and changes nothing");
    w.listDown = true; const down = await listOf(w);
    ok(down.filter((x) => x.payments).every((x) => x.stripe === "could not be read" && /do not pay it by hand/.test(x.next)), "while Stripe cannot be read, the list says so");
    ok((await w.cr.windDownSettle(B.keyId, { action: "return-to-balance", note: "x" })).status === "unread" && w.rec(B).refundRequest.state === "failed", "and no row is settled"); w.listDown = false;
    const st = await w.cr.windDownSettle(A.keyId, { action: "return-to-balance", note: "holder asked" });
    ok(st.status === "already_refunded" && st.refunds[0].usd === 5 && w.rec(A).refundRequest.state === "done" && w.rec(A).balanceMicro === 0, "settling a row Stripe did refund closes it as refunded, and puts nothing back on the balance");
    await w.pass(); ok(w.sends.length === n && (await w.book.get("card:sub_1")).state === "done" && (await w.book.get("card:sub_1")).refundId === "re_old" && (await w.book.get("card:sub_2")).state === "needs-other-method" && w.rec(B).refundRequest.state === "failed", "a pass writes the monitor Stripe did refund as done, leaves the others listed, and sends nothing");
    w.refunds.push({ id: "re_hand2", status: "succeeded", amount: 500, payment_intent: "pi_k2", metadata: {} });
    ok((await w.cr.windDownSettle(B.keyId, { action: "return-to-balance", note: "x" })).status === "already_refunded" && w.rec(B).balanceMicro === 0, "a balance refunded by hand in the dashboard is not put back either");
    ok((await w.cr.windDownSettle(B.keyId, { action: "paid-other", note: "refunded in the dashboard" })).status === "paid-other" && w.rec(B).refundRequest.state === "done", "and is recorded as paid another way");
  }
  {
    const w = world(), K = await w.key(); w.faults = ["lost"]; await w.cr.windDownRefund(K.keyId);
    w.save(K, (rec) => { rec.refundRequest.state = "failed"; rec.refundRequest.parts[0].state = "failed"; rec.refundRequest.parts[0].why = "send_failed"; }); await w.pass();
    ok(w.sends.length === 1 && w.rec(K).refundRequest.state === "done", "a pass writes the earlier credits row Stripe did refund as done, and sends nothing");
  }
  // ---- what the invoice was really paid with ----
  // A third of the period is left in each: a $6.00 invoice owes $2.00.
  const row = (w, id = "sub_1") => w.book.get(`card:${id}`);
  const quiet = async (w, what) => { const r = await w.pass(), b = await row(w); ok(r.cardMonitors.errors === 1 && r.cardMonitors.done === 0 && r.plan.remaining === 1 && b.state === "error" && w.sends.length === 0 && w.canceled.length === 0, `${what}: not known, so nothing is sent, canceled or done (${b.why})`); return r; };
  {
    const w = world(); w.sub(); const read = await w.stripe.invoices.retrieve("in_sub_1"), asked = await w.stripe.invoices.retrieve("in_sub_1", { expand: ["payments"] });
    ok(!("payment_intent" in read) && !("payments" in read) && read.amount_paid === 600 && asked.payments.data[0].payment.payment_intent === "pi_sub_1", "control: an invoice names its payments only when asked");
    await w.pass(); const b = await row(w); ok(w.standing("pi_sub_1") === 200 && b.state === "done" && b.refundId === "re_w1" && w.sends[0].key === "winddown-sub-sub_1-in_sub_1-pi_sub_1", "a monitor paid by card is refunded its unused third, under a key of its subscription, invoice and payment");
  }
  const spoil = {
    "the invoice cannot be read": (w) => { w.stripe.invoices.retrieve = async () => { throw Object.assign(new Error("x"), { statusCode: 500 }); }; },
    "the payments are not in the answer": (w) => { w.stripe.invoices.retrieve = async (id) => ({ id, status: "paid", amount_paid: 600 }); w.stripe.invoicePayments.list = async () => { throw Object.assign(new Error("x"), { statusCode: 403 }); }; },
    "the list of payments is empty": (w) => { w.invoices.in_sub_1.payments = []; },
    "the list has no shape": (w) => { w.stripe.invoices.retrieve = async (id) => ({ id, status: "paid", amount_paid: 600 }); w.stripe.invoicePayments.list = async () => ({}); },
    "the payments add up to less than was paid": (w) => { w.invoices.in_sub_1.payments = [{ pi: "pi_sub_1", cents: 400 }]; },
    "a payment has no amount": (w) => { const get = w.stripe.invoices.retrieve; w.stripe.invoices.retrieve = async (id, o) => { const inv = await get(id, o); inv.payments.data[0].amount_paid = null; return inv; }; },
    "the invoice has no amount": (w) => { const get = w.stripe.invoices.retrieve; w.stripe.invoices.retrieve = async (id, o) => { const { amount_paid: _a, ...inv } = await get(id, o); return inv; }; },
    "the subscription names no invoice": (w) => { w.subs.sub_1.invoice = null; },
    "the subscription names no period": (w) => { const get = w.stripe.subscriptions.retrieve; w.stripe.subscriptions.retrieve = async (id) => ({ ...(await get(id)), items: { data: [] } }); },
    "the invoice is still a draft": (w) => { Object.assign(w.invoices.in_sub_1, { status: "draft", amount_paid: 0 }); },
    "a payment is on its way": (w) => { Object.assign(w.invoices.in_sub_1, { status: "open", amount_paid: 0, payments: [{ pi: "pi_sub_1", cents: 600, status: "open" }] }); w.intents = { pi_sub_1: "processing" }; },
    "the refunds already made cannot be read": (w) => { w.listDown = true; },
    "a refund made by hand is still pending": (w) => { w.refunds.push({ id: "re_h", status: "pending", amount: 100, created: 1, payment_intent: "pi_sub_1", metadata: {} }); },
  };
  for (const [what, f] of Object.entries(spoil)) {
    const w = world(); w.sub(); const keep = structuredClone(w.invoices.in_sub_1), was = { ...w.subs.sub_1 }, stripeWas = { inv: w.stripe.invoices.retrieve, list: w.stripe.invoicePayments.list, sub: w.stripe.subscriptions.retrieve };
    f(w); await quiet(w, what);
    ok((await w.run.waiting()).length === 1 && (await w.run.waiting())[0].subId === "sub_1" && (await w.run.plan()).cardMonitors.waiting.count === 1 && (await listOf(w)).length === 0, `${what}: the operator sees it waiting, and it is not on the list to pay by hand`);
    w.stripe.invoices.retrieve = stripeWas.inv; w.stripe.invoicePayments.list = stripeWas.list; w.stripe.subscriptions.retrieve = stripeWas.sub; w.listDown = false; w.refunds = []; w.intents = null;
    for (const k of Object.keys(w.invoices.in_sub_1)) delete w.invoices.in_sub_1[k]; Object.assign(w.invoices.in_sub_1, keep); Object.assign(w.subs.sub_1, was);
    await w.pass(); await w.pass(); ok(w.standing("pi_sub_1") === 200 && w.sends.length === 1 && w.canceled.length === 1 && (await row(w)).state === "done", `${what}: once Stripe answers, it is refunded once`);
  }
  // Nothing owed, with the proof.
  for (const [what, f, proof] of [
    ["nothing was paid", (w) => { Object.assign(w.invoices.in_sub_1, { amount_paid: 0 }); }, "nothing_paid"],
    ["the renewal was never paid", (w) => { w.subs.sub_1.status = "past_due"; Object.assign(w.invoices.in_sub_1, { amount_paid: 0, status: "open", payments: [{ pi: "pi_sub_1", cents: 600, status: "open" }] }); w.intents = { pi_sub_1: "requires_payment_method" }; }, "nothing_paid"],
    ["the period is used up", (w) => { w.subs.sub_1.from = w.t - 30 * DAY; }, "period_used"],
    ["the payment was refunded in full by hand", (w) => { w.refunds.push({ id: "re_h", status: "succeeded", amount: 600, created: 1, payment_intent: "pi_sub_1", metadata: {} }); }, "already_refunded"],
  ]) {
    const w = world(); w.sub(); f(w); await w.pass(); const b = await row(w);
    ok(b.state === "done" && b.proof === proof && b.cents === 0 && w.sends.length === 0 && w.canceled.length === 1 && (await w.run.plan()).remaining === 0, `${what}: done with its proof (${b.proof}), and the subscription is canceled`);
  }
  // Refunds already on the payment.
  for (const [what, refund, sent] of [
    ["$1.00 refunded last week", { amount: 100, created: "before" }, 200],
    ["$5.00 refunded last week", { amount: 500, created: "before" }, 100],
    ["$0.50 of it refunded by hand since the start", { amount: 50, created: "since" }, 150],
    ["$5.00 refund that failed", { amount: 500, created: "before", status: "failed" }, 200],
  ]) {
    const w = world(); w.sub(); w.refunds.push({ id: "re_h", status: "succeeded", payment_intent: "pi_sub_1", metadata: {}, ...refund, created: Math.floor((w.t - (refund.created === "before" ? 7 * DAY : 0)) / 1000) });
    await w.pass(); await w.pass(); ok(w.sends.length === 1 && w.sends[0].amount === sent && w.standing("pi_sub_1") <= 600, `${what}: ${sent} cents are sent, never more than is left`);
  }
  {
    const w = world(); w.sub(); w.refundPage = 1; for (let i = 0; i < 3; i++) w.refunds.push({ id: `re_h${i}`, status: "succeeded", amount: 180, created: 1, payment_intent: "pi_sub_1", metadata: {} });
    await w.pass(); ok(w.sends.length === 1 && w.sends[0].amount === 60, "refunds are read page after page: with $5.40 back over three pages, $0.60 is left to send");
  }
  // Several payments on one invoice.
  const two = (w, pays = [["pi_x", 450], ["pi_y", 150]]) => { w.sub(); w.invoices.in_sub_1 = { amount_paid: pays.reduce((n, p) => n + p[1], 0), payments: [{ pi: "pi_never", cents: 600, status: "canceled" }, ...pays.map(([pi, cents]) => ({ pi, cents }))] }; for (const [pi, cents] of pays) w.pay[pi] = cents; };
  {
    const w = world(); two(w); await w.pass(); ok(w.standing("pi_x") === 200 && w.standing("pi_y") === 0 && w.standing("pi_never") === 0 && (await row(w)).state === "done", "two payments: the first covers what is owed, and a canceled one is not used");
    const v = world(); two(v); v.subs.sub_1.from = v.t - 3 * DAY; await v.pass(); await v.pass(); // 27 of 30 days left: $5.40
    ok(v.standing("pi_x") === 450 && v.standing("pi_y") === 90 && v.sends.length === 2 && v.keysSent() === 2 && (await v.run.plan()).cardMonitors.refunded.usd === 5.4, "more than one payment holds: split over both, each under its own key");
    for (const fault of ["lost", "never"]) {
      const u = world(); two(u); u.subs.sub_1.from = u.t - 3 * DAY; u.faults = [null, fault]; await u.pass();
      ok((await row(u)).state === "error" && u.canceled.length === 0, `the second refund's answer ${fault}: the monitor is not done`);
      await u.pass(); ok(u.standing("pi_x") === 450 && u.standing("pi_y") === 90 && u.keysSent() === 2 && u.sends.filter((x) => x.pi === "pi_x").length === 1 && (await row(u)).state === "done", "the next pass finishes the second under the same key and leaves the first alone");
    }
    const n = world(); two(n); n.subs.sub_1.from = n.t - 3 * DAY; n.faults = [null, "refused"]; await n.pass(); const l = await listOf(n), p = await n.run.plan();
    ok((await row(n)).state === "needs-other-method" && l.length === 1 && l[0].usd === 0.9 && l[0].payments.length === 1 && l[0].payments[0].payment === "pi_y" && p.cardMonitors.refunded.usd === 4.5 && p.needsOtherMethod.usd === 0.9, "one of two refused: only its share is listed for another method, and the other counts as refunded");
    const many = world(); two(many, Array.from({ length: 130 }, (_, i) => [`pi_m${i}`, 10])); many.subs.sub_1.from = many.t; await many.pass();
    ok(many.refunds.length === 130 && many.refunds.reduce((a, r) => a + r.amount, 0) === 1300 && (await row(many)).state === "done", "130 payments are read page after page, and each is refunded");
    const o = world(); o.sub(); o.invoices.in_sub_1 = { amount_paid: 600, payments: [{ type: "payment_record", cents: 600 }] }; await o.pass(); const lo = await listOf(o);
    ok((await row(o)).state === "needs-other-method" && lo[0].usd === 2 && lo[0].stripe === "no payment named" && o.sends.length === 0, "paid outside Stripe: what is owed is listed for another method, never read as nothing");
  }
  // Pending at Stripe is not done.
  {
    const w = world(); w.sub(); w.faults = ["pending"]; const r = await w.pass(); const b = await row(w), wait = await w.run.waiting();
    ok(b.state === "pending" && r.cardMonitors.pending === 1 && r.cardMonitors.sent === 1 && r.cardMonitors.done === 0 && r.plan.remaining === 1 && r.plan.cardMonitors.refunded.count === 0 && w.canceled.length === 1 && wait[0].why === "refund_pending", "a refund Stripe holds as pending: the subscription is canceled, and the monitor is not done");
    ok((await w.pass()).cardMonitors.sent === 0 && w.sends.length === 1, "it is read again, never sent again"); w.refunds[0].status = "succeeded"; await w.pass();
    ok((await row(w)).state === "done" && w.sends.length === 1 && (await w.run.plan()).remaining === 0, "succeeded, it is done");
    const v = world(); v.sub(); v.faults = ["pending"]; await v.pass(); v.refunds[0].status = "failed"; await v.pass();
    ok((await row(v)).state === "needs-other-method" && (await row(v)).why === "refund_failed" && v.sends.length === 1, "failed, it needs another method and is not sent again");
  }
  // A person refunded it by hand after a try whose outcome was lost.
  {
    const w = world(); w.sub(); w.faults = ["never"]; await w.pass(); w.t += HOUR; w.refunds.push({ id: "re_h", status: "succeeded", amount: 200, created: Math.floor(w.t / 1000), payment_intent: "pi_sub_1", metadata: {} }); await w.pass();
    ok(w.sends.length === 1 && w.standing("pi_sub_1") === 200 && (await listOf(w))[0].stripe === "refund found", "refunded by hand since our try: nothing more is sent, and a person decides");
  }
  {
    const w = world(); w.sub(); w.stripe.refunds.create = async () => { throw Object.assign(new Error("x"), { statusCode: 400, code: "charge_disputed", type: "StripeInvalidRequestError" }); }; await w.pass();
    ok(/do not pay it by hand while the dispute is open/.test((await listOf(w))[0].next), "refused because the payment is disputed: the list says not to pay it by hand");
  }
  // Rows of the earlier build.
  {
    const w = world(); w.sub("sub_1"); w.sub("sub_2"); w.sub("sub_3");
    await w.book.put("card:sub_1", { kind: "card", subId: "sub_1", state: "done", cents: 0, refundId: null, pi: null, invoiceId: "in_sub_1", at: "2026-12-05T11:00:00.000Z" }); w.store.get("sub_1").status = "canceled"; w.subs.sub_1.status = "canceled";
    await w.book.put("card:sub_2", { kind: "card", subId: "sub_2", state: "error", cents: 200, refundId: null, pi: "pi_sub_2", invoiceId: "in_sub_2", why: "not_confirmed", first: w.t - HOUR, last: w.t - HOUR, at: "2026-12-05T11:00:00.000Z" });
    await w.book.put("card:sub_3", { kind: "card", subId: "sub_3", state: "done", cents: 200, refundId: "re_z", pi: "pi_sub_3", invoiceId: "in_sub_3", at: "2026-12-05T11:00:00.000Z" });
    ok((await w.run.plan()).cardMonitors.toRefund === 2, "a done row with no refund and no proof is open again"); await w.pass();
    ok(w.standing("pi_sub_1") === 200 && (await row(w)).state === "done" && w.standing("pi_sub_2") === 200 && w.sends.find((x) => x.pi === "pi_sub_2").key === "winddown-sub-sub_2-in_sub_2" && w.standing("pi_sub_3") === 0, "it is refunded; a try in the book repeats under the key it was made with; a refunded one is left alone");
  }
  // A refund that succeeded and fails later, told by the webhook or found by a later pass.
  {
    const fail = async (w, how) => { w.refunds[0].status = "failed"; if (how === "webhook") await w.make().refundUpdated(structuredClone(w.refunds[0])); else { w.t += 25 * HOUR; await w.pass(); } };
    for (const how of ["webhook", "pass"]) {
      const w = world(); w.sub(); w.sub("sub_2"); await w.pass(); const was = (await row(w)).state; w.t += 20 * DAY; await fail(w, how);
      const l = await listOf(w), n = w.sends.length; await w.pass();
      ok(was === "done" && (await row(w)).state === "needs-other-method" && l.length === 1 && l[0].subId === "sub_1" && l[0].usd === 2 && l[0].why === "refund_failed" && l[0].stripe === "no refund" && w.sends.length === n && (await w.run.plan()).needsOtherMethod.usd === 2, `${how}: a monitor's refund that failed later is owed again and listed, and nothing is sent again by itself`);
    }
    const w = world(); w.sub(); await w.pass();
    ok(await w.make().refundUpdated(structuredClone(w.refunds[0])) === true && (await row(w)).state === "done" && await w.make().refundUpdated({ id: "re_other", status: "failed", metadata: {} }) === false && await w.make().refundUpdated({ id: "re_old", status: "failed", metadata: { winddown_sub: "sub_1" } }) === true && (await row(w)).state === "done", "a refund that stands, one of another sale and one the row does not rest on change nothing");
    w.listDown = true; w.t += 25 * HOUR; await w.pass(); ok((await row(w)).state === "done", "Stripe not read: the row stays as it was"); w.listDown = false; w.refunds[0].status = "failed"; await w.pass(); ok((await row(w)).state === "needs-other-method", "and the next pass reads it");
  }
  ok(/refund\?\.metadata\?\.winddown_sub \? windDownRun\(\)\.refundUpdated\(refund\)/.test(await serverSourceText()), "the webhook hands such a refund to the wind-down");
  // A try whose answer was lost, then a dispute on the payment.
  {
    const held = async (fault) => { const w = world(); w.sub(); w.faults = [fault]; await w.pass(); w.store.get("sub_1").disputed = true; await w.pass(); return w; };
    const a = await held("lost"); ok((await row(a)).state === "done" && (await row(a)).refundId === "re_w1" && a.sends.length === 1, "the refund had been made: it is found and written down, though the payment is disputed now");
    const b = await held("never"); ok((await row(b)).state === "error" && b.sends.length === 1, "it is not in Stripe's list yet: still not known, and nothing is sent beside the dispute");
    b.t += 2 * HOUR; await b.pass(); ok((await row(b)).state === "skipped" && (await row(b)).why === "disputed" && b.sends.length === 1 && b.canceled.length === 1, "an hour on it was never made: skipped for the dispute");
    b.store.get("sub_1").disputed = false; ok((await b.run.plan()).remaining === 1, "the dispute decided for us: it is open again"); await b.pass();
    ok((await row(b)).state === "done" && b.standing("pi_sub_1") === 200, "and is refunded, once");
  }
  // A wallet monitor whose record holds no price.
  for (const priceUsd of [0, null, undefined, NaN, -1]) {
    const book7 = memoryWindDownBook(), owed = [], over = [];
    const run7 = createWindDownRun({ mppSubs: { windDownPeriods: () => (over.length ? [] : [{ subId: "ms_7", product: "domain-monitor", payer: "0x" + "ab".repeat(20), tx: "0x" + "cd".repeat(32), network: "eip155:4217", priceUsd, fraction: 0.5 }]), endForWindDown: async (id) => { over.push(id); return true; } }, recordOwed: async (r) => { owed.push(r); return "minted"; }, book: book7, now: () => clock, log: () => {} });
    const r = await run7.run({ limit: 5 }), l = await run7.needsOtherMethod();
    ok(r.walletMonitors.booked === 0 && r.walletMonitors.needsOtherMethod === 1 && owed.length === 0 && l.length === 1 && l[0].why === "unknown_price" && l[0].usd === null && l[0].tx.startsWith("0x") && /holds no price/.test(l[0].next), `a wallet monitor with the price ${priceUsd}: not known, listed for a person, never done`);
  }
  // One that cannot be settled never keeps a pass from the others.
  {
    const w = world(); for (const id of ["sub_1", "sub_2", "sub_3"]) w.sub(id); w.invoices.in_sub_1.payments = [];
    for (let i = 0; i < 3; i++) { await w.make().run({ limit: 1 }); w.t += 60_000; }
    ok(w.standing("pi_sub_2") > 0 && w.standing("pi_sub_3") > 0 && (await row(w)).state === "error", "with room for one monitor a pass, one that is not settled does not hold up the rest");
  }
  ok(planLines({ cardMonitors: { waiting: { count: 2, why: { refund_pending: 1, no_period: 1 } } } }).some((l) => l === "card monitors tried and not settled yet: 2 (refund_pending 1, no_period 1)") && !planLines({}).some((l) => /not settled/.test(l)), "the script says how many monitors wait, and why");
  const { refusedByStripe } = await import("../src/stripe-refused.js");
  ok([400, 402, 404].every((c) => refusedByStripe({ statusCode: c })) && [401, 403, 409, 429, 500, 503, undefined].every((c) => !refusedByStripe({ statusCode: c })) && !refusedByStripe({ statusCode: 400, type: "StripeRateLimitError" }) && !refusedByStripe({ statusCode: 400, type: "StripeIdempotencyError" }), "a 400, 402 or 404 is a refusal; anything else is not");
  ok(/r\.status === "unread" \? 503 : r\.status === "not_listed" \|\| r\.status === "already_refunded" \? 409 : 200/.test(await serverSourceText()), "the settle route answers 503 while Stripe cannot be read, and 409 for a row already refunded");
}

// ---- 5. the switch ------------------------------------------------------------
ok(W.windDownOn() === false && S.creditsSalesEnabled() === true && W.monitorSalesEnabled() === true, "control: off by default, credits and monitors are on sale");
process.env.SERVICE_WIND_DOWN = "on";
ok(W.windDownOn() === true && S.creditsSalesEnabled() === false && S.creditsHoldersServed() === true && W.monitorSalesEnabled() === false, "SERVICE_WIND_DOWN=on stops credit and monitor sales and keeps the holder surfaces");
const { creditsPage } = await import("../src/credits-page.js");
const { monitorsPage } = await import("../src/monitors-page.js");
const { humanReportsPage } = await import("../src/human-reports-page.js");
const { faqPage } = await import("../src/pages.js");
const { termsPage } = await import("../src/terms.js");
const { upgradeOffer, monitorMapJson } = await import("../src/report-upgrade.js");
const offOn = async (fn) => { process.env.SERVICE_WIND_DOWN = "off"; const a = await fn(); process.env.SERVICE_WIND_DOWN = "on"; const b = await fn(); return [a, b]; };
{
  const [a, b] = await offOn(() => monitorsPage("https://agent402.tools"));
  ok(/Subscribe/.test(a) && !/Subscribe →/.test(b) && /Monitors are <em>closed/.test(b) && /manage-link/.test(b), "/monitors: the Subscribe forms go, the closed notice and the manage form stay");
}
{
  const [a, b] = await offOn(() => humanReportsPage("https://agent402.tools"));
  // The note's monitor item (reworded in the /reports layout pass to "Monitors re-run one on change") still reads monitorSalesEnabled().
  const monItem = /<a href="\/monitors"[^>]*>Monitors<\/a> re-run one on change/;
  ok(/class="mon-offer"/.test(a) && !/class="mon-offer"/.test(b) && monItem.test(a) && !monItem.test(b), "/reports offers no monitor");
}
{
  const [a, b] = await offOn(() => faqPage("https://agent402.tools"));
  ok(/subscribe to a monitor/.test(a) && !/subscribe to a monitor/.test(b) && !/prepaid credits at <a href="\/credits">/.test(b), "the FAQ offers no monitor and no credits");
}
{
  const [a, b] = await offOn(() => termsPage("https://agent402.tools"));
  ok(/Credits are sold in fixed packs/.test(a) && !/Credits are sold in fixed packs/.test(b), "/terms no longer says credits are sold");
  ok(/unspent balance on a key|refunded to its card on request|refunded to the card that bought/.test(b) && !/are non-refundable except where required by law/.test(b), "/terms keeps the refund terms of a key already sold");
}
{
  const [a, b] = await offOn(() => [upgradeOffer("domain", "example.com"), monitorMapJson()]);
  ok(a[0] && b[0] === null && b[1] === "{}", "a delivered report and its email offer no monitor");
}
ok(/Not on sale right now/.test(creditsPage("https://agent402.tools", S.creditsSalesEnabled(), {})), "/credits renders its closed panel from the same switch");
{
  const { mppSubscribeHandler } = await import("../src/mpp-subscribe-route.js");
  let minted = 0;
  const h = mppSubscribeHandler({ engine: { mintOffer: async () => { minted++; return { header: "Payment x" }; } }, rateLimited: () => false, isCanary: () => false });
  const res = { code: 0, body: null, set() { return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await h({ headers: {}, body: { product: "domain-monitor" } }, res);
  ok(res.code === 503 && minted === 0 && /winding down/.test(res.body.error), "a wallet subscription is refused before a challenge is minted");
}
const { serverSource } = await import("./lib/server-source.js");
const serverSrc = serverSource();
ok(/app\.post\("\/api\/subscribe", async[\s\S]{0,400}if \(!monitorSalesEnabled\(\)\) return res\.status\(503\)/.test(serverSrc), "the card subscribe route refuses before any checkout is created");
ok(/mountCreditsSpend\(app, \{ credits: _credits, salesOn: creditsHoldersServed/.test(serverSrc) && /app\.post\("\/api\/credits\/refund", async \(req, res, next\) => \{\s*if \(!creditsHoldersServed\(\)\)/.test(serverSrc) && /salesOn: creditsHoldersServed, buyOn: creditsSalesEnabled/.test(serverSrc), "the spend view, the refund request and the balance page stay served while winding down; buying reads the sales switch");
const acctSrc = readFileSync(new URL("../src/credits-account.js", import.meta.url), "utf8");
ok((acctSrc.match(/if \(!buyOn\(\)\) return res\.status\(503\)/g) || []).length === 2, "the balance page's buy and top-up routes refuse while winding down");
ok(/if \(windDownOn\(\) && !isCanaryProduct\(rec\.product\)\)/.test(readFileSync(new URL("../src/mpp-subscriptions.js", import.meta.url), "utf8")), "no MPP period is pulled while winding down");
// The stored switch, read back from its store.
delete process.env.SERVICE_WIND_DOWN;
ok(W.windDownOn() === false, "control: with no override and nothing stored the switch is off");
await W.setWindDown(true, { note: "test" });
W.__resetWindDownForTests();
ok(W.windDownOn() === false, "control: a fresh process reads off before its first load");
await W.loadWindDown();
ok(W.windDownOn() === true && W.windDownState().source === "stored", "the stored switch survives a restart");
process.env.SERVICE_WIND_DOWN = "off";
ok(W.windDownOn() === false && W.windDownState().source === "env", "the environment override wins over the stored state");
delete process.env.SERVICE_WIND_DOWN;

// ---- 6. the script --------------------------------------------------------------
{
  const calls = [];
  const plan = await run.plan();
  const fake = (on, passes) => async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET" });
    if (/wind-down\.json/.test(url)) return { ok: true, status: 200, json: async () => ({ on, source: "stored", plan }) };
    const p = passes.shift() || { remaining: 0 };
    return { ok: true, status: 200, json: async () => ({ credits: { refunded: 1, usd: 9 }, cardMonitors: {}, walletMonitors: {}, plan: p }) };
  };
  const out = [];
  ok(await windDownMain({ target: "http://x", token: "t", live: false, fetchImpl: fake(true, []), log: (l) => out.push(l) }) === 0 && calls.every((c) => c.method === "GET"), "the script's dry run only reads");
  calls.length = 0;
  ok(await windDownMain({ target: "http://x", token: "t", live: true, fetchImpl: fake(false, []), log: (l) => out.push(l) }) === 3 && calls.every((c) => c.method === "GET"), "a live run is refused while the switch is off");
  calls.length = 0;
  ok(await windDownMain({ target: "http://x", token: "t", live: true, fetchImpl: fake(true, [{ remaining: 3 }, { remaining: 0 }]), log: (l) => out.push(l) }) === 0 && calls.filter((c) => c.method === "POST").length === 2, "a live run passes until nothing is left");
  ok(!out.some((l) => /[0-9a-f]{12}|sub_|ms_1|@|0x[0-9a-f]{8}/.test(l)) && planLines(plan).length === 5, "the script prints counts and totals only");
  const src = readFileSync(new URL("./credits-winddown-refund.js", import.meta.url), "utf8");
  ok(!/list=needs-other-method"?\)/.test(src.replace(/\/\/.*$/gm, "")), "the script never reads the id list");
  const wf = readFileSync(new URL("../.github/workflows/credits-winddown.yml", import.meta.url), "utf8");
  ok(/workflow_dispatch:/.test(wf) && !/schedule:/.test(wf) && !/push:/.test(wf) && /default: false/.test(wf) && /PUBLIC_LOG: "1"/.test(wf) && /environment: refund-approval/.test(wf), "the workflow is dispatch-only, dry by default, behind the refund approval, with a public-log guard");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

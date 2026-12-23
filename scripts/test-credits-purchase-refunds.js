// A credits key topped up from a wallet, where money goes back and where it
// must not (src/credits.js):
//   - a card refund of a mixed key (card and wallet) never takes the
//     wallet-bought credit, whenever Stripe's charge.refunded arrives;
//   - the wind-down books the unspent share of each wallet payment as owed
//     by hand, once, screened first, and closes it when it is paid;
//   - a key billed in New York is refused by code, by name and by ZIP code;
//   - the terms a holder accepted cover a wallet top-up only from the day the
//     route's text was on /terms;
//   - a revoke waits while a top-up is being confirmed;
//   - a wallet top-up neither meets the card door's purchase counts nor
//     counts at that door;
//   - the re-screen writes one record per key and listed wallet, for the
//     credit that wallet's payments still fund;
//   - the hand-run refund's class for these rows.
// Offline, file backend, a Stripe stub.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { maxOf } from "./lib/spread-safe.js";

delete process.env.CREDITS_MPP_PURCHASE;
const { createCredits, hashKey, CREDIT_PACKS } = await import("../src/credits.js");
const S = await import("../src/credits-sales.js");
const { __setLegalSwitchDaysForTest, __resetLegalSwitchDaysForTest } = await import("../src/legal-switch-days.js");
const { rescreenWalletFundedKeys } = await import("../src/credits-purchase-screen.js");
const { createWindDownRun, memoryWindDownBook } = await import("../src/credits-winddown.js");
looseCreditsChecks?.();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const TERMS = S.CREDITS_PURCHASE_TERMS_DATE;
const WALLET_A = "0x1111111111111111111111111111111111111111", WALLET_B = "0x3333333333333333333333333333333333333333";
const TX = (n) => `0x${String(n).padStart(2, "0").repeat(32)}`;

/** A credits store of its own with a Stripe stub. `refundStatus`: what a new refund reads. */
function world({ refundStatus = "succeeded", webhookInsideCreate = false, walletRefundOwed = null, purchaseTermsFloor, clock = null } = {}) {
  const DIR = mkdtempSync(join(tmpdir(), "test-credits-purchase-refunds-"));
  const sessions = {}, charges = {}, made = {};
  let seq = 0;
  const w = { DIR, sessions, charges, made, cr: null };
  const stripe = {
    checkout: { sessions: { retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
    paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: c.amount_refunded, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } : null }; } },
    refunds: {
      create: async (a) => {
        const r = { id: `re_${++seq}`, amount: a.amount, status: refundStatus, payment_intent: a.payment_intent, metadata: a.metadata || {} };
        made[r.id] = r; charges[a.payment_intent].amount_refunded += a.amount;
        // Stripe's charge.refunded can be delivered before this call's answer is written to the key.
        if (webhookInsideCreate) await w.cr.disableByPaymentIntent(a.payment_intent, "refunded", { amountRefundedCents: charges[a.payment_intent].amount_refunded, fullyRefunded: charges[a.payment_intent].amount_refunded >= charges[a.payment_intent].amount });
        return { ...r };
      },
      retrieve: async (id) => ({ ...made[id] }),
      list: async ({ payment_intent }) => ({ data: Object.values(made).filter((r) => r.payment_intent === payment_intent).map((r) => ({ ...r })) }),
    },
  };
  w.cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, onLoad: () => {}, ...(walletRefundOwed ? { walletRefundOwed } : {}), ...(purchaseTermsFloor ? { purchaseTermsFloor } : {}), ...(clock ? { now: clock } : {}) });
  w.recOf = (key) => JSON.parse(readFileSync(join(DIR, `k_${hashKey(key)}.json`), "utf8"));
  w.buy = async (id, pack, pi, email, { state = "CA", postal = "94105", country = "US", use = "business", terms = TERMS } = {}) => {
    sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email, address: country ? { country, state, postal_code: postal } : null }, metadata: { credits_pack: pack, terms }, custom_fields: [{ key: "use", dropdown: { value: use } }, { key: "terms", dropdown: { value: "agreed" } }] };
    charges[pi] = { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0 };
    return w.cr.claim(id);
  };
  w.topup = async (K, id, cents, tx, wallet = WALLET_A, token = "USDC.e") => {
    await w.cr.walletTopup.reserve(K.keyId, { id, cents, wallet });
    return w.cr.walletTopup.paid(K.keyId, { id, cents, pack: `credits-${cents / 100}`, tx, token, wallet, terms: TERMS });
  };
  w.usd = (K) => w.recOf(K.key).balanceMicro / 1e6;
  return w;
}

// ---- B1: a card refund never takes wallet-bought credit ---------------------------
for (const [label, o] of [
  ["the refund succeeds at once and charge.refunded follows", { refundStatus: "succeeded" }],
  ["the refund is pending at Stripe when charge.refunded arrives", { refundStatus: "pending" }],
  ["charge.refunded is delivered before the refund call's answer is written", { refundStatus: "succeeded", webhookInsideCreate: true }],
]) {
  const w = world(o);
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_a", 1000, TX(11));
  ok(w.usd(K) === 30, `mixed key: $20 by card and $10 from a wallet (${label})`);
  await w.cr.requestRefund(K.key);
  if (!o.webhookInsideCreate) await w.cr.disableByPaymentIntent("pi_1", "refunded", { amountRefundedCents: w.charges.pi_1.amount_refunded, fullyRefunded: true });
  const rec = w.recOf(K.key);
  ok(w.charges.pi_1.amount_refunded === 2000, `  the card payment is refunded in full, and no more ($${w.charges.pi_1.amount_refunded / 100})`);
  ok(rec.balanceMicro === 10_000_000, `  the $10 a wallet paid for stays on the key ($${rec.balanceMicro / 1e6})`);
  ok(rec.disabled !== true, "  and the key keeps working");
  // The webhook again (Stripe redelivers): nothing more comes off.
  await w.cr.disableByPaymentIntent("pi_1", "refunded", { amountRefundedCents: 2000, fullyRefunded: true });
  ok(w.recOf(K.key).balanceMicro === 10_000_000, "  a redelivered charge.refunded takes nothing more");
}
{
  // Control: a refund made in the Stripe dashboard (no request on the key) still takes the card's share, and only it.
  const w = world();
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_a", 1000, TX(11));
  w.charges.pi_1.amount_refunded = 2000;
  await w.cr.disableByPaymentIntent("pi_1", "refunded", { amountRefundedCents: 2000, fullyRefunded: true });
  ok(w.recOf(K.key).balanceMicro === 10_000_000, `control: a dashboard refund of the card payment takes its $20 and leaves the wallet's $10 ($${w.usd(K)})`);
  // Control: a card-only key refunded on request ends empty and disabled, as before.
  const w2 = world();
  const K2 = await w2.buy("cs_1", "credits-20", "pi_1", "b@x.com");
  await w2.cr.requestRefund(K2.key);
  await w2.cr.disableByPaymentIntent("pi_1", "refunded", { amountRefundedCents: 2000, fullyRefunded: true });
  const r2 = w2.recOf(K2.key);
  ok(r2.balanceMicro === 0 && r2.disabled === true && w2.charges.pi_1.amount_refunded === 2000, "control: a card-only key refunded on request is empty and disabled, as before");
}

// ---- the wind-down: the wallet share is booked as owed by hand --------------------
{
  const calls = [];
  let verdict = "minted";
  let t = Date.parse("2026-12-23T12:00:00Z");
  const w = world({ walletRefundOwed: async (p) => { calls.push(p); return verdict; }, clock: () => t });
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_a", 1000, TX(11));
  await w.topup(K, "cp_b", 500, TX(12), WALLET_B, "pathUSD");
  let plan = await w.cr.windDownPlan();
  ok(plan.length === 1 && plan[0].cls === "refund" && plan[0].cents === 3500, `before the pass the plan counts the whole balance, the wallet shares included (${JSON.stringify(plan)})`);
  // The lists cannot be read at the first pass: nothing is booked, and the share is not lost.
  verdict = "unavailable";
  await w.cr.windDownRefund(K.keyId);
  let rec = w.recOf(K.key);
  let parts = rec.refundRequest.parts;
  ok(w.charges.pi_1.amount_refunded === 2000, "the card's share goes back to the card");
  ok(rec.balanceMicro === 0, `the whole balance leaves the key ($${rec.balanceMicro / 1e6})`);
  const walletParts = () => w.recOf(K.key).refundRequest.parts.filter((p) => p.wallet === true);
  ok(walletParts().length === 2 && walletParts().every((p) => p.state === "by-hand" && p.booked !== true), "each wallet payment is its own part, open and not yet booked while the screen is unavailable");
  ok(calls.length === 2 && calls.some((c) => c.purchase === "cp_a" && c.tx === TX(11) && c.cents === 1000 && c.token === "USDC.e") && calls.some((c) => c.purchase === "cp_b" && c.tx === TX(12) && c.cents === 500 && c.token === "pathUSD") && calls.every((c) => c.keyId === K.keyId && !("payer" in c) && !("wallet" in c)), `the booking names the key, the purchase, its transaction, the cents and the token, and never an address (${JSON.stringify(calls)})`);
  plan = await w.cr.windDownPlan();
  ok(plan[0].cls === "pending" && plan[0].cents === 1500, `the plan reads the unbooked shares as pending (${JSON.stringify(plan)})`);
  ok(!(await w.cr.refundRequestsOwed()).includes(K.keyId), "a share just asked for is not yet late");
  t += 10 * 60_000;
  ok((await w.cr.refundRequestsOwed()).includes(K.keyId), "a share still unbooked ten minutes on is among the refunds owed (a person sees it)");
  // The next pass books both.
  verdict = "minted";
  calls.length = 0;
  await w.cr.windDownRefund(K.keyId);
  ok(calls.length === 2 && walletParts().every((p) => p.state === "by-hand" && p.booked === true && typeof p.bookedAt === "string"), "the next pass books each share as owed");
  plan = await w.cr.windDownPlan();
  ok(plan[0].cls === "owed-by-hand" && plan[0].cents === 1500, `the plan then reads owed by hand, with the amount (${JSON.stringify(plan)})`);
  calls.length = 0;
  await w.cr.windDownRefund(K.keyId);
  await w.cr.windDownRefund(K.keyId);
  ok(calls.length === 0, "a booked share is never booked again");
  t += 30 * 86_400_000;
  ok(!(await w.cr.refundRequestsOwed()).includes(K.keyId), "a booked share is the refund ledger's to carry, however long it waits, not the key's owed list");
  let owed = await w.cr.walletTopup.owedParts();
  ok(owed.length === 2 && owed.every((p) => p.keyId === K.keyId && p.booked === true) && owed.find((p) => p.purchase === "cp_a")?.tx === TX(11), `the open shares are listed for the pass that closes them (${JSON.stringify(owed)})`);
  // Paid by hand: the part closes, with the sending transaction.
  ok(await w.cr.walletTopup.closeOwed(K.keyId, "cp_a", { paidTx: TX(91) }) === true, "a share the ledger shows paid closes");
  ok(await w.cr.walletTopup.closeOwed(K.keyId, "cp_a", { paidTx: TX(91) }) === false && await w.cr.walletTopup.closeOwed(K.keyId, "cp_zz") === false && await w.cr.walletTopup.closeOwed("000000000000", "cp_b") === false, "closing is once, and only for a share that exists");
  rec = w.recOf(K.key);
  parts = rec.refundRequest.parts;
  const a = parts.find((p) => p.session === "cp_a");
  ok(a.state === "done" && a.paidByHand === true && a.paidTx === TX(91), "the closed part records that a person paid it and the transaction");
  ok(rec.payments.find((p) => p.session === "cp_a").refundedCents === 1000 && !(rec.payments.find((p) => p.session === "cp_b").refundedCents > 0), "the payment shows what went back, and the other payment is untouched");
  plan = await w.cr.windDownPlan();
  ok(plan[0].cls === "owed-by-hand" && plan[0].cents === 500, "the plan still carries the share not yet paid");
  await w.cr.walletTopup.closeOwed(K.keyId, "cp_b", { paidTx: TX(92) });
  plan = await w.cr.windDownPlan();
  ok(plan.length === 1 && plan[0].cls === "done" && (await w.cr.walletTopup.owedParts()).length === 0, `with every share paid the key's wind-down is done (${JSON.stringify(plan)})`);

  // The run and the plan the operator reads count the class.
  const run = createWindDownRun({ credits: { windDownPlan: async () => [{ keyId: "a".repeat(12), cls: "owed-by-hand", cents: 1500 }, { keyId: "b".repeat(12), cls: "done", cents: 0 }], windDownRefund: async () => ({ status: "requested" }) }, subs: null, mppSubs: null, stripe: null, recordOwed: async () => "minted", book: memoryWindDownBook(), log: () => {} });
  const p = await run.plan();
  ok(p.credits.owedByHand.count === 1 && p.credits.owedByHand.usd === 15 && p.remaining === 0, `the wind-down plan shows shares owed by hand apart, and they are not work left for the pass (${JSON.stringify(p.credits.owedByHand)}, remaining ${p.remaining})`);
  const { planLines } = await import("./credits-winddown-refund.js");
  ok(planLines(p).length === 5 && /owed by hand to the wallet that paid 1 \(\$15\.00\)/.test(planLines(p)[0]), "the operator's script prints the class");
}
{
  // A listed wallet: nothing is owed, the share is held with its mark; a purchase with no record fails for a person.
  const verdicts = { cp_a: "blocked", cp_b: "no_record" };
  const w = world({ walletRefundOwed: async (p) => verdicts[p.purchase] });
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_a", 1000, TX(11));
  await w.topup(K, "cp_b", 500, TX(12), WALLET_B);
  await w.cr.windDownRefund(K.keyId);
  const parts = w.recOf(K.key).refundRequest.parts;
  const a = parts.find((p) => p.session === "cp_a"), b = parts.find((p) => p.session === "cp_b");
  ok(a.state === "done" && a.blockedProperty === true && a.booked !== true && a.paidByHand !== true, "a share whose wallet is listed is closed as held, never owed and never marked paid");
  ok(b.state === "failed" && b.why === "no_payment_record", "a share with no purchase record is failed with its reason, for a person");
  const plan = await w.cr.windDownPlan();
  ok(plan[0].cls === "needs-other-method" && plan[0].cents === 500, `and the plan lists it as needing another method (${JSON.stringify(plan)})`);
  ok((await w.cr.walletTopup.owedParts()).length === 0, "neither is left for the closing pass");
}
{
  // No hook wired: the share is never dropped, it stays open for the next pass.
  const w = world();
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_a", 1000, TX(11));
  await w.cr.windDownRefund(K.keyId);
  const part = w.recOf(K.key).refundRequest.parts.find((p) => p.wallet === true);
  ok(part && part.state === "by-hand" && part.booked !== true && part.cents === 1000, "with no ledger to book in, the share stays open and unbooked");
  // A holder's own request (no wind-down) leaves wallet-bought credit on the key: there is no such part.
  const w2 = world();
  const K2 = await w2.buy("cs_1", "credits-20", "pi_1", "b@x.com");
  await w2.topup(K2, "cp_a", 1000, TX(11));
  await w2.cr.requestRefund(K2.key);
  const rec2 = w2.recOf(K2.key);
  ok(!(rec2.refundRequest?.parts || []).some((p) => p.wallet === true) && rec2.balanceMicro === 10_000_000, "a holder's request makes no wallet part: that credit is final and stays on the key");
}

// ---- New York: by code, by name, by ZIP -------------------------------------------
{
  const w = world();
  let n = 0;
  const check = async (state, postal) => {
    const K = await w.buy(`cs_ny${++n}`, "credits-20", `pi_ny${n}`, `ny${n}@x.com`, { state, postal });
    return w.cr.walletTopup.eligibility(K.keyId, { cents: 1000, id: `cp_ny${n}` });
  };
  for (const [state, postal] of [["NY", "10001"], ["New York", "10001"], ["new york", "10001"], ["NEW YORK STATE", "12207"], ["N.Y.", "10001"], ["State of New York", "14201"], ["NYS", "10001"], ["NJ", "10001"], ["CT", "06390"], ["New York", ""], ["", "11201"]]) {
    const e = await check(state, postal);
    ok(e.ok === false && e.code === "wallet_topup_not_offered" && e.http === 403, `a key billed in state ${JSON.stringify(state)}, ZIP ${JSON.stringify(postal)} is refused as New York (${e.code || "eligible"})`);
  }
  for (const [state, postal] of [["CA", "94105"], ["NJ", "07030"], ["CT", "06103"], ["NC", "27601"]]) {
    const e = await check(state, postal);
    ok(e.ok === true, `control: ${state} ${postal} is served (${e.code || "eligible"})`);
  }
  const K = await w.buy("cs_gb", "credits-20", "pi_gb", "gb@x.com", { country: "GB", state: "NY", postal: "NY1 1AA" });
  ok((await w.cr.walletTopup.eligibility(K.keyId, { cents: 1000, id: "cp_gb" })).ok === true, "control: a key billed outside the US is not read as New York for its region letters");
}

// ---- the terms a holder accepted, against the day the route went on ---------------
{
  __resetLegalSwitchDaysForTest();
  ok(S.creditsPurchaseTermsFloor({}) === TERMS, "switch off and no day on record: the floor is the day the text was written");
  const FULL = { CREDITS_MPP_PURCHASE: "on", MPP_SECRET_KEY: "s", STATE_DATABASE_URL: "postgres://x", DATABASE_URL: "postgres://x", REDIS_URL: "redis://x", TEMPO_API_KEY: "k", TEMPO_RECIPIENT_ADDRESS: WALLET_B, CREDITS_SALES: "on" };
  const selling = S.creditsApiPurchaseOn(FULL);
  if (selling) ok(S.creditsPurchaseTermsFloor(FULL) === null, "selling with no day on record yet: no version is taken as covering it");
  __setLegalSwitchDaysForTest({ CREDITS_MPP_PURCHASE: { on: true, day: "2027-01-05" } });
  ok(S.creditsPurchaseTermsFloor({}) === "2027-01-05" && S.creditsPurchaseTermsFloor(FULL) === "2027-01-05", "the floor is the day the switch went on");
  __setLegalSwitchDaysForTest({ CREDITS_MPP_PURCHASE: { on: true, day: "2026-12-01" } });
  ok(S.creditsPurchaseTermsFloor({}) === TERMS, "and never earlier than the day the text was written");
  __setLegalSwitchDaysForTest({ CREDITS_MPP_PURCHASE: { on: false, day: "2027-01-05" } });
  ok(S.creditsPurchaseTermsFloor({}) === TERMS, "a day recorded for a switch now off is not a floor");
  __setLegalSwitchDaysForTest({ CREDITS_MPP_PURCHASE: { on: true, day: "2027-01-05" } });
  const w = world();
  const early = await w.buy("cs_e", "credits-20", "pi_e", "e@x.com", { terms: "2026-12-23" });
  const late = await w.buy("cs_l", "credits-20", "pi_l", "l@x.com", { terms: "2027-01-05" });
  const e1 = await w.cr.walletTopup.eligibility(early.keyId, { cents: 1000, id: "cp_e" });
  ok(e1.ok === false && e1.code === "terms_not_accepted" && e1.http === 403 && /2027-01-05/.test(e1.message), `a key whose holder accepted a version dated before the switch went on is refused, with the version it needs (${e1.code})`);
  ok((await w.cr.walletTopup.eligibility(late.keyId, { cents: 1000, id: "cp_l" })).ok === true, "a key whose holder accepted the version of that day is served");
  __resetLegalSwitchDaysForTest();
  ok((await w.cr.walletTopup.eligibility(early.keyId, { cents: 1000, id: "cp_e" })).ok === true, "control: with no later day on record the same key passes on the text's own date");
  // No floor at all (selling, the day not yet read): nothing is covered.
  const w2 = world({ purchaseTermsFloor: () => null });
  const K = await w2.buy("cs_n", "credits-20", "pi_n", "n@x.com", { terms: "2099-01-01" });
  const e2 = await w2.cr.walletTopup.eligibility(K.keyId, { cents: 1000, id: "cp_n" });
  ok(e2.ok === false && e2.code === "terms_not_accepted", "while no day can be read, no key is taken as covered");
}

// ---- a revoke waits for a top-up being confirmed -----------------------------------
{
  let t = Date.parse("2026-12-23T12:00:00Z");
  const revoked = [];
  const w = world({ clock: () => t });
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.cr.walletTopup.reserve(K.keyId, { id: "cp_a", cents: 1000, wallet: WALLET_A });
  const out = await w.cr.revokeByKey(K.key);
  ok(out.status === "in_flight" && /being confirmed/.test(out.message) && w.recOf(K.key).revoked !== true, `a revoke while a top-up is being confirmed changes nothing and says so (${JSON.stringify(out).slice(0, 120)})`);
  ok((await w.cr.revokeFor(K.keyId, "a@x.com"))?.status === "in_flight", "the signed-in revoke answers the same");
  // The top-up settles: the credit lands on a live key, and the revoke then goes through.
  await w.cr.walletTopup.paid(K.keyId, { id: "cp_a", cents: 1000, pack: "credits-10", tx: TX(11), token: "USDC.e", wallet: WALLET_A, terms: TERMS });
  ok(w.usd(K) === 30, "the confirmed top-up lands on the key");
  const done = await w.cr.revokeByKey(K.key);
  ok(done.status !== "in_flight", `with nothing being confirmed the revoke is answered as always (${done.status})`);
  revoked.push(done);
  // A reservation nothing has moved for ten minutes never keeps a holder from revoking.
  const w2 = world({ clock: () => t });
  const K2 = await w2.buy("cs_1", "credits-20", "pi_1", "b@x.com");
  await w2.cr.walletTopup.reserve(K2.keyId, { id: "cp_old", cents: 1000, wallet: WALLET_A });
  t += 9 * 60_000;
  ok((await w2.cr.revokeByKey(K2.key)).status === "in_flight", "nine minutes in, the revoke still waits");
  t += 2 * 60_000;
  ok((await w2.cr.revokeByKey(K2.key)).status !== "in_flight", "past ten minutes the revoke is not held by a reservation");
  const res = await w2.cr.walletTopup.reservations();
  ok(Array.isArray(res) && res.some((r) => r.keyId === K2.keyId && r.id === "cp_old" && r.micro === 10_000_000 && r.at > 0), "the reservation is still listed for the pass that releases it");
}

// ---- purchase counts: the card door and the wallet door ----------------------------
{
  const src = readFileSync(new URL("../src/credits.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("async function purchaseAccountRefused("), src.indexOf("async function purchaseEligibility("));
  ok(fn.includes("purchaseChecks()") && fn.includes('held(tagOf("acct"') && !/purchasesIn\(/.test(fn), "the wallet door keeps the account hold and applies no purchase-count window");
  const counted = src.slice(src.indexOf("async function purchasesIn("), src.indexOf("async function purchasesIn(") + 1400);
  ok(/isWalletPay\(p\)/.test(counted), "the card door's purchase count skips a payment made from a wallet");
  // Many small wallet top-ups in a row on one key: none is refused for their number.
  const w = world();
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  let refused = null;
  for (let i = 0; i < 12 && !refused; i++) {
    const e = await w.cr.walletTopup.eligibility(K.keyId, { cents: 200, id: `cp_${i}`, wallet: WALLET_A });
    if (!e.ok) { refused = e; break; }
    const r = await w.cr.walletTopup.reserve(K.keyId, { id: `cp_${i}`, cents: 200, wallet: WALLET_A });
    if (r && r.ok === false) { refused = r; break; }
    await w.cr.walletTopup.paid(K.keyId, { id: `cp_${i}`, cents: 200, pack: "credits-2", tx: TX(20 + i), token: "USDC.e", wallet: WALLET_A, terms: TERMS });
  }
  ok(refused === null && w.usd(K) === 44, `twelve $2 top-ups in a row are all taken (${refused ? `${refused.code} ${refused.reason || ""}` : `$${w.usd(K)}`})`);
  ok(![refused].some((r) => r && (r.http === 429 || r.code === "purchase_check")), "and none is answered 429 or as a purchase check");
}

// ---- the re-screen: one record per key and listed wallet --------------------------
{
  const w = world();
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_r1", 1000, TX(31));
  await w.topup(K, "cp_r2", 1000, TX(32));
  await w.topup(K, "cp_r3", 500, TX(33), WALLET_B, "pathUSD");
  const funded = await w.cr.walletTopup.fundedKeys();
  const mine = funded.find((k) => k.keyId === K.keyId);
  ok(mine && mine.unspentCents === 2500 && mine.bySession.cp_r1 === 1000 && mine.bySession.cp_r2 === 1000 && mine.bySession.cp_r3 === 500 && mine.listed === false, `the unspent wallet-bought credit is known per purchase (${JSON.stringify(mine?.bySession)})`);
  const events = [], marks = [];
  const rows = [["cp_r1", WALLET_A, TX(31)], ["cp_r2", WALLET_A, TX(32)], ["cp_r3", WALLET_B, TX(33)]].map(([id, payer, tx]) => ({ id, keyId: K.keyId, payer, payers: [payer], tx, tokenLabel: "USDC.e", state: "credited" }));
  const out = await rescreenWalletFundedKeys({
    rows: async () => rows, fundedKeys: () => w.cr.walletTopup.fundedKeys(), freeze: (k) => w.cr.walletTopup.freezeListed(k),
    screen: (a) => (a.some((x) => x === WALLET_A) ? { verdict: "listed", address: WALLET_A, publishDate: "2026-12-22" } : { verdict: "clear" }),
    recordSanctions: async (ev) => { events.push(ev); return { id: events.length }; }, mark: async (id, patch) => { marks.push([id, patch]); },
  });
  ok(events.length === 1 && events[0].kind === "blocked-credit" && events[0].amountUsd === 20, `two purchases from one listed wallet are one record, for the $20 they still fund (${JSON.stringify(events.map((e) => e.amountUsd))})`);
  ok(events[0].address === WALLET_A && out.events === 1 && out.hits === 2 && marks.length === 2 && marks.every(([id, patch]) => ["cp_r1", "cp_r2"].includes(id) && patch.listedAt > 0), "the record names the listed wallet once, and both of its purchases are marked");
  const after = (await w.cr.walletTopup.fundedKeys()).find((k) => k.keyId === K.keyId);
  ok(after.listed === true && w.recOf(K.key).disabledReason === "wallet-listed", "the key is frozen for the listed wallet");
  ok(!events.some((e) => e.address === WALLET_B), "the other wallet, not listed, has no record");
}

// ---- the hand-run refund's class ---------------------------------------------------
{
  const R = await import("./refund-run.js");
  const cls = R.CLASS_CAPS.find((c) => c.name === R.CREDITS_TOPUP_CLASS);
  const largest = maxOf(Object.values(CREDIT_PACKS).map((p) => p.cents)) / 100;
  ok(cls && cls.maxEachUsd === largest && cls.onePerPayerPerRun === true, `the class is capped at the largest pack ($${largest}) and one row a payer a run`);
  const row = (o = {}) => ({ id: 1, status: "owed", evidence: TX(41), wire: "mpp-tempo-credits", network: "tempo", payer: WALLET_A, priceUsd: 10, slug: "credits:credits-10", httpStatus: 200, ...o });
  ok(cls.matches(row()) && cls.matches(row({ network: "eip155:4217" })) && !cls.matches(row({ wire: "mpp-tempo" })) && !cls.matches(row({ network: "eip155:8453" })), "it matches the wire on Tempo, under either name of the network, and nothing else");
  ok(R.proofTxOf(row()) === TX(41) && R.proofTxOf(row({ evidence: `${TX(41)}${R.CREDITS_WINDDOWN_SUFFIX}` })) === TX(41), "a wind-down row is proven by the payment's own transaction");
  ok(R.proofTxOf(row({ wire: "mpp-tempo", evidence: `${TX(41)}:credits-refund` })) === `${TX(41)}:credits-refund` && R.proofTxOf(row({ evidence: "nothex:credits-refund" })) === "nothex:credits-refund", "the suffix is read only on this wire, after a transaction hash");
  const { CREDITS_PURCHASE_KIND } = await import("../src/challenge-kind.js");
  const W = await import("../src/credits-purchase-wiring.js");
  const P = await import("../src/credits-purchase.js");
  ok(W.WINDDOWN_OWED_SUFFIX === R.CREDITS_WINDDOWN_SUFFIX && P.PURCHASE_OWED_WIRE === R.CREDITS_TOPUP_WIRE && typeof CREDITS_PURCHASE_KIND === "string", "the script and the server agree on the wire and the suffix");
  const plan = (rows, o = {}) => R.planRefunds(rows, { senders: { tempo: true }, maxEachUsd: 0.5, maxTotalUsd: 500, maxPerPayerUsd: 500, ...o });
  const sent = (p) => p.send.map((r) => r.id);
  // Above the run's ordinary per-row cap, a row of this class is planned under its own cap.
  let p = plan([row({ id: 1, priceUsd: 100 })]);
  ok(sent(p).join() === "1", `a $100 top-up row is planned under the class cap (${JSON.stringify(Object.keys(p.held))})`);
  p = plan([row({ id: 1, priceUsd: 100.01 })]);
  ok(p.send.length === 0, "a row above the largest pack is held");
  p = plan([row({ id: 1, priceUsd: 10, wire: "mpp-tempo" })]);
  ok(p.send.length === 0, "control: the same amount on another wire is held by the ordinary cap");
  p = plan([row({ id: 1, evidence: TX(41) }), row({ id: 2, evidence: TX(42) }), row({ id: 3, evidence: TX(43), payer: WALLET_B })]);
  ok(sent(p).sort().join() === "1,3", `one row a payer a run: the payer's second row waits for the next run (${sent(p).join()})`);
  p = plan([row({ id: 1, evidence: TX(41) }), row({ id: 2, evidence: `${TX(41)}${R.CREDITS_WINDDOWN_SUFFIX}`, payer: WALLET_B })]);
  ok(sent(p).join() === "1", `a payment's own row and a wind-down row for the same payment are one payment: one is planned (${sent(p).join()})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

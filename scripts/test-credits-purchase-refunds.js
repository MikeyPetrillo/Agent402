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
    paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: c.amount_refunded, payment_method_details: c.details || { card: { fingerprint: `fp_${pi}` } } } : null }; } },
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
  w.buy = async (id, pack, pi, email, { state = "CA", postal = "94105", country = "US", use = "business", terms = TERMS, created = null, topupOf = null } = {}) => {
    sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: pi, ...(created ? { created } : {}), customer_details: { email, address: country ? { country, state, postal_code: postal } : null }, metadata: { credits_pack: pack, terms, ...(topupOf ? { credits_topup: topupOf, credits_account: email } : {}) }, custom_fields: [{ key: "use", dropdown: { value: use } }, { key: "terms", dropdown: { value: "agreed" } }] };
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

// ---- B1, the other ordering: the card's money already spent ----------------------
// A card refund or a lost card dispute takes credit off the balance only above
// the share a wallet paid for, also once the card's own money is gone.
for (const mode of ["dashboard-refund", "dispute-lost"]) {
  const w = world();
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.cr.charge(hashKey(K.key), 20, "whois");                  // the $20 the card bought is spent on calls
  await w.topup(K, "cp_a", 10000, TX(11));                         // then $100 from a wallet
  ok(w.usd(K) === 100, `${mode}: the card's $20 is spent and the balance is the wallet's $100`);
  if (mode === "dashboard-refund") { w.charges.pi_1.amount_refunded = 2000; await w.cr.disableByPaymentIntent("pi_1", "refunded", { amountRefundedCents: 2000, fullyRefunded: true }); }
  else { await w.cr.disableByPaymentIntent("pi_1", "disputed", { disputeId: "dp_1" }); await w.cr.disputeLostByPaymentIntent("pi_1", { amountCents: 2000 }); }
  const rec = w.recOf(K.key);
  ok(rec.balanceMicro === 100_000_000, `  the wallet-bought $100 stays on the key ($${rec.balanceMicro / 1e6})`);
  const card = rec.payments.find((p) => p.pi === "pi_1");
  ok(mode === "dashboard-refund" ? card.refundedCents === 2000 : card.lostCents === 2000, "  and the card payment still shows what went back to the card");
}
{
  // Part of the card's money spent: only the card's unspent share comes off.
  const w = world();
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.cr.charge(hashKey(K.key), 15, "whois");
  await w.topup(K, "cp_a", 1000, TX(11));
  w.charges.pi_1.amount_refunded = 2000;
  await w.cr.disableByPaymentIntent("pi_1", "refunded", { amountRefundedCents: 2000, fullyRefunded: true });
  ok(w.usd(K) === 10, `with $5 of the card's $20 unspent, a full card refund takes that $5 and leaves the wallet's $10 ($${w.usd(K)})`);
  // Nothing spent: the card's own unspent money still comes off in full.
  const w3 = world();
  const K3 = await w3.buy("cs_1", "credits-20", "pi_1", "c@x.com");
  await w3.topup(K3, "cp_a", 1000, TX(11));
  await w3.cr.disableByPaymentIntent("pi_1", "disputed", { disputeId: "dp_1" });
  await w3.cr.disputeLostByPaymentIntent("pi_1", { amountCents: 2000 });
  ok(w3.usd(K3) === 10, `a lost dispute on an unspent card payment takes its $20 and leaves the wallet's $10 ($${w3.usd(K3)})`);
  // Controls: a key no wallet paid into is reduced exactly as before.
  const w2 = world();
  const K2 = await w2.buy("cs_1", "credits-20", "pi_1", "b@x.com");
  await w2.cr.charge(hashKey(K2.key), 5, "whois");
  w2.charges.pi_1.amount_refunded = 1000;
  await w2.cr.disableByPaymentIntent("pi_1", "refunded", { amountRefundedCents: 1000, fullyRefunded: false });
  ok(w2.usd(K2) === 5, `control: a card-only key loses what a partial card refund returned ($${w2.usd(K2)})`);
  await w2.cr.disableByPaymentIntent("pi_1", "disputed", { disputeId: "dp_2" });
  await w2.cr.disputeLostByPaymentIntent("pi_1", { amountCents: 1000 });
  ok(w2.usd(K2) === 0, `control: and a lost dispute takes the rest ($${w2.usd(K2)})`);
}

// ---- the wind-down: every paying wallet is screened before anything leaves the key --
// The hook is asked twice: first to screen only (`screenOnly`, nothing booked),
// then to book each share. `screened` is what the first answers, `verdict` the second.
{
  const calls = [];
  let screened = "clear", verdict = "minted";
  let t = Date.parse("2026-12-23T12:00:00Z");
  const w = world({ walletRefundOwed: async (p) => { calls.push(p); return p.screenOnly ? screened : verdict; }, clock: () => t });
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_a", 1000, TX(11));
  await w.topup(K, "cp_b", 500, TX(12), WALLET_B, "pathUSD");
  let plan = await w.cr.windDownPlan();
  ok(plan.length === 1 && plan[0].cls === "refund" && plan[0].cents === 3500, `before the pass the plan counts the whole balance, the wallet shares included (${JSON.stringify(plan)})`);
  // The lists cannot be read at the first pass: nothing leaves the key, the card's share included.
  screened = "unavailable";
  let out = await w.cr.windDownRefund(K.keyId);
  let rec = w.recOf(K.key);
  ok(out.status === "waiting" && out.reason === "screen_unavailable", `while a paying wallet cannot be screened the pass waits (${JSON.stringify(out)})`);
  ok(w.charges.pi_1.amount_refunded === 0 && rec.balanceMicro === 35_000_000 && !rec.refundRequest && rec.disabled !== true, "nothing is sent to the card, no request is made and the balance stays on the key");
  ok(calls.length === 2 && calls.every((c) => c.screenOnly === true) && calls.some((c) => c.purchase === "cp_a" && c.tx === TX(11) && c.cents === 1000 && c.token === "USDC.e") && calls.some((c) => c.purchase === "cp_b" && c.tx === TX(12) && c.cents === 500 && c.token === "pathUSD") && calls.every((c) => c.keyId === K.keyId && !("payer" in c) && !("wallet" in c)), `the screen names the key, the purchase, its transaction, the cents and the token, and never an address (${JSON.stringify(calls)})`);
  plan = await w.cr.windDownPlan();
  ok(plan[0].cls === "refund" && plan[0].cents === 3500, "the plan still reads the key as one to refund");
  // The lists are read, then go unreadable before the shares are booked: the request stands, the card send is held.
  screened = "clear"; verdict = "unavailable"; calls.length = 0;
  out = await w.cr.windDownRefund(K.keyId);
  rec = w.recOf(K.key);
  let parts = rec.refundRequest.parts;
  const walletParts = () => w.recOf(K.key).refundRequest.parts.filter((p) => p.wallet === true);
  ok(out.status === "pending" && rec.balanceMicro === 0, `once every wallet is screened the request is made and the balance leaves the key (${out.status}, $${rec.balanceMicro / 1e6})`);
  ok(walletParts().length === 2 && walletParts().every((p) => p.state === "by-hand" && p.booked !== true), "each wallet payment is its own part, open and not yet booked while the booking cannot screen it");
  ok(w.charges.pi_1.amount_refunded === 0 && parts.find((p) => p.pi === "pi_1").state === "pending" && !parts.find((p) => p.pi === "pi_1").refundId, "and no card refund is sent while a wallet share is unscreened");
  ok(calls.filter((c) => c.screenOnly === true).length === 2 && calls.filter((c) => !c.screenOnly).length === 2, "the pass screens each share, then asks to book each");
  plan = await w.cr.windDownPlan();
  ok(plan[0].cls === "pending" && plan[0].cents === 3500, `the plan reads the open shares as pending (${JSON.stringify(plan)})`);
  ok(!(await w.cr.refundRequestsOwed()).includes(K.keyId), "a share just asked for is not yet late");
  t += 10 * 60_000;
  ok((await w.cr.refundRequestsOwed()).includes(K.keyId), "a share still unbooked ten minutes on is among the refunds owed (a person sees it)");
  // The next pass books both, and only then the card's share goes back to the card.
  verdict = "minted";
  calls.length = 0;
  await w.cr.windDownRefund(K.keyId);
  ok(calls.filter((c) => !c.screenOnly).length === 2 && walletParts().every((p) => p.state === "by-hand" && p.booked === true && typeof p.bookedAt === "string"), "the next pass books each share as owed");
  ok(w.charges.pi_1.amount_refunded === 2000, "and the card's share goes back to the card");
  plan = await w.cr.windDownPlan();
  ok(plan[0].cls === "owed-by-hand" && plan[0].cents === 1500, `the plan then reads owed by hand, with the amount (${JSON.stringify(plan)})`);
  calls.length = 0;
  await w.cr.windDownRefund(K.keyId);
  await w.cr.windDownRefund(K.keyId);
  ok(calls.length === 0, "a booked share is never screened or booked again");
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
  // The run counts a key held for a listed wallet as skipped and one that waits on the screen apart, never as an error.
  const answers = { ["c".repeat(12)]: { status: "blocked" }, ["d".repeat(12)]: { status: "waiting", reason: "screen_unavailable" } };
  const run2 = createWindDownRun({ credits: { windDownPlan: async () => Object.keys(answers).map((keyId) => ({ keyId, cls: "refund", cents: 1000 })), windDownRefund: async (keyId) => answers[keyId] }, subs: null, mppSubs: null, stripe: null, recordOwed: async () => "minted", book: memoryWindDownBook(), log: () => {} });
  const pass = await run2.run({ limit: 10 });
  ok(pass.credits.skipped === 1 && pass.credits.waiting === 1 && pass.credits.errors === 0, `a held key is skipped and a waiting one counted apart (${JSON.stringify(pass.credits)})`);
}
{
  // A LISTED WALLET FOUND AT THE PASS: the key is frozen as the re-screen would have frozen it. Nothing goes
  // to the card, nothing is owed to any wallet (the unlisted one included), the balance stays on the key.
  const calls = [];
  const screens = { cp_a: "blocked", cp_b: "clear" };
  const w = world({ walletRefundOwed: async (p) => { calls.push(p); return p.screenOnly ? screens[p.purchase] : "minted"; } });
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_a", 1000, TX(11));
  await w.topup(K, "cp_b", 500, TX(12), WALLET_B);
  const out = await w.cr.windDownRefund(K.keyId);
  const rec = w.recOf(K.key);
  ok(out.status === "blocked" && rec.disabled === true && rec.disabledReason === "wallet-listed", `a wallet found listed at the pass freezes the key (${JSON.stringify(out)})`);
  ok(w.charges.pi_1.amount_refunded === 0 && rec.balanceMicro === 35_000_000 && !rec.refundRequest, "the card is refunded nothing, no request is made and the whole balance stays on the key");
  ok(calls.length === 2 && calls.every((c) => c.screenOnly === true), `every paying wallet was screened and none was booked as owed (${calls.length} reads)`);
  let plan = await w.cr.windDownPlan();
  ok(plan[0].cls === "skipped" && plan[0].cents === 3500, `the plan reads the key as skipped, for a person (${JSON.stringify(plan)})`);
  // The same key frozen FIRST by the re-screen ends in the same place: the two paths agree.
  const w2 = world({ walletRefundOwed: async () => "blocked" });
  const K2 = await w2.buy("cs_1", "credits-20", "pi_1", "b@x.com");
  await w2.topup(K2, "cp_a", 1000, TX(11));
  await w2.topup(K2, "cp_b", 500, TX(12), WALLET_B);
  await w2.cr.walletTopup.freezeListed(K2.keyId);
  const out2 = await w2.cr.windDownRefund(K2.keyId);
  const rec2 = w2.recOf(K2.key);
  ok(out2.status === out.status && rec2.disabledReason === rec.disabledReason && rec2.balanceMicro === rec.balanceMicro && w2.charges.pi_1.amount_refunded === 0 && !rec2.refundRequest && (await w2.cr.windDownPlan())[0].cls === "skipped", "a key the re-screen froze first reads the same: blocked, nothing sent, the balance on the key");
  ok((await w.cr.requestRefund(K.key)).status === "blocked" && w.charges.pi_1.amount_refunded === 0, "and a holder's request on it is held too");
}
{
  // The lists move between the screen and the booking (a wallet listed in between): the share is held with
  // its mark, the key is frozen, and the card send of that pass is held. A share with no purchase record,
  // or whose payment the ledger already holds, fails for a person.
  const books = { cp_a: "blocked", cp_b: "no_record", cp_c: "already_owed" };
  const w = world({ walletRefundOwed: async (p) => (p.screenOnly ? "clear" : books[p.purchase]) });
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_a", 1000, TX(11));
  await w.topup(K, "cp_b", 500, TX(12), WALLET_B);
  await w.topup(K, "cp_c", 200, TX(13), WALLET_B);
  const out = await w.cr.windDownRefund(K.keyId);
  const rec = w.recOf(K.key);
  const parts = rec.refundRequest.parts;
  const a = parts.find((p) => p.session === "cp_a"), b = parts.find((p) => p.session === "cp_b"), c = parts.find((p) => p.session === "cp_c");
  ok(a.state === "done" && a.blockedProperty === true && a.booked !== true && a.paidByHand !== true, "a share whose wallet is listed is closed as held, never owed and never marked paid");
  ok(b.state === "failed" && b.why === "no_payment_record", "a share with no purchase record is failed with its reason, for a person");
  ok(c.state === "failed" && c.why === "payment_already_owed" && c.booked !== true, "a share whose payment the refund ledger already holds is failed for a person, never marked booked");
  ok(out.status === "blocked" && rec.disabled === true && rec.disabledReason === "wallet-listed" && w.charges.pi_1.amount_refunded === 0 && parts.find((p) => p.pi === "pi_1").state === "pending", `the key is frozen and its card share is not sent (${JSON.stringify(out)})`);
  const again = await w.cr.windDownRefund(K.keyId);
  ok(again.status === "blocked" && w.charges.pi_1.amount_refunded === 0 && (await w.cr.windDownPlan())[0].cls === "skipped", "a later pass sends nothing either");
  ok((await w.cr.walletTopup.owedParts()).length === 0, "none is left for the closing pass");
  // With no listed wallet, a share that fails for a person does not hold the card's share.
  const w2 = world({ walletRefundOwed: async (p) => (p.screenOnly ? "clear" : "no_record") });
  const K2 = await w2.buy("cs_1", "credits-20", "pi_1", "b@x.com");
  await w2.topup(K2, "cp_b", 500, TX(12), WALLET_B);
  await w2.cr.windDownRefund(K2.keyId);
  const plan = await w2.cr.windDownPlan();
  ok(w2.charges.pi_1.amount_refunded === 2000 && plan[0].cls === "needs-other-method" && plan[0].cents === 500, `control: the card's share goes back and the plan lists the failed share as needing another method (${JSON.stringify(plan)})`);
}
{
  // No hook wired: the wallet cannot be screened, so the share stays open for the next pass and nothing is sent to the card.
  const w = world();
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_a", 1000, TX(11));
  await w.cr.windDownRefund(K.keyId);
  const part = w.recOf(K.key).refundRequest.parts.find((p) => p.wallet === true);
  ok(part && part.state === "by-hand" && part.booked !== true && part.cents === 1000, "with no ledger to book in, the share stays open and unbooked");
  ok(w.charges.pi_1.amount_refunded === 0, "and with no screen to ask, nothing is sent to the card");
  // A holder's own request (no wind-down) leaves wallet-bought credit on the key: there is no such part.
  const w2 = world();
  const K2 = await w2.buy("cs_1", "credits-20", "pi_1", "b@x.com");
  await w2.topup(K2, "cp_a", 1000, TX(11));
  await w2.cr.requestRefund(K2.key);
  const rec2 = w2.recOf(K2.key);
  ok(!(rec2.refundRequest?.parts || []).some((p) => p.wallet === true) && rec2.balanceMicro === 10_000_000, "a holder's request makes no wallet part: that credit is final and stays on the key");
  // A card-only key under the wind-down is refunded as before, with no screen asked.
  const asked = [];
  const w3 = world({ walletRefundOwed: async (p) => { asked.push(p); return "unavailable"; } });
  const K3 = await w3.buy("cs_1", "credits-20", "pi_1", "c@x.com");
  const out3 = await w3.cr.windDownRefund(K3.keyId);
  ok(out3.status === "refunded" && w3.charges.pi_1.amount_refunded === 2000 && asked.length === 0, `control: a card-only key is refunded under the wind-down as before (${out3.status})`);
}

// ---- the wind-down: a request handed back to the balance on a key a wallet also paid into --
{
  const calls = [];
  const w = world({ refundStatus: "failed", walletRefundOwed: async (p) => { if (!p.screenOnly) calls.push(p); return p.screenOnly ? "clear" : "minted"; } });
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  await w.topup(K, "cp_a", 1000, TX(11));
  await w.cr.windDownRefund(K.keyId);
  let rec = w.recOf(K.key);
  ok(calls.length === 1 && calls[0].cents === 1000 && rec.refundRequest.parts.find((p) => p.wallet).booked === true && rec.refundRequest.parts.find((p) => p.pi === "pi_1").state === "failed" && rec.balanceMicro === 0, "the wallet's $10 is booked as owed and the card refuses its $20");
  const s = await w.cr.windDownSettle(K.keyId, { action: "return-to-balance", note: "card closed, no other method" });
  rec = w.recOf(K.key);
  ok(s.status === "returned" && s.owedUsd === 20 && rec.balanceMicro === 20_000_000 && rec.refundRequest.state === "returned", `handing the request back returns the card's $20 only (${JSON.stringify(s)})`);
  const wp = rec.refundRequest.parts.find((p) => p.wallet === true);
  ok(wp.state === "done" && wp.onLedger === true && rec.payments.find((p) => p.session === "cp_a").refundedCents === 1000, "the share already on the refund ledger is closed on the key, and its payment shows it is no longer on the key");
  const plan = w.cr._internals.refundPlan(rec);
  ok(plan.cents === 2000 && (plan.stayCents || 0) === 0 && plan.parts.length === 1 && plan.parts[0].pi === "pi_1", `a later request counts the $20 handed back as the card's, none of it as final wallet credit (${JSON.stringify({ cents: plan.cents, stay: plan.stayCents })})`);
  const funded = (await w.cr.walletTopup.fundedKeys()).find((k) => k.keyId === K.keyId);
  ok(funded.unspentCents === 0 && (await w.cr.walletTopup.owedParts()).length === 0, "the cover view counts no wallet-bought credit on the key, and nothing is left for the closing pass (the ledger row is the record)");
  // A share NOT yet booked when the request is handed back is owed by nobody: it goes back with the rest.
  const w2 = world({ refundStatus: "failed", walletRefundOwed: async (p) => (p.screenOnly ? "clear" : "failed") });
  const K2 = await w2.buy("cs_1", "credits-20", "pi_1", "b@x.com");
  await w2.topup(K2, "cp_a", 1000, TX(11));
  await w2.cr.windDownRefund(K2.keyId);
  const s2 = await w2.cr.windDownSettle(K2.keyId, { action: "return-to-balance", note: "card closed" });
  const rec2 = w2.recOf(K2.key);
  const plan2 = w2.cr._internals.refundPlan(rec2);
  ok(s2.owedUsd === 30 && rec2.balanceMicro === 30_000_000 && !(rec2.payments.find((p) => p.session === "cp_a").refundedCents > 0) && plan2.cents === 2000 && plan2.stayCents === 1000, `an unbooked wallet share returns to the balance as wallet credit, beside the card's (${JSON.stringify(s2)})`);
  // Control: a card-only key handed back reads as before.
  const w3 = world({ refundStatus: "failed" });
  const K3 = await w3.buy("cs_1", "credits-20", "pi_1", "c@x.com");
  await w3.cr.windDownRefund(K3.keyId);
  const s3 = await w3.cr.windDownSettle(K3.keyId, { action: "return-to-balance", note: "card closed" });
  ok(s3.status === "returned" && s3.owedUsd === 20 && w3.usd(K3) === 20 && w3.recOf(K3.key).refundRequest.returned.cents === 2000, "control: a card-only key handed back is unchanged");
  // A share still to be sent: one wallet share failed (no purchase record) and the card's send was held for the
  // pass (the other wallet's lists unread at its booking). Handed back then, the card's $20 would be left on a
  // closed request, neither refunded nor on the balance. The action waits; the next pass sends it.
  let unread = true;
  const w4 = world({ walletRefundOwed: async (p) => (p.screenOnly ? "clear" : p.purchase === "cp_b" ? "no_record" : unread ? "unavailable" : "minted") });
  const K4 = await w4.buy("cs_1", "credits-20", "pi_1", "d@x.com");
  await w4.topup(K4, "cp_a", 1000, TX(11), WALLET_A);
  await w4.topup(K4, "cp_b", 500, TX(12), WALLET_B);
  await w4.cr.windDownRefund(K4.keyId);
  const before4 = w4.recOf(K4.key);
  const state4 = (rec, pi) => rec.refundRequest.parts.find((p) => p.pi === pi)?.state;
  ok(state4(before4, "wallet:cp_b") === "failed" && state4(before4, "pi_1") === "pending" && !before4.refundRequest.parts.find((p) => p.pi === "pi_1").refundId && w4.charges.pi_1.amount_refunded === 0, `the case: a wallet share failed and the card's share is pending, unsent (${JSON.stringify(before4.refundRequest.parts.map((p) => [p.pi, p.state]))})`);
  const s4 = await w4.cr.windDownSettle(K4.keyId, { action: "return-to-balance", note: "card closed" });
  const held4 = w4.recOf(K4.key);
  ok(s4.status === "not_listed" && s4.reason === "part_pending" && held4.refundRequest.state !== "returned" && held4.balanceMicro === before4.balanceMicro && state4(held4, "pi_1") === "pending", `a request with a share still to be sent is not handed back: nothing changes (${JSON.stringify(s4)})`);
  unread = false;
  await w4.cr.windDownRefund(K4.keyId);
  ok(w4.charges.pi_1.amount_refunded === 2000 && state4(w4.recOf(K4.key), "pi_1") === "done", `the next pass sends the card's $20 (${w4.charges.pi_1.amount_refunded})`);
  const s5 = await w4.cr.windDownSettle(K4.keyId, { action: "return-to-balance", note: "card closed" });
  const rec5 = w4.recOf(K4.key);
  ok(s5.status === "returned" && s5.owedUsd === 5 && rec5.balanceMicro === 5_000_000 && rec5.refundRequest.state === "returned", `asked again with nothing pending, the failed $5 goes back and every dollar is accounted for: card $20 refunded, wallet $10 on the ledger, $5 on the balance (${JSON.stringify(s5)})`);
  // Control: paid by another method is taken as before while a share is pending (the request stays open for it).
  const w6 = world({ walletRefundOwed: async (p) => (p.screenOnly ? "clear" : p.purchase === "cp_b" ? "no_record" : "unavailable") });
  const K6 = await w6.buy("cs_1", "credits-20", "pi_1", "e@x.com");
  await w6.topup(K6, "cp_a", 1000, TX(11), WALLET_A);
  await w6.topup(K6, "cp_b", 500, TX(12), WALLET_B);
  await w6.cr.windDownRefund(K6.keyId);
  const s6 = await w6.cr.windDownSettle(K6.keyId, { action: "paid-other", note: "paid by bank transfer" });
  const rec6 = w6.recOf(K6.key);
  ok(s6.status === "paid-other" && s6.owedUsd === 5 && state4(rec6, "pi_1") === "pending" && rec6.refundRequest.state !== "done" && rec6.refundRequest.state !== "returned", `control: paid by another method closes the failed share only, and the request stays open for the pending one (${JSON.stringify(s6)}, ${rec6.refundRequest.state})`);
}

// ---- a card share, a USDC share at Stripe and a wallet share on one key ----------
// The USDC share waits for approval; the wallet's share is final on a holder's
// request and owed by hand under the wind-down; a top-up still settling is on
// no balance and is counted until it is decided.
{
  const Scr = await import("../src/sanctions-screen.js"), Kit = await import("../src/tools/sanctions-kit.js");
  const { waitUntil } = await import("./lib/wait-until.js");
  const list = readFileSync(new URL("./fixtures/ofac-sdn-sample.xml", import.meta.url), "utf8");
  const loaded = await Scr.refreshSanctionsScreen({ fetchImpl: async () => new Response(list, { status: 200, headers: { "content-type": "application/xml" } }), log: () => {} });
  ok(loaded.ok === true && await waitUntil(() => Kit.sanctionsStatus().payoutScreen.loaded), "the sanctions list fixture loads");
  const USDC = { type: "crypto", crypto: { buyer_address: "0x4444444444444444444444444444444444444444", network: "base", token_currency: "usdc" } };
  const mixed = async (o, n, { cardToo = true } = {}) => {
    const w = world(o), K = await w.buy("cs_1", "credits-20", "pi_1", `mix${n}@x.com`);
    if (!cardToo) w.charges.pi_1.details = USDC;
    else { w.sessions.cs_2 = { ...w.sessions.cs_1, id: "cs_2", payment_intent: "pi_2", metadata: { credits_pack: "credits-5", terms: TERMS, credits_topup: K.keyId, credits_account: `mix${n}@x.com` } }; w.charges.pi_2 = { amount: 500, amount_refunded: 0, details: USDC }; await w.cr.claim("cs_2"); }
    await w.topup(K, "cp_a", 1000, TX(11));
    return { w, K };
  };
  const part = (w, K, pi) => w.recOf(K.key).refundRequest.parts.find((p) => p.pi === pi);

  // The holder asks: the card at once, the USDC share once approved, the wallet's credit stays.
  {
    const { w, K } = await mixed({}, 1);
    ok(w.usd(K) === 35, `one key holds $20 by card, $5 in USDC at Stripe and $10 from a wallet ($${w.usd(K)})`);
    const r = await w.cr.requestRefund(K.key), said = S.refundAwaitingApprovalSentence(r);
    ok(r.status === "pending" && r.awaitingApproval === true && r.awaitingUsd === 5 && r.finalUsd === 10 && w.charges.pi_1.amount_refunded === 2000 && w.charges.pi_2.amount_refunded === 0, `a holder's request: the card's $20 is sent, the $5 waits for approval, the wallet's $10 is named as final (${JSON.stringify({ ...r, key: undefined })})`);
    ok(!/balance is closed/.test(said) && said.includes(S.walletFinalStays(10)) && /approve/.test(said), `the answer says what waits and that the $10 stays, never that the balance is closed (${said})`);
    ok(/balance is closed/.test(S.refundAwaitingApprovalSentence({ ...r, finalUsd: undefined })), "control: with no wallet credit the balance is said to be closed");
    ok(w.usd(K) === 10 && w.recOf(K.key).disabled !== true, "the $10 stays on the key, which keeps working");
    ok(JSON.stringify((await w.cr.refundApprovalsOwed()).map((x) => [x.keyId, x.usd])) === JSON.stringify([[K.keyId, 5]]), "what waits for the operator is the $5 only");
    await w.cr.approveRefundRequest(K.keyId);
    ok(w.charges.pi_2.amount_refunded === 500 && w.usd(K) === 10 && (await w.cr.refundApprovalsOwed()).length === 0 && w.recOf(K.key).disabled !== true, "approved: the $5 goes back, nothing waits, and the wallet's $10 is untouched");
  }
  // The wind-down: the pass is the approval; the wallet's share is booked once.
  {
    const booked = [], { w, K } = await mixed({ walletRefundOwed: async (p) => { if (!p.screenOnly) booked.push([p.purchase, p.cents]); return p.screenOnly ? "clear" : "minted"; } }, 2);
    await w.cr.windDownRefund(K.keyId); await w.cr.windDownRefund(K.keyId);
    ok(w.charges.pi_1.amount_refunded === 2000 && w.charges.pi_2.amount_refunded === 500 && JSON.stringify(booked) === JSON.stringify([["cp_a", 1000]]) && w.usd(K) === 0, `under the wind-down the card and the USDC payment are refunded, and the wallet's $10 is booked as owed once in two passes (${JSON.stringify(booked)})`);
    const plan = (await w.cr.windDownPlan()).find((k) => k.keyId === K.keyId);
    ok(plan.cls === "owed-by-hand" && plan.cents === 1000 && (await w.cr.refundApprovalsOwed()).length === 0, `the plan reads the key as owed by hand, for $10 (${JSON.stringify(plan)})`);
    ok(!(await w.cr.refundRequestsOwed()).some((x) => (x?.keyId || x) === K.keyId), "and a share the refund ledger holds is not listed a second time as a refund request");
  }
  // A wallet that cannot be screened holds the USDC share too; approving by key does not pass it.
  {
    let word = "unavailable";
    const { w, K } = await mixed({ walletRefundOwed: async (p) => (p.screenOnly ? word : "minted") }, 3);
    const first = await w.cr.windDownRefund(K.keyId);
    ok(first.status === "waiting" && w.charges.pi_1.amount_refunded === 0 && w.charges.pi_2.amount_refunded === 0 && w.usd(K) === 35, `while the paying wallet cannot be screened the pass sends nothing from the key, the USDC share included (${first.status})`);
    word = "blocked"; await w.cr.windDownRefund(K.keyId); await w.cr.approveRefundRequest(K.keyId);
    ok(w.charges.pi_1.amount_refunded === 0 && w.charges.pi_2.amount_refunded === 0 && w.recOf(K.key).disabledReason === "wallet-listed" && w.usd(K) === 35, "found listed, the key is frozen with its balance, and no approval sends any of it (" + JSON.stringify([w.charges.pi_1.amount_refunded, w.charges.pi_2.amount_refunded, w.recOf(K.key).disabledReason, w.usd(K)]) + ")");
  }
  // A wallet found listed after the holder asked: the USDC share waiting for approval is not sent either, and the preview says so.
  {
    const { w, K } = await mixed({ walletRefundOwed: async (p) => (p.screenOnly ? "blocked" : "minted") }, 5);
    await w.cr.requestRefund(K.key); await w.cr.walletTopup.freezeListed(K.keyId);
    const seen = await w.cr.refundApprovalPreview(K.keyId), r = await w.cr.approveRefundRequest(K.keyId);
    ok(w.charges.pi_2.amount_refunded === 0 && w.usd(K) === 10 && r.status === "blocked" && seen.status === "blocked", `a frozen key's waiting share is held at the approval, and the preview gives the same answer (${JSON.stringify([seen, r])})`);
  }
  // A failed wallet share beside a failed card share: only the card's is read at Stripe.
  {
    const asked = [], { w, K } = await mixed({ refundStatus: "failed", walletRefundOwed: async (p) => (p.screenOnly ? "clear" : "no_record") }, 4);
    const run = createWindDownRun({ credits: w.cr, book: memoryWindDownBook(), log: () => {}, stripe: { refunds: { list: async ({ payment_intent }) => { asked.push(payment_intent); return { data: [], has_more: false }; } } } });
    await w.cr.windDownRefund(K.keyId);
    ok(part(w, K, "wallet:cp_a").state === "failed" && part(w, K, "pi_1").state === "failed", "a card share and a wallet share both need another method");
    const row = (await run.needsOtherMethod()).find((k) => k.keyId === K.keyId), wp = row?.payments.find((p) => /wallet/.test(p.stripe));
    ok(asked.length > 0 && !asked.some((p) => String(p).startsWith("wallet:")) && wp?.payment === TX(11) && wp?.owedUsd === 10, `the operator's list names the wallet's transaction and amount, and Stripe is asked about card payments only (${JSON.stringify(row)})`);
    ok(/refund ledger/.test(JSON.stringify(row)), "and says to read the refund ledger before paying it");
    const s = await w.cr.windDownSettle(K.keyId, { action: "paid-other", note: "paid by bank transfer" });
    ok(s.status === "paid-other" && s.owedUsd === 35 && w.recOf(K.key).refundRequest.state === "done", `both are then settled by another method (${JSON.stringify(s)})`);
  }
  // A top-up still settling when the pass runs.
  {
    const booked = [], w = world({ walletRefundOwed: async (p) => { if (!p.screenOnly) booked.push([p.purchase, p.cents]); return p.screenOnly ? "clear" : "minted"; } });
    const run = createWindDownRun({ credits: w.cr, book: memoryWindDownBook(), log: () => {} });
    const K = await w.buy("cs_1", "credits-20", "pi_1", "settle@x.com");
    await w.cr.walletTopup.reserve(K.keyId, { id: "cp_s", cents: 1000, wallet: WALLET_A });
    let p = await run.plan();
    ok(p.credits.settling.count === 1 && p.credits.settling.usd === 10 && p.credits.held.usd === 20 && p.credits.refund.count === 0 && p.remaining === 2, `the plan holds the $20 for the next pass and counts the $10 still settling apart from it (${JSON.stringify([p.credits.settling, p.credits.held, p.remaining])})`);
    const out = await w.cr.windDownRefund(K.keyId);
    ok(out.status === "in_flight" && w.charges.pi_1.amount_refunded === 0 && booked.length === 0 && w.usd(K) === 20 && (await run.plan()).remaining === 2, `the pass sends nothing from the key while its top-up settles, books nothing for money not received, and the run is not over (${out.status})`);
    await w.cr.walletTopup.release(K.keyId, "cp_s");
    ok((await run.plan()).credits.refund.usd === 20 && (await run.plan()).remaining === 1, "a top-up that fails to settle leaves the $20 to refund, and nothing of its $10");
    await w.cr.windDownRefund(K.keyId);
    ok(w.charges.pi_1.amount_refunded === 2000 && booked.length === 0 && w.usd(K) === 0, "the next pass refunds the card's $20 and owes the wallet nothing");
    const late = await w.cr.walletTopup.paid(K.keyId, { id: "cp_s", cents: 1000, pack: "credits-10", tx: TX(12), token: "USDC.e", wallet: WALLET_A, terms: TERMS });
    ok(late.ok !== true && w.usd(K) === 0 && !(w.recOf(K.key).payments || []).some((x) => x.session === "cp_s"), `one proven only after the refund is not added to the closed balance: its purchase is owed in full (${JSON.stringify(late)})`);
    // Settled between two passes on a key that also holds card money: both shares are then paid back, each its own way.
    const K3 = await w.buy("cs_3", "credits-20", "pi_3", "settle3@x.com");
    await w.cr.walletTopup.reserve(K3.keyId, { id: "cp_u", cents: 1000, wallet: WALLET_A });
    await w.cr.windDownRefund(K3.keyId);
    await w.cr.walletTopup.paid(K3.keyId, { id: "cp_u", cents: 1000, pack: "credits-10", tx: TX(14), token: "USDC.e", wallet: WALLET_A, terms: TERMS });
    await w.cr.windDownRefund(K3.keyId); await w.cr.windDownRefund(K3.keyId);
    ok(w.charges.pi_3.amount_refunded === 2000 && JSON.stringify(booked) === JSON.stringify([["cp_u", 1000]]) && w.usd(K3) === 0, `one that settles between two passes is not missed: the card's $20 is refunded and the wallet's $10 is owed once (${JSON.stringify(booked)})`);
    booked.length = 0;
    // Settled before its key had anything to refund: credited, then booked by the next pass.
    const K2 = await w.buy("cs_2", "credits-5", "pi_2", "settle2@x.com");
    await w.cr.charge(hashKey(K2.key), 5, "whois");
    await w.cr.walletTopup.reserve(K2.keyId, { id: "cp_t", cents: 1000, wallet: WALLET_A });
    await w.cr.windDownRefund(K2.keyId);
    await w.cr.walletTopup.paid(K2.keyId, { id: "cp_t", cents: 1000, pack: "credits-10", tx: TX(13), token: "USDC.e", wallet: WALLET_A, terms: TERMS });
    const held = w.usd(K2);
    p = await run.plan();
    await w.cr.windDownRefund(K2.keyId); await w.cr.windDownRefund(K2.keyId);
    ok(held === 10 && p.credits.settling.count === 0 && p.credits.refund.usd === 10 && JSON.stringify(booked) === JSON.stringify([["cp_t", 1000]]) && w.charges.pi_2.amount_refunded === 0, `one that settles onto an empty key is planned at $10 and booked as owed to its wallet once (${JSON.stringify([held, p.credits, booked])})`);
  }
  Scr.__resetSanctionsScreenForTests(); Kit.__resetSanctionsForTests();
}

// ---- the refused country set in the wallet top-up's refusal ----------------------
{
  const was = process.env.SANCTIONS_GEO_COUNTRIES;
  const set = (v) => { if (v === undefined) delete process.env.SANCTIONS_GEO_COUNTRIES; else process.env.SANCTIONS_GEO_COUNTRIES = v; };
  const ask = async (country, env) => {
    const w = world();
    set("CU"); // the purchase is made while its country was not on the list
    try { const K = await w.buy("cs_1", "credits-20", "pi_1", "r@x.com", { country, state: null, postal: null }); set(env); return await w.cr.walletTopup.eligibility(K.keyId, { cents: 1000, id: "cp_r" }); } finally { set(was); }
  };
  const ir = await ask("IR"), sy = await ask("SY"), added = await ask("SY", "CU,IR,KP,SY");
  ok(ir.code === "region" && ir.http === 451 && /sanctions/.test(JSON.stringify(ir)), `a balance billed in Iran takes no wallet top-up, and the default set is named as sanctions (${ir.code})`);
  ok(sy.code !== "region", `a balance billed in Syria is not refused for its region by default (${sy.code || "eligible"})`);
  ok(added.code === "region" && JSON.stringify(added).includes(S.REGION_NOT_SERVED) && !/sanctions/i.test(JSON.stringify(added)), `added by choice, it is refused as a region we do not serve, with no word of sanctions (${JSON.stringify(added)})`);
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
  const w = world();
  // The day the switch went on, and the moment inside it: one key's holder accepted that day's version before the moment, one after.
  const before = await w.buy("cs_b", "credits-20", "pi_b", "b@x.com", { terms: "2027-01-05" });
  const WENT_ON = Date.now() + 5;
  await new Promise((r) => setTimeout(r, 15));
  __setLegalSwitchDaysForTest({ CREDITS_MPP_PURCHASE: { on: true, day: "2027-01-05", at: WENT_ON } });
  const early = await w.buy("cs_e", "credits-20", "pi_e", "e@x.com", { terms: "2026-12-23" });
  const late = await w.buy("cs_l", "credits-20", "pi_l", "l@x.com", { terms: "2027-01-05" });
  const e1 = await w.cr.walletTopup.eligibility(early.keyId, { cents: 1000, id: "cp_e" });
  ok(e1.ok === false && e1.code === "terms_not_accepted" && e1.http === 403 && /2027-01-05/.test(e1.message), `a key whose holder accepted a version dated before the switch went on is refused, with the version it needs (${e1.code})`);
  ok(w.recOf(late.key).consent.termsAt >= WENT_ON && (await w.cr.walletTopup.eligibility(late.keyId, { cents: 1000, id: "cp_l" })).ok === true, "a key whose holder accepted the version of that day, after the switch went on, is served");
  const eb = await w.cr.walletTopup.eligibility(before.keyId, { cents: 1000, id: "cp_b" });
  ok(w.recOf(before.key).consent.terms === "2027-01-05" && w.recOf(before.key).consent.termsAt < WENT_ON && eb.ok === false && eb.code === "terms_not_accepted", `a key whose holder accepted that day's version BEFORE the switch went on is refused: the text was not on the page yet (${eb.code || "eligible"})`);
  // The holder accepts the same version again with a card top-up made after the moment: covered from then on.
  const again = await w.buy("cs_b2", "credits-10", "pi_b2", "b@x.com", { terms: "2027-01-05", topupOf: before.keyId });
  ok(again?.status === "topped_up" && w.recOf(before.key).consent.termsAt >= WENT_ON && (await w.cr.walletTopup.eligibility(before.keyId, { cents: 1000, id: "cp_b" })).ok === true, "once its holder accepts the same version again by a card top-up, the key is served");
  // A checkout started before the moment and paid after it is dated by its start.
  const stale = await w.buy("cs_s", "credits-20", "pi_s", "s@x.com", { terms: "2027-01-05", created: Math.floor((WENT_ON - 60_000) / 1000) });
  ok((await w.cr.walletTopup.eligibility(stale.keyId, { cents: 1000, id: "cp_s" })).ok === false, "a checkout started before the switch went on does not cover it, even when paid after");
  // A day with no moment on record (a state kept by an older build): that day's version is not taken as covering.
  __setLegalSwitchDaysForTest({ CREDITS_MPP_PURCHASE: { on: true, day: "2027-01-05" } });
  ok((await w.cr.walletTopup.eligibility(late.keyId, { cents: 1000, id: "cp_l" })).ok === false, "with no moment on record for the switch, a version dated its day is not taken as covering");
  // A later version is judged by its date alone.
  const later = await w.buy("cs_v", "credits-20", "pi_v", "v@x.com", { terms: "2027-01-06" });
  ok((await w.cr.walletTopup.eligibility(later.keyId, { cents: 1000, id: "cp_v" })).ok === true, "control: a version dated after that day covers it");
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
  ok(out.status === "in_flight" && /being confirmed/.test(out.message) && /no new top-up/.test(out.message) && w.recOf(K.key).disabled !== true && !w.recOf(K.key).revokedAt, `a revoke while a top-up is being confirmed does not disable the key yet and says so (${JSON.stringify(out).slice(0, 160)})`);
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

// ---- a revoke that waits is not put off by one top-up after another -----------------
{
  let t = Date.parse("2026-12-23T12:00:00Z");
  const w = world({ clock: () => t });
  const K = await w.buy("cs_1", "credits-20", "pi_1", "a@x.com");
  const cp = (i) => `cp_${String(i).padStart(24, "0")}`;
  ok((await w.cr.walletTopup.reserve(K.keyId, { id: cp(0), cents: 200, wallet: WALLET_A })).ok === true, "a top-up is being confirmed on the key");
  ok((await w.cr.revokeByKey(K.key)).status === "in_flight", "the revoke waits on it");
  // Whoever holds the key starts another top-up: refused, so the wait cannot be renewed.
  const e = await w.cr.walletTopup.eligibility(K.keyId, { cents: 200, id: cp(1), wallet: WALLET_A });
  const r = await w.cr.walletTopup.reserve(K.keyId, { id: cp(1), cents: 200, wallet: WALLET_A });
  ok(e.ok === false && e.http === 409 && e.code === "topup_target" && e.reason === "revoke_requested" && r.ok === false && r.reason === "revoke_requested" && !Object.keys(w.recOf(K.key).pendingLoads).includes(cp(1)), `no new top-up starts on a key whose revoke is waiting (${e.code} ${e.reason})`);
  ok((await w.cr.walletTopup.reserve(K.keyId, { id: cp(0), cents: 200, wallet: WALLET_A })).ok === true, "the top-up already being confirmed goes on");
  // One attempt every nine minutes, as before: the second revoke goes through.
  const answers = [];
  for (let i = 1; i <= 4; i++) {
    await w.cr.walletTopup.release(K.keyId, cp(i - 1));
    t += 9 * 60_000;
    const res = await w.cr.walletTopup.reserve(K.keyId, { id: cp(i), cents: 200, wallet: WALLET_A });
    const out = await w.cr.revokeByKey(K.key);
    answers.push(`${res.ok ? "reserved" : res.reason}/${out.status}`);
    if (w.recOf(K.key).disabled === true) break;
  }
  ok(answers.length === 1 && answers[0] === "revoke_requested/received" && w.recOf(K.key).disabled === true && w.recOf(K.key).disabledReason === "revoked", `the revoke sent again is not held by a new reservation: the key is disabled (${answers.join(" ")})`);
  // The signed-in revoke marks the key the same way.
  const w2 = world({ clock: () => t });
  const K2 = await w2.buy("cs_1", "credits-20", "pi_1", "b@x.com");
  await w2.cr.walletTopup.reserve(K2.keyId, { id: cp(0), cents: 200, wallet: WALLET_A });
  ok((await w2.cr.revokeFor(K2.keyId, "b@x.com")).status === "in_flight" && (await w2.cr.walletTopup.reserve(K2.keyId, { id: cp(1), cents: 200, wallet: WALLET_A })).reason === "revoke_requested", "the signed-in revoke holds new top-ups off the key too");
  // The hold ends by itself: a revoke never sent again leaves the key able to take top-ups later.
  await w2.cr.walletTopup.release(K2.keyId, cp(0));
  t += 14 * 60_000;
  ok((await w2.cr.walletTopup.eligibility(K2.keyId, { cents: 200, id: cp(2), wallet: WALLET_A })).reason === "revoke_requested", "fourteen minutes on the hold still stands");
  t += 2 * 60_000;
  ok((await w2.cr.walletTopup.eligibility(K2.keyId, { cents: 200, id: cp(2), wallet: WALLET_A })).ok === true && w2.recOf(K2.key).disabled !== true, "past fifteen minutes a key never revoked takes top-ups again");
  // Control: a key nobody asked to revoke takes one top-up after another.
  const w3 = world({ clock: () => t });
  const K3 = await w3.buy("cs_1", "credits-20", "pi_1", "c@x.com");
  await w3.cr.walletTopup.reserve(K3.keyId, { id: cp(0), cents: 200, wallet: WALLET_A });
  ok((await w3.cr.walletTopup.reserve(K3.keyId, { id: cp(1), cents: 200, wallet: WALLET_A })).ok === true, "control: with no revoke asked, a second top-up is reserved beside the first");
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

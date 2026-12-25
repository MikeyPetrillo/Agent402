// The wind-down on a REAL Postgres, with two servers on one database: the
// credits keys (src/credits.js) and the run's own book of card monitors
// (src/credits-winddown.js windDownBook). A jsonb column gives an object's
// fields back in another order than they were written, and every read is a
// copy, so what one server wrote is acted on by the other here:
//   - two passes at once refund each payment once, a USDC share and a wallet's
//     share included, and a wallet top-up still settling holds its key;
//   - a holder's USDC refund waits for the approval, and two approvals send one;
//   - a card that refuses its refund is listed and settled by another method;
//   - a card monitor's refund with no known answer is repeated by the other
//     server under the same key for the same amount, and one that fails later
//     is owed again;
//   - a dispute whose monitor cannot be read is kept, and applied by the other
//     server once it can.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { stripeInvoices } from "./lib/stripe-invoices.js";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-credits-winddown-pg" });
process.env.OFFLINE_STORES_KEEP = "STATE_DATABASE_URL";
await import("./lib/offline-stores.js");
process.env.STRIPE_WEBHOOK_SECRET = "whsec_stub";
const sdb = await import("../src/state-db.js");
const { createCredits, hashKey, CREDIT_PACKS } = await import("../src/credits.js");
const { CREDITS_PURCHASE_TERMS_DATE: TERMS } = await import("../src/credits-sales.js");
const { createWindDownRun, windDownBook } = await import("../src/credits-winddown.js");
const { createJsonDocument } = await import("../src/json-document.js");
const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");
const Screen = await import("../src/sanctions-screen.js"), Kit = await import("../src/tools/sanctions-kit.js");
const { waitUntil } = await import("./lib/wait-until.js");
looseCreditsChecks?.();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = mkdtempSync(join(tmpdir(), "credits-winddown-pg-")), keepAlive = setInterval(() => {}, 1000);
const DAY = 86_400_000, HOUR = 3_600_000, WALLET = "0x1111111111111111111111111111111111111111", TX = (n) => `0x${String(n).padStart(2, "0").repeat(32)}`;
const USDC = { type: "crypto", crypto: { buyer_address: "0x4444444444444444444444444444444444444444", network: "base", token_currency: "usdc" } };

// ---- Stripe, stubbed: one idempotency key is one refund -----------------------------
let t = Date.parse("2026-12-05T12:00:00Z");
const sessions = {}, charges = {}, refunds = [], keys = new Map(), sends = [], faults = [], invoices = {}, subs = {}, canceled = [];
const refusedCards = new Set();
const standing = (pi) => refunds.filter((r) => r.payment_intent === pi && r.status !== "failed").reduce((n, r) => n + r.amount, 0);
const fail400 = (message, code) => Object.assign(new Error(message), { statusCode: 400, code, type: "StripeInvalidRequestError" });
const stripe = {
  checkout: { sessions: { retrieve: async (id) => { if (!sessions[id]) throw new Error("no such session"); return sessions[id]; } } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, status: "succeeded", latest_charge: charges[pi] ? { amount: charges[pi].amount, amount_refunded: standing(pi), payment_method_details: charges[pi].details } : null }) },
  ...stripeInvoices(invoices),
  subscriptions: {
    retrieve: async (id) => ({ id, status: subs[id].status, latest_invoice: subs[id].invoice, items: { data: [{ current_period_start: (subs[id].from) / 1000, current_period_end: (subs[id].from + 30 * DAY) / 1000 }] } }),
    cancel: async (id) => { canceled.push(id); subs[id].status = "canceled"; return { id }; },
  },
  refunds: {
    list: async ({ payment_intent }) => ({ object: "list", has_more: false, data: structuredClone(refunds.filter((r) => r.payment_intent === payment_intent)) }),
    retrieve: async (id) => structuredClone(refunds.find((r) => r.id === id)),
    create: async (a, o) => {
      const k = o?.idempotencyKey, fault = faults.shift();
      sends.push({ key: k, pi: a.payment_intent, amount: a.amount });
      await new Promise((r) => setTimeout(r, 5));
      if (fault === "never") throw Object.assign(new Error("connection lost"), { type: "StripeConnectionError" });
      if (refusedCards.has(a.payment_intent)) throw fail400("too old", "charge_expired_for_refund");
      if (k && keys.has(k)) return structuredClone(keys.get(k));
      if (standing(a.payment_intent) + a.amount > charges[a.payment_intent].amount) throw fail400("more than is left", "charge_already_refunded");
      const r = { id: `re_${refunds.length + 1}`, object: "refund", created: Math.floor(t / 1000), status: "succeeded", amount: a.amount, payment_intent: a.payment_intent, metadata: a.metadata || {} };
      refunds.push(r); if (k) keys.set(k, r);
      if (fault === "lost") throw Object.assign(new Error("connection lost"), { type: "StripeConnectionError" });
      return structuredClone(r);
    },
  },
};

// ---- two servers on one database -----------------------------------------------------
const ledger = new Map(); // the refund ledger's rule: one row for one purchase
const walletRefundOwed = async (p) => { if (p.screenOnly) return "clear"; await new Promise((r) => setTimeout(r, 5)); if (ledger.has(p.purchase)) return "exists"; ledger.set(p.purchase, p.cents); return "minted"; };
const mk = () => createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(DIR, "credits"), log: () => {}, onLoad: () => {}, now: () => t, walletRefundOwed });
const monitors = new Map();
const runOf = (credits) => createWindDownRun({ credits, subs: { _store: monitors }, stripe, book: windDownBook(createJsonDocument({ name: "wind-down-book", file: null, log: () => {} })), now: () => t, log: () => {} });
const rowOf = async (K) => (await sdb.stateQuery(`SELECT body FROM ${sdb.stateDbSchema()}.records WHERE collection = 'credits' AND id = $1`, [`k_${hashKey(K.key)}`])).rows[0]?.body;
const pay = (id, pack, pi, email, { details = null, topup = null } = {}) => {
  sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: pi, amount_total: CREDIT_PACKS[pack].cents, customer_details: { email, address: { country: "US", state: "NC", postal_code: "27601" } }, metadata: { credits_pack: pack, terms: TERMS, ...(topup ? { credits_topup: topup, credits_account: email } : {}) }, custom_fields: [{ key: "use", dropdown: { value: "business" } }, { key: "terms", dropdown: { value: "agreed" } }] };
  charges[pi] = { amount: CREDIT_PACKS[pack].cents, details: details || { type: "card", card: { fingerprint: `fp_${pi}`, country: "US" } } };
  return id;
};

try {
  const list = readFileSync(new URL("./fixtures/ofac-sdn-sample.xml", import.meta.url), "utf8");
  await Screen.refreshSanctionsScreen({ fetchImpl: async () => new Response(list, { status: 200, headers: { "content-type": "application/xml" } }), log: () => {} });
  ok(await waitUntil(() => Kit.sanctionsStatus().payoutScreen.loaded), "the sanctions list fixture loads");
  const A = mk(), B = mk(), RA = runOf(A), RB = runOf(B);
  const topup = async (cr, K, id, tx) => { await cr.walletTopup.reserve(K.keyId, { id, cents: 1000, wallet: WALLET }); return cr.walletTopup.paid(K.keyId, { id, cents: 1000, pack: "credits-10", tx, token: "USDC.e", wallet: WALLET, terms: TERMS }); };

  // ---- a holder's USDC refund waits; two approvals at once send one -----------------
  {
    const K = await A.claim(pay("cs_h", "credits-20", "pi_h", "h@x.com"));
    await B.claim(pay("cs_h2", "credits-5", "pi_h2", "h@x.com", { details: USDC, topup: K.keyId }));
    await topup(A, K, "cp_h", TX(21));
    const r = await B.requestRefund(K.key);
    ok(r.status === "pending" && r.awaitingUsd === 5 && r.finalUsd === 10 && standing("pi_h") === 2000 && standing("pi_h2") === 0, `the card's $20 is sent, the $5 in USDC waits, the wallet's $10 is final (${JSON.stringify({ s: r.status, a: r.awaitingUsd, f: r.finalUsd })})`);
    ok((await A.refundApprovalsOwed()).find((x) => x.keyId === K.keyId)?.usd === 5, "the other server lists what waits");
    await Promise.all([A.approveRefundRequest(K.keyId), B.approveRefundRequest(K.keyId)]);
    const row = await rowOf(K);
    ok(standing("pi_h2") === 500 && refunds.filter((x) => x.payment_intent === "pi_h2").length === 1 && row.balanceMicro === 10_000_000 && row.disabled !== true, "two approvals at once send the $5 once, and the $10 stays on a working key");
    await A.windDownRefund(K.keyId);
    ok(ledger.get("cp_h") === 1000 && (await rowOf(K)).balanceMicro === 0, "under the wind-down that $10 is then booked as owed to its wallet");
  }
  // ---- two passes at once -----------------------------------------------------------
  {
    const K = await A.claim(pay("cs_1", "credits-20", "pi_1", "one@x.com"));
    await A.claim(pay("cs_2", "credits-5", "pi_2", "one@x.com", { details: USDC, topup: K.keyId }));
    await topup(B, K, "cp_1", TX(31));
    const L = await B.claim(pay("cs_3", "credits-20", "pi_3", "two@x.com"));
    const W = await B.claim(pay("cs_4", "credits-20", "pi_4", "three@x.com")); await B.walletTopup.reserve(W.keyId, { id: "cp_4", cents: 1000, wallet: WALLET });
    let p = await RA.plan();
    ok(p.credits.refund.count === 2 && p.credits.refund.usd === 55 && p.credits.held.usd === 20 && p.credits.settling.count === 1 && p.credits.settling.usd === 10, `the plan reads the rows: $55 to refund, a key held while its $10 top-up settles (${JSON.stringify([p.credits.refund, p.credits.held, p.credits.settling])})`);
    await Promise.all([RA.run({ limit: 50 }), RB.run({ limit: 50 })]); await RB.run({ limit: 50 });
    ok(standing("pi_1") === 2000 && standing("pi_2") === 500 && standing("pi_3") === 2000 && ["pi_1", "pi_2", "pi_3"].every((x) => refunds.filter((r) => r.payment_intent === x).length === 1), "two servers' passes refund each payment once");
    ok(ledger.get("cp_1") === 1000 && ledger.size === 2 && (await rowOf(K)).balanceMicro === 0 && (await rowOf(L)).disabledReason === "refunded-winddown", "and book the wallet's share once");
    ok(standing("pi_4") === 0 && (await rowOf(W)).balanceMicro === 20_000_000, "nothing is sent from the key whose top-up settles");
    await A.walletTopup.paid(W.keyId, { id: "cp_4", cents: 1000, pack: "credits-10", tx: TX(34), token: "USDC.e", wallet: WALLET, terms: TERMS });
    await RA.run({ limit: 50 }); p = await RB.plan();
    ok(standing("pi_4") === 2000 && ledger.get("cp_4") === 1000 && (await rowOf(W)).balanceMicro === 0 && p.credits.settling.count === 0 && p.remaining === 0, "once it has settled, the next pass refunds the card's $20 and owes the wallet its $10");
  }
  // ---- a card that refuses, settled by another method on the other server -----------
  {
    refusedCards.add("pi_5"); const K = await A.claim(pay("cs_5", "credits-20", "pi_5", "five@x.com"));
    await RA.run({ limit: 50 });
    const row = (await RB.needsOtherMethod()).find((x) => x.keyId === K.keyId);
    ok(row?.payments?.[0]?.payment === "pi_5" && row.payments[0].owedUsd === 20 && row.stripe === "no refund", `the other server lists it with its payment and amount (${JSON.stringify(row)})`);
    const out = await Promise.all([A.windDownSettle(K.keyId, { action: "paid-other", note: "bank transfer" }), B.windDownSettle(K.keyId, { action: "paid-other", note: "bank transfer" })]);
    ok(out.filter((x) => x.status === "paid-other" && x.owedUsd === 20).length === 1 && (await rowOf(K)).refundRequest.state === "done" && !(await RB.needsOtherMethod()).some((x) => x.keyId === K.keyId), `settled twice at once, it is recorded once and leaves the list (${out.map((x) => x.status).join()})`);
  }
  // ---- card monitors: the book -----------------------------------------------------------
  {
    const start = Date.parse((await sdb.stateQuery(`SELECT body FROM ${sdb.stateDbSchema()}.documents WHERE name = 'wind-down-book'`)).rows[0].body["meta:start"].at);
    ok(start === Date.parse("2026-12-05T12:00:00Z"), "the start is stamped once by whichever server passes first");
    monitors.set("sub_1", { subId: "sub_1", status: "active" }); subs.sub_1 = { status: "active", invoice: "in_1", from: t - 20 * DAY };
    invoices.in_1 = { amount_paid: 600, payments: [{ pi: "pi_m1", cents: 400 }, { pi: "pi_m2", cents: 200 }] };
    for (const [pi, amount] of [["pi_m1", 400], ["pi_m2", 200]]) charges[pi] = { amount, details: { type: "card", card: {} } };
    faults.push("lost"); const n = sends.length, one = await RA.run({ limit: 50 }), first = sends[n];
    ok(one.cardMonitors.errors === 1 && canceled.length === 0 && (await RB.plan()).remaining === 1, "a monitor's refund with no known answer waits, and the other server counts it");
    t += 5 * HOUR; await RB.run({ limit: 50 }); await RA.run({ limit: 50 });
    ok(standing("pi_m1") + standing("pi_m2") === 200 && refunds.filter((r) => r.metadata.winddown_sub === "sub_1").length === 1 && canceled.length === 1, `the other server finds the refund that was made and adds none, for the amount first asked (${first.amount} cents)`);
    monitors.set("sub_2", { subId: "sub_2", status: "active" }); subs.sub_2 = { status: "active", invoice: "in_2", from: start - 20 * DAY }; invoices.in_2 = { amount_paid: 600, payment_intent: "pi_m3" }; charges.pi_m3 = { amount: 600, details: { type: "card", card: {} } };
    faults.push("never"); await RA.run({ limit: 50 }); t += 2 * HOUR; await RB.run({ limit: 50 }); const tries = sends.filter((x) => x.pi === "pi_m3");
    ok(tries.length === 2 && tries[0].key === tries[1].key && tries[0].amount === tries[1].amount && standing("pi_m3") === 200, "one never made is asked for again by the other server, under the same key for the same amount");
    // That refund fails days later: owed again, on the list of both, and never sent again.
    const r = refunds.find((x) => x.payment_intent === "pi_m3"); r.status = "failed"; t += 3 * DAY;
    ok((await RA.refundUpdated(structuredClone(r))) === true && (await RB.needsOtherMethod()).some((x) => x.subId === "sub_2" && x.payments[0].payment === "pi_m3"), "a refund that fails later is owed again on the other server's list");
    await Promise.all([RA.run({ limit: 50 }), RB.run({ limit: 50 })]); ok(sends.filter((x) => x.pi === "pi_m3").length === 2, "and no pass sends it again");
  }
  // ---- a dispute whose monitor cannot be read yet -----------------------------------------
  {
    let down = true; const reads = stripeInvoices(invoices);
    const engine = () => createStripeSubscriptions({
      stripe: { ...stripe, webhooks: { constructEvent: (raw) => JSON.parse(raw.toString()) }, invoices: reads.invoices, invoicePayments: { list: async (...a) => { if (down) throw Object.assign(new Error("no permission"), { statusCode: 403 }); return reads.invoicePayments.list(...a); } } },
      baseUrl: "https://agent402.test", storePath: join(DIR, "subs.json"),
    });
    const E1 = engine(), E2 = engine(); await sdb.stateStoresReady?.();
    const send = (e, id, type, object) => e.handleWebhook(Buffer.from(JSON.stringify({ id, type, created: 1, data: { object } })), "sig");
    await E1.recordFromSession({ id: "cs_m", mode: "subscription", status: "complete", payment_status: "paid", subscription: "sub_m", customer: "cus_m", customer_details: { email: "m@x.com" }, metadata: { product: "domain-monitor", target: "example.com" } }).catch(() => null);
    invoices.in_m = { amount_paid: 600, payment_intent: "pi_mm" };
    await send(E1, "evt_m1", "invoice.paid", { id: "in_m", subscription: "sub_m", parent: { subscription_details: { subscription: "sub_m" } }, amount_paid: 600, billing_reason: "subscription_cycle", lines: { data: [] } });
    const quiet = console.error; console.error = () => {};
    const dispute = (status) => ({ id: "dp_m", object: "dispute", payment_intent: "pi_mm", charge: "ch_mm", amount: 600, currency: "usd", status, payment_method_details: { type: "card", card: { case_type: "resolution" } } });
    await send(E1, "evt_m2", "charge.dispute.created", dispute("needs_response")); await send(E2, "evt_m3", "charge.dispute.closed", dispute("lost"));
    console.error = quiet;
    const kept = await E2.listUnread(); down = false; await E2.rereadUnread(); await E1.reload?.();
    ok(kept.length === 1 && kept[0].payment === "pi_mm" && (await E1.listUnread()).length === 0, `what a dispute said while its monitor could not be read is kept once for both servers, and leaves the list when it can (${JSON.stringify(kept)})`);
    ok(E1.get("sub_m")?.disputed === true && E1.get("sub_m").disputeOutcome === "lost", "and the other server's reading reaches the first");
  }
} finally {
  Screen.__resetSanctionsScreenForTests(); Kit.__resetSanctionsForTests();
  await sdb.__dropStateSchema().catch(() => {});
  await sdb.closeStateDb();
  rmSync(DIR, { recursive: true, force: true });
  clearInterval(keepAlive);
}
console.log(`\ntest-credits-winddown-pg: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

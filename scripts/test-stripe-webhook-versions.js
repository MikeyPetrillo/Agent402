#!/usr/bin/env node
// The Stripe webhook handler across a move of the API version.
//
// A webhook endpoint's API version is a setting on Stripe's side, apart from
// the version our own requests send, and it cannot be edited: moving it means
// a second endpoint beside the first, with its own signing secret, and for a
// while both deliver every event (same event id, each in its own version).
//   1. Every event type the handler reads is applied the same from the
//      earlier release's shape and from the pinned release's shape (the
//      later one carries the fields the releases in between added).
//   2. A delivery verifies with either endpoint's secret
//      (STRIPE_WEBHOOK_SECRET, STRIPE_WEBHOOK_SECRET_NEXT), signed and
//      checked by the real library; any other secret is refused.
//   3. The two endpoints' deliveries of one event are applied once, also
//      when they arrive at the same moment, and a delivery that was not
//      stored is applied when its endpoint sends it again.
// Offline: no key, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chargesAsTold } from "./lib/stripe-charges.js";
import { guardsTable } from "./lib/credits-guards-table.js";

// The outcome type that says the processor's own check stopped a payment: the private table's (src/credits-guards.js), never a name in source.
const STOPPED_TYPE = guardsTable().flagged.outcomeTypes[0];

const { STRIPE_API_VERSION, newStripeClient } = await import("../src/stripe-api-version.js");
const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");

let fail = 0;
const ok = (c, m) => { if (c) console.log(`  ok  ${m}`); else { fail++; console.log(`  FAIL ${m}`); } };

const DIR = mkdtempSync(join(tmpdir(), "stripe-webhook-versions-"));
const real = newStripeClient("sk_test_offline");
const EARLIER = "2026-09-30.endive"; // the release the endpoint was created on
const OLD_SECRET = "whsec_" + "a1B2".repeat(8);
const NEW_SECRET = "whsec_" + "c3D4".repeat(8);
const sign = (body, secret) => real.webhooks.generateTestHeaderString({ payload: body, secret });

// Stripe stubbed for reads only; signatures are verified by the real library.
function rig(label, { failRefundOnce = false } = {}) {
  const calls = [];
  let refundFails = failRefundOnce ? 1 : 0;
  const stripe = {
    webhooks: real.webhooks,
    subscriptions: { retrieve: async (id) => ({ id, status: "active" }) },
    invoicePayments: { list: async ({ payment }) => ({ object: "list", has_more: false, data: payment.payment_intent === "pi_inv" ? [{ id: "inpay_v", object: "invoice_payment", invoice: "in_v", status: "paid", amount_paid: 500, amount_requested: 500, payment }] : [] }) },
    invoices: { createPreview: async () => ({ total_excluding_tax: 500, total: 500 }) },
    checkout: { sessions: { retrieve: async () => { throw new Error("not read here"); } } },
  };
  const subs = createStripeSubscriptions({
    stripe: chargesAsTold(stripe), baseUrl: "https://agent402.tools", storePath: join(DIR, `${label}.json`),
    onInvoicePaid: (i) => calls.push(["invoicePaid", i]),
    onPaymentSession: async (s) => { calls.push(["paymentSession", { id: s.id, mode: s.mode, pi: s.payment_intent, taxIds: s.customer_details?.tax_ids || [] }]); },
    onChargeReversed: async (pi, type, reversal) => { calls.push(["chargeReversed", pi, type, reversal]); },
    onDisputeClosed: async (pi, d) => { calls.push(["disputeClosed", pi, d]); },
    onDisputeFundsWithdrawn: async (pi, d) => { calls.push(["disputeFundsWithdrawn", pi, d]); },
    onRefundUpdated: async (r) => { if (refundFails > 0) { refundFails--; throw new Error("store not ready"); } calls.push(["refundUpdated", { id: r.id, status: r.status, pi: r.payment_intent, metadata: r.metadata }]); },
    onFraudWarning: async (pi, w) => { calls.push(["fraudWarning", pi, w]); return { status: "ok" }; },
    onPaymentFailed: async (f) => { calls.push(["paymentFailed", f]); },
    onPaymentTryFailed: async (t) => { calls.push(["paymentTryFailed", t]); },
    onCheckoutExpired: async (c) => { calls.push(["checkoutExpired", c]); },
    onTaxIdUpdated: async (c) => { calls.push(["taxIdUpdated", c]); },
  });
  return { subs, calls };
}
const deliver = (subs, event, secret) => { const body = JSON.stringify(event); return subs.handleWebhook(Buffer.from(body), sign(body, secret)); };

// One event per type the handler reads. `base` is the object both releases
// send; `added` is what the releases after EARLIER added to it.
const EVENTS = [
  { type: "customer.tax_id.updated", base: { id: "txi_v", object: "tax_id", customer: "cus_v", type: "eu_vat", value: "DE123456789", verification: { status: "verified" } }, added: {} },
  { type: "checkout.session.completed", base: { id: "cs_sub", object: "checkout.session", mode: "subscription", subscription: "sub_v", customer: "cus_v", customer_details: { email: "v@example.com", tax_ids: [] }, metadata: { product: "domain-monitor", target: "example.com" }, amount_subtotal: 500, total_details: { amount_discount: 0, amount_tax: 0 } },
    added: { customer_details: { email: "v@example.com", tax_ids: [{ type: "pt_nif", value: "123456789" }] } } },
  { type: "checkout.session.completed", base: { id: "cs_pay", object: "checkout.session", mode: "payment", payment_intent: "pi_pay", customer_details: { email: "p@example.com", tax_ids: [{ type: "eu_vat", value: "DE123456789" }] }, metadata: {} }, added: {} },
  { type: "checkout.session.async_payment_succeeded", base: { id: "cs_pay", object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: "pi_pay", customer_details: { email: "p@example.com" }, metadata: {} }, added: {} },
  { type: "checkout.session.async_payment_failed", base: { id: "cs_pay_f", object: "checkout.session", mode: "payment", payment_status: "unpaid", payment_intent: "pi_pay_f", metadata: {} }, added: {} },
  { type: "customer.subscription.created", base: { id: "sub_v", object: "subscription", customer: "cus_v", status: "active", cancel_at_period_end: false, metadata: { product: "domain-monitor", target: "example.com" }, items: { data: [{ id: "si_v", current_period_end: 1893456000 }] } }, added: {} },
  { type: "customer.subscription.updated", base: { id: "sub_v", object: "subscription", customer: "cus_v", status: "past_due", cancel_at_period_end: true, metadata: { product: "domain-monitor", target: "example.com" }, items: { data: [{ id: "si_v", current_period_end: 1893459999 }] } }, added: {} },
  { type: "invoice.paid", base: { id: "in_v", object: "invoice", customer: "cus_v", amount_paid: 500, parent: { subscription_details: { subscription: "sub_v", metadata: {} } } }, added: {} },
  { type: "charge.refunded", base: { id: "ch_v", object: "charge", payment_intent: "pi_pay", amount_refunded: 250, refunded: false, payment_method_details: { type: "card", card: { fingerprint: "fp_v", wallet: { type: "link", link: {} } } } },
    added: { payment_method_details: { type: "card", card: { fingerprint: "fp_v", wallet: { type: "link", link: { funding_sources: [{ type: "card", card: { brand: "visa", last4: "4242" } }] } } } } } },
  { type: "refund.updated", base: { id: "re_v", object: "refund", status: "succeeded", payment_intent: "pi_pay", amount: 250, metadata: { credits_refund: "1" } },
    added: { application: null, destination_details: { type: "card", card: { reference: "ref_v", reference_status: "available" } } } },
  { type: "refund.failed", base: { id: "re_f", object: "refund", status: "failed", payment_intent: "pi_pay", amount: 100, metadata: {} }, added: { application: null } },
  { type: "charge.refund.updated", base: { id: "re_c", object: "refund", status: "canceled", payment_intent: "pi_pay", amount: 100, metadata: {} }, added: { application: null } },
  { type: "radar.early_fraud_warning.created", base: { id: "issfr_v", object: "radar.early_fraud_warning", payment_intent: "pi_pay", charge: "ch_v", fraud_type: "misc" }, added: {} },
  { type: "payment_intent.payment_failed", base: { id: "pi_fail", object: "payment_intent", metadata: { credits_pack: "5", ref_source: "docs" }, last_payment_error: { payment_method: { card: { fingerprint: "fp_bad" } } } }, added: {} },
  // A seller ad's payment that did not go through: the attempt, what its charge says of it, and its card page run out.
  { type: "payment_intent.payment_failed", base: { id: "pi_ad", object: "payment_intent", metadata: { seller_ad: "ad_0123456789ab" }, last_payment_error: { code: "card_declined", decline_code: "do_not_honor", payment_method: { card: { fingerprint: "fp_bad" } } } }, added: { last_payment_error: { code: "card_declined", decline_code: "do_not_honor", advice_code: "try_again_later", payment_method: { card: { fingerprint: "fp_bad" } } } } },
  { type: "charge.failed", base: { id: "ch_ad", object: "charge", payment_intent: "pi_ad", metadata: { seller_ad: "ad_0123456789ab" }, outcome: { type: STOPPED_TYPE, reason: "highest_risk_level", risk_level: "highest" } }, added: { outcome: { type: STOPPED_TYPE, reason: "highest_risk_level", risk_level: "highest", advice_code: "do_not_try_again" } } },
  { type: "checkout.session.expired", base: { id: "cs_ad", object: "checkout.session", mode: "payment", status: "expired", payment_status: "unpaid", metadata: { seller_ad: "ad_0123456789ab" }, created: 1_799_990_000, expires_at: 1_799_991_860 }, added: { adaptive_pricing: { enabled: false } } },
  { type: "charge.dispute.created", base: { id: "dp_v", object: "dispute", payment_intent: "pi_inv", charge: "ch_inv", status: "needs_response", amount: 500 }, added: { evidence_details: { submission_method: "manual" } } },
  { type: "charge.dispute.funds_withdrawn", base: { id: "dp_v", object: "dispute", payment_intent: "pi_inv", charge: "ch_inv", status: "needs_response", amount: 500 }, added: { evidence_details: { submission_method: "manual" } } },
  { type: "charge.dispute.closed", base: { id: "dp_v", object: "dispute", payment_intent: "pi_inv", charge: "ch_inv", status: "lost", amount: 500 }, added: { evidence_details: { submission_method: "manual" } } },
  { type: "customer.subscription.deleted", base: { id: "sub_v", object: "subscription", customer: "cus_v", status: "canceled" }, added: {} },
];
const eventOf = (e, i, version, tag = "") => ({
  id: `evt_v_${tag}${i}`, object: "event", api_version: version, created: 1_800_000_000 + i, type: e.type,
  data: { object: version === EARLIER ? e.base : { ...e.base, ...e.added } },
});
// What a run left behind, with the wall-clock stamps a handler writes removed.
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
const settled = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === "string" && ISO.test(x) ? "<time>" : x)));
const same = (a, b) => JSON.stringify(settled(a)) === JSON.stringify(settled(b));

process.env.STRIPE_WEBHOOK_SECRET = OLD_SECRET;
process.env.STRIPE_WEBHOOK_SECRET_NEXT = NEW_SECRET;

// 1. The same outcome from either release's shape, type by type.
{
  ok(STRIPE_API_VERSION !== EARLIER && STRIPE_API_VERSION.split(".")[1] === EARLIER.split(".")[1], `the pinned release (${STRIPE_API_VERSION}) is a later release of the earlier one's train`);
  const older = rig("older"), newer = rig("newer");
  const handled = new Set();
  for (const [i, e] of EVENTS.entries()) {
    // Two separate stores stand for two separate histories, so each gets its
    // own event ids (the applied-event memory is shared across a process).
    const a = await deliver(older.subs, eventOf(e, i, EARLIER, "a"), OLD_SECRET);
    const b = await deliver(newer.subs, eventOf(e, i, STRIPE_API_VERSION, "b"), NEW_SECRET);
    handled.add(e.type);
    const recA = older.subs.get("sub_v"), recB = newer.subs.get("sub_v");
    ok(a.received === true && b.received === true && !a.duplicate && !b.duplicate && same(recA, recB) && same(older.calls, newer.calls),
      `${e.type} (${e.base.id}): the earlier and the pinned shape leave the same record and the same hook calls`);
  }
  ok(older.calls.length >= 9 && older.calls.some((c) => c[0] === "disputeFundsWithdrawn" && c[1] === "pi_inv") && older.subs.get("sub_v")?.status === "canceled" && older.subs.get("sub_v")?.disputeOutcome === "lost", "control: the events were applied (hooks ran, the record followed the lifecycle)");
  const tries = newer.calls.filter((c) => c[0] === "paymentTryFailed").map((c) => c[1]), ran = newer.calls.find((c) => c[0] === "checkoutExpired")?.[1];
  ok(tries.length === 2 && JSON.stringify(tries.map((t) => [t.order, t.outcome, t.counts])) === '[["ad_0123456789ab","declined",true],["ad_0123456789ab","blocked",false]]' && tries.every((t) => Object.keys(t).sort().join() === "at,counts,order,outcome") && ran?.order === "ad_0123456789ab" && ran.session === "cs_ad" && ran.expiresAt === 1_799_991_860_000 && Object.keys(ran).sort().join() === "at,expiresAt,openedAt,order,session" && newer.calls.filter((c) => c[0] === "paymentFailed").length === 1,
    `a seller ad's failed payment reaches its hook as the order, a coarse word and a time, and nothing of the card; the credits hook hears only its own (${JSON.stringify(tries)})`);
  const taxIds = newer.calls.find((c) => c[0] === "paymentSession")?.[1]?.taxIds;
  ok(Array.isArray(taxIds) && taxIds[0]?.type === "eu_vat", "a payment session's tax ids reach the credits hook as sent");
  // Every `case` of the handler's switch has an event above, so a new one is added here too.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/stripe-subscriptions.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async function handleWebhook("), src.indexOf("async function refreshStatus("));
  const cases = [...body.matchAll(/case "([a-z_.]+)":/g)].map((m) => m[1]);
  const missing = cases.filter((c) => !handled.has(c));
  ok(cases.length >= 12 && missing.length === 0, `every event type the handler reads is covered here (${cases.length} types${missing.length ? `; missing: ${missing.join(", ")}` : ""})`);
}

// 2. Either endpoint's secret verifies; nothing else does.
{
  const { subs } = rig("secrets");
  const ev = (id) => ({ id, object: "event", api_version: STRIPE_API_VERSION, type: "ping.test", data: { object: {} } });
  ok((await deliver(subs, ev("evt_s_old"), OLD_SECRET)).received === true, "a delivery signed with the first endpoint's secret is verified");
  ok((await deliver(subs, ev("evt_s_new"), NEW_SECRET)).received === true, "a delivery signed with the second endpoint's secret is verified");
  let code = 0, msg = "";
  try { await deliver(subs, ev("evt_s_bad"), "whsec_" + "e5F6".repeat(8)); } catch (e) { code = e.statusCode; msg = String(e.message); }
  ok(code === 400 && msg === "Webhook signature verification failed", `a delivery signed with any other secret is refused with the fixed answer (${code})`);
  ok(!msg.includes("a1B2") && !msg.includes("c3D4"), "the refusal names neither secret");
  const before = subs.webhookStats();
  ok(before.verified === 2 && before.rejected === 1 && before.configured === true, "the tally counts two verified deliveries and one refusal");

  delete process.env.STRIPE_WEBHOOK_SECRET_NEXT;
  code = 0; try { await deliver(subs, ev("evt_s_new2"), NEW_SECRET); } catch (e) { code = e.statusCode; }
  ok(code === 400, "with the second secret unset, the second endpoint's deliveries are refused (the control for the pair)");
  ok((await deliver(subs, ev("evt_s_old2"), OLD_SECRET)).received === true, "and the first endpoint's are still verified");

  delete process.env.STRIPE_WEBHOOK_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET_NEXT = NEW_SECRET;
  ok((await deliver(subs, ev("evt_s_new3"), NEW_SECRET)).received === true && subs.webhookStats().configured === true, "the second secret alone verifies its endpoint and counts as configured");
  delete process.env.STRIPE_WEBHOOK_SECRET_NEXT;
  code = 0; try { await deliver(subs, ev("evt_s_none"), NEW_SECRET); } catch (e) { code = e.statusCode; }
  ok(code === 401 && subs.webhookStats().configured === false, "with neither secret the webhook refuses (401)");
  process.env.STRIPE_WEBHOOK_SECRET = "   ";
  process.env.STRIPE_WEBHOOK_SECRET_NEXT = "";
  code = 0; try { await subs.handleWebhook(Buffer.from("{}"), sign("{}", "")); } catch (e) { code = e.statusCode; }
  ok(code === 401, "a blank secret is no secret: nothing is verified against an empty string");
  process.env.STRIPE_WEBHOOK_SECRET = OLD_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET_NEXT = NEW_SECRET;
}

// 3. Two endpoints, one event: applied once.
{
  const refund = EVENTS.find((e) => e.type === "charge.refunded");
  // In turn.
  const turn = rig("turn");
  const first = await deliver(turn.subs, eventOf(refund, 100, EARLIER), OLD_SECRET);
  const second = await deliver(turn.subs, eventOf(refund, 100, STRIPE_API_VERSION), NEW_SECRET);
  ok(!first.duplicate && second.duplicate === true && turn.calls.length === 1, "the second endpoint's delivery of an applied event is answered as a duplicate");
  // At the same moment.
  const both = rig("both");
  const [a, b] = await Promise.all([
    deliver(both.subs, eventOf(refund, 101, EARLIER), OLD_SECRET),
    deliver(both.subs, eventOf(refund, 101, STRIPE_API_VERSION), NEW_SECRET),
  ]);
  ok([a, b].filter((r) => r.duplicate).length === 1 && both.calls.length === 1, `both endpoints' deliveries arriving together are applied once (hook calls: ${both.calls.length})`);
  // Two servers (two handlers, each with its own memory of event ids) sharing
  // one store: the endpoints' deliveries reach both at the same moment, and
  // the event is applied once. The claim is one atomic step on the shared
  // store, never a read and then a write.
  for (let round = 0; round < 5; round++) {
    const s1 = rig(`replica-a-${round}`), s2 = rig(`replica-b-${round}`);
    const [x, y] = await Promise.all([
      deliver(s1.subs, eventOf(refund, 200 + round, EARLIER), OLD_SECRET),
      deliver(s2.subs, eventOf(refund, 200 + round, STRIPE_API_VERSION), NEW_SECRET),
    ]);
    ok([x, y].filter((r) => r.duplicate).length === 1 && s1.calls.length + s2.calls.length === 1, `round ${round}: two servers on one store apply one event once (hook calls: ${s1.calls.length} + ${s2.calls.length})`);
  }
  // A claim released by a failed delivery is open to the other server.
  {
    const s1 = rig("release-a", { failRefundOnce: true }), s2 = rig("release-b");
    const upd = EVENTS.find((e) => e.type === "refund.updated");
    let c = 0;
    try { await deliver(s1.subs, eventOf(upd, 300, EARLIER), OLD_SECRET); } catch (e) { c = e.statusCode; }
    const later = await deliver(s2.subs, eventOf(upd, 300, STRIPE_API_VERSION), NEW_SECRET);
    ok(c === 503 && !later.duplicate && s2.calls.length === 1, "a delivery that was not stored on one server is applied by the other");
  }
  // Not stored on the first delivery: its endpoint sends it again and it is applied.
  const retry = rig("retry", { failRefundOnce: true });
  const upd = EVENTS.find((e) => e.type === "refund.updated");
  let code = 0;
  try { await deliver(retry.subs, eventOf(upd, 102, EARLIER), OLD_SECRET); } catch (e) { code = e.statusCode; }
  const again = await deliver(retry.subs, eventOf(upd, 102, STRIPE_API_VERSION), NEW_SECRET);
  ok(code === 503 && !again.duplicate && retry.calls.length === 1, "an event not stored on one endpoint's delivery is applied on the other's");
}

delete process.env.STRIPE_WEBHOOK_SECRET;
delete process.env.STRIPE_WEBHOOK_SECRET_NEXT;
rmSync(DIR, { recursive: true, force: true });
if (fail) { console.log(`\n${fail} failure(s)`); process.exit(1); }
console.log("\nall Stripe webhook version checks passed");
process.exit(0);

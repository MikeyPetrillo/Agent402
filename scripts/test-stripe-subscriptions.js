// Subscription engine test with a stubbed Stripe. Proves: subscription checkout
// creation + validation, paid-session provisioning, webhook signature discipline
// (refuses without a secret; verifies with one) and lifecycle transitions.
// Offline, in CI. The store under test is the file at STORE, so a
// STATE_DATABASE_URL in the caller's shell is dropped before the module loads
// (with it set, the store would be the database row, read asynchronously).
import "./lib/file-mode.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { chargesAsTold } from "./lib/stripe-charges.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverSource } from "./lib/server-source.js";
import { waitUntil } from "./lib/wait-until.js";
const { createStripeSubscriptions, MONITOR_PRODUCTS } = await import("../src/stripe-subscriptions.js");

const STORE = join("/tmp", `test-subs-${process.pid}.json`);
try { rmSync(STORE); } catch { /* first run */ }

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? "ok" : "NOT OK") + " - " + m); };

const sessions = {
  cs_paid: { id: "cs_paid", mode: "subscription", payment_status: "paid", status: "complete", subscription: "sub_1", customer: "cus_1", customer_details: { email: "a@b.com" }, metadata: { product: "domain-monitor", target: "example.com" } },
  cs_unpaid: { id: "cs_unpaid", mode: "subscription", payment_status: "unpaid", status: "open", subscription: "sub_2", customer: "cus_2", metadata: { product: "domain-monitor", target: "x.com" } },
  cs_notsub: { id: "cs_notsub", mode: "payment", payment_status: "paid", status: "complete" },
  cs_promo: { id: "cs_promo", mode: "subscription", payment_status: "paid", status: "complete", subscription: "sub_promo", customer: "cus_p", customer_details: { email: "p@b.com" }, metadata: { product: "domain-monitor", target: "promo.example.com" }, amount_subtotal: 500, total_details: { amount_discount: 375, amount_tax: 0 } },
  cs_promo_nopreview: { id: "cs_promo_nopreview", mode: "subscription", payment_status: "paid", status: "complete", subscription: "sub_promo2", customer: "cus_p2", metadata: { product: "domain-monitor", target: "p2.example.com" }, amount_subtotal: 500, total_details: { amount_discount: 500 } },
};
const stripe = {
  checkout: { sessions: {
    create: async (args) => { stripe._lastCreate = args; return { id: "cs_new", url: "https://checkout.stripe.com/pay/cs_new" }; },
    retrieve: async (id) => { const s = sessions[id]; if (!s) throw new Error("No such session"); return s; },
  } },
  billingPortal: { sessions: { create: async () => ({ url: "https://billing.stripe.com/p/session_x" }) } },
  // The live Subscription object is the status source; sub_1 is canceled once the
  // lifecycle webhook says so (mirrors Stripe: the Checkout Session stays paid).
  subscriptions: { retrieve: async (id) => ({ id, status: stripe._subStatus?.[id] || "active" }) },
  // Stripe's preview of the next invoice: the renewal amount after a promotion.
  invoices: { createPreview: async ({ subscription }) => { stripe._previews = (stripe._previews || 0) + 1; if (subscription === "sub_promo2") throw new Error("preview down"); return { total_excluding_tax: 500, total: 530 }; } },
  // Payments that paid no invoice of ours, as Stripe answers for a credit pack.
  invoicePayments: { list: async () => ({ object: "list", data: [], has_more: false }) },
  webhooks: { constructEvent: (body, sig, secret) => { if (sig !== "goodsig" || secret !== "whsec_test") throw new Error("bad signature"); return JSON.parse(body.toString()); } },
};

const invoices = [];
const subs = createStripeSubscriptions({
  stripe, baseUrl: "https://agent402.tools", storePath: STORE,
  validateTarget: { domain: (t) => { const d = String(t).toLowerCase().replace(/^https?:\/\//, ""); if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) { const e = new Error("not a domain"); e.statusCode = 400; throw e; } return d; } },
  onInvoicePaid: (i) => invoices.push(i),
});

// products
ok(Object.values(MONITOR_PRODUCTS).every((p) => p.price >= 300 && p.kind), "every monitor product clears the Stripe fee floor ($3) and has a kind");

// createCheckout
const c = await subs.createCheckout("domain-monitor", "example.com");
ok(c.url === "https://checkout.stripe.com/pay/cs_new", "createCheckout returns a Stripe checkout url");
ok(stripe._lastCreate.mode === "subscription", "checkout is subscription mode");
ok(JSON.stringify(stripe._lastCreate.excluded_payment_method_types) === JSON.stringify(["crypto"]), "the monitor checkout takes cards only: the stablecoin method is excluded");
ok(stripe._lastCreate.line_items[0].price_data.recurring.interval === "month", "price is monthly recurring");
ok(stripe._lastCreate.subscription_data.metadata.target === "example.com", "target rides on subscription metadata");
{
  const { REPORT_TAX_CODE } = await import("../src/checkout-tax.js");
  const a = stripe._lastCreate, line = a.line_items[0].price_data;
  ok(a.billing_address_collection === "auto" && a.tax_id_collection?.enabled === true && a.customer_creation === undefined, "the monitor checkout collects the least billing location (no street address) and a tax ID (subscription mode saves a Customer itself)");
  ok(line.tax_behavior === "inclusive" && line.product_data.tax_code === REPORT_TAX_CODE, "the monitor line carries a tax code and a tax-included price");
  ok((String(process.env.STRIPE_AUTOMATIC_TAX || "") === "true") === (a.automatic_tax?.enabled === true), "the computed tax follows STRIPE_AUTOMATIC_TAX");
}
let threw = false; try { await subs.createCheckout("nope", "x"); } catch { threw = true; }
ok(threw, "createCheckout rejects an unknown product");
threw = false; try { await subs.createCheckout("domain-monitor", ""); } catch { threw = true; }
ok(threw, "createCheckout rejects empty target");
threw = false; try { await subs.createCheckout("domain-monitor", "not a domain"); } catch (e) { threw = e.statusCode === 400; }
ok(threw, "createCheckout VALIDATES the target before billing (an invalid domain is a 400, no session)");
await subs.createCheckout("domain-monitor", "https://Example.com");
ok(stripe._lastCreate.metadata.target === "example.com", "the target is normalized before it rides on the subscription");

// recordFromSession (belt-and-suspenders provisioning)
const r1 = await subs.recordFromSession("cs_paid");
ok(r1.status === "active" && r1.target === "example.com" && r1.customer === "cus_1", "a paid subscription session provisions active");
ok(subs.get("sub_1")?.status === "active", "the subscription is stored active");
ok((await subs.recordFromSession("cs_unpaid")).status === "unpaid", "an unpaid session is not provisioned");
ok((await subs.recordFromSession("cs_notsub")).status === "invalid", "a non-subscription session is invalid");
ok((await subs.recordFromSession("garbage")).status === "invalid", "a malformed session id is invalid");
ok((await subs.recordFromSession("cs_missing")).status === "not_found", "a nonexistent session id is not_found");
// A promotion code: the first period from the session, the renewal from Stripe's invoice preview.
ok(r1.priceCents === MONITOR_PRODUCTS["domain-monitor"].price && r1.firstPeriodCents === undefined && !stripe._previews, "no discount: the catalog price, no promotion figures, no invoice preview read");
const rp = await subs.recordFromSession("cs_promo");
ok(rp.firstPeriodCents === 125 && rp.renewalCents === 500 && subs.get("sub_promo")?.firstPeriodCents === 125 && subs.get("sub_promo")?.renewalCents === 500, "a promotion code: first period = subtotal less discount, renewal = the previewed invoice before tax, both stored");
const nPrev = stripe._previews;
await subs.recordFromSession("cs_promo");
ok(stripe._previews === nPrev, "a reloaded thanks page does not read the preview again");
const rp2 = await subs.recordFromSession("cs_promo_nopreview");
ok(rp2.firstPeriodCents === 0 && rp2.renewalCents === undefined, "a preview that cannot be read stores no renewal figure (the email then points to the billing portal)");
{
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  sessions.cs_promo_wh = { ...sessions.cs_promo, id: "cs_promo_wh", subscription: "sub_promo_wh" };
  await subs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_promo_wh", type: "checkout.session.completed", data: { object: sessions.cs_promo_wh } })), "goodsig");
  ok(subs.get("sub_promo_wh")?.firstPeriodCents === 125 && subs.get("sub_promo_wh")?.renewalCents === 500, "the checkout webhook stores the same promotion figures");
  delete process.env.STRIPE_WEBHOOK_SECRET;
}

// webhook: refuses without a secret (never trusts an unsigned body)
delete process.env.STRIPE_WEBHOOK_SECRET;
let code = 0; try { await subs.handleWebhook(Buffer.from("{}"), "sig"); } catch (e) { code = e.statusCode; }
ok(code === 401, "SECURITY: the webhook refuses (401) when no signing secret is configured");

// webhook: with a secret, a bad signature is rejected
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
code = 0; try { await subs.handleWebhook(Buffer.from("{}"), "badsig"); } catch (e) { code = e.statusCode; }
ok(code === 400, "SECURITY: a bad signature is rejected (400)");
// The refusal says nothing about the signing secret, whatever the library's
// own message holds: the real library is driven with a forged header whose
// "secret=" part makes it describe the configured secret.
{
  const { default: Stripe } = await import("stripe");
  const real = new Stripe("sk_test_offline_only");
  const SECRET = "whsec_" + "Zq7".repeat(10) + "ab9Z";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  const subsReal = createStripeSubscriptions({ stripe: { ...stripe, webhooks: real.webhooks }, baseUrl: "https://agent402.tools", storePath: STORE + ".real" });
  const forged = `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)},secret=whsec_****`;
  let msg = "";
  try { await subsReal.handleWebhook(Buffer.from("{}"), forged); } catch (e) { msg = String(e.message); }
  let libMsg = "";
  try { real.webhooks.constructEvent(Buffer.from("{}"), forged, SECRET); } catch (e) { libMsg = String(e.message); }
  ok(msg === "Webhook signature verification failed", `SECURITY: a refused signature answers a fixed message (${msg})`);
  ok(!msg.includes("ab9Z") && !/\d+ characters long|ends in/.test(msg), "SECURITY: the refusal carries no length or ending of the signing secret");
  ok(libMsg.length > 0, "control: the library itself refused the forged header");
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
}

// webhook lifecycle: subscription.updated then .deleted
// The period end rides on the subscription item (the pinned API's shape).
const evUpdated = JSON.stringify({ type: "customer.subscription.updated", data: { object: { id: "sub_1", customer: "cus_1", status: "active", metadata: { product: "domain-monitor", target: "example.com" }, items: { data: [{ id: "si_1", current_period_end: 1893456000 }] }, cancel_at_period_end: false } } });
await subs.handleWebhook(Buffer.from(evUpdated), "goodsig");
ok(subs.get("sub_1")?.currentPeriodEnd === 1893456000, "webhook updates the subscription period from the subscription item");
ok(subs.listActive("domain").some((x) => x.subId === "sub_1"), "listActive('domain') includes the active sub");

const evDeleted = JSON.stringify({ type: "customer.subscription.deleted", data: { object: { id: "sub_1", customer: "cus_1" } } });
await subs.handleWebhook(Buffer.from(evDeleted), "goodsig");
ok(subs.get("sub_1")?.status === "canceled", "webhook marks a deleted subscription canceled");
ok(subs.get("sub_1")?.email === null && subs.get("sub_1")?.target === "example.com", "...and deletes its email (kept for the life of the subscription only); the rest of the record stays");
ok(!subs.listActive("domain").some((x) => x.subId === "sub_1"), "a canceled sub is no longer active");

// SECURITY: the thanks page (recordFromSession) must not re-activate a canceled
// subscription - the Checkout Session is paid forever, the Subscription is not.
stripe._subStatus = { sub_1: "canceled" };
const again = await subs.recordFromSession("cs_paid");
ok(again.status === "canceled" && subs.get("sub_1")?.status === "canceled" && !subs.listActive("domain").some((x) => x.subId === "sub_1"), "SECURITY: reloading the thanks page after cancellation does NOT re-activate the subscription");
// ...nor does a replayed/late checkout.session.completed webhook.
const evCompleted = JSON.stringify({ type: "checkout.session.completed", data: { object: { id: "cs_paid", mode: "subscription", subscription: "sub_1", customer: "cus_1", metadata: { product: "domain-monitor", target: "example.com" } } } });
await subs.handleWebhook(Buffer.from(evCompleted), "goodsig");
ok(subs.get("sub_1")?.status === "canceled", "SECURITY: a replayed checkout.session.completed does not overwrite a terminal status");
{
  const evMail = JSON.stringify({ type: "checkout.session.completed", data: { object: { id: "cs_paid", mode: "subscription", subscription: "sub_1", customer: "cus_1", customer_details: { email: "back@x.com" }, metadata: { product: "domain-monitor", target: "example.com" } } } });
  await subs.handleWebhook(Buffer.from(evMail), "goodsig");
  ok(subs.get("sub_1")?.email === null, "...nor puts the email of a canceled subscription back");
}
// When the live status read FAILS, an existing record keeps its status; a first
// provisioning still assumes active (the session itself is verified paid).
stripe.subscriptions.retrieve = async () => { throw new Error("stripe down"); };
ok((await subs.recordFromSession("cs_paid")).status === "canceled", "status-read failure keeps the existing (canceled) status");
ok(!(await subs.createCheckout("constructor", "x").catch((e) => e)).url, "an inherited-property product key is refused");

// refreshStatus: the scheduler's pre-run check reads Stripe's current status.
stripe.subscriptions.retrieve = async (id) => ({ id, status: "past_due", items: { data: [{ id: "si_1", current_period_end: 1900000000 }] } });
ok((await subs.refreshStatus("sub_1")) === "past_due" && subs.get("sub_1")?.status === "past_due" && subs.get("sub_1")?.currentPeriodEnd === 1900000000, "refreshStatus stores Stripe's current status and period (a lapsed card stops fulfillment even without a webhook)");
stripe.subscriptions.retrieve = async () => { throw new Error("down"); };
ok((await subs.refreshStatus("sub_1")) === null, "refreshStatus returns null when Stripe is unreadable (caller decides)");

// invoice.paid -> accounting hook (recurring revenue is recorded)
const evInv = JSON.stringify({ type: "invoice.paid", data: { object: { id: "in_1", subscription: "sub_1", customer: "cus_1", amount_paid: 900 } } });
await subs.handleWebhook(Buffer.from(evInv), "goodsig");
ok(invoices.length === 1 && invoices[0].amountUsd === 9 && invoices[0].product === "domain-monitor" && invoices[0].invoiceId === "in_1", "a paid invoice reaches the accounting hook with product + amount");

// Webhook receipt tally: the only on-server evidence that Stripe is delivering.
{
  const w = subs.webhookStats();
  ok(w.configured === true && w.received === w.verified + w.rejected + w.unconfigured, `tally reconciles: received ${w.received} = verified ${w.verified} + rejected ${w.rejected} + unconfigured ${w.unconfigured}`);
  ok(w.rejected >= 1 && w.lastRejectReason === "bad-signature" && w.unconfigured >= 1, "bad signature and missing secret are counted separately, with the reason");
  ok(w.byType["invoice.paid"] === 1 && w.byType["customer.subscription.updated"] >= 1 && w.lastType === "invoice.paid" && typeof w.lastAt === "string", "verified events are counted by type and stamp lastAt/lastType");
  w.byType.forged = 99; w.received = 0;
  ok(subs.webhookStats().received > 0 && !subs.webhookStats().byType.forged, "webhookStats returns a snapshot, not the live tally");
  // Persisted: a fresh engine on the same store path reads the same counts (a deploy must not reset it to zero).
  const again = createStripeSubscriptions({ stripe, baseUrl: "https://example.test", storePath: STORE, onInvoicePaid: () => {} });
  const w2 = again.webhookStats();
  ok(w2.received === subs.webhookStats().received && w2.byType["invoice.paid"] === 1, "the tally survives a process restart (persisted beside the store)");
  try { rmSync(STORE + ".webhooks.json"); } catch { /* ignore */ }
}

// The same invoice delivered again after a restart (a fresh instance on the
// same store remembers no event ids) books no second sale; a new one does.
{
  const after = [];
  const restarted = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: STORE, onInvoicePaid: (i) => after.push(i) });
  await restarted.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_re_1", type: "invoice.paid", data: { object: { id: "in_1", subscription: "sub_1", customer: "cus_1", amount_paid: 900 } } })), "goodsig");
  ok(after.length === 0, `a redelivered invoice after a restart books nothing (${after.length})`);
  await restarted.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_re_2", type: "invoice.paid", data: { object: { id: "in_2", subscription: "sub_1", customer: "cus_1", amount_paid: 900 } } })), "goodsig");
  ok(after.length === 1 && after[0].invoiceId === "in_2", "...and the next invoice is booked");
}

// A disputed subscription payment stops its fulfillment: the invoice's
// PaymentIntent is remembered when it is paid, the dispute marks the record,
// listActive drops it, and a status webhook does not bring it back. A refund
// reaches the clawback hook with what was refunded and whether all of it.
{
  const reversed = [];
  const closed = [];
  const refundEvents = [];
  let refundHookThrows = false;
  const dsubs = createStripeSubscriptions({ stripe: chargesAsTold(stripe), baseUrl: "https://agent402.tools", storePath: STORE, onInvoicePaid: () => {}, onChargeReversed: (pi, type, reversal) => reversed.push({ pi, type, reversal }), onDisputeClosed: (pi, o) => closed.push({ pi, ...o }),
    onRefundUpdated: (r) => { if (refundHookThrows) throw new Error("store down"); refundEvents.push(r); } });
  await dsubs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_d0", type: "customer.subscription.updated", data: { object: { id: "sub_1", customer: "cus_1", status: "active", metadata: { product: "domain-monitor", target: "example.com" }, items: { data: [{ current_period_end: 1893456000 }] } } } })), "goodsig");
  await dsubs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_d1", type: "invoice.paid", data: { object: { id: "in_9", subscription: "sub_1", customer: "cus_1", amount_paid: 900, payments: { data: [{ payment: { payment_intent: "pi_in9" } }] } } } })), "goodsig");
  ok(dsubs.get("sub_1")?.lastPaymentIntent === "pi_in9" && dsubs.listActive("domain").some((x) => x.subId === "sub_1"), "a paid invoice records the PaymentIntent it was paid with; the subscription is active");
  await dsubs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_d2", type: "charge.dispute.created", data: { object: { id: "dp_1", charge: "ch_9", payment_intent: "pi_in9", amount: 900 } } })), "goodsig");
  ok(dsubs.get("sub_1")?.disputed === true && !dsubs.listActive("domain").some((x) => x.subId === "sub_1"), "a dispute on that payment marks the subscription and listActive drops it");
  ok(reversed.length === 1 && reversed[0].pi === "pi_in9" && reversed[0].type === "charge.dispute.created" && reversed[0].reversal.fullyRefunded === true, "the dispute still reaches the clawback hook");
  await dsubs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_d3", type: "customer.subscription.updated", data: { object: { id: "sub_1", customer: "cus_1", status: "active", metadata: { product: "domain-monitor", target: "example.com" } } } })), "goodsig");
  ok(dsubs.get("sub_1")?.status === "active" && !dsubs.listActive("domain").some((x) => x.subId === "sub_1"), "a later active status does not resume a disputed subscription");
  ok(dsubs.listDisputed().some((d) => d.subId === "sub_1" && d.lastPaymentIntent === "pi_in9" && d.disputeOutcome === null), "the operator list names the held subscription and its payment");
  // The dispute closes. Lost: the hold stays and the outcome is noted. Won:
  // the hold ends, the subscription runs again, and the hook hears it so the
  // credits key the dispute disabled can be enabled again.
  await dsubs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_d5", type: "charge.dispute.closed", data: { object: { id: "dp_1", charge: "ch_9", payment_intent: "pi_in9", status: "lost" } } })), "goodsig");
  ok(dsubs.get("sub_1")?.disputed === true && dsubs.get("sub_1").disputeOutcome === "lost" && !dsubs.listActive("domain").some((x) => x.subId === "sub_1") && dsubs.listDisputed().some((d) => d.subId === "sub_1" && d.disputeOutcome === "lost"), "a dispute lost leaves the hold; the operator list carries the outcome");
  ok(closed.length === 1 && closed[0].pi === "pi_in9" && closed[0].won === false && closed[0].status === "lost", "the hook hears a lost dispute as not won");
  await dsubs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_d6", type: "charge.dispute.closed", data: { object: { id: "dp_1", charge: "ch_9", payment_intent: "pi_in9", status: "won" } } })), "goodsig");
  ok(dsubs.get("sub_1")?.disputed === false && dsubs.get("sub_1").disputeOutcome === "won" && dsubs.listActive("domain").some((x) => x.subId === "sub_1") && dsubs.listDisputed().length === 0, "a dispute won ends the hold: the subscription is fulfilled again and leaves the operator list");
  ok(closed.length === 2 && closed[1].pi === "pi_in9" && closed[1].won === true, "the hook hears the win");
  // An inquiry closed without a chargeback (warning_closed) is a withdrawal: the same release.
  await dsubs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_d7", type: "charge.dispute.created", data: { object: { id: "dp_2", charge: "ch_9", payment_intent: "pi_in9", amount: 900 } } })), "goodsig");
  ok(dsubs.get("sub_1")?.disputed === true && !dsubs.listActive("domain").some((x) => x.subId === "sub_1"), "a second dispute on the payment holds it again");
  await dsubs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_d8", type: "charge.dispute.closed", data: { object: { id: "dp_2", charge: "ch_9", payment_intent: "pi_in9", status: "warning_closed" } } })), "goodsig");
  ok(dsubs.get("sub_1")?.disputed === false && dsubs.listActive("domain").some((x) => x.subId === "sub_1") && closed.length === 3 && closed[2].won === true && closed[2].status === "warning_closed", "an inquiry closed without a chargeback releases the hold too");
  await dsubs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_d9", type: "charge.dispute.closed", data: { object: { id: "dp_x", charge: "ch_other", payment_intent: "pi_other", status: "won" } } })), "goodsig");
  ok(closed.length === 4 && dsubs.listDisputed().length === 0 && dsubs.get("sub_1")?.disputed === false, "a closed dispute on an unknown payment changes no record (the hook still hears it)");
  await dsubs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_d4", type: "charge.refunded", data: { object: { id: "ch_5", payment_intent: "pi_pack", amount: 10000, amount_refunded: 2500, refunded: false } } })), "goodsig");
  ok(reversed.length === 3 && reversed[2].pi === "pi_pack" && reversed[2].reversal.amountRefundedCents === 2500 && reversed[2].reversal.fullyRefunded === false, "a partial refund reaches the clawback hook with its amount and that it is partial");
  // A refund's own status events reach the refund hook (credits settle a
  // refund sent on request by them); a bad signature never does, a repeat is
  // dropped, and a hook that throws leaves the event unacknowledged (503) so
  // Stripe's retry applies it.
  const refundEvt = (id, type, status) => Buffer.from(JSON.stringify({ id, type, data: { object: { id: "re_9", object: "refund", payment_intent: "pi_pack", amount: 500, status, metadata: { credits_refund_request: "k_1" } } } }));
  for (const [i, [type, status]] of [["refund.updated", "succeeded"], ["refund.failed", "failed"], ["charge.refund.updated", "canceled"]].entries()) {
    await dsubs.handleWebhook(refundEvt(`evt_r${i}`, type, status), "goodsig");
    ok(refundEvents.length === i + 1 && refundEvents[i].id === "re_9" && refundEvents[i].status === status, `${type} (${status}) reaches the refund hook`);
  }
  await dsubs.handleWebhook(refundEvt("evt_r0", "refund.updated", "succeeded"), "goodsig");
  ok(refundEvents.length === 3, "a repeated delivery of the same event does not reach the hook again");
  let badSig = null;
  try { await dsubs.handleWebhook(refundEvt("evt_rbad", "refund.failed", "failed"), "badsig"); } catch (e) { badSig = e; }
  ok(badSig?.statusCode === 400 && refundEvents.length === 3, "a refund event with a bad signature is refused and reaches no hook");
  refundHookThrows = true;
  let unacked = null;
  try { await dsubs.handleWebhook(refundEvt("evt_r9", "refund.failed", "failed"), "goodsig"); } catch (e) { unacked = e; }
  refundHookThrows = false;
  ok(unacked?.statusCode === 503, "a refund hook that throws leaves the event unacknowledged (503)");
  await dsubs.handleWebhook(refundEvt("evt_r9", "refund.failed", "failed"), "goodsig");
  ok(refundEvents.length === 4 && refundEvents[3].status === "failed", "...and Stripe's retry of it reaches the hook");
}

// Every record carries its id: one created by a webhook alone (the thanks
// page never loaded) has it, and a stored record without one takes it from
// its key on load, while a record that has it loads byte for byte unchanged.
{
  const { writeFileSync, readFileSync, statSync } = await import("node:fs");
  const P = join("/tmp", `test-subs-id-${process.pid}.json`);
  try { rmSync(P); } catch { /* first run */ }
  const ws = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: P });
  let into = ws; // the instance the next event is delivered to
  const send = (id, type, obj, created) => into.handleWebhook(Buffer.from(JSON.stringify({ id, type, ...(created ? { created } : {}), data: { object: obj } })), "goodsig");
  await send("evt_w1", "checkout.session.completed", { mode: "subscription", subscription: "sub_w1", customer: "cus_w1", customer_details: { email: "w1@x.com" }, metadata: { product: "domain-monitor", target: "w1.com" } });
  await send("evt_w2", "customer.subscription.created", { id: "sub_w2", customer: "cus_w2", status: "active", metadata: { product: "domain-monitor", target: "w2.com" } });
  const onDisk = JSON.parse(readFileSync(P, "utf8"));
  ok(onDisk.sub_w1?.subId === "sub_w1" && onDisk.sub_w2?.subId === "sub_w2", "a record created by a webhook alone is stored with its subId");
  ok(ws.listActive("domain").map((r) => r.subId).sort().join() === "sub_w1,sub_w2", "listActive names each webhook-only subscription by its own id");

  // Backfill: a legacy record without the id; a current one with it.
  const legacy = { sub_old: { status: "active", product: "domain-monitor", target: "old.com", customer: "cus_old" }, sub_new: { subId: "sub_new", status: "active", product: "domain-monitor", target: "new.com", customer: "cus_new", updatedAt: "2026-11-01T00:00:00.000Z" } };
  writeFileSync(P, JSON.stringify(legacy));
  const before = readFileSync(P, "utf8"), mtime = statSync(P).mtimeMs;
  const lb = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: P });
  ok(lb.get("sub_old")?.subId === "sub_old" && lb.listActive("domain").every((r) => typeof r.subId === "string"), "a stored record without a subId takes it from its key on load");
  ok(JSON.stringify(lb.get("sub_new")) === JSON.stringify(legacy.sub_new), "a record that has its subId loads unchanged");
  ok(readFileSync(P, "utf8") === before && statSync(P).mtimeMs === mtime, "loading writes nothing (the backfill is in memory; the next write carries the id)");
  into = lb;

  // Status events out of order: a late update created before the
  // cancellation does not reactivate the subscription.
  await send("evt_o1", "customer.subscription.deleted", { id: "sub_new" }, 2_000_000_200);
  await send("evt_o2", "customer.subscription.updated", { id: "sub_new", customer: "cus_new", status: "active", metadata: {} }, 2_000_000_100);
  ok(lb.get("sub_new")?.status === "canceled" && !lb.listActive("domain").some((r) => r.subId === "sub_new"), "a status event older than the cancellation does not reactivate it");
  await send("evt_o3", "customer.subscription.updated", { id: "sub_old", customer: "cus_old", status: "past_due", metadata: {} }, 2_000_000_300);
  await send("evt_o4", "customer.subscription.updated", { id: "sub_old", customer: "cus_old", status: "active", metadata: {} }, 2_000_000_400);
  ok(lb.get("sub_old")?.status === "active", "a newer status event applies");
  // Canceled by an update event or a live read (not the deleted event): the email goes too.
  await send("evt_c0", "checkout.session.completed", { mode: "subscription", subscription: "sub_cu", customer: "cus_cu", customer_details: { email: "cu@x.com" }, metadata: { product: "domain-monitor", target: "cu.com" } });
  await send("evt_c1", "checkout.session.completed", { mode: "subscription", subscription: "sub_cr", customer: "cus_cr", customer_details: { email: "cr@x.com" }, metadata: { product: "domain-monitor", target: "cr.com" } });
  ok(lb.get("sub_cu")?.email === "cu@x.com" && lb.get("sub_cr")?.email === "cr@x.com", "setup: both subscriptions keep their email while live");
  await send("evt_c2", "customer.subscription.updated", { id: "sub_cu", customer: "cus_cu", status: "past_due", metadata: {} }, 2_000_000_500);
  ok(lb.get("sub_cu")?.email === "cu@x.com", "control: a non-canceled update keeps the email");
  await send("evt_c3", "customer.subscription.updated", { id: "sub_cu", customer: "cus_cu", status: "canceled", metadata: {} }, 2_000_000_600);
  ok(lb.get("sub_cu")?.status === "canceled" && lb.get("sub_cu")?.email === null, "an update that cancels the subscription deletes its email");
  {
    const rb = stripe.subscriptions.retrieve;
    stripe.subscriptions.retrieve = async (id) => ({ id, status: "canceled", items: { data: [] } });
    ok((await lb.refreshStatus("sub_cr")) === "canceled" && lb.get("sub_cr")?.email === null, "a live read that finds it canceled deletes its email");
    stripe.subscriptions.retrieve = rb;
  }

  // A live read, then a status update whose created time (Stripe's clock)
  // is 30 s behind ours: the update applies, so the paid run stops.
  await send("evt_s0", "customer.subscription.created", { id: "sub_skew", customer: "cus_skew", status: "active", metadata: { product: "domain-monitor", target: "skew.com" } });
  const retrieveBefore = stripe.subscriptions.retrieve;
  stripe.subscriptions.retrieve = async (id) => ({ id, status: "active", items: { data: [{ id: "si_s", current_period_end: 1900000000 }] } });
  ok((await lb.refreshStatus("sub_skew")) === "active", "setup: a live read stores active");
  stripe.subscriptions.retrieve = retrieveBefore;
  await send("evt_s1", "customer.subscription.updated", { id: "sub_skew", customer: "cus_skew", status: "unpaid", metadata: {} }, Math.floor(Date.now() / 1000) - 30);
  ok(lb.get("sub_skew")?.status === "unpaid", "a status update stamped 30 s behind our clock still applies after a live read (the read is stamped LIVE_READ_SKEW_S early)");
  // The thanks page's live read (recordFromSession) is stamped the same way.
  sessions.cs_skew2 = { id: "cs_skew2", mode: "subscription", payment_status: "paid", status: "complete", subscription: "sub_skew2", customer: "cus_skew2", customer_details: { email: "s2@x.com" }, metadata: { product: "domain-monitor", target: "skew2.com" } };
  const retrieveKeep = stripe.subscriptions.retrieve;
  stripe.subscriptions.retrieve = async (id) => ({ id, status: "active" });
  ok((await lb.recordFromSession("cs_skew2")).status === "active" && Number(lb.get("sub_skew2")?.statusEventAt) > 0, "setup: the thanks page provisions from a live read, which stamps the record");
  stripe.subscriptions.retrieve = retrieveKeep;
  await send("evt_s2", "customer.subscription.updated", { id: "sub_skew2", customer: "cus_skew2", status: "unpaid", metadata: {} }, Math.floor(Date.now() / 1000) - 30);
  ok(lb.get("sub_skew2")?.status === "unpaid", "a status update stamped 30 s behind our clock still applies after the thanks page's live read");

  // A dispute on an earlier month's payment, after a later invoice was paid,
  // still finds the subscription (by payment, or by charge).
  await send("evt_p1", "invoice.paid", { id: "in_m1", subscription: "sub_old", customer: "cus_old", amount_paid: 500, payment_intent: "pi_m1", charge: "ch_m1" });
  await send("evt_p2", "invoice.paid", { id: "in_m2", subscription: "sub_old", customer: "cus_old", amount_paid: 500, payment_intent: "pi_m2", charge: "ch_m2" });
  await send("evt_p3", "charge.dispute.created", { id: "dp_m1", payment_intent: "pi_m1" });
  ok(lb.get("sub_old")?.disputed === true && !lb.listActive("domain").some((r) => r.subId === "sub_old"), "a dispute on an earlier month's payment holds the subscription");
  await send("evt_p4", "charge.dispute.closed", { id: "dp_m1", payment_intent: "pi_m1", status: "won" });
  await send("evt_p5", "charge.dispute.created", { id: "dp_m2", charge: "ch_m1" });
  ok(lb.get("sub_old")?.disputed === true, "a dispute naming only the earlier charge holds it too");
  try { rmSync(P); } catch { /* ignore */ }
}

// Events as the pinned version sends them: a paid invoice names no payment, a
// dispute and a refund name no invoice. The webhook reads which invoice the
// payment paid (GET /v1/invoice_payments), so the monitor and its sale are found.
{
  const { stripeInvoices } = await import("./lib/stripe-invoices.js");
  const P2 = join("/tmp", `test-subs-invpay-${process.pid}.json`);
  const world = (file) => {
    const w = { reads: [], hooks: [], fault: null };
    const paid = stripeInvoices({ in_a1: { amount_paid: 500, payment_intent: "pi_a1" }, in_a2: { amount_paid: 500, payments: [{ pi: "pi_a2_never", cents: 500, status: "canceled" }, { pi: "pi_a2", cents: 500 }] }, in_b1: { amount_paid: 500, payment_intent: "pi_b1" } }, { reads: w.reads });
    const list = paid.invoicePayments.list;
    paid.invoicePayments.list = async (q) => { if (w.fault) { w.reads.push({ list: q }); throw w.fault; } return list(q); };
    w.subs = createStripeSubscriptions({ stripe: chargesAsTold({ ...stripe, ...paid }), baseUrl: "https://agent402.tools", storePath: file, onChargeReversed: async (pi, type, r) => { w.hooks.push([type, pi, r.invoiceIds]); }, onDisputeClosed: async (pi, o) => { w.hooks.push(["closed", pi, o.invoiceIds]); } });
    w.send = (id, type, object) => w.subs.handleWebhook(Buffer.from(JSON.stringify({ id, object: "event", type, data: { object } })), "goodsig").then(() => 200, (e) => e.statusCode);
    w.paid = async (tag) => {
      for (const s of ["a", "b"]) await w.send(`evt_ip_${tag}_s${s}`, "customer.subscription.created", { id: `sub_${s}`, object: "subscription", customer: `cus_${s}`, status: "active", metadata: { product: "domain-monitor", target: `${s}.example` }, items: { data: [{ current_period_end: 1893456000 }] } });
      for (const id of ["in_a1", "in_a2", "in_b1"]) await w.send(`evt_ip_${tag}_${id}`, "invoice.paid", { id, object: "invoice", customer: "cus_x", amount_paid: 500, status: "paid", billing_reason: "subscription_cycle", parent: { type: "subscription_details", subscription_details: { subscription: `sub_${id[3]}`, metadata: {} } } });
    };
    w.held = (s) => w.subs.get(`sub_${s}`)?.disputed === true && !w.subs.listActive("domain").some((r) => r.subId === `sub_${s}`) && w.subs.listDisputed().some((r) => r.subId === `sub_${s}`);
    return w;
  };
  const dispute = (id, pi, more = {}) => ({ id, object: "dispute", amount: 500, charge: "ch_x", payment_intent: pi, status: "needs_response", ...more });
  const w = world(P2); await w.paid("1");
  ok(!w.subs.get("sub_a").lastPaymentIntent && w.reads.length === 0, "control: a paid invoice's event names no payment, and none is read for it");
  ok(await w.send("evt_ip_d1", "charge.dispute.created", dispute("dp_a", "pi_a2")) === 200 && w.held("a") && !w.held("b"), "a dispute on a monitor's payment holds that monitor, and only that one");
  ok(JSON.stringify(w.hooks.at(-1)) === JSON.stringify(["charge.dispute.created", "pi_a2", ["in_a2"]]), "the sale ledger's hook is told which invoice it paid");
  ok(w.reads.length === 1 && w.reads[0].list.payment.type === "payment_intent" && w.reads[0].list.payment.payment_intent === "pi_a2", "one read, by the payment");
  ok(w.subs.listDisputed()[0]?.lastPaymentIntent === "pi_a2", "the operator's list names the payment");
  ok(await w.send("evt_ip_d2", "charge.dispute.closed", dispute("dp_a", "pi_a2", { status: "won" })) === 200 && w.subs.get("sub_a").disputed === false && w.subs.listActive("domain").length === 2 && w.reads.length === 1 && w.hooks.at(-1)[2][0] === "in_a2", "won: the monitor runs again, without another read");
  ok(await w.send("evt_ip_d3", "charge.dispute.created", dispute("dp_a1", "pi_a1")) === 200 && w.held("a"), "a dispute on an earlier month's payment finds the monitor too");
  await w.send("evt_ip_r1", "charge.refunded", { id: "ch_b", object: "charge", payment_intent: "pi_b1", amount: 500, amount_refunded: 500, refunded: true });
  ok(JSON.stringify(w.hooks.at(-1)) === JSON.stringify(["charge.refunded", "pi_b1", ["in_b1"]]), "a refund names its invoice to the sale ledger");
  await w.send("evt_ip_r2", "charge.refunded", { id: "ch_p", object: "charge", payment_intent: "pi_pack9", amount: 2000, amount_refunded: 500, refunded: false });
  ok(JSON.stringify(w.hooks.at(-1)) === JSON.stringify(["charge.refunded", "pi_pack9", []]), "a credit pack's refund names none");

  // Stripe cannot be read: the hooks run, and the event is asked for again.
  const v = world(`${P2}.v`); await v.paid("2"); v.fault = Object.assign(new Error("unavailable"), { statusCode: 503 });
  const quiet = console.error; console.error = () => {};
  ok(await v.send("evt_ip_v1", "charge.dispute.created", dispute("dp_v", "pi_b1")) === 503 && v.hooks.length === 1 && !v.held("b"), "the read failed: the credits hook still ran, and the event is not acknowledged");
  v.fault = null;
  ok(await v.send("evt_ip_v1", "charge.dispute.created", dispute("dp_v", "pi_b1")) === 200 && v.held("b"), "sent again, it holds the monitor");
  v.fault = Object.assign(new Error("no permission"), { statusCode: 403 });
  ok(await v.send("evt_ip_v2", "charge.dispute.created", dispute("dp_v2", "pi_a1")) === 200 && v.hooks.length === 3 && !v.held("a"), "a read our key may not make is acknowledged: the hooks are never kept from an event by it");
  const kept = await v.subs.listUnread();
  ok(kept.length === 1 && kept[0].id === "dp_v2" && kept[0].payment === "pi_a1" && kept[0].why === "stripe_403" && kept[0].tries === 1, "and it is kept as not known, never taken as a payment for no monitor");
  await v.subs.rereadUnread(); ok((await v.subs.listUnread())[0]?.tries === 2 && !v.held("a"), "read again, still refused: it stays on the list");
  v.fault = null; await v.subs.rereadUnread(); await v.subs.rereadUnread();
  ok(v.held("a") && (await v.subs.listUnread()).length === 0, "once the read goes through, the monitor is held and the list is empty");
  // The start and the close of a dispute, both told while the read is refused.
  for (const [status, held] of [["lost", true], ["won", false]]) {
    const u = world(`${P2}.u${status}`); await u.paid(`u${status}`); u.fault = Object.assign(new Error("no permission"), { statusCode: 403 });
    await u.send(`evt_ip_u1${status}`, "charge.dispute.created", dispute("dp_u", "pi_a2")); await u.send(`evt_ip_u2${status}`, "charge.dispute.closed", dispute("dp_u", "pi_a2", { status }));
    const n = (await u.subs.listUnread()).length; u.fault = null; await u.subs.rereadUnread();
    ok(n === 1 && u.held("a") === held && u.subs.get("sub_a").disputeOutcome === status && (await u.subs.listUnread()).length === 0, `both events of a dispute that was ${status} are applied in order once it can be read`);
    // Another payment's answer, a dropped line, an empty shape: none reads as "no monitor".
    u.fault = Object.assign(new Error("socket hang up"), { type: "StripeConnectionError" });
    ok(await u.send(`evt_ip_u3${status}`, "charge.dispute.created", dispute("dp_u3", "pi_b1")) === 503 && (await u.subs.listUnread())[0]?.payment === "pi_b1", "a lost connection: sent again by Stripe, and on the list meanwhile");
    u.fault = null; ok(await u.send(`evt_ip_u3${status}`, "charge.dispute.created", dispute("dp_u3", "pi_b1")) === 200 && u.held("b") && (await u.subs.listUnread()).length === 0, "delivered again, it is matched and leaves the list");
    for (const x of ["", ".webhooks.json", ".unread.json"]) try { rmSync(`${P2}.u${status}${x}`); } catch { /* ignore */ }
  }
  // A dispute's close whose invoice cannot be read is asked for again, and one kept before its start came is applied after it.
  {
    const u = world(`${P2}.uc`); await u.paid("uc");
    await u.send("evt_ip_c1", "charge.dispute.created", dispute("dp_c1", "pi_a1")); const was = u.held("a");
    u.fault = Object.assign(new Error("unavailable"), { statusCode: 503 });
    const code = await u.send("evt_ip_c2", "charge.dispute.closed", dispute("dp_c2", "pi_b1", { status: "won" })); u.fault = null;
    const again = await u.send("evt_ip_c2", "charge.dispute.closed", dispute("dp_c2", "pi_b1", { status: "won" }));
    ok(was && code === 503 && again === 200 && (await u.subs.listUnread()).length === 0, `a close whose invoice is not read is not acknowledged, and is once it is (${code}, ${again})`);
    u.fault = Object.assign(new Error("no permission"), { statusCode: 403 });
    await u.send("evt_ip_c3", "charge.dispute.closed", dispute("dp_c3", "pi_a2", { status: "won" })); u.fault = null;
    await u.send("evt_ip_c4", "charge.dispute.closed", dispute("dp_c1", "pi_a1", { status: "won" })); const free = !u.held("a");
    await u.send("evt_ip_c5", "charge.dispute.created", dispute("dp_c3", "pi_a2"));
    ok(free && !u.held("a") && u.subs.get("sub_a").disputeOutcome === "won" && (await u.subs.listUnread()).length === 0, "a dispute won before its start arrived holds nothing when the start comes");
    for (const x of ["", ".webhooks.json", ".unread.json"]) try { rmSync(`${P2}.uc${x}`); } catch { /* ignore */ }
  }
  // A refund's event is applied as its charge stands now, on every delivery and every reading of a kept one.
  {
    const r = world(`${P2}.r`); await r.paid("r"); const seen = [], charge = { v: null }, refused = () => Object.assign(new Error("no permission"), { statusCode: 403 });
    const subs = createStripeSubscriptions({ stripe: { ...stripe, invoicePayments: { list: async () => { if (r.fault) throw r.fault; return { data: [{ id: "inpay_b", object: "invoice_payment", invoice: "in_b1", status: "paid", amount_paid: 500, payment: { type: "payment_intent", payment_intent: "pi_b1" } }], has_more: false }; } }, charges: { retrieve: async (id) => { if (charge.v instanceof Error) throw charge.v; return { id, object: "charge", ...charge.v }; } }, refunds: { list: async () => ({ data: [], has_more: false }) } }, baseUrl: "https://agent402.tools", storePath: `${P2}.r2`, onChargeReversed: async (pi, type, x) => { seen.push([x.amountRefundedCents, x.fullyRefunded, x.invoiceIds.join()].join("|")); } });
    const old = (n) => ({ id: `ch_${n}`, object: "charge", payment_intent: "pi_b1", amount: 500, amount_refunded: 500, refunded: true });
    const send = (id, o) => subs.handleWebhook(Buffer.from(JSON.stringify({ id, object: "event", type: "charge.refunded", data: { object: o } })), "goodsig").then(() => 200, (e) => e.statusCode);
    const keep = async (n) => { r.fault = refused(); charge.v = old(n); const c = await send(`evt_r_${n}`, old(n)); seen.length = 0; r.fault = null; return c === 200 && (await subs.listUnread()).length === 1; };
    for (const [n, now, want] of [["whole", { amount: 500, amount_refunded: 500, refunded: true }, "500|true|in_b1"], ["part", { amount: 500, amount_refunded: 200, refunded: false }, "200|false|in_b1"], ["none", { amount: 500, amount_refunded: 0, refunded: false }, ""]]) {
      const k = await keep(n); charge.v = now; await subs.rereadUnread();
      ok(k && seen.join() === want && (await subs.listUnread()).length === 0, `a kept refund is applied as its charge stands now, and leaves the list (${n}: ${seen.join() || "nothing applied"})`);
    }
    for (const [n, bad] of [["refused", refused()], ["down", Object.assign(new Error("unavailable"), { statusCode: 503 })], ["shape", { amount: 500 }], ["another", { id: "ch_other", amount: 500, amount_refunded: 0 }]]) {
      const k = await keep(n); charge.v = bad; await subs.rereadUnread();
      const row = (await subs.listUnread())[0];
      ok(k && seen.length === 0 && row?.id === `ch_${n}` && row.tries === 2, `with its charge unread nothing is applied and it stays kept (${n}: ${row?.why})`);
      ok(await send(`evt_r_${n}2`, old(n)) === 503 && seen.length === 0 && (await subs.listUnread()).length === 1, `...and the same when the event is sent again (${n})`);
      charge.v = { amount: 500, amount_refunded: 0, refunded: false };
      ok(await send(`evt_r_${n}3`, old(n)) === 200 && seen.length === 0 && (await subs.listUnread()).length === 0, `...until the charge is read: a refund that failed since applies nothing (${n})`);
    }
    seen.length = 0; charge.v = refused();
    ok(await send("evt_r_first", old("first")) === 503 && seen.length === 0 && (await subs.listUnread())[0]?.id === "ch_first", "a first delivery whose charge is not read applies nothing, is kept, and is asked for again");
    charge.v = { amount: 500, amount_refunded: 200, refunded: false };
    ok(await send("evt_r_first", old("first")) === 200 && seen.join() === "200|false|in_b1" && (await subs.listUnread()).length === 0, "...and sent again it applies what the charge shows, not what the event says");
    // One whose charge is never read is told to the operator once, after a day; it stays kept, and holds up no other.
    {
      const { readFileSync, writeFileSync } = await import("node:fs");
      const { unreadReversalMail, sendUnreadReversalNotice } = await import("../src/unread-reversal-notice.js");
      const file = `${P2}.r3`, asked = [], told = []; let answer = false;
      const s3 = createStripeSubscriptions({ stripe: { ...stripe, invoicePayments: { list: async () => ({ data: [], has_more: false }) }, refunds: { list: async () => ({ data: [], has_more: false }) }, charges: { retrieve: async (id) => { asked.push(id); if (id === "ch_never" || !world.mended) throw refused(); return { ...old("later"), id }; } } }, baseUrl: "https://agent402.tools", storePath: file, onChargeReversed: async (pi, t, x) => { seen.push(x.amountRefundedCents); }, onUnreadLong: async (rows) => { told.push(rows); return answer; } });
      const say = (n) => s3.handleWebhook(Buffer.from(JSON.stringify({ id: `evt_long_${n}`, object: "event", type: "charge.refunded", data: { object: old(n) } })), "goodsig").catch(() => {});
      const age = (h) => { const b = JSON.parse(readFileSync(`${file}.unread.json`, "utf8")); for (const x of Object.values(b)) x.since = new Date(Date.now() - h * 3_600_000).toISOString(); writeFileSync(`${file}.unread.json`, JSON.stringify(b)); };
      seen.length = 0;
      await say("never"); await s3.rereadUnread(); age(23); await s3.rereadUnread(); const early = told.length;
      age(25); await s3.rereadUnread(); const first = told.length; answer = true; await s3.rereadUnread(); const second = told.length;
      for (let i = 0; i < 5; i++) await s3.rereadUnread();
      ok(early === 0 && first === 1 && second === 2 && told.length === 2, `a kept refund is told after a day, again only because the first mail was not sent, then never (${early}, ${first}, ${second}, ${told.length})`);
      ok((await s3.listUnread()).length === 1 && seen.length === 0, "it stays kept, and its old total is never applied");
      await say("later"); world.mended = true; asked.length = 0; await s3.rereadUnread();
      ok(asked.join() === "ch_later,ch_never" && seen.join() === "500" && (await s3.listUnread()).map((x) => x.id).join() === "ch_never", `the least tried is read first, and is finished while the other stays (${asked})`);
      const mail = unreadReversalMail(told[1]), sent = [];
      ok(/could not be finished for over a day/.test(mail.text) && /stripe_403/.test(mail.text) && !/ch_never|pi_b1|\$|500/.test(mail.text + mail.subject + mail.html), "the mail says why, and names no payment and no amount");
      ok(await sendUnreadReversalNotice(told[1], { ours: () => false, mails: () => true, send: async (m) => { sent.push(m); return true; } }) === null && sent.length === 0 && await sendUnreadReversalNotice(told[1], { ours: () => true, mails: () => true, send: async (m) => { sent.push(m); return true; } }) === true && sent.length === 1, "a server that is not ours mails nothing");
      ok(/Nothing was applied from a refund event's own figures/.test(mail.text) && /a dispute's hooks have run with the amount its event names/.test(mail.text) && !/from an event's own figures/.test(mail.text), "the mail says only of refunds that nothing was applied from the event's figures");
      // Email is off on our own site on the day a row turns a day old: nothing is sent, the row is not marked as told,
      // and the mail goes with the first reading after email is back, once.
      {
        const f4 = `${P2}.r4`, mails = { on: false }, out = [];
        const notice = (rows) => sendUnreadReversalNotice(rows, { ours: () => true, mails: () => mails.on, send: async (m) => { out.push(m); return true; } });
        const s4 = createStripeSubscriptions({ stripe: { ...stripe, invoicePayments: { list: async () => ({ data: [], has_more: false }) }, refunds: { list: async () => ({ data: [], has_more: false }) }, charges: { retrieve: async () => { throw refused(); } } }, baseUrl: "https://agent402.tools", storePath: f4, onChargeReversed: async () => {}, onUnreadLong: notice });
        await s4.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_long_off", object: "event", type: "charge.refunded", data: { object: old("off") } })), "goodsig").catch(() => {});
        const b = JSON.parse(readFileSync(`${f4}.unread.json`, "utf8")); for (const x of Object.values(b)) x.since = new Date(Date.now() - 25 * 3_600_000).toISOString(); writeFileSync(`${f4}.unread.json`, JSON.stringify(b));
        const lines = []; const quietErr = console.error; console.error = (...a) => { lines.push(a.join(" ")); };
        await s4.rereadUnread(); await s4.rereadUnread();
        const whileOff = out.length, marked = Object.values(JSON.parse(readFileSync(`${f4}.unread.json`, "utf8"))).filter((x) => x.toldAt).length;
        mails.on = true; await s4.rereadUnread(); const first = out.length; await s4.rereadUnread(); await s4.rereadUnread();
        console.error = quietErr;
        ok(whileOff === 0 && marked === 0 && first === 1 && out.length === 1, `with email off that day nothing is marked as told, and the mail goes once email is back, once (${whileOff}, ${marked}, ${first}, ${out.length})`);
        ok(lines.filter((l) => /kept for over a day/.test(l)).length === 1, "the log line is written once for a row, however often its mail is tried");
        ok(await sendUnreadReversalNotice([{ since: "x" }], { ours: () => true, mails: () => false }) === false && await sendUnreadReversalNotice([], { ours: () => true, mails: () => true }) === null, "email off on our own site answers not sent; no rows, nothing to send");
        for (const x of ["", ".webhooks.json", ".unread.json"]) try { rmSync(f4 + x); } catch { /* ignore */ }
      }
      // By itself the notice decides whose server this is from BASE_URL: only our own site mails the operator.
      {
        const was = process.env.BASE_URL, out = [], opts = { mails: () => true, send: async (m) => { out.push(m); return true; } }, got = [];
        for (const base of ["https://staging.example.test", "", "https://agent402.tools.example.test", "https://agent402.tools"]) { process.env.BASE_URL = base; got.push(await sendUnreadReversalNotice(told[1], opts)); }
        if (was === undefined) delete process.env.BASE_URL; else process.env.BASE_URL = was;
        ok(got.join() === ",,,true" && out.length === 1, `left to itself, only a server whose BASE_URL is our own site mails the operator (${got.map(String)}; ${out.length} sent)`);
        // And the server hands the webhook that notice, so the day-old rows reach it.
        const server = serverSource();
        ok(/import \{ [^}]*\bsendUnreadReversalNotice\b[^}]* \} from "\.\/unread-reversal-notice\.js";/.test(server) && /createStripeSubscriptions\(\{[^]{0,6000}?\bonUnreadLong: sendUnreadReversalNotice,/.test(server), "the server gives the webhook the operator notice for rows kept over a day");
      }
      // Two events of one charge at once: the second waits for the first, so the older reading is never applied last.
      {
        const f5 = `${P2}.r5`, order = []; let reads = 0;
        const slowFirst = async (id) => { const mine = ++reads; if (mine === 1) await new Promise((r) => setTimeout(r, 150)); return { ...old("lane"), id, amount_refunded: mine === 1 ? 300 : 500, refunded: mine !== 1 }; };
        const s5 = createStripeSubscriptions({ stripe: { ...stripe, invoicePayments: { list: async () => ({ data: [], has_more: false }) }, refunds: { list: async () => ({ data: [], has_more: false }) }, charges: { retrieve: slowFirst } }, baseUrl: "https://agent402.tools", storePath: f5, onChargeReversed: async (pi, t, x) => { order.push(x.amountRefundedCents); } });
        const ev = (n) => s5.handleWebhook(Buffer.from(JSON.stringify({ id: `evt_lane_${n}`, object: "event", type: "charge.refunded", data: { object: old("lane") } })), "goodsig").catch(() => {});
        await Promise.all([ev(1), ev(2)]);
        ok(reads === 2 && order.join() === "300,500", `two events of one charge are read one after the other, so the newer reading is the last applied (${order}; ${reads} reads)`);
        // Control: two charges do not wait for each other.
        reads = 0; order.length = 0;
        const other = (n, id) => s5.handleWebhook(Buffer.from(JSON.stringify({ id: `evt_lane_o${n}`, object: "event", type: "charge.refunded", data: { object: { ...old(id), payment_intent: `pi_${id}` } } })), "goodsig").catch(() => {});
        await Promise.all([other(1, "laneA"), other(2, "laneB")]);
        ok(order.join() === "500,300", `control: another charge's event does not wait behind a slow one (${order})`);
        for (const x of ["", ".webhooks.json", ".unread.json"]) try { rmSync(f5 + x); } catch { /* ignore */ }
      }
      delete world.mended;
    }
    for (const x of ["", ".webhooks.json", ".unread.json"]) for (const f of [`${P2}.r`, `${P2}.r2`, `${P2}.r3`]) try { rmSync(f + x); } catch { /* ignore */ }
  }
  console.error = quiet;
  for (const f of [P2, `${P2}.v`]) for (const x of ["", ".webhooks.json", ".unread.json"]) try { rmSync(f + x); } catch { /* ignore */ }
}

// Signed receipts per paid period: the first invoice and each renewal, signed
// on invoice.paid with an amount paid, once per invoice; none for an invoice
// that paid nothing, none with signing off.
{
  const { generateKeyPairSync } = await import("node:crypto");
  const { loadReceiptKeys, createSubscriptionReceipt, verifyReceipt, SUBSCRIPTION_RECEIPT_PATHS } = await import("../src/receipt-signing.js");
  const { privateKey } = generateKeyPairSync("ed25519");
  const keys = loadReceiptKeys({ RECEIPT_SIGNING_KEY: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"), RECEIPT_SIGNING_KEY_ID: "t-card" });
  const RS = join("/tmp", `test-subs-rcpt-${process.pid}.json`);
  try { rmSync(RS); } catch { /* first run */ }
  let signOn = true;
  const calls = [];
  const rs = createStripeSubscriptions({
    stripe, baseUrl: "https://agent402.tools", storePath: RS, onInvoicePaid: () => {},
    signPeriod: (d) => { calls.push(d); return signOn ? createSubscriptionReceipt({ iss: "https://agent402.tools", ...d }, keys.signer) : createSubscriptionReceipt(d, null); },
  });
  stripe.subscriptions.retrieve = async (id) => ({ id, status: "active" });
  await rs.recordFromSession("cs_paid");
  const inv = (id, amount, evt) => Buffer.from(JSON.stringify({ id: evt, type: "invoice.paid", data: { object: { id, subscription: "sub_1", customer: "cus_1", amount_paid: amount } } }));
  await rs.handleWebhook(inv("in_r1", 500, "evt_rc1"), "goodsig");
  let kept = rs.get("sub_1").signedReceipts || [];
  const v = kept[0] ? verifyReceipt(kept[0].receipt, { keys: keys.keys, responseBody: kept[0].statement, request: { method: "POST", path: SUBSCRIPTION_RECEIPT_PATHS["card-subscription"], body: { product: "domain-monitor", target: "example.com", subscription: "sub_1" } } }) : {};
  ok(kept.length === 1 && v.valid === true && v.record.rail === "card-subscription" && v.record.settlement === "in_r1" && v.record.priceUsd === "5" && v.record.payer === null, `the first paid invoice is signed: rail, invoice, amount, no payer (${v.reason})`);
  const conf = await rs.recordFromSession("cs_paid");
  ok(conf.signedReceipts?.length === 1 && conf.signedReceipts[0].receipt === kept[0].receipt && conf.signedReceipts[0].statement === kept[0].statement, "the confirmation read returns the receipt with its period statement");
  await rs.handleWebhook(inv("in_r1", 500, "evt_rc1b"), "goodsig");
  ok(rs.get("sub_1").signedReceipts.length === 1, "a redelivered invoice keeps the one receipt");
  await rs.handleWebhook(inv("in_r2", 500, "evt_rc2"), "goodsig");
  kept = rs.get("sub_1").signedReceipts;
  ok(kept.length === 2 && verifyReceipt(kept[1].receipt, { keys: keys.keys, responseBody: kept[1].statement }).record?.settlement === "in_r2", "a renewal's paid invoice gets its own receipt");
  await rs.handleWebhook(inv("in_r0", 0, "evt_rc0"), "goodsig");
  ok(rs.get("sub_1").signedReceipts.length === 2, "an invoice that paid nothing (a 100% promotion) gets none");
  for (const [i, e] of [["in_r3", "evt_rc3"], ["in_r4", "evt_rc4"]]) await rs.handleWebhook(inv(i, 500, e), "goodsig");
  ok(rs.get("sub_1").signedReceipts.length === 3 && rs.get("sub_1").signedReceipts[2].settlement === "in_r4", "the last three periods' receipts are kept, newest last");
  signOn = false;
  await rs.handleWebhook(inv("in_r5", 500, "evt_rc5"), "goodsig");
  ok(rs.get("sub_1").signedReceipts.length === 3 && rs.get("sub_1").lastInvoiceId === "in_r5", "signing off: the invoice is recorded, no receipt is added");
  try { rmSync(RS); rmSync(RS + ".webhooks.json"); } catch { /* ignore */ }
}

try { rmSync(STORE); } catch { /* ignore */ }
// --- an event that keeps failing is told to the operator, once
{
  const { failingEventMail, sendFailingEventNotice } = await import("../src/unread-reversal-notice.js");
  const prev = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  const at0 = Date.parse("2026-12-01T00:00:00Z"), H = 3_600_000, failDir = mkdtempSync(join(tmpdir(), "stripe-failing-")), quiet = console.error; console.error = () => {};
  let t = at0, bad = true, sends = true; const told = [], broken = new Set();
  const open = () => createStripeSubscriptions({ stripe: { webhooks: { constructEvent: (b) => JSON.parse(b) } }, baseUrl: "https://agent402.tools", storePath: join(failDir, "subs.json"), clock: () => t,
    onPaymentSession: async (s) => { if (bad || broken.has(s.id)) throw Object.assign(new Error("away for buyer@example.com"), { retryEvent: true }); }, onEventFailing: async (rows) => { told.push(rows); return sends; } });
  let a = open(), b = open();
  const send = (subs, id) => subs.handleWebhook(JSON.stringify({ id, type: "checkout.session.completed", created: at0 / 1000, data: { object: { id: `cs_${id}`, mode: "payment", customer_details: { email: "buyer@example.com" } } } }), "x").then(() => 200, (e) => e.statusCode);
  const at = async (hours, subs, ...ids) => { t = at0 + hours * H; const out = []; for (const id of ids) out.push(await send(subs, id)); return out.join(); };
  await at(0, a, "evt_a", "evt_b", "evt_ok"); await at(0.5, b, "evt_a", "evt_b"); await at(2.5, a, "evt_a");
  ok(told.length === 0, "nothing is told in the first hours");
  bad = false; ok(await at(2.6, b, "evt_ok") === "200", "one that goes through is answered 200"); bad = true;
  sends = false; await at(3, a, "evt_a"); sends = true;
  ok(told.length === 1 && told[0].length === 1 && told[0][0].event === "evt_a" && told[0][0].tries === 4, `three hours on it is told, counted over both servers (${JSON.stringify(told[0])})`);
  const third = await at(3.1, b, "evt_a", "evt_a", "evt_b");
  ok(third === "503,503,503" && told.length === 2, "a mail that was not sent is tried again at the next failure, and not after it was");
  await at(8, a, "evt_a", "evt_b"); ok(told.length === 2, "one mail in six hours at most");
  await at(10, b, "evt_a"); ok(told.length === 3 && told[2].map((x) => x.event).join() === "evt_b", `the other is told in the next mail, and the first never again (${JSON.stringify(told[2]?.map((x) => x.event))})`);
  await at(30, a, "evt_a", "evt_b", "evt_ok"); ok(told.length === 3, "each is told once, and one that went through starts over");
  // The document itself cannot be written: this process counts and tells.
  const f = join(failDir, "subs.json.failing.json"); rmSync(f, { force: true }); mkdirSync(f);
  a = open(); await at(40, a, "evt_c"); await at(44, a, "evt_c"); await at(51, a, "evt_c");
  ok(told.length === 4 && told[3][0].event === "evt_c" && told[3][0].tries === 2, `with its store away it is told all the same, once (${told.length}, ${JSON.stringify(told[3])})`);
  const sent = [], rows = told.flat(), mail = failingEventMail(rows);
  ok(!/@example|buyer|cs_/.test(JSON.stringify(rows) + mail.text + mail.html) && /evt_a: checkout\.session\.completed, 4 tries since 2026-12-01 00:00 UTC/.test(mail.text), "the mail names Stripe's event ids and types, no buyer");
  ok(await sendFailingEventNotice(rows, { ours: () => true, mails: () => true, send: async (m) => { sent.push(m); return true; } }) === true && sent[0].subject === mail.subject && await sendFailingEventNotice(rows, { ours: () => false }) === null, "it goes by the operator's mail, from our own site only");
  ok(/onEventFailing: sendFailingEventNotice,/.test(serverSource()), "server.js wires it");
  console.error = quiet; rmSync(failDir, { recursive: true, force: true });
  if (prev === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = prev;
}
// --- a repeat that arrives while the first delivery is still worked on leaves no row behind
{
  const prev = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  const at0 = Date.parse("2026-12-01T00:00:00Z"), busyDir = mkdtempSync(join(tmpdir(), "stripe-busy-")), quiet = console.error; console.error = () => {};
  const until = (f) => waitUntil(f, { deadlineMs: 20_000, stepMs: 10 });
  const scene = (name, more = {}) => {
    const storePath = join(busyDir, `${name}.json`), st = { runs: 0, free: null };
    const gate = new Promise((r) => { st.free = r; });
    const subs = createStripeSubscriptions({ stripe: { webhooks: { constructEvent: (b) => JSON.parse(b) } }, baseUrl: "https://agent402.tools", storePath, clock: () => at0, eventWaitMs: 40,
      onPaymentSession: async () => { st.runs++; await gate; }, ...more });
    const send = (ageMs) => subs.handleWebhook(JSON.stringify({ id: `evt_${name}`, type: "checkout.session.completed", created: (at0 - ageMs) / 1000, data: { object: { id: `cs_${name}`, mode: "payment" } } }), "x").then(() => 200, (e) => e.statusCode);
    const rows = () => { try { return Object.keys(JSON.parse(readFileSync(`${storePath}.failing.json`, "utf8"))).length; } catch { return 0; } };
    return { st, send, rows };
  };
  {
    const { st, send, rows } = scene("fresh"), first = send(0);
    await until(() => st.runs === 1);
    ok(await send(0) === 503 && rows() === 0, "a repeat of a fresh event is asked for again, and not counted");
    st.free(); ok(await first === 200 && rows() === 0 && st.runs === 1, `the first goes through, its handler ran once and no row is left (${rows()} rows, ${st.runs} runs)`);
  }
  {
    const { st, send, rows } = scene("old"), first = send(300_000);
    await until(() => st.runs === 1);
    ok(await send(300_000) === 503 && rows() === 1, `a repeat of a five-minute-old event is counted while the first is worked on (${rows()})`);
    st.free(); ok(await first === 200 && rows() === 0 && st.runs === 1, `and its row is taken off when the first goes through (${rows()} rows)`);
  }
  {
    const { st, send, rows } = scene("never"); void send(300_000);
    await until(() => st.runs === 1);
    ok(await send(300_000) === 503 && await send(300_000) === 503 && rows() === 1 && st.runs === 1, `an old event whose handler never ends stays counted (${rows()} rows)`);
    const stuck = scene("stuck", { eventWorkingMs: 120 }); void stuck.send(0);
    ok(await until(() => stuck.rows() === 1), "and a fresh one whose handler never ends is still counted once it has been held too long");
  }
  console.error = quiet; rmSync(busyDir, { recursive: true, force: true });
  if (prev === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = prev;
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

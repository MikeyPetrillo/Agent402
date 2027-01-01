// A seller ad's payment that did not go through (src/seller-ads.js paymentTry
// and checkoutExpired, the events in src/stripe-subscriptions.js), offline on a
// stub processor and a clock this suite moves, with every event signed and
// verified by the real library and the seller's and operator's routes real:
//   - a declined card, a payment the processor blocked and a card page that
//     ran out are learned from signed events alone, once each, and only for an
//     order that is still unpaid;
//   - what is kept is the order's id, one coarse word, a time and a count;
//   - the seller is told plainly that nothing was charged, how to try again
//     (the same order, a fresh card page) and the other way to pay where it is
//     offered, and never why the payment failed;
//   - the operator's list, page and status word count them, and no alarm is new;
//   - no number of failed payments closes an order, and a fresh card page is
//     bounded per order.
//
//   node scripts/test-seller-ads-failed-payment.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createJsonDocument } from "../src/json-document.js";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";
import { serverSource } from "./lib/server-source.js";
import { guardsTable } from "./lib/credits-guards-table.js";

// The outcome type that says the processor's own check stopped a payment: the private table's (src/credits-guards.js), never a name in source.
const STOPPED_TYPE = guardsTable().flagged.outcomeTypes[0];
const WH = "whsec_" + "f4Il".repeat(8);
Object.assign(process.env, { SELLER_ADS: "on", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_WEBHOOK_SECRET: WH, EMAIL_FROM: "ads@agent402.test", RESEND_API_KEY: "re_stub" });
for (const k of ["SELLER_ADS_USDC", "SELLER_ADS_REVIEW", "SELLER_ADS_MAX", "STRIPE_AUTOMATIC_TAX", "STRIPE_WEBHOOK_SECRET_NEXT", "SPONSORED_LISTINGS", "SELLER_ADS_FILE"]) delete process.env[k];
const { createSellerAds, createAdCounts, CHECKOUT_MS } = await import("../src/seller-ads.js");
const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");
const { newStripeClient } = await import("../src/stripe-api-version.js");
const { mountSellerAds } = await import("../src/seller-ads-routes.js");
const { operatorSellerAdsPage } = await import("../src/operator-seller-ads.js");
const S = await import("../src/sponsored-switch.js");
const C = await import("../src/seller-ads-copy.js");
const { adShell, advertisingTermsDate, adTextsDate, withSponsoredDate } = await import("../src/sponsored-listing-copy.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const MIN = 60_000, DAY = 24 * 60 * MIN, PRICE = S.SELLER_AD_CENTS;
const NC = { buyerCountry: "US", buyerRegion: "US-NC" };
const TMP = mkdtempSync(join(tmpdir(), "seller-ads-failed-"));
const real = newStripeClient("sk_test_offline");
const order = (n = 1, over = {}) => ({ url: `https://api.seller${n}.test/v1/quote`, method: "POST", name: "Parcel Quotes", text: "Shipping quotes for a parcel from several carriers, by size, weight and postal code.", legalName: `Seller ${n}, Inc.`, country: "US", email: `pay@seller${n}.test`, agree: true, ...over });
const answer402 = () => new Response(JSON.stringify({ x402Version: 2, resource: { url: "https://x.test", description: "Shipping quote" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x1111111111111111111111111111111111111111", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] }), { status: 402, headers: { "content-type": "application/json" } });
// What a card's refusal carries at the processor, none of which may be kept or said.
const SECRETS = ["do_not_honor", "highest_risk_level", "fp_Card0123456789", "4242", "Jane Cardholder", "card_declined", "fraudulent", "risk_score", "rule_block_1", "cardholder@bank.test"];
const cardError = (code = "do_not_honor") => ({ code: "card_declined", decline_code: code, message: "Your card was declined.", charge: "ch_x", payment_method: { id: "pm_1", billing_details: { name: "Jane Cardholder", email: "cardholder@bank.test" }, card: { fingerprint: "fp_Card0123456789", last4: "4242", brand: "visa" } } });

let rigs = 0;
function rig(set = {}) {
  const env = { ...process.env, ...set };
  // The clock starts at this machine's own time: an event is signed now, and the processor's times are real ones.
  const w = { t: Date.now(), dns: new Set(), sessions: new Map(), calls: [], mails: [], credits: [], env };
  const stripe = {
    webhooks: real.webhooks,
    checkout: { sessions: {
      create: async (p) => { w.calls.push(["create", p]); const n = w.sessions.size + 1, s = { id: `cs_test_${n}`, object: "checkout.session", url: `https://pay.test/${n}`, mode: "payment", status: "open", metadata: p.metadata, payment_method_types: p.allowed_payment_method_types, payment_status: "unpaid", amount_total: PRICE, currency: "usd", payment_intent: null, customer_details: null, created: Math.floor(w.t / 1000), expires_at: p.expires_at }; w.sessions.set(s.id, s); return s; },
      retrieve: async (id) => { if (w.readDown) throw new Error("no answer"); if (!w.sessions.has(id)) throw new Error("no such session"); return structuredClone(w.sessions.get(id)); },
      expire: async (id) => { w.calls.push(["expire", id]); const s = w.sessions.get(id); if (w.readDown) throw new Error("no answer"); if (s.status !== "open") throw new Error("only an open session can be expired"); s.status = "expired"; return s; },
    } },
    paymentIntents: { retrieve: async (id) => ({ id, latest_charge: { id: `ch_${id}`, amount: PRICE, currency: "usd", amount_refunded: 0, payment_method_details: { type: "card", card: {} } } }) },
    refunds: { list: async () => ({ data: [] }) },
  };
  const doc = w.doc = createJsonDocument({ name: `seller-ads-failed-${process.pid}-${++rigs}`, file: null, log: () => {} });
  w.ads = createSellerAds({
    stripe: () => stripe, baseUrl: "https://agent402.test", doc, counts: createAdCounts({ redis: async () => null }), now: () => w.t, log: () => {}, env,
    probe: async () => answer402(), readMarker: async () => null, dnsPublishes: async (host, record) => w.dns.has(`${host} ${record}`),
    sanctionNames: () => [{ id: "1", name: "BLOCKED TRADING COMPANY LTD" }], addressListed: () => ({ ok: true }),
    recordSanctions: async () => null, recordSale: () => {},
    // The advertising terms' date as the server reads it, on this suite's clock.
    termsDate: () => advertisingTermsDate(env, new Date(w.t).toISOString().slice(0, 10)),
    mail: async (kind, ad, extra) => { const m = C.sellerAdEmail(kind, ad, { baseUrl: "https://agent402.test", ...extra }); if (m) w.mails.push({ kind, ...m }); return true; },
  });
  w.get = async (id) => (await w.ads.report()).ads.find((a) => a.id === id);
  w.creates = () => w.calls.filter((c) => c[0] === "create").map((c) => c[1]);
  w.last = () => [...w.sessions.keys()].at(-1);
  w.open = async (n = 1, location = null) => { const ad = await w.ads.create(order(n)); w.dns.add(`${new URL(ad.origin).hostname} ${ad.record}`); const c = await w.ads.checkout(ad.id, ad.token, null, { location }); return { ...ad, c, sid: w.last() }; };
  // The webhook, as src/server.js wires it for these events.
  const subs = createStripeSubscriptions({
    stripe, baseUrl: "https://agent402.test", storePath: join(TMP, `subs-${rigs}.json`),
    onPaymentSession: (s) => w.ads.claim(s.id), onPaymentSessionFailed: (s) => w.ads.paymentFailed(s.id),
    onPaymentFailed: async (f) => { w.credits.push(f); },
    onPaymentTryFailed: (x) => { w.handed = x; return w.ads.paymentTry(x); }, onCheckoutExpired: (x) => w.ads.checkoutExpired(x),
  });
  let ev = 0;
  /** One signed delivery. `sig`: another signature than the real one. */
  w.hook = async (type, object, { id = `evt_${rigs}_${++ev}`, sig = null, at = w.t, extra = {} } = {}) => {
    const payload = JSON.stringify({ id, object: "event", type, created: Math.floor(at / 1000), ...extra, data: { object } });
    try { return await subs.handleWebhook(Buffer.from(payload), sig ?? real.webhooks.generateTestHeaderString({ payload, secret: WH })); } catch (e) { return { error: e.statusCode }; }
  };
  /** A card the bank declined: the payment's own event, and the charge's. */
  w.declined = async (a, o = {}) => { await w.hook("payment_intent.payment_failed", { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id }, last_payment_error: cardError() }, o); return w.hook("charge.failed", { id: "ch_1", object: "charge", payment_intent: "pi_1", metadata: { seller_ad: a.id }, failure_code: "card_declined", billing_details: { name: "Jane Cardholder", email: "cardholder@bank.test" }, outcome: { type: "issuer_declined", reason: "do_not_honor", risk_level: "normal", risk_score: 12 }, payment_method_details: { card: { fingerprint: "fp_Card0123456789", last4: "4242" } } }, o.id ? { ...o, id: `${o.id}_c` } : o); };
  /** A payment the processor's own risk check stopped. `chargeFirst`: the charge's event arrives before the payment's. */
  w.blocked = async (a, { chargeFirst = false } = {}) => {
    const p = () => w.hook("payment_intent.payment_failed", { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id }, last_payment_error: cardError("fraudulent") });
    const c = () => w.hook("charge.failed", { id: "ch_2", object: "charge", payment_intent: "pi_1", metadata: { seller_ad: a.id }, failure_code: "card_declined", outcome: { type: STOPPED_TYPE, reason: "highest_risk_level", risk_level: "highest", risk_score: 99, rule: { id: "rule_block_1" } }, payment_method_details: { card: { fingerprint: "fp_Card0123456789", last4: "4242" } } });
    if (chargeFirst) { await c(); return p(); }
    await p(); return c();
  };
  /** The card page ran out by itself: the processor's event, after its own time. */
  w.ranOut = async (sid, o = {}) => { const s = w.sessions.get(sid); w.t = Math.max(w.t, s.expires_at * 1000 + 5_000); s.status = "expired"; return w.hook("checkout.session.expired", structuredClone(s), o); };
  return w;
}
const kept = async (w, id) => (await w.doc.load({ ads: {} })).ads[id];

// ---- Learned from signed events, once each ----
{
  const w = rig(), a = await w.open(1), t0 = w.t;
  ok((await w.ads.status(a.id, a.token)).paymentFailed === undefined && !("payTry" in (await w.get(a.id))) && (await w.ads.report()).failedPaymentDrafts?.count === 0, "an order whose card page is open has no failed payment, and the operator's count is 0");
  const forged = await w.hook("payment_intent.payment_failed", { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id }, last_payment_error: cardError() }, { sig: "t=1,v1=00" });
  ok(forged.error === 400 && !("payTry" in (await w.get(a.id))), "an event whose signature does not verify is refused, and records nothing");
  const other = "whsec_" + "0tHr".repeat(8), body = JSON.stringify({ id: "evt_other", object: "event", type: "charge.failed", created: Math.floor(w.t / 1000), data: { object: { id: "ch_9", metadata: { seller_ad: a.id }, outcome: { type: "blocked" } } } });
  ok((await w.hook("charge.failed", { id: "ch_9", metadata: { seller_ad: a.id }, outcome: { type: "blocked" } }, { sig: real.webhooks.generateTestHeaderString({ payload: body, secret: other }) })).error === 400 && !("payTry" in (await w.get(a.id))), "nor one signed with another secret");

  w.t += MIN;
  const r1 = await w.declined(a), row1 = await w.get(a.id);
  ok(r1.received === true && row1.status === "draft" && row1.payTry?.outcome === "declined" && row1.payTry.n === 1 && Date.parse(row1.payTry.at) === Math.floor(w.t / 1000) * 1000, `a declined card: the order stays unpaid and keeps "declined", the event's time and one attempt (${JSON.stringify(row1.payTry)})`);
  ok(JSON.stringify(Object.keys(row1.payTry).sort()) === '["at","n","outcome"]', `what is kept of it: a coarse word, a time and a count (${Object.keys(row1.payTry)})`);
  ok(JSON.stringify(Object.keys(w.handed).sort()) === '["at","counts","order","outcome"]', `and the ads are handed nothing else of the event (${Object.keys(w.handed)})`);
  const whole = JSON.stringify(await kept(w, a.id));
  ok(SECRETS.every((x) => !whole.includes(x)), `nothing of the card, its holder or the refusal's reason is in the store (${SECRETS.filter((x) => whole.includes(x)).join(", ") || "none"})`);

  w.t += MIN;
  await w.blocked(a);
  const row2 = await w.get(a.id);
  ok(row2.status === "draft" && row2.payTry.outcome === "blocked" && row2.payTry.n === 2, `then a payment the processor blocked: "blocked", two attempts (${JSON.stringify(row2.payTry)})`);
  const whole2 = JSON.stringify(await kept(w, a.id));
  ok(SECRETS.every((x) => !whole2.includes(x)) && JSON.stringify(Object.keys(row2.payTry).sort()) === '["at","n","outcome"]', "and still nothing of the risk check is kept");

  // The same events again, under their own ids: each was applied once.
  const again = await w.hook("payment_intent.payment_failed", { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id }, last_payment_error: cardError() }, { id: "evt_same" });
  const twice = await w.hook("payment_intent.payment_failed", { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id }, last_payment_error: cardError() }, { id: "evt_same" });
  ok(again.received === true && twice.duplicate === true && (await w.get(a.id)).payTry.n === 3, "one event delivered twice counts one attempt");
  // One sent again much later, of a time before what is kept, changes nothing.
  await w.hook("payment_intent.payment_failed", { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id }, last_payment_error: cardError() }, { at: t0 - 60 * MIN });
  await w.hook("charge.failed", { id: "ch_1", metadata: { seller_ad: a.id }, outcome: { type: "issuer_declined" } }, { at: t0 - 60 * MIN });
  const row3 = await w.get(a.id);
  ok(row3.payTry.n === 3 && row3.payTry.outcome === "blocked", `an event older than what is kept is not counted and renames nothing (${JSON.stringify(row3.payTry)})`);

  // The card page then runs out: the attempts made on it say more than its end.
  const out = await w.ranOut(a.sid), row4 = await w.get(a.id);
  ok(out.received === true && row4.status === "draft" && row4.payTry.outcome === "blocked" && row4.payTry.n === 3, `the card page of those attempts runs out: the order stays unpaid, and what is kept is unchanged (${JSON.stringify(row4.payTry)})`);
  const st = await w.ads.status(a.id, a.token);
  ok(st.status === "draft" && st.paymentFailed === true && st.payment?.wentThrough === false && st.payment.charged === false, "the seller's status says the payment did not go through and nothing was charged");
}
{ // Which outcome type means "the processor's own check stopped it" is the private table's to say.
  const w = rig(), a = await w.open(1);
  const failed = (type) => w.hook("charge.failed", { id: `ch_${type}`, object: "charge", payment_intent: "pi_1", metadata: { seller_ad: a.id }, outcome: { type } });
  await w.hook("payment_intent.payment_failed", { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id }, last_payment_error: cardError() });
  await failed("a-type-the-table-does-not-list");
  ok((await w.get(a.id)).payTry.outcome === "declined", "a failed charge whose outcome type the private table does not list is kept as declined");
  const table = guardsTable(), keep = process.env.CREDITS_GUARDS_JSON;
  delete process.env.CREDITS_GUARDS_JSON;
  await failed(STOPPED_TYPE);
  ok((await w.get(a.id)).payTry.outcome === "declined", "with no table loaded no failed charge is kept as blocked");
  process.env.CREDITS_GUARDS_JSON = keep;
  await failed(table.flagged.outcomeTypes[1]);
  ok((await w.get(a.id)).payTry.outcome === "blocked", "a type the table lists is kept as blocked");
  const src = readFileSync(fileURLToPath(new URL("../src/stripe-subscriptions.js", import.meta.url)), "utf8");
  ok(/creditsGuards\(\)\?\.flagged\?\.outcomeTypes\.includes\(/.test(src) && !/type\s*===\s*["']blocked["']/.test(src), "the events read the type from the table and name none");
}
{ // The charge's event before the payment's.
  const w = rig(), a = await w.open(1);
  await w.blocked(a, { chargeFirst: true });
  const row = await w.get(a.id);
  ok(row.payTry.outcome === "blocked" && row.payTry.n === 1, `the two events of one blocked payment in the other order: "blocked", one attempt (${JSON.stringify(row.payTry)})`);
  w.t += 30 * MIN;
  await w.declined(a);
  const next = await w.get(a.id);
  ok(next.payTry.outcome === "declined" && next.payTry.n === 2, `a later declined card is named as such (${JSON.stringify(next.payTry)})`);
}
{ // The payment's event alone (the charge's is not subscribed): counted, as declined.
  const w = rig(), a = await w.open(1);
  await w.hook("payment_intent.payment_failed", { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id }, last_payment_error: { code: "payment_intent_authentication_failure" } });
  ok((await w.get(a.id)).payTry?.outcome === "declined" && (await w.get(a.id)).payTry.n === 1, "a failed payment with no charge of its own is counted too");
}
{ // A card page that ran out with nothing tried.
  const w = rig(), a = await w.open(1);
  const early = await w.hook("checkout.session.expired", { ...structuredClone(w.sessions.get(a.sid)), status: "expired" });
  ok(early.received === true && !("payTry" in (await w.get(a.id))), "a card page closed before its time (the seller came back, or changed the order) is no failed payment");
  await w.ranOut(a.sid);
  const row = await w.get(a.id);
  ok(row.status === "draft" && row.payTry?.outcome === "expired" && row.payTry.n === 1 && JSON.stringify(Object.keys(row.payTry).sort()) === '["at","n","outcome"]', `a card page that ran out unpaid: "expired", one attempt (${JSON.stringify(row.payTry)})`);
  await w.ranOut(a.sid); await w.ranOut(a.sid, { id: "evt_again" });
  ok((await w.get(a.id)).payTry.n === 1, "its event sent again counts nothing more");
  // A fresh card page for the same order, and an event of the earlier one.
  const st = await w.ads.status(a.id, a.token);
  ok(st.paymentFailed === true && st.payment?.wentThrough === false, "the seller's status says so");
  const c2 = await w.ads.checkout(a.id, a.token, null, {});
  ok(Boolean(c2.url) && c2.url !== a.c.url && w.creates().length === 2 && w.creates()[1].metadata.seller_ad === a.id && w.creates()[1].payment_intent_data.metadata.seller_ad === a.id && (await w.ads.report()).ads.length === 1, "trying again opens a fresh card page for the same order, never a second order");
  await w.hook("checkout.session.expired", { ...structuredClone(w.sessions.get(a.sid)), status: "expired" });
  ok((await w.get(a.id)).payTry.n === 1, "the earlier card page's event says nothing of the new one");
  // Paid on the new page: the order is no draft, and nothing of the failed tries stays.
  const s2 = w.sessions.get(w.last());
  Object.assign(s2, { status: "complete", payment_status: "paid", payment_intent: "pi_ok", customer_details: { address: { country: "US", postal_code: "27601" } } });
  await w.hook("checkout.session.completed", structuredClone(s2));
  const paid = await w.get(a.id), ps = await w.ads.status(a.id, a.token);
  ok(paid.status === "waiting" && !("payTry" in paid) && !("payment" in ps) && !("paymentFailed" in ps) && (await w.ads.report()).failedPaymentDrafts.count === 0, "paid on the second try: it waits to be read, and no failed payment is kept or shown");
  await w.hook("payment_intent.payment_failed", { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id }, last_payment_error: cardError() });
  await w.ranOut(w.last());
  ok(!("payTry" in (await w.get(a.id))) && (await w.get(a.id)).status === "waiting", "a failure event for an order that is paid records nothing and changes nothing");
}
{ // Other payments, and events that name no order of ours.
  const w = rig(), a = await w.open(1);
  await w.hook("payment_intent.payment_failed", { id: "pi_c", object: "payment_intent", metadata: { credits_pack: "credits-5", ref_source: "docs" }, last_payment_error: cardError() });
  await w.hook("charge.failed", { id: "ch_c", object: "charge", metadata: { credits_pack: "credits-5" }, outcome: { type: "blocked" } });
  await w.hook("checkout.session.expired", { id: "cs_other", object: "checkout.session", mode: "payment", status: "expired", metadata: { credits_pack: "credits-5" }, created: 1, expires_at: 2 });
  await w.hook("checkout.session.expired", { id: "cs_sub", object: "checkout.session", mode: "subscription", status: "expired", metadata: { seller_ad: a.id }, created: 1, expires_at: 2 });
  ok(w.credits.length === 1 && w.credits[0].source === "docs" && !("payTry" in (await w.get(a.id))), "a credits payment that failed goes to its own hook as before, and no ad hears of it");
  const odd = [];
  for (const id of ["ad_ffffffffffff", "not-an-id", "", 7, null, { a: 1 }, "__proto__"]) {
    odd.push(await w.hook("payment_intent.payment_failed", { id: "pi_o", object: "payment_intent", metadata: { seller_ad: id } }));
    odd.push(await w.hook("charge.failed", { id: "ch_o", object: "charge", metadata: { seller_ad: id }, outcome: { type: "blocked" } }));
    odd.push(await w.hook("checkout.session.expired", { id: "cs_o", object: "checkout.session", mode: "payment", status: "expired", metadata: { seller_ad: id }, created: 1, expires_at: 2 }));
  }
  ok(odd.every((r) => r.received === true) && Object.keys((await w.doc.load({ ads: {} })).ads).join() === a.id && !("payTry" in (await w.get(a.id))), "an event naming an order we do not hold, or no order, is acknowledged and writes nothing");
  for (const o of ["paid", "refused", "", null, "DECLINED", "constructor"]) await w.ads.paymentTry({ order: a.id, outcome: o, counts: true, at: w.t });
  ok(!("payTry" in (await w.get(a.id))), "only the three coarse words are ever kept");
}

// ---- What the seller reads ----
{
  const w = rig(), a = await w.open(1), bw = rig(), b = await bw.open(1);
  await w.declined(a);
  const dec = (await w.ads.status(a.id, a.token)).payment;
  await w.blocked(a);
  const blk = (await w.ads.status(a.id, a.token)).payment;
  const said = (p) => [p.said, p.tryAgain, p.otherWay].filter(Boolean).join(" ");
  ok(dec.said === blk.said && dec.tryAgain === blk.tryAgain && JSON.stringify(Object.keys(dec)) === JSON.stringify(Object.keys(blk)) && !("outcome" in blk) && !("attempts" in blk), "a declined card and a blocked payment read the same to the seller: no field tells them apart");
  ok(/did not go through/.test(blk.said) && /Nothing was charged\./.test(blk.said) && /try again/i.test(blk.tryAgain) && /same order/.test(blk.tryAgain), `it says the payment did not go through, that nothing was charged, and how to try again (${said(blk)})`);
  const NEVER = /declin|block|risk|fraud|suspicious|reason|code|score|stolen|insufficient|your bank (said|refused)|rejected|wallet/i;
  const stNow = JSON.stringify(await w.ads.status(a.id, a.token));
  ok(!NEVER.test(said(blk)) && !NEVER.test(said(dec)) && SECRETS.every((x) => !stNow.includes(x)), `no reason, code or risk word reaches the seller (${said(blk).match(NEVER)?.[0] || "none"})`);
  ok(!("otherWay" in blk) && !/USDC/.test(said(blk)), "with the card as the only way to pay, no other way is named");
  ok(!("payment" in (await bw.ads.status(b.id, b.token))) && !("paymentFailed" in (await bw.ads.status(b.id, b.token))), "CONTROL: an order with no failed payment has no such note");

  // USDC beside the card: named second, as a choice, with no wallet asked for.
  const u = rig({ SELLER_ADS_USDC: "on" }), c = await u.open(1, NC);
  await u.declined(c);
  const p = (await u.ads.status(c.id, c.token)).payment;
  ok(typeof p.otherWay === "string" && /USDC/.test(p.otherWay) && /card is all you need/i.test(p.otherWay) && !/wallet/i.test(said(p)) && p.said === blk.said && said(p).indexOf("card") < said(p).indexOf("USDC"), `where USDC is sold too it is offered as the other way, the card first, and no wallet is asked for (${p.otherWay})`);
  // The card page that ran out reads as itself.
  const e = rig(), d = await e.open(1);
  await e.ranOut(d.sid);
  const x = (await e.ads.status(d.id, d.token)).payment;
  ok(/ran out of time/.test(x.said) && /Nothing was charged\./.test(x.said) && x.tryAgain === blk.tryAgain && !NEVER.test(said(x)), `a card page that ran out says so, and that nothing was charged (${x.said})`);
  // No em dash, and the sentences are the copy module's own.
  const all = [said(blk), said(p), said(x)].join(" ");
  ok(!/[\u2014\u2013]/.test(all) && [C.SELLER_AD_PAY_FAILED, C.SELLER_AD_PAY_EXPIRED, C.SELLER_AD_PAY_AGAIN, C.SELLER_AD_PAY_OTHER_WAY].every((s) => typeof s === "string" && all.includes(s)), "each sentence is one of src/seller-ads-copy.js");
  // The private page has the place for it, and its script prints the server's own words.
  const page = C.sellerAdManagePage("https://agent402.test", { adShell, jsSrc: (f) => `/js/${f}`, env: w.env }), script = readFileSync(fileURLToPath(new URL("../assets/js/seller-ads.js", import.meta.url)), "utf8");
  ok(/id="sa-paynote"[^>]*hidden/.test(page) && /sa-paynote/.test(script) && /j\.payment/.test(script) && !NEVER.test((script.match(/[^\n]*sa-paynote[^\n]*/g) || []).join(" ").replace(/classList|className/g, "")), "the private page has a place for the note, filled from the status answer");
}

// ---- The exact words ----
{
  ok(C.SELLER_AD_PAY_FAILED === "Your payment did not go through. Nothing was charged. This happens sometimes. If your bank shows a pending amount, it should drop off by itself, usually within a few days. Your order is saved, just as you left it.", "A: the sentence of a payment that did not go through");
  ok(C.SELLER_AD_PAY_EXPIRED === "The payment page ran out of time before a payment went through. Nothing was charged. Your order is saved, just as you left it.", "B: the sentence of a payment page that ran out of time");
  ok(C.SELLER_AD_PAY_AGAIN === "You can try again within 7 days of placing your order, with the same card or another one. Press the button below. Once our checks pass and a place is free, the payment page opens for this same order." && S.SELLER_AD_DRAFT_KEEP_DAYS === 7, "C: how to try again, with the days an unpaid order is kept");
  ok(C.sellerAdPaymentNote("failed", {}).api === "POST /api/seller-ads/checkout with the same key opens the payment page for this order again, once the checks pass and a place is free", "E: the same for a program");
  ok(C.sellerAdPayWait("3 minutes", "help@agent402.test") === "You have tried to open the payment page for this order several times in a short time. Nothing was charged. Please wait 3 minutes, then press the button again. If you can't wait, write to help@agent402.test and we will help you pay.", "the wait asked of one order names the wait it is given");
  const SENT = "If a payment for your order does not go through, we keep whether it was declined, blocked or ran out of time, when, and how many times, until you pay or the order is deleted.";
  const item = C.sellerAdsPrivacyItem({ SELLER_ADS: "on" }), usdc = C.sellerAdsPrivacyItem({ SELLER_ADS: "on", SELLER_ADS_USDC: "on" });
  ok(item.includes(`${SENT} An order you do not pay for`) && usdc.includes(`${SENT} An order you do not pay for`), "/privacy says what is kept of a payment that did not go through, just before what becomes of an unpaid order");
}
// ---- The /privacy item dates /privacy alone, and the advertising terms' own words that page alone: /terms and /sponsored keep their dates, and an order keeps one ----
{
  const LATER = "2027-03-01", ON = { SELLER_ADS: "on" }, USDC = { ...ON, SELLER_ADS_USDC: "on" }, FREE = { ...ON, SELLER_ADS_FREE_WEEKS: "on", STRIPE_SECRET_KEY: "k", STRIPE_WEBHOOK_SECRET: "w", EMAIL_FROM: "a@b.test", RESEND_API_KEY: "r" };
  ok(C.SELLER_AD_PRIVACY_ITEM_DATE === "2026-12-30" && [C.SELLER_AD_ABROAD_DATE, C.SELLER_AD_READ_FIRST_DATE, C.SELLER_AD_USDC_DATE, C.SELLER_AD_FREE_DATE].join() === "2026-12-28,2026-12-28,2026-12-28,2026-12-28", `the /privacy item has a date of its own, and the four shared ad text dates are main's (${[C.SELLER_AD_PRIVACY_ITEM_DATE, C.SELLER_AD_ABROAD_DATE, C.SELLER_AD_READ_FIRST_DATE, C.SELLER_AD_USDC_DATE, C.SELLER_AD_FREE_DATE]})`);
  const terms = [ON, { ...ON, SELLER_ADS_REVIEW: "off" }, USDC, FREE].map((e) => advertisingTermsDate(e, LATER)), other = [ON, USDC, FREE].map((e) => adTextsDate(e, LATER));
  // The advertising terms' own words were written again on SELLER_AD_TERMS_ITEM_DATE (a payment turned away: when it is sent back), a date that page alone carries.
  const before = [ON, { ...ON, SELLER_ADS_REVIEW: "off" }, USDC, FREE].map((e) => advertisingTermsDate(e, "2026-12-30"));
  ok(C.SELLER_AD_TERMS_ITEM_DATE === "2027-01-01" && terms.every((d) => d === C.SELLER_AD_TERMS_ITEM_DATE) && before.every((d) => d === "2026-12-28") && other.every((d) => d <= "2026-12-28"), `the advertising terms print ${C.SELLER_AD_TERMS_ITEM_DATE} whatever is switched on, 2026-12-28 until that day, and the ad pages no later than 2026-12-28 (${terms}; ${before}; ${other})`);
  const on = (h, env, today = LATER) => /last updated ([\d-]+)\./.exec(withSponsoredDate(h, { env, today }))[1];
  const priv = "<p>last updated 2026-12-28.</p>Sellers who advertise their own service", plain = "<p>last updated 2026-12-28.</p>";
  ok([ON, USDC, FREE].every((e) => on(priv, e) === "2026-12-30") && [ON, USDC, FREE].every((e) => on(plain, e) === "2026-12-28") && on(priv, ON, "2026-12-29") === "2026-12-28", "/privacy with the ads item prints 2026-12-30 from that day on; /terms and every page without the item keep their own date");
  // An unpaid order opened again days later, past the /privacy date: one terms date, as at its order.
  const w = rig(), a = await w.open(1), first = (await w.get(a.id)).termsDate;
  await w.ranOut(a.sid); w.t += 3 * DAY;
  await w.ads.checkout(a.id, a.token, null, {});
  const row = await w.get(a.id);
  ok(w.creates().length === 2 && first === C.SELLER_AD_TERMS_ITEM_DATE && row.termsDate === first && !("orderTermsDate" in row), `an unpaid order opened again three days later records one terms date (${first}, then ${row.termsDate}${row.orderTermsDate ? `, kept ${row.orderTermsDate}` : ""})`);
}
// ---- "Nothing was charged" is said only when it is known ----
{
  // A declined card, then a payment on a fresh page that the processor has taken, while it cannot be read.
  const w = rig(), a = await w.open(1);
  await w.declined(a);
  ok((await w.ads.status(a.id, a.token)).payment?.charged === false, "CONTROL: read as unpaid, the note is shown");
  await w.ranOut(a.sid); w.t += 5 * MIN;
  await w.ads.checkout(a.id, a.token, null, {});
  Object.assign(w.sessions.get(w.last()), { status: "complete", payment_status: "paid", payment_intent: "pi_ok", customer_details: { address: { country: "US", postal_code: "27601" } } });
  w.readDown = true;
  const dark = await w.ads.status(a.id, a.token);
  ok(dark.status === "draft" && !("payment" in dark) && !("paymentFailed" in dark) && !/Nothing was charged/.test(JSON.stringify(dark)), `paid meanwhile and the processor does not answer: the order reads as unpaid as ever, and nothing says that no money was taken (${JSON.stringify(dark.payment || null)})`);
  w.readDown = false;
  const lit = await w.ads.status(a.id, a.token);
  ok(lit.status === "waiting" && !("payment" in lit), "read again: it was paid");
}
{
  // A declined card, then a payment that completes and is still being confirmed, past the day the order stays closed for it.
  const w = rig({ SELLER_ADS_USDC: "on" }), a = await w.open(1, NC);
  await w.declined(a);
  ok((await w.ads.report()).failedPaymentDrafts.count === 1, "CONTROL: the declined card is on the operator's list");
  Object.assign(w.sessions.get(a.sid), { status: "complete", payment_status: "unpaid", payment_intent: "pi_late" });
  await w.hook("checkout.session.completed", structuredClone(w.sessions.get(a.sid)));
  const mid = await w.ads.status(a.id, a.token), f1 = (await w.ads.report()).failedPaymentDrafts;
  ok(mid.paying === true && !("payment" in mid) && f1.count === 0 && f1.orders.length === 0, `a payment being confirmed: no note, and the order is off the operator's list and count (${JSON.stringify(f1)})`);
  w.t += DAY + 60 * MIN; await w.ads.tick();
  const late = await w.ads.status(a.id, a.token), f2 = (await w.ads.report()).failedPaymentDrafts, o = w.ads.failedPayments();
  ok(late.status === "draft" && !("payment" in late) && !("paymentFailed" in late) && !/Nothing was charged/.test(JSON.stringify(late)) && f2.count === 0 && f2.orders.length === 0 && o.count === 0, `a day on and still unconfirmed: the note does not come back, on the page or the list (${JSON.stringify(late.payment || null)} ${JSON.stringify(f2)})`);
  await w.hook("checkout.session.async_payment_failed", structuredClone(w.sessions.get(a.sid)));
  const failed = await w.ads.status(a.id, a.token);
  ok(failed.paymentFailed === true && failed.payment?.charged === false && (await w.ads.report()).failedPaymentDrafts.orders.length === 1, "once the processor says that payment failed, the note and the list say so again");
}

// ---- One payment page at a time, also when the processor cannot be read ----
{
  // Paid on the first page; no event arrives and the processor does not answer; the order's hold runs out.
  const w = rig(), a = await w.open(1);
  Object.assign(w.sessions.get(a.sid), { status: "complete", payment_status: "paid", payment_intent: "pi_ok", customer_details: { address: { country: "US", postal_code: "27601" } } });
  w.readDown = true; w.t += 40 * MIN; await w.ads.tick().catch(() => {});
  const e = await w.ads.checkout(a.id, a.token, null, {}).then(() => null, (x) => x);
  ok(e?.statusCode === 503 && e.message === C.SELLER_AD_CANT_CHECK && e.retryAfter > 0 && w.creates().length === 1 && !/charged/i.test(e.message), `the earlier page's payment cannot be read: no second page is opened, and the seller is asked to try again (${e?.statusCode} ${e?.message}; ${w.creates().length} opened)`);
  ok(C.SELLER_AD_CANT_CHECK === "Sorry, we can't check your last payment page right now, so we did not open a new one. Your order is saved. Please try again in a few minutes.", "in these words");
  w.readDown = false;
  const e2 = await w.ads.checkout(a.id, a.token, null, {}).then(() => null, (x) => x);
  ok(e2?.statusCode === 409 && w.creates().length === 1 && (await w.get(a.id)).status === "waiting" && (await w.get(a.id)).paidCents === PRICE, `read again: the payment is found and kept, and still one page was ever opened (${e2?.statusCode} ${e2?.message})`);
}
{
  // The earlier page is still open at the processor when the hold has run out: it is closed there before the next opens.
  const w = rig(), a = await w.open(1);
  w.t += 40 * MIN; await w.ads.tick();
  const c = await w.ads.checkout(a.id, a.token, null, {});
  const order = w.calls.map((x) => x[0]).join();
  ok(Boolean(c.url) && c.url !== a.c.url && order === "create,expire,create" && w.sessions.get(a.sid).status === "expired", `an earlier page that is still open is closed at the processor before a fresh one is made (${order})`);
  // One that will not close, and is not known closed: nothing new.
  const x = rig(), b = await x.open(1);
  x.t += 40 * MIN; await x.ads.tick();
  x.readDown = true;
  const e = await x.ads.checkout(b.id, b.token, null, {}).then(() => null, (y) => y);
  ok(e?.statusCode === 503 && e.message === C.SELLER_AD_CANT_CHECK && x.creates().length === 1, "and while it cannot be closed or read, none is made");
  // Known expired from the processor's own event: a fresh one opens with no further read.
  const y = rig(), d = await y.open(1);
  await y.ranOut(d.sid); y.readDown = true; y.t += 5 * MIN;
  const c2 = await y.ads.checkout(d.id, d.token, null, {}).then((r) => r, (z) => z);
  y.readDown = false;
  ok(Boolean(c2.url) && y.creates().length === 2, `a page the processor's event said has expired needs no read: the fresh one opens (${c2.statusCode || "opened"} ${c2.message || ""})`);
}
{
  // Two payments for one order all the same: the second is owed back on the order's refunds, and nothing is sent.
  const w = rig(), a = await w.open(1);
  await w.ranOut(a.sid); w.t += 5 * MIN;
  await w.ads.checkout(a.id, a.token, null, {});
  const s2 = w.last(), paidAs = (sid, pi) => Object.assign(w.sessions.get(sid), { status: "complete", payment_status: "paid", payment_intent: pi, customer_details: { address: { country: "US", postal_code: "27601" } } });
  paidAs(s2, "pi_first"); await w.hook("checkout.session.completed", structuredClone(w.sessions.get(s2)));
  paidAs(a.sid, "pi_second"); await w.hook("checkout.session.completed", structuredClone(w.sessions.get(a.sid)));
  const r = await w.ads.report(), row = r.ads.find((z) => z.id === a.id), owed = r.refundsOwed || [];
  ok(row.status === "waiting" && row.pi === "pi_first" && owed.length === 1 && owed[0].id === a.id && owed[0].amount === PRICE / 100 && row.refunds.length === 1 && row.refunds[0].pi === "pi_second" && row.refunds[0].why === "second_payment" && row.refunds[0].state === "approval", `a second payment for one order: one ad, and the second payment is on the operator's list of refunds owed, waiting for approval (${JSON.stringify(owed).slice(0, 200)})`);
}
// ---- An event of another account, or of the other mode, is refused ----
{
  const w = rig(), a = await w.open(1), pif = { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id } };
  const live = await w.hook("payment_intent.payment_failed", pif, { extra: { livemode: true } });
  const acct = await w.hook("payment_intent.payment_failed", pif, { extra: { livemode: false, account: "acct_someoneelse" } });
  ok(live.error === 400 && acct.error === 400 && !("payTry" in (await w.get(a.id))), `a signed live-mode event on a test-mode server, and one that names another account, are refused and record nothing (${live.error}, ${acct.error})`);
  const key = process.env.STRIPE_SECRET_KEY; process.env.STRIPE_SECRET_KEY = "sk_live_stub";
  const test = await w.hook("payment_intent.payment_failed", pif, { extra: { livemode: false } });
  process.env.STRIPE_SECRET_KEY = key;
  ok(test.error === 400 && !("payTry" in (await w.get(a.id))), "a test-mode event on a live-mode server too");
  const fine = await w.hook("payment_intent.payment_failed", pif, { extra: { livemode: false } });
  ok(fine.received === true && (await w.get(a.id)).payTry?.n === 1, "CONTROL: an event of this server's own mode is applied, as is one that names no mode");
}

// ---- The routes: the status answer, the operator's list and page, and the bound on fresh card pages ----
{
  const w = rig(), app = express(); app.use(express.json());
  const plain = (_req, res) => res.status(404).json({ error: "not found" });
  mountSellerAds(app, { ads: w.ads, baseUrl: "https://agent402.test", clientIp: (req) => req.headers["x-test-ip"] || "192.0.2.1", htmlCache: (res) => res.type("html"), operatorAuthed: (req) => req.headers["x-operator"] === "yes", operatorNotFound: plain, ownTraffic: () => false });
  const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); }), base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, path, body, headers = {}) => { const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* a page */ } return { status: r.status, j, t, retry: r.headers.get("retry-after") }; };
  const op = { "x-operator": "yes" };
  try {
    const mk = async (n) => { const o = (await call("POST", "/api/seller-ads", order(n), { "x-test-ip": `192.0.2.${n}` })).j; w.dns.add(`${o.proof.host} ${o.proof.record}`); const c = await call("POST", "/api/seller-ads/checkout", { key: o.key }, { "x-test-ip": `192.0.2.${n}` }); return { ...o, c, sid: w.last() }; };
    const a = await mk(1), b = await mk(2);
    await w.declined(a); w.t += MIN; await w.blocked(a);
    const st = (await call("POST", "/api/seller-ads/status", { key: a.key })).j;
    ok(st.status === "draft" && st.paymentFailed === true && st.payment.wentThrough === false && st.payment.charged === false && st.payment.said === C.SELLER_AD_PAY_FAILED && st.payment.tryAgain === C.SELLER_AD_PAY_AGAIN && Number.isFinite(Date.parse(st.payment.at)) && SECRETS.every((x) => !JSON.stringify(st).includes(x)) && !/blocked|declined/.test(JSON.stringify(st.payment)), "POST /api/seller-ads/status carries the note, and neither word of the outcome");
    const list = (await call("GET", "/__operator/seller-ads.json", null, op)).j, mine = list.ads.find((x) => x.id === a.id), f = list.failedPaymentDrafts;
    ok(mine.status === "draft" && mine.payTry.outcome === "blocked" && mine.payTry.n === 2 && f.withinDays === 3 && f.count === 1 && f.orders.length === 1 && f.orders[0].id === a.id && f.orders[0].outcome === "blocked" && f.orders[0].attempts === 2 && f.orders[0].at === mine.payTry.at && f.orders[0].host === mine.host && !list.ads.find((x) => x.id === b.id).payTry, `the operator's list shows the draft with its outcome, time and attempts, and counts it (${JSON.stringify(f)})`);
    ok((await call("GET", "/__operator/seller-ads.json")).status === 404 && SECRETS.every((x) => !JSON.stringify(list).includes(x)), "for the operator alone, and with nothing of the card in it");
    const page = (await call("GET", "/__operator/seller-ads", null, op)).t;
    ok(/Payments that did not go through/.test(page) && page.includes(mine.host) && />blocked</.test(page) && />2</.test(page) && /Nothing was charged/.test(page) && /never closed/.test(page) && /Older ones that are still unpaid are listed too\./.test(page), "the operator's page lists it: the outcome, the time, the attempts, and that the order stays open");
    ok(w.ads.reviewWord() === "clear" && w.ads.failedPayments().count === 1, "the review word is unchanged (no new alarm); the count rides beside it");
    // Three days on it leaves the count, and stays on its order.
    const t = w.t; w.t += 3 * DAY + MIN;
    const later = (await call("GET", "/__operator/seller-ads.json", null, op)).j;
    ok(later.failedPaymentDrafts.count === 0 && later.failedPaymentDrafts.orders.length === 1 && later.ads.find((x) => x.id === a.id).status === "draft", "after 3 days the count is 0 again; the order is still a draft with its last outcome");
    w.t = t;

    // No number of failed payments closes the order.
    for (let i = 0; i < 40; i++) { w.t += 6 * MIN; await w.hook("payment_intent.payment_failed", { id: "pi_1", object: "payment_intent", metadata: { seller_ad: a.id }, last_payment_error: cardError() }); }
    await w.ranOut(a.sid);
    const many = (await call("GET", "/__operator/seller-ads.json", null, op)).j.ads.find((x) => x.id === a.id);
    ok(many.status === "draft" && many.payTry.n === 42 && !many.endedAt && !many.reason && !many.declined, `42 failed payments: the order is still a draft, neither refused nor ended (${many.status}, ${many.payTry.n})`);
    w.t += 40 * MIN; // past the first card page's time
    const retry = await call("POST", "/api/seller-ads/checkout", { key: a.key });
    ok(retry.status === 200 && /^https:\/\/pay\.test\//.test(retry.j.url) && retry.j.url !== a.c.j.url && w.creates().at(-1).metadata.seller_ad === a.id && (await call("GET", "/__operator/seller-ads.json", null, op)).j.ads.length === 2, `and a fresh card page opens for it (${retry.status})`);

    // The bound on fresh card pages, per order: generous, said kindly, and it closes nothing.
    let fresh = 1, limited = null;
    for (let i = 0; i < 12 && !limited; i++) {
      await call("POST", "/api/seller-ads/cancel", { key: a.key }, { "x-test-ip": `198.51.100.${i}` });
      const r = await call("POST", "/api/seller-ads/checkout", { key: a.key }, { "x-test-ip": `198.51.100.${i}` }); // another address each time: the bound is the order's
      if (r.status === 429) limited = r; else if (r.status === 200) fresh++;
    }
    ok(fresh >= 5 && limited?.status === 429 && Number(limited.retry) > 0 && limited.j.retryAfterSeconds > 0 && /this order/.test(limited.j.error) && /Nothing was charged\./.test(limited.j.error), `one order gets several fresh card pages a minute, then is asked to wait (${fresh} opened; ${limited?.status} ${limited?.j?.error})`);
    const other = await call("POST", "/api/seller-ads/cancel", { key: b.key }, { "x-test-ip": "192.0.2.2" }), bAgain = await call("POST", "/api/seller-ads/checkout", { key: b.key }, { "x-test-ip": "192.0.2.2" });
    ok(other.status === 200 && bAgain.status === 200 && Boolean(bAgain.j.url), "CONTROL: another order is served meanwhile");
    const after = (await call("POST", "/api/seller-ads/status", { key: a.key })).j;
    ok(after.status === "draft", "the order asked to wait is still a draft");
    const wrong = await call("POST", "/api/seller-ads/checkout", { key: `${b.id}.${"A".repeat(43)}` }, { "x-test-ip": "203.0.113.9" });
    ok(wrong.status !== 429 && wrong.status >= 400, `a caller without the order's key spends none of its bound (${wrong.status})`);
  } finally { await new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }); }
}

// ---- The operator's page from named fields ----
{
  const at = new Date(Date.now() - 60 * MIN).toISOString();
  const html = operatorSellerAdsPage("https://agent402.test", { ads: [], paid: 0, waiting: 0, board: { max: 5 }, forSale: true, failedPaymentDrafts: { withinDays: 3, count: 1, orders: [{ id: "ad_0123456789ab", host: "api.<b>x</b>.test", outcome: "expired", at, attempts: 1 }, { id: "ad_0123456789cd", host: "api.old.test", outcome: "declined", at: new Date(Date.now() - 5 * DAY).toISOString(), attempts: 3 }] } });
  ok(/Payments that did not go through/.test(html) && html.includes("api.&lt;b&gt;x&lt;/b&gt;.test") && !html.includes("<b>x</b>") && />expired</.test(html) && />declined</.test(html) && /1 in the last 3 days/.test(html), "the page escapes what it prints, and says how many are of the last 3 days");
  ok(!/Payments that did not go through/.test(operatorSellerAdsPage("https://agent402.test", { ads: [], paid: 0, waiting: 0, board: { max: 5 }, forSale: true, failedPaymentDrafts: { withinDays: 3, count: 0, orders: [] } })), "with none, the page has no such section");
}

// ---- A booted server: the same count on the operator's status word, and the wiring of the two hooks ----
{
  const w = rig(), a = await w.open(1);
  await w.declined(a);
  const FILE = join(TMP, "ads.json"), TOKEN = "seller-ads-failed-operator-token-0123456789";
  writeFileSync(FILE, JSON.stringify(await w.doc.load({ ads: {} })));
  const srv = await bootServer({ stores: "seller-ads-failed", env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, SELLER_ADS: "on", SELLER_ADS_FILE: FILE, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", SPONSORED_LISTINGS: "", CREDITS_SALES: "", POSTHOG_API_KEY: "", MPP_SECRET_KEY: "", STRIPE_SECRET_KEY: "", STRIPE_WEBHOOK_SECRET: "" } });
  try {
    const get = async (p, headers = {}) => { const r = await fetch(`${srv.url}${p}`, { headers }); return { status: r.status, j: await r.json().catch(() => null) }; };
    let opWord = null;
    await waitUntil(async () => { opWord = (await get("/api/gateway-status", { "x-operator-token": TOKEN })).j; return opWord?.sellerAdReview?.failedPaymentDrafts >= 1; }, { deadlineMs: 60_000, stepMs: 500 });
    const pub = (await get("/api/gateway-status")).j, list = (await get("/__operator/seller-ads.json", { "x-operator-token": TOKEN })).j;
    ok(opWord.sellerAdReview?.failedPaymentDrafts === 1 && opWord.sellerAdReview.status === "clear" && !("sellerAdReview" in pub), `the operator's status word carries the count of the last 3 days beside an unchanged word; the public one has neither (${JSON.stringify(opWord.sellerAdReview)})`);
    ok(list.failedPaymentDrafts?.count === 1 && list.failedPaymentDrafts.orders[0].outcome === "declined", "and the booted server's list shows the draft");
  } finally { await srv.stop(); }
  const server = serverSource();
  ok(/onPaymentTryFailed:\s*\(\w+\)\s*=>\s*sellerAds\.paymentTry\(/.test(server) && /onCheckoutExpired:\s*\(\w+\)\s*=>\s*sellerAds\.checkoutExpired\(/.test(server), "src/server.js hands the two events to the ads");
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

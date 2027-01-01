// USDC beside the card on a seller ad's checkout (src/seller-ads-usdc.js,
// src/seller-ads.js), offline on a stub Stripe and a clock this suite moves,
// with the payment events going through the real webhook handler
// (src/stripe-subscriptions.js) and the real routes (src/seller-ads-routes.js):
//   - where USDC is offered and where the card is offered alone;
//   - a payment confirmed late, failed, expired, delivered twice or out of
//     order, and one that is not the price;
//   - an ad starts only once it is both paid and approved;
//   - a refund of a USDC payment is owed and shown with whom it goes to, and
//     is sent only inside the operator's own request;
//   - an approved request is repeated under one key until its outcome is known;
//   - the card's path, and every text with the switch off, as before;
//   - what the pages, the terms and the mails say.
//
//   node scripts/test-seller-ads-usdc.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createJsonDocument } from "../src/json-document.js";

Object.assign(process.env, { SELLER_ADS: "on", SELLER_ADS_USDC: "on", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_WEBHOOK_SECRET: "whsec_stub", EMAIL_FROM: "ads@agent402.test", RESEND_API_KEY: "re_stub" });
for (const k of ["SELLER_ADS_REVIEW", "SELLER_ADS_MAX", "STRIPE_AUTOMATIC_TAX", "STRIPE_WEBHOOK_SECRET_NEXT", "SPONSORED_LISTINGS"]) delete process.env[k];
const { createSellerAds, createAdCounts, PAYING_MS, HOLD_MS } = await import("../src/seller-ads.js");
const { usdcRegionOf } = await import("../src/seller-ads-usdc.js");
const { stablecoinOf } = await import("../src/credits.js");
const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");
const { createCardReversalHooks } = await import("../src/card-reversal-hooks.js");
const { mountSellerAds } = await import("../src/seller-ads-routes.js");
const S = await import("../src/sponsored-switch.js");
const C = await import("../src/seller-ads-copy.js");
const { addBusinessDays } = await import("../src/business-days.js");
const { saleLocationOf } = await import("../src/buyer-location.js");
const { adShell } = await import("../src/sponsored-listing-copy.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const thrown = async (f) => { try { await f(); return null; } catch (e) { return e; } };
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, PRICE = S.SELLER_AD_CENTS, FIVE = Math.ceil(PRICE * 5 / 7);
const NC = { buyerCountry: "US", buyerRegion: "US-NC" }, NY = { buyerCountry: "US", buyerRegion: "US-NY" };
const WALLET = "0x3333333333333333333333333333333333333333", LISTED = "0x4444444444444444444444444444444444444444", OURS = "0x5555555555555555555555555555555555555555";
const TMP = mkdtempSync(join(tmpdir(), "seller-ads-usdc-"));
const order = (n = 1, over = {}) => ({ url: `https://api.seller${n}.test/v1/quote`, method: "POST", name: "Parcel Quotes", text: "Shipping quotes for a parcel from several carriers, by size, weight and postal code.", legalName: `Seller ${n}, Inc.`, country: "US", email: `pay@seller${n}.test`, agree: true, ...over });
const answer402 = () => new Response(JSON.stringify({ x402Version: 2, resource: { url: "https://x.test", description: "Shipping quote" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x1111111111111111111111111111111111111111", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] }), { status: 402, headers: { "content-type": "application/json" } });

let rigs = 0;
const stripeError = (statusCode, message) => Object.assign(new Error(message), { statusCode, type: statusCode === 400 ? "StripeInvalidRequestError" : statusCode === 429 ? "StripeRateLimitError" : "StripeAPIError" });
const noAnswer = () => Object.assign(new Error("the connection was lost"), { type: "StripeConnectionError" });
function rig(set = {}, over = {}) {
  const env = { ...process.env, ...set };
  const w = { t: Date.parse("2027-01-04T12:00:00Z"), dns: new Set(), sessions: new Map(), charges: new Map(), refunds: [], keys: new Map(), calls: [], mails: [], notes: [], events: [], sales: [], names: [{ id: "1", name: "BLOCKED TRADING COMPANY LTD" }], refundStatus: "succeeded", refundFails: 0, faults: [], screen: null, unread: false, env };
  const stripe = {
    webhooks: { constructEvent: (raw) => JSON.parse(String(raw)) },
    checkout: { sessions: {
      create: async (p) => { w.calls.push(["create", p]); if (w.noCrypto && p.allowed_payment_method_types.includes("crypto")) throw Object.assign(new Error("the payment method type is invalid"), { type: "StripeInvalidRequestError" }); if (w.createDown) throw new Error("no answer"); const n = w.sessions.size + 1, s = { id: `cs_test_${n}`, url: `https://pay.test/${n}`, mode: "payment", status: "open", metadata: p.metadata, allowed_payment_method_types: p.allowed_payment_method_types, payment_method_types: p.allowed_payment_method_types.filter((m) => m !== "crypto" || !w.inactive), payment_status: "unpaid", amount_total: PRICE, currency: "usd", payment_intent: null, customer_details: null }; w.sessions.set(s.id, s); return s; },
      retrieve: async (id) => { if (!w.sessions.has(id)) throw new Error("no such session"); return structuredClone(w.sessions.get(id)); },
      expire: async (id) => { w.calls.push(["expire", id]); const s = w.sessions.get(id); if (s.status !== "open" || w.expireFails) throw new Error("only an open session can be expired"); s.status = "expired"; return s; },
    } },
    paymentIntents: { retrieve: async (id) => { w.calls.push(["pi", id]); if (w.unread) throw new Error("no answer"); return { id, latest_charge: structuredClone(w.charges.get(id) ?? null) }; } },
    charges: { retrieve: async (id) => { const c = w.charges.get(id.slice(3)); return { id, ...structuredClone(c), refunded: c.amount_refunded >= c.amount }; } },
    refunds: {
      list: async ({ payment_intent }) => ({ data: w.refunds.filter((r) => r.payment_intent === payment_intent) }),
// As the processor keeps a key: its first answer, a saved error included, for 24 hours; a request under a key still in hand is a 409.
      create: async (p, o) => {
        w.calls.push(["refund", p, o]);
        const k = o.idempotencyKey, had = w.keys.get(k), fault = w.faults.shift();
        if (fault === "never") throw noAnswer();
        if (had?.busy) throw stripeError(409, "a request with this key is in progress");
        if (had && w.t - had.at < DAY) { if (had.error) throw had.error; return structuredClone(had.answer); }
        const kept = { at: w.t, busy: true }; w.keys.set(k, kept);
        if (typeof fault === "object") await fault;
        kept.busy = false;
        if (w.refundFails > 0) { w.refundFails--; throw kept.error = stripeError(400, "insufficient balance"); }
        if (fault === "500") throw kept.error = stripeError(500, "an error on our side");
        const c = w.charges.get(p.payment_intent), standing = w.refunds.filter((r) => r.payment_intent === p.payment_intent && r.status !== "failed").reduce((n, r) => n + r.amount, 0);
        if (standing + p.amount > c.amount) throw kept.error = stripeError(400, "more than the payment has left");
        const r = { id: `re_${w.refunds.length + 1}`, status: w.refundStatus, ...p }; w.refunds.push(r); kept.answer = structuredClone(r);
        if (r.status !== "failed") c.amount_refunded += p.amount;
        if (fault === "lost") throw noAnswer();
        return structuredClone(r);
      },
    },
  };
  w.stripe = stripe;
  const doc = w.doc = createJsonDocument({ name: `seller-ads-usdc-${++rigs}`, file: null, log: () => {} }), n_ = rigs;
  w.make = (doc_ = doc) => createSellerAds({
    stripe: () => stripe, baseUrl: "https://agent402.test", doc: doc_, counts: createAdCounts({ redis: async () => null }), now: () => w.t, log: () => {}, env,
    probe: async () => answer402(), readMarker: async () => null, dnsPublishes: async (host, record) => w.dns.has(`${host} ${record}`),
    sanctionNames: () => w.names, addressListed: () => ({ ok: true }),
    // The real reading of a charge; the lists it would ask are this suite's.
    coinOf: (d) => { const c = stablecoinOf(d); return c && { ...c, screen: w.screen || (c.wallet === LISTED ? "listed" : c.wallet ? "clear" : "unavailable"), blockedHere: c.wallet === OURS }; },
    regionTreatment: (cc) => ({ CU: "blocked", IR: "rejected" })[cc] || null,
    recordSanctions: async (e) => { w.events.push(e); return e; }, recordSale: (s) => { w.sales.push(s); },
    mail: async (kind, ad, extra) => { const m = C.sellerAdEmail(kind, ad, { baseUrl: "https://agent402.test", ...extra }); if (m) (m.to === ad.email ? w.mails : w.notes).push({ kind, ...m }); return true; },
    ...over,
  });
  w.ads = w.make();
  /** Another server: on Postgres its store is a copy of its own of the same row, elsewhere the one document. */
  w.other = () => w.make(process.env.STATE_DATABASE_URL ? createJsonDocument({ name: `seller-ads-usdc-${n_}`, file: null, log: () => {} }) : doc);
  w.get = async (id) => (await w.ads.report()).ads.find((a) => a.id === id);
  w.creates = () => w.calls.filter((c) => c[0] === "create").map((c) => c[1]);
  w.sends = () => w.calls.filter((c) => c[0] === "refund").length;
  w.last = () => [...w.sessions.keys()].at(-1);
  /** Order, prove and open the checkout from `location`. */
  w.open = async (n = 1, location = NC, o = {}) => { const ad = await w.ads.create(order(n, o)); w.dns.add(`${new URL(ad.origin).hostname} ${ad.record}`); const c = await w.ads.checkout(ad.id, ad.token, null, { location }); return { ...ad, c, sid: w.last(), pi: `pi_${w.last()}` }; };
  /** The payment as Stripe holds it: by USDC unless `card`. */
  w.pay = (sid, { card = false, cents = PRICE, charged = cents, currency = "usd", wallet = WALLET, address = card ? { country: "US", postal_code: "27601" } : null, token = "usdc" } = {}) => {
    const pi = `pi_${sid}`;
    Object.assign(w.sessions.get(sid), { status: "complete", payment_status: "paid", amount_total: cents, currency, payment_intent: pi, customer_details: { address } });
    w.charges.set(pi, { amount: charged, currency, amount_refunded: 0, payment_method_details: card ? { type: "card", card: {} } : { type: "crypto", crypto: { buyer_address: wallet, network: "base", token_currency: token } } });
    return pi;
  };
  /** A refund made by hand in the processor's dashboard, and its later word. */
  w.hand = (pi, cents = PRICE, status = "succeeded") => { const r = { id: `re_hand_${w.refunds.length + 1}`, payment_intent: pi, amount: cents, status, metadata: {} }; w.refunds.push(r); w.charges.get(pi).amount_refunded += cents; return r; };
  w.fail = (r) => { r.status = "failed"; w.charges.get(r.payment_intent).amount_refunded -= r.amount; return w.hook("refund.failed", structuredClone(r)); };
  w.refunded = (pi, cents = PRICE) => w.hook("charge.refunded", { id: `ch_${pi}`, payment_intent: pi, amount_refunded: cents, refunded: cents >= PRICE });
  // The webhook, as src/server.js wires it.
  const subs = createStripeSubscriptions({
    stripe, baseUrl: "https://agent402.test", storePath: join(TMP, `subs-${rigs}.json`),
    onPaymentSession: (s) => w.ads.claim(s.id), onPaymentSessionFailed: (s) => w.ads.paymentFailed(s.id), onRefundUpdated: (r) => w.ads.refundUpdated(r),
    ...createCardReversalHooks({ markCardChargeReversed: () => 0, markCardDisputeClosed: () => 0, credits: () => null, sellerAds: () => w.ads }),
  });
  let ev = 0;
  w.hook = async (type, object, id = `evt_${rigs}_${++ev}`) => { try { return await subs.handleWebhook(Buffer.from(JSON.stringify({ id, type, created: 1, data: { object } })), "sig"); } catch (e) { return { error: e.statusCode }; } };
  w.event = (what, sid, id) => w.hook(`checkout.session.${what}`, structuredClone(w.sessions.get(sid)), id);
  /** Paid in USDC and waiting to be read. */
  w.paid = async (n = 1, how = {}) => { const a = await w.open(n); w.pay(a.sid, how); await w.event("completed", a.sid); return a; };
  return w;
}
const offers = (p) => p.allowed_payment_method_types.join();

// ---- The switch ----
{
  const on = { SELLER_ADS: "on", SELLER_ADS_USDC: "on" };
  ok(S.sellerAdsUsdc(on) === true, "SELLER_ADS_USDC=on beside SELLER_ADS=on offers USDC");
  for (const v of [undefined, "", "off", "ON", "true", "1", "yes"]) ok(S.sellerAdsUsdc({ ...on, SELLER_ADS_USDC: v }) === false, `SELLER_ADS_USDC ${JSON.stringify(v)}: off`);
  ok(!S.sellerAdsUsdc({ ...on, SELLER_ADS: "" }) && !S.sellerAdsUsdc({ ...on, SELLER_ADS: "closing" }) && !S.sellerAdsUsdc({}), "and never while no ad is sold");
  ok(!S.sellerAdsUsdc({ ...on, SELLER_ADS_REVIEW: "off" }), "nor while ads start at their payment: USDC needs a person to read the ad first");
}
// ---- Where it is offered ----
{
  const env = { SELLER_ADS: "on", SELLER_ADS_USDC: "on" };
  const at = (headers, viaCdn = true) => usdcRegionOf(saleLocationOf({ headers, viaCdn }), env);
  ok(at({ "cf-ipcountry": "US", "cf-region-code": "NC" }) === "US-NC" && at({ "cf-ipcountry": "US", "cf-region-code": "CA" }) === "US-CA" && at({ "cf-ipcountry": "US", "cf-region-code": "NJ" }) === "US-NJ", "a request the CDN places in a US state is offered USDC");
  for (const [what, h, cdn] of [["New York", { "cf-ipcountry": "US", "cf-region-code": "NY" }], ["Türkiye", { "cf-ipcountry": "TR", "cf-region-code": "34" }], ["China", { "cf-ipcountry": "CN" }], ["Iraq", { "cf-ipcountry": "IQ" }], ["Afghanistan", { "cf-ipcountry": "AF" }], ["the US with no state", { "cf-ipcountry": "US" }], ["no location at all", {}], ["an unknown country", { "cf-ipcountry": "XX", "cf-region-code": "NC" }], ["an anonymity network", { "cf-ipcountry": "T1" }], ["a header sent twice", { "cf-ipcountry": "US", "cf-region-code": ["NC", "NY"] }], ["headers of a request the CDN did not carry", { "cf-ipcountry": "US", "cf-region-code": "NC" }, false]]) ok(at(h, cdn ?? true) === null, `not offered from: ${what}`);
  ok(at({ "cf-ipcountry": "DE", "cf-region-code": "BE" }) === "DE" && at({ "cf-ipcountry": "FR", "cf-region-code": "NC" }) === "FR" && at({ "cf-ipcountry": "CA" }) === "CA", "a request the CDN places in another country is offered USDC, and the country alone is kept");
  ok(usdcRegionOf(NC, { ...env, SELLER_ADS_USDC: "" }) === null, "not offered with the switch off");

  const w = rig(), a = await w.open(1), p = w.creates()[0];
  ok(a.c.usdc === true && offers(p) === "card,crypto" && !("payment_method_types" in p) && p.metadata.pay_with === "card_usdc" && p.metadata.seller_ad === a.id && p.line_items[0].price_data.unit_amount === PRICE && p.line_items[0].price_data.currency === "usd", "a US order opened from a US state: the one checkout offers the card and USDC, at the same price in US dollars");
  ok(p.custom_text.submit.message.length <= 1200 && p.custom_text.submit.message.endsWith("A refund of a payment made in USDC goes back in USDC to the wallet that paid, once we approve it."), "its page says how a USDC payment is refunded, inside the length the page takes");
  for (const [what, location, o] of [["from New York", NY], ["from Türkiye", { buyerCountry: "TR", buyerRegion: "TR-34" }], ["from an unknown place", null], ["from the US with no state", { buyerCountry: "US", buyerRegion: null }]]) {
    const x = rig(), b = await x.open(1, location, o), q = x.creates()[0];
    ok(Boolean(b.c.url) && b.c.usdc === false && offers(q) === "card" && !("pay_with" in q.metadata) && !/USDC/.test(JSON.stringify(q)), `${what}: the card checkout opens, and nothing on it names USDC`);
  }
  // From abroad: offered to a business there, paid, read, and refunded in USDC; the country's own rules keep some to the card.
  const place = (buyerCountry, buyerRegion = null) => ({ buyerCountry, buyerRegion });
  for (const [country, over, from, coin] of [["CA", {}, place("CA", "CA-ON"), true], ["DE", { taxNumber: "DE123456789" }, place("DE"), true], ["JP", {}, place("JP"), true], ["JP", {}, NC, false], ["US", {}, NC, true], ["US", {}, place("DE"), false], ["US", {}, place("RU"), false], ["US", {}, NY, false], ["DE", { taxNumber: "DE123456789" }, NC, false], ["US", {}, place("PR"), true], ["AF", {}, place("AF"), false], ["IQ", {}, place("IQ"), false], ["TR", { taxNumber: "1234567890" }, place("DE"), false], ["TR", { taxNumber: "1234567890" }, NC, false], ["DE", { taxNumber: "DE123456789" }, NY, false], ["DE", { taxNumber: "DE123456789" }, place(null), false]]) {
    const x = rig(); x.stripe.customers = { create: async () => ({ id: "cus_1" }) };
    const b = await x.open(1, from, { country, ...over }), q = x.creates()[0];
    ok(b.c.usdc === coin && offers(q) === (coin ? "card,crypto" : "card") && q.custom_text.submit.message.length <= 1200, `a business in ${country}, opened from ${from.buyerRegion || from.buyerCountry || "an unknown place"}: ${coin ? "card and USDC" : "the card alone"}`);
  }
  {
    const x = rig(); x.stripe.customers = { create: async () => ({ id: "cus_1" }) };
    const b = await x.open(1, place("DE"), { country: "DE", taxNumber: "DE123456789" }); x.pay(b.sid); await x.event("completed", b.sid); await x.ads.tick();
    const got = await x.get(b.id), note = x.notes.find((n) => n.kind === "waiting").text;
    ok(got.status === "waiting" && got.paidWith === "usdc" && got.usdcFrom === "DE" && got.coin.network === "base", "a USDC payment from Germany that names no billing country waits to be read, like any other");
    ok(note.includes("The order gives Germany, and the checkout was opened from Germany. The payment names no billing country, so nothing in it confirms where the payer is.") && note.includes("VAT number: DE123456789"), "the person who reads it has the country, the place, the number");
    await x.ads.decline(b.id, { why: "business" }); await x.ads.approveRefund(b.id, { live: true });
    ok(x.sends() === 1 && ((await x.ads.report()).refundsOwed || []).every((r) => r.state !== "approval"), "declined, its refund goes back in USDC once a person approves it, and not before");
    const y = rig(); y.stripe.customers = { create: async () => ({ id: "cus_1" }) }; const c = await y.open(1, place("DE"), { country: "DE", taxNumber: "DE123456789" }); y.pay(c.sid, { cents: PRICE - 100 }); await y.event("completed", c.sid);
    ok((await y.get(c.id)).reason === "amount" && y.sends() === 0, "a wrong amount from abroad does not start, and is owed back");
    const z = rig(); z.stripe.customers = { create: async () => ({ id: "cus_1" }) }; const d = await z.open(1, place("DE"), { country: "DE", taxNumber: "DE123456789" }); z.pay(d.sid, { address: { country: "AT" } }); await z.event("completed", d.sid);
    ok((await z.get(d.id)).reason === "country", "one that names another billing country is owed back");
  }
  const off = rig({ SELLER_ADS_USDC: "" }), base = rig({ SELLER_ADS_USDC: undefined });
  await off.open(1); await base.open(1, null);
  const bare = (p) => JSON.stringify({ ...p, metadata: null, payment_intent_data: null });
  ok(offers(off.creates()[0]) === "card" && bare(off.creates()[0]) === bare(base.creates()[0]), "switch off: the checkout is the card's own, from the same place");
}
// ---- An open checkout, asked for again from somewhere else ----
{
  const w = rig(), a = await w.open(1);
  ok((await w.ads.checkout(a.id, a.token, null, { location: NC })).url === a.c.url && w.creates().length === 1, "asked again from the same state: the same checkout");
  const r = await w.ads.checkout(a.id, a.token, null, { location: NY });
  ok(r.usdc === false && r.url !== a.c.url && w.sessions.get(a.sid).status === "expired" && offers(w.creates()[1]) === "card" && !(await w.get(a.id)).usdcFrom, "asked again from New York: the one that offers USDC is closed, and a card checkout opens");
  ok((await w.ads.checkout(a.id, a.token, null, { location: NC })).url === r.url && w.creates().length === 2, "a card checkout already open is answered as it is");
  const x = rig(), b = await x.open(1); x.expireFails = true;
  const e = await thrown(() => x.ads.checkout(b.id, b.token, null, { location: NY }));
  ok(e?.statusCode === 409 && !e.message.includes(b.c.url) && x.creates().length === 1, "while that one cannot be closed (a payment on it is under way), no second one opens and its address is not given");
  // An earlier ad of the seller billed in New York.
  const y = rig(), c = await y.open(1, null); y.pay(c.sid, { card: true, address: { country: "US", postal_code: "10001" } }); await y.event("completed", c.sid); await y.ads.decline(c.id, { why: "other" });
  ok((await y.open(1)).c.usdc === false && (await y.open(2)).c.usdc === true, "a seller whose earlier ad was billed in New York is offered the card alone; another seller is not touched by it");
}
// ---- The processor will not open one with USDC ----
{
  const w = rig(); w.noCrypto = true; const a = await w.open(1);
  ok(Boolean(a.c.url) && a.c.usdc === false && w.creates().map(offers).join(" ") === "card,crypto card" && !(await w.get(a.id)).usdcFrom, "refused with USDC (the method is not active): the card checkout opens instead");
  w.pay(a.sid, { card: true }); await w.event("completed", a.sid);
  ok((await w.get(a.id)).status === "waiting" && w.sales.length === 1, "and its card payment is taken as ever");
  const x = rig(); x.createDown = true;
  ok((await thrown(() => x.open(1)))?.statusCode === 503 && x.creates().length === 1, "any other failure opens nothing, and is not tried twice");
}
// ---- Card, on a checkout that offered both ----
{
  const w = rig(), a = await w.open(1); w.pay(a.sid, { card: true }); await w.event("completed", a.sid);
  const got = await w.get(a.id);
  ok(got.status === "waiting" && !("paidWith" in got) && !("usdcFrom" in got) && !("coin" in got) && got.billing.postalCode === "27601", "paid by card: a card ad, with nothing about USDC kept on it");
  ok(/A person here approves the refund, and we send it back to your card within 2 business days of declining the ad, or of that deadline\./.test(w.mails[0].text) && !/USDC|automatically/.test(w.mails[0].text), "its receipt is the card's");
  await w.ads.decline(a.id, { why: "kind" });
  ok(w.sends() === 0 && (await w.get(a.id)).refunds[0].state === "approval" && /we owe you your whole payment of \$10\.00\. We send it back to your card by Wednesday, January 6, 2027 \(2027-01-06 12:00 UTC\)\. That time does not apply while the payment is disputed, while a sanctions check holds the refund, or if the card processor refuses it\./.test(w.mails.at(-1).text), "declined: its price is owed back to the card, and nothing is sent");
  const x = rig(), b = await x.open(1); x.pay(b.sid, { card: true, address: { country: "CA" } }); await x.event("completed", b.sid);
  ok((await x.get(b.id)).reason === "country" && x.sends() === 0 && (await x.ads.report()).refundsOwed[0].why === "country", "a card billed in another country is owed back in full, and waits the same way");
  // The terms name five business days from turning the payment away: the mail gives the amount and that day, counted from the refund's own moment.
  const xr = (await x.get(b.id)).refunds[0], xBy = C.refundSendBy(xr);
  ok(xBy === new Date(addBusinessDays(Date.parse(xr.at), 5)).toISOString() && xr.at === (await x.get(b.id)).endedAt && (await x.ads.report()).refundsOwed[0].sendBy === xBy && (await x.ads.report()).refundsOwed[0].overdue === false, `its time is five business days from the moment the payment was turned away, and our list carries it (${xr.at} to ${xBy})`);
  ok(x.mails.at(-1).text.includes(`Your card is billed in a different country from the one you gave. It did not run, and we owe you your whole payment of $10.00. We send it back to your card by ${C.dayWords(xBy)}. ${C.SELLER_AD_SEND_EXCEPT} A refund it refuses is still owed to you.`) && !/once we approve the refund/.test(x.mails.at(-1).text), `its seller is told the amount and the day the terms name (${x.mails.at(-1).text.split("\n\n")[0]})`);
  const xs = await x.ads.status(b.id, b.token);
  ok((xs.refunds?.[0]?.sendBy === xBy && xs.refunds[0].state === `owed to you. A person here approves it, and we send it to the card that paid by ${C.dayWords(xBy)}. ${C.SELLER_AD_SEND_EXCEPT.slice(0, -1)}`), `its private page names the same day (${JSON.stringify(xs?.refunds?.[0])})`);
  const y = rig({ SELLER_ADS_USDC: "" }), c = await y.open(1); y.pay(c.sid, { card: true }); await y.event("completed", c.sid);
  ok((await y.get(c.id)).status === "waiting" && !y.calls.some((x) => x[0] === "pi"), "switch off: the card path asks the processor for nothing more than it did");
}

// ---- A card refund is sent by the operator's approval alone ----
{
  const live = { live: true }, res = async (w, id) => (await w.ads.approveRefund(id, live)).refunds.map((r) => r.result).join();
  const cardPaid = async (w, n = 1, how = {}) => { const a = await w.open(n); w.pay(a.sid, { card: true, ...how }); await w.event("completed", a.sid); return a; };
  const days = async (w, n) => { for (let i = 0; i < n; i++) { w.t += DAY; await w.ads.tick(); await w.make().tick(); } };
  // Every way a card payment comes to be owed back, none of them sent.
  const ways = {
    declined: async (w) => { const a = await cardPaid(w); await w.ads.decline(a.id, { why: "words" }); return a; },
    not_read: async (w) => { const a = await cardPaid(w); await days(w, 3); return a; },
    country: async (w) => cardPaid(w, 1, { address: { country: "CA" } }),
    amount: async (w) => cardPaid(w, 1, { cents: PRICE - 100 }),
    ended: async (w) => { const a = await cardPaid(w); await w.ads.approve(a.id); await w.ads.end(a.id); return a; },
    paused: async (w) => { const a = await cardPaid(w); await w.ads.approve(a.id); await w.ads.setPaused(a.id, true); await days(w, 7); return a; },
    warned: async (w) => { const a = await cardPaid(w); await w.ads.approve(a.id); await w.ads.fraudWarning(a.pi); return a; },
    dispute_won: async (w) => { const a = await cardPaid(w); await w.ads.approve(a.id); await w.ads.paymentReversed(a.pi, "charge.dispute.created", { disputeId: "dp_1" }); await w.ads.end(a.id); await w.ads.disputeClosed(a.pi, { won: true, disputeId: "dp_1" }); return a; },
  };
  for (const [what, make] of Object.entries(ways)) {
    const w = rig(), a = await make(w); await w.event("completed", a.sid); await days(w, 4);
    const rows = (await w.ads.report()).refundsOwed;
    ok(w.sends() === 0 && rows?.length === 1 && rows[0].payment === a.pi && rows[0].state === "waits for your approval" && rows[0].to.method === "the card that paid" && !("wallet" in rows[0].to) && !("walletScreen" in rows[0]) && Number.isFinite(Date.parse(rows[0].since)) && w.ads.reviewWord() === "due", `${what}: listed as owed since its day, and after four more days nothing is sent`);
    ok(await res(w, a.id) === "sent" && w.sends() === 1 && w.refunds[0].payment_intent === a.pi && w.refunds[0].amount === Math.round(rows[0].amount * 100) && !("refundsOwed" in (await w.ads.report())) && (await thrown(() => w.ads.approveRefund(a.id, live)))?.statusCode === 409 && w.sends() === 1, `${what}: approved, one refund is sent, and only one`);
  }
  // The same key until Stripe answers.
  for (const fault of ["lost", "never", "500"]) {
    const w = rig(), a = await ways.declined(w); w.faults.push(fault);
    ok(await res(w, a.id) === "unconfirmed" && (await w.ads.report()).refundsOwed.length === 1, `${fault}: no known answer, so it stays owed`);
    await w.ads.tick();
    if (fault !== "lost") { await res(w, a.id); const keys = w.calls.filter((c) => c[0] === "refund").map((c) => c[2].idempotencyKey); ok(new Set(keys).size === 1, `${fault}: approved again, the same key is used`); }
    ok(w.refunds.length === (fault === "500" ? 0 : 1), `${fault}: never two refunds`);
  }
  // Two servers, one approval each at once.
  { const w = rig(), a = await ways.declined(w); const r = await Promise.all([w.ads, w.make(), w.make()].map((s) => s.approveRefund(a.id, live).catch((e) => e))); await w.ads.tick();
    ok(w.refunds.length === 1 && r.length === 3 && !("refundsOwed" in (await w.ads.report())), "three servers approve at once: one refund"); }
  // One made in the dashboard settles it; one that fails brings it back.
  { const w = rig(), a = await ways.declined(w), h = w.hand(a.pi); await w.refunded(a.pi);
    ok(!("refundsOwed" in (await w.ads.report())) && (await w.get(a.id)).refunds[0].byHand === true, "refunded in the dashboard: no longer owed");
    await w.fail(h); ok((await w.ads.report()).refundsOwed?.[0]?.state === "waits for your approval" && w.sends() === 0, "and that one failing, owed again, nothing sent"); }
  // A dispute while it is owed.
  { const w = rig(), a = await ways.declined(w); await w.ads.tick(); const told = w.notes.filter((n) => n.kind === "owed").length;
    await w.ads.paymentReversed(a.pi, "charge.dispute.created", { disputeId: "dp_2" }); await days(w, 2);
    const row = (await w.ads.report()).refundsOwed[0];
    ok(/disputed: nothing is sent until the bank decides/.test(row.state) && await res(w, a.id) === "disputed" && w.sends() === 0 && w.notes.filter((n) => n.kind === "owed").length === told && w.ads.reviewWord() === "clear", "disputed while it is owed: it is listed, not sent, and waits on the bank");
    ok((await w.ads.status(a.id, a.token)).refunds[0].state === "waiting for the bank to decide the dispute on your payment", "its seller's page says so");
    await w.ads.disputeClosed(a.pi, { won: true, disputeId: "dp_2" }); await w.ads.paymentReversed(a.pi, "charge.dispute.created", { disputeId: "dp_2" }); await w.ads.tick();
    ok(w.notes.filter((n) => n.kind === "owed").length === told + 1 && await res(w, a.id) === "sent" && w.refunds.length === 1, "decided for us: owed again, we are told at once, and an approval sends it");
    { const v = rig(), c = await cardPaid(v), owed = () => v.notes.filter((n) => n.kind === "owed"); await v.ads.approve(c.id); await v.ads.paymentReversed(c.pi, "charge.dispute.created", { disputeId: "dp_e" }); await v.ads.end(c.id); await v.ads.tick(); const before = owed().length;
      await v.ads.disputeClosed(c.pi, { won: true, disputeId: "dp_e" }); await v.ads.tick(); await v.ads.tick();
      ok(before === 0 && owed().length === 1 && owed()[0].text.includes(c.id) && v.sends() === 0, "an ad we ended under a dispute, then decided for us: we are mailed what is owed, once, and nothing is sent"); }
    { const v = rig(), c = await ways.declined(v); await v.ads.paymentReversed(c.pi, "charge.dispute.created", { disputeId: "dp_9" }); v.t = Date.parse("2027-01-20T12:00:00Z"); await v.ads.disputeClosed(c.pi, { won: true, disputeId: "dp_9" }); const r = (await v.ads.report()).refundsOwed[0]; ok(r.sendBy === "2027-01-22T12:00:00.000Z" && r.since.startsWith("2027-01-04") && r.overdue === false, "the time we name does not run while the payment is disputed: it is counted from the bank's decision, and the list still says since when it is owed"); }
    const l = rig(), b = await ways.declined(l); await l.ads.disputeClosed(b.pi, { won: false, status: "lost", amountCents: PRICE, currency: "usd", disputeId: "dp_3" }); await l.ads.paymentReversed(b.pi, "charge.dispute.created", { disputeId: "dp_3" }); await l.ads.tick();
    ok(!("refundsOwed" in (await l.ads.report())) && l.sends() === 0 && (await l.ads.status(b.id, b.token)).refunds[0].state === "returned by the bank" && (await thrown(() => l.ads.approveRefund(b.id, live)))?.statusCode === 409, "decided against us: the bank returned it, and nothing more is owed or sent"); }
  // What the seller's page says of an owed refund stays true: refused by the processor, and past the time we named.
  { const w = rig(), a = await ways.declined(w), said = async () => (await w.ads.status(a.id, a.token)).refunds[0].state;
    ok(await said() === "owed to you. A person here approves it, and we send it to the card that paid by Wednesday, January 6, 2027 (2027-01-06 12:00 UTC). " + C.SELLER_AD_SEND_EXCEPT.slice(0, -1), "a declined ad's page names the time for sending and what it does not cover");
    w.t += 3 * DAY; ok(/later than the time we named/.test(await said()), "past it, the page says so");
    w.refundFails = 1; await res(w, a.id); ok(/still owed to you\. The card processor has not confirmed it/.test(await said()), "refused by the processor, it says that it is still owed"); }
  // The promise, in both settings of the read-first switch and with USDC on and off.
  { const pageOf = (env) => C.sellerAdsOrderPage("https://agent402.test", { adShell, jsSrc: (f) => `/js/${f}`, countries: ["US"], max: 5, env }), base = { ...process.env, SELLER_ADS: "on" };
    const on = pageOf({ ...base, SELLER_ADS_USDC: "on" }), card = pageOf({ ...base, SELLER_ADS_USDC: "" }), atPay = { ...base, SELLER_ADS_USDC: "", SELLER_ADS_REVIEW: "off" };
    ok(on.includes("within 2 business days of that, to the card or the wallet that paid. " + C.SELLER_AD_SEND_EXCEPT) && card.includes("within 2 business days of that, to the card that paid. " + C.SELLER_AD_SEND_EXCEPT) && !/wallet that paid/.test(card), "the order page names the card alone with USDC off, and both with it on");
    ok(!/2 business days/.test(pageOf(atPay)) && !/2 business days/.test(C.sellerAdTerms("https://agent402.test", atPay)) && /2 business days/.test(C.sellerAdTerms("https://agent402.test", { ...base, SELLER_ADS_USDC: "" })), "while ads start at their payment none is declined, and neither text names that time");
    ok(pageOf({ SELLER_ADS: "" }) === null, "with ads off the order page is not served"); }
  // Rows an earlier release left.
  for (const state of ["due", "failed", "owed"]) {
    const w = rig(), a = await ways.declined(w); await w.doc.update((cur) => { Object.assign(cur.ads[a.id].refunds[0], { state, attempts: 2, triedAt: new Date(w.t).toISOString() }); return cur; }, { fallback: { ads: {} } });
    await w.ads.tick(); await w.ads.tick();
    ok(w.sends() === 0 && (await w.ads.report()).refundsOwed?.length === 1 && await res(w, a.id) === "unconfirmed" && w.sends() === 0, `a row left ${state}: listed, and held back while its last try may still show`);
    w.t += 2 * HOUR; ok(await res(w, a.id) === "sent" && w.refunds.length === 1, `a row left ${state}: then sent by an approval, once`);
  }
  // The time the terms name, and our reminders before it.
  { const w = rig(), a = await cardPaid(w); await w.ads.approve(a.id); w.t = Date.parse("2027-01-06T12:00:00Z"); await w.ads.end(a.id);
    await w.ads.tick(); const by = (await w.ads.report()).refundsOwed[0].sendBy;
    ok(by === "2027-01-13T12:00:00.000Z" && (await w.ads.report()).refundsOwed[0].overdue === false, "an ad we ended on a Wednesday: five business days end the next Wednesday, the weekend left out");
    ok([["2027-01-08T20:00:00Z", "2027-01-15T20:00:00.000Z"], ["2027-01-09T02:00:00Z", "2027-01-15T02:00:00.000Z"]].every(([at, end]) => C.refundSendBy({ why: "ended_by_us", at }) === end) && ["declined", "not_read"].every((why) => C.refundSendBy({ why, at: "2027-01-07T12:00:00Z" }) === "2027-01-11T12:00:00.000Z") && C.TURNED_AWAY_WHY.join() === "no_place,country,seller_running,not_sold,no_order,amount" && C.TURNED_AWAY_WHY.every((why) => C.refundSendBy({ why, at: "2027-01-07T12:00:00Z" }) === "2027-01-14T12:00:00.000Z" && C.refundSendBy({ why, at: "2027-01-07T12:00:00Z", from: "2027-01-08T20:00:00Z" }) === "2027-01-15T20:00:00.000Z") && ["region", "wallet", "second_payment", "blocked", "dispute_part", undefined].every((why) => C.refundSendBy({ why, at: by }) === null), "from a Friday and from a Saturday; a decline and an ad not read have two business days, a payment turned away has five from that moment, and one from a place or wallet we cannot take, or a second payment, has no time named");
    for (let t = 0; t < 6.5 * 24; t++) { w.t += HOUR; await w.ads.tick(); }
    const before = w.notes.filter((n) => n.kind === "owed");
    ok(before.length === 7 && before.every((n) => n.subject === "1 seller ad refund owed, send by 2027-01-13" && n.text.includes(`1. Due by 2027-01-13 12:00 UTC: ${(FIVE / 100).toFixed(2)} USD back to the card that paid, because we ended the ad.\nWaits for your approval.`) && n.text.includes(`Order: ${a.id}.`) && n.text.includes('POST https://agent402.test/__operator/seller-ads/refund-approve with {"id": "<the order>", "live": true}')), `we are mailed at once and each day before it, with the day in the subject (${before.length})`);
    await days(w, 2); ok(w.notes.at(-1).subject === "OVERDUE: 1 seller ad refund past the time we named" && w.notes.at(-1).text.includes(`1. OVERDUE, due by 2027-01-13 12:00 UTC: ${(FIVE / 100).toFixed(2)} USD`) && (await w.ads.report()).refundsOwed[0].overdue === true && w.sends() === 0, "past it, the note and the list say so, and still nothing is sent by itself"); }
  // A running card ad refunded in full in the dashboard, and that refund failing later.
  { const w = rig(), a = await cardPaid(w); await w.ads.approve(a.id); const h = w.hand(a.pi); await w.refunded(a.pi); const was = await w.get(a.id);
    ok(was.status === "ended" && was.reason === "refunded_in_full" && was.refunds[0].state === "done" && !("refundsOwed" in (await w.ads.report())), "a running card ad refunded in the dashboard ends, and owes nothing");
    await w.fail(h); await w.ads.tick(); ok((await w.ads.report()).refundsOwed?.[0]?.amount === PRICE / 100 && w.sends() === 0 && await res(w, a.id) === "sent", "that refund fails later: it is owed again, and an approval sends it"); }
  // The time for an ad nobody read runs from the end of its wait, however late the minute job comes.
  { const w = rig(), a = await cardPaid(w), end_ = Date.parse((await w.get(a.id)).reviewBy); w.t = end_ + 2 * DAY; await w.ads.tick(); const r = (await w.ads.report()).refundsOwed[0];
    ok(r.since === new Date(end_).toISOString() && r.sendBy === C.refundSendBy({ why: "not_read", at: end_ && new Date(end_).toISOString() }) && w.mails.at(-1).text.includes(`by ${C.dayWords(r.sendBy)}. `), "a server away for two days does not move the date we named");
    const v = rig(), b = await cardPaid(v); await v.ads.approve(b.id); await v.ads.setPaused(b.id, true); const from = v.t; v.t += 9 * DAY; await v.ads.tick(); ok((await v.ads.report()).refundsOwed[0].since === new Date(from + 7 * DAY).toISOString(), "nor does it for an ad paused past its limit"); }
  // A second payment for an ad whose own payment is disputed.
  { const w = rig(), a = await cardPaid(w); await w.ads.approve(a.id);
    w.sessions.set("cs_two", { ...structuredClone(w.sessions.get(a.sid)), id: "cs_two", payment_intent: "pi_two" }); w.charges.set("pi_two", { ...structuredClone(w.charges.get(a.pi)), amount_refunded: 0 }); await w.event("completed", "cs_two");
    await w.ads.paymentReversed(a.pi, "charge.dispute.created", { disputeId: "dp_two" });
    ok((await w.get(a.id)).pausedBy === "dispute" && await res(w, a.id) === "sent" && w.refunds[0].payment_intent === "pi_two" && w.sends() === 1, "its refund can be approved, and nothing is sent on the disputed one"); }
  // One mail a day for all of them, whatever their number, the first due first, with those on their way.
  { const w = rig(), mails = () => w.notes.filter((n) => n.kind === "owed");
    const late = await cardPaid(w, 1); await w.ads.decline(late.id, { why: "words" });
    w.t += 3 * DAY; const ended = await cardPaid(w, 2); await w.ads.approve(ended.id); await w.ads.end(ended.id);
    const none = await cardPaid(w, 3, { address: { country: "CA" } }), way = await cardPaid(w, 4); await w.ads.decline(way.id, { why: "kind" }); w.refundStatus = "pending"; await res(w, way.id);
    await Promise.all([w.ads, w.make(), w.make()].map((s) => s.tick())); for (let h = 0; h < 23; h++) { w.t += HOUR; await Promise.all([w.ads.tick(), w.make().tick()]); }
    const m = mails()[0], order = [late, way, ended, none].map((x) => m.text.indexOf(`Order: ${x.id}.`));
    ok(mails().length === 1 && order.every((x) => x > 0) && order[0] < order[1] && order[1] < Math.min(order[2], order[3]), `four refunds on four ads, three servers, 23 hours: one mail, with all four, the first due first (${order})`);
    // The ad we ended and the payment billed abroad are owed from one moment and due the same day (TURNED_AWAY_WHY): either may come first.
    ok(m.subject === "OVERDUE: 1 seller ad refund past the time we named, 4 in all" && /1\. OVERDUE, due by 2027-01-06/.test(m.text) && m.text.split("OVERDUE").length === 2 && /3 seller ad refunds wait for your approval/.test(m.text) && /Approved and sent: the card processor has not finished it/.test(m.text), "the late one is marked, and the approved one is said to be on its way");
    for (const x of [late, ended, none]) { w.refundStatus = "succeeded"; await res(w, x.id); } w.refunds[0].status = "pending"; await w.ads.tick(); w.t += HOUR; await w.ads.tick();
    ok(w.ads.reviewWord() === "refund-pending" && mails().length === 2 && mails()[1].subject === "1 seller ad refund on the way" && /No refund waits for your approval/.test(mails()[1].text), "only the one on its way is left: the status word and the daily mail still say so");
    w.t += 4 * DAY; await w.ads.tick(); ok(mails().length === 3 && /^OVERDUE/.test(mails()[2].subject), "and mark it once its time has passed");
    w.refunds[0].status = "succeeded"; await w.hook("refund.updated", structuredClone(w.refunds[0])); w.t += 2 * DAY; await w.ads.tick(); ok(mails().length === 3 && w.ads.reviewWord() === "clear", "it succeeds: no more mails, and the word is clear"); }
  // One count of business days for the page, the mails and the list: a holiday is none.
  { const at = (iso) => C.refundSendBy({ why: "declined", at: iso });
    ok(at("2026-12-24T15:00:00Z") === "2026-12-29T15:00:00.000Z" && at("2026-12-31T15:00:00Z") === "2027-01-05T15:00:00.000Z" && at("2027-07-02T15:00:00Z") === "2027-07-07T15:00:00.000Z" && at("2027-06-17T15:00:00Z") === "2027-06-21T15:00:00.000Z" && C.refundSendBy({ why: "ended_by_us", at: "2027-11-22T15:00:00Z" }) === "2027-11-30T15:00:00.000Z", "Christmas, New Year's Day, a July 4 kept on a Monday and Thanksgiving are no business days; a holiday on a Saturday moves nothing");
    const w = rig(); w.t = Date.parse("2026-12-24T15:00:00Z"); const a = await ways.declined(w), said = async () => (await w.ads.status(a.id, a.token)).refunds[0].state;
    w.t = Date.parse("2026-12-29T14:00:00Z"); await w.ads.tick(); const r = (await w.ads.report()).refundsOwed[0];
    ok(!/later than/.test(await said()) && r.overdue === false && r.sendBy === "2026-12-29T15:00:00.000Z" && !/OVERDUE/.test(w.notes.at(-1).subject + w.notes.at(-1).text), "declined on December 24: on the 29th neither the page, the list nor the mail says that we are late");
    w.t += 2 * HOUR; ok(/later than the time we named/.test(await said()) && (await w.ads.report()).refundsOwed[0].overdue === true, "and two hours on, page and list say so together");
    const { BUSINESS_DAYS_LINE } = await import("../src/business-days.js"), terms = C.sellerAdTerms("https://agent402.test", { ...process.env, SELLER_ADS: "on" });
    ok(terms.split(BUSINESS_DAYS_LINE).length === 2 && /within 5 business days; your bank may take longer to show it\. That time does not apply while the payment is disputed/.test(terms), "the terms say what a business day is, and what neither time covers"); }
  // One note a day, whichever servers run, kept through a mail outage, and none once it is sent.
  { let down = false; const said = []; const w = rig({}, { mail: async (kind, ad, extra) => { if (down) return false; await new Promise((r) => setImmediate(r)); const m = C.sellerAdEmail(kind, ad, { baseUrl: "https://agent402.test", ...extra }); if (kind === "owed") said.push(m); return true; } });
    const a = await ways.declined(w), all = [w.ads, w.make(), w.make()], pass = () => Promise.all(all.map((s) => s.tick()));
    for (let h = 0; h < 24; h++) { await pass(); w.t += HOUR; }
    ok(said.length === 1 && said[0].subject === "1 seller ad refund owed, send by 2027-01-06", `three servers, one day: one note (${said.length})`);
    await pass(); ok(said.length === 2 && said[1].text.includes("1. Due by 2027-01-06 12:00 UTC: "), "the next day one more, before the time we named");
    down = true; w.t += DAY; await pass(); await pass(); down = false; const back = w.make(); w.t += MIN; await Promise.all([back.tick(), pass()]);
    ok(said.length === 3 && said[2].subject.startsWith("OVERDUE: "), "the mail away at the time it fell due: sent once it is back, by one server, and marked overdue");
    w.refundFails = 1; await res(w, a.id); w.t += MIN; await pass(); const inDay = said.length; w.t += DAY; await pass(); ok(inDay === 3 && said.length === 4 && said[3].text.includes("The last try did not go through: insufficient balance"), "a refund the processor refuses: the next daily mail gives its reason, and there is no other");
    await res(w, a.id); for (let d = 0; d < 3; d++) { w.t += DAY; await pass(); } ok(said.length === 4 && w.refunds.length === 1, "sent, the notes stop"); }
  // Its seller is told that a refund was sent, once Stripe says it succeeded, once.
  { const of = (w) => w.mails.filter((m) => m.kind === "refunded"), ticks = async (w, n) => { for (let i = 0; i < n; i++) { w.t += MIN; await Promise.all([w.ads.tick(), w.make().tick(), w.make().tick()]); } };
    const w = rig(), a = await ways.declined(w); await ticks(w, 2); ok(of(w).length === 0, "owed: its seller is not told that anything was sent");
    await res(w, a.id); await w.hook("refund.updated", structuredClone(w.refunds[0])); await w.refunded(a.pi); await ticks(w, 3); await days(w, 2);
    ok(of(w).length === 1 && of(w)[0].to === "pay@seller1.test" && of(w)[0].subject === "Your Agent402 ad refund was sent" && of(w)[0].text.startsWith("We sent your refund of $10.00 to the card that paid. Your bank can take some days to show it.\n\n") && !/USDC|wallet/.test(of(w)[0].text), "sent to a card: its seller is told the amount and the card, once, over three servers and later events");
    const u = rig(), b = await u.paid(1); await u.ads.decline(b.id, { why: "other" }); await res(u, b.id); await ticks(u, 3);
    ok(of(u).length === 1 && of(u)[0].text.startsWith("We sent your refund of $10.00 in USDC to the wallet that paid, on base.\n\n") && !of(u)[0].text.includes(WALLET) && !/card|bank/i.test(of(u)[0].text), "sent in USDC: the wallet that paid and its network, with no address and no word of a card");
    const p = rig(), c = await ways.declined(p); p.refundStatus = "pending"; await res(p, c.id); await ticks(p, 3); const early = of(p).length;
    p.refunds[0].status = "succeeded"; await p.hook("refund.updated", structuredClone(p.refunds[0])); await ticks(p, 3);
    ok(early === 0 && of(p).length === 1, "pending: nothing is said until it has succeeded");
    const f = rig(), d = await ways.declined(f); f.refundStatus = "pending"; await res(f, d.id); await ticks(f, 2); const n = f.notes.filter((x) => x.kind === "owed").length; await f.fail(f.refunds[0]); f.t += DAY; await ticks(f, 2);
    ok(of(f).length === 0 && n === 1 && f.notes.filter((x) => x.kind === "owed").length === 2 && /The last try did not go through: refund re_1 came back/.test(f.notes.at(-1).text), "failed: its seller is told nothing, and we are told");
    f.refundStatus = "succeeded"; await res(f, d.id); await ticks(f, 2); ok(of(f).length === 1, "sent anew and succeeded: then its seller is told");
    const h = rig(), e = await ways.declined(h); h.hand(e.pi); await h.refunded(e.pi); await ticks(h, 2); ok(of(h).length === 1, "made in the dashboard: told the same way");
    let down = true; const got = []; const o = rig({}, { mail: async (kind, ad, extra) => { if (down) return false; got.push([kind, C.sellerAdEmail(kind, ad, { baseUrl: "https://agent402.test", ...extra })]); return true; } }), g = await ways.declined(o); await res(o, g.id); await ticks(o, 3); down = false; await ticks(o, 12);
    ok(got.filter(([k]) => k === "refused").length === 1 && got.filter(([k]) => k === "refunded").length === 1 && /It did not run, and your whole payment was refunded\./.test(got.find(([k]) => k === "refused")[1].text), "the mail away through both: each goes once when it is back, and the late one says that the payment was refunded");
    const z = rig(), y = await ways.declined(z); await z.ads.disputeClosed(y.pi, { won: false, status: "lost", amountCents: PRICE, currency: "usd", disputeId: "dp_z" }); await ticks(z, 2); ok(of(z).length === 0, "returned by the bank in a dispute: we sent nothing, and say nothing of it"); }
  // The reminders to read an ad: after 24 and after 48 hours, one each, whichever servers run or start again.
  { const reads = (w) => w.notes.filter((n) => n.kind === "waiting"), hours = async (w, n) => { for (let i = 0; i < n; i++) { w.t += HOUR; await Promise.all([w.make().tick(), w.make().tick(), w.ads.tick()]); } };
    const w = rig(), a = await cardPaid(w); await Promise.all([w.ads.tick(), w.make().tick()]); await hours(w, 23); const first = reads(w).length; await hours(w, 1); const day1 = reads(w).length; await hours(w, 23); const before2 = reads(w).length; await hours(w, 1); const day2 = reads(w).length; await hours(w, 23);
    ok([first, day1, before2, day2, reads(w).length].join() === "1,2,2,3,3" && /24 hours into its wait/.test(reads(w)[1].text) && /48 hours into its wait/.test(reads(w)[2].text), `one note at the payment, one at 24 hours, one at 48, over new servers each hour (${[first, day1, before2, day2, reads(w).length]})`);
    await hours(w, 24); ok(reads(w).length === 3 && (await w.get(a.id)).reason === "not_read", "none after its wait has ended");
    for (const [what, stop] of [["approved", (x, b) => x.ads.approve(b.id)], ["declined", (x, b) => x.ads.decline(b.id, { why: "other" })], ["disputed", (x, b) => x.ads.paymentReversed(b.pi, "charge.dispute.created", { disputeId: "dp_r" })], ["refunded in the dashboard", (x, b) => { x.hand(b.pi); return x.refunded(b.pi); }], ["held on a match", (x, b) => x.doc.update((cur) => { cur.ads[b.id].check = { ...cur.ads[b.id].check, ok: false, listed: true }; return cur; }, { fallback: { ads: {} } })]]) {
      const x = rig(), b = await cardPaid(x); await hours(x, 2); await stop(x, b); await hours(x, 60); ok(reads(x).length === 1, `${what} inside the first day: no reminder to read it`); }
    const d = rig(), e = await cardPaid(d); await hours(d, 30); await d.ads.paymentReversed(e.pi, "charge.dispute.created", { disputeId: "dp_s" }); await hours(d, 50); const held = reads(d).length; await d.ads.disputeClosed(e.pi, { won: true, disputeId: "dp_s" }); await hours(d, 10); const back = reads(d).length; await hours(d, 20);
    ok(held === 2 && back === 3 && reads(d).length === 4 && /48 hours into its wait/.test(reads(d)[3].text), "a dispute stops the reminders; decided for us we are told once, and the 48 hour one follows by the time it had left");
    let down = false; const got = []; const m = rig({}, { mail: async (kind) => { if (down) return false; got.push(kind); return true; } }); await cardPaid(m); await m.ads.tick(); down = true; await hours(m, 26); down = false; await hours(m, 3);
    ok(got.filter((k) => k === "waiting").length === 2, "the mail away at 24 hours: that reminder goes once when it is back"); }
  // A second refund owed inside the day of a mail is in the next one.
  { const w = rig(), a = await ways.declined(w); await w.ads.tick(); const n = w.notes.filter((x) => x.kind === "owed").length;
    w.sessions.set("cs_more", { ...structuredClone(w.sessions.get(a.sid)), id: "cs_more", payment_intent: "pi_more" }); w.charges.set("pi_more", { ...structuredClone(w.charges.get(a.pi)), amount_refunded: 0 }); await w.event("completed", "cs_more"); await w.ads.tick(); const inDay = w.notes.filter((x) => x.kind === "owed").length; w.t += DAY; await w.ads.tick();
    ok((await w.ads.report()).refundsOwed.length === 2 && n === 1 && inDay === 1 && w.notes.filter((x) => x.kind === "owed").length === 2 && /^2 seller ad refunds owed/.test(w.notes.at(-1).subject) && await res(w, a.id) === "sent,sent" && new Set(w.refunds.map((r) => r.payment_intent)).size === 2, "a second payment for a declined ad: owed, and in the next daily mail with the first, one refund for each payment"); }
}
// ---- Paid in USDC: it waits, whatever happens, until a person approves it ----
{
  const w = rig(), a = await w.open(1);
  ok((await thrown(() => w.ads.approve(a.id)))?.statusCode === 409 && (await w.get(a.id)).status === "draft", "approved before it is paid: refused, nothing starts");
  w.pay(a.sid); await Promise.all([w.event("completed", a.sid, "evt_one"), w.event("completed", a.sid, "evt_one"), w.event("completed", a.sid, "evt_two"), w.make().claim(a.sid)]); await w.event("completed", a.sid);
  const got = await w.get(a.id);
  ok(got.status === "waiting" && got.paidWith === "usdc" && got.coin.network === "base" && got.usdcFrom === "US-NC" && w.sales.length === 1 && w.mails.length === 1 && w.sends() === 0, "delivered five times: one paid ad that waits, one sale, one receipt, no refund");
  ok(!JSON.stringify(got).toLowerCase().includes(WALLET), "the paying wallet is not kept on the record");
  await w.ads.tick(); w.t += 2 * DAY; await w.ads.tick();
  ok((await w.get(a.id)).status === "waiting" && !(await w.get(a.id)).startsAt && w.ads.any() === false, "payment alone never starts it");
  const n = w.notes.find((x) => x.kind === "waiting").text;
  ok(n.includes("Paid in USDC on base. USDC is offered only when the checkout is opened in the country of the business. The order gives United States, and the checkout was opened from United States (US-NC). The payment names no billing country, so nothing in it confirms where the payer is.") && n.includes("it does not start: its whole price is owed back in USDC, and nothing is sent until you approve that refund") && !/refunded to the card/.test(n) && !n.includes(WALLET), "the person who reads it is told the method, the three things that say where it is, and that no clock sends a refund");
  await w.ads.approve(a.id);
  ok((await w.get(a.id)).status === "active" && w.ads.any() === true, "paid and approved: it starts");
  // A checkout that said an ad starts at its payment still waits when USDC paid it.
  const x = rig(), b = await x.open(1); await x.pay(b.sid); x.env.SELLER_ADS_REVIEW = "off"; x.env.SELLER_ADS_USDC = ""; await x.event("completed", b.sid);
  ok((await x.get(b.id)).status === "waiting", "the switches moved while it was being paid: it still waits to be read");
  // Nor does one whose checkout opened while ads start at their payment, if USDC is what paid it.
  const v = rig({ SELLER_ADS_REVIEW: "off" }), vo = await v.open(1); v.sessions.get(vo.sid).allowed_payment_method_types = ["card", "crypto"]; v.pay(vo.sid); await v.event("completed", vo.sid);
  ok((await v.get(vo.id)).status === "waiting" && !(await v.get(vo.id)).startsAt && v.sales.length === 1, "ads starting at their payment: one paid in USDC waits to be read all the same");
  const y = rig(), c = await y.paid(1, { address: { country: "US", state: "NY", postal_code: "10001" } }); await y.ads.tick();
  ok((await y.get(c.id)).status === "waiting" && (await y.get(c.id)).billedWithheld === "US-NY" && /Its billing address is in New York, where USDC is not offered\./.test(y.notes[0].text), "a payment that names a New York billing address waits for the person who reads it, and tells them so");
}
// ---- Payments confirmed late, failed, expired and out of order ----
{
  const w = rig({ SELLER_ADS_MAX: "1" }), a = await w.open(1);
  Object.assign(w.sessions.get(a.sid), { status: "complete", payment_status: "unpaid", payment_intent: a.pi });
  await w.event("completed", a.sid);
  let st = await w.ads.status(a.id, a.token);
  ok(st.status === "draft" && st.paying === true && w.sales.length === 0 && w.mails.length === 0, "completed and not confirmed yet: nothing is paid, and the private page says it is being confirmed");
  ok(/do not pay again/.test((await thrown(() => w.ads.checkout(a.id, a.token, null, { location: NC })))?.message) && w.creates().length === 1, "no second checkout opens meanwhile");
  w.t += HOLD_MS + MIN; await w.ads.tick();
  ok(w.ads.board().taken === 1 && (await thrown(() => w.ads.approve(a.id)))?.statusCode === 409, "it keeps its place past the checkout's own hold, and cannot be started");
  w.pay(a.sid); await w.event("async_payment_succeeded", a.sid, "evt_late"); await w.event("async_payment_succeeded", a.sid, "evt_late"); await w.event("async_payment_succeeded", a.sid); await w.event("completed", a.sid);
  ok((await w.get(a.id)).status === "waiting" && w.sales.length === 1 && w.mails.length === 1 && w.sends() === 0 && !("payingUntil" in await w.get(a.id)), "confirmed later, and told of it four times: one ad that waits to be read");
  await w.event("async_payment_failed", a.sid);
  ok((await w.get(a.id)).status === "waiting", "a failure told late, of a payment that was taken, changes nothing");

  const f = rig({ SELLER_ADS_MAX: "1" }), b = await f.open(1); Object.assign(f.sessions.get(b.sid), { status: "complete", payment_status: "unpaid", payment_intent: b.pi });
  await f.event("completed", b.sid); await f.event("async_payment_failed", b.sid);
  st = await f.ads.status(b.id, b.token);
  ok(st.status === "draft" && st.paymentFailed === true && !st.paying && f.ads.board().taken === 0 && f.sales.length === 0 && f.sends() === 0, "a payment that failed: nothing is paid or refunded, its place is free, and the private page says so");
  await f.event("completed", b.sid); await f.ads.status(b.id, b.token);
  ok(!(await f.ads.status(b.id, b.token)).paying, "the completion told after the failure does not close the order again");
  const again = await f.ads.checkout(b.id, b.token, null, { location: NC });
  ok(Boolean(again.url) && !(await f.ads.status(b.id, b.token)).paymentFailed, "and it can be paid again");
  f.pay(f.last()); await f.event("completed", f.last());
  ok((await f.get(b.id)).status === "waiting" && f.sales.length === 1, "which takes one payment");

  const q = rig(), k = await q.open(1); Object.assign(q.sessions.get(k.sid), { status: "complete", payment_status: "unpaid", payment_intent: k.pi });
  await q.event("async_payment_failed", k.sid); await q.event("completed", k.sid);
  ok(!(await q.ads.status(k.id, k.token)).paying && Boolean((await q.ads.checkout(k.id, k.token, null, { location: NC })).url), "the failure told first, then the completion: the order stays open to be paid");
  const x = rig(), c = await x.open(1); Object.assign(x.sessions.get(c.sid), { status: "complete", payment_status: "unpaid", payment_intent: c.pi });
  x.pay(c.sid); await x.event("async_payment_succeeded", c.sid); await x.event("completed", c.sid);
  ok((await x.get(c.id)).status === "waiting" && x.sales.length === 1, "success told before the completion: one ad that waits");

  const e = rig(), d = await e.open(1); e.sessions.get(d.sid).status = "expired"; await e.event("expired", d.sid);
  ok((await e.ads.claim(d.sid)).status === "unpaid" && !(await e.ads.status(d.id, d.token)).paying, "an expired checkout is no payment");
  e.t += HOLD_MS + MIN; await e.ads.tick();
  ok(e.ads.board().taken === 0 && Boolean((await e.ads.checkout(d.id, d.token, null, { location: NC })).url) && e.sends() === 0, "its place is free again, and the order can be paid");

  const s = rig(), g = await s.open(1); Object.assign(s.sessions.get(g.sid), { status: "complete", payment_status: "unpaid", payment_intent: g.pi }); await s.event("completed", g.sid);
  s.t += PAYING_MS + MIN; await s.ads.tick(); await s.ads.status(g.id, g.token);
  ok(!(await s.ads.status(g.id, g.token)).paying && Boolean((await s.ads.checkout(g.id, g.token, null, { location: NC })).url), "with no word on it for a day the order opens again");
  s.pay(s.last()); await s.event("completed", s.last()); s.pay(g.sid); await s.event("async_payment_succeeded", g.sid);
  const two = await s.get(g.id);
  ok(two.status === "waiting" && two.refunds.length === 1 && two.refunds[0].why === "second_payment" && two.refunds[0].state === "approval" && two.refunds[0].pi === g.pi && s.sends() === 0, "both payments landing: one ad, and the second payment is owed back, not sent");

  // The method that paid cannot be read: nothing is decided.
  const u = rig(), h = await u.open(1); u.pay(h.sid); u.unread = true;
  ok((await u.event("completed", h.sid, "evt_again")).error === 503 && (await u.get(h.id)).status === "draft" && u.mails.length === 0, "while the payment cannot be read nothing is decided, and the event is asked for again");
  u.unread = false; await u.event("completed", h.sid, "evt_again");
  ok((await u.get(h.id)).status === "waiting" && (await u.get(h.id)).paidWith === "usdc", "the same event sent again decides it");
}
// ---- A payment that is not the price, or not one we keep: owed back, never sent by itself ----
for (const [what, how, why, cents, currency] of [
  ["a session for less than the price", { cents: PRICE - 100 }, "amount", PRICE - 100, undefined],
  ["a charge for less than its session says", { charged: PRICE - 300 }, "amount", PRICE - 300, undefined],
  ["a session in another currency", { currency: "eur" }, "amount", PRICE, "eur"],
  ["another billing country", { address: { country: "DE" } }, "country", PRICE, undefined],
  ["a wallet this server blocks", { wallet: OURS }, "wallet", PRICE, undefined],
]) {
  const w = rig(), a = await w.paid(1, how), got = await w.get(a.id);
  for (let i = 0; i < 3; i++) { w.t += DAY; await w.ads.tick(); }
  const r = got.refunds[0], m = w.mails.at(-1);
  ok(got.status === "refused" && got.reason === why && got.refunds.length === 1 && r.state === "approval" && r.cents === cents && r.currency === currency && w.sends() === 0 && w.sales.length === 0, `${what}: the ad does not run, and what was paid is owed back and not sent`);
  // The same times apply to a payment made in USDC (the terms): a day is named for all but the wallet we cannot take.
  const when = why === "wallet" ? "It goes back in USDC to the wallet that paid, once we approve the refund." : `We send it back in USDC to the wallet that paid by ${C.dayWords(addBusinessDays(Date.parse(r.at), 5))}. ${C.SELLER_AD_SEND_EXCEPT} A refund it refuses is still owed to you.`;
  ok(w.mails.length === 1 && m.text.includes(`we owe you your whole payment${why === "amount" ? "" : " of $10.00"}. ${when}`) && (why === "wallet") === (C.refundSendBy(r) === null) && (why === "wallet") === !/We send it back|business day/.test(m.text) && !/to your card|card that paid/i.test(m.text), `${what}: its seller is told so${why === "wallet" ? ", with no day" : ", with the day the terms name"}`);
}
// ---- A payment turned away: the day the terms name, one reason at a time ----
// Each reason in TURNED_AWAY_WHY has five business days from the refund's own moment, in the mail and in the terms;
// a place or a wallet we cannot take and a second payment have no day, in either.
{
  const AT = "2027-01-07T12:00:00.000Z", DUE = "Thursday, January 14, 2027 (2027-01-14 12:00 UTC)";
  const adOf = (why, over = {}) => ({ id: "ad_x", token: "t".repeat(43), email: "pay@seller1.test", status: "refused", reason: why, endedAt: AT, refunds: [{ key: "s1", pi: "pi_1", cents: PRICE, why, state: "approval", at: AT }], ...over });
  const textOf = (why, over) => C.sellerAdEmail("refused", adOf(why, over), { baseUrl: "https://agent402.test", why }).text;
  for (const why of ["no_place", "country", "seller_running", "not_sold", "no_order", "amount"]) {
    const t = textOf(why);
    ok(C.TURNED_AWAY_WHY.includes(why) && t.includes(`It did not run, and we owe you your whole payment${why === "amount" ? "" : " of $10.00"}. We send it back to your card by ${DUE}. ${C.SELLER_AD_SEND_EXCEPT} A refund it refuses is still owed to you.`) && !/once we approve the refund/.test(t), `${why}: the mail names the day, five business days from turning the payment away`);
  }
  // The day is the refund's own, also where the order ended earlier (a payment for an order that had expired) or carries no end.
  ok(textOf("no_order", { endedAt: "2026-12-01T00:00:00.000Z" }).includes(`by ${DUE}.`) && textOf("no_order", { endedAt: undefined }).includes(`by ${DUE}.`), "no_order: the day counts from the payment turned away, never from the order's earlier end");
  for (const why of ["region", "wallet", "second_payment"]) {
    const t = textOf(why);
    ok(!C.TURNED_AWAY_WHY.includes(why) && C.refundSendBy(adOf(why).refunds[0]) === null && t.includes("It goes back to your card, once we approve the refund.") && !/We send it back|business day| by \w+day, /.test(t), `${why}: the mail names no day`);
  }
  const SAID = `A person here approves the refund, and we send it to the card within 5 business days of turning the payment away; your bank may take longer to show it. ${C.SELLER_AD_SEND_EXCEPT} That time also does not cover a payment from a country, region or wallet we cannot take. The law may require us to hold a payment connected with a sanctioned country or person instead of returning it.</li>`;
  const LEAD = "<b>When a payment is returned in full.</b> If no place is free when your payment reaches us, if your card is billed outside the country you gave, or if the ad cannot start for another reason on our side, it does not run and we owe you the whole payment. ";
  for (const [label, env] of [["read first", { SELLER_ADS: "on" }], ["started at payment", { SELLER_ADS: "on", SELLER_ADS_REVIEW: "off" }], ["with USDC", { SELLER_ADS: "on", SELLER_ADS_USDC: "on" }]]) {
    const terms = C.sellerAdTerms("https://agent402.test", env);
    ok(terms.includes(LEAD + SAID) && !/We refund it to the card once a person here has approved the refund\. The law/.test(terms), `the advertising terms (${label}) name five business days for a payment turned away, and what that time does not cover`);
  }
  // Each reason the time covers is one the item speaks of; the three it leaves out are the ones its exception names, or none of its cases.
  for (const why of C.TURNED_AWAY_WHY) ok(new Date(C.refundSendBy({ why, at: AT })).toISOString() === "2027-01-14T12:00:00.000Z", `${why}: the terms' five business days are the day our list, the mail and the private page read`);
  const usdcTerms = C.sellerAdTerms("https://agent402.test", { SELLER_ADS: "on", SELLER_ADS_USDC: "on" });
  ok(usdcTerms.includes("a payment made in USDC is refunded in USDC to the wallet that paid, and the same times apply to sending it") && C.refundSendBy({ why: "country", at: AT, method: "usdc" }) === C.refundSendBy({ why: "country", at: AT }) && C.sellerAdSendLine({ SELLER_ADS: "on" }).startsWith("If we decline your ad or do not read it in time, we send the refund within 2 business days of that"), "the same times apply to a payment made in USDC, and the order page's promise for a declined or unread ad is unchanged");
}
// ---- The refused country set, as the server reads it ----
// By default a payment billed in Syria is one from another country than the
// order's; added to the set by choice it is refused with no sanctions record;
// the countries under a U.S. program keep theirs. By card and in USDC.
{
  const { sanctionedCountries } = await import("../src/sanctioned-regions.js"), { sanctionedRegionTreatment } = await import("../src/credits.js");
  const sanctionedCountry = (cc) => sanctionedCountries().has(cc);
  const was = process.env.SANCTIONS_GEO_COUNTRIES;
  const regionTreatment = (cc) => (sanctionedCountry(cc) ? sanctionedRegionTreatment(cc) : null); // src/server.js
  for (const [label, set, cc, reason, owed, kind] of [["Syria, by default", null, "SY", "country", PRICE, null], ["Syria, added by choice", "CU,IR,KP,SY", "SY", "region", PRICE, null], ["Iran", null, "IR", "region", PRICE, "region-checkout"], ["Cuba", null, "CU", "blocked", 0, "blocked-payment"]]) for (const card of [true, false]) {
    if (set) process.env.SANCTIONS_GEO_COUNTRIES = set; else delete process.env.SANCTIONS_GEO_COUNTRIES;
    const w = rig({}, { regionTreatment }), a = await w.paid(1, { card, address: { country: cc } }), got = await w.get(a.id), said = w.mails.filter((m) => m.kind === "refused").map((m) => m.text).join();
    // The mail of a payment turned away with a time named carries the one sentence on what that time does not cover, as every such mail does: nothing else in it speaks of sanctions.
    const rows = (got.refunds || []).filter((r) => r.state === "approval");
    ok(got.reason === reason && rows.reduce((n, r) => n + r.cents, 0) === owed && w.sends() === 0 && w.events.map((e) => e.kind).join() === (kind || "") && (kind === null ? !/sanction/i.test(said.replaceAll(C.SELLER_AD_SEND_EXCEPT, "")) : true), `billed in ${label}, ${card ? "by card" : "in USDC"}: ${reason}, ${owed ? "the price is owed and waits for approval" : "held, nothing owed"}${kind ? `, recorded as ${kind}` : ", no sanctions record"} (${JSON.stringify([got.reason, rows.length, w.events.map((e) => e.kind)])})`);
  }
  if (was === undefined) delete process.env.SANCTIONS_GEO_COUNTRIES; else process.env.SANCTIONS_GEO_COUNTRIES = was;
}
// ---- Declined after a USDC payment ----
{
  const w = rig(), a = await w.paid(1);
  const r = await w.ads.decline(a.id, { why: "kind" });
  ok(r.ad.status === "refused" && r.ad.refunds[0].state === "approval" && w.sends() === 0, "declined: it does not run, and nothing is sent");
  ok(w.mails.at(-1).text.includes("we owe you your whole payment of $10.00. We send it back in USDC to the wallet that paid by Wednesday, January 6, 2027 (2027-01-06 12:00 UTC). " + C.SELLER_AD_SEND_EXCEPT), "its seller is told it is owed, where it goes and when we send it");
  for (let i = 0; i < 40; i++) { w.t += 6 * HOUR; await w.ads.tick(); }
  await w.make().tick();
  ok(w.sends() === 0 && (await w.get(a.id)).refunds[0].state === "approval", "ten days of the minute job send nothing");
  const rep = await w.ads.report(), o = rep.refundsOwed[0];
  ok(Object.keys(rep)[0] === "refundsOwed" && rep.refundsOwed.length === 1 && o.id === a.id && o.amount === PRICE / 100 && o.currency === "usd" && o.payment === a.pi && o.to.business === "Seller 1, Inc." && o.to.email === "pay@seller1.test" && o.to.wallet === WALLET && o.to.network === "base" && o.walletScreen === "clear", "the operator's list opens with what is owed and to whom: the business, its email and the wallet that paid");
  ok(w.ads.reviewWord() === "due", "and the operator's status word reads due while it waits");
  const owed = w.notes.filter((x) => x.kind === "owed");
  ok(owed.length >= 9 && owed.length <= 11 && owed[0].subject === "1 seller ad refund owed, send by 2027-01-06" && owed[0].text.includes("10.00 USD back in USDC to the wallet that paid on base, because ") && !owed[0].text.includes(WALLET) && owed[0].text.includes("Owed to: Seller 1, Inc., pay@seller1.test.") && owed[0].text.includes(`Order: ${a.id}.`) && !owed[0].text.includes(a.token), "we are mailed each day what is owed, to whom and how to approve it");
  const st = await w.ads.status(a.id, a.token);
  ok(st.refunds[0].state === "still owed to you, and later than the time we named. Write to us about it" && !JSON.stringify(st).includes(WALLET), "ten days on, the seller's page says the refund is owed and late");

  const look = await w.ads.approveRefund(a.id);
  ok(look.live === false && look.refunds[0].result === "owed" && look.refunds[0].to.wallet === WALLET && w.sends() === 0, "without live the route answers what would be sent and where, and sends nothing");
  w.refundFails = 1;
  const miss = await w.ads.approveRefund(a.id, { live: true });
  w.t += 5 * DAY; await w.ads.tick();
  ok(miss.refunds[0].result === "failed" && w.refunds.length === 0 && w.sends() === 1 && (await w.get(a.id)).refunds[0].state === "approval" && (await w.ads.report()).refundsOwed[0].lastError === "insufficient balance", "an approved send that fails stays owed, and no job tries it again");
  const both = await Promise.all([w.ads.approveRefund(a.id, { live: true }), w.make().approveRefund(a.id, { live: true }).catch((e) => e)]);
  ok(both[0].refunds[0].result === "sent" && w.refunds.length === 1 && w.refunds[0].amount === PRICE && w.refunds[0].payment_intent === a.pi && w.refunds[0].metadata.seller_ad_refund === `${a.id}:e1`, "approved again, on two servers at once: one refund of the whole price");
  ok((await w.get(a.id)).refunds[0].state === "done" && !("refundsOwed" in await w.ads.report()) && w.ads.reviewWord() === "clear" && (await thrown(() => w.ads.approveRefund(a.id, { live: true })))?.statusCode === 409 && w.refunds.length === 1, "then nothing is owed, and a further approval is refused");
  await w.hook("charge.refunded", { id: `ch_${a.pi}`, payment_intent: a.pi, amount_refunded: PRICE, refunded: true });
  ok((await w.ads.status(a.id, a.token)).refunds[0].state === "sent" && w.refunds.length === 1, "the processor's word on it sends nothing more");
}
// ---- Every other way a USDC ad's money goes back waits too ----
{
  const w = rig(), a = await w.paid(1); w.t += 3 * DAY; await w.ads.tick(); w.t += DAY; await w.ads.tick();
  ok((await w.get(a.id)).reason === "not_read" && (await w.get(a.id)).refunds[0].state === "approval" && w.sends() === 0, "not read in 3 days: it does not start, and its price is owed, not sent");
  const x = rig(), b = await x.paid(1); await x.ads.approve(b.id); x.t += 2 * DAY + HOUR; await x.ads.end(b.id);
  const cents = Math.ceil(PRICE * 5 / 7);
  ok((await x.get(b.id)).refunds[0].cents === cents && x.sends() === 0 && /We owe you \$7\.15 for 5 unused days of 7\. It goes back in USDC to the wallet that paid, once we approve the refund\./.test(x.mails.at(-1).text), "ended by us: its unused days are owed, not sent, and the mail says so");
  await x.ads.approveRefund(b.id, { live: true });
  ok(x.refunds.length === 1 && x.refunds[0].amount === cents, "approved: the part owed is sent");
  const y = rig(), c = await y.paid(1); await y.ads.approve(c.id); await y.ads.setPaused(c.id, true); y.t += 8 * DAY; await y.ads.tick(); await y.ads.tick();
  ok((await y.get(c.id)).status === "ended" && (await y.get(c.id)).refunds[0].state === "approval" && y.sends() === 0, "a pause past its limit ends it, and the refund waits");
  const z = rig(), d = await z.paid(1); await z.ads.approve(d.id); await z.ads.fraudWarning(d.pi); await z.ads.tick();
  ok((await z.get(d.id)).refunds[0].state === "approval" && z.sends() === 0, "a payment warning on a running one ends it, and the refund waits");
}
// ---- What the processor says of an approved refund ----
{
  const w = rig(), a = await w.paid(1); await w.ads.decline(a.id, { why: "other" }); w.refundStatus = "pending";
  ok((await w.ads.approveRefund(a.id, { live: true })).refunds[0].result === "pending" && (await w.get(a.id)).refunds[0].state === "pending", "sent and not finished: it reads pending");
  await w.ads.tick(); ok(w.sends() === 1, "and is only read again, never sent again");
  await w.fail(w.refunds[0]); await w.hook("refund.updated", w.refunds[0]); await w.ads.tick();
  ok((await w.get(a.id)).refunds[0].state === "approval" && w.sends() === 1 && w.ads.reviewWord() === "due" && w.notes.some((x) => x.kind === "owed"), "it failed: it is owed again, we are told, and nothing is sent without a new approval");
  w.refundStatus = "succeeded"; await w.ads.approveRefund(a.id, { live: true });
  ok(w.refunds.length === 2 && w.refunds[1].status === "succeeded" && (await w.get(a.id)).refunds[0].state === "done", "a new approval is a new refund");
  await w.hook("refund.failed", w.refunds[0]);
  ok((await w.get(a.id)).refunds[0].state === "done", "word on the earlier one, told again, changes nothing");
  const p = rig(), b = await p.paid(1); await p.ads.decline(b.id, { why: "other" }); p.refundStatus = "pending"; await p.ads.approveRefund(b.id, { live: true }); p.refunds[0].status = "succeeded"; await p.ads.tick();
  ok((await p.get(b.id)).refunds[0].state === "done" && p.sends() === 1, "one the processor finishes later is read as sent");
}
// ---- Refunded by hand in the processor's dashboard ----
{
  const w = rig(), a = await w.paid(1); await w.ads.decline(a.id, { why: "other" });
  w.hand(a.pi); await w.refunded(a.pi);
  ok((await w.get(a.id)).refunds[0].state === "done" && (await w.get(a.id)).refunds[0].byHand === true && w.sends() === 0, "refunded by hand: no longer owed");
  const x = rig(), b = await x.paid(1, { address: { country: "DE" } }); x.hand(b.pi);
  ok((await x.ads.approveRefund(b.id, { live: true })).refunds[0].result === "already_refunded" && x.sends() === 0 && (await x.get(b.id)).refunds[0].state === "done", "its event never came: an approval reads the payment first, and sends nothing twice");
  const y = rig(), c = await y.paid(1); await y.ads.decline(c.id, { why: "other" }); y.hand(c.pi, 300); await y.refunded(c.pi, 300);
  ok((await y.ads.report()).refundsOwed[0].amount === (PRICE - 300) / 100 && (await y.ads.approveRefund(c.id, { live: true })).refunds[0].result === "sent" && y.refunds.at(-1).amount === PRICE - 300, "refunded in part by hand: the rest is owed, listed with its amount, and an approval sends it");
  const y2 = rig(), c2 = await y2.paid(1); await y2.ads.decline(c2.id, { why: "other" }); y2.hand(c2.pi, 300);
  ok((await y2.ads.approveRefund(c2.id, { live: true })).refunds[0].result === "partly_refunded" && y2.sends() === 0 && (await y2.ads.report()).refundsOwed[0].amount === (PRICE - 300) / 100, "a part that an approval finds: nothing is sent on it, and the new amount waits for an approval of its own");
  const z = rig(), d = await z.paid(1); z.hand(d.pi); await z.refunded(d.pi);
  ok((await z.get(d.id)).reason === "refunded_in_full" && (await z.get(d.id)).refunds[0]?.state === "done" && !("refundsOwed" in await z.ads.report()) && z.sends() === 0, "a waiting ad refunded in full by hand does not start, and owes nothing");
}
// ---- A refund is owed until the processor shows it succeeded, whatever order its events come in ----
{
  const owedOn = async (w, id) => { const g = await w.get(id), rep = await w.ads.report(); return { state: g.refunds[0]?.state, listed: rep.refundsOwed?.length || 0, word: w.ads.reviewWord() }; };
  const isOwed = (s) => s.state === "approval" && s.listed === 1 && s.word === "due";
  // Approved, failed, and the older event told last.
  const w = rig(), a = await w.paid(1); await w.ads.decline(a.id, { why: "kind" }); w.refundStatus = "pending"; await w.ads.approveRefund(a.id, { live: true });
  let s = await owedOn(w, a.id);
  ok(s.state === "pending" && s.listed === 1 && (await w.ads.report()).refundsOwed[0].state === "sent, not finished" && (await w.ads.approveRefund(a.id, { live: true })).refunds[0].result === "pending" && w.sends() === 1, "approved and not finished: it stays on the operator's list, and another approval sends nothing");
  await w.fail(w.refunds[0]); await w.refunded(a.pi);
  ok(isOwed(await owedOn(w, a.id)), "failed, then the older charge.refunded told late: it is still owed, listed and due");
  for (let i = 0; i < 10; i++) { w.t += DAY; await w.ads.tick(); }
  ok(isOwed(await owedOn(w, a.id)) && w.sends() === 1, "ten days on it is still owed, and nothing was sent by itself");
  w.refundStatus = "succeeded"; const again = await w.ads.approveRefund(a.id, { live: true });
  await w.refunded(a.pi); await w.hook("refund.failed", structuredClone(w.refunds[0]));
  ok(again.refunds[0].result === "sent" && w.refunds.filter((r) => r.status === "succeeded").length === 1 && (await owedOn(w, a.id)).state === "done" && (await owedOn(w, a.id)).listed === 0, "approved again: one refund succeeds, and the earlier one's failure told again changes nothing");

  // By hand: pending, then failed, in each order of the two events.
  for (const [what, first] of [["charge.refunded first", true], ["refund.failed first", false]]) {
    const x = rig(), b = await x.paid(1); await x.ads.decline(b.id, { why: "kind" }); const r = x.hand(b.pi, PRICE, "pending");
    if (first) { await x.refunded(b.pi); const p = await owedOn(x, b.id); ok(p.state === "pending" && p.listed === 1, "refunded by hand and not finished: still on the operator's list"); }
    await x.fail(r); if (!first) await x.refunded(b.pi);
    ok(isOwed(await owedOn(x, b.id)), `a dashboard refund that failed, ${what}: it is owed again`);
    const y = await x.ads.approveRefund(b.id, { live: true });
    ok(y.refunds[0].result === "sent" && x.sends() === 1 && (await owedOn(x, b.id)).state === "done", `${what}: and it can be approved, once`);
  }
  // By hand, called succeeded, then sent back; first seen by an approval.
  const h = rig(), c = await h.paid(1); await h.ads.decline(c.id, { why: "kind" }); const hr = h.hand(c.pi);
  ok((await h.ads.approveRefund(c.id, { live: true })).refunds[0].result === "already_refunded" && h.sends() === 0 && (await h.get(c.id)).refunds[0].handIds[0] === hr.id, "a dashboard refund an approval finds: nothing is sent, and its id is kept");
  await h.fail(hr);
  ok(isOwed(await owedOn(h, c.id)), "it is sent back later: owed again");
  // By hand in two parts, one of which fails.
  const t = rig(), d = await t.paid(1); await t.ads.decline(d.id, { why: "kind" }); t.hand(d.pi, 400); await t.refunded(d.pi, 400); const part = t.hand(d.pi, 600); await t.refunded(d.pi);
  ok((await owedOn(t, d.id)).state === "done", "two parts by hand that make the whole: done");
  await t.fail(part);
  ok(isOwed(await owedOn(t, d.id)) && (await t.ads.report()).refundsOwed[0].amount === 6 && t.sends() === 0, "one part fails: that part is owed again, and the one that stands is counted");
  // An ad that still waited when it was refunded by hand.
  const v = rig(), e = await v.paid(1), er = v.hand(e.pi, PRICE, "pending"); await v.refunded(e.pi);
  ok((await v.get(e.id)).status === "refused" && (await owedOn(v, e.id)).state === "pending", "a waiting ad refunded by hand does not start, and its refund is followed");
  await v.fail(er); ok(isOwed(await owedOn(v, e.id)), "that refund fails: its price is owed");
  const o = rig(), f = await o.paid(1), fr = o.hand(f.pi, PRICE, "pending"); await o.fail(fr); await o.refunded(f.pi);
  ok((await o.get(f.id)).status === "waiting" && (await o.get(f.id)).refunds.length === 0, "one that had failed before its charge.refunded came: the ad waits on, as its payment stands");
  const g = rig(), k = await g.paid(1); await g.ads.approve(k.id); const kr = g.hand(k.pi); await g.refunded(k.pi);
  ok((await g.get(k.id)).status === "ended" && (await owedOn(g, k.id)).state === "done", "a running ad refunded by hand ends"); await g.fail(kr); ok(isOwed(await owedOn(g, k.id)), "and is owed again if that refund fails");
  // The processor's list lags behind its own events.
  const j = rig(), u = await j.paid(1); await j.ads.decline(u.id, { why: "kind" }); await j.ads.approveRefund(u.id, { live: true }); const jr = j.refunds[0];
  jr.status = "pending"; await j.refunded(u.pi);
  ok((await owedOn(j, u.id)).state === "done", "an older reading of a refund that has succeeded does not reopen it");
  await j.hook("refund.failed", { ...structuredClone(jr), status: "failed" });
  ok(isOwed(await owedOn(j, u.id)), "a failure told while the list still reads pending: owed again at once"); await j.ads.tick();
  ok(isOwed(await owedOn(j, u.id)) && j.sends() === 1, "and the list's older reading does not undo it");
  // The failure told before the processor's own answer to the send.
  const q = rig(), l = await q.paid(1); await q.ads.decline(l.id, { why: "kind" }); const make = q.stripe.refunds.create;
  q.stripe.refunds.create = async (p, op) => { const r = await make(p, op), answer = structuredClone(r); await q.fail(r); return answer; };
  ok((await q.ads.approveRefund(l.id, { live: true })).refunds[0].result === "failed" && isOwed(await owedOn(q, l.id)), "its failure told before the send is answered: it stays owed");
  // Another server sends it between this one's reading of the ad and of the payment.
  const z = rig(), y = await z.paid(1); await z.ads.decline(y.id, { why: "kind" }); const other = z.make(), listed = z.stripe.refunds.list; let turn = true;
  z.stripe.refunds.list = async (p) => { if (turn) { turn = false; await other.approveRefund(y.id, { live: true }); } return listed(p); };
  ok((await z.ads.approveRefund(y.id, { live: true })).refunds[0].result === "sent" && z.sends() === 1 && z.refunds.length === 1, "two servers approve it, one after the other's send: one refund");
  // The list cannot be read: nothing is decided, and the event is asked for again.
  const n = rig(), m = await n.paid(1); await n.ads.decline(m.id, { why: "kind" }); n.hand(m.pi); const list = n.stripe.refunds.list; n.stripe.refunds.list = async () => { throw new Error("no answer"); };
  ok((await n.refunded(m.pi)).error === 503 && isOwed(await owedOn(n, m.id)) && (await n.ads.approveRefund(m.id, { live: true })).refunds[0].result === "unread" && n.sends() === 0, "while the payment's refunds cannot be read it stays owed, nothing is sent, and the event is sent again");
  // The charge says more was refunded than its list shows.
  n.stripe.refunds.list = async (p) => ({ data: (await list(p)).data.filter((r) => !r.id.startsWith("re_hand")) });
  ok((await n.ads.approveRefund(m.id, { live: true })).refunds[0].result === "unread" && n.sends() === 0, "a charge that shows a refund its list does not yet: nothing is added to it");
}
// ---- The processor's list is behind: it still shows a refund of ours that failed ----
{
  const w = rig(), a = await w.paid(1); await w.ads.decline(a.id, { why: "kind" }); await w.ads.approveRefund(a.id, { live: true });
  await w.fail(w.refunds[0]);
  const list = w.stripe.refunds.list; w.stripe.refunds.list = async () => ({ data: [{ ...w.refunds[0], status: "succeeded" }] });
  const behind = (await w.ads.approveRefund(a.id, { live: true })).refunds[0].result, n = w.sends();
  w.stripe.refunds.list = list; const now = await w.ads.approveRefund(a.id, { live: true }).then((r) => r.refunds[0].result, (e) => String(e.statusCode));
  ok(behind === "unread" && n === 1 && now === "sent" && w.sends() === 2, `while the list shows one of ours standing nothing is sent beside it (${behind}, ${n}; ${now}, ${w.sends()})`);
}
// ---- The book of a payment: a written-off row's key, and one mail for each refund ----
{
  const O = await import("../src/seller-ad-owed.js");
  const of = (id, cents, status, key) => ({ id, amount: cents, status, metadata: key ? { seller_ad_refund: `ad_1:${key}` } : {} });
  const read = (a, t, ...list) => { O.readRefundsInto(a, "pi", list); O.recount(a, "pi", t); };
  const a = { id: "ad_1", email: "s@seller.test", refunds: [] };
  O.addDue(a, 1, { key: "e1", pi: "pi", cents: 200 }); read(a, 2, of("re_1", 200, "succeeded", "e1"));
  O.addDue(a, 3, { key: "e2", pi: "pi", cents: 300 }); read(a, 4, of("re_2", 300, "succeeded", "e2"));
  read(a, 5, of("re_1", 200, "failed", "e1"), of("re_2", 300, "failed", "e2"));
  const one = a.refunds.map((r) => `${r.key}:${r.cents}`).join();
  read(a, 6, of("re_3", 500, "succeeded", "e1")); O.addDue(a, 7, { pi: "pi", cents: 100 });
  ok(one === "e1:500" && a.refunds.map((r) => r.key).join() === "e1,e3", `two refunds that failed become one row, and the other's key is never used again (${one}; ${a.refunds.map((r) => r.key)})`);
  const b = { id: "ad_2", email: "s@seller.test", refunds: [] }, mails = [];
  const mail = () => { for (const r of b.refunds) if (r.owedMail) { mails.push(r.mailed = r.owedMail.ref); delete r.owedMail; } };
  O.addDue(b, 1, { key: "e1", pi: "pi", cents: 700 }); read(b, 2, of("re_hand", 700, "succeeded")); mail();
  O.addDue(b, 3, { pi: "pi", cents: 700 }); const owed = b.refunds[0].state;
  O.disputeDecided(b, "pi", "dp_1", { took: 700 }); O.recount(b, "pi", 4); mail();
  ok(owed === "approval" && b.refunds[0].state === "done" && mails.join() === "re_hand", `a refund told of once is not told again when the bank returns the rest (${mails})`);
}
// ---- One approval's request is repeated under its key until its outcome is known ----
{
  // Ended with days unused: a part of the price is owed, so a second refund of it would fit in the payment.
  const cents = Math.ceil(PRICE * 3 / 7);
  const part = async (w) => { const a = await w.paid(1); await w.ads.approve(a.id); w.t += 4 * DAY; await w.ads.end(a.id); return a; };
  const go = (w, id, ads = w.ads) => ads.approveRefund(id, { live: true }).then((r) => r.refunds[0].result, (e) => String(e.statusCode || e.message));
  const keysOf = (w) => new Set(w.calls.filter((c) => c[0] === "refund").map((c) => c[2].idempotencyKey)).size;
  const stands = (w) => w.refunds.filter((r) => r.status !== "failed").map((r) => r.amount).join();
  const seen = async (w, id) => { const r = (await w.get(id)).refunds[0], l = (await w.ads.report()).refundsOwed?.length || 0; return `${r.state} ${l} ${w.ads.reviewWord()}`; };
  const OWED = "approval 1 due", DONE = "done 0 clear";
  {
    const w = rig(), a = await part(w), other = w.make(); let free; w.faults = [new Promise((r) => { free = r; })];
    const slow = go(w, a.id); await new Promise((r) => setTimeout(r, 20));
    const two = [await go(w, a.id, other), await go(w, a.id, other)];
    ok(two.join() === "unconfirmed,unconfirmed" && await seen(w, a.id) === OWED && /answer is not known/.test((await w.ads.report()).refundsOwed[0].state), "approved twice on another server while the first request is under way: it stays owed, and the list says its answer is not known");
    free(); ok(await slow === "sent" && stands(w) === String(cents) && keysOf(w) === 1 && await seen(w, a.id) === DONE, "the first request is then answered: one refund of what is owed, under one key");
  }
  for (const [what, fault, made] of [["the answer was lost after the refund was made", "lost", 1], ["the request never arrived", "never", 0]]) {
    const w = rig(), a = await part(w), list = w.stripe.refunds.list; w.faults = [fault];
    w.stripe.refunds.list = async () => ({ data: [] }); const charge = w.charges.get(a.pi), hide = () => { charge.amount_refunded = 0; }; // the list and the charge lag
    ok(await go(w, a.id) === "unconfirmed" && w.refunds.length === made && await seen(w, a.id) === OWED, `${what}: it stays owed`);
    hide(); ok(await go(w, a.id, w.make()) === "sent" && stands(w) === String(cents) && keysOf(w) === 1, `${what}: approved again before the list shows anything, it is the same request`);
    w.stripe.refunds.list = list; w.refunded(a.pi, cents); await w.ads.tick(); ok(await seen(w, a.id) === DONE, `${what}: and then nothing is owed`);
  }
  {
    const w = rig(), a = await part(w); w.faults = ["lost"]; await go(w, a.id); w.t += MIN; await w.ads.tick();
    ok(await seen(w, a.id) === DONE && w.sends() === 1, "a refund whose answer was lost is found by the minute job, which sends nothing");
  }
  for (const [code, message] of [[429, "too many requests"], [401, "the key was turned down"], [409, "in progress"], [503, "unavailable"]]) {
    const w = rig(), a = await part(w), create = w.stripe.refunds.create; let first = true;
    w.stripe.refunds.create = async (p, o) => { if (first) { first = false; w.calls.push(["refund", p, o]); throw stripeError(code, message); } return create(p, o); };
    ok(await go(w, a.id) === "unconfirmed" && await go(w, a.id) === "sent" && keysOf(w) === 1 && stands(w) === String(cents), `a ${code}: the next approval keeps the key`);
  }
  {
    const w = rig(), a = await part(w); w.refundFails = 1;
    ok(await go(w, a.id) === "failed" && await seen(w, a.id) === OWED && await go(w, a.id) === "sent" && keysOf(w) === 2 && stands(w) === String(cents), "refused by the processor: it stays owed, and the next approval is a new request");
    const x = rig(), b = await part(x); x.refundStatus = "failed"; const no = await go(x, b.id), said = (await x.ads.report()).refundsOwed[0].state; x.refundStatus = "succeeded";
    ok(no === "failed" && said === "waits for your approval" && await seen(x, b.id) === OWED && await go(x, b.id) === "sent" && keysOf(x) === 2 && stands(x) === String(cents), "a refund made and failed at once: so is the approval after it");
    const y = rig(), c = await part(y); y.faults = ["lost"]; await go(y, c.id); await y.fail(y.refunds[0]);
    ok(await seen(y, c.id) === OWED && await go(y, c.id) === "sent" && keysOf(y) === 2 && stands(y) === String(cents), "a refund whose answer was lost and that then failed: so is the approval after it");
  }
  // Past the time a key is kept.
  {
    const w = rig(), a = await part(w); w.faults = ["500"]; const one = [await go(w, a.id), await go(w, a.id)]; w.t += 22 * HOUR; one.push(await go(w, a.id));
    ok(one.join() === "unconfirmed,unconfirmed,unconfirmed" && keysOf(w) === 1 && await seen(w, a.id) === OWED, "a saved error of the processor's own: the same request for as long as its key is kept");
    w.t += 90 * MIN; w.unread = true; const blind = await go(w, a.id); w.unread = false;
    ok(blind === "unread" && w.sends() === 3 && await go(w, a.id) === "sent" && keysOf(w) === 2 && stands(w) === String(cents), "past that, the payment is read first: unread, nothing is sent; with no refund of ours on it, a new request is made");
    const x = rig(), b = await part(x); x.faults = ["lost"]; await go(x, b.id); x.t += 30 * HOUR;
    ok(await go(x, b.id) === "sent" && x.sends() === 1 && stands(x) === String(cents) && await seen(x, b.id) === DONE, "past that, with ours in the payment's list: it is marked sent, and nothing more is");
    const y = rig(), c = await part(y); y.faults = ["never", "never"]; await go(y, c.id); y.t += 22 * HOUR + 50 * MIN; await go(y, c.id); y.t += 20 * MIN; const wait = await go(y, c.id);
    ok(wait === "unconfirmed" && y.sends() === 2 && await seen(y, c.id) === OWED, "past that, with a try less than an hour old: nothing is sent yet, and it stays owed");
    y.t += HOUR; ok(await go(y, c.id) === "sent" && stands(y) === String(cents) && y.sends() === 3, "an hour after that try it is sent, once");
  }
  // The request is on the record before it is made.
  {
    const w = rig(), a = await part(w), create = w.stripe.refunds.create; let kept = null;
    w.stripe.refunds.create = async (p, o) => { kept = (await w.make().report()).ads.find((x) => x.id === a.id).refunds[0].send?.key === o.idempotencyKey; return create(p, o); };
    await go(w, a.id); ok(kept === true, "its key is on the ad's record before the request is made");
  }
  // Ours fails while a dashboard refund covers it and has not finished.
  for (const full of [true, false]) {
    const w = rig(), a = full ? await w.paid(1) : await part(w), n = full ? PRICE : cents; if (full) await w.ads.decline(a.id, { why: "kind" });
    await go(w, a.id); w.refunds[0].status = "failed"; w.charges.get(a.pi).amount_refunded = 0; const h = w.hand(a.pi, n, "pending"); await w.hook("refund.failed", structuredClone(w.refunds[0]));
    const s = await seen(w, a.id); w.t += 5 * DAY; await w.ads.tick();
    ok(s.startsWith("pending 1") && (await seen(w, a.id)).startsWith("pending 1"), `ours failed while a dashboard refund of ${n} is pending: it stays on the operator's list`);
    if (full) { h.status = "failed"; await w.ads.tick(); ok(await seen(w, a.id) === OWED, "the dashboard refund fails and no event says so: it is owed again"); }
    else { h.status = "succeeded"; await w.ads.tick(); ok(await seen(w, a.id) === DONE && w.sends() === 1, "the dashboard refund succeeds: then it is done"); }
  }
}
// ---- A New York billing address on a payment we did not keep ----
{
  const w = rig(), a = await w.open(1); w.env.SELLER_ADS = "off"; w.pay(a.sid, { address: { country: "US", postal_code: "10001" } }); await w.event("completed", a.sid); w.env.SELLER_ADS = "on";
  ok((await w.get(a.id)).reason === "not_sold" && (await w.get(a.id)).billedWithheld === "US-NY" && (await w.open(1)).c.usdc === false && (await w.open(2)).c.usdc === true, "a refused USDC payment billed in New York: that seller's next checkout is card only, another's is not");
  const x = rig(), b = await x.open(1); x.pay(b.sid, { card: true, cents: PRICE - 100, address: { country: "US", postal_code: "10001" } }); await x.event("completed", b.sid);
  ok((await x.get(b.id)).status === "refused" && (await x.open(1)).c.usdc === false, "and so after a refused card payment billed there");
  const y = rig({ SELLER_ADS_USDC: "" }), c = await y.open(1); y.pay(c.sid, { card: true, cents: PRICE - 100, address: { country: "US", postal_code: "10001" } }); await y.event("completed", c.sid);
  ok(!("billedWithheld" in await y.get(c.id)), "switch off: a card record is as it was");
}
// ---- The stablecoin method is not active: the processor opens the page without it, with no error ----
{
  const w = rig(); w.inactive = true; const a = await w.open(1), [first, second] = w.creates();
  ok(a.c.usdc === false && w.creates().length === 2 && offers(first) === "card,crypto" && offers(second) === "card" && !/USDC/.test(JSON.stringify(second)) && w.sessions.get("cs_test_1").status === "expired" && a.c.url === "https://pay.test/2" && !(await w.get(a.id)).usdcFrom, "a checkout that came back without USDC is closed, and the one answered is the card's: neither its answer nor its page names USDC");
  w.pay(a.sid, { card: true }); await w.event("completed", a.sid);
  ok((await w.get(a.id)).status === "waiting" && w.sales.length === 1, "and its payment is taken");
}
// ---- Two approvals at once of money from a listed wallet: one event ----
{
  const w = rig(), a = await w.paid(1); await w.ads.decline(a.id, { why: "kind" }); w.screen = "listed"; const b = w.make();
  const r = await Promise.all([w.ads.approveRefund(a.id, { live: true }), b.approveRefund(a.id, { live: true })]);
  ok(w.events.length === 1 && w.events[0].kind === "blocked-refund" && r.every((x) => x.refunds[0].result === "held") && w.sends() === 0, "two refund approvals on two servers: held, one event, nothing sent");
  const x = rig(), c = await x.paid(1); x.screen = "listed"; const y = x.make();
  await Promise.all([thrown(() => x.ads.approve(c.id)), thrown(() => y.approve(c.id))]);
  ok(x.events.length === 1 && x.events[0].kind === "seller-ad-match" && (await x.get(c.id)).status === "waiting", "two approvals of the ad itself: one event, and it does not start");
}
// ---- The paying wallet and the sanctions lists ----
{
  const w = rig(), a = await w.paid(1, { wallet: LISTED }); for (let i = 0; i < 3; i++) { w.t += DAY; await w.ads.tick(); }
  const got = await w.get(a.id), ev = w.events[0];
  ok(got.status === "refused" && got.reason === "blocked" && got.refunds.length === 0 && w.sends() === 0 && w.events.length === 1 && ev.kind === "blocked-payment" && ev.rail === "stripe-crypto" && ev.address === LISTED && ev.network === "base" && ev.amountUsd === PRICE / 100, "paid from a listed wallet: held and recorded, nothing refunded, nothing run");
  ok(w.mails.length === 0 && (await w.ads.status(a.id, a.token)).reason === "blocked" && !("refunds" in await w.ads.status(a.id, a.token)), "and no refund is promised");
  // Listed after it paid.
  const x = rig(), b = await x.paid(1); x.screen = "listed";
  ok(/screens matched/.test((await thrown(() => x.ads.approve(b.id)))?.message) && (await x.get(b.id)).status === "waiting" && x.events[0].kind === "seller-ad-match" && x.events[0].address === WALLET, "the wallet is screened again before the ad may start: matched, it does not start");
  await x.ads.decline(b.id, { why: "other" }); const h = await x.ads.approveRefund(b.id, { live: true });
  ok(h.refunds[0].result === "held" && h.refunds[0].sanctionsEvent === "recorded" && x.sends() === 0 && x.events.at(-1).kind === "blocked-refund" && (await x.get(b.id)).refunds[0].state === "held", "and again before a refund: listed, it is held and recorded, and nothing is sent");
  const y = rig(), c = await y.paid(1); y.screen = "unavailable";
  ok((await thrown(() => y.ads.approve(c.id)))?.statusCode === 503 && (await y.get(c.id)).status === "waiting", "while the wallet cannot be screened the ad does not start");
  await y.ads.decline(c.id, { why: "other" });
  ok((await y.ads.approveRefund(c.id, { live: true })).refunds[0].result === "unscreened" && y.sends() === 0 && (await y.get(c.id)).refunds[0].state === "approval", "nor is a refund sent: it stays owed");
  y.unread = true; ok((await y.ads.approveRefund(c.id, { live: true })).refunds[0].result === "unread" && (await y.ads.report()).refundsOwed[0].walletScreen === "unread" && y.sends() === 0, "a payment that cannot be read is said to be so, and nothing is sent");
  const z = rig(), d = await z.paid(1); z.screen = "listed"; await thrown(() => z.ads.approve(d.id)); await z.ads.end(d.id, { breach: true });
  ok((await z.get(d.id)).reason === "blocked" && z.events.at(-1).kind === "blocked-payment" && z.events.at(-1).address === WALLET && z.sends() === 0, "a person may hold a true match's payment, recorded with the wallet");
}
// ---- The routes ----
{
  const w = rig(), app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.viaCdn = req.headers["x-test-cdn"] === "1"; next(); });
  const plain = (_req, res) => res.status(404).json({ error: "not found" });
  mountSellerAds(app, { ads: w.ads, baseUrl: "https://agent402.test", clientIp: (req) => req.headers["x-test-ip"] || "192.0.2.1", htmlCache: (res) => res.type("html"), operatorAuthed: (req) => req.headers["x-operator"] === "yes", operatorNotFound: plain, ownTraffic: () => false });
  const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); }), base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, path, body, headers = {}) => { const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* a page */ } return { status: r.status, j, t }; };
  const nc = { "x-test-cdn": "1", "cf-ipcountry": "US", "cf-region-code": "NC" }, ny = { ...nc, "cf-region-code": "NY" }, op = { "x-operator": "yes" };
  try {
    const offer = (await call("GET", "/api/seller-ads", null, nc)).j;
    ok(offer.paidBy === "card, or USDC where the checkout offers it" && offer.usdc.locationAllowed === true && /payWith/.test(offer.usdc.check) && offer.usdc.where === C.SELLER_AD_USDC_WHERE && offer.usdc.refunds === C.SELLER_AD_USDC_REFUND_LINE, "the offer names USDC, where it is offered and how it is refunded");
    ok((await call("GET", "/api/seller-ads", null, ny)).j.usdc.locationAllowed === false && (await call("GET", "/api/seller-ads", null, { ...nc, "x-test-cdn": "0" })).j.usdc.locationAllowed === false, "and says it is not offered from New York, or where the location is not proven");
    const mk = async (n, headers) => { const o = (await call("POST", "/api/seller-ads", order(n), { "x-test-ip": `192.0.2.${n}` })).j; w.dns.add(`${o.proof.host} ${o.proof.record}`); return { ...o, c: (await call("POST", "/api/seller-ads/checkout", { key: o.key }, { ...headers, "x-test-ip": `192.0.2.${n}` })).j }; };
    const a = await mk(1, nc), sid = w.last(), b = await mk(2, ny), forged = await mk(3, { ...nc, "x-test-cdn": "0" });
    ok(a.c.payWith.join() === "card,usdc" && b.c.payWith.join() === "card" && forged.c.payWith.join() === "card" && w.creates().map(offers).join(" ") === "card,crypto card card", "the checkout route decides from the CDN's own headers: offered from North Carolina, not from New York, and not on headers a client chose");
    w.pay(sid); await w.event("completed", sid);
    const no = await call("POST", "/__operator/seller-ads/refund-approve", { id: a.id, live: true });
    const dec = await call("POST", "/__operator/seller-ads/decline", { id: a.id, reason: "words", words: "several carriers" }, op);
    ok(no.status === 404 && dec.j.status === "refused" && dec.j.refunds[0].state === "approval" && w.sends() === 0, "the approval is the operator's alone, and a decline's answer says its refund waits for one");
    ok((await call("GET", "/__operator/seller-ads.json", null, op)).j.refundsOwed[0].to.business === "Seller 1, Inc.", "the operator's list shows who is owed");
    for (const live of [undefined, false, "true", 1, [true]]) { const r = await call("POST", "/__operator/seller-ads/refund-approve", { id: a.id, live }, op); ok(r.j.live === false && r.j.sent === false && r.j.refunds[0].result === "owed" && w.sends() === 0, `live ${JSON.stringify(live)}: shows what is owed and sends nothing`); }
    ok((await call("POST", "/__operator/seller-ads/refund-approve", { id: a.id, live: true }, op)).j.refunds[0].result === "sent" && w.refunds.length === 1, "live true is the approval, and sends it");
    ok((await call("POST", "/__operator/seller-ads/refund-approve", { id: b.id, live: true }, op)).status === 409, "an ad that owes nothing answers so");
    for (const b_ of [{}, { returnedUsd: "0" }, { returnedUsd: -1 }, { returnedUsd: 1.005 }, { returnedUsd: 0, key: 1 }]) ok((await call("POST", "/__operator/seller-ads/refund-returned", { id: a.id, ...b_ }, op)).status === 400, `what a bank returned is recorded in dollars and cents, 0 for nothing (${JSON.stringify(b_)})`);
    ok((await call("POST", "/__operator/seller-ads/refund-returned", { id: a.id, returnedUsd: 0 })).status === 404 && (await call("POST", "/__operator/seller-ads/refund-returned", { id: a.id, returnedUsd: 0 }, op)).status === 409, "only the operator may record it, and only for a refund that waits to hear it");
    {
      const c = await mk(4, ny), sid4 = w.last(), pi4 = w.pay(sid4, { card: true }); await w.event("completed", sid4); await w.ads.decline(c.id, { why: "words" });
      const dp = { id: "dp_route", object: "dispute", payment_intent: pi4, charge: "ch_route", amount: 600, currency: "usd", balance_transactions: [] };
      await w.hook("charge.dispute.created", { ...dp, status: "needs_response" }); await w.hook("charge.dispute.closed", { ...dp, status: "prevented" });
      const say = (more) => call("POST", "/__operator/seller-ads/refund-returned", { id: c.id, ...more }, op), owed = async () => (await w.ads.report()).refundsOwed.find((r) => r.id === c.id).amount;
      for (const live of [undefined, false, "true", 1]) { const r = await say({ returnedUsd: 6, live }); ok(r.status === 200 && r.j.live === false && r.j.owedUsd === (PRICE - 600) / 100 && /nothing was recorded/.test(r.j.next) && await owed() === PRICE / 100, `refund-returned, live ${JSON.stringify(live)}: shows what would be owed, and records nothing`); }
      const typo = await say({ returnedUsd: 1000, live: true }); ok(typo.status === 400 && /in dollars/.test(typo.j.error) && await owed() === PRICE / 100, "cents typed as dollars are refused, and the debt stands");
      const did = await say({ returnedUsd: 5, live: true }), fixed = await say({ returnedUsd: 6, live: true });
      ok(did.j.live === true && did.j.sent === false && fixed.j.recordedBeforeUsd === 5 && await owed() === (PRICE - 600) / 100, "live true records it, and the right amount sent again corrects it");
    }
    process.env.SELLER_ADS_USDC = "";
    const off = (await call("GET", "/api/seller-ads", null, nc)).j; ok(off.paidBy === "card" && !("usdc" in off) && !/USDC/.test((await call("GET", "/sell/ads")).t), "switch off: the offer and the order page say card only");
    process.env.SELLER_ADS_USDC = "on";
  } finally { await new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }); }
}
// ---- A dispute that closes takes only what the bank returned off what we owe ----
{
  const live = { live: true }, res = async (w, id) => (await w.ads.approveRefund(id, live)).refunds.map((r) => r.result).join();
  const owedCents = async (w) => ((await w.ads.report()).refundsOwed || []).map((r) => Math.round(r.amount * 100));
  // A dispute as Stripe sends it closed, through the webhook: what it took is in its balance transactions.
  const dispute = (w, pi, over = {}) => ({ id: "dp_part", object: "dispute", payment_intent: pi, charge: `ch_${pi}`, amount: PART, currency: "usd", status: "lost", balance_transactions: over.status === "prevented" ? [] : [{ amount: -(over.amount ?? PART), fee: 1500, currency: "usd", type: "adjustment" }], ...over });
  const kind = (case_type) => ({ payment_method_details: { type: "card", card: { case_type } } });
  const PART = Math.round(PRICE * 0.4), REST = PRICE - PART;
  const paid = async (w, n = 1) => { const a = await w.open(n); w.pay(a.sid, { card: true }); await w.event("completed", a.sid); return a; };
  const declined = async (w) => { const a = await paid(w); await w.ads.decline(a.id, { why: "words" }); return a; };
  const opened = async (w, a, id = "dp_part") => w.hook("charge.dispute.created", dispute(w, a.pi, { id, status: "needs_response" }));
  {
    const w = rig(), a = await declined(w); await opened(w, a); await w.hook("charge.dispute.closed", dispute(w, a.pi)); await w.hook("charge.dispute.closed", dispute(w, a.pi)); await w.ads.tick();
    ok((await owedCents(w)).join() === String(REST) && w.ads.reviewWord() === "due" && w.sends() === 0 && (await w.ads.report()).refundsOwed[0].returnedByTheBank === PART / 100, "a dispute for part of the payment is lost: the rest is owed and listed, once over two deliveries, and nothing is sent");
    ok(w.notes.at(-1).text.includes(`${(REST / 100).toFixed(2)} USD`) && (await w.ads.status(a.id, a.token)).refunds[0].returnedByBankUsd === PART / 100, "we are told the amount that is left, and its seller's page says what the bank returned");
    ok(await res(w, a.id) === "sent" && w.refunds[0].amount === REST && !(await owedCents(w)).length, "approved, the rest is sent, and no more");
  }
  {
    const w = rig(), a = await declined(w); await opened(w, a); await w.hook("charge.dispute.closed", dispute(w, a.pi, { amount: PRICE + 300 })); await w.ads.tick();
    ok(!(await owedCents(w)).length && (await w.ads.status(a.id, a.token)).refunds[0].state === "returned by the bank" && w.sends() === 0, "a dispute for more than we owe: nothing is left to send");
    await w.hook("charge.dispute.closed", dispute(w, a.pi, { amount: PRICE + 300, status: "won" })); await w.ads.tick();
    ok((await owedCents(w)).join() === String(PRICE) && await res(w, a.id) === "sent" && w.refunds[0].amount === PRICE, "lost and then won after all: it is owed again");
  }
  // Closed as "prevented": the payment says what went back.
  {
    const w = rig(), a = await declined(w); await opened(w, a); await w.hook("charge.dispute.closed", dispute(w, a.pi, { status: "prevented", ...kind("block") }));
    ok((await owedCents(w)).join() === String(PRICE) && await res(w, a.id) === "sent" && w.refunds[0].amount === PRICE, "prevented by the card network (block), with nothing returned: the whole refund is still owed and can be approved");
    const v = rig(), b = await declined(v); await opened(v, b); const h = v.hand(b.pi, PART); await v.hook("charge.dispute.closed", dispute(v, b.pi, { status: "prevented" }));
    ok((await owedCents(v)).join() === String(REST) && await res(v, b.id) === "bank_amount_unread", "prevented, and a refund of the disputed amount shows: the rest is listed, and a person says whether it was that refund or came on top");
    ok((await v.ads.refundReturned(b.id, { cents: PART, live: true })).owedUsd === REST / 100, "it was that refund: the rest can be approved");
    const v2 = rig(), b2 = await declined(v2); await opened(v2, b2); v2.hand(b2.pi, PRICE); await v2.hook("charge.dispute.closed", dispute(v2, b2.pi, { status: "prevented", amount: PRICE })); await v2.ads.tick();
    ok(!(await owedCents(v2)).length && (await v2.ads.status(b2.id, b2.token)).refunds[0].state === "already back with you" && !v2.mails.some((m) => m.kind === "refunded"), "a refund of the whole payment settled it: nothing is owed, nobody is asked, and we do not say that we sent it");
    const u = rig(), c = await declined(u); await opened(u, c); await u.hook("charge.dispute.closed", dispute(u, c.pi, { status: "prevented", balance_transactions: [{ amount: -PART, fee: 0, currency: "usd", type: "adjustment" }] }));
    ok((await owedCents(u)).join() === String(REST), "prevented, with the amount taken from our balance: the rest is still owed");
    await v.fail(h); ok((await owedCents(v)).reduce((n, x) => n + x, 0) === PRICE, "that refund fails later: all of it is owed again");
    ok(await res(v, b.id) === "sent" && v.refunds.filter((r) => r.status !== "failed").reduce((n, r) => n + r.amount, 0) === PRICE, "and an approval sends the whole of it");
  }
  // Prevented in any other way than by the network, and the payment shows nothing: not known, so a person reads it.
  for (const [label, more] of [["resolution", kind("resolution")], ["another kind", kind("inquiry")], ["no kind named", {}]]) {
    const w = rig(), a = await declined(w); await opened(w, a); await w.hook("charge.dispute.closed", dispute(w, a.pi, { status: "prevented", ...more })); await w.ads.tick();
    const mail = w.notes.at(-1).text, row = (await w.ads.report()).refundsOwed[0];
    ok((await owedCents(w)).join() === String(PRICE) && await res(w, a.id) === "bank_amount_unread" && w.sends() === 0 && w.ads.reviewWord() === "due", `prevented, ${label}, nothing to be seen: it stays listed, and an approval sends nothing`);
    ok(/closed as prevented/.test(row.state) && /closed as prevented/.test(mail) && /cannot be approved yet/.test(mail) && mail.includes(`refund-returned with {"id": "${a.id}", "key": "${row.key}", "returnedUsd": 0}, with the dollars that went back to the buyer in all in place of 0: every refund and every dispute on this payment together, but not refunds you approved here. At least 0.00, which the payment shows, and ${(PRICE / 100).toFixed(2)} at most. It answers what would then be owed and records nothing; the same request with "live": true records it.`) && !/^Code: /m.test(mail) && /being checked/.test((await w.ads.status(a.id, a.token)).refunds[0].state), `...with the reason and how to record it on the list and in the mail, no code to approve it, and its seller told that it is being checked`);
    const said = await w.ads.refundReturned(a.id, { cents: PART, live: true });
    ok(said.owedUsd === REST / 100 && said.returnedUsd === PART / 100 && (await owedCents(w)).join() === String(REST) && w.sends() === 0, "a person records what went back: that much comes off, and nothing is sent by it");
    await w.hook("charge.dispute.closed", dispute(w, a.pi, { status: "prevented", ...more }));
    ok((await owedCents(w)).join() === String(REST) && await res(w, a.id) === "sent" && w.refunds[0].amount === REST, "the event again does not ask a second time, and the rest is approved and sent");
  }
  {
    const w = rig(), a = await declined(w); await opened(w, a); await w.hook("charge.dispute.closed", dispute(w, a.pi, { status: "prevented" }));
    ok((await w.ads.refundReturned(a.id, { cents: 0, live: true })).owedUsd === PRICE / 100 && await res(w, a.id) === "sent" && w.refunds[0].amount === PRICE, "a person read that nothing went back: the whole refund can be approved");
    const c = rig(), d = await declined(c);
    ok((await thrown(() => c.ads.refundReturned(d.id, { cents: 0, live: true })))?.statusCode === 409 && (await thrown(() => w.ads.refundReturned(a.id, { cents: -1, live: true })))?.statusCode === 400 && (await thrown(() => w.ads.refundReturned(a.id, { cents: 1.5, live: true })))?.statusCode === 400 && (await thrown(() => w.ads.refundReturned("ad_000000000000", { cents: 0 })))?.statusCode === 404, "only a refund that waits to hear it takes an answer, and only whole cents");
    const v = rig(), b = await declined(v); await opened(v, b); await v.hook("charge.dispute.closed", dispute(v, b.pi, { status: "prevented" }));
    const over = await thrown(() => v.ads.refundReturned(b.id, { cents: PRICE + 1, live: true }));
    ok(over?.statusCode === 400 && over.message.includes((PRICE / 100).toFixed(2)) && (await owedCents(v)).join() === String(PRICE) && await res(v, b.id) === "bank_amount_unread", "more than is owed is refused with what is owed, and nothing is recorded");
    ok((await v.ads.refundReturned(b.id, { cents: PRICE, live: true })).state === "done" && !(await owedCents(v)).length && v.sends() === 0 && v.mails.filter((m) => m.kind === "refunded").length === 0, "all of it went back: nothing is left to send");
  }
  // What went back is counted for the payment as a whole: each refund once, each dispute once, and what a person
  // recorded beyond them. Where two readings are possible, a person is asked and nothing can be approved.
  {
    const each = async (what, run) => { try { await run(); } catch (e) { ok(false, `${what}: ${String(e?.message || e)}`); } };
    const total = async (w) => (await owedCents(w)).reduce((n, x) => n + x, 0), told = (w) => w.mails.filter((m) => m.kind === "refunded").length;
    const went = (w) => w.refunds.filter((r) => r.status !== "failed").reduce((n, r) => n + r.amount, 0);
    const say = (w, a, usd, ads = w.ads) => ads.refundReturned(a.id, { cents: Math.round(usd * 100), live: true });
    const asks = async (w, a) => (await w.ads.report()).refundsOwed?.some((r) => r.id === a.id) === true && await res(w, a.id) === "bank_amount_unread";
    const open = (w, a, id) => w.hook("charge.dispute.created", dispute(w, a.pi, { id, status: "needs_response" }));
    const close = (w, a, id, amount, over = {}) => w.hook("charge.dispute.closed", dispute(w, a.pi, { id, amount, ...over }));
    const unknown = { status: "prevented", ...kind("resolution") };
    /** Declined, and a dispute of $6 closed with nothing to be seen; `usd`: what a person then recorded. */
    const case_ = async (usd = null, amount = 600) => { const w = rig(), a = await declined(w); await open(w, a, "dp_1"); await close(w, a, "dp_1", amount, unknown); if (usd !== null) await say(w, a, usd); return [w, a]; };
    const shows = async (w, a, cents, status) => { const h = w.hand(a.pi, cents, status); await w.refunded(a.pi, cents); await w.ads.tick(); return h; };

    // One dispute.
    await each("the recorded refund shows", async () => {
      const [w, a] = await case_(), two = w.other(), said = await say(w, a, 6);
      const h = w.hand(a.pi, 600); await two.refundUpdated(structuredClone(h)); await w.refunded(a.pi, 600); await w.ads.tick();
      ok(said.owedUsd === 4 && await total(w) === 400 && (await two.report()).refundsOwed[0].amount === 4 && told(w) === 0, "6 recorded, and then its refund shows, read by another server: 4 is still owed, and its seller is told of no refund");
      ok(await res(w, a.id) === "sent" && w.refunds.at(-1).amount === 400 && went(w) === PRICE, "the rest is approved and sent: the whole price went back, once");
      await w.fail(h); ok(await total(w) === 600, "the recorded refund fails after that: its amount is owed again");
    });
    await each("the refund is there already", async () => {
      const [w, a] = await case_(); w.hand(a.pi, 590); // its event never came, and it is not the disputed amount
      const said = await say(w, a, 5.9); await w.ads.tick(); const quiet = told(w); await w.refunded(a.pi, 590); await w.ads.tick();
      ok(said.owedUsd === 4.1 && quiet === 0 && told(w) === 0 && await total(w) === 410 && await res(w, a.id) === "sent" && went(w) === PRICE, "5.90 recorded against a refund of 5.90 that already shows: 4.10 stays owed, no mail says a refund was sent, and the rest is approved and sent");
    });
    await each("a refund of the disputed amount", async () => {
      const [w, a] = await case_(); const h = await shows(w, a, 600); await w.refunded(a.pi, 600);
      ok(await total(w) === 400 && await asks(w, a) && told(w) === 0, "a refund of the disputed 6 shows after the dispute closed: 4 is listed, once over two events, and a person says what went back");
      await w.fail(h); ok(await total(w) === PRICE && await asks(w, a), "that refund fails: all of it is listed again");
      ok((await say(w, a, 0)).owedUsd === 10 && await res(w, a.id) === "sent" && went(w) === PRICE, "nothing went back: all of it is sent");
      const [v, b] = await case_(); await shows(v, b, PRICE); ok(await total(v) === 0 && told(v) === 0, "a refund of the whole payment: nothing is left to ask about");
    });
    await each("a part by a refund, a part by a withdrawal", async () => {
      const [w, a] = await case_(); const h = await shows(w, a, 100), listed = await total(w); await say(w, a, 6); const both = await total(w);
      await w.fail(h); ok(listed === 900 && both === 400 && await total(w) === 500, "1 shows and 6 went back in all: 4 is owed, and 5 once that refund fails");
      await shows(w, a, 500); ok(await total(w) === 0 && told(w) === 0 || await asks(w, a), "and another refund after that is never taken for the rest by itself");
    });
    await each("bounds", async () => {
      const [w, a] = await case_(), list = w.stripe.refunds.list; w.stripe.refunds.list = async () => { throw new Error("no answer"); };
      const e = await thrown(() => say(w, a, 6)); w.stripe.refunds.list = list;
      ok(e?.statusCode === 503 && /nothing was recorded/.test(e.message) && await total(w) === PRICE && await asks(w, a), "the payment's refunds cannot be read: nothing is recorded, and it still waits for a person");
      w.hand(a.pi, 200); const low = await thrown(() => say(w, a, 1));
      ok(low?.statusCode === 409 && /shows that 2\.00/.test(low.message) && await total(w) === PRICE - 200 && await asks(w, a), "less than the payment shows is refused, with what it shows");
      const [x, b] = await case_(); x.hand(b.pi, PRICE); const known = await thrown(() => say(x, b, 7));
      ok(known?.statusCode === 409 && /itself says/.test(known.message) && await total(x) === 0, "the whole payment is refunded already: the payment answers, and nothing is recorded over it");
    });
    await each("the dispute is won after all", async () => {
      const [w, a] = await case_(); w.hand(a.pi, 100); await say(w, a, 10); const all = await total(w); await close(w, a, "dp_1", 600, { status: "won" });
      ok(all === 0 && await total(w) === PRICE - 100 && await res(w, a.id) === "sent" && went(w) === PRICE, "all of it recorded, and the dispute is won after all: what no refund shows is owed again, and is sent");
    });

    // A second dispute on the payment.
    await each("two disputes, one by a withdrawal", async () => {
      const [w, a] = await case_(6); await open(w, a, "dp_2"); await close(w, a, "dp_2", 200, unknown); w.t += DAY; await w.ads.tick();
      const text = w.notes.at(-1).text, asked = await asks(w, a);
      ok(asked && /in all in place of 0: every refund and every dispute on this payment together/.test(text) && text.includes("10.00 at most") && text.includes("It replaces the 6.00 you recorded before"), "6 recorded, and a second dispute is not known: the mail asks for the total of the payment, up to all of it");
      const said = await say(w, a, 8); ok(said.owedUsd === 2 && said.recordedBeforeUsd === 6 && await res(w, a.id) === "sent" && went(w) === 200, "8 in all: 2 is owed and sent, and the buyer has the price once");
    });
    await each("two disputes, one by a refund", async () => {
      const [w, a] = await case_(null, 400); await shows(w, a, 400); await say(w, a, 4); await open(w, a, "dp_2"); await close(w, a, "dp_2", 200, unknown);
      const said = await say(w, a, 4); await w.ads.tick();
      ok(said.owedUsd === 6 && await total(w) === 600 && told(w) === 0 && await res(w, a.id) === "sent" && went(w) === PRICE, "the 4 that the dashboard shows is recorded again for the second: it comes off once, and 6 is owed and sent");
    });
    await each("two disputes, neither known", async () => {
      const w = rig(), a = await declined(w); await open(w, a, "dp_1"); await open(w, a, "dp_2"); await close(w, a, "dp_1", 600, unknown); const first = await res(w, a.id);
      await close(w, a, "dp_2", 100, unknown); await shows(w, a, 600);
      ok(first === "disputed", "while the second is open nothing is sent"); ok(await total(w) === 400 && await asks(w, a), "a refund that settles the first leaves the question about the second");
      ok((await say(w, a, 7)).owedUsd === 3 && await res(w, a.id) === "sent" && went(w) + 100 === PRICE, "7 in all: 3 is owed and sent");
    });
    for (const [what, over, owed] of [["won", { status: "won" }, 400], ["lost for 1", { status: "lost" }, 300]]) await each(`the second is ${what}`, async () => {
      const [w, a] = await case_(6); await open(w, a, "dp_2"); await close(w, a, "dp_2", 100, over); const then = await total(w); await shows(w, a, 600);
      ok(then === owed && await total(w) === owed && told(w) === 0 && await res(w, a.id) === "sent" && w.refunds.at(-1).amount === owed, `6 recorded, a second dispute ${what}, and then the refund of 6 shows: ${owed / 100} is still owed, and its seller is told of no refund`);
    });

    // One refund never settles two debts.
    await each("the bank's refund fails after the owner sent the rest", async () => {
      const w = rig(), a = await declined(w); await open(w, a, "dp_1"); const h = w.hand(a.pi, 300); await close(w, a, "dp_1", 300, unknown); const rest = await shows(w, a, 700), first = told(w);
      await w.fail(h); const once = await total(w); await w.refunded(a.pi, 700); await w.ads.approveRefund(a.id); await w.hook("refund.updated", structuredClone(rest)); await w.ads.tick();
      ok(once === 300 && await total(w) === 300 && told(w) === first, "3 by the bank and 7 by hand, and the 3 fails: 3 is listed, over any number of events, and no mail is sent for the 7 again");
      await say(w, a, 7); ok(await total(w) === 300 && await res(w, a.id) === "sent" && went(w) === PRICE, "approved, the 3 is sent");
    });

    // A recorded refund that is first seen as failed.
    for (const usd of [6, 10]) await each("first seen as failed", async () => {
      const [w, a] = await case_(usd); const h = w.hand(a.pi, usd * 100); await w.fail(h); await w.ads.tick();
      ok(await total(w) === PRICE && await asks(w, a) && /has failed/.test(w.notes.at(-1).text), `${usd} recorded, and its refund first shows as failed: all of it is listed, and a person is asked again`);
      ok((await say(w, a, 0)).owedUsd === 10 && await res(w, a.id) === "sent" && went(w) === PRICE, "nothing went back: all of it is sent");
    });

    await each("all of it recorded, and a part fails", async () => {
      const [w, a] = await case_(); const h = await shows(w, a, 100); await say(w, a, 10); const none = await total(w); await w.fail(h); await w.ads.tick();
      ok(none === 0 && await asks(w, a) && (await say(w, a, 10)).owedUsd === 0 && w.sends() === 0, "all of it, or more, had gone back, and a refund in it fails: a person says what is left");
    });
    // Two refunds that together make the recorded amount: one can be the owner's own, sent for the rest.
    await each("the rest sent by hand, beside a part of the recorded money", async () => {
      const [w, a] = await case_(6); w.hand(a.pi, 400); await shows(w, a, 200); w.t += DAY; await w.ads.tick();
      ok(await total(w) === 400 && await asks(w, a) && w.sends() === 0 && told(w) === 0, "6 recorded, to come back as 2 and 4; 4 more is sent by hand and the first 2 shows: a person is asked, and nothing can be approved");
      const x = await say(w, a, 10); ok(x.owedUsd === 0 && await total(w) === 0 && w.sends() === 0, "...10 went back in all: nothing more is sent");
      const [v, b] = await case_(6); v.hand(b.pi, 400); await shows(v, b, 200); const y = await say(v, b, 6);
      ok(y.owedUsd === 4 && await res(v, b.id) === "sent" && went(v) === PRICE, "the two were the recorded 6: said once more, and the 4 is sent");
    });
    // Two readings: asked again, never guessed, and no mail.
    for (const [what, usd, cents, listed] of [["equal halves", 5, 500, 500], ["the rest typed for what went back", 6, 400, 600], ["less than was recorded", 6, 550, 450], ["all was recorded, and part shows", 10, 400, 600], ["the recorded amount, and as much could be sent on top", 3, 300, 700]]) await each(what, async () => {
      const [w, a] = await case_(usd); await shows(w, a, cents); w.t += DAY; await w.ads.tick();
      ok(await total(w) === listed && await asks(w, a) && told(w) === 0 && w.sends() === 0 && /has shown another refund since/.test(w.notes.at(-1).text), `${what}: listed with the reason, not approvable, and its seller is told of no refund`);
      const x = await say(w, a, cents / 100); ok(x.owedUsd === listed / 100 && await res(w, a.id) === "sent" && went(w) === PRICE, "...it was the recorded one: the rest is sent");
    });
    await each("equal halves, and it came on top", async () => { const [w, a] = await case_(5); await shows(w, a, 500); ok((await say(w, a, 10)).owedUsd === 0 && await total(w) === 0 && told(w) === 0 && w.sends() === 0, "a withdrawal of 5 and a refund of 5 by hand: 10 in all, and nothing is owed"); });
    await each("nothing was recorded", async () => { const [w, a] = await case_(0); await shows(w, a, 600); ok(await total(w) === 400 && await res(w, a.id) === "sent" && went(w) === PRICE, "0 recorded, and a refund shows: it is what went back since, and the rest is owed"); });
    await each("after the send", async () => {
      const [w, a] = await case_(6); await res(w, a.id); await w.ads.tick(); await shows(w, a, 500); w.t += DAY; await w.ads.tick();
      ok(await total(w) === 100 && await asks(w, a) && /has shown another refund since/.test(w.notes.at(-1).text), "6 recorded, 4 sent, and then a refund of 5 shows: the 1 that can still be owed is listed, and we are told");
      const x = await say(w, a, 5); ok(x.owedUsd === 1 && await res(w, a.id) === "sent" && went(w) === PRICE, "5 in all beside what we sent: the 1 is sent");
      const [v, b] = await case_(6); await res(v, b.id); await shows(v, b, 700); v.t += DAY; await v.ads.tick(); const n = v.notes.length, over = v.notes.at(-1); v.t += DAY; await v.ads.tick();
      ok(await total(v) === 0 && /more went back than we came to owe on it, by 1\.00/.test(over.text) && over.subject === "More went back than we owed on a seller ad" && v.notes.length === n, "one of 7 instead: more went back than was owed, and the daily mail says so, once");
    });

    // What the seller is told an end leaves owed is what is owed: a part that already went back is off it.
    const ran = async (w, days = 3) => { const a = await paid(w); await w.ads.approve(a.id); w.t += days * DAY; return a; }, last = (w) => w.mails.at(-1).text;
    for (const [usd, says] of [[0, "We ended your ad. We owe you $5.72 for 4 unused days of 7. It goes back to your card, once we approve the refund."], [3, "We ended your ad. Its 4 unused days of 7 come to $5.72, and $3.00 already went back to you. We owe you $2.72. It goes back to your card, once we approve the refund."], [6, "We ended your ad. Its 4 unused days of 7 come to $5.72. At least that much of your payment already went back to you, so nothing more is owed."]]) await each(`ended after ${usd} by hand`, async () => {
      const w = rig(), a = await ran(w); if (usd) { w.hand(a.pi, usd * 100); await w.refunded(a.pi, usd * 100); }
      const r = await w.ads.end(a.id), text = last(w); await w.ads.tick(); await w.ads.tick(); const owes_ = usd === 6 ? 0 : 572 - usd * 100;
      ok(text.includes(says) && r.refund.cents === owes_ && await total(w) === owes_ && told(w) === 0, `a running ad ended after ${usd} was refunded by hand: the mail and the answer name the ${owes_ / 100} that is owed`);
      if (owes_) ok(await res(w, a.id) === "sent" && w.refunds.at(-1).amount === owes_, "...and that is what is sent");
      ok((await w.ads.status(a.id, a.token)).refunds.every((x) => x.usd > 0), "...and no refund of nothing is shown");
    });
    await each("declined after a part by hand", async () => {
      const w = rig(), a = await paid(w); w.hand(a.pi, 300); await w.refunded(a.pi, 300); const r = await w.ads.decline(a.id, { why: "words" });
      ok(/It did not run, and we owe you \$7\.00\. The other \$3\.00 of your payment already went back to you\. We send it back to your card by \w+day, /.test(last(w)) && !/whole payment/.test(last(w)) && r.refund.cents === 700 && await total(w) === 700, "a waiting ad declined after 3 was refunded by hand: the mail and the answer name the 7 that is owed");
      const v = rig(), b = await paid(v); v.hand(b.pi, 300); await v.refunded(b.pi, 300); v.t += 3 * DAY + MIN; await v.ads.tick(); ok(/we owe you \$7\.00\. The other \$3\.00/.test(last(v)), "one whose wait ended unread: the same");
      const x = rig(), c = await ran(x); x.hand(c.pi, 100); await x.refunded(c.pi, 100); await x.ads.setPaused(c.id, true); x.t += 400 * DAY; await x.ads.tick(); ok(/come to \$5\.72, and \$1\.00 already went back to you\. We owe you \$4\.72/.test(x.mails.find((m) => m.kind === "ended")?.text), "one paused past its limit: the same");
    });
    await each("ended under a dispute that is then not known", async () => {
      const w = rig(), a = await ran(w); await open(w, a, "dp_1"); await w.ads.end(a.id); await close(w, a, "dp_1", 300, unknown);
      ok(/come to \$5\.72\. We are checking what the bank already returned to you in a dispute, and we owe you the rest\./.test(last(w)) && await asks(w, a), "the mail names no amount as owed while a person has to say what went back");
    });
    // A refund made by hand whose event has not reached us: the payment is read before the amount is written. By card and in USDC.
    const by = { card: { pay: (w) => paid(w), back: "to your card" }, USDC: { pay: (w) => w.paid(1), back: "in USDC to the wallet that paid" } };
    const list_ = (w) => { const f = w.stripe.refunds.list; w.stripe.refunds.list = async () => { throw new Error("no answer"); }; return () => { w.stripe.refunds.list = f; }; };
    const three = async (w, a, days = 3) => { await w.ads.approve(a.id); w.t += days * DAY; };
    for (const [how, { pay, back }] of Object.entries(by)) await each(`by hand, its event not here, ${how}`, async () => {
      for (const [usd, says, owes_] of [[3, "come to $5.72, and $3.00 already went back to you. We owe you $2.72.", 272], [6, "At least that much of your payment already went back to you, so nothing more is owed.", 0]]) {
        const w = rig(), a = await pay(w); await three(w, a); w.hand(a.pi, usd * 100); const r = await w.ads.end(a.id), text = last(w); await w.refunded(a.pi, usd * 100); await w.ads.tick();
        ok(text.includes(says) && r.refund.cents === owes_ && await total(w) === owes_ && told(w) === 0 && w.mails.filter((m) => m.kind === "ended").length === 1 && w.sends() === 0, `${how}: ended after ${usd} by hand whose event had not arrived: the mail and the answer name the ${owes_ / 100} that is owed, and the event changes nothing`);
      }
      const d = rig(), b = await pay(d); d.hand(b.pi, 300); const r = await d.ads.decline(b.id, { why: "words" });
      ok(last(d).includes(`we owe you $7.00. The other $3.00 of your payment already went back to you. We send it back ${back} by `) && r.refund.cents === 700 && await total(d) === 700, `${how}: declined, the same`);
      const e = rig(), c = await pay(e); e.hand(c.pi); await e.ads.decline(c.id, { why: "words" }); await e.ads.tick();
      ok(/your whole payment was refunded\./.test(last(e)) && e.mails.filter((m) => ["refused", "refunded"].includes(m.kind)).length === 1 && await total(e) === 0, `${how}: declined after all of it went back: one mail, and nothing is owed`);
      const u = rig(), n = await pay(u); u.hand(n.pi, 300); u.t += 3 * DAY + MIN; await u.ads.tick(); ok(/we owe you \$7\.00\. The other \$3\.00/.test(last(u)), `${how}: not read in time, the same`);
      const p = rig(), m = await pay(p); await three(p, m); await p.ads.setPaused(m.id, true); p.hand(m.pi, 100); p.t += 400 * DAY; await p.ads.tick(); ok(/\$1\.00 already went back to you\. We owe you \$4\.72/.test(p.mails.find((x) => x.kind === "ended")?.text), `${how}: paused past its limit, the same`);
    });
    for (const [how, { pay, back }] of Object.entries(by)) await each(`the payment cannot be read, ${how}`, async () => {
      const owes_ = /[Ww]e owe you (\$|your whole)/;
      const w = rig(), a = await pay(w); await three(w, a); w.hand(a.pi, 300); const up = list_(w), r = await w.ads.end(a.id); up();
      ok(last(w).includes(`Its 4 unused days of 7 come to $5.72. We are checking whether part of your payment already went back to you, and we owe you the rest. It goes back ${back}, once we approve the refund.`) && !owes_.test(last(w)) && r.ad.status === "ended" && r.refund.unseen === true, `${how}: its refunds cannot be read: the ad ends, and its mail names no amount as owed`);
      const first = await res(w, a.id), second = await res(w, a.id); ok(first === "partly_refunded" && second === "sent" && w.refunds.at(-1).amount === 272 && w.sends() === 1, `${how}: ...the approval still reads it first, and only the 2.72 is sent`);
      const z = rig(), k = await pay(z); await three(z, k); z.hand(k.pi, 600); await z.refunded(k.pi, 600); const back_ = list_(z); await z.ads.end(k.id); back_();
      ok(last(z).includes("Its 4 unused days of 7 come to $5.72. By our records at least that much of your payment already went back to you.") && !/We are checking|we owe you|It goes back/i.test(last(z)) && await total(z) === 0, `${how}: ...with 6 known to have gone back before, its mail promises nothing further`);
      const d = rig(), b = await pay(d), on = list_(d); await d.ads.decline(b.id, { why: "words" }); on();
      ok(/we are checking whether part of your payment already went back to you, and we owe you the rest\./.test(last(d)) && !owes_.test(last(d)) && (await d.get(b.id)).status === "refused" && await total(d) === PRICE, `${how}: a waiting one is declined the same way`);
      const u = rig(), n = await pay(u), ready = list_(u); u.t += 3 * DAY + MIN; await u.ads.tick(); ready(); ok((await u.get(n.id)).reason === "not_read" && /we are checking whether part/.test(last(u)) && !owes_.test(last(u)), `${how}: nor does one nobody read in time wait for it`);
      const x = rig(), c = await pay(x); await three(x, c); const go = list_(x); await x.ads.end(c.id, { breach: true }); go(); ok(/The price is not refunded\./.test(last(x)), `${how}: an end for a breach names no refund and reads nothing`);
    });

    // An ad we ended under a dispute: its seller is told once the bank has decided, whatever it decided.
    for (const [how, { pay }] of Object.entries(by)) await each(`ended under a dispute, ${how}`, async () => {
      const ends = (w) => w.mails.filter((m) => m.kind === "ended");
      for (const amount of [PRICE, 800]) {
        const w = rig(), a = await pay(w); await three(w, a); await open(w, a, "dp_1"); await w.ads.end(a.id); const before = ends(w).length;
        await close(w, a, "dp_1", amount); await close(w, a, "dp_1", amount); await w.ads.tick(); w.t += DAY; await w.ads.tick();
        ok(before === 0 && ends(w).length === 1 && ends(w)[0].text.includes("We ended your ad. Its 4 unused days of 7 come to $5.72. The bank already returned at least that much of your payment to you in a dispute, so nothing more is owed.") && told(w) === 0 && await total(w) === 0 && w.sends() === 0, `${how}: the bank then takes ${amount / 100} of 10: its seller is told once that the ad ended and that nothing more is owed`);
      }
      const v = rig(), b = await pay(v); await three(v, b); await open(v, b, "dp_1"); await v.ads.end(b.id); v.hand(b.pi, 300); await close(v, b, "dp_1", PRICE, { status: "won" });
      ok(ends(v).length === 1 && /We owe you \$2\.72\./.test(last(v)) && await total(v) === 272, `${how}: won, after 3 by hand whose event had not arrived: the mail names the 2.72 that is owed`);
      const x = rig(), c = await pay(x); await three(x, c); await open(x, c, "dp_1"); await x.ads.end(c.id, { breach: true }); await close(x, c, "dp_1", PRICE); ok(ends(x).length === 1 && /broke the advertising terms/.test(last(x)), `${how}: one ended for a breach is told so at its end, and no more`);
    });

    // The processor says that a payment was disputed, and no event of it reached us.
    await each("a dispute we never heard of", async () => {
      const w = rig(), a = await declined(w); w.charges.get(a.pi).disputed = true; await w.ads.tick();
      const look = (await w.ads.approveRefund(a.id)).refunds[0], first = await res(w, a.id); w.t += DAY; await w.ads.tick(); const text = w.notes.at(-1).text;
      ok(/was disputed, and no word of that dispute has reached us/.test(look.state) && first === "bank_amount_unread" && w.sends() === 0 && await total(w) === PRICE && /was disputed, and no word of that dispute has reached us/.test(text) && !/^Code: /m.test(text), "an approval of it is held with the reason, on the list and in the mail, and nothing is sent");
      await open(w, a, "dp_1"); const during = (await w.ads.report()).refundsOwed[0].state; await close(w, a, "dp_1", 400);
      ok(/disputed: nothing is sent until the bank decides/.test(during) && await total(w) === 600 && await res(w, a.id) === "sent" && w.refunds.at(-1).amount === 600, "its events arrive: the bank took 4, and the 6 that is left can be approved");
      const v = rig(), b = await declined(v); v.charges.get(b.pi).disputed = true; await res(v, b.id); await say(v, b, 4); const owed = await total(v); await open(v, b, "dp_1"); await close(v, b, "dp_1", 400);
      ok(owed === 600 && await asks(v, b) && (await say(v, b, 4)).owedUsd === 6 && await res(v, b.id) === "sent" && v.refunds.at(-1).amount === 600, "a person recorded 4 before the events came: they ask again, and the 4 is never counted twice");
      const x = rig(), c = await declined(x); await open(x, c, "dp_1"); await close(x, c, "dp_1", 400, { status: "won" }); x.charges.get(c.pi).disputed = true;
      ok(await res(x, c.id) === "sent" && x.refunds[0].amount === PRICE, "CONTROL: a dispute we know the outcome of holds nothing");
    });

    // A record that clears a debt is said once, so that a mistake is seen.
    await each("a cleared debt", async () => {
      const [w, a] = await case_(); await w.ads.tick(); await say(w, a, 10); w.t += DAY; await w.ads.tick(); const n = w.notes.length, m = w.notes.at(-1); w.t += DAY; await w.ads.tick();
      ok(/You recorded that 10\.00 went back in all on this payment, so nothing is owed on it and nothing will be sent\. If that is wrong, correct it: POST/.test(m.text) && m.subject === "Your record cleared a seller ad refund" && !/"live": true/.test(m.text) && w.notes.length === n, "10 recorded of 10: the next daily mail says that nothing will be sent and how to correct it, once");
      const [v, b] = await case_(); await v.ads.tick(); await say(v, b, 10); await say(v, b, 6); v.t += DAY; await v.ads.tick(); ok(!/nothing will be sent/.test(v.notes.at(-1).text), "corrected before that mail: it says no such thing");
      // Owed again before that mail: the bank's later word, or a refund that failed.
      const says = (w) => w.notes.some((x) => /nothing is owed on it/.test(x.text));
      for (const usdc of [false, true]) for (const [what, again, cents] of [["the dispute is then won", (x, c) => close(x, c, "dp_1", 600, { status: "won" }), PRICE], ["a refund then fails", async (x, c, h) => { await say(x, c, 10); await x.fail(h); }, PRICE]]) {
        const x = rig(), c = await (usdc ? x.paid(1) : paid(x)); await x.ads.decline(c.id, { why: "words" }); await open(x, c, "dp_1"); await close(x, c, "dp_1", 600, unknown); await x.ads.tick();
        const h = what.includes("fails") ? x.hand(c.pi, 100) : null; if (h) await x.refunded(c.pi, 100); await say(x, c, 10); const none = await total(x); await again(x, c, h); x.t += DAY; await x.ads.tick();
        ok(none === 0 && await total(x) === cents && !says(x) && x.notes.at(-1).text.includes("10.00 USD back"), `${usdc ? "USDC" : "card"}: 10 recorded, and ${what} before that mail: it lists the 10 and never says that nothing is owed`);
        if (!h) { await res(x, c.id); x.t += DAY; await x.ads.tick(); ok(x.sends() === 1 && !says(x), "...nor once the 10 was sent"); }
      }
    });

    // "We sent your refund" is never said of a refund that can be the bank's own.
    await each("the bank's refund after a wrong record", async () => {
      const [w, a] = await case_(0); await res(w, a.id); await w.ads.tick(); const first = told(w); await shows(w, a, 600); w.t += DAY; await w.ads.tick();
      ok(first === 1 && told(w) === 1 && (await w.ads.status(a.id, a.token)).refunds.length === 1 && /more went back than we came to owe on it, by 6\.00/.test(w.notes.at(-1).text), "0 recorded and 10 sent, and then the bank's 6 shows: its seller is mailed the 10 alone, and we are told of the 6");
      const e = await thrown(() => say(w, a, 6)); ok(/10\.00 was sent from here, so 0\.00 is the most.*the buyer has more than was owed/.test(e?.message), "and a correction then says that the buyer has more than was owed");
      const v = rig(), b = await declined(v); await open(v, b, "dp_1"); await shows(v, b, PRICE); const during = told(v); await close(v, b, "dp_1", PRICE, unknown); await v.ads.tick();
      ok(during === 0 && told(v) === 0 && (await v.ads.status(b.id, b.token)).refunds[0].state === "already back with you", "nor of one that shows while the dispute is open");
    });

    // Shown first, recorded with `live`, and corrected.
    await each("corrections", async () => {
      const [w, a] = await case_(), two = w.other(), look = (usd, ads = w.ads) => ads.refundReturned(a.id, { cents: usd * 100 });
      const saw = await look(6), still = await asks(w, a);
      ok(saw.live === false && saw.owedUsd === 4 && saw.returnedUsd === 6 && still && (await two.report()).refundsOwed[0].amount === 10, "without live it answers what would be owed, and records nothing on any server");
      await say(w, a, 10); const none = await total(w), seen = await look(6), kept = await total(w), right = await say(w, a, 6, two); await w.ads.tick(); w.t += DAY; await w.ads.tick();
      const text = w.notes.at(-1).text;
      ok(none === 0 && kept === 0 && seen.recordedBeforeUsd === 10 && right.owedUsd === 4 && await total(w) === 400, "all of it recorded by mistake: another server shows and then records the right total, and the rest is owed again");
      ok(/You recorded that 6\.00 went back in all\. If that is wrong, do not approve this/.test(text) && text.includes(`{"id": "${a.id}", "key": "${saw.key}", "returnedUsd": 0}`) && !/"live": true/.test(text.split("You recorded")[1].split("Code:")[0].split("Owed to")[0]), "the mail says what was recorded and how to correct it, with a request that only shows the result as printed");
      ok((await say(w, a, 1)).owedUsd === 9 && (await say(w, a, 0)).owedUsd === 10 && (await say(w, a, 6)).owedUsd === 4, "corrected down, to nothing and up again: always from the whole that was owed");
      const over = await thrown(() => say(w, a, 10.01)); await close(w, a, "dp_1", 600, unknown); ok(over?.statusCode === 400 && await total(w) === 400, "more than was owed is refused, and the dispute's event again changes nothing");
      const done = await res(w, a.id), most = await thrown(() => say(w, a, 7, two)), after = await say(w, a, 5, two);
      ok(done === "sent" && most?.statusCode === 400 && after.owedUsd === 1 && await total(w) === 100, "a record found wrong after the send is still corrected, counted beside what was sent");
    });
    await each("two servers", async () => {
      const [w, a] = await case_(), two = w.other(); await two.report();
      const r = await Promise.allSettled([say(w, a, 6), say(w, a, 1, two)]), won = r.filter((x) => x.status === "fulfilled");
      ok(won.length === 1 && r.find((x) => x.status === "rejected").reason.statusCode === 409 && await total(w) === Math.round(won[0].value.owedUsd * 100), "two servers record at once: one is taken, and the other is told that it changed");
    });
    await each("a send with no answer", async () => {
      const [w, a] = await case_(1); w.faults.push("lost"); w.t += HOUR;
      const sent = await res(w, a.id), e = await thrown(() => say(w, a, 6)); await w.ads.tick();
      ok(sent === "unconfirmed" && e?.statusCode === 409 && w.sends() === 1 && await total(w) === 0, "a send whose answer is not known: what was recorded stands, and the payment settles it");
      const [x, b] = await case_(1); x.faults.push("never"); x.t += HOUR;
      const lost = await res(x, b.id), no = await thrown(() => say(x, b, 6)); x.t += HOUR;
      ok(lost === "unconfirmed" && /not known/.test(no?.message) && (await say(x, b, 6)).owedUsd === 4 && await res(x, b.id) === "sent" && went(x) === 400, "one that never arrived can be corrected an hour later, and the right amount is sent");
      const [y, c] = await case_(6); y.faults.push("lost"); y.t += HOUR; await res(y, c.id); await shows(y, c, 600);
      ok(await total(y) === 0 && went(y) === PRICE && y.sends() === 1, "the recorded refund shows while our own send has no answer: ours settles the rest, and the other is the one recorded");
    });
  }
  // Any order of what can happen on one payment: ads declined and ads that ran, with one dispute and with two, refunds
  // that fail, refunds made by hand, wrong records and their corrections, events lost, repeated and late (a dispute's
  // opening included), and two servers. The truth is kept here, as the bank and the processor hold it, and never read
  // from our own count. Whatever the order, the buyer never gets more than was owed, a debt is never missing from the
  // list, no mail says "sent" while money is owed, and the mail of an end names what is owed, unless what the person
  // recorded was itself wrong; a correction then sets it right.
  {
    let seed = Number(process.env.SELLER_AD_ORDERS_SEED) || 20261224; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647, pick = (n) => Math.floor(rnd() * n), one = (l) => l[pick(l.length)];
    const rounds = Number(process.env.SELLER_AD_ORDERS) || (process.env.STATE_DATABASE_URL ? 60 : 500);
    for (const disputes of [1, 2]) {
      const bad = { overpaid: [], hidden: [], mail: [], amount: [], cleared: [], stuck: [], error: [] };
      let sends = 0, asked = 0, blind = 0, runs = 0;
      for (let i = 0; i < rounds; i++) {
        const w = rig(), run = rnd() < 0.5, log = [run ? "ran" : "waits"], a = await paid(w), two = w.other(), ads = () => (rnd() < 0.5 ? w.ads : two);
        if (run) { runs++; await w.ads.approve(a.id); w.t += 3 * DAY; }
        // `took` left the payment with no refund to show for it. `DUE`: what the end of the ad came to, 0 while it has not ended.
        let took = 0, DUE = 0, wrong = false, ever = false, unseen = false; const coming = [], late = [], WHOLE = run ? 572 : PRICE;
        const plan = Array.from({ length: disputes }, (_, k) => ({ id: `dp_${k + 1}`, amount: one([100, 200, 300, 400, 500, 600]), how: one(["refund", "refund", "near", "split", "withdrawal", "nothing", "block", "won", "lost", "unread", "seen"]), at: 0 }));
        if (disputes === 2 && plan[0].amount + plan[1].amount > PRICE) plan[1].amount = PRICE - plan[0].amount || 100;
        const ourSends = () => w.refunds.filter((r) => r.status !== "failed" && r.metadata?.seller_ad_refund).reduce((n, r) => n + r.amount, 0), hands = () => w.refunds.filter((r) => r.status !== "failed" && !r.metadata?.seller_ad_refund);
        const due = () => coming.reduce((n, x) => n + x, 0), away = () => took + hands().reduce((n, r) => n + r.amount, 0), really = () => Math.max(0, DUE - away() - due() - ourSends());
        const ev = async (f) => { const n = rnd(); if (n < 0.15) return; await f(); if (n > 0.85) await f(); }; // lost, or told twice
        const ended = async () => { if (!DUE && ["ended", "refused"].includes((await w.get(a.id)).status)) DUE = WHOLE; };
        const show = async () => { if (!coming.length) return; const h = w.hand(a.pi, coming.shift(), rnd() < 0.2 ? "pending" : "succeeded"); if (rnd() < 0.15) await w.fail(h); else await ev(() => w.refunded(a.pi, h.amount)); };
        // What the bank does happens at once; the word of it, now and then, only later and in any order.
        const word = async (f) => { if (rnd() < 0.25) { late.push(f); unseen = true; } else await f(); };
        const arrive = async () => { while (late.length) await late.splice(pick(late.length), 1)[0](); unseen = false; await ended(); };
        const next = async () => {
          const d = plan.find((x) => x.at < 2); if (!d) return;
          const dp = (over) => dispute(w, a.pi, { id: d.id, amount: d.amount, ...over });
          if (d.at === 0) { d.at = 1; w.charges.get(a.pi).disputed = true; const o = dp({ status: "needs_response" }); return word(() => w.hook("charge.dispute.created", o)); }
          d.at = 2; const close = (over) => { const o = dp(over), f = () => w.hook("charge.dispute.closed", o); d.again = f; return word(f); };
          if (d.how === "won") await close({ status: "won" }); else if (d.how === "block") await close({ status: "prevented", ...kind("block") });
          else if (d.how === "lost") { took += d.amount; await close({}); } else if (d.how === "unread") { took += d.amount; await close({ amount: null }); }
          else if (d.how === "seen") { took += d.amount; await close({ status: "prevented", balance_transactions: [{ amount: -d.amount, fee: 0, currency: "usd", type: "adjustment" }] }); }
          else { if (d.how === "withdrawal") took += d.amount; else if (d.how !== "nothing") for (const x of d.how === "split" ? [50, d.amount - 50] : [d.how === "near" ? d.amount - 10 : d.amount]) coming.push(x); if (rnd() < 0.3) await show(); await close({ status: "prevented", ...kind("resolution") }); }
          await ended();
        };
        const record = async (right) => {
          // Right: all that went back, with a refund that is made and does not show yet, up to what can be recorded.
          const real = Math.min(DUE - ourSends(), away() + due()), cents = right ? real : pick(DUE / 50 + 1) * 50;
          if (cents < 0) return;
          try { await ads().refundReturned(a.id, { cents, live: true }); asked++; wrong = cents !== real; ever ||= wrong; } catch (e) { if (![400, 409].includes(e.statusCode)) throw e; }
        };
        const listed = async () => (await owedCents(w)).reduce((n, x) => n + x, 0);
        const send = async () => {
          const before = ourSends(); w.t += 61 * MIN; w.refundStatus = rnd() < 0.2 ? "pending" : "succeeded";
          await ads().approveRefund(a.id, live).catch((e) => { if (e.statusCode !== 409) throw e; });
          if (ourSends() === before) return;
          sends++; if (ourSends() + away() + due() <= DUE || ever) return;
          // Two disputes, the one known and the other's word still under way: the processor's one mark cannot tell them apart.
          if (unseen && disputes === 2) { blind++; ever = true; } else bad.overpaid.push(`${i} ${log.join(" ")}`);
        };
        const mails = () => w.mails.filter((m) => m.kind === "refunded").length; let mailed = 0;
        const check = async () => {
          const owed = really(), n = w.notes.length; await w.ads.tick(); const l = await listed();
          if (l > 0 && w.notes.slice(n).some((x) => /nothing is owed on it and nothing will be sent/.test(x.text))) bad.cleared.push(`${i} ${l} listed: ${log.join(" ")}`);
          if (l < owed && !wrong && !unseen && plan.every((d) => d.at !== 1)) bad.hidden.push(`${i} ${l} listed of ${owed}: ${log.join(" ")}`);
          if (mails() > mailed && owed > 0 && !ever && !unseen) bad.mail.push(`${i} ${owed} owed: ${log.join(" ")}`); mailed = mails();
        };
        const end = async () => {
          if (DUE) return; const n = w.mails.length, list = w.stripe.refunds.list;
          if (rnd() < 0.15) w.stripe.refunds.list = async () => { throw new Error("no answer"); }; // the payment cannot be read as the ad ends
          try { if (run) await w.ads.end(a.id); else await w.ads.decline(a.id, { why: "words" }); } catch (e) { if (e.statusCode !== 409) throw e; return; } finally { w.stripe.refunds.list = list; }
          await ended(); const m = w.mails.slice(n).find((x) => ["ended", "refused"].includes(x.kind)); if (!m) return;
          const says = /nothing more is owed|By our records at least/.test(m.text) ? 0 : /whole payment( of \$[\d.]+\d)?\./.test(m.text) ? PRICE : /We are checking/i.test(m.text) ? null : Math.round(Number(/[Ww]e owe you \$([\d.]+\d)/.exec(m.text)?.[1]) * 100);
          const still = ((await w.get(a.id)).refunds || []).reduce((n, r) => n + (r.state === "approval" ? r.cents : 0), 0); // not one by hand that is on its way
          if (says !== null && says !== still) bad.amount.push(`${i} ${says} mailed, ${still} listed: ${log.join(" ")}`);
          // And what is owed in truth, with no dispute in the way: a refund by hand counts though its event is still to come.
          if (says !== null && says !== really() && plan.every((d) => !d.at)) bad.amount.push(`${i} ${says} mailed, ${really()} owed: ${log.join(" ")}`);
        };
        try {
          for (let k = 0; k < 12 + 3 * disputes; k++) {
            const o = k === 5 && !DUE ? "end" : one(["next", "next", "next", "show", "show", "record", "wrong", "send", "send", "hand", "hand", "fail", "fail", "again", "time", "lost", "arrive", "end"]); log.push(o);
            if (o === "next") await next(); else if (o === "show") await show(); else if (o === "end") await end(); else if (o === "arrive") await arrive();
            else if (o === "record") { if (!unseen) await record(true); } else if (o === "wrong") { if (rnd() < 0.3 && !unseen) await record(false); }
            else if (o === "send") { if (!wrong) await send(); } else if (o === "time") w.t += run && !DUE ? 0 : 5 * HOUR;
            // By hand in the dashboard: the rest, or a part of it, as the owner knows it; before the end, a part of the price.
            else if (o === "hand") { const m = DUE ? really() : Math.min(300, PRICE - 50 - away() - due()); if (m >= 50 && !wrong && !unseen && plan.every((d) => d.at !== 1)) { const h = w.hand(a.pi, DUE && rnd() < 0.5 ? m : Math.min(m, Math.max(50, Math.round((m * rnd()) / 50) * 50))); const f = () => w.refunded(a.pi, h.amount); if (DUE) await ev(f); else if (rnd() < 0.5) late.push(f); else await f(); } }
            else if (o === "fail") { const r = one(w.refunds.filter((x) => x.status !== "failed")); if (r) await w.fail(r); }
            else if (o === "again") { const d = plan.find((x) => x.again); if (d && !late.length) await d.again(); }
            else if (o === "lost" && !wrong) { w.faults.push(one(["lost", "never", "500"])); await send(); w.faults.length = 0; }
            log[log.length - 1] += `:${w.refunds.at(-1)?.amount ?? 0}`;
            if (rnd() < 0.6) await check(); // else more happens before the minute job runs
          }
          // The end: every dispute decided, every event arrived, every refund shown, and a person who does what the mail asks.
          while (plan.some((d) => d.at < 2)) await next();
          await arrive(); await end(); while (coming.length) await show();
          for (const r of w.refunds) if (r.status === "pending") { r.status = "succeeded"; await w.hook("refund.updated", structuredClone(r)); }
          log.push("last");
          for (let k = 0; k < 8 && (k === 0 || await listed() > 0); k++) { if (wrong || await asks_(w, a)) await record(true); await check(); w.t += DAY; await send(); for (const r of w.refunds) if (r.status === "pending") { r.status = "succeeded"; await w.hook("refund.updated", structuredClone(r)); } }
          await check();
          const all = away() + ourSends();
          // One that we ended is told so once, whatever a dispute on it came to.
          const told_ = w.mails.filter((m) => m.kind === "ended").length, why = (await w.get(a.id)).reason; if (told_ !== (why === "ended_by_us" ? 1 : 0)) bad.mail.push(`${i} ${told_} mails of its end (${why}): ${log.join(" ")}`);
          if (all < DUE || !DUE) bad.stuck.push(`${i} ${all} of ${DUE}: ${log.join(" ")} ${JSON.stringify(plan.map((d) => [d.how, d.amount]))}`);
          if ((await w.ads.status(a.id, a.token)).refunds?.some((r) => !(r.usd > 0))) bad.amount.push(`${i} a refund of nothing: ${log.join(" ")}`);
        } catch (e) { bad.error.push(`${i} ${e.stack.split("\n").slice(0, 2).join(" ")}: ${log.join(" ")}`); }
      }
      for (const [what, l] of Object.entries(bad)) for (const x of l.slice(0, 4)) console.log(`  ${what}: ${x.slice(0, 460)}`);
      ok(Object.values(bad).every((l) => !l.length) && sends > rounds / 5 && asked > rounds / 10 && runs > rounds / 4, `${rounds} random orders with ${disputes === 1 ? "one dispute" : "two disputes"}: nothing overpaid, no debt missing from the list, no mail that says "sent" while money is owed or names another amount, one mail of an end, and all of it sent in the end (${runs} ran, ${sends} sends, ${asked} records${disputes === 2 ? `, ${blind} beside a second dispute not heard of yet` : ""}; ${Object.entries(bad).map(([k, l]) => `${k} ${l.length}`).join(", ")})`);
    }
    async function asks_(w, a) { return ((await w.get(a.id)).refunds || []).some((r) => r.state === "approval" && r.bankUnread); }
  }
  // An ad that waits to be read, or runs: its dispute prevented.
  {
    const w = rig(), a = await paid(w); await opened(w, a); const h = w.hand(a.pi, PART); await w.hook("charge.dispute.closed", dispute(w, a.pi, { status: "prevented", ...kind("resolution") }));
    ok((await w.get(a.id)).status === "refused" && (await owedCents(w)).join() === String(REST), "an ad that waits to be read, part of its payment returned by a prevented dispute: the rest is owed");
    await w.ads.refundReturned(a.id, { cents: PART, live: true }); await w.refunded(a.pi, PART); await w.ads.tick();
    ok((await owedCents(w)).join() === String(REST) && await res(w, a.id) === "sent" && w.refunds.at(-1).amount === REST, "and stays owed when that refund's own event arrives; approved, it is sent");
    await w.fail(h); ok((await owedCents(w)).reduce((n, x) => n + x, 0) === PART, "that refund fails later: it is owed again, beside the one already sent");
    const v = rig(), b = await paid(v); await opened(v, b); await v.hook("charge.dispute.closed", dispute(v, b.pi, { status: "prevented", amount: PRICE, ...kind("resolution") }));
    ok((await v.get(b.id)).reason === "dispute_lost" && (await owedCents(v)).join() === String(PRICE) && await res(v, b.id) === "bank_amount_unread", "nothing to be seen on one that waits to be read: it does not start, and its price waits for a person");
    const x = rig(), c = await paid(x); await x.ads.approve(c.id); await opened(x, c); await x.hook("charge.dispute.closed", dispute(x, c.pi, { status: "prevented", amount: PRICE, ...kind("resolution") }));
    ok((await x.get(c.id)).status === "ended" && await res(x, c.id) === "bank_amount_unread" && x.sends() === 0, "nor does a running one run on: it ends, and its unused days wait for a person");
    const y = rig(), d = await paid(y); await y.ads.approve(d.id); await opened(y, d); await y.hook("charge.dispute.closed", dispute(y, d.pi, { status: "prevented", amount: PRICE, ...kind("block") }));
    ok((await y.get(d.id)).status === "active" && !(await owedCents(y)).length, "CONTROL: one the card network stopped runs on");
    // The whole payment returned by that refund, which then fails.
    const z = rig(), e = await paid(z); await opened(z, e); const g = z.hand(e.pi, PRICE); await z.hook("charge.dispute.closed", dispute(z, e.pi, { status: "prevented", amount: PRICE, ...kind("resolution") }));
    const none = (await owedCents(z)).length; await z.fail(g); ok(none === 0 && (await owedCents(z)).join() === String(PRICE), "the whole payment returned: nothing owed; that refund fails: all of it is");
  }
  // An ad that had not finished: what the bank left of what we would owe is owed.
  {
    const w = rig(), a = await paid(w); await opened(w, a); await w.hook("charge.dispute.closed", dispute(w, a.pi)); await w.ads.tick();
    ok((await w.get(a.id)).reason === "dispute_lost" && (await owedCents(w)).join() === String(REST), "an ad that waits to be read, its dispute for part of the payment lost: it does not start, and the rest is owed");
    const v = rig(), b = await paid(v); await v.ads.approve(b.id); await opened(v, b); await v.ads.end(b.id); await v.hook("charge.dispute.closed", dispute(v, b.pi, { amount: 100 }));
    ok((await owedCents(v)).join() === String(PRICE - 100), "an ad we ended under a dispute for part of the payment, lost: its unused days less that part are owed");
    const u = rig(), c = await paid(u); await u.ads.approve(c.id); await opened(u, c); await u.hook("charge.dispute.closed", dispute(u, c.pi, { amount: PRICE })); await u.ads.tick();
    ok((await u.get(c.id)).reason === "dispute_lost" && !(await owedCents(u)).length, "a running ad whose whole payment the bank returned: ended, nothing owed");
    await u.hook("charge.dispute.closed", dispute(u, c.pi, { amount: PRICE, status: "won" })); await u.hook("charge.dispute.closed", dispute(u, c.pi, { amount: PRICE, status: "won" }));
    ok((await owedCents(u)).join() === String(PRICE), "and won after all: its unused days are owed, once");
  }
  // The amount cannot be read: still owed, and never sent by an approval.
  {
    const w = rig(), a = await declined(w); await opened(w, a); await w.hook("charge.dispute.closed", dispute(w, a.pi, { amount: null })); await w.ads.tick();
    ok((await owedCents(w)).join() === String(PRICE) && await res(w, a.id) === "bank_amount_unread" && w.sends() === 0 && /could not be read/.test(w.notes.at(-1).text), "an amount that could not be read is not taken as nothing owed: it stays listed, for a person to finish");
    w.hand(a.pi, REST); await w.refunded(a.pi, REST); const still = (await owedCents(w)).join() === String(PART) && await res(w, a.id) === "bank_amount_unread", said = await w.ads.refundReturned(a.id, { cents: PRICE, live: true });
    ok(still && said.owedUsd === 0 && !(await owedCents(w)).length, "a refund in the dashboard does not say what the bank returned: a person records the total, and then nothing is owed");
  }
  // An approved send with no known answer, then a dispute for part: the rest is another request, under a key of its own.
  {
    const w = rig(), a = await declined(w); w.faults.push("never"); const first = await res(w, a.id); await opened(w, a); await w.hook("charge.dispute.closed", dispute(w, a.pi));
    const soon = await res(w, a.id); w.t += 2 * HOUR; const later = await res(w, a.id), keys = w.calls.filter((c) => c[0] === "refund");
    ok(first === "unconfirmed" && soon === "unconfirmed" && later === "sent" && keys.length === 2 && keys[0][2].idempotencyKey !== keys[1][2].idempotencyKey && keys[1][1].amount === REST, "the rest goes under a new key, once the first try has had an hour to show");
  }
  // The amount changes while an approval is under way.
  {
    const w = rig(), a = await declined(w), read = w.stripe.paymentIntents.retrieve; let once = true;
    w.stripe.paymentIntents.retrieve = async (...x) => { const p = await read(...x); if (once) { once = false; await w.doc.update((b) => { b.ads[a.id].refunds[0].cents = b.ads[a.id].books[a.pi].due = 700; return b; }, { fallback: { ads: {} } }); } return p; };
    ok(await res(w, a.id) === "changed" && w.sends() === 0 && await res(w, a.id) === "sent" && w.refunds[0].amount === 700, "an approval sends only the amount it read; asked again, it sends the new one");
  }
  // A refund on its way when the dispute opens, then failed.
  {
    const w = rig(), a = await declined(w); w.refundStatus = "pending"; await res(w, a.id); await opened(w, a); await w.hook("charge.dispute.closed", dispute(w, a.pi)); await w.fail(w.refunds[0]);
    ok((await owedCents(w)).join() === String(REST), "a refund that was on its way, a dispute lost for part, and then the refund fails: only the rest is owed");
    w.refundStatus = "succeeded"; ok(await res(w, a.id) === "sent" && w.refunds.at(-1).amount === REST, "and an approval sends the rest");
  }
}
// ---- The owner's click: a code from the mail, pasted into a public run ----
{
  const K = await import("../src/seller-ad-refund-click.js"), { refundClick, maskLines, SAYS } = await import("./seller-ad-refund.js"), { parseActorConfig, actorAllows } = await import("../src/operator-actors.js"), { createHash } = await import("node:crypto");
  const sha = (t) => createHash("sha256").update(t).digest("hex"), CHECK = "check-token", SEND = "send-token";
  const TOKENS = JSON.stringify({ "ad-refund-check": { sha256: sha(CHECK), paths: [`POST ${K.REFUND_CHECK_PATH}`] }, "ad-refund-send": { sha256: sha(SEND), paths: [`POST ${K.REFUND_SEND_PATH}`] } });
  const actors = parseActorConfig(TOKENS).actors, authed = (req) => { const t = req.headers["x-operator-token"]; return Boolean(t) && [...actors.values()].some((a) => a.digest.equals(Buffer.from(sha(t), "hex")) && actorAllows(a, { method: req.method, path: req.path })); };
  const cardPaid = async (w, n = 1) => { const a = await w.open(n); w.pay(a.sid, { card: true }); await w.event("completed", a.sid); return a; };
  const world = async (n = 1) => {
    const w = rig({ OPERATOR_ACTOR_TOKENS: TOKENS }); w.list = [];
    for (let i = 1; i <= n; i++) { const a = await cardPaid(w, i); await w.ads.decline(a.id, { why: "words" }); w.list.push(a); w.t += MIN; }
    await w.ads.tick();
    w.codes = () => [...(w.notes.filter((x) => x.kind === "owed").at(-1)?.text || "").matchAll(/^Code: (.+)$/gm)].map((x) => x[1]);
    w.told = () => w.notes.filter((x) => x.kind === "refund_code");
    const app = express(); mountSellerAds(app, { ads: w.ads, baseUrl: "https://agent402.test", clientIp: () => "192.0.2.1", htmlCache: "no-store", operatorAuthed: authed, operatorNotFound: (_q, r) => r.status(404).json({ error: "not found" }), ownTraffic: () => false });
    const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    w.close = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); });
    w.asked = [];
    w.job = async (mode, raw, token = mode === "check" ? CHECK : SEND) => { const r = await refundClick({ mode, token, raw, fetchImpl: async (u, o) => { const res = await fetch(`http://127.0.0.1:${srv.address().port}${new URL(u).pathname}`, o); const t = await res.text(); w.asked.push([u, o.body, t]); return new Response(t, { status: res.status }); } }); w.printed = `${w.printed || ""}${r.says}\n`; return r; };
    return w;
  };
  { // The store may give the fields back in another order (a jsonb column does): the same terms are the same terms.
    const said = K.saidOf({ id: "ad_0123456789ab" }, { key: "e1", pi: "pi_1", cents: PRICE, why: "words" }), turned = Object.fromEntries(Object.entries(said).reverse());
    ok(K.sameSaid(said, turned) && K.sameSaid(turned, said), "the same terms in another order are the same");
    ok(Object.keys(said).every((k) => !K.sameSaid(said, { ...turned, [k]: "other" }) && !K.sameSaid(Object.fromEntries(Object.entries(said).filter(([x]) => x !== k)), said)) && !K.sameSaid(null, said) && !K.sameSaid(said, undefined), "a difference in any one of them, or a missing one, is not");
  }
  // The whole path, from the mail to the refund.
  {
    const w = await world(2), [one, two] = w.codes(), mail = w.notes.find((x) => x.kind === "owed");
    ok(w.codes().length === 2 && one !== two && w.codes().every((c) => /^[2-9A-HJKMNP-Z]{12}$/.test(c)) && mail.text.includes(`${K.refundClickUrl()} , tap Run workflow, paste its code`) && !mail.subject.includes(one) && !/operator token/.test(mail.text), "the daily mail gives each refund a code of its own, and the link to the workflow");
    const typed = ` ${one.slice(0, 4).toLowerCase()} ${one.slice(4, 8)}-${one.slice(8)} `, c = await w.job("check", typed);
    ok(c.code === 0 && c.says === SAYS.match && w.sends() === 0 && w.told().length === 0, "the first job says that it matches, however a phone typed it, and sends nothing");
    ok((await w.job("send", one)).says === SAYS.sent && w.sends() === 1 && w.refunds[0].payment_intent === w.list[0].pi && w.refunds[0].amount === PRICE && (await w.ads.report()).refundsOwed.length === 1, "the second sends that one refund, and the other stays owed");
    const again = await w.job("send", one); ok(again.code === 1 && again.says === SAYS.no_match && w.sends() === 1 && w.told().length === 1 && /This refund was already sent, so nothing is owed/.test(w.told()[0].text), "used again, it sends nothing, and we are told by mail that it was sent");
    await w.job("check", one); ok(w.told().length === 1, "the same word is not mailed twice in an hour");
    const all = w.printed + JSON.stringify(w.asked.map(([u, , t]) => [u, t]));
    ok(![one, two, ...w.list.map((a) => a.id), ...w.list.map((a) => a.pi), "seller1", "Seller 1", "10.00", String(PRICE)].some((x) => all.includes(x)) && w.asked.every(([, b]) => Object.keys(JSON.parse(b)).join() === "code"), "no code, ad, payment, seller or amount is printed, answered or in an address");
    ok(!JSON.stringify(await w.ads.report()).includes(two), "nor is a code on the operator's list");
    await w.close();
  }
  // Each token opens its own route alone.
  {
    const w = await world(), [code] = w.codes();
    ok((await w.job("send", code, CHECK)).says === SAYS.refused && (await w.job("check", code, SEND)).says === SAYS.refused && (await w.job("send", code, "wrong")).says === SAYS.refused && w.sends() === 0, "the check's token cannot send, the other cannot check, and a wrong one does neither");
    ok((await w.job("check", code, "")).says === SAYS.no_token.check && (await w.job("send", code, "")).says === SAYS.no_token.send && w.sends() === 0, "a missing token: the job stops, and names what is missing");
    ok((await w.job("check", "ABCDEFGHJKMN")).says === SAYS.no_match && (await w.job("send", "ABCDEFGHJKMN")).says === SAYS.no_match && w.told().length === 0 && w.sends() === 0, "a code nobody was given: no match, and no mail");
    for (const bad of ["", null, "ad_0123456789ab", code.slice(1), `${code}2`, code.replace(/./, "0"), "x".repeat(500)]) if ((await w.job("send", bad)).says !== SAYS.bad_code) ok(false, `not a code: ${JSON.stringify(bad)}`);
    ok(w.sends() === 0, "what is not a code is never asked about");
    const many = []; for (let i = 0; i < 8; i++) many.push((await w.job("check", code)).says); ok(many.at(-1) === SAYS.busy && (await w.job("send", code)).says === SAYS.sent, "the check is limited to a few a minute, and that does not hold up a send");
    await w.close();
  }
  // Two refunds with one code: neither is sent.
  {
    const w = await world(2), [code] = w.codes(); await w.doc.update((b) => { b.ads[w.list[1].id].refunds[0].code.v = code; return b; }, { fallback: { ads: {} } });
    ok((await w.job("send", code)).says === SAYS.no_match && w.sends() === 0, "a code that names two refunds names none"); await w.close();
  }
  // Two refunds owed on one ad: a code sends its own.
  {
    const w = await world(), a = w.list[0]; w.sessions.set("cs_x2", { ...structuredClone(w.sessions.get(a.sid)), id: "cs_x2", payment_intent: "pi_x2" }); w.charges.set("pi_x2", { ...structuredClone(w.charges.get(a.pi)), amount_refunded: 0 }); await w.event("completed", "cs_x2"); w.t += DAY; await w.ads.tick();
    const [, second] = w.codes(); ok(w.codes().length === 2 && (await w.job("send", second)).says === SAYS.sent && w.sends() === 1 && w.refunds[0].payment_intent === "pi_x2" && (await w.ads.report()).refundsOwed.length === 1, "one code, one refund: the other on the same ad stays owed"); await w.close();
  }
  // What a code covers changed after its mail.
  {
    const dispute = (pi, status, amount) => ({ id: "dp_c", object: "dispute", payment_intent: pi, charge: "ch_c", amount, currency: "usd", status, balance_transactions: [{ amount: -amount }] });
    const w = await world(), [code] = w.codes(), pi = w.list[0].pi;
    await w.hook("charge.dispute.created", dispute(pi, "needs_response", 400));
    ok((await w.job("check", code)).says === SAYS.no_match && /disputed now/.test(w.told()[0].text) && !/^Code:/m.test(w.told()[0].text), "disputed: the code stands no more, and the mail says why");
    await w.hook("charge.dispute.closed", dispute(pi, "lost", 400));
    ok((await w.job("send", code)).says === SAYS.no_match && w.sends() === 0 && w.told()[1].text.includes("The amount was 10.00 USD. It is 6.00 USD now."), "another amount is owed: nothing is sent, and the mail says both amounts");
    const next = /^Code: (.+)$/m.exec(w.told()[1].text)[1]; w.t += DAY; await w.ads.tick();
    ok(next !== code && w.codes().join() === next && (await w.job("send", next)).says === SAYS.sent && w.refunds[0].amount === 600, "the new code is in that mail and in the next daily one, and sends the new amount"); await w.close();
  }
  {
    const w = await world(), [code] = w.codes(); w.hand(w.list[0].pi); // told by no event yet
    ok((await w.job("check", code)).says === SAYS.no_match && /refunded in the card processor's dashboard/.test(w.told()[0].text) && w.sends() === 0, "refunded in the dashboard meanwhile: the check reads the payment, and the code stands no more"); await w.close();
  }
  // The amount changes between the check inside the send and the send itself.
  {
    const w = await world(), [code] = w.codes(), id = w.list[0].id, read = w.stripe.paymentIntents.retrieve; let once = true;
    w.stripe.paymentIntents.retrieve = async (...a) => { const r = await read(...a); if (once) { once = false; await w.doc.update((b) => { b.ads[id].refunds[0].cents = 700; return b; }, { fallback: { ads: {} } }); } return r; };
    ok((await w.job("send", code)).says === SAYS.not_sent && w.sends() === 0 && w.told()[0].text.includes("It is 7.00 USD now."), "changed at the last moment: the server sends nothing"); await w.close();
  }
  // The amount is the same, and something else its mail said is not.
  {
    const w = await world(), [code] = w.codes(), id = w.list[0].id, read = w.stripe.paymentIntents.retrieve; let n = 0;
    w.stripe.paymentIntents.retrieve = async (...a) => { const r = await read(...a); if (++n === 1) await w.doc.update((b) => { b.ads[id].refunds[0].why = "ended"; return b; }, { fallback: { ads: {} } }); return r; };
    ok((await w.job("send", code)).says === SAYS.not_sent && n > 0 && w.sends() === 0, "nor when the reason changed and the amount did not"); await w.close();
  }
  // The processor's answers.
  {
    const w = await world(), [code] = w.codes(); w.faults.push("lost");
    ok((await w.job("send", code)).says === SAYS.unconfirmed && /not known yet whether the refund was made/.test(w.told()[0].text), "no answer: it is said to be not known, and safe to repeat");
    ok((await w.job("send", code)).code === 1 && w.refunds.length === 1 && !("refundsOwed" in (await w.ads.report())), "run again, the refund it had made is found, and none is added"); await w.close();
    const v = await world(), [c2] = v.codes(); v.faults.push("never"); await v.job("send", c2); ok((await v.job("send", c2)).says === SAYS.sent && v.refunds.length === 1 && new Set(v.calls.filter((x) => x[0] === "refund").map((x) => x[2].idempotencyKey)).size === 1, "one never made: run again with the same code, under the same key"); await v.close();
    const u = await world(), [c3] = u.codes(); u.refundFails = 1; ok((await u.job("send", c3)).says === SAYS.not_sent && /The card processor refused it\. \(insufficient balance\)/.test(u.told()[0].text) && (await u.job("send", c3)).says === SAYS.sent, "refused: the mail says why, and the code can be used again"); await u.close();
    const p = await world(), [c4] = p.codes(); p.refundStatus = "pending"; const r = await p.job("send", c4), twice = await p.job("send", c4);
    ok(r.says === SAYS.pending && twice.says === SAYS.no_match && p.sends() === 1, "accepted and not finished: said so, and never sent twice");
    await p.fail(p.refunds[0]); p.t += DAY; await p.ads.tick(); ok(p.codes().length === 1 && p.codes()[0] !== c4 && (await p.job("check", c4)).says === SAYS.no_match, "it fails later: owed again under a new code, and the old one stays dead"); await p.close();
  }
  // Two runs at once.
  { const w = await world(), [code] = w.codes(); const r = await Promise.all([1, 2, 3].map(() => w.job("send", code))); ok(w.refunds.length === 1 && r.filter((x) => x.says === SAYS.sent).length >= 1, "three sends at once: one refund"); await w.close(); }
  // Not set up: said in the mail, on the operator's list, and by the job.
  {
    const w = rig(), a = await cardPaid(w); await w.ads.decline(a.id, { why: "words" }); await w.ads.tick(); const m = w.notes.at(-1).text, rep = (await w.ads.report()).refundClick;
    ok(/Approving from your phone is not set up yet\. Missing: the ad-refund-check token/.test(m) && /refund-approve/.test(m) && !/^Code:/m.test(m) && rep.ready === false && rep.missing.length === 2, "without the tokens the mail and the operator's list say that it is not ready, and what is missing");
    const only = (paths) => K.refundClickReady({ OPERATOR_ACTOR_TOKENS: JSON.stringify(Object.fromEntries(paths.map((p, i) => [`a${i}`, { sha256: sha(`t${i}`), paths: p }]))) });
    ok(K.refundClickReady({ OPERATOR_ACTOR_TOKENS: TOKENS }).ready && !only([[`POST ${K.REFUND_CHECK_PATH}`]]).ready && !only([[`POST ${K.REFUND_CHECK_PATH}`, `POST ${K.REFUND_SEND_PATH}`]]).ready && !K.refundClickReady({ OPERATOR_ACTOR_TOKENS: "{" }).ready, "ready needs both, and a check token that cannot send");
    ok(/sellerAdsForSale\(\) && !refundClickReady\(\)\.ready\) console\.warn\(`\[seller-ads\] refund approval from the mail's code is NOT READY/.test((await import("./lib/server-source.js")).serverSource()), "and a server that sells ads without it says so at boot");
  }
  // The workflow: a public run that prints the code nowhere.
  {
    const wf = readFileSync(new URL("../.github/workflows/seller-ad-refund.yml", import.meta.url), "utf8"), live = wf.replace(/^\s*#.*$/gm, ""), [check, send] = live.split(/^ {2}send:$/m), src = readFileSync(new URL("./seller-ad-refund.js", import.meta.url), "utf8");
    ok(/^on:\n {2}workflow_dispatch:\n/m.test(live) && !/schedule:|pull_request|push:|workflow_call/.test(live) && !/inputs\.|github\.event/.test(live) && /^run-name: Seller ad refund$/m.test(live), "dispatch only, and neither its name, its environment nor its commands hold the code");
    ok(!/environment:/.test(check) && /OPERATOR_TOKEN_AD_REFUND_CHECK/.test(check) && !/REFUND_SEND/.test(check) && /environment: refund-approval/.test(send) && /needs: check/.test(send) && /OPERATOR_TOKEN_AD_REFUND_SEND/.test(send) && !/AGENT402_OPERATOR_TOKEN/.test(live) && live.split("github.ref == 'refs/heads/main'").length === 3, "the job before the approval holds no token that can send, and there is no fallback to the shared one");
    ok(maskLines("abcd efgh-jkmn").join("\n") === "::add-mask::abcd efgh-jkmn\n::add-mask::ABCDEFGHJKMN" && maskLines("").length === 0 && !maskLines("ABCD\n::error::x").some((l) => l.includes("\n")) && src.indexOf("maskLines(raw)) console.log") < src.indexOf("refundClick({ mode: process.argv[2]") && src.indexOf("maskLines(raw)) console.log") > 0, "the code is masked, as typed and as read, before anything else is printed");
    const { spawnSync } = await import("node:child_process"), { writeFileSync } = await import("node:fs"), ev = join(TMP, "event.json"); writeFileSync(ev, JSON.stringify({ inputs: { code: "ABCDEFGHJKMN" } }));
    const out = spawnSync(process.execPath, [fileURLToPath(new URL("./seller-ad-refund.js", import.meta.url)), "check"], { env: { PATH: process.env.PATH, GITHUB_EVENT_PATH: ev }, encoding: "utf8" });
    ok(out.status === 1 && out.stdout === `::add-mask::ABCDEFGHJKMN\n::error::${SAYS.no_token.check}\n` && out.stderr === "", "run as the workflow runs it, with no token: it fails closed and says what is missing");
  }
}
// ---- What the texts say ----
{
  S.noteSellerAdRecords(false, false);
  const env = { ...process.env }, OFF = { ...env, SELLER_ADS_USDC: "" }, page = (e) => C.sellerAdsOrderPage("https://agent402.test", { adShell, jsSrc: (f) => `/js/${f}`, countries: S.SELLER_AD_COUNTRIES, max: 5, env: e });
  const terms = C.sellerAdTerms("https://agent402.test", env), priv = C.sellerAdsPrivacyItem(env), h2 = (x) => `<h2>${x}</h2>`, sell = C.sellerAdsSellSection(h2, env), html = page(env);
  ok([terms, priv, sell, html].every((x) => /USDC/.test(x)) && [C.sellerAdTerms("https://agent402.test", OFF), C.sellerAdsPrivacyItem(OFF), C.sellerAdsSellSection(h2, OFF), page(OFF)].every((x) => x.length > 100 && !/USDC/.test(x)), "on, the terms, /privacy, /sell and the order page name USDC; off, none does");
  ok([html, terms].every((x) => x.includes(C.SELLER_AD_USDC_WHERE)) && C.SELLER_AD_USDC_WHERE === "The checkout can take USDC beside the card when you open it from the country your business is in. It takes a card only in New York, in Afghanistan, Algeria, Bangladesh, China, Egypt, Indonesia, Iraq, Kuwait, Morocco, Nepal, Qatar, Tunisia, or Türkiye, or if we cannot tell which country or US state you open it from.", "the order page and the terms say where it is offered, New York and an unknown place included");
  ok(html.includes(C.SELLER_AD_USDC_REFUND_LINE) && terms.includes("a payment made in USDC is refunded in USDC to the wallet that paid, and the same times apply to sending it. No such refund is sent automatically: a person here approves each one first") && terms.includes("an ad paid in USDC never starts before that"), "they say who approves a refund, how it is sent, and that a person reads the ad first");
  ok(/We do not keep that address with your ad\./.test(priv) && /to decide whether to offer USDC/.test(priv), "/privacy says what decides the offer and that the paying wallet's address is not kept");
  {
    // Every place that says how an ad is paid follows the switch: the empty place's card, the order page and the guide.
    const { houseCard } = await import("../src/search-page.js"), { serverSource } = await import("./lib/server-source.js"), G = await import("../src/ad-guide.js");
    const box = (e) => houseCard({ price: "$10", days: 7, href: "/sell/ads", pay: C.sellerAdPayPhrase(e) });
    ok(/paid by card, or in USDC where the checkout offers it</.test(box(env)) && /paid by card</.test(box(OFF)) && /href: SELLER_ADS_PATH, pay: sellerAdPayPhrase\(\), audience: adAudience.current\(\) \}/.test(serverSource()), "the box that sells an empty place names USDC with the switch on, and the card alone with it off");
    const own = (e) => C.sellerAdManagePage("https://agent402.test", { adShell, jsSrc: (f) => `/js/${f}`, env: e });
    ok(/the payment page opens/.test(own(env)) && !/the card page opens/.test(own(env)) && /the card page opens/.test(own(OFF)), "the private page calls it the card page only while it takes nothing but a card");
    const was = process.env.SELLER_ADS_USDC, guide = () => G.AD_GUIDE.md("https://agent402.test");
    const on = guide(); process.env.SELLER_ADS_USDC = ""; const off = guide(); process.env.SELLER_ADS_USDC = was;
    ok(/paid once, by card, or in USDC/.test(on) && !/card page/.test(on) && /paid once by card\./.test(off) && /on the card page/.test(off) && !/in USDC/.test(off), "and so does the guide");
  }
  const script = readFileSync(new URL("../assets/js/seller-ads.js", import.meta.url), "utf8");
  ok(script.includes('it does not start and we owe you your whole payment. A person here approves the refund, and we send it back " + (j.paidWith === "usdc" ? "in USDC to the wallet that paid" : "to your card") + " within 2 business days of that moment. " + EXCEPT') && /still being confirmed\. Do not pay again\./.test(script) && /did not go through\. You can pay again\./.test(script), "the private page's script says the same of a waiting, a confirming and a failed payment");
  const w = rig(), a = await w.paid(1); w.t += DAY; await w.ads.tick(); await w.ads.decline(a.id, { why: "other" }); await w.ads.tick();
  const said = [terms, priv, sell, html, C.SELLER_AD_USDC_WHERE, C.SELLER_AD_USDC_REFUND_LINE, script, ...w.creates().map((p) => p.custom_text.submit.message), ...w.mails.map((m) => m.subject + m.text), ...w.notes.map((m) => m.subject + m.text)];
  ok(said.length > 10 && said.every((x) => !/[\u2013\u2014]/.test(x)), "no text of these carries an em or en dash");
  ok(w.mails[0].text.includes("it does not run and your whole payment is owed back to you. The same holds if we decline it. A person here approves the refund, and we send it back in USDC to the wallet that paid within 2 business days of declining the ad, or of that deadline.") && !/refunded to your card/.test(w.mails[0].text), "the receipt promises no automatic refund and no card");
  const p = rig(), b = await p.paid(1, { token: "usdp" }); await p.ads.tick(); await p.ads.decline(b.id, { why: "other" });
  ok(/the token was USDP/.test(p.notes[0].text) && /in the stablecoin that paid/.test(p.mails.at(-1).text), "paid in another dollar stablecoin the payment page took: we are told which, and the refund names it as what paid");
  S.noteSellerAdRecords(true, true);
  ok(/Paying in USDC/.test(C.sellerAdTerms("https://agent402.test", OFF)) && /offer USDC/.test(C.sellerAdsPrivacyItem(OFF)) && !/USDC/.test(page(OFF)), "switched off while a USDC order is on record: the terms and /privacy keep their part, and nothing offers it");
  S.noteSellerAdRecords(false, false);
}
rmSync(TMP, { recursive: true, force: true });
console.log(`\ntest-seller-ads-usdc: ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

// Personal-use credits for US buyers (CREDITS_PERSONAL_US, off by default),
// and everywhere outside sanctioned regions (CREDITS_PERSONAL_ALL, off by
// default, taxed by Stripe Tax at checkout):
// who is offered it, what the buyer reads before paying, a purchase billed
// outside the US refunded with the reason, the use kept on the key, and the
// Gemini models such a balance reaches only through Google Cloud. Each rule has
// a control: the same step on a business key, or with the switch off.
// Offline: file backend, stubbed Stripe, email and model upstream.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { costsOrStandIn } from "./lib/stand-in-costs.js";
import { isHost } from "./lib/url-host.js";
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests other rules
import express from "express";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTags } from "./lib/html-text.js";
import { createHash } from "node:crypto";

const TMP = mkdtempSync(join(tmpdir(), "credits-personal-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
Object.assign(process.env, { OPENROUTER_API_KEY: "test-key", TYPESAFE_API_KEY: "test-key", RESEND_API_KEY: "test-mail", EMAIL_FROM: "a@x.com", EMAIL_STATUS_FILE: join(TMP, "mail.json"), SALES_LEDGER_DB: join(TMP, "sales.db"), CREDITS_SALES: "on" });
delete process.env.CREDITS_PERSONAL_US; delete process.env.CREDITS_PERSONAL_ALL; delete process.env.ZEPTOMAIL_TOKEN;

costsOrStandIn("test-credits-personal");
const { createCredits, CREDIT_PACKS, buyerUseOf } = await import("../src/credits.js");
const { personalUseOffered, PERSONAL_USE_NOTE, PERSONAL_ALL_NOTE, BUSINESS_USE } = await import("../src/credits-sales.js");
const { REPORT_TAX_CODE } = await import("../src/checkout-tax.js");
const { creditsPage } = await import("../src/credits-page.js");
const { termsPage } = await import("../src/terms.js");
const { privacyPage } = await import("../src/privacy.js");
const { LLM_GATEWAY_TOOLS } = await import("../src/tools/llm-gateway-kit.js");
const { judge } = await import("../src/tools/judge-kit.js");
const { heldToGoogleCloud, runGoogleCloudOnly } = await import("../src/google-cloud-only.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const same = (a, b, m) => { let e = null; try { assert.deepEqual(a, b); } catch { e = JSON.stringify(a); } ok(e === null, e === null ? m : `${m} (got ${String(e).slice(0, 300)})`); };
const personal = (on) => { if (on) process.env.CREDITS_PERSONAL_US = "on"; else delete process.env.CREDITS_PERSONAL_US; };
const B = "https://agent402.tools", PACK = "credits-5", CENTS = CREDIT_PACKS[PACK].cents;

// ---- the model upstream and the mail provider, recorded -----------------------
const sent = [], mails = [];
let upstreamStatus = 200;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (isHost(u, "127.0.0.1")) return realFetch(url, init);
  if (isHost(u, "api.resend.com")) { mails.push(JSON.parse(init.body)); return Response.json({ id: "m" }); }
  const body = JSON.parse(init.body);
  sent.push({ url: u, body });
  if (upstreamStatus !== 200) return Response.json({ error: { code: upstreamStatus, message: "No allowed providers are available for the selected model." } }, { status: upstreamStatus });
  if (body.stream) return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  return Response.json({ id: "g", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1 } });
};

// ---- Stripe, stubbed -----------------------------------------------------------
const creates = [], refunds = [], sessions = {}, cards = {}, chargeAddr = {};
const paid = (id, { country = "US", use = "business", meta = {}, email = `${id}@x.com`, card = "US", address = null, extra = {} } = {}) => {
  cards[`pi_${id}`] = card;
  sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, ...extra, customer_details: { email, address: address || { country, state: "NY", postal_code: "10001" } }, custom_fields: use ? [{ key: "use", dropdown: { value: use } }, { key: "terms", dropdown: { value: "agreed" } }] : [], metadata: { credits_pack: PACK, terms: "t", ...meta } };
  return id;
};
const stripe = {
  checkout: { sessions: { create: async (a) => { creates.push(a); return { id: "cs_new", url: "https://checkout.stripe.com/c/x" }; }, retrieve: async (id) => sessions[id] } },
  paymentIntents: { retrieve: async (pi) => {
    if (cards[pi] === "down") throw new Error("read down");
    // A stablecoin payment: no card, the paying wallet in its place.
    if (cards[pi] === "crypto") return { id: pi, latest_charge: { amount: CENTS, amount_refunded: 0, payment_method_details: { type: "crypto", crypto: { buyer_address: `0x${createHash("sha256").update(pi).digest("hex").slice(0, 40)}`, network: "base", token_currency: "usdc" } } } };
    return { id: pi, latest_charge: { amount: CENTS, amount_refunded: 0, ...(chargeAddr[pi] ? { billing_details: { address: chargeAddr[pi] } } : {}), payment_method_details: { card: { fingerprint: `fp_${pi}`, country: cards[pi] } } } };
  } },
  refunds: { create: async (a) => { refunds.push(a); return { id: "re_1", status: "succeeded" }; } },
};
const loads = [];
const sanctionsEvents = [];
const debits = [];
const cr = createCredits({ stripe, baseUrl: B, storeDir: join(TMP, "credits"), log: () => {}, onLoad: (l) => loads.push(l), onDebit: (d) => debits.push(d), recordSanctions: async (ev) => { sanctionsEvents.push(ev); return { id: sanctionsEvents.length }; } });
// A stablecoin refund is sent only once the paying wallet is screened
// (src/credits.js walletRefundScreen), so the sanctions list fixture is held
// for the refunds this suite sends (no address in it is one of their wallets).
{
  Object.assign(process.env, { SANCTIONS_SCREEN_FILE: join(TMP, "screen.json"), SANCTIONS_PAYOUT_FILE: join(TMP, "payout.json") });
  const { readFileSync } = await import("node:fs");
  const S = await import("../src/sanctions-screen.js");
  const K = await import("../src/tools/sanctions-kit.js");
  const { waitUntil } = await import("./lib/wait-until.js");
  const sdn = readFileSync(new URL("./fixtures/ofac-sdn-sample.xml", import.meta.url), "utf8");
  const loaded = await S.refreshSanctionsScreen({ fetchImpl: async () => new Response(sdn, { status: 200, headers: { "content-type": "application/xml" } }), log: () => {} });
  if (!loaded.ok || !(await waitUntil(() => K.sanctionsStatus().payoutScreen.loaded))) throw new Error("the sanctions list fixture did not load");
}
// A refused purchase paid in stablecoins is not refunded by the server
// itself (src/credits.js chargeIsStablecoin): it is owed, awaiting the
// operator's approval, and the approval sends it. `heldThenApproved` reads
// both halves: nothing sent and listed as awaiting approval, then sent.
const heldThenApproved = async (id) => {
  const pi = `pi_${id}`;
  const held = !refunds.some((r) => r.payment_intent === pi) && (await cr.refusalsAwaitingApproval()).includes(id);
  const ap = await cr.approveRefusalRefund(id);
  return held && ap.status === "refunded" && refunds.filter((r) => r.payment_intent === pi).length === 1 && !(await cr.refusalsToRefund()).includes(id);
};
const checkout = async (country) => { await cr.createCheckout(PACK, { email: "a@x.com", country }); return creates.pop(); };
const usesOf = (c) => c.custom_fields.find((f) => f.key === "use").dropdown.options.map((o) => o.label);

// ---- who is offered personal use ------------------------------------------------
const off = await checkout("US");
same(usesOf(off), ["Business or builder use"], "switch off: a US buyer is offered business or builder use only");
ok(!/18 or older|personal/i.test(JSON.stringify(off)) && off.custom_text.submit.message.includes(`Credits are ${BUSINESS_USE}, are spent`), "...and the checkout names no personal use");
personal(true);
for (const c of [null, "CA", "PR", "DE"]) same(await checkout(c), off, `switch on, buyer ${c || "with no proven country"}: the checkout is the one made with the switch off`);
const on = await checkout("US");
same(usesOf(on), ["Business or builder use", "Personal use (US only)"], "switch on, buyer in the US: both uses are offered");
const said = on.custom_text.submit.message;
ok(/18 or older/.test(said) && said.includes("AI answers can be wrong. Check important ones.") && /18 or older and in the US\./.test(said) && /issued elsewhere, is refunded in full/.test(said) && /By paying you agree to the Terms of Service/.test(said), "before paying the buyer reads the age, AI and US-billing sentences beside the terms agreement");
ok(said.length <= 1200 && on.line_items[0].price_data.product_data.description.length <= 1500, `the checkout text fits Stripe's 1,200 characters (${said.length})`);
process.env.CREDITS_SALES = "off";
ok(!personalUseOffered("US"), "personal use is never offered while credits are not on sale");
process.env.CREDITS_SALES = "on";

// ---- the billing country at payment ----------------------------------------------
const P = await cr.claim(paid("cs_us", { use: "personal" }));
ok(P.status === "minted" && cr.balance(P.key).use === "personal", "a personal purchase billed in the US issues a personal key");
const D = await cr.claim(paid("cs_de", { use: "business", country: "DE" }));
ok(D.status === "minted" && cr.balance(D.key).use === undefined, "control: a business purchase billed in Germany issues a business key");
const O = await cr.claim(paid("cs_old", { use: null, country: "FR" }));
ok(O.status === "minted" && buyerUseOf({}) === "business" && buyerUseOf({ consent: { use: null } }) === "business", "control: a purchase with no answer, and an old key, count as business");
mails.length = 0;
const before = loads.length;
const C = await cr.claim(paid("cs_ca", { use: "personal", country: "CA", email: "typed@victim.example", meta: { credits_account: "Owner@x.com" } }));
ok(C.status === "not_completed" && C.reason === "personal_us_only" && C.refunded === true && /billed in the US/.test(C.error) && !C.key && loads.length === before, "a personal purchase billed outside the US issues nothing and says why");
same(refunds.map((r) => [r.payment_intent, r.amount]), [["pi_cs_ca", undefined]], "...and is refunded in full, once");
ok(mails.length === 1 && /card issued in the US/.test(JSON.stringify(mails[0])) && /refunded in full/.test(JSON.stringify(mails[0])), "...and the reason is emailed");
ok([].concat(mails[0].to).join() === "owner@x.com", `...to the signed-in account, never the address typed at checkout (${mails[0].to})`);
{
  const was = mails.length;
  await cr.claim(paid("cs_ca_none", { use: "personal", country: "CA", email: "typed@victim.example" }));
  ok(mails.length === was, "a checkout made from no account sends no mail");
  refunds.length = 1;
}
const C2 = await cr.claim("cs_ca");
ok(C2.reason === "personal_us_only" && refunds.length === 1 && mails.length === 1, "a second claim answers the same and refunds nothing more");
// The checkout collects the least location, so a session may carry none.
const N = await cr.claim(paid("cs_none", { use: "personal", address: {}, meta: { credits_where: "CA" } }));
ok(N.reason === "personal_us_only" && refunds.length === 2, "a personal purchase with no billing country, started outside the US, is refunded");
{
  const NU = await cr.claim(paid("cs_none_us", { use: "personal", address: {}, meta: { credits_where: "US" } }));
  ok(NU.status === "minted" && cr.balance(NU.key).use === "personal" && refunds.length === 2, `a personal purchase with no billing country, started from the US with a US card, issues its key: a missing address refuses nobody (${NU.status} ${NU.reason || ""})`);
  // The payment's own location stands in for a session that collected none.
  chargeAddr["pi_cs_none_ca"] = { country: "CA", postal_code: "V1X 1X1" };
  const NC = await cr.claim(paid("cs_none_ca", { use: "personal", address: {}, meta: { credits_where: "US" } }));
  ok(NC.reason === "personal_us_only" && refunds.length === 3, "...but one whose payment carries a billing country elsewhere is refunded");
  refunds.length = 2;
  chargeAddr["pi_cs_none_nc"] = { country: "US", postal_code: "27601", line1: "never kept", city: "never kept" };
  const NN = await cr.claim(paid("cs_none_nc", { address: {} }));
  const nb = (await cr.billingByKeyId([NN.keyId])).values().next().value;
  same(nb, { country: "US", state: "NC", postal: "27601" }, "a sale's billing location comes from the payment when the session has none, its state from the ZIP code, and nothing else is kept");
  same(loads[loads.length - 1].billing, { country: "US", state: "NC", postal: "27601" }, "...and is the location booked with the sale");
  // A session that collected only the country (no ZIP): the card's ZIP places the sale.
  chargeAddr["pi_cs_country_nc"] = { country: "US", postal_code: "28202" };
  const CN = await cr.claim(paid("cs_country_nc", { address: { country: "US" } }));
  same((await cr.billingByKeyId([CN.keyId])).values().next().value, { country: "US", state: "NC", postal: "28202" }, "a session with only the billing country takes the card's ZIP code, so the sale is sourced to its state");
  chargeAddr["pi_cs_country_x"] = { country: "CA", postal_code: "V1X 1X1" };
  const CX = await cr.claim(paid("cs_country_x", { address: { country: "US" } }));
  same((await cr.billingByKeyId([CX.keyId])).values().next().value, { country: "US", state: null, postal: null }, "control: a card ZIP from another country is not mixed into the session's country");
}

const F = await cr.claim(paid("cs_fcard", { use: "personal", card: "GB" }));
ok(F.reason === "personal_us_only" && F.refunded && refunds.length === 3 && !F.key, "a US billing address with a card issued elsewhere is refunded and issues nothing");
const FB = await cr.claim(paid("cs_fbiz", { card: "GB" }));
ok(FB.status === "minted", "control: a business purchase with that card issues its key");
paid("cs_down", { use: "personal", card: "down" });
let threw = null; try { await cr.claim("cs_down"); } catch (e) { threw = e; }
ok(threw?.statusCode === 503 && refunds.length === 3, "a card that cannot be read decides nothing: no refund, no key");
{
  // The payment webhook, for a buyer who closed the page: not acknowledged, so Stripe delivers it again.
  const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_t";
  let fails = null;
  const subs = createStripeSubscriptions({ stripe: { webhooks: { constructEvent: (raw) => JSON.parse(raw) } }, baseUrl: B, storePath: join(TMP, "subs.json"), onPaymentSession: (s) => { if (fails) throw fails; return cr.claim(s.id); } });
  const deliver = (id, s) => subs.handleWebhook(JSON.stringify({ id, type: "checkout.session.completed", created: 1, data: { object: sessions[s] } }), "sig").then(() => "ok", (e) => e.statusCode);
  ok((await deliver("evt_1", "cs_down")) === 503, "...and the payment webhook asks to be delivered again");
  cards.pi_cs_down = "US";
  ok((await deliver("evt_1", "cs_down")) === "ok" && (await cr.claim("cs_down")).status === "claimed", "...and that delivery issues the key");
  fails = new Error("any other failure");
  ok((await deliver("evt_2", "cs_us")) === "ok", "control: any other hook failure is acknowledged, as before");
  fails = null;
  // A delayed payment (a stablecoin, a bank debit): the checkout completes
  // unpaid, and the key is issued when the payment lands, once.
  const send = (id, type, s) => subs.handleWebhook(JSON.stringify({ id, type, created: 1, data: { object: sessions[s] } }), "sig").then(() => "ok", (e) => e.statusCode);
  paid("cs_async"); sessions.cs_async.payment_status = "unpaid";
  const before = loads.length;
  ok((await send("evt_a1", "checkout.session.completed", "cs_async")) === "ok" && loads.length === before && (await cr.claim("cs_async")).status === "unpaid", "a checkout completed unpaid issues nothing");
  sessions.cs_async.payment_status = "paid";
  ok((await send("evt_a2", "checkout.session.async_payment_succeeded", "cs_async")) === "ok" && loads.length === before + 1, "the delayed payment's success issues the key");
  ok((await send("evt_a2", "checkout.session.async_payment_succeeded", "cs_async")) === "ok" && (await send("evt_a3", "checkout.session.async_payment_succeeded", "cs_async")) === "ok" && (await send("evt_a4", "checkout.session.completed", "cs_async")) === "ok" && loads.length === before + 1 && (await cr.claim("cs_async")).status === "claimed", "...once: a replay or a later delivery issues no second key");
  paid("cs_async_fail"); sessions.cs_async_fail.payment_status = "unpaid";
  ok((await send("evt_f1", "checkout.session.completed", "cs_async_fail")) === "ok" && (await send("evt_f2", "checkout.session.async_payment_failed", "cs_async_fail")) === "ok" && loads.length === before + 1 && (await cr.claim("cs_async_fail")).status === "unpaid", "a delayed payment that failed issues nothing");
}

// ---- top-ups keep the use the key was bought for ----------------------------------
const topup = async (keyId, email, country) => { try { await cr.createTopupCheckout(keyId, email, PACK, { country }); return creates.pop(); } catch (e) { return e; } };
same(usesOf(await topup(P.keyId, "cs_us@x.com", "US")), ["Personal use (US only)"], "a personal balance is topped up as personal use");
ok((await topup(P.keyId, "cs_us@x.com", "CA")).statusCode === 400, "...not from outside the US, before any payment");
const bizTop = await topup(D.keyId, "cs_de@x.com", "US");
same(usesOf(bizTop), ["Business or builder use"], "control: a business balance is topped up as business use");
personal(false);
same(await topup(D.keyId, "cs_de@x.com", "US"), bizTop, "control: ...with the same checkout when the switch is off");
ok((await topup(P.keyId, "cs_us@x.com", "US")).statusCode === 400, "switch off: a personal balance takes no top-up");
personal(true);
const T = await cr.claim(paid("cs_t1", { use: "personal", country: "CA", email: "cs_us@x.com", meta: { credits_topup: P.keyId, credits_account: "cs_us@x.com" } }));
ok(T.reason === "personal_us_only" && T.refunded && cr.balance(P.key).balanceUsd === CENTS / 100, "a personal top-up billed outside the US is refunded and adds nothing");
const TF = await cr.claim(paid("cs_t3", { card: "GB", email: "cs_us@x.com", meta: { credits_topup: P.keyId, credits_account: "cs_us@x.com" } }));
ok(TF.reason === "personal_us_only" && TF.refunded && cr.balance(P.key).balanceUsd === CENTS / 100, "...and so is one paid with a card issued elsewhere");
const T2 = await cr.claim(paid("cs_t2", { country: "FR", email: "cs_de@x.com", meta: { credits_topup: D.keyId, credits_account: "cs_de@x.com" } }));
ok(T2.status === "topped_up", "control: a business top-up billed in France lands");

// ---- the key keeps its use; the operator counts accounts, no names ----------------
const rotated = await cr.issueNewKey(P.keyId, "cs_us@x.com");
ok(rotated.status === "issued" && cr.balance(rotated.key).use === "personal", "a new key for the balance keeps the use");
ok((await cr.balancesForEmail("cs_us@x.com"))[0].use === "personal" && (await cr.balancesForEmail("cs_de@x.com"))[0].use === undefined, "the account's balances name the use");
await cr.claim(paid("cs_us2", { use: "personal", email: "CS_US@x.com" }));
const st = cr.status();
ok(st.personalAccounts === 3 && !JSON.stringify(st).includes("@"), "the operator view counts personal accounts (four keys on three emails are three) and names nobody");

// ---- Gemini models, through the real gate and the real chat handler ----------------
const chat = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat");
const grants = { g: null };
const app = express();
app.use(express.json());
app.use(cr.gate(() => ({ priceUsd: 0.02, slug: "v1-chat" }), { grantOf: (req) => (req.headers["x-grant"] ? grants.g : null) }));
app.post("/judge", async (req, res) => { try { res.json(await judge(req.body)); } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); } });
app.post("/chat", async (req, res) => {
  try { const out = await chat.handler(req.body, req); if (out?.__sse) return void await out.__sse(res); res.json(out); }
  catch (e) { if (!res.headersSent) res.status(e.statusCode || 500).json({ error: e.message }); }
});
const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const call = async (headers, body, path = "/chat") => {
  sent.length = 0;
  const r = await realFetch(`http://127.0.0.1:${srv.address().port}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text(), bodies: sent.map((s) => s.body) };
};
const GEMINI = "google/gemini-3.5-flash-lite";
const ask = (model = GEMINI, more = {}) => ({ model, max_tokens: 50, messages: [{ role: "user", content: "hi" }], ...more });
const mine = { authorization: `Bearer ${rotated.key}` }, biz = { authorization: `Bearer ${D.key}` };
const only = (r) => r.bodies.map((b) => JSON.stringify(b.provider?.only ?? null)).join();
const CLOUD = '["google-vertex"]';
let r = await call(mine, ask());
ok(r.status === 200 && r.bodies.length === 1 && only(r) === CLOUD && r.bodies[0].service_tier === undefined, `a personal key's Gemini call names Google Cloud only (${r.status} ${only(r)})`);
r = await call(mine, ask(GEMINI, { stream: true }));
ok(r.status === 200 && only(r) === CLOUD, "...streamed too");
grants.g = { id: "g1", keyId: P.keyId, capUsd: 5 };
r = await call({ "x-grant": "1" }, ask());
ok(r.status === 200 && only(r) === CLOUD, "...and from an app connected to the balance (the connector's grant)");
r = await call(biz, ask());
ok(r.status === 200 && only(r) === "null" && r.bodies[0].service_tier === "flex", "control: a business key's Gemini call is sent as before");
r = await call(mine, ask("openai/gpt-6-luna"));
ok(r.status === 200 && only(r) === "null", "control: another company's model on a personal key is sent as before");
// Google Cloud has no endpoint for the request: refused, never sent elsewhere, uncharged.
const balance = () => cr.balance(rotated.key).balanceUsd;
const had = balance();
upstreamStatus = 404;
r = await call(mine, ask(GEMINI, { model_fallback: false }));
ok(r.status === 503 && /only through Google Cloud/.test(r.text) && r.bodies.filter((b) => /gemini/.test(b.model)).every((b) => b.provider.only.join() === "google-vertex"), `a Gemini call Google Cloud cannot take is refused with the reason (${r.status} ${r.text.slice(0, 120)})`);
ok(balance() === had, "...and nothing is charged");
upstreamStatus = 200;
const q = { state: "x", questions: { a: { type: "noul", instructions: "ok?" } } };
r = await call(mine, { ...q, model: "gemini-decision-1" }, "/judge");
ok(r.status === 503 && /only through Google Cloud/.test(r.text) && r.bodies.length === 0 && balance() === had, `the Gemini decisions model, which Google Cloud does not serve, is refused unsent (${r.status} ${r.text.slice(0, 100)})`);
r = await call(biz, { ...q, model: "gemini-decision-1" }, "/judge");
ok(r.bodies[0]?.model === "google/gemini-decision-1", "control: a business key's call is sent to it");
srv.close();

// ---- the decide service, which calls a Gemini model of its own ------------------------
{
  Object.assign(process.env, { DECIDE_SERVICE_URL: "http://127.0.0.1:1", DECIDE_INTERNAL_TOKEN: "t".repeat(32) });
  const { callService } = await import("../src/tools/decide-kit.js");
  const { decide, state } = await import("../services/decide/server.js");
  const { makeLlm } = await import("../services/decide/llm.js");
  const { decideConfig } = await import("../src/decide/config.js");
  state.loadedRows = 1;
  state.llm = makeLlm({ apiKey: "k", models: [decideConfig().model] });
  state.jev = { judge: async () => null, choose: async () => null, checkParams: async () => null };
  // What the main app sends is what the service is asked, as in production: the
  // service is another process, so it runs outside the caller's own scope.
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const elsewhere = AsyncLocalStorage.snapshot();
  const plan = async (task) => {
    sent.length = 0;
    await callService("/internal/decide", { task, depth: "plan", deadlineAt: Date.now() + 8000 }, { fetchImpl: async (_u, i) => { await elsewhere(() => decide(JSON.parse(i.body)).catch(() => null)); return Response.json({}); } });
    return sent.filter((s) => /gemini/.test(s.body.model || "")).map((s) => s.body.provider?.only?.join() ?? null);
  };
  const held = await runGoogleCloudOnly(() => plan("resolve an ENS name"));
  ok(held.length > 0 && held.every((p) => p === "google-vertex"), `decide, personal key: the planning model is asked through Google Cloud only (${held.join()})`);
  const free = await plan("look up a domain owner");
  ok(free.length > 0 && free.every((p) => p === null), `control: any other caller's plan is asked as before (${free.length} call(s))`);
}
same(runGoogleCloudOnly(() => heldToGoogleCloud({ model: GEMINI, provider: { only: ["google-vertex/global", "google-ai-studio"], order: ["google-ai-studio"], max_price: 1 } })).provider, { max_price: 1, only: ["google-vertex/global"] }, "a call's own provider list keeps only its Google Cloud entries, and its price cap");

// ---- the pages ---------------------------------------------------------------------
const text = (h) => stripTags(h).replace(/\s+/g, " ");
const pages = () => [creditsPage(B, true, {}), termsPage(B), privacyPage(B)].map(text);
const [cOn, tOn, pOn] = pages();
personal(false);
const [cOff, tOff, pOff] = pages();
ok(cOn.includes(PERSONAL_USE_NOTE) && cOn.includes(`${BUSINESS_USE}, or for personal use in the US`), "/credits says who may buy for personal use");
ok(/For 30 days after a personal-use purchase you can ask for a full refund of the unused balance to the payment method that paid/.test(tOn) && /buyers in the United States who are 18 or older/.test(tOn) && /started from outside the United States, or paid with a card issued elsewhere/.test(tOn) && !/by check/.test(tOn), "/terms states the refund to the payment method that paid, the US buyer, the card rule and the age");
ok(/use \(business or personal\) and terms questions/.test(pOn), "/privacy says which answer is kept");
ok(![cOff, tOff].some((t) => /personal use|personal-use/i.test(t)) && /business-use and terms questions/.test(pOff), "control: none of it is there with the switch off");
// The refund the terms state, from the code that makes it.
refunds.length = 0;
const back = await cr.requestRefund(rotated.key);
ok(["refunded", "pending"].includes(back.status) && refunds.length >= 1, `a personal balance is refunded on request (${back.status})`);

// ---- sales by state ------------------------------------------------------------------
const sl = await import("../src/sales-ledger.js");
const sale = (o) => sl.recordSale({ network: "stripe", payer: null, tx: null, buyerCountry: "US", buyerRegion: "US-NY", ...o });
sale({ slug: "credits:credits-5", priceUsd: 5, rail: "card-prepaid", tx: "pi_s1" });
sale({ slug: "whois", priceUsd: 0.01, rail: "credits" });
sale({ slug: "whois", priceUsd: 0.02, rail: "credits" });
sale({ slug: "whois", priceUsd: 0.02, rail: "credits", buyerCountry: "DE", buyerRegion: "DE-BY" });
await new Promise((res) => setTimeout(res, 200));
same(sl.creditsSalesByState().map((x) => ({ ...x })), [{ year: String(new Date().getUTCFullYear()), state: "NY", packs: 1, packsUsd: 5, calls: 2, callsUsd: 0.03 }], "credits sales are counted by US state and year, packs and calls apart");

// ---- US only: the location at checkout start, and payments with no card ------------
// A checkout that offers personal use keeps the CDN country it was started
// from; a US buyer is a US billing address AND a US start, with the card's
// issuing country an extra signal only when a card paid.
personal(true);
{
  const co = await checkout("US");
  ok(co.metadata.credits_where === "US", "a checkout that offers personal use keeps the country it was started from");
  ok((await checkout("CA")).metadata.credits_where === undefined, "control: one that offers business use only keeps nothing new");
  const at = (id, o) => paid(id, { use: "personal", ...o, meta: { credits_where: "US", ...(o.meta || {}) } });
  refunds.length = 0;
  const S = await cr.claim(at("cs_sc_us", { card: "crypto" }));
  ok(S.status === "minted" && cr.balance(S.key).use === "personal", `a stablecoin purchase billed in the US and started from the US issues a personal key (${S.status} ${S.reason || ""})`);
  const SZ = await cr.claim(at("cs_sc_zero", { card: "crypto", extra: { amount_total: 0, amount_subtotal: CENTS, total_details: { amount_discount: CENTS } } }));
  ok(SZ.status !== "not_completed", `...and so does one a promotion code paid in full, which carries no card either (${SZ.status})`);
  const SW = await cr.claim(at("cs_sc_where", { card: "crypto", meta: { credits_where: "CA" } }));
  ok(SW.reason === "personal_us_only" && SW.refunded === false && !SW.key && await heldThenApproved("cs_sc_where"), "a stablecoin purchase started from outside the US issues nothing; its refund waits for approval, then is sent");
  const SB = await cr.claim(at("cs_sc_bill", { card: "crypto", country: "CA" }));
  ok(SB.reason === "personal_us_only" && SB.refunded === false && await heldThenApproved("cs_sc_bill"), "...and so does one billed outside the US");
  const SN = await cr.claim(at("cs_sc_none", { card: "crypto", meta: { credits_where: "none" } }));
  ok(SN.reason === "personal_us_only", "...and one whose start had no proven country");
  const K = await cr.claim(at("cs_card_us", {}));
  ok(K.status === "minted", "control: a US card, billed and started in the US, issues the key");
  const KG = await cr.claim(at("cs_card_gb", { card: "GB" }));
  ok(KG.reason === "personal_us_only" && KG.refunded && !KG.key, "a card issued outside the US is still refused while CREDITS_PERSONAL_ALL is off");
  const L = await cr.claim(paid("cs_sc_legacy", { use: "personal", card: "crypto" }));
  ok(L.reason === "personal_us_only", "control: a checkout made before the start country was kept is held to the card rule it was sold under");
  const LB = await cr.claim(paid("cs_sc_biz", { card: "crypto", country: "CA" }));
  ok(LB.status === "minted", "control: a business stablecoin purchase billed anywhere issues its key, as before");
  // Top-ups keep the start country too.
  const tco = await topup(S.keyId, "cs_sc_us@x.com", "US");
  ok(tco.metadata?.credits_where === "US", "a personal top-up checkout keeps the country it was started from");
  const TS = await cr.claim(paid("cs_sc_top", { card: "crypto", email: "cs_sc_us@x.com", meta: { credits_topup: S.keyId, credits_account: "cs_sc_us@x.com", credits_where: "US" } }));
  ok(TS.status === "topped_up", `a personal top-up paid in stablecoins from the US lands (${TS.status} ${TS.reason || ""})`);
  const mailsBefore = mails.length;
  const TW = await cr.claim(paid("cs_sc_top2", { card: "crypto", email: "cs_sc_us@x.com", meta: { credits_topup: S.keyId, credits_account: "cs_sc_us@x.com", credits_where: "DE" } }));
  // The email for a refusal whose refund waits for approval says so; it never says the refund was made.
  {
    const { REFUSED_USDC_REFUND_PHRASE } = await import("../src/credits-sales.js");
    const { waitUntil } = await import("./lib/wait-until.js");
    await waitUntil(() => mails.length > mailsBefore);
    const m = JSON.stringify(mails.slice(mailsBefore));
    ok(mails.length === mailsBefore + 1 && [].concat(mails.at(-1).to).join() === "cs_sc_us@x.com" && m.includes(`your payment ${REFUSED_USDC_REFUND_PHRASE}.`) && /in USDC to the wallet that paid, once we approve the refund/.test(m) && !/was refunded in full/.test(m), `the email for a refused stablecoin top-up says the payment is refunded in USDC once we approve it (${m.slice(0, 400)})`);
  }
  ok(TW.reason === "personal_us_only" && TW.refunded === false && await heldThenApproved("cs_sc_top2"), "...and one started from outside the US adds nothing; its refund waits for approval, then is sent");
}

// ---- everywhere: CREDITS_PERSONAL_ALL -------------------------------------------------
{
  const all = (on) => { if (on) process.env.CREDITS_PERSONAL_ALL = "on"; else delete process.env.CREDITS_PERSONAL_ALL; };
  personal(false); all(true);
  same(await checkout("US"), off, "CREDITS_PERSONAL_ALL alone changes nothing: the checkout is the one made with both off");
  personal(true); all(false);
  const usOnly = await checkout("US");
  ok(usOnly.billing_address_collection === "auto" && usOnly.automatic_tax === undefined && usOnly.line_items[0].price_data.product_data.tax_code === "txcd_00000000" && usOnly.line_items[0].price_data.tax_behavior === undefined, "control: US only, the checkout takes the least location and adds no tax at sale");
  all(true);
  const de = await checkout("DE");
  same(usesOf(de), ["Business or builder use", "Personal use"], "everywhere: a buyer in Germany is offered both uses");
  ok(de.automatic_tax?.enabled === true && de.line_items[0].price_data.tax_behavior === "inclusive" && de.line_items[0].price_data.product_data.tax_code === REPORT_TAX_CODE, "...with Stripe Tax computing the tax inside the price");
  ok(de.billing_address_collection === "auto", "...and the checkout collecting the least location the tax needs");
  ok(de.metadata.credits_where === "DE" && /sales tax, VAT or GST/.test(de.custom_text.submit.message) && de.custom_text.submit.message.includes(PERSONAL_ALL_NOTE) && !/North Carolina/.test(de.custom_text.submit.message) && de.custom_text.submit.message.length <= 1200, "...and saying so before payment");
  ok((await checkout(null)).metadata.credits_where === "none", "a buyer with no proven country is offered personal use too");
  const ir = await checkout("IR");
  same(usesOf(ir), ["Business or builder use"], "a buyer the CDN places in a sanctioned region is not offered personal use");
  const at = (id, o) => paid(id, { use: "personal", ...o, meta: { credits_where: o.where || "DE", ...(o.meta || {}) } });
  const loadsBefore = loads.length;
  const A = await cr.claim(at("cs_all_de", { country: "DE", card: "DE", address: { country: "DE", postal_code: "10115" }, extra: { automatic_tax: { enabled: true, status: "complete" }, total_details: { amount_tax: 80 } } }));
  ok(A.status === "minted" && cr.balance(A.key).use === "personal", `a personal purchase billed in Germany with a German card issues a personal key (${A.status} ${A.reason || ""})`);
  ok(loads[loads.length - 1]?.taxStatus === "collected" && loads.length === loadsBefore + 1, "...booked as taxed at sale");
  const AC = await cr.claim(at("cs_all_sc", { country: "BR", card: "crypto", where: "BR", address: { country: "BR" } }));
  ok(AC.status === "minted", "a stablecoin purchase billed in Brazil issues its key");
  ok(loads[loads.length - 1]?.taxStatus === null, "control: a sale Stripe computed no tax on is not booked as taxed");
  const AR = await cr.claim(at("cs_all_ir", { country: "IR", card: "crypto", where: "DE" }));
  ok(AR.status === "not_completed" && AR.reason === "personal_region" && AR.refunded === false && !AR.key && /sanctions/.test(AR.error), "a personal purchase billed in a sanctioned region is refused and says why");
  ok(await heldThenApproved("cs_all_ir"), "...its payment, made in stablecoins, is returned once the operator approves it (Iran: a rejected transaction, 31 CFR part 560)");
  // North Korea and Cuba run blocking programs: the payment is held, never returned.
  const refundsBeforeBlocked = refunds.length;
  const AW = await cr.claim(at("cs_all_kp", { country: "US", card: "crypto", where: "KP" }));
  ok(AW.status === "not_completed" && AW.reason === "personal_region" && AW.refunded === false && !AW.key && refunds.length === refundsBeforeBlocked, `a purchase started from North Korea issues nothing and is held, not refunded (${AW.refunded})`);
  const ACU = await cr.claim(paid("cs_biz_cu", { country: "CU", card: "crypto", address: { country: "CU" } }));
  ok(ACU.status === "not_completed" && ACU.refunded === false && !ACU.key && refunds.length === refundsBeforeBlocked, `a business purchase billed in Cuba issues nothing and is held, not refunded (${ACU.status}, ${ACU.refunded})`);
  ok(!(await cr.refusalsToRefund()).some((x) => ["cs_all_kp", "cs_biz_cu"].includes(String(x?.sessionId || x))), "...and neither held payment is listed as a refund owed");
  const AIRB = await cr.claim(paid("cs_biz_ir", { country: "IR", card: "crypto", address: { country: "IR" } }));
  ok(AIRB.status === "not_completed" && AIRB.refunded === false && await heldThenApproved("cs_biz_ir"), `a business purchase billed in Iran is refused, and returned once the operator approves it (${AIRB.status})`);
  // Syria is not in the default refused set: a purchase billed there is treated like any other country's.
  const ASYD = await cr.claim(paid("cs_biz_sy_default", { country: "SY", card: "crypto", address: { country: "SY" } }));
  const ADE = await cr.claim(paid("cs_biz_de_like", { country: "DE", card: "crypto", address: { country: "DE" } }));
  ok(ASYD.status === ADE.status && ASYD.reason === ADE.reason && ASYD.status === "minted", `by default a business purchase billed in Syria is treated as one billed in Germany is (${ASYD.status} ${ASYD.reason || ""}; ${ADE.status} ${ADE.reason || ""})`);
  // Countries an operator added (the list replaces the default). Syria is
  // blocked by choice: refused and returned, no report. Another added country
  // (VE) is on no choice list: refused, returned and recorded as Iran's is,
  // until SANCTIONS_GEO_CHOICE_COUNTRIES names it. Neither buyer is told the
  // country is under sanctions.
  const geoBefore = process.env.SANCTIONS_GEO_COUNTRIES, choiceBefore = process.env.SANCTIONS_GEO_CHOICE_COUNTRIES;
  process.env.SANCTIONS_GEO_COUNTRIES = "CU,IR,KP,SY,VE";
  delete process.env.SANCTIONS_GEO_CHOICE_COUNTRIES;
  let ASY, AVE, AVE2, AIR3;
  try {
    ASY = await cr.claim(paid("cs_biz_sy", { country: "SY", card: "crypto", address: { country: "SY" } }));
    AVE = await cr.claim(paid("cs_biz_ve", { country: "VE", card: "crypto", address: { country: "VE" } }));
    AIR3 = await cr.claim(at("cs_all_ir3", { country: "IR", card: "crypto", where: "DE" }));
    process.env.SANCTIONS_GEO_CHOICE_COUNTRIES = "VE";
    AVE2 = await cr.claim(paid("cs_biz_ve2", { country: "VE", card: "crypto", address: { country: "VE" } }));
  } finally {
    if (geoBefore === undefined) delete process.env.SANCTIONS_GEO_COUNTRIES; else process.env.SANCTIONS_GEO_COUNTRIES = geoBefore;
    if (choiceBefore === undefined) delete process.env.SANCTIONS_GEO_CHOICE_COUNTRIES; else process.env.SANCTIONS_GEO_CHOICE_COUNTRIES = choiceBefore;
  }
  ok(ASY.status === "not_completed" && ASY.refunded === false && ASY.awaitingApproval === true && await heldThenApproved("cs_biz_sy"), `a purchase billed in a country the operator added by choice is refused, and returned once the operator approves it (${ASY.status})`);
  ok(AVE.status === "not_completed" && AVE.refunded === false && AVE.awaitingApproval === true && await heldThenApproved("cs_biz_ve"), `a purchase billed in an added country on no choice list is refused, and returned once the operator approves it (${AVE.status})`);
  ok(AVE2.status === "not_completed" && AVE2.refunded === false && AVE2.awaitingApproval === true && await heldThenApproved("cs_biz_ve2"), `...and the same once SANCTIONS_GEO_CHOICE_COUNTRIES names it (${AVE2.status})`);
  ok([ASY, AVE, AVE2, AIR3].every((a) => a.error === "Credits are not sold in your region." && !/sanction/i.test(a.error)) && AIR3.reason === "personal_region", "with a country outside the programs on the list, no refused buyer is told its region is under sanctions");
  ok((await cr.claim("cs_all_ir")).reason === "personal_region" && (await cr.claim("cs_all_kp")).refunded === false, "...and a second claim answers the same");
  const AUS = await cr.claim(paid("cs_biz_us", { country: "US", card: "US" }));
  ok(AUS.status === "minted", "control: a US business purchase issues its key");
  await new Promise((r) => setImmediate(r));
  const regionEvents = sanctionsEvents.filter((e) => e.kind === "region-checkout");
  const blockedEvents = sanctionsEvents.filter((e) => e.kind === "blocked-payment");
  ok(regionEvents.map((e) => e.country).join() === "IR,IR,VE,IR" && regionEvents.every((e) => !e.address && /cs_all_ir|cs_biz_ir|cs_biz_ve,|cs_all_ir3/.test(e.detail) && e.paymentRef), `Iran, and an added country on no choice list: each refusal is recorded once as a rejected transaction (${JSON.stringify(regionEvents.map((e) => e.country))})`);
  ok(regionEvents.filter((e) => e.country === "VE").length === 1 && /cs_biz_ve,/.test(regionEvents.find((e) => e.country === "VE").detail), "the added country's refusal is recorded once, and not again once it is named a choice");
  ok(blockedEvents.map((e) => e.country).join() === "KP,CU" && blockedEvents.every((e) => e.amountUsd === CENTS / 100 && e.paymentRef && !e.address), `North Korea and Cuba: each held payment is recorded once as blocked property (${JSON.stringify(blockedEvents.map((e) => e.country))})`);
  ok(!sanctionsEvents.some((e) => e.country === "SY" || e.country === "US" || e.country === "DE"), "a country blocked by choice, a served country and the US control record no sanctions event");
  const { sanctionedRegionTreatment } = await import("../src/credits.js");
  ok(["CU", "KP", "IR", "SY", "cu", "ir", "sy", "RU", "VE"].map((c) => sanctionedRegionTreatment(c)).join() === "blocked,blocked,rejected,refused,blocked,rejected,refused,rejected,rejected", "the treatment by program: Cuba and North Korea blocked, Iran rejected, Syria (a choice) refused, any other added country rejected and so recorded");
  ok(sanctionedRegionTreatment("RU", { SANCTIONS_GEO_CHOICE_COUNTRIES: "RU" }) === "refused" && sanctionedRegionTreatment("RU", {}) === "rejected" && sanctionedRegionTreatment("CU", { SANCTIONS_GEO_CHOICE_COUNTRIES: "CU,IR" }) === "blocked" && sanctionedRegionTreatment("IR", { SANCTIONS_GEO_CHOICE_COUNTRIES: "CU,IR" }) === "rejected", "SANCTIONS_GEO_CHOICE_COUNTRIES makes an added country refused with no report, and never changes a program country's treatment");
  ok(["RU", "SY"].map(sanctionedRegionTreatment).join() === "rejected,refused", "CONTROL: the treatment used as a bare map callback reads the process settings");
  {
    const cs = await import("../src/credits-sales.js");
    ok(cs.regionRefusedText({}) === cs.PERSONAL_REGION_REFUSED && cs.regionRefusedText({ SANCTIONS_GEO_COUNTRIES: "IR,CU" }) === cs.PERSONAL_REGION_REFUSED && /comprehensive US sanctions/.test(cs.PERSONAL_REGION_REFUSED), "CONTROL: with only program countries refused, the refusal sentence is the sanctions one");
    ok(cs.regionRefusedText({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,SY" }) === cs.REGION_NOT_SERVED && cs.regionRefusedText({ SANCTIONS_GEO_COUNTRIES: "VE" }) === cs.REGION_NOT_SERVED && cs.REGION_NOT_SERVED === "Credits are not sold in your region.", "with a country outside the programs refused, the refusal sentence names no sanctions");
    const termsDefault = cs.personalUseTerms();
    const before = process.env.SANCTIONS_GEO_COUNTRIES;
    process.env.SANCTIONS_GEO_COUNTRIES = "CU,IR,KP,SY";
    let termsAdded;
    try { termsAdded = cs.personalUseTerms(); } finally { if (before === undefined) delete process.env.SANCTIONS_GEO_COUNTRIES; else process.env.SANCTIONS_GEO_COUNTRIES = before; }
    ok(/outside the regions under comprehensive U\.S\. sanctions \(see /.test(termsDefault) && /outside the regions we do not serve \(see /.test(termsAdded) && !/comprehensive/.test(termsAdded) && termsAdded.replace("we do not serve", "under comprehensive U.S. sanctions") === termsDefault, "the personal-use terms sentence follows the refused set, and is unchanged by default");
    // A HELD payment keeps the sanctions sentence under any country set. The
    // stored outcome "blocked" exists only for a blocking program (Cuba,
    // North Korea); that payment is not refunded and no email is sent, so
    // this answer is the only word its buyer gets.
    process.env.SANCTIONS_GEO_COUNTRIES = "CU,IR,KP,SY";
    const refundsBeforeHeld = refunds.length, mailsBeforeHeld = mails.length;
    let HCU, HCU2, HKP, RIR;
    try {
      HCU = await cr.claim(paid("cs_biz_cu_added", { country: "CU", card: "crypto", address: { country: "CU" }, email: "held@example.com" }));
      HCU2 = await cr.claim("cs_biz_cu_added");
      HKP = await cr.claim("cs_all_kp");
      RIR = await cr.claim("cs_all_ir");
    } finally { if (before === undefined) delete process.env.SANCTIONS_GEO_COUNTRIES; else process.env.SANCTIONS_GEO_COUNTRIES = before; }
    await new Promise((r) => setImmediate(r));
    ok(HCU.status === "not_completed" && HCU.reason === "personal_region" && HCU.refunded === false && !HCU.key && refunds.length === refundsBeforeHeld && mails.length === mailsBeforeHeld, `with a country outside the programs on the list, a purchase billed in Cuba is still held: nothing issued, refunded or mailed (${HCU.status}, ${HCU.refunded})`);
    ok(HCU.error === cs.PERSONAL_REGION_REFUSED && /comprehensive US sanctions/.test(HCU.error), `...and its answer keeps the sanctions sentence, the only explanation a held payment gets (${HCU.error})`);
    ok(HCU2.error === cs.PERSONAL_REGION_REFUSED && HCU2.refunded === false && HKP.error === cs.PERSONAL_REGION_REFUSED && HKP.refunded === false, "...as does a second claim, and the claim of a payment held before the list changed");
    ok(RIR.refunded === true && RIR.error === cs.REGION_NOT_SERVED, "CONTROL: a returned payment's answer still follows the country set (the neutral sentence)");
    ok((await cr.claim("cs_biz_cu_added")).error === cs.PERSONAL_REGION_REFUSED && (await cr.claim("cs_all_ir")).error === cs.PERSONAL_REGION_REFUSED, "CONTROL: under the default set both read the sanctions sentence, as before");
  }
  const AB = await cr.claim(paid("cs_all_biz", { country: "DE", card: "DE" }));
  ok(AB.status === "minted", "control: a business purchase billed in Germany issues its key");
  // The location the least collection leaves: a US ZIP with no state.
  const NC = await cr.claim(at("cs_all_nc", { card: "crypto", where: "US", address: { country: "US", postal_code: "27601" } }));
  const NY = await cr.claim(at("cs_all_ny", { card: "crypto", where: "US", address: { country: "US", postal_code: "10001" } }));
  const bill = await cr.billingByKeyId([NC.keyId, NY.keyId, A.keyId]);
  ok(bill.get(NC.keyId)?.state === "NC" && bill.get(NY.keyId)?.state === "NY", "a US billing ZIP with no state reads the state its ZIP code is in (North Carolina for 27601, New York for 10001)");
  ok(bill.get(A.keyId)?.taxAtSale === true && bill.get(NC.keyId)?.taxAtSale === undefined, "a balance taxed at sale says so to the tax report; one that was not, does not");
  // A taxed balance topped up with no tax at sale: the key is no longer wholly
  // taxed, and each call is booked by the taxed share still on the key (drawn
  // first), so the taxed credits are never counted again at use and the
  // untaxed ones always are.
  const AT = await cr.claim(paid("cs_all_top", { card: "DE", country: "DE", email: "cs_all_de@x.com", meta: { credits_topup: A.keyId, credits_account: "cs_all_de@x.com", credits_where: "DE" } }));
  ok(AT.status === "topped_up" && (await cr.billingByKeyId([A.keyId])).get(A.keyId)?.taxAtSale === undefined, "a top-up with no tax at sale ends the wholly-taxed state");
  const spendOn = (key, usd) => { const a = cr.authorize(key, usd); if (!a.ok) throw new Error(`authorize ${a.reason}`); return cr.settle(a.hash, a.heldMicro, "tts"); };
  const usd = (xs) => Math.round(xs.reduce((s, d) => s + d.priceUsd, 0) * 1e6) / 1e6;
  const PACK_USD = CENTS / 100;
  {
    const d0 = debits.length;
    await spendOn(A.key, PACK_USD - 1);
    await spendOn(A.key, 2);
    await spendOn(A.key, 1);
    const ds = debits.slice(d0);
    const collected = ds.filter((d) => d.taxStatus === "collected"), atUse = ds.filter((d) => d.taxStatus !== "collected");
    ok(usd(collected) === PACK_USD && usd(atUse) === 2 && atUse.every((d) => d.taxStatus === "consumer"), `taxed then untaxed: exactly the taxed pack is booked collected and the rest is taxed at use (${JSON.stringify(ds.map((d) => [d.priceUsd, d.taxStatus]))})`);
    ok(ds.length === 4 && ds[1].priceUsd === 1 && ds[1].taxStatus === "collected" && ds[2].priceUsd === 1 && ds[2].taxStatus === "consumer", "the call that crosses from taxed to untaxed credits is booked in two parts, one each");
  }
  // The reverse: an untaxed US balance topped up with tax at sale.
  {
    const U = await cr.claim(at("cs_all_rev", { card: "crypto", where: "US", address: { country: "US", postal_code: "27601" } }));
    ok(U.status === "minted" && loads.at(-1).taxStatus === null, "setup: an untaxed balance");
    const UT = await cr.claim(paid("cs_all_revtop", { card: "US", country: "US", email: "cs_all_rev@x.com", address: { country: "US", postal_code: "27601" }, meta: { credits_topup: U.keyId, credits_account: "cs_all_rev@x.com", credits_where: "US" }, extra: { automatic_tax: { enabled: true, status: "complete" }, total_details: { amount_tax: 30 } } }));
    ok(UT.status === "topped_up" && loads.at(-1).taxStatus === "collected" && (await cr.billingByKeyId([U.keyId])).get(U.keyId)?.taxAtSale === undefined, `untaxed then taxed: the top-up is booked collected, the key is not wholly taxed (${UT.status})`);
    const d0 = debits.length;
    await spendOn(U.key, PACK_USD + 1);
    await spendOn(U.key, PACK_USD - 1);
    const ds = debits.slice(d0);
    ok(usd(ds.filter((d) => d.taxStatus === "collected")) === PACK_USD && usd(ds.filter((d) => d.taxStatus !== "collected")) === PACK_USD, `untaxed then taxed: the taxed top-up is booked collected once and the untaxed pack is taxed at use (${JSON.stringify(ds.map((d) => [d.priceUsd, d.taxStatus]))})`);
    // The North Carolina report reads each call's row: the collected part is left out.
    const { ncTaxReport: nct } = await import("../src/nc-sales-tax.js");
    const rows = ds.map((d) => ({ ts: Date.UTC(2027, 1, 2), slug: "tts", priceUsd: d.priceUsd, rail: "credits", creditsKey: U.keyId, taxStatus: d.taxStatus ?? null }));
    const ncr = await nct(rows, { billingForKey: () => ({ country: "US", state: "NC", postal: "27601" }), billingForPayment: async () => null });
    ok(Math.abs((ncr.months["2027-02"]?.grossReceiptsUsd || 0) - PACK_USD) < 1e-9, `the North Carolina report counts only the untaxed credits' calls (${ncr.months["2027-02"]?.grossReceiptsUsd})`);
  }
  // A wholly taxed key written before taxedMicro was kept: an untaxed top-up
  // starts the taxed share at what was left on it.
  {
    const L = await cr.claim(at("cs_all_leg", { country: "DE", card: "DE", address: { country: "DE", postal_code: "10115" }, extra: { automatic_tax: { enabled: true, status: "complete" }, total_details: { amount_tax: 80 } } }));
    const { readdirSync, readFileSync: rfs, writeFileSync: wfs } = await import("node:fs");
    const dir = join(TMP, "credits");
    const file = readdirSync(dir).map((f) => join(dir, f)).find((f) => /\/k_[0-9a-f]+\.json$/.test(f) && JSON.parse(rfs(f, "utf8")).keyId === L.keyId);
    const legacy = JSON.parse(rfs(file, "utf8"));
    ok(legacy.taxAtSale === true && legacy.taxedMicro === CENTS * 10_000, "setup: a new taxed key keeps its taxed share");
    delete legacy.taxedMicro;
    wfs(file, JSON.stringify(legacy));
    const cr2 = createCredits({ stripe, baseUrl: B, storeDir: dir, log: () => {}, onDebit: (d) => debits.push(d), recordSanctions: async () => ({ id: 1 }) });
    const LT = await cr2.claim(paid("cs_all_legtop", { card: "DE", country: "DE", email: "cs_all_leg@x.com", meta: { credits_topup: L.keyId, credits_account: "cs_all_leg@x.com", credits_where: "DE" } }));
    ok(LT.status === "topped_up", `setup: the legacy key is topped up untaxed (${LT.status})`);
    const d0 = debits.length;
    const a1 = cr2.authorize(L.key, 2 * PACK_USD); await cr2.settle(a1.hash, a1.heldMicro, "tts");
    const ds = debits.slice(d0);
    ok(usd(ds.filter((d) => d.taxStatus === "collected")) === PACK_USD && usd(ds.filter((d) => d.taxStatus !== "collected")) === PACK_USD, `a legacy taxed key topped up untaxed books its taxed pack collected once and the top-up at use (${JSON.stringify(ds.map((d) => [d.priceUsd, d.taxStatus]))})`);
  }
  // The reports never count tax collected at sale again.
  const { vatReport } = await import("../src/vat-report.js");
  const { ncTaxReport } = await import("../src/nc-sales-tax.js");
  const { cleanTaxStatus } = await import("../src/sales-ledger.js");
  ok(cleanTaxStatus("collected") === "collected", "the ledger keeps the taxed-at-sale status");
  const ts = Date.UTC(2027, 0, 5);
  const vat = vatReport([{ ts, priceUsd: 1, rail: "credits", buyerCountry: "DE", taxStatus: "collected" }, { ts, priceUsd: 2, rail: "credits", buyerCountry: "DE", taxStatus: "consumer" }]);
  ok(vat.quarters["2027-Q1"]?.eu.DE?.credits.grossUsd === 2, "the VAT report leaves out calls whose tax was collected at sale, and counts the rest");
  const nc = await ncTaxReport([{ ts, slug: "tts", priceUsd: 1, rail: "credits", creditsKey: "k1" }, { ts, slug: "tts", priceUsd: 2, rail: "credits", creditsKey: "k2" }], { billingForKey: (id) => ({ country: "US", state: "NC", postal: "27601", ...(id === "k1" ? { taxAtSale: true } : {}) }), billingForPayment: async () => null });
  ok(nc.months["2027-01"]?.grossReceiptsUsd === 2, "the North Carolina report leaves out calls from a balance taxed at sale, and counts the rest");
  // Top-ups: offered from anywhere but a sanctioned region.
  ok((await topup(A.keyId, "cs_all_de@x.com", "FR")).metadata?.credits_where === "FR", "a personal balance is topped up from anywhere");
  ok((await topup(A.keyId, "cs_all_de@x.com", "IR")).statusCode === 400, "...but not from a sanctioned region, before any payment");
  // The pages.
  const [cAll, tAll, pAll] = pages();
  ok(cAll.includes(PERSONAL_ALL_NOTE) && cAll.includes(`${BUSINESS_USE}, or for personal use`) && !cAll.includes("personal use in the US"), "/credits offers personal use everywhere");
  ok(/sold to buyers who are 18 or older, outside the regions under comprehensive U\.S\. sanctions/.test(tAll) && /sales tax, VAT or GST Stripe calculates where we are registered, computed at checkout/.test(tAll), "/terms states who may buy and how the tax is charged");
  ok(/postal code when the checkout asked for it and, in the US, the state that ZIP code is in/.test(pAll) && !/street address, /.test(pAll.replace("never a street address", "")) && /evidence of where you are for tax/.test(pAll), "/privacy says what location is kept and why");
  all(false);
  const [, tUs, pUs] = pages();
  ok(!/VAT or GST/.test(tUs) && !/evidence of where you are/.test(pUs) && /when a card pays, the country that issued it/.test(pUs), "control: US only, the pages read as before");
  personal(false);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

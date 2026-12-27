// Promotion codes on the credits checkout (CREDITS_PROMO_CODES, off by
// default) and purchases paid with something other than a card (stablecoins).
// A discounted purchase loads the pack's full credits; every money figure
// follows what was paid: the sale row, the debits' sale rows, any refund
// (capped at what was paid, prorated to the unspent credits) and a lost
// dispute. A purchase a code took the whole price of has no payment at all:
// it issues once, books $0 and refunds $0. A stablecoin payment has no card
// fingerprint: the paying wallet's keyed digest stands in for it.
// Each rule has a control: the same step on a purchase paid at list price.
// Offline: file backend, stubbed Stripe.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { costsOrStandIn } from "./lib/stand-in-costs.js";
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests other rules
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TMP = mkdtempSync(join(tmpdir(), "credits-promo-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
Object.assign(process.env, { CREDITS_SALES: "on", SALES_LEDGER_DB: join(TMP, "sales.db"), EMAIL_STATUS_FILE: join(TMP, "mail.json"), SANCTIONS_PAYOUT_FILE: join(TMP, "payout.json") });
for (const k of ["CREDITS_PROMO_CODES", "CREDITS_CRYPTO", "CREDITS_PERSONAL_US", "RESEND_API_KEY", "ZEPTOMAIL_TOKEN"]) delete process.env[k];
costsOrStandIn("test-credits-promo");

const { createCredits, CREDIT_PACKS, hashKey, paidCentsOf, promoCodeOf } = await import("../src/credits.js");
const { creditsPromoCodesOn, PROMO_CODE_NOTE } = await import("../src/credits-sales.js");
const { creditsPage } = await import("../src/credits-page.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const same = (a, b, m) => { let e = null; try { assert.deepEqual(a, b); } catch { e = JSON.stringify(a); } ok(e === null, e === null ? m : `${m} (got ${String(e).slice(0, 300)})`); };
const promoSwitch = (on) => { if (on) process.env.CREDITS_PROMO_CODES = "on"; else delete process.env.CREDITS_PROMO_CODES; };
const B = "https://agent402.tools", PACK = "credits-20", CENTS = CREDIT_PACKS[PACK].cents;

// ---- Stripe, stubbed -------------------------------------------------------------
const creates = [], refunds = [], sessions = {}, charges = {}, readFails = {}, piReads = {};
let refundFails = false;
// A paid session: `total` is the session's amount_total, `charge` the latest
// charge's payment method details (a card by default).
const session = (id, { total = CENTS, promo = null, use = "business", country = "US", charge = null, free = false, email = `${id}@x.com`, meta = {}, billing = { state: "NY", postal_code: "10001" } } = {}) => {
  const pi = free ? null : `pi_${id}`;
  if (pi) charges[pi] = { amount: total, amount_refunded: 0, payment_method_details: charge || { type: "card", card: { fingerprint: `fp_${id}`, country: "US" } } };
  sessions[id] = { id, mode: "payment", payment_status: free ? "no_payment_required" : "paid", amount_total: total, payment_intent: pi, customer: `cus_${id}`, ...(promo ? { discounts: [{ coupon: "co_1", promotion_code: promo }] } : {}), customer_details: { email, address: { country, ...billing } }, custom_fields: [{ key: "use", dropdown: { value: use } }, { key: "terms", dropdown: { value: "agreed" } }], metadata: { credits_pack: PACK, terms: "t", ...meta } };
  return id;
};
const stripe = {
  checkout: { sessions: { create: async (a) => { creates.push(a); return { id: "cs_new", url: "https://checkout.stripe.com/c/x" }; }, retrieve: async (id) => sessions[id] } },
  paymentIntents: { retrieve: async (pi) => { piReads[pi] = (piReads[pi] || 0) + 1; if (readFails[pi] > 0) { readFails[pi]--; throw new Error("stripe read failed"); } return { id: pi, latest_charge: charges[pi] ? { ...charges[pi] } : null }; } },
  refunds: {
    create: async (a) => { if (refundFails) throw new Error("this payment cannot be refunded automatically"); refunds.push(a); if (charges[a.payment_intent]) charges[a.payment_intent].amount_refunded += a.amount ?? charges[a.payment_intent].amount; return { id: `re_${refunds.length}`, status: "succeeded", amount: a.amount }; },
    list: async () => ({ data: [] }),
    retrieve: async (id) => ({ id, status: "succeeded" }),
  },
};
const loads = [], debits = [], sanctionsEvents = [];
const cr = createCredits({ stripe, baseUrl: B, storeDir: join(TMP, "credits"), log: () => {}, onLoad: (l) => loads.push(l), onDebit: (d) => debits.push(d), recordSanctions: async (ev) => { sanctionsEvents.push(ev); return { id: sanctionsEvents.length, ...ev }; } });
const recOf = async (key) => (await cr.balanceRecords()).find((r) => r.keyId === hashKey(key).slice(0, 12));

// ---- the checkout: off is today's session, on adds the code field ----------------------
promoSwitch(false);
await cr.createCheckout(PACK, { email: "a@x.com", ip: "203.0.113.1" });
const off = creates.pop();
ok(!("allow_promotion_codes" in off), "switch off: the pack checkout carries no promotion code field");
ok(!creditsPromoCodesOn() && !creditsPage(B, true).includes(PROMO_CODE_NOTE), "switch off: the credits page says nothing about a code");
promoSwitch(true);
await cr.createCheckout(PACK, { email: "a@x.com", ip: "203.0.113.1" });
const on = creates.pop();
ok(on.allow_promotion_codes === true, "switch on: the pack checkout takes a promotion code");
const { allow_promotion_codes: _drop, ...rest } = on;
same(rest, off, "switch on: every other session parameter is the one the switch-off checkout sends");
ok(creditsPage(B, true).includes(PROMO_CODE_NOTE), "switch on: the credits page says a code is entered at checkout");
delete process.env.CREDITS_SALES;
ok(!creditsPromoCodesOn(), "switch on with credits off sale: no code is offered");
process.env.CREDITS_SALES = "on";
promoSwitch(false);

// ---- crypto (USDC) at checkout: CREDITS_CRYPTO offers it and every surface says so ----
{
  const { creditsCryptoOn, creditsPayPhrase } = await import("../src/credits-sales.js");
  const { consentPage } = await import("../src/mcp-oauth-page.js");
  const { skillMd } = await import("../src/skill-md.js");
  const ledeOf = (h) => (h.match(/<p class="(?:ml-ph-lede )?lede">([^<]*)<\/p>/) || [])[1] || "";
  const metaOf = (h) => (h.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
  const consent = () => consentPage(B, { step: "email", client: { name: "App" }, rid: "r", csrf: "c", salesOn: true, packs: [{ id: PACK, usd: CENTS / 100 }] }) + consentPage(B, { step: "approve", client: { name: "App" }, rid: "r", csrf: "c", email: "a@x.com", salesOn: true, packs: [{ id: PACK, usd: CENTS / 100 }] });
  delete process.env.CREDITS_CRYPTO;
  await cr.createCheckout(PACK, { email: "a@x.com", ip: "203.0.113.1" });
  const cOff = creates.pop();
  ok(!creditsCryptoOn() && creditsPayPhrase() === "card or another method the checkout offers", "crypto switch off: credits are bought by card or another method the checkout offers, never card alone");
  same(cOff.excluded_payment_method_types, ["crypto", "affirm", "afterpay_clearpay", "alma", "billie", "klarna", "scalapay", "sequra", "sunbit", "zip"], "crypto switch off: the pack checkout excludes the stablecoin method and the pay later methods");
  const pageOff = creditsPage(B, true);
  ok(/^Buy credits once by card or another method the checkout offers, for /.test(ledeOf(pageOff)) && / by card or another method the checkout offers, get a key/.test(metaOf(pageOff)) && !/crypto|USDC/.test(ledeOf(pageOff) + metaOf(pageOff)), "crypto switch off: the credits page says card or another method, no crypto");
  ok(/balance by card or another method the checkout offers\./.test(consent()) && />Buy by card</.test(consent()) && !/crypto/.test(consent()), "crypto switch off: the connector sign-in says card or another method, no crypto");
  ok(/new keys are sold by card or another method the checkout offers at /.test(skillMd(B, {})), "crypto switch off: SKILL.md says card or another method");
  process.env.CREDITS_CRYPTO = "on";
  await cr.createCheckout(PACK, { email: "a@x.com", ip: "203.0.113.1" });
  const cOn = creates.pop();
  ok(creditsCryptoOn() && !cOn.excluded_payment_method_types.includes("crypto"), "crypto switch on: the pack checkout offers the stablecoin method");
  same(cOn.excluded_payment_method_types, ["affirm", "afterpay_clearpay", "alma", "billie", "klarna", "scalapay", "sequra", "sunbit", "zip"], "crypto switch on: the pack checkout still excludes the pay later methods");
  const { excluded_payment_method_types: _x, ...offRest } = cOff;
  const { excluded_payment_method_types: _y, ...onRest } = cOn;
  same(onRest, offRest, "crypto switch on: every other session parameter is the one the switch-off checkout sends");
  const pageOn = creditsPage(B, true);
  ok(/^Buy credits once by card, crypto or another method the checkout offers, for /.test(ledeOf(pageOn)) && /id="credits-methods">At checkout you can use a card, crypto \(USDC, a digital dollar; you do not need any\) or another method the checkout offers\. Pay-later plans are not offered\./.test(pageOn), "crypto switch on: the credits lede says card, then crypto, and the ways-to-pay line names USDC once, explained");
  const meta = metaOf(pageOn);
  ok(/ by card, crypto \(USDC\) or another method the checkout offers, get a key/.test(meta) && meta.length <= 155, `crypto switch on: the description says card or crypto (USDC) and fits the snippet (${meta.length} characters)`);
  ok(/balance by card, crypto \(USDC\) or another method the checkout offers\./.test(consent()) && />Buy by card or crypto</.test(consent()), "crypto switch on: the connector sign-in says card or crypto");
  ok(/new keys are sold by card, crypto \(USDC\) or another method the checkout offers at /.test(skillMd(B, {})), "crypto switch on: SKILL.md says card or crypto (USDC)");
  delete process.env.CREDITS_SALES;
  ok(!creditsCryptoOn() && creditsPayPhrase() === "card or another method the checkout offers", "crypto switch on with credits off sale: nothing says crypto");
  process.env.CREDITS_SALES = "on";
  delete process.env.CREDITS_CRYPTO;
}

// ---- the refund promise names the promotion-code rule, whatever the switch ------------
// A discounted key outlives the switch that sold it, so every surface that
// states the refund of an unspent balance carries PROMO_REFUND_SENTENCE.
{
  const { PROMO_REFUND_SENTENCE } = await import("../src/credits-sales.js");
  const { termsPage } = await import("../src/terms.js");
  const { buildReceiptEmail } = await import("../src/credits-account.js");
  const { refundTermsFullDocument } = await import("../src/refund-terms-doc.js");
  const flat = (h) => String(h).replace(/<[^>]+>/g, " ").replace(/&#39;|&#x27;/g, "'").replace(/\s+/g, " ");
  ok(/in proportion to what was paid: the unspent share of the amount paid, never more\. Credits loaded free under a code have no cash value\.$/.test(PROMO_REFUND_SENTENCE), "the sentence states the paid-share cap and the free credits' lack of cash value");
  for (const on of [false, true]) {
    promoSwitch(on);
    await cr.createCheckout(PACK, { email: "a@x.com", ip: "203.0.113.1" });
    const s = creates.pop();
    const msg = s.custom_text?.submit?.message || "";
    ok(msg.includes(PROMO_REFUND_SENTENCE) && msg.length <= 1200, `switch ${on ? "on" : "off"}: the pack checkout's submit text carries the promotion-code refund rule within Stripe's 1200 characters (${msg.length})`);
    ok(JSON.stringify(s.line_items || []).includes(PROMO_REFUND_SENTENCE), `switch ${on ? "on" : "off"}: the pack's line item carries it`);
    ok(flat(creditsPage(B, true)).includes(PROMO_REFUND_SENTENCE), `switch ${on ? "on" : "off"}: the credits page carries it`);
  }
  promoSwitch(false);
  for (const sales of [true, false]) {
    if (sales) process.env.CREDITS_SALES = "on"; else delete process.env.CREDITS_SALES;
    const t = flat(termsPage(B));
    ok(t.includes(PROMO_REFUND_SENTENCE), `/terms (credits ${sales ? "on sale" : "off sale"}) carries the promotion-code refund rule`);
  }
  process.env.CREDITS_SALES = "on";
  const termsOn = flat(termsPage(B));
  ok(!/the whole unspent balance/.test(termsOn) && /unspent balance, rounded up to the cent, is refunded to the payment method that bought the key/.test(termsOn), "/terms no longer promises the whole unspent balance");
  const receipt = buildReceiptEmail({ kind: "purchase", amountUsd: 20, balanceUsd: 20, keyId: "k1", at: new Date().toISOString(), paymentIntent: "pi_1", accountUrl: `${B}/credits/account`, termsUrl: `${B}/terms`, termsVersion: "2026-12-06" });
  ok(flat(receipt.html || "").includes(PROMO_REFUND_SENTENCE) && String(receipt.text || "").includes(PROMO_REFUND_SENTENCE), "the purchase receipt carries it");
  const onReq = JSON.stringify(refundTermsFullDocument(B) || {});
  ok(onReq.includes(PROMO_REFUND_SENTENCE) && !onReq.includes("the whole unspent balance"), "the machine-readable refund terms carry it and drop \"the whole unspent balance\"");
  const { serverSource } = await import("./lib/server-source.js");
  const src = serverSource();
  ok(/refund: \{ method: "POST", url: `\$\{BASE_URL\}\/api\/credits\/refund`[^}]*promotionCode: PROMO_REFUND_SENTENCE, usdc: USDC_REFUND_SENTENCE \}/.test(src) && !/returns: "the whole unspent balance/.test(src), "/api/pricing's credits refund carries it as a field and no longer says the whole unspent balance");
}

// ---- the helpers --------------------------------------------------------------------
ok(paidCentsOf({ amount_total: 1000 }, 2000) === 1000 && paidCentsOf({ amount_total: 0 }, 2000) === 0, "paidCentsOf: the amount paid when under the price, 0 allowed");
ok(paidCentsOf({}, 2000) === 2000 && paidCentsOf({ amount_total: 2000 }, 2000) === 2000 && paidCentsOf({ amount_total: "x" }, 2000) === 2000, "paidCentsOf control: no total, the full price or junk reads the list price");
ok(promoCodeOf({ discounts: [{ promotion_code: "promo_ABC1" }] }) === "promo_ABC1" && promoCodeOf({ discounts: [{ promotion_code: { id: "promo_X" } }] }) === "promo_X", "promoCodeOf: Stripe's id, as a string or an expanded object");
ok(promoCodeOf({ discounts: [{ coupon: "co_1" }] }) === null && promoCodeOf({ discounts: [{ promotion_code: "SUMMER<script>" }] }) === null && promoCodeOf({}) === null, "promoCodeOf control: no code, or anything that is not a promotion code id, is null");

// ---- control: a purchase at list price --------------------------------------------------
const full = await cr.claim(session("cs_full"));
ok(full.status === "minted" && full.balanceUsd === CENTS / 100, "control: a purchase at list price loads the pack");
ok(loads.at(-1).priceUsd === CENTS / 100, "control: its sale is booked at the list price");
ok(!(await recOf(full.key)).payments, "control: a key bought at list price keeps the record shape it always had (no payments list)");
await cr.charge(hashKey(full.key), 1, "whois");
ok(debits.at(-1).priceUsd === 1, "control: a $1 debit on it is booked as a $1 sale");

// ---- half off ------------------------------------------------------------------------
const half = await cr.claim(session("cs_half", { total: CENTS / 2, promo: "promo_HALF" }));
ok(half.status === "minted" && half.balanceUsd === CENTS / 100, "50% off: the key loads the pack's full credits");
ok(loads.at(-1).priceUsd === CENTS / 200, `50% off: the sale is booked at the amount paid ($${CENTS / 200}), not the list price`);
const hrec = await recOf(half.key);
same(hrec.payments.map((p) => ({ cents: p.cents, creditCents: p.creditCents, promo: p.promo })), [{ cents: CENTS / 2, creditCents: CENTS, promo: "promo_HALF" }], "50% off: the payment keeps the money paid, the credits loaded and the code's id");
const redemption = (await cr.status()).promoRedemptions.find((r) => r.keyId === half.keyId);
ok(redemption && redemption.promo === "promo_HALF" && redemption.paidUsd === CENTS / 200 && redemption.creditUsd === CENTS / 100, "the operator view lists the redemption (code id, paid, credits)");
ok(!(await cr.status()).promoRedemptions.some((r) => r.keyId === full.keyId), "control: a list-price purchase is not listed as a redemption");
await cr.charge(hashKey(half.key), 2, "whois");
ok(debits.at(-1).priceUsd === 1, "50% off: a $2 debit is booked as a $1 sale (the share paid)");
// Unspent: CENTS - 200 credits; refund at the price paid for them.
const hr = await cr.requestRefund(half.key);
const sent = refunds.at(-1);
const expect = Math.ceil(((CENTS - 200) * (CENTS / 2)) / CENTS);
ok(hr.status === "refunded" && sent.payment_intent === "pi_cs_half" && sent.amount === expect, `50% off: the refund of the unspent $${(CENTS - 200) / 100} sends $${expect / 100} (prorated), got ${sent.amount}`);
ok(sent.amount <= CENTS / 2, "50% off: the refund never exceeds what was paid");

// Full unspent balance: exactly what was paid, never the list price.
const half2 = await cr.claim(session("cs_half2", { total: CENTS / 2, promo: "promo_HALF" }));
await cr.requestRefund(half2.key);
ok(refunds.at(-1).amount === CENTS / 2, `50% off, nothing spent: the refund is the $${CENTS / 200} paid, not the $${CENTS / 100} of credits`);

// A refund made at Stripe for the whole payment: every credit leaves, the key is closed.
const half3 = await cr.claim(session("cs_half3", { total: CENTS / 2, promo: "promo_HALF" }));
await cr.disableByPaymentIntent("pi_cs_half3", "refunded", { amountRefundedCents: CENTS / 4, fullyRefunded: false });
let r3 = await recOf(half3.key);
ok(r3.balanceMicro === (CENTS / 2) * 10_000 && !r3.disabled, "50% off: a quarter of the price refunded at Stripe takes half the credits (what that money bought), the key stays open");
await cr.disableByPaymentIntent("pi_cs_half3", "refunded", { amountRefundedCents: CENTS / 2, fullyRefunded: null });
r3 = await recOf(half3.key);
ok(r3.balanceMicro === 0 && r3.disabled === true, "50% off: the whole payment refunded at Stripe empties and closes the key, even when the event does not say fully refunded");
const half4 = await cr.claim(session("cs_half4", { total: CENTS / 2, promo: "promo_HALF" }));
await cr.disableByPaymentIntent("pi_cs_half4", "disputed", { disputeId: "dp_1" });
await cr.disputeClosed("pi_cs_half4", { status: "lost", amountCents: CENTS / 4 });
ok((await recOf(half4.key)).balanceMicro === (CENTS / 2) * 10_000, "50% off: a lost dispute for a quarter of the price takes the credits that money bought");

// A Stripe refund on a list-price key (control): one money cent, one credit cent.
const fullB = await cr.claim(session("cs_fullB"));
await cr.disableByPaymentIntent("pi_cs_fullB", "refunded", { amountRefundedCents: CENTS / 4, fullyRefunded: false });
ok((await recOf(fullB.key)).balanceMicro === (CENTS * 3 / 4) * 10_000, "control: a quarter refunded at Stripe on a list-price key takes a quarter of the credits");

// ---- a top-up at a discount ---------------------------------------------------------
promoSwitch(false);
const base = await cr.claim(session("cs_base", { email: "tu@x.com", total: CENTS, billing: { state: "NC", postal_code: "27601" } }));
await cr.createTopupCheckout(base.keyId, "tu@x.com", "credits-5", { ip: "203.0.113.2" });
const tuOff = creates.pop();
promoSwitch(true);
await cr.createTopupCheckout(base.keyId, "tu@x.com", "credits-5", { ip: "203.0.113.2" });
const tuOn = creates.pop();
const { allow_promotion_codes: tuFlag, ...tuRest } = tuOn;
ok(!("allow_promotion_codes" in tuOff) && tuFlag === true, "top-up checkout: a code field only with the switch on");
same(tuRest, tuOff, "top-up checkout: every other parameter is unchanged by the switch");
same(tuOff.excluded_payment_method_types, ["crypto", "affirm", "afterpay_clearpay", "alma", "billie", "klarna", "scalapay", "sequra", "sunbit", "zip"], "top-up checkout, crypto switch off: the stablecoin method and the pay later methods are excluded");
process.env.CREDITS_CRYPTO = "on";
await cr.createTopupCheckout(base.keyId, "tu@x.com", "credits-5", { ip: "203.0.113.2" });
const tuCrypto = creates.pop();
delete process.env.CREDITS_CRYPTO;
const { excluded_payment_method_types: _tuX, ...tuOffRest } = tuOff;
ok(!tuCrypto.excluded_payment_method_types.includes("crypto"), "top-up checkout, crypto switch on: the stablecoin method is offered");
same(tuCrypto.excluded_payment_method_types, ["affirm", "afterpay_clearpay", "alma", "billie", "klarna", "scalapay", "sequra", "sunbit", "zip"], "top-up checkout, crypto switch on: the pay later methods are still excluded");
{
  // Every buy now, pay later type Stripe's Checkout takes in
  // excluded_payment_method_types (API 2026-11-18) is excluded from both
  // credits checkouts; Link and cards never are.
  const { CREDITS_EXCLUDED_PAY_LATER } = await import("../src/credits-sales.js");
  const STRIPE_PAY_LATER = ["affirm", "afterpay_clearpay", "alma", "billie", "klarna", "scalapay", "sequra", "sunbit", "zip"];
  ok(STRIPE_PAY_LATER.every((t) => CREDITS_EXCLUDED_PAY_LATER.includes(t) && tuOff.excluded_payment_method_types.includes(t) && tuCrypto.excluded_payment_method_types.includes(t))
    && !CREDITS_EXCLUDED_PAY_LATER.includes("link") && !CREDITS_EXCLUDED_PAY_LATER.includes("card"), "every pay later type is excluded from the top-up checkout with the crypto switch off and on (the pack checkout reads the same list, above); link and card are not");
}
const { excluded_payment_method_types: _tuY, ...tuCryptoRest } = tuCrypto;
same({ ...tuCryptoRest, allow_promotion_codes: undefined }, { ...tuOffRest, allow_promotion_codes: undefined }, "top-up checkout, crypto switch on: every other parameter is unchanged");
// The stablecoin method is withheld where the balance's own billing location
// on record is New York (its state, or the state its ZIP code is in), and
// where the caller says so (the visitor's network location,
// src/credits-crypto-region.js). The card and every other method stay, and
// every other parameter is the one any top-up sends. Unknown billing withholds nothing.
{
  const PAY_LATER = ["affirm", "afterpay_clearpay", "alma", "billie", "klarna", "scalapay", "sequra", "sunbit", "zip"];
  const topupOf = async (keyId, email, opts = {}) => { await cr.createTopupCheckout(keyId, email, "credits-5", { ip: "203.0.113.2", ...opts }); return creates.pop(); };
  const ny = await cr.claim(session("cs_base_ny", { email: "tuny@x.com", total: CENTS }));
  const nyZip = await cr.claim(session("cs_base_nyzip", { email: "tunyzip@x.com", total: CENTS, billing: { postal_code: "11201" } }));
  const noBilling = await cr.claim(session("cs_base_nob", { email: "tunob@x.com", total: CENTS, country: null, billing: {} }));
  ok(ny.status === "minted" && nyZip.status === "minted" && noBilling.status === "minted", `the New York, ZIP-only and no-billing balances are issued (${ny.status}, ${nyZip.status}, ${noBilling.status})`);
  ok((await recOf(ny.key)).billing?.state === "NY" && (await recOf(nyZip.key)).billing?.state === "NY" && (await recOf(base.key)).billing?.state === "NC" && !(await recOf(noBilling.key)).billing, "their records hold New York (given, and from the ZIP code alone), North Carolina, and no billing location");
  process.env.CREDITS_CRYPTO = "on";
  const a = await topupOf(ny.keyId, "tuny@x.com"), b = await topupOf(nyZip.keyId, "tunyzip@x.com"), c = await topupOf(noBilling.keyId, "tunob@x.com");
  const d = await topupOf(base.keyId, "tu@x.com", { noCrypto: true }), e = await topupOf(base.keyId, "tu@x.com", { noCrypto: false });
  delete process.env.CREDITS_CRYPTO;
  same(a.excluded_payment_method_types, ["crypto", ...PAY_LATER], "top-up, crypto switch on, New York billing state on record: the stablecoin method is not offered");
  same(b.excluded_payment_method_types, ["crypto", ...PAY_LATER], "top-up, crypto switch on, a New York ZIP code on record and no state: the stablecoin method is not offered");
  same(c.excluded_payment_method_types, PAY_LATER, "control: a balance with no billing location on record is offered the stablecoin method as before");
  same(d.excluded_payment_method_types, ["crypto", ...PAY_LATER], "top-up, crypto switch on, noCrypto passed (the visitor is placed in New York): the stablecoin method is not offered");
  same(e.excluded_payment_method_types, PAY_LATER, "control: the same balance without it is offered the stablecoin method");
  const { excluded_payment_method_types: _d, ...dRest } = d;
  same({ ...dRest, allow_promotion_codes: undefined }, { ...tuCryptoRest, allow_promotion_codes: undefined }, "a withheld top-up differs from an offered one in the method list alone");
  ok(a.mode === "payment" && a.line_items[0].price_data.unit_amount === CREDIT_PACKS["credits-5"].cents && !a.excluded_payment_method_types.includes("card") && !("payment_method_types" in a), "a withheld top-up is still a checkout for the same pack, and the card is not excluded");
  // A new purchase: the caller's flag alone decides (no balance exists yet).
  process.env.CREDITS_CRYPTO = "on";
  await cr.createCheckout(PACK, { email: "nyb@x.com", ip: "203.0.113.1", noCrypto: true });
  const buyNo = creates.pop();
  await cr.createCheckout(PACK, { email: "nyb@x.com", ip: "203.0.113.1" });
  const buyYes = creates.pop();
  delete process.env.CREDITS_CRYPTO;
  same(buyNo.excluded_payment_method_types, ["crypto", ...PAY_LATER], "pack checkout, crypto switch on, noCrypto passed: the stablecoin method is not offered");
  const { excluded_payment_method_types: _n, ...buyNoRest } = buyNo;
  const { excluded_payment_method_types: _y, ...buyYesRest } = buyYes;
  same(buyNoRest, buyYesRest, "...and every other parameter is the one an offered checkout sends");
}
const T = CREDIT_PACKS["credits-5"].cents;
sessions.cs_tu = { ...sessions[session("cs_tu", { email: "tu@x.com", total: T / 5, promo: "promo_TOPUP" })], metadata: { credits_pack: "credits-5", credits_topup: base.keyId, credits_account: "tu@x.com", terms: "t" } };
const tu = await cr.claim("cs_tu");
ok(tu.status === "topped_up" && tu.balanceUsd === (CENTS + T) / 100, "top-up at 80% off: the full top-up's credits are added");
ok(loads.at(-1).priceUsd === T / 500, "top-up at 80% off: its sale is booked at the amount paid");
await cr.requestRefund(base.key);
const tuParts = refunds.slice(-2).map((r) => [r.payment_intent, r.amount]);
same(tuParts, [["pi_cs_tu", T / 5], ["pi_cs_base", CENTS]], "refund of a key with a discounted top-up: the top-up part is what it paid, the list-price purchase part is its own");

// ---- a code that takes the whole price --------------------------------------------------
const loadsBefore = loads.length;
const free = await cr.claim(session("cs_free", { total: 0, promo: "promo_FREE", free: true }));
ok(free.status === "minted" && free.balanceUsd === CENTS / 100, "100% off: a session with no payment issues the pack's credits through the claim");
ok(loads.length === loadsBefore + 1 && loads.at(-1).priceUsd === 0 && loads.at(-1).paymentIntent === null, "100% off: the sale is booked at $0 with no payment");
const again = await cr.claim("cs_free");
ok(again.status === "claimed" && loads.length === loadsBefore + 1, "100% off: the webhook delivered again (a second claim) issues nothing more and books nothing more");
const frec = await recOf(free.key);
ok(!("cardFingerprint" in frec) && !("cardDigest" in frec) && frec.payments[0].cents === 0 && frec.payments[0].creditCents === CENTS, "100% off: no instrument is recorded; the payment reads $0 paid for the pack's credits");
await cr.charge(hashKey(free.key), 3, "whois");
ok(debits.at(-1).priceUsd === 0, "100% off: a debit on it books a $0 sale");
const refundsBefore = refunds.length;
const fr = await cr.requestRefund(free.key);
ok(fr.status === "nothing_to_refund" && refunds.length === refundsBefore, "100% off: a refund request sends nothing ($0 was paid)");
ok(!(await recOf(free.key)).disabled, "100% off: the key keeps working after that request");
// A free session that is not one: no_payment_required with a total above 0 is unpaid.
session("cs_odd", { total: 500, free: true });
ok((await cr.claim("cs_odd")).status === "unpaid", "control: no_payment_required with a total above 0 issues nothing");
// A free session the checks refuse: nothing to refund, never listed as owed.
process.env.CREDITS_PERSONAL_US = "on";
const freePersonal = await cr.claim(session("cs_freep", { total: 0, promo: "promo_FREE", free: true, use: "personal" }));
ok(freePersonal.status === "not_completed" && refunds.length === refundsBefore, "100% off, personal use with no card: refused, nothing sent back");
ok(!(await cr.refusalsToRefund()).some((x) => String(x?.sessionId || x) === "cs_freep"), "...and never listed as a refund owed");
delete process.env.CREDITS_PERSONAL_US;

// ---- paid in stablecoins -----------------------------------------------------------------
const crypto = (addr) => ({ type: "crypto", crypto: { buyer_address: addr, network: "base", token_currency: "usdc" } });
// A stablecoin refund is sent only once the paying wallet is screened, so the
// sanctions list fixture is loaded wherever this suite refunds one (the
// sanctions block below also runs with it not loaded). The shared fixture,
// plus one Stellar address listed under XLM.
const STELLAR = "GFIXTURESTELLARADDRESSNOTEVM2222222222222222222222222222";
const sdnFixture = async () => (await import("node:fs")).readFileSync(new URL("./fixtures/ofac-sdn-sample.xml", import.meta.url), "utf8")
  .replace("</idList>", `<id><uid>990099</uid><idType>Digital Currency Address - XLM</idType><idNumber>${STELLAR}</idNumber></id></idList>`);
const loadSdnList = async () => {
  process.env.SANCTIONS_SCREEN_FILE = join(TMP, "screen.json");
  const S = await import("../src/sanctions-screen.js");
  const K = await import("../src/tools/sanctions-kit.js");
  const { waitUntil } = await import("./lib/wait-until.js");
  const body = await sdnFixture();
  const loaded = await S.refreshSanctionsScreen({ fetchImpl: async () => new Response(body, { status: 200, headers: { "content-type": "application/xml" } }), log: () => {} });
  // The same download feeds the payout map (src/ofac-sdn.js SHARED LOAD).
  return loaded.ok === true && await waitUntil(() => K.sanctionsStatus().payoutScreen.loaded);
};
ok(await loadSdnList(), "the sanctions list fixture loads (both sets) before the stablecoin refunds");
// A refund of a payment made in stablecoins is never sent by the server
// itself: it is owed until the operator approves it (approveRefundRequest for
// a holder's request, approveRefusalRefund for a refused purchase), and the
// approval screens the wallet again before it sends.
// `heldForApproval`: a holder's request that sent nothing and waits.
const heldForApproval = (r) => r.status === "pending" && r.awaitingApproval === true && r.awaitingUsd > 0;
// `refusalWaits`: a refused purchase whose refund waits for approval.
const refusalWaits = async (id) => (await cr.refusalsAwaitingApproval()).includes(id) && (await cr.refusalsToRefund()).includes(id);
const c1 = await cr.claim(session("cs_c1", { charge: crypto("0xAbCdEf0000000000000000000000000000000001") }));
ok(c1.status === "minted" && loads.at(-1).priceUsd === CENTS / 100, "stablecoins: a payment with no card issues the pack and books the USD paid");
const c1rec = await recOf(c1.key);
ok(/^[0-9a-f]{32}$/.test(String(c1rec.cardDigest)) && !("cardFingerprint" in c1rec) && !JSON.stringify(c1rec).toLowerCase().includes("abcdef0000"), "stablecoins: the wallet's keyed digest stands in for the card fingerprint; the address is not stored");
const c2 = await cr.claim(session("cs_c2", { charge: crypto("0xabcdef0000000000000000000000000000000001"), email: "other@x.com" }));
ok((await recOf(c2.key)).cardDigest === c1rec.cardDigest, "stablecoins: the same EVM wallet in another letter case is the same instrument (the checks match it)");
const s1 = await cr.claim(session("cs_s1", { charge: crypto("So1anaAddrCaseMatters111111111111111111111"), email: "s1@x.com" }));
const s2 = await cr.claim(session("cs_s2", { charge: crypto("so1anaaddrcasematters111111111111111111111"), email: "s2@x.com" }));
ok((await recOf(s1.key)).cardDigest !== (await recOf(s2.key)).cardDigest, "stablecoins: a non-EVM address is never case-folded");
process.env.CREDITS_PERSONAL_US = "on";
const cp = await cr.claim(session("cs_cp", { charge: crypto("0x00000000000000000000000000000000000000c9"), email: "cp@x.com" }));
ok(cp.status === "minted", "control: a business purchase in stablecoins issues with personal use on");
const cpp = await cr.claim(session("cs_cpp", { charge: crypto("0x00000000000000000000000000000000000000ca"), email: "cpp@x.com", use: "personal" }));
ok(cpp.status === "not_completed" && cpp.refunded === false && !refunds.some((r) => r.payment_intent === "pi_cs_cpp") && await refusalWaits("cs_cpp"), "stablecoins, personal use: no card issued in the US, refused; its refund is not sent by the server and waits for approval");
{
  const sent = refunds.length;
  const ap = await cr.approveRefusalRefund("cs_cpp");
  ok(ap.status === "refunded" && ap.refundedUsd === CENTS / 100 && refunds.length === sent + 1 && refunds.at(-1).payment_intent === "pi_cs_cpp" && !(await cr.refusalsToRefund()).includes("cs_cpp"), `...approved by the operator, it is refunded in full (to the paying wallet, by Stripe) and leaves the owed list (${ap.status})`);
  ok((await cr.approveRefusalRefund("cs_cpp")).status === "not_listed" && refunds.length === sent + 1, "...and a second approval finds nothing to send");
}
delete process.env.CREDITS_PERSONAL_US;
// A stablecoin payment from a wallet on the U.S. sanctions list we screen
// against issues nothing and is HELD as blocked property: no refund to that
// wallet, never listed as a refund owed, and a "blocked-payment" sanctions
// event for the blocked-property report. One from a wallet blocked by this
// server only issues nothing and is refunded. At a purchase and at a top-up;
// the address is never kept on a key.
{
  const W = await import("../src/wallet-blocklist-extra.js");
  const S = await import("../src/sanctions-screen.js");
  const K = await import("../src/tools/sanctions-kit.js");
  const { walletRefundScreen } = await import("../src/credits.js");
  ok((await sdnFixture()).includes(STELLAR), "the fixture carries a listed Stellar address");
  // From here, no list held (as a process that has not loaded one yet).
  S.__resetSanctionsScreenForTests();
  K.__resetSanctionsForTests();
  ok(K.sanctionsAddressListed("FixtureSo1anaAddressNotEvm11111111111111111").reason === "unavailable", "no address map held yet: the full screen answers unavailable (no hit, as the EVM screen)");
  const LISTED = "0xBAD0000000000000000000000000000000000001", BLOCKED = "0x00000000000000000000000000000000000000b1";
  // A refund is never sent to a wallet the screen could not read: with no
  // list loaded, the holder's refund waits for the next request (pending,
  // nothing sent) and a claim refusal's refund is held and listed owed for a
  // person, as refund-run holds one ("list not loaded"). Once the list loads,
  // an unlisted wallet is refunded and a listed one is held, as before.
  {
    ok(walletRefundScreen("0x00000000000000000000000000000000000000a7") === "unavailable" && walletRefundScreen(LISTED) === "unavailable", "no list held: the refund screen answers unavailable, never clear");
    const u = await cr.claim(session("cs_un1", { charge: crypto("0x00000000000000000000000000000000000000a7"), email: "un1@x.com" }));
    const l = await cr.claim(session("cs_un2", { charge: crypto("0x00000000000000000000000000000000000000a8"), email: "un2@x.com" }));
    ok(u.status === "minted" && l.status === "minted", `with no list held, the purchases issue (${u.status}, ${l.status})`);
    charges.pi_cs_un2.payment_method_details = crypto(LISTED); // listed by the time of the refund
    session("cs_un3", { charge: crypto("0x00000000000000000000000000000000000000a9"), email: "un3@x.com" });
    const r0 = refunds.length, e0 = sanctionsEvents.length;
    const hu = await cr.requestRefund(u.key);
    const hl = await cr.requestRefund(l.key);
    const cu = await cr._internals.refuseAndRefund("cs_un3", "pi_cs_un3", "refused-review", "fraud_warning");
    ok(hu.status === "pending" && hl.status === "pending" && refunds.length === r0 && sanctionsEvents.length === e0, `no list held: the holder's refund waits, nothing sent to either wallet, no event (${hu.status}, ${hl.status}, ${refunds.length - r0} sent)`);
    ok(cu.status === "not_completed" && cu.refunded === false && refunds.length === r0 && (await cr.refusalsToRefund()).some((x) => JSON.stringify(x).includes("cs_un3")), `no list held: a claim refusal's refund is not sent; it is held and listed owed for a person (${cu.status}, ${refunds.length - r0} sent)`);
    ok(await loadSdnList(), "the sanctions list fixture loads");
    // One set held and the other not is still no answer. The kit's whole
    // state is reset, not only its payout map: the kit adopts a shared fetch
    // only when it is newer than the one it holds, and two fixture loads can
    // fall in one millisecond, so a payout-only reset could leave the map
    // empty after the reload below.
    K.__resetSanctionsForTests();
    ok(walletRefundScreen("0x00000000000000000000000000000000000000a7") === "unavailable" && walletRefundScreen(LISTED) === "listed", "the EVM set held and the full map not: an unlisted wallet is unavailable, a listed one listed");
    ok(await loadSdnList() && walletRefundScreen("0x00000000000000000000000000000000000000a7") === "clear", "both sets held: an unlisted wallet is clear");
    const hu2 = await cr.requestRefund(u.key);
    ok(heldForApproval(hu2) && refunds.length === r0 && (await cr.refundRequestsOwed()).includes(u.keyId) && (await cr.refundApprovalsOwed()).some((x) => x.keyId === u.keyId && x.usd === CENTS / 100), `asked again with the list loaded, an unlisted wallet's refund is still not sent: it waits for approval, owed at once (${hu2.status})`);
    const hu3 = await cr.approveRefundRequest(u.keyId);
    ok(hu3.status === "refunded" && refunds.length === r0 + 1 && refunds.at(-1).payment_intent === "pi_cs_un1" && !(await cr.refundRequestsOwed()).includes(u.keyId) && !(await cr.refundApprovalsOwed()).some((x) => x.keyId === u.keyId), `control: approved with the list loaded, an unlisted wallet is refunded (${hu3.status})`);
    const hl2 = await cr.requestRefund(l.key);
    ok(hl2.status === "blocked" && refunds.length === r0 + 1 && sanctionsEvents.length === e0 + 1 && sanctionsEvents.at(-1).kind === "blocked-refund", `control: asked again with the list loaded, a listed wallet is held, nothing sent (${hl2.status})`);
    session("cs_un4", { charge: crypto("0x00000000000000000000000000000000000000aa"), email: "un4@x.com" });
    const cu2 = await cr._internals.refuseAndRefund("cs_un4", "pi_cs_un4", "refused-review", "fraud_warning");
    ok(cu2.refunded === false && !refunds.some((r) => r.payment_intent === "pi_cs_un4") && await refusalWaits("cs_un4"), `with the list loaded, a claim refusal of an unlisted wallet sends nothing: its refund waits for approval (${cu2.status})`);
    const cu2a = await cr.approveRefusalRefund("cs_un4");
    ok(cu2a.status === "refunded" && refunds.at(-1).payment_intent === "pi_cs_un4" && refunds.at(-1).metadata?.credits_refused === "approved", `control: approved with the list loaded, a claim refusal refunds an unlisted wallet (${cu2a.status})`);
    session("cs_un5", { charge: crypto(LISTED), email: "un5@x.com" });
    const r5 = refunds.length;
    const cu3 = await cr._internals.refuseAndRefund("cs_un5", "pi_cs_un5", "refused-review", "fraud_warning");
    ok(cu3.refunded === false && refunds.length === r5 && sanctionsEvents.at(-1).kind === "blocked-payment", `control: with the list loaded, a claim refusal holds a listed wallet (${cu3.status})`);
    // A stablecoin charge whose paying address cannot be read (none given, an
    // empty string, not a string, longer than any address) is no answer on
    // the refund screen either, with the list loaded: the holder's refund
    // waits and a claim refusal's refund is held and listed owed, nothing
    // sent, as refund-run holds an "address unreadable" row. A card charge and
    // a readable unlisted address are still refunded (controls).
    {
      const { chargeRefundScreen } = await import("../src/credits.js");
      const noAddr = (v) => ({ type: "crypto", crypto: { ...(v === undefined ? {} : { buyer_address: v }), network: "base", token_currency: "usdc" } });
      const UNREADABLE = [undefined, "", 12345, null, "0x" + "a".repeat(140)];
      ok(UNREADABLE.every((v) => chargeRefundScreen(noAddr(v)) === "unavailable") && chargeRefundScreen({ type: "crypto" }) === "unavailable", "list loaded: a stablecoin charge with no readable paying address screens unavailable, never clear");
      ok(chargeRefundScreen({ type: "card", card: { fingerprint: "fp_x" } }) === "clear" && chargeRefundScreen(crypto("0x00000000000000000000000000000000000000ab")) === "clear" && chargeRefundScreen(crypto(LISTED)) === "listed", "controls: a card charge and a readable unlisted address screen clear, a listed address listed");
      for (const [i, v] of UNREADABLE.entries()) {
        const id = `cs_na${i}`;
        const k = await cr.claim(session(id, { charge: crypto(`0x00000000000000000000000000000000000001${String(i).padStart(2, "0")}`), email: `na${i}@x.com` }));
        ok(k.status === "minted", `unreadable address ${i}: the purchase issues (${k.status})`);
        charges[`pi_${id}`].payment_method_details = noAddr(v); // the address is gone from the charge at refund time
        const rN = refunds.length, eN = sanctionsEvents.length;
        const h = await cr.requestRefund(k.key);
        ok(h.status === "pending" && refunds.length === rN && sanctionsEvents.length === eN && !refunds.some((r) => r.payment_intent === `pi_${id}`), `unreadable address ${i} (${JSON.stringify(v)}): the holder's refund waits, nothing sent, no event (${h.status}, ${refunds.length - rN} sent)`);
        const h2 = await cr.requestRefund(k.key);
        ok(h2.status === "pending" && refunds.length === rN, `unreadable address ${i}: asked again, still nothing sent (${h2.status})`);
        const cid = `cs_nc${i}`;
        session(cid, { charge: noAddr(v), email: `nc${i}@x.com` });
        const c = await cr._internals.refuseAndRefund(cid, `pi_${cid}`, "refused-review", "fraud_warning");
        ok(c.status === "not_completed" && c.refunded === false && refunds.length === rN && sanctionsEvents.length === eN && (await cr.refusalsToRefund()).some((x) => JSON.stringify(x).includes(cid)), `unreadable address ${i}: a claim refusal's refund is not sent; it is held and listed owed (${c.status}, ${refunds.length - rN} sent)`);
        await cr.markRefusalRefunded(cid); // a person screened it and sent it by hand
      }
      // Controls on the same paths: a card charge and a readable unlisted address are refunded.
      const kc = await cr.claim(session("cs_nacard", { email: "nacard@x.com" }));
      const hc = await cr.requestRefund(kc.key);
      ok(hc.status === "refunded" && refunds.at(-1).payment_intent === "pi_cs_nacard", `control: a card charge's holder refund is sent (${hc.status})`);
      const kw = await cr.claim(session("cs_nawal", { charge: crypto("0x00000000000000000000000000000000000000ac"), email: "nawal@x.com" }));
      const hw = await cr.requestRefund(kw.key);
      ok(heldForApproval(hw) && !refunds.some((r) => r.payment_intent === "pi_cs_nawal"), `a readable unlisted address's holder refund waits for approval (${hw.status})`);
      const hwa = await cr.approveRefundRequest(kw.keyId);
      ok(hwa.status === "refunded" && refunds.at(-1).payment_intent === "pi_cs_nawal", `control: approved, a readable unlisted address's holder refund is sent (${hwa.status})`);
      session("cs_nccard", { email: "nccard@x.com" });
      const cc = await cr._internals.refuseAndRefund("cs_nccard", "pi_cs_nccard", "refused-review", "fraud_warning");
      ok(cc.refunded === true && refunds.at(-1).payment_intent === "pi_cs_nccard", `control: a card charge's claim refusal is refunded (${cc.status})`);
      session("cs_ncwal", { charge: crypto("0x00000000000000000000000000000000000000ad"), email: "ncwal@x.com" });
      const cw = await cr._internals.refuseAndRefund("cs_ncwal", "pi_cs_ncwal", "refused-review", "fraud_warning");
      ok(cw.refunded === false && !refunds.some((r) => r.payment_intent === "pi_cs_ncwal") && await refusalWaits("cs_ncwal"), `a readable unlisted address's claim refusal waits for approval (${cw.status})`);
      const cwa = await cr.approveRefusalRefund("cs_ncwal");
      ok(cwa.status === "refunded" && refunds.at(-1).payment_intent === "pi_cs_ncwal", `control: approved, a readable unlisted address's claim refusal is refunded (${cwa.status})`);
      // An unreadable address stays unsent under an approval too: the screen comes first.
      const cna = await cr.approveRefusalRefund("cs_nc0");
      ok(cna.status === "not_listed", `an unreadable-address refusal a person already marked is not on the list (${cna.status})`);
    }
    await cr.markRefusalRefunded("cs_un3"); // a person screened it and sent it by hand
  }
  const refundsBeforeListed = refunds.length, eventsBefore = sanctionsEvents.length;
  const listed = await cr.claim(session("cs_sdn", { charge: crypto(LISTED), email: "sdn@x.com" }));
  const keysAfterListed = (await cr.balanceRecords()).length;
  ok(listed.status === "not_completed" && !listed.key && listed.refunded === false && refunds.length === refundsBeforeListed && !refunds.some((r) => r.payment_intent === "pi_cs_sdn"), `stablecoins: a wallet on the sanctions list buys nothing and is NOT refunded (held as blocked property) (${listed.status}, refunded ${listed.refunded})`);
  const ev = sanctionsEvents[eventsBefore];
  ok(sanctionsEvents.length === eventsBefore + 1 && ev.kind === "blocked-payment" && ev.address === LISTED.toLowerCase() && ev.amountUsd === CENTS / 100 && ev.network === "base" && ev.asset === "usdc", `...a blocked-payment sanctions event records the listed address and the amount (${JSON.stringify(ev)})`);
  ok(!(await cr.refusalsToRefund()).some((x) => String(x?.sessionId || x) === "cs_sdn") && (await cr.refundsOwedWord(0)) === "ok", "...and the held payment is never listed as a refund owed");
  const listedAgain = await cr.claim("cs_sdn");
  ok(listedAgain.status === "not_completed" && listedAgain.refunded === false && refunds.length === refundsBeforeListed && sanctionsEvents.length === eventsBefore + 1, "...a second claim answers the same, refunds nothing and records no second event");
  // The sanctions hold comes before a refusal that would refund (a fraud warning, the daily limit).
  {
    const { SANCTIONS_EVENT_KINDS } = await import("../src/sanctions-events.js");
    ok(SANCTIONS_EVENT_KINDS["blocked-payment"] === "blocked" && SANCTIONS_EVENT_KINDS["region-checkout"] === "rejected", "the events are filed on the blocked-property and rejected-transaction reports");
  }
  W.addBlockedWallet(BLOCKED);
  const blocked = await cr.claim(session("cs_blk", { charge: crypto(BLOCKED), email: "blk@x.com" }));
  ok(blocked.status === "not_completed" && !blocked.key && blocked.refunded === false && !refunds.some((r) => r.payment_intent === "pi_cs_blk") && await refusalWaits("cs_blk") && (await cr.balanceRecords()).length === keysAfterListed && sanctionsEvents.length === eventsBefore + 1, `a wallet this server blocked (not listed) buys nothing and records no sanctions event; its refund waits for approval (${blocked.status})`);
  const blockedAp = await cr.approveRefusalRefund("cs_blk");
  ok(blockedAp.status === "refunded" && refunds.at(-1).payment_intent === "pi_cs_blk" && sanctionsEvents.length === eventsBefore + 1, `control: approved, it is refunded in full, with no sanctions event (${blockedAp.status})`);
  const clean = await cr.claim(session("cs_cln", { charge: crypto("0x00000000000000000000000000000000000000b2"), email: "cln@x.com" }));
  ok(clean.status === "minted", "control: another wallet with the list loaded and a block in place issues the pack");
  const cleanRec = await recOf(clean.key);
  const top = await cr.claim(session("cs_blkt", { charge: crypto(BLOCKED), email: "cln@x.com", meta: { credits_topup: cleanRec.keyId, credits_account: "cln@x.com" } }));
  ok(top.status === "not_completed" && top.refunded === false && !refunds.some((r) => r.payment_intent === "pi_cs_blkt") && await refusalWaits("cs_blkt") && (await recOf(clean.key)).balanceMicro === cleanRec.balanceMicro, `stablecoins: a top-up paid from a blocked wallet adds nothing; its refund waits for approval (${top.status})`);
  const topAp = await cr.approveRefusalRefund("cs_blkt");
  ok(topAp.status === "refunded" && refunds.at(-1).payment_intent === "pi_cs_blkt" && (await recOf(clean.key)).balanceMicro === cleanRec.balanceMicro, `...approved, it is refunded and still adds nothing (${topAp.status})`);
  const rBefore = refunds.length;
  const topListed = await cr.claim(session("cs_sdnt", { charge: crypto(LISTED), email: "cln@x.com", meta: { credits_topup: cleanRec.keyId, credits_account: "cln@x.com" } }));
  ok(topListed.status === "not_completed" && topListed.refunded === false && refunds.length === rBefore && (await recOf(clean.key)).balanceMicro === cleanRec.balanceMicro && sanctionsEvents.at(-1).kind === "blocked-payment" && /top-up/.test(sanctionsEvents.at(-1).route), `stablecoins: a top-up paid from a listed wallet adds nothing, is held (not refunded) and records the event (${topListed.status})`);
  ok(!JSON.stringify(await cr.balanceRecords()).toLowerCase().includes(BLOCKED.slice(2, 30)) && !JSON.stringify(await cr.balanceRecords()).toLowerCase().includes("bad000000"), "the screened addresses are never stored");
  // Every address format is screened, not only EVM: a listed Solana or
  // Stellar wallet is held as blocked property the same way (nothing issued,
  // no refund, a blocked-payment event with the address as given). A base58
  // address matches only exactly: the listed one in another letter case is
  // another wallet and issues.
  const SOL = "FixtureSo1anaAddressNotEvm11111111111111111";
  for (const [id, addr, label] of [["cs_sdn_sol", SOL, "Solana"], ["cs_sdn_xlm", STELLAR, "Stellar"]]) {
    const r0 = refunds.length, e0 = sanctionsEvents.length, k0 = (await cr.balanceRecords()).length;
    const r = await cr.claim(session(id, { charge: { type: "crypto", crypto: { buyer_address: addr, network: label.toLowerCase(), token_currency: "usdc" } }, email: `${id}@x.com` }));
    const e = sanctionsEvents[e0];
    ok(r.status === "not_completed" && !r.key && r.refunded === false && refunds.length === r0 && (await cr.balanceRecords()).length === k0, `stablecoins: a listed ${label} wallet buys nothing and is NOT refunded (${r.status}, refunded ${r.refunded})`);
    ok(sanctionsEvents.length === e0 + 1 && e?.kind === "blocked-payment" && e.address === addr && e.network === label.toLowerCase(), `...its blocked-payment event records the ${label} address exactly as given (${JSON.stringify(e)})`);
    ok(!(await cr.refusalsToRefund()).some((x) => String(x?.sessionId || x) === id), `...and the held ${label} payment is never listed as a refund owed`);
  }
  const evmAgain = await cr.claim(session("cs_sdn_evm2", { charge: crypto("0xbad0000000000000000000000000000000000003"), email: "evm2@x.com" }));
  ok(evmAgain.status === "not_completed" && evmAgain.refunded === false && sanctionsEvents.at(-1).address === "0xbad0000000000000000000000000000000000003", "control: a listed EVM address in another letter case is still held");
  const solClean = await cr.claim(session("cs_sol_ok", { charge: { type: "crypto", crypto: { buyer_address: "So1anaUnlistedWa11et1111111111111111111111", network: "solana", token_currency: "usdc" } }, email: "solok@x.com" }));
  ok(solClean.status === "minted", `control: an unlisted Solana wallet issues the pack (${solClean.status})`);
  const e1 = sanctionsEvents.length;
  const solCase = await cr.claim(session("cs_sol_case", { charge: { type: "crypto", crypto: { buyer_address: SOL.toLowerCase(), network: "solana", token_currency: "usdc" } }, email: "solcase@x.com" }));
  ok(solCase.status === "minted" && sanctionsEvents.length === e1, `control: the listed Solana address in another letter case is not matched (base58 is never case-folded) (${solCase.status})`);
  // A refund is screened again at the send: a wallet that paid while clean
  // and is listed by the time of the refund is held as blocked property on
  // every refund path (the holder's request, the wind-down, an approved fraud
  // review): nothing sent, never listed owed, one blocked-refund event.
  {
    const later = async (id) => {
      const c = await cr.claim(session(id, { charge: crypto(`0x${id.replace(/[^0-9a-f]/g, "").padStart(40, "0").slice(-40)}`), email: `${id}@x.com` }));
      ok(c.status === "minted", `${id}: an unlisted wallet buys the pack (${c.status})`);
      // The wallet is on the list now (the charge is read again at the refund).
      charges[`pi_${id}`].payment_method_details = crypto(LISTED);
      return c;
    };
    const held = async (label, run, keyId, rerun = run) => {
      const r0 = refunds.length, e0 = sanctionsEvents.length;
      const r = await run();
      const ev = sanctionsEvents[e0];
      ok(r.status === "blocked" && r.heldUsd === CENTS / 100 && refunds.length === r0, `${label}: a wallet listed since the purchase is not refunded; held as blocked property (${r.status})`);
      ok(sanctionsEvents.length === e0 + 1 && ev?.kind === "blocked-refund" && ev.address === LISTED.toLowerCase() && ev.amountUsd === CENTS / 100 && ev.network === "base", `${label}: one blocked-refund sanctions event names the listed wallet and the amount (${JSON.stringify(ev)})`);
      ok(!(await cr.refundRequestsOwed()).includes(keyId), `${label}: the held refund is never listed owed`);
      const again = await rerun();
      ok(again.status === "blocked" && refunds.length === r0 && sanctionsEvents.length === e0 + 1, `${label}: asking again sends nothing and records no second event (${again.status})`);
    };
    const a = await later("cs_ra1");
    await held("holder's request", () => cr.requestRefund(a.key), a.keyId);
    const b = await later("cs_rb2");
    await held("wind-down", () => cr.windDownRefund(b.keyId), b.keyId);
    const c = await later("cs_rc3");
    process.env.CREDITS_EFW_AUTO_REFUND = "off";
    const fw = await cr.fraudWarning("pi_cs_rc3");
    delete process.env.CREDITS_EFW_AUTO_REFUND;
    ok(fw.owed === true, `a fraud warning leaves the refund owed for approval (${fw.status})`);
    await held("approved fraud review", () => cr.approveFraudRefund(c.keyId), c.keyId, () => cr.requestRefund(c.key));
    ok((await cr.fraudReviews()).find((x) => x.keyId === c.keyId)?.state === "blocked", "the fraud review is closed as blocked");
    // Control: the same path with an unlisted wallet refunds as before.
    const d = await cr.claim(session("cs_rd4", { charge: crypto("0x00000000000000000000000000000000000000d4"), email: "rd4@x.com" }));
    const r0 = refunds.length, e0 = sanctionsEvents.length;
    const dr = await cr.requestRefund(d.key);
    ok(heldForApproval(dr) && refunds.length === r0 && sanctionsEvents.length === e0, `an unlisted wallet's holder refund waits for approval, with no event (${dr.status})`);
    const dra = await cr.approveRefundRequest(d.keyId);
    ok(dra.status === "refunded" && refunds.length === r0 + 1 && refunds.at(-1).payment_intent === "pi_cs_rd4" && sanctionsEvents.length === e0, `control: approved, an unlisted wallet is refunded, with no event (${dra.status})`);
    const e = await cr.claim(session("cs_re5", { charge: crypto("0x00000000000000000000000000000000000000e5"), email: "re5@x.com" }));
    const wd = await cr.windDownRefund(e.keyId);
    ok(wd.status === "refunded" && refunds.at(-1).payment_intent === "pi_cs_re5", `control: the wind-down pass, which the operator runs, refunds an unlisted wallet (${wd.status})`);
  }
  // The claim path's refusals that refund (the region, limit, fraud-warning
  // and screen refusals, all through refuseAndRefund) screen the paying
  // wallet at the refund, as the refund paths do: the claim's own read may
  // have failed, so no wallet was screened then. A listed wallet is held as
  // blocked property; a payment that still cannot be read sends nothing and
  // is listed owed for a person to screen and send.
  {
    const refuse = (id) => cr._internals.refuseAndRefund(id, `pi_${id}`, "refused-review", "fraud_warning");
    session("cs_rs1", { charge: crypto(LISTED), email: "rl1@x.com" });
    const r0 = refunds.length, e0 = sanctionsEvents.length;
    const rl = await refuse("cs_rs1");
    ok(rl.status === "not_completed" && rl.refunded === false && refunds.length === r0 && sanctionsEvents.length === e0 + 1 && sanctionsEvents.at(-1).kind === "blocked-payment" && sanctionsEvents.at(-1).address === LISTED.toLowerCase(),
      `a claim refusal screens the wallet at the refund: a listed one is held, nothing sent, one event (${rl.status}, ${refunds.length - r0} sent)`);
    ok(!(await cr.refusalsToRefund()).some((x) => JSON.stringify(x).includes("cs_rs1")), "...and it is never listed as a refund owed");
    // Fail closed: the "blocked" outcome cannot be written (an injected store
    // error on every try). Nothing is sent, and the row is never listed owed,
    // even after a pending row would be (a day later).
    session("cs_rs5", { charge: crypto(LISTED), email: "rs5@x.com" });
    cr._internals.failNextRefusalWrites(3);
    const r5 = refunds.length;
    const held5 = await refuse("cs_rs5");
    cr._internals.failNextRefusalWrites(0);
    const realNow = Date.now;
    Date.now = () => realNow() + 24 * 3600 * 1000;
    const owedLater = await cr.refusalsToRefund();
    Date.now = realNow;
    // Two failed writes then one that lands: the outcome is written (the row
    // reads blocked, so no local-only hold is needed) and nothing is sent.
    session("cs_rs8", { charge: crypto(LISTED), email: "rs8@x.com" });
    cr._internals.failNextRefusalWrites(2);
    const r8 = refunds.length;
    const held8 = await refuse("cs_rs8");
    cr._internals.failNextRefusalWrites(0);
    const rowOf = async (id) => (await import("node:fs")).readFileSync(join(TMP, "credits", "_sessions.json"), "utf8").match(new RegExp(`"${id}":"([^"]*)"`))?.[1] || "";
    ok(held8.refunded === false && refunds.length === r8 && /:blocked$/.test(await rowOf("cs_rs8")) && !cr._internals.heldLocally("cs_rs8"), `a write that fails twice and then lands is written blocked, with no local-only hold (${await rowOf("cs_rs8")})`);
    ok(cr._internals.heldLocally("cs_rs5") && !/:blocked$/.test(await rowOf("cs_rs5")), "three failed writes hold the session locally, its row not written");
    ok(held5.refunded === false && refunds.length === r5 && !owedLater.includes("cs_rs5"), `a held refusal whose blocked outcome cannot be written sends nothing and is never listed owed, even a day later (${owedLater.includes("cs_rs5")})`);
    // Durable: the same, written through the real sanctions-event store, then
    // a restart (a fresh credits instance over the same store, the events
    // module re-read from its file): the row is still never listed owed,
    // because its sanctions event names the session.
    {
      const SE = await import("../src/sanctions-events.js");
      process.env.SANCTIONS_EVENTS_FILE = join(TMP, "sanctions-events.jsonl");
      SE.__resetSanctionsEventsForTests();
      const crA = createCredits({ stripe, baseUrl: B, storeDir: join(TMP, "credits"), log: () => {}, onLoad: () => {}, onDebit: () => {} });
      session("cs_rs6", { charge: crypto(LISTED), email: "rs6@x.com" });
      crA._internals.failNextRefusalWrites(3);
      const r6 = refunds.length;
      const held6 = await crA._internals.refuseAndRefund("cs_rs6", "pi_cs_rs6", "refused-review", "fraud_warning");
      crA._internals.failNextRefusalWrites(0);
      await SE.flushSanctionsEvents();
      SE.__resetSanctionsEventsForTests();
      const crB = createCredits({ stripe, baseUrl: B, storeDir: join(TMP, "credits"), log: () => {}, onLoad: () => {}, onDebit: () => {} });
      const realNow2 = Date.now;
      Date.now = () => realNow2() + 24 * 3600 * 1000;
      const owedAfterRestart = await crB.refusalsToRefund();
      Date.now = realNow2;
      ok(held6.refunded === false && refunds.length === r6 && !owedAfterRestart.includes("cs_rs6") && (await SE.sanctionsEventPaymentRefs({ kind: "blocked-payment", via: "credits-refusal" })).has("cs_rs6"),
        `after a restart the held refusal is still not listed owed: its sanctions event names the session (${owedAfterRestart.includes("cs_rs6")})`);
      // Control: a pending refusal with no such event is listed owed a day later.
      await crB._internals.refuseSession("cs_rs7", "refused-review");
      Date.now = () => realNow2() + 24 * 3600 * 1000;
      const owedControl = await crB.refusalsToRefund();
      Date.now = realNow2;
      ok(owedControl.includes("cs_rs7"), "control: a pending refusal with no sanctions event is listed owed after its grace");
      // Fail closed: when the events cannot be read the list answers nothing
      // (an error), never a list made from this process's holds alone.
      const crC = createCredits({ stripe, baseUrl: B, storeDir: join(TMP, "credits"), log: () => {}, onLoad: () => {}, onDebit: () => {}, heldRefusalRefs: async () => { throw new Error("injected read failure"); } });
      let listed = null, err = null;
      Date.now = () => realNow2() + 24 * 3600 * 1000;
      try { listed = await crC.refusalsToRefund(); } catch (e) { err = e; }
      const word = await crC.refundsOwedWord(0).catch(() => "unread");
      Date.now = realNow2;
      ok(listed === null && err?.statusCode === 503 && err.incomplete === true && word === "unread", `with the held-refusal events unreadable the owed list answers an error, never a partial list (${err?.statusCode}, ${listed === null ? "no list" : listed.length})`);
      delete process.env.SANCTIONS_EVENTS_FILE;
      SE.__resetSanctionsEventsForTests();
    }
    session("cs_rs2", { charge: crypto("0x00000000000000000000000000000000000000f2"), email: "ru2@x.com" });
    readFails.pi_cs_rs2 = 5;
    const r1 = refunds.length;
    const ru = await refuse("cs_rs2");
    readFails.pi_cs_rs2 = 0;
    ok(ru.status === "not_completed" && ru.refunded === false && refunds.length === r1 && (await cr.refusalsToRefund()).some((x) => JSON.stringify(x).includes("cs_rs2")),
      `a payment that cannot be read to screen its wallet is not refunded at a claim refusal; it is held and listed owed for a person (${ru.status}, ${refunds.length - r1} sent)`);
    session("cs_rs3", { charge: crypto("0x00000000000000000000000000000000000000f3"), email: "rs3@x.com" });
    const rc = await refuse("cs_rs3");
    ok(rc.refunded === false && !refunds.some((r) => r.payment_intent === "pi_cs_rs3") && await refusalWaits("cs_rs3"), `a readable, unlisted wallet's refusal waits for approval (${rc.status})`);
    const rca = await cr.approveRefusalRefund("cs_rs3");
    ok(rca.status === "refunded" && refunds.at(-1)?.payment_intent === "pi_cs_rs3", `control: approved, a readable, unlisted wallet is refunded (${rca.status})`);
    // The refusal whose payment could not be read at the claim (cs_rs2) is
    // owed as before; approved once the read works, it is screened and sent.
    ok(!(await cr.refusalsAwaitingApproval()).includes("cs_rs2"), "a refusal whose payment could not be read is owed as failed, not as awaiting approval");
    readFails.pi_cs_rs2 = 5;
    const rsU = refunds.length;
    const ru0 = await cr.approveRefusalRefund("cs_rs2");
    readFails.pi_cs_rs2 = 0;
    ok(ru0.status === "unread" && refunds.length === rsU && (await cr.refusalsToRefund()).includes("cs_rs2"), `approved while its payment still cannot be read, nothing is sent and it stays owed (${ru0.status})`);
    const ru1 = await cr.approveRefusalRefund("cs_rs2");
    ok(ru1.status === "refunded" && refunds.length === rsU + 1 && refunds.at(-1).payment_intent === "pi_cs_rs2" && !(await cr.refusalsToRefund()).includes("cs_rs2"), `approved once the read works, it is screened and sent (${ru1.status})`);
  }
  // A refund request whose payment cannot be read sends nothing (it is never
  // sent unscreened) and waits; asked again once the read works, it is sent.
  {
    const k = await cr.claim(session("cs_rr4", { charge: crypto("0x00000000000000000000000000000000000000f4"), email: "rr4@x.com" }));
    readFails.pi_cs_rr4 = 1;
    const r0 = refunds.length;
    const first = await cr.requestRefund(k.key);
    ok(first.status === "pending" && refunds.length === r0, `the first refund request, whose payment read fails, sends nothing (${first.status}, ${refunds.length - r0} sent)`);
    const again = await cr.requestRefund(k.key);
    ok(heldForApproval(again) && refunds.length === r0, `asked again with the read working, it is screened and waits for approval (${again.status})`);
    const approved = await cr.approveRefundRequest(k.keyId);
    ok(approved.status === "refunded" && refunds.length === r0 + 1 && refunds.at(-1).payment_intent === "pi_cs_rr4", `approved, it is sent (${approved.status})`);
  }

  W.__resetRuntimeBlockedWallets();
  S.__resetSanctionsScreenForTests();
  K.__resetSanctionsForTests();
}
ok(await loadSdnList(), "the sanctions list fixture loads again for the stablecoin refunds below");
// A delayed payment still processing (the checkout completed, the payment has
// not landed): the claim answers processing and issues nothing; once the
// payment lands the same claim issues the key. An open unpaid session is unpaid.
{
  session("cs_proc", { charge: crypto("0x00000000000000000000000000000000000000d1"), email: "proc@x.com" });
  Object.assign(sessions.cs_proc, { status: "complete", payment_status: "unpaid" });
  const keysBefore = (await cr.balanceRecords()).length;
  const p1 = await cr.claim("cs_proc");
  ok(p1.status === "processing" && (await cr.balanceRecords()).length === keysBefore, `a completed checkout whose payment is processing answers processing and issues nothing (${p1.status})`);
  sessions.cs_proc.payment_status = "paid";
  const p2 = await cr.claim("cs_proc");
  ok(p2.status === "minted", `the same claim issues the key once the payment lands (${p2.status})`);
  session("cs_open", { email: "open@x.com" });
  Object.assign(sessions.cs_open, { status: "open", payment_status: "unpaid" });
  ok((await cr.claim("cs_open")).status === "unpaid", "control: an open session with no payment made reads unpaid");
  const { readFileSync: rf } = await import("node:fs");
  const thanks = rf(new URL("../assets/js/credits-thanks.js", import.meta.url), "utf8");
  const procLine = thanks.split("\n").find((l) => /s\.status === "processing"/.test(l)) || "";
  ok(/Payment processing/.test(procLine) && /setTimeout\(claim, \d+\)/.test(procLine) && !/Start over/.test(procLine), "the credits thanks page shows Payment processing and checks again");
}
// A stablecoin purchase bought at a discount: the refund is capped at what was paid.
const cd = await cr.claim(session("cs_cd", { total: CENTS / 2, promo: "promo_HALF", charge: crypto("0x00000000000000000000000000000000000000cd"), email: "cd@x.com" }));
{
  const before = refunds.length;
  const held = await cr.requestRefund(cd.key);
  ok(heldForApproval(held) && held.awaitingUsd === CENTS / 200 && refunds.length === before, `stablecoins at 50% off: the holder's request waits for approval, for the amount paid (${held.awaitingUsd})`);
  await cr.approveRefundRequest(cd.keyId);
}
ok(refunds.at(-1).payment_intent === "pi_cs_cd" && refunds.at(-1).amount === CENTS / 2, "stablecoins at 50% off: the refund is the amount paid");
// A refund Stripe will not send: answered pending and listed owed for a person, never silent.
const cf = await cr.claim(session("cs_cf", { charge: crypto("0x00000000000000000000000000000000000000cf"), email: "cf@x.com" }));
ok(heldForApproval(await cr.requestRefund(cf.key)), "the holder's request waits for approval first");
refundFails = true;
const cfr = await cr.approveRefundRequest(cf.keyId);
refundFails = false;
ok(cfr.status === "pending" && cfr.awaitingApproval !== true, "an approved refund Stripe refuses to send answers pending, not refunded");
ok((await cr.refundRequestsOwed()).includes(cf.keyId), "...and is listed owed for a person to refund by hand");
// The send failed, so the next request from the holder is held again: every
// send of a stablecoin refund is one the operator approved.
{
  const before = refunds.length;
  const heldAgain = await cr.requestRefund(cf.key);
  ok(heldForApproval(heldAgain) && refunds.length === before, `after a failed send, the holder asking again sends nothing: it waits for approval again (${heldAgain.status})`);
  const sent = await cr.approveRefundRequest(cf.keyId);
  ok(sent.status === "refunded" && refunds.length === before + 1 && refunds.at(-1).payment_intent === "pi_cs_cf" && (await cr.refundsOwedWord(0)) === "ok", `approved again with Stripe taking it, it is sent and nothing is owed (${sent.status})`);
}

// ---- every module that says how credits are bought says it through the switch ----
{
  const { readFileSync: rd } = await import("node:fs");
  const { CREDIT_COPY_MODULES, typedCreditPayLines } = await import("./lib/credits-pay-wording.js");
  const root = new URL("../", import.meta.url);
  for (const rel of CREDIT_COPY_MODULES) {
    const hits = typedCreditPayLines(rd(new URL(rel, root), "utf8"));
    ok(hits.length === 0, `${rel}: no typed "by card" credits phrase${hits.length ? ` (${hits.map((h) => `${h.line}: ${h.text}`).join(" | ")})` : ""}`);
  }
  // Controls: the rule reads the phrases this batch moved behind the switch, and passes the switch's own words and card reports.
  for (const typed of ["which pays from prepaid credits bought by card after an email sign-in", "<li><strong>Credits by card.</strong>", "buy <a href=\"/credits\">card credits</a>", "No wallet? Pay by card: connect", "credits · pay by card, no wallet", "It can be paid **by card**, through a prepaid credits key", "## 1. Get a credits key (card, two minutes)", 'lede.textContent = "Sign in with your email, then pay by card.";', 'h("p", { text: "The whole unspent balance goes back to the card that paid, with no fee." })', 'window.confirm("Refund the unspent balance to your card and close this balance?")', "credits key pays also carries `cardCredits`: the URL of the page that sells them by card. A", "| Prepaid balance by card | credits (hold at authorize, debit on a final 200) | sales off |", "pending: (r) => `The refund is recorded and the balance is closed, but the card refund has not gone through yet.`"]) {
    ok(typedCreditPayLines(typed).length === 1, `control: the rule reads a typed phrase ("${typed.slice(0, 50)}")`);
  }
  // The headings and sentences that typed the card where the switch decides.
  for (const typed of ["<h2 ${H2}>${viaCredits ? `Add Agent402 and pay by card` : \"Add Agent402 to your app\"}</h2>", "<h1>${salesEnabled ? `One card, <em>500+ tools.</em>` : \"x\"}</h1>", "href=\"/credits\" style=\"color:var(--ink);\">card credits</a>", "Free tools need nothing more; paid ones are paid from card credits after you sign in to the connector.", "no customer key or crypto balance is held; prepaid card credits are a held balance, stated plainly", "Prepaid card credits (${creditsSalesEnabled() ? \"sold at /credits\" : \"x\"}) are the one prepaid balance", "description: `Prepaid card credits key (Authorization: Bearer a402_<key>)"]) {
    ok(typedCreditPayLines(typed).length === 1, `control: the rule reads a typed card phrase ("${typed.slice(0, 60)}")`);
  }
  for (const fine of ["prepaid credits bought by ${creditsPayPhrase()} after", "<li><strong>Reports by card.</strong>", "buy a finished report by card", "// card credits in a comment", "<h2 ${H2}>${viaCredits ? `Add Agent402 and pay by ${creditsPayShort()}` : \"x\"}</h2>", "<h1>${salesEnabled ? `One ${creditsCryptoOn() ? \"balance\" : \"card\"}, <em>500+ tools.</em>` : \"x\"}</h1>", "<h2>Reports you pay for by card</h2>"]) {
    ok(typedCreditPayLines(fine).length === 0, `control: the rule passes "${fine.slice(0, 50)}"`);
  }
  // With the switch on, the moved sentences name crypto.
  process.env.CREDITS_CRYPTO = "on";
  const { creditsPayPhrase: cp, creditsPayShort: cs } = await import("../src/credits-sales.js");
  ok(cp() === "card, crypto (USDC) or another method the checkout offers" && cs() === "card or crypto" && cp({ noCrypto: true }) === "card or another method the checkout offers" && cs({ noCrypto: true }) === "card", "crypto switch on: the long and short purchase phrases both name crypto");
  delete process.env.CREDITS_CRYPTO;
  ok(cp() === "card or another method the checkout offers" && cs() === "card", "crypto switch off: the long phrase names card and the other checkout methods, the short one card");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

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
const session = (id, { total = CENTS, promo = null, use = "business", country = "US", charge = null, free = false, email = `${id}@x.com`, meta = {} } = {}) => {
  const pi = free ? null : `pi_${id}`;
  if (pi) charges[pi] = { amount: total, amount_refunded: 0, payment_method_details: charge || { type: "card", card: { fingerprint: `fp_${id}`, country: "US" } } };
  sessions[id] = { id, mode: "payment", payment_status: free ? "no_payment_required" : "paid", amount_total: total, payment_intent: pi, customer: `cus_${id}`, ...(promo ? { discounts: [{ coupon: "co_1", promotion_code: promo }] } : {}), customer_details: { email, address: { country, state: "NY", postal_code: "10001" } }, custom_fields: [{ key: "use", dropdown: { value: use } }, { key: "terms", dropdown: { value: "agreed" } }], metadata: { credits_pack: PACK, terms: "t", ...meta } };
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
  const ledeOf = (h) => (h.match(/<p class="lede">([^<]*)<\/p>/) || [])[1] || "";
  const metaOf = (h) => (h.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
  const consent = () => consentPage(B, { step: "email", client: { name: "App" }, rid: "r", csrf: "c", salesOn: true, packs: [{ id: PACK, usd: CENTS / 100 }] }) + consentPage(B, { step: "approve", client: { name: "App" }, rid: "r", csrf: "c", email: "a@x.com", salesOn: true, packs: [{ id: PACK, usd: CENTS / 100 }] });
  delete process.env.CREDITS_CRYPTO;
  await cr.createCheckout(PACK, { email: "a@x.com", ip: "203.0.113.1" });
  const cOff = creates.pop();
  ok(!creditsCryptoOn() && creditsPayPhrase() === "card", "crypto switch off: credits are bought by card");
  same(cOff.excluded_payment_method_types, ["crypto", "affirm", "afterpay_clearpay", "alma", "billie", "klarna", "scalapay", "sequra", "sunbit", "zip"], "crypto switch off: the pack checkout excludes the stablecoin method and the pay later methods");
  const pageOff = creditsPage(B, true);
  ok(/^Buy credits once by card and get a key/.test(ledeOf(pageOff)) && / by card, get a key/.test(metaOf(pageOff)) && !/crypto|USDC/.test(ledeOf(pageOff) + metaOf(pageOff)), "crypto switch off: the credits page says card only");
  ok(/balance by card\./.test(consent()) && />Buy by card</.test(consent()) && !/crypto/.test(consent()), "crypto switch off: the connector sign-in says card only");
  ok(/new keys are sold by card at /.test(skillMd(B, {})), "crypto switch off: SKILL.md says card");
  process.env.CREDITS_CRYPTO = "on";
  await cr.createCheckout(PACK, { email: "a@x.com", ip: "203.0.113.1" });
  const cOn = creates.pop();
  ok(creditsCryptoOn() && !cOn.excluded_payment_method_types.includes("crypto"), "crypto switch on: the pack checkout offers the stablecoin method");
  same(cOn.excluded_payment_method_types, ["affirm", "afterpay_clearpay", "alma", "billie", "klarna", "scalapay", "sequra", "sunbit", "zip"], "crypto switch on: the pack checkout still excludes the pay later methods");
  const { excluded_payment_method_types: _x, ...offRest } = cOff;
  const { excluded_payment_method_types: _y, ...onRest } = cOn;
  same(onRest, offRest, "crypto switch on: every other session parameter is the one the switch-off checkout sends");
  const pageOn = creditsPage(B, true);
  ok(/^Buy credits once by card or crypto \(USDC\) and get a key/.test(ledeOf(pageOn)), "crypto switch on: the credits lede says card or crypto (USDC)");
  const meta = metaOf(pageOn);
  ok(/ by card or crypto \(USDC\), get a key/.test(meta) && meta.length <= 155, `crypto switch on: the description says card or crypto (USDC) and fits the snippet (${meta.length} characters)`);
  ok(/balance by card or crypto \(USDC\)\./.test(consent()) && />Buy by card or crypto</.test(consent()), "crypto switch on: the connector sign-in says card or crypto");
  ok(/new keys are sold by card or crypto \(USDC\) at /.test(skillMd(B, {})), "crypto switch on: SKILL.md says card or crypto (USDC)");
  delete process.env.CREDITS_SALES;
  ok(!creditsCryptoOn() && creditsPayPhrase() === "card", "crypto switch on with credits off sale: nothing says crypto");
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
  ok(/refund: \{ method: "POST", url: `\$\{BASE_URL\}\/api\/credits\/refund`[^}]*promotionCode: PROMO_REFUND_SENTENCE \}/.test(src) && !/returns: "the whole unspent balance/.test(src), "/api/pricing's credits refund carries it as a field and no longer says the whole unspent balance");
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
const base = await cr.claim(session("cs_base", { email: "tu@x.com", total: CENTS }));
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

import { creditsGuards, creditsGuardsReady } from "./credits-guards.js";
import { legalSwitchDate, legalSwitchDay, legalSwitchMoment } from "./legal-switch-days.js";
import { formInboxDataServed, FORM_INBOX_TERMS_DATE } from "./form-inbox-switch.js";
import { requestBoardLegalDate, boardTermsShown } from "./request-board-legal.js";
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";
import { windDownOn } from "./wind-down.js";
import { sanctionedCountries, PROGRAM_COUNTRIES } from "./sanctioned-regions.js";
import { MALFORMED_KEY_MESSAGE } from "./credits-key-intake.js";
import { stateDbEnabled } from "./state-db.js";
import { creditsSetupNeeds } from "./card-setup.js";
import { isHostedService } from "./operator-identity.js";
import { a2aEnabled, A2A_LEGAL_DATE } from "./a2a-switch.js";
import { heldCents } from "./held-cents.js";

// The sentence every surface that says credits never expire carries beside it
// (scripts/test-credits-inactive-copy.js). The years and the state depend on
// where the owner is, so it names neither.
export const CREDITS_INACTIVE_SENTENCE = "The paid share of a balance with no activity for several years may have to be paid to a state's unclaimed property program, where the owner can claim it.";

// The sentence every surface that states the refund of an unspent balance
// carries beside it (scripts/test-credits-promo-refund-copy.js). Unconditional:
// a key bought with a promotion code outlives the switch that sold it, and the
// refund planner (src/credits.js refundPlan) pays the paid share only.
export const PROMO_REFUND_SENTENCE = "A key bought with a promotion code is refunded in proportion to what was paid: the unspent share of the amount paid, never more. Credits loaded free under a code have no cash value.";

// Whether prepaid card credits are on sale, in a leaf module so page renderers
// can state it without importing server.js. Off unless CREDITS_SALES is set;
// existing keys keep spending either way.
/** The connector sign-in's switch (src/mcp-oauth.js): MCP_OAUTH=on exactly. */
export const mcpOAuthSwitch = () => String(process.env.MCP_OAUTH || "").trim() === "on";
/** The connector address an app signs in at to pay from credits (src/mcp-oauth.js). */
export const CREDITS_CONNECTOR_PATH = "/mcp/credits";
/** Whether a surface names that address: only while credits are on sale AND the
 *  connector sign-in is on (both switches), the same pair src/mcp-oauth.js reads. */
export const creditsConnectorOn = () => creditsSalesEnabled() && mcpOAuthSwitch();
/** Days a disconnected app's record is kept (src/mcp-oauth.js). */
export const CONNECTED_APP_KEEP_DAYS = 30;
/** The CREDITS_SALES switch as set, whatever else is ready. */
export const creditsSalesSwitch = () => /^(1|true|on|yes)$/i.test(String(process.env.CREDITS_SALES || "").trim());
/** Credits are on sale: the switch is set AND the private purchase-check table
 *  (src/credits-guards.js) is complete AND the service is not winding down
 *  (src/wind-down.js). Without the table nothing is sold; while winding down
 *  nothing new is sold, and every surface that reads this stops offering.
 *  A self-hosted copy also needs what delivers a key: src/card-setup.js, which
 *  answers "nothing missing" on the hosted service. */
export const creditsSalesEnabled = () => creditsSalesSwitch() && creditsGuardsReady() && !windDownOn() && creditsSetupNeeds().length === 0;
/** The operator of a copy turned sales on and a setting is still missing. */
export const creditsNotReadyHere = () => creditsSalesSwitch() && !windDownOn() && !creditsSalesEnabled() && !isHostedService();
/** The surfaces that serve a key already sold (the balance page, the spend
 *  view, the refund request, an app connected to a balance): on while credits
 *  are on sale, and on while winding down, so a holder keeps reaching the
 *  balance and asking for it back. Never a surface that sells. */
export const creditsHoldersServed = () => creditsSalesSwitch() && creditsGuardsReady();

// PERSONAL USE (US ONLY). Off unless CREDITS_PERSONAL_US=on, and then only
// while credits are on sale. Off, every page, checkout and answer is the one a
// build without it makes. A key keeps the use it was bought for either way
// (src/credits.js buyerUseOf).
export const creditsPersonalUsOn = () => creditsSalesEnabled() && String(process.env.CREDITS_PERSONAL_US || "").trim() === "on";
// PERSONAL USE EVERYWHERE. Off unless CREDITS_PERSONAL_ALL=on as well, and then
// only while personal use is sold in the US: personal use is offered to every
// buyer outside the regions the region block refuses
// (src/sanctioned-regions.js: by default the ones under comprehensive US
// sanctions, plus any country an operator added), and the checkout has Stripe Tax compute the
// sales tax, VAT or GST inside the price (src/credits.js). Off, everything is
// the US-only build's.
export const creditsPersonalAllOn = () => creditsPersonalUsOn() && String(process.env.CREDITS_PERSONAL_ALL || "").trim() === "on";
/** A country the region block refuses (its own set: by default the countries
 *  under comprehensive US sanctions, plus any an operator added). */
export const sanctionedCountry = (country) => typeof country === "string" && sanctionedCountries().has(country.toUpperCase());
// PROMOTION CODES. Off unless CREDITS_PROMO_CODES=on, and then only while
// credits are on sale: a pack or top-up checkout lets the buyer enter a code
// the operator made in the Stripe dashboard (nothing here makes one). Off,
// every checkout and page is the one a build without it makes. A discounted
// purchase loads the pack's full credits; the money figures follow what was
// paid (src/credits.js paidCentsOf).
export const creditsPromoCodesOn = () => creditsSalesEnabled() && String(process.env.CREDITS_PROMO_CODES || "").trim() === "on";
export const PROMO_CODE_NOTE = "Have a code? Enter it at checkout.";
// FEEDBACK. The support mailbox (COMPANY_MAILBOXES.operator, src/company.js)
// and the mailto link the balance page and the key email carry: its subject
// names the balance by its public key id (the first 12 hex characters of the
// key's hash, as /credits/account and the operator view show it), never the
// key. Anything that is not such an id is left out of the subject.
export const CREDITS_HELP_EMAIL = COMPANY_MAILBOXES.operator;
/** What a refund request that the server holds and does not send answers
 *  (src/credits.js status "blocked"), on the key route and the balance page:
 *  nothing was sent and a person takes it from there. It names no reason. */
export const REFUND_HELD_SENTENCE = `This refund cannot be sent from here, so nothing was sent; the balance is closed. Write to ${COMPANY_MAILBOXES.operator} about it.`;
/** What a starter balance (src/credits-starter.js) is worth in money: the
 *  sentence every surface that names one carries. Kept here, a leaf module,
 *  so the refund answers below read it. */
export const STARTER_NO_CASH_SENTENCE = "A starter balance is promotional credit: it has no cash value and is never refunded, paid out, transferred or exchanged for money. Credits you buy are refundable as our terms describe.";
/** What a refund request answers while a payment it draws on was made in
 *  stablecoins (src/credits.js `awaitingApproval`), on the key route and the
 *  balance page: that payment goes back in USDC to the wallet that paid, and
 *  only once we approve it. For that share the holder has nothing more to
 *  send. A balance loaded by more than one payment can also hold a share
 *  that is not done for another reason (`retryUsd`: a card refund that did
 *  not go through): asking again is what retries that one, so the sentence
 *  says so instead of "you do not need to ask again". */
export const refundAwaitingApprovalSentence = (r) => {
  const usd = (v) => `$${Number(v || 0).toFixed(2)}`;
  // A key that also holds credit bought from a wallet is not closed: that share is final and stays on it.
  const stays = Number(r?.finalUsd) > 0 ? ` ${walletFinalStays(r.finalUsd)}` : "";
  const lead = `The refund of ${usd(r?.refundUsd)} is recorded${stays ? "" : " and the balance is closed"}. A payment made in USDC is refunded in USDC to the wallet that paid, once we approve it; ${usd(r?.awaitingUsd)} is waiting for that approval`;
  return Number(r?.retryUsd) > 0
    ? `${lead}. The other ${usd(r.retryUsd)} has not gone through yet: ask again to retry it; if it still cannot be sent, we refund it by hand.${stays}`
    : `${lead}, and you do not need to ask again.${stays}`;
};
/** What a refused purchase's email says of a payment made in USDC whose
 *  refund waits for our approval (src/credits.js refuseAndRefund): the same
 *  rule as USDC_REFUND_SENTENCE below, as the rest of "your payment ...". */
export const REFUSED_USDC_REFUND_PHRASE = "will be refunded in full in USDC to the wallet that paid, once we approve the refund";
/** What a page says of the payment of a refused purchase, from its claim
 *  answer (src/credits.js refusedAnswer): refunded, still to come, in USDC
 *  once we approve it (`awaitingApproval`), or nothing for a payment that is
 *  held (`held`: no refund is on its way, so none is promised). Leads with a
 *  space, or is empty. */
export const refusedPaymentSentence = (c) => (c?.refunded ? " Your payment was refunded in full." : c?.held === true ? "" : c?.awaitingApproval === true ? ` Your payment ${REFUSED_USDC_REFUND_PHRASE}.` : " Your payment will be refunded in full.");
/** The /terms sentence for the same rule (the refund terms, "By card."). It
 *  is printed with the refund terms a balance carries, whatever CREDITS_CRYPTO
 *  reads now: a balance bought in USDC keeps this rule after the switch moves. */
export const USDC_REFUND_SENTENCE = "A purchase or top-up paid in USDC is refunded in USDC to the wallet that paid, once we approve the refund.";
/** POST /api/credits/refund's answer for a refund request's outcome (src/credits.js
 *  requestRefund): its HTTP status and body. Every status the request can
 *  answer is mapped; anything else is a 500. */
const KEY_REFUND_HTTP = Object.freeze({ refunded: 200, nothing_to_refund: 200, promotional: 200, wallet_final: 200, pending: 202, in_flight: 409, combined: 409, disputed: 409, blocked: 403, unknown: 401, malformed: 401 });
/** What a refund answer says of the share of a balance bought from a wallet. */
export const walletFinalStays = (usd) => `$${heldCents(usd)} of this key's balance was bought from a wallet and is final, so it stays on the key and the key keeps working.`;
export function keyRefundAnswer(r) {
  const said = {
    // A key that also holds credit bought from a wallet (finalUsd): that share is final and stays on the key (src/credits.js requestRefundOf).
    refunded: () => (r.finalUsd > 0 ? `$${Number(r.refundedUsd || 0).toFixed(2)} was refunded to the payment method that paid. ${walletFinalStays(r.finalUsd)}` : `The unspent balance was refunded to the payment method that bought this key ($${Number(r.refundedUsd || 0).toFixed(2)}); the key is disabled.`),
    wallet_final: () => `${walletFinalStays(r.finalUsd)} Nothing was refunded.`,
    nothing_to_refund: () => "This key holds no unspent balance; nothing was refunded.",
    promotional: () => `${STARTER_NO_CASH_SENTENCE} Nothing was refunded, and the key keeps working.`,
    pending: () => (r.awaitingApproval === true ? refundAwaitingApprovalSentence(r)
      : r.finalUsd > 0
        ? `The refund of $${Number(r.refundUsd || 0).toFixed(2)} to the payment method that paid is recorded, but it has not gone through yet. Send this request again to retry; if it still cannot be sent, we refund it by hand. ${walletFinalStays(r.finalUsd)}`
        : `The refund of $${Number(r.refundUsd || 0).toFixed(2)} is recorded and the key is disabled, but the refund has not gone through yet. Send this request again to retry; if it still cannot be sent, we refund it by hand.`),
    in_flight: () => "A call on this key is still running; send the request again when it ends. Nothing moved.",
    disputed: () => "The payment that bought this key is under a dispute, so the dispute settles what goes back to the card; no refund can be requested with the key while it is open.",
    blocked: () => REFUND_HELD_SENTENCE,
    combined: () => `This key's balance was combined into the balance with key id ${r.combinedInto}. Ask for the refund with that balance's key or from the balance page. Nothing was refunded.`,
    unknown: () => "Unknown credits key.",
    malformed: () => MALFORMED_KEY_MESSAGE,
  }[r?.status];
  return { http: KEY_REFUND_HTTP[r?.status] || 500, body: { ...r, ...(said ? { message: said() } : {}) } };
}
const SHORT_KEY_ID_RE = /^[0-9a-f]{12}$/;
export const creditsFeedbackSubject = (keyId) => (SHORT_KEY_ID_RE.test(String(keyId ?? "")) ? `Credits feedback, key ${keyId}` : "Credits feedback");
export const creditsFeedbackHref = (keyId) => `mailto:${CREDITS_HELP_EMAIL}?subject=${encodeURIComponent(creditsFeedbackSubject(keyId))}`;
// CRYPTO (USDC) AT CHECKOUT. Off unless CREDITS_CRYPTO=on, and then only while
// credits are on sale: the pack and top-up checkouts offer the account's
// stablecoin payment method, and every surface that says how credits are
// bought names it. Off, those checkouts exclude it and every page says card
// only. A payment made with it is handled whichever way the switch reads
// (src/credits.js walletOfCharge).
export const creditsCryptoOn = () => creditsSalesEnabled() && String(process.env.CREDITS_CRYPTO || "").trim() === "on";
/** The words for every method the pack and top-up checkouts offer beyond the
 *  card and the stablecoin switch: the account's payment method settings
 *  decide them (wallets and Link among them; pay later is always excluded,
 *  creditsCheckoutMethodFields), so no sentence names them one by one or
 *  says card alone. */
export const CREDITS_OTHER_METHODS = "another method the checkout offers";
/** How credits are bought, as every surface that says it words it. `noCrypto`
 *  for a checkout that excludes the stablecoin method whatever the switch
 *  says (the directory connector's sign-in). */
export const creditsPayPhrase = ({ noCrypto = false } = {}) => (creditsCryptoOn() && !noCrypto ? `card, crypto (USDC) or ${CREDITS_OTHER_METHODS}` : `card or ${CREDITS_OTHER_METHODS}`);
/** The same phrase in everyday words, for the lines a card buyer reads first:
 *  the methods in the same order with no token name. The page names the token
 *  once, where it lists the ways to pay (src/credits-page.js). */
export const creditsPayPlain = (opts) => creditsPayPhrase(opts).replace(" (USDC)", "");
/** The short form, for buttons and headings ("Buy by card"): it names the
 *  first method only, and the sentence beside it is the long form. */
export const creditsPayShort = ({ noCrypto = false } = {}) => (creditsCryptoOn() && !noCrypto ? "card or crypto" : "card");
/** Buy now, pay later methods a credits checkout never offers: stored value
 *  bought on a pay-later plan is barred by those providers and invites
 *  disputes. Every pay-later type Stripe's Checkout accepts in
 *  excluded_payment_method_types at STRIPE_API_VERSION
 *  (src/stripe-api-version.js); a type that list does not name would make
 *  Stripe refuse the checkout, so it is not sent. Cards, wallets, Link and
 *  every other method the account enables are untouched; card report and
 *  monitor checkouts do not read this. */
export const CREDITS_EXCLUDED_PAY_LATER = Object.freeze(["affirm", "afterpay_clearpay", "alma", "billie", "klarna", "scalapay", "sequra", "sunbit", "zip"]);
/** What a pack or top-up checkout sends Stripe about payment methods: the pay
 *  later methods are always excluded; off, the stablecoin method is excluded
 *  too, so no checkout offers what no page says. `noCrypto` excludes it
 *  whatever the switch says: the directory connector's sign-in, whose page
 *  names card only (src/mcp-oauth-page.js cardOnly). */
export const creditsCheckoutMethodFields = ({ noCrypto = false } = {}) => ({ excluded_payment_method_types: [...(creditsCryptoOn() && !noCrypto ? [] : ["crypto"]), ...CREDITS_EXCLUDED_PAY_LATER] });
/** Whether a checkout offers personal use: the switch, and a buyer the CDN
 *  places in the US (src/buyer-location.js); with CREDITS_PERSONAL_ALL, any
 *  buyer the CDN does not place in a sanctioned region. */
export const personalUseOffered = (country) => (creditsPersonalAllOn() ? !sanctionedCountry(country) : creditsPersonalUsOn() && country === "US");
/** What credits are sold for, as every page and checkout says it. */
export const BUSINESS_USE = "for business and builder use";
export const creditsUsePhrase = (personal = creditsPersonalUsOn()) => (!personal ? BUSINESS_USE : creditsPersonalAllOn() ? `${BUSINESS_USE}, or for personal use` : `${BUSINESS_USE}, or for personal use in the US`);
export const PERSONAL_USE_NOTE = "Personal use: you must be 18 or older and in the US. A purchase billed outside the US, or paid with a card issued elsewhere, is refunded in full and issues no credits. AI answers can be wrong. Check important ones.";
export const PERSONAL_ALL_NOTE = "Personal use: you must be 18 or older. The sales tax, VAT or GST Stripe calculates where we are registered is included in the price and shown at checkout. AI answers can be wrong. Check important ones.";
/** The personal-use note every page and checkout shows, by the switches. */
export const personalUseNote = () => (creditsPersonalAllOn() ? PERSONAL_ALL_NOTE : PERSONAL_USE_NOTE);
export const PERSONAL_US_ONLY = "Personal-use credits are sold only to buyers in the US: billed in the US, a checkout started from the US and, when a card pays, a card issued in the US.";
export const PERSONAL_REGION_REFUSED = "Credits are not sold in a region under comprehensive US sanctions.";
// What a buyer in a refused country is told when the operator's country set
// holds a country outside the sanctions programs (SANCTIONS_GEO_COUNTRIES):
// that buyer's country is under no program this code names, so no sentence
// says it is.
export const REGION_NOT_SERVED = "Credits are not sold in your region.";
/** Is every refused country a program country (the default set is)? */
export const refusedSetIsProgramOnly = (env = process.env) => [...sanctionedCountries(env)].every((c) => PROGRAM_COUNTRIES.has(c));
/** The refusal sentence for a credits purchase from a refused country. */
export const regionRefusedText = (env = process.env) => (refusedSetIsProgramOnly(env) ? PERSONAL_REGION_REFUSED : REGION_NOT_SERVED);
/** The /terms sentences, shown only while personal use is sold. */
export const personalUseTerms = () => {
  if (!creditsPersonalUsOn()) return "";
  const who = creditsPersonalAllOn()
    ? `Credits for personal use are sold to buyers who are 18 or older, outside the regions ${refusedSetIsProgramOnly() ? "under comprehensive U.S. sanctions" : "we do not serve"} (see <a href="#acceptable-use">Acceptable use</a>); the sales tax, VAT or GST Stripe calculates where we are registered is included in the price and shown at checkout.`
    : "Credits for personal use are sold to buyers in the United States who are 18 or older. A personal-use purchase billed to an address outside the United States, started from outside the United States, or paid with a card issued elsewhere, is refunded in full and issues no credits.";
  return ` <span id="credits-personal">${who} For 30 days after a personal-use purchase you can ask for a full refund of the unused balance to the payment method that paid, and after that on the same <a href="#refunds">refund terms</a>. AI answers can be wrong. Check important ones.</span>`;
};

// The terms version a credits checkout records (the date printed on /terms;
// scripts/test-nc-sales-tax.js checks they match).
export const TERMS_VERSION = "2026-12-30";

// Hard ceilings in code: credits stay a small, closed-loop balance spent only
// on our own services whatever the settings say. A setting may lower either
// limit below its ceiling, never raise it above (scripts/test-credits-sales-gate.js).
export const CREDITS_BALANCE_CEILING_USD = 1000;
export const CREDITS_DAILY_CEILING_USD = 5000;

// The most one buyer may buy in any 24 hours (CREDITS_DAILY_MAX_USD, default
// $50, never above CREDITS_DAILY_CEILING_USD), in cents. Read at call time;
// src/credits.js enforces it, and a pack above it is not offered.
export const creditsDailyMaxCents = () => {
  const n = Number(process.env.CREDITS_DAILY_MAX_USD);
  return Math.round(Math.min(Number.isFinite(n) && n > 0 ? n : 50, CREDITS_DAILY_CEILING_USD) * 100);
};

// Purchase checks (src/credits.js): counts in windows, read at call time from
// the private table (src/credits-guards.js); null without it, and a caller
// then refuses. A purchase or a checkout a check refuses is answered with
// PURCHASE_REFUSED, which never names the check.
export const purchaseChecks = () => {
  const p = creditsGuards()?.purchase;
  return p ? { ...p } : null;
};
/** The connector sign-in's limits (src/mcp-oauth.js), from the same table; null without it. */
export const mcpOAuthGuards = () => {
  const m = creditsGuards()?.mcpOAuth;
  return m ? { ...m } : null;
};
export const PURCHASE_REFUSED = `This purchase can't be completed right now. Try again later or contact ${COMPANY_MAILBOXES.operator}.`;

// The most one key's balance may hold (CREDITS_BALANCE_MAX_USD, default $100,
// the largest pack, never above CREDITS_BALANCE_CEILING_USD), in cents. A purchase issues a new key holding one pack; a
// top-up from the balance page adds a pack to it. A pack above the cap is not
// offered and a checkout for it is refused; a top-up the balance has no room
// for is refused before payment, with the room stated; a paid session above
// it (the cap lowered, or another top-up landed, after checkout) is refunded
// in full and adds nothing (src/credits.js). Read at call time.
export const creditsBalanceMaxCents = () => {
  const n = Number(process.env.CREDITS_BALANCE_MAX_USD);
  return Math.round(Math.min(Number.isFinite(n) && n > 0 ? n : 100, CREDITS_BALANCE_CEILING_USD) * 100);
};

// The date the text /terms and /privacy show only while credits are on sale
// was written. While sales are on, each page prints the later of its own date
// and this one (never a day after today, UTC), and a credits checkout records
// that printed date as the terms version the buyer accepted. With sales off
// the pages keep their own dates.
export const CREDITS_SALES_TERMS_DATE = "2026-12-30";
export function creditsLegalDate(own, today = new Date().toISOString().slice(0, 10)) {
  if (!creditsSalesEnabled()) return own;
  return CREDITS_SALES_TERMS_DATE > own && CREDITS_SALES_TERMS_DATE <= today ? CREDITS_SALES_TERMS_DATE : own;
}
/** The day /privacy's text on the connector sign-in's cookies was last written. The page prints the later of it and its own date while the sign-in is on. */
export const CONNECTOR_PRIVACY_DATE = "2026-12-27";
const LEGAL_DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;
/** A rendered legal page with its "last updated" date moved to creditsLegalDate. */
export function withCreditsSalesDate(html) {
  return String(html).replace(LEGAL_DATE_LINE, (m, own) => `last updated ${creditsLegalDate(own)}.`);
}
/** A rendered /privacy page: its date moved to CONNECTOR_PRIVACY_DATE while the connector sign-in is on (never a day after today). */
export function withConnectorDate(html, today = new Date().toISOString().slice(0, 10)) {
  return String(html).replace(LEGAL_DATE_LINE, (m, own) => `last updated ${creditsConnectorOn() && CONNECTOR_PRIVACY_DATE > own && CONNECTOR_PRIVACY_DATE <= today ? CONNECTOR_PRIVACY_DATE : own}.`);
}
/** The terms version a credits checkout records: the date /terms prints now. */
export const creditsTermsVersion = () => requestBoardLegalDate(legalSwitchDate(legalSwitchDate(legalSwitchDate(legalSwitchDate(creditsLegalDate(TERMS_VERSION), "FORM_INBOX", { on: formInboxDataServed(), textDate: FORM_INBOX_TERMS_DATE }), "SELLER_ADS", { on: false }), "CREDITS_MPP_PURCHASE", { on: creditsApiPurchaseOn(), textDate: CREDITS_PURCHASE_TERMS_DATE }), "A2A_ENDPOINT", { on: a2aEnabled(), textDate: A2A_LEGAL_DATE }), { on: boardTermsShown() });

// AGENT TOP-UPS PAID FROM A WALLET. Off unless CREDITS_MPP_PURCHASE=on exactly,
// and then only while credits are on sale and everything the route rests on is
// set: the MPP secret that binds a challenge, a state database (the purchase
// rows), the shared store (the replay claim) and the Tempo method. Off, the
// route answers 404, no page or answer names it, and the terms read as a build
// without it prints them. One existing key takes one fixed pack per request,
// paid in stablecoins on Tempo (src/credits-purchase.js); nothing here sells a
// first key.
export const creditsApiPurchaseSwitch = (env = process.env) => String(env.CREDITS_MPP_PURCHASE || "").trim() === "on";
/** What the switch still waits for, by name (empty = ready). The Tempo half
 *  is tempoConfigured's own rule (src/mpp-tempo.js), read from the same
 *  variables so this module stays a leaf (scripts/test-credits-purchase-key.js
 *  holds the two equal). */
export function creditsApiPurchaseMissing(env = process.env) {
  const missing = [];
  if (!String(env.MPP_SECRET_KEY || "").trim()) missing.push("MPP_SECRET_KEY");
  if (!stateDbEnabled(env)) missing.push("state database");
  if (!String(env.REDIS_URL || "").trim() || /^(0|false|off|no)$/i.test(String(env.SHARED_LIMITS ?? "").trim())) missing.push("shared store");
  const relayOff = String(env.TEMPO_RELAY || "").trim().toLowerCase() === "off";
  if (!((env.TEMPO_API_KEY || relayOff) && (env.TEMPO_RECIPIENT_ADDRESS || env.WALLET_ADDRESS))) missing.push("Tempo method");
  return missing;
}
export const creditsApiPurchaseOn = (env = process.env) => creditsApiPurchaseSwitch(env) && creditsSalesEnabled() && creditsApiPurchaseMissing(env).length === 0;
/** The route's address, and the header an agent may send its key in there. */
export const CREDITS_PURCHASE_PATH = "/api/credits/purchases";
export const CREDITS_PURCHASE_KEY_HEADER = "X-Api-Key";
/** The day the terms text shown only while the route is on was written: the
 *  first terms version that says software presenting a key acts for its
 *  holder and that a top-up paid from a wallet is final. A key takes a wallet
 *  top-up only once its holder accepted this version or a later one. */
export const CREDITS_PURCHASE_TERMS_DATE = "2026-12-23";
/**
 * The earliest terms version whose acceptance covers a wallet top-up: the
 * version /terms carried once the route's text was on the page. That is the
 * day the switch was turned on (src/legal-switch-days.js records it at the
 * boot that saw it move), never earlier than the day the text was written. A
 * key whose holder accepted the terms before that day never saw the text,
 * whatever date its version carries. While the route sells and no day is
 * recorded yet (the store has not answered), null: no key is taken as covered.
 */
export function creditsPurchaseTermsFloor(env = process.env) {
  const day = legalSwitchDay("CREDITS_MPP_PURCHASE");
  if (day) return day > CREDITS_PURCHASE_TERMS_DATE ? day : CREDITS_PURCHASE_TERMS_DATE;
  return creditsApiPurchaseOn(env) ? null : CREDITS_PURCHASE_TERMS_DATE;
}
/**
 * The floor is a day, and the route goes on at a moment inside one. A version
 * dated the very day the switch went on was on /terms both before that moment
 * (without the route's text) and after it, so its date alone does not say
 * which text the holder accepted. Such an acceptance covers a wallet top-up
 * only when it was made at or after the moment the switch went on
 * (`consent.termsAt`, the start of the checkout that took it). One with no
 * moment on record, on the key or for the switch, is not taken as covering.
 * Any other version is judged by the floor alone.
 */
export function creditsPurchaseTermsCoveredAt(consent) {
  const day = legalSwitchDay("CREDITS_MPP_PURCHASE");
  if (!day || consent?.terms !== day) return true;
  const at = legalSwitchMoment("CREDITS_MPP_PURCHASE");
  return at != null && Number(consent?.termsAt) >= at;
}
/** How long the record of a top-up paid from a wallet is kept (src/credits-purchase.js). */
export const CREDITS_PURCHASE_RETENTION_YEARS = 10;
/** A rendered legal page with its "last updated" date moved for the route's text. */
export function withCreditsPurchaseDate(html, { today = new Date().toISOString().slice(0, 10) } = {}) {
  return String(html).replace(LEGAL_DATE_LINE, (m, own) => `last updated ${legalSwitchDate(own, "CREDITS_MPP_PURCHASE", { on: creditsApiPurchaseOn(), textDate: CREDITS_PURCHASE_TERMS_DATE, today })}.`);
}

// How every page describes a credits balance: a prepayment for Agent402's own
// services, spent per call, not a deposit or money held for withdrawal.
export function creditsPrepaymentPhrase() {
  return `a prepaid credits balance is a prepayment for Agent402's own services, paid up front and spent per call, not a deposit or money held for withdrawal${creditsSalesEnabled() ? "" : " (credits are no longer sold; keys already issued keep spending)"}`;
}

// How copy names a credits key a caller may hold: while packs are on sale
// any key ("a prepaid credits key"); while they are not, only one already
// issued.
export function creditsKeyQualifier() { return creditsSalesEnabled() ? "" : " already issued"; }

// "No signup, no API key" is the wallet path's while credits are sold: a
// credits key is a bearer key bought signed in by email. `off` is the copy's
// own wording while they are not; while they are, the one scoped sentence.
export const WALLET_NO_SIGNUP = "Paying from a wallet needs no signup and no API key.";
export function noSignupSentence(off) { return creditsSalesEnabled() ? WALLET_NO_SIGNUP : off; }
/** How a wallet buyer's "no API key" is said beside the card way: the credits key first while credits are sold. */
export const keyOrWalletPhrase = () => (creditsSalesEnabled() ? "paid with a prepaid credits key bought by card, or from a wallet with no signup" : "no API key, the wallet is the account");
/** "prepaid credits bought by card, or " in front of a sentence that names the wallet way; empty while credits are not sold. */
export const cardFirst = () => (creditsSalesEnabled() ? "prepaid credits bought by card, or " : "");
// "No accounts" said of the whole service, scoped the same way.
export function noAccountsSentence(off) {
  return creditsSalesEnabled() ? "Paying from a wallet needs no account and no password; prepaid credits are managed by signing in with an emailed code." : off;
}

// The pointer a credits refusal carries. While packs are on sale it is the
// top-up page; while they are not, that page sells nothing, so the answer
// says so and names the paths that do take payment.
export function creditsTopupFields(baseUrl) {
  // While a key can be topped up from a wallet, the answer also names where an agent reads how.
  if (creditsSalesEnabled()) return { topup: `${baseUrl}/credits`, balancePage: `${baseUrl}/credits/account`, ...(creditsApiPurchaseOn() ? { topupFromWallet: `${baseUrl}${CREDITS_PURCHASE_PATH}/setup` } : {}) };
  return { topup: null, topupNote: "New credits are not on sale; a key already issued keeps working. Pay per call with a wallet over x402 or MPP instead.", pay: `${baseUrl}/api/pricing` };
}

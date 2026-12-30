// credits - PREPAID CARD CREDITS for the tool catalog: a person buys a pack (CREDIT_PACKS) by card (Stripe
// Checkout), gets an `a402_...` key ONCE, and spends it across every paid tool
// with `Authorization: Bearer a402_...` - the card-native equivalent of the
// per-call x402 model, for buyers who will not hold a wallet.
//
// Money discipline (mirrors the x402 paywall):
// - A key is minted only for a Stripe-verified PAID session, exactly once per
//   session (the session id is indexed; a second claim returns "claimed" and
//   never re-shows the key). One exception keeps the thanks page whole: a
//   checkout made on the balance page carries the digest of the buying
//   browser's reveal nonce (credits_reveal); when another claimer mints it
//   first (the payment webhook), the key is kept sealed (AES-256-GCM under a
//   server-keyed derivation) for at most REVEAL_KEEP_MS, shown once to the
//   claim that presents that nonce and erased in the same step. A claim
//   without the nonce never sees it.
// - The gate AUTHORIZES before the handler (balance >= the route's list price)
//   and DEBITS only on a final 200 (res "finish"); a 4xx/5xx is never charged.
//   A buyer whose connection closes before the first response byte is not
//   charged while the run holds a forgiveness ticket (the same rule and budget
//   as every other rail, src/hangup-settlement.js); without one the hold
//   settles and is booked as owed. A stream that already began is settled.
//   Balances are integer micro-dollars (sub-cent prices like $0.001 are exact).
// - Keys are stored HASHED (sha256); the plaintext exists only in the claim
//   response / email. Per-key files under /data/credits, atomic tmp+rename.
// - Accounting: every debit is a sale on the "credits" rail (PAYING_RAILS) with
//   the key id as classification-grade payer; stats count it as viaCredits.
// Rollout switch = STRIPE_SECRET_KEY (shared with the human checkout).
//
// STATE DATABASE. With STATE_DATABASE_URL set (src/state-db.js) every key
// record is a row of the `records` table (collection "credits", id = the key
// file's stem, `k_<hash>`; the claim index is the row `_sessions`), and every
// method that reads or moves money RETURNS A PROMISE: authorize, settle,
// release, charge, balance, status, setDisabled, disableByPaymentIntent,
// keyIdOf, balanceById (claim always did). The gate is then an async
// middleware. Without the database every method answers synchronously, from
// the files, exactly as before. The hold, the debit and the release are each
// one short transaction that locks the key's row (SELECT ... FOR UPDATE), so
// two containers can never double-debit a key; a session is claimed by one
// conditional statement on the index row, so a key is minted once. Reads come
// from the rows (no cache); the first boot with the database on imports the
// directory once. While the directory exists, every row write is also written
// to the key's file (best effort, never the verdict), so a rollback to the
// previous build reads current balances.
import { BAD_KEY_SLOW_DOWN } from "./wait-words.js";
import { refusedByStripe, tooSoonToRepeat, liveRefundsOf, refundRow } from "./stripe-refused.js";
import { maxOf, minOf, pushAll } from "./spread-safe.js";
import { dataRoot } from "./data-root.js";
import { chargeWaived } from "./charge-waiver.js";
import { streamCapCutTakesNothing } from "./stream-cap-cut.js";
import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { ensurePrivateDir, privateReadFile, privateWriteAtomic } from "./private-file.js";
import { join, basename } from "node:path";
import { createHash, createHmac, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { emailEnabled, sendEmail } from "./email.js";
import { buildKeyOnPageEmail } from "./credits-key-notice.js";
import { ownVoice } from "./own-copy.js";
import { isHostedService } from "./operator-identity.js";
import { creditsHoldersServed, creditsTopupFields, creditsDailyMaxCents, creditsBalanceMaxCents, creditsTermsVersion, creditsSalesEnabled, creditsConnectorOn, purchaseChecks, PURCHASE_REFUSED, CREDITS_PURCHASE_TERMS_DATE, creditsPurchaseTermsFloor, creditsPurchaseTermsCoveredAt, CREDITS_INACTIVE_SENTENCE, PROMO_REFUND_SENTENCE, personalUseOffered, creditsPersonalUsOn, creditsUsePhrase, personalUseNote, PERSONAL_US_ONLY, PERSONAL_REGION_REFUSED, creditsPersonalAllOn, sanctionedCountry, creditsPromoCodesOn, creditsCheckoutMethodFields, creditsCryptoOn, REFUSED_USDC_REFUND_PHRASE, CREDITS_HELP_EMAIL, creditsFeedbackSubject, creditsFeedbackHref, regionRefusedText } from "./credits-sales.js";
import { REPORT_TAX_CODE } from "./checkout-tax.js";
import { shared } from "./shared-limits.js";
import { creditsGuards } from "./credits-guards.js";
import { limiterKey } from "./rate-limit.js";
import { chargeCancelledForClientGone, clientGoneBeforeFirstByte, markSettleSent } from "./hangup-settlement.js";
import { meteredUsdOf } from "./gateway-meter.js";
import { envPositive } from "./env-num.js";
import { stateDbEnabled, stateDbSchema, stateQuery, withStateTx, importOnce, imports, trackStoreReady, stateStatementOutsideTx, withLease, leases } from "./state-db.js";
import { getSharedRedisClient } from "./shared-limit.js";
import { sharedLimitsEnabled } from "./shared-limits.js";
import { retryingLoad } from "./store-retry.js";
import { updateJsonIndex, withFileLockSync } from "./file-index-lock.js";
import { runGoogleCloudOnly } from "./google-cloud-only.js";
import { salePathOf } from "./sale-path.js";
import { buyerOriginOf } from "./buyer-origin.js";
import { cleanSaleSource } from "./sale-source.js";
import { creditListedForReport, forgetUnclaimedReportWord, creditActivityAt } from "./refund-dormancy.js";
import { COMBINED, combineRecords, giveBackUsed, taxMismatch, unspentCapCents } from "./credits-combine.js";
import { creditCentsOf, paidShareOf, cashValueMicroOf } from "./credits-paid-share.js";
import { budgetEvidence } from "./sponsored-budget.js";
import { screenAddresses } from "./sanctions-screen.js";
import { sanctionsAddressListed } from "./tools/sanctions-kit.js";
import { blockedWalletAmong } from "./wallet-blocklist-extra.js";
import { recordSanctionsEvent, sanctionsEventPaymentRefs } from "./sanctions-events.js";
import { blockedByChoice, choiceCountries } from "./sanctioned-regions.js";

// A credits checkout billed in or started from a country under comprehensive
// US sanctions gets the treatment that country's program requires:
//   - CU: Cuban Assets Control Regulations, 31 CFR 515.201 and 515.205:
//     property in which Cuba or a Cuban national has an interest is blocked;
//   - KP: North Korea Sanctions Regulations, 31 CFR part 510: blocking;
//     both are held as blocked property: nothing issued, NOTHING refunded, a
//     "blocked-payment" event for the blocked-property report (31 CFR 501.603);
//   - IR: Iranian Transactions and Sanctions Regulations, 31 CFR part 560:
//     the transaction is prohibited, not blocked: refused, the payment
//     returned, and a "region-checkout" event for the rejected-transaction
//     report (31 CFR 501.604);
//   - a country the operator refuses by choice (blockedByChoice,
//     src/sanctioned-regions.js: Syria, whose program ended, and any country
//     named in SANCTIONS_GEO_CHOICE_COUNTRIES): refused and returned, no report;
//   - any other country an operator added to the refused set
//     (SANCTIONS_GEO_COUNTRIES): this code cannot know why it was added, so it
//     keeps the record: refused, returned and recorded as Iran's is.
export const BLOCKING_PROGRAM_COUNTRIES = Object.freeze(new Set(["CU", "KP"]));
/** "blocked", "rejected" or "refused": the treatment for a refused country's checkout. */
export const sanctionedRegionTreatment = (country, env = process.env) => {
  const c = String(country || "").toUpperCase();
  return BLOCKING_PROGRAM_COUNTRIES.has(c) ? "blocked" : blockedByChoice(c, null, choiceCountries(env && typeof env === "object" ? env : process.env)) ? "refused" : "rejected";
};
import { paymentProcessing, sessionMissing, sessionUnread } from "./checkout-processing.js";
import { STARTER_NO_CASH_SENTENCE, starterOutText } from "./credits-starter.js";
/** A starter balance (src/credits-starter.js issueStarter): promotional credit, never paid for. */
export const isStarterRec = (rec) => Boolean(rec && rec.starter && typeof rec.starter === "object");
import { billingStateOf, stateOfUsZip } from "./us-zip-state.js";
import { cryptoWithheldForBalance, cryptoWithheldRegionOfBilling } from "./credits-crypto-region.js";

// A hold whose buyer left before the first byte is decided when the response
// ends; one that nothing ends within this long is released (call-time read,
// CREDITS_ABANDONED_HOLD_MS, default 10 minutes).
const abandonedHoldMs = () => { const n = Number(process.env.CREDITS_ABANDONED_HOLD_MS); return Number.isFinite(n) && n > 0 ? n : 10 * 60 * 1000; };
// The longest a running request keeps its hold fresh against the sweep (a
// response that never ends); never under the abandoned window. Call-time read,
// CREDITS_HOLD_REFRESH_MAX_MS, default 6 hours.
export const holdRefreshMaxMs = () => { const n = Number(process.env.CREDITS_HOLD_REFRESH_MAX_MS); return Math.max(abandonedHoldMs(), Number.isFinite(n) && n > 0 ? n : 6 * 60 * 60 * 1000); };

/** The purchase email's line for a buyer who uses Claude, shown while the connector is on. */
export const claudeNoKeyNote = (baseUrl) => `Using Claude? You do not need this key. Add Agent402 at ${baseUrl}/start#phone and sign in with this email.`;

// The packs, smallest first. Every surface that names a pack or its price
// reads this table (the /credits cards, /api/pricing, the share card, the
// checkout's product name), so a pack is added or repriced here alone. What a
// pack covers is counted from the catalog (src/credits-coverage.js). A pack
// above the balance cap (CREDITS_BALANCE_MAX_USD) or the daily purchase limit
// is neither listed nor sold (sellablePacks below): the $100 pack is offered
// only while the cap is 100 or more.
export const CREDIT_PACKS = {
  "credits-2": { label: "Try", cents: 200 },
  "credits-5": { label: "Starter", cents: 500 },
  "credits-10": { label: "Basic", cents: 1000 },
  "credits-15": { label: "Plus", cents: 1500 },
  "credits-20": { label: "Regular", cents: 2000 },
  "credits-50": { label: "Builder", cents: 5000 },
  "credits-100": { label: "Pro", cents: 10000 },
};
// What Stripe records a pack or a top-up as: Nontaxable. The pack is a
// prepayment for our own services, taxed (where a call is taxable) when it is
// spent (src/nc-sales-tax.js), never at sale. Never a gift-card code.
export const CREDITS_TAX_CODE = "txcd_00000000";
// The product a pack or top-up checkout sells, as Stripe shows and records it.
// No name or description calls it a gift card or a wallet
// (scripts/test-credits-terms.js).
// With personal use offered everywhere (CREDITS_PERSONAL_ALL) the pack is sold
// as a taxable digital service instead, so Stripe Tax computes any sales tax,
// VAT or GST at sale, inside the price (saleTaxFields below).
export function creditsProductData(p, { topup = false, personal = false, taxedAtSale = false } = {}) {
  const usd = `$${(p.cents / 100).toFixed(0)}`;
  const tax_code = taxedAtSale ? REPORT_TAX_CODE : CREDITS_TAX_CODE;
  return topup
    ? { name: ownVoice(`Agent402 credits top-up (${usd})`), description: ownVoice(`Added to your existing Agent402 credits balance. A prepayment for Agent402's own pay-per-call services, ${creditsUsePhrase(personal)}. Spent per request at list price; never expire; no fees; the unspent balance is refunded on request to the payment method that paid; not cash, not transferable. ${PROMO_REFUND_SENTENCE} ${CREDITS_INACTIVE_SENTENCE}`), tax_code }
    : { name: ownVoice(`Agent402 credits - ${p.label} (${usd})`), description: ownVoice(`A prepayment for Agent402's own pay-per-call services, ${creditsUsePhrase(personal)}. Spent per request at list price; never expire; no fees; the unspent balance is refunded on request to the payment method that paid; not cash, not transferable. ${PROMO_REFUND_SENTENCE} ${CREDITS_INACTIVE_SENTENCE}`), tax_code };
}
// A key: the recognizable prefix KEY_PREFIX and 32 random bytes (base64url).
// Keys issued before the prefix ("a402_" and 24 random bytes) keep working;
// KEY_RE matches both, and KEY_SCAN_RE finds one in any text (secret scanning,
// log redaction). Only the key's sha256 is stored.
export const KEY_PREFIX = "a402_ck_";
export const KEY_RE = /^a402_[A-Za-z0-9_-]{32,64}$/;
export const KEY_SCAN_RE = /a402_[A-Za-z0-9_-]{32,64}/g;
export const newKeyString = () => `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
// Disable causes under which a call already running takes nothing more.
const FROZEN = new Set(["disputed", "fraud-warning"]);
/** The rail a payment entry carries when a wallet paid it over MPP on Tempo
 *  (src/credits-purchase.js). Such a payment is final: refundPlan plans none
 *  of it, and what it loaded stays on the key. */
export const WALLET_PAY_RAIL = "mpp-tempo";
// A charge whose card review outcome is one the private table lists
// (src/credits-guards.js flagged) issues nothing. Without the table every
// charge counts as flagged: nothing is issued that the checks did not see.
export const chargeFlagged = (charge) => {
  const f = creditsGuards()?.flagged;
  if (!f) return true;
  const o = charge && typeof charge === "object" ? charge.outcome : null;
  return Boolean(o) && (f.outcomeTypes.includes(String(o.type)) || f.riskLevels.includes(String(o.risk_level)));
};
// The packs on offer: those within the cap on one key's balance
// (creditsBalanceMaxCents, src/credits-sales.js).
// A pack above the daily purchase limit is not offered either: no one buyer
// could complete it.
export const sellablePacks = () => Object.fromEntries(Object.entries(CREDIT_PACKS).filter(([, p]) => p.cents <= Math.min(creditsBalanceMaxCents(), creditsDailyMaxCents())));
// PURCHASE LIMIT. One buyer (matched by email or card fingerprint) may buy at most creditsDailyMaxCents() (src/credits-sales.js) of
// credits in any 24 hours. A purchase that would pass it is refunded in full
// and no key is issued; its session is recorded as refused so a later claim
// answers the same.
export { creditsDailyMaxCents };
// A refused session's index entry: "<kind>:pending" while its refund is
// being made, then "<kind>:refunded" or "<kind>:failed" (a refund to make by
// hand, raised as creditsRefunds on /api/gateway-status). Kinds: "refused"
// (the daily purchase limit) and "refused-taxid" (an EU or UK billing address
// with no business tax ID: a rule since removed, still answered for sessions
// refused under it).
// "refused-cap" is a pack above the cap on one key's balance.
// "refused-topup" is a top-up whose balance can no longer take it (refunded,
// disabled, replaced, or not the signed-in buyer's).
// "refused-review" is a purchase a purchase check refused (src/credits-sales.js
// purchaseChecks, a flagged payment, a stablecoin payment from a wallet the
// sanctions screen or the wallet blocklist refuses); its answer never names the check.
// "refused-personal" is a personal-use purchase billed outside the US, started outside it, or paid with a card issued elsewhere.
// "refused-pregion" is a personal-use purchase, while personal use is offered
// everywhere, billed in or started from a region under comprehensive US sanctions.
// The sanctions event a claim refusal's held refund writes (refuseAndRefund):
// its paymentRef is the session id, read back by refusalsToRefund.
const HELD_REFUSAL_VIA = "credits-refusal";
const REFUSAL_KINDS = { personal: "refused-personal", personalRegion: "refused-pregion", limit: "refused", taxId: "refused-taxid", refunded: "refused-refunded", cap: "refused-cap", topup: "refused-topup", review: "refused-review" };
// WHAT A KEY WAS BOUGHT FOR: the buyer's answer at checkout, kept on the key.
// A key with no answer, or bought before personal use was sold, is a business key.
export const buyerUseOf = (rec) => (rec?.consent?.use === "personal" ? "personal" : "business");
// The required checkout questions. `personal`: personal use is offered too;
// `only`: a top-up keeps the use its key was bought for.
const USES = { business: { label: "Business or builder use", value: "business" }, personal: { label: "Personal use (US only)", value: "personal" } };
const usesNow = () => (creditsPersonalAllOn() ? { ...USES, personal: { label: "Personal use", value: "personal" } } : USES);
const checkoutQuestions = ({ personal = false, only = null } = {}) => { const u = usesNow(); return [
  { key: "use", label: { type: "custom", custom: "Use" }, type: "dropdown", optional: false, dropdown: { options: only ? [u[only]] : [u.business, ...(personal ? [u.personal] : [])] } },
  { key: "terms", label: { type: "custom", custom: "Terms of Service" }, type: "dropdown", optional: false, dropdown: { options: [{ label: "I agree to the Terms of Service", value: "agreed" }] } },
]; };
// How a pack or top-up checkout is taxed and what it collects. Every checkout
// collects the least location (billing_address_collection "auto": the country,
// and the postal code where it is needed; never a street address). The North
// Carolina report sources a spend by billing ZIP and the state that ZIP is in
// (src/us-zip-state.js), and the VAT records by country. Off
// CREDITS_PERSONAL_ALL: no tax added at sale. On: Stripe Tax computing the tax
// inside the price (an inclusive line, never added on top), for which "auto"
// collects exactly the fields the calculation needs.
const saleTaxFields = () => (creditsPersonalAllOn()
  ? { billing_address_collection: "auto", automatic_tax: { enabled: true } }
  : { billing_address_collection: "auto" });
const lineTaxFields = () => (creditsPersonalAllOn() ? { tax_behavior: "inclusive" } : {});
const PRICE_TAX_SENTENCE = () => (creditsPersonalAllOn() ? "Prices include the sales tax, VAT or GST Stripe calculates where we are registered, shown at checkout." : isHostedService() ? "Prices include North Carolina sales tax where it applies." : "Prices are the full amount charged.");
// The CDN country at checkout start, kept on a checkout that offers personal
// use (metadata credits_where): the second piece of location evidence beside
// the billing country, and the only one a payment with no card carries.
const whereMeta = (personal, country) => (personal ? { credits_where: typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : "none" } : {});
const isRefused = (v) => typeof v === "string" && v.startsWith("refused");
// "<kind>:pending@<ms>" carries when the refusal began, so a refund stuck
// there (a crash between refusing and refunding) is owed after STUCK_MS.
const refusalOutcome = (v) => (isRefused(v) ? String(v).slice(String(v).lastIndexOf(":") + 1).replace(/@\d+$/, "") : null);
const pendingSince = (v) => { const m = /:pending@(\d+)$/.exec(String(v)); return m ? Number(m[1]) : 0; };
const STUCK_MS = 5 * 60_000;
// A refund Stripe accepted but has not finished (status "pending") waits for
// its webhook; one still pending after this long is owed (creditsRefunds).
const SENT_STUCK_MS = 7 * 86_400_000;
// "blocked": a payment from a wallet on the sanctions list, held as blocked
// property: never refunded and never listed as a refund owed.
// "approval": a refused payment made in stablecoins whose wallet screened
// clear: nothing was sent, and it is owed until the operator approves it
// (approveRefusalRefund) or refunds it by hand and marks it.
const refusalRefunded = (v) => { const o = refusalOutcome(v); return o === "refunded" ? true : o === "failed" || o === "blocked" || o === "approval" ? false : null; };
// EU member states and the United Kingdom: VAT is due on digital services to
// a consumer there from the first sale. A buyer billed there is sold credits
// whatever it gives at checkout: with no VAT number, as a consumer (VAT
// inside the price); with one, as a consumer until the number is verified,
// then reverse charged (taxIdVerification, taxIdUpdated).
export const EU_UK = new Set(["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE", "GB"]);
/** A billing location ({ country, state, postal }) from a Stripe address, or null. Only these three are kept. */
function billingOfAddress(addr) {
  const country = addr?.country ? String(addr.country).toUpperCase() : null;
  if (!country) return null;
  const postal = addr.postal_code ? String(addr.postal_code) : null;
  // The checkout collects no street address and often no state: a US
  // location's state is the one its ZIP code is in (src/us-zip-state.js).
  return { country, state: billingStateOf({ country, state: addr.state || null, postal }), postal };
}
/** Where a checkout session was billed ({ country, state, postal }), or null. */
function billingOfSession(session) { return billingOfAddress(session?.customer_details?.address); }
/** Where a sale was billed: the session's location, else the location the payment itself carries (the card form's country and ZIP).
 *  A session that collected only the country ("auto" with the computed tax
 *  off) takes the payment's postal code in the same country, so a US card's
 *  ZIP still places the sale in its state. */
const billingOf = (session, buyer) => {
  const s = billingOfSession(session), c = buyer?.chargeBilling || null;
  if (!s) return c;
  if (!s.postal && c?.postal && c.country === s.country) return c;
  return s;
};
const DAY_MS = 86_400_000;
const SESSION_RE = /^cs_[A-Za-z0-9_]+$/;
const KEY_MAIL_MS = 10 * 60_000; // a key mail not confirmed by then was lost with its server
const KEY_MAIL_TRIES = 3; // the mail about a key is given up once the provider refused it this often
const REVEAL_DIGEST_RE = /^[0-9a-f]{64}$/;
const REVEAL_NONCE_RE = /^[A-Za-z0-9_-]{43}$/;
const sameHex = (a, b) => typeof a === "string" && typeof b === "string" && secretEqual(a, b);
const MICRO = 1_000_000;
// A file written this much later than the newest row was written by a build
// that used the files alone (a rollback); write-through lands within milliseconds.
export const ROLL_FORWARD_GRACE_MS = 60_000;

const DATA_ROOT = () => dataRoot();
// CREDITS_DIR points the key files elsewhere (a test server keeps its own).
const DEFAULT_DIR = () => String(process.env.CREDITS_DIR || "").trim() || join(DATA_ROOT(), "credits");
const readJson = (p) => { try { return JSON.parse(privateReadFile(p)); } catch { return null; } };
function writeJsonAtomic(p, obj) {
  try { privateWriteAtomic(p, JSON.stringify(obj)); return true; } catch { return false; } // private to this user, never through a link
}
export const hashKey = (key) => createHash("sha256").update(String(key)).digest("hex");
// The disable causes the wind-down refund skips: the payment went back to the
// card (refunded), a dispute decides it, or a fraud warning holds it for review
// (/terms "If the service stops": not a balance disabled for a refund or dispute).
export const WINDDOWN_SKIPPED_CAUSES = new Set(["refunded", "disputed", "fraud-warning", "wallet-listed"]);
// A requested refund as one part per payment it draws on. A request written
// before parts existed is one part, on the key's first payment.
export function partsOf(rec) {
  const rr = rec?.refundRequest;
  if (!rr) return [];
  if (Array.isArray(rr.parts)) return rr.parts.map((p) => ({ ...p, ...(Array.isArray(p.failedIds) ? { failedIds: [...p.failedIds] } : {}) }));
  const pi = Array.isArray(rec.paymentIntents) ? rec.paymentIntents[0] || null : null;
  const state = rr.state === "done" ? "done" : rr.state === "failed" ? "failed" : "pending";
  return [{ pi, cents: rr.cents, targetCents: rr.targetCents, state, refundId: rr.refundId || null, ...(Array.isArray(rr.failedIds) ? { failedIds: [...rr.failedIds] } : {}), ...(rr.sentAt ? { sentAt: rr.sentAt } : {}), ...(rr.why ? { why: rr.why } : {}), ...(rr.doneAt ? { doneAt: rr.doneAt } : {}) }];
}
// The request's own state from its parts: done when every part is, failed
// (owed) when any part failed, pending otherwise.
export function withPartsState(rr, parts, now = () => Date.now()) {
  const state = parts.length && parts.every((p) => p.state === "done") ? "done" : parts.some((p) => p.state === "failed") ? "failed" : "pending";
  // `partial` (a request that left a wallet-bought, final part on the key,
  // src/credits.js requestRefundOf) is carried through every state: without it
  // a finished partial request would read as one that closed the key.
  const out = { ...(rr.cause ? { cause: rr.cause } : {}), micro: rr.micro, cents: rr.cents, at: rr.at, state, parts, ...(rr.partial === true ? { partial: true, stayMicro: Number(rr.stayMicro) || 0 } : {}), ...(rr.mail ? { mail: rr.mail } : {}) };
  if (state === "done") out.doneAt = rr.state === "done" && rr.doneAt ? rr.doneAt : new Date(now()).toISOString();
  return out;
}
// The key's history, newest last: charges by tool, purchases, top-ups,
// refunds and new keys, kept to the last HISTORY_MAX entries; byTool keeps
// every tool's running totals.
export const HISTORY_MAX = 300;
export function noteEvent(rec, ev, at = Date.now()) {
  rec.history = [...(Array.isArray(rec.history) ? rec.history : []), { t: at, ...ev }].slice(-HISTORY_MAX);
  if (ev.k === "charge" && ev.slug) {
    const by = { ...(rec.byTool || {}) };
    const cur = Object.hasOwn(by, ev.slug) ? by[ev.slug] : { n: 0, m: 0 };
    if (ev.slug === "__proto__") return;
    by[ev.slug] = { n: (Number(cur.n) || 0) + 1, m: (Number(cur.m) || 0) + (Number(ev.m) || 0) };
    rec.byTool = by;
  }
}
// A balance under its line (with what is held; lowBalanceLineMicro) is low:
// the low-balance notice is sent once each time a charge takes the balance
// across it (src/credits-figures.js, which the copy stating it reads).
import { LOW_BALANCE_MICRO, REVEAL_KEEP_MS, lowBalanceLineMicro } from "./credits-figures.js";
import { responseOn } from "./response-events.js";
import { MALFORMED_KEY_MESSAGE, CREDITS_NOT_CHARGED_SENTENCE, CREDITS_BALANCE_PAGE_PATH, combinedKeyText } from "./credits-key-intake.js";
import { noteCreditsOps } from "./credits-ops-counts.js";
import { noteCreditsKeyUse } from "./credits-key-watch.js";
import { isChargeableAnswer } from "./chargeable-answer.js";
import { cardCasePath } from "./card-case.js";
import { setCreditsRefusalAside } from "./credits-refusal.js";
import { runWithTicked } from "./inner-tool.js";
import { creditsAlsoCountsUnder } from "./credits-also-counts.js";
import { approvalRequestOf, approvedFor, requestApprovalOn, decideApprovalOn, approvalsShown, liveApprovals, hasEndedApprovals, APPROVAL_ID_RE, APPROVAL_RETRY_SECONDS, APPROVAL_PENDING_MS, APPROVAL_USE_MS } from "./credits-approvals.js";
export { REVEAL_KEEP_MS };
// How often expired reveals are deleted even when nothing reads them. A
// sealed key lapses one interval before REVEAL_KEEP_MS, so the sweep has
// deleted it by REVEAL_KEEP_MS, the most /privacy says it is kept.
export const REVEAL_SWEEP_MS = 60_000;
export { LOW_BALANCE_MICRO };
export const usdToMicro = (usd) => Math.round(Number(usd) * MICRO);

// PAID LESS THAN LISTED (a promotion code, CREDITS_PROMO_CODES). A pack or
// top-up loads its full credits, but every money figure follows what the
// buyer paid: the session's amount_total, in cents, when it is under the
// pack's price (0 for a code that takes it all), else the price. A payment
// bought at a discount keeps `cents` as the money paid and `creditCents` as
// the credits it loaded, so every refund and dispute rule (which reads
// `cents`) is capped at what was paid; one without `creditCents` loaded what
// it paid, as before.
export const paidCentsOf = (session, listCents) => {
  const t = Number(session?.amount_total);
  return Number.isInteger(t) && t >= 0 && t < listCents ? t : listCents;
};
/** The promotion code a checkout applied (Stripe's id, never the code a buyer typed), or null. */
export const promoCodeOf = (session) => {
  const d = Array.isArray(session?.discounts) ? session.discounts.find((x) => x && x.promotion_code) : null;
  const v = d ? (typeof d.promotion_code === "string" ? d.promotion_code : d.promotion_code?.id) : null;
  return typeof v === "string" && /^promo_[A-Za-z0-9]{1,64}$/.test(v) ? v : null;
};
export { creditCentsOf, paidShareOf };
/** The credits (micro-USD) a money amount (cents) of one payment stands for: the amount itself unless the payment was discounted. */
export const creditMicroForMoney = (pay, moneyCents) => {
  if (pay?.creditCents == null) return Math.round(Number(moneyCents) * 10_000) || 0;
  const c = Number(pay.cents) || 0;
  return c > 0 ? Math.round((Number(moneyCents) * 10_000 * creditCentsOf(pay)) / c) : 0;
};
/** What a debit of `taken` micro-USD on this key books as a sale. */
export const bookedMicroOf = (rec, taken) => {
  const share = paidShareOf(rec);
  return share == null ? taken : Math.round(taken * share);
};
// The instrument a non-card payment was made with, as a keyed digest kept
// where a card's fingerprint is (stablecoins: the paying wallet). An EVM
// address is compared lowercased; any other address exactly as given.
const walletOfCharge = (details) => {
  const a = details?.type === "crypto" ? details?.crypto?.buyer_address : null;
  if (typeof a !== "string" || !a || a.length > 128) return null;
  return /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : a;
};
// Whether the wallet a stablecoin payment came from is one we refuse on every
// other rail, by cause. On the U.S. sanctions list we screen against (every
// SDN digital currency address in any format: the EVM payment-party set,
// src/sanctions-screen.js, and the full address map the payout screen reads,
// src/tools/sanctions-kit.js sanctionsAddressListed, where a base58 or
// Stellar address matches only exactly): the payment is blocked property, held (never
// refunded to that wallet) and recorded as a sanctions event for the
// blocked-property report, as the refund run holds a refund owed to a listed
// payee. Blocked by this server only (WALLET_BLOCKLIST and the runtime list,
// src/wallet-blocklist-extra.js): refused and refunded. Read from the raw
// address at the claim; only a listed one reaches the sanctions event, and
// none is stored on a key. A list not yet loaded is no hit (on both sets) at a
// claim; a refund reads walletRefundScreen, where it is no answer.
export const walletListed = (wallet) => typeof wallet === "string" && wallet !== ""
  && (screenAddresses([wallet]).reason === "listed" || sanctionsAddressListed(wallet).reason === "listed");
// The same screen at a REFUND, where a list not loaded is no answer: a
// refund goes back to the wallet that paid, so it is sent only on "clear".
// "listed" when either set names the wallet (as walletListed); "unavailable"
// when neither does and either set is not held (the refund waits or is held
// for a person, as scripts/refund-run.js holds one when the list is not
// loaded); "clear" otherwise, and for a charge with no wallet (a card).
export const walletRefundScreen = (wallet) => {
  if (typeof wallet !== "string" || wallet === "") return "clear";
  const evm = screenAddresses([wallet]).reason, full = sanctionsAddressListed(wallet).reason;
  if (evm === "listed" || full === "listed") return "listed";
  return evm === "unavailable" || full === "unavailable" ? "unavailable" : "clear";
};
// The refund screen of a charge, from its payment details: a stablecoin
// charge whose paying address cannot be read (none given, not a string, or
// too long to be one) is no answer, "unavailable", as a list not loaded is:
// a refund goes back to the wallet that paid, so one sent unscreened could
// reach a listed wallet. A charge that is not a stablecoin payment (a card)
// is "clear", as before.
export const chargeRefundScreen = (details) => {
  const wallet = walletOfCharge(details);
  if (wallet) return walletRefundScreen(wallet);
  return details?.type === "crypto" ? "unavailable" : "clear";
};
// Whether a charge was paid in stablecoins (the account's crypto method).
// Stripe returns a refund of one as stablecoins to the wallet that paid, so
// the server never sends it by itself: it is recorded as owed and goes out
// only inside a request the operator makes to approve it
// (approveRefundRequest, approveRefusalRefund, the wind-down pass and an
// approved fraud review), after the same wallet screen. A card charge is
// refunded as before.
export const chargeIsStablecoin = (details) => details?.type === "crypto";
// A stablecoin payment as a seller ad reads it (src/seller-ads-usdc.js): the
// paying wallet, its chain and token, the refund screen's word on the wallet
// and whether this server blocks it. Null for a card.
export const stablecoinOf = (details) => {
  if (!chargeIsStablecoin(details)) return null;
  const wallet = walletOfCharge(details);
  return { wallet, network: String(details.crypto?.network || "") || null, token: String(details.crypto?.token_currency || "") || null, screen: chargeRefundScreen(details), blockedHere: walletBlockedHere(wallet) };
};
// A part of a requested refund that waits for that approval: marked when the
// send was held, not at Stripe and not done.
export const partAwaitsApproval = (p) => p?.approval === "owed" && p.state !== "done" && !p.refundId;
export const walletBlockedHere = (wallet) => typeof wallet === "string" && wallet !== "" && blockedWalletAmong([wallet]) != null;
export const walletRefused = (wallet) => walletListed(wallet) || walletBlockedHere(wallet);

// ONE NORMALIZED EMAIL. The email a balance is found by is normalized once,
// here (trimmed, NFC, lowercased by JS), and a key's record keeps a keyed
// digest of it (`emailDigest`, createCredits below) beside the email as
// given, which the receipts and notices are sent to. The balance page finds
// a record by the digest and never lowercases in SQL, whose lower() follows
// the database's locale and does not agree with JS for every letter ("İ").
// A row an older build wrote (no digest, or the normalized email itself in
// `emailKey`) is rewritten at the next load (migrateBuyerDigests); until then
// the lookup also matches it by that older form.
export function emailKeyOf(email) {
  const e = String(email ?? "").trim().normalize("NFC").toLowerCase();
  return e || null;
}
const recEmailKey = (rec) => (typeof rec?.emailKey === "string" && rec.emailKey ? rec.emailKey : emailKeyOf(rec?.email));

// THE BALANCE PAGE'S TWO LOOKUPS and the expression indexes they use (partial,
// on the credits rows of the shared records table). The collection is written
// into the statement so the planner can match the indexes' predicate.
// An email is looked up twice, each on its own index: by the digest, and by
// the older form (a row not yet given its digest, or one an older build
// wrote during a deploy's overlap or a rollback).
export const CREDITS_LOOKUP_SQL = Object.freeze({
  keyId: (t) => `SELECT id, body FROM ${t} WHERE collection = 'credits' AND id LIKE 'k\\_%' ESCAPE '\\' AND (body->>'keyId') = $1`,
  emailDigest: (t) => `SELECT id, body FROM ${t} WHERE collection = 'credits' AND id LIKE 'k\\_%' ESCAPE '\\' AND (body->>'emailDigest') = $1`,
  email: (t) => `SELECT id, body FROM ${t} WHERE collection = 'credits' AND id LIKE 'k\\_%' ESCAPE '\\' AND COALESCE(body->>'emailKey', lower(body->>'email')) = $1`,
});
export const CREDITS_INDEXES = Object.freeze([
  { name: "credits_email_key_idx", expr: "(COALESCE(body->>'emailKey', lower(body->>'email')))" },
  { name: "credits_key_id_idx", expr: "((body->>'keyId'))" },
  { name: "credits_email_digest_idx", expr: "((body->>'emailDigest'))" },
]);
// Built CONCURRENTLY (writes go on during the build), each statement on a
// connection of its own outside any transaction (Postgres refuses one inside
// a transaction block), never in the boot's schema setup, which runs in one
// transaction under the schema lock. One container builds at a time (the
// lease); an index a failed build left INVALID is dropped and built again.
// The store starts it in the background CREDITS_INDEX_DELAY_MS (default 60 s)
// after its first load; CREDITS_INDEXES=off leaves it to an operator.
export async function ensureCreditsIndexes({ log = console.log } = {}) {
  if (!stateDbEnabled()) return { ran: false, reason: "no-db" };
  const schema = stateDbSchema();
  return withLease("credits-indexes", { ttlMs: 120_000, log }, async () => {
    const have = async () => new Map((await stateQuery(
      `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = ANY($2)`,
      [schema, CREDITS_INDEXES.map((x) => x.name)],
    )).rows.map((r) => [r.name, r.valid === true]));
    const found = await have();
    const built = [], rebuilt = [];
    for (const ix of CREDITS_INDEXES) {
      if (found.get(ix.name) === true) continue;
      if (found.has(ix.name)) {
        await stateStatementOutsideTx(`DROP INDEX CONCURRENTLY IF EXISTS ${schema}.${ix.name}`);
        rebuilt.push(ix.name);
      }
      const t0 = Date.now();
      await stateStatementOutsideTx(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ix.name} ON ${schema}.records ${ix.expr} WHERE collection = 'credits'`);
      built.push(ix.name);
      log(`[credits] index ${ix.name} built concurrently in ${Date.now() - t0} ms${rebuilt.includes(ix.name) ? " (an invalid one was dropped first)" : ""}`);
    }
    return { built, rebuilt };
  });
}
const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
// A key's per-grant day records: only today's are kept.
const pruneGrantDays = (days, day) => Object.fromEntries(Object.entries(days || {}).filter(([, g]) => g?.d === day));
export const microToUsd = (m) => Math.round(Number(m) / 100) / 10000; // 4 dp
// The next 00:00 UTC after `t`: when a daily limit and a grant's daily cap reset.
export const nextUtcMidnight = (t) => { const d = new Date(t); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString(); };
// The tool categories a key may not buy (the holder's "May not buy" rule,
// kept beside its limits as rec.limits.blocked): at most BLOCKED_CATEGORIES_MAX
// category keys, each once. No rule is an empty list.
export const BLOCKED_CATEGORIES_MAX = 64;
const cleanBlocked = (list) => [...new Set((Array.isArray(list) ? list : []).filter((c) => typeof c === "string" && /^[a-z0-9][a-z0-9-]{0,59}$/.test(c)))].slice(0, BLOCKED_CATEGORIES_MAX);
const blockedOf = (rec) => cleanBlocked(rec?.limits?.blocked);
// A key's current UTC day as its holder sees it: what was spent today, what is
// held for calls still running, the holder's own limits, what the daily limit
// leaves and when it resets. Read from the same fields the gate checks
// (daySpent, heldMicro, limits), so the page and the refusal agree.
export function todayOf(rec, t) {
  const day = utcDay(t);
  const spent = rec?.daySpent && rec.daySpent.d === day ? Number(rec.daySpent.m) || 0 : 0;
  const held = Number(rec?.heldMicro) || 0;
  const lim = rec?.limits || {};
  const daily = Number(lim.dailyMicro) || 0, perCall = Number(lim.perCallMicro) || 0;
  return { day, spentUsd: microToUsd(spent), heldUsd: microToUsd(held), dailyLimitUsd: daily > 0 ? microToUsd(daily) : null, perCallLimitUsd: perCall > 0 ? microToUsd(perCall) : null, leftTodayUsd: daily > 0 ? microToUsd(Math.max(0, daily - spent - held)) : null, resetsAt: nextUtcMidnight(t) };
}
// What one connector grant spent and holds on a key today (rec.grantDays).
export function grantDayOf(rec, grantId, t) {
  const g = rec?.grantDays && Object.hasOwn(rec.grantDays, grantId) ? rec.grantDays[grantId] : null;
  const live = g && g.d === utcDay(t);
  return { spentTodayUsd: live ? microToUsd(Number(g.s) || 0) : 0, heldUsd: live ? microToUsd(Number(g.h) || 0) : 0, resetsAt: nextUtcMidnight(t) };
}

// RETENTION (/privacy prints these periods; the daily pass is
// src/ledger-retention.js). A key's record is kept for the life of its
// balance and CREDITS_REDUCE_YEARS after its last activity (North Carolina's
// period for sales tax records), then reduced to what the tax and accounting
// records still need (the amounts, the dates, the billing country and state
// and the tax status: no email, digest, card, customer, postal code, tax ID,
// session, consent or history), and that reduced record is deleted
// CREDITS_STUB_YEARS after the last activity (the sales ledger's period), and
// never sooner than CREDITS_REMIT_KEEP_YEARS after a balance on it was
// reported to North Carolina as unclaimed property; such a record is not
// reduced either (it keeps the owner's email and digest) until
// CREDITS_REMIT_KEEP_YEARS after that report. A record with money on it
// (a balance, a hold, a refund or a dispute not yet decided) is never touched.
export const CREDITS_REDUCE_YEARS = 3;
export const CREDITS_STUB_YEARS = 7;
export const CREDITS_REMIT_KEEP_YEARS = 5;
const yearsBack = (t, years) => { const d = new Date(t); d.setUTCFullYear(d.getUTCFullYear() - years); return d.getTime(); };
const msOf = (v) => { const n = typeof v === "number" ? v : Date.parse(v); return Number.isFinite(n) ? n : 0; };
/** The last time anything happened on a key's record (ms; 0 when undated). */
export function creditRecordLastActivity(rec) {
  if (!rec || typeof rec !== "object") return 0;
  let last = Math.max(creditActivityAt(rec), msOf(rec.lastActivityAt));
  for (const h of Array.isArray(rec.history) ? rec.history : []) last = Math.max(last, msOf(h?.t));
  for (const r of Array.isArray(rec.remitted) ? rec.remitted : []) last = Math.max(last, msOf(r?.at));
  for (const d of Object.values(rec.disputes && typeof rec.disputes === "object" ? rec.disputes : {})) last = Math.max(last, msOf(d?.at), msOf(d?.closedAt));
  last = Math.max(last, msOf(rec.disputeAt), msOf(rec.disputeClosedAt), msOf(rec.fraudReview?.at), msOf(rec.refundRequest?.doneAt));
  return last;
}
/** What a key's record keeps once reduced (see RETENTION above). */
export function reducedCreditRecord(rec, at, lastAt) {
  const b = rec.billing && typeof rec.billing === "object" ? rec.billing : null;
  const n = (v) => Number(v) || 0;
  return {
    keyId: rec.keyId, createdAt: rec.createdAt || null, lastUsedAt: rec.lastUsedAt || null,
    lastActivityAt: new Date(lastAt).toISOString(), reducedAt: new Date(at).toISOString(),
    balanceMicro: n(rec.balanceMicro), heldMicro: 0, loadedMicro: n(rec.loadedMicro), spentMicro: n(rec.spentMicro),
    ...(rec.refundedMicro ? { refundedMicro: n(rec.refundedMicro) } : {}), calls: n(rec.calls),
    ...(rec.pack ? { pack: rec.pack } : {}),
    ...(rec.disabled ? { disabled: true, disabledReason: rec.disabledReason || "operator" } : {}),
    ...(rec.combinedInto ? { combinedInto: rec.combinedInto } : {}),
    billing: b ? { country: b.country || null, ...(b.state ? { state: b.state } : {}) } : null,
    ...(rec.taxIdStatus ? { taxIdStatus: rec.taxIdStatus } : {}),
    ...(rec.taxAtSale === true ? { taxAtSale: true, taxCents: n(rec.taxCents) } : {}),
    ...(Array.isArray(rec.payments) ? { payments: rec.payments.map((p) => ({ at: p?.at ?? null, kind: p?.kind || null, cents: n(p?.cents), ...(p?.creditCents != null ? { creditCents: n(p.creditCents) } : {}), ...(p?.refundedCents ? { refundedCents: n(p.refundedCents) } : {}) })) } : {}),
    ...(Array.isArray(rec.remitted) ? { remitted: rec.remitted.map((r) => ({ reference: r?.reference ?? null, micro: n(r?.micro), at: r?.at ?? null })) } : {}),
  };
}

/**
 * @param {object} deps
 * @param {import("stripe")} deps.stripe
 * @param {string} deps.baseUrl
 * @param {string} [deps.storeDir]
 * @param {(sale:object)=>void} [deps.onDebit]   accounting hook per charged call
 * @param {(sale:object)=>void} [deps.onLoad]    accounting hook per pack purchase
 * @param {(n:object)=>void} [deps.onLowBalance] a charge took a key under its low-balance line (sales on)
 * @param {(n:object)=>void} [deps.onRefund]     a refund the holder asked for was taken: once per request, whatever its state
 * @param {(r:object)=>void} [deps.onReceipt]    a purchase or top-up was loaded (sales on)
 * @param {()=>number} [deps.now]
 * @param {(s:string)=>void} [deps.log]
 */
// True when the answer was served with no handler run that this hold pays
// for: the pre-paywall gateway cache (it marks req.gatewayCacheHit) or an
// idempotent replay of a call this key already paid for.
function servedWithoutRun(req, res) {
  return req?.gatewayCacheHit === true
    || String(res.getHeader?.("X-Idempotent-Replay") || "").toLowerCase() === "true"
    // A sponsored first call (src/charge-waiver.js): the hold goes back.
    || chargeWaived(req)
    // A stream our own time limit cut with no usage reported
    // (src/stream-cap-cut.js): what it did not deliver is never debited.
    || streamCapCutTakesNothing(req);
}

export function createCredits({ stripe, baseUrl, storeDir, onDebit, onLoad, onLowBalance = null, onReceipt = null, onRefund = null, onNewKey = null, onCombined = null, onRevoked = null, onSpendLimit = null, onApprovalAsk = null, onTaxVerified = null, onKeyMailGivenUp = null, startLinks = () => [], tagSecret = null, recordSanctions = recordSanctionsEvent, walletRefundOwed = null, purchaseTermsFloor = creditsPurchaseTermsFloor, purchaseTermsCoveredAt = creditsPurchaseTermsCoveredAt, heldRefusalRefs = () => sanctionsEventPaymentRefs({ kind: "blocked-payment", via: HELD_REFUSAL_VIA }), now = () => Date.now(), log = console.log }) {
  const dir = storeDir || DEFAULT_DIR();
  try { ensurePrivateDir(dir); } catch { /* writes fail loudly below */ }
  const SESSIONS = join(dir, "_sessions.json"); // sessionId -> key hash (claim-once)
  const WARNED = join(dir, "_warned.json"); // paymentIntent -> { at } (a fraud warning before any key)
  const REVEALS = join(dir, "_reveals.json"); // sessionId -> a sealed key for the buying browser's one reveal
  const recPath = (hash) => join(dir, `k_${hash}.json`);
  const usePg = stateDbEnabled();
  const cache = new Map(); // hash -> record (write-through; file backend only)
  // BUYER DIGESTS. What a key's record keeps to match one buyer across
  // purchases: a keyed digest (HMAC under tagSecret, the key the Stripe-facing
  // tags use) of the normalized email (`emailDigest`) and of the card's
  // fingerprint or the paying wallet's digest (`cardDigest`), never the
  // fingerprint itself. The email as given stays on the record only because
  // the receipts and notices are sent to it. A record an older build wrote
  // (`emailKey`, the normalized email, and `cardFingerprint`, the raw
  // fingerprint) is rewritten by migrateBuyerDigests; until then every match
  // below also compares that older form, so no buyer is missed meanwhile.
  const digestOf = (kind, v) => (tagSecret ? createHmac("sha256", tagSecret) : createHash("sha256")).update(`credits-${kind}|${String(v)}`).digest("hex").slice(0, 32);
  const emailDigestOf = (email) => { const k = emailKeyOf(email); return k ? digestOf("email", k) : null; };
  const cardDigestOf = (fingerprint) => (typeof fingerprint === "string" && fingerprint ? digestOf("card", fingerprint) : null);
  // `e` is a normalized email (emailKeyOf), `d` its digest.
  const recHasEmail = (rec, e, d = emailDigestOf(e)) => Boolean(e && rec) && ((typeof rec.emailDigest === "string" && rec.emailDigest === d) || recEmailKey(rec) === e);
  // `buyer` as buyerOf answers it: { cardFingerprint (raw, never stored), cardDigest }.
  const recHasCard = (rec, buyer) => Boolean(rec && buyer?.cardDigest) && (rec.cardDigest === buyer.cardDigest || (Array.isArray(rec.combinedCards) && rec.combinedCards.includes(buyer.cardDigest)) || (typeof rec.cardFingerprint === "string" && rec.cardFingerprint !== "" && rec.cardFingerprint === buyer.cardFingerprint));
  // A PAYING WALLET (a top-up paid over MPP, src/credits-purchase.js): the
  // key's record keeps a keyed digest of the address on the payment it made
  // and on the reservation that precedes it, never the address (the purchase
  // row keeps that, since a repayment can go only to it).
  const walletDigestOf = (address) => (typeof address === "string" && /^0x[0-9a-fA-F]{40}$/.test(address) ? digestOf("wallet", address.toLowerCase()) : null);
  /** A payment entry a wallet made on this route: final, never refunded on request. */
  const isWalletPay = (p) => p?.rail === WALLET_PAY_RAIL;
  const pendingLoadsOf = (rec) => (rec?.pendingLoads && typeof rec.pendingLoads === "object" ? rec.pendingLoads : {});
  /** Credits reserved on a key for purchases still being settled, in micro. */
  const pendingMicroOf = (rec) => Object.values(pendingLoadsOf(rec)).reduce((a, r) => a + (Number(r?.micro) || 0), 0);
  /** Something on the key is mid-flight: a held call, or a purchase being settled. */
  const inFlight = (rec) => (Number(rec?.heldMicro) || 0) > 0 || Object.keys(pendingLoadsOf(rec)).length > 0;
  /** A refund request that left the wallet-bought share on the key and is finished: the key reads as one with no request. */
  const partialDone = (rr) => Boolean(rr && rr.partial === true && rr.state === "done");
  /** A refund request that closes the key to spending and loading (not one that left a share on it). */
  const closingRequest = (rec) => Boolean(rec?.refundRequest && rec.refundRequest.partial !== true);
  // One record's older fields rewritten as digests (true when it changed).
  function digestRecord(rec) {
    if (!rec || typeof rec !== "object") return false;
    let changed = false;
    if (!(typeof rec.emailDigest === "string" && rec.emailDigest)) {
      const d = emailDigestOf(rec.email || rec.emailKey);
      if (d) { rec.emailDigest = d; changed = true; }
    }
    if (Object.hasOwn(rec, "emailKey")) { delete rec.emailKey; changed = true; }
    if (Object.hasOwn(rec, "cardFingerprint")) {
      if (!rec.cardDigest) { const c = cardDigestOf(rec.cardFingerprint); if (c) rec.cardDigest = c; }
      delete rec.cardFingerprint; changed = true;
    }
    return changed;
  }

  const load = (hash) => cache.get(hash) || (() => { const r = readJson(recPath(hash)); if (r) cache.set(hash, r); return r; })();
  function save(hash, rec) { cache.set(hash, rec); writeJsonAtomic(recPath(hash), rec); idxPut(hash, rec); }
  // The file store's lookup index (key id -> hash, email -> hashes), built on
  // the first lookup from the files and kept by every write here, so the
  // balance page reads one record instead of every key file.
  let fileIdx = null;
  function idxForget(hash) {
    const o = fileIdx?.of.get(hash);
    if (!o) return;
    fileIdx.of.delete(hash);
    if (o.k && fileIdx.byKeyId.get(o.k) === hash) fileIdx.byKeyId.delete(o.k);
    const set = fileIdx.byEmail.get(o.e);
    if (set) { set.delete(hash); if (!set.size) fileIdx.byEmail.delete(o.e); }
  }
  function idxPut(hash, rec) {
    if (!fileIdx) return;
    idxForget(hash);
    if (!rec) return;
    const k = typeof rec.keyId === "string" ? rec.keyId : "", e = recEmailKey(rec) || "";
    fileIdx.of.set(hash, { k, e });
    if (k) fileIdx.byKeyId.set(k, hash);
    if (e) { let set = fileIdx.byEmail.get(e); if (!set) fileIdx.byEmail.set(e, (set = new Set())); set.add(hash); }
  }
  function fileIndex() {
    if (!fileIdx) {
      fileIdx = { byKeyId: new Map(), byEmail: new Map(), of: new Map() };
      for (const f of keyFiles()) { const hash = f.slice(2, -5); idxPut(hash, load(hash)); }
    }
    return fileIdx;
  }
  const sessionsIdx = () => readJson(SESSIONS) || {};
  const warnedIdx = () => readJson(WARNED) || {};
  const keyFiles = () => { try { return readdirSync(dir).filter((f) => f.startsWith("k_") && f.endsWith(".json")); } catch { return []; } };

  // ---- state database primitives ------------------------------------------
  const COLL = "credits";
  const recId = (hash) => `k_${hash}`;
  const RT = () => `${stateDbSchema()}.records`;
  const pgGet = async (id) => (await stateQuery(`SELECT body FROM ${RT()} WHERE collection = $1 AND id = $2`, [COLL, id])).rows[0]?.body ?? null;
  const pgPutIfAbsent = async (id, body) => (await stateQuery(`INSERT INTO ${RT()} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO NOTHING`, [COLL, id, JSON.stringify(body)])).rowCount === 1;
  // Every key row: the underscore in the prefix is literal.
  const pgKeys = async () => (await stateQuery(`SELECT id, body FROM ${RT()} WHERE collection = $1 AND id LIKE 'k\\_%' ESCAPE '\\' ORDER BY id`, [COLL])).rows.map((r) => ({ hash: r.id.slice(2), rec: r.body }));
  // Every key row without its history: the readers that walk every key (the
  // operator status, the owed-refunds word) never read the history, so the
  // database leaves it out of the rows it sends.
  const pgKeysLite = async () => (await stateQuery(`SELECT id, body - 'history' AS body FROM ${RT()} WHERE collection = $1 AND id LIKE 'k\\_%' ESCAPE '\\' ORDER BY id`, [COLL])).rows.map((r) => ({ hash: r.id.slice(2), rec: r.body }));
  // The key rows one balance-page lookup needs, found by the database: by key
  // id, or every row bought with an email.
  // (CREDITS_LOOKUP_SQL, on their expression indexes once built.)
  const pgKeysByKeyId = async (keyId) => (await stateQuery(CREDITS_LOOKUP_SQL.keyId(RT()), [keyId])).rows.map((r) => ({ hash: r.id.slice(2), rec: r.body }));
  const pgKeysByEmail = async (digest, email) => {
    const byId = new Map();
    for (const r of (await stateQuery(CREDITS_LOOKUP_SQL.emailDigest(RT()), [digest])).rows) byId.set(r.id, r.body);
    for (const r of (await stateQuery(CREDITS_LOOKUP_SQL.email(RT()), [email])).rows) if (!byId.has(r.id)) byId.set(r.id, r.body);
    return [...byId].map(([id, body]) => ({ hash: id.slice(2), rec: body }));
  };
  // Every key row an older build wrote (no digest, a normalized email in
  // `emailKey` or a raw card fingerprint) is rewritten under its row lock
  // (digestRecord): computed in JS, every other field left as it is.
  async function migrateBuyerDigestsPg() {
    const rows = (await stateQuery(`SELECT id FROM ${RT()} WHERE collection = $1 AND id LIKE 'k\\_%' ESCAPE '\\' AND ((body ? 'emailKey') OR (body ? 'cardFingerprint') OR (NOT (body ? 'emailDigest') AND COALESCE(body->>'email', '') <> ''))`, [COLL])).rows;
    let n = 0;
    for (const r of rows) {
      if (await mutatePgNow(r.id.slice(2), (rec) => (digestRecord(rec) ? { rec, result: true } : { result: false }))) n++;
    }
    if (n) log(`[credits] rewrote ${n} key record(s) with keyed buyer digests`);
    return n;
  }
  // Write-through to the directory while it is there, so a rollback reads
  // current balances. Best effort: a failure is logged once, never the verdict.
  let throughWarned = false;
  const through = (path, body) => {
    if (!usePg || !existsSync(dir)) return;
    if (!writeJsonAtomic(path, body) && !throughWarned) { throughWarned = true; log(`[credits] write-through to ${dir} failed (the database row is the record)`); }
  };
  // The file store's claim index (and the warned and reveal indexes) change
  // only through updateJsonIndex: re-read, decided and rewritten under the
  // index's lock file in one event-loop turn, so a claim never writes back a
  // copy read before another claim (in this process or another sharing the
  // directory) and drops it. Claim-once: true only when THIS call added it.
  const claimSessionFile = (sessionId, value) => updateJsonIndex(SESSIONS, (idx) => {
    if (idx[sessionId]) return { result: false };
    idx[sessionId] = value;
    return { write: true, result: true };
  });
  // The database's index row mirrored to the file (write-through), merged
  // into what the file holds, so two mirrors finishing out of order keep
  // both entries.
  const throughIndex = async (index) => {
    if (!usePg || !existsSync(dir) || !index) return;
    await updateJsonIndex(SESSIONS, (idx) => {
      let write = false;
      for (const [k, v] of Object.entries(index)) if (idx[k] !== v) { idx[k] = v; write = true; }
      return { write };
    }).catch(() => { if (!throughWarned) { throughWarned = true; log(`[credits] write-through to ${dir} failed (the database row is the record)`); } });
  };
  async function importDir() {
    const files = (() => { try { return readdirSync(dir); } catch { return []; } })();
    let bytes = 0, n = 0;
    for (const f of files) {
      const id = f.startsWith("k_") && f.endsWith(".json") ? f.slice(0, -5) : f === "_sessions.json" ? "_sessions" : f === "_warned.json" ? "_warned" : null;
      if (!id) continue;
      const body = readJson(join(dir, f));
      if (!body) continue;
      await pgPutIfAbsent(id, body);
      try { bytes += statSync(join(dir, f)).size; } catch { /* counted as 0 */ }
      if (id.startsWith("k_")) n++;
    }
    log(`[credits] imported ${n} key record(s) from ${dir} into the state database`);
    return { bytes, records: n };
  }
  // Roll-forward (the shape of json-document's reimportIfFileNewer): a key
  // file or the index written after the newest row, beyond the write-through
  // grace, was written by the previous build running on the files alone (a
  // rollback window): every key record and the index are re-read with the
  // FILE WINNING per id, and the replacement is logged.
  async function rollForwardIfFilesNewer() {
    const files = (() => { try { return readdirSync(dir).filter((f) => (f.startsWith("k_") && f.endsWith(".json")) || f === "_sessions.json" || f === "_warned.json"); } catch { return []; } })();
    let mtime = 0;
    for (const f of files) { try { mtime = Math.max(mtime, statSync(join(dir, f)).mtimeMs); } catch { /* gone */ } }
    if (!mtime) return 0;
    const newest = await stateQuery(`SELECT max(updated_at) AS at FROM ${RT()} WHERE collection = $1`, [COLL]);
    let rowAt = newest.rows[0]?.at ? new Date(newest.rows[0].at).getTime() : 0;
    if (!rowAt) { const mark = await imports.done(basename(dir)); rowAt = mark?.importedAt ? new Date(mark.importedAt).getTime() : 0; }
    if (!rowAt || mtime <= rowAt + ROLL_FORWARD_GRACE_MS) return 0;
    let keys = 0, index = 0;
    for (const f of files) {
      const body = readJson(join(dir, f));
      if (!body) continue;
      const id = f.slice(0, -5);
      await stateQuery(`INSERT INTO ${RT()} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`, [COLL, id, JSON.stringify(body)]);
      if (id.startsWith("k_")) keys++; else index++;
    }
    log(`[credits] rolled forward ${keys} key record(s) and ${index} index from ${dir}: the files were written ${Math.round((mtime - rowAt) / 1000)} s after the newest row (a rollback window), the files win`);
    return keys + index;
  }
  // The first load (import once, roll forward, sweep abandoned holds) is
  // retried until it lands: a failed attempt is forgotten, so the next call
  // tries again, and a background timer retries for a store nobody calls.
  const loader = usePg ? retryingLoad("[credits]", async () => {
    await importOnce(basename(dir), { source: dir, run: importDir });
    await rollForwardIfFilesNewer();
    await migrateBuyerDigestsPg();
    await sweepAbandonedHolds().catch((e) => log(`[credits] hold sweep failed: ${String(e?.message || e).slice(0, 120)}`));
  }, { log }) : null;
  const readyP = () => (loader ? loader.ready() : Promise.resolve());
  if (loader) { trackStoreReady(loader.eventually); readyP().catch(() => {}); }
  // The lookup indexes, in the background once the store has loaded (ensureCreditsIndexes).
  if (loader && String(process.env.CREDITS_INDEXES || "").toLowerCase() !== "off") {
    const delay = Math.max(0, Number(process.env.CREDITS_INDEX_DELAY_MS ?? 60_000) || 0);
    Promise.resolve(loader.eventually).then(() => {
      const t = setTimeout(() => { ensureCreditsIndexes({ log }).catch((e) => log(`[credits] index build failed (the lookups run without it): ${String(e?.message || e).slice(0, 160)}`)); }, delay);
      t.unref?.();
    }, () => {});
  }

  // ---- abandoned holds (database only) --------------------------------------
  // Each hold on the database is also an entry `holds[id] = { m, at }` on the
  // key's row. A settle or release that could not land after its retries
  // leaves the entry (and the money in heldMicro); the sweep, at the first
  // load and every few minutes, returns every entry older than
  // CREDITS_ABANDONED_HOLD_MS that no request in this process still holds,
  // and logs it. Held micro-dollars with no entry (holds placed by a build
  // without entries) are returned the same way once the row has been quiet
  // for that long. A settle that arrives for a swept hold takes nothing.
  // A hold marked settling (its call answered a final 200, marked as the
  // response ends with the amount the debit takes) is never returned: the
  // sweep turns it into spend and books the sale, and a settle that lands
  // later moves nothing and books nothing.
  const liveHolds = new Set(); // hold ids of requests in flight here
  // A request in flight refreshes its hold's `at` every third of the window,
  // so a sweep on another container (which cannot see this process's
  // liveHolds) never returns a hold a running request still holds.
  const holdRefreshers = new Map(); // hold id -> interval
  function keepHoldFresh(hash, holdId) {
    if (!usePg || !holdId || holdRefreshers.has(holdId)) return;
    const started = Date.now();
    const t = setInterval(() => {
      // Refreshed for the run's whole life: the settle or release that decides
      // the hold stops it (later()). Only a hold whose response never ends is
      // left to the sweep, after holdRefreshMaxMs().
      if (Date.now() - started > holdRefreshMaxMs()) { stopHoldFresh(holdId); return; }
      mutatePgNow(hash, (rec) => {
        const h = rec?.holds?.[holdId];
        if (!h) return { result: false };
        rec.holds = { ...rec.holds, [holdId]: { ...h, at: now() } };
        return { rec, result: true };
      }).then((still) => { if (still === false) stopHoldFresh(holdId); }).catch(() => { /* the next tick tries again */ });
    }, Math.max(250, Math.floor(abandonedHoldMs() / 3)));
    t.unref?.();
    holdRefreshers.set(holdId, t);
  }
  function stopHoldFresh(holdId) {
    const t = holdId ? holdRefreshers.get(holdId) : null;
    if (t) { clearInterval(t); holdRefreshers.delete(holdId); }
  }
  const holdTotal = (holds) => Object.values(holds || {}).reduce((a, h) => a + (Number(h?.m) || 0), 0);
  async function sweepAbandonedHolds() {
    if (!usePg) return { released: 0, micro: 0 };
    const age = abandonedHoldMs();
    const cut = now() - age;
    const rows = (await stateQuery(`SELECT id, updated_at FROM ${RT()} WHERE collection = $1 AND id LIKE 'k\\_%' ESCAPE '\\' AND (body->>'heldMicro')::bigint > 0`, [COLL])).rows;
    let released = 0, micro = 0, settled = 0, settledMicro = 0;
    for (const row of rows) {
      const hash = row.id.slice(2);
      const quietRow = new Date(row.updated_at).getTime() < cut;
      const out = await mutatePgNow(hash, (rec) => {
        if (!rec || !(rec.heldMicro > 0)) return { result: null };
        const holds = { ...(rec.holds || {}) };
        let back = 0, leaving = 0, n = 0;
        const spends = []; // settling holds: [id, held, taken, slug, via, run key, buyer origin]
        for (const [id, h] of Object.entries(holds)) {
          if (liveHolds.has(id) || !(Number(h?.at) < cut)) continue;
          const held = Number(h.m) || 0;
          leaving += held;
          if (h.s) { const taken = Math.max(0, Math.min(held, Number(h.s.m) || 0)); spends.push([id, held, taken, h.s.slug ?? null, h.s.via ?? null, h.r ?? null, h.s.o ?? null]); back += held - taken; grantHoldDone(rec, h, held, taken); }
          else { back += held; n++; grantHoldDone(rec, h, held, 0); }
          delete holds[id];
        }
        // Held money no entry accounts for, on a row nobody has touched for the whole window.
        const untracked = rec.heldMicro - leaving - holdTotal(holds);
        if (quietRow && untracked > 0 && ![...liveHolds].some((id) => id.startsWith(`${hash.slice(0, 12)}:`))) { back += untracked; leaving += untracked; n++; }
        if (!n && !spends.length) return { result: null };
        const spent = spends.reduce((a, x) => a + x[2], 0);
        leaving = Math.min(leaving, rec.heldMicro);
        back = Math.max(0, Math.min(back, leaving - spent));
        rec.holds = holds;
        rec.heldMicro -= leaving; rec.balanceMicro += back; rec.spentMicro = (rec.spentMicro || 0) + spent;
        let low = null;
        if (spends.length) {
          const at = now();
          rec.calls = (rec.calls || 0) + spends.length; rec.lastUsedAt = new Date(at).toISOString();
          rec.settledHolds = recentSettled({ ...(rec.settledHolds || {}), ...Object.fromEntries(spends.map(([id, held, taken, , , r]) => [id, { m: taken, h: held, at, booked: true, ...(r ? { r } : {}) }])) });
          for (const sp of spends) sp.push(debitParts(rec, sp[2], drawTaxed(rec, sp[2])));
          for (const [, , taken, slug] of spends) note(rec, { k: "charge", slug: slug ?? null, m: taken });
          if (lowCrossed(rec, spent)) low = lowNotice(rec);
        }
        const keyId = rec.keyId;
        const billing = rec.billing || null;
        return { rec, result: { n, back, s: spends.length, spent, keyId }, after: () => { for (const [, , , slug, via, r, o, parts] of spends) for (const [m, taxStatus] of parts || []) bookDebit(rec, { slug, priceUsd: microToUsd(bookedMicroOf(rec, m)), keyId, via, buyerOrigin: o, billing, taxStatus, ...(r ? { runKey: r } : {}) }); low?.(); } };
      });
      if (out?.n) { released += out.n; micro += out.back; log(`[credits] released ${out.n} abandoned hold(s) on key ${out.keyId} ($${microToUsd(out.back)}): no settle or release landed within ${Math.round(age / 1000)} s`); }
      if (out?.s) { settled += out.s; settledMicro += out.spent; log(`[credits] debited ${out.s} settling hold(s) on key ${out.keyId} ($${microToUsd(out.spent)}): their calls answered 200 and no settle landed within ${Math.round(age / 1000)} s`); }
    }
    return { released, micro, settled, settledMicro };
  }
  if (usePg) {
    const every = Math.max(60_000, Math.min(15 * 60_000, Math.floor(abandonedHoldMs() / 2)));
    const t = setInterval(() => { if (loader.isLoaded()) sweepAbandonedHolds().catch((e) => log(`[credits] hold sweep failed: ${String(e?.message || e).slice(0, 120)}`)); }, every);
    t.unref?.();
  }
  // One key's record, moved under its row lock: `fn(rec)` answers
  // { rec?, result, after? }; `rec` is written back, `after` runs once it is.
  async function mutatePg(hash, fn) {
    await readyP();
    return mutatePgNow(hash, fn);
  }
  async function mutatePgNow(hash, fn) {
    const out = await withStateTx(async (c) => {
      const r = await c.query(`SELECT body FROM ${RT()} WHERE collection = $1 AND id = $2 FOR UPDATE`, [COLL, recId(hash)]);
      const o = fn(r.rows[0]?.body ?? null);
      if (o.rec) await c.query(`UPDATE ${RT()} SET body = $3::jsonb, updated_at = now() WHERE collection = $1 AND id = $2`, [COLL, recId(hash), JSON.stringify(o.rec)]);
      if (o.inTx) await o.inTx(c); // written with the record, or neither is
      return o;
    });
    if (out.rec) through(recPath(hash), out.rec);
    if (out.after) { try { out.after(); } catch { /* accounting never breaks serving */ } }
    return out.result;
  }
  // The file backend's counterpart of the row lock: the key file is re-read
  // from disk (never this process's cached copy), decided and rewritten under
  // its own lock file in one synchronous section, so a hold, debit, release,
  // top-up or refund in another process sharing the directory is never
  // written over. A lock that cannot be taken throws (EINDEXLOCK) before
  // anything moved: an authorize answers the gate's retryable 503, a settle
  // or release is retried (fileNowOrLater).
  const recLock = (hash) => `${recPath(hash)}.lock`;
  function lockedRecord(hash, fn) {
    return withFileLockSync(recLock(hash), (stillHeld) => {
      const write = (rec) => {
        stillHeld();
        privateWriteAtomic(recPath(hash), JSON.stringify(rec));
        cache.set(hash, rec); idxPut(hash, rec);
      };
      return fn(finishCombine(readJson(recPath(hash)), write), write, stillHeld);
    });
  }
  // A COMBINE IN TWO FILES (combineBalances on the file store). Both records'
  // locks are held, and the writes are: the kept record marked `combineIn`
  // (nothing moved), the moved record closed and carrying the kept record as
  // it will be (`combineOut`; this one write is the combine), the kept record
  // written, the copy dropped. A process that dies in between leaves the
  // mark, and whoever next locks the kept record ends it here before it reads
  // a balance: the moved record says whether the combine happened. So the
  // money is on one of the two at every step, and never on both.
  function finishCombine(rec, write) {
    const mark = rec?.combineIn;
    if (!mark) return rec;
    // The moved record is found by its key id when it was given a new key since.
    let from = readJson(recPath(mark.from));
    if (!from && !existsSync(recPath(mark.from)) && mark.fromId) for (const f of keyFiles()) { const r = readJson(join(dir, f)); if (r?.keyId === mark.fromId) { from = r; break; } }
    // A moved record that cannot be read decides nothing: fail closed.
    if (!from) throw Object.assign(new Error("an unfinished combine cannot be read"), { code: "EINDEXLOCK" });
    const next = from.combineOut?.id === mark.id ? from.combineOut.kept : { ...rec };
    delete next.combineIn;
    write(next);
    return next;
  }
  function finishCombinesFile() {
    for (const f of keyFiles()) {
      const hash = f.slice(2, -5), rec = readJson(join(dir, f));
      try {
        if (rec?.combineIn) lockedRecord(hash, () => null);
        else if (rec?.combineOut && !readJson(recPath(rec.combineOut.to))?.combineIn) mutateFile(hash, (r) => { if (!r?.combineOut) return { result: false }; delete r.combineOut; return { rec: r, result: true }; });
      } catch (e) { log(`[credits] an unfinished combine is ended by the next use of its balance (${String(e?.message || e).slice(0, 80)})`); }
    }
  }
  function mutateFile(hash, fn) {
    const out = lockedRecord(hash, (rec, write) => { const o = fn(rec); if (o.rec) write(o.rec); return o; });
    if (out.after) { try { out.after(); } catch { /* accounting never breaks serving */ } }
    return out.result;
  }
  const mutate = usePg ? mutatePg : mutateFile;
  // The file store's records rewritten with digests (migrateBuyerDigestsPg
  // on the database), once, when the store is made.
  function migrateBuyerDigestsFile() {
    let n = 0;
    for (const f of keyFiles()) {
      try { if (mutateFile(f.slice(2, -5), (rec) => (digestRecord(rec) ? { rec, result: true } : { result: false }))) n++; } catch { /* the next start tries again; the matches read both forms */ }
    }
    if (n) log(`[credits] rewrote ${n} key record(s) with keyed buyer digests`);
    return n;
  }
  if (!usePg) { finishCombinesFile(); finishCombinesFile(); migrateBuyerDigestsFile(); }
  const readRec = usePg ? async (hash) => { await readyP(); return pgGet(recId(hash)); } : load;
  const allKeys = usePg ? async () => { await readyP(); return pgKeys(); } : () => keyFiles().map((f) => ({ hash: f.slice(2, -5), rec: readJson(join(dir, f)) })).filter((x) => x.rec);
  const allKeysLite = usePg ? async () => { await readyP(); return pgKeysLite(); } : allKeys;
  // The record(s) for one key id, or bought with one email: a lookup, never a
  // walk of every key. Each hit is checked against the record itself.
  async function keysByKeyId(keyId) {
    if (typeof keyId !== "string" || !keyId) return [];
    if (usePg) { await readyP(); return (await pgKeysByKeyId(keyId)).filter((x) => x.rec?.keyId === keyId); }
    const hash = fileIndex().byKeyId.get(keyId);
    const rec = hash ? load(hash) : null;
    return rec && rec.keyId === keyId ? [{ hash, rec }] : [];
  }
  async function keysByEmail(email) {
    if (!email) return [];
    const k = emailKeyOf(email);
    if (!k) return [];
    const d = emailDigestOf(k);
    if (usePg) { await readyP(); return (await pgKeysByEmail(d, k)).filter((x) => recHasEmail(x.rec, k, d)); }
    return [...(fileIndex().byEmail.get(k) || [])].map((hash) => ({ hash, rec: load(hash) })).filter((x) => x.rec && recHasEmail(x.rec, k, d));
  }
  /** Whether a key is held by any spelling of one inbox: `inboxOf` folds an
   *  email to its inbox, and every record's email is folded and compared here
   *  (a starter grant asks this, only while the day has one left; nothing more is kept on a record). */
  async function inboxHoldsKey(email, inboxOf) {
    const want = inboxOf(email);
    if (!want) return false;
    const emails = usePg
      ? (await readyP(), (await stateQuery(`SELECT DISTINCT body->>'email' AS e FROM ${RT()} WHERE collection = 'credits' AND id LIKE 'k\\_%' ESCAPE '\\' AND COALESCE(body->>'email', '') <> ''`)).rows.map((r) => r.e))
      : keyFiles().map((f) => load(f.slice(2, -5))?.email).filter(Boolean);
    return emails.some((e) => inboxOf(e) === want);
  }
  const answer = (v) => (usePg ? Promise.resolve(v) : v);
  const note = (rec, ev) => noteEvent(rec, ev, now());
  // A debit's sale. A starter balance (src/credits-starter.js) is promotional
  // credit: a call it pays for is never a sale, so nothing is booked (no
  // sales-ledger row, no /revenue or scorecard line); the call is counted
  // apart (noteCreditsOps starterCalls, and /api/stats viaStarterCredit).
  const bookDebit = (rec, sale) => {
    if (isStarterRec(rec)) { noteCreditsOps("starterCalls"); return; }
    onDebit?.(sale);
  };
  // The line under which this balance is low, from the credits its last
  // purchase or top-up loaded (a pack bought at a discount loads its full credits).
  const lowLineOf = (rec) => {
    const last = Array.isArray(rec.payments) ? rec.payments.at(-1) : null;
    return lowBalanceLineMicro(last ? (Number(last.creditCents ?? last.cents) || 0) * 10_000 : rec.loadedMicro);
  };
  // A charge that takes the balance (with what is held) from at least its
  // line to under it: the low-balance notice goes out once for
  // that crossing, while credits are on sale, to a key with an email that has
  // not turned the notice off.
  const lowCrossed = (rec, taken) => {
    const left = (Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0);
    const line = lowLineOf(rec);
    return taken > 0 && left < line && left + taken >= line;
  };
  const lowNotice = (rec) => {
    if (!onLowBalance || !creditsSalesEnabled() || !rec.email || rec.lowNoticeOff || rec.disabled) return null;
    rec.lowNoticeAt = new Date(now()).toISOString();
    const snap = { keyId: rec.keyId, email: rec.email, balanceUsd: microToUsd(rec.balanceMicro), heldUsd: microToUsd(rec.heldMicro || 0), lineUsd: microToUsd(lowLineOf(rec)) };
    return () => { try { onLowBalance(snap); } catch { /* a notice never breaks a debit */ } };
  };

  // ---- purchase checks ---------------------------------------------------------
  // A tag stands for an email, a client or a balance where Stripe or the shared
  // counters need one: a keyed digest, never the value itself.
  const tagOf = (kind, v) => (v ? (tagSecret ? createHmac("sha256", tagSecret) : createHash("sha256")).update(`credits-${kind}|${String(v)}`).digest("hex").slice(0, 24) : null);
  /** The tag a client address is counted under (an IPv6 address by its /64). */
  const sourceTag = (ip) => tagOf("src", limiterKey(String(ip || "")));
  const unavailablePurchase = () => Object.assign(new Error("Credits purchases are unavailable right now. Try again later."), { statusCode: 503, buyerSafe: true });
  // The purchase counts are hourly and daily windows; a client is told to come
  // back in an hour, when the hourly count has moved.
  const refusedPurchase = () => Object.assign(new Error(PURCHASE_REFUSED), { statusCode: 429, retryAfter: 3600, buyerSafe: true, refused: true });
  // Counted in the shared store, so every server sees one count. A store that
  // does not answer lets the check pass on this server's own count.
  const HOUR_MS = 60 * 60_000;
  async function countIn(name, key, windowMs, add) {
    const r = add ? await shared.windowAdd(name, key, { windowMs, member: `${now()}:${randomBytes(6).toString("hex")}`, now: now() }) : await shared.windowRead(name, key, { windowMs, now: now() });
    return r?.ok ? Number(r.count) || 0 : 0;
  }
  async function held(tag) {
    if (!tag) return false;
    const r = await shared.flagGet("credits-hold", tag, { now: now() });
    return Boolean(r?.ok && r.until > now());
  }
  /** Before a checkout starts: false when a check refuses this client or account. */
  async function checkoutAllowed({ email = null, ip = null } = {}) {
    const c = purchaseChecks();
    if (!c) throw unavailablePurchase();
    const src = sourceTag(ip), acct = tagOf("acct", emailKeyOf(email));
    if (await held(src) || await held(acct)) return false;
    for (const tag of [src, acct].filter(Boolean)) {
      if (await countIn("credits-start-h", tag, HOUR_MS, false) >= c.sourcePerHour) return false;
      if (await countIn("credits-start-d", tag, DAY_MS, false) >= c.sourcePerDay) return false;
    }
    for (const tag of [src, acct].filter(Boolean)) { await countIn("credits-start-h", tag, HOUR_MS, true); await countIn("credits-start-d", tag, DAY_MS, true); }
    return true;
  }
  /** A credits payment that did not go through (the payment_intent.payment_failed
   *  webhook): counted against its client and its card; past the count, each is
   *  held from new purchases for a while. */
  async function notePaymentFailed({ source = null, cardFingerprint = null } = {}) {
    const c = purchaseChecks();
    if (!c) return;
    for (const tag of [source ? String(source).slice(0, 64) : null, cardFingerprint ? tagOf("card", cardFingerprint) : null].filter(Boolean)) {
      const n = await countIn("credits-failed", tag, c.failedWindowMs, true);
      if (n >= c.failedMax) await shared.flagSet("credits-hold", tag, now() + c.failedHoldMs, { now: now() });
    }
  }
  // Purchases this buyer completed inside `windowMs` before `at` (each pack
  // and top-up payment counts once). A buyer matches by email, card or Stripe
  // customer; the session being decided never counts against itself.
  async function purchasesIn(buyer, at, windowMs, sessionId = null) {
    let n = 0;
    const emailD = emailDigestOf(buyer.email);
    for (const { rec } of await allKeys()) {
      if (!rec) continue;
      const same = recHasEmail(rec, buyer.email, emailD)
        || recHasCard(rec, buyer)
        || (buyer.customer && rec.customer === buyer.customer);
      if (!same) continue;
      if (Array.isArray(rec.payments) && rec.payments.length) {
        // A top-up paid from a wallet is not counted: these windows bound card
        // purchases, and the wallet door never changes what the card door answers.
        for (const p of rec.payments) if (!isWalletPay(p) && Number(p.at) > at - windowMs && !(sessionId && p.session === sessionId)) n++;
        continue;
      }
      if (rec.combinedInto) continue; // its payments are counted on the balance they moved to
      if (!(Date.parse(rec.createdAt) > at - windowMs)) continue;
      if (sessionId && Array.isArray(rec.sessions) && rec.sessions.includes(sessionId)) continue;
      n++;
    }
    return n;
  }
  /** At issue: true when a check refuses this paid session (it is refunded, no key). */
  async function purchaseRefused(buyer, sessionId) {
    if (buyer.flagged) return true;
    if (await held(buyer.cardFingerprint ? tagOf("card", buyer.cardFingerprint) : null) || await held(tagOf("acct", buyer.email))) return true;
    const c = purchaseChecks();
    if (!c) return true;
    if (await purchasesIn(buyer, now(), HOUR_MS, sessionId) >= c.buyerPerHour) return true;
    if (await purchasesIn(buyer, now(), DAY_MS, sessionId) >= c.buyerPerDay) return true;
    return false;
  }
  // What a checkout tells Stripe: card authentication requested on every
  // payment, and neutral tags Stripe's own rules can read (never a key, an
  // email or an address).
  const checkoutGuards = (packKey, p, { email = null, ip = null, keyId = null } = {}) => ({
    payment_method_options: { card: { request_three_d_secure: "any" } },
    piMetadata: { credits_pack: packKey, ref_pack_usd: String(p.cents / 100), ...(email ? { ref_buyer: tagOf("acct", emailKeyOf(email)) } : {}), ...(ip ? { ref_source: sourceTag(ip) } : {}), ...(keyId ? { ref_balance: tagOf("bal", keyId) } : {}) },
  });

  // `returnTo`: { success, cancel } URLs on this site for a purchase started
  // somewhere other than the credits page (the connector sign-in,
  // src/mcp-oauth.js); success must carry {CHECKOUT_SESSION_ID}. Every caller
  // passes the signed-in email and the client address, so the same purchase
  // checks, card authentication and limits apply on every path.
  // `revealDigest`: the SHA-256 (hex) of the buying browser's reveal nonce
  // (src/credits-account.js REVEAL_COOKIE), so a key another claimer mints
  // first is still shown once, to that browser alone.
  // `source`: the named source the visit arrived from (src/sale-source.js);
  // anything not on its list is dropped here, before the session is made.
  // `country`: the buyer's proven country (src/buyer-location.js); a buyer in
  // the US may also pick personal use (src/credits-sales.js personalUseOffered).
  // Whether a balance the signed-in account holds is billed where the
  // stablecoin method is withheld (its own billing location, or the mark a
  // top-up billed there left: src/credits-crypto-region.js). Read only while
  // the method is on offer; an account lookup by its index, never a walk of
  // every key. A lookup that fails withholds nothing more than the caller's
  // own reading did, and says so in the log.
  async function accountCryptoWithheld(email) {
    if (!email || !creditsCryptoOn()) return false;
    try { return (await keysByEmail(email)).some(({ rec }) => cryptoWithheldForBalance(rec)); }
    catch (e) { log(`[credits] the account's billing locations could not be read for a checkout (${String(e?.message || e).slice(0, 80)}); the method list follows the visitor's location alone`); return false; }
  }
  // `noCrypto`: the checkout never offers the stablecoin method, whatever
  // CREDITS_CRYPTO says (the directory connector's sign-in, src/mcp-oauth.js;
  // a visitor placed where it is withheld, src/credits-crypto-region.js). A
  // signed-in account one of whose balances is billed where it is withheld
  // is not offered it for a new balance either (accountCryptoWithheld).
  async function createCheckout(packKey, { email = null, ip = null, returnTo = null, revealDigest = null, source = null, country = null, noCrypto = false } = {}) {
    const from = cleanSaleSource(source);
    const personal = personalUseOffered(country);
    const p = Object.hasOwn(CREDIT_PACKS, String(packKey)) ? CREDIT_PACKS[packKey] : null;
    if (!p) {
      // Self-correcting: an agent cannot guess "credits-20" from a bare 20,
      // and /api/pricing used to publish the dollar amounts only (found by an
      // outside reviewer 2026-08-28, who brute-forced the id).
      const e = new Error(`Unknown credit pack. Valid packs: ${Object.keys(sellablePacks()).join(", ")}`);
      e.statusCode = 400; e.validPacks = Object.keys(sellablePacks()); e.buyerSafe = true; throw e;
    }
    // No key holds more than the balance cap, and a pack is one key's whole balance.
    if (p.cents > creditsBalanceMaxCents()) {
      const e = new Error(`This pack is above the $${creditsBalanceMaxCents() / 100} most one key's balance may hold. Valid packs: ${Object.keys(sellablePacks()).join(", ")}`);
      e.statusCode = 400; e.validPacks = Object.keys(sellablePacks()); e.buyerSafe = true; throw e;
    }
    if (p.cents > creditsDailyMaxCents()) {
      const e = new Error(`This pack is above the $${creditsDailyMaxCents() / 100} one buyer may buy in a day. Valid packs: ${Object.keys(sellablePacks()).join(", ")}`);
      e.statusCode = 400; e.validPacks = Object.keys(sellablePacks()); e.buyerSafe = true; throw e;
    }
    if (!(await checkoutAllowed({ email, ip }))) throw refusedPurchase();
    const guard = checkoutGuards(packKey, p, { email, ip });
    const withheld = noCrypto === true || await accountCryptoWithheld(email);
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      ...(email ? { customer_email: email } : {}),
      payment_method_options: guard.payment_method_options,
      ...creditsCheckoutMethodFields({ noCrypto: withheld }),
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: p.cents, ...lineTaxFields(), product_data: creditsProductData(p, { personal, taxedAtSale: creditsPersonalAllOn() }) } }],
      // A billing location sources sales tax (src/nc-sales-tax.js); a business
      // may add its tax ID; the buyer confirms business or builder use and
      // accepts the terms, both required and kept on the key's record. Tax is
      // included in the price: accounted at use, or, with personal use offered
      // everywhere, computed by Stripe Tax at sale (saleTaxFields).
      ...saleTaxFields(),
      tax_id_collection: { enabled: true },
      // A saved Customer: a VAT number given here is checked with the tax
      // authority only once it is saved to one (taxIdVerification below).
      customer_creation: "always",
      custom_fields: checkoutQuestions({ personal }),
      // The buyer sees the terms and the credit rules on the pay button's page.
      custom_text: { submit: { message: ownVoice(`By paying you agree to the Terms of Service (${baseUrl}/terms). Credits are ${creditsUsePhrase(personal)}, are spent only on Agent402's own services, never expire and carry no fees, and the unspent balance on the key is refunded on request to the payment method that paid. ${PROMO_REFUND_SENTENCE} ${CREDITS_INACTIVE_SENTENCE} ${PRICE_TAX_SENTENCE()}`) + (personal ? ` ${personalUseNote()}` : "") } },
      ...(creditsPromoCodesOn() ? { allow_promotion_codes: true } : {}),
      metadata: { credits_pack: packKey, terms: creditsTermsVersion(), ...whereMeta(personal, country), ...(email ? { credits_account: emailKeyOf(email) } : {}), ...(REVEAL_DIGEST_RE.test(String(revealDigest || "")) ? { credits_reveal: revealDigest } : {}), ...(from ? { source: from } : {}) },
      success_url: returnTo?.success || `${baseUrl}/credits/thanks?session={CHECKOUT_SESSION_ID}`,
      cancel_url: returnTo?.cancel || `${baseUrl}/credits?canceled=1`,
      payment_intent_data: { description: ownVoice(`Agent402 credits ${p.label}`), metadata: guard.piMetadata },
    });
    noteCreditsOps("checkoutsStarted");
    return { id: session.id, url: session.url };
  }

  // The answer for a session somebody already claimed: the key is never re-shown.
  // A top-up session answers what it added instead.
  // A purchase whose balance was combined into another names its own key id
  // and no amount: whoever holds only its link is not shown the kept balance.
  const claimedAnswer = (rec, sessionId = null) => {
    const paid = sessionId && Array.isArray(rec?.payments) ? rec.payments.find((p) => p.session === sessionId) : null;
    const was = paid?.from || paid?.begunOn || null;
    const top = paid?.kind === "topup" ? paid : null;
    if (was) return { status: top ? "topped_up" : "claimed", keyId: was, combined: true, ...(top ? { addedUsd: creditCentsOf(top) / 100 } : {}), balanceUsd: null };
    if (top) return { status: "topped_up", keyId: rec.keyId, addedUsd: (Number(top.cents) || 0) / 100, balanceUsd: microToUsd(rec.balanceMicro) };
    return { status: "claimed", keyId: rec?.keyId || null, balanceUsd: rec ? microToUsd(rec.balanceMicro) : null };
  };
  // refunded: true (done), false (failed; we refund it by hand) or null (in progress).
  const overLimitAnswer = (refunded) => ({ status: "over_limit", refunded, limitUsd: creditsDailyMaxCents() / 100 });
  const taxIdAnswer = (refunded) => ({ status: "tax_id_required", refunded });
  const capAnswer = (refunded) => ({ status: "over_balance_cap", refunded, capUsd: creditsBalanceMaxCents() / 100 });
  // A payment Stripe had already refunded in full when it was claimed: no key.
  const refundedAnswer = () => ({ status: "refunded" });
  const topupRefusedAnswer = (refunded) => ({ status: "topup_refused", refunded });
  const reviewAnswer = (refunded) => ({ status: "not_completed", refunded, error: PURCHASE_REFUSED });
  const personalAnswer = (refunded) => ({ status: "not_completed", reason: "personal_us_only", refunded, error: PERSONAL_US_ONLY });
  // `held`: the stored outcome "blocked", which a region refusal carries only
  // for a blocking program (BLOCKING_PROGRAM_COUNTRIES; refuseSanctionedRegion
  // below). That payment is held and never refunded, and this answer is the
  // only word its buyer gets (no email is sent on that path), so it keeps the
  // sanctions sentence whatever else the operator's country set holds.
  const regionAnswer = (refunded, held = false) => ({ status: "not_completed", reason: "personal_region", refunded, error: held ? PERSONAL_REGION_REFUSED : regionRefusedText() });
  const refusedAnswerOf = (v) => (String(v).startsWith(REFUSAL_KINDS.personalRegion) ? regionAnswer(refusalRefunded(v), refusalOutcome(v) === "blocked") : String(v).startsWith(REFUSAL_KINDS.personal) ? personalAnswer(refusalRefunded(v)) : String(v).startsWith(REFUSAL_KINDS.review) ? reviewAnswer(refusalRefunded(v)) : String(v).startsWith(REFUSAL_KINDS.taxId) ? taxIdAnswer(refusalRefunded(v)) : String(v).startsWith(REFUSAL_KINDS.refunded) ? refundedAnswer() : String(v).startsWith(REFUSAL_KINDS.cap) ? capAnswer(refusalRefunded(v)) : String(v).startsWith(REFUSAL_KINDS.topup) ? topupRefusedAnswer(refusalRefunded(v)) : overLimitAnswer(refusalRefunded(v)));
  // Two outcomes read `refunded: false` and are not a refund already on its
  // way: a payment held as blocked property is never refunded (`held`), so no
  // page promises one, and a payment made in stablecoins is refunded only
  // once we approve it (`awaitingApproval`), so the page says that.
  const refusedAnswer = (v) => { const a = refusedAnswerOf(v), o = refusalOutcome(v); return o === "blocked" ? { ...a, held: true } : o === "approval" ? { ...a, awaitingApproval: true } : a; };
  // Who bought: lowercased email and the card's fingerprint, whichever the
  // session carries, and how much of the payment Stripe has refunded already
  // (cents). A payment that cannot be read throws (sessionUnread).
  // A payment made with something other than a card (stablecoins) has no card
  // fingerprint: the paying wallet's keyed digest stands in for it, so the
  // same checks match it; its country reads "" (no card issued anywhere).
  // A session nothing was paid for (a promotion code took the whole price)
  // has no payment at all: no instrument, country "" and nothing refunded;
  // the email and the Stripe customer are what its checks match.
  async function buyerOf(session, paymentIntent, { nothingPaid = false } = {}) {
    const email = emailKeyOf(session.customer_details?.email || session.customer_email);
    let cardFingerprint = null, cardCountry = nothingPaid && !paymentIntent ? "" : null, refundedCents = 0, flagged = false, walletBlocked = false, listedWallet = null, chargeBilling = null;
    if (!paymentIntent && !nothingPaid) throw sessionUnread({ code: "payment_not_named" });
    if (paymentIntent && stripe.paymentIntents?.retrieve) {
      // The refund, wallet and sanctions checks all rest on this read: one
      // that fails decides nothing, and the claim is made again.
      let pi;
      try { pi = await stripe.paymentIntents.retrieve(paymentIntent, { expand: ["latest_charge"] }, { timeout: 8000, maxNetworkRetries: 1 }); } catch (e) { throw sessionUnread(e); }
      if (!pi?.latest_charge || typeof pi.latest_charge !== "object") throw sessionUnread({ code: "charge_not_read" });
      const wallet = walletOfCharge(pi?.latest_charge?.payment_method_details);
      cardFingerprint = pi?.latest_charge?.payment_method_details?.card?.fingerprint || (wallet ? `wallet_${tagOf("wallet", wallet)}` : null);
      // A listed wallet is carried to the claim's sanctions event only.
      if (walletListed(wallet)) listedWallet = { address: wallet, network: String(pi?.latest_charge?.payment_method_details?.crypto?.network || "") || null, asset: String(pi?.latest_charge?.payment_method_details?.crypto?.token_currency || "") || null };
      walletBlocked = walletBlockedHere(wallet);
      // Where the card was issued ("" when the payment names none; null = unread).
      const paidWith = pi?.latest_charge?.payment_method_details;
      if (pi?.latest_charge) cardCountry = String(paidWith?.card?.country || paidWith?.link?.country || "").toUpperCase();
      refundedCents = Math.max(0, Number(pi?.latest_charge?.amount_refunded) || 0);
      flagged = chargeFlagged(pi?.latest_charge);
      // The country and ZIP the payment itself carries: the location a sale
      // is sourced to when the session collected none.
      chargeBilling = billingOfAddress(pi?.latest_charge?.billing_details?.address);
    }
    const customer = typeof session.customer === "string" ? session.customer : session.customer?.id || null;
    return { email, cardFingerprint, cardDigest: cardDigestOf(cardFingerprint), cardCountry, customer, refundedCents, flagged, walletBlocked, listedWallet, chargeBilling };
  }
  // Credits this buyer was issued in the 24 hours before `at`, in cents.
  // A key minted for `sessionId` itself never counts against that session.
  // `buyer.walletDigest` (a top-up paid from a wallet): a payment that wallet
  // made on ANY key counts too, whoever holds the key. Credits reserved for a
  // purchase still being settled count like issued ones; `before` (a
  // reservation's { at, id }) counts only the reservations made ahead of it,
  // so of two purchases racing past the limit the earlier one stands.
  async function boughtInDayCents(buyer, at, sessionId = null, { before = null } = {}) {
    let micro = 0;
    const emailD = emailDigestOf(buyer.email);
    const walletD = typeof buyer.walletDigest === "string" && buyer.walletDigest ? buyer.walletDigest : null;
    const ahead = (id, r) => !before || Number(r?.at) < before.at || (Number(r?.at) === before.at && String(id) < String(before.id));
    for (const { rec } of await allKeys()) {
      if (!rec) continue;
      const same = recHasEmail(rec, buyer.email, emailD) || recHasCard(rec, buyer);
      for (const [id, r] of Object.entries(pendingLoadsOf(rec))) {
        if (id === sessionId || !(same || (walletD && r?.walletDigest === walletD)) || !ahead(id, r)) continue;
        micro += Number(r?.micro) || 0;
      }
      if (!same) {
        // Another buyer's key this wallet paid into: that wallet's payments only.
        if (walletD && Array.isArray(rec.payments)) for (const p of rec.payments) if (p.payerDigest === walletD && Number(p.at) > at - DAY_MS && !(sessionId && p.session === sessionId)) micro += creditCentsOf(p) * 10_000;
        continue;
      }
      // A key topped up counts each payment on its own day.
      if (Array.isArray(rec.payments) && rec.payments.length) {
        for (const p of rec.payments) if (Number(p.at) > at - DAY_MS && !(sessionId && p.session === sessionId)) micro += creditCentsOf(p) * 10_000;
        continue;
      }
      if (!(Date.parse(rec.createdAt) > at - DAY_MS)) continue;
      if (sessionId && Array.isArray(rec.sessions) && rec.sessions.includes(sessionId)) continue;
      micro += Number(rec.loadedMicro) || 0;
    }
    return Math.round(micro / 10_000);
  }
  // Record a session as refused, claim-once like a minted one. True only when
  // THIS call wrote the entry: only that call refunds. A refusal whose
  // outcome is already known (the payment was refunded before the claim, so
  // there is nothing to refund) is claimed with that outcome in the same
  // write, so no second write can leave it pending, which would list it as
  // owed.
  async function refuseSession(sessionId, prefix, outcome = null) {
    const pending = outcome ? `${prefix}:${outcome}` : `${prefix}:pending@${now()}`;
    if (usePg) return !!(await claimSessionPg(sessionId, pending));
    return claimSessionFile(sessionId, pending);
  }
  // The refund outcome ("refunded" or "failed") on a refused session, keeping its kind.
  // Test seam: the next `n` refusal outcome writes fail (an injected store error).
  let refusalWriteFailures = 0;
  // Sessions held as blocked property whose "blocked" outcome could not be
  // written: never listed as owed from this process, whatever the store reads.
  const heldRefusals = new Set();
  // `unless`: outcomes the row must not hold for the write to land, decided
  // in the same statement (the database) or under the index's lock (the
  // file): a write of "failed" by one server never lands over the "refunded"
  // another server's send already recorded.
  async function setRefusal(sessionId, outcome, { unless = null } = {}) {
    if (refusalWriteFailures > 0) { refusalWriteFailures--; throw new Error("injected refusal write failure"); }
    const kept = Array.isArray(unless) ? unless.filter((o) => /^[a-z]+$/.test(String(o))) : [];
    if (usePg) {
      // '^$' matches no refused row: with nothing to keep, every row is written.
      await stateQuery(
        `UPDATE ${RT()} SET body = body || jsonb_build_object($2::text, regexp_replace(body->>$2::text, ':[a-z]+(@[0-9]+)?$', ':' || $3::text)), updated_at = now() WHERE collection = $1 AND id = '_sessions' AND body->>$2::text LIKE 'refused%' AND NOT (body->>$2::text ~ $4::text)`,
        [COLL, sessionId, outcome, kept.length ? `:(${kept.join("|")})(@[0-9]+)?$` : "^$"]);
      return;
    }
    await updateJsonIndex(SESSIONS, (idx) => {
      if (!isRefused(idx[sessionId])) return {};
      if (kept.includes(refusalOutcome(idx[sessionId]))) return {};
      idx[sessionId] = idx[sessionId].replace(/:[a-z]+(@\d+)?$/, `:${outcome}`);
      return { write: true };
    });
  }
  /** Refused sessions whose refund failed, or never finished (pending past
   *  STUCK_MS): refund each by hand, then mark it. */
  async function refusalsToRefund() {
    if (usePg) await readyP();
    const idx = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
    const t = now();
    // A session a claim refusal held as blocked property is never owed, even
    // when its "blocked" outcome could not be written: its sanctions event
    // (written either way, read from the events' own store) keeps it off this
    // list after a restart, and this process's own set while it runs.
    // Fail closed: when those events cannot be read the list cannot say which
    // rows are held, so it answers no list at all (an error), and nothing
    // reads a row from it to pay.
    let heldByEvent;
    try { heldByEvent = await heldRefusalRefs(); } catch (e) {
      log(`[credits] the held-refusal sanctions events could not be read (${String(e?.message || e).slice(0, 80)}); the refusals-to-refund list is not answered until they can be`);
      throw Object.assign(new Error("The refused-purchase refund list cannot be read right now (its sanctions holds are unreadable); no row may be refunded from it."), { statusCode: 503, incomplete: true });
    }
    return Object.entries(idx).filter(([sessionId, v]) => !heldRefusals.has(sessionId) && !heldByEvent.has(sessionId) && (refusalOutcome(v) === "failed" || refusalOutcome(v) === "approval" || (refusalOutcome(v) === "pending" && t - pendingSince(v) > STUCK_MS))).map(([sessionId]) => sessionId);
  }
  /** The refused sessions among those whose refund waits for the operator's
   *  approval (a payment made in stablecoins): send each with
   *  approveRefusalRefund. A subset of refusalsToRefund. */
  async function refusalsAwaitingApproval() {
    const owed = new Set(await refusalsToRefund());
    const idx = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
    return Object.entries(idx).filter(([sessionId, v]) => owed.has(sessionId) && refusalOutcome(v) === "approval").map(([sessionId]) => sessionId);
  }
  /** After a by-hand refund of a refused session. */
  async function markRefusalRefunded(sessionId) { await setRefusal(String(sessionId), "refunded"); }
  // ---- EU and UK VAT numbers ------------------------------------------------
  // A buyer billed in the EU or the UK gives a VAT number at checkout. The
  // checkout saves a Customer, so Stripe checks the number with the tax
  // authority and reports the result on the Customer's tax ID
  // (verification.status). Nothing here refuses, refunds or holds a
  // purchase: a number not yet confirmed (unverified, pending, unavailable)
  // is issued as a consumer sale, VAT inside the price, the key and its sales
  // marked consumer-unverified; once Stripe confirms it (the
  // customer.tax_id.updated webhook, taxIdUpdated) the key reads verified and
  // its sales are relabeled reverse-charge (onTaxVerified). The balance never
  // changes.
  // No second lookup is made when Stripe has not confirmed a number (no call
  // to the EU's or the UK's own number check): an unconfirmed number is a
  // consumer sale, which is the treatment that declares the VAT, so nothing
  // is lost by not asking again, and the later confirmation relabels it.
  const VAT_TYPES = new Set(["eu_vat", "gb_vat"]);
  const normVat = (v) => String(v || "").replace(/[\s.-]/g, "").toUpperCase();
  async function taxIdVerification(session, customer) {
    const given = new Set((Array.isArray(session?.customer_details?.tax_ids) ? session.customer_details.tax_ids : []).filter((t) => VAT_TYPES.has(t?.type) && t?.value).map((t) => normVat(t.value)));
    if (!given.size) return null;
    if (!customer || typeof stripe.customers?.listTaxIds !== "function") return "unverified";
    let list;
    try { list = await stripe.customers.listTaxIds(customer, { limit: 20 }); } catch { return "unverified"; }
    const ids = (Array.isArray(list?.data) ? list.data : []).filter((t) => VAT_TYPES.has(t?.type) && given.has(normVat(t?.value)));
    return ids.some((t) => t?.verification?.status === "verified") ? "verified" : "unverified";
  }
  /** The tax Stripe Tax computed inside a checkout's price, in cents (0 when it computed none). */
  // When a checkout's terms were accepted, in ms: the moment the session was
  // made (Stripe's `created`, in seconds), else now.
  const termsAcceptedAt = (session) => { const c = Number(session?.created); return Number.isFinite(c) && c > 0 ? Math.round(c * 1000) : now(); };
  const saleTaxCentsOf = (session) => (session?.automatic_tax?.enabled === true ? Math.max(0, Math.round(Number(session?.total_details?.amount_tax) || 0)) : 0);
  /** A credits sale's tax status from its key: "collected" when every payment
   *  that loaded it had its tax computed and collected at sale (so no report
   *  counts the tax again on the calls it pays for); else null outside the EU
   *  and the UK. */
  const taxStatusOf = (rec) => (rec?.taxAtSale === true ? "collected" : rec?.taxIdStatus === "verified" ? "reverse-charge" : rec?.taxIdStatus === "unverified" ? "consumer-unverified" : rec?.taxIdStatus === "none" ? "consumer" : null);
  // TAXED CREDITS. `taxedMicro` is the part of a key's balance and holds
  // that payments with their tax collected at sale loaded and no call has
  // spent yet. A debit draws on it first: the part drawn is booked
  // "collected" (no report taxes it again) and the rest with the key's own
  // status (taxed at use), so a balance that mixes taxed and untaxed payments
  // has each credit's tax counted exactly once. A key written before the
  // field reads wholly taxed while taxAtSale holds.
  const drawTaxed = (rec, taken) => {
    if (rec.taxedMicro == null) return rec.taxAtSale === true ? taken : 0;
    const t = Math.max(0, Math.min(taken, Number(rec.taxedMicro) || 0));
    rec.taxedMicro = (Number(rec.taxedMicro) || 0) - t;
    return t;
  };
  /** One debit as its booked parts: [[micro, taxStatus], ...] (the taxed part first). */
  const debitParts = (rec, taken, taxed) => {
    const base = taxStatusOf({ ...rec, taxAtSale: false });
    if (!(taxed > 0)) return [[taken, base]];
    if (taxed >= taken) return [[taken, "collected"]];
    return [[taxed, "collected"], [taken - taxed, base]];
  };
  /** A Customer's tax ID changed (webhook): a key still unverified whose
   *  number now reads verified is marked verified and its sales relabeled.
   *  Answers the keys relabeled. */
  async function taxIdUpdated(customer) {
    if (typeof customer !== "string" || !customer) return 0;
    let n = 0;
    for (const { hash, rec } of await allKeys()) {
      if (!rec || rec.customer !== customer || rec.taxIdStatus !== "unverified") continue;
      const st = await taxIdVerification({ customer_details: { tax_ids: rec.taxIds || [] } }, customer);
      if (st !== "verified") continue;
      const out = await Promise.resolve().then(() => mutate(hash, (r) => (r && r.taxIdStatus === "unverified" ? { rec: Object.assign(r, { taxIdStatus: "verified" }), result: true } : { result: false }))).catch(() => false);
      if (out) { n++; try { await onTaxVerified?.({ keyId: rec.keyId, paymentIntents: [...(rec.paymentIntents || [])], walletTxs: (Array.isArray(rec.payments) ? rec.payments : []).filter((p) => p?.rail === WALLET_PAY_RAIL && typeof p.tx === "string").map((p) => p.tx) }); } catch { /* accounting never breaks the webhook */ } }
    }
    return n;
  }

  // Who may keep a personal-use purchase. US only (CREDITS_PERSONAL_ALL off): a
  // US billing country (when the payment carries one) AND a checkout started from the US (the CDN country
  // kept as credits_where, the same reading that offered personal use), with
  // the card's issuing country as one more signal only when a card paid: a card
  // issued elsewhere is refused, and a payment with no card (stablecoins, a
  // promotion code that took the whole price) is never refused for lacking
  // one. A checkout made before credits_where was kept is held to the card
  // rule it was sold under. Everywhere (CREDITS_PERSONAL_ALL on): every buyer
  // but one billed in, or starting from, a region under comprehensive US
  // sanctions. Otherwise the purchase is refunded in full, nothing is issued,
  // and the buyer is told why by email too (the thanks page may be closed).
  // "unread": the payment could not be read, so nothing is decided; the
  // webhook is delivered again.
  const usBuyer = (session, buyer) => {
    const billed = billingOf(session, buyer)?.country || "";
    const where = typeof session?.metadata?.credits_where === "string" ? session.metadata.credits_where : null;
    if (creditsPersonalAllOn()) return sanctionedCountry(billed) || sanctionedCountry(where) ? "region" : "yes";
    // A billing country elsewhere refuses; none at all (the checkout collects
    // the least location, and a payment with no card may carry none) is
    // decided on the other two readings.
    if (billed && billed !== "US") return "no";
    if (buyer.cardCountry === null) return "unread";
    if (where === null) return buyer.cardCountry === "US" ? "yes" : "no";
    if (where !== "US") return "no";
    return buyer.cardCountry === "" || buyer.cardCountry === "US" ? "yes" : "no";
  };
  const cardUnread = () => Object.assign(new Error("the payment's card country could not be read; the claim is made again"), { statusCode: 503, retryEvent: true });
  // The sanctioned country a purchase was billed in or started from.
  const sanctionedWhere = (session, buyer) => {
    const billed = billingOf(session, buyer)?.country || "";
    const where = typeof session?.metadata?.credits_where === "string" ? session.metadata.credits_where : "";
    return sanctionedCountry(billed) ? billed.toUpperCase() : sanctionedCountry(where) ? where.toUpperCase() : null;
  };
  // A checkout (any use) billed in or started from a sanctioned country, by
  // its program (sanctionedRegionTreatment above). Checked after a listed
  // wallet (held) and before anything that refunds or issues.
  async function refuseSanctionedRegion(sessionId, paymentIntent, country, paidCents, what, { nothingPaid = false, email = null } = {}) {
    const code = String(country).toUpperCase();
    const treatment = sanctionedRegionTreatment(code);
    const recordOrSay = (ev) => Promise.resolve().then(() => recordSanctions(ev))
      .then((row) => { if (!row) log(`[credits] session ${sessionId}: its sanctions event (${ev.kind}) was NOT recorded; record it by hand`); return row; })
      .catch(() => { log(`[credits] session ${sessionId}: its sanctions event (${ev.kind}) was NOT recorded; record it by hand`); return null; });
    const event = (kind, outcome) => ({ kind, rail: "stripe", country: code, amount: (paidCents / 100).toFixed(2), amountUsd: paidCents / 100, route: `credits ${what}`, via: "credits-claim", paymentRef: paymentIntent || sessionId, detail: `credits ${what} session ${sessionId}, payment ${paymentIntent || "none"}: ${outcome}, nothing issued` });
    if (treatment === "blocked" && !nothingPaid) {
      if (!(await refuseSession(sessionId, REFUSAL_KINDS.personalRegion, "blocked"))) {
        const theirs = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
        return isRefused(theirs[sessionId]) ? refusedAnswer(theirs[sessionId]) : claimedAnswer(theirs[sessionId] ? await readRec(theirs[sessionId]) : null);
      }
      const row = await recordOrSay(event("blocked-payment", "held as blocked property, not refunded"));
      log(`[credits] session ${sessionId} refused: billed in or started from a country under a blocking program; held as blocked property (not refunded)${row ? ", sanctions event recorded" : ""}`);
      return refusedAnswer(`${REFUSAL_KINDS.personalRegion}:blocked`);
    }
    return refuseAndRefund(sessionId, paymentIntent, REFUSAL_KINDS.personalRegion, "sanctioned_region", (refunded, held) => {
      if (treatment === "rejected" && !nothingPaid) void recordOrSay(event("region-checkout", `refused and ${refunded ? "returned" : "to be returned"}`));
      if (!email) return;
      const text = `${regionRefusedText()} No credits were issued for your purchase and your payment ${refusalRefundWords(refunded, held)}.`;
      sendEmail({ to: email, subject: "Your Agent402 credits purchase was not completed", text: `${text}\n\nAgent402`, html: `<p>${text}</p>` }).catch(() => {});
    }, { nothingPaid });
  }
  // What a refusal's email says of the payment: sent, or still to come. One
  // held for the operator's approval (paid in stablecoins) says so, in the
  // words /terms uses for it.
  const refusalRefundWords = (refunded, held) => (refunded ? "was refunded in full" : held?.awaitsApproval === true ? REFUSED_USDC_REFUND_PHRASE : "will be refunded in full");
  async function refusePersonal(sessionId, paymentIntent, email, opts = {}, region = false) {
    return refuseAndRefund(sessionId, paymentIntent, region ? REFUSAL_KINDS.personalRegion : REFUSAL_KINDS.personal, region ? "personal_region" : "personal_us_only", (refunded, held) => {
      if (!email) return;
      const text = `${region ? regionRefusedText() : PERSONAL_US_ONLY} No credits were issued for your purchase and your payment ${refusalRefundWords(refunded, held)}.`;
      sendEmail({ to: email, subject: "Your Agent402 credits purchase was not completed", text: `${text}\n\nAgent402`, html: `<p>${text}</p>` }).catch(() => {});
    }, opts);
  }
  // Refuse a paid session (claim-once) and refund it; only the call that
  // recorded the refusal refunds. Answers what the buyer is told.
  // `nothingPaid`: a session a promotion code took the whole price of. It is
  // refused with nothing to send back, claimed with that outcome in one write,
  // so it is never listed as a refund owed.
  async function refuseAndRefund(sessionId, paymentIntent, prefix, why, onRefused = null, { nothingPaid = false } = {}) {
    if (nothingPaid && !paymentIntent) {
      if (!(await refuseSession(sessionId, prefix, "refunded"))) {
        const theirs = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
        return isRefused(theirs[sessionId]) ? refusedAnswer(theirs[sessionId]) : claimedAnswer(theirs[sessionId] ? await readRec(theirs[sessionId]) : null);
      }
      log(`[credits] session ${sessionId} refused (${why}); nothing was paid, no key issued`);
      onRefused?.(true);
      return refusedAnswer(`${prefix}:refunded`);
    }
    if (!(await refuseSession(sessionId, prefix))) {
      const theirs = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
      return isRefused(theirs[sessionId]) ? refusedAnswer(theirs[sessionId]) : claimedAnswer(theirs[sessionId] ? await readRec(theirs[sessionId]) : null);
    }
    // The paying wallet is screened again before the refund is sent, as every
    // refund path does: a refund goes back to the wallet that paid. A wallet
    // on the sanctions list is held as blocked property (nothing sent, a
    // sanctions event, never owed); a payment that cannot be read is never
    // refunded unscreened: nothing is sent and it is listed owed, for a person
    // to screen and send, and so is one whose wallet cannot be screened
    // because the sanctions list is not loaded or its paying address cannot
    // be read (chargeRefundScreen).
    // A payment made in stablecoins whose wallet screens clear is not sent
    // from here either: its refund goes back as stablecoins to that wallet,
    // so it is recorded with the outcome "approval" (listed owed) and sent
    // only when the operator approves it (approveRefusalRefund). A card
    // payment is refunded here, as before.
    let screen = null;
    if (paymentIntent) {
      try {
        const pi = await stripe.paymentIntents.retrieve(paymentIntent, { expand: ["latest_charge"] });
        if (!pi?.latest_charge) throw new Error("the payment shows no completed charge yet");
        const details = pi.latest_charge.payment_method_details;
        screen = { wallet: walletOfCharge(details), crypto: details?.crypto || null, stablecoin: chargeIsStablecoin(details), cents: Math.max(0, Number(pi.latest_charge.amount) || 0), verdict: chargeRefundScreen(details) };
      } catch (e) { screen = { unread: true }; }
    }
    const verdict = screen?.verdict || "clear";
    if (verdict === "listed") {
      // Fail closed: the "blocked" outcome is what keeps this row off the
      // owed list. It is tried three times; if it still cannot be written the
      // session is held here (never listed owed from this process) and the
      // log says to record it by hand. Nothing is ever sent.
      let written = false;
      for (let i = 0; i < 3 && !written; i++) { try { await setRefusal(sessionId, "blocked"); written = true; } catch { /* tried again */ } }
      if (!written) { heldRefusals.add(sessionId); log(`[credits] session ${sessionId}: held as blocked property, but its outcome could NOT be written; it is held from the owed list in this process - record it as blocked by hand and send nothing`); }
      let row = null;
      try {
        row = await recordSanctions({ kind: "blocked-payment", paymentRef: sessionId, address: screen.wallet, rail: "stripe-crypto", network: String(screen.crypto?.network || "") || null, asset: String(screen.crypto?.token_currency || "") || null, amount: (screen.cents / 100).toFixed(2), amountUsd: screen.cents / 100, route: "credits refusal", via: HELD_REFUSAL_VIA, detail: `credits session ${sessionId}, payment ${paymentIntent} refused (${why}): the paying wallet is on a sanctions list; held as blocked property, nothing sent` });
      } catch { row = null; }
      log(`[credits] session ${sessionId} refused (${why}): the paying wallet is on a sanctions list; held as blocked property (not refunded)${row ? ", sanctions event recorded" : ", but its sanctions event was NOT recorded; record it by hand"}`);
      return refusedAnswer(`${REFUSAL_KINDS.review}:blocked`);
    }
    let refunded = false;
    const screenHadAddress = Boolean(screen?.wallet);
    const awaitsApproval = !screen?.unread && verdict === "clear" && screen?.stablecoin === true;
    if (awaitsApproval) log(`[credits] ${why} refund OWED for session ${sessionId}: the payment was made in stablecoins, so its refund waits for the operator's approval and nothing was sent - approve it on POST /__operator/credits/refusal-refund (creditsRefunds on /api/gateway-status)`);
    else if (screen?.unread) log(`[credits] ${why} refund HELD for session ${sessionId}: the payment could not be read to screen its wallet, so nothing was sent - screen it, refund it by hand, then mark it (creditsRefunds on /api/gateway-status)`);
    else if (verdict === "unavailable") log(`[credits] ${why} refund HELD for session ${sessionId}: ${screenHadAddress ? "the sanctions list is not loaded" : "the paying address could not be read"}, so the paying wallet could not be screened and nothing was sent - screen it, refund it by hand, then mark it (creditsRefunds on /api/gateway-status)`);
    else try { if (paymentIntent) { await stripe.refunds.create({ payment_intent: paymentIntent, metadata: { credits_refused: why } }); refunded = true; } } catch (e) { log(`[credits] ${why} refund FAILED for session ${sessionId}: ${String(e?.message || e).slice(0, 160)} - refund it by hand, then mark it (creditsRefunds on /api/gateway-status)`); }
    const outcome = refunded ? "refunded" : awaitsApproval ? "approval" : "failed";
    await setRefusal(sessionId, outcome).catch((e) => log(`[credits] could not record the refund outcome for session ${sessionId} (${String(e?.message || e).slice(0, 80)}); it is listed as owed after ${STUCK_MS / 60_000} minutes`));
    log(`[credits] session ${sessionId} refused (${why}); ${refunded ? "refunded" : "NOT refunded"}, no key issued`);
    onRefused?.(refunded, { awaitsApproval });
    return refusedAnswer(`${prefix}:${outcome}`);
  }
  // THE OPERATOR APPROVES A REFUSED PURCHASE'S REFUND (POST
  // /__operator/credits/refusal-refund). Only for a session on the owed list
  // (refusalsToRefund) whose payment was made in stablecoins: a card payment's
  // owed refund is still made by hand in Stripe and marked. The charge is read
  // and its paying wallet screened again here, since a refund goes back to
  // that wallet: listed, it is held as blocked property (nothing sent, a
  // sanctions event, off the owed list); unreadable or unscreenable, nothing
  // is sent and it stays owed. A charge already refunded in full (by hand) is
  // only marked. One approval of a session at a time in this process; across
  // servers the send carries an idempotency key made from the session and the
  // row's own stamp, so two approvals of one row are one refund at Stripe. A
  // send that fails is written "failed@<ms>" (a new stamp, so the next
  // approval is a new send, not a replay of the failure) and never over a
  // row another server has already recorded as refunded or blocked; when the
  // charge then shows the whole payment refunded, the row is marked refunded.
  const approvingRefusals = new Set();
  const refusalStampOf = (v) => (/@(\d+)$/.exec(String(v || "")) || [])[1] || "0";
  const refusalKindOf = (v) => (isRefused(v) ? String(v).slice(0, String(v).lastIndexOf(":")) : "");
  // What an approval reads before it decides anything, for the live call and
  // for the route's answer without `live` (refusalRefundPreview), so the two
  // refuse the same sessions: the row, the session's payment, its charge, and
  // that the payment was made in stablecoins. `refuse` is the answer when one
  // of them stops it.
  async function readRefusalCharge(id) {
    const row = (usePg ? (await pgGet("_sessions")) || {} : sessionsIdx())[id];
    let session = null;
    try { session = await stripe.checkout.sessions.retrieve(id); } catch { session = null; }
    if (!session) return { refuse: { status: "unread", session: id } };
    const paymentIntent = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id || null;
    if (!paymentIntent) return { refuse: { status: "no_payment", session: id } };
    let charge = null;
    try { charge = (await stripe.paymentIntents.retrieve(paymentIntent, { expand: ["latest_charge"] }))?.latest_charge || null; } catch { charge = null; }
    if (!charge) return { refuse: { status: "unread", session: id } };
    const details = charge.payment_method_details;
    if (!chargeIsStablecoin(details)) return { refuse: { status: "not_stablecoin", session: id } };
    return { row, paymentIntent, charge, details, verdict: chargeRefundScreen(details) };
  }
  /** What POST /__operator/credits/refusal-refund answers without `live`:
   *  the lookup approveRefusalRefund makes, with nothing sent or written.
   *  "listed" (an approval would act on it; `awaitingApproval` as the list
   *  reads it, `screen` what the wallet screen reads now), or the status the
   *  live call would refuse it with. */
  async function refusalRefundPreview(sessionId) {
    const id = String(sessionId || "");
    if (!SESSION_RE.test(id)) return { status: "invalid" };
    if (!(await refusalsToRefund()).includes(id)) return { status: "not_listed" };
    const read = await readRefusalCharge(id);
    if (read.refuse) return read.refuse;
    if (read.verdict !== "clear" && read.verdict !== "listed") return { status: "unscreened", session: id };
    return { status: "listed", session: id, awaitingApproval: refusalOutcome(read.row) === "approval", screen: read.verdict };
  }
  async function approveRefusalRefund(sessionId) {
    const id = String(sessionId || "");
    if (!SESSION_RE.test(id)) return { status: "invalid" };
    if (!(await refusalsToRefund()).includes(id)) return { status: "not_listed" };
    if (approvingRefusals.has(id)) return { status: "in_progress" };
    approvingRefusals.add(id);
    try {
      const read = await readRefusalCharge(id);
      if (read.refuse) return read.refuse;
      const { row, paymentIntent, charge, details, verdict } = read;
      const cents = Math.max(0, Number(charge.amount) || 0);
      if (verdict === "listed") {
        let written = false;
        for (let i = 0; i < 3 && !written; i++) { try { await setRefusal(id, "blocked"); written = true; } catch { /* tried again */ } }
        if (!written) { heldRefusals.add(id); log(`[credits] session ${id}: held as blocked property, but its outcome could NOT be written; it is held from the owed list in this process - record it as blocked by hand and send nothing`); }
        let row = null;
        try {
          row = await recordSanctions({ kind: "blocked-payment", paymentRef: id, address: walletOfCharge(details), rail: "stripe-crypto", network: String(details?.crypto?.network || "") || null, asset: String(details?.crypto?.token_currency || "") || null, amount: (cents / 100).toFixed(2), amountUsd: cents / 100, route: "credits refusal", via: HELD_REFUSAL_VIA, detail: `credits session ${id}, payment ${paymentIntent}: the paying wallet is on a sanctions list at the approval of its refund; held as blocked property, nothing sent` });
        } catch { row = null; }
        log(`[credits] session ${id}: the refund was approved, but the paying wallet is on a sanctions list; held as blocked property (not refunded)${row ? ", sanctions event recorded" : ", but its sanctions event was NOT recorded; record it by hand"}`);
        return { status: "blocked", session: id };
      }
      if (verdict !== "clear") {
        log(`[credits] session ${id}: the refund was approved, but ${walletOfCharge(details) ? "the sanctions list is not loaded" : "the paying address could not be read"}, so the paying wallet could not be screened and nothing was sent; it stays owed`);
        return { status: "unscreened", session: id };
      }
      const had = Math.max(0, Number(charge.amount_refunded) || 0);
      if (cents > 0 && had >= cents) {
        await setRefusal(id, "refunded");
        log(`[credits] session ${id}: the payment already shows a full refund; marked refunded, nothing sent`);
        return { status: "refunded", session: id, refundedUsd: cents / 100, alreadyRefunded: true };
      }
      // What Stripe says of the refund it made. "failed" or "canceled": nothing
      // moved, so it is a send that failed (owed, and the next approval is a
      // new send). "pending" or "requires_action": Stripe holds the refund and
      // has not finished it; the row reads refunded and the answer carries the
      // status, since no webhook follows a refusal's refund.
      let refundStatus = "";
      try {
        // credits_refusal: the kind the refusal was recorded under, so the cause still reaches Stripe.
        const made = await stripe.refunds.create({ payment_intent: paymentIntent, metadata: { credits_refused: "approved", ...(refusalKindOf(row) ? { credits_refusal: refusalKindOf(row) } : {}) } }, { idempotencyKey: `credits-refusal-refund-${id}-${refusalStampOf(row)}` });
        refundStatus = String(made?.status || "");
        if (refundStatus === "failed" || refundStatus === "canceled") throw new Error(`Stripe answered the refund with the status ${refundStatus}`);
      } catch (e) {
        // Another server's approval of the same row may have sent it: the charge says.
        let sent = null;
        try { sent = Math.max(0, Number((await stripe.paymentIntents.retrieve(paymentIntent, { expand: ["latest_charge"] }))?.latest_charge?.amount_refunded) || 0); } catch { sent = null; }
        if (cents > 0 && sent !== null && sent >= cents) {
          await setRefusal(id, "refunded").catch(() => {});
          log(`[credits] session ${id}: the approved refund was not sent from this request, and the payment already shows a full refund; marked refunded`);
          return { status: "refunded", session: id, refundedUsd: cents / 100, alreadyRefunded: true };
        }
        await setRefusal(id, `failed@${now()}`, { unless: ["refunded", "blocked"] }).catch(() => {});
        // The write above never lands over a row another server's approval
        // recorded as refunded: when the row reads so, that request sent it.
        let rowNow = null;
        try { rowNow = (usePg ? (await pgGet("_sessions")) || {} : sessionsIdx())[id]; } catch { rowNow = null; }
        if (refusalOutcome(rowNow) === "refunded") {
          log(`[credits] session ${id}: the approved refund was not sent from this request; another approval of it is recorded as refunded`);
          return { status: "refunded", session: id, refundedUsd: cents / 100, alreadyRefunded: true };
        }
        log(`[credits] session ${id}: the approved refund FAILED (${String(e?.message || e).slice(0, 160)}); it stays owed - approve it again, or refund it by hand, then mark it`);
        return { status: "failed", session: id };
      }
      const unfinished = refundStatus === "pending" || refundStatus === "requires_action";
      await setRefusal(id, "refunded").catch((e) => log(`[credits] session ${id}: the approved refund was sent, but its outcome could not be recorded (${String(e?.message || e).slice(0, 80)}); approving it again reads the charge and marks it`));
      log(`[credits] session ${id}: the operator approved the refund ($${((cents - had) / 100).toFixed(2)}); sent${unfinished ? `, and Stripe reads it ${refundStatus}: read it in Stripe until it has succeeded` : ""}`);
      return { status: "refunded", session: id, refundedUsd: (cents - had) / 100, ...(unfinished ? { refundStatus } : {}) };
    } finally { approvingRefusals.delete(id); }
  }
  // A payment from a wallet on the sanctions list: blocked property. Nothing
  // is issued and NOTHING is refunded (a refund would transfer the property
  // to the listed person); the session is claimed with the outcome "blocked"
  // (never listed as a refund owed), and a sanctions event of kind
  // "blocked-payment" records it for the blocked-property report, with the
  // address the list names. When the event cannot be written the hold stands
  // and the log says to record it by hand.
  async function blockListedPayment(sessionId, paymentIntent, buyer, paidCents, what) {
    if (!(await refuseSession(sessionId, REFUSAL_KINDS.review, "blocked"))) {
      const theirs = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
      return isRefused(theirs[sessionId]) ? refusedAnswer(theirs[sessionId]) : claimedAnswer(theirs[sessionId] ? await readRec(theirs[sessionId]) : null);
    }
    const w = buyer.listedWallet || {};
    let row = null;
    try {
      row = await recordSanctions({ kind: "blocked-payment", address: w.address, rail: "stripe-crypto", network: w.network, asset: w.asset, amount: (paidCents / 100).toFixed(2), amountUsd: paidCents / 100, route: `credits ${what}`, via: "credits-claim", detail: `credits ${what} session ${sessionId}, payment ${paymentIntent || "none"}: held as blocked property, not refunded, nothing issued` });
    } catch { row = null; }
    log(row
      ? `[credits] session ${sessionId} refused: the paying wallet is on a sanctions list; held as blocked property (not refunded), no key issued, sanctions event recorded`
      : `[credits] session ${sessionId} refused: the paying wallet is on a sanctions list; held as blocked property (not refunded), no key issued, but its sanctions event was NOT recorded; record it by hand`);
    return refusedAnswer(`${REFUSAL_KINDS.review}:blocked`);
  }
  // One buyer's purchases are decided one at a time, so two claims cannot
  // both pass the daily limit on the same total: in this process by a chain
  // on every key of the buyer (the email, the card, the paying wallet: two
  // purchases that share any one of them take turns), and across servers by
  // a short lock per key that expires after BUYER_LOCK_MS so a crashed holder
  // frees it: a Redis lock (SET NX PX, released by token) where the shared
  // store is on, and on the database store a lease row per key
  // (src/state-db.js leases, one owner per claim), so servers that share
  // only the database take turns too. No database connection is held while
  // a claim runs, and the card refund happens outside any transaction.
  const BUYER_LOCK_MS = 30_000;
  const buyerChains = new Map();
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  async function sharedBuyerLock(keys) {
    if (!keys.length || !sharedLimitsEnabled()) return null;
    let c;
    try { c = await getSharedRedisClient(); } catch { c = null; }
    if (!c) return null;
    const token = randomBytes(12).toString("hex");
    const held = [];
    const deadline = now() + BUYER_LOCK_MS + 5_000;
    try {
      for (const k of keys) {
        const name = `a402:credits-buyer:${k}`;
        for (;;) {
          if ((await c.set(name, token, { NX: true, PX: BUYER_LOCK_MS })) === "OK") { held.push(name); break; }
          if (now() > deadline) throw new Error("buyer lock wait exceeded");
          await sleepMs(50);
        }
      }
    } catch (e) {
      await releaseShared(c, held, token);
      log(`[credits] buyer lock unavailable (${String(e?.message || e).slice(0, 80)}); deciding on this server's order`);
      return null;
    }
    return { c, held, token };
  }
  async function releaseShared(c, held, token) {
    for (const name of held) {
      try { await c.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", { keys: [name], arguments: [token] }); } catch { /* it expires */ }
    }
  }
  // The database store's lock: one lease row per key, owned by this claim alone.
  async function dbBuyerLock(keys) {
    if (!usePg || !keys.length) return null;
    const owner = `buyer:${randomBytes(12).toString("hex")}`;
    const held = [];
    const deadline = Date.now() + BUYER_LOCK_MS + 5_000;
    try {
      for (const k of keys) {
        const name = `credits-buyer:${k}`;
        for (;;) {
          if (await leases.acquire(name, { owner, ttlMs: BUYER_LOCK_MS })) { held.push(name); break; }
          if (Date.now() > deadline) throw new Error("buyer lock wait exceeded");
          await sleepMs(25);
        }
      }
    } catch (e) {
      await releaseDb(held, owner);
      log(`[credits] buyer lock on the database unavailable (${String(e?.message || e).slice(0, 80)}); deciding on this server's order`);
      return null;
    }
    return { held, owner };
  }
  async function releaseDb(held, owner) {
    for (const name of held) { try { await leases.release(name, { owner }); } catch { /* it expires */ } }
  }
  async function withBuyerLock(buyer, fn) {
    // Lock names carry the buyer's digests, never an email, a fingerprint or an address.
    const keys = [buyer.email && `e:${emailDigestOf(buyer.email)}`, buyer.cardDigest && `c:${buyer.cardDigest}`, typeof buyer.walletDigest === "string" && buyer.walletDigest && `w:${buyer.walletDigest}`].filter(Boolean).sort();
    const run = async () => {
      const lock = await sharedBuyerLock(keys);
      let db = null;
      try {
        db = await dbBuyerLock(keys);
        return await fn();
      } finally {
        if (db) await releaseDb(db.held, db.owner);
        if (lock) await releaseShared(lock.c, lock.held, lock.token);
      }
    };
    // After the latest claim on each of the buyer's keys, and the one every later claim on any of them waits for.
    const names = keys.length ? keys : ["anon"];
    const prev = Promise.all(names.map((k) => (buyerChains.get(k) || Promise.resolve()).catch(() => {})));
    const next = prev.then(run);
    for (const k of names) buyerChains.set(k, next);
    try { return await next; } finally { for (const k of names) if (buyerChains.get(k) === next) buyerChains.delete(k); }
  }
  // Claim-once on the database: the index row gains this session only when it
  // does not carry it yet (one conditional statement). Resolves the index
  // body when this call claimed it, null when another one did.
  // `c`: the transaction the claim belongs to (the record it names is written in the same one).
  async function claimSessionPg(sessionId, hash, c = null) {
    const r = await (c ? (q, v) => c.query(q, v) : stateQuery)(
      `INSERT INTO ${RT()} (collection, id, body) VALUES ($1, '_sessions', jsonb_build_object($2::text, $3::text))
       ON CONFLICT (collection, id) DO UPDATE SET body = ${RT()}.body || jsonb_build_object($2::text, $3::text), updated_at = now()
       WHERE NOT (${RT()}.body ? $2::text)
       RETURNING body`,
      [COLL, sessionId, hash],
    );
    return r.rowCount === 1 ? r.rows[0].body : null;
  }

  // A fraud warning on a payment that has no key yet (the claim comes later,
  // or its webhook failed) is remembered in the store, so a later claim or
  // top-up on that payment issues nothing and is refunded in full.
  async function rememberWarned(paymentIntent, warningId = null) {
    const entry = { at: now(), ...(warningId ? { id: String(warningId).slice(0, 64) } : {}) };
    if (usePg) {
      await readyP();
      const r = await stateQuery(
        `INSERT INTO ${RT()} (collection, id, body) VALUES ($1, '_warned', jsonb_build_object($2::text, $3::jsonb))
         ON CONFLICT (collection, id) DO UPDATE SET body = ${RT()}.body || jsonb_build_object($2::text, $3::jsonb), updated_at = now()
         RETURNING body`,
        [COLL, paymentIntent, JSON.stringify(entry)]);
      if (r.rows[0]?.body) through(WARNED, r.rows[0].body);
      return;
    }
    await updateJsonIndex(WARNED, (idx) => {
      if (idx[paymentIntent]) return {};
      idx[paymentIntent] = entry;
      return { write: true };
    }).catch(() => { throw new Error("could not record the warned payment"); });
  }
  async function warnedPayment(paymentIntent) {
    if (!paymentIntent) return false;
    if (usePg) { await readyP(); return Boolean(((await pgGet("_warned")) || {})[paymentIntent]); }
    return Boolean(warnedIdx()[paymentIntent]);
  }
  // A warning recorded while this payment was being issued (the warning saw
  // no key yet, the claim saw no warning yet) freezes the key it now names.
  // Never throws: the purchase stands, and its payment event asks again (warnedOnKey).
  async function warnedAfterIssue(paymentIntent) {
    try { if (paymentIntent && await warnedPayment(paymentIntent)) await fraudWarning(paymentIntent); }
    catch (e) { log(`[credits] fraud warning on ${paymentIntent} after issue not applied (${String(e?.message || e).slice(0, 80)}); the payment's event asks again`); }
  }
  // The same check for a payment event, on the balance its session is on,
  // whoever issued it and however often the event comes: a warning remembered
  // and not on the balance yet is applied. One that cannot be read or applied
  // throws, so the event is sent again.
  async function warnedOnKey(keyId) {
    const rec = (await liveKeyById(keyId))?.rec;
    for (const pi of Array.isArray(rec?.paymentIntents) ? rec.paymentIntents : []) {
      if ((Array.isArray(rec.fraudWarnings) ? rec.fraudWarnings : []).some((w) => w.pi === pi)) continue;
      if (await warnedPayment(pi)) await fraudWarning(pi);
    }
  }

  // ---- the one reveal of a key another claimer minted -----------------------
  // Sealed under a key derived from the server's tag secret (a random one per
  // process without it), the session and the nonce digest; kept with the
  // digest and an expiry, taken (read and erased) in one step by the claim
  // presenting the matching nonce.
  const revealSecret = tagSecret || randomBytes(32);
  const revealKey = (sessionId, d) => createHmac("sha256", revealSecret).update(`credits-reveal|${sessionId}|${d}`).digest();
  function seal(sessionId, d, key) {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", revealKey(sessionId, d), iv);
    const ct = Buffer.concat([c.update(String(key), "utf8"), c.final()]);
    return { d, iv: iv.toString("base64url"), c: ct.toString("base64url"), t: c.getAuthTag().toString("base64url"), exp: now() + REVEAL_KEEP_MS - REVEAL_SWEEP_MS };
  }
  function unseal(sessionId, e) {
    try {
      const dc = createDecipheriv("aes-256-gcm", revealKey(sessionId, e.d), Buffer.from(e.iv, "base64url"));
      dc.setAuthTag(Buffer.from(e.t, "base64url"));
      return Buffer.concat([dc.update(Buffer.from(e.c, "base64url")), dc.final()]).toString("utf8");
    } catch { return null; }
  }
  async function keepReveal(sessionId, d, key) {
    const entry = seal(sessionId, d, key);
    if (usePg) {
      await stateQuery(
        `INSERT INTO ${RT()} (collection, id, body) VALUES ($1, '_reveals', jsonb_build_object($2::text, $3::jsonb))
         ON CONFLICT (collection, id) DO UPDATE SET body = COALESCE((SELECT jsonb_object_agg(k, v) FROM jsonb_each(${RT()}.body) AS e(k, v) WHERE (v->>'exp')::bigint > $4), '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb), updated_at = now()`,
        [COLL, sessionId, JSON.stringify(entry), now()]);
      return;
    }
    const t = now();
    await updateJsonIndex(REVEALS, (idx) => {
      for (const [k, e] of Object.entries(idx)) if (!(Number(e?.exp) > t)) delete idx[k];
      idx[sessionId] = entry;
      return { write: true };
    }).catch(() => { throw new Error("could not keep the reveal"); });
  }
  // Delete every reveal past its expiry, now: run by every take and by a
  // timer every REVEAL_SWEEP_MS (and the account sweep), so a sealed key the
  // buying browser never came back for is gone within REVEAL_KEEP_MS, on both
  // backends, whether or not another reveal is ever written.
  async function sweepReveals() {
    const t = now();
    if (usePg) {
      const r = await stateQuery(
        `UPDATE ${RT()} SET body = COALESCE((SELECT jsonb_object_agg(k, v) FROM jsonb_each(${RT()}.body) AS e(k, v) WHERE (v->>'exp')::bigint > $2), '{}'::jsonb), updated_at = now()
         WHERE collection = $1 AND id = '_reveals' AND EXISTS (SELECT 1 FROM jsonb_each(${RT()}.body) AS e(k, v) WHERE NOT ((v->>'exp')::bigint > $2))
         RETURNING body`,
        [COLL, t]);
      return r.rowCount;
    }
    if (!existsSync(REVEALS)) return 0;
    return updateJsonIndex(REVEALS, (idx) => {
      let gone = 0;
      for (const [k, e] of Object.entries(idx)) if (!(Number(e?.exp) > t)) { delete idx[k]; gone++; }
      return { write: gone > 0, result: gone };
    }).catch(() => { throw new Error("could not prune the reveals"); });
  }
  const sweepRevealsQuietly = () => sweepReveals().catch((e) => { log(`[credits] reveal sweep failed: ${String(e?.message || e).slice(0, 120)}`); return 0; });
  {
    const t = setInterval(() => { if (!loader || loader.isLoaded()) sweepRevealsQuietly(); }, REVEAL_SWEEP_MS);
    t.unref?.();
  }
  // The sealed key for this session when `nd` is its nonce digest, erased in
  // the same step; null otherwise (no entry, another browser, or expired). An
  // expired entry is deleted by the take that finds it (sweepReveals).
  async function takeReveal(sessionId, nd) {
    const t = now();
    let e = null;
    if (usePg) {
      // The target row's own condition (body ? session) is checked again
      // under the row lock, so two takes at once reveal once.
      const r = await stateQuery(
        `UPDATE ${RT()} AS r SET body = r.body - $2::text, updated_at = now()
         FROM (SELECT body->$2::text AS v FROM ${RT()} WHERE collection = $1 AND id = '_reveals') AS old
         WHERE r.collection = $1 AND r.id = '_reveals' AND r.body ? $2::text AND r.body->$2::text->>'d' = $3 AND (r.body->$2::text->>'exp')::bigint > $4
         RETURNING old.v AS v`,
        [COLL, sessionId, nd, t]);
      e = r.rows[0]?.v || null;
      if (!e) await sweepRevealsQuietly();
    } else {
      // Taken under the index's lock: two takes at once reveal once.
      e = await updateJsonIndex(REVEALS, (idx) => {
        const cand = Object.hasOwn(idx, sessionId) ? idx[sessionId] : null;
        if (!cand || !sameHex(cand.d, nd) || !(Number(cand.exp) > t)) return {};
        delete idx[sessionId];
        for (const [k, x] of Object.entries(idx)) if (!(Number(x?.exp) > t)) delete idx[k];
        return { write: true, result: cand };
      }).catch(() => null);
      if (!e) { await sweepRevealsQuietly(); return null; }
    }
    return e && sameHex(e.d, nd) ? unseal(sessionId, e) : null;
  }

  // Claim the key for a paid session: mints ONCE; later claims say "claimed".
  // `reveal`: the claimer's reveal nonce (the thanks page's cookie), which
  // alone opens a key another claimer minted first, once.
  // `event`: a payment event's claim (src/card-reversal-hooks.js), which throws
  // when the warned check could not be made, also on a session claimed before.
  async function claim(sessionId, { reveal = null, event = false } = {}) {
    const nd = typeof reveal === "string" && REVEAL_NONCE_RE.test(reveal) ? createHash("sha256").update(reveal).digest("hex") : null;
    const out = await claimOnce(sessionId, nd);
    if (event && out?.keyId) await warnedOnKey(out.keyId);
    if (event && out?.status === "claimed" && out.keyId && !out.combined) await keyMailCheck(out.keyId);
    if (nd && out?.status === "claimed" && out.keyId) {
      const key = await takeReveal(sessionId, nd).catch((e) => { log(`[credits] reveal read failed: ${String(e?.message || e).slice(0, 120)}`); return null; });
      if (key) return { status: "minted", key, keyId: out.keyId, balanceUsd: out.balanceUsd };
    }
    return out;
  }
  // THE KEY MAIL. A record is written with `keyMailOwed` (the moment), taken off
  // once the provider took the mail. A payment event that finds it still there
  // waits for the mail being sent, asks to be sent again while it is young, and
  // past KEY_MAIL_MS tells the buyer once how to get a key (credits-key-notice.js).
  // A mail the provider refuses is counted (`keyMailRefused`) and given up at KEY_MAIL_TRIES.
  const keyMailDone = (hash) => mutate(hash, (r) => { if (!r?.keyMailOwed) return { result: false }; delete r.keyMailOwed; return { rec: r, result: true }; });
  async function keyMailCheck(keyId) {
    const read = async () => { const hit = (await keysByKeyId(keyId))[0]; return hit?.rec?.keyMailOwed ? hit : null; };
    let hit = await read();
    for (let i = 0; hit && now() - hit.rec.keyMailOwed < KEY_MAIL_MS && i < 12; i++) { await sleepMs(250); hit = await read(); }
    if (!hit) return;
    if (now() - hit.rec.keyMailOwed < KEY_MAIL_MS) throw Object.assign(new Error("the key's mail is not known to have gone yet"), { statusCode: 503, retryEvent: true, code: "key_mail_pending" });
    // Taken off first, so two deliveries tell it once; put back when it did not go.
    const at = hit.rec.keyMailOwed;
    if (!(await keyMailDone(hit.hash))) return;
    const r = hit.rec;
    // A key in use reached its buyer; one switched off is not offered, and a page that is not served is not linked.
    if (r.disabled || Number(r.calls) > 0 || !r.email || !creditsHoldersServed()) return;
    if (await sendEmail({ to: r.email, ...buildKeyOnPageEmail({ keyId, balanceUsd: microToUsd(r.balanceMicro), baseUrl }) }).catch(() => false)) { log(`[credits] key ${keyId}: its mail was never confirmed; its buyer was told how to get a key`); return; }
    // Refused KEY_MAIL_TRIES times (an address that takes no mail): the mark stays off, so the
    // event is answered and no later one mails. The balance and the key are as they were.
    const refused = await mutate(hit.hash, (x) => {
      if (!x || x.keyMailOwed) return { result: 0 };
      const n = (Number(x.keyMailRefused) || 0) + 1;
      return { rec: Object.assign(x, { keyMailRefused: n }, n < KEY_MAIL_TRIES ? { keyMailOwed: at } : {}), result: n };
    });
    if (refused >= KEY_MAIL_TRIES) {
      // Given up only once the operator was told (true), or when this server sends no such
      // mail (null): a notice that did not go puts the mark back, and the event is sent again.
      const told = typeof onKeyMailGivenUp === "function" ? await Promise.resolve().then(() => onKeyMailGivenUp({ keyId, tries: refused })).catch(() => false) : null;
      if (told !== false) { log(`[credits] key ${keyId}: the mail about its key was refused ${refused} times and is tried no more; the balance and the key are unchanged`); return; }
      await mutate(hit.hash, (x) => (x && !x.keyMailOwed ? { rec: Object.assign(x, { keyMailOwed: at }), result: true } : { result: false }));
    }
    throw Object.assign(new Error("the mail about a key could not be sent"), { statusCode: 503, retryEvent: true, code: "key_mail_failed" });
  }
  async function claimOnce(sessionId, nd) {
    if (typeof sessionId !== "string" || !SESSION_RE.test(sessionId)) return { status: "invalid" };
    if (usePg) await readyP();
    const idx = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
    if (isRefused(idx[sessionId])) return refusedAnswer(idx[sessionId]);
    if (idx[sessionId]) return claimedAnswer(await liveRecOf(await readRec(idx[sessionId])), sessionId);
    let session;
    // Only Stripe saying there is no such session is "not found": any other
    // failed read decides nothing, and the claim is made again.
    try { session = await stripe.checkout.sessions.retrieve(sessionId, {}, { timeout: 8000, maxNetworkRetries: 1 }); } catch (e) { if (sessionMissing(e)) return { status: "not_found" }; throw sessionUnread(e); }
    const packKey = session?.metadata?.credits_pack;
    const p = Object.hasOwn(CREDIT_PACKS, String(packKey)) ? CREDIT_PACKS[packKey] : null;
    // A session a promotion code took the whole price of completes with no
    // payment (no_payment_required); only one whose total is 0 is read so.
    const free = Boolean(p) && session?.payment_status === "no_payment_required" && paidCentsOf(session, p.cents) === 0;
    // A delayed payment still processing: its async_payment_succeeded event issues the key.
    if (paymentProcessing(session)) return { status: "processing" };
    if (!session || session.mode !== "payment" || (session.payment_status !== "paid" && !free)) return { status: "unpaid" };
    if (!p) return { status: "invalid" };
    const email = session.customer_details?.email || session.customer_email || null;
    const loadedMicro = p.cents * 10_000;
    const paymentIntent = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id || null;
    const buyer = await buyerOf(session, paymentIntent, { nothingPaid: paidCentsOf(session, p.cents) === 0 });
    // A top-up (started from the balance page) adds to the balance it names.
    const topupOf = session.metadata?.credits_topup;
    if (typeof topupOf === "string" && topupOf) return withBuyerLock(buyer, () => topUp({ session, sessionId, packKey, p, paymentIntent, buyer, keyId: topupOf, account: emailKeyOf(session.metadata?.credits_account) }));
    return withBuyerLock(buyer, () => issue({ session, sessionId, packKey, p, email, loadedMicro, paymentIntent, buyer, nd }));
  }

  // Decide and issue one paid session, holding the buyer's lock.
  async function issue({ session, sessionId, packKey, p, email, loadedMicro, paymentIntent, buyer, nd = null }) {
    // Re-check the index right before minting (two tabs, or the webhook and
    // the thanks page, claiming at once).
    const again = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
    if (isRefused(again[sessionId])) return refusedAnswer(again[sessionId]);
    if (again[sessionId]) return claimedAnswer(await readRec(again[sessionId]), sessionId);
    // An EU or UK billing address: the tax treatment of the sale (below).
    const country = billingOf(session, buyer)?.country || "";
    const hasTaxId = Array.isArray(session.customer_details?.tax_ids) && session.customer_details.tax_ids.some((t) => t?.value && (t.type === "eu_vat" || t.type === "gb_vat"));
    // What was paid (less than the pack's price under a promotion code), and
    // whether all of it already went back (never true when nothing was paid).
    const paidCents = paidCentsOf(session, p.cents);
    const nothingPaid = paidCents === 0;
    const wholeRefunded = paidCents > 0 && buyer.refundedCents >= paidCents;
    const refuse = (prefix, why) => refuseAndRefund(sessionId, paymentIntent, prefix, why, null, { nothingPaid });
    // A stablecoin payment from a wallet on the sanctions list: blocked
    // property, held and never refunded (checked before any refusal that refunds).
    if (!wholeRefunded && !nothingPaid && buyer.listedWallet) return blockListedPayment(sessionId, paymentIntent, buyer, paidCents, "purchase");
    const sanctionedAt = wholeRefunded ? null : sanctionedWhere(session, buyer);
    if (sanctionedAt) return refuseSanctionedRegion(sessionId, paymentIntent, sanctionedAt, paidCents, "purchase", { nothingPaid, email: emailKeyOf(session.metadata?.credits_account) });
    if (!wholeRefunded && await warnedPayment(paymentIntent)) return refuse(REFUSAL_KINDS.review, "fraud_warning");
    // A stablecoin payment from a wallet this server blocks issues nothing and is refunded.
    if (!wholeRefunded && buyer.walletBlocked) return refuse(REFUSAL_KINDS.review, "wallet_screen");
    // Nothing about VAT refuses a purchase: with no VAT number the credits are
    // a consumer sale (VAT inside the price); with one the authority has not
    // confirmed, a consumer sale relabeled reverse charge once it is.
    const taxIdStatus = EU_UK.has(country) ? (hasTaxId ? await taxIdVerification(session, buyer.customer) : "none") : null;
    // The buyer's answers to the required checkout fields (business or personal use, terms).
    const fields = Object.fromEntries((Array.isArray(session.custom_fields) ? session.custom_fields : []).map((f) => [String(f?.key || ""), String(f?.dropdown?.value || "")]));
    const consent = { use: fields.use || null, terms: fields.terms === "agreed" ? session.metadata?.terms || null : null };
    // When the terms were accepted: the start of this checkout (the earliest
    // the holder can have read them), which the wallet top-up's terms check
    // compares with the moment its route went on (creditsPurchaseTermsCoveredAt).
    if (consent.terms) consent.termsAt = termsAcceptedAt(session);
    if (buyerUseOf({ consent }) === "personal" && !wholeRefunded) {
      const us = usBuyer(session, buyer);
      if (us === "unread") throw cardUnread();
      // Mailed to the signed-in account the checkout was made from, never to the
      // address typed at payment; a checkout with no account gets no mail.
      if (us === "no" || us === "region") return refusePersonal(sessionId, paymentIntent, emailKeyOf(session.metadata?.credits_account), { nothingPaid }, us === "region");
    }
    // The cap on one key's balance (lowered after this checkout began).
    if (p.cents > creditsBalanceMaxCents()) return refuse(REFUSAL_KINDS.cap, "balance_cap");
    // The daily purchase limit (on the credits issued), checked before anything is issued.
    if ((await boughtInDayCents(buyer, now(), sessionId)) + p.cents > creditsDailyMaxCents()) return refuse(REFUSAL_KINDS.limit, "daily_purchase_limit");
    if (!wholeRefunded && await purchaseRefused(buyer, sessionId)) return refuse(REFUSAL_KINDS.review, "purchase_check");
    // A payment already refunded in full mints nothing (claim-once, nothing
    // to refund); a partial refund is minted net of what went back.
    if (wholeRefunded) {
      // Claimed with its outcome in one write: nothing is owed for it.
      if (!(await refuseSession(sessionId, REFUSAL_KINDS.refunded, "refunded"))) {
        const theirs = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
        return isRefused(theirs[sessionId]) ? refusedAnswer(theirs[sessionId]) : claimedAnswer(theirs[sessionId] ? await readRec(theirs[sessionId]) : null);
      }
      log(`[credits] session ${sessionId} was refunded before its claim; no key issued`);
      return refundedAnswer();
    }
    // Bought at a discount: one payment entry keeps the money paid (`cents`)
    // and the credits loaded (`creditCents`), and the promotion code's id.
    const promo = promoCodeOf(session);
    const pay = paidCents < p.cents ? { pi: paymentIntent, cents: paidCents, creditCents: p.cents, refundedCents: buyer.refundedCents, at: now(), kind: "purchase", session: sessionId, pack: packKey, ...(promo ? { promo } : {}) } : null;
    const refundedMicro = buyer.refundedCents * 10_000;
    const refundedCreditMicro = pay ? creditMicroForMoney(pay, buyer.refundedCents) : refundedMicro;
    const key = newKeyString();
    const hash = hashKey(key);
    const keyId = hash.slice(0, 12);
    // Where the buyer is billed (sales tax sourcing) and any business tax ID given.
    const billing = billingOf(session, buyer);
    const taxIds = Array.isArray(session.customer_details?.tax_ids) ? session.customer_details.tax_ids.map((t) => ({ type: String(t?.type || ""), value: String(t?.value || "") })).filter((t) => t.value) : [];
    // Tax Stripe Tax computed and collected inside the price (CREDITS_PERSONAL_ALL).
    const taxCents = saleTaxCentsOf(session);
    const rec = { keyId, balanceMicro: loadedMicro - refundedCreditMicro, loadedMicro, ...(refundedMicro ? { refundedMicro } : {}), spentMicro: 0, calls: 0, createdAt: new Date(now()).toISOString(), email, ...(emailDigestOf(email) ? { emailDigest: emailDigestOf(email) } : {}), ...(buyer.cardDigest ? { cardDigest: buyer.cardDigest } : {}), ...(buyer.customer ? { customer: buyer.customer } : {}), billing, consent, taxIds, ...(taxIdStatus ? { taxIdStatus } : {}), ...(taxCents ? { taxAtSale: true, taxCents, taxedMicro: loadedMicro - refundedCreditMicro } : {}), sessions: [sessionId], paymentIntents: paymentIntent ? [paymentIntent] : [], ...(pay ? { payments: [pay] } : {}), pack: packKey, ...(email && emailEnabled() ? { keyMailOwed: now() } : {}), lastUsedAt: null };
    note(rec, { k: "purchase", m: loadedMicro - refundedCreditMicro });
    if (usePg) {
      // The claim and its record in one transaction: a write that fails, or a
      // claim another container won, leaves neither.
      let index;
      try {
        index = await withStateTx(async (c) => {
          const won = await claimSessionPg(sessionId, hash, c);
          if (won) await c.query(`INSERT INTO ${RT()} (collection, id, body) VALUES ($1, $2, $3::jsonb)`, [COLL, recId(hash), JSON.stringify(rec)]);
          return won;
        });
      } catch (e) {
        // It may have landed with only the reply lost: the key exists nowhere
        // but here, so the purchase goes on when the index names it.
        const at = await pgGet("_sessions").catch(() => null);
        if (at?.[sessionId] !== hash) throw e;
        index = at;
      }
      if (!index) {
        const theirs = (await pgGet("_sessions")) || {};
        if (isRefused(theirs[sessionId])) return refusedAnswer(theirs[sessionId]);
        return claimedAnswer(theirs[sessionId] ? await pgGet(recId(theirs[sessionId])) : null);
      }
      through(recPath(hash), rec);
      await throughIndex(index);
    } else {
      // The record first (nobody holds its key yet), then the claim, decided
      // on the index as it is now: a claim another request won since `again`
      // was read leaves an orphan record, removed here, and mints nothing.
      lockedRecord(hash, (_cur, write) => write(rec)); // a record that cannot be written throws: nothing is claimed
      const dropRec = () => { cache.delete(hash); idxForget(hash); try { unlinkSync(recPath(hash)); } catch { /* gone */ } };
      let won;
      try { won = await claimSessionFile(sessionId, hash); } catch (e) { dropRec(); throw e; }
      if (!won) {
        dropRec();
        const theirs = sessionsIdx();
        if (isRefused(theirs[sessionId])) return refusedAnswer(theirs[sessionId]);
        return claimedAnswer(theirs[sessionId] ? await readRec(theirs[sessionId]) : null, sessionId);
      }
    }
    // The sale is booked at what was paid (0 under a code that took it all).
    try { onLoad?.({ sessionId, pack: packKey, priceUsd: paidCents / 100, keyId, paymentIntent, billing, taxStatus: taxStatusOf(rec), source: cleanSaleSource(session.metadata?.source) }); } catch { /* accounting never breaks minting */ }
    noteCreditsOps("checkoutsCompleted");
    if (email) {
      // The six ready examples (src/credits-start.js): a link opens one on the balance page and runs nothing.
      let links = [];
      try { if (creditsSalesEnabled()) links = startLinks() || []; } catch { links = []; }
      const claude = creditsConnectorOn() ? claudeNoKeyNote(baseUrl) : "";
      // Pasted into a terminal as it stands: the tool's own method, and nothing
      // a shell reads for itself (an unquoted ? in the address is a pattern to zsh).
      const firstCall = `curl -X POST ${baseUrl}/api/whois -H "Authorization: Bearer ${key}" -H "Content-Type: application/json" -d '{"domain":"example.com"}'`;
      const mailed = sendEmail({ to: email, subject: "Your Agent402 credits key",
        text: `Your prepaid credits are ready: $${(p.cents / 100).toFixed(2)} loaded.\n\n${claude ? `${claude}\n\n` : ""}Your key (keep it secret, it is shown only here and on the thanks page):\n\n${key}\n\n${links.length ? `What do you want to get done? Each link opens a ready example with its price; nothing runs until you press the button.\n${links.map((l) => `${l.label}: ${l.url}`).join("\n")}\n\n` : ""}Use it on our paid tools (a few are paid from a crypto wallet instead: the memory and usage tools, and the ones that buy from an outside seller):\n${firstCall}\n\nBalance: GET ${baseUrl}/api/credits/balance with the same header.\nRefund the unspent balance to the payment method that paid: POST ${baseUrl}/api/credits/refund with the same header (the key is then disabled). ${PROMO_REFUND_SENTENCE}\nMore credits: add to this balance from your balance page and this key keeps working. Refund rules: ${baseUrl}/refunds#credits\n\n${creditsSalesEnabled() ? `Your balance, its history, top-ups and a new key if you lose this one: sign in with this email.\nCheck your balance any time at ${baseUrl}/credits/account\n` : ""}Questions or feedback? Write to ${CREDITS_HELP_EMAIL} with the subject "${creditsFeedbackSubject(keyId)}".\n\nAgent402`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;color:#111315"><h2 style="font-weight:700">Your Agent402 credits key</h2>${claude ? `<p style="font-size:15px"><strong>${claude.replace(`${baseUrl}/start#phone`, (u) => `<a href="${u}">${u}</a>`)}</strong></p>` : ""}<p>$${(p.cents / 100).toFixed(2)} loaded. Keep the key secret - it is shown only here and on the thanks page.</p><pre style="background:#0c0d0f;color:#e9eaec;padding:14px 16px;border-radius:4px;font-size:13px;overflow:auto">${key}</pre>${links.length ? `<p><strong>What do you want to get done?</strong> Each link opens a ready example with its price; nothing runs until you press the button.</p><ul style="padding-left:20px;line-height:1.8">${links.map((l) => `<li><a href="${l.url}">${l.label}</a></li>`).join("")}</ul>` : ""}<p>Use it on our paid tools (a few are paid from a crypto wallet instead: the memory and usage tools, and the ones that buy from an outside seller):</p><pre style="background:#f3f4f5;padding:12px 14px;border-radius:4px;font-size:13px;overflow:auto">${firstCall}</pre><p style="color:#626970;font-size:13px">Balance: <code>GET ${baseUrl}/api/credits/balance</code> with the same header · Refund the unspent balance: <code>POST ${baseUrl}/api/credits/refund</code> with the same header (disables the key). ${PROMO_REFUND_SENTENCE} · More credits: add to this balance from your balance page and this key keeps working · <a href="${baseUrl}/refunds#credits">Refund rules</a></p>${creditsSalesEnabled() ? `<p style="font-size:15px"><strong>Check your balance any time at <a href="${baseUrl}/credits/account">${baseUrl}/credits/account</a></strong></p>` : ""}<p style="color:#626970;font-size:13px">Questions or feedback? <a href="${creditsFeedbackHref(keyId)}">${CREDITS_HELP_EMAIL}</a></p></div>` }); // design-tokens: literal (email body)
      mailed.then((sent) => (sent === false ? null : keyMailDone(hash)), () => null).catch((e) => log(`[credits] key ${keyId}: its mail could not be noted as sent (${String(e?.code || e?.name || "error").slice(0, 40)})`));
    }
    receipt({ kind: "purchase", email, keyId, cents: paidCents, balanceMicro: rec.balanceMicro, paymentIntent, sessionId });
    log(`[credits] minted key ${keyId} ($${(p.cents / 100).toFixed(2)}) for session ${sessionId}`);
    // A checkout bound to a browser's reveal nonce shows its key only to that
    // browser: another claimer (the webhook) mints it, the key is sealed for
    // the thanks page, and this claimer is answered "claimed".
    const bound = String(session.metadata?.credits_reveal || "");
    const kept = REVEAL_DIGEST_RE.test(bound) && !(nd && sameHex(nd, bound));
    if (kept) await keepReveal(sessionId, bound, key).catch((e) => log(`[credits] the key for session ${sessionId} could not be kept for its reveal (${String(e?.message || e).slice(0, 80)}); it was emailed`));
    // Last: the key is mailed and kept by now, so a check that fails loses nothing.
    await warnedAfterIssue(paymentIntent);
    return kept ? { status: "claimed", keyId, balanceUsd: microToUsd(rec.balanceMicro) } : { status: "minted", key, keyId, balanceUsd: microToUsd(rec.balanceMicro) };
  }
  // Our own receipt for a purchase or a top-up (sales on, an email on file).
  function receipt(r) {
    if (!onReceipt || !creditsSalesEnabled() || !r.email) return;
    try { onReceipt({ kind: r.kind, email: r.email, keyId: r.keyId, amountUsd: r.cents / 100, balanceUsd: microToUsd(r.balanceMicro), at: new Date(now()).toISOString(), paymentIntent: r.paymentIntent || null, sessionId: r.sessionId }); } catch { /* a receipt never breaks a purchase */ }
  }

  // TOP-UP. A paid session started from the balance page names the balance it
  // adds to (metadata credits_topup, the key id) and the signed-in buyer
  // (credits_account). It is decided like a purchase (tax ID, daily limit, a
  // payment already refunded) and then added under the key's lock, where the
  // record's own session list makes it land once: the balance must still be
  // the buyer's, enabled, with no refund asked, and with room under the cap
  // for the whole top-up. Anything else is refused and refunded in full.
  // The one place an issued key's loaded total rises: a top-up of a whole
  // pack, by card (topUp) or from a wallet (loadPaid, further down).
  const addPackLoaded = (rec, p) => {
    rec.loadedMicro = (Number(rec.loadedMicro) || 0) + p.cents * 10_000;
  };
  async function keyHashById(keyId) {
    const hit = (await keysByKeyId(keyId))[0];
    return hit ? hit.hash : null;
  }
  // The balance a key id's money is on now: the key's own, or the one it was
  // combined into (src/credits-combine.js), followed as often as it moved.
  async function liveKeyById(keyId) {
    let hit = (await keysByKeyId(String(keyId || "")))[0] || null;
    for (let i = 0; hit?.rec?.combinedInto && i < 50; i++) hit = (await keysByKeyId(hit.rec.combinedInto.keyId))[0] || null;
    return hit ? { hash: hit.hash, rec: hit.rec, keyId: hit.rec.keyId } : null;
  }
  // The live balance of a key id, changed under its lock by `fn(rec, keyId, hash)`.
  // A record that was combined or given a new key between the lookup and the
  // lock is looked up again; one that keeps moving throws (nothing changed).
  // `none` answers a key id no record holds.
  const balanceMoved = () => Object.assign(new Error("the balance moved while it was read; try again"), { statusCode: 503, retryEvent: true });
  async function mutateLive(keyId, none, fn) {
    for (let i = 0; i < 5; i++) {
      const live = await liveKeyById(keyId);
      if (!live) return none;
      let moved = false;
      const out = await mutate(live.hash, (rec) => { moved = !rec || rec.keyId !== live.keyId || Boolean(rec.combinedInto); return moved ? { result: null } : fn(rec, live.keyId, live.hash); });
      if (!moved) return out;
    }
    throw balanceMoved();
  }
  const liveRecOf = async (rec) => (rec?.combinedInto ? (await liveKeyById(rec.keyId))?.rec || rec : rec);
  async function topUp({ session, sessionId, packKey, p, paymentIntent, buyer, keyId, account }) {
    const again = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
    if (isRefused(again[sessionId])) return refusedAnswer(again[sessionId]);
    if (again[sessionId]) return claimedAnswer(await liveRecOf(await readRec(again[sessionId])), sessionId);
    // The balance the checkout named. One combined into another since, also
    // while the checks below run, is followed when the credit is written.
    const begunOn = keyId;
    const country = billingOf(session, buyer)?.country || "";
    const hasTaxId = Array.isArray(session.customer_details?.tax_ids) && session.customer_details.tax_ids.some((t) => t?.value && (t.type === "eu_vat" || t.type === "gb_vat"));
    const paidCents = paidCentsOf(session, p.cents);
    const nothingPaid = paidCents === 0;
    const wholeRefunded = paidCents > 0 && buyer.refundedCents >= paidCents;
    // A top-up billed where the stablecoin method is withheld leaves that
    // region's code on the balance (src/credits-crypto-region.js): the key
    // keeps only its first purchase's billing location, so without the mark
    // the next checkout could not read this one. A top-up that is refused and
    // refunded leaves it too (markWithheld): the billing location is the
    // buyer's whether or not the payment stayed. Only on a balance the
    // signed-in buyer holds, and written whatever CREDITS_CRYPTO reads, so the
    // rule also holds for a balance topped up while the method was off. A
    // mark that cannot be written never stops the refusal or its refund.
    const withheldAt = cryptoWithheldRegionOfBilling(billingOf(session, buyer));
    const markWithheld = async () => {
      if (!withheldAt || !account) return;
      try {
        await mutateLive(begunOn, null, (rec) => { if (!recHasEmail(rec, emailKeyOf(account)) || rec.cryptoWithheld === withheldAt) return { result: null }; rec.cryptoWithheld = withheldAt; return { rec, result: null }; });
      } catch (e) { log(`[credits] session ${sessionId}: the region a refused top-up was billed in could not be left on key ${keyId} (${String(e?.message || e).slice(0, 80)}); the refusal goes on`); }
    };
    const refuse = async (prefix, why) => { await markWithheld(); return refuseAndRefund(sessionId, paymentIntent, prefix, why, null, { nothingPaid }); };
    // A stablecoin payment from a wallet on the sanctions list: blocked
    // property, held and never refunded (checked before any refusal that refunds).
    if (!wholeRefunded && !nothingPaid && buyer.listedWallet) return blockListedPayment(sessionId, paymentIntent, buyer, paidCents, "top-up");
    const sanctionedAt = wholeRefunded ? null : sanctionedWhere(session, buyer);
    if (sanctionedAt) return refuseSanctionedRegion(sessionId, paymentIntent, sanctionedAt, paidCents, "top-up", { nothingPaid, email: account });
    if (!wholeRefunded && await warnedPayment(paymentIntent)) return refuse(REFUSAL_KINDS.review, "fraud_warning");
    // A stablecoin payment from a wallet this server blocks issues nothing and is refunded.
    if (!wholeRefunded && buyer.walletBlocked) return refuse(REFUSAL_KINDS.review, "wallet_screen");
    // Nothing about VAT refuses a purchase: with no VAT number the credits are
    // a consumer sale (VAT inside the price); with one the authority has not
    // confirmed, a consumer sale relabeled reverse charge once it is.
    const taxIdStatus = EU_UK.has(country) ? (hasTaxId ? await taxIdVerification(session, buyer.customer) : "none") : null;
    if ((await boughtInDayCents(buyer, now(), sessionId)) + p.cents > creditsDailyMaxCents()) return refuse(REFUSAL_KINDS.limit, "daily_purchase_limit");
    if (!wholeRefunded && await purchaseRefused(buyer, sessionId)) return refuse(REFUSAL_KINDS.review, "purchase_check");
    if (wholeRefunded) {
      if (!(await refuseSession(sessionId, REFUSAL_KINDS.refunded, "refunded"))) {
        const theirs = usePg ? (await pgGet("_sessions")) || {} : sessionsIdx();
        return isRefused(theirs[sessionId]) ? refusedAnswer(theirs[sessionId]) : claimedAnswer(theirs[sessionId] ? await readRec(theirs[sessionId]) : null, sessionId);
      }
      return refundedAnswer();
    }
    let hash = null;
    const promo = promoCodeOf(session);
    const taxCents = saleTaxCentsOf(session);
    const agreed = (Array.isArray(session.custom_fields) ? session.custom_fields : []).some((f) => f?.key === "terms" && f?.dropdown?.value === "agreed");
    const agreedTerms = agreed && /^\d{4}-\d{2}-\d{2}$/.test(String(session.metadata?.terms || "")) ? String(session.metadata.terms) : null;
    const entry = { pi: paymentIntent, cents: paidCents, ...(paidCents < p.cents ? { creditCents: p.cents } : {}), refundedCents: buyer.refundedCents, at: now(), kind: "topup", session: sessionId, pack: packKey,  ...(paidCents < p.cents && promo ? { promo } : {}), ...(taxCents ? { taxCents } : {}) };
    const addMicro = p.cents * 10_000 - creditMicroForMoney(entry, buyer.refundedCents);
    const us = usBuyer(session, buyer);
    // On the database the credit and the session's claim are one transaction
    // (`inTx`): a claim that fails, or that another request won, credits
    // nothing. `claimed`: this call won the claim, so the sale is its to book.
    let claimed = null;
    const claimIn = (at) => async (c) => { claimed = await claimSessionPg(sessionId, at, c); return claimed; };
    const taken = Object.assign(new Error("the session was claimed by another request"), { code: "session_taken" });
    const credit = () => mutateLive(begunOn, { why: "topup_target" }, (rec, liveId, at) => {
      keyId = liveId; hash = at;
      // Credited before and not claimed (the file store, or a build before the two were one write).
      if (Array.isArray(rec.sessions) && rec.sessions.includes(sessionId)) return { result: { dup: true, email: rec.email, balanceMicro: rec.balanceMicro }, inTx: claimIn(at) };
      if (!account || !recHasEmail(rec, emailKeyOf(account)) || rec.disabled || (rec.refundRequest && !partialDone(rec.refundRequest)) || isStarterRec(rec)) return { result: { why: "topup_target" } };
      if (buyerUseOf(rec) === "personal" && us !== "yes") return { result: { why: us === "unread" ? "card_unread" : us === "region" ? "personal_region" : "personal_us_only" } };
      if ((Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0) + pendingMicroOf(rec) + p.cents * 10_000 > creditsBalanceMaxCents() * 10_000) return { result: { why: "balance_cap" } };
      // The terms version this checkout's holder agreed to, when it is later
      // than the one on record (a date string compares in order).
      // The same version accepted again is recorded at its later moment.
      if (agreedTerms && !(typeof rec.consent?.terms === "string" && rec.consent.terms > agreedTerms)) {
        const same = rec.consent?.terms === agreedTerms ? Number(rec.consent.termsAt) || 0 : 0;
        rec.consent = { ...(rec.consent || {}), terms: agreedTerms, termsAt: Math.max(same, termsAcceptedAt(session)) };
      }
      const pays = Array.isArray(rec.payments) && rec.payments.length ? rec.payments : (() => {
        const first = Array.isArray(rec.paymentIntents) ? rec.paymentIntents[0] || null : null;
        return [{ pi: first, cents: Math.round((Number(rec.loadedMicro) || 0) / 10_000), refundedCents: Math.round((Number(rec.refundedMicro) || 0) / 10_000), at: Date.parse(rec.createdAt) || 0, kind: "purchase", session: Array.isArray(rec.sessions) ? rec.sessions[0] || null : null }];
      })();
      rec.payments = [...pays, { ...entry, ...(liveId !== begunOn ? { begunOn } : {}) }];
      if (withheldAt) rec.cryptoWithheld = withheldAt;
      addPackLoaded(rec, p);
      rec.refundedMicro = rec.payments.reduce((a, x) => a + (Number(x.refundedCents) || 0) * 10_000, 0);
      // The taxed credits still on the key before this top-up (never more
      // than what is left on it): a key written before taxedMicro was kept
      // and wholly taxed starts it here.
      const leftBefore = (Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0);
      if (rec.taxedMicro != null) rec.taxedMicro = Math.min(Math.max(0, Number(rec.taxedMicro) || 0), leftBefore);
      else if (rec.taxAtSale === true) rec.taxedMicro = leftBefore;
      rec.balanceMicro = (Number(rec.balanceMicro) || 0) + addMicro;
      rec.sessions = [...(Array.isArray(rec.sessions) ? rec.sessions : []), sessionId];
      // taxAtSale: every payment that loaded the balance had its tax collected
      // at sale. Each call's sale is booked by taxedMicro (drawTaxed), so a
      // mixed balance counts each credit's tax once: at sale or at use.
      if (taxCents) { rec.taxCents = (Number(rec.taxCents) || 0) + taxCents; rec.taxedMicro = (Number(rec.taxedMicro) || 0) + addMicro; } else delete rec.taxAtSale;
      rec.paymentIntents = [...(Array.isArray(rec.paymentIntents) ? rec.paymentIntents : []), ...(paymentIntent ? [paymentIntent] : [])];
      if ((Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0) >= lowLineOf(rec)) delete rec.lowNoticeAt;
      note(rec, { k: "topup", m: addMicro });
      return { rec, result: { ok: true, email: rec.email, balanceMicro: rec.balanceMicro }, inTx: async (c) => { if (!(await claimIn(at)(c))) throw taken; } };
    });
    let out;
    try { out = await credit(); }
    catch (e) {
      if (!usePg) throw e;
      const at = await pgGet("_sessions").catch(() => null);
      if (e === taken) { if (!at) throw e; return isRefused(at[sessionId]) ? refusedAnswer(at[sessionId]) : claimedAnswer(at[sessionId] ? await liveRecOf(await readRec(at[sessionId])) : null, sessionId); }
      // Landed with only the reply lost: this call's claim, so its sale is booked below.
      const rec = claimed && hash && at?.[sessionId] === hash ? await readRec(hash) : null;
      if (!rec) throw e;
      claimed = at; out = { ok: true, email: rec.email, balanceMicro: rec.balanceMicro };
    }
    if (out?.why === "card_unread") throw cardUnread();
    if (out?.why === "personal_us_only" || out?.why === "personal_region") { await markWithheld(); return refusePersonal(sessionId, paymentIntent, account, { nothingPaid }, out.why === "personal_region"); }
    if (out?.why) return refuse(out.why === "balance_cap" ? REFUSAL_KINDS.cap : REFUSAL_KINDS.topup, out.why);
    if (usePg) { if (claimed) await throughIndex(claimed); }
    else claimed = await claimSessionFile(sessionId, hash);
    // Booked once: by the call whose claim landed, also when an earlier one credited it.
    if (!claimed) return claimedAnswer(await readRec(hash), sessionId);
    try { onLoad?.({ sessionId, pack: packKey, priceUsd: paidCents / 100, keyId, paymentIntent, billing: billingOf(session, buyer), taxStatus: taxCents ? "collected" : taxStatusOf({ taxIdStatus }) }); } catch { /* accounting never breaks a top-up */ }
    noteCreditsOps("checkoutsCompleted");
    receipt({ kind: "topup", email: out.email, keyId, cents: paidCents, balanceMicro: out.balanceMicro, paymentIntent, sessionId });
    log(`[credits] topped up key ${keyId} ($${(p.cents / 100).toFixed(2)}) for session ${sessionId}`);
    await warnedAfterIssue(paymentIntent);
    return claimedAnswer(await readRec(hash), sessionId);
  }

  // A top-up checkout for a balance the signed-in buyer holds. The cap is
  // checked here, before any payment: a pack the balance has no room for is
  // refused with the room left. Answers { url } or throws a buyer-safe 4xx.
  // `noCrypto`: the checkout never offers the stablecoin method, whatever
  // CREDITS_CRYPTO says (the caller's read of where the visitor is,
  // src/credits-crypto-region.js). The billing locations on record for the
  // account (this balance's and its other balances', each with its top-up
  // mark) are read here and withhold it the same way.
  async function createTopupCheckout(keyId, account, packKey, { ip = null, country = null, noCrypto = false, returnTo = null } = {}) {
    const p = Object.hasOwn(CREDIT_PACKS, String(packKey)) ? CREDIT_PACKS[packKey] : null;
    const bad = (msg, extra = {}) => Object.assign(new Error(msg), { statusCode: 400, buyerSafe: true, ...extra });
    if (!p) throw bad(`Unknown credit pack. Valid packs: ${Object.keys(sellablePacks()).join(", ")}`, { validPacks: Object.keys(sellablePacks()) });
    const hash = await keyHashById(String(keyId || ""));
    const rec = hash ? await readRec(hash) : null;
    if (!rec || !account || !recHasEmail(rec, emailKeyOf(account))) throw Object.assign(new Error("No balance with that id is on this account."), { statusCode: 404, buyerSafe: true });
    if (rec.combinedInto) throw bad(`This balance was combined into the balance with key id ${rec.combinedInto.keyId}. Add to that one.`);
    if (rec.disabled || (rec.refundRequest && !partialDone(rec.refundRequest))) throw bad("This balance is closed (refunded or switched off), so it cannot be topped up.");
    // Checked before any payment: a starter balance is promotional credit and never takes money.
    if (isStarterRec(rec)) throw bad(`A starter balance cannot be topped up. Buy credits as a new balance on this page. ${STARTER_NO_CASH_SENTENCE}`);
    const personal = buyerUseOf(rec) === "personal";
    if (personal && !personalUseOffered(country)) throw bad(creditsPersonalAllOn() ? `${regionRefusedText()} What this balance holds keeps working.` : creditsPersonalUsOn() ? "This balance is for personal use, which is sold only to buyers in the US, so it cannot be topped up from here. What it holds keeps working." : "Personal-use credits are not on sale, so this balance cannot be topped up. What it holds keeps working.");
    const capCents = creditsBalanceMaxCents();
    const usedCents = Math.ceil(((Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0) + pendingMicroOf(rec)) / 10_000);
    const roomCents = Math.max(0, capCents - usedCents);
    if (p.cents > roomCents) throw bad(`This balance holds at most $${(capCents / 100).toFixed(2)} and has room for $${(roomCents / 100).toFixed(2)} more, so a $${(p.cents / 100).toFixed(2)} top-up is refused before any payment.`, { roomUsd: roomCents / 100, capUsd: capCents / 100 });
    if (!(await checkoutAllowed({ email: rec.email, ip }))) throw refusedPurchase();
    const guard = checkoutGuards(packKey, p, { email: rec.email, ip, keyId: rec.keyId });
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: rec.email,
      payment_method_options: guard.payment_method_options,
      ...creditsCheckoutMethodFields({ noCrypto: noCrypto === true || cryptoWithheldForBalance(rec) || await accountCryptoWithheld(account) }),
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: p.cents, ...lineTaxFields(), product_data: creditsProductData(p, { topup: true, personal, taxedAtSale: creditsPersonalAllOn() }) } }],
      ...saleTaxFields(),
      tax_id_collection: { enabled: true },
      // A saved Customer: a VAT number given here is checked with the tax
      // authority only once it is saved to one (taxIdVerification below).
      customer_creation: "always",
      custom_fields: checkoutQuestions({ only: buyerUseOf(rec) }),
      custom_text: { submit: { message: ownVoice(`By paying you agree to the Terms of Service (${baseUrl}/terms). The top-up is added to your existing balance, is spent only on Agent402's own services, never expires and carries no fees, and the unspent balance is refunded on request to the payment method that paid. ${PROMO_REFUND_SENTENCE} ${CREDITS_INACTIVE_SENTENCE} ${PRICE_TAX_SENTENCE()}`) + (personal ? ` ${personalUseNote()}` : "") } },
      ...(creditsPromoCodesOn() ? { allow_promotion_codes: true } : {}),
      metadata: { credits_pack: packKey, credits_topup: rec.keyId, credits_account: account, terms: creditsTermsVersion(), ...whereMeta(personal, country) },
      success_url: returnTo?.success || `${baseUrl}/credits/account?topup={CHECKOUT_SESSION_ID}`,
      cancel_url: returnTo?.cancel || `${baseUrl}/credits/account?canceled=1`,
      payment_intent_data: { description: ownVoice(`Agent402 credits top-up ${p.label}`), metadata: guard.piMetadata },
    });
    noteCreditsOps("checkoutsStarted");
    return { id: session.id, url: session.url };
  }

  // What a key spent on the current UTC day (for the holder's daily limit).
  const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
  const daySpentMicro = (rec) => (rec.daySpent && rec.daySpent.d === dayOf(now()) ? Number(rec.daySpent.m) || 0 : 0);
  const addDaySpent = (rec, micro) => { if (!(micro > 0)) return; rec.daySpent = { d: dayOf(now()), m: daySpentMicro(rec) + micro }; };

  // ---- the money moves, as pure steps on one record --------------------------
  // Each answers { rec?, result, after? }: `rec` is the record to write back
  // (absent when nothing changed), `after` the accounting hook to run once it
  // is written. The file and the database backends apply them the same way.
  // `grant` (a connector grant, src/mcp-oauth.js): { id, capUsd }. Its day's
  // spend and holds live on the key's own record (rec.grantDays), so the cap
  // is checked and held under the same lock as the balance, on every replica.
  function authorizeOn(rec, hash, need, priceUsd, holdId = null, grant = null, runKey = null, category = null, askDigest = null) {
    if (!rec) return { result: { ok: false, reason: "unknown" } };
    // A key frozen while a payment that loaded it is questioned (a dispute or
    // a fraud warning, FROZEN) spends nothing, on a key or a connector grant.
    if (rec.disabled && FROZEN.has(rec.disabledReason)) return { result: { ok: false, reason: "frozen", balanceUsd: microToUsd(rec.balanceMicro) } };
    if (rec.disabled && rec.disabledReason === COMBINED) return { result: { ok: false, reason: COMBINED, combinedInto: rec.combinedInto?.keyId || null } };
    if (rec.disabled) return { result: { ok: false, reason: "disabled", balanceUsd: microToUsd(rec.balanceMicro), ...(rec.disabledReason === "revoked" ? { revoked: true } : {}) } };
    // The holder's own limits (set on the balance page): a most per call, and
    // a most per UTC day counting what is spent and what is held.
    const lim = rec.limits || {};
    // The holder's "May not buy" rule: a tool in a category it names is
    // refused before any hold, whatever it costs. No rule, or a route with no
    // category, is not read.
    // `category` is every topic the call buys: the tool's own and those of
    // each tool it runs (src/credits-categories.js creditsTopicsOf).
    const bought = Array.isArray(category) ? category : category ? [category] : [];
    const barred = Array.isArray(lim.blocked) ? bought.find((c) => lim.blocked.includes(c)) : undefined;
    if (barred) return { result: { ok: false, reason: "category_blocked", balanceUsd: microToUsd(rec.balanceMicro), priceUsd, category: barred } };
    if (Number(lim.perCallMicro) > 0 && need > Number(lim.perCallMicro)) return { result: { ok: false, reason: "over_call_limit", balanceUsd: microToUsd(rec.balanceMicro), priceUsd, limitUsd: microToUsd(lim.perCallMicro) } };
    if (Number(lim.dailyMicro) > 0 && daySpentMicro(rec) + (Number(rec.heldMicro) || 0) + need > Number(lim.dailyMicro)) {
      const today = dayOf(now());
      const notify = rec.limitNoticeDay !== today && !rec.lowNoticeOff && onSpendLimit && rec.email ? { keyId: rec.keyId, email: rec.email, limitUsd: microToUsd(lim.dailyMicro) } : null;
      if (notify) rec.limitNoticeDay = today;
      return { ...(notify ? { rec, after: () => { try { onSpendLimit(notify); } catch { /* a notice never breaks a call */ } } } : {}), result: { ok: false, reason: "over_daily_limit", balanceUsd: microToUsd(rec.balanceMicro), priceUsd, limitUsd: microToUsd(lim.dailyMicro) } };
    }
    if (rec.balanceMicro < need) return { result: { ok: false, reason: "insufficient", balanceUsd: microToUsd(rec.balanceMicro), priceUsd, ...(isStarterRec(rec) ? { starter: true } : {}) } };
    // Credit a refund was told of, while its charge cannot be read, is not spent (unreadRefundMicro); the rest is.
    if (rec.unreadRefunds && rec.balanceMicro - unreadRefundMicro(rec) < need) return { result: { ok: false, reason: "frozen", balanceUsd: microToUsd(rec.balanceMicro) } };
    let g = null;
    if (grant) {
      const day = utcDay(now());
      const prev = rec.grantDays?.[grant.id];
      g = prev && prev.d === day ? { ...prev } : { d: day, s: 0, h: 0 };
      const capMicro = usdToMicro(grant.capUsd);
      if ((Number(g.s) || 0) + (Number(g.h) || 0) + need > capMicro) return { result: { ok: false, reason: "daily_cap", balanceUsd: microToUsd(rec.balanceMicro), priceUsd, capUsd: microToUsd(capMicro), spentTodayUsd: microToUsd(Number(g.s) || 0) } };
    }
    // "Ask me above" (src/credits-approvals.js), read last: a call every other
    // rule lets through and priced above the holder's amount runs only on a
    // yes given to this very call (its digest) at this price or more. With
    // none, nothing is held and nothing is written: the gate asks the holder.
    // The yes is used up below, in the write that places the hold, so two
    // sendings of the call cannot both run on it.
    const askAbove = Number(lim.askAboveMicro) || 0;
    let approvalUsed = null;
    if (askAbove > 0 && need > askAbove) {
      // The request's digest is worked out here and nowhere earlier: only a
      // known key with an amount set, on a call above it, pays for reading the input.
      approvalUsed = approvedFor(rec, typeof askDigest === "function" ? askDigest() : askDigest, need, now());
      if (!approvalUsed) return { result: { ok: false, reason: "approval_required", hash, balanceUsd: microToUsd(rec.balanceMicro), priceUsd, limitUsd: microToUsd(askAbove) } };
    }
    if (rec.approvals) {
      const left = { ...liveApprovals(rec.approvals, now()) };
      if (approvalUsed) delete left[approvalUsed];
      if (Object.keys(left).length) rec.approvals = left; else delete rec.approvals;
    }
    if (grant) {
      g.h = (Number(g.h) || 0) + need;
      rec.grantDays = { ...pruneGrantDays(rec.grantDays, utcDay(now())), [grant.id]: g };
    }
    rec.balanceMicro -= need; rec.heldMicro = (rec.heldMicro || 0) + need;
    if (holdId) rec.holds = { ...(rec.holds || {}), [holdId]: { m: need, at: now(), ...(g ? { g: grant.id, gd: g.d } : {}), ...(runKey ? { r: runKey } : {}) } };
    return { rec, result: { ok: true, hash, keyId: rec.keyId, ...(buyerUseOf(rec) === "personal" ? { personal: true } : {}), ...(isStarterRec(rec) ? { starter: true } : {}), heldMicro: need, balanceUsd: microToUsd(rec.balanceMicro), priceUsd, ...(holdId ? { holdId } : {}), ...(approvalUsed ? { approvalUsed } : {}), ...(Array.isArray(lim.blocked) && lim.blocked.length ? { ticked: [...lim.blocked] } : {}), usedBefore: rec.lastUsedAt || rec.createdAt || null } };
  }
  // A grant hold ends: what it held leaves the grant's day, and what the
  // debit took (if any) is that day's spend. A hold from a day already over
  // moves nothing (the new day started from zero).
  function grantHoldDone(rec, entry, held, taken) {
    const id = entry?.g;
    if (!id || !rec.grantDays || !Object.hasOwn(rec.grantDays, id)) return;
    const g = { ...rec.grantDays[id] };
    if (g.d !== entry.gd) return;
    g.h = Math.max(0, (Number(g.h) || 0) - held);
    g.s = (Number(g.s) || 0) + Math.max(0, taken);
    rec.grantDays = { ...rec.grantDays, [id]: g };
  }
  // A hold the sweep already returned (its entry is gone) is worth nothing
  // now: the settle or release that finally arrives moves no money.
  // A caller that names no hold ends the oldest entry of that size, so the
  // entries keep matching heldMicro and the sweep never returns money twice.
  function takeHold(rec, heldMicro, holdId) {
    if (!rec.holds) return heldMicro;
    if (!holdId) {
      // A connector grant's hold is always named; an unnamed end never takes it.
      const hit = Object.entries(rec.holds).filter(([, h]) => Number(h?.m) === Number(heldMicro) && !h?.g).sort((a, b) => a[1].at - b[1].at)[0];
      if (hit) delete rec.holds[hit[0]];
      return heldMicro;
    }
    if (!Object.hasOwn(rec.holds, holdId)) { log(`[credits] key ${rec.keyId}: hold ${holdId.slice(-8)} was already returned by the sweep; nothing moves`); return 0; }
    delete rec.holds[holdId];
    return heldMicro;
  }
  // The job run a hold belongs to (`r`, kept through the settle and the sweep):
  // its sale names it, and endRun finds it after a restart.
  const runOf = (h) => (h?.r ? { runKey: h.r } : {});
  function settleOn(rec, heldMicro, slug, chargeUsd, holdId = null, via = null, debitId = null, buyerOrigin = null) {
    if (!rec) return { result: null };
    // A retried settle whose first attempt landed (its reply was lost): the
    // row already says what that settle took. Nothing moves again, and the
    // sale is booked at that amount (the first attempt never booked it).
    const prior = holdId && !Object.hasOwn(rec.holds || {}, holdId) ? rec.settledHolds?.[holdId] : null;
    // A hold the sweep debited (`booked`) already booked its sale.
    if (prior) {
      const taken = Number(prior.m) || 0;
      return { result: { balanceUsd: microToUsd(rec.balanceMicro), chargedUsd: microToUsd(taken), chargedMicro: taken, heldUsd: microToUsd(Number(prior.h) || taken), returnedUsd: microToUsd(Math.max(0, (Number(prior.h) || taken) - taken)) }, ...(prior.booked ? {} : { after: () => { for (const [m, taxStatus] of debitParts(rec, taken, prior.t != null ? Number(prior.t) || 0 : rec.taxedMicro == null && rec.taxAtSale === true ? taken : 0)) bookDebit(rec, { slug, priceUsd: microToUsd(bookedMicroOf(rec, m)), keyId: rec.keyId, via, buyerOrigin, billing: rec.billing || null, taxStatus, calls: rec.calls, ...runOf(prior) }); } }) };
    }
    // A key frozen while this call ran (a dispute or a fraud warning on the
    // payment that loaded it) takes nothing more: the hold goes back.
    if (rec.disabled && FROZEN.has(rec.disabledReason)) {
      const back = releaseOn(rec, heldMicro, holdId);
      return { rec, result: { balanceUsd: back.result.balanceUsd, chargedUsd: 0, chargedMicro: 0, heldUsd: microToUsd(heldMicro), returnedUsd: microToUsd(heldMicro) } };
    }
    const entry = holdId && rec.holds && Object.hasOwn(rec.holds, holdId) ? rec.holds[holdId] : null;
    heldMicro = takeHold(rec, heldMicro, holdId);
    const held = Math.min(heldMicro, rec.heldMicro || 0);
    const want = Number.isFinite(Number(chargeUsd)) && Number(chargeUsd) > 0 ? usdToMicro(Number(chargeUsd)) : held;
    const taken = Math.min(held, want);
    grantHoldDone(rec, entry, held, taken);
    const returned = held - taken;
    rec.heldMicro = (rec.heldMicro || 0) - held; rec.balanceMicro += returned; rec.spentMicro += taken; rec.calls += 1; rec.lastUsedAt = new Date(now()).toISOString();
    addDaySpent(rec, taken);
    const taxed = drawTaxed(rec, taken);
    if (holdId) rec.settledHolds = recentSettled({ ...(rec.settledHolds || {}), [holdId]: { m: taken, h: held, at: now(), ...(taxed ? { t: taxed } : {}), ...(entry?.r ? { r: entry.r } : {}) } });
    // `d`: the debit id a signed receipt names as its settlement.
    note(rec, { k: "charge", slug: slug ?? null, m: taken, ...(typeof debitId === "string" && debitId ? { d: debitId } : {}) });
    const low = lowCrossed(rec, taken) ? lowNotice(rec) : null;
    return { rec, result: { balanceUsd: microToUsd(rec.balanceMicro), chargedUsd: microToUsd(taken), chargedMicro: taken, heldUsd: microToUsd(held), returnedUsd: microToUsd(returned) }, after: () => { for (const [m, taxStatus] of debitParts(rec, taken, taxed)) bookDebit(rec, { slug, priceUsd: microToUsd(bookedMicroOf(rec, m)), keyId: rec.keyId, via, buyerOrigin, billing: rec.billing || null, taxStatus, calls: rec.calls, ...runOf(entry) }); low?.(); } };
  }
  // What each recent settle took, by hold id (database only): kept long
  // enough for a retry of a settle whose reply was lost, then dropped.
  const SETTLED_KEEP_MS = 15 * 60_000, SETTLED_KEEP_MAX = 200;
  function recentSettled(map) {
    const cut = now() - SETTLED_KEEP_MS;
    const live = Object.entries(map).filter(([, v]) => Number(v?.at) >= cut).sort((a, b) => b[1].at - a[1].at).slice(0, SETTLED_KEEP_MAX);
    return Object.fromEntries(live);
  }
  function releaseOn(rec, heldMicro, holdId = null) {
    if (!rec) return { result: null };
    const entry = holdId && rec.holds && Object.hasOwn(rec.holds, holdId) ? rec.holds[holdId] : null;
    heldMicro = takeHold(rec, heldMicro, holdId);
    const back = Math.min(heldMicro, rec.heldMicro || 0);
    grantHoldDone(rec, entry, back, 0);
    rec.heldMicro = (rec.heldMicro || 0) - back; rec.balanceMicro += back;
    return { rec, result: { balanceUsd: microToUsd(rec.balanceMicro) } };
  }
  function chargeOn(a, priceUsd, slug) {
    if (!a) return { result: null };
    const need = usdToMicro(priceUsd);
    const taken = Math.min(need, a.balanceMicro);
    a.balanceMicro -= taken; a.spentMicro += taken; a.calls += 1; a.lastUsedAt = new Date(now()).toISOString();
    addDaySpent(a, taken);
    const parts = debitParts(a, taken, drawTaxed(a, taken));
    note(a, { k: "charge", slug: slug ?? null, m: taken });
    const low = lowCrossed(a, taken) ? lowNotice(a) : null;
    return { rec: a, result: { balanceUsd: microToUsd(a.balanceMicro), chargedUsd: microToUsd(taken) }, after: () => { for (const [m, taxStatus] of parts) bookDebit(a, { slug, priceUsd: microToUsd(bookedMicroOf(a, m)), keyId: a.keyId, billing: a.billing || null, taxStatus, calls: a.calls }); low?.(); } };
  }

  // Pre-handler authorization WITH RESERVATION: the list price is moved from
  // the available balance into a hold before the handler runs, so N concurrent
  // calls on one key can never collectively exceed the balance (without the
  // hold, every call passed the balance check and only floor(balance/price)
  // debits landed - the rest were served free). settle() converts the hold to
  // spend on a final 200; release() returns it on any other outcome.
  function authorize(keyString, priceUsd, runKey = null, category = null, askDigest = null) {
    if (typeof keyString !== "string" || !KEY_RE.test(keyString)) return answer({ ok: false, reason: "malformed" });
    const hash = hashKey(keyString);
    const need = usdToMicro(priceUsd);
    const holdId = usePg ? `${hash.slice(0, 12)}:${randomBytes(8).toString("hex")}` : null;
    return mutate(hash, (rec) => authorizeOn(rec, hash, need, priceUsd, holdId, null, runKey, category, askDigest));
  }
  // A connector grant's hold (src/mcp-oauth.js): by key id (a grant never
  // holds the key), under the grant's daily cap. Always a named hold, so the
  // settle or release finds the grant it counts against. Async on both backends.
  async function authorizeGrant(keyId, priceUsd, grant, runKey = null, category = null, askDigest = null) {
    const need = usdToMicro(priceUsd);
    // A grant bound to a balance combined into another pays from that one
    // (its id stays, so a retry still finds its kept answer). A combine that
    // lands between the lookup and the lock is followed by looking again.
    for (let i = 0; ; i++) {
      const live = await liveKeyById(keyId);
      if (!live) return { ok: false, reason: "unknown" };
      const { hash } = live;
      const holdId = `${hash.slice(0, 12)}:${randomBytes(8).toString("hex")}`;
      const a = await mutate(hash, (rec) => (rec && rec.keyId === live.keyId ? authorizeOn(rec, hash, need, priceUsd, holdId, grant, runKey, category, askDigest) : { result: { ok: false, reason: "unknown" } }));
      if (a.reason !== COMBINED || i >= 3) return a;
    }
  }
  /** What a grant spent on its key today (USD), for the balance page. */
  async function grantSpentToday(keyId, grantId) {
    const g = (await liveKeyById(keyId))?.rec?.grantDays?.[grantId];
    return g && g.d === utcDay(now()) ? microToUsd(Number(g.s) || 0) : 0;
  }
  /** What a signed-in connector app may read of its own account (the
   *  credits.balance tool, src/mcp-http.js): the balance its key holds and
   *  what this grant spent today (UTC), read from one record by key id. Null
   *  for no such key; `{ unavailable: true }` for a key that cannot pay
   *  (frozen, revoked or turned off), with no figure. Nothing else of the
   *  record leaves here. */
  async function grantAccount(keyId, grantId) {
    const rec = (await liveKeyById(keyId))?.rec;
    if (!rec) return null;
    if (rec.disabled) return { unavailable: true };
    const day = utcDay(now());
    const g = rec.grantDays?.[grantId];
    return { balanceUsd: microToUsd(rec.balanceMicro), spentTodayUsd: g && g.d === day ? microToUsd(Number(g.s) || 0) : 0, day };
  }
  /** The key id and purchase email a claimed Checkout session loaded, or null (internal; never on a public answer). */
  async function sessionOwner(sessionId) {
    if (typeof sessionId !== "string" || !SESSION_RE.test(sessionId)) return null;
    const idx = usePg ? (await readyP(), (await pgGet("_sessions")) || {}) : sessionsIdx();
    const hash = idx[sessionId];
    if (!hash || isRefused(hash)) return null;
    const rec = await liveRecOf(await readRec(hash));
    return rec?.email ? { keyId: rec.keyId, email: rec.email } : null;
  }
  // Final 200: the hold becomes spend. `chargeUsd` (the meter's actual x
  // markup on a metered route) takes LESS than the hold and returns the rest
  // to the balance; it can never take more than was held.
  // `via`: the path the call arrived on (src/sale-path.js), passed to onDebit.
  // `buyerOrigin`: the label src/buyer-origin.js read on the request, passed to onDebit.
  function settle(hash, heldMicro, slug, chargeUsd = null, holdId = null, via = null, debitId = null, buyerOrigin = null) {
    return mutate(hash, (rec) => settleOn(rec, heldMicro, slug, chargeUsd, holdId, via, debitId, buyerOrigin));
  }
  // A final 200 is about to end: mark the hold settling with what the debit
  // takes, so a sweep that finds it after its settle could not land turns it
  // into spend instead of returning it (database only).
  function markSettling(hash, holdId, chargeUsd, slug, via, buyerOrigin = null) {
    return mutatePgNow(hash, (rec) => {
      const h = rec?.holds?.[holdId];
      if (!h) return { result: false };
      const want = Number.isFinite(Number(chargeUsd)) && Number(chargeUsd) > 0 ? usdToMicro(Number(chargeUsd)) : Number(h.m) || 0;
      rec.holds = { ...rec.holds, [holdId]: { ...h, s: { m: Math.min(Number(h.m) || 0, want), slug, via, ...(buyerOrigin ? { o: buyerOrigin } : {}) } } };
      return { rec, result: true };
    });
  }
  // Any non-200 outcome (4xx/5xx, client abort before the response finished):
  // the hold goes back to the balance - nothing was charged.
  function release(hash, heldMicro, holdId = null) {
    return mutate(hash, (rec) => releaseOn(rec, heldMicro, holdId));
  }
  /** A job run died with its process and its result was never kept: its hold
   *  goes back, a settling one included (its answer reached nobody), so no
   *  later sweep debits it. Answers { releasedMicro }, { chargedMicro, keyId }
   *  when its debit had landed, or null when no key holds it. Throws when the
   *  store cannot say. */
  async function endRun(runKey) {
    if (!/^[0-9a-f]{32}$/.test(String(runKey))) return null;
    let hashes;
    if (usePg) {
      await readyP();
      hashes = (await stateQuery(`SELECT id FROM ${RT()} WHERE collection = $1 AND id LIKE 'k\\_%' ESCAPE '\\' AND ((body->'holds')::text LIKE $2 OR (body->'settledHolds')::text LIKE $2)`, [COLL, `%${runKey}%`])).rows.map((r) => r.id.slice(2));
    } else hashes = allKeys().filter((x) => [...Object.values(x.rec.holds || {}), ...Object.values(x.rec.settledHolds || {})].some((h) => h?.r === runKey)).map((x) => x.hash);
    for (const hash of hashes) {
      const out = await mutate(hash, (rec) => {
        const hold = Object.entries(rec?.holds || {}).find(([, h]) => h?.r === runKey);
        if (hold) return { ...releaseOn(rec, Number(hold[1].m) || 0, hold[0]), result: { releasedMicro: Number(hold[1].m) || 0 } };
        const done = Object.values(rec?.settledHolds || {}).find((h) => h?.r === runKey);
        return { result: done ? { chargedMicro: Number(done.m) || 0, keyId: rec.keyId } : null };
      });
      if (out) return out;
    }
    return null;
  }
  // Kept for direct callers/tests: an immediate debit without a prior hold.
  function charge(hash, priceUsd, slug) {
    return mutate(hash, (a) => chargeOn(a, priceUsd, slug));
  }

  // What a combined balance's own key and page row say: where its money went.
  const combinedIntoOf = (rec) => ({ keyId: rec.combinedInto.keyId, at: rec.combinedInto.at, movedUsd: microToUsd(rec.combinedInto.micro) });
  const balanceOf = (rec) => (rec ? { keyId: rec.keyId, ...(isStarterRec(rec) ? { starter: true, starterUsd: microToUsd(Number(rec.starter.micro) || 0), starterNote: STARTER_NO_CASH_SENTENCE } : {}), ...(buyerUseOf(rec) === "personal" ? { use: "personal" } : {}), balanceUsd: microToUsd(rec.balanceMicro), heldUsd: microToUsd(rec.heldMicro || 0), loadedUsd: microToUsd(rec.loadedMicro), spentUsd: microToUsd(rec.spentMicro), calls: rec.calls, createdAt: rec.createdAt, lastUsedAt: rec.lastUsedAt, disabled: !!rec.disabled, ...(rec.disabled && rec.disabledReason === "revoked" ? { revoked: true } : {}), ...(rec.combinedInto ? { combinedInto: combinedIntoOf(rec) } : {}), ...(rec.limits && (rec.limits.dailyMicro || rec.limits.perCallMicro || blockedOf(rec).length || Number(rec.limits.askAboveMicro) > 0) ? { limits: { dailyUsd: microToUsd(rec.limits.dailyMicro || 0) || null, perCallUsd: microToUsd(rec.limits.perCallMicro || 0) || null, ...(blockedOf(rec).length ? { blockedCategories: blockedOf(rec) } : {}), ...(Number(rec.limits.askAboveMicro) > 0 ? { askAboveUsd: microToUsd(rec.limits.askAboveMicro) } : {}) } } : {}), ...(rec.refundRequest ? { refund: { state: rec.refundRequest.state === "done" ? "refunded" : "pending", amountUsd: (Number(rec.refundRequest.cents) || 0) / 100 } } : {}) } : null);
  function balance(keyString) {
    if (typeof keyString !== "string" || !KEY_RE.test(keyString)) return answer(null);
    const rec = readRec(hashKey(keyString));
    return usePg ? rec.then(balanceOf) : balanceOf(rec);
  }

  // Operator: totals + per-key rows (key id only - never the key or its hash).
  const statusOf = (keys) => {
    const tot = (k, rows = keys) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
    // Starter balances are promotional credit, owed to nobody as money: they
    // are counted apart, never in the outstanding (prepaid) balance.
    const starters = keys.filter(isStarterRec);
    return {
      keys: keys.length, starterKeys: starters.length, starterOutstandingUsd: microToUsd(tot("balanceMicro", starters)), starterSpentUsd: microToUsd(tot("spentMicro", starters)), personalAccounts: new Set(keys.filter((r) => buyerUseOf(r) === "personal").map((r) => recEmailKey(r) || r.emailDigest || r.keyId)).size, loadedUsd: microToUsd(tot("loadedMicro")), spentUsd: microToUsd(tot("spentMicro")), outstandingUsd: microToUsd(tot("balanceMicro") - tot("balanceMicro", starters)), heldUsd: microToUsd(tot("heldMicro")), calls: tot("calls"),
      // Payments a promotion code discounted: the code's Stripe id, what was paid and the credits loaded (the newest 200).
      promoRedemptions: keys.flatMap((r) => (Array.isArray(r.payments) ? r.payments.filter((p) => p && p.creditCents != null).map((p) => ({ keyId: r.keyId, promo: p.promo || null, kind: p.kind || null, paidUsd: (Number(p.cents) || 0) / 100, creditUsd: creditCentsOf(p) / 100, at: Number(p.at) || null })) : [])).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 200),
      rows: keys.sort((a, b) => String(b.lastUsedAt || b.createdAt).localeCompare(String(a.lastUsedAt || a.createdAt))).slice(0, 200).map((r) => ({ keyId: r.keyId, balanceUsd: microToUsd(r.balanceMicro), spentUsd: microToUsd(r.spentMicro), calls: r.calls, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt, disabled: !!r.disabled, disabledReason: r.disabled ? r.disabledReason || null : null })),
    };
  };
  /** Every key record without its history, for the unclaimed-property report
   *  (src/refund-dormancy.js dormantCreditBalances), which reads balances and
   *  activity times only and answers counts and totals. Changes nothing. */
  async function balanceRecords() {
    return (await allKeysLite()).map((x) => x.rec).filter(Boolean);
  }
  // The same records shared for DORMANT_READ_TTL_MS, for the public
  // unclaimedReport word: one walk of every key per window, never one per
  // status read. A failed walk is not kept (the next read tries again).
  const DORMANT_READ_TTL_MS = 10 * 60_000;
  let dormantRead = null;
  function balanceRecordsShared(ttlMs = DORMANT_READ_TTL_MS) {
    const t = now();
    if (dormantRead && t - dormantRead.at < ttlMs) return dormantRead.p;
    const p = Promise.resolve().then(balanceRecords);
    dormantRead = { at: t, p };
    p.catch(() => { if (dormantRead?.p === p) dormantRead = null; });
    return p;
  }
  /**
   * Record a key's unspent balance as reported and paid to the state as
   * unclaimed property. Operator only (POST /__operator/credits/remit), never
   * automatic: needs the report reference and a note, and moves only a
   * balance the report for the last June 30 cutoff lists (no activity for
   * three years by then, nothing in flight, src/refund-dormancy.js
   * creditListedForReport). The balance goes to zero with the reference, the
   * note, the amount and the time recorded on the key (`remitted`) and in its
   * history, so the key can never spend that amount; the owner claims it from
   * the state's program. Answers { status: "remitted", amountUsd } or
   * { status: "invalid" | "not_found" | "not_listed" }.
   */
  async function remitDormant(keyId, { reference, note: noteText } = {}) {
    const ref = typeof reference === "string" ? reference.trim() : "";
    const why = typeof noteText === "string" ? noteText.trim() : "";
    if (!/^[\x20-\x7e]{1,120}$/.test(ref) || !why || why.length > 500) return { status: "invalid" };
    const hits = await keysByKeyId(String(keyId || ""));
    if (!hits.length) return { status: "not_found" };
    const at = now();
    const out = await mutate(hits[0].hash, (rec) => {
      if (!rec || rec.keyId !== keyId) return { result: { status: "not_found" } };
      if ((Number(rec.heldMicro) || 0) > 0 || !creditListedForReport(rec, at)) return { result: { status: "not_listed" } };
      // Only the paid share of the balance is owed to the state (credits
      // loaded free under a promotion code have no cash value); the whole
      // balance leaves the key.
      const balance = Number(rec.balanceMicro) || 0;
      const amount = cashValueMicroOf(rec);
      rec.balanceMicro = 0;
      rec.remitted = [...(Array.isArray(rec.remitted) ? rec.remitted : []), { reference: ref, note: why, micro: amount, ...(amount !== balance ? { creditMicro: balance } : {}), at: new Date(at).toISOString() }];
      note(rec, { k: "remitted", m: balance });
      if (dormantRead) dormantRead = null;
      return { rec, result: { status: "remitted", keyId, amountUsd: microToUsd(amount) } };
    });
    // Once the remit has landed, the shared read and the public word are
    // computed afresh (a read begun before it landed is not kept).
    if (out?.status === "remitted") { dormantRead = null; forgetUnclaimedReportWord(); }
    return out;
  }
  /** Put one owed debt (src/credits-repay.js) back on the key it was charged
   *  to, once: `repaid` names every debt this record was given back, in the
   *  same write as the money, and moves with it to a new key. The charge stays
   *  in the history and the sale on the books, as after any refund; the key's
   *  activity times are the owner's own and do not move. */
  async function repayDebt(keyId, { debt, usd, slug = null, write = false }) {
    const charged = String(keyId || "");
    const micro = usdToMicro(usd), live = await liveKeyById(charged), hash = live?.hash || null;
    keyId = live?.keyId || charged; // a balance combined since is repaid where its money went
    if (!debt || !(micro > 0)) return { refused: "that debt has no amount to repay" };
    const unknown = { result: { refused: "no key with that debt's key id" } };
    return hash ? mutate(hash, (rec) => {
      if (!rec || rec.keyId !== keyId) return unknown;
      const out = (balanceMicro, more) => ({ keyId, amountUsd: micro / 1e6, balanceUsd: balanceMicro / 1e6, ...more });
      if (Object.hasOwn(rec.repaid || {}, debt)) return { result: out(rec.balanceMicro, { alreadyOnBalance: true }) };
      // A key its holder revoked still holds a refundable balance.
      const why = closingRequest(rec) && rec.refundRequest.state !== "returned" ? "refunded" : disputeHolds(rec) ? "disputed" : rec.disabled && rec.disabledReason !== "revoked" ? rec.disabledReason || "operator" : null;
      if (why) return { result: { refused: `that key cannot be repaid (${why})` } };
      const balanceMicro = rec.balanceMicro + micro;
      if (creditListedForReport({ ...rec, balanceMicro }, now())) return { result: { refused: "that key's balance is listed for the unclaimed-property report" } };
      if (!write) return { result: out(balanceMicro) };
      rec.balanceMicro = balanceMicro; rec.spentMicro = Math.max(0, (rec.spentMicro || 0) - micro);
      rec.repaid = { ...rec.repaid, [debt]: micro };
      giveBackUsed(rec, micro, charged);
      if (Object.hasOwn(rec.byTool || {}, slug)) rec.byTool = { ...rec.byTool, [slug]: { ...rec.byTool[slug], m: Math.max(0, rec.byTool[slug].m - micro) } };
      note(rec, { k: "repaid", slug, m: micro });
      return { rec, result: out(balanceMicro) };
    }) : unknown.result;
  }
  // A sponsored campaign's budget paid from a credits balance
  // (src/sponsored-budget.js): taken off the key once when the campaign is
  // created, and what it did not spend given back once when it ends. The key
  // records each campaign it funded (`campaignFunds`) in the same write as the
  // money, so a retry or another replica never moves it twice.
  // What a lost dispute took back that the balance did not hold is money
  // already out of the balance: spent, or in a campaign budget not yet given
  // back. It is recorded as one share (`campaignDisputeShort`: { m, c }) across
  // the campaigns this key funded that were outstanding when the dispute was
  // lost, and a campaign's close settles its unspent budget against it, at most
  // the share and once per micro-dollar (`s` on the campaign's entry, the
  // settled total; `sv`, each total it grew to). A campaign funded after the
  // loss is never in the share, so a loss settles only money it took back.
  const outstandingCampaigns = (r) => Object.entries(r.campaignFunds || {})
    .filter(([id, f]) => f && f.r == null && !Object.keys(r.repaid || {}).some((d) => d === budgetEvidence(id) || d.startsWith(`${budgetEvidence(id)}#`)))
    .map(([id]) => id);
  function noteCampaignDisputeShare(r, shortMicro) {
    const short = Math.round(Number(shortMicro) || 0);
    const live = liveDisputeShares(r);
    const out = outstandingCampaigns(r);
    r.campaignDisputeShort = short > 0 && out.length ? [...live, { m: short, c: out }] : live;
    if (!r.campaignDisputeShort.length) delete r.campaignDisputeShort;
  }
  // Shares with money left and a member still outstanding.
  function liveDisputeShares(r) {
    const out = new Set(outstandingCampaigns(r));
    return (Array.isArray(r.campaignDisputeShort) ? r.campaignDisputeShort : [])
      .filter((g) => g && Number(g.m) > 0 && Array.isArray(g.c) && g.c.some((id) => out.has(id)))
      .map((g) => ({ m: Math.round(Number(g.m)), c: [...g.c] }));
  }
  // Settle a campaign's unspent budget (`upTo`, micro) against the shares it is
  // in; the record changes only when the settled total grows. Answers the
  // settled total and whether the record changed.
  function settleCampaignShare(r, campaign, upTo) {
    const f = r.campaignFunds[campaign];
    const had = Math.max(0, Math.round(Number(f.s) || 0));
    let need = Math.max(0, Math.min(Math.round(upTo), Number(f.m) || 0) - had);
    if (!(need > 0)) return { settled: had, changed: false };
    const shares = liveDisputeShares(r);
    let took = 0;
    for (const g of shares) {
      if (!(need > 0)) break;
      if (!g.c.includes(campaign)) continue;
      const t = Math.min(need, g.m);
      g.m -= t; need -= t; took += t;
    }
    if (!(took > 0)) return { settled: had, changed: false };
    const settled = had + took;
    r.campaignFunds = { ...r.campaignFunds, [campaign]: { ...f, s: settled, sv: [...(Array.isArray(f.sv) ? f.sv : []), settled].slice(-20) } };
    r.campaignDisputeShort = shares.filter((g) => g.m > 0);
    if (!r.campaignDisputeShort.length) delete r.campaignDisputeShort;
    return { settled, changed: true };
  }
  // A dispute on this key is still being decided (open, or closed with an
  // outcome a person has not resolved, or the key frozen for a dispute by an
  // older build that named no payment): a campaign's close waits for it.
  const disputePending = (rec) => disputeHolds(rec)
    || (rec.disabled === true && rec.disabledReason === "disputed" && !Object.keys(disputesOf(rec)).length);
  const campaignRefusal = (rec) => (closingRequest(rec) && rec.refundRequest.state !== "returned" ? "refunded" : disputeHolds(rec) ? "disputed" : rec.disabled ? rec.disabledReason || "operator" : null);
  async function fundCampaign(keyId, { campaign, usd }) {
    const micro = usdToMicro(usd), hash = await keyHashById(String(keyId || ""));
    if (typeof campaign !== "string" || !campaign || !(micro > 0)) return { refused: "a campaign and an amount are required" };
    if (!hash) return { refused: "no credits key with that key id" };
    return mutate(hash, (rec) => {
      if (!rec || rec.keyId !== keyId) return { result: { refused: "no credits key with that key id" } };
      if (Object.hasOwn(rec.campaignFunds || {}, campaign)) return { result: { keyId, amountUsd: (Number(rec.campaignFunds[campaign].m) || 0) / 1e6, balanceUsd: rec.balanceMicro / 1e6, alreadyFunded: true } };
      const why = isStarterRec(rec) ? "starter" : campaignRefusal(rec);
      if (why) return { result: { refused: `that key cannot pay a campaign (${why})` } };
      if ((Number(rec.balanceMicro) || 0) < micro) return { result: { refused: `that key's balance is under the budget (${microToUsd(rec.balanceMicro)} USD)` } };
      rec.balanceMicro -= micro;
      rec.campaignFunds = { ...rec.campaignFunds, [campaign]: { m: micro, at: new Date(now()).toISOString() } };
      rec.lastUsedAt = new Date(now()).toISOString();
      note(rec, { k: "campaign", m: micro });
      return { rec, result: { keyId, amountUsd: micro / 1e6, balanceUsd: rec.balanceMicro / 1e6 } };
    });
  }
  async function returnCampaignFunds(keyId, { campaign, usd }) {
    const micro = usdToMicro(usd), hash = await keyHashById(String(keyId || ""));
    if (typeof campaign !== "string" || !campaign || !(micro >= 0)) return { refused: "a campaign and an amount are required" };
    if (!hash) return { refused: "no credits key with that key id" };
    return mutate(hash, (rec) => {
      if (!rec || rec.keyId !== keyId) return { result: { refused: "no credits key with that key id" } };
      const f = Object.hasOwn(rec.campaignFunds || {}, campaign) ? rec.campaignFunds[campaign] : null;
      if (!f) return { result: { refused: "that key did not fund this campaign" } };
      if (f.r != null) return { result: { keyId, amountUsd: (Number(f.r) || 0) / 1e6, balanceUsd: rec.balanceMicro / 1e6, alreadyReturned: true } };
      if (micro > (Number(f.m) || 0)) return { result: { refused: "more than the campaign took from that key" } };
      // A dispute still being decided is named first (`reason`, a value the
      // budget close reads): the close waits for its outcome, and nothing moves.
      if (disputePending(rec)) return { result: { refused: "that key cannot take the budget back while a dispute on it is being decided", reason: "dispute-pending" } };
      // A lost dispute settles what it took back; the rest goes back.
      const { settled, changed } = settleCampaignShare(rec, campaign, micro);
      const settledUsd = settled / 1e6;
      const rest = Math.max(0, micro - settled);
      const g = rec.campaignFunds[campaign];
      if (!(rest > 0)) {
        rec.campaignFunds = { ...rec.campaignFunds, [campaign]: { ...g, r: 0, rAt: new Date(now()).toISOString() } };
        return { rec, result: { keyId, amountUsd: 0, settledUsd, balanceUsd: rec.balanceMicro / 1e6 } };
      }
      // A key its holder revoked still holds a refundable balance.
      const why = campaignRefusal(rec) === "revoked" ? null : campaignRefusal(rec);
      if (why) return { ...(changed ? { rec } : {}), result: { refused: `that key cannot take the budget back (${why})`, reason: why, settledUsd } };
      rec.balanceMicro += rest;
      rec.campaignFunds = { ...rec.campaignFunds, [campaign]: { ...g, r: rest, rAt: new Date(now()).toISOString() } };
      note(rec, { k: "campaign-return", m: rest });
      return { rec, result: { keyId, amountUsd: rest / 1e6, ...(settled > 0 ? { settledUsd } : {}), balanceUsd: rec.balanceMicro / 1e6 } };
    });
  }
  /** A campaign whose unspent budget (`usd`) was booked owed: what lost
   *  disputes on its key have settled of it since (src/sponsored-budget.js
   *  voidDisputedBudgetOwed). Answers { pending: true } while a dispute on the
   *  key is being decided, { settledUsd, stepsUsd } otherwise (the settled
   *  total and each total it grew to), null when the key did not fund it. */
  async function campaignDisputeShare(keyId, { campaign, usd }) {
    const micro = usdToMicro(usd), hash = await keyHashById(String(keyId || ""));
    if (!hash || typeof campaign !== "string" || !campaign || !(micro >= 0)) return null;
    return mutate(hash, (rec) => {
      if (!rec || rec.keyId !== keyId || !Object.hasOwn(rec.campaignFunds || {}, campaign)) return { result: null };
      if (disputePending(rec)) return { result: { pending: true } };
      const { settled, changed } = settleCampaignShare(rec, campaign, micro);
      const sv = rec.campaignFunds[campaign].sv;
      const result = { settledUsd: settled / 1e6, stepsUsd: (Array.isArray(sv) ? sv : []).map((x) => x / 1e6) };
      return changed ? { rec, result } : { result };
    });
  }
  function status() {
    if (usePg) return allKeysLite().then((xs) => statusOf(xs.map((x) => x.rec)));
    return statusOf(allKeys().map((x) => x.rec));
  }
  // The operator's switch. A disable records "operator" as the reason, which
  // no webhook path overrides or lifts: only this switch clears it.
  const operatorSwitch = (r, disabled) => { r.disabled = !!disabled; r.disabledReason = disabled ? "operator" : null; };
  // A balance combined into another is switched where its money is; its own
  // record stays closed.
  function setDisabled(keyId, disabled) {
    if (usePg) return mutateLive(keyId, false, (r) => ({ rec: (operatorSwitch(r, disabled), r), result: true }));
    const all = allKeys();
    for (let i = 0, r; i < 50 && (r = all.find((x) => x.rec?.keyId === keyId)?.rec)?.combinedInto; i++) keyId = r.combinedInto.keyId;
    for (const { hash, rec: r } of all) { if (r?.keyId === keyId) return mutateFile(hash, (x) => { if (x?.combinedInto) throw balanceMoved(); return x?.keyId === keyId ? { rec: (operatorSwitch(x, disabled), x), result: true } : { result: false }; }); }
    return false;
  }

  // A refunded or disputed pack payment claws its key back. Looked up by
  // PaymentIntent id from the Stripe webhook (charge.refunded /
  // charge.dispute.created). A refund with an amount takes that much (the
  // charge's running total, so a second refund takes only its own part) off
  // the balance, and disables the key only once the payment is fully
  // refunded; a dispute, or a refund with no amount, disables it outright.
  // Disable causes rank: an operator disable is kept over a refund, a refund
  // over a dispute, so the reason on the key is the strongest cause and a
  // dispute closing lifts nothing a stronger cause holds. The dispute itself
  // is recorded beside it, per payment (rec.disputes, below). Returns the
  // key id or null.
  const paidBy = (r, paymentIntent) => r && Array.isArray(r.paymentIntents) && r.paymentIntents.includes(paymentIntent);
  // File store: a combine that stopped with the payment on neither record (its
  // copy waits on the closed one, finishCombine) is ended here, so the event
  // finds it without waiting for a restart. One that cannot be ended throws.
  const paidRecordOf = (paymentIntent) => {
    const look = () => allKeys().find((x) => paidBy(x.rec, paymentIntent)) || null;
    const hit = look();
    if (hit) return hit;
    for (const x of allKeys()) if (x.rec.combineIn) lockedRecord(x.hash, () => null);
    return look();
  };
  // The record a payment is on, changed under its lock by `run(rec, hash)`
  // ({ rec?, result }); null when no key holds the payment. A payment moves
  // with its balance (a new key, a combine): when it moved between the lookup
  // and the lock it is looked up again, and one that cannot be pinned throws,
  // so the event that asked is delivered again and never dropped.
  // (retryEvent: the webhook leaves such an event unacknowledged,
  // src/stripe-subscriptions.js.)
  const PAYING_TRIES = 5;
  let payingMisses = 0; // test seam: the next lookups find the payment moved
  function onPaying(paymentIntent, run) {
    let missed = false;
    const locked = (hash) => (r) => { missed = payingMisses > 0 ? Boolean(payingMisses--) : !paidBy(r, paymentIntent); return missed ? { result: null } : run(r, hash); };
    if (usePg) return (async () => {
      for (let i = 0; i < PAYING_TRIES; i++) {
        const hit = (await allKeys()).find((x) => paidBy(x.rec, paymentIntent));
        if (!hit) return null;
        const out = await mutatePg(hit.hash, locked(hit.hash));
        if (!missed) return out;
      }
      throw balanceMoved();
    })();
    for (let i = 0; i < PAYING_TRIES; i++) {
      const hit = paidRecordOf(paymentIntent);
      if (!hit) return null;
      const out = mutateFile(hit.hash, locked(hit.hash));
      if (!missed) return out;
    }
    throw balanceMoved();
  }
  // The record of one charged payment's refund total, kept per payment on a
  // key loaded more than once and as the key's total otherwise.
  function noteRefundedTo(rec, pi, targetCents) {
    if (Array.isArray(rec.payments) && rec.payments.some((p) => p.pi === pi)) {
      rec.payments = rec.payments.map((p) => (p.pi === pi ? { ...p, refundedCents: Math.max(Number(p.refundedCents) || 0, Number(targetCents) || 0) } : p));
      rec.refundedMicro = rec.payments.reduce((a, p) => a + (Number(p.refundedCents) || 0) * 10_000, 0);
      return;
    }
    rec.refundedMicro = Math.max(Number(rec.refundedMicro) || 0, Number(targetCents) * 10_000);
  }
  function unnoteRefunded(rec, pi, cents) {
    if (Array.isArray(rec.payments) && rec.payments.some((p) => p.pi === pi)) {
      rec.payments = rec.payments.map((p) => (p.pi === pi ? { ...p, refundedCents: Math.max(0, (Number(p.refundedCents) || 0) - (Number(cents) || 0)) } : p));
      rec.refundedMicro = rec.payments.reduce((a, p) => a + (Number(p.refundedCents) || 0) * 10_000, 0);
      return;
    }
    rec.refundedMicro = Math.max(0, (Number(rec.refundedMicro) || 0) - (Number(cents) || 0) * 10_000);
  }
  // What Stripe says of one refund of a requested refund, applied to the
  // record as it stands under the key's lock (the request's retries and the
  // refund webhooks both land here):
  //   - succeeded: the part for that payment is done, once, whichever of its
  //     refunds succeeded; a later success for the same part changes nothing.
  //   - failed or canceled: the part fails (owed; asking again sends anew)
  //     only when that refund is the one the part is waiting on, or it waits
  //     on none. A failure of an older refund, arriving after a newer one was
  //     sent, is only remembered: it never replaces the newer refund's id.
  //     A part that succeeded and then fails at Stripe is owed again.
  //   - pending: the part waits on that refund, unless it already waits on
  //     another or that refund failed before.
  // Answers true (the request changed), "noted" (only the failure list) or null.
  // `handIds`: the refunds made by hand that settled the part, so that one of
  // them failing later makes it owed again.
  function applyRefundOn(rec, { keyId, pi, id, st, handIds = null }) {
    if (!rec?.refundRequest || rec.keyId !== keyId) return null;
    const parts = partsOf(rec);
    const part = parts.find((p) => p.pi === pi);
    if (!part) return null;
    const failed = Array.isArray(part.failedIds) ? part.failedIds : [];
    const at = new Date(now()).toISOString();
    if (st === "succeeded") {
      if (part.state === "done") {
        if (id && part.refundId && id !== part.refundId) log(`[credits] key ${keyId}: a second refund (${id}) succeeded for a request already refunded by ${part.refundId}; check it in Stripe`);
        return null;
      }
      Object.assign(part, { state: "done", refundId: id || part.refundId || null, doneAt: at, ...(handIds?.length ? { handIds } : {}) });
      noteRefundedTo(rec, pi, part.targetCents);
      log(`[credits] key ${keyId}: unspent balance refunded on request ($${((Number(part.cents) || 0) / 100).toFixed(2)}${id ? `, ${id}` : ""})`);
    } else if (st === "failed" || st === "canceled") {
      if (id && failed.includes(id)) return null;
      const current = part.state === "done" ? part.refundId === id || (part.handIds || []).includes(id) : !part.refundId || part.refundId === id;
      if (!current) {
        if (!id) return null;
        part.failedIds = [...failed, id].slice(-20);
        rec.refundRequest = withPartsState(rec.refundRequest, parts, now);
        return "noted";
      }
      if (part.state === "done") unnoteRefunded(rec, pi, part.cents);
      Object.assign(part, { state: "failed", why: `refund_${st}`, refundId: null, failedIds: [...failed, ...(id ? [id] : [])].slice(-20) });
      delete part.doneAt; delete part.handIds;
      log(`[credits] key ${keyId}: refund on request ${st} at Stripe${id ? ` (${id})` : ""}; owed: asking again sends it anew, or refund it by hand (creditsRefunds on /api/gateway-status)`);
    } else if (st === "pending" || st === "requires_action") {
      if (!id || part.state === "done" || failed.includes(id) || part.refundId) return null;
      Object.assign(part, { state: "pending", refundId: id, sentAt: now() });
    } else return null;
    rec.refundRequest = withPartsState(rec.refundRequest, parts, now);
    return true;
  }
  // The refunds of `live` ({ id, amount, status, created, request }: what
  // stands on the part's payment) less any the part knows to have failed,
  // newest first, with their total.
  function standingOn(part, live) {
    const gone = new Set([...(part.failedIds || []), ...(part.handFailed || [])]);
    const rows = live.filter((x) => !gone.has(x.id)).sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
    return { rows, total: rows.reduce((n, x) => n + (Number(x.amount) || 0), 0) };
  }
  // The newest of `rows` that together come to `cents`.
  const newestTo = (rows, cents) => { let n = 0; return rows.filter((x) => n < cents && ((n += Number(x.amount) || 0), true)); };
  // An unsent part settled by the refunds that stand on its payment: once they
  // reach its target, ours by its own status, or, with none of ours, the ones
  // made by hand. A charge's total alone never says which refund it counts.
  // A part waiting on a refund of ours is left to it while that one stands.
  function settleByRefunds(rec, { keyId, pi, live }) {
    const part = partsOf(rec).find((p) => p.pi === pi);
    if (!part || part.state === "done" || !(Number(part.targetCents) > 0)) return null;
    const { rows, total } = standingOn(part, live);
    if (total < Number(part.targetCents) || (part.refundId && rows.some((x) => x.id === part.refundId))) return null;
    if (part.refundId) applyRefundOn(rec, { keyId, pi, id: part.refundId, st: "failed" }); // gone at Stripe: its own word is still on the way
    const mine = rows.find((x) => x.request === keyId);
    return applyRefundOn(rec, mine ? { keyId, pi, id: mine.id, st: String(mine.status || "") } : { keyId, pi, id: null, st: "succeeded", handIds: newestTo(rows, Number(part.cents) || 0).map((x) => x.id) });
  }
  // A refund made by hand failed: a part it settled is owed again; one still
  // open remembers it, so that an older reading of the payment cannot count it.
  function handRefundFailed(rec, { pi, id, st }) {
    const parts = partsOf(rec), part = parts.find((p) => p.pi === pi);
    if (!part || (part.handFailed || []).includes(id)) return null;
    if (part.state === "done") return (part.handIds || []).includes(id) ? applyRefundOn(rec, { keyId: rec.keyId, pi, id, st }) : null;
    part.handFailed = [...(part.handFailed || []), id].slice(-20);
    rec.refundRequest = withPartsState(rec.refundRequest, parts, now);
    return "noted";
  }
  // A REFUND TOLD OF WHILE ITS CHARGE CANNOT BE READ. What its event says the
  // charge's refunds come to is never applied (Stripe can send an old total
  // again after a refund failed), so until the charge is read the credit that
  // total stands for is kept from spending: rec.unreadRefunds = { [payment]:
  // { cents, at } }, cents null when the event named no total (the whole
  // balance is kept). Nothing leaves the balance; the reading of the charge
  // ends the hold, whatever it shows (releaseUnreadRefund, and the clawback).
  // Credit a wallet paid for is never kept, as no card refund takes it.
  function unreadRefundMicro(rec) {
    const rows = rec?.unreadRefunds && typeof rec.unreadRefunds === "object" ? Object.entries(rec.unreadRefunds) : [];
    if (!rows.length) return 0;
    const above = Math.max(0, (Number(rec.balanceMicro) || 0) - walletFinalMicro(rec));
    let kept = 0;
    for (const [pi, row] of rows) {
      if (row?.cents == null) return above;
      const pay = Array.isArray(rec.payments) ? rec.payments.find((p) => p.pi === pi) : null;
      const before = pay ? Number(pay.refundedCents) || 0 : Math.round((Number(rec.refundedMicro) || 0) / 10_000);
      const money = Math.max(0, (Number(row.cents) || 0) - before);
      kept += pay ? creditMicroForMoney(pay, money) : money * 10_000;
    }
    return Math.min(above, kept);
  }
  const onKeyPaidBy = (paymentIntent, step) => {
    if (!paymentIntent) return answer(null);
    return onPaying(paymentIntent, (r) => { const out = step(r); return out ? { rec: r, result: out } : { result: null }; });
  };
  /** A refund of this payment was told of and its charge could not be read: the credit it names is kept from spending. Answers the key id or null. */
  function holdUnreadRefund(paymentIntent, { amountRefundedCents = null } = {}) {
    const n = Number(amountRefundedCents), cents = amountRefundedCents != null && Number.isSafeInteger(n) && n >= 0 ? n : null;
    return onKeyPaidBy(paymentIntent, (r) => {
      const cur = r.unreadRefunds?.[paymentIntent];
      if (cur && cur.cents === cents) return null;
      r.unreadRefunds = { ...(r.unreadRefunds || {}), [paymentIntent]: { cents, at: cur?.at || isoNow() } };
      log(`[credits] key ${r.keyId}: a refund was told of and its charge cannot be read (${paymentIntent}); the credit it names is kept from spending until it is`);
      return r.keyId;
    });
  }
  const dropUnreadRefund = (r, paymentIntent) => {
    if (!r?.unreadRefunds || !Object.hasOwn(r.unreadRefunds, paymentIntent)) return false;
    const rest = { ...r.unreadRefunds }; delete rest[paymentIntent];
    if (Object.keys(rest).length) r.unreadRefunds = rest; else delete r.unreadRefunds;
    return true;
  };
  /** The charge was read: the hold ends. Answers the key id or null. */
  function releaseUnreadRefund(paymentIntent) {
    return onKeyPaidBy(paymentIntent, (r) => (dropUnreadRefund(r, paymentIntent) ? r.keyId : null));
  }
  // A REFUND MADE BY HAND THAT FAILED, WITH NO REQUEST BEHIND IT. Its credit
  // left the balance when the charge showed it; the money then did not go
  // back. It is owed: rec.handRefundsOwed = [{ pi, id, cents, at }], listed
  // with the requests owed (refundRequestsOwed, handRefundsOwed) for a person
  // to refund again by hand. Nothing is sent from here and the balance is not
  // touched. `totalCents` is the charge's refunded total as just read: only
  // what the key's record holds above it was taken for money that stayed, so a
  // failure told before the refund itself owes nothing. The payment's recorded
  // total is left as it is, so the refund made again takes no credit twice,
  // and a reading that shows it made again closes the row (settleHandOwed).
  const recordedRefundCents = (r, pi) => { const pay = Array.isArray(r.payments) ? r.payments.find((p) => p.pi === pi) : null; return pay ? Number(pay.refundedCents) || 0 : Math.round((Number(r.refundedMicro) || 0) / 10_000); };
  const handOwedOf = (r) => (Array.isArray(r?.handRefundsOwed) ? r.handRefundsOwed : []);
  function settleHandOwed(r, pi, totalCents) {
    const mine = handOwedOf(r).filter((x) => x.pi === pi);
    if (!mine.length) return false;
    let room = Math.max(0, recordedRefundCents(r, pi) - Math.round(Number(totalCents) || 0));
    const keep = new Set();
    for (const x of [...mine].reverse()) { if ((Number(x.cents) || 0) <= room) { keep.add(x.id); room -= Number(x.cents) || 0; } }
    if (keep.size === mine.length) return false;
    const rest = handOwedOf(r).filter((x) => x.pi !== pi || keep.has(x.id));
    if (rest.length) r.handRefundsOwed = rest; else delete r.handRefundsOwed;
    log(`[credits] key ${r.keyId}: a refund by hand that had failed stands again on its charge (${pi}); owed no longer`);
    return true;
  }
  function handRefundFell(paymentIntent, { id = null, amountCents = null, totalCents = null } = {}) {
    const amount = Number(amountCents), total = Number(totalCents);
    if (typeof id !== "string" || !id || !Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(total) || total < 0) return answer(null);
    return onKeyPaidBy(paymentIntent, (r) => {
      const all = handOwedOf(r);
      if (all.some((x) => x.id === id)) return null;
      // One a request's part counts or remembers is the request's own (applyRefundOn, handRefundFailed).
      if (partsOf(r).some((p) => p.pi === paymentIntent && (p.refundId === id || [...(p.failedIds || []), ...(p.handFailed || []), ...(p.handIds || [])].includes(id)))) return null;
      const open = all.filter((x) => x.pi === paymentIntent).reduce((n, x) => n + (Number(x.cents) || 0), 0);
      const cents = Math.min(amount, recordedRefundCents(r, paymentIntent) - total - open);
      if (!(cents > 0)) return null;
      r.handRefundsOwed = [...all, { pi: paymentIntent, id: id.slice(0, 80), cents, at: isoNow() }].slice(-50);
      log(`[credits] key ${r.keyId}: a refund made by hand failed at Stripe (${id}) after its credit left the balance; $${(cents / 100).toFixed(2)} is owed: refund it again by hand (creditsRefunds on /api/gateway-status)`);
      return r.keyId;
    });
  }
  /** For the operator: each refund made by hand that failed and is owed again. */
  async function handRefundsOwed() {
    return (await allKeysLite()).flatMap(({ rec }) => handOwedOf(rec).map((x) => ({ keyId: rec.keyId, payment: x.pi, refund: x.id, usd: (Number(x.cents) || 0) / 100, since: x.at })));
  }
  // "refund-requested": the holder asked for the unspent balance back (requestRefund).
  // "refunded-winddown": the wind-down run refunded the unspent balance
  // (windDownRefund, src/credits-winddown.js).
  // "wallet-listed": a wallet that paid into the key was found on the
  // sanctions list (freezeForListedWallet). It ranks with an operator's own
  // disable, so no other cause replaces it, and nothing here lifts it.
  // "combined": the money moved to another balance; nothing replaces or lifts it.
  const CAUSE_RANK = { [COMBINED]: 4, operator: 3, "wallet-listed": 3, "fraud-warning": 2, revoked: 2, refunded: 2, "refund-requested": 2, "refunded-winddown": 2, disputed: 1 };
  // Of a charge's refunded total moving from `before` to `after` cents: the
  // cents a refund request on the key already took off the balance for that
  // payment. A request handed back to the balance took nothing.
  function requestedOutCents(rec, paymentIntent, before, after) {
    const rr = rec?.refundRequest;
    if (!rr || rr.state === "returned" || !(after > before)) return 0;
    let out = 0;
    for (const p of partsOf(rec)) {
      if (p.pi !== paymentIntent || p.state === "returned") continue;
      const hi = Number(p.targetCents) || 0, lo = hi - (Number(p.cents) || 0);
      out += Math.max(0, Math.min(after, hi) - Math.max(before, lo));
    }
    return Math.min(out, after - before);
  }
  function disableByPaymentIntent(paymentIntent, reason = "refunded", { amountRefundedCents = null, fullyRefunded = null, disputeId = null, refunds = null } = {}) {
    if (!paymentIntent) return answer(null);
    const cents = amountRefundedCents == null ? null : Number(amountRefundedCents);
    const clawback = (r) => {
      if (reason === "disputed") {
        const ds = disputeMap(r);
        const d = ds[paymentIntent];
        const id = disputeId ? String(disputeId).slice(0, 64) : null;
        // The close came first (or this create is delivered again after its
        // close): the outcome is already applied, so nothing is frozen.
        if (d && d.closedAt && ((d.early && !d.at) || (id && d.id === id))) {
          ds[paymentIntent] = { ...d, at: d.at || isoNow() };
          log(`[credits] key ${r.keyId}: dispute created after its close (${paymentIntent}); nothing frozen`);
          return r.keyId;
        }
        ds[paymentIntent] = { id, at: isoNow() };
      }
      if (reason === "refunded" && cents !== null && Number.isFinite(cents) && cents >= 0) {
        dropUnreadRefund(r, paymentIntent); // the charge was read: this is what it shows
        settleHandOwed(r, paymentIntent, cents);
        // `cents` is this charge's running total. A key loaded by more than
        // one payment (a top-up) keeps each payment's own total; a key with
        // one payment keeps it as the key's total, as before.
        const pays = Array.isArray(r.payments) && r.payments.length ? r.payments.map((p) => ({ ...p })) : null;
        const pay = pays ? pays.find((p) => p.pi === paymentIntent) : null;
        const before = pay ? Number(pay.refundedCents) || 0 : Math.round((r.refundedMicro || 0) / 10_000);
        const delta = (Math.round(cents) - before) * 10_000;
        if (delta > 0) {
          // The credits the refunded money stood for (more than the money on a
          // payment bought at a discount) leave the balance.
          // The share of this refund a refund request already took off the
          // balance when it was made (its part on this payment covers the
          // charge's total from targetCents - cents up to targetCents) is not
          // taken a second time: on a key that also holds wallet-bought
          // credit the balance left after the request is that credit, which
          // is final and no card refund reduces.
          const outCents = requestedOutCents(r, paymentIntent, before, Math.round(cents));
          const moneyCents = Math.max(0, Math.round(cents) - before - outCents);
          const creditDelta = pay ? creditMicroForMoney(pay, moneyCents) : moneyCents * 10_000;
          // Nor is the share of the balance a wallet paid for (walletFinalMicro),
          // whatever the card's money was spent on: a card refund takes credit
          // only above it. A key no wallet paid into has no such share.
          const stay = walletFinalMicro(r);
          const off = Math.min(Math.max(0, r.balanceMicro - stay), creditDelta);
          r.balanceMicro = stay > 0 ? r.balanceMicro - off : Math.max(0, r.balanceMicro - creditDelta);
          r.refundedMicro = (r.refundedMicro || 0) + delta;
          if (pay) { pay.refundedCents = Math.round(cents); r.payments = pays; }
          if (off > 0) note(r, { k: "refund", m: off });
        }
        // A requested refund made by hand in Stripe is done once the charge shows it.
        // One we sent (its Stripe refund id is recorded) is settled by that
        // refund's own events instead: a charge counts a pending refund too.
        // `refunds`: the refunds behind that total, when the caller read them:
        // they decide (settleByRefunds).
        if (r.refundRequest && r.refundRequest.state !== "done" && Array.isArray(refunds)) settleByRefunds(r, { keyId: r.keyId, pi: paymentIntent, live: refunds });
        else if (r.refundRequest && r.refundRequest.state !== "done") {
          const part = partsOf(r).find((p) => p.pi === paymentIntent);
          if (part && part.state !== "done" && !part.refundId && Number(part.targetCents) > 0 && Math.round(cents) >= Number(part.targetCents)) applyRefundOn(r, { keyId: r.keyId, pi: paymentIntent, id: null, st: "succeeded" });
        }
        const whole = pays && (pays.length > 1 || pays.some((p) => p.creditCents != null)) ? pays.every((p) => (Number(p.refundedCents) || 0) + (Number(p.lostCents) || 0) >= (Number(p.cents) || 0)) : fullyRefunded === true || Math.round(cents) * 10_000 >= (r.loadedMicro || 0);
        if (!whole) { log(`[credits] key ${r.keyId}: $${(cents / 100).toFixed(2)} refunded (${paymentIntent}), balance reduced`); return r.keyId; }
      }
      // A key disabled with no recorded cause was switched off by the operator
      // (the one path that recorded none): it ranks as such.
      if (r.disabled === true && !CAUSE_RANK[r.disabledReason]) r.disabledReason = "operator";
      const held = r.disabled === true ? CAUSE_RANK[r.disabledReason] : 0;
      r.disabled = true;
      if ((CAUSE_RANK[reason] || 0) >= held) r.disabledReason = reason;
      log(`[credits] key ${r.keyId} disabled (${reason}, ${paymentIntent}${r.disabledReason !== reason ? `; kept ${r.disabledReason}` : ""})`);
      return r.keyId;
    };
    return onPaying(paymentIntent, (r) => ({ rec: r, result: clawback(r) }));
  }

  // DISPUTES, kept per payment (a charge carries at most one dispute):
  // rec.disputes = { [paymentIntent]: { id, at, closedAt, outcome, early, review } }.
  // A dispute is open from its create until its close. A key is frozen while
  // any dispute on it is open and thaws only when none is; each close settles
  // its own payment only. A close that arrives before its create is applied
  // when it arrives (early) and the create, when it comes, freezes nothing. A
  // close whose status is neither won nor lost keeps the key frozen (an early
  // one freezes it) and is listed for a person (review) until resolved;
  // refunds wait on it meanwhile.
  // An older record's single slot (disputedPaymentIntent, disputeAt,
  // disputeClosedAt, disputeOutcome) is read as one entry and moved into the
  // map on the record's next dispute write.
  const isoNow = () => new Date(now()).toISOString();
  function disputesOf(r) {
    const m = r && r.disputes && typeof r.disputes === "object" ? { ...r.disputes } : {};
    if (r?.disputedPaymentIntent && !m[r.disputedPaymentIntent]) {
      const at = r.disputeAt || null, closed = r.disputeClosedAt || null;
      m[r.disputedPaymentIntent] = { id: null, at, closedAt: closed && String(closed) >= String(at || "") ? closed : null, outcome: r.disputeOutcome || null };
    }
    return m;
  }
  function disputeMap(r) {
    r.disputes = disputesOf(r);
    delete r.disputedPaymentIntent; delete r.disputeAt; delete r.disputeClosedAt; delete r.disputeOutcome;
    return r.disputes;
  }
  const isOpen = (d) => Boolean(d && d.at && !d.closedAt);
  // The dispute on this payment is open, or the key was frozen for a dispute
  // by an older build that named no payment (any payment's close settles it).
  const openOn = (r, pi) => {
    const m = disputesOf(r);
    return isOpen(m[pi]) || (!m[pi] && !Object.keys(m).length && r.disabled === true && r.disabledReason === "disputed");
  };
  const disputeOpen = (rec) => Object.values(disputesOf(rec)).some(isOpen);
  const disputeInReview = (rec) => Object.values(disputesOf(rec)).some((d) => d && d.review === true);
  // What stands in the way of a refund: an open dispute, or one closed with
  // an outcome a person has not yet resolved.
  const disputeHolds = (rec) => disputeOpen(rec) || disputeInReview(rec);
  const WON_STATUSES = new Set(["won", "warning_closed"]);
  // A dispute closed as "prevented" never became a chargeback. It lifts the hold with no person only when the card
  // network stopped the case itself (src/card-case.js, the rule a sponsored listing's payment follows); any other
  // kind may have been settled by paying the buyer, so it is listed for a person and takes or lifts nothing.
  const outcomeKind = (won, status, caseType = null) => (status === "lost" ? "lost"
    : status === "prevented" ? (cardCasePath(caseType) === "automatic" ? "won" : "review")
      : won === true || WON_STATUSES.has(status) ? "won" : "review");
  // A payment's share as the list of payments, synthesized for a key loaded once.
  const paymentsOf = (r) => (Array.isArray(r.payments) && r.payments.length ? r.payments.map((p) => ({ ...p })) : (() => {
    const first = Array.isArray(r.paymentIntents) ? r.paymentIntents[0] || null : null;
    return [{ pi: first, cents: Math.round((Number(r.loadedMicro) || 0) / 10_000), refundedCents: Math.round((Number(r.refundedMicro) || 0) / 10_000), at: Date.parse(r.createdAt) || 0, kind: "purchase", session: Array.isArray(r.sessions) ? r.sessions[0] || null : null }];
  })());
  const shareLeft = (p) => (Number(p.cents) || 0) - (Number(p.refundedCents) || 0) - (Number(p.lostCents) || 0);
  // The card network returned (part of) one payment: that amount, never more
  // than the payment has left, leaves the balance once.
  function takeLost(r, paymentIntent, amountCents) {
    const pays = paymentsOf(r);
    const pay = pays.find((p) => p.pi === paymentIntent);
    if (!pay) return;
    // The share of the balance a wallet paid for, as the record stood: a lost
    // card dispute takes credit only above it (walletFinalMicro).
    const stay = walletFinalMicro(r);
    const left = Math.max(0, shareLeft(pay));
    const asked = Number(amountCents);
    const lost = Number.isFinite(asked) && asked > 0 ? Math.min(left, Math.round(asked)) : left;
    pay.lostCents = (Number(pay.lostCents) || 0) + lost;
    r.payments = pays;
    const lostCredit = creditMicroForMoney(pay, lost);
    const off = Math.min(Math.max(0, (Number(r.balanceMicro) || 0) - stay), lostCredit);
    r.balanceMicro = stay > 0 ? (Number(r.balanceMicro) || 0) - off : Math.max(0, (Number(r.balanceMicro) || 0) - lostCredit);
    if (off > 0) note(r, { k: "dispute-lost", m: off });
    noteCampaignDisputeShare(r, lostCredit - off);
  }
  // After one dispute closes: while another is open, or one closed with an
  // outcome a person has not yet resolved (review), nothing thaws. Otherwise a
  // fraud review the disputes held is owed again (or settled when nothing is
  // left), and a key the disputes alone froze is enabled again while any
  // payment on it is left, or kept frozen under a fraud warning it carries.
  // Answers true when the key's state changed.
  function afterDisputeClose(r) {
    if (disputeOpen(r) || disputeInReview(r)) return false;
    const has = (Number(r.balanceMicro) || 0) + (Number(r.heldMicro) || 0) > 0;
    if (r.fraudReview?.state === "disputed") r.fraudReview = { ...r.fraudReview, state: "owed" };
    if (r.fraudReview?.state === "owed" && !has) r.fraudReview = { ...r.fraudReview, state: "nothing", decidedAt: now() };
    if (!(r.disabled === true && r.disabledReason === "disputed")) return false;
    if (Array.isArray(r.fraudWarnings) && r.fraudWarnings.length) { r.disabledReason = "fraud-warning"; return true; }
    if (!paymentsOf(r).some((p) => shareLeft(p) > 0)) return false;
    r.disabled = false; r.disabledReason = null;
    return true;
  }
  // Closes the open dispute on one payment with its outcome. Answers the key
  // id when the key thawed (or moved to a fraud warning's freeze), else null.
  function closeOpenDispute(r, paymentIntent, kind, { status = null, amountCents = null } = {}) {
    const ds = disputeMap(r);
    if (kind === "lost") takeLost(r, paymentIntent, amountCents);
    ds[paymentIntent] = { id: null, at: isoNow(), ...ds[paymentIntent], closedAt: isoNow(), outcome: kind === "review" ? String(status || "unknown").slice(0, 40) : kind === "lost" ? "lost" : "won", ...(kind === "review" ? { review: true } : {}) };
    const changed = afterDisputeClose(r);
    log(`[credits] key ${r.keyId}: dispute ${kind === "review" ? "closed with an outcome to review" : kind} (${paymentIntent}); ${r.disabled ? `kept ${r.disabledReason}` : "the key is usable"}`);
    return changed ? r.keyId : null;
  }
  // The key a payment loaded, its record changed under its lock by `decide`
  // ({ rec?, result }).
  function onPayingKey(paymentIntent, decide) {
    return onPaying(paymentIntent, decide);
  }

  // A dispute closed in our favor (won, or an inquiry closed without a
  // chargeback): its record closes, and a key it alone froze is enabled again
  // once no other dispute on the key is open. A stronger cause (an operator
  // disable, a refund, a fraud warning) keeps the key as it is. Returns the key
  // id when the key thawed, or null.
  function enableByPaymentIntent(paymentIntent, reason = "disputed") {
    if (!paymentIntent || reason !== "disputed") return answer(null);
    return onPayingKey(paymentIntent, (r) => (openOn(r, paymentIntent) ? { rec: r, result: closeOpenDispute(r, paymentIntent, "won") } : { result: null }));
  }

  // A dispute LOST: the card network returned the disputed amount to the
  // cardholder. That amount, never more than the payment has left, leaves the
  // balance once (the payment records it as `lostCents`, and a refund never
  // draws on it again). What the key's other payments funded stays the
  // buyer's: once no dispute on the key is open, a key the disputes alone froze
  // is enabled again while any payment on it is left; one whose every payment
  // is gone stays disabled. A stronger cause keeps the key as it is, and a
  // fraud review the disputes held is owed again for what is left. Returns the
  // key id, or null.
  function disputeLostByPaymentIntent(paymentIntent, { amountCents = null } = {}) {
    if (!paymentIntent) return answer(null);
    return onPayingKey(paymentIntent, (r) => {
      if (!openOn(r, paymentIntent)) return { result: null };
      closeOpenDispute(r, paymentIntent, "lost", { amountCents });
      return { rec: r, result: r.keyId };
    });
  }
  /** The charge.dispute.closed hook. Won (or an inquiry closed, or a dispute
   *  prevented that the card network stopped itself, `caseType` "block") lifts
   *  what the dispute alone held; lost takes the disputed
   *  payment off the balance; any other status (a prevented dispute of any
   *  other kind among them) keeps the key frozen and lists
   *  the dispute for a person (disputesToReview) until resolveDispute. A close that arrives before its
   *  create is applied now and recorded, so the create freezes nothing. */
  function disputeClosed(paymentIntent, { won = false, status = null, amountCents = null, disputeId = null, caseType = null } = {}) {
    if (!paymentIntent) return answer(null);
    const kind = outcomeKind(won, status, caseType);
    return onPayingKey(paymentIntent, (r) => {
      const d = disputesOf(r)[paymentIntent];
      if (openOn(r, paymentIntent)) {
        const changed = closeOpenDispute(r, paymentIntent, kind, { status, amountCents });
        return { rec: r, result: kind === "lost" ? r.keyId : changed };
      }
      if (d && d.review === true && kind !== "review") {
        // A later close with a known outcome resolves one waiting on a person.
        return { rec: r, result: resolveOn(r, paymentIntent, kind, amountCents) };
      }
      if (d) return { result: null }; // delivered again
      // The close came first: apply it and remember it for the create. An
      // outcome a person has to review freezes the key now, until resolved.
      const ds = disputeMap(r);
      if (kind === "lost") takeLost(r, paymentIntent, amountCents);
      ds[paymentIntent] = { id: disputeId ? String(disputeId).slice(0, 64) : null, at: null, closedAt: isoNow(), outcome: kind === "review" ? String(status || "unknown").slice(0, 40) : kind, early: true, ...(kind === "review" ? { review: true } : {}) };
      const froze = kind === "review" ? freezeForDispute(r) : false;
      log(`[credits] key ${r.keyId}: dispute ${kind === "review" ? "closed with an outcome to review" : kind} before its create (${paymentIntent}); ${froze ? "the key is frozen until a person resolves it" : "its create freezes nothing"}`);
      return { rec: r, result: kind === "lost" || froze ? r.keyId : null };
    });
  }
  /** The charge.dispute.funds_withdrawn hook: a backstop for a create that
   *  never arrived. Stripe withdraws a disputed amount when a chargeback opens;
   *  when no dispute on this payment is recorded yet (neither its create nor
   *  its close), the key is frozen for it exactly as the create would freeze
   *  it, and the create, when it comes, finds it open. A payment already
   *  carrying a dispute record (open, closed or waiting on a person) is left
   *  as it is, so a late delivery never freezes a key whose dispute was
   *  decided. Answers the key id when it froze one, else null. */
  function disputeFundsWithdrawn(paymentIntent, { disputeId = null } = {}) {
    if (!paymentIntent) return answer(null);
    return onPayingKey(paymentIntent, (r) => {
      if (disputesOf(r)[paymentIntent]) return { result: null };
      const ds = disputeMap(r);
      ds[paymentIntent] = { id: disputeId ? String(disputeId).slice(0, 64) : null, at: isoNow() };
      freezeForDispute(r);
      log(`[credits] key ${r.keyId}: dispute funds withdrawn before its create arrived (${paymentIntent}); frozen as for the create`);
      return { rec: r, result: r.keyId };
    });
  }
  // Freeze a key for a dispute, unless a stronger cause already holds it.
  // Answers true when the key's state changed.
  function freezeForDispute(r) {
    if (r.disabled === true && !CAUSE_RANK[r.disabledReason]) r.disabledReason = "operator";
    const held = r.disabled === true ? CAUSE_RANK[r.disabledReason] : 0;
    const was = `${r.disabled === true}|${r.disabledReason}`;
    r.disabled = true;
    if ((CAUSE_RANK.disputed || 0) >= held) r.disabledReason = "disputed";
    return `${r.disabled === true}|${r.disabledReason}` !== was;
  }
  // A dispute waiting on a person, resolved: lost takes its payment, won takes
  // nothing. Either way it leaves the review list, and the key thaws once no
  // other dispute on it is open or waiting.
  function resolveOn(r, paymentIntent, kind, amountCents = null) {
    const ds = disputeMap(r);
    const d = ds[paymentIntent];
    if (!d || d.review !== true) return null;
    if (kind === "lost") takeLost(r, paymentIntent, amountCents);
    ds[paymentIntent] = { ...d, review: false, resolved: kind, resolvedAt: isoNow() };
    afterDisputeClose(r);
    log(`[credits] key ${r.keyId}: dispute on ${paymentIntent} resolved as ${kind}`);
    return r.keyId;
  }
  /** Operator: resolve a dispute listed for review as "won" or "lost". */
  async function resolveDispute(keyId, paymentIntent, outcome) {
    if (outcome !== "won" && outcome !== "lost") return null;
    const hit = (await keysByKeyId(String(keyId || ""))).find((x) => disputesOf(x.rec)[paymentIntent]?.review === true);
    if (!hit) return null;
    return mutate(hit.hash, (r) => (r && r.keyId === keyId && disputesOf(r)[paymentIntent]?.review === true ? { rec: r, result: resolveOn(r, paymentIntent, outcome) } : { result: null }));
  }
  /** Disputes closed with an outcome a person has to resolve, by key. */
  async function disputesToReview() {
    const out = [];
    for (const { rec } of await allKeysLite()) {
      for (const [pi, d] of Object.entries(disputesOf(rec))) if (d && d.review === true) out.push({ keyId: rec.keyId, paymentIntent: pi, outcome: d.outcome || null, closedAt: d.closedAt || null });
    }
    return out;
  }

  // REFUND ON REQUEST. The holder of a key asks for its unspent balance back
  // (POST /api/credits/refund, presenting the key). Under the key's lock the
  // balance leaves the key and the key is disabled, so nothing spends it while
  // the card refund is made; a key with a call in flight (a hold) answers
  // "in_flight" and moves nothing. The refund is the whole unspent balance,
  // rounded up to the cent and never more than the charge has left, with no
  // fee, to the payment method that bought the key. Each request sends under one Stripe
  // idempotency key, and a later send first reads the charge: a refund that
  // already landed (a lost reply, or one made by hand) is recorded, never sent
  // again. A send that fails leaves the request "failed" (owed: creditsRefunds
  // on /api/gateway-status); asking again retries it. The request is done only
  // when Stripe says the refund succeeded: a pending one waits for its webhook
  // (settleRefund), and a failed or canceled one is owed and sent again on the
  // next request under a new idempotency key. A key the operator switched off
  // keeps its unspent balance refundable; a key whose payment is under an open
  // dispute answers "disputed" (the dispute settles what goes back).
  // A part paid in stablecoins is never sent on the holder's request: Stripe
  // returns it as stablecoins to the wallet that paid, so it waits for the
  // operator's approval (approveRefundRequest) and is owed until then.
  // A request is sent as one card refund per payment it draws on (a key
  // topped up holds more than one payment). Part 0 keeps the idempotency key
  // a one-payment request always had.
  const refundIdemKey = (keyId, rr, part, i = 0) => {
    const failed = Array.isArray(part?.failedIds) ? part.failedIds.length : 0;
    // A part clamped after a lost dispute is a different amount: its own key,
    // so Stripe never refuses it as a reuse of the earlier amount's key.
    const clamped = part?.clampedFrom != null ? `-c${Number(part.cents) || 0}` : "";
    return `credits-refund-${keyId}-${rr.at}${i ? `-p${i}` : ""}${failed ? `-${failed}` : ""}${clamped}`;
  };
  // The whole unspent balance, rounded up to the cent, split over the payments
  // that loaded the key, newest first, never more than a payment has left.
  function refundPlan(rec, { windDown = false } = {}) {
    // A starter balance has no cash value: nothing of it is ever refunded.
    if (isStarterRec(rec)) return { cents: 0, parts: [] };
    const balanceCents = Math.ceil(rec.balanceMicro / 10_000);
    if (!(Array.isArray(rec.payments) && rec.payments.length)) {
      const refundedCents = Math.round((Number(rec.refundedMicro) || 0) / 10_000);
      const cents = Math.max(0, Math.min(balanceCents, Math.round((Number(rec.loadedMicro) || 0) / 10_000) - refundedCents));
      const pi = Array.isArray(rec.paymentIntents) ? rec.paymentIntents[0] || null : null;
      return { cents, parts: cents ? [{ pi, cents, targetCents: refundedCents + cents, state: "pending" }] : [] };
    }
    const parts = [];
    let left = balanceCents;
    // The share of the unspent balance counted against a payment a wallet
    // made: final, so it is planned to nobody and stays on the key.
    let stayCents = 0;
    for (const p of [...rec.payments].reverse()) {
      if (left <= 0) break;
      const had = Number(p.refundedCents) || 0;
      // A share a lost dispute returned to the card is never refunded again.
      const moneyLeft = Math.max(0, (Number(p.cents) || 0) - had - (Number(p.lostCents) || 0));
      // What calls had spent of it before its balance was combined with
      // another is never refunded (unspentCapCents; no cap otherwise).
      const unspent = unspentCapCents(p);
      if (isWalletPay(p)) {
        const share = Math.min(left, moneyLeft, unspent);
        // IF THE SERVICE STOPS, the unspent share a wallet paid for is repaid
        // too (/terms): never by this server, which sends no stablecoin. It
        // is planned as a part of its own, booked as owed in the refund
        // ledger to the wallet that paid and repaid by the hand-run refund.
        if (windDown && share > 0 && p.tx && p.session) parts.push({ pi: `wallet:${p.session}`, wallet: true, tx: p.tx, session: p.session, token: p.token || null, cents: share, targetCents: had + share, state: "by-hand" });
        else stayCents += share;
        left -= share; continue;
      }
      if (p.creditCents == null) {
        const take = Math.min(left, moneyLeft, unspent);
        if (take > 0) { parts.push({ pi: p.pi || null, cents: take, targetCents: had + take, state: "pending" }); left -= take; }
        continue;
      }
      // Bought at a discount: the unspent credits it loaded are refunded at
      // the price paid for them, never more than the payment has left, and a
      // payment nothing was paid for takes its credits and refunds nothing.
      const paid = Number(p.cents) || 0, credit = creditCentsOf(p);
      const creditsLeft = paid > 0 ? Math.floor((moneyLeft * credit) / paid) : (had || Number(p.lostCents) ? 0 : credit);
      const takeCredits = Math.min(left, creditsLeft, unspent);
      const money = paid > 0 && credit > 0 ? Math.min(moneyLeft, Math.ceil((takeCredits * paid) / credit)) : 0;
      if (money > 0) parts.push({ pi: p.pi || null, cents: money, targetCents: had + money, state: "pending" });
      left -= takeCredits;
    }
    return { cents: parts.reduce((a, p) => a + p.cents, 0), parts, stayCents };
  }
  /** A request's parts a wallet payment stands behind: owed by hand, never sent from here. */
  const byHandOpen = (parts) => parts.filter((p) => p.wallet === true && p.state === "by-hand");
  // WALLET-BOUGHT CREDIT IS FINAL: the share of the unspent balance counted
  // against the payments wallets made, in micro, counted as refundPlan counts
  // it (the newest payment's money is the last spent). A card refund made in
  // the dashboard and a lost card dispute take credit off the balance only
  // above this share, so neither ever takes credit a wallet paid for, also
  // once the card's own money is spent. Zero for a key no wallet paid into.
  function walletFinalMicro(rec) {
    if (!Array.isArray(rec?.payments) || !rec.payments.some(isWalletPay)) return 0;
    return Math.min(Math.max(0, Number(rec.balanceMicro) || 0), (Number(refundPlan(rec).stayCents) || 0) * 10_000);
  }
  // An unfinished request's parts, each clamped to what its payment has left
  // now: a share a lost dispute returned to the card (lostCents) since the
  // request was made is never refunded again. A part already at Stripe
  // (pending with a refund id) or done is left as it is; a part with nothing
  // left is closed as done with nothing sent. Pure: answers { parts, changed }.
  function clampedParts(rec) {
    const pays = paymentsOf(rec);
    let changed = false;
    const parts = partsOf(rec).map((part) => {
      if (part.state === "done" || (part.state === "pending" && part.refundId)) return part;
      const pay = pays.find((p) => p.pi === part.pi);
      if (!pay) return part;
      const cents = Number(part.cents) || 0;
      const had = Math.max(0, (Number(part.targetCents) || 0) - cents);
      const allowed = Math.max(0, (Number(pay.cents) || 0) - had - (Number(pay.lostCents) || 0));
      if (cents <= allowed) return part;
      changed = true;
      return { ...part, cents: allowed, targetCents: had + allowed, clampedFrom: part.clampedFrom ?? cents, ...(allowed === 0 ? { state: "done", lostToDispute: true, doneAt: new Date(now()).toISOString() } : {}) };
    });
    return { parts, changed };
  }
  // What a dispute or a skipped cause decides for a key holding an unfinished
  // request, before any resend: a charge an open or unresolved dispute holds
  // is decided by the dispute (a refund on top of a chargeback pays it twice);
  // the wind-down also skips the causes /terms names and waits on a call in
  // flight. Null when the request may be sent again.
  function retryBlocked(rec, windDown) {
    if ((rec.disabled && rec.disabledReason === "disputed") || disputeHolds(rec)) return windDown ? { status: "skipped", keyId: rec.keyId, reason: "disputed" } : { status: "disputed", keyId: rec.keyId };
    if (!windDown) return null;
    if (rec.disabled && WINDDOWN_SKIPPED_CAUSES.has(rec.disabledReason)) return { status: "skipped", keyId: rec.keyId, reason: rec.disabledReason };
    if (rec.fraudReview?.state === "owed" || rec.fraudReview?.state === "disputed") return { status: "skipped", keyId: rec.keyId, reason: "fraud-review" };
    if (inFlight(rec)) return { status: "in_flight", keyId: rec.keyId };
    return null;
  }
  // A refund part held as blocked property (the paying wallet was listed at
  // the send): what was held, and the answer a request gets once it is.
  const heldAsBlocked = (rr) => Array.isArray(rr?.parts) && rr.parts.some((p) => p?.blockedProperty === true);
  function blockedAnswer(keyId, rr) {
    const parts = Array.isArray(rr?.parts) ? rr.parts : [];
    const held = parts.filter((p) => p.blockedProperty === true).reduce((a, p) => a + (Number(p.cents) || 0), 0);
    const sent = parts.filter((p) => p.state === "done" && p.blockedProperty !== true && !p.lostToDispute).reduce((a, p) => a + (Number(p.cents) || 0), 0);
    return { status: "blocked", keyId, heldUsd: held / 100, refundedUsd: sent / 100 };
  }
  async function holdPartAsBlocked(keyId, pi, part, charge) {
    const hash = (await keysByKeyId(keyId))[0]?.hash;
    if (!hash) return;
    const held = await mutate(hash, (rec) => {
      if (!rec?.refundRequest || rec.keyId !== keyId) return { result: null };
      const parts = partsOf(rec);
      const p = parts.find((x) => x.pi === pi && x.state !== "done" && !x.refundId);
      if (!p) return { result: null };
      Object.assign(p, { state: "done", blockedProperty: true, doneAt: new Date(now()).toISOString() });
      rec.refundRequest = withPartsState(rec.refundRequest, parts, now);
      return { rec, result: true };
    });
    if (!held) return;
    let row = null;
    try {
      row = await recordSanctions({ kind: "blocked-refund", address: charge.wallet, rail: "stripe-crypto", network: String(charge.crypto?.network || "") || null, asset: String(charge.crypto?.token_currency || "") || null, amount: ((Number(part.cents) || 0) / 100).toFixed(2), amountUsd: (Number(part.cents) || 0) / 100, route: "credits refund", via: "credits-refund", detail: `credits key ${keyId} refund of payment ${pi}: the paying wallet is on a sanctions list; held as blocked property, nothing sent` });
    } catch { row = null; }
    log(row
      ? `[credits] key ${keyId}: refund of ${pi} held as blocked property (the paying wallet is on a sanctions list); nothing sent, sanctions event recorded`
      : `[credits] key ${keyId}: refund of ${pi} held as blocked property (the paying wallet is on a sanctions list); nothing sent, but its sanctions event was NOT recorded; record it by hand`);
  }
  async function requestRefund(keyString) {
    if (typeof keyString !== "string" || !KEY_RE.test(keyString)) return { status: "malformed" };
    const hash = hashKey(keyString);
    return refundMailed(hash, await requestRefundOf(hash, { mail: true }));
  }
  // THE HOLDER'S ONE EMAIL about a refund they asked for. The request is
  // written with `mail: "due"`; the first answer that took it marks it sent
  // under the key's lock and hands the notice over, so a repeated request, a
  // webhook or another container sends none. Nothing here can change the
  // refund or its answer: a mark or a mail that fails is logged and left.
  async function refundMailed(hash, r) {
    if (!onRefund || (r?.status !== "refunded" && r?.status !== "pending")) return r;
    try {
      const n = await mutate(hash, (rec) => {
        const rr = rec?.refundRequest;
        if (rr?.mail !== "due" || rec.keyId !== r.keyId || !rec.email) return { result: null };
        rec.refundRequest = { ...rr, mail: new Date(now()).toISOString() };
        const open = partsOf(rec).filter((p) => p.state !== "done");
        // Every share left to finish is a refund the card processor already holds.
        const sent = open.length > 0 && open.every((p) => p.state === "pending" && p.refundId);
        return { rec, result: { email: rec.email, sent } };
      });
      if (n) onRefund({ ...r, email: n.email, state: r.status === "refunded" ? "done" : r.awaitingApproval === true ? "waiting" : n.sent ? "sent" : "retry" });
    } catch (e) { log(`[credits] key ${r.keyId}: the refund email was not sent (${String(e?.message || e).slice(0, 120)}); the refund is unchanged`); }
    return r;
  }
  // `approved`: the request is made by the operator (approveRefundRequest, the
  // wind-down pass, an approved fraud review). Only then is a part paid in
  // stablecoins sent; on any other request it is marked as waiting for
  // approval (`approval: "owed"` on the part), nothing is sent and the
  // request answers pending with `awaitingApproval`. A card part is sent on
  // every request, as before.
  async function requestRefundOf(hash, { cause = null, approved = false, mail = false } = {}) {
    const windDown = cause === "winddown";
    const start = await mutate(hash, (rec) => {
      if (!rec) return { result: { status: "unknown" } };
      // Its money is on the balance it was combined into, and is refunded from there.
      if (rec.combinedInto) return { result: windDown ? { status: "skipped", keyId: rec.keyId, reason: COMBINED } : { status: "combined", keyId: rec.keyId, combinedInto: rec.combinedInto.keyId } };
      // A starter balance is promotional credit: it is never refunded, and the key keeps working.
      if (isStarterRec(rec)) return { result: { status: "promotional", keyId: rec.keyId } };
      // A key frozen because a wallet that paid into it is on the sanctions
      // list: nothing of it is sent anywhere from here; a person takes it.
      if (rec.disabled && rec.disabledReason === "wallet-listed") return { result: { status: "blocked", keyId: rec.keyId } };
      const rr = rec.refundRequest;
      // A finished request that left a wallet-bought share on the key is
      // behind it: the key is in use, and a new request starts from its balance.
      if (rr && rr.state === "done" && !partialDone(rr)) return { result: heldAsBlocked(rr) ? blockedAnswer(rec.keyId, rr) : { status: "refunded", keyId: rec.keyId, refundedUsd: (Number(rr.cents) || 0) / 100 } };
      // A wind-down request handed back to the balance (windDownReturn) is
      // closed: a later request starts afresh from the balance.
      if (windDown && rr && rr.state === "returned") return { result: { status: "skipped", keyId: rec.keyId, reason: "returned" } };
      if (rr && rr.state !== "returned" && !partialDone(rr)) {
        const blocked = retryBlocked(rec, windDown);
        if (blocked) return { result: blocked };
        const { parts, changed } = clampedParts(rec);
        if (!changed) return { result: { status: "retry", keyId: rec.keyId, rr: { ...rr, parts } } };
        rec.refundRequest = { ...withPartsState(rr, parts, now), cents: parts.reduce((a, p) => a + (Number(p.cents) || 0), 0) };
        if (parts.every((p) => p.state === "done")) {
          log(`[credits] key ${rec.keyId}: the refund request's unsent share went back to the card through a lost dispute; nothing is sent`);
          return { rec, result: windDown ? { status: "skipped", keyId: rec.keyId, reason: "dispute-lost" } : { status: "refunded", keyId: rec.keyId, refundedUsd: rec.refundRequest.cents / 100 } };
        }
        return { rec, result: { status: "retry", keyId: rec.keyId, rr: { ...rec.refundRequest, parts: parts.map((p) => ({ ...p })) } } };
      }
      if ((rec.disabled && rec.disabledReason === "disputed") || disputeHolds(rec)) return { result: { status: "disputed", keyId: rec.keyId } };
      if (inFlight(rec)) return { result: { status: "in_flight", keyId: rec.keyId } };
      // The wind-down refund does not apply to a balance disabled for a refund
      // or a dispute (/terms "If the service stops"), nor to one a fraud
      // warning holds for review: those follow their own path.
      if (windDown && rec.disabled && WINDDOWN_SKIPPED_CAUSES.has(rec.disabledReason)) return { result: { status: "skipped", keyId: rec.keyId, reason: rec.disabledReason } };
      if (windDown && (rec.fraudReview?.state === "owed" || rec.fraudReview?.state === "disputed")) return { result: { status: "skipped", keyId: rec.keyId, reason: "fraud-review" } };
      // The amount, and the charge total each part brings its charge to, are
      // fixed here, under the lock, so every send of this request is the same one.
      const plan = refundPlan(rec, { windDown });
      // WALLET-BOUGHT CREDIT IS FINAL (/terms): the share of the balance
      // counted against a payment a wallet made is refunded to nobody. It
      // stays on the key and the key keeps working; only the rest goes back
      // to the payments that were not made from a wallet. No amount owed to a
      // wallet is ever made here.
      const stayMicro = Math.min(Number(rec.balanceMicro) || 0, (Number(plan.stayCents) || 0) * 10_000);
      if (stayMicro > 0 && plan.cents === 0) return { result: { status: "wallet_final", keyId: rec.keyId, finalUsd: microToUsd(stayMicro) } };
      if (!(rec.balanceMicro > 0) || plan.cents === 0) return { result: { status: "nothing_to_refund", keyId: rec.keyId } };
      if (stayMicro > 0) {
        const part = { ...(windDown ? { cause: "winddown" } : {}), micro: rec.balanceMicro - stayMicro, cents: plan.cents, at: now(), state: "pending", parts: plan.parts, partial: true, stayMicro, ...(mail ? { mail: "due" } : {}) };
        rec.refundRequest = part; rec.balanceMicro = stayMicro;
        if (rec.taxedMicro != null) rec.taxedMicro = Math.min(Math.max(0, Number(rec.taxedMicro) || 0), stayMicro + (Number(rec.heldMicro) || 0));
        note(rec, { k: "refund", m: part.micro });
        return { rec, result: { status: "new", keyId: rec.keyId, rr: { ...part, parts: part.parts.map((p) => ({ ...p })) } } };
      }
      const fresh = { ...(windDown ? { cause: "winddown" } : {}), micro: rec.balanceMicro, cents: plan.cents, at: now(), state: "pending", parts: plan.parts, ...(mail ? { mail: "due" } : {}) };
      // An operator disable stays the key's cause (it ranks above a request).
      const ownCause = windDown ? "refunded-winddown" : "refund-requested";
      const keepCause = rec.disabled === true && rec.disabledReason !== ownCause && (CAUSE_RANK[rec.disabledReason] || 3) > CAUSE_RANK[ownCause];
      rec.refundRequest = fresh; rec.balanceMicro = 0; rec.disabled = true; rec.disabledReason = keepCause ? (rec.disabledReason || "operator") : ownCause;
      note(rec, { k: "refund", m: fresh.micro });
      return { rec, result: { status: "new", keyId: rec.keyId, rr: { ...fresh, parts: fresh.parts.map((p) => ({ ...p })) } } };
    });
    if (start.status !== "new" && start.status !== "retry") return start;
    const { keyId, rr } = start;
    // Every outcome is decided under the key's lock from the record as it is
    // then (applyRefundOn), never from what this request read earlier: a
    // retry racing a webhook cannot write an older refund over a newer one.
    const step = (patch) => mutate(hash, (rec) => {
      if (!rec?.refundRequest || rec.keyId !== keyId) return { result: null };
      const out = patch(rec);
      return out ? { rec, result: out } : { result: null };
    });
    const report = (r, pi) => step((rec) => (applyRefundOn(rec, { keyId, pi, id: r?.id || null, st: String(r?.status || "") }) ? true : null));
    const failPart = (pi, why) => step((rec) => {
      const parts = partsOf(rec);
      const part = parts.find((p) => p.pi === pi);
      if (!part || part.state === "done" || part.refundId) return null;
      part.state = "failed"; part.why = why;
      rec.refundRequest = withPartsState(rec.refundRequest, parts, now);
      return true;
    });
    // The part's approval mark, under the key's lock: "owed" when its send
    // was held for the operator, "approved" when a send goes out under one.
    const markApproval = (pi, approval) => step((rec) => {
      const parts = partsOf(rec);
      const part = parts.find((p) => p.pi === pi);
      if (!part || part.state === "done" || part.refundId || part.approval === approval) return null;
      Object.assign(part, { approval, ...(approval === "owed" ? { approvalSince: now() } : { approvedAt: now() }) });
      rec.refundRequest = withPartsState(rec.refundRequest, parts, now);
      return true;
    });
    let unconfirmed = false; // a send whose outcome is not known, said to the operator's own requests
    // The shares wallets paid for come FIRST (the wind-down only), each
    // screened by its booking: one whose wallet is listed, or cannot be
    // screened now, holds every card send of this pass (`walletHold`), so
    // nothing leaves a key a listed wallet paid into.
    let walletHold = null;
    for (let i = 0; i < rr.parts.length; i++) {
      const part = rr.parts[i];
      if (part.state === "done") continue;
      const pi = part.pi;
      // A wallet payment's share: booked as owed to the
      // wallet that paid, once; nothing is sent from here, and the part stays
      // open until the refund ledger shows it paid (walletOwedParts,
      // closeWalletOwed). A wallet found listed is held, with nothing owed.
      if (part.wallet === true) {
        if (part.state !== "by-hand" || part.booked === true) continue;
        // With no hook wired the wallet cannot be screened: read as an unread list, never as clear.
        let v = "unavailable";
        try { v = typeof walletRefundOwed === "function" ? await walletRefundOwed({ keyId, purchase: part.session, tx: part.tx, cents: part.cents, token: part.token || null }) : "unavailable"; } catch { v = "failed"; }
        await step((rec) => {
          const parts = partsOf(rec);
          const mine = parts.find((x) => x.pi === pi);
          if (!mine || mine.state !== "by-hand" || mine.booked === true) return null;
          const at = new Date(now()).toISOString();
          if (v === "minted" || v === "exists") Object.assign(mine, { booked: true, bookedAt: at });
          else if (v === "blocked") Object.assign(mine, { state: "done", blockedProperty: true, doneAt: at });
          else if (v === "no_record") Object.assign(mine, { state: "failed", why: "no_payment_record" });
          // The refund ledger already holds the payment itself: a person looks before anything more is owed on it.
          else if (v === "already_owed") Object.assign(mine, { state: "failed", why: "payment_already_owed" });
          else return null; // not written, or the lists could not be read: the next pass books it
          rec.refundRequest = withPartsState(rec.refundRequest, parts, now);
          return true;
        });
        if (v === "blocked") walletHold = "blocked";
        else if (v === "unavailable" && !walletHold) walletHold = "unavailable";
        if (v !== "minted" && v !== "exists" && v !== "blocked") log(`[credits] key ${keyId}: the unspent share a wallet paid for was not booked as owed (${v}); the next wind-down pass tries again`);
      }
    }
    // A paying wallet found listed here (the lists moved since this pass
    // screened them): the key is frozen as the re-screen freezes it, and the
    // card sends below are held.
    if (walletHold === "blocked") { try { await freezeForListedWallet(keyId); } catch { /* the sends are held either way; the re-screen freezes it */ } }
    for (let i = 0; i < rr.parts.length; i++) {
      const part = rr.parts[i];
      if (part.state === "done" || part.wallet === true) continue;
      const pi = part.pi;
      if (!pi) { await failPart(pi, "no_payment"); log(`[credits] key ${keyId}: refund requested but the key names no payment - refund it by hand (creditsRefunds on /api/gateway-status)`); continue; }
      // A refund we sent and Stripe holds as pending: read where it stands now.
      if (part.state === "pending" && part.refundId) {
        try { await report(await stripe.refunds.retrieve(part.refundId), pi); } catch { /* decided later */ }
        continue;
      }
      // What the charge shows now: its amount, how much of it was refunded,
      // and the wallet a stablecoin payment came from.
      let charge = null;
      const readAt = now();
      try {
        const p = await stripe.paymentIntents.retrieve(pi, { expand: ["latest_charge"] });
        const c = p?.latest_charge;
        if (c && Number.isFinite(Number(c.amount))) charge = { amount: Number(c.amount), refunded: Math.max(0, Number(c.amount_refunded) || 0), wallet: walletOfCharge(c.payment_method_details), crypto: c.payment_method_details?.crypto || null, stablecoin: chargeIsStablecoin(c.payment_method_details), screen: chargeRefundScreen(c.payment_method_details) };
      } catch { /* decided below */ }
      // Some of the part went back already, by a refund that is not ours: a
      // whole send beside it would return more than is owed. It stays owed for
      // a person, and is done once the payment's refunds reach its target.
      const had = Math.max(0, (Number(part.targetCents) || 0) - (Number(part.cents) || 0));
      let live = null;
      if (charge && (charge.refunded > had || charge.refunded >= part.targetCents)) {
        try { live = (await liveRefundsOf(stripe, pi)).map(refundRow); } catch { continue; } // decided later
        const { rows, total } = standingOn(part, live), extra = total < part.targetCents ? newestTo(rows, total - had) : [];
        if (extra.length && !extra.some((x) => x.request === keyId)) {
          await failPart(pi, "part_returned_by_hand");
          log(`[credits] key ${keyId}: part of the requested refund of ${pi} was already returned by hand; nothing sent - refund the rest by hand`);
          continue;
        }
      }
      // A refund that already landed (a lost reply, a send from another
      // container, or one made by hand) is recorded, never sent again; on a
      // later send, a charge that cannot be read sends nothing.
      if (charge && charge.refunded >= part.targetCents) {
        // The charge's total can still count a refund that failed, so the
        // refunds themselves decide: the live ones (not failed or canceled)
        // reach the target, and ours among them settles by its status, or none
        // of ours means it was made by hand. Unreadable: decided later.
        if (standingOn(part, live).total >= part.targetCents) { await step((rec) => (settleByRefunds(rec, { keyId, pi, live }) ? true : null)); continue; }
      }
      // The wallet is screened again before every send: a stablecoin refund
      // goes back to the wallet that paid, and a wallet put on the sanctions
      // list since the purchase is held as blocked property, as the claim
      // holds a listed wallet's payment (blockListedPayment): the part is
      // closed with nothing sent (never listed as owed) and a blocked-refund
      // sanctions event records it. A charge that cannot be read is never
      // sent unscreened: the part waits for the next request, and so does one
      // whose wallet cannot be screened because the list is not loaded or
      // its paying address cannot be read (chargeRefundScreen).
      if (!charge) continue;
      // Held by a wallet share above: nothing is sent to the card on this pass.
      if (walletHold) continue;
      const verdict = charge.screen;
      if (verdict === "listed") {
        await holdPartAsBlocked(keyId, pi, part, charge);
        continue;
      }
      if (verdict === "unavailable") {
        const chargeHadAddress = Boolean(charge.wallet);
        log(`[credits] key ${keyId}: refund on request WAITING: ${chargeHadAddress ? "the sanctions list is not loaded, so the paying wallet could not be screened and nothing was sent; asking again once the list loads sends it" : "the paying address could not be read, so the paying wallet could not be screened and nothing was sent; screen it and refund it by hand (creditsRefunds on /api/gateway-status)"}`);
        continue;
      }
      // A part paid in stablecoins goes back as stablecoins to the wallet
      // that paid: the server never sends it by itself. Without the
      // operator's approval it is marked as waiting (owed at once:
      // refundRequestsOwed, refundApprovalsOwed) and nothing is sent.
      if (charge.stablecoin && !approved) {
        try { if (await markApproval(pi, "owed")) log(`[credits] key ${keyId}: refund of ${pi} OWED: the payment was made in stablecoins, so the refund waits for the operator's approval and nothing was sent - approve it on POST /__operator/credits/refund-approve (creditsRefunds on /api/gateway-status)`); } catch { /* owed once pending passes STUCK_MS */ }
        continue;
      }
      // The try is written on the part before the request, so any later one
      // knows how old its key is (src/stripe-refused.js).
      const idem = refundIdemKey(keyId, rr, part, i), tried = part.send?.key === idem ? part.send : null;
      if (tooSoonToRepeat(tried, readAt)) { unconfirmed = true; log(`[credits] key ${keyId}: the last try to refund ${pi} is less than an hour old and its outcome is not known; nothing sent`); continue; }
      try {
        await step((rec) => {
          const parts = partsOf(rec), p = parts.find((x) => x.pi === pi);
          if (!p || p.state === "done" || p.refundId) return null;
          const t = now(), was = p.send?.key === idem ? p.send : null;
          p.send = { key: idem, first: was?.first ?? t, last: t, ...(was?.unanswered ? { unanswered: true } : {}) };
          rec.refundRequest = withPartsState(rec.refundRequest, parts, now);
          return true;
        });
      } catch { unconfirmed = true; continue; } // not written: not sent
      if (charge.stablecoin) { try { await markApproval(pi, "approved"); } catch { /* the send below is the approval's own */ } }
      try {
        let r = await stripe.refunds.create({ payment_intent: pi, amount: part.cents, metadata: { credits_refund_request: keyId, ...(rr.cause === "winddown" ? { credits_winddown: "1" } : {}) } }, { idempotencyKey: idem });
        // A repeated request is answered with what its first try was: the refund
        // itself says how it stands now, and until it is read it is pending.
        if (tried && r?.id && r.status === "succeeded") { const stands = await stripe.refunds.retrieve(r.id).catch(() => null); r = { ...r, status: stands?.id === r.id ? stands.status : "pending" }; }
        await report(r, pi);
        const st = String(r?.status || "");
        if (st === "failed" || st === "canceled") log(`[credits] key ${keyId}: refund on request ${st} at Stripe; asking again sends it anew, or refund it by hand (creditsRefunds on /api/gateway-status)`);
      } catch (e) {
        // Only Stripe's own refusal fails the part. After anything else the
        // refund may have been made: the part stays as it is, and asking
        // again reads the charge and repeats the same request.
        if (!refusedByStripe(e)) {
          unconfirmed = true;
          try {
            await step((rec) => { // listed owed at once (refundRequestsOwed)
              const parts = partsOf(rec), p = parts.find((x) => x.pi === pi);
              if (p?.send?.key !== idem || p.state === "done" || p.refundId) return null;
              p.send = { ...p.send, unanswered: true };
              rec.refundRequest = withPartsState(rec.refundRequest, parts, now);
              return true;
            });
          } catch { /* owed once pending passes STUCK_MS */ }
          log(`[credits] key ${keyId}: refund on request has no known outcome yet (${String(e?.message || e).slice(0, 120)}); asking again repeats the same request, or read the payment in Stripe first (creditsRefunds on /api/gateway-status)`);
          continue;
        }
        try { await failPart(pi, "send_failed"); } catch { /* owed once pending passes STUCK_MS */ }
        log(`[credits] key ${keyId}: refund on request FAILED (${String(e?.message || e).slice(0, 120)}); asking again retries it, or refund it by hand (creditsRefunds on /api/gateway-status)`);
      }
    }
    const end = await readRec(hash);
    const now_ = end?.refundRequest;
    if (heldAsBlocked(now_)) return blockedAnswer(keyId, now_);
    const kept = rr.partial === true ? { finalUsd: microToUsd(Number(rr.stayMicro) || 0) } : {};
    if (now_?.state === "done") {
      log(`[credits] key ${keyId}: unspent balance refunded on request ($${((Number(now_.cents) || 0) / 100).toFixed(2)})`);
      return { status: "refunded", keyId, refundedUsd: (Number(now_.cents) || 0) / 100, ...kept };
    }
    // `awaitingUsd`: the share that waits for the operator's approval.
    // `retryUsd`, beside it: the rest that is not done either (a card share
    // whose send failed, or one Stripe still holds), which a repeated request
    // retries, so the holder is not told there is nothing more to send. A
    // share owed by hand to a wallet is in neither: no request sends it.
    const open = partsOf(end).filter((p) => p.state !== "done");
    const sum = (ps) => ps.reduce((a, p) => a + (Number(p.cents) || 0), 0);
    const waiting = sum(open.filter(partAwaitsApproval)), rest = sum(open.filter((p) => !partAwaitsApproval(p) && p.wallet !== true));
    return { status: "pending", keyId, refundUsd: (Number(rr.cents) || 0) / 100, ...(approved && unconfirmed ? { unconfirmed: true } : {}), ...(waiting > 0 ? { awaitingApproval: true, awaitingUsd: waiting / 100, ...(rest > 0 ? { retryUsd: rest / 100 } : {}) } : {}), ...kept };
  }
  /** Operator: approve a requested refund that waits for approval, by key id
   *  (POST /__operator/credits/refund-approve). The request is sent again
   *  with the approval: each part is read and its wallet screened as on every
   *  send. `not_listed` when the key holds no unfinished request. */
  const unfinishedRequestOf = async (keyId) => (await keysByKeyId(String(keyId || ""))).find((x) => { const rr = x.rec?.refundRequest; return rr && rr.state !== "done" && rr.state !== "returned"; }) || null;
  async function approveRefundRequest(keyId) {
    const hit = await unfinishedRequestOf(keyId);
    if (!hit) return { status: "not_listed" };
    // A key a fraud review still holds is approved on that path, which also closes the review.
    if (hit.rec?.fraudReview?.state === "owed") return approveFraudRefund(keyId, { live: true });
    return requestRefundOf(hit.hash, { approved: true });
  }
  /** What approveRefundRequest would act on, sending nothing (the route's
   *  answer without `live`): the same lookup, so the preview never offers an
   *  approval the live call answers `not_listed`. */
  async function refundApprovalPreview(keyId) {
    const hit = await unfinishedRequestOf(keyId);
    if (!hit) return { status: "not_listed" };
    // Frozen since the request (a wallet that paid into it is on a sanctions list): the live call sends nothing either.
    if (hit.rec.disabled && hit.rec.disabledReason === "wallet-listed") return { status: "blocked", keyId: hit.rec.keyId };
    const waiting = partsOf(hit.rec).filter(partAwaitsApproval);
    const rr = hit.rec.refundRequest;
    return { status: "listed", keyId: hit.rec.keyId, awaitingApproval: waiting.length > 0, ...(waiting.length ? { awaitingUsd: waiting.reduce((a, p) => a + (Number(p.cents) || 0), 0) / 100, since: new Date(minOf(waiting.map((p) => Number(p.approvalSince) || Number(rr.at) || now()))).toISOString() } : {}) };
  }
  /** Requested refunds with a part that waits for the operator's approval
   *  (paid in stablecoins): [{ keyId, usd, since }]. No address is kept. */
  async function refundApprovalsOwed() {
    const out = [];
    for (const { rec } of await allKeysLite()) {
      const rr = rec?.refundRequest;
      if (!rr || rr.state === "done" || rr.state === "returned") continue;
      const waiting = partsOf(rec).filter(partAwaitsApproval);
      if (waiting.length) out.push({ keyId: rec.keyId, usd: waiting.reduce((a, p) => a + (Number(p.cents) || 0), 0) / 100, since: new Date(minOf(waiting.map((p) => Number(p.approvalSince) || Number(rr.at) || now()))).toISOString() });
    }
    return out;
  }
  // ---- wind-down (src/credits-winddown.js) -------------------------------
  // What the wind-down run would do with each key, from the records as they
  // are: `refund` (a balance to refund to the payment that loaded it), `pending` (a wind-down or
  // holder request not finished: sent again), `needs-other-method` (a
  // wind-down refund the card refused: listed, never sent again here),
  // `held` (a call in flight: the next pass), `skipped` (disabled for a
  // refund, a dispute or a fraud review), `done`. Changes nothing.
  function windDownClass(rec) {
    // A starter balance is promotional credit: the wind-down pays none of it.
    if (isStarterRec(rec)) return { cls: "none", cents: 0 };
    const rr = rec?.refundRequest;
    // Handed back to the balance by the operator (windDownSettle): the run
    // leaves it to the unclaimed-property path; the holder can still ask.
    if (rr?.state === "returned" && rr.cause === "winddown") return { cls: "returned", cents: Math.ceil((Number(rec.balanceMicro) || 0) / 10_000) };
    if (rr && rr.state !== "returned" && !partialDone(rr)) {
      if (rr.state === "done") return { cls: rr.cause === "winddown" ? "done" : "none", cents: 0 };
      const { parts } = clampedParts(rec);
      const open = parts.filter((p) => p.state !== "done").reduce((a, p) => a + (Number(p.cents) || 0), 0);
      // A request a dispute or a skipped cause holds is skipped, never sent
      // again by the pass; one whose unsent share a lost dispute returned has
      // nothing left to send.
      const blocked = retryBlocked(rec, true);
      if (blocked?.status === "skipped") return { cls: "skipped", cents: open };
      if (blocked?.status === "in_flight") return { cls: "held", cents: open };
      if (!open && parts.some((p) => p.lostToDispute)) return { cls: "skipped", cents: 0 };
      const failed = parts.filter((p) => p.state === "failed");
      if (rr.cause === "winddown" && failed.length) return { cls: "needs-other-method", cents: failed.reduce((a, p) => a + (Number(p.cents) || 0), 0), why: failed[0].why || "refund_failed", payments: failed.map((p) => (p.wallet === true ? { wallet: true, tx: p.tx || null, cents: Number(p.cents) || 0 } : { pi: p.pi || null, cents: Number(p.cents) || 0 })) };
      // Nothing left but shares booked as owed to the wallets that paid: the
      // hand-run refund repays them; the pass has no more to do on this key.
      const openParts = parts.filter((p) => p.state !== "done");
      if (openParts.length && openParts.every((p) => p.wallet === true && p.state === "by-hand" && p.booked === true)) return { cls: "owed-by-hand", cents: openParts.reduce((a, p) => a + (Number(p.cents) || 0), 0) };
      return { cls: "pending", cents: openParts.reduce((a, p) => a + (Number(p.cents) || 0), 0) };
    }
    if (!(Number(rec?.balanceMicro) > 0)) return { cls: "none", cents: 0 };
    if ((rec.disabled && WINDDOWN_SKIPPED_CAUSES.has(rec.disabledReason)) || disputeHolds(rec) || rec.fraudReview?.state === "owed" || rec.fraudReview?.state === "disputed") return { cls: "skipped", cents: Math.ceil(rec.balanceMicro / 10_000) };
    // A call in flight, or a wallet top-up still settling: the refund waits for either (requestRefundOf).
    if (inFlight(rec)) return { cls: "held", cents: Math.ceil(rec.balanceMicro / 10_000) };
    return { cls: "refund", cents: refundPlan(rec, { windDown: true }).cents };
  }
  /** Every key's wind-down class: [{ keyId, cls, cents, why?, payments? }]. */
  async function windDownPlan() {
    return (await allKeysLite()).map(({ rec }) => (rec?.keyId ? { keyId: rec.keyId, ...windDownClass(rec) } : null)).filter((x) => x && x.cls !== "none");
  }
  /** Refund one key's unspent balance for the wind-down (the same card
   *  refund as a holder's request, newest payment first, never more than a
   *  payment has left, one idempotency key per part), the key disabled as
   *  `refunded-winddown`. Answers the request's status, or `skipped`. */
  async function windDownRefund(keyId) {
    const hits = await keysByKeyId(String(keyId || ""));
    if (!hits.length) return { status: "unknown" };
    const held = await windDownWalletScreen(hits[0].hash);
    if (held) return held;
    // The pass is run by the operator (POST /__operator/wind-down/refunds,
    // live): that request is the approval a stablecoin part waits for.
    return requestRefundOf(hits[0].hash, { cause: "winddown", approved: true });
  }
  // BEFORE ANYTHING OF A KEY LEAVES IT UNDER THE WIND-DOWN, every wallet whose
  // payment still funds a share of its balance is screened (the hook's
  // `screenOnly` read: it books nothing). One found listed freezes the whole
  // key `wallet-listed`, exactly as the re-screen does when it finds it
  // first: no request is made, nothing goes to the card, nothing is owed to
  // any wallet, the balance stays where it is and a person takes it. While
  // the lists cannot be read nothing is sent either (the card's share
  // included), and the next pass asks again. Null when the refund may go on.
  async function windDownWalletScreen(hash) {
    if (typeof walletRefundOwed !== "function") return null;
    const rec = await readRec(hash);
    if (!rec?.keyId || (rec.disabled && rec.disabledReason === "wallet-listed")) return null;
    const cls = windDownClass(rec).cls;
    if (cls !== "refund" && cls !== "pending") return null;
    const rr = rec.refundRequest;
    const open = rr && rr.state !== "returned" && !partialDone(rr);
    const shares = open ? byHandOpen(partsOf(rec)).filter((p) => p.booked !== true) : refundPlan(rec, { windDown: true }).parts.filter((p) => p.wallet === true);
    let listed = false, unread = false;
    for (const p of shares) {
      let v = "unavailable";
      try { v = await walletRefundOwed({ keyId: rec.keyId, purchase: p.session, tx: p.tx, cents: p.cents, token: p.token || null, screenOnly: true }); } catch { v = "unavailable"; }
      if (v === "blocked") listed = true;
      else if (v === "unavailable") unread = true;
    }
    if (listed) {
      if (!(await freezeForListedWallet(rec.keyId))) return { status: "waiting", keyId: rec.keyId, reason: "screen_unavailable" };
      log(`[credits] key ${rec.keyId}: a wallet that paid into it is on a sanctions list (found at the wind-down pass); the key is frozen and nothing of it is sent`);
      return { status: "blocked", keyId: rec.keyId };
    }
    if (unread) {
      log(`[credits] key ${rec.keyId}: the wind-down refund WAITS: a wallet that paid into it could not be screened, so nothing was sent; the next pass asks again`);
      return { status: "waiting", keyId: rec.keyId, reason: "screen_unavailable" };
    }
    return null;
  }
  /** A wind-down refund the card refused, settled by another method the
   *  holder agreed (the operator's record): the request is closed as done
   *  with the operator's note. Only a wind-down request with a failed part
   *  and nothing pending at Stripe. The payment's refunds are read first: one
   *  of ours that stands settles its part instead (`already_refunded`), and
   *  so does any that covers a part about to go back to the balance; nothing
   *  is recorded while they cannot be read (`unread`). */
  async function windDownSettle(keyId, { action, note: why = "" } = {}) {
    const text = typeof why === "string" ? why.trim() : "";
    if (!text || text.length > 300 || (action !== "paid-other" && action !== "return-to-balance")) return { status: "invalid" };
    const hits = await keysByKeyId(String(keyId || ""));
    if (!hits.length) return { status: "not_found" };
    const asked = hits[0].rec?.refundRequest;
    let found = [];
    if (asked?.cause === "winddown" && asked.state === "failed") {
      for (const p of partsOf(hits[0].rec)) {
        // A share a wallet paid for is no card payment: the refund ledger holds what became of it.
        if (p.state !== "failed" || !p.pi || p.wallet === true) continue;
        let live;
        try { live = (await liveRefundsOf(stripe, p.pi)).filter((x) => !(p.failedIds || []).includes(x.id)); } catch { return { status: "unread", keyId }; }
        const ours = live.filter((x) => x.metadata?.credits_refund_request === keyId);
        for (const x of ours) await settleRefund({ ...x, payment_intent: p.pi });
        const had = Math.max(0, (Number(p.targetCents) || 0) - (Number(p.cents) || 0));
        if (ours.length) found = found.concat(ours);
        else if (action === "return-to-balance" && live.reduce((n, x) => n + (Number(x.amount) || 0), 0) > had) found = found.concat(live);
      }
      if (found.length) return { status: "already_refunded", keyId, refunds: found.map((x) => ({ id: x.id, status: x.status, usd: (Number(x.amount) || 0) / 100 })) };
    }
    return mutate(hits[0].hash, (rec) => {
      const rr = rec?.refundRequest;
      if (!rec || rec.keyId !== keyId || !rr || rr.cause !== "winddown" || rr.state === "done" || rr.state === "returned") return { result: { status: "not_listed" } };
      const parts = partsOf(rec);
      if (!parts.some((p) => p.state === "failed") || parts.some((p) => p.state === "pending" && p.refundId)) return { result: { status: "not_listed" } };
      // Handing the request back closes it for good, so it waits while any
      // share is still to be sent (a card send held for a pass, say): that
      // share would otherwise be left on a closed request, neither refunded
      // nor back on the balance. The next pass sends it; then this is asked again.
      if (action === "return-to-balance" && parts.some((p) => p.state === "pending")) return { result: { status: "not_listed", reason: "part_pending" } };
      const owed = parts.filter((p) => p.state === "failed").reduce((a, p) => a + (Number(p.cents) || 0), 0);
      const at = new Date(now()).toISOString();
      if (action === "paid-other") {
        for (const p of parts) if (p.state === "failed") Object.assign(p, { state: "done", otherMethod: text, doneAt: at });
        rec.refundRequest = { ...withPartsState(rr, parts, now), otherMethod: { note: text, cents: owed, at } };
        return { rec, result: { status: "paid-other", keyId, owedUsd: owed / 100 } };
      }
      // Back to the key's balance (the key stays disabled): unclaimed, it then
      // follows the unclaimed-property path like any other unspent balance
      // (src/refund-dormancy.js creditListedForReport, remitDormant).
      // A share a wallet paid for, on a key that also holds one: a share
      // already booked as owed in the refund ledger is repaid from there, so
      // it is off this key for good, and its payment shows it (a later
      // request then counts the balance handed back against the payments
      // that funded it, never against that wallet payment again). A share
      // not yet booked is owed by nobody, so it goes back to the balance
      // with the rest.
      let back = owed;
      for (const p of parts) {
        if (p.state === "failed") Object.assign(p, { state: "returned", returnedAt: at });
        else if (p.wallet === true && p.state === "by-hand" && p.booked === true) {
          Object.assign(p, { state: "done", onLedger: true, doneAt: at });
          if (Array.isArray(rec.payments)) rec.payments = rec.payments.map((x) => (isWalletPay(x) && x.session === p.session ? { ...x, refundedCents: Math.max(Number(x.refundedCents) || 0, Number(p.targetCents) || 0) } : x));
        } else if (p.wallet === true && p.state === "by-hand") {
          Object.assign(p, { state: "returned", returnedAt: at });
          back += Number(p.cents) || 0;
        }
      }
      if (Array.isArray(rec.payments) && parts.some((p) => p.onLedger === true)) rec.refundedMicro = rec.payments.reduce((a, x) => a + (Number(x.refundedCents) || 0) * 10_000, 0);
      rec.refundRequest = { ...rr, parts, state: "returned", returned: { note: text, cents: back, at } };
      rec.balanceMicro = (Number(rec.balanceMicro) || 0) + back * 10_000;
      note(rec, { k: "returned", m: back * 10_000 });
      return { rec, result: { status: "returned", keyId, owedUsd: back / 100 } };
    });
  }

  /** Keys whose requested refund failed, or never finished: not sent (pending
   *  past STUCK_MS, or at once when a send got no answer), or sent and still
   *  pending at Stripe past SENT_STUCK_MS. */
  async function refundRequestsOwed() {
    const t = now();
    return (await allKeysLite()).filter(({ rec }) => {
      // A frozen key whose refund waits for a person's approval, listed until
      // the review is resolved; only a dispute that decides what goes back
      // (open, or closed and waiting on a person, itself listed in
      // disputesToReview) holds it off this list.
      const review = rec?.fraudReview?.state;
      if ((review === "owed" || review === "disputed") && !rec.refundRequest && (Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0) > 0) return !disputeHolds(rec);
      if (handOwedOf(rec).length) return true; // a refund by hand that failed (handRefundFell)
      const rr = rec?.refundRequest;
      if (!rr || rr.state === "done" || rr.state === "returned") return false;
      if (rr.state === "failed") return true;
      // A share owed by hand to a wallet is on the refund ledger, which has
      // its own alarms: it is not a card refund this list waits on.
      // A part that waits for the operator's approval is owed at once.
      return partsOf(rec).some((p) => p.state === "failed" || partAwaitsApproval(p) || (p.state !== "done" && !p.refundId && p.send?.unanswered) || (p.state !== "done" && !(p.wallet === true && p.booked === true) && (p.refundId ? t - Number(p.sentAt || rr.at) > SENT_STUCK_MS : t - Number(rr.at) > STUCK_MS)));
    }).map(({ rec }) => rec.keyId);
  }

  // The one word /api/gateway-status shows for owed card refunds. Its reads
  // walk every key record, and that surface is public and uncached, so the
  // word is computed at most once per OWED_WORD_TTL_MS and concurrent readers
  // share one walk; a failed walk is not kept.
  const OWED_WORD_TTL_MS = 30_000;
  let owedWordMemo = null;
  function refundsOwedWord(ttlMs = OWED_WORD_TTL_MS) {
    const t = Date.now();
    if (owedWordMemo && t - owedWordMemo.at < ttlMs) return owedWordMemo.p;
    // A dispute closed with an outcome a person has to resolve reads owed too.
    const p = Promise.all([refusalsToRefund(), refundRequestsOwed(), disputesToReview()]).then(([a, b, c]) => (a.length || b.length || c.length ? "owed" : "ok"));
    owedWordMemo = { at: t, p };
    p.catch(() => { if (owedWordMemo?.p === p) owedWordMemo = null; });
    return p;
  }

  // A Stripe refund event (refund.updated, refund.failed,
  // charge.refund.updated) for a refund we sent on request, matched by its
  // metadata and payment, decided by applyRefundOn under the key's lock.
  // Idempotent: a retried delivery changes nothing. Returns the key id it
  // changed, or null.
  function settleRefund(refund) {
    const keyId = refund?.metadata?.credits_refund_request;
    const id = typeof refund?.id === "string" ? refund.id : null;
    const pi = typeof refund?.payment_intent === "string" ? refund.payment_intent : refund?.payment_intent?.id || null;
    const st = String(refund?.status || "");
    if (!id || !pi) return answer(null);
    if (!keyId) {
      // One made by hand names no request: only its failure can matter here.
      if (st !== "failed" && st !== "canceled") return answer(null);
      return onPaying(pi, (rec) => { const did = rec.refundRequest ? handRefundFailed(rec, { pi, id, st }) : null; return did ? { rec, result: did === "noted" ? null : rec.keyId } : { result: null }; });
    }
    const step = (rec) => {
      if (!rec?.refundRequest || rec.keyId !== keyId || !paidBy(rec, pi)) return { result: null };
      const changed = applyRefundOn(rec, { keyId, pi, id, st });
      return changed ? { rec, result: changed === "noted" ? null : keyId } : { result: null };
    };
    return onPaying(pi, step);
  }

  // On the database, a settle or release after the answer is a promise nobody
  // awaits. A release is retried a few times; one that never lands leaves the
  // hold to the sweep, which returns it to the balance. A settle (`persist`)
  // is retried with backoff until shortly before the sweep window, while its
  // hold stays live and fresh; one that never lands leaves a hold the sweep
  // debits when it was marked settling, and returns otherwise.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // The hold stays in `liveHolds` until its settle or release has landed or
  // given up.
  function later(label, fn, onDone = null, holdId = null, { persist = false } = {}) {
    (async () => {
      const deadline = Date.now() + Math.floor(abandonedHoldMs() * 0.9);
      try {
        for (let i = 0; ; i++) {
          try { const c = await fn(); onDone?.(c); return; }
          catch (e) {
            const wait = persist ? Math.min(30_000, 500 * 2 ** i) : 500 * (i + 1);
            if (persist ? Date.now() + wait >= deadline : i === 2) { log(`[credits] ${label} failed after retries (the sweep takes the hold after ${Math.round(abandonedHoldMs() / 1000)} s): ${String(e?.message || e).slice(0, 120)}`); return; }
            await sleep(wait);
          }
        }
      } finally { if (holdId) { liveHolds.delete(holdId); stopHoldFresh(holdId); } }
    })();
  }

  // On the files a settle or release answers at once; one whose key file
  // could not be locked moved nothing, so it is retried like a database one
  // (`persist`: the file backend has no sweep to return a hold). `onRetry`
  // runs when it is deferred; `onLater` replaces `onDone` for the retry.
  function fileNowOrLater(label, fn, onDone = null, onRetry = null, onLater = onDone) {
    let c;
    try { c = fn(); }
    catch (e) {
      log(`[credits] ${label} deferred: ${String(e?.message || e).slice(0, 120)}`);
      onRetry?.();
      later(label, fn, onLater, null, { persist: true });
      return;
    }
    onDone?.(c);
  }

  // GUESSING WATCH. A key is 32 random bytes (24 for keys issued before the
  // prefix), so it cannot be guessed, and a key works only when its hash is a
  // stored record, so it cannot be made up. Refusing a client after failed
  // keys would also refuse a paying customer behind the same address, so a
  // valid key is ALWAYS served: only failed lookups are slowed. Per client
  // (req.ip, an IPv6 address by its /64), a client that sends the private
  // table's badKey.failedMax unknown, malformed or revoked keys within its
  // badKey.windowMs (src/credits-guards.js) is logged once, counted on the
  // operator credits view, and its further failed lookups are answered 429
  // until that window ends (a key that works is answered as usual). The count
  // is kept in the shared store too; this process's own map (bounded) answers
  // when the store does not. Without the table nobody is held: a key cannot
  // be guessed either way, and a valid key is served regardless.
  const badKeys = new Map(); // client -> { n, until }
  const badKeyBound = () => creditsGuards()?.badKey || null;
  const badKeyMax = () => badKeyBound()?.failedMax ?? Infinity;
  const badKeyWindowMs = () => badKeyBound()?.windowMs ?? 0;
  const badKeyStats = { failures: 0, clientsOverThreshold: 0 };
  function noteBadKey(client, at = now()) {
    const k = limiterKey(String(client || "?"));
    badKeyStats.failures++;
    if (!badKeyBound()) return;
    let e = badKeys.get(k);
    if (!e || e.until <= at) { e = { n: 0, until: at + badKeyWindowMs() }; }
    e.n++;
    badKeys.delete(k); badKeys.set(k, e);
    while (badKeys.size > 5000) badKeys.delete(badKeys.keys().next().value);
    if (e.n === badKeyMax()) { badKeyStats.clientsOverThreshold++; log("[credits] a client passed the failed-key bound"); }
    // Past the bound here the client is held already: nothing more is
    // written. Below it, one fixed counter per client per window (INCRBY and
    // an expiry), so a flood of failed keys keeps the store O(1) per client.
    if (e.n > badKeyMax()) return;
    const tag = tagOf("badkey", k);
    shared.counterAdd("credits-badkey", tag, 1, badKeyWindowMs(), { now: at })
      .then((r) => { if (r?.ok && Number(r.value) >= badKeyMax()) return shared.flagSet("credits-badkey-hold", tag, at + badKeyWindowMs(), { now: at }); })
      .catch(() => {});
  }
  /** Whether a client is past the failed-key bound: this process's count, then the shared one. */
  function badKeyHeldHere(client, at = now()) {
    const e = badKeys.get(limiterKey(String(client || "?")));
    return Boolean(e && e.until > at && e.n >= badKeyMax());
  }
  /** Seconds until a held client's failed-key window ends, for Retry-After:
   *  this process's own window when it holds the client, else the whole window
   *  (a hold read from the shared store started at most that long ago). */
  function badKeyRetryAfter(client, at = now()) {
    const e = badKeys.get(limiterKey(String(client || "?")));
    const ms = e && e.until > at && e.n >= badKeyMax() ? e.until - at : badKeyWindowMs();
    return Math.max(1, Math.ceil(ms / 1000));
  }
  async function badKeyHeld(client, at = now()) {
    if (!badKeyBound()) return false;
    if (badKeyHeldHere(client, at)) return true;
    const r = await shared.flagGet("credits-badkey-hold", tagOf("badkey", limiterKey(String(client || "?"))), { now: at }).catch(() => null);
    return Boolean(r?.ok && r.until > at);
  }
  // A lookup that found no usable key: unknown, malformed or revoked.
  const failedLookup = (a) => Boolean(a) && !a.ok && (a.reason === "unknown" || a.reason === "malformed" || a.revoked === true);
  const BAD_KEY_BUSY = { error: BAD_KEY_SLOW_DOWN, reason: "rate_limited" };

  // Express gate: mount BEFORE the x402 paywall. `priceFor(method, path)` ->
  // { priceUsd } for catalog routes, null otherwise. A Bearer a402_ key on a
  // priced route either authorizes (req.creditsSettling = true, debit on 200)
  // or answers 402 with the balance and a top-up link; non-credit requests
  // pass through untouched. On the database the middleware is async (the
  // hold is a row lock away); on the files it is synchronous, as before.
  // `settleBeforeEnd()`: when it answers true (src/server.js: signed receipts
  // are served), and always on a connector grant's call, a final 200 is debited as its answer ENDS, before the last
  // bytes leave, so the receipt signer (mounted before this gate) signs a
  // landed debit: req.creditsDebitId names it. A debit that does not land
  // in CREDITS_DEBIT_WAIT_MS (default 3000) ends the answer without a
  // receipt and is retried as before; the hold is never released for it.
  // `grantOf(req)`: a connector grant this request is paid under (src/mcp-oauth.js:
  // the connector's own loopback names it beside its secret marker), or null.
  // A grant spends its key by id, under the grant's daily cap.
  // `onCharge(req, { chargedMicro })`: what this call's hold became once decided
  // (0: it went back). `onHold(req, { heldMicro })`: the hold was placed.
  // `voidedOf(req)`: true gives the hold back whatever the answer (the connector
  // gave the run up). `runKeyOf(req)`: the job run this call is, booked on its sale.
  // `keptAnswersFirst`: the kept-answer store is mounted behind this gate, so a
  // key that is only short of money is handed on to it for an answer it already
  // paid for, its refusal set aside for that store to send (./credits-refusal.js).
  function gate(priceFor, { settleBeforeEnd = null, grantOf = null, onCharge = null, onHold = null, voidedOf = null, runKeyOf = null, keptAnswersFirst = false } = {}) {
    // An answer that takes nothing from the hold.
    const takesNothing = (req, res) => servedWithoutRun(req, res) || voidedOf?.(req) === true;
    // What every request does before the hold: null = not ours, pass through;
    // `{ done: true }` = answered here; else the key (or grant) and the priced item.
    const begin = (req, res) => {
      const grant = grantOf ? grantOf(req) : null;
      const auth = String(req.headers?.authorization || "");
      if (!grant && !/^Bearer a402_/.test(auth)) return null;
      const key = grant ? null : auth.slice(7).trim();
      const item = priceFor(req.method, req.path, req);
      if (!item && grant) {
        // A grant pays priced catalog routes only; anything else is refused, never served free on its say-so.
        res.setHeader("X-Credits-Error", "not-priced");
        res.status(402).json({ error: "This route is not sold for credits.", reason: "not-priced", charged: false });
        return { done: true };
      }
      if (!item) return null; // not a priced catalog route - let the site handle it
      // Identity-bound routes (wallet-keyed memory, my-usage) derive the caller
      // from a SIGNED x402 payer; a credits key carries no verified wallet, so
      // they are refused here (same rule as the Tempo and Stripe gates).
      if (item.identityBound) {
        res.setHeader("X-Credits-Error", "identity-bound");
        res.status(402).json({ error: "This tool keeps its data under the wallet that pays for it, so a credits key cannot pay for it. It takes a payment from a wallet over x402. Your credits still pay the other paid tools.", reason: "identity-bound", charged: false });
        return { done: true };
      }
      // Credits are spent only on Agent402's own services: a route that buys
      // from an outside seller with our wallet is sold for a wallet payment
      // only (src/third-party-routes.js).
      if (item.paysThirdParty) {
        res.setHeader("X-Credits-Error", "third-party-purchase");
        res.status(402).json({ error: "Prepaid credits are spent only on Agent402's own services. This route buys from an outside seller with our wallet and is sold for a wallet payment only (x402, or MPP on a chain).", reason: "third-party-purchase", charged: false });
        return { done: true };
      }
      // What a yes of the holder's would bind of this request ("Ask me above").
      // Read on first use (authorizeOn, askHolder), never for a call that is not above an amount set.
      let ask;
      Object.defineProperty(item, "ask", { configurable: true, enumerable: false, get() { if (ask === undefined) ask = approvalRequestOf(req, item); return ask; } });
      return { key, grant, item, runKey: runKeyOf?.(req) || null };
    };
    // After the hold: the refusal, or the settle-on-finish wiring.
    const dropPaymentHeaders = (req) => { for (const h of ["payment-signature", "x-payment", "payment-identifier", "x-pow-solution"]) { if (req.headers && h in req.headers) delete req.headers[h]; } };
    // The refusal of a hold that was not placed, sent.
    // The holder's "May not buy" rule refused this call (authorizeOn).
    // The topics a call buys, as the hold reads them, and the one a refusal names:
    // the tool's own, or that of a tool it runs (a pack's step, a bundle's leg).
    const topicsOf = (item) => (Array.isArray(item.categories) && item.categories.length ? item.categories.map((c) => c.id) : item.category || null);
    const topicOf = (item, id) => (Array.isArray(item.categories) ? item.categories.find((c) => c.id === id) : null) || { id, label: id === item.category ? item.categoryLabel || id : id };
    const blockedText = (item, id) => {
      const t = topicOf(item, id || item.category);
      return t.tool
        ? t.also
          ? `This tool ${t.optional ? "can use" : "uses"} ${t.tool} or its data, which for the "May not buy" list also counts as "${t.label}", a topic this balance blocks. Change the list on the balance page.`
          : `This tool ${t.optional ? "can use" : "uses"} ${t.tool} or its data, which is in the topic "${t.label}", and the "May not buy" list on this balance blocks that topic. Change the list on the balance page.`
        : t.also
          ? `For the "May not buy" list, this tool also counts as "${t.label}", a topic this balance blocks. Change the list on the balance page.`
          : `This tool is in the topic "${t.label}", which the "May not buy" list on this balance blocks. Change the list on the balance page.`;
    };
    const blockedFields = (item, id) => { const t = topicOf(item, id); return { category: id, categoryLabel: t.label, ...(t.also ? { categoryAlso: true } : {}), ...(t.tool ? { blockedTool: t.tool, ...(t.optional ? { blockedToolOptional: true } : {}) } : {}) }; };
    // "Ask me above": the call is priced above the holder's amount and no yes
    // covers it. The holder is asked here (one entry on the key's record, one
    // email), or the call already waits, was declined, or cannot be asked
    // about; each is a 402 with nothing held and nothing charged.
    const askHolder = async (req, res, a, item) => {
      const need = usdToMicro(item.priceUsd);
      let r;
      try {
        r = await mutate(a.hash, (rec) => {
          const o = requestApprovalOn(rec, { digest: item.ask?.digest || null, slug: item.slug || req.path, needMicro: need, summary: item.ask?.summary || "" }, now());
          const n = o.notify && onApprovalAsk && rec?.email ? { ...o.notify, keyId: rec.keyId, email: rec.email } : null;
          return { ...(o.rec ? { rec: o.rec } : {}), result: o.result, ...(n ? { after: () => { try { onApprovalAsk({ keyId: n.keyId, email: n.email, approvalId: n.approvalId, slug: n.slug, priceUsd: microToUsd(n.priceMicro), askedAt: new Date(n.askedAt).toISOString(), expiresAt: new Date(n.expiresAt).toISOString(), askAboveUsd: microToUsd(n.askAboveMicro) }); } catch { /* a notice never breaks a call */ } } } : {}) };
        });
      } catch (e) {
        log(`[credits] approval request failed: ${String(e?.message || e).slice(0, 120)}`);
        return holdUnavailable(res);
      }
      // The price is the most the call can take: the hold. A metered tool or one
      // quoted per request is charged what it used, never more than this.
      const price = `up to $${item.priceUsd}`;
      const amount = `the $${a.limitUsd} "Ask me above" amount set on this balance`;
      const ends = r.exp ? new Date(r.exp).toISOString() : null;
      const [reason, said] = r.state === "pending" ? ["approval_required", `This call costs ${price}, above ${amount}, so it was not run and waits for the holder of the balance to approve it on the balance page. Once approved, send the same call again within ${Math.round(APPROVAL_USE_MS / 60_000)} minutes. The request ends at ${ends}.`]
        : r.state === "approved" ? ["approval_required", `This call was approved on the balance page. Send the same call again now to run it; the approval ends at ${ends}.`]
        : r.state === "denied" ? ["approval_denied", "This call was declined on the balance page, so it was not run. Do not send it again unless the holder of the balance asks for it."]
        : ["approval_unavailable", `This call costs ${price}, above ${amount}, and the holder cannot be asked right now, so it was not run. Send it again later, or change the amount on the balance page.`];
      res.setHeader("X-Credits-Error", reason);
      if (reason === "approval_required") res.setHeader("Retry-After", String(r.state === "approved" ? 1 : APPROVAL_RETRY_SECONDS));
      return res.status(402).json({ error: `${said} ${CREDITS_NOT_CHARGED_SENTENCE}`, reason, charged: false, ...(grantOf?.(req) ? {} : { balanceUsd: a.balanceUsd ?? null }), priceUsd: item.priceUsd, limitUsd: a.limitUsd,
        ...(reason === "approval_required" ? { approvalId: r.id, approvalState: r.state === "approved" ? "approved" : "waiting", expiresAt: ends, retryAfterSeconds: r.state === "approved" ? 1 : APPROVAL_RETRY_SECONDS, retry: r.state === "approved" ? "Send the same call again now, unchanged." : "Send the same call again, unchanged, within 10 minutes of its approval on the balance page.", approveAt: `${baseUrl}${CREDITS_BALANCE_PAGE_PATH}` } : {}) });
    };
    const refuseHold = (req, res, a, item, heldShared) => {
      if (a.reason === "approval_required") return askHolder(req, res, a, item).catch(() => { try { holdUnavailable(res); } catch { /* the answer already left */ } });
      if (a.reason === "daily_cap") noteCreditsOps("dailyCapRefusals");
      // Only a failed lookup is slowed; a key that works is never refused here.
      // A connector grant names its key by id from the connector itself, never
      // a guessed key, so its refusal is not a failed lookup of this client.
      if (failedLookup(a) && !grantOf?.(req)) {
        const busy = heldShared || badKeyHeldHere(req.ip);
        noteBadKey(req.ip);
        if (busy) { res.setHeader("X-Credits-Error", "rate_limited"); res.setHeader("Retry-After", String(badKeyRetryAfter(req.ip))); return res.status(429).json(BAD_KEY_BUSY); }
      }
      res.setHeader("X-Credits-Error", a.reason);
      // Under a connector grant the app is never told the balance (the
      // consent page promises it cannot read it), and the person was never
      // shown a key, so the refusal names neither.
      if (grantOf?.(req)) {
        const told = a.reason === "insufficient" ? (a.starter ? starterOutText(item.priceUsd, baseUrl) : `The balance is too low for this call ($${item.priceUsd}). ${creditsSalesEnabled() ? `Add credits to it in one step at ${baseUrl}${CREDITS_BALANCE_PAGE_PATH}.` : "Add credits on your balance page."}`)
          : a.reason === "daily_cap" ? `This connection's daily spending cap is reached: $${a.spentTodayUsd} of $${a.capUsd} spent today. It resets at 00:00 UTC; raise the cap on your balance page to keep going now.`
          : a.reason === "frozen" ? "This credits balance is on hold while a payment that loaded it is reviewed, so it cannot pay for calls right now."
          : a.reason === "disabled" ? "This credits balance is disabled."
          : a.reason === "over_call_limit" ? `This call costs $${item.priceUsd}, above the $${a.limitUsd} per-call limit set on this balance. Change it from the balance page.`
          : a.reason === "over_daily_limit" ? `This call would pass the $${a.limitUsd} daily limit set on this balance. It resets at 00:00 UTC; change it from the balance page.`
          : a.reason === "category_blocked" ? blockedText(item, a.category)
          : "This credits balance cannot pay for calls right now.";
        return res.status(402).json({ error: `${told} ${CREDITS_NOT_CHARGED_SENTENCE}`, reason: a.reason, charged: false, priceUsd: item.priceUsd, ...(a.limitUsd != null ? { limitUsd: a.limitUsd } : {}), ...(a.reason === "category_blocked" ? blockedFields(item, a.category) : {}), ...(a.reason === "daily_cap" ? { capUsd: a.capUsd, spentTodayUsd: a.spentTodayUsd } : {}), ...creditsTopupFields(baseUrl) });
      }
      const said = a.reason === "insufficient" ? (a.starter ? starterOutText(item.priceUsd, baseUrl) : `Insufficient credits: this call costs $${item.priceUsd} and the key holds $${a.balanceUsd}.${creditsSalesEnabled() ? ` Add credits to this balance in one step at ${baseUrl}${CREDITS_BALANCE_PAGE_PATH}.` : ""}`)
        : a.reason === "daily_cap" ? `This connection's daily spending cap is reached: $${a.spentTodayUsd} of $${a.capUsd} spent today. It resets at 00:00 UTC; raise the cap on your balance page to keep going now.`
        : a.reason === "frozen" ? "This credits balance is on hold while a payment that loaded it is reviewed, so it cannot pay for calls right now."
        : a.reason === "unknown" ? `Unknown credits key: no balance matches it. Check that the whole key was sent (it is shown once after a purchase and emailed)${creditsSalesEnabled() ? `, or sign in at ${baseUrl}${CREDITS_BALANCE_PAGE_PATH} to issue a new key or buy credits` : ""}.` : a.reason === "disabled" ? "This credits key is disabled."
        : a.reason === COMBINED ? combinedKeyText(a.combinedInto, baseUrl)
        : a.reason === "over_call_limit" ? `This call costs $${item.priceUsd}, above the $${a.limitUsd} per-call limit set on this balance. Change it from the balance page.`
        : a.reason === "over_daily_limit" ? `This call would pass the $${a.limitUsd} daily limit set on this balance. It resets at 00:00 UTC; change it from the balance page.`
        : a.reason === "category_blocked" ? blockedText(item, a.category) : MALFORMED_KEY_MESSAGE;
      return res.status(402).json({ error: `${said} ${CREDITS_NOT_CHARGED_SENTENCE}`, reason: a.reason, charged: false, balanceUsd: a.balanceUsd ?? null, priceUsd: item.priceUsd, ...(a.limitUsd != null ? { limitUsd: a.limitUsd } : {}), ...(a.reason === "category_blocked" ? blockedFields(item, a.category) : {}), ...(a.reason === "daily_cap" ? { capUsd: a.capUsd, spentTodayUsd: a.spentTodayUsd } : {}), ...(a.combinedInto ? { combinedInto: a.combinedInto } : {}), ...creditsTopupFields(baseUrl) });
    };
    const arm = (req, res, next, a, item, heldShared = false) => {
      if (!a.ok) {
        const refuse = () => refuseHold(req, res, a, item, heldShared);
        // What is short is money, and this same call may be paid for already:
        // its kept answer is looked for before the refusal goes out
        // (./credits-refusal.js). The key is all this request is read by.
        if (!keptAnswersFirst || !setCreditsRefusalAside(req, a.reason, refuse)) return refuse();
        dropPaymentHeaders(req);
        return next();
      }
      // Accepted: the x402 dispatcher is bypassed for this request, so any
      // UNSIGNED payment headers riding alongside must not survive to a handler
      // that reads authorization.from (payerFromRequest) - strip them, exactly
      // as the Tempo and Stripe gates do on acceptance.
      dropPaymentHeaders(req);
      req.creditsSettling = true; req.creditsSettled = true; req.creditsKeyId = a.keyId; req.creditsPriceUsd = item.priceUsd;
      // A key back after a long idle period is counted for the operator
      // (src/credits-key-watch.js): counts only, and this call is served as
      // any other. A connector grant's call is not the key arriving from a network.
      if (!grantOf?.(req)) noteCreditsKeyUse({ keyId: a.keyId, ip: req.ip, lastUsedAt: a.usedBefore });
      // A starter balance pays (src/credits-starter.js): the call is counted apart and never booked as a sale (server.js).
      if (a.starter === true) req.creditsStarter = true;
      // This run used up the holder's yes ("Ask me above"): a failed answer says so (server.js unpaidRefusalField).
      if (a.approvalUsed) req.creditsApprovalUsed = true;
      if (a.holdId && usePg) { liveHolds.add(a.holdId); keepHoldFresh(a.hash, a.holdId); }
      res.setHeader("X-Credits-Balance", String(a.balanceUsd));
      // The balance above has this call's hold taken out. The header is written
      // again as the answer starts, with what the call takes: nothing for a
      // failed, replayed or cached answer, the metered amount where one is known.
      const heldBalanceMicro = Math.round(Number(a.balanceUsd) * 1e6);
      const writeHeadAfterHold = res.writeHead;
      res.writeHead = function creditsBalanceWriteHead(...args) {
        res.writeHead = writeHeadAfterHold;
        try {
          const status = typeof args[0] === "number" ? args[0] : res.statusCode;
          const metered = meteredUsdOf(req, res);
          const taken = !isChargeableAnswer(status) || takesNothing(req, res) ? 0
            : Number.isFinite(metered) && metered > 0 ? Math.min(Math.round(metered * 1e6), a.heldMicro) : a.heldMicro;
          if (Number.isFinite(heldBalanceMicro) && taken < a.heldMicro) res.setHeader("X-Credits-Balance", String(microToUsd(heldBalanceMicro + a.heldMicro - taken)));
        } catch { /* never break a response */ }
        return writeHeadAfterHold.apply(this, args);
      };
      const slug = item.slug || req.path;
      const via = salePathOf(req);
      // Where the buyer came from: a label only (src/buyer-origin.js), null while no sources are loaded.
      const buyerOrigin = buyerOriginOf(req);
      // The id of this call's debit: recorded on the key's history and named
      // as the settlement of its signed receipt (never the key or its hash).
      const debitId = `cd_${randomBytes(12).toString("base64url")}`;
      onHold?.(req, { heldMicro: a.heldMicro });
      // What a landed debit took, kept on the request and told to onCharge.
      const charged = (c) => { if (!c) return; req.creditsCharged = c.chargedUsd; onCharge?.(req, { chargedMicro: c.chargedMicro }); };
      // The two outcomes of the hold. On the files they answer at once; on the
      // database they are scheduled (and retried), and the charged amount is
      // recorded when the debit lands.
      // The net under the "May not buy" list (src/inner-tool.js): a run in
      // which an inner tool in a ticked topic was stopped is never debited,
      // whatever status its answer ends with.
      const net = {};
      const settleHold = (chargeUsd = null) => {
        if (net.blocked) { releaseHold(); return; }
        if (!usePg) { fileNowOrLater(`debit of key ${a.keyId}`, () => settle(a.hash, a.heldMicro, slug, chargeUsd, a.holdId ?? null, via, debitId, buyerOrigin), charged); return; }
        // What it takes, for a debt read before it lands (a connector that got no
        // answer). `creditsCharged` stays the mark of a debit that has landed.
        req.creditsDebitSentUsd = chargeUsd ?? microToUsd(a.heldMicro);
        later(`debit of key ${a.keyId}`, () => settle(a.hash, a.heldMicro, slug, chargeUsd, a.holdId, via, debitId, buyerOrigin), charged, a.holdId, { persist: true });
      };
      const releaseHold = () => {
        onCharge?.(req, { chargedMicro: 0 });
        if (!usePg) { fileNowOrLater(`release of key ${a.keyId}`, () => release(a.hash, a.heldMicro, a.holdId ?? null)); return; }
        later(`release of key ${a.keyId}`, () => release(a.hash, a.heldMicro, a.holdId), null, a.holdId);
      };
      let done = false;
      // Debit ONLY when the response actually finished with a success (200 to
      // 399, the rule x402 settles by and every rail reads,
      // src/chargeable-answer.js: a 304 to a conditional GET is charged as
      // x402 charges it, never left to the abandoned-hold sweep) (Node's default
      // statusCode is 200 before anything is written, so a client abort before
      // the first byte would otherwise read as a served 200 and be charged).
      // The same rule decides a response whose client left after its headers
      // went out (decideAfterHeaders below).
      const decideFinal = () => {
        if (done) return; done = true;
        // A prompt-cache hit answered BEFORE the paywall (req.gatewayCacheHit)
        // cost nothing upstream and is served free to x402 buyers - credits
        // buyers get the same. The header alone is not that signal: a route
        // result cache inside a handler also sets X-Cache: hit, after the
        // paywall, and that answer is charged on every rail.
        // An idempotent REPLAY (X-Idempotent-Replay: true, server.js) served the
        // stored body of a call this key already paid for: no handler ran, no
        // upstream spend, so it is released like a cache hit. Before this the
        // replay middleware, mounted AFTER this gate, answered 200 into a live
        // hold and a credits buyer's keyed retry was debited a second time - on
        // a metered route at the FULL worst-case hold, since no X-Metered-Usd
        // header exists on a replay (found in the 2026-08-26 security review).
        const cacheHit = takesNothing(req, res);
        // A metered route reports actual usage x markup on X-Metered-Usd, or,
        // for a stream whose usage frame came after the headers, on the
        // request (gateway-meter.js); the debit is that, never more than the hold.
        const metered = meteredUsdOf(req, res);
        if (isChargeableAnswer(res.statusCode) && !cacheHit && !net.blocked) settleHold(Number.isFinite(metered) && metered > 0 ? metered : null);
        else releaseHold();
      };
      responseOn(res, "finish", decideFinal);
      // A client that drops the socket before the response finished (`finish`
      // never fires on a destroyed socket). After the first byte (a stream
      // that began) the response was partly delivered, and the hold is decided
      // when the response ENDS by the finish rule above: a >= 400, an
      // idempotent replay or a cache hit is not charged, and a metered call
      // takes its metered amount (the stream writer records it on the request
      // as it ends), never the whole hold. A close after the end decides at
      // once; a response nobody ends within CREDITS_ABANDONED_HOLD_MS is
      // decided then, on what it had sent.
      //
      // Before the FIRST byte the close alone decides nothing: the handler may
      // still be running, and what happens to the hold is the same rule every
      // other rail follows (src/hangup-settlement.js), read when the abandoned
      // response ENDS - its final status is known then:
      //   - a >= 400 (the dispatcher refusing to start a handler for a client
      //     already gone, or a handler that failed) is never charged;
      //   - a run holding a granted forgiveness ticket is not charged;
      //   - otherwise (the forgiveness budget is spent, or the route reserved
      //     no ticket) the hold settles, exactly as before this rule, and
      //     creditsChargedOnClose tells the hang-up hook to book it as owed.
      //     That keeps an abort from being a free expensive run on this rail
      //     (the 2026-08-28 finding: /v1/research ran, nothing was debited).
      // The dispatcher always ends a response; a hold nobody ends within
      // CREDITS_ABANDONED_HOLD_MS is released (nothing was delivered).
      let goneEarly = false;
      const decideGone = () => {
        if (done) return; done = true;
        const cacheHit = takesNothing(req, res);
        if (!isChargeableAnswer(res.statusCode) || cacheHit || net.blocked || chargeCancelledForClientGone(req)) { releaseHold(); return; }
        // The debit leaves from here (a buyer already gone records nothing).
        markSettleSent(req);
        if (usePg) {
          // The hang-up hook reads the owed amount as the response ends, before
          // the row is written: the hold is what this debit takes.
          req.creditsCharged = microToUsd(a.heldMicro); req.creditsChargedOnClose = microToUsd(a.heldMicro);
          settleHold();
          return;
        }
        // A debit whose lock could not be taken now is retried; the hang-up
        // hook books the hold it takes, as on the database.
        fileNowOrLater(`debit of key ${a.keyId}`, () => settle(a.hash, a.heldMicro, slug, null, a.holdId ?? null, via, debitId, buyerOrigin),
          (c) => { if (c) { req.creditsCharged = c.chargedUsd; req.creditsChargedOnClose = c.chargedUsd; } },
          () => { req.creditsCharged = microToUsd(a.heldMicro); req.creditsChargedOnClose = microToUsd(a.heldMicro); });
      };
      const priorEnd = res.end;
      let goneAfterHeaders = false;
      // The settle-before-end debit's wait, and a close that landed in it.
      let debitInFlight = false, goneDuringDebit = false;
      res.end = function creditsAwareEnd(...args) {
        // Debit first, then end: a settled 200 whose answer is still being
        // written, while signed receipts are served.
        if (!goneEarly && !goneAfterHeaders && !done && !net.blocked && isChargeableAnswer(res.statusCode) && !takesNothing(req, res) && (settleBeforeEnd?.() === true || grantOf?.(req))) {
          done = true;
          const metered = meteredUsdOf(req, res);
          const chargeUsd = Number.isFinite(metered) && metered > 0 ? metered : null;
          const landed = (c) => { if (c) { req.creditsDebitId = debitId; charged(c); } };
          if (!usePg) {
            // A debit that cannot land now ends the answer without a receipt and is retried.
            fileNowOrLater(`debit of key ${a.keyId}`, () => settle(a.hash, a.heldMicro, slug, chargeUsd, a.holdId ?? null, via, debitId, buyerOrigin), landed, () => { req.creditsCharged ??= chargeUsd ?? microToUsd(a.heldMicro); }, charged);
            return priorEnd.apply(this, args);
          }
          const self = this;
          // What a debit still being retried takes, for a debt read before it lands.
          const willTake = chargeUsd ?? microToUsd(a.heldMicro);
          // A buyer already gone with a granted forgiveness ticket is not
          // debited: the hold is released and nothing is sent. Otherwise the
          // debit leaves from here while the buyer is connected.
          if (chargeCancelledForClientGone(req)) {
            releaseHold();
            return priorEnd.apply(this, args);
          }
          markSettleSent(req);
          // A close during the wait below lands after the debit left: the
          // hang-up hook books it as owed (creditsChargedOnClose), as on every
          // rail whose settle call was in flight when the buyer left.
          debitInFlight = true;
          let timer = null;
          const waitMs = Math.max(100, envPositive("CREDITS_DEBIT_WAIT_MS", 3000));
          // The answer waits for the debit, so a hold a dead process leaves here
          // paid for nothing and goes back. It is marked settling only when the
          // answer leaves ahead of its debit (below).
          const leaveUndebited = () => Promise.race([
            markSettling(a.hash, a.holdId, chargeUsd, slug, via, buyerOrigin).catch(() => { /* the retried settle stands */ }),
            new Promise((r) => { setTimeout(r, 1000).unref?.(); }),
          ]);
          // A stream has been read already: its hold is due whatever happens next.
          if (res.headersSent) leaveUndebited();
          const first = settle(a.hash, a.heldMicro, slug, chargeUsd, a.holdId, via, debitId, buyerOrigin);
          Promise.race([first.then((c) => ({ c })), new Promise((r) => { timer = setTimeout(() => r({ late: true }), waitMs); timer.unref?.(); })])
            .then((out) => {
              if (out.late) {
                req.creditsCharged ??= willTake;
                const marked = leaveUndebited();
                // Still in flight: a retry of the same hold takes what the
                // first landed and never moves the balance twice.
                later(`debit of key ${a.keyId}`, () => settle(a.hash, a.heldMicro, slug, chargeUsd, a.holdId, via, debitId, buyerOrigin), charged, a.holdId, { persist: true });
                return marked;
              }
              landed(out.c);
              liveHolds.delete(a.holdId); stopHoldFresh(a.holdId);
            }, () => {
              req.creditsCharged ??= willTake;
              const marked = leaveUndebited();
              later(`debit of key ${a.keyId}`, () => settle(a.hash, a.heldMicro, slug, chargeUsd, a.holdId, via, debitId, buyerOrigin), charged, a.holdId, { persist: true });
              return marked;
            })
            .finally(() => {
              clearTimeout(timer);
              debitInFlight = false;
              // The buyer left during the debit: the answer is not delivered
              // and the debit stands, so the hang-up hook books what it took.
              if (goneDuringDebit || clientGoneBeforeFirstByte(req)) {
                req.creditsChargedOnClose = Number(req.creditsCharged) > 0 ? req.creditsCharged : (chargeUsd ?? microToUsd(a.heldMicro));
              }
              try { priorEnd.apply(self, args); } catch (e) { log(`[credits] answer end failed: ${String(e?.message || e).slice(0, 120)}`); }
            });
          return this;
        }
        if (goneEarly) decideGone();
        else if (usePg && a.holdId && !done && isChargeableAnswer(res.statusCode) && !takesNothing(req, res)) {
          const metered = meteredUsdOf(req, res);
          markSettling(a.hash, a.holdId, Number.isFinite(metered) && metered > 0 ? metered : null, slug, via, buyerOrigin).catch(() => { /* the settle that follows retries */ });
        }
        if (!goneAfterHeaders) return priorEnd.apply(this, args);
        try { return priorEnd.apply(this, args); } finally { decideFinal(); }
      };
      responseOn(res, "close", () => {
        if (debitInFlight && !res.headersSent) { goneDuringDebit = true; return; }
        if (done) return;
        if (res.headersSent) {
          if (res.writableEnded) { decideFinal(); return; }
          goneAfterHeaders = true;
          const t = setTimeout(decideFinal, abandonedHoldMs());
          t.unref?.();
          return;
        }
        goneEarly = true;
        const t = setTimeout(() => { if (!done) { done = true; releaseHold(); } }, abandonedHoldMs());
        t.unref?.();
      });
      // The one place every credits-paid run starts: a personal-use balance,
      // and a starter balance (whose use nobody stated), reach Gemini models
      // only through Google Cloud.
      // A balance with topics ticked runs inside the net; any other call is untouched.
      return runWithTicked({ outer: item.slug, ticked: a.ticked, state: net, log, alsoOf: creditsAlsoCountsUnder }, () => (a.personal || a.starter ? runGoogleCloudOnly(next) : next()));
    };
    // No hold could be placed: nothing is charged and nothing is served.
    const holdUnavailable = (res) => {
      res.setHeader("X-Credits-Error", "unavailable");
      return res.status(503).json({ error: "Prepaid credits are unavailable right now; nothing was charged. Retry shortly.", reason: "unavailable", charged: false });
    };
    const hold = (b) => (b.grant ? authorizeGrant(b.grant.keyId, b.item.priceUsd, { id: b.grant.id, capUsd: b.grant.capUsd }, b.runKey, topicsOf(b.item), () => b.item.ask?.digest || null) : authorize(b.key, b.item.priceUsd, b.runKey, topicsOf(b.item), () => b.item.ask?.digest || null));
    if (!usePg) {
      return (req, res, next) => {
        const b = begin(req, res);
        if (!b) return next();
        if (b.done) return;
        if (!b.grant) {
          let a;
          // A key file whose lock cannot be taken places no hold: nothing is charged or served.
          try { a = authorize(b.key, b.item.priceUsd, null, topicsOf(b.item), () => b.item.ask?.digest || null); }
          catch (e) { log(`[credits] hold failed: ${String(e?.message || e).slice(0, 120)}`); return holdUnavailable(res); }
          return arm(req, res, next, a, b.item);
        }
        return hold(b).then((a) => arm(req, res, next, a, b.item), () => { holdUnavailable(res); });
      };
    }
    return async (req, res, next) => {
      const b = begin(req, res);
      if (!b) return next();
      if (b.done) return;
      let a;
      try { a = await hold(b); }
      catch (e) {
        log(`[credits] hold failed: ${String(e?.message || e).slice(0, 120)}`);
        return holdUnavailable(res);
      }
      return arm(req, res, next, a, b.item, failedLookup(a) && !b.grant ? await badKeyHeld(req.ip) : false);
    };
  }

  /** A presented key -> the email its card checkout gave (where its receipts
   *  go), or null for an unknown, disabled or refunding balance: presenting
   *  the key is the proof. Internal; never on a public answer (a job-done
   *  email goes only here, src/job-notify.js). */
  async function emailOfKey(keyString) {
    if (typeof keyString !== "string" || !KEY_RE.test(keyString)) return null;
    const rec = await readRec(hashKey(keyString));
    return rec && !rec.disabled && !closingRequest(rec) && typeof rec.email === "string" && rec.email ? rec.email : null;
  }
  /** The email a key id was bought with (the balance page's signed-in email),
   *  under the same rule as emailOfKey: null for an unknown, disabled or
   *  frozen key, or one with a refund asked. The form inbox digest
   *  (src/form-inbox.js) is sent only to this address. */
  async function emailOfKeyId(keyId) {
    if (typeof keyId !== "string" || !keyId) return null;
    const rec = (await liveKeyById(keyId))?.rec;
    return rec && !rec.disabled && !closingRequest(rec) && typeof rec.email === "string" && rec.email ? rec.email : null;
  }
  /** The account email a key id was bought with, whatever the key's state
   *  (disabled, refunding), or null: for the operator ending that account's
   *  sign-ins (POST /__operator/credits/end-access). Never on an answer. */
  async function accountEmailOfKeyId(keyId) {
    if (typeof keyId !== "string" || !/^[0-9a-f]{12}$/.test(keyId)) return null;
    const rec = (await keysByKeyId(keyId))[0]?.rec;
    return rec && rec.keyId === keyId && typeof rec.email === "string" && rec.email ? rec.email : null;
  }
  /** A presented key -> its id (null for an unknown key): presenting the key is the proof. */
  function keyIdOf(keyString) {
    if (typeof keyString !== "string" || !KEY_RE.test(keyString)) return answer(null);
    const rec = readRec(hashKey(keyString));
    return usePg ? rec.then((r) => (r ? r.keyId : null)) : rec ? rec.keyId : null;
  }
  /** USD balance for a key id (the caller never needs the key itself). */
  /** keyId -> billing address, for the keys asked (one read of the store). */
  // Every key's own charge records in [sinceMs, untilMs): the key id, the
  // time, the tool and the amount. For joining a credits sale the ledger
  // booked without its key to the one key that made it (src/nc-sales-tax.js
  // keyCreditsRowsFromHistory). A key keeps its last HISTORY_MAX events, so
  // an older charge may no longer be listed.
  async function chargesBetween(sinceMs, untilMs) {
    const out = [];
    for (const { rec } of await allKeys()) {
      if (!rec?.keyId || !Array.isArray(rec.history)) continue;
      for (const h of rec.history) {
        const t = Number(h?.t);
        if (h?.k !== "charge" || typeof h.slug !== "string" || !(t >= sinceMs) || !(t < untilMs) || !(Number(h.m) > 0)) continue;
        out.push({ keyId: rec.keyId, t, slug: h.slug, usd: Number(h.m) / 1e6 });
      }
    }
    return out;
  }
  async function billingByKeyId(keyIds) {
    const want = new Set(keyIds || []);
    const out = new Map();
    // A balance whose tax was collected at sale says so (taxAtSale): the North
    // Carolina report does not count its calls again (src/nc-sales-tax.js).
    for (const { rec } of await allKeys()) if (rec && want.has(rec.keyId)) out.set(rec.keyId, rec.billing ? { ...rec.billing, ...(rec.taxAtSale === true ? { taxAtSale: true } : {}) } : null);
    return out;
  }
  // ---- the balance page (signed in by email, src/credits-account.js) --------
  // Every balance bought with this email: what the page lists. Never the key
  // or its hash; the key id is the handle the page acts on.
  const capRoomUsd = (rec) => Math.max(0, creditsBalanceMaxCents() - Math.ceil(((Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0) + pendingMicroOf(rec)) / 10_000)) / 100;
  // The tools a key paid for most often (up to five, by call count), for the
  // balance page's calls-left line (src/credits-coverage.js callsLeft).
  const usedMostOf = (rec) => Object.entries(rec?.byTool || {}).map(([tool, v]) => ({ tool, calls: Number(v?.n) || 0 })).filter((t) => t.calls > 0).sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool)).slice(0, 5);
  async function balancesForEmail(email) {
    const e = emailKeyOf(email);
    if (!e) return [];
    return (await keysByEmail(e))
      .map(({ rec }) => ({ ...balanceOf(rec), ...(rec.approvals && !rec.disabled ? { approvals: approvalsShown(rec, now(), microToUsd) } : {}), usedMost: usedMostOf(rec), roomUsd: rec.disabled || (rec.refundRequest && !partialDone(rec.refundRequest)) || isStarterRec(rec) ? 0 : capRoomUsd(rec), lowNotice: !rec.lowNoticeOff, lowNoticeUsd: microToUsd(lowLineOf(rec)), disabledReason: rec.disabled ? rec.disabledReason || "operator" : null }))
      .sort((a, b) => String(b.lastUsedAt || b.createdAt).localeCompare(String(a.lastUsedAt || a.createdAt)));
  }
  // ---- the holder's controls and the freezes ------------------------------------
  // Disable a key for `reason` unless a stronger cause already holds it.
  const disableFor = (r, reason) => {
    if (r.disabled === true && !CAUSE_RANK[r.disabledReason]) r.disabledReason = "operator";
    const held = r.disabled === true ? CAUSE_RANK[r.disabledReason] || 0 : 0;
    r.disabled = true;
    if ((CAUSE_RANK[reason] || 0) >= held) r.disabledReason = reason;
  };
  /**
   * An early fraud warning on a payment that loaded a key. The key is frozen
   * at once (no further spend; a call running on it takes nothing) and the
   * warning is recorded on it. Then its unspent balance is owed back, and
   * a person approves it: a warning sends nothing by itself (src/card-case.js,
   * the rule a sponsored listing's payment follows). It goes back
   *  - automatically (CREDITS_EFW_AUTO_REFUND, on unless set off) only for a
   *    case the card network stopped itself (`caseType` "block"), when the
   *    whole unspent balance is refundable on the warned payment itself (a
   *    refund only ever goes to that payment's own charge) and the day's total
   *    of these card refunds made without review stays inside the private table's day total;
   *  - otherwise it is listed as owed for a person to approve
   *    (refundRequestsOwed, the operator credits view and the refundsOwed
   *    word; approveFraudRefund sends it).
   * Answers { status }; "in_flight" or a throw means try again (the webhook
   * is delivered again). Idempotent: a payment already handled moves nothing.
   */
  const efwAutoRefund = () => !/^(0|false|off|no)$/i.test(String(process.env.CREDITS_EFW_AUTO_REFUND || "").trim());
  // The day's automatic total, from the private table; none without it (every such refund waits for approval).
  const efwDayMaxCents = () => { const n = Number(creditsGuards()?.efw?.warningRefundDayMaxUsd); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : 0; };
  const setReview = (hash, patch) => mutate(hash, (rec) => (rec?.fraudReview ? { rec: (rec.fraudReview = { ...rec.fraudReview, ...patch }, rec), result: true } : { result: null }));
  async function fraudWarning(paymentIntent, { warningId = null, caseType = null } = {}) {
    if (!paymentIntent) return { status: "unknown" };
    const look = async () => (usePg ? (await allKeys()).find((x) => paidBy(x.rec, paymentIntent)) : paidRecordOf(paymentIntent));
    let hit = await look();
    if (!hit) {
      // No key yet: remember the payment (a later claim on it issues nothing),
      // then look again for a key minted meanwhile (the claim checks after it mints).
      await rememberWarned(paymentIntent, warningId);
      hit = await look();
      if (!hit) { log(`[credits] fraud warning on ${paymentIntent} before any key; a claim on it is refused and refunded`); return { status: "unknown", remembered: true }; }
    }
    let at = hit.hash;
    const first = await onPaying(paymentIntent, (r, hash) => {
      at = hash;
      const seen = Array.isArray(r.fraudWarnings) ? r.fraudWarnings : [];
      if (!seen.some((w) => w.pi === paymentIntent)) r.fraudWarnings = [...seen, { pi: paymentIntent, at: new Date(now()).toISOString(), ...(warningId ? { id: String(warningId).slice(0, 64) } : {}) }].slice(-10);
      // A key already frozen by a dispute keeps that cause: the dispute's
      // outcome decides it, and a dispute won later moves the freeze to the
      // warning (enableByPaymentIntent) instead of lifting it.
      if (r.disabled === true && r.disabledReason === "disputed") r.disabled = true;
      else disableFor(r, "fraud-warning");
      if (!r.refundRequest && !r.fraudReview) r.fraudReview = { pi: paymentIntent, at: now(), state: "owed" };
      log(`[credits] key ${r.keyId} frozen (fraud-warning, ${paymentIntent})`);
      return { rec: r, result: { keyId: r.keyId, review: r.fraudReview ? { ...r.fraudReview } : null } };
    });
    if (!first) return { status: "unknown" };
    const review = first.review;
    if (!review || review.state !== "owed" || review.pi !== paymentIntent) return { status: "frozen", keyId: first.keyId };
    if (cardCasePath(caseType) !== "automatic" || !efwAutoRefund()) return { status: "frozen", keyId: first.keyId, owed: true };
    const rec = await readRec(at);
    if (!rec) return { status: "unknown" };
    if (inFlight(rec)) return { status: "in_flight", keyId: rec.keyId };
    const plan = refundPlan(rec);
    if (plan.cents === 0) { await setReview(at, { state: "nothing", decidedAt: now() }); return { status: "nothing_to_refund", keyId: rec.keyId }; }
    // Without review, only the warned payment's own card charge is ever refunded.
    if (plan.parts.some((p) => p.pi !== paymentIntent)) { log(`[credits] key ${rec.keyId}: fraud-warning refund spans other payments; owed for approval`); return { status: "frozen", keyId: rec.keyId, owed: true }; }
    // The day's automatic total, shared across servers.
    const day = `d${new Date(now()).toISOString().slice(0, 10)}`;
    const add = await shared.counterAdd("credits-efw-auto", day, plan.cents, 2 * DAY_MS, { now: now() });
    if (!add?.ok || Number(add.value) > efwDayMaxCents()) {
      if (add?.ok) await shared.counterAdd("credits-efw-auto", day, -plan.cents, 2 * DAY_MS, { now: now() });
      log(`[credits] key ${rec.keyId}: fraud-warning refund over the automatic day total; owed for approval`);
      return { status: "frozen", keyId: rec.keyId, owed: true };
    }
    let r;
    try { r = await requestRefundOf(at); }
    catch (e) { await shared.counterAdd("credits-efw-auto", day, -plan.cents, 2 * DAY_MS, { now: now() }); throw e; }
    if (r.status === "in_flight") { await shared.counterAdd("credits-efw-auto", day, -plan.cents, 2 * DAY_MS, { now: now() }); return r; }
    // Only a refund that was sent (refunded, or pending at the card network)
    // counts against the day and closes the review. Any other answer sent
    // nothing: the day total goes back and the review stays open (or waits on
    // the dispute, which decides what goes back).
    // A part held for the operator's approval (paid in stablecoins) was not sent either.
    if ((r.status !== "refunded" && r.status !== "pending") || r.awaitingApproval === true) {
      await shared.counterAdd("credits-efw-auto", day, -plan.cents, 2 * DAY_MS, { now: now() });
      // Held as blocked property (a listed wallet): decided, nothing sent.
      if (r.status === "blocked") { await setReview(at, { state: "blocked", decidedAt: now() }); return { ...r }; }
      if (r.status === "disputed") await setReview(at, { state: "disputed" });
      else if (r.status === "nothing_to_refund") await setReview(at, { state: "nothing", decidedAt: now() });
      log(`[credits] key ${rec.keyId}: fraud-warning refund not sent (${r.status}); ${r.status === "disputed" ? "the dispute decides it" : "owed for approval"}`);
      return { status: r.status, keyId: rec.keyId, ...(r.status === "nothing_to_refund" ? {} : { owed: true }) };
    }
    await setReview(at, { state: "sent-on-warning", cents: plan.cents, decidedAt: now() });
    log(`[credits] key ${rec.keyId}: fraud-warning refund of $${(plan.cents / 100).toFixed(2)} sent to ${paymentIntent} (${r.status})`);
    return { ...r, auto: true };
  }
  /** Operator: approve the refund a fraud review holds, by key id (the same
   *  refund on request every other path uses). The card shares are sent as
   *  before. `live`: a share paid in stablecoins is sent only with it (the
   *  route's `live: true`, like the two approval routes); without it that
   *  share is held as waiting for approval, nothing of it is sent, and the
   *  review stays owed until an approval with `live` sends it. */
  async function approveFraudRefund(keyId, { live = false } = {}) {
    const hit = (await keysByKeyId(String(keyId || ""))).find((x) => x.rec?.fraudReview?.state === "owed");
    if (!hit) return { status: "unknown" };
    const r = await requestRefundOf(hit.hash, { approved: live === true });
    // Only a refund actually sent closes the review; an open dispute holds it
    // (the dispute's close makes it owed again), and anything else leaves it
    // owed, a share still waiting for approval among them.
    if ((r.status === "refunded" || r.status === "pending") && r.awaitingApproval !== true) await setReview(hit.hash, { state: "approved", decidedAt: now() });
    else if (r.status === "blocked") await setReview(hit.hash, { state: "blocked", decidedAt: now() });
    else if (r.status === "disputed") await setReview(hit.hash, { state: "disputed" });
    else if (r.status === "nothing_to_refund") await setReview(hit.hash, { state: "nothing", decidedAt: now() });
    return r;
  }
  /** Operator view: every key a fraud warning froze, and what became of its balance. */
  async function fraudReviews() {
    return (await allKeysLite()).filter(({ rec }) => rec?.fraudReview).map(({ rec }) => ({ keyId: rec.keyId, state: rec.fraudReview.state, cents: rec.fraudReview.cents ?? null, at: new Date(Number(rec.fraudReview.at) || 0).toISOString(), balanceUsd: microToUsd(rec.balanceMicro) }));
  }
  /** Disable a key presented in full, without spending it. The same answer for
   *  any key, live or not: nothing says whether the key existed. */
  const REVOKED = { status: "received", message: "If this is a live credits key, it is now disabled and cannot be spent. Its unspent balance stays refundable to the payment method that bought it, from the balance page." };
  // A top-up paid from a wallet is being confirmed on the key: revoking now
  // would turn a payment already on its way into one repaid by hand, so the
  // request waits (in_flight) and is sent again. Only a reservation younger
  // than REVOKE_WAIT_MS holds it: a holder is never kept from revoking a key
  // by a purchase that stopped moving.
  const REVOKE_WAIT_MS = 10 * 60_000;
  const topupSettling = (rec) => Object.values(pendingLoadsOf(rec)).some((r) => now() - (Number(r?.at) || 0) < REVOKE_WAIT_MS);
  // A revoke that had to wait holds NEW top-ups off the key for this long
  // (purchaseTargetRefusal reads `noTopupUntil`; the top-up already settling
  // goes on). So the wait is bounded by the one reservation that stood when
  // the revoke was asked: whoever holds a leaked key cannot put a revoke off
  // by starting one top-up after another. Longer than REVOKE_WAIT_MS, so the
  // request sent again finds no reservation young enough to hold it.
  const REVOKE_HOLD_MS = 15 * 60_000;
  const holdTopupsForRevoke = (rec) => { rec.noTopupUntil = now() + REVOKE_HOLD_MS; return rec; };
  const topupsHeldOff = (rec) => Number(rec?.noTopupUntil) > now();
  const REVOKE_WAITS = { status: "in_flight", message: "A top-up of this key is being confirmed. The key is not disabled yet, and no new top-up of it starts meanwhile; send the request again in a minute." };
  // A revoked key ends what was made from it (the connector's grants, through
  // onRevoked), on every revocation of it, so a hook that failed once is run
  // again by the next. A hook's failure never changes the answer.
  const combinedIdsOf = (rec) => (Array.isArray(rec?.combinedFrom) ? rec.combinedFrom.map((c) => c.keyId) : []);
  const afterRevoke = async (keyId) => {
    if (!keyId || typeof onRevoked !== "function") return;
    let ids = [keyId];
    try { ids = [keyId, ...combinedIdsOf((await keysByKeyId(keyId))[0]?.rec)]; } catch { /* its own at least */ }
    for (const id of ids) try { await onRevoked({ keyId: id }); } catch (e) { log(`[credits] key ${keyId} revoked, its grants were not ended: ${String(e?.message || e).slice(0, 160)}`); }
  };
  async function revokeByKey(keyString) {
    if (typeof keyString === "string" && KEY_RE.test(keyString)) {
      let revokedId = null, waiting = false;
      await mutate(hashKey(keyString), (r) => {
        revokedId = r && r.keyId ? r.keyId : null;
        // A combined key stopped already, and the apps that paid from it pay
        // from the kept balance: only that balance's key ends them.
        if (!r || r.combinedInto) { revokedId = null; return { result: null }; }
        if (topupSettling(r)) { waiting = true; revokedId = null; return { rec: holdTopupsForRevoke(r), result: null }; }
        // Revocation is its own mark: a freeze with another cause (a refund,
        // a fraud warning) may name the key's state, never undo this.
        const first = !r.revokedAt;
        if (first) r.revokedAt = isoNow();
        if (r.disabled && CAUSE_RANK[r.disabledReason] >= CAUSE_RANK.revoked) return first ? { rec: r, result: true } : { result: null };
        disableFor(r, "revoked");
        delete r.approvals; // a revoked key runs nothing a yes was given for
        note(r, { k: "revoked" });
        log(`[credits] key ${r.keyId} revoked by key`);
        return { rec: r, result: true };
      });
      if (waiting) return { ...REVOKE_WAITS };
      await afterRevoke(revokedId);
    }
    return { ...REVOKED };
  }
  /** The holder revokes a balance's key from the balance page. */
  async function revokeFor(keyId, email) {
    const hit = await ownedRec(keyId, email);
    if (!hit) return { status: "unknown" };
    let waiting = false, into = hit.rec.combinedInto || null;
    if (!into) await mutate(hit.hash, (r) => {
      if (!r || !recHasEmail(r, emailKeyOf(email))) return { result: null };
      if (r.combinedInto) { into = r.combinedInto; return { result: null }; }
      if (topupSettling(r)) { waiting = true; return { rec: holdTopupsForRevoke(r), result: null }; }
      const first = !r.revokedAt;
      if (first) r.revokedAt = isoNow();
      if (r.disabled && CAUSE_RANK[r.disabledReason] >= CAUSE_RANK.revoked) return first ? { rec: r, result: true } : { result: null };
      disableFor(r, "revoked"); delete r.approvals; note(r, { k: "revoked" });
      return { rec: r, result: true };
    });
    // Its key stopped already; the money and the apps are on the kept balance, whose key the holder revokes by its own id.
    if (into) return { status: "combined", keyId, combinedInto: (await liveKeyById(keyId))?.keyId || into.keyId };
    if (waiting) return { status: "in_flight", keyId };
    await afterRevoke(keyId);
    return { status: "revoked", keyId };
  }
  /** The holder's limits on one balance: a most per UTC day and a most per
   *  call, in USD (0 or null clears one), and the tool categories the key may
   *  not buy (`blockedCategories`: a list replaces the rule, an empty one
   *  clears it, and a call that names none leaves it as it was). The caller
   *  has checked each category against the catalog's own. Answers the limits as set. */
  async function setLimits(keyId, email, { dailyUsd = null, perCallUsd = null, blockedCategories = undefined, askAboveUsd = undefined } = {}) {
    const hit = await ownedRec(keyId, email);
    if (!hit) return { status: "unknown" };
    const toMicro = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(usdToMicro(n), creditsBalanceMaxCents() * 10_000) : 0; };
    const limits = { dailyMicro: toMicro(dailyUsd), perCallMicro: toMicro(perCallUsd) };
    const named = Array.isArray(blockedCategories) ? cleanBlocked(blockedCategories) : null;
    const blocked = await mutate(hit.hash, (r) => {
      if (!r || !recHasEmail(r, emailKeyOf(email))) return { result: null };
      const keep = named || blockedOf(r);
      // "Ask me above" (src/credits-approvals.js): left out, it stays as it is;
      // a changed amount ends every request asked under the old one.
      const was = Number(r.limits?.askAboveMicro) || 0;
      const ask = askAboveUsd === undefined ? was : toMicro(askAboveUsd);
      if (ask !== was) delete r.approvals;
      r.limits = { ...limits, ...(keep.length ? { blocked: keep } : {}), ...(ask > 0 ? { askAboveMicro: ask } : {}) };
      return { rec: r, result: { keep, ask } };
    });
    return { status: "set", keyId, limits: { dailyUsd: microToUsd(limits.dailyMicro) || null, perCallUsd: microToUsd(limits.perCallMicro) || null, ...(blocked?.keep?.length ? { blockedCategories: blocked.keep } : {}), ...(blocked?.ask > 0 ? { askAboveUsd: microToUsd(blocked.ask) } : {}) } };
  }
  /** The holder's answer to a call that waits ("Ask me above"): approve or
   *  decline one request on a balance of their own. { status }: approved (with
   *  `useBy`), denied, gone (ended, answered already, or asked under another
   *  amount or key) or unknown (no such balance on this account). */
  async function decideApproval(keyId, email, approvalId, approve) {
    const hit = await ownedRec(keyId, email);
    if (!hit || !APPROVAL_ID_RE.test(String(approvalId || ""))) return { status: hit ? "gone" : "unknown" };
    const r = await mutate(hit.hash, (rec) => {
      if (!rec || !recHasEmail(rec, emailKeyOf(email))) return { result: { status: "unknown" } };
      return decideApprovalOn(rec, approvalId, approve === true, now());
    });
    return r.status === "approved" ? { status: "approved", keyId, approvalId, useBy: new Date(r.useBy).toISOString() } : { ...r, keyId, approvalId };
  }
  /** Ended approval entries dropped from every record that holds one (the daily retention pass). */
  // `keys`: a read of every record the caller already holds (the retention
  // pass), so one read serves both; each change is made on the record as it
  // is then, under its lock.
  async function pruneApprovals({ now: t = now(), keys = null } = {}) {
    let pruned = 0;
    for (const { hash, rec } of keys || await allKeys()) {
      if (!hasEndedApprovals(rec, t)) continue;
      const did = await mutate(hash, (r) => {
        if (!hasEndedApprovals(r, t)) return { result: false };
        const left = liveApprovals(r.approvals, t);
        if (Object.keys(left).length) r.approvals = left; else delete r.approvals;
        return { rec: r, result: true };
      });
      if (did) pruned++;
    }
    return { pruned };
  }

  async function ownedRec(keyId, email) {
    const e = emailKeyOf(email);
    const hit = e ? (await keysByKeyId(keyId)).find((x) => recHasEmail(x.rec, e)) : null;
    return hit || null;
  }
  /** One balance's history (newest first), its totals by tool and what is held now; null when the email does not hold it. */
  async function historyFor(keyId, email) {
    const hit = await ownedRec(keyId, email);
    if (!hit) return null;
    const rec = hit.rec;
    const rows = (Array.isArray(rec.history) ? rec.history : []).slice().reverse().map((h) => ({ at: new Date(Number(h.t) || 0).toISOString(), type: String(h.k || ""), tool: h.slug ?? null, amountUsd: microToUsd(Number(h.m) || 0) }));
    const holds = Object.values(rec.holds || {}).map((h) => ({ at: new Date(Number(h.at) || 0).toISOString(), type: "hold", tool: h?.s?.slug ?? null, amountUsd: microToUsd(Number(h.m) || 0) }));
    // A hold the record keeps no entry for (the file backend) still shows as one line.
    const untracked = (Number(rec.heldMicro) || 0) - Object.values(rec.holds || {}).reduce((a, h) => a + (Number(h?.m) || 0), 0);
    if (untracked > 0) holds.push({ at: rec.lastUsedAt || rec.createdAt, type: "hold", tool: null, amountUsd: microToUsd(untracked) });
    const byTool = Object.entries(rec.byTool || {}).map(([tool, v]) => ({ tool, calls: Number(v?.n) || 0, spentUsd: microToUsd(Number(v?.m) || 0) })).sort((a, b) => b.spentUsd - a.spentUsd || a.tool.localeCompare(b.tool));
    const rr = rec.refundRequest;
    return { keyId: rec.keyId, balance: balanceOf(rec), today: todayOf(rec, now()), holds, rows, byTool, historyFrom: rows.length >= HISTORY_MAX ? rows[rows.length - 1].at : null, ...(rr ? { refund: { state: rr.state === "done" ? "refunded" : "pending", amountUsd: (Number(rr.cents) || 0) / 100, requestedAt: new Date(Number(rr.at) || 0).toISOString() } } : {}) };
  }
  /** The holder's spend view for a key presented as itself (GET /api/credits/spend):
   *  the balance, today against the limits and when they reset, the newest
   *  `limit` entries (holds first) and each connector grant's day on this key.
   *  `grantsOf(keyId)` names the grants bound to the key id (src/mcp-oauth.js
   *  grantsForKey: { id, app, capUsd, createdAt, lastUsedAt }); the grant id
   *  is not answered. Only this key's own record is read; null for a key that
   *  is not one. */
  async function spendView(keyString, { limit = 50, grantsOf = null } = {}) {
    if (typeof keyString !== "string" || !KEY_RE.test(keyString)) return null;
    const rec = await readRec(hashKey(keyString));
    // A revoked key reads nothing here: the holder revoked it because it may
    // have leaked, so its history, holds and connected apps stay closed to it.
    if (!rec || !rec.keyId || rec.revokedAt || (rec.disabled && rec.disabledReason === "revoked")) return null;
    const t = now();
    const n = Math.max(1, Math.min(HISTORY_MAX, Math.floor(Number(limit)) || 50));
    const history = Array.isArray(rec.history) ? rec.history : [];
    const rows = history.slice(-n).reverse().map((h) => ({ at: new Date(Number(h.t) || 0).toISOString(), type: String(h.k || ""), tool: h.slug ?? null, amountUsd: microToUsd(Number(h.m) || 0) }));
    const holds = Object.values(rec.holds || {}).map((h) => ({ at: new Date(Number(h.at) || 0).toISOString(), type: "hold", tool: h?.s?.slug ?? null, amountUsd: microToUsd(Number(h.m) || 0) }));
    const grants = [];
    if (typeof grantsOf === "function" && !rec.combinedInto) for (const id of [rec.keyId, ...combinedIdsOf(rec)]) pushAll(grants, (await Promise.resolve(grantsOf(id)).catch(() => [])) || []);
    const apps = (Array.isArray(grants) ? grants : []).map((g) => {
      const d = grantDayOf(rec, g.id, t);
      const capMicro = usdToMicro(Number(g.capUsd) || 0);
      return { app: String(g.app || ""), capUsd: microToUsd(capMicro), spentTodayUsd: d.spentTodayUsd, heldUsd: d.heldUsd, leftTodayUsd: microToUsd(Math.max(0, capMicro - usdToMicro(d.spentTodayUsd) - usdToMicro(d.heldUsd))), resetsAt: d.resetsAt, connectedAt: g.createdAt || null, lastUsedAt: g.lastUsedAt || null };
    });
    return { keyId: rec.keyId, balance: balanceOf(rec), today: todayOf(rec, t), holds, rows, more: history.length > n, apps };
  }
  /** The refund on request for a balance the signed-in email holds (the same path as presenting the key). */
  async function requestRefundFor(keyId, email) {
    const hit = await ownedRec(keyId, email);
    return hit ? refundMailed(hit.hash, await requestRefundOf(hit.hash, { mail: true })) : { status: "unknown" };
  }
  /** Turn the low-balance notice off (or on) for a balance; by key id. */
  async function setLowNotice(keyId, on) {
    const live = await liveKeyById(keyId);
    if (!live) return false;
    return !!(await mutate(live.hash, (rec) => {
      if (!rec || rec.keyId !== live.keyId) return { result: false };
      if (on) delete rec.lowNoticeOff; else rec.lowNoticeOff = new Date(now()).toISOString();
      return { rec, result: true };
    }));
  }
  // LOST KEY. A new key for a balance the signed-in email holds: the record
  // moves to the new key's hash in one step under its lock (the key id, the
  // balance and the history stay), so the old key stops working at once. A
  // balance with a call in flight answers in_flight and moves nothing. The new
  // key is answered once and never stored.
  async function issueNewKey(keyId, email) {
    const hit = await ownedRec(keyId, email);
    if (!hit) return { status: "unknown" };
    const key = newKeyString();
    const next = hashKey(key);
    const move = (rec) => {
      if (!rec || rec.keyId !== keyId || !recHasEmail(rec, emailKeyOf(email))) return { status: "unknown" };
      if (rec.combinedInto) return { status: "combined", into: rec.combinedInto.keyId };
      if (inFlight(rec)) return { status: "in_flight" };
      const out = { ...rec, rotatedAt: new Date(now()).toISOString() };
      delete out.holds; delete out.settledHolds; delete out.keyMailOwed; delete out.keyMailRefused;
      delete out.approvals; // asked under the old key: none carries over to the new one
      note(out, { k: "key" });
      return { status: "ok", rec: out };
    };
    let r;
    if (usePg) {
      await readyP();
      r = await withStateTx(async (c) => {
        const cur = await c.query(`SELECT body FROM ${RT()} WHERE collection = $1 AND id = $2 FOR UPDATE`, [COLL, recId(hit.hash)]);
        const m = move(cur.rows[0]?.body ?? null);
        if (m.status !== "ok") return m;
        await c.query(`INSERT INTO ${RT()} (collection, id, body) VALUES ($1, $2, $3::jsonb)`, [COLL, recId(next), JSON.stringify(m.rec)]);
        await c.query(`DELETE FROM ${RT()} WHERE collection = $1 AND id = $2`, [COLL, recId(hit.hash)]);
        // The claim index follows the record, so a purchase's thanks page still finds it.
        for (const sid of Array.isArray(m.rec.sessions) ? m.rec.sessions : []) {
          await c.query(`UPDATE ${RT()} SET body = body || jsonb_build_object($2::text, $3::text), updated_at = now() WHERE collection = $1 AND id = '_sessions' AND body->>$2::text = $4`, [COLL, String(sid), next, hit.hash]);
        }
        return m;
      });
      if (r.status === "ok") { through(recPath(next), r.rec); try { if (existsSync(recPath(hit.hash))) unlinkSync(recPath(hit.hash)); } catch { /* the row is the record */ } }
    } else {
      // Decided on the old key's file under its lock: the new file is written
      // and the old one removed before any other writer can read it again.
      // A new file that cannot be written throws before the old one is removed.
      r = lockedRecord(hit.hash, (cur, _write, stillHeld) => {
        const m = move(cur);
        if (m.status !== "ok") return m;
        stillHeld();
        privateWriteAtomic(recPath(next), JSON.stringify(m.rec));
        cache.set(next, m.rec); idxPut(next, m.rec);
        cache.delete(hit.hash); idxForget(hit.hash); try { unlinkSync(recPath(hit.hash)); } catch { /* gone already */ }
        return m;
      });
      if (r.status === "ok") {
        const sids = Array.isArray(r.rec.sessions) ? r.rec.sessions : [];
        await updateJsonIndex(SESSIONS, (idx) => {
          let write = false;
          for (const sid of sids) if (idx[sid] === hit.hash) { idx[sid] = next; write = true; }
          return { write };
        }).catch((e) => log(`[credits] key ${keyId}: the claim index could not follow the new key (${String(e?.message || e).slice(0, 80)})`));
      }
    }
    if (r.status !== "ok") return r.status === "combined" ? r : { status: r.status };
    log(`[credits] key ${keyId}: a new key was issued from the balance page; the old key no longer works`);
    try { onNewKey?.({ keyId, email: r.rec.email }); } catch { /* a notice never breaks the move */ }
    return { status: "issued", key, keyId, balanceUsd: microToUsd(r.rec.balanceMicro) };
  }
  // COMBINE TWO BALANCES of one signed-in email (src/credits-combine.js):
  // the money, payments and figures of `moveId` move to `keepId`, whose key,
  // limits and settings stay; the other key stops. Both records are locked in
  // one order (by hash) and written together, so a debit, a refund or a second
  // combine lands wholly before it or wholly after. Asked again once done, it
  // answers done and moves nothing. Nothing is a sale, a refund or a load: no
  // accounting hook runs. `plan` answers what would happen and writes nothing.
  // Answers { status: "combined" | "ready", ... } or the refusal's status.
  const combineRefusal = (k, m, at) => {
    if (k.disabled || m.disabled) return { status: "closed" };
    if (isStarterRec(k) || isStarterRec(m)) return { status: "starter" };
    if (inFlight(k) || inFlight(m)) return { status: "in_flight" };
    if (topupsHeldOff(k) || topupsHeldOff(m)) return { status: "in_flight" };
    // A finished refund that left wallet-bought credit on the kept balance is
    // closed business; one on the balance that would close can still be told
    // of by the payment provider under its own key id.
    if ((k.refundRequest && !partialDone(k.refundRequest) && k.refundRequest.state !== "returned") || m.refundRequest) return { status: "refund" };
    if ([k, m].some((r) => Object.keys(r.unreadRefunds || {}).length || handOwedOf(r).length)) return { status: "refund" };
    if ([k, m].some((r) => disputeHolds(r) || r.fraudReview?.state === "owed" || r.fraudReview?.state === "disputed")) return { status: "disputed" };
    if ([k, m].some((r) => outstandingCampaigns(r).length)) return { status: "campaign" };
    if ([k, m].some((r) => creditListedForReport(r, at))) return { status: "listed" };
    if (buyerUseOf(k) !== buyerUseOf(m)) return { status: "use" };
    const tax = taxMismatch(k, m);
    if (tax) return { status: "tax", why: tax };
    const sum = n0(k.balanceMicro) + n0(m.balanceMicro), cap = creditsBalanceMaxCents() * 10_000;
    if (sum > cap) return { status: "over_cap", sumUsd: microToUsd(sum), capUsd: cap / 1e6 };
    return null;
  };
  const n0 = (v) => Number(v) || 0;
  // Test seam: throws after the named file write, as a crash there would leave it.
  let combineCrashAt = null;
  async function combineBalances(keepId, moveId, email, { plan = false } = {}) {
    const e = emailKeyOf(email);
    if (keepId === moveId) return { status: "same" };
    const [k0, m0] = [await ownedRec(keepId, email), await ownedRec(moveId, email)];
    if (!k0 || !m0) return { status: "unknown" };
    const done = (k, m) => ({ status: "combined", keepId, moveId, movedUsd: microToUsd(m.combinedInto.micro), balanceUsd: microToUsd(k.balanceMicro), finalUsd: microToUsd(walletFinalMicro(k)) });
    // `k` and `m` as locked. Decided once, for both stores.
    const decide = (k, m) => {
      if (!k || !m || k.keyId !== keepId || m.keyId !== moveId || !recHasEmail(k, e) || !recHasEmail(m, e)) return { result: { status: "in_flight" } };
      if (m.combinedInto?.keyId === keepId) return { result: { ...done(k, m), already: true } };
      const at = now(), no = combineRefusal(k, m, at);
      if (no) return { result: no };
      const next = combineRecords(k, m, { at, paymentsOf, disputesOf, note });
      // Requests that wait for a yes end with a combine, on both balances.
      if (!plan) { delete next.kept.approvals; delete next.moved.approvals; }
      if (n0(next.kept.balanceMicro) >= lowLineOf(next.kept)) delete next.kept.lowNoticeAt;
      if (plan) return { result: { status: "ready", keepId, moveId, movedUsd: microToUsd(n0(m.balanceMicro)), balanceUsd: microToUsd(next.kept.balanceMicro), finalUsd: microToUsd(walletFinalMicro(next.kept)) } };
      return { ...next, result: done(next.kept, next.moved) };
    };
    const sids = Array.isArray(m0.rec.sessions) ? m0.rec.sessions : [];
    let out;
    if (usePg) {
      out = await withStateTx(async (c) => {
        const at = {};
        for (const hash of [k0.hash, m0.hash].sort()) at[hash] = (await c.query(`SELECT body FROM ${RT()} WHERE collection = $1 AND id = $2 FOR UPDATE`, [COLL, recId(hash)])).rows[0]?.body ?? null;
        const d = decide(at[k0.hash], at[m0.hash]);
        if (!d.kept) return d;
        for (const [hash, rec] of [[k0.hash, d.kept], [m0.hash, d.moved]]) await c.query(`UPDATE ${RT()} SET body = $3::jsonb, updated_at = now() WHERE collection = $1 AND id = $2`, [COLL, recId(hash), JSON.stringify(rec)]);
        for (const sid of at[m0.hash].sessions || []) await c.query(`UPDATE ${RT()} SET body = body || jsonb_build_object($2::text, $3::text), updated_at = now() WHERE collection = $1 AND id = '_sessions' AND body->>$2::text = $4`, [COLL, String(sid), k0.hash, m0.hash]);
        return d;
      });
      // The closed record first: a mirror cut short never shows the money twice.
      if (out.kept) { through(recPath(m0.hash), out.moved); through(recPath(k0.hash), out.kept); }
    } else {
      const [first, second] = [k0.hash, m0.hash].sort();
      out = lockedRecord(first, (a, writeA) => lockedRecord(second, (b, writeB) => {
        const keptFirst = first === k0.hash, [k, m] = keptFirst ? [a, b] : [b, a], [writeK, writeM] = keptFirst ? [writeA, writeB] : [writeB, writeA];
        const d = decide(k, m);
        if (!d.kept) return d;
        const id = randomBytes(8).toString("hex");
        const step = (name) => { if (combineCrashAt === name) { combineCrashAt = null; cache.clear(); throw new Error(`injected stop after ${name}`); } };
        writeK({ ...k, combineIn: { id, from: m0.hash, fromId: moveId } }); step("marked");
        try { writeM({ ...d.moved, combineOut: { id, to: k0.hash, kept: d.kept } }); } catch (err) { try { writeK(k); } catch { /* the mark is dropped by its next lock */ } throw err; }
        step("moved");
        writeK(d.kept); step("kept");
        try { writeM(d.moved); } catch { /* the copy is dropped at the next start */ }
        return d;
      }));
    }
    if (!out.kept) return out.result;
    if (!usePg && sids.length) {
      await updateJsonIndex(SESSIONS, (idx) => {
        let write = false;
        for (const sid of sids) if (idx[sid] === m0.hash) { idx[sid] = k0.hash; write = true; }
        return { write };
      }).catch((err) => log(`[credits] key ${moveId}: the claim index could not follow its balance (${String(err?.message || err).slice(0, 80)}); it is read through the closed record`));
    } else if (usePg && sids.length) await throughIndex(Object.fromEntries(sids.map((sid) => [sid, k0.hash])));
    log(`[credits] key ${moveId}: its balance was combined into key ${keepId} from the balance page; the old key no longer works`);
    try { onCombined?.({ keepId, moveId, email: out.kept.email, movedUsd: out.result.movedUsd, balanceUsd: out.result.balanceUsd, finalUsd: out.result.finalUsd }); } catch { /* a notice never undoes the move */ }
    return out.result;
  }
  // A STARTER BALANCE (src/credits-starter.js): a new key of its own, bound to
  // the email, holding promotional credit only. The caller has decided the
  // grant (one per mailbox, address and network, the service's day total);
  // this only writes the record, once. Its key string is never shown here:
  // an app connected to it pays by key id, and the holder can issue a key
  // from the balance page. Nothing about it is a sale: no payment, no
  // session, no onLoad, and its debits book nothing (bookDebit).
  async function issueStarter({ email, cents }) {
    const e = emailKeyOf(email);
    const c = Math.round(Number(cents));
    if (!e || !/^[^@\s]+@[^@\s]+$/.test(e) || !(c > 0) || c > 100) return { status: "invalid" };
    const key = newKeyString();
    const hash = hashKey(key);
    const keyId = hash.slice(0, 12);
    const at = now();
    const micro = c * 10_000;
    const rec = { keyId, balanceMicro: micro, loadedMicro: 0, spentMicro: 0, calls: 0, createdAt: new Date(at).toISOString(), email: e, ...(emailDigestOf(e) ? { emailDigest: emailDigestOf(e) } : {}), billing: null, consent: { use: null, terms: creditsTermsVersion() }, taxIds: [], sessions: [], paymentIntents: [], starter: { micro, at: new Date(at).toISOString() }, pack: "starter", lastUsedAt: null };
    note(rec, { k: "starter", m: micro });
    if (usePg) {
      await readyP();
      await pgPutIfAbsent(recId(hash), rec);
      through(recPath(hash), rec);
    } else {
      lockedRecord(hash, (_cur, write) => write(rec)); // a record that cannot be written throws: nothing is given
    }
    log(`[credits] starter balance ${keyId} given ($${(c / 100).toFixed(2)} promotional credit)`);
    return { status: "issued", keyId, balanceUsd: microToUsd(micro) };
  }
  // Whether a key id is switched off (any cause), read from the store by its
  // index: { found, disabled, reason }. The child-safety operator view reads it.
  async function keyDisabledById(keyId) {
    const hit = await liveKeyById(keyId);
    return hit ? { found: true, disabled: hit.rec.disabled === true, reason: hit.rec.disabled ? hit.rec.disabledReason || null : null } : { found: false, disabled: false, reason: null };
  }
  // Whether a key id has spent anything (a debit landed on it), read from the
  // store by its index; false for an unknown id. The blocking-domains record
  // counts only such keys (src/blocking-domains.js).
  async function keyHasSpent(keyId) {
    if (typeof keyId !== "string" || !keyId) return false;
    const hit = await liveKeyById(keyId);
    return Boolean(hit && (Number(hit.rec?.spentMicro) || 0) > 0);
  }
  // Whether a key id has paid for a call from credits bought here: a debit
  // landed on it, it is no starter balance (promotional credit nobody paid
  // for) and it is not turned off. False for an unknown id. The request
  // board's test of a poster (src/request-board-routes.js).
  async function keyPaidBefore(keyId) {
    if (typeof keyId !== "string" || !keyId) return false;
    const hit = await liveKeyById(keyId);
    return Boolean(hit && !hit.rec?.disabled && !isStarterRec(hit.rec) && (Number(hit.rec?.spentMicro) || 0) > 0);
  }
  /** When a live, bought key's record was made (its first payment here), in ms, or null. The request board reads it to tell a key with a paying history from one made for the job (src/request-board.js noteRouterBuy). */
  async function keyCreatedAt(keyId) {
    if (typeof keyId !== "string" || !keyId) return null;
    const hit = await liveKeyById(keyId);
    const t = Date.parse(hit?.rec?.createdAt || "");
    return hit && !hit.rec.disabled && !isStarterRec(hit.rec) && Number.isFinite(t) ? t : null;
  }
  function balanceById(keyId) {
    const pick = (xs) => { const hit = xs.find((x) => x.rec && x.rec.keyId === keyId); return hit ? microToUsd(hit.rec.balanceMicro) : null; };
    return usePg ? allKeys().then(pick) : pick(allKeys());
  }
  // ---- retention (RETENTION above; the daily pass in src/ledger-retention.js)
  // A record with money still on it, or a refund or dispute not yet decided.
  const moneyOpen = (rec) => (Number(rec.balanceMicro) || 0) > 0 || (Number(rec.heldMicro) || 0) > 0
    || Object.keys(rec.holds || {}).length > 0 || Object.keys(pendingLoadsOf(rec)).length > 0
    || (rec.refundRequest && rec.refundRequest.state !== "done" && rec.refundRequest.state !== "returned")
    || rec.fraudReview?.state === "owed" || rec.fraudReview?.state === "disputed"
    || disputeHolds(rec);
  function retentionVerdict(rec, t) {
    if (!rec || typeof rec !== "object" || moneyOpen(rec)) return null;
    const last = creditRecordLastActivity(rec);
    if (!last) return null;
    const remitAt = Math.max(0, maxOf((Array.isArray(rec.remitted) ? rec.remitted.map((r) => msOf(r?.at)) : [])));
    if (last <= yearsBack(t, CREDITS_STUB_YEARS) && remitAt <= yearsBack(t, CREDITS_REMIT_KEEP_YEARS)) return "delete";
    // A remitted balance keeps its owner's identity (email and digest) on the
    // record until CREDITS_REMIT_KEEP_YEARS after the report: the state can
    // ask about it for that long.
    if (!rec.reducedAt && last <= yearsBack(t, CREDITS_REDUCE_YEARS) && remitAt <= yearsBack(t, CREDITS_REMIT_KEEP_YEARS)) return "reduce";
    return null;
  }
  // One record decided again under its lock: reduced, deleted, or left.
  async function retireOne(hash, t) {
    if (usePg) {
      const out = await withStateTx(async (c) => {
        const r = await c.query(`SELECT body FROM ${RT()} WHERE collection = $1 AND id = $2 FOR UPDATE`, [COLL, recId(hash)]);
        const rec = r.rows[0]?.body ?? null;
        const v = retentionVerdict(rec, t);
        if (v === "delete") { await c.query(`DELETE FROM ${RT()} WHERE collection = $1 AND id = $2`, [COLL, recId(hash)]); return { v }; }
        if (v === "reduce") { const next = reducedCreditRecord(rec, t, creditRecordLastActivity(rec)); await c.query(`UPDATE ${RT()} SET body = $3::jsonb, updated_at = now() WHERE collection = $1 AND id = $2`, [COLL, recId(hash), JSON.stringify(next)]); return { v, next }; }
        return { v: null };
      });
      if (out.v === "delete" && existsSync(recPath(hash))) { try { unlinkSync(recPath(hash)); } catch { /* the row is the record */ } }
      if (out.v === "reduce") through(recPath(hash), out.next);
      return out.v;
    }
    const v = lockedRecord(hash, (rec, write, stillHeld) => {
      const verdict = retentionVerdict(rec, t);
      if (verdict === "delete") { stillHeld(); unlinkSync(recPath(hash)); }
      else if (verdict === "reduce") write(reducedCreditRecord(rec, t, creditRecordLastActivity(rec)));
      return verdict;
    });
    if (v === "delete") { cache.delete(hash); idxPut(hash, null); }
    return v;
  }
  /** The retention pass: { due, reduced, removed } (`apply: false` counts only). */
  async function pruneRetention({ now: t = now(), apply = true } = {}) {
    let due = 0, reduced = 0, removed = 0;
    // One read of the records serves the approvals prune and the retention verdicts.
    const keys = await allKeys();
    if (apply) await pruneApprovals({ now: t, keys }).catch((e) => log(`[credits] approval prune failed: ${String(e?.message || e).slice(0, 120)}`));
    for (const { hash, rec } of keys) {
      if (!retentionVerdict(rec, t)) continue;
      due++;
      if (!apply) continue;
      const v = await retireOne(hash, t);
      if (v === "reduce") reduced++;
      else if (v === "delete") removed++;
    }
    return { due, reduced, removed };
  }


  // ---- top-ups paid from a wallet (src/credits-purchase.js) ----------------
  // An agent holding a key adds one fixed pack to it, paid in stablecoins on
  // Tempo. Everything that can refuse is decided here BEFORE any payment, so
  // none of it makes a refund: the key must be one a card top-up would take
  // (enabled, no refund asked, not frozen or disputed, not a starter balance),
  // bought for business use, billed somewhere this route serves, and its
  // holder must have accepted the terms version that covers the route; the
  // pack must fit under the cap with every reservation counted, and under the
  // daily limit with the paying wallet matched across keys. The credits are
  // reserved on the key first (pendingLoads), so two purchases cannot both
  // fit one room, and are added only by loadPaid, once.
  const purchaseRefusal = (http, code, message, extra = {}) => ({ ok: false, http, code, message, ...extra });
  // Billed in New York, by any of the ways a billing record can say so: the
  // state as a code or spelled out (a checkout stores what the buyer's
  // payment method gave), or a ZIP code the state's ranges hold. Either one
  // saying New York is enough: where they disagree the key is not served here.
  const NY_NAMES = new Set(["NY", "NYS", "NEWYORK", "NEWYORKSTATE", "STATEOFNEWYORK"]);
  const billedInNewYork = (billing) => {
    if (NY_NAMES.has(String(billing?.state || "").toUpperCase().replace(/[^A-Z]/g, ""))) return true;
    const zip = String(billing?.postal ?? "").trim();
    return stateOfUsZip(zip) === "NY" || /^06390(?:-?\d{4})?$/.test(zip);
  };
  /** Why this record cannot take a wallet top-up of `cents`, or null. Pure. */
  function purchaseTargetRefusal(rec, cents, { ownId = null } = {}) {
    const cardTopup = `${baseUrl}/credits/account`;
    if (!rec) return purchaseRefusal(401, "unknown_key", "Unknown credits key.");
    const closed = (reason) => purchaseRefusal(409, "topup_target", "This balance cannot be topped up.", { reason });
    if (isStarterRec(rec)) return closed("starter");
    if (rec.refundRequest && !partialDone(rec.refundRequest)) return closed("refund_requested");
    if (disputeHolds(rec) || (rec.disabled && rec.disabledReason === "disputed")) return closed("disputed");
    if (rec.combinedInto) return purchaseRefusal(409, "topup_target", combinedKeyText(rec.combinedInto.keyId, baseUrl), { reason: COMBINED });
    if (rec.disabled) return closed(FROZEN.has(rec.disabledReason) ? "frozen" : "disabled");
    // A revoke of this key is waiting on a top-up already settling: no new one starts (REVOKE_HOLD_MS).
    if (topupsHeldOff(rec)) return closed("revoke_requested");
    if (buyerUseOf(rec) === "personal") return purchaseRefusal(403, "personal_use_key", "This balance was bought for personal use. A top-up paid from a wallet is for balances bought for business use; top it up by card from its balance page.", { cardTopup });
    const billing = rec.billing && typeof rec.billing === "object" ? rec.billing : null;
    const country = String(billing?.country || "").toUpperCase();
    if (country && sanctionedCountry(country)) return purchaseRefusal(451, "region", regionRefusedText());
    // Where the key is billed decides whether this route serves it; a key
    // whose place cannot be read is not served here (the card top-up is).
    const state = country === "US" ? String(billingStateOf(billing) || "").toUpperCase() : "";
    if (!country || (country === "US" && !state)) return purchaseRefusal(403, "billing_location_unknown", "This balance has no billing location on record, so it cannot be topped up from a wallet. Top it up by card from its balance page.", { cardTopup });
    if (country === "US" && billedInNewYork(billing)) return purchaseRefusal(403, "wallet_topup_not_offered", "A top-up paid from a wallet is not offered for a balance billed in New York. Top it up by card from its balance page.", { cardTopup });
    // The version must be one the holder accepted once the route's text was
    // on /terms (creditsPurchaseTermsFloor): the day the route was turned on,
    // never only the day the text was written.
    // A version dated the very day it went on counts only when accepted at
    // or after that moment (creditsPurchaseTermsCoveredAt).
    const floor = purchaseTermsFloor();
    if (!floor || !(typeof rec.consent?.terms === "string" && rec.consent.terms >= floor) || !purchaseTermsCoveredAt(rec.consent)) return purchaseRefusal(403, "terms_not_accepted", `The holder of this balance has not yet accepted the terms version that covers a top-up by the software holding its key (${floor || CREDITS_PURCHASE_TERMS_DATE} or later). Accept the current terms with a card top-up from the balance page first.`, { cardTopup, termsUrl: `${baseUrl}/terms` });
    const others = Object.entries(pendingLoadsOf(rec)).reduce((a, [id, r]) => a + (id === ownId ? 0 : Number(r?.micro) || 0), 0);
    const capCents = creditsBalanceMaxCents();
    const usedMicro = (Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0) + others;
    if (usedMicro + cents * 10_000 > capCents * 10_000) {
      const roomCents = Math.max(0, capCents - Math.ceil(usedMicro / 10_000));
      return purchaseRefusal(409, "balance_cap", `This balance holds at most $${(capCents / 100).toFixed(2)} and has room for $${(roomCents / 100).toFixed(2)} more.`, { roomUsd: roomCents / 100, capUsd: capCents / 100 });
    }
    return null;
  }
  /** A presented key -> { status: "malformed" | "unknown" } or { status: "ok", hash, keyId }. */
  async function purchaseKey(keyString) {
    if (typeof keyString !== "string" || !KEY_RE.test(keyString)) return { status: "malformed" };
    const hash = hashKey(keyString);
    const rec = await readRec(hash);
    return rec && rec.keyId ? { status: "ok", hash, keyId: rec.keyId } : { status: "unknown" };
  }
  /** The account-keyed half of the purchase checks (the web door's own, with
   *  no client address read): true when one refuses this account. */
  async function purchaseAccountRefused(email, sessionId) {
    const c = purchaseChecks();
    if (!c) return true;
    const e = emailKeyOf(email);
    if (await held(tagOf("acct", e))) return true;
    // The hourly and daily purchase counts bound card purchases (a card can
    // be tested with small charges; a wallet payment is final and proven on
    // chain before any credit). They are not applied to this door, whose
    // bounds are the balance cap and the daily dollar limit.
    return false;
  }
  /**
   * Whether the key (by id) can take a wallet top-up of `cents` now: every
   * check a paid request would meet, with no write. `wallet` (a proven paying
   * address), when known, is matched in the daily limit.
   * { ok: true, keyId, balanceMicro } or { ok: false, http, code, message, ... }.
   */
  async function purchaseEligibility(keyId, { cents, id = null, wallet = null } = {}) {
    const hash = await keyHashById(String(keyId || ""));
    const rec = hash ? await readRec(hash) : null;
    if (!rec || rec.keyId !== keyId) return purchaseRefusal(401, "unknown_key", "Unknown credits key.");
    const refusal = purchaseTargetRefusal(rec, cents, { ownId: id });
    if (refusal) return refusal;
    const buyer = { email: emailKeyOf(rec.email), cardDigest: null, cardFingerprint: null, walletDigest: walletDigestOf(wallet) };
    if ((await boughtInDayCents(buyer, now(), id)) + cents > creditsDailyMaxCents()) return purchaseRefusal(409, "daily_purchase_limit", "This purchase would pass the most one buyer may buy in 24 hours.");
    if (await purchaseAccountRefused(rec.email, id)) return purchaseRefusal(409, "purchase_check", PURCHASE_REFUSED);
    return { ok: true, keyId: rec.keyId, balanceMicro: Number(rec.balanceMicro) || 0 };
  }
  /**
   * Reserve `cents` on the key for purchase `id`, under the key's lock, after
   * the same checks again. The daily limit is counted AFTER the reservation
   * is written, against the reservations made ahead of it, so of two purchases
   * racing past the limit the later one is released and refused. Idempotent
   * per id. { ok: true, at } or the refusal.
   */
  async function reserveLoad(keyId, { id, cents, wallet } = {}) {
    const hash = await keyHashById(String(keyId || ""));
    if (!hash || typeof id !== "string" || !id || !(cents > 0)) return purchaseRefusal(401, "unknown_key", "Unknown credits key.");
    const walletDigest = walletDigestOf(wallet);
    if (!walletDigest) return purchaseRefusal(402, "sender_unproven", "The paying wallet was not proven.");
    const out = await mutate(hash, (rec) => {
      if (!rec || rec.keyId !== keyId) return { result: purchaseRefusal(401, "unknown_key", "Unknown credits key.") };
      if (Array.isArray(rec.sessions) && rec.sessions.includes(id)) return { result: { ok: true, credited: true } };
      const have = pendingLoadsOf(rec)[id];
      if (have) return { result: { ok: true, at: Number(have.at) || 0 } };
      const refusal = purchaseTargetRefusal(rec, cents, { ownId: id });
      if (refusal) return { result: refusal };
      const at = now();
      rec.pendingLoads = { ...pendingLoadsOf(rec), [id]: { micro: cents * 10_000, at, walletDigest } };
      return { rec, result: { ok: true, at, email: rec.email } };
    });
    if (!out?.ok || out.credited) return out || purchaseRefusal(503, "unavailable", "Could not reserve the top-up right now.");
    let over = false, refused = false;
    try {
      const email = out.email || (await readRec(hash))?.email || null;
      const buyer = { email: emailKeyOf(email), cardDigest: null, cardFingerprint: null, walletDigest };
      over = (await boughtInDayCents(buyer, now(), id, { before: { at: out.at, id } })) + cents > creditsDailyMaxCents();
      if (!over) refused = await purchaseAccountRefused(email, id);
    } catch (e) { await releaseLoad(keyId, id); throw e; }
    if (over || refused) {
      await releaseLoad(keyId, id);
      return over ? purchaseRefusal(409, "daily_purchase_limit", "This purchase would pass the most one buyer may buy in 24 hours.") : purchaseRefusal(409, "purchase_check", PURCHASE_REFUSED);
    }
    return { ok: true, at: out.at };
  }
  /** Drop purchase `id`'s reservation (it reached an end with no credit). True when one was held. */
  async function releaseLoad(keyId, id) {
    return Boolean(await mutateLive(keyId, false, (rec) => {
      if (!Object.hasOwn(pendingLoadsOf(rec), id)) return { result: false };
      const rest = { ...pendingLoadsOf(rec) }; delete rest[id];
      if (Object.keys(rest).length) rec.pendingLoads = rest; else delete rec.pendingLoads;
      return { rec, result: true };
    }));
  }
  /**
   * ADD A PAID WALLET TOP-UP to the key: the delivery of what a payment proven
   * final on chain bought (never a refund; it moves no money). Under the
   * key's lock, once per purchase id (the record's own session list): the
   * payment entry is appended, the reservation cleared, the balance raised.
   * A key that can no longer take it (closed, frozen, disputed, refund asked
   * since) is answered { ok: false, why } with the reservation cleared, and
   * the caller books the payment as owed. The cap is not judged again: the
   * reservation already held the room. A balance combined into another since
   * is followed: the purchase may be on the kept one already (credited, and
   * the caller stopped before it wrote so), and is credited there once.
   */
  async function loadPaid(keyId, { id, cents, pack, tx, token, wallet, terms, termsHash = null } = {}) {
    const asked = String(keyId || "");
    const payerDigest = walletDigestOf(wallet);
    if (typeof id !== "string" || !id || !(cents > 0) || !payerDigest || typeof tx !== "string" || !tx) return { ok: false, why: "bad_request" };
    const out = await mutateLive(asked, { ok: false, why: "unknown_key" }, (rec, liveId) => {
      keyId = liveId;
      if (Array.isArray(rec.sessions) && rec.sessions.includes(id)) return { result: { ok: true, dup: true, balanceMicro: Number(rec.balanceMicro) || 0, email: rec.email } };
      const rest = { ...pendingLoadsOf(rec) }; delete rest[id];
      const clear = () => { if (Object.keys(rest).length) rec.pendingLoads = rest; else delete rec.pendingLoads; };
      const closed = isStarterRec(rec) ? "starter" : rec.refundRequest && !partialDone(rec.refundRequest) ? "refund_requested" : disputeHolds(rec) ? "disputed" : rec.disabled ? rec.disabledReason || "disabled" : null;
      if (closed) { clear(); return { rec, result: { ok: false, why: closed } }; }
      // The kept balance never reserved room for a purchase begun on the other.
      if (liveId !== asked && !Object.hasOwn(pendingLoadsOf(rec), id) && (Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0) + pendingMicroOf(rec) + cents * 10_000 > creditsBalanceMaxCents() * 10_000) return { result: { ok: false, why: "balance_cap" } };
      const pays = Array.isArray(rec.payments) && rec.payments.length ? rec.payments : (() => {
        const first = Array.isArray(rec.paymentIntents) ? rec.paymentIntents[0] || null : null;
        return [{ pi: first, cents: Math.round((Number(rec.loadedMicro) || 0) / 10_000), refundedCents: Math.round((Number(rec.refundedMicro) || 0) / 10_000), at: Date.parse(rec.createdAt) || 0, kind: "purchase", session: Array.isArray(rec.sessions) ? rec.sessions[0] || null : null }];
      })();
      const addMicro = cents * 10_000;
      rec.payments = [...pays, { kind: "topup", rail: WALLET_PAY_RAIL, tx, payerDigest, token: token || null, cents, refundedCents: 0, at: now(), pack, session: id, ...(liveId !== asked ? { begunOn: asked } : {}), terms: terms || null, ...(termsHash ? { termsHash } : {}) }];
      addPackLoaded(rec, { cents });
      // No tax is collected at this sale: the credits it loads are taxed at use (as topUp books a top-up with no tax).
      const leftBefore = (Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0);
      if (rec.taxedMicro != null) rec.taxedMicro = Math.min(Math.max(0, Number(rec.taxedMicro) || 0), leftBefore);
      else if (rec.taxAtSale === true) rec.taxedMicro = leftBefore;
      delete rec.taxAtSale;
      rec.balanceMicro = (Number(rec.balanceMicro) || 0) + addMicro;
      rec.sessions = [...(Array.isArray(rec.sessions) ? rec.sessions : []), id];
      clear();
      if ((Number(rec.balanceMicro) || 0) + (Number(rec.heldMicro) || 0) >= lowLineOf(rec)) delete rec.lowNoticeAt;
      note(rec, { k: "topup", m: addMicro });
      return { rec, result: { ok: true, email: rec.email, balanceMicro: rec.balanceMicro, billing: rec.billing || null, taxStatus: taxStatusOf(rec) } };
    });
    if (!out?.ok || out.dup) return out || { ok: false, why: "unavailable" };
    // `wallet` marks the load as paid from a wallet: the caller books it on
    // the wallet pack rail, under the transfer's hash, never as a card payment.
    try { onLoad?.({ sessionId: id, pack, priceUsd: cents / 100, keyId, paymentIntent: null, billing: out.billing, taxStatus: out.taxStatus, wallet: { tx, token: token || null } }); } catch { /* accounting never breaks a top-up */ }
    receipt({ kind: "topup", email: out.email, keyId, cents, balanceMicro: out.balanceMicro, paymentIntent: null, sessionId: id });
    log(`[credits] topped up key ${keyId} ($${(cents / 100).toFixed(2)}) from a wallet, purchase ${id}`);
    // Where the key is billed rides back for the purchase record's own tally
    // (country, and a US state by its ZIP code where one is on record).
    const country = out.billing?.country ? String(out.billing.country).toUpperCase() : null;
    const state = country === "US" ? (stateOfUsZip(String(out.billing?.postal ?? "").trim()) || billingStateOf(out.billing) || null) : null;
    return { ok: true, balanceMicro: out.balanceMicro, billing: { country, state } };
  }
  /** Unspent wallet-bought credit, per key: what the cover view and the
   *  re-screen read. [{ keyId, payerDigests, unspentCents, tokens }] for keys
   *  whose balance still holds a share counted against a wallet payment. */
  async function walletFundedKeys() {
    const out = [];
    for (const { rec } of await allKeys()) {
      if (!rec || !Array.isArray(rec.payments) || !rec.payments.some(isWalletPay)) continue;
      let left = Math.ceil((Number(rec.balanceMicro) || 0) / 10_000), unspentCents = 0;
      const byToken = {}, bySession = {};
      for (const p of [...rec.payments].reverse()) {
        if (left <= 0) break;
        const take = Math.min(left, unspentCapCents(p), Math.max(0, (Number(p.cents) || 0) - (Number(p.refundedCents) || 0) - (Number(p.lostCents) || 0)));
        left -= take;
        if (isWalletPay(p) && take > 0) { unspentCents += take; const t = String(p.token || "unknown"); byToken[t] = (byToken[t] || 0) + take; if (p.session) bySession[p.session] = (bySession[p.session] || 0) + take; }
      }
      // `listed`: frozen because a paying wallet was found on the sanctions list (held, never part of the cover figure).
      out.push({ keyId: rec.keyId, sessions: rec.payments.filter(isWalletPay).map((p) => p.session), unspentCents, byToken, bySession, frozen: Boolean(rec.disabled), listed: rec.disabled === true && rec.disabledReason === "wallet-listed" });
    }
    return out;
  }
  /** Every reservation held for a purchase still settling: [{ keyId, id, at, micro }]. */
  async function purchaseReservations() {
    const out = [];
    for (const { rec } of await allKeysLite()) for (const [id, r] of Object.entries(pendingLoadsOf(rec))) out.push({ keyId: rec.keyId, id, at: Number(r?.at) || 0, micro: Number(r?.micro) || 0 });
    return out;
  }
  /** The wind-down's shares owed by hand to a wallet, still open: [{ keyId, purchase, tx, cents, booked }]. */
  async function walletOwedParts() {
    const out = [];
    for (const { rec } of await allKeysLite()) {
      if (!rec?.refundRequest || rec.refundRequest.state === "done" || rec.refundRequest.state === "returned") continue;
      for (const p of byHandOpen(partsOf(rec))) out.push({ keyId: rec.keyId, purchase: p.session, tx: p.tx, cents: Number(p.cents) || 0, booked: p.booked === true });
    }
    return out;
  }
  /** Close a share owed by hand once the refund ledger shows it paid (a
   *  person sent it): the part is done, the payment shows what went back. */
  async function closeWalletOwed(keyId, purchase, { paidTx = null } = {}) {
    const hash = await keyHashById(String(keyId || ""));
    if (!hash) return false;
    return Boolean(await mutate(hash, (rec) => {
      if (!rec?.refundRequest || rec.keyId !== keyId) return { result: false };
      const parts = partsOf(rec);
      const part = parts.find((p) => p.wallet === true && p.session === purchase);
      if (!part || part.state !== "by-hand") return { result: false };
      Object.assign(part, { state: "done", paidByHand: true, doneAt: new Date(now()).toISOString(), ...(typeof paidTx === "string" && paidTx ? { paidTx: paidTx.slice(0, 100) } : {}) });
      if (Array.isArray(rec.payments)) rec.payments = rec.payments.map((p) => (isWalletPay(p) && p.session === purchase ? { ...p, refundedCents: Math.max(Number(p.refundedCents) || 0, Number(part.targetCents) || 0) } : p));
      if (Array.isArray(rec.payments)) rec.refundedMicro = rec.payments.reduce((a, p) => a + (Number(p.refundedCents) || 0) * 10_000, 0);
      rec.refundRequest = withPartsState(rec.refundRequest, parts, now);
      return { rec, result: true };
    }));
  }
  /** Freeze a key whose paying wallet was found on the sanctions list (the
   *  re-screen): disabled under its own cause, its balance left as it is.
   *  The balance the money is on now is the one frozen: a combined record
   *  keeps its own reason. False when no key was frozen. */
  async function freezeForListedWallet(keyId) {
    return Boolean(await mutateLive(keyId, false, (rec) => {
      if (rec.disabled && rec.disabledReason === "wallet-listed") return { result: true };
      rec.disabled = true; rec.disabledReason = "wallet-listed";
      note(rec, { k: "frozen" });
      return { rec, result: true };
    }));
  }
  return { decideApproval, pruneApprovals, holdUnreadRefund, releaseUnreadRefund, handRefundFell, handRefundsOwed, pruneRetention, migrateBuyerDigests: () => (usePg ? readyP().then(migrateBuyerDigestsPg) : migrateBuyerDigestsFile()), endRun, authorizeGrant, grantSpentToday, grantAccount, sessionOwner, emailOfKey, emailOfKeyId, accountEmailOfKeyId, refundsOwedWord, createCheckout, createTopupCheckout, claim, authorize, settle, release, charge, balance, balanceRecords, balanceRecordsShared, remitDormant, repayDebt, fundCampaign, returnCampaignFunds, campaignDisputeShare, windDownPlan, windDownRefund, windDownSettle, status, setDisabled, disableByPaymentIntent, enableByPaymentIntent, gate, keyIdOf, balanceById, keyHasSpent, keyPaidBefore, keyCreatedAt, keyDisabledById, billingByKeyId, chargesBetween, refusalsToRefund, refusalsAwaitingApproval, approveRefusalRefund, refusalRefundPreview, markRefusalRefunded, taxIdUpdated, requestRefund, refundRequestsOwed, refundApprovalsOwed, approveRefundRequest, refundApprovalPreview, settleRefund, noteBadKey, balancesForEmail, inboxHoldsKey, historyFor, spendView, requestRefundFor, issueNewKey, combineBalances, liveKeyId: async (keyId) => (await liveKeyById(keyId))?.keyId || null, _combineCrashAt: (step) => { combineCrashAt = step; }, issueStarter, setLowNotice, fraudWarning, approveFraudRefund, fraudReviews, disputeClosed, disputeFundsWithdrawn, disputeLostByPaymentIntent, disputesToReview, resolveDispute, revokeByKey, revokeFor, setLimits, notePaymentFailed, sourceTag, badKeyHeld, badKeyRetryAfter, failedLookup, walletTopup: Object.freeze({ keyOf: purchaseKey, eligibility: purchaseEligibility, reserve: reserveLoad, release: releaseLoad, paid: loadPaid, fundedKeys: walletFundedKeys, freezeListed: freezeForListedWallet, digestOf: walletDigestOf, reservations: purchaseReservations, owedParts: walletOwedParts, closeOwed: closeWalletOwed }), _internals: { missPayments: (n) => { payingMisses = Math.max(0, Number(n) || 0); }, boughtInDayCents, refundPlan, refuseAndRefund, refuseSession, purchasesIn, failNextRefusalWrites: (n) => { refusalWriteFailures = Math.max(0, Number(n) || 0); }, heldLocally: (id) => heldRefusals.has(String(id)) }, badKeyStats: () => ({ ...badKeyStats, clientsTracked: badKeys.size }), _dir: dir, ready: () => readyP(), sweepAbandonedHolds, sweepReveals, backend: usePg ? "pg" : "file" };
}

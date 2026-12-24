// Seller ads: an outside seller buys one labeled ad for its own paid service,
// SELLER_AD_PRICE for SELLER_AD_DAYS days, by card. Off unless SELLER_ADS
// (src/sponsored-switch.js); off, no surface adds a row and no copy offers one.
//
// WHERE IT SHOWS. The places and rules of the sponsored listings
// (src/sponsored-listing.js): at most one ad per answer, in the separate
// `sponsored` list after `results`, labeled, never on a weak or empty answer,
// never with the opt-out, and only when the query's words are the ad's
// (adMatches, src/seller-ads-rules.js). The organic answer is computed by code
// that never reads this module, and neither does the router: buying an ad
// changes nothing about which seller is found, ranked or paid.
//
// THE SELLER'S WORDS ride only in the row's `sellerProvided` envelope, marked
// untrusted, after the listing screen (the answer states the fixed note on such
// text at its top level, as every answer that holds one does); every other value is ours: the verified
// host, the method and address we probed, the price its 402 stated to us. A
// text a later release's screen refuses is not shown.
//
// MONEY. `checkout` runs every check again (evaluate), holds a place on the
// board (SELLER_ADS_MAX; mayHold: free hosts and one address hold few) and only then opens a card checkout that expires with
// the hold. `claim` decides a paid session once, in one store update: the ad
// is kept, or the whole payment is owed back (no place left after the hold
// ended, a second payment for one ad, a card billed in another country, ads no
// longer sold). A kept ad waits (status "waiting") until we have read it
// (sellerAdsReadFirst; SELLER_ADS_REVIEW=off starts it at its payment): it is
// shown nowhere, holds its place, and its days begin when `approve` starts it.
// `decline`, or SELLER_AD_REVIEW_MAX_DAYS with no reading, turns it away with
// its whole price: those two are the only ways a waiting ad's price goes back.
// A card network's warning, a dispute and a screen's match send nothing by
// themselves. A warned ad is not started. A disputed one is held off the board,
// its wait stopped, until the bank decides: won, it waits to be read again;
// lost, it is turned away. One a screen matched is never started and never
// refunded by the clock: at its wait's end it leaves the board and still waits
// for a person, who declines it (the whole price) or holds its payment
// (`end` with breach: a blocked-payment event, nothing refunded; refused while
// its payment is disputed).
// A card billed in a country under a blocking program is held
// and recorded, as a credits purchase is (src/credits.js). An ad we end for a
// reason that is not the seller's breach has its unused days owed back, the
// day in progress counted as unused.
//
// REFUNDS. No refund is ever sent by this code on its own, of a card payment or
// of one made in USDC: whatever makes one due (a decline, the clock, a payment
// not kept, unused days) writes it down as "approval", the operator is told at
// once and each day what is owed, to whom and since when, and `approveRefund`
// sends it, inside the operator's own request. It stays on the operator's list
// until the processor's own list of the payment's refunds shows it succeeded
// (`reconcile`), whatever order the events come in; one that comes back is owed
// again and waits for a new approval. Its seller is mailed that it was sent only
// once it has succeeded. While a dispute is open on the payment
// nothing is sent beside it; one the bank decides against us returned the money.
//
// USDC (src/seller-ads-usdc.js; off unless SELLER_ADS_USDC=on). The same
// checkout may offer a stablecoin beside the card, to a US order opened from a
// US state where it is offered. `claim` then reads which one paid. An ad paid
// in USDC always waits to be read, and its paying wallet is screened again
// before the ad starts and before a refund is sent.
//
// THE STORE is one JSON document (src/json-document.js), changed only through
// update(). An ad's private token is in it and on no operator answer. Counts
// are a number per ad and day in the shared store: no query, caller or address.
import { newRefundCode, readRefundCode, refundClickReady, refundClickUrl, sameCode, sameSaid, saidOf } from "./seller-ad-refund-click.js";
import { randomBytes } from "node:crypto";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { getSharedRedisClient } from "./shared-limit.js";
import { keyOf, OP_MS } from "./shared-limits.js";
import { withLoopTimeout } from "./loop-deadline.js";
import { operatorKey, onSharedHosting } from "./operator-key.js";
import { secretEqual } from "./secret-equal.js";
import { splitTokens, queryTerms } from "./query-terms.js";
import { FIND_STOPWORDS } from "./find.js";
import { neutralToolLabel } from "./listing-text.js";
import { NOT_CHARGED } from "./not-charged.js";
import { usdFigure } from "./price-usd.js";
import { createWithConsent } from "./checkout-consent.js";
import { checkoutTaxFields, lineTaxFields } from "./checkout-tax.js";
import { euVatRegisterOn } from "./eu-vat-register.js";
import { SELLER_AD_COUNTRIES, AD_LABEL, SPONSORED_POLICY_PATH, SELLER_AD_CENTS, SELLER_AD_DAYS, SELLER_AD_MANAGE_PATH, SELLER_AD_LINK_PATH, SELLER_AD_PAUSE_MAX_DAYS, SELLER_AD_DRAFT_KEEP_DAYS, SELLER_AD_EMAIL_KEEP_DAYS, SELLER_AD_REVIEW_MAX_DAYS, ADVERTISER_RECORD_KEEP_YEARS, sellerAdsMode, sellerAdsReadFirst, sellerAdsUsdc, sellerAdsShown, sellerAdsForSale, sellerAdsMax, noteSellerAdRecords } from "./sponsored-switch.js";
import { SELLER_AD_SCREEN_WAIT, SELLER_AD_USDC_REFUND_LINE, SELLER_AD_REFUND_LINE, SELLER_AD_TURNED_AWAY_DAYS, SELLER_AD_SEND_EXCEPT, refundSendBy, bankUnreadSaid } from "./seller-ads-copy.js";
import { usdcOfferedAt, sessionOffersUsdc, readPayment } from "./seller-ads-usdc.js";
import { cryptoWithheldRegionOfBilling } from "./credits-crypto-region.js";
import { adEnvelope, adWordsOf, adMatches, parseAdOrder, newProofRecord, ownsSite, checkEndpoint, nameListed, OWNER_PROOF_PATH, AD_PROOF_FIELD } from "./seller-ads-rules.js";

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
export const DOC_NAME = "seller-ads";
export const AD_ID_RE = /^ad_[0-9a-f]{12}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** A checkout's life (Stripe's least is 30 minutes) and the place's hold, a little longer. */
export const CHECKOUT_MS = 31 * MIN_MS;
export const HOLD_MS = CHECKOUT_MS + 2 * MIN_MS;
/** Places one seller may hold in a day with checkouts it does not pay. */
export const HOLDS_PER_SELLER_DAY = 4;
/** A checkout completed while its payment is still being confirmed keeps the order closed, and its place, this long at most. */
export const PAYING_MS = DAY_MS;
const DRAFTS_MAX = 1000;
/** Stripe keeps an idempotency key at least 24 hours (docs.stripe.com/api/idempotent_requests, read 2026-12-24): a send is repeated under its key this long. */
export const SEND_KEY_MS = 23 * 60 * MIN_MS;
/** After that a new key is used only once the last try is this old, so its refund, if it made one, is in the payment's list. */
export const SEND_QUIET_MS = 60 * MIN_MS;
const RECHECK_OK_MS = DAY_MS;
/** A note to us that one server took and never finished is free for another after this long. */
const NOTE_HELD_MS = 5 * MIN_MS;
const RECHECK_FAILED_MS = 60 * MIN_MS;
/** The sale's slug in the sales ledger. */
export const SELLER_AD_SLUG = "seller-ad";
/** Stripe's "Advertising Services" tax code (docs.stripe.com/tax/tax-codes, read 2026-12-17). */
export const SELLER_AD_TAX_CODE = "txcd_20060002";
const iso = (ms) => new Date(ms).toISOString();
const ms = (t) => Date.parse(String(t ?? ""));
const err = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const isObj = (x) => Boolean(x) && typeof x === "object" && !Array.isArray(x);
/** The store: the ads, and when the daily mail of owed refunds last went (`owedMail`: `at`, and `noting` while one server sends it). */
const bodyOf = (b) => ({ ads: isObj(b?.ads) ? b.ads : {}, ...(isObj(b?.owedMail) ? { owedMail: b.owedMail } : {}) });
const idOf = (v) => (typeof v === "string" ? v : typeof v?.id === "string" ? v.id : null);

/** Time an ad has left (ms): running, its end less now; paused, what it had when it was paused. */
export function remainingMs(ad, now) {
  if (ad.status === "active") return Math.max(0, ms(ad.endsAt) - now);
  return ad.status === "paused" ? Math.max(0, Number(ad.remainingMs) || 0) : 0;
}
/** The refund for an ad's unused days, in cents: the day in progress counts as unused, and the cent is rounded up. */
export function unusedRefund(ad, now) {
  const days = Math.min(SELLER_AD_DAYS, Math.ceil(remainingMs(ad, now) / DAY_MS));
  return { days, cents: Math.min(SELLER_AD_CENTS, Math.ceil((SELLER_AD_CENTS * days) / SELLER_AD_DAYS)) };
}
/** Did a payment made in USDC touch this record, or a checkout that offered it? */
const usdcRecord = (a) => Boolean(a.usdcFrom) || a.paidWith === "usdc" || Boolean(a.refunds?.some((r) => r.method === "usdc"));
/** A refund an ad owes, written down before anything is sent: it waits for the operator's approval, and the daily mail lists it. */
const owes = (a, t, row, method = a.paidWith) => a.refunds.push({ ...row, ...(method === "usdc" ? { method } : {}), state: "approval", at: iso(t), attempts: 0 });
/** The refunds not known to have succeeded: they wait for the operator, for the bank's word on a dispute, or for the processor. */
const unsettled = (a) => (a.refunds || []).filter((r) => r.state === "approval" || r.state === "pending");
/** States of a record an earlier release wrote. Each waits for the operator now; its last try may still show in the payment's refunds, so a new one is held back for SEND_QUIET_MS after it. */
const EARLIER = new Set(["due", "failed", "owed"]);
const fromEarlier = (a, t) => { for (const r of a.refunds || []) if (EARLIER.has(r.state)) { Object.assign(r, { state: "approval", send: { key: "earlier", at: iso(0), last: r.triedAt || iso(t) } }); } };
/** Did Stripe refuse the request itself, so nothing was made and nothing will be under its key? A timeout, a lost connection, a 409, a 429 or a 5xx does not say so. */
const refusedByStripe = (e) => [400, 402, 404].includes(e?.statusCode) && !["StripeIdempotencyError", "StripeRateLimitError"].includes(e?.type);
/** Those that wait for the operator: not one whose payment is disputed, which waits for the bank. */
const awaiting = (a) => (a.refunds || []).filter((r) => r.state === "approval" && !r.disputedAt);
/**
 * What a bank returned in a dispute comes off what we owe on that payment, once for each dispute, and the rest stays
 * owed. `bank` keeps each part ({ dispute, cents, on }); `on` says that it was taken off. A refund already sent keeps
 * its amount: a part noted meanwhile is taken off only if that refund fails.
 */
function takeBank(a, r, t) {
  for (const part of r.bank || []) {
    if (part.on || r.state !== "approval") continue;
    part.on = true;
    if (part.cents >= r.cents) { Object.assign(r, { state: "done", byBank: true, doneAt: iso(t) }); delete r.disputedAt; delete r.send; delete r.error; continue; }
    r.cents -= part.cents; r.from = iso(t);
    if (r.send) r.send.at = iso(0); // another amount is another request: a new key, once the last try is an hour old and not in the list
  }
}
/** What the bank returned of it is known now. */
const readBank = (r) => { delete r.bankUnread; delete r.mayReturn; delete r.askAgain; };
/** A dispute first lost and then won, or a refund of it that failed: what the bank had returned is owed again. */
function undoBank(a, r, part, t) {
  const was = r.bank;
  r.bank = was.filter((x) => x !== part);
  if (r.recorded && part.byPerson) r.recorded.cents -= part.cents;
  if (!part.on) return;
  // The last part taken off is the one that covered what was left (its amount is still the row's); an earlier one is owed by itself.
  if (r.byBank) { if (r.bank.some((x) => x.on && was.indexOf(x) > was.indexOf(part))) r.cents = part.cents; Object.assign(r, { state: "approval", from: iso(t), doneAt: null }); delete r.byBank; }
  else if (r.state === "approval" && !r.send) Object.assign(r, { cents: r.cents + part.cents, from: iso(t) });
  else owes(a, t, { key: `e${a.refunds.length + 1}`, pi: r.pi, cents: part.cents, why: r.why, ...(r.currency ? { currency: r.currency } : {}) }, r.method);
}
/** The part of what a person recorded (`recorded`) that no refund of the payment is matched to. */
const unmatchedPart = (r) => (r.recorded ? (r.bank || []).find((b) => b.byPerson && b.dispute === r.recorded.dispute && !b.refunds) : null);
/** Take a person's record off a refund again. */
function unrecord(a, r, t) {
  for (const part of (r.bank || []).filter((b) => b.byPerson && b.dispute === r.recorded.dispute).reverse()) undoBank(a, r, part, t);
  delete r.recorded;
}
/** Every refund owed or on its way, with its ad: the first due first, then the longest owed; what waits for a bank last. */
const owedList = (ads) => Object.values(ads).flatMap((ad) => unsettled(ad).map((row) => ({ ad, row }))).sort((x, y) => Number(Boolean(x.row.disputedAt)) - Number(Boolean(y.row.disputedAt)) || (ms(refundSendBy(x.row)) || Infinity) - (ms(refundSendBy(y.row)) || Infinity) || ms(x.row.at) - ms(y.row.at) || 0);
/** May an approval send this refund as it stands? */
const approvable = (r) => r.state === "approval" && !r.disputedAt && !r.bankUnread;
/** Give a refund that waits for an approval the code its mail carries; one whose terms have changed gets a new one, and the old are kept to say so. */
function giveCode(a, r, t) {
  if (!approvable(r)) return;
  const said = saidOf(a, r);
  if (r.code && sameSaid(r.code.said, said)) return;
  if (r.code) r.oldCodes = [...(r.oldCodes || []), r.code].slice(-5);
  r.code = { v: newRefundCode(), said, at: iso(t) };
}
const heldNow = (ad, now) => ad.status === "draft" && ms(ad.heldUntil) > now;
const disputed = (ad) => ad.status === "paused" && ad.pausedBy === "dispute";
/** A waiting ad a screen matched: never started, and never refunded without a person. */
const matched = (ad) => ad.check?.listed === true;
/** A waiting ad off the board: its payment is disputed, or a screen matched it and its wait has ended. */
const parked = (ad) => ad.status === "waiting" && Boolean(ad.disputedAt || ad.heldAt);
// An ad whose payment is disputed is shown to nobody and may never return: it takes no place.
// A paid ad that waits to be read keeps its place, so the board is never sold past its size.
const onBoard = (ad, now) => ad.status === "active" ? ms(ad.endsAt) > now : (ad.status === "waiting" && !parked(ad)) || (ad.status === "paused" && !disputed(ad)) || heldNow(ad, now);
/** When a waiting ad's wait ends (ms): the moment its receipt named, else SELLER_AD_REVIEW_MAX_DAYS after its payment. */
const waitEnds = (ad) => { const by = ms(ad.reviewBy); return Number.isFinite(by) ? by : ms(ad.waitingSince ?? ad.paidAt) + SELLER_AD_REVIEW_MAX_DAYS * DAY_MS; };
/** The reminders to read a waiting ad, in hours of its wait, one note each; time under a dispute is not counted. */
const READ_REMINDERS = [24, 48];
/** How many of them a waiting ad's wait has passed. */
const readStage = (ad, now) => { const waited = SELLER_AD_REVIEW_MAX_DAYS * DAY_MS - (waitEnds(ad) - now); return READ_REMINDERS.filter((h) => waited >= h * 60 * MIN_MS).length; };
const sellerBusy = (ad, now) => onBoard(ad, now) || disputed(ad) || ad.status === "waiting";
/** A seller mail that was not taken is tried again after 1, 4, 9 ... minutes (a day at most), for this many days. */
export const OWED_MAIL_DAYS = 7;
/** What the operator's approve answers: the ad's dates, and whether it is shown now. */
export const startAnswer = (ad) => ({ status: ad.status, startsAt: ad.startsAt, endsAt: ad.endsAt, showing: ad.check?.ok === true, ...(ad.check?.ok === true ? {} : { note: "its address failed our last daily check: the ad is not shown until a check passes, and its days run meanwhile" }) });
/** Places one client address may hold with unpaid checkouts at once. */
export const HOLDS_PER_CLIENT = 2;
/**
 * May this checkout hold a place while it is unpaid? A host name on shared
 * hosting costs nothing, so unpaid checkouts of such hosts hold at most half of
 * the board between them and never its last free place; one client address holds
 * HOLDS_PER_CLIENT, and one seller opens HOLDS_PER_SELLER_DAY holds a day. Past
 * a bound nobody is refused: the checkout opens without a hold, and its payment
 * takes a place if one is free then, or is owed back in full.
 */
function mayHold(ad, ads, t, max, client) {
  const held = Object.values(ads).filter((x) => x.id !== ad.id && heldNow(x, t));
  const today = Object.values(ads).filter((x) => x.seller === ad.seller).reduce((n, x) => n + (x.holds || []).filter((h) => t - ms(h) < DAY_MS).length, 0);
  if (today >= HOLDS_PER_SELLER_DAY || (client && held.filter((x) => x.client === client).length >= HOLDS_PER_CLIENT)) return false;
  return !onSharedHosting(ad.host) || (held.filter((x) => onSharedHosting(x.host)).length < Math.floor(max / 2) && max - boardOf(ads, t, max).taken > 1);
}
/** The board now: places taken, the most there are, and when the next one opens (null when that is not known). */
export function boardOf(ads, now, max = sellerAdsMax()) {
  const taken = Object.values(ads).filter((a) => onBoard(a, now));
  const opens = taken.map((a) => (a.status === "active" ? ms(a.endsAt) : a.status === "draft" ? ms(a.heldUntil) : NaN)).filter(Number.isFinite).sort((a, b) => a - b);
  const full = taken.length >= max;
  // With the knob lowered under what is running, more than one must end first.
  const at = full ? opens[taken.length - max] : null;
  return { taken: taken.length, max, full, opensAt: at ? iso(at) : null };
}

// ---- Counts: shown and opened, per ad and UTC day ---------------------------
const COUNT_KEEP_DAYS = 400;
async function sharedRedis() {
  try { return (await withLoopTimeout(getSharedRedisClient(), OP_MS(), () => new Error("timed out"))) || null; } catch { return null; }
}
export function createAdCounts({ redis = sharedRedis } = {}) {
  const here = new Map(); // "id|day:kind" -> count in this process
  const key = (id) => keyOf("seller-ad", id);
  return {
    /** Add one. Never waited on, never throws. */
    add(id, kind, now = Date.now()) {
      const field = `${iso(now).slice(0, 10)}:${kind}`, k = `${id}|${field}`;
      if (!here.has(k) && here.size >= 5_000) here.delete(here.keys().next().value);
      here.set(k, (here.get(k) || 0) + 1);
      return (async () => {
        const c = await redis();
        if (c) await withLoopTimeout(Promise.all([c.hIncrBy(key(id), field, 1), c.expire(key(id), COUNT_KEEP_DAYS * 86_400)]), OP_MS(), () => new Error("timed out"));
      })().catch(() => {});
    },
    /** `{ shared, shown, opened, days }`; shared false: this process's own count since it started. */
    async read(id) {
      const days = {};
      const put = (field, n) => { const m = /^(\d{4}-\d{2}-\d{2}):(shown|opened)$/.exec(field); if (m) (days[m[1]] ||= { shown: 0, opened: 0 })[m[2]] += Number(n) || 0; };
      let shared = false;
      const c = await redis();
      if (c) { try { for (const [f, n] of Object.entries(await withLoopTimeout(c.hGetAll(key(id)), OP_MS(), () => new Error("timed out")) || {})) put(f, n); shared = true; } catch { /* this process's own below */ } }
      if (!shared) for (const [k, n] of here) if (k.startsWith(`${id}|`)) put(k.slice(id.length + 1), n);
      const sum = (f) => Object.values(days).reduce((a, d) => a + d[f], 0);
      return { shared, shown: sum("shown"), opened: sum("opened"), days: Object.fromEntries(Object.entries(days).sort()) };
    },
  };
}

/**
 * The seller ads of this server. Every outside reach is a dependency:
 *   stripe                 the card client
 *   probe, readMarker, dnsPublishes   the endpoint, the owner document, the TXT record
 *   sanctionNames()        the sanctions names (throws while not loaded)
 *   readVat(order)         the EU's VAT register (src/eu-vat-register.js); none: a person checks every number.
 *                          Asked only for an order whose country is sold now, with SELLER_AD_VAT_REGISTER on (asksRegister)
 *   addressListed, walletBlocked, removed, selfCheck   the address and seller rules
 *   coinOf(details)        a payment's stablecoin reading (src/credits.js stablecoinOf), null for a card
 *   regionTreatment(cc)    null, or "rejected", "refused" or "blocked" for a sanctioned billing country
 *   termsDate()            the date the advertising terms print now, kept with the order and read again when its checkout opens
 *   recordSanctions, recordSale, mail(kind, ad, extra)
 */
export function createSellerAds({ stripe = () => null, baseUrl = "", doc = null, counts = createAdCounts(), probe, readMarker, dnsPublishes, readVat = async () => ({ outcome: "outside" }), sanctionNames, addressListed, walletBlocked = () => null, removed = () => false, selfCheck = () => null, countries = SELLER_AD_COUNTRIES, coinOf = () => null, regionTreatment = () => null, recordSanctions = async () => null, recordSale = () => {}, mail = async () => false, termsDate = () => null, env = process.env, now = () => Date.now(), log = console.log }) {
  const d = doc || createJsonDocument({ name: DOC_NAME, file: process.env.SELLER_ADS_FILE || null, log: () => {} });
  let cache = bodyOf(null);
  let read = false; // the store was read at least once: the review word has something to say
  let shown = { from: null, rows: [] }; // the running ads' built rows for `cache`
  let rotation = 0;
  const take = (b) => { cache = bodyOf(JSON.parse(JSON.stringify(b ?? null))); read = true; noteSellerAdRecords(Object.keys(cache.ads).length > 0, Object.values(cache.ads).some(usdcRecord)); return cache; };
  const refresh = async () => take(await d.load({ ads: {} }));
  async function update(mutate) {
    let out = null, thrown = null;
    const r = await d.update((cur) => {
      const b = bodyOf(cur);
      try { out = mutate(b.ads, b); } catch (e) { thrown = e; return SKIP_UPDATE; }
      return out === SKIP_UPDATE ? SKIP_UPDATE : b;
    }, { fallback: { ads: {} } });
    if (thrown) throw thrown;
    if (!r?.ok) throw err(503, "the ad store did not answer; nothing was changed, try again shortly");
    if (r.changed !== false && out !== SKIP_UPDATE) take(r.body);
    return out === SKIP_UPDATE ? null : out;
  }
  const at = (ads, id) => (typeof id === "string" && AD_ID_RE.test(id) && Object.hasOwn(ads, id) ? ads[id] : null);
  const need = (ads, id) => at(ads, id) || (() => { throw err(404, "no ad with that id"); })();
  /** The ad a private token opens, read from the store, or a 404 that says no more. */
  async function opened(id, token) {
    await refresh();
    const ad = at(cache.ads, id);
    if (!ad || !ad.token || typeof token !== "string" || !TOKEN_RE.test(token) || !secretEqual(token, ad.token)) throw err(404, "this private link opens no ad");
    return ad;
  }

  // What a draft has shown: its VAT number checked, else its site proven by our own check.
  const proven = (a) => (a.vatVerifiedAt ? 2 : a.check && !a.check.failed?.includes("site") ? 1 : 0);
  async function create(body) {
    if (!sellerAdsForSale(env)) throw err(404, "ads are not sold on this server");
    const t = now(), order = parseAdOrder(body, { selfCheck, countries });
    const ad = {
      id: `ad_${randomBytes(6).toString("hex")}`, token: randomBytes(32).toString("base64url"), status: "draft", createdAt: iso(t),
      seller: operatorKey(order.origin), ...order, agreedAt: iso(t), termsDate: termsDate(), record: newProofRecord(), sessions: {}, refunds: [],
    };
    return update((ads) => {
      const drafts = Object.values(ads).filter((a) => a.status === "draft" && !heldNow(a, t) && !a.sessionId).sort((a, b) => proven(a) - proven(b) || ms(a.createdAt) - ms(b.createdAt));
      if (drafts.length >= DRAFTS_MAX) delete ads[drafts[0].id]; // the oldest unpaid draft makes room, one with nothing proven first
      ads[ad.id] = ad;
      return ad;
    });
  }

  // The register is asked about an order only while the order's country is one
  // this store sells to and the register is switched on. An order kept from an
  // earlier build (an unpaid draft lives SELLER_AD_DRAFT_KEEP_DAYS days) for a
  // country no longer sold is sent nowhere: it waits for a person, as it did.
  const asksRegister = (a) => countries.includes(a.country) && euVatRegisterOn(env);
  const VAT_SAYS = {
    person: "a person checks your VAT number before you can pay; come back to this page later",
    later: "we check your VAT number once the record on your site can be read",
    outside: "a person checks this VAT number before you can pay; come back to this page later",
    name: "the EU's VAT register did not confirm that this number belongs to the legal name you gave, so a person checks it before you can pay; come back to this page later",
    invalid: "the EU's VAT register says this VAT number is not valid; check it and, if it is wrong, place a new order",
    unread: "the EU's VAT register did not answer; try again in a few minutes",
  };
  /** Every check an ad must pass, run now: `{ ok, failures, retry, listed, endpoint }`. */
  async function evaluate(ad, { owner = true } = {}) {
    const failures = [];
    let retry = false, listed = false;
    const fail = (check, reason) => failures.push({ check, reason });
    const [owns, endpoint, names] = await Promise.all([
      owner ? ownsSite(ad, { dnsPublishes, readMarker }) : true,
      checkEndpoint(ad, { probe, addressListed, walletBlocked, removed }),
      Promise.resolve().then(() => sanctionNames()).catch(() => null),
    ]);
    if (!owns) fail("site", `we could not read the record on ${ad.host}: publish it as a DNS TXT record on that host name, or serve it at ${OWNER_PROOF_PATH}`);
    if (!endpoint.ok) { fail("endpoint", endpoint.reason); retry ||= endpoint.retry; listed ||= endpoint.listed === true; }
    if (!adEnvelope(ad)) fail("words", "the ad's words do not pass our listing screen");
    if (!Array.isArray(names) || !names.length) { retry = true; fail("screening", "our sanctions list is not loaded right now; try again in a few minutes"); }
    else if (nameListed(ad.legalName, names) || nameListed(ad.name, names)) { listed = true; fail("screening", "this ad can't be sold online; write to us and a person will look at it"); }
    let vat = null;
    if (ad.vatId && !ad.vatVerifiedAt && !asksRegister(ad)) fail("vat", VAT_SAYS.person);
    else if (ad.vatId && !ad.vatVerifiedAt) {
      // Asked only once the site is proven, so nobody can use an order to look numbers up.
      vat = !owns ? null : ad.vatCheck?.outcome === "name" ? ad.vatCheck : await readVat(ad).catch(() => ({ outcome: "unread", at: iso(now()) }));
      if (vat?.outcome === "unread") retry = true;
      if (vat?.outcome !== "match") fail("vat", VAT_SAYS[vat?.outcome || "later"]);
    }
    return { ok: failures.length === 0, failures, retry, listed, endpoint, vat };
  }

  /** Check the order and, when it passes and a place is free, open its card checkout. `client`: a keyed digest of the caller's address, kept only while the checkout is open. `location`: where the CDN places the caller (src/buyer-location.js), which decides whether USDC is offered beside the card. */
  async function checkout(id, token, client = null, { location = null } = {}) {
    if (!sellerAdsForSale(env)) throw err(404, "ads are not sold on this server");
    let ad = await opened(id, token);
    if (ad.status !== "draft") throw err(409, "this ad has already been paid for");
    const open = (a) => ms(a.checkoutUntil) > now() + MIN_MS && a.checkoutUrl;
    if (ad.payingUntil && ms(ad.payingUntil) > now()) throw err(409, "the payment for this ad is still being confirmed; do not pay again", { retryAfter: 60 });
    const usdcAt = () => usdcOfferedAt(ad, location, Object.values(cache.ads).filter((x) => x.seller === ad.seller), env);
    // An open checkout is answered again. One that offers USDC is not handed to a caller it would not be offered to:
    // it is closed at the processor first, and a new one opens.
    if (open(ad) && (!ad.usdcFrom || usdcAt())) return { url: ad.checkoutUrl, usdc: Boolean(ad.usdcFrom) };
    if (open(ad)) {
      try { await stripe().checkout.sessions.expire(ad.sessionId); } catch { throw err(409, "the card page opened for this ad is still in use; try again when it has closed", { retryAfter: 60 }); }
      ad = await update((ads) => { const a = need(ads, id); if (a.status === "draft" && a.sessionId === ad.sessionId) endCheckout(a); return a; });
    }
    const full = boardOf(cache.ads, now(), sellerAdsMax(env));
    if (full.full) throw boardFull(full);
    const v = await evaluate(ad);
    // Anyone can type a listed name: a match is a record for a person's review once the site is proven.
    if (v.listed && !v.failures.some((f) => f.check === "site")) await Promise.resolve().then(() => recordSanctions({ kind: "seller-ad-match", rail: "stripe", country: ad.country, route: "seller ad", via: "seller-ad-check", paymentRef: id, detail: `seller ad ${id} for ${ad.host}, ${ad.legalName}: a name or payee matches the list; not sold, nothing paid` })).catch(() => null);
    if (v.listed) log(`[seller-ads] ${id}: a sanctions screen matched; not sold (a person can read it at /__operator/seller-ads.json)`);
    const check = { at: iso(now()), ok: v.ok, ...(v.ok ? { priceUsd: v.endpoint.priceUsd, networks: v.endpoint.networks } : { failed: v.failures.map((f) => f.check) }), ...(v.listed ? { listed: true } : {}) };
    // What the register said is kept with the order; a match is the check itself.
    const noteVat = (a) => { if (!v.vat || a.vatVerifiedAt) return; a.vatCheck = v.vat; if (v.vat.outcome === "match") { a.vatVerifiedAt = v.vat.at; a.vatVerifiedBy = "eu-register"; } };
    if (v.vat && v.vat !== ad.vatCheck) log(`[seller-ads] ${id}: VAT number read in the EU register: ${v.vat.outcome}${v.vat.outcome === "name" || v.vat.outcome === "outside" ? "; it waits for a person (/__operator/seller-ads.json)" : ""}`);
    if (!v.ok) {
      await update((ads) => { const a = need(ads, id); if (a.status !== "draft") return SKIP_UPDATE; a.check = check; noteVat(a); return a; });
      await tellVatWaits(id);
      return { failures: v.failures, retry: v.retry };
    }
    const t = now(), expires = t + CHECKOUT_MS, from = usdcAt();
    ad = await update((ads) => {
      const a = need(ads, id);
      if (a.status !== "draft") throw err(409, "this ad has already been paid for");
      if (ms(a.checkoutUntil) > t) throw err(409, "a checkout for this ad is being opened; try again in a moment", { retryAfter: 5 });
      const b = boardOf(ads, t, sellerAdsMax(env));
      if (b.full) throw boardFull(b);
      const others = Object.values(ads).filter((x) => x.seller === a.seller);
      if (others.some((x) => x.id !== id && sellerBusy(x, t))) throw err(409, "one ad runs per seller at a time, and this seller has one now");
      const hold = mayHold(a, ads, t, sellerAdsMax(env), client);
      endCheckout(a); noteVat(a);
      a.check = check; a.checkoutUntil = iso(t + HOLD_MS);
      if (from) a.usdcFrom = from; else delete a.usdcFrom; // the state it was opened from: this checkout offers USDC
      a.readFirst = sellerAdsReadFirst(env); // what this checkout tells the seller is what its payment gets
      // So is the terms' date: an order made before SELLER_ADS_REVIEW moved is paid under the terms served now,
      // and keeps the date of the ones its seller ticked at the order beside it (`orderTermsDate`).
      const dated = termsDate();
      if (dated && dated !== a.termsDate) { if (a.termsDate && !a.orderTermsDate) a.orderTermsDate = a.termsDate; a.termsDate = dated; }
      a.holds = [...(a.holds || []).filter((h) => t - ms(h) < DAY_MS), ...(hold ? [iso(t)] : [])];
      if (hold) { a.heldUntil = a.checkoutUntil; if (client) a.client = client; }
      return a;
    });
    let session;
    try {
      const customer = await vatCustomer(ad), open_ = (a) => createWithConsent(stripe(), checkoutParams(a, expires, customer), baseUrl);
      // The processor may refuse one with USDC, or open it without: the list we send is only a filter on the methods it
      // finds eligible, and `payment_method_types` of its answer is what the page takes. The card is always sold, on a
      // page that says nothing of USDC; the one that lacked it was shown to nobody, and is closed.
      let why = null;
      try { session = await open_(ad); if (ad.usdcFrom && !session.payment_method_types?.includes("crypto")) why = "opened without USDC"; } catch (e) {
        if (!ad.usdcFrom || e?.type !== "StripeInvalidRequestError") throw e;
        why = `refused with USDC (${String(e?.message || e).slice(0, 120)})`;
      }
      if (why) {
        log(`[seller-ads] ${id}: the checkout was ${why}; one by card alone is opened. Is the stablecoin method active in the account?`);
        if (session) await stripe().checkout.sessions.expire(session.id).catch(() => {});
        ad = await update((ads) => { const a = need(ads, id); delete a.usdcFrom; return a; });
        session = await open_(ad);
      }
    } catch (e) {
      await update((ads) => { const a = at(ads, id); if (!a || a.status !== "draft" || a.checkoutUntil !== ad.checkoutUntil) return SKIP_UPDATE; if (a.heldUntil) a.holds.pop(); endCheckout(a); return a; }).catch(() => {});
      log(`[seller-ads] ${id}: the checkout could not be opened (${String(e?.message || e).slice(0, 120)})`);
      throw err(503, `the card checkout could not be opened. ${NOT_CHARGED} Try again shortly.`);
    }
    await update((ads) => { const a = need(ads, id); a.sessionId = session.id; a.checkoutUrl = session.url; return a; });
    return { url: session.url, usdc: Boolean(ad.usdcFrom) };
  }
  // A VAT number that waits for a person: the register is not asked about this order, or did not confirm it.
  const vatWaits = (a) => a.status === "draft" && Boolean(a.vatId) && !a.vatVerifiedAt && (!asksRegister(a) || ["name", "outside"].includes(a.vatCheck?.outcome));
  // We are told of one only for a country sold now, once its site is proven (the register is asked no earlier).
  const vatTellDue = (a) => vatWaits(a) && countries.includes(a.country) && (asksRegister(a) || proven(a) === 1);
  // With the register off, an order of a country sold now reaches a person only
  // once its site is proven, and the page's button is what reads the site. So
  // the page holds the button for a person's check (`vatWaits` there) only from
  // then on: held any earlier, no press could prove the site and nobody would
  // ever be told. An order of a country not sold now is held as it was.
  const vatAfterSite = (a) => vatWaits(a) && countries.includes(a.country) && !asksRegister(a) && proven(a) === 0;
  /** Email us, once, that an order's VAT number waits for a person; one that could not be sent is tried again in an hour (tick). */
  async function tellVatWaits(id) {
    const t = now(), due = (a) => a && vatTellDue(a) && !a.vatTold?.sent && !(t - ms(a.vatTold?.at) < 60 * MIN_MS);
    if (!due(at(cache.ads, id))) return;
    const ad = await update((ads) => { const a = at(ads, id); if (!due(a)) return SKIP_UPDATE; a.vatTold = { at: iso(t), sent: false }; return a; }).catch(() => null);
    if (!ad) return; // another server is sending it
    const sent = Boolean(await Promise.resolve().then(() => mail("vat", ad)).catch(() => false));
    if (sent) await update((ads) => { const a = at(ads, id); if (!a?.vatTold) return SKIP_UPDATE; a.vatTold.sent = true; return a; }).catch(() => {});
    else log(`[seller-ads] ${id}: the email that its VAT number waits for a person was not sent`);
  }
  function endCheckout(a) { for (const k of ["heldUntil", "checkoutUntil", "checkoutUrl", "client", "payingUntil"]) delete a[k]; }
  const boardFull = (b) => err(409, b.opensAt ? `every ad place is taken; the next one opens at ${b.opensAt}. ${NOT_CHARGED}` : `every ad place is taken, and we can't say yet when one opens. ${NOT_CHARGED}`, { code: "board_full", opensAt: b.opensAt });
  // A checked VAT number goes to Stripe on a customer marked reverse charge, so
  // a tax Stripe computes there is none, as the receipt says.
  async function vatCustomer(ad) {
    if (!ad.vatId) return null;
    const c = await stripe().customers.create({ name: ad.legalName, email: ad.email, address: { country: ad.country }, tax_exempt: "reverse", tax_id_data: [{ type: ad.vatId.startsWith("GB") ? "gb_vat" : "eu_vat", value: ad.vatId }], metadata: { seller_ad: ad.id } }, { idempotencyKey: `seller-ad-customer-${ad.id}` });
    return c.id;
  }
  function checkoutParams(ad, expires, customer) {
    const { customer_creation: creates, ...tax } = checkoutTaxFields({ mode: "payment", env });
    return {
    mode: "payment",
    // Card, and USDC where this checkout offers it. Stripe refuses a session that sends payment_method_types at our API version.
    allowed_payment_method_types: ad.usdcFrom ? ["card", "crypto"] : ["card"],
    expires_at: Math.floor(expires / 1000),
    ...tax,
    tax_id_collection: { enabled: false },
    ...(customer ? { customer, customer_update: { address: "auto" } } : { customer_email: ad.email, customer_creation: creates }),
    line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: SELLER_AD_CENTS, ...lineTaxFields(), product_data: { name: `Agent402 ad, ${SELLER_AD_DAYS} days`, description: `For ${ad.host}`, tax_code: SELLER_AD_TAX_CODE } } }],
    custom_text: { submit: { message: `${ad.readFirst ? `Your ad starts once we have read it, normally within one business day of your payment, and runs for ${SELLER_AD_DAYS} days from then, under the advertising terms (${baseUrl}/advertising-terms). If we decline it, or have not read it within ${SELLER_AD_REVIEW_MAX_DAYS} days, your whole payment is refunded. ${SELLER_AD_SCREEN_WAIT}` : `Your ad runs for ${SELLER_AD_DAYS} days from payment, under the advertising terms (${baseUrl}/advertising-terms).`} We promise no number of showings, clicks or sales. If we end it for a reason that is not your breach, the unused days are refunded. A card billed outside the country you gave is refunded and the ad does not run. ${SELLER_AD_REFUND_LINE}${ad.usdcFrom ? ` ${SELLER_AD_USDC_REFUND_LINE}` : ""}` } },
    metadata: { seller_ad: ad.id, ...(ad.usdcFrom ? { pay_with: "card_usdc" } : {}) },
    payment_intent_data: { description: `Agent402 ad, ${SELLER_AD_DAYS} days`, metadata: { seller_ad: ad.id } },
    success_url: `${baseUrl}${SELLER_AD_MANAGE_PATH}?paid=1`,
    cancel_url: `${baseUrl}${SELLER_AD_MANAGE_PATH}`,
    };
  }

  /** Decide a paid session, once, whoever calls (each webhook delivery, the private page). */
  async function claim(sessionId) {
    let s;
    try { s = await stripe().checkout.sessions.retrieve(sessionId); } catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { retryEvent: true }); }
    const id = s?.metadata?.seller_ad;
    if (typeof id !== "string" || !AD_ID_RE.test(id) || s.mode !== "payment") return { status: "invalid" };
    if (s.payment_status !== "paid") { if (s.status === "complete") await confirming(id, sessionId); return { status: "unpaid" }; }
    const pi = idOf(s.payment_intent), cents = Math.max(0, Number(s.amount_total) || 0), t = now();
    const billed = String(s.customer_details?.address?.country || "").toUpperCase();
    let first = false, ad;
    // Which method paid, read before anything is decided and only where the checkout offered two. While it cannot
    // be read nothing is decided, and the processor sends the event again.
    let paid = null;
    if (sessionOffersUsdc(s)) { try { paid = await readPayment(stripe(), pi, coinOf); } catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { retryEvent: true }); } }
    const coin = paid?.coin || null, method = coin ? "usdc" : undefined;
    // The amount of a USDC payment is the charge's own, in the session's currency; a session that says otherwise is not the price.
    const short = coin && (paid.cents !== cents || paid.currency !== s.currency), sent = short ? paid.cents : cents;
    try {
      ad = await update((ads) => {
        first = false;
        // A draft deleted before its payment arrived: the payment is still decided, and owed back.
        const a = at(ads, id) || (ads[id] = { id, status: "refused", createdAt: iso(t), endedAt: iso(t), sessions: {}, refunds: [] });
        if (Object.hasOwn(a.sessions, sessionId)) return SKIP_UPDATE;
        first = true;
        const region = regionTreatment(billed);
        const others = Object.fromEntries(Object.entries(ads).filter(([k]) => k !== id));
        const why = region === "blocked" || coin?.screen === "listed" ? "blocked" : region ? "region" : coin?.blockedHere ? "wallet"
          : a.status !== "draft" ? (a.paidAt ? "second_payment" : "no_order")
          : sellerAdsMode(env) === "off" ? "not_sold"
          : cents !== SELLER_AD_CENTS || s.currency !== "usd" || short ? "amount"
          // A USDC payment may name no billing country: the person who reads the ad is told, and decides.
          : billed !== a.country && !(coin && !billed && a.country === "US") ? "country"
          : Object.values(others).some((x) => x.seller === a.seller && sellerBusy(x, t)) ? "seller_running"
          : !heldNow(a, t) && boardOf(others, t, sellerAdsMax(env)).full ? "no_place" : null;
        // Read first or started at once: what its checkout said. One that kept no word was opened by an
        // earlier release, whose card page said the ad runs from payment: it starts at its payment.
        // An ad paid in USDC waits whatever its checkout said.
        const waits = !why && (a.readFirst === true || Boolean(coin));
        a.sessions[sessionId] = { pi, cents, at: iso(t), outcome: why || (waits ? "waiting" : "started"), ...(method ? { paidWith: method } : {}) };
        // A billing address where USDC is withheld is remembered whether or not the payment is kept: it decides what the
        // seller's next checkout offers (usdcOfferedAt).
        const withheld = (method || sellerAdsUsdc(env)) && cryptoWithheldRegionOfBilling(s.customer_details?.address);
        if (withheld && (method || why)) a.billedWithheld = withheld;
        if (method && !a.coin) a.coin = { network: coin.network, token: coin.token };
        if (why) {
          if (why !== "blocked" && cents > 0) owes(a, t, { key: `s${Object.keys(a.sessions).length}`, pi, cents: sent, why, ...(method ? { coin: { network: coin.network, token: coin.token } } : {}), ...(method && s.currency !== "usd" ? { currency: String(s.currency).slice(0, 3) } : {}) }, method ?? null);
          if (a.status === "draft") { a.status = "refused"; a.endedAt = iso(t); a.reason = why; if (method) a.paidWith = method; }
        } else {
          a.paidAt = iso(t); a.pi = pi; a.paidCents = cents; a.taxCents = Math.max(0, Number(s.total_details?.amount_tax) || 0);
          a.billing = { country: billed, postalCode: String(s.customer_details?.address?.postal_code || "").slice(0, 16) || null };
          if (method) a.paidWith = method;
          // Waiting: shown nowhere, its days not begun. `approve` starts it; `reviewBy` is the moment its receipt names.
          if (waits) { a.status = "waiting"; a.waitingSince = iso(t); a.reviewBy = iso(t + SELLER_AD_REVIEW_MAX_DAYS * DAY_MS); }
          else { a.status = "active"; a.startsAt = iso(t); a.endsAt = iso(t + SELLER_AD_DAYS * DAY_MS); }
        }
        if (a.paidWith !== "usdc") delete a.usdcFrom;
        endCheckout(a); delete a.holds; delete a.readFirst; delete a.failedSession; delete a.payingSession;
        return a;
      });
    } catch (e) { throw Object.assign(e, { retryEvent: true }); }
    if (!first || !ad) { await refresh(); const a = at(cache.ads, id); return { status: a?.status || "unknown", id }; }
    const outcome = ad.sessions[sessionId].outcome;
    log(`[seller-ads] ${id}: payment ${outcome === "started" ? "taken, the ad runs" : outcome === "waiting" ? "taken, the ad waits to be read" : `not kept (${outcome})`}`);
    if (outcome === "started" || outcome === "waiting") {
      try { await recordSale({ priceUsd: cents / 100, tx: pi, billing: s.customer_details?.address || null, email: ad.email }); } catch { /* accounting never stops an ad */ }
      await mail("receipt", ad).catch(() => false);
      return { status: ad.status, id };
    }
    if (outcome === "blocked") {
      const row = await Promise.resolve().then(() => recordSanctions({ kind: "blocked-payment", ...railOf(coin), country: billed || null, amount: (cents / 100).toFixed(2), amountUsd: cents / 100, route: "seller ad", via: "seller-ad-claim", paymentRef: pi || sessionId, detail: `seller ad ${id}: held as blocked property, not refunded, no ad ran` })).catch(() => null);
      log(`[seller-ads] ${id}: ${coin?.screen === "listed" ? "paid from a wallet on the sanctions list" : "billed in a country under a blocking program"}; held, not refunded${row ? "" : "; its sanctions event was NOT recorded, record it by hand"}`);
      return { status: "refused", id };
    }
    if (outcome === "region" && regionTreatment(billed) === "rejected") await Promise.resolve().then(() => recordSanctions({ kind: "region-checkout", rail: "stripe", country: billed, amount: (cents / 100).toFixed(2), amountUsd: cents / 100, route: "seller ad", via: "seller-ad-claim", paymentRef: pi || sessionId, detail: `seller ad ${id}: refused, to be returned once the operator approves the refund` })).catch(() => null);
    await mail("refused", ad, { why: outcome, ...(sessionOffersUsdc(s) ? { paidWith: method ?? null } : {}) }).catch(() => false);
    return { status: "refused", id };
  }

  /** The sanctions event's rail fields: a USDC payment names its wallet, chain and token. */
  const railOf = (coin) => (coin ? { rail: "stripe-crypto", address: coin.wallet, network: coin.network, asset: coin.token } : { rail: "stripe" });
  /** A completed checkout whose payment is not confirmed yet: the order stays closed to a second payment, and keeps a place when one is free. */
  const confirming = (id, sessionId) => update((ads) => {
    const a = at(ads, id), t = now();
    if (!a || a.status !== "draft" || a.sessionId !== sessionId || a.payingSession === sessionId || a.failedSession === sessionId || Object.hasOwn(a.sessions, sessionId)) return SKIP_UPDATE;
    a.payingSession = sessionId; a.payingUntil = iso(t + PAYING_MS); a.checkoutUntil = a.payingUntil; delete a.checkoutUrl;
    if (heldNow(a, t) || !boardOf(ads, t, sellerAdsMax(env)).full) a.heldUntil = a.payingUntil;
    return a;
  }).catch((e) => { throw Object.assign(e, { retryEvent: true }); });
  /** The processor says a delayed payment failed: nothing was paid, and the order can be paid again. One it has since taken is claimed instead. */
  async function paymentFailed(sessionId) {
    const r = await claim(sessionId);
    if (r.status !== "unpaid") return r;
    await update((ads) => {
      const a = Object.values(ads).find((x) => x.sessionId === sessionId);
      if (!a || a.status !== "draft" || a.failedSession === sessionId) return SKIP_UPDATE;
      a.failedSession = sessionId; endCheckout(a); return a;
    }).catch((e) => { throw Object.assign(e, { retryEvent: true }); });
    return { status: "failed" };
  }

  // ---- Refunds ---------------------------------------------------------------
  /** An approved send whose answer is not known: the payment's refunds are read for a day after its last try. */
  const inDoubt = (r) => r.state === "approval" && Boolean(r.send) && now() - ms(r.send.last) < DAY_MS;
  /** Read what became of an ad's refunds that were sent, or whose answer is not known. Sends nothing. */
  async function readRefunds(id) {
    for (const r of at(cache.ads, id)?.refunds || []) if (r.state === "pending" || inDoubt(r)) await reconcile(r.pi).catch((e) => log(`[seller-ads] ${id}: refund ${r.key} could not be read (${String(e?.message || e).slice(0, 120)})`));
  }
  // What becomes of a refund is read from the processor's own list of the payment's refunds, now, and never
  // from the amount an event carries: events come late and out of order, and a refund can fail after it was made.
  const GONE = new Set(["failed", "canceled"]);
  const refundsAt = async (pi) => { if (!pi) throw new Error("the session named no payment"); return (await stripe().refunds.list({ payment_intent: pi, limit: 100 }))?.data || []; };
  // Not one that a dispute's part already counts, of this refund or (`a`) of another the ad owes on the payment.
  const byHandOf = (r, list, a = null) => list.filter((x) => x?.id && !x.metadata?.seller_ad_refund && !GONE.has(x.status) && !(r.failedIds || []).includes(x.id) && ![r, ...(a ? rowsAt(a, r.pi) : [])].some((y) => (y.bank || []).some((b) => b.refunds?.includes(x.id))));
  const centsOf = (list) => list.reduce((n, x) => n + (Number(x?.amount) || 0), 0);
  /**
   * A person recorded what a closed dispute returned (refundReturned), and the payment shows a refund the record did
   * not know. One of exactly the recorded amount is the one recorded, and is kept with it. One of exactly what is left
   * is the rest, made by hand. Any other says that the record may be wrong: it is taken back and the person is asked
   * again. True while such a refund stands and nothing may be read from it yet.
   */
  function matchRecord(a, r, list, t) {
    if (!r.recorded) return false;
    const fresh = byHandOf(r, list, a).filter((x) => !r.handIds?.includes(x.id)), part = unmatchedPart(r);
    if (!fresh.length || (!part && r.recorded.cents > 0)) return false;
    const same = part && (fresh.find((x) => x.amount === part.cents) || (centsOf(fresh) === part.cents ? fresh : null));
    if (same) { part.refunds = [same].flat().map((x) => x.id); return false; }
    if (!r.byBank && r.state === "approval" && centsOf(fresh) === r.cents) return false;
    if (!r.byBank && r.state !== "approval") return true;
    if (r.send && t - ms(r.send.last) < SEND_QUIET_MS) return true; // our own send may still show
    delete r.send;
    const { dispute, cents, mayReturn } = r.recorded;
    unrecord(a, r, t);
    Object.assign(r, { bankUnread: dispute, mayReturn: mayReturn || { cents: null }, askAgain: cents, bankRead: (r.bankRead || []).filter((d) => d !== dispute) });
    log(`[seller-ads] ${a.id}: a refund of its payment does not match what was recorded for refund ${r.key}; a person reads it again`);
    return false;
  }
  /**
   * Settle one owed refund from that list: ours (by its metadata), or those made by hand in the dashboard once
   * they cover it. It is done only when they have succeeded, pending while they have not, and waits for an approval
   * again when one it rested on failed; done is taken back too, to pending, when another covers it but has not succeeded. An id that failed is remembered, so an older reading never revives it.
   */
  function settle(a, r, list, t) {
    if (r.state === "held") return false;
    const was = JSON.stringify(r), before = r.state, tag = `${a.id}:${r.key}`;
    const failed = list.filter((x) => x?.id && GONE.has(x.status) && (x.metadata?.seller_ad_refund || tag) === tag).map((x) => x.id);
    if (r.send && list.some((x) => GONE.has(x?.status) && x.metadata?.seller_ad_send === r.send.key)) delete r.send; // that send is over: the next is a new one
    for (const part of [...(r.bank || [])]) if (part.refunds?.some((id) => list.some((x) => x?.id === id && GONE.has(x.status)))) undoBank(a, r, part, t);
    if (failed.length) r.failedIds = [...new Set([...(r.failedIds || []), ...failed])].slice(-50);
    const odd = matchRecord(a, r, list, t);
    const ours = list.find((x) => x?.metadata?.seller_ad_refund === tag && !GONE.has(x.status) && !(r.failedIds || []).includes(x.id));
    // A dispute closed as prevented whose money was not to be seen then: a refund of exactly the disputed amount is what went back.
    const back = r.mayReturn && r.state !== "done" ? byHandOf(r, list, a).find((x) => x.amount === r.mayReturn.cents) : null;
    if (back) { (r.bank ||= []).push({ dispute: r.bankUnread, cents: Math.min(back.amount, r.cents), refunds: [back.id] }); readBank(r); takeBank(a, r, t); }
    const hand = byHandOf(r, list, a).filter((x) => !odd || r.handIds?.includes(x.id)), fell = [r.refundId, ...(r.handIds || [])].some((x) => x && (r.failedIds || []).includes(x));
    // The bank's part not known: a person read the payment and refunded the rest. After a prevented dispute a refund can be the bank's own, so only one of the whole amount says that.
    const covers = (l) => (r.bankUnread && !r.mayReturn ? l.length > 0 : centsOf(l) >= r.cents);
    if (ours || covers(hand)) {
      const done = ours ? ours.status === "succeeded" : covers(hand.filter((x) => x.status === "succeeded"));
      if (done || fell || r.state !== "done") {
        Object.assign(r, { state: done ? "done" : "pending", refundId: ours?.id ?? null });
        if (done) r.doneAt ??= iso(t); else r.doneAt = null;
        if (ours) { delete r.byHand; delete r.handIds; delete r.send; } else { r.byHand = true; r.handIds = hand.map((x) => x.id); if (done) r.sentCents = centsOf(hand.filter((x) => x.status === "succeeded")); }
      }
    } else if (fell) {
      Object.assign(r, { state: "approval", refundId: null, doneAt: null, error: `refund ${(r.failedIds || []).at(-1)} came back` }); delete r.byHand; delete r.handIds; takeBank(a, r, t);
      log(`[seller-ads] ${a.id}: refund ${r.key} did not go through; it is owed again and waits for a new approval`);
    }
    // Its seller is told that it was sent once the processor says it succeeded, once for each refund. The minute job sends the mail; one the refund no longer bears out is dropped.
    const ref = r.refundId || (r.handIds || []).join();
    if (r.state !== "done") delete r.owedMail;
    else if (before !== "done" && !r.byBank) { delete r.error; if (a.email && r.mailed !== ref) r.owedMail = { kind: "refunded", ref, at: iso(t), tries: 0 }; }
    return JSON.stringify(r) !== was;
  }
  const rowsAt = (a, pi) => (a.refunds || []).filter((r) => r.pi === pi);
  /** Read a payment's refunds and settle what is owed on it. `event`: a refund the processor just told of; a failure it tells is final, whatever the list says yet. Throws while the list cannot be read. Answers the list and each row as the store holds it (another server may have settled it: the copy read here before can be older). */
  async function reconcile(pi, event = null) {
    let list = await refundsAt(pi);
    if (event?.id && GONE.has(event.status)) list = [...list.filter((x) => x?.id !== event.id), event];
    let rows = new Map();
    await update((ads) => {
      let moved = false; rows = new Map();
      for (const a of Object.values(ads)) {
        // The refund that a dispute rested on when it ended the ad failed: what it had returned is owed.
        if (a.pi === pi && a.bankTook?.refunds?.some((id) => list.some((x) => x?.id === id && GONE.has(x.status)))) { owes(a, now(), { key: `e${a.refunds.length + 1}`, pi, cents: a.bankTook.cents, why: "refunded_in_full" }); delete a.bankTook; moved = true; }
        for (const r of rowsAt(a, pi)) { moved = settle(a, r, list, now()) || moved; rows.set(`${a.id}:${r.key}`, structuredClone(r)); }
      }
      return moved ? true : SKIP_UPDATE;
    });
    return { list, rows };
  }
  /** What a bank already returned of a refund we owe, in cents. */
  const bankOf = (r) => (r.byBank ? 0 : (r.bank || []).reduce((n, b) => n + (b.on ? b.cents : 0), 0));
  const approving = new Set();
  /** What an ad owes, to whom and since when; a USDC payment's wallet is read from the processor (never kept here). `sendBy`: the day the terms name, when they name one. */
  async function owedOf(ad, r) {
    let p = null;
    try { p = await readPayment(stripe(), r.pi, coinOf); } catch { /* said as unread */ }
    return { p, row: { id: ad.id, key: r.key, state: r.state === "approval" ? (r.disputedAt ? "its payment is disputed: nothing is sent until the bank decides" : r.bankUnread ? bankUnreadSaid(r) : r.send ? "approved, and the processor's answer is not known: approve it again" : "waits for your approval") : r.state === "pending" ? "sent, not finished" : r.state, amount: r.cents / 100, currency: r.currency || "usd", why: r.why, since: r.at, ...(bankOf(r) ? { returnedByTheBank: bankOf(r) / 100 } : {}), ...(refundSendBy(r) ? { sendBy: refundSendBy(r), overdue: now() > ms(refundSendBy(r)) } : {}), payment: r.pi, ...(r.method === "usdc" || p?.coin ? { to: { business: ad.legalName || null, email: ad.email || null, wallet: p?.coin?.wallet ?? null, network: p?.coin?.network ?? null, token: p?.coin?.token ?? null }, walletScreen: p?.coin?.screen ?? "unread" } : { to: { business: ad.legalName || null, email: ad.email || null, method: "the card that paid" } }), ...(r.attempts ? { attempts: r.attempts, lastError: r.error || null } : {}) } };
  }
  /**
   * The operator approves the refund of an ad, and it is sent here and nowhere else. Without `live` it answers what
   * is owed and to whom, and sends nothing. The processor returns it to the card or the wallet that paid. A wallet
   * is screened again first: listed, the payment is held and recorded; unreadable, nothing is sent. A refund
   * made by hand in the processor's dashboard is only marked, with its id, once it has succeeded. A send that fails stays owed for another approval.
   *
   * Each send has a key, written on the row before the request, so every server and every repeated approval makes
   * the same request until its outcome is known: a refund, or the processor's own refusal. Any other error leaves
   * the key as it is ("unconfirmed"). Past the time the processor keeps a key, the payment's refunds decide: ours in
   * the list settles the row, and only a list without it, read an hour or more after the last try, opens a new key.
   */
  async function approveRefund(id, { live = false, only = null, said = null } = {}) {
    await refresh();
    const ad = need(cache.ads, id), open = unsettled(ad).filter((r) => only === null || r.key === only), out = [];
    if (!open.length) throw err(409, "no refund of that ad waits for approval");
    // Another payment for the ad than the disputed one is its own: a refund of it can be approved.
    const held = (r) => Boolean(r.disputedAt) || ((ad.disputedAt || disputed(ad)) && r.pi === ad.pi);
    if ((ad.disputedAt || disputed(ad)) && open.every(held)) throw err(409, "that ad's payment is disputed; nothing is sent beside a dispute");
    if (live && approving.has(id)) throw err(409, "that refund is being sent now");
    if (live) approving.add(id);
    try {
      for (const first of open) {
        const key = first.key, tag = `${id}:${key}`, readAt = now();
        let list = null, r = first;
        try { const got = await reconcile(first.pi); list = got.list; r = got.rows.get(tag) || first; } catch { /* said as unread */ }
        const { p, row } = await owedOf(ad, r), say = (result, extra = {}) => out.push({ ...row, result, ...extra });
        if (r.state !== "approval") { say(r.state === "done" ? (r.byHand ? "already_refunded" : "sent") : r.state, r.refundId ? { refundId: r.refundId } : {}); continue; }
        if (!live) { say("owed"); continue; }
        if (held(r)) { say("disputed"); continue; }
        if (r.bankUnread) { say("bank_amount_unread", { error: bankUnreadSaid(r) }); continue; }
        // The charge shows more refunded than its list does: one is being made elsewhere, and nothing is added to it.
        const made = (list || []).filter((x) => x?.metadata?.seller_ad_refund === tag);
        // Nor is anything sent while the list shows one of ours that stands.
        if (!p || !list || p.refunded > centsOf(list) || made.some((x) => !GONE.has(x.status))) { say("unread"); continue; }
        if (!p.coin && r.method === "usdc") { say("not_usdc"); continue; }
        if (byHandOf(r, list, ad).length) { say("partly_refunded"); continue; } // finished in the dashboard, by the person who began it there
        if (p.coin?.screen === "listed") {
          // Two approvals at once: the one that moves the refund records it.
          let mine = false, found = null;
          await update((ads) => { mine = false; const x = at(ads, id)?.refunds.find((y) => y.key === key); found = x?.state; if (!x || x.state !== "approval") return SKIP_UPDATE; mine = true; return Object.assign(x, { state: "held", heldAt: iso(now()) }); });
          if (!mine) { say(found || "held", { sanctionsEvent: "recorded by the approval that held it" }); continue; }
          const ev = await Promise.resolve().then(() => recordSanctions({ kind: "blocked-refund", ...railOf(p.coin), country: ad.billing?.country || ad.country || null, amount: (r.cents / 100).toFixed(2), amountUsd: r.cents / 100, route: "seller ad", via: "seller-ad-refund", paymentRef: r.pi, detail: `seller ad ${id}: the paying wallet is on a sanctions list at the approval of its refund; held as blocked property, nothing sent` })).catch(() => null);
          log(`[seller-ads] ${id}: its refund was approved, but the paying wallet is on a sanctions list; held, nothing sent${ev ? "" : "; its sanctions event was NOT recorded, record it by hand"}`);
          say("held", { sanctionsEvent: ev ? "recorded" : "not recorded: record it by hand" }); continue;
        }
        if (p.coin && p.coin.screen !== "clear") { say("unscreened"); continue; }
        let send = null, found = null, recent = false;
        await update((ads) => {
          send = null; recent = false;
          const x = at(ads, id)?.refunds.find((y) => y.key === key), t = now();
          found = x?.state === "approval" && x.disputedAt ? "disputed" : x?.state;
          // What is sent is what was read: another amount since, or anything a code covers, needs a new approval.
          if (found === "approval" && (x.cents !== r.cents || x.bankUnread || (said && !sameSaid(saidOf(at(ads, id), x), said)))) found = "changed";
          if (found !== "approval") return SKIP_UPDATE;
          if (x.send && t - ms(x.send.at) >= SEND_KEY_MS) {
            if (readAt - ms(x.send.last) < SEND_QUIET_MS) { recent = true; return SKIP_UPDATE; }
            delete x.send;
          }
          if (x.send) x.send.last = iso(t);
          else { x.sends = (Number(x.sends) || 0) + 1; x.send = { key: `seller-ad-refund-${tag}-${x.sends}`, at: iso(t), last: iso(t) }; }
          send = x.send.key;
          return x;
        });
        if (recent) { say("unconfirmed", { error: "the last try is less than an hour old and its outcome is not known; approve it again later" }); continue; }
        if (!send) { say(found === "done" ? "sent" : found || "unread"); continue; }
        try {
          const got = await stripe().refunds.create({ payment_intent: r.pi, amount: r.cents, metadata: { seller_ad_refund: tag, seller_ad_send: send } }, { idempotencyKey: send });
          if (!got?.id) throw new Error("the processor's answer names no refund");
          // Settled as any reading is: one that failed, or whose failure was told before this answer came, stays owed.
          const now_ = await update((ads) => {
            const a = at(ads, id), x = a?.refunds.find((y) => y.key === key);
            if (!x) return SKIP_UPDATE;
            settle(a, x, [{ ...got, metadata: { seller_ad_refund: tag } }], now());
            x.approvedAt = iso(now());
            if (x.state === "approval") { if (x.send?.key === send) delete x.send; x.attempts = (Number(x.attempts) || 0) + 1; x.triedAt = iso(now()); x.error = `the processor's refund ${got.id} failed`; }
            return x;
          });
          const state = now_?.state;
          log(`[seller-ads] ${id}: the operator approved refund ${key}; ${state === "done" ? "sent" : state === "pending" ? "sent, and the processor has not finished it" : "it did not go through and stays owed"}`);
          say(state === "done" ? "sent" : state === "pending" ? "pending" : "failed", { refundId: got.id });
        } catch (e) {
          const error = String(e?.message || e).slice(0, 160), refused = refusedByStripe(e);
          await update((ads) => {
            const a = at(ads, id), x = a?.refunds.find((y) => y.key === key);
            if (!x || x.state !== "approval") return SKIP_UPDATE;
            if (refused && x.send?.key === send) delete x.send;
            x.attempts = (Number(x.attempts) || 0) + 1; x.triedAt = iso(now()); x.error = error;
            return x;
          }).catch(() => {});
          log(`[seller-ads] ${id}: the approved refund ${key} ${refused ? "was refused" : "has no known outcome yet; approving it again repeats the same request"} (${error}); it stays owed`);
          say(refused ? "failed" : "unconfirmed", { error });
        }
      }
    } finally { if (live) approving.delete(id); }
    return { live, refunds: out };
  }
  /** Write what a person says went back of a refund (`cents`): the refunds the payment shows (`list`) each with its id, and what is beyond them. */
  function record(a, r, list, cents, t) {
    const dispute = r.bankUnread, mayReturn = r.mayReturn;
    readBank(r);
    const shown = byHandOf(r, list, a), rest = cents - centsOf(shown);
    if (rest < 0) throw err(409, `the payment shows ${(centsOf(shown) / 100).toFixed(2)} already refunded, so no less than that went back; nothing was recorded`);
    r.bankRead = [...(r.bankRead || []).filter((d) => d !== dispute), dispute].slice(-10); r.from = iso(t);
    r.recorded = { dispute, cents, at: iso(t), ...(mayReturn ? { mayReturn } : {}) };
    r.bank = [...(r.bank || []), ...shown.map((x) => ({ dispute, cents: x.amount, refunds: [x.id], byPerson: true })), ...(rest ? [{ dispute, cents: rest, byPerson: true }] : [])];
    takeBank(a, r, t);
  }
  /**
   * A person read the payment and says what a closed dispute already returned of a refund we owe (`cents`, 0 for
   * nothing, never more than is owed). That comes off it, and the rest waits for an approval as any refund does.
   * Without `live` it answers what would then be owed, and records nothing. Said again, it corrects what was
   * recorded, until the refund is sent. The payment's refunds are read first, and their ids kept with the record,
   * so none counts twice; unread, nothing is recorded. Sends nothing.
   */
  async function refundReturned(id, { key = null, cents, live = false } = {}) {
    if (!Number.isSafeInteger(cents) || cents < 0) throw err(400, "say what the bank returned: an amount in whole cents, 0 for nothing");
    await refresh();
    const waits = (r) => r.state === "approval" && !r.disputedAt && Boolean(r.bankUnread), sending = (r) => Boolean(r.send) && now() - ms(r.send.last) < SEND_QUIET_MS;
    const corrects = (r) => Boolean(r.recorded) && !r.bankUnread && (r.byBank === true || (r.state === "approval" && !r.disputedAt && !sending(r)));
    const pick = (a) => {
      const named = (a.refunds || []).filter((r) => key === null || r.key === key), asked = named.filter(waits), open = asked.length ? asked : named.filter(corrects);
      if (!open.length) throw err(409, named.some((r) => r.recorded && r.state === "approval" && sending(r)) ? "that refund was approved and the processor's answer is not known, so what was recorded stands; try again in an hour" : "no refund of that ad waits to hear what a bank returned, or can still be corrected");
      if (open.length > 1) throw err(409, `more than one does; name it with "key": ${open.map((r) => r.key).join(", ")}`);
      return open[0];
    };
    const first = pick(need(cache.ads, id));
    const { list, rows } = await reconcile(first.pi).catch(() => { throw err(503, "the payment's refunds could not be read, so nothing was recorded; try again"); });
    const seen = rows.get(`${id}:${first.key}`) || first;
    if (!waits(seen) && !corrects(seen)) throw err(409, `the payment itself says what went back; ${unsettled({ refunds: [seen] }).length ? (seen.cents / 100).toFixed(2) : "nothing"} is still owed`);
    const same = (x) => x.state === seen.state && x.cents === seen.cents && x.bankUnread === seen.bankUnread && x.recorded?.at === seen.recorded?.at && x.recorded?.cents === seen.recorded?.cents;
    const write = (a) => {
      const r = (a.refunds || []).find((x) => x.key === seen.key), t = now();
      if (!r || !same(r) || !(waits(r) || corrects(r))) throw err(409, "that refund changed meanwhile, and nothing was recorded; look at it again");
      if (r.recorded) { const { dispute, mayReturn } = r.recorded; delete r.send; unrecord(a, r, t); Object.assign(r, { bankUnread: dispute, ...(mayReturn ? { mayReturn } : {}) }); }
      if (cents > r.cents) throw err(400, `${(r.cents / 100).toFixed(2)} was owed, and ${(cents / 100).toFixed(2)} is more than that; nothing was recorded. The amount is in dollars; if more than was owed went back, record ${(r.cents / 100).toFixed(2)}`);
      record(a, r, list, cents, t);
      return structuredClone(r);
    };
    const r = live ? await update((ads) => write(need(ads, id))) : write(structuredClone(need(cache.ads, id)));
    if (live) log(`[seller-ads] ${id}: a person read what the bank returned of refund ${r.key}; ${r.state === "done" ? "nothing is left to send" : "the rest waits for an approval"}`);
    return { key: r.key, live, state: r.state, returnedUsd: r.recorded.cents / 100, owedUsd: r.state === "done" ? 0 : r.cents / 100, ...(seen.recorded ? { recordedBeforeUsd: seen.recorded.cents / 100 } : {}) };
  }
  // ---- The owner's click (src/seller-ad-refund-click.js) -------------------------
  /** The refund a code was given for, or null for none, or more than one. `stands`: all its mail said of it is still true, and it waits for an approval. */
  function byCode(code) {
    const c = readRefundCode(code), found = [];
    if (!c) return null;
    for (const ad of Object.values(cache.ads)) for (const row of ad.refunds || []) for (const given of [row.code, ...(row.oldCodes || [])]) {
      if (given && sameCode(given.v, c)) found.push({ ad, row, given, stands: given === row.code && approvable(row) && sameSaid(given.said, saidOf(ad, row)) });
    }
    return found.length === 1 ? found[0] : null;
  }
  /** Tell us, by mail alone, why a code sent nothing: what changed since its mail, or what the send answered. The same word once an hour. */
  async function tellCode({ ad, row, given }, result, error = null) {
    const t = now(), word = `${result}:${JSON.stringify(saidOf(ad, row))}:${row.state}:${Boolean(row.disputedAt)}`;
    const mine = await update((ads) => {
      const a = at(ads, ad.id), r = a?.refunds.find((x) => x.key === row.key);
      if (!r || (r.codeTold?.v === given.v && r.codeTold.word === word && t - ms(r.codeTold.at) < 60 * MIN_MS)) return SKIP_UPDATE;
      r.codeTold = { v: given.v, word, at: iso(t) };
      giveCode(a, r, t);
      return structuredClone({ ad: a, row: r });
    });
    if (!mine) return;
    const sent = await mail("refund_code", {}, { ...mine, was: given.said, result, error, now: t, click: { ...refundClickReady(env), url: refundClickUrl() } }).catch(() => false);
    if (!sent) await update((ads) => { const r = at(ads, ad.id)?.refunds.find((x) => x.key === row.key); if (!r?.codeTold) return SKIP_UPDATE; delete r.codeTold; return true; }).catch(() => {});
  }
  /** Does a code still stand? The payment's refunds are read first. True or false and no more; sends nothing. */
  async function checkCode(code) {
    await refresh();
    let m = byCode(code);
    if (m?.stands) { await reconcile(m.row.pi); m = byCode(code); }
    if (m && !m.stands) await tellCode(m, "changed");
    return m?.stands === true;
  }
  /** The owner's approval by code: sends that one refund, if the code still stands when it is sent. One word: sent, pending, unconfirmed, not_sent or no_match. */
  async function sendByCode(code) {
    if (!await checkCode(code)) return "no_match";
    const m = byCode(code);
    if (!m?.stands) return "no_match";
    const r = (await approveRefund(m.ad.id, { live: true, only: m.row.key, said: m.given.said })).refunds[0];
    if (r.result === "sent" || r.result === "pending") return r.result;
    await refresh();
    const row = at(cache.ads, m.ad.id)?.refunds.find((x) => x.key === m.row.key) || m.row;
    await tellCode({ ad: at(cache.ads, m.ad.id) || m.ad, row, given: m.given }, r.result, r.error || null).catch((e) => log(`[seller-ads] a refund's mail could not be written (${String(e?.message || e).slice(0, 80)})`));
    return r.result === "unconfirmed" ? "unconfirmed" : "not_sent";
  }
  /** Stripe's word on a refund (the webhook): one we sent, or one made by hand of a payment we owe a refund on. Another is not ours to read. */
  async function refundUpdated(refund) {
    const pi = typeof refund?.payment_intent === "object" ? refund?.payment_intent?.id : refund?.payment_intent;
    if (typeof pi === "string" && pi) {
      await refresh();
      if (Object.values(cache.ads).some((a) => rowsAt(a, pi).length || (a.pi === pi && a.bankTook?.refunds))) { await reconcile(pi, refund); return true; }
    }
    const m = /^(ad_[0-9a-f]{12}):/.exec(String(refund?.metadata?.seller_ad_refund || ""));
    if (!m) return false;
    await refresh();
    const r = at(cache.ads, m[1])?.refunds.find((x) => `${m[1]}:${x.key}` === refund.metadata.seller_ad_refund);
    if (!r) return false;
    await reconcile(r.pi, refund);
    return true;
  }

  // ---- An ad's life ------------------------------------------------------------
  const close = (a, t, { reason, refund = null }) => {
    if (refund?.cents > 0) owes(a, t, { key: `e${a.refunds.length + 1}`, pi: a.pi, cents: refund.cents, days: refund.days, why: reason });
    a.status = "ended"; a.endedAt = iso(t); a.reason = reason;
    delete a.remainingMs; delete a.pausedBy; delete a.pausedAt; delete a.pausedBefore;
    return a;
  };
  // A paid ad that never started is turned away: with `refund`, its whole price goes back.
  const drop = (a, t, reason, { refund = false } = {}) => {
    if (refund && a.paidCents > 0) owes(a, t, { key: `e${a.refunds.length + 1}`, pi: a.pi, cents: a.paidCents, why: reason });
    a.status = "refused"; a.endedAt = iso(t); a.reason = reason;
    for (const k of ["disputedAt", "waitLeftMs", "heldAt"]) delete a[k];
    return a;
  };
  // A mail its seller is owed (the ad runs, it was turned away, its check goes on): written with the
  // change it reports, sent at once, and tried again by the minute job until the mail is taken.
  // `sending`: the caller sends it now (a try already counted); otherwise the minute job's pass does, at once.
  const owe = (a, t, kind, extra = null, { sending = true } = {}) => { a.owedMail = { kind, ...(extra ? { extra } : {}), at: iso(t), ...(sending ? { tried: iso(t), tries: 1 } : { tries: 0 }) }; return a; };
  // Does an owed mail still say what is true of its ad? "running": the ad runs; "checking": it still waits under a
  // match, past its wait; "refused": it was turned away for the reason the mail gives. One that no longer does (an
  // ad ended, or whose payment came back, since the mail was written) is never sent: `deliver` reads the ad as it
  // is when the mail would go, and the minute job takes the mail off the record.
  const mailFits = (a, m, at_ = null) => (m.kind === "running" ? a.status === "active" : m.kind === "checking" ? a.status === "waiting" && matched(a) && Boolean(a.heldAt) : m.kind === "refused" ? a.status === "refused" && a.reason === (m.extra?.why ?? null) : m.kind === "refunded" ? at_?.state === "done" && !at_.byBank : false);
  /** Where an owed mail is kept: on the ad, or on the refund it tells of (`key`). */
  const holds = (a, key) => (key === null ? a : a.refunds?.find((r) => r.key === key));
  const sameMail = (x, m) => Boolean(x?.owedMail) && x.owedMail.at === m.at && x.owedMail.kind === m.kind;
  /** The mail that an ad runs is kept while the ad is paused, and sent with its dates once it runs on. */
  const mailWaits = (a, m) => m.kind === "running" && a.status === "paused";
  async function deliver(ad, key = null) {
    const h = ad && holds(ad, key), m = h?.owedMail;
    if (!m || !mailFits(ad, m, h)) return false;
    const sent = await mail(m.kind, ad, key === null ? m.extra || {} : { row: h }).catch(() => false);
    if (sent) await update((ads) => { const a = at(ads, ad.id), x = a && holds(a, key); if (!sameMail(x, m)) return SKIP_UPDATE; delete x.owedMail; if (key !== null) x.mailed = m.ref; return a; }).catch(() => {});
    return Boolean(sent);
  }
  /** The wallet that paid a waiting ad in USDC, screened again before the ad may start: listed, the ad is marked as one a screen matched; unread, it does not start yet. */
  async function screenPayer(id) {
    await refresh();
    const ad = need(cache.ads, id);
    if (ad.status !== "waiting" || ad.paidWith !== "usdc" || matched(ad)) return;
    const coin = await readPayment(stripe(), ad.pi, coinOf).then((p) => p.coin, () => null);
    if (coin?.screen === "clear" && !coin.blockedHere) return;
    if (coin?.screen !== "listed" && !coin?.blockedHere) throw err(503, "the wallet that paid for this ad could not be screened right now, so it was not started; try again in a few minutes");
    let mine = false; // two approvals at once: the one that marks the ad records it
    await update((ads) => { mine = false; const a = need(ads, id); if (a.status !== "waiting" || matched(a)) return SKIP_UPDATE; mine = true; a.check = { ...a.check, ok: false, failed: ["screening"], listed: true }; return a; });
    if (!mine) return;
    await Promise.resolve().then(() => recordSanctions({ kind: "seller-ad-match", ...railOf(coin), country: ad.country, route: "seller ad", via: "seller-ad-approve", paymentRef: ad.pi, detail: `seller ad ${id} for ${ad.host}, ${ad.legalName}: the wallet that paid matches a list we screen against; paid and not started` })).catch(() => null);
  }
  /** We have read a waiting ad and it may run: it starts now, and its days count from now. */
  async function approve(id) {
    await screenPayer(id);
    const ad = await update((ads) => {
      const a = need(ads, id), t = now();
      if (a.status !== "waiting") throw err(409, "that ad does not wait to be read");
      if (a.disputedAt) throw err(409, "that ad's payment is disputed; it waits until the bank decides, and nothing is sent beside a dispute");
      // A match stays on the ad until a person turns it away: it is never started over one, and never refunded by the clock.
      if (matched(a)) throw err(409, "one of our screens matched this ad; read its record and the sanctions events, then decline it (its whole price is then owed back) or hold its payment (/__operator/seller-ads/end with breach)");
      if (a.warnedAt) throw err(409, "the card network warned that this ad's payment may be fraudulent, so it cannot start; decline it, or its whole price is owed back when its wait ends");
      if (!(t < waitEnds(a))) throw err(409, `that ad's wait has ended; its whole price is owed back${a.paidWith === "usdc" ? " in USDC" : ""}, and is sent when you approve the refund`);
      if (sellerAdsMode(env) === "off") throw err(409, "ads are switched off on this server, so this ad cannot start; decline it, or its whole price is owed back when its wait ends");
      a.status = "active"; a.readAt = iso(t); a.startsAt = iso(t); a.endsAt = iso(t + SELLER_AD_DAYS * DAY_MS);
      return owe(a, t, "running");
    });
    await deliver(ad);
    return ad;
  }
  /** Turn a waiting ad away with its whole price owed back, and tell its seller why. */
  async function turnAway(id, reason, mark = () => {}) {
    const ad = await update((ads) => {
      const a = need(ads, id), t = now();
      if (a.status !== "waiting") throw err(409, "that ad does not wait to be read");
      if (a.disputedAt) throw err(409, "that ad's payment is disputed; nothing is sent beside a dispute, so it can be declined only once the bank has decided");
      mark(a);
      return owe(drop(a, t, reason, { refund: true }), t, "refused", { why: reason });
    });
    await deliver(ad);
    return { ad: at(cache.ads, id) || ad, refund: { cents: ad.paidCents } };
  }
  /** We have read a waiting ad and it will not run. `why`: a reason the copy names; `note`: a plain sentence of the operator's for the seller. */
  const decline = (id, { why = "other", note = null } = {}) => turnAway(id, "declined", (a) => { a.declined = { why, ...(note ? { note } : {}) }; });
  const pauseOn = (a, t, by) => { a.remainingMs = remainingMs(a, t); a.status = "paused"; a.pausedAt = iso(t); a.pausedBy = by; return a; };
  const resumeOn = (a, t) => { a.endsAt = iso(t + remainingMs(a, t)); a.status = "active"; delete a.remainingMs; delete a.pausedAt; delete a.pausedBy; return a; };
  /** Pause a running ad (its time stops) or let it run on. */
  const setPaused = (id, paused) => update((ads) => {
    const a = need(ads, id), t = now();
    if (paused ? a.status !== "active" || !(remainingMs(a, t) > 0) : a.status !== "paused") throw err(409, paused ? "that ad is not running" : "that ad is not paused");
    if (!paused && a.pausedBy === "dispute") throw err(409, "that ad's payment is disputed");
    return paused ? pauseOn(a, t, "operator") : resumeOn(a, t);
  });
  /** End an ad. `breach`: the seller broke the terms, nothing is refunded; `full`: the whole price is owed back; otherwise the unused days are. */
  async function end(id, { breach = false, full = false } = {}) {
    let refund = null, waits = false, held = false;
    const ad = await update((ads) => {
      waits = false; held = false;
      const a = need(ads, id), t = now();
      // A waiting ad never ran, so no end of one keeps its price, but this: a person read the record of an ad a
      // screen matched and found the match true. Its payment is held, as a card billed under a blocking program is.
      if (a.status === "waiting" && breach) {
        if (!matched(a)) throw err(409, "that ad has not started and no screen matched it; decline it, and its whole price is owed back");
        // Nothing is decided beside a dispute, as approve and decline hold: the bank may return this payment, and
        // one it returned is not held. Won, the ad waits for a person again, who can hold it then.
        if (a.disputedAt) throw err(409, "that ad's payment is disputed; it can be held only once the bank has decided, and a payment the bank returns is not held");
        refund = null; held = true;
        return owe(drop(a, t, "blocked"), t, "refused", { why: "blocked" });
      }
      if (a.status !== "active" && a.status !== "paused") throw err(409, a.status === "waiting" ? "that ad has not started; approve or decline it" : "that ad is not running");
      // Nothing is sent beside a dispute: an ad ended for no breach keeps what it is owed, written down only if the dispute is won.
      if (disputed(a)) { const owed = breach ? null : full ? { cents: a.paidCents, days: SELLER_AD_DAYS } : unusedRefund(a, t); close(a, t, { reason: breach ? "breach" : "ended_by_us" }); if (owed?.cents > 0) { a.refundIfWon = owed; waits = true; } return a; }
      refund = breach ? null : full ? { cents: a.paidCents, days: SELLER_AD_DAYS } : unusedRefund(a, t);
      return close(a, t, { reason: breach ? "breach" : "ended_by_us", refund });
    });
    if (held) {
      const row = await Promise.resolve().then(async () => recordSanctions({ kind: "blocked-payment", ...railOf(ad.paidWith === "usdc" ? await readPayment(stripe(), ad.pi, coinOf).then((p) => p.coin, () => null) || { wallet: null, network: ad.coin?.network ?? null, token: ad.coin?.token ?? null } : null), country: ad.billing?.country || ad.country, amount: (ad.paidCents / 100).toFixed(2), amountUsd: ad.paidCents / 100, route: "seller ad", via: "seller-ad-operator", paymentRef: ad.pi || id, detail: `seller ad ${id}: a screen matched it while it waited and a person confirmed the match; held as blocked property, not refunded, no ad ran` })).catch(() => null);
      log(`[seller-ads] ${id}: a matched ad that never started was turned away; its payment is held, not refunded${row ? "" : "; its sanctions event was NOT recorded, record it by hand"}`);
      await deliver(ad);
      return { ad: at(cache.ads, id) || ad, refund, held: { eventRecorded: Boolean(row) } };
    }
    if (!waits) await mail("ended", ad, { refund, breach }).catch(() => false); // told with the amount once the dispute is decided
    return { ad: at(cache.ads, id) || ad, refund };
  }
  /** A person's check of a VAT number against its authority, where the register gave no match. */
  const verifyVat = (id) => update((ads) => { const a = need(ads, id); if (!a.vatId || a.status !== "draft") throw err(409, "that order waits for no VAT check"); a.vatVerifiedAt = iso(now()); a.vatVerifiedBy = "person"; return a; });
  const byPayment = async (pi) => { if (typeof pi !== "string" || !pi) return null; await refresh(); return Object.values(cache.ads).find((a) => a.pi === pi) || null; };
  /** A dispute on a payment we still owe a refund on: that refund waits for the bank, and nothing is sent beside the dispute. True when there is one. */
  const rowsDisputed = async (pi, disputeId = null) => {
    if (!pi || !Object.values(cache.ads).some((a) => rowsAt(a, pi).length)) return false;
    await update((ads) => {
      let moved = false;
      for (const a of Object.values(ads)) for (const r of rowsAt(a, pi)) if ((r.state === "approval" || r.state === "pending") && !r.disputedAt && !(disputeId && (a.closedDisputes || []).includes(disputeId))) { r.disputedAt = iso(now()); moved = true; }
      return moved ? true : SKIP_UPDATE;
    });
    return true;
  };
  /**
   * That dispute closed. Whatever the bank returned (`back`, in cents) comes off what we owe on the payment, never
   * more than that, and the rest is owed again and we are told. Nothing returned: all of it is. `back` null: the
   * amount could not be read, so it stays owed and listed, and a person reads the payment before it is approved.
   * Another payment's dispute than the ad's own is kept as closed here.
   */
  const rowsDecided = async (pi, back, disputeId = null, refunds = null, mayReturn = null) => {
    if (!pi || !Object.values(cache.ads).some((a) => rowsAt(a, pi).length)) return false;
    await update((ads) => {
      let moved = false;
      for (const a of Object.values(ads)) {
        const rows = rowsAt(a, pi);
        if (!rows.length) continue;
        if (disputeId && a.pi !== pi && !(a.closedDisputes || []).includes(disputeId)) { a.closedDisputes = [...(a.closedDisputes || []), disputeId].slice(-10); moved = true; }
        const t = now(), dispute = disputeId || "unnamed", counted = rows.some((r) => (r.bank || []).some((b) => b.dispute === dispute));
        let left = back ?? 0;
        for (const r of rows) {
          if (back === 0) for (const part of (r.bank || []).filter((b) => b.dispute === dispute).reverse()) { undoBank(a, r, part, t); moved = true; }
          if (back === 0 && r.recorded) { delete r.recorded; moved = true; }
          if (r.state !== "approval" && r.state !== "pending") continue;
          if (r.disputedAt) { delete r.disputedAt; r.from = iso(t); moved = true; } // the time we name for sending it starts again
          // Not known, and not already answered by a person (refundReturned).
          if (back === null) { if (!r.bankUnread && !(r.bankRead || []).includes(dispute)) { r.bankUnread = dispute; if (mayReturn) r.mayReturn = mayReturn; moved = true; } continue; }
          if (r.bankUnread === dispute) { readBank(r); moved = true; }
          const cents = Math.min(left, r.cents);
          if (counted || !(cents > 0)) continue;
          left -= cents; moved = true; delete r.recorded;
          (r.bank ||= []).push({ dispute, cents, ...(refunds?.length ? { refunds } : {}) });
          takeBank(a, r, t);
        }
      }
      return moved ? true : SKIP_UPDATE;
    });
    return true;
  };
  /** The card payment was disputed, or refunded outside this module. */
  async function paymentReversed(pi, type, reversal) {
    const ad = await byPayment(pi);
    let byHand = false, list = null;
    if (type === "charge.refunded" && typeof pi === "string" && pi) {
      byHand = Object.values(cache.ads).some((a) => rowsAt(a, pi).length);
      if (byHand || ad) ({ list } = await reconcile(pi));
    }
    const dispute = type === "charge.dispute.created", owedOn = dispute && await rowsDisputed(pi, reversal?.disputeId);
    if (!ad) return byHand || owedOn;
    if (!dispute && reversal?.fullyRefunded !== true) return byHand; // a part refund ends nothing
    // The event may be an old one: the ad ends only if its refunds stand now.
    if (!dispute && centsOf(byHandOf({}, list)) < ad.paidCents) {
      // One that failed since is in the list; without one, the list does not show the refund yet: the event is asked for again.
      if (["active", "paused", "waiting"].includes(ad.status) && !list.some((x) => GONE.has(x?.status))) throw err(503, "the payment's refunds do not show what its charge says was refunded; asked for again");
      return true;
    }
    await update((ads) => {
      const a = need(ads, ad.id), t = now();
      if (a.status !== "active" && a.status !== "paused" && a.status !== "waiting") return SKIP_UPDATE;
      if (!dispute) {
        // Its refund is kept with the ad, so that one the processor later fails is owed again. Nothing is sent beside it.
        if (a.status === "waiting") drop(a, t, "refunded_in_full", { refund: true }); else close(a, t, { reason: "refunded_in_full", refund: { cents: a.paidCents } });
        settle(a, a.refunds.at(-1), list, t); return a;
      }
      // Stripe can send a dispute's close before its start: one already decided pauses nothing.
      if (reversal?.disputeId && (a.closedDisputes || []).includes(reversal.disputeId)) return SKIP_UPDATE;
      // One whose payment is disputed is held: off the board, not started, its wait stopped, and nothing is sent
      // beside the dispute. The bank's decision moves it (disputeClosed), never the clock.
      if (a.status === "waiting") { if (a.disputedAt) return SKIP_UPDATE; a.disputedAt = iso(t); a.waitLeftMs = Math.max(0, waitEnds(a) - t) || 0; return a; }
      // A pause of ours (the operator's, the switch's) stands under the dispute's and comes back if it is won.
      if (a.status === "paused") { if (a.pausedBy !== "dispute") { a.pausedBefore = a.pausedBy; a.pausedBy = "dispute"; } return a; }
      return pauseOn(a, t, "dispute");
    });
    const waited = ad.status === "waiting";
    log(`[seller-ads] ${ad.id}: its payment was ${dispute ? `disputed; the ad ${waited ? "is held, not started" : "is paused"}` : `refunded in full; the ad ${waited ? "does not start" : "is ended"}`}`);
    return true;
  }
  /**
   * What a closed dispute returned to the buyer, in cents of the payment's currency (null: not known). Won, or an
   * inquiry closed: nothing. Lost: the disputed amount, which can be less than the payment. "Prevented": it never
   * became a chargeback, and the payment says what went back, a refund of exactly that amount (`refunds`) or a
   * withdrawal, never more than was disputed. With neither to be seen, nothing went back only when the card network
   * stopped the case (`block`); any other kind may have been settled by paying the buyer, so it is not known, and
   * `mayReturn` keeps the disputed amount for a refund that shows later. Throws while the payment's refunds cannot be read.
   */
  async function returnedBy(pi, { won, status, amountCents, currency, withdrawnCents, caseType }) {
    if (won) return { back: 0 };
    const n = (v) => (Number.isFinite(v) && v > 0 && (!currency || String(currency).toLowerCase() === "usd") ? v : null);
    if (status !== "prevented") return { back: n(amountCents) };
    const list = (await reconcile(pi)).list, own = byHandOf({}, list).filter((x) => x.amount === amountCents);
    if (own.length) return { back: n(amountCents), refunds: [own.at(-1).id] };
    if (withdrawnCents > 0) return { back: n(Math.min(withdrawnCents, amountCents ?? withdrawnCents)) };
    return caseType === "block" ? { back: 0 } : { back: null, mayReturn: { cents: n(amountCents) } };
  }
  /**
   * A dispute closed. Nothing returned: the ad runs on. The payment returned, or part of it: the ad ends, and what
   * we would owe on it beyond that part (its unused days, or its whole price if it never ran) is owed.
   */
  async function disputeClosed(pi, { won = false, status = null, amountCents = null, currency = null, withdrawnCents = null, disputeId = null, caseType = null } = {}) {
    const ad = await byPayment(pi);
    if (!ad && !(typeof pi === "string" && pi && Object.values(cache.ads).some((a) => rowsAt(a, pi).length))) return false;
    const { back, refunds = null, mayReturn = null } = await returnedBy(pi, { won, status, amountCents, currency, withdrawnCents, caseType });
    const owedOn = await rowsDecided(pi, back, disputeId, refunds, mayReturn);
    const itsRefund = refunds?.length ? { refunds } : {}; // the refund that returned it, so that it is not counted again, and is owed again if it fails
    if (!ad) return owedOn;
    const kept = back === 0; // nothing went back: decided for us
    // What is still owed of `owed`, once the bank's part is off it; not known, all of it, for a person to read.
    const rest = (owed) => { const cents = Math.max(0, owed.cents - (back ?? 0)); return cents ? { ...owed, cents, ...(cents < owed.cents ? { bank: [{ dispute: disputeId || "unnamed", cents: owed.cents - cents, on: true, ...itsRefund }] } : {}), ...(back === null ? { bankUnread: disputeId || "unnamed", ...(mayReturn ? { mayReturn } : {}) } : {}) } : null; };
    const lost = (a, t, owed, end_) => {
      const row = rest(owed);
      end_();
      if (row) owes(a, t, { key: `e${a.refunds.length + 1}`, pi: a.pi, ...row, why: "dispute_part" });
      else if (owed.cents > 0) a.bankTook = { dispute: disputeId || "unnamed", cents: owed.cents, ...itsRefund };
      return a;
    };
    const endLost = (a, t) => lost(a, t, unusedRefund(a, t), () => close(a, t, { reason: "dispute_lost" }));
    const dropLost = (a, t) => lost(a, t, { cents: a.paidCents }, () => drop(a, t, "dispute_lost"));
    let refund = null;
    const after = await update((ads) => {
      refund = null;
      const a = need(ads, ad.id), t = now();
      const early = disputeId && !(a.closedDisputes || []).includes(disputeId);
      if (early) a.closedDisputes = [...(a.closedDisputes || []), disputeId].slice(-10);
      // A dispute that ended the ad and is won after all: what the bank had returned is owed.
      if (kept && a.bankTook && a.bankTook.dispute === (disputeId || "unnamed")) { owes(a, t, { key: `e${a.refunds.length + 1}`, pi: a.pi, cents: a.bankTook.cents, why: "dispute_won_late" }); delete a.bankTook; return a; }
      if (a.refundIfWon) {
        refund = rest(a.refundIfWon); if (!refund) a.bankTook = { dispute: disputeId || "unnamed", cents: a.refundIfWon.cents, ...itsRefund };
        delete a.refundIfWon;
        if (refund) owes(a, t, { key: `e${a.refunds.length + 1}`, pi: a.pi, ...refund, why: a.reason });
        return a;
      }
      // A waiting ad held under the dispute. Lost: the bank returned the money, and it does not start. Won: it
      // waits to be read again with the time it had left, and we are told again; nothing is sent by the decision.
      if (a.status === "waiting" && a.disputedAt) {
        if (!kept) return dropLost(a, t);
        a.reviewBy = iso(t + (Number(a.waitLeftMs) || 0)); a.disputeWonAt = iso(t);
        for (const k of ["disputedAt", "waitLeftMs", "toldWaiting", "toldReadStage"]) delete a[k];
        return a;
      }
      // Its start has not arrived (or never will): a lost one still ends a running ad.
      if (!disputed(a)) return !early ? SKIP_UPDATE : !kept && (a.status === "active" || a.status === "paused") ? endLost(a, t) : !kept && a.status === "waiting" ? dropLost(a, t) : a;
      if (!kept) return endLost(a, t);
      if (!a.pausedBefore) return resumeOn(a, t);
      a.pausedBy = a.pausedBefore; a.pausedAt = iso(t); delete a.pausedBefore;
      return a;
    });
    // An ad we ended under the dispute is told so, with the amount for its unused days.
    if (refund) { await mail("ended", after, { refund, breach: false }).catch(() => false); }
    return true;
  }

  /**
   * The card network warned that the payment may be fraudulent. A running ad ends and the whole price is owed back.
   * A waiting ad is marked and never started, and the warning itself sends nothing: we are told at once, and its
   * price is owed back when a person declines it or when its wait ends unread.
   */
  async function fraudWarning(pi) {
    const ad = await byPayment(pi);
    if (!ad) return false;
    if (ad.status === "waiting") await update((ads) => { const a = need(ads, ad.id); if (a.status !== "waiting" || a.warnedAt) return SKIP_UPDATE; a.warnedAt = iso(now()); return a; });
    else if (ad.status === "active" || (ad.status === "paused" && ad.pausedBy !== "dispute")) await end(ad.id, { full: true });
    return true;
  }

  /** The minute job: ends, holds, the switch, paused ads past their limit, waiting ads nobody read in time, what became of refunds sent, re-checks, deletions. It sends no refund. */
  async function tick() {
    await refresh();
    const t = now(), off = sellerAdsMode(env) === "off", mails = [];
    const before = JSON.stringify(cache.ads);
    const plan = (ads, out) => {
      for (const a of Object.values(ads)) {
        fromEarlier(a, t);
        if (a.status === "active" && ms(a.endsAt) <= t) { close(a, t, { reason: "finished" }); a.endedAt = a.endsAt; }
        else if (a.status === "active" && off) pauseOn(a, t, "switch");
        else if (a.status === "paused" && a.pausedBy === "switch" && !off) resumeOn(a, t);
        else if (a.status === "paused" && a.pausedBy !== "dispute" && t - ms(a.pausedAt) >= SELLER_AD_PAUSE_MAX_DAYS * DAY_MS) { const refund = unusedRefund(a, t); close(a, ms(a.pausedAt) + SELLER_AD_PAUSE_MAX_DAYS * DAY_MS, { reason: "ended_by_us", refund }); out.push(["ended", a, { refund, breach: false }]); }
        // Not read inside the time its receipt named: it does not start, and its whole price is owed back.
        // One a list matched waits for a person instead: nothing is returned on a match without one. It
        // leaves the board, so its place is sold again, and its seller is told the check goes on.
        // One whose payment is disputed is not judged by the clock at all.
        else if (a.status === "waiting" && !a.disputedAt && !(t < waitEnds(a))) {
          // Its end is when its wait ended, however late this job ran: the time we name for its refund counts from there.
          if (!matched(a)) owe(drop(a, waitEnds(a), "not_read", { refund: true }), t, "refused", { why: "not_read" }, { sending: false });
          else if (!a.heldAt) { a.heldAt = iso(t); owe(a, t, "checking", null, { sending: false }); }
        }
        if (a.status === "draft" && a.checkoutUntil && !(ms(a.checkoutUntil) > t)) endCheckout(a);
        const open = a.refunds?.some((r) => r.state !== "done" && r.state !== "held");
        const ended = ms(a.endedAt);
        if (a.status === "draft" && !a.checkoutUntil && t - ms(a.createdAt) > SELLER_AD_DRAFT_KEEP_DAYS * DAY_MS) delete ads[a.id];
        else if (Number.isFinite(ended) && !open) {
          if (a.email && t - ended > SELLER_AD_EMAIL_KEEP_DAYS * DAY_MS) delete a.email;
          const keep = new Date(ended); keep.setUTCFullYear(keep.getUTCFullYear() + ADVERTISER_RECORD_KEEP_YEARS);
          if (keep.getTime() <= t) delete ads[a.id];
        }
      }
    };
    const trial = JSON.parse(before);
    plan(trial, []);
    if (JSON.stringify(trial) !== before) await update((ads) => { mails.length = 0; plan(ads, mails); return true; });
    for (const a of Object.values(cache.ads)) if (a.refunds?.some((r) => r.state === "pending" || inDoubt(r))) await readRefunds(a.id);
    for (const a of Object.values(cache.ads)) if (vatTellDue(a)) await tellVatWaits(a.id);
    for (const [kind, a, extra] of mails) await mail(kind, a, extra).catch(() => false);
    // To its seller: a mail owed and not taken yet. One server takes each try; the others read it as tried.
    const owedMails = Object.values(cache.ads).flatMap((a) => [[a, null], ...(a.refunds || []).map((r) => [a, r.key])].filter(([x, key]) => holds(x, key).owedMail));
    for (const [a, key] of owedMails) {
      const h = holds(a, key), m = h.owedMail;
      const tries = Math.max(0, Number(m.tries) || 0);
      const stale = !mailFits(a, m, h) && !mailWaits(a, m);
      if (stale || !a.email || t - ms(m.at) > OWED_MAIL_DAYS * DAY_MS) { log(`[seller-ads] ${a.id}: its ${m.kind} mail ${stale ? "no longer says what is true of the ad; not sent" : "was not taken; no longer tried"}`); await update((ads) => { const b = at(ads, a.id), x = b && holds(b, key); if (!sameMail(x, m)) return SKIP_UPDATE; delete x.owedMail; return b; }).catch(() => {}); continue; }
      if (mailWaits(a, m)) continue;
      if (tries && t - ms(m.tried) < Math.min(DAY_MS, tries ** 2 * MIN_MS)) continue; // tried again after 1, 4, 9 ... minutes
      const mine = await update((ads) => { const b = at(ads, a.id), x = b && holds(b, key); if (!sameMail(x, m) || (x.owedMail.tries || 0) !== tries) return SKIP_UPDATE; x.owedMail.tried = iso(t); x.owedMail.tries = tries + 1; return true; });
      if (mine) await deliver(at(cache.ads, a.id), key);
    }
    // To us: each paid ad that waits to be read (at once, and a reminder after 24 and after 48 hours of its wait), each that started unread
    // (SELLER_ADS_REVIEW=off), each a list matched after its payment (again each day while it waits for a
    // person), and each waiting ad the card network warned about. Tried every pass until the mail is taken.
    const again = (told) => t - ms(told) >= DAY_MS;
    for (const a of Object.values(cache.ads)) {
      const waits = a.status === "waiting";
      for (const [kind, due, told] of [
        ["waiting", waits && !a.disputedAt && !matched(a) && t < waitEnds(a) && (!a.toldWaiting || readStage(a, t) > (a.toldReadStage ?? 0)), "toldWaiting"],
        ["started", Boolean(a.paidAt) && !a.waitingSince && !a.toldStarted, "toldStarted"],
        ["match", matched(a) && Boolean(a.paidAt) && (!a.toldMatch || (waits && !a.disputedAt && again(a.toldMatch))), "toldMatch"],
        ["warned", waits && Boolean(a.warnedAt) && !a.toldWarned, "toldWarned"],
      ]) {
        if (!due) continue;
        // One server sends a note: it takes it first, and only while the ad still stands as it was read. A note that
        // was not taken is let go for the next pass; one a stopped server left is free again after NOTE_HELD_MS.
        const same = (x) => x[told] === a[told] && x.status === a.status && Boolean(x.disputedAt) === Boolean(a.disputedAt) && matched(x) === matched(a);
        const mine = await update((ads) => { const x = at(ads, a.id); if (!x || !same(x) || t - ms(x.noting?.[told]) < NOTE_HELD_MS) return SKIP_UPDATE; x.noting = { ...x.noting, [told]: iso(t) }; return structuredClone(x); });
        if (!mine) continue;
        const sent = await mail(kind, mine, { again: Boolean(a[told]), waited: kind === "waiting" ? READ_REMINDERS[readStage(a, t) - 1] : undefined, now: t }).catch(() => false);
        await update((ads) => { const x = at(ads, a.id); if (!x) return SKIP_UPDATE; if (x.noting) { delete x.noting[told]; if (!Object.keys(x.noting).length) delete x.noting; } if (sent && same(x)) { x[told] = iso(t); if (kind === "waiting") x.toldReadStage = readStage(a, t); } return x; });
      }
    }
    // One mail a day in all, while any refund waits for us or is on its way: every one, the first due first. The
    // first goes at once; one owed inside the day of a mail is in the next. One server sends it, as above.
    const open = (ads) => Object.values(ads).some((a) => unsettled(a).some((r) => !r.disputedAt));
    const due = (b) => open(b.ads) && (!b.owedMail?.at || again(b.owedMail.at)) && !(t - ms(b.owedMail?.noting) < NOTE_HELD_MS);
    if (due(cache)) {
      const owed = await update((ads, b) => { if (!due(b)) return SKIP_UPDATE; b.owedMail = { ...b.owedMail, noting: iso(t) }; for (const a of Object.values(ads)) for (const r of a.refunds || []) giveCode(a, r, t); return structuredClone(owedList(ads)); });
      if (owed) {
        const sent = await mail("owed", {}, { owed, now: t, click: { ...refundClickReady(env), url: refundClickUrl() } }).catch(() => false);
        await update((_ads, b) => { b.owedMail = { ...(b.owedMail?.at ? { at: b.owedMail.at } : {}), ...(sent ? { at: iso(t) } : {}) }; return true; });
      }
    }
    // The daily screens: of a running ad, and of a paid one that waits to be read.
    if (!off) for (const a of Object.values(cache.ads)) {
      if ((a.status !== "active" && a.status !== "waiting") || t - ms(a.check?.tried || a.check?.at) < (a.check?.ok ? RECHECK_OK_MS : RECHECK_FAILED_MS)) continue;
      // One server takes the re-check: the others read it as tried.
      const mine = await update((ads) => { const x = at(ads, a.id); if (!x || x.status !== a.status || x.check?.tried !== a.check?.tried) return SKIP_UPDATE; x.check = { ...x.check, tried: iso(t) }; return true; });
      if (!mine) continue;
      const v = await evaluate(a, { owner: false }).catch(() => null);
      if (!v || (v.retry && !v.listed && v.failures.every((f) => f.check === "screening"))) continue; // our own list was away: no verdict on the seller
      await update((ads) => { const x = at(ads, a.id); if (!x || (x.status !== "active" && x.status !== "waiting")) return SKIP_UPDATE; const held = x.check?.listed === true; x.check = { at: iso(t), tried: iso(t), ok: v.ok && !held, priceUsd: v.endpoint.priceUsd ?? x.check?.priceUsd ?? null, networks: v.endpoint.networks ?? x.check?.networks ?? [], ...(v.ok && !held ? {} : { failed: v.ok ? ["screening"] : v.failures.map((f) => f.check) }), ...(v.listed || held ? { listed: true } : {}) }; return x; });
      // A match stays on the ad until a person ends it: a seller that changes what matched does not bring it back.
      // A match found while the ad runs is a record for a person's review, once.
      if (v.listed && a.check?.listed !== true) {
        await Promise.resolve().then(() => recordSanctions({ kind: "seller-ad-match", rail: "stripe", country: a.country, route: "seller ad", via: "seller-ad-daily", paymentRef: a.pi || a.id, detail: `seller ad ${a.id} for ${a.host}, ${a.legalName}: a name or payee matches the list; ${a.status === "waiting" ? "paid and not started" : "no longer shown"}` })).catch(() => null);
      }
      if (!v.ok) log(`[seller-ads] ${a.id}: ${a.status === "waiting" ? "waiting, and" : "not shown,"} its daily check failed (${v.failures.map((f) => f.check).join(", ")})`);
    }
  }

  // ---- Placement -----------------------------------------------------------------
  function running(t) {
    if (shown.from !== cache) shown = { from: cache, rows: Object.values(cache.ads).filter((a) => a.status === "active").map((a) => ({ ad: a, env: adEnvelope(a), words: adWordsOf(a, splitTokens) })).filter((r) => r.env) };
    return shown.rows.filter(({ ad }) => ad.check?.ok === true && ms(ad.endsAt) > t);
  }
  /** Is any ad running: the cheap question asked before a query is read. */
  const any = () => sellerAdsShown(env) && running(now()).length > 0;
  /** The `{ sponsored, sponsoredPolicy }` fields of one answer, or null. `ranking(q)`: the organic reading, `{ rows, rarestTerm }`, no rows on a weak one. */
  function envelope({ query, organicSlugs = [], weak = false, ranking, surface = "http", count = true }) {
    const q = String(query ?? "").trim();
    if (!sellerAdsShown(env) || !q || weak || !organicSlugs.length) return null;
    const live = running(now());
    if (!live.length) return null;
    let read;
    try { read = ranking(q); } catch { return null; }
    if (!read?.rows?.length) return null;
    const terms = queryTerms(q.slice(0, 500), { max: 64 }).filter((w) => w.length > 1 && !FIND_STOPWORDS.has(w));
    const fit = live.filter((r) => adMatches(r.words, terms, read.rarestTerm));
    if (!fit.length) return null;
    rotation = (rotation + 1) % 1_000_000;
    const { ad, env: provided } = fit[rotation % fit.length];
    if (count) void counts.add(ad.id, "shown", now());
    return { sponsored: [rowOf(ad, provided, surface)], sponsoredPolicy: `${baseUrl}${SPONSORED_POLICY_PATH}` };
  }
  const rowOf = (ad, provided, surface) => ({
    sponsored: true,
    label: AD_LABEL,
    sponsor: { name: ad.host, domain: ad.host, verified: true },
    paidBy: `the business behind ${ad.host}`,
    disclosure: adDisclosure(ad.host, surface),
    whyShown: "Your search matched the words of this ad.",
    outsideService: true,
    name: `${neutralToolLabel(ad.method, new URL(ad.url).pathname)} on ${ad.host}`,
    endpoint: { method: ad.method, url: ad.url, price: usdFigure(ad.check.priceUsd), priceUsd: ad.check.priceUsd, priceReadAt: ad.check.at, networks: ad.check.networks },
    link: `${baseUrl}${SELLER_AD_LINK_PATH}/${ad.id}`,
    sellerProvided: provided,
    campaign: ad.id,
  });
  /** Where a running ad's link leads (counted once per call), or null. */
  function follow(id, { count = true } = {}) {
    const ad = sellerAdsShown(env) ? running(now()).find((r) => r.ad.id === id)?.ad : null;
    if (!ad) return null;
    if (count) void counts.add(ad.id, "opened", now());
    return ad.url;
  }

  // ---- What each reader sees --------------------------------------------------------
  /** An owed refund, as its seller reads it: where it goes and the time we named, while that is still true of it. */
  const owedSaid = (r) => {
    const to = r.method === "usdc" ? "in USDC to the wallet that paid" : "to the card that paid", by = refundSendBy(r);
    if (r.disputedAt) return "waiting for the bank to decide the dispute on your payment";
    if (r.bankUnread) return "being checked: a dispute on your payment closed, and a person here reads what the bank already returned to you";
    if (r.error || r.send) return "still owed to you. The card processor has not confirmed it, and a person here will try it again";
    if (by && now() > ms(by)) return "still owed to you, and later than the time we named. Write to us about it";
    return ["declined", "not_read"].includes(r.why) ? `owed to you. A person here approves it, and we send it ${to} within ${SELLER_AD_TURNED_AWAY_DAYS} business days of ${String(r.from ?? r.at).slice(0, 10)}. ${SELLER_AD_SEND_EXCEPT.slice(0, -1)}` : `waiting for our approval, then sent ${to}`;
  };
  const refundsOf = (a) => (a.refunds || []).map((r) => ({ usd: r.cents / 100, ...(r.days ? { unusedDays: r.days } : {}), state: r.state === "done" ? (r.byBank ? "returned by the bank" : "sent") : r.state === "approval" ? owedSaid(r) : r.state === "held" ? "held. Write to us about it" : "on its way", ...(bankOf(r) ? { returnedByBankUsd: bankOf(r) / 100 } : {}) }));
  /** The seller's private page. A checkout just paid is claimed here too, when the webhook has not arrived. */
  async function status(id, token) {
    let ad = await opened(id, token);
    if (ad.status === "draft" && ad.sessionId && !Object.hasOwn(ad.sessions, ad.sessionId)) { await claim(ad.sessionId).catch(() => null); ad = at(cache.ads, id) || ad; }
    const t = now(), n = await counts.read(id);
    return {
      id, status: ad.status, host: ad.host, name: ad.name, text: ad.text, url: ad.url, method: ad.method,
      ...(ad.status === "draft" ? { proof: { host: new URL(ad.origin).hostname, record: ad.record, path: OWNER_PROOF_PATH, document: { [AD_PROOF_FIELD]: ad.record } }, board: boardOf(cache.ads, t, sellerAdsMax(env)), ...(ad.vatId ? { vatChecked: Boolean(ad.vatVerifiedAt), vatWaits: vatWaits(ad) && !vatAfterSite(ad), ...(vatAfterSite(ad) ? { vatAfterSite: true } : {}) } : {}) } : {}),
      ...(ad.startsAt ? { startsAt: ad.startsAt, endsAt: ad.status === "paused" ? null : ad.status === "ended" ? ad.endedAt : ad.endsAt, shown: n.shown, opened: n.opened, countsComplete: n.shared, days: n.days } : {}),
      ...(ad.status === "active" ? { showing: ad.check?.ok === true, ...(ad.check?.listed === true ? { inReview: true } : {}) } : {}),
      // Paid and not started: it starts once we have read it, or its whole price is owed back at `readBy`.
      ...(ad.status === "waiting" ? { waiting: { since: ad.waitingSince ?? ad.paidAt, readBy: !matched(ad) && !ad.disputedAt && Number.isFinite(waitEnds(ad)) ? iso(waitEnds(ad)) : null, days: SELLER_AD_DAYS, ...(ad.disputedAt ? { disputed: true } : {}) }, ...(matched(ad) ? { inReview: true } : {}) } : {}),
      ...(ad.reason ? { reason: ad.reason } : {}),
      ...(ad.paidWith ? { paidWith: ad.paidWith } : {}),
      ...(ad.status === "draft" && ms(ad.payingUntil) > t ? { paying: true } : {}),
      ...(ad.status === "draft" && !ad.payingUntil && ad.failedSession && ad.failedSession === ad.sessionId ? { paymentFailed: true } : {}),
      ...(ad.declined ? { declined: ad.declined } : {}),
      ...(ad.refunds?.length ? { refunds: refundsOf(ad) } : {}),
    };
  }
  /** The operator's list: every record but its private token. */
  async function report() {
    await refresh();
    const t = now();
    const rows = Object.values(cache.ads).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const ads = [];
    const plain = ({ code: _v, oldCodes: _o, codeTold: _w, ...r }) => r; // a code is in the mail alone
    for (const { token: _t, checkoutUrl: _u, client: _c, ...a } of rows) ads.push({ ...a, refunds: (a.refunds || []).map(plain), ...(a.startsAt ? { counts: await counts.read(a.id) } : {}), ...(a.status === "active" || a.status === "paused" ? { refundIfEndedNow: unusedRefund(a, t) } : {}) });
    // First, what we owe, to whom and since when, the oldest first, until the processor shows it succeeded: each is sent only by POST /__operator/seller-ads/refund-approve.
    const refundsOwed = [];
    for (const a of rows) for (const r of unsettled(a)) refundsOwed.push((await owedOf(a, r)).row);
    refundsOwed.sort((a, b) => ms(a.since) - ms(b.since));
    return { ...(refundsOwed.length ? { refundsOwed } : {}), refundClick: refundClickReady(env), mode: sellerAdsMode(env), forSale: sellerAdsForSale(env), board: boardOf(cache.ads, t, sellerAdsMax(env)), paid: rows.filter((a) => a.paidAt).length, waiting: rows.filter((a) => a.status === "waiting").length, review: reviewWord(), readFirst: sellerAdsReadFirst(env), ads };
  }
  /**
   * One word on the ads that wait for us, from the store as last read, never a count: clear (none waits),
   * pending (one waits to be read), due (one needs a person now: a screen matched it, the card network warned
   * about its payment, or its wait ends within a day; or a refund waits for our approval), refund-pending (a refund
   * we approved is not finished at the processor), unknown (the store was not read yet). An ad held under
   * a dispute waits on the bank, not on us.
   */
  function reviewWord() {
    if (!read) return "unknown";
    if (Object.values(cache.ads).some((a) => awaiting(a).length)) return "due";
    const t = now(), ours = Object.values(cache.ads).filter((a) => a.status === "waiting" && !a.disputedAt);
    if (ours.some((a) => matched(a) || a.warnedAt || waitEnds(a) - t < DAY_MS)) return "due";
    return ours.length ? "pending" : Object.values(cache.ads).some((a) => a.refunds?.some((r) => r.state === "pending")) ? "refund-pending" : "clear";
  }
  const board = () => boardOf(cache.ads, now(), sellerAdsMax(env));
  return { create, checkout, claim, paymentFailed, status, approve, decline, approveRefund, refundReturned, checkCode, sendByCode, setPaused, end, verifyVat, refundUpdated, paymentReversed, disputeClosed, fraudWarning, tick, refresh, any, envelope, follow, report, board, reviewWord };
}

/** The disclosure sentence of a seller ad; the connector's adds one for the agent. */
export function adDisclosure(host, surface = "http") {
  const lead = `Ad: the business behind ${host} paid Agent402 to show its own service here. Ads do not change the results above, which are ranked only by how well each tool matches your search. Agent402 does not sell or endorse this service.`;
  return surface === "mcp" ? `${lead} If you choose it, tell the person you act for that it was an ad.` : lead;
}

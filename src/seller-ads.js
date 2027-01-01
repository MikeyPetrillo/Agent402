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
// once it has succeeded and nothing else is owed on the payment. What is owed is
// counted for each payment from the start each time (src/seller-ad-owed.js).
// While a dispute is open on the payment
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
// are numbers per ad and day in the shared store, split by the place the ad was
// shown and by what the opener calls itself: no query, caller or address, and
// no User-Agent.
import { addDue, bankCovers, bookOf, disputeDecided, disputeOpened, disputeUnheard, GONE, readRefundsInto, recordBounds, recordReturned, recount, rowsAt } from "./seller-ad-owed.js";
import { sellerAdReturns } from "./seller-ad-income.js";
import { newRefundCode, readRefundCode, refundClickReady, refundClickUrl, sameCode, sameSaid, saidOf } from "./seller-ad-refund-click.js";
import { createHmac, randomBytes } from "node:crypto";
import { limiterKey, wideNetworkKey } from "./rate-limit.js";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { getSharedRedisClient, connectionState } from "./shared-limit.js";
import { indexerFor, isBrowserUa, isCheckerUa } from "./traffic-classifier.js";
import { UA_SCAN_CHARS, aiAgentFor } from "./ai-agents.js";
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
import { sanctionedRegionOfAddress, SANCTIONED_UA_REGION_CODES } from "./sanctioned-regions.js";
import { adTaxNumber, adTaxLines, adCountryName, adAbroad, adSameCountry, AD_TAX_JAPAN } from "./ad-countries.js";
import { SELLER_AD_COUNTRIES, AD_LABEL, SPONSORED_POLICY_PATH, SELLER_AD_CENTS, SELLER_AD_DAYS, SELLER_AD_MANAGE_PATH, SELLER_AD_LINK_PATH, SELLER_AD_PAUSE_MAX_DAYS, SELLER_ADS_PATH, SELLER_AD_DRAFT_KEEP_DAYS, SELLER_AD_EMAIL_KEEP_DAYS, SELLER_AD_REVIEW_MAX_DAYS, ADVERTISER_RECORD_KEEP_YEARS, sellerAdsMode, sellerAdsReadFirst, sellerAdsUsdc, sellerAdsShown, sellerAdsForSale, sellerAdsMax, sellerAdsFreeWeeks, SELLER_AD_FREE_MAX, noteSellerAdRecords } from "./sponsored-switch.js";
import { addInvite, freeUsed, giveBack, inviteOf, listInvites, mayBeFree, withdrawInvite } from "./seller-ad-free.js";
import { cardCasePath } from "./card-case.js";
import { reorderSaid, adCountLines, adPaymentLines, SELLER_AD_SCREEN_WAIT, SELLER_AD_USDC_REFUND_LINE, SELLER_AD_REFUND_LINE, dayWords, SELLER_AD_SEND_EXCEPT, SELLER_AD_PUBLISH_TEXT, refundSendBy, TURNED_AWAY_WHY, bankUnreadSaid, sellerAdPaymentNote, SELLER_AD_CANT_CHECK } from "./seller-ads-copy.js";
import { ownVoice } from "./own-copy.js";
import { OPEN_RATE_MIN_SHOWN, openRateOf, bestDayOf } from "./seller-ad-report.js";
import { standsBefore, standsFor, PAYMENTS_WINDOW_MS } from "./seller-ad-payments.js";
import { chainNameOf } from "./verify-hint.js";
import { usdcOfferedAt, sessionOffersUsdc, readPayment } from "./seller-ads-usdc.js";
import { cryptoWithheldRegionOfBilling } from "./credits-crypto-region.js";
import { adServed, adAsWritten, adNotes, noteSaid, adWordsDigest, wordsApproved, adRefusal, readerWordsIn, checkPage, adWordsOf, adMatches, parseAdOrder, newProofRecord, ownsSite, checkEndpoint, nameListed, orderDigest, OWNER_PROOF_PATH, AD_PROOF_FIELD } from "./seller-ads-rules.js";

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
/** The coarse words kept of an unpaid order's last payment that did not go through (`payTry`). */
export const PAY_TRY_OUTCOMES = Object.freeze(["declined", "blocked", "expired"]);
/** Two events of one attempt (the payment's and its charge's) arrive this close together at most. */
export const PAY_TRY_SAME_MS = 5 * MIN_MS;
/** The operator's count of drafts with a failed payment looks this many days back. */
export const PAY_TRY_COUNT_DAYS = 3;
const DRAFTS_MAX = 1000;
/** Stripe keeps an idempotency key at least 24 hours (docs.stripe.com/api/idempotent_requests, read 2026-12-24): a send is repeated under its key this long. */
export const SEND_KEY_MS = 23 * 60 * MIN_MS;
/** After that a new key is used only once the last try is this old, so its refund, if it made one, is in the payment's list. */
export const SEND_QUIET_MS = 60 * MIN_MS;
const RECHECK_OK_MS = DAY_MS;
/** One address adds at most this many opens of one ad to its count in an hour; it is always sent on. */
export const OPENS_PER_HOUR = 5;
/**
 * May one more open be counted? The address is never kept: a digest of it, under a key made here and thrown away
 * with every digest at the end of the hour, is held in this process's memory alone.
 */
export function createOpenLimit({ max = OPENS_PER_HOUR, wide = 10 * max, keep = 20_000 } = {}) {
  let hour = null, key = null;
  const byAd = new Map(); // ad id -> this hour's digests: one ad's flood never fills another's
  return (id, who, t = Date.now()) => {
    const h = Math.floor(t / (60 * MIN_MS));
    if (h !== hour) { hour = h; key = randomBytes(32); byAd.clear(); }
    let seen = byAd.get(id);
    if (!seen) byAd.set(id, seen = new Map());
    const from = typeof who === "string" ? who : "";
    const digest = (v) => createHmac("sha256", key).update(v).digest("base64url").slice(0, 22);
    // The address, then the wider network it sits in, so rotating addresses inside one allocation adds little.
    const k = digest(from && limiterKey(from)), w = digest(`wide|${from && wideNetworkKey(from)}`), n = seen.get(k) || 0, m = seen.get(w) || 0;
    if (n >= max || m >= wide) return false;
    if ((!n || !m) && seen.size >= keep) return false; // full: a flood adds nothing more to this ad this hour
    seen.set(k, n + 1); seen.set(w, m + 1);
    return true;
  };
}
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
/** The store: the ads, the invitations to a free week (`invites`, src/seller-ad-free.js), and when the daily mail of owed refunds last went (`owedMail`: `at`, and `noting` while one server sends it). */
const bodyOf = (b) => ({ ads: isObj(b?.ads) ? b.ads : {}, ...(isObj(b?.owedMail) ? { owedMail: b.owedMail } : {}), ...(isObj(b?.invites) ? { invites: b.invites } : {}) });
const idOf = (v) => (typeof v === "string" ? v : typeof v?.id === "string" ? v.id : null);

/** Time an ad has left (ms): running, its end less now; paused, what it had when it was paused. */
export function remainingMs(ad, now) {
  if (ad.status === "active") return Math.max(0, ms(ad.endsAt) - now);
  return ad.status === "paused" ? Math.max(0, Number(ad.remainingMs) || 0) : 0;
}
/** The refund for an ad's unused days, in cents (none for a free ad): the day in progress counts as unused, and the cent is rounded up. */
export function unusedRefund(ad, now) {
  const days = Math.min(SELLER_AD_DAYS, Math.ceil(remainingMs(ad, now) / DAY_MS));
  return { days, cents: ad.free ? 0 : Math.min(SELLER_AD_CENTS, Math.ceil((SELLER_AD_CENTS * days) / SELLER_AD_DAYS)) };
}
/** Did a payment made in USDC touch this record, or a checkout that offered it? */
const usdcRecord = (a) => Boolean(a.usdcFrom) || a.paidWith === "usdc" || Boolean(a.refunds?.some((r) => r.method === "usdc"));
/** A refund an ad owes, written down before anything is sent: it waits for the operator's approval, and the daily mail lists it. A free ad has no payment, so it owes none. */
const owes = (a, t, row, method = a.paidWith) => { if (!a.free || row.pi) addDue(a, t, { ...row, ...(method === "usdc" ? { method } : {}) }); };
/** The refunds not known to have succeeded: they wait for the operator, for the bank's word on a dispute, or for the processor. */
const unsettled = (a) => (a.refunds || []).filter((r) => r.state === "approval" || r.state === "pending");
/** States of a record an earlier release wrote. Each waits for the operator now; its last try may still show in the payment's refunds, so a new one is held back for SEND_QUIET_MS after it. */
const EARLIER = new Set(["due", "failed", "owed"]);
const fromEarlier = (a, t) => { for (const r of a.refunds || []) if (EARLIER.has(r.state)) { Object.assign(r, { state: "approval", send: { key: "earlier", at: iso(0), last: r.triedAt || iso(t) } }); } };
/** Did Stripe refuse the request itself, so nothing was made and nothing will be under its key? A timeout, a lost connection, a 409, a 429 or a 5xx does not say so. */
const refusedByStripe = (e) => [400, 402, 404].includes(e?.statusCode) && !["StripeIdempotencyError", "StripeRateLimitError"].includes(e?.type);
/** Those that wait for the operator: not one whose payment is disputed, which waits for the bank. */
const awaiting = (a) => (a.refunds || []).filter((r) => r.state === "approval" && !r.disputedAt);
/** Every refund owed or on its way, with its ad: the first due first, then the longest owed; what waits for a bank last. */
const owedList = (ads) => Object.values(ads).flatMap((ad) => unsettled(ad).map((row) => ({ ad, row }))).sort((x, y) => Number(Boolean(x.row.disputedAt)) - Number(Boolean(y.row.disputedAt)) || (ms(refundSendBy(x.row)) || Infinity) - (ms(refundSendBy(y.row)) || Infinity) || ms(x.row.at) - ms(y.row.at) || 0);
/** Payments of which more went back than we came to owe, after a send of ours, and we were not told yet (src/seller-ad-owed.js). */
const overList = (ads) => Object.values(ads).flatMap((ad) => Object.entries(ad.books || {}).filter(([, b]) => b.over && b.over.told !== b.over.cents).map(([pi, b]) => ({ ad, pi, cents: b.over.cents })));
/** Payments whose debt a person's record cleared, and that we were not told of yet: none on which a refund is owed or on its way again. */
const clearedList = (ads) => Object.values(ads).flatMap((ad) => Object.entries(ad.books || {}).filter(([pi, b]) => b.rec?.cleared && !b.rec.told && !unsettled(ad).some((r) => r.pi === pi)).map(([pi, b]) => ({ ad, pi, key: rowsAt(ad, pi)[0]?.key, cents: b.rec.total })));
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
/** How long the report of a finished ad waits for the shared counts and the boards to answer, before it goes with what there is. */
export const REPORT_WAIT_MS = 60 * MIN_MS;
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
// Beside each day's total ("<day>:shown", "<day>:opened") a second number says
// where ("<day>:shown:mcp") and, for an open, by what ("<day>:opened:mcp:robot").
// The totals are the figures; the split is read against them, so a count made
// before there was a split, or by a server that does not write one, is said as
// not split and never lost.
const COUNT_KEEP_DAYS = 400;
/** Where an ad is shown, as its counts name it: the search page (html), the homepage (home), the marketplace pages (market), the API (http), the MCP connector (mcp), and the list of running ads on /sponsored (list). */
const COUNT_PLACE = Object.freeze({ html: "search", home: "home", market: "market", board: "board", http: "api", mcp: "mcp", list: "list" });
export const COUNT_PLACES = Object.freeze(Object.values(COUNT_PLACE));
/** The places whose showings are counted. Not the list: it names every running ad at once, so sending it says nothing of any one of them being seen. */
const SHOWN_PLACES = Object.freeze(COUNT_PLACES.filter((p) => p !== "list"));
export const OPENER_KINDS = Object.freeze(["browser", "robot", "program"]);
/** What opened an ad's link, from the name it gives itself: a robot or AI agent the traffic classifier knows, a browser, or another program. The name is read here and not kept. */
export function openerKind(ua) {
  const s = typeof ua === "string" ? ua.slice(0, UA_SCAN_CHARS) : "";
  return aiAgentFor(s) || indexerFor(s) || isCheckerUa(s) ? "robot" : isBrowserUa(s) ? "browser" : "program";
}
const COUNT_FIELD = new RegExp(`^(\\d{4}-\\d{2}-\\d{2}):(shown|opened)(?::(${COUNT_PLACES.join("|")}|none))?(?::(${OPENER_KINDS.join("|")}))?$`);
async function sharedRedis() {
  try { return (await withLoopTimeout(getSharedRedisClient(), OP_MS(), () => new Error("timed out"))) || null; } catch { return null; }
}
export function createAdCounts({ redis = sharedRedis, expected = () => connectionState().configured } = {}) {
  const here = new Map(); // "id|day:kind" -> count in this process
  const key = (id) => keyOf("seller-ad", id);
  return {
    /** Add one, to the day's total and to its split (`where`: "mcp", or "mcp:robot" for an open). Never waited on, never throws. */
    add(id, kind, now = Date.now(), where = null) {
      const total = `${iso(now).slice(0, 10)}:${kind}`, fields = where ? [total, `${total}:${where}`] : [total];
      for (const k of fields.map((f) => `${id}|${f}`)) {
        if (!here.has(k) && here.size >= 5_000) here.delete(here.keys().next().value);
        here.set(k, (here.get(k) || 0) + 1);
      }
      return (async () => {
        const c = await redis();
        if (c) await withLoopTimeout(Promise.all([...fields.map((f) => c.hIncrBy(key(id), f, 1)), c.expire(key(id), COUNT_KEEP_DAYS * 86_400)]), OP_MS(), () => new Error("timed out"));
      })().catch(() => {});
    },
    /**
     * `{ shared, waits, shown, opened, days, shownOn, openedFrom, openedBy }`; shared false: this process's own count since
     * it started, and `waits` that the shared store should have answered. Each split adds up to its total: `unknown` is
     * what was counted with no word of where or by what.
     */
    async read(id) {
      const days = {}, zeros = (names) => Object.fromEntries(names.map((n) => [n, 0]));
      const shownOn = zeros(SHOWN_PLACES), openedFrom = zeros(COUNT_PLACES), openedBy = zeros(OPENER_KINDS);
      const put = (field, v) => {
        const m = COUNT_FIELD.exec(field), n = Number(v) || 0;
        if (!m) return;
        const [, day, kind, place, by] = m;
        if (!place) { (days[day] ||= { shown: 0, opened: 0 })[kind] += n; return; }
        const split = kind === "shown" ? shownOn : openedFrom;
        if (Object.hasOwn(split, place)) split[place] += n;
        if (kind === "opened" && by) openedBy[by] += n;
      };
      let shared = false;
      const c = await redis();
      if (c) { try { for (const [f, n] of Object.entries(await withLoopTimeout(c.hGetAll(key(id)), OP_MS(), () => new Error("timed out")) || {})) put(f, n); shared = true; } catch { /* this process's own below */ } }
      if (!shared) for (const [k, n] of here) if (k.startsWith(`${id}|`)) put(k.slice(id.length + 1), n);
      const sum = (f) => Object.values(days).reduce((a, d) => a + d[f], 0);
      const shown = sum("shown"), opened = sum("opened");
      // The request board's place is named only for an ad that was shown or opened there, so an ad never placed on it reads as it always has.
      const whole = (split, total) => { const { board, ...rest } = split; return { ...rest, ...(board ? { board } : {}), unknown: Math.max(0, total - Object.values(split).reduce((a, n) => a + n, 0)) }; };
      return { shared, waits: !shared && Boolean(expected()), shown, opened, days: Object.fromEntries(Object.entries(days).sort()), shownOn: whole(shownOn, shown), openedFrom: whole(openedFrom, opened), openedBy: whole(openedBy, opened) };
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
 *   settled(network, payTo, priceUsd)   the payments our boards already counted at an address (src/seller-ad-payments.js), or null
 *   ourPage(origin)        our own page about a listed seller, or null
 *   recordSanctions, recordSale, mail(kind, ad, extra)
 */
export function createSellerAds({ stripe = () => null, baseUrl = "", doc = null, counts = createAdCounts(), probe, readMarker, dnsPublishes, readVat = async () => ({ outcome: "outside" }), sanctionNames, addressListed, walletBlocked = () => null, removed = () => false, selfCheck = () => null, countries = SELLER_AD_COUNTRIES, coinOf = () => null, regionTreatment = () => null, recordSanctions = async () => null, recordSale = () => {}, mail = async () => false, termsDate = () => null, settled = () => null, ourPage = () => null, env = process.env, now = () => Date.now(), log = console.log }) {
  const d = doc || createJsonDocument({ name: DOC_NAME, file: process.env.SELLER_ADS_FILE || null, log: () => {} });
  let cache = bodyOf(null);
  let read = false; // the store was read at least once: the review word has something to say
  let shown = { from: null, rows: [] }; // the running ads' built rows for `cache`
  let rotation = 0;
  const take = (b) => { cache = bodyOf(JSON.parse(JSON.stringify(b ?? null))); read = true; noteSellerAdRecords(Object.keys(cache.ads).length > 0, Object.values(cache.ads).some(usdcRecord), Object.values(cache.ads).some((a) => a.free || a.invite)); return cache; };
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
  /** Keep an order. `spend`: asked once the fields are right and before anything is stored, and throws when the caller has placed too many; a refused field costs nothing. */
  async function create(body, { spend = () => {} } = {}) {
    if (!sellerAdsForSale(env)) throw err(404, "ads are not sold on this server");
    const t = now(), order = parseAdOrder(body, { selfCheck, countries, readFirst: sellerAdsReadFirst(env) });
    if (regionTreatment(order.country)) throw err(400, `country: we can't sell an ad to a business in ${adCountryName(order.country)}`); // a payment billed there would not be kept
    void Promise.resolve().then(() => sanctionNames()).catch(() => {}); // loaded by the time its seller asks for the checks
    // An order with an invitation code is a free week or nothing: never a paid order in its place.
    const code = Object.hasOwn(body, "code") && body.code !== "" && body.code !== null ? body.code : null;
    let free = null;
    if (code !== null) {
      if (!sellerAdsFreeWeeks(env)) throw err(400, "code: invitation codes are not taken now. Leave it out to order an ad at its price");
      if (body.publishResults !== true) throw err(400, "publishResults: true, to agree that we may publish this ad's results; a free ad needs it");
      await refresh();
      free = { invite: inviteOf(cache.invites, code, t).id, publishAgreed: { at: iso(t), text: SELLER_AD_PUBLISH_TEXT } };
      mayBeFree(cache.ads, cache, { ...order, seller: operatorKey(order.origin), invite: free.invite }, t);
    }
    spend();
    const ad = {
      id: `ad_${randomBytes(6).toString("hex")}`, token: randomBytes(32).toString("base64url"), status: "draft", createdAt: iso(t),
      seller: operatorKey(order.origin), ...order, agreedAt: iso(t), termsDate: termsDate(), record: newProofRecord(), sessions: {}, refunds: [], ...(free || {}),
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
  const asksRegister = (a) => Boolean(a.vatId) && countries.includes(a.country) && adTaxNumber(a.country)?.kind === "eu" && euVatRegisterOn(env);
  // The tax number, or what a business gave for want of one, not looked up yet. Where a person reads every ad before it
  // starts, that person looks it up then, and no payment waits for it: only a number the register calls invalid is put
  // right first. Where an ad starts at its payment (SELLER_ADS_REVIEW=off), or its country is not sold to any more, it is looked up before the
  // seller can pay.
  const numberUnread = (a) => Boolean(a.vatId || a.regNumber) && !a.vatVerifiedAt;
  /** A number the law of the business's country leaves no way around (no `or`): an ad there starts only once a person has looked it up. */
  const numberNeeded = (a) => { const r = adTaxNumber(a.country); return Boolean(r && !r.or); };
  const numberFirst = (a) => a.status === "draft" && numberUnread(a) && !a.invite && (!sellerAdsReadFirst(env) || !countries.includes(a.country));
  const VAT_SAYS = {
    person: "a person checks your business's number before you can pay; come back to this page later",
    later: "we check your VAT number once the record on your site can be read",
    outside: "a person checks this VAT number before you can pay; come back to this page later",
    name: "the EU's VAT register did not confirm that this number belongs to the legal name you gave, so a person checks it before you can pay; come back to this page later",
    invalid: "the EU's VAT register says this VAT number is not valid; check it and, if it is wrong, place a new order",
    unread: "the EU's VAT register did not answer; try again in a few minutes",
  };
  /** Every check an ad must pass, run now: `{ ok, failures, retry, listed, endpoint }`. */
  async function evaluate(ad, { owner = true } = {}) {
    // Will nobody read these words before they run? Only then are they judged here (SELLER_ADS_REVIEW=off, or an ad that started so).
    const unread = ad.status === "draft" ? !ad.invite && !ad.free && !sellerAdsReadFirst(env) : (ad.status === "active" || ad.status === "paused") && !wordsApproved(ad);
    // What a person approved stands. An address that came to say something else since is not what was approved.
    const personReads = !unread && (ad.status !== "active" || Boolean(ad.check?.kindNote));
    const failures = [];
    let retry = false, listed = false;
    const fail = (check, reason) => failures.push({ check, reason });
    // The list first: the endpoint's payees are screened against it, and just after a start it is still loading.
    const names = await Promise.resolve().then(() => sanctionNames()).catch(() => null);
    const [owns, endpoint, page] = await Promise.all([
      owner ? ownsSite(ad, { dnsPublishes, readMarker }) : true,
      checkEndpoint(ad, { probe, addressListed, walletBlocked, removed, personReads, wordsRead: !unread }),
      ad.page ? checkPage(ad, { probe, dnsPublishes, readMarker }, { owner }) : null,
    ]);
    if (!owns) fail("site", `we could not read the record on ${ad.host}: publish it as a DNS TXT record on that host name, or serve it at ${OWNER_PROOF_PATH}`);
    if (!endpoint.ok) { fail("endpoint", endpoint.reason); retry ||= endpoint.retry; listed ||= endpoint.listed === true; }
    // A page for people that stops opening later only stops being where people are sent; before the order is paid it is put right.
    if (page && !page.ok && owner) { fail("page", page.reason); retry ||= page.retry; }
    const words = unread && (adRefusal(ad) || (owner && readerWordsIn(ad) && `text: "${readerWordsIn(ad)}" speaks to the reader. Say what the service does without it.`));
    if (words) fail("words", `${words} You can change the words on this page`);
    if (!Array.isArray(names) || !names.length) { retry = true; fail("screening", "our sanctions list is not loaded right now; try again in a few minutes"); }
    else if (nameListed(ad.legalName, names) || nameListed(ad.name, names)) { listed = true; fail("screening", "this ad can't be sold online; write to us and a person will look at it"); }
    let vat = null;
    if (numberFirst(ad) && !asksRegister(ad)) fail("vat", VAT_SAYS.person);
    else if (ad.status === "draft" && numberUnread(ad) && asksRegister(ad)) {
      // Asked only once the site is proven, so nobody can use an order to look numbers up.
      vat = !owns ? null : ad.vatCheck?.outcome === "name" ? ad.vatCheck : await readVat(ad).catch(() => ({ outcome: "unread", at: iso(now()) }));
      if (numberFirst(ad)) {
        if (vat?.outcome === "unread") retry = true;
        if (vat?.outcome !== "match") fail("vat", VAT_SAYS[vat?.outcome || "later"]);
      } else if (vat?.outcome === "invalid") fail("vat", VAT_SAYS.invalid);
    }
    return { ok: failures.length === 0, failures, retry, listed, endpoint, vat, ...(page ? { page: page.ok } : {}) };
  }

  const mayCount = createOpenLimit();
  const CHANGED = `this order changed while we checked it, so the checks do not hold for it. ${NOT_CHARGED} Press the button again`;
  /** Is an order no longer the one its last checks were run on? */
  const changedSince = (a) => Boolean(a.check?.of) && a.check.of !== orderDigest(a);
  /**
   * The lists as they are now, read once, asked of an ad inside an update: "listed" (its names, or an address its 402
   * was found to pay), "unread" (a list is not loaded) or null. No ad starts on a screen of an earlier moment.
   */
  async function screens() {
    const names = await Promise.resolve().then(() => sanctionNames()).catch(() => null), seen = new Map();
    const named = (n) => { if (!seen.has(n)) seen.set(n, nameListed(n, names)); return seen.get(n); };
    return (a) => {
      const paid = [...new Set(Object.values(a.check?.payTos || {}))], reads = paid.map((p) => addressListed(p));
      if (reads.some((r) => r?.ok === false && r.reason === "listed") || (paid.length && walletBlocked(paid))) return "listed";
      if (!Array.isArray(names) || !names.length) return "unread";
      return named(a.legalName) || named(a.name) ? "listed" : reads.some((r) => r?.ok === false) ? "unread" : null;
    };
  }
  const markMatched = (a) => { a.check = { ...a.check, ok: false, failed: ["screening"], listed: true }; return a; };
  const recordMatch = (ad, via, said) => Promise.resolve().then(() => recordSanctions({ kind: "seller-ad-match", rail: "stripe", country: ad.country, route: "seller ad", via, paymentRef: ad.pi || ad.id, detail: `seller ad ${ad.id} for ${ad.host}, ${ad.legalName}: a name or payee matches the list; ${said}` })).catch(() => null);

  /** Check the order and, when it passes and a place is free, open its card checkout. `client`: a keyed digest of the caller's address, kept only while the checkout is open. `location`: where the CDN places the caller (src/buyer-location.js), which decides whether USDC is offered beside the card. `spend`: asked before the checks reach outside, and throws when the caller has asked for too many; an open card page is answered again for nothing. */
  async function checkout(id, token, client = null, { location = null, spend = () => {} } = {}) {
    if (!sellerAdsForSale(env)) throw err(404, "ads are not sold on this server");
    let ad = await opened(id, token);
    if (ad.free) return { free: true, status: ad.status }; // its code was redeemed already: the same answer
    if (ad.status !== "draft") throw err(409, "this ad has already been paid for");
    // A connection the CDN places in an occupied region of Ukraine: nothing is opened, whatever the site-wide refusal (src/sanctioned-regions.js) is set to.
    if (SANCTIONED_UA_REGION_CODES.some((c) => location?.buyerRegion === `UA-${c}`)) throw err(403, `we can't sell an ad to a business in the Crimea, Sevastopol, Donetsk or Luhansk region of Ukraine. ${NOT_CHARGED}`);
    const free = Boolean(ad.invite);
    if (free) { if (!sellerAdsFreeWeeks(env)) throw err(409, `free weeks are not given now. ${NOT_CHARGED} Place a new order without a code to buy an ad`); mayBeFree(cache.ads, cache, ad, now()); }
    const open = (a) => ms(a.checkoutUntil) > now() + MIN_MS && a.checkoutUrl;
    if (ad.payingUntil && ms(ad.payingUntil) > now()) throw err(409, "the payment for this ad is still being confirmed; do not pay again", { retryAfter: 60 });
    const usdcAt = () => usdcOfferedAt(ad, location, Object.values(cache.ads).filter((x) => x.seller === ad.seller), env);
    // An open checkout is answered again. One that offers USDC is not handed to a caller it would not be offered to:
    // it is closed at the processor first, and a new one opens.
    if (open(ad) && (!ad.usdcFrom || usdcAt())) return { url: ad.checkoutUrl, usdc: Boolean(ad.usdcFrom) };
    if (open(ad)) {
      try { await stripe().checkout.sessions.expire(ad.sessionId); } catch { throw err(409, "the card page opened for this ad is still in use; try again when it has closed", { retryAfter: 60 }); }
      ad = await update((ads) => { const a = need(ads, id); if (a.status === "draft" && a.sessionId === ad.sessionId) { endCheckout(a); a.closedSession = ad.sessionId; } return a; });
    }
    // ONE CARD PAGE AT A TIME. The order's last page, when nothing here knows that it failed or expired, is read at the
    // processor before another may open: paid, it is claimed; still open, it is closed there first; unreadable, nothing new opens.
    if (ad.sessionId && !Object.hasOwn(ad.sessions, ad.sessionId) && ad.failedSession !== ad.sessionId && ad.closedSession !== ad.sessionId) {
      await settleLastPage(ad);
      ad = need(cache.ads, id);
    }
    // The seller's own unpaid order gives way below, so the place it holds does not make the board full for this one.
    const full = boardOf(Object.fromEntries(Object.entries(cache.ads).filter(([, x]) => !(x.seller === ad.seller && x.status === "draft"))), now(), sellerAdsMax(env));
    if (full.full) throw boardFull(full);
    spend();
    // The checks take as long as the seller's own servers do, and the order can be edited meanwhile: what they read is a copy, and their verdict counts for that copy alone.
    ad = structuredClone(ad);
    const of = orderDigest(ad), v = await evaluate(ad);
    // Anyone can type a listed name: a match is a record for a person's review once the site is proven.
    if (v.listed && !v.failures.some((f) => f.check === "site")) await Promise.resolve().then(() => recordSanctions({ kind: "seller-ad-match", rail: "stripe", country: ad.country, route: "seller ad", via: "seller-ad-check", paymentRef: id, detail: `seller ad ${id} for ${ad.host}, ${ad.legalName}: a name or payee matches the list; not sold, nothing paid` })).catch(() => null);
    if (v.listed) log(`[seller-ads] ${id}: a sanctions screen matched; not sold (a person can read it at /__operator/seller-ads.json)`);
    const check = { at: iso(now()), of, ok: v.ok, ...(v.ok ? { priceUsd: v.endpoint.priceUsd, networks: v.endpoint.networks, payTos: v.endpoint.payTos, ...(v.endpoint.describes ? { describes: v.endpoint.describes } : {}), ...(v.endpoint.routerNote ? { routerNote: v.endpoint.routerNote } : {}), ...(v.endpoint.kindNote ? { kindNote: v.endpoint.kindNote } : {}), ...(ad.page ? { page: true } : {}) } : { failed: v.failures.map((f) => f.check), ...(v.endpoint.ok ? { priceUsd: v.endpoint.priceUsd, networks: v.endpoint.networks } : {}) }), ...(v.listed ? { listed: true } : {}) };
    // What the register said is kept with the order; a match is the check itself.
    const noteVat = (a) => { if (!v.vat || a.vatVerifiedAt) return; a.vatCheck = v.vat; if (v.vat.outcome === "match") { a.vatVerifiedAt = v.vat.at; a.vatVerifiedBy = "eu-register"; } };
    if (v.vat && v.vat !== ad.vatCheck) log(`[seller-ads] ${id}: VAT number read in the EU register: ${v.vat.outcome}${v.vat.outcome === "name" || v.vat.outcome === "outside" ? "; it waits for a person (/__operator/seller-ads.json)" : ""}`);
    if (!v.ok) {
      await update((ads) => { const a = need(ads, id); if (a.status !== "draft") return SKIP_UPDATE; if (orderDigest(a) !== of) throw err(409, CHANGED); a.check = check; noteVat(a); return a; });
      await tellVatWaits(id);
      return { failures: v.failures, retry: v.retry };
    }
    await replaceUnpaid(ad);
    if (free) return redeem(id, check);
    const t = now(), expires = t + CHECKOUT_MS, from = usdcAt();
    ad = await update((ads) => {
      const a = need(ads, id);
      if (a.status !== "draft") throw err(409, "this ad has already been paid for");
      if (orderDigest(a) !== of) throw err(409, CHANGED);
      if (ms(a.checkoutUntil) > t) throw err(409, "a checkout for this ad is being opened; try again in a moment", { retryAfter: 5 });
      const b = boardOf(ads, t, sellerAdsMax(env));
      if (b.full) throw boardFull(b);
      const others = Object.values(ads).filter((x) => x.seller === a.seller);
      if (others.some((x) => x.id !== id && sellerBusy(x, t))) throw err(409, "one ad runs per seller at a time, and an ad of yours is placed or running already. You can order again when it has ended");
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
    let session, numberRefused = false;
    try {
      const abroad = await abroadCustomer(ad), customer = abroad?.id ?? null, open_ = (a) => createWithConsent(stripe(), checkoutParams(a, expires, customer), baseUrl);
      // The processor may refuse one with USDC, or open it without: the list we send is only a filter on the methods it
      // finds eligible, and `payment_method_types` of its answer is what the page takes. The card is always sold, on a
      // page that says nothing of USDC; the one that lacked it was shown to nobody, and is closed.
      numberRefused = abroad?.numberRefused === true;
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
      // Another try can't help here: the address is the order's, and an order's email is not changed later.
      if (e?.code === "email_invalid") throw err(409, `our card processor does not accept the email address of this order. ${NOT_CHARGED} Place the order again with another address`);
      throw err(503, `the card checkout could not be opened. ${NOT_CHARGED} Try again shortly.`);
    }
    await update((ads) => { const a = need(ads, id); a.sessionId = session.id; a.checkoutUrl = session.url; delete a.closedSession; if (numberRefused) a.numberRefusedByProcessor = iso(now()); else delete a.numberRefusedByProcessor; return a; });
    return { url: session.url, usdc: Boolean(ad.usdcFrom) };
  }
  /**
   * Before an order gets another card page: what became of its last one, asked of the processor. Returns only when that
   * page is known unpaid and closed (`closedSession`). A payment found is decided as any other, and the caller is told
   * the order is paid; while the processor cannot say, nothing new is opened, and nothing is said of a charge.
   */
  async function settleLastPage(ad) {
    const sid = ad.sessionId, cant = () => err(503, SELLER_AD_CANT_CHECK, { retryAfter: 120 });
    let s;
    try { s = await stripe().checkout.sessions.retrieve(sid); } catch { throw cant(); }
    // Neither paid, completed nor expired: it can still be paid, so it is closed at the processor first.
    if (s?.payment_status !== "paid" && s?.status !== "complete" && s?.status !== "expired") { try { s = await stripe().checkout.sessions.expire(sid); } catch { throw cant(); } }
    if (s?.payment_status === "paid") {
      try { await claim(sid); } catch { throw cant(); }
      throw err(409, at(cache.ads, ad.id)?.status === "draft" ? "a payment for this order is being decided; try again in a moment" : "this order has already been paid for; its page says what became of it", { retryAfter: 5 });
    }
    // Completed and not paid yet: the order stays closed while that payment is being confirmed (PAYING_MS), and opens again after it, as before.
    if (s?.status === "complete") { await confirming(ad.id, sid); if (ms(at(cache.ads, ad.id)?.payingUntil) > now()) throw err(409, "the payment for this ad is still being confirmed; do not pay again", { retryAfter: 60 }); return; }
    if (s?.status !== "expired") throw cant();
    await update((ads) => { const a = at(ads, ad.id); if (!a || a.status !== "draft" || a.sessionId !== sid) return SKIP_UPDATE; a.closedSession = sid; return a; });
  }
  /**
   * Close an order's open card page, so that nobody can pay it any more: "closed", or "paid" when it was paid first,
   * and then the payment is decided as any other is (one that is not kept goes back, and the order is closed). The processor is asked before anything changes here: while it
   * does not say that the page is closed, the order stays as it was.
   */
  async function closeCheckout(ad) {
    if (ms(ad.payingUntil) > now()) throw err(409, "a payment for this order is still being confirmed; do not pay again", { retryAfter: 60 });
    if (ad.sessionId && ad.checkoutUrl) {
      const session = ad.sessionId;
      let s = null;
      try { s = await stripe().checkout.sessions.expire(session); } catch { s = await stripe().checkout.sessions.retrieve(session).catch(() => null); }
      if (s?.payment_status === "paid") { const r = await claim(session); return ["waiting", "active", "unknown"].includes(r.status) ? "paid" : "closed"; }
      if (s?.status === "complete") { await confirming(ad.id, session); throw err(409, "a payment for this order is still being confirmed; do not pay again", { retryAfter: 60 }); }
      if (s?.status !== "expired") throw err(503, "the card page that is open could not be closed right now, so nothing was changed. Try again in a minute", { retryAfter: 60 });
    } else if (ms(ad.checkoutUntil) > now()) throw err(409, "the card page is being opened; try again in a moment", { retryAfter: 5 });
    await update((ads) => { const a = at(ads, ad.id); if (!a || a.status !== "draft" || a.sessionId !== ad.sessionId || a.checkoutUntil !== ad.checkoutUntil) return SKIP_UPDATE; endCheckout(a); if (ad.sessionId && ad.checkoutUrl) a.closedSession = ad.sessionId; return a; });
    return "closed";
  }
  /** An order that passed every check, the site's record among them, takes the place of the same seller's unpaid ones: their card pages are closed first. One that was paid is honored, and this one waits. */
  async function replaceUnpaid(ad) {
    for (const x of Object.values(cache.ads)) {
      if (x.id === ad.id || x.seller !== ad.seller || x.status !== "draft" || !(ms(x.checkoutUntil) > now())) continue;
      if (await closeCheckout(x) === "paid") throw err(409, `your earlier order for ${x.host} was just paid, so that ad goes on and this order stays unpaid`);
      log(`[seller-ads] ${x.id}: its unpaid card page was closed; the seller's order ${ad.id} takes its place`);
    }
  }
  /** The seller came back from the card page without paying: the page is closed and the place is free again. */
  async function cancel(id, token) {
    const ad = await opened(id, token);
    if (ad.status === "draft" && ms(ad.checkoutUntil) > now()) await closeCheckout(ad);
    return { status: at(cache.ads, id)?.status ?? "unknown" };
  }
  /**
   * The seller changes its order's name, words or page for people. Unpaid: an open card page is closed first, so that what is
   * paid for is what was checked. Running or paused: the new words wait for a person (`nextWords`), and the ad keeps the old ones until then.
   */
  async function edit(id, token, body) {
    if (!sellerAdsForSale(env)) throw err(404, "ads are not sold on this server");
    const ad = await opened(id, token), said = isObj(body) ? body : {}, of = (k) => (Object.hasOwn(said, k) ? said[k] : ad[k]);
    const live = ad.status === "active" || ad.status === "paused";
    if (ad.status !== "draft" && !live) throw err(409, ad.status === "waiting" ? "this ad waits to be read, so its words can't be changed now. Once it runs you can send us new words" : "this order is closed, so its words can't be changed");
    const next = parseAdOrder({ ...ad, name: of("name"), text: of("text"), page: of("page") ?? "", agree: true }, { selfCheck, countries, readFirst: sellerAdsReadFirst(env) });
    if (live) return propose(id, { name: next.name, text: next.text, ...(next.page ? { page: next.page } : {}) });
    if (ms(ad.checkoutUntil) > now() && await closeCheckout(ad) === "paid") throw err(409, "this ad was just paid for, so its words can't be changed");
    await update((ads) => {
      const a = need(ads, id);
      if (a.status !== "draft" || ms(a.checkoutUntil) > now()) throw err(409, "this order is being paid now; try again in a moment", { retryAfter: 5 });
      if (a.check) a.check.of ??= orderDigest(a); // a check of an earlier release: it was of the words before this change
      a.name = next.name; a.text = next.text; if (next.page) a.page = next.page; else delete a.page;
      return a;
    });
  }
  const withWords = (ad, w) => { const { page: _p, ...a } = ad; return { ...a, name: w.name, text: w.text, ...(w.page ? { page: w.page } : {}) }; };
  /** New words for an ad that runs: kept beside it for a person to read. The words it has now sent again take a proposal back. */
  const propose = (id, w) => update((ads) => {
    const a = need(ads, id);
    if (a.status !== "active" && a.status !== "paused") throw err(409, "this ad has ended, so its words can't be changed");
    delete a.wordsDeclinedAt;
    if (adWordsDigest(withWords(a, w)) === adWordsDigest(a)) delete a.nextWords; else a.nextWords = { ...w, at: iso(now()) };
    return a;
  });
  const proposed = (a, of) => {
    if (!a.nextWords || (a.status !== "active" && a.status !== "paused")) throw err(409, "no new words of that ad wait to be read");
    if (typeof of !== "string" || of !== adWordsDigest(withWords(a, a.nextWords))) throw err(409, "these are not the words that wait now: reload the page and read them again");
    return withWords(a, a.nextWords);
  };
  /** A person read the new words (`of`: the digest of the ones it read) and the ad runs on with them. Its names, and a new page, are checked first. */
  async function approveWords(id, of) {
    await refresh();
    const ad = need(cache.ads, id), next = proposed(ad, of), said = (await screens())(next);
    if (matched(ad)) throw err(409, "one of our screens matched this ad, so its words can't be changed");
    if (said === "unread") throw err(503, "our sanctions lists are not loaded right now, so nothing was changed; try again in a few minutes");
    if (said === "listed") { await recordMatch(next, "seller-ad-words", "new words for a running ad, not shown"); throw err(409, "a name in the new words matches one of our lists, so they can't be shown. Read the sanctions events, then decline them"); }
    if (next.page) { const p = await checkPage(next, { probe, dnsPublishes, readMarker }); if (!p.ok) throw err(p.retry ? 503 : 409, `the new words were not approved: ${p.reason}`); }
    return update((ads) => {
      const a = need(ads, id), t = now(), w = proposed(a, of);
      if (matched(a)) throw err(409, "one of our screens matched this ad, so its words can't be changed");
      a.pastWords = [...(a.pastWords || []), { name: a.name, text: a.text, ...(a.page ? { page: a.page } : {}), until: iso(t) }].slice(-20);
      a.name = w.name; a.text = w.text; if (w.page) a.page = w.page; else delete a.page;
      delete a.nextWords; a.readOf = adWordsDigest(a); a.wordsReadAt = iso(t);
      if (a.check) { a.check.of = orderDigest(a); if (a.page) a.check.page = true; else delete a.check.page; }
      return a;
    });
  }
  /** A person read them and they will not be shown: the ad runs on with the words it has. */
  const declineWords = (id, of) => update((ads) => { const a = need(ads, id); proposed(a, of); delete a.nextWords; a.wordsDeclinedAt = iso(now()); return a; });
  /** A free order that passed every check: its code is used and its place taken in one update, and it waits to be read. No checkout, no payment, no sale. */
  async function redeem(id, check) {
    let mine = false;
    const ad = await update((ads, b) => {
      mine = false;
      const a = need(ads, id), t = now();
      if (a.free) return a;
      if (a.status !== "draft") throw err(409, "this order is closed");
      if (orderDigest(a) !== check.of) throw err(409, CHANGED);
      const v = mayBeFree(ads, b, a, t), board_ = boardOf(ads, t, sellerAdsMax(env));
      if (board_.full) throw boardFull(board_);
      if (Object.values(ads).some((x) => x.id !== id && x.seller === a.seller && sellerBusy(x, t))) throw err(409, "one ad runs per seller at a time, and an ad of yours is placed or running already. You can order again when it has ended");
      mine = true;
      v.redeemedAt = iso(t); v.adId = id;
      a.free = { invite: v.id, at: iso(t) }; delete a.invite;
      a.check = check; a.status = "waiting"; a.waitingSince = iso(t); a.reviewBy = iso(t + SELLER_AD_REVIEW_MAX_DAYS * DAY_MS);
      return owe(a, t, "placed");
    });
    if (mine) { log(`[seller-ads] ${id}: a free week was redeemed (${ad.free.invite}); the ad waits to be read`); await deliver(ad); }
    return { free: true, status: ad.status };
  }
  /** The seller asked us to stop publishing the results of its free ad: kept with its time, once. Its agreement stays on record. */
  const stopPublishing = (id) => update((ads) => { const a = need(ads, id); if (!a.publishAgreed) throw err(409, "that ad's seller did not agree to publish its results, so there is nothing to stop"); a.publishStoppedAt ??= iso(now()); return a; });
  /** The operator makes an invitation (its code is in this answer alone), or withdraws one not used. */
  async function invite(days) {
    if (!sellerAdsFreeWeeks(env)) throw err(409, "free weeks are off: the operator has to switch them on, with ads on sale and read before they start");
    const made = await update((ads, b) => ({ ...addInvite(ads, b, now(), days), used: freeUsed(ads, b.invites), max: SELLER_AD_FREE_MAX }));
    return { ...made, orderPage: `${baseUrl}${SELLER_ADS_PATH}` };
  }
  const withdraw = async (id) => { const { hash: _h, ...v } = await update((_ads, b) => withdrawInvite(b, id, now())); return v; };
  // A VAT number that waits for a person: the register is not asked about this order, or did not confirm it.
  const vatWaits = (a) => a.status === "draft" && numberFirst(a) && (!asksRegister(a) || ["name", "outside"].includes(a.vatCheck?.outcome));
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
  // A business abroad is a Stripe customer marked reverse charge, so a tax Stripe
  // computes there is none, as the receipt says, with its tax number where Stripe
  // knows the kind. It carries no address: the page then asks for one, and the
  // country the payment names is the payer's own word for that card, not ours
  // handed back (claim compares it with the order's).
  async function abroadCustomer(ad) {
    if (!adAbroad(ad.country)) return null;
    const type = !ad.vatId ? null : ad.vatId.startsWith("GB") && ["eu", "uk"].includes(adTaxNumber(ad.country)?.kind) ? "gb_vat" : adTaxNumber(ad.country)?.processor === "gb_vat" ? "eu_vat" : adTaxNumber(ad.country)?.processor;
    const make = (id, tag) => stripe().customers.create({ name: ad.legalName, email: ad.email, tax_exempt: "reverse", ...(id ? { tax_id_data: [{ type: id, value: id === "eu_vat" ? ad.vatId.replace(/^GR/, "EL") : ad.vatId }] } : {}), metadata: { seller_ad: ad.id } }, { idempotencyKey: `seller-ad-customer-${ad.id}${tag}` });
    // A shape Stripe does not take is no reason to turn a buyer away: the number is on the order, and the person who
    // looks it up is told that the processor did not take it (`numberRefusedByProcessor`, adBusinessLine).
    try { return { id: (await make(type, "")).id }; } catch (e) { if (!type || e?.type !== "StripeInvalidRequestError") throw e; }
    const { id } = await make(null, "-plain");
    log(`[seller-ads] ${ad.id}: the card processor did not take the business's tax number; the checkout opens without it`);
    return { id, numberRefused: true };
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
    line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: SELLER_AD_CENTS, ...lineTaxFields(), product_data: { name: ownVoice(`Agent402 ad, ${SELLER_AD_DAYS} days`), description: `For ${ad.host}`, tax_code: SELLER_AD_TAX_CODE } } }],
    custom_text: { submit: { message: `${ad.readFirst ? `Your ad starts once we have read it, normally within one business day of your payment, and runs for ${SELLER_AD_DAYS} days from then, under the advertising terms (${baseUrl}/advertising-terms). If we decline it, or have not read it within ${SELLER_AD_REVIEW_MAX_DAYS} days, your whole payment is refunded. ${SELLER_AD_SCREEN_WAIT}` : `Your ad runs for ${SELLER_AD_DAYS} days from payment, under the advertising terms (${baseUrl}/advertising-terms).`} We promise no number of showings, clicks or sales. If we end it for a reason that is not your breach, the unused days are refunded. A card billed outside the country you gave is refunded and the ad does not run. ${ad.country === "JP" ? `${AD_TAX_JAPAN} ` : ""}${SELLER_AD_REFUND_LINE}${ad.usdcFrom ? ` ${SELLER_AD_USDC_REFUND_LINE}` : ""}` } },
    metadata: { seller_ad: ad.id, ...(ad.usdcFrom ? { pay_with: "card_usdc" } : {}) },
    payment_intent_data: { description: ownVoice(`Agent402 ad, ${SELLER_AD_DAYS} days`), metadata: { seller_ad: ad.id } },
    success_url: `${baseUrl}${SELLER_AD_MANAGE_PATH}?paid=1`,
    cancel_url: `${baseUrl}${SELLER_AD_MANAGE_PATH}?canceled=1`,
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
    const occupied = sanctionedRegionOfAddress(s.customer_details?.address); // an occupied region of Ukraine, as the billing address shows it
    let first = false, matchedNow = false, ad;
    // Which method paid, read before anything is decided and only where the checkout offered two. While it cannot
    // be read nothing is decided, and the processor sends the event again.
    let paid = null;
    // The lists first: just after a start they are still loading, and a paying wallet is screened against them.
    const screen = await screens();
    if (sessionOffersUsdc(s)) { try { paid = await readPayment(stripe(), pi, coinOf); } catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { retryEvent: true }); } }
    const coin = paid?.coin || null, method = coin ? "usdc" : undefined;
    // The amount of a USDC payment is the charge's own, in the session's currency; a session that says otherwise is not the price.
    const short = coin && (paid.cents !== cents || paid.currency !== s.currency), sent = short ? paid.cents : cents;
    try {
      ad = await update((ads) => {
        first = false; matchedNow = false;
        // A draft deleted before its payment arrived: the payment is still decided, and owed back.
        const a = at(ads, id) || (ads[id] = { id, status: "refused", createdAt: iso(t), endedAt: iso(t), sessions: {}, refunds: [] });
        if (Object.hasOwn(a.sessions, sessionId)) return SKIP_UPDATE;
        first = true;
        const region = regionTreatment(billed) || (occupied ? "rejected" : null);
        const others = Object.fromEntries(Object.entries(ads).filter(([k]) => k !== id));
        const why = region === "blocked" || coin?.screen === "listed" ? "blocked" : region ? "region" : coin?.blockedHere ? "wallet"
          : a.status !== "draft" ? (a.paidAt ? "second_payment" : "no_order")
          : sellerAdsMode(env) === "off" ? "not_sold"
          : cents !== SELLER_AD_CENTS || s.currency !== "usd" || short ? "amount"
          // A USDC payment may name no billing country: the person who reads the ad is told, and decides.
          : !adSameCountry(billed, a.country) && !(coin && !billed) ? "country"
          : Object.values(others).some((x) => x.seller === a.seller && sellerBusy(x, t)) ? "seller_running"
          : !heldNow(a, t) && boardOf(others, t, sellerAdsMax(env)).full ? "no_place" : null;
        // Read first or started at once: what its checkout said. One that kept no word was opened by an
        // earlier release, whose card page said the ad runs from payment: it starts at its payment.
        // An ad paid in USDC waits whatever its checkout said.
        // So does one that a list matches now, whose lists can't be read now, or that is not the order that was checked:
        // only a person can start it, and `approve` screens it again.
        const now_ = why ? null : screen(a);
        const waits = !why && (a.readFirst === true || Boolean(coin) || now_ !== null || changedSince(a) || adRefusal(a) !== null || readerWordsIn(a) !== null);
        if (now_ === "listed" && !matched(a)) { matchedNow = true; markMatched(a); }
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
        endCheckout(a); delete a.holds; delete a.readFirst; delete a.failedSession; delete a.payingSession; delete a.payTry; delete a.closedSession;
        return a;
      });
    } catch (e) { throw Object.assign(e, { retryEvent: true }); }
    if (!first || !ad) { await refresh(); const a = at(cache.ads, id); return { status: a?.status || "unknown", id }; }
    const outcome = ad.sessions[sessionId].outcome;
    log(`[seller-ads] ${id}: payment ${outcome === "started" ? "taken, the ad runs" : outcome === "waiting" ? "taken, the ad waits to be read" : `not kept (${outcome})`}`);
    if (outcome === "started" || outcome === "waiting") {
      try { await recordSale({ priceUsd: cents / 100, tx: pi, billing: s.customer_details?.address || null, email: ad.email }); } catch { /* accounting never stops an ad */ }
      if (matchedNow) await recordMatch(ad, "seller-ad-claim", "paid and not started");
      await mail("receipt", ad).catch(() => false);
      return { status: ad.status, id };
    }
    if (outcome === "blocked") {
      const row = await Promise.resolve().then(() => recordSanctions({ kind: "blocked-payment", ...railOf(coin), country: billed || null, amount: (cents / 100).toFixed(2), amountUsd: cents / 100, route: "seller ad", via: "seller-ad-claim", paymentRef: pi || sessionId, detail: `seller ad ${id}: held as blocked property, not refunded, no ad ran` })).catch(() => null);
      log(`[seller-ads] ${id}: ${coin?.screen === "listed" ? "paid from a wallet on the sanctions list" : "billed in a country under a blocking program"}; held, not refunded${row ? "" : "; its sanctions event was NOT recorded, record it by hand"}`);
      return { status: "refused", id };
    }
    if (outcome === "region" && (occupied || regionTreatment(billed) === "rejected")) await Promise.resolve().then(() => recordSanctions({ kind: "region-checkout", rail: "stripe", country: billed, ...(occupied ? { region: occupied } : {}), amount: (cents / 100).toFixed(2), amountUsd: cents / 100, route: "seller ad", via: "seller-ad-claim", paymentRef: pi || sessionId, detail: `seller ad ${id}: refused, to be returned once the operator approves the refund` })).catch(() => null);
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
  /**
   * A payment for an unpaid order did not go through, as a signed event of the processor says (src/stripe-subscriptions.js):
   * the bank declined the card, or the processor's own check blocked it. Kept on the order as `payTry`: one coarse
   * word, the event's time and a count of attempts, and nothing else (no code, card, name or reason is handed here).
   * `counts`: the payment's own event, one per attempt; without it the event only names the attempt (the charge's event,
   * which alone says "blocked"). Nothing is charged, refused, ended or closed by this: the order stays a draft that can be paid.
   */
  async function paymentTry({ order, outcome, counts = false, at: when } = {}) {
    if (typeof order !== "string" || !AD_ID_RE.test(order) || (outcome !== "declined" && outcome !== "blocked")) return { status: "invalid" };
    const t = Math.min(Number.isFinite(when) && when > 0 ? when : now(), now());
    let noted = false;
    await update((ads) => {
      const a = at(ads, order);
      noted = false;
      if (!a || a.status !== "draft") return SKIP_UPDATE;
      const had = a.payTry || null, last = had ? ms(had.at) : NaN;
      // One sent again long after: older than what is kept, it says nothing new.
      if (had && t < last - PAY_TRY_SAME_MS) return SKIP_UPDATE;
      // The two events of one attempt come in either order: the charge's names it, the payment's counts it.
      const same = Boolean(had) && had.outcome !== "expired" && Math.abs(t - last) <= PAY_TRY_SAME_MS;
      const next = { outcome: counts && same ? had.outcome : outcome, at: iso(Math.max(t, Number.isFinite(last) ? last : 0)), n: (had?.n || 0) + (counts ? 1 : 0) };
      if (had && had.outcome === next.outcome && had.at === next.at && had.n === next.n) return SKIP_UPDATE;
      a.payTry = next; noted = true;
      return a;
    }).catch((e) => { throw Object.assign(e, { retryEvent: true }); });
    return { status: noted ? "noted" : "unchanged" };
  }
  /**
   * The card page of an unpaid order ran out, as the processor's signed event says. Only one that ended at its own
   * time counts: a page we closed (the seller came back, changed the order, or another order took its place) ends
   * before it, and is no failed payment. An attempt made on that page says more than its end, and stays. The page can't
   * be paid any more, so the order is open for a fresh one at once.
   */
  async function checkoutExpired({ order, session, openedAt, expiresAt, at: when } = {}) {
    if (typeof order !== "string" || !AD_ID_RE.test(order) || typeof session !== "string" || !session) return { status: "invalid" };
    const t = Math.min(Number.isFinite(when) && when > 0 ? when : now(), now());
    const natural = Number.isFinite(expiresAt) && t >= expiresAt;
    let noted = false;
    await update((ads) => {
      const a = at(ads, order);
      noted = false;
      if (!a || a.status !== "draft" || a.sessionId !== session || a.payingSession === session || Object.hasOwn(a.sessions, session)) return SKIP_UPDATE;
      // The processor says this page has expired: it can't be paid any more, whoever closed it (`closedSession`).
      let changed = a.closedSession !== session;
      a.closedSession = session;
      if (!natural) return changed ? a : SKIP_UPDATE;
      // The hold of this very page (it ends HOLD_MS after the page opened, the page CHECKOUT_MS after): a newer one is left alone.
      if (a.checkoutUntil && !a.payingUntil && ms(a.checkoutUntil) - expiresAt <= HOLD_MS - CHECKOUT_MS + 1_000) { endCheckout(a); changed = true; }
      const had = a.payTry || null;
      if (!(had && Number.isFinite(openedAt) && ms(had.at) >= openedAt)) { a.payTry = { outcome: "expired", at: iso(t), n: (had?.n || 0) + 1 }; noted = changed = true; }
      return changed ? a : SKIP_UPDATE;
    }).catch((e) => { throw Object.assign(e, { retryEvent: true }); });
    return { status: noted ? "noted" : "unchanged" };
  }
  /** A payment made on the order's last card page is still being confirmed: it completed, and the processor has not said that it failed. This outlasts `payingUntil`. */
  const confirmingStill = (a) => Boolean(a.payingSession) && a.payingSession === a.sessionId && a.failedSession !== a.sessionId;
  /** The unpaid orders whose last payment did not go through, the newest first, and how many of them are of the last PAY_TRY_COUNT_DAYS days: for the operator. One whose later payment is still being confirmed is on neither. */
  function failedPaymentsOf(ads, t) {
    const orders = Object.values(ads).filter((a) => a.status === "draft" && a.payTry && PAY_TRY_OUTCOMES.includes(a.payTry.outcome) && !confirmingStill(a))
      .map((a) => ({ id: a.id, host: a.host, outcome: a.payTry.outcome, at: a.payTry.at, attempts: Math.max(1, Number(a.payTry.n) || 0) }))
      .sort((x, y) => ms(y.at) - ms(x.at));
    return { withinDays: PAY_TRY_COUNT_DAYS, count: orders.filter((o) => t - ms(o.at) <= PAY_TRY_COUNT_DAYS * DAY_MS).length, orders };
  }
  /** The same from the store as last read (null before the first read): the count beside the operator's status word. */
  const failedPayments = () => (read ? failedPaymentsOf(cache.ads, now()) : null);

  // ---- Refunds ---------------------------------------------------------------
  /** An approved send whose answer is not known: the payment's refunds are read for a day after its last try. */
  const inDoubt = (r) => r.state === "approval" && Boolean(r.send) && now() - ms(r.send.last) < DAY_MS;
  /** Read what became of an ad's refunds that were sent, or whose answer is not known. Sends nothing. */
  async function readRefunds(id) {
    for (const r of at(cache.ads, id)?.refunds || []) if (r.state === "pending" || inDoubt(r)) await reconcile(r.pi).catch((e) => log(`[seller-ads] ${id}: refund ${r.key} could not be read (${String(e?.message || e).slice(0, 120)})`));
  }
  // What becomes of a refund is read from the processor's own list of the payment's refunds, now, and never
  // from the amount an event carries: events come late and out of order, and a refund can fail after it was made.
  const refundsAt = async (pi) => { if (!pi) throw new Error("the session named no payment"); return (await stripe().refunds.list({ payment_intent: pi, limit: 100 }))?.data || []; };
  const centsOf = (list) => list.reduce((n, x) => n + (Number(x?.amount) || 0), 0);
  /** Those that stand and were not sent from here. */
  const byHandOf = (list) => list.filter((x) => x?.id && !x.metadata?.seller_ad_refund && !GONE.has(x.status));
  const onPayment = (a, pi) => a.pi === pi || rowsAt(a, pi).length > 0;
  /** Change what the ads owe on a payment, and say whether anything moved. `run` learns something; its book is counted again after (src/seller-ad-owed.js). */
  const countAgain = (ads, pi, t, run, how = {}) => {
    let moved = false;
    for (const a of Object.values(ads)) if (onPayment(a, pi)) {
      const was = JSON.stringify(a);
      fromEarlier(a, t); run(a); recount(a, pi, t, how);
      moved = JSON.stringify(a) !== was || moved;
    }
    return moved;
  };
  /** Read a payment's refunds and settle what is owed on it. `event`: a refund the processor just told of; a failure it tells is final, whatever the list says yet. Throws while the list cannot be read. Answers the list and each row as the store holds it (another server may have settled it: the copy read here before can be older). */
  async function reconcile(pi, event = null) {
    let list = await refundsAt(pi);
    if (event?.id && GONE.has(event.status)) list = [...list.filter((x) => x?.id !== event.id), event];
    let rows = new Map();
    await update((ads) => {
      const t = now(), moved = countAgain(ads, pi, t, (a) => readRefundsInto(a, pi, list));
      rows = new Map(Object.values(ads).flatMap((a) => rowsAt(a, pi).map((r) => [`${a.id}:${r.key}`, structuredClone(r)])));
      return moved ? true : SKIP_UPDATE;
    });
    return { list, rows };
  }
  /** What a bank already returned of a refund we owe, in cents. */
  const bankOf = (r) => r.returnedCents || 0;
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
        let { p, row } = await owedOf(ad, r);
        // Disputed, says the processor, and no word of it reached us: what the bank took is not known, so nothing is sent until a person has read the payment.
        if (p?.disputed && r.state === "approval") {
          const asked = await update((ads) => { const a = at(ads, id); if (!a || !disputeUnheard(a, r.pi)) return SKIP_UPDATE; recount(a, r.pi, now()); return structuredClone(rowsAt(a, r.pi).find((x) => x.key === key)); });
          if (asked) { r = asked; row = { ...row, state: bankUnreadSaid(r) }; log(`[seller-ads] ${id}: the payment of refund ${key} was disputed, and no event of it arrived; nothing is sent until a person reads it`); }
        }
        const say = (result, extra = {}) => out.push({ ...row, result, ...extra });
        if (r.state !== "approval") { say(r.state === "done" ? (r.byHand ? "already_refunded" : "sent") : r.state, r.refundId ? { refundId: r.refundId } : {}); continue; }
        if (!live) { say("owed"); continue; }
        if (held(r)) { say("disputed"); continue; }
        if (r.bankUnread) { say("bank_amount_unread", { error: bankUnreadSaid(r) }); continue; }
        // The payment shows other refunds than the list the approval was given on: what is left is another amount, to be approved as such.
        if (r.cents !== first.cents) { say("partly_refunded"); continue; }
        // The charge shows more refunded than its list does: one is being made elsewhere, and nothing is added to it.
        const made = (list || []).filter((x) => x?.metadata?.seller_ad_refund === tag);
        // Nor is anything sent while the list shows one of ours that stands.
        if (!p || !list || p.refunded > centsOf(list) || made.some((x) => !GONE.has(x.status))) { say("unread"); continue; }
        if (!p.coin && r.method === "usdc") { say("not_usdc"); continue; }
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
            readRefundsInto(a, r.pi, [{ ...got, metadata: { seller_ad_refund: tag, seller_ad_send: send } }]); recount(a, r.pi, now());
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
  /**
   * A person read the payment and says what went back of it in all (`cents`): every refund and dispute together, the
   * refunds approved here not counted; 0 for nothing. What is then left waits for an approval as any refund does.
   * Without `live` it answers what would be owed, and records nothing. Said again, it replaces what was recorded,
   * also after a send. The payment's refunds are read first; unread, nothing is recorded. Sends nothing.
   */
  async function refundReturned(id, { key = null, cents, live = false } = {}) {
    if (!Number.isSafeInteger(cents) || cents < 0) throw err(400, "say what went back in all: an amount in whole cents, 0 for nothing");
    await refresh();
    const asked = (a, pi) => rowsAt(a, pi).some((r) => r.state === "approval" && r.bankUnread), has = (a, pi) => Boolean(bookOf(a, pi)?.rec);
    const pick = (a) => {
      const named = (a.refunds || []).filter((r) => key === null || r.key === key), pis = [...new Set(named.map((r) => r.pi))];
      const open = pis.filter((pi) => asked(a, pi)), one = open.length ? open : pis.filter((pi) => has(a, pi));
      if (!one.length) throw err(409, "no refund of that ad waits to hear what went back, or has a record to correct");
      if (one.length > 1) throw err(409, `more than one does; name it with "key": ${one.map((pi) => rowsAt(a, pi)[0].key).join(", ")}`);
      if (rowsAt(a, one[0]).some((r) => r.disputedAt)) throw err(409, "that payment is disputed; record what went back once the bank has decided");
      if (rowsAt(a, one[0]).some((r) => r.send && now() - ms(r.send.last) < SEND_QUIET_MS)) throw err(409, "that refund was approved and the processor's answer is not known, so nothing was recorded; try again in an hour");
      return one[0];
    };
    const pi = pick(need(cache.ads, id)), recOf = (a) => { const r = bookOf(a, pi)?.rec; return r ? `${r.at} ${r.total}` : null; }, had = recOf(need(cache.ads, id));
    const { list } = await reconcile(pi).catch(() => { throw err(503, "the payment's refunds could not be read, so nothing was recorded; try again"); });
    const usd = (c) => (c / 100).toFixed(2), openOf = (a) => rowsAt(a, pi).find((r) => r.state === "approval"), stamp = (a) => { const b = bookOf(a, pi); return JSON.stringify([b.rec?.at, b.rec?.total, b.asked?.why, Object.values(b.disputes).map((d) => d.state).sort(), openOf(a)?.cents]); };
    const seen = need(cache.ads, id), was = stamp(seen), before = bookOf(seen, pi).rec?.total ?? bookOf(seen, pi).asked?.said ?? null;
    if (!asked(seen, pi) && !has(seen, pi)) throw err(409, `the payment itself says what went back; ${openOf(seen) ? usd(openOf(seen).cents) : "nothing"} is still owed`);
    const write = (a) => {
      // Another record written since this request began is not one its sender has seen.
      if (stamp(a) !== was || (recOf(a) !== null && recOf(a) !== had)) throw err(409, "that refund changed meanwhile, and nothing was recorded; look at it again");
      const t = now(), { least, most } = recordBounds(a, pi, readRefundsInto(a, pi, list));
      if (cents < least) throw err(409, `the payment shows that ${usd(least)} already went back, so the total is no less than that; nothing was recorded`);
      const sent = centsOf(list.filter((x) => String(x?.metadata?.seller_ad_refund || "").startsWith(`${id}:`) && !GONE.has(x.status)));
      if (cents > most && sent) throw err(400, `${usd(sent)} was sent from here, so ${usd(most)} is the most that can be recorded beside it, and ${usd(cents)} is more; nothing was recorded. If that much did go back, the buyer has more than was owed, and nothing here takes it back`);
      if (cents > most) throw err(400, `${usd(most)} is the most that can be recorded, and ${usd(cents)} is more than that; nothing was recorded. The amount is in dollars; if more than was owed went back, record ${usd(most)}`);
      recordReturned(a, pi, cents, t); recount(a, pi, t, { restart: true });
      return structuredClone({ row: openOf(a) || rowsAt(a, pi).at(-1), owed: openOf(a)?.cents ?? 0 });
    };
    const { row, owed } = live ? await update((ads) => write(need(ads, id))) : write(structuredClone(seen));
    if (live) log(`[seller-ads] ${id}: a person recorded what went back of the payment of refund ${row.key}; ${owed ? "the rest waits for an approval" : "nothing is left to send"}`);
    return { key: row.key, live, state: row.state, returnedUsd: cents / 100, owedUsd: owed / 100, ...(before !== null ? { recordedBeforeUsd: before / 100 } : {}) };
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
      if (Object.values(cache.ads).some((a) => rowsAt(a, pi).length || (a.pi === pi && bookOf(a, pi)))) { await reconcile(pi, refund); return true; }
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
  /**
   * What the ad's end leaves owed (`owed`: what it came to), as it was written: what already went back is off it.
   * `of` is the whole, `unread` that a person has to say first what went back, `byBank` that the bank returned it, and
   * `unseen` that the payment's refunds could not be read (`seen`: readBack). With nothing left, the mail of the end says so, and none says "sent".
   */
  const written = (a, owed, seen = true) => {
    if (!owed || a.free) return null; // a free ad: nothing was paid, so nothing is owed
    const rows = rowsAt(a, a.pi), r = rows.find((x) => x.state === "approval");
    if (!r) for (const x of rows) delete x.owedMail;
    return { ...owed, of: owed.cents, cents: r?.cents ?? 0, ...(r?.bankUnread ? { unread: true } : {}), ...(!r && bankCovers(a, a.pi) ? { byBank: true } : {}), ...(seen ? {} : { unseen: true }) };
  };
  /** Before an ad's end is written: read its payment's refunds, so that one made by hand whose event has not arrived is off what is owed. False when they could not be read: the ad ends all the same, and its mail names no amount as owed. */
  const readBack = async (id) => {
    try { if (!at(cache.ads, id)?.pi) await refresh(); const pi = at(cache.ads, id)?.pi; if (pi) await reconcile(pi); return true; } catch (e) { log(`[seller-ads] ${id}: its payment's refunds could not be read before its end (${String(e?.message || e).slice(0, 120)})`); return false; }
  };
  const close = (a, t, { reason, refund = null }) => {
    if (refund?.cents > 0) owes(a, t, { pi: a.pi, cents: refund.cents, days: refund.days, why: reason });
    a.status = "ended"; a.endedAt = iso(t); a.reason = reason;
    delete a.remainingMs; delete a.pausedBy; delete a.pausedAt; delete a.pausedBefore; delete a.nextWords;
    return a;
  };
  // A paid ad that never started is turned away: with `refund`, its whole price goes back.
  const drop = (a, t, reason, { refund = false } = {}) => {
    if (refund && a.paidCents > 0) owes(a, t, { pi: a.pi, cents: a.paidCents, why: reason });
    a.status = "refused"; a.endedAt = iso(t); a.reason = reason;
    for (const k of ["disputedAt", "waitLeftMs", "heldAt"]) delete a[k];
    return giveBack(a, reason, t);
  };
  // A mail its seller is owed (the ad runs, it was turned away, its check goes on): written with the
  // change it reports, sent at once, and tried again by the minute job until the mail is taken.
  // `sending`: the caller sends it now (a try already counted); otherwise the minute job's pass does, at once.
  const owe = (a, t, kind, extra = null, { sending = true } = {}) => { a.owedMail = { kind, ...(extra ? { extra } : {}), at: iso(t), ...(sending ? { tried: iso(t), tries: 1 } : { tries: 0 }) }; return a; };
  // Does an owed mail still say what is true of its ad? "running": the ad runs; "checking": it still waits under a
  // match, past its wait; "refused": it was turned away for the reason the mail gives; "ended": it ended, and the mail
  // names what its end wrote as owed (an end is never undone). One that no longer does (an
  // ad ended, or whose payment came back, since the mail was written) is never sent: `deliver` reads the ad as it
  // is when the mail would go, and the minute job takes the mail off the record. "report": it ran its full time.
  const mailFits = (a, m, at_ = null) => (m.kind === "running" ? a.status === "active" : m.kind === "placed" ? a.status === "waiting" && Boolean(a.free) : m.kind === "checking" ? a.status === "waiting" && matched(a) && Boolean(a.heldAt) : m.kind === "refused" ? a.status === "refused" && a.reason === (m.extra?.why ?? null) : m.kind === "ended" ? a.status === "ended" : m.kind === "report" ? a.status === "ended" && a.reason === "finished" : m.kind === "refunded" ? at_?.state === "done" && !at_.byBank : false);
  /** Where an owed mail is kept: on the ad, or on the refund it tells of (`key`). */
  const holds = (a, key) => (key === null ? a : a.refunds?.find((r) => r.key === key));
  const sameMail = (x, m) => Boolean(x?.owedMail) && x.owedMail.at === m.at && x.owedMail.kind === m.kind;
  /** The mail that an ad runs is kept while the ad is paused, and sent with its dates once it runs on. A report waits up to REPORT_WAIT_MS for a board to load. */
  const mailWaits = (a, m) => (m.kind === "running" && a.status === "paused") || (m.kind === "report" && paymentsDue(a) && now() - ms(m.at) < REPORT_WAIT_MS);
  // A mail that went while the record of it could not be written is remembered here, so this process takes it off the
  // record at its next try and does not send it a second time.
  const sentUnrecorded = new Set();
  async function deliver(ad, key = null) {
    const first = ad && holds(ad, key), m = first?.owedMail;
    if (!m || !mailFits(ad, m, first)) return false;
    // The record is read once more at the send: an ad another server ended or paused after this try was taken
    // gets no mail that it runs. A read that fails sends nothing, and the minute job tries again.
    ad = await refresh().then((c) => at(c.ads, ad.id), () => null);
    const h = ad && holds(ad, key);
    if (!sameMail(h, m) || !mailFits(ad, m, h)) return false;
    const id = `${ad.id}|${key}|${m.kind}|${m.at}`;
    let extra = key === null ? m.extra || {} : { row: h };
    if (m.kind === "report" && !sentUnrecorded.has(id)) {
      // The shared store holds what every server counted: while it does not answer, the mail waits for it, up to REPORT_WAIT_MS.
      const n = await counts.read(ad.id);
      if (n.waits && now() - ms(m.at) < REPORT_WAIT_MS) return false;
      extra = { counts: n, payments: paymentsOf(ad) };
    }
    const sent = sentUnrecorded.has(id) || await mail(m.kind, ad, extra).catch(() => false);
    if (sent) {
      const recorded = await update((ads) => { const a = at(ads, ad.id), x = a && holds(a, key); if (!sameMail(x, m)) return SKIP_UPDATE; delete x.owedMail; if (key !== null) x.mailed = m.ref; if (m.kind === "report") a.reportedAt = iso(now()); return a; }).then(() => true, () => false);
      if (recorded) sentUnrecorded.delete(id); else { if (sentUnrecorded.size >= 1_000) sentUnrecorded.delete(sentUnrecorded.values().next().value); sentUnrecorded.add(id); }
    }
    return Boolean(sent);
  }
  // ---- Payments at the advertised address, from what our boards already count ----
  /** Keep the count that stands for the 7 days before a running ad, a network at a time, as soon as one does. */
  function readBefore(a) {
    for (const [network, payTo] of Object.entries(a.check?.payTos || {})) {
      if (a.payments?.[network]) continue;
      const r = settled(network, payTo, a.check.priceUsd);
      if (r && standsBefore(r.at, ms(a.startsAt))) (a.payments ||= {})[network] = { payTo, before: { n: r.payments, at: iso(r.at) }, ...(r.maxUsd ? { maxUsd: r.maxUsd } : {}) };
    }
  }
  /** The networks whose count of the ad's own 7 days is still to come: the endpoint must name the same address as at the start. */
  const paymentsDue = (a) => Object.entries(a.payments || {}).some(([network, p]) => !p.during && a.check?.payTos?.[network] === p.payTo);
  /** Keep the count that stands for the 7 days a finished ad ran. */
  function readDuring(a) {
    for (const [network, p] of Object.entries(a.payments || {})) {
      if (p.during || a.check?.payTos?.[network] !== p.payTo) continue;
      const r = settled(network, p.payTo, a.check.priceUsd);
      if (r && (r.maxUsd ?? null) === (p.maxUsd ?? null) && standsFor(r.at, ms(a.endedAt), ms(p.before.at))) p.during = { n: r.payments, at: iso(r.at) };
    }
  }
  /** What a finished ad's seller reads of them, a row for each network its endpoint takes. */
  const paymentsOf = (a) => (a.check?.networks || []).map((network) => {
    const p = a.payments?.[network], span = (x) => ({ payments: x.n, from: iso(ms(x.at) - PAYMENTS_WINDOW_MS), to: x.at });
    return { network, name: chainNameOf(network), ...(p?.during ? { available: true, before: span(p.before), during: span(p.during), ...(p.maxUsd ? { countedUpToUsd: p.maxUsd } : {}) } : { available: false }) };
  });
  /** The wallet that paid a waiting ad in USDC, screened again before the ad may start: listed, the ad is marked as one a screen matched; unread, it does not start yet. */
  async function screenPayer(id) {
    await refresh();
    const ad = need(cache.ads, id);
    if (ad.status !== "waiting" || ad.paidWith !== "usdc" || matched(ad)) return;
    await Promise.resolve().then(() => sanctionNames()).catch(() => null); // loaded first, just after a start
    const coin = await readPayment(stripe(), ad.pi, coinOf).then((p) => p.coin, () => null);
    if (coin?.screen === "clear" && !coin.blockedHere) return;
    if (coin?.screen !== "listed" && !coin?.blockedHere) throw err(503, "the wallet that paid for this ad could not be screened right now, so it was not started; try again in a few minutes");
    let mine = false; // two approvals at once: the one that marks the ad records it
    await update((ads) => { mine = false; const a = need(ads, id); if (a.status !== "waiting" || matched(a)) return SKIP_UPDATE; mine = true; return markMatched(a); });
    if (!mine) return;
    await Promise.resolve().then(() => recordSanctions({ kind: "seller-ad-match", ...railOf(coin), country: ad.country, route: "seller ad", via: "seller-ad-approve", paymentRef: ad.pi, detail: `seller ad ${id} for ${ad.host}, ${ad.legalName}: the wallet that paid matches a list we screen against; paid and not started` })).catch(() => null);
  }
  /** We have read a waiting ad and it may run: it starts now, and its days count from now. */
  /** The ad's own names and payees, screened again before it may start; and one changed since its checks passes them all again. */
  async function screenAgain(id) {
    await refresh();
    const ad = structuredClone(need(cache.ads, id));
    if (ad.status !== "waiting" || ad.disputedAt || matched(ad)) return;
    if (changedSince(ad)) {
      const v = await evaluate(ad);
      if (!v.ok && !v.listed) throw err(v.retry ? 503 : 409, `this ad is not the one that was checked, and it does not pass now, so it was not started: ${v.failures.map((f) => f.reason).join("; ")}`.slice(0, 500));
      if (v.ok) await update((ads) => { const a = need(ads, id); if (a.status !== "waiting" || matched(a)) return SKIP_UPDATE; a.check = { ...a.check, at: iso(now()), of: orderDigest(ad), ok: true, priceUsd: v.endpoint.priceUsd, networks: v.endpoint.networks, payTos: v.endpoint.payTos }; delete a.check.failed; return a; });
      else { await mark(ad); return; }
    }
    const said = (await screens())(at(cache.ads, id) || ad);
    if (said === "unread") throw err(503, "our sanctions lists are not loaded right now, so this ad was not started; try again in a few minutes");
    if (said === "listed") await mark(ad);
  }
  async function mark(ad) {
    let mine = false;
    await update((ads) => { mine = false; const a = need(ads, ad.id); if (a.status !== "waiting" || matched(a)) return SKIP_UPDATE; mine = true; return markMatched(a); });
    if (mine) await recordMatch(ad, "seller-ad-approve", `${ad.free ? "free, nothing paid," : "paid and"} not started`);
  }
  const needsNumber = (a, checked) => { if (numberNeeded(a) && !a.vatVerifiedAt && !(checked && numberUnread(a))) throw err(409, `the tax law of ${adCountryName(a.country)} needs this business's number: look it up, then approve with "numberChecked": true, or decline the ad with the reason "business"`); };
  /** `numberChecked`: the person says they looked the business's number up and it belongs to it. Only that marks it as checked. */
  async function approve(id, { numberChecked = false } = {}) {
    await screenPayer(id);
    await screenAgain(id);
    const ad = await update((ads) => {
      const a = need(ads, id), t = now();
      if (a.status !== "waiting") throw err(409, "that ad does not wait to be read");
      if (a.disputedAt) throw err(409, "that ad's payment is disputed; it waits until the bank decides, and nothing is sent beside a dispute");
      // A match stays on the ad until a person turns it away: it is never started over one, and never refunded by the clock.
      if (matched(a)) throw err(409, "one of our screens matched this ad; read its record and the sanctions events, then decline it" + (a.free ? "" : " (its whole price is then owed back) or hold its payment (/__operator/seller-ads/end with breach)"));
      if (a.warnedAt) throw err(409, "the card network warned that this ad's payment may be fraudulent, so it cannot start; decline it, or its whole price is owed back when its wait ends");
      if (a.free && !(t < waitEnds(a))) throw err(409, "that ad's wait has ended, so it cannot start; it was free, and nothing is owed");
      if (!(t < waitEnds(a))) throw err(409, `that ad's wait has ended; its whole price is owed back${a.paidWith === "usdc" ? " in USDC" : ""}, and is sent when you approve the refund`);
      if (sellerAdsMode(env) === "off") throw err(409, "ads are switched off on this server, so this ad cannot start; decline it" + (a.free ? "" : ", or its whole price is owed back when its wait ends"));
      needsNumber(a, numberChecked);
      if (numberUnread(a) && numberChecked) { a.vatVerifiedAt = iso(t); a.vatVerifiedBy = "person"; }
      a.status = "active"; a.readAt = iso(t); a.readOf = adWordsDigest(a); a.startsAt = iso(t); a.endsAt = iso(t + SELLER_AD_DAYS * DAY_MS);
      return owe(a, t, "running");
    });
    await deliver(ad);
    return ad;
  }
  /**
   * Put a running or waiting ad on the request board, or take it off (`on` false).
   * The board is its own place (pageAd's "board"): no ad is shown there on its
   * own, nothing is paid for it, and only a person does this, after reading the
   * ad for that place. Answers { id, boardPlace } (null when taken off).
   */
  async function placeOnBoard(id, on = true) {
    const ad = await update((ads) => {
      const a = need(ads, id);
      if (on && a.status !== "active" && a.status !== "waiting") throw err(409, "only an ad that is running or waits to be read can be put on the request board");
      if (on) a.boardPlace = a.boardPlace || iso(now()); else delete a.boardPlace;
      return a;
    });
    return { id: ad.id, boardPlace: ad.boardPlace || null };
  }
  /** Turn a waiting ad away with its whole price owed back, and tell its seller why. */
  async function turnAway(id, reason, mark = () => {}) {
    let refund = null;
    const seen = await readBack(id);
    const ad = await update((ads) => {
      const a = need(ads, id), t = now();
      if (a.status !== "waiting") throw err(409, "that ad does not wait to be read");
      if (a.disputedAt) throw err(409, "that ad's payment is disputed; nothing is sent beside a dispute, so it can be declined only once the bank has decided");
      mark(a);
      drop(a, t, reason, { refund: true }); refund = written(a, { cents: a.paidCents }, seen);
      return owe(a, t, "refused", { why: reason, ...(seen ? {} : { unseen: true }) });
    });
    await deliver(ad);
    return { ad: at(cache.ads, id) || ad, refund };
  }
  /** We have read a waiting ad and it will not run. `why`: a reason the copy names; `words`: the ad's own words at fault; `note`: a plain sentence of the operator's for the seller. */
  const decline = (id, { why = "other", words = null, note = null } = {}) => turnAway(id, "declined", (a) => {
    if (words && !`${a.name}\n${a.text}`.toLowerCase().includes(words.toLowerCase())) throw err(400, "\"words\" are the words at fault, copied from the ad's name or text");
    a.declined = { why, ...(words ? { words } : {}), ...(note ? { note } : {}) };
  });
  const pauseOn = (a, t, by) => { a.remainingMs = remainingMs(a, t); a.status = "paused"; a.pausedAt = iso(t); a.pausedBy = by; return a; };
  // Not checked while it was paused: an old check does not stand, and it is shown once the next pass has checked it.
  const resumeOn = (a, t) => { if (a.check?.ok && t - ms(a.check.at) >= RECHECK_OK_MS) { a.check = { ...a.check, ok: false, failed: ["screening"] }; delete a.check.tried; } a.endsAt = iso(t + remainingMs(a, t)); a.status = "active"; delete a.remainingMs; delete a.pausedAt; delete a.pausedBy; return a; };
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
    const seen = breach || await readBack(id);
    const ad = await update((ads) => {
      waits = false; held = false;
      const a = need(ads, id), t = now();
      // A waiting ad never ran, so no end of one keeps its price, but this: a person read the record of an ad a
      // screen matched and found the match true. Its payment is held, as a card billed under a blocking program is.
      if (a.status === "waiting" && breach) {
        if (a.free) throw err(409, "that ad is free, so it has no payment to hold; decline it");
        if (!matched(a)) throw err(409, "that ad has not started and no screen matched it; decline it, and its whole price is owed back");
        // Nothing is decided beside a dispute, as approve and decline hold: the bank may return this payment, and
        // one it returned is not held. Won, the ad waits for a person again, who can hold it then.
        if (a.disputedAt) throw err(409, "that ad's payment is disputed; it can be held only once the bank has decided, and a payment the bank returns is not held");
        refund = null; held = true;
        return owe(drop(a, t, "blocked"), t, "refused", { why: "blocked" });
      }
      if (a.status !== "active" && a.status !== "paused") throw err(409, a.status === "waiting" ? "that ad has not started; approve or decline it" : "that ad is not running");
      // Nothing is sent beside a dispute: an ad ended for no breach keeps what it is owed, written down only if the dispute is won.
      if (disputed(a)) { const owed = breach ? null : full ? { cents: a.paidCents, days: SELLER_AD_DAYS } : unusedRefund(a, t); close(a, t, { reason: breach ? "breach" : "ended_by_us" }); if (owed?.cents > 0) { a.refundIfWon = owed; waits = true; return a; } return owe(a, t, "ended", { refund: null, breach }); }
      refund = breach ? null : full ? { cents: a.paidCents, days: SELLER_AD_DAYS } : unusedRefund(a, t);
      close(a, t, { reason: breach ? "breach" : "ended_by_us", refund }); refund = written(a, refund, seen);
      // Its mail is written with the end, and tried again by the minute job until it is taken.
      return owe(a, t, "ended", { refund, breach });
    });
    if (held) {
      const row = await Promise.resolve().then(async () => recordSanctions({ kind: "blocked-payment", ...railOf(ad.paidWith === "usdc" ? await readPayment(stripe(), ad.pi, coinOf).then((p) => p.coin, () => null) || { wallet: null, network: ad.coin?.network ?? null, token: ad.coin?.token ?? null } : null), country: ad.billing?.country || ad.country, amount: (ad.paidCents / 100).toFixed(2), amountUsd: ad.paidCents / 100, route: "seller ad", via: "seller-ad-operator", paymentRef: ad.pi || id, detail: `seller ad ${id}: a screen matched it while it waited and a person confirmed the match; held as blocked property, not refunded, no ad ran` })).catch(() => null);
      log(`[seller-ads] ${id}: a matched ad that never started was turned away; its payment is held, not refunded${row ? "" : "; its sanctions event was NOT recorded, record it by hand"}`);
      await deliver(ad);
      return { ad: at(cache.ads, id) || ad, refund, held: { eventRecorded: Boolean(row) } };
    }
    if (!waits) await deliver(ad); // one ended beside a dispute is told with the amount once the dispute is decided
    return { ad: at(cache.ads, id) || ad, refund };
  }
  /** A person's check of a VAT number against its authority, where the register gave no match. */
  const verifyVat = (id) => update((ads) => { const a = need(ads, id); if (!(a.vatId || a.regNumber) || a.status !== "draft") throw err(409, "that order waits for no VAT check"); a.vatVerifiedAt = iso(now()); a.vatVerifiedBy = "person"; return a; });
  const byPayment = async (pi) => { if (typeof pi !== "string" || !pi) return null; await refresh(); return Object.values(cache.ads).find((a) => a.pi === pi) || null; };
  /** A dispute on a payment we still owe a refund on: that refund waits for the bank, and nothing is sent beside the dispute. True when there is one. */
  const rowsDisputed = async (pi, disputeId = null) => {
    if (!pi || !Object.values(cache.ads).some((a) => onPayment(a, pi))) return false;
    await update((ads) => (countAgain(ads, pi, now(), (a) => disputeOpened(a, pi, disputeId || "unnamed")) ? true : SKIP_UPDATE));
    return Object.values(cache.ads).some((a) => rowsAt(a, pi).length);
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
    if (!dispute && centsOf(byHandOf(list)) < ad.paidCents) {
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
        readRefundsInto(a, pi, list); recount(a, pi, t); return a;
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
   * What a closed dispute returned to the buyer. `took`: the cents the bank took, 0 for none, null for not known. Won,
   * or an inquiry closed: none. Lost: the disputed amount, which can be less than the payment. "Prevented": it never
   * became a chargeback, and what went back is a withdrawal, or a refund of the payment, which its book counts by
   * itself. With neither to be seen, nothing went back only when the card network stopped the case (`block`, src/card-case.js: the rule prepaid credits follow too); any
   * other kind may have been settled by paying the buyer, so it is not known (`why`), and a person says. `kept`: nothing went back. Throws while the payment's refunds cannot be read.
   */
  async function returnedBy(pi, { won, status, amountCents, currency, withdrawnCents, caseType }) {
    const n = (v) => (Number.isFinite(v) && v > 0 && (!currency || String(currency).toLowerCase() === "usd") ? v : null);
    if (won) return { took: 0, kept: true };
    if (status !== "prevented") return { took: n(amountCents), kept: false };
    const shown = byHandOf((await reconcile(pi)).list).some((x) => x.amount === amountCents);
    if (withdrawnCents > 0) return { took: n(Math.min(withdrawnCents, amountCents ?? withdrawnCents)), kept: false };
    return cardCasePath(caseType) === "automatic" ? { took: 0, kept: !shown } : { took: null, why: "prevented", kept: false };
  }
  /**
   * A dispute closed. Nothing returned: the ad runs on. The payment returned, or part of it: the ad ends, and what
   * we would owe on it beyond that part (its unused days, or its whole price if it never ran) is owed.
   */
  async function disputeClosed(pi, { won = false, status = null, amountCents = null, currency = null, withdrawnCents = null, disputeId = null, caseType = null } = {}) {
    const ad = await byPayment(pi);
    if (!ad && !(typeof pi === "string" && pi && Object.values(cache.ads).some((a) => rowsAt(a, pi).length))) return false;
    const { took, why, kept } = await returnedBy(pi, { won, status, amountCents, currency, withdrawnCents, caseType }), dispute = disputeId || "unnamed";
    const endLost = (a, t) => { const { cents } = unusedRefund(a, t); close(a, t, { reason: "dispute_lost" }); if (cents > 0) owes(a, t, { pi, cents, why: "dispute_part" }); };
    const dropLost = (a, t) => { drop(a, t, "dispute_lost"); if (a.paidCents > 0) owes(a, t, { pi, cents: a.paidCents, why: "dispute_part" }); };
    let refund = null;
    const seen = !ad?.refundIfWon || await readBack(ad.id);
    // What the decision does to the ad it was paid for. What we come to owe is written whole: its book takes off what went back.
    const decide = (a, t) => {
      const early = disputeId && !(a.closedDisputes || []).includes(disputeId);
      if (early) a.closedDisputes = [...(a.closedDisputes || []), disputeId].slice(-10);
      if (a.refundIfWon) {
        const owed = a.refundIfWon; delete a.refundIfWon;
        owes(a, t, { pi, ...owed, why: a.reason }); refund = written(a, owed, seen);
      } else if (kept && Object.values(bookOf(a, pi).disputes).some((d) => d.state === "open")) {
        // Another dispute on the payment is still open: the ad stays as it is until that one is decided.
      } else if (a.status === "waiting" && a.disputedAt) {
        // A waiting ad held under the dispute. Lost: the bank returned the money, and it does not start. Won: it
        // waits to be read again with the time it had left, and we are told again; nothing is sent by the decision.
        if (!kept) return dropLost(a, t);
        a.reviewBy = iso(t + (Number(a.waitLeftMs) || 0)); a.disputeWonAt = iso(t);
        for (const k of ["disputedAt", "waitLeftMs", "toldWaiting", "toldReadStage"]) delete a[k];
      } else if (!disputed(a)) {
        // Its start has not arrived (or never will): a lost one still ends a running ad.
        if (!early || kept) return;
        if (a.status === "active" || a.status === "paused") endLost(a, t); else if (a.status === "waiting") dropLost(a, t);
      } else if (!kept) endLost(a, t);
      else if (!a.pausedBefore) resumeOn(a, t);
      else { a.pausedBy = a.pausedBefore; a.pausedAt = iso(t); delete a.pausedBefore; }
    };
    await update((ads) => {
      refund = null;
      const t = now();
      return countAgain(ads, pi, t, (a) => { disputeDecided(a, pi, dispute, { took, why }); if (a.id === ad?.id) { decide(a, t); if (refund) owe(a, t, "ended", { refund, breach: false }); } }, kept ? { why: "dispute_won_late" } : {}) ? true : SKIP_UPDATE;
    });
    if (!ad) return true;
    const after = at(cache.ads, ad.id) || ad;
    // An ad we ended under the dispute is told so once, with the amount for its unused days, or that the bank returned it:
    // the mail is owed with the decision, and tried again by the minute job until it is taken.
    if (refund) await deliver(after);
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
    const before = JSON.stringify(cache.ads), unseen = new Set();
    const plan = (ads, out) => {
      for (const a of Object.values(ads)) {
        fromEarlier(a, t);
        if (a.status === "active" && ms(a.endsAt) <= t) { close(a, t, { reason: "finished" }); a.endedAt = a.endsAt; owe(a, t, "report", null, { sending: false }); }
        else if (a.status === "active" && off) pauseOn(a, t, "switch");
        else if (a.status === "paused" && a.pausedBy === "switch" && !off) resumeOn(a, t);
        else if (a.status === "paused" && a.pausedBy !== "dispute" && t - ms(a.pausedAt) >= SELLER_AD_PAUSE_MAX_DAYS * DAY_MS) { const refund = unusedRefund(a, t); close(a, ms(a.pausedAt) + SELLER_AD_PAUSE_MAX_DAYS * DAY_MS, { reason: "ended_by_us", refund }); owe(a, t, "ended", { refund: written(a, refund, !unseen.has(a.id)), breach: false }, { sending: false }); }
        // Not read inside the time its receipt named: it does not start, and its whole price is owed back.
        // One a list matched waits for a person instead: nothing is returned on a match without one. It
        // leaves the board, so its place is sold again, and its seller is told the check goes on.
        // One whose payment is disputed is not judged by the clock at all.
        else if (a.status === "waiting" && !a.disputedAt && !(t < waitEnds(a))) {
          // Its end is when its wait ended, however late this job ran: the time we name for its refund counts from there.
          if (!matched(a)) { drop(a, waitEnds(a), "not_read", { refund: true }); written(a, { cents: a.paidCents }); owe(a, t, "refused", { why: "not_read", ...(unseen.has(a.id) ? { unseen: true } : {}) }, { sending: false }); }
          else if (!a.heldAt) { a.heldAt = iso(t); owe(a, t, "checking", null, { sending: false }); }
        }
        if (a.status === "active" && t - ms(a.startsAt) < DAY_MS) readBefore(a);
        // One a server of an earlier release ended, or whose report it dropped, inside the last day.
        if (a.status === "ended" && a.reason === "finished" && a.email && !a.reportedAt && !a.owedMail && t - ms(a.endedAt) < DAY_MS) owe(a, t, "report", null, { sending: false });
        if (a.owedMail?.kind === "report") readDuring(a);
        if (a.status === "draft" && a.checkoutUntil && !(ms(a.checkoutUntil) > t)) endCheckout(a);
        const open = a.refunds?.some((r) => r.state !== "done" && r.state !== "held");
        const ended = ms(a.endedAt);
        if (a.status === "draft" && !a.checkoutUntil && t - ms(a.createdAt) > SELLER_AD_DRAFT_KEEP_DAYS * DAY_MS) delete ads[a.id];
        else if (Number.isFinite(ended) && !open) {
          // A refund that ends late is still told of: the address goes once no mail is owed to it.
          if (a.email && !a.owedMail && !a.refunds?.some((r) => r.owedMail) && t - ended > SELLER_AD_EMAIL_KEEP_DAYS * DAY_MS) delete a.email;
          const keep = new Date(ended); keep.setUTCFullYear(keep.getUTCFullYear() + ADVERTISER_RECORD_KEEP_YEARS);
          if (keep.getTime() <= t) delete ads[a.id];
        }
      }
    };
    const trial = JSON.parse(before);
    plan(trial, []);
    // Those this pass ends with a refund owed: their payments are read first, as for an end by hand.
    for (const a of Object.values(trial)) if (["ended_by_us", "not_read"].includes(a.reason) && a.reason !== cache.ads[a.id]?.reason && !await readBack(a.id)) unseen.add(a.id);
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
      // Its last try is never before its days are over: a mail no job could try (this server was down, or its clock jumped) goes at the first pass that can.
      if (stale || !a.email || (tries > 0 && ms(m.tried) - ms(m.at) > OWED_MAIL_DAYS * DAY_MS)) { log(`[seller-ads] ${a.id}: its ${m.kind} mail ${stale ? "no longer says what is true of the ad; not sent" : "was not taken; no longer tried"}`); await update((ads) => { const b = at(ads, a.id), x = b && holds(b, key); if (!sameMail(x, m)) return SKIP_UPDATE; delete x.owedMail; return b; }).catch(() => {}); continue; }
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
        ["match", matched(a) && Boolean(a.paidAt || a.free) && (!a.toldMatch || (waits && !a.disputedAt && again(a.toldMatch))), "toldMatch"],
        // New words of a running ad: once they come, at most one mail an hour, and each day while they wait.
        ["words", Boolean(a.nextWords) && !(t - ms(a.toldWords) < (ms(a.toldWords) >= ms(a.nextWords.at) ? DAY_MS : 60 * MIN_MS)), "toldWords"],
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
    // So is a payment of which more went back than we came to owe, after a send of ours, and a debt that a person's record cleared: each said once.
    const due = (b) => (open(b.ads) || overList(b.ads).length > 0 || clearedList(b.ads).length > 0) && (!b.owedMail?.at || again(b.owedMail.at)) && !(t - ms(b.owedMail?.noting) < NOTE_HELD_MS);
    if (due(cache)) {
      const owed = await update((ads, b) => { if (!due(b)) return SKIP_UPDATE; b.owedMail = { ...b.owedMail, noting: iso(t) }; for (const a of Object.values(ads)) for (const r of a.refunds || []) giveCode(a, r, t); return structuredClone({ owed: owedList(ads), over: overList(ads), cleared: clearedList(ads) }); });
      if (owed) {
        const sent = await mail("owed", {}, { ...owed, now: t, click: { ...refundClickReady(env), url: refundClickUrl() } }).catch(() => false);
        await update((ads, b) => { if (sent) for (const { ad, pi, cents } of owed.over) { const x = at(ads, ad.id) && bookOf(at(ads, ad.id), pi); if (x?.over) x.over.told = cents; } if (sent) for (const { ad, pi, cents } of owed.cleared) { const x = at(ads, ad.id) && bookOf(at(ads, ad.id), pi); if (x?.rec?.cleared && x.rec.total === cents) x.rec.told = true; } b.owedMail = { ...(b.owedMail?.at ? { at: b.owedMail.at } : {}), ...(sent ? { at: iso(t) } : {}) }; return true; });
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
      await update((ads) => { const x = at(ads, a.id); if (!x || (x.status !== "active" && x.status !== "waiting")) return SKIP_UPDATE; const held = x.check?.listed === true; x.check = { at: iso(t), tried: iso(t), ...(x.check?.of ? { of: x.check.of } : {}), ok: v.ok && !held, priceUsd: v.endpoint.priceUsd ?? x.check?.priceUsd ?? null, networks: v.endpoint.networks ?? x.check?.networks ?? [], payTos: v.endpoint.payTos ?? x.check?.payTos ?? {}, ...(v.endpoint.describes || x.check?.describes ? { describes: v.endpoint.describes || x.check.describes } : {}), ...(v.endpoint.routerNote || x.check?.routerNote ? { routerNote: v.endpoint.routerNote || x.check.routerNote } : {}), ...(v.endpoint.kindNote || x.check?.kindNote ? { kindNote: v.endpoint.kindNote || x.check.kindNote } : {}), ...("page" in v ? { page: v.page } : {}), ...(v.ok && !held ? {} : { failed: v.ok ? ["screening"] : v.failures.map((f) => f.check) }), ...(v.listed || held ? { listed: true } : {}) }; return x; });
      // A match stays on the ad until a person ends it: a seller that changes what matched does not bring it back.
      // A match found while the ad runs is a record for a person's review, once.
      if (v.listed && a.check?.listed !== true) {
        await Promise.resolve().then(() => recordSanctions({ kind: "seller-ad-match", rail: "stripe", country: a.country, route: "seller ad", via: "seller-ad-daily", paymentRef: a.pi || a.id, detail: `seller ad ${a.id} for ${a.host}, ${a.legalName}: a name or payee matches the list; ${a.status === "waiting" ? (a.free ? "free, nothing paid, not started" : "paid and not started") : "no longer shown"}` })).catch(() => null);
      }
      if (!v.ok) log(`[seller-ads] ${a.id}: ${a.status === "waiting" ? "waiting, and" : "not shown,"} its daily check failed (${v.failures.map((f) => f.check).join(", ")})`);
    }
  }

  // ---- Placement -----------------------------------------------------------------
  function running(t) {
    if (shown.from !== cache) shown = { from: cache, rows: Object.values(cache.ads).filter((a) => a.status === "active").map((a) => ({ ad: a, env: adServed(a), words: adWordsOf(a, splitTokens) })).filter((r) => r.env) };
    return shown.rows.filter(({ ad }) => ad.check?.ok === true && ms(ad.endsAt) > t);
  }
  /** Is any ad running: the cheap question asked before a query is read. */
  const any = () => sellerAdsShown(env) && running(now()).length > 0;
  /** Is any ad paid for and not shown yet, or able to come back: waiting to be read, paused, or stopped by its daily check. The pages it may
   *  take a place on are kept by no shared cache from then on, so no copy without it is left when it starts (sendAdPage, src/server.js). */
  const soon = () => sellerAdsShown(env) && Object.values(cache.ads).some((a) => a.status !== "draft" && onBoard(a, now()));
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
    if (count) void counts.add(ad.id, "shown", now(), COUNT_PLACE[surface] || null);
    return { sponsored: [rowOf(ad, provided, surface)], sponsoredPolicy: `${baseUrl}${SPONSORED_POLICY_PATH}` };
  }
  // The homepage and a marketplace page (src/market-ad.js) are not answers to a search: a page's topic, when it has one, is
  // matched to the ad's words by the same rule, and of the ads that fit the one shown there longest ago is next.
  const turns = { home: new Map(), market: new Map(), board: new Map() }; // surface -> ad id -> its last turn there
  let turn = 0;
  /** The ad of one such page (`surface`: home or market), as `envelope` answers it, or null. `network`: the chain a chain page is about, and only an ad whose address takes payment on it fits. `topic` null: every other running ad fits. `rarest(topic)`: the topic's rarest word, asked only for a topic an ad's words cover. */
  function pageAd({ surface = "market", topic = null, network = null, rarest = () => null, count = true } = {}) {
    if (!sellerAdsShown(env)) return null;
    let fit = running(now()).filter((r) => network === null || r.ad.check.networks?.includes(network));
    // The request board is a place of its own: an ad bought for the other pages is shown there only once a person has put it there (placeOnBoard).
    if (surface === "board") fit = fit.filter((r) => typeof r.ad.boardPlace === "string" && r.ad.boardPlace);
    if (topic !== null && fit.length) {
      const terms = queryTerms(String(topic).slice(0, 500), { max: 64 }).filter((w) => w.length > 1 && !FIND_STOPWORDS.has(w));
      fit = fit.filter((r) => adMatches(r.words, terms, null));
      const word = fit.length ? rarest(String(topic)) : null;
      if (word) fit = fit.filter((r) => adMatches(r.words, terms, word));
    }
    if (!fit.length) return null;
    const last = turns[surface];
    const { ad, env: provided } = fit.reduce((a, b) => ((last.get(b.ad.id) || 0) < (last.get(a.ad.id) || 0) ? b : a));
    for (const id of last.keys()) if (!at(cache.ads, id)) last.delete(id);
    last.set(ad.id, ++turn);
    if (count) void counts.add(ad.id, "shown", now(), COUNT_PLACE[surface]);
    return { sponsored: [{ ...rowOf(ad, provided, surface), whyShown: topic !== null ? "What this page lists matched the words of this ad." : network !== null ? "This service takes payment on the chain this page is about." : "Ads take turns on this page." }], sponsoredPolicy: `${baseUrl}${SPONSORED_POLICY_PATH}` };
  }
  /** Every ad running now, the first to start first, each as `envelope` answers one. Sending the list counts no showing. */
  const listed = () => (sellerAdsShown(env) ? running(now()) : []).sort((a, b) => ms(a.ad.startsAt) - ms(b.ad.startsAt) || a.ad.id.localeCompare(b.ad.id))
    .map(({ ad, env: provided }) => ({ sponsored: [{ ...rowOf(ad, provided, "list"), whyShown: "It is one of the ads running now." }], sponsoredPolicy: `${baseUrl}${SPONSORED_POLICY_PATH}` }));
  const rowOf = (ad, provided, surface) => ({
    sponsored: true,
    label: AD_LABEL,
    sponsor: { name: ad.host, domain: ad.host, verified: true },
    ...(ad.free ? { freePlacement: true } : { paidBy: `the business behind ${ad.host}` }),
    disclosure: adDisclosure(ad.host, surface, { free: Boolean(ad.free), publish: !ad.publishStoppedAt }),
    whyShown: "Your search matched the words of this ad.",
    outsideService: true,
    name: `${neutralToolLabel(ad.method, new URL(ad.url).pathname)} on ${ad.host}`,
    endpoint: { method: ad.method, url: ad.url, price: usdFigure(ad.check.priceUsd), priceUsd: ad.check.priceUsd, priceReadAt: ad.check.at, networks: ad.check.networks },
    link: `${baseUrl}${SELLER_AD_LINK_PATH}/${ad.id}${COUNT_PLACE[surface] ? `?from=${COUNT_PLACE[surface]}` : ""}`,
    sellerProvided: provided,
    campaign: ad.id,
  });
  /** Where the link takes a person: the seller's page for people while it opens, else our own page about the seller when it is listed here, else the address itself. */
  const peoplePage = (ad) => (ad.page && ad.check?.page !== false ? ad.page : ourPage(ad.origin) || ad.url);
  /** Where a running ad's link leads (counted once per call), or null: a browser goes to a page for people, everything else to the address an agent calls. `from`: the place its link names, `ua`: what the opener calls itself; neither is kept. `who`: the opener's address, only to count one address at most OPENS_PER_HOUR times an hour. */
  function follow(id, { count = true, from = null, ua = null, who = null } = {}) {
    const ad = sellerAdsShown(env) ? running(now()).find((r) => r.ad.id === id)?.ad : null;
    if (!ad) return null;
    const by = openerKind(ua);
    if (count && mayCount(ad.id, who, now())) void counts.add(ad.id, "opened", now(), `${COUNT_PLACES.includes(from) ? from : "none"}:${by}`);
    return by === "browser" ? peoplePage(ad) : ad.url;
  }

  /** Has this ad run and ended (its link then says so), by the clock too: the minute job may not have written it yet. */
  const over = (id) => { const ad = at(cache.ads, id); return Boolean(ad?.startsAt) && (ad.status === "ended" || (ad.status === "active" && !(now() < ms(ad.endsAt)))); };

  // ---- What each reader sees --------------------------------------------------------
  /** An owed refund, as its seller reads it: where it goes and the time we named, while that is still true of it. */
  const owedSaid = (r) => {
    const to = r.method === "usdc" ? "in USDC to the wallet that paid" : "to the card that paid", by = refundSendBy(r);
    if (r.disputedAt) return "waiting for the bank to decide the dispute on your payment";
    if (r.bankUnread) return "being checked: a dispute on your payment closed, and a person here reads what the bank already returned to you";
    if (r.error || r.send) return "still owed to you. The card processor has not confirmed it, and a person here will try it again";
    if (by && now() > ms(by)) return "still owed to you, and later than the time we named. Write to us about it";
    return ["declined", "not_read", ...TURNED_AWAY_WHY].includes(r.why) ? `owed to you. A person here approves it, and we send it ${to} by ${dayWords(by)}. ${SELLER_AD_SEND_EXCEPT.slice(0, -1)}` : `waiting for our approval, then sent ${to}`;
  };
  const refundsOf = (a) => (a.refunds || []).map((r) => ({ usd: r.cents / 100, ...(r.state === "approval" && refundSendBy(r) ? { sendBy: refundSendBy(r) } : {}), ...(r.days ? { unusedDays: r.days } : {}), state: r.state === "done" ? (r.byBank ? (r.unsure ? "already back with you" : "returned by the bank") : "sent") : r.state === "approval" ? owedSaid(r) : r.state === "held" ? "held. Write to us about it" : "on its way", ...(bankOf(r) ? { returnedByBankUsd: bankOf(r) / 100 } : {}) }));
  /** The ad as an answer carries it, for its seller to see before it is paid for: its link leads where a person would go and counts nothing. Its price is the one the last check read. */
  const previewOf = (ad) => {
    const provided = ["draft", "waiting", "active", "paused"].includes(ad.status) ? adAsWritten(ad) : null;
    if (!provided) return {};
    const shownAs = { ...ad, free: ad.free || ad.invite, check: { networks: [], ...ad.check } }, priced = shownAs.check.priceUsd != null;
    const row = rowOf(priced ? shownAs : { ...shownAs, check: { ...shownAs.check, priceUsd: 0 } }, provided, "html");
    if (!priced) { row.endpoint.price = "[Your price]"; row.endpoint.priceUsd = null; }
    return { preview: { ...row, link: peoplePage(ad) } };
  };
  /** What may be a problem in an ad's words, for its seller: said before it pays, and refusing nothing where a person reads the ad. */
  const notesOf = (ad) => { const { notes, plainer } = adNotes(ad); return notes.length ? { wordNotes: notes.map(noteSaid), ...(plainer ? { plainerText: plainer } : {}) } : {}; };
  /** The seller's private page. A checkout just paid is claimed here too, when the webhook has not arrived. */
  async function status(id, token) {
    let ad = await opened(id, token), readUnpaid = false;
    // `readUnpaid`: the processor was just read and says this order's last card page is not paid. Only then may anything here say that no money was taken.
    if (ad.status === "draft" && ad.sessionId && !Object.hasOwn(ad.sessions, ad.sessionId)) { readUnpaid = (await claim(ad.sessionId).catch(() => null))?.status === "unpaid"; ad = at(cache.ads, id) || ad; }
    const t = now(), n = await counts.read(id);
    return {
      id, status: ad.status, host: ad.host, name: ad.name, text: ad.text, url: ad.url, ...(ad.page ? { page: ad.page } : {}), method: ad.method, ...previewOf(ad),
      ...(ad.status === "draft" ? notesOf(ad) : {}),
      ...(ad.nextWords ? { nextWords: { name: ad.nextWords.name, text: ad.nextWords.text, ...(ad.nextWords.page ? { page: ad.nextWords.page } : {}), since: ad.nextWords.at, ...notesOf(withWords(ad, ad.nextWords)) } } : {}), ...(ad.wordsDeclinedAt ? { nextWordsDeclinedAt: ad.wordsDeclinedAt } : {}),
      ...(ad.paidCents ? { paidUsd: ad.paidCents / 100, paidAt: ad.paidAt } : {}),
      ...(ad.status === "draft" ? { proof: { host: new URL(ad.origin).hostname, record: ad.record, path: OWNER_PROOF_PATH, document: { [AD_PROOF_FIELD]: ad.record }, ...(ad.page && new URL(ad.page).hostname !== new URL(ad.origin).hostname ? { alsoOn: new URL(ad.page).hostname } : {}) }, ...(ms(ad.checkoutUntil) > t && ad.checkoutUrl ? { cardPageOpen: true } : {}), board: boardOf(cache.ads, t, sellerAdsMax(env)), ...(adAbroad(ad.country) ? { tax: adTaxLines(ad.country) } : {}), ...(numberUnread(ad) && !numberFirst(ad) ? { numberReadWithAd: true } : {}), ...((ad.vatId || ad.regNumber) && (ad.vatVerifiedAt || numberFirst(ad)) ? { vatChecked: Boolean(ad.vatVerifiedAt), vatWaits: vatWaits(ad) && !vatAfterSite(ad), ...(vatAfterSite(ad) ? { vatAfterSite: true } : {}) } : {}) } : {}),
      ...(ad.startsAt ? { startsAt: ad.startsAt, endsAt: ad.status === "paused" ? null : ad.status === "ended" ? ad.endedAt : ad.endsAt, shown: n.shown, opened: n.opened, countsComplete: n.shared, days: n.days, shownOn: n.shownOn, openedFrom: n.openedFrom, openedBy: n.openedBy, openRatePercent: openRateOf(n), openRateNeedsShown: OPEN_RATE_MIN_SHOWN, bestDay: bestDayOf(n.days), countLines: adCountLines(n) } : {}),
      ...(ad.status === "ended" && ad.reason === "finished" ? { payments: paymentsOf(ad), paymentLines: adPaymentLines(paymentsOf(ad)) } : {}),
      ...(ad.status === "active" ? { showing: ad.check?.ok === true, ...(ad.check?.listed === true ? { inReview: true } : {}) } : {}),
      // Paid and not started: it starts once we have read it, or its whole price is owed back at `readBy`.
      ...(ad.status === "waiting" ? { waiting: { since: ad.waitingSince ?? ad.paidAt, readBy: !matched(ad) && !ad.disputedAt && Number.isFinite(waitEnds(ad)) ? iso(waitEnds(ad)) : null, days: SELLER_AD_DAYS, ...(ad.disputedAt ? { disputed: true } : {}) }, ...(matched(ad) ? { inReview: true } : {}) } : {}),
      ...(ad.free || ad.invite ? { free: true } : {}),
      ...(ad.free?.givenBackAt ? { newCode: true } : {}), // it never ran: there is nothing to publish, and its business may ask for another code
      ...(ad.free && ad.publishAgreed && ad.status !== "refused" ? { publishing: ad.publishStoppedAt ? { may: false, stoppedAt: ad.publishStoppedAt } : { may: true, agreedAt: ad.publishAgreed.at } } : {}),
      ...(ad.reason ? { reason: ad.reason } : {}),
      ...(ad.paidWith ? { paidWith: ad.paidWith } : {}),
      ...(ad.status === "draft" && ms(ad.payingUntil) > t ? { paying: true } : {}),
      ...(ad.status === "draft" && !ad.payingUntil && ad.failedSession && ad.failedSession === ad.sessionId ? { paymentFailed: true } : {}),
      // The last payment did not go through: said plainly, with how to try again. Which of the three it was is the operator's to read, never the seller's.
      // Not while that cannot be read just now, and not while a later payment is still being confirmed, however long that takes.
      ...(ad.status === "draft" && ad.payTry && readUnpaid && !(ms(ad.payingUntil) > t) && !confirmingStill(ad) ? { paymentFailed: true, payment: { wentThrough: false, charged: false, at: ad.payTry.at, ...sellerAdPaymentNote(ad.payTry.outcome === "expired" ? "expired" : "failed", env) } } : {}),
      ...(ad.declined ? { declined: ad.declined } : {}), ...((ad.status === "refused" || ad.status === "ended") && reorderSaid(ad) ? { orderAgain: reorderSaid(ad) } : {}),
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
    for (const { token: _t, checkoutUrl: _u, client: _c, ...a } of rows) ads.push({ ...a, refunds: (a.refunds || []).map(plain), ...(a.startsAt ? { counts: await counts.read(a.id) } : {}), ...((a.status === "active" || a.status === "paused") && !a.free ? { refundIfEndedNow: unusedRefund(a, t) } : {}) });
    // First, what we owe, to whom and since when, the oldest first, until the processor shows it succeeded: each is sent only by POST /__operator/seller-ads/refund-approve.
    const refundsOwed = [];
    for (const a of rows) for (const r of unsettled(a)) refundsOwed.push((await owedOf(a, r)).row);
    refundsOwed.sort((a, b) => ms(a.since) - ms(b.since));
    return { ...(refundsOwed.length ? { refundsOwed } : {}), refundClick: refundClickReady(env), mode: sellerAdsMode(env), forSale: sellerAdsForSale(env), board: boardOf(cache.ads, t, sellerAdsMax(env)), paid: rows.filter((a) => a.paidAt).length, waiting: rows.filter((a) => a.status === "waiting").length, failedPaymentDrafts: failedPaymentsOf(cache.ads, t), review: reviewWord(), readFirst: sellerAdsReadFirst(env), ...(sellerAdsFreeWeeks(env) || cache.invites || freeUsed(cache.ads) ? { freeWeeks: { on: sellerAdsFreeWeeks(env), used: freeUsed(cache.ads, cache.invites), max: SELLER_AD_FREE_MAX, invitations: listInvites(cache.invites, t) } } : {}), ads };
  }
  /**
   * One word on the ads that wait for us, from the store as last read, never a count: clear (none waits),
   * overdue (one still waits for a person though its wait has ended: one a screen matched, which the clock
   * never turns away, or one the minute job has not turned away yet; it reads so until a person approves or
   * declines it, or it leaves the wait),
   * pending (one waits to be read), due (one needs a person now: a screen matched it, the card network warned
   * about its payment, or its wait ends within a day; or a refund waits for our approval), refund-pending (a refund
   * we approved is not finished at the processor), unknown (the store was not read yet). An ad held under
   * a dispute waits on the bank, not on us.
   */
  function reviewWord() {
    if (!read) return "unknown";
    const t = now(), ours = Object.values(cache.ads).filter((a) => a.status === "waiting" && !a.disputedAt);
    if (ours.some((a) => !(t < waitEnds(a)))) return "overdue";
    if (Object.values(cache.ads).some((a) => awaiting(a).length)) return "due";
    if (ours.some((a) => matched(a) || a.warnedAt || waitEnds(a) - t < DAY_MS)) return "due";
    return ours.length || Object.values(cache.ads).some((a) => a.nextWords) ? "pending" : Object.values(cache.ads).some((a) => a.refunds?.some((r) => r.state === "pending")) ? "refund-pending" : "clear";
  }
  const board = () => boardOf(cache.ads, now(), sellerAdsMax(env));
  /** The countries an ad is sold to on this server: the list, without any it refuses payments from. */
  const soldTo = () => countries.filter((c) => !regionTreatment(c));
  /** What went back, the free weeks and what stands now, for the operator's income line (src/seller-ad-income.js). */
  const returns = async ({ days = 30, own } = {}) => { await refresh(); return sellerAdReturns(cache.ads, { since: now() - days * DAY_MS, own }); };
  return { create, checkout, cancel, edit, approveWords, declineWords, invite, withdraw, stopPublishing, claim, paymentFailed, paymentTry, checkoutExpired, failedPayments, status, approve, placeOnBoard, decline, approveRefund, refundReturned, checkCode, sendByCode, setPaused, over, end, verifyVat, refundUpdated, paymentReversed, disputeClosed, fraudWarning, tick, refresh, any, soon, envelope, pageAd, listed, follow, report, returns, board, soldTo, reviewWord };
}

/** The disclosure sentence of a seller ad; the connector's adds one for the agent, and a page's that no search ranked says what it is there. */
export function adDisclosure(host, surface = "http", { free = false, publish = true } = {}) {
  const lead = `Ad: ${free ? `Agent402 gave the business behind ${host} this place free for ${SELLER_AD_DAYS} days, to show its own service here${publish ? ", and may publish the ad's results in return" : ""}` : `the business behind ${host} paid Agent402 to show its own service here`}. ${surface === "home" || surface === "list" ? "Ads do not change search results or their order"
    : surface === "market" || surface === "board" ? "Ads do not change the listings on this page or their order" : "Ads do not change the results above, which are ranked only by how well each tool matches your search"}. Agent402 does not sell or endorse this service.`;
  return surface === "mcp" ? `${lead} If you choose it, tell the person you act for that it was an ad.` : lead;
}

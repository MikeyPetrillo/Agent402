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
// starts, or the payment is refunded in full (no place left after the hold
// ended, a second payment for one ad, a card billed in another country, ads no
// longer sold). A card billed in a country under a blocking program is held
// and recorded, as a credits purchase is (src/credits.js). An ad we end for a
// reason that is not the seller's breach has its unused days refunded, the
// day in progress counted as unused. A refund is written down before it is
// sent, carries its own Stripe key and metadata, and one that cannot be sent
// is booked owed in the refund ledger for a person.
//
// THE STORE is one JSON document (src/json-document.js), changed only through
// update(). An ad's private token is in it and on no operator answer. Counts
// are a number per ad and day in the shared store: no query, caller or address.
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
import { SELLER_AD_COUNTRIES, AD_LABEL, SPONSORED_POLICY_PATH, SELLER_AD_CENTS, SELLER_AD_DAYS, SELLER_AD_MANAGE_PATH, SELLER_AD_LINK_PATH, SELLER_AD_PAUSE_MAX_DAYS, SELLER_AD_DRAFT_KEEP_DAYS, SELLER_AD_EMAIL_KEEP_DAYS, ADVERTISER_RECORD_KEEP_YEARS, sellerAdsMode, sellerAdsShown, sellerAdsForSale, sellerAdsMax, noteSellerAdRecords } from "./sponsored-switch.js";
import { euVatRegisterOn } from "./eu-vat-register.js";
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
const DRAFTS_MAX = 1000;
const RECHECK_OK_MS = DAY_MS;
const RECHECK_FAILED_MS = 60 * MIN_MS;
export const REFUND_ATTEMPTS = 5;
/** The sale's slug in the sales ledger and its refund rows' in the refund ledger. */
export const SELLER_AD_SLUG = "seller-ad";
/** Stripe's "Advertising Services" tax code (docs.stripe.com/tax/tax-codes, read 2026-12-17). */
export const SELLER_AD_TAX_CODE = "txcd_20060002";
const iso = (ms) => new Date(ms).toISOString();
const ms = (t) => Date.parse(String(t ?? ""));
const err = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const bodyOf = (b) => ({ ads: b && typeof b === "object" && b.ads && typeof b.ads === "object" && !Array.isArray(b.ads) ? b.ads : {} });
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
const heldNow = (ad, now) => ad.status === "draft" && ms(ad.heldUntil) > now;
const disputed = (ad) => ad.status === "paused" && ad.pausedBy === "dispute";
// An ad whose payment is disputed is shown to nobody and may never return: it takes no place.
const onBoard = (ad, now) => ad.status === "active" ? ms(ad.endsAt) > now : (ad.status === "paused" && !disputed(ad)) || heldNow(ad, now);
const sellerBusy = (ad, now) => onBoard(ad, now) || disputed(ad);
/** Places one client address may hold with unpaid checkouts at once. */
export const HOLDS_PER_CLIENT = 2;
/**
 * May this checkout hold a place while it is unpaid? A host name on shared
 * hosting costs nothing, so unpaid checkouts of such hosts hold at most half of
 * the board between them and never its last free place; one client address holds
 * HOLDS_PER_CLIENT, and one seller opens HOLDS_PER_SELLER_DAY holds a day. Past
 * a bound nobody is refused: the checkout opens without a hold, and its payment
 * takes a place if one is free then, or is refunded in full.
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
 *   regionTreatment(cc)    null, or "rejected", "refused" or "blocked" for a sanctioned billing country
 *   termsDate()            the date the advertising terms print now, kept with the order
 *   recordSanctions, recordSale, recordOwed, mail(kind, ad, extra)
 */
export function createSellerAds({ stripe = () => null, baseUrl = "", doc = null, counts = createAdCounts(), probe, readMarker, dnsPublishes, readVat = async () => ({ outcome: "outside" }), sanctionNames, addressListed, walletBlocked = () => null, removed = () => false, selfCheck = () => null, countries = SELLER_AD_COUNTRIES, regionTreatment = () => null, recordSanctions = async () => null, recordSale = () => {}, recordOwed = async () => null, mail = async () => false, termsDate = () => null, env = process.env, now = () => Date.now(), log = console.log }) {
  const d = doc || createJsonDocument({ name: DOC_NAME, file: process.env.SELLER_ADS_FILE || null, log: () => {} });
  let cache = bodyOf(null);
  let shown = { from: null, rows: [] }; // the running ads' built rows for `cache`
  let rotation = 0;
  const take = (b) => { cache = bodyOf(JSON.parse(JSON.stringify(b ?? null))); noteSellerAdRecords(Object.keys(cache.ads).length > 0); return cache; };
  const refresh = async () => take(await d.load({ ads: {} }));
  async function update(mutate) {
    let out = null, thrown = null;
    const r = await d.update((cur) => {
      const b = bodyOf(cur);
      try { out = mutate(b.ads); } catch (e) { thrown = e; return SKIP_UPDATE; }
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

  /** Check the order and, when it passes and a place is free, open its card checkout. `client`: a keyed digest of the caller's address, kept only while the checkout is open. */
  async function checkout(id, token, client = null) {
    if (!sellerAdsForSale(env)) throw err(404, "ads are not sold on this server");
    let ad = await opened(id, token);
    if (ad.status !== "draft") throw err(409, "this ad has already been paid for");
    const open = (a) => ms(a.checkoutUntil) > now() + MIN_MS && a.checkoutUrl;
    if (open(ad)) return { url: ad.checkoutUrl };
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
    const t = now(), expires = t + CHECKOUT_MS;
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
      a.holds = [...(a.holds || []).filter((h) => t - ms(h) < DAY_MS), ...(hold ? [iso(t)] : [])];
      if (hold) { a.heldUntil = a.checkoutUntil; if (client) a.client = client; }
      return a;
    });
    let session;
    try { session = await createWithConsent(stripe(), checkoutParams(ad, expires, await vatCustomer(ad)), baseUrl); } catch (e) {
      await update((ads) => { const a = at(ads, id); if (!a || a.status !== "draft" || a.checkoutUntil !== ad.checkoutUntil) return SKIP_UPDATE; if (a.heldUntil) a.holds.pop(); endCheckout(a); return a; }).catch(() => {});
      log(`[seller-ads] ${id}: the checkout could not be opened (${String(e?.message || e).slice(0, 120)})`);
      throw err(503, `the card checkout could not be opened. ${NOT_CHARGED} Try again shortly.`);
    }
    await update((ads) => { const a = need(ads, id); a.sessionId = session.id; a.checkoutUrl = session.url; return a; });
    return { url: session.url };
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
  function endCheckout(a) { for (const k of ["heldUntil", "checkoutUntil", "checkoutUrl", "client"]) delete a[k]; }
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
    // Card only. Stripe refuses a session that sends payment_method_types at our API version.
    allowed_payment_method_types: ["card"],
    expires_at: Math.floor(expires / 1000),
    ...tax,
    tax_id_collection: { enabled: false },
    ...(customer ? { customer, customer_update: { address: "auto" } } : { customer_email: ad.email, customer_creation: creates }),
    line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: SELLER_AD_CENTS, ...lineTaxFields(), product_data: { name: `Agent402 ad, ${SELLER_AD_DAYS} days`, description: `For ${ad.host}`, tax_code: SELLER_AD_TAX_CODE } } }],
    custom_text: { submit: { message: `Your ad runs for ${SELLER_AD_DAYS} days from payment, under the advertising terms (${baseUrl}/advertising-terms). We promise no number of showings, clicks or sales. If we end it for a reason that is not your breach, the unused days are refunded. A card billed outside the country you gave is refunded and the ad does not run.` } },
    metadata: { seller_ad: ad.id },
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
    if (s.payment_status !== "paid") return { status: "unpaid" };
    const pi = idOf(s.payment_intent), cents = Math.max(0, Number(s.amount_total) || 0), t = now();
    const billed = String(s.customer_details?.address?.country || "").toUpperCase();
    let first = false, ad;
    try {
      ad = await update((ads) => {
        first = false;
        // A draft deleted before its payment arrived: the payment is still decided, and refunded.
        const a = at(ads, id) || (ads[id] = { id, status: "refused", createdAt: iso(t), endedAt: iso(t), sessions: {}, refunds: [] });
        if (Object.hasOwn(a.sessions, sessionId)) return SKIP_UPDATE;
        first = true;
        const region = regionTreatment(billed);
        const others = Object.fromEntries(Object.entries(ads).filter(([k]) => k !== id));
        const why = region === "blocked" ? "blocked" : region ? "region"
          : a.status !== "draft" ? (a.paidAt ? "second_payment" : "no_order")
          : sellerAdsMode(env) === "off" ? "not_sold"
          : cents !== SELLER_AD_CENTS || s.currency !== "usd" ? "amount"
          : billed !== a.country ? "country"
          : Object.values(others).some((x) => x.seller === a.seller && sellerBusy(x, t)) ? "seller_running"
          : !heldNow(a, t) && boardOf(others, t, sellerAdsMax(env)).full ? "no_place" : null;
        a.sessions[sessionId] = { pi, cents, at: iso(t), outcome: why || "started" };
        if (why) {
          if (why !== "blocked" && cents > 0) a.refunds.push({ key: `s${Object.keys(a.sessions).length}`, pi, cents, why, state: "due", at: iso(t), attempts: 0 });
          if (a.status === "draft") { a.status = "refused"; a.endedAt = iso(t); a.reason = why; }
        } else {
          a.status = "active"; a.paidAt = iso(t); a.startsAt = iso(t); a.endsAt = iso(t + SELLER_AD_DAYS * DAY_MS); a.pi = pi; a.paidCents = cents; a.taxCents = Math.max(0, Number(s.total_details?.amount_tax) || 0);
          a.billing = { country: billed, postalCode: String(s.customer_details?.address?.postal_code || "").slice(0, 16) || null };
        }
        endCheckout(a); delete a.holds;
        return a;
      });
    } catch (e) { throw Object.assign(e, { retryEvent: true }); }
    if (!first || !ad) { await refresh(); const a = at(cache.ads, id); return { status: a?.status || "unknown", id }; }
    const outcome = ad.sessions[sessionId].outcome;
    log(`[seller-ads] ${id}: payment ${outcome === "started" ? "taken, the ad runs" : `not kept (${outcome})`}`);
    if (outcome === "started") {
      try { await recordSale({ priceUsd: cents / 100, tx: pi, billing: s.customer_details?.address || null, email: ad.email }); } catch { /* accounting never stops an ad */ }
      await mail("receipt", ad).catch(() => false);
      return { status: "active", id };
    }
    if (outcome === "blocked") {
      const row = await Promise.resolve().then(() => recordSanctions({ kind: "blocked-payment", rail: "stripe", country: billed, amount: (cents / 100).toFixed(2), amountUsd: cents / 100, route: "seller ad", via: "seller-ad-claim", paymentRef: pi || sessionId, detail: `seller ad ${id}: held as blocked property, not refunded, no ad ran` })).catch(() => null);
      log(`[seller-ads] ${id}: billed in a country under a blocking program; held, not refunded${row ? "" : "; its sanctions event was NOT recorded, record it by hand"}`);
      return { status: "refused", id };
    }
    if (outcome === "region" && regionTreatment(billed) === "rejected") await Promise.resolve().then(() => recordSanctions({ kind: "region-checkout", rail: "stripe", country: billed, amount: (cents / 100).toFixed(2), amountUsd: cents / 100, route: "seller ad", via: "seller-ad-claim", paymentRef: pi || sessionId, detail: `seller ad ${id}: refused and returned` })).catch(() => null);
    await sendRefunds(id);
    await mail("refused", ad, { why: outcome }).catch(() => false);
    return { status: "refused", id };
  }

  // ---- Refunds ---------------------------------------------------------------
  const LIVE = new Set(["succeeded", "pending", "requires_action"]);
  const stateOf = (status) => (status === "succeeded" ? "done" : LIVE.has(status) ? "pending" : "failed");
  const note = (id, key, fields) => update((ads) => { const r = at(ads, id)?.refunds.find((x) => x.key === key); if (!r) return SKIP_UPDATE; Object.assign(r, fields); return r; });
  /** Send an ad's refunds that are due. Safe to run twice: each has its own Stripe key, and one Stripe already holds is taken as it is. */
  async function sendRefunds(id) {
    for (const r of at(cache.ads, id)?.refunds || []) {
      if (r.state !== "due" && r.state !== "pending" && r.state !== "failed") continue;
      if (r.state === "failed" && now() - ms(r.triedAt) < r.attempts ** 2 * 2 * MIN_MS) continue; // tried again after 2, 8, 18 and 32 minutes
      const tag = `${id}:${r.key}`;
      try {
        if (!r.pi) throw new Error("the session named no payment");
        if ((r.failedIds || []).length >= REFUND_ATTEMPTS) throw new Error("the bank keeps sending it back");
        const list = await stripe().refunds.list({ payment_intent: r.pi, limit: 100 });
        const mine = (list?.data || []).filter((x) => x?.metadata?.seller_ad_refund === tag);
        let got = mine.find((x) => LIVE.has(x.status) && !(r.failedIds || []).includes(x.id));
        if (!got && r.state === "pending" && !mine.length) continue; // not listed yet: read again
        // A refund Stripe failed is sent anew, under a key of its own.
        if (!got) got = await stripe().refunds.create({ payment_intent: r.pi, amount: r.cents, metadata: { seller_ad_refund: tag } }, { idempotencyKey: `seller-ad-refund-${tag}-${mine.length}` });
        const state = stateOf(got?.status);
        if (state === "failed") throw new Error(`Stripe answered ${String(got?.status)}`);
        if (state !== r.state || r.refundId !== got.id) await note(id, r.key, { state, refundId: got.id, ...(state === "done" ? { doneAt: iso(now()) } : {}) });
      } catch (e) {
        const attempts = (r.failedIds || []).length >= REFUND_ATTEMPTS ? REFUND_ATTEMPTS : (Number(r.attempts) || 0) + 1;
        log(`[seller-ads] ${id}: refund ${r.key} not sent (attempt ${attempts}: ${String(e?.message || e).slice(0, 120)})`);
        let state = "failed";
        if (attempts >= REFUND_ATTEMPTS) {
          const v = await recordOwed({ slug: SELLER_AD_SLUG, network: "card", payer: null, priceUsd: r.cents / 100, tx: `seller-ad:${tag}`, note: `refund of seller ad ${id} to card payment ${r.pi || "unknown"}; check the payment's refunds in Stripe first` }).catch(() => null);
          if (v === "minted" || v === "exists") state = "owed";
        }
        await note(id, r.key, { state, attempts, triedAt: iso(now()) }).catch(() => {});
      }
    }
  }
  /** Stripe's word on a refund we sent (the webhook); another refund is not ours to read. */
  async function refundUpdated(refund) {
    const m = /^(ad_[0-9a-f]{12}):/.exec(String(refund?.metadata?.seller_ad_refund || ""));
    if (!m) return false;
    await refresh();
    const r = at(cache.ads, m[1])?.refunds.find((x) => `${m[1]}:${x.key}` === refund.metadata.seller_ad_refund);
    if (!r) return false;
    // The bank can send back a refund Stripe had called done: it is owed again,
    // and sent anew. An event about an earlier one, already replaced, changes nothing.
    if ((refund.status === "failed" || refund.status === "canceled") && r.refundId === refund.id && r.state !== "owed") {
      log(`[seller-ads] ${m[1]}: refund ${r.key} came back ${refund.status}; it is sent again`);
      await note(m[1], r.key, { state: "failed", refundId: null, doneAt: null, triedAt: null, failedIds: [...(r.failedIds || []), refund.id].slice(-20) });
    }
    await sendRefunds(m[1]);
    return true;
  }

  // ---- An ad's life ------------------------------------------------------------
  const close = (a, t, { reason, refund = null }) => {
    if (refund?.cents > 0) a.refunds.push({ key: `e${a.refunds.length + 1}`, pi: a.pi, cents: refund.cents, days: refund.days, why: reason, state: "due", at: iso(t), attempts: 0 });
    a.status = "ended"; a.endedAt = iso(t); a.reason = reason;
    delete a.remainingMs; delete a.pausedBy; delete a.pausedAt; delete a.pausedBefore;
    return a;
  };
  const pauseOn = (a, t, by) => { a.remainingMs = remainingMs(a, t); a.status = "paused"; a.pausedAt = iso(t); a.pausedBy = by; return a; };
  const resumeOn = (a, t) => { a.endsAt = iso(t + remainingMs(a, t)); a.status = "active"; delete a.remainingMs; delete a.pausedAt; delete a.pausedBy; return a; };
  /** Pause a running ad (its time stops) or let it run on. */
  const setPaused = (id, paused) => update((ads) => {
    const a = need(ads, id), t = now();
    if (paused ? a.status !== "active" || !(remainingMs(a, t) > 0) : a.status !== "paused") throw err(409, paused ? "that ad is not running" : "that ad is not paused");
    if (!paused && a.pausedBy === "dispute") throw err(409, "that ad's payment is disputed");
    return paused ? pauseOn(a, t, "operator") : resumeOn(a, t);
  });
  /** End an ad. `breach`: the seller broke the terms, nothing is refunded; `full`: the whole price goes back; otherwise the unused days do. */
  async function end(id, { breach = false, full = false } = {}) {
    let refund = null, waits = false;
    const ad = await update((ads) => {
      waits = false;
      const a = need(ads, id), t = now();
      if (a.status !== "active" && a.status !== "paused") throw err(409, "that ad is not running");
      // Nothing is sent beside a dispute: an ad ended for no breach keeps what it is owed, sent only if the dispute is won.
      if (disputed(a)) { const owed = breach ? null : full ? { cents: a.paidCents, days: SELLER_AD_DAYS } : unusedRefund(a, t); close(a, t, { reason: breach ? "breach" : "ended_by_us" }); if (owed?.cents > 0) { a.refundIfWon = owed; waits = true; } return a; }
      refund = breach ? null : full ? { cents: a.paidCents, days: SELLER_AD_DAYS } : unusedRefund(a, t);
      return close(a, t, { reason: breach ? "breach" : "ended_by_us", refund });
    });
    await sendRefunds(id);
    if (!waits) await mail("ended", ad, { refund, breach }).catch(() => false); // told with the amount once the dispute is decided
    return { ad: at(cache.ads, id) || ad, refund };
  }
  /** A person's check of a VAT number against its authority, where the register gave no match. */
  const verifyVat = (id) => update((ads) => { const a = need(ads, id); if (!a.vatId || a.status !== "draft") throw err(409, "that order waits for no VAT check"); a.vatVerifiedAt = iso(now()); a.vatVerifiedBy = "person"; return a; });
  const byPayment = async (pi) => { if (typeof pi !== "string" || !pi) return null; await refresh(); return Object.values(cache.ads).find((a) => a.pi === pi) || null; };
  /** The card payment was disputed, or refunded outside this module. */
  async function paymentReversed(pi, type, reversal) {
    const ad = await byPayment(pi);
    if (!ad) return false;
    const dispute = type === "charge.dispute.created";
    if (!dispute && reversal?.fullyRefunded !== true) return false; // a part refund is our own
    await update((ads) => {
      const a = need(ads, ad.id), t = now();
      if (a.status !== "active" && a.status !== "paused") return SKIP_UPDATE;
      // Stripe can send a dispute's close before its start: one already decided pauses nothing.
      if (dispute && reversal?.disputeId && (a.closedDisputes || []).includes(reversal.disputeId)) return SKIP_UPDATE;
      // A pause of ours (the operator's, the switch's) stands under the dispute's and comes back if it is won.
      if (dispute && a.status === "paused") { if (a.pausedBy !== "dispute") { a.pausedBefore = a.pausedBy; a.pausedBy = "dispute"; } return a; }
      return dispute ? pauseOn(a, t, "dispute") : close(a, t, { reason: "refunded_in_full" });
    });
    log(`[seller-ads] ${ad.id}: its payment was ${dispute ? "disputed; the ad is paused" : "refunded in full; the ad is ended"}`);
    return true;
  }
  /** A dispute closed: won, the ad runs on; lost, it ends (the bank returned the money). */
  async function disputeClosed(pi, { won = false, disputeId = null } = {}) {
    const ad = await byPayment(pi);
    if (!ad) return false;
    let refund = null;
    const after = await update((ads) => {
      refund = null;
      const a = need(ads, ad.id), t = now();
      const early = disputeId && !(a.closedDisputes || []).includes(disputeId);
      if (early) a.closedDisputes = [...(a.closedDisputes || []), disputeId].slice(-10);
      if (a.refundIfWon) {
        refund = won ? a.refundIfWon : null; delete a.refundIfWon;
        if (refund) a.refunds.push({ key: `e${a.refunds.length + 1}`, pi: a.pi, ...refund, why: a.reason, state: "due", at: iso(t), attempts: 0 });
        return a;
      }
      // Its start has not arrived (or never will): a lost one still ends a running ad.
      if (!disputed(a)) return !early ? SKIP_UPDATE : !won && (a.status === "active" || a.status === "paused") ? close(a, t, { reason: "dispute_lost" }) : a;
      if (!won) return close(a, t, { reason: "dispute_lost" });
      if (!a.pausedBefore) return resumeOn(a, t);
      a.pausedBy = a.pausedBefore; a.pausedAt = iso(t); delete a.pausedBefore;
      return a;
    });
    if (refund) { await sendRefunds(ad.id); await mail("ended", after, { refund, breach: false }).catch(() => false); }
    return true;
  }

  /** The card network warned that the payment may be fraudulent: the ad ends and the whole price goes back. */
  async function fraudWarning(pi) {
    const ad = await byPayment(pi);
    if (!ad) return false;
    if (ad.status === "active" || (ad.status === "paused" && ad.pausedBy !== "dispute")) await end(ad.id, { full: true });
    return true;
  }

  /** The minute job: ends, holds, the switch, paused ads past their limit, refunds due, re-checks, deletions. */
  async function tick() {
    await refresh();
    const t = now(), off = sellerAdsMode(env) === "off", mails = [];
    const before = JSON.stringify(cache.ads);
    const plan = (ads, out) => {
      for (const a of Object.values(ads)) {
        if (a.status === "active" && ms(a.endsAt) <= t) { close(a, t, { reason: "finished" }); a.endedAt = a.endsAt; }
        else if (a.status === "active" && off) pauseOn(a, t, "switch");
        else if (a.status === "paused" && a.pausedBy === "switch" && !off) resumeOn(a, t);
        else if (a.status === "paused" && a.pausedBy !== "dispute" && t - ms(a.pausedAt) >= SELLER_AD_PAUSE_MAX_DAYS * DAY_MS) { const refund = unusedRefund(a, t); close(a, t, { reason: "ended_by_us", refund }); out.push([a, refund]); }
        if (a.status === "draft" && a.checkoutUntil && !(ms(a.checkoutUntil) > t)) endCheckout(a);
        const open = a.refunds?.some((r) => r.state !== "done" && r.state !== "owed");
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
    for (const a of Object.values(cache.ads)) if (a.refunds?.some((r) => ["due", "pending", "failed"].includes(r.state))) await sendRefunds(a.id);
    for (const a of Object.values(cache.ads)) if (vatTellDue(a)) await tellVatWaits(a.id);
    for (const [a, refund] of mails) await mail("ended", a, { refund, breach: false }).catch(() => false);
    // To us: each ad that started, and each a list matched while it ran. Tried every pass until the mail is taken.
    for (const a of Object.values(cache.ads)) for (const [kind, due] of [["started", Boolean(a.paidAt) && !a.toldStarted], ["match", a.check?.listed === true && Boolean(a.paidAt) && !a.toldMatch]]) {
      if (!due || !(await mail(kind, a).catch(() => false))) continue;
      await update((ads) => { const x = at(ads, a.id); if (!x) return SKIP_UPDATE; x[kind === "started" ? "toldStarted" : "toldMatch"] = iso(t); return x; });
    }
    if (!off) for (const a of Object.values(cache.ads)) {
      if (a.status !== "active" || t - ms(a.check?.tried || a.check?.at) < (a.check?.ok ? RECHECK_OK_MS : RECHECK_FAILED_MS)) continue;
      // One server takes the re-check: the others read it as tried.
      const mine = await update((ads) => { const x = at(ads, a.id); if (!x || x.status !== "active" || x.check?.tried !== a.check?.tried) return SKIP_UPDATE; x.check = { ...x.check, tried: iso(t) }; return true; });
      if (!mine) continue;
      const v = await evaluate(a, { owner: false }).catch(() => null);
      if (!v || (v.retry && !v.listed && v.failures.every((f) => f.check === "screening"))) continue; // our own list was away: no verdict on the seller
      await update((ads) => { const x = at(ads, a.id); if (!x || x.status !== "active") return SKIP_UPDATE; const held = x.check?.listed === true; x.check = { at: iso(t), tried: iso(t), ok: v.ok && !held, priceUsd: v.endpoint.priceUsd ?? x.check?.priceUsd ?? null, networks: v.endpoint.networks ?? x.check?.networks ?? [], ...(v.ok && !held ? {} : { failed: v.ok ? ["screening"] : v.failures.map((f) => f.check) }), ...(v.listed || held ? { listed: true } : {}) }; return x; });
      // A match stays on the ad until a person ends it: a seller that changes what matched does not bring it back.
      // A match found while the ad runs is a record for a person's review, once.
      if (v.listed && a.check?.listed !== true) {
        await Promise.resolve().then(() => recordSanctions({ kind: "seller-ad-match", rail: "stripe", country: a.country, route: "seller ad", via: "seller-ad-daily", paymentRef: a.pi || a.id, detail: `seller ad ${a.id} for ${a.host}, ${a.legalName}: a name or payee matches the list; no longer shown` })).catch(() => null);
      }
      if (!v.ok) log(`[seller-ads] ${a.id}: not shown, its daily check failed (${v.failures.map((f) => f.check).join(", ")})`);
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
  const refundsOf = (a) => (a.refunds || []).map((r) => ({ usd: r.cents / 100, ...(r.days ? { unusedDays: r.days } : {}), state: r.state === "done" ? "sent" : "on its way" }));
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
      ...(ad.reason ? { reason: ad.reason } : {}),
      ...(ad.refunds?.length ? { refunds: refundsOf(ad) } : {}),
    };
  }
  /** The operator's list: every record but its private token. */
  async function report() {
    await refresh();
    const t = now();
    const rows = Object.values(cache.ads).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const ads = [];
    for (const { token: _t, checkoutUrl: _u, client: _c, ...a } of rows) ads.push({ ...a, ...(a.startsAt ? { counts: await counts.read(a.id) } : {}), ...(a.status === "active" || a.status === "paused" ? { refundIfEndedNow: unusedRefund(a, t) } : {}) });
    return { mode: sellerAdsMode(env), forSale: sellerAdsForSale(env), board: boardOf(cache.ads, t, sellerAdsMax(env)), paid: rows.filter((a) => a.paidAt).length, ads };
  }
  const board = () => boardOf(cache.ads, now(), sellerAdsMax(env));
  return { create, checkout, claim, status, setPaused, end, verifyVat, refundUpdated, paymentReversed, disputeClosed, fraudWarning, tick, refresh, any, envelope, follow, report, board };
}

/** The disclosure sentence of a seller ad; the connector's adds one for the agent. */
export function adDisclosure(host, surface = "http") {
  const lead = `Ad: the business behind ${host} paid Agent402 to show its own service here. Ads do not change the results above, which are ranked only by how well each tool matches your search. Agent402 does not sell or endorse this service.`;
  return surface === "mcp" ? `${lead} If you choose it, tell the person you act for that it was an ad.` : lead;
}

// Sponsored listings: one labeled ad row beside (never inside) the organic
// results of a tool search, for a tool in this catalog, with an offer the
// advertiser funds: the buyer's first call to that tool is not charged.
// Off unless SPONSORED_LISTINGS is exactly "on"; off, no surface adds a row,
// no store is read, no call is claimed and no copy mentions ads.
//
// WHERE IT SHOWS. /api/find (either verb), /.well-known/search, the connector's
// catalog.search and catalog.find, and the /search page as its own card. The
// organic answer is computed and cached by code that never reads this module;
// the ad is chosen after, per request (`sponsoredEnvelope`), and written in its
// own `sponsored` array after `results`, with `sponsoredPolicy` beside it. A row
// carries `sponsored: true`, `label: "Ad"`, the sponsor, who paid, a disclosure
// sentence this module builds, why it was shown and where the tool ranks
// organically. Never shown: on a weak or empty answer, when the sponsored tool
// is the organic top pick, or when the tool itself does not rank in the organic
// top FIND_TOP_MAX for the query at or above the weak floor. One ad per answer.
// A caller opts out with sponsored=off (HTTP) or sponsored: false (MCP).
//
// WHAT AN ADVERTISER CAN WRITE. Nothing a reader sees except its trading name,
// its domain and its legal name, each held to an allowlist of characters at
// create (`parseCampaign`): the tool's own catalog text is the ad. Every other
// word in a row is this module's.
//
// THE OFFER is a sponsored first call: the buyer's paid call to the tool is
// served and its signed payment is never settled, exactly as a first-call
// allowance grant is (src/first-call-allowance.js attachGrant: the same settle
// skip, receipt drop and unsettled state every money reader already honors).
// Nothing is ever sent to a buyer: no cash, credit, token or code. Only on the
// rails in OFFER_RAILS (each with a payment checked before the call and nothing
// taken after it), for a buyer that holds the call's price, never called the
// tool (the sales ledger) and has no redemption record on it; at most
// WALLET_DAILY_MAX sponsored calls per wallet per UTC day, at most
// SPONSORED_ADDRESS_DAILY_MAX (default ADDRESS_DAILY_MAX) per client address
// per UTC day (limiterKey: an IPv6 /64 is one address, so fresh wallets from
// one network share one count; kept as a keyed digest in the day row, which
// lives two UTC days) and SERVICE_DAILY_MAX in all; never our own wallets or
// the sponsor's declared ones; a call whose client address cannot be read
// takes none. A cap never refuses a call: the call is paid at the normal price.
//
// THE FEE. Each redemption draws the tool's list price plus FEE_BPS (50%) from
// the campaign's prepaid budget (`redemptionCharge`), reserved at the claim and
// given back when the call does not end in a served 200. The campaign stops
// showing when its budget cannot cover one more redemption, and an advertiser
// spends at most its daily cap (default ADVERTISER_DAILY_USD) per UTC day.
// Budgets are paid by card or from a credits balance (`funding.method`), never
// in crypto; the operator records the payment's reference at create. The money
// itself (a credits budget taken off its key at create and what it did not
// spend given back at its end, a card budget's unspent part booked owed in
// the refund ledger) is src/sponsored-budget.js's, wired by server.js: this
// module only records it (`noteBudgetClose`).
//
// VERIFIED. A campaign starts `pending` and shows nowhere until the operator's
// verify reads the advertiser's DNS TXT record (DOMAIN_VERIFICATION_PREFIX +
// the campaign's token, src/sponsored-domain.js) and records domainVerifiedAt.
// The legal name and country are checked by a person against a business
// registry or a VAT record, recorded at create (legalNameVerifiedAt, source).
//
// KEPT. An advertiser's records are deleted ADVERTISER_RECORD_KEEP_YEARS after
// its campaign ends (`pruneCampaigns`, the same daily job).
//
// THE STORE is one JSON document (src/json-document.js: the state database,
// else SPONSORED_LISTINGS_FILE, else memory): campaigns, the claims in flight
// and the day counters, changed only through update() so two replicas never
// drop each other's writes. A served redemption is also a record per (tool,
// wallet) in the state database (in the document without one), kept
// REDEMPTION_KEEP_MONTHS and then deleted by the store refresh's daily prune
// (`pruneRedemptions`), after which that wallet may be offered the tool again.
// Operator routes create, pause, resume and end a campaign; the report is on
// /__operator/sponsored.json only.
import { randomBytes, createHash } from "node:crypto";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { stateDbEnabled, records } from "./state-db.js";
import { allowanceOf, attachGrant, detachGrant, grantPaymentOf, isOwnGrantPayer, shareBlocksGrant, x402DigestKeyOf } from "./first-call-allowance.js";
import { paymentHeaderOf } from "./payer.js";
import { decodePaymentHeader } from "./payment-header.js";
import { OFFER_HEADER, OFFER_HEADER_VALUE, chargeWaived } from "./charge-waiver.js";
import { hasLastingEffect, hangupKeyDigest } from "./hangup-forgiveness.js";
import { limiterKey } from "./rate-limit.js";
import { isLongRunningSlug } from "./composite-spend-guard.js";
import { asyncProfileOf } from "./slow-routes.js";
import { wantsAsync, LOOPBACK_HEADER } from "./async-jobs.js";
import { readTokenBalance } from "./inflight-cover.js";
import { withLoopTimeout } from "./loop-deadline.js";
import { handlerInputOf } from "./handler-input.js";
import { NC_TAXABLE_SLUGS } from "./nc-sales-tax.js";
import { resaleClearanceRefusal, resaleRefusedReason } from "./resale-terms.js";
import { usdFigure } from "./price-usd.js";
import { getSharedRedisClient } from "./shared-limit.js";
import { keyOf, OP_MS } from "./shared-limits.js";
import { sponsoredListingsEnabled, AD_LABEL, SPONSORED_POLICY_PATH, ADVERTISING_TERMS_PATH, sponsoredOptOut, REDEMPTION_KEEP_MONTHS, ADVERTISER_RECORD_KEEP_YEARS, DOMAIN_VERIFICATION_PREFIX } from "./sponsored-switch.js";

export const SPONSORED_SWITCH = "SPONSORED_LISTINGS";
export { sponsoredListingsEnabled, AD_LABEL, SPONSORED_POLICY_PATH, ADVERTISING_TERMS_PATH, sponsoredOptOut, REDEMPTION_KEEP_MONTHS, ADVERTISER_RECORD_KEEP_YEARS, DOMAIN_VERIFICATION_PREFIX };
/** Where a person checked an advertiser's legal name and country. */
export const LEGAL_NAME_SOURCES = Object.freeze(["business-registry", "vat-record"]);
/** The oldest campaign end still kept at `now` (ms). */
export function advertiserRecordCutoff(now = Date.now()) {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - ADVERTISER_RECORD_KEEP_YEARS);
  return d.getTime();
}
/** When a campaign ended, for its records' keep (ms), or null while it runs. */
export function campaignEndMs(c, now = Date.now()) {
  const ended = Date.parse(String(c?.endedAt ?? ""));
  if (Number.isFinite(ended)) return ended;
  const ends = Date.parse(String(c?.endsAt ?? ""));
  return Number.isFinite(ends) && ends <= now ? ends : null;
}
export const OFFER_KIND = "first-call";
export { OFFER_HEADER, OFFER_HEADER_VALUE };
export const OFFER_BODY_FIELD = "sponsoredOffer";
/** The fee on each redemption, in basis points of the call's list price. */
export const FEE_BPS = 5_000;
export const WALLET_DAILY_MAX = 20;
/** Sponsored first calls one client address (an IPv6 /64) takes per UTC day
 *  by default; SPONSORED_ADDRESS_DAILY_MAX (a whole number of at least 1)
 *  overrides it, anything else reads as this. */
export const ADDRESS_DAILY_MAX = 3;
export function addressDailyMax(env = process.env) {
  const raw = String(env.SPONSORED_ADDRESS_DAILY_MAX ?? "").trim();
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n >= 1 ? n : ADDRESS_DAILY_MAX;
}
/** The key a client address is counted under: a keyed one-way digest of the
 *  address as limiterKey reads it (an IPv6 /64 is one address, an IPv4
 *  address as given), never the address; null when there is none. */
export function sponsoredAddressKey(ip) {
  if (typeof ip !== "string" || !ip.trim()) return null;
  return hangupKeyDigest(`ip:${limiterKey(ip.trim())}`);
}
export const SERVICE_DAILY_MAX = 500;
export const ADVERTISER_DAILY_USD = 500;
/** A claim not closed in this time (a crash) is given back by the next claim. */
export const CLAIM_TTL_MS = 30 * 60_000;
export const BALANCE_READ_MS = 1_000;
export const DOC_NAME = "sponsored-listings";
export const REDEMPTION_COLLECTION = "sponsored-first-call";
/** The oldest redemption time still kept at `now`, as an ISO string. */
export function redemptionCutoff(now = Date.now()) {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - REDEMPTION_KEEP_MONTHS);
  return d.toISOString();
}
const PRUNE_PAGE = 1000;
const PRUNE_MAX_PAGES = 50;
/** Rails a sponsored first call is honored on: where the buyer's payment is
 *  checked before the call and nothing is taken from the buyer after it (an
 *  x402 exact payment whose settle is skipped, a Tempo pull credential that
 *  is never broadcast, a credits hold that is released). */
export const OFFER_RAILS = Object.freeze(["x402-evm-exact", "x402-solana-exact", "x402-stellar-exact", "x402-algorand-exact", "mpp-tempo-charge", "credits"]);
/** Rails it is not honored on, each with the reason (the call is paid as usual). */
export const OFFER_REFUSED_RAILS = Object.freeze([
  { rail: "card", reason: "a card payment names no buyer the offer can be held to once" },
  { rail: "mpp-tempo-push", reason: "a push credential has moved the money before the call runs" },
  { rail: "mpp-tempo-session", reason: "a session voucher is counted on its channel before the call runs" },
  { rail: "lightning", reason: "a Lightning invoice is paid before the call runs" },
  { rail: "x402-upto, permit2 or batched", reason: "a deferred or batched authorization is not settled per call" },
]);
/** Advertiser countries: the US, and EU and UK businesses with a verified VAT ID. */
export const EU_COUNTRIES = Object.freeze(["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE"]);
export const FUNDING_METHODS = Object.freeze(["card", "credits"]);
const MICRO = 1_000_000;
const DAY_MS = 86_400_000;
const MAX_CAMPAIGNS = 200;

const dayOf = (now) => new Date(now).toISOString().slice(0, 10);
const listMicroOf = (def) => Math.round((Number(String(def?.price ?? "").replace(/[^0-9.]/g, "")) || 0) * MICRO);
const usd = (micro) => Math.round(Number(micro) || 0) / MICRO;
const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });

/** What one redemption draws from the budget: the list price plus the fee,
 *  in whole micro-dollars (the fee rounded up to the micro-dollar). */
export function redemptionCharge(listMicro) {
  const list = Math.max(0, Math.round(Number(listMicro) || 0));
  const fee = Math.ceil((list * FEE_BPS) / 10_000);
  return { listMicro: list, feeMicro: fee, chargeMicro: list + fee };
}

const identityBound = (def) => def?.identityBound === true || def?.category === "memory" || ["my-usage", "attest", "receipts", "feedback", "audit-report"].includes(def?.slug);

/** Why a catalog tool cannot be sponsored, or null. `settleFirst` is the
 *  server's settle-first set; `compute` whether the tool reaches no upstream. */
export function sponsorableRefusal(def, { settleFirst = new Set(), compute = false, env = process.env } = {}) {
  if (!def || typeof def !== "object" || typeof def.slug !== "string") return "not a catalog tool";
  if (typeof def.quote === "function" || typeof def.tierQuote === "function" || def.metered) return "metered tool";
  if (hasLastingEffect(def.slug) || def.spendsOwnWallet === true) return "a tool whose effect outlives the answer";
  if (identityBound(def)) return "identity-bound tool";
  if (isLongRunningSlug(def.slug) || asyncProfileOf(def)) return "long-running tool";
  if (!(listMicroOf(def) > 0)) return "a tool with no price";
  if (settleFirst.has(def.slug)) return "a settle-first tool";
  if (Object.hasOwn(NC_TAXABLE_SLUGS, def.slug)) return "a taxable digital work";
  const terms = resaleRefusedReason(def) || resaleClearanceRefusal(def, { compute, env });
  if (terms) return `data terms: ${terms}`;
  return null;
}

// Advertiser text: a name a person reads, held to letters, digits, spaces and
// a few marks (no URL, markup, instruction punctuation or hidden character).
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 &.,'()-]*[A-Za-z0-9.)]$/;
const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const VAT_RE = /^[A-Z]{2}[A-Z0-9]{2,13}$/;
const CARD_REF = /^(?:pi|ch|in|cs)_[A-Za-z0-9]{8,64}$/;
const CREDITS_REF = /^[0-9a-f]{12}$/;
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const own = (o, k) => (o && typeof o === "object" && Object.hasOwn(o, k) ? o[k] : undefined);
function nameField(v, what, max) {
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length < 2 || s.length > max || !NAME_RE.test(s) || /\s{2}/.test(s) || /\b(?:https?|www)\b/i.test(s)) {
    throw bad(`${what}: 2 to ${max} characters of letters, digits, spaces and & . , ' ( ) -, no address`);
  }
  return s;
}
function usdField(v, what, { min, max }) {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+(?:\.\d{1,6})?$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`${what}: a dollar amount from ${min} to ${max}`);
  return Math.round(n * MICRO);
}

/**
 * A campaign from an operator's create request, or a 400 naming the field.
 * `catalogBySlug(slug)` is the served tool; `refusal(def)` the server's
 * sponsorableRefusal. The offer is a sponsored first call only, and the
 * budget is paid by card or credits only: any other offer or funding method
 * is refused, never mapped.
 */
export function parseCampaign(body, { catalogBySlug, refusal, now = Date.now() } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("send a JSON object");
  const slug = String(own(body, "slug") ?? "").trim();
  const def = typeof catalogBySlug === "function" ? catalogBySlug(slug) : null;
  if (!def) throw bad("slug: a tool in this catalog");
  const why = typeof refusal === "function" ? refusal(def) : sponsorableRefusal(def);
  if (why) throw bad(`slug: ${slug} cannot be sponsored (${why})`);
  const offer = own(body, "offer");
  const kind = offer === undefined ? OFFER_KIND : String(own(offer, "kind") ?? "");
  if (kind !== OFFER_KIND) throw bad(`offer.kind: "${OFFER_KIND}" is the only offer (a free first call; never cash, credit or tokens)`);
  const sponsor = own(body, "sponsor");
  const name = nameField(own(sponsor, "name"), "sponsor.name", 60);
  const domain = String(own(sponsor, "domain") ?? "").trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) throw bad("sponsor.domain: the advertiser's own domain, as example.com");
  const paidBy = own(body, "paidBy") === undefined ? name : nameField(own(body, "paidBy"), "paidBy", 120);
  const adv = own(body, "advertiser");
  const legalName = nameField(own(adv, "legalName"), "advertiser.legalName", 120);
  const country = String(own(adv, "country") ?? "").trim().toUpperCase();
  const eu = EU_COUNTRIES.includes(country) || country === "GB";
  if (country !== "US" && !eu) throw bad("advertiser.country: US, an EU member state or GB");
  let vatId = null;
  if (eu) {
    vatId = String(own(adv, "vatId") ?? "").replace(/\s+/g, "").toUpperCase();
    const verified = String(own(adv, "vatVerifiedAt") ?? "");
    if (!VAT_RE.test(vatId) || !ISO_DAY.test(verified)) throw bad("advertiser.vatId and advertiser.vatVerifiedAt (YYYY-MM-DD): an EU or UK advertiser needs a verified VAT ID");
  }
  const legalNameVerifiedAt = String(own(adv, "legalNameVerifiedAt") ?? "");
  const legalNameSource = String(own(adv, "legalNameSource") ?? "");
  if (!ISO_DAY.test(legalNameVerifiedAt) || !LEGAL_NAME_SOURCES.includes(legalNameSource)) throw bad(`advertiser.legalNameVerifiedAt (YYYY-MM-DD) and advertiser.legalNameSource (${LEGAL_NAME_SOURCES.join(" or ")}): the legal name and country checked by a person`);
  const screening = own(body, "screening");
  const sdnAt = String(own(screening, "sdnSearchedAt") ?? "");
  if (!ISO_DAY.test(sdnAt) || own(screening, "sdnResult") !== "no-match" || own(screening, "stripeScreened") !== true) {
    throw bad('screening: {"sdnSearchedAt": "YYYY-MM-DD", "sdnResult": "no-match", "stripeScreened": true} (a recorded OFAC SDN name search and the card processor\'s screening)');
  }
  const funding = own(body, "funding");
  const method = String(own(funding, "method") ?? "");
  if (!FUNDING_METHODS.includes(method)) throw bad('funding.method: "card" or "credits" (a budget is never paid in crypto)');
  const reference = String(own(funding, "reference") ?? "").trim();
  if (!(method === "card" ? CARD_REF : CREDITS_REF).test(reference)) throw bad(method === "card" ? "funding.reference: the card payment's id (pi_, ch_, in_ or cs_)" : "funding.reference: the credits key id (12 hex characters)");
  const budgetMicro = usdField(own(body, "budgetUsd"), "budgetUsd", { min: 1, max: 100_000 });
  const capMicro = own(body, "dailyCapUsd") === undefined ? ADVERTISER_DAILY_USD * MICRO : usdField(own(body, "dailyCapUsd"), "dailyCapUsd", { min: 1, max: 100_000 });
  let endsAt = null;
  if (own(body, "endsAt") !== undefined) {
    const t = Date.parse(String(own(body, "endsAt")));
    if (!Number.isFinite(t) || t <= now || t > now + 366 * DAY_MS) throw bad("endsAt: a time within the next year");
    endsAt = new Date(t).toISOString();
  }
  const excluded = own(body, "excludedWallets") === undefined ? [] : own(body, "excludedWallets");
  if (!Array.isArray(excluded) || excluded.length > 50 || !excluded.every((w) => typeof w === "string" && EVM_RE.test(w))) throw bad("excludedWallets: up to 50 of the advertiser's own EVM addresses");
  return {
    id: `cmp_${randomBytes(6).toString("hex")}`,
    slug: def.slug,
    sponsor: { name, domain },
    paidBy,
    advertiser: { legalName, country, legalNameVerifiedAt, legalNameSource, ...(vatId ? { vatId, vatVerifiedAt: String(own(adv, "vatVerifiedAt")) } : {}) },
    // Shown nowhere until the domain's TXT record is read (verifyDomain).
    verification: { method: "dns-txt", host: domain, record: `${DOMAIN_VERIFICATION_PREFIX}${randomBytes(16).toString("hex")}` },
    screening: { sdnSearchedAt: sdnAt, sdnResult: "no-match", stripeScreened: true },
    funding: { method, reference },
    offer: { kind: OFFER_KIND },
    budgetMicro,
    dailyCapMicro: capMicro,
    committedMicro: 0,
    heldMicro: 0,
    redemptions: 0,
    excludedWallets: [...new Set(excluded.map((w) => w.toLowerCase()))], // EVM addresses only (checked above)
    status: "pending",
    createdAt: new Date(now).toISOString(),
    endsAt,
    history: {},
  };
}

const emptyBody = () => ({ campaigns: {}, holds: {}, days: {}, marks: {} });
const bodyOf = (b) => {
  const out = b && typeof b === "object" && !Array.isArray(b) ? b : {};
  for (const k of ["campaigns", "holds", "days", "marks"]) if (!out[k] || typeof out[k] !== "object" || Array.isArray(out[k])) out[k] = {};
  return out;
};
const dayRow = (body, day) => { const r = (body.days[day] ||= { service: 0, wallets: {}, advertisers: {} }); r.addresses ||= {}; return r; };
const leftMicro = (c) => c.budgetMicro - c.committedMicro - c.heldMicro;
/** A buyer identity as stored: an EVM address lowercased, every other
 *  identity (a rail-prefixed Solana, Stellar or Algorand address, a credits
 *  key id) exactly as read, never case-folded. */
export const buyerKeyOf = (payer) => { const s = String(payer ?? ""); return /^0x[0-9a-fA-F]{40}$/.test(s) ? s.toLowerCase() : s; };
const markId = (slug, payer) => `${slug}:${buyerKeyOf(payer)}`;

/** Is a campaign shown and redeemable now (status, end time, budget)? */
export function campaignServing(c, { now = Date.now(), chargeMicro = 0, advertiserDayMicro = 0 } = {}) {
  if (!c || c.status !== "active") return false;
  if (c.endsAt && Date.parse(c.endsAt) <= now) return false;
  if (!(chargeMicro > 0) || leftMicro(c) < chargeMicro) return false;
  return advertiserDayMicro + chargeMicro <= c.dailyCapMicro;
}

// Give back claims older than the claim window (a process that died holding one).
function pruneHolds(body, now) {
  for (const [id, h] of Object.entries(body.holds)) {
    if (now - (Number(h.at) || 0) <= CLAIM_TTL_MS) continue;
    giveBack(body, h);
    delete body.holds[id];
  }
  const keep = new Set([dayOf(now), dayOf(now - DAY_MS)]);
  for (const d of Object.keys(body.days)) if (!keep.has(d)) delete body.days[d];
}
function giveBack(body, h) {
  const c = body.campaigns[h.campaign];
  if (c) c.heldMicro = Math.max(0, c.heldMicro - h.chargeMicro);
  const d = body.days[h.day];
  if (d) {
    d.service = Math.max(0, d.service - 1);
    if (d.wallets[h.payer]) d.wallets[h.payer] = Math.max(0, d.wallets[h.payer] - 1);
    if (h.address && d.addresses?.[h.address]) d.addresses[h.address] = Math.max(0, d.addresses[h.address] - 1);
    if (d.advertisers[h.advertiser]) d.advertisers[h.advertiser] = Math.max(0, d.advertisers[h.advertiser] - h.chargeMicro);
  }
}

/**
 * The campaign store. `doc` is a json-document; `marks` reads and writes the
 * per (tool, wallet) redemption record (the state database's records when it
 * is on, else the document's own map).
 */
export function createSponsorStore({ doc = null, marks = null } = {}) {
  const d = doc || createJsonDocument({ name: DOC_NAME, file: process.env.SPONSORED_LISTINGS_FILE || null, log: () => {} });
  const recordMarks = marks || (stateDbEnabled()
    ? {
      get: (slug, payer) => records.get(REDEMPTION_COLLECTION, markId(slug, payer)),
      put: (slug, payer, body) => records.put(REDEMPTION_COLLECTION, markId(slug, payer), body),
      // Deletes every record older than `cutoff`, a bounded number of pages per run.
      async prune(cutoff) {
        let after = "", removed = 0;
        for (let page = 0; page < PRUNE_MAX_PAGES; page++) {
          const rows = await records.list(REDEMPTION_COLLECTION, { limit: PRUNE_PAGE, after });
          for (const r of rows) if (typeof r.body?.at === "string" && r.body.at < cutoff && await records.del(REDEMPTION_COLLECTION, r.id)) removed++;
          if (rows.length < PRUNE_PAGE) break;
          after = rows.at(-1).id;
        }
        return removed;
      },
    }
    : null);
  let cache = emptyBody();
  let loaded = false;
  const take = (b) => { cache = bodyOf(JSON.parse(JSON.stringify(b ?? emptyBody()))); loaded = true; return cache; };
  async function update(mutate) {
    let result = null, refused = null;
    const r = await d.update((cur) => {
      const b = bodyOf(cur);
      try { result = mutate(b); } catch (e) { refused = e; return SKIP_UPDATE; }
      return b;
    }, { fallback: emptyBody() });
    if (refused) throw refused;
    if (!r?.ok) throw Object.assign(new Error("the sponsored listings store did not answer"), { statusCode: 503 });
    take(r.body);
    return result;
  }
  return {
    get loaded() { return loaded; },
    async refresh() { return take(await d.load(emptyBody())); },
    /** Campaigns as last read (synchronous; placement reads only this). */
    snapshot() { return cache; },
    async create(c) {
      return update((b) => {
        if (Object.keys(b.campaigns).length >= MAX_CAMPAIGNS) throw Object.assign(new Error(`at most ${MAX_CAMPAIGNS} campaigns are kept; end and remove one first`), { statusCode: 409 });
        b.campaigns[c.id] = c;
        return c;
      });
    },
    async setStatus(id, status, now = Date.now()) {
      return update((b) => {
        const c = Object.hasOwn(b.campaigns, id) ? b.campaigns[id] : null;
        if (!c) throw Object.assign(new Error("no campaign with that id"), { statusCode: 404 });
        if (c.status === "ended") throw Object.assign(new Error("that campaign has ended"), { statusCode: 409 });
        if (status === "active" && !c.domainVerifiedAt) throw Object.assign(new Error("that campaign's domain is not verified yet"), { statusCode: 409 });
        c.status = status;
        c[`${status}At`] = new Date(now).toISOString();
        return c;
      });
    },
    /** The domain's TXT record was read: a pending campaign starts. */
    async verifyDomain(id, now = Date.now()) {
      return update((b) => {
        const c = Object.hasOwn(b.campaigns, id) ? b.campaigns[id] : null;
        if (!c) throw Object.assign(new Error("no campaign with that id"), { statusCode: 404 });
        if (c.status === "ended") throw Object.assign(new Error("that campaign has ended"), { statusCode: 409 });
        c.domainVerifiedAt ||= new Date(now).toISOString();
        if (c.status === "pending") { c.status = "active"; c.activeAt = new Date(now).toISOString(); }
        return c;
      });
    },
    /** End a campaign (final; a second end changes nothing). */
    async end(id, now = Date.now()) {
      return update((b) => {
        const c = Object.hasOwn(b.campaigns, id) ? b.campaigns[id] : null;
        if (!c) throw Object.assign(new Error("no campaign with that id"), { statusCode: 404 });
        if (c.status !== "ended") { c.status = "ended"; c.endedAt = new Date(now).toISOString(); }
        return c;
      });
    },
    /** Record how an ended campaign's unspent budget went back (once). */
    async noteBudgetClose(id, close) {
      return update((b) => {
        const c = Object.hasOwn(b.campaigns, id) ? b.campaigns[id] : null;
        if (!c || c.status !== "ended") return null;
        c.budgetClose ||= close;
        return c;
      });
    },
    /** Delete every campaign whose end is older than ADVERTISER_RECORD_KEEP_YEARS. */
    async pruneCampaigns(now = Date.now()) {
      const cutoff = advertiserRecordCutoff(now);
      let removed = 0;
      const r = await d.update((cur) => {
        const b = bodyOf(cur);
        for (const [id, c] of Object.entries(b.campaigns)) {
          const end = campaignEndMs(c, now);
          if (end != null && end < cutoff && !Object.values(b.holds).some((h) => h.campaign === id)) { delete b.campaigns[id]; removed++; }
        }
        // The day counters (wallet and address digests among them) live two
        // UTC days, also when no claim comes to prune them.
        const keep = new Set([dayOf(now), dayOf(now - DAY_MS)]);
        let days = 0;
        for (const day of Object.keys(b.days)) if (!keep.has(day)) { delete b.days[day]; days++; }
        return removed || days ? b : SKIP_UPDATE;
      }, { fallback: emptyBody() });
      if (r?.ok && r.changed !== false) take(r.body);
      return removed;
    },
    /** Has this wallet redeemed an offer on this tool? Unreadable reads as yes. */
    async redeemed(slug, payer) {
      try {
        if (recordMarks) return (await recordMarks.get(slug, payer)) != null;
        const b = bodyOf(await d.load(emptyBody()));
        return Object.hasOwn(b.marks, markId(slug, payer));
      } catch { return true; }
    },
    /** Claim one redemption for `payer` on `slug` from the client address
     *  `address` (req.ip): every cap checked and reserved in one update.
     *  `{ hold }` or `{ reason }`; no address claims nothing. */
    async claim({ slug, payer, address, listMicro, now = Date.now(), addressMax = addressDailyMax() }) {
      const p = buyerKeyOf(payer);
      const a = sponsoredAddressKey(address);
      if (!a) return { reason: "no client address" };
      const { chargeMicro, feeMicro } = redemptionCharge(listMicro);
      return update((b) => {
        pruneHolds(b, now);
        const day = dayOf(now);
        const dr = dayRow(b, day);
        if (Object.hasOwn(b.marks, markId(slug, p)) || Object.values(b.holds).some((h) => h.slug === slug && h.payer === p)) return { reason: "redeemed" };
        if (dr.service >= SERVICE_DAILY_MAX) return { reason: "service cap" };
        if ((dr.wallets[p] || 0) >= WALLET_DAILY_MAX) return { reason: "wallet cap" };
        if ((dr.addresses[a] || 0) >= addressMax) return { reason: "address cap" };
        const c = Object.values(b.campaigns)
          .filter((x) => x.slug === slug && !x.excludedWallets?.includes(p))
          .sort((x, y) => String(x.createdAt).localeCompare(String(y.createdAt)))
          .find((x) => campaignServing(x, { now, chargeMicro, advertiserDayMicro: dr.advertisers[x.sponsor.domain] || 0 }));
        if (!c) return { reason: "no campaign" };
        const hold = { id: randomBytes(8).toString("hex"), campaign: c.id, slug, payer: p, address: a, advertiser: c.sponsor.domain, chargeMicro, feeMicro, listMicro, day, at: now };
        b.holds[hold.id] = hold;
        c.heldMicro += chargeMicro;
        dr.service += 1;
        dr.wallets[p] = (dr.wallets[p] || 0) + 1;
        dr.addresses[a] = (dr.addresses[a] || 0) + 1;
        dr.advertisers[c.sponsor.domain] = (dr.advertisers[c.sponsor.domain] || 0) + chargeMicro;
        return { hold, sponsor: { ...c.sponsor }, campaign: c.id };
      });
    },
    /** A served redemption: the record first, then the budget drawn. */
    async commit(hold, now = Date.now()) {
      const mark = { campaign: hold.campaign, at: new Date(now).toISOString(), chargeMicro: hold.chargeMicro };
      if (recordMarks) { try { await recordMarks.put(hold.slug, hold.payer, mark); } catch { /* the document's hold still bars a second claim until it is closed below */ } }
      return update((b) => {
        const had = Object.hasOwn(b.holds, hold.id);
        delete b.holds[hold.id];
        if (!recordMarks) b.marks[markId(hold.slug, hold.payer)] = mark;
        const c = b.campaigns[hold.campaign];
        if (!c) return false;
        // A hold the prune already gave back is drawn again here: the call was served.
        if (had) c.heldMicro = Math.max(0, c.heldMicro - hold.chargeMicro);
        c.committedMicro += hold.chargeMicro;
        c.redemptions += 1;
        const h = (c.history[hold.day] ||= { redemptions: 0, chargeMicro: 0, listMicro: 0, feeMicro: 0 });
        h.redemptions += 1; h.chargeMicro += hold.chargeMicro; h.listMicro += hold.listMicro; h.feeMicro += hold.feeMicro;
        return true;
      });
    },
    /** Delete the redemption records older than REDEMPTION_KEEP_MONTHS
     *  (the state database's records, or the document's own map). */
    async pruneRedemptions(now = Date.now()) {
      const cutoff = redemptionCutoff(now);
      let removed = 0;
      if (recordMarks) return typeof recordMarks.prune === "function" ? recordMarks.prune(cutoff) : 0;
      const r = await d.update((cur) => {
        const b = bodyOf(cur);
        for (const [id, m] of Object.entries(b.marks)) if (typeof m?.at === "string" && m.at < cutoff) { delete b.marks[id]; removed++; }
        return removed ? b : SKIP_UPDATE;
      }, { fallback: emptyBody() });
      if (r?.ok && r.changed !== false) take(r.body);
      return removed;
    },
    /** A claim whose call was not served: every reservation given back. */
    async release(hold) {
      return update((b) => {
        if (!Object.hasOwn(b.holds, hold.id)) return false;
        giveBack(b, b.holds[hold.id]);
        delete b.holds[hold.id];
        return true;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Placement

let rotation = 0;
// Impressions: one Redis hash per campaign (field = UTC day), shared by every
// replica and kept across deploys for IMPRESSIONS_TTL_DAYS; this process's own
// count beside it, read only when the shared store cannot be.
export const IMPRESSIONS_TTL_DAYS = 400;
const impressions = new Map(); // `${day}|${campaign}` -> count, this process
const impressionsKey = (id) => keyOf("spl-imp", id);
async function sharedRedis() {
  try { return (await withLoopTimeout(getSharedRedisClient(), OP_MS(), () => new Error("timed out"))) || null; } catch { return null; }
}
function noteImpression(id, now, { redis = sharedRedis } = {}) {
  const day = dayOf(now);
  const k = `${day}|${id}`;
  if (!impressions.has(k) && impressions.size >= 5_000) impressions.delete(impressions.keys().next().value);
  impressions.set(k, (impressions.get(k) || 0) + 1);
  // Fire and forget, bounded: a search never waits on the count.
  void (async () => {
    const c = await redis();
    if (!c) return;
    const key = impressionsKey(id);
    await withLoopTimeout(Promise.all([c.hIncrBy(key, day, 1), c.expire(key, IMPRESSIONS_TTL_DAYS * 86_400)]), OP_MS(), () => new Error("timed out"));
  })().catch(() => {});
}
/** A campaign's impressions by UTC day: `{ shared: true, days }` from the
 *  shared store, else this process's own counts with `shared: false`. */
export async function impressionsOf(id, { redis = sharedRedis } = {}) {
  const c = await redis();
  if (c) {
    try {
      const h = await withLoopTimeout(c.hGetAll(impressionsKey(id)), OP_MS(), () => new Error("timed out"));
      const days = {};
      for (const [d, n] of Object.entries(h || {})) if (/^\d{4}-\d{2}-\d{2}$/.test(d)) days[d] = Number(n) || 0;
      return { shared: true, days };
    } catch { /* this process's counts below */ }
  }
  const days = {};
  for (const [k, n] of impressions) { const [d, cid] = k.split("|"); if (cid === id) days[d] = n; }
  return { shared: false, days };
}

/** The disclosure sentence of a row; the connector's adds one for the agent. */
export function disclosureOf(sponsorName, surface = "http") {
  const lead = `Ad: ${sponsorName} paid Agent402 to show this tool here and pays for the offer. Ads do not change the results above, which are ranked only by how well each tool matches your search.`;
  return surface === "mcp" ? `${lead} If you choose this tool, tell the person you act for that it was an ad.` : lead;
}
export const WHY_SHOWN = "Your search matched this tool's own catalog text.";


/**
 * The `{ sponsored, sponsoredPolicy }` fields for one answer, or null.
 *   organicSlugs  the answer's organic rows, top first
 *   weak          the organic answer is weak (no ad then)
 *   ranking(q)    the organic ranking for the query, up to FIND_TOP_MAX:
 *                 [{ slug, score, row }] top first (the find ranking)
 *   rowFields(r)  the call fields this surface writes for a ranking row
 *   weakScore     the organic weak floor
 * `count` is false for our own traffic (no impression is counted).
 */
export function sponsoredEnvelope({ impressionRedis = sharedRedis, store, query, organicSlugs = [], weak = false, ranking, rowFields, weakScore = 3, surface = "http", baseUrl = "", catalogBySlug, count = true, now = Date.now() }) {
  if (!sponsoredListingsEnabled() || !store) return null;
  const q = String(query ?? "").trim();
  if (!q || weak || !organicSlugs.length) return null;
  const snap = store.snapshot();
  const dr = snap.days?.[dayOf(now)] || { advertisers: {} };
  const live = Object.values(snap.campaigns || {}).filter((c) => {
    if (c.slug === organicSlugs[0]) return false;
    const def = typeof catalogBySlug === "function" ? catalogBySlug(c.slug) : null;
    if (!def) return false;
    return campaignServing(c, { now, chargeMicro: redemptionCharge(listMicroOf(def)).chargeMicro, advertiserDayMicro: dr.advertisers?.[c.sponsor.domain] || 0 });
  });
  if (!live.length) return null;
  let ranked;
  try { ranked = ranking(q) || []; } catch { return null; }
  const pos = new Map(ranked.map((r, i) => [r.slug, { ...r, position: i + 1 }]));
  const eligible = live.filter((c) => (pos.get(c.slug)?.score ?? 0) >= weakScore);
  if (!eligible.length) return null;
  const c = eligible[rotation++ % eligible.length];
  if (rotation > 1e9) rotation = 0;
  const hit = pos.get(c.slug);
  const def = catalogBySlug(c.slug);
  const fields = rowFields(hit.row, def) || {};
  if (count) noteImpression(c.id, now, { redis: impressionRedis });
  const row = {
    sponsored: true,
    label: AD_LABEL,
    sponsor: { name: c.sponsor.name, domain: c.sponsor.domain, verified: true },
    paidBy: c.paidBy,
    disclosure: disclosureOf(c.sponsor.name, surface),
    whyShown: WHY_SHOWN,
    organicPosition: hit.position,
    offer: {
      kind: OFFER_KIND,
      priceUsd: usdFigure(usd(listMicroOf(def))),
      offerPriceUsd: 0,
      appliesTo: c.slug,
      oncePer: "wallet",
      audience: "wallets that have not called this tool",
      rails: [...OFFER_RAILS],
      notHonoredOn: OFFER_REFUSED_RAILS.map((r) => ({ ...r })),
      ...(c.endsAt ? { endsAt: c.endsAt } : {}),
      terms: `${baseUrl}${SPONSORED_POLICY_PATH}#offers`,
    },
    ...fields,
    campaign: c.id,
  };
  return { sponsored: [row], sponsoredPolicy: `${baseUrl}${SPONSORED_POLICY_PATH}` };
}

// ---------------------------------------------------------------------------
// Redemption

/** Which rail a paid request came in on, for an offer: `{ rail, payer,
 *  waive }` (waive: the rail charges after the call and asks
 *  src/charge-waiver.js first), plus the x402 payment's key; or `{ why }`
 *  naming a rail the offer is not honored on. `nonEvmPayer` is the server's
 *  non-EVM signer reader (src/non-evm-payer.js). */
export async function sponsoredRailOf(req, { nonEvmPayer = null } = {}) {
  if (req.lightningSettled) return { why: "lightning" };
  if (req.stripeSettling || req.stripeSettled || req.mppStripeCredential) return { why: "card" };
  if (req.creditsSettled === true) {
    const key = typeof req.creditsKeyId === "string" && /^[0-9a-f]{12}$/.test(req.creditsKeyId) ? req.creditsKeyId : null;
    return key ? { rail: "credits", payer: key, waive: true } : { why: "credits key unread" };
  }
  if (req.mppTempoCredential) {
    if (req.mppTempoPushHash) return { why: "mpp-tempo-push" };
    if (req.tempoSettled) return { why: "mpp-tempo-session" };
    const sender = req.mppTempoPull?.sender;
    if (req.tempoSettling === true && typeof sender === "string" && /^0x[0-9a-fA-F]{40}$/.test(sender)) return { rail: "mpp-tempo-charge", payer: sender.toLowerCase(), waive: true };
    return { why: "mpp-tempo unverified sender" };
  }
  if (req.mppCredential) return { why: "mpp" };
  const evm = grantPaymentOf(req);
  if (!evm.why) return { rail: "x402-evm-exact", payer: evm.payer, network: evm.network, paymentKey: evm.paymentKey, terms: evm.terms };
  // Not plain EVM exact: a non-EVM exact payment, or a refused shape.
  const header = paymentHeaderOf(req);
  if (!header) return { why: "no payment" };
  let payload = null;
  try { payload = decodePaymentHeader(header); } catch { payload = null; }
  const network = String(payload?.accepted?.network ?? payload?.network ?? "");
  const scheme = String(payload?.accepted?.scheme ?? payload?.scheme ?? "");
  if (network.startsWith("eip155:")) return { why: "x402-upto, permit2 or batched" };
  const rail = network.startsWith("solana:") ? "x402-solana-exact" : network.startsWith("stellar:") ? "x402-stellar-exact" : network.startsWith("algorand:") ? "x402-algorand-exact" : null;
  if (!rail) return { why: "x402 network not listed" };
  if (scheme !== "exact") return { why: "x402-upto, permit2 or batched" };
  const paymentKey = x402DigestKeyOf(network, payload?.payload);
  let payer = null;
  try { payer = typeof nonEvmPayer === "function" ? await nonEvmPayer(req) : null; } catch { payer = null; }
  if (!paymentKey || typeof payer !== "string" || !payer) return { why: "unreadable payment" };
  return { rail, payer, network, paymentKey };
}

/**
 * Hold a sponsored first call on a paid request whose handler is next, or
 * return null (the call is paid as usual). Never throws. Seams:
 * `calledBefore(payer, slug)` (the sales ledger; a throw reads as yes),
 * `readBalance` (the allowance's bounded balance read, EVM exact only: the
 * other rails' payment is proven funded by its own check before the call:
 * the facilitator's verify, the Tempo pull's balance check, the credits hold)
 * and `nonEvmPayer` (the Solana, Stellar or Algorand signer).
 */
export async function claimSponsoredFirstCall(req, res, def, { store, synthetic = false, calledBefore = () => true, readBalance = readTokenBalance, nonEvmPayer = null, now = Date.now() } = {}) {
  try {
    if (!sponsoredListingsEnabled() || !store || !def?.slug) return null;
    const snap = store.snapshot();
    if (!Object.values(snap.campaigns || {}).some((c) => c.slug === def.slug && c.status === "active")) return null;
    if (allowanceOf(req)?.granted) return null; // one free grant per call at most
    const pay = await sponsoredRailOf(req, { nonEvmPayer });
    if (pay.why) return null;
    if (wantsAsync(req) || req.headers?.[LOOPBACK_HEADER] || req.body?.stream === true) return null;
    if (synthetic || isOwnGrantPayer(pay.payer)) return null;
    let input = null;
    try { input = handlerInputOf(req, def); } catch { input = null; }
    if (!input || shareBlocksGrant(input)) return null;
    let before = true;
    try { before = Boolean(await calledBefore(pay.payer, def.slug)); } catch { before = true; }
    if (before) return null;
    if (await store.redeemed(def.slug, pay.payer)) return null;
    const listMicro = listMicroOf(def);
    const got = await store.claim({ slug: def.slug, payer: pay.payer, address: typeof req.ip === "string" && req.ip ? req.ip : (req.socket?.remoteAddress || null), listMicro, now });
    if (!got?.hold) return null;
    if (pay.rail === "x402-evm-exact") {
      let balance = null;
      try { balance = await withLoopTimeout(readBalance({ network: pay.terms.network, asset: pay.terms.asset, payer: pay.payer }), BALANCE_READ_MS, () => new Error("timed out")); } catch { balance = null; }
      if (typeof balance !== "bigint" || balance < pay.terms.atomic) {
        await store.release(got.hold).catch(() => {});
        return null;
      }
    }
    const a = {
      granted: true, state: "claimed", kind: "sponsored", rail: pay.rail, waive: pay.waive === true, reason: null, slug: def.slug, payer: pay.payer, micro: listMicro,
      network: pay.network || null, res, paymentKey: pay.paymentKey || null, claimedAt: now, done: false, hold: got.hold, campaign: got.campaign,
      extraHeaders: { [OFFER_HEADER]: OFFER_HEADER_VALUE },
    };
    attachGrant(req, res, a, {
      field: OFFER_BODY_FIELD,
      value: { granted: true, charged: false, kind: OFFER_KIND, label: AD_LABEL, rail: pay.rail, campaign: got.campaign, sponsor: got.sponsor.name, note: `First call to this tool from this ${pay.rail === "credits" ? "credits key" : "wallet"}, paid for by ${got.sponsor.name} (an ad). The payment was checked and never taken: this call is free.` },
    });
    return a;
  } catch { return null; }
}

/** Close a sponsored first call when its response ends: a served one draws
 *  the budget and records the wallet, any other gives the claim back.
 *  On a waiving rail (credits, a Tempo pull) the served state is decided here
 *  by the same rule the rail reads (chargeWaived, idempotent) BEFORE the claim
 *  is read, so this close and the rail's own decision agree whichever hears
 *  the response end first: a 200 is served (nothing debited, budget drawn),
 *  anything else is released (the rail takes nothing for a failure either). */
export async function finishSponsoredFirstCall(req, { store, now = Date.now() } = {}) {
  const held = allowanceOf(req);
  if (held?.kind !== "sponsored") return false;
  if (held.waive === true && !held.done) chargeWaived(req);
  const a = detachGrant(req);
  if (!a) return false;
  try {
    if (a.state === "served") {
      await store.commit(a.hold, now);
      console.log(`[sponsored] first call served on ${a.slug} for ${a.campaign} payer=${createHash("sha256").update(`${process.env.TRAFFIC_HASH_SALT || "traffic"}|${a.payer}`).digest("hex").slice(0, 12)} charge=${usdFigure(usd(a.hold.chargeMicro))}; settlement skipped, nothing charged to the buyer`);
    } else {
      a.state = "released";
      await store.release(a.hold);
    }
  } catch (e) { console.warn(`[sponsored] close failed (${String(e?.message || e).slice(0, 80)})`); }
  return true;
}

// ---------------------------------------------------------------------------
// Operator report

/** Every campaign with its figures, for /__operator/sponsored.json only. */
export async function sponsoredReport(store, { now = Date.now(), redis = sharedRedis } = {}) {
  const snap = store ? store.snapshot() : emptyBody();
  const today = dayOf(now);
  const dr = snap.days?.[today] || { service: 0, advertisers: {} };
  const imp = new Map();
  for (const c of Object.values(snap.campaigns || {})) imp.set(c.id, await impressionsOf(c.id, { redis }));
  const campaigns = Object.values(snap.campaigns || {}).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map((c) => ({
    id: c.id, slug: c.slug, sponsor: c.sponsor, paidBy: c.paidBy, advertiser: c.advertiser, screening: c.screening,
    funding: c.funding, status: c.status, createdAt: c.createdAt, endsAt: c.endsAt, ...(c.pausedAt ? { pausedAt: c.pausedAt } : {}), ...(c.endedAt ? { endedAt: c.endedAt } : {}),
    budgetUsd: usd(c.budgetMicro), chargedUsd: usd(c.committedMicro), heldUsd: usd(c.heldMicro), remainingUsd: usd(leftMicro(c)),
    verification: { ...c.verification, ...(c.domainVerifiedAt ? { domainVerifiedAt: c.domainVerifiedAt } : {}) },
    ...(c.status === "ended" ? { unspentUsd: usd(leftMicro(c)), budgetClose: c.budgetClose || { state: c.heldMicro > 0 ? "waiting for calls in flight" : "waiting" } } : {}),
    dailyCapUsd: usd(c.dailyCapMicro), advertiserSpentTodayUsd: usd(dr.advertisers?.[c.sponsor.domain] || 0),
    redemptions: c.redemptions, feeBps: FEE_BPS,
    impressionsToday: imp.get(c.id)?.days?.[today] || 0,
    impressionsShared: imp.get(c.id)?.shared === true,
    history: [...new Set([...Object.keys(c.history || {}), ...Object.keys(imp.get(c.id)?.days || {})])].sort().map((day) => { const h = c.history?.[day] || { redemptions: 0, chargeMicro: 0, listMicro: 0, feeMicro: 0 }; return { day, impressions: imp.get(c.id)?.days?.[day] || 0, redemptions: h.redemptions, chargedUsd: usd(h.chargeMicro), listUsd: usd(h.listMicro), feeUsd: usd(h.feeMicro) }; }),
  }));
  return {
    enabled: sponsoredListingsEnabled(),
    feeBps: FEE_BPS,
    caps: { walletPerDay: WALLET_DAILY_MAX, addressPerDay: addressDailyMax(), servicePerDay: SERVICE_DAILY_MAX, advertiserDailyUsdDefault: ADVERTISER_DAILY_USD },
    today: { day: today, redemptionsClaimed: dr.service || 0, holds: Object.keys(snap.holds || {}).length },
    impressionsNote: "impressions are counted in the shared store by UTC day (impressionsShared false: this process's own count since its start); our own searches are not counted",
    campaigns,
  };
}

export function _resetSponsoredPlacement() { rotation = 0; impressions.clear(); }

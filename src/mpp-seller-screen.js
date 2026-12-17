// The MPP index's serve-time screen of one seller's text (screenMppSellerText):
// pure and synchronous, with no store or network, so the listing screen's
// worker pool (src/listing-screen-worker.js) runs it off the serving thread
// and src/mpp-index.js serves only its kept verdict (mppSellerForServe there).
//
// THE WORK BUDGET. The screen reads every text the seller wrote, several
// times over (the windowed listing reading as written and as served, the
// descriptive sentences, the envelope as served), and its cost per character
// depends on the text's shape. A listing of more than MPP_SCREEN_ENDPOINTS_MAX
// endpoints, or whose texts together, counted MPP_SCREEN_READINGS times over
// (mppSellerScreenWork), pass MPP_SCREEN_WORK_MAX, is not read: it is served flagged "oversized", none of
// its seller text served, and its envelope says so in textCut. The bound is
// far above an honest listing of hundreds of short endpoints, and bounds what
// one listing costs the pool.
import { wordsDirect, listingFieldsFindingWindowed, neutralPath, screenSellerNameForServe, screenSellerTemplateForServe, sellerProvided, sellerProvidedScreened, servableFieldName, verifiedOriginOf, sellerHostLabel, cleanListingText, untrustedMarker, LISTING_NAME_MAX, LISTING_URL_MAX, LISTING_DESCRIPTION_MAX, DESCRIPTION_DROPPED_FIELD, DESCRIPTION_ALL_DROPPED_NOTE, SERVED_TEXT_CUT_NOTE } from "./listing-text.js";
import { descriptiveSentences } from "./listing-screen.js";
import { nameWords, NAME_MAX_WORDS } from "./request-contract.js";
import { evmAddressOk, solanaAddressOk } from "./payee-address.js";

/** A seller's display name for serving: the host we crawled, never the name
 *  the seller wrote (that rides in the envelope, sellerProvidedNameOn). */
export function servedSellerName(name, origin) {
  return sellerHostLabel(origin) || screenSellerNameForServe(name, String(origin || "").replace(/^https?:\/\//, "")).name || null;
}

/** How many times over the screen reads a listing's characters. */
export const MPP_SCREEN_READINGS = 7;
/** The most screen work (characters x readings) one listing is read for. */
export const MPP_SCREEN_WORK_MAX = 96_000 * MPP_SCREEN_READINGS;
// A served text is cut at LISTING_DESCRIPTION_MAX code points: at most twice
// that in code units.
const TEXT_UNITS_MAX = 2 * LISTING_DESCRIPTION_MAX;
/** The most endpoints one listing is read for: past it, the listing is
 *  served as oversized too, whatever their length. */
export const MPP_SCREEN_ENDPOINTS_MAX = 256;
// The fields the screen reads (screenMppSellerText), and so the ones sent to
// the pool: nothing else of a cache entry is read or copied.
const SCREENED_FIELDS = ["name", "description", "origin", "url", "icon", "realm", "docs", "provider", "probedUrl", "tags", "categories", "endpoints", "offers", "listingCut"];
/** The fields of a seller the screen reads, as one plain record. */
export function mppSellerScreenInput(s) {
  const out = {};
  if (!s || typeof s !== "object") return out;
  for (const k of SCREENED_FIELDS) if (Object.hasOwn(s, k)) out[k] = s[k];
  return out;
}
const strLen = (v) => (typeof v === "string" ? v.length : 0);
// A long text (a description) is read as far as it is served: cut at
// LISTING_DESCRIPTION_MAX code points, at most twice that in code units.
const servedTextLen = (v) => Math.min(strLen(v), TEXT_UNITS_MAX);
const OFFER_FIELDS = ["method", "intent", "currency", "recipient", "amount"];
/** The screen work one seller's listing costs: the characters of exactly the
 *  fields the screen reads, read through the same walkers (a record through
 *  eachRecordField, a docs or provider record through eachLabelField), each
 *  long text as far as it is served, times MPP_SCREEN_READINGS. A listing of
 *  more than MPP_SCREEN_ENDPOINTS_MAX endpoints is past the budget at once. */
export function mppSellerScreenWork(s) {
  if (!s || typeof s !== "object") return 0;
  const endpoints = Array.isArray(s.endpoints) ? s.endpoints : [];
  if (endpoints.length > MPP_SCREEN_ENDPOINTS_MAX || s.listingCut === true) return MPP_SCREEN_WORK_MAX + 1;
  let n = strLen(s.name) + servedTextLen(s.description) + strLen(s.realm) + strLen(s.url) + strLen(s.icon) + strLen(s.probedUrl);
  for (const list of [s.tags, s.categories]) if (Array.isArray(list)) for (const x of list) n += strLen(x);
  for (const [k, fields] of [["docs", MPP_DOCS_FIELDS], ["provider", MPP_PROVIDER_FIELDS]]) {
    const rec = s[k];
    if (rec && typeof rec === "object" && !Array.isArray(rec)) eachLabelField(rec, fields, (f, v) => { n += v.length; });
    else n += strLen(rec);
  }
  for (const e of endpoints) {
    if (n * MPP_SCREEN_READINGS > MPP_SCREEN_WORK_MAX) break;
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    n += strLen(e.method) + strLen(e.path) + servedTextLen(e.description) + recordWork(e.payment) + recordWork(e.inputExample);
  }
  if (Array.isArray(s.offers)) for (const o of s.offers) if (o && typeof o === "object") for (const f of OFFER_FIELDS) n += strLen(o[f]);
  return n * MPP_SCREEN_READINGS;
}

// A seller-written address in the envelope: cleaned, whole, or null when it
// reads as an instruction.
const ownAddress = (u) => (typeof u === "string" && u.length <= LISTING_URL_MAX && /^https?:\/\//i.test(u) ? screenSellerTemplateForServe(u) : null);
/** The most string fields of one docs or provider record the envelope carries. */
export const MPP_LABEL_FIELDS_MAX = 16;
// The fields a docs or provider record is carried with: any other field name
// a seller writes is left out, unread.
export const MPP_DOCS_FIELDS = Object.freeze(["title", "label", "name", "url", "homepage", "llmsTxt", "apiReference", "openapi"]);
export const MPP_PROVIDER_FIELDS = Object.freeze(["name", "label", "title", "url", "homepage"]);
// The fields an endpoint is served with; any other field a registry row
// carries is left out, and a field of another shape is null.
const ENDPOINT_FIELDS = ["method", "path", "description", "payment", "inputExample"];
const HTTP_METHOD = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|QUERY)$/i;
/** An endpoint's method: an HTTP method token, else null. */
export const mppMethodForServe = (m) => (typeof m === "string" && HTTP_METHOD.test(m.trim()) ? m.trim().toUpperCase() : null);
/** An endpoint's path as the envelope carries it: one that starts with "/",
 *  holds only the characters a URL path and query are written in (no space, no
 *  line break), at most LISTING_URL_MAX characters and reading as no
 *  instruction, else null. A registry's endpoint path is the seller's writing:
 *  the visible endpoint carries none (null). */
const PATH_CHARS = /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/{}?]*$/;
// The visible path of an MPP endpoint: a neutral path (neutralPath) with no
// percent escape and no host in it, so a path that spells a sentence or names
// another party rides only in the envelope.
const PATH_HOST = /[A-Za-z0-9-]\.(?:com|net|org|io|ai|xyz|app|dev|co|shop|biz|info|me|tools|example|test)(?![A-Za-z0-9])/i;
// Each segment is read as words, as a request field name is (nameWords: split
// at separators, digits and case changes) and held to the identifier rule: a
// segment of more than NAME_MAX_WORDS words, or whose words direct by the
// rule's word lists (wordsDirect), makes the path envelope-only; neutralPath
// reads the whole path by the same lists.
const segmentReadsAsWords = (seg) => { const w = nameWords(seg); return w.length > NAME_MAX_WORDS || wordsDirect(w); };
export const mppVisiblePath = (p) => {
  const n = neutralPath(p);
  if (!n || n.includes("%") || PATH_HOST.test(n)) return null;
  return n.split("?")[0].split("/").some(segmentReadsAsWords) ? null : n;
};
export const mppPathForServe = (p) => (typeof p === "string" && p.length <= LISTING_URL_MAX && PATH_CHARS.test(p) ? screenSellerTemplateForServe(p) : null);
// Seller-written records (an endpoint's payment terms, the key shapes of its
// request example): at most MPP_RECORD_KEYS fields of MPP_RECORD_SCAN read, two
// levels deep, each name an identifier that reads as no instruction, in the
// envelope only: a number or boolean as written, a string cleaned and capped
// (null when the listing screen withholds it).
const MPP_RECORD_KEYS = 16, MPP_RECORD_SCAN = 64, MPP_RECORD_DEPTH = 2;
// The fields of a record the screen reads, in its order: at most
// MPP_RECORD_SCAN names scanned, MPP_RECORD_KEYS kept (a name that is not a
// servable field name is skipped). `fn(k, v)` for each one kept; the work
// count reads a record through this one walker too (mppSellerScreenWork).
function eachRecordField(rec, fn) {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return;
  let seen = 0, kept = 0;
  for (const k in rec) {
    if (++seen > MPP_RECORD_SCAN || kept >= MPP_RECORD_KEYS) break;
    if (!Object.hasOwn(rec, k) || !servableFieldName(k)) continue;
    fn(k, rec[k]);
    kept++;
  }
}
// The strings of a list a record carries that are read: its first MPP_RECORD_KEYS strings.
function recordListStrings(v) {
  const out = [];
  for (let i = 0; i < v.length && out.length < MPP_RECORD_KEYS; i++) if (typeof v[i] === "string") out.push(v[i]);
  return out;
}
function mppRecordForServe(rec, label, depth = 0) {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return null;
  const out = {};
  eachRecordField(rec, (k, v) => {
    let shown = null;
    if (typeof v === "number") shown = Number.isFinite(v) ? v : null;
    else if (typeof v === "boolean") shown = v;
    else if (typeof v === "string") shown = label(v);
    else if (Array.isArray(v)) shown = recordListStrings(v).map(label).filter((x) => x != null);
    else if (v && typeof v === "object" && depth + 1 < MPP_RECORD_DEPTH) shown = mppRecordForServe(v, label, depth + 1);
    out[k] = shown;
  });
  return out;
}
// The characters of a record the screen reads (each name and label string
// whole, as screenSellerNameForServe reads it), through the same walker.
function recordWork(rec, depth = 0) {
  let n = 0;
  eachRecordField(rec, (k, v) => {
    n += k.length;
    if (typeof v === "string") n += v.length;
    else if (Array.isArray(v)) for (const x of recordListStrings(v)) n += x.length;
    else if (v && typeof v === "object" && !Array.isArray(v) && depth + 1 < MPP_RECORD_DEPTH) n += recordWork(v, depth + 1);
  });
  return n;
}
// `label` null: the record (its field names are the seller's too) is served
// as null, and carried in the envelope.
const endpointForServe = (e, description, label, path) => {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  const out = {};
  for (const k of ENDPOINT_FIELDS) if (k in e) out[k] = null;
  if ("method" in e) out.method = mppMethodForServe(e.method);
  if ("path" in e) out.path = path(e.path);
  if ("description" in e) out.description = description(e.description);
  if ("payment" in e) out.payment = label ? mppRecordForServe(e.payment, label) : null;
  if ("inputExample" in e) out.inputExample = label ? mppRecordForServe(e.inputExample, label) : null;
  return out;
};
// An endpoint in the envelope with its description cut to its descriptive
// sentences, the count of the rest and, when none is left, the fixed note.
// `flag` is called when the joined sentences read as an instruction.
const describedEndpoint = (out, names = null, flag = null) => {
  if (!out || typeof out.description !== "string") return out;
  const d = descriptiveSentences(out.description, { names });
  if (d.finding && flag) flag(d.finding);
  if (!d.dropped) return out;
  return { ...out, description: d.text || null, [DESCRIPTION_DROPPED_FIELD]: d.dropped, ...(d.text ? {} : { descriptionNote: DESCRIPTION_ALL_DROPPED_NOTE }) };
};
/** A docs or provider record in the envelope: its allowlisted fields only,
 *  each an address carried whole or a label like the seller's name, at most
 *  MPP_LABEL_FIELDS_MAX of them. */
// The label fields of a docs or provider record that are read, in order.
function eachLabelField(rec, fields, fn) {
  let strings = 0;
  for (const f of fields) {
    if (!Object.hasOwn(rec, f)) continue;
    const v = rec[f];
    if (typeof v !== "string" || ++strings > MPP_LABEL_FIELDS_MAX) continue;
    fn(f, v);
  }
}
function labelRecordForEnvelope(rec, fields, own) {
  const provided = {};
  eachLabelField(rec, fields, (f, v) => { provided[f] = /^[a-z][a-z0-9+.-]*:/i.test(v) ? ownAddress(v) : own(v); });
  return provided;
}
// A text cut where the served copy is cut, never inside a surrogate pair.
const servedLength = (x) => {
  if (x.length <= LISTING_DESCRIPTION_MAX) return x;
  const c = x.charCodeAt(LISTING_DESCRIPTION_MAX - 1);
  return x.slice(0, c >= 0xd800 && c <= 0xdbff ? LISTING_DESCRIPTION_MAX - 1 : LISTING_DESCRIPTION_MAX);
};
/** The served fields of one seller (see screenMppSellerForServe in
 *  src/mpp-index.js): the screen, or the oversized answer past the budget. */
export function screenMppSellerText(s) {
  const endpoints = Array.isArray(s.endpoints) ? s.endpoints : [];
  const tags = Array.isArray(s.tags) ? s.tags : [];
  const categories = Array.isArray(s.categories) ? s.categories : [];
  if (endpoints.length > MPP_SCREEN_ENDPOINTS_MAX || s.listingCut === true || mppSellerScreenWork(s) > MPP_SCREEN_WORK_MAX) return mppSellerOversized(s, endpoints);
  return screenMppSellerTextRead(s, endpoints, tags, categories);
}
/** The seller as served with none of its text read: the values we measured
 *  (its host as the name, the origin, an endpoint's method, the offers'
 *  tokens and amounts) and nothing the seller wrote. */
export function mppSellerMeasured(s, endpoints = Array.isArray(s?.endpoints) ? s.endpoints : []) {
  const origin = verifiedOriginOf(s.origin);
  const out = { name: servedSellerName(s.name, s.origin) };
  if (s.url) out.url = origin || null;
  if (s.icon) out.icon = null;
  if ("probedUrl" in s) out.probedUrl = origin;
  if (s.realm) out.realm = null;
  if (s.docs) out.docs = null;
  if (s.provider) out.provider = null;
  if (Array.isArray(s.offers)) out.offers = s.offers.map(offerForServe);
  out.description = null;
  out.tags = [];
  out.categories = [];
  out.endpoints = endpoints.map((e) => endpointForServe(e, () => null, null, () => null));
  return out;
}
// Past the work budget: flagged oversized, no seller text read or served.
function mppSellerOversized(s, endpoints) {
  return { ...mppSellerMeasured(s, endpoints), ...untrustedMarker("oversized", "the seller's text is past what one listing is read for, so none of it is served"), sellerProvided: sellerProvidedScreened({ textCut: SERVED_TEXT_CUT_NOTE }).env };
}
function screenMppSellerTextRead(s, endpoints, tags, categories) {
  const text = (xs) => xs.filter((x) => typeof x === "string");
  // Each long text read as far as it is served (LISTING_DESCRIPTION_MAX, the
  // envelope's cut), so two texts served side by side are read side by side.
  // As served, each is the served copy itself (cleaned, then cut at
  // LISTING_DESCRIPTION_MAX code points); as written, the raw text cut there.
  const short = text([s.name, ...categories, ...tags]), longRaw = text([s.description, ...endpoints.map((e) => e?.description)]);
  const long = longRaw.map(servedLength);
  let finding = listingFieldsFindingWindowed([...short, ...long], [...short.map((x) => cleanListingText(x, LISTING_NAME_MAX)), ...longRaw.map((x) => cleanListingText(x, LISTING_DESCRIPTION_MAX))]);
  const host = String(s.origin || "").replace(/^https?:\/\//, "") || null;
  const origin = verifiedOriginOf(s.origin);
  // Visible: values we measured. The name is the host we probed, the url and
  // the probed address that origin.
  const out = { name: servedSellerName(s.name, s.origin) };
  if (s.url) out.url = origin || null;
  if (s.icon) out.icon = null;
  // The address our probe requested is served as the origin we probed: its
  // path came from the seller's listing, so it rides in the envelope whole.
  if ("probedUrl" in s) out.probedUrl = origin;
  if (s.realm) out.realm = null;
  if (s.docs) out.docs = null;
  if (s.provider) out.provider = null;
  // The offers our probe read from the challenge: tokens and amounts only.
  if (Array.isArray(s.offers)) out.offers = s.offers.map(offerForServe);
  const offerEnv = Array.isArray(s.offers) ? s.offers.map((o, i) => offerTokensForEnvelope(o, out.offers[i])) : [];
  // The seller's own words, in the envelope only.
  const own = (v) => (typeof v === "string" ? screenSellerNameForServe(v, host).shown : null);
  const provided = { sellerName: own(s.name) };
  if (offerEnv.some(Boolean)) provided.offers = offerEnv.filter(Boolean);
  if (typeof s.probedUrl === "string" && ownAddress(s.probedUrl) !== out.probedUrl) provided.probedUrl = ownAddress(s.probedUrl);
  if (s.url && s.url !== out.url) provided.url = ownAddress(s.url);
  if (s.icon) provided.icon = ownAddress(s.icon);
  if (s.realm) provided.realm = own(s.realm);
  for (const [k, fields] of [["docs", MPP_DOCS_FIELDS], ["provider", MPP_PROVIDER_FIELDS]]) {
    if (s[k] && typeof s[k] === "object" && !Array.isArray(s[k])) provided[k] = labelRecordForEnvelope(s[k], fields, own);
    else if (typeof s[k] === "string") provided[k] = own(s[k]);
  }
  // The description, tags, categories and endpoint descriptions are carried
  // as strings or not at all: a value of another shape is never read by the
  // screen above, so it is never served either. Cut at LISTING_DESCRIPTION_MAX.
  const descOf = (d) => (typeof d === "string" ? cleanListingText(d, LISTING_DESCRIPTION_MAX) : null);
  out.description = null;
  out.tags = [];
  out.categories = [];
  // An endpoint's path is the address a caller needs: shown by the rule an
  // x402 row's tool label is (neutralPath), and on a flagged listing only in
  // the envelope; its description only in the envelope.
  if (!finding) {
    // The seller's description and each endpoint's are served as their
    // descriptive sentences only (descriptiveSentences, src/listing-screen.js),
    // as an x402 row's is, with a count of the rest and a note when none is
    // left; search and routing read the snapshot's whole text.
    // The seller's own names are read as the listing itself (a brand self-reference).
    // Joined sentences that read as an instruction, or an envelope whose text
    // reads as one as served (sellerProvidedScreened), flag the listing, and
    // it is served as a flagged one below.
    const selfNames = [s.name, s.realm].filter((v) => typeof v === "string");
    const described = descriptiveSentences(descOf(s.description), { names: selfNames });
    let joinedFinding = described.finding || null;
    const flag = (f) => { joinedFinding ||= f; };
    const unflagged = {
      ...provided,
      description: described.text || null, [DESCRIPTION_DROPPED_FIELD]: described.dropped || null,
      tags: text(tags).map((x) => cleanListingText(x, LISTING_NAME_MAX)), categories: text(categories).map((x) => cleanListingText(x, LISTING_NAME_MAX)),
      endpoints: endpoints.map((e) => describedEndpoint(endpointForServe(e, descOf, own, ownPath), selfNames, flag)).filter(Boolean),
    };
    const screened = joinedFinding ? null : sellerProvidedScreened(unflagged);
    if (screened && !screened.finding) {
      out.endpoints = endpoints.map((e) => endpointForServe(e, () => null, null, mppVisiblePath));
      return screened.env ? { ...out, sellerProvided: screened.env } : out;
    }
    finding = joinedFinding || screened.finding;
  }
  out.endpoints = endpoints.map((e) => endpointForServe(e, () => null, null, () => null));
  provided.endpoints = endpoints.map((e) => endpointForServe(e, () => null, own, ownPath)).filter(Boolean);
  const env = sellerProvided(provided);
  return { ...out, ...untrustedMarker(finding), ...(env ? { sellerProvided: env } : {}) };
}
// One payment offer as served: its method and intent from the MPP
// enumerations, its recipient as an address, its currency as an address or a
// known currency code, its chain id and amount as numbers; any other value is
// null, and the value as the seller wrote it rides in the envelope (offers).
export const MPP_OFFER_METHODS = Object.freeze(["tempo", "stripe", "lightning", "evm", "solana", "card"]);
export const MPP_OFFER_INTENTS = Object.freeze(["charge", "session", "subscription"]);
export const MPP_OFFER_CURRENCY_CODES = Object.freeze(["usd", "eur", "gbp", "jpy", "cad", "aud", "btc", "sat", "sats", "msat", "usdc", "usdc.e", "usdt", "pathusd", "usdg", "eurc", "pyusd"]);
// A currency written as an address: an EVM token (0x and 40 hex) or a Solana
// mint (base58 of exactly 32 bytes), decoded, never a charset match alone.
const offerAddress = (v) => evmAddressOk(v) || solanaAddressOk(v);
const fromList = (list) => (v) => (typeof v === "string" && list.includes(v.toLowerCase()) ? v.toLowerCase() : null);
const offerMethod = fromList(MPP_OFFER_METHODS), offerIntent = fromList(MPP_OFFER_INTENTS);
const offerCurrency = (v) => (typeof v === "string" && offerAddress(v) ? v : fromList(MPP_OFFER_CURRENCY_CODES)(v));
export const offerForServe = (o) => (o && typeof o === "object" ? {
  method: offerMethod(o.method), intent: offerIntent(o.intent),
  recipient: typeof o.recipient === "string" && /^0x[0-9a-f]{40}$/.test(o.recipient) ? o.recipient : null,
  currency: offerCurrency(o.currency),
  chainId: Number.isFinite(o.chainId) ? o.chainId : null,
  amount: typeof o.amount === "string" && /^\d{1,40}(?:\.\d{1,40})?$/.test(o.amount) ? o.amount : null,
} : null);
// The offer tokens the visible offer did not carry, as the seller wrote them,
// for the envelope; null when every one was served.
export const offerTokensForEnvelope = (o, shown) => {
  if (!o || typeof o !== "object" || !shown) return null;
  const out = {};
  for (const k of ["method", "intent", "currency"]) if (o[k] != null && shown[k] === null && typeof o[k] === "string") out[k] = o[k];
  return Object.keys(out).length ? out : null;
};
const ownPath = mppPathForServe;

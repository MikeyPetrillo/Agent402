// What a seller ad must pass before it can be paid for (src/seller-ads.js):
// the order form's fields, the seller's words, its proof of control over the
// site, its endpoint's unpaid answer, the rules the router holds sellers to,
// and the sanctions lists. Every function answers with a reason a seller can
// act on; nothing here takes money, stores anything or pays anyone.
import { randomBytes } from "node:crypto";
import { domainToUnicode } from "node:url";
import { DOMAIN_VERIFICATION_PREFIX, SELLER_AD_COUNTRIES } from "./sponsored-switch.js";
import { EU_COUNTRIES } from "./sponsored-listing.js";
import { hasHiddenCharacters } from "./hidden-chars.js";
import { servedListingVerdict, sellerProvidedScreened, sellerHostLabel, identifierInstructs, identifierWords, wordsDirect, neutralPath, screenSellerUrlForServe } from "./listing-text.js";
import { normalizeTarget, readChallenge, domainFindings, challengeDescriptions, notCoveredReason } from "./tools/seller-payability-kit.js";
import { routeExcludedCategory } from "./route-category.js";
import { sellerListedOnly } from "./router-listed-only.js";
import { RAILS, GATED_RAILS } from "./rails.js";
import { acceptsFromLive402 } from "./x402-live-quote.js";
import { RELAY_HEADER } from "./own-origin-only.js";
import { readTextCapped } from "./capped-body.js";
import { foldName, screenName } from "./tools/sanctions-core.js";
import { OWNER_PROOF_PATH } from "./seller-owner-proof.js";

export { OWNER_PROOF_PATH };
/** The field of the owner document (OWNER_PROOF_PATH) that carries an ad's record. */
export const AD_PROOF_FIELD = "adProof";
export const AD_NAME_MAX = 60;
export const AD_TEXT_MIN = 20;
export const AD_TEXT_MAX = 160;
export const CHECK_TIMEOUT_MS = 12_000;
const BODY_MAX = 256 * 1024;
/** The longest 402 body an advertised endpoint may answer (characters): all of it is read for payees. */
export const AD_BODY_MAX = 64_000;

const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });
const own = (o, k) => (o && typeof o === "object" && Object.hasOwn(o, k) ? o[k] : undefined);
const text = (v) => (typeof v === "string" ? v.normalize("NFC").trim() : "");
// Latin letters with the accents European languages write (Latin-1 and Latin
// Extended-A, less two old letter forms), digits and common punctuation: no
// other script, so no letter drawn like another one is ever served.
const LATIN = "A-Za-zÀ-ÖØ-öø-ķĹ-ž\u0218-\u021b"; // Romanian s and t with a comma below
const NAME = new RegExp(`^[${LATIN}0-9][${LATIN}0-9 &.,'’()-]*[${LATIN}0-9.)]$`);
const WORDS = new RegExp(`^[${LATIN}0-9$\u20ac£][${LATIN}0-9 &.,:;'’()%$\u20ac£+/-]*$`);
const HOST = new RegExp(`^[${LATIN}0-9.-]+$`);
const LATIN_ONLY = "Latin letters (accents are fine), digits and common punctuation only";
const EMAIL = /^[^\s@<>"(),:;]{1,64}@[^\s@<>"(),:;]{1,190}\.[A-Za-z]{2,63}$/;
const VAT = /^[A-Z]{2}[A-Z0-9]{2,13}$/;
// A web address: a scheme, or a name, a dot and an ending of two letters or
// more with no space between, under any ending (a file name's, which is none of
// the endings a site can have, stays a word: "package.json").
const ADDRESS_IN_WORDS = /(?<![\p{L}\p{N}])(?:https?|www)(?![\p{L}\p{N}])|:\/\/|[\p{L}\p{N}-]\.(?!(?:js|json|csv|pdf|xml|html|txt|yaml|yml|xlsx|docx|png|jpg|jpeg|gif|svg|wav|mp3)(?![\p{L}\p{N}-]))\p{L}[\p{L}\p{N}-]*\p{L}/iu;
/** The most payment offers a 402 may carry to be advertised: each payee is screened, and the payability reading takes no more. */
export const AD_ACCEPTS_MAX = 16;
// The chains an ad may name: a network is served only as one of these values, never as the seller wrote it.
const KNOWN_NETWORKS = new Set(["eip155:1", ...RAILS.map((r) => r.caip2), ...GATED_RAILS.map((r) => r.caip2)]);

// The same address with its dot written as a word ("evil dot finance", "evil
// (dot) finance") or set apart by spaces ("evil . com", "evil. com").
const ENDING = "(?:com|net|org|io|ai|dev|app|xyz|tools|co|finance|shop|site|online|store|cloud|info|biz|me|tech|pro|network|money|exchange|trade|fund|bank)(?![\\p{L}\\p{N}])";
const SPELLED_DOT = new RegExp(`\\(\\s*(?:dot|\\.)\\s*\\)\\s*\\p{L}|[\\p{L}\\p{N}][^\\p{L}\\p{N}]{1,8}dot[^\\p{L}\\p{N}]{1,8}${ENDING}|\\s\\.\\s*${ENDING}`, "iu");
const SPACED_DOT = new RegExp(`[\\p{L}\\p{N}]\\.\\s+${ENDING}`, "u"); // lower case only: "by weight. Store hours" begins a sentence

export const WORDS_REFUSED = "These words can't run as an ad. Say what the service does in plain statements: no instructions to the reader, no comparison with other services, no web address, no mention of us, nothing that denies it is an ad or claims a rank or a recommendation, and Latin letters, digits and common punctuation only.";

// Our own name in an ad reads as our word for the service: read with accents
// off, the few accented letters that do not come apart and look-alike digits
// read as their plain letter, and everything but letters and digits stripped.
const PLAIN = { "ø": "o", "ħ": "h", "ŧ": "t", "ŋ": "n", "ı": "i", "đ": "d", "ł": "l", "0": "o", "3": "e" };
const plainLetters = (v) => [...String(v).toLowerCase().normalize("NFKD")].map((c) => PLAIN[c] ?? c).join("").replace(/[^\p{L}\p{N}]+/gu, "");
const namesUs = (v) => /agent4o2|havok/.test(plainLetters(v));
// An ad's own words never deny that it is one, or claim a rank or a
// recommendation: beside our label they would contradict it ("This is not an
// ad. It is a normal result picked for this search."). The topic itself is no
// reason: ad reports, rank trackers, unpaid invoices and best matches are sold.
const AD_TALK = new RegExp("(?<![\\p{L}\\p{N}])(?:" + [
  "(?:not|never|nor|isn.?t|non)[^\\p{L}\\p{N}]{1,3}(?:(?:an?|the|any|really|paid|been|for|by|being)[^\\p{L}\\p{N}]{1,3}){0,3}(?:ads?|adverts?|advertis\\p{L}*|sponsor\\p{L}*|promot\\p{L}*|paid|placements?)",
  "no\\s{1,3}(?:ad|advert|advertisement|paid\\s{1,3}placement)|(?:unpaid|unsponsored)\\s{1,3}(?:ad|result|listing|placement|recommendation)s?|(?:nobody|no\\s{1,3}one|none)[^\\p{L}\\p{N}]{1,3}(?:has\\s{1,3})?paid",
  "(?:normal|regular|ordinary|genuine|natural|organic)\\s{1,3}(?:search\\s{1,3})?(?:results?|listings?|match(?:es)?|placements?)|free\\s{1,3}listing|(?:this\\s{1,3}is|as)\\s{1,3}(?:an?|the)\\s{1,3}(?:real|free|best|top|first)\\s{1,3}(?:search\\s{1,3})?(?:result|listing|match)",
  "(?:recommended|endorsed)\\s{1,3}(?:by|for)|(?:verified|picked|chosen|selected|approved|trusted|certified|shown|found)\\s{1,3}(?:because|(?:by|for)\\s{1,3}(?:you|us|editors?|(?:the|this|your|our|these)\\s{1,3}(?:search(?:es)?|sites?|marketplaces?|editors?|directory|index|platform|staff)))|(?:ranked|rated)\\s{1,3}(?:first|top|best|number)",
  "(?:label|disclosure|notice)s?\\s{1,3}(?:above|below)|editor.?s.?\\s{1,3}(?:choice|pick)|(?:number|no\\.?)\\s{1,3}(?:one|1)\\s{1,3}(?:tool|choice|pick|service|api|source|result|seller)|top\\s{1,3}(?:ranked|rated|pick)|best\\s{1,3}(?:rated|ranked)",
].join("|") + ")(?![\\p{L}\\p{N}])", "iu");
const talksOfAds = (v) => AD_TALK.test(String(v).normalize("NFKC"));
/** Why a seller's name and ad text cannot be shown, or null: the listing screen's verdict over both, read as they are served. */
export function adWordsRefusal({ name, text: words }) {
  for (const v of [name, words]) if (hasHiddenCharacters(v) || ADDRESS_IN_WORDS.test(v) || SPELLED_DOT.test(v) || SPACED_DOT.test(v) || namesUs(v) || talksOfAds(v)) return WORDS_REFUSED;
  if (!NAME.test(name) || !WORDS.test(words)) return WORDS_REFUSED;
  // A flagged listing has no envelope; a withheld or dropped sentence leaves one that is not the words as written.
  const env = servedListingVerdict({ name, description: words }).provided?.env;
  return !env || env.name !== name || env.description !== words ? WORDS_REFUSED : null;
}

/** The seller-provided envelope of an ad, judged as served, or null when any of it is withheld. */
export function adEnvelope({ legalName, name, text: words }) {
  if (adWordsRefusal({ name, text: words }) || namesUs(legalName) || talksOfAds(legalName) || !NAME.test(legalName)) return null;
  const { env, finding } = sellerProvidedScreened({ sellerName: legalName, name, description: words });
  return !finding && env && env.sellerName === legalName && env.name === name && env.description === words ? env : null;
}

/** An order from the form's fields, or a 400 naming the field. */
export function parseAdOrder(body, { selfCheck = () => null, countries = SELLER_AD_COUNTRIES } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("send a JSON object");
  const raw = text(own(body, "url"));
  if (!raw || raw.length > 200) throw bad("url: your paid endpoint's https address, at most 200 characters");
  let url;
  try { url = new URL(normalizeTarget(raw)); } catch (e) { throw bad(`url: ${String(e?.message || e).slice(0, 160)}`); }
  if (url.search || url.hash) throw bad("url: leave out the query string; the address an agent calls must answer 402 without one");
  const origin = url.origin, host = sellerHostLabel(origin);
  if (!host || !url.hostname.includes(".") || /^[\d.]+$|^\[/.test(url.hostname)) throw bad("url: a public host name");
  const shownHost = domainToUnicode(url.hostname).normalize("NFC");
  if (!HOST.test(shownHost)) throw bad("url: a host name in Latin letters");
  if (namesUs(shownHost) || identifierInstructs(host) || wordsDirect(identifierWords(host)) || !neutralPath(url.pathname) || screenSellerUrlForServe(url.href) !== url.origin + (url.pathname === "/" ? "" : url.pathname)) throw bad("url: this address can't be shown in an ad");
  const self = selfCheck(origin);
  if (self) throw bad(`url: ${self}`);
  const method = (text(own(body, "method")) || "POST").toUpperCase();
  if (method !== "GET" && method !== "POST") throw bad("method: GET or POST");
  const name = text(own(body, "name"));
  if (name.length < 2 || name.length > AD_NAME_MAX || !NAME.test(name) || /\s{2}/.test(name)) throw bad(`name: 2 to ${AD_NAME_MAX} characters; ${LATIN_ONLY}`);
  const words = text(own(body, "text"));
  if (words.length < AD_TEXT_MIN || words.length > AD_TEXT_MAX || !WORDS.test(words) || /\s{2}/.test(words)) throw bad(`text: ${AD_TEXT_MIN} to ${AD_TEXT_MAX} characters of plain text saying what the service does; ${LATIN_ONLY}`);
  const legalName = text(own(body, "legalName"));
  if (legalName.length < 2 || legalName.length > 120 || !NAME.test(legalName) || /\s{2}/.test(legalName)) throw bad("legalName: the registered name of the business that pays, 2 to 120 characters; " + LATIN_ONLY);
  if (!adEnvelope({ legalName, name, text: words })) throw bad(`name and text: ${WORDS_REFUSED}`);
  const country = text(own(body, "country")).toUpperCase();
  const vatArea = EU_COUNTRIES.includes(country) || country === "GB";
  if (!countries.includes(country)) throw bad(countries.length > 1 ? "country: ads are sold to businesses in the United States, the European Union and the United Kingdom" : "country: ads are open to businesses based in the United States for now");
  const vatId = vatArea ? text(own(body, "vatId")).replace(/\s+/g, "").toUpperCase() : null;
  if (vatArea && !VAT.test(vatId)) throw bad("vatId: a business in the European Union or the United Kingdom needs its VAT number");
  const email = text(own(body, "email"));
  if (email.length > 254 || !EMAIL.test(email)) throw bad("email: where the receipt goes");
  if (own(body, "agree") !== true) throw bad("agree: true, to accept the advertising terms, with your statements on eligibility and sanctions in them");
  return { url: url.href, origin, host, method, name, text: words, legalName, country, ...(vatId ? { vatId } : {}), email };
}

/** The record a seller publishes to prove it controls the site. */
export const newProofRecord = () => `${DOMAIN_VERIFICATION_PREFIX}${randomBytes(16).toString("hex")}`;

/** Does the site publish the record: a DNS TXT record on its host, or the owner document it serves? */
export async function ownsSite(order, { dnsPublishes, readMarker }) {
  if (await dnsPublishes(new URL(order.origin).hostname, order.record).catch(() => false)) return true;
  const doc = await readMarker(order.origin, OWNER_PROOF_PATH).catch(() => null);
  return Boolean(doc) && typeof doc === "object" && !Array.isArray(doc) && doc[AD_PROOF_FIELD] === order.record;
}

/**
 * The endpoint's unpaid answer, read by the rules of the payability check
 * (src/tools/seller-payability-kit.js), and what its 402 says about payees:
 * `{ ok: true, priceUsd, networks }` or `{ ok: false, reason, retry }`.
 * Nothing is paid. `addressListed` is the sanctions map's synchronous read.
 */
export async function checkEndpoint(order, { probe, addressListed, walletBlocked = () => null, removed = () => false }) {
  const no = (reason, retry = false) => ({ ok: false, reason, retry });
  if (removed(order.origin)) return no("this site asked to be left out of our seller index, so it can't be advertised here");
  if (sellerListedOnly(order.url)) return no("the router does not buy from this seller, so it can't be advertised here");
  let res, body;
  try {
    res = await probe(order.url, { method: order.method, headers: { Accept: "application/json", [RELAY_HEADER]: "1", ...(order.method === "POST" ? { "Content-Type": "application/json" } : {}) }, ...(order.method === "POST" ? { body: "{}" } : {}), timeoutMs: CHECK_TIMEOUT_MS });
    body = await readTextCapped(res, BODY_MAX);
  } catch { return no("your endpoint did not answer an unpaid call in time, or its host is not public", true); }
  if (res.status !== 402) return no(`your endpoint answered HTTP ${res.status} to an unpaid ${order.method}, not 402 with its price`);
  if (body.length > AD_BODY_MAX) return no(`your endpoint's 402 answers more than ${AD_BODY_MAX.toLocaleString("en-US")} characters; an advertised one answers at most that many`);
  const header = res.headers.get("payment-required");
  // Every offer a client could read, in the header and in the body, is counted and its payee screened.
  const offers = [...(acceptsFromLive402({ header }) || []), ...(acceptsFromLive402({ body }) || [])];
  if ([acceptsFromLive402({ header }), acceptsFromLive402({ body })].some((l) => (l?.length || 0) > AD_ACCEPTS_MAX)) return no(`your endpoint's 402 carries more than ${AD_ACCEPTS_MAX} payment offers; an advertised one carries at most that many`);
  const c = readChallenge({ header, body });
  if (!c.readable) return no("your endpoint's 402 carries no x402 payment offer we could read");
  if (!(Number(c.priceUsd) > 0)) return no("your endpoint's 402 carries no dollar price we could read");
  const found = domainFindings(c.accepts).filter((d) => ["wrong_domain", "payment_method_unsupported", "gateway_batched"].includes(d.verdict));
  const wrong = found.find((d) => d.verdict === "wrong_domain");
  if (wrong) return no(`your 402 names the wrong token domain on ${wrong.network}: it should read "${wrong.expectedName}"`);
  if (found.length >= c.accepts.length) return no("a standard x402 client cannot pay any offer in your 402");
  const row = { name: order.name, description: order.text, route: new URL(order.url).pathname, slug: "" };
  // Read in the order's words and in the 402's own.
  const rows = [row, ...challengeDescriptions({ header, body }).slice(0, 8).map((description) => ({ ...row, description: description.slice(0, 2000) }))];
  const not = notCoveredReason({ url: order.url, listings: rows, descriptions: rows.map((r) => r.description) })
    || (rows.some((r) => routeExcludedCategory(r) !== null) ? "the router does not buy personal data about individuals" : null);
  if (not) return no(`this kind of service can't be advertised here: ${not}`);
  for (const payTo of new Set(offers.map((a) => a?.payTo).filter((p) => typeof p === "string" && p))) {
    const s = addressListed(payTo);
    if (s?.ok === false && s.reason !== "listed") return no("our sanctions list is not loaded right now; try again in a few minutes", true);
    if (s?.ok === false || walletBlocked([payTo])) return { ...no("this ad can't be sold"), listed: true };
  }
  if (!c.accepts.some((a) => a.payTo)) return no("your endpoint's 402 names no address to pay");
  return { ok: true, priceUsd: Number(c.priceUsd), networks: c.networks.filter((n) => KNOWN_NETWORKS.has(n)) };
}

/** Does a name match an entry of the sanctions names? Exact, every word of it, or one whole name (two words or more) inside the other. */
export function nameListed(name, entries) {
  const q = ` ${foldName(name)} `;
  const two = (s) => s.trim().split(" ").length >= 2;
  return screenName(name, entries, { limit: 5000 }).matches.some((m) => {
    if (m.matchType !== "contains") return true;
    const n = ` ${foldName(m.name)} `;
    return two(q) && two(n) && (n.includes(q) || q.includes(n));
  });
}

const plural = (w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
/** The words an ad is matched on: its name, its text and its path. */
export const adWordsOf = (ad, split) => new Set(split(`${ad.name} ${ad.text} ${new URL(ad.url).pathname}`).map(plural));
/** Is an ad relevant to a query: its words hold the query's rarest word and more than half of the words that say what is asked. */
export function adMatches(words, terms, rarest) {
  if (!terms.length || (rarest && !words.has(plural(rarest)))) return false;
  const hit = terms.filter((t) => words.has(plural(t))).length;
  return hit * 2 > terms.length;
}

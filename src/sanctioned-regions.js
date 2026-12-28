// Requests from comprehensively sanctioned jurisdictions are answered 451
// before any payment work: no payment header is verified, nothing settles and
// no handler runs. A legal block, not a buyer limit: by default it touches
// only the regions US sanctions programs close (Cuba, Iran, North Korea, and
// the occupied Crimea, Sevastopol, Donetsk and Luhansk regions of Ukraine).
// An operator may add countries (SWITCH below); no text a buyer reads calls
// an added country sanctioned.
//
// SYRIA IS NOT A DEFAULT. Its comprehensive US program ended: Executive Order
// 14312 of June 30, 2025 (90 FR 29395) terminated the national emergency and
// revoked the orders under it, effective July 1, 2025; OFAC removed the
// Syrian Sanctions Regulations, 31 CFR part 542, effective August 26, 2025
// (90 FR 41505); the Secretary of State rescinded Syria's state sponsor of
// terrorism determination effective August 24, 2026 (91 FR 55965); and BIS
// removed 15 CFR 746.9 and 742.9 and moved Syria to Country Group B
// effective December 8, 2026 (91 FR 80862). What remains is not a
// comprehensive embargo: list-based sanctions (31 CFR part 569 and other
// authorities, the SDN List; the payer screens read that list by address,
// src/sanctions-screen.js) and the Export Administration Regulations'
// controls, some of them by destination (that rule keeps Syria in Country
// Groups D:3 and D:4 and keeps a license requirement for advanced computing
// items to or within Syria). Read at the sources on 2026-12-23.
//
// WHERE THE LOCATION COMES FROM. Only Cloudflare's own headers, and only on a
// request the CDN resolver proved came through Cloudflare (req.viaCdn: a CDN
// peer that carried CDN_ORIGIN_SECRET, src/cdn-client-ip.js). From any other
// peer the headers are the client's own words and are never read, so a
// client cannot block or unblock itself by sending one.
//   - CF-IPCountry: ISO 3166-1 alpha-2, sent whenever Cloudflare's IP
//     geolocation is on (XX unknown, T1 Tor: neither is blocked).
//   - cf-region-code / cf-region: the first-level subdivision, sent only
//     while the zone's "Add visitor location headers" managed transform is
//     on. Without it the occupied regions of Ukraine cannot be told apart
//     from the rest of Ukraine here, and only the country set applies; the
//     operator view says so (regionHeaders: "absent").
//
//   - A header Cloudflare set holds one value. One that arrives twice (Node
//     joins a repeat with ", "), as an array, or malformed proves no
//     location: a PAID request on it is answered 451 location_unreadable
//     (nothing charged, nothing verified), an unpaid one is served, and
//     neither is a sanctions event. Copies of one value read as that value.
//
// SWITCH. SANCTIONS_GEO_BLOCK (default on; "off" turns it off) and
// SANCTIONS_GEO_COUNTRIES (a comma list of ISO 3166-1 alpha-2 codes that
// REPLACES the default country set: an operator who wants one more country
// refused names the defaults too, "CU,IR,KP,XX"). An entry that is not two
// letters is dropped, and the boot warns with its position
// (warnGeoCountryLists), as it warns of a list that leaves out a program
// country (nothing refuses that country then), of a code no country carries,
// and of a choice entry the list does not refuse. A country on that list is
// one of three kinds:
//   - a PROGRAM country (PROGRAM_COUNTRIES): recorded as below, named on
//     /terms as under comprehensive US sanctions;
//   - a country blocked by CHOICE (choiceCountries: Syria, plus any the
//     operator names in SANCTIONS_GEO_CHOICE_COUNTRIES, unset = none more):
//     refused the same way, counted, never recorded as a report, named on
//     /terms as a business choice;
//   - any other added country: refused and RECORDED exactly as a program
//     country's refusal is (this code cannot know why it was added, so it
//     keeps the record), and named on /terms without a reason.
// A refusal that names an occupied region of Ukraine is read before the
// whole-country match and is always recorded, whatever list its country is on.
// So is the refusal of a listed Ukraine or Russia whose region header cannot
// be read (regionUnreadable): it may be an occupied region, so it is never
// counted as a choice.
// The exempt paths (/health and the legal pages) answer from anywhere.
//
// RECORDS. Every refusal is counted in memory (operator view, by country).
// The 451 comes before any payment is verified, so a refused x402 (or any
// other) payment names no address in the sanctions events store
// (src/sanctions-events.js): it is counted in the hour's unproven-refusal
// aggregate row for its country or region (no address). The one payment this
// layer can prove is a Tempo PUSH credential (payload type "hash"): it names
// a transfer the buyer already broadcast, the 451 then neither says nothing
// was charged nor carries `charged: false`, says the transfer was not claimed
// for the request, and the event names the transfer's sender as the chain
// shows it (the caller's `pushSender(req)`, a bounded receipt read of a
// transfer to our payTo under a challenge we issued), deduped on the
// transaction hash; a sender the chain does not show is a count. A proven
// sender opens its own row only within GEO_EVENTS_PER_CLIENT_DAY new payments
// per client (an IPv6 address by its /64, an IPv4-mapped address as IPv4) a
// day and GEO_EVENTS_PER_HOUR in all; past either it is counted in the hour's
// geo-payment aggregate row for its country or region (a report, no address).
// The same transfer re-sent adds an attempt to its row. Nothing is dropped. A refusal whose only reason is a country the operator's own choice blocks
// rather than a sanctions program (blockedByChoice: a whole country on the
// choice list, never a program country) is counted only, never recorded as a report. An event
// keeps the country or region code that is the refusal's reason (a report
// must state why), and nothing more of the location: this layer keeps no
// location for a request that is served (a paid sale's country and region
// are kept by the sales ledger for tax records, src/buyer-location.js), Cloudflare's other location headers (city,
// postal code, coordinates, time zone) are never read, and the log line names
// no location.
import { lightningProofOf } from "./lightning-hold.js";
import { paymentHeaderOf } from "./payer.js";
import { NOT_CHARGED } from "./not-charged.js";
import { limiterKey } from "./rate-limit.js";
import { cdnProxyEnabled, cdnOriginSecret } from "./cdn-client-ip.js";

export const DEFAULT_SANCTIONED_COUNTRIES = Object.freeze(["CU", "IR", "KP"]);
// The countries this code names a comprehensive US sanctions program for
// (each one's regulation is cited where its treatment is decided,
// src/credits.js). A list of its own, never derived from the default set: a
// country joins it only with its program's citation, and
// scripts/test-sanctioned-regions.js holds every default to this list.
export const PROGRAM_COUNTRIES = Object.freeze(new Set(["CU", "IR", "KP"]));
// Countries under no comprehensive US program that an operator may still
// refuse by its own choice. Syria: see SYRIA IS NOT A DEFAULT above.
export const BUILT_IN_CHOICE_COUNTRIES = Object.freeze(["SY"]);
const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
/** A comma list of ISO 3166-1 alpha-2 codes, as both country variables are
 *  read: `codes` in order without repeats, and `dropped`, the 1-based
 *  positions of the entries that are not two letters (an empty entry, as a
 *  trailing comma leaves, is skipped and is not one). Never throws. */
export function parseCountryList(raw) {
  const codes = [], dropped = [];
  String(raw ?? "").split(",").forEach((entry, i) => {
    const v = entry.trim().toUpperCase();
    if (!v) return;
    if (!COUNTRY_CODE_RE.test(v)) { dropped.push(i + 1); return; }
    if (!codes.includes(v)) codes.push(v);
  });
  return { codes, dropped };
}
/** The countries a refusal is the operator's own choice for: the built-in
 *  list plus SANCTIONS_GEO_CHOICE_COUNTRIES (unset = none more). A program
 *  country named there stays a program country. */
export function choiceCountries(env = process.env) {
  const named = parseCountryList(env?.SANCTIONS_GEO_CHOICE_COUNTRIES).codes;
  return new Set([...BUILT_IN_CHOICE_COUNTRIES, ...named].filter((c) => !PROGRAM_COUNTRIES.has(c)));
}
/** Is a refusal's only reason a whole country blocked by choice (`choice`,
 *  choiceCountries)? Such a refusal is counted, never recorded as a report.
 *  A program country never is, nor a refusal that names a region (the
 *  occupied regions of Ukraine), nor a country on neither list. */
export const blockedByChoice = (country, region = null, choice = choiceCountries()) => {
  if (region || typeof country !== "string" || country === "") return false;
  const c = country.toUpperCase();
  return !PROGRAM_COUNTRIES.has(c) && choice instanceof Set && choice.has(c);
};
/** What a whole refused country is, for the copy that names it: "program",
 *  "choice", or "other" (added by the operator with no reason this code knows). */
export const refusedCountryKind = (country, env = process.env) => {
  const c = String(country || "").toUpperCase();
  return PROGRAM_COUNTRIES.has(c) ? "program" : choiceCountries(env).has(c) ? "choice" : "other";
};
/** The listed countries that are neither a program country nor a choice
 *  ("other"): refused, and their paid refusals recorded as a program
 *  country's are. Codes in list order; /privacy names them beside the
 *  sanctions record, never as sanctioned. */
export const recordedAddedCountries = (env = process.env) => [...sanctionedCountries(env)].filter((c) => refusedCountryKind(c, env) === "other");
export const GEO_EVENTS_PER_CLIENT_DAY = 5;
/** New proven geo-payment rows in all per hour; past it, the hour's aggregate. */
export const GEO_EVENTS_PER_HOUR = 100;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// Ukraine's ISO 3166-2 subdivisions: 43 Crimea, 40 Sevastopol, 14 Donetsk, 09 Luhansk.
export const SANCTIONED_UA_REGION_CODES = Object.freeze(["43", "40", "14", "09"]);
// The same regions by name, for a geolocation source that files them under
// another country code or spells the code differently.
const SANCTIONED_REGION_NAME_RE = /\b(crimea|krym|sevastopol|donetsk|luhansk|lugansk)\b/i;
/** The same names in Ukrainian and Russian, as an address may carry them. */
const SANCTIONED_REGION_CYRILLIC_RE = [[/кр[иы]м/i, "UA-43"], [/севастопол/i, "UA-40"], [/донец/i, "UA-14"], [/луган/i, "UA-09"]];
// The ISO 3166-2 code each region name stands for, so a refusal records a code
// and never the header's own text.
const REGION_CODE_BY_NAME = Object.freeze({ crimea: "UA-43", krym: "UA-43", sevastopol: "UA-40", donetsk: "UA-14", luhansk: "UA-09", lugansk: "UA-09" });

/**
 * The occupied region ("UA-43") a billing address in Ukraine shows, else null: by its region or city name, or by its
 * five-digit postal code (83 to 87 Donetsk, 91 to 94 Luhansk, 95 to 98 Crimea, 99 Sevastopol). The whole of the four
 * regions, as the connection's region code is read. An address that shows neither says nothing of a region.
 */
export function sanctionedRegionOfAddress(address) {
  if (String(address?.country ?? "").toUpperCase() !== "UA") return null;
  for (const v of [address.state, address.city]) {
    const said = String(v ?? ""), named = SANCTIONED_REGION_NAME_RE.exec(said);
    if (named) return REGION_CODE_BY_NAME[named[1].toLowerCase()];
    const local = SANCTIONED_REGION_CYRILLIC_RE.find(([re]) => re.test(said));
    if (local) return local[1];
  }
  const m = /^\s*(\d{2})\d{3}\s*$/.exec(String(address.postal_code ?? "")), n = m ? Number(m[1]) : 0;
  return n >= 83 && n <= 87 ? "UA-14" : n >= 91 && n <= 94 ? "UA-09" : n >= 95 && n <= 98 ? "UA-43" : n === 99 ? "UA-40" : null;
}
/** Does a word given as a country or place name one of them. */
export const namesSanctionedRegion = (v) => SANCTIONED_REGION_NAME_RE.test(String(v ?? "")) || SANCTIONED_REGION_CYRILLIC_RE.some(([re]) => re.test(String(v ?? "")));

/** Paths that answer from anywhere: the health probe, the legal pages and
 *  the assets those pages load (the self-hosted fonts, the logo, the icon).
 *  Never a paid route: scripts/test-sanctioned-regions.js holds every paid
 *  route class to that. */
export const SANCTIONS_EXEMPT_PATHS = Object.freeze(new Set(["/health", "/terms", "/privacy", "/dpa", "/accessibility", "/security", "/company", "/.well-known/security.txt", "/.well-known/x402list.txt", "/robots.txt", "/logo.svg", "/favicon.svg", "/favicon.ico", "/favicon.png"]));
// The fonts route serves one flat file name (src/server.js /fonts/:file).
const EXEMPT_PREFIX_RE = /^\/fonts\/[A-Za-z0-9._-]+\.woff2$/;
export function sanctionsExemptPath(path) {
  const p = String(path || "");
  return SANCTIONS_EXEMPT_PATHS.has(p) || EXEMPT_PREFIX_RE.test(p);
}


export const SANCTIONED_REGION_TEXT = `This service is not available in your region. ${NOT_CHARGED}`;
// A push credential's money moved before the request arrived, so the refusal
// cannot say nothing was charged: it says what this server did with it.
export const SANCTIONED_REGION_PUSH_TEXT = "This service is not available in your region. The transfer this payment credential names was not claimed for this request.";
// A paid request whose CDN location headers arrived twice, joined or
// malformed: its region cannot be read, so it is refused the same way.
export const UNREADABLE_REGION_TEXT = `This service could not read your region for this paid request. ${NOT_CHARGED}`;
export const UNREADABLE_REGION_PUSH_TEXT = "This service could not read your region for this paid request. The transfer this payment credential names was not claimed for this request.";

// A Lightning proof's payment was final before the request arrived, so the
// refusal cannot say nothing was charged either: its invoice is held
// (src/lightning-hold.js), never repaid without a person's decision, and the body says so.
export const SANCTIONED_REGION_LIGHTNING_HELD_TEXT = "This service is not available in your region. The Lightning payment this proof names was made before the request; it is held and is not repaid without a person's decision.";
export const UNREADABLE_REGION_LIGHTNING_HELD_TEXT = "This service could not read your region for this paid request. The Lightning payment this proof names was made before the request; it is held and is not repaid without a person's decision.";
export const REGION_LIGHTNING_NOT_SPENT_TEXT = "The Lightning invoice this proof names was not spent for this request.";
/** How long the 451 waits for the hold to land before it answers without it. */
export const LIGHTNING_HOLD_WAIT_MS = 2_000;

/** Does an Authorization value carry the MPP `Payment` scheme? Read as the
 *  gates read it: the scheme in any case, then any whitespace. */
export const isPaymentScheme = (authorization) => /^payment\s/i.test(String(authorization ?? ""));

/** The transaction a Tempo PUSH credential (`Authorization: Payment <b64url
 *  JSON>`, payload type "hash") names, lowercased; null for anything else.
 *  Reads the credential's own words only; never throws. */
export function pushCredentialHashOf(req) {
  try {
    const auth = String(req?.headers?.authorization ?? "");
    const m = /^payment\s+([A-Za-z0-9_\-+/=]{1,8192})$/i.exec(auth.trim());
    if (!m) return null;
    const cred = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
    const p = cred?.payload;
    if (cred?.challenge?.method !== "tempo" || p?.type !== "hash") return null;
    const h = String(p.hash || "").toLowerCase();
    return /^0x[0-9a-f]{64}$/.test(h) ? h : null;
  } catch { return null; }
}

/**
 * Whether the block can fire: it reads location only from a request the CDN
 * resolver proved came through Cloudflare, which needs CDN_PROXY and
 * CDN_ORIGIN_SECRET. "ok", "off" (the block is off), or "unproven" (on, with
 * no way to prove a request came through the CDN: it never refuses).
 */
export function geoBlockProvenance(env = process.env) {
  if (!sanctionsGeoBlockEnabled(env)) return "off";
  return cdnProxyEnabled(env) && cdnOriginSecret(env) ? "ok" : "unproven";
}

/**
 * The public sanctionsReport word: `due` while a report is due; otherwise
 * `attention` while the block is on and cannot fire (geoBlockProvenance
 * unproven) on an instance that takes payments (never under FREE_MODE);
 * otherwise the store's word (clear, unknown).
 */
export function sanctionsReportWord(storeWord, env = process.env) {
  if (storeWord === "due") return "due";
  if (env.FREE_MODE !== "true" && geoBlockProvenance(env) === "unproven") return "attention";
  return storeWord;
}

/** Boot: one warning when the block is on and cannot fire. Returns the provenance. */
export function warnGeoBlockProvenance({ env = process.env, log = console.warn } = {}) {
  const p = geoBlockProvenance(env);
  if (p === "unproven") log("[sanctions-geo] SANCTIONS_GEO_BLOCK is on but CDN_PROXY or CDN_ORIGIN_SECRET is unset: no request can be proven to come through the CDN, so the regional block never refuses; set both (or SANCTIONS_GEO_BLOCK=off)");
  return p;
}

export function sanctionsGeoBlockEnabled(env = process.env) {
  return String(env.SANCTIONS_GEO_BLOCK ?? "").trim().toLowerCase() !== "off";
}

export function sanctionedCountries(env = process.env) {
  const { codes } = parseCountryList(env?.SANCTIONS_GEO_COUNTRIES);
  return new Set(codes.length ? codes : DEFAULT_SANCTIONED_COUNTRIES);
}

/** Is a two-letter code one a country carries, as far as this runtime's
 *  region names say: it has a name of its own, is not another code's alias
 *  (UK reads as GB) and is not the unknown region (ZZ)? Feeds a boot warning
 *  only, never a verdict; a runtime without region names answers true. */
const knownCountryCode = (code) => {
  try {
    const name = new Intl.DisplayNames(["en"], { type: "region" }).of(code);
    return typeof name === "string" && name !== "" && name !== code && name !== "Unknown Region" && Intl.getCanonicalLocales(`und-${code}`)[0] === `und-${code}`;
  } catch { return true; }
};

/**
 * Boot: warnings for a country variable whose value does not do what it
 * reads as, naming the operator's entries by POSITION only (never the value).
 * SANCTIONS_GEO_COUNTRIES: an entry that is not a two-letter code is dropped,
 * so the country the operator meant is NOT refused, and a list with no usable
 * entry falls back to the default set; a list that leaves out a program
 * country (PROGRAM_COUNTRIES, named: they are this code's own constants) no
 * longer refuses it; a two-letter entry no country carries matches no request
 * while /terms names it. SANCTIONS_GEO_CHOICE_COUNTRIES: a malformed entry is
 * dropped, one that names a program country changes nothing, and neither does
 * one the country list does not refuse. Returns the lines it logged. Changes
 * no verdict.
 */
export function warnGeoCountryLists({ env = process.env, log = console.warn } = {}) {
  const lines = [];
  const say = (l) => { lines.push(l); log(l); };
  const places = (a) => `${a.length === 1 ? "entry" : "entries"} ${a.join(", ")}`;
  const one = (a) => a.length === 1;
  // The 1-based positions of the two-letter entries a predicate holds for.
  const positionsOf = (raw, holds) => { const at = []; raw.split(",").forEach((entry, i) => { const v = entry.trim().toUpperCase(); if (COUNTRY_CODE_RE.test(v) && holds(v)) at.push(i + 1); }); return at; };
  const blockOn = sanctionsGeoBlockEnabled(env);
  const refusedRaw = String(env?.SANCTIONS_GEO_COUNTRIES ?? "").trim();
  if (refusedRaw) {
    const { codes, dropped } = parseCountryList(refusedRaw);
    // With the block off no request is refused by region, so the line does
    // not say the default set is refused: the checkouts still read the set.
    const instead = blockOn ? "is refused instead" : "is read instead (SANCTIONS_GEO_BLOCK is off, so no request is refused by region; the checkouts that read the country set use the default)";
    if (!codes.length) say(`[sanctions-geo] SANCTIONS_GEO_COUNTRIES holds no two-letter country code (${dropped.length ? `${places(dropped)} dropped` : "it is empty"}): the default set ${DEFAULT_SANCTIONED_COUNTRIES.join(",")} ${instead}; write ISO 3166-1 alpha-2 codes separated by commas`);
    else if (dropped.length) say(`[sanctions-geo] SANCTIONS_GEO_COUNTRIES: ${places(dropped)} (counted from 1) ${one(dropped) ? "is" : "are"} not a two-letter country code and ${one(dropped) ? "is" : "are"} dropped, so that country is NOT refused; write ISO 3166-1 alpha-2 codes separated by commas`);
    if (codes.length) {
      // The list REPLACES the default set: one that leaves out a country under
      // a sanctions program stops refusing it. Named, never guessed at.
      const left = [...PROGRAM_COUNTRIES].filter((c) => !codes.includes(c));
      if (left.length) say(`[sanctions-geo] SANCTIONS_GEO_COUNTRIES replaces the default set and leaves out ${left.join(", ")}, under a comprehensive US sanctions program: ${one(left) ? "that country is" : "those countries are"} NOT refused, by the region block or by a checkout that reads this list; to refuse one more country name the defaults too, as in ${DEFAULT_SANCTIONED_COUNTRIES.join(",")},SY`);
      const unknown = positionsOf(refusedRaw, (v) => !knownCountryCode(v));
      if (unknown.length) say(`[sanctions-geo] SANCTIONS_GEO_COUNTRIES: ${places(unknown)} (counted from 1) ${one(unknown) ? "is" : "are"} two letters but not a country code this server knows, so ${one(unknown) ? "it" : "each"} may match no request while /terms names it; write the ISO 3166-1 alpha-2 code (GB for the United Kingdom)`);
    }
  }
  const choiceRaw = String(env?.SANCTIONS_GEO_CHOICE_COUNTRIES ?? "").trim();
  if (choiceRaw) {
    const { dropped } = parseCountryList(choiceRaw);
    const program = positionsOf(choiceRaw, (v) => PROGRAM_COUNTRIES.has(v));
    const refused = sanctionedCountries(env);
    const unlisted = positionsOf(choiceRaw, (v) => !PROGRAM_COUNTRIES.has(v) && !refused.has(v));
    if (dropped.length) say(`[sanctions-geo] SANCTIONS_GEO_CHOICE_COUNTRIES: ${places(dropped)} (counted from 1) ${one(dropped) ? "is" : "are"} not a two-letter country code and ${one(dropped) ? "is" : "are"} dropped, so a refusal from that country is still recorded`);
    if (program.length) say(`[sanctions-geo] SANCTIONS_GEO_CHOICE_COUNTRIES: ${places(program)} (counted from 1) ${one(program) ? "names" : "name"} a country under a sanctions program; it stays a program country and its refusals are still recorded`);
    if (unlisted.length) say(`[sanctions-geo] SANCTIONS_GEO_CHOICE_COUNTRIES: ${places(unlisted)} (counted from 1) ${one(unlisted) ? "names a country" : "name countries"} SANCTIONS_GEO_COUNTRIES does not refuse; ${one(unlisted) ? "it changes" : "they change"} nothing until the country is on that list`);
  }
  return lines;
}

// A location header Cloudflare set carries one value. Node joins a repeated
// header with ", " (another framework may hand an array), so a header that
// arrives twice, joined or malformed proves no location: UNREADABLE. Copies
// of one value (any case) read as that value. Absent reads "" (no location
// sent: the zone's geolocation is off), never unreadable.
const UNREADABLE = Symbol("unreadable");
const COUNTRY_RE = /^[A-Z0-9]{2}$/;            // ISO 3166-1 alpha-2, XX, T1
const REGION_CODE_RE = /^(?:[A-Z]{2}-)?[A-Z0-9]{1,3}$/; // ISO 3166-2 subdivision part
function singleHeader(req, name, re) {
  const raw = req?.headers?.[name];
  if (raw === undefined || raw === null) return "";
  // An empty value is no location sent, read as absent (a paying buyer is
  // never refused for a blank header).
  if (typeof raw === "string" && raw.trim() === "") return "";
  // A Cloudflare location value is a few characters: anything longer is
  // unreadable before it is split, so a long header costs no more than a short
  // one (64 bounds a duplicated value with room to spare).
  const total = Array.isArray(raw) ? raw.reduce((n, v) => n + (typeof v === "string" ? v.length : 0), 0) : (typeof raw === "string" ? raw.length : 0);
  if (total > 64 || (Array.isArray(raw) && raw.length > 4)) return UNREADABLE;
  const parts = (Array.isArray(raw) ? raw : [raw]).flatMap((v) => (typeof v === "string" ? v.split(",") : [UNREADABLE]));
  if (parts.includes(UNREADABLE)) return UNREADABLE;
  const values = new Set(parts.map((v) => v.trim().toUpperCase()));
  if (values.size !== 1) return UNREADABLE;
  const [v] = values;
  return re.test(v) ? v : UNREADABLE;
}
// cf-region is a free-text name (it may hold a comma): copies are joined and
// the whole text is scanned for a blocked region's name; a non-string is
// unreadable.
function regionNameHeader(req) {
  const raw = req?.headers?.["cf-region"];
  if (raw === undefined || raw === null) return "";
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length > 4 || !list.every((v) => typeof v === "string")) return UNREADABLE;
  return list.map((v) => v.slice(0, 256)).join(", ").trim().slice(0, 256);
}

/**
 * The block verdict for a request: null (serve it) or { country, region }.
 * `country` is an ISO 3166-1 alpha-2 code (or null); `region` an ISO 3166-2
 * code from the fixed list of blocked subdivisions ("UA-43"), null for a
 * whole blocked country; never a name, city or coordinate. A whole listed
 * country whose subdivision header could have named an occupied region and
 * cannot be read (Ukraine by code or name, Russia by name) also carries
 * `regionUnreadable: true`: the verdict is the same refusal, and its record is
 * kept whatever list the country is on. A location header
 * that arrived twice, joined or malformed, where it could decide the verdict,
 * gives { country: null, region: null, unreadable: true }: the location is
 * not proven (the middleware refuses only a paid request on it).
 * Reads the Cloudflare headers only when `trusted` is true. Pure.
 */
export function sanctionedLocationOf(req, { trusted = false, countries = sanctionedCountries() } = {}) {
  if (!trusted) return null;
  const countryRaw = singleHeader(req, "cf-ipcountry", COUNTRY_RE);
  const regionRaw = singleHeader(req, "cf-region-code", REGION_CODE_RE);
  const regionNameRaw = regionNameHeader(req);
  const unreadable = { country: null, region: null, unreadable: true };
  if (countryRaw === UNREADABLE) return unreadable;
  const country = countryRaw;
  // An occupied region of Ukraine is read FIRST, before the whole-country
  // match: it is a program refusal whatever list its country is on, so an
  // operator who adds UA or RU to the country set never turns it into a
  // whole-country refusal (which could be one by choice, and lose its record).
  // The region code arrives as the subdivision suffix ("43"); a full code
  // ("UA-43") is read the same way.
  const code = regionRaw === UNREADABLE ? "" : regionRaw.replace(/^UA-/, "");
  if (country === "UA" && SANCTIONED_UA_REGION_CODES.includes(code)) return { country, region: `UA-${code}` };
  const regionName = regionNameRaw === UNREADABLE ? "" : regionNameRaw;
  const named = regionName ? SANCTIONED_REGION_NAME_RE.exec(regionName) : null;
  if (named && (country === "UA" || country === "RU" || !country)) {
    return { country: country || null, region: REGION_CODE_BY_NAME[named[1].toLowerCase()] };
  }
  // A whole country: the country is the reason, so it is all that is kept.
  // A subdivision header is the caller's network to vary, and would open a
  // new row and aggregate key per value; only the fixed subdivision list
  // above keeps a region code.
  // An unreadable subdivision header matters only where a subdivision decides
  // the verdict: the code in Ukraine, the name in Ukraine, Russia or with no
  // country sent. Elsewhere it changes nothing, whatever it holds.
  const regionUnreadable = (regionRaw === UNREADABLE && country === "UA") || (regionNameRaw === UNREADABLE && (country === "UA" || country === "RU" || !country));
  // A listed country is refused either way. Where its region could have been
  // an occupied one and cannot be read, the refusal says so: it is recorded,
  // never counted as the operator's choice (the region may be a program's).
  if (country && countries.has(country)) return regionUnreadable ? { country, region: null, regionUnreadable: true } : { country, region: null };
  if (regionUnreadable) return unreadable;
  return null;
}

const counts = { lightningHeld: 0, lightningNotHeld: 0, refused: 0, refusedWithPayment: 0, byCountry: {}, lastAt: null, regionHeadersSeen: 0, cdnRequests: 0, eventsRecorded: 0, paymentUnverified: 0, paymentRepeat: 0, clientCapped: 0, hourCapped: 0, nonProgram: 0, unreadableServed: 0, unreadableRefused: 0 };

/**
 * The geo-payment event gate: resolves what to record for a refused paid
 * request, or null (a country blocked by choice: counted only, unless its
 * region header could not be read, `regionUnreadable`). `verify(req)`
 * resolves { payer, nonce } for a payment whose payer is proven (in
 * production only a Tempo push whose transfer to us the chain shows; an x402
 * payment is never verified before the 451, so it has no `verify`), else null. A proven payment resolves its event (the same payment re-sent
 * too: the store adds an attempt to its row); past the per-client day bound
 * or the hourly bound, or unproven, it resolves `{ aggregate: true, kind,
 * reason, country, region }` for the hour's aggregate row. Exported for the
 * tests.
 */
export function createGeoPaymentGate({ verify, perClientDay = GEO_EVENTS_PER_CLIENT_DAY, perHour = GEO_EVENTS_PER_HOUR, now = () => Date.now(), maxKeys = 10_000, choice = choiceCountries() } = {}) {
  const seen = new Map();    // `${payer}|${nonce}` -> at
  const byClient = new Map(); // client -> { day, n }
  let hour = -1, hourN = 0;
  const trim = (m) => { while (m.size > maxKeys) m.delete(m.keys().next().value); };
  const aggregate = (kind, reason, country, region) => ({ aggregate: true, kind, reason, country, region });
  return async function gate({ req, country, region, regionUnreadable = false }) {
    if (regionUnreadable !== true && blockedByChoice(country, region, choice)) { counts.nonProgram++; return null; }
    let proof = null;
    try { proof = typeof verify === "function" ? await verify(req) : null; } catch { proof = null; }
    if (!proof || typeof proof.payer !== "string" || !proof.payer) { counts.paymentUnverified++; return aggregate("unproven-refusal", "before-verify", country, region); }
    const t = now();
    const key = `${proof.payer.toLowerCase()}|${String(proof.nonce ?? "")}`;
    const event = { payer: proof.payer, country, region, ...(proof.amount != null ? { amount: String(proof.amount) } : {}), ...(proof.asset ? { asset: String(proof.asset) } : {}) };
    const at = seen.get(key);
    if (at != null && t - at < DAY_MS) { counts.paymentRepeat++; return event; }
    // One client: an IPv6 address by its /64, an IPv4-mapped one as IPv4.
    const client = limiterKey(String(req?.ip || "?"));
    const day = Math.floor(t / DAY_MS);
    const c = byClient.get(client);
    const n = c && c.day === day ? c.n : 0;
    if (n >= perClientDay) { counts.clientCapped++; return aggregate("geo-payment", "client-bound", country, region); }
    const h = Math.floor(t / HOUR_MS);
    if (h !== hour) { hour = h; hourN = 0; }
    if (hourN >= perHour) { counts.hourCapped++; return aggregate("geo-payment", "hour-bound", country, region); }
    hourN++;
    byClient.delete(client); byClient.set(client, { day, n: n + 1 });
    seen.delete(key); seen.set(key, t);
    trim(seen); trim(byClient);
    counts.eventsRecorded++;
    return event;
  };
}

/** The operator view: counts by country and whether region data arrives. */
export function sanctionedRegionsView(env = process.env) {
  return {
    enabled: sanctionsGeoBlockEnabled(env),
    countries: [...sanctionedCountries(env)],
    // Of those: the ones a refusal is counted only for (blocked by choice).
    // Every other country's refusal is recorded.
    countriesByChoice: [...sanctionedCountries(env)].filter((c) => blockedByChoice(c, null, choiceCountries(env))),
    ukraineRegions: SANCTIONED_UA_REGION_CODES.map((c) => `UA-${c}`),
    refused: counts.refused,
    refusedWithPayment: counts.refusedWithPayment,
    // Of those: recorded as a row of its own; an attempt added to a row (the
    // same payment re-sent); counted in an hour's aggregate row (unverified,
    // past the per-client or the hourly bound); and counted only (a country
    // blocked by choice rather than a program).
    eventsRecorded: counts.eventsRecorded,
    repeats: counts.paymentRepeat,
    aggregated: { unverified: counts.paymentUnverified, clientBound: counts.clientCapped, hourBound: counts.hourCapped },
    countedOnly: { nonProgram: counts.nonProgram },
    // CDN requests whose location headers arrived twice, joined or malformed:
    // a paid one refused (451 location_unreadable), an unpaid one served.
    unreadableLocation: { refused: counts.unreadableRefused, served: counts.unreadableServed },
    // Lightning proofs refused here: invoices held (never refunded
    // automatically; GET /__operator/lightning/held.json lists them), and
    // proofs whose invoice was not held (not ours, already spent, or the
    // store did not answer in time).
    lightning: { held: counts.lightningHeld, notHeld: counts.lightningNotHeld },
    byCountry: { ...counts.byCountry },
    lastAt: counts.lastAt,
    // "present" once a CDN request carried cf-region-code in this process;
    // "absent" while CDN requests arrive without it (the managed transform is
    // off: the occupied regions are not told apart); "no-cdn-traffic" before any.
    regionHeaders: counts.regionHeadersSeen > 0 ? "present" : counts.cdnRequests > 0 ? "absent" : "no-cdn-traffic",
  };
}

/** Tests. */
export function __resetSanctionedRegionsForTests() {
  counts.refused = 0; counts.refusedWithPayment = 0; counts.byCountry = {}; counts.lastAt = null; counts.regionHeadersSeen = 0; counts.cdnRequests = 0;
  counts.eventsRecorded = 0; counts.paymentUnverified = 0; counts.paymentRepeat = 0; counts.clientCapped = 0; counts.hourCapped = 0; counts.nonProgram = 0;
  counts.unreadableServed = 0; counts.unreadableRefused = 0; counts.lightningHeld = 0; counts.lightningNotHeld = 0;
}

/**
 * The middleware. Mount after the CDN resolver (it sets req.viaCdn) and
 * before every payment gate, idempotency cache and async-job replay.
 * `trustedOf(req)` says whether the Cloudflare headers are Cloudflare's;
 * `verify(req)` resolves { payer, nonce } for a payment whose payer is
 * proven (else null; production passes none, since the 451 comes before any
 * payment is verified, and records a push through `pushSender`); `record(event)` keeps a refused paid request
 * as the gate resolved it: an event with its proven payer, or an aggregate
 * (`aggregate: true`, kind, reason; best effort, never awaited).
 *
 * The middleware's `.afterBody` is mounted after the JSON parser: a request
 * served although its location could not be read, because its headers carried no
 * payment, is refused the same way when its body carries one (/mcp, /a2a).
 * `bodyPayment(body, authorization)` reads that payment (src/body-payment.js).
 * The server passes it in, because reading one takes the payment client, which
 * whatever else reads this file's country lists must not load. Without it there
 * is no `.afterBody`, so a server that mounts it unread stops at start.
 */
export function sanctionedRegionsMiddleware({ env = process.env, trustedOf = (req) => req.viaCdn === true, verify = null, pushSender = null, record = null, log = console.warn, gate = null, pushGate = null, bodyPayment = null, lightningHold = null, lightningHoldWaitMs = LIGHTNING_HOLD_WAIT_MS } = {}) {
  if (!sanctionsGeoBlockEnabled(env)) return Object.assign(function sanctionedRegionsOff(_req, _res, next) { next(); }, { afterBody: (_req, _res, next) => next() });
  const countries = sanctionedCountries(env);
  const choice = choiceCountries(env);
  const passes = gate || createGeoPaymentGate({ verify, choice });
  // A push transfer's event: the sender the chain shows, keyed on the hash.
  const pushPasses = pushGate || createGeoPaymentGate({
    choice,
    verify: async (req) => {
      const hash = pushCredentialHashOf(req);
      if (!hash || typeof pushSender !== "function") return null;
      // The reader answers the sender (a string), or the transfer as the
      // chain shows it ({ from, value, currency }): only then does the event
      // carry an amount and asset, and they are the chain's, never the
      // credential's own claim.
      const sender = await pushSender(req);
      if (typeof sender === "string") return sender ? { payer: sender, nonce: hash } : null;
      if (!sender || typeof sender.from !== "string" || !sender.from) return null;
      return { payer: sender.from, nonce: hash, amount: sender.value ?? null, asset: sender.currency ?? null };
    },
  });
  let loggedAt = 0;
  // A refused Lightning proof's hold: ONE promise, read by the 451 (bounded
  // wait) and by the region block's record (whether the invoice was held).
  function holdLightning(lnProof, { country, unreadable }) {
    return typeof lightningHold === "function"
      ? Promise.resolve().then(() => lightningHold({ paymentHash: lnProof.paymentHash, surface: lnProof.surface, reason: unreadable ? "location-unreadable" : "region", country })).then((held) => held === true, () => false)
      : Promise.resolve(false);
  }
  // A refused Lightning proof: hold its invoice (bounded wait), then answer.
  function answerLightning(res, lnProof, { country, unreadable, holding = holdLightning(lnProof, { country, unreadable }) }) {
    let timer;
    const wait = new Promise((r) => { timer = setTimeout(() => r(false), lightningHoldWaitMs); timer.unref?.(); });
    return Promise.race([holding, wait]).then((held) => {
      clearTimeout(timer);
      if (held === true) counts.lightningHeld++; else counts.lightningNotHeld++;
      res.status(451);
      res.setHeader("Cache-Control", "no-store");
      const reason = unreadable ? "location_unreadable" : "unavailable_in_region";
      if (held === true) return res.json({ error: unreadable ? UNREADABLE_REGION_LIGHTNING_HELD_TEXT : SANCTIONED_REGION_LIGHTNING_HELD_TEXT, reason, charged: true, held: true, paymentHash: lnProof.paymentHash });
      return res.json({ error: `${unreadable ? "This service could not read your region for this paid request." : "This service is not available in your region."} ${REGION_LIGHTNING_NOT_SPENT_TEXT}`, reason, invoiceSpent: false });
    });
  }
  const servedUnread = new WeakSet(); // requests served with a location that could not be read
  // A paid request on a location that cannot be read.
  function refuseUnreadable(req, res, lnProof) {
    counts.unreadableRefused++;
    if (lnProof) return void answerLightning(res, lnProof, { country: null, unreadable: true });
    res.status(451);
    res.setHeader("Cache-Control", "no-store");
    if (pushCredentialHashOf(req)) return res.json({ error: UNREADABLE_REGION_PUSH_TEXT, reason: "location_unreadable", transferClaimed: false });
    return res.json({ error: UNREADABLE_REGION_TEXT, reason: "location_unreadable", charged: false });
  }
  function afterBody(req, res, next) {
    if (!servedUnread.has(req)) return next();
    const headers = bodyPayment(req.body, req.headers?.authorization);
    if (!headers) return next();
    counts.unreadableServed--; // it is refused after all
    return refuseUnreadable({ headers }, res, lightningProofOf({ headers }));
  }
  return Object.assign(sanctionedRegions, typeof bodyPayment === "function" ? { afterBody } : {});
  function sanctionedRegions(req, res, next) {
    let trusted = false;
    try { trusted = trustedOf(req) === true; } catch { trusted = false; }
    if (trusted) {
      counts.cdnRequests++;
      if (req?.headers?.["cf-region-code"] != null && req.headers["cf-region-code"] !== "") counts.regionHeadersSeen++;
    }
    if (sanctionsExemptPath(req.path)) return next();
    const hit = sanctionedLocationOf(req, { trusted, countries });
    if (!hit) return next();
    const lnProof = lightningProofOf(req);
    const withPayment = Boolean(lnProof || paymentHeaderOf(req) || isPaymentScheme(req.headers?.authorization));
    if (hit.unreadable) {
      // Not a location: never recorded as an event or counted by country.
      // An unpaid request (a page, a free tool) is served. A prepaid credits
      // key spends money too, so it counts as paid here.
      const creditsKey = /^Bearer a402_/.test(String(req.headers?.authorization || ""));
      if (!withPayment && !creditsKey) { counts.unreadableServed++; servedUnread.add(req); return next(); }
      return refuseUnreadable(req, res, lnProof);
    }
    counts.refused++;
    const key = hit.country || "region";
    counts.byCountry[key] = (counts.byCountry[key] || 0) + 1;
    counts.lastAt = new Date().toISOString();
    const pushHash = withPayment ? pushCredentialHashOf(req) : null;
    // The hold is started once: the 451 and the record read the same outcome.
    const lnHolding = lnProof ? holdLightning(lnProof, { country: hit.country, unreadable: false }) : null;
    if (withPayment) {
      counts.refusedWithPayment++;
      if (typeof record === "function") {
        try {
          // A HELD Lightning invoice is money this server keeps for a request
          // from a blocked region: a reportable geo-payment (the hour's
          // aggregate row, reason held-invoice, rail lightning; a proof names
          // no payer, so no address), recorded once the hold has resolved so
          // the row says what happened. A proof whose invoice was not held
          // (not ours, already spent, no answer) moved nothing of ours and
          // stays an unproven refusal.
          Promise.resolve(lnHolding || false)
            .then((held) => {
              if (held !== true) return (pushHash ? pushPasses : passes)({ req, country: hit.country, region: hit.region, regionUnreadable: hit.regionUnreadable === true });
              // A country blocked by choice is counted only, as everywhere
              // (never one whose region could not be read: that is recorded).
              if (hit.regionUnreadable !== true && blockedByChoice(hit.country, hit.region, choice)) { counts.nonProgram++; return null; }
              return { aggregate: true, kind: "geo-payment", reason: "held-invoice", country: hit.country, region: hit.region };
            })
            .then((ev) => (ev ? record({ req, ...ev, ...(pushHash ? { pushHash } : {}), ...(lnProof ? { lightning: true } : {}) }) : null))
            .catch(() => {});
        } catch { /* never breaks the answer */ }
      }
    }
    if (Date.now() - loggedAt >= 60_000) {
      loggedAt = Date.now();
      log(`[sanctions-geo] refused a request from a blocked region before any payment work (${counts.refused} since start)`);
    }
    if (lnProof) return void answerLightning(res, lnProof, { country: hit.country, unreadable: false, holding: lnHolding });
    res.status(451);
    res.setHeader("Cache-Control", "no-store");
    if (pushHash) return res.json({ error: SANCTIONED_REGION_PUSH_TEXT, reason: "unavailable_in_region", transferClaimed: false });
    return res.json({ error: SANCTIONED_REGION_TEXT, reason: "unavailable_in_region", charged: false });
  };
}

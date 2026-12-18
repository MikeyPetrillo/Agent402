// official-site: a business's likely official website, with a confidence.
//
// With `candidates`, only those URLs are judged and nothing is searched. Else
// one web search for the name and the place (src/tools/search.js
// siteSearchResults: one billed request, behind search's settle point and daily
// ceiling), with listing sites dropped (src/tools/listing-domains.js: booking,
// rental, review, map, social, realty and directory sites, by registrable
// domain) and one result kept per registrable domain, at most MAX_CANDIDATES.
//
// Each candidate's page is read once, through the public-address guard, with
// robots.txt read first for the URL and for every redirect hop (a hop it closes
// is not followed; the candidate says so). From the page: its title,
// og:site_name, JSON-LD business entries (name, type, address, url, sameAs),
// a phone number and the visible text, scored against the name and the place
// (src/tools/official-site-page.js). No model reads anything: the answer is
// these rules applied to what the pages say.
//
// A candidate whose redirect lands on another registrable domain that is a
// listing site, or whose landing page names another business (another name,
// or a realty, rental, booking or travel business), is flagged
// redirectsToOtherBusiness and never chosen. `site` is null and confidence
// "none" when no candidate's own page names the business in full: no guess.
import { pushAll } from "../spread-safe.js";
import { siteSearchResults, SEARCH_TOOLS } from "./search.js";
import { safeFetch } from "./fetch-guard.js";
import { assertRobotsAllow, isRobotsRefusal } from "./robots-gate.js";
import { listingKind, siteDomain, hostOf } from "./listing-domains.js";
import { readSiteIdentity, matchName, matchLocation, otherBusinessKind, pageNames } from "./official-site-page.js";
import { markUntrusted } from "./provenance.js";

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export const OFFICIAL_SITE_LIMITS = Object.freeze({
  maxCandidates: 5,
  searchResults: 10,
  nameMaxChars: 200,
  placeMaxChars: 100,
  urlMaxChars: 2048,
  pageMaxBytes: 1536 * 1024,
  pageTimeoutMs: 8000,
});
const MAX = OFFICIAL_SITE_LIMITS;

// The price: one search at search's own price, plus a page read at the price
// of one page read (meta, extract) for each candidate it may read.
const PAGE_READ_USD = 0.001;
const SEARCH_USD = Number(String(SEARCH_TOOLS.find((t) => t.slug === "search").price).replace(/[^0-9.]/g, ""));
export const OFFICIAL_SITE_PRICE = `$${(SEARCH_USD + MAX.maxCandidates * PAGE_READ_USD).toFixed(3)}`;

function text(input, field, max, { required = false } = {}) {
  const v = input?.[field];
  if (v === undefined || v === null || v === "") {
    if (required) throw bad(`"${field}" is required: the business name, e.g. "Seaside Inn"`);
    return "";
  }
  if (typeof v !== "string") throw bad(`"${field}" must be a string`);
  const t = v.replace(/\s+/g, " ").trim();
  if (required && !t) throw bad(`"${field}" is required: the business name, e.g. "Seaside Inn"`);
  if (t.length > max) throw bad(`"${field}" is at most ${max} characters`);
  return t;
}

function candidateList(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  let list = raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t.startsWith("[")) { try { list = JSON.parse(t); } catch { throw bad('"candidates" must be a list of URLs'); } }
    else list = t.split(",");
  }
  if (!Array.isArray(list)) throw bad('"candidates" must be a list of URLs');
  const seen = new Set(); // one pass, however long the list
  for (const v of list) {
    if (typeof v !== "string") throw bad('"candidates" must be a list of URLs');
    const s = v.trim();
    if (!s) continue;
    if (s.length > MAX.urlMaxChars) throw bad(`each "candidates" URL is at most ${MAX.urlMaxChars} characters`);
    let u;
    try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`); } catch { throw bad(`"candidates" entry ${JSON.stringify(s.slice(0, 80))} is not a URL`); }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw bad(`"candidates" entry ${JSON.stringify(s.slice(0, 80))} is not an http(s) URL`);
    u.hash = "";
    seen.add(u.href);
  }
  const out = [...seen];
  if (!out.length) throw bad('"candidates" holds no URL; send at least one, or leave it out to search');
  if (out.length > MAX.maxCandidates) throw bad(`"candidates" takes at most ${MAX.maxCandidates} URLs`);
  return out;
}

/** The input, checked: { name, city, region, country, candidates | null }. */
export function officialSiteInput(input = {}) {
  return {
    name: text(input, "name", MAX.nameMaxChars, { required: true }),
    city: text(input, "city", MAX.placeMaxChars),
    region: text(input, "region", MAX.placeMaxChars),
    country: text(input, "country", MAX.placeMaxChars),
    candidates: candidateList(input.candidates),
  };
}

// How a page read ended, for a buyer to branch on.
function readStatus(err) {
  if (isRobotsRefusal(err)) return "robots_disallowed";
  const up = Number(err?.upstreamStatus);
  if (up === 429 || up === 408) return "rate_limited";
  if ([401, 403, 407, 451].includes(up)) return "blocked";
  if (up >= 500) return "server_error";
  if (up >= 400) return "not_found";
  return "unreachable";
}

/** One candidate page: robots.txt first (for each redirect hop too), then the
 *  page through the address guard. Returns { finalUrl, html, status }. */
async function defaultReadPage(url) {
  let last = url;
  try {
    await assertRobotsAllow(url);
    const { finalUrl, html } = await safeFetch(url, {
      maxBytes: MAX.pageMaxBytes,
      timeoutMs: MAX.pageTimeoutMs,
      beforeRedirect: async (next) => { last = next; await assertRobotsAllow(next); },
    });
    return { finalUrl: finalUrl || last, html: typeof html === "string" ? html : "", status: "ok" };
  } catch (err) {
    return { finalUrl: last, html: null, status: readStatus(err), error: String(err?.message || err).slice(0, 200) };
  }
}

let readPage = defaultReadPage;
let search = siteSearchResults;

/** Judge one candidate. Pure past the read. */
export function judgeCandidate(url, read, ask) {
  const startDomain = siteDomain(url);
  const finalUrl = read.finalUrl || url;
  const finalHost = hostOf(finalUrl);
  const finalDomain = siteDomain(finalUrl);
  const movedDomain = Boolean(finalDomain) && finalDomain !== startDomain;
  const listing = listingKind(finalUrl) || listingKind(url);
  const reasons = [];
  const out = {
    url, finalUrl, status: read.status, score: 0,
    redirectsToOtherBusiness: false,
    matched: { name: false, location: null },
    pageName: null, listing: listing || null, otherBusiness: null,
  };
  if (read.status !== "ok" || read.html === null) {
    if (movedDomain && listingKind(finalUrl)) { out.redirectsToOtherBusiness = true; reasons.push(`redirects to a ${listingKind(finalUrl)} site`); }
    reasons.push(`page not read: ${read.status}`);
    return { ...out, reasons };
  }
  const id = readSiteIdentity(read.html);
  const names = pageNames(id);
  out.pageName = names.structured[0] || names.titles[0] || null;
  const name = matchName(ask.name, id, finalHost);
  const place = matchLocation(ask, id);
  const other = otherBusinessKind(ask.name, id);
  out.otherBusiness = other;
  out.matched = { name: name.level === "full", location: place.level === "not_asked" ? null : place.level !== "none" };
  out.nameMatch = name.level;
  out.locationMatch = place.level;
  if (id.phone) out.phone = id.phone;
  const address = id.businesses.map((b) => b.address).find(Boolean);
  if (address) out.address = address;

  if (movedDomain && (listingKind(finalUrl) || other || (name.named && name.level !== "full"))) {
    out.redirectsToOtherBusiness = true;
    reasons.push(listingKind(finalUrl) ? `redirects to a ${listingKind(finalUrl)} site` : other ? `redirects to a ${other} business` : `redirects to a page that names another business (${out.pageName})`);
  }
  if (listing) reasons.push(`a ${listing} site, not a business's own`);
  if (other && !out.redirectsToOtherBusiness) reasons.push(`the page names a ${other} business`);

  let score = 0;
  if (name.level === "full") { score += name.where === "structured" ? 45 : 35; reasons.push(name.where === "structured" ? "the page's structured name matches" : "the page title names the business"); }
  else if (name.level === "partial") { score += 10; reasons.push("the page names the business only in part"); }
  else reasons.push("the page does not name the business");
  if (name.domain) { score += 15; reasons.push("the domain spells the name"); }
  if (place.level === "city") { score += place.on === "address" ? 25 : 20; reasons.push(`the city is on the page (${place.on})`); }
  else if (place.level === "region") { score += 10; reasons.push(`the region is on the page (${place.on}), the city is not`); }
  else if (place.level === "none") reasons.push("the place asked for is not on the page");
  if (id.phone) score += 5;
  if (movedDomain && !out.redirectsToOtherBusiness) reasons.push(`moved to ${finalDomain}`);
  out.score = listing || other || out.redirectsToOtherBusiness ? 0 : Math.min(100, score);
  out.qualifies = !listing && !other && !out.redirectsToOtherBusiness && name.level === "full";
  out.strongName = name.where === "structured" || name.domain;
  return { ...out, reasons };
}

function confidenceOf(best, rivals, ask) {
  const placeAsked = Boolean(ask.city || ask.region);
  const placed = best.locationMatch === "city" || best.locationMatch === "region";
  if (placeAsked && !placed) return "low";
  const rival = rivals.find((c) => c !== best && c.qualifies && siteDomain(c.finalUrl) !== siteDomain(best.finalUrl) && best.score - c.score < 10);
  if (best.strongName && (!placeAsked || best.locationMatch === "city") && !rival) return "high";
  return "medium";
}
/** The input checks of official-site, run before payment and before any source is read. */
function readOfficialSiteInput(input) {
  const ask = officialSiteInput(input);
  return { ask };
}

/** The handler: { site, confidence, reasons, candidates, ... }. */
export async function findOfficialSite(input) {
  const { ask } = readOfficialSiteInput(input);
  const place = [ask.city, ask.region, ask.country].filter(Boolean).join(" ");
  const dropped = [];
  let urls = ask.candidates;
  const mode = urls ? "candidates" : "search";
  if (!urls) {
    const results = await search(`${ask.name}${place ? ` ${place}` : ""}`, MAX.searchResults);
    urls = [];
    const seen = new Set();
    for (const r of results) {
      let u;
      try { u = new URL(r.url); } catch { continue; }
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      const kind = listingKind(u.href);
      if (kind) { if (dropped.length < MAX.searchResults) dropped.push({ url: u.href, kind }); continue; }
      const domain = siteDomain(u.href);
      if (!domain || seen.has(domain)) continue;
      seen.add(domain);
      // A business's own site is read from its front page.
      urls.push(`${u.origin}/`);
      if (urls.length >= MAX.maxCandidates) break;
    }
  }
  const reads = await Promise.all(urls.map((u) => readPage(u)));
  const judged = urls.map((u, i) => judgeCandidate(u, reads[i], ask));
  const ranked = [...judged].sort((a, b) => Number(b.qualifies) - Number(a.qualifies) || b.score - a.score);
  const best = ranked.find((c) => c.qualifies) || null;
  const reasons = [];
  let site = null, confidence = "none";
  if (best) {
    site = `${new URL(best.finalUrl).origin}/`;
    confidence = confidenceOf(best, judged, ask);
    pushAll(reasons, best.reasons);
    if (confidence === "medium" && judged.some((c) => c !== best && c.qualifies && siteDomain(c.finalUrl) !== siteDomain(best.finalUrl))) reasons.push("another site also names the business");
  } else {
    reasons.push(urls.length ? "no candidate's own page names the business in full" : mode === "search" ? "the search found no site outside listing sites" : "no candidate to judge");
  }
  const flagged = judged.filter((c) => c.redirectsToOtherBusiness).length;
  if (flagged) reasons.push(`${flagged} candidate${flagged === 1 ? "" : "s"} redirect${flagged === 1 ? "s" : ""} to another business`);
  if (dropped.length) reasons.push(`${dropped.length} listing site result${dropped.length === 1 ? "" : "s"} left out`);
  return markUntrusted({
    query: { name: ask.name, ...(ask.city ? { city: ask.city } : {}), ...(ask.region ? { region: ask.region } : {}), ...(ask.country ? { country: ask.country } : {}) },
    mode,
    site,
    confidence,
    reasons,
    candidates: ranked.map(({ qualifies, strongName, ...c }) => ({ ...c, chosen: Boolean(best) && c.url === best.url })),
    ...(mode === "search" ? { droppedListings: dropped } : {}),
  });
}

export const OFFICIAL_SITE_TOOLS = [
  {
    route: "POST /api/official-site",
    name: "Official website finder",
    slug: "official-site",
    category: "web",
    price: OFFICIAL_SITE_PRICE,
    // The web search it makes, read through search.js (scripts/lib/upstream-outage.js).
    upstreamHosts: ["api.search.brave.com"],
    description:
      "Find a business's own website from its name and city or region, with a confidence (high, medium, low or none) and the reasons. One web search (or only the candidates URLs you send, with no search), listing sites left out (booking, rental, review, map, social, realty and directory sites), then each candidate's front page is read once: title, site name, structured business data (name, address, url) and the place and phone on the page. A domain that redirects to another business, such as a realty company, a rental agency or a booking site, is flagged redirectsToOtherBusiness and never chosen. site is null with confidence none when no page names the business in full. Rules over what the pages say, no model. Marked untrustedContent: page names and addresses are the sites' own text.",
    tags: ["official website", "website finder", "business website", "domain", "redirect", "lookup"],
    discovery: {
      bodyType: "json",
      input: { name: "Agent402", candidates: ["https://agent402.tools"] },
      inputSchema: {
        properties: {
          name: { type: "string", minLength: 1, maxLength: MAX.nameMaxChars, description: "Business name, e.g. Seaside Inn" },
          city: { type: "string", maxLength: MAX.placeMaxChars, description: "City or town (optional, raises confidence when the page names it)" },
          region: { type: "string", maxLength: MAX.placeMaxChars, description: "State, province or region (optional)" },
          country: { type: "string", maxLength: MAX.placeMaxChars, description: "Country (optional, added to the search)" },
          candidates: { type: "array", maxItems: MAX.maxCandidates, items: { type: "string" }, description: `Up to ${MAX.maxCandidates} URLs to judge instead of searching` },
        },
        required: ["name"],
      },
      output: {
        example: {
          query: { name: "Agent402" },
          mode: "candidates",
          site: "https://agent402.tools/",
          confidence: "high",
          reasons: ["the page's structured name matches", "the domain spells the name"],
          candidates: [
            { url: "https://agent402.tools/", finalUrl: "https://agent402.tools/", status: "ok", score: 60, redirectsToOtherBusiness: false, matched: { name: true, location: null }, pageName: "Agent402", listing: null, otherBusiness: null, nameMatch: "full", locationMatch: "not_asked", reasons: ["the page's structured name matches", "the domain spells the name"], chosen: true },
          ],
          untrustedContent: true,
        },
      },
    },
    validateInput: readOfficialSiteInput,
    handler: (input) => findOfficialSite(input),
  },
];

export const __test = {
  setReadPage(fn) { readPage = typeof fn === "function" ? fn : defaultReadPage; },
  setSearch(fn) { search = typeof fn === "function" ? fn : siteSearchResults; },
  readStatus,
};

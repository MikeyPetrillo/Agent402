// What a credits pack, or a balance, buys: counted from the live catalog's
// list prices, never typed. /credits (each pack's lines and the "What will your
// agent do?" picker), /credits/account (a balance as calls left), /api/pricing,
// llms.txt and the connector's payment.info all read this module, so a price
// change moves every surface together.
//
// THE RULE for a job's representative tool: each job below names its
// candidates in order, the job's lead tool first (the hosted connector's
// flagship where there is one: weather.current, pdf.markdown, macro.series,
// audio.transcribe; otherwise the catalog's lead tool for the task). The first
// candidate that is in the catalog this server lists (a tool its switch has off,
// the stock tools without a stock provider, the Kalshi or RugCheck tools, is not
// in it), that this server is configured to serve (setCoverageReadiness: a
// model-backed tool needs its provider key), that a credits key pays for (not
// wallet-identity-bound, not a route that buys from an outside seller) and that
// has one fixed list price (no per-request quote) represents the job. A job with
// no such candidate is left out everywhere (the pack lines, the picker, the
// agent surfaces), never guessed.
import { isIdentityBoundRoute } from "./payments.js";
import { paysThirdParty } from "./third-party-routes.js";
import { sellablePacks } from "./credits.js";

export const COVERAGE_JOBS = Object.freeze([
  { id: "weather", label: "Weather", noun: "weather checks", slugs: ["weather-current", "weather-forecast"] },
  { id: "pages", label: "Reading web pages", noun: "page reads", slugs: ["extract", "render"] },
  { id: "pdfs", label: "PDFs", noun: "PDF conversions", slugs: ["pdf-to-markdown", "pdf"] },
  { id: "crypto", label: "Crypto prices", noun: "crypto price checks", slugs: ["crypto-price"] },
  { id: "fx", label: "Exchange rates", noun: "currency conversions", slugs: ["fx-rate"] },
  { id: "macro", label: "US economic series", noun: "economic series reads", slugs: ["us-macro-series"] },
  { id: "images", label: "Images (model-backed)", noun: "generated images", slugs: ["image-gen"] },
  { id: "speech", label: "Speech to text (model-backed)", noun: "transcriptions", slugs: ["transcribe"] },
].map((j) => Object.freeze({ ...j, slugs: Object.freeze([...j.slugs]) })));
// Whether this server is configured to serve a slug (its provider key is set).
// server.js registers its reading at boot; unregistered, every listed tool is.
let readiness = () => true;
export function setCoverageReadiness(fn) { readiness = typeof fn === "function" ? fn : () => true; }
/** Whether this server is configured to serve a slug. */
export const coverageReady = (slug) => { try { return readiness(slug) !== false; } catch { return false; } };
/** The jobs a pack's own lines name (the rest are the picker's). */
export const PACK_LINE_JOBS = Object.freeze(["weather", "pages", "pdfs"]);
/** The picker's paces: calls a day across the jobs picked. */
export const PACES = Object.freeze([
  { id: "few", label: "A few a day", perDay: 5 },
  { id: "dozens", label: "Dozens a day", perDay: 40 },
  { id: "hundreds", label: "Hundreds a day", perDay: 300 },
].map(Object.freeze));
export const DEFAULT_PACE = "dozens";
/** A pack is recommended when it lasts at least this many days at the pace. */
export const LAST_AT_LEAST_DAYS = 30;

/** A catalog entry's fixed list price in USD, or null (no price, or quoted per request). */
export function fixedPriceUsd(def) {
  if (!def || typeof def !== "object") return null;
  if (typeof def.quote === "function" || typeof def.tierQuote === "function") return null;
  const n = Number(String(def.price ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}
/** Whether a credits key pays for this entry: the two readings the credits gate refuses on. */
export const creditsPay = (def) => Boolean(def) && !def.identityBound && !isIdentityBoundRoute(def) && !paysThirdParty(def);

// The catalog by slug (one pass; the catalog holds a few hundred entries).
// The representatives are kept per catalog object and read again only when a
// candidate's price changes (the signature), so a repricing shows at once.
function slugIndex(catalog) {
  const map = new Map();
  if (!catalog || typeof catalog !== "object") return map;
  for (const def of Object.values(catalog)) if (def?.slug && !map.has(def.slug)) map.set(def.slug, def);
  return map;
}
const repCache = new WeakMap();
/** Each job's representative tool: [{ id, label, noun, slug, name, priceUsd }]. */
export function coverageJobs(catalog) {
  const idx = slugIndex(catalog);
  const sig = COVERAGE_JOBS.map((j) => j.slugs.map((s) => `${s}=${idx.get(s)?.price ?? ""}:${coverageReady(s) ? 1 : 0}`).join(",")).join(";");
  const hit = catalog && typeof catalog === "object" ? repCache.get(catalog) : null;
  if (hit && hit.sig === sig) return hit.jobs;
  const jobs = [];
  for (const j of COVERAGE_JOBS) {
    for (const slug of j.slugs) {
      const def = idx.get(slug);
      const priceUsd = fixedPriceUsd(def);
      if (!def || priceUsd == null || !creditsPay(def) || !coverageReady(slug)) continue;
      jobs.push(Object.freeze({ id: j.id, label: j.label, noun: j.noun, slug, name: def.name || slug, priceUsd }));
      break;
    }
  }
  const out = Object.freeze(jobs);
  if (catalog && typeof catalog === "object") repCache.set(catalog, { sig, jobs: out });
  return out;
}

/** About how many calls `usd` buys at `priceUsd`: whole calls, rounded down
 *  to two significant figures from 100 up (333 reads "330"), never up. */
export function aboutCalls(usd, priceUsd) {
  if (!(usd > 0) || !(priceUsd > 0)) return 0;
  const n = Math.floor((Math.round(usd * 1e6) / Math.round(priceUsd * 1e6)) + 1e-9);
  if (n < 100) return n;
  const step = 10 ** (String(n).length - 2);
  return Math.floor(n / step) * step;
}
export const fmtCount = (n) => Number(n).toLocaleString("en-US");

/** A pack's lines: [{ id, noun, slug, calls }] for the pack-line jobs. */
export function packCoverage(catalog, usd, ids = PACK_LINE_JOBS) {
  return coverageJobs(catalog).filter((j) => ids.includes(j.id)).map((j) => ({ id: j.id, noun: j.noun, slug: j.slug, priceUsd: j.priceUsd, calls: aboutCalls(usd, j.priceUsd) })).filter((l) => l.calls > 0);
}
/** "about 500 weather checks, 1,000 page reads or 330 PDF conversions". */
export function coverageSentence(lines) {
  const parts = lines.map((l) => `${fmtCount(l.calls)} ${l.noun}`);
  if (!parts.length) return "";
  return `about ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} or ${parts[parts.length - 1]}` : parts[0]}`;
}
/** The pack lines an agent reads (/api/pricing, payment.info, llms.txt). */
export function packCoverageFor(catalog, packs) {
  return packs.map(({ id, usd }) => {
    const lines = packCoverage(catalog, usd, COVERAGE_JOBS.map((j) => j.id));
    return { pack: id, priceUsd: usd, covers: coverageSentence(lines), calls: lines.map((l) => ({ job: l.id, slug: l.slug, calls: l.calls })) };
  });
}

/** The packs on offer, each with what it covers: the lines /api/pricing, the
 *  connector's payment.info and llms.txt carry, so an agent can advise its owner. */
export const offeredPackCoverage = (catalog) => packCoverageFor(catalog, Object.entries(sellablePacks()).map(([id, p]) => ({ id, usd: p.cents / 100 })));
/** One line per pack: "$5: about 2,500 weather checks, ...". */
export const packCoverageLines = (catalog) => offeredPackCoverage(catalog).filter((c) => c.covers).map((c) => `$${c.priceUsd}: ${c.covers}`);

// ---- the picker -------------------------------------------------------------
/** The picker's choice from a query string ({ jobs, pace }): only known ids. */
export function readPick(query = {}) {
  const raw = query?.jobs;
  const list = (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).slice(0, 20).map((x) => String(x));
  const known = new Set(COVERAGE_JOBS.map((j) => j.id));
  const jobs = [...new Set(list.filter((x) => known.has(x)))];
  const pace = PACES.some((p) => p.id === String(query?.pace ?? "")) ? String(query.pace) : null;
  return { jobs, pace, asked: jobs.length > 0 || pace != null };
}
/** How long a pack lasts, in words: "about 9 days", "about 5 weeks", "about 4 months", "over a year". */
export function lastsWords(days) {
  if (!(days > 0)) return "";
  if (days < 1) return "less than a day";
  if (days < 14) { const d = Math.floor(days); return `about ${d} day${d === 1 ? "" : "s"}`; }
  if (days < 60) return `about ${Math.floor(days / 7)} weeks`;
  if (days < 365) return `about ${Math.floor(days / 30)} months`;
  return "over a year";
}
/**
 * The pack for a pick: the calls a day at the pace are spread evenly over the
 * jobs picked (every job when none is), priced at each job's representative
 * tool; the smallest pack on offer that lasts LAST_AT_LEAST_DAYS is
 * recommended (`fits` true), else the largest (`fits` false: worded as the
 * largest pack, never as a fit). Jobs asked for of which none is offered here
 * answer `{ unoffered: true }` (said in the page, never every job's answer).
 * packs: [{ id, label, usd }], smallest first.
 * assets/js/credits.js computes the same in the browser (scripts/test-credits-coverage.js).
 */
export function recommendPack(catalog, packs, { jobs = [], pace = DEFAULT_PACE } = {}) {
  const all = coverageJobs(catalog);
  const picked = all.filter((j) => jobs.includes(j.id));
  if (jobs.length && !picked.length) return { unoffered: true };
  const use = picked.length ? picked : all;
  const p = PACES.find((x) => x.id === pace) || PACES.find((x) => x.id === DEFAULT_PACE);
  if (!use.length || !packs.length) return null;
  const meanUsd = use.reduce((a, j) => a + j.priceUsd, 0) / use.length;
  const dailyUsd = p.perDay * meanUsd;
  const fit = packs.find((k) => k.usd / dailyUsd >= LAST_AT_LEAST_DAYS);
  const pick = fit || packs[packs.length - 1];
  const days = pick.usd / dailyUsd;
  return { pack: pick.id, label: pick.label, usd: pick.usd, pace: p.id, perDay: p.perDay, jobs: use.map((j) => j.id), dailyUsd, days, lasts: lastsWords(days), fits: !!fit };
}
/** The picker's answer as the text before the pack's link, the link's text
 *  and the text after it (no link: `link` empty). assets/js/credits.js words
 *  it the same (scripts/test-credits-coverage.js). */
export function recommendParts(r) {
  if (!r) return null;
  if (r.unoffered) return { lead: "None of the jobs asked for is offered here now, so no pack is suggested.", link: "", tail: "" };
  if (r.fits) return { lead: "The ", link: `$${r.usd} pack`, tail: ` fits: at about ${r.perDay} calls a day it lasts ${r.lasts}.` };
  return { lead: "The largest pack, ", link: `$${r.usd}`, tail: `, lasts ${r.lasts} at about ${r.perDay} calls a day; add to the balance from its balance page as it runs low.` };
}
/** The picker's answer in words. */
export const recommendSentence = (r) => { const p = recommendParts(r); return p ? `${p.lead}${p.link}${p.tail}` : ""; };

// ---- a balance as calls left ---------------------------------------------------
/**
 * A balance in calls: by the tools this key used most (up to three by call
 * count, each still served, credits-paid and at a fixed price), at their
 * call-weighted price; with no such use yet, the pack lines' jobs.
 * byTool: { slug: { n } } or [{ tool, calls }].
 */
export function callsLeft(catalog, balanceUsd, byTool) {
  if (!(balanceUsd > 0)) return null;
  const idx = slugIndex(catalog);
  const rows = Array.isArray(byTool) ? byTool.map((r) => [r?.tool, Number(r?.calls) || 0]) : Object.entries(byTool || {}).map(([s, v]) => [s, Number(v?.n) || 0]);
  const used = rows.filter(([s, n]) => typeof s === "string" && n > 0)
    .map(([slug, n]) => ({ slug, n, priceUsd: fixedPriceUsd(idx.get(slug)), def: idx.get(slug) }))
    .filter((r) => r.priceUsd != null && creditsPay(r.def))
    .sort((a, b) => b.n - a.n || a.slug.localeCompare(b.slug)).slice(0, 3);
  if (used.length) {
    const total = used.reduce((a, r) => a + r.n, 0);
    const priceUsd = used.reduce((a, r) => a + r.priceUsd * r.n, 0) / total;
    const calls = aboutCalls(balanceUsd, priceUsd);
    return { basis: "usage", tools: used.map((r) => r.slug), calls, text: `About ${fmtCount(calls)} calls of the tools this key has used most (${used.map((r) => r.def.name || r.slug).join(", ")})` };
  }
  const lines = packCoverage(catalog, balanceUsd);
  if (!lines.length) return null;
  return { basis: "representative", tools: lines.map((l) => l.slug), calls: null, text: `About ${coverageSentence(lines).replace(/^about /, "")}` };
}

// Skill runner — bundled execution of skill packs.
//
// Each pack registers a POST /api/skill/<slug> endpoint at a single bundled
// price (see PACK_PRICES below). The handler orchestrates the pack's tool
// calls in-process and returns a partial-success envelope:
//
//   {
//     pack: <slug>,
//     args: { ...packArgs },
//     steps: [ { slug, ok, result|error, statusCode } ],
//     summary: "N/M steps succeeded"
//   }
//
// Partial-success: any step can fail without aborting the bundle. The top-level
// response is always 200 with a per-step success flag. The agent gets every
// step that succeeded for one x402 payment instead of paying per-tool today.
//
// Modes:
//   "fanout" — every step's input is derived from the pack args only. Runs in
//              parallel (Promise.all).
//   "chain"  — step N's mapInput receives both the pack args and a `prior`
//              dictionary of every previously-completed step's result. Runs
//              sequentially.
//
// Pricing tiers (see audit-packs.mjs findings):
//   premium  ($0.65–$1.50)  paid-upstream heavy (Alchemy/EDGAR/FRED/Brave)
//   standard ($0.06–$0.30)  network/render mix
//   light    ($0.05 floor)  pure-CPU bundles, PoW-eligible
//
import { pushAll } from "../spread-safe.js";
import { SKILL_PACKS, PACK_PRICES, STOCK_TRIMMED_PACK_SLUGS, packServedInFull } from "../skills.js";
import { STOCK_SLUGS, stockDataEnabled } from "./stock-provider.js";
import { packAttributions, withAttributions } from "../data-attribution.js";
import { safeFetch } from "./fetch-guard.js";
import { photosFor, photoQuestion, rememberPageHtml, roomTypesAnswer, hasRoomRows, ROOM_TYPES_VISION_MODEL } from "./room-rows.js";
import { politeTurnFor } from "./polite-hosts.js";
import { blockedReasonOf, pageUrlOf } from "../page-status.js";
import { roomTypesBatchDef, roomTypesBatchListed, listsPages, ROOM_TYPES_BATCH_SLUG, ROOM_TYPES_BATCH_ROUTE, ROOM_TYPES_BATCH_POINTER } from "./room-types-multi.js";
import { assertRobotsAllow } from "./robots-gate.js";
import { capturePostHogPackStep } from "../posthog.js";
import { callerInputError } from "../caller-input-errors.js";
import { runAsCallerOf } from "../dispatch-caller.js";
import { withoutChargeClaim, notChargedHere, runAsStep } from "../not-charged.js";
import { redactSecrets, FAULT_TEXT_SCAN_MAX } from "./redact.js";
import { stepErrorText } from "./step-error-text.js";
import { PACK_STEP_ERROR_CHARS } from "../tool-error-fields.js";
import { registerPackSteps, inheritedDefFields } from "../pack-step-guards.js";
import { isLongRunningSlug } from "../composite-spend-guard.js";
import { launchPackAnswer, launchPackUrl } from "./launch-pack.js";
import { readNoText } from "./no-text-option.js";
import { CG_API_HOSTS } from "./coingecko-endpoint.js";
import { X402_READ_HOSTS } from "./rpc-read-hosts.js";

import { innerTool } from "../inner-tool.js";
// Cap for the media-pipeline URL→base64 bridge below. Must route through
// safeFetch (SSRF guard + size cap), never raw fetch — the URL is caller-supplied.
const MAX_FETCH_BASE64_BYTES = 25 * 1024 * 1024;

// Annualized realized volatility from a stock-history bar series: stddev of
// daily log returns x sqrt(252). Used by the options pack to give
// black-scholes a sigma grounded in the stock's own recent history rather
// than a hardcoded guess. Throws (-> clean per-step partial failure) rather
// than returning NaN, because a NaN sigma produces a confident-looking
// option price that is meaningless.
function realizedVolatility(bars) {
  const closes = (Array.isArray(bars) ? bars : [])
    .map((b) => Number(b?.close))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (closes.length < 20) {
    throw Object.assign(
      new Error(`not enough price history to estimate volatility (need 20 closes, got ${closes.length})`),
      { statusCode: 422 }
    );
  }
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  const vol = Math.sqrt(variance) * Math.sqrt(252);
  if (!Number.isFinite(vol) || vol <= 0) {
    throw Object.assign(new Error("could not compute a usable volatility from the price history"), { statusCode: 422 });
  }
  return Math.round(vol * 10000) / 10000;
}

// The UTC calendar day `days` from now, YYYY-MM-DD: a date window that moves
// with the call, so a published example never ages out of the source's range.
function utcDayFromNow(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

// A prior step's number, or a clean failure naming what was missing. Chained
// steps that silently coerce a missing input to NaN produce a plausible-looking
// answer built on nothing, which is worse than a failed step.
function requireNumber(value, what) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw Object.assign(new Error(`${what} was not available from the previous step`), { statusCode: 424 });
  }
  return n;
}

// Default fallback mapper: tries to match pack args to tool input schema keys
// using common synonyms. Useful for fanout packs where one pack arg (domain,
// url, ticker, coin) maps cleanly to each tool's input.
//
// Returns a possibly-incomplete input object — if a required tool field isn't
// matchable, the tool will surface a 400 which becomes a partial-failure step
// in the envelope. That's intentional: surface the gap rather than guess.
export function defaultMapInput(args, tool) {
  const schema = tool?.discovery?.inputSchema?.properties || {};
  const out = {};
  for (const key of Object.keys(schema)) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  // Synonyms — only fill when the schema actually exposes the key.
  if (args.domain) {
    if ("name" in schema && out.name === undefined) out.name = args.domain;
    if ("host" in schema && out.host === undefined) out.host = args.domain;
    if ("url" in schema && out.url === undefined) out.url = `https://${args.domain}`;
  }
  if (args.url) {
    if ("target" in schema && out.target === undefined) out.target = args.url;
  }
  if (args.ticker) {
    if ("symbol" in schema && out.symbol === undefined) out.symbol = args.ticker;
  }
  return out;
}

// ──────────────────────────────────────────────────────────────────────────
// Pricing registry. Derived from the audit-packs.mjs finding (sum-of-tools
// per pack) × tier multiplier:
//   premium 8x (paid-upstream heavy)
//   standard 5x (network/render mix)
//   light $0.05 floor (pure-CPU, PoW-eligible — all underlying tools wallet-free)
// Round to clean USD-cent values.
// ──────────────────────────────────────────────────────────────────────────
// PACK_PRICES moved to src/skills.js so the pack data and its PRICE live in
// one module. rankSkillPacks() needs the price to tell a buyer what the
// one-call purchase costs, and skills.js cannot import from tools/ without a
// cycle (this file already imports SKILL_PACKS from there). Re-exported here
// because ledger-home.js imports it from this path.
export { PACK_PRICES };

// ──────────────────────────────────────────────────────────────────────────
// Parsers for natural-language pack args.
//
// The loan-comparison pack accepts a free-form string like "$300,000 at 6.5%
// for 30 years" from the prompt, the underlying finance-math tools take
// structured numeric inputs. parseLoanString pulls dollars/percent/years out
// of the string with regex. Any field they can't extract returns NaN and surfaces as
// a clean per-step partial-failure in the envelope (the tool will reject
// NaN with a 400); the agent learns which field the parser missed.
// ──────────────────────────────────────────────────────────────────────────

// Free-text inputs are read from their first MAX_SCENARIO_CHARS characters,
// every digit run in the patterns below is bounded, and a year count above
// MAX_SCENARIO_YEARS reads as unparsed (NaN), since the year count sizes the
// cashflow arrays the chain builds.
const MAX_SCENARIO_CHARS = 500;
const MAX_SCENARIO_YEARS = 100;
const _scenario = (s) => String(s ?? "").slice(0, MAX_SCENARIO_CHARS);
const _years = (n) => (Number.isFinite(n) && n > MAX_SCENARIO_YEARS ? NaN : n);
const DOLLARS_RE = /\$\s*(\d[\d,]{0,24}(?:\.\d{1,10})?)/;
const YEARS_RE = /(?<![\d.])(\d{1,15}(?:\.\d{1,10})?)\s*y(?:ea)?r/i;

function _firstNumber(re, s) {
  const m = _scenario(s).match(re);
  return m ? Number(m[1].replace(/,/g, "")) : NaN;
}

// "$300,000 at 6.5% for 30 years" → { principal, annualRate, termYears }
function parseLoanString(s) {
  return {
    principal: _firstNumber(DOLLARS_RE, s),
    annualRate: _firstNumber(/(?<![\d.])(\d{1,15}(?:\.\d{1,10})?)\s*%/, s) / 100,
    termYears: _years(_firstNumber(YEARS_RE, s)),
  };
}

// ──────────────────────────────────────────────────────────────────────────
// trip-planner: one run for every stop the call lists.
// ──────────────────────────────────────────────────────────────────────────
/** The most stops one call plans: two paid-upstream reads each, inside the pack's price. */
export const TRIP_MAX_STOPS = 6;
const TRIP_ROAD_FACTOR = 1.3, TRIP_KPH = 80, TRIP_BUFFER_HOURS = 0.5;
const FORECAST_DAYS_MAX = 16;
/** The stops, in order: split on semicolons or line breaks when there is one
 *  (so a stop may carry a comma, "Lyon, France"), else on commas. */
export function tripStops(a) {
  const text = String(a?.stops ?? "");
  const stops = text.split(/[;\n]/.test(text) ? /[;\n]/ : ",").map((x) => x.trim()).filter(Boolean);
  const bad = (m) => Object.assign(new Error(m), { statusCode: 400 });
  if (!stops.length) throw bad(`"stops" must list the places in order, separated by commas or semicolons, for example "Boston MA, Albany NY"`);
  if (stops.length > TRIP_MAX_STOPS) throw bad(`"stops" lists ${stops.length} places and one call plans at most ${TRIP_MAX_STOPS}. Split the trip, starting the next call at the last stop of this one`);
  return stops;
}
// The first run of a tool keeps its own key; the next are numbered by stop or leg.
const nth = (slug, i) => (i === 0 ? slug : `${slug}-${i + 1}`);
const tripStep = (slug, i, mapInput) => ({ slug, ...(i ? { as: nth(slug, i) } : {}), mapInput });
// The status each failed step of a chain answered, by its key, for a pack whose
// words depend on why: a Symbol key, so no step's output is ever read as it.
const STEP_FAILURES = Symbol("stepFailures");
// True when the lookup of stop i failed on the source's side (a timeout, a 5xx
// after the lookup's own second try), so nothing is known about the place.
const tripLookupFailed = (p, i) => (p[STEP_FAILURES]?.get(nth("place-lookup", i)) ?? 0) >= 500;
const tripPlace = (a, p, i) => {
  const hit = p[nth("place-lookup", i)]?.results?.[0];
  if (!hit && tripLookupFailed(p, i)) throw Object.assign(new Error(`the place lookup did not answer for stop ${i + 1} ("${tripStops(a)[i].slice(0, 60)}"), so nothing is computed for it. The place itself was not checked: send the call again in a minute`), { statusCode: 424 });
  if (!hit) throw Object.assign(new Error(`stop ${i + 1} ("${tripStops(a)[i].slice(0, 60)}") was not found, so nothing is computed for it. Name a city or town, with its state or country`), { statusCode: 424 });
  return hit;
};
// When the trip reaches stop i: the start for the first, the leg's arrival for the rest.
const tripArrival = (a, p, i) => {
  const at = i === 0 ? a.startIso : p[nth("add-time", i - 1)]?.result;
  if (!at) throw Object.assign(new Error(`the arrival at stop ${i + 1} was not available from the previous step`), { statusCode: 424 });
  return at;
};
const legHours = (km) => (km * TRIP_ROAD_FACTOR) / TRIP_KPH + TRIP_BUFFER_HOURS;
const daysAhead = (iso) => Math.floor((Date.parse(`${String(iso).slice(0, 10)}T00:00:00Z`) - Date.parse(`${utcDayFromNow(0)}T00:00:00Z`)) / 86_400_000);
/** The run for `n` stops. Each inner list runs together; the lists in order. */
function tripSteps(n) {
  const stops = Array.from({ length: n }, (_, i) => i), legs = stops.slice(1).map((i) => i - 1);
  return [
    stops.map((i) => tripStep("place-lookup", i, (a) => ({ q: tripStops(a)[i], count: 1 }))),
    legs.map((i) => tripStep("geo-distance", i, (a, p) => {
      const from = tripPlace(a, p, i), to = tripPlace(a, p, i + 1);
      return { from: { lat: from.lat, lng: from.lon }, to: { lat: to.lat, lng: to.lon } };
    })),
    // Arrivals chain, so one after another: the last arrival plus this leg's
    // drive (great-circle distance x 1.3 at 80 km/h) and a 30-minute stop.
    ...legs.map((i) => [tripStep("add-time", i, (a, p) => {
      const minutes = Math.round(legHours(requireNumber(p[nth("geo-distance", i)]?.km, `the distance of leg ${i + 1}`)) * 60);
      return { date: tripArrival(a, p, i), duration: `${Math.floor(minutes / 60)}h ${minutes % 60}m` };
    })]),
    stops.map((i) => tripStep("business-days", i, (a, p) => ({ from: utcDayFromNow(0), to: String(tripArrival(a, p, i)).slice(0, 10) }))),
    stops.map((i) => tripStep("time-convert", i, (a, p) => ({ value: tripArrival(a, p, i), tz: tripPlace(a, p, i).timezone || "UTC" }))),
    stops.map((i) => tripStep("weather-daily", i, (a, p) => {
      const hit = tripPlace(a, p, i);
      // Enough days to reach the arrival when the forecast does, else the next three.
      let ahead = null;
      try { ahead = daysAhead(tripArrival(a, p, i)); } catch { ahead = null; }
      return { lat: hit.lat, lon: hit.lon, days: ahead >= 0 && ahead < FORECAST_DAYS_MAX ? Math.min(FORECAST_DAYS_MAX, Math.max(3, ahead + 2)) : 3 };
    })),
  ];
}
const round1 = (n) => Math.round(n * 10) / 10;
/** The itinerary, read from the steps: every stop and every leg, and the totals. */
function tripAnswer(a, p) {
  const names = tripStops(a);
  const stops = names.map((query, i) => {
    const hit = p[nth("place-lookup", i)]?.results?.[0];
    let arrivalUtc = null;
    try { arrivalUtc = hit ? new Date(tripArrival(a, p, i)).toISOString() : null; } catch { arrivalUtc = null; }
    const local = p[nth("time-convert", i)]?.localIso ?? null;
    const date = local ? String(local).slice(0, 10) : arrivalUtc?.slice(0, 10) ?? null;
    const forecast = p[nth("weather-daily", i)]?.days?.find((d) => d.date === date) ?? null;
    return {
      // null: the lookup did not answer, so whether the place exists is not known.
      stop: i + 1, query, found: hit ? true : tripLookupFailed(p, i) ? null : false,
      ...(!hit && tripLookupFailed(p, i) ? { lookupNote: "The place lookup did not answer, so this stop was not checked. Send the call again in a minute." } : {}),
      ...(hit ? { name: hit.name, region: hit.region ?? null, country: hit.country ?? null, lat: hit.lat, lon: hit.lon, timezone: hit.timezone ?? null } : {}),
      arrivalUtc, arrivalLocal: local, businessDaysUntil: p[nth("business-days", i)]?.businessDays ?? null,
      weekend: date ? [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()) : null,
      forecast,
      ...(hit && !forecast && p[nth("weather-daily", i)] ? { forecastNote: `The arrival date is outside the ${FORECAST_DAYS_MAX}-day forecast; the next days at this stop are in its weather-daily step.` } : {}),
    };
  });
  const legs = names.slice(1).map((_, i) => {
    const d = p[nth("geo-distance", i)];
    const km = Number.isFinite(d?.km) ? d.km : null;
    return { from: names[i], to: names[i + 1], km, miles: d?.miles ?? null, drivingKmEstimate: km == null ? null : round1(km * TRIP_ROAD_FACTOR), hoursEstimate: km == null ? null : round1(legHours(km)) };
  });
  // A total is given only when every leg was measured.
  const whole = legs.every((l) => l.km != null);
  const sum = (k) => (whole ? round1(legs.reduce((n, l) => n + l[k], 0)) : null);
  return { stops, legs, total: { km: sum("km"), drivingKmEstimate: sum("drivingKmEstimate"), hoursEstimate: whole ? round1(legs.reduce((n, l) => n + legHours(l.km), 0)) : null } };
}

// loan-comparison: the five layers for one offer. `key` names the argument,
// `sfx` the second offer's keys.
function loanSteps(key, sfx) {
  const step = (slug, mapInput) => ({ slug, ...(sfx ? { as: `${slug}${sfx}` } : {}), mapInput });
  // The payment stream: the principal in, one payment out per month.
  const stream = (a, p) => {
    const { principal, termYears } = parseLoanString(a[key]);
    const payment = Number(p[`loan-payment${sfx}`]?.payment) || 0;
    const periods = Math.round((termYears || 0) * 12);
    const cashflows = [principal];
    for (let i = 0; i < periods; i++) cashflows.push(-payment);
    return cashflows;
  };
  return [
    step("loan-payment", (a) => parseLoanString(a[key])),
    step("amortization", (a) => ({ ...parseLoanString(a[key]), maxRows: 12 })),
    // What the offer's principal would grow to at 7% over its own term.
    step("compound-interest", (a) => {
      const { principal, termYears } = parseLoanString(a[key]);
      return { principal, annualRate: 0.07, years: termYears, compoundingPerYear: 12 };
    }),
    // NPV of the full payment stream at 5% a year. The stream is monthly and
    // the tool discounts per period, so it gets the monthly rate.
    step("npv", (a, p) => ({ cashflows: stream(a, p), discountRate: 0.05 / 12 })),
    // IRR of the same stream, per month: a twelfth of the stated rate, for a plain fixed loan.
    step("irr", (a, p) => ({ cashflows: stream(a, p) })),
  ];
}
/** Both offers side by side, and which is lower on each measure. */
function loanAnswer(a, p) {
  const of = (key, sfx) => {
    const pay = p[`loan-payment${sfx}`], rows = p[`amortization${sfx}`]?.schedule;
    return { offer: String(a[key] ?? ""), monthlyPayment: pay?.payment ?? null, totalPaid: pay?.totalPaid ?? null, totalInterest: pay?.totalInterest ?? null, balanceAfterYear1: rows?.length === 12 ? rows[11].balance ?? null : null, npvAt5Percent: p[`npv${sfx}`]?.npv ?? null,
      // The irr step answers per month; a loan's rate is quoted per year, twelve times that.
      effectiveRate: Number.isFinite(p[`irr${sfx}`]?.irr) ? Math.round(p[`irr${sfx}`].irr * 12 * 1e5) / 1e5 : null };
  };
  const loanA = of("loanA", ""), loanB = of("loanB", "-b");
  const lower = (k, better = (x, y) => x < y) => (loanA[k] == null || loanB[k] == null ? null : loanA[k] === loanB[k] ? "same" : better(loanA[k], loanB[k]) ? "loanA" : "loanB");
  return { comparison: { loanA, loanB, lowerMonthlyPayment: lower("monthlyPayment"), lowerTotalInterest: lower("totalInterest"), lowerBalanceAfterYear1: lower("balanceAfterYear1"), cheaperAt5Percent: lower("npvAt5Percent", (x, y) => x > y), lowerEffectiveRate: lower("effectiveRate") } };
}

// ──────────────────────────────────────────────────────────────────────────
// Per-pack step configuration.
//
//   { mode: "fanout"|"chain", steps: [ { slug, mapInput(args, prior) → input } ] }
//
// Every live SKILL_PACKS slug has an entry (test-skill-pack-steps requires
// it); a pack with no entry is refused by getStepConfig's caller.
// ──────────────────────────────────────────────────────────────────────────
// stock-history is priced per session now and takes `days`, not the old
// range vocabulary. Every pack here used to pass range: "1y" / "2y" / "3mo",
// which the handler silently ignored - so a pack promising a year of closes
// and computing a year-over-year return from them would have been served 30
// sessions and produced a confident wrong number. Translate here, once, and
// cap at the 250 sessions the licensed window actually serves.
const HISTORY_SESSIONS = { "1d": 1, "5d": 5, "1mo": 21, "3mo": 63, "6mo": 126, ytd: 180, "1y": 250, "2y": 250, "5y": 250, "10y": 250, max: 250 };
const sessionsFor = (range, fallback = 250) => HISTORY_SESSIONS[String(range || "").toLowerCase()] ?? fallback;

// trend-analysis's forecast bake-off: the backtested methods and the
// forward-forecast tool for each.
const TREND_METHODS = ["drift", "ses", "holt"];
const TREND_FORECAST_SLUG = { drift: "forecast-naive", ses: "forecast-ses", holt: "forecast-holt" };

// security-audit: how many CT-log subdomains get a DNS lookup and a header
// check. Spread at module load, so they sit above PACK_STEPS too.
export const AUDIT_DNS_SUBDOMAINS = 3;
export const AUDIT_HEADER_SUBDOMAINS = 2;
// Subdomains from the cert-transparency step: the apex itself and wildcards
// excluded (the tool already drops wildcards), shallowest first, then by name.
function auditSubdomains(args, prior) {
  const apex = String(args?.domain || "").trim().toLowerCase();
  const subs = (prior?.["cert-transparency"]?.subdomains ?? [])
    .map((s) => String(s).toLowerCase())
    .filter((s) => s !== apex && !s.startsWith("*.") && s.endsWith(`.${apex}`) && /^[a-z0-9.-]+$/.test(s));
  return [...new Set(subs)].sort((x, y) => x.split(".").length - y.split(".").length || x.localeCompare(y));
}

// A pack reads its sources through its steps' handlers. Where a step's tool
// declares the hosts it reads (a literal `upstreamHosts` in its definition),
// the pack declares them too, as a literal list beside its mode: the union of
// its steps' declared hosts (scripts/test-skill-pack-steps.js holds the two
// equal). A source whose hosts one module names (CoinGecko's, the RPC lanes'
// in src/tools/rpc-read-hosts.js) is spread into the list by that name. A sweep excuses a pack's source-side failure only against a host
// the pack itself declares (scripts/lib/upstream-outage.js packOutageVerdict).
export const PACK_STEPS = {
  // ▼ Example 1: simple fanout. All tools key off one prompt arg (domain).
  // Chain: the certificate transparency log runs first and names the
  // subdomains the DNS and header legs then check (up to
  // AUDIT_DNS_SUBDOMAINS / AUDIT_HEADER_SUBDOMAINS of them, shallowest first).
  // Until 2026-10-02 every leg ran on the apex only while the workflow
  // promised per-subdomain DNS and header checks.
  "security-audit": {
    mode: "chain",
    upstreamHosts: ["crt.sh"],
    steps: [
      { slug: "cert-transparency", mapInput: (a) => ({ domain: a.domain }) },
      { slug: "dns-lookup",        mapInput: (a) => ({ host: a.domain, type: "A" }) },
      { slug: "dns-lookup", as: "dns-lookup-caa", mapInput: (a) => ({ host: a.domain, type: "CAA" }) },
      ...Array.from({ length: AUDIT_DNS_SUBDOMAINS }, (_, i) => ({
        slug: "dns-lookup", as: `dns-lookup-subdomain-${i + 1}`,
        when: (a, p) => !!auditSubdomains(a, p)[i], skipReason: "the certificate log named fewer subdomains",
        mapInput: (a, p) => ({ host: auditSubdomains(a, p)[i], type: "A" }),
      })),
      { slug: "spf-check",         mapInput: (a) => ({ domain: a.domain }) },
      { slug: "dmarc-check",       mapInput: (a) => ({ domain: a.domain }) },
      { slug: "http-headers",      mapInput: (a) => ({ url: `https://${a.domain}` }) },
      ...Array.from({ length: AUDIT_HEADER_SUBDOMAINS }, (_, i) => ({
        slug: "http-headers", as: `http-headers-subdomain-${i + 1}`,
        when: (a, p) => !!auditSubdomains(a, p)[i], skipReason: "the certificate log named fewer subdomains",
        mapInput: (a, p) => ({ url: `https://${auditSubdomains(a, p)[i]}` }),
      })),
      { slug: "tls-cert",          mapInput: (a) => ({ host: a.domain }) },
      { slug: "tech-stack",        mapInput: (a) => ({ url: `https://${a.domain}` }) },
    ],
  },

  // ▼ Example 2: chained workflow. Each step reads prior step's result.
  // Demonstrates: prior['<slug>'].field access, default for missing data.
  "trend-analysis": {
    mode: "chain",
    upstreamHosts: ["api.bls.gov", "markets.newyorkfed.org", "api.fiscaldata.treasury.gov", "home.treasury.gov", "www.federalreserve.gov", "apps.bea.gov"],
    steps: [
      // Equity ticker: fetch OHLCV (range from horizon arg if provided).
      // Yahoo bars come back as [{time,open,high,low,close,volume}].
      { slug: "stock-history", mapInput: (a) => ({ symbol: a.series, days: sessionsFor(a.horizon, 250) }) },
      // Macro indicator: the workflow's own "for a FRED series id" branch,
      // advertised in toolSlugs and never run until 2026-09-02. Runs ONLY
      // when stock-history served nothing (a FRED id is not a ticker), so an
      // equity run does not pay for a leg that cannot apply.
      { slug: "us-macro-series", when: (_a, p) => !((p["stock-history"]?.bars ?? []).length), skipReason: "series was served as an equity ticker by stock-history",
        mapInput: (a) => ({ seriesId: a.series }) },
      // Every downstream step reads the values from whichever fetcher served.
      { slug: "stats-summary",   mapInput: (_a, p) => ({ values: bakeOffValues(p) }) },
      { slug: "moving-average",  mapInput: (_a, p) => ({ values: bakeOffValues(p), window: 20, which: "both" }) },
      { slug: "linear-regression", mapInput: (_a, p) => {
          const v = bakeOffValues(p);
          return { x: v.map((_, i) => i), y: v };
      } },
      { slug: "outliers",        mapInput: (_a, p) => ({ values: bakeOffValues(p) }) },
      // Benchmark (optional `benchmark` arg): fetched like the series, ticker
      // first, FRED id when the ticker fetch served nothing. Stored under its
      // own keys so the main series is never overwritten. Until 2026-10-02 the
      // correlation step passed the series against ITSELF (r = 1 on every run).
      { slug: "stock-history", as: "benchmark-stock", when: (a) => !!benchmarkOf(a), skipReason: "no benchmark was given",
        mapInput: (a) => ({ symbol: benchmarkOf(a), days: sessionsFor(a.horizon, 250) }) },
      { slug: "us-macro-series", as: "benchmark-macro",
        when: (a, p) => !!benchmarkOf(a) && !((p["benchmark-stock"]?.bars ?? []).length), skipReason: "no benchmark was given, or it was served as an equity ticker",
        mapInput: (a) => ({ seriesId: benchmarkOf(a) }) },
      { slug: "correlation", when: (a) => !!benchmarkOf(a), skipReason: "no benchmark was given",
        mapInput: (_a, p) => {
          const [x, y] = alignTails(bakeOffValues(p), seriesValues(p, "benchmark-stock", "benchmark-macro"));
          if (x.length < 3) throw Object.assign(new Error(`need at least 3 paired observations of the series and its benchmark, got ${x.length}`), { statusCode: 424 });
          return { x, y };
      } },
      // The bake-off: backtest drift, SES and Holt on the same holdout, then
      // forecast forward with the lowest-RMSE method and its 95% interval.
      ...TREND_METHODS.map((method) => ({
        slug: "forecast-eval", as: `forecast-eval-${method}`,
        mapInput: (_a, p) => {
          const v = bakeOffValues(p);
          return { values: v, testSize: trendTestSize(v.length), method };
        },
      })),
      ...TREND_METHODS.map((method) => ({
        slug: TREND_FORECAST_SLUG[method],
        when: (_a, p) => trendWinner(p) === method,
        skipReason: "another method had the lower backtest RMSE",
        mapInput: (_a, p) => {
          const v = bakeOffValues(p);
          const horizon = trendForecastHorizon(v.length);
          return method === "drift" ? { values: v, horizon, method: "drift" } : { values: v, horizon };
        },
      })),
    ],
  },

  // Crypto market brief: lightweight 3-tool fanout for a quick market snapshot.
  "market-brief": {
    mode: "fanout",
    upstreamHosts: [...CG_API_HOSTS, "api.hyperliquid.xyz"],
    steps: [
      { slug: "crypto-price",    mapInput: (a) => ({ coins: a.coin, currency: "usd" }) },
      { slug: "crypto-trending", mapInput: () => ({}) },
      { slug: "crypto-global",   mapInput: () => ({ currency: "usd" }) },
    ],
  },

  // Financial analysis: lightweight 3-tool fanout for a quick company snapshot.
  "financial-analysis": {
    mode: "fanout",
    steps: [
      { slug: "stock-quote",         mapInput: (a) => ({ symbol: a.ticker }) },
      { slug: "company-financials",  mapInput: (a) => ({ ticker: a.ticker }) },
      { slug: "stock-history",       mapInput: (a) => ({ symbol: a.ticker }) },
    ],
  },

  // ▼ Example 3: premium fanout. Multiple paid-upstream tools, shared input.
  "financial-research": {
    mode: "fanout",
    upstreamHosts: ["api.bls.gov", "markets.newyorkfed.org", "api.fiscaldata.treasury.gov", "home.treasury.gov", "www.federalreserve.gov", "apps.bea.gov"],
    steps: [
      { slug: "stock-quote",         mapInput: (a) => ({ symbol: a.ticker }) },
      { slug: "stock-history",       mapInput: (a) => ({ symbol: a.ticker, days: sessionsFor("1y") }) },
      { slug: "edgar-filings",       mapInput: (a) => ({ ticker: a.ticker }) },
      { slug: "edgar-company-facts", mapInput: (a) => ({ ticker: a.ticker }) },
      { slug: "edgar-insider-trades", mapInput: (a) => ({ ticker: a.ticker, days: 90 }) },
      // FRED needs an explicit series id - fed funds is the default macro
      // signal. The key is `seriesId`; this sent `series`, so the step 400'd
      // on every call (2 of 2 in 60 days of telemetry).
      { slug: "us-macro-series",         mapInput: () => ({ seriesId: "FEDFUNDS" }) },
    ],
  },

  // ──────────────────────────────────────────────────────────────────────
  // Light tier entries (pure-CPU, PoW-eligible). All fanout — every step
  // derives input from pack args alone (no dependency on prior step output).
  // ──────────────────────────────────────────────────────────────────────

  // Clean up a free-form text blob: stats, entities, redaction, dedupe, sort,
  // keywords, readability. All steps independently consume the same `text`.
  "text-hygiene": {
    mode: "fanout",
    steps: [
      { slug: "text-stats",        mapInput: (a) => ({ text: a.text }) },
      { slug: "redact",            mapInput: (a) => ({ text: a.text }) },
      { slug: "dedupe-lines",      mapInput: (a) => ({ text: a.text }) },
      { slug: "sort-lines",        mapInput: (a) => ({ text: a.text, order: "asc" }) },
      { slug: "extract-entities",  mapInput: (a) => ({ text: a.text }) },
      { slug: "keywords",          mapInput: (a) => ({ text: a.text, limit: 10 }) },
      { slug: "readability",       mapInput: (a) => ({ text: a.text }) },
    ],
  },

  // Throw every common decoder at an unknown blob — whichever one parses wins.
  // Partial-success is doing real work here: jwt-decode/gunzip/etc. fail loudly
  // on the wrong format, but base64/hex/hash always return something useful as
  // a fingerprint. The agent picks the one with a sensible result.
  "decode-blob": {
    mode: "fanout",
    steps: [
      { slug: "jwt-decode",        mapInput: (a) => ({ token: a.blob }) },
      { slug: "gunzip",            mapInput: (a) => ({ input: a.blob, outputFormat: "utf8" }) },
      { slug: "brotli-decompress", mapInput: (a) => ({ input: a.blob, outputFormat: "utf8" }) },
      { slug: "base64",            mapInput: (a) => ({ text: a.blob, mode: "decode" }) },
      { slug: "hex",               mapInput: (a) => ({ text: a.blob, mode: "decode" }) },
      { slug: "json-format",       mapInput: (a) => ({ json: a.blob, indent: 2 }) },
      { slug: "hash",              mapInput: (a) => ({ text: a.blob, algo: "sha256" }) },
    ],
  },

  // Validate the seven prerequisites of a sign-up form: email shape, password
  // entropy, a freshly minted user UUID, a URL slug, a salted password hash,
  // an email fingerprint, and a TOTP check. Catches weak passwords, malformed
  // emails, and bad TOTP codes in one pass.
  "user-onboarding": {
    mode: "fanout",
    steps: [
      { slug: "email-validate",    mapInput: (a) => ({ email: a.email }) },
      { slug: "password-strength", mapInput: (a) => ({ password: a.password }) },
      { slug: "uuid",              mapInput: ()  => ({ version: "7", count: "1" }) },
      { slug: "slugify",           mapInput: (a) => ({ text: a.displayName }) },
      // password tool generates; we use `hash` to derive a deterministic stored
      // representation of the *submitted* password instead. Real systems should
      // also salt; this is a fingerprint for change-detection, not auth storage.
      { slug: "password",          mapInput: ()  => ({ length: "32", symbols: "true", count: "1" }) },
      { slug: "hash",              mapInput: (a) => ({ text: a.password, algo: "sha256" }) },
      { slug: "totp",              mapInput: (a) => ({ secret: a.totpSecret }) },
    ],
  },

  // Production webhook ingest — distinct job from webhook-debug: that pack
  // diagnoses a failing signature; this one is the hot-path gate that runs on
  // EVERY incoming event. Verify FIRST (per-provider scheme, constant-time
  // compare, replay tolerance for Stripe/Slack), then treat the body as
  // trusted: per-provider envelope schema check (catches API-version drift),
  // sha256 fingerprint of the raw bytes (dedup key for at-least-once
  // redeliveries / Idempotency-Key reuse), event-time normalization to
  // UTC + epoch, and PII redaction before the event is logged. Chain mode so
  // the envelope reads top-to-bottom as the ingest pipeline — the verify
  // verdict rides in steps[0] and the agent gates on it.
  "webhook-intake": {
    mode: "chain",
    steps: [
      { slug: "webhook-verify", mapInput: (a) => {
          const input = { provider: a.provider, payload: a.rawBody, secret: a.secret, signature: a.signature };
          if (a.timestamp !== undefined && a.timestamp !== null && a.timestamp !== "") input.timestamp = a.timestamp;
          return input;
      } },
      // Minimal per-provider envelope schemas — enough to catch top-level
      // API-version drift without pinning event-specific shapes. Swap in an
      // event-type-specific schema in your own integration.
      { slug: "json-validate", mapInput: (a) => {
          let data = {};
          try { data = JSON.parse(a.rawBody); } catch {}
          const envelopes = {
            github:  { type: "object", required: ["repository"], properties: { repository: { type: "object" }, ref: { type: "string" } } },
            stripe:  { type: "object", required: ["id", "type", "created"], properties: { id: { type: "string" }, type: { type: "string" }, created: { type: "integer" } } },
            shopify: { type: "object", required: ["id"], properties: {} },
            slack:   { type: "object", required: ["type"], properties: { type: { type: "string" }, event_time: { type: "integer" } } },
          };
          const schema = envelopes[String(a.provider || "").trim().toLowerCase()] || { type: "object" };
          return { data, schema };
      } },
      // sha256 of the RAW bytes = the event's content fingerprint. Providers
      // redeliver on timeout (at-least-once delivery) — dedup on this hash or
      // reuse it as the Idempotency-Key for downstream calls. Safe to log even
      // for rejected events: it reveals nothing about the payload.
      { slug: "hash", mapInput: (a) => ({ text: a.rawBody, algo: "sha256" }) },
      // Normalize the event timestamp. Field name varies by provider: Stripe
      // created / Slack event_time (epoch s), Shopify created_at (RFC 3339),
      // GitHub head_commit.timestamp (ISO). Falls back to "now" so a payload
      // without a recognizable clock field doesn't fail the step.
      { slug: "time-convert", mapInput: (a) => {
          let b = {};
          try { b = JSON.parse(a.rawBody) || {}; } catch {}
          const when = b.created ?? b.event_time ?? b.created_at ?? b.head_commit?.timestamp ?? "now";
          return { value: when };
      } },
      // Redact-before-log: the redacted string is the only version that may
      // touch the log pipeline.
      { slug: "redact", mapInput: (a) => ({ text: a.rawBody }) },
    ],
  },

  // Multi-stop trip (tripSteps below): every stop is looked up, dated and
  // forecast, and every leg between two stops measured. `steps` names the
  // tools; `stepsFor` is the run for the stops this call lists.
  // `sometimes` names the tools a run can leave out: a trip of one stop has
  // no leg, so it measures no distance and adds no drive time.
  "trip-planner": { mode: "chain", steps: tripSteps(2).flat(), stepsFor: (a) => tripSteps(tripStops(a).length), sometimes: ["geo-distance", "add-time"], finish: tripAnswer },

  // Loan comparison: the same five layers on each of the two offers, then both
  // side by side (loanAnswer). Pure math, no upstream.
  // Parses "$300,000 at 6.5% for 30 years" -> {principal, annualRate, termYears}.
  "loan-comparison": { mode: "chain", steps: [...loanSteps("loanA", ""), ...loanSteps("loanB", "-b")], finish: loanAnswer },

  // ──────────────────────────────────────────────────────────────────────
  // Standard-tier network/render packs — all egress-heavy, wallet-only.
  // ──────────────────────────────────────────────────────────────────────

  // End-to-end DNS health: records, multi-resolver propagation, ASN, WHOIS,
  // HTTP reachability, robots policy. Keyed off a bare domain.
  "dns-network-ops": {
    mode: "chain",
    steps: [
      { slug: "dns-lookup",       mapInput: (a) => ({ host: a.domain, type: "A" }) },
      { slug: "dns-propagation",  mapInput: (a) => ({ host: a.domain, type: "A" }) },
      { slug: "asn-info",         mapInput: (a) => ({ host: a.domain }) },
      { slug: "whois",            mapInput: (a) => ({ domain: a.domain }) },
      { slug: "http-check",       mapInput: (a) => ({ url: `https://${a.domain}` }) },
      { slug: "robots-check",     mapInput: (a) => ({ url: `https://${a.domain}`, userAgent: "*" }) },
    ],
  },

  // Fraud reputation workup: domain age (whois) → cert history (CT) → live
  // cert → hosting (ASN) → DNS topology (MX) → tech-stack fingerprint →
  // page-content red-flag scan.
  "fraud-signals": {
    mode: "chain",
    upstreamHosts: ["crt.sh"],
    steps: [
      { slug: "whois",             mapInput: (a) => ({ domain: a.domain }) },
      { slug: "cert-transparency", mapInput: (a) => ({ domain: a.domain }) },
      { slug: "tls-cert",          mapInput: (a) => ({ host: a.domain }) },
      { slug: "asn-info",          mapInput: (a) => ({ host: a.domain }) },
      // MX records — "business" with no MX is a fraud signal.
      { slug: "dns-lookup",        mapInput: (a) => ({ host: a.domain, type: "MX" }) },
      { slug: "tech-stack",        mapInput: (a) => ({ url: `https://${a.domain}` }) },
      { slug: "extract",           mapInput: (a) => ({ url: `https://${a.domain}` }) },
    ],
  },

  // API recon-before-code: decompose URL → liveness → headers (auth + rate
  // limits) → docs page → spec discovery → JSON inspection. extract returns
  // markdown (not HTML) so html-links scans markdown (count:0 expected; agent
  // re-calls with real HTML). json-format/query use a placeholder so the
  // schema-navigation primitives are exercised on the example.
  "api-investigation": {
    mode: "chain",
    steps: [
      { slug: "url-parse",    mapInput: (a) => ({ url: a.endpoint }) },
      { slug: "http-check",   mapInput: (a) => ({ url: a.endpoint }) },
      { slug: "http-headers", mapInput: (a) => ({ url: a.endpoint }) },
      // Try the canonical docs path: scheme://host/docs.
      { slug: "extract",      mapInput: (a, p) => {
          const u = p["url-parse"];
          const base = u ? `${u.protocol}//${u.hostname}${u.port ? ":" + u.port : ""}` : a.endpoint;
          return { url: `${base}/docs` };
      } },
      // Scan the docs markdown for openapi/swagger hrefs. Markdown bodies
      // don't have <a href> tags so count is usually 0 — agent re-calls
      // html-links with raw HTML from a separate fetch. Still surfaces the
      // empty-result envelope so the agent knows the step ran.
      { slug: "html-links",   mapInput: (_a, p) => ({
          html: String(p["extract"]?.markdown ?? ""),
          filter: "openapi|swagger|schema|\\.json$|\\.yaml$",
          limit: 20,
      }) },
      // Placeholder sample response — the agent passes a real one in a follow-up.
      { slug: "json-format",  mapInput: () => ({ json: '{"data":[],"meta":{"next_cursor":null}}', indent: 2 }) },
      { slug: "json-query",   mapInput: () => ({ json: { data: [], meta: { next_cursor: null } }, path: "meta.next_cursor" }) },
    ],
  },

  // Place situational brief: place-lookup -> US county and state (geo-lookup)
  // -> weather (global) -> US hazards -> recent seismic activity. The two
  // US-only steps are skipped, not failed, for a place outside the US. The
  // pack took an `address` before 2026-11-17; that arg is still read.
  "location-intel": {
    mode: "chain",
    steps: [
      { slug: "place-lookup",     mapInput: (a) => ({ q: a.place ?? a.address, count: 1 }) },
      { slug: "geo-lookup",
        when: (_a, p) => p["place-lookup"]?.results?.[0]?.countryCode === "US",
        skipReason: "the place is outside the United States (this step reads US county and state)",
        mapInput: (_a, p) => {
          const hit = p["place-lookup"]?.results?.[0];
          return { lat: hit.lat, lon: hit.lon };
      } },
      { slug: "weather-daily",    mapInput: (_a, p) => {
          const hit = p["place-lookup"]?.results?.[0];
          return hit ? { lat: hit.lat, lon: hit.lon, days: 3 } : null;
      } },
      // US-only: the state code geo-lookup returned.
      { slug: "weather-alerts",
        when: (_a, p) => p["place-lookup"]?.results?.[0]?.countryCode === "US",
        skipReason: "the place is outside the United States (this step reads US weather alerts)",
        mapInput: (_a, p) => {
          const state = p["geo-lookup"]?.state;
          return state ? { area: state } : null;
      } },
      { slug: "earthquakes",      mapInput: () => ({ period: "week", minMag: "2.5" }) },
    ],
  },

  // URL → card-shaped preview: metadata + readable body + normalized image
  // variants + entity discovery. image-resize/thumbnail take base64 bytes
  // (not URLs) so the chain runs them against a 1×1 placeholder PNG — agents
  // re-call with the real og:image bytes for the actual card.
  "link-preview": {
    mode: "chain",
    steps: [
      { slug: "meta",              mapInput: (a) => ({ url: a.url }) },
      { slug: "extract",           mapInput: (a) => ({ url: a.url }) },
      // 8×8 placeholder PNG (jimp-decodable) — exercises the resize codepath;
      // final card requires fetching og:image bytes and re-calling.
      { slug: "image-resize",      mapInput: () => ({
          image: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAJUlEQVR4AYXBAQEAIAyAMKSSnUxrJ99AtrXPfXxIkCBBggQJEgZ5JwJ01a+JcwAAAABJRU5ErkJggg==",
          width: 1200,
          height: 630,
          format: "png",
      }) },
      { slug: "image-thumbnail",   mapInput: () => ({
          image: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAJUlEQVR4AYXBAQEAIAyAMKSSnUxrJ99AtrXPfXxIkCBBggQJEgZ5JwJ01a+JcwAAAABJRU5ErkJggg==",
          size: 400,
          format: "png",
      }) },
      { slug: "extract-entities", mapInput: (_a, p) => ({ text: String(p["extract"]?.markdown ?? "") }) },
    ],
  },

  // Site pre-flight: DNS → reachability → security headers → cert expiry →
  // robots policy. All keyed off the URL; host derived inline.
  "status-snapshot": {
    mode: "chain",
    steps: [
      { slug: "dns-lookup",   mapInput: (a) => {
          let host = a.url;
          try { host = new URL(a.url).hostname; } catch {}
          return { host, type: "A" };
      } },
      { slug: "http-check",   mapInput: (a) => ({ url: a.url }) },
      { slug: "http-headers", mapInput: (a) => ({ url: a.url }) },
      { slug: "tls-cert",     mapInput: (a) => {
          let host = a.url;
          try { host = new URL(a.url).hostname; } catch {}
          return { host };
      } },
      { slug: "robots-check", mapInput: (a) => ({ url: a.url, userAgent: "*" }) },
    ],
  },

  // ──────────────────────────────────────────────────────────────────────
  // Standard-tier content/extraction packs.
  // ──────────────────────────────────────────────────────────────────────

  // Email auth posture: end-to-end deliverability + per-mechanism detail.
  // dkim-lookup needs a selector — read the first found-selector out of
  // the email-deliverability report, or fall back to a common default.
  "email-deliverability": {
    mode: "chain",
    steps: [
      { slug: "spf-check",            mapInput: (a) => ({ domain: a.domain }) },
      { slug: "dmarc-check",          mapInput: (a) => ({ domain: a.domain }) },
      { slug: "email-deliverability", mapInput: (a) => ({ domain: a.domain }) },
      { slug: "dkim-lookup",          mapInput: (a, p) => {
          const sel = p["email-deliverability"]?.dkim?.found?.[0]?.selector || "default";
          return { domain: a.domain, selector: sel };
      } },
      { slug: "email-validate",       mapInput: (a) => ({ email: `postmaster@${a.domain}` }) },
      { slug: "dns-lookup",           mapInput: (a) => ({ host: a.domain, type: "MX" }) },
    ],
  },

  // RAG corpus ingest: take the first URL from the comma/newline list and
  // fanout to extract, meta, pdf-to-markdown, pdf-extract-pages, render, OCR.
  // Tools that don't match the content-type fail cleanly (partial-success).
  "content-extraction": {
    mode: "chain",
    steps: [
      { slug: "extract",          mapInput: (a) => ({ url: firstUrl(a.urls) }) },
      { slug: "meta",             mapInput: (a) => ({ url: firstUrl(a.urls) }) },
      { slug: "pdf-to-markdown",  mapInput: (a) => ({ url: firstUrl(a.urls) }) },
      { slug: "pdf-extract-pages",mapInput: (a) => ({ url: firstUrl(a.urls), pages: "1" }) },
      { slug: "render",           mapInput: (a) => ({ url: firstUrl(a.urls) }) },
      { slug: "image-ocr",        mapInput: (a) => ({ url: firstUrl(a.urls) }) },
    ],
    // One address a call: every reader above is tried on it. An address listed
    // after it is named as not read, never passed over in silence.
    finish: (a) => { const rest = urlsOf(a.urls).slice(1); return { url: firstUrl(a.urls), ...(rest.length ? { notRead: rest.slice(0, 50), note: "One call reads one address, the first listed. Call again for each address in notRead." } : {}) }; },
  },

  // URL → clean markdown decision tree. http-headers triages; the right
  // extractor runs, the others fail cleanly. text-stats reads whichever
  // body landed (extract → pdf-to-markdown → image-ocr in priority order).
  "any-to-markdown": {
    mode: "chain",
    steps: [
      { slug: "http-headers",    mapInput: (a) => ({ url: a.url }) },
      { slug: "extract",         mapInput: (a) => ({ url: a.url }) },
      { slug: "pdf-to-markdown", mapInput: (a) => ({ url: a.url }) },
      { slug: "image-ocr",       mapInput: (a) => ({ url: a.url }) },
      { slug: "html-to-markdown",mapInput: (_a, p) => ({ html: String(p["extract"]?.markdown ?? "") }) },
      { slug: "text-stats",      mapInput: (_a, p) => ({
          text: String(
            p["extract"]?.markdown ??
            p["pdf-to-markdown"]?.markdown ??
            p["image-ocr"]?.text ??
            "",
          ),
      }) },
    ],
  },

  // Scrape a page deterministically. extract → render covers the prose
  // happy path; the html-* tools run against the rendered/extracted body
  // when it's HTML-shaped. Markdown bodies will return empty hits — the
  // agent re-calls html-* against raw HTML it fetches separately.
  "structured-scrape": {
    mode: "chain",
    steps: [
      { slug: "extract",     mapInput: (a) => ({ url: a.url }) },
      { slug: "render",      mapInput: (a) => ({ url: a.url }) },
      { slug: "html-select", mapInput: async (a) => ({
          html: await fetchPageHtml(a.url),
          selector: "h1, h2, .price, [itemprop=\"price\"]",
          limit: 25,
      }) },
      { slug: "html-table",  mapInput: async (a) => ({
          html: await fetchPageHtml(a.url),
          format: "json",
      }) },
      { slug: "html-strip",  mapInput: async (a) => ({
          html: await fetchPageHtml(a.url),
      }) },
      { slug: "html-links",  mapInput: (_a, p) => ({
          html: String(p["render"]?.markdown ?? p["extract"]?.markdown ?? ""),
          limit: 50,
      }) },
      // Advertised in toolSlugs and never run until 2026-09-02.
      { slug: "html-meta",   mapInput: async (a) => ({ html: await fetchPageHtml(a.url) }) },
    ],
  },

  // OpenAPI drift diagnosis. Two specs in, structural diff + lint + surface
  // inventory + required-params + payload validation + security delta out.
  // All pure-CPU openapi-* tools; no egress to the actual API.
  "schema-evolution": {
    mode: "chain",
    steps: [
      { slug: "openapi-diff",             mapInput: (a) => ({ before: a.oldSpec, after: a.newSpec }) },
      { slug: "openapi-lint",             mapInput: (a) => ({ spec: a.newSpec }) },
      { slug: "openapi-extract",          mapInput: (a) => ({ spec: a.newSpec }) },
      { slug: "openapi-required-params",  mapInput: (a, p) => {
          const first = p["openapi-extract"]?.endpoints?.[0];
          return first?.operationId
            ? { spec: a.newSpec, operationId: first.operationId }
            : { spec: a.newSpec, method: first?.method || "get", path: first?.path || "/" };
      } },
      { slug: "openapi-validate-payload", mapInput: (a, p) => {
          const first = p["openapi-extract"]?.endpoints?.[0];
          return {
            spec: a.newSpec,
            payload: {},
            ...(first?.operationId
              ? { operationId: first.operationId }
              : { method: first?.method || "get", path: first?.path || "/" }),
            part: "request",
          };
      } },
      { slug: "openapi-security-summary", mapInput: (a) => ({ spec: a.newSpec }) },
    ],
  },

  // ──────────────────────────────────────────────────────────────────────
  // Premium tier — paid-upstream heavy. All chain-mode so downstream steps
  // can thread off the resolver step (ticker→CIK, theme→first-match CIK,
  // question→first-citation URL).
  // ──────────────────────────────────────────────────────────────────────

  // Canonical US macro dataset. Pure fanout — all 6 tools take {} args.
  // No prompt args; the as-of date is implicit in each tool's response.
  "macro-economics": {
    mode: "fanout",
    upstreamHosts: ["api.bls.gov", "markets.newyorkfed.org", "home.treasury.gov"],
    steps: [
      { slug: "treasury-yield-curve",  mapInput: () => ({}) },
      { slug: "yield-curve-spread",    mapInput: () => ({}) },
      { slug: "cpi-yoy",               mapInput: () => ({}) },
      { slug: "unemployment-rate",     mapInput: () => ({ months: 12 }) },
      { slug: "fed-funds",             mapInput: () => ({ days: 30 }) },
      { slug: "sahm-rule",             mapInput: () => ({}) },
    ],
  },

  // Crypto one-pager. Chain so the final extract step can read a URL out
  // of search-news. crypto-history days=90 picks the deep-dive window the
  // claudePrompt hard-codes; agents can re-call with a different range.
  "crypto-research": {
    mode: "chain",
    upstreamHosts: [...CG_API_HOSTS, "api.hyperliquid.xyz"],
    steps: [
      { slug: "crypto-price",    mapInput: (a) => ({ coins: a.coin, currency: "usd" }) },
      { slug: "crypto-market",   mapInput: () => ({ limit: 10, currency: "usd" }) },
      { slug: "crypto-history",  mapInput: (a) => ({ coin: a.coin, days: "90", currency: "usd" }) },
      { slug: "crypto-trending", mapInput: () => ({}) },
      { slug: "crypto-global",   mapInput: () => ({ currency: "usd" }) },
      { slug: "search-news",     mapInput: (a) => ({ q: `${a.coin} crypto`, count: 5, freshness: "pw" }) },
      { slug: "extract",         mapInput: (_a, p) => {
          const url = p["search-news"]?.results?.[0]?.url;
          if (!url) throw Object.assign(new Error("no news URL to extract"), { statusCode: 422 });
          return { url };
      } },
    ],
  },

  // The observed-demand basket (see PACK_PRICES note): 13 keyless reads, pure fanout,
  // no step depends on another. NO metered-dollar upstream anywhere in this
  // pack - nothing Brave- or OpenAI-backed - so it introduces no CI-spend
  // surface (test-brave-leak derives reachability from toolSlugs and will
  // fail the build if that ever changes).
  "macro-dashboard": {
    mode: "fanout",
    upstreamHosts: [...X402_READ_HOSTS, ...CG_API_HOSTS, "api.bls.gov", "markets.newyorkfed.org", "home.treasury.gov"],
    steps: [
      { slug: "fed-funds",              mapInput: () => ({ days: 30 }) },
      { slug: "cpi-yoy",                mapInput: () => ({}) },
      { slug: "unemployment-rate",      mapInput: () => ({ months: 12 }) },
      { slug: "sahm-rule",              mapInput: () => ({}) },
      { slug: "yield-curve-spread",     mapInput: () => ({}) },
      { slug: "treasury-yield-curve",   mapInput: () => ({}) },
      { slug: "treasury-yield-history", mapInput: () => ({ days: 90 }) },
      { slug: "treasury-debt",          mapInput: () => ({}) },
      { slug: "treasury-avg-rates",     mapInput: () => ({}) },
      { slug: "crypto-market",          mapInput: () => ({ limit: 10, currency: "usd" }) },
      { slug: "crypto-trending",        mapInput: () => ({}) },
      { slug: "crypto-global",          mapInput: () => ({ currency: "usd" }) },
      { slug: "gas-estimate",           mapInput: () => ({ network: "base" }) },
    ],
  },

  // Analyst's EDGAR workflow. Chain: ticker→CIK is the resolver, every
  // step downstream uses the original ticker (most edgar tools accept it
  // directly so we don't have to thread CIK manually). The 13F step uses
  // Berkshire's CIK (1067983) per the claudePrompt's "known manager" recipe.
  "sec-filings-deep-dive": {
    mode: "chain",
    steps: [
      { slug: "edgar-company-lookup",  mapInput: (a) => ({ ticker: a.ticker }) },
      { slug: "edgar-filings",         mapInput: (a) => ({ ticker: a.ticker, limit: 25 }) },
      { slug: "edgar-company-facts",   mapInput: (a) => ({ ticker: a.ticker, tags: "RevenueFromContractWithCustomerExcludingAssessedTax,Revenues,NetIncomeLoss,Assets" }) },
      { slug: "edgar-company-concept", mapInput: (a) => ({ ticker: a.ticker, taxonomy: "us-gaap", tag: "Revenues" }) },
      { slug: "edgar-insider-trades",  mapInput: (a) => ({ ticker: a.ticker, days: 90, limit: 25 }) },
      { slug: "edgar-search",          mapInput: (a) => ({ q: "going concern", ticker: a.ticker, limit: 5 }) },
      { slug: "edgar-13f-holdings",    mapInput: () => ({ cik: "1067983", limit: 10 }) },
    ],
  },

  // Macro backdrop. Same tools as macro-economics plus fx-dashboard;
  // fanout because none of them depend on each other and the as-of-date
  // arg is captured by the envelope, not the tool inputs.
  "macro-context": {
    mode: "fanout",
    upstreamHosts: ["api.bls.gov", "markets.newyorkfed.org", "home.treasury.gov", "api.frankfurter.dev"],
    steps: [
      { slug: "cpi-yoy",               mapInput: () => ({}) },
      { slug: "unemployment-rate",     mapInput: () => ({ months: 6 }) },
      { slug: "fed-funds",             mapInput: () => ({ days: 365 }) },
      { slug: "treasury-yield-curve",  mapInput: () => ({}) },
      { slug: "yield-curve-spread",    mapInput: () => ({}) },
      { slug: "sahm-rule",             mapInput: () => ({}) },
      { slug: "fx-dashboard",          mapInput: () => ({}) },
    ],
  },

  // Theme-monitoring radar. Chain: edgar-search seeds the watchlist, the
  // first hit's CIK threads through the next 3 calls. Insider/13F/filings
  // run against the top match — agents loop over the rest of `hits` to
  // expand the radar; that's outside the chain envelope.
  "regulatory-watch": {
    mode: "chain",
    steps: [
      { slug: "edgar-search",         mapInput: (a) => ({
          q: a.theme,
          days: parseInt(a.lookbackDays, 10) || 30,
          limit: 25,
      }) },
      { slug: "edgar-filings",        mapInput: (_a, p) => {
          const cik = p["edgar-search"]?.hits?.[0]?.cik;
          if (!cik) throw Object.assign(new Error("no theme match - empty watchlist"), { statusCode: 422 });
          return { cik, limit: 10 };
      } },
      { slug: "edgar-insider-trades", mapInput: (_a, p) => {
          const cik = p["edgar-search"]?.hits?.[0]?.cik;
          if (!cik) throw Object.assign(new Error("no theme match - empty watchlist"), { statusCode: 422 });
          return { cik, days: 90, limit: 25 };
      } },
      { slug: "edgar-13f-holdings",   mapInput: () => ({ cik: "1067983", limit: 10 }) },
      { slug: "edgar-recent-ipos",    mapInput: (a) => ({
          days: parseInt(a.lookbackDays, 10) || 30,
          form: "S-1",
          limit: 25,
      }) },
    ],
  },

  // Cited-answer workflow. Chain: answer hypothesizes, search/search-news
  // give the SERP + freshness check, extract verifies the first citation
  // body, extract-entities feeds the agent's claim-attribution audit.
  "search-and-cite": {
    mode: "chain",
    steps: [
      { slug: "answer",           mapInput: (a) => ({ q: a.question }) },
      { slug: "search",           mapInput: (a) => ({ q: a.question, count: 10 }) },
      { slug: "search-news",      mapInput: (a) => ({ q: a.question, count: 5, freshness: "pm" }) },
      { slug: "extract",          mapInput: (_a, p) => {
          const url =
            p["answer"]?.citations?.[0]?.url ||
            p["search"]?.results?.[0]?.url;
          if (!url) throw Object.assign(new Error("no citation URL to verify"), { statusCode: 422 });
          return { url };
      } },
      { slug: "extract-entities", mapInput: (_a, p) => ({
          text: String(p["extract"]?.markdown ?? ""),
      }) },
    ],
  },

  // The "user uploaded a thing, normalize it before storing" workflow. The
  // pack takes a URL (the upload's public location); media-info + audio-normalize
  // consume URLs directly, while barcode-decode and the image-* tools need
  // base64 bytes — fetchAsBase64 bridges the gap. Async mapInputs are now
  // awaited by runStep so the inline fetch is safe. image-convert reads the
  // resize step's Buffer output from `prior` and re-encodes it; if the file
  // isn't an image the resize step fails and convert short-circuits with 422.
  "media-pipeline": {
    mode: "chain",
    steps: [
      { slug: "media-info",      mapInput: (a) => ({ url: a.uploadPath }) },
      { slug: "barcode-decode",  mapInput: async (a) => ({ image: await fetchAsBase64(a.uploadPath) }) },
      { slug: "image-resize",    mapInput: async (a) => ({
          image: await fetchAsBase64(a.uploadPath),
          width: 2000,
          format: "png",
      }) },
      { slug: "image-thumbnail", mapInput: async (a) => ({
          image: await fetchAsBase64(a.uploadPath),
          size: 200,
          format: "png",
      }) },
      { slug: "image-convert",   mapInput: (_a, p) => {
          // image-resize / -thumbnail / -convert all return { __binary: Buffer, contentType }.
          const buf = p["image-resize"]?.__binary;
          if (!Buffer.isBuffer(buf) || buf.length === 0) {
            throw Object.assign(new Error("no resized image to convert"), { statusCode: 422 });
          }
          return { image: buf.toString("base64"), format: "jpeg", quality: 82 };
      } },
      { slug: "audio-normalize", mapInput: (a) => ({ url: a.uploadPath, targetLufs: -16 }) },
    ],
  },

  // PDF or image URL → structured data. The chain doesn't branch explicitly;
  // each step fires unconditionally and non-applicable ones produce clean
  // partial-failures (e.g., image-ocr 422s on a PDF URL, pdf-info 422s on an
  // image URL). pdf-merge requires ≥2 URLs, so we pass [url, url] to exercise
  // the merge handler on the same source — useful for re-pagination or as a
  // dedup self-check. images-to-pdf accepts a single image URL.
  "document-intel": {
    mode: "chain",
    steps: [
      { slug: "pdf-info",          mapInput: (a) => ({ url: a.url }) },
      { slug: "pdf-to-markdown",   mapInput: (a) => ({ url: a.url }) },
      { slug: "pdf-extract-pages", mapInput: (a) => ({ url: a.url, pages: "1" }) },
      { slug: "image-ocr",         mapInput: (a) => ({ url: a.url }) },
      { slug: "barcode-decode",    mapInput: async (a) => ({ image: await fetchAsBase64(a.url) }) },
      { slug: "pdf-merge",         mapInput: (a) => ({ urls: [a.url, a.url] }) },
      { slug: "images-to-pdf",     mapInput: (a) => ({ urls: [a.url] }) },
    ],
  },

  // Three independent views of the same PDF, all deriving input from the
  // single `url` arg - fanout, no step depends on another's result.
  "document-brief": {
    mode: "fanout",
    steps: [
      { slug: "pdf-info",          mapInput: (a) => ({ url: a.url }) },
      { slug: "pdf-summarize",     mapInput: (a) => ({ url: a.url, maxWords: a.maxWords || 150 }) },
      { slug: "pdf-extract-pages", mapInput: (a) => ({ url: a.url, pages: a.previewPages || "1-2" }) },
    ],
  },

  // Bake-off: backtest 4 methods, then forecast forward with all 4. Both
  // fetchers fire — stock-history wins for tickers, us-macro-series wins for
  // FRED series ids; the loser fails cleanly. forecast-eval is called 4×
  // (one per method); the envelope preserves all 4 RMSE/MAPE rows for the
  // agent to rank. Then all 4 forward forecasts run, so the agent has the
  // full menu without a second round-trip. The slug-collision on the 4
  // forecast-eval entries is intentional and harmless: nothing downstream
  // reads prior["forecast-eval"] — the steps[] array is what matters.
  "forecasting-bake-off": {
    mode: "chain",
    upstreamHosts: ["api.bls.gov", "markets.newyorkfed.org", "api.fiscaldata.treasury.gov", "home.treasury.gov", "www.federalreserve.gov", "apps.bea.gov"],
    steps: [
      { slug: "stock-history", mapInput: (a) => ({ symbol: a.series, days: sessionsFor("2y") }) },
      { slug: "us-macro-series",   mapInput: (a) => ({ seriesId: a.series }) },
      // Helper: closes from whichever fetcher succeeded.
      ...["naive", "ses", "holt", "holt-winters"].map((method) => ({
        slug: "forecast-eval",
        mapInput: (_a, p) => {
          const values = bakeOffValues(p);
          if (values.length < 6) {
            throw Object.assign(new Error(`need ≥6 observations for backtest, got ${values.length}`), { statusCode: 422 });
          }
          const testSize = Math.max(2, Math.round(values.length * 0.2));
          // forecast-eval REQUIRES an explicit period for holt-winters (the
          // standalone forecast-holt-winters auto-detects, the backtest does
          // not), so this leg failed on every run: "backtest failed: period
          // required for method holt-winters". 5 = a trading week, the only
          // seasonality a daily price series plausibly carries.
          const period = method === "holt-winters" ? 5 : undefined;
          return period ? { values, testSize, method, period } : { values, testSize, method };
        },
      })),
      { slug: "forecast-naive",        mapInput: (a, p) => ({
          values: bakeOffValues(p),
          horizon: parseInt(a.horizon, 10) || 30,
          method: "drift",
      }) },
      { slug: "forecast-ses",          mapInput: (a, p) => ({
          values: bakeOffValues(p),
          horizon: parseInt(a.horizon, 10) || 30,
      }) },
      { slug: "forecast-holt",         mapInput: (a, p) => ({
          values: bakeOffValues(p),
          horizon: parseInt(a.horizon, 10) || 30,
      }) },
      { slug: "forecast-holt-winters", mapInput: (a, p) => ({
          values: bakeOffValues(p),
          horizon: parseInt(a.horizon, 10) || 30,
          // Auto-detection finds no ACF lag above 0.3 on daily price
          // differences, so this leg failed on every run. 5 = a trading week.
          period: 5,
      }) },
    ],
  },

  // Agent-wallet preflight: balances on both major rails (the second
  // wallet-balances step is the Solana read — a missing solanaAddress arg
  // fails just that step with a 400, partial-success by design), gas
  // context, and a funding link a human can open. All independent → fanout.
  "wallet-readiness": {
    mode: "fanout",
    upstreamHosts: ["base-mainnet.g.alchemy.com", "eth-mainnet.g.alchemy.com", "base-sepolia.g.alchemy.com", "solana-mainnet.g.alchemy.com", "solana-devnet.g.alchemy.com"],
    steps: [
      { slug: "wallet-balances", mapInput: (a) => ({ address: a.address, network: "base" }) },
      { slug: "wallet-balances", mapInput: (a) => ({ address: a.solanaAddress, network: "solana" }) },
      { slug: "gas-snapshot",    mapInput: () => ({ network: "base" }) },
      { slug: "onramp-link",     mapInput: (a) => ({ address: a.address, network: "base", amount: "10" }) },
    ],
  },

  // SQL over Base with the schema in the same envelope — the follow-up
  // query can be authored without a second discovery call. Chained so the
  // final step can profile the result set: stats-summary runs over the
  // first numeric column of the query rows (a distribution picture for
  // time series; for a single-row aggregate it degenerates harmlessly).
  "onchain-analyst": {
    mode: "chain",
    steps: [
      { slug: "onchain-sql-schema", mapInput: () => ({}) },
      { slug: "onchain-sql",        mapInput: (a) => ({ sql: a.sql, cacheSeconds: 300 }) },
      { slug: "stats-summary",      mapInput: (_a, p) => {
          const rows = p["onchain-sql"]?.rows ?? [];
          const numericKey = Object.keys(rows[0] ?? {}).find((k) => Number.isFinite(Number(rows[0][k])));
          const values = numericKey ? rows.map((r) => Number(r[numericKey])).filter(Number.isFinite) : [];
          if (!values.length) {
            throw Object.assign(new Error("query returned no numeric column to profile"), { statusCode: 422 });
          }
          return { values: values.slice(0, 10000) };
      } },
    ],
  },

  // Technical indexability: all six checks key off the one page URL.
  // robots-check runs as Googlebot (the workflow tells agents to re-run
  // with GPTBot/ClaudeBot for answer-engine policy); sitemap probes the
  // conventional /sitemap.xml at the page's origin.
  "seo-audit": {
    mode: "fanout",
    steps: [
      { slug: "http-check",   mapInput: (a) => ({ url: a.url }) },
      { slug: "tls-cert",     mapInput: (a) => ({ host: new URL(a.url).hostname }) },
      { slug: "robots-check", mapInput: (a) => ({ url: a.url, userAgent: "Googlebot" }) },
      { slug: "sitemap",      mapInput: (a) => ({ url: `${new URL(a.url).origin}/sitemap.xml` }) },
      { slug: "meta",         mapInput: (a) => ({ url: a.url }) },
      { slug: "http-headers", mapInput: (a) => ({ url: a.url }) },
    ],
  },

  // Cross-chain gas shopping for real onchain actions (x402 buys are
  // gasless — this is for everything else). ETH spot converts gwei to
  // dollars. All reads are independent → fanout; gas-snapshot reads Base
  // (the default settlement home) regardless of the comparison winner —
  // the agent re-calls it for a different chain if the comparison says so.
  "cheapest-rail": {
    mode: "fanout",
    upstreamHosts: [...X402_READ_HOSTS, ...CG_API_HOSTS, "api.hyperliquid.xyz"],
    steps: [
      { slug: "l2-gas-comparison", mapInput: (a) => ({
          networks: String(a.networks || "ethereum,base,arbitrum,optimism,polygon").split(/[\s,]+/).filter(Boolean),
      }) },
      { slug: "gas-snapshot",  mapInput: () => ({ network: "base" }) },
      { slug: "gas-estimate",  mapInput: () => ({ network: "base" }) },
      { slug: "crypto-price",  mapInput: () => ({ coins: "ETH", currency: "usd" }) },
    ],
  },

  // ──────────────────────────────────────────────────────────────────────
  // Premium dossier packs (2026-07): high-value "solve the whole job" bundles.
  // ──────────────────────────────────────────────────────────────────────

  // Company dossier: all 5 data calls in parallel (fanout), no extract step.
  // Chain mode exceeded Railway's 30s response timeout (6 sequential API calls
  // each 3-10s = 30-60s total). Fanout runs in max(individual) ≈ 10s.
  // Removed extract: marginal value (one article) not worth the timeout risk.
  "company-dossier": {
    mode: "fanout",
    steps: [
      { slug: "stock-quote",          mapInput: (a) => ({ symbol: a.ticker }) },
      { slug: "company-financials",   mapInput: (a) => ({ ticker: a.ticker }) },
      { slug: "edgar-filings",        mapInput: (a) => ({ ticker: a.ticker, limit: 5 }) },
      { slug: "edgar-insider-trades", mapInput: (a) => ({ ticker: a.ticker, days: 90 }) },
      { slug: "search",               mapInput: (a) => ({ q: `${a.ticker} company news`, count: 5, freshness: "pm" }) },
    ],
  },

  // Domain intel: full external footprint in parallel — no step depends on another.
  // cert-transparency (crt.sh) excluded: free public service with no SLA, times out
  // frequently. Available as a standalone tool for agents that want it.
  "domain-intel": {
    mode: "fanout",
    steps: [
      { slug: "whois",              mapInput: (a) => ({ domain: a.domain }) },
      { slug: "dns-lookup",         mapInput: (a) => ({ host: a.domain, type: "A" }) },
      { slug: "tls-cert",           mapInput: (a) => ({ host: a.domain }) },
      { slug: "http-headers",       mapInput: (a) => ({ url: `https://${a.domain}` }) },
      { slug: "tech-stack",         mapInput: (a) => ({ url: `https://${a.domain}` }) },
      { slug: "robots-check",       mapInput: (a) => ({ url: `https://${a.domain}` }) },
    ],
  },

  // Crypto dossier: price → history → trending → global → news search →
  // extract top article. Chain so the extract step can read the first search
  // result URL from prior.
  "crypto-dossier": {
    mode: "chain",
    upstreamHosts: [...CG_API_HOSTS, "api.hyperliquid.xyz"],
    steps: [
      { slug: "crypto-price",    mapInput: (a) => ({ coins: a.coin, currency: "usd" }) },
      { slug: "crypto-history",  mapInput: (a) => ({ coin: a.coin, days: "90", currency: "usd" }) },
      { slug: "crypto-trending", mapInput: () => ({}) },
      { slug: "crypto-global",   mapInput: () => ({ currency: "usd" }) },
      { slug: "search",          mapInput: (a) => ({ q: `${a.coin} cryptocurrency news`, count: 5, freshness: "pw" }) },
      // Publishers that block scrapers are common enough that picking one URL
      // lost this step 43.5% of the time. Offer the ranked results in order and
      // fall back to the coin's own page, which we know is readable.
      { slug: "extract",         mapInputs: (a, p) => {
          const results = p["search"]?.results || [];
          // No hardcoded fallback: the coin's own CoinGecko page answers 403
          // to our fetcher (measured), so appending it added a guaranteed-dead
          // last candidate rather than a safety net. Walk more real results
          // instead, and if every one of them blocks us, say so honestly.
          const urls = results.map((r) => r?.url).filter((u) => typeof u === "string" && u);
          return [...new Set(urls)].slice(0, 6).map((url) => ({ url }));
      } },
    ],
  },

  // ──────────────────────────────────────────────────────────────────────
  // Four packs that were listed and PRICED in SKILL_PACKS with no entry here,
  // so every step hit todoError() and every buyer got HTTP 200 with 0/N steps
  // succeeded - deterministically, from 2026-07-08 until 2026-08-31. The
  // partial-success envelope is why nothing caught it: the shape is valid
  // whatever the steps did, so the "answers its own example" check passed,
  // and three of the four are additionally skipped there to avoid live Brave
  // spend. Implemented below from each pack's own declared workflow and
  // toolSlugs; the missing-entry class is now pinned by
  // scripts/test-skill-pack-steps.js.
  // ──────────────────────────────────────────────────────────────────────

  // Earnings deep-dive: date, fundamentals, filings, quote, narrative. Every
  // read is independent of the others, so fan out.
  "earnings-deep-dive": {
    mode: "fanout",
    steps: [
      { slug: "company-financials", mapInput: (a) => ({ ticker: a.ticker }) },
      { slug: "edgar-filings",      mapInput: (a) => ({ ticker: a.ticker, limit: 10 }) },
      { slug: "stock-quote",        mapInput: (a) => ({ symbol: a.ticker }) },
      { slug: "search",             mapInput: (a) => ({ q: `${a.ticker} earnings analyst expectations`, count: 5 }) },
    ],
  },

  // Options analytics: chain, because the whole point of the pack is that
  // black-scholes gets a LIVE spot and a volatility measured from this
  // stock's own history instead of textbook inputs.
  "options-analytics": {
    mode: "chain",
    steps: [
      { slug: "stock-quote",   mapInput: (a) => ({ symbol: a.ticker }) },
      { slug: "stock-history", mapInput: (a) => ({ symbol: a.ticker, days: sessionsFor("3mo") }) },
      { slug: "black-scholes", mapInput: (a, p) => {
          const spot = requireNumber(p["stock-quote"]?.price, "the live spot price");
          const volatility = realizedVolatility(p["stock-history"]?.bars);
          // At-the-money by default, rounded to a strike that would actually be
          // listed; the caller may name one instead.
          const step = spot >= 200 ? 10 : spot >= 50 ? 5 : 1;
          const strike = Number(a.strike) > 0 ? Number(a.strike) : Math.round(spot / step) * step;
          const days = Number(a.daysToExpiry) > 0 ? Number(a.daysToExpiry) : 30;
          return {
            type: a.type === "put" ? "put" : "call",
            spot,
            strike,
            timeToExpiryYears: days / 365,
            riskFreeRate: Number(a.riskFreeRate) >= 0 ? Number(a.riskFreeRate) : 0.05,
            volatility,
            dividendYield: 0,
          };
      } },
      { slug: "search", mapInput: (a) => ({ q: `${a.ticker} stock catalyst earnings guidance`, count: 5 }) },
    ],
  },

  // Fixed-income desk: chain, because the bond is priced at the CURVE's own
  // 10Y yield and then re-inverted from that price to confirm it.
  "fixed-income-desk": {
    mode: "chain",
    upstreamHosts: ["api.bls.gov", "home.treasury.gov"],
    steps: [
      { slug: "treasury-yield-curve", mapInput: () => ({}) },
      { slug: "yield-curve-spread",   mapInput: () => ({}) },
      { slug: "cpi-yoy",              mapInput: () => ({}) },
      { slug: "bond-price", mapInput: (a, p) => {
          // The curve reports percent (yr10: 4.51); the bond tools take a decimal.
          const yr10 = requireNumber(p["treasury-yield-curve"]?.yr10, "the 10Y Treasury yield");
          return {
            faceValue: 1000,
            couponRate: Number(a.couponRate) > 0 ? Number(a.couponRate) : 0.05,
            yieldToMaturity: yr10 / 100,
            years: 10,
            periodsPerYear: 2,
          };
      } },
      { slug: "bond-ytm", mapInput: (a, p) => ({
          price: requireNumber(p["bond-price"]?.price, "the bond price from the previous step"),
          faceValue: 1000,
          couponRate: Number(a.couponRate) > 0 ? Number(a.couponRate) : 0.05,
          years: 10,
          periodsPerYear: 2,
      }) },
    ],
  },

  // DeFi protocol scanner: price, market scale, token fundamentals, news.
  // Independent reads, so fan out.
  "defi-protocol-scanner": {
    mode: "fanout",
    upstreamHosts: [...CG_API_HOSTS, "api.hyperliquid.xyz"],
    steps: [
      { slug: "crypto-price",  mapInput: (a) => ({ coins: a.protocol, currency: "usd" }) },
      { slug: "crypto-market", mapInput: () => ({ limit: 10, currency: "usd" }) },
      { slug: "coin-profile",  mapInput: (a) => ({ coin: a.protocol, currency: "usd" }) },
      { slug: "search",        mapInput: (a) => ({ q: `${a.protocol} defi protocol audit security incident`, count: 5 }) },
    ],
  },

  // ──────────────────────────────────────────────────────────────────────
  // Premium skill packs (2026-07): high-value multi-tool fanout bundles.
  // ──────────────────────────────────────────────────────────────────────

  // Earnings watch: is a report coming, what's the quote, what are analysts saying?
  "earnings-watch": {
    mode: "fanout",
    steps: [
      { slug: "stock-quote",       mapInput: (a) => ({ symbol: a.ticker }) },
      { slug: "search",            mapInput: (a) => ({ q: `${a.ticker} earnings`, count: 5 }) },
      { slug: "edgar-filings",     mapInput: (a) => ({ ticker: a.ticker }) },
    ],
  },

  // Insider alert: Form 4 activity + quote + recent filings.
  "insider-alert": {
    mode: "fanout",
    steps: [
      { slug: "edgar-insider-trades", mapInput: (a) => ({ ticker: a.ticker, days: 30 }) },
      { slug: "stock-quote",          mapInput: (a) => ({ symbol: a.ticker }) },
      { slug: "edgar-filings",        mapInput: (a) => ({ ticker: a.ticker, limit: 3 }) },
    ],
  },

  // IPO watch: recent S-1 filings + web search for IPO news.
  "ipo-watch": {
    mode: "fanout",
    steps: [
      { slug: "edgar-recent-ipos", mapInput: () => ({ days: 14 }) },
      { slug: "search",            mapInput: () => ({ q: "recent IPO filings SEC", count: 5 }) },
      // Advertised and never run until 2026-09-02: the workflow's own third step.
      { slug: "search-news",       mapInput: () => ({ q: "IPO pricing debut S-1 filing", count: 5, freshness: "pw" }) },
    ],
  },

  // Yield dashboard: full curve + spreads + average rates.
  "yield-dashboard": {
    mode: "fanout",
    upstreamHosts: ["home.treasury.gov"],
    steps: [
      { slug: "treasury-yield-curve", mapInput: () => ({}) },
      { slug: "yield-curve-spread",   mapInput: () => ({}) },
      { slug: "treasury-avg-rates",   mapInput: () => ({}) },
    ],
  },

  // Inflation check: the four recession indicators.
  "inflation-check": {
    mode: "fanout",
    upstreamHosts: ["api.bls.gov", "markets.newyorkfed.org"],
    steps: [
      { slug: "cpi-yoy",           mapInput: () => ({}) },
      { slug: "fed-funds",         mapInput: () => ({}) },
      { slug: "unemployment-rate", mapInput: () => ({}) },
      { slug: "sahm-rule",         mapInput: () => ({}) },
    ],
  },

  // FX monitor: three major crosses + full dashboard.
  "fx-monitor": {
    mode: "fanout",
    upstreamHosts: ["api.frankfurter.dev"],
    steps: [
      { slug: "fx-rate",      mapInput: () => ({ from: "EUR", to: "USD" }) },
      { slug: "fx-rate",      mapInput: () => ({ from: "GBP", to: "USD" }) },
      { slug: "fx-rate",      mapInput: () => ({ from: "JPY", to: "USD" }) },
      { slug: "fx-dashboard", mapInput: () => ({}) },
      // Advertised and never run until 2026-09-02: EUR/USD a week back, the
      // reference the workflow says a spot rate must be read against.
      { slug: "fx-historical", mapInput: () => ({ from: "EUR", to: "USD", date: new Date(Date.now() - 7 * 86400e3).toISOString().slice(0, 10) }) },
    ],
  },

  // DeFi dashboard: DeFi's share and turnover + ETH price + Base gas + global structure.
  "defi-dashboard": {
    mode: "fanout",
    upstreamHosts: [...CG_API_HOSTS, "api.hyperliquid.xyz"],
    steps: [
      { slug: "global-defi",   mapInput: () => ({}) },
      { slug: "crypto-price",  mapInput: () => ({ coins: "ETH", currency: "usd" }) },
      { slug: "gas-snapshot",  mapInput: () => ({ network: "base" }) },
      { slug: "crypto-global", mapInput: () => ({ currency: "usd" }) },
    ],
  },

  // NFT portfolio: holdings + wallet balance + ETH price.
  "nft-portfolio": {
    mode: "fanout",
    upstreamHosts: [...CG_API_HOSTS, "api.hyperliquid.xyz"],
    steps: [
      { slug: "nft-holdings",   mapInput: (a) => ({ address: a.address, network: "base" }) },
      { slug: "wallet-balance", mapInput: (a) => ({ address: a.address, network: "base" }) },
      { slug: "crypto-price",   mapInput: () => ({ coins: "ETH", currency: "usd" }) },
    ],
  },

  // Wallet audit: balance + transactions + token metadata.
  // Chain: token metadata is read for a token the wallet holds (the balance
  // step's first token contract), never for the wallet address itself.
  "wallet-audit": {
    mode: "chain",
    steps: [
      { slug: "wallet-balance",      mapInput: (a) => ({ address: a.address, network: "base" }) },
      { slug: "wallet-transactions", mapInput: (a) => ({ address: a.address, network: "base" }) },
      { slug: "token-metadata",      mapInput: (_a, p) => {
          const contract = p["wallet-balance"]?.tokens?.[0]?.contract;
          if (!contract) throw Object.assign(new Error("the wallet holds no tokens to look up"), { statusCode: 422 });
          return { contract, network: "base" };
      } },
    ],
  },

  // Gas optimizer: Base gas + Ethereum gas + Base estimate + ETH price.
  "gas-optimizer": {
    mode: "fanout",
    upstreamHosts: [...X402_READ_HOSTS, ...CG_API_HOSTS, "api.hyperliquid.xyz"],
    steps: [
      { slug: "gas-snapshot", mapInput: () => ({ network: "base" }) },
      { slug: "gas-snapshot", mapInput: () => ({ network: "ethereum" }) },
      { slug: "gas-estimate", mapInput: () => ({ network: "base" }) },
      { slug: "crypto-price", mapInput: () => ({ coins: "ETH", currency: "usd" }) },
    ],
  },

  // SSL audit: TLS cert + HTTP headers + CAA DNS record.
  "ssl-audit": {
    mode: "fanout",
    steps: [
      { slug: "tls-cert",     mapInput: (a) => ({ host: a.domain }) },
      { slug: "http-headers", mapInput: (a) => ({ url: `https://${a.domain}` }) },
      { slug: "dns-lookup",   mapInput: (a) => ({ host: a.domain, type: "CAA" }) },
    ],
  },

  // Email security: SPF + DMARC + DKIM + deliverability score.
  // dkim-lookup requires a selector — "google" is the most common default
  // (covers Google Workspace, the largest sending platform).
  "email-security": {
    mode: "fanout",
    steps: [
      { slug: "spf-check",            mapInput: (a) => ({ domain: a.domain }) },
      { slug: "dmarc-check",          mapInput: (a) => ({ domain: a.domain }) },
      { slug: "dkim-lookup",          mapInput: (a) => ({ domain: a.domain, selector: "google" }) },
      { slug: "email-deliverability", mapInput: (a) => ({ domain: a.domain }) },
    ],
  },

  // Brand protection: WHOIS + DNS + scam search + headers.
  "brand-protection": {
    mode: "fanout",
    steps: [
      { slug: "whois",        mapInput: (a) => ({ domain: a.domain }) },
      { slug: "dns-lookup",   mapInput: (a) => ({ host: a.domain, type: "A" }) },
      { slug: "search",       mapInput: (a) => ({ q: `${a.domain} scam OR phishing`, count: 5 }) },
      { slug: "http-headers", mapInput: (a) => ({ url: `https://${a.domain}` }) },
    ],
  },

  // Competitor scan: tech stack + headers + WHOIS + meta.
  "competitor-scan": {
    mode: "fanout",
    steps: [
      // The pack declares ONE promptArg, `url` ("https://stripe.com"), and every
      // step here read a.domain - so each built "https://undefined" and the
      // pack failed on its own documented example, every call.
      { slug: "tech-stack",   mapInput: (a) => ({ url: siteUrl(a) }) },
      { slug: "http-headers", mapInput: (a) => ({ url: siteUrl(a) }) },
      { slug: "whois",        mapInput: (a) => ({ domain: siteHost(a) }) },
      { slug: "meta",         mapInput: (a) => ({ url: siteUrl(a) }) },
    ],
  },

  // Page audit: extract + meta + headers + robots.
  // Sitemap removed — unreliable (many sites 404 at /sitemap.xml, causes
  // consistent partial-failures without adding actionable signal).
  "page-audit": {
    // Chain, so the sitemap step can read the sitemaps robots.txt DECLARES:
    // stripe.com (the pack's own example) has no /sitemap.xml, its robots names
    // /sitemap/sitemap.xml. The conventional paths are fallbacks only.
    mode: "chain",
    steps: [
      { slug: "extract",      mapInput: (a) => ({ url: a.url }) },
      { slug: "meta",         mapInput: (a) => ({ url: a.url }) },
      { slug: "http-headers", mapInput: (a) => ({ url: a.url }) },
      { slug: "robots-check", mapInput: (a) => ({ url: a.url }) },
      // Advertised and never run until 2026-09-02: the workflow's fifth step.
      { slug: "sitemap",      mapInputs: (a, p) => {
          const origin = new URL(a.url).origin;
          const declared = (p["robots-check"]?.sitemaps ?? []).filter((u) => typeof u === "string" && /^https?:\/\//.test(u)).slice(0, 3);
          return [...declared, `${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`].map((url) => ({ url }));
      } },
    ],
  },

  // Launch pack: the launch check, one lab page-speed load, the SEO tags
  // (meta) and the security headers (http-headers) of one public URL, in
  // parallel; `finish` merges the four answers into one ranked fix list
  // (src/tools/launch-pack.js). No step declares upstream hosts: every read is
  // of the public URL the caller names and its own site (its certificate,
  // robots.txt, sitemap and mail records); any public site, not only the
  // caller's own; nothing checks who owns it.
  "launch-pack": {
    mode: "fanout",
    steps: [
      { slug: "launch-check", mapInput: (a) => ({ url: launchPackUrl(a) }) },
      { slug: "page-speed",   mapInput: (a) => ({ url: launchPackUrl(a), device: "mobile" }) },
      { slug: "meta",         mapInput: (a) => ({ url: launchPackUrl(a) }) },
      { slug: "http-headers", mapInput: (a) => ({ url: launchPackUrl(a) }) },
    ],
    finish: launchPackAnswer,
  },

  // Room types: one rendered read of a page with room or unit types, the
  // room types its own structured data publishes, then one question asked of
  // its photos. `finish` adds the rows (room-rows.js).
  "room-types": {
    mode: "chain",
    upstreamHosts: ["openrouter.ai"],
    steps: [
      // The rows are read from this step's text: without it there is no answer.
      // A blocked, rate-limited or failed page ends the run here, before any
      // photo is asked about (so before any settle point), with its pageStatus.
      { slug: "page-images", required: true, mapInput: (a) => ({ url: a.url, minWidth: 100, includeText: true,
          ...(a.polite === true || a.polite === "true" ? { polite: true } : {}),
          ...(a.allowHosts != null && a.allowHosts !== "" ? { allowHosts: a.allowHosts } : {}) }) },
      // The same HTML gives `finish` the booking box's rate options (form
      // controls are not in page-images' visible text); no second render.
      { slug: "html-meta", mapInput: async (a) => {
          if (a.polite === true || a.polite === "true") await politeTurnFor(a.url);
          return { html: rememberPageHtml(a, await fetchPageHtml(a.url)) };
        } },
      // The same page in the browser with its closed sections, tabs, "View
      // more" buttons and room dialogs opened (render's expand: true): what
      // they reveal fills a row's features and the page's terms that the
      // visible text does not state. Not required: without it the rows are
      // read from the visible text alone.
      { slug: "render", mapInput: async (a) => {
          if (a.polite === true || a.polite === "true") await politeTurnFor(a.url);
          return { url: a.url, expand: true };
        } },
      // Asked only of a page with room types (a policies or other page has no
      // row a photo could answer for), on the pack's pinned model, with a
      // closer look at a picture that shows the place but not clearly enough.
      { slug: "image-describe", when: (a, p) => !!String(a.question ?? "").trim() && hasRoomRows(p["page-images"]), skipReason: "no question was asked of the photos, or the page lists no room type",
        mapInput: (a, p) => {
          const imageUrls = photosFor(p["page-images"]?.images, p["page-images"]?.mainPhoto).map((i) => i.url);
          if (!imageUrls.length) throw Object.assign(new Error("the page showed no photo to ask about"), { statusCode: 424 });
          return { question: photoQuestion(a.question), imageUrls, model: ROOM_TYPES_VISION_MODEL, closerLook: true };
        } },
    ],
    finish: roomTypesAnswer,
  },

  // ──────────────────────────────────────────────────────────────────────
  // Light tier — batch 2 (2026-07). All pure-CPU, PoW-eligible.
  // ──────────────────────────────────────────────────────────────────────

  // Statistical analysis suite: summary + correlation + outliers.
  "number-crunch": {
    mode: "fanout",
    steps: [
      { slug: "stats-summary", mapInput: (a) => ({ values: String(a.values || "").split(",").map(Number).filter(Number.isFinite) }) },
      { slug: "correlation",   mapInput: (a) => {
          const vals = String(a.values || "").split(",").map(Number).filter(Number.isFinite);
          return { x: vals, y: vals.map((_, i) => i) };
      } },
      { slug: "outliers",      mapInput: (a) => ({ values: String(a.values || "").split(",").map(Number).filter(Number.isFinite) }) },
    ],
  },

  // Markdown round-trip: markdown → HTML → markdown (chain).
  "markdown-convert": {
    mode: "chain",
    steps: [
      { slug: "markdown-to-html",  mapInput: (a) => ({ markdown: a.markdown }) },
      { slug: "html-to-markdown",  mapInput: (_a, p) => ({ html: p["markdown-to-html"]?.html ?? "" }) },
      // Advertised and never run until 2026-09-02: the diff IS the fidelity report.
      { slug: "text-diff",         mapInput: (a, p) => ({ a: String(a.markdown ?? ""), b: String(p["html-to-markdown"]?.markdown ?? "") }) },
    ],
  },

  // ──────────────────────────────────────────────────────────────────────
  // Standard-tier batch 2 (2026-07): mid-value bundles ($0.05–$0.12).
  // ──────────────────────────────────────────────────────────────────────

  // Quick research brief: search + answer on a topic.
  "article-digest": {
    mode: "fanout",
    steps: [
      { slug: "search", mapInput: (a) => ({ q: a.topic, count: 5 }) },
      { slug: "answer", mapInput: (a) => ({ q: a.topic }) },
      // Advertised and never run until 2026-09-02: the workflow's third step.
      { slug: "search-news", mapInput: (a) => ({ q: a.topic, count: 5, freshness: "pw" }) },
    ],
  },

  // Full PDF processing: metadata + markdown + first page.
  "pdf-pipeline": {
    mode: "fanout",
    steps: [
      { slug: "pdf-info",          mapInput: (a) => ({ url: a.url }) },
      { slug: "pdf-to-markdown",   mapInput: (a) => ({ url: a.url }) },
      { slug: "pdf-extract-pages", mapInput: (a) => ({ url: a.url, pages: "1" }) },
    ],
  },

  // URL health + metadata check.
  "url-inspector": {
    mode: "fanout",
    steps: [
      { slug: "url-parse",  mapInput: (a) => ({ url: a.url }) },
      { slug: "http-check", mapInput: (a) => ({ url: a.url }) },
      { slug: "meta",       mapInput: (a) => ({ url: a.url }) },
    ],
  },

  // Content quality grading — chain because keywords needs extracted text.
  "content-grade": {
    mode: "chain",
    steps: [
      { slug: "extract",  mapInput: (a) => ({ url: a.url }) },
      { slug: "keywords", mapInput: (_a, p) => ({ text: p["extract"]?.markdown || "" }) },
      // Advertised and never run until 2026-09-02: the other half of the grade.
      { slug: "readability-score", mapInput: (_a, p) => {
          const text = p["extract"]?.markdown || "";
          if (!text.trim()) throw Object.assign(new Error("nothing extracted to score"), { statusCode: 422 });
          return { text };
      } },
    ],
  },

  // OpenAPI spec audit: lint + validate.
  // Every step here was passing the caller's URL where the tool wants the
  // DOCUMENT, and validate-payload was missing its required "part" and aimed
  // at a hardcoded "get /" no real spec declares - so all steps failed on
  // every call. openapi-security-summary is advertised in the pack's own
  // toolSlugs and was never wired at all.
  "openapi-audit": {
    mode: "fanout",
    steps: [
      { slug: "openapi-lint",             mapInput: async (a) => ({ spec: await fetchOpenApiSpec(a.url) }) },
      { slug: "openapi-validate-payload", mapInput: async (a) => {
          const spec = await fetchOpenApiSpec(a.url);
          const { path, method } = firstOperation(spec);
          return { spec, part: "request", method, path, payload: {} };
      } },
      { slug: "openapi-security-summary", mapInput: async (a) => ({ spec: await fetchOpenApiSpec(a.url) }) },
    ],
  },

  // JSON validate + format + convert to CSV.
  "json-pipeline": {
    mode: "fanout",
    steps: [
      { slug: "json-validate", mapInput: (a) => {
          let data = a.json;
          if (typeof data === "string") try { data = JSON.parse(data); } catch {}
          return { data, schema: {} };
      } },
      { slug: "json-format",   mapInput: (a) => ({ json: a.json, indent: 2 }) },
      { slug: "json-to-csv",   mapInput: (a) => {
          let json = a.json;
          if (typeof json === "string") try { json = JSON.parse(json); } catch {}
          return { json };
      } },
    ],
  },

  // API endpoint health: liveness + headers + TLS.
  "api-health": {
    mode: "fanout",
    steps: [
      { slug: "http-check",   mapInput: (a) => ({ url: a.url }) },
      { slug: "http-headers", mapInput: (a) => ({ url: a.url }) },
      { slug: "tls-cert",     mapInput: (a) => {
          let host = a.url;
          try { host = new URL(a.url).hostname; } catch {}
          return { host };
      } },
    ],
  },

  // World Bank GDP + population for a country.
  "world-data": {
    mode: "fanout",
    steps: [
      { slug: "world-bank-indicator", mapInput: (a) => ({ country: a.country, indicator: "NY.GDP.MKTP.CD" }) },
      { slug: "world-bank-indicator", mapInput: (a) => ({ country: a.country, indicator: "SP.POP.TOTL" }) },
    ],
  },

  // Fed economic snapshot: FEDFUNDS + UNRATE + CPIAUCSL.
  // Every step sent `series` where us-macro-series requires `seriesId`, so all
  // three 400'd on every call - 33 of 33 step calls in 60 days of PRODUCTION
  // telemetry, where the FRED key exists. The pack has no promptArgs, so this
  // was not a bad caller input: it could never have worked for anyone.
  "macro-snapshot": {
    mode: "fanout",
    upstreamHosts: ["api.bls.gov", "markets.newyorkfed.org", "api.fiscaldata.treasury.gov", "home.treasury.gov", "www.federalreserve.gov", "apps.bea.gov"],
    steps: [
      { slug: "us-macro-series", mapInput: () => ({ seriesId: "FEDFUNDS" }) },
      { slug: "us-macro-series", mapInput: () => ({ seriesId: "UNRATE" }) },
      { slug: "us-macro-series", mapInput: () => ({ seriesId: "CPIAUCSL" }) },
    ],
  },

  // Email verification: validate + MX check.
  "contact-verify": {
    mode: "fanout",
    steps: [
      { slug: "email-validate", mapInput: (a) => ({ email: a.email }) },
      { slug: "dns-lookup",     mapInput: (a) => {
          const domain = String(a.email || "").split("@")[1] || "";
          return { host: domain, type: "MX" };
      } },
      // Advertised and never run until 2026-09-02: the workflow's third step.
      { slug: "spf-check",      mapInput: (a) => ({ domain: String(a.email || "").split("@")[1] || "" }) },
    ],
  },

  // Domain age: whois + DNS + TLS.
  "domain-age": {
    mode: "fanout",
    steps: [
      { slug: "whois",      mapInput: (a) => ({ domain: a.domain }) },
      { slug: "dns-lookup", mapInput: (a) => ({ host: a.domain, type: "A" }) },
      { slug: "tls-cert",   mapInput: (a) => ({ host: a.domain }) },
    ],
  },

  // JWT decode + verify.
  "jwt-toolkit": {
    // Chain, not fanout: jwt-sign re-issues the claims jwt-decode read (the
    // workflow's third step, advertised and never run until 2026-09-02).
    mode: "chain",
    steps: [
      { slug: "jwt-decode",  mapInput: (a) => ({ token: a.token }) },
      { slug: "jwt-verify",  mapInput: (a) => ({ token: a.token, secret: "test" }) },
      { slug: "jwt-sign",    mapInput: (_a, p) => {
          const payload = p["jwt-decode"]?.payload;
          if (!payload || typeof payload !== "object" || !Object.keys(payload).length) {
            throw Object.assign(new Error("no claims decoded to re-sign"), { statusCode: 422 });
          }
          return { payload, secret: "test", alg: "HS256" };
      } },
    ],
  },

  // Timezone conversion + business days + cron preview.
  "timezone-planner": {
    mode: "fanout",
    steps: [
      { slug: "time-convert",  mapInput: (a) => ({ value: a.time, tz: a.to || "Asia/Tokyo" }) },
      { slug: "business-days", mapInput: (a) => ({ from: new Date().toISOString().slice(0, 10), to: String(a.time || "").slice(0, 10) }) },
      { slug: "cron-next",     mapInput: (a) => ({ expr: "0 10 * * 1", count: 5, from: a.time }) },
    ],
  },

  // Text stats + keywords + token count.
  "text-analyze": {
    mode: "fanout",
    steps: [
      { slug: "text-stats",  mapInput: (a) => ({ text: a.text }) },
      { slug: "keywords",    mapInput: (a) => ({ text: a.text }) },
      { slug: "token-count", mapInput: (a) => ({ text: a.text }) },
    ],
  },

  // ──────────────────────────────────────────────────────────────────────
  // Strategy additions (2026-07): packs that were in SKILL_PACKS but
  // previously fell through to TODO_MAPINPUT.
  // ──────────────────────────────────────────────────────────────────────

  // Weather briefing: current conditions + 7-day forecast + air quality.
  "weather-brief": {
    mode: "fanout",
    steps: [
      { slug: "weather-current",     mapInput: (a) => ({ lat: Number(a.lat), lon: Number(a.lon) }) },
      { slug: "weather-daily",       mapInput: (a) => ({ lat: Number(a.lat), lon: Number(a.lon), days: 7 }) },
      { slug: "weather-air-quality", mapInput: (a) => ({ lat: Number(a.lat), lon: Number(a.lon) }) },
    ],
  },

  // Energy weather: degree days (two weeks back, one ahead), the weekly
  // seasonal outlook, and 7-day solar PV and wind power forecasts for one location.
  "energy-weather": {
    mode: "fanout",
    upstreamHosts: ["api.open-meteo.com", "archive-api.open-meteo.com", "seasonal-api.open-meteo.com"],
    steps: [
      { slug: "degree-days",         mapInput: (a) => ({ lat: Number(a.lat), lon: Number(a.lon), start: utcDayFromNow(-14), end: utcDayFromNow(7) }) },
      { slug: "seasonal-outlook",    mapInput: (a) => ({ lat: Number(a.lat), lon: Number(a.lon), period: "weekly" }) },
      { slug: "solar-forecast",      mapInput: (a) => ({ lat: Number(a.lat), lon: Number(a.lon), days: 7 }) },
      { slug: "wind-power-forecast", mapInput: (a) => ({ lat: Number(a.lat), lon: Number(a.lon), days: 7 }) },
    ],
  },

  // Marine weather: the sea state and sea windows offshore, the daily land
  // forecast at the same point and today's daylight, for one location.
  "marine-weather": {
    mode: "fanout",
    upstreamHosts: ["marine-api.open-meteo.com", "api.open-meteo.com"],
    steps: [
      { slug: "marine-forecast", mapInput: (a) => ({ lat: Number(a.lat), lon: Number(a.lon), days: 5 }) },
      { slug: "weather-daily",   mapInput: (a) => ({ lat: Number(a.lat), lon: Number(a.lon), days: 5 }) },
      { slug: "sun-times",       mapInput: (a) => ({ lat: Number(a.lat), lon: Number(a.lon), date: utcDayFromNow(0) }) },
    ],
  },

  // Cross-asset price monitor: stock vs crypto side-by-side with history.
  "price-monitor": {
    mode: "fanout",
    upstreamHosts: [...CG_API_HOSTS, "api.hyperliquid.xyz"],
    steps: [
      { slug: "stock-quote",    mapInput: (a) => ({ symbol: a.ticker }) },
      { slug: "stock-history",  mapInput: (a) => ({ symbol: a.ticker, days: sessionsFor("1y") }) },
      { slug: "crypto-price",   mapInput: (a) => ({ coins: a.coin, currency: "usd" }) },
      { slug: "crypto-history", mapInput: (a) => ({ coin: a.coin, days: "365", currency: "usd" }) },
      { slug: "date-format",    mapInput: () => ({ datetime: new Date().toISOString() }) },
    ],
  },

  // ──────────────────────────────────────────────────────────────────────
  // "The 500" phase-2 packs (2026-07): whole-agent jobs on the new
  // contract / finance / enrich / web / conversion tools.
  // ──────────────────────────────────────────────────────────────────────

  // Pre-interaction contract triage: source → heuristic scan → selector →
  // label → read-only dry-run. Chain mode so solidity-scan reads the fetched
  // source from prior["contract-source"]. Unverified contracts make the scan
  // step fail cleanly ("no source") — that absence is itself the finding.
  "contract-audit": {
    mode: "chain",
    steps: [
      { slug: "contract-source", mapInput: (a) => ({ address: a.address, network: a.network || "base" }) },
      { slug: "solidity-scan",   mapInput: (_a, p) => ({
          source: Object.values(p["contract-source"]?.sources ?? {}).join("\n\n"),
      }) },
      // Resolve the selector of the calldata the agent intends to send.
      // Default probe is balanceOf(address) — succeeds on any ERC-20.
      { slug: "selector-lookup", mapInput: (a) => ({
          selector: String(a.data || "0x70a08231").slice(0, 10),
      }) },
      { slug: "address-label",   mapInput: (a) => ({ address: a.address }) },
      { slug: "tx-simulate",     mapInput: (a) => ({
          to: a.address,
          data: a.data || "0x70a08231000000000000000000000000abf4fabd7c416fb67202e5f9002389fc75e2a9d0",
          network: a.network || "base",
      }) },
    ],
  },

  // Transaction post-mortem: status → raw tx → decoded calldata → selector →
  // counterparty label. Chain mode so calldata-decode / selector-lookup /
  // address-label read the input calldata and `to` address from the
  // eth_getTransactionByHash result. A pending/unknown hash surfaces as
  // per-step partial failures — the envelope still tells the whole story.
  "tx-forensics": {
    mode: "chain",
    upstreamHosts: X402_READ_HOSTS,
    steps: [
      { slug: "tx-status",       mapInput: (a) => ({ hash: a.hash, network: a.network || "base" }) },
      { slug: "evm-rpc",         mapInput: (a) => ({
          network: a.network || "base",
          method: "eth_getTransactionByHash",
          params: [a.hash],
      }) },
      { slug: "calldata-decode", mapInput: (_a, p) => ({
          data: p["evm-rpc"]?.result?.input ?? "0x",
      }) },
      { slug: "selector-lookup", mapInput: (_a, p) => ({
          selector: String(p["evm-rpc"]?.result?.input ?? "").slice(0, 10),
      }) },
      { slug: "address-label",   mapInput: (_a, p) => ({
          address: p["evm-rpc"]?.result?.to ?? p["tx-status"]?.to ?? "",
      }) },
    ],
  },

  // Pre-open trading snapshot: four ticker reads. The market-wide earnings

  // KYB-style identity dossier: six independent lookups keyed off the
  // company name / domain / ticker. Private companies fail the EDGAR step
  // cleanly (partial-success) — the absence is part of the dossier.
  "entity-enrich": {
    mode: "fanout",
    steps: [
      { slug: "wikidata-entity",      mapInput: (a) => ({ name: a.name }) },
      { slug: "lei-lookup",           mapInput: (a) => ({ name: a.name }) },
      { slug: "edgar-company-lookup", mapInput: (a) => ({ ticker: a.ticker || a.name }) },
      { slug: "whois",                mapInput: (a) => ({ domain: a.domain || "" }) },
      { slug: "tech-stack",           mapInput: (a) => ({ url: `https://${a.domain || ""}` }) },
      { slug: "favicon-grab",         mapInput: (a) => ({ url: `https://${a.domain || ""}` }) },
    ],
  },

  // Feed monitoring loop: parse → read the top story → keyword the cycle →
  // diff against the previous run's snapshot. Chain mode so extract /
  // keywords / text-diff all read the parsed items from prior["feed-parse"].
  "feed-watch": {
    mode: "chain",
    steps: [
      { slug: "feed-parse", mapInput: (a) => ({ url: a.url, limit: 10 }) },
      // The newest item is whichever page the publisher put first that minute,
      // and some of those pages are not extractable (paywall shell, video
      // page, a JS-only article). Reading only items[0] failed the pack's own
      // published example in CI on 2026-09-02 and passed on the next four runs
      // - a publisher lottery, charged to the buyer as a missing step. Walk the
      // newest items until one reads (same treatment as crypto-dossier).
      { slug: "extract",    mapInputs: (_a, p) => {
          const links = (p["feed-parse"]?.items ?? []).map((it) => it?.link).filter((u) => typeof u === "string" && /^https?:\/\//i.test(u));
          return [...new Set(links)].slice(0, 6).map((url) => ({ url }));
      } },
      { slug: "keywords",   mapInput: (_a, p) => ({
          text: (p["feed-parse"]?.items ?? [])
            .map((it) => [it?.title, it?.summary].filter(Boolean).join(" - "))
            .join("\n"),
          limit: 10,
      }) },
      // Added lines in the diff = items that appeared since the last run.
      // First run: pass no `previous` — everything shows as new.
      { slug: "text-diff",  mapInput: (a, p) => ({
          a: typeof a.previous === "string" ? a.previous : "",
          b: (p["feed-parse"]?.items ?? []).map((it) => String(it?.title ?? "")).join("\n"),
      }) },
    ],
  },

  // JSON contract test: validate → infer → drift-diff → normalize. Pure CPU.
  // Chain mode so json-diff compares the caller's expected schema against
  // the schema inferred from the live payload in prior["json-schema-infer"].
  "schema-guard": {
    mode: "chain",
    steps: [
      { slug: "json-validate",     mapInput: (a) => {
          let data = a.payload;
          if (typeof data === "string") try { data = JSON.parse(data); } catch {}
          let schema = a.schema ?? {};
          if (typeof schema === "string") try { schema = JSON.parse(schema); } catch {}
          return { data, schema };
      } },
      { slug: "json-schema-infer", mapInput: (a) => {
          let json = a.payload;
          if (typeof json === "string") try { json = JSON.parse(json); } catch {}
          return { json };
      } },
      { slug: "json-diff",         mapInput: (a, p) => {
          let schema = a.schema ?? {};
          if (typeof schema === "string") try { schema = JSON.parse(schema); } catch {}
          return { a: schema, b: p["json-schema-infer"]?.schema ?? {} };
      } },
      { slug: "json-format",       mapInput: (a) => ({
          json: typeof a.payload === "string" ? a.payload : JSON.stringify(a.payload ?? null),
          indent: 2,
      }) },
    ],
  },

  // Audio → subtitles → stats. Chain mode: srt-convert and text-stats both
  // consume the transcript from prior["transcribe"]. The transcript arrives
  // untimed (text + total duration), so it becomes a single full-length cue —
  // agents needing per-line timing re-call srt-convert with their own cues.
  "subtitle-pipeline": {
    mode: "chain",
    steps: [
      { slug: "transcribe",  mapInput: (a) => ({ url: a.url }) },
      { slug: "srt-convert", mapInput: (a, p) => {
          const t = p["transcribe"] ?? {};
          const ms = Math.max(1000, Math.round((Number(t.duration) || 1) * 1000));
          return {
            cues: [{ start: 0, end: ms, text: String(t.text ?? "") }],
            to: a.format || "vtt",
          };
      } },
      { slug: "text-stats",  mapInput: (_a, p) => ({
          text: String(p["transcribe"]?.text ?? ""),
      }) },
    ],
  },

  // Character sheet: one reference sheet on the pro text-to-image tier's first
  // model only (no failover mid-series), then the first page drawn from it on
  // the pro edit tier. Both are required: the page is drawn from the sheet and
  // the sheet is what the buyer reuses, so without it the pack is refused
  // (uncharged) and the page is never bought; and the pack's price buys both
  // pictures, so a page that fails refuses the pack too, uncharged, rather
  // than charging the pack's price for the sheet alone. `finish` names where
  // the sheet is and the request for the next page.
  "character-sheet": {
    mode: "chain",
    steps: [
      // Every argument is checked here, before the first picture is bought:
      // a bad scene is the caller's 400 with nothing drawn.
      // The sheet's own prompt already asks for no text; noText carries the
      // same ask to the page (src/tools/no-text-option.js).
      { slug: "v1-images-pro", required: true, mapInput: (a) => { characterPagePrompt(a, a.scene); readNoText(a); return { prompt: characterSheetPrompt(a), failover: false, format: "png" }; } },
      { slug: "v1-images-edit-pro", required: true, mapInput: (a, p) => ({ prompt: characterPagePrompt(a, a.scene), image: [sheetDataUrl(p)], ...(readNoText(a) ? { noText: true } : {}) }) },
    ],
    finish: characterSheetAnswer,
  },

  // "Can I reach this counterparty this week?" — chain mode so the holiday
  // and timezone steps key off the country code / primary timezone resolved
  // by country-info.
  "locale-brief": {
    mode: "chain",
    upstreamHosts: ["nagerholidays.com", "date.nager.at"],
    steps: [
      { slug: "country-info",     mapInput: (a) => ({ name: a.country }) },
      { slug: "public-holidays",  mapInput: (_a, p) => ({
          country: p["country-info"]?.country?.code2 ?? "US",
          year: new Date().getUTCFullYear(),
      }) },
      { slug: "business-days",    mapInput: () => {
          const from = new Date();
          const to = new Date(from.getTime() + 7 * 86400_000);
          return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
      } },
      { slug: "timezone-convert", mapInput: (_a, p) => ({
          datetime: new Date().toISOString().slice(0, 19),
          from: "UTC",
          to: p["country-info"]?.country?.timezones?.[0] ?? "UTC",
      }) },
    ],
  },

  // ──────────────────────────────────────────────────────────────────────
  // End of PACK_STEPS.
  // ──────────────────────────────────────────────────────────────────────
};

// Every pack's route carries the guards of the steps it runs (long-running,
// the composite spend guard, a lasting effect, the validity windows):
// src/pack-step-guards.js reads these step lists, registered as this module
// loads, before any route is built or paid.
registerPackSteps(PACK_STEPS);

// character-sheet: the prompts and the answer's reuse fields.
const CHARACTER_MAX_CHARS = 1_500;
const STYLE_MAX_CHARS = 500;
const SCENE_MAX_CHARS = 1_500;
function packText(v, name, max, { required = true } = {}) {
  const s = typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
  if (!s && required) throw Object.assign(new Error(`"${name}" is required`), { statusCode: 400 });
  if (s.length > max) throw Object.assign(new Error(`"${name}" is ${s.length} characters; at most ${max}`), { statusCode: 400 });
  return s;
}
const styleClause = (a) => { const s = packText(a.style, "style", STYLE_MAX_CHARS, { required: false }); return s ? ` Style: ${s}.` : ""; };
export function characterSheetPrompt(a) {
  const who = packText(a.character, "character", CHARACTER_MAX_CHARS);
  return `Character reference sheet: ${who}.${styleClause(a)} The same character drawn four times side by side on a plain white background: front view, side view, back view and three-quarter view, full body, with the same proportions, colors and clothes in every view, and a small row of facial expressions below. No text, labels or captions.`;
}
export const CHARACTER_KEEP = "Keep the character exactly as shown in the reference sheet: the same face, proportions, colors and clothes.";
export function characterPagePrompt(a, scene) {
  const what = packText(scene, "scene", SCENE_MAX_CHARS);
  return `${what}. ${CHARACTER_KEEP}${styleClause(a)}`;
}
function sheetDataUrl(prior) {
  const pic = prior?.["v1-images-pro"]?.data?.[0];
  if (!pic || typeof pic.b64_json !== "string" || !pic.b64_json) throw Object.assign(new Error("the reference sheet was not drawn"), { statusCode: 424 });
  const type = typeof pic.media_type === "string" && /^image\/(png|jpeg)$/.test(pic.media_type) ? pic.media_type : "image/png";
  return `data:${type};base64,${pic.b64_json}`;
}
/** The fields an agent reuses: where the sheet is in this answer, and the
 *  request that draws the next page from it (the sheet is not copied here:
 *  it is already in the first step's answer). */
export function characterSheetAnswer(args, prior) {
  const type = prior?.["v1-images-pro"]?.data?.[0]?.media_type || "image/png";
  const style = (() => { try { return styleClause(args); } catch { return ""; } })();
  const noText = (() => { try { return readNoText(args); } catch { return false; } })();
  return {
    reference: { step: "v1-images-pro", field: "steps[0].result.data[0].b64_json", mediaType: type,
      use: "Send this picture as a data: URL in the image field of every later page's request, first in the list; later pages may follow it as extra references (up to four in all)." },
    nextPage: {
      route: "POST /v1/pro/images/edits",
      body: { prompt: `<the next scene>. ${CHARACTER_KEEP}${style}`, image: [`data:${type};base64,<reference>`], ...(noText ? { noText: true } : {}) },
      note: "Replace <the next scene> with the page's scene and <reference> with the reference field's base64. Add upscale 2 or 3 for a larger picture (resampled, no new detail).",
    },
  };
}

// Pull the first URL out of a comma/newline-separated list for the
// content-extraction pack's single-URL chain.
const urlsOf = (urls) => (urls ? String(urls).split(/[\s,]+/).map((s) => s.trim()).filter(Boolean) : []);
const firstUrl = (urls) => urlsOf(urls)[0] || "";

// Pull a closes/values series out of whichever fetcher succeeded in the
// forecasting-bake-off chain. stock-history wins for tickers (returns bars
// with .close); us-macro-series wins for series ids (returns observations with
// .value). Returns the first non-empty source.
function bakeOffValues(prior) {
  return seriesValues(prior, "stock-history", "us-macro-series");
}

// Closes from a stock-history result stored under `stockKey`, else values
// from a us-macro-series result under `fredKey`.
function seriesValues(prior, stockKey, fredKey) {
  const fromStock = (prior?.[stockKey]?.bars ?? [])
    .map((b) => Number(b?.close))
    .filter(Number.isFinite);
  if (fromStock.length) return fromStock;
  const fromFred = (prior?.[fredKey]?.observations ?? [])
    .map((o) => Number(o?.value))
    .filter(Number.isFinite);
  return fromFred;
}

// trend-analysis helpers (TREND_METHODS / TREND_FORECAST_SLUG sit above
// PACK_STEPS: the step list spreads them at module load).
const benchmarkOf = (a) => String(a?.benchmark ?? "").trim();
// Holdout ~20% of the series, capped at half and at n - 2 (forecast-eval's bound).
const trendTestSize = (n) => Math.max(1, Math.min(Math.floor(n / 2), n - 2, Math.round(n * 0.2)));
// Forward horizon: a quarter of the observed length, at most 63 periods
// (one trading quarter), at least 1.
const trendForecastHorizon = (n) => Math.max(1, Math.min(63, Math.floor(n / 4)));
// The two series aligned on their most recent shared length.
function alignTails(a, b) {
  const n = Math.min(a.length, b.length);
  return [a.slice(a.length - n), b.slice(b.length - n)];
}
// The backtest winner: lowest RMSE among the methods whose backtest ran;
// ties go to the simpler method (TREND_METHODS order). No usable backtest =
// drift, the baseline, so the forward leg still runs and reports its outcome.
function trendWinner(prior) {
  let best = null;
  for (const m of TREND_METHODS) {
    const rmse = Number(prior?.[`forecast-eval-${m}`]?.rmse);
    if (Number.isFinite(rmse) && (best === null || rmse < best.rmse)) best = { m, rmse };
  }
  return best ? best.m : "drift";
}

// Fetch a URL and return its bytes as base64. Used by media-pipeline's chain
// because image-kit tools take base64 inputs while media-info / audio-normalize
// take URLs — the chain needs to bridge between the two shapes.
// openapi-audit takes a URL, but every openapi-* tool takes the DOCUMENT
// ("object or JSON string") - the pack was handing them the URL string, so
// all three steps failed on every call. Fetch once and share: the pack fans
// out, so without the in-flight dedupe one audit is three fetches of the same
// spec. Caller-supplied URL, so it MUST route through safeFetch (SSRF guard +
// byte cap), never raw fetch.
const MAX_SPEC_BYTES = 5 * 1024 * 1024;
const specInFlight = new Map();
async function fetchOpenApiSpec(url) {
  if (typeof url !== "string" || !url) {
    throw Object.assign(new Error('Missing or invalid "url" for the OpenAPI spec'), { statusCode: 400 });
  }
  if (!specInFlight.has(url)) {
    const p = (async () => {
      // safeFetch names the text body `html` whatever the content type is.
      const { html } = await safeFetch(url, { maxBytes: MAX_SPEC_BYTES });
      const text = typeof html === "string" ? html : "";
      try {
        return JSON.parse(text);
      } catch {
        // These tools parse JSON only (api-kit has no YAML parser), so say
        // that rather than letting each step fail with its own parse error.
        throw Object.assign(
          new Error(`the spec at ${url} is not JSON - these tools read a JSON OpenAPI document`),
          { statusCode: 422 }
        );
      }
    })().finally(() => specInFlight.delete(url));
    specInFlight.set(url, p);
  }
  return specInFlight.get(url);
}

// structured-scrape's whole purpose is pulling structured data out of a page
// with CSS selectors, and its html-select / html-table / html-strip steps were
// fed `render.markdown` - markdown has no <table> and no class attributes, so
// html-table could never match on any page and the selector step matched only
// by accident. render returns markdown ONLY (no raw html field), so the HTML
// has to be fetched. Same shape as fetchOpenApiSpec: safeFetch for the SSRF
// guard and byte cap on a caller-supplied URL, in-flight dedupe so three steps
// in one pack are one request.
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const htmlInFlight = new Map();
async function fetchPageHtml(url) {
  if (typeof url !== "string" || !url) {
    throw Object.assign(new Error('Missing or invalid "url"'), { statusCode: 400 });
  }
  if (!htmlInFlight.has(url)) {
    const p = (async () => {
      await assertRobotsAllow(url);
      const { html } = await safeFetch(url, { maxBytes: MAX_HTML_BYTES });
      return typeof html === "string" ? html : "";
    })().finally(() => htmlInFlight.delete(url));
    htmlInFlight.set(url, p);
  }
  return htmlInFlight.get(url);
}

// The first concrete operation in a spec, for tools that need one named.
// Guessing "get /" failed on every real spec, petstore included.
function firstOperation(spec) {
  const paths = spec?.paths && typeof spec.paths === "object" ? spec.paths : {};
  const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];
  for (const [path, item] of Object.entries(paths)) {
    if (!item || typeof item !== "object") continue;
    for (const method of METHODS) if (item[method]) return { path, method };
  }
  throw Object.assign(new Error("the spec declares no operations to validate against"), { statusCode: 422 });
}

// competitor-scan declares `url` but its steps were written against `domain`.
// Accept whichever the caller supplied and derive the other, so neither
// spelling can produce the "https://undefined" the pack used to build.
function siteHost(args) {
  const raw = String(args?.domain || args?.url || "").trim();
  if (!raw) throw Object.assign(new Error('Missing "url" (e.g. "https://stripe.com")'), { statusCode: 400 });
  try {
    return new URL(raw.includes("://") ? raw : `https://${raw}`).hostname;
  } catch {
    throw Object.assign(new Error(`"${raw}" is not a usable URL or domain`), { statusCode: 400 });
  }
}
function siteUrl(args) {
  return `https://${siteHost(args)}`;
}

async function fetchAsBase64(url) {
  // The URL is caller-supplied, so this MUST route through safeFetch — it enforces
  // the SSRF guard (blocks private/link-local IPs, DNS-rebind, redirect-to-private)
  // and a byte cap. A raw fetch() here was an SSRF hole (internal/metadata exfil).
  await assertRobotsAllow(url);
  const { buffer } = await safeFetch(url, { binary: true, maxBytes: MAX_FETCH_BASE64_BYTES });
  return buffer.toString("base64");
}

// A pack runs only from its own PACK_STEPS entry. There is no stub fallback:
// one used to fill a missing entry with steps that all failed, so a buyer got
// HTTP 200 with 0/N steps and was charged for it (2026-07 to 2026-08). A pack
// with no entry is refused (500, never charged); test-skill-pack-steps
// requires every SKILL_PACKS slug to have one, so this cannot reach a sold pack.
// A pack listed without its stock step (src/skills.js STOCK_TRIMMED_PACK_SLUGS:
// with no stock provider active, or a step the provider does not serve, the
// stock-quote step) runs without it: the step is removed, never run to fail,
// so the envelope reports only what it sells. A pack whose every stock step is
// served runs as written while a provider is active (packServedInFull).
function getStepConfig(packSlug, { stock = stockDataEnabled() } = {}) {
  const cfg = PACK_STEPS[packSlug] || null;
  if (!cfg || packServedInFull(packSlug, { stock }) || !STOCK_TRIMMED_PACK_SLUGS.has(packSlug)) return cfg;
  return { ...cfg, steps: cfg.steps.filter((st) => !STOCK_SLUGS.has(st.slug)) };
}

// Look up a handler for a tool slug. Tries inline handlers first (for routes
// bound directly in src/server.js), then falls back to catalog tools'
// .handler property.
// A failed step's message in the pack's answer: a 5xx reads as the step's own
// route would answer it (src/tools/redact.js faultAnswerText over the scrubbed
// text), so a dependency's paths, frames, hosts or statements reach no buyer
// through a pack; a 4xx is the caller's to fix and stays as the tool said it.
// The rule is shared with a decide run's attempts (./step-error-text.js).
export { stepErrorText };

// A failed pack's message: its lead (what failed, and the shared sentence that
// nothing was charged) and then each failed step's reason, cut to the step
// field's cap (PACK_STEP_ERROR_CHARS), the reasons together cut so the whole
// message stays inside the fault text rule's scan bound (FAULT_TEXT_SCAN_MAX)
// with room for the scrub and the push-payment note. Over that bound a 5xx
// would read only the fixed fault text, losing the lead; failedSteps keeps
// every step in fields either way.
const PACK_MESSAGE_HEADROOM = 512;
const PACK_REASONS_MORE = "; more in failedSteps";
export function packFailureMessage(lead, failed) {
  const room = Math.max(0, FAULT_TEXT_SCAN_MAX - PACK_MESSAGE_HEADROOM - lead.length - 1);
  let reasons = failed.map((s) => `${s.slug}: ${String(redactSecrets(String(s.error ?? ""))).slice(0, PACK_STEP_ERROR_CHARS)}`).join("; ");
  if (reasons.length > room) reasons = reasons.slice(0, Math.max(0, room - PACK_REASONS_MORE.length)) + PACK_REASONS_MORE;
  return `${lead} ${reasons}`;
}

function lookupHandler(slug, { catalog, inlineHandlers }) {
  if (inlineHandlers && typeof inlineHandlers[slug] === "function") {
    // A step served by a handler of the server's own is still that tool to the "May not buy" net.
    const def = Object.values(catalog).find((tool) => tool?.slug === slug);
    return def ? innerTool(def, inlineHandlers[slug]) : inlineHandlers[slug];
  }
  for (const tool of Object.values(catalog)) {
    if (tool.slug === slug && typeof tool.handler === "function") return innerTool(tool);
  }
  return null;
}

// Core orchestration. Walks the pack's steps, invoking each underlying tool's
// handler with the mapped input. Captures result on success, partial-failure
// envelope on error. Returns the bundled response envelope.
// Argument names whose VALUE is a credential. Matched on the name because packs
// declare their inputs by name and a caller cannot rename them.
const SECRET_ARG_NAMES = /^(secret|token|key|password|passphrase|api[_-]?key|signing[_-]?secret|bearer|authorization)$/i;
function redactSecretArgs(args) {
  if (!args || typeof args !== "object") return args;
  const out = {};
  for (const [k, v] of Object.entries(args)) out[k] = SECRET_ARG_NAMES.test(k) && v ? "[redacted]" : v;
  return out;
}

async function runPack(packSlug, args, ctx) {
  const pack = ctx.packIndex.get(packSlug);
  if (!pack) {
    throw Object.assign(new Error(`Unknown pack: ${packSlug}`), { statusCode: 404 });
  }
  const config = getStepConfig(packSlug);
  if (!config) {
    throw Object.assign(new Error(`Pack ${packSlug} has no steps configured on this server.`), { statusCode: 500 });
  }
  const prior = { [STEP_FAILURES]: new Map() };
  // A step may declare `as`: the key its result is stored under in `prior`
  // (and reported beside the slug in the envelope). It lets one tool run
  // several times in a pack - trend-analysis's three backtests, a benchmark
  // fetch beside the main fetch - without each run overwriting the last.
  const keyOf = (step) => step.as || step.slug;
  const tag = (step) => (step.as ? { as: step.as } : {});

  // What is known of each failed step beyond its message, kept off the
  // envelope: whose failure the tool said it was, and whether its input was
  // mapped from the output of an earlier step of the chain that had failed
  // (so there was none). The mapping reads `prior` through a view that notes
  // each failed step's key it asks for.
  const failureFacts = new WeakMap();
  const failedBefore = new Set(); // chain mode: the keys of the steps that failed before this one
  // The steps of this run: a pack that runs a tool once per item its call
  // lists builds them from the arguments (`stepsFor`: lists of steps, each
  // list run together, the lists in order); any other runs its own list.
  // A listing it cannot run throws here, before any step.
  const plan = typeof config.stepsFor === "function" ? config.stepsFor(args) : config.steps.map((st) => [st]);
  const runList = plan.flat();
  const runStep = async (step) => {
    // Internal steps bypass the HTTP route, so tool_call never sees them —
    // this event is what lets cost reconciliations attribute upstream spend
    // (e.g. Brave answer) to pack fan-out. Fire-and-forget, never throws.
    const startedAt = Date.now();
    // A step may declare `when(args, prior)`: false = this leg does not apply
    // to THIS input (trend-analysis: us-macro-series when the series was an equity
    // ticker that stock-history already served). A skipped leg is reported as
    // skipped, never as a failure the buyer paid for, and never counts toward
    // "N/M succeeded" (2026-09-02; before this the only way to express a
    // conditional leg was to let the loser fail, charged as a partial result).
    if (typeof step.when === "function") {
      let applies = true;
      try { applies = !!(await step.when(args, prior)); } catch { applies = true; }
      if (!applies) return { slug: step.slug, ...tag(step), ok: true, skipped: true, reason: step.skipReason || "not applicable to this input" };
    }
    let stage = "lookup";
    let lastInput = null; // the input of the step's last attempt (a blocked step names its page from it)
    const missing = new Set(); // failed earlier steps whose output this step's mapping asked for
    const priorView = failedBefore.size
      ? new Proxy(prior, { get(target, key, receiver) { if (typeof key === "string" && failedBefore.has(key)) missing.add(key); return Reflect.get(target, key, receiver); } })
      : prior;
    try {
      const handler = lookupHandler(step.slug, ctx);
      if (!handler) {
        throw Object.assign(
          new Error(`No in-process handler for slug "${step.slug}" - wire via INLINE_HANDLERS in server.js`),
          { statusCode: 501 }
        );
      }
      // A step may offer several candidate inputs instead of one. Tried in
      // order, first success wins. This exists because crypto-dossier's
      // extract step reads whichever news site happened to rank first, and
      // measured over 60 days it failed 43.5% of the time (37 of 85 runs)
      // while every other step in the pack was 100% - a coin flip on the
      // publisher, charged to the buyer as a missing step. Falling back to
      // the next search result costs one more attempt and no upstream money.
      // A step's input is mapped from the caller's args; an arg that cannot be
      // coerced (an object whose toString is not a function) is the caller's
      // 400, with the arg named. Any other error here stays what it is.
      let candidates;
      stage = "input";
      try {
        candidates = typeof step.mapInputs === "function"
          ? await step.mapInputs(args, priorView)
          : [await step.mapInput(args, priorView)];
      } catch (mapErr) {
        throw callerInputError(mapErr, args);
      }
      const inputs = (Array.isArray(candidates) ? candidates : [candidates]).filter((i) => i != null);
      if (!inputs.length) {
        throw Object.assign(new Error("no usable input for this step"), { statusCode: 424 });
      }
      stage = "run";
      let lastErr;
      for (const input of inputs) {
        lastInput = input;
        try {
          const result = await runAsStep(() => handler(input));
          prior[keyOf(step)] = result;
          capturePostHogPackStep({ pack: packSlug, slug: step.slug, ok: true, ms: Date.now() - startedAt });
          return { slug: step.slug, ...tag(step), ok: true, result };
        } catch (err) {
          lastErr = err;
          // Every failed attempt is reported to the dispatcher (server.js
          // records a provider refusal that names minors, src/child-safety-
          // events.js): the pack's own error and its partial answer keep only
          // the step's message, so the refusal is read here or nowhere.
          if (typeof ctx.onStepError === "function") {
            try { ctx.onStepError({ pack: packSlug, slug: step.slug, input, err }); } catch { /* the step's answer does not depend on it */ }
          }
        }
      }
      throw lastErr;
    } catch (err) {
      capturePostHogPackStep({ pack: packSlug, slug: step.slug, ok: false, ms: Date.now() - startedAt });
      // A step the site refused names its page (robots.txt's origin, else the
      // page the step's input names) and why, so the pack's answer says which
      // site blocked it (src/blocking-domains.js reads it from the answer).
      const stepBlockedReason = err?.pageStatus === "blocked" || err?.robotsDisallowed === true ? blockedReasonOf(err) : null;
      const stepPageUrl = stepBlockedReason ? (stepBlockedReason === "robots_txt" && typeof err?.robotsUrl === "string" ? err.robotsUrl : typeof err?.refusedUrl === "string" && /^https?:\/\/[\x21-\x7e]{1,2040}$/.test(err.refusedUrl) ? err.refusedUrl : pageUrlOf(step.slug, lastInput)) : null;
      const stepStatus = err.statusCode || 500;
      const failed = {
        slug: step.slug,
        ...tag(step),
        ok: false,
        // The pack answer is charged: a kit's "Nothing was charged." (true of
        // its own route call) would describe the wrong call here. A step's 5xx
        // is answered as the tool's own route answers it (server.js): scrubbed,
        // then the fixed text when it holds internal detail; a 4xx unchanged.
        error: stepErrorText(err.message, stepStatus),
        statusCode: stepStatus,
        ...(stepBlockedReason ? { pageStatus: "blocked", blockedReason: stepBlockedReason, ...(typeof stepPageUrl === "string" ? { url: stepPageUrl } : {}) } : {}),
      };
      failureFacts.set(failed, {
        ...(typeof stepPageUrl === "string" ? { url: stepPageUrl } : {}),
        ...(typeof err?.attribution === "string" ? { attribution: err.attribution } : {}),
        ...(Number.isInteger(err?.upstreamStatus) ? { upstreamStatus: err.upstreamStatus } : {}),
        // The page a step read: blocked, rate_limited, server_error... (src/page-status.js).
        ...(typeof err?.pageStatus === "string" ? { pageStatus: err.pageStatus } : {}),
        // Why a blocked page was refused (src/page-status.js blockedReasonOf).
        ...(blockedReasonOf(err) ? { blockedReason: blockedReasonOf(err) } : {}),
        // A page its robots.txt closes to us (src/tools/robots-gate.js).
        ...(err?.robotsDisallowed === true ? { robotsDisallowed: true } : {}),
        // Its input was mapped from the output of earlier steps that had
        // failed (`after`). `blocked`: the input could not be built, so the
        // step's handler was never called. `starved`: the handler was called
        // with what could be built and did not serve it.
        ...(missing.size ? { [stage === "input" ? "blocked" : "starved"]: true, after: [...missing].slice(0, 8) } : {}),
      });
      return failed;
    }
  };

  let steps;
  if (config.mode === "chain") {
    steps = [];
    for (const group of plan) {
      const outs = await Promise.all(group.map(runStep));
      pushAll(steps, outs);
      outs.forEach((out, i) => {
        if (out.ok || out.skipped) return;
        failedBefore.add(keyOf(group[i]));
        prior[STEP_FAILURES].set(keyOf(group[i]), out.statusCode);
      });
      // A required step that failed ends the chain: the pack is refused
      // below whatever the later steps answer, so none of them runs (no
      // fetch, no upstream call for an answer nobody gets).
      if (outs.some((out, i) => !out.ok && !out.skipped && group[i].required === true)) break;
    }
  } else {
    steps = await Promise.all(runList.map(runStep));
  }

  const attempted = steps.filter((s) => !s.skipped);
  const okCount = attempted.filter((s) => s.ok).length;
  // A step may declare `required`: the pack's answer is read from it, so when
  // it fails the other steps' answers are not a delivery either (room-types'
  // rows come from page-images' text: without it the answer was a 200 with no
  // rows, issue #2083). Refused like the all-failed case below, uncharged.
  // Read first: a chain stops at its failed required step, so this is the
  // refusal it gets even when no step before it succeeded.
  const requiredFailed = steps.filter((s, i) => runList[i]?.required === true && !s.ok && !s.skipped);
  if (requiredFailed.length) {
    const failedAll = attempted.filter((s) => !s.ok);
    const allClientErrors = requiredFailed.every((s) => s.statusCode >= 400 && s.statusCode < 500);
    // A required step that read a page the site blocked: the pack answers the
    // page's own status (pageStatus blocked, its reason, 422 as page-images
    // answers it), so a caller reads errorCode blocked, never invalid_input.
    const facts = requiredFailed.map((s) => failureFacts.get(s) || {});
    const blocked = facts.length > 0 && facts.every((f) => f.pageStatus === "blocked");
    throw Object.assign(
      new Error(packFailureMessage(`The "${packSlug}" pack's answer is read from its ${requiredFailed.map((s) => s.slug).join(", ")} step, which did not succeed, so there is nothing to return.${notChargedHere()}`, failedAll)),
      { statusCode: blocked ? 422 : allClientErrors ? 400 : 502, pack: packSlug, failedSteps: failedAll.map((s) => ({ slug: s.slug, ...(s.as ? { as: s.as } : {}), statusCode: s.statusCode, error: s.error, ...(failureFacts.get(s) || {}) })),
        ...(blocked ? { pageStatus: "blocked", ...(facts[0].blockedReason ? { blockedReason: facts[0].blockedReason } : {}) } : {}) }
    );
  }
  // Zero successful steps is not a partial success, it is a non-delivery, and
  // a 200 charges for it: @x402/express settles any response under 400. Four
  // packs shipped in exactly that state for two months. Refuse instead, so
  // settlement is cancelled and nobody pays for an empty envelope.
  //
  // The status is derived from the steps rather than fixed: if every failure
  // was the caller's input (4xx), 400 is the honest answer and a 502 would
  // blame an upstream that was never at fault; anything else is ours or the
  // upstream's, so 502.
  if (attempted.length > 0 && okCount === 0) {
    const allClientErrors = attempted.every((s) => s.statusCode >= 400 && s.statusCode < 500);
    // The same answer in fields (src/tool-error-fields.js packFailureOf): the
    // pack, and each failed step with its status, its message, whose failure
    // its tool said it was, and whether its input came from a failed step.
    throw Object.assign(
      new Error(packFailureMessage(`No step in the "${packSlug}" pack succeeded, so there is nothing to return.${notChargedHere()}`, attempted)),
      { statusCode: allClientErrors ? 400 : 502, pack: packSlug, failedSteps: attempted.map((s) => ({ slug: s.slug, ...(s.as ? { as: s.as } : {}), statusCode: s.statusCode, error: s.error, ...(failureFacts.get(s) || {}) })) }
    );
  }
  // A step whose tool credits its source (a `credit` field, src/data-
  // attribution.js) has that sentence moved to the envelope, which prints
  // each distinct credit once however many steps read the same source.
  const credits = [];
  const shown = steps.map((s) => {
    const r = s.result;
    if (!s.ok || !r || typeof r !== "object" || Array.isArray(r) || typeof r.credit !== "string") return s;
    if (!credits.includes(r.credit)) credits.push(r.credit);
    const { credit: _credit, ...rest } = r;
    return { ...s, result: rest };
  });
  // A pack may add fields of its own, read from its steps' answers.
  const own = typeof config.finish === "function" ? config.finish(args, prior) : null;
  return {
    pack: packSlug,
    ...own,
    // Echo the caller's args back MINUS anything named as a secret. The pack that
    // takes one says in its own schema "the provider signing secret (never echoed
    // back)", and the step result honours that - but this envelope was handing it
    // straight back in the response body, where it lands in agent transcripts and
    // MCP logs. Only ever visible to the caller who supplied it, so not an
    // escalation; it is a stated guarantee the code did not keep.
    args: redactSecretArgs(args),
    steps: shown,
    summary: `${okCount}/${attempted.length} steps succeeded${steps.length > attempted.length ? ` (${steps.length - attempted.length} skipped as not applicable)` : ""}`,
    ...(credits.length ? { credit: credits.join(" ") } : {}),
  };
}

// Factory — produces the 42 skill tool definitions to splice into ALL_KIT.
// getCatalog is a thunk so handler closures see the fully-populated CATALOG
// at call time (after the ALL_KIT loop has finished populating it).
export function buildSkillTools({ getCatalog, inlineHandlers = {}, onStepError = null }) {
  const packIndex = new Map(SKILL_PACKS.map((p) => [p.slug, p]));
  // The tools registered so far (server.js builds the packs after every kit),
  // so a pack's description ends with the attribution sentences of the
  // sources its tools serve (src/data-attribution.js).
  const toolBySlug = new Map(Object.values(getCatalog() || {}).map((t) => [t?.slug, t]));

  return SKILL_PACKS.flatMap((pack) => withPackExtras(pack, (() => {
    const slug = pack.slug;
    const price = PACK_PRICES[slug] ?? 0.05;
    const route = `POST /api/skill/${slug}`;
    const exampleArgs = Object.fromEntries(
      (pack.promptArgs || []).map((a) => [a.name, a.substitute])
    );
    // The source credits the pack's answer carries once (runPack). A credit
    // is printed only when a step that reads that source answered, so the
    // field is a declared optional output, never a key of the example: a
    // pack whose credited step was refused still answers 200 without it.
    const packCredits = [...new Set(pack.toolSlugs.map((s) => toolBySlug.get(s)?.credit).filter((c) => typeof c === "string" && c))];
    // What the steps' definitions say of payment (a wallet of ours spent, an
    // outside seller paid, the only networks served) the pack says too.
    const stepFields = inheritedDefFields((PACK_STEPS[slug]?.steps || []).map((st) => toolBySlug.get(st.slug)));
    // A pack with a long-running step is long-running (EVM exact only), as
    // server.js marks every such route; said here too, so the definition is
    // whole before the catalog reads it.
    if (isLongRunningSlug(`skill-${slug}`)) stepFields.longRunning = true;
    return {
      ...stepFields,
      route,
      name: `Skill: ${pack.title}`,
      slug: `skill-${slug}`,
      category: "skill-pack",
      price: `$${price.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}` /* whole milli-dollars: the derived pack price is charged as derived, never rounded to a cent */,
      // Lead with what the pack does.
      description: withAttributions(
        `${pack.tagline} ${pack.title} skill pack: one x402 payment runs ` +
        `${pack.toolSlugs.length} underlying tools (${pack.toolSlugs.join(", ")}); ` +
        // A pack whose every step is required answers all of them or is
        // refused, uncharged; any other answers each step's own outcome.
        ((PACK_STEPS[slug]?.steps || []).length && PACK_STEPS[slug].steps.every((st) => st.required === true)
          ? `every step must succeed: a step that fails refuses the whole pack.`
          : `partial-success per step.`),
        packAttributions(pack.toolSlugs, (s) => toolBySlug.get(s)),
      ),
      // Optional curated search words (`searchTags`).
      tags: ["skill-pack", "workflow", slug, ...(Array.isArray(pack.searchTags) ? pack.searchTags : [])],
      discovery: {
        bodyType: "json",
        // Optional inputs a pack lists everywhere but the 402, where they do
        // not fit beside its listing text (src/payments.js listingOmitsInputs).
        ...(Array.isArray(pack.listingOmitsInputs) && pack.listingOmitsInputs.length ? { listingOmitsInputs: [...pack.listingOmitsInputs] } : {}),
        input: exampleArgs,
        inputSchema: {
          properties: Object.fromEntries(
            (pack.promptArgs || []).map((a) => [
              a.name,
              { type: a.type === "boolean" ? "boolean" : "string", description: a.description },
            ])
          ),
          required: (pack.promptArgs || []).filter((a) => a.required).map((a) => a.name),
        },
        output: {
          example: {
            pack: slug,
            ...pack.answerExample,
            args: exampleArgs,
            steps: pack.toolSlugs.map((s) => ({ slug: s, ok: true, result: {} })),
            summary: `${pack.toolSlugs.length}/${pack.toolSlugs.length} steps succeeded`,
          },
          ...(packCredits.length ? { optional: { credit: { type: "string", description: `Present when a step that reads the credited source answered: ${packCredits.join(" ")}` } } } : {}),
        },
      },
      // Every step runs request-less (handler(input)), inside the dispatching
      // caller's key (src/dispatch-caller.js), so a per-caller admission rule
      // a step meets (the large-image OCR slot) counts it as that caller's,
      // never under one key every pack's steps share.
      handler: async (input, req) =>
        runAsCallerOf(req, () => runPack(slug, input, {
          catalog: getCatalog(),
          inlineHandlers,
          packIndex,
          // Each failed step attempt, with the pack's request (payer, address).
          onStepError: typeof onStepError === "function" ? (fact) => onStepError(req, fact) : null,
        })),
    };
  })(), { getCatalog, inlineHandlers, packIndex, onStepError }));
}

// A pack whose definition takes more than the shared shape: room-types reads
// several room pages of one site in one call, priced per page
// (src/tools/room-types-multi.js). A body without `urls` reaches the pack's
// own handler unchanged.
function withPackExtras(pack, def, { getCatalog, inlineHandlers, packIndex, onStepError }) {
  if (pack.slug !== "room-types") return [def];
  // The pack itself stays a fixed list price with every eligibility it had;
  // a body that lists several pages is refused toward the batch route.
  const single = def.handler;
  const packDef = {
    ...def,
    description: roomTypesBatchListed() ? `${def.description} ${ROOM_TYPES_BATCH_POINTER}` : def.description,
    handler: async (input, req) => {
      if (listsPages(input)) throw Object.assign(new Error(`${roomTypesBatchListed() ? `"urls" is taken by ${ROOM_TYPES_BATCH_ROUTE.replace("POST ", "")} (${ROOM_TYPES_BATCH_SLUG}), the multi-page form of this pack; send` : "This pack reads one room page: send"} one page here as "url".${notChargedHere()}`), { statusCode: 400 });
      return single(input, req);
    },
  };
  const batch = roomTypesBatchDef({
    perPageUsd: PACK_PRICES[pack.slug] ?? 0.05,
    packDef: def,
    // One page of the run: the pack's own steps, inside the paying caller's key.
    runOne: (args, req) => runAsCallerOf(req, () => runPack(pack.slug, args, {
      catalog: getCatalog(), inlineHandlers, packIndex,
      onStepError: typeof onStepError === "function" ? (fact) => onStepError(req, fact) : null,
    })),
  });
  // Listed only where x402 upto is offered (roomTypesBatchListed).
  return roomTypesBatchListed() ? [packDef, batch] : [packDef];
}

// Catalog slugs ("skill-<pack>") of the packs that run at least one
// model-backed tool. server.js folds them into MODEL_BACKED_SLUGS.
export function modelBackedPackSlugs(packs, isModelBacked) {
  return (packs || []).filter((p) => (p.toolSlugs || []).some((s) => isModelBacked(s))).map((p) => `skill-${p.slug}`);
}

// Test surface, used by scripts/test-skill-pack-steps.js.
export const __test = {
  runPack,
  lookupHandler,
  getStepConfig,
  defaultMapInput,
};

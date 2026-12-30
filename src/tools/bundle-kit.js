// bundle-kit - finished multi-unit deliverables that buy many catalog answers
// in one call and return one computed report:
//   weather-risk-brief  every site's 7-day risk read (forecast, threshold
//                       hits, air quality, last year's same dates, ensemble
//                       heavy-rain probability), scored and ranked
//   filings-brief       a peer set's SEC picture (latest annual and quarterly
//                       financials with ratios, filing activity, Form 4
//                       activity), flagged and ranked
//   token-diligence     a coin list's market diligence (profile and supply,
//                       one-year candles reduced to return, drawdown and
//                       volatility, turnover and dilution), flagged and ranked
//
// Each unit runs the same catalog tools a buyer could call one by one (the
// LEGS below, run in process through their own handlers, so validation, keys,
// pacing and source credits are theirs). The price is per request: the
// skill-pack rule over each unit's legs times the number of units
// (src/bundle-pricing.js), quoted in the 402 from the body.
//
// Deterministic code over the legs' answers: no model writes any part of a
// brief. A 200 always carries every unit complete. A unit the caller named
// wrong (a ticker or coin the source does not know) answers 422 naming it, and
// a leg that fails on the source's side answers 502 or 503: neither is
// charged (x402 settles only an answer under 400).
import { maxOf, minOf } from "../spread-safe.js";
import { mapLimit } from "./map-limit.js";
import { bad as weatherBad, resolveLocation, WEATHER_TOOLS } from "./weather-kit.js";
import { WEATHER_PLAN_TOOLS } from "./weather-plan-kit.js";
import { WEATHER_PROBABILITY_TOOLS } from "./weather-probability-kit.js";
import { EDGAR_TOOLS } from "./edgar-kit.js";
import { CRYPTO_MARKETS_TOOLS, COIN_CANDLES_LEG, COIN_PROFILE_LEG } from "./crypto-markets-kit.js";
import { CG_API_HOSTS } from "./coingecko-endpoint.js";
import { partialFields } from "../partial-answer.js";
import { withBudgetCeiling } from "../upstream-deadline.js";
import { markEndsAtCeiling, ceilingLeftMs, CEILING_TIMER_SLACK_MS } from "../run-ceiling.js";
import { markResaleComputed, markResaleCleared, MARKET_DATA_CLEARANCE } from "../resale-terms.js";
import { bundlePriceUsd, unitPartsUsd, usdText, BUNDLE_DISCOUNT } from "../bundle-pricing.js";
import { ATTRIBUTIONS, OPEN_METEO_ATTRIBUTION, CAMS_CREDIT, C3S_CREDIT, GEONAMES_ATTRIBUTION, COINGECKO_ATTRIBUTION, openMeteoLicensed } from "../data-attribution.js";
import { notChargedHere, runAsStep } from "../not-charged.js";

import { innerTool } from "../inner-tool.js";
const bad = weatherBad;

// The whole bundle's upstream work ends inside this (every leg's reads are
// cut off by then); a unit whose leg is cut off fails the call, uncharged.
export const BUNDLE_CEILING_MS = 45_000;

const LEG_TOOLS = [...WEATHER_TOOLS, ...WEATHER_PLAN_TOOLS, ...WEATHER_PROBABILITY_TOOLS, ...EDGAR_TOOLS, ...CRYPTO_MARKETS_TOOLS];
const legBySlug = new Map(LEG_TOOLS.map((t) => [t.slug, t]));
// The public coin-ohlc route answers candle statistics, never candles; the
// candles a brief computes over come from the kit's in-process candle read,
// at the same price, pacing and budget.
legBySlug.set(COIN_CANDLES_LEG.slug, COIN_CANDLES_LEG);
// The profile leg reads the market figures the rows are computed from; the
// public coin-profile route answers no such figure.
legBySlug.set(COIN_PROFILE_LEG.slug, COIN_PROFILE_LEG);
/** A leg tool's catalog entry (its handler and its price). */
export function legTool(slug) {
  const t = legBySlug.get(slug);
  if (!t) throw new Error(`bundle-kit: leg tool '${slug}' is not in the imported kits`);
  return t;
}
const legPrice = (slug) => legTool(slug).price;

const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
const ratio = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? a / b : null);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const statusOf = (e) => (Number.isInteger(e?.statusCode) ? e.statusCode : 502);

// Run one leg through its own handler. The leg's own error (status, message,
// fields) is kept so the bundle can name the unit and the cause. A leg that
// failed on the source's side (502, 503, 504, or our own 429, not marked
// noRetry) is tried once more after a short pause.
//
// The source's rate limit is the exception (its 429, which a read helper
// answers as a 503 marked upstreamStatus 429 or throttled): the leg's own
// helper has made whatever second read it allows, and running the leg again
// a moment later only re-sends reads the source has just refused. Such a leg
// is run once, and its failure is marked so no further unit is started.
export const LEG_RETRY_PAUSE_MS = 1_500;
const RETRYABLE = new Set([429, 502, 503, 504]);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// Under a run's ceiling (src/run-ceiling.js) a retry is made only when its
// pause ends before the ceiling: no leg is started after it.
const pauseFitsCeiling = (ms) => ceilingLeftMs() > ms + CEILING_TIMER_SLACK_MS;
const isThrottled = (e) => e?.upstreamStatus === 429 || e?.throttled === true;
async function runLeg(slug, input, ctx, { retries = 1 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      // A leg is a step of the bundle's answer: its own refusal makes no
      // charge claim; the bundle's refusal makes it once (src/not-charged.js).
      return await runAsStep(() => innerTool(legTool(slug))(input, ctx));
    } catch (e) {
      const throttled = isThrottled(e);
      if (e?.ceilingCut === true) throw e;
      if (attempt < retries && RETRYABLE.has(statusOf(e)) && !throttled && e?.noRetry !== true && !ctx?.signal?.aborted && pauseFitsCeiling(LEG_RETRY_PAUSE_MS)) { await pause(LEG_RETRY_PAUSE_MS); continue; }
      throw Object.assign(new Error(String(e?.message || "leg failed").slice(0, 300)), { statusCode: statusOf(e), leg: slug, retryAfter: Number.isInteger(e?.retryAfter) ? e.retryAfter : undefined, ...(throttled ? { throttled: true } : {}) });
    }
  }
}

// Run every unit (at most `concurrency` at once) under the bundle ceiling.
// Any unit's failure fails the call: the caller's input (4xx) as one 422 that
// names every such unit, the source's side (5xx) as the worst status seen.
// Once the source has rate-limited one unit, no further unit is started (its
// reads would go to a source that is refusing them); the units in flight end
// on their own, and the ones not started count as not completed.
async function runUnits(units, concurrency, runUnit, label) {
  let refusing = false;
  const results = await withBudgetCeiling(BUNDLE_CEILING_MS, () => mapLimit(units, concurrency, async (u, i) => {
    if (refusing) return { ok: false, notStarted: true, unit: u };
    try { return { ok: true, value: await runUnit(u, i) }; } catch (e) { if (e?.throttled === true) refusing = true; return { ok: false, error: e, unit: u }; }
  }));
  const notDone = results.filter((r) => !r.ok);
  if (!notDone.length) return results.map((r) => r.value);
  const failed = notDone.filter((r) => !r.notStarted);
  const callers = failed.filter((r) => statusOf(r.error) < 500 && statusOf(r.error) !== 429);
  if (callers.length) {
    const named = callers.slice(0, 10).map((r) => `${label(r.unit)} (${r.error.message})`).join("; ");
    throw Object.assign(new Error(`${callers.length} of ${units.length} input(s) could not be read: ${named}. Fix or remove them and send again.${notChargedHere()}`), { statusCode: 422, attribution: "caller" });
  }
  const worst = failed.map((r) => statusOf(r.error)).sort((a, b) => b - a)[0];
  const first = failed[0];
  const retryAfter = failed.map((r) => r.error.retryAfter).filter(Number.isInteger).sort((a, b) => b - a)[0];
  throw Object.assign(new Error(`${notDone.length} of ${units.length} unit(s) could not be completed on the source's side (first: ${label(first.unit)}, ${first.error.leg || "leg"}: ${first.error.message}).${notChargedHere()} Retry later.`), {
    statusCode: worst === 429 ? 503 : worst >= 500 ? worst : 502, attribution: "upstream", ...(Number.isInteger(retryAfter) ? { retryAfter } : {}),
  });
}

function pricingFields(units, legs) {
  return {
    units,
    unitPartsUsd: round(unitPartsUsd(legs, legPrice), 6),
    priceUsd: bundlePriceUsd(units, legs, legPrice),
    rule: `the sum of each unit's tools (${legs.join(", ")}) times the units, less ${Math.round(BUNDLE_DISCOUNT * 100)}%, rounded up to $0.001`,
  };
}

// ---------------------------------------------------------------- weather
export const WEATHER_RISK_LEGS = Object.freeze(["weather-daily", "weather-thresholds", "weather-air-quality", "weather-history", "weather-probability"]);
export const WEATHER_RISK_MAX_SITES = 50;
const HEAVY_RAIN_MM = 10;
// The fixed risk rules, in each unit system; read by weather-thresholds.
const RISK_RULES = Object.freeze({
  celsius: [
    { key: "frost", variable: "temperature", op: "<", value: 0 },
    { key: "heat", variable: "temperature", op: ">=", value: 35 },
    { key: "highGusts", variable: "wind_gusts", op: ">=", value: 70 },
    { key: "intenseRain", variable: "precipitation", op: ">=", value: 4 },
    { key: "snow", variable: "snowfall", op: ">=", value: 1 },
  ],
  fahrenheit: [
    { key: "frost", variable: "temperature", op: "<", value: 32 },
    { key: "heat", variable: "temperature", op: ">=", value: 95 },
    { key: "highGusts", variable: "wind_gusts", op: ">=", value: 43 },
    { key: "intenseRain", variable: "precipitation", op: ">=", value: 4 },
    { key: "snow", variable: "snowfall", op: ">=", value: 1 },
  ],
});
// Score weights (points out of 100) for each signal present.
export const WEATHER_RISK_WEIGHTS = Object.freeze({ frost: 15, heat: 20, highGusts: 25, intenseRain: 15, snow: 15, heavyRainLikely: 15, poorAir: 10 });
const POOR_AIR_AQI = 100;
// Sites read at once: each runs five reads, and the keyless upstream refuses
// bursts, so a site waits its turn rather than draw a 429 for the call. A
// site's reads go out in two steps, each holding one read per upstream host
// (the two forecast-host reads are never in flight together), so no host has
// more than WEATHER_CONCURRENCY of this call's reads open at once.
export const WEATHER_CONCURRENCY = 3;
const HEAVY_RAIN_LIKELY = 0.5;

const numIn = (v, name, min, max) => {
  if (typeof v === "string" && v.trim() === "") throw bad(`"${name}" must be a number`);
  const n = typeof v === "number" || typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`"${name}" must be a number from ${min} to ${max}`);
  return n;
};

/** The sites a weather-risk-brief body names, validated before any read. */
export function weatherSitesOf(input) {
  const raw = input?.sites;
  if (!Array.isArray(raw) || raw.length === 0) throw bad(`"sites" must be a list of 1 to ${WEATHER_RISK_MAX_SITES} sites, each {"lat","lon"} or {"place"} with an optional "name"`);
  if (raw.length > WEATHER_RISK_MAX_SITES) throw bad(`"sites" holds ${raw.length} sites; one call takes at most ${WEATHER_RISK_MAX_SITES}. Split the list across calls`);
  return raw.map((s, i) => {
    const site = typeof s === "string" ? { place: s } : s;
    if (!isPlainObject(site)) throw bad(`sites[${i}] must be {"lat","lon"} or {"place"}, or a place name`);
    const name = site.name === undefined || site.name === null ? null : String(typeof site.name === "string" ? site.name : "").slice(0, 80) || null;
    const hasCoords = site.lat !== undefined && site.lat !== null && site.lat !== "" || site.lon !== undefined && site.lon !== null && site.lon !== "";
    if (hasCoords) return { name, lat: numIn(site.lat, `sites[${i}].lat`, -90, 90), lon: numIn(site.lon, `sites[${i}].lon`, -180, 180) };
    if (typeof site.place !== "string" || !site.place.trim()) throw bad(`sites[${i}] needs "lat" and "lon", or a "place" name`);
    return { name, place: site.place.trim().slice(0, 120) };
  });
}
const weatherUnitsCount = (input) => { try { return weatherSitesOf(input).length; } catch { return 1; } };

/** The same calendar date a year earlier (29 February reads as 1 March). */
export function yearEarlier(isoDate) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d.toISOString().slice(0, 10);
}
const mean = (xs) => { const v = xs.filter(Number.isFinite); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const sum = (xs) => xs.filter(Number.isFinite).reduce((a, b) => a + b, 0);

/** One site's risk row from its legs' answers (pure; exported for tests). */
export function weatherSiteRow(site, loc, { daily, thresholds, air, history, probability }) {
  const days = Array.isArray(daily?.days) ? daily.days : [];
  const hist = Array.isArray(history?.days) ? history.days : [];
  const wettest = days.reduce((w, d) => (Number(d.precipSum) > Number(w?.precipSum ?? -1) ? d : w), null);
  const gustiest = days.reduce((w, d) => (Number(d.windGusts) > Number(w?.windGusts ?? -1) ? d : w), null);
  const risks = {};
  for (const r of thresholds?.rules || []) {
    const key = r.key;
    if (!key) continue;
    risks[key] = { rule: `${r.variable} ${r.op} ${r.value} ${r.unit || ""}`.trim(), met: !!r.met, firstAt: r.firstAt ?? null, hoursMet: Number(r.hoursMet) || 0 };
  }
  const aq = air?.airQuality || null;
  const usAqi = Number.isFinite(aq?.usAqi) ? aq.usAqi : null;
  const pHeavy = Number.isFinite(probability?.probability) ? probability.probability : null;
  const flags = Object.entries(risks).filter(([, r]) => r.met).map(([k]) => k);
  if (pHeavy !== null && pHeavy >= HEAVY_RAIN_LIKELY) flags.push("heavyRainLikely");
  if (usAqi !== null && usAqi > POOR_AIR_AQI) flags.push("poorAir");
  const score = Math.min(100, flags.reduce((s, f) => s + (WEATHER_RISK_WEIGHTS[f] || 0), 0));
  const fcMax = mean(days.map((d) => Number(d.tempMax))), lyMax = mean(hist.map((d) => Number(d.tempMax)));
  const fcRain = sum(days.map((d) => Number(d.precipSum))), lyRain = sum(hist.map((d) => Number(d.precipSum)));
  return {
    site: { ...(site.name ? { name: site.name } : {}), lat: loc.lat, lon: loc.lon, ...(loc.place ? { place: loc.place.name ? `${loc.place.name}${loc.place.region ? `, ${loc.place.region}` : ""}${loc.place.countryCode ? `, ${loc.place.countryCode}` : ""}` : site.place } : {}) },
    riskScore: score,
    flags,
    forecast: {
      from: days[0]?.date ?? null, to: days[days.length - 1]?.date ?? null, days: days.length,
      tempMax: days.length ? maxOf(days.map((d) => Number(d.tempMax)).filter(Number.isFinite)) : null,
      tempMin: days.length ? minOf(days.map((d) => Number(d.tempMin)).filter(Number.isFinite)) : null,
      precipTotal: round(fcRain, 1),
      wettestDay: wettest ? { date: wettest.date, precipSum: wettest.precipSum, precipProbability: wettest.precipProbability ?? null } : null,
      gustiestDay: gustiest ? { date: gustiest.date, windGusts: gustiest.windGusts } : null,
      uvMax: days.length ? maxOf(days.map((d) => Number(d.uvIndex)).filter(Number.isFinite)) : null,
      unit: days[0]?.unit ?? null, windUnit: days[0]?.windUnit ?? null, precipUnit: days[0]?.precipUnit ?? "mm",
    },
    risks,
    heavyRain: pHeavy === null ? null : { date: probability.date, thresholdMm: HEAVY_RAIN_MM, probability: pHeavy, members: probability.members?.total ?? null },
    airQuality: aq ? { usAqi, category: aq.category ?? null, pm25: aq.pm25 ?? null, at: aq.time ?? null, timezone: aq.timezone ?? null } : null,
    vsLastYear: {
      from: hist[0]?.date ?? null, to: hist[hist.length - 1]?.date ?? null,
      tempMaxMeanDelta: fcMax !== null && lyMax !== null ? round(fcMax - lyMax, 1) : null,
      precipTotalDelta: hist.length ? round(fcRain - lyRain, 1) : null,
    },
  };
}

async function weatherRiskBrief(input, ctx) {
  const sites = weatherSitesOf(input);
  const units = input?.units === "fahrenheit" ? "fahrenheit" : "celsius";
  if (input?.units !== undefined && input.units !== "celsius" && input.units !== "fahrenheit") throw bad('"units" must be celsius or fahrenheit');
  const rules = RISK_RULES[units];
  const rows = await runUnits(sites, WEATHER_CONCURRENCY, async (site) => {
    // One place lookup per site; every leg then reads the same coordinates.
    const loc = await resolveLocation(site.place ? { place: site.place } : { lat: site.lat, lon: site.lon });
    const at = { lat: loc.lat, lon: loc.lon };
    // Step one: the daily forecast (forecast host) beside air quality (its own host).
    const [daily, air] = await Promise.all([
      runLeg("weather-daily", { ...at, days: 7, units }, ctx),
      runLeg("weather-air-quality", at, ctx),
    ]);
    const dates = (daily?.days || []).map((d) => d.date).filter(Boolean);
    if (!dates.length) throw Object.assign(new Error("the forecast came back with no days"), { statusCode: 502, leg: "weather-daily" });
    const wettest = daily.days.reduce((w, d) => (Number(d.precipSum) > Number(w.precipSum) ? d : w), daily.days[0]);
    // Step two: the hourly rules (forecast host, after the daily read has
    // ended) beside the archive and the ensemble, one host each.
    const [thresholds, history, probability] = await Promise.all([
      runLeg("weather-thresholds", { ...at, hours: 168, units, rules: rules.map(({ variable, op, value }) => ({ variable, op, value })) }, ctx),
      runLeg("weather-history", { ...at, start: yearEarlier(dates[0]), end: yearEarlier(dates[dates.length - 1]), units }, ctx),
      runLeg("weather-probability", { ...at, date: wettest.date, variable: "precipitation_sum", op: ">=", value: HEAVY_RAIN_MM }, ctx),
    ]);
    // Name each threshold row by its rule (the leg answers in rule order).
    const named = { ...thresholds, rules: (thresholds?.rules || []).map((r, i) => ({ ...r, key: rules[i]?.key })) };
    return weatherSiteRow(site, loc, { daily, thresholds: named, air, history, probability });
  }, (s) => s.name || s.place || `${s.lat},${s.lon}`);
  const ranking = rows.map((r, i) => ({ index: i, site: r.site.name || r.site.place || `${r.site.lat},${r.site.lon}`, riskScore: r.riskScore, flags: r.flags }))
    .sort((a, b) => b.riskScore - a.riskScore || a.index - b.index);
  const portfolio = {};
  for (const f of Object.keys(WEATHER_RISK_WEIGHTS)) portfolio[f] = rows.filter((r) => r.flags.includes(f)).length;
  return {
    product: "weather-risk-brief",
    generatedAt: new Date().toISOString(),
    units, sites: rows.length,
    portfolio: { sitesWithFlag: portfolio, highestRisk: ranking[0] ?? null, meanRiskScore: round(mean(rows.map((r) => r.riskScore)), 1) },
    ranking,
    rows,
    method: `riskScore adds ${Object.entries(WEATHER_RISK_WEIGHTS).map(([k, v]) => `${k} ${v}`).join(", ")} points (capped at 100) for each signal present: the threshold rules over the next 168 forecast hours, heavyRainLikely when at least ${HEAVY_RAIN_LIKELY * 100}% of ensemble members give ${HEAVY_RAIN_MM} mm or more on the wettest forecast day, poorAir when the current US AQI is above ${POOR_AIR_AQI}. vsLastYear compares the forecast days with the same dates a year earlier. Forecasts and ensemble output are raw model data, not station-calibrated.`,
    pricing: pricingFields(rows.length, WEATHER_RISK_LEGS),
    source: "computed from Open-Meteo forecast, air quality, archive and ensemble data (CC BY 4.0)",
    credits: weatherCredits(rows),
  };
}

/** The credits a weather-risk-brief answer carries: Open-Meteo's, the CAMS
 *  (air quality) and C3S (archive) Copernicus credits every site reads, and
 *  GeoNames' when a site was named by place (its coordinates and the place
 *  name in the row are GeoNames data, src/tools/weather-kit.js resolveLocation). */
export function weatherCredits(rows) {
  const byPlace = (rows || []).some((r) => typeof r?.site?.place === "string");
  return [OPEN_METEO_ATTRIBUTION, CAMS_CREDIT, C3S_CREDIT, ...(byPlace ? [GEONAMES_ATTRIBUTION] : [])];
}

// ---------------------------------------------------------------- filings
export const FILINGS_BRIEF_LEGS = Object.freeze(["company-financials", "edgar-filings", "edgar-insider-trades"]);
export const FILINGS_BRIEF_MAX_COMPANIES = 40;
const TICKER_RE = /^[A-Za-z][A-Za-z0-9.-]{0,9}$/;
// The most filings one edgar-filings call reads (its own limit).
const FILINGS_READ = 200;
// Companies read at once; each holds one read per upstream host at a time.
export const FILINGS_CONCURRENCY = 6;
const RECENT_SHOWN = 5;

/** The tickers a filings-brief body names, validated and deduplicated. */
export function filingTickersOf(input) {
  const raw = typeof input?.tickers === "string" ? input.tickers.split(",") : input?.tickers;
  if (!Array.isArray(raw) || raw.length === 0) throw bad(`"tickers" must be a list of 1 to ${FILINGS_BRIEF_MAX_COMPANIES} US stock tickers, for example ["MSFT","AAPL"]`);
  const seen = new Set(); // one pass, however long the list
  for (const [i, t] of raw.entries()) {
    const s = typeof t === "string" ? t.trim().toUpperCase() : "";
    if (!TICKER_RE.test(s)) throw bad(`tickers[${i}] must be a ticker such as "MSFT" (letters, digits, "." or "-", up to 10 characters)`);
    seen.add(s);
  }
  const out = [...seen];
  if (out.length > FILINGS_BRIEF_MAX_COMPANIES) throw bad(`"tickers" holds ${out.length} companies; one call takes at most ${FILINGS_BRIEF_MAX_COMPANIES}. Split the list across calls`);
  return out;
}
const filingUnitsCount = (input) => { try { return filingTickersOf(input).length; } catch { return 1; } };

const metric = (fin, label) => (fin?.metrics || []).find((m) => m.label === label) || null;
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/** One company's row from its legs' answers (pure; exported for tests). */
export function filingCompanyRow(ticker, { financials, filings, insiders }, now = Date.now()) {
  const annual = (label) => metric(financials, label)?.latestAnnual?.value ?? null;
  const quarterly = (label) => metric(financials, label)?.latestQuarterly?.value ?? null;
  const rev = annual("Revenue"), ni = annual("Net Income"), oi = annual("Operating Income");
  const assets = annual("Total Assets"), liab = annual("Total Liabilities"), eq = annual("Stockholders Equity");
  const list = Array.isArray(filings?.filings) ? filings.filings : [];
  const today = new Date(now).toISOString().slice(0, 10);
  const within = (f, d) => f.filingDate && daysBetween(f.filingDate, today) <= d;
  const latestOf = (forms) => list.find((f) => forms.includes(f.form))?.filingDate ?? null;
  const last10K = latestOf(["10-K", "10-K/A", "20-F", "40-F"]), last10Q = latestOf(["10-Q", "10-Q/A"]);
  const lastPeriodic = [last10K, last10Q].filter(Boolean).sort().pop() || null;
  const daysSincePeriodic = lastPeriodic ? daysBetween(lastPeriodic, today) : null;
  const eightK90 = list.filter((f) => f.form === "8-K" && within(f, 90)).length;
  const form4Total = Number.isFinite(insiders?.total) ? insiders.total : null;
  const netMargin = ratio(ni, rev), opMargin = ratio(oi, rev), leverage = ratio(liab, assets);
  const flags = [];
  if (Number.isFinite(ni) && ni < 0) flags.push("netLoss");
  if (Number.isFinite(eq) && eq < 0) flags.push("negativeEquity");
  if (leverage !== null && leverage > 0.8) flags.push("highLeverage");
  // Only when the filings read reach back 120 days (or are the whole list):
  // a filer busy enough to push its last report out of the window is unknown, not late.
  const oldest = list.length ? list[list.length - 1].filingDate : null;
  const windowCovers120 = list.length < FILINGS_READ || (oldest && daysBetween(oldest, today) >= 120);
  if ((daysSincePeriodic === null || daysSincePeriodic > 120) && windowCovers120) flags.push("noPeriodicReport120d");
  if (form4Total !== null && form4Total >= 60) flags.push("busyInsiderFiling");
  if (eightK90 >= 5) flags.push("frequent8K");
  return {
    ticker, cik: financials?.cik ?? filings?.cik ?? null, name: financials?.entityName ?? filings?.name ?? null,
    industry: filings?.sicDescription ?? null, exchanges: filings?.exchanges ?? [],
    flags,
    financials: {
      annual: { revenue: rev, netIncome: ni, operatingIncome: oi, totalAssets: assets, totalLiabilities: liab, stockholdersEquity: eq, epsBasic: annual("EPS (Basic)"), operatingCashFlow: annual("Operating Cash Flow"), period: metric(financials, "Revenue")?.latestAnnual?.period ?? metric(financials, "Total Assets")?.latestAnnual?.period ?? null },
      quarterly: { revenue: quarterly("Revenue"), netIncome: quarterly("Net Income"), period: metric(financials, "Revenue")?.latestQuarterly?.period ?? null },
      ratios: { netMargin: round(netMargin, 4), operatingMargin: round(opMargin, 4), liabilitiesToAssets: round(leverage, 4), equityToAssets: round(ratio(eq, assets), 4) },
    },
    filingActivity: {
      last10K, last10Q, daysSinceLatestPeriodicReport: daysSincePeriodic,
      eightKLast90Days: eightK90,
      recentFilings: list.slice(0, RECENT_SHOWN).map((f) => ({ form: f.form, filingDate: f.filingDate, url: f.url })),
      recentFilingsPartial: partialFields(list.length, Math.min(RECENT_SHOWN, list.length)),
      filingsRead: list.length,
      // A null last10K or last10Q means none among the filings read, which
      // reach back to this date; an active filer's older report can sit past it.
      oldestFilingRead: list.length ? list[list.length - 1].filingDate ?? null : null,
    },
    insiderActivity: {
      windowDays: insiders?.windowDays ?? 90, form4Filings: form4Total,
      filers: [...new Set((insiders?.trades || []).map((t) => (t.displayNames || [])[0]).filter(Boolean))].slice(0, 5),
      note: "Form 4 filings counted, not shares or direction",
    },
  };
}

async function filingsBrief(input, ctx) {
  const tickers = filingTickersOf(input);
  const rows = await runUnits(tickers, FILINGS_CONCURRENCY, async (ticker) => {
    // The financials and the filing list are read from one host, one after
    // the other; the Form 4 search is on its own host and runs beside them.
    const [[financials, filings], insiders] = await Promise.all([
      (async () => [await runLeg("company-financials", { ticker }, ctx), await runLeg("edgar-filings", { ticker, limit: FILINGS_READ }, ctx)])(),
      runLeg("edgar-insider-trades", { ticker, days: 90, limit: 20 }, ctx),
    ]);
    return filingCompanyRow(ticker, { financials, filings, insiders });
  }, (t) => t);
  const rankBy = (pick) => rows.map((r) => ({ ticker: r.ticker, value: pick(r) })).filter((x) => Number.isFinite(x.value)).sort((a, b) => b.value - a.value).map((x, i) => ({ rank: i + 1, ...x }));
  return {
    product: "filings-brief",
    generatedAt: new Date().toISOString(),
    companies: rows.length,
    peers: {
      byRevenue: rankBy((r) => r.financials.annual.revenue),
      byNetMargin: rankBy((r) => r.financials.ratios.netMargin),
      flagged: rows.filter((r) => r.flags.length).map((r) => ({ ticker: r.ticker, flags: r.flags })),
    },
    rows,
    method: "Values are the latest annual and quarterly XBRL facts as filed; ratios divide annual values. last10K and last10Q are read from the latest 200 filings (back to oldestFilingRead); null means none in that window. noPeriodicReport120d: no 10-K, 10-Q, 20-F or 40-F among them within 120 days. busyInsiderFiling: 60 or more Form 4 filings in 90 days. frequent8K: 5 or more 8-K filings in 90 days. highLeverage: liabilities above 80% of assets. Facts only; nothing here is investment advice.",
    pricing: pricingFields(rows.length, FILINGS_BRIEF_LEGS),
    source: "computed from SEC EDGAR (data.sec.gov submissions and XBRL company facts, efts.sec.gov full-text search; public domain)",
  };
}

// ---------------------------------------------------------------- tokens
export const TOKEN_DILIGENCE_LEGS = Object.freeze(["coin-profile", "coin-ohlc"]);
// Coins read at once; each holds one read at a time (both legs read one host).
export const TOKEN_CONCURRENCY = 4;
export const TOKEN_DILIGENCE_MAX_COINS = 20;
const COIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** The coin ids a token-diligence body names, validated and deduplicated. */
export function coinIdsOf(input) {
  const raw = typeof input?.coins === "string" ? input.coins.split(",") : input?.coins;
  if (!Array.isArray(raw) || raw.length === 0) throw bad(`"coins" must be a list of 1 to ${TOKEN_DILIGENCE_MAX_COINS} coin ids, for example ["bitcoin","chainlink"] (coin-search finds an id)`);
  const seen = new Set(); // one pass, however long the list
  for (const [i, c] of raw.entries()) {
    const s = typeof c === "string" ? c.trim().toLowerCase() : "";
    if (!COIN_ID_RE.test(s)) throw bad(`coins[${i}] must be a coin id such as "chainlink" (lowercase letters, digits and "-")`);
    seen.add(s);
  }
  const out = [...seen];
  if (out.length > TOKEN_DILIGENCE_MAX_COINS) throw bad(`"coins" holds ${out.length} coins; one call takes at most ${TOKEN_DILIGENCE_MAX_COINS}. Split the list across calls`);
  return out;
}
const coinUnitsCount = (input) => { try { return coinIdsOf(input).length; } catch { return 1; } };

/** Max peak-to-trough fall (percent) and annualized close-to-close volatility
 *  (percent) from candles (pure; exported for tests). */
export function candleStats(bars) {
  const closes = (bars || []).map((b) => Number(b.close)).filter((x) => Number.isFinite(x) && x > 0);
  let peak = -Infinity, maxDd = 0;
  // A bar's low is measured against the highs of the bars BEFORE it (and its
  // own open): within one bar the order of its high and low is unknown.
  for (const b of bars || []) {
    const hi = Number(b.high), lo = Number(b.low), open = Number(b.open);
    if (Number.isFinite(open) && open > peak) peak = open;
    if (Number.isFinite(lo) && peak > 0) maxDd = Math.max(maxDd, (peak - lo) / peak);
    if (Number.isFinite(hi) && hi > peak) peak = hi;
  }
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  let vol = null;
  if (rets.length >= 2 && bars.length >= 2) {
    const m = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1));
    const spanMs = Date.parse(bars[bars.length - 1].time) - Date.parse(bars[0].time);
    const stepDays = spanMs > 0 ? spanMs / 86_400_000 / (bars.length - 1) : null;
    vol = stepDays ? sd * Math.sqrt(365 / stepDays) * 100 : null;
  }
  return { maxDrawdownPct: closes.length ? round(maxDd * 100, 1) : null, volatilityAnnualizedPct: round(vol, 1), bars: (bars || []).length };
}

// Each row's market cap, kept beside the row for the ranking and never answered.
const rowCaps = new WeakMap();

/** One coin's row from its legs' answers (pure; exported for tests). The
 *  source's own figures (price, market cap, fully diluted value, volume, the
 *  all-time high, its percent changes, the supply counts, its global rank)
 *  are read to compute the ratios and flags and are not answered. */
export function tokenRow(id, { profile, ohlc }) {
  const m = profile?.market || {};
  const stats = candleStats(ohlc?.bars);
  const turnover = ratio(m.volume24h, m.marketCap), dilution = ratio(m.fullyDilutedValuation, m.marketCap);
  const supplyCap = Number.isFinite(m.maxSupply) && m.maxSupply > 0 ? m.maxSupply : m.totalSupply;
  const circulatingShare = ratio(m.circulatingSupply, supplyCap);
  const flags = [];
  if (dilution !== null && dilution > 2) flags.push("highDilution");
  if (turnover !== null && turnover < 0.01) flags.push("thinTurnover");
  if (Number.isFinite(m.athChangePct) && m.athChangePct <= -70) flags.push("farBelowATH");
  if (stats.volatilityAnnualizedPct !== null && stats.volatilityAnnualizedPct > 100) flags.push("highVolatility");
  if (stats.maxDrawdownPct !== null && stats.maxDrawdownPct > 60) flags.push("deepDrawdown1y");
  if (!Number.isFinite(m.marketCap) || m.marketCap <= 0) flags.push("noMarketCap");
  const contracts = Array.isArray(profile?.platforms) ? profile.platforms.filter((p) => p?.contract) : [];
  const row = {
    id, symbol: profile?.symbol ?? null, name: profile?.name ?? null,
    flags,
    supply: { circulatingShare: round(circulatingShare, 4) },
    computed: {
      turnover24h: round(turnover, 4), fdvToMarketCap: round(dilution, 3),
      return1yPct: Number.isFinite(ohlc?.summary?.changePct) ? round(ohlc.summary.changePct, 1) : null,
      maxDrawdown1yPct: stats.maxDrawdownPct, volatilityAnnualizedPct: stats.volatilityAnnualizedPct,
      candles: { days: ohlc?.days ?? 365, bars: stats.bars, granularity: ohlc?.granularity ?? null },
    },
    profile: { genesisDate: profile?.genesisDate ?? null, categories: (profile?.categories || []).slice(0, 5), homepage: profile?.links?.homepage ?? null, chains: contracts.length, contracts: contracts.slice(0, 5).map((p) => ({ platform: p.platform, contract: p.contract })), contractsPartial: partialFields(contracts.length, Math.min(5, contracts.length)) },
  };
  if (Number.isFinite(m.marketCap)) rowCaps.set(row, m.marketCap);
  return row;
}

async function tokenDiligence(input, ctx) {
  const coins = coinIdsOf(input);
  const rows = await runUnits(coins, TOKEN_CONCURRENCY, async (coin) => {
    // Both legs read one host, so the candles are read after the profile: a
    // coin holds one read at a time, the call at most TOKEN_CONCURRENCY, and
    // a coin whose profile fails sends no second read.
    const profile = await runLeg("coin-profile", { coin }, ctx);
    const ohlc = await runLeg("coin-ohlc", { coin, days: 365 }, ctx);
    return tokenRow(coin, { profile, ohlc });
  }, (c) => c);
  const rankBy = (pick, asc = false) => rows.map((r) => ({ id: r.id, value: pick(r) })).filter((x) => Number.isFinite(x.value)).sort((a, b) => (asc ? a.value - b.value : b.value - a.value)).map((x, i) => ({ rank: i + 1, ...x }));
  // The market-cap ranking keeps the order, never the market cap.
  const byMarketCap = rankBy((r) => rowCaps.get(r)).map(({ rank, id }) => ({ rank, id }));
  return {
    product: "token-diligence",
    generatedAt: new Date().toISOString(),
    coins: rows.length,
    comparison: {
      byMarketCap,
      byReturn1y: rankBy((r) => r.computed.return1yPct),
      byVolatilityLowFirst: rankBy((r) => r.computed.volatilityAnnualizedPct, true),
      flagged: rows.filter((r) => r.flags.length).map((r) => ({ id: r.id, flags: r.flags })),
    },
    rows,
    method: "byMarketCap orders the coins by market cap (the order only); supply.circulatingShare is circulating supply over the maximum supply (or the total where no maximum is set); turnover24h is 24h volume over market cap; fdvToMarketCap is fully diluted value over market cap; return1yPct is the change from the first one-year candle's open to the last one-year candle's close; maxDrawdown1yPct is the largest fall from a running high to a later candle's low over the one-year candles; volatilityAnnualizedPct is the standard deviation of close-to-close log returns scaled to a year. Flags: highDilution (fdvToMarketCap above 2), thinTurnover (below 0.01), farBelowATH (70% or more under the all-time high), highVolatility (above 100%), deepDrawdown1y (above 60%). Market facts only; nothing here is investment advice.",
    pricing: pricingFields(rows.length, TOKEN_DILIGENCE_LEGS),
    source: "computed from CoinGecko coin profiles and OHLC candles",
    credits: [COINGECKO_ATTRIBUTION],
  };
}

// ---------------------------------------------------------------- catalog
// Price per request: the rule over the units the body names (the 402 quotes
// the body); the list price is one unit's, the ceiling the most units a call
// takes. `count` never passes the ceiling: a body over it is unreadable (the
// handler refuses it, uncharged) and is quoted as one unit. `fromInput` is a
// one-unit body, quoted at the list price (the keep-alive buys it).
const quoted = (legs, count, max, fromInput) => ({
  price: usdText(bundlePriceUsd(1, legs, legPrice)),
  quote: (body) => bundlePriceUsd(count(body), legs, legPrice),
  quoteBasis: (body) => ({ units: count(body) }),
  quoteMaxUsd: bundlePriceUsd(max, legs, legPrice),
  fromInput,
});
const perUnit = (legs) => usdText(bundlePriceUsd(1, legs, legPrice));

// STARTING INPUT: each bundle declares `discovery.startingInput`, its smallest
// request (one unit), which quotes the list price. A surface that must show
// or buy one price for a tool priced per request reads it: a referral copy's
// request with no input runs it (src/referral-gate.js bareInputOf), where the
// published example, several units, would be quoted several times the list
// price.
const WEATHER_EXAMPLE_SITES = [
  { name: "Chicago DC", lat: 41.88, lon: -87.63 }, { name: "Houston DC", lat: 29.76, lon: -95.37 },
  { name: "Denver DC", lat: 39.74, lon: -104.99 }, { name: "Miami DC", lat: 25.76, lon: -80.19 },
  { name: "Seattle DC", lat: 47.61, lon: -122.33 }, { name: "Phoenix DC", lat: 33.45, lon: -112.07 },
];
const FILINGS_EXAMPLE = ["MSFT", "AAPL", "GOOGL", "AMZN", "META"];
// Two coins: the example is four reads of the market source, inside what its
// keyless host allows one address in a minute (a self-hosted server with no
// key, and the example sweep, read that host).
const COINS_EXAMPLE = ["bitcoin", "chainlink"];

export const BUNDLE_TOOLS = [
  {
    route: "POST /api/weather-risk-brief",
    name: "Weather risk brief (many sites)",
    slug: "weather-risk-brief",
    // The hosts its legs read (scripts/lib/upstream-outage.js reads this list).
    upstreamHosts: ["api.open-meteo.com", "archive-api.open-meteo.com", "air-quality-api.open-meteo.com", "ensemble-api.open-meteo.com", "geocoding-api.open-meteo.com"],
    category: "data",
    attribution: "open-meteo-copernicus-geonames",
    ...quoted(WEATHER_RISK_LEGS, weatherUnitsCount, WEATHER_RISK_MAX_SITES, { sites: [WEATHER_EXAMPLE_SITES[0]] }),
    description:
      `One 7-day weather risk read for up to ${WEATHER_RISK_MAX_SITES} sites in one call: per site the daily forecast, hour-by-hour checks for frost, heat, high gusts, intense rain and snow over the next 168 hours, current air quality, the same dates a year earlier, and the ensemble probability of ${HEAVY_RAIN_MM} mm or more of rain on the wettest forecast day; each site gets a 0-100 risk score from the signals present and the sites are ranked. Priced per site: the five weather tools it runs (${WEATHER_RISK_LEGS.join(", ")}) less ${Math.round(BUNDLE_DISCOUNT * 100)}%, ${perUnit(WEATHER_RISK_LEGS)} a site, quoted in the 402 for the sites you send. A site is {"lat","lon"} or {"place"} with an optional "name". Deterministic code over the forecast data, no model. ${ATTRIBUTIONS["open-meteo-copernicus-geonames"]}`,
    tags: ["weather", "risk", "portfolio", "sites", "logistics", "insurance", "forecast", "bundle"],
    discovery: {
      bodyType: "json",
      input: { sites: WEATHER_EXAMPLE_SITES },
      // The smallest request, one unit, quoted at the list price (see STARTING INPUT below).
      startingInput: { sites: WEATHER_EXAMPLE_SITES.slice(0, 1) },
      inputSchema: {
        properties: {
          sites: { type: "array", description: `1 to ${WEATHER_RISK_MAX_SITES} sites, each {"lat","lon"} or {"place"} with an optional "name" (a place name string also works)`, items: { type: "object", properties: { name: { type: "string", description: "Your label for the site (up to 80 characters)" }, lat: { type: "number", description: "Latitude, -90 to 90" }, lon: { type: "number", description: "Longitude, -180 to 180" }, place: { type: "string", description: "A city, town or region name instead of lat/lon" } } } },
          units: { type: "string", description: "celsius (default; wind km/h) or fahrenheit (wind mph); rain is always mm" },
        },
        required: ["sites"],
      },
      output: {
        example: {
          product: "weather-risk-brief", generatedAt: "2026-11-18T23:40:00.000Z", units: "celsius", sites: 6,
          portfolio: { sitesWithFlag: { frost: 2, heat: 0, highGusts: 1, intenseRain: 1, snow: 1, heavyRainLikely: 1, poorAir: 0 }, highestRisk: { index: 2, site: "Denver DC", riskScore: 55, flags: ["frost", "highGusts", "snow"] }, meanRiskScore: 20.8 },
          ranking: [{ index: 2, site: "Denver DC", riskScore: 55, flags: ["frost", "highGusts", "snow"] }, { index: 0, site: "Chicago DC", riskScore: 30, flags: ["frost", "heavyRainLikely"] }],
          rows: [{
            site: { name: "Denver DC", lat: 39.74, lon: -104.99 }, riskScore: 55, flags: ["frost", "highGusts", "snow"],
            forecast: { from: "2026-11-18", to: "2026-11-24", days: 7, tempMax: 14.2, tempMin: -9.1, precipTotal: 6.3, wettestDay: { date: "2026-11-21", precipSum: 4.8, precipProbability: 61 }, gustiestDay: { date: "2026-11-21", windGusts: 74.2 }, uvMax: 3.1, unit: "°C", windUnit: "km/h", precipUnit: "mm" },
            risks: { frost: { rule: "temperature < 0 °C", met: true, firstAt: "2026-11-19T03:00", hoursMet: 41 }, highGusts: { rule: "wind_gusts >= 70 km/h", met: true, firstAt: "2026-11-21T13:00", hoursMet: 3 } },
            heavyRain: { date: "2026-11-21", thresholdMm: 10, probability: 0.0732, members: 82 },
            airQuality: { usAqi: 41, category: "Good", pm25: 6.2, at: "2026-11-18T15:00", timezone: "America/Denver" },
            vsLastYear: { from: "2025-11-19", to: "2025-11-25", tempMaxMeanDelta: -2.4, precipTotalDelta: 3.1 },
          }],
          method: "riskScore adds frost 15, heat 20, highGusts 25, intenseRain 15, snow 15, heavyRainLikely 15, poorAir 10 points (capped at 100) for each signal present.",
          pricing: pricingFields(WEATHER_EXAMPLE_SITES.length, WEATHER_RISK_LEGS),
          source: "computed from Open-Meteo forecast, air quality, archive and ensemble data (CC BY 4.0)",
          credits: weatherCredits(WEATHER_EXAMPLE_SITES.map((site) => ({ site }))),
        },
      },
    },
    handler: weatherRiskBrief,
  },
  {
    route: "POST /api/filings-brief",
    name: "SEC filings brief (peer set)",
    slug: "filings-brief",
    upstreamHosts: ["data.sec.gov", "www.sec.gov", "efts.sec.gov"],
    category: "data",
    ...quoted(FILINGS_BRIEF_LEGS, filingUnitsCount, FILINGS_BRIEF_MAX_COMPANIES, { tickers: [FILINGS_EXAMPLE[0]] }),
    description:
      `One SEC EDGAR brief for up to ${FILINGS_BRIEF_MAX_COMPANIES} US public companies in one call: per company the latest annual and quarterly financials as filed (revenue, net and operating income, assets, liabilities, equity, EPS, operating cash flow) with margins and leverage computed, filing activity (latest 10-K and 10-Q, days since the latest periodic report, 8-K count over 90 days, the newest filings with links) and Form 4 filing activity over 90 days; flags for net loss, negative equity, high leverage, a missing periodic report, busy insider filing and frequent 8-Ks, with the set ranked by revenue and net margin. Priced per company: the three EDGAR tools it runs (${FILINGS_BRIEF_LEGS.join(", ")}) less ${Math.round(BUNDLE_DISCOUNT * 100)}%, ${perUnit(FILINGS_BRIEF_LEGS)} a company, quoted in the 402 for the tickers you send. Deterministic code over public-domain SEC data, no model; facts, not investment advice.`,
    tags: ["sec", "edgar", "filings", "financials", "peers", "10-k", "insider", "bundle"],
    discovery: {
      bodyType: "json",
      input: { tickers: FILINGS_EXAMPLE },
      startingInput: { tickers: FILINGS_EXAMPLE.slice(0, 1) },
      inputSchema: {
        properties: { tickers: { type: "array", items: { type: "string" }, description: `1 to ${FILINGS_BRIEF_MAX_COMPANIES} US stock tickers (a comma-separated string also works)` } },
        required: ["tickers"],
      },
      output: {
        example: {
          product: "filings-brief", generatedAt: "2026-11-18T23:40:00.000Z", companies: 5,
          peers: { byRevenue: [{ rank: 1, ticker: "AMZN", value: 716924000000 }, { rank: 2, ticker: "AAPL", value: 416161000000 }], byNetMargin: [{ rank: 1, ticker: "MSFT", value: 0.4031 }], flagged: [{ ticker: "META", flags: ["busyInsiderFiling"] }] },
          rows: [{
            ticker: "MSFT", cik: "0000789019", name: "MICROSOFT CORP", industry: "Services-Prepackaged Software", exchanges: ["Nasdaq"], flags: [],
            financials: { annual: { revenue: 331839000000, netIncome: 133749000000, operatingIncome: 155237000000, totalAssets: 758376000000, totalLiabilities: 315989000000, stockholdersEquity: 442387000000, epsBasic: 18, operatingCashFlow: 151893000000, period: "2026-06-30" }, quarterly: { revenue: 92279000000, netIncome: 36629000000, period: "2026-09-30" }, ratios: { netMargin: 0.4031, operatingMargin: 0.4678, liabilitiesToAssets: 0.4167, equityToAssets: 0.5833 } },
            filingActivity: { last10K: "2026-07-29", last10Q: "2026-10-28", daysSinceLatestPeriodicReport: 21, eightKLast90Days: 4, recentFilings: [{ form: "4", filingDate: "2026-11-16", url: "https://www.sec.gov/Archives/edgar/data/789019/000078901926000236/xslF345X06/form4.xml" }], recentFilingsPartial: { returned: 5, matched: 200, complete: false, truncated: true }, filingsRead: 200, oldestFilingRead: "2026-03-02" },
            insiderActivity: { windowDays: 90, form4Filings: 45, filers: ["Coleman Amy  (CIK 0002062356)"], note: "Form 4 filings counted, not shares or direction" },
          }],
          method: "Values are the latest annual and quarterly XBRL facts as filed; ratios divide annual values.",
          pricing: pricingFields(FILINGS_EXAMPLE.length, FILINGS_BRIEF_LEGS),
          source: "computed from SEC EDGAR (data.sec.gov submissions and XBRL company facts, efts.sec.gov full-text search; public domain)",
        },
      },
    },
    handler: filingsBrief,
  },
  {
    route: "POST /api/token-diligence",
    name: "Token diligence (coin list)",
    slug: "token-diligence",
    upstreamHosts: CG_API_HOSTS,
    category: "crypto",
    attribution: "coingecko",
    ...quoted(TOKEN_DILIGENCE_LEGS, coinUnitsCount, TOKEN_DILIGENCE_MAX_COINS, { coins: [COINS_EXAMPLE[0]] }),
    description:
      `One market diligence read for up to ${TOKEN_DILIGENCE_MAX_COINS} coins in one call: per coin the profile with turnover, dilution and circulating share computed from the market snapshot, a year of candles reduced to return, largest drawdown and annualized volatility, and contract addresses per chain; flags for high dilution, thin turnover, far below the all-time high, high volatility and a deep drawdown, with the list ranked by market cap (order only), one-year return and volatility. Ratios, ranks and flags only. Priced per coin: the two tools it runs (${TOKEN_DILIGENCE_LEGS.join(", ")}) less ${Math.round(BUNDLE_DISCOUNT * 100)}%, ${perUnit(TOKEN_DILIGENCE_LEGS)} a coin, quoted in the 402 for the coins you send. Coins by coin id (coin-search finds one). Deterministic code, no model; market facts, not investment advice. ${COINGECKO_ATTRIBUTION}`,
    tags: ["crypto", "token", "diligence", "volatility", "drawdown", "dilution", "portfolio", "bundle"],
    discovery: {
      bodyType: "json",
      input: { coins: COINS_EXAMPLE },
      startingInput: { coins: COINS_EXAMPLE.slice(0, 1) },
      inputSchema: {
        properties: { coins: { type: "array", items: { type: "string" }, description: `1 to ${TOKEN_DILIGENCE_MAX_COINS} coin ids as coin-search returns them (a comma-separated string also works)` } },
        required: ["coins"],
      },
      output: {
        example: {
          product: "token-diligence", generatedAt: "2026-11-18T23:40:00.000Z", coins: COINS_EXAMPLE.length,
          comparison: { byMarketCap: [{ rank: 1, id: "bitcoin" }], byReturn1y: [{ rank: 1, id: "bitcoin", value: -1.2 }], byVolatilityLowFirst: [{ rank: 1, id: "bitcoin", value: 41.7 }], flagged: [{ id: "chainlink", flags: ["farBelowATH", "deepDrawdown1y"] }] },
          rows: [{
            id: "bitcoin", symbol: "BTC", name: "Bitcoin", flags: [],
            supply: { circulatingShare: 0.9524 },
            computed: { turnover24h: 0.0211, fdvToMarketCap: 1.05, return1yPct: -1.2, maxDrawdown1yPct: 32.1, volatilityAnnualizedPct: 41.7, candles: { days: 365, bars: 92, granularity: "4d" } },
            profile: { genesisDate: "2009-01-03", categories: ["Cryptocurrency", "Layer 1 (L1)"], homepage: "https://bitcoin.org", chains: 0, contracts: [], contractsPartial: { returned: 0, matched: 0, complete: true, truncated: false } },
          }, {
            id: "chainlink", symbol: "LINK", name: "Chainlink", flags: ["farBelowATH"],
            supply: { circulatingShare: 0.7668 },
            computed: { turnover24h: 0.0264, fdvToMarketCap: 1.304, return1yPct: -34.1, maxDrawdown1yPct: 55.5, volatilityAnnualizedPct: 71.3, candles: { days: 365, bars: 92, granularity: "4d" } },
            profile: { genesisDate: "2017-09-16", categories: ["Infrastructure", "Oracle"], homepage: "https://chain.link/", chains: 89, contracts: [{ platform: "ethereum", contract: "0x514910771af9ca656af840dff83e8264ecf986ca" }], contractsPartial: { returned: 5, matched: 89, complete: false, truncated: true } },
          }],
          method: "turnover24h is 24h volume over market cap; fdvToMarketCap is fully diluted value over market cap.",
          pricing: pricingFields(COINS_EXAMPLE.length, TOKEN_DILIGENCE_LEGS),
          source: "computed from CoinGecko coin profiles and OHLC candles",
          credits: [COINGECKO_ATTRIBUTION],
        },
      },
    },
    handler: tokenDiligence,
  },
];

export const BUNDLE_LEGS = Object.freeze({ "weather-risk-brief": WEATHER_RISK_LEGS, "filings-brief": FILINGS_BRIEF_LEGS, "token-diligence": TOKEN_DILIGENCE_LEGS });
export const BUNDLE_MAX_UNITS = Object.freeze({ "weather-risk-brief": WEATHER_RISK_MAX_SITES, "filings-brief": FILINGS_BRIEF_MAX_COMPANIES, "token-diligence": TOKEN_DILIGENCE_MAX_COINS });

// Every upstream wait of a bundle is a leg's: each leg handler either reads
// with fixed timeouts the run's ceiling cuts short (the weather kits) or runs
// under a handler budget the ceiling caps (the filings and coin kits), and
// the one wait of the bundle's own, the pause before a leg's retry, is not
// taken when it would end after the ceiling. A caller that stops waiting at a
// deadline of its own can serve them (src/run-ceiling.js).
// Open-Meteo's licence asks for links to Open-Meteo and to the licence beside
// its data: every answer of these tools carries them (src/data-attribution.js).
openMeteoLicensed(BUNDLE_TOOLS);
markEndsAtCeiling(BUNDLE_TOOLS, ["weather-risk-brief", "filings-brief", "token-diligence"]);
// Resale terms (src/resale-terms.js): the diligence read is computed.
markResaleComputed(BUNDLE_TOOLS, ["token-diligence"]);

// Resale clearance (src/resale-terms.js): cleared for resale through a third party.
markResaleCleared(BUNDLE_TOOLS, ["weather-risk-brief"], "Open-Meteo commercial plan, CC BY 4.0");

// Resale clearance (src/resale-terms.js): cleared for resale through a third party.
markResaleCleared(BUNDLE_TOOLS, ["token-diligence"], MARKET_DATA_CLEARANCE);
// token-diligence answers what it computes, the flags, the profile and the
// credit, never the source's own figures per coin (tokenRow), on every surface
// alike, so the /ref and /aws copies serve the public answer as it is.

// Resale clearance (src/resale-terms.js): cleared for resale through a third party.
markResaleCleared(BUNDLE_TOOLS, ["filings-brief"], "SEC EDGAR public filings");

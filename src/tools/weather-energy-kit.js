// Weather energy and climate kit: deterministic code over Open-Meteo's
// archive, forecast, previous-runs, seasonal, satellite and climate APIs (CC BY 4.0),
// each read through the weather kit's one request builder (keyed host when
// OPEN_METEO_API_KEY is set, public host otherwise):
//   degree-days          heating, cooling and growing degree days for a date
//                        range, past days from the archive and the next 16
//                        days from the forecast
//   weather-anomaly      daily mean temperature and precipitation against the
//                        1991-2020 normal for the same days of the year
//   forecast-skill       how the forecast for one date moved across the last
//                        seven daily runs
//   seasonal-outlook     weekly (about 6 weeks) or monthly (about 6 months)
//                        temperature and precipitation against the model's own
//                        climate
//   solar-forecast       plane-of-array irradiation and PV energy by day for
//                        the next 1-16 days
//   solar-history        satellite irradiation and PV yield by month for a
//                        past range
//   wind-power-forecast  hub-height wind and the energy of a generic power
//                        curve by day for the next 1-16 days
//   climate-projection   per year, the median and range across seven CMIP6
//                        models of one measure, 1950 to 2050, read per
//                        0.25 degree cell (coordinates only)
// Every other tool takes lat/lon or a place name (src/tools/weather-kit.js).
import { maxOf, minOf, pushAll } from "../spread-safe.js";
import { markEndsAtCeiling } from "../run-ceiling.js";
import { ATTRIBUTIONS, OPEN_METEO_ATTRIBUTION, C3S_CREDIT, CMIP6_CREDIT, ECMWF_CREDIT, openMeteoLicensed } from "../data-attribution.js";
import { partialFields } from "../partial-answer.js";
import { notChargedHere } from "../not-charged.js";
import { admissionCallerOf, ANONYMOUS_CALLER, IN_PROCESS_CALLER } from "../dispatch-caller.js";
import { bad, openMeteoJson, checkLocation, resolveLocation, requireCoords, locationFields, tempUnitOf, LOCATION_PROPERTIES, cacheNote } from "./weather-kit.js";
import { satelliteSourcesFor, sourcesWithRecord, barredSatelliteCovers, mergeSatelliteHours, CLEARED_SATELLITE_SOURCES } from "./satellite-sources.js";

const DAY_MS = 86_400_000;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const round = (v, dp = 1) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** dp) / 10 ** dp : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const PLACE_HOST = "geocoding-api.open-meteo.com";

// --- inputs ----------------------------------------------------------------
function numberIn(v, name, dflt, min, max) {
  if (v === undefined || v === null || v === "") return dflt;
  if (typeof v !== "number" && typeof v !== "string") throw bad(`"${name}" must be a number`);
  if (typeof v === "string" && v.trim() === "") throw bad(`"${name}" must be a number`);
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`"${name}" must be a number from ${min} to ${max}`);
  return n;
}
function intIn(v, name, dflt, min, max) {
  const n = numberIn(v, name, dflt, min, max);
  if (!Number.isInteger(n)) throw bad(`"${name}" must be a whole number from ${min} to ${max}`);
  return n;
}
function dateIn(v, name) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.trim())) throw bad(`"${name}" must be YYYY-MM-DD`);
  const d = v.trim();
  const t = Date.parse(`${d}T00:00:00Z`);
  if (!Number.isFinite(t) || utcDay(t) !== d) throw bad(`"${name}" is not a valid calendar date`);
  return d;
}
const dayDiff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const addDays = (d, n) => utcDay(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS);

/** A date range: both ends given, or the default; end on or after start, at
 *  most `maxDays` long, inside [first, last]. */
export function rangeIn(i, { maxDays, first, last, defaultStart, defaultEnd }) {
  const start = dateIn(i?.start, "start") ?? defaultStart;
  const end = dateIn(i?.end, "end") ?? defaultEnd;
  if (end < start) throw bad('"end" must be on or after "start"');
  if (dayDiff(start, end) + 1 > maxDays) throw bad(`The range must be ${maxDays} days or fewer`);
  if (start < first) throw bad(`"start" must be ${first} or later`);
  if (end > last) throw bad(`"end" must be ${last} or earlier`);
  return { start, end, days: dayDiff(start, end) + 1 };
}

const toF = (c) => (c === null ? null : c * 9 / 5 + 32);
const tempOut = (c, unit, dp = 1) => round(unit === "fahrenheit" ? toF(c) : c, dp);
const deltaOut = (c, unit, dp = 1) => round(c === null ? null : unit === "fahrenheit" ? c * 9 / 5 : c, dp);
const tempLabel = (unit) => (unit === "fahrenheit" ? "°F" : "°C");

// --- degree-days -------------------------------------------------------------
export const DEGREE_DAY_FORECAST_DAYS = 16;
/** Degree days for one daily mean temperature (in the unit the bases are in). */
export function degreeDaysOf(mean, { base, gddBase }) {
  if (mean === null) return { hdd: null, cdd: null, gdd: null };
  return { hdd: round(Math.max(0, base - mean), 2), cdd: round(Math.max(0, mean - base), 2), gdd: round(Math.max(0, mean - gddBase), 2) };
}

async function dailyMeans(api, path, loc, start, end, unit) {
  const params = new URLSearchParams({
    latitude: loc.lat, longitude: loc.lon, start_date: start, end_date: end,
    daily: "temperature_2m_max,temperature_2m_min,temperature_2m_mean", temperature_unit: unit, timezone: "auto",
  });
  const data = await openMeteoJson(api, path, params);
  const d = data?.daily;
  if (!Array.isArray(d?.time)) throw bad("Open-Meteo returned no daily data", 502);
  return d.time.map((date, k) => {
    const hi = num(d.temperature_2m_max?.[k]), lo = num(d.temperature_2m_min?.[k]);
    // The degree-day convention: the mean of the day's high and low.
    return { date, tMax: hi, tMin: lo, tMean: hi !== null && lo !== null ? (hi + lo) / 2 : num(d.temperature_2m_mean?.[k]) };
  });
}

// --- weather-anomaly: the 1991-2020 normal per 0.25 degree cell ------------
// The normal for a day is the 30-year mean of the 15 days centered on it
// (1991-2020), read once per ERA5 cell (0.25 degrees, the archive's own grid)
// and kept in this process: a normal never changes, so a cell is read
// upstream once while it stays in the set. Concurrent first reads of a cell
// share one request. Bounded by count; the oldest cell leaves first.
export const NORMAL_START = "1991-01-01";
export const NORMAL_END = "2020-12-31";
export const NORMAL_WINDOW_DAYS = 7; // each side
export const NORMALS_CACHE_MAX = 500;
const normalsCache = new Map(); // cell -> { temp: Float64Array(365), precip: Float64Array(365) }
const normalsInFlight = new Map();
export function _resetNormalsCache() { normalsCache.clear(); normalsInFlight.clear(); }
export const cellOf = (lat, lon) => ({ lat: Math.round(lat * 4) / 4, lon: Math.round(lon * 4) / 4 });
// Day of a 365-day year (0-364); February 29 is read as February 28.
const MONTH_START = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
export function doyOf(date) {
  const m = Number(date.slice(5, 7)), d = Number(date.slice(8, 10));
  return MONTH_START[m - 1] + Math.min(d, m === 2 ? 28 : 31) - 1;
}
/** Per-day normals from 30 years of daily values (dates YYYY-MM-DD). */
export function normalsFrom(times, temps, precips) {
  const tSum = new Float64Array(365), tN = new Float64Array(365), pSum = new Float64Array(365), pN = new Float64Array(365);
  for (let k = 0; k < times.length; k++) {
    const doy = doyOf(String(times[k]));
    const t = num(temps?.[k]), p = num(precips?.[k]);
    if (t !== null) { tSum[doy] += t; tN[doy] += 1; }
    if (p !== null) { pSum[doy] += p; pN[doy] += 1; }
  }
  const temp = new Float64Array(365), precip = new Float64Array(365);
  for (let doy = 0; doy < 365; doy++) {
    let ts = 0, tn = 0, ps = 0, pn = 0;
    for (let w = -NORMAL_WINDOW_DAYS; w <= NORMAL_WINDOW_DAYS; w++) {
      const j = (doy + w + 365) % 365;
      ts += tSum[j]; tn += tN[j]; ps += pSum[j]; pn += pN[j];
    }
    temp[doy] = tn ? ts / tn : NaN;
    precip[doy] = pn ? ps / pn : NaN;
  }
  return { temp, precip };
}
export async function normalsFor(cell) {
  const key = `${cell.lat},${cell.lon}`;
  const kept = normalsCache.get(key);
  if (kept) { normalsCache.delete(key); normalsCache.set(key, kept); return kept; }
  if (normalsInFlight.has(key)) return normalsInFlight.get(key);
  const read = (async () => {
    const params = new URLSearchParams({ latitude: cell.lat, longitude: cell.lon, start_date: NORMAL_START, end_date: NORMAL_END, daily: "temperature_2m_mean,precipitation_sum", timezone: "GMT" });
    const data = await openMeteoJson("archive", "/v1/archive", params);
    const d = data?.daily;
    if (!Array.isArray(d?.time) || d.time.length < 365) throw bad("Open-Meteo returned no climate normal for this location", 502);
    const out = normalsFrom(d.time, d.temperature_2m_mean, d.precipitation_sum);
    normalsCache.set(key, out);
    while (normalsCache.size > NORMALS_CACHE_MAX) normalsCache.delete(normalsCache.keys().next().value);
    return out;
  })();
  normalsInFlight.set(key, read);
  try { return await read; } finally { normalsInFlight.delete(key); }
}

// --- climate-projection: yearly aggregates per 0.25 degree cell --------------
// Open-Meteo's Climate API serves daily values of seven CMIP6 HighResMIP
// models from 1950 to 2050 (terms: open-meteo.com/en/docs/climate-api, CC BY
// 4.0 with a credit to CMIP6 and to Open-Meteo; both ride every answer). A
// call names one measure and at most CLIMATE_MAX_YEARS years, so the size of
// its one upstream read is known. The read is made at the point of the same
// 0.25 degree cell weather-anomaly uses, and what is kept is the yearly
// aggregate per model, by cell, measure and year, in this process: a model
// run never changes, so calls inside a cell share a year once it is read.
// A call reads at most once: the span from its first missing year to its
// last. Concurrent first reads of one span share one request. A failed read
// keeps nothing. Bounded by count; the oldest cell and measure leaves first.
export const CLIMATE_FIRST_YEAR = 1950;
export const CLIMATE_LAST_YEAR = 2050;
export const CLIMATE_MAX_YEARS = 10;
export const CLIMATE_CACHE_MAX = 500;
// A model's year counts when nearly all of its days hold a value.
export const CLIMATE_MIN_DAYS = 358;
export const CLIMATE_HOT_DAY_C = 30;
export const CLIMATE_HEAVY_RAIN_MM = 20;
export const CLIMATE_DRY_DAY_MM = 1;
export const CLIMATE_MODELS = Object.freeze([
  { id: "CMCC_CM2_VHR4", model: "CMCC-CM2-VHR4", institution: "Fondazione Centro Euro-Mediterraneo sui Cambiamenti Climatici (Italy)" },
  { id: "FGOALS_f3_H", model: "FGOALS-f3-H", institution: "Chinese Academy of Sciences (China)" },
  { id: "HiRAM_SIT_HR", model: "HiRAM-SIT-HR", institution: "Research Center for Environmental Changes, Academia Sinica (Taiwan)" },
  { id: "MRI_AGCM3_2_S", model: "MRI-AGCM3-2-S", institution: "Meteorological Research Institute (Japan)" },
  { id: "EC_Earth3P_HR", model: "EC-Earth3P-HR", institution: "EC-Earth consortium (Europe)" },
  { id: "MPI_ESM1_2_XR", model: "MPI-ESM1-2-XR", institution: "Max Planck Institute for Meteorology (Germany)" },
  { id: "NICAM16_8S", model: "NICAM16-8S", institution: "Japan Agency for Marine-Earth Science and Technology (Japan)" },
].map(Object.freeze));
// measure -> the daily field read and the yearly metrics made from it.
// `temp` marks a metric that is a temperature (converted for units=fahrenheit).
export const CLIMATE_VARIABLES = Object.freeze({
  temperature_mean: { daily: "temperature_2m_mean", metrics: { mean: { temp: true, label: "annual mean of the daily mean temperature" } } },
  temperature_max: { daily: "temperature_2m_max", metrics: { mean: { temp: true, label: "annual mean of the daily high" }, hotDays: { label: `days with a high of ${CLIMATE_HOT_DAY_C} °C (${CLIMATE_HOT_DAY_C * 9 / 5 + 32} °F) or more` } } },
  temperature_min: { daily: "temperature_2m_min", metrics: { mean: { temp: true, label: "annual mean of the daily low" }, frostDays: { label: "days with a low under 0 °C (32 °F)" } } },
  precipitation: { daily: "precipitation_sum", metrics: { total: { label: "annual precipitation, mm" }, heavyRainDays: { label: `days with ${CLIMATE_HEAVY_RAIN_MM} mm or more` }, longestDrySpellDays: { label: `longest run of days under ${CLIMATE_DRY_DAY_MM} mm inside the calendar year` } } },
});
export const CLIMATE_NOTE = "Climate model output, not a forecast, a measurement or advice: seven CMIP6 HighResMIP model runs on a high-emissions pathway (close to RCP8.5), downscaled and bias-corrected by Open-Meteo. A single year is one model's weather, not a prediction for that year; compare multi-year periods and read the range across models.";
const climateCache = new Map(); // "lat,lon|variable" -> Map(year -> { modelId: metrics | null })
const climateInFlight = new Map();
export function _resetClimateCache() { climateCache.clear(); climateInFlight.clear(); }
export function _climateCacheStats() { return { entries: climateCache.size, years: [...climateCache.values()].reduce((a, m) => a + m.size, 0) }; }

/** One model's yearly metrics from its daily values (°C or mm): year -> metrics, or null for a year it does not cover. */
export function climateYearly(variable, times, values) {
  const byYear = new Map();
  for (let k = 0; k < times.length; k++) {
    const y = Number(String(times[k]).slice(0, 4));
    let r = byYear.get(y);
    if (!r) { r = { n: 0, sum: 0, count: 0, run: 0, longest: 0 }; byYear.set(y, r); }
    const v = num(values?.[k]);
    if (v === null) { r.run = 0; continue; }
    r.n += 1; r.sum += v;
    if (variable === "temperature_max") { if (v >= CLIMATE_HOT_DAY_C) r.count += 1; }
    else if (variable === "temperature_min") { if (v < 0) r.count += 1; }
    else if (variable === "precipitation") {
      if (v >= CLIMATE_HEAVY_RAIN_MM) r.count += 1;
      if (v < CLIMATE_DRY_DAY_MM) { r.run += 1; if (r.run > r.longest) r.longest = r.run; } else r.run = 0;
    }
  }
  const out = new Map();
  for (const [y, r] of byYear) {
    if (r.n < CLIMATE_MIN_DAYS) { out.set(y, null); continue; }
    if (variable === "precipitation") out.set(y, { total: r.sum, heavyRainDays: r.count, longestDrySpellDays: r.longest });
    else if (variable === "temperature_max") out.set(y, { mean: r.sum / r.n, hotDays: r.count });
    else if (variable === "temperature_min") out.set(y, { mean: r.sum / r.n, frostDays: r.count });
    else out.set(y, { mean: r.sum / r.n });
  }
  return out;
}

async function climateYears(cell, variable, startYear, endYear) {
  const key = `${cell.lat},${cell.lon}|${variable}`;
  let kept = climateCache.get(key);
  if (kept) { climateCache.delete(key); climateCache.set(key, kept); }
  const want = [];
  for (let y = startYear; y <= endYear; y++) want.push(y);
  const missing = want.filter((y) => !kept?.has(y));
  if (missing.length) {
    const lo = missing[0], hi = missing[missing.length - 1];
    const flightKey = `${key}|${lo}-${hi}`;
    let read = climateInFlight.get(flightKey);
    if (!read) {
      read = (async () => {
        const field = CLIMATE_VARIABLES[variable].daily;
        const params = new URLSearchParams({ latitude: cell.lat, longitude: cell.lon, start_date: `${lo}-01-01`, end_date: `${hi}-12-31`, daily: field, models: CLIMATE_MODELS.map((m) => m.id).join(","), timezone: "GMT" });
        const data = await openMeteoJson("climate", "/v1/climate", params);
        const d = data?.daily;
        if (!Array.isArray(d?.time) || d.time.length < CLIMATE_MIN_DAYS) throw bad("Open-Meteo returned no climate model data for this location", 502);
        const perModel = CLIMATE_MODELS.map((m) => [m.id, climateYearly(variable, d.time, d[`${field}_${m.id}`])]);
        const years = new Map();
        for (let y = lo; y <= hi; y++) years.set(y, Object.fromEntries(perModel.map(([id, byYear]) => [id, byYear.get(y) ?? null])));
        // An answer in which no model covers any year is a failed read, and is not kept.
        if (![...years.values()].some((row) => Object.values(row).some(Boolean))) throw bad("Open-Meteo returned no climate model data for this location", 502);
        const into = climateCache.get(key) ?? new Map();
        for (const [y, row] of years) into.set(y, row);
        climateCache.delete(key);
        climateCache.set(key, into);
        while (climateCache.size > CLIMATE_CACHE_MAX) climateCache.delete(climateCache.keys().next().value);
        return years;
      })();
      climateInFlight.set(flightKey, read);
      read.then(() => {}, () => {}).finally(() => climateInFlight.delete(flightKey));
    }
    const got = await read;
    // This call's own read answers it even when the cell has since left the set.
    kept = new Map([...(climateCache.get(key) ?? kept ?? []), ...got]);
  }
  return want.map((y) => ({ year: y, byModel: kept.get(y) }));
}
const medianOf = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// --- forecast-skill ----------------------------------------------------------
export const SKILL_LEADS = 7;
const SKILL_FIRST = "2024-01-01";
function dayStats(hourly, field, times, date) {
  const vals = [];
  for (let k = 0; k < times.length; k++) if (String(times[k]).startsWith(date)) { const v = num(hourly[field]?.[k]); if (v !== null) vals.push(v); }
  if (vals.length < 20) return null; // a day with most hours missing is not a day
  return vals;
}

// --- solar -------------------------------------------------------------------
const SOLAR_PROPERTIES = Object.freeze({
  tilt: { type: "number", description: "Panel tilt from horizontal, 0-90 degrees (default 30)" },
  azimuth: { type: "number", description: "Panel azimuth, -180 to 180 degrees: 0 faces south, -90 east, 90 west, 180 north (default 0)" },
  capacityKw: { type: "number", description: "System size in kW peak, 0.001-1000000 (default 1)" },
  performanceRatio: { type: "number", description: "Share of plane-of-array energy delivered as AC, 0.1-1 (default 0.8)" },
});
function solarIn(i) {
  return {
    tilt: numberIn(i?.tilt, "tilt", 30, 0, 90),
    azimuth: numberIn(i?.azimuth, "azimuth", 0, -180, 180),
    capacityKw: numberIn(i?.capacityKw, "capacityKw", 1, 0.001, 1_000_000),
    performanceRatio: numberIn(i?.performanceRatio, "performanceRatio", 0.8, 0.1, 1),
  };
}
/** Sums hourly plane-of-array irradiance (W/m², each the mean of its hour) by a key of its time. */
export function sumIrradiance(times, values, keyOf) {
  const out = new Map();
  for (let k = 0; k < times.length; k++) {
    const key = keyOf(String(times[k]));
    const row = out.get(key) ?? { whM2: 0, hours: 0, missing: 0, peak: null };
    const v = num(values?.[k]);
    if (v === null) row.missing += 1; else { row.whM2 += v; row.hours += 1; if (row.peak === null || v > row.peak) row.peak = v; }
    out.set(key, row);
  }
  return out;
}
// solar-history's satellite sources (src/tools/satellite-sources.js): the
// answer credits each source whose hours it used.
function solarCredit(sources) {
  return [...new Set(sources.map((s) => s.credit))].join(" ");
}
const SOLAR_HISTORY_CREDIT = [...new Set(CLEARED_SATELLITE_SOURCES.map((s) => s.credit))].join(" ");
// A call no cleared source can answer is refused before any read and is not
// charged: a 422 (never settled on any rail) whose reason field is the fixed
// word (src/refusal-reason.js SOURCE_REFUSALS), with a next step.
const SOLAR_COVERS = "This tool covers Europe, Africa, the Middle East, India and the Americas; Alaska and Hawaii are outside it.";
const SOLAR_PLACES_FIX = "Ask for a place in Europe, Africa, the Middle East, India or the Americas outside Alaska and Hawaii.";
// The 1983 climate record (CM SAF SARAH-3) stops at about 65N: a place farther
// north in its longitudes (northern Scandinavia, northern Iceland) is read
// from 2025 only, and its refusal says why.
const SARAH_NORTH_NOTE = " The record from 1983 stops at about 65N; farther north, as in northern Scandinavia and northern Iceland, records start in 2025.";
const pastClimateRecordNorth = (lat, lon) => lat > 65 && Math.abs(lon) <= 65;
function solarRefusal(word, message, fix) {
  return Object.assign(bad(message, 422), { sourceRefusal: word, charged: false, fix });
}
// A refusal that follows the read. Whether the archive holds irradiance for a
// covered place and range is known only by reading it, and that refusal is not
// charged, so a caller could repeat such reads for free with places and ranges
// that come back empty. Each one is counted under every key the caller's
// request carries (its signed key and its client address, an IPv6 one as its
// /64: src/dispatch-caller.js), as is a refusal by place after a place name
// was looked up, and a caller holding
// SOLAR_REFUSED_READS_PER_HOUR of them in the last hour under any key is
// answered 429 before any read (place lookup included), not charged, until
// the oldest leaves the hour. An answered call is never counted; a request
// that names no caller is not bounded here (it holds no key of its own).
export const SOLAR_REFUSED_READS_PER_HOUR = 6;
const REFUSED_WINDOW_MS = 3600_000, REFUSED_KEYS_MAX = 20_000;
const refusedReads = new Map(); // caller key -> times of its refusals after a read, oldest first
const refusalKeys = () => admissionCallerOf(null).filter((k) => k !== ANONYMOUS_CALLER && k !== IN_PROCESS_CALLER);
const liveTimes = (k, now) => { const ts = (refusedReads.get(k) || []).filter((t) => now - t < REFUSED_WINDOW_MS); if (ts.length) refusedReads.set(k, ts); else refusedReads.delete(k); return ts; };
function assertSolarReadAllowed(now = Date.now()) {
  let waitMs = 0;
  for (const k of refusalKeys()) {
    const ts = liveTimes(k, now);
    if (ts.length >= SOLAR_REFUSED_READS_PER_HOUR) waitMs = Math.max(waitMs, REFUSED_WINDOW_MS - (now - ts[ts.length - SOLAR_REFUSED_READS_PER_HOUR]));
  }
  if (!waitMs) return;
  const retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
  throw Object.assign(bad(`This caller's last ${SOLAR_REFUSED_READS_PER_HOUR} solar-history reads in the hour came back with no irradiance, so no further read is made for ${Math.ceil(retryAfter / 60)} min.${notChargedHere()}`, 429), { retryAfter, charged: false });
}
function countSolarRefusedRead(now = Date.now()) {
  for (const k of refusalKeys()) {
    const ts = liveTimes(k, now);
    refusedReads.delete(k);
    refusedReads.set(k, [...ts, now].slice(-SOLAR_REFUSED_READS_PER_HOUR));
  }
  while (refusedReads.size > REFUSED_KEYS_MAX) refusedReads.delete(refusedReads.keys().next().value);
}
export const __resetSolarRefusedReadsForTest = () => refusedReads.clear();
const SOLAR_METHOD = "Energy = plane-of-array irradiation (kWh/m²) x capacityKw x performanceRatio, the standard yield estimate at 1 kW/m² test conditions. It assumes no shading, snow or curtailment.";

// --- wind --------------------------------------------------------------------
export const HUB_HEIGHTS = Object.freeze([80, 120, 180]);
/** The share of rated power a generic three-region curve gives at `v` m/s. */
export function powerShare(v, { cutIn, rated, cutOut }) {
  if (v === null || v < cutIn || v > cutOut) return 0;
  if (v >= rated) return 1;
  return (v ** 3 - cutIn ** 3) / (rated ** 3 - cutIn ** 3);
}
const WIND_METHOD = "A generic power curve, not a named turbine's: no output below cutIn or above cutOut, full output from rated to cutOut, and output rising with the cube of wind speed between cutIn and rated. Hourly wind at hub height from the forecast; no wake, availability or loss factors.";
/** The input checks of climate-projection, run before payment and before any source is read. */
function readClimateProjectionInput(i) {
  const { lat, lon } = requireCoords(i);
  const variable = i.variable === undefined || i.variable === null || i.variable === "" ? "temperature_mean" : i.variable;
  if (typeof variable !== "string" || !Object.hasOwn(CLIMATE_VARIABLES, variable)) throw bad(`"variable" must be one of: ${Object.keys(CLIMATE_VARIABLES).join(", ")}`);
  const unit = tempUnitOf(i.units);
  const endYear = intIn(i.endYear, "endYear", CLIMATE_LAST_YEAR, CLIMATE_FIRST_YEAR, CLIMATE_LAST_YEAR);
  const startYear = intIn(i.startYear, "startYear", Math.max(CLIMATE_FIRST_YEAR, endYear - CLIMATE_MAX_YEARS + 1), CLIMATE_FIRST_YEAR, CLIMATE_LAST_YEAR);
  if (endYear < startYear) throw bad('"endYear" must be on or after "startYear"');
  if (endYear - startYear + 1 > CLIMATE_MAX_YEARS) throw bad(`The range must be ${CLIMATE_MAX_YEARS} years or fewer; call again for further years`);
  return { lat, lon, variable, unit, endYear, startYear };
}
/** The input checks of wind-power-forecast, run before payment and before any source is read. */
function readWindPowerForecastInput(i) {
  const days = intIn(i.days, "days", 7, 1, 16);
  const hubHeight = intIn(i.hubHeight, "hubHeight", 120, 80, 180);
  if (!HUB_HEIGHTS.includes(hubHeight)) throw bad(`"hubHeight" must be one of: ${HUB_HEIGHTS.join(", ")}`);
  const capacityKw = numberIn(i.capacityKw, "capacityKw", 1000, 0.001, 10_000_000);
  const curve = { cutIn: numberIn(i.cutIn, "cutIn", 3, 0, 20), rated: numberIn(i.rated, "rated", 12, 1, 40), cutOut: numberIn(i.cutOut, "cutOut", 25, 1, 60) };
  if (!(curve.cutIn < curve.rated && curve.rated <= curve.cutOut)) throw bad('The curve needs cutIn < rated <= cutOut');
  return { days, hubHeight, capacityKw, curve };
}
/** The input checks of solar-history, run before payment and before any source is read. */
function readSolarHistoryInput(i) {
  const yesterday = utcDay(Date.now() - DAY_MS);
  const { start, end } = rangeIn(i, { maxDays: 366, first: "1983-01-01", last: yesterday, defaultStart: addDays(yesterday, -364), defaultEnd: yesterday });
  const sys = solarIn(i);
  return { start, end, sys };
}
/** The input checks of solar-forecast, run before payment and before any source is read. */
function readSolarForecastInput(i) {
  const days = intIn(i.days, "days", 7, 1, 16);
  const sys = solarIn(i);
  return { days, sys };
}
/** The input checks of seasonal-outlook, run before payment and before any source is read. */
function readSeasonalOutlookInput(i) {
  const unit = tempUnitOf(i.units);
  const period = String(i.period ?? "weekly").trim().toLowerCase() || "weekly";
  if (period !== "weekly" && period !== "monthly") throw bad('"period" must be weekly or monthly');
  return { unit, period };
}
/** The input checks of forecast-skill, run before payment and before any source is read. */
function readForecastSkillInput(i) {
  const unit = tempUnitOf(i.units);
  const now = Date.now();
  const date = dateIn(i.date, "date") ?? utcDay(now);
  const last = utcDay(now + 16 * DAY_MS);
  if (date < SKILL_FIRST || date > last) throw bad(`"date" must be between ${SKILL_FIRST} and ${last}`);
  return { unit, date };
}
/** The input checks of weather-anomaly, run before payment and before any source is read. */
function readWeatherAnomalyInput(i) {
  const unit = tempUnitOf(i.units);
  const yesterday = utcDay(Date.now() - DAY_MS);
  const { start, end } = rangeIn(i, { maxDays: 31, first: "1940-01-01", last: yesterday, defaultStart: addDays(yesterday, -30), defaultEnd: yesterday });
  return { unit, start, end };
}
/** The input checks of degree-days, run before payment and before any source is read. */
function readDegreeDaysInput(i) {
  const unit = tempUnitOf(i.units);
  const now = Date.now(), today = utcDay(now), yesterday = utcDay(now - DAY_MS);
  const { start, end } = rangeIn(i, { maxDays: 366, first: "1940-01-01", last: addDays(today, DEGREE_DAY_FORECAST_DAYS - 1), defaultStart: addDays(yesterday, -29), defaultEnd: yesterday });
  const base = numberIn(i.base, "base", unit === "fahrenheit" ? 65 : 18, -100, 150);
  const gddBase = numberIn(i.gddBase, "gddBase", unit === "fahrenheit" ? 50 : 10, -100, 150);
  return { unit, today, yesterday, start, end, base, gddBase };
}

export const WEATHER_ENERGY_TOOLS = [
  {
    route: "GET /api/degree-days",
    name: "Degree days (heating, cooling, growing)",
    slug: "degree-days",
    upstreamHosts: ["archive-api.open-meteo.com", "api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo-c3s",
    category: "data",
    price: "$0.004",
    description:
      `Heating, cooling and growing degree days for any place and date range: per day and in total, past days from the reanalysis archive (1940 on) and up to ${DEGREE_DAY_FORECAST_DAYS} days ahead from the forecast, each day labeled past or forecast. Bases are yours (defaults 18 °C or 65 °F, growing base 10 °C or 50 °F); the daily mean is the average of the high and low. By coordinates or place name. ${cacheNote("archive")} ?place=Chicago&start=2025-01-01&end=2025-01-31. ${ATTRIBUTIONS["open-meteo-c3s"]}`,
    tags: ["weather", "degree-days", "hdd", "cdd", "gdd", "energy", "agriculture"],
    discovery: {
      input: { lat: 41.8781, lon: -87.6298, start: "2025-01-01", end: "2025-01-31" },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          start: { type: "string", description: "First day, YYYY-MM-DD (default 30 days ago)" },
          end: { type: "string", description: `Last day, YYYY-MM-DD, up to ${DEGREE_DAY_FORECAST_DAYS - 1} days ahead (default yesterday); at most 366 days in all` },
          base: { type: "number", description: "Heating and cooling base temperature (default 18 °C or 65 °F)" },
          gddBase: { type: "number", description: "Growing degree day base temperature (default 10 °C or 50 °F)" },
          units: { type: "string", description: "celsius (default) or fahrenheit; bases are in the same unit" },
        },
        required: [],
      },
      output: {
        example: {
          lat: 41.8781, lon: -87.6298, start: "2025-01-01", end: "2025-01-31", units: "°C", base: 18, gddBase: 10,
          totals: { hdd: 728.8, cdd: 0, gdd: 0, days: 31, pastDays: 31, forecastDays: 0 },
          days: [{ date: "2025-01-01", kind: "past", tMax: 0.8, tMin: -3.6, tMean: -1.4, hdd: 19.4, cdd: 0, gdd: 0 }],
          method: "Daily mean = (high + low) / 2; HDD = max(0, base - mean), CDD = max(0, mean - base), GDD = max(0, mean - gddBase).",
          source: "archive-api.open-meteo.com and api.open-meteo.com (CC BY 4.0)",
          credit: C3S_CREDIT,
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readDegreeDaysInput(i); },
    handler: async (i) => {
      const { unit, today, yesterday, start, end, base, gddBase } = readDegreeDaysInput(i);
      const loc = await resolveLocation(i);
      const rows = [];
      if (start <= yesterday) pushAll(rows, (await dailyMeans("archive", "/v1/archive", loc, start, end < yesterday ? end : yesterday, unit)).map((r) => ({ ...r, kind: "past" })));
      if (end >= today) pushAll(rows, (await dailyMeans("forecast", "/v1/forecast", loc, start > today ? start : today, end, unit)).map((r) => ({ ...r, kind: "forecast" })));
      const days = rows.map((r) => ({ date: r.date, kind: r.kind, tMax: round(r.tMax), tMin: round(r.tMin), tMean: round(r.tMean, 2), ...degreeDaysOf(r.tMean, { base, gddBase }) }));
      const sum = (k) => round(days.reduce((a, d) => a + (d[k] ?? 0), 0), 1);
      const read = days.filter((d) => d.tMean !== null);
      if (!read.length) throw bad("Open-Meteo returned no temperatures for this range", 502);
      return {
        ...locationFields(loc), start, end, units: tempLabel(unit), base, gddBase,
        totals: { hdd: sum("hdd"), cdd: sum("cdd"), gdd: sum("gdd"), days: days.length, pastDays: days.filter((d) => d.kind === "past").length, forecastDays: days.filter((d) => d.kind === "forecast").length, ...(read.length < days.length ? { daysMissing: days.length - read.length } : {}) },
        days,
        method: "Daily mean = (high + low) / 2; HDD = max(0, base - mean), CDD = max(0, mean - base), GDD = max(0, mean - gddBase).",
        source: "archive-api.open-meteo.com and api.open-meteo.com (CC BY 4.0)",
        credit: C3S_CREDIT,
      };
    },
  },
  {
    route: "GET /api/weather-anomaly",
    name: "Weather anomaly vs the 1991-2020 normal",
    slug: "weather-anomaly",
    upstreamHosts: ["archive-api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo-c3s",
    category: "data",
    price: "$0.005",
    description:
      `How a past stretch of up to 31 days compared with the 1991-2020 normal at any place: each day's mean temperature beside its normal and the difference, and the period's mean anomaly, precipitation total and its share of normal. The normal for a day is the 30-year mean of the 15 days centered on it, from the reanalysis archive at the 0.25 degree cell. By coordinates or place name. ?place=Chicago&start=2025-01-01&end=2025-01-31. ${ATTRIBUTIONS["open-meteo-c3s"]}`,
    tags: ["weather", "anomaly", "climate", "normal", "historical", "temperature"],
    discovery: {
      // The 402 has no room for it beside its text; /openapi.json lists it.
      listingOmitsOutputFields: ["precipUnit"],
      input: { lat: 41.8781, lon: -87.6298, start: "2025-01-01", end: "2025-01-31" },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          start: { type: "string", description: "First day, YYYY-MM-DD, 1940 or later (default 30 days before yesterday)" },
          end: { type: "string", description: "Last day, YYYY-MM-DD, yesterday at the latest (default yesterday); at most 31 days in all" },
          units: { type: "string", description: "celsius (default) or fahrenheit; precipitation in mm" },
        },
        required: [],
      },
      output: {
        example: {
          lat: 41.8781, lon: -87.6298, start: "2025-01-01", end: "2025-01-31", units: "°C", precipUnit: "mm",
          normal: { period: "1991-2020", cell: { lat: 42, lon: -87.75 }, windowDays: 15 },
          summary: { meanTemp: -5.4, normalMeanTemp: -3.9, anomaly: -1.5, precipitation: 60.5, normalPrecipitation: 57.4, precipitationPercentOfNormal: 105, daysWarmer: 14, daysColder: 17 },
          days: [{ date: "2025-01-01", temp: -0.4, normal: -2.4, anomaly: 2, precipitation: 0.3, normalPrecipitation: 2 }],
          source: "archive-api.open-meteo.com (CC BY 4.0)",
          credit: C3S_CREDIT,
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readWeatherAnomalyInput(i); },
    handler: async (i) => {
      const { unit, start, end } = readWeatherAnomalyInput(i);
      const loc = await resolveLocation(i);
      const cell = cellOf(loc.lat, loc.lon);
      const params = new URLSearchParams({ latitude: loc.lat, longitude: loc.lon, start_date: start, end_date: end, daily: "temperature_2m_mean,precipitation_sum", timezone: "GMT" });
      const [data, normals] = await Promise.all([openMeteoJson("archive", "/v1/archive", params), normalsFor(cell)]);
      const d = data?.daily;
      if (!Array.isArray(d?.time) || !d.time.length) throw bad("Open-Meteo returned no daily data", 502);
      const days = d.time.map((date, k) => {
        const t = num(d.temperature_2m_mean?.[k]), p = num(d.precipitation_sum?.[k]);
        const doy = doyOf(String(date));
        const nt = Number.isFinite(normals.temp[doy]) ? normals.temp[doy] : null, np = Number.isFinite(normals.precip[doy]) ? normals.precip[doy] : null;
        return { date, t, p, nt, np };
      });
      const read = days.filter((x) => x.t !== null && x.nt !== null);
      if (!read.length) throw bad("Open-Meteo returned no temperatures for this range", 502);
      const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
      const pRead = days.filter((x) => x.p !== null && x.np !== null);
      const pTotal = pRead.reduce((a, x) => a + x.p, 0), pNormal = pRead.reduce((a, x) => a + x.np, 0);
      return {
        ...locationFields(loc), start, end, units: tempLabel(unit), precipUnit: "mm",
        normal: { period: "1991-2020", cell, windowDays: 2 * NORMAL_WINDOW_DAYS + 1 },
        summary: {
          meanTemp: tempOut(mean(read.map((x) => x.t)), unit), normalMeanTemp: tempOut(mean(read.map((x) => x.nt)), unit),
          anomaly: deltaOut(mean(read.map((x) => x.t - x.nt)), unit),
          precipitation: round(pTotal), normalPrecipitation: round(pNormal),
          precipitationPercentOfNormal: pNormal > 0 ? Math.round((pTotal / pNormal) * 100) : null,
          daysWarmer: read.filter((x) => x.t > x.nt).length, daysColder: read.filter((x) => x.t < x.nt).length,
        },
        days: days.map((x) => ({ date: x.date, temp: tempOut(x.t, unit), normal: tempOut(x.nt, unit), anomaly: x.t === null || x.nt === null ? null : deltaOut(x.t - x.nt, unit), precipitation: round(x.p), normalPrecipitation: round(x.np) })),
        source: "archive-api.open-meteo.com (CC BY 4.0)",
        credit: C3S_CREDIT,
      };
    },
  },
  {
    route: "GET /api/forecast-skill",
    name: "Forecast stability across runs",
    slug: "forecast-skill",
    upstreamHosts: ["previous-runs-api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo",
    category: "data",
    price: "$0.005",
    description:
      `How the forecast for one date moved across the last ${SKILL_LEADS} daily runs at any place: the high, low and precipitation each run forecast for that date, by lead time in days, with the spread across runs and the change from the oldest run to the newest. For dates from ${SKILL_FIRST} to 16 days ahead. By coordinates or place name. ${cacheNote("previousRuns")} ?place=New York&date=2026-12-05. ${OPEN_METEO_ATTRIBUTION}`,
    tags: ["weather", "forecast", "stability", "previous-runs", "prediction-markets", "temperature"],
    discovery: {
      input: { lat: 40.7128, lon: -74.006 },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          date: { type: "string", description: `The forecast date, YYYY-MM-DD, ${SKILL_FIRST} to 16 days ahead (default today, UTC)` },
          units: { type: "string", description: "celsius (default) or fahrenheit; precipitation in mm" },
        },
        required: [],
      },
      output: {
        example: {
          lat: 40.7128, lon: -74.006, date: "2026-12-01", timezone: "America/New_York", units: "°C", precipUnit: "mm",
          runs: [
            { leadDays: 0, issued: "2026-12-01", tempMax: 6.2, tempMin: 1.4, precipitation: 0 },
            { leadDays: 3, issued: "2026-11-28", tempMax: 7.9, tempMin: 2.2, precipitation: 1.2 },
            { leadDays: 7, issued: "2026-11-24", tempMax: 9.1, tempMin: 3.5, precipitation: 3.4 },
          ],
          spread: { tempMax: 2.9, tempMin: 2.1, precipitation: 3.4 },
          change: { fromLeadDays: 7, toLeadDays: 0, tempMax: -2.9, tempMin: -2.1, precipitation: -3.4 },
          method: "leadDays N is the run made N days before the date (0 is the newest). Each value is the day's high, low or total from that run's hourly forecast in the location's time zone. Raw model output at the grid point.",
          source: "previous-runs-api.open-meteo.com (CC BY 4.0)",
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readForecastSkillInput(i); },
    handler: async (i) => {
      const { unit, date } = readForecastSkillInput(i);
      const loc = await resolveLocation(i);
      const leads = Array.from({ length: SKILL_LEADS + 1 }, (_, n) => n);
      const field = (base, n) => (n === 0 ? base : `${base}_previous_day${n}`);
      const params = new URLSearchParams({
        latitude: loc.lat, longitude: loc.lon, start_date: date, end_date: date, timezone: "auto", temperature_unit: unit,
        hourly: leads.flatMap((n) => [field("temperature_2m", n), field("precipitation", n)]).join(","),
      });
      const data = await openMeteoJson("previousRuns", "/v1/forecast", params);
      const h = data?.hourly;
      if (!Array.isArray(h?.time)) throw bad("Open-Meteo returned no hourly data", 502);
      const runs = [];
      for (const n of leads) {
        const t = dayStats(h, field("temperature_2m", n), h.time, date);
        if (!t) continue;
        const p = dayStats(h, field("precipitation", n), h.time, date);
        runs.push({ leadDays: n, issued: addDays(date, -n), tempMax: round(maxOf(t)), tempMin: round(minOf(t)), precipitation: p ? round(p.reduce((a, b) => a + b, 0)) : null });
      }
      if (!runs.length) return { ...locationFields(loc), date, timezone: data.timezone ?? null, units: tempLabel(unit), found: false, runs: [], note: "No run forecast this date at this location yet.", source: "previous-runs-api.open-meteo.com (CC BY 4.0)" };
      const spreadOf = (k) => { const v = runs.map((r) => r[k]).filter((x) => x !== null); return v.length ? round(maxOf(v) - minOf(v)) : null; };
      const newest = runs[0], oldest = runs[runs.length - 1];
      const diff = (k) => (newest[k] === null || oldest[k] === null ? null : round(newest[k] - oldest[k]));
      return {
        ...locationFields(loc), date, timezone: data.timezone ?? null, units: tempLabel(unit), precipUnit: "mm",
        runs,
        spread: { tempMax: spreadOf("tempMax"), tempMin: spreadOf("tempMin"), precipitation: spreadOf("precipitation") },
        change: runs.length > 1 ? { fromLeadDays: oldest.leadDays, toLeadDays: newest.leadDays, tempMax: diff("tempMax"), tempMin: diff("tempMin"), precipitation: diff("precipitation") } : null,
        method: "leadDays N is the run made N days before the date (0 is the newest). Each value is the day's high, low or total from that run's hourly forecast in the location's time zone. Raw model output at the grid point.",
        source: "previous-runs-api.open-meteo.com (CC BY 4.0)",
      };
    },
  },
  {
    route: "GET /api/seasonal-outlook",
    name: "Seasonal outlook (weekly and monthly)",
    slug: "seasonal-outlook",
    upstreamHosts: ["seasonal-api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo-ecmwf",
    category: "data",
    price: "$0.005",
    description:
      `Seasonal outlook for any place: weekly for about 6 weeks or monthly for about 6 months, each period's mean temperature and precipitation and their anomaly against the model's own climate for that time of year, from the ECMWF extended-range and seasonal ensembles. By coordinates or place name. ${cacheNote("seasonal")} ?place=Des Moines&period=monthly. ${ATTRIBUTIONS["open-meteo-ecmwf"]}`,
    tags: ["weather", "seasonal", "outlook", "long-range", "anomaly", "agriculture", "energy"],
    discovery: {
      input: { lat: 41.5868, lon: -93.625, period: "monthly" },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          period: { type: "string", enum: ["weekly", "monthly"], description: "weekly (default; about 6 weeks) or monthly (about 6 months)" },
          units: { type: "string", description: "celsius (default) or fahrenheit; precipitation in mm per period" },
        },
        required: [],
      },
      output: {
        example: {
          lat: 41.5868, lon: -93.625, period: "monthly", units: "°C", precipUnit: "mm",
          periods: [{ start: "2026-12-01", tempMean: -3.9, tempAnomaly: 1.2, precipitation: 31.4, precipitationAnomaly: 4.1 }],
          method: "Each anomaly is the ensemble mean against the model's own climate for the same weeks or months of the year. Raw model output at the grid point.",
          source: "seasonal-api.open-meteo.com (ECMWF, CC BY 4.0)",
          credit: ECMWF_CREDIT,
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readSeasonalOutlookInput(i); },
    handler: async (i) => {
      const { unit, period } = readSeasonalOutlookInput(i);
      const loc = await resolveLocation(i);
      const params = new URLSearchParams({ latitude: loc.lat, longitude: loc.lon, [period]: "temperature_2m_mean,temperature_2m_anomaly,precipitation_mean,precipitation_anomaly" });
      const data = await openMeteoJson("seasonal", "/v1/seasonal", params);
      const s = data?.[period];
      if (!Array.isArray(s?.time)) throw bad("Open-Meteo returned no seasonal data", 502);
      const periods = s.time.map((start, k) => ({
        start,
        tempMean: tempOut(num(s.temperature_2m_mean?.[k]), unit), tempAnomaly: deltaOut(num(s.temperature_2m_anomaly?.[k]), unit),
        precipitation: round(num(s.precipitation_mean?.[k])), precipitationAnomaly: round(num(s.precipitation_anomaly?.[k])),
      })).filter((r) => r.tempMean !== null || r.tempAnomaly !== null || r.precipitation !== null);
      if (!periods.length) throw bad("Open-Meteo returned no seasonal values for this location", 502);
      return {
        ...locationFields(loc), period, units: tempLabel(unit), precipUnit: "mm", periods,
        method: "Each anomaly is the ensemble mean against the model's own climate for the same weeks or months of the year. Raw model output at the grid point.",
        source: "seasonal-api.open-meteo.com (ECMWF, CC BY 4.0)",
        credit: ECMWF_CREDIT,
      };
    },
  },
  {
    route: "GET /api/solar-forecast",
    name: "Solar PV forecast",
    slug: "solar-forecast",
    upstreamHosts: ["api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo",
    category: "data",
    price: "$0.004",
    description:
      `Solar PV forecast for any place for the next 1-16 days: plane-of-array irradiation for your panel tilt and azimuth, the expected energy for your system size and performance ratio, and the peak hour, by day and in total. By coordinates or place name. ${cacheNote("forecast")} ?place=Phoenix&days=7&tilt=25&capacityKw=5. ${OPEN_METEO_ATTRIBUTION}`,
    tags: ["weather", "solar", "pv", "irradiance", "energy", "forecast"],
    discovery: {
      input: { lat: 33.4484, lon: -112.074, days: 7, tilt: 25, capacityKw: 5 },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          days: { type: "number", description: "Forecast days, 1-16 (default 7)" },
          ...SOLAR_PROPERTIES,
        },
        required: [],
      },
      output: {
        example: {
          lat: 33.4484, lon: -112.074, timezone: "America/Phoenix",
          system: { tilt: 25, azimuth: 0, capacityKw: 5, performanceRatio: 0.8 },
          totals: { irradiationKwhM2: 38.6, energyKwh: 154.4, days: 7 },
          days: [{ date: "2026-12-01", irradiationKwhM2: 5.6, energyKwh: 22.4, peakWm2: 812, peakHour: "2026-12-01T12:00" }],
          method: SOLAR_METHOD,
          source: "api.open-meteo.com (CC BY 4.0)",
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readSolarForecastInput(i); },
    handler: async (i) => {
      const { days, sys } = readSolarForecastInput(i);
      const loc = await resolveLocation(i);
      const params = new URLSearchParams({ latitude: loc.lat, longitude: loc.lon, hourly: "global_tilted_irradiance", tilt: sys.tilt, azimuth: sys.azimuth, forecast_days: days, timezone: "auto" });
      const data = await openMeteoJson("forecast", "/v1/forecast", params);
      const h = data?.hourly;
      if (!Array.isArray(h?.time) || !h.time.length) throw bad("Open-Meteo returned no hourly data", 502);
      const byDay = sumIrradiance(h.time, h.global_tilted_irradiance, (t) => t.slice(0, 10));
      const peakAt = new Map();
      for (let k = 0; k < h.time.length; k++) { const v = num(h.global_tilted_irradiance?.[k]), d = String(h.time[k]).slice(0, 10); if (v !== null && v === byDay.get(d)?.peak && !peakAt.has(d)) peakAt.set(d, h.time[k]); }
      const rows = [...byDay.entries()].map(([date, r]) => ({ date, irradiationKwhM2: round(r.whM2 / 1000, 2), energyKwh: round((r.whM2 / 1000) * sys.capacityKw * sys.performanceRatio, 2), peakWm2: round(r.peak, 0), peakHour: peakAt.get(date) ?? null, ...(r.missing ? { hoursMissing: r.missing } : {}) }));
      const tot = (k) => round(rows.reduce((a, r) => a + (r[k] ?? 0), 0), 2);
      return {
        ...locationFields(loc), timezone: data.timezone ?? null, system: sys,
        totals: { irradiationKwhM2: tot("irradiationKwhM2"), energyKwh: tot("energyKwh"), days: rows.length },
        days: rows, method: SOLAR_METHOD, source: "api.open-meteo.com (CC BY 4.0)",
      };
    },
  },
  {
    route: "GET /api/solar-history",
    name: "Solar PV history (satellite)",
    slug: "solar-history",
    upstreamHosts: ["satellite-api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo",
    category: "data",
    price: "$0.005",
    description:
      `Solar resource for any past range up to a year in Europe, Africa, the Middle East, India and the Americas (Alaska and Hawaii outside): plane-of-array irradiation for your tilt and azimuth and PV yield per kW peak by month, with the year's total, best and worst months, for siting and finance. Read from geostationary satellite records of EUMETSAT and NOAA and a radiation product Deutscher Wetterdienst derives from them; none of them endorses this tool. Records reach back to 1983 over Africa, the Middle East, Europe south of about 65N and South America east of 65W, and start in 2025 in northern Scandinavia, northern Iceland, India and the rest of the Americas, and a place or range outside them answers 422 (reason source_not_cleared or out_of_record) with no read; an error answer is never settled on x402. By coordinates or place name. ${cacheNote("satellite")} ?place=Madrid&start=2024-01-01&end=2024-12-31. ${SOLAR_HISTORY_CREDIT} ${OPEN_METEO_ATTRIBUTION}`,
    tags: ["weather", "solar", "pv", "satellite", "irradiance", "history", "siting"],
    discovery: {
      input: { lat: 40.4168, lon: -3.7038, start: "2024-01-01", end: "2024-12-31", tilt: 30 },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          start: { type: "string", description: "First day, YYYY-MM-DD, 1983 or later (default one year before yesterday)" },
          end: { type: "string", description: "Last day, YYYY-MM-DD (default yesterday); at most 366 days in all" },
          ...SOLAR_PROPERTIES,
        },
        required: [],
      },
      output: {
        example: {
          lat: 40.4168, lon: -3.7038, start: "2024-01-01", end: "2024-12-31",
          system: { tilt: 30, azimuth: 0, capacityKw: 1, performanceRatio: 0.8 },
          totals: { irradiationKwhM2: 1952.8, energyKwh: 1562.2, yieldKwhPerKwp: 1562.2, hoursMissing: 0 },
          months: [{ month: "2024-01", irradiationKwhM2: 96.2, energyKwh: 77, yieldKwhPerKwp: 77 }],
          best: { month: "2024-07", yieldKwhPerKwp: 186.4 }, worst: { month: "2024-01", yieldKwhPerKwp: 77 },
          method: SOLAR_METHOD,
          source: "satellite-api.open-meteo.com (CC BY 4.0)",
          credit: CLEARED_SATELLITE_SOURCES[0].credit,
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readSolarHistoryInput(i); },
    handler: async (i) => {
      const { start, end, sys } = readSolarHistoryInput(i);
      assertSolarReadAllowed();
      const loc = await resolveLocation(i);
      // Only cleared satellite sources are read, each named in `models`; a
      // place none of them covers is answered here, with no read.
      const sources = satelliteSourcesFor(Number(loc.lat), Number(loc.lon));
      // A place name was looked up (a read) before these refusals: they count too.
      if (loc.place && (!sources.length || !sourcesWithRecord(sources, start, end).length)) countSolarRefusedRead();
      if (!sources.length) {
        if (barredSatelliteCovers(Number(loc.lat), Number(loc.lon))) throw solarRefusal("source_not_cleared", `The only satellite record over this place is one whose terms do not allow commercial use, so it is not read.${notChargedHere()} ${SOLAR_COVERS}`, SOLAR_PLACES_FIX);
        throw solarRefusal("out_of_record", `No satellite record this tool reads covers this place.${notChargedHere()} ${SOLAR_COVERS}`, SOLAR_PLACES_FIX);
      }
      if (!sourcesWithRecord(sources, start, end).length) {
        const first = sources.map((s) => s.since).sort()[0];
        throw solarRefusal("out_of_record", `The satellite records this tool reads for this place begin in ${first.slice(0, 7)}, after this range.${pastClimateRecordNorth(Number(loc.lat), Number(loc.lon)) ? SARAH_NORTH_NOTE : ""}${notChargedHere()}`, `Ask for a range that ends on or after ${first}.`);
      }
      const params = new URLSearchParams({ latitude: loc.lat, longitude: loc.lon, hourly: "global_tilted_irradiance,is_day", tilt: sys.tilt, azimuth: sys.azimuth, start_date: start, end_date: end, timezone: "auto", models: sources.map((s) => s.model).join(",") });
      const data = await openMeteoJson("satellite", "/v1/archive", params);
      const h = data?.hourly;
      if (!Array.isArray(h?.time) || !h.time.length) { countSolarRefusedRead(); throw bad("Open-Meteo returned no satellite data", 502); }
      const merged = mergeSatelliteHours(h, sources);
      const credit = solarCredit(merged.used);
      const byMonth = sumIrradiance(h.time, merged.values, (t) => t.slice(0, 7));
      const months = [...byMonth.entries()].filter(([, r]) => r.hours > 0).map(([month, r]) => {
        const kwhM2 = r.whM2 / 1000, energy = kwhM2 * sys.capacityKw * sys.performanceRatio;
        return { month, irradiationKwhM2: round(kwhM2, 1), energyKwh: round(energy, 1), yieldKwhPerKwp: round(energy / sys.capacityKw, 1), ...(r.missing ? { hoursMissing: r.missing } : {}) };
      });
      const missing = [...byMonth.values()].reduce((a, r) => a + r.missing, 0);
      if (!months.length) countSolarRefusedRead();
      if (!months.length) throw solarRefusal("out_of_record", `The satellite records this tool reads hold no irradiance for this place and range.${notChargedHere()}`, "Ask for a later range, or a place in Africa, the Middle East, Europe south of about 65N or South America east of 65W for years before 2025.");
      const tot = (k) => round(months.reduce((a, m) => a + m[k], 0), 1);
      const ranked = [...months].sort((a, b) => b.yieldKwhPerKwp - a.yieldKwhPerKwp);
      return {
        ...locationFields(loc), start, end, system: sys,
        totals: { irradiationKwhM2: tot("irradiationKwhM2"), energyKwh: tot("energyKwh"), yieldKwhPerKwp: tot("yieldKwhPerKwp"), hoursMissing: missing },
        months,
        best: { month: ranked[0].month, yieldKwhPerKwp: ranked[0].yieldKwhPerKwp }, worst: { month: ranked.at(-1).month, yieldKwhPerKwp: ranked.at(-1).yieldKwhPerKwp },
        method: SOLAR_METHOD, source: "satellite-api.open-meteo.com (CC BY 4.0)", credit,
      };
    },
  },
  {
    route: "GET /api/wind-power-forecast",
    name: "Wind power forecast",
    slug: "wind-power-forecast",
    upstreamHosts: ["api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo",
    category: "data",
    price: "$0.004",
    description:
      `Wind power forecast for any place for the next 1-16 days: hub-height wind at 80, 120 or 180 m and the energy and capacity factor of a generic turbine power curve you can tune (cut-in, rated and cut-out speeds), by day and in total, with the hours above cut-out. By coordinates or place name. ${cacheNote("forecast")} ?place=Amarillo&days=7&hubHeight=120&capacityKw=3000. ${OPEN_METEO_ATTRIBUTION}`,
    tags: ["weather", "wind", "wind-power", "energy", "forecast", "turbine"],
    discovery: {
      input: { lat: 35.222, lon: -101.8313, days: 7, hubHeight: 120, capacityKw: 3000 },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          days: { type: "number", description: "Forecast days, 1-16 (default 7)" },
          hubHeight: { type: "number", enum: [...HUB_HEIGHTS], description: "Hub height in meters: 80, 120 (default) or 180" },
          capacityKw: { type: "number", description: "Rated power in kW, 0.001-10000000 (default 1000)" },
          cutIn: { type: "number", description: "Cut-in wind speed, m/s (default 3)" },
          rated: { type: "number", description: "Rated wind speed, m/s (default 12)" },
          cutOut: { type: "number", description: "Cut-out wind speed, m/s (default 25)" },
        },
        required: [],
      },
      output: {
        example: {
          lat: 35.222, lon: -101.8313, timezone: "America/Chicago",
          turbine: { hubHeight: 120, capacityKw: 3000, cutIn: 3, rated: 12, cutOut: 25 },
          totals: { energyKwh: 201600, capacityFactor: 0.4, hours: 168, hoursAboveCutOut: 0 },
          days: [{ date: "2026-12-01", meanWindMs: 9.2, maxWindMs: 14.1, energyKwh: 34200, capacityFactor: 0.475, hoursAboveCutOut: 0 }],
          method: WIND_METHOD,
          source: "api.open-meteo.com (CC BY 4.0)",
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readWindPowerForecastInput(i); },
    handler: async (i) => {
      const { days, hubHeight, capacityKw, curve } = readWindPowerForecastInput(i);
      const loc = await resolveLocation(i);
      const field = `wind_speed_${hubHeight}m`;
      const params = new URLSearchParams({ latitude: loc.lat, longitude: loc.lon, hourly: field, wind_speed_unit: "ms", forecast_days: days, timezone: "auto" });
      const data = await openMeteoJson("forecast", "/v1/forecast", params);
      const h = data?.hourly;
      if (!Array.isArray(h?.time) || !h.time.length) throw bad("Open-Meteo returned no hourly data", 502);
      const byDay = new Map();
      for (let k = 0; k < h.time.length; k++) {
        const d = String(h.time[k]).slice(0, 10);
        const r = byDay.get(d) ?? { sum: 0, n: 0, max: null, share: 0, above: 0, missing: 0 };
        const v = num(h[field]?.[k]);
        if (v === null) r.missing += 1;
        else { r.sum += v; r.n += 1; if (r.max === null || v > r.max) r.max = v; r.share += powerShare(v, curve); if (v > curve.cutOut) r.above += 1; }
        byDay.set(d, r);
      }
      const rows = [...byDay.entries()].filter(([, r]) => r.n > 0).map(([date, r]) => ({
        date, meanWindMs: round(r.sum / r.n), maxWindMs: round(r.max), energyKwh: round(r.share * capacityKw, 0), capacityFactor: round(r.share / r.n, 3), hoursAboveCutOut: r.above, ...(r.missing ? { hoursMissing: r.missing } : {}),
      }));
      if (!rows.length) throw bad(`Open-Meteo returned no ${hubHeight} m wind for this location`, 502);
      const hours = [...byDay.values()].reduce((a, r) => a + r.n, 0), share = [...byDay.values()].reduce((a, r) => a + r.share, 0);
      return {
        ...locationFields(loc), timezone: data.timezone ?? null,
        turbine: { hubHeight, capacityKw, ...curve },
        totals: { energyKwh: round(share * capacityKw, 0), capacityFactor: round(share / hours, 3), hours, hoursAboveCutOut: rows.reduce((a, r) => a + r.hoursAboveCutOut, 0) },
        days: rows, method: WIND_METHOD, source: "api.open-meteo.com (CC BY 4.0)",
      };
    },
  },
  {
    route: "GET /api/climate-projection",
    name: "Climate projection by year, 1950-2050",
    slug: "climate-projection",
    upstreamHosts: ["climate-api.open-meteo.com"],
    attribution: "open-meteo-cmip6",
    category: "data",
    price: "$0.005",
    description:
      `Climate model projection for any point on land, ${CLIMATE_FIRST_YEAR} to ${CLIMATE_LAST_YEAR}: for each year, the median and range across seven CMIP6 high-resolution models of one measure (mean, high or low temperature with hot or frost days, or precipitation with heavy-rain days and the longest dry spell), plus each model's mean over the period. Up to ${CLIMATE_MAX_YEARS} years a call, by coordinates, read at the 0.25 degree cell. Model output on a high-emissions pathway, not a forecast or advice. ?lat=41.88&lon=-87.63&startYear=2041&endYear=2050&variable=temperature_max. ${ATTRIBUTIONS["open-meteo-cmip6"]}`,
    tags: ["climate", "projection", "cmip6", "climate-risk", "temperature", "precipitation", "weather"],
    discovery: {
      input: { lat: 41.8781, lon: -87.6298, startYear: 2041, endYear: 2050, variable: "temperature_max" },
      inputSchema: {
        properties: {
          lat: { type: "number", description: "Latitude, -90 to 90" },
          lon: { type: "number", description: "Longitude, -180 to 180" },
          startYear: { type: "integer", description: `First year, ${CLIMATE_FIRST_YEAR} to ${CLIMATE_LAST_YEAR} (default: ${CLIMATE_MAX_YEARS - 1} years before endYear)` },
          endYear: { type: "integer", description: `Last year, ${CLIMATE_FIRST_YEAR} to ${CLIMATE_LAST_YEAR} (default ${CLIMATE_LAST_YEAR}); at most ${CLIMATE_MAX_YEARS} years in all` },
          variable: { type: "string", enum: Object.keys(CLIMATE_VARIABLES), description: "The measure: temperature_mean (default), temperature_max (with hot days), temperature_min (with frost days) or precipitation (with heavy-rain days and the longest dry spell)" },
          units: { type: "string", description: "celsius (default) or fahrenheit for temperatures; precipitation in mm" },
        },
        required: ["lat", "lon"],
      },
      output: {
        example: {
          lat: 41.8781, lon: -87.6298, cell: { lat: 42, lon: -87.75 }, variable: "temperature_max", startYear: 2041, endYear: 2050, units: "°C",
          metrics: { mean: "annual mean of the daily high", hotDays: "days with a high of 30 °C (86 °F) or more" },
          summary: { models: 6, mean: { median: 15.6, min: 15.3, max: 16 }, hotDays: { median: 44.4, min: 37.1, max: 48.2 } },
          years: [{ year: 2041, models: 7, mean: { median: 15.3, min: 15, max: 16.7 }, hotDays: { median: 43, min: 31, max: 61 } }],
          models: [{ model: "CMCC-CM2-VHR4", institution: "Fondazione Centro Euro-Mediterraneo sui Cambiamenti Climatici (Italy)", years: 10, mean: 16, hotDays: 41.7 }],
          coverage: { returned: 69, matched: 70, complete: false, truncated: true, missing: [{ model: "EC-Earth3P-HR", years: [2050] }] },
          kind: "climate model output",
          note: CLIMATE_NOTE,
          source: "climate-api.open-meteo.com (CC BY 4.0)",
          credit: CMIP6_CREDIT,
        },
      },
    },
    validateInput: readClimateProjectionInput,
    handler: async (i) => {
      const { lat, lon, variable, unit, endYear, startYear } = readClimateProjectionInput(i);
      const cell = cellOf(lat, lon);
      const rows = await climateYears(cell, variable, startYear, endYear);
      const metrics = CLIMATE_VARIABLES[variable].metrics;
      const names = Object.keys(metrics);
      const isTemp = variable !== "precipitation";
      const out = (name, v) => (metrics[name].temp ? tempOut(v, unit) : round(v));
      const spread = (name, xs) => (xs.length ? { median: out(name, medianOf(xs)), min: out(name, minOf(xs)), max: out(name, maxOf(xs)) } : null);
      const years = rows.map(({ year, byModel }) => {
        const have = CLIMATE_MODELS.map((m) => byModel[m.id]).filter(Boolean);
        return { year, models: have.length, ...Object.fromEntries(names.map((n) => [n, spread(n, have.map((x) => x[n]))])) };
      });
      const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
      const perModel = CLIMATE_MODELS.map((m) => {
        const have = rows.map((r) => r.byModel[m.id]).filter(Boolean);
        return { m, n: have.length, means: have.length ? Object.fromEntries(names.map((n) => [n, mean(have.map((x) => x[n]))])) : null, missing: rows.filter((r) => !r.byModel[m.id]).map((r) => r.year) };
      });
      const answered = perModel.reduce((a, p) => a + p.n, 0);
      if (!answered) throw bad("Open-Meteo returned no climate model data for these years at this location", 502);
      // The period summary compares like with like: only models that cover every year asked for.
      const whole = perModel.filter((p) => p.n === rows.length);
      return {
        lat, lon, cell, variable, startYear, endYear, units: isTemp ? tempLabel(unit) : "mm",
        metrics: Object.fromEntries(names.map((n) => [n, metrics[n].label])),
        summary: whole.length ? { models: whole.length, ...Object.fromEntries(names.map((n) => [n, spread(n, whole.map((p) => p.means[n]))])) } : null,
        years,
        models: perModel.filter((p) => p.n).map((p) => ({ model: p.m.model, institution: p.m.institution, years: p.n, ...Object.fromEntries(names.map((n) => [n, out(n, p.means[n])])) })),
        coverage: { ...partialFields(rows.length * CLIMATE_MODELS.length, answered), missing: perModel.filter((p) => p.missing.length).map((p) => ({ model: p.m.model, years: p.missing })) },
        kind: "climate model output",
        note: CLIMATE_NOTE,
        source: "climate-api.open-meteo.com (CC BY 4.0)",
        credit: CMIP6_CREDIT,
      };
    },
  },
];

// Every upstream wait here is a safeFetch through the weather kit's read
// helper (and a place lookup before it), so each ends at a run's ceiling
// (src/run-ceiling.js). Open-Meteo's license asks for links to Open-Meteo and
// to the license beside its data: every answer carries them.
openMeteoLicensed(WEATHER_ENERGY_TOOLS);
markEndsAtCeiling(WEATHER_ENERGY_TOOLS, WEATHER_ENERGY_TOOLS.map((t) => t.slug));

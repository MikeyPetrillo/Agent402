// Weather hazard and site kit: deterministic code over Open-Meteo's marine,
// flood (GloFAS), air quality, elevation and historical forecast APIs
// (CC BY 4.0), each read through the weather kit's one request builder (keyed
// host when OPEN_METEO_API_KEY is set, public host otherwise):
//   marine-forecast       sea state by day (Douglas scale), sea temperature,
//                         wind at sea, and the stretches of hours inside the
//                         caller's wave and wind limits
//   flood-outlook         GloFAS river discharge for the next 1-30 days at
//                         the largest river cell near a point, rated against
//                         return levels fitted to the cell's reanalysis
//   air-quality-forecast  the next 5 days of US and European AQI by day with
//                         the worst hour, UV, and pollen levels (Europe)
//   elevation-profile     terrain height for up to 100 points, with distance,
//                         climb, descent and the steepest leg along the path
//   forecast-accuracy     how close the day-ahead forecast came to the
//                         reanalysis at a place over a past range
// Every tool takes lat/lon or a place name (src/tools/weather-kit.js), except
// elevation-profile, which takes the points themselves.
import { markEndsAtCeiling } from "../run-ceiling.js";
import { sourceFieldMissing } from "./source-field.js";
import { ATTRIBUTIONS, OPEN_METEO_ATTRIBUTION, CAMS_CREDIT, C3S_CREDIT, CEMS_CREDIT, MARINE_CREDIT, DEM_CREDIT, openMeteoLicensed } from "../data-attribution.js";
import { partialFields } from "../partial-answer.js";
import { bad, openMeteoJson, checkLocation, resolveLocation, locationFields, tempUnitOf, LOCATION_PROPERTIES } from "./weather-kit.js";

const DAY_MS = 86_400_000;
const PLACE_HOST = "geocoding-api.open-meteo.com";
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (d, n) => utcDay(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS);
const dayDiff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const round = (v, dp = 1) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** dp) / 10 ** dp : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const maxOf = (xs) => { let m = null; for (const x of xs) { const v = num(x); if (v !== null && (m === null || v > m)) m = v; } return m; };
const minOf = (xs) => { let m = null; for (const x of xs) { const v = num(x); if (v !== null && (m === null || v < m)) m = v; } return m; };

// --- inputs ----------------------------------------------------------------
function numberIn(v, name, dflt, min, max) {
  if (v === undefined || v === null || v === "") return dflt;
  if (typeof v !== "number" && typeof v !== "string") throw bad(`"${name}" must be a number`);
  // Number(" ") is 0: a string of spaces is refused, never read as zero.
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
function boolIn(v, name, dflt) {
  if (v === undefined || v === null || v === "") return dflt;
  if (v === true || v === "true" || v === "1" || v === 1) return true;
  if (v === false || v === "false" || v === "0" || v === 0) return false;
  throw bad(`"${name}" must be true or false`);
}
function dateIn(v, name) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.trim())) throw bad(`"${name}" must be YYYY-MM-DD`);
  const d = v.trim();
  const t = Date.parse(`${d}T00:00:00Z`);
  if (!Number.isFinite(t) || utcDay(t) !== d) throw bad(`"${name}" is not a valid calendar date`);
  return d;
}
/** The first hour at or after now, in the forecast's local clock. */
function firstHourFrom(times, now, utcOffsetSeconds) {
  const localHour = new Date(now + utcOffsetSeconds * 1000).toISOString().slice(0, 13) + ":00";
  const k = times.findIndex((t) => String(t) >= localHour);
  return k < 0 ? times.length : k;
}

// --- marine-forecast ---------------------------------------------------------
// The Douglas sea scale by significant wave height (meters): the state named
// for the highest wave of a day.
export const DOUGLAS = Object.freeze([
  { max: 0.1, state: 1, label: "calm (rippled)" },
  { max: 0.5, state: 2, label: "smooth" },
  { max: 1.25, state: 3, label: "slight" },
  { max: 2.5, state: 4, label: "moderate" },
  { max: 4, state: 5, label: "rough" },
  { max: 6, state: 6, label: "very rough" },
  { max: 9, state: 7, label: "high" },
  { max: 14, state: 8, label: "very high" },
  { max: Infinity, state: 9, label: "phenomenal" },
]);
export function seaStateOf(waveM) {
  if (waveM === null) return { seaState: null, seaStateLabel: null };
  if (waveM === 0) return { seaState: 0, seaStateLabel: "calm (glassy)" };
  const row = DOUGLAS.find((r) => waveM <= r.max);
  return { seaState: row.state, seaStateLabel: row.label };
}
export const MARINE_CAVEAT = "Model output at the nearest sea grid cell, for planning only: accuracy is limited near the coast, and it is not for navigation and does not replace official marine forecasts or warnings.";
const MARINE_VARS = ["wave_height", "wave_period", "wave_direction", "swell_wave_height", "swell_wave_period", "wind_wave_height", "sea_surface_temperature"];
const SEA_WIND_VARS = ["wind_speed_10m", "wind_gusts_10m", "wind_direction_10m", "is_day"];
const MAX_MARINE_WINDOWS = 10;

/** Runs of hours (from index `from`) whose waves and wind stay inside the limits. */
export function seaWindows(rows, limits, minHours, from = 0) {
  const fits = (r) => r.waveM !== null && r.waveM <= limits.maxWaveM && r.windKt !== null && r.windKt <= limits.maxWindKt
    && (limits.maxGustKt === null || (r.gustKt !== null && r.gustKt <= limits.maxGustKt)) && (!limits.daylightOnly || r.isDay === true);
  const out = [];
  let start = -1;
  for (let k = from; k <= rows.length; k++) {
    const ok = k < rows.length && fits(rows[k]);
    if (ok && start < 0) start = k;
    if (!ok && start >= 0) {
      if (k - start >= minHours) {
        const span = rows.slice(start, k);
        out.push({ start: span[0].time, end: span[span.length - 1].time, hours: span.length, waveMaxM: round(maxOf(span.map((r) => r.waveM)), 2), windMaxKt: round(maxOf(span.map((r) => r.windKt))), gustMaxKt: round(maxOf(span.map((r) => r.gustKt))) });
      }
      start = -1;
    }
  }
  return out;
}

// --- flood-outlook -------------------------------------------------------------
// GloFAS runs on a 0.05 degree grid and a point can sit beside, not on, its
// river (the API docs' own caution). With snap on, the nine cells around the
// point are read in one request and the one with the largest median
// discharge over the forecast is taken: the main river within about 5 km.
export const FLOOD_GRID_DEG = 0.05;
export const RETURN_PERIODS = Object.freeze([2, 5, 10, 20, 50]);
// The reanalysis years read for the return levels; years with fewer than
// MIN_YEAR_DAYS values do not count, and fewer than MIN_YEARS counted years
// leave the levels unrated.
export const REANALYSIS_START = "1984-01-01";
export const REANALYSIS_END = "2022-06-30";
export const MIN_YEAR_DAYS = 300;
export const MIN_YEARS = 10;
const EULER = 0.5772156649;
/** Gumbel parameters from annual maxima by the method of moments. */
export function gumbelFit(maxima) {
  const n = maxima.length;
  if (n < MIN_YEARS) return null;
  const mean = maxima.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(maxima.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  if (!(sd > 0)) return null;
  const beta = (sd * Math.sqrt(6)) / Math.PI;
  return { u: mean - EULER * beta, beta, years: n };
}
/** The discharge reached once in `t` years on average. */
export const returnLevel = (fit, t) => fit.u - fit.beta * Math.log(-Math.log(1 - 1 / t));
/** The average return period of a discharge, in years (1 to 500). */
export function returnPeriodOf(fit, q) {
  if (!fit || q === null) return null;
  const p = 1 - Math.exp(-Math.exp(-(q - fit.u) / fit.beta));
  if (!(p > 0)) return 500;
  return Math.min(500, Math.max(1, round(1 / p, 1)));
}
/** Annual maxima of the years with enough values. */
export function annualMaxima(times, values) {
  const by = new Map();
  for (let k = 0; k < times.length; k++) {
    const v = num(values?.[k]);
    if (v === null) continue;
    const y = String(times[k]).slice(0, 4);
    const row = by.get(y) ?? { max: -Infinity, n: 0 };
    row.n += 1; if (v > row.max) row.max = v;
    by.set(y, row);
  }
  return [...by.entries()].filter(([, r]) => r.n >= MIN_YEAR_DAYS).sort(([a], [b]) => (a < b ? -1 : 1)).map(([year, r]) => ({ year: Number(year), max: r.max }));
}
/** The word for a discharge against the cell's own return levels. The outlook
 *  is the word for the forecast's highest median; the highest single member's
 *  word is a field of its own and never moves the outlook. */
export function floodLevelOf(levels, q) {
  if (!levels || q === null || q === undefined) return "unrated";
  if (q >= levels["20"]) return "severe";
  if (q >= levels["5"]) return "high";
  if (q >= levels["2"]) return "elevated";
  return "normal";
}
export const FLOOD_CAVEAT = "GloFAS model output on a 5 km grid, not an official flood warning: the cell may not be the river you mean, and local defenses and small streams are not modeled. Follow your national hydrological service for warnings.";
export const FLOOD_METHOD = `Return levels: a Gumbel fit (method of moments) to the cell's annual maximum daily discharge in the GloFAS reanalysis (${REANALYSIS_START.slice(0, 4)}-${REANALYSIS_END.slice(0, 4)}, years with at least ${MIN_YEAR_DAYS} days). Outlook: severe when the forecast median reaches the 20-year level, high at the 5-year level, elevated at the 2-year level, otherwise normal. highestMemberOutlook reads the single highest ensemble member on the same scale: one possible outcome, not the expected one, and it never changes the outlook.`;

// The return levels of a cell never change: read once per cell, kept in this
// process, concurrent first reads sharing one request. The oldest cell leaves first.
export const RETURN_LEVEL_CACHE_MAX = 500;
const levelCache = new Map(); // "lat,lon" -> { fit, years } | { fit: null, years }
const levelInFlight = new Map();
export function _resetFloodCache() { levelCache.clear(); levelInFlight.clear(); }
export function _floodCacheStats() { return { entries: levelCache.size }; }
async function returnLevelsFor(cellLat, cellLon) {
  const key = `${cellLat},${cellLon}`;
  const kept = levelCache.get(key);
  if (kept) { levelCache.delete(key); levelCache.set(key, kept); return kept; }
  if (levelInFlight.has(key)) return levelInFlight.get(key);
  const p = (async () => {
    const params = new URLSearchParams({ latitude: cellLat, longitude: cellLon, daily: "river_discharge", start_date: REANALYSIS_START, end_date: REANALYSIS_END });
    const data = await openMeteoJson("flood", "/v1/flood", params);
    const d = data?.daily;
    if (!Array.isArray(d?.time)) throw bad("Open-Meteo returned no river discharge history", 502);
    const maxima = annualMaxima(d.time, d.river_discharge);
    const out = { fit: gumbelFit(maxima.map((m) => m.max)), years: maxima.length, firstYear: maxima[0]?.year ?? null, lastYear: maxima[maxima.length - 1]?.year ?? null };
    levelCache.set(key, out);
    while (levelCache.size > RETURN_LEVEL_CACHE_MAX) levelCache.delete(levelCache.keys().next().value);
    return out;
  })();
  levelInFlight.set(key, p);
  try { return await p; } finally { levelInFlight.delete(key); }
}
const haversineKm = (a, b) => {
  const R = 6371.0088, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};

// --- air-quality-forecast --------------------------------------------------------
export const POLLEN_TYPES = Object.freeze({ alder: "alder_pollen", birch: "birch_pollen", grass: "grass_pollen", mugwort: "mugwort_pollen", olive: "olive_pollen", ragweed: "ragweed_pollen" });
/** One scale for every pollen type, grains per cubic meter. */
export function pollenLevelOf(v) {
  if (v === null) return null;
  if (v < 1) return "none";
  if (v < 10) return "low";
  if (v < 50) return "moderate";
  if (v < 200) return "high";
  return "very high";
}
export function usAqiCategory(aqi) {
  if (aqi === null) return null;
  if (aqi <= 50) return "Good";
  if (aqi <= 100) return "Moderate";
  if (aqi <= 150) return "Unhealthy for Sensitive Groups";
  if (aqi <= 200) return "Unhealthy";
  if (aqi <= 300) return "Very Unhealthy";
  return "Hazardous";
}
export function euAqiCategory(aqi) {
  if (aqi === null) return null;
  if (aqi <= 20) return "Good";
  if (aqi <= 40) return "Fair";
  if (aqi <= 60) return "Moderate";
  if (aqi <= 80) return "Poor";
  if (aqi <= 100) return "Very poor";
  return "Extremely poor";
}
const AQ_VARS = ["us_aqi", "european_aqi", "pm2_5", "ozone", "uv_index", ...Object.values(POLLEN_TYPES)];

// --- elevation-profile ------------------------------------------------------------
export const ELEVATION_MAX_POINTS = 100;
function pointsIn(raw) {
  let pts = raw;
  if (typeof pts === "string") {
    // "lat,lon;lat,lon" in a query string.
    pts = pts.split(";").map((p) => p.split(",").map((x) => x.trim()));
  }
  if (!Array.isArray(pts) || pts.length < 1) throw bad('"points" must be a list of [lat, lon] pairs or {lat, lon} objects, for example [[45.83, 6.86], [45.92, 7.0]]');
  if (pts.length > ELEVATION_MAX_POINTS) throw bad(`"points" holds at most ${ELEVATION_MAX_POINTS} points`);
  return pts.map((p, k) => {
    const pair = Array.isArray(p) ? p : p && typeof p === "object" ? [p.lat, p.lon ?? p.lng] : null;
    if (!pair || pair.length < 2) throw bad(`points[${k}] must be [lat, lon] or {lat, lon}`);
    const toNum = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
    const lat = toNum(pair[0]), lon = toNum(pair[1]);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw bad(`points[${k}]: latitude must be a number from -90 to 90`);
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw bad(`points[${k}]: longitude must be a number from -180 to 180`);
    return { lat, lon };
  });
}
/** Distance, climb, descent and the steepest leg along ordered points. */
export function profileOf(points, elevations) {
  let distanceKm = 0, gainM = 0, lossM = 0, steepest = null;
  const legs = [];
  for (let k = 1; k < points.length; k++) {
    const km = haversineKm(points[k - 1], points[k]);
    distanceKm += km;
    const a = num(elevations[k - 1]), b = num(elevations[k]);
    if (a === null || b === null) continue;
    const dz = b - a;
    if (dz > 0) gainM += dz; else lossM -= dz;
    const grade = km > 0 ? (dz / (km * 1000)) * 100 : null;
    if (grade !== null && (steepest === null || Math.abs(grade) > Math.abs(steepest.gradePercent))) steepest = { fromIndex: k - 1, toIndex: k, gradePercent: round(grade, 1), lengthKm: round(km, 3) };
    legs.push(km);
  }
  return { distanceKm: round(distanceKm, 3), gainM: round(gainM, 0), lossM: round(lossM, 0), minM: round(minOf(elevations), 0), maxM: round(maxOf(elevations), 0), steepestLeg: steepest };
}

// --- forecast-accuracy ------------------------------------------------------------
export const ACCURACY_FIRST_DAY = "2022-01-01";
export const ACCURACY_MAX_DAYS = 92;
export const ACCURACY_LAG_DAYS = 6; // the reanalysis reaches about five days back
export const RAIN_DAY_MM = 1;
/** Bias, mean absolute error and the share within `tol` for paired values. */
export function errorStats(pairs, tol) {
  const xs = pairs.filter(([f, o]) => f !== null && o !== null);
  if (!xs.length) return { days: 0, bias: null, mae: null, withinTolerancePercent: null };
  const d = xs.map(([f, o]) => f - o);
  return { days: xs.length, bias: round(d.reduce((a, b) => a + b, 0) / xs.length, 2), mae: round(d.reduce((a, b) => a + Math.abs(b), 0) / xs.length, 2), withinTolerancePercent: Math.round((d.filter((x) => Math.abs(x) <= tol).length / xs.length) * 100) };
}
/** The rain-day contingency table at RAIN_DAY_MM. */
export function rainSkill(pairs) {
  let hits = 0, misses = 0, falseAlarms = 0, correctNegatives = 0;
  for (const [f, o] of pairs) {
    if (f === null || o === null) continue;
    const fr = f >= RAIN_DAY_MM, or = o >= RAIN_DAY_MM;
    if (fr && or) hits += 1; else if (!fr && or) misses += 1; else if (fr && !or) falseAlarms += 1; else correctNegatives += 1;
  }
  const n = hits + misses + falseAlarms + correctNegatives;
  return {
    days: n, hits, misses, falseAlarms, correctNegatives,
    accuracyPercent: n ? Math.round(((hits + correctNegatives) / n) * 100) : null,
    hitRatePercent: hits + misses ? Math.round((hits / (hits + misses)) * 100) : null,
    falseAlarmPercent: hits + falseAlarms ? Math.round((falseAlarms / (hits + falseAlarms)) * 100) : null,
  };
}
const toF = (c) => (c === null ? null : c * 9 / 5 + 32);
/** The input checks of forecast-accuracy, run before payment and before any source is read. */
function readForecastAccuracyInput(i) {
  const unit = tempUnitOf(i.units);
  const latest = utcDay(Date.now() - ACCURACY_LAG_DAYS * DAY_MS);
  const end = dateIn(i.end, "end") ?? latest;
  const start = dateIn(i.start, "start") ?? addDays(end, -29);
  if (end < start) throw bad('"end" must be on or after "start"');
  if (end > latest) throw bad(`"end" must be ${latest} or earlier (the reanalysis reaches about ${ACCURACY_LAG_DAYS - 1} days back)`);
  if (start < ACCURACY_FIRST_DAY) throw bad(`"start" must be ${ACCURACY_FIRST_DAY} or later`);
  if (dayDiff(start, end) + 1 > ACCURACY_MAX_DAYS) throw bad(`The range must be ${ACCURACY_MAX_DAYS} days or fewer`);
  return { unit, end, start };
}
/** The input checks of elevation-profile, run before payment and before any source is read. */
function readElevationProfileInput(i) {
  const points = pointsIn(i?.points ?? i?.path);
  return { points };
}
/** The input checks of air-quality-forecast, run before payment and before any source is read. */
function readAirQualityForecastInput(i) {
  const days = intIn(i.days, "days", 5, 1, 5);
  return { days };
}
/** The input checks of flood-outlook, run before payment and before any source is read. */
function readFloodOutlookInput(i) {
  const days = intIn(i.days, "days", 30, 1, 30);
  const snap = boolIn(i.snap, "snap", true);
  return { days, snap };
}
/** The input checks of marine-forecast, run before payment and before any source is read. */
function readMarineForecastInput(i) {
  const days = intIn(i.days, "days", 5, 1, 7);
  const minHours = intIn(i.minHours, "minHours", 3, 1, 24);
  const limits = {
    maxWaveM: numberIn(i.maxWaveM, "maxWaveM", 1.5, 0, 30),
    maxWindKt: numberIn(i.maxWindKt, "maxWindKt", 18, 0, 150),
    maxGustKt: numberIn(i.maxGustKt, "maxGustKt", null, 0, 200),
    minHours,
    daylightOnly: boolIn(i.daylightOnly, "daylightOnly", true),
  };
  return { days, minHours, limits };
}

export const WEATHER_HAZARD_TOOLS = [
  {
    route: "GET /api/marine-forecast",
    name: "Marine forecast and sea windows",
    slug: "marine-forecast",
    upstreamHosts: ["marine-api.open-meteo.com", "api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo-marine",
    category: "data",
    price: "$0.004",
    description:
      `Marine forecast, 1-7 days: daily wave and swell height, Douglas sea state, sea temperature and wind in knots, plus safe-to-sail windows inside your wave and wind limits. Not for navigation. ?lat=43.65&lon=7.3. ${ATTRIBUTIONS["open-meteo-marine"]}`,
    tags: ["weather", "marine", "marine-forecast", "waves", "wave-height", "swell", "sailing", "sea-temperature", "boating"],
    discovery: {
      input: { lat: 43.65, lon: 7.3, days: 5, maxWaveM: 2.5, maxWindKt: 20 },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          days: { type: "number", description: "Forecast days, 1-7 (default 5)" },
          maxWaveM: { type: "number", description: "Highest significant wave height allowed in a window, meters (default 1.5)" },
          maxWindKt: { type: "number", description: "Highest wind speed allowed in a window, knots (default 18)" },
          maxGustKt: { type: "number", description: "Highest gust allowed in a window, knots (no limit by default)" },
          minHours: { type: "number", description: "Shortest window to report, 1-24 hours (default 3)" },
          daylightOnly: { type: "boolean", description: "Only daylight hours count toward a window (default true)" },
        },
        required: [],
      },
      output: {
        example: {
          lat: 43.65, lon: 7.3, seaCell: { lat: 43.63, lon: 7.29 }, timezone: "Europe/Paris", days: 5,
          limits: { maxWaveM: 2.5, maxWindKt: 20, maxGustKt: null, minHours: 3, daylightOnly: true },
          units: { wave: "m", period: "s", seaTemperature: "°C", wind: "kn" },
          daily: [{ date: "2026-12-03", waveMaxM: 0.16, swellMaxM: 0.16, periodMaxS: 4, seaState: 2, seaStateLabel: "smooth", seaTemperatureC: 17.6, windMaxKt: 4.9, gustMaxKt: 6, hoursInsideLimits: 9 }],
          found: true, count: 5,
          windows: [{ start: "2026-12-03T08:00", end: "2026-12-03T16:00", hours: 9, waveMaxM: 0.12, windMaxKt: 4.5, gustMaxKt: 5.6 }],
          hoursSearched: 111, hoursInsideLimits: 39,
          caveat: MARINE_CAVEAT,
          source: "computed from Open-Meteo marine and forecast data, marine-api.open-meteo.com and api.open-meteo.com (CC BY 4.0)",
          credit: MARINE_CREDIT,
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readMarineForecastInput(i); },
    handler: async (i) => {
      const { days, minHours, limits } = readMarineForecastInput(i);
      const loc = await resolveLocation(i);
      const common = { latitude: loc.lat, longitude: loc.lon, forecast_days: days, timezone: "auto" };
      const [sea, air] = await Promise.all([
        openMeteoJson("marine", "/v1/marine", new URLSearchParams({ ...common, hourly: MARINE_VARS.join(",") })),
        openMeteoJson("forecast", "/v1/forecast", new URLSearchParams({ ...common, hourly: SEA_WIND_VARS.join(","), wind_speed_unit: "kn" })),
      ]);
      const h = sea?.hourly, w = air?.hourly;
      if (!Array.isArray(h?.time) || !h.time.length) throw bad("Open-Meteo returned no marine data", 502);
      if (!Array.isArray(w?.time)) throw bad("Open-Meteo returned no wind data", 502);
      // A point on land, or too far inland, has no sea cell: every wave value is empty.
      if (!h.wave_height?.some((v) => num(v) !== null)) {
        throw bad("No sea data at this point: give a point at sea or on the open coast (the marine grid has no cell here).", 422);
      }
      const windAt = new Map(w.time.map((t, k) => [String(t), k]));
      const rows = h.time.map((t, k) => {
        const j = windAt.get(String(t));
        return {
          time: String(t), waveM: num(h.wave_height?.[k]), swellM: num(h.swell_wave_height?.[k]), periodS: num(h.wave_period?.[k]), sstC: num(h.sea_surface_temperature?.[k]),
          windKt: j === undefined ? null : num(w.wind_speed_10m?.[j]), gustKt: j === undefined ? null : num(w.wind_gusts_10m?.[j]), isDay: j === undefined ? null : w.is_day?.[j] === 1,
        };
      });
      const offset = Number.isFinite(sea.utc_offset_seconds) ? sea.utc_offset_seconds : 0;
      const from = firstHourFrom(rows.map((r) => r.time), Date.now(), offset);
      const windows = seaWindows(rows, limits, minHours, from);
      const ranked = windows.sort((a, b) => b.hours - a.hours || (a.start < b.start ? -1 : 1));
      const insideAt = new Set();
      for (const win of windows) for (const r of rows) if (r.time >= win.start && r.time <= win.end) insideAt.add(r.time);
      const byDay = new Map();
      for (const r of rows) { const d = r.time.slice(0, 10); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(r); }
      const daily = [...byDay.entries()].map(([date, rs]) => {
        const waveMaxM = round(maxOf(rs.map((r) => r.waveM)), 2);
        const sst = rs.map((r) => r.sstC).filter((v) => v !== null);
        return {
          date, waveMaxM, swellMaxM: round(maxOf(rs.map((r) => r.swellM)), 2), periodMaxS: round(maxOf(rs.map((r) => r.periodS))),
          ...seaStateOf(waveMaxM),
          seaTemperatureC: sst.length ? round(sst.reduce((a, b) => a + b, 0) / sst.length) : null,
          windMaxKt: round(maxOf(rs.map((r) => r.windKt))), gustMaxKt: round(maxOf(rs.map((r) => r.gustKt))),
          hoursInsideLimits: rs.filter((r) => insideAt.has(r.time)).length,
        };
      });
      return {
        ...locationFields(loc), seaCell: { lat: round(num(sea.latitude), 2), lon: round(num(sea.longitude), 2) }, timezone: sea.timezone ?? null, days, limits,
        units: { wave: "m", period: "s", seaTemperature: "°C", wind: "kn" },
        daily,
        found: ranked.length > 0, count: ranked.length,
        windows: ranked.slice(0, MAX_MARINE_WINDOWS),
        ...(ranked.length > MAX_MARINE_WINDOWS ? partialFields(ranked.length, MAX_MARINE_WINDOWS) : {}),
        hoursSearched: rows.length - from, hoursInsideLimits: insideAt.size,
        caveat: MARINE_CAVEAT,
        source: "computed from Open-Meteo marine and forecast data, marine-api.open-meteo.com and api.open-meteo.com (CC BY 4.0)",
        credit: MARINE_CREDIT,
      };
    },
  },
  {
    route: "GET /api/flood-outlook",
    name: "River flood outlook (GloFAS)",
    slug: "flood-outlook",
    upstreamHosts: ["flood-api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo-cems",
    category: "data",
    price: "$0.005",
    description:
      `River flood forecast, 1-30 days: GloFAS discharge at the main river near a point, rated against its own 2 to 50-year return levels, with the peak's return period and an outlook word. Not an official warning. ?place=Cologne. ${ATTRIBUTIONS["open-meteo-cems"]}`,
    tags: ["weather", "flood", "flood-forecast", "river", "discharge", "glofas", "return-period", "climate-risk"],
    discovery: {
      input: { lat: 50.94, lon: 6.96, days: 30 },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          days: { type: "number", description: "Forecast days, 1-30 (default 30)" },
          snap: { type: "boolean", description: "Take the largest river cell within about 5 km of the point (default true); false reads the point's own cell" },
        },
        required: [],
      },
      output: {
        example: {
          lat: 50.94, lon: 6.96, days: 30,
          river: { cell: { lat: 50.975, lon: 6.925 }, distanceKm: 4.6, snapped: true, dischargeNow: 1184.8, unit: "m³/s" },
          returnLevels: { "2": 6006, "5": 7683, "10": 8792, "20": 9857, "50": 11235, years: 25, firstYear: 1997, lastYear: 2021 },
          peak: { date: "2026-12-29", median: 1357.3, max: 3889.5, returnPeriodYears: 1, returnPeriodYearsHighestMember: 1.1 },
          outlook: "normal", highestMemberOutlook: "normal",
          daily: [{ date: "2026-12-05", median: 971.8, p25: 967.3, p75: 976.2, min: 960.6, max: 992.1, returnPeriodYears: 1 }],
          method: FLOOD_METHOD,
          caveat: FLOOD_CAVEAT,
          source: "computed from Open-Meteo flood data (GloFAS), flood-api.open-meteo.com (CC BY 4.0)",
          credit: CEMS_CREDIT,
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readFloodOutlookInput(i); },
    handler: async (i) => {
      const { days, snap } = readFloodOutlookInput(i);
      const loc = await resolveLocation(i);
      const offsets = snap ? [-FLOOD_GRID_DEG, 0, FLOOD_GRID_DEG] : [0];
      const lats = [], lons = [];
      for (const dy of offsets) for (const dx of offsets) {
        lats.push(round(Math.min(90, Math.max(-90, loc.lat + dy)), 4));
        lons.push(round(Math.min(180, Math.max(-180, loc.lon + dx)), 4));
      }
      const params = new URLSearchParams({ latitude: lats.join(","), longitude: lons.join(","), daily: "river_discharge,river_discharge_median,river_discharge_p25,river_discharge_p75,river_discharge_min,river_discharge_max", forecast_days: days });
      const noRiver = () => bad("No river discharge at this point: GloFAS has no river cell within reach (open sea, a desert or the poles).", 422);
      // A point off the river grid: one point is a 400 that says so, and in a
      // list of points it is an entry whose latitude is null.
      const data = await openMeteoJson("flood", "/v1/flood", params).catch((err) => {
        throw err?.upstreamStatus === 400 && /No data is available for this location/i.test(err.upstreamBody ?? "") ? noRiver() : err;
      });
      const entries = Array.isArray(data) ? data : [data];
      const cells = entries.filter((c) => c && Array.isArray(c.daily?.time));
      if (!cells.length && entries.length && entries.every((c) => c?.latitude === null && c.daily === undefined)) throw noRiver();
      if (!cells.length) throw sourceFieldMissing("The flood source", "daily values");
      const meanOf = (c) => { const v = (c.daily.river_discharge_median ?? []).map(num).filter((x) => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
      // The center cell is the fallback when the neighbors read the same; the largest median wins.
      const center = cells[Math.floor(cells.length / 2)] ?? cells[0];
      let best = null, bestMean = null;
      for (const c of [center, ...cells]) { const m = meanOf(c); if (m !== null && (bestMean === null || m > bestMean)) { best = c; bestMean = m; } }
      if (!best) throw noRiver();
      const cell = { lat: round(num(best.latitude), 3), lon: round(num(best.longitude), 3) };
      const history = await returnLevelsFor(cell.lat, cell.lon);
      const fit = history.fit;
      const levels = fit ? Object.fromEntries(RETURN_PERIODS.map((t) => [String(t), round(returnLevel(fit, t), 0)])) : null;
      const d = best.daily;
      const daily = d.time.map((date, k) => {
        const median = num(d.river_discharge_median?.[k]);
        return { date, median: round(median), p25: round(num(d.river_discharge_p25?.[k])), p75: round(num(d.river_discharge_p75?.[k])), min: round(num(d.river_discharge_min?.[k])), max: round(num(d.river_discharge_max?.[k])), returnPeriodYears: returnPeriodOf(fit, median) };
      });
      let peak = null;
      for (const r of daily) if (r.median !== null && (peak === null || r.median > peak.median)) peak = r;
      const peakMax = maxOf(daily.map((r) => r.max));
      return {
        ...locationFields(loc), days,
        river: { cell, distanceKm: round(haversineKm(loc, cell), 1), snapped: snap, dischargeNow: round(num(d.river_discharge?.[0]) ?? daily[0]?.median ?? null), unit: "m³/s" },
        returnLevels: levels ? { ...levels, years: history.years, firstYear: history.firstYear, lastYear: history.lastYear } : null,
        ...(levels ? {} : { unrated: `The reanalysis holds ${history.years} full years at this cell, fewer than the ${MIN_YEARS} a return level needs.` }),
        peak: peak ? { date: peak.date, median: peak.median, max: round(peakMax), returnPeriodYears: peak.returnPeriodYears, returnPeriodYearsHighestMember: returnPeriodOf(fit, peakMax) } : null,
        outlook: floodLevelOf(levels, peak?.median ?? null),
        highestMemberOutlook: floodLevelOf(levels, peakMax),
        daily,
        method: FLOOD_METHOD,
        caveat: FLOOD_CAVEAT,
        source: "computed from Open-Meteo flood data (GloFAS), flood-api.open-meteo.com (CC BY 4.0)",
        credit: CEMS_CREDIT,
      };
    },
  },
  {
    route: "GET /api/air-quality-forecast",
    name: "Air quality and pollen forecast",
    slug: "air-quality-forecast",
    upstreamHosts: ["air-quality-api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo-cams",
    category: "data",
    price: "$0.003",
    description:
      `Air quality and pollen forecast, 1-5 days: each day's worst US and European AQI with its peak hour, PM2.5, ozone and UV, pollen levels (Europe), and the worst hour. ?place=Delhi. ${ATTRIBUTIONS["open-meteo-cams"]}`,
    tags: ["weather", "air-quality", "aqi", "pollen", "forecast", "uv", "health"],
    discovery: {
      input: { lat: 28.6139, lon: 77.209, days: 5 },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          days: { type: "number", description: "Forecast days, 1-5 (default 5)" },
        },
        required: [],
      },
      output: {
        example: {
          lat: 28.6139, lon: 77.209, timezone: "Asia/Kolkata", days: 5,
          worstHour: { time: "2026-12-03T11:00", usAqi: 262, usCategory: "Very Unhealthy", euAqi: 104, euCategory: "Extremely poor" },
          daily: [{ date: "2026-12-03", usAqiMax: 262, usCategory: "Very Unhealthy", usAqiPeakHour: "2026-12-03T11:00", euAqiMax: 136, euCategory: "Extremely poor", pm25Max: 229.6, ozoneMax: 167, uvMax: 3, pollen: null }],
          pollenCoverage: "Europe only: null elsewhere",
          units: { pm25: "μg/m³", ozone: "μg/m³", pollen: "grains/m³" },
          method: "US AQI per the US EPA breakpoints and European AQI per the European Environment Agency's bands, from hourly CAMS forecasts. Pollen level by grains/m³: none under 1, low under 10, moderate under 50, high under 200, very high at 200 and over.",
          source: "air-quality-api.open-meteo.com (CC BY 4.0)",
          credit: CAMS_CREDIT,
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readAirQualityForecastInput(i); },
    handler: async (i) => {
      const { days } = readAirQualityForecastInput(i);
      const loc = await resolveLocation(i);
      const params = new URLSearchParams({ latitude: loc.lat, longitude: loc.lon, hourly: AQ_VARS.join(","), forecast_days: days, timezone: "auto" });
      const data = await openMeteoJson("airQuality", "/v1/air-quality", params);
      const h = data?.hourly;
      if (!Array.isArray(h?.time) || !h.time.length) throw bad("Open-Meteo returned no air quality forecast", 502);
      const byDay = new Map();
      h.time.forEach((t, k) => { const d = String(t).slice(0, 10); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(k); });
      let worst = null;
      const daily = [...byDay.entries()].map(([date, ks]) => {
        let peakK = null;
        for (const k of ks) { const v = num(h.us_aqi?.[k]); if (v !== null && (peakK === null || v > num(h.us_aqi[peakK]))) peakK = k; }
        if (peakK !== null && (worst === null || num(h.us_aqi[peakK]) > num(h.us_aqi[worst]))) worst = peakK;
        const usMax = peakK === null ? null : num(h.us_aqi[peakK]);
        const euMax = maxOf(ks.map((k) => h.european_aqi?.[k]));
        const pollenRows = Object.entries(POLLEN_TYPES).map(([name, f]) => [name, maxOf(ks.map((k) => h[f]?.[k]))]);
        const pollen = pollenRows.some(([, v]) => v !== null) ? Object.fromEntries(pollenRows.map(([name, v]) => [name, { max: round(v), level: pollenLevelOf(v) }])) : null;
        return {
          date, usAqiMax: usMax, usCategory: usAqiCategory(usMax), usAqiPeakHour: peakK === null ? null : h.time[peakK],
          euAqiMax: euMax, euCategory: euAqiCategory(euMax),
          pm25Max: round(maxOf(ks.map((k) => h.pm2_5?.[k]))), ozoneMax: round(maxOf(ks.map((k) => h.ozone?.[k]))), uvMax: round(maxOf(ks.map((k) => h.uv_index?.[k]))),
          pollen,
        };
      });
      if (!daily.some((r) => r.usAqiMax !== null || r.euAqiMax !== null)) throw bad("Open-Meteo returned no air quality values for this location", 502);
      const wUs = worst === null ? null : num(h.us_aqi[worst]), wEu = worst === null ? null : num(h.european_aqi?.[worst]);
      return {
        ...locationFields(loc), timezone: data.timezone ?? null, days,
        worstHour: worst === null ? null : { time: h.time[worst], usAqi: wUs, usCategory: usAqiCategory(wUs), euAqi: wEu, euCategory: euAqiCategory(wEu) },
        daily,
        pollenCoverage: "Europe only: null elsewhere",
        units: { pm25: "μg/m³", ozone: "μg/m³", pollen: "grains/m³" },
        method: "US AQI per the US EPA breakpoints and European AQI per the European Environment Agency's bands, from hourly CAMS forecasts. Pollen level by grains/m³: none under 1, low under 10, moderate under 50, high under 200, very high at 200 and over.",
        source: "air-quality-api.open-meteo.com (CC BY 4.0)",
        credit: CAMS_CREDIT,
      };
    },
  },
  {
    route: "POST /api/elevation-profile",
    name: "Elevation profile",
    slug: "elevation-profile",
    upstreamHosts: ["api.open-meteo.com"],
    attribution: "open-meteo-dem",
    category: "data",
    price: "$0.002",
    description:
      `Terrain elevation for up to ${ELEVATION_MAX_POINTS} points anywhere on land (Copernicus DEM, 90 m), and for an ordered path its distance, total climb and descent, lowest and highest point and steepest leg in percent grade: for routing, drones, hiking, line of sight and flood siting. Cached for up to 24 hours. POST {"points":[[45.83,6.86],[45.92,7.0]]}. ${ATTRIBUTIONS["open-meteo-dem"]}`,
    tags: ["elevation", "terrain", "altitude", "dem", "profile", "hiking", "geo"],
    discovery: {
      bodyType: "json",
      input: { points: [[45.8326, 6.8652], [45.9237, 6.8694], [46.0207, 7.7491]] }, // Mont Blanc, Chamonix, Zermatt
      inputSchema: {
        properties: {
          points: { type: "array", maxItems: ELEVATION_MAX_POINTS, items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }, description: `Up to ${ELEVATION_MAX_POINTS} [lat, lon] pairs (or {lat, lon} objects), in path order` },
        },
        required: ["points"],
      },
      output: {
        example: {
          count: 3,
          points: [{ lat: 45.8326, lon: 6.8652, elevationM: 4792 }, { lat: 45.9237, lon: 6.8694, elevationM: 1041 }, { lat: 46.0207, lon: 7.7491, elevationM: 1613 }],
          path: { distanceKm: 78.969, gainM: 572, lossM: 3751, minM: 1041, maxM: 4792, steepestLeg: { fromIndex: 0, toIndex: 1, gradePercent: -37, lengthKm: 10.135 } },
          method: "Elevation of the 90 m terrain cell under each point. Distance is great-circle between consecutive points; climb and descent sum the rises and falls between them, so terrain between points is not counted.",
          source: "api.open-meteo.com elevation (Copernicus DEM GLO-90, CC BY 4.0)",
          credit: DEM_CREDIT,
        },
      },
    },
    validateInput: readElevationProfileInput,
    handler: async (i) => {
      const { points } = readElevationProfileInput(i);
      const params = new URLSearchParams({ latitude: points.map((p) => p.lat).join(","), longitude: points.map((p) => p.lon).join(",") });
      const data = await openMeteoJson("elevation", "/v1/elevation", params);
      const el = data?.elevation;
      if (!Array.isArray(el) || el.length !== points.length) throw bad("Open-Meteo returned no elevation for these points", 502);
      const elevations = el.map((v) => num(v));
      return {
        count: points.length,
        points: points.map((p, k) => ({ lat: p.lat, lon: p.lon, elevationM: round(elevations[k], 0) })),
        path: points.length > 1 ? profileOf(points, elevations) : null,
        method: "Elevation of the 90 m terrain cell under each point. Distance is great-circle between consecutive points; climb and descent sum the rises and falls between them, so terrain between points is not counted.",
        source: "api.open-meteo.com elevation (Copernicus DEM GLO-90, CC BY 4.0)",
        credit: DEM_CREDIT,
      };
    },
  },
  {
    route: "GET /api/forecast-accuracy",
    name: "Forecast accuracy at a place",
    slug: "forecast-accuracy",
    upstreamHosts: ["historical-forecast-api.open-meteo.com", "archive-api.open-meteo.com", PLACE_HOST],
    attribution: "open-meteo-c3s",
    category: "data",
    price: "$0.004",
    description:
      `How accurate the weather forecast is at a place: over up to ${ACCURACY_MAX_DAYS} past days, the day-ahead high, low and rain against the reanalysis, with bias, mean error, share within 2 degrees and rain hit rate. ?place=Chicago. ${ATTRIBUTIONS["open-meteo-c3s"]}`,
    tags: ["weather", "forecast", "accuracy", "verification", "bias", "historical-forecast"],
    discovery: {
      input: { lat: 41.8781, lon: -87.6298, start: "2025-06-01", end: "2025-06-30" },
      inputSchema: {
        properties: {
          ...LOCATION_PROPERTIES,
          start: { type: "string", description: `First day, YYYY-MM-DD, ${ACCURACY_FIRST_DAY} or later (default 30 days before end)` },
          end: { type: "string", description: `Last day, YYYY-MM-DD, at least ${ACCURACY_LAG_DAYS} days ago (the default); at most ${ACCURACY_MAX_DAYS} days in all` },
          units: { type: "string", description: "celsius (default) or fahrenheit; rain in mm" },
        },
        required: [],
      },
      output: {
        example: {
          lat: 41.8781, lon: -87.6298, start: "2025-06-01", end: "2025-06-30", units: "°C",
          high: { days: 30, bias: -0.45, mae: 1.24, withinTolerancePercent: 80 },
          low: { days: 30, bias: -1.41, mae: 1.5, withinTolerancePercent: 80 },
          rain: { days: 30, hits: 6, misses: 6, falseAlarms: 0, correctNegatives: 18, accuracyPercent: 80, hitRatePercent: 50, falseAlarmPercent: 0 },
          days: [{ date: "2025-06-04", forecastHigh: 20.6, observedHigh: 23.5, forecastLow: 12, observedLow: 12.6, forecastRain: 3.8, observedRain: 31.8 }],
          method: "Forecast: the stitched day-ahead forecast archive of the high-resolution models. Observed: the ERA5 reanalysis. Bias = mean (forecast - observed); within tolerance = |forecast - observed| at most 2 °C (3.6 °F). A rain day is 1 mm or more.",
          source: "historical-forecast-api.open-meteo.com and archive-api.open-meteo.com (CC BY 4.0)",
          credit: C3S_CREDIT,
        },
      },
    },
    validateInput: (i) => { checkLocation(i); readForecastAccuracyInput(i); },
    handler: async (i) => {
      const { unit, end, start } = readForecastAccuracyInput(i);
      const loc = await resolveLocation(i);
      const params = () => new URLSearchParams({ latitude: loc.lat, longitude: loc.lon, start_date: start, end_date: end, daily: "temperature_2m_max,temperature_2m_min,precipitation_sum", timezone: "auto" });
      const [fc, ob] = await Promise.all([openMeteoJson("historicalForecast", "/v1/forecast", params()), openMeteoJson("archive", "/v1/archive", params())]);
      const f = fc?.daily, o = ob?.daily;
      if (!Array.isArray(f?.time) || !Array.isArray(o?.time)) throw bad("Open-Meteo returned no daily data", 502);
      const obsAt = new Map(o.time.map((t, k) => [String(t), k]));
      const conv = (c) => (unit === "fahrenheit" ? toF(c) : c);
      const rows = f.time.map((date, k) => {
        const j = obsAt.get(String(date));
        const at = (src, field, idx) => (idx === undefined ? null : num(src[field]?.[idx]));
        return { date, fh: at(f, "temperature_2m_max", k), oh: at(o, "temperature_2m_max", j), fl: at(f, "temperature_2m_min", k), ol: at(o, "temperature_2m_min", j), fr: at(f, "precipitation_sum", k), or: at(o, "precipitation_sum", j) };
      });
      const tol = unit === "fahrenheit" ? 3.6 : 2;
      const high = errorStats(rows.map((r) => [conv(r.fh), conv(r.oh)]), tol);
      const low = errorStats(rows.map((r) => [conv(r.fl), conv(r.ol)]), tol);
      if (!high.days && !low.days) throw bad("Open-Meteo returned no paired forecast and reanalysis days for this range", 502);
      return {
        ...locationFields(loc), start, end, units: unit === "fahrenheit" ? "°F" : "°C",
        high, low, rain: rainSkill(rows.map((r) => [r.fr, r.or])),
        days: rows.map((r) => ({ date: r.date, forecastHigh: round(conv(r.fh)), observedHigh: round(conv(r.oh)), forecastLow: round(conv(r.fl)), observedLow: round(conv(r.ol)), forecastRain: round(r.fr), observedRain: round(r.or) })),
        method: "Forecast: the stitched day-ahead forecast archive of the high-resolution models. Observed: the ERA5 reanalysis. Bias = mean (forecast - observed); within tolerance = |forecast - observed| at most 2 °C (3.6 °F). A rain day is 1 mm or more.",
        source: "historical-forecast-api.open-meteo.com and archive-api.open-meteo.com (CC BY 4.0)",
        credit: C3S_CREDIT,
      };
    },
  },
];

// Every handler's upstream wait is a read through the weather kit's helper (a
// safeFetch with its retry), which ends at a run's ceiling when one is set
// (src/run-ceiling.js). Open-Meteo's license asks for links beside its data:
// every answer carries them (src/data-attribution.js).
openMeteoLicensed(WEATHER_HAZARD_TOOLS);
markEndsAtCeiling(WEATHER_HAZARD_TOOLS, WEATHER_HAZARD_TOOLS.map((t) => t.slug));

export { OPEN_METEO_ATTRIBUTION };

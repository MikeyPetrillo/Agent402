// Weather report kit: climate-risk-report, a site climate-risk report written
// by code from Open-Meteo data, no model: the last 12 months against the
// 1991-2020 normal with heating and cooling degree days, the river flood
// outlook, and the 2041-2050 climate model projection against 2001-2010 (hot
// days, heavy-rain days).
// Each section reads one upstream at a time, in order, through the tools'
// own handlers, so each read keeps its tool's input checks, cell caches and
// credits; a leg the source rate-limited ends the run.
import { markEndsAtCeiling } from "../run-ceiling.js";
import { ATTRIBUTIONS, OPEN_METEO_ATTRIBUTION, C3S_CREDIT, CEMS_CREDIT, CMIP6_CREDIT, GEONAMES_ATTRIBUTION, openMeteoLicensed } from "../data-attribution.js";
import { bad, openMeteoJson, checkLocation, resolveLocation, locationFields, LOCATION_PROPERTIES } from "./weather-kit.js";
import { WEATHER_ENERGY_TOOLS, normalsFor, cellOf, doyOf } from "./weather-energy-kit.js";
import { WEATHER_HAZARD_TOOLS } from "./weather-hazard-kit.js";

import { innerTool } from "../inner-tool.js";
const DAY_MS = 86_400_000;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const round = (v, dp = 1) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** dp) / 10 ** dp : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const fmt = (v, unit = "") => (v === null || v === undefined ? "n/a" : `${v}${unit}`);
const signed = (v, unit = "") => (v === null || v === undefined ? "n/a" : `${v > 0 ? "+" : ""}${v}${unit}`);
const handlerOf = (tools, slug) => innerTool(tools.find((t) => t.slug === slug));

// A leg's refusal the report can carry as "not available here" (no river in
// reach, no sea or land cell): its 4xx. A rate limit, an upstream failure or
// our own refusal ends the run (the report is not charged).
async function optionalLeg(fn) {
  try { return { value: await fn() }; } catch (e) {
    if (Number.isInteger(e?.statusCode) && e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 429) return { missing: String(e.message || "not available").slice(0, 200) };
    throw e;
  }
}

// --- the site climate-risk report --------------------------------------------
export const DD_BASE_C = 18;
export const PROJECTION_BASELINE = Object.freeze({ startYear: 2001, endYear: 2010 });
export const PROJECTION_FUTURE = Object.freeze({ startYear: 2041, endYear: 2050 });
export const CLIMATE_REPORT_DISCLAIMER = "Computed by code from Open-Meteo data: reanalysis, GloFAS flood forecasts and CMIP6 climate model output on a high-emissions pathway. Information only, not an engineering, insurance or investment assessment.";

// The reanalysis archive runs about five days behind, so the last day it can
// be read for is six days back.
export const ARCHIVE_LAG_DAYS = 6;
/** The 12 complete calendar months ending on or before the archive's last readable day. */
export function pastYearSpan(nowMs = Date.now()) {
  const avail = new Date(nowMs - ARCHIVE_LAG_DAYS * DAY_MS);
  const y = avail.getUTCFullYear();
  let m = avail.getUTCMonth();
  if (new Date(avail.getTime() + DAY_MS).getUTCMonth() === m) m -= 1; // that month is not complete yet
  return { start: utcDay(Date.UTC(y, m - 11, 1)), end: utcDay(Date.UTC(y, m + 1, 0)) };
}

/** The last 12 complete months at a point, against the 1991-2020 normal, with degree days. */
async function pastYear(loc) {
  const { start, end } = pastYearSpan();
  const params = new URLSearchParams({ latitude: loc.lat, longitude: loc.lon, start_date: start, end_date: end, daily: "temperature_2m_max,temperature_2m_min,precipitation_sum", timezone: "GMT" });
  const data = await openMeteoJson("archive", "/v1/archive", params);
  const d = data?.daily;
  if (!Array.isArray(d?.time) || !d.time.length) throw bad("Open-Meteo returned no daily history", 502);
  const normals = await normalsFor(cellOf(loc.lat, loc.lon));
  const months = new Map();
  d.time.forEach((date, k) => {
    const hi = num(d.temperature_2m_max?.[k]), lo = num(d.temperature_2m_min?.[k]), p = num(d.precipitation_sum?.[k]);
    const doy = doyOf(String(date));
    const nt = Number.isFinite(normals.temp[doy]) ? normals.temp[doy] : null, np = Number.isFinite(normals.precip[doy]) ? normals.precip[doy] : null;
    const m = String(date).slice(0, 7);
    const row = months.get(m) ?? { t: 0, nt: 0, tn: 0, p: 0, np: 0, pn: 0, hdd: 0, cdd: 0, days: 0 };
    row.days += 1;
    if (hi !== null && lo !== null) {
      const mean = (hi + lo) / 2;
      row.hdd += Math.max(0, DD_BASE_C - mean); row.cdd += Math.max(0, mean - DD_BASE_C);
      if (nt !== null) { row.t += mean; row.nt += nt; row.tn += 1; }
    }
    if (p !== null && np !== null) { row.p += p; row.np += np; row.pn += 1; }
    months.set(m, row);
  });
  const rows = [...months.entries()].map(([month, r]) => ({
    month, days: r.days,
    meanTempC: r.tn ? round(r.t / r.tn) : null, normalTempC: r.tn ? round(r.nt / r.tn) : null, anomalyC: r.tn ? round((r.t - r.nt) / r.tn) : null,
    precipitationMm: r.pn ? round(r.p) : null, normalPrecipitationMm: r.pn ? round(r.np) : null, precipitationPercentOfNormal: r.pn && r.np > 0 ? Math.round((r.p / r.np) * 100) : null,
    hdd: round(r.hdd, 0), cdd: round(r.cdd, 0),
  }));
  const read = rows.filter((r) => r.anomalyC !== null);
  const totalP = rows.reduce((a, r) => a + (r.precipitationMm ?? 0), 0), totalNP = rows.reduce((a, r) => a + (r.normalPrecipitationMm ?? 0), 0);
  return {
    start, end, months: rows,
    summary: {
      anomalyC: read.length ? round(read.reduce((a, r) => a + r.anomalyC * r.days, 0) / read.reduce((a, r) => a + r.days, 0)) : null,
      warmerMonths: read.filter((r) => r.anomalyC > 0).length, colderMonths: read.filter((r) => r.anomalyC < 0).length,
      precipitationMm: round(totalP, 0), precipitationPercentOfNormal: totalNP > 0 ? Math.round((totalP / totalNP) * 100) : null,
      hdd: round(rows.reduce((a, r) => a + r.hdd, 0), 0), cdd: round(rows.reduce((a, r) => a + r.cdd, 0), 0),
    },
  };
}

const projectionOf = (loc, variable, span) => handlerOf(WEATHER_ENERGY_TOOLS, "climate-projection")({ lat: loc.lat, lon: loc.lon, variable, ...span });
function shift(base, future, key) {
  const a = base?.summary?.[key]?.median, b = future?.summary?.[key]?.median;
  return { baseline: a ?? null, future: b ?? null, change: a === undefined || b === undefined || a === null || b === null ? null : round(b - a), futureRange: future?.summary?.[key] ? [future.summary[key].min, future.summary[key].max] : null };
}

// The highest ensemble member, named where it reads another level than the median.
const highMember = (f) => (f.highestMemberOutlook && f.highestMemberOutlook !== f.outlook ? ` (the single highest ensemble member would read ${f.highestMemberOutlook})` : "");

/** The report as markdown, from the sections' data. */
export function climateRiskMarkdown(r) {
  const where = r.place ? `${r.place.name}${r.place.region ? `, ${r.place.region}` : ""}${r.place.country ? `, ${r.place.country}` : ""}` : `${r.lat}, ${r.lon}`;
  const L = [];
  L.push(`# Site climate risk: ${where}`, "");
  L.push(`Point ${r.lat}, ${r.lon}. Computed ${r.asOf} from reanalysis, GloFAS river forecasts and CMIP6 climate model output.`, "");
  L.push("## At a glance", "");
  const p = r.pastYear.summary;
  L.push(`- **Past 12 months (${r.pastYear.start.slice(0, 7)} to ${r.pastYear.end.slice(0, 7)}):** ${signed(p.anomalyC, " °C")} against the 1991-2020 normal (${p.warmerMonths} warmer and ${p.colderMonths} colder months); precipitation ${fmt(p.precipitationPercentOfNormal, "%")} of normal.`);
  L.push(`- **Degree days (base ${DD_BASE_C} °C):** ${fmt(p.hdd)} heating and ${fmt(p.cdd)} cooling over the 12 months.`);
  if (r.flood.value) L.push(`- **River flood outlook (next 30 days):** ${r.flood.value.outlook}${r.flood.value.peak ? `, peak median ${fmt(r.flood.value.peak.median, " m³/s")} on ${r.flood.value.peak.date}` : ""}${highMember(r.flood.value)}.`);
  else L.push(`- **River flood outlook:** not available here (${r.flood.missing}).`);
  if (r.projection.value) {
    const h = r.projection.value.hotDays, w = r.projection.value.heavyRainDays, t = r.projection.value.meanHigh;
    L.push(`- **2041-2050 against 2001-2010 (model median):** daily high ${signed(t.change, " °C")}, hot days a year ${fmt(h.baseline)} to ${fmt(h.future)}, heavy-rain days a year ${fmt(w.baseline)} to ${fmt(w.future)}.`);
  } else L.push(`- **Climate projection:** not available here (${r.projection.missing}).`);
  L.push("", "## The past 12 months against the normal", "");
  L.push("| Month | Mean °C | Normal °C | Anomaly °C | Precip mm | % of normal | HDD | CDD |", "|---|---|---|---|---|---|---|---|");
  for (const m of r.pastYear.months) L.push(`| ${m.month} | ${fmt(m.meanTempC)} | ${fmt(m.normalTempC)} | ${signed(m.anomalyC)} | ${fmt(m.precipitationMm)} | ${fmt(m.precipitationPercentOfNormal)} | ${fmt(m.hdd)} | ${fmt(m.cdd)} |`);
  L.push("", "## River flood outlook", "");
  if (r.flood.value) {
    const f = r.flood.value;
    L.push(`River cell ${f.river.cell.lat}, ${f.river.cell.lon} (${f.river.distanceKm} km from the point), discharge now ${fmt(f.river.dischargeNow, " m³/s")}. Outlook: **${f.outlook}**${highMember(f)}.`, "");
    if (f.returnLevels) L.push(`Return levels from ${f.returnLevels.years} years of reanalysis: 2-year ${f.returnLevels["2"]}, 5-year ${f.returnLevels["5"]}, 10-year ${f.returnLevels["10"]}, 20-year ${f.returnLevels["20"]}, 50-year ${f.returnLevels["50"]} m³/s.`, "");
    if (f.peak) L.push(`Forecast peak: median ${f.peak.median} m³/s on ${f.peak.date} (a ${fmt(f.peak.returnPeriodYears)}-year level); highest member ${fmt(f.peak.max)} m³/s (${fmt(f.peak.returnPeriodYearsHighestMember)}-year).`, "");
    L.push(f.caveat);
  } else L.push(`Not available at this point: ${r.flood.missing}`);
  L.push("", "## Climate model projection, 2041-2050 against 2001-2010", "");
  if (r.projection.value) {
    const v = r.projection.value;
    L.push("| Measure | 2001-2010 | 2041-2050 | Change | 2041-2050 model range |", "|---|---|---|---|---|");
    const row = (label, x) => L.push(`| ${label} | ${fmt(x.baseline)} | ${fmt(x.future)} | ${signed(x.change)} | ${x.futureRange ? `${x.futureRange[0]} to ${x.futureRange[1]}` : "n/a"} |`);
    row("Mean daily high, °C", v.meanHigh); row(`Hot days a year (high ${30} °C or more)`, v.hotDays);
    row("Annual precipitation, mm", v.precipitation); row("Heavy-rain days a year (20 mm or more)", v.heavyRainDays);
    L.push("", v.note);
  } else L.push(`Not available at this point: ${r.projection.missing}`);
  L.push("", "## Sources and credits", "", `${OPEN_METEO_ATTRIBUTION} ${C3S_CREDIT} ${CEMS_CREDIT} ${CMIP6_CREDIT}${r.place ? ` ${GEONAMES_ATTRIBUTION}` : ""}`, "", CLIMATE_REPORT_DISCLAIMER);
  return L.join("\n");
}

export async function climateRiskReport(i) {
  const loc = await resolveLocation(i);
  const point = { lat: loc.lat, lon: loc.lon };
  const past = await pastYear(point);
  const flood = await optionalLeg(() => handlerOf(WEATHER_HAZARD_TOOLS, "flood-outlook")({ ...point, days: 30 }));
  const projection = await optionalLeg(async () => {
    const hiBase = await projectionOf(point, "temperature_max", PROJECTION_BASELINE);
    const hiFut = await projectionOf(point, "temperature_max", PROJECTION_FUTURE);
    const pBase = await projectionOf(point, "precipitation", PROJECTION_BASELINE);
    const pFut = await projectionOf(point, "precipitation", PROJECTION_FUTURE);
    return { meanHigh: shift(hiBase, hiFut, "mean"), hotDays: shift(hiBase, hiFut, "hotDays"), precipitation: shift(pBase, pFut, "total"), heavyRainDays: shift(pBase, pFut, "heavyRainDays"), note: hiFut.note };
  });
  const r = { ...locationFields(loc), asOf: utcDay(Date.now()), pastYear: past, flood, projection };
  const report = climateRiskMarkdown(r);
  return {
    ...locationFields(loc),
    report,
    pastYear: past,
    flood: flood.value ? { outlook: flood.value.outlook, highestMemberOutlook: flood.value.highestMemberOutlook, river: flood.value.river, returnLevels: flood.value.returnLevels, peak: flood.value.peak } : { available: false, reason: flood.missing },
    projection: projection.value ? { meanHighC: projection.value.meanHigh, hotDays: projection.value.hotDays, precipitationMm: projection.value.precipitation, heavyRainDays: projection.value.heavyRainDays, baseline: "2001-2010", future: "2041-2050" } : { available: false, reason: projection.missing },
    tables: [{ name: "past-12-months", label: "The past 12 months against the 1991-2020 normal", columns: ["Month", "Mean °C", "Normal °C", "Anomaly °C", "Precipitation mm", "% of normal", "HDD", "CDD"], rows: past.months.map((m) => [m.month, m.meanTempC, m.normalTempC, m.anomalyC, m.precipitationMm, m.precipitationPercentOfNormal, m.hdd, m.cdd]) }],
    sources: [
      { title: "Open-Meteo historical weather (ERA5 reanalysis)", url: "https://open-meteo.com/en/docs/historical-weather-api" },
      { title: "Open-Meteo flood API (GloFAS)", url: "https://open-meteo.com/en/docs/flood-api" },
      { title: "Open-Meteo climate change API (CMIP6)", url: "https://open-meteo.com/en/docs/climate-api" },
    ],
    meta: { disclaimer: CLIMATE_REPORT_DISCLAIMER, writtenBy: "code" },
    source: "computed from Open-Meteo archive, flood and climate data (CC BY 4.0)",
    credit: `${C3S_CREDIT} ${CEMS_CREDIT} ${CMIP6_CREDIT}`,
  };
}

export const WEATHER_REPORT_TOOLS = [
  {
    route: "GET /api/climate-risk-report",
    name: "Site climate risk report",
    slug: "climate-risk-report",
    upstreamHosts: ["archive-api.open-meteo.com", "flood-api.open-meteo.com", "climate-api.open-meteo.com", "geocoding-api.open-meteo.com"],
    attribution: "open-meteo-c3s",
    category: "data",
    price: "$0.04",
    description:
      `Site climate risk report, written by code: the past 12 months against the 1991-2020 normal with degree days, the 30-day river flood outlook against return levels, and the 2041-2050 climate projection. ?place=Cologne. ${ATTRIBUTIONS["open-meteo-c3s"]}`,
    tags: ["climate-risk", "climate", "flood", "projection", "degree-days", "anomaly", "report", "weather"],
    discovery: {
      input: { lat: 50.94, lon: 6.96 },
      inputSchema: {
        properties: { ...LOCATION_PROPERTIES },
        required: [],
      },
      output: {
        example: {
          lat: 50.94, lon: 6.96,
          report: "# Site climate risk: 50.94, 6.96\n\nPoint 50.94, 6.96. Computed 2026-12-03 from reanalysis, GloFAS river forecasts and CMIP6 climate model output.\n\n## At a glance\n\n- **Past 12 months (2025-11 to 2026-10):** +1.9 °C against the 1991-2020 normal (11 warmer and 1 colder months); precipitation 83% of normal.\n- **Degree days (base 18 °C):** 2367 heating and 425 cooling over the 12 months.\n- **River flood outlook (next 30 days):** normal, peak median 1357.3 m³/s on 2026-12-29.\n- **2041-2050 against 2001-2010 (model median):** daily high +1.1 °C, hot days a year 5.4 to 13.3, heavy-rain days a year 2.8 to 3.4.\n\n## The past 12 months against the normal ...",
          pastYear: { start: "2025-11-01", end: "2026-10-31", months: [{ month: "2025-11", days: 30, meanTempC: 7.7, normalTempC: 6.8, anomalyC: 0.9, precipitationMm: 52.9, normalPrecipitationMm: 84.6, precipitationPercentOfNormal: 63, hdd: 310, cdd: 0 }, { month: "2026-10", days: 31, meanTempC: 12.4, normalTempC: 11.2, anomalyC: 1.2, precipitationMm: 106.7, normalPrecipitationMm: 79.5, precipitationPercentOfNormal: 134, hdd: 173, cdd: 0 }], summary: { anomalyC: 1.9, warmerMonths: 11, colderMonths: 1, precipitationMm: 761, precipitationPercentOfNormal: 83, hdd: 2367, cdd: 425 } },
          flood: { outlook: "normal", highestMemberOutlook: "normal", river: { cell: { lat: 50.975, lon: 6.925 }, distanceKm: 4.6, snapped: true, dischargeNow: 1090.4, unit: "m³/s" }, returnLevels: { "2": 6006, "5": 7683, "10": 8792, "20": 9857, "50": 11235, years: 25, firstYear: 1997, lastYear: 2021 }, peak: { date: "2026-12-29", median: 1357.3, max: 4101, returnPeriodYears: 1, returnPeriodYearsHighestMember: 1.1 } },
          projection: { meanHighC: { baseline: 14.4, future: 15.5, change: 1.1, futureRange: [15, 16.2] }, hotDays: { baseline: 5.4, future: 13.3, change: 7.9, futureRange: [9.1, 22.6] }, precipitationMm: { baseline: 902, future: 916.4, change: 14.4, futureRange: [830.4, 1072.1] }, heavyRainDays: { baseline: 2.8, future: 3.4, change: 0.6, futureRange: [2.3, 6.7] }, baseline: "2001-2010", future: "2041-2050" },
          tables: [{ name: "past-12-months", label: "The past 12 months against the 1991-2020 normal", columns: ["Month", "Mean °C", "Normal °C", "Anomaly °C", "Precipitation mm", "% of normal", "HDD", "CDD"], rows: [["2025-11", 7.7, 6.8, 0.9, 52.9, 63, 310, 0], ["2026-10", 12.4, 11.2, 1.2, 106.7, 134, 173, 0]] }],
          sources: [{ title: "Open-Meteo historical weather (ERA5 reanalysis)", url: "https://open-meteo.com/en/docs/historical-weather-api" }, { title: "Open-Meteo flood API (GloFAS)", url: "https://open-meteo.com/en/docs/flood-api" }, { title: "Open-Meteo climate change API (CMIP6)", url: "https://open-meteo.com/en/docs/climate-api" }],
          meta: { disclaimer: CLIMATE_REPORT_DISCLAIMER, writtenBy: "code" },
          source: "computed from Open-Meteo archive, flood and climate data (CC BY 4.0)",
          credit: `${C3S_CREDIT} ${CEMS_CREDIT} ${CMIP6_CREDIT}`,
        },
      },
    },
    validateInput: (i) => { checkLocation(i); },
    handler: climateRiskReport,
  },
];

openMeteoLicensed(WEATHER_REPORT_TOOLS);
markEndsAtCeiling(WEATHER_REPORT_TOOLS, ["climate-risk-report"]);

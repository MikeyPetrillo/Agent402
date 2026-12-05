// Weather hazard and site kit, offline (src/tools/weather-hazard-kit.js),
// against stubbed Open-Meteo hosts:
//
//   1. marine-forecast joins the marine and wind reads by hour, names the
//      Douglas sea state per day, finds the windows inside the limits, and
//      answers a point with no sea cell 422 (not charged).
//   2. flood-outlook reads nine cells in one request and takes the largest
//      river, fits return levels to the cell's reanalysis once (kept per
//      cell, concurrent first reads shared), rates the peak, and stays
//      unrated with too few years; snap=false reads the point's own cell.
//   3. air-quality-forecast: per-day maxima, the worst hour, both AQI scales,
//      pollen null outside its coverage and levels inside it.
//   4. elevation-profile: one read for every point, distance, climb, descent
//      and the steepest leg; refuses more than 100 points or a bad point.
//   5. forecast-accuracy: bias, mean error and the rain table against the
//      reanalysis; refuses a range past the reanalysis or too long.
//   6. Every tool: wallet-only, declares its Open-Meteo hosts, ends at a run's
//      ceiling, carries the Open-Meteo licence fields and its source credit,
//      and its example has data in its lists. Inside a run's ceiling an
//      unanswered read ends at the ceiling.
//
//   node scripts/test-weather-hazard.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stubGuardResolver } from "./lib/guard-resolver-stub.js";
process.env.OPEN_METEO_READ_CACHE = "off";
delete process.env.OPEN_METEO_API_KEY;

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

const K = await import("../src/tools/weather-hazard-kit.js");
const { WALLET_ONLY_SLUGS, isComputePayable } = await import("../src/pow.js");
const { OPEN_METEO_SITE_URL, CC_BY_4_URL, OPEN_METEO_ATTRIBUTION, CEMS_CREDIT, MARINE_CREDIT, DEM_CREDIT, CAMS_CREDIT, C3S_CREDIT } = await import("../src/data-attribution.js");
const { withRunCeiling } = await import("../src/run-ceiling.js");

stubGuardResolver((host, family) => (/(^|\.)open-meteo\.com$/.test(host) ? (family === 4 ? ["93.184.216.34"] : []) : undefined));
const fetched = [];
let reply = () => new Response("{}", { status: 200 });
globalThis.fetch = async (url, init) => {
  fetched.push(String(url));
  const r = await reply(new URL(String(url)), init);
  Object.defineProperty(r, "url", { value: String(url) });
  return r;
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tool = (slug) => K.WEATHER_HAZARD_TOOLS.find((t) => t.slug === slug);
const errOf = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const hoursFrom = (day, n) => Array.from({ length: n }, (_, k) => `${isoDay(Date.parse(`${day}T00:00:00Z`) + Math.floor(k / 24) * DAY)}T${String(k % 24).padStart(2, "0")}:00`);

// ---------------------------------------------------------------------------
// 1. marine-forecast
// ---------------------------------------------------------------------------
{
  const t = tool("marine-forecast");
  // Two days from tomorrow (UTC offset 0), so no hour is in the past.
  const start = isoDay(Date.now() + DAY);
  const times = hoursFrom(start, 48);
  // Day 1: waves 3 m all day (rough). Day 2: waves 1 m from 06:00 to 14:59, wind 10 kn.
  const wave = times.map((tm, k) => (k < 24 ? 3 : (k % 24 >= 6 && k % 24 < 15 ? 1 : 2)));
  reply = (u) => {
    if (u.pathname === "/v1/marine") return json({ latitude: 43.63, longitude: 7.29, utc_offset_seconds: 0, timezone: "GMT", hourly: { time: times, wave_height: wave, swell_wave_height: wave.map((w) => w * 0.8), wave_period: times.map(() => 6), sea_surface_temperature: times.map(() => 17) } });
    return json({ hourly: { time: times, wind_speed_10m: times.map(() => 10), wind_gusts_10m: times.map(() => 14), is_day: times.map((tm) => (Number(tm.slice(11, 13)) >= 7 && Number(tm.slice(11, 13)) < 18 ? 1 : 0)) } });
  };
  fetched.length = 0;
  const a = await t.handler({ lat: 43.65, lon: 7.3, days: 2, maxWaveM: 1.5, maxWindKt: 18 });
  ok(fetched.length === 2 && fetched.some((u) => new URL(u).host === "marine-api.open-meteo.com") && fetched.some((u) => new URL(u).host === "api.open-meteo.com" && new URL(u).searchParams.get("wind_speed_unit") === "kn"), "two reads: the marine host and the forecast host's wind in knots");
  ok(a.daily.length === 2 && a.daily[0].seaState === 5 && a.daily[0].seaStateLabel === "rough" && a.daily[1].seaState === 4, "each day names the Douglas sea state of its highest wave (3 m rough, 2 m moderate)");
  ok(a.found && a.count === 1 && a.windows[0].start === `${times[24].slice(0, 10)}T07:00` && a.windows[0].end === `${times[24].slice(0, 10)}T14:00` && a.windows[0].hours === 8, "the one window is the daylight hours with 1 m waves on day 2 (07:00-14:00)");
  ok(a.daily[0].hoursInsideLimits === 0 && a.daily[1].hoursInsideLimits === 8 && a.hoursInsideLimits === 8, "hours inside the limits are counted per day and in all");
  const night = await t.handler({ lat: 43.65, lon: 7.3, days: 2, maxWaveM: 1.5, maxWindKt: 18, daylightOnly: false });
  ok(night.windows[0].start.endsWith("T06:00") && night.windows[0].hours === 9, "daylightOnly=false counts the dark hours too");
  const gusty = await t.handler({ lat: 43.65, lon: 7.3, days: 2, maxWaveM: 1.5, maxWindKt: 18, maxGustKt: 12 });
  ok(!gusty.found && gusty.count === 0 && gusty.windows.length === 0, "a gust limit under every hour's gust leaves no window");
  ok(a.credit === MARINE_CREDIT && /not for navigation/.test(a.caveat) && a.units.wind === "kn", "the answer carries the marine credit, the navigation caveat and knots");
  reply = (u) => (u.pathname === "/v1/marine" ? json({ hourly: { time: times, wave_height: times.map(() => null) } }) : json({ hourly: { time: times } }));
  const land = await errOf(() => t.handler({ lat: 48.85, lon: 2.35 }));
  ok(land?.statusCode === 422 && /No sea data/.test(land.message), "a point with no sea cell is a 422 naming why");
  fetched.length = 0;
  for (const bad of [{ lat: 43, lon: 7, days: 8 }, { lat: 43, lon: 7, maxWaveM: -1 }, { lat: 43, lon: 7, daylightOnly: "maybe" }, { lat: 43, lon: 7, minHours: 1.5 }]) {
    ok((await errOf(() => t.handler(bad)))?.statusCode === 400, `marine refuses ${JSON.stringify(bad)} with 400`);
  }
  ok(fetched.length === 0, "a refused input makes no upstream read");
  ok(K.seaStateOf(0).seaState === 0 && K.seaStateOf(14.1).seaState === 9 && K.seaStateOf(null).seaState === null, "the Douglas scale's ends");
}

// ---------------------------------------------------------------------------
// 2. flood-outlook
// ---------------------------------------------------------------------------
{
  const t = tool("flood-outlook");
  K._resetFloodCache();
  const days = Array.from({ length: 5 }, (_, k) => isoDay(Date.now() + k * DAY));
  // Annual maxima 1000, 1100, ... over 20 full years: the Gumbel fit is known in closed form.
  const histTimes = [], histVals = [];
  for (let y = 2000; y < 2020; y++) for (let d = 0; d < 365; d++) { histTimes.push(isoDay(Date.UTC(y, 0, 1) + d * DAY)); histVals.push(d === 100 ? 1000 + (y - 2000) * 100 : 50); }
  let histReads = 0;
  const cellAnswer = (lat, lon, base) => ({ latitude: lat, longitude: lon, daily: { time: days, river_discharge: days.map(() => base), river_discharge_median: days.map((_, k) => base + k * 10), river_discharge_p25: days.map(() => base - 5), river_discharge_p75: days.map(() => base + 5), river_discharge_min: days.map(() => base - 9), river_discharge_max: days.map((_, k) => base + k * 400) } });
  reply = (u) => {
    if (u.searchParams.get("start_date")) { histReads += 1; return json({ latitude: Number(u.searchParams.get("latitude")), longitude: Number(u.searchParams.get("longitude")), daily: { time: histTimes, river_discharge: histVals } }); }
    const lats = u.searchParams.get("latitude").split(","), lons = u.searchParams.get("longitude").split(",");
    // The cell to the north-west carries the big river.
    return json(lats.map((la, k) => cellAnswer(Number(la) + 0.0123, Number(lons[k]) - 0.0012, k === 0 ? 1500 : 3)));
  };
  fetched.length = 0;
  const a = await t.handler({ lat: 50.94, lon: 6.96, days: 5 });
  const first = new URL(fetched[0]);
  ok(first.host === "flood-api.open-meteo.com" && first.searchParams.get("latitude").split(",").length === 9 && first.searchParams.get("forecast_days") === "5", "one forecast read covers the nine cells around the point");
  ok(fetched.length === 2 && histReads === 1, "the cell's reanalysis is read once");
  ok(a.river.snapped && a.river.cell.lat === 50.902 && a.river.dischargeNow === 1500 && a.river.distanceKm > 0, "the largest river cell is taken and named with its distance");
  const mean = 1950, sd = Math.sqrt(Array.from({ length: 20 }, (_, k) => (1000 + k * 100 - mean) ** 2).reduce((x, y) => x + y, 0) / 19);
  const beta = sd * Math.sqrt(6) / Math.PI, u0 = mean - 0.5772156649 * beta;
  ok(a.returnLevels.years === 20 && a.returnLevels.firstYear === 2000 && Math.abs(a.returnLevels["10"] - Math.round(u0 - beta * Math.log(-Math.log(0.9)))) <= 1, `the 10-year level is the Gumbel fit to the annual maxima (${a.returnLevels["10"]})`);
  ok(a.peak.date === days[4] && a.peak.median === 1540 && a.peak.max === 3100 && a.outlook === "normal" && a.highestMemberOutlook === "severe", `the outlook follows the highest median, and a highest member past the 20-year level is its own field (${a.outlook}, ${a.highestMemberOutlook})`);
  ok(a.daily.length === 5 && a.daily.every((r) => r.returnPeriodYears >= 1), "every day carries the return period of its median");
  ok(a.credit === CEMS_CREDIT && /not an official flood warning/.test(a.caveat), "the answer carries the GloFAS credit and the not-a-warning caveat");
  fetched.length = 0; histReads = 0;
  await t.handler({ lat: 50.94, lon: 6.96, days: 5 });
  ok(fetched.length === 1 && histReads === 0, "a second call at the same cell reads only the forecast: the return levels are kept");
  K._resetFloodCache(); histReads = 0;
  await Promise.all([t.handler({ lat: 50.94, lon: 6.96, days: 5 }), t.handler({ lat: 50.94, lon: 6.96, days: 5 })]);
  ok(histReads === 1, "two concurrent first calls at a cell share one reanalysis read");
  fetched.length = 0;
  await t.handler({ lat: 50.94, lon: 6.96, days: 5, snap: false });
  ok(new URL(fetched[0]).searchParams.get("latitude").split(",").length === 1, "snap=false reads the point's own cell only");
  const L = { 2: 10, 5: 20, 20: 40 };
  ok(K.floodLevelOf(L, 45) === "severe" && K.floodLevelOf(L, 25) === "high" && K.floodLevelOf(L, 12) === "elevated" && K.floodLevelOf(L, 5) === "normal" && K.floodLevelOf(null, 100) === "unrated" && K.floodLevelOf(L, null) === "unrated", "the outlook words follow the documented rule");
  // Too few full years: unrated, said in a field.
  K._resetFloodCache();
  const shortT = histTimes.slice(0, 365 * 5), shortV = histVals.slice(0, 365 * 5);
  reply = (u) => (u.searchParams.get("start_date") ? json({ daily: { time: shortT, river_discharge: shortV } }) : json([cellAnswer(50.9, 6.9, 100)]));
  const un = await t.handler({ lat: 50.94, lon: 6.96, days: 5, snap: false });
  ok(un.returnLevels === null && un.outlook === "unrated" && /5 full years/.test(un.unrated) && un.peak.returnPeriodYears === null, "fewer than ten full years leaves the levels unrated and says so");
  reply = () => json([{ latitude: 0, longitude: 0, daily: { time: days, river_discharge_median: days.map(() => null) } }]);
  ok((await errOf(() => t.handler({ lat: 0, lon: -30 })))?.statusCode === 422, "no river cell in reach is a 422");
  // The live replies for lat -82, lon 20: a list of points, then one point.
  const offGrid = { latitude: null, longitude: null, generationtime_ms: 0.0189, utc_offset_seconds: 0, timezone: "GMT", timezone_abbreviation: "GMT" };
  reply = (u) => json(u.searchParams.get("latitude").split(",").map((_, k) => (k ? { ...offGrid, location_id: k } : offGrid)));
  const pole = await errOf(() => t.handler({ lat: -82, lon: 20 }));
  ok(pole?.statusCode === 422 && /No river discharge.*or the poles/.test(pole.message), `points off the river grid are the same 422 (${pole?.statusCode})`);
  reply = () => json({ error: true, reason: "No data is available for this location" }, 400);
  const one = await errOf(() => t.handler({ lat: -82, lon: 21, snap: false }));
  ok(one?.statusCode === 422 && /No river discharge/.test(one.message), `one point off the grid (the source's 400) is the same 422 (${one?.message})`);
  reply = () => json([offGrid, { ...offGrid, latitude: -81.95, longitude: 20 }]);
  ok((await errOf(() => t.handler({ lat: -82, lon: 22 })))?.statusCode === 502, "an entry that has a latitude and no data is still a 502");
  K._resetFloodCache();
  reply = (u) => (u.searchParams.get("start_date") ? json({ error: true, reason: "boom" }, 500) : json([cellAnswer(50.9, 6.9, 100)]));
  const e5 = await errOf(() => t.handler({ lat: 50.94, lon: 6.96, days: 5, snap: false }));
  ok(e5?.statusCode >= 500 && K._floodCacheStats().entries === 0, "a failed reanalysis read is an error and nothing is kept");
  ok((await errOf(() => t.handler({ lat: 50, lon: 6, days: 31 })))?.statusCode === 400, "days over 30 is a 400");
}

// ---------------------------------------------------------------------------
// 3. air-quality-forecast
// ---------------------------------------------------------------------------
{
  const t = tool("air-quality-forecast");
  const times = hoursFrom("2026-12-02", 48);
  const us = times.map((_, k) => (k === 30 ? 210 : 40 + (k % 24)));
  reply = () => json({ timezone: "Asia/Kolkata", hourly: { time: times, us_aqi: us, european_aqi: us.map((v) => v / 2), pm2_5: us.map((v) => v / 3), ozone: times.map(() => 50), uv_index: times.map(() => 2), birch_pollen: times.map(() => null), grass_pollen: times.map(() => null) } });
  fetched.length = 0;
  const a = await t.handler({ lat: 28.61, lon: 77.21, days: 2 });
  ok(fetched.length === 1 && new URL(fetched[0]).host === "air-quality-api.open-meteo.com" && new URL(fetched[0]).searchParams.get("forecast_days") === "2", "one read of the air quality host");
  ok(a.daily.length === 2 && a.daily[0].usAqiMax === 63 && a.daily[0].usCategory === "Moderate" && a.daily[1].usAqiMax === 210 && a.daily[1].usCategory === "Very Unhealthy" && a.daily[1].euCategory === "Extremely poor", "per-day maxima with both AQI scales' categories");
  ok(a.worstHour.time === times[30] && a.worstHour.usAqi === 210, "the worst hour overall");
  ok(a.daily.every((d) => d.pollen === null) && /Europe only/.test(a.pollenCoverage), "pollen is null outside its coverage");
  reply = () => json({ hourly: { time: times, us_aqi: us, european_aqi: us, birch_pollen: times.map((_, k) => (k === 5 ? 120 : 0)), grass_pollen: times.map(() => 0) } });
  const eu = await t.handler({ lat: 48.1, lon: 11.6, days: 2 });
  ok(eu.daily[0].pollen.birch.max === 120 && eu.daily[0].pollen.birch.level === "high" && eu.daily[0].pollen.grass.level === "none" && eu.daily[0].pollen.olive.max === null, "pollen levels by type where it is covered");
  ok(a.credit === CAMS_CREDIT, "the answer carries the CAMS credit");
  ok((await errOf(() => t.handler({ lat: 28, lon: 77, days: 6 })))?.statusCode === 400, "days over 5 is a 400");
}

// ---------------------------------------------------------------------------
// 4. elevation-profile
// ---------------------------------------------------------------------------
{
  const t = tool("elevation-profile");
  reply = (u) => json({ elevation: u.searchParams.get("latitude").split(",").map((_, k) => [100, 300, 200][k] ?? 0) });
  fetched.length = 0;
  const a = await t.handler({ points: [[45, 7], { lat: 45.01, lon: 7 }, [45.02, 7]] });
  ok(fetched.length === 1 && new URL(fetched[0]).pathname === "/v1/elevation" && new URL(fetched[0]).searchParams.get("latitude") === "45,45.01,45.02", "one read for every point, in order");
  ok(a.count === 3 && a.points[1].elevationM === 300 && a.path.gainM === 200 && a.path.lossM === 100 && a.path.minM === 100 && a.path.maxM === 300, "climb, descent, lowest and highest");
  ok(Math.abs(a.path.distanceKm - 2.224) < 0.01 && a.path.steepestLeg.fromIndex === 0 && Math.abs(a.path.steepestLeg.gradePercent - 18) < 0.2, `distance and the steepest leg in percent grade (${a.path.distanceKm} km, ${a.path.steepestLeg.gradePercent}%)`);
  const one = await t.handler({ points: "45,7" });
  ok(one.count === 1 && one.path === null, "one point (as a query string) has no path");
  fetched.length = 0;
  ok((await errOf(() => t.handler({ points: Array.from({ length: 101 }, () => [1, 1]) })))?.statusCode === 400, "more than 100 points is a 400");
  ok((await errOf(() => t.handler({ points: [[91, 0]] })))?.statusCode === 400 && (await errOf(() => t.handler({ points: [["", 0]] })))?.statusCode === 400 && (await errOf(() => t.handler({})))?.statusCode === 400, "a bad or missing point is a 400");
  ok(fetched.length === 0, "a refused input makes no upstream read");
  ok(a.credit === DEM_CREDIT && /WorldDEM-30/.test(a.credit), "the answer carries the full DEM attribution");
}

// ---------------------------------------------------------------------------
// 5. forecast-accuracy
// ---------------------------------------------------------------------------
{
  const t = tool("forecast-accuracy");
  const days = ["2025-06-01", "2025-06-02", "2025-06-03", "2025-06-04"];
  reply = (u) => (u.host === "historical-forecast-api.open-meteo.com"
    ? json({ daily: { time: days, temperature_2m_max: [20, 22, 24, 26], temperature_2m_min: [10, 10, 10, 10], precipitation_sum: [5, 0, 2, 0] } })
    : json({ daily: { time: days, temperature_2m_max: [19, 22, 27, 26], temperature_2m_min: [11, 11, 11, 11], precipitation_sum: [3, 4, 0, 0] } }));
  fetched.length = 0;
  const a = await t.handler({ lat: 41.88, lon: -87.63, start: "2025-06-01", end: "2025-06-04" });
  ok(fetched.length === 2 && fetched.some((u) => new URL(u).host === "historical-forecast-api.open-meteo.com") && fetched.some((u) => new URL(u).host === "archive-api.open-meteo.com"), "two reads: the historical forecast and the reanalysis");
  ok(a.high.bias === -0.5 && a.high.mae === 1 && a.high.withinTolerancePercent === 75 && a.low.bias === -1 && a.low.withinTolerancePercent === 100, "bias, mean error and the share within 2 degrees");
  ok(a.rain.hits === 1 && a.rain.misses === 1 && a.rain.falseAlarms === 1 && a.rain.correctNegatives === 1 && a.rain.hitRatePercent === 50 && a.rain.falseAlarmPercent === 50, "the rain-day table");
  const f = await t.handler({ lat: 41.88, lon: -87.63, start: "2025-06-01", end: "2025-06-04", units: "fahrenheit" });
  ok(f.high.bias === -0.9 && f.units === "°F" && f.days[0].forecastHigh === 68, "Fahrenheit converts values and differences");
  for (const bad of [{ start: "2021-12-31", end: "2022-01-02" }, { start: "2025-01-01", end: "2025-06-01" }, { start: "2025-06-02", end: "2025-06-01" }, { end: isoDay(Date.now()) }]) {
    ok((await errOf(() => t.handler({ lat: 41, lon: -87, ...bad })))?.statusCode === 400, `forecast-accuracy refuses ${JSON.stringify(bad)} with 400`);
  }
  ok(a.credit === C3S_CREDIT, "the answer carries the C3S credit (the reanalysis)");
}

// ---------------------------------------------------------------------------
// 6. Every tool
// ---------------------------------------------------------------------------
{
  for (const t of K.WEATHER_HAZARD_TOOLS) {
    ok(WALLET_ONLY_SLUGS.has(t.slug) && !isComputePayable(t), `${t.slug}: wallet-only (it reads the network)`);
    ok(Array.isArray(t.upstreamHosts) && t.upstreamHosts.every((h) => /(^|\.)open-meteo\.com$/.test(h)) && t.upstreamHosts.some((h) => h === "geocoding-api.open-meteo.com") === Boolean(t.discovery.inputSchema.properties.place), `${t.slug}: declares its Open-Meteo hosts, the place lookup when it takes a place`);
    ok(t.endsAtCeiling === true, `${t.slug}: ends at a run's ceiling`);
    ok(t.description.length <= 500, `${t.slug}: the description fits a listing whole (${t.description.length} characters)`);
    ok(t.description.includes(OPEN_METEO_ATTRIBUTION) && t.description.trim().endsWith("."), `${t.slug}: the description carries the Open-Meteo credit`);
    const ex = t.discovery.output.example;
    ok(ex.attributionText === OPEN_METEO_ATTRIBUTION && ex.sourceUrl === OPEN_METEO_SITE_URL && ex.licenseUrl === CC_BY_4_URL && typeof ex.credit === "string", `${t.slug}: the example carries the licence fields and a source credit`);
    ok(Object.values(ex).filter(Array.isArray).every((xs) => xs.length > 0), `${t.slug}: every list in the example holds data`);
  }
  // Inside a run's ceiling, an upstream that never answers ends at the ceiling.
  reply = (_u, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  });
  const began = Date.now();
  const e = await errOf(() => withRunCeiling(300, () => tool("elevation-profile").handler({ points: [[45, 7]] })));
  ok(e instanceof Error && Number.isInteger(e.statusCode) && e.statusCode >= 500 && Date.now() - began < 5000, `an unanswered read ends at the run's ceiling with a status code (${e?.statusCode} after ${Date.now() - began} ms)`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

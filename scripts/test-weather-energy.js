// The weather energy and climate kit, offline (src/tools/weather-energy-kit.js):
//
//   1. degree-days: HDD, CDD and GDD per day from the mean of the high and
//      low; past days read from the archive, today on from the forecast, each
//      labeled; Fahrenheit bases by default with units=fahrenheit.
//   2. weather-anomaly: the 1991-2020 normal is the 30-year mean of the 15
//      days centered on each day; it is read once per 0.25 degree cell (two
//      concurrent first reads share one request) and kept; the period summary
//      sums and compares.
//   3. forecast-skill: one previous-runs read; each lead's high, low and total
//      for the date in the place's own hours; spread and change across runs; a
//      lead whose day is mostly missing is left out.
//   4. seasonal-outlook: weekly or monthly; Fahrenheit converts the mean and
//      scales the anomaly; empty periods are dropped.
//   5. solar-forecast and solar-history: irradiation is the sum of hourly
//      W/m² by day or month; energy = kWh/m² x kW x performance ratio.
//      solar-history pins cleared satellite models on every read; a place
//      only a barred source covers is answered with no read (CONTROL: a
//      place in the Americas is read).
//   6. wind-power-forecast: the generic curve (zero outside cut-in and
//      cut-out, cubic between cut-in and rated, full to cut-out).
//   7. Bad input is a 400 before any read; every tool is wallet-only, declares
//      its upstream hosts, ends at a run's ceiling and carries the licence.
//
//   node scripts/test-weather-energy.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stubGuardResolver } from "./lib/guard-resolver-stub.js";
// This suite counts the kit's own reads against stubbed answers; the read
// cache (src/tools/weather-kit.js) is off. The normals cache is the kit's own.
process.env.OPEN_METEO_READ_CACHE = "off";
delete process.env.OPEN_METEO_API_KEY;

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

const K = await import("../src/tools/weather-energy-kit.js");
const { WALLET_ONLY_SLUGS, isComputePayable } = await import("../src/pow.js");
const { OPEN_METEO_SITE_URL } = await import("../src/data-attribution.js");

stubGuardResolver((host, family) => (/(^|\.)open-meteo\.com$/.test(host) ? (family === 4 ? ["93.184.216.34"] : []) : undefined));
const fetched = [];
let reply = () => new Response("{}", { status: 200 });
globalThis.fetch = async (url) => {
  fetched.push(String(url));
  const r = await reply(new URL(String(url)));
  Object.defineProperty(r, "url", { value: String(url) });
  return r;
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tool = (slug) => K.WEATHER_ENERGY_TOOLS.find((t) => t.slug === slug);
const errOf = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const DAY = 86_400_000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const dates = (start, n) => Array.from({ length: n }, (_, k) => day(Date.parse(`${start}T00:00:00Z`) + k * DAY));

// ---------------------------------------------------------------------------
// 1. degree-days
// ---------------------------------------------------------------------------
{
  ok(JSON.stringify(K.degreeDaysOf(10, { base: 18, gddBase: 10 })) === JSON.stringify({ hdd: 8, cdd: 0, gdd: 0 }), "degree-days: a 10 °C day is 8 HDD, 0 CDD, 0 GDD at bases 18 and 10");
  ok(JSON.stringify(K.degreeDaysOf(25, { base: 18, gddBase: 10 })) === JSON.stringify({ hdd: 0, cdd: 7, gdd: 15 }), "degree-days: a 25 °C day is 0 HDD, 7 CDD, 15 GDD");
  const answer = (u) => {
    const n = 1 + Math.round((Date.parse(u.searchParams.get("end_date")) - Date.parse(u.searchParams.get("start_date"))) / DAY);
    const t = dates(u.searchParams.get("start_date"), n);
    return json({ daily: { time: t, temperature_2m_max: t.map(() => 14), temperature_2m_min: t.map(() => 4), temperature_2m_mean: t.map(() => 99) } });
  };
  reply = answer;
  fetched.length = 0;
  const out = await tool("degree-days").handler({ lat: 41.88, lon: -87.63, start: "2025-01-01", end: "2025-01-03" });
  ok(fetched.length === 1 && new URL(fetched[0]).host === "archive-api.open-meteo.com", "degree-days: a past range is one archive read");
  ok(out.days.length === 3 && out.days.every((d) => d.kind === "past" && d.tMean === 9 && d.hdd === 9 && d.cdd === 0 && d.gdd === 0), "degree-days: the daily mean is (high + low) / 2, not the upstream mean");
  ok(out.totals.hdd === 27 && out.totals.days === 3 && out.totals.pastDays === 3 && out.totals.forecastDays === 0, "degree-days: totals add the days");
  const now = Date.now();
  fetched.length = 0;
  const mixed = await tool("degree-days").handler({ lat: 41.88, lon: -87.63, start: day(now - 3 * DAY), end: day(now + 2 * DAY) });
  const hosts = fetched.map((f) => new URL(f).host);
  ok(hosts.some((h) => h === "archive-api.open-meteo.com") && hosts.some((h) => h === "api.open-meteo.com") && fetched.length === 2, "degree-days: a range across today reads the archive for past days and the forecast from today");
  ok(mixed.totals.pastDays === 3 && mixed.totals.forecastDays === 3 && mixed.days.filter((d) => d.kind === "forecast")[0].date === day(now), "degree-days: each day is labeled past or forecast");
  fetched.length = 0;
  const f = await tool("degree-days").handler({ lat: 41.88, lon: -87.63, start: "2025-01-01", end: "2025-01-01", units: "fahrenheit" });
  ok(f.base === 65 && f.gddBase === 50 && f.units === "°F" && new URL(fetched[0]).searchParams.get("temperature_unit") === "fahrenheit", "degree-days: fahrenheit reads in °F with 65 and 50 as the default bases");
}

// ---------------------------------------------------------------------------
// 2. weather-anomaly and the normals
// ---------------------------------------------------------------------------
{
  ok(K.doyOf("2021-01-01") === 0 && K.doyOf("2021-12-31") === 364 && K.doyOf("2024-02-29") === K.doyOf("2024-02-28"), "anomaly: days of the year run 0-364 and February 29 reads as February 28");
  ok(JSON.stringify(K.cellOf(41.8781, -87.6298)) === JSON.stringify({ lat: 42, lon: -87.75 }), "anomaly: the normal's cell is the nearest 0.25 degree point");
  // 30 years where each day's temperature is its day of the year and precipitation is 1 mm.
  const years = dates("1991-01-01", 10958);
  const norms = K.normalsFrom(years, years.map((d) => K.doyOf(d)), years.map(() => 1));
  ok(Math.abs(norms.temp[100] - 100) < 1e-9 && Math.abs(norms.precip[100] - 1) < 1e-9, "anomaly: the normal is the mean of the 15 days centered on the day");
  const ends = ((358 + 364) * 7 / 2 + (0 + 7) * 8 / 2) / 15; // days 358-364 and 0-7 around day 0
  ok(Math.abs(norms.temp[0] - ends) < 0.01, "anomaly: the window wraps around the year's end");
  K._resetNormalsCache();
  let normalReads = 0;
  reply = async (u) => {
    if (u.searchParams.get("start_date") === K.NORMAL_START) {
      normalReads += 1;
      await new Promise((r) => setTimeout(r, 20));
      return json({ daily: { time: years, temperature_2m_mean: years.map(() => 2), precipitation_sum: years.map(() => 2) } });
    }
    const t = dates(u.searchParams.get("start_date"), 3);
    return json({ daily: { time: t, temperature_2m_mean: [5, -1, 2], precipitation_sum: [0, 4, null] } });
  };
  const a = tool("weather-anomaly").handler;
  const [r1, r2] = await Promise.all([a({ lat: 41.88, lon: -87.63, start: "2025-01-01", end: "2025-01-03" }), a({ lat: 41.9, lon: -87.7, start: "2025-01-01", end: "2025-01-03" })]);
  ok(normalReads === 1, `anomaly: two concurrent first reads of one cell share one normals read (${normalReads})`);
  await a({ lat: 41.88, lon: -87.63, start: "2025-01-01", end: "2025-01-03" });
  ok(normalReads === 1, "anomaly: the cell's normal is kept, so a later call reads only the period");
  ok(r1.days.map((d) => d.anomaly).join() === "3,-3,0" && r1.summary.anomaly === 0 && r1.summary.daysWarmer === 1 && r1.summary.daysColder === 1, "anomaly: each day's anomaly is its mean minus the normal; the summary averages them");
  ok(r1.summary.precipitation === 4 && r1.summary.normalPrecipitation === 4 && r1.summary.precipitationPercentOfNormal === 100, "anomaly: precipitation compares only days read on both sides");
  ok(r2.normal.cell.lat === 42 && r1.credit && /Copernicus/.test(r1.credit), "anomaly: the answer names the cell and carries the Copernicus credit");
  const fr = await a({ lat: 41.88, lon: -87.63, start: "2025-01-01", end: "2025-01-03", units: "fahrenheit" });
  ok(fr.precipUnit === "mm", "weather-anomaly: names its precipitation unit");
  ok(fr.days[0].anomaly === 5.4 && fr.days[0].normal === 35.6, "anomaly: fahrenheit converts the normal and scales the anomaly by 9/5");
  const yesterday = day(Date.now() - DAY);
  const late = await errOf(() => a({ lat: 1, lon: 1, start: yesterday, end: day(Date.now()) }));
  ok(late?.statusCode === 400 && /"end"/.test(late.message), "anomaly: a range that reaches today is a 400 naming end");
  const long = await errOf(() => a({ lat: 1, lon: 1, start: "2025-01-01", end: "2025-02-15" }));
  ok(long?.statusCode === 400 && /31 days/.test(long.message), "anomaly: more than 31 days is a 400");
}

// ---------------------------------------------------------------------------
// 3. forecast-skill
// ---------------------------------------------------------------------------
{
  const date = day(Date.now());
  const hours = Array.from({ length: 24 }, (_, h) => `${date}T${String(h).padStart(2, "0")}:00`);
  reply = (u) => {
    const fields = u.searchParams.get("hourly").split(",");
    const hourly = { time: hours };
    for (const f of fields) {
      const n = Number((/_previous_day(\d)$/.exec(f) || [0, 0])[1]);
      if (f.startsWith("temperature_2m")) hourly[f] = n === 6 ? hours.map((_, h) => (h < 10 ? 1 : null)) : hours.map((_, h) => 10 + n + (h === 12 ? 5 : 0));
      else hourly[f] = hours.map(() => 0.5 * n);
    }
    return json({ timezone: "America/New_York", hourly });
  };
  fetched.length = 0;
  const out = await tool("forecast-skill").handler({ lat: 40.71, lon: -74.0 });
  const u = new URL(fetched[0]);
  ok(fetched.length === 1 && u.host === "previous-runs-api.open-meteo.com" && u.searchParams.get("start_date") === date && /temperature_2m_previous_day7/.test(u.searchParams.get("hourly")), "forecast-skill: one previous-runs read for the date, leads 0-7");
  ok(out.precipUnit === "mm", "forecast-skill: names its precipitation unit");
  ok(out.runs.length === 7 && !out.runs.some((r) => r.leadDays === 6), "forecast-skill: a lead whose day is mostly missing is left out");
  const r3 = out.runs.find((r) => r.leadDays === 3);
  ok(r3.tempMax === 18 && r3.tempMin === 13 && r3.precipitation === 36 && r3.issued === day(Date.now() - 3 * DAY), "forecast-skill: a lead's high, low and total come from that run's hours for the date");
  ok(out.spread.tempMax === 7 && out.change.fromLeadDays === 7 && out.change.toLeadDays === 0 && out.change.tempMin === -7, "forecast-skill: spread and change across runs");
  const bad = await errOf(() => tool("forecast-skill").handler({ lat: 1, lon: 1, date: "2023-12-31" }));
  ok(bad?.statusCode === 400 && /"date"/.test(bad.message), "forecast-skill: a date before 2024 is a 400");
}

// ---------------------------------------------------------------------------
// 4. seasonal-outlook
// ---------------------------------------------------------------------------
{
  reply = (u) => {
    const p = u.searchParams.has("monthly") ? "monthly" : "weekly";
    return json({ [p]: { time: ["2026-12-01", "2027-01-01", "2027-02-01"], temperature_2m_mean: [0, 10, null], temperature_2m_anomaly: [1, -2, null], precipitation_mean: [30, 20, null], precipitation_anomaly: [5, -5, null] } });
  };
  fetched.length = 0;
  const m = await tool("seasonal-outlook").handler({ lat: 41.59, lon: -93.63, period: "monthly", units: "fahrenheit" });
  ok(new URL(fetched[0]).host === "seasonal-api.open-meteo.com" && new URL(fetched[0]).searchParams.has("monthly"), "seasonal: monthly reads the monthly blocks");
  ok(m.periods.length === 2 && m.periods[0].tempMean === 32 && m.periods[0].tempAnomaly === 1.8 && m.periods[1].tempAnomaly === -3.6, "seasonal: fahrenheit converts means and scales anomalies; an empty period is dropped");
  ok(m.precipUnit === "mm" && m.units === "°F", "seasonal-outlook: precipitation stays in mm, named, when temperatures are in °F");
  const w = await tool("seasonal-outlook").handler({ lat: 41.59, lon: -93.63 });
  ok(w.period === "weekly" && new URL(fetched.at(-1)).searchParams.has("weekly"), "seasonal: weekly is the default");
  const e = await errOf(() => tool("seasonal-outlook").handler({ lat: 1, lon: 1, period: "daily" }));
  ok(e?.statusCode === 400 && /"period"/.test(e.message), "seasonal: another period is a 400");
  {
    // ECMWF's statement and liability disclaimer ride the answer, its example
    // and the catalog text (Open-Meteo's seasonal API docs ask for it).
    const { ECMWF_CREDIT, ECMWF_ATTRIBUTION, ATTRIBUTIONS, attributionTailOf } = await import("../src/data-attribution.js");
    const t = tool("seasonal-outlook");
    ok(/European Centre for Medium-Range Weather Forecasts \(ECMWF\)\. Source www\.ecmwf\.int\. ECMWF does not accept any liability/.test(ECMWF_CREDIT), "seasonal: the ECMWF credit carries its source and disclaimer");
    ok(m.credit === ECMWF_CREDIT && w.credit === ECMWF_CREDIT && t.discovery.output.example.credit === ECMWF_CREDIT, "seasonal: the answer and its published example carry the ECMWF credit");
    ok(t.attribution === "open-meteo-ecmwf" && attributionTailOf(t.description) === ATTRIBUTIONS["open-meteo-ecmwf"] && t.description.endsWith(ECMWF_ATTRIBUTION), "seasonal: the catalog text ends with the Open-Meteo and ECMWF sentences");
  }
}

// ---------------------------------------------------------------------------
// 5. solar
// ---------------------------------------------------------------------------
{
  const t = [...Array.from({ length: 24 }, (_, h) => `2026-12-01T${String(h).padStart(2, "0")}:00`), ...Array.from({ length: 24 }, (_, h) => `2026-12-02T${String(h).padStart(2, "0")}:00`)];
  const gti = t.map((_, k) => (k % 24 >= 8 && k % 24 < 16 ? 500 : 0)); // 8 hours of 500 W/m² a day = 4 kWh/m²
  reply = () => json({ timezone: "UTC", hourly: { time: t, global_tilted_irradiance: gti } });
  fetched.length = 0;
  const f = await tool("solar-forecast").handler({ lat: 33.45, lon: -112.07, days: 2, tilt: 25, azimuth: -10, capacityKw: 5, performanceRatio: 0.75 });
  const u = new URL(fetched[0]);
  ok(u.searchParams.get("tilt") === "25" && u.searchParams.get("azimuth") === "-10" && u.searchParams.get("forecast_days") === "2", "solar-forecast: the panel's tilt, azimuth and days go upstream");
  ok(f.days.length === 2 && f.days[0].irradiationKwhM2 === 4 && f.days[0].energyKwh === 15 && f.days[0].peakWm2 === 500 && f.days[0].peakHour === "2026-12-01T08:00", "solar-forecast: 4 kWh/m² x 5 kW x 0.75 is 15 kWh; the first peak hour is named");
  ok(f.totals.energyKwh === 30 && f.totals.irradiationKwhM2 === 8, "solar-forecast: totals add the days");
  reply = () => json({ hourly: { time: t, global_tilted_irradiance: gti.map((v, k) => (k === 33 ? null : v)) } });
  fetched.length = 0;
  const h = await tool("solar-history").handler({ lat: 40.42, lon: -3.7, start: "2026-11-01", end: "2026-11-02" });
  ok(new URL(fetched[0]).host === "satellite-api.open-meteo.com" && h.months.length === 1 && h.months[0].month === "2026-12" && h.months[0].irradiationKwhM2 === 7.5 && h.totals.hoursMissing === 1, "solar-history: months sum the satellite hours; a missing hour is counted, not filled");
  ok(h.best.month === "2026-12" && h.totals.yieldKwhPerKwp === 6, "solar-history: yield per kW peak with the default 0.8 ratio");
  const e = await errOf(() => tool("solar-history").handler({ lat: 1, lon: 1, start: "1982-12-31", end: "1983-01-02" }));
  ok(e?.statusCode === 400 && /"start"/.test(e.message), "solar-history: a start before 1983 is a 400");

  // Pinned sources (src/tools/satellite-sources.js): every satellite read
  // names its models, each a cleared one, nearest satellite first; a place
  // only a barred source covers is answered with no read; a place in the
  // Americas reads the NOAA source alone.
  const S = await import("../src/tools/satellite-sources.js");
  const { BARRED_OPEN_METEO_MODELS } = await import("../src/barred-upstreams.js");
  const { openMeteoRequest } = await import("../src/tools/weather-kit.js");
  const sent = (f) => new URL(f).searchParams.get("models");
  const pinned = sent(fetched.find((f) => new URL(f).host === "satellite-api.open-meteo.com"));
  ok(typeof pinned === "string" && pinned.split(",")[0] === "eumetsat_sarah3" && pinned.split(",").every((m) => S.CLEARED_SATELLITE_MODELS.includes(m)) && !pinned.split(",").some((m) => BARRED_OPEN_METEO_MODELS.includes(m)), `solar-history: a Madrid read pins cleared models, the climate record first (${pinned})`);
  ok(BARRED_OPEN_METEO_MODELS.length >= 1 && BARRED_OPEN_METEO_MODELS.every((m) => !S.CLEARED_SATELLITE_MODELS.includes(m)), "no barred satellite model is on the cleared list");
  const { toolErrorFields } = await import("../src/tool-error-fields.js");
  const { refusalReason } = await import("../src/refusal-reason.js");
  // A call no cleared source can answer is a 422, never settled on any rail
  // (x402 settles only a status under 400), with the reason in fields.
  const refusedWith = (e, word) => e?.statusCode === 422 && toolErrorFields(e).reason === word && toolErrorFields(e).charged === false && typeof toolErrorFields(e).fix === "string" && refusalReason(e.message, 422, e) === word;
  fetched.length = 0;
  const tokyo = await errOf(() => tool("solar-history").handler({ lat: 35.68, lon: 139.69, start: "2025-06-01", end: "2025-06-30" }));
  ok(fetched.length === 0, "solar-history: a place only a barred satellite covers makes no read");
  ok(refusedWith(tokyo, "source_not_cleared") && /do not allow commercial use/.test(tokyo.message), "solar-history: it answers an uncharged 422 with reason source_not_cleared and a fix");
  for (const [lat, lon, name] of [[-33.87, 151.21, "Sydney"], [61.2, -149.9, "Anchorage"], [21.3, -157.85, "Honolulu"]]) {
    fetched.length = 0;
    const out = await errOf(() => tool("solar-history").handler({ lat, lon, start: "2025-06-01", end: "2025-06-30" }));
    ok(fetched.length === 0 && refusedWith(out, "source_not_cleared"), `solar-history: ${name} makes no read and is refused uncharged`);
  }
  {
    const { runAsRouteCall, NOT_CHARGED } = await import("../src/not-charged.js");
    const asRoute = await errOf(() => runAsRouteCall(() => tool("solar-history").handler({ lat: 35.68, lon: 139.69, start: "2025-06-01", end: "2025-06-30" })));
    ok(asRoute?.message.includes(NOT_CHARGED) && !tokyo.message.includes(NOT_CHARGED), "solar-history: the refusal says nothing was charged on a route call, and not inside a step");
  }
  fetched.length = 0;
  const polar = await errOf(() => tool("solar-history").handler({ lat: -85, lon: 0, start: "2025-06-01", end: "2025-06-30" }));
  ok(fetched.length === 0 && refusedWith(polar, "out_of_record") && /No satellite record/.test(polar.message), "solar-history: a place no satellite sees makes no read and is refused uncharged (out_of_record)");
  for (const [lat, lon, name] of [[33.45, -112.07, "Phoenix"], [19.07, 72.88, "Mumbai"]]) {
    fetched.length = 0;
    const early = await errOf(() => tool("solar-history").handler({ lat, lon, start: "2024-01-01", end: "2024-12-31" }));
    ok(fetched.length === 0 && refusedWith(early, "out_of_record") && /begin in 2025/.test(early.message), `solar-history: a ${name} range before its sources' records makes no read and is refused uncharged (out_of_record)`);
  }
  // Coverage copy says what is true (devil S3, N4): Alaska and Hawaii are
  // outside the Americas this tool covers, and its refusals there say so; the
  // 1983 climate record stops at about 65N, so a place farther north (Tromso)
  // starts in 2025 and its refusal says why; DWD is credited as a product
  // source, never named a satellite operator.
  for (const [lat, lon, name] of [[61.2, -149.9, "Anchorage"], [21.3, -157.85, "Honolulu"]]) {
    fetched.length = 0;
    const out = await errOf(() => tool("solar-history").handler({ lat, lon, start: "2025-06-01", end: "2025-06-30" }));
    const said = `${out?.message} ${toolErrorFields(out).fix}`;
    ok(/Alaska and Hawaii/.test(out?.message) && /Alaska and Hawaii/.test(toolErrorFields(out).fix) && !/India and the Americas\./.test(said) && !/India or the Americas\./.test(said), `solar-history: the ${name} refusal says Alaska and Hawaii are outside (${said})`);
  }
  {
    fetched.length = 0;
    const north = await errOf(() => tool("solar-history").handler({ lat: 69.65, lon: 18.96, start: "2024-01-01", end: "2024-12-31" }));
    ok(fetched.length === 0 && refusedWith(north, "out_of_record") && /begin in 2025/.test(north.message) && /65N/.test(north.message), `solar-history: a Tromso range before 2025 is refused out_of_record and says the 1983 record stops at about 65N (${north?.message})`);
    const madridEarly = S.satelliteSourcesFor(40.42, -3.7).some((s) => s.since === "1983-01-01");
    ok(madridEarly && !S.satelliteSourcesFor(69.65, 18.96).some((s) => s.since < "2025-01-01"), "control: Madrid has the 1983 record and Tromso does not");
    const d = tool("solar-history").description;
    ok(/Alaska and Hawaii/.test(d) && /65N/.test(d) && /northern Scandinavia/.test(d) && !/EUMETSAT, DWD and NOAA geostationary/.test(d) && !/back to 1983 over Europe and Africa/.test(d), "solar-history: the description scopes Alaska and Hawaii, the 65N line, and names DWD as a product source");
  }
  // A read that comes back with no irradiance at all is refused uncharged too.
  reply = () => json({ hourly: { time: ["2025-06-01T12:00"], global_tilted_irradiance: [null] } });
  const none = await errOf(() => tool("solar-history").handler({ lat: 33.45, lon: -112.07, start: "2025-06-01", end: "2025-06-01" }));
  ok(refusedWith(none, "out_of_record"), "solar-history: a read with no irradiance is an uncharged 422 out_of_record, not a charged empty answer");
  // That refusal follows a paid upstream read, so repeats are bounded per caller:
  // after SOLAR_REFUSED_READS_PER_HOUR empty reads in the hour, under any key the
  // request carries (one address with several payment keys included), the next
  // call is answered 429 before any read, uncharged; another address still reads.
  {
    const { runAsCallerOf } = await import("../src/dispatch-caller.js");
    const as = (req) => (input) => errOf(() => runAsCallerOf({ headers: {}, cdnUnproven: false, ...req }, () => tool("solar-history").handler(input)));
    const N = K.SOLAR_REFUSED_READS_PER_HOUR;
    K.__resetSolarRefusedReadsForTest();
    fetched.length = 0;
    const outs = [];
    for (let k = 0; k < N; k++) outs.push(await as({ ip: "203.0.113.7", creditsKeyId: `key${k % 3}aaaaaaaa` })({ lat: 33.45, lon: -112.07 + k / 100, start: "2025-06-01", end: "2025-06-01" }));
    ok(fetched.length === N && outs.every((e) => refusedWith(e, "out_of_record")), `solar-history: ${N} empty reads from one address are read and refused uncharged (${fetched.length} reads)`);
    fetched.length = 0;
    const capped = await as({ ip: "203.0.113.7", creditsKeyId: "key9aaaaaaaa" })({ lat: 33.45, lon: -111, start: "2025-06-02", end: "2025-06-02" });
    ok(capped?.statusCode === 429 && capped.retryAfter > 0 && fetched.length === 0, `solar-history: the next call from that address, under a new key, is a 429 before any read (${capped?.statusCode}, ${fetched.length} reads)`);
    const other = await as({ ip: "192.0.2.80", creditsKeyId: "otherkeyaaaa" })({ lat: 33.45, lon: -111, start: "2025-06-02", end: "2025-06-02" });
    ok(refusedWith(other, "out_of_record") && fetched.length === 1, "solar-history CONTROL: another address is still read");
    // One key spread over several addresses is one caller.
    K.__resetSolarRefusedReadsForTest();
    for (let k = 0; k < N; k++) await as({ ip: `198.51.100.${10 + k}`, creditsKeyId: "walletkeyaaaa" })({ lat: 33.45, lon: -112, start: "2025-06-01", end: "2025-06-01" });
    fetched.length = 0;
    const sameKey = await as({ ip: "198.51.100.99", creditsKeyId: "walletkeyaaaa" })({ lat: 33.45, lon: -111, start: "2025-06-02", end: "2025-06-02" });
    ok(sameKey?.statusCode === 429 && fetched.length === 0, `solar-history: a key that holds them is bounded from a new address too (${sameKey?.statusCode})`);
    // A place name looked up, then refused by place: the lookup was a read, so it counts.
    K.__resetSolarRefusedReadsForTest();
    reply = (u) => (u.host.startsWith("geocoding") ? json({ results: [{ name: "Tokyo", latitude: 35.68, longitude: 139.69, country: "Japan", country_code: "JP" }] }) : json({}));
    for (let k = 0; k < N; k++) await as({ ip: "203.0.113.20" })({ place: "Tokyo", start: "2025-06-01", end: "2025-06-30" });
    fetched.length = 0;
    const byPlace = await as({ ip: "203.0.113.20" })({ place: "Tokyo", start: "2025-06-01", end: "2025-06-30" });
    const byCoords = await as({ ip: "203.0.113.21" })({ lat: 35.68, lon: 139.69, start: "2025-06-01", end: "2025-06-30" });
    ok(byPlace?.statusCode === 429 && fetched.length === 0 && refusedWith(byCoords, "source_not_cleared"), `solar-history: refusals by place after a place lookup count too; coordinates (no read) do not (${byPlace?.statusCode}, ${byCoords?.statusCode})`);
    reply = () => json({ hourly: { time: ["2025-06-01T12:00"], global_tilted_irradiance: [null] } });
    // An answered call never counts.
    K.__resetSolarRefusedReadsForTest();
    reply = () => json({ hourly: { time: ["2025-06-01T12:00"], global_tilted_irradiance: [500] } });
    fetched.length = 0;
    let answered = 0;
    for (let k = 0; k < N + 2; k++) { const r = await errOf(async () => { await runAsCallerOf({ headers: {}, ip: "203.0.113.8", cdnUnproven: false }, () => tool("solar-history").handler({ lat: 33.45, lon: -112.07, start: "2025-06-01", end: "2025-06-01" })); answered++; }); if (r) break; }
    ok(answered === N + 2 && fetched.length === N + 2, `solar-history CONTROL: answered reads are never bounded (${answered} answered)`);
    K.__resetSolarRefusedReadsForTest();
    reply = () => json({ hourly: { time: ["2025-06-01T12:00"], global_tilted_irradiance: [null] } });
  }
  // CONTROL: Europe before 2025 is read (the climate record reaches 1983).
  reply = () => json({ hourly: { time: t, global_tilted_irradiance: gti } });
  fetched.length = 0;
  const madrid = await tool("solar-history").handler({ lat: 40.42, lon: -3.7, start: "1990-01-01", end: "1990-01-31" });
  ok(fetched.length === 1 && madrid.months.length >= 1, "solar-history CONTROL: a Madrid range in 1990 is read and answered");
  // CONTROL: a place in the Americas is read, from the NOAA source alone.
  const tz = [...Array.from({ length: 24 }, (_, k) => `2025-06-01T${String(k).padStart(2, "0")}:00`)];
  reply = () => json({ hourly: { time: tz, global_tilted_irradiance: tz.map((_, k) => (k >= 6 && k < 18 ? 500 : null)), is_day: tz.map((_, k) => (k >= 6 && k < 18 ? 1 : 0)) } });
  fetched.length = 0;
  const phx = await tool("solar-history").handler({ lat: 33.45, lon: -112.07, start: "2025-06-01", end: "2025-06-01" });
  ok(fetched.length === 1 && sent(fetched[0]) === "noaa_goes19" && new URL(fetched[0]).searchParams.get("hourly") === "global_tilted_irradiance,is_day", "solar-history CONTROL: a Phoenix read is made, pinned to the NOAA source");
  ok(phx.found !== false && phx.months.length === 1 && phx.months[0].irradiationKwhM2 === 6 && phx.totals.hoursMissing === 0 && /NOAA GOES-19/.test(phx.credit), "solar-history CONTROL: it answers the month, night hours read as zero, credited to its source");
  // Several sources: an hour is taken from the first that has it.
  const two = S.mergeSatelliteHours({ time: ["2025-06-01T11:00", "2025-06-01T12:00", "2025-06-01T23:00"], global_tilted_irradiance_eumetsat_sarah3: [null, 700, null], global_tilted_irradiance_eumetsat_lsa_saf_msg: [600, 650, null], is_day_eumetsat_sarah3: [1, 1, 0] }, S.satelliteSourcesFor(40.42, -3.7));
  ok(JSON.stringify(two.values) === "[600,700,0]" && two.used.map((s) => s.model).join() === "eumetsat_sarah3,eumetsat_lsa_saf_msg", "satellite merge: the first source with the hour answers it; a night hour on an answered day is zero; each source used is credited");
  const empty = S.mergeSatelliteHours({ time: ["2024-06-01T00:00", "2024-06-01T12:00"], global_tilted_irradiance: [null, null], is_day: [0, 1] }, S.satelliteSourcesFor(33.45, -112.07));
  ok(JSON.stringify(empty.values) === "[null,null]" && empty.used.length === 0, "satellite merge: a day no source answered stays missing, nights included");
  // The request builder refuses a satellite read that does not pin cleared models.
  const refused = (p) => { try { openMeteoRequest("satellite", "/v1/archive", p); return false; } catch { return true; } };
  ok(refused({ latitude: 1, longitude: 1 }) && refused({ latitude: 1, longitude: 1, models: "satellite_radiation_seamless" }) && refused({ latitude: 1, longitude: 1, models: `eumetsat_sarah3,${BARRED_OPEN_METEO_MODELS[0]}` }) && refused({ latitude: 1, longitude: 1, models: "" }), "the request builder refuses a satellite read with no models, the seamless pick or a barred model");
  ok(!refused({ latitude: 1, longitude: 1, models: "eumetsat_sarah3,noaa_goes19" }), "CONTROL: the request builder builds a read pinned to cleared models");
}

// ---------------------------------------------------------------------------
// 6. wind-power-forecast
// ---------------------------------------------------------------------------
{
  const c = { cutIn: 3, rated: 12, cutOut: 25 };
  ok(K.powerShare(2, c) === 0 && K.powerShare(26, c) === 0 && K.powerShare(12, c) === 1 && K.powerShare(25, c) === 1, "wind: no output outside cut-in and cut-out, full output from rated to cut-out");
  ok(Math.abs(K.powerShare(7.5, c) - (7.5 ** 3 - 27) / (1728 - 27)) < 1e-12, "wind: the cube law between cut-in and rated");
  const t = Array.from({ length: 24 }, (_, h) => `2026-12-01T${String(h).padStart(2, "0")}:00`);
  reply = (u) => json({ timezone: "UTC", hourly: { time: t, [u.searchParams.get("hourly")]: t.map((_, h) => (h < 12 ? 12 : h < 18 ? 30 : 0)) } });
  fetched.length = 0;
  const w = await tool("wind-power-forecast").handler({ lat: 35.22, lon: -101.83, days: 1, hubHeight: 80, capacityKw: 2000 });
  ok(new URL(fetched[0]).searchParams.get("hourly") === "wind_speed_80m" && new URL(fetched[0]).searchParams.get("wind_speed_unit") === "ms", "wind: the hub height picks the variable, read in m/s");
  ok(w.days[0].energyKwh === 24000 && w.days[0].capacityFactor === 0.5 && w.days[0].hoursAboveCutOut === 6 && w.totals.hours === 24, "wind: 12 rated hours of 24 is 24 MWh at 2 MW and a 0.5 capacity factor");
  const e = await errOf(() => tool("wind-power-forecast").handler({ lat: 1, lon: 1, hubHeight: 100 }));
  ok(e?.statusCode === 400 && /hubHeight/.test(e.message), "wind: a hub height the forecast does not carry is a 400");
  const e2 = await errOf(() => tool("wind-power-forecast").handler({ lat: 1, lon: 1, cutIn: 13 }));
  ok(e2?.statusCode === 400 && /cutIn < rated/.test(e2.message), "wind: a curve with cut-in above rated is a 400");
}

// ---------------------------------------------------------------------------
// 7. inputs and listing
// ---------------------------------------------------------------------------
{
  fetched.length = 0;
  for (const t of K.WEATHER_ENERGY_TOOLS) {
    const e = await errOf(() => t.handler({ lat: 91, lon: 0 }));
    ok(e?.statusCode === 400, `${t.slug}: an out-of-range latitude is a 400`);
  }
  ok(fetched.length === 0, "a refused input makes no upstream read");
  for (const t of K.WEATHER_ENERGY_TOOLS) {
    ok(WALLET_ONLY_SLUGS.has(t.slug) && !isComputePayable(t), `${t.slug}: wallet-only (it reads the network)`);
    ok(Array.isArray(t.upstreamHosts) && t.upstreamHosts.every((h) => /(^|\.)open-meteo\.com$/.test(h)) && t.upstreamHosts.some((h) => h === "geocoding-api.open-meteo.com") === Boolean(t.discovery.inputSchema.properties.place), `${t.slug}: declares its Open-Meteo hosts, the place lookup included when it takes a place`);
    ok(t.endsAtCeiling === true, `${t.slug}: ends at a run's ceiling`);
    ok(/Weather data by Open-Meteo\.com/.test(t.description), `${t.slug}: the description carries the Open-Meteo credit`);
  }
  reply = () => json({ timezone: "UTC", hourly: { time: ["2026-12-01T00:00"], global_tilted_irradiance: [0] } });
  const lic = await tool("solar-forecast").handler({ lat: 1, lon: 1, days: 1 });
  ok(lic.sourceUrl === OPEN_METEO_SITE_URL && /creativecommons/.test(lic.licenseUrl || ""), "an answer carries the Open-Meteo licence links");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

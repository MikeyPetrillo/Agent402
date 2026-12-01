// climate-projection, offline (src/tools/weather-energy-kit.js), against a
// stubbed Open-Meteo climate host:
//
//   1. One read per call at most, made at the 0.25 degree cell: two points in
//      a cell share it, a later range reads only the years not yet kept (one
//      span), a kept range reads nothing, and concurrent first reads share one
//      request.
//   2. The yearly aggregates: the mean, hot days, frost days, heavy-rain days
//      and the longest dry spell, the median and range across models, each
//      model's period mean, Fahrenheit for temperatures only.
//   3. A model that does not cover a year is named in `coverage` (the shared
//      partial-answer fields) and left out of the period summary.
//   4. Bad input is a 400 before any read.
//   5. An upstream 429 or 5xx is an error with a status code, and nothing is
//      kept from it: the next call reads again.
//   6. Inside a run's ceiling an unanswered read ends at the ceiling.
//   7. The published example has the answer's fields with data in its lists;
//      the tool is wallet-only, names its upstream host (keyed host with a
//      key), ends at a run's ceiling, carries the licence and the CMIP6
//      credit, says it is model output, and carries no resale clearance.
//
//   node scripts/test-climate-projection.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stubGuardResolver } from "./lib/guard-resolver-stub.js";
process.env.OPEN_METEO_READ_CACHE = "off";
delete process.env.OPEN_METEO_API_KEY;

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

const K = await import("../src/tools/weather-energy-kit.js");
const { openMeteoRequest } = await import("../src/tools/weather-kit.js");
const { WALLET_ONLY_SLUGS, isComputePayable } = await import("../src/pow.js");
const { ATTRIBUTIONS, CMIP6_CREDIT, CMIP6_ATTRIBUTION, OPEN_METEO_ATTRIBUTION, OPEN_METEO_SITE_URL, CC_BY_4_URL } = await import("../src/data-attribution.js");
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
const tool = K.WEATHER_ENERGY_TOOLS.find((t) => t.slug === "climate-projection");
const errOf = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const DAY = 86_400_000;
const MODELS = K.CLIMATE_MODELS.map((m) => m.id);

// The stub's daily answer: `valueOf(modelIndex, date, year)` per model, over the dates asked for.
function climateAnswer(u, valueOf) {
  const field = u.searchParams.get("daily");
  const t = [];
  for (let ms = Date.parse(`${u.searchParams.get("start_date")}T00:00:00Z`); ms <= Date.parse(`${u.searchParams.get("end_date")}T00:00:00Z`); ms += DAY) t.push(new Date(ms).toISOString().slice(0, 10));
  const daily = { time: t };
  u.searchParams.get("models").split(",").forEach((id, k) => { daily[`${field}_${id}`] = t.map((d) => valueOf(k, d, Number(d.slice(0, 4)))); });
  return json({ latitude: Number(u.searchParams.get("latitude")), longitude: Number(u.searchParams.get("longitude")), daily });
}
// Model k reads a flat 10 + k every day.
const flat = (u) => climateAnswer(u, (k) => 10 + k);

ok(Boolean(tool), "the kit holds climate-projection");

// ---------------------------------------------------------------------------
// 1. One read per call at most, shared inside a cell
// ---------------------------------------------------------------------------
{
  K._resetClimateCache();
  reply = flat;
  fetched.length = 0;
  const a = await tool.handler({ lat: 41.8781, lon: -87.6298, startYear: 2041, endYear: 2046 });
  ok(fetched.length === 1, `a first call makes one upstream read (${fetched.length})`);
  const u = new URL(fetched[0]);
  ok(u.host === "climate-api.open-meteo.com" && u.pathname === "/v1/climate", "the read goes to the climate host");
  ok(u.searchParams.get("latitude") === "42" && u.searchParams.get("longitude") === "-87.75" && a.cell.lat === 42 && a.cell.lon === -87.75 && a.lat === 41.8781, "the read is made at the 0.25 degree cell point, and the answer names the cell beside the caller's point");
  ok(JSON.stringify(a.cell) === JSON.stringify(K.cellOf(41.8781, -87.6298)), "the cell is the one weather-anomaly uses (cellOf)");
  ok(u.searchParams.get("start_date") === "2041-01-01" && u.searchParams.get("end_date") === "2046-12-31" && u.searchParams.get("daily") === "temperature_2m_mean" && u.searchParams.get("models") === MODELS.join(","), "one measure, the years asked for, all seven models");
  const b = await tool.handler({ lat: 41.95, lon: -87.7, startYear: 2041, endYear: 2046 });
  ok(fetched.length === 1 && JSON.stringify(b.years) === JSON.stringify(a.years) && b.lat === 41.95, `a second point in the same cell reads nothing upstream (${fetched.length} reads)`);
  await tool.handler({ lat: 41.8781, lon: -87.6298, startYear: 2043, endYear: 2045 });
  ok(fetched.length === 1, "a range inside the kept years reads nothing");
  const c = await tool.handler({ lat: 41.8781, lon: -87.6298, startYear: 2045, endYear: 2050 });
  const u2 = new URL(fetched[1] ?? "http://none/");
  ok(fetched.length === 2 && u2.searchParams.get("start_date") === "2047-01-01" && u2.searchParams.get("end_date") === "2050-12-31", `an overlapping range reads only its missing years, in one read (${fetched.length - 1}: ${u2.searchParams.get("start_date")}..${u2.searchParams.get("end_date")})`);
  ok(c.years.length === 6 && c.years[0].year === 2045 && c.years[5].year === 2050 && c.years.every((y) => y.models === 7), "kept and newly read years answer together");
  await tool.handler({ lat: 41.8781, lon: -87.6298, startYear: 2041, endYear: 2046, variable: "precipitation" });
  ok(fetched.length === 3 && new URL(fetched[2]).searchParams.get("daily") === "precipitation_sum", "another measure in the cell is its own read");
  await tool.handler({ lat: 41.6, lon: -87.63, startYear: 2041, endYear: 2046 });
  ok(fetched.length === 4 && new URL(fetched[3]).searchParams.get("latitude") === "41.5", "a point in the next cell reads that cell");

  K._resetClimateCache();
  fetched.length = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  reply = async (url) => { await gate; return flat(url); };
  const both = Promise.all([tool.handler({ lat: 10.01, lon: 10.01, startYear: 2001, endYear: 2002 }), tool.handler({ lat: 10.02, lon: 10.02, startYear: 2001, endYear: 2002 })]);
  await new Promise((r) => setTimeout(r, 20));
  release();
  const [x, y] = await both;
  ok(fetched.length === 1 && JSON.stringify(x.years) === JSON.stringify(y.years), `two concurrent first reads of a cell share one request (${fetched.length})`);
  ok(K._climateCacheStats().entries === 1 && K._climateCacheStats().years === 2, "what is kept is one entry per cell and measure, a row per year");
}

// ---------------------------------------------------------------------------
// 2. The yearly aggregates
// ---------------------------------------------------------------------------
{
  const times = [], vals = [];
  for (let ms = Date.parse("2041-01-01T00:00:00Z"); ms <= Date.parse("2041-12-31T00:00:00Z"); ms += DAY) { times.push(new Date(ms).toISOString().slice(0, 10)); vals.push(times.length <= 40 ? 31 : 20); }
  const tmax = K.climateYearly("temperature_max", times, vals).get(2041);
  ok(tmax.hotDays === 40 && Math.abs(tmax.mean - (40 * 31 + 325 * 20) / 365) < 1e-9, "temperature_max: the annual mean of the daily high and the days at 30 °C or more");
  ok(K.climateYearly("temperature_min", times, vals.map((v, k) => (k < 12 ? -1 : 3))).get(2041).frostDays === 12, "temperature_min: days under 0 °C are frost days");
  // 365 days: 10 dry, 1 wet at 25 mm, 30 dry, the rest 2 mm.
  const rain = times.map((_, k) => (k < 10 ? 0 : k === 10 ? 25 : k < 41 ? 0.5 : 2));
  const p = K.climateYearly("precipitation", times, rain).get(2041);
  ok(p.heavyRainDays === 1 && p.longestDrySpellDays === 30 && Math.abs(p.total - (25 + 30 * 0.5 + 324 * 2)) < 1e-9, "precipitation: the total, days of 20 mm or more and the longest run of days under 1 mm");
  ok(K.climateYearly("temperature_mean", times, vals.map((v, k) => (k < 20 ? null : v))).get(2041) === null, "a year with too few days from a model is not a value");

  K._resetClimateCache();
  reply = (u) => climateAnswer(u, (k, d, y) => (k === 6 ? 32 : 10 + k) + (y - 2041));
  const out = await tool.handler({ lat: 1, lon: 1, startYear: 2041, endYear: 2042, variable: "temperature_max" });
  ok(out.units === "°C" && out.variable === "temperature_max" && out.startYear === 2041 && out.endYear === 2042, "the answer echoes the measure, the years and the unit");
  ok(JSON.stringify(out.years[0]) === JSON.stringify({ year: 2041, models: 7, mean: { median: 13, min: 10, max: 32 }, hotDays: { median: 0, min: 0, max: 365 } }), `a year row is the median and range across the models (${JSON.stringify(out.years[0])})`);
  ok(out.years[1].mean.median === 14 && out.years[1].hotDays.max === 365, "each year is aggregated on its own");
  ok(out.models.length === 7 && out.models[0].model === "CMCC-CM2-VHR4" && out.models[0].years === 2 && out.models[0].mean === 10.5 && out.models[6].hotDays === 365 && out.models.every((m) => typeof m.institution === "string" && m.institution.length > 3), "each model is named with its institution and its mean over the period");
  ok(out.summary.models === 7 && out.summary.mean.median === 13.5 && out.summary.mean.min === 10.5 && out.summary.mean.max === 32.5 && out.summary.hotDays.max === 365, "the period summary is the median and range of the models' period means");
  ok(out.coverage.complete === true && out.coverage.truncated === false && out.coverage.returned === 14 && out.coverage.matched === 14 && out.coverage.missing.length === 0, "full coverage says so in fields");
  const f = await tool.handler({ lat: 1, lon: 1, startYear: 2041, endYear: 2042, variable: "temperature_max", units: "fahrenheit" });
  ok(f.units === "°F" && f.years[0].mean.median === 55.4 && f.years[0].hotDays.max === 365 && f.models[0].mean === 50.9, "fahrenheit converts the temperatures and leaves the day counts");
  reply = (u) => climateAnswer(u, () => 2);
  const pr = await tool.handler({ lat: 1, lon: 1, startYear: 2041, endYear: 2041, variable: "precipitation", units: "fahrenheit" });
  ok(pr.units === "mm" && pr.years[0].total.median === 730 && pr.years[0].heavyRainDays.max === 0 && pr.years[0].longestDrySpellDays.max === 0 && Object.keys(pr.metrics).join() === "total,heavyRainDays,longestDrySpellDays", "precipitation answers in mm whatever the temperature unit");
  K._resetClimateCache();
  fetched.length = 0;
  reply = flat;
  const d = await tool.handler({ lat: 1, lon: 1 });
  ok(d.variable === "temperature_mean" && d.startYear === 2041 && d.endYear === 2050 && d.years.length === 10 && fetched.length === 1, "defaults: temperature_mean over the last ten years served, in one read");
  const e = await tool.handler({ lat: 1, lon: 1, endYear: 1952 });
  ok(e.startYear === 1950 && e.endYear === 1952, "a default start never precedes the first year served");
}

// ---------------------------------------------------------------------------
// 3. A model that does not cover a year
// ---------------------------------------------------------------------------
{
  K._resetClimateCache();
  reply = (u) => climateAnswer(u, (k, d, y) => (k === 4 && y === 2050 ? null : 10 + k));
  const out = await tool.handler({ lat: 2, lon: 2, startYear: 2049, endYear: 2050 });
  ok(out.years[0].models === 7 && out.years[1].models === 6, "a year row counts the models that cover it");
  ok(out.coverage.complete === false && out.coverage.truncated === true && out.coverage.returned === 13 && out.coverage.matched === 14 && JSON.stringify(out.coverage.missing) === JSON.stringify([{ model: "EC-Earth3P-HR", years: [2050] }]), `coverage names the model and year missing, in fields (${JSON.stringify(out.coverage)})`);
  ok(out.summary.models === 6 && out.models.find((m) => m.model === "EC-Earth3P-HR").years === 1, "the period summary uses only models that cover every year; the model's row says how many years it covers");
  K._resetClimateCache();
  fetched.length = 0;
  reply = (u) => climateAnswer(u, () => null);
  const e = await errOf(() => tool.handler({ lat: 2, lon: 2, startYear: 2049, endYear: 2050 }));
  ok(e?.statusCode === 502 && K._climateCacheStats().entries === 0, "an answer with no value from any model is a 502, and is not kept");
}

// ---------------------------------------------------------------------------
// 4. Bad input is a 400 before any read
// ---------------------------------------------------------------------------
{
  K._resetClimateCache();
  reply = flat;
  fetched.length = 0;
  const cases = [
    [{}, /"lat"/], [{ lat: 91, lon: 0 }, /"lat"/], [{ lat: 0, lon: 181 }, /"lon"/], [{ lat: " ", lon: 0 }, /"lat"/], [{ lat: 0 }, /"lon"/],
    [{ lat: 0, lon: 0, variable: "wind" }, /"variable" must be one of: temperature_mean, temperature_max, temperature_min, precipitation/],
    [{ lat: 0, lon: 0, variable: ["temperature_mean"] }, /"variable"/],
    [{ lat: 0, lon: 0, variable: "toString" }, /"variable"/],
    [{ lat: 0, lon: 0, startYear: 1949, endYear: 1955 }, /"startYear"/], [{ lat: 0, lon: 0, endYear: 2051 }, /"endYear"/],
    [{ lat: 0, lon: 0, startYear: 2041.5, endYear: 2045 }, /"startYear" must be a whole number/],
    [{ lat: 0, lon: 0, startYear: "soon", endYear: 2045 }, /"startYear"/],
    [{ lat: 0, lon: 0, startYear: 2045, endYear: 2041 }, /"endYear" must be on or after "startYear"/],
    [{ lat: 0, lon: 0, startYear: 2040, endYear: 2050 }, /10 years or fewer/],
    [{ lat: 0, lon: 0, units: "kelvin" }, /"units"/],
  ];
  for (const [input, re] of cases) {
    const e = await errOf(() => tool.handler(input));
    ok(e?.statusCode === 400 && re.test(e.message), `400 for ${JSON.stringify(input)} (${e?.statusCode}: ${e?.message})`);
  }
  ok(fetched.length === 0, `no refused input reached the upstream (${fetched.length} reads)`);
  const s = await tool.handler({ lat: "41.9", lon: "-87.6", startYear: "2041", endYear: "2041" });
  ok(s.lat === 41.9 && s.years.length === 1, "query-string numbers are read as numbers");
}

// ---------------------------------------------------------------------------
// 5. An upstream refusal is an error with a status, and nothing is kept
// ---------------------------------------------------------------------------
{
  for (const [status, label] of [[429, "429"], [500, "500"], [503, "503"]]) {
    K._resetClimateCache();
    fetched.length = 0;
    reply = () => new Response("busy", { status, headers: status === 429 ? { "retry-after": "7" } : {} });
    const e = await errOf(() => tool.handler({ lat: 3, lon: 3, startYear: 2041, endYear: 2042 }));
    ok(e instanceof Error && Number.isInteger(e.statusCode) && e.statusCode >= 500 && e.statusCode <= 504, `an upstream ${label} is an error with a 5xx status code (${e?.statusCode}), never an answer`);
    if (status === 429) ok(fetched.length === 1 && e.upstreamStatus === 429, `a 429 is not retried (${fetched.length} read)`);
    ok(K._climateCacheStats().entries === 0, `nothing is kept from an upstream ${label}`);
    const before = fetched.length;
    reply = flat;
    const out = await tool.handler({ lat: 3, lon: 3, startYear: 2041, endYear: 2042 });
    ok(fetched.length === before + 1 && out.years.length === 2, `the call after an upstream ${label} reads again and answers`);
  }
  K._resetClimateCache();
  reply = () => json({ error: true, reason: "nope" });
  const e = await errOf(() => tool.handler({ lat: 3, lon: 3, startYear: 2041, endYear: 2042 }));
  ok(e?.statusCode === 502 && K._climateCacheStats().entries === 0, "a body with no daily data is a 502 and is not kept");
}

// ---------------------------------------------------------------------------
// 6. An unanswered read ends at the run's ceiling
// ---------------------------------------------------------------------------
{
  K._resetClimateCache();
  fetched.length = 0;
  reply = (_u, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  });
  const t0 = Date.now();
  const e = await errOf(() => withRunCeiling(250, () => tool.handler({ lat: 4, lon: 4, startYear: 2041, endYear: 2042 })));
  const took = Date.now() - t0;
  ok(e instanceof Error && Number.isInteger(e.statusCode) && e.statusCode >= 500 && took < 5000, `a read the upstream never answers ends at the ceiling with a status code (${e?.statusCode} after ${took} ms)`);
  ok(fetched.length === 1, `no second read starts past the ceiling (${fetched.length})`);
  ok(K._climateCacheStats().entries === 0, "nothing is kept from a read that ended at the ceiling");
  ok(tool.endsAtCeiling === true, "the tool declares that its waits end at a run's ceiling");
}

// ---------------------------------------------------------------------------
// 7. The published example and the tool's declarations
// ---------------------------------------------------------------------------
{
  K._resetClimateCache();
  reply = (u) => climateAnswer(u, (k, d, y) => (k === 4 && y === 2050 ? null : 12 + k));
  const out = await tool.handler(tool.discovery.input);
  const ex = tool.discovery.output.example;
  ok(JSON.stringify(Object.keys(out).sort()) === JSON.stringify(Object.keys(ex).sort()), `the answer to the published input has the example's fields (${Object.keys(out).filter((k) => !(k in ex)).concat(Object.keys(ex).filter((k) => !(k in out))).join(",") || "same"})`);
  ok(out.years.length === 10 && out.models.length === 7 && ex.years.length > 0 && ex.models.length > 0, "the example's lists hold data, and so does the answer");
  for (const [name, a, b] of [["years[0]", out.years[0], ex.years[0]], ["models[0]", out.models[0], ex.models[0]], ["summary", out.summary, ex.summary], ["coverage", out.coverage, ex.coverage], ["metrics", out.metrics, ex.metrics]]) {
    ok(JSON.stringify(Object.keys(a)) === JSON.stringify(Object.keys(b)), `${name} has the example's fields`);
  }
  ok(JSON.stringify(out.coverage) === JSON.stringify(ex.coverage) && JSON.stringify(out.cell) === JSON.stringify(ex.cell), "the example's cell and coverage are what the published input answers");
  ok(out.kind === "climate model output" && /not a forecast/.test(out.note) && /advice/.test(out.note) && /CMIP6/.test(out.note) && out.note === K.CLIMATE_NOTE, "the answer says it is climate model output, not a forecast or advice");
  ok(out.credit === CMIP6_CREDIT && /CMIP6/.test(out.credit) && /World Climate Research Programme/.test(out.credit) && /no warranty/.test(out.credit) && /aggregated/.test(out.credit), "the answer carries the CMIP6 credit, the no-warranty line and that the values are aggregates");
  ok(out.attributionText === OPEN_METEO_ATTRIBUTION && out.sourceUrl === OPEN_METEO_SITE_URL && out.licenseUrl === CC_BY_4_URL && ex.sourceUrl === OPEN_METEO_SITE_URL, "the answer and the example carry the Open-Meteo credit and both links");
  ok(tool.attribution === "open-meteo-cmip6" && ATTRIBUTIONS[tool.attribution] === `${OPEN_METEO_ATTRIBUTION} ${CMIP6_ATTRIBUTION}` && tool.description.endsWith(ATTRIBUTIONS[tool.attribution]), "the description ends with the Open-Meteo and CMIP6 credits");
  ok(/not a forecast or advice/.test(tool.description) && /CMIP6/.test(tool.description) && !/—/.test(tool.description), "the listing says model output, not a forecast or advice");
  ok(JSON.stringify(tool.upstreamHosts) === JSON.stringify(["climate-api.open-meteo.com"]), "the tool names its one upstream host");
  ok(WALLET_ONLY_SLUGS.has("climate-projection") && !isComputePayable("climate-projection"), "the tool is wallet-only: no proof-of-work tier");
  ok(tool.resale === undefined && tool.refAnswer === undefined, "the tool carries no resale clearance");
  ok(tool.price === K.WEATHER_ENERGY_TOOLS.find((t) => t.slug === "weather-anomaly").price, "the price is weather-anomaly's");
  ok(tool.route === "GET /api/climate-projection" && tool.category === "data" && JSON.stringify(tool.discovery.inputSchema.required) === JSON.stringify(["lat", "lon"]) && JSON.stringify(tool.discovery.inputSchema.properties.variable.enum) === JSON.stringify(Object.keys(K.CLIMATE_VARIABLES)), "the schema requires lat and lon and lists the measures");
  const keyless = openMeteoRequest("climate", "/v1/climate", { latitude: 1 }, {});
  const keyed = openMeteoRequest("climate", "/v1/climate", { latitude: 1 }, { OPEN_METEO_API_KEY: "k-test" });
  ok(keyless.host === "climate-api.open-meteo.com" && keyed.host === "customer-climate-api.open-meteo.com" && keyed.publicHost === "climate-api.open-meteo.com" && new URL(keyed.url).searchParams.get("apikey") === "k-test", "the climate API is read on its keyed host when a key is set, the public host otherwise");
  // The largest read a call can make is a known size: one measure, the year cap, seven models.
  ok(K.CLIMATE_MAX_YEARS === 10 && K.CLIMATE_MODELS.length === 7 && Object.values(K.CLIMATE_VARIABLES).every((v) => typeof v.daily === "string" && !v.daily.includes(",")), "a call's one read is bounded: one daily field, ten years, seven models");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// Weather report kit, offline (src/tools/weather-report-kit.js), against
// stubbed Open-Meteo hosts, and the two card products behind
// WEATHER_CARD_PRODUCTS (src/weather-card-switch.js):
//
//   1. climate-risk-report: the past 12 months against the normal with degree
//      days, the flood outlook and the 2041-2050 projection against 2001-2010,
//      read one upstream at a time in order; a leg's 4xx (no river in reach)
//      is carried as "not available", a 429 or 5xx ends the run.
//   2. The weather watch: the target's form, the forecast days that meet a
//      rule, and the report the monitor sends.
//   3. The monitor: a welcome report, a free daily check, a report only for a
//      day no earlier report named, and the "weather" email.
//   4. The switch: off (default), neither product is sold by card and the
//      weather watch takes no subscriber (existing ones are still looked up);
//      on, both are, the card price derived from the agent tier. The agent
//      tool is listed either way, wallet-only, code-written (no model note).
//
//   node scripts/test-weather-report.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stubGuardResolver } from "./lib/guard-resolver-stub.js";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
process.env.OPEN_METEO_READ_CACHE = "off";
delete process.env.OPEN_METEO_API_KEY;
delete process.env.WEATHER_CARD_PRODUCTS;

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

const K = await import("../src/tools/weather-report-kit.js");
const { _resetFloodCache } = await import("../src/tools/weather-hazard-kit.js");
const { _resetNormalsCache, _resetClimateCache, CLIMATE_MODELS } = await import("../src/tools/weather-energy-kit.js");
const { _resetPlaceCache } = await import("../src/tools/weather-kit.js");
const { WALLET_ONLY_SLUGS, isComputePayable } = await import("../src/pow.js");
const { reportIsModelWritten } = await import("../src/report-disclosure.js");
const { priceUsdFor, REPORT_TIERS, agentReportPriceRange } = await import("../src/report-tiers.js");
const { createMonitorScheduler } = await import("../src/monitor-scheduler.js");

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
const errOf = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const daysBetween = (a, b) => { const out = []; for (let t = Date.parse(`${a}T00:00:00Z`); t <= Date.parse(`${b}T00:00:00Z`); t += DAY) out.push(isoDay(t)); return out; };
const tool = K.WEATHER_REPORT_TOOLS.find((t) => t.slug === "climate-risk-report");

// The stub world: archive days at 12 °C mean (14/10), normal 10 °C, 2 mm a day
// (normal 1 mm); a river at 100 m³/s with a known history; climate models
// whose 2041-2050 highs run 2 °C above 2001-2010.
let floodMode = "ok";
function world(u) {
  if (u.host === "archive-api.open-meteo.com") {
    const t = daysBetween(u.searchParams.get("start_date"), u.searchParams.get("end_date"));
    if (u.searchParams.get("start_date") === "1991-01-01") return json({ daily: { time: t, temperature_2m_mean: t.map(() => 10), precipitation_sum: t.map(() => 1) } });
    return json({ daily: { time: t, temperature_2m_max: t.map(() => 14), temperature_2m_min: t.map(() => 10), precipitation_sum: t.map(() => 2) } });
  }
  if (u.host === "flood-api.open-meteo.com") {
    if (floodMode === "none") return json([{ latitude: 0, longitude: 0, daily: { time: ["2026-12-02"], river_discharge_median: [null] } }]);
    if (floodMode === "down") return json({ error: true, reason: "down" }, 503);
    if (u.searchParams.get("start_date")) {
      const t = [], v = [];
      for (let y = 2000; y < 2015; y++) for (let d = 0; d < 365; d++) { t.push(isoDay(Date.UTC(y, 0, 1) + d * DAY)); v.push(d === 50 ? 500 + (y - 2000) * 50 : 50); }
      return json({ daily: { time: t, river_discharge: v } });
    }
    const lats = u.searchParams.get("latitude").split(",");
    const t = [isoDay(Date.now()), isoDay(Date.now() + DAY)];
    return json(lats.map((la, k) => ({ latitude: Number(la), longitude: 7, daily: { time: t, river_discharge: [100, 100], river_discharge_median: t.map(() => (k === 4 ? 100 : 1)), river_discharge_p25: [90, 90], river_discharge_p75: [110, 110], river_discharge_min: [80, 80], river_discharge_max: [120, 130] } })));
  }
  if (u.host === "climate-api.open-meteo.com") {
    const field = u.searchParams.get("daily");
    const t = daysBetween(u.searchParams.get("start_date"), u.searchParams.get("end_date"));
    const future = u.searchParams.get("start_date") >= "2041";
    const daily = { time: t };
    for (const id of u.searchParams.get("models").split(",")) daily[`${field}_${id}`] = t.map((d) => (field === "precipitation_sum" ? (d.endsWith("-01") ? 25 : 1) : (future ? 17 : 15) + (d.slice(5, 7) === "07" ? 16 : 0)));
    return json({ daily });
  }
  if (u.host === "geocoding-api.open-meteo.com") return json({ results: [{ name: "Cologne", latitude: 50.94, longitude: 6.96, country: "Germany", country_code: "DE", admin1: "North Rhine-Westphalia", timezone: "Europe/Berlin" }] });
  if (u.host === "api.open-meteo.com") {
    const n = Number(u.searchParams.get("forecast_days"));
    const t = Array.from({ length: n }, (_, k) => isoDay(Date.now() + k * DAY));
    return json({ timezone: "Europe/Berlin", daily: { time: t, temperature_2m_max: t.map(() => 8), temperature_2m_min: t.map((_, k) => (k === 2 ? -3 : 2)), precipitation_sum: t.map(() => 0), snowfall_sum: t.map(() => 0), wind_gusts_10m_max: t.map(() => 20) } });
  }
  return json({}, 404);
}
const reset = () => { _resetFloodCache(); _resetNormalsCache(); _resetClimateCache(); _resetPlaceCache(); fetched.length = 0; floodMode = "ok"; };

// ---------------------------------------------------------------------------
// 1. climate-risk-report
// ---------------------------------------------------------------------------
{
  reset();
  reply = world;
  const a = await tool.handler({ lat: 50.94, lon: 6.96 });
  const hosts = fetched.map((u) => new URL(u).host);
  ok(hosts[0] === "archive-api.open-meteo.com" && hosts.some((h) => h === "flood-api.open-meteo.com") && hosts.filter((h) => h === "climate-api.open-meteo.com").length === 4, `reads the archive, the flood host and four climate spans (${hosts.join(", ")})`);
  ok(hosts.indexOf("flood-api.open-meteo.com") < hosts.indexOf("climate-api.open-meteo.com"), "the legs run in order, one at a time");
  ok(a.pastYear.months.length >= 12 && a.pastYear.summary.anomalyC === 2 && a.pastYear.summary.precipitationPercentOfNormal === 200, `the past 12 months read +2 °C and 200% of normal precipitation (${a.pastYear.summary.anomalyC}, ${a.pastYear.summary.precipitationPercentOfNormal})`);
  const spanDays = a.pastYear.months.reduce((n, m) => n + m.days, 0);
  ok(a.pastYear.summary.hdd === spanDays * 6 && a.pastYear.summary.cdd === 0, `degree days at base 18 °C (${a.pastYear.summary.hdd})`);
  const monthLength = (ym) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
  ok(a.pastYear.months.length === 12 && a.pastYear.months.every((m) => m.days === monthLength(m.month)) && a.pastYear.summary.warmerMonths + a.pastYear.summary.colderMonths <= 12, `the past year is 12 complete calendar months, no partial month counted (${a.pastYear.months.map((m) => `${m.month}:${m.days}`).join(" ")})`);
  ok(a.pastYear.start.endsWith("-01") && a.pastYear.end === isoDay(Date.parse(`${a.pastYear.end.slice(0, 7)}-01T00:00:00Z`) + (monthLength(a.pastYear.end.slice(0, 7)) - 1) * DAY) && Date.parse(`${a.pastYear.end}T00:00:00Z`) <= Date.now() - K.ARCHIVE_LAG_DAYS * DAY, `the span starts on a 1st and ends on a month's last day the archive can read (${a.pastYear.start} to ${a.pastYear.end})`);
  ok(new RegExp(`Past 12 months \\(${a.pastYear.start.slice(0, 7)} to ${a.pastYear.end.slice(0, 7)}\\)`).test(a.report), "the report names the months it covers");
  const span = (iso) => K.pastYearSpan(Date.parse(iso));
  ok(JSON.stringify(span("2026-12-03T12:00:00Z")) === JSON.stringify({ start: "2025-11-01", end: "2026-10-31" }) && JSON.stringify(span("2026-12-06T12:00:00Z")) === JSON.stringify({ start: "2025-12-01", end: "2026-11-30" }) && JSON.stringify(span("2026-01-05T00:00:00Z")) === JSON.stringify({ start: "2024-12-01", end: "2025-11-30" }) && JSON.stringify(span("2024-03-07T00:00:00Z")) === JSON.stringify({ start: "2023-03-01", end: "2024-02-29" }), "the span steps back to the last month the archive holds complete, across a year end and a leap February");
  ok(a.flood.outlook === "normal" && a.flood.returnLevels.years === 15, "the flood section carries the outlook and the return levels");
  ok(a.projection.meanHighC.change === 2 && a.projection.hotDays.baseline === 31 && a.projection.hotDays.future === 31 && a.projection.heavyRainDays.future === 12, `the projection compares 2041-2050 with 2001-2010 (${JSON.stringify(a.projection.meanHighC)})`);
  ok(/^# Site climate risk: /.test(a.report) && /## The past 12 months against the normal/.test(a.report) && /## River flood outlook/.test(a.report) && /## Climate model projection, 2041-2050 against 2001-2010/.test(a.report) && /CMIP6/.test(a.report) && /Copernicus Emergency Management Service/.test(a.report), "the markdown report has every section and the credits");
  ok(a.tables[0].rows.length === a.pastYear.months.length && a.meta.writtenBy === "code" && /not an engineering, insurance or investment assessment/.test(a.meta.disclaimer), "the figures ride as a table, with the code-written disclaimer");
  ok(!/—/.test(a.report), "no em dash in the report");

  reset(); reply = world; floodMode = "none";
  const b = await tool.handler({ lat: 0, lon: -30 });
  ok(b.flood.available === false && /No river discharge/.test(b.flood.reason) && /River flood outlook:\*\* not available here/.test(b.report), "no river in reach: the section says so and the report is still served");
  reset(); reply = world; floodMode = "down";
  const e = await errOf(() => tool.handler({ lat: 50.94, lon: 6.96 }));
  ok(e && e.statusCode >= 500, "a flood host failure ends the run with an error (not charged)");
  reset(); reply = world;
  const placed = await tool.handler({ place: "Cologne" });
  ok(placed.place?.name === "Cologne" && /^# Site climate risk: Cologne, North Rhine-Westphalia, Germany/.test(placed.report), "a place name resolves once and titles the report");
}

// ---------------------------------------------------------------------------
// 2. The weather watch
// ---------------------------------------------------------------------------
{
  ok(JSON.stringify(K.parseWatch("Chicago, IL; frost")) === JSON.stringify({ place: "Chicago, IL", rule: "frost", threshold: 0 }) && K.parseWatch("Phoenix;HEAT 40").threshold === 40 && K.parseWatch("Phoenix; heat 40").rule === "heat", "a watch is a place and a rule, with an optional threshold");
  for (const bad of ["Chicago", "Chicago; hail", "; frost", "Chicago; frost abc"]) ok((await errOf(() => K.parseWatch(bad)))?.statusCode === 400 && (await errOf(() => K.parseWatch(bad))).buyerSafe === true, `"${bad}" is refused with a message the buyer can read`);
  ok(K.watchText({ place: "Chicago, Illinois, US", rule: "frost", threshold: 0 }) === "Chicago, Illinois, US; frost" && K.watchText({ place: "X", rule: "heat", threshold: 40 }) === "X; heat 40", "the canonical watch text drops a default threshold");
  reset(); reply = world;
  const pr = await K.probeWeatherWatch("Cologne; frost");
  ok(pr.hits.length === 1 && pr.hits[0].value === -3 && pr.ids.length === 1 && pr.days.length === K.WATCH_DAYS, "the probe names the forecast days that meet the rule");
  const rep = await K.weatherWatchReport({ watch: "Cologne; frost" });
  ok(/^# Weather watch: frost at Cologne/.test(rep.report) && /1 day meet the rule|1 day meets the rule|\*\*1 day meet/.test(rep.report) && rep.tables[0].rows.length === 16 && rep.meta.writtenBy === "code", "the watch report covers 16 days and names the days that meet the rule");
}

// ---------------------------------------------------------------------------
// 3. The monitor
// ---------------------------------------------------------------------------
{
  const STORE = join(tmpdir(), `test-weather-monitor-${process.pid}.json`);
  try { rmSync(STORE); } catch { /* first run */ }
  let clock = Date.parse("2026-12-01T12:00:00Z");
  const recs = new Map([["sub_w", { subId: "sub_w", status: "active", product: "weather-watch", target: "Cologne, North Rhine-Westphalia, DE; frost", email: "w@x.com" }]]);
  const gen = [], mail = [];
  let hits = [{ date: "2026-12-03", value: -3 }];
  const probe = async (target) => ({ watch: target, rule: "frost", unit: "°C", hits, ids: hits.map((h) => h.date) });
  const sch = createMonitorScheduler({
    subs: { listActive: () => [...recs.values()], get: (id) => recs.get(id) || null },
    generate: async (kind, slug, input) => { gen.push({ kind, slug, input }); return { report: "# r", title: "t", sources: [], tables: [] }; },
    notify: async (m) => { mail.push(m); return true; },
    probeWeatherWatch: probe, baseUrl: "https://agent402.tools", storePath: STORE, now: () => clock, ownerId: "W", log: () => {}, sleep: async () => {},
  });
  let r = await sch.tick();
  ok(r.full === 1 && gen[0]?.kind === "weather" && gen[0]?.slug === "weather-watch-report" && gen[0]?.input?.watch === recs.get("sub_w").target && mail.at(-1)?.reason === "welcome", "first sight: a welcome report through weather-watch-report");
  clock += DAY + 1;
  r = await sch.tick();
  ok(r.checked === 1 && gen.length === 1, "a day later with the same frost night: a free check, no report");
  hits = [{ date: "2026-12-03", value: -3 }, { date: "2026-12-06", value: -1 }];
  clock += DAY + 1;
  r = await sch.tick();
  ok(r.full === 1 && gen.length === 2 && mail.at(-1).reason === "weather" && mail.at(-1).changes.length === 1 && /2026-12-06/.test(mail.at(-1).changes[0]), "a new day that meets the rule: one report and a 'weather' email naming only that day");
  clock += 3600_000;
  r = await sch.tick();
  ok(gen.length === 2, "inside the check interval nothing is read");
  try { rmSync(STORE); } catch { /* gone */ }
}

// ---------------------------------------------------------------------------
// 4. The switch, the listing and the labels
// ---------------------------------------------------------------------------
{
  const read = (env) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    const h = await import(${JSON.stringify(new URL("../src/human-checkout.js", import.meta.url).href)});
    const s = await import(${JSON.stringify(new URL("../src/stripe-subscriptions.js", import.meta.url).href)});
    console.log(JSON.stringify({ climate: h.HUMAN_PRODUCTS["climate-risk"] ?? null, buyable: h.isReportPurchase({ metadata: { product: "climate-risk" } }), watch: s.MONITOR_PRODUCTS["weather-watch"] ?? null, watchAll: Boolean(s.MONITOR_PRODUCTS_ALL["weather-watch"]) }));
  `], { env: { ...process.env, ...env, STRIPE_SECRET_KEY: "" }, encoding: "utf8" }).trim().split("\n").at(-1));
  const off = read({ WEATHER_CARD_PRODUCTS: "" });
  ok(off.climate === null && off.watch === null && off.watchAll === true, "off (default): neither card product is sold; existing weather watches are still looked up");
  const on = read({ WEATHER_CARD_PRODUCTS: "on" });
  ok(on.climate?.slug === "climate-risk-report" && on.climate.price === 200 && on.buyable === true && on.watch?.kind === "weather" && on.watch.price === 500, "on: the climate report at the card price derived from its agent tier, and the weather watch at the monitor price");
  ok(priceUsdFor("climate-risk-report") === 0.04 && !Object.hasOwn(REPORT_TIERS, "climate-risk-report") && agentReportPriceRange().min > 0.04, "the agent tier prices the card product without joining the model-written report tiers or their price range");
  ok(!reportIsModelWritten("climate") && !reportIsModelWritten("weather") && reportIsModelWritten("research"), "both reports are labeled code-written, not model-written");
  ok(WALLET_ONLY_SLUGS.has("climate-risk-report") && !isComputePayable(tool) && tool.endsAtCeiling === true && !tool.modelBacked, "the agent tool is wallet-only, ends at a run's ceiling and is not model-backed");
  ok(tool.upstreamHosts.some((h) => h === "climate-api.open-meteo.com") && tool.upstreamHosts.some((h) => h === "flood-api.open-meteo.com") && /Weather data by Open-Meteo\.com/.test(tool.description), "it declares its hosts and carries the Open-Meteo credit");
  ok(tool.description.length <= 500, `the description fits a listing whole (${tool.description.length} characters)`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

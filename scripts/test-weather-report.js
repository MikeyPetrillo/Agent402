// Weather report kit, offline (src/tools/weather-report-kit.js), against
// stubbed Open-Meteo hosts:
//
//   1. climate-risk-report: the past 12 months against the normal with degree
//      days, the flood outlook and the 2041-2050 projection against 2001-2010,
//      read one upstream at a time in order; a leg's 4xx (no river in reach)
//      is carried as "not available", a 429 or 5xx ends the run.
//   2. The card products that were removed (the site climate report and the
//      weather watch): neither is sold under any environment; a report
//      delivered earlier still renders under its own name, a paid session not
//      yet fulfilled is still refunded, and a stored subscriber breaks nothing.
//
//   node scripts/test-weather-report.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stubGuardResolver } from "./lib/guard-resolver-stub.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
process.env.OPEN_METEO_READ_CACHE = "off";
delete process.env.OPEN_METEO_API_KEY;

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

const K = await import("../src/tools/weather-report-kit.js");
const { _resetFloodCache } = await import("../src/tools/weather-hazard-kit.js");
const { _resetNormalsCache, _resetClimateCache, CLIMATE_MODELS } = await import("../src/tools/weather-energy-kit.js");
const { _resetPlaceCache } = await import("../src/tools/weather-kit.js");
const { WALLET_ONLY_SLUGS, isComputePayable } = await import("../src/pow.js");
const { reportIsModelWritten } = await import("../src/report-disclosure.js");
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
    if (floodMode === "offgrid") return json(u.searchParams.get("latitude").split(",").map(() => ({ latitude: null, longitude: null, timezone: "GMT" })));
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
  ok(a.flood.highestMemberOutlook === "normal" && !/highest ensemble member would read/.test(a.report), "a highest member at the median's level adds no line");
  ok(/normal, peak median 5 m³\/s on 2026-12-29 \(the single highest ensemble member would read high\)\./.test(K.climateRiskMarkdown({ lat: 1, lon: 2, asOf: "2026-12-03", pastYear: a.pastYear, projection: { missing: "x" }, flood: { value: { outlook: "normal", highestMemberOutlook: "high", river: { cell: { lat: 1, lon: 2 } }, peak: { date: "2026-12-29", median: 5, max: 25 }, caveat: "" } } })), "a highest member at another level is named beside the outlook, which follows the median");
  ok(a.projection.meanHighC.change === 2 && a.projection.hotDays.baseline === 31 && a.projection.hotDays.future === 31 && a.projection.heavyRainDays.future === 12, `the projection compares 2041-2050 with 2001-2010 (${JSON.stringify(a.projection.meanHighC)})`);
  ok(/^# Site climate risk: /.test(a.report) && /## The past 12 months against the normal/.test(a.report) && /## River flood outlook/.test(a.report) && /## Climate model projection, 2041-2050 against 2001-2010/.test(a.report) && /CMIP6/.test(a.report) && /Copernicus Emergency Management Service/.test(a.report), "the markdown report has every section and the credits");
  ok(a.tables[0].rows.length === a.pastYear.months.length && a.meta.writtenBy === "code" && /not an engineering, insurance or investment assessment/.test(a.meta.disclaimer), "the figures ride as a table, with the code-written disclaimer");
  ok(!/—/.test(a.report), "no em dash in the report");

  reset(); reply = world; floodMode = "none";
  const b = await tool.handler({ lat: 0, lon: -30 });
  ok(b.flood.available === false && /No river discharge/.test(b.flood.reason) && /River flood outlook:\*\* not available here/.test(b.report), "no river in reach: the section says so and the report is still served");
  reset(); reply = world; floodMode = "offgrid";
  const polar = await tool.handler({ lat: -82, lon: 20 });
  ok(polar.flood.available === false && /No river discharge/.test(polar.flood.reason) && polar.pastYear.months.length === 12, "a point off the river grid: the report is served with the flood leg left out");
  reset(); reply = world; floodMode = "down";
  const e = await errOf(() => tool.handler({ lat: 50.94, lon: 6.96 }));
  ok(e && e.statusCode >= 500, "a flood host failure ends the run with an error (not charged)");
  reset(); reply = world;
  const placed = await tool.handler({ place: "Cologne" });
  ok(placed.place?.name === "Cologne" && /^# Site climate risk: Cologne, North Rhine-Westphalia, Germany/.test(placed.report), "a place name resolves once and titles the report");
}

// ---------------------------------------------------------------------------
// 2. The removed card products, and the agent tool that stays
// ---------------------------------------------------------------------------
{
  // The old switch is read by nothing: set here, it must sell neither product.
  process.env.WEATHER_CARD_PRODUCTS = "on";
  const { HUMAN_PRODUCTS, isReportPurchase, createHumanCheckout } = await import("../src/human-checkout.js");
  const { MONITOR_PRODUCTS, MONITOR_PRODUCTS_ALL } = await import("../src/stripe-subscriptions.js");
  const { humanReportsPage } = await import("../src/human-reports-page.js");
  const { reportDoneHtml: renderReport } = await import("../src/report-prerender.js");
  ok(!HUMAN_PRODUCTS["climate-risk"] && !MONITOR_PRODUCTS["weather-watch"] && !MONITOR_PRODUCTS_ALL["weather-watch"], "neither the site climate report nor the weather watch is sold by card");
  ok(!/climate/i.test(humanReportsPage("https://agent402.tools")), "/reports does not offer the climate report");

  // Delivered earlier: served from its record, with no read of Stripe.
  const dir = mkdtempSync(join(tmpdir(), "weather-report-"));
  const rec = { status: "done", kind: "climate", slug: "climate-risk-report", input: "Cologne", title: "Site climate risk: Cologne", report: "# Site climate risk: Cologne\n\nBody.", sources: [], tables: [], at: "2026-12-02T12:00:00Z" };
  writeFileSync(join(dir, "cs_test_old.json"), JSON.stringify(rec));
  let reads = 0, refunds = 0;
  const session = { id: "cs_test_new", mode: "payment", payment_status: "paid", payment_intent: "pi_1", amount_total: 200, metadata: { product: "climate-risk", input: "Cologne" } };
  const checkout = createHumanCheckout({
    stripe: { checkout: { sessions: { retrieve: async () => { reads++; return session; } } }, refunds: { create: async () => { refunds++; return { id: "re_1", status: "succeeded" }; } } },
    generate: async () => { throw new Error("must not run"); }, baseUrl: "https://agent402.tools", storeDir: dir, log: () => {},
  });
  const old = await checkout.fulfill("cs_test_old");
  ok(old.status === "done" && old.report === rec.report && reads === 0, "a report delivered earlier is still served from its record");
  const html = renderReport(old);
  ok(/Site Climate Risk Report/.test(html) && !/Deep Research/i.test(html), "its page names its own product");
  ok(/<span>IPO Pipeline Digest<\/span>/.test(renderReport({ ...rec, kind: "ipo" })) && !/Deep Research/i.test(renderReport({ ...rec, kind: "a-new-kind" })), "a kind without a name never prints another product's");
  const unfulfilled = await checkout.fulfill("cs_test_new");
  ok(isReportPurchase(session) && unfulfilled.status === "error" && refunds === 1, `a paid session for it that was never fulfilled is refunded (${unfulfilled.status}, ${refunds})`);
  rmSync(dir, { recursive: true, force: true });

  // A stored weather watch subscriber: the tick reads it and does nothing.
  const STORE = join(tmpdir(), `test-weather-monitor-${process.pid}.json`);
  const recs = [{ subId: "sub_w", status: "active", product: "weather-watch", target: "Cologne; frost", email: "w@x.com", createdAt: "2026-12-01T00:00:00Z" }];
  let ran = 0;
  const sch = createMonitorScheduler({
    subs: { listActive: () => recs, get: () => recs[0] }, generate: async () => { ran++; return {}; }, notify: async () => { ran++; return true; },
    baseUrl: "https://agent402.tools", storePath: STORE, ownerId: "W", log: () => {}, sleep: async () => {},
  });
  const r = await sch.tick();
  ok(ran === 0 && !r.full && !(r.errors > 0), "a stored weather watch subscriber breaks no tick and runs nothing");
  rmSync(STORE, { force: true });

  ok(!reportIsModelWritten("climate") && !reportIsModelWritten("weather") && reportIsModelWritten("research"), "a delivered report of either kind stays labeled code-written");
  ok(WALLET_ONLY_SLUGS.has("climate-risk-report") && !isComputePayable(tool) && tool.endsAtCeiling === true && !tool.modelBacked && tool.price === "$0.04", "the agent tool stays on sale: wallet-only, ends at a run's ceiling, not model-backed, at its price");
  ok(tool.upstreamHosts.some((h) => h === "climate-api.open-meteo.com") && tool.upstreamHosts.some((h) => h === "flood-api.open-meteo.com") && /Weather data by Open-Meteo\.com/.test(tool.description), "it declares its hosts and carries the Open-Meteo credit");
  ok(tool.description.length <= 500, `the description fits a listing whole (${tool.description.length} characters)`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

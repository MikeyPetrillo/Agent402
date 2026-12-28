// Live data carries the time it was read (src/read-time.js).
//
// The front door says live data comes straight from its source, with the
// time it was read (src/positioning.js LEAD_FRESH). This suite holds the code
// to it, offline:
//   1. The helper: an answer without `fetchedAt` gets the run's start; a kit
//      that answers from an earlier read moves it back to that read and marks
//      `cached: true`; a read made during the call moves nothing; a skill
//      pack's step reports to the pack; non-object answers pass untouched.
//   2. The response cache's entry (src/cache.js): a hit carries the ORIGINAL
//      read time, `cached: true` and its age; an entry with no read time (the
//      older shape) is a miss, never a hit without one.
//   3. Kits that keep data: treasury-yield-curve's held file and Open-Meteo's
//      read cache answer with the time the source was read, not the time the
//      answer was served.
//   4. The catalog, booted (FREE_MODE, canned sources): every tool on
//      LIVE_DATA publishes `fetchedAt` in its output schema and the ones run
//      here answer with it; an answer from kept data carries its original
//      read time and an Age header. Controls: a deterministic tool neither
//      publishes nor answers a read time.
// The cache hit over real Redis is scripts/test-live-read-time-redis.js.
//
//   node scripts/test-live-read-time.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js";
import { treasuryCsv } from "./lib/read-time-stub-preload.js";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";
import { urlMatches } from "./lib/url-host.js";

const { stampReadTime, runWithReadTime, withReadTime, noteSourceRead, ageSecondsOf, isLiveDataTool } = await import("../src/read-time.js");
const { keptAnswerOf, answerEntry } = await import("../src/cache.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const iso = (ms) => new Date(ms).toISOString();

// The front door's live tools (the lead's links, the recipes, the connector's
// flagships) and a spread of the catalog's live-data tools. Each must publish a
// read time; the ones marked `run` are called below with canned sources.
const LIVE_DATA = [
  "treasury-yield-curve", "fetch-json", "weather-current", "render", "extract", "meta", "pdf",
  "perp-funding", "us-macro-series", "fx-rate", "sanctions-wallet", "search", "summarize",
  "weather-daily", "crypto-price", "dns-lookup", "edgar-filings", "earthquakes",
];
// Deterministic tools: no source, so no read time.
const DETERMINISTIC = ["uuid", "unit-convert", "hash"];
// Paid reads of this server's own records: wallet-only, but no source read.
const OWN_RECORDS = ["bestsellers", "seller-reputation", "x402-trending", "demand-radar", "seller-dossier"];

// ---- 1. the helper ----------------------------------------------------------------
{
  const start = Date.parse("2026-12-05T12:00:00.000Z");
  const a = stampReadTime({ x: 1 }, { startedAt: start });
  ok(a.fetchedAt === iso(start) && !("cached" in a), "an answer with no read time gets the run's start, and no cached mark");
  const own = iso(start + 500);
  const b = stampReadTime({ x: 1, fetchedAt: own }, { startedAt: start });
  ok(b.fetchedAt === own && !("cached" in b), "a kit's own read time from this run is kept");
  const kept = start - 600_000;
  const src = { x: 1, fetchedAt: own };
  const c = stampReadTime(src, { startedAt: start, read: kept });
  ok(c.fetchedAt === iso(kept) && c.cached === true, "a kept read moves fetchedAt back to it and marks cached: true");
  ok(src.fetchedAt === own && !("cached" in src), "the kit's own object is never changed (a copy is answered)");
  const d = stampReadTime({ cached: false }, { startedAt: start, read: kept });
  ok(d.cached === false && d.fetchedAt === iso(kept), "a kit's own cached field is left as it set it");
  const e = stampReadTime({ retrievedAt: iso(kept) }, { startedAt: start });
  const f = stampReadTime({ x: 1 }, { startedAt: start, read: start + 250 });
  ok(f.fetchedAt === iso(start + 250) && !("cached" in f), "a read reported during the run is the answer's read time");
  ok(e.fetchedAt === iso(kept) && e.cached === true, "a kit's retrievedAt from before the run is the answer's read time");
  const arr = [1, 2];
  ok(stampReadTime(arr, { startedAt: start }) === arr, "an array answer is returned untouched");
  const bin = { __binary: Buffer.from("x"), contentType: "image/png" };
  ok(stampReadTime(bin, { startedAt: start }) === bin, "a binary answer is returned untouched");

  const t0 = Date.now();
  const readNow = Date.now() + 5;
  const fresh = await runWithReadTime(async () => { noteSourceRead(readNow); return { v: 1 }; });
  ok(fresh.fetchedAt === iso(readNow) && !("cached" in fresh), "a read made during the call is its read time, and not a kept one");
  const old = t0 - 120_000;
  const step = withReadTime(async () => { noteSourceRead(old); return { step: true }; });
  const pack = await runWithReadTime(async () => { const s = await step(); return { steps: [s] }; });
  ok(pack.fetchedAt === iso(old) && pack.cached === true && pack.steps[0].fetchedAt === iso(old), "a skill pack's step reports its kept read to the pack");
  ok(ageSecondsOf({ fetchedAt: iso(t0 - 61_000) }, t0) === 61, "Age is whole seconds since fetchedAt");
  ok(isLiveDataTool({ slug: "x", upstreamHosts: ["a.example"] }) && !isLiveDataTool({ slug: "uuid" }), "a tool with an upstream is live data; one with none is not");
  ok(!isLiveDataTool({ slug: "memory-read" }, { egress: true }), "a tool that reads no outside source is not live data, though it reaches the network");
  ok(!isLiveDataTool({ slug: "v1-chat", modelBacked: true }, { egress: true }) && isLiveDataTool({ slug: "summarize", modelBacked: true }, { egress: true }), "model-backed tools are live data only when they read a named source");
}

// ---- 2. the response cache's entry --------------------------------------------------
{
  const readAt = Date.parse("2026-12-05T12:00:00.000Z");
  const now = readAt + 42_500;
  const withOwn = keptAnswerOf(answerEntry({ t: 1, fetchedAt: iso(readAt) }, readAt + 9_000), { now });
  ok(withOwn && withOwn.body.fetchedAt === iso(readAt) && withOwn.body.cached === true, "a hit carries the answer's original fetchedAt and cached: true");
  ok(withOwn && withOwn.ageSeconds === 42, `the hit's age counts from the original read (got ${withOwn?.ageSeconds})`);
  const noOwn = keptAnswerOf(answerEntry({ t: 1 }, readAt), { now });
  ok(noOwn && noOwn.body.fetchedAt === iso(readAt) && noOwn.body.cached === true, "a hit on an answer with no fetchedAt carries the time it was read");
  ok(keptAnswerOf({ t: 1, fetchedAt: iso(readAt) }, { now }) === null, "an entry of the older shape (no read time kept) is a miss");
  ok(keptAnswerOf({ v: 2, at: "never", body: {} }, { now }) === null, "an entry with an unreadable read time is a miss");
  const plain = keptAnswerOf(answerEntry({ results: [] }, readAt), { now, stamp: false });
  ok(plain && !("fetchedAt" in plain.body) && plain.ageSeconds === 42, "a discovery hit keeps its body as stored, with its age");
}

// ---- 3. kits that keep data ---------------------------------------------------------
{
  const realFetch = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input);
    reads++;
    if (/\.csv(\?|$)/.test(url)) return new Response(treasuryCsv(), { status: 200, headers: { "content-type": "text/csv" } });
    if (/open-meteo\.com\/v1\/forecast/.test(url)) return new Response(JSON.stringify((await import("./lib/read-time-stub-preload.js")).openMeteoCurrent()), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 404 });
  };
  try {
    const macro = await import("../src/tools/macro-kit.js");
    macro._resetTreasuryYieldCacheForTest();
    const curve = withReadTime(macro.MACRO_TOOLS.find((t) => t.slug === "treasury-yield-curve").handler);
    const t0 = Date.now();
    const first = await curve({});
    const t1 = Date.now();
    const at = Date.parse(first.fetchedAt);
    ok(Number.isFinite(at) && at >= t0 - 1 && at <= t1 && !("cached" in first) && first.recordDate, `treasury-yield-curve answers with its read time (${first.fetchedAt})`);
    const readsBefore = reads;
    macro._ageTreasuryYieldCacheForTest(10 * 60_000);
    const second = await curve({});
    ok(reads === readsBefore, "the second call answers from the held file (no new read)");
    ok(Date.parse(second.fetchedAt) === Date.parse(first.fetchedAt) - 10 * 60_000 && second.cached === true,
      `an answer from the held file carries the time the file was read, not the time it was served (${second.fetchedAt})`);
    macro._resetTreasuryYieldCacheForTest();

    const weather = await import("../src/tools/weather-kit.js");
    weather._resetOpenMeteoCache();
    const cur = withReadTime(weather.WEATHER_TOOLS.find((t) => t.slug === "weather-current").handler);
    const w1 = await cur({ lat: 35.68, lon: 139.69 });
    const r1 = reads;
    // The kept read must be older than the next call (a later millisecond).
    await waitUntil(() => Date.now() > Date.parse(w1.fetchedAt) + 1, { deadlineMs: 5_000, stepMs: 2 });
    const w2 = await cur({ lat: 35.68, lon: 139.69 });
    ok(reads === r1, "weather-current's second call answers from Open-Meteo's kept read");
    ok(typeof w1.fetchedAt === "string" && w2.fetchedAt === w1.fetchedAt && w2.cached === true && !("cached" in w1),
      `weather-current from a kept read carries the original read time (${w1.fetchedAt} / ${w2.fetchedAt})`);
    weather._resetOpenMeteoCache();
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ---- 3b. more kits that keep data: the SEC 13F listing and the suggest prefixes ----
{
  const realFetch = globalThis.fetch;
  let reads = 0;
  const listing = `<table><tbody><tr><td><a href="/files/structureddata/data/form-13f-data-sets/2013q2_form13f.zip" download>2013 Q2 13F</a></td><td>ZIP</td><td>1.87 MB</td></tr></tbody></table>`;
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input);
    reads++;
    if (urlMatches(url, "www.sec.gov", "/data-research/sec-markets-data/form-13f-data-sets", { scheme: "https" })) return new Response(listing, { status: 200, headers: { "content-type": "text/html" } });
    if (urlMatches(url, "en.wikipedia.org", "/w/api.php", { scheme: "https" })) return new Response(JSON.stringify(["agent4", ["Agent 47", "Agent 44"]]), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 404 });
  };
  const keptKeepsReadTime = async (label, call) => {
    const first = await call();
    const r1 = reads;
    await waitUntil(() => Date.now() > Date.parse(first.fetchedAt) + 1, { deadlineMs: 5_000, stepMs: 2 });
    const second = await call();
    ok(reads === r1, `${label}'s second call answers from its kept read (no new read)`);
    ok(typeof first.fetchedAt === "string" && !("cached" in first), `${label} answers a fresh read with its read time and no cached mark (${first.fetchedAt})`);
    ok(second.fetchedAt === first.fetchedAt && second.cached === true,
      `${label} from kept data keeps the original read time and says cached: true (${first.fetchedAt} / ${second.fetchedAt} ${second.cached})`);
  };
  try {
    const sec = await import("../src/tools/edgar-13f-datasets.js");
    sec._resetIndexCache();
    const { EDGAR_TOOLS } = await import("../src/tools/edgar-kit.js");
    const idx = withReadTime(EDGAR_TOOLS.find((t) => t.slug === "edgar-13f-datasets").handler);
    await keptKeepsReadTime("edgar-13f-datasets", () => idx({ limit: 1 }));
    sec._resetIndexCache();

    const sug = await import("../src/tools/wikipedia-suggest.js");
    sug._clearSuggestCacheForTest();
    const { SEARCH_TOOLS } = await import("../src/tools/search.js");
    const suggest = withReadTime(SEARCH_TOOLS.find((t) => t.slug === "search-suggest").handler);
    await keptKeepsReadTime("search-suggest", () => suggest({ q: "agent4", count: 2 }));
    sug._clearSuggestCacheForTest();

    // perp-funding's shared Hyperliquid read: a fresh read is the answer's
    // read time, not the end of the call (the kit stamps its own later time).
    const hl = await import("../src/tools/hyperliquid-shared.js");
    hl.__hlShared.clear();
    let readDoneAt = 0;
    const kit = withReadTime(async () => {
      await hl.hlSharedInfo({ type: "predictedFundings" }, async () => { readDoneAt = Date.now(); return [["BTC", []]]; });
      await waitUntil(() => Date.now() > readDoneAt + 5, { deadlineMs: 5_000, stepMs: 2 });
      return { fundings: [], fetchedAt: new Date().toISOString() };
    });
    const fresh = await kit();
    const at = Date.parse(fresh.fetchedAt);
    ok(at >= readDoneAt && at <= readDoneAt + 3 && !("cached" in fresh),
      `perp-funding's fresh shared read is the answer's read time, not the end of the call (${fresh.fetchedAt}, read ${new Date(readDoneAt).toISOString()})`);
    hl.__hlShared.clear();
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ---- 4. the catalog, booted ---------------------------------------------------------
const srv = await bootServer({
  stores: "live-read-time",
  args: ["--import", "./scripts/lib/guard-dns-offline.js", "--import", "./scripts/lib/read-time-stub-preload.js"],
  env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", TREASURY_YIELD_REFRESH: "off", AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999" },
});
try {
  const spec = await (await fetch(`${srv.url}/openapi-full.json`)).json();
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const pathOf = new Map(pricing.endpoints.map((e) => [e.slug, { path: e.path, method: e.method.toLowerCase() }]));
  const propsOf = (slug) => {
    const p = pathOf.get(slug);
    return p ? spec.paths?.[p.path]?.[p.method]?.responses?.["200"]?.content?.["application/json"]?.schema?.properties || null : null;
  };
  for (const slug of LIVE_DATA) {
    const props = propsOf(slug);
    ok(props && props.fetchedAt?.type === "string", `${slug} publishes fetchedAt in its output schema`);
  }
  for (const slug of DETERMINISTIC) {
    const props = propsOf(slug);
    ok(props && !("fetchedAt" in props), `control: ${slug} (deterministic) publishes no read time`);
  }
  for (const slug of OWN_RECORDS) {
    ok(isLiveDataTool({ slug }, { egress: true }) === false, `${slug} reads this server's own records, so it is not live data though it is wallet-only`);
    const props = propsOf(slug);
    ok(props && !("fetchedAt" in props), `${slug} (our own records) publishes no read time`);
  }

  const get = async (path, init) => {
    const r = await fetch(`${srv.url}${path}`, init);
    return { status: r.status, age: r.headers.get("age"), xcache: r.headers.get("x-cache"), date: Date.parse(r.headers.get("date") || ""), body: await r.json().catch(() => null) };
  };
  const t0 = Date.now() - 1000;
  const curve = await get("/api/treasury-yield-curve");
  ok(curve.status === 200 && Date.parse(curve.body?.fetchedAt) >= t0 && Date.parse(curve.body?.fetchedAt) <= Date.now(), `treasury-yield-curve answers fetchedAt (${curve.status} ${curve.body?.fetchedAt})`);
  ok(curve.age === null, "a fresh read carries no Age header");

  const fj = await get("/api/fetch-json", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://data.example.com/v1/thing.json" }) });
  ok(fj.status === 200 && Date.parse(fj.body?.fetchedAt) >= t0 && fj.body?.json?.ok === true, `fetch-json answers fetchedAt (${fj.status} ${fj.body?.fetchedAt || fj.body?.error})`);

  const w1 = await get("/api/weather-current?lat=35.68&lon=139.69");
  await waitUntil(() => Date.now() > Date.parse(w1.body?.fetchedAt) + 1, { deadlineMs: 5_000, stepMs: 2 });
  const w2 = await get("/api/weather-current?lat=35.68&lon=139.69");
  ok(w1.status === 200 && typeof w1.body?.fetchedAt === "string" && !("cached" in (w1.body || {})), `weather-current answers fetchedAt (${w1.status} ${w1.body?.fetchedAt})`);
  ok(w2.status === 200 && w2.body?.fetchedAt === w1.body?.fetchedAt && w2.body?.cached === true, `weather-current from kept data keeps the original read time (${w2.body?.fetchedAt})`);
  const expectAge = Math.floor((Date.now() - Date.parse(w1.body?.fetchedAt)) / 1000);
  ok(w2.age !== null && Number(w2.age) >= 0 && Number(w2.age) <= expectAge + 1, `weather-current from kept data carries an Age header (${w2.age})`);

  const best = await get("/api/bestsellers");
  ok(best.status === 200 && !("fetchedAt" in (best.body || {})) && best.age === null, `bestsellers answers from our own sales ledger with no read time (${best.status} ${best.body?.fetchedAt ?? "none"})`);

  const u = await get("/api/uuid");
  ok(u.status === 200 && !("fetchedAt" in (u.body || {})) && u.age === null, "control: a deterministic tool answers no read time and no Age");
} catch (e) {
  ok(false, `threw: ${e.stack || e.message}`);
} finally {
  await srv.stop();
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

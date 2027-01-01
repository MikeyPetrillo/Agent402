// Macro-kit tests — same shape as test-data-kit.js: strict on our validation
// logic (offline, deterministic) and tolerant of any single flaky upstream
// (Treasury Fiscal Data, Frankfurter/ECB, or World Bank). Fails only if an
// assertion breaks or if EVERY live call fails (which would mean our
// integration is broken, not one upstream).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stubGuardResolver, offlineGuardAnswer } from "./lib/guard-resolver-stub.js";
import { waitUntil } from "./lib/wait-until.js";
import { MACRO_TOOLS, retryTransient, withStaleFallback, parseTreasuryYieldCsv, treasuryYieldCsvUrl, TREASURY_YIELD_SOURCE, yieldKeyOf, _resetTreasuryYieldCacheForTest, _treasuryYieldReadsSettledForTest, _ageTreasuryYieldCacheForTest, refreshTreasuryYields, startTreasuryYieldRefresh, stopTreasuryYieldRefresh, TREASURY_YIELD_MAX_AGE_MS } from "../src/tools/macro-kit.js";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runAsRouteCall } from "../src/not-charged.js";

// Each handler is called as the route binder calls it (src/not-charged.js
// runAsRouteCall), so a refusal carries the charge sentence a buyer reads.
const h = (slug) => { const fn = MACRO_TOOLS.find((t) => t.slug === slug).handler; return (...args) => runAsRouteCall(() => fn(...args)); };
let assertFail = 0, liveOk = 0, liveErr = 0;
const ok = (c, m) => { if (c) console.log(`ok - ${m}`); else { assertFail++; console.error(`ASSERT FAIL - ${m}`); } };

// --- retry policy (offline, deterministic) — locks the fix for the treasury
// 504s: retry transient transport failures, NEVER a deterministic 4xx. ---
{
  const mk = (failN, sc) => { let n = 0; return async () => { n++; if (n <= failN) throw Object.assign(new Error("boom"), { statusCode: sc }); return { n }; }; };
  const r = await retryTransient(mk(1, 504), { retries: 1, backoffMs: 0 });
  ok(r.n === 2, "retryTransient retries a 504 once, then succeeds (2 attempts)");
  try { await retryTransient(mk(9, 503), { retries: 1, backoffMs: 0 }); ok(false, "persistent 503 should throw after retries exhausted"); }
  catch (e) { ok(e.statusCode === 503, `persistent 503 throws the last error (got ${e.statusCode})`); }
  const det = mk(9, 422);
  try { await retryTransient(det, { retries: 1, backoffMs: 0 }); ok(false, "422 should throw"); }
  catch (e) { ok(e.statusCode === 422, `deterministic 422 throws (got ${e.statusCode})`); }
  // The 422 thunk must have been called EXACTLY once — no retry burned.
  let onceCount = 0;
  try { await retryTransient(async () => { onceCount++; throw Object.assign(new Error("x"), { statusCode: 400 }); }, { retries: 2, backoffMs: 0 }); } catch { /* expected */ }
  ok(onceCount === 1, `a deterministic 4xx is never retried (called ${onceCount}× of a possible 3)`);
}

// --- the yield-curve tools read the U.S. Treasury's par yield curve CSV
// (offline: parser and a stubbed fetch) ---
{
  // Columns by header name, extra Treasury tenors ignored, MM/DD/YYYY to ISO,
  // oldest first, an empty cell is null, a row with no yield is dropped.
  const csv = [
    `Date,"1 Mo","1.5 Month","2 Mo","3 Mo","4 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr","7 Yr","10 Yr","20 Yr","30 Yr"`,
    "11/13/2026,4.10,4.18,4.26,4.32,4.34,4.42,4.65,4.88,4.92,4.98,5.05,5.15,5.52,5.47",
    "11/12/2026,4.12,4.18,4.26,4.32,4.35,4.42,4.65,4.86,4.90,4.95,5.02,5.10,5.48,",
    "11/11/2026,,,,,,,,,,,,,,",
  ].join("\r\n");
  const rows = parseTreasuryYieldCsv(csv);
  ok(rows.length === 2 && rows[0].recordDate === "2026-11-12" && rows[1].recordDate === "2026-11-13", `Treasury rows are ISO-dated, oldest first, empty days dropped (${rows.map((r) => r.recordDate).join(", ")})`);
  ok(JSON.stringify(rows[1]) === JSON.stringify({ recordDate: "2026-11-13", mo1: 4.10, mo3: 4.32, mo6: 4.42, yr1: 4.65, yr2: 4.88, yr3: 4.92, yr5: 4.98, yr7: 5.05, yr10: 5.15, yr20: 5.52, yr30: 5.47 }),
    `the eleven published tenors map by column name and the 1.5, 2 and 4 month columns are not read (${JSON.stringify(rows[1])})`);
  ok(rows[0].yr30 === null, "an empty tenor cell is null");
  const older = `Date,"1 Mo","2 Mo","3 Mo","4 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr","7 Yr","10 Yr","20 Yr","30 Yr"\n01/02/2024,5.55,5.54,5.46,5.41,5.24,4.80,4.33,4.09,3.93,3.95,3.95,4.25,4.08`;
  ok(parseTreasuryYieldCsv(older)[0].yr10 === 3.95, "a year file without the newer columns parses by name");
  const archive2020s = "date,1 mo,2 mo,3 mo,4 mo,6 mo,1 yr,2 yr,3 yr,5 yr,7 yr,10 yr,20 yr,30 yr\n01/02/2020,1.53,1.55,1.54,,1.57,1.56,1.58,1.59,1.67,1.79,1.88,2.19,2.33";
  const archive2010s = "Date,1 Mo,2 Mo,3 Mo,6 Mo,1 Yr,2 Yr,3 Yr,5 Yr,7 Yr,10 Yr,20 Yr,30 Yr\n1/4/10,0.05,,0.08,0.18,0.45,1.09,1.66,2.65,3.36,3.85,4.6,4.65";
  ok(parseTreasuryYieldCsv(archive2020s)[0]?.yr10 === 1.88 && parseTreasuryYieldCsv(archive2010s)[0]?.recordDate === "2010-01-04" && parseTreasuryYieldCsv(archive2010s)[0]?.yr30 === 4.65, "the archive files with lower-case columns or M/D/YY dates parse like the rest");
  ok(parseTreasuryYieldCsv(csv.split("\r\n")[0]).length === 0, "a year file with a header and no rows is an empty year, not an error");
  for (const [bad, label] of [["<!doctype html><html><title>Down</title>", "a web page"], ["Date,1 Mo\n11/13/2026,4.1", "missing tenor columns"], ["", "an empty body"]]) {
    let e = null; try { parseTreasuryYieldCsv(bad); } catch (x) { e = x; }
    ok(e?.statusCode === 502, `${label} in place of the CSV is a 502 (got ${e?.statusCode})`);
  }
  ok(treasuryYieldCsvUrl(2026) === "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rate-archives/par-yield-curve-rates-2026.csv", `the CSV is read from Treasury's rate archives, one file per year from 2024 (${treasuryYieldCsvUrl(2026)})`);
  ok(/par-yield-curve-rates-2020-2023\.csv$/.test(treasuryYieldCsvUrl(2022)) && /par-yield-curve-rates-1990-1999\.csv$/.test(treasuryYieldCsvUrl(1990)) && /par-yield-curve-rates-2024\.csv$/.test(treasuryYieldCsvUrl(2024)), "a year before 2024 is read from the multi-year archive file that holds it");

  // Handlers on a stubbed fetch: the current year first, an earlier year only
  // when the window needs more rows; each year read once (cached).
  const realFetch = globalThis.fetch;
  const undoDns = stubGuardResolver(offlineGuardAnswer);
  const Y = new Date().getUTCFullYear();
  const header = `Date,"1 Mo","1.5 Month","2 Mo","3 Mo","4 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr","7 Yr","10 Yr","20 Yr","30 Yr"`;
  const line = (mmdd, y, ten) => `${mmdd}/${y},4.1,4.1,4.1,4.3,4.3,4.4,4.6,4.8,4.9,4.9,5.0,${ten},5.5,5.4`;
  const files = {
    [Y]: [header, line("01/06", Y, "5.10"), line("01/05", Y, "5.05"), line("01/02", Y, "5.00")].join("\n"),
    [Y - 1]: [header, line("12/31", Y - 1, "4.90"), line("12/30", Y - 1, "4.80"), line("12/29", Y - 1, "4.70")].join("\n"),
  };
  const reads = [];
  // These checks count the year files a window reads. In the first weeks of
  // January the current year's file is expected to hold too few rows, so the
  // earlier years are read too (rowsSoFar, src/tools/macro-kit.js): the
  // checks read a clock in mid-June of the fixture's year, moving as the real
  // one does, so they hold on any day the suite runs.
  const realNow = Date.now, toMidYear = Date.UTC(Y, 5, 15, 12) - realNow();
  Date.now = () => realNow() + toMidYear;
  try {
    _resetTreasuryYieldCacheForTest();
    globalThis.fetch = async (url) => {
      const u = new URL(String(url?.url || url));
      const y = Number(/-(\d{4})\.csv$/.exec(u.pathname)?.[1]);
      reads.push(`${u.host}:${y}`);
      return new Response(files[y] ?? header, { status: 200, headers: { "content-type": "text/csv" } });
    };
    const curve = await h("treasury-yield-curve")({});
    ok(curve.recordDate === `${Y}-01-06` && curve.yr10 === 5.1 && curve.source === TREASURY_YIELD_SOURCE && curve.unit === "percent", `curve: the latest row of the current year, with unit and source (${JSON.stringify(curve)})`);
    ok(JSON.stringify(reads) === JSON.stringify([`home.treasury.gov:${Y}`]), `curve: one read, the current year only (${reads.join(", ")})`);
    const two = await h("treasury-yield-history")({ days: 2 });
    ok(two.days === 2 && two.count === 2 && two.history[0].recordDate === `${Y}-01-05` && reads.length === 1, `history inside the current year reads nothing more (${reads.length} reads)`);
    const five = await h("treasury-yield-history")({ days: 5 });
    ok(five.count === 5 && five.history[0].recordDate === `${Y - 1}-12-30` && five.history[4].recordDate === `${Y}-01-06`, `history across New Year joins the earlier year, oldest first (${five.history.map((r) => r.recordDate).join(", ")})`);
    ok(JSON.stringify(reads) === JSON.stringify([`home.treasury.gov:${Y}`, `home.treasury.gov:${Y - 1}`]), `history reads the earlier year only when the window needs it (${reads.join(", ")})`);
    const ten = await h("treasury-yield-history")({ days: 5, maturity: "10Y" });
    ok(ten.maturity === "yr10" && ten.count === 5 && ten.history.every((r) => JSON.stringify(Object.keys(r)) === JSON.stringify(["recordDate", "yr10"])) && ten.history[4].yr10 === five.history[4].yr10, `maturity=10Y keeps only the 10-year column per day (${JSON.stringify(ten.history[4])})`);
    ok(["10-year", "yr10", "10 yr", "10Y"].every((m) => yieldKeyOf(m) === "yr10") && yieldKeyOf("3M") === "mo3" && yieldKeyOf("3 Mo") === "mo3" && yieldKeyOf(undefined) === undefined && yieldKeyOf("4M") === null && yieldKeyOf("weekly") === null, "maturity labels read to the curve's keys; an unpublished tenor reads as none");
    let badMaturity = 0;
    try { await h("treasury-yield-history")({ days: 5, maturity: "4M" }); } catch (e) { badMaturity = e.statusCode; }
    ok(badMaturity === 400, `an unpublished maturity is a 400 (${badMaturity})`);
    const all = await h("treasury-yield-history")({ days: 250 });
    ok(all.count === 6 && reads.length === 3 && reads[2] === `home.treasury.gov:${Y - 2}`, `a window longer than the files stops after three years (${all.count} rows, ${reads.join(", ")})`);
    const spread = await h("yield-curve-spread")({});
    ok(spread.spread2s10sBps === 30 && spread.spread3m10yBps === 80 && spread.inverted2s10s === false && spread.asOf === TREASURY_YIELD_SOURCE, `spread: computed from the latest row (${JSON.stringify(spread)})`);

    // A slow upstream: every file answers after `delay` ms, or, while a gate is
    // held (hold()), only once the test releases it, so "still reading" is a
    // state the test controls rather than a race against the clock on a loaded
    // host. A short budget (TREASURY_YIELD_BUDGET_MS) keeps the bound quick.
    // settled() is the module's own signal that every read in flight has ended
    // and filled (or marked) the cache.
    const fullYear = (y, n) => [header, ...Array.from({ length: n }, (_, k) => {
      const d = new Date(Date.UTC(y, 0, 2 + k)); return line(`${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`, y, "4.50");
    }).reverse()].join("\n");
    const big = { [Y]: fullYear(Y, 230), [Y - 1]: fullYear(Y - 1, 250) };
    let delay = 0, failWith = 0, gate = null;
    const slowReads = [], doneReads = [];
    const hold = () => { let release; const promise = new Promise((r) => { release = r; }); gate = { promise }; return () => { gate = null; release(); }; };
    const settled = () => _treasuryYieldReadsSettledForTest();
    globalThis.fetch = async (url) => {
      const u = new URL(String(url?.url || url));
      const y = Number(/-(\d{4})\.csv$/.exec(u.pathname)?.[1]);
      slowReads.push(y);
      if (gate) await gate.promise; else await new Promise((r) => setTimeout(r, delay));
      doneReads.push(y);
      if (failWith) return new Response("down", { status: failWith, headers: { "content-type": "text/plain" } });
      return new Response(big[y] ?? header, { status: 200, headers: { "content-type": "text/csv" } });
    };
    const realBudget = process.env.TREASURY_YIELD_BUDGET_MS;
    process.env.TREASURY_YIELD_BUDGET_MS = "700";
    try {
      // 1. Cold, two years needed: both reads start before either answers (so
      //    two slow reads cost one read's time), and the call answers, not 503.
      //    The gate holds both reads until both have started; a reader that
      //    took the years one after the other never starts the second.
      _resetTreasuryYieldCacheForTest(); delay = 0;
      let r = null, err = null, release = hold();
      const coldFrom = slowReads.length;
      const cold = h("treasury-yield-history")({ days: 250 }).then((v) => { r = v; }, (x) => { err = x; });
      const together = await waitUntil(() => slowReads.length - coldFrom >= 2, { deadlineMs: 10_000 });
      const startedTogether = slowReads.slice(coldFrom).sort().join() === [Y - 1, Y].sort().join() && doneReads.length === coldFrom;
      release(); await cold;
      ok(together && startedTogether && r?.count === 250 && slowReads.length === coldFrom + 2, `cold multi-year history starts both years' reads before either answers, and answers inside the bound (${r?.count ?? err?.message}, reads ${slowReads.slice(coldFrom).join(", ")})`);
      // 2. Past the bound: 503 with Retry-After, before any answer (so nothing is
      //    settled), while its read is still held at the gate; the read runs on
      //    and fills the cache for the next call.
      _resetTreasuryYieldCacheForTest(); release = hold();
      err = null; r = null;
      const capFrom = doneReads.length;
      let capEnded = false;
      h("treasury-yield-curve")({}).then((v) => { r = v; }, (x) => { err = x; }).finally(() => { capEnded = true; });
      // The bound ends the call; a call with no bound would wait on the gate for good.
      await waitUntil(() => capEnded, { deadlineMs: 30_000 });
      const stillReading = doneReads.length === capFrom;
      ok(!r && err?.statusCode === 503 && err.retryAfter > 0 && / Nothing was charged\. Retry in \d+ s\.$/.test(err.message) && stillReading, `a slow upstream past the bound answers 503 with Retry-After at the bound, its read still running (${err?.statusCode} retryAfter=${err?.retryAfter}, still reading=${stillReading})`);
      release(); await settled();
      const warmFrom = slowReads.length;
      r = await h("treasury-yield-curve")({});
      ok(r.recordDate && !r.stale && slowReads.length === warmFrom, `the read it started filled the cache: the next call answers from memory with no read of its own (${slowReads.length - warmFrom} reads)`);
      // 3. A refresh that fails: the held rows are served, marked stale.
      delay = 0; failWith = 502;
      const pass = await refreshTreasuryYields(Date.now() + 31 * 60_000);
      r = await h("yield-curve-spread")({});
      ok(pass.failed >= 1 && r.stale === true && typeof r.staleAsOf === "string" && typeof r.spread2s10sBps === "number", `a failed refresh serves the held rows marked stale (${JSON.stringify(r)})`);
      r = await h("treasury-yield-history")({ days: 5 });
      ok(r.count === 5 && r.stale === true, "history from a held year whose refresh failed is marked stale too");
      // 3b. Warm calls read and parse nothing; a request-started refresh that
      //     fails fast is not retried on every request, only after the back-off.
      _resetTreasuryYieldCacheForTest(); failWith = 0; delay = 0;
      await h("treasury-yield-history")({ days: 250 });
      let mark = slowReads.length;
      for (let i = 0; i < 20; i++) await h(["treasury-yield-curve", "yield-curve-spread"][i % 2])({});
      ok(slowReads.length === mark, `warm calls read (and parse) no file (${slowReads.length - mark} reads in 20 calls)`);
      _ageTreasuryYieldCacheForTest(31 * 60_000); failWith = 502;
      // A request-started read runs in the background: wait for it to end.
      const tick = settled;
      const answers = [];
      for (let i = 0; i < 6; i++) { answers.push(await h("treasury-yield-curve")({})); await tick(); }
      ok(slowReads.length === mark + 1, `a failed request-started refresh is not retried per request (${slowReads.length - mark} reads in 6 calls)`);
      ok(answers.every((a) => a.recordDate && typeof a.yr10 === "number") && answers.slice(1).every((a) => a.stale === true), "the held curve is served meanwhile, marked stale after the failure");
      _ageTreasuryYieldCacheForTest(61_000);
      await h("treasury-yield-curve")({}); await tick();
      ok(slowReads.length === mark + 2, `past the back-off the next request starts one more read (${slowReads.length - mark} reads)`);
      failWith = 0; _ageTreasuryYieldCacheForTest(61_000);
      await h("treasury-yield-curve")({}); await tick();
      r = await h("treasury-yield-curve")({});
      ok(slowReads.length === mark + 3 && !r.stale, `a refresh that succeeds clears the stale mark (${slowReads.length - mark} reads, stale=${r.stale})`);
      // 4. The background refresh reads with no request: boot pass, single flight.
      _resetTreasuryYieldCacheForTest(); failWith = 0; delay = 50;
      const before = slowReads.length;
      startTreasuryYieldRefresh({ firstDelayMs: 0 });
      ok(startTreasuryYieldRefresh() === false, "starting the refresh twice keeps one timer");
      await waitUntil(() => slowReads.length >= before + 2, { deadlineMs: 10_000 });
      await settled();
      stopTreasuryYieldRefresh();
      const bg = slowReads.slice(before).sort();
      ok(bg.join() === [Y - 1, Y].sort().join(), `the boot pass reads this year and last year once each, with no request (${bg.join(", ")})`);
      r = await h("treasury-yield-history")({ days: 250 });
      ok(r.count === 250 && slowReads.length === before + 2, "after the boot pass a 250-day window is served from memory, with no read of its own");
      // 4b. A buyer who arrives while the boot pass is still reading (a new
      //     container, a slow source) waits on that same read and is served
      //     from it: no second read of a year, no 503, and the next call is
      //     served from memory.
      _resetTreasuryYieldCacheForTest(); failWith = 0; delay = 0;
      {
        const from = slowReads.length;
        const releasePass = hold();
        startTreasuryYieldRefresh({ firstDelayMs: 0 });
        // The pass has started both reads; the gate holds them, so nothing is held yet.
        await waitUntil(() => slowReads.length >= from + 2, { deadlineMs: 10_000 });
        const started = slowReads.slice(from).sort().join();
        let first = null, firstErr = null;
        const call = h("treasury-yield-curve")({}).then((v) => { first = v; }, (x) => { firstErr = x; });
        // A few event-loop turns for the call to reach the read it joins (turns, not a clock).
        for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
        const ownRead = slowReads.length - from - 2;
        releasePass(); await call;
        stopTreasuryYieldRefresh();
        ok(started === [Y - 1, Y].sort().join() && ownRead === 0 && !firstErr && first?.recordDate && !first.stale && slowReads.length === from + 2, `a call during the boot pass is served from that pass's read, with no read of its own (${firstErr?.statusCode ?? first?.recordDate}, ${slowReads.length - from} reads)`);
        r = await h("yield-curve-spread")({});
        ok(r?.asOf === TREASURY_YIELD_SOURCE && slowReads.length === from + 2, "the next call after it is served from the warm copy, with no read of its own");
      }
      // 5. Stale has an age limit: held rows whose last good read is older than
      //    TREASURY_YIELD_MAX_AGE_MS are not served (503, nothing charged), and
      //    the call still starts a read; under the limit they are served stale.
      failWith = 502; delay = 0;
      _ageTreasuryYieldCacheForTest(TREASURY_YIELD_MAX_AGE_MS - 3_600_000);
      r = await h("treasury-yield-curve")({}); await tick();
      ok(r.recordDate && r.stale === true, `held rows under the age limit are served marked stale (${r.staleAsOf})`);
      _ageTreasuryYieldCacheForTest(2 * 3_600_000);
      for (const slug of ["treasury-yield-curve", "treasury-yield-history", "yield-curve-spread"]) {
        err = null; r = null; mark = slowReads.length;
        try { r = await h(slug)(slug === "treasury-yield-history" ? { days: 5 } : {}); } catch (x) { err = x; }
        await tick();
        ok(!r && err?.statusCode === 503 && err.retryAfter > 0 && / Nothing was charged\. Retry in \d+ s\.$/.test(err.message), `${slug}: held rows past the age limit answer 503, never the old yields (${err?.statusCode ?? JSON.stringify(r)})`);
        _ageTreasuryYieldCacheForTest(61_000);
      }
      failWith = 0; _ageTreasuryYieldCacheForTest(61_000);
      try { await h("treasury-yield-curve")({}); } catch { /* starts the read */ }
      await tick();
      r = await h("treasury-yield-curve")({});
      ok(r.recordDate && !r.stale, "a read that succeeds serves the curve again");
    } finally {
      if (realBudget === undefined) delete process.env.TREASURY_YIELD_BUDGET_MS; else process.env.TREASURY_YIELD_BUDGET_MS = realBudget;
    }
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
    undoDns();
    _resetTreasuryYieldCacheForTest();
  }
}

// --- the first days of a year, before Treasury puts that year's file up: its
// address answers 404 (the 2027 files did on 2027-01-01, and every yield answer
// was a 503). A fixed clock, the nominal and the real files apart. ---
{
  const realFetch = globalThis.fetch, realNow = Date.now, undoDns = stubGuardResolver(offlineGuardAnswer);
  const M = await import("../src/tools/us-macro-series.js");
  const nominal = (rows) => `Date,"1 Mo","1.5 Month","2 Mo","3 Mo","4 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr","7 Yr","10 Yr","20 Yr","30 Yr"\n${rows.map(([d, ten]) => `${d},4.1,4.1,4.1,4.3,4.3,4.4,4.6,4.8,4.9,4.9,5.0,${ten},5.5,5.4`).join("\n")}`;
  const real = (rows) => `Date,"5 YR","7 YR","10 YR","20 YR","30 YR"\n${rows.map(([d, ten]) => `${d},1.5,1.6,${ten},2.1,2.2`).join("\n")}`;
  const files = {
    "par-yield-curve-rates-2026": nominal([["12/31/2026", "4.92"], ["12/30/2026", "4.90"]]), "par-real-yield-curve-rates-2026": real([["12/31/2026", "1.90"], ["12/30/2026", "1.88"]]),
    "par-yield-curve-rates-2025": nominal([["12/31/2025", "4.20"]]), "par-real-yield-curve-rates-2025": real([["12/31/2025", "1.70"]]),
  };
  const status = {}; let asked = [], clock = 0;
  globalThis.fetch = async (url) => {
    const f = /([^/]+)\.csv$/.exec(new URL(String(url?.url || url)).pathname)?.[1]; asked.push(f);
    const st = status[f] ?? (files[f] ? 200 : 404);
    return new Response(st === 200 ? files[f] : "<!doctype html>", { status: st, headers: { "content-type": st === 200 ? "text/csv" : "text/html" } });
  };
  const at = (iso) => { clock = Date.parse(iso); }, fresh = (iso) => { at(iso); _resetTreasuryYieldCacheForTest(); M._resetUsMacroForTest(); for (const k of Object.keys(status)) delete status[k]; asked = []; };
  const said = async (fn) => { try { return await fn(); } catch (e) { return { refused: e.statusCode, message: e.message }; } };
  const series = (seriesId, o = {}) => said(() => runAsRouteCall(() => M.usMacroSeries({ seriesId, limit: 1000, ...o })));
  const last = (r) => r.observations?.at(-1) ?? r;
  Date.now = () => clock; const RealDate = Date;
  globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [clock])); } static now() { return clock; } };
  try {
    fresh("2027-01-01T02:00:00Z");
    const curve = await said(() => h("treasury-yield-curve")({})), hist = await said(() => h("treasury-yield-history")({ days: 2 })), spread = await said(() => h("yield-curve-spread")({}));
    ok(curve.recordDate === "2026-12-31" && curve.yr10 === 4.92 && !curve.stale, `new year, no file yet: the curve is last year's last day under its own date (${JSON.stringify(curve).slice(0, 120)})`);
    ok(hist.count === 2 && hist.history.map((r) => r.recordDate).join() === "2026-12-30,2026-12-31" && spread.recordDate === "2026-12-31" && spread.spread2s10sBps === 12, `so are the history and the spread (${JSON.stringify(spread).slice(0, 120)})`);
    const [n, r, b, t] = [last(await series("DGS10")), last(await series("DFII10")), last(await series("T10YIE")), last(await series("T10Y2Y"))];
    ok([n, r, b, t].every((x) => x.date === "2026-12-31") && n.value === 4.92 && r.value === 1.9 && b.value === 3.02 && t.value === 0.12, `us-macro-series: nominal, real, breakeven and spread series too (${JSON.stringify([n, r, b, t])})`);
    const own = await series("DGS10", { startDate: "2027-01-01" });
    ok(own.count === 0 && !own.refused, `a window of the new year alone is an empty window, not an outage (${JSON.stringify(own).slice(0, 100)})`);
    // The refresh: the missing file is asked again at every pass, and last year's with it, until the first row is up.
    asked = []; at("2027-01-01T02:31:00Z"); await refreshTreasuryYields(clock);
    ok(asked.sort().join() === "par-yield-curve-rates-2026,par-yield-curve-rates-2027", `each refresh asks for the new file, and last year's for a late last day (${asked.join()})`);
    files["par-yield-curve-rates-2027"] = nominal([["01/04/2027", "4.95"]]); files["par-real-yield-curve-rates-2027"] = real([["01/04/2027", "1.95"]]);
    at("2027-01-04T22:00:00Z"); await refreshTreasuryYields(clock);
    const first = await said(() => h("treasury-yield-curve")({}));
    ok(first.recordDate === "2027-01-04" && first.yr10 === 4.95 && !first.stale && last(await series("DFII10")).date === "2027-01-04" && last(await series("T10YIE")).date === "2027-01-04", `the first day of the new file is served at the next refresh (${first.recordDate})`);
    // Once read, a 404 is a failure: the held rows, marked stale.
    status["par-yield-curve-rates-2027"] = 404; at("2027-01-04T22:31:00Z"); const pass = await refreshTreasuryYields(clock); const after = await said(() => h("treasury-yield-curve")({}));
    ok(pass.failed === 1 && after.recordDate === "2027-01-04" && after.stale === true, `a 404 after the file was read is a failed read (${JSON.stringify(after).slice(0, 90)})`);
    delete files["par-yield-curve-rates-2027"]; delete files["par-real-yield-curve-rates-2027"];
    // The window: through January 10 UTC, the current year, a 404 alone.
    for (const [iso, want] of [["2027-01-10T23:59:00Z", "2026-12-31"], ["2027-01-11T00:01:00Z", 503], ["2027-02-01T12:00:00Z", 503]]) {
      fresh(iso); const c = await said(() => h("treasury-yield-curve")({})), m = last(await series("DGS10")), d = last(await series("DFII10"));
      ok([c.recordDate ?? c.refused, m.date ?? m.refused, d.date ?? d.refused].every((x) => x === want), `${iso}: ${want === 503 ? "a missing file is a failure" : "still an empty year"} (${[c.recordDate ?? c.refused, m.date ?? m.refused, d.date ?? d.refused].join()})`);
    }
    fresh("2027-01-10T23:40:00Z"); await said(() => h("treasury-yield-curve")({})); at("2027-01-11T00:10:00Z");
    ok((await said(() => h("treasury-yield-curve")({}))).refused === 503, "a year held as not up yet is not held past the window");
    for (const st of [500, 403, 429]) { fresh("2027-01-02T12:00:00Z"); status["par-yield-curve-rates-2027"] = st; status["par-real-yield-curve-rates-2027"] = st; const got = [(await said(() => h("treasury-yield-curve")({}))).refused, (await series("DGS10")).refused, (await series("DFII10")).refused]; ok(got.every((x) => x === 503), `a ${st} for the new file is a failure (${got.join()})`); }
    fresh("2027-01-02T12:00:00Z"); status["par-yield-curve-rates-2026"] = 404; status["par-real-yield-curve-rates-2026"] = 404;
    ok((await said(() => h("treasury-yield-curve")({}))).refused === 503 && (await series("DGS10")).refused === 503 && (await series("DFII10")).refused === 503, "a 404 for last year's file is a failure");
    // The refresh failing in the window: last year's rows, marked stale from the last good check.
    fresh("2027-01-02T12:00:00Z"); await h("treasury-yield-curve")({}); status["par-yield-curve-rates-2027"] = 500; at("2027-01-02T12:31:00Z"); await refreshTreasuryYields(clock);
    const held = await said(() => h("treasury-yield-curve")({}));
    ok(held.recordDate === "2026-12-31" && held.stale === true && held.staleAsOf === "2027-01-02T12:00:00.000Z", `a check that fails after that marks the answer stale, as of the last one that answered (${held.staleAsOf})`);
    // Last year's file read in these days is not kept a month: its last day may come late.
    files["par-yield-curve-rates-2026"] = nominal([["12/30/2026", "4.90"]]); fresh("2027-01-01T00:30:00Z");
    const before = last(await series("DGS10")).date; files["par-yield-curve-rates-2026"] = nominal([["12/31/2026", "4.92"], ["12/30/2026", "4.90"]]); at("2027-01-01T01:45:00Z");
    ok(before === "2026-12-30" && last(await series("DGS10")).date === "2026-12-31", "a last day added late to last year's file is served within the hour");
  } finally { globalThis.Date = RealDate; Date.now = realNow; globalThis.fetch = realFetch; undoDns(); _resetTreasuryYieldCacheForTest(); M._resetUsMacroForTest(); }
}

// --- the background refresh starts at import in production only (each case a
// process of its own: the switch is read once, at import). No read is made:
// the child exits before the first pass is due.
{
  const kit = fileURLToPath(new URL("../src/tools/macro-kit.js", import.meta.url));
  const probe = `const m = await import(${JSON.stringify(kit)}); process.stdout.write(String(m.treasuryYieldRefreshRunning())); m.stopTreasuryYieldRefresh();`;
  const runs = (env) => {
    const base = { ...process.env };
    for (const k of ["NODE_ENV", "RAILWAY_ENVIRONMENT_NAME", "FREE_MODE", "TREASURY_YIELD_REFRESH"]) delete base[k];
    try { return execFileSync(process.execPath, ["--input-type=module", "-e", probe], { env: { ...base, ...env }, encoding: "utf8", timeout: 60_000 }).trim(); }
    catch (e) { return `error: ${String(e?.stderr || e?.message || e).slice(0, 200)}`; }
  };
  const cases = [
    [{ NODE_ENV: "production" }, "true", "NODE_ENV=production starts it"],
    [{ RAILWAY_ENVIRONMENT_NAME: "production" }, "true", "a Railway environment starts it"],
    [{ NODE_ENV: "production", FREE_MODE: "true" }, "false", "a FREE_MODE production boot leaves it off"],
    [{ NODE_ENV: "production", TREASURY_YIELD_REFRESH: "off" }, "false", "TREASURY_YIELD_REFRESH=off disarms it in production"],
    [{}, "false", "a development boot or a test leaves it off"],
    [{ TREASURY_YIELD_REFRESH: "on" }, "true", "TREASURY_YIELD_REFRESH=on starts it anywhere"],
    [{ TREASURY_YIELD_REFRESH: "on", FREE_MODE: "true" }, "true", "TREASURY_YIELD_REFRESH=on starts it in FREE_MODE too"],
  ];
  for (const [env, want, label] of cases) { const got = runs(env); ok(got === want, `start at import: ${label} (${JSON.stringify(env)} -> ${got})`); }
}

// --- stale fallback (offline, deterministic) — locks the fix for the
// 2026-07-16 FRED /releases/dates outage: a transient upstream failure serves
// the last-good snapshot (marked stale), a deterministic 4xx never does, and
// snapshots expire. ---
{
  const boom = (sc) => async () => { throw Object.assign(new Error("boom"), { statusCode: sc }); };
  const m = new Map();
  let t = 1_000_000;
  const now = () => t;
  const fresh = await withStaleFallback(m, 14, async () => ({ days: 14, count: 2 }), { maxStaleMs: 1_000, now });
  ok(fresh.count === 2 && fresh.stale === undefined, "success path returns the fresh payload and caches it");
  const stale = await withStaleFallback(m, 14, boom(504), { maxStaleMs: 1_000, now });
  ok(stale.count === 2 && stale.stale === true && typeof stale.staleAsOf === "string", "504 within the window serves last-good marked stale");
  ok(m.get(14).payload.stale === undefined, "the stale flag never contaminates the cached copy");
  try { await withStaleFallback(m, 14, boom(400), { maxStaleMs: 1_000, now }); ok(false, "deterministic 400 must throw, never serve stale"); }
  catch (e) { ok(e.statusCode === 400, `deterministic 400 throws (got ${e.statusCode})`); }
  t += 2_000; // step past maxStaleMs
  try { await withStaleFallback(m, 14, boom(504), { maxStaleMs: 1_000, now }); ok(false, "an expired snapshot must not be served"); }
  catch (e) { ok(e.statusCode === 504, `504 past the stale window rethrows (got ${e.statusCode})`); }
  try { await withStaleFallback(m, 99, boom(504), { maxStaleMs: 1_000, now }); ok(false, "a key with no snapshot must throw"); }
  catch (e) { ok(e.statusCode === 504, `504 with no snapshot rethrows (got ${e.statusCode})`); }
}

// --- deterministic validation (no network) ---
for (const [slug, args, label] of [
  ["fx-historical", { from: "US", to: "EUR", date: "2024-01-02" }, "fx-historical rejects bad currency code"],
  ["fx-historical", { from: "USD", to: "EUR", date: "01/02/2024" }, "fx-historical rejects non-ISO date"],
  ["fx-timeseries", { from: "USD", to: "EUR", startDate: "2024-01-31", endDate: "2024-01-02" }, "fx-timeseries rejects inverted window"],
  ["world-bank-indicator", { country: "USA1", indicator: "NY.GDP.MKTP.CD" }, "world-bank-indicator rejects bad country code"],
  ["world-bank-indicator", { country: "US", indicator: "not an indicator" }, "world-bank-indicator rejects malformed indicator"],
  ["world-bank-search", { q: "" }, "world-bank-search rejects empty query"],
]) {
  try { await h(slug)(args); ok(false, label); }
  catch (e) { ok(e.statusCode === 400, label + ` (got ${e.statusCode})`); }
}

// --- live calls (tolerant of upstream flake) ---
async function live(slug, args, check, label) {
  try {
    const r = await h(slug)(args);
    if (check(r)) { liveOk++; console.log(`ok - ${label}: ${JSON.stringify(r).slice(0, 140)}`); }
    else { assertFail++; console.error(`ASSERT FAIL - ${label}: unexpected shape ${JSON.stringify(r).slice(0, 240)}`); }
  } catch (e) {
    liveErr++;
    console.warn(`warn - ${label}: upstream error (${e.statusCode || "?"}) ${e.message} — tolerated`);
  }
}

// Treasury Fiscal Data — three independent endpoints
await live("treasury-yield-curve", {}, (r) => r.recordDate && typeof r.yr10 === "number", "treasury-yield-curve");
await live("treasury-yield-history", { days: 5 }, (r) => Array.isArray(r.history) && r.history.length > 0, "treasury-yield-history N=5");
await live("yield-curve-spread", {}, (r) => typeof r.spread2s10sBps === "number" && typeof r.inverted2s10s === "boolean", "yield-curve-spread");
await live("treasury-debt", {}, (r) => r.recordDate && typeof r.totalPublicDebtOutstanding === "number" && r.totalPublicDebtOutstanding > 0, "treasury-debt");
await live("treasury-avg-rates", {}, (r) => r.recordDate && Array.isArray(r.rates) && r.rates.length > 0, "treasury-avg-rates");

// Frankfurter / ECB
await live("fx-historical", { from: "USD", to: "EUR", date: "2024-01-02" }, (r) => typeof r.rate === "number" && r.rate > 0, "fx-historical USD→EUR 2024-01-02");
await live("fx-timeseries", { from: "USD", to: "EUR", startDate: "2024-01-02", endDate: "2024-01-15" }, (r) => Array.isArray(r.series) && r.series.length >= 5, "fx-timeseries USD→EUR Jan 2024");
await live("fx-dashboard", {}, (r) => r.base === "USD" && typeof r.rates?.EUR === "number" && typeof r.usdStrengthIndex === "number", "fx-dashboard G10");

// World Bank — stable historical window
await live("world-bank-indicator", { country: "US", indicator: "NY.GDP.MKTP.CD", startYear: 2018, endYear: 2022 },
  (r) => Array.isArray(r.series) && r.series.length > 0 && typeof r.series[0].value === "number", "world-bank-indicator US GDP 2018-2022");
await live("world-bank-search", { q: "inflation", rows: 5 },
  (r) => Array.isArray(r.indicators) && r.indicators.length > 0 && /^[A-Z0-9.]+$/.test(r.indicators[0].code), "world-bank-search inflation");

console.log(`\nvalidation asserts failed: ${assertFail} | live ok: ${liveOk} | live upstream-errors (tolerated): ${liveErr}`);
if (assertFail > 0 || liveOk === 0) { console.error("macro-kit: FAILED"); process.exit(1); }
console.log("macro-kit: OK");

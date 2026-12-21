// The seller summaries (routableSellerSummaries, src/x402-index.js) are read
// in line by /api/route, /api/find, the chain pages' dispatch labels and the
// /__internal reads. After a crawl cycle replaced every row, a stale memo was
// rebuilt in the reader's own turn: 1.4 s on a 5,800-seller, 198k-tool cache
// (1.9 s cold), and production's stall culprits named those routes
// (2026-12-21). Now a stale read rebuilds in its own call only when few rows
// changed, else serves the last summaries while the build runs in slices.
//
// Pinned on the route-perf fixture (3,000 sellers, ~100k tools), offline:
//   1. the reader's turn after a full crawl cycle stays under READ_BOUND_MS,
//      and the background rebuild never holds the loop past GAP_BOUND_MS
//      (the collector's pauses subtracted), where the one-turn build of the
//      same rows runs several times that;
//   2. the rebuilt summaries equal a one-turn build of the same cache;
//   3. an origin deleted while a stale memo serves is left out at once;
//   4. a small change is still read in the same call;
//   5. sliced builds that keep failing are counted (the contained-turn word)
//      and, after the third, a stale read rebuilds in line so the throw
//      reaches the reader; so does one whose sliced rebuild has been pending
//      or failing for five minutes, while summaries merely old after a quiet
//      spell still rebuild in slices; and a sliced build that just landed is
//      not chained at once.
//
//   node scripts/test-routable-summaries-turns.js
process.env.X402_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "0";
process.env.ROUTABLE_SUMMARY_TTL_MS = "1";
delete process.env.STATE_DATABASE_URL;
delete process.env.REDIS_URL;
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { isDeepStrictEqual } from "node:util";
import { gapMeter, oursMs, OURS_READING, freshBound } from "./lib/ours-clock.js";
import { buildRoutePerfFixture } from "./lib/route-perf-fixture.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const x = await import("../src/x402-index.js");
x.loadRemovedOrigins?.();
const cache = x._cacheForTests();
buildRoutePerfFixture({ cache: { set: (o, e) => cache.set(o, { ...e, fetchedAt: 1, history: [1] }) } });
await x.warmRoutableSellerSummaries();
ok(x.routableSellerSummaries().length >= 3000, `the fixture's summaries are built (${x.routableSellerSummaries().length} sellers)`);

// A crawl cycle: every row replaced with one that differs (a new first price,
// and seller 1's payTo moved).
let cycle = 0;
function crawlCycle() {
  cycle++;
  for (const [o, v] of [...cache.entries()]) {
    const tools = v.tools.map((t, i) => (i === 0 ? { ...t, price: Math.round((t.price + 0.001 * cycle) * 1e6) / 1e6, ...(o === "https://seller1.example" ? { payToByNetwork: { "eip155:8453": "0x" + String(cycle).padStart(40, "a") } } : {}) } : t));
    cache.set(o, { ...v, tools });
  }
}

// The one-turn build of the same rows, for scale: the first build of an
// empty memo is still taken in line (the boot warms it in slices).
crawlCycle();
x.__resetRoutableSummaryMemoForTest();
const t0 = oursMs();
const whole = x.routableSellerSummaries();
const wholeMs = oursMs() - t0;

const READ_FLOOR_MS = Number(process.env.ROUTABLE_READ_BOUND_MS || 50);
// A slice of the background rebuild: well under the 1 s a stall is counted
// from, and a fraction of the one-turn build. (The alias walk's service keys
// still run ALIAS_YIELD_ENTRIES to a step: 100-130 ms after a whole cycle.)
const GAP_FLOOR_MS = Number(process.env.ROUTABLE_GAP_BOUND_MS || 250);

// 1. The read after the next cycle, and the loop while its rebuild runs.
crawlCycle();
await sleep(5);
const meter = gapMeter(2, { lessCollector: true });
await sleep(20);
const r0 = oursMs();
const served = x.routableSellerSummaries();
const readMs = oursMs() - r0;
const build = x._routableSummaryBuildForTest?.();
if (build) await build;
await sleep(20);
const gap = meter.stop();
const readBound = freshBound(READ_FLOOR_MS, 4).ms;
const gapBound = freshBound(GAP_FLOOR_MS, 6).ms;
ok(wholeMs > 3 * readBound, `the fixture is large enough to matter: the one-turn build ran ${wholeMs.toFixed(0)} ms (${OURS_READING})`);
ok(readMs < readBound, `the reader's turn after a full crawl cycle: ${readMs.toFixed(1)} ms, under ${readBound} ms (the one-turn build: ${wholeMs.toFixed(0)} ms)`);
ok(!!build, "the rebuild of a whole cycle runs in slices after the reader's turn");
ok(gap.worstLessCollector < gapBound, `...and never holds the loop past ${gapBound} ms (worst ${gap.worstLessCollector.toFixed(1)} ms less ${gap.collectorInWorst.toFixed(1)} ms of the collector; worst raw ${gap.worst.toFixed(1)} ms)`);
ok(served.length === whole.length && served.find((s) => s.origin === "https://seller1.example")?.payToByNetwork?.["eip155:8453"] === "0x" + String(1).padStart(40, "a"), "the stale read served the last summaries meanwhile");

// 2. What landed is the one-turn build of the cache as it stands.
const landed = x.routableSellerSummaries();
x.__resetRoutableSummaryMemoForTest();
const direct = x.routableSellerSummaries();
ok(landed.length === direct.length && isDeepStrictEqual([...landed], [...direct]), `the sliced rebuild equals a one-turn build (${landed.length} sellers)`);
ok(landed.find((s) => s.origin === "https://seller1.example")?.payToByNetwork?.["eip155:8453"] === "0x" + String(2).padStart(40, "a"), "...and carries the cycle's change");

// 3. A deletion while a stale memo serves is read at once.
crawlCycle();
await sleep(5);
cache.delete("https://seller2.example");
const afterDelete = x.routableSellerSummaries();
ok(!afterDelete.some((s) => s.origin === "https://seller2.example") && afterDelete.length === direct.length - 1, "an origin deleted from the cache is left out of the summaries served while they rebuild");
const pending = x._routableSummaryBuildForTest?.();
if (pending) await pending;
await sleep(5);
ok(!x.routableSellerSummaries().some((s) => s.origin === "https://seller2.example"), "...and out of the rebuilt ones");

// 4. A small change is read in the same call, as before.
await sleep(5);
const [o3, v3] = [...cache.entries()].find(([o]) => o === "https://seller3.example");
cache.set(o3, { ...v3, tools: v3.tools.map((t, i) => (i === 0 ? { ...t, payToByNetwork: { "eip155:8453": "0x" + "b".repeat(40) } } : t)) });
await sleep(5);
const small = x.routableSellerSummaries();
ok(small.find((s) => s.origin === o3)?.payToByNetwork?.["eip155:8453"] === "0x" + "b".repeat(40) && !x._routableSummaryBuildForTest?.(), "a one-row change is rebuilt in the reader's call, as before");

// 5. Failures: counted, bounded, then surfaced.
const ct = await import("../src/contained-turn.js");
ct._resetContainedTurnsForTest({ log: () => {} });
const boom = new Error("summaries fault");
const settle = async () => { const b = x._routableSummaryBuildForTest?.(); if (b) await b.catch(() => {}); await sleep(5); };
x.__setRoutableSummaryFaultForTest(() => { throw boom; });
let servedDuringFaults = 0;
for (let i = 0; i < 3; i++) {
  crawlCycle();
  await sleep(5);
  const got = x.routableSellerSummaries(); // stale summaries, a failing build started
  if (got.length > 0) servedDuringFaults++;
  await settle();
}
ok(x._routableSummaryFailuresForTest() === 3 && servedDuringFaults === 3, `three failing sliced builds are counted while the last summaries serve (${x._routableSummaryFailuresForTest()} failures)`);
{ const row = ct.containedTurnsSummary().byName["routable-summaries"]; ok(row?.count === 3 && row.throwingRuns === 3 && row.lastMessage === "summaries fault", `...each counted under routable-summaries by the contained-turn counter (${JSON.stringify(row)})`); }
crawlCycle();
await sleep(5);
let threw = null;
try { x.routableSellerSummaries(); } catch (e) { threw = e; }
ok(threw === boom && !x._routableSummaryBuildForTest?.(), "after the third failure a stale read rebuilds in line, and the build's throw reaches the reader");
x.__setRoutableSummaryFaultForTest(null);
const healed = x.routableSellerSummaries();
ok(healed.length === direct.length - 1 && x._routableSummaryFailuresForTest() === 0, "once the build works again the reader gets fresh summaries and the count clears");

// Age: summaries merely old (no rebuild pending) after a quiet spell still
// rebuild in slices on a big change: the first read is never the 1.4 s turn.
crawlCycle();
await sleep(5);
x.__ageRoutableSummaryMemoForTest(5 * 60_000 + 1000);
const quiet0 = oursMs();
const quietServed = x.routableSellerSummaries();
const quietMs = oursMs() - quiet0;
ok(!!x._routableSummaryBuildForTest?.() && quietServed.length > 0 && quietMs < readBound, `summaries over five minutes old, then a whole crawl cycle: the first read is served while the rebuild runs in slices (${quietMs.toFixed(1)} ms in the reader's call)`);
await settle();

// A sliced rebuild pending (here: failing) for five minutes is rebuilt in line.
x.__setRoutableSummaryFaultForTest(() => { throw boom; });
crawlCycle();
await sleep(5);
x.__ageRoutableSummaryMemoForTest(6000); // past the five seconds a landed build holds off the next
x.routableSellerSummaries();
await settle();
ok(x._routableSummaryFailuresForTest() === 1, "one sliced rebuild failed; the summaries serve on");
x.__setRoutableSummaryFaultForTest(null);
x.__ageRoutableStaleSinceForTest(5 * 60_000 + 1000);
const cycleNow = cycle;
const aged = x.routableSellerSummaries();
ok(!x._routableSummaryBuildForTest?.() && x._routableSummaryFailuresForTest() === 0 && aged.find((s) => s.origin === "https://seller1.example")?.payToByNetwork?.["eip155:8453"] === "0x" + String(cycleNow).padStart(40, "a"), "a sliced rebuild pending or failing for five minutes is followed by one in the reader's call");

// A sliced build still in flight five minutes after it started (one that
// never finishes) is not waited on: the next read rebuilds in line.
crawlCycle();
await sleep(5);
x.__ageRoutableSummaryMemoForTest(6000);
x.routableSellerSummaries();
const hung = x._routableSummaryBuildForTest?.();
x.__ageRoutableStaleSinceForTest(5 * 60_000 + 1000);
const cycleHung = cycle;
const overdue = x.routableSellerSummaries();
ok(!!hung && !x._routableSummaryBuildForTest?.() && overdue.find((s) => s.origin === "https://seller1.example")?.payToByNetwork?.["eip155:8453"] === "0x" + String(cycleHung).padStart(40, "a"), "a sliced build in flight for five minutes is not waited on: the next read rebuilds in its own call");
if (hung) await hung.catch(() => {});
await sleep(5);
const afterHung = x.routableSellerSummaries();
ok(afterHung.find((s) => s.origin === "https://seller1.example")?.payToByNetwork?.["eip155:8453"] === "0x" + String(cycleHung).padStart(40, "a"), "...and the abandoned build, when it lands, does not replace the in-line one");

// Chaining: a sliced build that just landed is not followed at once.
crawlCycle();
await sleep(5);
x.routableSellerSummaries();
await settle();
crawlCycle();
await sleep(5);
const held = x.routableSellerSummaries();
ok(!x._routableSummaryBuildForTest?.() && held.length > 0, "a sliced build that landed under five seconds ago is not chained by the next stale read");

console.log(`\ntest-routable-summaries-turns: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

#!/usr/bin/env node
// The seller index's retained heap stays flat across repeated crawl cycles
// once its bounded stores are full: what grows in a long-running process and
// not in a fresh warm start is only what a store keeps up to its bound.
//
// Each cycle stores every seller again with new row objects (as a crawl
// does), a tenth of them with changed text, lets the background passes settle
// (row text sharing, serve prewarm, route index drain and compaction), then
// reads the router, the directory and a seller detail. The heap is read after
// a full collection at the cycles where the route index has just compacted
// (every third cycle at this change rate), so the stale rows a compaction
// removes are not counted. Measured 2026-12-12 on the production-sized
// fixture over 24 cycles: with the kept-answer stores at their production
// bound the heap rose about 3 MB a cycle (the stores filling with the changed
// texts' verdicts, each bounded at LISTING_VERDICTS_MAX); with the stores held
// small, flat within 5 MB over 15 cycles. So this suite holds the stores to a
// small bound (they fill in the first cycle) and requires the compaction-point
// heaps to stay within GROWTH_MB of each other, and a control with the stores
// unbounded for the run shows the reading sees retained growth.
// Offline.
import "./lib/offline-stores.js";
import { maxOf } from "./lib/spread-safe.js";
import v8 from "node:v8";
import vm from "node:vm";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
v8.setFlagsFromString("--expose-gc");
const gc = globalThis.gc || vm.runInNewContext("gc");
process.env.X402_INDEX_CRAWL = "off";
const x = await import("../src/x402-index.js");
const { buildRoutePerfFixture } = await import("./lib/route-perf-fixture.js");
const cache = x._cacheForTests();

const heapMb = () => { gc(); gc(); return process.memoryUsage().heapUsed / 1048576; };
async function settle() {
  await x._internSettledForTests(); await x.servePrewarmIdle();
  for (let i = 0; i < 4000; i++) {
    const s = x._routeIndexStatsForTest();
    if (!s.pending && !s.partial && !s.rebuilding) return;
    await new Promise((r) => setTimeout(r, 5));
  }
}
const SHARE = 1; // every seller changes its text each cycle
async function cycles(n) {
  const at = [];
  for (let c = 1; c <= n; c++) {
    let i = 0;
    // Each cycle's text is the seller's first text plus that cycle's mark, so
    // the index holds the same amount of text every cycle (a mark added onto
    // the last cycle's text would grow every row, and its postings, on purpose).
    for (const [o, v] of [...cache]) {
      const changed = SHARE === 1 || i++ % SHARE === c % SHARE;
      const first = base.get(o) || v.tools;
      cache.set(o, { ...v, fetchedAt: Date.now(), tools: first.map((t) => (changed ? { ...t, description: `${t.description} cycle ${c}` } : { ...t })) });
    }
    await settle();
    x.warmRouteIndex();
    x.allIndexedTools({ limit: 50, offset: 100 }); x.allIndexedTools({ q: "weather", limit: 20 });
    x.sellerDetail("seller0.example");
    await settle();
    const f = x.indexMemoryFigures({ sampleBytes: true });
    at.push({ cycle: c, mb: heapMb(), stale: x._routeIndexStatsForTest().staleTools, postings: f.routeIndex?.postingRefs, tokens: f.routeIndex?.tokens });
  }
  return at;
}

buildRoutePerfFixture({ cache: { set: (o, e) => cache.set(o, { ...e, fetchedAt: 1, history: [1] }) }, sellers: 600, toolsTarget: 20000 });
const base = new Map([...cache].map(([o, v]) => [o, v.tools]));
x.warmRouteIndex(); x.allIndexedTools({ limit: 50, offset: 0 });
await settle();

// Control first: the stores unbounded for the run, so every changed text's
// verdicts are kept. The reading must see that retained growth.
const wasKept = x.__setKeptAnswersMaxForTest(10_000_000);
const wasListing = x.__setListingVerdictsMaxForTest(10_000_000);
const grow = await cycles(9);
const grew = grow.length >= 2 ? grow[grow.length - 1].mb - grow[0].mb : 0;
ok(grow.length >= 2 && grew > 0.8, `control: with the stores unbounded the compaction-point heap grows across cycles (${grow.map((g) => `${g.cycle}:${g.mb.toFixed(1)}`).join(" ")} MB; +${grew.toFixed(1)} MB)`);

// The stores held to a small bound: they are full after the first cycle, and
// nothing else may grow.
x.__setKeptAnswersMaxForTest(2_000);
x.__setListingVerdictsMaxForTest(2_000);
await cycles(3);
const all = await cycles(Number(process.env.CYCLE_GROWTH_CYCLES || 24));
const flat = all.filter((f) => f.stale === 0);
const half = Math.floor(flat.length / 2);
const early = maxOf(flat.slice(0, half).map((f) => f.mb)), late = maxOf(flat.slice(half).map((f) => f.mb));
const GROWTH_MB = 2;
ok(flat.length >= 6 && late - early < GROWTH_MB, `with the bounded stores full, the heap after each compaction stays flat across ${all.length} cycles: the later half's highest is within ${GROWTH_MB} MB of the earlier half's (${early.toFixed(1)} then ${late.toFixed(1)} MB; ${flat.map((f) => `${f.cycle}:${f.mb.toFixed(1)}`).join(" ")})`);
// The index's own counts, read the same way: the posting count and the
// vocabulary after each compaction are the same in the later half as in the
// earlier (a row's postings are dropped with the row; a cycle's mark word
// leaves the vocabulary when no row carries it).
{
  const lows = all.filter((f) => f.stale === 0 && Number.isFinite(f.postings));
  const h = Math.floor(lows.length / 2);
  const highest = (rows, k) => maxOf(rows.map((f) => f[k]));
  ok(lows.length >= 6 && highest(lows.slice(h), "postings") <= highest(lows.slice(0, h), "postings") && highest(lows.slice(h), "tokens") <= highest(lows.slice(0, h), "tokens") + 1, `the route index's postings and vocabulary do not grow across cycles (postings ${highest(lows.slice(0, h), "postings")} then ${highest(lows.slice(h), "postings")}; tokens ${highest(lows.slice(0, h), "tokens")} then ${highest(lows.slice(h), "tokens")})`);
}

x.__setKeptAnswersMaxForTest(wasKept);
x.__setListingVerdictsMaxForTest(wasListing);
console.log(`\ntest-index-cycle-growth: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

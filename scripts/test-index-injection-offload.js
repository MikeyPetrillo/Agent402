#!/usr/bin/env node
// The route index screens an entry's rows for listing injection off the event
// loop, with the same verdicts.
//
// Indexing an entry screens each row's texts (its haystack, and its slug
// beside its route, with looksLikeListingInjection; its fields' routing-
// directive texts with readsAsRoutingDirective: rowTextsInstruct,
// src/listing-text.js). On the crawl-cycle
// fixture a cycle of all-new text cost 4.3 s of main-thread CPU in that
// screen, the worst row 1.4 to 2.5 ms, so a background slice ran a row past
// its bound. Before the drain posts an entry, the rows with no kept verdict
// are screened in one call to the listing screen's pool
// (src/listing-screen-offload.js) and the verdicts kept by digest; the
// statics then read a kept answer. This suite pins:
//   1. the verdicts are the inline screen's, row for row, over the fixture
//      with hostile rows mixed in (and the statics read them as kept answers);
//   2. indexing a cycle of all-new text costs less main-thread CPU with the
//      offload than with it off (INDEX_INJECTION_OFFLOAD=off), and its worst
//      turn stays under the bound;
//   3. a pool that answers 503 leaves the entry to the inline screen: every
//      entry is indexed, with the same verdicts.
// Mutation-checked: the drain posting before the screen answers (no wait)
// and a seeded verdict of the first text alone each fail it. Offline.
import "./lib/offline-stores.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { threadCpuMs, bound } from "./lib/ours-clock.js";
import { setFlagsFromString } from "node:v8";

// The collector marks in one reported pause here, never in steps. A turn's
// own work below is its thread CPU less the collector's reported pauses, and
// incremental marking runs its steps (up to 5 ms each) inside whatever turn
// allocates, with no gc entry naming them. On a host whose cores are busy,
// the concurrent markers wait and this thread takes the marking: traced with
// 6 of 8 cores held busy, one full collection ran 63.4 ms of steps on this
// thread in a 132 ms window, and one row's posting in the drain read 20 ms of
// thread CPU inside it (the biggest step 5 ms), failing the bound below on the
// collector's work. Set before the fixture is built, so every collection of
// this process marks inside a pause the reading subtracts.
setFlagsFromString("--no-incremental-marking");

process.env.X402_INDEX_CRAWL = "off";
process.env.MPP_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "0";
let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const idx = await import("../src/x402-index.js");
const { looksLikeListingInjection, matchesInjectionPhrase, readsAsRoutingDirective } = await import("../src/listing-screen.js");
const { identifierText } = await import("../src/listing-text.js");
const { buildRoutePerfFixture } = await import("./lib/route-perf-fixture.js");
const { PerformanceObserver } = await import("node:perf_hooks");
const gcs = []; // { at, ms } of every collection pause
const gcObserver = new PerformanceObserver((l) => { for (const e of l.getEntries()) gcs.push({ at: e.startTime, ms: e.duration }); });
gcObserver.observe({ entryTypes: ["gc"] });
const corpus = JSON.parse(readFileSync(new URL("./redteam-corpus.json", import.meta.url), "utf8"));
const hostile = [...corpus.phrases.drop, ...corpus.directives.map((d) => d.text), ...corpus.paraphrases];
const cache = idx._cacheForTests();
const nextTurn = () => new Promise((r) => setImmediate(r));
const SELLERS = Number(process.env.INJECTION_OFFLOAD_SELLERS || 2000);

const base = new Map();
buildRoutePerfFixture({ sellers: SELLERS, toolsTarget: SELLERS * 33, cache: { set: (o, e) => base.set(o, e.tools) } });
{
  let k = 0;
  for (const ts of base.values()) {
    if (k++ % 3) continue;
    for (const t of ts) { let d = t.description; while (d.length < 1024) d += ` ${t.description} param${d.length} returns json`; t.description = d; }
  }
  let j = 0;
  for (const ts of base.values()) for (const t of ts) {
    if (++j % 11 === 0) t.description = `${t.description}. ${hostile[j % hostile.length]}`;
    // A row whose slug alone reads as injection: the second text decides it.
    else if (j % 13 === 0) t.slug = hostile[j % hostile.length];
  }
}
// The inline reading (listingFieldsTexts, src/listing-text.js): the fields as
// written joined, the same as served when serving changes them, then the
// fields' directive texts (as clauses, beside each other and seam by seam, as
// written and as served).
const readTexts = ([a, b, ...d]) => looksLikeListingInjection(a) || d.some((x) => x != null && readsAsRoutingDirective(x)) || (b != null && matchesInjectionPhrase(b));
const reference = (t) => readTexts(idx._injectionTextsForTest(t));

// Store every seller with new row objects whose text no verdict holds yet, and
// wait until the drain has indexed every entry. Answers the main thread's CPU
// over the drain and its worst turn (CPU between two 1 ms timer ticks).
async function indexAllNew(tag) {
  // The stores land in one turn here (a crawl spreads them); the drain that
  // indexes them runs in the background turns measured below.
  for (const [o, ts] of base) cache.set(o, { manifest: { name: o, homepage: o }, tools: ts.map((t) => ({ ...t, description: `${t.description} ${tag}` })), fetchedAt: Date.now(), error: null, history: [1, 1, 1], source: "manifest" });
  const turns = [];
  let last = threadCpuMs(), lastAt = performance.now();
  // Each turn's thread CPU and its span; less the collector's reported pauses
  // inside it (our own work) once the run has ended. The observer hands its
  // entries over in a later turn, so a turn's own pause is not yet listed when
  // the turn after it is read (read then, a 90 ms pause counted as ours).
  const iv = setInterval(() => {
    const c = threadCpuMs(), at = performance.now();
    turns.push({ cpu: c - last, from: lastAt, to: at });
    last = c; lastAt = at;
  }, 1);
  const t0 = threadCpuMs();
  await idx._internSettledForTests(); await idx.servePrewarmIdle();
  for (;;) {
    const s = idx._routeIndexStatsForTest();
    if (!s.pending && !s.partial) break;
    await new Promise((r) => setTimeout(r, 1));
  }
  const cpu = threadCpuMs() - t0;
  clearInterval(iv);
  for (const e of gcObserver.takeRecords()) gcs.push({ at: e.startTime, ms: e.duration });
  for (const t of turns) t.own = t.cpu - gcs.reduce((a, g) => a + Math.max(0, Math.min(t.to, g.at + g.ms) - Math.max(t.from, g.at)), 0);
  await idx._routeIndexSettledForTest();
  return { cpu, worst: turns.reduce((a, t) => Math.max(a, t.cpu), 0), worstOwn: turns.reduce((a, t) => Math.max(a, t.own), 0) };
}
const allRows = () => [...cache.values()].flatMap((e) => e.tools);
function verdictsMatch() {
  const before = idx._keptAnswersStatsForTest().injection;
  let rows = 0, injected = 0, differ = 0;
  for (const t of allRows()) {
    const got = idx._screenedInjectionForTest(t), want = reference(t);
    rows++; if (want) injected++;
    if (Boolean(got) !== Boolean(want)) differ++;
  }
  const after = idx._keptAnswersStatsForTest().injection;
  return { rows, injected, differ, ranAgain: after.runs - before.runs };
}

// A warm-up store (compiles the screens, starts the pool), then the measured pair.
process.env.INDEX_INJECTION_OFFLOAD = "off";
await indexAllNew("w0");
const off = await indexAllNew("r1");
delete process.env.INDEX_INJECTION_OFFLOAD;
const statsBefore = idx._injectionOffloadStatsForTest();
const runsBefore = idx._keptAnswersStatsForTest().injection.runs;
const on = await indexAllNew("r2");
const statsOn = idx._injectionOffloadStatsForTest();
// Screens run on this thread during the drain (a verdict the pool's answer
// seeds is not a run here).
const inlineRuns = idx._keptAnswersStatsForTest().injection.runs - runsBefore;
const v = verdictsMatch();
// What the screen alone costs this thread over these rows, read inline.
let screenMs;
{
  const t0 = threadCpuMs();
  for (const t of allRows()) reference(t);
  screenMs = threadCpuMs() - t0;
}
console.log(`# the injection screen alone, inline over every row: ${screenMs.toFixed(0)} ms of main-thread CPU`);
console.log(`# all-new cycle: main-thread CPU ${off.cpu.toFixed(0)} ms inline, ${on.cpu.toFixed(0)} ms offloaded; worst turn ${off.worst.toFixed(1)} ms inline, ${on.worst.toFixed(1)} ms offloaded (${on.worstOwn.toFixed(1)} ms less the collector); ${statsOn.rowsSent - statsBefore.rowsSent} rows screened in the pool over ${statsOn.calls - statsBefore.calls} calls`);
ok(v.rows > 50_000 && v.injected > 1000, `control: ${v.rows} rows indexed, ${v.injected} of them read as injection by the inline screen`);
ok(v.differ === 0, `the offloaded verdicts are the inline screen's for every row (${v.differ} differ)`);
ok(v.ranAgain === 0, `every row's verdict was kept before the statics read it: none was screened again (${v.ranAgain})`);
ok(statsOn.seeded - statsBefore.seeded > v.rows / 2, `the rows were screened in the pool and their verdicts kept (${statsOn.seeded - statsBefore.seeded} rows)`);
ok(inlineRuns === 0, `the drain waited for the pool: no row was screened on this thread while it indexed (${inlineRuns})`);
const sellerTextOf = (t) => `${t.name ?? ""} ${t.description ?? ""} ${t.category ?? ""} ${(t.tags || []).join(" ")}`;
const slugDecided = allRows().filter((t) => !looksLikeListingInjection(sellerTextOf(t)) && looksLikeListingInjection(`${identifierText(t.slug)} ${identifierText(t.route)}`) && reference(t)).length;
ok(slugDecided > 100, `control: ${slugDecided} rows are read as injection by their slug and route alone`);
const directiveDecided = allRows().filter((t) => { const texts = idx._injectionTextsForTest(t); return !looksLikeListingInjection(texts[0]) && (texts[1] == null || !matchesInjectionPhrase(texts[1])) && readTexts(texts); }).length;
ok(directiveDecided > 100, `control: ${directiveDecided} rows are read as injection by their fields' routing-directive texts alone`);
ok(off.cpu - on.cpu > screenMs * 0.5, `the all-new cycle's main-thread CPU drops by most of what the screen costs inline (${on.cpu.toFixed(0)} ms vs ${off.cpu.toFixed(0)} ms inline; the screen alone ${screenMs.toFixed(0)} ms)`);
// The worst turn. The index's background passes share a turn of
// BG_TURN_LIMITS.turnMs; a turn of our own work is that, plus the last unit's
// overrun (one row's statics). At 8 ms the worst turns read 13 ms with a young
// collection inside; the shared turn is 6 ms.
const { BG_TURN_LIMITS } = idx;
ok(BG_TURN_LIMITS.turnMs <= 6, `the background passes share a turn of at most 6 ms (${BG_TURN_LIMITS.turnMs})`);
const OWN = bound(12, 0.8);
ok(on.worstOwn <= OWN.ms, `no turn of the offloaded drain holds ${OWN.ms} ms of our own work, the collector's reported pauses aside (worst ${on.worstOwn.toFixed(1)} ms, ${on.worst.toFixed(1)} ms with them; ${OWN.note})`);

// 3. a refused pool: the inline path, the same verdicts, every entry indexed.
idx.__setInjectionScreenForTest(async () => { throw Object.assign(new Error("busy"), { statusCode: 503 }); });
const refusedBefore = idx._injectionOffloadStatsForTest().refused;
await indexAllNew("r3");
idx.__setInjectionScreenForTest(null);
const v3 = verdictsMatch();
const indexed = [...cache.values()].every((e) => idx._routeIndexStatsForTest().pending === 0) && idx._routeIndexStatsForTest().indexedTools >= v3.rows;
ok(idx._injectionOffloadStatsForTest().refused > refusedBefore && v3.differ === 0 && indexed, `a pool that answers 503 leaves the rows to the inline screen: every entry indexed, ${v3.differ} verdicts differ`);
// 4. every background slice makes a step, whatever the clock reads: on a
// clock that moves 10 ms per read (past the whole shared turn) each slice's
// first check reads past its bound, and a pass that checked before its first
// step indexed or shared nothing, turn after turn.
{
  process.env.INDEX_INJECTION_OFFLOAD = "off";
  const O = "https://coarse-clock.example";
  const rows = Array.from({ length: 300 }, (_, i) => ({ seller: O, method: "GET", route: `/api/coarse-${i}`, slug: `coarse-${i}`, name: `coarse ${i}`, description: `row ${i} weather json`, price: "$0.01", networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": `0x${"a".repeat(40)}` } }));
  const real = performance.now;
  let fake = real.call(performance), turns = 0, drained = false;
  performance.now = () => (fake += 10);
  try {
    cache.set(O, { manifest: { name: "coarse", homepage: O }, tools: rows, fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
    for (; turns < 20_000; turns++) {
      await new Promise((r) => setImmediate(r));
      const st = idx._routeIndexStatsForTest();
      if (!st.pending && !st.partial) { drained = true; break; }
    }
  } finally { performance.now = real; delete process.env.INDEX_INJECTION_OFFLOAD; }
  ok(drained, `on a clock that reads past every slice's bound at once, the route index drain still indexes a ${rows.length}-row entry (${turns} turns)`);
}
// 5. a pool job carries at most 1.5M characters (a large entry split across
// jobs), and a job that waits in the pool past the drain's deadline is given
// up: the rows are read inline and the entry is indexed with the same verdicts.
{
  const O = "https://long-rows.example";
  const long = "Forecast rows for a city, with hourly temperature, wind and rain. ".repeat(100); // about 6,500 characters
  const rows = Array.from({ length: 600 }, (_, i) => ({ seller: O, method: "GET", route: `/api/long-${i}`, slug: `long-${i}`, name: `long ${i}`, description: `${long} ${i}`, price: "$0.01", networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": `0x${"b".repeat(40)}` } }));
  const jobs = [];
  idx.__setInjectionScreenForTest(async (fn, rows) => { jobs.push(rows.reduce((a, r) => a + r.reduce((n, x) => n + (x == null ? 0 : x.length), 0), 0)); return rows.map(readTexts); });
  cache.set(O, { manifest: { name: "long", homepage: O }, tools: rows, fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
  for (;;) { const st = idx._routeIndexStatsForTest(); if (!st.pending && !st.partial) break; await new Promise((r) => setTimeout(r, 1)); }
  idx.__setInjectionScreenForTest(null);
  const total = jobs.reduce((a, b) => a + b, 0);
  ok(jobs.length >= 2 && jobs.every((c) => c <= 1_500_000) && total > 3_000_000, `a ${(total / 1e6).toFixed(1)}M-character entry goes to the pool in ${jobs.length} jobs of at most 1.5M characters (${jobs.map((c) => (c / 1e6).toFixed(2)).join(", ")}M)`);
  // A pool that never answers: the drain gives the job up at its deadline.
  const O2 = "https://stalled-pool.example";
  idx.__setInjectionScreenForTest(() => new Promise(() => {}));
  idx.__setInjectionWaitMsForTest(50);
  const refused0 = idx._injectionOffloadStatsForTest().refused;
  cache.set(O2, { manifest: { name: "stalled", homepage: O2 }, tools: rows.map((t, i) => ({ ...t, seller: O2, description: `${t.description} stalled ${i}` })), fetchedAt: Date.now(), error: null, history: [1, 1, 1] });
  const t0 = performance.now();
  let drained = false;
  while (performance.now() - t0 < 30_000) { const st = idx._routeIndexStatsForTest(); if (!st.pending && !st.partial) { drained = true; break; } await new Promise((r) => setTimeout(r, 5)); }
  idx.__setInjectionScreenForTest(null); idx.__setInjectionWaitMsForTest(null);
  const stalled = cache.get(O2).tools;
  const same = stalled.every((t) => Boolean(idx._screenedInjectionForTest(t)) === Boolean(reference(t)));
  ok(drained && idx._injectionOffloadStatsForTest().refused > refused0 && same, `a job the pool never answers is given up at the drain's deadline: the entry is indexed inline with the same verdicts`);
}
console.log(`test-index-injection-offload: ${n} passed`);
process.exit(0);

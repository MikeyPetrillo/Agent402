#!/usr/bin/env node
// The route index screens an entry's rows for listing injection off the event
// loop, with the same verdicts.
//
// Indexing an entry screens each row's two texts (its haystack, and its slug
// beside its route) with looksLikeListingInjection. On the crawl-cycle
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

process.env.X402_INDEX_CRAWL = "off";
process.env.MPP_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "0";
let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const idx = await import("../src/x402-index.js");
const { looksLikeListingInjection } = await import("../src/listing-screen.js");
const { buildRoutePerfFixture } = await import("./lib/route-perf-fixture.js");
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
const reference = (t) => { const [a, b] = idx._injectionTextsForTest(t); return looksLikeListingInjection(a) || looksLikeListingInjection(b); };

// Store every seller with new row objects whose text no verdict holds yet, and
// wait until the drain has indexed every entry. Answers the main thread's CPU
// over the drain and its worst turn (CPU between two 1 ms timer ticks).
async function indexAllNew(tag) {
  // The stores land in one turn here (a crawl spreads them); the drain that
  // indexes them runs in the background turns measured below.
  for (const [o, ts] of base) cache.set(o, { manifest: { name: o, homepage: o }, tools: ts.map((t) => ({ ...t, description: `${t.description} ${tag}` })), fetchedAt: Date.now(), error: null, history: [1, 1, 1], source: "manifest" });
  const turns = [];
  let last = threadCpuMs();
  const iv = setInterval(() => { const c = threadCpuMs(); turns.push(c - last); last = c; }, 1);
  const t0 = threadCpuMs();
  await idx._internSettledForTests(); await idx.servePrewarmIdle();
  for (;;) {
    const s = idx._routeIndexStatsForTest();
    if (!s.pending && !s.partial) break;
    await new Promise((r) => setTimeout(r, 1));
  }
  const cpu = threadCpuMs() - t0;
  clearInterval(iv);
  await idx._routeIndexSettledForTest();
  return { cpu, worst: turns.reduce((a, b) => Math.max(a, b), 0) };
}
const allRows = () => [...cache.values()].flatMap((e) => e.tools);
function verdictsMatch() {
  const before = idx._keptAnswersStatsForTest().injection;
  let rows = 0, injected = 0, differ = 0;
  for (const t of allRows()) {
    const [a, b] = idx._injectionTextsForTest(t);
    const got = idx._screenedInjectionForTest(a, b), want = reference(t);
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
console.log(`# all-new cycle: main-thread CPU ${off.cpu.toFixed(0)} ms inline, ${on.cpu.toFixed(0)} ms offloaded; worst turn ${off.worst.toFixed(1)} ms inline, ${on.worst.toFixed(1)} ms offloaded; ${statsOn.rowsSent - statsBefore.rowsSent} rows screened in the pool over ${statsOn.calls - statsBefore.calls} calls`);
ok(v.rows > 50_000 && v.injected > 1000, `control: ${v.rows} rows indexed, ${v.injected} of them read as injection by the inline screen`);
ok(v.differ === 0, `the offloaded verdicts are the inline screen's for every row (${v.differ} differ)`);
ok(v.ranAgain === 0, `every row's verdict was kept before the statics read it: none was screened again (${v.ranAgain})`);
ok(statsOn.seeded - statsBefore.seeded > v.rows / 2, `the rows were screened in the pool and their verdicts kept (${statsOn.seeded - statsBefore.seeded} rows)`);
ok(inlineRuns === 0, `the drain waited for the pool: no row was screened on this thread while it indexed (${inlineRuns})`);
const slugDecided = allRows().filter((t) => { const [a, b] = idx._injectionTextsForTest(t); return !looksLikeListingInjection(a) && looksLikeListingInjection(b); }).length;
ok(slugDecided > 100, `control: ${slugDecided} rows are read as injection by their slug and route alone`);
ok(off.cpu - on.cpu > screenMs * 0.5, `the all-new cycle's main-thread CPU drops by most of what the screen costs inline (${on.cpu.toFixed(0)} ms vs ${off.cpu.toFixed(0)} ms inline; the screen alone ${screenMs.toFixed(0)} ms)`);
const LIMIT = bound(14, 6);
ok(on.worst <= LIMIT.ms, `no turn of the offloaded drain passes ${LIMIT.ms} ms of thread CPU (worst ${on.worst.toFixed(1)} ms; ${LIMIT.note})`);

// 3. a refused pool: the inline path, the same verdicts, every entry indexed.
idx.__setInjectionScreenForTest(async () => { throw Object.assign(new Error("busy"), { statusCode: 503 }); });
const refusedBefore = idx._injectionOffloadStatsForTest().refused;
await indexAllNew("r3");
idx.__setInjectionScreenForTest(null);
const v3 = verdictsMatch();
const indexed = [...cache.values()].every((e) => idx._routeIndexStatsForTest().pending === 0) && idx._routeIndexStatsForTest().indexedTools >= v3.rows;
ok(idx._injectionOffloadStatsForTest().refused > refusedBefore && v3.differ === 0 && indexed, `a pool that answers 503 leaves the rows to the inline screen: every entry indexed, ${v3.differ} verdicts differ`);
console.log(`test-index-injection-offload: ${n} passed`);
process.exit(0);

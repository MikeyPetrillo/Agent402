#!/usr/bin/env node
// The boot's warm start of the seller index from the state database, at
// production's size (about 10,000 sellers and 300,000 tools, a few of them
// stored in parts), never holds the event loop past the bound the offload
// stalls suite holds every sliced pass to (scripts/test-offload-stalls.js,
// GAP_MS). Production's log once read "longest turn 1082ms" for this warm
// start: that figure was the time from a page's first row to its last, and
// since the rows' hashes, contract screens and part reads yield across turns
// it was the page's wall time with other work's turns inside it, not a hold.
// The log line now names it the longest page and reports the longest loop
// hold a timer measured while the warm start ran; a control holds the loop
// inside one page read and both readers see it.
// A gap is read on the ours clock less the collector's share, sampled by a
// CPU profiler while the warm start runs (scripts/lib/ours-clock.js,
// collectorMeter): a full collection's marking steps run in whichever turn
// allocates and no gc entry reports them, so the reported pauses alone read
// them as ours, while a hold of our own samples as our code even inside a
// marking window (the control reads it so).
//   STATE_DATABASE_URL=postgres://... node scripts/test-index-warm-start-turns-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { collectorMeter, gapMeter, OURS_READING, worstLessSampled } from "./lib/ours-clock.js";

requireTestPg({ label: "test-index-warm-start-turns-pg" });
process.env.X402_INDEX_CRAWL = "off";
const DIR = mkdtempSync(join(tmpdir(), "index-warm-turns-pg-"));
process.env.INDEX_CACHE_FILE = join(DIR, "absent", "x402-index-cache.json");
process.env.REMOVED_ORIGINS_FILE = join(DIR, "removed-origins.json");
const GAP_MS = Number(process.env.OFFLOAD_GAP_MS || 120);
const sampler = collectorMeter({ intervalUs: 1000 }); // started for each warm start only
const SELLERS = 9881, TOOLS = 300_000, LARGE = 4;

const sdb = await import("../src/state-db.js");
const x = await import("../src/x402-index.js");
const { buildRoutePerfFixture } = await import("./lib/route-perf-fixture.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const guard = setTimeout(() => { console.error("FAIL - the suite did not finish in time"); process.exit(1); }, 600_000);

// Production's shape: the seller count, the tool count, and a few sellers at
// the per-seller cap whose rows are stored in parts, with richer tool rows.
const held = new Map();
buildRoutePerfFixture({ cache: { set: (o, e) => held.set(o, { ...e, fetchedAt: 1, history: [1] }) }, sellers: SELLERS, toolsTarget: TOOLS });
const all = [...held];
for (let b = 0; b < LARGE; b++) {
  const [o, v] = all[b * 997 + 13];
  held.set(o, { ...v, tools: Array.from({ length: 5000 }, (_, k) => ({
    ...v.tools[k % v.tools.length], route: `/api/large-${b}-${k}`, slug: `large-${b}-${k}`,
    description: `Returns item ${k} with pagination, filters, sorting and documented error codes for an agent. `.repeat(6),
    quality: { calls30d: k, payers30d: k % 7, measured: true },
    requestContract: { method: "POST", contentType: "application/json", fields: [{ name: "query", type: "string", required: true }, { name: `limit${k % 9}`, type: "number" }], body: { query: "x", limit: 3 } },
  })) });
}
const tools = [...held.values()].reduce((s, v) => s + v.tools.length, 0);

const logs = [];
const realLog = console.log;
async function warmStart(label) {
  logs.length = 0;
  console.log = (...a) => { const line = a.join(" "); if (line.startsWith("[x402-index]")) logs.push(line); else realLog(...a); };
  await sampler.start();
  const meter = gapMeter(2, { lessCollector: true });
  let n;
  try { n = await x.warmStartIndexFromStateDb(); } finally { console.log = realLog; }
  const gaps = meter.stop();
  await sampler.stop();
  const sampled = worstLessSampled(gaps.long, sampler);
  realLog(`# ${label}: ${logs.find((l) => l.includes("warm-started")) || "(no warm-start line)"}`);
  realLog(`# ${label}: longest gap less the sampled collector ${Math.round(sampled.worst.own)} ms (read ${Math.round(sampled.worst.reading)} ms, collector ${Math.round(sampled.worst.collector)} ms sampled of ${sampled.worst.samples} samples${sampled.worst.marking ? ", while marking" : ""}); ${sampled.windows.length} marking windows, ${sampled.inMarking.length} gaps of 5 ms or more inside one${sampled.inMarking.length ? ` (longest read ${Math.round(maxOf(sampled.inMarking.map((g) => g.reading)))} ms)` : ""}`);
  return { n, gaps, sampled, timing: x._warmStartTimingForTest(), line: logs.find((l) => l.includes("warm-started")) || "" };
}

try {
  ok(await x.__testPersistToStateDb(all.map(([o]) => [o, held.get(o)])) === true, `the store holds ${held.size} sellers and ${tools} tools (${LARGE} stored in parts)`);

  const run = await warmStart("production-sized warm start");
  ok(run.n === held.size, `every stored seller is warm-started (${run.n} of ${held.size})`);
  ok(/assembled from parts/.test(run.line) && !/0 assembled/.test(run.line), "the large sellers are assembled from their parts");
  ok(run.sampled.worst.own < GAP_MS, `no turn held the loop ${GAP_MS} ms or more (longest ${Math.round(run.sampled.worst.own)} ms ${OURS_READING} less the sampled collector; ${Math.round(run.sampled.worst.reading)} ms with it, ${Math.round(run.gaps.worstWall)} ms wall)`);
  ok(run.timing && run.timing.sellers === run.n && run.timing.pages > 30, `the warm start reports its own timing (${JSON.stringify(run.timing && { ...run.timing, longestPageMs: Math.round(run.timing.longestPageMs), longestHoldMs: Math.round(run.timing.longestHoldMs) })})`);
  ok(/longest page \d+ms across turns, longest loop hold while it ran \d+ms/.test(run.line) && !/longest turn/.test(run.line), "the log line names a page's wall time as a page, not a turn, and reports the loop hold beside it");

  // Control: a page read that holds the loop 250 ms in one turn is seen by
  // the suite's meter and by the warm start's own report.
  x._cacheForTests().clear();
  let pageReads = 0;
  x._setWarmListForTests(async (o, real) => {
    const page = await real(o);
    if (++pageReads === 3) { const end = performance.now() + 250; while (performance.now() < end) { /* a hold */ } }
    return page;
  });
  const held250 = await warmStart("control: one 250 ms hold");
  x._setWarmListForTests(null);
  ok(held250.n === held.size, "control: the warm start completes");
  ok(held250.gaps.worstWall >= 200, `control: the suite's meter sees the 250 ms hold (${Math.round(held250.gaps.worstWall)} ms wall)`);
  ok(held250.sampled.worst.own >= 200, `control: the hold reads as ours less the sampled collector (${Math.round(held250.sampled.worst.own)} ms, collector ${Math.round(held250.sampled.worst.collector)} ms sampled of ${held250.sampled.worst.samples} samples)`);
  ok(held250.timing.longestHoldMs >= 200, `control: the warm start's own report sees it (${Math.round(held250.timing.longestHoldMs)} ms)`);
} finally {
  await sampler.close();
  await sdb.stateQuery(`DROP SCHEMA ${process.env.STATE_DB_SCHEMA} CASCADE`).catch(() => {});
  clearTimeout(guard);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

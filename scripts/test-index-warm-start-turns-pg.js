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
// A gap inside a full collection's marking window is the collector's (its
// marking steps run on this thread and no gc entry reports them: CI once read
// 212 ms with 27 ms of reported pauses), so it is listed apart and the bound
// holds every other gap; the suite fails if the windows covered every reading
// (scripts/lib/ours-clock.js gapMeter, markingApart).
//   STATE_DATABASE_URL=postgres://... node scripts/test-index-warm-start-turns-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { gapMeter, OURS_READING } from "./lib/ours-clock.js";

requireTestPg({ label: "test-index-warm-start-turns-pg" });
process.env.X402_INDEX_CRAWL = "off";
const DIR = mkdtempSync(join(tmpdir(), "index-warm-turns-pg-"));
process.env.INDEX_CACHE_FILE = join(DIR, "absent", "x402-index-cache.json");
process.env.REMOVED_ORIGINS_FILE = join(DIR, "removed-origins.json");
const GAP_MS = Number(process.env.OFFLOAD_GAP_MS || 120);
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
  const meter = gapMeter(2, { lessCollector: true, markingApart: true });
  let n;
  try { n = await x.warmStartIndexFromStateDb(); } finally { console.log = realLog; }
  const gaps = meter.stop();
  realLog(`# ${label}: ${logs.find((l) => l.includes("warm-started")) || "(no warm-start line)"}`);
  return { n, gaps, timing: x._warmStartTimingForTest(), line: logs.find((l) => l.includes("warm-started")) || "" };
}

try {
  ok(await x.__testPersistToStateDb(all.map(([o]) => [o, held.get(o)])) === true, `the store holds ${held.size} sellers and ${tools} tools (${LARGE} stored in parts)`);

  const run = await warmStart("production-sized warm start");
  ok(run.n === held.size, `every stored seller is warm-started (${run.n} of ${held.size})`);
  ok(/assembled from parts/.test(run.line) && !/0 assembled/.test(run.line), "the large sellers are assembled from their parts");
  const mg = run.gaps.markingGaps;
  realLog(`# gaps inside a full collection's marking window (the collector's, listed apart): ${mg.length}${mg.length ? `, longest ${Math.round(mg[0].ms)} ms (${Math.round(mg[0].collector)} ms reported)` : ""}; ${run.gaps.readingsInMarking} of ${run.gaps.readings} readings in ${run.gaps.markingWindows} window(s)`);
  ok(run.gaps.readings > 0 && run.gaps.readingsInMarking < run.gaps.readings, `the bound read the loop outside the marking windows (${run.gaps.readings - run.gaps.readingsInMarking} of ${run.gaps.readings} readings)`);
  ok(run.gaps.worstOutsideMarking < GAP_MS, `no turn held the loop ${GAP_MS} ms or more outside a marking collection (longest ${Math.round(run.gaps.worstOutsideMarking)} ms ${OURS_READING} less the collector; ${Math.round(run.gaps.worst)} ms with it, ${Math.round(run.gaps.worstWall)} ms wall)`);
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
  ok(held250.timing.longestHoldMs >= 200, `control: the warm start's own report sees it (${Math.round(held250.timing.longestHoldMs)} ms)`);
} finally {
  await sdb.stateQuery(`DROP SCHEMA ${process.env.STATE_DB_SCHEMA} CASCADE`).catch(() => {});
  clearTimeout(guard);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

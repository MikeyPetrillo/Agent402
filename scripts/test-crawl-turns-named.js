#!/usr/bin/env node
// The crawl's own stretches that walk a whole list name themselves.
//
// The heap suite (scripts/test-crawl-cycle-heap-turns.js) failed on CI with a
// turn of 71 ms of our own work in "crawl cycle 2" that named nothing. Two
// stretches of a cycle ran outside every span:
//   - the cycle's plan (src/x402-index.js runCrawl): the seed list, its
//     rotation, the per-operator cap, the good-read set and the prefetch's
//     start, a walk over every seed, as the cycle's first turn;
//   - the quote pick's ranking (enrichLiveQuotes): the rank sort over every
//     candidate, the probe cap's count over every row and the copies a probe
//     writes, run as the continuation of the pick's last lane slice.
// Each is now a span (`crawl-cycle-plan`; `crawl-quote-prep`, over a long list
// in a lane turn of its own), and the registry-fallback stores are spans
// (`crawl-store`) as the manifest path's store is.
//
// Pinned here on sizes that make each stretch long on any machine (so its turn
// is recorded whatever the machine's speed): the longest turn of a cycle over
// 120,000 seeds of one operator names the plan's span, and the span is most of
// it; the longest turn after a 400,000-row pick names the ranking's span. The
// stores are pinned in the source. Mutation-checked: each span taken out, or
// the ranking left in the pick's continuation, fails it. Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/loopback-only-preload.js"; // nothing here reaches a real host
import "./lib/guard-dns-offline.js"; // name checks answer from this process
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ownStoreEnv } from "./lib/own-stores.js";
import { oursMs } from "./lib/ours-clock.js";

Object.assign(process.env, ownStoreEnv("crawl-turns-named"));
process.env.X402_INDEX_CRAWL = "off";
process.env.MPP_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "0";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
// One operator's seeds: the cycle reads at most its cap of them, and its plan
// still walks every one.
const SEEDS = Number(process.env.CRAWL_NAMED_SEEDS || 120_000);
process.env.X402_INDEX_SEEDS = Array.from({ length: SEEDS }, (_, i) => `https://s${i}.plan-operator.example`).join(",");
const dir = mkdtempSync(join(tmpdir(), "crawl-turns-named-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
process.env.INDEX_CACHE_FILE = join(dir, "x402-index-cache.json");

const log = console.log;
console.log = (...a) => { if (!/^\[x402-index\] /.test(String(a[0]))) log(...a); };
const idx = await import("../src/x402-index.js");
const { turnsDuring, TURN_NOTE_MS } = await import("../src/active-jobs.js");

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); log(`ok - ${m}`); };

// Every read answers 404 a moment later; every unpaid probe answers a 402.
const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
idx.__setCrawlFetchForTest(async (url) => {
  await new Promise((r) => setTimeout(r, 1));
  throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
});
idx.__setProbeFetchForTest(async () => new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64") } }));

// ---- the recorder: every turn of TURN_NOTE_MS or more, with the spans in it --
const turns = [];
let recording = false;
// Each gap read as the lesser of its wall length and the ours-clock advance
// inside it (scripts/lib/ours-clock.js): a gap the scheduler stretched is not
// a turn of ours. The spans are looked up over the gap's wall window.
{
  let last = performance.now(), lastOurs = oursMs();
  const iv = setInterval(() => {
    const now = performance.now(), c = oursMs();
    const ms = Math.min(now - last, c - lastOurs);
    if (recording && ms >= TURN_NOTE_MS) turns.push({ ms, end: now, named: turnsDuring(performance.timeOrigin + last, performance.timeOrigin + now, 8) });
    last = now; lastOurs = c;
  }, 1);
  iv.unref();
}
async function recorded(fn) {
  turns.length = 0;
  await new Promise((r) => setTimeout(r, 5));
  recording = true;
  try { return await fn(); } finally { await new Promise((r) => setTimeout(r, 5)); recording = false; }
}
const spanMs = (named, name) => named.filter((x) => x.startsWith(`${name} `)).reduce((a, x) => Math.max(a, Number(x.slice(name.length + 1).replace(/ms$/, "")) || 0), 0);

// ---- the cycle's plan ---------------------------------------------------------
{
  const summary = await recorded(() => idx.__runCrawlCycleForTest());
  ok(summary && summary.due >= 4 && summary.due <= 20, `control: the cycle read the operator's capped few of its ${SEEDS} seeds (${summary?.due} due)`);
  const longest = turns.reduce((a, t) => (t.ms > (a?.ms || 0) ? t : a), null);
  ok(longest && longest.ms >= TURN_NOTE_MS, `control: the plan's walk over ${SEEDS} seeds held a recorded turn (${longest ? longest.ms.toFixed(0) : 0} ms)`);
  const plan = spanMs(longest.named, "crawl-cycle-plan");
  ok(plan > 0, `the cycle's longest turn names the plan's span (${longest.ms.toFixed(0)} ms; named: ${longest.named.join(", ") || "nothing"})`);
  ok(plan >= longest.ms * 0.5, `the plan's span is most of that turn (${plan} of ${longest.ms.toFixed(0)} ms): the walk over the seeds is inside it`);
}

// ---- the quote pick's ranking ----------------------------------------------------
{
  const ROWS = Number(process.env.CRAWL_NAMED_ROWS || 400_000);
  const origin = "https://ranked-seller.example";
  const rows = Array.from({ length: ROWS }, (_, i) => ({ route: `/api/r${i}`, method: "GET", description: `row ${i}`, ...(i % 3 ? { quoteObservedAt: Date.now() - 1000 * (i % 97) } : {}) }));
  // The crawl's lane and pass runner, as a crawl hands them in: a turn of the
  // loop between passes, and the pick run a slice of steps per turn.
  const laneTurn = () => new Promise((r) => setImmediate(r));
  let picks = 0, pickDoneAt = Infinity;
  const candidatePass = async (gen) => {
    for (;;) {
      await laneTurn();
      const end = performance.now() + 4;
      let step;
      while (!(step = gen.next()).done) if (performance.now() >= end) break;
      picks++;
      if (step.done) { pickDoneAt = performance.now(); return step.value; }
    }
  };
  let probed = -1;
  await recorded(() => idx.enrichLiveQuotes(rows, origin, { ignoreBudget: true, maxProbes: 2, laneTurn, candidatePass, onProbed: (k) => { probed = k; } }));
  ok(picks > 3 && probed === 2, `control: the pick ran in lane slices (${picks}) and its ranking chose the capped probes (${probed})`);
  // The turns that ended after the pick's last slice: the ranking is in one.
  const longest = turns.filter((t) => t.end >= pickDoneAt).reduce((a, t) => (t.ms > (a?.ms || 0) ? t : a), null);
  ok(longest && longest.ms >= TURN_NOTE_MS, `control: ranking ${ROWS} candidates held a recorded turn after the pick (${longest ? longest.ms.toFixed(0) : 0} ms)`);
  ok(spanMs(longest.named, "crawl-quote-prep") > 0, `the longest turn after the pick, its ranking's, names a crawl-quote-prep span (${longest.ms.toFixed(0)} ms; named: ${longest.named.join(", ") || "nothing"})`);
}

// ---- the registry-fallback stores --------------------------------------------------
{
  const src = readFileSync(fileURLToPath(new URL("../src/x402-index.js", import.meta.url)), "utf8");
  const unchanged = src.slice(src.indexOf("async function fallbackReadUnchanged("), src.indexOf("async function crawlSellerOnce("));
  ok(/laneSpan\("crawl-store", \(\) => cache\.set\(originUrl, \{/.test(unchanged) && !/\n {2}cache\.set\(/.test(unchanged), "a registry-fallback read that stands on its derivation stores in a named span");
  const fallback = src.slice(src.indexOf("// The store in a crawl-lane turn of its own, a named span"), src.indexOf("if (openapiTools.length) await noteFallbackDerivation("));
  ok(fallback.length > 0 && /await crawlLaneTurn\(\);\s*laneSpan\("crawl-store", \(\) => cache\.set\(originUrl, \{/.test(fallback), "a registry-fallback read that derives stores in a named span, in its own lane turn");
}

idx.stopCrawler?.();
log(`test-crawl-turns-named: ${n} passed`);
process.exit(0);

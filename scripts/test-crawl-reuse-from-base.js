#!/usr/bin/env node
// A seller whose documents did not change is not derived again because a probe
// wrote one of its rows: the read starts from the document rows the last
// derivation kept and runs the same carries and probes over them.
//
// Before: the sellers with the most routes are probed on every read, a read
// whose probes wrote a row sent the next read through the full derivation,
// and so most stored rows were parsed, merged, vouched and stamped again each
// pass with no document changed. The derivation's
// document rows (the rows before the carry) are now kept beside the entry, and
// such a read copies them and runs what follows the documents in a derivation
// (the learned-quote carry, the gone-route drop, the hold and ask carries, the
// probes, the paywall verdict, the store): the same functions, on the same input.
//
// Pinned here, each on the same synthetic sellers built both ways (a child
// each; the full derivation through a test seam):
//   1. ALLOCATION. With no document changed, the third and fourth crawl passes
//      parse no document of an unchanged seller and allocate under
//      PASS_SHARE_MAX of what the full derivation allocates.
//   2. IDENTITY. After each of PASSES passes over a seeded mix of sellers
//      (unchanged, probe-touched, documents changed, gone dark, newly serving,
//      with probe answers that change a price, answer free, answer 404 and
//      fail), the stored rows are byte-identical both ways, and after the last
//      one so are the directory, its searches and 320 route answers; SEEDS seeds.
//   3. A changed document is derived in full; a probe's new price, a free
//      answer and a gone route are on the stored rows of a seller that was
//      read from its kept rows.
//   4. ORDER. Two rows equal on every published tiebreak keep the order their
//      sellers' entries are held in, which is the order the first reads
//      landed in (decided in the first pass, the same code both ways, and
//      never the same twice). Every build is compared with its entries in
//      the fixture's order; one seed is built twice more from the opposite
//      orders, which give other answers as held and the same ones in the one
//      order; and no pass moves an entry, either way.
// Offline: every fetch is a stub.
import "./lib/offline-stores.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childJson } from "./lib/child-json.js";

// The share moves with the sampling, and stays well under this: what is left is
// not the derivation but the work after the store on a seller whose entry
// was replaced (its route-index entry, its listing screens), the same both ways.
const PASS_SHARE_MAX = 0.6;
const PASSES = 7;
const SEEDS = [3, 17, 40];
// The seed whose build is run twice more with its entries put in a given
// order after each pass (see "the order the entries are held in" in the child).
const ORDER_SEED = 17;
const MODE = process.env.REUSE_BASE_CHILD;

if (!MODE) {
  let pass = 0, fail = 0;
  const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
  const run = (mode) => new Promise((resolve) => {
    const c = spawn(process.execPath, ["--expose-gc", "--max-semi-space-size=64", fileURLToPath(import.meta.url)], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, REUSE_BASE_CHILD: mode, NODE_OPTIONS: "" } });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.on("exit", (code, sig) => resolve({ code: sig ? 1 : code, out }));
  });
  const modes = ["alloc:base", "alloc:full", ...SEEDS.flatMap((s) => [`ident:base:${s}`, `ident:full:${s}`]), `ident:base:${ORDER_SEED}:forward`, `ident:base:${ORDER_SEED}:reversed`];
  const results = {};
  // Each child is a whole index of its own; `node <this file> alloc` or
  // `ident` runs one half alone.
  const part = process.argv[2] || "";
  const chosen = modes.filter((m) => !part || m.startsWith(part));
  await Promise.all(chosen.map(async (m) => { results[m] = await run(m); }));
  const bad = chosen.filter((m) => results[m].code !== 0);
  ok(!bad.length && chosen.length > 0, `every build ran (${bad.length ? `failed: ${bad.join(", ")}` : `${chosen.length} children`})`);
  if (bad.length) { console.log(`test-crawl-reuse-from-base: ${pass} passed, ${fail} failed`); process.exit(1); }
  const r = Object.fromEntries(chosen.map((m) => [m, childJson(results[m].out)]));
  const mb = (n) => `${(n / 1048576).toFixed(0)} MB`;

  // 1. allocation
  if (r["alloc:base"]) {
    const b = r["alloc:base"], f = r["alloc:full"];
    ok(b.seam === true && f.seam === true && f.passes[2].fromBase === 0 && f.passes[2].parses > 50, `control: the full derivation parses its unchanged sellers again (${f.passes[2].parses} parses in the third pass, ${f.passes[2].rowsDerivedShare} of the rows in sellers derived)`);
    for (const k of [2, 3]) {
      const share = b.passes[k].allocated / f.passes[k].allocated;
      ok(b.passes[k].parses === 0 && b.passes[k].derived <= b.unreadable, `pass ${k + 1}, no document changed: no document is parsed and only the sellers with nothing to read are derived (${b.passes[k].parses} parses, ${b.passes[k].derived} derived, ${b.passes[k].fromBase} read from kept rows, ${b.passes[k].reused} stood as stored)`);
      ok(b.passes[k].fromBase > 10 && share < PASS_SHARE_MAX, `pass ${k + 1} allocates under ${PASS_SHARE_MAX} of the full derivation's (${mb(b.passes[k].allocated)} against ${mb(f.passes[k].allocated)}: ${share.toFixed(2)}; ${(b.passes[k].allocated / 1024 / b.rows).toFixed(1)} KB a stored row against ${(f.passes[k].allocated / 1024 / f.rows).toFixed(1)})`);
    }
    ok(b.rowsDigest === f.rowsDigest && b.rows === f.rows && b.rows > 5000, `the rows stored after those passes are byte-identical both ways (${b.rows} rows)`);
    console.log(`# kept document rows: ${(b.baseBytesPerRow).toFixed(0)} bytes of heap a stored row (${mb(b.heapAfter)} heap after the passes against ${mb(f.heapAfter)})`);
  }
  // 2. identity
  let freeSeen = 0;
  for (const seed of SEEDS) {
    const b = r[`ident:base:${seed}`], f = r[`ident:full:${seed}`];
    if (!b) continue;
    const mix = b.mix;
    ok(b.seam && f.seam && b.fromBaseTotal > 20 && f.fromBaseTotal === 0 && mix.changed > 5 && mix.dark > 2 && mix.added > 2 && mix.priceMoved > 2 && mix.free > 2 && mix.gone > 2,
      `seed ${seed} control: the mix holds every kind (${JSON.stringify(mix)}) and ${b.fromBaseTotal} reads came from kept rows (none in the full derivation)`);
    const firstDiff = b.passDigests.findIndex((d, i) => d !== f.passDigests[i]);
    ok(b.passDigests.length === PASSES && firstDiff === -1, `seed ${seed}: the stored rows are byte-identical both ways after each of ${PASSES} passes${firstDiff === -1 ? "" : ` (first difference after pass ${firstDiff + 1}: ${b.passDiffHint?.[firstDiff] || ""})`} (${b.rows} rows at the end)`);
    ok(b.queries >= 320 && b.answered > 100 && b.queryDigest === f.queryDigest, `seed ${seed}: ${b.queries} route answers are byte-identical both ways (${b.answered} with results)`);
    ok(b.directoryRows > 1000 && b.directoryDigest === f.directoryDigest, `seed ${seed}: the directory and its searches are byte-identical both ways (${b.directoryRows} rows)`);
    // 3. what a probe or a document changed is there
    ok(b.shown.changedDerived > 0 && b.shown.changedDerived === b.shown.changedRead && b.shown.revisionShown === b.shown.changedLive, `seed ${seed}: a changed document is derived in full and its new text stored (${b.shown.changedDerived} of ${b.shown.changedRead} changed reads derived; ${b.shown.revisionShown} of ${b.shown.changedLive} listings show the revision)`);
    const w = b.wrote;
    freeSeen += w.free;
    ok(w.reads > 20 && w.firstPrice > 0 && w.price > 0 && w.held > 0 && w.dropped > 0 && w.verdict > 0 && w.liveness > 0 && w.asked > 0,
      `seed ${seed}: the reads that derived nothing stored what their probes read: a first price, a changed price, a hold on a route that answered with no 402, a gone route dropped, a changed paywall verdict, a live read's time and an ask stamp (${JSON.stringify(w)})`);
  }
  if (r[`ident:base:${ORDER_SEED}:forward`]) {
    const b = r[`ident:base:${ORDER_SEED}`], f = r[`ident:full:${ORDER_SEED}`], fw = r[`ident:base:${ORDER_SEED}:forward`], rv = r[`ident:base:${ORDER_SEED}:reversed`];
    // The cause of a difference seen in one run in four before the entries
    // were put in one order: two rows equal on every published tiebreak keep
    // the order their sellers' entries are held in, which is the order the
    // first reads landed in (never the same twice, and decided in the first
    // pass, before any read is made from kept rows).
    ok(fw.rawQueryDigest !== rv.rawQueryDigest && fw.passDigests.join() === rv.passDigests.join(),
      `control: the same stored rows held in the opposite order give other route answers (a tie the published tiebreaks do not decide keeps the entries' order)`);
    ok(SEEDS.every((x) => !r[`ident:base:${x}`].moved && !r[`ident:full:${x}`].moved) && !fw.moved && !rv.moved,
      "no pass moved an entry either way: a read from kept rows stores its seller where a derivation does, in the place its first read took");
    ok(b.landed !== f.landed || b.landed !== fw.landed, `control: the first reads landed in an order of their own in each build (${b.landed} ${f.landed} ${fw.landed})`);
    ok([fw, rv].every((x) => x.passDigests.join() === b.passDigests.join() && x.queryDigest === b.queryDigest && x.directoryDigest === b.directoryDigest),
      `seed ${ORDER_SEED}: with the entries held in one order, the stored rows, the 320 route answers and the directory are the same whatever order the reads landed in (forward: ${fw.queryDigest === b.queryDigest}, reversed: ${rv.queryDigest === b.queryDigest})`);
  }
  if (r[`ident:base:${SEEDS[0]}`]) ok(freeSeen > 0, `across the seeds a route read as free on a read that derived nothing (${freeSeen} rows)`);
  console.log(`test-crawl-reuse-from-base: ${pass} passed${fail ? `, ${fail} failed` : ""}`);
  process.exit(fail ? 1 : 0);
}

// ---- the child ------------------------------------------------------------------
const [KIND, WAY, SEED_TEXT, LANDING] = MODE.split(":");
const SEED = Number(SEED_TEXT || 5);
const say = (s) => process.stdout.write(`${s}\n`);
const { ownStoreEnv } = await import("./lib/own-stores.js");
await import("./lib/loopback-only-preload.js");
await import("./lib/guard-dns-offline.js");
Object.assign(process.env, ownStoreEnv("reuse-from-base"));
process.env.X402_INDEX_CRAWL = "off"; process.env.MPP_INDEX_CRAWL = "off"; process.env.ROUTER_WORKERS = "0"; process.env.SELLER_PROBE_DAILY_BUDGET = "off";
delete process.env.CRAWL_PARSE_WORKER;
// Which sellers a cycle's paywall probes reach is decided by the order their
// reads land in (a rotation and two budgets a cycle): here every read takes
// one, so the verdicts are the same in every run and both ways.
process.env.X402_PAYWALL_PROBES_PER_CYCLE = "100000";
const { buildMemFixture, probeQueries, seededRng } = await import("./lib/mem-probe-n21-fixture.js");
const SELLERS = KIND === "alloc" ? 420 : 150;
const fx = buildMemFixture({ sellers: SELLERS, seed: 21 + SEED, unpriced: (i) => i % 4 === 0 });
process.env.X402_INDEX_SEEDS = fx.origins.join(",");
const dir = mkdtempSync(join(tmpdir(), "reuse-from-base-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
process.env.INDEX_CACHE_FILE = join(dir, "x402-index-cache.json");
process.env.MPP_INDEX_CACHE_FILE = join(dir, "mpp-index-cache.json");
console.log = () => {}; console.warn = () => {};
const BASE = Date.UTC(2026, 10, 1);
let shift = 0;
Date.now = () => BASE + shift;
const idx = await import("../src/x402-index.js");
const { runAsJob } = await import("../src/active-jobs.js");
const { Session } = await import("node:inspector/promises");
const nextTurn = () => new Promise((r) => setImmediate(r));
const result = { seam: idx.__setReuseFromBaseForTest?.(WAY === "base") === true };

// The plan: what each seller serves, and what its routes answer a probe, per pass.
const rnd = seededRng(1000 + SEED);
const N = fx.origins.length;
const plan = fx.origins.map(() => ({ changeAt: new Set(), darkFrom: Infinity, liveFrom: 0, priceFrom: Infinity, freeFrom: Infinity, goneFrom: Infinity, failAt: -1, sendsValidator: rnd() < 0.6 }));
const mix = { changed: 0, dark: 0, added: 0, priceMoved: 0, free: 0, gone: 0, failing: 0 };
if (KIND === "ident") {
  for (let i = 0; i < N; i++) {
    const p = plan[i], u = rnd();
    if (u < 0.12) { p.changeAt.add(2 + Math.floor(rnd() * (PASSES - 2))); if (rnd() < 0.4) p.changeAt.add(1 + Math.floor(rnd() * (PASSES - 1))); mix.changed++; }
    else if (u < 0.17) { p.darkFrom = 2 + Math.floor(rnd() * (PASSES - 3)); mix.dark++; }
    else if (u < 0.22) { p.liveFrom = 1 + Math.floor(rnd() * (PASSES - 2)); mix.added++; }
    const w = rnd();
    if (w < 0.15) { p.priceFrom = 1 + Math.floor(rnd() * (PASSES - 2)); mix.priceMoved++; }
    else if (w < 0.25) { p.freeFrom = 1 + Math.floor(rnd() * (PASSES - 2)); mix.free++; }
    else if (w < 0.35) { p.goneFrom = 1 + Math.floor(rnd() * (PASSES - 2)); mix.gone++; }
    else if (w < 0.42) { p.failAt = 1 + Math.floor(rnd() * (PASSES - 2)); mix.failing++; }
  }
}
result.mix = mix;
let passNo = 0;
const versionOf = (i) => { let v = 0; for (const at of plan[i].changeAt) if (at <= passNo) v++; return v; };
const serving = (i) => passNo >= plan[i].liveFrom && passNo < plan[i].darkFrom;
const iOf = new Map(fx.origins.map((o, i) => [o, i]));
// A route's place in its seller's plan: a third of a seller's routes take the seller's probe change.
const routeHash = (path) => { let h = 0; for (let k = 0; k < path.length; k++) h = (h * 31 + path.charCodeAt(k)) >>> 0; return h; };
const read = { changed: 0 };
idx.__setCrawlFetchForTest(async (url, opts = {}) => {
  const u = new URL(url);
  await nextTurn();
  const i = iOf.get(u.origin);
  let body;
  if (i !== undefined && serving(i)) {
    if (u.pathname === "/.well-known/x402") body = fx.docs(i, versionOf(i)).manifest;
    else if (u.pathname === "/openapi.json") body = fx.docs(i, versionOf(i)).openapi ?? undefined;
  }
  if (body === undefined) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  if (!plan[i].sendsValidator) return { html: body, finalUrl: url, validators: null };
  const etag = `"d-${u.host}${u.pathname}-${versionOf(i)}"`;
  if (opts?.validators?.etag === etag) return { notModified: true, finalUrl: url, validators: { etag } };
  return { html: body, finalUrl: url, validators: { etag } };
});
idx.__setProbeFetchForTest(async (url) => {
  await nextTurn();
  const u = new URL(url);
  const i = iOf.get(u.origin);
  if (i === undefined || !serving(i)) return new Response("not found", { status: 404 });
  const p = plan[i], third = routeHash(u.pathname) % 3 === 0;
  if (third && passNo === p.failAt) return new Response("upstream error", { status: 502 });
  if (third && passNo >= p.goneFrom) return new Response("not found", { status: 404 });
  if (third && passNo >= p.freeFrom) return new Response(JSON.stringify({ ok: true, rows: [] }), { status: 200, headers: { "content-type": "application/json" } });
  const accepts = fx.accepts402(i).map((a) => ({ ...a, amount: String((1000 + (routeHash(u.pathname) % 40) * 500) * (third && passNo >= p.priceFrom ? 3 : 1)) }));
  return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64") } });
});
const settle = async () => {
  while (idx._routeIndexStatsForTest().pending || idx._routeIndexStatsForTest().partial) await nextTurn();
  await idx._routeIndexSettledForTest(); await idx._internSettledForTests();
};
const cycle = () => runAsJob("x402-index-crawl", () => idx.__runCrawlCycleForTest());
const cache = idx._cacheForTests();
function rowsDigest() {
  const h = createHash("sha256");
  let rows = 0;
  for (const o of fx.origins) {
    const e = cache.get(o);
    if (!e) { h.update(`${o} none\n`); continue; }
    rows += e.tools?.length || 0;
    // The paywall verdict by its answer only (its `ms`, `via` and `url` are the probe's own wall time and race).
    h.update(JSON.stringify([o, e.tools, e.manifest, e.openapiSummary ?? null, e.leftOut ?? null, e.error ?? null, e.history ?? null, e.source ?? null, e.discoveryPath ?? null, e.fetchedAt ?? null, e.paywall ? [e.paywall.ok, e.paywall.status] : null]));
  }
  return { digest: h.digest("hex"), rows };
}
const memoOf = (e) => { const s = e && Object.getOwnPropertySymbols(e).find((x) => String(x.description).includes("derivedFrom")); return s ? e[s] : null; };

if (KIND === "alloc") {
  const session = new Session(); session.connect(); await session.post("HeapProfiler.enable");
  result.passes = [];
  result.unreadable = 0;
  for (let k = 0; k < 4; k++) {
    passNo = k;
    for (let g = 0; g < 3; g++) { globalThis.gc(); await nextTurn(); }
    let notReusableRows = 0, allRows = 0;
    for (const o of fx.origins) { const e = cache.get(o); if (!e) continue; allRows += e.tools.length; if (!memoOf(e)?.reusable) notReusableRows += e.tools.length; }
    const d0 = idx.crawlDerivationStats();
    await session.post("HeapProfiler.startSampling", { samplingInterval: 32768, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    await cycle(); await settle();
    const { profile } = await session.post("HeapProfiler.stopSampling");
    let allocated = 0;
    // The stub origin's own work (the documents it builds) is not the crawl's.
    (function walk(n, mine) { const own = mine || /mem-probe-n21-fixture|test-crawl-reuse-from-base/.test(n.callFrame?.url || ""); if (!own) allocated += n.selfSize; for (const c of n.children || []) walk(c, own); })(profile.head, false);
    const d1 = idx.crawlDerivationStats();
    result.passes.push({ allocated, parses: d1.parses - d0.parses, derived: d1.derived - d0.derived, reused: d1.reused - d0.reused, fromBase: (d1.fromBase || 0) - (d0.fromBase || 0), rowsDerivedShare: allRows ? Math.round(notReusableRows / allRows * 100) / 100 : 0 });
    shift += 25 * 3_600_000;
  }
  // Sellers the crawl holds with nothing to read (the committed seed list answers 404 here).
  result.unreadable = cache.size - fx.origins.filter((o) => cache.get(o)).length + 12;
  const d = rowsDigest();
  result.rows = d.rows; result.rowsDigest = d.digest;
  for (let g = 0; g < 6; g++) { globalThis.gc(); await nextTurn(); }
  result.heapAfter = process.memoryUsage().heapUsed;
  let baseRows = 0; for (const o of fx.origins) baseRows += memoOf(cache.get(o))?.base?.length || 0;
  result.baseBytesPerRow = 0;
  if (baseRows) {
    // What the kept rows hold of their own: dropped from every memo, then collected.
    const before = process.memoryUsage().heapUsed;
    for (const o of fx.origins) { const m = memoOf(cache.get(o)); if (m?.base) m.base = null; }
    for (let g = 0; g < 6; g++) { globalThis.gc(); await nextTurn(); }
    result.baseBytesPerRow = (before - process.memoryUsage().heapUsed) / baseRows;
  }
  say(JSON.stringify(result));
  process.exit(0);
}

// ---- identity -------------------------------------------------------------------
result.passDigests = []; result.passDiffHint = [];
// THE ORDER THE ENTRIES ARE HELD IN. A seller's entry takes its place in the
// index when its first read is stored, and keeps it (a later store of the
// same seller does not move it), so the entries are held in the order the
// first reads happened to land in: 25 crawls at a time, each over its own
// turns, never the same order twice. A route answer shows it in one place:
// two rows equal on score, health, payers, price, the curated flag and slug
// length keep their sellers' order. That is decided in the first pass, where
// both ways run the same code. `forward` and `reversed` builds put the
// fixture's sellers in that order after each pass (the entries themselves
// untouched: the Map's own delete and set, none of the index's), and every
// build is then put in the fixture's order, so the comparison is of what the
// two ways store and answer and not of which read landed first.
const landingOrder = LANDING === "reversed" ? [...fx.origins].reverse() : fx.origins;
function holdInOrder(order) {
  const M = Map.prototype;
  const held = order.filter((o) => M.has.call(cache, o)).map((o) => [o, M.get.call(cache, o)]);
  for (const [o] of held) M.delete.call(cache, o);
  for (const [o, e] of held) M.set.call(cache, o, e);
}
// `wrote`: what the reads that derived nothing (the entry's kept document rows
// are the same array before and after) changed on the stored rows.
const shown = { changedRead: 0, changedDerived: 0, changedLive: 0, revisionShown: 0 };
const wrote = { reads: 0, price: 0, firstPrice: 0, free: 0, held: 0, dropped: 0, verdict: 0, liveness: 0, asked: 0 };
const rowKey = (t) => `${t.method} ${t.route}`;
let fromBaseTotal = 0;
for (let k = 0; k < PASSES; k++) {
  passNo = k;
  const d0 = idx.crawlDerivationStats();
  const changedNow = fx.origins.map((_, i) => plan[i].changeAt.has(k) && serving(i) && cache.get(fx.origins[i]) && !cache.get(fx.origins[i]).error);
  const before = fx.origins.map((o) => cache.get(o));
  const heldBefore = [...cache.keys()];
  const beforeBase = before.map((e) => memoOf(e)?.base ?? null);
  const beforeRows = before.map((e) => (e && Array.isArray(e.tools) ? new Map(e.tools.map((t) => [rowKey(t), { ...t }])) : null));
  const beforeVerdict = before.map((e) => e?.paywall?.ok ?? null);
  await cycle(); await settle();
  for (let i = 0; i < N; i++) {
    const e = cache.get(fx.origins[i]);
    if (!e || e === before[i] || !beforeBase[i] || memoOf(e)?.base !== beforeBase[i]) continue;
    wrote.reads++;
    if ((e.paywall?.ok ?? null) !== beforeVerdict[i]) wrote.verdict++;
    wrote.dropped += Math.max(0, beforeRows[i].size - e.tools.length);
    for (const t of e.tools) {
      const was = beforeRows[i].get(rowKey(t));
      if (!was) continue;
      if (was.price !== t.price) { if (was.price == null) wrote.firstPrice++; else wrote.price++; }
      if ((t.quoteSource === "live-200" && was.quoteSource !== "live-200") || was.freeObservedAt !== t.freeObservedAt) wrote.free++;
      if (was.quoteRefusedUntil !== t.quoteRefusedUntil) wrote.held++;
      if (was.quoteObservedAt !== t.quoteObservedAt || was.liveProvenAt !== t.liveProvenAt || was.networksVerifiedAt !== t.networksVerifiedAt) wrote.liveness++;
      if (was.unpaidRetryAt !== t.unpaidRetryAt || was.unpaidAskedAt !== t.unpaidAskedAt) wrote.asked++;
    }
  }
  const d1 = idx.crawlDerivationStats();
  fromBaseTotal += (d1.fromBase || 0) - (d0.fromBase || 0);
  // A seller whose document changed this pass and was read: its entry is a derived one.
  const changedIdx = changedNow.map((c, i) => (c && cache.get(fx.origins[i]) !== before[i] ? i : -1)).filter((i) => i >= 0);
  shown.changedRead += changedIdx.length;
  shown.changedDerived += Math.min(changedIdx.length, d1.derived - d0.derived);
  // A pass moves no entry: the sellers held before it are in the same order after it.
  { const was = new Set(heldBefore); if ([...cache.keys()].filter((o) => was.has(o)).join(" ") !== heldBefore.filter((o) => cache.has(o)).join(" ")) result.moved = (result.moved || 0) + 1; }
  if (k === 0) { result.landed = createHash("sha256").update([...cache.keys()].join(" ")).digest("hex").slice(0, 16); result.landedSellers = cache.size; }
  // Each build's own order first (so the passes after it run from it), then
  // the one order every build is compared in.
  if (LANDING) holdInOrder(landingOrder);
  holdInOrder(fx.origins);
  const d = rowsDigest();
  result.passDigests.push(d.digest); result.rows = d.rows;
  // REUSE_BASE_DUMP=<dir>: every entry after every pass, to read a difference by hand.
  if (process.env.REUSE_BASE_DUMP) (globalThis.__dumps ||= []).push(fx.origins.map((o) => { const e = cache.get(o); return e ? [o, e.tools, e.error ?? null, e.history ?? null, e.fetchedAt ?? null, e.source ?? null, e.discoveryPath ?? null, e.leftOut ?? null, e.manifest, e.openapiSummary ?? null, e.paywall ? [e.paywall.ok, e.paywall.status] : null] : [o]; }));
  result.passDiffHint.push(`${d.rows} rows, derived ${d1.derived - d0.derived}, reused ${d1.reused - d0.reused}, fromBase ${(d1.fromBase || 0) - (d0.fromBase || 0)}`);
  // Passes a day apart, one of them past the quote window.
  shift += (k === 4 ? 8 * 24 : 25) * 3_600_000;
}
result.fromBaseTotal = fromBaseTotal;
if (process.env.REUSE_BASE_DUMP) (await import("node:fs")).writeFileSync(join(process.env.REUSE_BASE_DUMP, `${MODE.replace(/:/g, "-")}-${process.pid}.json`), JSON.stringify(globalThis.__dumps));
for (let i = 0; i < N; i++) {
  const e = cache.get(fx.origins[i]);
  if (!e || e.error || !Array.isArray(e.tools)) continue;
  if (versionOf(i) > 0 && serving(i)) { shown.changedLive++; if (e.tools.some((t) => /Revision \d+\./.test(String(t.description)))) shown.revisionShown++; }
}
result.shown = shown; result.wrote = wrote;

const ctx = { baseUrl: "https://self.example", catalog: {}, prices: {}, network: "eip155:8453", toolCount: 0, walletName: "self" };
await idx.indexSnapshotAsync(ctx); await idx.warmRoutableSellerSummaries();
const queries = probeQueries(fx.words, 320);
let answered = 0;
async function answersDigest(dumpAs = null) {
  const h = createHash("sha256"), texts = [];
  answered = 0;
  for (const q of queries) {
    const text = JSON.stringify(await idx.routeQueryAsyncInThread({ ...ctx, query: q }));
    if (/"seller":"https:\/\/mp/.test(text)) answered++;
    h.update(text); h.update("\n");
    texts.push(text);
  }
  // REUSE_BASE_DUMP=<dir>: every answer, to read a difference by hand.
  if (dumpAs && process.env.REUSE_BASE_DUMP) (await import("node:fs")).writeFileSync(join(process.env.REUSE_BASE_DUMP, `${dumpAs}-${MODE.replace(/:/g, "-")}-${process.pid}.json`), JSON.stringify(texts));
  return h.digest("hex");
}
// The answers in the order the build put its entries in.
if (LANDING) { holdInOrder(landingOrder); result.rawQueryDigest = await answersDigest("answers-as-held"); }
holdInOrder(fx.origins);
const queryDigest = await answersDigest("answers");
Object.assign(result, { queries: queries.length, answered, queryDigest });
await idx.indexRowsReady({}); await idx._indexRowsSettledForTest();
const dHash = createHash("sha256");
dHash.update(JSON.stringify(await idx.allIndexedToolsAsync({ limit: 500 })));
for (const q of queries.slice(0, 40)) dHash.update(JSON.stringify(await idx.allIndexedToolsAsync({ search: q, source: "third-party", limit: 50 })));
dHash.update(JSON.stringify(await idx.indexedToolCategoriesAsync("")));
// The summaries in origin order: theirs is the order the entries were first
// stored in, which is the order the first reads happened to land in.
dHash.update(JSON.stringify([...idx.routableSellerSummaries()].sort((a, b) => (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0))));
Object.assign(result, { directoryRows: idx._flatRowsForTest().length, directoryDigest: dHash.digest("hex") });
say(JSON.stringify(result));
process.exit(0);

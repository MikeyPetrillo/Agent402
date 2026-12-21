// The x402 index crawl cache against a REAL Postgres: the NDJSON twin on the
// volume is imported once (a second boot reads the rows, not the file), a
// crawl cycle's persist upserts the rows whose entry changed and deletes the
// rows of origins the cache no longer holds, one row per origin however often
// it is written, and a fresh instance warm-starts from the rows in pages with
// indexWarmStartInProgress() raised until the last page. Requires
// STATE_DATABASE_URL (CI fails without it).
// The large sellers here exercise the one-row paths (the single-row upsert,
// its newer-wins rule, the pull's byte-range read of a large row); a seller
// this large is normally stored as a header and parts (src/index-parts.js,
// scripts/test-index-parts-pg.js), so the part size is raised past them.
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { oursMs, bound as machineBound } from "./lib/ours-clock.js";
import { waitUntil } from "./lib/wait-until.js";
import "./lib/uncapped-sellers.js"; // every seeded tool is kept: the large sellers here are the point
requireTestPg({ label: "test-x402-index-pg" });

process.env.X402_INDEX_CRAWL = "off";
process.env.INDEX_PART_TOOLS = "1000000000";
const DIR = mkdtempSync(join(tmpdir(), "x402-index-pg-"));
process.env.INDEX_CACHE_FILE = join(DIR, "x402-index-cache.json");
process.env.REMOVED_ORIGINS_FILE = join(DIR, "removed-origins.json");
const ndFile = join(DIR, "x402-index-cache.ndjson");

const sdb = await import("../src/state-db.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const A = "https://seller-a.example", B = "https://seller-b.example", C = "https://seller-c.example";
const entry = (route, extra = {}) => ({ manifest: { x402Version: 1, name: route }, tools: [{ route, price: "$0.001" }], fetchedAt: 1700000000000, error: null, source: "crawl", history: [], paywall: null, discoveryPath: null, ...extra });
const snapArgs = { baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "test" };
const COLLECTION = "x402-index";
const ids = async () => (await sdb.records.list(COLLECTION)).map((r) => r.id).sort();

try {
  // The volume's file: header line, then one [origin, entry] per line.
  writeFileSync(ndFile, JSON.stringify({ savedAt: 1700000000000, format: "ndjson-v1", origins: 2 }) + "\n" + JSON.stringify([A, entry("/a")]) + "\n" + JSON.stringify([B, entry("/b")]) + "\n");

  // ---- boot 1: the file is imported once and the rows warm the cache ----------
  const m1 = await import("../src/x402-index.js");
  const n1 = await m1.warmStartIndexFromStateDb();
  ok(n1 === 2, `the first warm start imports the file and folds its 2 origins (got ${n1})`);
  ok((await ids()).join() === [A, B].join(), "one row per origin in the records table");
  const mark = await sdb.imports.done("x402-index-cache.ndjson");
  ok(mark && mark.source === ndFile, `the import is marked under the file's basename (${JSON.stringify(mark?.source)})`);
  const sellers1 = m1.indexSnapshot(snapArgs).sellers.map((s) => s.origin);
  const has = (list, origin) => list.some((o) => o === origin); // exact origin match, never a substring
  ok(has(sellers1, A) && has(sellers1, B), "the warm-started origins are served");
  ok(has(m1.seedList(), A) && has(m1.seedList(), B), "warm-started origins re-enter the crawl seeds (no orphans)");

  // ---- boot 2: the rows are read, the file is NOT re-imported ------------------
  // A row changed in the database and a row deleted from it: a second boot
  // must see the change and not resurrect the deletion from the file.
  await sdb.records.put(COLLECTION, A, entry("/a-changed"));
  await sdb.records.del(COLLECTION, B);
  const m2 = await import("../src/x402-index.js?boot=2");
  const n2 = await m2.warmStartIndexFromStateDb();
  ok(n2 === 1, `a second boot folds the 1 row the database holds, not the file's 2 (got ${n2})`);
  ok((await ids()).join() === A, "the deleted origin is not re-imported from the file");
  const a2 = m2.sellerDetail ? m2.indexSnapshot(snapArgs).sellers.find((s) => s.origin === A) : null;
  ok(!m2.indexSnapshot(snapArgs).sellers.some((s) => s.origin === B), "the deleted origin is not served by the second boot");
  ok((await sdb.records.get(COLLECTION, A))?.manifest?.name === "/a-changed", "the changed row is what the database holds (the file's copy was not restored)");
  void a2;

  // ---- a crawl cycle's persist: upsert changed, delete no longer held ----------
  // In instance 1 the cache gains C, and B fails with nothing to show (an
  // errored entry without a catalogue is not persisted), so the persist must
  // write A (its stored hash is unknown after a warm start) and C, and delete B.
  await sdb.records.put(COLLECTION, B, entry("/b")); // back in the database, as if another cycle wrote it
  const m1hashes = await m1.warmStartIndexFromStateDb(); // instance 1 now holds B's row in its held set again
  void m1hashes;
  m1.__testSeedCache([[C, entry("/c")], [B, { error: "timeout", tools: [], manifest: null, fetchedAt: 1700000000000, history: [] }]]);
  const stored = await m1.persistIndexCacheAsync(process.env.INDEX_CACHE_FILE);
  ok(stored === true, "persist resolves true once the rows are stored");
  ok((await ids()).join() === [A, C].join(), `after the persist the table holds exactly the origins the cache holds with a catalogue (${(await ids()).join(", ")})`);
  ok((await sdb.records.get(COLLECTION, C))?.tools?.[0]?.route === "/c", "the new origin's entry is the slim entry");
  const again = await m1.persistIndexCacheAsync(process.env.INDEX_CACHE_FILE);
  ok(again === true && (await sdb.records.count(COLLECTION)) === 2, "persisting again keeps one row per origin (upsert, never a duplicate)");
  const ndOrigins = existsSync(ndFile) ? readFileSync(ndFile, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).map((r) => (Array.isArray(r) ? r[0] : r?.origin)) : [];
  ok(has(ndOrigins, C), "the NDJSON twin is written through while its directory exists (a rollback warm-starts from it)");

  // ---- a seller row of many megabytes ------------------------------------------
  // Sent inside a jsonb[] literal, the driver escapes every quote of the body in
  // one synchronous pass (over a second for an 82 MB row); a large row travels
  // alone as a scalar parameter, and the stored row is the same.
  {
    const BIG = "https://seller-big.example";
    const tools = Array.from({ length: 120_000 }, (_, i) => ({ route: `/api/r${i}`, slug: `r${i}`, name: `Route "${i}"`, description: "Quotes \"inside\" and a back\\slash.", price: "$0.001", networks: ["eip155:8453"] }));
    m1.__testSeedCache([[BIG, entry("/big", { tools, fetchedAt: 1700000000001 })]]);
    // The bound is relative to this machine: twice the time one JSON.stringify
    // of the row takes here (the old array path was over ten times that).
    // Both are read on the ours clock (scripts/lib/ours-clock.js): a gap is
    // the smaller of its wall length and the time the thread had a core
    // inside it, so a host busy with other suites does not read as a hold.
    const t0 = oursMs();
    const mb = JSON.stringify(m1._cacheForTests().get(BIG)).length / 1_048_576;
    const bound = Math.max(Number(process.env.LOOP_SLICE_BOUND_MS || 120), 2 * (oursMs() - t0));
    let last = performance.now(), lastOurs = oursMs(), worst = 0;
    const iv = setInterval(() => { const now = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(now - last - 2, c - lastOurs)); last = now; lastOurs = c; }, 2);
    const storedBig = await m1.persistIndexCacheAsync(process.env.INDEX_CACHE_FILE);
    worst = Math.max(worst, Math.min(performance.now() - last - 2, oursMs() - lastOurs)); // the gap still open when persist settles
    clearInterval(iv);
    const row = await sdb.records.get(COLLECTION, BIG);
    ok(storedBig === true && row?.tools?.length === 120_000 && row.tools[17].name === 'Route "17"' && row.tools[0].description === "Quotes \"inside\" and a back\\slash.", "a multi-megabyte row is stored whole, quotes and backslashes intact");
    ok(worst < bound, `persisting a ${mb.toFixed(0)} MB row never holds the loop past ${Math.round(bound)} ms (longest ${Math.round(worst)} ms)`);
    // Newer wins on the single-row path as on the batch path: an older copy in
    // memory never overwrites the stored row, a newer one replaces it.
    // Both copies are past the single-row size, so each takes that path. The
    // older one goes straight to the upsert (no pull first), as a second
    // container's write does when it lands between this one's pull and write.
    const older = tools.map((t) => ({ ...t, price: "$0.009" }));
    await m1.__testPersistToStateDb([[BIG, entry("/big", { tools: older, fetchedAt: 1700000000000 })]]);
    ok((await sdb.records.get(COLLECTION, BIG))?.tools?.[5]?.price === "$0.001", "an older copy of a large row does not overwrite the stored row (the SQL newer-wins rule)");
    const newer = tools.map((t) => ({ ...t, price: "$0.002" }));
    m1.__testSeedCache([[BIG, entry("/big", { tools: newer, fetchedAt: 1700000000002 })]]);
    await m1.persistIndexCacheAsync(process.env.INDEX_CACHE_FILE);
    ok((await sdb.records.get(COLLECTION, BIG))?.tools?.[5]?.price === "$0.002", "a newer copy of a large row replaces the stored row");
    // Out of the table and the cache again, so the boots below see A and C only.
    await sdb.records.del(COLLECTION, BIG);
    m1._cacheForTests().delete(BIG);
    ok((await ids()).join() === [A, C].join(), "the large row is removed again before the next boot");
  }

  // ---- the pull: own rows are not read back, another container's are ----------
  // After a persist the pull used to read every row this container had just
  // written and parse it in the driver in one call (over 300 ms for a 35 MB
  // seller). It now reads a row whole only when it is newer than what this
  // container holds, as UTF-8 byte ranges parsed across turns.
  {
    const HUGE = "https://seller-huge.example";
    // Mostly three-byte characters, so byte-range boundaries fall inside them.
    const mk = (price, fetchedAt) => entry("/huge", { fetchedAt, tools: Array.from({ length: 100_000 }, (_, i) => ({ route: `/api/h${i}`, slug: `h${i}`, name: `名前 ${i} 😀`, description: `${"説明".repeat(40)} "${i}" \\`, price, networks: ["eip155:8453"] })) });
    const gap = async (fn) => {
      let last = performance.now(), lastOurs = oursMs(), worst = 0;
      const iv = setInterval(() => { const now = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(now - last - 2, c - lastOurs)); last = now; lastOurs = c; }, 2);
      try { const out = await fn(); worst = Math.max(worst, Math.min(performance.now() - last - 2, oursMs() - lastOurs)); return { out, worst: Math.round(worst) }; } finally { clearInterval(iv); }
    };
    const stampOf = async (id) => (await sdb.stateQuery(`SELECT updated_at::text AS t FROM ${process.env.STATE_DB_SCHEMA}.records WHERE collection = $1 AND id = $2`, [COLLECTION, id])).rows[0]?.t ?? null;
    m1.__testSeedCache([[HUGE, mk("$0.001", 1700000000100)]]);
    await m1.persistIndexCacheAsync(process.env.INDEX_CACHE_FILE);
    ok((await sdb.records.get(COLLECTION, HUGE))?.tools?.length === 100_000, "the large seller's row is stored");
    const reads0 = m1.__testPullBodyReads();
    const { worst: wOwn } = await gap(() => m1.pullIndexChanges());
    ok(m1.__testPullBodyReads() === reads0, `a pull right after this container's persist reads none of the rows it wrote (read ${m1.__testPullBodyReads() - reads0})`);

    // Another container writes a newer copy: this one reads it, whole and once.
    await sdb.records.put(COLLECTION, HUGE, mk("$0.002", 1700000000200));
    const stored = await sdb.records.get(COLLECTION, HUGE); // the driver's one-call parse
    const t0 = oursMs(); // the same clock as the gaps it bounds
    JSON.parse(JSON.stringify(stored));
    const oneParse = oursMs() - t0;
    const heldBefore = m1._cacheForTests().get(HUGE);
    const reads1 = m1.__testPullBodyReads();
    const { out: folded, worst: wForeign } = await gap(() => m1.pullIndexChanges());
    ok(folded === 1 && m1.__testPullBodyReads() === reads1 + 1, `another container's newer row is read and folded once (folded ${folded}, read ${m1.__testPullBodyReads() - reads1})`);
    const after = m1._cacheForTests().get(HUGE);
    ok(JSON.stringify(after) === JSON.stringify({ ...heldBefore, ...stored }) && after.tools[5].price === "$0.002", "the folded entry is byte-identical to the held entry merged with the row as the driver parses it");
    // The longest turn a sliced pull of this row may take is one slice of
    // the pull, the cache's synchronous funnel over this suite's uncapped
    // 100,000-tool seller and any collector pause inside it: work that scales
    // with the machine. So the bound is the larger of a floor and a multiple
    // of a baseline timed in this process (scripts/lib/ours-clock.js, as
    // scripts/test-route-perf.js bounds its gaps); a bound tied to one
    // reading of a single parse read 63-64 ms against itself here. That the
    // row is read in ranges and parsed across turns is pinned by the range and
    // read counts below, not by this gap.
    const PULL_GAP = machineBound(Number(process.env.LOOP_SLICE_BOUND_MS || 80), 8);
    ok(Math.max(wOwn, wForeign) < PULL_GAP.ms, `neither pull holds the loop past ${PULL_GAP.ms} ms (${PULL_GAP.note}; one-call parse ${Math.round(oneParse)} ms; own ${wOwn} ms, foreign ${wForeign} ms)`);
    // Held as stored: this container's next save leaves the row alone.
    const stamp = await stampOf(HUGE);
    await m1.persistIndexCacheAsync(process.env.INDEX_CACHE_FILE);
    ok(stamp && (await stampOf(HUGE)) === stamp, "the pulled row is held as stored, so the next save does not write it back");

    // The ranges travel as text (the bytea ranges came hex-encoded, twice the
    // bytes), each ending on a character start.
    const chunk = m1.__testPullChunkStats();
    ok(chunk.parts > 1 && chunk.nonText === 0, `the large row was read in ${chunk.parts} ranges, every one a string (${chunk.nonText} not)`);
    // Control: a hold inside the pull's fold longer than the bound reads past
    // it on the same meter, so the bound can still fail. The hold is the
    // cache's replica observer, called synchronously when the fold stores the
    // row another container wrote.
    {
      await sdb.records.put(COLLECTION, HUGE, mk("$0.003", 1700000000300));
      const holdMs = Math.round(PULL_GAP.ms * 1.5);
      m1._setRouterReplicaObserver((kind, op, origin) => { if (kind === "cache" && op === "set" && origin === HUGE) { const until = oursMs() + holdMs; while (oursMs() < until) { /* a synchronous hold */ } } });
      let held;
      try { held = await gap(() => m1.pullIndexChanges()); } finally { m1._setRouterReplicaObserver(null); }
      ok(held.out === 1 && held.worst >= PULL_GAP.ms, `control: a ${holdMs} ms hold inside the pull's fold reads past the ${PULL_GAP.ms} ms bound (read ${held.worst} ms)`);
    }
    {
      // One, two, three and four-byte characters in a cycle, so a range end
      // falls on every offset inside each kind across the part sizes below.
      const MIX = "https://seller-mix.example";
      const cycle = "aé説😀";
      await sdb.records.put(COLLECTION, MIX, entry("/mix", { fetchedAt: 1, tools: [{ route: "/m", name: cycle.repeat(40), description: `${cycle.repeat(7)}"\\` }] }));
      const want = (await sdb.stateQuery(`SELECT body::text AS t FROM ${process.env.STATE_DB_SCHEMA}.records WHERE collection = $1 AND id = $2`, [COLLECTION, MIX])).rows[0].t;
      const bad = [];
      const s0 = m1.__testPullChunkStats();
      for (const size of [4, 5, 6, 7, 8, 9, 10, 13, 64, 1 << 20]) if ((await m1.__testReadRowChunked(MIX, size)) !== want) bad.push(size);
      const s1 = m1.__testPullChunkStats();
      ok(bad.length === 0 && s1.nonText === s0.nonText, `ranges cut back to a character start rebuild the text exactly at every part size (mismatch at ${bad.join(", ") || "none"})`);
      ok((await m1.__testReadRowChunked("https://seller-none.example", 8)) === null, "a row that is gone reads as null");
      await sdb.records.del(COLLECTION, MIX);
    }

    // A removal made on the other container reaches this one on its pull.
    const rm = m2.removeOrigin(HUGE, { note: "test" });
    ok(rm?.removed === true, "the other container removes the origin");
    await waitUntil(async () => { if (!m1._cacheForTests().has(HUGE)) return true; await m1.pullIndexChanges(); return !m1._cacheForTests().has(HUGE); }, { stepMs: 50 });
    ok(!m1._cacheForTests().has(HUGE) && m1.isRemovedOrigin(HUGE), "the pull purges an origin the other container removed, inside the 60 s deadline");
    await sdb.records.del(COLLECTION, HUGE);
    m2._cacheForTests().delete(HUGE);
    ok((await ids()).join() === [A, C].join(), "the large seller's row is removed again before the next boot");
  }

  // ---- the pull: many compressible rows are read in size-bounded statements ----
  // A row's stored size is compressed (index rows 18-22x smaller than as text,
  // a repetitive one 77x), so rows each under the chunked threshold used to
  // come back up to 50 per statement, tens of MB at once. Each statement now
  // returns at most a budget of text, and what it holds back is read next.
  {
    const tool = (i) => ({ route: `/api/v1/tools/category-${i % 40}/endpoint-${i}`, slug: `endpoint-${i}`, name: `Endpoint ${i} lookup`, description: `Returns the current data for item ${i} from the upstream source, with pagination and filters.`, price: "$0.001", networks: ["eip155:8453"] });
    const same = tool(1);
    const many = [];
    for (let k = 0; k < 24; k++) {
      // The first rows read like a real catalogue; the rest repeat one tool,
      // so their stored size understates their text the most (about 67x) and
      // a statement planned from stored sizes would return several MB.
      const tools = k >= 8 ? Array.from({ length: 800 }, (_, i) => ({ ...same, slug: `s${k}`, route: `${same.route}?n=${i}` })) : Array.from({ length: 600 }, (_, i) => tool(i + k * 1000));
      many.push([`https://seller-many-${String(k).padStart(2, "0")}.example`, entry(`/many${k}`, { fetchedAt: 1700000000300 + k, tools })]);
    }
    for (const [o, e] of many) await sdb.records.put(COLLECTION, o, e);
    const sizes = (await sdb.stateQuery(`SELECT pg_column_size(body) AS sz, octet_length(body::text) AS len FROM ${process.env.STATE_DB_SCHEMA}.records WHERE collection = $1 AND id LIKE 'https://seller-many-%'`, [COLLECTION])).rows;
    const totalText = sizes.reduce((n, r) => n + Number(r.len), 0);
    ok(sizes.length === many.length && sizes.every((r) => Number(r.sz) < 262_144 && Number(r.len) < 262_144) && totalText > 3 * 1_048_576,
      `the rows are each under the chunked threshold stored and as text, ${(totalText / 1_048_576).toFixed(1)} MB of text in all (stored ${maxOf(sizes.map((r) => Number(r.sz)))} bytes at most)`);
    const s0 = m1.__testPullBatchStats();
    const reads0 = m1.__testPullBodyReads();
    const folded = await m1.pullIndexChanges();
    const s1 = m1.__testPullBatchStats();
    ok(folded === many.length && m1.__testPullBodyReads() === reads0 + many.length, `every row is folded, each read once (folded ${folded}, read ${m1.__testPullBodyReads() - reads0})`);
    ok(s1.statements - s0.statements >= Math.ceil(totalText / 1_048_576) && s1.maxBytes <= 1_048_576,
      `the rows are split across ${s1.statements - s0.statements} statements of at most 1 MB of text each (largest ${s1.maxBytes} bytes)`);
    let same1 = 0;
    for (const [o] of many) {
      const held = { ...m1._cacheForTests().get(o) };
      delete held.warmStarted;
      if (JSON.stringify(held) === JSON.stringify(await sdb.records.get(COLLECTION, o))) same1++;
    }
    ok(same1 === many.length, `every folded entry equals its row as the driver parses it (${same1}/${many.length})`);
    for (const [o] of many) { await sdb.records.del(COLLECTION, o); m1._cacheForTests().delete(o); }
    ok((await ids()).join() === [A, C].join(), "the compressible rows are removed again before the next boot");
  }

  // ---- boot 3: a fresh instance warm-starts from the rows, in pages ------------
  process.env.INDEX_WARM_START_BATCH = "1"; // one row per page, so the in-progress flag is observable across turns
  const m3 = await import("../src/x402-index.js?boot=3");
  // A row of an origin on the removed list, stored between A and C: the warm
  // start passes it by (the cache refuses to hold it) and goes on to C, where
  // it once threw on the missing entry and never finished.
  const GONE = "https://seller-bb.example";
  ok(m3.removeOrigin(GONE, { note: "test" })?.removed === true, "the fresh instance holds a removal");
  await sdb.records.put(COLLECTION, GONE, entry("/gone"));
  // A row whose every route is offered only on a testnet, stored between A and
  // C: the cache does not hold it either (IndexCache.set), and the warm start
  // once threw on it the same way.
  const TESTNET = "https://seller-bc.example";
  await sdb.records.put(COLLECTION, TESTNET, entry("/sepolia", { tools: [{ route: "/sepolia", price: "$0.001", networks: ["eip155:84532"] }] }));
  let sawTrue = false, done = false;
  const p = m3.warmStartIndexFromStateDb().then((n) => { done = true; return n; });
  (function sample() { if (done) return; if (m3.indexWarmStartInProgress()) sawTrue = true; setImmediate(sample); })();
  const n3 = await p;
  ok(n3 === 2, `a fresh instance warm-starts the 2 rows (got ${n3})`);
  ok(sawTrue === true, "indexWarmStartInProgress() is true while the pages load");
  ok(m3.indexWarmStartInProgress() === false, "indexWarmStartInProgress() is false after the last page");
  const s3 = m3.indexSnapshot(snapArgs).sellers.map((s) => s.origin);
  ok(has(s3, A) && has(s3, C) && !has(s3, B), "the fresh instance serves A and C and not the deleted B");
  ok(!has(s3, GONE) && !m3._cacheForTests().has(GONE), "the removed origin's stored row is not served");
  ok(!has(s3, TESTNET) && !m3._cacheForTests().has(TESTNET), "a stored seller offered only on testnets is not served, and the warm start passes it");
  ok((await sdb.stateStoresReady()) === "ready", "no store is left pending");
} finally {
  await sdb.__dropStateSchema();
  await sdb.closeStateDb();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

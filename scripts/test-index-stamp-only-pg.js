#!/usr/bin/env node
// A crawl cycle over sellers whose documents did not change stores entries
// that differ only in their read stamp (fetchedAt). Such a store marks no
// persist rebuild, no directory rewrite and no serve prewarm; the persist
// writes the stamp alone onto the stored row (src/x402-index.js, "STAMP-ONLY
// STORES"), driven here through the real crawl with stub documents against a
// real Postgres:
//   * control first: with INDEX_STAMP_ONLY=off the same cycle rebuilds and
//     rewrites every origin (the bytes it serializes are printed: "before");
//   * on, the cycle marks 0 origins dirty, leaves 0 directory origins pending
//     and rebuilds 0 rows; it writes one small stamp per origin (bytes printed:
//     "after"), a seller stored in parts included, and the table then holds
//     each origin's current fetchedAt;
//   * a real row change still marks, persists and rebuilds its directory rows;
//   * a fresh process warm-started from the table reads every origin's
//     current fetchedAt (the stamp survives a restart), and /api/index's
//     seller projection reads it too;
//   * a full persist of the same cache leaves the same bodies (the row hash
//     aside);
//   * a stored row another writer changed refuses the stamp, and the origin is
//     rebuilt in full on the next persist.
//   STATE_DATABASE_URL=postgres://... node scripts/test-index-stamp-only-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import "./lib/guard-dns-offline.js"; // the probe's name checks answer from this process
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { requireTestPg } from "./lib/test-pg.js";
import { childJson } from "./lib/child-json.js";
requireTestPg({ label: "test-index-stamp-only-pg" });

process.env.X402_INDEX_CRAWL = "off";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
process.env.X402_PAYWALL_PROBES_PER_CYCLE = "0";
process.env.X402_PAYWALL_SCORING_PER_CYCLE = "0";
process.env.INDEX_LISTINGS_STORE = "pg";
delete process.env.PERSIST_ONLY_CHANGED;
delete process.env.INDEX_STAMP_ONLY;
// Sellers past 50 rows are stored in parts, so the fixture covers a parted header.
process.env.INDEX_PART_TOOLS = "50";
const DIR = mkdtempSync(join(tmpdir(), "index-stamp-only-pg-"));
// No directory for the cache files: production's case (no volume).
process.env.INDEX_CACHE_FILE = join(DIR, "absent", "x402-index-cache.json");
process.env.REMOVED_ORIGINS_FILE = join(DIR, "removed-origins.json");

const sdb = await import("../src/state-db.js");
const idx = await import("../src/x402-index.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;

const logged = [];
const log = console.log;
console.log = (...a) => { const s = String(a[0]); if (s.startsWith("[x402-index] persisted")) logged.push(s); if (!/^\[x402-index\] (live-|persisted|state database|crawl )/.test(s)) log(...a); };
const rebuiltBy = (line) => Number((line || "").match(/for (\d+) of \d+ origins/)?.[1] ?? NaN);

const PAY = "0x000000000000000000000000000000000000dEaD";
const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
const manifest = (o, n, desc = "A thing that does a thing for agents.") => ({ x402Version: 2, name: `Seller ${o.length}`, resources: Array.from({ length: n }, (_, j) => (
  { resource: `${o}/api/t${j}`, method: "GET", description: `${desc} Number ${j}.`, price: "$0.005", accepts }
)) });
const docs = new Map();
let etagN = 0;
idx.__setCrawlFetchForTest(async (url, opts) => {
  const d = docs.get(url);
  if (!d) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422, upstreamStatus: 404 });
  if (opts?.allowNotModified && opts?.validators?.etag === d.etag) return { notModified: true, finalUrl: url, validators: { etag: d.etag } };
  return { html: d.body, finalUrl: url, validators: { etag: d.etag } };
});
idx.__setProbeFetchForTest(async () => new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64") } }));
const serve = (o, n, desc) => docs.set(`${o}/.well-known/x402`, { body: JSON.stringify(manifest(o, n, desc)), etag: `"m${++etagN}"` });

const cache = idx._cacheForTests();
const read = (o) => idx.__crawlSellerForTest(o, { scheduled: true });
const origins = Array.from({ length: 24 }, (_, i) => `https://stamp${i}.example`);
// One seller stored in parts (src/index-parts.js), as every seller past 50 rows is here.
const BIG = "https://stamp-big.example";
const all = [...origins, BIG];
for (const [i, o] of origins.entries()) serve(o, 3 + (i % 5) * 20);
serve(BIG, 400);

const table = async () => {
  const r = await sdb.stateQuery(`SELECT id, body::text AS t FROM ${sdb.stateDbSchema()}.records WHERE collection = 'x402-index' ORDER BY id`);
  return new Map(r.rows.map((x) => [x.id, JSON.parse(x.t)]));
};
const listings = () => idx._listingsStoreForTest();
// The origins a step marks for a directory rewrite, read where the crawl marks
// them: the store's own flush timer (2 s) may write some of them while a slow
// cycle is still reading, so its pending count at the end is not the count marked.
let marked = new Set();
const markedBy = async (step) => {
  const store = listings(), real = store.markDirty;
  marked = new Set();
  store.markDirty = (origin, opts) => { marked.add(origin); return real(origin, opts); };
  try { await step(); } finally { store.markDirty = real; }
  return marked.size;
};
async function cycle() {
  offset += 30 * 60_000;
  for (const o of all) await read(o);
}

try {
  await idx.warmStartIndexFromStateDb();
  ok(idx.configureListingsStore({ excludeOrigin: "https://self.example", warmLoad: false }), "the database-backed directory is on");
  // Reads until a whole cycle stands on derivations it may reuse (the quote
  // probes ask a few routes per read, and a read whose probe wrote a row
  // derives in full once more).
  let settled = false;
  for (let i = 0; i < 40 && !settled; i++) {
    const was = idx.indexStampStats().stores;
    await cycle();
    settled = idx.indexStampStats().stores - was === all.length;
  }
  ok(settled, "the fixture settles: a whole cycle of reads changes no row");
  await idx.persistIndexCacheAsync();
  await listings().flush();
  ok(cache.get(BIG)?.tools?.length === 400, `the large seller is listed whole (${cache.get(BIG)?.tools?.length} rows)`);

  // ---- control: the switch off, a cycle rewrites every origin ----------------
  process.env.INDEX_STAMP_ONLY = "off";
  const lw0 = listings()._statsForTest();
  const markedOff = await markedBy(cycle);
  ok(markedOff === all.length, `control (off): the cycle marks every origin for a directory rewrite (${markedOff})`);
  await idx.persistIndexCacheAsync();
  const before = logged.at(-1);
  ok(rebuiltBy(before) === all.length, `control (off): the persist rebuilds every origin (${before?.match(/for \d+ of \d+/)?.[0]})`);
  await listings().flush();
  const lw1 = listings()._statsForTest();
  const builtOff = (lw1.writes + lw1.skipped + lw1.versionDeferred) - (lw0.writes + lw0.skipped + lw0.versionDeferred);
  ok(builtOff === all.length, `control (off): the directory rebuilt the rows of every origin (${builtOff})`);
  const beforeBytes = idx.indexStampStats().lastRebuiltBytes;
  delete process.env.INDEX_STAMP_ONLY;

  // ---- on: the same cycle stores stamps alone ---------------------------------
  const s0 = idx.indexStampStats();
  const lw2 = listings()._statsForTest();
  const markedOn = await markedBy(cycle);
  const s1 = idx.indexStampStats();
  ok(s1.stores - s0.stores === all.length && s1.pending === all.length, `every store of the cycle is stamp-only (${s1.stores - s0.stores} of ${all.length})`);
  ok(markedOn === 0 && listings().status().pending === 0, `no origin is marked or pending a directory rewrite (${markedOn}, ${listings().status().pending})`);
  await idx.persistIndexCacheAsync();
  const after = logged.at(-1);
  ok(rebuiltBy(after) === 0, `the persist rebuilds no origin (${after?.match(/for \d+ of \d+/)?.[0]})`);
  const s2 = idx.indexStampStats();
  ok(s2.written - s1.written === all.length && s2.pending === 0 && s2.refused === s1.refused && s2.escalated === s1.escalated, `one stamp is written per origin, the parted seller's included (${s2.written - s1.written})`);
  await listings().flush();
  const lw3 = listings()._statsForTest();
  const builtOn = (lw3.writes + lw3.skipped + lw3.versionDeferred) - (lw2.writes + lw2.skipped + lw2.versionDeferred);
  ok(builtOn === 0, `the directory rebuilt no origin's rows (${builtOn})`);
  const afterBytes = s2.bytes - s1.bytes;
  console.log(`# bytes per cycle over ${all.length} unchanged origins: before ${beforeBytes} (rows serialized), after ${afterBytes} (stamps sent)`);
  ok(afterBytes > 0 && afterBytes * 100 < beforeBytes, `the stamps are a small fraction of the rows (${afterBytes} of ${beforeBytes} bytes)`);
  const t1 = await table();
  ok(all.every((o) => t1.get(o)?.fetchedAt === cache.get(o).fetchedAt), "the table holds every origin's current fetchedAt");
  ok(all.every((o) => String(t1.get(o)?.contentHash).startsWith("!")), "each stamped row carries a stamp hash");
  ok(t1.get(BIG)?.parts && t1.get(BIG).fetchedAt === cache.get(BIG).fetchedAt, "the parted seller's header row carries the stamp");

  // A second unchanged cycle: stamped rows are stamped again.
  await cycle();
  await idx.persistIndexCacheAsync();
  const s3 = idx.indexStampStats();
  ok(rebuiltBy(logged.at(-1)) === 0 && s3.written - s2.written === all.length, `a second unchanged cycle stamps again and rebuilds nothing (${s3.written - s2.written} stamps)`);
  const t3 = await table();
  ok(all.every((o) => t3.get(o)?.fetchedAt === cache.get(o).fetchedAt), "the second stamps landed");

  // ---- a real row change still marks, persists and rebuilds --------------------
  const C = origins[1];
  serve(C, 3 + (1 % 5) * 20, "A changed description for this seller.");
  const lw4 = listings()._statsForTest();
  const s4 = idx.indexStampStats();
  const markedC = await markedBy(() => read(C));
  ok(idx.indexStampStats().stores === s4.stores, "control: the changed read is not stamp-only");
  ok(markedC === 1 && marked.has(C), `control: the changed origin is marked for a directory rewrite (${markedC})`);
  await idx.persistIndexCacheAsync();
  ok(rebuiltBy(logged.at(-1)) === 1, `control: the persist rebuilds the changed origin (${logged.at(-1)?.match(/for \d+ of \d+/)?.[0]})`);
  const t2 = await table();
  ok(/changed description/.test(JSON.stringify(t2.get(C)?.tools)) && !String(t2.get(C)?.contentHash).startsWith("!"), "control: the changed rows are in the table under a line hash");
  await listings().flush();
  const lw5 = listings()._statsForTest();
  ok(lw5.writes - lw4.writes === 1, `control: the directory rewrote the changed origin's rows (${lw5.writes - lw4.writes})`);
  // Stamp-only again after the change: stamped on top of the full write.
  await cycle();
  await idx.persistIndexCacheAsync();
  ok(rebuiltBy(logged.at(-1)) === 0 && (await table()).get(C).fetchedAt === cache.get(C).fetchedAt, "the changed origin's next unchanged read is a stamp again");

  // ---- the stamp survives a restart --------------------------------------------
  const child = execFileSync(process.execPath, ["--input-type=module", "-e", `
    process.env.X402_INDEX_CRAWL = "off";
    const idx = await import(${JSON.stringify(new URL("../src/x402-index.js", import.meta.url).href)});
    await idx.warmStartIndexFromStateDb();
    const cache = idx._cacheForTests();
    const out = {};
    for (const o of JSON.parse(process.argv[1])) out[o] = { fetchedAt: cache.get(o)?.fetchedAt ?? null, served: idx.sellerEntry(o)?.fetchedAt ?? null, tools: cache.get(o)?.tools?.length ?? 0 };
    // The boot's first persist over the unchanged table, then over one change.
    const lines = [];
    const log = console.log;
    console.log = (...a) => { lines.push(String(a[0])); };
    await idx.persistIndexCacheAsync();
    const first = { rebuilt: Number(lines.find((l) => l.includes("persisted"))?.match(/for (\\d+) of/)?.[1] ?? -1), written: Number(lines.find((l) => l.includes("origin row(s) written"))?.match(/: (\\d+) origin row/)?.[1] ?? -1), bytes: idx.indexStampStats().lastRebuiltBytes };
    lines.length = 0;
    const e = cache.get(JSON.parse(process.argv[1])[0]);
    cache.set("https://boot-added.example", { ...e, tools: e.tools.map((t) => ({ ...t, seller: "https://boot-added.example" })), fetchedAt: Date.now() });
    await idx.persistIndexCacheAsync();
    const second = { rebuilt: Number(lines.find((l) => l.includes("persisted"))?.match(/for (\\d+) of/)?.[1] ?? -1), written: Number(lines.find((l) => l.includes("origin row(s) written"))?.match(/: (\\d+) origin row/)?.[1] ?? -1) };
    console.log = log;
    out.__boot = { first, second };
    console.log(JSON.stringify(out));
    process.exit(0);
  `, JSON.stringify(all)], { env: { ...process.env }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
  const warm = childJson(child);
  ok(all.every((o) => warm[o]?.fetchedAt === cache.get(o).fetchedAt), "a fresh process warm-started from the table reads every origin's current fetchedAt");
  ok(all.every((o) => warm[o]?.served === cache.get(o).fetchedAt), "its seller entry (what /api/index serves) reads the same stamp");
  ok(warm.__boot?.first?.rebuilt === 0 && warm.__boot.first.written === 0, `the boot's first persist over the unchanged table rebuilds and writes no origin (${JSON.stringify(warm.__boot?.first)})`);
  ok(warm.__boot?.second?.rebuilt === 1 && warm.__boot.second.written === 1, `control: a change after the boot is rebuilt and written alone (${JSON.stringify(warm.__boot?.second)})`);
  ok(warm[BIG]?.tools === 400, `the parted seller assembles whole after its header was stamped (${warm[BIG]?.tools})`);

  // ---- a full persist leaves the same bodies -----------------------------------
  const strip = (m) => new Map([...m].map(([k, v]) => { const { contentHash: _h, ...rest } = v; return [k, rest]; }));
  const b0 = strip(await table());
  process.env.PERSIST_ONLY_CHANGED = "off";
  try { await idx.persistIndexCacheAsync(); } finally { delete process.env.PERSIST_ONLY_CHANGED; }
  ok(/\(all\)/.test(logged.at(-1) || ""), "control: the oracle persist rebuilt every origin");
  const b1 = strip(await table());
  const moved = all.filter((o) => !isDeepStrictEqual(b0.get(o), b1.get(o)));
  ok(moved.length === 0, `a full persist of the same cache leaves the same bodies, the row hash aside (${moved.slice(0, 3).join(", ") || "none moved"})`);

  // ---- a row another writer changed refuses the stamp --------------------------
  const R = origins[5];
  await cycle();
  await sdb.stateQuery(`UPDATE ${sdb.stateDbSchema()}.records SET body = jsonb_set(body, '{contentHash}', '"zzzz-another-writer"') WHERE collection = 'x402-index' AND id = $1`, [R]);
  const s5 = idx.indexStampStats();
  await idx.persistIndexCacheAsync();
  const s6 = idx.indexStampStats();
  ok(s6.refused - s5.refused === 1 && s6.written - s5.written === all.length - 1, `the stamp of a row another writer changed is refused (${s6.refused - s5.refused}), the rest land`);
  const tr = await table();
  ok(tr.get(R)?.contentHash !== "zzzz-another-writer" && !String(tr.get(R)?.contentHash).startsWith("!") && tr.get(R)?.fetchedAt === cache.get(R).fetchedAt, "the refused origin is written in full in the same persist");
  await idx.persistIndexCacheAsync();
  ok(rebuiltBy(logged.at(-1)) === 0, `and nothing is left for the next persist (${logged.at(-1)?.match(/for \d+ of \d+/)?.[0]})`);
} catch (e) {
  fail++;
  console.error(`FAIL - threw: ${e?.stack || e}`);
} finally {
  console.log = log;
  try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`); } catch { /* the schema is the run's own */ }
}
console.log(`test-index-stamp-only-pg: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

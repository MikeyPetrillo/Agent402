#!/usr/bin/env node
// The persist rebuilds only the origins whose stored entry changed since its
// row was written (persistDirty in src/x402-index.js), and the table it leaves
// is the table a full persist leaves, after every kind of write the code makes:
//   - quotes landing on the stored rows in place, with no store after them
//     (a re-price whose store did not run);
//   - a re-price (the quote probes on the stored rows, then the store with a
//     new revision);
//   - a gone route dropped from the stored list in place;
//   - an origin removed from the cache;
//   - a new tool added through the cache;
//   - quotes that land while a persist runs (the persist taken between the
//     probes' start and their answers).
// The oracle is the full persist itself: after each changed-only persist the
// table is read, a full persist (PERSIST_ONLY_CHANGED=off) runs on the same
// cache, and the table must not change. The upsert's own rule decides what
// either persist may write (newer revision, or the same revision and a hash
// that orders after the row's), so the suite counts, as a control, the
// in-place writes a missed mark would leave behind: at least one of them must
// be a copy the full persist would write.
// Each persist after the first rebuilds only the origins those writes touched
// (counted from its log line). A save the database refuses (an upsert of a
// changed origin, the DELETE of an origin that no longer persists) gives its
// marks back, and the next save writes what it could not.
//   STATE_DATABASE_URL=postgres://... node scripts/test-index-persist-changed-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import "./lib/guard-dns-offline.js"; // the probe's name checks answer from this process
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-index-persist-changed-pg" });

process.env.X402_INDEX_CRAWL = "off";
process.env.SELLER_PROBE_DAILY_BUDGET = "off";
delete process.env.PERSIST_ONLY_CHANGED;
const DIR = mkdtempSync(join(tmpdir(), "index-persist-changed-pg-"));
// No directory for the cache files: production's case (no volume), where the
// persist writes the table alone and may keep rows it did not rebuild.
process.env.INDEX_CACHE_FILE = join(DIR, "absent", "x402-index-cache.json");
process.env.REMOVED_ORIGINS_FILE = join(DIR, "removed-origins.json");

const sdb = await import("../src/state-db.js");
const idx = await import("../src/x402-index.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const COLLECTION = "x402-index";
const cache = idx._cacheForTests();
const { persistedHashOf } = idx.__testSlices();

// What the persist logs: "persisted <MB> MB for <built> of <total> origins".
const logged = [];
const log = console.log;
console.log = (...a) => { const s = String(a[0]); if (s.startsWith("[x402-index] persisted")) logged.push(s); if (!/^\[x402-index\] (live-|persisted|state database)/.test(s)) log(...a); };
const rebuiltBy = (line) => Number((line || "").match(/for (\d+) of \d+ origins/)?.[1] ?? NaN);

const table = async () => {
  const r = await sdb.stateQuery(`SELECT id, body::text AS t FROM ${sdb.stateDbSchema()}.records WHERE collection = $1 ORDER BY id`, [COLLECTION]);
  return new Map(r.rows.map((x) => [x.id, x.t]));
};
const storedHash = async (o) => JSON.parse((await table()).get(o) || "{}").contentHash;
async function sameAsFullPersist(label) {
  const before = await table();
  process.env.PERSIST_ONLY_CHANGED = "off";
  try { await idx.persistIndexCacheAsync(); } finally { delete process.env.PERSIST_ONLY_CHANGED; }
  ok(/\(all\)/.test(logged.at(-1) || ""), `${label}: control, the oracle persist rebuilt every origin`);
  const after = await table();
  const moved = [...new Set([...before.keys(), ...after.keys()])].filter((o) => before.get(o) !== after.get(o));
  ok(moved.length === 0, `${label}: a full persist of the same cache changes nothing in the table (${after.size} rows${moved.length ? `; it rewrote ${moved.slice(0, 4).join(", ")}` : ""})`);
}

const accepts = (amount) => [{ scheme: "exact", network: "eip155:8453", amount: String(amount), asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
let quoteAmount = 7000, gate = null;
idx.__setProbeFetchForTest(async (url) => {
  if (gate) await gate.promise;
  return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: String(url) }, accepts: accepts(quoteAmount) })).toString("base64") } });
});

const origins = Array.from({ length: 48 }, (_, i) => `https://persist${i}.example`);
const row = (o, j) => ({ seller: o, method: "GET", route: `/api/t${j}`, slug: `t${j}`, name: `Tool ${j}`, description: `tool ${j} of ${o}`, category: "data", tags: ["data"], price: "$0.01" });
const R = Date.now() - 3_600_000;
idx.__testSeedCache(origins.map((o) => [o, { manifest: { name: o, homepage: o }, tools: [0, 1, 2, 3].map((j) => row(o, j)), fetchedAt: R, error: null, history: [1, 1], source: "manifest" }]));
// Origins by role.
const inPlace = origins.slice(0, 12), [B, C, D, E] = origins.slice(12, 16), during = origins.slice(16, 28);

try {
  await idx.warmStartIndexFromStateDb();
  await idx.persistIndexCacheAsync();
  ok(rebuiltBy(logged.at(-1)) === origins.length, `the first persist rebuilds every origin (${logged.at(-1)?.match(/for \d+ of \d+/)?.[0]})`);
  await sameAsFullPersist("first persist");

  await idx.persistIndexCacheAsync();
  ok(rebuiltBy(logged.at(-1)) === 0, `with nothing written since, the next persist rebuilds nothing (${logged.at(-1)?.match(/for \d+ of \d+/)?.[0]})`);

  // Quotes landing on the stored rows, in place, with no store after them.
  let visible = 0;
  for (const o of inPlace) {
    const before = cache.get(o).tools[0].price, was = await storedHash(o);
    await idx.enrichLiveQuotes(cache.get(o).tools, o, { ignoreBudget: true });
    if (cache.get(o).tools[0].price === before) { ok(false, `the quote landed on ${o}`); continue; }
    if (persistedHashOf(o, cache.get(o)) > was) visible++;
  }
  ok(visible > 0, `control: ${visible} of ${inPlace.length} in-place quote writes are copies the upsert takes at the same revision, so a missed mark is visible`);
  // A re-price: the probes on the stored rows, then a store with a new revision.
  quoteAmount = 9000;
  await idx.enrichLiveQuotes(cache.get(B).tools, B, { ignoreBudget: true });
  cache.set(B, { ...cache.get(B), updatedAt: Date.now() });
  // A gone route dropped from the stored list in place.
  idx.markRouteGone(C, "GET", "/api/t1");
  const beforeC = cache.get(C).tools.length;
  await idx.enrichLiveQuotes(cache.get(C).tools, C, { ignoreBudget: true });
  ok(cache.get(C).tools.length === beforeC - 1, `control: the gone route left the stored list in place (${beforeC} -> ${cache.get(C).tools.length})`);
  // An origin removed; a new tool added through the cache.
  cache.delete(D);
  cache.set(E, { ...cache.get(E), tools: [...cache.get(E).tools, row(E, 9)], fetchedAt: Date.now() });
  await idx.persistIndexCacheAsync();
  const n = rebuiltBy(logged.at(-1));
  ok(n === inPlace.length + 3, `the persist rebuilds only the origins written (${n} of ${cache.size}: ${inPlace.length} in-place quotes, the re-price, the gone route, the new tool)`);
  ok(!(await table()).has(D), "the removed origin's row is gone");
  await sameAsFullPersist("after in-place quotes, a re-price, a gone route, a removal and a new tool");

  // Quotes that land while a persist runs: the persist is taken between the
  // probes' start and their answers.
  quoteAmount = 11000;
  let release; gate = { promise: new Promise((r) => { release = r; }) };
  const landing = during.map((o) => idx.enrichLiveQuotes(cache.get(o).tools, o, { ignoreBudget: true }));
  await new Promise((r) => setTimeout(r, 20));
  await idx.persistIndexCacheAsync();
  ok(rebuiltBy(logged.at(-1)) === 0, "control: the persist beside the probes ran before any of them landed");
  release(); gate = null;
  await Promise.all(landing);
  ok(during.every((o) => /0\.011/.test(String(cache.get(o).tools[0].price))), "control: the quotes landed after the persist that ran beside them");
  await idx.persistIndexCacheAsync();
  ok(rebuiltBy(logged.at(-1)) === during.length, `the next persist rebuilds the origins whose quotes landed (${rebuiltBy(logged.at(-1))})`);
  await sameAsFullPersist("after quotes that landed during a persist");

  // A save that fails gives its marks back. A trigger refuses, once, either
  // the upsert of one changed origin or the DELETE of an origin whose entry
  // no longer persists (its crawl failed with nothing to hold).
  const S = sdb.stateDbSchema();
  await sdb.stateQuery(`CREATE TABLE IF NOT EXISTS ${S}.inject (kind text primary key, id text)`);
  await sdb.stateQuery(`CREATE OR REPLACE FUNCTION ${S}.inj() RETURNS trigger AS $$ BEGIN
     IF TG_OP = 'DELETE' AND EXISTS (SELECT 1 FROM ${S}.inject WHERE kind = 'del') THEN RAISE EXCEPTION 'injected delete failure'; END IF;
     IF TG_OP <> 'DELETE' AND EXISTS (SELECT 1 FROM ${S}.inject WHERE kind = 'up' AND id = NEW.id) THEN RAISE EXCEPTION 'injected upsert failure'; END IF;
     IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await sdb.stateQuery(`CREATE TRIGGER inj BEFORE INSERT OR UPDATE OR DELETE ON ${S}.records FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION ${S}.inj()`);
  const rowOf = async (o) => (await table()).get(o);
  // The refused upsert: Z's new tool is written by the next save.
  const Z = origins[30];
  const zWas = await rowOf(Z);
  cache.set(Z, { ...cache.get(Z), tools: [...cache.get(Z).tools, row(Z, 7)], fetchedAt: Date.now() });
  await sdb.stateQuery(`INSERT INTO ${S}.inject VALUES ('up', $1)`, [Z]);
  const refused = await idx.persistIndexCacheAsync();
  ok(refused === false && (await rowOf(Z)) === zWas, `control: the save with Z's upsert refused failed and Z's row stands (returned ${refused})`);
  await sdb.stateQuery(`DELETE FROM ${S}.inject`);
  await idx.persistIndexCacheAsync();
  ok(/\/api\/t7/.test(await rowOf(Z)), "after a refused upsert the next save writes the origin's change");
  // The failed DELETE: X's entry stops persisting (no tools, a failed crawl).
  const X = origins[31];
  cache.set(X, { ...cache.get(X), tools: [], error: "HTTP 500", fetchedAt: Date.now() });
  await sdb.stateQuery(`INSERT INTO ${S}.inject VALUES ('del', null)`);
  const failed = await idx.persistIndexCacheAsync();
  ok(failed === false && (await table()).has(X), `control: the save with the DELETE refused failed and X's row stands (returned ${failed})`);
  await sdb.stateQuery(`DELETE FROM ${S}.inject`);
  await idx.persistIndexCacheAsync();
  ok(!(await table()).has(X), "after a failed DELETE the next save deletes the row of the origin that no longer persists");
  await sameAsFullPersist("after a refused upsert and a failed delete");
} catch (e) {
  fail++; console.error(`FAIL - ${e?.stack || e}`);
} finally {
  console.log = log;
  try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`); } catch { /* best effort */ }
}
console.log(`test-index-persist-changed-pg: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

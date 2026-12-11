#!/usr/bin/env node
// The decide export streams only what changed since the reader's cursor
// (src/decide/index-export.js, "incremental exports"), and the decide
// service's sync sends and keeps that cursor (services/decide/sync.js):
//   * a request with no cursor (an older reader) gets the whole index, as
//     before, ending with the next cursor;
//   * the current cursor gets only the changed rows: none when nothing
//     changed (and no unchanged outside row is built again), one when one
//     tool's text changed, and the ids of a seller that left as __removed;
//   * the decide index synced by changes equals the index a full export
//     gives, and a full sync still deletes every row it did not stream;
//   * an unknown cursor, a restart, a last full export over a day old and a
//     stream cut before its end each give the whole index (or change nothing).
// Offline: the export handler is driven with a stub response.
process.env.X402_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "0";
process.env.DECIDE_INTERNAL_TOKEN = "t".repeat(32);
delete process.env.STATE_DATABASE_URL;
delete process.env.REDIS_URL;
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const DIR = mkdtempSync(join(tmpdir(), "decide-export-changes-"));
process.env.INDEX_CACHE_FILE = join(DIR, "x402-index-cache.json");
process.env.CRAWL_CYCLE_FILE = join(DIR, "crawl-cycle.json");

const idx = await import("../src/x402-index.js");
const ex = await import("../src/decide/index-export.js");
const { syncIndex } = await import("../services/decide/sync.js");
const heavy = await import("../src/heavy-turns.js");
const { existsSync } = await import("node:fs");
const { ToolIndex } = await import("../services/decide/tool-index.js");
const { MemoryToolStore } = await import("../services/decide/tool-store.js");
idx.loadRemovedOrigins?.();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const PAY = "0x000000000000000000000000000000000000dEaD";
const sellerOf = (s, desc = "Returns a value.") => {
  const origin = `https://changes-${s}.example`;
  const tools = Array.from({ length: 50 }, (_, i) => ({ seller: origin, method: "POST", route: `/api/t${i}`, slug: `t${i}`, name: `Tool ${i}`, description: i === 3 ? desc : "Returns a value.", category: "data", tags: [], price: 0.002, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": PAY } }));
  return [origin, { manifest: { name: `Seller ${s}`, homepage: origin }, tools, fetchedAt: Date.now(), error: null, history: [1, 1, 1] }];
};
idx.__testSeedCache(Array.from({ length: 6 }, (_, s) => sellerOf(s)));
const catalog = { "POST /api/hash": { slug: "hash", route: "POST /api/hash", price: "$0.001", description: "hash text", discovery: { bodyType: "json", inputSchema: { properties: { text: { type: "string" } } } }, handler: async () => ({}) } };
let verdicts = 0;
const handler = ex.decideIndexExportHandler({ getCatalog: () => catalog, baseUrl: "https://agent402.tools", getNetworks: () => [], getReadiness: () => ({ ready: true }), remoteExecutable: () => { verdicts++; return true; }, heavyWaitMs: 400 });

async function pull(since, { cutAfter = Infinity } = {}) {
  const chunks = [];
  let destroyed = false;
  const res = { headersSent: false, get destroyed() { return destroyed; }, status(c) { if (c === 503) res.code503 = true; return res; }, set(h, v) { if (h === "Retry-After") res.retryAfter = v; return res; }, json(b) { chunks.push(JSON.stringify(b)); return res; },
    write(c) { if (chunks.length >= cutAfter) { destroyed = true; return false; } chunks.push(c); return true; }, end(c) { if (c) chunks.push(c); return res; }, on() { return res; }, once(ev, fn) { if (destroyed) fn(); return res; }, off() { return res; }, destroy() { destroyed = true; } };
  const req = { headers: { host: "agent402.railway.internal", authorization: "Bearer " + "t".repeat(32) }, query: since == null ? {} : { since } };
  await handler(req, res);
  if (res.code503) return { status: 503, lines: [], rows: [], outside: [], removed: [], end: null, body: "" };
  const lines = chunks.join("").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { lines, end: lines.find((l) => l.__end) || null, rows: lines.filter((l) => typeof l.id === "string"), outside: lines.filter((l) => typeof l.id === "string" && l.firstParty === false), removed: lines.filter((l) => Array.isArray(l.__removed)).flatMap((l) => l.__removed), body: chunks.join("") };
}
// The decide service's view, synced through the real syncIndex.
const index = new ToolIndex(), store = new MemoryToolStore();
let cursor = null;
const sync = async () => {
  let got = null;
  const r = await syncIndex({ index, store, cursor, embed: async (t) => t.map(() => new Array(8).fill(0.1)), source: async (c) => { got = await pull(c); return got.body; } });
  cursor = r.complete ? r.cursor : null;
  return { r, got };
};
const fullIds = async () => (await pull(null)).rows.map((r) => r.id).sort().join();
const indexIds = () => [...index.rows.keys()].sort().join();

// ---- an older reader: no cursor, the whole index ----------------------------
const old = await pull(null);
ok(old.end?.mode === "full" && old.rows.length === 1 + 6 * 50 && old.end.rows === old.rows.length && typeof old.end.cursor === "string", `a request with no cursor streams the whole index (${old.rows.length} rows) and names the next cursor`);

// ---- the new reader: full first, then changes --------------------------------
const s1 = await sync();
ok(s1.r.mode === "full" && s1.r.complete && index.size === 301, `the first sync (no cursor yet) is the whole index (${index.size} rows)`);
const v0 = verdicts, b0 = ex._outsideRowsBuiltForTest();
const s2 = await sync();
ok(ex._outsideRowsBuiltForTest() - b0 === 0, `no unchanged outside row is built again (${ex._outsideRowsBuiltForTest() - b0} built)`);
ok(s2.r.mode === "changes" && s2.got.outside.length === 0 && s2.r.removed === 0 && index.size === 301, `with its cursor and nothing changed, the export streams no outside row (${s2.got.outside.length})`);
// Our own rows carry the export's time as their live proof, so each export
// streams them, as every sync read them before.
ok(s2.got.rows.length === 1 && s2.got.rows[0].firstParty === true, `control: our own row is streamed with its new live time (${s2.got.rows.length})`);
ok(verdicts - v0 === 300, `control: every outside row still reads the router's verdict (${verdicts - v0})`);
// One tool's text changes (a new crawl entry for its seller).
idx.__testSeedCache([sellerOf(2, "Returns a changed value.")]);
const b1 = ex._outsideRowsBuiltForTest();
const s3 = await sync();
// The store kept its 49 equal rows (and their decorated copies): only the changed one is built.
ok(ex._outsideRowsBuiltForTest() - b1 === 1, `control: the changed row is built again, its 49 kept neighbors are not (${ex._outsideRowsBuiltForTest() - b1})`);
ok(s3.r.mode === "changes" && s3.got.outside.length === 1 && /changed value/.test(s3.got.outside[0].description), `one changed tool streams one outside row (${s3.got.outside.length})`);
// A seller leaves the index.
idx._cacheForTests().delete("https://changes-4.example");
const s4 = await sync();
ok(s4.r.mode === "changes" && s4.got.outside.length === 0 && s4.got.removed.length === 50 && s4.r.removed === 50 && index.size === 251, `a seller that left is named in __removed and its rows leave the decide index (${s4.got.removed.length} ids, ${index.size} rows)`);
ok(indexIds() === await fullIds(), "the index synced by changes holds exactly the rows a full export streams");
// The full pull above (an older reader) moved the cursor: the next sync is whole.
const s5 = await sync();
ok(s5.r.mode === "full" && index.size === 251, "after another reader's full export, the cursor is unknown and the sync is whole");
const s6 = await sync();
ok(s6.r.mode === "changes" && s6.got.outside.length === 0, "and the one after it is changes again");

// ---- what forces a whole export ----------------------------------------------
ok((await pull("not-a-cursor")).end?.mode === "full", "an unknown cursor gets the whole index");
await sync(); // the cursor the test holds is stale after that pull
await sync();
ex.__resetExportStateForTest({ fullAgeMs: ex.FULL_EXPORT_EVERY_MS + 1 });
const s7 = await sync();
ok(s7.r.mode === "full", "a last full export over a day old: the next is whole");
ex.__resetExportStateForTest();
const s8 = await sync();
ok(s8.r.mode === "full" && index.size === 251, "a restart (no held digests): the next export is whole");
// A full stream deletes what it did not stream.
index.upsert({ ...index.rows.get([...index.rows.keys()][0]), id: "stray-row", contentHash: "x" });
const s9 = await sync();
ok(s9.r.mode === "changes" && index.rows.has("stray-row"), "control: a changes stream never deletes a row it does not name");
ex.__resetExportStateForTest();
await sync();
ok(!index.rows.has("stray-row") && index.size === 251, "a whole stream deletes every row it did not stream");

// ---- a cut stream changes nothing ---------------------------------------------
await sync();
idx.__testSeedCache([sellerOf(1, "Another change.")]);
const cut = await pull(cursor, { cutAfter: 0 });
ok(!cut.end, "a stream cut before its end has no end line");
const s10 = await sync();
ok(s10.r.mode === "changes" && s10.got.outside.length === 1 && /Another change/.test(s10.got.outside[0].description), "the cut stream moved nothing: the next export with the same cursor still carries the change");

// ---- the export and the crawl's persist take turns (src/heavy-turns.js) ----
{
  const release = heavy.beginHeavy("index-persist");
  const t0 = Date.now();
  const refused = await pull(cursor);
  ok(refused.status === 503 && Date.now() - t0 >= 350, `an export asked for while a persist runs waits its bound, then answers 503 (${Date.now() - t0} ms)`);
  setTimeout(release, 150);
  const waited = await pull(cursor);
  ok(waited.end?.__end === true, "an export whose wait sees the persist end streams as usual");
  ok(heavy.heavyOthers("index-persist").length === 0, "the export's own mark is gone once it ends");
  // A persist that comes due while an export runs waits for it.
  const releaseExport = heavy.beginHeavy("decide-export");
  const file = process.env.INDEX_CACHE_FILE;
  let done = false;
  const persist = idx.persistIndexCacheAsync().then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 600));
  ok(!done && !existsSync(file) && idx.indexPersistRunning(), "a persist waits while the export runs and writes nothing yet");
  releaseExport();
  await persist;
  ok(existsSync(file) && !idx.indexPersistRunning(), "and writes once the export has ended");
}

console.log(`test-decide-export-changes: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

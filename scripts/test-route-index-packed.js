#!/usr/bin/env node
// The route index's packed postings (src/x402-index.js PostingList: row ids in
// a Uint32Array, mapped back through the generation's row table) answer every
// query exactly as the reference lists of row objects did.
//
//   1. A corpus of 1,788 answers on the production-sized fixture (single
//      words, pairs, prefixes, stopwords, empty and unknown queries; three
//      include/top settings, the sliced form; after the warm start, three
//      crawl cycles each followed by a compaction, a query part way through a
//      drain, a deleted seller and a full rebuild; and the postings audit) is
//      read as digests and compared with scripts/data/route-index-golden.json,
//      captured from the build before the postings were packed.
//   2. A freed row id is not handed out while a query that started before the
//      free still runs: a query stopped after it read its view, a crawl that
//      replaces a third of the rows, a compaction that frees their ids and a
//      second crawl that would take them, then the query runs on and gives the
//      answer the reference lists gave in the same run (its digest in the
//      golden file; the rows the compaction removed are gone for it either
//      way). After it ends, the held ids are reused, so the row table does not
//      grow cycle on cycle.
// Offline.
import "./lib/offline-stores.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
process.env.X402_INDEX_CRAWL = "off";
const x = await import("../src/x402-index.js");
const { waitUntil } = await import("./lib/wait-until.js");
const { buildRoutePerfFixture, GOLDEN_QUERIES } = await import("./lib/route-perf-fixture.js");
const cache = x._cacheForTests();
// The golden digests cover whole answers. Two disclosures in `neutrality` have
// been corrected since the capture (2.29.22), and they are fixed text, not
// something the postings decide: each is read back as it was then.
const asCaptured = (r) => (r?.neutrality ? { ...r, neutrality: { ...r.neutrality, sellerKeyedScoring: false, hostAdvantages: r.neutrality.hostAdvantages.slice(0, 1) } } : r);
const { ctx } = buildRoutePerfFixture({ cache: { set: (o, e) => cache.set(o, { ...e, fetchedAt: 1, history: [1] }) } });
const settle = async () => {
  await x._internSettledForTests(); await x.servePrewarmIdle();
  await waitUntil(() => { const s = x._routeIndexStatsForTest(); return !s.pending && !s.partial && !s.rebuilding && !x.indexMemoryFigures({ sampleBytes: true }).routeIndex.shadowBuilding; });
};

// --- 1. the corpus against the golden digests
{
  const golden = JSON.parse(readFileSync(new URL("./data/route-index-golden.json", import.meta.url), "utf8")).digests;
  const H = ["json", "csv", "convert", "ip", "geolocation", "address", "lookup", "chat", "weather", "forecast", "price", "token", "swap", "pdf", "extract", "text", "search", "web", "dns", "email", "fx", "rate", "wallet", "balance", "qr", "time", "cron", "uuid", "regex", "markdown", "html", "geo", "map", "route", "api", "data", "get", "list", "agent", "x402", "usdc", "base", "chain"];
  const Q = [...GOLDEN_QUERIES, ...H, ...H.slice(0, 20).map((w, i) => `${w} ${H[(i * 7 + 3) % H.length]}`), "to", "the and for", "js", "we", "geolocat", "conv", "w1x", "wzzx", "w12x weather", "ip to json", "web search news", "quokkas", "", "a", "1", "x402 usdc base chain"];
  const out = {};
  const dig = (v) => createHash("sha256").update(JSON.stringify(asCaptured(v))).digest("hex").slice(0, 16);
  const run = async (phase) => {
    for (const q of Q) {
      for (const [inc, top] of [["external", 10], ["all", 25], ["external", 200]]) out[`${phase}|${inc}|${top}|${q}`] = dig(x.routeQuery({ query: q, top, include: inc, ...ctx }));
      out[`${phase}|async|${q}`] = dig(await x.routeQueryAsyncInThread({ query: q, top: 20, include: "all", ...ctx }));
    }
    out[`${phase}|audit`] = dig((({ refs, duplicates, staleRefs, homeless, missing, liveRows, tokens }) => ({ refs, duplicates, staleRefs, homeless, missing, liveRows, tokens }))(x._routeIndexAuditForTest()));
  };
  x.warmRouteIndex(); await settle();
  await run("warm");
  for (let cyc = 1; cyc <= 3; cyc++) {
    let i = 0;
    for (const [o, v] of [...cache]) { const k = i++; if (k % 3 !== cyc % 3) continue; cache.set(o, { ...v, fetchedAt: 2, tools: v.tools.map((t, j) => (j % 2 ? { ...t, description: `${t.description} c${cyc} fresh${j % 5}` } : { ...t })) }); }
    out[`cycle${cyc}|mid`] = dig(x.routeQuery({ query: "weather forecast", top: 10, include: "external", ...ctx, drainBacklog: false }));
    await settle();
    x._routeIndexStartShadowForTest(); await settle();
    await run(`cycle${cyc}`);
  }
  cache.delete("https://seller5.example"); await settle(); x.warmRouteIndex(); await settle();
  await run("deleted");
  const keys = Object.keys(golden);
  const differ = keys.filter((k) => out[k] !== golden[k]);
  const extra = Object.keys(out).filter((k) => !(k in golden));
  ok(keys.length === 1788 && differ.length === 0 && extra.length === 0, `every answer of the corpus is the one the reference lists gave (${keys.length - differ.length} of ${keys.length} equal${differ.length ? `; first differing: ${differ.slice(0, 5).join(" ; ")}` : ""})`);
  const ids = x._rowIdStatsForTest();
  ok(ids.table > 100_000 && ids.active === 0, `the row table holds the posted rows (${JSON.stringify(ids)})`);
}

// --- 2. a freed id waits for the queries that started before it
{
  const golden = JSON.parse(readFileSync(new URL("./data/route-index-golden.json", import.meta.url), "utf8"));
  const args = { query: "weather forecast", top: 10, include: "external", ...ctx };
  const run = x._routeQueryStepsForTest(args);
  const v0 = run.views();
  let r = run.steps.next();
  while (!r.done && run.views() === v0) r = run.steps.next();
  const before = x._rowIdStatsForTest();
  // A third of the rows replaced with new text, a compaction that frees their
  // ids, then a second crawl whose new rows would take them.
  let i = 0;
  for (const [o, v] of [...cache]) { if (i++ % 3) continue; cache.set(o, { ...v, fetchedAt: 3, tools: v.tools.map((t) => ({ ...t, description: `${t.description} weather forecast moved` })) }); }
  await settle(); x._routeIndexStartShadowForTest(); await settle();
  const held = x._rowIdStatsForTest();
  i = 0;
  for (const [o, v] of [...cache]) { if (i++ % 3 !== 1) continue; cache.set(o, { ...v, fetchedAt: 4, tools: v.tools.map((t) => ({ ...t, name: `${t.name} weather again` })) }); }
  await settle();
  const during = x._rowIdStatsForTest();
  while (!r.done) r = run.steps.next();
  ok(held.held > 10_000 && during.held >= held.held && during.table > before.table, `while the query runs the freed ids are held, not reused (held ${held.held}, then ${during.held}; table ${before.table} -> ${during.table})`);
  const got = r.done ? createHash("sha256").update(JSON.stringify(asCaptured(r.value))).digest("hex").slice(0, 16) : null;
  ok(r.done && r.value.results.length === 10 && got === golden.heldQuery, `the query that read its view before the crawls gives the reference lists' answer (${got} vs ${golden.heldQuery}; ${r.value?.results?.length} results)`);
  // With no query running the held ids are reused: another crawl and
  // compaction leaves the row table where it was.
  const t0 = x._rowIdStatsForTest().table;
  for (let c = 0; c < 2; c++) {
    let k = 0;
    for (const [o, v] of [...cache]) { if (k++ % 3 !== 2) continue; cache.set(o, { ...v, fetchedAt: 5 + c, tools: v.tools.map((t) => ({ ...t, description: `${t.description} round ${c}` })) }); }
    await settle(); x._routeIndexStartShadowForTest(); await settle();
  }
  const after = x._rowIdStatsForTest();
  ok(after.table <= t0 && after.active === 0, `after the query ends the held ids are reused: the row table stays at ${t0} over two more crawls (${JSON.stringify(after)})`);
}

console.log(`\ntest-route-index-packed: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

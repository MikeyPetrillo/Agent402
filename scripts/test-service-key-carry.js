#!/usr/bin/env node
// A seller's service key is carried across stores while the fields it is
// built from are unchanged, and built afresh the moment any of them changes,
// a row re-priced in place included.
//
// Every crawl store is a new entry object, and the service key (payees plus
// every row's sellable contract, src/x402-index.js exactServiceKeySteps) was
// built again for each, every cycle: about 150 MB of short-lived text a cycle
// on the production-sized fixture. It is now kept per origin beside a digest
// of exactly the fields it reads. Over several cycles of stores, with rows
// re-priced in place, re-networked, re-paid and with a payee changed between
// them, every entry's key (primed by the route index drain) must equal the key
// built afresh from its rows, character for character; unchanged entries take
// the kept key; and a changed entry's key differs from the one it replaced.
// Mutation-checked: the digest check taken out (the kept key always reused)
// and the price left out of the digest each fail it. Offline.
import "./lib/offline-stores.js";
import assert from "node:assert/strict";

process.env.X402_INDEX_CRAWL = "off";
process.env.MPP_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "0";
process.env.INDEX_INJECTION_OFFLOAD = "off";
let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const idx = await import("../src/x402-index.js");
const { buildRoutePerfFixture } = await import("./lib/route-perf-fixture.js");
const cache = idx._cacheForTests();
const SELLERS = 300;
const base = new Map();
buildRoutePerfFixture({ sellers: SELLERS, toolsTarget: SELLERS * 20, cache: { set: (o, e) => base.set(o, e.tools) } });
const origins = [...base.keys()];
const settle = async () => { for (;;) { const s = idx._routeIndexStatsForTest(); if (!s.pending && !s.partial) return; await new Promise((r) => setImmediate(r)); } };
const store = (o, tools) => cache.set(o, { manifest: { name: o, homepage: o }, tools, fetchedAt: Date.now(), error: null, history: [1, 1, 1] });

for (const o of origins) store(o, base.get(o));
await settle();
let prevKey = new Map(origins.map((o) => [o, idx._memoizedServiceKeyForTest(cache.get(o))]));
ok(origins.every((o) => typeof prevKey.get(o) === "string"), "control: every entry's key was primed by the drain");

const changes = [
  // In place, on the stored row objects themselves, then stored again (the re-price path).
  { name: "re-priced in place", apply: (rows) => { rows[3].price = Math.round(rows[3].price * 1000 + 7) / 1000; return rows; } },
  { name: "a network added in place", apply: (rows) => { rows[1].networks = [...rows[1].networks, "eip155:137"]; return rows; } },
  { name: "marked free in place", apply: (rows) => { rows[0].paid = false; return rows; } },
  { name: "a payee changed", apply: (rows) => rows.map((t, i) => (i === 2 ? { ...t, payToByNetwork: { "eip155:8453": `0x${"f".repeat(40)}` } } : t)) },
  { name: "a route renamed", apply: (rows) => rows.map((t, i) => (i === 4 ? { ...t, route: `${t.route}-v2` } : t)) },
];
const stats0 = idx._serviceKeyCarryStatsForTest();
let mismatched = 0, changedSame = 0, unchangedMoved = 0, changedCount = 0, sameList = 0;
for (let cycle = 0; cycle < 5; cycle++) {
  const changedNow = new Set();
  for (let k = 0; k < origins.length; k++) {
    const o = origins[k];
    const was = cache.get(o).tools;
    if (k % 7 === cycle) {
      const ch = changes[(k + cycle) % changes.length];
      store(o, ch.apply(was));
      changedNow.add(o);
    } else {
      // A re-read whose rows are unchanged: the stored list again (a
      // crawl's unchanged read), or new row objects with the same fields.
      if (k % 2) sameList++;
      store(o, k % 2 ? was : was.map((t) => ({ ...t })));
    }
  }
  await settle();
  for (const o of origins) {
    const v = cache.get(o);
    const key = idx._memoizedServiceKeyForTest(v);
    const fresh = idx._freshServiceKeyForTest({ tools: v.tools });
    if (key !== fresh) mismatched++;
    if (changedNow.has(o)) { changedCount++; if (key === prevKey.get(o)) changedSame++; }
    else if (key !== prevKey.get(o)) unchangedMoved++;
    prevKey.set(o, key);
  }
}
const stats = idx._serviceKeyCarryStatsForTest();
const carried = stats.carried - stats0.carried, built = stats.built - stats0.built;
ok(mismatched === 0, `every entry's key equals the key built afresh from its rows, over five cycles of stores (${mismatched} differ)`);
ok(changedCount > 150 && changedSame === 0, `control: each of the ${changedCount} entries whose fields changed (re-priced in place among them) took a new key (${changedSame} kept the old one)`);
ok(unchangedMoved === 0, `an entry re-read with the same fields keeps its key (${unchangedMoved} moved)`);
ok(carried >= sameList && built === changedCount, `an unchanged entry takes the kept key and only a changed one is built: ${carried} carried (${sameList} stores of the same list), ${built} built for ${changedCount} changed entries`);
// A delete forgets the kept key.
const gone = origins[0];
cache.delete(gone);
ok(idx._serviceKeyCarryStatsForTest().origins === origins.length - 1, "a deleted origin's kept key is dropped");
console.log(`test-service-key-carry: ${n} passed`);
process.exit(0);

#!/usr/bin/env node
// The directory's sliced flatten (flattenedThirdPartyToolsAsync,
// src/x402-index.js) reads each origin's entry when its walk reaches it, so a
// store while the walk runs is walked in its stored form and each row is
// screened for serving once. A walk over a copy of the entries taken when it
// began screened every replaced row it had not reached, and the next build
// screened the stored rows again: about two screens a row over a crawl
// cycle's all-new rows (each screen is memoized on its crawled row).
// This suite stores all-new rows in the first yield of a walk, then builds
// again, and pins:
//   1. the walk and the next build together screen each stored row once, plus
//      only the replaced rows the walk had reached in its first slice (and the
//      rest of the seller it was inside);
//   2. the walk's rows past its first slice are the stored ones;
//   3. controls: a build over unchanged rows screens none, and one row changed
//      in place is screened again, alone; an origin removed during a walk is
//      not listed by it.
// Mutation-checked: the walk put back on a copy of the entries fails (1)
// and (2). Offline.
import "./lib/offline-stores.js";
import assert from "node:assert/strict";

process.env.X402_INDEX_CRAWL = "off";
process.env.MPP_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "0";
process.env.INDEX_INJECTION_OFFLOAD = "off";
let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const idx = await import("../src/x402-index.js");
const cache = idx._cacheForTests();

// Over the inline bound (20,000 rows), so the directory is built by the
// sliced walk; under the serve prewarm's 64 rows a seller, so only the
// directory screens rows here.
const SELLERS = 750, PER = 32, ROWS = SELLERS * PER;
const origins = Array.from({ length: SELLERS }, (_, i) => `https://seller${i}.example`);
const storeAll = (tag) => {
  for (const o of origins) {
    cache.set(o, {
      manifest: { name: `Seller ${o.slice(8, 20)}` },
      tools: Array.from({ length: PER }, (_, j) => ({ method: "POST", route: `/v1/t${j}`, name: `tool ${j}`, description: `Converts csv to json for row ${j} of this seller. ${tag}`, price: "$0.01", networks: ["eip155:8453"] })),
      fetchedAt: Date.now(), error: null, history: [1, 1, 1],
    });
  }
};
const settle = async () => { await idx._internSettledForTests(); await idx.servePrewarmIdle(); await idx._routeIndexSettledForTest(); await idx._indexRowsSettledForTest(); };
const runs = () => idx._serveScreenRunsForTest();
// One sliced build from a cold directory (the categories reader awaits the
// sliced walk there); the rows it built.
const build = async () => { idx._resetFlatCacheForTest(); await idx.indexedToolCategoriesAsync(""); return idx._flatRowsForTest(); };
const tagOf = (row) => String(row.sellerProvided?.description || row.description || "").split(" ").pop();

storeAll("a"); await settle();
await build(); await settle();
{
  const r0 = runs();
  const rows = await build(); await settle();
  ok(rows.length >= ROWS && runs() === r0, `control: a build over unchanged rows screens none (${runs() - r0} screens for ${rows.length} rows)`);
}

// 1 and 2: all-new rows stored, then all-new again in the walk's first yield.
storeAll("b"); await settle();
let firstSliceRows = 0, stepsSeen = 0, replaced = false;
idx.__setFlattenSliceObserverForTest((edge) => {
  if (edge === "step") stepsSeen++;
  if (edge === "end" && !replaced) { replaced = true; firstSliceRows = stepsSeen; storeAll("c"); }
});
const r0 = runs();
const walked = await build();
idx.__setFlattenSliceObserverForTest(null);
await settle();
const next = await build(); await settle();
const screens = runs() - r0;
ok(replaced && firstSliceRows > 0 && firstSliceRows < ROWS / 4, `control: the walk yielded inside the directory and the rows were replaced there (${firstSliceRows} steps before the store)`);
// The screen count also holds each stored entry's seller name (one a seller),
// and the seller the walk was inside at the store is walked to its end as it
// was read (one copy of an entry per walk).
const most = ROWS + SELLERS + firstSliceRows + PER;
ok(screens <= most, `a walk with a store in it and the next build screen each stored row once (${screens} screens for ${ROWS} rows and ${SELLERS} seller names; at most ${most}: the walk read the replaced rows only in its first ${firstSliceRows} steps and the seller it was inside)`);
ok(screens >= ROWS, `control: every stored row was screened (${screens} screens for ${ROWS} rows)`);
const cWalked = walked.filter((r) => tagOf(r) === "c").length;
ok(cWalked >= ROWS - firstSliceRows - PER, `the walk served the stored rows past its first slice (${cWalked} of ${walked.length} rows carry the stored text)`);
ok(next.filter((r) => tagOf(r) === "c").length >= ROWS, "control: the next build serves every stored row");

// 3. One row changed in place is screened again, alone.
{
  const t = cache.get(origins[3]).tools[5];
  t.description = `${t.description} changed`;
  const r1 = runs();
  await build(); await settle();
  ok(runs() - r1 === 1, `a row changed in place is screened again, and only it (${runs() - r1} screens)`);
}
// 3. An origin removed during a walk is not listed by that walk.
{
  const gone = origins[SELLERS - 1];
  let done = false;
  idx.__setFlattenSliceObserverForTest((edge) => { if (edge === "end" && !done) { done = true; cache.delete(gone); } });
  const rows = await build();
  idx.__setFlattenSliceObserverForTest(null);
  await settle();
  ok(done && !rows.some((r) => r.seller === gone) && rows.length >= ROWS - PER, `an origin removed during a walk is not listed by it (${rows.length} rows)`);
}
console.log(`test-flatten-current-entry: ${n} passed`);
process.exit(0);

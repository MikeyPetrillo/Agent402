// Offline unit test for aggregateEcosystemSupply — specifically the per-seller
// tool-count cap that stops one giant auto-generated catalogue (e.g. a single
// 10k-tool seller) from dominating a category's `tools` figure. Verifies the
// true uncapped total is still reported, distinct-seller counts are honest, and
// the cap is applied per seller per category. No network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/uncapped-sellers.js"; // every seeded tool is kept: the large sellers here are the point
import assert from "node:assert";
import { aggregateEcosystemSupply, ecosystemMarket, __testSeedCache, __setMarketMemoTtl } from "../src/x402-index.js";
import { oursMs } from "./lib/ours-clock.js";

const mkTools = (n, over) => Array.from({ length: n }, () => ({ ...over }));

// One giant seller with 10,000 uncategorizable tools, plus a handful of small,
// honest sellers offering real categories.
const entries = [
  { tools: mkTools(10000, { name: "widget", description: "", route: "/x", slug: "x" }) }, // all "other"
  { tools: mkTools(5, { name: "bitcoin price", route: "/v1/crypto/btc" }) },              // crypto x5
  { tools: mkTools(8, { name: "forex rate", route: "/v1/fx/eur" }) },                     // finance x8
  { tools: mkTools(3, { name: "web search", route: "/search" }) },                        // search x3
  { error: "boom", tools: [] },                                                           // skipped
];

const r = aggregateEcosystemSupply(entries, { limit: 12, capPerSeller: 50 });

// True, uncapped total is preserved (nothing hidden): 10000+5+8+3 = 10016.
assert.strictEqual(r.tools, 10016, `toolsIndexed should be true total, got ${r.tools}`);
assert.strictEqual(r.sellers, 4, `4 non-error sellers, got ${r.sellers}`);
assert.strictEqual(r.toolsCapPerSeller, 50, "cap echoed for transparency");

const byCat = Object.fromEntries(r.categories.map((c) => [c.category, c]));

// The 10k-tool seller contributes only the cap (50) to "other", NOT 10000.
assert.strictEqual(byCat.other.tools, 50, `other tools should be capped to 50, got ${byCat.other.tools}`);
assert.strictEqual(byCat.other.sellersOffering, 1, "one seller offers 'other'");

// Small honest sellers are under the cap, so their counts are untouched.
assert.strictEqual(byCat.crypto.tools, 5, `crypto uncapped, got ${byCat.crypto.tools}`);
assert.strictEqual(byCat.finance.tools, 8, `finance uncapped, got ${byCat.finance.tools}`);
assert.strictEqual(byCat.search.tools, 3, `search uncapped, got ${byCat.search.tools}`);

// The whole point: a 10k-tool catalogue's contribution collapsed from 10000 to
// the cap (50) — a 200x reduction — so it can no longer swamp the tools column.
assert.ok(byCat.other.tools < 10000 / 100, "capped other must be a fraction of the raw 10k");

// A seller whose single category exceeds the cap is clamped exactly at the cap.
const big = aggregateEcosystemSupply([{ tools: mkTools(200, { name: "bitcoin", route: "/crypto/btc" }) }], { capPerSeller: 50 });
assert.strictEqual(big.categories[0].category, "crypto");
assert.strictEqual(big.categories[0].tools, 50, "200 same-category tools clamp to 50");
assert.strictEqual(big.tools, 200, "but true total stays 200");

console.log("ecosystem-supply cap: all assertions passed");

// ecosystemMarket is memoized: the same picture comes back without a second
// walk while fresh; past the TTL the stale picture is served and a background
// rebuild replaces it with the same figures a fresh pass gives. The first build
// never holds the event loop: it yields between slices, and callers share it.
// Stored, a list holds one row per operation, so each tool here has a route of its own.
__testSeedCache(entries.map((e, i) => [`https://seller-${i}.example`, { ...e, tools: e.tools.map((t, n) => ({ ...t, route: `${t.route}/${n}` })) }]));
// One giant catalogue (heavier than one slice) so the build must yield inside it.
// Unmatched text walks every rule, the slow path, so this build spans many slices.
const giant = { tools: Array.from({ length: 100000 }, (_, i) => ({ name: `zz thing ${i}`, description: "a generic utility that does assorted tasks for users and agents with some long description text here", route: `/v1/x/${i}` })) };
__testSeedCache([["https://giant.example", giant]]);
__setMarketMemoTtl(60_000);
let ticks = 0, maxGap = 0, last = oursMs();
const timer = setInterval(() => { const now = oursMs(); maxGap = Math.max(maxGap, now - last); last = now; ticks++; }, 1);
const pA = ecosystemMarket({ limit: 12 });
const pB = ecosystemMarket({ limit: 12 });
assert.ok(pA instanceof Promise, "a cold call answers with a promise, not a synchronous walk");
const [m1, m2] = await Promise.all([pA, pB]);
clearInterval(timer);
assert.strictEqual(m1, m2, "concurrent cold callers share one build");
assert.ok(ticks > 5, `other work ran while the first build classified (${ticks} timer ticks)`);
assert.ok(maxGap < 250, `the build never held the event loop past a slice (longest gap ${Math.round(maxGap)} ms)`);
assert.strictEqual(m1.tools, 10016 + 100000, "the memo carries the true uncapped total");
assert.strictEqual(await ecosystemMarket({ limit: 12 }), m1, "a fresh memo is returned as the same object (no second walk)");
await new Promise((r) => setTimeout(r, 50));
assert.strictEqual(await ecosystemMarket({ limit: 12 }), m1, "a fresh memo starts no background refresh (the object is unchanged after a tick)");
__setMarketMemoTtl(0);
const first = await ecosystemMarket({ limit: 12 });    // nothing memoized after the reset: one shared build
const stale = await ecosystemMarket({ limit: 12 });    // TTL 0: stale, served now, refresh starts in the background
assert.strictEqual(first, stale, "a stale memo is served immediately while the refresh runs");
await new Promise((r) => setTimeout(r, 50));
const refreshed = await ecosystemMarket({ limit: 12 });
assert.notStrictEqual(refreshed, first, "the background refresh replaced the memo");
assert.deepStrictEqual(
  { sellers: refreshed.sellers, tools: refreshed.tools, categories: refreshed.categories },
  { sellers: first.sellers, tools: first.tools, categories: first.categories },
  "the rebuild produces the same figures as the first pass",
);
assert.deepStrictEqual(
  { sellers: first.sellers, tools: first.tools, categories: first.categories },
  (({ sellers, tools, categories }) => ({ sellers, tools, categories }))(aggregateEcosystemSupply([...entries, giant], { limit: 12 })),
  "the sliced build matches the pure one-pass aggregate",
);
__setMarketMemoTtl(60_000);
const [l12, l3] = await Promise.all([ecosystemMarket({ limit: 12 }), ecosystemMarket({ limit: 3 })]);
assert.ok(l12.categories.length > 3 && l3.categories.length <= 3, `concurrent builds for different limits each get their own picture (${l12.categories.length}, ${l3.categories.length})`);
__setMarketMemoTtl();
console.log("ecosystem market memo: ok");

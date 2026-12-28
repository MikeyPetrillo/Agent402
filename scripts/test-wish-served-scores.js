#!/usr/bin/env node
// The operator demand board's closest matches (src/wish-served-scores.js): one
// catalog search per row made a read of 500 rows run past 30 s. A read now
// works for a bounded time, answers every row, marks the ones it did not
// reach, and works those out behind it; a match is kept for the next read,
// under a digest and never the wording.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServedMatches } from "../src/wish-served-scores.js";
import { annotateServed } from "../src/wish.js";
import { operatorWishesPage } from "../src/operator-wishes.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const rows = (n, tag = "row") => Array.from({ length: n }, (_, i) => ({ text: `${tag} ${i}`, count: 1 }));

// A search costs 60 ms on a clock of this suite's own.
let t = 1_000_000, searches = 0;
const top = (text) => { const i = Number(text.split(" ").pop()); return i % 3 === 0 ? null : { slug: `tool-${i}`, score: i % 3 === 1 ? 80.4 : 10 }; };
const scoreFn = (text) => { searches++; t += 60; return top(text); };
{
  const m = createServedMatches({ scoreFn, minScore: 45, budgetMs: 8_000, now: () => t });
  const t0 = t, agg = await m.annotate({ clusters: rows(500) }), took = t - t0;
  const pending = agg.clusters.filter((c) => c.matchPending).length;
  ok(took <= 8_060 && searches === 134, `500 rows at 60 ms each: the read works for its 8 s and answers (${took} ms, ${searches} searches; all of them would be 30 s)`);
  ok(agg.clusters.length === 500 && pending === 366 && agg.matchesPending === 366 && /366 of 500 rows are marked matchPending/.test(agg.matchesNote), "every row is answered, and the ones not reached say so");
  ok(agg.clusters.slice(0, 134).every((c) => !c.matchPending), "the rows at the top of the board are the ones worked out first");
  await m.settled();
  ok(searches === 500 && m.size() === 500, `the rest are worked out behind the read, each once (${searches})`);
  const again = await m.annotate({ clusters: rows(500) }), plain = annotateServed(rows(500), top, 45);
  ok(searches === 500 && !("matchesPending" in again) && JSON.stringify(again.clusters) === JSON.stringify(plain), "the next read searches nothing and marks exactly what a search of every row marks");
  t += 60 * 60_000 + 1;
  await m.annotate({ clusters: rows(5) });
  ok(searches === 505, "a match older than an hour is searched for again");
}
{
  searches = 0;
  const m = createServedMatches({ scoreFn, minScore: 45, budgetMs: 0, now: () => t });
  await Promise.all([m.annotate({ clusters: rows(40) }), m.annotate({ clusters: rows(40) }), m.annotate({ clusters: rows(60) })]);
  await m.settled();
  ok(searches === 60, `three reads at once share one pass behind them (${searches} searches for 60 texts)`);
  const small = createServedMatches({ scoreFn, minScore: 45, now: () => t, max: 10 });
  await small.annotate({ clusters: rows(30) });
  ok(small.size() === 10, "what is kept is bounded");
}
{
  let broken = true, calls = 0;
  const m = createServedMatches({ scoreFn: () => { calls++; if (broken) throw new Error("not loaded"); return { slug: "a", score: 90 }; }, minScore: 45 });
  const one = await m.annotate({ clusters: rows(1) });
  broken = false;
  const two = await m.annotate({ clusters: rows(1) });
  ok(one.clusters.length === 1 && !one.clusters[0].closestMatch && two.clusters[0].closestMatch?.slug === "a" && calls === 2, "a search that throws leaves its row without a match, and is not kept");
}
{
  // The event loop: a pass yields between slices, whatever its length.
  const spin = (ms) => { const end = performance.now() + ms; while (performance.now() < end) { /* spin */ } };
  let turns = 0, live = true;
  const tick = () => { turns++; if (live) setImmediate(tick); };
  setImmediate(tick);
  await createServedMatches({ scoreFn: () => { spin(2); return null; }, minScore: 45 }).annotate({ clusters: rows(60) });
  live = false;
  ok(turns >= 8, `the read hands the event loop back between slices (${turns} turns over about 120 ms)`);
}
{
  const page = operatorWishesPage("https://agent402.test", { threshold: 5, total: 1, clusters: [{ text: "a", count: 1, sources: {}, callers: 1, matchPending: true }], bySource: {} });
  ok(/closest catalog match still being worked out/.test(page), "the board's page says when a row's match is still being worked out");
  const src = serverSource();
  ok((src.match(/await servedMatches\.annotate\(agg\);/g) || []).length === 2 && !/annotateServedAsync\(agg/.test(src), "the page and the JSON feed both read their matches this way");
}
console.log(`\ntest-wish-served-scores: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

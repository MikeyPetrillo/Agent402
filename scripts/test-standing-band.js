#!/usr/bin/env node
// The framing paragraph on /revenue, /proof and /leaderboard.
//
// It exists because a diligence review found the same thing on all three:
// every number was true, published on purpose, and unframed - so the reader
// supplied the frame, and the frame they reach for from "$109 lifetime" is
// "small business" rather than "market operator that publishes its own P&L".
//
// The band is the one sentence asking to be trusted, which makes two things
// non-negotiable: every figure is DERIVED, and a cold cache says NOTHING
// rather than a wrong number.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { standingBand, standingCountsExcludingHost } from "../src/standing.js";
import { pageText } from "./lib/html-text.js";
import { serverSource } from "./lib/server-source.js";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const text = (html) => pageText(html).trim();

// --- a cold or half-loaded index must stay silent ---------------------------
// The crawl cache warm-starts incrementally and holds only our own entry for
// the first seconds of a boot. "1 seller origin indexed" is true and useless,
// and publishing it inside the sentence that asks to be trusted is worse than
// publishing nothing.
for (const cold of [{}, { sellers: 0 }, { sellers: 1, listings: 581, rails: 12 }, { sellers: 49 }]) {
  ok(standingBand(cold) === "", `a cold index publishes no frame (${JSON.stringify(cold)})`);
}
ok(standingBand({ sellers: 50 }) !== "", "at the floor it speaks");

// --- warm: every figure present ---------------------------------------------
{
  const t = text(standingBand({ sellers: 4153, listings: 101583, settled: 42934, ourUsd: 109.42, rails: 12 }));
  ok(/4,153 seller origins indexed/.test(t), "sellers, with thousands separators");
  ok(/101,583 tool listings/.test(t), "listings");
  ok(/42,934 settlements through these gates/.test(t), "settlements, described as throughput rather than revenue");
  ok(/12 payment rails/.test(t), "rails");
  ok(!/is ours/.test(t) && !/109\.42/.test(t),
     "the host's revenue is NOT restated in the band: it followed a list of counts as 'Of that, $N is ours', a dollar figure with no dollar total to be of (2026-09-14)");
  ok(/we index this market, we are not trying to be it/i.test(t), "and the frame is stated, not implied");
  ok(/ranks other sellers and leaves the host out of every count/.test(t) && !/above this one/.test(t),
     "the leaderboard's neutrality is stated once, without a ranking claim that contradicts leaving the host out");
  ok(/42,934 settlements through these gates, ours included/.test(t), "the throughput figure says it includes our own runs");
}

// --- the rail count names what it counts ------------------------------------
{
  const t = text(standingBand({ sellers: 4153, x402Rails: 12, tempo: true, rails: 13 }));
  ok(/12 x402 chains \+ Tempo \(MPP\)/.test(t) && !/13 payment rails/.test(t), "x402 chains and Tempo are counted apart");
  const t2 = text(standingBand({ sellers: 4153, x402Rails: 12, tempo: false }));
  ok(/12 x402 chains/.test(t2) && !/Tempo/.test(t2), "no Tempo when its relay is off");
  ok(/WHAT THIS PAGE IS MEASURING/.test(standingBand({ sellers: 60 })) && /THE MARKET WE INDEX/.test(standingBand({ sellers: 60, eyebrow: "THE MARKET WE INDEX" })), "the eyebrow names what the band is on each page");
}

// --- grammar, because a framing sentence with a plural bug reads careless ---
{
  const one = text(standingBand({ sellers: 50, settled: 1, rails: 1 }));
  ok(/1 settlement through/.test(one) && !/1 settlements/.test(one), "singular settlement");
  ok(/1 payment rail\b/.test(one) && !/1 payment rails/.test(one), "singular rail");
}

// --- a figure that cannot be read is omitted, never guessed -----------------
{
  const partial = text(standingBand({ sellers: 4153 }));
  ok(/4,153 seller origins indexed/.test(partial), "what is known is stated");
  ok(!/listings|settlements|rails/.test(partial), "and what is not known is simply absent");
  ok(!/\$/.test(partial), "with no dollar figure invented when the ledger could not be read");
}

// --- it is wired into all three pages, from source -------------------------
{
  const { readFileSync } = await import("node:fs");
  for (const [file, label] of [["../src/revenue-live.js", "/revenue"], ["../src/proof.js", "/proof"], ["../src/ledger-leaderboard.js", "/leaderboard"]]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    ok(/standingBand\(/.test(src), `${label} renders the band`);
  }
  const server = serverSource();
  ok(/function standingFigures\(\)/.test(server), "one derivation feeds all three");
  ok(/standingCountsExcludingHost\(getIndexSnapshot\(\)\)/.test(server), "...read from the index, host left out, not typed into the copy");
  ok(!/standing: \{ sellers: idx\.sellers/.test(server), "/revenue's band goes through the same derivation");
  // The settled figure beside the rail count includes Tempo, so the rail
  // count must include it too, on every page the band renders.
  ok(/function settlementRailCount\(\) \{\s*return \(offeredChainCount\(\) \?\? liveRails\(\)\.length\) \+ \(tempoEnabled\(\) \? 1 : 0\);/.test(server), "the rail count is the chains the 402 offers (the live list until the offer is known) and adds Tempo when its relay is on");
  ok(!/rails: RAILS\.length/.test(server), "no band is fed the x402-only rail count");
}

// --- the band says the host is in no count, so the counts leave it out -------
{
  const snap = { totals: { sellers: 4732, tools: 128772 }, sellers: [{ local: true, toolCount: 584 }, { origin: "https://a.example", toolCount: 3 }] };
  const c = standingCountsExcludingHost(snap);
  ok(c.sellers === 4731 && c.listings === 128188, `host row and its tools left out (got ${c.sellers} / ${c.listings})`);
  const none = standingCountsExcludingHost({ totals: { sellers: 10, tools: 50 }, sellers: [] });
  ok(none.sellers === 10 && none.listings === 50, "no local row, nothing subtracted");
  ok(standingCountsExcludingHost(null).sellers === 0, "no snapshot reads zero, which suppresses the band");
  // A seller past the per-seller cap is held at the cap; listings count what it lists.
  const capped = standingCountsExcludingHost({ totals: { sellers: 3, tools: 5600, toolsTotal: 12600 }, sellers: [{ local: true, toolCount: 600, toolsTotal: 600 }, { toolCount: 5000, toolsTotal: 12000, toolsCapped: true }] });
  ok(capped.listings === 12000, `listings read toolsTotal, the count sellers list (${capped.listings})`);
  const derived = standingCountsExcludingHost({ sellers: [{ local: true, toolCount: 600 }, { toolCount: 5000, toolsTotal: 12000, toolsCapped: true }] });
  ok(derived.listings === 12000, `...and a snapshot without totals derives the same (${derived.listings})`);
}

console.log(`\ntest-standing-band: ${n} assertions OK`);

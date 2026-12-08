// Search quality over a corpus of natural phrasings (scripts/fixtures/find-quality-corpus.json):
// each case lists the slugs that answer it, and a case is a top-3 hit when one of
// them is among /api/find's first three rows (top-1 when one is first). The
// connector's catalog.find runs the same ranker (findTools), so these rates are its
// rates too; catalog.search, the connector's looser keyword list, is measured
// beside it under floors of its own.
//
// The suite fails when the top-3 rate overall, or in any area, falls under the
// floor the fixture records (the rate a change reached, less a small margin), so a
// ranking change that costs one area is seen even when the total holds.
//
//   node scripts/test-find-quality.js            the guard
//   node scripts/test-find-quality.js --report   rates per area and every miss, never fails on a floor
//
// A booted free-mode server with the real catalog; port 0, its own stores, and a
// direct local connection (no forwarding header), which the per-client search
// limits do not count.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(readFileSync(join(ROOT, "scripts", "fixtures", "find-quality-corpus.json"), "utf8"));
const REPORT = process.argv.includes("--report");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; if (!c || !REPORT) console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// The fixture's own shape: every case is [query, [slugs]], each query once.
const areas = Object.entries(fixture.areas || {});
const seen = new Set();
let total = 0;
for (const [area, cases] of areas) {
  for (const c of cases) {
    total++;
    ok(Array.isArray(c) && typeof c[0] === "string" && c[0].trim() && Array.isArray(c[1]) && c[1].length && c[1].every((s) => typeof s === "string" && s), `${area} case is [query, [slugs]]: ${JSON.stringify(c).slice(0, 80)}`);
    ok(!seen.has(c[0]), `"${c[0]}" is listed once`);
    seen.add(c[0]);
  }
}
ok(total >= 300, `the corpus holds at least 300 cases (${total})`);
const floors = fixture.floors || {};
for (const [area] of areas) ok(Number.isFinite(floors.find?.areas?.[area]), `area ${area} has a top-3 floor for /api/find`);

const srv = await bootServer({
  stores: "find-quality",
  env: {
    FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
  },
});
const rate = (hits, n) => (n ? hits / n : 0);
const pct = (x) => `${(100 * x).toFixed(1)}%`;
try {
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const live = new Set((pricing.endpoints || []).map((e) => e.slug));
  for (const [area, cases] of areas) for (const [q, slugs] of cases) ok(slugs.every((s) => live.has(s)), `${area} "${q}": ${slugs.join(", ")} are live catalog tools`);

  let rpcId = 1;
  const searchSlugs = async (query) => {
    const r = await fetch(`${srv.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name: "catalog.search", arguments: { query, limit: 3 } } }),
    });
    const text = await r.text();
    const body = (r.headers.get("content-type") || "").startsWith("text/event-stream")
      ? JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join(""))
      : JSON.parse(text);
    try { return (JSON.parse(body.result?.content?.[0]?.text ?? "{}").results || []).map((x) => x.slug); } catch { return []; }
  };

  const surfaces = {
    find: async (q) => {
      const r = await fetch(`${srv.url}/api/find?q=${encodeURIComponent(q)}&k=3`);
      if (r.status !== 200) throw new Error(`/api/find "${q}" answered ${r.status}`);
      return ((await r.json()).results || []).map((x) => x.slug);
    },
    search: searchSlugs,
  };
  const out = {};
  for (const [surface, run] of Object.entries(surfaces)) {
    const per = {};
    const misses = [];
    let t1 = 0, t3 = 0;
    for (const [area, cases] of areas) {
      let a1 = 0, a3 = 0;
      for (const [q, slugs] of cases) {
        const got = (await run(q)).slice(0, 3);
        const h1 = slugs.includes(got[0]), h3 = got.some((s) => slugs.includes(s));
        if (h1) a1++;
        if (h3) a3++;
        if (!h1) misses.push({ area, q, want: slugs, got, top3: h3 });
      }
      per[area] = { n: cases.length, top1: rate(a1, cases.length), top3: rate(a3, cases.length) };
      t1 += a1; t3 += a3;
    }
    out[surface] = { top1: rate(t1, total), top3: rate(t3, total), per, misses };
  }

  for (const [surface, r] of Object.entries(out)) {
    const label = surface === "find" ? "/api/find (and catalog.find)" : "catalog.search";
    console.log(`\n${label}: top-1 ${pct(r.top1)}, top-3 ${pct(r.top3)} over ${total} cases`);
    for (const [area, a] of Object.entries(r.per)) console.log(`  ${area.padEnd(14)} n=${String(a.n).padStart(3)}  top-1 ${pct(a.top1).padStart(6)}  top-3 ${pct(a.top3).padStart(6)}`);
    if (REPORT) {
      console.log(`  misses at rank 1 (${r.misses.length}; "-" also missed the top 3):`);
      for (const m of r.misses) console.log(`   ${m.top3 ? " " : "-"} [${m.area}] "${m.q}" want ${m.want.join("|")} got ${m.got.join(",") || "none"}`);
    }
  }

  if (!REPORT) {
    for (const [surface, r] of Object.entries(out)) {
      const f = floors[surface] || {};
      ok(Number.isFinite(f.top3) && r.top3 >= f.top3, `${surface} top-3 ${pct(r.top3)} holds its floor ${pct(f.top3 ?? NaN)}`);
      ok(Number.isFinite(f.top1) && r.top1 >= f.top1, `${surface} top-1 ${pct(r.top1)} holds its floor ${pct(f.top1 ?? NaN)}`);
      for (const [area, a] of Object.entries(r.per)) {
        const af = f.areas?.[area];
        if (surface === "find" || Number.isFinite(af)) ok(Number.isFinite(af) && a.top3 >= af, `${surface} ${area} top-3 ${pct(a.top3)} holds its floor ${pct(af ?? NaN)}`);
      }
    }
  }
} finally {
  await srv.stop();
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail && !REPORT ? 1 : 0);

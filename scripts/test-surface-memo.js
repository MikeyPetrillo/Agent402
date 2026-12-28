// Server-side memo on SQLite-built public surfaces (2026-09-25 stall audit).
// Booted: a repeat read inside the window returns the SAME body (built once),
// a status probe write drops the status snapshot, a ?seller= marketplace view
// is never cached. From source: the per-chain ledger query and the settled-host
// set keyed on the leaderboard rows array.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { serverSource, indexSource } from "./lib/server-source.js";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const TOKEN = "surface-memo-operator-token-0123456789";

// --- from source
const ledger = readFileSync(new URL("../src/revenue-ledger.js", import.meta.url), "utf8");
ok(!/FROM transfers WHERE wallet = \?"/.test(ledger) && (ledger.match(/yield pairRead\(chain, wallet\)/g) || []).length === 2 && /FROM transfers WHERE chain = \? AND wallet = \?`\)/.test(ledger), "ledger series read one chain's rows at a time (was every EVM row once per chain)");
const idx = indexSource();
ok(/settledHostsMemo\.get\(rows\)/.test(idx) && /settledHostsOf\(getLeaderboardSnapshot\(\)\)\.has\(host\)/.test(idx), "originHasSettled is a set lookup memoized on the leaderboard rows array");

// --- the flattened tool directory is built once per cache state
{
  process.env.X402_INDEX_CRAWL = "off";
  const x = await import("../src/x402-index.js");
  const cache = x._cacheForTests();
  for (let i = 0; i < 50; i++) cache.set(`https://dir${i}.example`, { manifest: { name: `d${i}` }, tools: [{ seller: `https://dir${i}.example`, route: "/a", slug: "a", name: "A tool", description: "a directory row", price: 0.01 }], fetchedAt: Date.now(), error: null, history: [1] });
  const a = x.allIndexedTools({ limit: 5 }), b = x.allIndexedTools({ limit: 5, offset: 5 });
  ok(a.total === b.total && a.total >= 50 && a.results[0] !== b.results[0], `paging reads one memoized directory (${a.total} rows)`);
  const src = indexSource();
  ok(/const rows = interleavedIndexRows\(ourTools, excludeOrigin\);/.test(src), "allIndexedTools reads the memoized directory, never re-flattens per request");
}

// --- booted
// Port 0, read back from the listening line (scripts/lib/boot-server.js); its own stores.
const dir = mkdtempSync(join(tmpdir(), "a402-memo-"));
const srv = await bootServer({ stores: "surface-memo", env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", REDIS_URL: "", AGENT402_OPERATOR_TOKEN: TOKEN, STATUS_DB_PATH: join(dir, "status.db") } });
const proc = srv.child;
const base = srv.url;
try {
  ok(true, "server booted");
  const j = async (p) => (await fetch(`${base}${p}`)).json();
  const d1 = await j("/api/revenue/daily"), d2 = await j("/api/revenue/daily");
  ok(d1.asOf && d1.asOf === d2.asOf, `a repeat /api/revenue/daily inside the window is the memoized body (asOf ${d1.asOf})`);
  const s1 = await j("/api/status"); await new Promise((r) => setTimeout(r, 20)); const s2 = await j("/api/status");
  ok(s1.generatedAt === s2.generatedAt, "a repeat /api/status inside 30 s is the memoized snapshot");
  const w = await fetch(`${base}/api/status/probe`, { method: "POST", headers: { "content-type": "application/json", "x-operator-token": TOKEN }, body: JSON.stringify({ source: "test", components: { api: { ok: true } } }) });
  ok(w.status === 200, `probe write accepted (${w.status})`);
  const s3 = await j("/api/status");
  ok(s3.generatedAt !== s1.generatedAt, "a probe write drops the memo, so the next read is rebuilt");
  const m1 = await (await fetch(`${base}/marketplace`)).text(), m2 = await (await fetch(`${base}/marketplace`)).text();
  ok(m1.length > 1000 && m1 === m2, "the rendered marketplace is served from the memo inside the window");
  const src = serverSource();
  // The plain chain page is one memoized build (seller null). A ?seller= view
  // resolves the seller against the index first: an unlisted or local value is
  // the plain page from its memo; a listed seller's view is memoized in the
  // bounded per-seller memo, keyed by the resolved host, never the raw query.
  // A seller view past the build cap answers the plain page as its memo holds
  // it (the same key), built once through the memo only when never built.
  ok(/const plainKey = `market:\$\{chainKey\}:\$\{all\}`;\s*const plainHtmlOf = \(\) => memoSurfaceAsync\(plainKey, 60_000, \(\) => buildChainPage\(chainKey, null, all\)\);\s*const plainPage = async \(\) => sendAdPage\(req, res, await plainHtmlOf\(\), "chain", /.test(src)
    && /if \(!req\.query\.seller\) return plainPage\(\);/.test(src), "the plain chain page is served from the page memo");
  ok(/const kept = surfaceMemo\.get\(plainKey\);\s*const plainHtml = kept \? kept\.value : await plainHtmlOf\(\);/.test(src), "a busy seller view answers the plain page from the same memo, building it only when never built");
  ok(/resolveMarketSeller\(chainKey, getIndexSnapshot\(\), req\.query\.seller\)[\s\S]{0,80}if \(!selectedSeller \|\| selectedSeller\.local \|\| !selectedSeller\.host\) return plainSellerPage\(\);/.test(src)
    && /const plainSellerPage = async \(\) => htmlCache\(res, 120, 600\)\.send\(await memoSurfaceAsync\(`\$\{plainKey\}:seller`, 60_000, async \(\) => withSellerViewRobots\(await plainHtmlOf\(\)\)\)\);/.test(src), "a ?seller= value naming no listed seller is the plain page (its noindex copy, memoized), never a build");
  ok(/const host = selectedSeller\.host;\s*const html = await chainSellerViewMemo\.get\(`\$\{chainKey\}:\$\{all\}:\$\{host\}`/.test(src) && !/chainSellerViewMemo\.get\([^)]*req\.query/.test(src), "a listed seller's view is keyed by its resolved host, never the raw query");
  ok(/const chainSellerViewMemo = createBoundedMemo\(\{\s*max:[^\n]+\n[\s\S]{0,200}maxBytes:/.test(src), "the per-seller memo is bounded by entries and bytes");
  // The tool directory's first page is a shared surface by name; a filtered or later page is one of a bounded set.
  ok(/TOOLS_FRONT_KEY = "market:tools"/.test(src) && /memoSurfaceAsync\(TOOLS_FRONT_KEY, TOOLS_PAGE_MS, build\)/.test(src) && !/\btoolsFront\b/.test(src), "the tool directory's first page is kept under market:tools in the shared surface memo, not in a variable of its own");
  ok(/const toolsPageMemo = createBoundedMemo\(\{ max: \d+, maxBytes: [^\n]*maxStaleMs: TOOLS_PAGE_STALE_MS[^\n]*keep: toolsPageKept/.test(src) && !/toolsPageMemo\.get\([^)]*req\.query/.test(src), "filtered directory pages are kept in a memo bounded by entries, bytes and age, under the filters as read");
  ok(["stellar", "algorand"].every((k) => src.includes(`memoSurfaceAsync("market:${k}", 60_000, () => build(""))`)), "/stellar and /algorand are kept a minute, as /base is");
  const heap = async () => (await (await fetch(`${base}/__operator/heap.json`, { headers: { "x-operator-token": TOKEN } })).json()).stores;
  const kept = (h) => { const r = JSON.stringify(h).match(/"server\.toolsPages"[^}]*\}/)?.[0] || JSON.stringify(h).match(/\{[^{}]*server\.toolsPages[^{}]*\}/)?.[0] || ""; return Number(/"(?:entries|rows)":(\d+)/.exec(r)?.[1] ?? NaN); };
  const get = async (p) => { const r = await fetch(`${base}${p}`, { redirect: "manual" }); return { status: r.status, body: await r.text(), to: r.headers.get("location") }; };
  const k0 = kept(await heap());
  const q1 = await get("/marketplace/tools?q=json&sort=price-asc"), q2 = await get("/marketplace/tools?sort=price-asc&q=json&utm_source=x");
  const k1 = kept(await heap());
  ok(q1.status === 200 && q1.body === q2.body && k1 === k0 + 1, `the same filters in another order, with a stray parameter, are one kept page (${k0} to ${k1})`);
  const nothing = await get("/marketplace/tools?q=zzzznothingmatches"), past = await get("/marketplace/tools?q=json&page=9999"), past2 = await get("/marketplace/tools?q=json&page=9999");
  ok(nothing.status === 200 && past.status === 302 && past2.to === past.to && kept(await heap()) === k1, "a search that matched nothing and a page past the end are answered and never kept");
  const other = await get("/marketplace/tools?q=weather");
  ok(other.body !== q1.body && /value="weather"/.test(other.body), "another search is another page");
  const memoFn = src.slice(src.indexOf("function memoSurface("), src.indexOf("function dropSurface("));
  ok(/if \(hit\) \{[\s\S]*setImmediate\([\s\S]*return hit\.value;/.test(memoFn), "an expired surface serves its last value and rebuilds after the response (no request waits on a rebuild)");
  ok(/surfaceMemo\.get\(key\) === hit/.test(memoFn) && /hit\.rebuilding = false/.test(memoFn), "one rebuild at a time, and a rebuild never overwrites a dropped or newer entry");
} finally {
  proc.kill("SIGKILL");
}
console.log(`test-surface-memo: ${n} passed`);

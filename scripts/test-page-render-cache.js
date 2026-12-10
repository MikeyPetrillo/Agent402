// The negotiated pages' render cache (src/page-render-cache.js): a page that
// answers HTML or markdown by Accept is sent `CDN-Cache-Control: no-store`, so
// a burst of crawler reads reaches this server; each page's rendered text is
// kept about 60 s, keyed by build, type and path, so a burst renders it once.
// A query string, a cookie, an Authorization header or an operator token is
// never served from it or stored. Unit checks on the cache, then a FREE_MODE
// boot read through the operator's perf view.
//
// Run: node scripts/test-page-render-cache.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { createPageRenderCache, cacheableRequest, PAGE_RENDER_TTL_MS } from "../src/page-render-cache.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- the cache ---------------------------------------------------------------
{
  let t = 1_000_000, renders = 0;
  const c = createPageRenderCache({ build: "b1", now: () => t });
  const req = (url = "/tools/hash", headers = {}) => ({ url, originalUrl: url, headers });
  const page = () => { renders++; return `<html>${renders}</html>`; };
  const a = c.rendered(req(), "html", "/tools/hash", page), b = c.rendered(req(), "html", "/tools/hash", page);
  ok(a === b && renders === 1 && c.stats().hits === 1 && c.stats().misses === 1, `a second read inside the window is served from the cache (${renders} render)`);
  c.rendered(req(), "markdown", "/tools/hash", page);
  ok(renders === 2, "the negotiated type is part of the key: markdown and HTML are kept apart");
  t += PAGE_RENDER_TTL_MS;
  const after = c.rendered(req(), "html", "/tools/hash", page);
  ok(after !== a && renders === 3 && PAGE_RENDER_TTL_MS === 60_000, "after 60 s the page is rendered again");
  const other = createPageRenderCache({ build: "b2", now: () => t });
  ok(other.rendered(req(), "html", "/tools/hash", () => "next build") === "next build", "a new build keeps nothing an earlier build rendered");
  for (const [label, r] of [["a query string", req("/tools?pay=card")], ["a cookie", req("/tools/hash", { cookie: "a=1" })], ["an Authorization header", req("/tools/hash", { authorization: "Bearer x" })], ["an operator token", req("/tools/hash", { "x-operator-token": "t" })]]) {
    const before = renders;
    const x = c.rendered(r, "html", "/tools/hash", page), y = c.rendered(r, "html", "/tools/hash", page);
    ok(!cacheableRequest(r) && renders === before + 2 && x !== y, `a request with ${label} is rendered for itself, never served from or stored in the cache`);
  }
  ok(c.rendered(req(), "html", "/tools/hash", page) === after, "control: a plain request after them still reads the page they did not store");
  let nulls = 0;
  c.rendered(req(), "html", "/tools/nope", () => { nulls++; return null; });
  c.rendered(req(), "html", "/tools/nope", () => { nulls++; return null; });
  ok(nulls === 2, "a page that answers nothing is not kept");
  const small = createPageRenderCache({ build: "b", maxEntries: 3, maxBytes: 1000, now: () => t });
  for (let i = 0; i < 10; i++) small.rendered(req(), "html", `/p${i}`, () => "x".repeat(100));
  ok(small.stats().entries === 3 && small.stats().bytes <= 1000, `entries are bounded (${small.stats().entries})`);
  for (let i = 0; i < 10; i++) small.rendered(req(), "html", `/q${i}`, () => "y".repeat(300));
  ok(small.stats().bytes <= 1000, `bytes are bounded (${small.stats().bytes})`);
  ok(small.rendered(req(), "html", "/huge", () => "z".repeat(5000)) === "z".repeat(5000) && small.stats().bytes <= 1000, "a page larger than the bound is served and not kept");
}

// ---- a booted server -------------------------------------------------------
const TOKEN = "page-render-cache-operator-token-not-real";
const srv = await bootServer({
  stores: "page-render-cache",
  env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0", MONITOR_SCHEDULER: "off" },
});
const stats = async () => (await (await fetch(`${srv.url}/__operator/perf.json`, { headers: { "x-operator-token": TOKEN } })).json()).pageRenders;
try {
  const s0 = await stats();
  ok(s0 && typeof s0.hits === "number", `the operator's perf view reads the cache (${JSON.stringify(s0)})`);
  const html = [];
  for (let i = 0; i < 3; i++) { const r = await fetch(`${srv.url}/tools/hash`, { headers: { accept: "text/html" } }); html.push(await r.text()); ok(r.status === 200 && r.headers.get("cdn-cache-control") === "no-store", `read ${i + 1}: /tools/hash answers 200 with its HTML kept out of the CDN`); }
  const s1 = await stats();
  ok(html[0] === html[1] && html[1] === html[2] && s1.hits - s0.hits >= 2, `a burst of reads of one page renders it once (${s1.misses - s0.misses} render, ${s1.hits - s0.hits} served from the cache)`);
  const md1 = await (await fetch(`${srv.url}/guides/smart-order-router`, { headers: { accept: "text/markdown" } })).text();
  const md2 = await (await fetch(`${srv.url}/guides/smart-order-router`, { headers: { accept: "text/markdown" } })).text();
  const s2 = await stats();
  ok(md1 === md2 && !/<html/i.test(md1) && s2.hits - s1.hits >= 1, "a negotiated markdown copy is kept under its own type");
  await fetch(`${srv.url}/tools/hash`, { headers: { accept: "text/html", "x-operator-token": TOKEN } });
  await fetch(`${srv.url}/tools/hash`, { headers: { accept: "text/html", cookie: "x=1" } });
  await fetch(`${srv.url}/tools?pay=card`, { headers: { accept: "text/html" } });
  const s3 = await stats();
  ok(s3.bypassed - s2.bypassed === 3 && s3.hits === s2.hits, "an operator read, a cookie read and a read with a query string are rendered for themselves");
} finally { await srv.stop(); }

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

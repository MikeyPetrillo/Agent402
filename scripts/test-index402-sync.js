#!/usr/bin/env node
// Offline test for scripts/index402-sync.js: which 402 Index listings get
// repriced, and which are left alone.
// Then the script itself, run against a stub index on a port the OS picks:
// a request that gets no answer is named and asked once more, a write is read
// back, and a write the index does not hold fails the run.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { microUsd, livePrices, quotedPaths, planUpdates, rewrittenByImporter, holdsPrice, waitNamedBy, plain, DEFAULT_RUN_BUDGET_MS, liveRoutes, planRemovals, planDescriptionFixes, publishedSegments, listingDescription, STATES_CHAIN_COUNT, DEFAULT_REMOVE_MAX, withheldSlugs } from "./index402-sync.js";
import { RETIRED_TOOLS, RETIRED_PACKS, retiredEntryFor } from "../src/retired-tools.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };

// The index's outage pages after a streak of scheduled runs, not never.
{
  const { streakOf, markedUnavailable, UNAVAILABLE_TITLE } = await import("./index402-outage-streak.js");
  const U = { unavailable: true }, C = { unavailable: false }, X = { unavailable: null };
  ok(streakOf([]) === 0 && streakOf([C, U]) === 0 && streakOf([U, U, C, U]) === 2 && streakOf([U, U]) === 2, "the streak counts the newest unavailable runs back to the first clean one");
  ok(streakOf([U, X, U]) === null && streakOf([X]) === null, "an unreadable run before a clean one leaves the streak unknown");
  ok(markedUnavailable([{ title: UNAVAILABLE_TITLE }]) && !markedUnavailable([{ title: "other" }]) && !markedUnavailable(null), "a run is marked by the warning's title only");
  const { readFileSync } = await import("node:fs");
  const wf = readFileSync(new URL("../.github/workflows/index402-sync.yml", import.meta.url), "utf8");
  ok(wf.includes(`::warning title=${UNAVAILABLE_TITLE}::`), "the sync step marks an unavailable run with the title the streak reads");
  const page = wf.slice(wf.indexOf("Page on failure"));
  const four = page.slice(page.indexOf('if [ "$CODE" = "4" ]'));
  ok(/node scripts\/index402-outage-streak\.js/.test(four) && /INDEX402_UNAVAILABLE_PAGE_RUNS:-3/.test(four) && /node scripts\/check-issue\.js --title "\$AVAIL_TITLE"/.test(four.slice(0, four.indexOf("exit 0\n          fi"))), "exit 4 pages one issue once the streak reaches INDEX402_UNAVAILABLE_PAGE_RUNS (default 3)");
  ok(/AVAIL_TITLE="Scheduled check needs review: index-availability"/.test(page) && /"\$CODE" = "0" \] \|\| \[ "\$CODE" = "3" \]; \} && \[ -n "\$AVAIL_OPEN" \]/.test(page), "the availability issue uses the neutral title and closes on a run that reached the index");
  ok(/actions: read/.test(wf) && /checks: read/.test(wf), "the workflow may read its earlier runs and their annotations");
}

ok(microUsd("$0.08") === 80000 && microUsd(0.001) === 1000 && microUsd("0.010") === 10000, "prices parse to micro-dollars from $-strings and numbers");
ok(microUsd(null) === null && microUsd("") === null && microUsd("abc") === null && microUsd(-1) === null, "absent, junk and negative prices read as no price");
// The 2026-10-03 defect: base units listed as dollars.
ok(microUsd(80000) === 80000 * 1e6, "a base-unit figure listed as dollars reads as the huge number it is (so it differs and gets corrected)");

const prices = livePrices({ endpoints: [
  { path: "/api/answer", price: "$0.08" },
  { path: "/api/hash", price: "$0.001" },
  { path: "/api/search", price: "$0.01" },
  { path: "/api/broken" },
] });
ok(prices.get("/api/answer") === 80000 && prices.size === 3, "livePrices keeps priced routes only");

const D = "agent402.tools";
const { updates, unknown } = planUpdates([
  { id: "a", url: "https://agent402.tools/api/answer", protocol: "MPP", price_usd: 80000 },
  { id: "b", url: "https://agent402.tools/api/hash", protocol: "MPP", price_usd: 0.001 },
  { id: "c", url: "https://agent402.tools/api/search", protocol: "x402", price_usd: null },
  { id: "d", url: "https://agent402.tools/api/retired-thing", protocol: "MPP", price_usd: 0.05 },
  { id: "e", url: "https://evil.example/api/answer", protocol: "MPP", price_usd: 9 },
  { id: "f", url: "https://agent402.tools.evil.example/api/answer", protocol: "MPP", price_usd: 9 },
  { id: "g", url: "not a url", protocol: "MPP", price_usd: 1 },
  { id: "h", url: "https://agent402.tools/api/search?q=x", protocol: "MPP", price_usd: 0.02 },
], prices, D);
ok(updates.length === 2 && updates.some((u) => u.id === "a" && u.to === 0.08) && updates.some((u) => u.id === "h" && u.to === 0.01), "a wrong price on our host is corrected to the live price (query string ignored)");
ok(!updates.some((u) => u.id === "b"), "a listing already at the live price is not touched");
ok(!updates.some((u) => u.id === "c"), "a listing with no price is left alone");
ok(unknown.length === 1 && unknown[0].id === "d" && !updates.some((u) => u.id === "d"), "a priced listing on a route we no longer sell is reported, never repriced");
ok(!updates.some((u) => ["e", "f", "g"].includes(u.id)), "listings on other hosts (including a lookalike suffix) and junk urls are never touched");

// Quoted routes on listings the index imports itself.
const pricingQ = { endpoints: [
  { path: "/api/tts", price: "$0.005", quoted: true },
  { path: "/v1/metered/messages", price: "$0.001", quoted: true },
  { path: "/api/x-user-tweets", price: "$0.09" },
] };
ok(quotedPaths({ endpoints: [{ path: "/v1/chat/completions", price: "$0.1", pricedByModel: true }, { path: "/api/x", price: "$0.1", pricedByModel: false }] }).size === 1, "a route priced by the model its request names counts as priced per request");
ok(waitNamedBy({ "retry-after": "7" }) === 7000 && waitNamedBy({ ratelimit: "limit=100, remaining=0, reset=31" }) === 31000 && waitNamedBy({ "retry-after": "600" }) === 65000 && waitNamedBy({}) === null && waitNamedBy(new Headers({ "retry-after": "3" })) === 3000, "a 429's wait is read from Retry-After or the window reset, bounded at 65 s");
ok(plain("x402\n::error::boom\r\u2028y") === "x402 ::error::boom y" && plain(null) === "" && plain("a".repeat(900)).length === 300, "a listing field prints as one bounded line");
const quoted = quotedPaths(pricingQ);
ok(quoted.size === 2 && quoted.has("/api/tts") && !quoted.has("/api/x-user-tweets"), "quotedPaths keeps only routes priced per request");
const q = planUpdates([
  { id: "q1", url: "https://agent402.tools/api/tts", protocol: "x402", source: "bazaar", price_usd: 0.007 },
  { id: "q2", url: "https://agent402.tools/v1/metered/messages", protocol: "x402", source: "bazaar", price_usd: 0.0005 },
  { id: "q3", url: "https://agent402.tools/api/tts", protocol: "MPP", source: "self-registered", price_usd: 0.007 },
  { id: "q4", url: "https://agent402.tools/api/x-user-tweets", protocol: "x402", source: "bazaar", price_usd: 0.08 },
  { id: "q5", url: "https://agent402.tools/api/tts", protocol: "x402", source: "bazaar", price_usd: 0.005 },
], livePrices(pricingQ), D, quoted);
ok(q.updates.length === 4 && ["q1", "q2", "q3", "q4"].every((id) => q.updates.some((u) => u.id === id)) && !q.updates.some((u) => u.id === "q5"), "every drifted listing is corrected, quoted or not, imported or not; one at the catalog price is not touched");
ok(q.updates.find((u) => u.id === "q1").imported && q.updates.find((u) => u.id === "q1").quoted && !q.updates.find((u) => u.id === "q3").imported && !q.updates.find((u) => u.id === "q4").quoted, "each update says whether the listing is imported and whether the route is quoted");
const rw = rewrittenByImporter(q.updates);
ok(rw.length === 1 && rw[0].id === "q4", "only an imported listing of a fixed-price route counts as written back by the importer");
ok(planUpdates([{ id: "q4", url: "https://agent402.tools/api/x-user-tweets", source: "bazaar", price_usd: 0.08 }], livePrices(pricingQ), D).updates[0].quoted === false, "without the quoted set no route reads as quoted");
ok(holdsPrice({ price_usd: 0.09 }, 0.09) && holdsPrice({ price_usd: "0.090" }, 0.09) && !holdsPrice({ price_usd: 0.08 }, 0.09) && !holdsPrice({ price_usd: null }, 0.09) && !holdsPrice(undefined, 0.09), "holdsPrice compares the listing read back with the price we set");

// The hosted connector's MCP tool listings (`/mcp#<tool>`) are sold: each is
// priced at its tool's route price from the list the MCP keep-alive buys
// (scripts/lib/mcp-listings.js). Controls: a retired route and a listed tool
// the catalog does not carry (a key-gated one) still read as not sold.
{
  const pricingM = { endpoints: [
    { slug: "weather-current", path: "/api/weather-current", price: "$0.002" },
    { slug: "pdf-to-markdown", path: "/api/pdf-to-markdown", price: "$0.003" },
    { slug: "memory-read", path: "/api/memory", price: "$0.001" },
    { slug: "us-macro-series", path: "/api/us-macro-series", price: "$0.001" },
    { slug: "render", path: "/api/render", price: "$0.003" },
  ] };
  const pm = livePrices(pricingM);
  ok(pm.get("/mcp#weather.current") === 2000 && pm.get("/mcp#browser.render") === 3000 && pm.get("/mcp#memory.read") === 1000 && !pm.has("/mcp#market.quote") && !pm.has("/mcp"), "every MCP tool listing the catalog carries is priced at its route's price, and no other");
  const m = planUpdates([
    { id: "m1", url: "https://agent402.tools/mcp#weather.current", protocol: "x402", source: "bazaar", price_usd: 0.002 },
    { id: "m2", url: "https://agent402.tools/mcp#pdf.markdown", protocol: "x402", source: "bazaar", price_usd: 0.003 },
    { id: "m3", url: "https://agent402.tools/mcp#memory.read", protocol: "x402", source: "bazaar", price_usd: 0.001 },
    { id: "m4", url: "https://agent402.tools/mcp#browser.render", protocol: "x402", source: "bazaar", price_usd: 0.003 },
    { id: "m5", url: "https://agent402.tools/mcp#macro.series", protocol: "x402", source: "bazaar", price_usd: 0.002 },
    { id: "r1", url: "https://agent402.tools/api/stock-quote", protocol: "MPP", price_usd: 0.001 },
    { id: "r2", url: "https://agent402.tools/mcp#market.quote", protocol: "x402", source: "bazaar", price_usd: 0.001 },
    { id: "r3", url: "https://agent402.tools/mcp#web.search", protocol: "x402", source: "bazaar", price_usd: 0.01 },
    { id: "r4", url: "https://agent402.tools/mcp", protocol: "x402", price_usd: 0.01 },
  ], pm, D, quotedPaths(pricingM));
  const unk = m.unknown.map((l) => l.id).sort().join(",");
  ok(unk === "r1,r2,r3,r4", `live MCP listings never read as not sold; a retired route, a tool the catalog lacks, a retired tool and the bare connector path still do (${unk})`);
  ok(m.updates.length === 1 && m.updates[0].id === "m5" && m.updates[0].to === 0.001 && m.updates[0].imported && !m.updates[0].quoted && rewrittenByImporter(m.updates).length === 1, "an MCP listing off its route's price is corrected and, imported, counts as written back");
  ok(quotedPaths({ endpoints: [{ slug: "render", path: "/api/render", price: "$0.003", quoted: true }] }).has("/mcp#browser.render"), "the MCP listing of a quoted route reads as quoted");
}

// ---- the script against a stub index ----
const SCRIPT = fileURLToPath(new URL("./index402-sync.js", import.meta.url));
const endpoints = [];
for (let i = 0; i < 120; i++) endpoints.push({ path: `/api/t${i}`, price: "$0.001" });
endpoints.push({ path: "/api/tts", price: "$0.005", quoted: true }, { path: "/api/x-user-tweets", price: "$0.09" }, { path: "/api/hold-me", slug: "hold-me", price: "$0.02", description: "Holds a value for the caller. Returns the value and its age." });

/** opts (also: echoPad, redirectWriteTo, pages): { hangFirstList, hangAllLists, stallFirstListBody, ignoreWriteFor: Set<id>, failList: status, failListOnce: status, echoWriteAs: status } */
async function stubIndex(opts = {}) {
  const store = new Map([
    ["a1", { id: "a1", url: "https://agent402.tools/api/x-user-tweets", protocol: "x402", source: "bazaar", price_usd: 0.08 }],
    ["a2", { id: "a2", url: "https://agent402.tools/api/tts", protocol: "x402", source: "bazaar", price_usd: 0.007 }],
    ["a3", { id: "a3", url: "https://agent402.tools/api/hold-me", protocol: "MPP", source: "self-registered", price_usd: 0.03 }],
  ]);
  const seen = { lists: 0, patches: [], reads: [], hung: [], deletes: [], deletedRows: [] };
  for (const l of opts.extra || []) store.set(l.id, { ...l });
  const api = {};
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://stub");
    const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (u.pathname === "/api/pricing") return json(200, { endpoints: opts.endpoints || endpoints });
    if (u.pathname === "/v1/services" && req.method === "GET") {
      seen.lists++;
      if (opts.hangAllLists || (opts.hangFirstList && seen.lists === 1)) { seen.hung.push(res); return; }
      if (opts.stallFirstListBody && seen.lists === 1) { res.writeHead(200, { "content-type": "application/json" }); res.write('{"services":['); seen.hung.push(res); return; }
      if (opts.failListOnce && seen.lists === 1) { seen.at429 = Date.now(); res.writeHead(opts.failListOnce, { "content-type": "application/json", ...(opts.retryAfter ? { "retry-after": String(opts.retryAfter) } : {}) }); return res.end('{"error":"slow down"}'); }
      if (seen.at429 && !seen.afterWait) seen.afterWait = Date.now() - seen.at429;
      if (opts.failList) return json(opts.failList, { error: "nope" });
      if (opts.pages && seen.lists < opts.pages) return json(200, { services: Array.from({ length: 200 }, (_, i) => ({ id: `f${seen.lists}x${i}`, url: `https://agent402.tools/api/t${i % 120}`, protocol: "x402", source: "bazaar", price_usd: 0.001 })) });
      return json(200, { services: [...store.values()] });
    }
    if (u.pathname === "/v1/services/bulk-delete" && req.method === "POST") {
      let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
        const body = JSON.parse(b);
        seen.deletes.push(body);
        // The live server's own refusal (2026-12-17); its documentation names the list `ids`.
        const asked = opts.documentedDelete ? body.ids : body.service_ids;
        if (!Array.isArray(asked) || asked.length > 25 || asked.length === 0) return json(400, { error: `${opts.documentedDelete ? "ids" : "service_ids"} must be a non-empty array` });
        for (const id of asked) seen.deletedRows.push({ ...store.get(id) });
        const deleted = [], skipped = [];
        for (const id of asked) {
          if (opts.skipDeleteFor?.has(id)) { skipped.push(id); continue; }
          if (!opts.keepDeleted?.has(id)) store.delete(id);
          deleted.push(id);
        }
        json(200, { deleted, skipped, reasons: skipped.length ? { [skipped[0]]: "url does not match domain" } : {} });
      });
      return;
    }
    const m = /^\/v1\/services\/([a-z0-9]+)$/.exec(u.pathname);
    if (m && req.method === "PATCH") {
      let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
        const body = JSON.parse(b);
        seen.patches.push({ id: m[1], ...body });
        if (api.slowFirstPatchMs && seen.patches.length === 1) { setTimeout(() => { store.get(m[1]).price_usd = body.price_usd; json(200, { ok: true }); }, api.slowFirstPatchMs); return; }
        if (opts.redirectWriteTo) { res.writeHead(307, { location: opts.redirectWriteTo }); return res.end(); }
        if (opts.echoWriteAs) return json(opts.echoWriteAs, { error: "refused", pad: "p".repeat(opts.echoPad || 0), received: body });
        if (opts.failWriteFor?.has(m[1])) return json(opts.failWriteFor.get(m[1]), { error: "l402_gateway_unavailable" });
        if (!opts.ignoreWriteFor?.has(m[1])) {
          const rec = store.get(m[1]);
          if (body.price_usd !== undefined) rec.price_usd = body.price_usd;
          if (body.description !== undefined && !opts.ignoreDescriptionFor?.has(m[1])) rec.description = body.description;
          if (body.name !== undefined) rec.name = body.name;
        }
        json(200, { ok: true });
      });
      return;
    }
    if (m && req.method === "GET") { seen.reads.push(m[1]); return store.has(m[1]) ? json(200, store.get(m[1])) : json(404, { error: "not found" }); }
    json(404, { error: "not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const close = () => new Promise((r) => { for (const h of seen.hung) h.destroy(); server.closeAllConnections?.(); server.close(r); });
  api.port = port; api.seen = seen; api.store = store; api.close = close;
  return api;
}

function runSync(port, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, INDEX402_DOMAIN: D, INDEX402_API: `http://127.0.0.1:${port}/v1`, PRICING_URL: `http://127.0.0.1:${port}/api/pricing`, INDEX402_TOKEN: "test-token-value", INDEX402_TIMEOUT_MS: "400", DRY_RUN: "0", ...env } });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

{ // A clean run: three writes, each read back.
  const s = await stubIndex();
  const r = await runSync(s.port);
  ok(r.code === 0, `a run whose writes hold exits 0 (${r.code}) ${r.err.trim()}`);
  ok(s.seen.patches.length === 3 && s.seen.patches.every((p) => p.domain === D && p.verification_token === "test-token-value"), "it writes the three drifted listings with the domain and token");
  ok(s.seen.patches.some((p) => p.id === "a1" && p.price_usd === 0.09) && s.seen.patches.some((p) => p.id === "a3" && p.price_usd === 0.02) && s.seen.patches.some((p) => p.id === "a2" && p.price_usd === 0.005), "fixed-price, self-registered and quoted listings are all set to the catalog price");
  ok(["a1", "a2", "a3"].every((id) => s.seen.reads.includes(id)) && s.seen.reads.length === 3, "every write is read back");
  ok(/3 to correct/.test(r.out) && !/REWRITTEN/.test(r.err), "without the daily switch nothing is flagged as written back");
  ok(!(r.out + r.err).includes("test-token-value"), "the token is never printed");
  await s.close();
}
{ // A write the index answers 200 to but does not hold.
  const s = await stubIndex({ ignoreWriteFor: new Set(["a1"]) });
  const r = await runSync(s.port);
  ok(r.code === 1, `a write that does not hold fails the run (${r.code})`);
  ok(/NOT HELD https:\/\/agent402\.tools\/api\/x-user-tweets: set \$0\.09, the index reads \$0\.08/.test(r.err), "the listing and both prices are named");
  ok(s.seen.patches.some((p) => p.id === "a3") && s.store.get("a3").price_usd === 0.02, "the other listing is still corrected");
  await s.close();
}
{ // The first list read gets no answer: named, asked once more, the run goes on.
  const s = await stubIndex({ hangFirstList: true });
  const r = await runSync(s.port);
  ok(r.code === 0, `a read that answers on the second ask does not fail the run (${r.code}) ${r.err.trim().slice(0, 200)}`);
  ok(new RegExp(`retrying once: GET http://127\\.0\\.0\\.1:${s.port}/v1/services\\?q=agent402\\.tools&limit=200&offset=0 -> no answer within 400 ms`).test(r.err), "the request that got no answer is named with its limit");
  ok(s.seen.lists === 2 && s.seen.patches.length === 3, "it asked the list twice and then wrote");
  await s.close();
}
{ // No answer twice: the index is unavailable, recorded as its outage (exit 4), never our failure.
  const s = await stubIndex({ hangAllLists: true });
  const r = await runSync(s.port);
  ok(r.code === 4 && s.seen.lists === 2 && s.seen.patches.length === 0, `no answer on both asks is the index's outage: exit 4 with nothing written (${r.code}, ${s.seen.lists} asks)`);
  ok(/INDEX UNAVAILABLE .*\/v1\/services\?q=agent402\.tools&limit=200&offset=0 -> no answer within 400 ms/.test(r.err), "the outage names the request");
  await s.close();
}
{ // An answer that sends its headers and then stalls is no answer: named, asked once more.
  const s = await stubIndex({ stallFirstListBody: true });
  const r = await runSync(s.port);
  ok(r.code === 0 && s.seen.lists === 2 && s.seen.patches.length === 3, `a body that stalls is asked once more and the run goes on (${r.code}, ${s.seen.lists} asks) ${r.err.trim().slice(0, 160)}`);
  ok(/retrying once: GET .*\/v1\/services\?q=agent402\.tools&limit=200&offset=0 -> no answer within 400 ms/.test(r.err), "the stalled request is named");
  await s.close();
}
{ // A 429 is asked once more.
  const s = await stubIndex({ failListOnce: 429 });
  const r = await runSync(s.port);
  ok(r.code === 0 && s.seen.lists === 2 && /retrying once: GET .* -> 429/.test(r.err), `a 429 is asked once more and the run goes on (${r.code}, ${s.seen.lists} asks)`);
  await s.close();
}
{ // A 429 that names its wait is asked again only after it (scaled down here).
  const s = await stubIndex({ failListOnce: 429, retryAfter: 10 });
  const r = await runSync(s.port, { INDEX402_WAIT_SCALE: "0.1" });
  ok(r.code === 0 && s.seen.lists === 2 && s.seen.afterWait >= 900 && s.seen.afterWait < 5000, `a 429 naming 10 s is asked again after that wait (scaled to 1 s; waited ${s.seen.afterWait} ms)`);
  await s.close();
}
{ // Past the run budget no further write starts; what is left is counted and the run fails.
  const s = await stubIndex();
  s.slowFirstPatchMs = 700;
  const r = await runSync(s.port, { INDEX402_RUN_BUDGET_MS: "500", INDEX402_TIMEOUT_MS: "3000" });
  ok(r.code === 1 && s.seen.patches.length === 1 && /run budget of 500 ms spent: 2 correction\(s\) left for the next run/.test(r.err), `past the run budget no further write starts and what is left is named (${r.code}, ${s.seen.patches.length} writes) ${r.err.trim().slice(0, 160)}`);
  await s.close();
}
{ // An answer that echoes the write back never puts the token in the log.
  const s = await stubIndex({ echoWriteAs: 500 });
  const r = await runSync(s.port);
  ok(r.code === 4 && /INDEX UNAVAILABLE .* -> 500 /.test(r.err) && /\[token\]/.test(r.err), `a write the index answers 5xx to (twice) is its outage, recorded, exit 4 (${r.code})`);
  ok(!(r.out + r.err).includes("test-token-value"), "the echoed token is not printed");
  await s.close();
  const s2 = await stubIndex({ echoWriteAs: 422 });
  const r2 = await runSync(s2.port);
  ok(r2.code === 1 && /FAILED .* -> 422 /.test(r2.err) && !(r2.out + r2.err).includes("test-token-value"), `a write the index refuses (4xx) fails the run (${r2.code})`);
  await s2.close();
}
{ // One write the index cannot take (503 twice) beside writes that hold: the rest are corrected, the outage is recorded.
  const s = await stubIndex({ failWriteFor: new Map([["a1", 503]]) });
  const r = await runSync(s.port);
  ok(r.code === 4 && s.store.get("a3").price_usd === 0.02 && s.store.get("a2").price_usd !== 0.007, `a 503 on one write is recorded as the index's outage; the others are written (${r.code})`);
  ok(/INDEX UNAVAILABLE .*a1 -> 503/.test(r.err) && /1 write\(s\) the index could not take/.test(r.err), "the outage names the write and the count");
  await s.close();
  // ...and beside a write of ours that does not hold, ours decides: exit 1.
  const s2 = await stubIndex({ failWriteFor: new Map([["a1", 503]]), ignoreWriteFor: new Set(["a3"]) });
  const r2 = await runSync(s2.port);
  ok(r2.code === 1 && /NOT HELD .*hold-me/.test(r2.err) && /INDEX UNAVAILABLE/.test(r2.err), `an outage beside a failure of ours exits 1, both named (${r2.code})`);
  await s2.close();
}
{ // Our own pricing read failing is ours: exit 1.
  const s = await stubIndex();
  const r = await runSync(s.port, { PRICING_URL: `http://127.0.0.1:${s.port}/api/pricing-missing` });
  ok(r.code === 1 && s.seen.patches.length === 0, `our own pricing read failing fails the run (${r.code})`);
  await s.close();
}
{ // The token is removed before the echoed body is cut: no cut leaves part of it in the log.
  let leaked = 0;
  for (let pad = 100; pad <= 190; pad += 3) {
    const s = await stubIndex({ echoWriteAs: 400, echoPad: pad });
    const r = await runSync(s.port, { INDEX402_TOKEN: "tok-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789" });
    if (/tok-ABCD|WXYZ-0123|[A-Z]{6,}/.test((r.out + r.err).replace(/NOT HELD|FAILED|PATCH|REWRITTEN/g, ""))) leaked++;
    await s.close();
  }
  ok(leaked === 0, `an echoed token that straddles the cut is never printed in part (${leaked} of 31 paddings leaked)`);
}
{ // A redirected write is refused: the body is never sent on to another host.
  let reached = 0;
  const other = http.createServer((req, res) => { reached++; res.end("{}"); });
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  const s = await stubIndex({ redirectWriteTo: `http://127.0.0.1:${other.address().port}/take` });
  const r = await runSync(s.port);
  ok(r.code === 1 && reached === 0 && /FAILED /.test(r.err), `a write answered with a redirect fails and is not followed (${r.code}, other host reached ${reached} times)`);
  await s.close(); await new Promise((r) => other.close(r));
}
{ // The run budget covers the listing reads too.
  const s = await stubIndex({ pages: 5 });
  const r = await runSync(s.port, { INDEX402_RUN_BUDGET_MS: "1" });
  ok(r.code === 1 && s.seen.lists <= 1 && s.seen.patches.length === 0 && /run budget of 1 ms spent while reading listings/.test(r.err), `a spent budget stops the listing reads (${r.code}, ${s.seen.lists} page reads)`);
  await s.close();
}
{ // A refusal is not asked again; a 5xx is.
  const s4 = await stubIndex({ failList: 403 });
  const r4 = await runSync(s4.port);
  ok(r4.code === 1 && s4.seen.lists === 1 && /-> 403/.test(r4.err), "a 403 fails at once, asked a single time");
  await s4.close();
  const s5 = await stubIndex({ failList: 503 });
  const r5 = await runSync(s5.port);
  ok(r5.code === 4 && s5.seen.lists === 2 && /INDEX UNAVAILABLE .*-> 503/.test(r5.err), `a 503 is asked once more, then recorded as the index's outage (exit 4, ${r5.code})`);
  await s5.close();
}
{ // The daily run: an imported fixed-price listing off the catalog price is corrected, named, and fails the run.
  const s = await stubIndex();
  const r = await runSync(s.port, { INDEX402_FLAG_REWRITTEN: "1" });
  ok(r.code === 3 && s.seen.patches.length === 3 && s.store.get("a1").price_usd === 0.09, `the daily run corrects everything and exits 3 on a listing written back (${r.code})`);
  ok(/REWRITTEN https:\/\/agent402\.tools\/api\/x-user-tweets: the index's own source carries \$0\.08, the catalog price is \$0\.09/.test(r.err), "the listing written back is named with both prices");
  ok(!/REWRITTEN .*\/api\/tts/.test(r.err) && !/REWRITTEN .*hold-me/.test(r.err) && /^1 imported listing/m.test(r.err), "a quoted route and a listing we registered are never flagged");
  await s.close();
  // A copy above the catalog price waits 7 days, then exits 3; one below never waits.
  {
    const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "idx-wait-"));
    const file = join(dir, "state.json"), sum = join(dir, "summary.md");
    const daily = async (price) => {
      const st = await stubIndex();
      st.store.get("a1").price_usd = price;
      const out = await runSync(st.port, { INDEX402_FLAG_REWRITTEN: "1", INDEX402_WAIT_STATE: file, GITHUB_STEP_SUMMARY: sum });
      const held = st.store.get("a1").price_usd;
      await st.close();
      return { code: out.code, held };
    };
    const w1 = await daily(0.1);
    ok(w1.code === 5 && w1.held === 0.09 && /402 Index copy above the catalog price: .*x-user-tweets/.test(readFileSync(sum, "utf8")), `a copy written back above the catalog price is corrected, named in the summary and waits (exit ${w1.code})`);
    const kept = JSON.parse(readFileSync(file, "utf8"));
    const key = Object.keys(kept.since)[0];
    writeFileSync(file, JSON.stringify({ since: { [key]: new Date(Date.now() - 7 * 86_400_000).toISOString() } }));
    ok((await daily(0.1)).code === 3, "still written back after 7 days it exits 3");
    ok((await daily(0.08)).code === 3 && Object.keys(JSON.parse(readFileSync(file, "utf8")).since).length === 0, "a copy below the catalog price exits 3 at once and keeps no wait");
    writeFileSync(file, "{not json");
    ok((await daily(0.1)).code === 5, "a damaged state starts the wait again");
  }
  // With nothing imported off the catalog price the daily run passes.
  const s2 = await stubIndex();
  s2.store.get("a1").price_usd = 0.09;
  const r2 = await runSync(s2.port, { INDEX402_FLAG_REWRITTEN: "1" });
  ok(r2.code === 0 && s2.seen.patches.length === 2 && !/REWRITTEN/.test(r2.err), `the daily run passes when only quoted and self-registered listings drifted (${r2.code})`);
  await s2.close();
}
{ // A failed write outranks a listing written back: exit 1, both named.
  const s = await stubIndex({ ignoreWriteFor: new Set(["a3"]) });
  const r = await runSync(s.port, { INDEX402_FLAG_REWRITTEN: "1" });
  ok(r.code === 1 && /NOT HELD .*hold-me/.test(r.err) && /REWRITTEN .*x-user-tweets/.test(r.err), `a write that does not hold beside a listing written back exits 1 with both named (${r.code})`);
  await s.close();
}

// ---- the workflow's page step, run with a stub gh ----
{
  const { readFileSync, writeFileSync, mkdtempSync, chmodSync, rmSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const wf = readFileSync(new URL("../.github/workflows/index402-sync.yml", import.meta.url), "utf8");
  ok(/id: sync\n/.test(wf) && /echo "code=\$code" >> "\$GITHUB_OUTPUT"/.test(wf) && /CODE: \$\{\{ steps\.sync\.outputs\.code \}\}/.test(wf), "the sync step hands its exit code to the page step");
  ok(/INDEX402_FLAG_REWRITTEN: \$\{\{ \(github\.event_name == 'schedule' \|\| inputs\.scheduled\) && '1' \|\| '0' \}\}/.test(wf), "only the daily run (the schedule's, or the one started in its place) flags a listing written back");
  const lines = wf.split("\n");
  const at = lines.findIndex((l) => /- name: Page on failure \/ recover on success/.test(l));
  const runAt = lines.findIndex((l, i) => i > at && /^\s+run: \|$/.test(l));
  const indent = lines[runAt + 1].match(/^\s*/)[0].length;
  const body = [];
  for (let i = runAt + 1; i < lines.length && (lines[i].trim() === "" || lines[i].match(/^\s*/)[0].length >= indent); i++) body.push(lines[i].slice(indent));
  const script = body.join("\n");
  ok(at > 0 && script.includes("node scripts/check-issue.js --title") && script.length > 500, "the page step's script is read from the workflow");
  const FAIL = "Scheduled check needs review: index-price-sync", BACK = "Scheduled check needs review: index-price-writeback", AVAIL = "Scheduled check needs review: index-availability";
  const dir = mkdtempSync(join(tmpdir(), "idx-page-"));
  // The stub answers list and view from STATE and appends every write to LOG.
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env node
const fs = require("fs"); const a = process.argv.slice(2); const st = JSON.parse(process.env.GH_STUB_STATE);
if (a[0] === "issue" && a[1] === "list") { const q = a[a.indexOf("--search") + 1]; fs.appendFileSync(process.env.GH_STUB_LOG + ".q", q + "\\n"); process.stdout.write(JSON.stringify(st.open.filter((i) => q.includes(i.title)).map((i) => ({ author: { login: "app/github-actions" }, ...i })))); }
else if (a[0] === "issue" && a[1] === "view") { process.stdout.write(JSON.stringify({ comments: (st.comments || []).map((c) => ({ author: { login: "github-actions" }, ...c })) })); }
else if (a[0] === "api") {
  const runs = st.runs; const p = a[1]; const num = (w) => Number(p.split(w)[1].split("/")[0]);
  if (!Array.isArray(runs)) process.exit(1);
  if (p.includes("/workflows/")) process.stdout.write(JSON.stringify({ workflow_runs: runs.map((_, i) => ({ id: 100 + i })) }));
  else if (p.endsWith("/jobs")) process.stdout.write(JSON.stringify({ jobs: [{ name: "sync", check_run_url: "https://api.example/check-runs/" + num("/runs/") }] }));
  else if (p.endsWith("/annotations")) { const u = runs[num("/check-runs/") - 100]; if (u === null) process.exit(1); process.stdout.write(JSON.stringify(u ? [{ title: "402 Index unavailable" }] : [])); }
  else process.exit(1);
}
else fs.appendFileSync(process.env.GH_STUB_LOG, JSON.stringify(a) + "\\n");
`);
  chmodSync(join(dir, "gh"), 0o755);
  const page = (code, state) => {
    const log = join(dir, `log-${Math.random().toString(36).slice(2)}`);
    writeFileSync(log, "");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: fileURLToPath(new URL("..", import.meta.url)), env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_SERVER_URL: "https://git.example", GITHUB_RUN_ID: "1", RUN_URL: "https://run.example/1", GH_TOKEN: "x", ...(code === null ? {} : { CODE: String(code) }), GH_STUB_STATE: JSON.stringify(state), GH_STUB_LOG: log } });
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return { status: r.status, err: r.stderr, calls, did: (verb, title) => calls.some((c) => c[1] === verb && (title === undefined || c.includes(title))) };
  };
  const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
  const none = { open: [] }, failOpen = { open: [{ number: 7, title: FAIL }] };
  const backOpen = (comments = []) => ({ open: [{ number: 9, title: BACK }], comments });
  let p = page(0, none);
  ok(p.status === 0 && p.calls.length === 0, `a clean run with nothing open writes nothing (${p.status}) ${p.err.slice(0, 120)}`);
  p = page(1, none);
  ok(p.did("create", FAIL) && !p.did("create", BACK), "a failed sync opens the sync issue only");
  p = page(null, none);
  ok(p.did("create", FAIL), "a run that left no exit code opens the sync issue");
  p = page(1, failOpen);
  ok(p.calls.length === 0, "a failed sync with its issue open writes nothing more");
  p = page(3, none);
  ok(p.did("create", BACK) && !p.did("create", FAIL) && !p.calls.some((c) => c.join(" ").includes("stale_days")), "a listing written back opens its own issue, with the fixed text and no remedy in it");
  p = page(3, failOpen);
  ok(p.did("close") && p.calls.some((c) => c[1] === "close" && c[2] === "7") && p.did("create", BACK), "exit 3 means the sync worked: the sync issue closes and the written-back issue opens");
  p = page(5, none);
  ok(p.status === 0 && p.calls.length === 0, "a listing still waiting (exit 5) opens nothing");
  p = page(5, backOpen([{ body: "Still needs review at x. Run: y state: clean", createdAt: ago(24) }]));
  ok(p.calls.length === 0, "...and closes no written-back issue");
  p = page(5, failOpen);
  ok(p.calls.length === 1 && p.did("close"), "...but the sync worked: the sync issue closes");
  p = page(1, backOpen());
  ok(p.did("create", FAIL) && !p.did("close"), "a failed sync beside an open written-back issue opens the sync issue and leaves the other");
  p = page(0, backOpen());
  ok(!p.did("close") && p.calls.some((c) => c[1] === "comment" && c.join(" ").endsWith("state: clean")), "the first clean daily run leaves the written-back issue open with a marker");
  p = page(0, backOpen([{ body: "Still needs review at x. Run: y state: clean", createdAt: ago(24) }]));
  ok(p.calls.some((c) => c[1] === "close" && c[2] === "9"), "the second clean daily run in a row closes it");
  p = page(0, backOpen([{ body: "Still needs review at x. Run: y state: clean", createdAt: ago(24 * 5) }]));
  ok(!p.did("close") && p.did("comment"), "a clean marker older than a day and a half does not count as in a row");
  p = page(0, backOpen([{ body: "Still needs review at x. Run: y state: clean", createdAt: ago(48) }, { body: "Still needs review at y. Run: y state: again", createdAt: ago(24) }]));
  ok(!p.did("close") && p.calls.some((c) => c.join(" ").endsWith("state: clean")), "a written-back run between two clean ones starts the count again");
  p = page(0, backOpen([{ body: "Still needs review at x. Run: y state: clean", createdAt: ago(30) }, { body: "Still needs review at y. Run: y state: again", createdAt: ago(10) }]));
  ok(!p.did("close") && p.did("comment"), "a recent clean marker with a written-back one after it does not close");
  p = page(3, backOpen([{ body: "Still needs review at x. Run: y state: clean", createdAt: ago(24) }]));
  ok(p.calls.length === 1 && p.calls[0][1] === "comment" && p.calls[0].join(" ").endsWith("state: again"), "written back after a clean run is marked once");
  p = page(3, backOpen([{ body: "Still needs review at y. Run: y state: again", createdAt: ago(24) }]));
  ok(p.calls.length === 0, "written back day after day adds no comment");
  // Only this workflow's own issues and comments count.
  p = page(0, backOpen([{ body: "Still needs review at x. Run: y state: clean", createdAt: ago(24), author: { login: "someone-else" } }]));
  ok(!p.did("close") && p.did("comment"), "a clean marker written by another account does not count toward the close");
  p = page(0, backOpen([{ body: "Still needs review at x. Run: y state: clean", createdAt: ago(24) }, { body: "Still needs review at y. Run: y state: again", createdAt: ago(2), author: { login: "someone-else" } }]));
  ok(p.calls.some((c) => c[1] === "close" && c[2] === "9"), "a written-back marker from another account does not hold the issue open");
  p = page(3, { open: [{ number: 4, title: BACK, author: { login: "someone-else" } }] });
  ok(p.did("create", BACK), "an issue with the same title opened by another account is not taken for ours");
  ok(/author:app\/github-actions/.test(script), "the issue search asks for this workflow's own issues");
  // The job's own limits.
  const limitMin = Number((wf.match(/timeout-minutes:\s*(\d+)/) || [])[1]);
  ok(DEFAULT_RUN_BUDGET_MS <= 13 * 60_000 && limitMin * 60_000 >= DEFAULT_RUN_BUDGET_MS + 6 * 60_000, `the job limit (${limitMin} min) leaves six minutes past the run budget (${DEFAULT_RUN_BUDGET_MS} ms) for a write already started`);
  ok(/node scripts\/index402-sync\.js\n\s+code=\$\?\n\s+echo "code=\$code" >> "\$GITHUB_OUTPUT"\n[^\n]*\n\s+if \[ "\$code" = "3" \]; then exit 0; fi\n\s+if \[ "\$code" = "4" \]; then echo "::warning title=402 Index unavailable::[^"\n]+"; exit 0; fi\n\s+exit "\$code"/.test(wf), "the sync step ends with the script's own exit code (3 reads as passed: its issue reports it; 4, the index's outage, is a warning), so a failed run reads failed");
  p = page(4, { ...none, runs: [false, true] });
  ok(p.status === 0 && p.calls.length === 0, `the index's outage (exit 4) on one run opens nothing (${p.status}) ${p.err.slice(0, 160)}`);
  p = page(4, { ...none, runs: [true, false] });
  ok(p.status === 0 && p.calls.length === 0, "...nor on a second run in a row");
  p = page(4, { ...none, runs: [true, true, false] });
  ok(p.status === 0 && p.calls.length === 1 && p.did("create", AVAIL), `...the third scheduled run in a row opens the availability issue (${JSON.stringify(p.calls)})`);
  p = page(4, { open: [{ number: 5, title: AVAIL }], runs: [true, true, true] });
  ok(p.calls.length === 0, "...once: an open availability issue gets nothing more");
  p = page(4, { ...none, runs: [true, null, true] });
  ok(p.calls.length === 0, "...and earlier runs that cannot be read open and close nothing");
  p = page(4, { ...failOpen, runs: [true, true] });
  ok(!p.did("close") && !p.did("create", FAIL), "...it never closes the sync issue: the sync was not proven");
  p = page(4, { ...backOpen([{ body: "Still needs review at x. Run: y state: clean", createdAt: ago(24) }]), runs: [false] });
  ok(p.calls.length === 0, "...nor counts toward the written-back issue");
  p = page(0, { open: [{ number: 5, title: AVAIL }] });
  ok(p.calls.some((c) => c[1] === "close" && c[2] === "5"), "a run that reaches the index closes the availability issue");
  p = page(1, { open: [{ number: 5, title: AVAIL }] });
  ok(!p.calls.some((c) => c[1] === "close" && c[2] === "5"), "a failed sync does not close it");
  ok(!/^concurrency:/m.test(wf) && /\n    concurrency:\n      group: index402-sync\n      cancel-in-progress: false/.test(wf), "the concurrency group is on the job, so a skipped run never replaces a waiting daily run");
  ok(/slugs set to the route's slug, stale_days=0, and max_price_usd and max_spend_usd/.test(script), "the remedy (in the run log) names the exact-match input and both caps");
  {
    const ka = readFileSync(new URL("../.github/workflows/bazaar-keepalive.yml", import.meta.url), "utf8");
    ok(/\n      slugs:\n/.test(ka) && /SLUGS: \$\{\{ inputs\.slugs \}\}/.test(ka) && /\n      stale_days:\n/.test(ka) && /\n      max_price_usd:\n/.test(ka) && /\n      max_spend_usd:\n/.test(ka), "every input the remedy names exists on the keep-alive workflow");
  }
  rmSync(dir, { recursive: true, force: true });
}
{ // A dry run writes and reads back nothing.
  const s = await stubIndex();
  const r = await runSync(s.port, { DRY_RUN: "1", INDEX402_TOKEN: "" });
  ok(r.code === 0 && s.seen.patches.length === 0 && s.seen.reads.length === 0 && /would set x402 .*x-user-tweets: \$0\.08 -> \$0\.09/.test(r.out), "a dry run prints the plan and sends no write");
  await s.close();
}

// ---- cleanup: retired and no-longer-listed routes, stale descriptions ----------
// The routes are read from the repository's own records (src/retired-tools.js,
// scripts/published-slugs.json), never typed here.
const retiredTool = Object.entries(RETIRED_TOOLS).find(([, e]) => !e.route)[0];
const retiredRoute = Object.entries(RETIRED_TOOLS).find(([, e]) => e.route);
const retiredPack = Object.keys(RETIRED_PACKS)[0];
const published = publishedSegments();
const liveSet = new Set(endpoints.map((e) => e.path));
const offTool = [...published.tools].find((t) => !retiredEntryFor(`/api/${t}`) && !liveSet.has(`/api/${t}`));
const offPack = [...published.packs].find((p) => !retiredEntryFor(`/api/skill/${p}`) && !liveSet.has(`/api/skill/${p}`));
const STALE = "Agent402 pay-per-call tool. Part of a 500+ catalog over x402 on 12 chains, or free via proof-of-work.";
const cleanupListings = [
  { id: "r1", url: `https://agent402.tools/api/${retiredTool}`, protocol: "MPP", source: "self-registered", price_usd: 0.01 },
  { id: "r2", url: `https://agent402.tools${retiredRoute[1].route}`, protocol: "MPP", source: "self-registered", price_usd: 0.02 },
  { id: "r3", url: `https://agent402.tools/api/skill/${retiredPack}`, protocol: "MPP", source: "self-registered", price_usd: null },
  { id: "o1", url: `https://agent402.tools/api/${offTool}`, protocol: "MPP", source: "self-registered", price_usd: 0.03, description: STALE },
  { id: "o2", url: `https://agent402.tools/api/skill/${offPack}`, protocol: "MPP", source: "self-registered", price_usd: 0.04 },
  // The index's own imported copies of the same retired and unlisted routes: never ours to remove.
  { id: "i1", url: `https://agent402.tools/api/${retiredTool}`, protocol: "x402", source: "bazaar", price_usd: 0.01 },
  { id: "i2", url: `https://agent402.tools/api/skill/${retiredPack}`, protocol: "x402", source: "bazaar", price_usd: null },
  { id: "i3", url: `https://agent402.tools/api/${offTool}`, protocol: "x402", source: "bazaar", price_usd: 0.03 },
  { id: "d1", url: "https://agent402.tools/api/hold-me", protocol: "MPP", source: "self-registered", price_usd: 0.02, name: "Agent402 hold-me (MPP) (x402)", description: STALE },
  { id: "d2", url: "https://agent402.tools/api/t1", protocol: "x402", source: "bazaar", price_usd: 0.001, name: "Agent402 t1", description: "Fine text with no count." },
  { id: "k1", url: "https://agent402.tools/mcp", protocol: "x402", source: "bazaar", price_usd: 0.01 },
  { id: "k2", url: "https://agent402.tools/mcp#gone.tool", protocol: "x402", source: "bazaar", price_usd: 0.01 },
  { id: "k3", url: "https://agent402.tools/v1/not-retired/thing", protocol: "x402", source: "bazaar", price_usd: 0.01 },
  { id: "k4", url: "https://agent402.tools/api/never-published-xyz", protocol: "x402", source: "bazaar", price_usd: 0.01 },
  { id: "k5", url: `https://evil.example/api/${retiredTool}`, protocol: "x402", source: "bazaar", price_usd: 0.01 },
  { id: "k6", url: `https://agent402.tools.evil.example/api/${retiredTool}`, protocol: "x402", source: "bazaar", price_usd: 0.01 },
];
{
  ok(!!retiredTool && !!retiredRoute && !!retiredPack && !!offTool && !!offPack, `fixture: a retired tool (${retiredTool}), a retired route outside /api (${retiredRoute[1].route}), a retired pack (${retiredPack}), a published tool (${offTool}) and pack (${offPack}) the stub catalog does not list`);
  const live = liveRoutes({ endpoints });
  const { retired, unlisted, kept } = planRemovals(cleanupListings, live, D, published);
  const ids = (a) => a.map((x) => x.id).sort().join(",");
  ok(ids(retired) === "r1,r2,r3", `a listing we submitted of a retired tool, a retired route outside /api and a retired pack is removed (${ids(retired)})`);
  ok(ids(kept) === "i1,i2,i3", `the index's imported copy of a retired tool, a retired pack and an unlisted tool is kept, never removed (${ids(kept)})`);
  ok(retired.find((x) => x.id === "r1").slug === retiredTool && retired.find((x) => x.id === "r2").slug === retiredRoute[0], "each removal names the retired slug its 410 answers for");
  ok(ids(unlisted) === "o1,o2", `a listing of a published tool or pack the catalog no longer lists is removed (${ids(unlisted)})`);
  const removed = new Set([...retired, ...unlisted].map((x) => x.id));
  ok(["d1", "d2", "i1", "i2", "i3", "k1", "k2", "k3", "k4", "k5", "k6"].every((id) => !removed.has(id)), "controls: a live route, the connector, an MCP tool listing, a /v1 route that is not retired, a path never published, another host and a lookalike host are never removed");
  const fixes = planDescriptionFixes(cleanupListings, live, D, removed);
  ok(fixes.length === 1 && fixes[0].id === "d1" && fixes[0].description === endpoints.find((e) => e.path === "/api/hold-me").description && fixes[0].name === "Agent402 hold-me", `a live route's listing that states a chain count gets the catalog's description and a plain name (${JSON.stringify(fixes)})`);
  ok(!fixes.some((f) => f.id === "o1"), "a listing being removed is not described again");
  ok(STATES_CHAIN_COUNT.test("over x402 on 12 chains") && STATES_CHAIN_COUNT.test("on 9 blockchains") && !STATES_CHAIN_COUNT.test("Arbitrum chain data") && !STATES_CHAIN_COUNT.test("500+ tools"), "a stated chain count is read; a chain named without a count is not");
  const stating = { endpoints: [{ path: "/api/hold-me", slug: "hold-me", price: "$0.02", description: "Paid on 3 chains." }] };
  ok(planDescriptionFixes(cleanupListings, liveRoutes(stating), D).length === 0, "a catalog description that itself states a count is never written");
  const long = "Sentence one is here. ".repeat(150);
  const cut = listingDescription(long);
  ok(cut.length <= 2000 && cut.endsWith(".") && long.startsWith(cut), `a description past the index's 2000 characters is cut at a sentence end (${cut.length})`);
  ok(DEFAULT_REMOVE_MAX === 100, "the removal bound defaults to 100 a run");
}
const cleanupExtra = cleanupListings.filter((l) => !/evil/.test(l.url));
{ // Removal is a plan unless INDEX402_REMOVE=1: nothing is removed, the plan is printed.
  const s = await stubIndex({ extra: cleanupExtra });
  const r = await runSync(s.port);
  ok(r.code === 0 && s.seen.deletes.length === 0 && ["r1", "r2", "r3", "o1", "o2"].every((id) => s.store.has(id)), `without INDEX402_REMOVE nothing is removed (${r.code}) ${r.err.trim().slice(0, 200)}`);
  ok(new RegExp(`would remove MPP https://agent402\\.tools/api/${retiredTool}: retired`).test(r.out) && /would remove MPP .*: no longer listed/.test(r.out) && !/would remove x402/.test(r.out) && /5 removal\(s\) planned, none made: INDEX402_REMOVE=1/.test(r.out), "the plan names each listing and why, and how to make the removals");
  ok(s.store.get("d1").description === endpoints.find((e) => e.path === "/api/hold-me").description && s.store.get("d1").name === "Agent402 hold-me" && s.seen.reads.includes("d1"), "a stale description is corrected and read back");
  ok(s.store.get("d2").description === "Fine text with no count." && !s.seen.patches.some((p) => p.id === "d2"), "control: a description that states no count is not written");
  ok(s.seen.patches.filter((p) => p.description !== undefined).every((p) => p.domain === D && p.verification_token === "test-token-value"), "a description write carries the domain and the claim token");
  await s.close();
}
{ // INDEX402_REMOVE=1: removed through the claim, read back.
  const s = await stubIndex({ extra: cleanupExtra });
  const r = await runSync(s.port, { INDEX402_REMOVE: "1" });
  ok(r.code === 0 && ["r1", "r2", "r3", "o1", "o2"].every((id) => !s.store.has(id)) && ["d1", "d2", "i1", "i2", "i3", "k1", "k2", "k3", "k4", "a1"].every((id) => s.store.has(id)), `with INDEX402_REMOVE=1 the five listings we submitted are removed and nothing else, the index's imported copies included (${r.code}) ${r.err.trim().slice(0, 200)}`);
  ok(s.seen.deletes.length === 1 && s.seen.deletes[0].domain === D && s.seen.deletes[0].verification_token === "test-token-value" && s.seen.deletes[0].service_ids.length === 5 && s.seen.deletes[0].ids.join() === s.seen.deletes[0].service_ids.join(), "one bulk removal carries the listings' own ids under both names, the domain and the claim token");
  ok(s.seen.deletedRows.length === 5 && s.seen.deletedRows.every((l) => l.source === "self-registered" && new URL(l.url).hostname === D), "every listing a removal names is one we submitted, on our own host");
  ok(/5 listing\(s\) removed/.test(r.out) && /\(3 imported by the index kept\)/.test(r.out) && !(r.out + r.err).includes("test-token-value"), "the removals are read back and the token is never printed");
  await s.close();
}
{ // The server reading the documented name removes the same listings.
  const s = await stubIndex({ extra: cleanupExtra, documentedDelete: true });
  const r = await runSync(s.port, { INDEX402_REMOVE: "1" });
  ok(r.code === 0 && /5 listing\(s\) removed/.test(r.out) && s.store.has("i1"), `the documented request shape is served too (${r.code}) ${r.err.trim().slice(0, 200)}`);
  await s.close();
}
{ // More than INDEX402_REMOVE_MAX: nothing is removed and the run fails.
  const s = await stubIndex({ extra: cleanupExtra });
  const r = await runSync(s.port, { INDEX402_REMOVE: "1", INDEX402_REMOVE_MAX: "4" });
  ok(r.code === 1 && s.seen.deletes.length === 0 && /REFUSED: 5 removals is more than INDEX402_REMOVE_MAX \(4\); nothing was removed/.test(r.err), `past the bound nothing is removed and the run fails (${r.code})`);
  ok(s.store.get("a1").price_usd === 0.09, "the price corrections still run beside the refusal");
  await s.close();
}
{ // A dry run with INDEX402_REMOVE=1 removes nothing.
  const s = await stubIndex({ extra: cleanupExtra });
  const r = await runSync(s.port, { INDEX402_REMOVE: "1", DRY_RUN: "1", INDEX402_TOKEN: "" });
  ok(r.code === 0 && s.seen.deletes.length === 0 && s.seen.patches.length === 0 && /would describe MPP https:\/\/agent402\.tools\/api\/hold-me/.test(r.out) && /would remove/.test(r.out), "a dry run plans removals and descriptions and sends nothing");
  await s.close();
}
{ // The index skips one, or keeps listing one: named, and the run fails.
  const s = await stubIndex({ extra: cleanupExtra, skipDeleteFor: new Set(["r1"]), keepDeleted: new Set(["o2"]) });
  const r = await runSync(s.port, { INDEX402_REMOVE: "1" });
  ok(r.code === 1 && /SKIPPED r1/.test(r.err) && /NOT REMOVED o2: the index still lists it/.test(r.err) && !s.store.has("r2"), `a skipped removal and one still listed are named and fail the run; the rest are removed (${r.code})`);
  await s.close();
}
{ // A description the index does not hold fails the run.
  const s = await stubIndex({ extra: cleanupExtra, ignoreDescriptionFor: new Set(["d1"]) });
  const r = await runSync(s.port);
  ok(r.code === 1 && /NOT HELD https:\/\/agent402\.tools\/api\/hold-me: the description set is not the one the index reads/.test(r.err), `a description that does not hold fails the run (${r.code})`);
  await s.close();
}
{ // The workflow: removal only by the dispatch input or the standing repo variable.
  const { readFileSync } = await import("node:fs");
  const wf = readFileSync(new URL("../.github/workflows/index402-sync.yml", import.meta.url), "utf8");
  ok(/\n      remove:\n        description: .*\n        type: boolean\n        default: false/.test(wf) && /INDEX402_REMOVE: \$\{\{ inputs\.remove && '1' \|\| vars\.INDEX402_REMOVE \|\| '0' \}\}/.test(wf), "the workflow removes only on its remove input or the INDEX402_REMOVE variable, off by default");
}

// ---- routes outside directories do not list -----------------------------------
// The withheld set is generated from the tool kits by the rule the referral
// copies and the AWS front door read (scripts/lib/outside-listing-clearance.js);
// it is never typed. A listing of such a live route that we submitted
// (`source: "self-registered"`) is removed like a retired one; the index's own
// imported copy of it (`source: "bazaar"`, or any other source) is kept, as
// the imported copy of a retired route is, and is never described again.
// Nothing the run prints says why beyond "withdrawn".
{
  const { spawnSync } = await import("node:child_process");
  const gen = spawnSync(process.execPath, [fileURLToPath(new URL("./gen-outside-listings.js", import.meta.url))], { encoding: "utf8", env: { ...process.env, FREE_MODE: "" } });
  ok(gen.status === 0 && /^current/m.test(gen.stdout), `scripts/outside-listings.json is what the tool kits read now (${(gen.stdout + gen.stderr).trim().slice(0, 160)})`);
  const withheld = withheldSlugs();
  ok(withheld.has("search") && withheld.has("answer"), "the web search and answer routes are withheld from outside directories (read from the kits)");
  const cleared = [...published.tools].find((t) => !withheld.has(t) && !retiredEntryFor(`/api/${t}`));
  ok(!!cleared, `fixture: a published tool route outside directories may list (${cleared})`);
  const eps = [
    { path: "/api/search", slug: "search", price: "$0.01", description: "Web search." },
    { path: `/api/${cleared}`, slug: cleared, price: "$0.01", description: "A cleared tool." },
  ];
  const ls = [
    { id: "w1", url: "https://agent402.tools/api/search", protocol: "x402", source: "bazaar", price_usd: 0.01, name: "search (x402)", description: STALE },
    { id: "w2", url: "https://agent402.tools/api/search", protocol: "MPP", source: "self-registered", price_usd: 0.01 },
    { id: "c1", url: `https://agent402.tools/api/${cleared}`, protocol: "x402", source: "bazaar", price_usd: 0.01 },
    { id: "c2", url: `https://agent402.tools/api/${cleared}`, protocol: "MPP", source: "self-registered", price_usd: 0.01 },
    { id: "rs", url: `https://agent402.tools/api/${retiredTool}`, protocol: "MPP", source: "self-registered", price_usd: 0.01 },
    { id: "rb", url: `https://agent402.tools/api/${retiredTool}`, protocol: "x402", source: "bazaar", price_usd: 0.01 },
  ];
  const ids = (a) => a.map((x) => x.id).sort().join(",");
  const plan = planRemovals(ls, liveRoutes({ endpoints: eps }), D, published, withheld);
  ok(ids(plan.withdrawn) === "w2" && !plan.unlisted.length, `a live withheld route's listing we submitted is planned for removal (${ids(plan.withdrawn)})`);
  ok(ids(plan.kept) === "rb,w1", `the same route's listing the index imported from the Bazaar is kept, as is its imported copy of a retired route (${ids(plan.kept)})`);
  ok(ids(plan.retired) === "rs", `a retired route's listing we submitted is removed (${ids(plan.retired)})`);
  ok(!plan.withdrawn.some((x) => x.id.startsWith("c")) && !plan.kept.some((x) => x.id.startsWith("c")), "control: a cleared route of the same shape, live at the same price, stays and is not counted");
  ok(planRemovals(ls, liveRoutes({ endpoints: eps }), D, published, new Set()).withdrawn.length === 0, "control: with nothing withheld, neither is removed");
  const odd = planRemovals([{ ...ls[1], id: "u1", source: undefined }, { ...ls[1], id: "u2", source: "Self-Registered" }, { ...ls[1], id: "u3", source: "registry" }], liveRoutes({ endpoints: eps }), D, published, withheld);
  ok(!odd.withdrawn.length && ids(odd.kept) === "u1,u2,u3", `a listing whose source is missing or any other value is kept, never withdrawn (${ids(odd.kept)})`);
  ok(planDescriptionFixes([{ ...ls[1], description: STALE }], liveRoutes({ endpoints: eps }), D, new Set(["w2"])).length === 0, "a withdrawn listing is not described again");

  const s = await stubIndex({ endpoints: [...endpoints, ...eps], extra: ls });
  const r = await runSync(s.port, { INDEX402_REMOVE: "1" });
  ok(r.code === 0 && s.store.has("w1") && !s.store.has("w2") && s.store.has("c1") && s.store.has("c2") && !s.store.has("rs") && s.store.has("rb"), `a run with INDEX402_REMOVE=1 removes the withheld route's submitted listing and the retired one we submitted, and keeps both imported copies and the cleared route (${r.code}) ${r.err.trim().slice(0, 200)}`);
  ok(/remove MPP https:\/\/agent402\.tools\/api\/search: withdrawn\n/.test(r.out) && !/remove x402 https:\/\/agent402\.tools\/api\/search/.test(r.out) && /and 1 withdrawn to remove \(2 imported by the index kept\)/.test(r.out), "its lines say withdrawn and count it, and count the kept copies");
  ok(!s.seen.patches.some((p) => p.id === "w1") && s.store.get("w1").description === STALE, "the kept imported copy of a withheld route is not described or renamed, so a run sends it nothing again and again");
  const again = await runSync(s.port, { INDEX402_REMOVE: "1" });
  ok(again.code === 0 && s.seen.patches.filter((p) => p.id === "w1").length === 0 && /0 description\(s\) to correct/.test(again.out), `a second run plans nothing for it either (${again.code})`);
  const said = (r.out + r.err).toLowerCase();
  ok(!/clear|terms|resale|licen|third.party|directory/.test(said), "nothing the run prints names why a route is withdrawn");
  await s.close();
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

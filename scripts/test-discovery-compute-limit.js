// Uncached /api/find and /api/route computes run on the main thread. One client
// firing distinct searches in parallel froze production for 3-18 s at a time and
// timed out payment relays (2026-09-25). Pinned here:
//   1. a client past its budget of uncached computes gets a 429 with Retry-After;
//   2. another client is unaffected, and loopback callers (the MCP connector,
//      local sweeps) are never limited;
//   3. the limiter sits AFTER the cache lookup, so a cache hit never counts;
//   4. routableSellerSummaries is memoized and rebuilt when the cache changes.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bootServer } from "./lib/boot-server.js";
import { serverSource } from "./lib/server-source.js";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };

// --- 3. placement, from source
const src = serverSource();
const body = src.slice(src.indexOf("async function serveCachedDiscovery("), src.indexOf('app.get("/api/find"'));
// The lookup is cacheGet or cacheGetAnswer (src/cache.js: the body with its
// read time); the limiter follows the first one, whichever it is.
const lookup = body.search(/cacheGet(?:Answer)?\(cacheKey\b/);
ok(lookup > 0 && body.indexOf("discoveryComputeLimiter.check(") > lookup, "the compute limiter runs after the cache lookup, so a cache hit never counts");
ok(body.indexOf("discoveryComputeLimiter.check(") < body.indexOf("computeFn("), "...and before the compute");

// --- 4. memo
process.env.X402_INDEX_CRAWL = "off";
const x = await import("../src/x402-index.js");
const seller = (i) => [`https://s${i}.example.com`, { tools: [{ route: "/a", method: "POST", slug: "a", price: 0.01 }], manifest: { name: `s${i}` }, fetchedAt: Date.now(), error: null, history: [1], originResponded: true }];
x.__testResetSubmitted(); x.__resetRoutableSummaryMemoForTest();
x.__testSeedCache([seller(1), seller(2)]);
const a1 = x.routableSellerSummaries();
ok(x.routableSellerSummaries() === a1, "a second read inside the TTL returns the memoized list");
x.__testSeedCache([seller(3)]);
const a2 = x.routableSellerSummaries();
ok(a2 !== a1 && a2.length === a1.length + 1, `a new seller in the cache rebuilds it (${a1.length} -> ${a2.length})`);
ok(Object.isFrozen(a2), "the shared list is frozen, so no caller can mutate another's view");

// --- 1 + 2. booted server
// The connector marker carries a per-process secret (src/mcp-loopback.js); the
// booted server inherits this one.
const MCP_MARKER = `mcp;k=${(process.env.MCP_LOOPBACK_TEST_SECRET = "7c".repeat(24))}`;
const srv = await bootServer({
  stores: "discovery-compute",
  env: { TRUST_PROXY_HOPS: "1", FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", REDIS_URL: "", DISCOVERY_COMPUTE_PER_MIN: "5", DISCOVERY_COMPUTE_PER_HOUR: "100" },
}).catch((e) => { console.error(e.message); return null; });
const base = srv?.url;
try {
  ok(Boolean(srv), "server booted");
  const find = (q, ip) => fetch(`${base}/api/find?q=${encodeURIComponent(q)}`, { headers: ip ? { "X-Forwarded-For": ip } : {} });
  const statuses = [];
  for (let i = 0; i < 6; i++) statuses.push((await find(`distinct query number ${i}`, "203.0.113.9")).status);
  ok(statuses.slice(0, 5).every((s) => s === 200), `the first 5 uncached searches from one client answer (${statuses.join(",")})`);
  const over = await find("distinct query number 99", "203.0.113.9");
  const bodyOver = await over.json();
  ok(over.status === 429 && over.headers.get("retry-after") === "60" && /uncached searches/i.test(bodyOver.error), `past the budget: 429 with Retry-After and a reason (${over.status})`);
  const route = await fetch(`${base}/api/route?q=${encodeURIComponent("another distinct query")}`, { headers: { "X-Forwarded-For": "203.0.113.9" } });
  ok(route.status === 429, "/api/route shares the same budget");
  ok((await find("distinct query number 7", "198.51.100.4")).status === 200, "another client is unaffected");
  let loopOk = true;
  for (let i = 0; i < 8; i++) if ((await find(`loopback query ${i}`)).status !== 200) loopOk = false;
  ok(loopOk, "a direct local connection with no forwarding header (a local sweep) is never limited");
  // The exemption is read from the connection, not from X-Forwarded-For: a
  // request that names 127.0.0.1 there is an outside client like any other.
  const spoofed = [];
  for (let i = 0; i < 7; i++) spoofed.push((await find(`forwarded loopback query ${i}`, "127.0.0.1")).status);
  ok(spoofed.slice(0, 5).every((s) => s === 200) && spoofed.slice(5).every((s) => s === 429), `X-Forwarded-For: 127.0.0.1 is limited like any client (${spoofed.join(",")})`);
  // The MCP connector's marked replay (marker plus a loopback socket) stays
  // exempt, whatever buyer address it forwards.
  // A marker without the secret is a client like any other, however local
  // its socket (a self-host behind a same-host proxy).
  const forged = [];
  for (let i = 0; i < 3; i++) forged.push((await fetch(`${base}/api/find?q=${encodeURIComponent(`forged connector query ${i}`)}`, { headers: { "X-Forwarded-For": "203.0.113.9", "X-Agent402-Via": "mcp" } })).status);
  ok(forged.every((s) => s === 429), `a client-sent marker is limited (${forged.join(",")})`);
  let mcpOk = true;
  for (let i = 0; i < 8; i++) {
    const r = await fetch(`${base}/api/find?q=${encodeURIComponent(`connector query ${i}`)}`, { headers: { "X-Forwarded-For": "203.0.113.9", "X-Agent402-Via": MCP_MARKER } });
    if (r.status !== 200) mcpOk = false;
  }
  ok(mcpOk, "the MCP connector's marked loopback replay is never limited, even for a buyer past its budget");
} finally {
  srv?.child.kill("SIGKILL");
}

// --- 5. each client's own CPU share (2026-10-01): one bursting client gets a
// 429 naming its limit before it can drain the GLOBAL budget that sheds
// everyone else; another client is unaffected; shed refusals are not recorded
// as server errors.
ok(body.indexOf("clientBudget?.over()") > 0 && body.indexOf("clientBudget?.over()") < body.indexOf("discoveryCpuBudget.over()"), "the per-client CPU check runs before the global budget");
ok(/clientBudget\?\.record\(ms\)/.test(body) && /clientBudget\?\.record\(syncMs\)/.test(body), "the per-client budget is charged with the same CPU the global budget is");
ok(/if \(!shed\) recordToolCall\(/.test(body), "a shed refusal is not recorded as a tool-call server error");
{
  const srv2 = await bootServer({
    stores: "discovery-compute-client",
    env: { TRUST_PROXY_HOPS: "1", FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", REDIS_URL: "", DISCOVERY_CLIENT_CPU_MS: "1", DISCOVERY_COMPUTE_PER_MIN: "100" },
  }).catch((e) => { console.error(e.message); return null; });
  const base2 = srv2?.url;
  try {
    ok(Boolean(srv2), "second server booted with a 1 ms per-client share");
    const f = (q, ip) => fetch(`${base2}/api/find?q=${encodeURIComponent(q)}`, { headers: { "X-Forwarded-For": ip } });
    const first = await f("a first uncached search", "203.0.113.50");
    ok(first.status === 200, `a client's first uncached search answers (${first.status})`);
    const second = await f("a second uncached search", "203.0.113.50");
    const sb = await second.json();
    ok(second.status === 429 && second.headers.get("retry-after") === "10" && /at once/i.test(sb.error), `past its own share: 429 naming the client's limit (${second.status})`);
    ok((await f("someone else searching", "198.51.100.50")).status === 200, "another client is unaffected by the first client's burst");
  } finally {
    srv2?.child.kill("SIGKILL");
  }
}
// --- 6. the per-client share is burst-friendly (2026-12-07). A client asking
// one search a second, each answer reading the seller index (about 200 ms), was
// refused on 3 of 10 by the rolling 1.5 s per 10 s window. The share now refills
// at the same rate and saves up to twice that for a burst: the same client is
// answered every time, a client that keeps that pace up is still refused, and a
// refusal names a wait no longer than the window.
{
  const { createComputeBudget, createTokenBudget } = await import("../src/load-shed.js");
  const ls = readFileSync(new URL("../src/load-shed.js", import.meta.url), "utf8");
  ok(/export function createTokenBudget\(/.test(ls), "load-shed.js exports the refilling share");
  const at = src.indexOf("function discoveryClientBudget(");
  const share = at > 0 ? src.slice(at, at + 900) : "";
  ok(/createTokenBudget\(\{/.test(share) && /burstMs: DISCOVERY_CLIENT_BURST_MS/.test(share) && /debtMs: DISCOVERY_CLIENT_CPU_MS/.test(share), "each client's share is the refilling budget, with its burst and a debt of one window");
  ok(/clientBudget\.retryAfterSeconds\(\)/.test(body), "a client-compute refusal names the wait its share computes");
  const T0 = 1_000_000;
  const run = (b, { every, cost, count }) => {
    let refused = 0;
    for (let i = 0; i < count; i++) { const now = T0 + i * every; if (b.over(now)) { refused++; continue; } b.record(cost, now); }
    return refused;
  };
  const newShare = () => createTokenBudget({ ratePerSecMs: 150, burstMs: 3000, debtMs: 1500, maxRetrySeconds: 10 });
  const oldShare = () => createComputeBudget({ budgetMs: 1500, windowMs: 10_000 });
  const oldRefused = run(oldShare(), { every: 1000, cost: 200, count: 10 });
  ok(oldRefused >= 2, `control: the rolling window refuses a one-a-second client (${oldRefused} of 10)`);
  ok(run(newShare(), { every: 1000, cost: 200, count: 10 }) === 0, "the refilling share answers ten one-a-second searches");
  ok(run(newShare(), { every: 1000, cost: 200, count: 30 }) === 0, "and thirty: 200 ms a second drains a 3 s burst only after it refills 150 ms a second for longer than that");
  const sustained = run(newShare(), { every: 250, cost: 200, count: 240 });
  ok(sustained >= 120, `a client spending 800 ms a second for a minute is still refused most of the time (${sustained} of 240)`);
  {
    const b = newShare();
    b.record(60_000, T0);
    ok(b.over(T0) && b.retryAfterSeconds(T0) === 10, `one huge compute leaves a debt of one window at most: refused, retry in ${b.retryAfterSeconds(T0)} s`);
    ok(!b.over(T0 + 10_100), "and the client is answered again once the window has passed");
  }
  {
    const b = newShare();
    b.record(3100, T0);
    const r = b.retryAfterSeconds(T0);
    ok(b.over(T0) && r >= 1 && r <= 2, `a small deficit names a short wait (${r} s)`);
    ok(b.over(T0 + 500) && !b.over(T0 + r * 1000), "refused before that wait, answered after it");
  }
}
console.log(`test-discovery-compute-limit: ${n} passed`);

// A route the seller's own documents still list, hidden by one 410, comes
// back by itself (reaskDeclaredGone, src/x402-index.js). Offline, through the
// crawl, with a stubbed clock, documents and probe:
//   1. inside a day of the 410 it is hidden and not asked;
//   2. after a day it is asked once on its own verb, also when no document
//      changed; a live 402 lists it again, and the log says why;
//   3. another 410 renews the mark, and a 200, a 404, a 503, an unreadable
//      402 or a failed request keeps it hidden; each asks again only a day later;
//   4. a route nobody declares is not asked, and waits the 30 days;
//   5. a seller with many hidden routes is asked a few a crawl, oldest first;
//   6. a withdrawn path and a verb we never probe are not asked.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
Object.assign(process.env, ownStoreEnv("gone-reask"));
process.env.X402_INDEX_CRAWL = "off"; process.env.SELLER_PROBE_DAILY_BUDGET = "off"; process.env.ROUTE_PROBE_MIN_INTERVAL_DAYS = "off";
const idx = await import("../src/x402-index.js");
const { markRouteGone, goneMark, _resetGoneRoutes, GONE_ROUTE_TTL_MS, GONE_REASK_AFTER_MS, GONE_REASK_PER_CRAWL, _applyGoneRoutesForTest } = idx;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };
const realNow = Date.now, HOUR = 3600_000;
let t = Date.parse("2026-12-20T00:00:00Z");
Date.now = () => t;
const logs = [], log = console.log;
console.log = (...a) => { const s = a.join(" "); if (s.startsWith("[")) logs.push(s); else log(...a); };

const accepts = [{ scheme: "exact", network: "eip155:8453", payTo: "0x9fb365E4E9385E2a39FeBAd70368267e6f571d9A", amount: "1000", maxAmountRequired: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }];
const live402 = () => new Response(JSON.stringify({ x402Version: 2, accepts }), { status: 402, headers: { "content-type": "application/json" } });
const docs = new Map();
let parsed = 0;
idx.__setCrawlFetchForTest(async (url) => { const d = docs.get(url); if (!d) throw Object.assign(new Error(`404 ${url}`), { statusCode: 422, upstreamStatus: 404 }); parsed++; return { html: d, finalUrl: url, validators: null }; });
const asked = [];
let answer = () => live402();
idx.__setProbeFetchForTest(async (u, o = {}) => { asked.push(`${String(o.method || "GET").toUpperCase()} ${new URL(String(u)).pathname}`); return answer(new URL(String(u)).pathname); });
const manifest = (origin, paths) => docs.set(`${origin}/.well-known/x402`, JSON.stringify({ version: 1, resources: paths.map((p) => ({ resource: `${origin}${p}`, method: "GET", accepts })) }));
const crawl = (origin, o = {}) => idx.__crawlSellerForTest(origin, { scheduled: false, ...o });
const listed = (origin, p) => (idx.sellerDetail(origin)?.tools || []).some((r) => r.route === p);
const count = (p) => asked.filter((a) => a === `GET ${p}`).length;

try {
  // --- 1 and 2
  const A = "https://seller-a.com";
  manifest(A, ["/v1/yields", "/v1/other"]);
  await crawl(A);
  ok(listed(A, "/v1/yields") && listed(A, "/v1/other"), "control: both declared routes are listed");
  t += 8 * 24 * HOUR; // past the quote window, so the route is read again
  answer = (p) => (p === "/v1/yields" ? new Response("", { status: 410 }) : live402());
  await crawl(A);
  const at = goneMark(A, "GET", "/v1/yields")?.at;
  ok(at === t && !listed(A, "/v1/yields") && listed(A, "/v1/other"), "one 410 hides the route, though the manifest lists it");
  answer = () => live402();
  asked.length = 0;
  t += 23 * HOUR;
  await crawl(A); await crawl(A);
  ok(!listed(A, "/v1/yields") && count("/v1/yields") === 0, `inside a day of the 410 it stays hidden and is not asked (${count("/v1/yields")})`);
  t += 2 * HOUR;
  logs.length = 0;
  await crawl(A);
  ok(listed(A, "/v1/yields") && goneMark(A, "GET", "/v1/yields") === null, "a day later, with no document changed, it is asked and a live 402 lists it again");
  const line = logs.find((l) => l.includes("gone-reask:"));
  ok(line === `[x402-index] gone-reask: ${A}/v1/yields is in the seller's own documents and hidden since ${new Date(at).toISOString()} after GET 410; asked again, answered 402: listed again`, `the log line says which route, why and what it answered (${line})`);

  // --- 3
  for (const [name, reply] of Object.entries({ 410: () => new Response("", { status: 410 }), 200: () => new Response("{}", { status: 200 }), 404: () => new Response("", { status: 404 }), 503: () => new Response("", { status: 503 }), "a 402 that holds no quote": () => new Response("pay up", { status: 402 }), "no answer": () => { throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }); } })) {
    _resetGoneRoutes();
    const since = t - 25 * HOUR;
    markRouteGone(A, "GET", "/v1/yields", { at: since });
    answer = (p) => (p === "/v1/yields" ? reply() : live402());
    asked.length = 0; logs.length = 0;
    await crawl(A);
    const first = count("/v1/yields"), m = goneMark(A, "GET", "/v1/yields");
    await crawl(A);
    t += 20 * HOUR;
    await crawl(A);
    const inDay = count("/v1/yields");
    t += 5 * HOUR;
    await crawl(A);
    ok(first >= 1 && first <= 2 && inDay === first && count("/v1/yields") > inDay && !listed(A, "/v1/yields") && (name === "410" ? m.at > since : m.at === since) && logs.some((l) => /gone-reask: .*: still hidden$/.test(l)), `${name}: still hidden, asked again only after another day (${first}, ${inDay}, ${count("/v1/yields")})`);
  }
  // The time of the last ask survives a save and a load.
  {
    const key = `${A} GET /v1/yields`;
    _resetGoneRoutes(); _applyGoneRoutesForTest({ [key]: { at: t - 50 * HOUR, kind: "410", asked: t - HOUR } });
    asked.length = 0;
    await crawl(A);
    ok(count("/v1/yields") === 0, "a mark loaded from the store keeps when it was last asked");
    _resetGoneRoutes(); _applyGoneRoutesForTest({ [key]: { at: t - 50 * HOUR, kind: "410" } });
    answer = () => live402();
    await crawl(A);
    ok(listed(A, "/v1/yields"), "a mark stored before this rule, with no such time, is asked by its own age");
  }

  // --- 4
  {
    _resetGoneRoutes();
    const row = (extra) => ({ seller: "seller-b.com", route: "/v1/extra", method: "GET", slug: "extra", price: 0.01, paid: true, networks: ["eip155:8453"], provenance: "bazaar", ...extra });
    const B = "https://seller-b.com";
    for (const days of [2, 15, 29]) {
      markRouteGone(B, "GET", "/v1/extra", { at: t - days * 24 * HOUR });
      asked.length = 0;
      const rows = [row({ declared: false }), row({ route: "/v1/old" })];
      await idx.enrichLiveQuotes(rows, B);
      ok(count("/v1/extra") === 0 && rows.every((r) => r.route !== "/v1/extra"), `a route nobody declares is not asked ${days} days after its 410`);
    }
    markRouteGone(B, "GET", "/v1/extra", { at: t - GONE_ROUTE_TTL_MS - HOUR });
    const rows = [row({ declared: false })];
    await idx.enrichLiveQuotes(rows, B);
    ok(rows.length === 1 && count("/v1/extra") === 1, "and is read afresh once the 30 days are over");

    // --- 6
    _resetGoneRoutes(); asked.length = 0;
    for (const m of ["DELETE", "GET"]) markRouteGone(B, m, "/v1/extra", { at: t - 50 * HOUR });
    markRouteGone(B, "GET", "/v1/free", { at: t - 50 * HOUR });
    idx.markRouteGone(B, "*", "/v1/extra", { at: t - 50 * HOUR, kind: "withdrawn" });
    const other = [row({ declared: true, method: "DELETE" }), row({ declared: true }), row({ declared: true, route: "/v1/free", paid: false, price: null, networks: [], provenance: undefined })];
    await idx.enrichLiveQuotes(other, B);
    ok(asked.length === 0 && other.length === 0, `a withdrawn path, a DELETE and a route the seller marks free are not asked (${asked.join(", ") || "none"})`);
  }

  // --- 5
  {
    _resetGoneRoutes();
    const C = "https://seller-c.com", paths = Array.from({ length: 10 }, (_, i) => `/v1/r${i}`);
    manifest(C, paths);
    answer = () => new Response("", { status: 503 });
    paths.forEach((p, i) => markRouteGone(C, "GET", p, { at: t - 48 * HOUR - i * 60_000 }));
    let inFlight = 0, most = 0;
    answer = async () => { most = Math.max(most, ++inFlight); await new Promise((r) => setImmediate(r)); inFlight--; return new Response("", { status: 503 }); };
    asked.length = 0;
    await crawl(C);
    const routes = [...new Set(asked.map((a) => a.slice(4)))];
    ok(GONE_REASK_PER_CRAWL === 3 && GONE_REASK_AFTER_MS === 24 * HOUR && routes.join() === "/v1/r9,/v1/r8,/v1/r7" && most === 1, `ten hidden routes: one crawl asks the three hidden longest, one at a time (${routes.join()}, ${most} at once)`);
    asked.length = 0;
    await crawl(C); await crawl(C); await crawl(C); await crawl(C);
    const rest = [...new Set(asked.map((a) => a.slice(4)))];
    ok(rest.join() === "/v1/r6,/v1/r5,/v1/r4,/v1/r3,/v1/r2,/v1/r1,/v1/r0", `the next crawls ask the rest, none twice in a day (${rest.join()})`);
  }
} finally { Date.now = realNow; console.log = log; }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

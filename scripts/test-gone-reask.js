// A route the seller's own documents still list, hidden by one 410, comes
// back by itself (reaskDeclaredGone, src/x402-index.js). Offline, through the
// crawl, with a stubbed clock, documents and probe:
//   1. inside a week of the 410 it is hidden and not asked;
//   2. after a week it is asked once on its own verb, also when no document
//      changed; a live 402 lists it again with the quote that one request
//      read, and the log says why;
//   3. another 410 renews the mark, and a 200, a 404, a 503, an unreadable
//      402 or a failed request keeps it hidden; each asks again only a week later;
//   4. a route nobody declares is not asked, and waits the 30 days;
//   5. a seller with many hidden routes is asked a few a crawl, oldest first;
//   6. a withdrawn path and a verb we never probe are not asked;
//   7. over ten weeks of crawls, past the 30 days a mark lasts too, the route
//      is sent no more than /crawler promises: never twice in 7 days, and a
//      wait that doubles up to 14 days while it answers with no 402.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
Object.assign(process.env, ownStoreEnv("gone-reask"));
process.env.X402_INDEX_CRAWL = "off"; process.env.SELLER_PROBE_DAILY_BUDGET = "off"; delete process.env.ROUTE_PROBE_MIN_INTERVAL_DAYS; // the default, a week
const idx = await import("../src/x402-index.js");
const { sellerLoad } = await import("../src/seller-load.js");
// Price requests sent so far. (The check that a listed paid route still asks for payment is another kind, on its own cadence.)
const priceReads = () => Number(sellerLoad.status().budget.requests.quote || 0);
const { markRouteGone, goneMark, _resetGoneRoutes, GONE_ROUTE_TTL_MS, GONE_REASK_AFTER_MS, GONE_REASK_PER_CRAWL, _applyGoneRoutesForTest } = idx;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };
const realNow = Date.now, HOUR = 3600_000, DAY = 24 * HOUR, WEEK = 7 * DAY;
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
  t += WEEK - HOUR;
  await crawl(A); await crawl(A);
  ok(!listed(A, "/v1/yields") && count("/v1/yields") === 0, `inside a week of the 410 it stays hidden and is not asked (${count("/v1/yields")})`);
  t += 2 * HOUR;
  logs.length = 0;
  await crawl(A);
  ok(listed(A, "/v1/yields") && goneMark(A, "GET", "/v1/yields") === null, "a week later, with no document changed, it is asked and a live 402 lists it again");
  const line = logs.find((l) => l.includes("gone-reask:"));
  ok(line === `[x402-index] gone-reask: ${A}/v1/yields is in the seller's own documents and hidden since ${new Date(at).toISOString()} after GET 410; asked again, answered 402: listed again`, `the log line says which route, why and what it answered (${line})`);

  {
    const Q = "https://seller-q.com";
    docs.set(`${Q}/openapi.json`, JSON.stringify({ openapi: "3.1.0", info: { title: "Q" }, servers: [{ url: Q }], paths: { "/v1/a": { get: { summary: "A", "x-payment-info": { protocols: ["x402"] } } } } }));
    markRouteGone(Q, "GET", "/v1/a", { at: t - 8 * DAY });
    const before = priceReads();
    await crawl(Q);
    const first = priceReads() - before, row = idx._cacheForTests().get(Q)?.tools.find((x) => x.route === "/v1/a");
    await crawl(Q); t += 6 * DAY; await crawl(Q);
    ok(first === 1 && priceReads() - before === 1 && row?.price === 0.001 && row.quoteSource === "live-402" && row.unpaidAskedAt === row.quoteObservedAt, `the one request that lists a route again is stamped as its ask, and its 402 is read as the quote (${first} then ${priceReads() - before - first} more in 6 days, price ${row?.price})`);
  }

  // --- 3
  for (const [name, reply] of Object.entries({ 410: () => new Response("", { status: 410 }), 200: () => new Response("{}", { status: 200 }), 404: () => new Response("", { status: 404 }), 503: () => new Response("", { status: 503 }), "a 402 that holds no quote": () => new Response("pay up", { status: 402 }), "no answer": () => { throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }); } })) {
    _resetGoneRoutes();
    const since = t - WEEK - HOUR;
    markRouteGone(A, "GET", "/v1/yields", { at: since });
    answer = (p) => (p === "/v1/yields" ? reply() : live402());
    asked.length = 0; logs.length = 0;
    await crawl(A);
    const first = count("/v1/yields"), m = goneMark(A, "GET", "/v1/yields");
    await crawl(A);
    t += WEEK - 4 * HOUR;
    await crawl(A);
    const inDay = count("/v1/yields");
    t += 5 * HOUR;
    await crawl(A);
    ok(first >= 1 && first <= 2 && inDay === first && count("/v1/yields") > inDay && !listed(A, "/v1/yields") && (name === "410" ? m.at > since : m.at === since) && logs.some((l) => /gone-reask: .*: still hidden$/.test(l)), `${name}: still hidden, asked again only after another week (${first}, ${inDay}, ${count("/v1/yields")})`);
  }
  // The time of the last ask survives a save and a load.
  {
    const key = `${A} GET /v1/yields`;
    _resetGoneRoutes(); _applyGoneRoutesForTest({ [key]: { at: t - 10 * DAY, kind: "410", asked: t - HOUR } });
    asked.length = 0;
    await crawl(A);
    ok(count("/v1/yields") === 0, "a mark loaded from the store keeps when it was last asked");
    _resetGoneRoutes(); _applyGoneRoutesForTest({ [key]: { at: t - 10 * DAY, kind: "410" } });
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
    for (const m of ["DELETE", "GET"]) markRouteGone(B, m, "/v1/extra", { at: t - 10 * DAY });
    markRouteGone(B, "GET", "/v1/free", { at: t - 10 * DAY });
    idx.markRouteGone(B, "*", "/v1/extra", { at: t - 10 * DAY, kind: "withdrawn" });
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
    paths.forEach((p, i) => markRouteGone(C, "GET", p, { at: t - 8 * DAY - i * 60_000 }));
    let inFlight = 0, most = 0;
    answer = async () => { most = Math.max(most, ++inFlight); await new Promise((r) => setImmediate(r)); inFlight--; return new Response("", { status: 503 }); };
    asked.length = 0;
    await crawl(C);
    const routes = [...new Set(asked.map((a) => a.slice(4)))];
    ok(GONE_REASK_PER_CRAWL === 3 && GONE_REASK_AFTER_MS === WEEK && routes.join() === "/v1/r9,/v1/r8,/v1/r7" && most === 1, `ten hidden routes: one crawl asks the three hidden longest, one at a time (${routes.join()}, ${most} at once)`);
    asked.length = 0;
    await crawl(C); await crawl(C); await crawl(C); await crawl(C);
    const rest = [...new Set(asked.map((a) => a.slice(4)))];
    ok(rest.join() === "/v1/r6,/v1/r5,/v1/r4,/v1/r3,/v1/r2,/v1/r1,/v1/r0", `the next crawls ask the rest, none twice in a week (${rest.join()})`);
  }

  // --- 7
  for (const [name, status, gaps] of [["a 200", 200, [7, 7, 12, 14, 14]], ["a 410", 410, [7, 7, 12, 14, 14]], ["a 503", 503, [7, 7, 7, 7]]]) {
    _resetGoneRoutes();
    const D = `https://seller-${status}.com`;
    manifest(D, ["/v1/a"]);
    answer = () => live402();
    await crawl(D);
    t += 8 * DAY;
    asked.length = 0;
    const sent = [];
    let hide = true;
    let reads = priceReads();
    const crawlOnce = async () => { await crawl(D); if (priceReads() > reads) { sent.push(t); reads = priceReads(); } };
    answer = () => new Response("{}", { status: hide ? 410 : status });
    await crawlOnce(); hide = false;
    for (let h = 0; h < 70 * 24; h += 6) { t += 6 * HOUR; await crawlOnce(); }
    // A listed route that answered a server error keeps the one retry the page names; a hidden one (here the first 30 days) keeps none.
    const days = sent.slice(1).map((x, i) => (x - sent[i]) / DAY);
    ok(days.length >= 4 && days.every((d, i) => d >= (gaps[i] ?? 7) || (status === 503 && i >= 4 && days[i - 1] >= 7)), `${name} at every re-ask for ten weeks: the route is sent nothing sooner than /crawler promises (days between: ${days.join(", ")})`);
  }
  // A mark that lapses right after a re-ask hands that ask to the row.
  {
    _resetGoneRoutes();
    const rows = () => [{ seller: "seller-e.com", route: "/v1/a", method: "GET", slug: "a", price: null, paid: true, networks: [], declared: true, provenance: "manifest" }];
    const E = "https://seller-e.com", until = t + 9 * DAY;
    answer = () => live402();
    _applyGoneRoutesForTest({ [`${E} GET /v1/a`]: { at: t - 31 * DAY, kind: "410", asked: t - 2 * DAY, refusals: 3, refusedUntil: until } });
    asked.length = 0;
    const back = rows();
    await idx.enrichLiveQuotes(back, E);
    ok(back.length === 1 && asked.length === 0 && back[0].unpaidAskedAt === t - 2 * DAY && back[0].quoteRefusedUntil === until && back[0].quoteRefusals === 3, `a route back after the 30 days keeps when it was last asked and how long it waits (${asked.length} requests, ${back[0]?.unpaidAskedAt === t - 2 * DAY}, ${back[0]?.quoteRefusals})`);
    t = until + HOUR;
    await idx.enrichLiveQuotes(rows(), E);
    ok(asked.length === 1, "and is asked once that wait is over");
  }
} finally { Date.now = realNow; console.log = log; }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

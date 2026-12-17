#!/usr/bin/env node
// A seller's price belongs to the verb it was written for. A seller that
// serves a free GET and a priced POST on one path was listed with the POST's
// price on the GET row too (the manifest pass lent a path's price to every
// verb on it, and a single manifest entry filled every OpenAPI verb on its
// path), so the paywall probe, which asks a GET first, read the free GET's
// 200 and stored the seller's paywall as `answered_free`. The probe also
// picked a row the seller itself marks free (`paid: false`) whenever it
// carried a price.
//
// Offline: the REAL crawl pipeline (crawlSeller -> probePaywall) runs, with
// the documents through the crawl seam and probes through the probe seam onto
// one loopback listener (port 0) that plays every seller host, as
// scripts/test-paywall-probe-examples.js does.
//
// What is pinned:
//   * a manifest that names GET (no price) and POST (priced) on one path
//     lists the GET unpriced, and the paywall probe asks the POST and reads 402;
//   * an OpenAPI that marks the GET free (x-payment-required: false) beside a
//     manifest entry for the POST: the GET stays unpriced, and the probe reads 402;
//   * the paywall order never picks a row marked `paid: false`, priced or not;
//   * CONTROLS: verb lines with no price plus one priced entry that names no
//     verb still price every verb; a manifest entry whose verb was inferred
//     still fills every OpenAPI verb on its path; a seller whose GET is paid
//     is probed on the GET as before.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
Object.assign(process.env, ownStoreEnv("index-method-price"));
process.env.X402_INDEX_CRAWL = "off";
process.env.X402_PAYWALL_PROBES_PER_CYCLE = "1";
process.env.X402_PAYWALL_RECHECKS_PER_CYCLE = "2";
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.REMOVED_ORIGINS_FILE = join(mkdtempSync(join(tmpdir(), "index-method-price-")), "removed-origins.json");
}
const { createServer } = await import("node:http");
const {
  normaliseManifestTools, mergeManifestIntoTools, paywallProbeOrder, carryForwardLearnedQuotes,
  __setCrawlFetchForTest, __setProbeFetchForTest, __crawlSellerForTest, __testResetSubmitted, __resetRobotsCacheForTest,
  __resetPaywallProbeForTest, _cacheForTests,
} = await import("../src/x402-index.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const show = (rows) => rows.map((t) => `${t.method} ${t.route} ${t.price ?? "-"}${t.paid === false ? " free" : ""}`).join(", ");
const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x" + "c3".repeat(20), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];

// ---------------------------------------------------------------- pure rules
{
  const o = "https://unit.example.test";
  // The manifest names both verbs, prices only the POST.
  const rows = normaliseManifestTools({ x402Version: 2, resources: [
    { resource: `${o}/v1/x`, method: "GET", description: "Read the thing (free)." },
    { resource: `${o}/v1/x`, method: "POST", description: "Make the thing.", price: "$0.01", accepts },
  ] }, o);
  const get = rows.find((t) => t.method === "GET"), post = rows.find((t) => t.method === "POST");
  ok(get && !get.price, `the free GET does not borrow the POST's price (${show(rows)})`);
  ok(post && post.price === "$0.01" && post.networks?.includes("eip155:8453"), "the POST keeps its own price and chains");

  // CONTROL: verb lines with no price, one priced entry on the path that
  // names no verb: every verb borrows it, as before.
  const lent = normaliseManifestTools({ x402Version: 2, resources: ["GET /v1/w", "POST /v1/w"], endpoints: [{ path: "/v1/w?plan=basic", price: "$0.02" }] }, o);
  const lentVerbs = lent.filter((t) => t.route === "/v1/w");
  ok(lentVerbs.length === 2 && lentVerbs.every((t) => t.price === "$0.02"), `a price that names no verb still prices every verb on the path (${show(lent)})`);
  // The same lines with the priced entry naming POST: the GET line stays unpriced.
  const named = normaliseManifestTools({ x402Version: 2, resources: ["GET /v1/w", "POST /v1/w"], endpoints: [{ path: "/v1/w?plan=basic", method: "POST", price: "$0.02" }] }, o);
  ok(!named.find((t) => t.method === "GET" && t.route === "/v1/w").price && named.find((t) => t.method === "POST" && t.route === "/v1/w").price === "$0.02", `a price written for POST is the POST line's alone (${show(named)})`);

  // OpenAPI rows (a free GET, an unpriced POST) and one manifest entry for the POST.
  const openapi = () => [
    { seller: o, method: "GET", route: "/v1/y", paid: false, price: null },
    { seller: o, method: "POST", route: "/v1/y", paid: true, price: null },
  ];
  const one = normaliseManifestTools({ x402Version: 2, resources: [{ resource: `${o}/v1/y`, method: "POST", price: "$0.01", accepts, description: "Make y." }] }, o);
  const merged = mergeManifestIntoTools(one, openapi());
  const mg = merged.find((t) => t.method === "GET"), mp = merged.find((t) => t.method === "POST");
  ok(mg && !mg.price && !(mg.networks || []).length && mg.paid === false, `a manifest entry for the POST leaves the free GET unpriced (${show(merged)})`);
  ok(mg.description === "Make y.", "the GET still takes the entry's words");
  ok(mp && mp.price === "$0.01" && mp.networks?.includes("eip155:8453"), "the POST takes the entry's price and chains");

  // CONTROL: an entry whose verb was inferred (named none) fills every verb.
  const inferred = normaliseManifestTools({ x402Version: 2, resources: [{ resource: `${o}/v1/y`, price: "$0.03", accepts }] }, o);
  ok(inferred.length === 1 && inferred[0].methodInferred === true, "precondition: the entry's verb is inferred");
  const both = mergeManifestIntoTools(inferred, [{ seller: o, method: "GET", route: "/v1/y", price: null }, { seller: o, method: "POST", route: "/v1/y", price: null }]);
  ok(both.every((t) => t.price === "$0.03"), `an entry that names no verb fills every verb on the path as before (${show(both)})`);
  // ...but never onto a row the seller marks free.
  const freeKept = mergeManifestIntoTools(inferred, openapi());
  ok(!freeKept.find((t) => t.method === "GET").price && freeKept.find((t) => t.method === "POST").price === "$0.03", `never onto a row marked free (${show(freeKept)})`);

  // The paywall order: a priced row the seller marks free is never picked.
  const S = "https://order.example.test";
  const order = paywallProbeOrder([
    { seller: S, method: "GET", route: "/v1/z", price: "$0.01", paid: false },
    { seller: S, method: "POST", route: "/v1/z", price: "$0.01" },
  ]);
  ok(order.map((t) => `${t.method} ${t.route}`).join(",") === "POST /v1/z", `a row marked paid:false is never the paywall probe's pick (${order.map((t) => `${t.method} ${t.route}`).join(",")})`);
  const control = paywallProbeOrder([{ seller: S, method: "GET", route: "/v1/z", price: "$0.01" }, { seller: S, method: "POST", route: "/v1/z", price: "$0.01" }]);
  ok(control.map((t) => t.method).join(",") === "GET,POST", "CONTROL: a paid GET is still asked first");
}

// ---------------------------------------------------------------- what a crawl remembers
// The quote a live 402 taught the POST is never carried onto the free GET of
// the same path, and a GET that took one before this rule gives it back.
{
  const o = "https://carry.example.test", R = "/v1/n", NET = ["eip155:8453"], now = Date.now();
  const post = () => ({ seller: o, method: "POST", route: R, price: "$0.001", networks: NET, quoteSource: "live-402", quoteObservedAt: now - 3600_000, networksVerifiedAt: now - 3600_000, networksVerifiedMethod: "POST" });
  const freeGet = (x = {}) => ({ seller: o, method: "GET", route: R, price: null, paid: false, ...x });
  const pick = (rows, m) => rows.find((t) => t.method === m);
  let rows = carryForwardLearnedQuotes([freeGet(), { seller: o, method: "POST", route: R, price: null, paid: true }], { tools: [post()] });
  ok(!pick(rows, "GET").price && !pick(rows, "GET").networks && !pick(rows, "GET").quoteSource && pick(rows, "POST").price === "$0.001", `a free GET takes no price or chains from the POST's live quote; the POST keeps its own (${show(rows)})`);
  const wrong = () => freeGet({ price: "$0.001", networks: NET, quoteSource: "live-402", quoteObservedAt: now - 3600_000, documentedNetworks: [] });
  rows = carryForwardLearnedQuotes([freeGet()], { tools: [wrong(), post()] });
  ok(!rows[0].price && !rows[0].networks, `a free GET remembered with the POST's price loses it on the next crawl (${show(rows)})`);
  rows = carryForwardLearnedQuotes([wrong()], { tools: [wrong(), post()] });
  ok(!rows[0].price && !rows[0].networks && !rows[0].quoteSource && rows[0].paid === false, `and so does a row reused as it was kept (${show(rows)})`);
  // A GET whose own 402 was read keeps it, whatever the document leaves unsaid.
  const ownRead = { ...post(), method: "GET", networksVerifiedMethod: "GET", price: "$0.005" };
  rows = carryForwardLearnedQuotes([freeGet()], { tools: [ownRead, post()] });
  ok(rows[0].price === "$0.005", `CONTROL: a price the GET's own 402 named stands (${show(rows)})`);
  // A GET no document marks and no read has answered still takes the route's quote.
  rows = carryForwardLearnedQuotes([{ seller: o, method: "GET", route: R, price: null }], { tools: [post()] });
  ok(rows[0].price === "$0.001", "CONTROL: a row nothing marks free is priced from the route's quote as before");
  // One that answered 200 when last asked is never priced by its sibling, also past the answer's window.
  const answered = { seller: o, method: "GET", route: R, price: null, paid: false, quoteSource: "live-200", freeObservedAt: now - 30 * 86400_000, quoteObservedAt: now - 30 * 86400_000 };
  let prev = [answered, post()];
  for (let i = 0; i < 3; i++) prev = carryForwardLearnedQuotes([{ seller: o, method: "GET", route: R, price: null }, { seller: o, method: "POST", route: R, price: null }], { tools: prev });
  ok(!pick(prev, "GET").price && pick(prev, "GET").paid === undefined && pick(prev, "POST").price === "$0.001", `a GET last seen free stays unpriced over later crawls until it is read again (${show(prev)})`);
}

// ---------------------------------------------------------------- loopback sellers
const behavior = new Map();
const offers = new Map(); // host -> the PAYMENT-REQUIRED header its 402s carry
const paywallSeen = new Map();
const server = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const [, host, ...rest] = u.pathname.split("/");
  const path = `/${rest.join("/")}`;
  req.resume();
  req.on("end", () => {
    if (req.headers["x-paywall-probe"] === "1") {
      const list = paywallSeen.get(host) || [];
      list.push(`${req.method} ${path}`);
      paywallSeen.set(host, list);
    }
    const fn = behavior.get(host);
    const status = fn ? fn(req.method, path) : 404;
    res.writeHead(status, { "content-type": "application/json", ...(status === 402 && offers.has(host) ? { "payment-required": offers.get(host) } : {}) });
    res.end(JSON.stringify(status === 402 ? { error: "payment required" } : { ok: status === 200 }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const loop = `http://127.0.0.1:${server.address().port}`;
__setProbeFetchForTest((url, opts) => {
  const u = new URL(url);
  if (!u.hostname.endsWith(".example.test")) return Promise.reject(Object.assign(new Error(`left the test hosts: ${url}`), { code: "ENOTFOUND" }));
  const target = new URL(loop);
  target.pathname = `/${u.hostname}${u.pathname}`;
  target.search = u.search;
  const isPaywall = /\bprobePaywall\b/.test(String(new Error().stack));
  return fetch(target, { ...opts, headers: { ...(opts?.headers || {}), ...(isPaywall ? { "x-paywall-probe": "1" } : {}) }, redirect: "manual" });
});
const served = new Map();
__setCrawlFetchForTest(async (url) => {
  if (url.endsWith("/robots.txt")) return { html: "User-agent: *\nAllow: /\n", finalUrl: url, validators: null };
  const hit = served.get(url);
  if (!hit) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422 });
  return { html: JSON.stringify(hit), finalUrl: url, validators: null };
});
__testResetSubmitted();
const hostOf = (o) => new URL(o).hostname;
const crawl = async (o) => { __resetRobotsCacheForTest(); __resetPaywallProbeForTest({ cursor: 1 }); await __crawlSellerForTest(o, { forcePaywall: true }); return _cacheForTests().get(o); };
// The real case's shape: GET free, POST priced, same path.
const FREE_GET_PAID_POST = (method, path) => (path === "/v1/thing" ? (method === "GET" ? 200 : method === "POST" ? 402 : 405) : 404);

// 1. The manifest names both verbs and prices only the POST.
{
  const o = "https://both-verbs.example.test";
  served.set(`${o}/.well-known/x402`, { x402Version: 2, name: "Both verbs", resources: [
    { resource: `${o}/v1/thing`, method: "GET", description: "Read the thing (free)." },
    { resource: `${o}/v1/thing`, method: "POST", description: "Make the thing.", price: "$0.01", accepts },
  ] });
  behavior.set(hostOf(o), FREE_GET_PAID_POST);
  const v = await crawl(o);
  const get = v?.tools?.find((t) => t.method === "GET" && t.route === "/v1/thing");
  ok(get && !get.price, `the free GET is listed without the POST's price (${show(v?.tools || [])})`);
  ok(v?.paywall?.ok === true && v.paywall.status === 402 && v.paywall.reason === undefined, `the paywall reads the POST's 402, not answered_free (${JSON.stringify(v?.paywall)})`);
  ok((paywallSeen.get(hostOf(o)) || []).join(",") === "POST /v1/thing", `one paywall request, to the POST (${(paywallSeen.get(hostOf(o)) || []).join(",")})`);
}

// 2. The OpenAPI marks the GET free; the manifest prices the POST.
{
  const o = "https://openapi-free-get.example.test";
  served.set(`${o}/.well-known/x402`, { x402Version: 2, name: "OpenAPI free GET", resources: [
    { resource: `${o}/v1/thing`, method: "POST", description: "Make the thing.", price: "$0.01", accepts },
  ] });
  served.set(`${o}/openapi.json`, { openapi: "3.0.0", info: { title: "t", version: "1" }, servers: [{ url: o }], paths: { "/v1/thing": {
    get: { summary: "Read the thing.", "x-payment-required": false, responses: { 200: { description: "ok" } } },
    post: { summary: "Make the thing.", "x-payment-required": true, responses: { 402: { description: "pay" } } },
  } } });
  behavior.set(hostOf(o), FREE_GET_PAID_POST);
  const v = await crawl(o);
  const get = v?.tools?.find((t) => t.method === "GET" && t.route === "/v1/thing");
  ok(!get || !get.price, `the GET the OpenAPI marks free carries no price (${show(v?.tools || [])})`);
  ok(v?.paywall?.ok === true && v.paywall.status === 402, `the paywall reads the POST's 402 (${JSON.stringify(v?.paywall)})`);
  ok(!(paywallSeen.get(hostOf(o)) || []).includes("GET /v1/thing"), "the free GET is never the paywall probe's request");
}

// 2b. No document prices the POST: its price is the one its live 402 names, and
// the free GET of the same path stays unpriced over the crawls that follow.
{
  const o = "https://learned-post.example.test";
  const offer = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: `${o}/v1/thing` }, accepts })).toString("base64");
  served.set(`${o}/openapi.json`, { openapi: "3.0.0", info: { title: "t", version: "1" }, servers: [{ url: o }], paths: { "/v1/thing": {
    get: { summary: "Read the terms.", responses: { 200: { description: "ok" } } },
    post: { summary: "Make the thing.", "x-payment-required": true, responses: { 402: { description: "pay" } } },
  } } });
  behavior.set(hostOf(o), FREE_GET_PAID_POST);
  offers.set(hostOf(o), offer);
  let v = null;
  for (let i = 0; i < 3; i++) v = await crawl(o);
  const get = v?.tools?.find((t) => t.method === "GET"), post = v?.tools?.find((t) => t.method === "POST");
  ok(post?.quoteSource === "live-402" && post.price, `precondition: the POST's price was learned from its 402 (${show(v?.tools || [])})`);
  ok(get && get.paid === false && !get.price && !(get.networks || []).length, `the free GET stays unpriced, crawl after crawl (${show(v?.tools || [])})`);
}

// 3. CONTROL: a seller whose GET is the paid verb is probed on the GET.
{
  const o = "https://paid-get.example.test";
  served.set(`${o}/.well-known/x402`, { x402Version: 2, name: "Paid GET", resources: [
    { resource: `${o}/v1/thing`, method: "GET", description: "Read the thing.", price: "$0.01", accepts },
    { resource: `${o}/v1/thing`, method: "POST", description: "Make the thing.", price: "$0.02", accepts },
  ] });
  behavior.set(hostOf(o), (method, path) => (path === "/v1/thing" ? 402 : 404));
  const v = await crawl(o);
  ok(v?.paywall?.ok === true && (paywallSeen.get(hostOf(o)) || [])[0] === "GET /v1/thing", `a paid GET is asked first, as before (${(paywallSeen.get(hostOf(o)) || []).join(",")})`);
}

server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

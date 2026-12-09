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
  normaliseManifestTools, mergeManifestIntoTools, paywallProbeOrder,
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
  ok(get && !get.price && !(get.networks || []).length, `the free GET borrows neither the POST's price nor its chains (${show(rows)})`);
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

// ---------------------------------------------------------------- loopback sellers
const behavior = new Map();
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
    res.writeHead(status, { "content-type": "application/json" });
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

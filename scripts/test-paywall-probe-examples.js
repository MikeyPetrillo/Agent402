#!/usr/bin/env node
// The unpaid paywall probe asks the seller's cheapest paid GET route (else a
// POST, bare), with a GET's own declared example when the crawl recorded one, and
// asks a bounded number of next-cheapest routes when a route refuses the
// request's shape. Before this a GET was asked first at any price, always with
// no parameters (or a `{}` POST body), so a seller that validates its inputs
// before its paywall read probe_malformed on every check, and the public
// reputation method ("the seller's cheapest paid route") was untrue for a
// seller whose cheapest routes are POSTs.
//
// Offline: the REAL crawl pipeline (crawlSeller -> probePaywall) runs, with
// the documents through the crawl seam and probes through the probe seam onto
// one loopback listener (port 0) that plays every seller host. Paywall probes
// are told from quote probes by their caller (the stack), as the sibling
// suite does (scripts/test-index-paywall-recheck.js).
//
// What is pinned:
//   * a GET that answers 400 without its parameters and 402 with them reads
//     402 when its manifest entry declares an example (discovery-extension
//     queryParams), and the stored verdict URL carries no example value;
//   * the same seller re-registering is probed by the same probe;
//   * a GET is probed before a cheaper POST; a POST carries the body the
//     seller publishes for the route (bounded, never one we fill in), so a
//     POST that 400s on `{}` and 402s on its example reads 402; a POST whose
//     example read anything but a 402 is not asked again inside the
//     per-route interval (paywallExampleRunHeld);
//   * a route that keeps refusing the shape moves the probe to the next
//     cheapest, at most PAYWALL_PROBE_MORE_ROUTES more, in price order;
//   * CONTROL: a seller that declares no example is probed with the bare
//     request exactly as before (one request, no query, `{}` for a POST);
//   * an example that is oversized, nested, too long, or names a credential
//     is never sent (the bare request goes instead);
//   * an OpenAPI GET operation's parameter examples become the probe's query.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
Object.assign(process.env, ownStoreEnv("paywall-probe-examples"));
process.env.X402_INDEX_CRAWL = "off";
process.env.X402_PAYWALL_PROBES_PER_CYCLE = "1";
process.env.X402_PAYWALL_RECHECKS_PER_CYCLE = "2";
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.REMOVED_ORIGINS_FILE = join(mkdtempSync(join(tmpdir(), "paywall-probe-examples-")), "removed-origins.json");
}
const { createServer } = await import("node:http");
const {
  registerOrigin, paywallProbeOrder, paywallProbeRequest, openapiProbeExamples, PAYWALL_PROBE_MORE_ROUTES,
  __setCrawlFetchForTest, __setProbeFetchForTest, __crawlSellerForTest, __testResetSubmitted, __resetRobotsCacheForTest,
  __resetForcedCrawlForTest, __resetPaywallProbeForTest, _cacheForTests,
} = await import("../src/x402-index.js");
const { probeQueryFromExample, openapiQueryExample, boundedProbeExample, isCredentialKey, noteProbeExample, MAX_QUERY_VALUE_CHARS, MAX_EXAMPLE_BYTES } = await import("../src/probe-example.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

// ---------------------------------------------------------------- pure rules
{
  ok(PAYWALL_PROBE_MORE_ROUTES === 2, "at most two more routes per check");
  const q = probeQueryFromExample(JSON.stringify({ a_hz: 72000000, b: "x y", on: true }));
  ok(JSON.stringify(q) === JSON.stringify([["a_hz", "72000000"], ["b", "x y"], ["on", "true"]]), `a flat example becomes query pairs (${JSON.stringify(q)})`);
  ok(probeQueryFromExample(JSON.stringify({ a: { b: 1 } })) === null, "a nested value refuses the query example whole");
  ok(probeQueryFromExample(JSON.stringify({ a: [1, 2] })) === null, "an array value refuses it");
  ok(probeQueryFromExample(JSON.stringify({ a: "x".repeat(MAX_QUERY_VALUE_CHARS + 1) })) === null, "an over-long value refuses it");
  ok(probeQueryFromExample(JSON.stringify(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`p${i}`, i])))) === null, "more than 16 parameters refuse it");
  ok(probeQueryFromExample(JSON.stringify({ "bad name": 1 })) === null, "a name outside the parameter charset refuses it");
  ok(probeQueryFromExample(JSON.stringify({ api_key: "sk_live_x", q: 1 })) === null, "a credential-named key refuses it");
  ok(probeQueryFromExample("not json") === null && probeQueryFromExample("[1]") === null && probeQueryFromExample("{}") === null, "text that is not an object with fields gives no query");
  ok(JSON.stringify(probeQueryFromExample(JSON.stringify({ a: 1, extra: 2 }), { allow: new Set(["a"]) })) === JSON.stringify([["a", "1"]]), "only the declared names are sent when the route declares them");
  ok(isCredentialKey("Api-Key") && isCredentialKey("access_token") && !isCredentialKey("token") && !isCredentialKey("symbol"), "credential names are matched without separators; `token` is not one");
  ok(boundedProbeExample({ password: "x" }) === null && boundedProbeExample({ q: { client_secret: "x" } }) === null, "a body example naming a credential anywhere is refused");
  ok(boundedProbeExample({ token: "USDC", amount: 1 }) === JSON.stringify({ token: "USDC", amount: 1 }), "an ordinary body example is kept");

  // Route order: a GET first, then price.
  const S = "https://order.example.test";
  const row = (method, route, price) => ({ seller: S, method, route, price });
  const order = paywallProbeOrder([row("GET", "/dear", "$0.05"), row("POST", "/cheap-post", "$0.01"), row("POST", "/tie", "$0.02"), row("GET", "/tie-get", "$0.02"), row("GET", "/free", "$0")]);
  ok(order.map((t) => `${t.method} ${t.route}`).join(",") === "GET /tie-get,GET /dear,POST /cheap-post,POST /tie", `a GET first, then price, free rows out (${order.map((t) => `${t.method} ${t.route}`).join(",")})`);

  // The request built for a route.
  const ex = new Map();
  noteProbeExample(ex, "GET", "/g", JSON.stringify({ x: 1 }));
  noteProbeExample(ex, "POST", "/p", JSON.stringify({ q: "abc" }));
  noteProbeExample(ex, "GET", "/big", JSON.stringify({ x: "y".repeat(400) }));
  const g = paywallProbeRequest(row("GET", "/g", "$0.01"), `${S}/g`, ex);
  ok(g.target === `${S}/g?x=1` && g.routeUrl === `${S}/g` && g.shape === "example", `a GET example becomes the query (${g.target})`);
  const p = paywallProbeRequest(row("POST", "/p", "$0.01"), `${S}/p`, ex);
  ok(p.body === JSON.stringify({ q: "abc" }) && p.shape === "example" && p.target === `${S}/p`, `a POST carries the route's own example as its body (${p.body})`);
  const big = paywallProbeRequest(row("GET", "/big", "$0.01"), `${S}/big`, ex);
  ok(big.target === `${S}/big` && big.shape === "bare", "an over-long GET example is not sent: the bare request goes");
  const free = paywallProbeRequest({ ...row("GET", "/g", "$0.01"), paid: false }, `${S}/g`, ex);
  ok(free.target === `${S}/g`, "a route the seller marks free gets no example");
  const kept = paywallProbeRequest(row("GET", "/g?x=9", "$0.01"), `${S}/g?x=9`, (() => { const m = new Map(); noteProbeExample(m, "GET", "/g?x=9", JSON.stringify({ x: 1, y: 2 })); return m; })());
  ok(kept.target === `${S}/g?x=9&y=2`, `a parameter the route already carries is left alone (${kept.target})`);
  const oversizedBody = new Map([["POST /p", JSON.stringify({ q: "z".repeat(MAX_EXAMPLE_BYTES) })]]);
  const over = paywallProbeRequest(row("POST", "/p", "$0.01"), `${S}/p`, oversizedBody);
  ok(over.body === "{}" && over.shape === "bare" && over.exampleRefused === true, "an oversized body example is not sent: `{}` goes, marked as a refused example");
  const atCap = new Map([["POST /p", JSON.stringify({ q: "z".repeat(MAX_EXAMPLE_BYTES - 8) })]]);
  ok(Buffer.byteLength(atCap.get("POST /p")) === MAX_EXAMPLE_BYTES && paywallProbeRequest(row("POST", "/p", "$0.01"), `${S}/p`, atCap).shape === "example", "an example of exactly the bound is sent");
  const wide = new Map([["POST /p", JSON.stringify({ q: "\u00e9".repeat(MAX_EXAMPLE_BYTES / 2) })]]);
  ok(wide.get("POST /p").length < MAX_EXAMPLE_BYTES && Buffer.byteLength(wide.get("POST /p")) > MAX_EXAMPLE_BYTES && paywallProbeRequest(row("POST", "/p", "$0.01"), `${S}/p`, wide).body === "{}", "the bound is in bytes: a short text of wide characters over it is not sent");
  ok(paywallProbeRequest(row("POST", "/p", "$0.01"), `${S}/p`, new Map([["POST /p", JSON.stringify({ apiKey: "k" })]])).body === "{}", "an example naming a credential is not sent");
  ok(paywallProbeRequest({ ...row("POST", "/p", "$0.01"), paid: false }, `${S}/p`, ex).body === "{}", "a POST the seller marks free gets no example");
  ok(paywallProbeRequest(row("POST", "/p", "$0.01"), `${S}/p`, new Map([["POST /p", "{}"]])).body === "{}", "an empty example is the bare `{}`");
  ok(paywallProbeRequest(row("POST", "/p", "$0.01"), `${S}/p`, new Map([["POST /p", "{not json"]])).body === "{}", "a malformed body example is not sent");
  ok(paywallProbeRequest(row("GET", "/n", "$0.01"), `${S}/n`, null).target === `${S}/n` && paywallProbeRequest(row("POST", "/n", "$0.01"), `${S}/n`, null).body === "{}", "no example: the bare request, as before");

  // OpenAPI: a GET operation's parameter examples, on the caller's path
  // (openapiProbeExamples, the crawl's own walk) into the probe's request.
  const doc = {
    openapi: "3.0.0", servers: [{ url: "https://oa.example.test" }],
    components: { parameters: { Duty: { name: "duty", in: "query", schema: { type: "number", example: 50 } } } },
    paths: {
      "/v1/calc": { parameters: [{ name: "clock", in: "query", example: 72000000 }], get: { parameters: [{ name: "freq", in: "query", examples: { one: { value: 1000 } } }, { $ref: "#/components/parameters/Duty" }, { name: "id", in: "path", example: "p" }] } },
      "/v1/nested": { get: { parameters: [{ name: "f", in: "query", example: { a: 1 } }] } },
      "/v1/secret": { get: { parameters: [{ name: "api_key", in: "query", example: "sk" }] } },
    },
  };
  ok(openapiQueryExample(doc.paths["/v1/calc"].get, doc.paths["/v1/calc"], doc) === JSON.stringify({ clock: 72000000, freq: 1000, duty: 50 }), "an OpenAPI GET's parameter examples make one flat query example (path-level, examples, $ref)");
  ok(openapiQueryExample(doc.paths["/v1/nested"].get, doc.paths["/v1/nested"], doc) === null && openapiQueryExample(doc.paths["/v1/secret"].get, doc.paths["/v1/secret"], doc) === null, "a nested or credential-named parameter example gives none");
  const walked = openapiProbeExamples(doc, "https://oa.example.test", new Map());
  const oa = paywallProbeRequest({ seller: "https://oa.example.test", method: "GET", route: "/v1/calc", price: "$0.01" }, "https://oa.example.test/v1/calc", walked);
  ok(oa.target === "https://oa.example.test/v1/calc?clock=72000000&freq=1000&duty=50", `the crawl's OpenAPI walk feeds the GET probe (${oa.target})`);
}

// ---------------------------------------------------------------- loopback sellers
// Each host's behavior: (method, path, query, body) -> status. Every request a
// paywall probe sends is recorded per host.
const behavior = new Map();
const paywallSeen = new Map(); // host -> [{ method, path, query, body }]
const server = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const [, host, ...rest] = u.pathname.split("/");
  const path = `/${rest.join("/")}`;
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    if (req.headers["x-paywall-probe"] === "1") {
      const list = paywallSeen.get(host) || [];
      list.push({ method: req.method, path, query: u.search, body });
      paywallSeen.set(host, list);
    }
    const fn = behavior.get(host);
    const status = fn ? fn(req.method, path, u.searchParams, body) : 402;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 402 ? { error: "payment required" } : { error: "bad request" }));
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
for (let i = 0; i < 2000; i++) _cacheForTests().set(`https://pad${i}.pad.test`, { manifest: null, tools: [], fetchedAt: Date.now(), error: null, history: [1] });

const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x" + "c3".repeat(20), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
const seller = (name, resources) => {
  const o = `https://${name}.example.test`;
  served.set(`${o}/.well-known/x402`, { x402Version: 2, name: `Seller ${name}`, resources: resources(o) });
  return o;
};
const hostOf = (o) => new URL(o).hostname;
const crawl = async (o) => { __resetRobotsCacheForTest(); __resetPaywallProbeForTest({ cursor: 1 }); await __crawlSellerForTest(o, { forcePaywall: true }); return _cacheForTests().get(o); };
const seen = (o) => paywallSeen.get(hostOf(o)) || [];

// A GET route that checks three numeric parameters before its paywall.
const VALIDATES = (method, path, q) => (method === "GET" && path === "/v1/calc/timer"
  ? (["clock_hz", "freq_hz", "duty_pct"].every((k) => q.has(k) && Number.isFinite(Number(q.get(k)))) ? 402 : 400)
  : 404);
const TIMER_EXAMPLE = { clock_hz: 72000000, freq_hz: 1000, duty_pct: 50 };

// 1. The declared example reaches the seller; the verdict is a 402.
{
  const o = seller("validates", (o) => [{
    resource: `${o}/v1/calc/timer`, method: "GET", description: "Timer settings.", price: "$0.01", accepts,
    extensions: { bazaar: { info: { input: { type: "http", method: "GET", queryParams: TIMER_EXAMPLE } } } },
  }]);
  behavior.set(hostOf(o), VALIDATES);
  const v = await crawl(o);
  ok(v?.paywall?.ok === true && v.paywall.status === 402 && v.paywall.reason === undefined, `a route that 400s bare and 402s with its example reads 402 (${JSON.stringify(v?.paywall)})`);
  const sent = seen(o);
  ok(sent.length === 1 && sent[0].query === "?clock_hz=72000000&freq_hz=1000&duty_pct=50", `one paywall request, with the example's query (${JSON.stringify(sent)})`);
  ok(v.paywall.url === `${o}/v1/calc/timer`, `the stored verdict URL carries no example value (${v.paywall.url})`);
  ok(!JSON.stringify(_cacheForTests().get(o)?.tools || []).includes("72000000"), "no row carries the example");

  // A re-registration (the seller asking us to look again) runs the same probe.
  paywallSeen.delete(hostOf(o));
  __resetForcedCrawlForTest();
  _cacheForTests().get(o).paywall = { ok: null, unknown: true, status: 400, url: `${o}/v1/calc/timer`, at: Date.now(), reason: "probe_malformed", mpp: false };
  const r = await registerOrigin(o, {});
  const after = _cacheForTests().get(o);
  ok(r?.listed === true && after?.paywall?.ok === true && after.paywall.status === 402, `a re-registration re-probes with the example and reads 402 (${JSON.stringify(after?.paywall)})`);
  ok(seen(o).some((s) => s.query.includes("duty_pct=50")), "and the re-registration's probe carried the example");
}

// 2. CONTROL beside it: the same validating route with NO declared example
// reads exactly what it read before (one bare request, probe_malformed).
{
  const o = seller("noexample", (o) => [{ resource: `${o}/v1/calc/timer`, method: "GET", description: "Timer settings.", price: "$0.01", accepts }]);
  behavior.set(hostOf(o), VALIDATES);
  const v = await crawl(o);
  ok(v?.paywall?.ok === null && v.paywall.reason === "probe_malformed" && /a request without parameters/.test(v.paywall.error || ""), `no example: the bare request reads probe_malformed as before (${JSON.stringify(v?.paywall)})`);
  ok(seen(o).length === 1 && seen(o)[0].query === "", "one bare request, no query");
}

// 3. CONTROL: a bare-request seller that answers 402 is unchanged.
{
  const o = seller("bare", (o) => [{ resource: `${o}/v1/quote`, method: "GET", description: "One quote.", price: "$0.005", accepts }]);
  behavior.set(hostOf(o), () => 402);
  const v = await crawl(o);
  ok(v?.paywall?.ok === true && v.paywall.url === `${o}/v1/quote`, `a bare-request seller reads 402 as before (${JSON.stringify(v?.paywall)})`);
  ok(seen(o).length === 1 && seen(o)[0].method === "GET" && seen(o)[0].query === "", "with one bare GET");
  const p = seller("barepost", (o) => [{ resource: `${o}/v1/run`, method: "POST", description: "Run.", price: "$0.005", accepts }]);
  behavior.set(hostOf(p), () => 402);
  const w = await crawl(p);
  ok(w?.paywall?.ok === true && seen(p).length === 1 && seen(p)[0].body === "{}", `a POST with no example still sends \`{}\` (${JSON.stringify(seen(p))})`);
}

// 4. A GET is asked before a cheaper POST.
{
  const o = seller("postcheap", (o) => [
    { resource: `${o}/v1/report`, method: "GET", description: "A report.", price: "$0.05", accepts },
    { resource: `${o}/v1/lookup`, method: "POST", description: "A lookup.", price: "$0.01", accepts, exampleRequest: { part: "abc", count: 2 } },
  ]);
  behavior.set(hostOf(o), () => 402);
  const v = await crawl(o);
  ok(v?.paywall?.ok === true && v.paywall.url === `${o}/v1/report` && seen(o).length === 1 && seen(o)[0].method === "GET", `the GET is the one probed (${JSON.stringify(seen(o))})`);
}

// 5. A route that keeps refusing the shape moves the probe on, cheapest
// first, and the number of routes asked is bounded.
{
  const prices = ["$0.04", "$0.01", "$0.05", "$0.02", "$0.03"];
  const o = seller("allrefuse", (o) => prices.map((price, i) => ({ resource: `${o}/v1/r${i}`, method: "GET", description: `Route ${i}.`, price, accepts })));
  behavior.set(hostOf(o), () => 400);
  const v = await crawl(o);
  const sent = seen(o);
  ok(sent.length === 1 + PAYWALL_PROBE_MORE_ROUTES, `at most ${1 + PAYWALL_PROBE_MORE_ROUTES} paywall requests in one check (${sent.length})`);
  ok(sent.map((s) => s.path).join(",") === "/v1/r1,/v1/r3,/v1/r4", `asked in price order (${sent.map((s) => s.path).join(",")})`);
  ok(v?.paywall?.ok === null && v.paywall.reason === "probe_malformed" && v.paywall.status === 400, `every route refusing the shape is still no verdict (${JSON.stringify(v?.paywall)})`);

  const n = seller("secondok", (o) => [
    { resource: `${o}/v1/a`, method: "GET", description: "A.", price: "$0.01", accepts },
    { resource: `${o}/v1/b`, method: "GET", description: "B.", price: "$0.02", accepts },
    { resource: `${o}/v1/c`, method: "GET", description: "C.", price: "$0.03", accepts },
  ]);
  behavior.set(hostOf(n), (m, path) => (path === "/v1/a" ? 422 : 402));
  const w = await crawl(n);
  ok(w?.paywall?.ok === true && w.paywall.url === `${n}/v1/b` && seen(n).length === 2, `a refused first route moves to the next, which reads 402 (${JSON.stringify(w?.paywall)}, ${seen(n).length} requests)`);

  // Any other answer is the verdict, and stops the check: no second route.
  const f = seller("firstfails", (o) => [
    { resource: `${o}/v1/a`, method: "GET", description: "A.", price: "$0.01", accepts },
    { resource: `${o}/v1/b`, method: "GET", description: "B.", price: "$0.02", accepts },
  ]);
  behavior.set(hostOf(f), (m, path) => (path === "/v1/a" ? 500 : 402));
  const x = await crawl(f);
  ok(x?.paywall?.ok === false && x.paywall.reason === "server_error" && seen(f).length === 1, `a 5xx is the verdict and asks nothing more (${JSON.stringify(x?.paywall)})`);
}

// A verb that changes or removes something is never asked, however cheap; a
// POST whose paywall is down is sent its example once, then held to the
// per-route interval like the live-402 quote probe.
{
  const { paywallProbeOrder } = await import("../src/x402-index.js");
  const row = (method, price) => ({ seller: "https://verbs.example", route: `/v1/${method.toLowerCase()}`, method, price });
  ok(paywallProbeOrder([row("DELETE", "$0.001"), row("PUT", "$0.002"), row("PATCH", "$0.003"), row("POST", "$0.01"), row("GET", "$0.02")]).map((t) => t.method).join() === "GET,POST", "only GET and POST routes are asked, a GET first");
  const o = seller("openpost", (o) => [{ resource: `${o}/v1/send`, method: "POST", description: "Sends.", price: "$0.01", accepts, extensions: { bazaar: { info: { input: { type: "http", method: "POST", bodyType: "json", body: { text: "hi" } } } } } }]);
  behavior.set(hostOf(o), () => 200);
  const v = await crawl(o);
  ok(seen(o).length === 1 && seen(o)[0].body === JSON.stringify({ text: "hi" }), `a POST is sent its own example (${JSON.stringify(seen(o))})`);
  ok(v?.paywall?.ok === false && v.paywall.reason === "answered_free" && v.paywall.probeBody === "example" && !JSON.stringify(v.paywall).includes("hi\\\""), `its verdict records that the example went, never the example (${JSON.stringify(v?.paywall)})`);
  // Scheduled crawls after it: the expired-failure re-check and the rotation do not send it again inside the interval.
  const { ROUTE_PROBE_MIN_INTERVAL_MS } = await import("../src/crawl-cadence.js");
  const cur = _cacheForTests().get(o);
  cur.paywall = { ...cur.paywall, at: Date.now() - 25 * 3_600_000 };
  for (let i = 0; i < 3; i++) { __resetRobotsCacheForTest(); __resetPaywallProbeForTest({ cursor: 0 }); await __crawlSellerForTest(o); }
  ok(seen(o).length === 1, `not sent again inside the per-route interval, re-check and rotation included (${seen(o).length})`);
  cur.paywall = { ..._cacheForTests().get(o).paywall, at: Date.now() - ROUTE_PROBE_MIN_INTERVAL_MS - 60_000 };
  _cacheForTests().get(o).paywall = cur.paywall;
  __resetRobotsCacheForTest(); __resetPaywallProbeForTest({ cursor: 1 });
  await __crawlSellerForTest(o);
  ok(seen(o).length === 2, `past the interval the re-check asks once more (${seen(o).length})`);
  // CONTROL: a 402 with the example is not held.
  const k = seller("postok", (o) => [{ resource: `${o}/v1/send`, method: "POST", description: "Sends.", price: "$0.01", accepts, exampleRequest: { text: "hi" } }]);
  behavior.set(hostOf(k), () => 402);
  await crawl(k);
  const pk = _cacheForTests().get(k);
  ok(pk.paywall.ok === true && pk.paywall.probeBody === "example", "a 402 read with the example is a pass");
  __resetRobotsCacheForTest(); __resetPaywallProbeForTest({ cursor: 0 });
  await __crawlSellerForTest(k);
  ok(seen(k).length === 2, `and stays on the rotation (${seen(k).length} requests)`);
}

// A POST that checks its input before its paywall: 400 to `{}`, 402 to its example.
{
  const POST_VALIDATES = (method, path, q, body) => {
    if (method !== "POST" || path !== "/v1/convert") return 404;
    let b = null; try { b = JSON.parse(body || "null"); } catch { /* not JSON */ }
    return b && Number.isFinite(b.value) && typeof b.from === "string" ? 402 : 400;
  };
  const o = seller("postvalidates", (o) => [{ resource: `${o}/v1/convert`, method: "POST", description: "Convert.", price: "$0.01", accepts, exampleRequest: { value: 25.4, from: "mm" } }]);
  behavior.set(hostOf(o), POST_VALIDATES);
  const v = await crawl(o);
  ok(v?.paywall?.ok === true && v.paywall.status === 402 && v.paywall.reason === undefined, `a POST that 400s on \`{}\` and 402s on its declared example reads a pass (${JSON.stringify(v?.paywall)})`);
  ok(seen(o).length === 1 && seen(o)[0].body === JSON.stringify({ value: 25.4, from: "mm" }), `in one request carrying the example (${JSON.stringify(seen(o))})`);
  // CONTROL: the same route with no example reads probe_malformed, one `{}` request, as before.
  const n = seller("postnoexample", (o) => [{ resource: `${o}/v1/convert`, method: "POST", description: "Convert.", price: "$0.01", accepts }]);
  behavior.set(hostOf(n), POST_VALIDATES);
  const w = await crawl(n);
  ok(w?.paywall?.ok === null && w.paywall.reason === "probe_malformed" && /an empty JSON body\)/.test(w.paywall.error || "") && seen(n).length === 1 && seen(n)[0].body === "{}", `no example: one \`{}\` and probe_malformed, as before (${JSON.stringify(w?.paywall)})`);
  // The seller's own example still refused: the 400 rule stands, named as the example.
  const b = seller("postbadexample", (o) => [{ resource: `${o}/v1/convert`, method: "POST", description: "Convert.", price: "$0.01", accepts, exampleRequest: { value: "x" } }]);
  behavior.set(hostOf(b), POST_VALIDATES);
  const x = await crawl(b);
  ok(x?.paywall?.ok === null && x.paywall.reason === "probe_malformed" && /the route's own declared example/.test(x.paywall.error || "") && seen(b).length === 1, `a 400 to the seller's own example is still no verdict, and says the example went (${JSON.stringify(x?.paywall)})`);
  // An example over the bound in the document is never sent: `{}` goes.
  const big = seller("postbig", (o) => [{ resource: `${o}/v1/convert`, method: "POST", description: "Convert.", price: "$0.01", accepts, exampleRequest: { value: 1, from: "z".repeat(MAX_EXAMPLE_BYTES) } }]);
  behavior.set(hostOf(big), POST_VALIDATES);
  const y = await crawl(big);
  ok(seen(big).length === 1 && seen(big)[0].body === "{}" && y?.paywall?.reason === "probe_malformed" && /an empty JSON body/.test(y.paywall.error || ""), `an oversize example is not sent: one \`{}\`, read as our malformed request (${JSON.stringify(seen(big)).slice(0, 120)})`);
  // CONTROL: a GET probe is unchanged byte for byte (no body, the example's query).
  const g = seller("getcontrol", (o) => [{ resource: `${o}/v1/calc/timer`, method: "GET", description: "Timer.", price: "$0.01", accepts, extensions: { bazaar: { info: { input: { type: "http", method: "GET", queryParams: TIMER_EXAMPLE } } } } }]);
  behavior.set(hostOf(g), VALIDATES);
  await crawl(g);
  ok(JSON.stringify(seen(g)) === JSON.stringify([{ method: "GET", path: "/v1/calc/timer", query: "?clock_hz=72000000&freq_hz=1000&duty_pct=50", body: "" }]), `CONTROL: a GET probe is the same one request as before (${JSON.stringify(seen(g))})`);
}

// A long list: the probe's pick and the passes before the quote probes run over
// several turns, and give what they give in one.
{
  const { paywallProbeOrder, enrichLiveQuotes, __setCrawlWalkObserverForTest, __setCrawlWalkSliceForTest } = await import("../src/x402-index.js");
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const rowsOf = (n) => Array.from({ length: n }, () => ({ seller: "https://many.example", method: ["GET", "POST", "PUT"][rnd(3)], route: `/r/${rnd(n)}`, price: ["$0", "$0.01", "$0.02", "$0.03", "a sentence"][rnd(5)] }));
  const key = (l) => l.map((t) => `${t.method} ${t.route} ${t.price}`).join(",");
  let same = 0;
  for (let i = 0; i < 300; i++) { const l = rowsOf(1 + rnd(60)); if (key(paywallProbeOrder(l, 3)) === key(paywallProbeOrder(l).slice(0, 3))) same++; }
  ok(same === 300, `the first routes read without sorting the list are the sorted list's first (${same} of 300 lists)`);
  const turnsFor = async (n) => { let turns = 0; const rows = rowsOf(n); await enrichLiveQuotes(rows, "https://many.example", { maxProbes: 0, laneTurn: async () => { turns++; }, candidatePass: async () => [] }); return turns; };
  const long = await turnsFor(2500), short = await turnsFor(50);
  ok(short === 1 && long >= 4, `a long list's passes before the quote probes each take a turn (${long}; a short one takes ${short})`);
  const o = seller("manyrows", (o) => [{ resource: `${o}/v1/r0`, method: "GET", description: "Row 0.", price: "$0.01", accepts }]);
  // A manifest lists at most 1,000 rows; the long list is the OpenAPI document's.
  served.set(`${o}/openapi.json`, { openapi: "3.1.0", info: { title: "Many", version: "1" }, paths: Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [`/v1/r${i}`, { get: { summary: `Row ${i}`, "x-payment-info": { price: "0.01", currency: "USDC", network: "base" } } }])) });
  behavior.set(hostOf(o), () => 402);
  let slices = 0;
  __setCrawlWalkObserverForTest((name) => { if (name === "paywall-pick") slices++; });
  const was = __setCrawlWalkSliceForTest(0);
  let v;
  try { v = await crawl(o); } finally { __setCrawlWalkSliceForTest(was); __setCrawlWalkObserverForTest(null); }
  ok(v?.paywall?.ok === true && slices > 3, `a long list's paywall route is picked over several turns (${slices})`);
}

// 6. An example outside the bounds is never sent.
{
  const cases = [
    ["nested", { clock_hz: { v: 1 }, freq_hz: 1000, duty_pct: 50 }],
    ["toolong", { clock_hz: "9".repeat(MAX_QUERY_VALUE_CHARS + 1), freq_hz: 1000, duty_pct: 50 }],
    ["credential", { clock_hz: 72000000, freq_hz: 1000, duty_pct: 50, api_key: "sk_live_abc" }],
    ["oversized", { clock_hz: 72000000, freq_hz: 1000, duty_pct: 50, pad: "x".repeat(MAX_EXAMPLE_BYTES) }],
  ];
  for (const [name, example] of cases) {
    const o = seller(`bad-${name}`, (o) => [{
      resource: `${o}/v1/calc/timer`, method: "GET", description: "Timer settings.", price: "$0.01", accepts,
      extensions: { bazaar: { info: { input: { type: "http", method: "GET", queryParams: example } } } },
    }]);
    behavior.set(hostOf(o), VALIDATES);
    const v = await crawl(o);
    const sent = seen(o);
    ok(sent.length === 1 && sent[0].query === "" && v?.paywall?.reason === "probe_malformed", `a ${name} example is not sent: the bare request goes (${JSON.stringify(sent.map((s) => s.query))})`);
  }
}

// 7. An example written as the whole request (`{ method, url }`, the seller's
// own listing, `services[].example`): its URL's query is the probe's query.
// Before, the envelope itself was the example, its keys (`method`, `url`) were
// sent as the query, and the route read probe_malformed on every check.
{
  const { manifestEntryExample, requestEnvelopePart, exampleFromJsonSchema } = await import("../src/probe-example.js");
  const envelopeSeller = (name, exampleOf) => {
    const o = `https://${name}.example.test`;
    served.set(`${o}/.well-known/x402`, { name: `Seller ${name}`, services: [
      { id: "timer", method: "GET", endpoint: `${o}/v1/calc/timer`, price: "$0.01", currency: "USDC", example: exampleOf(o) },
    ] });
    return o;
  };
  const o = envelopeSeller("envelope", (o) => ({ method: "GET", url: `${o}/v1/calc/timer?clock_hz=72000000&freq_hz=1000&duty_pct=50` }));
  behavior.set(hostOf(o), VALIDATES);
  const v = await crawl(o);
  const sent = seen(o);
  ok(v?.paywall?.ok === true && v.paywall.status === 402, `a request-shaped example's query reaches the route and it reads 402 (${JSON.stringify(v?.paywall)})`);
  ok(sent.length === 1 && sent[0].query === "?clock_hz=72000000&freq_hz=1000&duty_pct=50", `one request, the example URL's own query (${JSON.stringify(sent)})`);
  ok(v.paywall.url === `${o}/v1/calc/timer`, "the stored verdict URL carries no example value");

  // Pure rules of the envelope reading.
  const O = "https://h.example.test";
  ok(manifestEntryExample({ example: { method: "POST", url: `${O}/v1/run`, content_type: "application/json", body: { value: 25.4, from: "mm" } } }, "POST", { path: "/v1/run", origin: O }) === JSON.stringify({ value: 25.4, from: "mm" }), "a POST envelope gives its body");
  ok(manifestEntryExample({ example: { method: "POST", url: `${O}/v1/run`, body: JSON.stringify({ a: 1 }) } }, "POST", { path: "/v1/run", origin: O }) === JSON.stringify({ a: 1 }), "a body written as JSON text is read");
  ok(manifestEntryExample({ example: { method: "POST", url: `${O}/v1/run` }, exampleRequest: undefined }, "GET", { path: "/v1/run", origin: O }) === null, "an envelope for another verb is never sent as an input");
  ok(manifestEntryExample({ example: { method: "GET", url: `${O}/v1/run` } }, "GET", { path: "/v1/run", origin: O }) === null, "an envelope with no query gives nothing, not itself");
  ok(manifestEntryExample({ example: { method: "GET", path: "/v1/run?a=1&b=x" } }, "GET", { path: "/v1/run", origin: O }) === JSON.stringify({ a: "1", b: "x" }), "a host-relative path is read like a URL");
  // CONTROLS: an object that is not this entry's request stays the input it was.
  ok(manifestEntryExample({ example: { method: "GET", url: "https://other.example/v1/run?a=1" } }, "POST", { path: "/v1/run", origin: O }) === JSON.stringify({ method: "GET", url: "https://other.example/v1/run?a=1" }), "CONTROL: a URL on another host is an input (a fetch tool's body), as before");
  ok(manifestEntryExample({ example: { method: "GET", url: `${O}/v1/elsewhere` } }, "POST", { path: "/v1/run", origin: O }) === JSON.stringify({ method: "GET", url: `${O}/v1/elsewhere` }), "CONTROL: a URL naming another path is an input, as before");
  ok(manifestEntryExample({ example: { url: `${O}/v1/run`, depth: 2 } }, "POST", { path: "/v1/run", origin: O }) === JSON.stringify({ url: `${O}/v1/run`, depth: 2 }), "CONTROL: a key outside the request keys keeps it an input");
  ok(manifestEntryExample({ example: { method: "GET", url: `${O}/v1/run?a=1` } }, "GET") === JSON.stringify({ method: "GET", url: `${O}/v1/run?a=1` }), "CONTROL: with no path given nothing is read as a request");
  ok(manifestEntryExample({ exampleRequest: { q: "abc" } }, "POST", { path: "/v1/run", origin: O }) === JSON.stringify({ q: "abc" }), "CONTROL: an ordinary example is unchanged");
  ok(typeof requestEnvelopePart({ q: 1 }, "GET", "/v1/run", O) === "symbol", "a plain input is not an envelope");

  // Input schema: each required field's declared value, never a made-up one.
  const schema = { type: "object", required: ["value", "from", "to"], properties: { value: { type: "number", examples: [25.4] }, from: { type: "string", enum: ["mm", "in"] }, to: { type: "string", default: "in" }, note: { type: "string" } } };
  ok(JSON.stringify(exampleFromJsonSchema(schema, null)) === JSON.stringify({ value: 25.4, from: "mm", to: "in" }), "a schema's required fields take their example, enum and default");
  ok(exampleFromJsonSchema({ ...schema, properties: { ...schema.properties, value: { type: "number", minimum: 1 } } }, null) === null, "a required field with no declared value gives no example");
  ok(exampleFromJsonSchema({ type: "object", properties: { a: { default: 1 } } }, null) === null, "a schema with no required field gives none (the bare request already fits it)");
  ok(exampleFromJsonSchema({ type: "object", required: ["password"], properties: { password: { default: "x" } } }, null) === null, "a credential-named field gives none");
  ok(manifestEntryExample({ inputSchema: schema }, "POST", { path: "/v1/run", origin: O }) === JSON.stringify({ value: 25.4, from: "mm", to: "in" }), "a manifest entry's input schema gives its example when it publishes none");
  const opDoc = { paths: { "/v1/run": { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Run" } } } } } }, "/v1/q": { get: { parameters: [{ in: "query", name: "mode", required: true, schema: { type: "string", enum: ["fast", "slow"] } }, { in: "query", name: "opt", schema: { type: "string", default: "x" } }] } } }, components: { schemas: { Run: schema } } };
  const { openapiOperationExample } = await import("../src/probe-example.js");
  ok(openapiOperationExample(opDoc.paths["/v1/run"].post, opDoc) === JSON.stringify({ value: 25.4, from: "mm", to: "in" }), "an OpenAPI body schema ($ref) gives its required fields' declared values");
  ok(openapiQueryExample(opDoc.paths["/v1/q"].get, opDoc.paths["/v1/q"], opDoc) === JSON.stringify({ mode: "fast" }), "a required query parameter takes its enum's first value; an optional one with only a default is not sent");

  // Through the crawl: a GET whose OpenAPI declares its required parameters'
  // values (no example) reads 402.
  const s2 = seller("schemaget", (o) => [{ resource: `${o}/v1/calc/timer`, method: "GET", description: "Timer settings.", price: "$0.01", accepts }]);
  served.set(`${s2}/openapi.json`, { openapi: "3.1.0", info: { title: "T", version: "1" }, paths: { "/v1/calc/timer": { get: { summary: "Timer", parameters: ["clock_hz", "freq_hz", "duty_pct"].map((n, i) => ({ in: "query", name: n, required: true, schema: { type: "number", default: [72000000, 1000, 50][i] } })), "x-payment-info": { price: "0.01", currency: "USDC", network: "base" } } } } });
  behavior.set(hostOf(s2), VALIDATES);
  const w = await crawl(s2);
  ok(w?.paywall?.ok === true && seen(s2).length === 1 && seen(s2)[0].query === "?clock_hz=72000000&freq_hz=1000&duty_pct=50", `the schema's declared values reach the route and it reads 402 (${JSON.stringify(seen(s2))})`);

  // CONTROL: the same envelope seller whose route takes no parameters answers
  // 402 with the same one request; a POST carries the envelope's body.
  const p = envelopeSeller("envelopepost", (o) => ({ method: "POST", url: `${o}/v1/calc/timer`, body: { clock_hz: 1 } }));
  served.get(`${p}/.well-known/x402`).services[0].method = "POST";
  behavior.set(hostOf(p), () => 402);
  const x = await crawl(p);
  ok(x?.paywall?.ok === true && seen(p).length === 1 && seen(p)[0].body === JSON.stringify({ clock_hz: 1 }), `a POST's paywall probe sends the envelope's body, one request (${JSON.stringify(seen(p))})`);
}

server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

#!/usr/bin/env node
// Operator lever: remove ONE listed route of one seller
// (POST /__operator/sellers/remove-route, removeSellerRoute in
// src/x402-index.js). Until now the only lever removed a whole origin. A
// route is removed with a "410" gone mark, as the seller's own 410 would set,
// and only when it is neither declared nor paid: the request may come from a
// stranger asking us to take down someone else's listing, so the lever
// refuses everything it cannot prove.
//
// Pinned offline (seeded cache, probes through the probe seam, example.test
// hosts only):
//   * bad input (origin, verb, route) is a 400; a route no row lists is a 404;
//   * REFUSED: a route the origin declares (`declared: true`), a row crawled
//     before that stamp (no field), a route that answers a valid 402 on the
//     live read made now, a 402 we cannot read, an answer that proves nothing
//     (400, 429, 5xx, our read not completing), and a PUT route (never read);
//   * ACCEPTED: an undeclared route that answers 404, and one whose host does
//     not resolve; the row leaves the stored listing, the route reads gone,
//     every other row stays; `dryRun` makes the same live read and removes nothing.
// Booted (port 0): the route answers 404 without the token or with a wrong
// one, reads its body with the token (400 bad input, 404 not listed, 400 for
// a dryRun that is not a boolean), and is listed on /__operator/routes.json.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";

const dir = mkdtempSync(join(tmpdir(), "a402-remove-route-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
process.env.X402_INDEX_CRAWL = "off";

const idx = await import("../src/x402-index.js");

let n = 0, failed = 0;
const ok = (c, m) => { if (c) { n++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const O = "https://routes.example.test";
const accepts = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", payTo: "0x" + "c3".repeat(20), amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] };
const header = Buffer.from(JSON.stringify(accepts)).toString("base64");
// path -> status, "dns" (the name does not resolve), "timeout", or "garbled402".
const answers = {
  "/v1/declared": 404, "/v1/legacy": 404, "/v1/paid": 402, "/v1/garbled": "garbled402", "/v1/shape": 400, "/v1/busy": 429,
  "/v1/broken": 503, "/v1/slow": "timeout", "/v1/put": 404, "/v1/dead": 404, "/v1/free": 200, "/v1/keep": 402,
};
const asked = [];
idx.__setProbeFetchForTest(async (url, opts = {}) => {
  const u = new URL(url);
  if (!u.hostname.endsWith(".example.test")) throw Object.assign(new Error(`left the test hosts: ${url}`), { code: "ENOTFOUND" });
  asked.push(`${String(opts.method || "GET").toUpperCase()} ${u.pathname}`);
  const a = answers[u.pathname] ?? 404;
  if (a === "dns" || u.hostname.startsWith("gone.")) throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
  if (a === "timeout") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  if (a === "garbled402") return new Response("not json", { status: 402 });
  return new Response("{}", { status: a, headers: new Headers(a === 402 ? { "payment-required": header } : {}) });
});
const row = (route, extra = {}) => ({ seller: O, route, method: "POST", slug: route.slice(1).replace(/\//g, "-"), name: route, price: "$0.01", networks: ["eip155:8453"], provenance: "bazaar", declared: false, ...extra });
const seed = () => idx.__testSeedCache([
  [O, { manifest: null, fetchedAt: Date.now(), error: null, tools: [
    row("/v1/declared", { declared: true }),
    (() => { const r = row("/v1/legacy"); delete r.declared; return r; })(),
    row("/v1/paid"), row("/v1/garbled"), row("/v1/shape"), row("/v1/busy"), row("/v1/broken"), row("/v1/slow"),
    row("/v1/put", { method: "PUT" }), row("/v1/dead"), row("/v1/free", { method: "GET" }), row("/v1/keep"),
  ] }],
  ["https://gone.example.test", { manifest: null, fetchedAt: Date.now(), error: null, tools: [{ ...row("/v1/any"), seller: "https://gone.example.test" }] }],
]);
seed();
const listed = (o = O) => (idx._cacheForTests().get(o)?.tools || []).map((t) => `${t.method} ${t.route}`);
const before = listed().length;

// Input.
for (const [o, m, r, why] of [["Acme", "POST", "/v1/dead", "a name"], [`${O}?x=1`, "POST", "/v1/dead", "an origin with a query"], [O, "FETCH", "/v1/dead", "a verb that is not one"], [O, "POST", "v1/dead", "a relative route"], [O, "POST", "//evil.example/x", "a scheme-relative route"], [O, "POST", "/v1/a b", "a route with a space"]]) {
  ok((await idx.removeSellerRoute(o, m, r)).status === 400, `400 for ${why}`);
}
let r = await idx.removeSellerRoute(O, "GET", "/v1/dead");
ok(r.status === 404 && r.refused === "not_listed" && r.removed === false, "a verb the row does not list is a 404 (not listed)");
ok((await idx.removeSellerRoute("https://unknown.example.test", "POST", "/v1/dead")).status === 404, "an origin the index does not hold is a 404");

// Refusals.
asked.length = 0;
r = await idx.removeSellerRoute(O, "POST", "/v1/declared");
ok(r.status === 409 && r.refused === "declared" && !asked.length, "a route the origin declares is refused, with no read sent");
r = await idx.removeSellerRoute(O, "POST", "/v1/legacy");
ok(r.status === 409 && r.refused === "declared", "a row crawled before the declared stamp is refused (we cannot tell)");
r = await idx.removeSellerRoute(O, "POST", "/v1/paid");
ok(r.status === 409 && r.refused === "live_402" && r.live?.validPaywall === true && asked.includes("POST /v1/paid"), `a route answering a valid 402 on the live read is refused (${JSON.stringify(r.live)})`);
r = await idx.removeSellerRoute(O, "POST", "/v1/garbled");
ok(r.status === 409 && r.refused === "inconclusive" && r.live?.status === 402 && r.live.validPaywall === false, "a 402 we cannot read is still a paywall answering: refused");
for (const p of ["/v1/shape", "/v1/busy", "/v1/broken", "/v1/slow"]) {
  r = await idx.removeSellerRoute(O, "POST", p);
  ok(r.status === 409 && r.refused === "inconclusive", `an answer that proves nothing is refused (${p}: ${JSON.stringify(r.live)})`);
}
asked.length = 0;
r = await idx.removeSellerRoute(O, "PUT", "/v1/put");
ok(r.status === 409 && r.refused === "not_readable" && !asked.length, "a PUT route is refused unread");
ok(listed().length === before && !idx.isRouteGone(O, "POST", "/v1/paid") && !idx.isRouteGone(O, "POST", "/v1/declared"), "no refusal removed or marked anything");

// Dry run.
r = await idx.removeSellerRoute(O, "POST", "/v1/dead", { dryRun: true });
ok(r.status === 200 && r.dryRun === true && r.removable === true && r.removed === false && r.live?.status === 404, "dryRun reads the route live and says it is removable");
ok(listed().length === before && !idx.isRouteGone(O, "POST", "/v1/dead"), "dryRun removes nothing");

// Accepted.
r = await idx.removeSellerRoute(O, "POST", "/v1/dead", { note: "operator check" });
ok(r.status === 200 && r.removed === true && r.live?.status === 404, `an undeclared route answering 404 is removed (${JSON.stringify(r)})`);
ok(idx.isRouteGone(O, "POST", "/v1/dead") && idx.goneMark(O, "POST", "/v1/dead")?.kind === "410", "with a 410 gone mark");
ok(!listed().includes("POST /v1/dead") && listed().length === before - 1, `the row leaves the stored listing and every other row stays (${listed().length})`);
r = await idx.removeSellerRoute(O, "GET", "/v1/free");
ok(r.status === 200 && r.removed === true && r.live?.status === 200, "an undeclared route answering 200 (not paid) is removed");
r = await idx.removeSellerRoute("https://gone.example.test", "POST", "/v1/any");
ok(r.status === 200 && r.removed === true && r.live?.failure === "dns", "an undeclared route whose host does not resolve is removed");
ok(listed().includes("POST /v1/keep") && listed().includes("POST /v1/paid") && listed().includes("POST /v1/declared"), "the refused and untouched routes are still listed");
// The next crawl's rebuilt row is dropped by the mark, before any probe.
const rebuilt = [row("/v1/dead"), row("/v1/keep")];
idx.dropGoneRoutes(rebuilt, O);
ok(rebuilt.map((t) => t.route).join(",") === "/v1/keep", "a rebuilt row for the removed route is dropped by its mark");

// Booted: auth, the handler's answers, the route list.
const TOKEN = `op-remove-route-${Math.random().toString(36).slice(2, 8)}`;
let srv = null;
try {
  srv = await bootServer({ stores: "operator-route-remove", timeoutMs: 60_000, env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", REMOVED_ORIGINS_FILE: join(dir, "boot-removed.json") } });
  const post = (body, headers = {}) => fetch(`${srv.url}/__operator/sellers/remove-route`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const auth = { authorization: `Bearer ${TOKEN}` };
  const body = { origin: "https://booted.example.test", method: "POST", route: "/v1/x" };
  ok((await post(body)).status === 404, "booted: 404 without the token");
  ok((await post(body, { authorization: "Bearer wrong" })).status === 404, "booted: 404 with a wrong token");
  let res = await post({ ...body, origin: "Acme" }, auth);
  ok(res.status === 400 && /exact origin/.test((await res.json()).error || ""), "booted: bad input is a 400 with the reason");
  res = await post(body, auth);
  let j = await res.json();
  ok(res.status === 404 && j.refused === "not_listed" && j.removed === false && /no-store/.test(res.headers.get("cache-control") || ""), `booted: a route the index does not list is a 404, never cached (${JSON.stringify(j)})`);
  res = await post({ ...body, dryRun: "true" }, auth);
  ok(res.status === 400 && /JSON boolean/.test((await res.json()).error || ""), "booted: a dryRun that is not a boolean is a 400");
  j = await (await fetch(`${srv.url}/__operator/routes.json`, { headers: auth })).json();
  const routes = (j.routes || []).map((x) => `${x.method} ${x.path}`);
  ok(routes.includes("POST /__operator/sellers/remove-route"), "booted: the route is listed on /__operator/routes.json");
} finally {
  if (srv) await srv.stop();
}

console.log(`\n${n} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

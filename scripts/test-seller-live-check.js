#!/usr/bin/env node
// The seller's live check (POST /api/index/check, src/seller-live-check.js).
//
//   1. It reads the origin's manifest (or its OpenAPI document) and one priced
//      route's 402, and answers in the private check's words.
//   2. It asks only a route the origin's own document prices, with that
//      document's verb, once; never a free, testnet, placeholder or other-verb
//      route, and never what robots.txt closes.
//   3. The guards are the registration's own: a private address is never
//      connected to, the per-caller per-host allowance holds, a redirect to
//      another site is counted by the same gate, and the whole check ends at
//      its deadline. Nothing it reads is listed.
//   4. The route: bounded per caller, refusing placeholder, http and removed
//      origins before any read.
import "./lib/offline-stores.js";
import { strict as assert } from "node:assert";
import { createServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";

const dir = mkdtempSync(join(tmpdir(), "a402-live-check-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
process.env.ALLOW_EPHEMERAL_STATS = "true";
const idx = await import("../src/x402-index.js");
const { checkSellerLive, routeToAsk, LIVE_CHECK_PER_HOUR } = await import("../src/seller-live-check.js");
const { INDEX_CHECK_PATH } = await import("../src/seller-validate.js");

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log(`ok - ${m}`); };
const O = "https://api.acme-live.dev";
const accept = { scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x1c7f2a9e35b04dd86ef1a0cb97e3d5264f8a0b19", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
const manifest = (over = {}, more = []) => ({ x402Version: 2, resources: [...more, { resource: `${O}/v1/quote`, method: "POST", accepts: [accept], ...over }] });
const answer = (over = {}) => ({ x402Version: 2, resource: { url: `${O}/v1/quote` }, accepts: [{ ...accept, ...over }] });
const paywall = (doc, { header = true } = {}) => new Response(JSON.stringify(doc), { status: 402, headers: { "content-type": "application/json", ...(header ? { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") } : {}) } });
const missing = (status = 404) => Object.assign(new Error(`HTTP ${status}`), { upstreamStatus: status });
/** Fake reads over a map of documents, keeping what was sent. */
function site({ docs = {}, probe = () => paywall(answer()), robots = () => null } = {}) {
  const sent = [];
  return { sent, reads: {
    document: async (url) => { sent.push(url); const d = docs[url.slice(O.length)]; if (d === undefined) throw missing(); if (d instanceof Error) throw d; return { html: typeof d === "string" ? d : JSON.stringify(d), finalUrl: url }; },
    probe: async (url, opts) => { sent.push(`${opts.method} ${url} ${opts.body || ""}`.trim()); return { res: await probe(url, opts), url }; },
    robotsForbids: async (_key, path) => robots(path),
  } };
}
const WK = "/.well-known/x402";

// 1. what it answers
let s = site({ docs: { [WK]: manifest() } });
let r = await checkSellerLive(O, s);
ok(r.status === 200 && r.body.ok && r.body.buyersCanPay === true && r.body.listed === false && r.body.fetched === true && !r.body.warnings, `a good origin: buyers can pay, nothing listed (${JSON.stringify(r.body.warnings || r.body.error || "")})`);
assert.deepEqual(s.sent, [`${O}${WK}`, `POST ${O}/v1/quote {}`]);
ok(true, "with two requests: the manifest and one unpaid POST of an empty body");
r = await checkSellerLive(O, site({ docs: { [WK]: manifest() }, probe: () => paywall(answer(), { header: false }) }));
ok(r.body.buyersCanPay === false && r.body.warnings.some((w) => w.field === "PAYMENT-REQUIRED" && w.stops), "a version 2 answer in the body alone is one a stock buyer cannot read, and live headers show it");
r = await checkSellerLive(O, site({ docs: { [WK]: manifest() }, probe: () => paywall(answer({ payTo: "0x2222222222222222222222222222222222222222" })) }));
ok(r.body.warnings.some((w) => w.field === "payTo"), "a 402 that pays another address than the manifest is named");
r = await checkSellerLive(O, site({ docs: { [WK]: manifest() }, probe: () => new Response("{}", { status: 200 }) }));
ok(r.body.buyersCanPay === null && /no 402 was read/.test(r.body.not402) && r.body.read.at(-1).result === "answered HTTP 200", "a route that does not answer 402 leaves it unknown, and says so");
s = site({ docs: { "/openapi.json": { openapi: "3.1.0", paths: { "/v1/quote": { post: { "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.01" }, protocols: ["x402"] } } } } } } });
r = await checkSellerLive(O, s);
ok(r.status === 200 && r.body.checks.openapi && r.body.buyersCanPay === true && s.sent.length === 3, `with no manifest, the OpenAPI document is read (${JSON.stringify(r.body.warnings || "")})`);
r = await checkSellerLive(O, site());
ok(r.status === 422 && /answered HTTP 404/.test(r.body.error) && r.body.ok === false, "with neither, 422 names each address and what it answered");

// A manifest that only lists addresses, beside an OpenAPI document that gives the verb, the
// price and an example: the two are read together, as a registration reads them.
const nested = { input: { text: "Cafe" } };
const urlsOnly = { version: 1, resources: [`${O}/v1/fingerprint`, `${O}/v1/normalize`] };
const priced = (amount, example) => ({ post: { "x-payment-info": { price: { mode: "fixed", currency: "USD", amount }, protocols: ["x402"] }, requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["input"], properties: { input: { type: "object", required: ["text"], properties: { text: { type: "string" } } } } }, ...(example ? { example } : {}) } } } } });
const spec = (example = nested) => ({ openapi: "3.1.0", info: { title: "T", version: "1" }, paths: { "/v1/fingerprint": priced("0.01", example), "/v1/normalize": priced("0.02", example) } });
// Answers 400 to a body it does not document, before it asks for payment.
const strict = (url, opts) => (opts.method === "POST" && opts.body === JSON.stringify(nested)
  ? paywall({ ...answer(), resource: { url } }) : new Response(JSON.stringify({ code: "INVALID_INPUT" }), { status: opts.method === "POST" ? 400 : 405, headers: { "content-type": "application/json" } }));
s = site({ docs: { [WK]: urlsOnly, "/openapi.json": spec() }, probe: strict });
r = await checkSellerLive(O, s);
assert.deepEqual(s.sent, [`${O}${WK}`, `${O}/openapi.json`, `POST ${O}/v1/fingerprint ${JSON.stringify(nested)}`]);
ok(r.body.checks.paymentRequired?.ok === true && !r.body.not402, "a manifest of bare addresses: the OpenAPI document gives the verb, the price and the example body, and the 402 is read");
ok(r.body.ok === true && r.body.checks.openapi?.pricedRoutes === 2 && !(r.body.warnings || []).some((w) => /gives no price|answered POST/.test(w.message)), `and nothing it gives is said to be missing (${JSON.stringify(r.body.warnings || "")})`);
ok(r.body.checks.manifest.sample.every((t) => t.method === null), "a verb the manifest does not give is shown as not given, not as GET");
ok(r.body.buyersCanPay === null && /POST .*\/v1\/fingerprint/.test(r.body.buyersCanPayNote) && !/paste/.test(r.body.buyersCanPayNote), "one route's 402 was read, so the note says which, and does not ask for it again");
ok(r.body.read.at(-1).sent === "your published example" && !JSON.stringify(r.body).includes("Cafe"), "the answer says the example was sent, and never repeats it");
s = site({ docs: { [WK]: urlsOnly, "/openapi.json": spec(null) }, probe: strict });
r = await checkSellerLive(O, s);
ok(s.sent.at(-1) === `POST ${O}/v1/fingerprint {}` && /no 402 was read/.test(r.body.not402), "control: with no example published, the empty body is sent, never one we make up");
s = site({ docs: { [WK]: urlsOnly, "/openapi.json": { openapi: "3.1.0", paths: { "/v1/fingerprint": { post: {} } } } } });
r = await checkSellerLive(O, s);
ok(s.sent.length === 2 && r.body.ok === true && r.body.documentsWouldList === true && !r.body.checks.openapi, "an OpenAPI document with no price takes nothing from a manifest that lists");
s = site({ docs: { [WK]: urlsOnly, "/openapi.json": spec() }, robots: (p) => (p === "/openapi.json" ? "/" : null) });
r = await checkSellerLive(O, s);
ok(s.sent.length === 1 && r.status === 200, "nor is one robots.txt closes read beside a manifest");

// 2. what it asks
const POST = { method: "POST", route: "/v1/quote", price: "$0.01", networks: ["eip155:8453"] };
ok(routeToAsk([POST]) === POST, "control: a priced mainnet POST route is asked");
for (const [what, over] of [["free", { paid: false }], ["unpriced", { price: null }], ["zero-priced", { price: "$0" }], ["testnet", { networks: ["eip155:84532"] }], ["placeholder", { route: "/v1/{id}" }], ["colon placeholder", { route: "/v1/:id" }], ["DELETE", { method: "DELETE" }], ["PUT", { method: "PUT" }]]) assert.equal(routeToAsk([{ ...POST, ...over }]), null, what);
ok(true, "a free, unpriced, testnet, placeholder, PUT or DELETE route never is");
s = site({ docs: { [WK]: manifest({ resource: "https://victim.acme-other.dev/v1/hook" }) } });
r = await checkSellerLive(O, s);
ok(!s.sent.some((x) => x.includes("victim")) && s.sent.length === 2 && r.body.checks.manifest.noRouteCause === "other-host", "a route on another host is never asked");
s = site({ docs: { [WK]: manifest() }, robots: (p) => (p === "/v1/quote" ? "/v1" : null) });
r = await checkSellerLive(O, s);
ok(s.sent.length === 1 && /robots\.txt/.test(r.body.read.at(-1).result), "nor one robots.txt closes");
s = site({ robots: (p) => (p === "/openapi.json" ? "/" : null) });
r = await checkSellerLive(O, s);
ok(s.sent.length === 1 && r.status === 422, "nor an OpenAPI document it closes");

// 3. the guards
let connections = 0;
const trap = createServer((c) => { connections++; c.destroy(); });
await new Promise((res) => trap.listen(0, "127.0.0.1", res));
const at = `https://127.0.0.1:${trap.address().port}`;
r = await idx.sellerCheckReads("10.9.9.9", (reads) => checkSellerLive(at, { reads }));
ok(r.status === 422 && connections === 0 && /public address/.test(r.body.error), `an origin at a private address is never connected to (${r.body.error.slice(0, 90)})`);
// A public origin whose route probe is steered at a private one: the probe has the same guard.
r = await idx.sellerCheckReads("10.9.9.9", (reads) => reads.probe(`${at}/x`, { method: "GET", timeoutMs: 2000 }).then(() => "sent", () => "refused"));
ok(r === "refused" && connections === 0, "nor is a route probe there");
trap.close();
idx.__setCrawlFetchForTest(async (url, opts) => { if (url.endsWith("/robots.txt")) throw missing(); if (typeof opts.beforeRedirect !== "function") throw new Error("no redirect gate"); return { html: JSON.stringify(manifest()), finalUrl: url }; });
idx.__setProbeFetchForTest(async () => paywall(answer()));
const statuses = [];
for (let i = 0; i < 14; i++) { r = await idx.sellerCheckReads("10.1.1.1", (reads) => checkSellerLive(O, { reads })); statuses.push(r.status); }
ok(statuses[0] === 200 && statuses.at(-1) === 429 && r.retryAfterSeconds > 0, `past a registrant's hourly reads of one host the check is refused with when to retry (${statuses.join(" ")})`);
r = await idx.sellerCheckReads("10.1.1.2", (reads) => checkSellerLive(O, { reads }));
ok(r.status === 200, "control: another caller is not held by them");
ok(idx.sellerDetail(O) === null && !idx.seedList().includes(O), "nothing it read is in the index");
idx.__setCrawlFetchForTest(null); idx.__setProbeFetchForTest(null);
// A registration reads the same two documents the same way.
{
  const L = "https://api.acme-listed.dev", onL = (d) => JSON.stringify(d).replaceAll(O, L), asked = [];
  idx.__setCrawlFetchForTest(async (url) => { const d = { [WK]: onL(urlsOnly), "/openapi.json": onL(spec()) }[url.slice(L.length)]; if (!d) throw missing(); return { html: d, finalUrl: url }; });
  idx.__setProbeFetchForTest(async (url, opts) => { asked.push(`${opts.method} ${opts.body}`); return strict(url, opts); });
  const reg = await idx.registerOrigin(L, {});
  const rows = idx.sellerDetail(L)?.tools || [];
  ok(reg.listed === true && rows.length === 2 && rows.every((t) => t.method === "POST" && t.networks.includes("eip155:8453") && t.priceKnown), `a registration lists such an origin with its verbs, prices and network (${JSON.stringify(rows.map((t) => [t.method, t.price]))})`);
  ok(asked.length > 0 && asked.every((a) => a === `POST ${JSON.stringify(nested)}`), "and asks each route with its documented example");
  idx.__setCrawlFetchForTest(null); idx.__setProbeFetchForTest(null);
}
let late = 0;
r = await checkSellerLive(O, { deadlineMs: 40, reads: { document: () => new Promise((res) => setTimeout(() => res({ html: JSON.stringify(manifest()) }), 120)), robotsForbids: async () => { late++; return null; }, probe: async () => { late++; return { res: paywall(answer()) }; } } });
ok(r.status === 504, "a slow origin ends at the deadline");
await new Promise((res) => setTimeout(res, 150));
ok(late === 0, "and nothing more is sent after it");

// 4. the route
const srv = await bootServer({ stores: "seller-live-check", timeoutMs: 120_000, env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false" } });
try {
  const post = (body) => fetch(`${srv.url}${INDEX_CHECK_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let res = await post({ origin: "https://seller.example" });
  ok(res.status === 400 && (await res.json()).errorCode === "placeholder_host", "a placeholder host is refused before any read");
  for (const origin of ["http://api.acme-live.dev", "not a url", undefined, "https://user:pw@api.acme-live.dev", `${srv.url}`]) assert.equal((await post({ origin })).status, 400, String(origin));
  ok(true, "so is an http address, credentials, or no address");
  ok((await fetch(`${srv.url}${INDEX_CHECK_PATH}`)).status === 405, "a GET is answered 405");
  const codes = [];
  let last;
  for (let i = 0; i < LIVE_CHECK_PER_HOUR + 1; i++) { last = await post({ origin: "127.0.0.1" }); codes.push(last.status); }
  ok(codes[0] === 422 && last.status === 429 && last.headers.get("retry-after") === "3600", `a bare host is read as https, a private one is not read, and a caller is held to ${LIVE_CHECK_PER_HOUR} an hour (${codes.join(" ")})`);
} finally { await srv.stop(); }
console.log(`\n${n} checks passed`);
process.exit(0);

#!/usr/bin/env node
// The router's opening request to a POST seller (src/router-probe.js).
//
//   1. It carries `{}`; a seller that refuses that as input is asked once more
//      with the example it publishes, found under the row the router resolves.
//      Every other seller is asked exactly as before.
//   2. The caller's input is not in it.
//   3. The payment rests on the 402 that answers the caller's real body: a
//      seller cheap, honest or proven for its example and not for the real
//      request is refused before anything is signed, and a paid answer is the
//      answer to the real body.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
import { serverSource } from "./lib/server-source.js";
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
Object.assign(process.env, ownStoreEnv("router-probe-example"));
const dir = mkdtempSync(join(tmpdir(), "router-probe-example-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
process.env.OUTBOUND_LEDGER_FILE = join(dir, "outbound.ndjson");
process.env.WALLET_DAILY_LEDGER_FILE = join(dir, "daily.json");
process.env.X402_INDEX_CRAWL = "off";
process.env.X402_UPSTREAM_BUYER_KEY = `0x${randomBytes(32).toString("hex")}`;
delete process.env.SOR_SVM_UNPROVEN_MAX_USD; delete process.env.SOR_BASE_UNPROVEN_MAX_USD;

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log(`ok - ${m}`); };
const { openAtSeller, openingExample, SECOND_OPENING_TIMEOUT_MS } = await import("../src/router-probe.js");
const idx = await import("../src/x402-index.js");

// ---- 1. which bodies, and how many ----
const EX = JSON.stringify({ input: { text: "Cafe" } });
/** `answers`: body -> a status, "hang" (the timeout throws) or [status, ms taken]. */
const run = async (example, answers) => {
  const sent = [], timeouts = []; let lookups = 0;
  const res = await openAtSeller({ example: () => { lookups++; return example; }, ask: async (body, timeoutMs) => {
    sent.push(body); timeouts.push(timeoutMs);
    const [status, ms] = [answers[body] ?? 500].flat();
    if (status === "hang" || ms > timeoutMs) throw new Error("timed out");
    return new Response("{}", { status });
  } }).catch(() => ({ status: "timed out" }));
  return { status: res.status, sent, timeouts, lookups };
};
let r;
for (const [what, own, empty] of [["whose example hangs", "hang", 402], ["whose example gets 429", 429, 402], ["whose example gets 503", 503, 402], ["whose example gets 400 while {} takes 4 s", 400, [402, 4000]]]) {
  r = await run(EX, { [EX]: own, "{}": empty });
  ok(r.status === 402 && r.sent.length === 1 && r.sent[0] === "{}" && r.timeouts[0] === 6000 && r.lookups === 0, `a seller {} reaches, ${what}, is asked with {} alone as before`);
}
for (const st of [400, 415, 422]) { r = await run(EX, { "{}": st, [EX]: 402 }); assert.deepEqual([r.status, r.sent], [402, ["{}", EX]], String(st)); }
ok(r.timeouts[1] === SECOND_OPENING_TIMEOUT_MS && SECOND_OPENING_TIMEOUT_MS === 3000, "a seller that checks its input first is asked once more with its own example, on a 3 s timeout, and shows its 402");
r = await run(EX, { [EX]: 400, "{}": 400 });
ok(r.status === 400 && r.sent.length === 2, "both refused: two requests, never a third");
r = await run(null, { "{}": 400 });
ok(r.status === 400 && r.sent.length === 1, "refused with no example: nothing else is tried, and no body is made up");
for (const st of [200, 401, 404, 429, 500, 503]) { r = await run(EX, { [EX]: 402, "{}": st }); assert.equal(r.sent.length, 1, String(st)); }
ok(true, "any other answer to {} stands, a request to slow down included");
for (const bad of ["not json", "[1]", JSON.stringify({ apiKey: "x" }), "{}", JSON.stringify({ a: "x".repeat(9000) })]) assert.equal(openingExample(bad), null, bad.slice(0, 20));
ok(true, "an example outside the bounds, or one naming a credential, is not sent");

// The example is held under the same seller and route the router's row carries.
const O = "https://api.acme-opening.dev";
const accept = (over = {}) => ({ scheme: "exact", network: "eip155:8453", amount: "2000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x1c7f2a9e35b04dd86ef1a0cb97e3d5264f8a0b19", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" }, ...over });
const answer402 = (accepts, more = {}) => ({ status: 402, headers: { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts, ...more })).toString("base64") } });
const docs = {
  "/.well-known/x402": { version: 1, resources: [`${O}/v1/normalize`] },
  "/openapi.json": { openapi: "3.1.0", info: { title: "T", version: "1" }, paths: { "/v1/normalize": { post: { summary: "Normalize unicode text", "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.002" }, protocols: ["x402"] }, requestBody: { content: { "application/json": { example: JSON.parse(EX) } } } } } } },
};
idx.__setCrawlFetchForTest(async (url) => { const d = docs[new URL(url).pathname]; if (!d) throw Object.assign(new Error("HTTP 404"), { upstreamStatus: 404 }); return { html: JSON.stringify(d), finalUrl: url }; });
idx.__setProbeFetchForTest(async (_u, o) => (o.body === EX ? new Response("{}", answer402([accept()])) : new Response("{}", { status: 400 })));
assert.equal((await idx.registerOrigin(O, {})).listed, true);
const ctx = { baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "eip155:8453", toolCount: 0, walletName: null };
const row = (await idx.routeQueryAsync({ query: "normalize unicode text", top: 5, include: "external", ...ctx })).results.find((x) => x.seller === O);
ok(row && await idx.routerProbeExample(row.seller, row.method, row.route) === EX, "the row the router resolves finds the seller's published example");
ok(!JSON.stringify(row).includes("Cafe") && await idx.routerProbeExample(O, "POST", "/v1/other") === null && await idx.routerProbeExample("https://api.other-seller.dev", "POST", "/v1/normalize") === null, "it is on no row, and no other route or seller gets it");
// Published only in the route's own 402.
const L = "https://api.acme-live-only.dev", LIVE = JSON.stringify({ q: "from-402" });
idx.__setCrawlFetchForTest(async (url) => { if (!url.endsWith("/.well-known/x402")) throw Object.assign(new Error("HTTP 404"), { upstreamStatus: 404 }); return { html: JSON.stringify({ x402Version: 2, resources: [{ resource: `${L}/v1/q`, method: "POST" }] }), finalUrl: url }; });
idx.__setProbeFetchForTest(async () => new Response("{}", answer402([accept()], { extensions: { bazaar: { info: { input: { type: "http", method: "POST", bodyType: "json", body: JSON.parse(LIVE) } } } } })));
await idx.registerOrigin(L, {});
ok(await idx.routerProbeExample(L, "POST", "/v1/q") === LIVE, "with none in its documents, the example its last 402 published is used");
idx.__setCrawlFetchForTest(null); idx.__setProbeFetchForTest(null);

// ---- 2 and 3. a purchase, against real servers ----
(await import("../src/tools/sanctions-kit.js")).__seedPayoutListForTests();
const buyer = await import("../src/x402-buyer.js");
buyer.__setBuyerAddressGuardForTest(false);
const REAL = { input: { text: "the caller's own words" } };
/** One seller: `forExample` and `forReal` are the offers it makes to each body. */
async function purchase({ forExample = {}, forReal = {}, opts = {} }) {
  const seen = [];
  const srv = createServer((q, s) => { let b = ""; q.on("data", (d) => { b += d; }); q.on("end", () => {
    const paid = Boolean(q.headers["payment-signature"]); seen.push({ body: b, paid });
    const text = (() => { try { return JSON.parse(b)?.input?.text; } catch { return null; } })();
    if (typeof text !== "string") { s.writeHead(400); return s.end("{}"); }
    if (paid) { s.setHeader("content-type", "application/json"); return s.end(JSON.stringify({ echo: text })); }
    const a = answer402([accept(b === EX ? forExample : forReal)]); s.writeHead(a.status, a.headers); return s.end("{}");
  }); });
  await new Promise((done) => srv.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${srv.address().port}/v1/normalize`;
  const open = await openAtSeller({ example: () => EX, ask: (body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body }) });
  const opened = open.status, openedWith = seen.map((x) => x.body); await open.text();
  const out = await buyer.payX402(url, { method: "POST", body: REAL, maxAtomic: "5000", ...opts }).then((v) => ({ v }), (e) => ({ e }));
  srv.close();
  return { opened, openedWith, seen, paid: seen.filter((x) => x.paid), ...out };
}
let p = await purchase({});
ok(p.opened === 402 && !p.openedWith.join("").includes("caller"), "the opening request reads the 402 without the caller's input in it");
ok(p.paid.length === 1 && p.paid[0].body === JSON.stringify(REAL) && p.v?.result?.echo === REAL.input.text, "the paid request carries the caller's body, and the answer is the answer to it");
ok(p.v.quote.usd === 0.002, "at the price the real request was quoted");
p = await purchase({ forExample: { amount: "1000" }, forReal: { amount: "20000" } });
ok(p.opened === 402 && p.paid.length === 0 && p.e?.statusCode === 402 && /exceeds the 5000 cap/.test(p.e.message), "low for the example and high for the real request: refused above the tier's ceiling, nothing signed");
const PROVEN = accept().payTo, OTHER = "0x2c7f2a9e35b04dd86ef1a0cb97e3d5264f8a0b19";
p = await purchase({ forReal: { payTo: OTHER }, opts: { provenPayTo: PROVEN } });
ok(p.opened === 402 && p.paid.length === 0 && /Nothing was signed/.test(p.e?.message), "another wallet for the real request than the one that earned the record: refused");
p = await purchase({ forReal: { payTo: OTHER }, opts: { evidenceWallets: [PROVEN] } });
ok(p.paid.length === 0 && /different wallet/.test(p.e?.message), "the same for a history bound to a wallet");
for (const forReal of [{ network: "eip155:84532" }, { asset: OTHER }, { scheme: "upto" }]) { p = await purchase({ forReal }); assert.ok(p.opened === 402 && p.paid.length === 0 && p.e, JSON.stringify(forReal)); }
ok(true, "another network, asset or scheme for the real request: refused");
process.env.SOR_BASE_UNPROVEN_MAX_USD = "0.003";
p = await purchase({ forExample: { amount: "1000" }, forReal: { amount: "4000" }, opts: { allowUnproven: true } });
ok(p.opened === 402 && p.paid.length === 0 && /above the unproven ceiling/.test(p.e?.message), "an unproven seller is held to its ceiling on the real request's quote");
{
  const { assertProvenSolanaSeller, svmUnprovenAllowanceAtomic } = await import("../src/solana-buyer.js");
  const gate = (quotedAtomic) => assertProvenSolanaSeller("JBTACMs35KqALb85iEpat8GT7uwukLc6wZ4vrHWpeQSv", { inboundFn: async () => 0, minCount: 20, allowUnprovenUpToAtomic: svmUnprovenAllowanceAtomic(), quotedAtomic }).then(() => "paid", (e) => e.statusCode);
  ok(await gate("5000") === "paid" && await gate("20000") === 409, "and so on Solana: $0.005 is within the allowance, $0.02 is refused");
}

// ---- the resolver uses this and nothing else ----
const src = serverSource();
const at = src.indexOf("async function resolveExternalSeller("), fn = src.slice(at, src.indexOf("async function diagnoseExternalSeller(", at));
ok(/: await openAtSeller\(\{ ask: \(body, timeoutMs\) => probeAt\(r\.url, timeoutMs, body\), example: \(\) => [^\n]*routerProbeExample\(r\.seller, probeMethod, r\.route\)\) \}\);/.test(fn), "the resolver opens every POST candidate through openAtSeller, with the seller's example");
ok(!/JSON\.stringify\(params/.test(fn) && !/body: params/.test(fn), "and puts the caller's params in no POST body");
console.log(`\n${n} checks passed`);
process.exit(0);

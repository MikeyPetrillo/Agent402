#!/usr/bin/env node
// The published-address check (scripts/published-addresses.js) against a
// local paid-mode boot with every gate that publishes an address on, each on
// stub keys made here as the gates' own suites make them: the AWS Marketplace
// gate, the referral copies, signed offers and receipts, the connector
// sign-in (card credits on a Stripe stub), the registry proof and the listed
// platform page. Every address must answer as documented.
//
// Controls, so a pass is not a reader that opens nothing: the run opens the
// AWS endpoint, its setup page, document and JWKS, a referral copy and its
// setup address (listed: an off-host address is not opened on loopback); a
// stub that answers one published address 405 to a browser, one 500, one 404
// for a named /.well-known document and one with the server's own not-found
// fails with each named; and each rule admits only its own class of answer.
//
//   node scripts/test-published-addresses.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bootPaidServer } from "./lib/paid-boot.js";
import { checkPublishedAddresses, summaryLine, ALLOWED, makeBudget, kindOf, PROD_MAX_REQUESTS, PROD_RATE_PER_SECOND } from "./published-addresses.js";
import { CATALOG_FLOOR } from "./sync-count.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- offline: the rules and the budget ---------------------------------------
{
  const h = (o) => new Headers(o);
  const paid = ALLOWED.find((a) => a.rule === "paid-route");
  ok(paid.test({ status: 402, headers: h({ "payment-required": "e30=" }) }) && !paid.test({ status: 402, headers: h({}) }) && paid.test({ status: 402, headers: h({}), json: { x402Version: 2, accepts: [{}] } }) && !paid.test({ status: 402, headers: h({}), json: { x402Version: 2, accepts: [] } }), "a 402 is admitted only with its payment challenge (header or body)");
  const off = ALLOWED.find((a) => a.rule === "switch-off-document");
  ok(off.test({ status: 404, source: "well-known-source", named: false }) && !off.test({ status: 404, source: "well-known-source", named: true }) && !off.test({ status: 404, source: "sitemap", named: false }), "a 404 /.well-known document is admitted only when no surface names it");
  const mcp = ALLOWED.find((a) => a.rule === "stateless-mcp-get");
  const rpc = { jsonrpc: "2.0", error: { code: -32000 } };
  ok(mcp.test({ status: 405, kind: "json", headers: h({ allow: "POST" }), json: rpc }) && !mcp.test({ status: 405, kind: "page", headers: h({ allow: "POST" }), json: rpc }) && !mcp.test({ status: 405, kind: "json", headers: h({ allow: "POST" }), json: { error: "Use POST." } }), "a 405 is admitted only for a client's GET of an MCP endpoint (JSON-RPC body), never a browser's, never another route's");
  const bare = ALLOWED.find((a) => a.rule === "bare-request-refusal");
  ok(bare.test({ status: 400, kind: "json", json: { error: "Send q." }, control: "not-found", fromDocument: true }), "a document's API address refusing a bare request in its own words is admitted");
  ok(!bare.test({ status: 404, kind: "json", json: { error: "not-found" }, control: "not-found", fromDocument: true }), "an answer equal to the server's not-found control is never admitted (a missing route)");
  ok(!bare.test({ status: 400, kind: "json", json: { error: "x" }, control: undefined, fromDocument: true }) && !bare.test({ status: 400, kind: "page", json: { error: "x" }, control: "not-found", fromDocument: true }) && !bare.test({ status: 400, kind: "json", json: { error: "x" }, control: "not-found", fromDocument: false }) && !bare.test({ status: 500, kind: "json", json: { error: "x" }, control: "not-found", fromDocument: true }), "never without a control, for a page, for an address no document names, or for a 5xx");
  const proto = ALLOWED.find((a) => a.rule === "protocol-endpoint");
  ok(proto.test({ status: 400, viaKey: "authorization_endpoint", json: null, control: "not-found" }) && !proto.test({ status: 400, viaKey: "authorization_endpoint", json: { error: "not-found" }, control: "not-found" }) && !proto.test({ status: 400, viaKey: "challengeUrl", json: null, control: "not-found" }), "a metadata *_endpoint refusing a bare request is admitted; its not-found or another key's 400 is not");
  ok(ALLOWED.every((a) => a.reason && a.reason.length > 40), "every rule states its reason");
  ok(kindOf("/aws/start") === "page" && kindOf("/aws/dns-lookup") === "json" && kindOf("/llms.txt") === "text" && kindOf("/sitemap.xml") === "xml" && kindOf("/tools/dns-lookup") === "page", "pages are opened as a browser, documents by their type");
  const prod = makeBudget({ base: "https://example.test", max: 10 * PROD_MAX_REQUESTS, ratePerSecond: 50 });
  ok(prod.prod && prod.cap === PROD_MAX_REQUESTS && prod.rate === PROD_RATE_PER_SECOND && PROD_RATE_PER_SECOND <= 2, `a production run's budget cannot be raised: ${prod.cap} requests at ${prod.rate}/s at most`);
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) await prod.take();
  ok(Date.now() - t0 >= 1900, `a production run is paced (5 requests took ${Date.now() - t0} ms)`);
  const metered = makeBudget({ base: "https://example.test" });
  const t1 = Date.now();
  await metered.take(true); await metered.take(true);
  ok(Date.now() - t1 >= 1450, `two metered quotes (/aws, /ref) against production are spaced (${Date.now() - t1} ms)`);
  const small = makeBudget({ base: "https://example.test", max: 2 });
  ok(await small.take() && await small.take() && !await small.take(), "a lowered budget stops at its cap");
}

// ---- a stub that breaks three published addresses ---------------------------
{
  const stub = createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const html = /text\/html/.test(req.headers.accept || "");
    const send = (s, body, type = "text/html", extra = {}) => { res.writeHead(s, { "content-type": type, ...extra }); res.end(body); };
    if (u.pathname === "/sitemap.xml") return send(200, `<urlset><url><loc>http://${req.headers.host}/</loc></url><url><loc>http://${req.headers.host}/broken</loc></url></urlset>`, "application/xml");
    if (u.pathname === "/llms.txt") return send(200, `# x\n- [AWS](http://${req.headers.host}/aws)\n- [Paid](http://${req.headers.host}/api/paid)\n- [WK](http://${req.headers.host}/.well-known/x402)\n- [Q](http://${req.headers.host}/api/needs-input)\n- [G](http://${req.headers.host}/api/gone)\n- POST http://${req.headers.host}/api/post-only\n- [T](http://${req.headers.host}/api/reputation?seller=)<host> base_url http://${req.headers.host}/v1/nano`, "text/plain");
    if (u.pathname === "/llms-full.txt") return send(200, "# x", "text/plain");
    if (u.pathname === "/openapi.json") return send(200, JSON.stringify({ servers: [{ url: `http://${req.headers.host}` }], paths: { "/api/paid": { get: {} }, "/api/{id}": { get: {} } } }), "application/json");
    if (u.pathname === "/api/paid") return send(402, "{}", "application/json", { "payment-required": "e30=" });
    if (u.pathname === "/broken") return send(500, "boom");
    if (u.pathname === "/aws" && html) return send(405, "{}", "application/json", { allow: "POST" });
    if (u.pathname === "/.well-known/x402") return send(404, "{}", "application/json");
    if (u.pathname.startsWith("/.well-known/")) return send(404, "{}", "application/json");
    if (u.pathname === "/mcp") return html ? send(200, "<p>connector</p>") : send(405, JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "POST" }, id: null }), "application/json", { allow: "POST" });
    if (u.pathname === "/api/needs-input") return send(400, JSON.stringify({ error: "Send q." }), "application/json");
    if (u.pathname === "/api/gone") return send(404, JSON.stringify({ error: "not-found" }), "application/json");
    if (u.pathname === "/api/post-only" && req.method === "POST") return send(400, JSON.stringify({ error: "Send { x }." }), "application/json");
    if (u.pathname.startsWith("/api/")) return send(404, JSON.stringify({ error: "not-found" }), "application/json");
    if (["/", "/docs", "/how-to-pay"].includes(u.pathname)) return send(200, `<a href="/docs">d</a><a href="/how-to-pay">h</a>`);
    if (u.pathname === "/aws/openapi.json") return send(404, "{}", "application/json");
    send(404, "nope");
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  try {
    const res = await checkPublishedAddresses({ base: `http://127.0.0.1:${stub.address().port}` });
    const failed = res.failures.map((f) => `${f.method} ${f.path} ${f.kind} ${f.status}`);
    ok(failed.includes("GET /broken page 500"), `a published page that answers 500 fails (${failed.join("; ")})`);
    ok(failed.includes("GET /aws page 405"), "a published address that answers a browser 405 fails");
    ok(failed.includes("GET /.well-known/x402 json 404"), "a /.well-known document a surface names that answers 404 fails");
    ok(failed.includes("POST /api/gone json 404"), "a document's API address that answers the server's own not-found, by GET and by POST, fails");
    ok(!failed.some((f) => /needs-input|post-only|reputation|v1\/nano/.test(f)), "a bare-input refusal and a POST endpoint named by URL pass; a template and a base URL are not opened");
    ok(failed.length === 4, `nothing else fails on the stub (${failed.length})`);
    ok((res.allowed["paid-route"] || 0) >= 1 && (res.allowed["stateless-mcp-get"] || 0) === 1 && (res.allowed["bare-request-refusal"] || 0) === 2 && (res.allowed["switch-off-document"] || 0) >= 1, `the paid 402, the client's /mcp GET and an unnamed off document are admitted by rule (${JSON.stringify(res.allowed)})`);
    ok(/^published addresses: FAIL - \d+ of \d+ opened, 4 failed/.test(summaryLine(res)), `one summary line (${summaryLine(res)})`);
    const capped = await checkPublishedAddresses({ base: `http://127.0.0.1:${stub.address().port}`, max: 4 });
    ok(capped.failures.some((f) => f.source === "budget"), "a run that reaches its budget fails and says so");
  } finally { stub.close(); }
}

// ---- booted with every gate on ------------------------------------------------
const seller = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pemB64 = (k) => Buffer.from(k.export({ type: "pkcs8", format: "pem" })).toString("base64");
const REF_SLUGS = ["fx-rate", "stablecoin-peg"];
const stripeStub = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "stub" } })); }); });
await new Promise((r) => stripeStub.listen(0, "127.0.0.1", r));
const COSTS = { UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: fileURLToPath(new URL("../docs/example-upstream-costs.json", import.meta.url)) };
// The sanctions payout list, held as a stored copy the boot reads (the boot
// never downloads one here): /api/payee-screen, which /openapi.json names with
// an example address, answers its documented 200 only while a list is held.
const SANCTIONS_DIR = mkdtempSync(join(tmpdir(), "published-addresses-"));
const SANCTIONS_PAYOUT_FILE = join(SANCTIONS_DIR, "payout.json");
const LISTED_FIXTURE = "0x00000000000000000000000000000000000c0de1";
writeFileSync(SANCTIONS_PAYOUT_FILE, JSON.stringify({ v: 1, fetchedAt: Date.now(), publishDate: "12/01/2026", addresses: [{ address: LISTED_FIXTURE, asset: "ETH", entity: "PUBLISHED ADDRESSES FIXTURE", sdnId: "990001" }] }));
let srv;
try {
  srv = await bootPaidServer({
    label: "published-addresses",
    args: ["--import", "./scripts/lib/stripe-stub-preload.js"],
    env: {
      ...COSTS,
      SANCTIONS_PAYOUT_FILE,
      // AWS Marketplace gate.
      AWS_MARKETPLACE_QUOTE_KEY: pemB64(seller.privateKey), AWS_MARKETPLACE_QUOTE_KEY_ID: "quote-test-1", AWS_MARKETPLACE_PRODUCT_ID: "prod-testproduct01",
      AWS_MARKETPLACE_SLUGS: "", AWS_MARKETPLACE_QUOTES_PER_MIN: "100000",
      // Referral copies.
      RESALE_CLEARED_FOR_TEST: REF_SLUGS.join(","),
      REFERRAL_PAY_TO: "0x1111111111111111111111111111111111111111", REFERRAL_MERCHANT_ID: "7", REFERRAL_PAYOUT_ADDRESS: "0x2222222222222222222222222222222222222222",
      REFERRAL_FACILITATOR_URL: "http://127.0.0.1:9/never-called", REFERRAL_SIGNER_KEY: "11".repeat(32),
      REFERRAL_SETUP_URL: "https://setup.example/.well-known/referral", REFERRAL_COMMISSION_BPS: "default:1234", REFERRAL_SLUGS: REF_SLUGS.join(","),
      FIRST_CALL_ALLOWANCE: "off", RETURNING_WALLET_PRICE: "off",
      // Signed offers and receipts.
      OFFER_SIGNING_KEY: pemB64(generateKeyPairSync("ed25519").privateKey), OFFER_SIGNING_KEY_ID: "o1-test",
      RECEIPT_SIGNING_KEY: pemB64(generateKeyPairSync("ed25519").privateKey), RECEIPT_SIGNING_KEY_ID: "r1-test",
      SQL_CERT_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }),
      // Connector sign-in, sold with card credits (Stripe stub).
      STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_STUB_PORT: String(stripeStub.address().port), STRIPE_WEBHOOK_SECRET: "",
      CREDITS_SALES: "on", MCP_OAUTH: "on", CREDITS_GUARDS_JSON: process.env.CREDITS_GUARDS_JSON,
      // The registry proof and the listed platform page.
      MCP_REGISTRY_AUTH_PROOF: `v=MCPv1; k=ed25519; p=${generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64")}`,
      MANAGED_AGENTS_PAGE: "on",
      AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
    },
  });
  // The AWS gate is built asynchronously: wait until its page answers.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && (await fetch(`${srv.url}/aws/start`)).status !== 200) await new Promise((r) => setTimeout(r, 200));
  const opened = [];
  const res = await checkPublishedAddresses({
    base: srv.url, refSlugs: REF_SLUGS,
    fetchFn: (url, init) => { opened.push(`${init?.method || "GET"} ${new URL(url).pathname} ${String(init?.headers?.accept || "").split(",")[0]}`); return fetch(url, init); },
  });
  for (const f of res.failures) console.error(`  ${f.method} ${f.path} (${f.kind}): ${f.status} [from ${f.source}] ${f.detail || ""}`);
  if (res.failures.length) console.error(srv.log().split("\n").filter((l) => /WARN|referral|aws-marketplace|AWS Marketplace/i.test(l)).slice(-15).join("\n"));
  console.log(summaryLine(res));
  console.log(`  /.well-known documents off in this boot: ${res.offDocuments.join(", ") || "none"}`);
  ok(res.failures.length === 0, `every published address answers as documented (${res.failures.length} failed)`);
  {
    const listed = await (await fetch(`${srv.url}/api/payee-screen?address=${LISTED_FIXTURE}`)).json().catch(() => null);
    const clean = await (await fetch(`${srv.url}/api/payee-screen?address=0x000000000000000000000000000000000000dEaD`)).json().catch(() => null);
    // A list the boot downloads may replace the stored one, so the fixture is
    // read only for the loaded flag; the example must answer its 200.
    ok(listed?.loaded === true && clean?.loaded === true && clean?.listed === false, `the boot holds a sanctions list: the payee screen answers the documented example (${JSON.stringify(listed)} ${JSON.stringify(clean)})`);
  }
  ok(res.counts.addresses > CATALOG_FLOOR && res.counts.opened === res.counts.addresses, `every collected address was opened (${res.counts.opened} of ${res.counts.addresses})`);
  const has = (s) => opened.includes(s);
  ok(has("GET /aws text/html") && has("POST /aws application/json") && has("GET /aws/start text/html") && has("GET /aws/openapi.json application/json") && has("GET /aws/.well-known/jwks.json application/json"), "the AWS endpoint (as a browser and as a client), its setup page, document and JWKS were opened");
  ok(REF_SLUGS.every((s) => has(`POST /ref/${s} application/json`)), "every referral copy was opened");
  ok(res.counts.external >= 1, "the referral 402's setup address is listed (off-host: opened only against production)");
  ok(has("GET /mcp text/html") && has("GET /mcp application/json"), "/mcp was opened as a browser and as a client");
  {
    const b = await fetch(`${srv.url}/mcp`, { headers: { accept: "text/html" }, redirect: "manual" });
    const c = await fetch(`${srv.url}/mcp`, { headers: { accept: "application/json, text/event-stream" } });
    ok(b.status === 302 && b.headers.get("location") === "/docs/MCP-Connector" && c.status === 405 && c.headers.get("allow") === "POST", `a browser opening /mcp is sent to the connector page (${b.status} ${b.headers.get("location")}); a client keeps 405 with Allow: POST (${c.status})`);
  }
  ok(has("GET /llms-full.txt text/plain") && has("GET /.well-known/x402 application/json") && has("GET /how-to-pay text/html"), "the llms files, a /.well-known document and a seed page were opened");
  ok(res.counts.external > 0 && res.counts.externalOpened === 0, `off-host addresses are listed, not opened, against loopback (${res.counts.external})`);
  ok((res.allowed["paid-route"] || 0) > 0, `paid routes answered their 402 (${res.allowed["paid-route"]})`);
} finally {
  await srv?.stop();
  stripeStub.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

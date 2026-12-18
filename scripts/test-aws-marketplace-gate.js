#!/usr/bin/env node
// The AWS Marketplace front door (/aws/<slug>, src/aws-marketplace-gate.js).
//
// Part 1, in this process, against a stub of the AWS Marketplace payment
// service's signing keys (a local JWKS) and a test quote key generated here:
//   - the settings: off without the key, off with a setting unusable;
//   - the 402 carries exactly one offer, `exact` on aws:base in iso4217:USD,
//     whose quote verifies against the published JWKS, and the same quote
//     with its price altered does not (and is refused as a payment);
//   - a valid payment token is served once and booked once, on the rail
//     "aws", its transaction the payment id;
//   - a replayed, expired or DPoP-unproven token is refused and not booked;
//   - an input refusal and a failed run leave the payment usable (bounded);
//   - an unpaid HEAD never runs the tool.
// Part 2, booted servers in paid mode: with the switch off /aws answers as an
// unknown path and the direct routes' 402s are byte-identical with the switch
// on; with it on, the bought call is served and booked once.
//
//   node scripts/test-aws-marketplace-gate.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, createSign, createVerify, createPublicKey, randomUUID } from "node:crypto";
import express from "express";
import { readFileSync } from "node:fs";
import { serverSource } from "./lib/server-source.js";
import { bootPaidServer } from "./lib/paid-boot.js";
import { notChargedOn, withoutChargeSentences } from "../src/not-charged.js";

const gateMod = await import("../src/aws-marketplace-gate.js");
const { awsMarketplaceConfig, awsMarketplaceConfigProblem, awsIneligibility, awsRoutes, createAwsPaymentClaims, createAwsMarketplaceGate, createAwsRateLimits, paymentJwksBase, callerUrlFields, awsOwnBuyers, isOwnAwsBuyer, awsOwnBuyKeyDigest, takeAwsOwnBuyHeader, isAwsOwnBuyRequest, AWS_OWN_BUY_HEADER, AWS_DEFAULT_SLUGS, AWS_DEFAULTS } = gateMod;
const { limiterKey } = await import("../src/rate-limit.js");
const { markResaleBarred, markResaleComputed } = await import("../src/resale-terms.js");
const { PRIVATE_RAILS, COUNTED_RAILS, isCountedRail, isPaidRail, UNCOUNTED_PRIVATE_RAILS, PUBLIC_RAIL_SQL } = await import("../src/paid-rails.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const b64u = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const claimsOf = (jwt) => JSON.parse(Buffer.from(String(jwt).split(".")[1], "base64url").toString("utf8"));
function signJwt(header, payload, privateKey) {
  const input = `${b64u(header)}.${b64u(payload)}`;
  const s = createSign("SHA256"); s.update(input);
  return `${input}.${s.sign({ key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
function verifyJwt(jwt, jwk) {
  const [h, p, sig] = String(jwt).split(".");
  const v = createVerify("SHA256"); v.update(`${h}.${p}`);
  return v.verify({ key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
}

// The quote-signing key (the seller's) and the stand-in payment service's key: both made here, never stored.
const seller = generateKeyPairSync("ec", { namedCurve: "P-256" });
const SELLER_PEM = seller.privateKey.export({ type: "pkcs8", format: "pem" });
const service = generateKeyPairSync("ec", { namedCurve: "P-256" });
const SERVICE_KID = "stub-service-1";
const serviceJwk = { ...service.publicKey.export({ format: "jwk" }), kid: SERVICE_KID, alg: "ES256", use: "sig" };
const ISSUER = "awsmp-agentpay.amazonaws.com";
const PRODUCT = "prod-testproduct01";

const jwksStub = createServer((req, res) => {
  if (req.url === "/.well-known/jwks.json") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ keys: [serviceJwk] })); }
  res.writeHead(404); res.end();
});
await new Promise((r) => jwksStub.listen(0, "127.0.0.1", r));
const JWKS_BASE = `http://127.0.0.1:${jwksStub.address().port}`;

function paymentToken(quoteToken, { id = `awsmp-${randomUUID()}`, expIn = 300, cnf = null, issuer = ISSUER, sub = "buyer-test" } = {}) {
  const q = claimsOf(quoteToken);
  const now = Math.floor(Date.now() / 1000);
  const token = signJwt({ alg: "ES256", kid: SERVICE_KID, typ: "JWT" }, { iss: issuer, sub, aud: q.iss, iat: now - 1, exp: now + expIn, jti: id, payment_id: id, quote_token: quoteToken, ...(cnf ? { cnf } : {}) }, service.privateKey);
  return { token, id };
}
const paymentHeader = (required, token) => Buffer.from(JSON.stringify({ x402Version: 2, resource: required.resource, accepted: required.accepts[0], payload: { paymentToken: token, paymentId: "buyer-set-anything" } })).toString("base64");
const readRequired = (r) => JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));

const ENV = { AWS_MARKETPLACE_QUOTE_KEY: Buffer.from(SELLER_PEM).toString("base64"), AWS_MARKETPLACE_QUOTE_KEY_ID: "quote-test-1", AWS_MARKETPLACE_PRODUCT_ID: PRODUCT, AWS_MARKETPLACE_SLUGS: "echo,flaky,binary,ident", AWS_MARKETPLACE_PAYMENT_JWKS_URL: JWKS_BASE };

// ---- settings ------------------------------------------------------------------
{
  ok(awsMarketplaceConfig({}, { baseUrl: "https://example.test" }) === null && awsMarketplaceConfigProblem({}) === null, "no quote key: the gate is off and nothing is said");
  for (const name of ["AWS_MARKETPLACE_QUOTE_KEY_ID", "AWS_MARKETPLACE_PRODUCT_ID"]) {
    const env = { ...ENV, [name]: "" };
    ok(awsMarketplaceConfig(env, { baseUrl: "https://example.test" }) === null && /missing/.test(awsMarketplaceConfigProblem(env)), `${name} missing: off, and the reason names it`);
  }
  ok(awsMarketplaceConfig({ ...ENV, AWS_MARKETPLACE_QUOTE_KEY: "not a key" }, { baseUrl: "https://example.test" }) === null, "a quote key that is not a PEM: off");
  ok(awsMarketplaceConfig({ ...ENV, AWS_MARKETPLACE_PRODUCT_ID: "12345" }, { baseUrl: "https://example.test" }) === null, "a product id that is not prod-...: off");
  ok(awsMarketplaceConfig({ ...ENV, AWS_MARKETPLACE_PAYMENT_JWKS_URL: "https://keys.example.test" }, { baseUrl: "https://example.test" }) === null, "payment-service keys read from a host that is not AWS's: off");
  ok(paymentJwksBase("https://agenticcommerce-marketplace.us-east-1.api.aws") === "https://agenticcommerce-marketplace.us-east-1.api.aws" && paymentJwksBase("http://127.0.0.1:9") === "http://127.0.0.1:9" && paymentJwksBase("http://10.0.0.1") === undefined, "the payment-service key host: AWS over https, or loopback");
  const cfg = awsMarketplaceConfig(ENV, { baseUrl: "https://example.test/x" });
  ok(cfg && cfg.serviceUrl === "https://example.test/aws" && cfg.productId === PRODUCT && cfg.quoteSeconds === 300 && cfg.retryMax === 2, "a usable configuration: the quote issuer is the origin plus /aws");
  const dflt = awsMarketplaceConfig({ ...ENV, AWS_MARKETPLACE_SLUGS: "" }, { baseUrl: "https://example.test" });
  ok(dflt && dflt.slugs.join(",") === AWS_DEFAULT_SLUGS.join(","), "with no slug list, the first listing is the default set");
}

// ---- eligibility ---------------------------------------------------------------
const handlerRuns = { echo: 0, flaky: 0 };
let flakyFailures = 0;
let slowNext = 0;
const DEFS = {
  "POST /api/echo": { route: "POST /api/echo", slug: "echo", name: "Echo", category: "text", price: "$0.003", description: "Echo text.", discovery: { inputSchema: { properties: { text: { type: "string" } }, required: ["text"] }, input: { text: "hi" } }, handler: async (i) => { handlerRuns.echo++; return { echo: i.text }; } },
  "POST /api/flaky": { route: "POST /api/flaky", slug: "flaky", name: "Flaky", category: "text", price: "$0.002", description: "Fails on demand.", discovery: { inputSchema: { properties: { text: { type: "string" } } }, input: { text: "x" } }, handler: async (_i, req) => { handlerRuns.flaky++; if (slowNext > 0) { const ms = slowNext; slowNext = 0; await new Promise((r) => setTimeout(r, ms)); } if (flakyFailures > 0) { flakyFailures--; throw Object.assign(new Error(`upstream unavailable.${notChargedOn(req)} Retry shortly.`), { statusCode: 502 }); } return { fine: true }; } },
  "POST /api/binary": { route: "POST /api/binary", slug: "binary", name: "Binary", category: "media", price: "$0.002", mimeType: "image/png", description: "Bytes.", discovery: { input: {} }, handler: async () => ({}) },
  "POST /api/ident": { route: "POST /api/ident", slug: "ident", name: "Ident", category: "memory", price: "$0.002", description: "Wallet memory.", discovery: { input: {} }, handler: async () => ({}) },
};
// The stand-in tools are cleared for resale through a third party (src/resale-terms.js).
for (const d of Object.values(DEFS)) d.resaleCleared = true;
{
  ok(awsIneligibility(DEFS["POST /api/echo"]) === null, "a fixed-price JSON tool is eligible");
  ok(/not cleared for resale/.test(awsIneligibility({ ...DEFS["POST /api/echo"], resaleCleared: undefined })) && awsIneligibility({ ...DEFS["POST /api/echo"], resaleCleared: undefined }, { compute: true }) === null, "a tool whose upstream terms are not cleared is refused; one that reaches no upstream needs no clearance");
  ok(/identity-bound/.test(awsIneligibility(DEFS["POST /api/ident"], { identityBound: true })), "an identity-bound route is refused");
  ok(/bytes/.test(awsIneligibility(DEFS["POST /api/binary"])), "a tool that answers bytes is refused");
  ok(/model/.test(awsIneligibility({ ...DEFS["POST /api/echo"], modelBacked: true })), "a model-backed tool is refused");
  ok(/model tier/.test(awsIneligibility({ ...DEFS["POST /api/echo"], category: "llm" })), "a model tier is refused");
  ok(/priced per request/.test(awsIneligibility({ ...DEFS["POST /api/echo"], quote: () => 0.01 })), "a tool priced per request is refused");
  ok(/outlives/.test(awsIneligibility(DEFS["POST /api/echo"], { lastingEffect: true })) && /outside seller/.test(awsIneligibility(DEFS["POST /api/echo"], { paysThirdParty: true })) && /long-running/.test(awsIneligibility(DEFS["POST /api/echo"], { longRunning: true })), "lasting effect, outside seller and long-running are refused");
  ok(/own host/.test(awsIneligibility({ ...DEFS["POST /api/echo"], discovery: { input: { domain: "agent402.tools" } } }, {}, { ownHosts: ["agent402.tools"] })), "a tool whose example names this host is refused");

  // Resold through a third party: a source whose terms bar it, or content a third party owns.
  const [barred] = markResaleBarred([{ ...DEFS["POST /api/echo"], slug: "barred" }], ["barred"], "raw pass-through of a source that bars resale");
  ok(awsIneligibility(barred) === "raw pass-through of a source that bars resale", "a resale-barred tool is refused, quoting its reason");
  const [computed] = markResaleComputed([{ ...DEFS["POST /api/echo"], slug: "computed" }], ["computed"]);
  ok(awsIneligibility(computed) === null, "control: a tool computed from such a source stays eligible");
  const withInput = (inputSchema, input) => ({ ...DEFS["POST /api/echo"], discovery: { inputSchema: { properties: inputSchema }, input } });
  const cases = [
    ["a url field", withInput({ url: { type: "string" } }, { url: "https://example.com/a" }), ["url"]],
    ["a urls list", withInput({ urls: { type: "array", items: { type: "string" } } }, { urls: ["https://example.com/a"] }), ["urls"]],
    ["an imageUrl field", withInput({ imageUrl: { type: "string" } }, {}), ["imageUrl"]],
    ["a feed_url field", withInput({ feed_url: { type: "string" } }, {}), ["feed_url"]],
    ["a uri-format field", withInput({ target: { type: "string", format: "uri" } }, {}), ["target"]],
    ["an href field", withInput({ href: { type: "string" } }, {}), ["href"]],
    ["an example value that is a web address", withInput({ text: { type: "string" } }, { source: "https://example.com/a.pdf" }), ["source"]],
  ];
  for (const [label, def, fields] of cases) {
    ok(JSON.stringify(callerUrlFields(def)) === JSON.stringify(fields) && /third-party content from a URL the caller names/.test(awsIneligibility(def)), `a tool with ${label} is refused, naming the field`);
  }
  ok(callerUrlFields(withInput({ text: { type: "string" }, links: { type: "array" } }, { text: "see https://example.com/a for more" })).length === 0, "control: prose that mentions an address and a list of links to inspect are not URL inputs");
}

// ---- the default listing, on the real tool definitions ------------------------------
{
  ok(!AWS_DEFAULT_SLUGS.some((s) => ["extract", "render", "pdf-to-markdown"].includes(s)), "the default listing holds no tool that reads a caller-named page or document");
  const real = new Map();
  for (const mod of ["../src/tools/kit2.js", "../src/tools/sql-guard-kit.js", "../src/tools/email-guard-kit.js", "../src/tools/sanctions-kit.js", "../src/tools/demand-kit.js"]) {
    for (const v of Object.values(await import(mod))) if (Array.isArray(v)) for (const t of v) if (t && typeof t === "object" && t.slug && !real.has(t.slug)) real.set(t.slug, t);
  }
  // The guards are read here from their kits; the whole default list is booted
  // and checked served by scripts/test-aws-start-page.js.
  const guards = ["redact", "sql-guard", "email-guard", "sanctions-name", "sanctions-wallet"];
  ok(guards.every((s) => AWS_DEFAULT_SLUGS.includes(s)), "the default listing holds the five guards");
  // The server's own compute reading (src/pow.js), as the boot passes it.
  const { isComputePayable } = await import("../src/pow.js");
  for (const slug of guards) ok(real.has(slug) && awsIneligibility(real.get(slug), { compute: isComputePayable(real.get(slug)) }) === null, `default ${slug}: its real definition passes the boot checks`);
  ok(/third-party content from a URL the caller names \(url\)/.test(awsIneligibility(real.get("pdf-to-markdown")) || ""), "pdf-to-markdown's real definition is refused: it reads a caller-named URL");
}

// ---- the rail ------------------------------------------------------------------
// Owner decision 2026-11-30: AWS sales are in the public totals (their own
// source only in the operator's by-source view); the row itself stays private (PUBLIC_RAIL_SQL leaves it
// out of every row reader). scripts/test-revenue-sources.js reads every public
// reader against a seeded AWS sale.
ok(PRIVATE_RAILS.includes("aws") && !UNCOUNTED_PRIVATE_RAILS.includes("aws") && COUNTED_RAILS.includes("aws") && isCountedRail("aws") && !isPaidRail("aws") && PUBLIC_RAIL_SQL.includes("'aws'"), "aws is a private rail every public figure counts, no public row reader returns, and no paying-rail reader sees");
ok(isCountedRail("referral") && PRIVATE_RAILS.includes("referral"), "referral keeps its place: private and counted");

// ---- the gate in this process ---------------------------------------------------
const config = awsMarketplaceConfig(ENV, { baseUrl: "http://127.0.0.1:1" });
const routes = awsRoutes(config, DEFS, (d) => ({ identityBound: d.slug === "ident" }), { ownHosts: ["agent402.tools"] });
ok(routes.defs.size === 2 && routes.refused.length === 2 && routes.refused.every((r) => r.reason), "boot checks: two listed tools served, two refused with a reason");
const sales = [];
const claims = createAwsPaymentClaims({ log: () => {} });
const gate = await createAwsMarketplaceGate({
  config, defs: routes.defs, claims,
  recordSale: (row) => { sales.push(row); },
  preValidate: (def, req) => (def.slug === "echo" && !(req.body && typeof req.body.text === "string") ? { status: 400, body: { error: "Missing required parameter: text", howToCall: { url: "https://agent402.tools/api/echo" }, docs: "https://agent402.tools/docs" } } : null),
  ownHosts: ["agent402.tools"], log: () => {},
});
const app = express();
app.use(express.json());
app.all(["/aws", "/aws/:slug"], (req, res, next) => gate.handler(req, res, next));
app.use((req, res) => res.status(404).json({ error: "not found" }));
const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const BASE = `http://127.0.0.1:${srv.address().port}`;
const post = (path, body, headers = {}, signal = undefined) => fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal });

async function quote(path = "/aws/echo") {
  const r = await post(path, undefined);
  return { r, required: r.status === 402 ? readRequired(r) : null };
}

{
  const { r, required } = await quote();
  ok(r.status === 402 && required, "an unpaid request with no input: 402 with PAYMENT-REQUIRED");
  const a = required.accepts;
  ok(a.length === 1 && a[0].scheme === "exact" && a[0].network === "aws:base" && a[0].asset === "iso4217:USD" && a[0].amount === "0.003" && a[0].payTo === "urn:x402:agentic-commerce:see-quote", "one offer only: exact on aws:base, USD, the list price, the product inside the quote");
  const body = await r.text();
  const resourceUrl = new URL(required.resource.url);
  ok(JSON.stringify(JSON.parse(body)) === JSON.stringify({ error: "Payment required" }) && resourceUrl.origin === BASE && resourceUrl.pathname === "/aws/echo" && required.extensions === undefined, "the 402 body is the bare refusal, its resource is the route itself, and it declares no extension");
  const q = a[0].extra.quoteToken;
  const claims0 = claimsOf(q);
  ok(claims0.iss === config.serviceUrl && claims0.aud === "aws:marketplace" && claims0.price?.amount === "0.003" && claims0.price?.currency === "USD" && claims0.settlement?.product_id === PRODUCT && claims0.payTo === PRODUCT && claims0.network === "aws:base" && claims0.scheme === "exact" && claims0.reference === "echo", "the quote's claims: issuer, audience, price, product, scheme, network, route");
  const jwk = gate.jwks.keys.find((k) => k.kid === "quote-test-1");
  ok(jwk && !("d" in jwk), "the published JWKS holds the quote key's public half under its key id");
  ok(verifyJwt(q, jwk), "a signed quote verifies against the published key");
  const [h, , sig] = q.split(".");
  const altered = `${h}.${b64u({ ...claims0, price: { amount: "0.0001", currency: "USD" } })}.${sig}`;
  ok(!verifyJwt(altered, jwk), "the same quote with its price altered does not verify");
  // ... and paying with it is refused, nothing run or booked.
  const before = handlerRuns.echo;
  const { token } = paymentToken(altered);
  const paid = await post("/aws/echo", { text: "hi" }, { "payment-signature": paymentHeader(required, token) });
  ok(paid.status === 402 && handlerRuns.echo === before && sales.length === 0, "a payment carrying the altered quote: refused (402), not run, not booked");
}

{
  const { required } = await quote();
  const { token, id } = paymentToken(required.accepts[0].extra.quoteToken);
  const hdr = paymentHeader(required, token);
  const r = await post("/aws/echo", { text: "hello" }, { "payment-signature": hdr });
  const j = await r.json();
  await new Promise((res) => setTimeout(res, 20));
  ok(r.status === 200 && j.echo === "hello", "a valid payment token: served");
  ok(sales.length === 1 && sales[0].tx === id && sales[0].rail === "aws" && sales[0].network === "aws:base" && sales[0].priceUsd === 0.003 && sales[0].payer === null && sales[0].slug === "echo", "booked once: rail aws, the payment id as the transaction, the list price, no payer");
  const pr = r.headers.get("payment-response");
  ok(pr && JSON.parse(Buffer.from(pr, "base64").toString("utf8")).transaction === id, "the receipt names the payment id");
  const runs = handlerRuns.echo;
  const again = await post("/aws/echo", { text: "hello" }, { "payment-signature": hdr });
  const aj = await again.json();
  await new Promise((res) => setTimeout(res, 20));
  ok(again.status === 409 && aj.errorReason === "payment_replayed" && handlerRuns.echo === runs && sales.length === 1, "the same payment again: refused (409), not run, not booked again");
}

{
  const { required } = await quote();
  const { token } = paymentToken(required.accepts[0].extra.quoteToken, { expIn: -30 });
  const runs = handlerRuns.echo;
  const r = await post("/aws/echo", { text: "x" }, { "payment-signature": paymentHeader(required, token) });
  ok(r.status === 402 && readRequired(r).error === "payment_expired" && handlerRuns.echo === runs && sales.length === 1, "an expired payment token: 402 payment_expired, not run, not booked");
  const forged = paymentToken(required.accepts[0].extra.quoteToken, { issuer: "someone-else" });
  const f = await post("/aws/echo", { text: "x" }, { "payment-signature": paymentHeader(required, forged.token) });
  ok(f.status === 402 && handlerRuns.echo === runs && sales.length === 1, "a token from another issuer: refused, not run, not booked");
}

{
  // A DPoP-bound token without its proof, then with one.
  const buyer = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const bj = buyer.publicKey.export({ format: "jwk" });
  const jkt = createHash("sha256").update(JSON.stringify({ crv: bj.crv, kty: bj.kty, x: bj.x, y: bj.y })).digest("base64url");
  const { required } = await quote();
  const { token, id } = paymentToken(required.accepts[0].extra.quoteToken, { cnf: { jkt } });
  const runs = handlerRuns.echo;
  const r = await post("/aws/echo", { text: "p" }, { "payment-signature": paymentHeader(required, token) });
  ok(r.status === 402 && readRequired(r).error === "dpop_required" && handlerRuns.echo === runs, "a key-bound token with no DPoP proof: refused before verification, not run");
  const proof = signJwt({ typ: "dpop+jwt", alg: "ES256", jwk: { kty: bj.kty, crv: bj.crv, x: bj.x, y: bj.y } }, { jti: randomUUID(), htm: "POST", htu: `${BASE}/aws/echo`, iat: Math.floor(Date.now() / 1000), ath: createHash("sha256").update(token).digest("base64url") }, buyer.privateKey);
  const p = await post("/aws/echo", { text: "p" }, { "payment-signature": paymentHeader(required, token), dpop: proof });
  await new Promise((res) => setTimeout(res, 20));
  ok(p.status === 200 && sales.some((s) => s.tx === id), "with its proof: served and booked");
}

{
  // Input refused before the run: the payment stays usable.
  const { required } = await quote();
  const { token, id } = paymentToken(required.accepts[0].extra.quoteToken);
  const hdr = paymentHeader(required, token);
  const runs = handlerRuns.echo;
  const r = await post("/aws/echo", { nope: 1 }, { "payment-signature": hdr });
  const j = await r.json();
  ok(r.status === 400 && j.paymentUsed === false && handlerRuns.echo === runs && !("howToCall" in j) && !("docs" in j), "a paid request with an input refused: 400, payment not used, nothing pointing elsewhere");
  const good = await post("/aws/echo", { text: "fixed" }, { "payment-signature": hdr });
  await new Promise((res) => setTimeout(res, 20));
  ok(good.status === 200 && sales.filter((s) => s.tx === id).length === 1, "the same payment with the input corrected: served and booked once");
}

{
  // A run that fails gives the payment back, at most retryMax times.
  const { required } = await quote("/aws/flaky");
  const { token, id } = paymentToken(required.accepts[0].extra.quoteToken);
  const hdr = paymentHeader(required, token);
  flakyFailures = 1;
  const r1 = await post("/aws/flaky", { text: "a" }, { "payment-signature": hdr });
  const j1 = await r1.json();
  ok(r1.status === 502 && j1.paymentUsed === false && j1.attemptsLeft === 2, "a failed run: the error, and the payment usable for two more attempts");
  // The payment was taken before the handler ran: a handler's "Nothing was
  // charged" (src/not-charged.js, printed on a route call) is not passed on.
  ok(j1.error === "upstream unavailable. Retry shortly." && !/charged/i.test(JSON.stringify(j1)), `a failed run's error drops the handler's not-charged sentence (${j1.error})`);
  const first = (await gate.failed()).find((f) => f.paymentId === id);
  ok(first && first.attemptsLeft === 2 && first.retryable === true && first.resolved === null && first.status === 502 && typeof first.retryUntil === "string", `a first failed attempt is recorded at once, with the attempts left and that the payment can still be retried (${JSON.stringify(first)})`);
  const r2 = await post("/aws/flaky", { text: "a" }, { "payment-signature": hdr });
  await new Promise((res) => setTimeout(res, 20));
  ok(r2.status === 200 && sales.filter((s) => s.tx === id).length === 1, "the resend: served and booked once");
  const after = (await gate.failed()).find((f) => f.paymentId === id);
  ok(after && after.resolved === "served" && after.retryable === false, `the entry is marked answered when the resend is served (${JSON.stringify(after)})`);

  const second = await quote("/aws/flaky");
  const t2 = paymentToken(second.required.accepts[0].extra.quoteToken);
  const h2 = paymentHeader(second.required, t2.token);
  flakyFailures = 5;
  const outs = [];
  const bodies = [];
  for (let i = 0; i < 4; i++) { const r = await post("/aws/flaky", { text: "b" }, { "payment-signature": h2 }); outs.push(r.status); bodies.push(await r.json().catch(() => ({}))); }
  await new Promise((res) => setTimeout(res, 20));
  ok(outs.join(",") === "502,502,502,409" && !sales.some((s) => s.tx === t2.id), "three failed attempts spend it: the fourth is refused, nothing booked");
  ok(bodies[2].paymentUsed === true && !/\b(?:not|never) charged\b|nothing (?:was|is) charged/i.test(JSON.stringify(bodies[2])), "the attempt that spends the payment says it was used and never that nothing was charged");
  const rec = (await gate.failed()).find((f) => f.paymentId === t2.id);
  ok(rec && rec.slug === "flaky" && rec.status === 502 && rec.reason === "tool_error" && typeof rec.at === "string" && rec.attempts === 3 && rec.attemptsLeft === 0 && rec.retryable === false && rec.resolved === null && gate.stats().chargedWithoutAnswer === 1, `the spent payment is on the operator record of paid runs without an answer (${JSON.stringify(rec)})`);
  flakyFailures = 0;
}

{
  // A hang-up before the answer, never sent again: recorded as a closed
  // connection whose payment can still be retried while it is valid.
  const { required } = await quote("/aws/flaky");
  const { token, id } = paymentToken(required.accepts[0].extra.quoteToken);
  slowNext = 400;
  const ac = new AbortController();
  const pending = post("/aws/flaky", { text: "slow" }, { "payment-signature": paymentHeader(required, token) }, ac.signal).catch(() => null);
  await new Promise((res) => setTimeout(res, 80));
  ac.abort();
  await pending;
  await new Promise((res) => setTimeout(res, 600));
  const hung = (await gate.failed()).find((f) => f.paymentId === id);
  ok(hung && hung.status === 499 && hung.reason === "connection_closed" && hung.attemptsLeft === 2 && hung.retryable === true && hung.resolved === null, `a hang-up never re-sent is recorded, retryable while valid (${JSON.stringify(hung)})`);
}

{
  const runs = handlerRuns.echo;
  const h = await fetch(`${BASE}/aws/echo`, { method: "HEAD" });
  ok(h.status === 405 && h.headers.get("allow") === "POST" && handlerRuns.echo === runs, "an unpaid HEAD: 405, the tool not run");
  const g = await fetch(`${BASE}/aws/echo`);
  ok(g.status === 405, "a GET of a POST tool: 405");
  const page = await fetch(`${BASE}/aws`, { redirect: "manual", headers: { accept: "text/html,application/xhtml+xml" } });
  ok(page.status === 302 && page.headers.get("location") === "/aws/start" && handlerRuns.echo === runs, "a browser opening /aws itself is sent to the setup page, the tool not run");
  const machine = await fetch(`${BASE}/aws`, { redirect: "manual", headers: { accept: "application/json" } });
  const mj = await machine.json().catch(() => ({}));
  ok(machine.status === 405 && mj.start === "/aws/start", "a machine GET of /aws keeps the 405, which names the setup page");
  const tool = await fetch(`${BASE}/aws/echo`, { redirect: "manual", headers: { accept: "text/html" } });
  ok(tool.status === 405, "control: a browser GET of a tool path is not redirected");
  const bad = await post("/aws/echo", { nope: 1 });
  const bj = await bad.json();
  ok(bad.status === 400 && !bad.headers.get("payment-required") && !("howToCall" in bj), "an unpaid request with an input that cannot run: 400 before any quote");
  const bare = await quote("/aws");
  ok(bare.r.status === 402 && bare.required.accepts[0].extra.quoteToken && claimsOf(bare.required.accepts[0].extra.quoteToken).reference === "echo", "the endpoint URL itself answers 402 (the first listed tool)");
  const nope = await post("/aws/binary", {});
  ok(nope.status === 404, "a refused slug is not served");
  const cased = await post("/AWS/echo", {});
  ok(cased.status === 404, "only the canonical spelling is served");
}

{
  // The shared record over a Redis-shaped client: one claim per payment id across two instances.
  const store = new Map();
  const fake = { async set(k, v, o) { if (o?.NX && store.has(k)) return null; store.set(k, v); return "OK"; }, async incr(k) { const n = (Number(store.get(k)) || 0) + 1; store.set(k, String(n)); return n; }, async pExpire() { return 1; }, async del(k) { return store.delete(k) ? 1 : 0; } };
  const a = createAwsPaymentClaims({ getClient: async () => fake, log: () => {} });
  const b = createAwsPaymentClaims({ getClient: async () => fake, log: () => {} });
  const until = Date.now() + 60_000;
  ok((await a.begin("p1", until, 0)) === "ok" && (await b.begin("p1", until, 0)) === "used", "one payment id, two instances: the second is refused");
  ok((await a.seenProof("j1")) === false && (await b.seenProof("j1")) === true, "a DPoP proof id is recorded once across instances");
  const broken = createAwsPaymentClaims({ getClient: async () => ({ set: async () => { throw new Error("down"); } }), log: () => {} });
  ok((await broken.begin("p2", until, 0)) === "ok" && (await broken.begin("p2", until, 0)) === "used", "Redis failing: this process's record still takes each payment once");
}
await new Promise((r) => srv.close(r));

// ---- the record of paid calls without an answer: durable and bounded ---------------
{
  const { createAwsUnansweredBook, unansweredEntry, AWS_UNANSWERED_REASONS } = await import("../src/aws-unanswered.js");
  const { mkdtempSync, readFileSync: rf } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const file = join(mkdtempSync(join(tmpdir(), "aws-unanswered-")), "aws-unanswered.json");
  let t = Date.parse("2026-11-23T12:00:00Z");
  const book = createAwsUnansweredBook({ file, now: () => t, max: 3, log: () => {} });
  ok(await book.record({ paymentId: "pay-1", slug: "echo", status: 502, priceUsd: 0.003 }), "an entry is recorded");
  const again = createAwsUnansweredBook({ file, now: () => t, max: 3, log: () => {} });
  const l1 = await again.list();
  ok(l1.ok && l1.entries.length === 1 && l1.entries[0].paymentId === "pay-1" && l1.entries[0].slug === "echo" && l1.entries[0].at === "2026-11-23T12:00:00.000Z" && l1.entries[0].reason === "tool_error" && l1.entries[0].status === 502 && l1.entries[0].priceUsd === 0.003, `a new book over the same store reads it back (a deploy keeps it) (${JSON.stringify(l1.entries[0])})`);
  ok(Object.keys(l1.entries[0]).sort().join() === "at,attempts,attemptsLeft,lastAt,paymentId,priceUsd,reason,resolved,resolvedAt,retryUntil,retryable,slug,status", `an entry holds the payment id, tool, times, status, reason, price and whether it can be retried, and nothing about the buyer (${Object.keys(l1.entries[0]).sort().join()})`);
  for (const [i, st] of [[2, 499], [3, 500], [4, 504]].entries()) { t += 1000; await book.record({ paymentId: `pay-${st[0]}`, slug: "echo", status: st[1], priceUsd: 0.003 }); void i; }
  const l2 = await book.list();
  ok(l2.entries.length === 3 && l2.entries[0].paymentId === "pay-2" && l2.entries[0].reason === AWS_UNANSWERED_REASONS.closed, `the record keeps its newest entries up to its bound (${l2.entries.map((e) => e.paymentId).join(",")})`);
  t += 401 * 86_400_000;
  ok((await book.list()).entries.length === 0, "entries past the keep window are not read back");
  ok(unansweredEntry({ paymentId: "", slug: "echo", status: 500 }) === null && unansweredEntry({ paymentId: "p", slug: "../x", status: 500 }) === null, "an entry without a usable payment id or slug is not recorded");
  ok(/"entries"/.test(rf(file, "utf8")), "the record is written to its store");
  const broken = createAwsUnansweredBook({ doc: { update: async () => ({ ok: false, error: "down" }), read: async () => ({ ok: false }) }, log: () => {} });
  ok((await broken.record({ paymentId: "p9", slug: "echo", status: 500 })) === false && (await broken.list()).ok === false, "a store that does not answer: the record says so, never throws");
  // Standing and the owed word: retryable while attempts remain and the
  // payment is valid; owed once neither holds and the notice has passed;
  // resolved by a served resend or the operator's review.
  {
    const { awsUnansweredWord } = await import("../src/aws-unanswered.js");
    let n = Date.parse("2026-11-23T12:00:00Z");
    const f2 = join(mkdtempSync(join(tmpdir(), "aws-unanswered-")), "aws-unanswered.json");
    const b = createAwsUnansweredBook({ file: f2, now: () => n, log: () => {} });
    await b.record({ paymentId: "retry-1", slug: "echo", status: 502, priceUsd: 0.003, attemptsLeft: 2, retryUntilMs: n + 300_000 });
    await b.record({ paymentId: "spent-1", slug: "echo", status: 502, priceUsd: 0.003, attemptsLeft: 0, retryUntilMs: n + 300_000 });
    const word = async () => awsUnansweredWord((await b.list()).entries, { now: n, noticeMinutes: 15, owedHours: 48 });
    ok((await word()).status === "none", "inside the notice: nothing reads owed");
    n += 16 * 60_000;
    let w = await word();
    ok(w.status === "owed" && w.owed === 1 && w.retryable === 0, `past the notice: the spent payment reads owed; the other's validity has passed too but its notice has not (${JSON.stringify(w)})`);
    n += 15 * 60_000;
    w = await word();
    ok(w.status === "owed" && w.owed === 2, `a retryable payment never re-sent reads owed once its validity and the notice have passed (${JSON.stringify(w)})`);
    ok(await b.resolve("retry-1", "served") && await b.resolve("spent-1", "reviewed"), "a served resend and the operator's review resolve entries");
    ok((await b.resolve("spent-1", "reviewed")) === false && (await b.resolve("nope", "reviewed")) === false, "resolving twice, or an unknown id, changes nothing");
    w = await word();
    ok(w.status === "none" && w.owed === 0, `resolved entries owe nothing (${JSON.stringify(w)})`);
    await b.record({ paymentId: "old-1", slug: "echo", status: 500, priceUsd: 0.003, attemptsLeft: 0, retryUntilMs: n });
    n += 49 * 3600_000;
    ok((await word()).status === "aging", "an entry owed past owedHours reads aging");
    ok(awsUnansweredWord(null, { now: n }).status === "unknown", "an unreadable record reads unknown");
  }
  // The buyer-facing wording is one sentence, the same on /aws/start and /terms.
  const { AWS_UNANSWERED_SENTENCE } = await import("../src/aws-unanswered.js");
  const startSrc = rf(new URL("../src/aws-start-page.js", import.meta.url), "utf8");
  const termsSrc = rf(new URL("../src/terms.js", import.meta.url), "utf8");
  ok(/every paid call that ends without an answer/i.test(AWS_UNANSWERED_SENTENCE) && /can still be retried/.test(AWS_UNANSWERED_SENTENCE), `the sentence names every unanswered paid call and whether it can be retried (${AWS_UNANSWERED_SENTENCE})`);
  ok(/AWS_UNANSWERED_SENTENCE/.test(startSrc) && /AWS_UNANSWERED_SENTENCE/.test(termsSrc) && !/after its last attempt is recorded/.test(startSrc + termsSrc), "/aws/start and /terms print the one sentence");
}

// ---- per-client rate limits and the pointer scrub, on a gate of their own -------------
{
  { const d = awsMarketplaceConfig(ENV, { baseUrl: "http://127.0.0.1:1" }); ok(d.quotesPerMin === AWS_DEFAULTS.quotesPerMin && d.paidPerMin === AWS_DEFAULTS.paidPerMin, "the per-minute limits default when unset"); }
  ok(/AWS_MARKETPLACE_QUOTES_PER_MIN/.test(awsMarketplaceConfigProblem({ ...ENV, AWS_MARKETPLACE_QUOTES_PER_MIN: "0" }) || "") && /AWS_MARKETPLACE_PAID_PER_MIN/.test(awsMarketplaceConfigProblem({ ...ENV, AWS_MARKETPLACE_PAID_PER_MIN: "many" }) || ""), "an unusable limit is a named setting problem (the gate stays off)");
  const cfg = awsMarketplaceConfig({ ...ENV, AWS_MARKETPLACE_QUOTES_PER_MIN: "2", AWS_MARKETPLACE_PAID_PER_MIN: "2" }, { baseUrl: "http://127.0.0.1:1" });
  ok(cfg.quotesPerMin === 2 && cfg.paidPerMin === 2, "the limits are read from the settings");
  const clock = { t: Date.now() };
  let flaky2 = 0;
  const defs2 = new Map([
    ["echo", DEFS["POST /api/echo"]],
    ["pointer", { route: "POST /api/pointer", slug: "pointer", name: "Pointer", category: "text", price: "$0.002", description: "Answers with a verify step.", discovery: { inputSchema: { properties: { text: { type: "string" } } }, input: { text: "x" } }, handler: async (i) => ({ verdict: "allow", echo: i.text, certificate: { token: "t.k.n", verifyWith: "POST /api/sql-cert-verify { sql, certificate }" }, link: "https://agent402.tools/docs", steps: ["read /mcp for more", "keep this"], note: "a path that is not a route: /api/sql-cert-verify-not" }) }],
    ["trimmed", { route: "POST /api/trimmed", slug: "trimmed", name: "Trimmed", category: "crypto", price: "$0.002", description: "Answers a figure a third party owns.", discovery: { inputSchema: { properties: { text: { type: "string" } } }, input: { text: "x" } }, handler: async () => ({ coins: [{ symbol: "USDX", price: 0.999, deviationBps: -10 }], source: "s" }), refAnswer: (a) => ({ ...a, coins: a.coins.map(({ price, ...rest }) => rest) }) }],
    ["flaky2", { route: "POST /api/flaky2", slug: "flaky2", name: "Flaky", category: "text", price: "$0.002", description: "Fails on demand.", discovery: { input: { text: "x" } }, handler: async () => { if (flaky2 > 0) { flaky2--; throw Object.assign(new Error("upstream unavailable"), { statusCode: 502 }); } return { fine: true }; } }],
  ]);
  const sold = [];
  const g2 = await createAwsMarketplaceGate({
    config: cfg, defs: defs2, claims: createAwsPaymentClaims({ log: () => {} }), recordSale: (row) => { sold.push(row); },
    ownHosts: ["agent402.tools"], ownPaths: ["/api/sql-cert-verify", "/api/echo", "/mcp"],
    clientKey: (req) => limiterKey(String(req.headers["x-test-ip"] || "127.0.0.1")),
    rateLimits: createAwsRateLimits({ quotesPerMin: cfg.quotesPerMin, paidPerMin: cfg.paidPerMin, now: () => clock.t }),
    log: () => {},
  });
  const app2 = express();
  app2.use(express.json());
  app2.all(["/aws", "/aws/:slug"], (req, res, next) => g2.handler(req, res, next));
  const srv2 = await new Promise((r) => { const s = app2.listen(0, "127.0.0.1", () => r(s)); });
  const B2 = `http://127.0.0.1:${srv2.address().port}`;
  const send = (path, body, ip, headers = {}) => fetch(`${B2}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-test-ip": ip, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const freshPay = async (path, ip, opts = {}) => { const r = await send(path, undefined, ip); const req = readRequired(r); const t = paymentToken(req.accepts[0].extra.quoteToken, opts); return { hdr: paymentHeader(req, t.token), id: t.id }; };
  try {
    // Unpaid: per address, an IPv6 address by its /64.
    const q1 = await send("/aws/echo", undefined, "2001:db8:1:1::1");
    const q2 = await send("/aws/echo", undefined, "2001:db8:1:1::2");
    const q3 = await send("/aws/echo", undefined, "2001:db8:1:1::3");
    const q3j = await q3.json();
    ok(q1.status === 402 && q2.status === 402 && q3.status === 429 && q3j.errorReason === "rate_limited" && Number(q3.headers.get("retry-after")) > 0 && !("paymentUsed" in q3j), `unpaid: past the per-minute limit one /64 is answered 429 with Retry-After (${q1.status},${q2.status},${q3.status})`);
    ok((await send("/aws/echo", undefined, "2001:db8:1:2::1")).status === 402, "another /64 is counted apart");
    ok((await send("/aws/echo", { nope: 1 }, "2001:db8:1:1::4")).status === 429, "an unpaid refusal counts against the same limit");
    clock.t += 61_000;
    ok((await send("/aws/echo", undefined, "2001:db8:1:1::1")).status === 402, "the next minute: quoted again");

    // The pointer scrub on a served answer.
    clock.t += 61_000;
    const pp = await freshPay("/aws/pointer", "198.51.100.10");
    const pr = await send("/aws/pointer", { text: "hello" }, "198.51.100.10", { "payment-signature": pp.hdr });
    const pj = await pr.json();
    ok(pr.status === 200 && pj.verdict === "allow" && pj.certificate?.token === "t.k.n" && !("verifyWith" in (pj.certificate || {})), `a served answer drops a field naming a direct route (verifyWith), keeping the rest (${JSON.stringify(pj.certificate)})`);
    ok(!("link" in pj) && JSON.stringify(pj.steps) === JSON.stringify(["keep this"]) && /verify-not/.test(pj.note || ""), "and strings naming this host or the connector; a path that is no route of ours stays");
    clock.t += 61_000;
    const own = await freshPay("/aws/pointer", "198.51.100.11");
    const oj = await (await send("/aws/pointer", { text: "my text names POST /api/echo" }, "198.51.100.11", { "payment-signature": own.hdr })).json();
    ok(oj.echo === "my text names POST /api/echo" && !("verifyWith" in (oj.certificate || {})), "a route the caller's own text names comes back whole; the answer's own pointer is still dropped");

    // A tool that declares its third-party-resale answer (refAnswer) serves
    // that answer here too, as on /ref.
    clock.t += 61_000;
    const tp = await freshPay("/aws/trimmed", "198.51.100.12");
    const tr = await send("/aws/trimmed", { text: "x" }, "198.51.100.12", { "payment-signature": tp.hdr });
    const tj = await tr.json();
    ok(tr.status === 200 && tj.coins?.[0]?.deviationBps === -10 && !("price" in (tj.coins?.[0] || {})), `/aws serves a tool's declared resale answer (${JSON.stringify(tj)})`);
    {
      const { CRYPTO_TOOLS } = await import("../src/tools/crypto-kit.js");
      const peg = CRYPTO_TOOLS.find((t) => t.slug === "stablecoin-peg");
      const declared = AWS_DEFAULT_SLUGS.filter((sl) => sl === "stablecoin-peg");
      const { RAW_MARKET_FIELDS } = await import("../src/resale-terms.js");
      const pegText = JSON.stringify(peg?.discovery?.output?.example || {});
      ok(declared.length === 0 || (typeof peg?.refAnswer !== "function" && !RAW_MARKET_FIELDS.some((k) => pegText.includes(`"${k}":`))), "stablecoin-peg, in the default listing, answers no source figure, so its public answer is the one sold");
    }

    // Paid, per client address and per buyer; a refused payment stays usable.
    clock.t += 61_000;
    const pays = [];
    for (let i = 0; i < 3; i++) { clock.t += 61_000; pays.push(await freshPay("/aws/echo", "203.0.113.5", { sub: `buyer-${i}` })); }
    clock.t += 61_000; // the quotes above are a minute behind: only the paid limit is read below
    const outs = [];
    for (const p of pays) { const r = await send("/aws/echo", { text: "x" }, "203.0.113.5", { "payment-signature": p.hdr }); outs.push([r.status, await r.json()]); }
    ok(outs[0][0] === 200 && outs[1][0] === 200 && outs[2][0] === 429 && outs[2][1].paymentUsed === false && outs[2][1].errorReason === "rate_limited", `paid: a third new payment from one address in a minute is 429, payment not used (${outs.map((o) => o[0]).join(",")})`);
    clock.t += 61_000;
    const later = await send("/aws/echo", { text: "x" }, "203.0.113.5", { "payment-signature": pays[2].hdr });
    await new Promise((r) => setTimeout(r, 20));
    ok(later.status === 200 && sold.filter((s) => s.tx === pays[2].id).length === 1, "the refused payment, sent again after the wait: served and booked once");
    const byBuyer = [];
    for (let i = 0; i < 3; i++) byBuyer.push(await freshPay("/aws/echo", `192.0.2.${20 + i}`, { sub: "one-buyer" }));
    clock.t += 61_000;
    const bOuts = [];
    for (let i = 0; i < 3; i++) bOuts.push((await send("/aws/echo", { text: "x" }, `192.0.2.${20 + i}`, { "payment-signature": byBuyer[i].hdr })).status);
    ok(bOuts.join(",") === "200,200,429", `paid: one buyer across three addresses is limited by its buyer id (${bOuts.join(",")})`);

    // A payment already accepted is never refused: its resend after a failed run is served whatever the counts read.
    clock.t += 61_000;
    const acc = await freshPay("/aws/flaky2", "198.51.100.77", { sub: "busy-buyer" });
    clock.t += 61_000;
    flaky2 = 1;
    const f1 = await send("/aws/flaky2", { text: "a" }, "198.51.100.77", { "payment-signature": acc.hdr });
    ok(f1.status === 502 && (await f1.json()).paymentUsed === false, "setup: the accepted payment's run failed and the payment is usable");
    for (let i = 0; i < 3; i++) { const o = await freshPay("/aws/echo", `198.51.100.${80 + i}`, { sub: "busy-buyer" }); await send("/aws/echo", { text: "x" }, `198.51.100.${80 + i}`, { "payment-signature": o.hdr }); }
    const resend = await send("/aws/flaky2", { text: "a" }, "198.51.100.77", { "payment-signature": acc.hdr });
    await new Promise((r) => setTimeout(r, 20));
    ok(resend.status === 200 && sold.filter((s) => s.tx === acc.id).length === 1, `the accepted payment's resend is served with its buyer past the limit (${resend.status})`);
    // A payment header that does not verify is counted as an unpaid request:
    // junk headers get no fresh quote past the limit; a payment that verifies
    // from the same address is still served.
    clock.t += 61_000;
    const junk = [];
    for (const h of [{ "x-payment": "garbage" }, { "payment-signature": "not-base64!" }, { "x-payment": Buffer.from(JSON.stringify({ x402Version: 2, payload: {} })).toString("base64") }, { "x-payment": "garbage" }]) {
      const r = await send("/aws/echo", { text: "x" }, "198.51.100.200", h);
      junk.push([r.status, r.headers.get("payment-required") ? "quote" : "none", await r.json().catch(() => ({}))]);
    }
    ok(junk[0][0] === 402 && junk[1][0] === 402 && junk[2][0] === 429 && junk[3][0] === 429 && junk[2][1] === "none" && junk[2][2].errorReason === "rate_limited" && !("paymentUsed" in junk[2][2]), `payment headers that do not verify count against the unpaid limit (${junk.map((j) => `${j[0]}/${j[1]}`).join(",")})`);
    const okPay = await freshPay("/aws/echo", "198.51.100.201", { sub: "junk-neighbor" });
    const served = await send("/aws/echo", { text: "x" }, "198.51.100.200", { "payment-signature": okPay.hdr });
    await new Promise((r) => setTimeout(r, 20));
    ok(served.status === 200 && sold.filter((s) => s.tx === okPay.id).length === 1, `a payment that verifies is served from an address past the unpaid limit (${served.status})`);
    ok(g2.stats().limitedPaid >= 2 && g2.stats().limitedUnpaid >= 2, "the operator counters record both kinds of refusal");
  } finally { await new Promise((r) => srv2.close(r)); }
}

// ---- our own AWS buyers are booked internal ------------------------------------------
{
  const own = awsOwnBuyers({ AWS_MARKETPLACE_OWN_BUYERS: " own-buyer-1, ,own-buyer-2 " });
  ok(own.size === 2 && isOwnAwsBuyer(own, "own-buyer-1") && !isOwnAwsBuyer(own, "OWN-BUYER-1") && !isOwnAwsBuyer(own, null) && !isOwnAwsBuyer(own, "") && awsOwnBuyers({}).size === 0, "AWS_MARKETPLACE_OWN_BUYERS: a trimmed comma list, exact strings, empty when unset");
  const cfg = awsMarketplaceConfig({ ...ENV, AWS_MARKETPLACE_OWN_BUYERS: "own-buyer-1,own-buyer-2" }, { baseUrl: "http://127.0.0.1:1" });
  ok(cfg && cfg.ownBuyers.has("own-buyer-2"), "the gate's settings carry the list");
  const sold = [];
  const logged = [];
  const g3 = await createAwsMarketplaceGate({
    config: cfg, defs: new Map([["echo", DEFS["POST /api/echo"]]]), claims: createAwsPaymentClaims({ log: (m) => logged.push(String(m)) }), recordSale: (row) => { sold.push(row); },
    clientKey: (req) => limiterKey(String(req.headers["x-test-ip"] || "127.0.0.1")), log: (m) => logged.push(String(m)),
  });
  const app3 = express();
  app3.use(express.json());
  app3.all(["/aws", "/aws/:slug"], (req, res, next) => g3.handler(req, res, next));
  const srv3 = await new Promise((r) => { const s = app3.listen(0, "127.0.0.1", () => r(s)); });
  const B3 = `http://127.0.0.1:${srv3.address().port}`;
  const send = (body, ip, headers = {}) => fetch(`${B3}/aws/echo`, { method: "POST", headers: { "content-type": "application/json", "x-test-ip": ip, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const freshPay = async (ip, opts) => { const r = await send(undefined, ip); const req = readRequired(r); const t = paymentToken(req.accepts[0].extra.quoteToken, opts); return { hdr: paymentHeader(req, t.token), id: t.id }; };
  try {
    const mine = await freshPay("198.51.100.150", { sub: "own-buyer-1" });
    const theirs = await freshPay("198.51.100.151", { sub: "outside-buyer" });
    const r1 = await send({ text: "x" }, "198.51.100.150", { "payment-signature": mine.hdr });
    const r2 = await send({ text: "x" }, "198.51.100.151", { "payment-signature": theirs.hdr });
    await new Promise((r) => setTimeout(r, 20));
    const rowOf = (id) => sold.find((s) => s.tx === id);
    ok(r1.status === 200 && rowOf(mine.id)?.synthetic === true && rowOf(mine.id).payer === null, "a sale from a listed own buyer is booked internal (synthetic), still with no payer");
    ok(r2.status === 200 && rowOf(theirs.id)?.synthetic === false, "a sale from any other buyer is booked as an outside sale");
    ok(g3.stats().bookedOwn === 1 && g3.stats().booked === 2 && !JSON.stringify(g3.stats()).includes("own-buyer"), "the operator counters count the own sale and never name a buyer");
    // recentBuyers: the verified buyer id of each of the last ten served sales, in memory only.
    const rb = g3.recentBuyers();
    ok(rb.length === 2 && rb[0].buyer === "own-buyer-1" && rb[0].own === true && rb[1].buyer === "outside-buyer" && rb[1].own === false && rb[0].slug === "echo" && rb[0].paymentIdTail === mine.id.slice(-6) && /^\d{4}-\d{2}-\d{2}T/.test(rb[0].ts) && Object.keys(rb[0]).sort().join(",") === "buyer,own,paymentIdTail,slug,ts", `each served sale holds {ts, slug, paymentIdTail, buyer, own} (${JSON.stringify(rb)})`);
    // A token that does not verify (another issuer) names a buyer it never proved: never held.
    const req4 = readRequired(await send(undefined, "198.51.100.160"));
    const forged = paymentToken(req4.accepts[0].extra.quoteToken, { issuer: "someone-else", sub: "forged-sub" });
    const rf = await send({ text: "x" }, "198.51.100.160", { "payment-signature": paymentHeader(req4, forged.token) });
    await new Promise((r) => setTimeout(r, 20));
    ok(rf.status === 402 && !g3.recentBuyers().some((r) => r.buyer === "forged-sub"), `an unverified token's sub is never held (${rf.status})`);
    for (let i = 0; i < 11; i++) {
      const p = await freshPay(`198.51.100.${170 + i}`, { sub: `buyer-n${i}` });
      await send({ text: "x" }, `198.51.100.${170 + i}`, { "payment-signature": p.hdr });
    }
    await new Promise((r) => setTimeout(r, 20));
    const capped = g3.recentBuyers();
    ok(capped.length === 10 && capped[0].buyer === "buyer-n1" && capped[9].buyer === "buyer-n10", `capped at the last ten sales, oldest dropped (${capped.map((r) => r.buyer).join(",")})`);
    capped[0].buyer = "mutated";
    ok(g3.recentBuyers()[0].buyer === "buyer-n1", "the view is a copy: a reader cannot change what the gate holds");
    const written = JSON.stringify(sold) + logged.join("\n") + JSON.stringify(g3.stats());
    ok(!/own-buyer|outside-buyer|buyer-n\d|forged-sub/.test(written), "no buyer id reaches a booked sale, a log line or the counters");
  } finally { await new Promise((r) => srv3.close(r)); }
}

// ---- our own test buy, marked by AWS_MARKETPLACE_OWN_BUY_KEY ---------------------------
{
  const KEY = "own-buy-key-0123456789abcdef0123456789abcdef";
  const SHORT = "k".repeat(31);
  ok(awsOwnBuyKeyDigest({}) === null && awsOwnBuyKeyDigest({ AWS_MARKETPLACE_OWN_BUY_KEY: SHORT }) === null && awsOwnBuyKeyDigest({ AWS_MARKETPLACE_OWN_BUY_KEY: "  " }) === null, "AWS_MARKETPLACE_OWN_BUY_KEY: unset, blank or under 32 characters is off");
  const dig = awsOwnBuyKeyDigest({ AWS_MARKETPLACE_OWN_BUY_KEY: ` ${KEY} ` });
  ok(Buffer.isBuffer(dig) && dig.length === 32 && dig.equals(createHash("sha256").update(KEY).digest()) && awsOwnBuyKeyDigest({ AWS_MARKETPLACE_OWN_BUY_KEY: "k".repeat(32) }) !== null, "a key of 32 or more characters is held as its SHA-256 digest only");
  ok(AWS_OWN_BUY_HEADER === "X-Agent402-Own-Buy", "the header is X-Agent402-Own-Buy");
  const fake = { headers: { "x-agent402-own-buy": KEY, host: "h" }, rawHeaders: ["Host", "h", "X-Agent402-Own-Buy", KEY] };
  takeAwsOwnBuyHeader(fake);
  ok(!("x-agent402-own-buy" in fake.headers) && fake.rawHeaders.join(",") === "Host,h" && !JSON.stringify(fake).includes(KEY), "the header leaves req.headers and req.rawHeaders, and nothing on the request holds it");
  ok(isAwsOwnBuyRequest(dig, fake) && !isAwsOwnBuyRequest(null, fake) && !isAwsOwnBuyRequest(dig, { headers: {} }) && !isAwsOwnBuyRequest(dig, { headers: { "x-agent402-own-buy": KEY.slice(0, -1) + "X" } }), "the match is the digest of the value sent, only with the key on");
  const gateSrc = readFileSync(new URL("../src/aws-marketplace-gate.js", import.meta.url), "utf8");
  ok(/secretEqual\(got, keyDigest\)/.test(gateSrc) && !/timingSafeEqual/.test(gateSrc), "the digests are compared through secretEqual (src/secret-equal.js)");
  const srvSrc = serverSource();
  const ukAt = srvSrc.indexOf("app.use(upstreamKeyIntake());"), obAt = srvSrc.indexOf("app.use(awsOwnBuyIntake());");
  ok(ukAt > 0 && obAt > ukAt && obAt - ukAt < 400, "the server takes the header off every request first, next to the upstream key intake");
  ok(!/own-buy/i.test(readFileSync(new URL("../src/cors.js", import.meta.url), "utf8")), "no CORS allow-list names the header (/aws has no cross-origin answer)");

  // A gate with the given env; every buyer here is an outside buyer by sub.
  const headerSeen = [];
  const defs = new Map([["echo", { ...DEFS["POST /api/echo"], handler: async (input, req) => { headerSeen.push(JSON.stringify(req.headers) + JSON.stringify(req.rawHeaders || [])); return { echoed: input?.text ?? null }; } }]]);
  const boot = async (extraEnv) => {
    const sold = [], logged = [];
    const cfg = awsMarketplaceConfig({ ...ENV, ...extraEnv }, { baseUrl: "http://127.0.0.1:1" });
    const g = await createAwsMarketplaceGate({
      config: cfg, defs, claims: createAwsPaymentClaims({ log: (m) => logged.push(String(m)) }), recordSale: (row) => { sold.push(row); },
      clientKey: (req) => limiterKey(String(req.headers["x-test-ip"] || "127.0.0.1")), log: (m) => logged.push(String(m)),
    });
    const app = express();
    app.use(express.json());
    app.all(["/aws", "/aws/:slug"], (req, res, next) => g.handler(req, res, next));
    const srv = await new Promise((r) => { const x = app.listen(0, "127.0.0.1", () => r(x)); });
    const B = `http://127.0.0.1:${srv.address().port}`;
    const send = (body, ip, headers = {}) => fetch(`${B}/aws/echo`, { method: "POST", headers: { "content-type": "application/json", "x-test-ip": ip, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const freshPay = async (ip) => { const r = await send(undefined, ip); const req = readRequired(r); const t = paymentToken(req.accepts[0].extra.quoteToken, { sub: "outside-buyer" }); return { hdr: paymentHeader(req, t.token), id: t.id }; };
    const buy = async (ip, extra) => {
      const p = await freshPay(ip);
      const r = await send({ text: "x" }, ip, { "payment-signature": p.hdr, ...extra });
      const body = await r.text();
      await new Promise((res) => setTimeout(res, 20));
      return { r, body, row: sold.find((x) => x.tx === p.id), id: p.id };
    };
    return { g, sold, logged, send, buy, close: () => new Promise((r) => srv.close(r)) };
  };
  const OWN_H = { "X-Agent402-Own-Buy": KEY };
  // Date aside, and the payment id (also inside the base64 PAYMENT-RESPONSE) read as <id>.
  const strip = (r, id) => [...r.headers.entries()].filter(([k]) => k !== "date").map(([k, v]) => `${k}: ${(k === "payment-response" ? Buffer.from(v, "base64").toString("utf8") : String(v)).split(id).join("<id>")}`).sort().join("\n");

  const on = await boot({ AWS_MARKETPLACE_OWN_BUY_KEY: KEY });
  try {
    const right = await on.buy("198.51.100.210", OWN_H);
    const wrong = await on.buy("198.51.100.211", { "X-Agent402-Own-Buy": KEY.slice(0, -1) + "Z" });
    const none = await on.buy("198.51.100.212");
    ok(right.r.status === 200 && right.row?.synthetic === true && right.row.payer === null, "the right key books the sale internal (synthetic), still with no payer");
    ok(wrong.r.status === 200 && wrong.row?.synthetic === false, "a wrong key books the sale as outside");
    ok(none.r.status === 200 && none.row?.synthetic === false, "no header books the sale as outside");
    ok(on.g.stats().bookedOwn === 1 && on.g.stats().booked === 3, "the own-sale counter counts the keyed buy only");
    const rb = on.g.recentBuyers();
    ok(rb.length === 3 && rb[0].own === true && rb[1].own === false && rb[2].own === false, "recentBuyers marks the keyed buy own");
    ok(right.body === none.body && right.body === wrong.body, "the answer body is byte-identical with and without the header");
    ok(strip(right.r, right.id) === strip(none.r, none.id), `the answer headers are identical with and without the header (date aside)\n${strip(right.r, right.id)}\n---\n${strip(none.r, none.id)}`);
    const rowRest = (row) => JSON.stringify(Object.entries(row).filter(([k]) => k !== "tx" && k !== "synthetic"));
    ok(rowRest(right.row) === rowRest(none.row), "the booked row differs only by synthetic: same price, quote, rail and wire");
    // The unpaid 402 with and without the header: same status, same headers, same offer.
    const q1 = await on.send(undefined, "198.51.100.213", OWN_H), q2 = await on.send(undefined, "198.51.100.214");
    const offer = (r) => { const o = readRequired(r); return JSON.stringify({ ...o, accepts: o.accepts.map((a) => ({ ...a, extra: { ...a.extra, quoteToken: undefined } })) }); };
    const qb1 = await q1.text(), qb2 = await q2.text();
    ok(q1.status === 402 && q2.status === 402 && offer(q1) === offer(q2) && [...q1.headers.keys()].join() === [...q2.headers.keys()].join() && qb1.length === qb2.length, "the unpaid 402 is the same quote, price and headers with the header");
    const all = [right.body, wrong.body, none.body, qb1, ...[right.r, wrong.r, none.r, q1].map((r) => JSON.stringify([...r.headers.entries()]))].join("\n");
    ok(!all.includes(KEY) && !/own-buy/i.test(all), "the header and the key are never in an answer's body or headers");
    ok(!headerSeen.some((h) => h.includes(KEY) || /own-buy/i.test(h)), "the tool handler never sees the header");
    const written = JSON.stringify(on.sold) + on.logged.join("\n") + JSON.stringify(on.g.stats()) + JSON.stringify(on.g.recentBuyers());
    ok(!written.includes(KEY) && !written.includes(createHash("sha256").update(KEY).digest("hex")), "the key never reaches a booked sale, a log line, the counters or recentBuyers");
  } finally { await on.close(); }

  for (const [label, env] of [["unset", {}], ["shorter than 32 characters", { AWS_MARKETPLACE_OWN_BUY_KEY: SHORT }]]) {
    const off = await boot(env);
    try {
      const k = label === "unset" ? KEY : SHORT;
      const b = await off.buy("198.51.100.220", { "X-Agent402-Own-Buy": k });
      ok(b.r.status === 200 && b.row?.synthetic === false && off.g.stats().bookedOwn === 0, `with the key ${label}, a buy carrying the header books as outside`);
    } finally { await off.close(); }
  }
  // OWN_BUYERS still works beside the key.
  const both = await boot({ AWS_MARKETPLACE_OWN_BUY_KEY: KEY, AWS_MARKETPLACE_OWN_BUYERS: "outside-buyer" });
  try {
    const b = await both.buy("198.51.100.230");
    ok(b.row?.synthetic === true, "a listed own buyer is still booked internal with the key set and no header");
  } finally { await both.close(); }
}

// ---- recentBuyers is read only on the operator route ------------------------------
{
  const srvSrc = serverSource();
  const uses = [...srvSrc.matchAll(/AWS_GATE\.recentBuyers\(/g)].map((m) => m.index);
  const route = srvSrc.indexOf('app.get("/__operator/aws.json"');
  const routeEnd = srvSrc.indexOf("\n});", route);
  const auth = srvSrc.indexOf("if (!operatorAuthed(req)) return operatorNotFound(req, res);", route);
  ok(uses.length === 1 && route > 0 && auth > route && auth < uses[0] && uses[0] < routeEnd, "the server reads recentBuyers once, inside /__operator/aws.json after its operator check");
  const gateSrc = readFileSync(new URL("../src/aws-marketplace-gate.js", import.meta.url), "utf8");
  ok(!/(recordSale|log|record|writeFile|appendFile)\([^)]*recentBuyers/.test(gateSrc) && !/decodeJwtClaims\([^)]*\)[\s\S]{0,80}recentBuyers/.test(gateSrc), "the gate never hands recentBuyers to a writer or a log, and never fills it from an unverified decode");
}

// ===============================================================================
// Part 2: booted servers
// ===============================================================================
const SQL_CERT_PEM = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
const SERVER_ENV = { SQL_CERT_SIGNING_KEY: SQL_CERT_PEM, AWS_MARKETPLACE_QUOTE_KEY: ENV.AWS_MARKETPLACE_QUOTE_KEY, AWS_MARKETPLACE_QUOTE_KEY_ID: "quote-test-1", AWS_MARKETPLACE_PRODUCT_ID: PRODUCT, AWS_MARKETPLACE_SLUGS: "redact,sql-guard,extract,render,pdf-to-markdown,public-holidays", AWS_MARKETPLACE_PAYMENT_JWKS_URL: JWKS_BASE };
const BLANK = Object.fromEntries(Object.keys(SERVER_ENV).map((k) => [k, ""]));
const OP = "test-operator-token-aws-gate-0001";
// The direct routes compared with the switch off and on: unpaid, bare and with input, both verbs.
const DIRECT = [["POST", "/api/redact", { text: "call 555-0100" }], ["POST", "/api/redact", undefined], ["POST", "/api/sql-guard", { sql: "select 1" }], ["GET", "/api/uuid", undefined], ["POST", "/api/email-guard", { email: "a@b.test" }]];
async function snapshot(url) {
  const out = [];
  for (const [method, path, body] of DIRECT) {
    const r = await fetch(`${url}${path}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    // Each boot names its own bound port in its URLs: that one value is set
    // aside (in the body, and in the challenge header once decoded), so the
    // two boots are compared on everything else, byte for byte.
    const own = new URL(url).host;
    const level = (t) => String(t).split(own).join("SERVER");
    const headers = [...r.headers.entries()].filter(([k]) => !["date", "x-request-id", "x-response-time", "etag", "server-timing", "connection", "keep-alive", "content-length"].includes(k))
      .map(([k, v]) => [k, level(k === "payment-required" ? Buffer.from(v, "base64").toString("utf8") : v)]).sort();
    out.push({ status: r.status, headers, body: level(await r.text()) });
  }
  return out;
}
const off = await bootPaidServer({ label: "aws-off", env: { ...BLANK, AGENT402_OPERATOR_TOKEN: OP } });
let on = null, faults = null;
try {
  for (const p of ["/aws", "/aws/redact", "/aws/.well-known/jwks.json", "/aws/start", "/aws/openapi.json"]) {
    const r = await fetch(`${off.url}${p}`, { method: p === "/aws/redact" ? "POST" : "GET" });
    const unknown = await fetch(`${off.url}/zz-not-a-route`, { method: p === "/aws/redact" ? "POST" : "GET" });
    ok(r.status === 404 && unknown.status === 404 && (await r.text()).replace(/\/aws[^"]*/g, "") === (await unknown.text()).replace(/\/zz-not-a-route/g, ""), `switch off: ${p} answers as an unknown path`);
  }
  ok(!/id="aws-marketplace"/.test(await (await fetch(`${off.url}/terms`)).text()), "switch off: /terms has no AWS Marketplace section");
  const offOp = await (await fetch(`${off.url}/__operator/aws.json`, { headers: { "x-operator-token": OP } })).json();
  ok(offOp.enabled === false && Array.isArray(offOp.sales?.rows) && offOp.sales.rows.length === 0 && offOp.sales.allTime?.sales === 0, "switch off: the operator view says so, and still reads the (empty) sales record");
  const snapOff = await snapshot(off.url);
  const snapOff2 = await snapshot(off.url);
  ok(JSON.stringify(snapOff) === JSON.stringify(snapOff2), "control: the direct routes' 402s are stable between two reads");

  on = await bootPaidServer({ label: "aws-on", env: { ...SERVER_ENV, AGENT402_OPERATOR_TOKEN: OP } });
  const snapOn = await snapshot(on.url);
  const same = snapOn.every((s, i) => s.status === snapOff[i].status && JSON.stringify(s.headers) === JSON.stringify(snapOff[i].headers) && s.body === snapOff[i].body);
  ok(same && snapOn.some((s) => s.status === 402), "switch on: every direct route's 402 (status, headers, body) is byte-identical to the switch off");
  const offers = snapOn.flatMap((s) => { const h = s.headers.find(([k]) => k === "payment-required"); return h ? JSON.parse(h[1]).accepts : []; }); // the snapshot keeps this header decoded
  ok(offers.length > 0 && offers.every((a) => a.network !== "aws:base" && a.asset !== "iso4217:USD"), "and no direct 402 carries the AWS offer");

  const jw = await fetch(`${on.url}/aws/.well-known/jwks.json`);
  const jwks = await jw.json();
  ok(jw.status === 200 && jwks.keys?.[0]?.kid === "quote-test-1" && !("d" in jwks.keys[0]), "switch on: the JWKS is served with the public key only");
  const q = await fetch(`${on.url}/aws/redact`, { method: "POST" });
  ok(q.status === 402, "switch on: an unpaid /aws/redact is a 402");
  const required = readRequired(q);
  ok(required.accepts.length === 1 && required.accepts[0].network === "aws:base", "with the AWS offer only");
  const { token } = paymentToken(required.accepts[0].extra.quoteToken);
  const hdr = paymentHeader(required, token);
  const paid = await fetch(`${on.url}/aws/redact`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": hdr }, body: JSON.stringify({ text: "call 555-0100 now" }) });
  const pj = await paid.json();
  ok(paid.status === 200 && typeof JSON.stringify(pj) === "string", "a valid payment: the tool's answer");
  const again = await fetch(`${on.url}/aws/redact`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": hdr }, body: JSON.stringify({ text: "call 555-0100 now" }) });
  ok(again.status === 409, "the same payment again: 409");
  {
    // sql-guard's answer names its verify route on the direct path; on /aws it does not.
    const direct = await fetch(`${on.url}/api/sql-guard`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql: "select 1" }) });
    const sq = await fetch(`${on.url}/aws/sql-guard`, { method: "POST" });
    const sreq = readRequired(sq);
    const st = paymentToken(sreq.accepts[0].extra.quoteToken);
    const sr = await fetch(`${on.url}/aws/sql-guard`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": paymentHeader(sreq, st.token) }, body: JSON.stringify({ sql: "select 1" }) });
    const sj = await sr.json();
    ok(direct.status === 402 && sr.status === 200 && typeof sj.certificate?.token === "string" && !("verifyWith" in sj.certificate) && !/\/api\/|agent402\.tools/.test(JSON.stringify(sj)), `the /aws sql-guard answer keeps its certificate and names no direct route (${Object.keys(sj.certificate || {}).join(",")})`);
  }
  await new Promise((r) => setTimeout(r, 200));
  const opv = await (await fetch(`${on.url}/__operator/aws.json`, { headers: { "x-operator-token": OP } })).json();
  const notServed = new Map((opv.notServed || []).map((r) => [r.slug, r.reason]));
  ok(["extract", "render", "pdf-to-markdown"].every((s) => /third-party content from a URL the caller names/.test(notServed.get(s) || "")), "boot: extract, render and pdf-to-markdown are refused with the reason");
  ok(/holiday/.test(notServed.get("public-holidays") || ""), "boot: a resale-barred tool is refused with its terms reason");
  ok(JSON.stringify(opv.routes) === JSON.stringify(["redact", "sql-guard"]), "boot: only the eligible listed tools are served");
  ok(opv.enabled === true && opv.sinceBoot.booked === 2 && opv.sinceBoot.served === 2 && opv.sinceBoot.replayed === 1, "booked once per served call, the replay counted");
  ok(JSON.stringify((opv.sales?.rows || []).map((r) => r.slug)) === JSON.stringify(["sql-guard", "redact"]) && opv.sales.rows.every((r) => typeof r.paymentId === "string" && r.paymentId && r.internal === false && !Number.isNaN(Date.parse(r.at))) && opv.sales.allTime.sales === 2 && opv.sales.recent.sales === 2 && opv.sales.nextCursor === null, `the durable sales record lists both served sales, newest first (${JSON.stringify(opv.sales?.rows?.map((r) => r.slug))})`);
  const opPage = await fetch(`${on.url}/__operator/aws.json?limit=1`, { headers: { "x-operator-token": OP } });
  const opPageBody = await opPage.json();
  ok(opPage.status === 200 && /private/.test(opPage.headers.get("cache-control") || "") && /no-store/.test(opPage.headers.get("cache-control") || "") && opPageBody.sales.rows.length === 1 && typeof opPageBody.sales.nextCursor === "string", "?limit=1 pages the record, never cached");
  const opBad = await fetch(`${on.url}/__operator/aws.json?limit=0`, { headers: { "x-operator-token": OP } });
  ok(opBad.status === 400 && /no-store/.test(opBad.headers.get("cache-control") || ""), "an unusable limit is a 400");
  ok(opv.unanswered && opv.unanswered.status === "none" && opv.unanswered.owed === 0 && Array.isArray(opv.chargedWithoutAnswer), `the operator view counts the unanswered record (${JSON.stringify(opv.unanswered)})`);
  const gs = await (await fetch(`${on.url}/api/gateway-status`)).json();
  ok(gs.refundsOwed?.aws === "none", `refundsOwed names the AWS record's word (${JSON.stringify(gs.refundsOwed)})`);
  const gsOff = await (await fetch(`${off.url}/api/gateway-status`)).json();
  ok(!("aws" in (gsOff.refundsOwed || {})), "switch off: refundsOwed has no AWS word");
  const rv = await fetch(`${on.url}/__operator/aws/reviewed`, { method: "POST", headers: { "content-type": "application/json", "x-operator-token": OP }, body: JSON.stringify({ paymentId: "not-on-record" }) });
  ok(rv.status === 404, "marking an unknown payment reviewed: 404");
  const rvNo = await fetch(`${on.url}/__operator/aws/reviewed`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentId: "x" }) });
  ok(rvNo.status === 404, "the review route without the token: 404");
  const { AWS_UNANSWERED_SENTENCE: SENT } = await import("../src/aws-unanswered.js");
  const startHtml = await (await fetch(`${on.url}/aws/start`)).text();
  const termsHtml = await (await fetch(`${on.url}/terms`)).text();
  ok(startHtml.includes(SENT) && termsHtml.includes(SENT), "the rendered /aws/start and /terms carry the same sentence");
  const opNo = await fetch(`${on.url}/__operator/aws.json`);
  const opNoText = await opNo.text();
  ok(opNo.status === 404 && !/awspay|"sales"|paymentId/.test(opNoText), "the operator view without the token: 404, no sales record");
  const opWrong = await fetch(`${on.url}/__operator/aws.json?limit=1`, { headers: { "x-operator-token": "wrong-token" } });
  ok(opWrong.status === 404, "the operator view with a wrong token: 404");
  const pricing = await (await fetch(`${on.url}/api/pricing`)).text();
  ok(!pricing.includes("aws:base") && !pricing.includes("/aws/redact"), "the public pricing names no AWS route or network");

  // A fault a handler did not plan, on a paid /aws run, reads as the direct
  // route answers it (src/tools/redact.js faultAnswerText): the fixed fault
  // text, never the fault's paths, hosts, statements or setting names. The
  // fault is the disclosure sweep's model (scripts/lib/disclosure-throw-preload.js:
  // the hash tool's digest throws for a THROW- marker). The payment fields
  // are as for any failed run; a valid input is served as before.
  const { FAULT_TEXT } = await import("../src/tools/redact.js");
  faults = await bootPaidServer({ label: "aws-faults", args: ["--import", "./scripts/lib/disclosure-throw-preload.js"], env: { ...SERVER_ENV, AWS_MARKETPLACE_SLUGS: "hash" } });
  const LEAKS = [/node_modules/, /\.internal:\d+/, /STATE_DATABASE_URL/, /SELECT .* FROM/, /file:\/\//, /\/(?:Users|private|app|tmp|home|runner)\//, /\n\s*at /];
  const buy = async (text) => {
    const q = await fetch(`${faults.url}/aws/hash`, { method: "POST" });
    const req402 = readRequired(q);
    const { token: t } = paymentToken(req402.accepts[0].extra.quoteToken);
    const r = await fetch(`${faults.url}/aws/hash`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": paymentHeader(req402, t) }, body: JSON.stringify({ text }) });
    return { status: r.status, text: await r.text() };
  };
  for (const marker of ["THROW-NET", "THROW-SQL", "THROW-DEP", "THROW-FS", "THROW-STACK"]) {
    const r = await buy(marker);
    let j = null;
    try { j = JSON.parse(r.text); } catch { j = null; }
    const leaks = LEAKS.filter((re) => re.test(r.text)).map(String);
    ok(r.status === 500 && j?.error === FAULT_TEXT && j?.tool === "hash" && j?.paymentUsed === false && j?.attemptsLeft === 2 && leaks.length === 0, `${marker}: a paid /aws run's fault answers the fixed fault text, the payment usable again (${r.status} ${String(j?.error).slice(0, 60)}${leaks.length ? `; leaks ${leaks.join(" ")}` : ""})`);
  }
  const served = await buy("hello");
  ok(served.status === 200 && /"hex"|[0-9a-f]{64}/.test(served.text), `control: a paid /aws run of any other text is served (${served.status})`);
} finally {
  await off.stop();
  if (on) await on.stop();
  if (faults) await faults.stop();
  await new Promise((r) => jwksStub.close(r));
}

// The gate drops every wording of "this call was not charged" from a
// handler's error (the payment was taken before the run), and keeps the
// sentences around it and every sentence that makes no such claim.
{
  const claims = [
    "Nothing was charged.", "You were not charged.", "The call is never charged.", "This call isn't charged.",
    "It wasn't charged.", "You won't be charged.", "The run was not billed.", "You aren't billed for it.",
    "Nothing charged.", "Nothing is billed.", "The request was uncharged.", "There is no charge.", "You will not be charged.",
  ];
  for (const c of claims) {
    const out = withoutChargeSentences(`Upstream unavailable. ${c} Retry shortly.`);
    ok(out === "Upstream unavailable. Retry shortly.", `charge claim dropped: "${c}" (got "${out}")`);
  }
  const kept = ["The payment was charged and the answer is kept.", "Seller refused the payment (HTTP 402); the credential expired unused, so the seller was paid nothing.", "Billing runs monthly."];
  for (const k of kept) ok(withoutChargeSentences(k) === k, `a sentence with no not-charged claim is kept: "${k}"`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

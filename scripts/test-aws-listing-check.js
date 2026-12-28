#!/usr/bin/env node
// The daily AWS listing check (scripts/aws-listing-check.js):
//   - booted in paid mode with the AWS gate on its default (listed) tools and a
//     quote key made here: the check passes, every listed tool quoted and
//     verified, and it never sends a payment header;
//   - against a stub of the gate: it fails on a quote signed by a key the JWKS
//     does not hold, on a listed tool the gate does not serve, on a second
//     offer, on another network, on another issuer, and on /aws answering a
//     browser 405; each failure names the tool or address;
//   - a non-loopback target is paced at PACE_MS at least, whatever is asked.
//
//   node scripts/test-aws-listing-check.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { generateKeyPairSync, createSign } from "node:crypto";
import { bootPaidServer } from "./lib/paid-boot.js";
import { checkAwsListing, summaryLine, LISTING_SLUGS, PACE_MS, verifyQuote } from "./aws-listing-check.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const b64u = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
function signJwt(header, payload, privateKey) {
  const input = `${b64u(header)}.${b64u(payload)}`;
  const s = createSign("SHA256"); s.update(input);
  return `${input}.${s.sign({ key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
const keyA = generateKeyPairSync("ec", { namedCurve: "P-256" });
const keyB = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwkA = { ...keyA.publicKey.export({ format: "jwk" }), kid: "a1", alg: "ES256", use: "sig" };

// ---- a stub of the gate, one fault at a time ---------------------------------
async function stubRun(fault) {
  const seen = [];
  const srv = createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    seen.push({ method: req.method, path: u.pathname, payment: Boolean(req.headers["payment-signature"] || req.headers["x-payment"] || req.headers.authorization) });
    const ISS = `http://${req.headers.host}/aws`;
    const asked = seen.filter((s) => s.path === u.pathname).length;
    const json = (s, body, extra = {}) => { res.writeHead(s, { "content-type": "application/json", ...extra }); res.end(JSON.stringify(body)); };
    const served = LISTING_SLUGS.filter((s) => !(fault === "missing" && s === "dns"));
    if (fault === "blip" && asked === 1 && ["/aws/.well-known/jwks.json", "/aws/openapi.json", "/aws/dns"].includes(u.pathname)) return json(503, { error: "restarting" });
    if (fault === "nokeys" && u.pathname === "/aws/.well-known/jwks.json") return json(503, { error: "restarting" });
    if (fault === "nodoc" && u.pathname === "/aws/openapi.json") return json(503, { error: "restarting" });
    if (fault === "tool500" && u.pathname === "/aws/dns") return json(500, { error: "broken" });
    if (u.pathname === "/aws/.well-known/jwks.json") return json(200, { keys: [jwkA] });
    if (u.pathname === "/aws/openapi.json") return json(200, { openapi: "3.1.0", servers: [{ url: ISS }], paths: Object.fromEntries(served.map((s) => [`/${s}`, { post: {} }])) });
    if (u.pathname === "/aws/start") { res.writeHead(200, { "content-type": "text/html" }); return res.end("<h1>start</h1>"); }
    if (u.pathname === "/aws") {
      if (fault === "door") return json(405, { error: "Use POST." }, { allow: "POST" });
      res.writeHead(302, { location: "/aws/start" }); return res.end();
    }
    const slug = u.pathname.replace(/^\/aws\//, "");
    if (!served.includes(slug)) return json(404, { error: "not-found" });
    const t = Math.floor(Date.now() / 1000);
    const claims = { iss: fault === "issuer" && slug === "fx-rate" ? "https://elsewhere.example/aws" : ISS, aud: "aws:marketplace", reference: slug, price: { amount: "0.01", currency: "USD" }, iat: t, exp: t + 300, network: "aws:base", scheme: "exact" };
    const quote = signJwt({ alg: "ES256", kid: "a1", typ: "JWT" }, claims, fault === "signature" && slug === "redact" ? keyB.privateKey : keyA.privateKey);
    const offer = { scheme: "exact", network: fault === "network" && slug === "ip-info" ? "eip155:8453" : "aws:base", asset: "iso4217:USD", amount: "0.01", payTo: "urn:x402:agentic-commerce:see-quote", extra: { quoteToken: quote } };
    const accepts = fault === "two" && slug === "earthquakes" ? [offer, { ...offer }] : [offer];
    return json(402, { error: "Payment required" }, { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64") });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const res = await checkAwsListing({ base: `http://127.0.0.1:${srv.address().port}`, paceMs: 0, retryMs: 0 });
    return { res, seen };
  } finally { srv.close(); }
}

{
  const clean = await stubRun(null);
  ok(clean.res.failures.length === 0 && clean.res.counts.verified === LISTING_SLUGS.length, `the stub with no fault passes (${summaryLine(clean.res)})`);
  ok(clean.seen.every((s) => !s.payment), "no request carries a payment header");
  const cases = [
    ["signature", "redact", /signature does not verify/],
    ["missing", "dns", /not in \/aws\/openapi\.json/],
    ["two", "earthquakes", /2 offers, not one/],
    ["network", "ip-info", /on eip155:8453/],
    ["issuer", "fx-rate", /issuer is https:\/\/elsewhere\.example\/aws/],
    ["door", "/aws", /browser opening the endpoint gets 405/],
    ["nokeys", "/aws/.well-known/jwks.json", /no key set \(503: .*restarting/],
    ["nodoc", "/aws/openapi.json", /no OpenAPI document \(503: .*restarting/],
    ["tool500", "dns", /answered 500, not 402/],
  ];
  for (const [fault, what, re] of cases) {
    const { res } = await stubRun(fault);
    const hit = res.failures.filter((f) => f.what === what && re.test(f.reason));
    ok(hit.length >= 1 && res.failures.every((f) => f.what === what), `${fault}: fails, naming ${what} only (${res.failures.map((f) => `${f.what}: ${f.reason}`).join("; ") || "no failure"})`);
  }
  const blip = await stubRun("blip");
  ok(blip.res.failures.length === 0 && blip.res.counts.verified === LISTING_SLUGS.length && blip.res.retried.length === 3, `a 503 answered once, to the key set, the document or a tool, is asked again and passes (${blip.res.retried.map((r) => `${r.path} ${r.status}`).join(", ")})`);
  ok(verifyQuote("a.b", { keys: [jwkA] }).ok === false && verifyQuote(signJwt({ alg: "ES256", kid: "zz" }, { a: 1 }, keyA.privateKey), { keys: [jwkA] }).reason.includes("not in the published JWKS"), "a malformed quote or an unknown key id never verifies");
}

// ---- pacing against a non-loopback target -------------------------------------
{
  const stamps = [];
  const fakeFetch = async () => { stamps.push(Date.now()); return new Response("{}", { status: 503 }); };
  await checkAwsListing({ base: "https://example.test", slugs: ["a"], paceMs: 0, fetchFn: fakeFetch });
  const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
  ok(stamps.length >= 3 && gaps.every((g) => g >= PACE_MS - 20), `a production read is paced at ${PACE_MS} ms whatever is asked (gaps ${gaps.join(", ")})`);
}

// ---- booted: the real gate on its listed tools -------------------------------
const seller = generateKeyPairSync("ec", { namedCurve: "P-256" });
let srv;
try {
  srv = await bootPaidServer({
    label: "aws-listing-check",
    env: {
      BASE_URL: "https://agent402.tools",
      SQL_CERT_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }),
      AWS_MARKETPLACE_QUOTE_KEY: Buffer.from(seller.privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
      AWS_MARKETPLACE_QUOTE_KEY_ID: "quote-test-1", AWS_MARKETPLACE_PRODUCT_ID: "prod-testproduct01",
      AWS_MARKETPLACE_SLUGS: "", AWS_MARKETPLACE_QUOTES_PER_MIN: "100000",
    },
  });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && (await fetch(`${srv.url}/aws/start`)).status !== 200) await new Promise((r) => setTimeout(r, 200));
  const res = await checkAwsListing({ base: srv.url, issuer: "https://agent402.tools/aws", paceMs: 0 });
  for (const f of res.failures) console.error(`  ${f.what}: ${f.reason}`);
  console.log(summaryLine(res));
  ok(res.failures.length === 0 && res.counts.verified === LISTING_SLUGS.length && res.counts.served === LISTING_SLUGS.length, `the real gate passes: every listed tool quoted, verified and served (${res.counts.verified} of ${LISTING_SLUGS.length})`);
  const wrong = await checkAwsListing({ base: srv.url, issuer: "https://other.example/aws", slugs: ["dns"], paceMs: 0 });
  ok(wrong.failures.some((f) => f.what === "dns" && /issuer/.test(f.reason)), "against the real gate, a quote from another issuer than the one expected fails");
} finally { await srv?.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

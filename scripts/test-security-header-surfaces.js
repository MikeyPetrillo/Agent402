#!/usr/bin/env node
// The security header set, per surface class, on a booted paid-mode server:
// a page, an API 200, an unpaid 402, a 404 (page and API), an operator 404,
// /mcp, the static documents, a redirect, a body the JSON parser refuses, and
// a request the HTTP parser itself refuses (answered before any middleware).
//
//   node scripts/test-security-header-surfaces.js
//
// Every answer carries nosniff, a referrer policy and Strict-Transport-Security
// (sent on plain http too: a browser ignores it there, and it never depends on
// the proxy hop count; see src/security-headers.js). An HTML answer also
// carries a CSP with frame-ancestors, X-Frame-Options and a permissions
// policy. A JSON answer carries none of the document headers, so the 402
// challenge stays as small as it was. The headers a buyer's client reads
// (PAYMENT-REQUIRED, the exposed-header list, cache policy) are asserted next
// to them, so a header change that cost one of those fails here.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import net from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { bootPaidServer } from "./lib/paid-boot.js";

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const ALWAYS = { "x-content-type-options": (v) => v === "nosniff", "referrer-policy": (v) => v === "strict-origin-when-cross-origin" || v === "no-referrer", "strict-transport-security": (v) => { const m = /^max-age=(\d+)/.exec(v || ""); return !!m && Number(m[1]) >= 31_536_000 && v.includes("includeSubDomains"); } };
const DOC = ["content-security-policy", "x-frame-options", "permissions-policy"];
const missingAlways = (get) => Object.entries(ALWAYS).filter(([h, good]) => !good(get(h))).map(([h]) => h);
const framing = (csp) => /(?:^|;)\s*frame-ancestors\s+'(?:self|none)'\s*(?:;|$)/.test(csp || "");
const exposed = (r) => (r.headers.get("access-control-expose-headers") || "").toLowerCase().split(",").map((s) => s.trim());

const TOKEN = "header-surfaces-operator-token-0123456789";
// The referral gate (/ref/<slug>) is on, against a facilitator this suite never reaches.
const REFERRAL_ENV = { REFERRAL_PAY_TO: "0x00000000000000000000000000000000000000a1", REFERRAL_FACILITATOR_URL: "http://127.0.0.1:9/", REFERRAL_SIGNER_KEY: "11".repeat(32), REFERRAL_SLUGS: "hash", REFERRAL_PARITY_GRANDFATHERED: "hash", REFERRAL_SETUP_URL: "https://setup.example/referral", REFERRAL_COMMISSION_BPS: "default:1234", REFERRAL_MERCHANT_ID: "4242", REFERRAL_PAYOUT_ADDRESS: "0x00000000000000000000000000000000000000b2" };
// The MCP Registry proof route (src/mcp-registry-auth.js) is on, with a public key made here.
const REGISTRY_PROOF = `v=MCPv1; k=ed25519; p=${generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64")}`;
const srv = await bootPaidServer({ label: "header-surfaces", env: { AGENT402_OPERATOR_TOKEN: TOKEN, TRUST_PROXY_HOPS: "", MCP_REGISTRY_AUTH_PROOF: REGISTRY_PROOF, ...REFERRAL_ENV } });
const J = { "content-type": "application/json" };
const get = async (path, init = {}) => {
  const r = await fetch(srv.url + path, { redirect: "manual", signal: AbortSignal.timeout(30_000), ...init });
  return { r, text: await r.text() };
};
// One request written to a socket as it is, for the answers the HTTP parser
// writes itself; resolves with the raw head once the server closes.
const raw = (bytes) => new Promise((resolve, reject) => {
  const s = net.connect(srv.port, "127.0.0.1", () => s.write(bytes));
  let out = "";
  const t = setTimeout(() => { s.destroy(); reject(new Error("the server did not close the connection within 10 s")); }, 10_000);
  s.on("data", (d) => { out += d; });
  s.on("error", () => { /* a reset after the answer still ends in close */ });
  s.on("close", () => { clearTimeout(t); resolve(out); });
});
const rawHeaders = (head) => {
  const lines = head.split("\r\n");
  const map = new Map();
  for (const l of lines.slice(1)) { const i = l.indexOf(":"); if (i > 0) map.set(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()); }
  return { status: Number((lines[0] || "").split(" ")[1]) || 0, get: (h) => map.get(h) ?? null };
};

try {
  // Pages: the full document set, framing refused to other origins, cacheable as before.
  for (const path of ["/", "/privacy", "/status", "/x402-test"]) {
    const { r } = await get(path);
    const h = (n) => r.headers.get(n);
    ok(r.status === 200 && /text\/html/.test(h("content-type") || ""), `${path} is an HTML page (${r.status})`);
    ok(missingAlways(h).length === 0, `${path}: always-on headers (${missingAlways(h).join(", ") || "all"})`);
    ok(DOC.every((d) => h(d)), `${path}: CSP, X-Frame-Options and a permissions policy`);
    ok(framing(h("content-security-policy")) && /^(SAMEORIGIN|DENY)$/i.test(h("x-frame-options") || ""), `${path}: framing is kept to this origin (frame-ancestors and X-Frame-Options)`);
    ok(/\bpublic\b/.test(h("cache-control") || "") && !/no-store/.test(h("cache-control") || ""), `${path}: still publicly cacheable (${h("cache-control")})`);
  }
  // A page with a policy of its own still refuses other origins' frames.
  {
    const { r } = await get("/sdk-playground/sandbox");
    ok(r.status === 200 && framing(r.headers.get("content-security-policy")) && missingAlways((n) => r.headers.get(n)).length === 0, `/sdk-playground/sandbox keeps its own policy with frame-ancestors and the always-on headers (${r.status})`);
  }

  // API 200: the lean set, and the exposed headers a browser buyer reads.
  for (const path of ["/api/pricing", "/api/find?q=hash%20a%20string", "/api/gateway-status"]) {
    const { r } = await get(path);
    const h = (n) => r.headers.get(n);
    ok(r.status === 200 && /application\/json/.test(h("content-type") || ""), `${path} is a JSON 200 (${r.status})`);
    ok(missingAlways(h).length === 0, `${path}: always-on headers (${missingAlways(h).join(", ") || "all"})`);
    ok(DOC.every((d) => !h(d)), `${path}: no document-only header on a JSON answer`);
    const ex = exposed(r);
    ok(["payment-required", "www-authenticate", "x-cache"].every((n) => ex.includes(n)) && h("access-control-allow-origin") === "*", `${path}: CORS still exposes PAYMENT-REQUIRED, WWW-Authenticate and X-Cache`);
  }

  // The site search endpoint (src/well-known-search.js): JSON, Markdown, a
  // QUERY with a body and its refusals carry the always-on set and stay
  // readable cross-origin.
  for (const [label, path, init] of [
    ["GET", "/.well-known/search?q=hash%20a%20string", {}],
    ["Markdown", "/.well-known/search?q=hash%20a%20string", { headers: { accept: "text/markdown" } }],
    ["QUERY", "/.well-known/search", { method: "QUERY", headers: { "content-type": "text/plain" }, body: "hash a string" }],
    ["405", "/.well-known/search", { method: "PUT", headers: J, body: "{}" }],
    ["413", "/.well-known/search", { method: "QUERY", headers: { "content-type": "text/plain" }, body: "a".repeat(5000) }],
  ]) {
    const { r } = await get(path, init);
    const h = (n) => r.headers.get(n);
    ok([200, 405, 413].includes(r.status) && missingAlways(h).length === 0, `/.well-known/search ${label}: always-on headers (${r.status}, ${missingAlways(h).join(", ") || "all"})`);
    ok(h("access-control-allow-origin") === "*" && exposed(r).includes("x-cache"), `/.well-known/search ${label}: readable cross-origin`);
  }

  // The unpaid 402: challenge header and body intact, never stored, lean header set.
  for (const [path, body] of [["/api/extract", { url: "https://example.com" }], ["/api/hash", { text: "a" }]]) {
    const { r, text } = await get(path, { method: "POST", headers: J, body: JSON.stringify(body) });
    const h = (n) => r.headers.get(n);
    let parsed = null; try { parsed = JSON.parse(text); } catch { /* asserted below */ }
    let challenge = null; try { challenge = JSON.parse(Buffer.from(h("payment-required") || "", "base64").toString("utf8")); } catch { /* asserted below */ }
    ok(r.status === 402, `${path} unpaid answers 402 (${r.status})`);
    ok(missingAlways(h).length === 0, `${path} 402: always-on headers (${missingAlways(h).join(", ") || "all"})`);
    ok(DOC.every((d) => !h(d)), `${path} 402: no document-only header added to the challenge`);
    ok(Array.isArray(challenge?.accepts) && challenge.accepts.length > 0 && challenge.x402Version === 2, `${path} 402: PAYMENT-REQUIRED still decodes to an x402 v2 challenge with accepts`);
    ok(parsed && typeof parsed === "object" && parsed.howToCall && /application\/json/.test(h("content-type") || ""), `${path} 402: the JSON body still carries howToCall`);
    ok(/no-store/.test(h("cache-control") || ""), `${path} 402: never stored (${h("cache-control")})`);
    const ex = exposed(r);
    // A 402 exposes the listed headers it carries (src/cors.js), no others.
    ok(ex.includes("payment-required") && ex.every((n) => h(n) !== null) && h("access-control-allow-origin") === "*", `${path} 402: the challenge header is exposed to a browser client (${ex.join(", ")})`);
  }

  // A referral copy (/ref/<slug>): its own 402 (JSON body, no challenge
  // header), a refused payment and an unknown slug, each with the always-on
  // set, never stored, never indexed, no document header.
  for (const [name, path, init, want] of [
    ["unpaid GET", "/ref/hash", {}, 402],
    ["unpaid POST", "/ref/hash", { method: "POST", headers: J, body: JSON.stringify({ text: "a" }) }, 402],
    ["refused payment", "/ref/hash", { method: "POST", headers: { ...J, "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: "eip155:8453" }, payload: {} })).toString("base64") }, body: JSON.stringify({ text: "a" }) }, 402],
    ["unknown slug", "/ref/no-such-tool", {}, 404],
  ]) {
    const { r, text } = await get(path, init);
    const h = (n) => r.headers.get(n);
    ok(r.status === want && /application\/json/.test(h("content-type") || ""), `referral ${name}: a JSON ${want} (${r.status})`);
    ok(missingAlways(h).length === 0 && DOC.every((d) => !h(d)), `referral ${name}: always-on headers, no document header (${missingAlways(h).join(", ") || "all"})`);
    ok(/no-store/.test(h("cache-control") || "") && h("x-robots-tag") === "noindex, nofollow", `referral ${name}: never stored, never indexed`);
    ok(!h("payment-required") && !h("www-authenticate") && !text.includes("/api/hash"), `referral ${name}: no challenge header and no pointer to the direct route`);
  }

  // 404: a page 404 is a document, an API 404 is JSON.
  {
    const page = await get("/no-such-page-here", { headers: { accept: "text/html" } });
    const ph = (n) => page.r.headers.get(n);
    ok(page.r.status === 404 && missingAlways(ph).length === 0 && DOC.every((d) => ph(d)) && framing(ph("content-security-policy")), `a page 404 carries the full set (${page.r.status})`);
    const api = await get("/api/no-such-tool-here");
    const ah = (n) => api.r.headers.get(n);
    ok(api.r.status === 404 && missingAlways(ah).length === 0 && DOC.every((d) => !ah(d)), `an API 404 carries the always-on headers and no document header (${api.r.status})`);
  }

  // Operator 404 (no token): the same headers as any answer, never stored;
  // the token (live control) gets the page.
  for (const path of ["/__operator", "/__operator/stats", "/__operator/not-a-route"]) {
    const { r } = await get(path);
    const h = (n) => r.headers.get(n);
    ok(r.status === 404 && missingAlways(h).length === 0, `${path} without the token: 404 with the always-on headers (${r.status}; ${missingAlways(h).join(", ") || "all"})`);
    ok(/no-store/.test(h("cache-control") || "") && /private/.test(h("cache-control") || ""), `${path} without the token: private, no-store`);
    ok(!h("content-security-policy") || framing(h("content-security-policy")), `${path} without the token: any CSP it carries refuses other origins' frames`);
  }
  {
    const { r } = await get("/__operator", { headers: { "x-operator-token": TOKEN } });
    const h = (n) => r.headers.get(n);
    ok(r.status === 200 && missingAlways(h).length === 0 && DOC.every((d) => h(d)) && framing(h("content-security-policy")) && /no-store/.test(h("cache-control") || ""), `control: /__operator with the token is a 200 page with the full set, never stored (${r.status})`);
  }

  // /mcp: JSON-RPC answers, the preflight and the method refusal.
  {
    const list = await get("/mcp", { method: "POST", headers: { ...J, accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    const lh = (n) => list.r.headers.get(n);
    ok(list.r.status === 200 && missingAlways(lh).length === 0 && DOC.every((d) => !lh(d)), `/mcp tools/list: always-on headers, no document header (${list.r.status}; ${missingAlways(lh).join(", ") || "all"})`);
    ok(exposed(list.r).includes("mcp-session-id") && lh("access-control-allow-origin") === "*" && !lh("access-control-allow-credentials"), "/mcp: CORS unchanged (any origin, Mcp-Session-Id exposed, no credentials)");
    const pre = await get("/mcp", { method: "OPTIONS", headers: { origin: "https://client.example", "access-control-request-method": "POST" } });
    ok(pre.r.status === 204 && missingAlways((n) => pre.r.headers.get(n)).length === 0, `/mcp preflight: always-on headers (${pre.r.status})`);
    const bad = await get("/mcp", { method: "POST", headers: J, body: "{not json" });
    ok(bad.r.status === 400 && missingAlways((n) => bad.r.headers.get(n)).length === 0, `/mcp parse error: always-on headers (${bad.r.status})`);
    const wrong = await get("/mcp");
    ok(wrong.r.status >= 400 && wrong.r.status < 500 && missingAlways((n) => wrong.r.headers.get(n)).length === 0, `/mcp GET refusal: always-on headers (${wrong.r.status})`);
  }

  // Static documents, whatever their type.
  for (const path of ["/llms.txt", "/openapi.json", "/robots.txt", "/sitemap.xml", "/.well-known/x402", "/.well-known/security.txt", "/.well-known/mcp-registry-auth", "/js/ga-loader.js", "/health"]) {
    const { r } = await get(path);
    const h = (n) => r.headers.get(n);
    ok(r.status === 200 && missingAlways(h).length === 0, `${path}: 200 with the always-on headers (${r.status}; ${missingAlways(h).join(", ") || "all"})`);
    ok(!h("content-security-policy") || framing(h("content-security-policy")), `${path}: any CSP it carries has frame-ancestors`);
  }

  // Cross-origin policies: pages and own scripts are same-site resources and
  // pages hold no opener handle; what other sites load (the logo, fonts) and
  // what agents read (JSON, the 402) carry neither; the connector sign-in
  // chain keeps its opener.
  {
    const coop = (r) => r.headers.get("cross-origin-opener-policy"), corp = (r) => r.headers.get("cross-origin-resource-policy");
    for (const path of ["/", "/privacy", "/status", "/no-such-page-here"]) {
      const { r } = await get(path, { headers: { accept: "text/html" } });
      ok(coop(r) === "same-origin-allow-popups" && corp(r) === "same-site", `${path}: COOP same-origin-allow-popups and CORP same-site (${r.status}; ${coop(r)}, ${corp(r)})`);
    }
    const js = await get("/js/ga-loader.js");
    ok(js.r.status === 200 && corp(js.r) === "same-site" && !coop(js.r), `/js/ga-loader.js: CORP same-site, no COOP (${corp(js.r)}, ${coop(js.r)})`);
    const oauth = await get("/oauth/authorize", { headers: { accept: "text/html" } });
    ok(!coop(oauth.r), `/oauth/authorize: no COOP, so an app's sign-in popup keeps its opener (${oauth.r.status}; ${coop(oauth.r)})`);
    const unpaid = await get("/api/hash", { method: "POST", headers: J, body: JSON.stringify({ text: "x" }) });
    for (const [label, r] of [["/logo.svg", (await get("/logo.svg")).r], ["/api/pricing", (await get("/api/pricing")).r], ["/llms.txt", (await get("/llms.txt")).r], ["the 402", unpaid.r]]) {
      ok(!coop(r) && !corp(r), `${label}: no COOP and no CORP, loadable and readable from another site as before (${r.status}; ${coop(r)}, ${corp(r)})`);
    }
  }

  // The icon is the rasterized mark where the host can rasterize it and a
  // redirect to the SVG where it cannot: either answer carries the set.
  {
    const { r } = await get("/favicon.ico");
    const h = (n) => r.headers.get(n);
    ok((r.status === 200 || (r.status >= 301 && r.status <= 308 && !!h("location"))) && missingAlways(h).length === 0, `/favicon.ico: the icon or a redirect to it, with the always-on headers (${r.status}; ${missingAlways(h).join(", ") || "all"})`);
  }

  // Redirects.
  for (const path of ["/tollbooth/waitlist"]) {
    const { r } = await get(path);
    const h = (n) => r.headers.get(n);
    ok(r.status >= 301 && r.status <= 308 && !!h("location") && missingAlways(h).length === 0, `${path}: a redirect with the always-on headers (${r.status}; ${missingAlways(h).join(", ") || "all"})`);
  }

  // Errors raised before a handler: a body the JSON parser refuses.
  {
    const { r } = await get("/api/hash", { method: "POST", headers: J, body: "{not json" });
    ok(r.status === 400 && missingAlways((n) => r.headers.get(n)).length === 0, `a malformed JSON body: 400 with the always-on headers (${r.status})`);
  }

  // Requests the HTTP parser refuses: answered by the server itself, before
  // any middleware.
  {
    const malformedRaw = await raw("GET / HTTP/1.1\r\nHost: localhost\r\nNo Colon Here\r\n\r\n");
    const malformed = rawHeaders(malformedRaw.slice(0, malformedRaw.indexOf("\r\n\r\n")));
    const malformedBody = malformedRaw.slice(malformedRaw.indexOf("\r\n\r\n") + 4);
    ok(malformed.status === 400, `a malformed header line answers 400 (${malformed.status})`);
    ok(missingAlways(malformed.get).length === 0, `the parser's 400 carries the always-on headers (missing: ${missingAlways(malformed.get).join(", ") || "none"})`);
    // The parser's refusal carries the one error shape as a small JSON body
    // with its length (src/security-headers.js clientErrorBody), and nothing after it.
    let malformedJson = null;
    try { malformedJson = JSON.parse(malformedBody); } catch { /* checked below */ }
    ok(malformed.get("connection") === "close" && /^application\/json\b/.test(malformed.get("content-type") || "") && malformed.get("content-length") === String(Buffer.byteLength(malformedBody)) && malformedBody.length > 0 && malformedBody.length < 600, `the parser's 400 closes the connection with a short JSON body of the length it states (${malformed.get("content-length")} bytes)`);
    ok(malformedJson?.ok === false && malformedJson.error === "bad-request" && malformedJson.errorCode === "invalid_input" && typeof malformedJson.hint === "string" && !("charged" in malformedJson), `that body is the one error shape, and claims nothing about a charge it could not read (${malformedBody.slice(0, 120)})`);
    const big = rawHeaders(await raw(`GET / HTTP/1.1\r\nHost: localhost\r\nX-Fill: ${"a".repeat(40_000)}\r\n\r\n`));
    ok(big.status === 431, `a header block past the limit answers 431 (${big.status})`);
    ok(missingAlways(big.get).length === 0, `the parser's 431 carries the always-on headers (missing: ${missingAlways(big.get).join(", ") || "none"})`);
    // The server still answers after both.
    const { r } = await get("/health");
    ok(r.status === 200 && srv.exited() === null, "the server answers /health after the refused requests");
  }

  // A request with more than one Host field (RFC 9112 section 3.2): 400 from
  // the app's first middleware on every surface class, a paid route and /mcp
  // included, with the always-on headers. The control: one Host field on the
  // same paths is answered as before.
  {
    const J1 = '{"text":"a"}';
    const jsonHead = (b) => `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(b)}\r\n`;
    for (const [method, path, extra, body] of [["GET", "/", "", ""], ["POST", "/api/hash", jsonHead(J1), J1], ["POST", "/api/hash", `${jsonHead(J1)}X-Payment: e30=\r\n`, J1], ["POST", "/mcp", jsonHead("{}"), "{}"], ["GET", "/__operator/routes.json", `X-Operator-Token: ${TOKEN}\r\n`, ""]]) {
      const two = rawHeaders(await raw(`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: evil.example\r\n${extra}Connection: close\r\n\r\n${body}`));
      ok(two.status === 400 && missingAlways(two.get).length === 0 , `${method} ${path} with two Host fields: 400 with the always-on headers (${two.status}; missing: ${missingAlways(two.get).join(", ") || "none"})`);
      ok(!two.get("payment-required") && !two.get("www-authenticate"), `${method} ${path} with two Host fields: no payment challenge is offered (${two.get("payment-required") ? "PAYMENT-REQUIRED" : "none"})`);
    }
    const one = rawHeaders(await raw(`POST /api/hash HTTP/1.1\r\nHost: 127.0.0.1\r\n${jsonHead(J1)}Connection: close\r\n\r\n${J1}`));
    ok(one.status === 402 && !!one.get("payment-required"), `control: one Host field on a paid route answers its 402 challenge as before (${one.status})`);
    const page = rawHeaders(await raw("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"));
    ok(page.status === 200 && missingAlways(page.get).length === 0, `control: one Host field on a page answers 200 (${page.status})`);
  }
} catch (e) {
  failed++;
  console.error(`FAIL - ${e?.stack || e}`);
  console.error(srv.log().slice(-1500));
} finally {
  await srv.stop();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

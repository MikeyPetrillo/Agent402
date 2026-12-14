#!/usr/bin/env node
// No /v1 or gateway error answer carries an upstream's own page.
//
// An upstream that fails behind a proxy or a CDN answers with that layer's
// page: an HTML 502, a plain-text 503, a 400 whose body is markup. Our error
// answers are our own JSON fields ({ error, tool, errorCode }, plus the
// settle-first payment fields on a run settled first), and the one piece of
// an upstream body an answer may relay is a JSON body's own message, so an
// agent can correct its request (src/tools/upstream-error-detail.js). A page
// is never relayed: the detail is a neutral text naming the status.
//
// Four parts, all offline:
//   1. the rule itself (upstreamErrorDetail on JSON, HTML, text and markup);
//   2. every reader of an upstream error body in the gateway and media kits
//      goes through it (a source scan for the old raw-slice relay);
//   3. a booted FREE_MODE server whose model upstream is a local stub
//      answering pages, driven through every /v1 wire (chat, Messages,
//      Responses, generateContent; buffered and streamed), embeddings,
//      rerank and the image tier: each answer is JSON in our fields, keeps
//      its status class, names no page and no vendor, and a JSON message is
//      still relayed (the control);
//   4. the direct upstream link and the settle-first failure body: a page
//      from the direct link is a walkable failure with our own words, and a
//      settled-first failure body built from our page-free answer keeps
//      charged, retry, transaction and refundStatusUrl.
//
//   node scripts/test-upstream-error-pages.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { upstreamErrorDetail, upstreamMessageDetail, looksLikeMarkup, neutralUpstreamDetail } from "../src/tools/upstream-error-detail.js";
import { callDirectUpstream } from "../src/tools/llm-gateway-kit.js";
import { directUpstreamConfig } from "../src/gateway-direct-upstream.js";
import { settledFirstFailureBody } from "../src/settle-first-body.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

// The pages a stub upstream answers. MARKER is in every page, so an answer
// that relays any of it is caught whatever its shape.
const MARKER = "PAGE-MARKER-7731";
const HTML_502 = `<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n<html><head><title>example.invalid | 502: Bad gateway</title></head><body><h1>Bad gateway</h1><p>${MARKER}</p></body></html>`;
const HTML_400 = `<html><head><title>400 Bad Request</title></head><body><center><h1>400 Bad Request</h1></center><hr><center>${MARKER}</center></body></html>`;
const TEXT_503 = `upstream connect error or disconnect/reset before headers. reset reason: overflow ${MARKER}`;
const JSON_MARKUP_400 = JSON.stringify({ error: { message: `<html><body>${MARKER}</body></html>`, code: 400 } });
const JSON_400 = JSON.stringify({ error: { message: "This endpoint's maximum context length is 8192 tokens.", code: 400 } });
// Names an answer of ours must not carry for an upstream failure.
const VENDOR_RE = /openrouter|openai|anthropic|google|cloudflare|nginx/i;

// ---- 1. the rule --------------------------------------------------------------
ok(upstreamErrorDetail(JSON_400, 400) === "This endpoint's maximum context length is 8192 tokens.", "a JSON body's own message is relayed (the control)");
ok(upstreamErrorDetail(JSON.stringify({ error: "model not found" }), 404) === "model not found", "a string `error` is relayed");
ok(upstreamErrorDetail(JSON.stringify({ message: "bad voice" }), 422) === "bad voice" && upstreamErrorDetail(JSON.stringify({ detail: "bad size" }), 422) === "bad size", "a top-level message or detail is relayed");
ok(upstreamErrorDetail(HTML_502, 502) === neutralUpstreamDetail(502) && neutralUpstreamDetail(502) === "no readable detail (HTTP 502)", "an HTML page is the neutral detail naming the status");
ok(upstreamErrorDetail(HTML_400, 400) === "no readable detail (HTTP 400)", "an HTML 400 page is the neutral detail");
ok(upstreamErrorDetail(TEXT_503, 503) === "no readable detail (HTTP 503)", "a plain-text page is the neutral detail");
ok(upstreamErrorDetail(JSON_MARKUP_400, 400) === "no readable detail (HTTP 400)", "a JSON message that is markup is the neutral detail");
ok(upstreamErrorDetail(JSON.stringify({ id: "x" }), 400) === "no readable detail (HTTP 400)", "a JSON body that names no message is the neutral detail, never its raw text");
ok(upstreamErrorDetail("", 400) === "no readable detail (HTTP 400)" && upstreamErrorDetail(null, undefined) === "no readable detail", "an empty body is the neutral detail");
ok(upstreamErrorDetail(JSON.stringify({ error: { message: `a\n\n  b ${"x".repeat(400)}` } }), 400).length === 200 && !/\n/.test(upstreamErrorDetail(JSON.stringify({ error: { message: "a\nb" } }), 400)), "a relayed message is one line of at most 200 characters");
ok(upstreamMessageDetail(`<html>${MARKER}</html>`, 404) === "no readable detail (HTTP 404)" && upstreamMessageDetail("rate limited upstream", 429) === "rate limited upstream", "a message read from a 200's error object follows the same rule");
ok(!looksLikeMarkup("value must be < 5 and > 2") && !looksLikeMarkup("x<y") && looksLikeMarkup("<!DOCTYPE html>") && looksLikeMarkup("<body>") && looksLikeMarkup("<!-- a -->"), "markup is told from a comparison in prose");
{
  const prior = process.env.TEST_UPSTREAM_PAGE_SECRET_KEY;
  process.env.TEST_UPSTREAM_PAGE_SECRET_KEY = "sk-page-secret-0123456789abcdef";
  const d = upstreamErrorDetail(JSON.stringify({ error: { message: "Incorrect API key provided: sk-page-secret-0123456789abcdef" } }), 401);
  ok(!d.includes("sk-page-secret") && d.includes("[redacted]"), `a relayed message is redacted (${d})`);
  if (prior === undefined) delete process.env.TEST_UPSTREAM_PAGE_SECRET_KEY; else process.env.TEST_UPSTREAM_PAGE_SECRET_KEY = prior;
}

// ---- 2. every reader goes through the rule -----------------------------------
// The old relay: a raw slice of the (redacted) body as the message, replaced
// by the JSON message only when the body parsed. A page passed straight into
// the answer through it.
const RAW_RELAY = [/\blet\s+msg\s*=\s*safe\.slice\(/, /\bmsg\s*=\s*(?:safe|text|body|errText)\.slice\(\s*0\s*,/, /redactSecrets\(\s*(?:text|body|errText|raw)\s*\)\.slice\(/];
const READERS = [
  "src/tools/llm-gateway-kit.js", "src/tools/llm-messages-kit.js", "src/tools/llm-responses-kit.js", "src/tools/llm-gemini-kit.js",
  "src/tools/llm-images-fast-kit.js", "src/tools/tts-kit.js", "src/tools/stt-kit.js", "src/tools/embed-kit.js",
  "src/tools/moderate-kit.js", "src/tools/llm-kit.js", "src/tools/image-gen-kit.js", "src/gateway-direct-upstream.js",
  "src/report-synthesis.js", "src/tools/research-deep-kit.js",
];
// A log line (console.*) is operator detail, never an answer, and is not read.
const relayIn = (src) => src.split("\n").filter((l) => !/\bconsole\.(?:log|warn|error|info)\(/.test(l)).find((l) => RAW_RELAY.some((re) => re.test(l)));
for (const f of READERS) {
  const hit = relayIn(readFileSync(join(ROOT, f), "utf8"));
  ok(!hit, `${f}: no raw upstream body relayed into an error${hit ? ` (${hit.trim().slice(0, 120)})` : ""}`);
}
// Every src/tools kit is held to it too, so a new reader cannot bring it back.
const kits = readdirSync(join(ROOT, "src/tools")).filter((n) => n.endsWith(".js"));
const offenders = kits.filter((n) => relayIn(readFileSync(join(ROOT, "src/tools", n), "utf8")));
ok(offenders.length === 0, `no src/tools module relays a raw upstream body slice (${offenders.join(", ") || "none"})`);
// The readers that relay a JSON message read it through the rule.
for (const f of ["src/tools/llm-gateway-kit.js", "src/tools/tts-kit.js", "src/tools/stt-kit.js", "src/tools/embed-kit.js", "src/tools/moderate-kit.js", "src/tools/llm-kit.js", "src/tools/image-gen-kit.js"]) {
  ok(/upstreamErrorDetail\(/.test(readFileSync(join(ROOT, f), "utf8")), `${f}: reads an upstream error body through upstreamErrorDetail`);
}

// ---- the stub upstream --------------------------------------------------------
// The scenario rides in the request body as "SCN=<name>".
const seen = [];
const PAGES = {
  html502: [502, "text/html", HTML_502],
  html400: [400, "text/html", HTML_400],
  text503: [503, "text/plain", TEXT_503],
  jsonmarkup400: [400, "application/json", JSON_MARKUP_400],
  json400: [400, "application/json", JSON_400],
};
const upstream = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    if (req.method === "GET") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [] })); }
    const scn = /SCN=([a-z0-9]+)/.exec(raw)?.[1] || "html502";
    seen.push({ path: req.url, scn });
    const [status, type, body] = PAGES[scn] || PAGES.html502;
    res.writeHead(status, { "Content-Type": type, Server: "edge" });
    res.end(body);
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const STUB = `http://127.0.0.1:${upstream.address().port}`;

// ---- 4a. the direct upstream link (in process) --------------------------------
{
  const cfg = directUpstreamConfig({ DIRECT_UPSTREAM_URL: `${STUB}/v1`, DIRECT_UPSTREAM_KEY: "direct-test-key", DIRECT_UPSTREAM_MODELS: "test/model=test-model", DIRECT_UPSTREAM_TIMEOUT_MS: "5000" });
  ok(!!cfg, "setup: the direct link is configured against the stub");
  for (const scn of ["html502", "html400", "text503"]) {
    let e = null;
    try { await callDirectUpstream({ model: "test-model", messages: [{ role: "user", content: `SCN=${scn}` }], max_tokens: 8 }, { cfg, servedModel: "test/model" }); } catch (x) { e = x; }
    ok(e && [502, 503].includes(e.statusCode) && e.directFallback === true && !e.message.includes(MARKER) && !looksLikeMarkup(e.message),
      `direct link, ${scn}: a walkable failure in our own words (${e?.statusCode} ${e?.message})`);
  }
}

// ---- 3. every /v1 wire through the route binder --------------------------------
const free = await bootServer({
  args: ["--import", "./scripts/lib/openrouter-stub-preload.js"], stores: "upstream-error-pages",
  env: {
    FREE_MODE: "true", OPENROUTER_STUB_URL: STUB, MODEL_CATALOG_URL: `${STUB}/api/v1/models`, OPENROUTER_API_KEY: "test-key-never-used",
    BASE_URL: "http://agent402.test", TRUST_PROXY_HOPS: "1", SLOW_SYNC_WINDOW_SECONDS: "off",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true",
    DIRECT_UPSTREAM_URL: "", DIRECT_UPSTREAM_KEY: "", DIRECT_UPSTREAM_MODELS: "", OPENAI_API_KEY: "", TARGET_URL: "",
    // The committed placeholder table (every number a placeholder), so the
    // embeddings and image routes are served: never a real rate here.
    UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: join(ROOT, "docs/example-upstream-costs.json"),
  },
});
let ip = 0;
async function send(path, body) {
  const r = await fetch(`${free.url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `10.88.${(ip >> 8) & 255}.${ip++ & 255}` }, body: JSON.stringify(body) });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* not JSON: the failure this suite exists for */ }
  return { status: r.status, text, j, type: r.headers.get("content-type") || "" };
}
const MODEL = "openai/gpt-4o-mini";
const ROUTES = [
  { name: "chat", path: "/v1/chat/completions", body: (s) => ({ model: MODEL, messages: [{ role: "user", content: `SCN=${s}` }], max_tokens: 32 }) },
  { name: "chat stream", path: "/v1/chat/completions", body: (s) => ({ model: MODEL, messages: [{ role: "user", content: `SCN=${s}` }], max_tokens: 32, stream: true }) },
  { name: "Messages", path: "/v1/messages", body: (s) => ({ model: MODEL, max_tokens: 32, messages: [{ role: "user", content: `SCN=${s}` }] }) },
  { name: "Messages stream", path: "/v1/messages", body: (s) => ({ model: MODEL, max_tokens: 32, messages: [{ role: "user", content: `SCN=${s}` }], stream: true }) },
  { name: "Responses", path: "/v1/responses", body: (s) => ({ model: MODEL, input: `SCN=${s}`, max_output_tokens: 32 }) },
  { name: "Responses stream", path: "/v1/responses", body: (s) => ({ model: MODEL, input: `SCN=${s}`, max_output_tokens: 32, stream: true }) },
  { name: "generateContent", path: "/v1/gemini", body: (s) => ({ model: MODEL, contents: [{ role: "user", parts: [{ text: `SCN=${s}` }] }], generationConfig: { maxOutputTokens: 32 } }) },
  // Embeddings and rerank read an upstream 4xx as an upstream error: our 502, as before.
  { name: "embeddings", path: "/v1/embeddings", body: (s) => ({ model: "text-embedding-3-small", input: `SCN=${s}` }), fourxx: 5 },
  { name: "rerank", path: "/v1/rerank", body: (s) => ({ query: `SCN=${s}`, documents: ["one", "two"] }), fourxx: 5 },
  // The image tier walks every link on a link's 4xx and ends in its own 503,
  // as before; it relays no link's message (the control reads no relay).
  { name: "image tier", path: "/v1/images/fast", body: (s) => ({ prompt: `A red square on white SCN=${s}` }), fourxx: 5, relays: false },
];
// Each page keeps the status class it had before: a 5xx page is our 5xx, a
// 4xx page on a buyer's model call is a refusal (400 once no model took it).
const EXPECT = { html502: 5, text503: 5, html400: 4, jsonmarkup400: 4 };
const ourAnswer = (r) => r.j && typeof r.j === "object" && !Array.isArray(r.j) && typeof r.j.error === "string" && r.j.error.length > 0 && /json/.test(r.type);
let settledFirstSource = null;
try {
  for (const route of ROUTES) {
    for (const scn of Object.keys(EXPECT)) {
      const mark = seen.length;
      const r = await send(route.path, route.body(scn));
      const reached = seen.slice(mark).some((c) => c.scn === scn);
      ok(reached, `${route.name}, ${scn}: the call reached the stub upstream (${seen.slice(mark).map((c) => c.path).join(" ") || "no call"}; ${r.status})`);
      ok(ourAnswer(r), `${route.name}, ${scn}: the answer is our JSON error fields (${r.status} ${r.type}: ${r.text.slice(0, 160)})`);
      ok(!r.text.includes(MARKER) && !looksLikeMarkup(r.text), `${route.name}, ${scn}: no upstream page in the answer`);
      const want = EXPECT[scn] === 4 && route.fourxx ? route.fourxx : EXPECT[scn];
      ok(Math.floor(r.status / 100) === want, `${route.name}, ${scn}: the status class is kept (${r.status})`);
      ok(!VENDOR_RE.test(String(r.j?.error ?? "")), `${route.name}, ${scn}: the message names no vendor (${String(r.j?.error ?? "").slice(0, 140)})`);
      if (!settledFirstSource && route.name === "chat" && scn === "html502" && ourAnswer(r)) settledFirstSource = r.text;
    }
    // The control: a JSON body's own message still reaches the buyer.
    const c = await send(route.path, route.body("json400"));
    if (route.relays === false) { ok(ourAnswer(c) && !c.text.includes(MARKER), `${route.name}: a JSON 4xx is answered in our fields (${c.status})`); continue; }
    ok(ourAnswer(c) && Math.floor(c.status / 100) === (route.fourxx || 4) && /maximum context length is 8192 tokens/.test(c.j.error), `${route.name}: a JSON 4xx message is still relayed (${c.status}: ${String(c.j?.error ?? c.text).slice(0, 140)})`);
  }
} finally {
  await free.stop();
  upstream.close();
}

// ---- 4b. the settle-first failure body is built from our own answer ----------
{
  ok(!!settledFirstSource, "setup: the chat wire's HTML 502 answer was read");
  const tx = "0x" + "ab".repeat(32);
  const out = settledFirstFailureBody(settledFirstSource || "", { transaction: tx, origin: "http://agent402.test" });
  let j = null;
  try { j = JSON.parse(out); } catch { /* checked below */ }
  ok(j && j.charged === true && j.refundOwed === true && typeof j.retry === "string" && j.transaction === tx && typeof j.refundStatusUrl === "string" && j.refundStatusUrl.includes(tx),
    `a run settled first keeps charged, retry, transaction and refundStatusUrl (${String(out).slice(0, 200)})`);
  ok(j && typeof j.error === "string" && !j.error.includes(MARKER) && !looksLikeMarkup(out), "and carries no upstream page");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

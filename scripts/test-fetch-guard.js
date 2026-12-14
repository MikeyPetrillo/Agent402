// fetch-guard.js attribution tests — boot a tiny local upstream that returns
// configurable responses, then exercise safeFetch against it and assert the
// statusCode our error carries (the value the catch-all in server.js maps to
// the HTTP response). The contract being tested:
//
//   • upstream 4xx → our 422   (caller-attributable: bad URL)
//   • upstream 5xx → our 502   (upstream-attributable: try again later)
//   • timeout      → our 504
//   • response shape includes a `contentType` field for both binary and text
//
// No network egress — assertions run against a mocked global fetch so this
// passes in any sandbox (CI, local, restricted networks).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)
import { urlMatches } from "./lib/url-host.js";
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (label) => console.log("  ✓", label);

// We can't safeFetch 127.0.0.1 (the SSRF guard correctly blocks it), so the
// offline assertions exercise the non-2xx branch by stubbing global fetch
// before importing safeFetch. This is the cleanest way to test the attribution
// logic in isolation without standing up a public test domain.
async function withMockedFetch(response, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => response;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

// Build a Response-shaped object the safeFetch path actually consumes.
function fakeResponse({ status = 200, contentType = "application/octet-stream", body = "" }) {
  const buf = Buffer.from(body);
  const stream = new ReadableStream({
    start(c) { c.enqueue(buf); c.close(); },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    url: "https://example.test/",
    body: stream,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? contentType : null) },
  };
}

// Bypass assertPublicUrl by passing a non-private public hostname; the DNS
// lookup happens before we get to fetch(), so we need a real-resolving name.
// We won't actually hit it (fetch is mocked), but the resolution must succeed.
const PUBLIC = "https://example.com/anything";

const { safeFetch } = await import("../src/tools/fetch-guard.js");

console.log("\nfetch-guard attribution:");

// upstream 404 → 422
await withMockedFetch(fakeResponse({ status: 404, body: "not found" }), async () => {
  try {
    await safeFetch(PUBLIC);
    fail("expected throw on upstream 404");
  } catch (e) {
    if (e.statusCode !== 422) fail(`upstream 404 → expected our 422, got ${e.statusCode}; msg=${e.message}`);
    if (!/HTTP 404/.test(e.message)) fail(`upstream 404 message must name the upstream status; got: ${e.message}`);
    if (!/check the URL/i.test(e.message)) fail(`upstream 404 message must give the caller a next step; got: ${e.message}`);
  }
});
ok("upstream 404 → our 422 with actionable message");

// A bot challenge the headers declare (src/page-status.js CHALLENGE_HEADERS):
// the status the site sent is kept, the error says challenge, and a status
// that reads ok (AWS WAF's 202) is still no page. Never by body text alone.
{
  const withHeaders = (status, h, body = "<html>Just a moment...</html>") => ({ ...fakeResponse({ status, contentType: "text/html", body }), headers: { get: (k) => (k.toLowerCase() === "content-type" ? "text/html" : h[k.toLowerCase()] ?? null) } });
  const read = async (r) => { let e = null, out = null; await withMockedFetch(r, async () => { try { out = await safeFetch(PUBLIC); } catch (x) { e = x; } }); return { e, out }; };
  for (const [status, h] of [[403, { "cf-mitigated": "challenge" }], [403, { "x-vercel-mitigated": "challenge" }], [202, { "x-amzn-waf-action": "challenge" }], [405, { "x-amzn-waf-action": "captcha" }]]) {
    const { e } = await read(withHeaders(status, h));
    if (!(e?.challenge === true && e.hint === "bot-challenge" && e.upstreamStatus === status && e.statusCode === 422)) fail(`HTTP ${status} with ${JSON.stringify(h)} must be a bot challenge keeping its status; got ${JSON.stringify(e && { c: e.challenge, s: e.upstreamStatus, code: e.statusCode })}`);
  }
  const plain = await read(withHeaders(403, {}));
  if (plain.e?.challenge || plain.e?.upstreamStatus !== 403) fail("control: a 403 with no challenge header is a plain refusal");
  const bodyOnly = await read(withHeaders(200, {}, "<html><title>Just a moment...</title></html>"));
  if (bodyOnly.e || !bodyOnly.out) fail("control: challenge-looking body text alone is never read as a challenge here");
  const other = await read(withHeaders(200, { "cf-mitigated": "none", "x-amzn-waf-action": "allow" }));
  if (other.e) fail("control: other values of those headers are not a challenge");
}
ok("a bot challenge declared by cf-mitigated, x-vercel-mitigated or x-amzn-waf-action keeps its status and says so");
{
  // The browser read (page-images) passes a lower-cased header record.
  const { challengeByHeaders } = await import("../src/page-status.js");
  const rec = (h) => (n) => h[n];
  if (!challengeByHeaders(rec({ "cf-mitigated": "challenge" })) || challengeByHeaders(rec({ server: "cloudflare" })) || challengeByHeaders(null)) fail("challengeByHeaders reads a header record and nothing else");
}
ok("the same header rule reads the browser's header record");

// upstream 410 → 422 (other caller-attributable codes)
await withMockedFetch(fakeResponse({ status: 410 }), async () => {
  try { await safeFetch(PUBLIC); fail("expected throw on upstream 410"); }
  catch (e) { if (e.statusCode !== 422) fail(`upstream 410 → expected 422, got ${e.statusCode}`); }
});
ok("upstream 410 → our 422");

// upstream 403 → 422
await withMockedFetch(fakeResponse({ status: 403 }), async () => {
  try { await safeFetch(PUBLIC); fail("expected throw on upstream 403"); }
  catch (e) { if (e.statusCode !== 422) fail(`upstream 403 → expected 422, got ${e.statusCode}`); }
});
ok("upstream 403 → our 422");

// upstream 503 → 502 (upstream is broken, not the caller)
await withMockedFetch(fakeResponse({ status: 503 }), async () => {
  try {
    await safeFetch(PUBLIC);
    fail("expected throw on upstream 503");
  } catch (e) {
    if (e.statusCode !== 502) fail(`upstream 503 → expected our 502, got ${e.statusCode}; msg=${e.message}`);
    if (!/HTTP 503/.test(e.message)) fail(`upstream 503 message must name the upstream status; got: ${e.message}`);
    if (!/try again/i.test(e.message)) fail(`upstream 503 message must hint retry; got: ${e.message}`);
  }
});
ok("upstream 503 → our 502 with retry hint");

// upstream 500 → 502
await withMockedFetch(fakeResponse({ status: 500 }), async () => {
  try { await safeFetch(PUBLIC); fail("expected throw on upstream 500"); }
  catch (e) { if (e.statusCode !== 502) fail(`upstream 500 → expected 502, got ${e.statusCode}`); }
});
ok("upstream 500 → our 502");

// happy text: contentType surfaced
await withMockedFetch(fakeResponse({ status: 200, contentType: "text/html; charset=utf-8", body: "<html>" }), async () => {
  const r = await safeFetch(PUBLIC);
  if (r.html !== "<html>") fail(`text body wrong: ${r.html}`);
  if (!/text\/html/.test(r.contentType)) fail(`contentType missing from text response; got: ${r.contentType}`);
});
ok("text response surfaces contentType");

// happy binary: contentType surfaced
await withMockedFetch(fakeResponse({ status: 200, contentType: "audio/mpeg", body: "ID3\u0003\u0000" }), async () => {
  const r = await safeFetch(PUBLIC, { binary: true });
  if (!Buffer.isBuffer(r.buffer)) fail("binary mode must return Buffer");
  if (r.contentType !== "audio/mpeg") fail(`contentType missing from binary response; got: ${r.contentType}`);
});
ok("binary response surfaces contentType");

// POST support (added for the USAspending tool): method + body must reach the
// underlying fetch, and the SSRF guard must apply to POST exactly as to GET.
let captured = null;
{
  const real = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => { captured = opts; return fakeResponse({ status: 200, contentType: "application/json", body: "{}" }); };
  try {
    await safeFetch(PUBLIC, { method: "POST", body: '{"q":1}', headers: { "Content-Type": "application/json" } });
  } finally { globalThis.fetch = real; }
}
if (captured?.method !== "POST") fail(`POST method not passed to fetch; got ${captured?.method}`);
if (captured?.body !== '{"q":1}') fail(`POST body not passed to fetch; got ${JSON.stringify(captured?.body)}`);
ok("POST method + body reach the underlying fetch");

// SSRF is method-agnostic: assertPublicUrl runs before fetch, so a POST to a
// private address must be blocked just like a GET.
try {
  await safeFetch("http://127.0.0.1/x", { method: "POST", body: "x" });
  fail("expected SSRF block on POST to 127.0.0.1");
} catch (e) {
  if (!/private address/i.test(e.message)) fail(`POST to a private address must be SSRF-blocked; got: ${e.message}`);
}
ok("POST to a private address is still SSRF-blocked");

console.log("\nfetch-guard: all attribution assertions passed");

// ---------------------------------------------------------------------------
// media-kit Content-Type fail-fast: a caller paste-error (HTML URL when media
// expected) must be rejected before ffprobe runs, with a message that names
// the actual problem. This is the second user-facing improvement.
// ---------------------------------------------------------------------------
console.log("\nmedia-kit fail-fast on non-media Content-Type:");

const { MEDIA_TOOLS } = await import("../src/tools/media-kit.js");
// The robots gate reads robots.txt through its own seam here (an empty file,
// so nothing is disallowed): the mocked fetch below answers one response
// object, which a robots.txt read would use up before the media read.
const robotsGate = await import("../src/tools/robots-gate.js");
robotsGate.__test.setFetchRobots(async () => "");
const mediaInfo = MEDIA_TOOLS.find((t) => t.slug === "media-info");
if (!mediaInfo) fail("media-info tool not found in MEDIA_TOOLS");

await withMockedFetch(fakeResponse({ status: 200, contentType: "text/html; charset=utf-8", body: "<html>not a podcast</html>" }), async () => {
  try {
    await mediaInfo.handler({ url: PUBLIC });
    fail("expected media-info to reject text/html before ffprobe");
  } catch (e) {
    if (e.statusCode !== 422) fail(`html→media-info: expected 422, got ${e.statusCode}; msg=${e.message}`);
    if (!/text\/html/.test(e.message)) fail(`html→media-info message must name the offending content-type; got: ${e.message}`);
    if (!/webpage URL/i.test(e.message)) fail(`html→media-info message must explain the likely caller mistake; got: ${e.message}`);
  }
});
ok("media-info rejects text/html with paste-error hint (no ffprobe spawned)");

await withMockedFetch(fakeResponse({ status: 200, contentType: "application/json", body: '{"not":"media"}' }), async () => {
  try {
    await mediaInfo.handler({ url: PUBLIC });
    fail("expected media-info to reject application/json before ffprobe");
  } catch (e) {
    if (e.statusCode !== 422) fail(`json→media-info: expected 422, got ${e.statusCode}`);
  }
});
ok("media-info rejects application/json");

// Sanity: an octet-stream upstream (common for direct media hosts that don't
// set audio/* properly) must NOT be rejected by the pre-screen — we want
// ffprobe to make the final call.
await withMockedFetch(fakeResponse({ status: 200, contentType: "application/octet-stream", body: "\u0000\u0000\u0000" }), async () => {
  try {
    await mediaInfo.handler({ url: PUBLIC });
    // If ffprobe is not installed locally we'll throw 422 from run() — that's
    // a different code path. We only fail this assertion if the error message
    // matches the pre-screen (which would mean we wrongly rejected it here).
  } catch (e) {
    if (/webpage URL/i.test(e.message)) fail(`octet-stream must NOT trip the pre-screen; got: ${e.message}`);
  }
});
ok("media-info does NOT pre-reject application/octet-stream (lets ffprobe decide)");

console.log("\nmedia-kit fail-fast: all assertions passed");
robotsGate.__test.setFetchRobots(null);
robotsGate.__test.clear();

// ---------------------------------------------------------------------------
// SSRF guard invariants (security audit D1): every private / loopback /
// link-local / metadata / non-http class must be rejected by assertPublicUrl
// with statusCode 400, and a real public host must still pass (the guard must
// not be over-broad — the gravatar 192.0.64.0/18 regression).
// isPrivateIp is intentionally not exported — probe it via assertPublicUrl.
// ---------------------------------------------------------------------------
console.log("\nSSRF guard invariants:");

const { assertPublicUrl } = await import("../src/tools/fetch-guard.js");
const blocks = async (url) => {
  try { await assertPublicUrl(url); return false; } catch (e) { return e.statusCode === 400; }
};
// cloud metadata + private + loopback + link-local must all reject
for (const u of [
  "http://169.254.169.254/latest/meta-data/",      // AWS/GCP metadata
  "http://[fd00::1]/",                               // IPv6 unique-local
  "http://[::ffff:169.254.169.254]/",               // v4-mapped metadata
  "http://[::ffff:0:7f00:1]/",                       // v4-translated loopback
  "http://[64:ff9b:1::7f00:1]/",                     // local-use NAT64 loopback
  "http://127.0.0.1:6379/",                          // loopback redis
  "http://10.0.0.5/", "http://192.168.1.1/", "http://172.16.0.1/",
  "http://100.64.0.1/",                              // CGNAT
  "http://user:pass@169.254.169.254/",              // userinfo-smuggled
  "ftp://example.com/",                              // non-http scheme
]) {
  if (!(await blocks(u))) { console.error("FAIL - guard let through", u); process.exit(1); }
  console.log("ok - blocked", u);
}
// a real public host must PASS (guard is not over-broad — gravatar regression)
try { await assertPublicUrl("https://gravatar.com/avatar/abc"); console.log("ok - public host allowed"); }
catch (e) { console.error("FAIL - blocked a public host", e.message); process.exit(1); }

// ---------------------------------------------------------------------------
// Buyer-URL tools stay guarded: x402-quote and x402-audit are the only tools
// in the raw-fetch triage set that accept a caller-supplied URL. Their handlers
// must reject a private target BEFORE any fetch happens (assertPublicUrl runs
// first, so this needs no network and no mock). If someone ever removes the
// guard from either handler, this fails.
// ---------------------------------------------------------------------------
console.log("\nbuyer-URL x402 tools reject private targets:");

const { X402_TOOLS } = await import("../src/tools/x402-kit.js");
for (const slug of ["x402-quote", "x402-audit"]) {
  const tool = X402_TOOLS.find((t) => t.slug === slug);
  if (!tool) fail(`${slug} tool not found in X402_TOOLS`);
  try {
    await tool.handler({ url: "http://169.254.169.254/latest/meta-data/" });
    fail(`${slug} must reject a metadata-IP url`);
  } catch (e) {
    if (e.statusCode !== 400) fail(`${slug} private-url rejection must be statusCode 400, got ${e.statusCode}; msg=${e.message}`);
  }
  ok(`${slug} rejects a private/metadata URL with 400`);
}

// ---------------------------------------------------------------------------
// A host name that does not resolve: a URL the caller supplied is the
// caller's 400; a host this server reads on its own (a kit's fixed API) is
// our side: 503, retryable, with Retry-After, never the caller-URL refusal.
// ---------------------------------------------------------------------------
console.log("\nunresolved host: caller URL vs our own upstream:");
{
  const { stubGuardResolver, resolverError } = await import("./lib/guard-resolver-stub.js");
  const { UNRESOLVED_OR_PRIVATE } = await import("../src/tools/fetch-guard.js");
  const undo = stubGuardResolver((host) => { throw resolverError("ENOTFOUND", host); });
  try {
    try { await safeFetch("https://buyer-supplied.example/page"); fail("a caller URL that does not resolve must throw"); }
    catch (e) { if (e.statusCode !== 400 || e.message !== UNRESOLVED_OR_PRIVATE) fail(`caller URL that does not resolve: expected the 400 refusal, got ${e.statusCode} ${e.message}`); }
    ok("a caller URL that does not resolve stays the 400 refusal");
    try { await safeFetch("https://api.fixed-upstream.example/v1", { ownUpstream: true }); fail("our own upstream that does not resolve must throw"); }
    catch (e) {
      if (e.statusCode !== 503) fail(`our own upstream that does not resolve: expected 503, got ${e.statusCode} ${e.message}`);
      if (!Number.isInteger(e.retryAfter) || e.retryAfter <= 0) fail(`our own upstream 503 must carry retryAfter; got ${e.retryAfter}`);
      if (e.attribution !== "ours" || e.message === UNRESOLVED_OR_PRIVATE || /URL you|your URL|check that the URL/i.test(e.message)) fail(`our own upstream 503 must name our side, not the caller's URL; got ${e.attribution}: ${e.message}`);
    }
    ok("our own upstream that does not resolve is our 503 with retryAfter");
    const kits = {
      "weather-current": [(await import("../src/tools/weather-kit.js")).WEATHER_TOOLS, { lat: 40.71, lon: -74.01 }],
      "public-holidays": [(await import("../src/tools/data-kit.js")).DATA_TOOLS, { country: "FR", year: 2031 }],
      "weather-forecast": [(await import("../src/tools/data-kit.js")).DATA_TOOLS, { lat: 40.71, lon: -74.01 }],
      "earthquakes": [(await import("../src/tools/gov-kit.js")).GOV_TOOLS, { minMag: "2.5", period: "week" }],
      "fx-historical": [(await import("../src/tools/macro-kit.js")).MACRO_TOOLS, { from: "USD", to: "JPY", date: "2024-03-04" }],
      "place-lookup": [(await import("../src/tools/weather-kit.js")).WEATHER_TOOLS, { q: "Paris" }],
      "mcp-package-check": [(await import("../src/tools/mcp-package-kit.js")).MCP_PACKAGE_TOOLS, { package: "left-pad" }],
      "crypto-global": [(await import("../src/tools/crypto-kit.js")).CRYPTO_TOOLS, {}],
      "edgar-filings": [(await import("../src/tools/edgar-kit.js")).EDGAR_TOOLS, { ticker: "AAPL" }],
    };
    for (const [slug, [tools, input]] of Object.entries(kits)) {
      const tool = tools.find((t) => t.slug === slug);
      if (!tool) fail(`${slug} not found`);
      try { await tool.handler(input); fail(`${slug} must fail when its upstream does not resolve`); }
      catch (e) {
        if (e.statusCode !== 503 || !Number.isInteger(e.retryAfter) || e.message === UNRESOLVED_OR_PRIVATE) fail(`${slug}: its own upstream not resolving must answer 503 with retryAfter, got ${e.statusCode} retryAfter=${e.retryAfter}: ${e.message}`);
      }
      ok(`${slug}: its own upstream not resolving answers 503 with retryAfter`);
    }
  } finally { undo(); }
  // The connect-time pin: a host that passes the up-front check and is
  // refused when the connection looks it up again (its answer turned
  // private). Nothing leaves the process: the pin refuses before connecting.
  for (const [own, label] of [[false, "a caller URL"], [true, "our own upstream"]]) {
    const seen = new Map();
    const undoPin = stubGuardResolver((host, family) => {
      if (family !== 4) throw resolverError("ENODATA", host);
      const n = (seen.get(host) || 0) + 1; seen.set(host, n);
      return n === 1 ? ["93.184.215.14"] : ["10.0.0.5"];
    });
    try {
      await safeFetch(`https://pin-${own ? "own" : "caller"}.example/x`, own ? { ownUpstream: true } : {});
      fail(`${label} refused at connect must throw`);
    } catch (e) {
      if (own && (e.statusCode !== 503 || !Number.isInteger(e.retryAfter) || e.attribution !== "ours")) fail(`${label} refused at connect: expected our 503 with retryAfter, got ${e.statusCode} ${e.message}`);
      if (!own && (e.statusCode !== 400 || e.message !== UNRESOLVED_OR_PRIVATE)) fail(`${label} refused at connect: expected the 400 refusal, got ${e.statusCode} ${e.message}`);
    } finally { undoPin(); }
    if ((seen.get(`pin-${own ? "own" : "caller"}.example`) || 0) < 2) fail(`${label}: the connect-time lookup did not run (the refusal came from the up-front check)`);
    ok(`${label} refused at connect answers ${own ? "our 503 with retryAfter" : "the caller's 400"}`);
  }
}

// onResolved: the addresses the SSRF check read, handed over before anything
// is sent (the index crawler counts its requests per address with them);
// whatever it throws is thrown as it is, and no request goes out.
{
  const { probePublicUrl } = await import("../src/tools/fetch-guard.js");
  const real = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async () => { sent++; return new Response("ok", { status: 200 }); };
  try {
    for (const [label, call] of [["safeFetch", (o) => safeFetch("http://203.0.113.9/doc", o)], ["probePublicUrl", (o) => probePublicUrl("http://203.0.113.9/doc", o)]]) {
      let seen = null;
      const held = Object.assign(new Error("held by the caller"), { requestHeld: true });
      try { await call({ onResolved: async (addresses) => { seen = addresses; throw held; } }); fail(`${label}: an onResolved refusal must throw`); }
      catch (e) { if (e !== held) fail(`${label}: onResolved's own error must be thrown as it is, got ${e?.message}`); }
      if (!Array.isArray(seen) || seen.length !== 1 || seen[0].address !== "203.0.113.9") fail(`${label}: onResolved did not get the address the check read (${JSON.stringify(seen)})`);
      if (sent !== 0) fail(`${label}: a request was sent after onResolved refused it`);
      let got = null;
      await call({ onResolved: async (addresses, url) => { got = { addresses, url }; } });
      if (sent !== 1 || got?.addresses?.[0]?.address !== "203.0.113.9" || !urlMatches(got.url, "203.0.113.9", "/")) fail(`${label}: control: a passing onResolved lets the request go (${sent})`);
      sent = 0;
      ok(`${label} hands onResolved the checked address, and sends nothing when it refuses`);
    }
  } finally { globalThis.fetch = real; }
}

// A tool that fetches a file from the caller's URL under a size cap states
// that cap in the description read before paying, and the handler refuses a
// file one byte over it (and reads the body of one at it).
{
  const { DEFAULT_FETCH_MAX_BYTES } = await import("../src/tools/fetch-guard.js");
  const { capText } = await import("../src/tools/answer-cap.js");
  const { PDF_FETCH_MAX_BYTES } = await import("../src/tools/pdf.js");
  const { DEMAND_TOOLS } = await import("../src/tools/demand-kit.js");
  const { WEB_TOOLS, FEED_MAX_BYTES } = await import("../src/tools/web-kit.js");
  const { MEDIA_TOOLS, MAX_MEDIA_BYTES } = await import("../src/tools/media-kit.js");
  const { IMAGE_TOOLS, IMAGE_FETCH_MAX_BYTES } = await import("../src/tools/image-kit.js");
  const { BROWSER_MEASURE_TOOLS } = await import("../src/tools/browser-measure-kit.js");
  if (capText(20 * 1024 * 1024) !== "20 MB" || IMAGE_FETCH_MAX_BYTES !== DEFAULT_FETCH_MAX_BYTES) fail("capText reads a byte cap as megabytes, and image tools fetch under the default cap");
  const real = globalThis.fetch;
  const CASES = [["pdf-to-markdown", DEMAND_TOOLS, PDF_FETCH_MAX_BYTES], ["feed-parse", WEB_TOOLS, FEED_MAX_BYTES], ["media-info", MEDIA_TOOLS, MAX_MEDIA_BYTES], ["image-exif", IMAGE_TOOLS, IMAGE_FETCH_MAX_BYTES]];
  try {
    for (const [slug, tools, cap] of CASES) {
      const tool = tools.find((t) => t.slug === slug);
      if (!tool) fail(`${slug} is in its kit`);
      if (!tool.description.includes(`up to ${capText(cap)}`)) fail(`${slug}: the description states the ${capText(cap)} cap (${tool.description.slice(0, 200)})`);
      // The cap is held on the bytes received: a body one byte over it is refused.
      let fileReads = 0;
      const CHUNK = new Uint8Array(1024 * 1024);
      const body = (length) => { let left = length; return new ReadableStream({ pull(c) { if (left <= 0) return c.close(); const n = Math.min(left, CHUNK.length); c.enqueue(CHUNK.subarray(0, n)); left -= n; } }); };
      const answer = (length) => { globalThis.fetch = async (u) => { if (/robots\.txt/.test(String(u?.url || u))) return new Response("", { status: 404 }); fileReads++; return new Response(body(length), { status: 200, headers: { "content-type": "application/octet-stream" } }); }; };
      answer(cap + 1);
      let over = null;
      try { await tool.handler({ url: `https://files-${slug}.example/over` }); } catch (e) { over = e; }
      if (!over || over.statusCode !== 413 || fileReads < 1) fail(`${slug}: a file one byte over the stated cap is refused 413 (${over?.statusCode} ${over?.message})`);
      answer(cap);
      let at = null;
      try { await tool.handler({ url: `https://files-${slug}.example/at` }); } catch (e) { at = e; }
      if (at?.statusCode === 413) fail(`${slug}: a file at the stated cap is not refused for size (${at?.message})`);
      ok(`${slug}: description states ${capText(cap)}, the handler refuses one byte more`);
    }
  } finally { globalThis.fetch = real; }
  const frames = BROWSER_MEASURE_TOOLS.find((t) => t.slug === "html-frames");
  if (!/html up to \d+ KB/.test(frames.description)) fail("html-frames: the description states its document cap");
  ok("html-frames: description states its document cap");
}

console.log("\ntest-fetch-guard: ALL PASS");
process.exit(0);

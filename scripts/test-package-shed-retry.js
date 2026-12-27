// Every published package that reads a discovery surface itself (the
// adapters and openclaw; agent402-client and agent402-mcp carry their own
// retry cases in client/test.js and mcp/test.js, and their bounded reads are
// checked here in 8 and 9) retries a load-shed 503 that names
// its delay, at most 3 tries, and then fails with an error that names the
// surface and the last status. A paid call answering 503 is never repeated.
// Offline: fetch is stubbed, and the framework peers a package imports at
// build time are replaced by tiny stand-ins through a module resolve hook, so
// no registry or network is touched.
//
//   node scripts/test-package-shed-retry.js
import { register } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => { if (!c) fail(m); pass++; };

// The adapters that wrap agent402-client resolve it to this tree's client; the
// two that build framework tools at load get stand-ins for their peer.
const MAP = {
  "agent402-client": pathToFileURL(join(ROOT, "client", "index.js")).href,
  "@strands-agents/sdk": `data:text/javascript,${encodeURIComponent("export const tool = (d) => ({ ...d });")}`,
  llamaindex: `data:text/javascript,${encodeURIComponent("export const tool = (fn, m) => ({ fn, ...m });")}`,
};
register(`data:text/javascript,${encodeURIComponent(`
const MAP = ${JSON.stringify(MAP)};
export async function resolve(spec, ctx, next) {
  if (Object.prototype.hasOwnProperty.call(MAP, spec)) return { url: MAP[spec], shortCircuit: true };
  return next(spec, ctx);
}`)}`);

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const shed = (seconds = 0) => json(503, { error: "The server is busy", retryAfterSeconds: seconds }, { "retry-after": String(seconds) });

const PRICING = { endpoints: [
  { slug: "hash", method: "GET", path: "/api/hash", price: "$0.001", computePayable: true },
  { slug: "paid", method: "POST", path: "/api/paid", price: "$0.01", computePayable: false },
] };
const OPENAPI = { paths: { "/api/hash": { get: { operationId: "hashGet", summary: "Hash text", parameters: [{ name: "text", required: true, schema: { type: "string" } }] } } } };
const BODIES = {
  "/api/pricing": PRICING,
  "/openapi.json": OPENAPI,
  "/api/find": { results: [{ slug: "hash" }] },
  "/api/route": { query: "hash", results: [] },
  "/.well-known/x402": { name: "stub" },
  "/v1/models": { object: "list", data: [{ id: "m1", x402: { endpoint: "/v1/chat/m1", priceUsd: 0.01, tier: "v1-chat-small" } }] },
};

// A stub host: `shedFor[path]` is how many shed 503s that path answers before
// its 200 (Infinity: always shed). Counts every request by path.
function stubHost(shedFor = {}) {
  const counts = {};
  const fetchImpl = async (url) => {
    const path = new URL(String(url)).pathname;
    counts[path] = (counts[path] || 0) + 1;
    if (counts[path] <= (shedFor[path] || 0)) return shed(0);
    // A paid route read unpaid answers its 402 (the adapters price it before
    // the payment fetch runs).
    if (path === "/api/paid") return json(402, { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "10000", payTo: `0x${"1".repeat(40)}`, maxTimeoutSeconds: 300 }] });
    return BODIES[path] ? json(200, BODIES[path]) : json(404, { error: "not found" });
  };
  return { counts, fetchImpl };
}
async function withGlobalFetch(fetchImpl, fn) {
  const saved = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try { return await fn(); } finally { globalThis.fetch = saved; }
}
async function rejects(promise) { try { await promise; } catch (e) { return e; } return null; }

const BASE = "https://shed.example";

// A failed body past the 96 MB ceiling: endless (or declared past it), counted
// as it is pulled. A clone's tee reads one chunk ahead, so up to 2 MB past
// what the reader asked for is allowed.
const MB = 1024 * 1024;
const READ_MAX = 96 * MB;
const CHUNK = new Uint8Array(MB).fill(32);
function endless(status, declared = null) {
  let pulled = 0;
  const res = new Response(new ReadableStream({ pull(c) { pulled += CHUNK.length; c.enqueue(CHUNK); } }, { highWaterMark: 0 }), { status, headers: { "content-type": "application/json", ...(declared ? { "content-length": String(declared) } : {}) } });
  return { res, pulled: () => pulled };
}
async function boundedHint(label, shedRetryWaitMs, max) {
  const d = endless(503, max + 1);
  ok((await shedRetryWaitMs(d.res)) === null && d.pulled() <= 2 * MB, `${label}: a shed 503 body declared past the ceiling is refused on its header and not retried (${Math.round(d.pulled() / MB)} MB pulled)`);
  const e = endless(503);
  ok((await shedRetryWaitMs(e.res)) === null && e.pulled() > max && e.pulled() <= max + 2 * MB, `${label}: an endless shed 503 body is cut as it passes the ceiling (${Math.round(e.pulled() / MB)} MB pulled)`);
  ok((await shedRetryWaitMs(json(503, { retryAfterSeconds: 2 }))) === 2000, `${label}: control, a hint in the body inside the ceiling sets the wait`);
}
async function boundedText(label, textOf, max) {
  const e = endless(503);
  const err = await rejects(textOf(e.res));
  ok(err && err.code === "RESPONSE_TOO_LARGE" && e.pulled() > max && e.pulled() <= max + 2 * MB, `${label}: an endless failed body is refused as it passes the ceiling (${Math.round(e.pulled() / MB)} MB pulled)`);
  ok((await textOf(json(503, { error: "The server is busy" }))) === JSON.stringify({ error: "The server is busy" }), `${label}: control, a failed body inside the ceiling is read`);
}

// 1) The four meta-tool adapters (find / route / call / about).
for (const name of ["ai-sdk", "langchain", "google-adk", "openai-agents"]) {
  const { agent402ToolSpecs } = await import(pathToFileURL(join(ROOT, "adapters", name, "index.js")).href);
  const byName = (specs, n) => specs.find((s) => s.name === n);
  {
    const h = stubHost({ "/api/find": 1, "/api/route": 1, "/.well-known/x402": 1 });
    const specs = agent402ToolSpecs({ baseUrl: BASE, fetchImpl: h.fetchImpl });
    const found = await byName(specs, "agent402_find").execute({ task: "hash" });
    ok(found.results?.[0]?.slug === "hash" && h.counts["/api/find"] === 2, `${name}: find answers after one shed 503`);
    await byName(specs, "agent402_route").execute({ query: "hash" });
    ok(h.counts["/api/route"] === 2, `${name}: route (POST) answers after one shed 503`);
    await byName(specs, "agent402_about").execute({});
    ok(h.counts["/.well-known/x402"] === 2, `${name}: about answers after one shed 503`);
  }
  {
    const h = stubHost({ "/api/find": Infinity });
    const err = await rejects(byName(agent402ToolSpecs({ baseUrl: BASE, fetchImpl: h.fetchImpl }), "agent402_find").execute({ task: "hash" }));
    ok(err && /^GET \/api\/find\?q=hash&k=5: HTTP 503 after 3 attempts: The server is busy$/.test(err.message) && err.status === 503 && h.counts["/api/find"] === 3,
      `${name}: 3 shed 503s fail naming the surface and status (${err && err.message})`);
  }
  {
    // The catalog read before a call retries; the paid send itself does not.
    const h = stubHost({ "/api/pricing": 1 });
    const paidCalls = [];
    const payFetch = async (url) => { paidCalls.push(String(url)); return shed(0); };
    // Caps off: with a cap set the call first reads its 402 unpaid
    // (test-meta-adapter-caps.js covers that path).
    const specs = agent402ToolSpecs({ baseUrl: BASE, fetchImpl: h.fetchImpl, fetch: payFetch, maxPerCallUsd: "off" });
    const err = await rejects(byName(specs, "agent402_call").execute({ slug: "paid", params: { a: 1 } }));
    ok(h.counts["/api/pricing"] === 2, `${name}: the catalog read before a call retries a shed 503`);
    ok(err && paidCalls.length === 1, `${name}: a paid call answering 503 is sent once (${paidCalls.length})`);
  }
  {
    const h = stubHost({ "/api/pricing": Infinity });
    const err = await rejects(byName(agent402ToolSpecs({ baseUrl: BASE, fetchImpl: h.fetchImpl }), "agent402_call").execute({ slug: "hash", params: {} }));
    ok(err && /GET \/api\/pricing\): HTTP 503 after 3 attempts: The server is busy$/.test(err.message), `${name}: a shed catalog read names /api/pricing (${err && err.message})`);
  }
}

// 2) The catalog-to-tools adapters (openapi.json + /api/pricing on global fetch).
for (const name of ["anthropic-tools", "openai-tools", "llamaindex", "strands"]) {
  const { agent402Tools } = await import(pathToFileURL(join(ROOT, "adapters", name, "index.js")).href);
  if (name === "openai-tools") {
    // The toolkit name is the same function object as the earlier name.
    const m = await import(pathToFileURL(join(ROOT, "adapters", name, "index.js")).href);
    ok(typeof m.agent402Toolkit === "function" && m.agent402Toolkit === m.agent402Tools && m.default === m.agent402Tools, `${name}: agent402Toolkit and agent402Tools are one function`);
  }
  {
    // The whole catalog (fullCatalog) reads both surfaces: /api/pricing keeps
    // the compute-payable tools, one here.
    const h = stubHost({ "/openapi.json": 1, "/api/pricing": 2 });
    const out = await withGlobalFetch(h.fetchImpl, () => agent402Tools({ baseUrl: BASE, fullCatalog: true }));
    ok(out.tools.length === 1 && h.counts["/openapi.json"] === 2 && h.counts["/api/pricing"] === 3,
      `${name}: the full catalog builds through shed 503s on both surfaces (${out.tools.length} tools)`);
  }
  {
    // The default set: the three catalog tools (the stub lists no flagship),
    // built through a shed /openapi.json with no /api/pricing read, and each
    // catalog tool's own read retries a shed 503 too.
    const h = stubHost({ "/openapi.json": 1, "/api/find": 1, "/api/pricing": 1 });
    const out = await withGlobalFetch(h.fetchImpl, () => agent402Tools({ baseUrl: BASE }));
    ok(out.tools.length === 3 && h.counts["/openapi.json"] === 2 && !h.counts["/api/pricing"],
      `${name}: the default set builds through a shed 503 and reads no pricing (${out.tools.length} tools)`);
    const found = await withGlobalFetch(h.fetchImpl, () => out.execute("catalog_find", { task: "hash" }));
    const searched = await withGlobalFetch(h.fetchImpl, () => out.execute("catalog_search", { query: "hash" }));
    ok(h.counts["/api/find"] === 2 && h.counts["/api/pricing"] === 2 && found && searched,
      `${name}: catalog_find and catalog_search answer after one shed 503 each (find ${h.counts["/api/find"]}, pricing ${h.counts["/api/pricing"]})`);
  }
  {
    const h = stubHost({ "/openapi.json": Infinity });
    const err = await rejects(withGlobalFetch(h.fetchImpl, () => agent402Tools({ baseUrl: BASE })));
    ok(err && err.message === `Could not load ${BASE}/openapi.json: HTTP 503 after 3 attempts: The server is busy` && h.counts["/openapi.json"] === 3,
      `${name}: 3 shed 503s fail naming the surface and status (${err && err.message})`);
  }
}

// 3) agentkit: find and about read discovery surfaces through fetchImpl.
{
  const { agent402Actions } = await import(pathToFileURL(join(ROOT, "adapters", "agentkit", "index.js")).href);
  const z = (await import("zod")).z;
  const h = stubHost({ "/api/find": 1, "/api/pricing": 1 });
  const actions = await agent402Actions({ baseUrl: BASE, fetchImpl: h.fetchImpl, zod: z });
  const find = actions.find((a) => a.name === "agent402_find");
  const about = actions.find((a) => a.name === "agent402_about");
  ok(JSON.parse(await find.invoke({ task: "hash" })).results[0].slug === "hash" && h.counts["/api/find"] === 2, "agentkit: find answers after one shed 503");
  ok(JSON.parse(await about.invoke({})).tools === 2 && h.counts["/api/pricing"] === 2, "agentkit: about answers after one shed 503");
  const h2 = stubHost({ "/api/find": Infinity });
  const actions2 = await agent402Actions({ baseUrl: BASE, fetchImpl: h2.fetchImpl, zod: z });
  const err = await rejects(actions2.find((a) => a.name === "agent402_find").invoke({ task: "hash" }));
  ok(err && err.message === "agent402_find failed (GET /api/find): HTTP 503 after 3 attempts: The server is busy" && h2.counts["/api/find"] === 3, `agentkit: 3 shed 503s fail clearly (${err && err.message})`);
}

// 4) agent402-actions-plugin: AGENT402_ABOUT reads /api/pricing on global fetch.
{
  const { aboutAction } = await import(pathToFileURL(join(ROOT, "adapters", "eliza", "index.js")).href);
  const runtime = { getSetting: (k) => (k === "AGENT402_BASE_URL" ? BASE : null) };
  const h = stubHost({ "/api/pricing": 1 });
  const out = await withGlobalFetch(h.fetchImpl, () => aboutAction.handler(runtime, {}, {}, {}, null));
  ok(out.success && out.data.tools === 2 && h.counts["/api/pricing"] === 2, "eliza: about answers after one shed 503");
  const h2 = stubHost({ "/api/pricing": Infinity });
  const bad = await withGlobalFetch(h2.fetchImpl, () => aboutAction.handler(runtime, {}, {}, {}, null));
  ok(!bad.success && /GET \/api\/pricing: HTTP 503 after 3 attempts/.test(bad.text) && h2.counts["/api/pricing"] === 3, `eliza: 3 shed 503s fail clearly (${bad.text})`);
}

// 5) agent402-model-provider: the model table read (GET /v1/models).
{
  const { loadRoutes } = await import(pathToFileURL(join(ROOT, "openclaw", "proxy.js")).href);
  const h = stubHost({ "/v1/models": 1 });
  const routes = await loadRoutes(BASE, h.fetchImpl);
  ok(routes.has("m1") && h.counts["/v1/models"] === 2, "openclaw: the model table loads after one shed 503");
  const h2 = stubHost({ "/v1/models": Infinity });
  const err = await rejects(loadRoutes(BASE, h2.fetchImpl));
  ok(err && err.message === "GET /v1/models: HTTP 503 after 3 attempts: The server is busy" && h2.counts["/v1/models"] === 3, `openclaw: 3 shed 503s fail clearly (${err && err.message})`);
}

// 6) The wait honors the server's delay (one real second here).
{
  const { agent402ToolSpecs } = await import(pathToFileURL(join(ROOT, "adapters", "ai-sdk", "index.js")).href);
  let n = 0;
  const fetchImpl = async () => (++n === 1 ? shed(1) : json(200, BODIES["/api/find"]));
  const t0 = Date.now();
  await agent402ToolSpecs({ baseUrl: BASE, fetchImpl }).find((s) => s.name === "agent402_find").execute({ task: "hash" });
  const waited = Date.now() - t0;
  ok(waited >= 900 && waited < 4000, `a Retry-After of 1 s waits about 1 s (${waited} ms)`);
}

// 7) One mechanism, not ten: the inlined helper is the same text in every
// package that carries it (these packages ship with zero shared runtime
// code, so the copy is deliberate and must not drift).
{
  const files = ["ai-sdk", "langchain", "google-adk", "openai-agents", "anthropic-tools", "openai-tools", "llamaindex", "strands", "agentkit", "eliza"]
    .map((n) => join("adapters", n, "index.js")).concat([join("openclaw", "proxy.js")]);
  const grab = (src) => {
    const start = src.indexOf("const DISCOVERY_ATTEMPTS = 3;");
    const end = src.indexOf("\n}\n", src.indexOf("async function discoveryFetch("));
    return start >= 0 && end > start ? src.slice(start, end) : null;
  };
  const first = grab(readFileSync(join(ROOT, files[0]), "utf8"));
  ok(first, "the helper is present in adapters/ai-sdk");
  for (const f of files) ok(grab(readFileSync(join(ROOT, f), "utf8")) === first, `${f} carries the same discovery retry helper`);

  // The shed 503's retry hint is read under the same 96 MB ceiling as an
  // answer: a body declared past it is not read, an endless one is cut as it
  // passes it, and neither is retried; a hint inside it still sets the wait.
  const shared = new Function(`${first}\n}\nreturn { shedRetryWaitMs, READ_MAX_BYTES, bodyTextOf };`)();
  ok(shared.READ_MAX_BYTES === 96 * 1024 * 1024, "the helper reads under the 96 MB ceiling");
  await boundedHint("the eleven packages' helper", shared.shedRetryWaitMs, READ_MAX);
  await boundedText("the eleven packages' bodyTextOf", shared.bodyTextOf, READ_MAX);

  // The reader block itself (READ_MAX_BYTES, boundedBytesOf, jsonOf, bodyTextOf)
  // is the same text in those eleven and in agent402-worker-functions, whose
  // discovery helper differs around it.
  const blockOf = (src) => {
    const a = src.indexOf("// The most bytes a response from the server is read to");
    const t = src.indexOf("async function bodyTextOf(r) {");
    const b = t < 0 ? -1 : src.indexOf("\n}\n", t);
    return a >= 0 && b > a ? src.slice(a, b + 3) : null;
  };
  const block = blockOf(readFileSync(join(ROOT, files[0]), "utf8"));
  ok(block && block.includes("const READ_MAX_BYTES = 96 * 1024 * 1024;"), "the reader block is present in adapters/ai-sdk");
  const game = readFileSync(join(ROOT, "adapters", "virtuals-game", "index.js"), "utf8");
  for (const f of files) ok(blockOf(readFileSync(join(ROOT, f), "utf8")) === block, `${f} carries the same reader block`);
  ok(blockOf(game) === block, "adapters/virtuals-game carries the same reader block");

  // agent402-worker-functions: its own discovery helper reads the hint
  // through that block.
  const hintAt = game.indexOf("async function shedRetryWaitMs(");
  const hintSrc = game.slice(hintAt, game.indexOf("\n}\n", hintAt) + 3);
  const gameHint = new Function(`const DISCOVERY_MAX_WAIT_MS = 5000;\n${block}\n${hintSrc}\nreturn shedRetryWaitMs;`)();
  await boundedHint("virtuals-game", gameHint, READ_MAX);

  // A failed answer's text (responseError, and openclaw's relayed failure) is
  // read through bodyTextOf in every one of the twelve, never whole.
  for (const f of files.concat([join("adapters", "virtuals-game", "index.js")])) {
    const src = readFileSync(join(ROOT, f), "utf8");
    const at = src.indexOf("async function responseError(");
    const body = at < 0 ? "" : src.slice(at, src.indexOf("\n}\n", at));
    ok(body.includes("text = await bodyTextOf(r);") && !/\.text\(\)|\.json\(\)/.test(body), `${f}: a failed answer's text is read through bodyTextOf`);
  }
  const proxySrc = readFileSync(join(ROOT, "openclaw", "proxy.js"), "utf8");
  ok(/if \(!up\.ok && \/json\/i\.test\(passthrough\["content-type"\] \|\| ""\)\) \{\n\s+const raw = await bodyTextOf\(up\);/.test(proxySrc), "openclaw: a failed JSON answer from the gateway is read through bodyTextOf before it is relayed");
}

// 8) agent402-mcp's discovery module: the shed hint and the failed-answer
// reads it exports (jsonOf, bodyTextOf) read under the same ceiling, and every
// reader of a failed or any-status body in the package goes through them.
{
  const d = await import(pathToFileURL(join(ROOT, "mcp", "discovery.js")).href);
  ok(d.READ_MAX_BYTES === READ_MAX, "agent402-mcp reads under the 96 MB ceiling");
  await boundedHint("agent402-mcp", d.shedRetryWaitMs, READ_MAX);
  await boundedText("agent402-mcp bodyTextOf", d.bodyTextOf, READ_MAX);
  ok((await rejects(d.jsonOf(endless(503).res))) && true, "agent402-mcp jsonOf refuses an endless body");
  const fnBody = (src, name) => { const at = src.indexOf(name); return at < 0 ? null : src.slice(at, src.indexOf("\n}\n", at)); };
  const idx = readFileSync(join(ROOT, "mcp", "index.js"), "utf8");
  for (const name of ["async function settledFirstFailure(", "async function notChargedAnswer("]) {
    const b = fnBody(idx, name);
    ok(b && b.includes("await jsonOf(res.clone())") && !/\.json\(\)/.test(b), `agent402-mcp ${name.slice(15, -1)} reads its copy through jsonOf`);
  }
  const ans = fnBody(idx, "async function answerOf(");
  ok(ans && /if \(res\.status >= 400\) \{ try \{ text = await bodyTextOf\(res\); \}/.test(ans), "agent402-mcp answerOf reads a failed answer through bodyTextOf");
  ok(/body = await jsonOf\(r\)/.test(fnBody(readFileSync(join(ROOT, "mcp", "seller-check.js"), "utf8"), "async function readJson(") || ""), "agent402-mcp seller-check reads any status through jsonOf");
  ok(/await jsonOf\(r\)\.catch/.test(fnBody(readFileSync(join(ROOT, "mcp", "fund-link.js"), "utf8"), "async function postJson(") || ""), "agent402-mcp fund-link reads any status through jsonOf");
}

// 9) agent402-client: a discovery read's shed hint is read under the
// client's maxResponseBytes (96 MB by default): past it the 503 is not
// retried and the read stops at the ceiling.
{
  const { Agent402, DEFAULT_MAX_RESPONSE_BYTES } = await import(pathToFileURL(join(ROOT, "client", "index.js")).href);
  ok(DEFAULT_MAX_RESPONSE_BYTES === READ_MAX, "agent402-client's default ceiling is 96 MB");
  const viaClient = async (make) => {
    let calls = 0;
    const c = new Agent402({ baseUrl: BASE, cache: false, fetchImpl: async () => { calls++; return make(); } });
    c._sleep = async () => {};
    const err = await rejects(c.find("hash"));
    return { err, calls };
  };
  const e1 = endless(503);
  const r1 = await viaClient(() => e1.res);
  ok(r1.err && r1.err.status === 503 && r1.calls === 1 && e1.pulled() > READ_MAX && e1.pulled() <= READ_MAX + 2 * MB, `agent402-client: an endless shed 503 is cut at the ceiling and not retried (${Math.round(e1.pulled() / MB)} MB, ${r1.calls} call)`);
  const e2 = endless(503, READ_MAX + 1);
  const r2 = await viaClient(() => e2.res);
  ok(r2.err && r2.calls === 1 && e2.pulled() <= 2 * MB, `agent402-client: a shed 503 declared past the ceiling is refused on its header (${Math.round(e2.pulled() / MB)} MB)`);
  let n = 0;
  const c3 = new Agent402({ baseUrl: BASE, cache: false, fetchImpl: async () => (++n === 1 ? json(503, { retryAfterSeconds: 2 }) : json(200, { results: [{ slug: "hash" }] })) });
  const waits = [];
  c3._sleep = async (ms) => { waits.push(ms); };
  ok((await c3.find("hash"))[0].slug === "hash" && waits.join(",") === "2000", "control: agent402-client still waits a hint inside the ceiling");
  // A smaller maxResponseBytes is the ceiling for the hint too.
  let pulled4 = 0;
  const c4 = new Agent402({ baseUrl: BASE, cache: false, maxResponseBytes: 1024, fetchImpl: async () => new Response(JSON.stringify({ retryAfterSeconds: 1, pad: "x".repeat(4096) }), { status: 503 }) });
  c4._sleep = async () => { pulled4++; };
  const e4 = await rejects(c4.find("hash"));
  ok(e4 && e4.status === 503 && pulled4 === 0, "agent402-client: a hint past a smaller maxResponseBytes is not read, so not waited on");
  const src = readFileSync(join(ROOT, "client", "index.js"), "utf8");
  const fnBody = (name) => { const at = src.indexOf(name); return at < 0 ? "" : src.slice(at, src.indexOf("\n  }\n", at) > 0 && name.startsWith("  async _") ? src.indexOf("\n  }\n", at) : src.indexOf("\n}\n", at)); };
  for (const name of ["async function notChargedOf(", "async function settledFirstFailureOf(", "  async _failureDetail("]) {
    const b = fnBody(name);
    ok(b.includes("boundedJsonOf(") && !/\.json\(\)/.test(b), `agent402-client ${name.trim()} reads a failed body through boundedJsonOf`);
  }
}

// 10) agent402-mcp's pay.fetch reads an outside seller's answer (its 402
// before any payment included) to its 1 MB answer cap and stops there: the
// rest is never pulled, and the answer is marked cut. A small 402 still names
// its offer.
{
  const { createPayAny, ANSWER_MAX_BYTES } = await import(pathToFileURL(join(ROOT, "mcp", "pay-any.js")).href);
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "shed-payany-"));
  const SMALL = new Uint8Array(64 * 1024).fill(32);
  const seller = (status, declared = null) => {
    let pulled = 0;
    const body = new ReadableStream({ pull(c) { pulled += SMALL.length; c.enqueue(SMALL); } }, { highWaterMark: 0 });
    return { res: new Response(body, { status, headers: { "content-type": "application/json", ...(declared ? { "content-length": String(declared) } : {}) } }), pulled: () => pulled };
  };
  const payWith = (answer) => {
    const sellerFetch = async (url) => (new URL(String(url)).hostname === "seller.example" ? answer() : json(404, { error: "not found" }));
    return createPayAny({
      base: "https://own.invalid", version: "test", fetchImpl: sellerFetch, checkFetch: async () => json(404, {}), dir, env: {},
      caps: { refusal: () => ({ text: "held by the test cap", setting: "test" }) }, wallets: { evm: true, solana: false }, link: null, generalAllowance: () => 0, resolve: async () => ["93.184.216.34"],
      registerSchemes: async () => {}, walletSigner: () => null, tempoCredential: null,
    });
  };
  const s402 = seller(402);
  const out402 = await payWith(() => s402.res).payFetch({ url: "https://seller.example/paid", method: "GET" });
  ok(out402 && out402.paid === false && s402.pulled() <= ANSWER_MAX_BYTES + 2 * SMALL.length, `pay.fetch: an endless 402 is read to the 1 MB cap and no further (${s402.pulled()} bytes pulled; ${out402 && out402.status}/${out402 && out402.reason})`);
  const s200 = seller(200);
  const out200 = await payWith(() => s200.res).payFetch({ url: "https://seller.example/free", method: "GET" });
  const uc = out200 && out200.untrustedContent;
  ok(uc && uc.truncated === true && uc.body.length === ANSWER_MAX_BYTES && s200.pulled() <= ANSWER_MAX_BYTES + 2 * SMALL.length, `pay.fetch: an endless free answer is cut at the cap and marked truncated (${s200.pulled()} bytes pulled)`);
  const sDecl = seller(200, 500 * MB);
  const outDecl = await payWith(() => sDecl.res).payFetch({ url: "https://seller.example/free", method: "GET" });
  ok(outDecl?.untrustedContent?.truncated === true && outDecl.untrustedContent.bytes === 500 * MB && sDecl.pulled() <= ANSWER_MAX_BYTES + 2 * SMALL.length, `pay.fetch: an answer declared at 500 MB is read to the cap only and reports its declared size (${sDecl.pulled()} bytes pulled)`);
  const offer = { x402Version: 1, error: "payment required", accepts: [{ scheme: "exact", network: "base", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxAmountRequired: "10000", payTo: `0x${"1".repeat(40)}`, resource: "https://seller.example/paid", maxTimeoutSeconds: 300 }] };
  const outSmall = await payWith(() => json(402, offer)).payFetch({ url: "https://seller.example/paid", method: "GET" });
  ok(outSmall && outSmall.reason !== "no-offer", `control: pay.fetch still reads a small 402's offer (${outSmall && outSmall.status}/${outSmall && outSmall.reason})`);
  (await import("node:fs")).rmSync(dir, { recursive: true, force: true });
}

// 11) The 402 and refusal readers of the server's own answers: agent402-mcp
// (the Permit2 refusal, the unpaid quote, the credits 402) and agent402-client
// (the credits 402, a Gateway pending 402, the challenge envelope) read
// through the bounded reader, and so does every 2xx discovery read in the
// packages that carry one. The client's challenge read is driven end to end.
{
  const idx = readFileSync(join(ROOT, "mcp", "index.js"), "utf8");
  ok(idx.includes("permit2ApprovalMissing(await bodyTextOf(res.clone()).catch(() => \"\"))"), "agent402-mcp permit2Refused reads its copy through bodyTextOf");
  ok(idx.includes("let body = null; try { body = await jsonOf(pre); } catch { body = null; }"), "agent402-mcp unpaidQuote reads the 402 through jsonOf");
  ok(idx.includes("let body = {}; try { body = await jsonOf(res.clone()); } catch { /* plain */ }"), "agent402-mcp reads the credits 402 through jsonOf");
  const cli = readFileSync(join(ROOT, "client", "index.js"), "utf8");
  ok(cli.includes("const body = await boundedJsonOf(r, this.maxResponseBytes).catch(() => ({}));"), "agent402-client reads the credits 402 through boundedJsonOf");
  ok(/async function readJsonQuietly\(r, cap = DEFAULT_MAX_RESPONSE_BYTES\) \{\n  try \{ const v = await boundedJsonOf\(/.test(cli), "agent402-client readJsonQuietly reads through boundedJsonOf");
  ok(/async function challengeEnvelope\(res\) \{[\s\S]{0,300}?body = await boundedJsonOf\(res\);/.test(cli), "agent402-client challengeEnvelope reads the 402 body through boundedJsonOf");
  // No unbounded .json() / .text() / arrayBuffer() read of a response is
  // left in these files outside the reader itself and the named exceptions
  // (a paid answer relayed or delivered as the caller's own: mcp answerOf and
  // the upto receipt check, the model provider's 2xx relay).
  const exempt = [
    /typeof r\?\.arrayBuffer !== "function"\) return r\.json\(\);/, /typeof r\?\.arrayBuffer !== "function"\) return typeof r\?\.text === "function" \? String\(await r\.text\(\)\) : "";/,
    /const whole = new Uint8Array\(await r\.arrayBuffer\(\)\);/, /if \(cap == null\) return r\.json\(\);/, /typeof r\?\.text !== "function"\) return r\.json\(\);/, /typeof r\.text !== "function"\) return r\.json\(\);/,
    /const text = String\(await r\.text\(\)\);/, /const text = await r\.text\(\);/, /return Buffer\.from\(await r\.arrayBuffer\(\)\);/, /return Buffer\.from\(String\(await r\.text\(\)\), "utf8"\);/,
    /isBinaryBody\(contentType\)\) return bytesResult\(tool, Buffer\.from\(await res\.arrayBuffer\(\)\), contentType\);/, /\} else text = await res\.text\(\);/,
    /body = Buffer\.from\(await res\.clone\(\)\.arrayBuffer\(\)\);/, /const raw = await up\.text\(\);/, /const buf = Buffer\.from\(await res\.arrayBuffer\(\)\);/,
  ];
  const scan = ["mcp/index.js", "mcp/discovery.js", "mcp/pay-any.js", "mcp/seller-check.js", "mcp/fund-link.js", "mcp/x402-schemes.js", "client/index.js", "openclaw/proxy.js"]
    .concat(["ai-sdk", "langchain", "google-adk", "openai-agents", "anthropic-tools", "openai-tools", "llamaindex", "strands", "agentkit", "eliza", "virtuals-game"].map((n) => `adapters/${n}/index.js`));
  for (const f of scan) {
    const left = readFileSync(join(ROOT, f), "utf8").split("\n").filter((l) => /\.(json|text|arrayBuffer)\(\)/.test(l) && !/^\s*(\/\/|\*)/.test(l) && !exempt.some((re) => re.test(l)));
    ok(left.length === 0, `${f}: every response body is read through the bounded reader (${left.map((l) => l.trim().slice(0, 80)).join(" | ")})`);
  }
  // End to end: a capped client with no x402 signer refuses a 402 before
  // paying, reading its endless body only to the ceiling.
  const { Agent402 } = await import(pathToFileURL(join(ROOT, "client", "index.js")).href);
  const e = endless(402);
  const c = new Agent402({ baseUrl: BASE, cache: false, maxPerCallUsd: 1, fetch: async () => { throw new Error("the payment fetch must not run"); },
    fetchImpl: async (url) => (new URL(String(url)).pathname === "/api/pricing" ? json(200, PRICING) : e.res) });
  const err = await rejects(c.call("paid", {}));
  ok(err && !/must not run/.test(err.message) && e.pulled() > READ_MAX && e.pulled() <= READ_MAX + 2 * MB, `agent402-client: a 402 body past the ceiling is cut there before any payment (${Math.round(e.pulled() / MB)} MB pulled; ${err && err.message.slice(0, 80)})`);
}

console.log(`package shed-503 retry: ${pass} passed`);

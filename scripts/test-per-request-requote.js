#!/usr/bin/env node
// A route the seller prices per request is quoted again like any other route.
// Its row always carries the stamp of its latest quote, and the probe ranked
// every stamped row behind every unread row on its seller, so on a seller with
// many routes due the per-request row was cut by the crawl's probe cap or the
// registration's deadline and its quote aged for good. And when a route's GET
// row read its quote from the POST sibling, neither row's quote time moved.
//
// Through the crawl and probe seams (no network):
//   1. a seller with 30 fixed routes due for their weekly read and one stale
//      per-request route: the scheduled crawl (cap 15) reads the per-request
//      route, at its published example body, and the row reads the new quote,
//      `pricing: "per-request"` and a fresh `priceObservedAt`;
//   2. the same on a re-registration whose deadline cuts the pass short;
//   3. a route declared GET and POST whose GET answers its input check and
//      whose POST (with the example) answers a 402: both rows read the quote,
//      stamped now;
//   4. controls: a seller of fixed and free routes is asked exactly the same
//      requests as by a copy of the tree with the change taken out.
//
//   node scripts/test-per-request-requote.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.X402_INDEX_CRAWL = "off";
process.env.LIVE_QUOTE_PROBES_PER_CRAWL = "15";
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join, dirname } = await import("node:path");
const { fileURLToPath } = await import("node:url");
const { execFileSync } = await import("node:child_process");
const TMP = mkdtempSync(join(tmpdir(), "per-request-requote-"));
process.env.REMOVED_ORIGINS_FILE = join(TMP, "removed-origins.json");
process.env.INDEX_CACHE_FILE = join(TMP, "x402-index-cache.json");
const idx = await import("../src/x402-index.js");
const { __setCrawlFetchForTest, __setProbeFetchForTest, __crawlSellerForTest, __resetRobotsCacheForTest, _cacheForTests, registerOrigin, sellerDetail } = idx;

const CHILD = process.env.PER_REQUEST_CHILD === "1";
let pass = 0, fail = 0;
const say = (line) => process.stdout.write(`${line}\n`);
const ok = (c, m) => { if (c) { pass++; say(`ok - ${m}`); } else { fail++; say(`FAIL - ${m}`); } };

const BIG = "https://many-routes.example";     // 30 fixed routes and one per-request route
const TWIN = "https://twin-verbs.example";     // a per-request route declared GET and POST
const CTRL = "https://fixed-and-free.example"; // controls: fixed GET, fixed POST, a free route
const PAY_TO = "0x" + "c3".repeat(20);
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const accept = (amount) => ({ scheme: "exact", network: "eip155:8453", amount: String(amount), asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } });
const EXAMPLE = { task: "Compare API prices for PDF extraction" };
let TASK_AMOUNT = 19000;
const DELAY_MS = { value: 0 };
const requests = [];
const q402 = (amount) => new Response("{}", { status: 402, headers: { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts: [accept(amount)] })).toString("base64") } });
const answer = (status) => new Response(JSON.stringify(status === 200 ? { ok: true } : { error: "no" }), { status, headers: { "content-type": "application/json" } });
__setProbeFetchForTest(async (url, opts = {}) => {
  const u = new URL(url);
  const method = String(opts.method || "GET").toUpperCase();
  const body = typeof opts.body === "string" ? opts.body : "";
  requests.push(`${u.origin} ${method} ${u.pathname}${u.search} ${body}`);
  if (DELAY_MS.value && u.origin === BIG) await new Promise((r) => setTimeout(r, DELAY_MS.value));
  const isExample = body.includes(EXAMPLE.task);
  if (u.origin === BIG) {
    if (u.pathname === "/v1/task") return method === "POST" && isExample ? q402(TASK_AMOUNT) : answer(method === "POST" ? 422 : 405);
    if (/^\/v1\/f\d+$/.test(u.pathname)) return method === "GET" ? q402(3000) : answer(405);
  }
  if (u.origin === TWIN && u.pathname === "/v1/one") {
    if (method === "GET") return u.search ? answer(422) : q402(TASK_AMOUNT);
    if (method === "POST") return isExample ? q402(TASK_AMOUNT) : answer(body && body !== "{}" ? 422 : 200);
  }
  if (u.origin === CTRL) {
    if (u.pathname === "/v1/fixed-get") return method === "GET" ? q402(3000) : answer(405);
    if (u.pathname === "/v1/fixed-post") return method === "POST" ? q402(5000) : answer(405);
    if (u.pathname === "/v1/free") return answer(200);
  }
  return answer(404);
});
const fixedRoutes = Array.from({ length: 30 }, (_, i) => `/v1/f${i}`);
const payInfo = { protocols: [{ x402: {} }], price: { mode: "dynamic", currency: "USD", min: "0.001", max: "0.02" }, network: "eip155:8453", asset: "USDC" };
const DOCS = new Map([
  [`${BIG}/.well-known/x402`, { x402Version: 2, resources: [
    ...fixedRoutes.map((r) => ({ resource: `${BIG}${r}`, method: "GET", description: `Fixed read ${r}.`, accepts: [accept(3000)] })),
    { resource: `${BIG}/v1/task`, method: "POST", description: "POST a task for a live quote.", accepts: [], example: EXAMPLE },
  ] }],
  [`${TWIN}/.well-known/x402`, { x402Version: 2, resources: [{ resource: `${TWIN}/v1/one`, type: "http", description: "POST a task for a live quote.", accepts: [], example: EXAMPLE }] }],
  [`${TWIN}/openapi.json`, { openapi: "3.1.0", info: { title: "twin", version: "1" }, servers: [{ url: TWIN }], paths: { "/v1/one": {
    get: { operationId: "one_get", summary: "The same service by GET.", parameters: [{ name: "need", in: "query", required: true, schema: { type: "string" } }], "x-payment-info": payInfo, responses: { 402: { description: "pay" } } },
    post: { operationId: "one_post", summary: "Run one task.", "x-payment-info": payInfo, requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["task"], properties: { task: { type: "string" } }, example: EXAMPLE } } } }, responses: { 402: { description: "pay" } } },
  } } }],
  [`${CTRL}/.well-known/x402`, { x402Version: 2, resources: [
    { resource: `${CTRL}/v1/fixed-get`, method: "GET", description: "Fixed read.", accepts: [accept(3000)] },
    { resource: `${CTRL}/v1/fixed-post`, method: "POST", description: "Fixed write.", accepts: [accept(5000)] },
  ] }],
  [`${CTRL}/openapi.json`, { openapi: "3.1.0", info: { title: "ctrl", version: "1" }, paths: {
    "/v1/free": { get: { summary: "Free read.", "x-price-usd": 0, responses: { 200: { description: "ok" } } } },
  } }],
]);
__setCrawlFetchForTest(async (url) => {
  if (url.endsWith("/robots.txt")) return { html: "User-agent: *\nAllow: /\n", finalUrl: url, validators: null };
  const hit = DOCS.get(url);
  if (!hit) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422 });
  return { html: JSON.stringify(hit), finalUrl: url, validators: null };
});
const quiet = async (fn) => {
  const saved = { log: console.log, warn: console.warn, info: console.info };
  console.log = console.warn = console.info = () => {};
  try { return await fn(); } finally { Object.assign(console, saved); }
};
const crawl = (origin) => quiet(async () => { __resetRobotsCacheForTest(); await __crawlSellerForTest(origin); });
const rows = (origin) => _cacheForTests().get(origin)?.tools || [];
const row = (origin, route, method) => rows(origin).find((t) => t.route === route && (!method || String(t.method).toUpperCase() === method));
// Age every read a week and more, so every route is due again.
const ageAll = (origin) => {
  for (const t of rows(origin)) for (const k of ["quoteObservedAt", "unpaidAskedAt", "networksVerifiedAt", "liveProvenAt"]) if (Number(t[k]) > 0) t[k] = Date.now() - 9 * 86_400_000;
};
const sent = (origin, from = 0) => requests.slice(from).filter((r) => r.startsWith(`${origin} `));

// ------------------------------------------------------------ controls (also run by the copy)
await crawl(CTRL);
ageAll(CTRL);
await crawl(CTRL);
const controlRequests = sent(CTRL).map((r) => r.slice(CTRL.length + 1));
const controlRows = rows(CTRL).map((t) => `${t.method} ${t.route} ${t.price} ${t.quoteSource || "-"} ${t.pricing || "-"}`);
if (CHILD) { process.stdout.write(`CONTROLS ${JSON.stringify({ controlRequests, controlRows })}\n`); rmSync(TMP, { recursive: true, force: true }); process.exit(0); }
ok(controlRequests.length > 0 && controlRequests.some((r) => r.startsWith("GET /v1/fixed-get")) && controlRequests.some((r) => r.startsWith("POST /v1/fixed-post")), `the control seller's fixed routes are read (${controlRequests.length} requests)`);
ok(controlRequests.filter((r) => r.includes("/v1/free")).length <= 1, "its free route is asked at most once across two crawls");

// ------------------------------------------------------------ 1. the scheduled crawl's cap
{
  // The first crawls read every route once, the cap's worth at a time.
  for (let i = 0; i < 4 && !(row(BIG, "/v1/task")?.price > 0); i++) await crawl(BIG);
  const task = row(BIG, "/v1/task");
  ok(task?.pricing === "per-request" && task?.price === 0.019, `the first crawls: the per-request route reads its quote (${task?.pricing}, ${task?.price})`);
  ageAll(BIG);
  TASK_AMOUNT = 10000;
  const from = requests.length;
  await crawl(BIG);
  const asked = sent(BIG, from);
  const taskAsks = asked.filter((r) => r.includes(" /v1/task "));
  ok(asked.length <= 16, `the crawl stays inside its probe cap (${asked.length} requests)`);
  ok(taskAsks.length >= 1 && taskAsks.every((r) => r.includes(EXAMPLE.task)), `a stale per-request route is read inside the cap, with its published example (${taskAsks.length}: ${taskAsks[0] || "none"})`);
  const d = sellerDetail(BIG)?.tools?.find((t) => t.route === "/v1/task");
  ok(d?.pricing === "per-request" && d?.price === 0.01, `the listing reads the new quote (${d?.price})`);
  ok(Date.now() - Date.parse(d?.priceObservedAt) < 60_000, `priceObservedAt is fresh (${d?.priceObservedAt})`);
  ok(row(BIG, "/v1/task")?.quoteSource === "live-402", "the quote is recorded as live-402");
}

// ------------------------------------------------------------ 2. a re-registration cut by its deadline
{
  ageAll(BIG);
  TASK_AMOUNT = 12000;
  DELAY_MS.value = 40;
  const from = requests.length;
  await quiet(() => registerOrigin(BIG, { deadlineMs: 1000 }));
  DELAY_MS.value = 0;
  const asked = sent(BIG, from);
  ok(asked.length < 31, `the registration's deadline cut its pass short (${asked.length} requests)`);
  ok(asked.some((r) => r.includes(" /v1/task ")) && row(BIG, "/v1/task")?.price === 0.012, `the per-request route is read before the deadline (${row(BIG, "/v1/task")?.price})`);
  ok(Date.now() - Number(row(BIG, "/v1/task")?.quoteObservedAt) < 60_000, "and stamped now");
}

// ------------------------------------------------------------ 3. one route declared GET and POST
{
  TASK_AMOUNT = 19000;
  await crawl(TWIN);
  ageAll(TWIN);
  TASK_AMOUNT = 10000;
  await crawl(TWIN);
  const get = row(TWIN, "/v1/one", "GET"), post = row(TWIN, "/v1/one", "POST");
  ok(get?.pricing === "per-request" && post?.pricing === "per-request", "both verbs' rows are per request");
  for (const [name, r] of [["GET", get], ["POST", post]]) {
    ok(r?.price === 0.01 && r?.quoteSource === "live-402" && Date.now() - Number(r?.quoteObservedAt) < 60_000, `${name} row reads the new quote, stamped now (${r?.price}, ${r?.quoteObservedAt && new Date(r.quoteObservedAt).toISOString()})`);
  }
  ok(sent(TWIN).filter((r) => r.includes(" POST ")).every((r) => !r.includes("/v1/one ") || r.includes(EXAMPLE.task) || r.endsWith(" {}") || r.endsWith(" ")), "every POST to the route carries the published example or no body");
}

// ------------------------------------------------------------ 4. controls, byte for byte against the copy
{
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { copyModuleTree } = await import("./lib/tree-copy.js");
  const copy = copyModuleTree(root, join(TMP, "tree"));
  const file = join(copy, "src", "x402-index.js");
  let src = readFileSync(file, "utf8");
  const cuts = [
    ["const readRank = (t) => (perRequestQuoteDue(t, ignoreBudget) ? 0 : t.quoteObservedAt ? 2 : stampIsOwn(t) ? 1 : 0);", "const readRank = (t) => (t.quoteObservedAt ? 2 : stampIsOwn(t) ? 1 : 0);"],
    ["for (const row of [sibling, tool]) {\n        if (!isPricedPerRequest(row)) continue;", "for (const row of []) {\n        if (!isPricedPerRequest(row)) continue;"],
  ];
  for (const [from, to] of cuts) {
    ok(src.includes(from), `the copy's cut applies: ${from.slice(0, 60)}`);
    src = src.replace(from, to);
  }
  writeFileSync(file, src);
  let out = "";
  try {
    out = execFileSync(process.execPath, [join(copy, "scripts", "test-per-request-requote.js")], { env: { ...process.env, PER_REQUEST_CHILD: "1" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (e) { out = String(e.stdout || ""); say(String(e.stderr || "").slice(0, 2000)); }
  const line = out.split("\n").find((l) => l.startsWith("CONTROLS "));
  ok(Boolean(line), "the copy without the change served its control run");
  const theirs = line ? line.slice("CONTROLS ".length) : "";
  const ours = JSON.stringify({ controlRequests, controlRows });
  ok(theirs === ours, `fixed and free routes get exactly the same requests and rows as before (${controlRequests.length} requests)`);
  if (theirs !== ours) say(`  ours   ${ours}\n  theirs ${theirs}`);
  rmSync(TMP, { recursive: true, force: true });
}

say(`test-per-request-requote: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

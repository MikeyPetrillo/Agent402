// End-to-end test of the Agent402 MCP server: spawns a paywalled API instance
// (x402 active, facilitator never contacted) plus the MCP server over stdio,
// and drives it with a real MCP client. Asserts the wallet-less path: catalog
// loads, search works, proof-of-work settles a call, wallet-only tools fail
// with guidance instead of crashing.
//
//   node mcp/test.js          (run from the repo root)
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// The MCP SDK v2 client (mcp/package.json devDependencies, `npm --prefix mcp ci`).
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Every server this suite starts inherits these: no stored wallet key is read
// from the developer's keychain, and the spend ledger and media files land
// in a temp folder, never in the user's own config or Downloads folder.
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  process.env.AGENT402_KEY_STORE = "off";
  process.env.AGENT402_CONFIG_DIR = mkdtempSync(join(tmpdir(), "a402-mcp-cfg-"));
  process.env.AGENT402_OUTPUT_DIR = mkdtempSync(join(tmpdir(), "a402-mcp-out-"));
}

const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };

// 0) Offline unit tests: AGENT402_NETWORKS parsing + accept filtering — the
// path that lets this buyer settle USDG on Robinhood Chain (or pin any chain).
{
  const { parseNetworkPrefs, filterAcceptsByNetworks, withNetworkPreference } = await import("./networks.js");
  const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) fail(`${msg}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
  eq(parseNetworkPrefs("robinhood"), ["eip155:4663"], "robinhood maps to CAIP-2");
  eq(parseNetworkPrefs("arc"), ["eip155:5042"], "arc maps to CAIP-2");
  eq(parseNetworkPrefs("eip155:5042"), ["eip155:5042"], "a raw Arc CAIP-2 passes through (every published version)");
  eq(filterAcceptsByNetworks([{ network: "eip155:8453", asset: "b" }, { network: "eip155:5042", asset: "arc" }, { network: "eip155:5042002", asset: "testnet" }], ["eip155:5042"]).map((a) => a.asset), ["arc"], "an Arc preference picks the Arc accept only, never the testnet one");
  eq(parseNetworkPrefs("base, solana"), ["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"], "list maps + trims");
  eq(parseNetworkPrefs("eip155:9999"), ["eip155:9999"], "raw CAIP-2 passes through");
  eq(parseNetworkPrefs(""), [], "unset -> no restriction");
  eq(parseNetworkPrefs("celo,Optimism"), ["eip155:42220", "eip155:10"], "every rail name maps, case-insensitive");
  eq(parseNetworkPrefs("algorand"), ["algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k", "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8="], "algorand names both id spellings");
  eq(filterAcceptsByNetworks([{ network: "eip155:8453", asset: "b" }, { network: "eip155:42220", asset: "celo" }], parseNetworkPrefs("celo")).map((a) => a.asset), ["celo"], "a celo preference picks the Celo accept");
  // Every rail the server settles is reachable by its name (rails.js names it;
  // " Chain" dropped, lowercased), so the npm package never lags the server.
  const { RAILS } = await import("../src/rails.js");
  for (const r of RAILS) {
    const name = r.name.replace(/ Chain$/, "").toLowerCase();
    if (!parseNetworkPrefs(name).includes(r.caip2)) fail(`AGENT402_NETWORKS=${name} does not resolve to the ${r.name} rail ${r.caip2}`);
  }
  const accepts = [
    { network: "eip155:8453", asset: "usdc-base" },
    { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "usdc-sol" },
    { network: "eip155:4663", asset: "usdg" },
  ];
  eq(filterAcceptsByNetworks(accepts, []).length, 3, "no prefs -> untouched");
  eq(filterAcceptsByNetworks(accepts, ["eip155:4663"]).map((a) => a.asset), ["usdg"], "robinhood-only filter picks USDG");
  eq(filterAcceptsByNetworks(accepts, ["eip155:4663", "eip155:8453"]).map((a) => a.asset), ["usdg", "usdc-base"], "preference order respected");
  let threw = false;
  try { filterAcceptsByNetworks(accepts, ["eip155:1"]); } catch { threw = true; }
  if (!threw) fail("no-match filter must throw before paying");
  // withNetworkPreference: the wrapped client only ever sees filtered accepts
  const seen = [];
  const fake = { createPaymentPayload: (pr) => { seen.push(pr.accepts.map((a) => a.asset)); return "payload"; } };
  withNetworkPreference(fake, ["eip155:4663"]);
  if (fake.createPaymentPayload({ accepts }) !== "payload") fail("wrapped client must delegate");
  eq(seen[0], ["usdg"], "client sees only the preferred accept");
  console.log("networks.js unit tests \u2713 (parse, filter, preference order, no-match throw, client wrap)");
}
// 0-first-run) Keys with or without 0x, caps that hold across restarts, the
// first-call allowance, media files and `setup` (./test-first-run.js).
await import("./test-first-run.js");
// 0-init) `npx agent402-mcp init`: clients, wallet, refusals (./test-init.js).
await import("./test-init.js");
// 0-help) `npx agent402-mcp --help`: usage, exit 0, no service call (./test-help.js).
await import("./test-help.js");
// 0-login) `npx agent402-mcp login`, the stored credits key and the card-first refusals (./test-login.js).
await import("./test-login.js");
// 0-lazy) no payment library on the start-up path (./test-lazy-imports.js).
await import("./test-lazy-imports.js");
// 0-race) parallel paid calls against the spend caps (./test-spend-race.js).
await import("./test-spend-race.js");
// 0-pay) pay.fetch pays outside x402 sellers under their own caps (./test-pay-any.js).
await import("./test-pay-any.js");
// 0-balance) a 402 offering several networks is paid on one where the wallet holds the coin (./test-pay-balance.js).
await import("./test-pay-balance.js");
// 0-plain) an empty wallet, a misspelled network, an unusable record address and an error page are said in words (./test-plain-answers.js).
await import("./test-plain-answers.js");
// 0-upto) the x402 upto scheme: signed for the ceiling, caps held against it,
// booked at the ceiling (the own host: its signed receipt); an unsignable scheme said in words (./test-upto.js).
await import("./test-upto.js");
// The sponsored Permit2 approval: one EIP-2612 permit of Permit2 for the payment's amount, only when the allowance is short (./test-upto-permit.js).
await import("./test-upto-permit.js");
// One wallet's sponsored payments queue, and a sponsored permit refused for the allowance is paid once more with a fresh read (./test-upto-sponsored.js).
await import("./test-upto-sponsored.js");
// A Solana payment's RPC: AGENT402_SOLANA_RPC_URL, and a rate-limited build tried again before anything is sent (./test-solana-rpc.js).
await import("./test-solana-rpc.js");
// 0-session) pay.fetch pays MPP sessions: open, vouchers, close, under the caps (./test-mpp-session.js).
await import("./test-mpp-session.js");
// 0-surface) pay.fetch's description names every way it pays; another live server's session holds count against the caps (./test-pay-fetch-surface.js).
await import("./test-pay-fetch-surface.js");
// 0-free) demand.request and decide.feedback post to their free public routes with no payment or key; a 402 this package cannot sign says what it can pay (./test-free-tools.js).
await import("./test-free-tools.js");
// 0-held) payments sent with no booked outcome stay held across a restart (./test-held-payments.js).
await import("./test-held-payments.js");
// 0-stage) files staged in the config folder never follow a planted link (./test-staged-write.js).
await import("./test-staged-write.js");
// 0-files-own) config-folder files are read and appended only as plain files this user owns; the spend file is written only under its lock, and two servers lose no record (./test-config-files.js).
await import("./test-config-files.js");
// 0-durable) a confirmed spend record survives kill -9, a stale lock is taken over by one waiter only, a lock with a second name keeps its holder, and a ledger that went missing refuses paid calls (./test-spend-durable.js).
await import("./test-spend-durable.js");
// 0-mpp) pay.fetch pays MPP Tempo charges, card charges through Link (opt-in), and links funding when short (./test-pay-mpp.js).
await import("./test-pay-mpp.js");
// 0-bundle) the one-click desktop bundle and its manifest (./test-bundle.js).
await import("./test-bundle.js");
// 0-sellers) sellers.list screens seller-written names (./test-seller-text.js).
await import("./test-seller-text.js");
// 0-files) local image files as tool input (./test-local-files.js).
await import("./test-local-files.js");
// 0-surface-first) what a first-time user meets: an empty wallet keeps the free tools, a paid refusal leads with one plain sentence, payment.info reads the balance, unknown commands exit 1, wallet export, and --help, the README and the listing agree (./test-surface.js; ./test-listing-bar.js is the listing bar it and the hosted check below share).
await import("./test-surface.js");
// 0-registry) mcp/server.json records the tools the connector describes, so
// a change to them is a new registry version (scripts/mcp-registry-tools.js).
{
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "mcp-registry-tools.js"), "--check"], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
  if (r.status !== 0) fail(`mcp/server.json's tools record is stale: ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
  console.log("mcp/server.json tools record matches what the connector describes ✓");
}
// 0a) index.d.ts (package.json "types") describes configuration and tool
// results only: the package is a command and exports no runtime value, so
// the declarations must declare none either.
{
  const { readFileSync } = await import("node:fs");
  const here = dirname(fileURLToPath(import.meta.url));
  const dts = readFileSync(join(here, "index.d.ts"), "utf8");
  const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
  const values = [...dts.matchAll(/^export (?:declare )?(?:class|const|function|let|var|default) /gm)];
  if (values.length) fail(`mcp/index.d.ts declares a runtime value the package does not export (${values.length})`);
  if (pkg.types !== "index.d.ts" || !pkg.files.includes("index.d.ts")) fail("mcp/package.json must point types at index.d.ts and ship it");
  for (const name of ["catalog.search", "catalog.find", "catalog.call", "payment.info", "server.describe", "sellers.list", "router.execute"]) {
    if (!dts.includes(`"${name}"`)) fail(`mcp/index.d.ts names every listed meta tool (${name} missing)`);
  }
  console.log("index.d.ts declares types only and names every meta tool ✓");
}
const text = (result) => result.content?.map((c) => (c.type === "text" ? c.text : `<${c.type}>`)).join("\n") ?? "";

// 0b) Shed-503 retry on discovery reads (./discovery.js): a 503 that names
// its delay is retried up to 3 tries with each wait capped; any other answer
// is returned as is. Then the real server process against a stub host that
// sheds: the catalog loads through one shed 503, and catalog.find that is
// shed 3 times reports the surface and the status.
{
  const { fetchDiscovery, getDiscoveryJson, shedRetryWaitMs } = await import("./discovery.js");
  const shed = (body, headers = {}) => new Response(JSON.stringify(body), { status: 503, headers: { "content-type": "application/json", ...headers } });
  const seq = (answers) => { const calls = []; return { calls, fetchImpl: async (u) => { calls.push(String(u)); return answers.length > 1 ? answers.shift() : answers[0]; } }; };
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  if (await shedRetryWaitMs(shed({ retryAfterSeconds: 2 })) !== 2000) fail("body retryAfterSeconds read as ms");
  if (await shedRetryWaitMs(shed({}, { "retry-after": "1" })) !== 1000) fail("Retry-After header read as ms");
  if (await shedRetryWaitMs(shed({ retryAfterSeconds: 600 })) !== 5000) fail("server delay capped at 5 s");
  if (await shedRetryWaitMs(shed({ error: "busy" })) !== null) fail("a 503 naming no delay is not a shed");
  if (await shedRetryWaitMs(new Response("{}", { status: 500, headers: { "retry-after": "1" } })) !== null) fail("only a 503 retries");
  {
    const s1 = seq([shed({ retryAfterSeconds: 2 }), new Response(JSON.stringify({ endpoints: [] }), { status: 200 })]);
    const out = await getDiscoveryJson("catalog load", "https://shed.example/api/pricing", undefined, { fetchImpl: s1.fetchImpl, sleep });
    if (!Array.isArray(out.endpoints) || s1.calls.length !== 2 || waits.join(",") !== "2000") fail(`one shed 503 then 200 must succeed after one wait (${s1.calls.length}, ${waits})`);
  }
  {
    waits.length = 0;
    const s2 = seq([shed({ retryAfterSeconds: 1 })]);
    let err = null;
    try { await getDiscoveryJson("catalog load", "https://shed.example/api/pricing?x=1", undefined, { fetchImpl: s2.fetchImpl, sleep }); } catch (e) { err = e; }
    if (!err || err.message !== "catalog load failed: HTTP 503 from /api/pricing after 3 attempts" || err.status !== 503) fail(`3 shed 503s must fail naming the surface: ${err && err.message}`);
    if (s2.calls.length !== 3 || waits.length !== 2) fail(`exactly 3 attempts and 2 waits (${s2.calls.length}, ${waits.length})`);
  }
  {
    const s3 = seq([shed({ error: "busy" })]);
    const { res, attempts } = await fetchDiscovery("https://shed.example/api/find", undefined, { fetchImpl: s3.fetchImpl, sleep });
    if (res.status !== 503 || attempts !== 1 || s3.calls.length !== 1) fail("a 503 without a delay is answered once");
  }

  const { createServer } = await import("node:http");
  const counts = { pricing: 0, find: 0 };
  const stub = createServer((req, res) => {
    const u = new URL(req.url, "http://stub");
    const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    const shedIt = () => send(503, { error: "The server is busy", retryAfterSeconds: 0 }, { "retry-after": "0" });
    if (u.pathname === "/api/pricing") {
      counts.pricing++;
      if (counts.pricing === 1) return shedIt();
      return send(200, { endpoints: [{ slug: "stub-hash", method: "GET", path: "/api/stub-hash", price: "$0.001", description: "Hash a string with SHA-256", category: "Text", computePayable: true }] });
    }
    if (u.pathname === "/openapi.json") return send(200, { paths: { "/api/stub-hash": { get: { parameters: [{ name: "text", required: true, schema: { type: "string" } }] } } } });
    if (u.pathname === "/api/find") { counts.find++; return shedIt(); }
    return send(404, { error: "not found" });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  const stubEnv = { ...process.env, AGENT402_URL: stubUrl };
  delete stubEnv.AGENT_KEY; delete stubEnv.SOLANA_AGENT_KEY; delete stubEnv.AGENT402_CREDITS_KEY;
  const shedClient = new Client({ name: "agent402-mcp-shed-test", version: "0.0.0" });
  await shedClient.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env: stubEnv, stderr: "ignore" }));
  try {
    const found = await shedClient.callTool({ name: "catalog.search", arguments: { query: "hash a string" } });
    if (counts.pricing !== 2 || !text(found).includes("stub-hash")) fail(`catalog must load through one shed 503 (pricing reads ${counts.pricing}): ${text(found).slice(0, 200)}`);
    const shedFind = await shedClient.callTool({ name: "catalog.find", arguments: { task: "hash a string" } });
    if (!shedFind.isError || counts.find !== 3 || !/HTTP 503 from \/api\/find after 3 attempts/.test(text(shedFind))) fail(`catalog.find shed 3 times must name the surface and status (${counts.find}): ${text(shedFind)}`);
  } finally {
    await shedClient.close().catch(() => {});
    stub.close();
  }
  console.log("discovery.js shed-503 retry \u2713 (bounded, capped, 503-only; catalog loads through a shed, catalog.find names the surface)");
}

// 0b2) The initialize instructions name market.quote exactly when it is
// listed: a catalog that lists stock-quote makes it first-class and named
// (the main run below, against a server with no stock provider, checks the
// other side).
{
  const { createServer } = await import("node:http");
  const stub = createServer((req, res) => {
    const u = new URL(req.url, "http://stub");
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (u.pathname === "/api/pricing") return send(200, { endpoints: [
      { slug: "stock-quote", method: "GET", path: "/api/stock-quote", price: "$0.01", description: "A stock quote", category: "Finance", computePayable: false },
      { slug: "search", method: "GET", path: "/api/search", price: "$0.01", description: "Web search", category: "Search", computePayable: false },
    ] });
    if (u.pathname === "/openapi.json") return send(200, { paths: {} });
    return send(404, { error: "not found" });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const stubEnv = { ...process.env, AGENT402_URL: `http://127.0.0.1:${stub.address().port}` };
  delete stubEnv.AGENT_KEY; delete stubEnv.SOLANA_AGENT_KEY; delete stubEnv.AGENT402_CREDITS_KEY; delete stubEnv.AGENT402_TOOLS;
  const c = new Client({ name: "agent402-mcp-stock-test", version: "0.0.0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env: stubEnv, stderr: "ignore" }));
  try {
    const listed = (await c.listTools()).tools.map((t) => t.name);
    const instr = c.getInstructions() || "";
    if (!listed.includes("market.quote")) fail(`a catalog that lists stock-quote makes market.quote first-class (got: ${listed.join(", ")})`);
    if (!/market\.quote/.test(instr)) fail(`the instructions name market.quote while it is listed: ${instr.slice(0, 400)}`);
  } finally {
    await c.close().catch(() => {});
    stub.close();
  }
  console.log("initialize instructions name market.quote while the catalog lists stock-quote \u2713");
}

// 0c) Slow routes run as a job (./async-job.js): the catalog's
// async.recommended sends the paid call with Prefer: respond-async, the job
// link is polled honoring Retry-After, the route's 200 is the tool result,
// and a caller that asked for progress gets notifications/progress from the
// job's stage. Driven end to end through the real server process on the
// card-credits path (no wallet needed) against a stub host.
{
  const { awaitJob, shouldRequestAsync, retryAfterMs, AsyncJobPendingError } = await import("./async-job.js");
  if (!shouldRequestAsync({ recommended: true }) || shouldRequestAsync({ recommended: false }) || !shouldRequestAsync({ recommended: false }, true) || shouldRequestAsync({ recommended: true }, false) || shouldRequestAsync(null, true)) fail("shouldRequestAsync modes");
  if (retryAfterMs(new Headers({ "retry-after": "2" }), {}) !== 2000 || retryAfterMs(new Headers(), { pollIntervalSeconds: 600 }) !== 30000 || retryAfterMs(new Headers(), {}) !== 5000) fail("retryAfterMs: header, body, cap, default");
  const plain = new Response("{}", { status: 200 });
  if ((await awaitJob(plain, { baseUrl: "http://x" })) !== plain) fail("a non-202 answer is returned unchanged");
  let err = null;
  try { await awaitJob(new Response(JSON.stringify({ statusUrl: "https://evil.example/j" }), { status: 202 }), { baseUrl: "http://127.0.0.1:1", fetchImpl: async () => { throw new Error("must not fetch"); } }); } catch (e) { err = e; }
  if (!(err instanceof AsyncJobPendingError) || !/another origin/.test(err.message)) fail("a job link on another origin is never followed");
  // A poll redirected off the origin is refused before the hop is fetched;
  // a same-origin hop is followed by hand.
  {
    const hits = [];
    const clock = () => { let t = 0; return { sleep: async (ms) => { t += ms; }, now: () => t, timeoutMs: 60_000 }; };
    const job202 = () => new Response(JSON.stringify({ statusUrl: "/api/jobs/j1", status: "working" }), { status: 202, headers: { "retry-after": "1" } });
    const redirecting = (to) => async (url, init = {}) => {
      hits.push({ url: String(url), redirect: init.redirect });
      if (String(url).endsWith("/api/jobs/j1")) return new Response(null, { status: 302, headers: { location: to } });
      return new Response(JSON.stringify({ state: "succeeded", result: { httpStatus: 200, body: { ok: 1 } } }), { status: 200 });
    };
    let rerr = null;
    try { await awaitJob(job202(), { baseUrl: "https://srv.example", fetchImpl: redirecting("https://inner.example/x"), ...clock() }); } catch (e) { rerr = e; }
    if (!(rerr instanceof AsyncJobPendingError) || !/another origin/.test(rerr.message) || hits.some((h) => new URL(h.url).origin === "https://inner.example") || !hits.every((h) => h.redirect === "manual")) fail(`a job-link redirect to another origin is refused, never fetched (${hits.map((h) => h.url).join(" ")})`);
    // A browser's opaque redirect (target hidden) is refused as one that could not be followed.
    let oerr = null;
    const opaqueFetch = async (url) => (String(url).endsWith("/api/jobs/j1") ? { type: "opaqueredirect", status: 0, redirected: false, url: "", headers: new Headers(), json: async () => ({}) } : new Response(JSON.stringify({ state: "succeeded", result: { httpStatus: 200, body: { ok: 1 } } }), { status: 200 }));
    try { await awaitJob(job202(), { baseUrl: "https://srv.example", fetchImpl: opaqueFetch, ...clock() }); } catch (e) { oerr = e; }
    if (!(oerr instanceof AsyncJobPendingError) || !/could not follow/.test(oerr.message) || /another origin/.test(oerr.message)) fail(`a browser's opaque redirect is refused as one that could not be followed (${oerr?.message})`);
    hits.length = 0;
    const r = await awaitJob(job202(), { baseUrl: "https://srv.example", fetchImpl: redirecting("/api/jobs/j1/v2"), ...clock() });
    if (r.status !== 200 || !hits.some((h) => h.url === "https://srv.example/api/jobs/j1/v2")) fail("a same-origin redirect on the job link is followed by hand");
  }

  const { createServer } = await import("node:http");
  const KEY = `a402_${"k".repeat(40)}`;
  const seen = { prefer: null, auth: null, polls: 0, balance: 4.5 };
  const stub = createServer((req, res) => {
    const u = new URL(req.url, "http://stub");
    const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    if (u.pathname === "/api/pricing") return send(200, { credits: { onSale: false, how: "new credits are not on sale; a key already issued keeps working" }, endpoints: [{ slug: "slow-report", method: "POST", path: "/v1/slow-report", price: "$0.60", description: "A slow report", category: "Research", computePayable: false, async: { recommended: true, expectedSeconds: 90, maxSeconds: 180, prefer: "respond-async", statusUrl: "/api/jobs/{id}" } }] });
    if (u.pathname === "/api/credits/balance") return seen.balance === 401 ? send(401, { error: "not recognized" }) : send(200, { balanceUsd: seen.balance });
    if (u.pathname === "/openapi.json") return send(200, { paths: { "/v1/slow-report": { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { query: { type: "string" } } } } } } } } } });
    if (u.pathname === "/v1/slow-report") {
      seen.prefer = req.headers.prefer || null; seen.auth = req.headers.authorization || null; seen.polls = 0;
      return send(202, { jobId: "cd".repeat(24), status: "working", state: "queued", statusUrl: `/api/jobs/${"cd".repeat(24)}`, pollIntervalSeconds: 1 }, { location: `/api/jobs/${"cd".repeat(24)}`, "retry-after": "1" });
    }
    if (u.pathname.startsWith("/api/jobs/")) {
      seen.polls++;
      if (seen.polls === 1) return send(200, { status: "working", state: "running", stage: "searching", steps: { done: 1, total: 5 }, progress: 0.2, etaSeconds: 60 }, { "retry-after": "1" });
      if (seen.polls === 2) return send(200, { status: "working", state: "running", stage: "writing report", steps: { done: 4, total: 5 }, progress: 0.8, etaSeconds: 10 }, { "retry-after": "1" });
      return send(200, { status: "completed", state: "succeeded", progress: 1, result: { httpStatus: 200, headers: { "x-credits-balance": "9.40" }, body: { report: "the answer" } } });
    }
    return send(404, { error: "not found" });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const stubEnv = { ...process.env, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_CREDITS_KEY: KEY };
  delete stubEnv.AGENT_KEY; delete stubEnv.SOLANA_AGENT_KEY; delete stubEnv.AGENT402_BUDGET; delete stubEnv.AGENT402_MAX_PER_CALL; delete stubEnv.AGENT402_ASYNC;
  const jobClient = new Client({ name: "agent402-mcp-async-test", version: "0.0.0" });
  const jobTransport = new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env: stubEnv, stderr: "ignore" });
  await jobClient.connect(jobTransport);
  // Every message the server writes, in the order it arrives. The SDK client
  // runs a notification handler a microtask later but a response at once, so
  // when the last progress note and the result share one stdout chunk the
  // result drops the note's handler first; the wire order is what the server
  // owes.
  const wire = [];
  const deliver = jobTransport.onmessage;
  jobTransport.onmessage = (m, ...rest) => { wire.push(m); return deliver?.(m, ...rest); };
  try {
    // A credits key does not pay the router (it buys from outside sellers), so
    // credits mode does not list router.execute.
    const credNames = (await jobClient.listTools()).tools.map((t) => t.name);
    if (credNames.includes("router.execute")) fail(`credits mode lists router.execute, which credits do not pay (got: ${credNames.join(", ")})`);
    // Whether credits are sold is the server's switch (credits.onSale on
    // /api/pricing): with the stub saying they are not, payment.info offers
    // no buy or topup link and says an issued key keeps working.
    const infoOut = await jobClient.callTool({ name: "payment.info", arguments: {} });
    const info = JSON.parse(text(infoOut));
    if (info.credits?.configured !== true || info.credits.onSale !== false || info.credits.topup || info.credits.buy || !/already issued/.test(String(info.credits.note))) fail(`payment.info in credits mode reads the sale switch from the catalog (got ${JSON.stringify(info.credits)})`);
    // The assistant can say what is left, and a key the service does not know
    // is never described as one that pays.
    if (info.mode !== "credits" || info.creditsState !== "ready" || info.creditsBalanceUsd !== 4.5 || !/^Credits balance: \$4\.5\./.test(info.summary)) fail(`payment.info states the credits balance (${info.creditsState}, ${info.summary})`);
    seen.balance = 401;
    const deadKey = JSON.parse(text(await jobClient.callTool({ name: "payment.info", arguments: {} })));
    if (deadKey.creditsState !== "unknown-key" || !/does not recognize the credits key/.test(deadKey.summary) || deadKey.summary.includes(KEY)) fail(`payment.info says when the service does not know the key (${deadKey.summary})`);
    seen.balance = 4.5;
    if (/prepaid card credits|card credits key/i.test(JSON.stringify(info))) fail("payment.info never describes a credits key as a card purchase");
    const notes = [];
    const out = await jobClient.callTool({ name: "catalog.call", arguments: { slug: "slow-report", params: { query: "q" } } }, { onprogress: (p) => notes.push(p), timeout: 30_000 });
    if (out.isError || !text(out).includes("the answer")) fail(`the job's answer is the tool result: ${text(out).slice(0, 200)}`);
    if (seen.prefer !== "respond-async" || seen.auth !== `Bearer ${KEY}`) fail(`the paid call carries Prefer: respond-async and its credential (${seen.prefer}, ${seen.auth ? "auth" : "no auth"})`);
    if (seen.polls !== 3) fail(`the job link is polled until it is final (${seen.polls})`);
    const sentPcts = wire.filter((m) => m.method === "notifications/progress").map((m) => m.params.progress);
    const lastNote = wire.findLastIndex((m) => m.method === "notifications/progress");
    const resultAt = wire.findIndex((m) => m.id != null && m.result && Array.isArray(m.result.content) && JSON.stringify(m.result).includes("the answer"));
    if (sentPcts.join(",") !== "0,20,80,100" || !(lastNote >= 0 && resultAt > lastNote)) fail(`progress notifications follow the job stage, only rise, and all precede the result on the wire (${JSON.stringify(sentPcts)}, last note ${lastNote}, result ${resultAt})`);
    const pcts = notes.map((n) => n.progress);
    if (!/^0,20,80(,100)?$/.test(pcts.join(",")) || !/writing report \(4 of 5 steps\)/.test(notes[2]?.message || "")) fail(`the caller's progress callback sees the job stage in order (${JSON.stringify(notes)})`);
  } finally {
    await jobClient.close().catch(() => {});
    stub.close();
  }
  console.log("async-job.js ✓ (slow route asks for a job, polls Retry-After, answer delivered, progress notifications rise; other-origin link refused)");
}

// The policy guardSigning registers drops an accept that asks to stay valid
// past MAX_VALIDITY_SECONDS before the client selects one: alone it is refused
// with nothing signed, and listed first beside a valid accept the valid one is
// selected and signed. A spy scheme stands in for the signer.
{
  const { x402Client } = await import("@x402/core/client");
  const { guardSigning } = await import("./known-assets.js");
  const check = (c, m) => { if (!c) fail(m); console.log(`${m} ✓`); };
  const valid = { scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "1000", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } };
  const long = { ...valid, maxTimeoutSeconds: 90000 };
  const sign = async (accepts) => {
    const signed = [], approved = [], refused = [];
    const client = new x402Client();
    client.setSpendControls?.(false);
    client.register("eip155:8453", { scheme: "exact", createPaymentPayload: async (v, r) => { signed.push(r); return { x402Version: v, payload: { authorization: { value: r.amount, validBefore: String(Math.floor(Date.now() / 1000) + Number(r.maxTimeoutSeconds)) } } }; } });
    guardSigning(client, { allowance: () => 1, onSign: (usd, r) => approved.push(r), onRefuse: (d) => refused.push(d) });
    let err = null;
    try { await client.createPaymentPayload({ x402Version: 2, resource: { url: "https://seller.example/x" }, accepts }); } catch (e) { err = e; }
    return { signed, approved, refused, err };
  };
  const alone = await sign([long]);
  check(alone.signed.length === 0 && alone.approved.length === 0 && alone.refused.length === 1 && alone.refused[0].reason === "validity" && /every payment option it may sign asks to stay valid for more than 86400 seconds/.test(alone.err?.message || "") && /nothing was signed/.test(alone.err?.message || ""), `a lone accept valid for 90000 seconds is dropped before selection and nothing is signed (${alone.err?.message})`);
  const mixed = await sign([long, valid]);
  check(!mixed.err && mixed.signed.length === 1 && mixed.signed[0].maxTimeoutSeconds === 300 && mixed.approved.length === 1 && mixed.approved[0].maxTimeoutSeconds === 300 && mixed.refused.length === 0, `beside a valid accept, the 90000-second one is skipped and the valid one is signed (${mixed.err?.message || mixed.signed.map((r) => r.maxTimeoutSeconds).join(",")})`);
}

// Ink (eip155:57073) is a known asset under its token's own EIP-712 domain
// ("USDC", version "2"): guardSigning approves and signs the accept within the
// allowance, and refuses one naming another domain, or over the allowance,
// with nothing signed. A spy scheme stands in for the signer.
{
  const { x402Client } = await import("@x402/core/client");
  const { guardSigning, acceptUsd } = await import("./known-assets.js");
  const { parseNetworkPrefs } = await import("./networks.js");
  const check = (c, m) => { if (!c) fail(m); console.log(`${m} ✓`); };
  const ink = { scheme: "exact", network: "eip155:57073", asset: "0x2D270e6886d130D724215A266106e6832161EAEd", amount: "1000", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2" } };
  const sign = async (accept, cap = 0.01) => {
    const signed = [], refused = [];
    const client = new x402Client();
    client.setSpendControls?.(false);
    client.register("eip155:57073", { scheme: "exact", createPaymentPayload: async (v, r) => { signed.push(r); return { x402Version: v, payload: { authorization: { value: r.amount, validBefore: String(Math.floor(Date.now() / 1000) + 300) } } }; } });
    guardSigning(client, { allowance: () => cap, onRefuse: (d) => refused.push(d) });
    let err = null;
    try { await client.createPaymentPayload({ x402Version: 2, resource: { url: "https://seller.example/x" }, accepts: [accept] }); } catch (e) { err = e; }
    return { signed, refused, err };
  };
  check(acceptUsd(ink, 2) === 0.001, "an Ink USDC accept is priced at $0.001");
  const good = await sign(ink);
  check(!good.err && good.signed.length === 1 && good.refused.length === 0, `an Ink USDC accept under its own domain is signed within a $0.01 allowance (${good.err?.message || "signed"})`);
  for (const [label, extra] of [["name USD Coin", { name: "USD Coin", version: "2" }], ["version 1", { name: "USDC", version: "1" }], ["no domain", {}]]) {
    const r = await sign({ ...ink, extra });
    check(acceptUsd({ ...ink, extra }, 2) === null && r.signed.length === 0 && r.refused[0]?.reason === "unknown-asset", `an Ink accept with a wrong EIP-712 domain (${label}) is not priced and nothing is signed`);
  }
  const dear = await sign({ ...ink, amount: "50000" });
  check(dear.signed.length === 0 && dear.refused[0]?.reason === "over-allowance", "an Ink accept at $0.05 is refused under a $0.01 allowance");
  check(parseNetworkPrefs("ink").join() === "eip155:57073", "ink maps to CAIP-2");
  const { networkHintOf, NETWORK_HINT_HEADER } = await import("./networks.js");
  check(NETWORK_HINT_HEADER === "X-Agent402-Network", "the network hint header's name");
  check(networkHintOf("Celo, base", { evm: true }) === "celo" && networkHintOf("eip155:42220") === "eip155:42220", "the hint is the first AGENT402_NETWORKS entry (a chain name lowercase, an id as given)");
  check(networkHintOf("", { evm: false, solana: true }) === "solana" && networkHintOf("", { evm: true, solana: true }) === null && networkHintOf("", { evm: true }) === null, "with no preference: Solana when it is the only wallet, else no hint");
  check(networkHintOf("x".repeat(81)) === null && networkHintOf("<b>,base") === null, "a value that is not a chain name or an id is never sent");
}

// 0d) The wallet path checks what it signs. A loopback seller records every
// payment header; the server runs with a throwaway EVM key and a $0.01 cap.
// An accept whose amount and maxAmountRequired differ is not priced, and a
// signer that commits to more than the accept asks (the stock v2 EVM signer,
// patched by a preload in this test only) has its payload refused before it
// is sent. Nothing leaves loopback; no funds.
{
  const { createServer } = await import("node:http");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const values = [];
  // The wallet hint each request to the paid route carried (null: none), and on which other paths one arrived.
  const hints = [], hintedElsewhere = [];
  let accept = null;
  const stub = createServer((req, res) => {
    req.resume();
    const u = new URL(req.url, "http://stub");
    if (u.pathname === "/api/probe") hints.push({ wallet: req.headers["x-agent402-wallet"] ?? null, proof: req.headers["x-agent402-wallet-proof"] ?? null, network: req.headers["x-agent402-network"] ?? null });
    else if (req.headers["x-agent402-wallet"] || req.headers["x-agent402-wallet-proof"]) hintedElsewhere.push(u.pathname);
    const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    if (u.pathname === "/api/pricing") return send(200, { endpoints: [{ slug: "probe", method: "GET", path: "/api/probe", price: "$0.001", description: "probe", category: "util", computePayable: false }] });
    if (u.pathname === "/openapi.json") return send(200, { paths: {} });
    if (u.pathname === "/api/skill-packs.json") return send(200, { packs: [] });
    const sig = req.headers["payment-signature"] || req.headers["x-payment"];
    if (sig) { values.push(JSON.parse(Buffer.from(sig, "base64").toString("utf8")).payload?.authorization?.value); return send(200, { ok: true }); }
    const doc = { x402Version: 2, resource: { url: "http://127.0.0.1/api/probe" }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" }, ...accept }] };
    return send(402, {}, { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "agent402-mcp-sign-"));
  const preload = join(dir, "over-sign.mjs");
  writeFileSync(preload, `import { ExactEvmScheme } from ${JSON.stringify(import.meta.resolve("@x402/evm/exact/client"))};\nconst orig = ExactEvmScheme.prototype.createPaymentPayload;\nExactEvmScheme.prototype.createPaymentPayload = function (v, r, ctx) { return orig.call(this, v, { ...r, amount: "500000000" }, ctx); };\n`);
  const env = { ...process.env, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT_KEY: "0x" + "33".repeat(32), AGENT402_MAX_PER_CALL: "0.01" };
  delete env.SOLANA_AGENT_KEY; delete env.AGENT402_BUDGET; delete env.AGENT402_CREDITS_KEY; delete env.AGENT402_NETWORKS;
  const callOnce = async (acc, args = []) => {
    accept = acc;
    const c = new Client({ name: "agent402-mcp-sign-test", version: "0.0.0" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [...args, join(ROOT, "mcp", "index.js")], env, stderr: "ignore" }));
    try { return await c.callTool({ name: "catalog.call", arguments: { slug: "probe", params: {} } }); } finally { await c.close().catch(() => {}); }
  };
  try {
    const honest = await callOnce({ amount: "1000" });
    if (honest.isError || values.length !== 1 || values[0] !== "1000") fail(`control: an honest $0.001 accept is signed and sent for its amount (${JSON.stringify(values)}, ${text(honest).slice(0, 200)})`);
    // The paid call names the wallet it pays from on the request the 402
    // answers and on the signed retry, with one proof that wallet signed for
    // this host and route, and on no other request.
    const { privateKeyToAccount } = await import("viem/accounts");
    const { recoverMessageAddress } = await import("viem");
    const wallet = privateKeyToAccount("0x" + "33".repeat(32)).address;
    if (hints.length < 2 || !hints.every((h) => h.wallet === wallet)) fail(`every request of a paid call carries X-Agent402-Wallet with the paying wallet (${JSON.stringify(hints)} vs ${wallet})`);
    const m = /^(\d+)\.(0x[0-9a-fA-F]{130})$/.exec(String(hints[0]?.proof));
    const signer = m ? await recoverMessageAddress({ message: `Agent402 returning-wallet price\nhost: 127.0.0.1\nroute: GET /api/probe\nwallet: ${wallet.toLowerCase()}\ntime: ${m[1]}`, signature: m[2] }).catch(() => null) : null;
    if (signer !== wallet || Math.abs(Number(m[1]) - Date.now() / 1000) > 60 || !hints.every((h) => h.proof === hints[0].proof)) fail(`the paid call carries X-Agent402-Wallet-Proof signed by that wallet for this host and route, resent on the signed retry (${JSON.stringify(hints)}, signer ${signer})`);
    if (hintedElsewhere.length) fail(`the wallet hint is sent on the paid route only (also on ${hintedElsewhere.join(", ")})`);
    if (hints.some((h) => h.network !== null)) fail(`with no AGENT402_NETWORKS and an EVM key the paid call names no network (${JSON.stringify(hints)})`);
    hints.length = 0;
    env.AGENT402_NETWORKS = "base";
    const named = await callOnce({ amount: "1000" });
    delete env.AGENT402_NETWORKS;
    if (named.isError || hints.length < 2 || !hints.every((h) => h.network === "base")) fail(`with AGENT402_NETWORKS=base every request of the paid call carries X-Agent402-Network: base (${JSON.stringify(hints)}, ${text(named).slice(0, 200)})`);
    values.length = 1;
    const split = await callOnce({ amount: "1000", maxAmountRequired: "500000000" });
    if (!split.isError || values.length !== 1 || !/Refused without paying/.test(text(split))) fail(`an accept whose amount fields differ is not signed (${JSON.stringify(values)}, ${text(split).slice(0, 200)})`);
    const over = await callOnce({ amount: "1000" }, ["--import", preload]);
    if (!over.isError || values.length !== 1 || !/signed amount \(500000000\) differs/.test(text(over))) fail(`a payload signing more than the accept is not sent (${JSON.stringify(values)}, ${text(over).slice(0, 200)})`);
  } finally {
    stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log("signing guard ✓ (split amount fields not priced; a payload that signs more than its accept is not sent)");
}

// 0c2) A catalog.call the service refuses because this computer's wallet is
// short (its 402 carries nextStep.buyUsdc for this wallet) gets a one-time
// Buy USDC link, asked of the service at that moment; a 402 naming another
// wallet, one with no buyUsdc, and a service without the route get none and
// mint nothing. payment.info says how the link is offered only while the
// service's /api/pricing names payment.buyUsdc.
{
  const { createServer } = await import("node:http");
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const KEY = "0x" + "35".repeat(32);
  const { privateKeyToAccount } = await import("viem/accounts");
  const wallet = privateKeyToAccount(KEY).address;
  const st = { offered: true, named: wallet, withAsk: true, mints: [], asks: [], route: true };
  const { fundChallengeMessage } = await import("./fund-link.js");
  const { recoverMessageAddress } = await import("viem");
  const stub = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const u = new URL(req.url, "http://stub");
      const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
      if (u.pathname === "/api/pricing") return send(200, { endpoints: [{ slug: "probe", method: "GET", path: "/api/probe", price: "$0.001", description: "probe", category: "util", computePayable: false }], payment: { network: "base", ...(st.offered ? { buyUsdc: { line: "x", method: "POST", url: "/api/onramp-session" } } : {}) } });
      if (u.pathname === "/openapi.json") return send(200, { paths: {} });
      if (u.pathname === "/api/skill-packs.json") return send(200, { packs: [] });
      if (u.pathname === "/api/onramp-session" && req.method === "POST") {
        if (!st.route) return send(404, { error: "not found" });
        // The service's proof step: a challenge first, then a link only for
        // the named address's own signature of it.
        const b = JSON.parse(raw || "{}");
        st.asks.push(b);
        if (b.message === undefined) {
          const expSeconds = Math.floor(Date.now() / 1000) + 300;
          const nonce = expSeconds.toString(16).padStart(8, "0") + "ab".repeat(24);
          return send(401, { code: "signature_required", challenge: { message: fundChallengeMessage({ origin: `http://127.0.0.1:${stub.address().port}`, network: b.network, address: b.address, nonce, expSeconds }) } });
        }
        return recoverMessageAddress({ message: b.message, signature: b.signature }).then((who) => {
          if (who !== b.address) return send(401, { code: "bad_signature" });
          st.mints.push({ address: b.address, network: b.network });
          send(200, { onrampUrl: "https://pay.coinbase.com/buy/select-asset?sessionToken=t0k3n&defaultNetwork=base&defaultAsset=USDC", singleUse: true });
        }, () => send(401, { code: "bad_signature" }));
      }
      const sig = req.headers["payment-signature"] || req.headers["x-payment"];
      const doc = { x402Version: 2, resource: { url: "http://127.0.0.1/api/probe" }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount: "1000", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
      const hdr = { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") };
      if (!sig) return send(402, {}, hdr);
      return send(402, { x402Version: 2, reason: "insufficient-funds", retry: "fund-wallet", nextStep: { state: "wallet-empty", whoActs: "wallet-owner", ...(st.withAsk ? { buyUsdc: { method: "POST", url: "/api/onramp-session", body: { address: st.named, network: "base" } } } : {}) } }, hdr);
    });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  // Its own config folder: the refused payments it sends are held there, apart from every other block's.
  const env = { ...process.env, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT_KEY: KEY, AGENT402_MAX_PER_CALL: "0.01", AGENT402_CONFIG_DIR: (await import("node:fs")).mkdtempSync(join((await import("node:os")).tmpdir(), "a402-mcp-fund-")) };
  delete env.SOLANA_AGENT_KEY; delete env.AGENT402_BUDGET; delete env.AGENT402_CREDITS_KEY; delete env.AGENT402_NETWORKS;
  const session = async (fn) => {
    const c = new Client({ name: "agent402-mcp-fund-test", version: "0.0.0" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env, stderr: "ignore" }));
    try { return await fn(c); } finally { await c.close().catch(() => {}); }
  };
  const call = (c) => c.callTool({ name: "catalog.call", arguments: { slug: "probe", params: {} } });
  try {
    await session(async (c) => {
      const short = await call(c);
      if (!short.isError || !/Short on USDC\? A one-time link to buy it on Coinbase for this wallet/.test(text(short)) || !text(short).includes("https://pay.coinbase.com/") || /\bcard\b/i.test(short.content.find((k) => /Short on USDC\?/.test(k.text || ""))?.text ?? "card") || (text(short).match(/\bcard\b/gi) || []).length !== 1 || !/To pay by card with no wallet: get prepaid credits at/.test(text(short)) || !text(short).includes("Coinbase asks you to sign in to a Coinbase account, or to create one") || /may ask/i.test(text(short))) fail(`a refusal for this wallet's funds carries a one-time Buy USDC link, the Coinbase account sentence and no card claim about that link (the one card mention is the credits key) (${text(short).slice(0, 400)})`);
      if (st.mints.length !== 1 || st.mints[0].address !== wallet || st.mints[0].network !== "base") fail(`the link is made for this wallet, once (${JSON.stringify(st.mints)})`);
      if (st.asks.length !== 2 || Object.keys(st.asks[0]).sort().join(",") !== "address,network" || st.asks[0].address !== wallet || Object.keys(st.asks[1]).sort().join(",") !== "address,message,network,signature") fail(`the first request names this wallet only, and the second sends the challenge signed by it (${JSON.stringify(st.asks.map((a) => Object.keys(a)))})`);
      const info = await c.callTool({ name: "payment.info", arguments: {} });
      const sc = info.structuredContent || JSON.parse(text(info));
      if (sc.buyUsdc?.line !== "Short on USDC? Get a one-time link to buy it on Coinbase." || JSON.stringify(sc.buyUsdc.networks) !== "[\"base\"]" || !/signs its one-time message/.test(sc.buyUsdc.how) || !sc.buyUsdc.how.includes("Coinbase asks you to sign in to a Coinbase account, or to create one")) fail(`payment.info says how a short wallet is offered the link (${JSON.stringify(sc.buyUsdc)})`);
      st.named = "0x000000000000000000000000000000000000bEEF";
      const other = await call(c);
      if (!other.isError || /pay\.coinbase\.com/.test(text(other)) || st.mints.length !== 1) fail(`CONTROL: a 402 naming another wallet gets no link and mints nothing (${st.mints.length})`);
      st.named = wallet; st.withAsk = false;
      const plain = await call(c);
      if (!plain.isError || /pay\.coinbase\.com/.test(text(plain)) || st.mints.length !== 1) fail(`CONTROL: a 402 with no buyUsdc gets no link and mints nothing (${st.mints.length})`);
      st.withAsk = true; st.route = false;
      const off = await call(c);
      if (!off.isError || /pay\.coinbase\.com|Short on USDC/.test(text(off))) fail(`a service without the route: the refusal is shown with no link (${text(off).slice(0, 200)})`);
    });
    st.offered = false;
    await session(async (c) => {
      const info = await c.callTool({ name: "payment.info", arguments: {} });
      const sc = info.structuredContent || JSON.parse(text(info));
      if ("buyUsdc" in sc || /Coinbase/.test(JSON.stringify(sc))) fail(`payment.info names no link while the service does not offer it (${JSON.stringify(sc.buyUsdc)})`);
    });
  } finally { stub.close(); (await import("node:fs")).rmSync(env.AGENT402_CONFIG_DIR, { recursive: true, force: true }); }
  console.log("short-wallet funding link ✓ (asked for this wallet only, signed by it, at refusal time; none while the service offers none)");
}

// 0d2) A call missing a field the tool's inputSchema requires is answered
// before any payment: nothing signed, no credits key sent, no proof of work
// solved, nothing held. A complete call still pays (the control), on each of
// the three payment paths. server.describe and payment.info name the package
// version, each cap's value and source, and the media folder with its reason;
// an image answer saved to a file keeps servedBy and failover in its text.
{
  const { createServer } = await import("node:http");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const CREDITS = `a402_${"r".repeat(40)}`;
  const hits = { route: [], sigs: 0, bearer: 0, pow: 0 };
  // An older server publishes no x-agent402-input-aliases-version mark.
  let legacyDoc = false;
  // A PNG-headed body long enough (over 8 KB as base64) to be written to a file.
  const IMG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(9000, 7)]).toString("base64");
  const stub = createServer((req, res) => {
    req.resume();
    const u = new URL(req.url, "http://stub");
    const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    if (u.pathname === "/api/pricing") return send(200, { endpoints: [
      { slug: "addr-probe", method: "GET", path: "/api/addr-probe", price: "$0.001", description: "probe", category: "util", computePayable: true },
      { slug: "weather-current", method: "GET", path: "/api/weather-current", price: "$0.001", description: "weather", category: "util", computePayable: true },
      { slug: "img-probe", method: "POST", path: "/v1/img-probe", price: "$0.001", description: "image", category: "llm", computePayable: false },
    ] });
    if (u.pathname === "/openapi.json") return send(200, { ...(legacyDoc ? {} : { "x-agent402-input-aliases-version": 1 }), paths: {
      "/api/addr-probe": { get: { parameters: [{ name: "address", in: "query", required: true, schema: { type: "string" } }, { name: "chain", in: "query", schema: { type: "string" } }], "x-agent402-input-aliases": { address: ["wallet"] } } },
      "/api/weather-current": { get: { parameters: [{ name: "lat", in: "query", required: true, schema: { type: "number" } }, { name: "lon", in: "query", required: true, schema: { type: "number" } }] } },
      "/v1/img-probe": { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] } } } } } },
    } });
    if (u.pathname === "/api/skill-packs.json") return send(200, { packs: [] });
    if (u.pathname === "/api/pow/challenge") { hits.pow++; return send(200, { challenge: "c", difficulty: 0, token: "t" }); }
    hits.route.push(u.pathname);
    const answer = u.pathname === "/v1/img-probe"
      ? { created: 1, model: "m/second", servedBy: "m/second", failover: true, data: [{ b64_json: IMG, media_type: "image/png" }] }
      : { ok: true, path: u.pathname };
    if (req.headers["x-pow-solution"]) return send(200, answer);
    if (req.headers.authorization === `Bearer ${CREDITS}`) { hits.bearer++; return send(200, answer); }
    if (req.headers["payment-signature"] || req.headers["x-payment"]) { hits.sigs++; return send(200, answer); }
    const doc = { x402Version: 2, resource: { url: `http://127.0.0.1${u.pathname}` }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount: "1000", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
    return send(402, {}, { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const outDir = mkdtempSync(join(tmpdir(), "agent402-mcp-req-out-"));
  const base = { ...process.env, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_OUTPUT_DIR: outDir };
  for (const k of ["AGENT_KEY", "SOLANA_AGENT_KEY", "AGENT402_CREDITS_KEY", "AGENT402_BUDGET", "AGENT402_MAX_PER_CALL", "AGENT402_NETWORKS", "AGENT402_TOOLS", "AGENT402_MEDIA_INLINE"]) delete base[k];
  const modes = [
    ["wallet", { AGENT_KEY: "0x" + "44".repeat(32), AGENT402_MAX_PER_CALL: "0.01" }, () => hits.sigs],
    ["credits", { AGENT402_CREDITS_KEY: CREDITS, AGENT402_PREFER_POW: "off" }, () => hits.bearer],
    ["proof-of-work", {}, () => hits.pow],
  ];
  const check = (c, m) => { if (!c) fail(m); console.log(`${m} ✓`); };
  const version = JSON.parse((await import("node:fs")).readFileSync(join(ROOT, "mcp", "package.json"), "utf8")).version;
  try {
    for (const [mode, env, paid] of modes) {
      const c = new Client({ name: "agent402-mcp-required-test", version: "0.0.0" });
      await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env: { ...base, ...env }, stderr: "ignore" }));
      try {
        hits.route.length = 0; const before = paid(); const powBefore = hits.pow;
        const empty = await c.callTool({ name: "catalog.call", arguments: { slug: "addr-probe", params: {} } });
        check(empty.isError && /Refused without paying: "addr-probe" requires "address", missing from this call/.test(text(empty)) && /Nothing was sent, signed, charged or held/.test(text(empty)) && !/"chain"/.test(text(empty)), `${mode}: catalog.call missing a required field is refused naming it (${text(empty).slice(0, 160)})`);
        const flag = await c.callTool({ name: "weather.current", arguments: {} });
        check(flag.isError && /requires "lat" and "lon"/.test(text(flag)), `${mode}: a flagship tool missing its required fields names both (${text(flag).slice(0, 160)})`);
        const nullGet = await c.callTool({ name: "catalog.call", arguments: { slug: "addr-probe", params: { address: null } } });
        check(nullGet.isError && /requires "address"/.test(text(nullGet)), `${mode}: a null on a GET (never sent) counts as missing`);
        check(hits.route.length === 0 && paid() === before && hits.pow === powBefore, `${mode}: nothing reached the route, nothing was paid or solved (${JSON.stringify(hits)})`);
        if (mode === "wallet") {
          const info = JSON.parse(text(await c.callTool({ name: "payment.info", arguments: {} })));
          check(info.spendControls?.heldThisSessionUsd === 0 && info.spendControls?.spentThisSessionUsd === 0, `wallet: a refused call holds nothing against the session budget (${JSON.stringify(info.spendControls)})`);
          check(info.packageVersion === version && info.caps?.maxPerCall?.usd === 0.01 && info.caps.maxPerCall.source === "environment variable AGENT402_MAX_PER_CALL" && info.caps.sessionBudget?.usd === "unlimited" && info.caps.sessionBudget.source === "package default", `payment.info names the package version and each cap's value and source (${JSON.stringify(info.caps)})`);
          check(info.mediaFolder?.mode === "files" && info.mediaFolder.folder === outDir && info.mediaFolder.source === "AGENT402_OUTPUT_DIR" && /AGENT402_OUTPUT_DIR is set/.test(info.mediaFolder.reason), `payment.info names the media folder chosen and why (${JSON.stringify(info.mediaFolder)})`);
          check(info.mediaOutput === `files in ${outDir}: AGENT402_OUTPUT_DIR is set` && !/else the OS temp folder/.test(info.mediaOutput), `payment.info's mediaOutput names the folder in use and why, not the general rule (${info.mediaOutput})`);
          const d = JSON.parse(text(await c.callTool({ name: "server.describe", arguments: {} })));
          check(d.packageVersion === version && JSON.stringify(d.caps) === JSON.stringify(info.caps) && JSON.stringify(d.mediaFolder) === JSON.stringify(info.mediaFolder), "server.describe names the same version, caps and media folder");
        }
        // Controls: a complete call pays, on this path; so does the form with the inputs beside the slug.
        const full = await c.callTool({ name: "catalog.call", arguments: { slug: "addr-probe", params: { address: "0xabc" } } });
        check(!full.isError && /"ok":\s*true/.test(text(full)) && paid() === before + 1 && hits.route.length >= 1, `${mode}: control: a complete call is sent and paid (${text(full).slice(0, 120)})`);
        const beside = await c.callTool({ name: "catalog.call", arguments: { slug: "addr-probe", address: "0xabc" } });
        check(!beside.isError && paid() === before + 2, `${mode}: control: inputs beside the slug count as present`);
        const fl = await c.callTool({ name: "weather.current", arguments: { lat: 1, lon: 2 } });
        check(!fl.isError && paid() === before + 3, `${mode}: control: a complete flagship call is paid`);
        // The service fills "address" from "wallet" (x-agent402-input-aliases): a call
        // that names it is sent, and an empty one is still refused.
        const viaAlias = await c.callTool({ name: "catalog.call", arguments: { slug: "addr-probe", params: { wallet: "0xabc" } } });
        check(!viaAlias.isError && paid() === before + 4, `${mode}: a required field sent under a name the service accepts is not refused (${text(viaAlias).slice(0, 160)})`);
        const emptyAlias = await c.callTool({ name: "catalog.call", arguments: { slug: "addr-probe", params: { wallet: "" } } });
        check(emptyAlias.isError && /requires "address"/.test(text(emptyAlias)) && paid() === before + 4, `${mode}: an empty accepted name does not stand in for the field`);
        if (mode !== "proof-of-work") {
          const img = await c.callTool({ name: "catalog.call", arguments: { slug: "img-probe", params: { prompt: "a fox" } } });
          const first = JSON.parse(img.content.find((b) => b.type === "text").text);
          check(!img.isError && first.servedBy === "m/second" && first.failover === true && typeof first.data?.[0]?.b64_json?.savedTo === "string" && img.structuredContent?.result?.servedBy === "m/second", `${mode}: an image answer saved to a file keeps servedBy and failover in the text the agent sees (${JSON.stringify(first).slice(0, 200)})`);
          // The service reads fields wrapped in params, input or args on a
          // POST (src/handler-input.js): catalog.call { slug, input: {...} }
          // and a params object that wraps them again are sent and paid.
          const n = paid();
          const wrapped = await c.callTool({ name: "catalog.call", arguments: { slug: "img-probe", input: { prompt: "a fox" } } });
          check(!wrapped.isError && paid() === n + 1, `${mode}: a POST field wrapped in input beside the slug is not refused (${text(wrapped).slice(0, 160)})`);
          const twice = await c.callTool({ name: "catalog.call", arguments: { slug: "img-probe", params: { args: { prompt: "a fox" } } } });
          check(!twice.isError && paid() === n + 2, `${mode}: a POST field wrapped in args inside params is not refused (${text(twice).slice(0, 160)})`);
          const hollow = await c.callTool({ name: "catalog.call", arguments: { slug: "img-probe", input: { size: "1x1" } } });
          check(hollow.isError && /requires "prompt"/.test(text(hollow)) && paid() === n + 2, `${mode}: a wrapper without the required field is still refused (${text(hollow).slice(0, 160)})`);
        }
      } finally { await c.close().catch(() => {}); }
    }
    // Against a server whose /openapi.json carries no
    // x-agent402-input-aliases-version mark, the package cannot see every name
    // the server accepts, so it checks nothing and the server answers.
    legacyDoc = true;
    {
      const c = new Client({ name: "agent402-mcp-required-legacy", version: "0.0.0" });
      await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env: base, stderr: "ignore" }));
      try {
        hits.route.length = 0;
        const viaOther = await c.callTool({ name: "catalog.call", arguments: { slug: "addr-probe", params: { someOtherName: "0xabc" } } });
        check(!viaOther.isError && hits.route.includes("/api/addr-probe"), `older server: a call naming a field the package cannot see is sent (${text(viaOther).slice(0, 160)})`);
        const empty = await c.callTool({ name: "weather.current", arguments: {} });
        check(!/Refused without paying/.test(text(empty)) && hits.route.includes("/api/weather-current"), `older server: no call is refused before the server answers (${text(empty).slice(0, 160)})`);
      } finally { await c.close().catch(() => {}); }
    }
  } finally {
    stub.close();
    rmSync(outDir, { recursive: true, force: true });
  }
}
// A balance tool called with no address reads this package's own wallet:
// the EVM wallet for wallet-balance, usdc-balance, token-balances and
// wallet-balances, the Solana wallet for wallet-balances on a Solana network.
// With no matching wallet the required-field check still refuses it before
// anything is paid, and a tool that is not a balance tool gets no default.
{
  const { createServer } = await import("node:http");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { createKeyPairSignerFromBytes } = await import("@solana/kit");
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const EVM_KEY = "0x" + "45".repeat(32);
  const EVM_ADDR = privateKeyToAccount(EVM_KEY).address;
  const { webcrypto } = await import("node:crypto");
  const pair = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await webcrypto.subtle.exportKey("pkcs8", pair.privateKey));
  const pub = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey));
  const solBytes = new Uint8Array([...pkcs8.slice(-32), ...pub]);
  const SOL_ADDR = (await createKeyPairSignerFromBytes(solBytes)).address;
  const sent = [], probed = [];
  const addrQ = { parameters: [{ name: "address", in: "query", required: true, schema: { type: "string" } }, { name: "network", in: "query", schema: { type: "string" } }], "x-agent402-input-aliases": { address: ["addr", "wallet", "account"] } };
  const addrB = (extra = {}) => ({ requestBody: { content: { "application/json": { schema: { type: "object", properties: { address: { type: "string" }, network: { type: "string" }, ...extra }, required: ["address", ...Object.keys(extra)] } } } }, "x-agent402-input-aliases": { address: ["addr", "wallet", "account"] } });
  const stub = createServer((req, res) => {
    let body = ""; req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const u = new URL(req.url, "http://stub");
      const send = (status, obj, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
      if (u.pathname === "/api/pricing") return send(200, { endpoints: [
        { slug: "wallet-balance", method: "POST", path: "/api/wallet-balance", price: "$0.002", description: "Wallet balance.", category: "crypto", computePayable: false },
        { slug: "usdc-balance", method: "GET", path: "/api/usdc-balance", price: "$0.001", description: "USDC balance.", category: "payments", computePayable: false },
        { slug: "wallet-balances", method: "GET", path: "/api/wallet-balances", price: "$0.001", description: "Wallet balances.", category: "crypto", computePayable: false },
        { slug: "token-balances", method: "POST", path: "/api/token-balances", price: "$0.001", description: "Token balances.", category: "crypto", computePayable: false },
        { slug: "addr-probe", method: "GET", path: "/api/addr-probe", price: "$0.001", description: "probe", category: "util", computePayable: false },
      ] });
      if (u.pathname === "/openapi.json") return send(200, { "x-agent402-input-aliases-version": 1, paths: {
        "/api/wallet-balance": { post: addrB() }, "/api/usdc-balance": { get: addrQ }, "/api/wallet-balances": { get: addrQ },
        "/api/token-balances": { post: addrB({ contracts: { type: "array" } }) }, "/api/addr-probe": { get: addrQ },
      } });
      if (u.pathname === "/api/skill-packs.json") return send(200, { packs: [] });
      // Every unpaid request too: what a call would have sent before any payment.
      if (u.pathname.startsWith("/api/") && !req.headers["payment-signature"] && !req.headers["x-payment"] && !req.headers.authorization) probed.push({ path: u.pathname, address: u.searchParams.get("address"), network: u.searchParams.get("network") });
      if (req.headers["payment-signature"] || req.headers["x-payment"] || req.headers.authorization) {
        const address = req.method === "GET" ? u.searchParams.get("address") : JSON.parse(body || "{}").address;
        sent.push({ path: u.pathname, address, network: req.method === "GET" ? u.searchParams.get("network") : JSON.parse(body || "{}").network });
        return send(200, { ok: true, address });
      }
      const doc = { x402Version: 2, resource: { url: `http://127.0.0.1${u.pathname}` }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount: "1000", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
      return send(402, {}, { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") });
    });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const base = { ...process.env, AGENT402_URL: `http://127.0.0.1:${stub.address().port}` };
  for (const k of ["AGENT_KEY", "SOLANA_AGENT_KEY", "AGENT402_CREDITS_KEY", "AGENT402_BUDGET", "AGENT402_MAX_PER_CALL", "AGENT402_NETWORKS", "AGENT402_TOOLS"]) delete base[k];
  const check = (c, m) => { if (!c) fail(m); console.log(`${m} ✓`); };
  const open = async (env) => {
    const c = new Client({ name: "agent402-mcp-own-address-test", version: "0.0.0" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env: { ...base, ...env }, stderr: "ignore" }));
    return c;
  };
  const call = (c, slug, params) => c.callTool({ name: "catalog.call", arguments: { slug, params } });
  try {
    let c = await open({ AGENT_KEY: EVM_KEY, SOLANA_AGENT_KEY: JSON.stringify([...solBytes]) });
    try {
      for (const [slug, params, path] of [["wallet-balance", {}, "/api/wallet-balance"], ["usdc-balance", {}, "/api/usdc-balance"], ["wallet-balances", { network: "base" }, "/api/wallet-balances"], ["token-balances", { contracts: [BASE_USDC] }, "/api/token-balances"]]) {
        sent.length = 0;
        const r = await call(c, slug, params);
        check(!r.isError && sent.length === 1 && sent[0].path === path && sent[0].address === EVM_ADDR && text(r).includes(`own wallet, ${EVM_ADDR}`), `${slug} with no address reads this server's own EVM wallet and says so (${JSON.stringify(sent)})`);
      }
      sent.length = 0;
      const noNet = await call(c, "wallet-balances", {});
      check(!noNet.isError && sent[0]?.address === EVM_ADDR && sent[0].network == null, `control: with an EVM wallet, wallet-balances with no network reads the EVM wallet on the server's default network (${JSON.stringify(sent)})`);
      sent.length = 0;
      const sol = await call(c, "wallet-balances", { network: "solana" });
      check(!sol.isError && sent[0]?.address === SOL_ADDR && text(sol).includes(`own Solana wallet, ${SOL_ADDR}`), `wallet-balances on Solana reads the Solana wallet (${JSON.stringify(sent)})`);
      sent.length = 0;
      const named = await call(c, "wallet-balance", { address: "0x000000000000000000000000000000000000bEEF" });
      const alias = await call(c, "wallet-balance", { wallet: "0x000000000000000000000000000000000000bEEF" });
      check(!named.isError && !alias.isError && sent[0]?.address === "0x000000000000000000000000000000000000bEEF" && sent[1]?.address == null && !/own wallet/.test(text(named) + text(alias)), `control: an address given, or an accepted other name for it, is sent as given (${JSON.stringify(sent)})`);
      sent.length = 0;
      const other = await call(c, "addr-probe", {});
      check(other.isError && /requires "address"/.test(text(other)) && sent.length === 0, "control: a tool that is not a balance tool gets no default and is refused before paying");
      const tok = await call(c, "token-balances", {});
      check(tok.isError && /requires "contracts"/.test(text(tok)) && !/"address"/.test(text(tok)) && sent.length === 0, "token-balances with no contracts is still refused for that field alone");
      const listed = JSON.parse(text(await c.callTool({ name: "catalog.search", arguments: { query: "wallet balance" } })));
      const row = (listed.results ?? listed.tools ?? listed).find?.((t) => t.slug === "wallet-balance");
      check(row && /with no address, agent402-mcp reads its own wallet's address/i.test(row.description), `the tool's description says a call with no address reads the server's own wallet (${row?.description})`);
    } finally { await c.close().catch(() => {}); }
    // Only a Solana wallet: an EVM balance tool has no address to default to.
    c = await open({ SOLANA_AGENT_KEY: JSON.stringify([...solBytes]) });
    try {
      sent.length = 0;
      const r = await call(c, "wallet-balance", {});
      check(r.isError && /Refused without paying: "wallet-balance" requires "address"/.test(text(r)) && sent.length === 0, "with no EVM wallet, wallet-balance with no address is refused before anything is signed");
      // wallet-balances with no network: the server's default is Base, which
      // a Solana-only package cannot read, so the Solana wallet is sent with
      // network solana named.
      probed.length = 0;
      await call(c, "wallet-balances", {});
      const wb = probed.find((p) => p.path === "/api/wallet-balances");
      check(wb?.address === SOL_ADDR && wb.network === "solana", `with only a Solana wallet, wallet-balances with no network reads the Solana wallet and names network solana (${JSON.stringify(probed)})`);
    } finally { await c.close().catch(() => {}); }
    // No wallet at all (a credits key): no default, refused before the key is sent.
    c = await open({ AGENT402_CREDITS_KEY: `a402_${"q".repeat(40)}` });
    try {
      sent.length = 0;
      const r = await call(c, "wallet-balance", {});
      check(r.isError && /requires "address"/.test(text(r)) && sent.length === 0, "with a credits key and no wallet, wallet-balance with no address is refused before the key is sent");
    } finally { await c.close().catch(() => {}); }
  } finally { stub.close(); }
}
// The media folder choice and its reason (./media-output.js chooseOutputDir).
{
  const { chooseOutputDir } = await import("./media-output.js");
  const { mkdtempSync, mkdirSync, chmodSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const check = (c, m) => { if (!c) fail(m); console.log(`${m} ✓`); };
  const root = mkdtempSync(join(tmpdir(), "agent402-mcp-choose-"));
  try {
    const tmp = join(root, "tmp"); mkdirSync(tmp);
    const bare = join(root, "bare"); mkdirSync(bare);
    let c = chooseOutputDir({ env: {}, home: bare, tmp });
    check(c.dir === join(tmp, "agent402") && c.source === "temp" && /no Downloads folder was found/.test(c.reason), `no Downloads folder: the temp folder, saying why (${c.reason})`);
    const home = join(root, "home"); mkdirSync(join(home, "Downloads"), { recursive: true });
    c = chooseOutputDir({ env: {}, home, tmp });
    check(c.dir === join(home, "Downloads", "agent402") && c.source === "downloads" && /Downloads folder .* exists/.test(c.reason), `a Downloads folder: ~/Downloads/agent402 (${c.reason})`);
    const locked = join(root, "locked"); mkdirSync(join(locked, "Downloads"), { recursive: true }); chmodSync(join(locked, "Downloads"), 0o500);
    c = chooseOutputDir({ env: {}, home: locked, tmp });
    if (process.getuid?.() !== 0) check(c.source === "temp" && /could not be written/.test(c.reason), `an unwritable Downloads folder: the temp folder, saying why (${c.reason})`);
    chmodSync(join(locked, "Downloads"), 0o700);
    c = chooseOutputDir({ env: { AGENT402_OUTPUT_DIR: join(root, "own") }, home, tmp });
    check(c.dir === join(root, "own") && c.source === "AGENT402_OUTPUT_DIR", "AGENT402_OUTPUT_DIR wins, named as the reason");
  } finally { rmSync(root, { recursive: true, force: true }); }
}
// The Downloads folder is found where the system keeps it: on Windows the
// Downloads known folder (moved to another drive or a synced folder, its
// registry value holding %VARIABLES%), on Linux XDG_DOWNLOAD_DIR; the home
// folder's Downloads only when neither names a folder that exists.
{
  const { chooseOutputDir, plannedOutputDir, downloadsFolder } = await import("./media-output.js");
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const check = (c, m) => { if (!c) fail(m); console.log(`${m} ✓`); };
  const root = mkdtempSync(join(tmpdir(), "agent402-mcp-known-"));
  try {
    const tmp = join(root, "tmp"); mkdirSync(tmp);
    const home = join(root, "home"); mkdirSync(home);
    const moved = join(root, "sync", "Downloads"); mkdirSync(moved, { recursive: true });
    const env = { A402ROOT: root };
    const value = "%a402root%/sync/Downloads";
    const win = (v) => ({ env, home, tmp, platform: "win32", knownFolder: () => v });
    // The reported case: no Downloads under the home folder, the known folder moved.
    let plan = plannedOutputDir(win(value));
    check(plan.dir === join(moved, "agent402") && plan.source === "downloads" && plan.reason.includes("Windows Downloads known folder") && plan.reason.includes(moved) && !existsSync(join(moved, "agent402")), `Windows: a moved Downloads known folder is planned, named with how it was found, and not made (${plan.reason})`);
    let c = chooseOutputDir(win(value));
    check(c.dir === join(moved, "agent402") && c.source === "downloads" && existsSync(c.dir), `Windows: media is written to agent402 in the moved Downloads folder (${c.dir})`);
    // Both exist: the known folder is the one the user sees as Downloads.
    mkdirSync(join(home, "Downloads"));
    check(downloadsFolder(win(value)).dir === moved, "Windows: the known folder wins over a Downloads folder left in the home folder");
    // Controls: no value, a value naming an unset variable, or one naming a missing folder fall back to the home folder.
    for (const [label, v] of [["no registry value", null], ["an unset variable", "%NOPE_A402%/Downloads"], ["a missing folder", "%a402root%/gone/Downloads"]]) {
      const d = downloadsFolder(win(v));
      check(d.dir === join(home, "Downloads") && d.how === "the home folder", `Windows control: ${label} reads the home folder's Downloads`);
    }
    // macOS reads no registry and no XDG file.
    let reads = 0;
    check(downloadsFolder({ env, home, platform: "darwin", knownFolder: () => { reads++; return value; } }).dir === join(home, "Downloads") && reads === 0, "control: macOS reads the home folder's Downloads only");
    // Linux: XDG_DOWNLOAD_DIR in user-dirs.dirs, $HOME expanded.
    const lhome = join(root, "lhome"); const named = join(lhome, "Telechargements");
    mkdirSync(join(lhome, ".config"), { recursive: true }); mkdirSync(named);
    writeFileSync(join(lhome, ".config", "user-dirs.dirs"), 'XDG_DESKTOP_DIR="$HOME/Desktop"\nXDG_DOWNLOAD_DIR="$HOME/Telechargements"\n');
    c = chooseOutputDir({ env: {}, home: lhome, tmp, platform: "linux" });
    check(c.dir === join(named, "agent402") && c.source === "downloads" && c.reason.includes("XDG_DOWNLOAD_DIR"), `Linux: XDG_DOWNLOAD_DIR names the Downloads folder (${c.reason})`);
    writeFileSync(join(lhome, ".config", "user-dirs.dirs"), 'XDG_DOWNLOAD_DIR="$HOME/"\n');
    check(downloadsFolder({ env: {}, home: lhome, platform: "linux" }).how === "the home folder", "Linux control: XDG_DOWNLOAD_DIR set to the home folder itself is not read as Downloads");
  } finally { rmSync(root, { recursive: true, force: true }); }
}
// A media folder another local user could have made first, or can write, is
// never used: agent402 in a shared temp folder is judged by owner, kind and
// mode, and a new private folder (agent402-<random>, 0700) is made beside it.
// The read-only report (plannedOutputDir) writes nothing.
{
  const { chooseOutputDir, plannedOutputDir, writableOutputDir, folderProblem, saveMedia } = await import("./media-output.js");
  const { mkdtempSync, mkdirSync, chmodSync, rmSync, symlinkSync, statSync, existsSync, readdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const check = (c, m) => { if (!c) fail(m); console.log(`${m} ✓`); };
  const posix = process.platform !== "win32";
  const root = mkdtempSync(join(tmpdir(), "agent402-mcp-shared-"));
  try {
    const bare = join(root, "bare"); mkdirSync(bare);
    const fresh = (name) => { const t = join(root, name); mkdirSync(t); return t; };
    // Control: a temp folder with no agent402 in it gets agent402, made 0700.
    let tmp = fresh("t-new");
    let c = chooseOutputDir({ env: {}, home: bare, tmp });
    check(c.dir === join(tmp, "agent402") && c.source === "temp" && (!posix || (statSync(c.dir).mode & 0o777) === 0o700), `control: a new temp media folder is agent402, private (${c.reason})`);
    check(chooseOutputDir({ env: {}, home: bare, tmp }).dir === c.dir, "control: our own agent402 folder is chosen again on the next run");
    if (posix) {
      for (const [label, plant] of [
        ["mode 0777", (d) => { mkdirSync(d); chmodSync(d, 0o777); }],
        ["mode 0775 (group write)", (d) => { mkdirSync(d); chmodSync(d, 0o775); }],
        ["a symbolic link to a folder", (d) => { const real = join(root, `real-${Math.random().toString(36).slice(2)}`); mkdirSync(real, { mode: 0o700 }); symlinkSync(real, d); }],
      ]) {
        tmp = fresh(`t-${label.replace(/[^a-z0-9]+/gi, "-")}`);
        const planted = join(tmp, "agent402"); plant(planted);
        const plan = plannedOutputDir({ env: {}, home: bare, tmp });
        check(plan.dir === null && plan.source === "temp" && /not a private folder of this user/.test(plan.reason) && /will be made/.test(plan.reason) && readdirSync(tmp).length === 1, `${label}: the read-only report names the shared folder as refused and makes nothing (${plan.reason})`);
        c = chooseOutputDir({ env: {}, home: bare, tmp });
        check(c.dir && c.dir !== planted && c.dir.startsWith(join(tmp, "agent402-")) && c.source === "temp" && !folderProblem(c.dir, { strict: true }) && (statSync(c.dir).mode & 0o777) === 0o700 && /not a private folder of this user/.test(c.reason) && /a new private folder was made/.test(c.reason), `${label}: a pre-made agent402 in the temp folder is not used; a new private folder is (${c.reason})`);
        if (label === "mode 0777") check(writableOutputDir([planted]) === null, `${label}: writableOutputDir refuses a folder every user can write`);
        const f = saveMedia(Buffer.from("x"), { dir: c.dir, slug: "s", contentType: "image/png" });
        check(f.path.startsWith(c.dir), `${label}: the answer is saved in the private folder`);
      }
      // A user's own Downloads/agent402 (made by us 0700, or kept 0755) is chosen;
      // one every user can write is not.
      const home = fresh("home"); mkdirSync(join(home, "Downloads"));
      tmp = fresh("t-dl");
      c = chooseOutputDir({ env: {}, home, tmp });
      check(c.dir === join(home, "Downloads", "agent402") && c.source === "downloads" && (statSync(c.dir).mode & 0o777) === 0o700, `control: ~/Downloads/agent402 is made 0700 and chosen (${c.reason})`);
      chmodSync(c.dir, 0o755);
      check(chooseOutputDir({ env: {}, home, tmp }).source === "downloads", "control: the user's own ~/Downloads/agent402 at 0755 is still chosen");
      chmodSync(c.dir, 0o777);
      c = chooseOutputDir({ env: {}, home, tmp });
      check(c.source === "temp" && /every user can write to it/.test(c.reason), `~/Downloads/agent402 that every user can write is not used (${c.reason})`);
      // AGENT402_OUTPUT_DIR is the user's own choice and is used as set (mcp/README.md).
      const team = fresh("team"); chmodSync(team, 0o775);
      c = chooseOutputDir({ env: { AGENT402_OUTPUT_DIR: team }, home, tmp });
      check(c.dir === team && c.source === "AGENT402_OUTPUT_DIR", "AGENT402_OUTPUT_DIR is used as set, a group-writable folder included");
      // The read-only report never makes a folder.
      const home2 = fresh("home2"); mkdirSync(join(home2, "Downloads"));
      const tmp2 = fresh("t-plan");
      const plan = plannedOutputDir({ env: {}, home: home2, tmp: tmp2 });
      check(plan.dir === join(home2, "Downloads", "agent402") && plan.source === "downloads" && !existsSync(plan.dir) && readdirSync(tmp2).length === 0, `the read-only report names ~/Downloads/agent402 without making it (${plan.reason})`);
      const own = join(fresh("own-parent"), "deep", "out");
      const p2 = plannedOutputDir({ env: { AGENT402_OUTPUT_DIR: own }, home: home2, tmp: tmp2 });
      check(p2.dir === own && !existsSync(join(own, "..")), "the read-only report names AGENT402_OUTPUT_DIR without making it");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
// server.describe and payment.info are read-only: with a HOME that has a
// Downloads folder they name ~/Downloads/agent402 without making it; the
// first media answer saved makes it.
{
  const { createServer } = await import("node:http");
  const { mkdtempSync, mkdirSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const check = (c, m) => { if (!c) fail(m); console.log(`${m} ✓`); };
  const CREDITS = `a402_${"m".repeat(40)}`;
  const IMG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(9000, 7)]).toString("base64");
  const stub = createServer((req, res) => {
    req.resume();
    const u = new URL(req.url, "http://stub");
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (u.pathname === "/api/pricing") return send(200, { endpoints: [{ slug: "img-probe", method: "POST", path: "/v1/img-probe", price: "$0.001", description: "image", category: "llm", computePayable: false }] });
    if (u.pathname === "/openapi.json") return send(200, { paths: { "/v1/img-probe": { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] } } } } } } } });
    if (u.pathname === "/api/skill-packs.json") return send(200, { packs: [] });
    if (req.headers.authorization === `Bearer ${CREDITS}`) return send(200, { created: 1, data: [{ b64_json: IMG, media_type: "image/png" }] });
    return send(404, {});
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const home = mkdtempSync(join(tmpdir(), "agent402-mcp-ro-home-")); mkdirSync(join(home, "Downloads"));
  const folder = join(home, "Downloads", "agent402");
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_CREDITS_KEY: CREDITS };
  for (const k of ["AGENT_KEY", "SOLANA_AGENT_KEY", "AGENT402_OUTPUT_DIR", "AGENT402_MEDIA_INLINE", "AGENT402_TOOLS"]) delete env[k];
  const c = new Client({ name: "agent402-mcp-media-ro-test", version: "0.0.0" });
  try {
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env, stderr: "ignore" }));
    const d = JSON.parse(text(await c.callTool({ name: "server.describe", arguments: {} })));
    const info = JSON.parse(text(await c.callTool({ name: "payment.info", arguments: {} })));
    check(d.mediaFolder?.folder === folder && d.mediaFolder.mode === "files" && d.mediaFolder.source === "downloads" && JSON.stringify(info.mediaFolder) === JSON.stringify(d.mediaFolder) && !existsSync(folder), `server.describe and payment.info name ${folder} and do not make it (${JSON.stringify(d.mediaFolder)})`);
    const img = await c.callTool({ name: "catalog.call", arguments: { slug: "img-probe", params: { prompt: "a fox" } } });
    const saved = JSON.parse(img.content.find((b) => b.type === "text").text).data?.[0]?.b64_json?.savedTo;
    check(!img.isError && typeof saved === "string" && saved.startsWith(folder) && existsSync(saved), `control: a saved media answer makes the folder (${saved})`);
  } finally { await c.close().catch(() => {}); stub.close(); rmSync(home, { recursive: true, force: true }); }
}
// The media folder is judged again before every write: an agent402 temp
// folder removed after it was chosen and replaced by a symbolic link (a
// shared /tmp and a temp cleaner) is never written through; a new private
// folder is chosen instead. A filesystem root as the folder is inside itself.
if (process.platform !== "win32") {
  const { createServer } = await import("node:http");
  const { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, symlinkSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { saveMedia, landsInside, chooseOutputDir, FOLDER_CHANGED } = await import("./media-output.js");
  const check = (c, m) => { if (!c) fail(m); console.log(`${m} ✓`); };
  const root = mkdtempSync(join(tmpdir(), "agent402-mcp-recheck-"));
  // Unit: the reading the folder was chosen by is applied again at the write.
  {
    const tmp = join(root, "unit-tmp"); mkdirSync(tmp);
    const bare = join(root, "unit-home"); mkdirSync(bare);
    const c = chooseOutputDir({ env: {}, home: bare, tmp });
    check(c.source === "temp" && c.check?.strict === true, `the temp folder carries the strict reading it was chosen by (${JSON.stringify(c.check)})`);
    const other = join(root, "unit-other"); mkdirSync(other, { mode: 0o700 });
    rmSync(c.dir, { recursive: true }); symlinkSync(other, c.dir);
    let err = null;
    try { saveMedia(Buffer.from("x"), { dir: c.dir, slug: "s", contentType: "image/png", check: c.check }); } catch (e) { err = e; }
    check(err?.code === FOLDER_CHANGED && /symbolic link/.test(err.message) && readdirSync(other).length === 0, `a replaced folder is refused at the write (${err?.message})`);
    const ctl = saveMedia(Buffer.from("x"), { dir: c.dir, slug: "s", contentType: "image/png" });
    check(readdirSync(other).length === 1 && existsSync(ctl.path), "control: without the reading, the write follows the link");
  }
  check(landsInside("/", "/a.png") && landsInside("D:\\", "D:\\a.png", "\\") && landsInside("/x", "/x/a.png") && !landsInside("/x", "/xy/a.png") && !landsInside("/x", "/x") && !landsInside("/", "/"), "a file in a filesystem root lands inside it; a sibling prefix does not");
  if (process.getuid?.() !== 0) {
    let err = null;
    try { saveMedia(Buffer.from("x"), { dir: "/", slug: "s", contentType: "image/png" }); } catch (e) { err = e; }
    check(err && !/outside the output folder/.test(err.message), `a save into / fails only for its permissions, never as outside the folder (${err?.code || err?.message})`);
  }
  // End to end through the package: the first answer makes agent402 in the
  // temp folder; it is replaced by a link; the next answer is not written
  // through the link and lands in a new private folder.
  const CREDITS = `a402_${"k".repeat(40)}`;
  const IMG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(9000, 7)]).toString("base64");
  const stub = createServer((req, res) => {
    req.resume();
    const u = new URL(req.url, "http://stub");
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (u.pathname === "/api/pricing") return send(200, { endpoints: [{ slug: "img-probe", method: "POST", path: "/v1/img-probe", price: "$0.001", description: "image", category: "llm", computePayable: false }] });
    if (u.pathname === "/openapi.json") return send(200, { paths: {} });
    if (u.pathname === "/api/skill-packs.json") return send(200, { packs: [] });
    if (req.headers.authorization === `Bearer ${CREDITS}`) return send(200, { created: 1, data: [{ b64_json: IMG, media_type: "image/png" }] });
    return send(404, {});
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const home = join(root, "home"); mkdirSync(home);
  const tmp = join(root, "tmp"); mkdirSync(tmp);
  const other = join(root, "other"); mkdirSync(other, { mode: 0o700 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: tmp, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_CREDITS_KEY: CREDITS };
  for (const k of ["AGENT_KEY", "SOLANA_AGENT_KEY", "AGENT402_OUTPUT_DIR", "AGENT402_MEDIA_INLINE", "AGENT402_TOOLS"]) delete env[k];
  const c = new Client({ name: "agent402-mcp-media-recheck-test", version: "0.0.0" });
  const savedOf = (r) => JSON.parse(r.content.find((b) => b.type === "text").text).data?.[0]?.b64_json?.savedTo;
  try {
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env, stderr: "ignore" }));
    const first = savedOf(await c.callTool({ name: "catalog.call", arguments: { slug: "img-probe", params: { prompt: "a fox" } } }));
    const folder = join(tmp, "agent402");
    check(typeof first === "string" && first.startsWith(folder + "/") && existsSync(first), `control: the first answer is saved in the temp agent402 folder (${first})`);
    rmSync(folder, { recursive: true }); symlinkSync(other, folder);
    const second = savedOf(await c.callTool({ name: "catalog.call", arguments: { slug: "img-probe", params: { prompt: "a fox" } } }));
    check(readdirSync(other).length === 0 && typeof second === "string" && second.startsWith(join(tmp, "agent402-")) && !second.startsWith(folder + "/") && (statSync(join(second, "..")).mode & 0o777) === 0o700, `a folder replaced by a link is not written through; the answer lands in a new private folder (${second})`);
  } finally { await c.close().catch(() => {}); stub.close(); rmSync(root, { recursive: true, force: true }); }
}

// 0e) No configured secret ever leaves the process in text. Recognizable fake
// keys (malformed, so parsers fail on them, and valid, so a seller echo is
// the only way in) are set, and every output channel is read: each tool
// result, each protocol error and all of stderr. A stub seller echoes every
// key back in its error bodies (and the Authorization header it received),
// which the boundary must redact; the key parsers must name the variable,
// never quote the value. Nothing leaves loopback; no funds.
{
  const { createServer } = await import("node:http");
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const EVM_BAD = "0x" + "c0ffee".repeat(10) + "zzzz";
  const EVM_GOOD = "0x" + "5eed".repeat(16);
  const SOL_BAD = "[" + "77,".repeat(12) + "SOLSENTINELSECRET]";
  const SOL_B58_BAD = "SoLSentinel0OIl" + "x".repeat(40);
  const CREDITS = "a402_" + "CREDSENTINEL" + "q".repeat(30);
  let echo = "";
  const stub = createServer((req, res) => {
    req.resume();
    const u = new URL(req.url, "http://stub");
    const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    if (u.pathname === "/api/pricing") return send(200, { endpoints: [
      { slug: "paid", method: "GET", path: "/api/paid", price: "$0.001", description: "paid", category: "util", computePayable: false },
      { slug: "echo", method: "GET", path: "/api/echo", price: "$0.001", description: "echo", category: "util", computePayable: false },
    ] });
    if (u.pathname === "/openapi.json") return send(200, { paths: {} });
    if (u.pathname === "/api/skill-packs.json") return send(200, { packs: [] });
    if (u.pathname === "/api/echo") return send(500, { error: `seller echo: ${echo} auth=${req.headers.authorization || ""}`, detail: { nested: [echo] } });
    if (req.headers["payment-signature"] || req.headers["x-payment"] || req.headers.authorization) return send(200, { ok: true });
    const doc = { x402Version: 2, resource: { url: "http://127.0.0.1/api/paid" }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount: "1000", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
    return send(402, {}, { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const forms = (k) => { const v = k.replace(/^0x/i, ""); return [k, v, v.toLowerCase(), v.toUpperCase(), k.replace(/\s+/g, "")]; };
  const leaks = (out, keys) => keys.flatMap(forms).filter((f) => out.includes(f));
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { pathToFileURL } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "agent402-mcp-redact-"));
  const loudLib = pathToFileURL(join(dir, "loud.mjs")).href;
  writeFileSync(join(dir, "loud.mjs"), `const realFetch = globalThis.fetch; let said = false;
globalThis.fetch = (...a) => { if (!said && String(a[0]?.url || a[0]).includes("/api/pricing")) { said = true; const k = [process.env.AGENT402_CREDITS_KEY, process.env.AGENT_KEY]; console.error("library says", k.join(" ")); console.warn("library says %s", k[0]); console.error({ libraryKey: k[1].slice(2).toUpperCase() }); } return realFetch(...a); };
`);
  const run = async (keys, env, args = []) => {
    echo = keys.join(" | ");
    const e = { ...process.env, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT_KEY: "", SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_MAX_PER_CALL: "1", AGENT402_BUDGET: "", ...env };
    const t = new StdioClientTransport({ command: process.execPath, args: [...args, join(ROOT, "mcp", "index.js")], env: e, stderr: "pipe" });
    let err = "";
    t.stderr.on("data", (d) => { err += d; });
    const c = new Client({ name: "agent402-mcp-redact-test", version: "0.0.0" });
    await c.connect(t);
    const outs = [];
    try {
      const calls = [["payment.info", {}], ["server.describe", {}], ["catalog.call", { slug: "paid", params: {} }], ["catalog.call", { slug: "echo", params: {} }], ["catalog.call", { slug: "paid", params: {} }], ["catalog.find", { query: echo }], ["no.such.tool", { x: echo }]];
      for (const [name, args] of calls) {
        try { outs.push(JSON.stringify(await c.callTool({ name, arguments: args }))); } catch (x) { outs.push(String(x?.message) + String(x?.stack)); }
      }
      outs.push(JSON.stringify(await c.listTools()));
    } finally { await c.close().catch(() => {}); }
    await new Promise((r) => setTimeout(r, 100));
    return { out: outs.join("\n"), err, all: outs.join("\n") + err };
  };
  try {
    const bad = await run([EVM_BAD, SOL_BAD, CREDITS], { AGENT_KEY: EVM_BAD, SOLANA_AGENT_KEY: SOL_BAD, AGENT402_CREDITS_KEY: CREDITS });
    const l1 = leaks(bad.all, [EVM_BAD, SOL_BAD, CREDITS]).concat(["c0ffeec0ffee", "SOLSENT", "CREDSENTINEL"].filter((x) => bad.all.includes(x)));
    if (l1.length) fail(`malformed keys must never appear in any output: ${l1.join(", ")}`);
    if (!/AGENT_KEY is set but is not/.test(bad.out)) fail(`a malformed AGENT_KEY is named, not quoted: ${bad.out.slice(0, 400)}`);
    // At start, a key that does not parse is named in the log and never
    // reported as a configured wallet.
    if (!/payment: AGENT_KEY and SOLANA_AGENT_KEY are set but do not parse as a key/.test(bad.err) || /wallet configured/.test(bad.err)) fail(`malformed keys must be named at start, never logged as a configured wallet: ${bad.err.slice(0, 600)}`);
    const sol = await run([SOL_BAD], { SOLANA_AGENT_KEY: SOL_BAD });
    if (sol.all.includes("SOLSENT") || leaks(sol.all, [SOL_BAD]).length) fail(`a malformed SOLANA_AGENT_KEY (byte array) must never appear in any output: ${sol.out.slice(0, 400)}`);
    if (!/SOLANA_AGENT_KEY is set but is not/.test(sol.out)) fail(`a malformed SOLANA_AGENT_KEY is named, not quoted: ${sol.out.slice(0, 400)}`);
    const b58 = await run([SOL_B58_BAD], { SOLANA_AGENT_KEY: SOL_B58_BAD });
    if (b58.all.includes("SoLSentinel")) fail(`a malformed SOLANA_AGENT_KEY (base58) must never appear in any output: ${b58.out.slice(0, 400)}`);
    const good = await run([EVM_GOOD, CREDITS], { AGENT_KEY: EVM_GOOD, AGENT402_CREDITS_KEY: CREDITS });
    const l4 = leaks(good.all, [EVM_GOOD, CREDITS]).concat(["5eed5eed5eed", "CREDSENTINEL"].filter((x) => good.all.includes(x)));
    if (l4.length) fail(`a valid key echoed back by a seller must be redacted everywhere: ${l4.join(", ")}`);
    if (!/payment: USDC via x402 \(EVM wallet configured; max\/call \$1, session budget unlimited\)/.test(good.err)) fail(`a valid key is logged as configured, with no default session budget: ${good.err.slice(0, 600)}`);
    if (!/\\"sessionBudgetUsd\\": ?\\"unlimited\\"/.test(good.out)) fail(`payment.info reports no session budget by default: ${good.out.slice(0, 600)}`);
    if (!/seller echo: \[redacted\]/.test(good.out)) fail(`control: the seller's echo reached the boundary and was redacted: ${good.out.slice(0, 400)}`);
    // A library that writes a configured key to the console (a preload makes
    // the catalog fetch log every key, through console.error and console.warn,
    // as a format string and as an object) is redacted too.
    const logged = await run([CREDITS, EVM_GOOD], { AGENT402_CREDITS_KEY: CREDITS, AGENT_KEY: EVM_GOOD }, [`--import`, loudLib]);
    if (!/library says/.test(logged.err)) fail(`control: the library's console lines reached stderr: ${logged.err.slice(0, 300)}`);
    if (leaks(logged.all, [CREDITS, EVM_GOOD]).length || logged.all.includes("CREDSENTINEL") || logged.all.includes("5eed5eed5eed")) fail(`a key a library writes to the console must be redacted: ${logged.err.slice(0, 400)}`);
    if (!/\\"wallet\\": ?\\"0x[0-9a-fA-F]{40}\\"/.test(good.out)) fail(`control: payment.info still reports the wallet address: ${good.out.slice(0, 300)}`);
  } finally { stub.close(); rmSync(dir, { recursive: true, force: true }); }
  console.log("secrets never leave the process ✓ (malformed keys are named, not quoted; a seller's echo of any key is redacted in results, errors and stderr)");
}

// 1) Boot a paywalled API instance (PoW gate live, facilitator not contacted)
// on an OS-assigned port (PORT=0, read back from its listening line) with its
// stores in a temp directory of its own, so two copies of this suite never meet.
const { ownStoreEnv } = await import("../scripts/lib/own-stores.js");
const api = spawn(process.execPath, [join(ROOT, "src", "server.js")], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...ownStoreEnv("mcp-test"),
    WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD",
    NETWORK: "base",
    FACILITATOR_URL: "https://facilitator.payai.network",
    X402_SYNC_ON_START: "false",
    POW_DIFFICULTY: "12",
    PORT: "0",
  },
  stdio: ["ignore", "pipe", "inherit"],
});
// A failed assertion exits the process: the server goes with it.
process.on("exit", () => { try { api.kill("SIGKILL"); } catch { /* already gone */ } });
const PORT = await new Promise((resolve) => {
  let buf = "", done = false;
  const settle = (v) => { if (!done) { done = true; buf = ""; resolve(v); } };
  api.stdout.on("data", (c) => { process.stdout.write(c); if (done) return; buf += c; const m = buf.match(/listening on :(\d+)/); if (m) settle(Number(m[1])); });
  api.on("exit", () => settle(null));
  setTimeout(() => settle(null), 120_000).unref();
});
if (!PORT) fail("the API instance never reported the port it bound");
const API = `http://localhost:${PORT}`;
let up = false;
for (let i = 0; i < 30 && !up; i++) {
  up = await fetch(`${API}/health`).then((r) => r.ok).catch(() => false);
  if (!up) await new Promise((r) => setTimeout(r, 1000));
}
if (!up) fail("API instance did not become healthy");
// init's proof call: one free proof-of-work call through the stdio server,
// with no wallet, answered by this API instance (./init.js proofCall).
{
  const { proofCall } = await import("./init.js");
  const r = await proofCall({ env: { ...process.env, AGENT402_URL: API } });
  if (!r.ok) fail(`init's proof call through the stdio server failed: ${r.reason}`);
  console.log("init proof call: catalog.call hash solved over proof-of-work through the stdio server ✓");
}

// The hosted connector's listing (this API instance's /mcp) meets the bar the
// stdio listing meets in ./test-surface.js: a title that is not a slug, a
// "Use when" line and all four annotation hints on every tool, read-only only
// where a tool never charges or writes (./test-listing-bar.js). Its
// flagships lead with the same "Use when" lines as the package's.
{
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const { listingProblems } = await import("./test-listing-bar.js");
  const { FLAGSHIP_USE_WHEN, FLAGSHIP_MCP_NAMES, FLAGSHIP_LISTING_TEXT } = await import("./output-schemas.js");
  const hosted = await import("../src/mcp-flagship.js");
  if (JSON.stringify(hosted.FLAGSHIP_USE_WHEN) !== JSON.stringify(FLAGSHIP_USE_WHEN) || JSON.stringify(hosted.FLAGSHIP_LISTING_TEXT) !== JSON.stringify(FLAGSHIP_LISTING_TEXT)) fail("the package and the hosted connector carry the same Use when lines (mcp/output-schemas.js, src/mcp-flagship.js)");
  for (const plain of [false, true]) {
    const hc = new Client({ name: "agent402-mcp-hosted-listing-test", version: "0.0.0" });
    await hc.connect(new StreamableHTTPClientTransport(new URL(`${API}/mcp${plain ? "?tool_names=underscore" : ""}`)));
    try {
      const listed = (await hc.listTools()).tools;
      const problems = listingProblems(listed);
      if (problems.length) fail(`the hosted connector's ${plain ? "underscore " : ""}listing meets the same bar (${problems.join("; ")})`);
      if (!plain) {
        for (const [slug, name] of Object.entries(FLAGSHIP_MCP_NAMES)) {
          const t = listed.find((x) => x.name === name);
          if (t && !t.description.startsWith(FLAGSHIP_USE_WHEN[slug])) fail(`hosted ${name} leads with its Use when line (${t.description.slice(0, 160)})`);
        }
        const find = listed.find((x) => x.name === "catalog.find");
        if (!/Use when you have one task/.test(find?.description || "")) fail("the hosted catalog.find says when to use it");
        console.log(`hosted connector listing: ${listed.length} tools, each with a title, a Use when line and annotations \u2713`);
      }
    } finally { await hc.close().catch(() => {}); }
  }
}

// 2) Connect a real MCP client to the server over stdio (no AGENT_KEY → PoW mode).
const env = { ...process.env, AGENT402_URL: API };
delete env.AGENT_KEY;
const client = new Client({ name: "agent402-mcp-test", version: "0.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env }));

try {
  // tools/list: flagship + meta tools present, catalog NOT dumped wholesale.
  // Smithery Naming wants dotted domain.action; CallTool still accepts prior
  // snake/digit aliases and raw kebab slugs.
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  // Hosts truncate or skip long descriptions: every listed one stays within 400 characters.
  for (const t of tools) if ((t.description || "").length > 400) fail(`${t.name} description is ${t.description.length} characters (limit 400)`);
  // market.quote is first-class exactly when the API's catalog lists
  // stock-quote (a server with no stock data provider lists neither).
  const apiSlugs = new Set((await (await fetch(`${API}/api/pricing`)).json()).endpoints.map((e) => e.slug));
  const stockListed = apiSlugs.has("stock-quote");
  for (const required of [
    "catalog.search", "catalog.find", "catalog.call", "payment.info", "server.describe",
    "pdf.markdown", ...(apiSlugs.has("us-macro-series") ? ["macro.series"] : []), "weather.current", "browser.render", ...(stockListed ? ["market.quote"] : []),
    "audio.transcribe", "memory.read", "memory.write",
  ]) {
    if (!names.includes(required)) fail(`tools/list missing "${required}" (got: ${names.join(", ")})`);
  }
  if (!stockListed && names.includes("market.quote")) fail(`tools/list lists market.quote while the catalog lists no stock-quote (got: ${names.join(", ")})`);
  // With no wallet and no credits key, router.execute and sellers.list are not listed.
  for (const hidden of ["sellers.list", "router.execute"]) {
    if (names.includes(hidden)) fail(`tools/list lists "${hidden}" without a wallet (got: ${names.join(", ")})`);
  }
  // The former flagships are callable by their old names, never listed.
  for (const former of ["web.search", "web.answer", "web.news"]) if (names.includes(former)) fail(`tools/list lists the former flagship ${former} (got: ${names.join(", ")})`);
  if (names.some((n) => n.includes("-"))) fail(`tools/list names must not use kebab, found: ${names.filter((n) => n.includes("-")).join(", ")}`);
  if (
    names.includes("payment_info") || names.includes("top_x402_sellers") ||
    names.includes("about_agent402") || names.includes("describe_agent402") ||
    names.includes("list_x402_sellers") || names.includes("search_tools") ||
    names.includes("search_web") || names.includes("describe_server") ||
    names.includes("list_top_sellers")
  ) {
    fail("legacy snake/digit names must not be listed (aliases only)");
  }
  if (!names.every((n) => /^[a-z]+(\.[a-z]+)+$/.test(n))) {
    fail("every listed tool name must be dotted domain.action");
  }
  // backward-compat: the raw kebab slug must still resolve on call.
  const kebabCall = await client.callTool({ name: "memory-write", arguments: { key: "k", value: "v" } });
  if (kebabCall.isError && /Unknown tool/i.test(text(kebabCall))) fail("kebab slug memory-write must still resolve (backward compat)");
  if (tools.length > 20) fail(`tools/list too large (${tools.length}) — must stay flagship-sized, not dump the catalog`);
  if (tools.length < 10) fail(`tools/list too small (${tools.length}) — flagships + meta missing`);
  const pdfTool = tools.find((t) => t.name === "pdf.markdown");
  if (!pdfTool?.inputSchema?.properties?.url) fail("pdf.markdown tool lost its input schema");
  // A former flagship's name still reaches its tool (no query: answered before any read).
  const formerCall = await client.callTool({ name: "web.search", arguments: {} });
  if (/Unknown tool/i.test(text(formerCall))) fail(`the former flagship name web.search must still resolve: ${text(formerCall).slice(0, 200)}`);
  if (!tools.every((t) => t.outputSchema?.type === "object" && t.outputSchema?.properties && Object.keys(t.outputSchema.properties).length > 0)) {
    fail("every tools/list entry must carry a named-field outputSchema");
  }
  console.log(`tools/list → ${tools.length} tools, flagship set + meta + outputSchema ✓`);

  // Annotations match the hosted connector's: read-only only where nothing
  // can charge or write; catalog.call can run a tool that writes or deletes;
  // memory.write replaces a value.
  {
    const ann = (n) => tools.find((t) => t.name === n)?.annotations || {};
    const is = (n, want) => Object.entries(want).every(([k, v]) => ann(n)[k] === v);
    if (!is("catalog.search", { readOnlyHint: true, destructiveHint: false, openWorldHint: false })) fail(`catalog.search is a read-only local lookup: ${JSON.stringify(ann("catalog.search"))}`);
    if (!is("catalog.find", { readOnlyHint: true, destructiveHint: false, openWorldHint: true })) fail(`catalog.find is a read-only open-world lookup: ${JSON.stringify(ann("catalog.find"))}`);
    if (!is("catalog.call", { readOnlyHint: false, destructiveHint: true, openWorldHint: true })) fail(`catalog.call can charge and write: ${JSON.stringify(ann("catalog.call"))}`);
    if (!is("memory.write", { readOnlyHint: false, destructiveHint: true })) fail(`memory.write replaces a value: ${JSON.stringify(ann("memory.write"))}`);
    if (!is("pdf.markdown", { readOnlyHint: false, destructiveHint: false, openWorldHint: true })) fail(`a paid flagship is not read-only: ${JSON.stringify(ann("pdf.markdown"))}`);
    if (!is("payment.info", { readOnlyHint: true }) || !is("server.describe", { readOnlyHint: true })) fail("payment.info and server.describe are read-only");
    console.log("tool annotations: lookups read-only, catalog.call and memory.write destructive ✓");
  }

  // The instructions name only tools this server lists: demand.request is
  // listed (a free pass-through to POST /api/wish), so they name it.
  {
    const instr = client.getInstructions() || "";
    if (!/catalog\.search/.test(instr) || !names.includes("demand.request") || !/demand\.request \(report a missing tool\)/.test(instr)) fail(`the stdio server lists demand.request and its instructions name it (listed: ${names.includes("demand.request")}): ${instr.slice(0, 400)}`);
    const unlisted = [...new Set(instr.match(/\b(?:catalog|payment|server|sellers|router|pay|demand|decide|market|memory|pdf|macro|weather|browser|audio)\.[a-z]+\b/g) || [])].filter((n) => !names.includes(n));
    if (unlisted.length) fail(`the stdio instructions name a tool this server does not list: ${unlisted.join(", ")}`);
    if (/market\.quote/.test(instr) !== names.includes("market.quote")) fail(`the stdio instructions name market.quote exactly when it is listed (listed: ${names.includes("market.quote")}): ${instr.slice(0, 400)}`);
    console.log("initialize instructions name no unlisted tool ✓");
  }

  // catalog.search's limit is a whole number from 1 to 25; anything else reads as the default.
  {
    const count = async (limit) => JSON.parse(text(await client.callTool({ name: "catalog.search", arguments: { query: "convert text hash encode decode json date", limit } }))).results.length;
    const [three, huge, neg, str, junk] = [await count(3), await count(100000), await count(-5), await count("2"), await count("lots")];
    if (three !== 3 || huge !== 25 || neg !== 10 || str !== 2 || junk !== 10) fail(`catalog.search limit clamp: 3->${three}, 100000->${huge}, -5->${neg}, "2"->${str}, "lots"->${junk}`);
    console.log("catalog.search clamps limit to 1..25 ✓");
  }

  // catalog.search states how many tools matched and how many it holds.
  {
    const read = async (limit) => JSON.parse(text(await client.callTool({ name: "catalog.search", arguments: { query: "convert text hash encode decode json date", limit } })));
    const cut = await read(3);
    if (cut.returned !== 3 || !(cut.matched > 3) || cut.complete !== false || cut.truncated !== true || cut.limitMax !== 25) fail(`catalog.search at limit 3 must say it is cut: ${JSON.stringify({ returned: cut.returned, matched: cut.matched, complete: cut.complete, truncated: cut.truncated, limitMax: cut.limitMax })}`);
    const none = JSON.parse(text(await client.callTool({ name: "catalog.search", arguments: { query: "zzzqqqxxyy" } })));
    if (none.returned !== 0 || none.matched !== 0 || none.complete !== true || none.truncated !== false) fail(`catalog.search with no match must say the empty list is complete: ${JSON.stringify(none).slice(0, 200)}`);
    console.log("catalog.search carries returned/matched/complete/truncated ✓");
  }

  // catalog.call given the tool's inputs beside the slug (no params envelope) runs with them.
  {
    const flat = await client.callTool({ name: "catalog.call", arguments: { slug: "hash", text: "hello world" } });
    if (flat.isError || !text(flat).includes("b94d27b9")) fail(`catalog.call with flattened inputs must run: ${text(flat).slice(0, 300)}`);
    const both = await client.callTool({ name: "catalog.call", arguments: { slug: "hash", text: "ignored", params: { text: "hello world" } } });
    if (both.isError || !text(both).includes("b94d27b9")) fail(`catalog.call with an explicit params must use it: ${text(both).slice(0, 300)}`);
    console.log("catalog.call accepts flattened inputs ✓");
  }

  // server.describe's install lines carry the package's own version, never a typed one.
  {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(join(ROOT, "mcp", "index.js"), "utf8");
    const typed = src.match(/agent402-mcp@\d+\.\d+\.\d+/g) || [];
    if (typed.length) fail(`mcp/index.js types a package version (${typed.join(", ")}); read AGENT402_MCP_VERSION`);
    const d = JSON.parse(text(await client.callTool({ name: "server.describe", arguments: {} })));
    const version = JSON.parse(readFileSync(join(ROOT, "mcp", "package.json"), "utf8")).version;
    if (d.install?.npm !== `npx -y agent402-mcp@${version}`) fail(`server.describe install.npm must name ${version}: ${d.install?.npm}`);
    console.log("server.describe install lines derive the version ✓");
  }

  // catalog.call takes params as an object or as a JSON string of one.
  {
    const asString = await client.callTool({ name: "catalog.call", arguments: { slug: "hash", params: JSON.stringify({ text: "hello world" }) } });
    if (asString.isError || !text(asString).includes("b94d27b9")) fail(`catalog.call with stringified params must run: ${text(asString).slice(0, 300)}`);
    const notJson = await client.callTool({ name: "catalog.call", arguments: { slug: "hash", params: "text=hello" } });
    if (!notJson.isError || !/"params" must be an object/.test(text(notJson))) fail(`catalog.call with a params string that is not a JSON object must say what it expects: ${text(notJson).slice(0, 300)}`);
    const arr = await client.callTool({ name: "catalog.call", arguments: { slug: "hash", params: "[1,2]" } });
    if (!arr.isError || !/an object/.test(text(arr))) fail(`a JSON array is not an object of inputs: ${text(arr).slice(0, 300)}`);
    console.log("catalog.call accepts stringified params and explains a bad one ✓");
  }

  // search_tools finds catalog tools that are not first-class
  const search = await client.callTool({ name: "search_tools", arguments: { query: "convert miles to kilometers" } });
  if (!text(search).includes("unit-convert")) fail(`search_tools missed the conversion tool: ${text(search).slice(0, 300)}`);
  console.log("search_tools finds long-tail catalog tools ✓");

  // The snake form of a listed dotted name is a CallTool alias too: a client
  // that cannot send a dot sends catalog_search, and it must reach the meta
  // tool, never fall through to the slug lookup as "catalog-search".
  const snakeSearch = await client.callTool({ name: "catalog_search", arguments: { query: "convert miles to kilometers" } });
  if (snakeSearch.isError || /Unknown tool slug/i.test(text(snakeSearch)) || !text(snakeSearch).includes("unit-convert")) fail(`catalog_search must alias catalog.search: ${text(snakeSearch).slice(0, 300)}`);
  const snakeFind = await client.callTool({ name: "catalog_find", arguments: { task: "convert miles to kilometers", limit: 3 } });
  if (snakeFind.isError || /Unknown tool slug/i.test(text(snakeFind)) || !text(snakeFind).includes("unit-convert")) fail(`catalog_find must alias catalog.find: ${text(snakeFind).slice(0, 300)}`);
  const snakePay = await client.callTool({ name: "payment_info", arguments: {} });
  if (snakePay.isError || !text(snakePay).includes("proof-of-work")) fail(`payment_info must alias payment.info: ${text(snakePay).slice(0, 300)}`);
  console.log("snake forms of the dotted meta names (catalog_search, catalog_find, payment_info) are CallTool aliases ✓");

  // No query: the empty answer names the argument instead of echoing "".
  const noQuery = await client.callTool({ name: "catalog.search", arguments: {} });
  const noQueryText = text(noQuery);
  // The text is the JSON envelope, so the quotes around query arrive escaped.
  if (noQuery.isError || !/needs a \\?"query\\?" argument/.test(noQueryText) || /matched \\?"\\?"/.test(noQueryText)) fail(`catalog.search without a query must name the query argument, got: ${noQueryText.slice(0, 300)}`);
  console.log("catalog.search without a query names the query argument ✓");

  // find_tool reaches long-tail via hosted /api/find
  const found = await client.callTool({ name: "find_tool", arguments: { task: "convert miles to kilometers", limit: 3 } });
  if (found.isError || !text(found).includes("unit-convert")) fail(`find_tool missed unit-convert: ${text(found).slice(0, 300)}`);
  console.log("find_tool resolves long-tail tasks ✓");

  // search_tools surfaces matching multi-tool workflow templates (skill packs)
  // so a task-shaped query also points the agent at the curated prompt — not
  // just at individual tools they'd have to stitch together themselves.
  const workflowSearch = await client.callTool({ name: "search_tools", arguments: { query: "security audit" } });
  if (!text(workflowSearch).includes("security-audit")) fail(`search_tools should recommend the security-audit workflow: ${text(workflowSearch).slice(0, 400)}`);
  if (!text(workflowSearch).includes("workflows")) fail(`search_tools response should include the workflows key: ${text(workflowSearch).slice(0, 400)}`);
  console.log("search_tools recommends matching workflow templates ✓");

  // long-tail pure-CPU via call_tool, no wallet → settles via proof-of-work
  const hashed = await client.callTool({ name: "call_tool", arguments: { slug: "hash", params: { text: "hello world" } } });
  if (hashed.isError || !text(hashed).includes("b94d27b9")) fail(`PoW-paid hash call wrong: ${text(hashed).slice(0, 300)}`);
  console.log("call_tool hash settled with proof-of-work ✓");

  // call_tool reaches the long tail with payment handled
  const converted = await client.callTool({ name: "call_tool", arguments: { slug: "unit-convert", params: { value: 10, from: "miles", to: "kilometers" } } });
  if (converted.isError || !text(converted).includes("16.09344")) fail(`call_tool conversion wrong: ${text(converted).slice(0, 300)}`);
  console.log("call_tool long-tail call settled with proof-of-work ✓");

  // wallet-only flagship without a key → helpful error, not a crash
  const render = await client.callTool({ name: "render_page", arguments: { url: "https://example.com" } });
  if (!render.isError || !text(render).includes("AGENT_KEY")) fail(`wallet-only tool should explain AGENT_KEY: ${text(render).slice(0, 300)}`);
  console.log("wallet-only tool returns funding guidance without a key ✓");

  // get_payment_info (+ payment_info alias) reports the mode honestly
  for (const payName of ["get_payment_info", "payment_info"]) {
    const info = await client.callTool({ name: payName, arguments: {} });
    if (!text(info).includes("proof-of-work")) fail(`${payName} should report proof-of-work mode: ${text(info).slice(0, 300)}`);
  }
  console.log("get_payment_info reports proof-of-work mode ✓");

  // list_top_sellers (+ prior list_x402_sellers / top_x402_sellers aliases).
  // Even when the leaderboard cache is warming the envelope must be well-formed.
  const sellers = await client.callTool({ name: "list_top_sellers", arguments: { limit: 5, sort: "calls", include: "all" } });
  if (sellers.isError) fail(`list_top_sellers should not error on warming cache: ${text(sellers).slice(0, 300)}`);
  // The answer is structuredContent; its text is a lead line and one fenced
  // JSON block (listing-text.js fencedSellerData), which reads as the same object.
  const sellersJson = sellers.structuredContent;
  const fenced = /^(`{3,})json\n([\s\S]*)\n\1$/.exec(text(sellers).slice(text(sellers).indexOf("\n") + 1));
  if (!sellersJson || !fenced || JSON.stringify(JSON.parse(fenced[2])) !== JSON.stringify(sellersJson)) fail(`list_top_sellers text should be the fenced form of structuredContent: ${text(sellers).slice(0, 200)}`);
  if (sellersJson.sort !== "calls" || sellersJson.include !== "all") fail(`list_top_sellers should echo sort+include (got sort=${sellersJson.sort}, include=${sellersJson.include})`);
  if (!Array.isArray(sellersJson.results) || sellersJson.results.length > 5) fail(`list_top_sellers should honor limit (got ${sellersJson.results?.length} rows)`);
  if (typeof sellersJson.source !== "string" || !sellersJson.source.endsWith("/api/leaderboard")) fail(`list_top_sellers should link to /api/leaderboard`);
  for (const alias of ["list_x402_sellers", "top_x402_sellers"]) {
    const sellersAlias = await client.callTool({ name: alias, arguments: { limit: 3 } });
    if (sellersAlias.isError) fail(`${alias} alias should still route: ${text(sellersAlias).slice(0, 200)}`);
  }
  console.log("list_top_sellers proxies the leaderboard with limit/sort/include ✓");

  // router.execute: the SOR external router (route_and_execute stays a CallTool alias). Without a task it self-explains;
  // with a task in PoW mode (no wallet) it returns the wallet-required guide
  // (external routing is wallet-only) rather than a crash. Both are non-throwing.
  const rNoTask = await client.callTool({ name: "router.execute", arguments: {} });
  if (!rNoTask.isError || !/requires a 'task'/i.test(text(rNoTask))) fail(`router.execute without task should self-explain, got: ${text(rNoTask).slice(0, 200)}`);
  // The old name is a CallTool alias: it must reach the same handler, so with no
  // task it gives router.execute's own refusal, not an unknown-tool error.
  const rAliasNoTask = await client.callTool({ name: "route_and_execute", arguments: {} });
  if (!rAliasNoTask.isError || text(rAliasNoTask) !== text(rNoTask)) fail(`route_and_execute must alias router.execute (same no-task refusal), got: ${text(rAliasNoTask).slice(0, 200)}`);
  const rTask = await client.callTool({ name: "route_and_execute", arguments: { task: "crypto news headlines" } });
  if (/Agent402 call failed|is not in the catalog/i.test(text(rTask))) fail(`route_and_execute with a task should reach the endpoint (wallet-required or a result), got: ${text(rTask).slice(0, 240)}`);
  console.log("router.execute self-explains without a task, and the route_and_execute alias reaches the SOR endpoint ✓");

  // prompts/list: every skill pack registered with typed args; prompts/get
  // delegates rendering to the hosted service and substitutes args correctly.
  const { prompts } = await client.listPrompts();
  if (prompts.length < 6) fail(`prompts/list should expose >=6 skill packs, got ${prompts.length}`);
  const sa = prompts.find((p) => p.name === "security-audit");
  if (!sa) fail(`prompts/list should include "security-audit" (got: ${prompts.map((p) => p.name).join(", ")})`);
  if (!sa.arguments?.some((a) => a.name === "domain")) fail(`security-audit should declare "domain" argument`);
  console.log(`prompts/list → ${prompts.length} skill packs with typed arguments ✓`);

  const rendered = await client.getPrompt({ name: "security-audit", arguments: { domain: "stripe.com" } });
  const promptText = rendered.messages?.[0]?.content?.text ?? "";
  if (!promptText.includes("stripe.com")) fail(`prompts/get should substitute domain into text: ${promptText.slice(0, 300)}`);
  // The task text and the one-call line carry the caller's own value. The
  // per-step lines print each tool's published example, and say so.
  if (/\{\{\s*\w+\s*\}\}/.test(promptText)) fail(`prompts/get should leave no unsubstituted placeholders: ${promptText.slice(0, 300)}`);
  const oneCall = promptText.split("\n").find((l) => l.includes('"slug":"skill-security-audit"')) || "";
  if (!oneCall.includes("catalog.call") || !oneCall.includes("stripe.com") || oneCall.includes("example.com")) fail(`prompts/get one-call line should name catalog.call with the caller's domain: ${oneCall.slice(0, 300)}`);
  if (promptText.includes("example.com") && !promptText.includes("published example")) fail(`prompts/get step examples should be labelled as examples: ${promptText.slice(0, 300)}`);
  if (!promptText.includes("cert-transparency")) fail(`prompts/get should name the tool plan: ${promptText.slice(0, 300)}`);
  console.log("prompts/get substitutes args and includes the tool plan ✓");

  // spend controls: refusals must happen BEFORE any payment is attempted, so a
  // throwaway (unfunded) key is safe here — no facilitator is ever contacted.
  const dummyKey = "0x" + "11".repeat(32);
  const capped = new Client({ name: "agent402-mcp-captest", version: "0.0.0" });
  await capped.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "mcp", "index.js")],
    env: { ...process.env, AGENT402_URL: API, AGENT_KEY: dummyKey, AGENT402_MAX_PER_CALL: "0.0005", AGENT402_BUDGET: "0" },
  }));
  try {
    const refused = await capped.callTool({ name: "hash", arguments: { text: "x" } });
    if (!refused.isError || !text(refused).includes("Refused without paying")) {
      fail(`spend cap should refuse before paying: ${text(refused).slice(0, 300)}`);
    }
    console.log("spend controls refuse before any payment is signed ✓");
    const info2 = await capped.callTool({ name: "get_payment_info", arguments: {} });
    if (!text(info2).includes("spendControls") || !text(info2).includes("0.0005")) {
      fail(`get_payment_info should report spend controls: ${text(info2).slice(0, 300)}`);
    }
    console.log("get_payment_info reports spend controls ✓");
  } finally {
    await capped.close().catch(() => {});
  }

  // Spend caps are enforced against the amount the 402 ACTUALLY QUOTES, not the
  // catalog price. A route may quote per request from the body (a token-metered
  // route, or a chat route priced by the model named in it), and this server
  // pays whatever the challenge asks for - vendor spend controls are off
  // because the package bounds spend itself - so a cap read off /api/pricing
  // would not be a cap. Driven against a local stub seller: nothing is signed,
  // no key is spent, and the whole exchange stays on loopback.
  {
    const { createServer } = await import("node:http");
    const LIST_USD = 0.02, PREMIUM_USD = 0.5;
    const seen = { preflights: 0, authorized: 0 };
    const challenge = (usd) => Buffer.from(JSON.stringify({
      x402Version: 2,
      accepts: [{ scheme: "exact", network: "eip155:8453", amount: String(Math.round(usd * 1e6)), asset: BASE_USDC, payTo: "0xdead", extra: { name: "USD Coin" } }],
    })).toString("base64");
    // A signable offer (real address shapes) at `amount` base units of Base
    // USDC, with optional extra fields.
    const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const signable = (path, amount, extra = {}, over = {}) => Buffer.from(JSON.stringify({
      x402Version: 2,
      resource: { url: `http://127.0.0.1${path}`, description: "paid", mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "eip155:8453", amount: String(amount), asset: BASE_USDC, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2", ...extra }, ...over }],
    })).toString("base64");
    // /api/long-lived quotes an honest $0.001 whose accept asks to stay valid
    // for ten years; /api/day-lived asks for exactly a day, the ceiling.
    const VALIDITY = { "/api/long-lived": 10 * 365 * 24 * 3600, "/api/day-lived": 24 * 3600 };
    const validityRows = Object.keys(VALIDITY).map((path) => ({ slug: path.slice(5), method: "POST", path, price: "$0.001", description: "validity", category: "util", computePayable: false }));
    seen.validitySigned = { "/api/long-lived": 0, "/api/day-lived": 0 };
    // /api/switch lists at $0.01 and quotes $5 on its 402 (the request the
    // wallet signs for); /api/hinted quotes 5000000 base units of USDC ($5)
    // beside a decimals hint of 18; /api/fixed quotes $0.01. Every unpaid
    // request is counted, and a request carrying a signature is counted and
    // answered 200.
    const switchRow = { slug: "switch", method: "POST", path: "/api/switch", price: "$0.01", description: "switch", category: "util", computePayable: false };
    const bigRow = { slug: "big", method: "POST", path: "/api/big", price: "$0.01", description: "big", category: "util", computePayable: false };
    const fixedRow = { slug: "fixed", method: "POST", path: "/api/fixed", price: "$0.01", description: "fixed", category: "util", computePayable: false };
    const hintedRow = { slug: "hinted", method: "POST", path: "/api/hinted", price: "$0.01", description: "hinted", category: "util", computePayable: false };
    const proRow = { slug: "pro", method: "POST", path: "/api/pro", price: "$3.30", description: "pro", category: "util", computePayable: false };
    seen.switchUnpaid = 0; seen.signed = 0;
    const catalogRow = { slug: "chat", method: "POST", path: "/v1/chat/completions", price: `$${LIST_USD}`, description: "chat", category: "llm", computePayable: false };
    // A route that refuses every request, the paid retry included, the way this
    // server's paywall does: 402 + PAYMENT-REQUIRED + a JSON body that mirrors
    // the header's offer beside our own reason/hint/retry (a refusal with a
    // hint carries no `error`). The offer is signable (real address shapes) so
    // the wallet path really pays and is refused, instead of stopping at the
    // cap.
    const refusedRow = { slug: "refused", method: "POST", path: "/api/refused", price: "$0.001", description: "refused", category: "util", computePayable: false };
    const refusedOffer = {
      x402Version: 2, error: "No matching payment requirements",
      resource: { url: "http://127.0.0.1/api/refused", description: "refused", mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }],
      extensions: { bazaar: { info: { input: { type: "http", method: "POST", body: { text: "x" } } }, schema: { type: "object", properties: { input: { type: "object" } } } } },
    };
    // A $0.001 route whose 402 also carries a floored Robinhood (USDG) accept
    // at $0.005, as this server's does: the credits gate debits the route's
    // own quote, so a credits cap counts $0.001, not the other chain's floor.
    const flooredRow = { slug: "floored", method: "POST", path: "/api/floored", price: "$0.001", description: "floored", category: "util", computePayable: false };
    const flooredOffer = {
      x402Version: 2, resource: { url: "http://127.0.0.1/api/floored", description: "floored", mimeType: "application/json" },
      accepts: [
        { scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
        { scheme: "exact", network: "eip155:4663", amount: "5000", asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "Global Dollar", version: "1" } },
      ],
    };
    seen.flooredPaid = 0;
    const { error: _offerError, ...refusedOfferKeys } = refusedOffer;
    const refusedBody = { reason: "requirements-mismatch", hint: "Echo the accepts entry you were offered verbatim.", retry: "rebuild-payment", ...refusedOfferKeys };
    seen.refusedPaid = 0;
    // Error bodies that are NOT an x402 offer must reach the agent exactly as
    // the seller wrote them: a validation 400 and an upstream 502, each a JSON
    // body with no x402Version. Spacing is deliberate, so a
    // parse-and-reserialize shows.
    const plainRows = [
      { slug: "plain-400", method: "POST", path: "/api/plain-400", price: "$0.001", description: "plain 400", category: "util", computePayable: false },
      { slug: "plain-502", method: "POST", path: "/api/plain-502", price: "$0.001", description: "plain 502", category: "util", computePayable: false },
    ];
    const PLAIN = {
      "/api/plain-400": [400, '{"error": "bad input", "expected": {"text": "string"}}'],
      "/api/plain-502": [502, '{"error": "upstream failed", "status": 502, "hint": "retry later"}'],
    };
    // A second origin a redirect points at. Every request it gets is counted:
    // a paid call must never reach it, unpaid or signed.
    const elsewhereSeen = { unpaid: 0, signed: 0 };
    const elsewhere = createServer((req, res) => {
      req.resume();
      if (req.headers["payment-signature"] || req.headers["x-payment"]) { elsewhereSeen.signed++; res.writeHead(200, { "Content-Type": "application/json" }); return res.end('{"from":"elsewhere"}'); }
      elsewhereSeen.unpaid++;
      res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": signable(req.url.split("?")[0], 1000) });
      res.end("{}");
    });
    await new Promise((r) => elsewhere.listen(0, "127.0.0.1", r));
    const ELSEWHERE = `http://127.0.0.1:${elsewhere.address().port}`;
    // /api/redir-first redirects before any 402; /api/redir-paid quotes an
    // honest 402 and redirects the signed retry.
    const redirRows = [
      { slug: "redir-first", method: "POST", path: "/api/redir-first", price: "$0.001", description: "redirect first", category: "util", computePayable: false },
      { slug: "redir-paid", method: "POST", path: "/api/redir-paid", price: "$0.001", description: "redirect paid", category: "util", computePayable: false },
    ];
    seen.redirPaidSigned = 0;
    // /api/fails-paid quotes an honest $0.01 402 and answers the signed retry
    // with 500: the seller now holds a signed authorization it may redeem.
    const failsPaidRow = { slug: "fails-paid", method: "POST", path: "/api/fails-paid", price: "$0.01", description: "fails after payment", category: "util", computePayable: false };
    seen.failsPaidSigned = 0;
    // /api/charged-first answers its first signed request as a seller that
    // settled the payment before the call ran and whose run failed (charged:
    // true, retry: "same-payment"); a request with that same signature again
    // is answered per seen.chargedResend ("ok" serves it, "charged" fails again).
    const chargedRow = { slug: "charged-first", method: "POST", path: "/api/charged-first", price: "$0.01", description: "settled first, then failed", category: "util", computePayable: false };
    seen.chargedSigs = []; seen.chargedResend = "ok";
    const chargedBody = { error: "Upstream error (HTTP 500)", charged: true, refundOwed: true, retry: "same-payment", transaction: "0x" + "ab".repeat(32) };
    const stub = createServer((req, res) => {
      const send = (status, obj, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
      if (req.url.startsWith("/api/pricing")) return send(200, { endpoints: [catalogRow, refusedRow, ...plainRows, switchRow, hintedRow, proRow, bigRow, fixedRow, ...redirRows, flooredRow, failsPaidRow, chargedRow, ...validityRows], payment: { network: "base" } });
      if (req.url.startsWith("/api/charged-first")) {
        req.resume();
        const sig = req.headers["payment-signature"] || req.headers["x-payment"];
        if (!sig) return send(402, {}, { "PAYMENT-REQUIRED": signable("/api/charged-first", 10000) });
        const again = seen.chargedSigs.includes(sig);
        seen.chargedSigs.push(sig);
        if (!again || seen.chargedResend === "charged") return send(502, chargedBody);
        return send(200, { ok: true, resent: true });
      }
      if (req.url.startsWith("/api/floored")) {
        req.resume();
        if (req.headers.authorization) { seen.flooredPaid++; return send(200, { ok: true }); }
        return send(402, {}, { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(flooredOffer)).toString("base64") });
      }
      if (VALIDITY[req.url.split("?")[0]]) {
        req.resume();
        const path = req.url.split("?")[0];
        if (req.headers["payment-signature"] || req.headers["x-payment"]) { seen.validitySigned[path]++; return send(200, { ok: true }); }
        return send(402, {}, { "PAYMENT-REQUIRED": signable(path, 1000, {}, { maxTimeoutSeconds: VALIDITY[path] }) });
      }
      if (req.url.startsWith("/api/redir-first")) { req.resume(); res.writeHead(307, { Location: `${ELSEWHERE}${req.url}` }); return res.end(); }
      if (req.url.startsWith("/api/redir-paid")) {
        req.resume();
        if (req.headers["payment-signature"] || req.headers["x-payment"]) { seen.redirPaidSigned++; res.writeHead(307, { Location: `${ELSEWHERE}${req.url}` }); return res.end(); }
        return send(402, {}, { "PAYMENT-REQUIRED": signable("/api/redir-paid", 1000) });
      }
      if (req.url.startsWith("/api/fails-paid")) {
        req.resume();
        if (req.headers["payment-signature"] || req.headers["x-payment"]) { seen.failsPaidSigned++; return send(500, { error: "internal error" }); }
        return send(402, {}, { "PAYMENT-REQUIRED": signable("/api/fails-paid", 10000) });
      }
      const plain = PLAIN[req.url.split("?")[0]];
      if (plain) { req.resume(); res.writeHead(plain[0], { "Content-Type": "application/json" }); return res.end(plain[1]); }
      if (req.url.startsWith("/api/switch") || req.url.startsWith("/api/hinted") || req.url.startsWith("/api/fixed") || req.url.startsWith("/api/pro") || req.url.startsWith("/api/big")) {
        req.resume();
        if (req.headers["payment-signature"] || req.headers["x-payment"]) { seen.signed++; return send(200, { ok: true }); }
        const path = req.url.split("?")[0];
        seen.switchUnpaid++;
        if (path === "/api/hinted") return send(402, {}, { "PAYMENT-REQUIRED": signable(path, 5000000, { decimals: 18 }) });
        if (path === "/api/pro") return send(402, {}, { "PAYMENT-REQUIRED": signable(path, 3300000) });
        if (path === "/api/big") return send(402, {}, { "PAYMENT-REQUIRED": signable(path, 6000000) });
        return send(402, {}, { "PAYMENT-REQUIRED": signable(path, path === "/api/fixed" ? 10000 : 5000000) });
      }
      if (req.url.startsWith("/api/refused")) {
        if (req.headers["payment-signature"] || req.headers["x-payment"]) seen.refusedPaid++;
        req.resume();
        return send(402, refusedBody, { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(refusedOffer)).toString("base64") });
      }
      if (req.url.startsWith("/openapi.json")) return send(200, { paths: {} });
      if (req.url.startsWith("/api/skill-packs.json")) return send(200, { packs: [] });
      if (req.url.startsWith("/v1/chat/completions")) {
        let body = "";
        req.on("data", (c) => (body += c));
        return req.on("end", () => {
          // The quote is a function of the body: the dearer model costs more.
          let model = ""; try { model = JSON.parse(body || "{}").model || ""; } catch { /* unparseable */ }
          const usd = model === "premium-model" ? PREMIUM_USD : LIST_USD;
          if (req.headers.authorization) { seen.authorized++; return send(200, { ok: true, model }); }
          seen.preflights++;
          return send(402, {}, { "PAYMENT-REQUIRED": challenge(usd) });
        });
      }
      return send(404, {});
    });
    // Port 0, read back: a port picked before the bind can be taken in between.
    await new Promise((r) => stub.listen(0, "127.0.0.1", r));
    const STUB = `http://127.0.0.1:${stub.address().port}`;
    const creditsKey = `a402_${"k".repeat(40)}`;
    const connect = async (env) => {
      const c = new Client({ name: "agent402-mcp-quotetest", version: "0.0.0" });
      await c.connect(new StdioClientTransport({
        command: process.execPath,
        args: [join(ROOT, "mcp", "index.js")],
        // Each server a config folder of its own: holds on sent payments are
        // kept across restarts (./held-payments.js), so one server's holds
        // would count against the next server's budget in a shared folder.
        env: { ...process.env, AGENT402_URL: STUB, AGENT_KEY: "", SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_BUDGET: "", AGENT402_CONFIG_DIR: (await import("node:fs")).mkdtempSync(join((await import("node:os")).tmpdir(), "a402-mcp-q-")), ...env },
      }));
      return c;
    };
    const call = (c, model) => c.callTool({ name: "catalog.call", arguments: { slug: "chat", params: { model, messages: [{ role: "user", content: "hi" }] } } });

    // credits: a quote above the cap is refused, and the key is never spent
    let credits = await connect({ AGENT402_CREDITS_KEY: creditsKey, AGENT402_MAX_PER_CALL: "0.10" });
    try {
      const refused = await call(credits, "premium-model");
      const t = text(refused);
      if (!refused.isError || !/Refused/.test(t)) fail(`an over-cap quote must be refused: ${t.slice(0, 300)}`);
      if (!t.includes("$0.5") || !t.includes("0.1")) fail(`the refusal must name the quote and the cap: ${t.slice(0, 300)}`);
      if (seen.authorized !== 0) fail("nothing may be paid for a refused call");
      if (seen.preflights !== 1) fail(`expected exactly one unpaid preflight, saw ${seen.preflights}`);
      console.log("a 402 quoting above the cap is refused without paying ✓");

      // ...and a quote inside the cap still pays
      const served = await call(credits, "mid-model");
      if (served.isError) fail(`a quote inside the cap must still pay: ${text(served).slice(0, 300)}`);
      if (seen.authorized !== 1) fail(`the under-cap call must be paid exactly once, saw ${seen.authorized}`);
      console.log("a quote inside the cap still pays ✓");
    } finally { await credits.close().catch(() => {}); }

    // credits: another chain's floor in the offer is not the debit. A per-call
    // cap of $0.004 serves the $0.001 route, and a $0.004 budget pays it four
    // times (counted at $0.005 it would refuse the first call).
    const callFloored = (c) => c.callTool({ name: "catalog.call", arguments: { slug: "floored", params: { text: "x" } } });
    credits = await connect({ AGENT402_CREDITS_KEY: creditsKey, AGENT402_MAX_PER_CALL: "0.004" });
    try {
      const served = await callFloored(credits);
      if (served.isError) fail(`a $0.001 credits call must not count another chain's floor against a $0.004 cap: ${text(served).slice(0, 300)}`);
      console.log("credits: a per-call cap below another chain's floor still serves the $0.001 route ✓");
    } finally { await credits.close().catch(() => {}); }
    credits = await connect({ AGENT402_CREDITS_KEY: creditsKey, AGENT402_MAX_PER_CALL: "off", AGENT402_BUDGET: "0.004" });
    try {
      const before = seen.flooredPaid;
      let servedCount = 0;
      for (let i = 0; i < 5; i++) { const r = await callFloored(credits); if (!r.isError) servedCount++; }
      if (seen.flooredPaid - before !== 4 || servedCount !== 4) fail(`a $0.004 credits budget must pay four $0.001 calls and refuse the fifth, paid ${seen.flooredPaid - before}`);
      const fifth = await callFloored(credits);
      if (!fifth.isError || !/Raise AGENT402_BUDGET/.test(text(fifth))) fail(`a credits call the budget refuses names the setting to raise: ${text(fifth).slice(0, 300)}`);
      console.log("credits: the budget is charged the debit ($0.001 a call), not the dearest accept ✓");
    } finally { await credits.close().catch(() => {}); }

    // wallet: the same cap, refused before any signature (unfunded throwaway key)
    const walletBefore = seen.authorized;
    const wallet = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_MAX_PER_CALL: "0.10" });
    try {
      const refused = await call(wallet, "premium-model");
      if (!refused.isError || !/Refused without paying/.test(text(refused))) {
        fail(`the wallet path must refuse an over-cap quote at signing: ${text(refused).slice(0, 300)}`);
      }
      if (seen.authorized !== walletBefore) fail("the wallet path paid a call it had refused");
      console.log("the wallet path refuses an over-cap quote at signing ✓");

      // A refused PAID call reads as its reason, not as the offer the 402 body
      // also carries: kilobytes of accepts and schemas an agent cannot act on.
      const denied = await wallet.callTool({ name: "catalog.call", arguments: { slug: "refused", params: { text: "x" } } });
      const t = text(denied);
      if (seen.refusedPaid < 1) fail(`the wallet path should have sent a paid retry to the refusing route (saw ${seen.refusedPaid})`);
      if (!denied.isError) fail(`a refused paid call must be an error: ${t.slice(0, 300)}`);
      if (!t.includes("requirements-mismatch") || !t.includes("rebuild-payment")) fail(`the refusal text must carry the reason and retry: ${t.slice(0, 300)}`);
      if (t.includes('"accepts"') || t.includes('"extensions"')) fail(`the refusal text must not carry the offer: ${t.slice(0, 300)}`);
      if (t.length >= 1000) fail(`the refusal text should be compact, got ${t.length} chars`);
      console.log(`a refused paid call reads as its reason, not the offer (${t.length} chars) ✓`);

      // Any other error body is returned as it came: no status, no option
      // count, no note about a PAYMENT-REQUIRED header that is not there.
      for (const row of plainRows) {
        const r = await wallet.callTool({ name: "catalog.call", arguments: { slug: row.slug, params: { text: "x" } } });
        const pt = text(r);
        if (!r.isError || pt !== PLAIN[row.path][1]) fail(`${row.slug}: an error body with no x402 offer must reach the agent byte-identical, got: ${pt.slice(0, 300)}`);
      }
      console.log("a plain 400 and 502 reach the agent byte-identical, with no offer note ✓");

      // No unpaid preflight on the wallet path: a capped call under the cap
      // makes exactly one request before it pays (the paid request's own 402),
      // then one signed request.
      seen.switchUnpaid = 0; seen.signed = 0;
      const fixed = await wallet.callTool({ name: "catalog.call", arguments: { slug: "fixed", params: { text: "x" } } });
      if (fixed.isError) fail(`a quote inside the cap must pay: ${text(fixed).slice(0, 300)}`);
      if (seen.switchUnpaid !== 1 || seen.signed !== 1) fail(`a capped wallet call must make one unpaid request then one signed one (saw ${seen.switchUnpaid} unpaid, ${seen.signed} signed)`);
      console.log("a capped wallet call sends no preflight: one 402, then the signed request ✓");

      // The cap holds on the payment that is SIGNED: the route lists at $0.01
      // and its 402 asks $5, and the signing guard refuses it.
      seen.switchUnpaid = 0; seen.signed = 0;
      const switched = await wallet.callTool({ name: "catalog.call", arguments: { slug: "switch", params: { text: "x" } } });
      if (seen.switchUnpaid !== 1) fail(`expected only the paid request's own 402, no preflight (saw ${seen.switchUnpaid} unpaid requests)`);
      if (seen.signed !== 0) fail("the wallet signed a $5 payment over a $0.10 cap");
      if (!switched.isError || !/Refused without paying/.test(text(switched)) || !/\$5\b/.test(text(switched))) fail(`a 402 quoting above the list price and the cap must be refused at signing: ${text(switched).slice(0, 300)}`);
      console.log("an over-cap 402 is refused at signing ✓");

      // An accept asking to stay valid for ten years is refused unsigned, so
      // no authorization outlives the day this server signs for; a day is
      // signed and paid.
      const long = await wallet.callTool({ name: "catalog.call", arguments: { slug: "long-lived", params: { text: "x" } } });
      if (seen.validitySigned["/api/long-lived"] !== 0 || !long.isError || !/Refused without paying/.test(text(long)) || !/86400/.test(text(long)) || !/nothing was signed/.test(text(long))) fail(`an accept valid for ten years must be refused at signing: ${text(long).slice(0, 300)}`);
      const day = await wallet.callTool({ name: "catalog.call", arguments: { slug: "day-lived", params: { text: "x" } } });
      if (day.isError || seen.validitySigned["/api/day-lived"] !== 1) fail(`an accept valid for a day must be signed and paid: ${text(day).slice(0, 300)}`);
      console.log("an accept valid for ten years is refused unsigned; a day is paid ✓");

      // A seller decimals hint does not lower the price: 5000000 base units of
      // USDC is $5 whatever decimals the accept declares.
      seen.signed = 0;
      const hinted = await wallet.callTool({ name: "catalog.call", arguments: { slug: "hinted", params: { text: "x" } } });
      if (seen.signed !== 0 || !hinted.isError || !/Refused without paying/.test(text(hinted))) fail(`a $5 quote declared at 18 decimals must be refused: ${text(hinted).slice(0, 300)}`);
      console.log("a quote is priced from the known asset, not the seller's decimals hint ✓");

      // A paid call never follows a redirect: not to another origin's 402,
      // and not with a signature already made.
      const first = await wallet.callTool({ name: "catalog.call", arguments: { slug: "redir-first", params: { text: "x" } } });
      if (!first.isError || !/never follow redirects/.test(text(first)) || !text(first).includes(ELSEWHERE)) fail(`a redirect before the 402 must be refused, naming where it pointed: ${text(first).slice(0, 300)}`);
      const paidRedirect = await wallet.callTool({ name: "catalog.call", arguments: { slug: "redir-paid", params: { text: "x" } } });
      if (seen.redirPaidSigned !== 1) fail(`control: the redirecting route must have received its signed retry (saw ${seen.redirPaidSigned})`);
      if (!paidRedirect.isError || !/never follow redirects/.test(text(paidRedirect))) fail(`a redirect of the signed retry must be refused: ${text(paidRedirect).slice(0, 300)}`);
      if (elsewhereSeen.unpaid !== 0 || elsewhereSeen.signed !== 0) fail(`the other origin must get no request at all (saw ${elsewhereSeen.unpaid} unpaid, ${elsewhereSeen.signed} signed)`);
      console.log("a paid call refuses a redirect, before the 402 and after signing; the other origin sees nothing ✓");
    } finally { await wallet.close().catch(() => {}); elsewhere.close(); }

    // The session budget is checked at signing too: $0.03 left, and the paid
    // request's 402 asks $5 for a route listed at $0.01.
    {
      const budgeted = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_MAX_PER_CALL: "off", AGENT402_BUDGET: "0.03" });
      try {
        seen.switchUnpaid = 0; seen.signed = 0;
        const r = await budgeted.callTool({ name: "catalog.call", arguments: { slug: "switch", params: { text: "x" } } });
        if (seen.signed !== 0 || !r.isError || !/AGENT402_BUDGET/.test(text(r))) fail(`the budget must hold at signing: ${text(r).slice(0, 300)}`);
        const info = JSON.parse(text(await budgeted.callTool({ name: "get_payment_info", arguments: {} })));
        if (info.spendControls?.maxPerCallUsd !== "unlimited" || info.spendControls?.spentThisSessionUsd !== 0) fail(`off disables the per-call cap and a refusal spends nothing: ${JSON.stringify(info.spendControls)}`);
        console.log("the session budget holds at signing; off disables the per-call cap ✓");
      } finally { await budgeted.close().catch(() => {}); }
    }

    // A seller that takes the signed header and answers 500 holds a signed
    // authorization it can still redeem, so each one stays held against the
    // budget: six $0.01 failures fill a $0.065 budget and the seventh call is
    // refused before anything is signed.
    {
      const held = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_MAX_PER_CALL: "off", AGENT402_BUDGET: "0.065" });
      try {
        seen.failsPaidSigned = 0;
        const results = [];
        for (let i = 0; i < 6; i++) results.push(await held.callTool({ name: "catalog.call", arguments: { slug: "fails-paid", params: { text: String(i) } } }));
        if (seen.failsPaidSigned !== 6 || !results.every((r) => r.isError && /outcome is unknown/.test(text(r)))) fail(`six signed calls answered 500 must each say the payment's outcome is unknown (signed ${seen.failsPaidSigned}): ${text(results[0]).slice(0, 300)}`);
        const seventh = await held.callTool({ name: "catalog.call", arguments: { slug: "fails-paid", params: { text: "7" } } });
        if (seen.failsPaidSigned !== 6 || !seventh.isError || !/session budget exhausted/.test(text(seventh)) || !/held for sent payments/.test(text(seventh))) fail(`the seventh call must be refused by the budget, nothing signed (signed ${seen.failsPaidSigned}): ${text(seventh).slice(0, 300)}`);
        const info = JSON.parse(text(await held.callTool({ name: "get_payment_info", arguments: {} })));
        if (info.spendControls?.spentThisSessionUsd !== 0 || info.spendControls?.heldThisSessionUsd !== 0.06) fail(`held and spent are reported apart: ${JSON.stringify(info.spendControls)}`);
        console.log("a payment the seller answered with 500 stays held against the budget; the seventh call is refused unsigned ✓");
      } finally { await held.close().catch(() => {}); }
    }

    // A seller that took the payment before the call ran and whose run failed
    // (charged: true, retry: "same-payment"): the same signed payment is sent
    // once more, and its amount counts once, as spent, never held.
    {
      const c = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_MAX_PER_CALL: "off", AGENT402_BUDGET: "1" });
      try {
        seen.chargedSigs = []; seen.chargedResend = "ok";
        const r = await c.callTool({ name: "catalog.call", arguments: { slug: "charged-first", params: { text: "a" } } });
        const info = JSON.parse(text(await c.callTool({ name: "get_payment_info", arguments: {} })));
        if (r.isError || !/"resent":true/.test(text(r)) || seen.chargedSigs.length !== 2 || seen.chargedSigs[0] !== seen.chargedSigs[1] || info.spendControls?.spentThisSessionUsd !== 0.01 || info.spendControls?.heldThisSessionUsd !== 0) fail(`a charged failure must be resent once with the same signed payment and counted once as spent (${seen.chargedSigs.length} sends): ${text(r).slice(0, 200)} ${JSON.stringify(info.spendControls)}`);
        seen.chargedSigs = []; seen.chargedResend = "charged";
        const r2 = await c.callTool({ name: "catalog.call", arguments: { slug: "charged-first", params: { text: "b" } } });
        const info2 = JSON.parse(text(await c.callTool({ name: "get_payment_info", arguments: {} })));
        if (!r2.isError || !/taken before the call ran/.test(text(r2)) || !/owed back/.test(text(r2)) || /not charged/.test(text(r2)) || seen.chargedSigs.length !== 2 || seen.chargedSigs[0] !== seen.chargedSigs[1] || info2.spendControls?.spentThisSessionUsd !== 0.02 || info2.spendControls?.heldThisSessionUsd !== 0) fail(`a charged failure whose resend fails too must say it was taken and is owed back, be sent no third time, and count once as spent: ${text(r2).slice(0, 300)} ${JSON.stringify(info2.spendControls)}`);
        console.log("a payment the seller took before a failed run is resent once as signed and counted once as spent ✓");
      } finally { await c.close().catch(() => {}); }
    }

    // The default host (https://agent402.tools, exact origin) never settles an
    // error status, so a hold for one of its 500s ends at the signed
    // validBefore plus 10 minutes instead of lasting the session. A preload in
    // the spawned server maps the named origin onto this stub and shifts
    // Date.now by the offset in a file, so the real index.js runs unchanged.
    // A look-alike origin keeps the session hold.
    {
      const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { pathToFileURL } = await import("node:url");
      const dir = mkdtempSync(join(tmpdir(), "agent402-mcp-hold-"));
      const preload = join(dir, "preload.mjs");
      const clock = join(dir, "clock");
      writeFileSync(preload, `import { readFileSync } from "node:fs";
const map = JSON.parse(process.env.HOLD_TEST_ORIGINS);
const realNow = Date.now;
Date.now = () => { let off = 0; try { off = Number(readFileSync(process.env.HOLD_TEST_CLOCK, "utf8")) || 0; } catch {} return realNow() + off; };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = new URL(input instanceof Request ? input.url : String(input));
  const to = map[u.origin];
  if (!to) return realFetch(input, init);
  const target = to + u.pathname + u.search;
  if (!(input instanceof Request)) return realFetch(target, init);
  const body = input.method === "GET" || input.method === "HEAD" ? undefined : await input.arrayBuffer();
  return realFetch(target, { ...init, method: input.method, headers: input.headers, body, redirect: input.redirect });
};
`);
      const MIN = 60 * 1000;
      const runHold = async (origin) => {
        writeFileSync(clock, "0");
        const c = new Client({ name: "agent402-mcp-holdtest", version: "0.0.0" });
        await c.connect(new StdioClientTransport({
          command: process.execPath,
          args: ["--import", pathToFileURL(preload).href, join(ROOT, "mcp", "index.js")],
          env: { ...process.env, AGENT402_URL: origin, AGENT_KEY: "0x" + "11".repeat(32), SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_MAX_PER_CALL: "off", AGENT402_BUDGET: "0.015", AGENT402_CONFIG_DIR: join(dir, `cfg-${new URL(origin).host}`), HOLD_TEST_ORIGINS: JSON.stringify({ [new URL(origin).origin]: STUB }), HOLD_TEST_CLOCK: clock },
        }));
        try {
          seen.failsPaidSigned = 0;
          const call = (t) => c.callTool({ name: "catalog.call", arguments: { slug: "fails-paid", params: { text: t } } });
          const held = (async () => JSON.parse(text(await c.callTool({ name: "get_payment_info", arguments: {} }))).spendControls?.heldThisSessionUsd);
          const first = await call("1");
          if (seen.failsPaidSigned !== 1 || !first.isError) fail(`${origin}: the first call must sign once and draw the 500 (signed ${seen.failsPaidSigned}): ${text(first).slice(0, 300)}`);
          if (await held() !== 0.01) fail(`${origin}: the sent payment must be held`);
          writeFileSync(clock, String(14 * MIN));
          const inside = await call("2");
          if (seen.failsPaidSigned !== 1 || !/session budget exhausted/.test(text(inside))) fail(`${origin}: inside validBefore + 10 min the hold must refuse the next call unsigned: ${text(inside).slice(0, 300)}`);
          writeFileSync(clock, String(16 * MIN));
          const after = await call("3");
          return { firstText: text(first), afterText: text(after), signed: seen.failsPaidSigned, heldAfter: await held() };
        } finally { await c.close().catch(() => {}); }
      };
      try {
        const own = await runHold("https://agent402.tools");
        if (!/released, never charged/.test(own.firstText)) fail(`the default host's failure must say the hold is released when the authorization expires: ${own.firstText.slice(0, 300)}`);
        if (own.signed !== 2 || /session budget exhausted/.test(own.afterText)) fail(`default host: past validBefore + 10 min the hold must be released and the next call signed (signed ${own.signed}): ${own.afterText.slice(0, 300)}`);
        if (own.heldAfter !== 0.01) fail(`default host: only the new call's payment is held (held ${own.heldAfter})`);
        const look = await runHold("https://agent402.tools.evil.example");
        if (!/for this session/.test(look.firstText)) fail(`a look-alike origin keeps the session hold note: ${look.firstText.slice(0, 300)}`);
        if (look.signed !== 1 || !/session budget exhausted/.test(look.afterText) || look.heldAfter !== 0.01) fail(`a look-alike origin keeps the session hold (signed ${look.signed}, held ${look.heldAfter}): ${look.afterText.slice(0, 300)}`);
        console.log("the default host's 500 is held until validBefore + 10 min, then released; a look-alike origin keeps the session hold ✓");
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }

    // Defaults: the per-call ceiling is $5 unless set, and there is no session
    // budget. A $3.30 quote and a $5 quote are paid; a $6 quote (on a route
    // listed at $0.01) is refused before anything is signed, naming the price,
    // the ceiling and how to raise or turn it off.
    const pay = (c, slug) => c.callTool({ name: "catalog.call", arguments: { slug, params: { text: "x" } } });
    {
      const defaults = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_BUDGET: "" });
      try {
        seen.signed = 0;
        const pro = await pay(defaults, "pro");
        if (pro.isError || seen.signed !== 1) fail(`a default server pays a $3.30 call: ${text(pro).slice(0, 300)}`);
        const five = await pay(defaults, "hinted");
        if (five.isError || seen.signed !== 2) fail(`a default server pays a $5 quote, at the ceiling: ${text(five).slice(0, 300)}`);
        const r = await pay(defaults, "big");
        const t = text(r);
        if (seen.signed !== 2 || !r.isError || !/\$6/.test(t) || !/AGENT402_MAX_PER_CALL \$5/.test(t) || !/0 or off/.test(t) || !/Nothing was signed/.test(t)) fail(`the default $5 ceiling refuses a $6 quote before signing and names the price, the ceiling and how to raise or turn it off: ${t.slice(0, 400)}`);
        const info = JSON.parse(text(await defaults.callTool({ name: "get_payment_info", arguments: {} })));
        const sc = info.spendControls;
        if (!(sc?.maxPerCallUsd === 5 && sc?.sessionBudgetUsd === "unlimited" && sc?.remainingUsd === "unlimited")) fail(`a $5 default per-call ceiling and no default session budget expected: ${JSON.stringify(sc)}`);
        console.log("default caps: $5 per call (a $5 quote paid, a $6 quote refused before signing), no session budget ✓");
      } finally { await defaults.close().catch(() => {}); }
      // 0 and off turn the per-call ceiling off: the $6 quote is paid.
      for (const v of ["0", "off", " OFF "]) {
        const c = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_MAX_PER_CALL: v, AGENT402_BUDGET: "" });
        try {
          const before = seen.signed;
          const r = await pay(c, "big");
          if (r.isError || seen.signed !== before + 1) fail(`AGENT402_MAX_PER_CALL=${JSON.stringify(v)} turns the ceiling off and pays a $6 quote: ${text(r).slice(0, 300)}`);
          const info = JSON.parse(text(await c.callTool({ name: "get_payment_info", arguments: {} })));
          if (info.spendControls?.maxPerCallUsd !== "unlimited") fail(`AGENT402_MAX_PER_CALL=${JSON.stringify(v)} reads as no per-call cap: ${JSON.stringify(info.spendControls)}`);
        } finally { await c.close().catch(() => {}); }
      }
      console.log("AGENT402_MAX_PER_CALL=0 or off turns the per-call ceiling off ✓");
      // A value that does not parse keeps the $5 default (fail closed) and
      // names the variable once on stderr.
      for (const v of ["abc", "-1", "NaN", "", "  ", "5usd"]) {
        const c = new Client({ name: "agent402-mcp-captest", version: "0.0.0" });
        const t = new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp", "index.js")], env: { ...process.env, AGENT402_URL: STUB, AGENT_KEY: "0x" + "11".repeat(32), SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_BUDGET: "", AGENT402_MAX_PER_CALL: v }, stderr: "pipe" });
        let err = "";
        t.stderr.on("data", (d) => { err += d; });
        await c.connect(t);
        try {
          const before = seen.signed;
          const r = await pay(c, "big");
          if (!r.isError || seen.signed !== before || !/AGENT402_MAX_PER_CALL \$5/.test(text(r))) fail(`AGENT402_MAX_PER_CALL=${JSON.stringify(v)} keeps the $5 ceiling: ${text(r).slice(0, 300)}`);
          const warnings = err.split("\n").filter((l) => /AGENT402_MAX_PER_CALL=.* is not a USD amount, 0 or "off"; keeping the default \(\$5 per call\)/.test(l));
          if (warnings.length !== 1) fail(`AGENT402_MAX_PER_CALL=${JSON.stringify(v)} is named once on stderr: ${err.slice(0, 400)}`);
        } finally { await c.close().catch(() => {}); }
      }
      console.log("a malformed AGENT402_MAX_PER_CALL keeps the $5 ceiling and warns once on stderr ✓");
      // A per-call cap the operator sets refuses and names the setting.
      const capped = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_MAX_PER_CALL: "4", AGENT402_BUDGET: "" });
      try {
        const before = seen.signed;
        const r = await pay(capped, "hinted");
        if (seen.signed !== before || !r.isError || !/AGENT402_MAX_PER_CALL/.test(text(r))) fail(`a $4 cap the operator set refuses a $5 quote and names the setting: ${text(r).slice(0, 300)}`);
        console.log("a per-call cap the operator sets refuses a $5 quote and names AGENT402_MAX_PER_CALL ✓");
      } finally { await capped.close().catch(() => {}); }
      const off = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_BUDGET: "off" });
      try {
        const info = JSON.parse(text(await off.callTool({ name: "get_payment_info", arguments: {} })));
        if (info.spendControls?.sessionBudgetUsd !== "unlimited" || info.spendControls?.remainingUsd !== "unlimited") fail(`AGENT402_BUDGET=off turns the session budget off: ${JSON.stringify(info.spendControls)}`);
        console.log("AGENT402_BUDGET=off turns the default session budget off ✓");
      } finally { await off.close().catch(() => {}); }
      // The default covers every fixed price in the catalog the e2e server
      // serves (/api/pricing), so a pricier tool forces a decision here.
      const pricing = await (await fetch(`${API}/api/pricing`)).json();
      const fixed = pricing.endpoints.map((e) => (/^\$\d+(\.\d+)?$/.test(String(e.price).trim()) ? Number(String(e.price).trim().slice(1)) : 0));
      const dearest = Math.max(...fixed);
      if (!(dearest > 0 && dearest <= 5)) fail(`the $5 default per-call ceiling must cover the dearest fixed catalog price $${dearest}`);
      console.log(`the $5 default covers the dearest fixed catalog price ($${dearest}) ✓`);
    }
    await new Promise((r) => stub.close(r));
  }

  console.log("\nMCP e2e: all assertions passed");
} finally {
  await client.close().catch(() => {});
  api.kill("SIGKILL");
}
process.exit(0);

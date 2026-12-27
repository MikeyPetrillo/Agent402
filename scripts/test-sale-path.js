#!/usr/bin/env node
// Arrival path of a paid call (src/sale-path.js), the operator cohort view and
// the Gateway test buyer's classification, offline.
//
//   node scripts/test-sale-path.js
//
// Module half (a ledger file written by a build before the path column):
//   - old rows read "unknown"; new rows carry "mcp", a package token or "http"
//   - salesByPath groups by path with sales, revenue and distinct payers
//   - a payer on the Gateway test buyer address is ours: its gateway-batched
//     row in the old file is swept internal at boot, and a new one records
//     internal, so neither counts as external batched revenue
//   - cohorts: 120 tools in a day is a sweep, a 3-hourly poller on two tools
//     is not, and the organic series drops the first and keeps the second
// Booted half (the REAL server, x402 paywall on, stub facilitator): a
// connector loopback call, an agent402-client call and a bare call each book
// their path on the ledger, /__operator/sales.json groups them, the failure
// monitor counts outcomes per path on /__operator/tool-failures.json, and
// /__operator/cohorts.json is operator-only. Nothing new reaches public
// surfaces.
// The ledger is checked through its SQLite file, and the booted server buys
// with fixed nonces: with a state database the ledger is a table that ignores
// SALES_LEDGER_DB, and Redis from an earlier run replays or refuses the same
// credentials. Both are off for this process and its child.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const TMP = mkdtempSync(join(tmpdir(), "sale-path-"));
const FILE = join(TMP, "sales.db");
const GW_TEST_BUYER = "0x80665a362793b4b67b2ec58f5dd8f0006e5560c7";
const OLD = "0x00000000000000000000000000000000000a0001";

// ---- the file a build before the column wrote ---------------------------------
{
  const f = new Database(FILE);
  f.exec(`CREATE TABLE sales (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, slug TEXT NOT NULL, price_usd REAL NOT NULL, rail TEXT NOT NULL, network TEXT, payer TEXT, tx TEXT, internal INTEGER NOT NULL, wire TEXT, quote_usd REAL, response_sha256 TEXT, attest_uid TEXT, attest_tx TEXT)`);
  const ins = f.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire) VALUES (?,?,?,?,?,?,?,?,?)");
  ins.run(Date.now() - 3600_000, "hash", 0.002, "usdc", "base", OLD, "0xold1", 0, "x402");
  ins.run(Date.now() - 3000_000, "uuid", 0.001, "usdc", "base", GW_TEST_BUYER, "gw-transfer-1", 0, "gateway-batched");
  f.close();
}
process.env.SALES_LEDGER_DB = FILE;
// The connector marker carries a per-process secret (src/mcp-loopback.js); the
// booted server below inherits this one, the in-process modules read it too.
const MCP_MARKER = `mcp;k=${(process.env.MCP_LOOPBACK_TEST_SECRET = "5a".repeat(24))}`;
const sp = await import("../src/sale-path.js");
const sl = await import("../src/sales-ledger.js");
const { OUR_EVM_WALLETS } = await import("../src/revenue-live.js");

// ---- the path of a request ------------------------------------------------------
{
  const req = (headers, addr = "203.0.113.9") => ({ headers, socket: { remoteAddress: addr } });
  ok(sp.salePathOf(req({ "x-agent402-via": MCP_MARKER }, "127.0.0.1")) === "mcp", "the connector's marker on a loopback socket reads mcp");
  ok(sp.salePathOf(req({ "x-agent402-via": "mcp" }, "127.0.0.1")) === "http", "a marker without the secret on a loopback socket is plain http");
  ok(sp.salePathOf(req({ "x-agent402-via": `mcp;k=${"00".repeat(24)}` }, "127.0.0.1")) === "http", "a marker with the wrong secret is plain http");
  ok(sp.salePathOf(req({ "x-agent402-via": MCP_MARKER, "user-agent": "agent402-client/0.8.21" }, "::ffff:127.0.0.1")) === "mcp", "the loopback marker wins over a User-Agent");
  ok(sp.salePathOf(req({ "x-agent402-via": MCP_MARKER })) === "http", "the marker from a remote socket is plain http");
  ok(sp.salePathOf(req({ "user-agent": "agent402-client/0.8.21" })) === "agent402-client/0.8.21", "an agent402-client User-Agent books its product token");
  ok(sp.salePathOf(req({ "user-agent": "agent402-agent-loop-tools/0.1.13 agent402-client/0.8.21" })) === "agent402-agent-loop-tools/0.1.13", "an adapter built on the client books the adapter's own token");
  ok(sp.salePathOf(req({ "user-agent": "agent402-mcp/0.13.23" })) === "agent402-mcp/0.13.23", "the stdio MCP package books its token");
  ok(sp.salePathOf(req({ "user-agent": "curl/8.7.1" })) === "http" && sp.salePathOf(req({})) === "http", "any other User-Agent, or none, is http");
  ok(sp.salePathOf(req({ "user-agent": "agent402-unknown/1.0" })) === "http", "an unlisted package-looking token is http");
  ok(sp.salePathOf(req({ "user-agent": `agent402-client/${"9".repeat(60)}` })) === null || sp.salePathOf(req({ "user-agent": `agent402-client/${"9".repeat(60)}` })).length <= 40, "a stored token is at most 40 characters");
  ok(sp.cleanSalePath("agent402-client/0.8.21<script>") === null && sp.cleanSalePath("http") === "http" && sp.cleanSalePath("weird") === null, "only a fixed word or a well-formed package token is stored");
  ok(sp.salePathGroup(null) === "unknown" && sp.salePathGroup("agent402-client/0.8.21") === "agent402-client" && sp.salePathGroup("mcp") === "mcp", "groups: unknown, package name, mcp");
  // The run key a sale is booked under: read only beside its proof.
  const RK = "7a".repeat(16);
  const genuine = req({ "x-agent402-via": MCP_MARKER, "x-agent402-via-run": RK }, "127.0.0.1");
  ok(sp.saleRunKeyOf(genuine) === RK && genuine.headers["x-agent402-via-run"] === undefined, "the connector's genuine replay books its task run's key, and the header is removed");
  const forged = req({ "x-agent402-via-run": RK }, "127.0.0.1");
  ok(sp.saleRunKeyOf(forged) === null && forged.headers["x-agent402-via-run"] === undefined, "a run key with no marker books none, and the header is removed");
  ok(sp.saleRunKeyOf(req({ "x-agent402-via": `mcp;k=${"00".repeat(24)}`, "x-agent402-via-run": RK }, "127.0.0.1")) === null && sp.saleRunKeyOf(req({ "x-agent402-via": MCP_MARKER, "x-agent402-via-run": RK })) === null, "a wrong secret or a remote socket books none");
  ok(sp.saleRunKeyOf(req({ "x-agent402-via": MCP_MARKER, "x-agent402-via-run": "not-a-key" }, "127.0.0.1")) === null, "a value that is not a run key books none");
  ok(sp.saleRunKeyOf({ headers: {}, socket: {}, asyncJobLoopback: true, asyncRunKey: RK }) === RK && sp.saleRunKeyOf({ headers: {}, socket: {}, asyncRunKey: RK }) === null, "an async job's genuine replay books its run's key; without the job's token, none");
  const pkgs = ["client", "mcp", "openclaw", ...["agentkit", "ai-sdk", "anthropic-tools", "eliza", "google-adk", "langchain", "llamaindex", "openai-agents", "openai-tools", "strands", "virtuals-game"].map((a) => `adapters/${a}`)];
  for (const d of pkgs) {
    const name = JSON.parse(readFileSync(new URL(`../${d}/package.json`, import.meta.url), "utf8")).name;
    ok(sp.CLIENT_PACKAGES.includes(name), `${name} is on the package list`);
  }
  // Each adapter's User-Agent constant is its own name and current version
  // (the client reads VERSION, the mcp package reads its manifest).
  for (const a of ["agentkit", "ai-sdk", "anthropic-tools", "eliza", "google-adk", "langchain", "llamaindex", "openai-agents", "openai-tools", "strands", "virtuals-game"]) {
    const pkg = JSON.parse(readFileSync(new URL(`../adapters/${a}/package.json`, import.meta.url), "utf8"));
    const src = readFileSync(new URL(`../adapters/${a}/index.js`, import.meta.url), "utf8");
    const ua = (/const USER_AGENT = "([^"]+)";/.exec(src) || [])[1];
    const used = /"User-Agent": USER_AGENT/.test(src) || /new Agent402\(\{ userAgent: USER_AGENT/.test(src);
    ok(ua === `${pkg.name}/${pkg.version}` && used, `${a}: sends ${pkg.name}/${pkg.version} (${ua})`);
  }
  const py = readFileSync(new URL("../adapters/langchain-py/agent402_structured_tools/__init__.py", import.meta.url), "utf8");
  ok(/_USER_AGENT = f"agent402-structured-tools-py\/\{__version__\}"/.test(py) && (py.match(/"User-Agent": _USER_AGENT/g) || []).length === 2 && (py.match(/requests\.(?:get|post)\(/g) || []).length === 2, "langchain-py sends agent402-structured-tools-py/<version> on every request");
  const gamePy = readFileSync(new URL("../adapters/virtuals-game-py/agent402_worker_functions/__init__.py", import.meta.url), "utf8");
  ok(sp.CLIENT_PACKAGES.includes("agent402-worker-functions-py") && /_USER_AGENT = f"agent402-worker-functions-py\/\{__version__\}"/.test(gamePy) && (gamePy.match(/"User-Agent": _USER_AGENT/g) || []).length === 2, "virtuals-game-py sends agent402-worker-functions-py/<version> on every request, a listed token");
  const mcpSrc = readFileSync(new URL("../mcp/index.js", import.meta.url), "utf8");
  ok(/h\.set\("user-agent", `agent402-mcp\/\$\{VERSION\}`\)/.test(mcpSrc), "the stdio MCP package sends agent402-mcp/<version>");
}

// ---- the Gateway test buyer is ours --------------------------------------------
ok(OUR_EVM_WALLETS.has(GW_TEST_BUYER), "the Gateway test buyer is in OUR_EVM_WALLETS");
{
  const g0 = sl.gatewayBatchedPayments();
  ok(g0.count === 1 && g0.externalCount === 0, `its pre-existing gateway-batched row was swept internal at boot (${JSON.stringify(g0)})`);
  sl.recordSale({ slug: "uuid", priceUsd: 0.001, rail: "usdc", network: "eip155:8453", payer: GW_TEST_BUYER.toUpperCase().replace("0X", "0x"), tx: "gw-transfer-2", wire: "gateway-batched", via: "agent402-client/0.8.21" });
  const g1 = sl.gatewayBatchedPayments();
  ok(g1.count === 2 && g1.externalCount === 0 && g1.externalUsd === 0, `a new batched buy from it records internal (${JSON.stringify(g1)})`);
}

// ---- old rows read unknown; new rows carry their path ----------------------------
{
  const A = "0x00000000000000000000000000000000000a0002", B = "0x00000000000000000000000000000000000a0003";
  sl.recordSale({ slug: "hash", priceUsd: 0.01, rail: "usdc", network: "base", payer: A, tx: "0xp1", wire: "x402", via: "mcp" });
  sl.recordSale({ slug: "hash", priceUsd: 0.01, rail: "usdc", network: "base", payer: B, tx: "0xp2", wire: "x402", via: "mcp" });
  sl.recordSale({ slug: "uuid", priceUsd: 0.02, rail: "usdc", network: "base", payer: A, tx: "0xp3", wire: "x402", via: "agent402-client/0.8.20" });
  sl.recordSale({ slug: "uuid", priceUsd: 0.02, rail: "usdc", network: "base", payer: A, tx: "0xp4", wire: "x402", via: "agent402-client/0.8.21" });
  sl.recordSale({ slug: "uuid", priceUsd: 0.03, rail: "usdc", network: "base", payer: B, tx: "0xp5", wire: "x402", via: "http" });
  sl.recordSale({ slug: "uuid", priceUsd: 0.03, rail: "usdc", network: "base", payer: B, tx: "0xp6", wire: "x402", via: "agent402-client/1.0<bad>" });
  const raw = new Database(FILE, { readonly: true });
  const vias = raw.prepare("SELECT tx, via FROM sales ORDER BY id").all();
  raw.close();
  ok(vias.find((r) => r.tx === "0xold1")?.via === null, "a row written before the column has no path");
  ok(vias.find((r) => r.tx === "0xp4")?.via === "agent402-client/0.8.21" && vias.find((r) => r.tx === "0xp1")?.via === "mcp", "new rows store the path");
  ok(vias.find((r) => r.tx === "0xp6")?.via === null, "a malformed path is not stored");
  const bp = sl.salesByPath({ days: 30 });
  ok(bp.unknown?.sales === 2 && bp.unknown?.payers === 2, `old rows and unstorable paths read "unknown" (${JSON.stringify(bp.unknown)})`);
  ok(bp.mcp?.sales === 2 && bp.mcp?.payers === 2 && bp.mcp?.revenueUsd === 0.02, `mcp: 2 sales, 2 payers, $0.02 (${JSON.stringify(bp.mcp)})`);
  ok(bp["agent402-client"]?.sales === 2 && bp["agent402-client"]?.payers === 1 && bp["agent402-client"]?.versions?.["agent402-client/0.8.20"] === 1, `one client path across versions, payers counted once (${JSON.stringify(bp["agent402-client"])})`);
  ok(bp.http?.sales === 1 && !("versions" in bp.http), "http is its own path");
  const sum = sl.salesSummary({ detailed: true });
  ok(sum.byPath?.mcp?.sales === 2, "the operator summary carries byPath");
  ok(!("byPath" in sl.salesSummary()), "the public summary does not");
}

// ---- cohorts ----------------------------------------------------------------------
{
  const raw = new Database(FILE);
  const ins = raw.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire) VALUES (?,?,?,?,?,?,?,0,'x402')");
  const SWEEPER = "0x00000000000000000000000000000000000c0001", POLLER = "0x00000000000000000000000000000000000c0002";
  const now = Date.now();
  const dayStart = Math.floor((now - 2 * 86_400_000) / 86_400_000) * 86_400_000;
  raw.transaction(() => {
    for (let i = 0; i < 120; i++) ins.run(dayStart + 3_600_000 + i * 60_000, `tool-${i}`, 0.01, "usdc", "base", SWEEPER, `0xs${i}`);
    for (let h = 0; h < 6 * 24; h += 3) ins.run(now - 6 * 86_400_000 + h * 3_600_000, h % 2 ? "stock-quote" : "crypto-price", 0.005, "usdc", "base", POLLER, `0xq${h}`);
  })();
  raw.close();
  const c = sl.salesCohorts({ days: 30, fresh: true });
  const sw = c.wallets.find((w) => w.payer === SWEEPER);
  ok(sw && sw.kind === "sweep" && sw.maxToolsInDay === 120 && sw.tools === 120 && sw.calls === 120 && sw.usd === 1.2 && sw.firstSeen && sw.lastSeen, `120 tools in a day is a sweep (${JSON.stringify(sw)})`);
  ok(!c.wallets.some((w) => w.payer === POLLER), "a 3-hourly poller on two tools is not listed");
  const sweepDay = new Date(dayStart).toISOString().slice(0, 10);
  const d = c.daily.find((x) => x.day === sweepDay);
  ok(d && d.cohortSales === 120 && d.organicSales === d.sales - 120, `the organic series drops the sweeper's day (${JSON.stringify(d)})`);
  const pollerSales = c.daily.reduce((n, x) => n + x.organicSales, 0);
  ok(pollerSales >= 48, `the organic series keeps the poller's calls (${pollerSales} organic sales)`);
  ok(c.thresholds.toolsPerDay === 29 && c.window.days === 30, "default thresholds: more than 29 tools (the decide sweep rule), a 30-day window");
  const capped = sl.salesCohorts({ days: 400, fresh: true });
  ok(capped.window.days === 30, "the window is bounded at 30 days");
  const loose = sl.salesCohorts({ days: 30, toolsPerDay: 200, fresh: true });
  ok(!loose.wallets.some((w) => w.payer === SWEEPER), "the tools threshold is configurable");
  const burst = sl.salesCohorts({ days: 30, toolsPerDay: 500, callsPerHour: 50, fresh: true });
  ok(burst.wallets.find((w) => w.payer === SWEEPER)?.kind === "burst", "more than M calls in one hour is a burst");
  const cached = sl.salesCohorts({ days: 30 });
  ok(cached === sl.salesCohorts({ days: 30 }), "a repeat read inside the cache window is served from the cache");
  // The public decide figures still count the sweeper as external (owner rule).
  ok(sl.salesSummary().totals.external.sales >= 120, "public totals stay unadjusted");
}

// ---- booted half -------------------------------------------------------------------
let B = "";
let FAC_PORT = 0;
const OP = "test-sale-path-operator-token-0123456789";
const TX = `0x${"5a".repeat(32)}`;
const BOOT_DB = join(TMP, "boot-sales.db");
let proc = null, facilitator = null;
let srv = null;
facilitator = createServer((req, res) => {
  let b = ""; req.on("data", (c) => { b += c; });
  req.on("end", () => {
    const reply = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/rpc") return reply({ jsonrpc: "2.0", id: 1, result: "0x" + (1_000_000_000).toString(16).padStart(64, "0") });
    let parsed = {}; try { parsed = b ? JSON.parse(b) : {}; } catch { /* ignore */ }
    const payer = parsed.paymentPayload?.payload?.authorization?.from;
    if (req.url === "/verify") return reply({ isValid: true, payer });
    if (req.url === "/settle") return reply({ success: true, transaction: TX, network: "eip155:8453", payer });
    reply({});
  });
});
// Port 0 everywhere, each port read back (scripts/lib/boot-server.js for the server).
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
FAC_PORT = facilitator.address().port;
const cleanup = () => { try { proc?.kill("SIGKILL"); } catch { /* */ } facilitator?.close(); rmSync(TMP, { recursive: true, force: true }); };
try {
  srv = await bootServer({
    env: { FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
      FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, AGENT402_BASE_RPC: `http://127.0.0.1:${FAC_PORT}/rpc`, PAYMENT_NETWORKS: "base",
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", POSTHOG_API_KEY: "", STATE_DATABASE_URL: "",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
      AGENT402_OPERATOR_TOKEN: OP, REFUND_DB_DIR: TMP, SALES_LEDGER_DB: BOOT_DB, HANGUP_FORGIVE_FILE: join(TMP, "hangup.json") },
    stores: false, timeoutMs: 60_000,
  });
  proc = srv.child;
  B = srv.url;
  ok(true, "paid server booted");
  const unpaid = await fetch(`${B}/api/uuid`);
  ok(unpaid.status === 402, `unpaid uuid -> 402 (got ${unpaid.status})`);
  const accepted = (JSON.parse(Buffer.from(unpaid.headers.get("payment-required"), "base64").toString("utf-8")).accepts || []).find((a) => a.network === "eip155:8453" && a.scheme === "exact");
  let nonceN = 0;
  const credential = (payer) => Buffer.from(JSON.stringify({
    x402Version: 2, resource: accepted.resource, accepted,
    payload: { signature: "0x" + "11".repeat(65), authorization: { from: payer, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + (0x7000 + ++nonceN).toString(16).padStart(64, "0") } },
  })).toString("base64");
  const buy = (payer, headers) => fetch(`${B}/api/uuid`, { headers: { "payment-signature": credential(payer), ...headers } });
  // The connector's loopback: the marker the connector sets (src/mcp-mpp.js), on a local socket.
  // r1 names a task run's key beside the marker (as a task's replay does);
  // r3 names one with no marker (caller text).
  const RUN = "7b".repeat(16);
  const r1 = await buy("0x00000000000000000000000000000000000b0001", { "x-agent402-via": MCP_MARKER, "x-agent402-via-run": RUN, "user-agent": "node" });
  const r2 = await buy("0x00000000000000000000000000000000000b0002", { "user-agent": "agent402-client/0.8.21" });
  const r3 = await buy("0x00000000000000000000000000000000000b0003", { "user-agent": "curl/8.7.1", "x-agent402-via-run": RUN });
  ok(r1.status === 200 && r2.status === 200 && r3.status === 200, `three paid calls answered 200 (${r1.status}, ${r2.status}, ${r3.status})`);
  let rows = [];
  await waitUntil(() => {
    try { const d = new Database(BOOT_DB, { readonly: true }); rows = d.prepare("SELECT payer, via, run_key FROM sales WHERE slug = 'uuid' ORDER BY id").all(); d.close(); } catch { rows = []; }
    return rows.length >= 3;
  }, { stepMs: 100 });
  const viaOf = (p) => rows.find((r) => r.payer === p)?.via;
  const runOf = (p) => rows.find((r) => r.payer === p)?.run_key;
  ok(runOf("0x00000000000000000000000000000000000b0001") === RUN, `the loopback call books its task run's key (${runOf("0x00000000000000000000000000000000000b0001")})`);
  ok(runOf("0x00000000000000000000000000000000000b0003") === null && runOf("0x00000000000000000000000000000000000b0002") === null, "a direct call books none, whatever header it sends");
  ok(viaOf("0x00000000000000000000000000000000000b0001") === "mcp", `the loopback call books mcp (${viaOf("0x00000000000000000000000000000000000b0001")})`);
  ok(viaOf("0x00000000000000000000000000000000000b0002") === "agent402-client/0.8.21", `the client call books its token (${viaOf("0x00000000000000000000000000000000000b0002")})`);
  ok(viaOf("0x00000000000000000000000000000000000b0003") === "http", `the bare call books http (${viaOf("0x00000000000000000000000000000000000b0003")})`);
  const auth = { "x-operator-token": OP };
  const sales = await (await fetch(`${B}/__operator/sales.json`, { headers: auth })).json();
  ok(sales.byPath?.mcp?.sales === 1 && sales.byPath?.["agent402-client"]?.sales === 1 && sales.byPath?.http?.sales === 1 && sales.byPath.mcp.payers === 1, `sales.json groups the three paths (${JSON.stringify(sales.byPath)})`);
  const tf = await (await fetch(`${B}/__operator/tool-failures.json`, { headers: auth })).json();
  ok(tf.byPath?.mcp?.day?.outside?.ok >= 1 && tf.byPath?.["agent402-client"]?.day?.outside?.ok >= 1 && tf.byPath?.http?.day && typeof tf.byPath.http.day.outsideErrors === "number", `tool-failures.json counts outcomes per path (${JSON.stringify(Object.keys(tf.byPath || {}))})`);
  const coh = await fetch(`${B}/__operator/cohorts.json`, { headers: auth });
  const cj = await coh.json();
  ok(coh.status === 200 && Array.isArray(cj.wallets) && Array.isArray(cj.daily) && cj.thresholds?.toolsPerDay === 29, "cohorts.json answers the operator");
  ok((await fetch(`${B}/__operator/cohorts.json`)).status === 404, "cohorts.json is 404 without the operator token");
  const pub = [await (await fetch(`${B}/api/stats`)).text(), await (await fetch(`${B}/api/gateway-status`)).text()].join("\n");
  ok(!/byPath|agent402-client\/0\.8|organicSales|cohortSales/.test(pub), "nothing of it reaches the public stats or gateway status");
  // The connector really sends that marker on its loopback (the caller path).
  const mpp = readFileSync(new URL("../src/mcp-mpp.js", import.meta.url), "utf8");
  ok(/\.\.\.mcpLoopbackHeaders\(\{ callId, runKey(, \w+)* \}\)/.test(mpp), "src/mcp-mpp.js sets the marker the ledger reads (with the paid replay's call id and a task run's key)");
} catch (e) {
  ok(false, e?.stack || String(e));
  for (const l of (srv?.log() || "").split("\n").filter((x) => x.trim()).slice(-25)) console.error("  server:", l.slice(0, 400));
}
cleanup();
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

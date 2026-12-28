// The stock-data switch on real boots (src/tools/stock-provider.js).
//
//   1. FREE_MODE, no provider (the default): the stock tools and the packs that
//      run them are absent from every listing surface (catalog, /api/pricing,
//      /openapi.json, llms.txt, llms-full.txt, /.well-known/x402, the sitemap,
//      /tools, /skills, the skill-pack index, /api/find, the MCP tool and
//      prompt lists, catalog.search), their pages are 404, and their routes
//      answer 503 not-offered.
//   2. Paid mode, no provider: the same routes answer that 503 with no payment
//      challenge (ahead of every gate), while a priced route still asks 402.
//   3. FREE_MODE, provider on (databento against a local stub through
//      scripts/lib/databento-stub-preload.js, so no market-data host is
//      reached): stock-history and the packs that run it alone are back, its
//      published example answers 200 with its documented fields and the
//      venues notice; stock-quote, market.quote and the quote packs stay
//      unlisted and answer 503.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { bootServer } from "./lib/boot-server.js";
import { STOCK_SLUGS } from "../src/tools/stock-provider.js";
import { STOCK_CORE_PACK_SLUGS as STOCK_PACK_SLUGS, STOCK_TRIMMED_PACK_SLUGS, STOCK_SERVED_PACK_SLUGS, PACK_PRICE_TABLE, PACK_PRICES_WITHOUT_STOCK } from "../src/skills.js";
import { waitUntil } from "./lib/wait-until.js";

// The kit's published examples as the databento provider publishes them.
process.env.STOCK_DATA_PROVIDER = "databento";
const { FINANCE_TOOLS } = await import("../src/tools/finance-kit.js");
delete process.env.STOCK_DATA_PROVIDER;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const servers = [];
let facilitator = null, dbStub = null;
const cleanup = () => { for (const s of servers) s.child.kill("SIGKILL"); facilitator?.close(); dbStub?.close(); };
process.on("exit", cleanup);

const BASE_ENV = { X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", POSTHOG_API_KEY: "",
  AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999", STOCK_DATA_PROVIDER: "", DATABENTO_API_KEY: "" };
async function boot(label, env, args = []) {
  const srv = await bootServer({ env: { ...BASE_ENV, A2A_ENDPOINT: "on", ...env }, stores: label, args, timeoutMs: 180_000 });
  servers.push(srv);
  return { base: srv.url, child: srv.child, log: srv.log };
}
/** A script run against a boot (asynchronous: the boot lives in a child). */
function runAgainst(script, base, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, TARGET_URL: base, MCP_CHECK_TARGET: "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
    child.on("exit", (status) => { clearTimeout(timer); resolve({ status, out }); });
  });
}
const failLines = (out) => out.split("\n").filter((l) => /^(FAIL|  (price|dead|exact|first))/.test(l)).slice(0, 8).join(" | ");
const mcp = async (base, method, params = {}) => (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).text();

const TOOL_RE = new RegExp(`\\b(${[...STOCK_SLUGS].join("|")})\\b`);
const PACK_RE = new RegExp(`\\b(${[...STOCK_PACK_SLUGS].join("|")})\\b`);
const NAMES_RE = new RegExp(`${TOOL_RE.source}|${PACK_RE.source}|market\\.quote|databento`, "i");
const SURFACES = ["/api/pricing", "/openapi.json", "/llms.txt", "/llms-full.txt", "/.well-known/x402", "/sitemap.xml", "/tools", "/skills", "/api/skill-packs.json",
  "/api/find?q=stock+quote+for+AAPL", "/api/find?q=price+an+option+on+a+stock", "/", "/docs", "/pricing", "/blog", "/.well-known/agent.json", "/api/index"];

try {
  // --- 1. FREE_MODE, no provider -------------------------------------------
  {
    const { base, child } = await boot("stock-off", { FREE_MODE: "true" });
    const leaks = [];
    for (const p of SURFACES) {
      const r = await fetch(`${base}${p}`);
      const m = (await r.text()).match(NAMES_RE);
      if (r.status !== 200) leaks.push(`${p} answered ${r.status}`);
      else if (m) leaks.push(`${p}: ${m[0]}`);
    }
    for (const [label, body] of [["tools/list", await mcp(base, "tools/list")], ["prompts/list", await mcp(base, "prompts/list")], ["initialize", await mcp(base, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })]]) {
      const m = body.match(NAMES_RE);
      if (m) leaks.push(`mcp ${label}: ${m[0]}`);
    }
    for (const q of ["stock quote", "stock price history", "options pricing on a stock", "company dossier"]) {
      const body = await mcp(base, "tools/call", { name: "catalog.search", arguments: { query: q } });
      const m = body.match(NAMES_RE);
      if (m) leaks.push(`catalog.search "${q}": ${m[0]}`);
    }
    ok(leaks.length === 0, `no provider: no listing surface names a stock tool, a stock pack or market.quote (${leaks.join("; ") || `${SURFACES.length + 7} surfaces read`})`);
    const pricing = await (await fetch(`${base}/api/pricing`)).json();
    ok((pricing.endpoints || []).length > 300, `control: the catalog is read (${(pricing.endpoints || []).length} entries)`);
    // The packs that still answer their own question are listed without their
    // stock step (the surfaces above already hold them to naming no stock
    // tool), at the rule's price for the tools they keep.
    const rowOf = new Map((pricing.endpoints || []).map((e) => [e.slug, e]));
    const offPriced = [...STOCK_TRIMMED_PACK_SLUGS].filter((s) => Number(String(rowOf.get(`skill-${s}`)?.price || "").replace("$", "")) !== PACK_PRICES_WITHOUT_STOCK[s]);
    ok(STOCK_TRIMMED_PACK_SLUGS.size > 0 && offPriced.length === 0, `no provider: the ${STOCK_TRIMMED_PACK_SLUGS.size} trimmed packs are listed at their price without the stock step (${offPriced.join(", ") || "all"})`);
    const pages = [];
    for (const s of STOCK_TRIMMED_PACK_SLUGS) { const r = await fetch(`${base}/skills/${s}`); if (r.status !== 200) pages.push(`/skills/${s} ${r.status}`); }
    for (const s of STOCK_SLUGS) { const r = await fetch(`${base}/tools/${s}`); if (r.status !== 404) pages.push(`/tools/${s} ${r.status}`); }
    for (const s of STOCK_PACK_SLUGS) { const r = await fetch(`${base}/skills/${s}`); if (r.status !== 404) pages.push(`/skills/${s} ${r.status}`); }
    ok(pages.length === 0, `no provider: the trimmed packs' pages are served, the stock tool and hidden pack pages are not (${pages.join(", ") || "all as expected"})`);
    const routes = [];
    for (const path of [...[...STOCK_SLUGS].map((s) => `/api/${s}?symbol=AAPL`), ...[...STOCK_PACK_SLUGS].map((s) => `/api/skill/${s}`)]) {
      const r = await fetch(`${base}${path}`, path.includes("/skill/") ? { method: "POST", headers: { "content-type": "application/json" }, body: '{"ticker":"AAPL"}' } : {});
      const b = await r.json().catch(() => ({}));
      // The refusal also points to the marketplace index, where independent
      // sellers list tools a buyer pays for directly (src/licensed-market-data.js).
      const linked = typeof b.directory === "string" && /^https?:\/\/[^/]+\/marketplace\/tools\?q=stock\+/.test(b.directory) && (b.message || "").includes(b.directory) && /Independent sellers/.test(b.message || "") && /responsible for its own data and terms/.test(b.message || "");
      if (!(r.status === 503 && b.error === "not-offered" && /not currently offered/.test(b.message || "") && linked)) routes.push(`${path} ${r.status}${linked ? "" : " (no directory link)"}`);
    }
    ok(routes.length === 0, `no provider: every stock route and pack answers 503 not-offered (${routes.join(", ") || "all"})`);
    // The MCP tool result says the same, for the flagship name and for catalog.call.
    const mcpCall = async (params) => (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) })).text();
    for (const [label, params, q] of [["catalog.call stock-quote", { name: "catalog.call", arguments: { slug: "stock-quote", input: { symbol: "AAPL" } } }, "stock+quote"], ["catalog.call stock-history", { name: "catalog.call", arguments: { slug: "stock-history", input: { symbol: "AAPL" } } }, "stock+price+history"]]) {
      const text = await mcpCall(params);
      ok(/not currently offered on this server\./.test(text) && /Independent sellers/.test(text) && /responsible for its own data and terms/.test(text) && text.includes(`${base}/marketplace/tools?q=${q}`) && /isError\\?"?:\s*true/.test(text),
        `no provider: ${label} over MCP answers not-offered and points to the directory (${text.slice(0, 200)})`);
    }
    // The static docs read true against this state (two-state pack prices
    // read at their no-provider figure), and the independent MCP client
    // expects no market.quote.
    const docs = await runAgainst("scripts/test-docs-truth.js", base);
    ok(docs.status === 0 && /two-state pack prices are read against this server's state \(\d+ lines, stock data provider off\)/.test(docs.out), `no provider: test-docs-truth passes against this boot (${failLines(docs.out) || docs.status})`);
    const cc = await runAgainst("scripts/mcp-client-check.js", base);
    ok(cc.status === 0 && /ok - catalog: .*stock-quote/.test(cc.out) && /ok - market\.quote unlisted/.test(cc.out), `no provider: mcp-client-check passes and checks market.quote refused (${failLines(cc.out) || cc.status})`);
    child.kill("SIGTERM");
  }

  // --- 2. paid mode, no provider: no payment challenge ----------------------
  {
    facilitator = createServer((req, res) => {
      let b = ""; req.on("data", (c) => { b += c; });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/rpc") return res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0" }));
        res.end(JSON.stringify(req.url === "/supported" ? { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} } : {}));
      });
    });
    await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
    const FAC_PORT = facilitator.address().port;
    // The provider is SELECTED with no key: it stays off, and the boot says so once.
    const { base, child, log } = await boot("stock-paid", { STOCK_DATA_PROVIDER: "databento", DATABENTO_API_KEY: "", FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      // The x402 middleware reads the facilitator's kinds at start.
      X402_SYNC_ON_START: "",
      FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, AGENT402_BASE_RPC: `http://127.0.0.1:${FAC_PORT}/rpc`, TRUST_PROXY_HOPS: "1", CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "" });
    // The payment gates are ready once a priced route asks 402 (the facilitator
    // read finishes after /health answers); only then is "no challenge" a finding.
    let priced = null;
    await waitUntil(async () => (priced = await fetch(`${base}/api/crypto-price?coins=bitcoin`)).status === 402, { stepMs: 500 });
    ok(priced.status === 402, `control: a priced route on the same boot asks 402 inside the 60 s deadline (got ${priced.status})`);
    const bad = [];
    for (const path of [...[...STOCK_SLUGS].map((s) => `/api/${s}?symbol=AAPL`), ...[...STOCK_PACK_SLUGS].map((s) => `/api/skill/${s}`)]) {
      for (const method of ["GET", "POST"]) {
        const r = await fetch(`${base}${path}`, method === "POST" ? { method, headers: { "content-type": "application/json" }, body: "{}" } : {});
        const b = await r.json().catch(() => ({}));
        if (!(r.status === 503 && b.error === "not-offered" && !r.headers.get("payment-required") && !r.headers.get("www-authenticate"))) bad.push(`${method} ${path} ${r.status}`);
      }
    }
    ok(bad.length === 0, `paid mode, no provider: the routes answer 503 with no payment challenge (${bad.join(", ") || "all"})`);
    const warned = log().split("\n").filter((l) => l.includes("[stock-provider]") && l.includes("DATABENTO_API_KEY is not set"));
    ok(warned.length === 1, `a provider selected without its key warns once at boot, naming the variable (${warned.length})`);
    child.kill("SIGTERM");
  }

  // --- 3. FREE_MODE, provider on (stubbed upstream) -------------------------
  {
    const bar = (day, close) => JSON.stringify({ hd: { ts_event: String(Date.parse(day) * 1e6) }, open: String(close - 1e9), high: String(close + 1e9), low: String(close - 2e9), close: String(close), volume: "1000" });
    const days = Array.from({ length: 60 }, (_, i) => new Date(Date.UTC(2026, 7, 1 + i)).toISOString().slice(0, 10));
    dbStub = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const url = String(req.url || "");
        const send = (status, text) => { res.writeHead(status, { "content-type": "application/json" }); res.end(text); };
        if (url.startsWith("/v0/metadata.get_dataset_range")) return send(200, JSON.stringify({ end: days.at(-1) }));
        if (url.startsWith("/v0/metadata.get_cost")) return send(200, "0.00001");
        if (url.startsWith("/v0/timeseries.get_range")) return send(200, days.map((d, i) => bar(d, 100e9 + i * 1e9)).join("\n") + "\n");
        send(404, "{}");
      });
    });
    await new Promise((r) => dbStub.listen(0, "127.0.0.1", r));
    const DB_PORT = dbStub.address().port;
    const { base, child } = await boot("stock-on", { FREE_MODE: "true", STOCK_DATA_PROVIDER: "databento", DATABENTO_API_KEY: "db-test-key-not-real", DATABENTO_STUB_URL: `http://127.0.0.1:${DB_PORT}`, DATABENTO_WARM: "off" },
      ["--import", "./scripts/lib/databento-stub-preload.js"]);
    const pricing = await (await fetch(`${base}/api/pricing`)).json();
    const listed = new Set((pricing.endpoints || []).map((e) => e.slug));
    const rowOf = new Map((pricing.endpoints || []).map((e) => [e.slug, e]));
    // Served with a provider: stock-history and the packs whose every stock step is it.
    const missing = ["stock-history", ...[...STOCK_SERVED_PACK_SLUGS].map((s) => `skill-${s}`)].filter((s) => !listed.has(s));
    ok(STOCK_SERVED_PACK_SLUGS.size === 2 && missing.length === 0, `provider on: stock-history and the packs that run it alone are listed (missing: ${missing.join(", ") || "none"})`);
    const unlistedLeaks = ["stock-quote", ...[...STOCK_PACK_SLUGS].map((s) => `skill-${s}`)].filter((s) => listed.has(s));
    ok(unlistedLeaks.length === 0, `provider on: stock-quote and the packs whose answer needs a quote stay unlisted (${unlistedLeaks.join(", ") || "none listed"})`);
    const kitPrice = Object.fromEntries(FINANCE_TOOLS.map((t) => [t.slug, t.price]));
    ok(rowOf.get("stock-history")?.price === kitPrice["stock-history"], "provider on: stock-history is listed at the kit's price");
    const wrongPrice = [...STOCK_TRIMMED_PACK_SLUGS].filter((s) => {
      const row = rowOf.get(`skill-${s}`);
      const want = STOCK_SERVED_PACK_SLUGS.has(s) ? PACK_PRICE_TABLE[s] : PACK_PRICES_WITHOUT_STOCK[s];
      const namesHistory = /stock-history/.test(row?.description || "");
      return Number(String(row?.price || "").replace("$", "")) !== want || /stock-quote/.test(row?.description || "") || namesHistory !== STOCK_SERVED_PACK_SLUGS.has(s);
    });
    ok(wrongPrice.length === 0, `provider on: the stock-history packs are whole at their full price, every other stock pack stays trimmed at its trimmed price, none names stock-quote (${wrongPrice.join(", ") || "all"})`);
    const openapi = await (await fetch(`${base}/openapi.json`)).json();
    ok(openapi.paths?.["/api/stock-history"] && !openapi.paths?.["/api/stock-quote"], "provider on: /openapi.json carries stock-history and not stock-quote");
    ok(!/market\.quote/.test(await mcp(base, "tools/list")), "provider on: the MCP flagship market.quote stays unlisted");
    const t = FINANCE_TOOLS.find((x) => x.slug === "stock-history");
    {
      const r = await fetch(`${base}/api/${t.slug}?${new URLSearchParams(Object.entries(t.discovery.input).map(([k, v]) => [k, String(v)]))}`);
      const body = await r.json().catch(() => ({}));
      const absent = Object.keys(t.discovery.output.example).filter((k) => !(k in body));
      ok(r.status === 200 && absent.length === 0 && body.consolidated === false && /Not consolidated/.test(body.notice || "") && body.delayHours === 24, `provider on: stock-history's published example answers 200 with every documented field and the venues notice (${r.status}; missing: ${absent.join(", ") || "none"})`);
    }
    const offRoutes = [];
    for (const path of ["/api/stock-quote?symbol=AAPL", ...[...STOCK_PACK_SLUGS].map((s) => `/api/skill/${s}`)]) {
      const r = await fetch(`${base}${path}`, path.includes("/skill/") ? { method: "POST", headers: { "content-type": "application/json" }, body: '{"ticker":"AAPL"}' } : {});
      const b = await r.json().catch(() => ({}));
      if (!(r.status === 503 && b.error === "not-offered")) offRoutes.push(`${path} ${r.status}`);
    }
    ok(offRoutes.length === 0, `provider on: stock-quote and the quote packs still answer 503 not-offered (${offRoutes.join(", ") || "all"})`);
    const page = await fetch(`${base}/tools/stock-history`);
    const quotePage = await fetch(`${base}/tools/stock-quote`);
    ok(page.status === 200 && quotePage.status === 404, `provider on: the stock-history page is served, the stock-quote page is not (${page.status}, ${quotePage.status})`);
    ok(!/market\.quote/.test(await mcp(base, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })), "provider on: the connector's instructions do not name market.quote");
    const docs = await runAgainst("scripts/test-docs-truth.js", base);
    ok(docs.status === 0 && /two-state pack prices are read against this server's state \(\d+ lines, stock data provider on\)/.test(docs.out), `provider on: test-docs-truth passes against this boot (${failLines(docs.out) || docs.status})`);
    const cc = await runAgainst("scripts/mcp-client-check.js", base);
    ok(cc.status === 0 && /ok - market\.quote unlisted/.test(cc.out), `provider on: mcp-client-check passes and checks market.quote refused (${failLines(cc.out) || cc.status})`);
    child.kill("SIGTERM");
  }
} catch (e) {
  fail++; console.error(`FAIL - ${e?.stack || e}`);
} finally { cleanup(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

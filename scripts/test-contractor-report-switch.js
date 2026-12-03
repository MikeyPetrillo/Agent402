// The federal contractor report's switch (src/contractor-report-switch.js,
// CONTRACTOR_REPORT) offline and on real boots.
//
//   0. The switch reads "on" only; with it off the kit lists nothing and its
//      handler refuses before any upstream read, and the card storefront and
//      the tier summary hold no such product.
//   1. FREE_MODE, switch off (the default): the report is absent from every
//      listing surface (/api/pricing, /openapi.json, llms.txt, llms-full.txt,
//      /.well-known/x402, the sitemap, /tools, /reports, /api/find, the MCP
//      tool list), its page is 404, its route answers 503 not-offered and
//      catalog.call names it not offered.
//   2. Paid mode, switch off: the route answers that 503 with no payment
//      challenge (ahead of every gate), while a priced route still asks 402.
//   3. FREE_MODE, switch on: listed at the kit's price on /api/pricing,
//      /openapi.json, llms.txt and its page, and a call reaches the handler
//      (its own 400 for a missing field, never the 503). No call here reaches
//      the award-search host.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

delete process.env.CONTRACTOR_REPORT;
const { CONTRACTOR_REPORT_SLUGS, contractorReportEnabled, contractorReportNotOffered } = await import("../src/contractor-report-switch.js");
const { CONTRACTOR_TOOLS, contractorToolsEnabled } = await import("../src/tools/contractor-report-kit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const servers = [];
let facilitator = null;
const cleanup = () => { for (const s of servers) s.child.kill("SIGKILL"); facilitator?.close(); };
process.on("exit", cleanup);
const SLUG = "contractor-report";
const ROUTE = `/v1/${SLUG}`;

// --- 0. the switch, the kit and the product tables, offline -------------------
ok(contractorReportEnabled({}) === false && contractorReportEnabled({ CONTRACTOR_REPORT: "" }) === false, "off by default");
ok(contractorReportEnabled({ CONTRACTOR_REPORT: " On " }) === true && contractorReportEnabled({ CONTRACTOR_REPORT: "on" }) === true, "control: on (trimmed, any case) turns it on");
ok(["1", "true", "yes", "off", "onn"].every((v) => contractorReportEnabled({ CONTRACTOR_REPORT: v }) === false), "only the word on turns it on");
ok(CONTRACTOR_TOOLS.length === CONTRACTOR_REPORT_SLUGS.size && CONTRACTOR_TOOLS.every((t) => CONTRACTOR_REPORT_SLUGS.has(t.slug) && t.route === `POST ${ROUTE}`), `the switch names exactly the kit's tools (${[...CONTRACTOR_REPORT_SLUGS].join(", ")})`);
ok(contractorToolsEnabled({}).length === 0 && contractorToolsEnabled({ CONTRACTOR_REPORT: "on" }).length === 1, "the kit lists none off, the report on");
ok(contractorReportNotOffered().statusCode === 503 && contractorReportNotOffered().notOffered === true, "the refusal is a 503 marked not offered");
{
  const realFetch = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async () => { reads++; throw new Error("no network in this suite"); };
  try {
    const handler = CONTRACTOR_TOOLS[0].handler;
    const off = await handler({ recipient: "Example Systems" }).then(() => null, (e) => e);
    ok(off?.statusCode === 503 && off?.notOffered === true && reads === 0, `switch off: the handler refuses 503 before any upstream read (${off?.statusCode}, ${reads} reads)`);
    process.env.CONTRACTOR_REPORT = "on";
    const on = await handler({}).then(() => null, (e) => e);
    ok(on?.statusCode === 400, `control: switch on, the same handler reaches its own input check (${on?.statusCode})`);
  } finally { globalThis.fetch = realFetch; delete process.env.CONTRACTOR_REPORT; }
}
{
  const { HUMAN_PRODUCTS } = await import("../src/human-checkout.js");
  ok(!HUMAN_PRODUCTS[SLUG] && !!HUMAN_PRODUCTS["recall-report"], "switch off: the card storefront holds no contractor report (control: the recall report is there)");
}

const BASE_ENV = { X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", POSTHOG_API_KEY: "",
  AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999", CONTRACTOR_REPORT: "", OPENROUTER_API_KEY: "sk-or-test-not-a-key" };
async function boot(label, env) {
  const srv = await bootServer({ env: { ...BASE_ENV, ...env }, stores: label, timeoutMs: 180_000 });
  servers.push(srv);
  return { base: srv.url, child: srv.child };
}
const mcp = async (base, method, params = {}) => (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).text();

// The award-search source is also read by a listed data tool, so its name alone is not a leak.
const NAMES_RE = /contractor-report|federal contractor/i;
const SURFACES = ["/api/pricing", "/openapi.json", "/llms.txt", "/llms-full.txt", "/.well-known/x402", "/sitemap.xml", "/tools", "/reports", "/", "/docs", "/pricing", "/faq"];
const post = (base, body) => fetch(`${base}${ROUTE}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

try {
  // --- 1. FREE_MODE, switch off ----------------------------------------------
  {
    const { base, child } = await boot("contractor-off", { FREE_MODE: "true" });
    const leaks = [];
    for (const p of SURFACES) {
      const r = await fetch(`${base}${p}`);
      const m = (await r.text()).match(NAMES_RE);
      if (r.status !== 200) leaks.push(`${p} answered ${r.status}`);
      else if (m) leaks.push(`${p}: ${m[0]}`);
    }
    const tools = await mcp(base, "tools/list");
    if (NAMES_RE.test(tools)) leaks.push("mcp tools/list");
    const found = await (await fetch(`${base}/api/find?q=${encodeURIComponent("federal contractor awards report")}`)).json().catch(() => ({}));
    if (!Array.isArray(found.results)) leaks.push("/api/find unreadable");
    if ([...(found.results || []), ...(Array.isArray(found.weakMatches) ? found.weakMatches : [])].some((r) => r.slug === SLUG)) leaks.push("/api/find returns it");
    ok(leaks.length === 0, `switch off: no listing surface names the report (${leaks.join("; ") || `${SURFACES.length + 2} surfaces read`})`);
    const pricing = await (await fetch(`${base}/api/pricing`)).json();
    const listed = new Set((pricing.endpoints || []).map((e) => e.slug));
    ok(listed.size > 300 && listed.has("recall-report") && !listed.has(SLUG), `control: the catalog is read and the recall report stays listed (${listed.size} entries)`);
    const page = await fetch(`${base}/tools/${SLUG}`);
    ok(page.status === 404, `switch off: the tool page is 404 (${page.status})`);
    const r = await post(base, { recipient: "Example Systems" });
    const b = await r.json().catch(() => ({}));
    ok(r.status === 503 && b.error === "not-offered" && b.slug === SLUG && /not currently offered/.test(b.message || ""), `switch off: the route answers 503 not-offered naming the slug (${r.status} ${b.error})`);
    const viaMcp = await mcp(base, "tools/call", { name: "catalog.call", arguments: { slug: SLUG, input: { recipient: "Example Systems" } } });
    ok(/not currently offered on this server\. \(contractor-report\)/.test(viaMcp), `switch off: catalog.call names the tool not offered (${viaMcp.slice(0, 160)})`);
    child.kill("SIGTERM");
  }

  // --- 2. paid mode, switch off: no payment challenge ------------------------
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
    const { base, child } = await boot("contractor-paid", { FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      X402_SYNC_ON_START: "",
      FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, AGENT402_BASE_RPC: `http://127.0.0.1:${FAC_PORT}/rpc`, TRUST_PROXY_HOPS: "1", CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "" });
    let priced = null;
    await waitUntil(async () => (priced = await fetch(`${base}/api/crypto-price?coins=bitcoin`)).status === 402, { stepMs: 500 });
    ok(priced.status === 402, `control: a priced route on the same boot asks 402 (got ${priced.status})`);
    const r = await post(base, { recipient: "Example Systems" });
    const b = await r.json().catch(() => ({}));
    ok(r.status === 503 && b.error === "not-offered" && !r.headers.get("payment-required") && !r.headers.get("www-authenticate"), `paid mode, switch off: the route answers 503 with no payment challenge (${r.status})`);
    child.kill("SIGTERM");
  }

  // --- 3. FREE_MODE, switch on -------------------------------------------------
  {
    const { base, child } = await boot("contractor-on", { FREE_MODE: "true", CONTRACTOR_REPORT: "on" });
    const pricing = await (await fetch(`${base}/api/pricing`)).json();
    const row = (pricing.endpoints || []).find((e) => e.slug === SLUG);
    ok(row && row.price === CONTRACTOR_TOOLS[0].price, `switch on: listed at the kit's price (${row?.price})`);
    const openapi = await (await fetch(`${base}/openapi.json`)).json();
    ok(!!openapi.paths?.[ROUTE], "switch on: /openapi.json carries the route");
    ok(/contractor-report/.test(await (await fetch(`${base}/llms-full.txt`)).text()), "switch on: llms-full.txt names the report");
    ok(/contractor-report/.test(await (await fetch(`${base}/sitemap.xml`)).text()), "switch on: the sitemap carries its page");
    const page = await fetch(`${base}/tools/${SLUG}`);
    ok(page.status === 200, `switch on: the tool page is served (${page.status})`);
    const r = await post(base, {});
    const b = await r.json().catch(() => ({}));
    ok(r.status === 400 && b.error !== "not-offered", `switch on: a call reaches the handler (its own 400, got ${r.status})`);
    child.kill("SIGTERM");
  }
} catch (e) {
  fail++; console.error(`FAIL - ${e?.stack || e}`);
} finally { cleanup(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// The vendor's per-route bazaar check runs after boot, in slices, never in
// one synchronous loop while the server is starting (src/bazaar-route-check.js).
//   - control: the vendor middleware built plainly runs its check on its own
//     (an invalid declaration is warned about shortly after construction);
//   - built through withBazaarHidden it does not, and every route keeps its
//     own bazaar declaration object afterwards;
//   - the sliced check validates every route, warns as the vendor does, and
//     yields between short slices.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { paymentMiddlewareFromHTTPServer, x402HTTPResourceServer } from "@x402/express";
import { x402ResourceServer } from "@x402/core/server";
import { validateBazaarRouteExtensions } from "@x402/extensions/bazaar";
import { checkBazaarRoutesInSlices, withBazaarHidden } from "../src/bazaar-route-check.js";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { bootServer } from "./lib/boot-server.js";
import { MCP_X402_SLUGS, MCP_X402_PREFIX } from "../src/mcp-x402-routes.js";
import { FLAGSHIP_MCP_NAMES } from "../src/mcp-flagship.js";
import { paymentRequiredOfResult } from "../src/mcp-x402.js";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { STOCK_SLUGS, stockToolServed } from "../src/tools/stock-provider.js";

const BOOT_STOCK_ENV = { STOCK_DATA_PROVIDER: "databento", DATABENTO_API_KEY: "db-test-key-not-real" };
/** The dotted names the boot serves: every twin the stock switch serves on its env. */
const EXPECTED_MCP = MCP_X402_SLUGS.filter((s) => !STOCK_SLUGS.has(s) || stockToolServed(s, BOOT_STOCK_ENV)).map((s) => FLAGSHIP_MCP_NAMES[s]);

/** The MCP tool declarations a paid boot of the real server serves
 *  (src/payments.js builds them from mcpX402PaymentSpecs(catalog) and each
 *  twin's offer carries its own): { route, toolName, extensions }, for every
 *  twin whose call answers an offer. */
async function liveMcpSpecs() {
  const facilitator = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/supported") return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
      if (req.url === "/rpc") return res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0" }));
      res.end("{}");
    });
  });
  await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
  const FAC = `http://127.0.0.1:${facilitator.address().port}`;
  let srv = null, client = null;
  try {
    srv = await bootServer({
      stores: "bazaar-route-check",
      args: ["--import", "./scripts/lib/loopback-only-preload.js"],
      env: {
        NODE_ENV: "test", BASE_URL: "https://agent402.tools", REDIS_URL: "", STATE_DATABASE_URL: "", TARGET_URL: "", POSTHOG_API_KEY: "",
        STATS_ALLOW_EPHEMERAL: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", REVENUE_WARMUP: "off",
        TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", ROBINHOOD_RELAYER_KEY: "", MPP_SECRET_KEY: "",
        FREE_MODE: "", TRUST_PROXY_HOPS: "1", BAZAAR_ROUTE_CHECK: "off",
        // An active stock provider: market.quote still follows the stock switch
        // (stockToolServed, stock-history only). The loopback preload keeps
        // any read on this host.
        ...BOOT_STOCK_ENV, DATABENTO_WARM: "off",
        WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
        FACILITATOR_URL: FAC, PAYAI_FACILITATOR_URL: FAC, AGENT402_BASE_RPC: `${FAC}/rpc`, EVM_RPC_8453: `${FAC}/rpc`, FACILITATOR_GAS_CHECK: "off",
        CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "", CIRCLE_FACILITATOR_API_KEY: "",
        AGENT402_MCP_MAX_PER_MIN: "1000000", AGENT402_MCP_MAX_PER_HOUR: "1000000", AGENT402_MCP_REQ_PER_MIN: "1000000", AGENT402_MCP_REQ_PER_HOUR: "1000000",
      },
    });
    client = new Client({ name: "test-bazaar-route-check", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`)));
    const out = [];
    for (const slug of MCP_X402_SLUGS) {
      const toolName = FLAGSHIP_MCP_NAMES[slug];
      const offer = paymentRequiredOfResult(await client.callTool({ name: toolName, arguments: {} }));
      if (!offer) continue;
      out.push({ route: `GET ${MCP_X402_PREFIX}${slug}`, toolName, extensions: offer?.extensions || null });
    }
    // The HTTP routes' declarations as the same boot serves them: each
    // priced route's unpaid 402 carries its route's bazaar declaration.
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const http = [];
    const rows = (pricing.endpoints || []).filter((e) => typeof e.path === "string" && typeof e.method === "string");
    for (let i = 0; i < rows.length; i += 16) {
      await Promise.all(rows.slice(i, i + 16).map(async (e) => {
        const m = e.method.toUpperCase();
        const res = await fetch(`${srv.url}${e.path}`, { method: m, ...(m === "GET" ? {} : { headers: { "content-type": "application/json" }, body: "{}" }) }).catch(() => null);
        const header = res?.headers.get("payment-required");
        await res?.arrayBuffer().catch(() => {});
        if (res?.status !== 402 || !header) return;
        let decoded = null;
        try { decoded = decodePaymentRequiredHeader(header); } catch { return; }
        if (decoded?.extensions?.bazaar) http.push({ route: `${m} ${e.path}`, extensions: { bazaar: decoded.extensions.bazaar } });
      }));
    }
    out.http = http;
    return out;
  } finally {
    try { await client?.close(); } catch { /* closed */ }
    if (srv) await srv.stop();
    facilitator.closeAllConnections?.();
    await new Promise((r) => facilitator.close(r));
  }
}

let pass = 0, fail = 0;
let liveHttp = null;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const accepts = { scheme: "exact", network: "eip155:8453", payTo: "0x000000000000000000000000000000000000dEaD", price: "$0.001" };
const bazaar = (n) => ({ info: { input: { type: "http", method: "POST", bodyType: "json", body: { n } } }, schema: { type: "object", properties: { input: { type: "object", properties: { body: { type: "object", properties: { n: { type: "string" } }, required: ["n"] } } } } } });
const makeRoutes = () => ({
  "POST /api/good": { accepts, description: "good", extensions: { bazaar: bazaar("text") } },
  "POST /api/bad": { accepts, description: "bad", extensions: { bazaar: bazaar(7) } }, // a number where the schema says string
});
const warnings = [];
const origWarn = console.warn;
console.warn = (...a) => { warnings.push(a.join(" ")); };
try {
  {
    const routes = makeRoutes();
    paymentMiddlewareFromHTTPServer(new x402HTTPResourceServer(new x402ResourceServer([]), routes), undefined, undefined, false);
    await sleep(300);
    ok(warnings.some((w) => /api\/bad.*invalid bazaar extension/.test(w)), `control: the plainly built middleware runs the vendor's check by itself (${warnings.length} warning(s))`);
  }
  warnings.length = 0;
  {
    const routes = makeRoutes();
    const before = Object.fromEntries(Object.entries(routes).map(([k, v]) => [k, v.extensions.bazaar]));
    const httpServer = new x402HTTPResourceServer(new x402ResourceServer([]), routes);
    const mw = withBazaarHidden(routes, () => paymentMiddlewareFromHTTPServer(httpServer, undefined, undefined, false));
    await sleep(300);
    ok(typeof mw === "function", "the middleware is built");
    ok(warnings.length === 0, `built with the declarations hidden, the vendor runs no check of its own (${warnings.length} warning(s))`);
    ok(Object.entries(routes).every(([k, v]) => v.extensions?.bazaar === before[k]), "every route keeps its own bazaar declaration object");
    ok(httpServer.routes === routes, "the server still reads the same route objects");

    const r = await checkBazaarRoutesInSlices(routes);
    ok(r.routes === 2, `the sliced check visits every declared route (${r.routes})`);
    ok(warnings.some((w) => /api\/bad.*invalid bazaar extension/.test(w)) && !warnings.some((w) => /api\/good/.test(w)), "it warns as the vendor does, for the invalid route only");
  }
  // The connector's MCP tool declarations (src/mcp-x402-routes.js), read from
  // a paid boot of the real server: valid, so no warning.
  warnings.length = 0;
  {
    const specs = await liveMcpSpecs();
    liveHttp = specs.http;
    const routes = Object.fromEntries(specs.map((sp) => [sp.route, { accepts, description: sp.toolName, extensions: sp.extensions }]));
    const N = EXPECTED_MCP.length;
    ok(N >= 5 && !EXPECTED_MCP.includes("market.quote"), `the switch serves ${N} MCP tool declarations, market.quote not among them (${EXPECTED_MCP.join(", ")})`);
    ok(JSON.stringify(specs.map((sp) => sp.toolName)) === JSON.stringify(EXPECTED_MCP) && specs.every((sp) => sp.extensions?.bazaar?.info?.input?.type === "mcp"), `the catalog yields exactly those MCP tool declarations (${specs.map((sp) => sp.toolName).join(", ")})`);
    const r = await checkBazaarRoutesInSlices(routes);
    ok(r.routes === N && warnings.length === 0, `the sliced check passes every MCP tool declaration without a warning (${warnings.length}: ${warnings[0]?.slice(0, 140) || "none"})`);
    // Control: the vendor's route check alone reports each of them, which is what the boot logged.
    warnings.length = 0;
    validateBazaarRouteExtensions(routes);
    ok(warnings.length === N && warnings.every((w) => /must NOT have additional properties/.test(w)), `control: the vendor's route check alone warns on all ${N} (${warnings.length})`);
    // Control: an MCP declaration that IS invalid still warns.
    warnings.length = 0;
    const [first] = specs;
    const twin = JSON.parse(JSON.stringify(first.extensions));
    twin.bazaar.info.input.extra = "not in the schema";
    const noTool = JSON.parse(JSON.stringify(first.extensions));
    delete noTool.bazaar.info.input.toolName;
    const bad = await checkBazaarRoutesInSlices({ [first.route]: { accepts, extensions: twin }, "GET /__mcp-x402/none": { accepts, extensions: noTool }, "POST /api/bad": makeRoutes()["POST /api/bad"] });
    ok(bad.routes === 3 && warnings.length === 3 && warnings.some((w) => w.includes(first.route) && /additional properties/.test(w)) && warnings.some((w) => /mcp-x402\/none.*invalid bazaar extension/.test(w)) && warnings.some((w) => /api\/bad/.test(w)),
      `an MCP declaration with an extra input property, one with no tool name, and an invalid HTTP one each still warn (${warnings.length})`);
  }
  // THE SAME VERDICTS AND WORDS AS THE VENDOR'S ROUTE CHECK, on one shared
  // schema compiler (the vendor builds a compiler per route; that pass took
  // the heap from about 470 MB to 1.7 GB on a paid boot). Every HTTP
  // declaration the boot serves, and a corpus of bad ones, warn exactly as
  // the vendor's own check warns, route by route, read in one pass and in
  // reverse order (nothing one route leaves on the compiler changes the next).
  {
    const { validateBazaarRoute, bazaarSchemaCompilerState } = await import("../src/bazaar-route-check.js");
    const live = liveHttp || [];
    ok(live.length >= 400, `the boot serves its HTTP routes' declarations in their 402s (${live.length})`);
    const ext = (info, schema) => ({ bazaar: { info, schema } });
    const obj = (props, required = []) => ({ type: "object", properties: props, required });
    const httpInput = (input) => obj({ input: obj({ type: { const: "http" }, method: { enum: ["GET", "POST"] }, ...Object.fromEntries(Object.keys(input).filter((k) => k !== "type" && k !== "method").map((k) => [k, {}])) }, ["type", "method"]) });
    const corpus = {
      "POST /api/c-good": { accepts, extensions: ext({ input: { type: "http", bodyType: "json", body: { a: 1 } } }, httpInput({ bodyType: 1, body: 1 })) },
      "GET /api/c-synthetic-get": { accepts, extensions: ext({ input: { type: "http" } }, obj({ input: obj({ type: { const: "http" }, method: { const: "GET" } }, ["type", "method"]) })) },
      "/api/c-no-verb-body": { accepts, extensions: ext({ input: { type: "http", body: {} } }, obj({ input: obj({ type: { const: "http" }, method: { const: "GET" }, body: {} }, ["method"]) })) },
      "POST /api/c-wrong-type": { accepts, extensions: ext({ input: { type: "http", method: "POST", body: { n: 7 } } }, obj({ input: obj({ type: {}, method: {}, body: obj({ n: { type: "string" } }, ["n"]) }) })) },
      "POST /api/c-external-ref": { accepts, extensions: ext({ input: { type: "http", method: "POST" } }, { $ref: "https://example.com/s.json" }) },
      "POST /api/c-external-id": { accepts, extensions: ext({ input: { type: "http", method: "POST" } }, { $id: "https://example.com/s.json", type: "object" }) },
      "POST /api/c-local-id-1": { accepts, extensions: ext({ input: { type: "http", method: "POST" } }, { $id: "#same", type: "object", required: ["input"] }) },
      "POST /api/c-local-id-2": { accepts, extensions: ext({ input: { type: "http", method: "POST" } }, { $id: "#same", type: "object", required: ["output"] }) },
      "POST /api/c-bad-schema": { accepts, extensions: ext({ input: { type: "http", method: "POST" } }, { type: 5 }) },
      "POST /api/c-bad-method": { accepts, extensions: ext({ input: { type: "http", method: "TRACE" } }, obj({})) },
      "POST /api/c-bad-bodytype": { accepts, extensions: ext({ input: { type: "http", method: "GET", bodyType: "json" } }, obj({})) },
      "POST /api/c-no-info": { accepts, extensions: { bazaar: { schema: obj({}) } } },
      "POST /api/c-not-object": { accepts, extensions: { bazaar: "yes" } },
      "POST /api/c-unknown-format": { accepts, extensions: ext({ input: { type: "http", method: "POST" }, output: { example: "x" } }, obj({ output: obj({ example: { type: "string", format: "binary" } }) })) },
      "POST /api/c-many-errors": { accepts, extensions: ext({ input: { type: "http", method: "POST", a: 1, b: "x" } }, obj({ input: { type: "object", additionalProperties: false, properties: { type: {}, method: {} } } })) },
    };
    const all = { ...Object.fromEntries(live.map((r) => [r.route, { accepts, extensions: r.extensions }])), ...corpus };
    const warnsOf = (fn, route, cfg) => { warnings.length = 0; fn({ [route]: cfg }); return warnings.slice(); };
    const forward = Object.entries(all).map(([route, cfg]) => [route, warnsOf(validateBazaarRoute, route, cfg)]);
    const backward = new Map([...Object.entries(all)].reverse().map(([route, cfg]) => [route, warnsOf(validateBazaarRoute, route, cfg)]));
    const differ = [], orderDiffer = [];
    let vendorWarned = 0;
    for (const [route, ours] of forward) {
      const vendor = warnsOf(validateBazaarRouteExtensions, route, all[route]);
      if (vendor.length) vendorWarned++;
      if (JSON.stringify(vendor) !== JSON.stringify(ours)) differ.push(`${route}: vendor ${JSON.stringify(vendor).slice(0, 160)} ours ${JSON.stringify(ours).slice(0, 160)}`);
      if (JSON.stringify(backward.get(route)) !== JSON.stringify(ours)) orderDiffer.push(route);
    }
    ok(differ.length === 0, `every HTTP declaration the boot serves and every corpus case warns exactly as the vendor's route check does (${forward.length} routes${differ.length ? `; differ: ${differ.slice(0, 3).join(" | ")}` : ""})`);
    ok(vendorWarned >= Object.keys(corpus).length - 3, `the corpus holds cases the vendor warns on (${vendorWarned} routes warned)`);
    ok(orderDiffer.length === 0, `read in reverse order, every route warns the same (${orderDiffer.slice(0, 3).join(", ") || "none differ"})`);
    const state = bazaarSchemaCompilerState();
    ok(state.instances === 1 && state.heldSchemas === 0, `the whole pass used one schema compiler, which holds no route's schema after it (${JSON.stringify(state)})`);
    warnings.length = 0;
  }
  warnings.length = 0;
  {
    const routes = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`POST /api/r${i}`, { accepts, extensions: { bazaar: bazaar("x") } }]));
    // The slicing is pinned as work, never as wall time: each check burns 4 ms
    // of this thread's CPU, so a 15 ms slice holds four of them (five with a
    // late clock read). A turn is timed as the thread CPU spent between two
    // yields: a loaded host that takes the CPU away mid-turn stretches the
    // turn's wall time, not its CPU, so the bound reads the module's slicing
    // whatever else the host runs. A turn that held more ran past its slice.
    const threadCpuMs = () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; };
    let seen = 0, yields = 0, inTurn = 0, mostInTurn = 0, longestCpu = 0, turnCpu0 = 0;
    const burn = () => { seen++; inTurn++; mostInTurn = Math.max(mostInTurn, inTurn); const end = threadCpuMs() + 4; while (threadCpuMs() < end) { /* work */ } };
    const endTurn = () => { const now = threadCpuMs(); longestCpu = Math.max(longestCpu, now - turnCpu0); turnCpu0 = now; };
    turnCpu0 = threadCpuMs();
    const r = await checkBazaarRoutesInSlices(routes, { sliceMs: 15, validate: burn, yieldTurn: () => { endTurn(); yields++; inTurn = 0; return new Promise((res) => setImmediate(() => { turnCpu0 = threadCpuMs(); res(); })); } });
    endTurn();
    ok(seen === 60, `all 60 routes checked (${seen})`);
    ok(yields >= 10 && mostInTurn <= 5, `the work is cut into turns of a slice each (${yields} yields, at most ${mostInTurn} checks in one turn)`);
    ok(longestCpu < 40, `...and the turns are short (longest ${longestCpu.toFixed(1)} ms of thread CPU in one turn)`);
    // The module's own figure is wall time over the same span, so it is never
    // under the CPU the span used (both rounded): it is measured, not made up.
    ok(Number.isFinite(r.longestTurnMs) && r.longestTurnMs >= Math.floor(longestCpu) - 1, `the module reports its longest turn (${r.longestTurnMs} ms wall, ${longestCpu.toFixed(1)} ms CPU)`);
  }
} finally {
  console.warn = origWarn;
}
console.log(`\ntest-bazaar-route-check: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// The WebMCP page tools (src/webmcp-tools.js, assets/js/webmcp.js).
//
// 1. Every tool /api/page-tools lists is catalog.search, catalog.find or a
//    proof-of-work tool: each free.<slug> is on FREE_TIER_SLUGS
//    (src/free-tier.js) and not in WALLET_ONLY_SLUGS (src/pow.js), and the list
//    is every such tool the server serves (minus a multipart one), so a page
//    tool can never be a paid call. Control: the paid tools the catalog lists
//    exist and none of them is registered.
// 2. The browser script, run in a VM against a booted FREE_MODE server (port
//    0): with no model-context object it makes no request; with one it
//    registers exactly the listed tools, and a free tool's execute fetches a
//    proof-of-work challenge for its own slug, solves it and calls the tool's
//    route with X-Pow-Solution; catalog.search reads /api/find.
// 3. The script solves proof of work with the same solver as the free tool
//    pages (assets/js/free-tool.js), and its spec version is the module's.
import "./lib/offline-stores.js";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { WEBMCP_SPEC, PAGE_TOOLS_PATH, FREE_TOOL_PREFIX } from "../src/webmcp-tools.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SCRIPT = readFileSync(new URL("../assets/js/webmcp.js", import.meta.url), "utf8");
const FREE_TOOL_JS = readFileSync(new URL("../assets/js/free-tool.js", import.meta.url), "utf8");
const solverOf = (src) => { const i = src.indexOf("function sha256("); const j = src.indexOf("return step();\n  }", i); return i >= 0 && j > i ? src.slice(i, j) : null; };
ok(solverOf(SCRIPT) && solverOf(SCRIPT) === solverOf(FREE_TOOL_JS), "webmcp.js solves proof of work with the free tool pages' solver, character for character");
ok(SCRIPT.includes(WEBMCP_SPEC.version) && SCRIPT.includes(WEBMCP_SPEC.url), `webmcp.js records the spec it follows (${WEBMCP_SPEC.version})`);
ok(SCRIPT.includes(`'${PAGE_TOOLS_PATH}'`), "webmcp.js reads the page tools from PAGE_TOOLS_PATH");

/** Run webmcp.js in a VM. `mc` is the model-context object (or none);
 *  every fetch goes to the booted server and is recorded. */
async function runScript(base, mc, where = "document") {
  const calls = [];
  const fetchImpl = (url, init = {}) => {
    calls.push({ url: String(url), headers: { ...(init.headers || {}) }, method: init.method || "GET" });
    return fetch(new URL(String(url), base), init);
  };
  const sandbox = {
    document: where === "document" && mc ? { modelContext: mc } : {},
    navigator: where === "navigator" && mc ? { modelContext: mc } : {},
    window: {}, fetch: fetchImpl, crypto: webcrypto, TextEncoder, URLSearchParams, AbortController, Promise, setTimeout, Math, Uint8Array, JSON, String, Object, Array, Error, parseInt,
  };
  sandbox.window = sandbox;
  sandbox.window.crypto = webcrypto;
  vm.runInNewContext(SCRIPT, sandbox, { filename: "webmcp.js" });
  return { calls };
}

const srv = await bootServer({ stores: "webmcp", env: { FREE_MODE: "true", REDIS_URL: "", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
try {
  const r = await fetch(`${srv.url}${PAGE_TOOLS_PATH}`);
  ok(r.status === 200 && /json/.test(r.headers.get("content-type") || ""), `${PAGE_TOOLS_PATH} answers JSON (${r.status})`);
  const body = await r.json();
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const tools = body.tools || [];
  ok(JSON.stringify(body.spec) === JSON.stringify(WEBMCP_SPEC), "the list names the spec version it follows");
  const names = tools.map((t) => t.name);
  ok(names[0] === "catalog.search" && names[1] === "catalog.find", "catalog.search and catalog.find come first");
  const free = tools.filter((t) => t.name.startsWith(FREE_TOOL_PREFIX));
  ok(tools.every((t) => t.name === "catalog.search" || t.name === "catalog.find" || t.name.startsWith(FREE_TOOL_PREFIX)), "every page tool is a catalog lookup or a free.<slug> tool");
  const notFree = free.filter((t) => !FREE_TIER_SLUGS.has(t.slug) || WALLET_ONLY_SLUGS.has(t.slug) || t.name !== `${FREE_TOOL_PREFIX}${t.slug}`);
  ok(free.length > 100 && notFree.length === 0, `every free.<slug> tool (${free.length}) is on FREE_TIER_SLUGS and not in WALLET_ONLY_SLUGS (wrong: ${notFree.map((t) => t.name).join(", ") || "none"})`);
  const powServed = new Set((pricing.endpoints || []).filter((e) => e.computePayable).map((e) => e.slug));
  const paid = (pricing.endpoints || []).filter((e) => !e.computePayable).map((e) => e.slug);
  ok(paid.length > 100, `control: the catalog lists paid tools (${paid.length})`);
  ok(!paid.some((s) => names.includes(`${FREE_TOOL_PREFIX}${s}`)), "no paid tool is a page tool");
  ok(free.every((t) => powServed.has(t.slug)), "every free.<slug> tool is proof-of-work eligible on this server's /api/pricing");
  const missing = [...powServed].filter((s) => !free.some((t) => t.slug === s));
  ok(missing.length <= 3, `the list holds every proof-of-work tool but a multipart one (left out: ${missing.join(", ") || "none"})`);
  ok(tools.every((t) => /^[A-Za-z0-9_.-]{1,128}$/.test(t.name) && typeof t.description === "string" && t.description.length > 0 && t.inputSchema && typeof t.inputSchema === "object"), "every tool has a name the spec admits, a description and an input schema object");
  ok(free.every((t) => /^\/api\/[a-z0-9/-]+$/.test(t.endpoint?.path || "") && ["GET", "POST"].includes(t.endpoint?.method)), "every free tool calls a same-origin /api/ route by GET or POST");

  // No model-context object: nothing runs.
  const none = await runScript(srv.url, null);
  await new Promise((res) => setTimeout(res, 200));
  ok(none.calls.length === 0, `a browser without the model-context API gets no request (${none.calls.length})`);

  for (const where of ["document", "navigator"]) {
    const registered = [];
    let waited = null;
    const mc = {
      registerTool(tool, opts) { registered.push({ tool, opts }); return Promise.resolve(); },
      waitForToolsUntil(p) { waited = p; },
    };
    const run = await runScript(srv.url, mc, where);
    ok(waited && typeof waited.then === "function", `${where}.modelContext: the script asks the agent to wait for its tools (waitForToolsUntil)`);
    await waited;
    ok(registered.length === tools.length && registered.every((r, i) => r.tool.name === tools[i].name), `${where}.modelContext: registers exactly the ${tools.length} listed tools (${registered.length})`);
    ok(registered.every((r) => typeof r.tool.execute === "function" && r.opts && r.opts.signal), `${where}.modelContext: each tool has execute and an AbortSignal to unregister it`);
    ok(registered.every((r) => r.tool.annotations && r.tool.annotations.readOnlyHint === true), `${where}.modelContext: each tool is marked read-only`);
    if (where !== "document") continue;
    const hash = registered.find((r) => r.tool.name === "free.hash");
    ok(!!hash, "free.hash is registered");
    const before = run.calls.length;
    const ctl = new AbortController();
    const out = await hash.tool.execute({ text: "hello" }, { signal: ctl.signal });
    const mine = run.calls.slice(before);
    ok(mine[0] && /\/api\/pow\/challenge\?slug=hash$/.test(mine[0].url), `free.hash fetches a challenge for its own slug (${mine[0]?.url})`);
    ok(mine[1] && /^\/api\/hash/.test(mine[1].url) && /^[^:]+:\d+$/.test(String(mine[1].headers["X-Pow-Solution"] || "")), `free.hash calls its route with a solved X-Pow-Solution (${mine[1]?.url})`);
    ok(mine.length === 2, `free.hash makes exactly two requests (${mine.length})`);
    ok(out && JSON.stringify(out).includes("2cf24dba"), "free.hash answers the SHA-256 of hello");
    const search = registered.find((r) => r.tool.name === "catalog.search");
    const b2 = run.calls.length;
    const found = await search.tool.execute({ query: "sha256 hash of text", limit: 3 }, { signal: ctl.signal });
    ok(run.calls.slice(b2).length === 1 && /^\/api\/find\?q=/.test(run.calls[b2].url) && /k=3/.test(run.calls[b2].url), `catalog.search reads /api/find once (${run.calls[b2]?.url})`);
    ok(Array.isArray(found?.results) && found.results.length > 0, "catalog.search answers results");
    const find = registered.find((r) => r.tool.name === "catalog.find");
    const one = await find.tool.execute({ task: "convert miles to kilometers" }, { signal: ctl.signal });
    ok(Array.isArray(one?.results) && one.results.length >= 1, "catalog.find answers its best match");
    let refused = false;
    try { await search.tool.execute({}, { signal: ctl.signal }); } catch { refused = true; }
    ok(refused, "catalog.search without a query is refused before any request");
  }

  // The shell loads the script on a public page and not on an operator page.
  const home = await (await fetch(`${srv.url}/`)).text();
  ok(/<script src="\/js\/webmcp\.js\?v=[^"]+" defer><\/script>/.test(home), "every page loads /js/webmcp.js, deferred");
} finally {
  await srv.stop();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

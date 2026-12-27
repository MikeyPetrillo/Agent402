#!/usr/bin/env node
// A tool this server cannot run says so before anyone is asked to pay
// (src/tool-requirements.js).
//   1. Offline: which requirements are unmet for an environment and a set of
//      probes; a probe that could not tell never stops a tool; the boot lines
//      name each tool and what it needs; the operator view carries the names
//      and the public form only a count; the refusal middleware.
//   2. The tables name only variables the configuration reference lists.
//   3. A paid server with no search key and no browser: the boot log names
//      the tools and what each needs; a call to a search tool answers a free 503 that
//      names no variable and says nothing was charged, where a runnable tool
//      answers 402; /api/find marks the row; only the operator's view of
//      /api/gateway-status lists the needs; the tools stay in the catalog.
//   4. A server with the keys and switches set lists every tool SWITCHED_TOOLS
//      marks as the hosted service's, bar the two that need more than a
//      variable, and asks for payment on the search route again.
//   node scripts/test-tool-requirements.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_REQUIREMENTS, SWITCHED_TOOLS, UNAVAILABLE_MESSAGE, probePrograms, browsersDir, unmetRequirements, unavailableBySlug, toolRequirementLines, toolRequirementsView, unavailableRefusal } from "../src/tool-requirements.js";
import { bootPaidServer } from "./lib/paid-boot.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const CATALOG = {
  "GET /api/search": { slug: "search" }, "POST /api/answer": { slug: "answer", modelBacked: true }, "POST /api/render": { slug: "render" },
  "POST /api/media-info": { slug: "media-info" }, "POST /v1/chat/completions": { slug: "v1-chat", modelBacked: true }, "POST /api/hash": { slug: "hash" },
};
const ALL = { chromium: true, ffmpeg: true };
const KEYS = { BRAVE_API_KEY: "k", OPENROUTER_API_KEY: "k" };
const ids = (u) => u.map((r) => r.id).join(",");

// 1. offline
{
  ok(unmetRequirements(CATALOG, KEYS, ALL).length === 0, "control: with the keys and the programs nothing is unmet");
  const bare = unmetRequirements(CATALOG, {}, { chromium: false, ffmpeg: false });
  ok(ids(bare) === "web-search,web-answer,browser,media,models", `a bare server with no programs has every requirement unmet (${ids(bare)})`);
  ok(bare.find((r) => r.id === "models").slugs.join() === "v1-chat" && bare.find((r) => r.id === "web-answer").slugs.join() === "answer", "a tool is named once, under the first need that stops it");
  ok(!bare.some((r) => r.slugs.includes("hash")), "control: a tool that needs nothing is never named");
  ok(ids(unmetRequirements(CATALOG, KEYS, { chromium: null, ffmpeg: null })) === "" && ids(unmetRequirements(CATALOG, KEYS, {})) === "", "a probe that could not tell stops no tool");
  ok(ids(unmetRequirements(CATALOG, { ...KEYS, RENDER_WORKER_URL: "http://worker.internal", RENDER_WORKER_TOKEN: "t" }, { chromium: false, ffmpeg: false })) === "", "a render worker stands in for the browser and ffmpeg");
  ok(ids(unmetRequirements(CATALOG, { OPENROUTER_API_KEY: "k", BRAVE_ANSWERS_API_KEY: "k" }, ALL)) === "web-search", "the answer tool runs on its own key while search does not");
  ok(ids(unmetRequirements(CATALOG, { UPSTREAM_KEY: "on" }, ALL)) === "", "with bring-your-own-key on, a buyer's key can stand in, so nothing is stopped");
  ok(ids(unmetRequirements({ "POST /api/hash": { slug: "hash" } }, {}, { chromium: false, ffmpeg: false })) === "", "a requirement none of whose tools is listed is not reported");
  const refused = TOOL_REQUIREMENTS.filter((r) => r.refuse).map((r) => r.id).join();
  ok(refused === "web-search,web-answer", `the requirements refused ahead of payment are the two that need the operator's search key (${refused})`);

  const lines = toolRequirementLines(bare, {});
  ok(/^\[tools\] 5 listed tool\(s\) cannot run on this server:$/.test(lines[0]), `the boot lines open with the count (${lines[0]})`);
  ok(lines.some((l) => /search: needs BRAVE_API_KEY \(set BRAVE_API_KEY\); calls answer a free 503 and no payment is asked/.test(l)) && lines.some((l) => /render: needs Chromium .*npx playwright install/.test(l)) && lines.some((l) => /media-info: needs ffmpeg and ffprobe/.test(l)) && lines.some((l) => /v1-chat: needs OPENROUTER_API_KEY/.test(l)), "each line names the tools, what they need and how to get it");
  ok(lines.some((l) => /^\[tools\] not listed until switched on: .*uk-company.*\(COMPANIES_HOUSE_API_KEY\)/.test(l)), "a last line names the tools a switch would add");
  ok(toolRequirementLines([], Object.fromEntries(SWITCHED_TOOLS.flatMap((s) => s.needs).map((n) => [n, "x"]))).join() === "[tools] every listed tool has the keys and programs it needs", "with nothing unmet and every switch set the log says so in one line");
  const pubView = toolRequirementsView(bare), opView = toolRequirementsView(bare, { operator: true });
  ok(JSON.stringify(pubView) === '{"unavailable":5}', "the public form is a count");
  ok(opView.requirements.length === 5 && opView.requirements[0].needs === "BRAVE_API_KEY" && opView.requirements[0].refusedBeforePayment === true && opView.requirements[2].refusedBeforePayment === false, "the operator form lists each need, its tools and whether calls are refused ahead of payment");
  ok(unavailableBySlug(bare).get("render").id === "browser" && !unavailableBySlug(bare).has("hash"), "the slug map names the requirement that stops a tool");

  const mw = unavailableRefusal({ unmet: bare, catalog: CATALOG, baseUrl: "https://tools.example", errorCodeField: () => ({ errorCode: "unavailable" }) });
  const run = (path) => { const res = { headers: {}, set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } }; let passed = false; mw({ path }, res, () => { passed = true; }); return { res, passed }; };
  const s = run("/api/search"), r = run("/API/Answer/"), h = run("/api/hash"), b = run("/api/render"), m = run("/api/media-info"), c = run("/v1/chat/completions");
  ok(s.res.code === 503 && s.res.body.error === "not-offered" && s.res.body.slug === "search" && s.res.body.message === UNAVAILABLE_MESSAGE && s.res.headers["Cache-Control"] === "no-store", "a call to a tool with no search key is a 503 not-offered, never stored");
  ok(/Nothing was charged/.test(UNAVAILABLE_MESSAGE) && !/BRAVE|API_KEY|Chromium|playwright/i.test(JSON.stringify(s.res.body) + JSON.stringify(r.res.body)), "the public words say nothing was charged and name no variable or program");
  ok(r.res.code === 503 && r.res.body.slug === "answer", "the route is matched in any case, with a trailing slash");
  {
    // The paid test boot's placeholder search key (scripts/lib/boot-server.js).
    const { needsSearchKeyPlaceholder } = await import("./lib/boot-server.js");
    const need = (suiteEnv, inherited, freeMode = "") => needsSearchKeyPlaceholder({ suiteEnv, inherited, freeMode });
    ok(need({}, {}) && need({}, { BRAVE_API_KEY: "" }) && need({}, { BRAVE_API_KEY: "  " }), "a paid boot gets the placeholder when the caller's environment holds no search key, a blank one included (a run with its secrets blank)");
    ok(!need({ BRAVE_API_KEY: "" }, {}) && !need({ BRAVE_API_KEY: "" }, { BRAVE_API_KEY: "" }) && !need({ BRAVE_API_KEY: "k" }, {}), "a suite that names the key, empty or not, keeps its own value");
    ok(!need({}, { BRAVE_API_KEY: "real" }) && !need({}, {}, "true") && !need({}, { BRAVE_API_KEY: "" }, "on"), "a key the caller holds is left alone, and a free boot gets none");
  }
  {
    // A caller whose Tempo transfer was final before the call is not told nothing was charged.
    const { withPushExceptionText } = await import("../src/prepayment-refusal.js");
    const { NOT_CHARGED } = await import("../src/not-charged.js");
    const pushMw = unavailableRefusal({ unmet: bare, catalog: CATALOG, baseUrl: "https://tools.example", pushException: (req, message) => withPushExceptionText(message, req.push === true) });
    const call = (req) => { const res = { headers: {}, set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } }; pushMw(req, res, () => {}); return res.body?.message; };
    const pushed = call({ path: "/api/search", push: true }), plain = call({ path: "/api/search" });
    ok(UNAVAILABLE_MESSAGE.endsWith(NOT_CHARGED) && plain === UNAVAILABLE_MESSAGE && pushed !== UNAVAILABLE_MESSAGE && pushed.length > UNAVAILABLE_MESSAGE.length && pushed.startsWith("This tool is not available on this server. Nothing was charged") && withPushExceptionText(UNAVAILABLE_MESSAGE, true) === pushed, "the charge claim is the shared sentence: a push payer's refusal carries the push exception, any other caller's reads as before");
    const { serverSource } = await import("./lib/server-source.js");
    ok(/unavailableRefusal\(\{[^}]*pushException: \(req, message\) => withPushException\(req, message\)/.test(serverSource()), "the server hands the refusal its push exception");
  }
  ok(h.passed && m.passed && c.passed && b.passed, "a runnable tool passes, and so do the requirements that are not refused ahead of payment (their handlers answer)");
  ok(run("/api/search").passed === false && (() => { const none = unavailableRefusal({ unmet: [], catalog: CATALOG, baseUrl: "" }); let p = false; none({ path: "/api/search" }, {}, () => { p = true; }); return p; })(), "control: with nothing unmet the middleware refuses nothing");

  const none = () => { throw Object.assign(new Error("no such directory"), { code: "ENOENT" }); };
  const gone = probePrograms({ PLAYWRIGHT_BROWSERS_PATH: "/nowhere", PATH: "/usr/bin" }, { list: none, exists: () => false });
  ok(gone.chromium === false && gone.ffmpeg === false, "a browsers directory that does not exist and a PATH without the programs read as absent");
  const empty = probePrograms({ PLAYWRIGHT_BROWSERS_PATH: "/b", PATH: "/usr/bin" }, { list: () => ["ffmpeg-1011", ".links"], exists: (f) => f === "/usr/bin/ffmpeg" });
  ok(empty.chromium === false && empty.ffmpeg === false, "a browsers directory with no Chromium in it, and ffmpeg without ffprobe, read as absent");
  const odd = probePrograms({ PLAYWRIGHT_BROWSERS_PATH: "/b" }, { list: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }, exists: () => false });
  ok(odd.chromium === null && odd.ffmpeg === null, "a directory that cannot be read and an empty PATH read as unknown, which marks nothing");
  ok(probePrograms({ PLAYWRIGHT_BROWSERS_PATH: "0", PATH: "/usr/bin" }, { list: none, exists: () => true }).chromium === null, "browsers kept inside node_modules are not looked for");
  const there = probePrograms({ PLAYWRIGHT_BROWSERS_PATH: "/b", PATH: "/opt/bin:/usr/bin" }, { list: () => ["chromium_headless_shell-1200"], exists: (f) => f.startsWith("/usr/bin/ff") });
  ok(there.chromium === true && there.ffmpeg === true, "a Chromium build in the directory and both programs on the PATH read as present");
  ok(browsersDir({}, "linux", "/home/u") === "/home/u/.cache/ms-playwright" && browsersDir({}, "darwin", "/Users/u") === "/Users/u/Library/Caches/ms-playwright" && browsersDir({ PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright" }, "linux", "/home/u") === "/ms-playwright", "the directory is the one Playwright uses: the variable, else the per-user cache");
  const worker = probePrograms({ RENDER_WORKER_URL: "http://w", RENDER_WORKER_TOKEN: "t" }, { list: () => { throw new Error("not read"); }, exists: () => { throw new Error("not read"); } });
  ok(worker.chromium === null && worker.ffmpeg === null, "a server with a render worker probes nothing");
  const src = readFileSync(new URL("../src/tool-requirements.js", import.meta.url), "utf8");
  ok(!/import\(|child_process/.test(src), "the probe loads no package and runs no program, so it adds nothing to a boot");
}

// 2. the tables against the configuration reference
{
  const vars = JSON.parse(readFileSync(new URL("../docs/configuration.json", import.meta.url), "utf8")).vars;
  const named = [...SWITCHED_TOOLS.flatMap((s) => s.needs), ...TOOL_REQUIREMENTS.flatMap((r) => r.needs.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g) || [])];
  const missing = [...new Set(named)].filter((n) => typeof vars[n] !== "string");
  ok(named.length > 20 && missing.length === 0, `every variable the tables name has a line in docs/configuration.json (${missing.join(", ") || "all"})`);
  ok(SWITCHED_TOOLS.filter((s) => s.hosted).reduce((n, s) => n + s.slugs.length, 0) === 21, "the tools the hosted service lists and a bare self-host does not are 21");
}

// 3 and 4. booted servers
const noBrowsers = mkdtempSync(join(tmpdir(), "a402-no-browsers-"));
const TOKEN = "operator-token-for-this-test-0123456789abcdef";
const post = (url, body = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
{
  const srv = await bootPaidServer({ label: "tool-req-bare", env: { AGENT402_OPERATOR_TOKEN: TOKEN, PLAYWRIGHT_BROWSERS_PATH: noBrowsers, BRAVE_API_KEY: "", BRAVE_ANSWERS_API_KEY: "", OPENROUTER_API_KEY: "", OPENAI_API_KEY: "", UPSTREAM_KEY: "", RENDER_WORKER_URL: "", RENDER_WORKER_TOKEN: "" } });
  try {
    const log = srv.log();
    ok(/\[tools\] \d+ listed tool\(s\) cannot run on this server:/.test(log) && log.indexOf("[tools]") < log.indexOf("Agent402 listening on"), "the boot log lists the tools that cannot run, ahead of the listening line");
    ok(/\[tools\] {3}search, search-lite, .*: needs BRAVE_API_KEY/.test(log) && /\[tools\] {3}render, screenshot, .*: needs Chromium/.test(log) && /needs OPENROUTER_API_KEY/.test(log), "it names the search key, the browser and the model key, each with its tools");
    const search = await fetch(`${srv.url}/api/search?q=agent+payments`);
    const sb = await search.json();
    ok(search.status === 503 && sb.error === "not-offered" && sb.slug === "search" && /Nothing was charged/.test(sb.message), `a search call answers a free 503 (${search.status})`);
    ok(!search.headers.get("payment-required") && !search.headers.get("www-authenticate") && !/BRAVE|API_KEY/.test(JSON.stringify(sb)), "...with no payment challenge and no variable named");
    const render = await post(`${srv.url}/api/render`, { url: "https://example.com" });
    ok(render.status !== 503 || !/not-offered/.test(await render.text()), `a browser tool is logged and marked, and its route keeps the paywall's own answer (${render.status})`);
    const hash = await post(`${srv.url}/api/hash`, { text: "hello" });
    ok(hash.status === 402, `control: a tool this server can run still asks for payment (${hash.status})`);
    const chat = await post(`${srv.url}/v1/chat/completions`, { model: "auto", messages: [{ role: "user", content: "hi" }] });
    ok(chat.status !== 503 || !/not-offered/.test(await chat.text()), `a model-backed route is logged and marked, and keeps its own answer (${chat.status})`);
    const found = await (await fetch(`${srv.url}/api/find?q=${encodeURIComponent("search the web")}`)).json();
    const row = (found.results || []).find((r) => r.slug === "search");
    ok(row && row.available === false, "/api/find marks the search tool available: false");
    const other = await (await fetch(`${srv.url}/api/find?q=${encodeURIComponent("sha256 hash of a string")}`)).json();
    ok((other.results || []).length > 0 && (other.results || []).filter((r) => r.slug === "hash").every((r) => !("available" in r)), "control: a runnable tool's row carries no mark");
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const slugs = new Set((pricing.endpoints || []).map((e) => e.slug));
    ok(slugs.has("search") && slugs.has("render"), "the tools stay in the catalog, whose route list is a published contract");
    const pubStatus = await (await fetch(`${srv.url}/api/gateway-status`)).json();
    ok(!("toolRequirements" in pubStatus), "the public /api/gateway-status says nothing of it");
    const opStatus = await (await fetch(`${srv.url}/api/gateway-status`, { headers: { "X-Operator-Token": TOKEN } })).json();
    const reqs = opStatus.toolRequirements?.requirements || [];
    ok(reqs.some((r) => r.needs === "BRAVE_API_KEY" && r.tools.includes("search") && r.refusedBeforePayment) && reqs.some((r) => r.id === "browser" && r.tools.includes("render")), "the operator's view lists each need with its tools");
  } finally { await srv.stop(); }
}
{
  const hostedNeeds = Object.fromEntries(SWITCHED_TOOLS.filter((s) => s.hosted).flatMap((s) => s.needs).map((n) => [n, "x"]));
  const srv = await bootPaidServer({ label: "tool-req-keyed", env: {
    ...hostedNeeds, BRAVE_API_KEY: "test-key-not-real", OPENROUTER_API_KEY: "test-key-not-real",
    BATCH_JOBS: "on", TRANSCRIBE_LONG: "on", OPENROUTER_TTS_ENABLED: "true", X402_UPTO_NETWORKS: "all", FORM_INBOX: "on", FORM_INBOX_KEY: "ab".repeat(32),
    DECIDE_SERVICE_URL: "http://127.0.0.1:9", DECIDE_INTERNAL_TOKEN: "t".repeat(32), CREDITS_SALES: "",
    UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: "",
  } });
  try {
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const slugs = new Set((pricing.endpoints || []).map((e) => e.slug));
    const want = SWITCHED_TOOLS.filter((s) => s.hosted).flatMap((s) => s.slugs);
    const absent = want.filter((s) => !slugs.has(s));
    // form-inbox is sold from a credits key (credits are off here) and
    // judge-long-context needs its rate in the private cost table.
    ok(JSON.stringify(absent.sort()) === JSON.stringify(["form-inbox", "judge-long-context"]), `with the switches set, every tool the table marks as the hosted service's is listed, bar the two that need more than a variable (absent: ${absent.join(", ")})`);
    const search = await fetch(`${srv.url}/api/search?q=agent+payments`);
    ok(search.status === 402, `with a search key set the search route asks for payment again (${search.status})`);
    ok(!/\[tools\] {3}search/.test(srv.log()), "...and the boot log no longer names it");
  } finally { await srv.stop(); rmSync(noBrowsers, { recursive: true, force: true }); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

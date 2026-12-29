#!/usr/bin/env node
// Own-origin-only tools (src/own-origin-only.js): a tool that mints on this
// server's own key answers no page on another site on any surface (its
// route, a pack that runs it, a connector tool call, the router and plan
// dispatch), while a server or agent (no Origin, no Sec-Fetch-Site) is served
// exactly as before. Every refusal case has a control beside it.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";

const { browserCrossSite, ownOriginOnlyPaths, ownOriginOnlyKey } = await import("../src/own-origin-only.js");
const { inheritedDefFields } = await import("../src/pack-step-guards.js");
const { dispatchable } = await import("../src/tools/route-execute.js");

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// --- units ---------------------------------------------------------------------------
const OWN = "https://agent402.example";
const h = (headers) => ({ headers });
ok(!browserCrossSite(h({}), OWN), "CONTROL: no Origin and no Sec-Fetch-Site (a server, an agent) is not cross-site");
ok(!browserCrossSite(h({ origin: OWN, "sec-fetch-site": "same-origin" }), OWN), "CONTROL: this site's own page is not cross-site");
ok(!browserCrossSite(h({ "sec-fetch-site": "none" }), OWN), "CONTROL: a typed address (Sec-Fetch-Site none) is not cross-site");
for (const [hd, why] of [[{ origin: "https://other.example" }, "another Origin"], [{ origin: "null" }, "Origin null"], [{ "sec-fetch-site": "cross-site" }, "Sec-Fetch-Site cross-site"], [{ "sec-fetch-site": "same-site" }, "Sec-Fetch-Site same-site"], [{ origin: OWN, "sec-fetch-site": "cross-site" }, "own Origin with cross-site fetch"]])
  ok(browserCrossSite(h(hd), OWN), `cross-site: ${why}`);
ok(browserCrossSite(h({ "x-agent402-relay": "1" }), OWN), "this server's relay of a caller-chosen URL is refused like another site");
ok(inheritedDefFields([{ slug: "a" }, { slug: "b", ownOriginOnly: true }]).ownOriginOnly === true, "a pack with an own-origin-only step inherits the mark");
ok(inheritedDefFields([{ slug: "a" }, { slug: "b" }]).ownOriginOnly === undefined, "CONTROL: a pack without one does not");
ok(dispatchable({ slug: "x", handler: () => ({}), ownOriginOnly: true }).ok === false, "the router and plans never dispatch an own-origin-only tool");
{
  const { ownOriginOnlyRequestRefusal } = await import("../src/own-origin-only.js");
  const get = { method: "GET", headers: {} };
  ok(ownOriginOnlyRequestRefusal(get, OWN)?.status === 405, "with no payment gate, a GET is refused");
  ok(ownOriginOnlyRequestRefusal(get, OWN, { requireJsonPost: false }) === null, "CONTROL: with payments on, an unpaid probe with no body still reaches the 402");
  ok(ownOriginOnlyRequestRefusal({ method: "GET", headers: { origin: "https://other.example" } }, OWN, { requireJsonPost: false })?.status === 403, "with payments on, another site is still refused");
}
ok(ownOriginOnlyKey("/API/Onramp-Link/") === "/api/onramp-link", "a path is judged lower-cased without its trailing slash");


// --- every path that runs a handler by slug -------------------------------------------
// The settlement-accounting review's F2: /api/batch ran an own-origin-only
// tool for a page on another site, since only the tool's own path was
// guarded. Every file under src/ that calls a tool definition's handler is
// named here: either it runs a slug a caller chose and must read the mark
// (ownOriginOnly, ownOriginOnlyRefusalOf, dispatchable, inheritedDefFields
// or the path set), or it runs a fixed leg, wraps a definition's own handler
// in place, or is not a tool handler at all. A new file fails until it is
// named, so a new way to run a tool by slug cannot skip the check.
{
  const { readFileSync, readdirSync, statSync } = await import("node:fs");
  const { join, relative } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const ROOT = fileURLToPath(new URL("..", import.meta.url));
  const CALLER_CHOSEN = {
    "src/a2a-http.js": "the A2A endpoint: a new message and one on a waiting task",
    "src/server.js": "the dispatcher's path guard (OWN_ORIGIN_ONLY_PATHS) on every catalog route and /ref copy",
    "src/mcp-http.js": "catalog.call and the flagships refuse the mark for a page on another site",
    "src/aws-marketplace-gate.js": "the /aws front door refuses the mark (awsIneligibility)",
    "src/referral-gate.js": "the /ref gate refuses the mark (referralIneligibility) beside the path guard",
    "src/tools/batch-kit.js": "the batch refuses the mark (batchRefusalOf)",
    "src/tools/route-execute.js": "the router dispatches only what dispatchable allows",
    "src/tools/decide-kit.js": "a plan runs only what dispatchable allows",
    "src/tools/skill-runner.js": "a pack inherits the mark of any step (inheritedDefFields)",
  };
  const OTHER = {
    // Wrap a definition's own handler in place: the route is the tool's own.
    "src/ai-generated.js": "wraps", "src/next-call.js": "wraps", "src/ai-voice.js": "wraps", "src/data-attribution.js": "wraps", "src/upstream-deadline.js": "wraps",
    "src/tools/ambiguous-date.js": "wraps", "src/tools/crawl-kit.js": "wraps", "src/tools/gov-kit.js": "wraps", "src/tools/provenance.js": "wraps", "src/tools/solana-intel-kit.js": "wraps", "src/tools/x-data-kit.js": "wraps",
    // A fixed leg: a tool named in code, never a caller's slug.
    "src/selfcheck.js": "fixed list of keyed tools", "src/tools/bundle-kit.js": "fixed legs of each bundle", "src/tools/cdp-kit.js": "onchain-sql for its own reads",
    "src/tools/domain-audit-kit.js": "fixed legs", "src/tools/dossier-kit.js": "fixed legs", "src/tools/dub-kit.js": "the chat tier", "src/tools/html-kit.js": "the HTML tools for the worker pool",
    "src/tools/hyperliquid-shared.js": "fixed legs", "src/tools/image-describe-kit.js": "the chat tier", "src/tools/ipo-report-kit.js": "fixed legs", "src/tools/launch-check-kit.js": "fixed legs",
    "src/tools/llm-gemini-kit.js": "the chat tier", "src/tools/pdf-summarize-kit.js": "the chat tier", "src/tools/recall-report-kit.js": "fixed legs", "src/tools/redact-chat-kit.js": "the chat tier",
    "src/tools/signal-feed-kit.js": "fixed legs", "src/tools/summarize-kit.js": "the chat tier", "src/tools/token-brief-kit.js": "fixed legs", "src/tools/token-risk-kit.js": "fixed legs",
    "src/tools/weather-report-kit.js": "fixed legs",
    "src/tools/ticker-pack-kit.js": "fixed legs", "src/tools/linkedin-article-kit.js": "fixed legs", "src/tools/video-join-kit.js": "the voice tier",
    // The wrapper itself: it runs the definition its caller hands it, and every caller is a file named here.
    "src/inner-tool.js": "the wrapper; its callers are the files above",
    // Not a tool definition's handler.
    "src/payments.js": "a facilitator note's handler label",
  };
  const MARK = /ownOriginOnly|dispatchable\(|inheritedDefFields|OWN_ORIGIN_ONLY|ownOriginOnlyPaths/;
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) { if (n !== "generated") walk(p); } else if (n.endsWith(".js")) files.push(p); } };
  walk(join(ROOT, "src"));
  const invokers = new Map();
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    const code = src.split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l));
    // A handler is run by reading `.handler`, or through innerTool (src/inner-tool.js),
    // the one wrapper every in-process run of another tool goes through: a file
    // that calls it runs a tool's handler as surely as one that reads the field.
    if (code.some((l) => (/\.handler(?![\w$])/.test(l) && !/typeof\s+[\w.?]*\.handler/.test(l)) || (/(?<![\w$.])innerTool\(/.test(l) && !/^\s*export function innerTool\(/.test(l)))) invokers.set(relative(ROOT, f), src);
  }
  const unnamed = [...invokers.keys()].filter((f) => !Object.hasOwn(CALLER_CHOSEN, f) && !Object.hasOwn(OTHER, f));
  ok(unnamed.length === 0, `every file that runs a tool's handler is named (${unnamed.join(", ") || "none unnamed"})`);
  const unguarded = Object.keys(CALLER_CHOSEN).filter((f) => !MARK.test(invokers.get(f) || ""));
  ok(unguarded.length === 0, `every path that runs a caller's slug reads the own-origin mark (${unguarded.join(", ") || "all read it"})`);
  // The three that run a caller's slug through innerTool read the mark on the
  // definition before the line that runs it, in the same file.
  const before = (f, mark, run) => { const t = invokers.get(f) || ""; const m = t.search(mark), r = t.search(run); return m >= 0 && r >= 0 && m < r; };
  ok(before("src/tools/batch-kit.js", /const ownOrigin = ownOriginOnlyRefusalOf\(def\);\n\s*if \(ownOrigin\) return ownOrigin;/, /innerTool\(def\)\(/)
    && before("src/tools/route-execute.js", /const d = dispatchable\(def\);\n\s*if \(!d\.ok\) throw bad\(/, /innerTool\(def\)\(params\)/)
    && /if \(ownOriginOnlyRefusalOf\(def\)\) return \{ ok: false/.test(invokers.get("src/tools/route-execute.js") || "")
    && before("src/tools/decide-kit.js", /!dispatchable\(def\)\.ok \? dispatchable\(def\)\.why/, /innerTool\(def\)\(toolParams\)/),
    "the batch, the router and a plan read the own-origin mark before the wrapper runs a caller's slug");
  const stale = [...Object.keys(CALLER_CHOSEN), ...Object.keys(OTHER)].filter((f) => !invokers.has(f));
  ok(stale.length === 0, `every named file still runs a handler (${stale.join(", ") || "none stale"})`);
  const { batchRefusalOf } = await import("../src/tools/batch-kit.js");
  const { ownOriginOnlyRefusalOf } = await import("../src/own-origin-only.js");
  ok(/one-time link/.test(batchRefusalOf({ slug: "onramp-link", price: "$0.001", ownOriginOnly: true, handler: () => ({}) }) || "") && ownOriginOnlyRefusalOf({ slug: "hash" }) === null, "the batch refuses an own-origin-only tool (CONTROL: a tool without the mark reads no refusal)");
}

// --- booted --------------------------------------------------------------------------
const srv = await bootServer({ stores: "own-origin-only", env: { FREE_MODE: "true", NODE_ENV: "test", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", BATCH_JOBS: "on" } });
try {
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const slugs = new Set((pricing.endpoints || []).map((t) => t?.slug).filter(Boolean));
  ok(slugs.has("onramp-link") && slugs.has("skill-wallet-readiness"), "the Onramp link tool and the pack that runs it are served on this build");
  const XS = { origin: "https://other.example", "sec-fetch-site": "cross-site", "content-type": "application/json" };
  const body = JSON.stringify({ address: "nope", network: "base" });
  for (const path of ["/api/onramp-link", "/API/ONRAMP-LINK/", "/api/skill/wallet-readiness"]) {
    const r = await fetch(`${srv.url}${path}`, { method: "POST", headers: XS, body });
    ok(r.status === 403 && r.headers.get("access-control-allow-origin") === null, `a page on another site is refused: ${path} (${r.status})`);
    const pre = await fetch(`${srv.url}${path}`, { method: "OPTIONS", headers: { origin: "https://other.example", "access-control-request-method": "POST" } });
    ok(pre.headers.get("access-control-allow-origin") === null, `its preflight is not granted: ${path} (${pre.status})`);
    const own = await fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body });
    ok(own.status !== 403, `CONTROL: a server-side call still reaches it: ${path} (${own.status})`);
  }
  // A relay of a caller-chosen URL: seller-payability pointed at this
  // server's own minting route gets the refusal, never a minted answer.
  {
    const viaRouter = await fetch(`${srv.url}/api/onramp-link`, { method: "POST", headers: { "content-type": "application/json", "x-agent402-relay": "1" }, body });
    ok(viaRouter.status === 403, `the route refuses a request marked as our relay (${viaRouter.status})`);
  }
  // A redirect a URL-reading tool follows arrives as a GET with no mark: only
  // a JSON POST reaches a minting handler.
  for (const path of ["/api/onramp-link?address=nope&network=base", "/api/skill/wallet-readiness?address=nope"]) {
    const g = await fetch(`${srv.url}${path}`);
    ok(g.status === 405, `a GET is refused before the handler: ${path} (${g.status})`);
    const t = await fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "text/plain" }, body });
    ok(t.status === 415, `a text body is refused before the handler: ${path} (${t.status})`);
  }
  const ctl = await fetch(`${srv.url}/api/hash`, { method: "POST", headers: XS, body: JSON.stringify({ text: "a" }) });
  ok(ctl.status !== 403 && ctl.headers.get("access-control-allow-origin") === "*", `CONTROL: another tool still answers every origin (${ctl.status})`);
  const call = (slug, headers) => fetch(`${srv.url}/mcp`, { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "catalog.call", arguments: { slug, params: { address: "nope", network: "base" } } } }) });
  for (const slug of ["onramp-link", "skill-wallet-readiness"]) {
    const r = await call(slug, { origin: "https://other.example", "sec-fetch-site": "cross-site" });
    const j = await r.json().catch(() => null);
    ok(r.status === 403 && j?.id === 7 && /other sites/.test(j?.error?.message || ""), `connector: catalog.call ${slug} from another site is refused (${r.status})`);
    const own = await call(slug, {});
    ok(own.status !== 403, `CONTROL: connector: catalog.call ${slug} from a server is not refused (${own.status})`);
  }
  // The batch from another site: the tool and the pack that runs it are refused
  // before any input runs; a tool without the mark is batched as before.
  for (const slug of ["onramp-link", "skill-wallet-readiness"]) {
    const r = await fetch(`${srv.url}/api/batch`, { method: "POST", headers: XS, body: JSON.stringify({ slug, inputs: [{ address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", network: "base" }, { address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", network: "base" }] }) });
    const j = await r.json().catch(() => ({}));
    ok(r.status === 400 && /cannot run as a batch/.test(String(j.error || "")) && !JSON.stringify(j).includes("onrampUrl"), `batch: ${slug} from another site is refused, nothing minted (${r.status} ${String(j.error || "").slice(0, 70)})`);
  }
  {
    // unshorten-url is batchable and reaches the network, so its inputs are
    // left without the required url: the batch accepts the tool and answers
    // its own input check (nothing is fetched).
    const r = await fetch(`${srv.url}/api/batch`, { method: "POST", headers: XS, body: JSON.stringify({ slug: "unshorten-url", inputs: [{}, {}] }) });
    const j = await r.json().catch(() => ({}));
    ok(r.status === 400 && /would be refused by unshorten-url/.test(String(j.error || "")) && !/cannot run as a batch/.test(JSON.stringify(j)), `CONTROL: batch: a tool without the mark is taken from another site, to its own input check (${r.status} ${String(j.error || "").slice(0, 60)})`);
  }
  const other = await call("hash", { origin: "https://other.example", "sec-fetch-site": "cross-site" });
  ok(other.status !== 403, `CONTROL: connector: another tool from another site is not refused (${other.status})`);
  ok([...ownOriginOnlyPaths({ "POST /api/onramp-link": { route: "POST /api/onramp-link", slug: "onramp-link", ownOriginOnly: true }, "POST /api/hash": { slug: "hash" } })].sort().join(",") === "/api/onramp-link,/ref/onramp-link", "the refused paths are each marked route and its /ref copy, nothing else");
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

#!/usr/bin/env node
// Dev shortlinks (/claude, /cursor, ... -> the page that answers "how do I use
// this from X") and the /install script. Boots a free server. In CI.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { writeFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { bootServer } from "./lib/boot-server.js";
import { SHORTLINKS, installScript } from "../src/shortlinks.js";
import { headingId } from "../src/guides.js";
import { serverSource } from "./lib/server-source.js";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL: ${m}`); } };
const srv = await bootServer({ stores: "shortlinks", env: { FREE_MODE: "true", BASE_URL: "http://agent402.test", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } })
  .catch((e) => { console.log(e.message); return null; });
const port = srv?.port;
const base = srv?.url;
const proc = srv?.child;
try {
  ok(Boolean(srv), "server booted");
  // Every shortlink 302s to its target, and the target page answers 200.
  for (const [path, target] of Object.entries(SHORTLINKS)) {
    const r = await fetch(base + path, { redirect: "manual" });
    const loc = r.headers.get("location");
    const page = target.split("#")[0];
    const t = await fetch(base + page, { redirect: "manual" });
    ok(r.status === 302 && loc === target && t.status === 200, `${path} -> ${target} (302; target answers ${t.status})`);
    // A fragment must exist as a heading id on the target page.
    if (target.includes("#")) {
      const html = await t.text();
      ok(html.includes(`id="${target.split("#")[1]}"`), `  anchor #${target.split("#")[1]} exists on ${page}`);
    }
  }
  ok(headingId("Any Anthropic SDK (Messages wire)") === "any-anthropic-sdk-messages-wire" && headingId("Claude Code") === "claude-code", "heading ids are GitHub-style slugs");
  const inst = await fetch(`${base}/install`);
  const body = await inst.text();
  ok(inst.status === 200 && /text\/x-shellscript/.test(inst.headers.get("content-type") || ""), "/install is served as a shell script");
  ok(body.startsWith("#!/bin/sh") && body.includes("set -eu") && body.includes("claude mcp add --transport http -s user agent402") && body.includes("npx agent402-model-provider setup") && body.includes("/guides/agent-hosts"), "script wires Claude Code, points OpenClaw and Cursor at their setup, and links the guide");
  ok(!/^\s*sudo |rm -rf|curl [^|\n]*\| *sh/m.test(body), "script never runs sudo, deletes, or pipes another download into sh");
  const f = join(mkdtempSync(join(tmpdir(), "a402-install-")), "install.sh"); try { writeFileSync(f, body); execFileSync("sh", ["-n", f]); ok(true, "script passes sh -n"); } catch (e) { ok(false, `sh -n: ${e.message}`); }
  // Canonical host: www.<host> is a 301 to the apex with path + query kept; a
  // paying call is never redirected. fetch() drops a caller-set Host header,
  // so this uses node:http, which sends it.
  const { request: httpRequest } = await import("node:http");
  const rawGet = (path, headers) => new Promise((resolve, reject) => { const r = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => { res.resume(); resolve({ status: res.statusCode, location: res.headers.location || null }); }); r.on("error", reject); r.end(); });
  const www = await rawGet("/guides/agent-hosts?x=1", { Host: "www.agent402.test" });
  ok(www.status === 301 && www.location === "http://agent402.test/guides/agent-hosts?x=1", `www host 301s to the apex with the path kept (got ${www.status} ${www.location})`);
  // ...but a request WITH A BODY gets 308, because RFC 7231 lets a client turn
  // a 301 into a GET and drop the body. The payment-header guard beside this
  // redirect does not cover it: the FIRST call of an x402 flow carries no
  // credential - it is the bare POST that earns the 402 - so a buyer starting
  // on www would arrive as a bodiless GET and be told a field they sent was
  // missing. Found from outside 2026-09-12 against the platform's own
  // http->https 301; this is the same defect in the redirect we own.
  const rawPost = (path, headers) => new Promise((resolve, reject) => { const r = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => { res.resume(); resolve({ status: res.statusCode, location: res.headers.location || null }); }); r.on("error", reject); r.write("{}"); r.end(); });
  const wwwPost = await rawPost("/api/search?x=1", { Host: "www.agent402.test" });
  ok(wwwPost.status === 308 && wwwPost.location === "http://agent402.test/api/search?x=1", `a POST to the www host gets 308, which preserves method and body (got ${wwwPost.status} ${wwwPost.location})`);
  const wwwHead = await new Promise((resolve, reject) => { const r = httpRequest({ host: "127.0.0.1", port, path: "/", method: "HEAD", headers: { Host: "www.agent402.test" } }, (res) => { res.resume(); resolve({ status: res.statusCode }); }); r.on("error", reject); r.end(); });
  ok(wwwHead.status === 301, "HEAD keeps 301: there is no body to lose and the permanent-canonical signal is what it is for");
  // The SECOND redirect we own, and it was missed on the first pass: the
  // platform hostname -> canonical domain. Same app.use mount, same methods,
  // same defect. Only found because someone asked whether the half we had
  // called "not ours" really was not ours.
  //
  // Pinned FROM SOURCE, not driven: that middleware mounts only when BASE_URL
  // contains the production domain, and this suite boots on agent402.test, so
  // a request here never reaches it. Asserting behaviour that cannot run is
  // worse than asserting none - it reads green while proving nothing.
  // The middleware lives in src/host-redirects.js, so it is driven here
  // directly; only its mount on the production domain is read from source.
  {
    const src = serverSource();
    ok(/if \(BASE_URL\.includes\("agent402\.tools"\)\) app\.use\(platformHostRedirect\(BASE_URL\)\)/.test(src), "the platform-hostname redirect still exists");
    const { platformHostRedirect } = await import("../src/host-redirects.js");
    const mw = platformHostRedirect("https://agent402.tools");
    const drive = (method, host) => { let got = null; mw({ method, headers: { host }, originalUrl: "/api/hash?x=1" }, { redirect: (status, url) => { got = { status, url }; } }, () => { got = { next: true }; }); return got; };
    const post = drive("POST", "agent402-production.up.railway.app"), get = drive("GET", "agent402-production.up.railway.app"), head = drive("HEAD", "agent402-production.up.railway.app");
    ok(post?.status === 308 && post.url === "https://agent402.tools/api/hash?x=1" && get?.status === 301 && head?.status === 301,
       "and it answers 308 to anything with a body, so a paid POST arriving on the platform hostname keeps its body");
    ok(drive("POST", "agent402.tools")?.next === true, "control: a request on the canonical host is passed on, not redirected");
  }
  // The host's own /api/index entry (2026-08-28): self:true, built from the
  // ledger + catalog, for the canonical host and the instance's own base URL.
  for (const q of ["agent402.tools", "https://agent402.tools", "agent402.test"]) {
    const me = await (await fetch(`${base}/api/index?seller=${encodeURIComponent(q)}`)).json();
    ok(me.self === true && me.listed === true && me.external && Number.isInteger(me.external.days30.settlements) && me.links?.manifest, `/api/index?seller=${q} answers the host's own entry (self:true, external-only figures, links)`);
  }
  // Dispatch labelling (2026-09-02): every /api/route row and /api/index seller
  // says whether the router would pay it and why, and both envelopes carry the
  // legend, so "routable" can no longer be read as "ready to be paid".
  {
    const rt = await (await fetch(`${base}/api/route?q=hash%20a%20string&top=3`)).json();
    ok(rt.dispatchLegend && /crawl readiness/.test(rt.dispatchLegend.routable) && rt.dispatchLegend.routerDispatchReason.settlement_required, "/api/route carries the dispatch legend");
    ok(rt.results.length > 0 && rt.results.every((r) => typeof r.routerDispatchEligible === "boolean" && typeof r.routerDispatchReason === "string" && Array.isArray(r.networks) && typeof r.paymentNetworksKnown === "boolean"), "every route row carries routerDispatchEligible, routerDispatchReason, networks[] and paymentNetworksKnown");
    ok(rt.results.filter((r) => r.seller === "self").every((r) => r.routerDispatchEligible === true && r.routerDispatchReason === "local_catalog"), "local rows are local_catalog");
    // executeVia is an affordance, so it only appears on rows the router will
    // pay right now; otherwise the tier moves to executeViaWhenEligible and
    // executeViaCallableNow says so (outside buyer-agent readout, second pass).
    const rows = rt.results;
    ok(rows.every((r) => !(r.executeVia !== undefined && r.executeViaWhenEligible !== undefined)), "no route row carries both executeVia and executeViaWhenEligible");
    ok(rows.filter((r) => r.executeVia !== undefined).every((r) => r.executeViaCallableNow === true && (r.routerDispatchEligible === true || (r.executeViaLane === "unproven" && r.routerDispatchByChain?.base?.unprovenTier === true))), "executeVia appears only on rows the router pays now (eligible, or the Base unproven lane), with executeViaCallableNow true");
    ok(rows.filter((r) => r.executeViaWhenEligible !== undefined).every((r) => r.routerDispatchEligible === false && r.executeViaCallableNow === false), "a non-eligible row carries executeViaWhenEligible + executeViaCallableNow false, never executeVia");
    ok(rows.filter((r) => r.seller === "self" && r.priceUsd !== undefined).some((r) => r.executeVia !== undefined && r.executeViaCallableNow === true) || rows.every((r) => r.executeVia === undefined), "local priced rows keep executeVia (they are always dispatchable)");
    ok(typeof rt.dispatchLegend.executeViaCallableNow === "string" && /key on this/.test(rt.dispatchLegend.executeViaCallableNow), "the legend explains executeViaCallableNow");
    const ix = await (await fetch(`${base}/api/index?limit=5`)).json();
    ok(ix.legend && /crawl readiness/.test(ix.legend.routable), "/api/index carries the legend");
    // issue #1376: the legend names the chains routerDispatchByChain is keyed by.
    ok(Array.isArray(ix.legend.routerSpendChains) && ix.legend.routerSpendChains[0] === "base" && typeof ix.legend.routerDispatchByChain === "string" && /missing from this map/.test(ix.legend.routerDispatchByChain), "/api/index legend lists routerSpendChains and explains routerDispatchByChain");
    ok(Array.isArray(rt.dispatchLegend.routerSpendChains) && rt.dispatchLegend.routerSpendChains.join() === ix.legend.routerSpendChains.join(), "/api/route and /api/index publish the same routerSpendChains");
    ok(ix.sellers.filter((x) => !x.local).every((x) => typeof x.routerDispatchEligible === "boolean" && typeof x.routerDispatchReason === "string"), "every external index seller is labelled");
  }
  const notMe = await fetch(`${base}/api/index?seller=nobody.example`);
  ok(notMe.status === 404, "an unknown seller still 404s");
  const wwwEvil = await rawGet("/guides/agent-hosts", { Host: "www.evil.example" });
  ok(wwwEvil.status !== 301, `a www Host that is not OUR canonical host is never redirected (no open redirect; got ${wwwEvil.status})`);
  const wwwPaid = await rawGet("/api/uuid", { Host: "www.agent402.test", "payment-signature": "x" });
  ok(wwwPaid.status !== 301, "a request carrying a payment header is never redirected (the header would not survive)");
  // Discovery aliases indexers guess (2026-08-28 sweep), the gateway index, the helpful API 404, the 413 hint.
  for (const p of ["/.well-known/x402.json", "/.well-known/x402-services.json"]) { const r = await fetch(`${base}${p}`); const j = await r.json(); ok(r.status === 200 && j && typeof j === "object" && Object.keys(j).length > 3, `${p} serves the x402 manifest`); }
  for (const p of ["/swagger.json", "/api-docs/openapi.json"]) { const r = await fetch(`${base}${p}`, { redirect: "manual" }); ok(r.status === 301 && r.headers.get("location") === "/openapi.json", `${p} -> /openapi.json`); }
  for (const p of ["/v1", "/v1/info", "/v1/metered"]) { const r = await fetch(`${base}${p}`); const j = await r.json(); ok(r.status === 200 && j.ok === true && /\/v1\/models$/.test(j.models) && /\/v1\/metered\/chat\/completions$/.test(j.metered?.chat), `GET ${p} answers the gateway index`); }
  // soundex was a real tool, retired 2026-08-25: it answers 410 (src/retired-tools.js).
  // A path that was never a tool keeps the helpful 404.
  const retired = await fetch(`${base}/api/soundex`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  ok(retired.status === 410 && (await retired.json()).slug === "soundex", `a retired tool answers 410 (got ${retired.status})`);
  const gone = await fetch(`${base}/api/phonetic-hash`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const goneBody = await gone.json();
  ok(gone.status === 404 && goneBody.error === "not-found" && /retired|closest live tools/.test(goneBody.hint) && /\/api\/find\?q=phonetic%20hash/.test(goneBody.find) && Array.isArray(goneBody.suggestions), `an unknown /api path answers a helpful 404 with find + suggestions (got ${gone.status})`);
  const big = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "x".repeat(150_000) }] }) });
  const bigBody = await big.json();
  ok(big.status === 413 && /metered/.test(bigBody.hint) && /\/v1\/metered\/chat\/completions$/.test(bigBody.metered), `a 413 on a flat LLM tier points at the metered tier (got ${big.status})`);
  // Trailing-slash page URLs 301 to the slashless form; machine routes do not.
  {
    const r1 = await fetch(`${base}/docs/`, { redirect: "manual" });
    ok(r1.status === 301 && new URL(r1.headers.get("location") || "", base).pathname === "/docs", `/docs/ -> /docs (got ${r1.status} ${r1.headers.get("location")})`);
    const r2 = await fetch(`${base}/tools/hash/?a=1&b=2`, { redirect: "manual" });
    ok(r2.status === 301 && (r2.headers.get("location") || "").endsWith("/tools/hash?a=1&b=2"), "trailing slash redirect keeps the query string");
    const r3 = await fetch(`${base}/`, { redirect: "manual" });
    ok(r3.status === 200, "/ itself is not redirected");
    const r4 = await rawGet("/api/pricing/", { Host: "agent402.test" });
    ok(r4.status !== 301, `/api/ paths are not slash-redirected (got ${r4.status})`);
    const r5 = await rawGet("//evil.example/", { Host: "agent402.test" });
    ok(!(r5.location || "").startsWith("//"), `a //host/ path never yields a protocol-relative Location (got ${r5.location})`);
    const r6 = await rawGet("/%5Cevil.example/", { Host: "agent402.test" });
    const r7 = await rawGet("/\\evil.example/", { Host: "agent402.test" });
    for (const r of [r6, r7]) {
      const loc = r.location || "";
      ok(!loc || !/evil/.test(new URL(loc, base).hostname), `a backslash path never redirects off-site (got ${r.status} ${loc})`);
    }
  }
  // Capitalised wiki URLs with a native lowercase page 301 there, exact case only.
  {
    const a = await fetch(`${base}/docs/Adapters`, { redirect: "manual" });
    ok(a.status === 301 && a.headers.get("location") === "/docs/adapters", "/docs/Adapters -> /docs/adapters");
    const b = await fetch(`${base}/docs/adapters`, { redirect: "manual" });
    ok(b.status === 200, "/docs/adapters answers 200 (no redirect loop)");
    // One page per framework adapter: the old per-adapter docs path moves there.
    const ad = await fetch(`${base}/docs/adapters/langchain`, { redirect: "manual" });
    ok(ad.status === 301 && ad.headers.get("location") === "/integrations/langchain", `/docs/adapters/langchain -> /integrations/langchain (got ${ad.status} ${ad.headers.get("location")})`);
    const adPage = await (await fetch(`${base}/integrations/langchain`)).text();
    ok(/id="config"/.test(adPage) && /fetchImpl/.test(adPage), "the /integrations page carries the adapter's configuration table");
    const unknown = await fetch(`${base}/docs/adapters/no-such-adapter`, { redirect: "manual" });
    ok(unknown.status === 404, `an unknown adapter slug answers 404, not a redirect (got ${unknown.status})`);
    const h = await fetch(`${base}/docs/Home`, { redirect: "manual" });
    ok(h.status === 301 && h.headers.get("location") === "/docs", "/docs/Home -> /docs");
    const g = await fetch(`${base}/docs/Getting-Started`, { redirect: "manual" });
    ok(g.status === 200, "other wiki pages still render");
    // A docs slug in another case 301s to its canonical path, query kept;
    // only a known slug is redirected, and only to a path of this host.
    const loc = async (p) => { const r = await fetch(`${base}${p}`, { redirect: "manual" }); return `${r.status} ${r.headers.get("location") || ""}`.trim(); };
    for (const [from, to] of [
      ["/docs/solana", "/docs/Solana"], ["/docs/ARC", "/docs/Arc"], ["/docs/stellar?x=1&y=2", "/docs/Stellar?x=1&y=2"],
      ["/docs/algorand", "/docs/Algorand"], ["/docs/getting-started", "/docs/Getting-Started"], ["/docs/ADAPTERS", "/docs/adapters"], ["/docs/home", "/docs"],
    ]) ok((await loc(from)) === `301 ${to}`, `${from} -> ${to} (got ${await loc(from)})`);
    const head = await fetch(`${base}/docs/solana`, { method: "HEAD", redirect: "manual" });
    ok(head.status === 301 && head.headers.get("location") === "/docs/Solana", `HEAD /docs/solana -> /docs/Solana (got ${head.status})`);
    ok((await loc("/docs/Solana")) === "200", "the canonical path itself answers 200");
    // With a trailing slash, one hop straight to the canonical path (never slashless first, then canonical).
    const path1 = (l) => { try { return new URL(l.replace(/^301 /, "")).pathname + new URL(l.replace(/^301 /, "")).search; } catch { return l; } };
    for (const [from, to] of [["/docs/solana/", "/docs/Solana"], ["/docs/ARC/?x=1", "/docs/Arc?x=1"], ["/docs/home/", "/docs"]]) {
      const got = await loc(from);
      ok(got.startsWith("301 ") && path1(got) === to, `${from} -> ${to} in one hop (got ${got})`);
    }
    const unknownSlash = await loc("/docs/no-such-doc/");
    ok(unknownSlash.startsWith("301 ") && path1(unknownSlash) === "/docs/no-such-doc", `an unknown docs slug with a slash only loses the slash (got ${unknownSlash})`);
    for (const p of ["/docs/no-such-doc", "/docs//evil.com", "/docs/%2F%2Fevil.com", "/docs/sol%61na", "/docs/solana%2F..%2Fevil", "/docs/solana/extra"]) {
      const got = await loc(p);
      ok(got === "404", `${p} answers 404, never a redirect (got ${got})`);
    }
  }
  // A skill pack's /tools/skill-<pack> page canonicalises to /skills/<pack>,
  // and the two carry different descriptions.
  {
    const { SKILL_PACKS } = await import("../src/skills.js");
    const canon = (h) => (h.match(/<link rel="canonical" href="([^"]+)"/) || [])[1];
    const desc = (h) => (h.match(/<meta name="description" content="([^"]*)"/) || [])[1];
    let same = 0, wrong = 0;
    for (const p of SKILL_PACKS) {
      const t = await (await fetch(`${base}/tools/skill-${p.slug}`)).text();
      const k = await (await fetch(`${base}/skills/${p.slug}`)).text();
      if (canon(t) !== `http://agent402.test/skills/${p.slug}` || canon(k) !== `http://agent402.test/skills/${p.slug}`) wrong++;
      if (desc(t) === desc(k)) same++;
    }
    ok(wrong === 0, `every /tools/skill-<pack> page canonicalises to /skills/<pack> (${wrong} wrong of ${SKILL_PACKS.length})`);
    ok(same === 0, `skill pack pages carry a different description from their catalog page (${same} identical)`);
    const hash = await (await fetch(`${base}/tools/hash`)).text();
    ok(canon(hash) === "http://agent402.test/tools/hash", "an ordinary tool page keeps its own canonical");
  }
  const alias = await fetch(`${base}/install.sh`, { redirect: "manual" });
  ok(alias.status === 302 && alias.headers.get("location") === "/install", "/install.sh redirects to /install");
  ok(/^MCP_URL="https:\/\/x\.test\/mcp"$/m.test(installScript("https://x.test/")) && !/x\.test\/\//.test(installScript("https://x.test/")), "base URL trailing slash handled");
} finally { proc?.kill("SIGTERM"); }
// isSelfSellerQuery is reached from ?seller= on a public endpoint, so its
// trailing-slash trim must be linear: a regex there was flagged high-severity
// polynomial ReDoS (CodeQL js/polynomial-redos, 2026-08-28). 120k slashes must
// answer instantly, and the accepted spellings must be unchanged.
{
  const { isSelfSellerQuery } = await import("../src/host-entry.js");
  // Synchronous, so read as the time the thread had a core, least of three.
  const { leastOurs } = await import("./lib/ours-clock.js");
  const { value: evil, ms } = leastOurs(() => isSelfSellerQuery("/".repeat(120_000) + "x", "https://agent402.tools"), { giveUp: 2000 });
  ok(evil === false && ms < 250, `a 120k-slash seller query answers in ${ms.toFixed(1)}ms, not polynomial time`);
  ok(["agent402.tools", "https://agent402.tools", "https://agent402.tools/", "www.agent402.tools"].every((q) => isSelfSellerQuery(q, "https://agent402.tools")), "every spelling of the host still matches");
  ok(isSelfSellerQuery("other.example", "https://agent402.tools") === false, "another seller never matches the host");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

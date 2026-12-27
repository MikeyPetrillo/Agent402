// Static, server-rendered HTML surfaces: /privacy, /terms, /faq,
// /leaderboard, /index, /tools, /skills, /. These are the human-readable
// counterparts to the JSON discovery surfaces — listing portals link to them,
// Google indexes them, and a /privacy or /terms 500 silently breaks the
// "site is up" perception even when every API is fine.
//
// A render-time regression in any one page handler (e.g., an undefined
// snapshot field in ledgerLeaderboardPage) returns 500
// in a way that the API-only health probe never sees. This smoke test boots
// FREE_MODE and asserts each page:
//
//   1. Returns 200 with text/html.
//   2. Has a non-trivial body length (a blank 200 is a regression too).
//   3. Carries a page-specific anchor string in the title — so a future
//      change that silently swaps two handlers (e.g., /terms returning the
//      FAQ page) surfaces here instead of in production.
//
//   node scripts/test-static-pages.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { ownStoreEnv } from "./lib/own-stores.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WHY_POINTS, WHY_COMPARE, whyHomeClaims, whyJsonLd, whyDocsSectionHtml, whyTextHtml } from "../src/why.js";
import { llmsFullTxt } from "../src/seo.js";
import { USE_CASES, useCaseCost } from "../src/use-cases.js";
import { BADGE_STYLES } from "../src/badges.js";
import { esc } from "../src/ledger-chrome.js";
import { REPO_SLUG } from "../src/repo-link.js";
import { vendorHits, loadVendorData } from "./lib/vendor-names.js";
import { stripScripts, stripTags, stripRawText } from "./lib/html-text.js";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Port 0: the kernel assigns a free port, read back from the server's
// "listening on :<port>" line (scripts/test-port-hygiene.js).
let BASE = null;

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); try { proc.kill("SIGKILL"); } catch {} process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// Each page is keyed by its path with the anchor string we expect to find
// inside the served <title>. The anchor proves we got the right handler;
// a 200 with a wrong-but-valid HTML body would pass a content-type check.
const PAGES = [
  { path: "/privacy",     titleSubstr: "Privacy" },
  { path: "/faq",         titleSubstr: "FAQ" },
  { path: "/terms",       titleSubstr: "Terms" },
  { path: "/accessibility", titleSubstr: "Accessibility" },
  { path: "/leaderboard", titleSubstr: "Leaderboard" },
  { path: "/marketplace", titleSubstr: "marketplace" },
  { path: "/tools",       titleSubstr: "Agent402 Tools" },
  { path: "/skills",      titleSubstr: "skill" },
  { path: "/robinhood",   titleSubstr: "Robinhood" },
  { path: "/celo",        titleSubstr: "Celo" },
  { path: "/revenue",     titleSubstr: "Transactions" },
  { path: "/what-is-mpp", titleSubstr: "MPP" },
  { path: "/how-to-pay",  titleSubstr: "How to pay" },
  { path: "/start",       titleSubstr: "Start here" },
  { path: "/recipes",     titleSubstr: "Things you can do" },
  { path: "/speech",      titleSubstr: "Speech" },
  { path: "/agentic-finance", titleSubstr: "Agentic Finance" },
  { path: "/docs",         titleSubstr: "Docs" },
  { path: "/x402-test",    titleSubstr: "Test your x402 client" },
  { path: "/weather",     titleSubstr: "Weather tools" },
  { path: "/memory",      titleSubstr: "Memory for agents" },
  { path: "/alerts",      titleSubstr: "Alerts by webhook" },
  { path: "/markets",     titleSubstr: "Blockchain data" },
  { path: "/ai-chat",     titleSubstr: "AI chat" },
  { path: "/images-and-video", titleSubstr: "Image and video" },
  { path: "/security",    titleSubstr: "Security" },
  { path: "/listed",      titleSubstr: "Where Agent402 is listed" },
  { path: "/trust",       titleSubstr: "Trust" },
  { path: "/crawler",     titleSubstr: "crawler" },
  { path: "/company",     titleSubstr: "Havok Holdings" },
  { path: "/press",       titleSubstr: "press kit" },
  { path: "/reports/sample/dossier", titleSubstr: "sample" },
  { path: "/proof",       titleSubstr: "Receipts" },
  { path: "/glossary",    titleSubstr: "glossary" },
  { path: "/learn",       titleSubstr: "Learn" },
  { path: "/learn/mpp",   titleSubstr: "MPP" },
  { path: "/integrations/tollbooth", titleSubstr: "agent402-tollbooth" },
  { path: "/integrations/claude-code", titleSubstr: "Agent402 models in Claude Code" },
  { path: "/integrations/codex-cli", titleSubstr: "Agent402 models in Codex CLI" },
  { path: "/integrations/aider", titleSubstr: "Agent402 models in Aider" },
  { path: "/integrations/grok-build", titleSubstr: "Agent402 tools in Grok Build (formerly Cursor)" },
  { path: "/integrations/opencode", titleSubstr: "Agent402 models in OpenCode" },
  { path: "/101",         titleSubstr: "101" },
  { path: "/mpp-marketplace", titleSubstr: "MPP marketplace" },
  { path: "/",            titleSubstr: "Agent402" },
];

// Offline: the sitemap's SEC entity pages would otherwise read live EDGAR
// (each degrades at once instead), whose answers follow the real calendar,
// so a run under a shifted clock waited out empty-search retries page by page.
const OFFLINE = ["--import", join(ROOT, "scripts/lib/guard-dns-offline.js"), "--import", join(ROOT, "scripts/lib/loopback-only-preload.js")];
const proc = spawn(process.execPath, [...OFFLINE, join(ROOT, "src", "server.js")], {
  cwd: ROOT,
  // Its own file stores: a switch another run left in a shared default file
  // (the wind-down state among them) is never read by this server.
  env: { ...process.env, ...ownStoreEnv("static-pages"), FREE_MODE: "true", PORT: "0", X402_SYNC_ON_START: "false", BLOCKING_DOMAINS: "" },
  stdio: ["ignore", "pipe", "ignore"],
});
let bootLog = "";
proc.stdout.on("data", (d) => { if (!BASE) bootLog = (bootLog + d).slice(-20_000); });

try {
  await waitUntil(() => { const m = bootLog.match(/listening on :(\d+)/); if (m) BASE = `http://127.0.0.1:${m[1]}`; return !!BASE; }, { deadlineMs: 120_000, stepMs: 500 });
  if (!BASE) fail(`server never printed its port inside the 120 s deadline:\n${bootLog.slice(-600)}`);
  await waitUntil(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  for (const { path, titleSubstr } of PAGES) {
    const res = await fetch(`${BASE}${path}`);
    ok(res.status === 200, `${path} → 200 (got ${res.status})`);
    const ct = res.headers.get("content-type") || "";
    ok(ct.includes("text/html"), `${path} content-type is text/html (got ${ct})`);
    const body = await res.text();
    // A CDN that rewrites email-shaped text would rewrite a pinned package
    // name ("name@1.2.3") in the served HTML, which a reader that runs no
    // script then sees broken. The shell wraps the whole body in the
    // no-rewrite markers, so every "@" on the page sits inside them.
    {
      const open = body.indexOf("<!--email_off-->"), close = body.lastIndexOf("<!--/email_off-->");
      const bodyAt = body.indexOf("<body"), endAt = body.lastIndexOf("</body>");
      ok(open > bodyAt && bodyAt >= 0 && close > open && close < endAt && body.slice(bodyAt, open).indexOf("@") < 0 && body.slice(close, endAt).indexOf("@") < 0, `${path} wraps its body in the no-rewrite markers`);
    }
    // 1KB floor — every page in this set carries a layout shell, head, nav,
    // and substantial content; a blank-template regression renders well
    // under this.
    ok(body.length >= 1024, `${path} body is non-trivial (got ${body.length} bytes)`);
    // Anchor lookup is case-insensitive so a future title rephrase doesn't
    // flake the test, but the anchor itself is specific enough that two
    // pages can't both match it.
    const titleMatch = body.match(/<title>([^<]+)<\/title>/i);
    ok(titleMatch != null, `${path} has a <title> tag`);
    const title = titleMatch?.[1] ?? "";
    ok(title.toLowerCase().includes(titleSubstr.toLowerCase()), `${path} title contains '${titleSubstr}' (got '${title}')`);
    if (path === "/marketplace") {
      // The unified marketplace surface (the old /index and /marketplaces 301
      // here) — its nav/footer must not link the retired standalone paths.
      ok(!body.includes('href="/economy"'), "/marketplace nav/footer carries no /economy link");
      ok(!body.includes('href="/index"'), "/marketplace nav/footer carries no /index link");
      // The folded economy strip: the /economy and /x402-economy 301s land on
      // /marketplace#economy (the footer's own Economy link was removed
      // 2026-07-29 as duplicative), and the route always renders the anchor —
      // x402EconomySnapshot never rejects (an errored snapshot keeps the
      // anchor with an honest "unavailable" line).
      ok(body.includes('id="economy"'), '/marketplace renders the id="economy" anchor');
    }
  }

  // Legacy marketplace surfaces must 301 straight to /marketplace — same
  // assertions as scripts/test-redirects.js, folded here so a regression
  // fails CI (test-redirects.js stays as a standalone prod probe).
  // A retired rail's chain page (src/rails.js RETIRED_RAILS) moves to the
  // marketplace, which still lists that chain's outside sellers.
  for (const path of ["/sei", "/optimism", "/avalanche"]) {
    const res = await fetch(`${BASE}${path}`, { redirect: "manual" });
    ok(res.status === 301 && res.headers.get("location") === "/marketplace", `${path} (a retired rail) → 301 /marketplace (got ${res.status} ${res.headers.get("location")})`);
  }
  for (const path of ["/index", "/marketplaces"]) {
    const res = await fetch(`${BASE}${path}`, { redirect: "manual" });
    ok(res.status === 301, `${path} → 301 (got ${res.status})`);
    ok(res.headers.get("location") === "/marketplace", `${path} Location is /marketplace (got ${res.headers.get("location")})`);
  }

  // Cursor is now Grok Build: the page's former address moves to its new one.
  {
    const res = await fetch(`${BASE}/integrations/cursor`, { redirect: "manual" });
    ok(res.status === 301 && res.headers.get("location") === "/integrations/grok-build", `/integrations/cursor → 301 /integrations/grok-build (got ${res.status} ${res.headers.get("location")})`);
  }

  // Both old economy pages folded into the marketplace: /x402-economy (the
  // on-chain settlement Observatory) and /economy (the leaderboard-derived
  // dashboard). Assert the permanent redirects instead of 200s — and that
  // they point straight at /marketplace, never chaining through the /index
  // 301 (a redirect Location must not point at another redirect).
  for (const path of ["/x402-economy", "/economy"]) {
    const res = await fetch(`${BASE}${path}`, { redirect: "manual" });
    ok(res.status === 301, `${path} → 301 (got ${res.status})`);
    ok(res.headers.get("location") === "/marketplace#economy", `${path} Location is /marketplace#economy (got ${res.headers.get("location")})`);
  }

  // The global error handler's HTML branch must itself be renderable. It
  // once referenced chrome.js exports that server.js never imported, so any
  // thrown error on an HTML route made the handler throw ReferenceError and
  // fall through to Express's default handler — which dumps `err.stack`
  // (absolute paths, module layout) unless NODE_ENV=production. Force the
  // path deterministically: an oversized JSON body on an HTML-accepting,
  // non-/api route makes express.json throw entity.too.large (413).
  {
    const res = await fetch(`${BASE}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/html" },
      body: `{"pad":"${"x".repeat(200 * 1024)}"}`,
    });
    ok(res.status === 413, `error handler HTML branch → 413 (got ${res.status})`);
    const body = await res.text();
    ok((res.headers.get("content-type") || "").includes("text/html"), "error page is text/html");
    ok(body.includes("<title>") && body.includes("413"), "error page renders the status template");
    ok(!/at .*\/src\/server\.js|ReferenceError|node_modules/.test(body), "error page leaks no stack frames or paths");
  }

// --- no page may ship a raw template placeholder --------------------------
// The homepage served `${usd0(CARD_LO)}` inside its AggregateOffer JSON-LD for
// an unknown period: a DOUBLE-QUOTED string containing ${...}, three lines
// above an FAQ answer that used the same helpers correctly inside a template
// literal. That is our structured data on the most important page on the site,
// and no guard could see it because every other check reads rendered values
// rather than looking for the syntax of an unrendered one.
{
  const bad = [];
  // Every page the sitemaps list, not only the hand-picked set above.
  const paths = new Set(PAGES.map((p) => p.path));
  for (const sm of ["/sitemap-pages.xml", "/sitemap-guides.xml"]) {
    const xml = await (await fetch(`${BASE}${sm}`)).text().catch(() => "");
    for (const m of xml.matchAll(/<loc>https?:\/\/[^/<]+(\/[^<]*)<\/loc>/g)) paths.add(m[1]);
  }
  for (const path of paths) {
    const p = { path };
    const html = await (await fetch(`${BASE}${p.path}`)).text().catch(() => "");
    // Code samples legitimately teach shell `${VAR}` syntax; scan the rest.
    const prose = String(html).replace(/<(pre|code)\b[\s\S]*?<\/\1>/gi, "");
    const hits = [...prose.matchAll(/\$\{[A-Za-z0-9_.()\[\] ]{1,60}\}/g)].map((m) => m[0]);
    if (hits.length) bad.push(`${p.path}: ${[...new Set(hits)].slice(0, 3).join(" ")}`);
  }
  ok(bad.length === 0, `no page ships an uninterpolated template placeholder${bad.length ? ` - ${bad.join(" | ")}` : ""}`);
}

// --- the repository path lives in hrefs, never in visible text ----------------
// Pages link the source with neutral words ("the source repository on
// GitHub", "open source"); the owner/name path appears only inside an href.
// Machine surfaces (llms.txt, openapi, JSON-LD) are not HTML text and stay URLs.
{
  const visibleText = (html) => stripTags(stripScripts(html))
    .replace(/&quot;/g, '"').replace(/&#47;|&#x2f;/gi, "/");
  const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const slugRe = new RegExp(reEsc(REPO_SLUG), "i");
  const ownerRe = new RegExp("\\b" + reEsc(REPO_SLUG.split("/")[0]) + "\\b", "i");
  ok(slugRe.test(visibleText(`<p>see github.com/${REPO_SLUG} here</p>`)) && !slugRe.test(visibleText(`<a href="https://github.com/${REPO_SLUG}">source</a>`)),
    "control: the repo-path check sees printed text and ignores an href");
  const paths = new Set([...PAGES.map((p) => p.path), "/terms", "/privacy", "/company", "/security", "/transparency", "/tools/github-repo"]);
  const xml = await (await fetch(`${BASE}/sitemap.xml`)).text().catch(() => "");
  for (const m of xml.matchAll(/<loc>https?:\/\/[^/<]+(\/[^<]*)<\/loc>/g)) paths.add(m[1].replace(/&amp;/g, "&"));
  const shown = [];
  // Style attributes in a page's markup (script, style, textarea and title
  // bodies and comments aside): the shell moves each into the page's
  // stylesheet (src/style-attributes.js), so a strict style-src-attr policy
  // holds on every served page.
  // Attributes are read one by one, so an example payload inside another
  // attribute's value (a tool's run button body) is not counted.
  const styleAttrs = (html) => { let n = 0; for (const m of stripRawText(html).matchAll(/<[a-zA-Z][a-zA-Z0-9-]*((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g)) if ([...m[1].matchAll(/\s+([^\s"'>\/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g)].some((a) => a[1].toLowerCase() === "style")) n++; return n; };
  ok(styleAttrs('<div style="x"></div><a href="/" style="y">') === 2 && styleAttrs('<div data-style="x"></div><script>"<b style=1>"</script><i data-run-body="&lt;p style=\\&quot;a\\&quot;&gt;">') === 0, "control: the style attribute count sees an attribute and ignores data-style, script text and text inside another attribute");
  const styled = [];
  let scanned = 0;
  for (const path of paths) {
    const res = await fetch(`${BASE}${path}`).catch(() => null);
    if (!res || !(res.headers.get("content-type") || "").includes("text/html")) continue;
    scanned++;
    const html = await res.text();
    const text = visibleText(html);
    const m = text.match(slugRe) || text.match(ownerRe);
    if (m) shown.push(`${path}: "${m[0]}"`);
    const n = styleAttrs(html);
    if (n) styled.push(`${path}: ${n}`);
  }
  ok(scanned >= PAGES.length, `the repo-path check read every HTML page (${scanned})`);
  ok(shown.length === 0, `no served HTML page prints the repository path as text${shown.length ? ` - ${shown.slice(0, 8).join(" | ")}` : ""}`);
  ok(styled.length === 0, `no served HTML page carries a style attribute (${scanned} pages)${styled.length ? ` - ${styled.slice(0, 8).join(" | ")}` : ""}`);
}

// --- the served catalog names no upstream vendor outside an attribution -----
// test-no-third-party-names.js reads the kits offline; this reads what the
// server actually publishes, which also covers tools built in server.js.
{
  const { vendors, allow } = loadVendorData();
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const rows = Array.isArray(pricing?.endpoints) ? pricing.endpoints : [];
  const named = [];
  for (const t of rows) for (const field of ["name", "description"]) if (vendorHits(t.slug, field, t[field], vendors, allow).length) named.push(`${t.slug} ${field}`);
  ok(rows.length >= 400, `the vendor check read the served catalog (${rows.length} tools)`);
  ok(named.length === 0, `no served tool name or description names an upstream vendor outside a required attribution${named.length ? ` - ${named.slice(0, 10).join(" | ")}` : ""}`);
}

// --- no page sells credits while credits are off ----------------------------
// Six pages and the /credits share card kept telling readers to buy a pack for
// two weeks after sales stopped (truth audit 2026-10-02): every guard read
// prices and counts, none read whether the thing offered can be bought. The
// booted server's own /credits page says which state it is in.
{
  const SELLS_CREDITS = /buy (?:a |credits )?(?:credits )?pack|buy credits by card|pack by card|top-up link|\$20, \$50 or \$100|card-credits key works on any paid tool|one card purchase|prepaid key its operator bought|sold at \/credits/i;
  ok(SELLS_CREDITS.test("Get the key once: buy a pack by card at /credits") && SELLS_CREDITS.test("No wallet? Buy credits by card."), "control: the credits-sale pattern matches the copy that shipped");
  const creditsPage = await (await fetch(`${BASE}/credits`)).text().catch(() => "");
  if (/not on sale/i.test(creditsPage)) {
    const paths = new Set(PAGES.map((p) => p.path));
    for (const sm of ["/sitemap-pages.xml", "/sitemap-guides.xml", "/sitemap-learn.xml"]) {
      const xml = await (await fetch(`${BASE}${sm}`)).text().catch(() => "");
      for (const m of xml.matchAll(/<loc>https?:\/\/[^/<]+(\/[^<]*)<\/loc>/g)) paths.add(m[1]);
    }
    paths.add("/og/credits.svg");
    const sells = [];
    for (const path of paths) {
      const html = await (await fetch(`${BASE}${path}`)).text().catch(() => "");
      const m = String(html).match(SELLS_CREDITS);
      if (m) sells.push(`${path}: "${m[0]}"`);
    }
    ok(sells.length === 0, `credits are off and no page or card offers to sell them${sells.length ? ` - ${sells.join(" | ")}` : ""}`);
  } else {
    console.log("skip - this boot sells credits (CREDITS_SALES on); the off-state copy check needs it off");
  }
}

// --- the first-call allowance is offered only while its switch is on --------
// Same rule as credits: copy that offers something reads the switch that
// sells it. firstCallAllowanceEnabled() is the allowance module's own read of
// FIRST_CALL_ALLOWANCE; the boot above inherits this process's environment.
{
  const { firstCallAllowanceEnabled } = await import("../src/first-call-allowance.js");
  const { FIRST_CALL_FREE_COPY } = await import("../src/front-door.js");
  ok(FIRST_CALL_FREE_COPY.test("a wallet's first EVM x402 call to web.search (at or under the cap) is free") &&!FIRST_CALL_FREE_COPY.test("Your first call in 60 seconds - free, no wallet"), "control: the first-call-free pattern matches the allowance clause and not the proof-of-work copy");
  const paths = new Set([...PAGES.map((p) => p.path), "/llms.txt", "/llms-full.txt", "/agents.md", "/openapi.json", "/.well-known/x402"]);
  for (const sm of ["/sitemap-pages.xml", "/sitemap-guides.xml", "/sitemap-learn.xml"]) {
    const xml = await (await fetch(`${BASE}${sm}`)).text().catch(() => "");
    for (const m of xml.matchAll(/<loc>https?:\/\/[^/<]+(\/[^<]*)<\/loc>/g)) paths.add(m[1]);
  }
  const offers = [];
  for (const path of paths) {
    const text = await (await fetch(`${BASE}${path}`)).text().catch(() => "");
    const m = String(text).match(FIRST_CALL_FREE_COPY);
    if (m) offers.push(path);
  }
  // The unpaid 402 body is read in both switch states by test-front-door.js
  // (this boot is FREE_MODE, so a paid route would run instead of answering 402).
  if (firstCallAllowanceEnabled()) {
    ok(offers.includes("/llms.txt") && offers.includes("/agents.md"), `the allowance is on and /llms.txt and /agents.md state it (${offers.join(", ")})`);
  } else {
    ok(offers.length === 0, `the allowance is off and no page, index or 402 body offers a free first call (${paths.size} paths read)${offers.length ? ` - ${offers.join(" | ")}` : ""}`);
  }
}

// --- A renamed guide answers 301 to its new slug (the chain count is not in a slug) ---
{
  const res = await fetch(`${BASE}/guides/why-twelve-chains?ref=x`, { redirect: "manual" });
  ok(res.status === 301 && res.headers.get("location") === "/guides/why-many-chains?ref=x", `/guides/why-twelve-chains -> 301 /guides/why-many-chains (got ${res.status} ${res.headers.get("location")})`);
  const now = await fetch(`${BASE}/guides/why-many-chains`);
  ok(now.status === 200 && /<link rel="canonical" href="[^"]*\/guides\/why-many-chains"/.test(await now.text()), "/guides/why-many-chains serves the guide under its own canonical");
}

// --- "Why pay here": three short claims on the home page (#why), the seven
// full rows and the side-by-side table on /docs#why; /why redirects there ---
{
  const res = await fetch(`${BASE}/why`, { redirect: "manual" });
  ok(res.status === 301, `/why → 301 (got ${res.status})`);
  ok(res.headers.get("location") === "/docs#why", `/why Location is /docs#why (got ${res.headers.get("location")})`);
  const home = await (await fetch(`${BASE}/`)).text();
  const hm = (home.match(/<section id="why"[\s\S]*?<\/section>/) || [""])[0];
  ok(hm.length > 0, "the home page renders the #why section");
  const claims = whyHomeClaims();
  ok(claims.length === 3, `the home page shows three claims (got ${claims.length})`);
  for (const c of claims) {
    ok(hm.includes(`id="why-${c.id}"`) && hm.includes(`<h3>${esc(c.t)}</h3>`) && hm.includes(`<p>${esc(c.s)}</p>`), `/#why shows the ${c.id} claim`);
    ok(c.t.length <= 40 && c.s.split(/\s+/).length <= 16, `/#why ${c.id} is short (${c.t.length} chars, ${c.s.split(/\s+/).length} words)`);
    ok(hm.includes(`href="${esc(c.link[0])}"`), `/#why ${c.id} links its proof ${c.link[0]}`);
  }
  ok(hm.includes('href="/docs#why"'), "the home #why links the full seven on /docs#why");
  ok(!/class="why-pt"|class="why-cmp"/.test(hm), "the home page no longer carries the full rows or the table");
  const docs = await (await fetch(`${BASE}/docs`)).text();
  const m = docs.match(/<section id="why"[\s\S]*?<\/section>/);
  ok(m != null, "/docs renders the full #why section");
  const why = m?.[0] || "";
  ok(WHY_POINTS.length === 7, `seven why points (got ${WHY_POINTS.length})`);
  {
    // The ItemList's name counts the points it lists; a typed number word drifts when a point is added.
    const named = () => whyJsonLd("https://agent402.tools").name;
    ok(/^Why pay here: seven things /.test(named()), `the #why ItemList names the seven points ("${named()}")`);
    WHY_POINTS.push({ id: "x", h: "x", p: "x" });
    const eight = named();
    WHY_POINTS.pop();
    ok(/^Why pay here: eight things /.test(eight), `the ItemList's count follows the points it lists ("${eight}")`);
    // The section's lead and the llms.txt line count the points too.
    const lead = () => (whyDocsSectionHtml().match(/<p [^>]*>([A-Z][a-z]+) claims, each linked/) || [])[1];
    const llms = () => (llmsFullTxt("https://agent402.tools", {}).match(/Why pay here \(([a-z]+) first-party differences/) || [])[1];
    ok(lead() === "Seven" && llms() === "seven", `/docs#why and llms-full.txt count the seven points ("${lead()}", "${llms()}")`);
    WHY_POINTS.push({ ...WHY_POINTS[0], id: "x" });
    const [lead8, llms8] = [lead(), llms()];
    WHY_POINTS.pop();
    ok(lead8 === "Eight" && llms8 === "eight", `the lead and llms-full.txt follow the points they list ("${lead8}", "${llms8}")`);
  }
  for (const w of WHY_POINTS) {
    ok(why.includes(`id="why-${w.id}"`) && why.includes(`<h3>${esc(w.t)}</h3>`), `/docs#why carries the ${w.id} row heading`);
    ok(typeof w.t === "string" && w.t.length <= 40, `/docs#why ${w.id} heading is short enough for one line (${w.t.length} chars)`);
    ok(typeof w.s === "string" && w.s.length > 20 && w.s.length <= 130 && why.includes(esc(w.s)), `/docs#why ${w.id} shows its one-sentence claim`);
    ok(why.includes(esc(w.h)) && why.includes(whyTextHtml(w.p)), `/docs#why ${w.id} keeps the full claim behind how it works`);
    ok(Array.isArray(w.links) && w.links.length >= 1 && w.links.length <= 2, `/docs#why ${w.id} shows one or two proof links on its row`);
    for (const [href] of [...w.links, ...(w.more || [])]) ok(why.includes(`href="${esc(href)}"`), `/docs#why ${w.id} links its proof ${href}`);
  }
  ok(why.includes('id="why-compare"') && why.includes('class="why-cmp"'), "/docs#why carries the side-by-side table");
  for (const c of WHY_COMPARE.cols) ok(why.includes(`<th scope="col">${esc(c)}</th>`), `/docs#why table has the "${c}" column`);
  for (const [label, ...cells] of WHY_COMPARE.rows) ok(why.includes(`<th scope="row">${esc(label)}</th>`) && cells.every((c) => why.includes(esc(c))), `/docs#why table has the "${label}" row`);
  ok(/"@id":"[^"]*\/docs#why"/.test(docs), "the seven points' ItemList is anchored on /docs");
  ok(!/"@id":"[^"]*\/#why"/.test(home), "...and no longer on the home page, which does not render them");
  ok((docs.match(/id="why"/g) || []).length === 1, "/docs carries one #why, the full section");
  for (const sm of ["/sitemap.xml", "/sitemap-pages.xml"]) {
    const xml = await (await fetch(`${BASE}${sm}`)).text();
    ok(!/\/why<\/loc>/.test(xml), `${sm} does not list /why`);
  }
}

// --- page claims read from their sources -------------------------------------
{
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const bySlug = new Map((pricing.endpoints || []).map((e) => [e.slug, e]));
  const strip = (h) => stripTags(stripScripts(h, "")).replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
  // /credits: a key holder's notice while sales are off, and an example whose
  // debit is the route's catalog price.
  const credits = strip(await (await fetch(`${BASE}/credits`)).text());
  if (/not on sale/i.test(credits)) ok(!/No account, no subscription, no wallet|card-native twin/.test(credits), "/credits with sales off carries no sales lede");
  const whois = bySlug.get("whois");
  if (whois) {
    const want = (20 - Number(whois.price.replace(/[^0-9.]/g, ""))).toFixed(3);
    ok(credits.includes(`curl -X ${whois.method}`) && credits.includes(whois.path) && credits.includes(`X-Credits-Balance: ${want}`), `/credits example uses ${whois.method} ${whois.path} and debits its catalog price (balance ${want})`);
  }
  // /markets: card blurbs end on a whole word, and the hero offers no
  // playground run for a tool the playground cannot run.
  const marketsHtml = await (await fetch(`${BASE}/markets`)).text();
  const blurbs = [...marketsHtml.matchAll(/<a class="mk-card[^"]*"[\s\S]*?<p>([\s\S]*?)<\/p>/g)].map((m) => m[1].trim());
  ok(blurbs.length > 5 && blurbs.every((b) => /[.!?)]$/.test(b) && !/(?:…|\.\.\.)$/.test(b)), `/markets card blurbs end on a sentence, never an ellipsis (${blurbs.filter((b) => !/[.!?)]$/.test(b) || /(?:…|\.\.\.)$/.test(b)).slice(0, 2).join(" | ")})`);
  const heroSlug = (marketsHtml.match(/href="\/tools\/([a-z0-9-]+)">Docs \+ sample output/) || [])[1];
  if (heroSlug && bySlug.get(heroSlug) && !bySlug.get(heroSlug).computePayable) ok(!marketsHtml.includes(`/playground?slug=${heroSlug}`), "/markets does not send a paid hero tool to the playground");
  // /monitors: the cap note names the research monitor's own behavior.
  ok(/research monitor sends no alerts/.test(strip(await (await fetch(`${BASE}/monitors`)).text())), "/monitors says the research monitor waits past the cap");
  // /playground: the picker lists free tools; a paid tool's setup link is
  // never inside a disabled button.
  // The picker's index is served with the page (free tools only); a tool's
  // form data is fetched when it is picked.
  const pg = await (await fetch(`${BASE}/js/playground.js`)).text();
  const pgPage = await (await fetch(`${BASE}/playground`)).text();
  const pgIndex = (JSON.parse((pgPage.match(/<script type="application\/json" id="pg-tools-data">([\s\S]*?)<\/script>/) || [])[1] || "{}").index) || [];
  ok(pgIndex.length > 0 && pgIndex.every((t) => bySlug.get(t.slug)?.computePayable === true) && !/dbtn\.disabled=true/.test(pg), `/playground lists free tools and puts the setup link outside any disabled button (${pgIndex.length})`);
}

// --- home: no stats strip under the two doors --------------------------------
{
  const home = await (await fetch(`${BASE}/`)).text();
  ok(!/class="hm-proof"/.test(home), "the home page has no full-width stats strip");
  ok(!/settlement rails · x402 \+ MPP|deducted from sellers · open source|priced tools · \d+ are skill packs/.test(home), "none of the strip's labels remain");
  // The hero's chains-live line counts the chains /api/rails offers, and says
  // no count when none is offered (a free-mode boot configures no rail).
  const offered = Number((await (await fetch(`${BASE}/api/rails`)).json().catch(() => ({}))).offered) || 0;
  ok(offered > 0 ? new RegExp(`>${offered} chains( \\+ Tempo)? live<`).test(home.replace(/<span class="ml-dot"><\/span>/g, "")) : !/\d+ chains( \+ Tempo)? live/.test(home), `control: the hero states the offered chain count (${offered}) and no other`);
  // The hero, credits not on sale (this boot): no report button, no card door,
  // one primary pill in the wallet door (scripts/test-front-door-card-path.js
  // holds the card door while credits are on sale).
  const hero = (home.match(/<header[\s\S]*?<\/header>/) || [""])[0];
  ok(hero.includes('href="/start"') && /btn-primary" href="\/start">Add to your agent</.test(hero), "hero primary is Add to your agent, to /start");
  ok((hero.match(/class="btn btn-[a-z]+"/g) || []).join() === 'class="btn btn-primary"' && /<a id="hm-new-here" href="\/start#new-here"[^>]*>New here\?</.test(hero) && !/id="hm-pay-card"/.test(hero), "the hero carries one primary action, the wallet door's, and New here as a text link (the nav links /tools)");
  // "Add to your agent" lands on /docs#add, which leads with the no-terminal
  // path (a custom connector in the Claude app), then the terminal lines.
  {
    const docsHtml = await (await fetch(`${BASE}/docs`)).text();
    const add = docsHtml.slice(docsHtml.indexOf('id="add"'));
    const addText = stripTags(stripScripts(add)).replace(/\s+/g, " ");
    const custom = addText.indexOf("Add custom connector"), term = addText.indexOf("claude mcp add");
    ok(custom > 0 && term > custom && /claude\.ai/.test(addText.slice(0, term)) && addText.slice(custom, term).includes("/mcp"), `/docs#add leads with the custom connector in the Claude app, then the terminal (${custom}, ${term})`);
  }
  ok(!/Buy a report|by card|agentic finance/i.test(hero.replace(/<div class="hm-obsidian[\s\S]*$/, "")), "hero copy carries no report, card or agentic-finance line");
}

// --- nav and footer: no /why, no For people, Tools named consistently --------
{
  for (const p of ["/", "/pricing", "/docs", "/company", "/reports"]) {
    const html = await (await fetch(`${BASE}${p}`)).text();
    const navHtml = (html.match(/<nav aria-label="Main" class="mlc-nav"[\s\S]*?<\/nav>/) || [""])[0];
    const footHtml = (html.match(/<footer[\s\S]*?<\/footer>/) || [""])[0];
    ok(navHtml.length > 1000 && footHtml.length > 500, `${p} renders the site nav and footer`);
    const chrome = navHtml + footHtml;
    ok(!/href="\/why["#]/.test(chrome), `${p} nav/footer carries no /why link`);
    ok(!/href="\/(docs)?#why"/.test(navHtml), `${p} nav carries no why pay here link`);
    ok(!/why pay here|WHY PAY HERE/i.test(navHtml), `${p} nav has no Why entry`);
    ok(!/For people|FOR PEOPLE/.test(navHtml), `${p} nav has no "For people" item`);
    ok(/<a class="ml-nav-link[^"]*" href="\/tools"[^>]*>Tools<\/a><button type="button" class="mlnav-toggle"/.test(navHtml), `${p} nav names /tools "Tools", its panel's button beside it`);
    ok(/href="\/tools" class="mlc-fl">tools<\/a>/.test(footHtml), `${p} footer names /tools "tools"`);
    ok(!/>catalog</.test(chrome), `${p} nav/footer never label /tools "catalog"`);
    // Company is a tap-menu row and one footer link (trust), not a bar word:
    // the bar holds the keyboard budget (scripts/test-a11y-controls.js).
    ok(/<a href="\/company"(?: aria-current="page")? class="ml-mm-link[^"]*">Company<\/a>/.test(navHtml) && !/<a class="ml-nav-link[^"]*" href="\/company"/.test(navHtml) && (footHtml.match(/href="\/company["#]/g) || []).length === 1, `${p} the tap menu lists /company, the bar does not, and the footer links it once`);
    ok(/© \d{4} <a href="https:\/\/havok\.holdings" rel="noopener"[^>]*>Havok Holdings LLC(?:<span class="ml-ext" aria-hidden="true"> ↗<\/span>)?<\/a>/.test(footHtml), `${p} footer links the copyright entity to https://havok.holdings`);
    // Reports stay a plain link; the header's one button is the primary action
    // (src/ledger-chrome.js NAV_PRIMARY_ACTION), left to the hero on the home page.
    const navButtons = [...navHtml.matchAll(/<a class="btn btn-primary[^"]*" href="([^"]+)">([^<]*)<\/a>/g)].map((m) => `${m[2]} ${m[1]}`);
    ok(/href="\/reports"[^>]*>\s*Reports/.test(navHtml) && (p === "/" ? navButtons.length === 0 : new Set(navButtons).size === 1 && navButtons[0] === "Add to your agent /start"), `${p} nav lists Reports as a plain link and its one button is the primary action (${navButtons.join(" | ") || "none"})`);
    ok(footHtml.includes('href="/reports"') && footHtml.includes('href="/monitors"'), `${p} footer links reports and monitors`);
  }
  const reports = await (await fetch(`${BASE}/reports`)).text();
  ok(/class="mon-offer"[\s\S]*?href="\/monitors"/.test(reports), "/reports offers monitors near the top");
}

// --- the footer's "more" row is gone; its pages moved or retired -----------
// /faq stays (linked from the home FAQ, listed in the sitemap); /use-cases
// and /badges became sections of /docs; /community, /shop and the weekly
// digest page redirect. /compare is a page of its own again (it answers 200,
// checked in scripts/test-crawl-signals.js) and still stays off the footer.
// The agent row still links SKILL.md and webhooks.
const MOVED = { "/use-cases": "/docs#examples", "/badges": "/docs#badges", "/community": "/integrations", "/shop": "/tools", "/digest": "/docs" };
{
  for (const p of ["/", "/pricing", "/docs"]) {
    const html = await (await fetch(`${BASE}${p}`)).text();
    const foot = (html.match(/<footer[\s\S]*?<\/footer>/) || [""])[0];
    ok(foot.length > 500, `${p} renders the footer`);
    ok(!/>more<\/span>/.test(foot), `${p} footer has no "more" row`);
    for (const old of [...Object.keys(MOVED), "/faq", "/compare"]) ok(!foot.includes(`href="${old}"`), `${p} footer does not link ${old}`);
    for (const keep of ["/SKILL.md", "/docs/webhooks"]) ok(foot.includes(`href="${keep}"`), `${p} footer still links ${keep}`);
  }
  for (const [from, to] of Object.entries(MOVED)) {
    const res = await fetch(`${BASE}${from}`, { redirect: "manual" });
    ok(res.status === 301 && res.headers.get("location") === to, `${from} -> 301 ${to} (got ${res.status} ${res.headers.get("location")})`);
    const target = await fetch(`${BASE}${to.split("#")[0]}`, { redirect: "manual" });
    ok(target.status === 200, `${from}'s target ${to} answers 200 (got ${target.status})`);
  }
  const home = await (await fetch(`${BASE}/`)).text();
  ok(home.includes('href="/faq"'), "the home FAQ links /faq");
  for (const sm of ["/sitemap.xml", "/sitemap-pages.xml"]) {
    const xml = await (await fetch(`${BASE}${sm}`)).text();
    if (sm === "/sitemap-pages.xml") ok(/\/faq<\/loc>/.test(xml), `${sm} lists /faq`);
    for (const old of Object.keys(MOVED)) ok(!new RegExp(`<loc>https?://[^/<]+${old}</loc>`).test(xml), `${sm} does not list ${old}`); // the moved page itself, not a longer path ending in its name
  }
}

// --- /docs carries the folded sections ----------------------------------------
{
  const docs = await (await fetch(`${BASE}/docs`)).text();
  // Examples: every cost line is the one the live catalog computes.
  const ex = (docs.match(/<h2 id="examples"[\s\S]*?<\/section>/) || [""])[0];
  ok(ex.length > 0, "/docs renders the #examples section");
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const rows = pricing.endpoints || [];
  const catalog = Object.fromEntries(rows.filter((t) => t && t.slug).map((t) => [`${t.method} ${t.path}`, { slug: t.slug, price: t.price }]));
  ok(Object.keys(catalog).length > 100, `/api/pricing yields the catalog for the check (${Object.keys(catalog).length} rows)`);
  let priced = 0;
  for (const uc of USE_CASES) {
    ok(ex.includes(`<h3>${esc(uc.title)}</h3>`), `/docs#examples lists "${uc.title}"`);
    const cost = useCaseCost(uc, catalog);
    if (cost) {
      priced++;
      const cut = cost.indexOf(" (");
      const terms = cut < 0 ? [] : cost.slice(cut + 2).replace(/\)\s*$/, "").split(" + ");
      ok(ex.includes(`<span class="ex-price">${esc(cut < 0 ? cost : cost.slice(0, cut))}</span>`) && terms.every((t) => ex.includes(`<span>${esc(t)}</span>`)), `/docs#examples "${uc.title}" cost is the live one (${cost})`);
    }
  }
  ok(priced >= USE_CASES.length - 1 && /Cost at list price:/.test(ex), `/docs#examples prices the examples from the catalog (${priced}/${USE_CASES.length})`);

  // Badges: each style's preview and both snippets; the images still serve.
  const bd = (docs.match(/<h2 id="badges"[\s\S]*?<\/section>/) || [""])[0];
  ok(bd.length > 0, "/docs renders the #badges section");
  for (const b of BADGE_STYLES) {
    ok(bd.includes(`src="/badges/${b.style}.svg"`) && bd.includes(`/badges/${b.style}.svg)](`), `/docs#badges shows ${b.style} with its Markdown snippet`);
    const img = await fetch(`${BASE}/badges/${b.style}.svg`);
    ok(img.status === 200 && (img.headers.get("content-type") || "").includes("image/svg+xml") && (await img.text()).startsWith("<svg"), `/badges/${b.style}.svg still serves an SVG (got ${img.status})`);
  }
  ok((bd.match(/<div class="ml-code[^"]*"[^>]*><pre>/g) || []).length === BADGE_STYLES.length * 2 && !/bdg-copy/.test(bd), "/docs#badges: each snippet is a shared code block (its copy button comes from site-chrome.js)");
}

// --- every code block is the shared component ---------------------------------
// DESIGN.md "Code blocks": a <pre> sits in a .ml-code block, whose copy button
// /js/site-chrome.js adds. A hand-made <pre> has no button, so a reader copies
// a multi-line snippet by dragging. Walks every hand-written page and guide in
// the sitemaps, every /learn, /integrations and skill pack page, and /decide
// (key-gated, rendered from its module).
{
  const { decidePage } = await import("../src/decide-page.js");
  const { learnSlugs } = await import("../src/learn.js");
  // Its own landing design: each one-line install command carries its own copy button.
  const EXEMPT = new Set(["/tollbooth"]);
  const paths = new Set(["/skills", "/learn", "/integrations", ...learnSlugs().map((s) => `/learn/${s}`)]);
  for (const sm of ["/sitemap-pages.xml", "/sitemap-guides.xml", "/sitemap.xml"]) {
    const xml = await (await fetch(`${BASE}${sm}`)).text().catch(() => "");
    for (const m of xml.matchAll(/<loc>https?:\/\/[^/<]+(\/[^<]*)<\/loc>/g)) if (sm !== "/sitemap.xml" || /^\/(skills|integrations|learn)\//.test(m[1])) paths.add(m[1]);
  }
  const bareBlocks = (html) => {
    const h = stripScripts(html), out = [];
    for (const m of h.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g)) {
      const inBlock = /<div class="ml-code[^"<>]*"[^<>]*>(?:<div class="ml-code-head"><span>[^<>]*<\/span><\/div>)?$/.test(h.slice(Math.max(0, m.index - 600), m.index));
      if (!inBlock && stripTags(m[1]).trim()) out.push({ multi: /\n/.test(stripTags(m[1]).trim()), head: stripTags(m[1]).trim().slice(0, 40) });
    }
    return out;
  };
  const bad = [], multi = [], crumbs = [];
  let walked = 0, blocks = 0, crumbPages = 0;
  const pages = [...[...paths].filter((p) => !EXEMPT.has(p)).map((p) => [p, null]), ["/decide", decidePage(BASE, {})]];
  for (const [p, rendered] of pages) {
    let html = rendered;
    if (html == null) {
      const res = await fetch(`${BASE}${p}`).catch(() => null);
      if (!res || res.status !== 200 || !(res.headers.get("content-type") || "").includes("text/html")) continue;
      html = await res.text();
    }
    walked++;
    blocks += (stripScripts(html).match(/<pre\b/g) || []).length;
    if (/<pre\b/.test(stripScripts(html)) && !/<script[^>]+src="\/js\/site-chrome\.js/.test(html)) bad.push(`${p}: no site-chrome.js to add the copy button`);
    for (const b of bareBlocks(html)) (b.multi ? multi : bad).push(`${p}: "${b.head}"`);
    // Breadcrumbs: the current crumb is an inline-block, which strips a plain
    // leading space, so its separator opens on a no-break space.
    if (/class="ml-crumb-cur"[^>]*>[ \t\n]/.test(html)) crumbs.push(p);
    if (/class="ml-crumb-cur"/.test(html)) crumbPages++;
  }
  ok(crumbPages > 50 && crumbs.length === 0, `the breadcrumb separator before the current page keeps its space on ${crumbPages} pages${crumbs.length ? ` (flush on: ${crumbs.slice(0, 6).join(", ")})` : ""}`);
  ok(walked > 150 && blocks > 200, `the code-block walk read ${walked} pages holding ${blocks} code blocks`);
  ok(multi.length === 0, `every multi-line code block carries the shared copy button${multi.length ? ` (${multi.length} do not: ${multi.slice(0, 8).join(" | ")})` : ""}`);
  ok(bad.length === 0, `every one-line code block is the shared component too${bad.length ? ` (${bad.length} are not: ${bad.slice(0, 8).join(" | ")})` : ""}`);
}

// --- page heads on the confirmations and the error pages --------------------
// The purchase confirmations open like every detail page: the trail (Home /
// the product / this page), then the one h1, before the box their script
// swaps; the script's states use h2, so the page never holds two h1s. The
// error pages (the catch-all 404, a section's 404) carry the trail too.
{
  const trailOf = (html) => { const m = /<nav class="(?:ml-ph-trail )?ml-crumb ml-crumb-nav" aria-label="Breadcrumb">([\s\S]*?)<\/nav>/.exec(html); return m ? m[1] : null; };
  for (const [p, parent, h1] of [["/credits/thanks?session=cs_test_x", "/credits", "Your credits"], ["/monitors/thanks?session=cs_test_x", "/monitors", "Your monitor subscription"]]) {
    const res = await fetch(`${BASE}${p}`);
    const html = await res.text();
    const trail = trailOf(html);
    ok(res.status === 200 && trail && trail.includes('href="/"') && trail.includes(`href="${parent}"`), `${p}: a breadcrumb through ${parent}`);
    const h1s = html.match(/<h1[\s>]/g) || [];
    // The shell's page head pass (markPageHead) may mark the head and its h1.
    const headAt = /<header class="(?:ml-ph-in ml-ph-col0 )?page-head"><h1(?: class="ml-ph-h1")?>([^<]*)<\/h1><\/header>/.exec(html);
    const at = headAt && headAt[1] === h1 ? headAt.index : -1;
    ok(h1s.length === 1 && at > html.indexOf('ml-crumb ml-crumb-nav"') && html.indexOf('ml-crumb ml-crumb-nav"') > 0 && at < html.indexOf('id="app"'), `${p}: one h1 in the page head, after the trail and before the swapped box (${h1s.length} h1)`);
  }
  for (const f of ["assets/js/credits-thanks.js", "assets/js/monitor-thanks.js"]) {
    const src = (await import("node:fs")).readFileSync(join(ROOT, f), "utf8");
    ok(!/<h1[\s>]/.test(src) && /<h2>/.test(src), `${f}: the states it draws use h2 under the page's h1`);
  }
  for (const [p, status] of [["/nonexistent-page-audit-404", 404], ["/reports/sample/not-a-product", 404]]) {
    const res = await fetch(`${BASE}${p}`);
    const html = await res.text();
    const trail = trailOf(html);
    ok(res.status === status && trail && trail.includes('href="/"') && trail.includes("Not found"), `${p}: ${status} with the breadcrumb Home / Not found`);
  }
  const home = await (await fetch(`${BASE}/`)).text();
  ok(!/class="ml-gone"/.test(home), "control: the home page is not an error page");
}

// --- the weekly digest is retired ----------------------------------------------
{
  const r = await fetch(`${BASE}/api/digest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@example.com", creditsKey: "a402_x" }) });
  const j = await r.json().catch(() => ({}));
  ok(r.status === 410 && typeof j.error === "string" && /ended/.test(j.error), `POST /api/digest -> 410 with a JSON error (got ${r.status})`);
  for (const p of ["/digest/confirm?id=dg_abc&k=x", "/digest/unsubscribe?id=dg_abc&k=x", "/digest/confirm"]) {
    const res = await fetch(`${BASE}${p}`);
    const html = await res.text();
    ok(res.status === 200 && /digest has ended/i.test(html) && /nothing you need to do/i.test(html), `${p} -> 200 with the ended notice (got ${res.status})`);
    ok(/noindex/.test(res.headers.get("x-robots-tag") || ""), `${p} is noindex`);
  }
  const one = await fetch(`${BASE}/digest/unsubscribe?id=dg_abc&k=x`, { method: "POST" });
  ok(one.status === 200, `one-click POST /digest/unsubscribe -> 200 (got ${one.status})`);
  for (const p of ["/__operator/digest.json"]) {
    const res = await fetch(`${BASE}${p}`);
    ok(res.status === 404, `${p} is gone (got ${res.status})`);
  }

  // No served page offers the digest.
  // The IPO monitor's own "weekly digest of every IPO" is a different product.
  const OFFERS = /spend digest|>weekly digest<|weekly digest\b(?! of every IPO)|href="\/digest"|agent402\.tools\/digest|\/api\/digest|digest-signup/i;
  ok(OFFERS.test('<a href="/digest">weekly digest</a>') && OFFERS.test("Weekly spend digest - Agent402") && OFFERS.test("the weekly digest) is sent"), "control: the digest-offer pattern matches the copy that shipped");
  ok(!OFFERS.test("A weekly digest of every IPO that priced (424B4)"), "control: the IPO monitor's description is not a digest offer");
  const paths = new Set(["/", "/docs", "/pricing", "/privacy", "/credits", "/tools/my-usage", "/llms.txt", "/llms-full.txt", "/og/digest.svg"]);
  for (const sm of ["/sitemap-pages.xml", "/sitemap-guides.xml"]) {
    const xml = await (await fetch(`${BASE}${sm}`)).text().catch(() => "");
    for (const m of xml.matchAll(/<loc>https?:\/\/[^/<]+(\/[^<]*)<\/loc>/g)) paths.add(m[1]);
  }
  const offers = [];
  for (const p of paths) {
    const res = await fetch(`${BASE}${p}`).catch(() => null);
    if (!res || res.status !== 200) continue;
    const m = String(await res.text()).match(OFFERS);
    if (m) offers.push(`${p}: "${m[0]}"`);
  }
  ok(offers.length === 0, `no served page offers the weekly digest${offers.length ? ` - ${offers.join(" | ")}` : ""}`);
}

  // The blocking-domains record (src/blocking-domains-copy.js): /privacy names
  // it only on a server that sets BLOCKING_DOMAINS=on, and says the list is
  // not published; no public path serves it (the operator route answers 404
  // without the token).
  {
    const PRIVACY_ITEM = /Domains where a page blocks our tools/;
    const offHtml = await (await fetch(`${BASE}/privacy`)).text();
    ok(!PRIVACY_ITEM.test(offHtml) && !/api\/blocking-domains/.test(offHtml), "off: /privacy does not name the blocking-domains record");
    const on = await bootServer({ env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", BLOCKING_DOMAINS: "on" }, stores: "static-pages-blocking", args: OFFLINE });
    try {
      const res = await fetch(`${on.url}/privacy`);
      const html = await res.text();
      ok(res.status === 200 && PRIVACY_ITEM.test(html) && /nothing in this record is published or shared/.test(html) && !/api\/blocking-domains|__operator/.test(html), `on: /privacy -> 200, names the blocking-domains record and says it is not published (got ${res.status})`);
      ok((await fetch(`${on.url}/api/blocking-domains`)).status === 404, "on: no public route serves the list");
      ok((await fetch(`${on.url}/__operator/blocking-domains.json`)).status === 404, "on: the operator list answers 404 without the token");
    } finally { await on.stop(); }
  }

  console.log(`\n${pass} passed (${PAGES.length} pages + error template)`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}

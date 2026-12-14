// Sitewide CSP regression test. script-src has no 'unsafe-inline' since
// 2026-08-16 (every page-behavior script lives in a real file under /js/:file
// or a dedicated scoped-CSP route), and style-src has none since 2026-12-12:
// the site's own stylesheets are named by hash (src/style-hash.js) and no
// style attribute is applied. A static grep for "<script>" or "style=" in the
// TEMPLATE SOURCE cannot catch a real browser refusing something, which is the
// only thing that matters to a visitor. This drives a real Chromium instance
// (Playwright) over every page in the live sitemap.xml (the EDGAR-built report
// families one per template, below), the pages a sitemap never lists (the
// legal pages, the 404 page, each private-link class and every operator page
// that answers HTML) and asserts ZERO CSP violations fire (securitypolicyviolation
// events and the console's refusals), on load AND across a set of real user
// interactions on the pages known to gate behavior behind a click (the
// playground's Run button, the SDK playground's eval sandbox, docs sidebar
// search, market filter bar sort/search, the homepage's live polls, the API
// explorer's search/expand) - page-load-only coverage would miss a violation
// that only fires once a user actually does something.
//
// The served markup of every page loaded is read too: it holds no style
// attribute (the policy would refuse it) and never the stylesheet mark
// (src/style-hash.js strips it on the way out; a page that leaked it would let
// injected text forge an allowed stylesheet).
//
//   FREE_MODE=true AGENT402_OPERATOR_TOKEN=<t> PORT=3000 node src/server.js
//   TARGET_URL=http://127.0.0.1:3000 OPERATOR_TOKEN=<t> node scripts/test-csp-violations.js
//   CSP_TEMPLATES_ONLY=1 ...   (one page per template family, a quick local run)
import { chromium } from "playwright";
import { styleAttributesIn, STYLE_MARK_NAME } from "./lib/served-style-attributes.js";
import { bootServer } from "./lib/boot-server.js";
import { directReadFails } from "./lib/upstream-outage.js";
import { analyticsTagVerdict } from "./lib/analytics-tag-verdict.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.TARGET_URL || "http://127.0.0.1:3000";
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// Every sitemap page is loaded, except the programmatic SEC pages: each family
// (/reports/insider/:ticker and its siblings) is ONE template with 100 seeded
// slugs, and each builds from EDGAR behind a 2-concurrent gate, so loading all
// of them would be 250 EDGAR-backed page builds per CI run, load on somebody
// else's service to learn nothing the first one does not show. Those families
// collapse to one representative each. CSP_TEMPLATES_ONLY=1 collapses every
// dynamic family (a quick local run).
const TEMPLATES_ONLY = process.env.CSP_TEMPLATES_ONLY === "1";
const DYNAMIC_PREFIXES = TEMPLATES_ONLY
  ? ["/tools/category/", "/tools/", "/skills/", "/blog/", "/docs/adapters/", "/docs/", "/guides/", "/reports/insider/", "/reports/fund/", "/reports/dossier/"]
  : ["/reports/insider/", "/reports/fund/", "/reports/dossier/"];
function shapeOf(path) {
  for (const p of DYNAMIC_PREFIXES) {
    if (path.startsWith(p) && path.length > p.length && !path.slice(p.length).includes("/")) return p;
  }
  return path;
}
const NON_HTML_RE = /\.(svg|png|ico|json|xml|txt|rss|md)(\?|$)/i;

const sitemapXml = await (await fetch(`${BASE}/sitemap.xml`)).text();
const sitemapPaths = [...sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)]
  .map((m) => m[1].replace(/^https?:\/\/[^/]+/, ""))
  .filter((p) => !NON_HTML_RE.test(p));
ok(sitemapPaths.length > 30, `sitemap.xml lists a substantial HTML page set (got ${sitemapPaths.length})`);

const seenShapes = new Map();
for (const p of sitemapPaths) {
  const shape = shapeOf(p);
  if (!seenShapes.has(shape)) seenShapes.set(shape, p);
}
// Always include the homepage and every chain marketplace page explicitly —
// the homepage is often excluded from a sitemap's <loc> list (canonical "/"
// quirks vary by generator) and chain pages share a shape ("/base" has no
// slash after it, so shapeOf treats each chain slug as its own unique
// shape already - this just guarantees the set even if sitemap coverage
// for a given chain is thin).
seenShapes.set("/", "/");
for (const chain of ["base", "solana", "polygon", "arbitrum", "monad", "celo", "avalanche", "sei", "optimism", "stellar", "algorand", "robinhood"]) {
  seenShapes.set(`/${chain}`, `/${chain}`);
}
// Real pages that are NOT in the sitemap, and so had NO CSP coverage at all.
// The set is derived from sitemap.xml, which is self-maintaining and the right
// default - but "self-maintaining" silently means a page missing from the
// sitemap is a page this test has never once loaded. Found by planting an
// inline script on /terms to check the detector still worked after this file
// was parallelised: the run stayed green, because /terms was never visited.
// The legal pages are linked from every footer; the 404 page answers any
// unknown path; each private-link class (BEARER_PAGE_PATH, src/bearer-paths.js)
// is loaded at an id that holds nothing, which draws its own page.
for (const p of ["/terms", "/privacy", "/transparency", "/no-such-page-csp-check"]) seenShapes.set(p, p);
const PRIVATE_LINK_PAGES = [
  "/r/csp-check-0000000000", "/m/csp-check-0000000000", "/reports/public/csp-check-0000000000",
  "/answers/csp-check-0000000000", "/alerts/csp-check-0000000000", "/followups/csp-check-0000000000",
  "/credits/thanks?session=cs_test_csp_check", "/monitors/manage?session=cs_test_csp_check",
  "/monitors/thanks?session=cs_test_csp_check", "/digest/csp-check-0000000000",
];
for (const p of PRIVATE_LINK_PAGES) seenShapes.set(p, p);
const pages = [...new Set(seenShapes.values())];
ok(pages.length >= 30, `a substantial page set (got ${pages.length})`);

// Operator pages: every GET route the operator router lists that answers HTML,
// loaded with the operator token. Under CI the token is required (a run that
// cannot read them would silently drop the class).
const OPERATOR_TOKEN = process.env.OPERATOR_TOKEN || process.env.SWEEP_OPERATOR_TOKEN || process.env.AGENT402_OPERATOR_TOKEN || "";
const operatorPages = [];
if (OPERATOR_TOKEN) {
  const r = await fetch(`${BASE}/__operator/routes.json`, { headers: { "X-Operator-Token": OPERATOR_TOKEN } });
  const routes = r.ok ? (await r.json()).routes || [] : [];
  for (const { method, path } of routes) {
    if (method !== "GET" || path.includes(":") || /\.(json|csv|txt)$/.test(path)) continue;
    const head = await fetch(`${BASE}${path}`, { headers: { "X-Operator-Token": OPERATOR_TOKEN }, signal: AbortSignal.timeout(20000) }).catch(() => null);
    if (head && head.ok && /text\/html/.test(head.headers.get("content-type") || "")) operatorPages.push(path);
    if (head) await head.body?.cancel().catch(() => {});
  }
  ok(operatorPages.length >= 2, `the operator router lists HTML pages to load (got ${operatorPages.length}: ${operatorPages.join(", ")})`);
} else {
  ok(!process.env.CI, "the operator token is set (required under CI: without it no operator page is loaded)");
}
console.log(`  loading ${pages.length} pages and ${operatorPages.length} operator pages for CSP violations...`);

const browser = await chromium.launch();

// Collects securitypolicyviolation events (installed via addInitScript so
// it's live before ANY page script runs, not just after DOMContentLoaded)
// plus console messages Chrome itself logs for a CSP refusal (a redundant
// backstop - some violation shapes log to console without firing the DOM
// event, e.g. a refused <script src> before the document element exists).
async function freshPage({ operator = false } = {}) {
  const page = await browser.newPage(operator ? { extraHTTPHeaders: { "X-Operator-Token": OPERATOR_TOKEN } } : {});
  const violations = [];
  await page.exposeFunction("__cspReport", (v) => violations.push(v));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__cspReport({
        directive: e.violatedDirective,
        blockedURI: e.blockedURI,
        sourceFile: e.sourceFile,
        lineNumber: e.lineNumber,
        sample: e.sample,
      });
    });
  });
  page.on("console", (msg) => {
    const text = msg.text();
    if (/Content Security Policy|Refused to (execute|load|apply)/i.test(text)) {
      violations.push({ directive: "(console)", blockedURI: text, sourceFile: page.url(), lineNumber: 0 });
    }
  });
  return { page, violations };
}

// The network log: every host another than this origin a page connects to
// (fetch, XHR, an event stream, a socket, a beacon), and the policies served.
// connect-src names hosts, never a whole scheme: the log is the list it needs.
const CONNECT_TYPES = new Set(["fetch", "xhr", "eventsource", "websocket", "ping"]);
const connectHosts = new Map();
const policies = new Set();
function readConnect(r) {
  if (!CONNECT_TYPES.has(r.resourceType())) return;
  let u; try { u = new URL(r.url()); } catch { return; }
  if (u.origin === new URL(BASE).origin) return;
  connectHosts.set(u.origin, (connectHosts.get(u.origin) || 0) + 1);
}

// The served markup of each page loaded: style attributes and a leaked mark.
const markupFindings = [];
function readMarkup(path, html) {
  if (typeof html !== "string") return;
  const attrs = styleAttributesIn(html);
  if (attrs.length) markupFindings.push(`${path}: ${attrs.length} style attribute(s), first ${attrs[0]}`);
  if (html.includes(STYLE_MARK_NAME)) markupFindings.push(`${path}: the stylesheet mark left the server`);
}

const allViolations = [];

// The load pass is 321 page templates of almost pure I/O wait - measured at 22%
// CPU while it ran for over seven minutes, which made it about a quarter of the
// entire CI test job. Each page is independent (its own browser page, its own
// violation array), so it pools cleanly. Results are collected BY INDEX and
// flattened in the original page order, so the failure report reads identically
// to the serial version rather than in whatever order the pool finished.
//
// Concurrency is deliberately modest and the navigation timeout deliberately
// generous. A CI runner has far fewer cores than a laptop, and a page that
// times out is recorded as a violation and FAILS the run - so being greedy here
// would not produce a faster test, it would produce a flaky one that reports
// CSP failures for pages that were merely slow.
const LOAD_CONCURRENCY = Number(process.env.CSP_CONCURRENCY || 6);
const NAV_TIMEOUT_MS = 30000;
const EDGAR_CONCURRENCY = 2;        // the gate these pages queue on
const EDGAR_NAV_TIMEOUT_MS = 90000; // queueing behind a bounded resource is not a stuck page

async function runPool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}

// PAGES BOUND BY A SHARED EXTERNAL GATE CANNOT BE POOLED WIDER THAN THE GATE.
//
// The programmatic SEC pages (/reports/insider|fund|dossier) build from EDGAR
// behind a 2-concurrent gate with a queue of 8. Loading six at once does not
// make them finish sooner - they serialise on that gate regardless - but it does
// make them WAIT in it, and a page that waits past the navigation timeout is
// recorded as a violation. That is what this test is for, so it correctly
// failed the build; the defect was the pool, not the pages.
//
// So they get their own small pool sized to the gate, and a longer deadline,
// because queueing behind a bounded external resource is legitimate slowness
// rather than a stuck page. Locally this passed on a warm cache, which is
// exactly why the CI failure was the first honest measurement of it.
const EDGAR_BACKED = /^\/reports\/(insider|fund|dossier)\//;
const gated = pages.filter((p) => EDGAR_BACKED.test(p));
const ungated = pages.filter((p) => !EDGAR_BACKED.test(p));

const t0 = Date.now();
// A page that never reaches network idle is not a CSP violation, and saying
// it was one sends the reader after the wrong thing. It is still a failure
// (a page this pass could not read has no CSP verdict), reported on its own
// with the requests still open when the wait ran out, which is what names
// the cause.
const unloaded = [];
const loadPage = async (path, navTimeoutMs, opts = {}) => {
  const { page, violations } = await freshPage(opts);
  const open = new Set();
  page.on("request", (r) => { open.add(r); readConnect(r); });
  page.on("requestfinished", (r) => open.delete(r));
  page.on("requestfailed", (r) => open.delete(r));
  try {
    const res = await page.goto(`${BASE}${path}`, { waitUntil: "networkidle", timeout: navTimeoutMs });
    if (res) policies.add(res.headers()["content-security-policy"] || "");
    if (res && /text\/html/i.test(res.headers()["content-type"] || "")) readMarkup(path, await res.text().catch(() => null));
    await page.waitForTimeout(300); // let any deferred/polling script fire once
  } catch (e) {
    unloaded.push({ path, error: String(e && e.message || e).split("\n")[0], open: [...open].map((r) => `${r.method()} ${r.url()}`) });
  }
  await page.close();
  return violations.map((v) => ({ path, ...v }));
};

const perPage = await runPool(ungated, LOAD_CONCURRENCY, (path) => loadPage(path, NAV_TIMEOUT_MS));
const perGated = await runPool(gated, EDGAR_CONCURRENCY, (path) => loadPage(path, EDGAR_NAV_TIMEOUT_MS));
const perOperator = await runPool(operatorPages, 2, (path) => loadPage(path, NAV_TIMEOUT_MS, { operator: true }));
for (const list of [...perPage, ...perGated, ...perOperator]) for (const v of list) allViolations.push(v);
console.log(`  load pass: ${ungated.length} pages at concurrency ${LOAD_CONCURRENCY}, ` +
  `${gated.length} EDGAR-backed at ${EDGAR_CONCURRENCY}, ${operatorPages.length} operator pages, in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
const loaded = pages.length + operatorPages.length;
ok(allViolations.length === 0, `zero CSP violations across ${loaded} page loads (got ${allViolations.length})`);
ok(unloaded.length === 0, `every page reached network idle within its deadline (${unloaded.length} did not)`);
for (const u of unloaded) console.error(`  ${u.path}: ${u.error}; requests still open: ${u.open.length ? u.open.join(", ") : "none"}`);
ok(markupFindings.length === 0, `no served page carries a style attribute or the stylesheet mark (${markupFindings.length} do)`);
console.log(`  hosts the pages connect to beyond this origin: ${[...connectHosts].map(([h, n]) => `${h} (${n})`).join(", ") || "none"}`);
const connectSrc = [...policies].map((p) => (p.split(";").find((d) => /^\s*connect-src\b/.test(d)) || "").trim()).filter(Boolean);
ok(connectSrc.length > 0 && connectSrc.every((d) => !/\s(https?:|\*)(\s|$)/.test(d)), `connect-src names hosts, never a whole scheme or a wildcard (${[...new Set(connectSrc)].join(" | ")})`);
for (const m of markupFindings.slice(0, 40)) console.error(`  ${m}`);

// Control: the detector reads a refused style. A page whose policy allows no
// inline style, with a <style> element and a style attribute, reports both.
{
  const { page, violations } = await freshPage();
  await page.route("**/__csp-control", (route) => route.fulfill({
    status: 200,
    headers: { "content-type": "text/html", "content-security-policy": "style-src 'self'" },
    body: '<!doctype html><style>p{color:red}</style><p style="color:blue">x</p>',
  }));
  await page.goto(`${BASE}/__csp-control`, { waitUntil: "load" });
  await page.waitForTimeout(200);
  await page.close();
  const dirs = violations.filter((v) => v.directive !== "(console)").map((v) => v.directive);
  ok(dirs.some((d) => /style-src-elem/.test(d)) && dirs.some((d) => /style-src-attr/.test(d)), `control: a refused <style> and a refused style attribute are both reported (${dirs.join(", ")})`);
  const before = markupFindings.length;
  readMarkup("/control", '<script>var a = \'<b style="x">\';</script><p title="style=x" style="color:red">x</p>');
  ok(markupFindings.length === before + 1 && /1 style attribute/.test(markupFindings.pop()), "control: the markup reader finds a served style attribute, and not text inside a script or another attribute");
}

// --- Interaction pass: pages whose scripts gate real behavior behind a
// click/input, not just page load. -------------------------------------------
const interactions = [
  {
    path: "/playground",
    async run(page) {
      await page.waitForTimeout(300);
      // Picking a tool fetches its form data (the page carries only the one it opens on).
      await page.selectOption("#pgSelect", "uuid").catch(() => {});
      await page.waitForSelector("#pgRun", { timeout: 10000 }).catch(() => {});
      await page.click("#pgRun");
      await page.waitForFunction(() => /Done|Error/.test(document.getElementById("pgStatus")?.textContent || ""), { timeout: 15000 }).catch(() => {});
    },
  },
  {
    path: "/sdk-playground",
    async run(page) {
      await page.waitForTimeout(300);
      await page.click('.sp-example[data-idx="2"]'); // Generate a UUID - fast, no PoW
      await page.click("#spRun");
      await page.waitForFunction(() => document.getElementById("spStatus")?.textContent === "Done", { timeout: 15000 }).catch(() => {});
    },
  },
  {
    path: "/docs",
    async run(page) {
      await page.waitForTimeout(300);
      const input = await page.$("#ml-docs-search-input");
      if (input) await input.fill("getting");
      // The mobile sidebar toggle is display:none above the 900px
      // breakpoint (desktop default viewport) - resize down so it's a real,
      // clickable element instead of erroring on an invisible target.
      await page.setViewportSize({ width: 390, height: 844 });
      const toggle = await page.$("#ml-docs-mobile-toggle");
      if (toggle) await toggle.click();
    },
  },
  {
    // The filter bar's Sort and search controls drive the all-chains roster
    // rows, so they are exercised where those rows render.
    path: "/marketplace",
    async run(page) {
      await page.waitForTimeout(300);
      const sortSel = await page.$("select[data-mfb-sort]");
      if (sortSel) await sortSel.selectOption("usd");
      const searchIn = await page.$("input[data-mfb-search]");
      if (searchIn) await searchIn.fill("a");
    },
  },
  {
    // A chain page lists its sellers in the market terminal: a row click
    // scopes the page to that seller.
    path: "/base",
    async run(page) {
      await page.waitForTimeout(300);
      const row = await page.$("[data-t-row]");
      if (row) await row.click();
    },
  },
  {
    // The home page's interactive parts are its live polls (stats and the
    // live view's figures); the proof-of-work demo moved to /playground.
    path: "/",
    async run(page) {
      await page.waitForTimeout(1500);
    },
  },
  {
    path: "/docs/api/explorer",
    async run(page) {
      await page.waitForTimeout(500);
      const search = await page.$("#aeSearch");
      if (search) await search.fill("hash");
      const head = await page.$(".ae-ep-head");
      if (head) await head.click();
    },
  },
];

// The interaction pass stays SERIAL on purpose. These drive real work against
// the same local server (the playground's Run, the docs search), and
// their waitForFunction calls swallow their own timeouts - so a server slowed
// by concurrent load would not fail here, it would quietly stop completing the
// interactions and reduce the coverage to a page load. Seven pages is not where
// the time goes anyway.
for (const { path, run } of interactions) {
  const { page, violations } = await freshPage();
  const open = new Set();
  page.on("request", (r) => open.add(r));
  page.on("requestfinished", (r) => open.delete(r));
  page.on("requestfailed", (r) => open.delete(r));
  let notRun = null;
  try {
    await page.goto(`${BASE}${path}`, { waitUntil: "networkidle", timeout: 20000 });
    await run(page);
  } catch (e) {
    notRun = `${String(e && e.message || e).split("\n")[0]}; requests still open: ${open.size ? [...open].map((r) => `${r.method()} ${r.url()}`).join(", ") : "none"}`;
  }
  for (const v of violations) allViolations.push({ path: `${path} (interaction)`, ...v });
  await page.close();
  // A page that did not load or whose interaction threw has no CSP verdict:
  // reported as that, not as a violation.
  ok(notRun === null, `${path}: the page loaded and the interaction ran${notRun ? ` (${notRun})` : ""}`);
  ok(violations.length === 0, `${path}: zero CSP violations after interacting with the page`);
}

// --- Analytics pass: the pages that carry the analytics loader, with consent
// granted. A server of its own runs with a placeholder measurement id, and a
// US time zone starts consent granted (assets/js/analytics-consent.js), so the
// tag loads and reports. Every host it contacts is recorded; the policy names
// exactly those (src/security-headers.js GA_SCRIPT_HOST, GA_CONNECT_HOSTS) and
// no load is refused.
{
  const ga = await bootServer({ stores: "csp-violations-ga", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0", GA_MEASUREMENT_ID: "G-TEST000000" } });
  const gaOrigin = new URL(ga.url).origin;
  const ctx = await browser.newContext({ timezoneId: "America/New_York" });
  const seen = new Map(), refused = [];
  let policy = "";
  try {
    for (const path of ["/", "/pricing", "/credits"]) {
      const page = await ctx.newPage();
      await page.exposeFunction("__cspReport", (v) => refused.push({ path, ...v }));
      await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => window.__cspReport({ directive: e.violatedDirective, blockedURI: e.blockedURI })));
      page.on("console", (m) => { if (/Content Security Policy|Refused to (execute|load|apply|connect)/i.test(m.text())) refused.push({ path, directive: "(console)", blockedURI: m.text() }); });
      page.on("request", (r) => { let u; try { u = new URL(r.url()); } catch { return; } if (/^https?:$/.test(u.protocol) && u.origin !== gaOrigin) seen.set(`${r.resourceType()} ${u.origin}`, (seen.get(`${r.resourceType()} ${u.origin}`) || 0) + 1); });
      const res = await page.goto(`${ga.url}${path}`, { waitUntil: "networkidle", timeout: NAV_TIMEOUT_MS });
      if (path === "/pricing" && res) policy = res.headers()["content-security-policy"] || "";
      await page.waitForTimeout(2000);
      await page.close();
    }
    // The tag's diagnostics call, made on purpose so a run never depends on
    // whether Google's tag chose to send one: a connection to
    // www.googletagmanager.com/td is allowed by the loader page's policy and
    // one to another path on that host is refused. Both are answered here
    // (page.route), so nothing leaves the runner; a refused call never
    // reaches the route, which is how the two are told apart.
    {
      const page = await ctx.newPage();
      const reached = [];
      const blocked = [];
      await page.route(/^https:\/\/www\.googletagmanager\.com\/(td|other-path)\b/, (route) => { reached.push(new URL(route.request().url()).pathname); return route.fulfill({ status: 204, body: "" }); });
      await page.route(/^https:\/\/www\.googletagmanager\.com\/gtag\//, (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
      await page.exposeFunction("__cspBlocked", (u) => blocked.push(u));
      await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => window.__cspBlocked(e.blockedURI)));
      await page.goto(`${ga.url}/credits`, { waitUntil: "load", timeout: NAV_TIMEOUT_MS });
      const outcome = await page.evaluate(async () => {
        const call = (u) => fetch(u, { mode: "no-cors", keepalive: true }).then(() => "sent", () => "refused");
        return { td: await call("https://www.googletagmanager.com/td?id=G-TEST000000&v=3"), other: await call("https://www.googletagmanager.com/other-path?x=1") };
      });
      await page.waitForTimeout(200);
      await page.close();
      ok(outcome.td === "sent" && reached.includes("/td") && !blocked.some((u) => /\/td/.test(u)), `analytics pass: the loader page's policy lets the tag reach its diagnostics path www.googletagmanager.com/td (${JSON.stringify(outcome)}, reached: ${reached.join(", ") || "none"})`);
      ok(outcome.other === "refused" && !reached.includes("/other-path") && blocked.some((u) => /googletagmanager\.com/.test(u)), `control: another path on the tag's host is refused by connect-src (${JSON.stringify(outcome)}, refused: ${blocked.length})`);
    }
  } finally {
    await ctx.close();
    await ga.stop();
  }
  console.log(`  hosts the analytics pages contact: ${[...seen].map(([k, n]) => `${k} (${n})`).join(", ") || "none"}`);
  ok(/script-src[^;]* https:\/\/www\.googletagmanager\.com/.test(policy) && /connect-src[^;]* https:\/\/\*\.google-analytics\.com https:\/\/\*\.analytics\.google\.com https:\/\/www\.googletagmanager\.com\/td[ ;]/.test(`${policy};`), "analytics pass: the page policy names the tag's script host, its report host patterns and its diagnostics path");
  ok(refused.length === 0, `analytics pass: zero CSP violations on /, /pricing and /credits with the tag loaded and consent granted (${refused.length}${refused.length ? `: ${refused.slice(0, 3).map((v) => `${v.path} [${v.directive}] ${v.blockedURI}`).join("; ")}` : ""})`);
  // A source names the origin exactly, or as a host pattern (https://*.<domain>)
  // that covers it: the CSP rule, where the wildcard stands for one or more labels.
  const covers = (source, origin) => {
    if (source === origin) return true;
    const m = /^https:\/\/\*\.([a-z0-9.-]+)$/.exec(source);
    return !!m && origin.startsWith("https://") && origin.slice(8).endsWith(`.${m[1]}`);
  };
  ok(covers("https://*.google-analytics.com", "https://region1.google-analytics.com") && !covers("https://*.google-analytics.com", "https://google-analytics.com") && !covers("https://*.google-analytics.com", "https://evilgoogle-analytics.com"), "control: a host pattern covers a subdomain only");
  const named = (type, origin) => { const d = (policy.split(";").find((x) => new RegExp(`^\\s*${type}\\b`).test(x)) || ""); return d.split(/\s+/).some((src) => covers(src, origin)); };
  const outside = [...seen.keys()].filter((k) => { const [type, origin] = k.split(" "); return /google/.test(origin) && !named(type === "script" ? "script-src" : type === "image" ? "img-src" : "connect-src", origin) && !(type === "image" && /img-src[^;]* https:/.test(policy)); });
  ok(outside.length === 0, `analytics pass: every host the tag contacted is named in the matching directive (${outside.join(", ") || "all named"})`);
  // The pass reads the policy only when the tag actually loaded and reported.
  // A run where it did not checks less, so it fails, unless the runner's own
  // direct read of the tag's host fails too (scripts/lib/upstream-outage.js):
  // then the host was out for everyone, and the run says so by name.
  const loaded = seen.has("script https://www.googletagmanager.com");
  const reported = [...seen.keys()].some((k) => /^https:\/\/([a-z0-9-]+\.)+(google-analytics\.com|analytics\.google\.com)$/.test(k.split(" ")[1] || ""));
  const v = await analyticsTagVerdict({ loaded, reported, readFails: directReadFails });
  if (v.excuse) console.log(`  ${v.excuse}`);
  ok(v.pass, v.line);
  // Controls: a blocked tag with a failing direct read is excused by name and
  // passes; a blocked tag with a direct read that answers fails; a direct
  // read is never made when the tag loaded and reported.
  const blockedOut = await analyticsTagVerdict({ loaded: true, reported: false, readFails: async () => true });
  ok(blockedOut.pass && blockedOut.excused && /^EXCUSED - /.test(blockedOut.excuse || ""), `control: a blocked tag with a failing direct read is excused and named (${blockedOut.excuse})`);
  const blockedUp = await analyticsTagVerdict({ loaded: false, reported: false, readFails: async () => false });
  ok(!blockedUp.pass && !blockedUp.excuse && /not excused/.test(blockedUp.line), "control: a blocked tag with a direct read that answers fails");
  let read = false;
  const fine = await analyticsTagVerdict({ loaded: true, reported: true, readFails: async () => { read = true; return true; } });
  ok(fine.pass && !fine.excused && !read, "control: a tag that loaded and reported passes with no direct read");
}

// --- SVG card pass: the social cards opened directly in the browser. Each
// embeds its brand fonts as data: URLs and is served on a page path, so it is
// read under the page policy; the fonts must load and nothing is refused. A
// server of its own holds one shared answer, so /answers/<id>/card.svg draws
// a real card (the main server holds none).
{
  const shareDir = mkdtempSync(join(tmpdir(), "csp-answer-share-"));
  const shareId = "cspcheckcardsvg000000000";
  const now = Date.now();
  writeFileSync(join(shareDir, `${shareId}.json`), JSON.stringify({ v: 1, id: shareId, question: "What is the boiling point of water at sea level?", answer: "100 degrees Celsius [1].", citations: [{ url: "https://example.com/water", snippet: "Water boils at 100 C.", number: 1 }], createdAt: now, expiresAt: now + 86_400_000 }), { mode: 0o600 });
  const cards = await bootServer({ stores: "csp-violations-cards", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0", ANSWER_SHARE_DIR: shareDir } });
  const fontsOf = (page) => page.evaluate(async () => {
    await document.fonts.ready;
    // Each face the card names is asked for, so one the policy refuses reads "error".
    await Promise.all([...document.fonts].map((f) => f.load().catch(() => null)));
    return [...document.fonts].map((f) => `${f.family} ${f.weight} ${f.status}`);
  });
  try {
    for (const path of [`/answers/${shareId}/card.svg`, "/card.svg", "/x-header.svg", "/og/docs.svg"]) {
      const { page, violations } = await freshPage();
      let status = 0, type = "", fonts = [];
      try {
        const res = await page.goto(`${cards.url}${path}`, { waitUntil: "load", timeout: NAV_TIMEOUT_MS });
        status = res?.status() || 0;
        type = res?.headers()["content-type"] || "";
        fonts = await fontsOf(page);
        await page.waitForTimeout(200);
      } finally { await page.close(); }
      ok(status === 200 && /image\/svg\+xml/.test(type), `${path}: the card is served as SVG (${status} ${type})`);
      ok(fonts.length >= 2 && fonts.every((f) => f.endsWith(" loaded")), `${path}: every embedded font loads under the served policy (${fonts.join(", ") || "none"})`);
      ok(violations.length === 0, `${path}: zero CSP violations opening the card directly (${violations.map((v) => `[${v.directive}] ${String(v.blockedURI).slice(0, 60)}`).join("; ") || "none"})`);
    }
    // Control: the same card under a policy whose font-src names only 'self'
    // reports the refused fonts, so the pass above can see one.
    {
      const body = await (await fetch(`${cards.url}/card.svg`)).text();
      const { page, violations } = await freshPage();
      await page.route("**/__csp-font-control.svg", (route) => route.fulfill({ status: 200, headers: { "content-type": "image/svg+xml", "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; font-src 'self'" }, body }));
      await page.goto(`${cards.url}/__csp-font-control.svg`, { waitUntil: "load" });
      const fonts = await fontsOf(page);
      await page.waitForTimeout(200);
      await page.close();
      ok(violations.some((v) => /font-src/.test(v.directive) || /font-src/.test(String(v.blockedURI))) && fonts.some((f) => f.endsWith(" error")), `control: a card under font-src 'self' reports refused fonts (${violations.length} violation(s); ${fonts.join(", ")})`);
    }
  } finally {
    await cards.stop();
    rmSync(shareDir, { recursive: true, force: true });
  }
}

await browser.close();

if (allViolations.length) {
  console.error("\nCSP violations found:");
  for (const v of allViolations) {
    console.error(`  ${v.path}: [${v.directive}] blocked ${v.blockedURI} (${v.sourceFile}:${v.lineNumber})`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

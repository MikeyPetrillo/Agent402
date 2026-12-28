#!/usr/bin/env node
// Site surfaces a reader, a feed reader or a crawler meets, read from one
// FREE_MODE server on port 0 (no network: crawls and the start-up sync are off).
// Each section names the defect it holds closed.
//   node scripts/test-site-surfaces.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { rawGet } from "./lib/raw-get.js";
import { decodeEntities, stripTags } from "./lib/html-text.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASE = "https://agent402.tools";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const srv = await bootServer({ env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", BASE_URL: BASE }, stores: "site-surfaces" });
const get = (path, init) => fetch(`${srv.url}${path}`, { redirect: "manual", ...init });
const text = async (path, init) => { const r = await get(path, init); return { r, body: await r.text() }; };

try {
  const pricing = await (await get("/api/pricing")).json();
  const tools = pricing.tools || pricing.endpoints || [];
  ok(tools.length >= 400, `the catalog is read (${tools.length} tools)`);

  // 1. Two tools never share a name: each tool page's title and H1 is its
  //    name, so a shared one publishes two pages under one heading.
  {
    const by = new Map();
    for (const t of tools) by.set(t.name, [...(by.get(t.name) || []), t.slug]);
    const shared = [...by].filter(([, slugs]) => slugs.length > 1).map(([n, slugs]) => `${n}: ${slugs.join(", ")}`);
    ok(shared.length === 0, `every tool name is its own${shared.length ? `; shared: ${shared.join("; ")}` : ""}`);
    const h1 = async (slug) => { const h = ((await text(`/tools/${slug}`)).body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1]; return h == null ? undefined : stripTags(h, "").trim(); };
    const [a, b] = [await h1("dns"), await h1("dns-lookup")];
    ok(a && b && a !== b, `/tools/dns and /tools/dns-lookup carry different headings (${a} / ${b})`);
  }

  // 2. Font preloads name the first screen's faces only, and each preloaded
  //    file is one a @font-face rule on the page loads.
  {
    const { body } = await text("/guides");
    const pre = [...body.matchAll(/<link rel="preload" href="(\/fonts\/[^"]+)" as="font"/g)].map((m) => m[1]);
    ok(pre.length >= 1 && pre.length <= 4, `a page preloads at most four font files (${pre.length})`);
    ok(pre.every((f) => body.includes(`url(${f})`)), "every preloaded font is one the page's own @font-face rules load");
    ok(!pre.some((f) => /geist-(600|700|800)-/.test(f)), "no heading weight is preloaded");
  }

  // 3. Last-Modified on the pages dated by their own text, equal to the
  //    sitemap's lastmod for the same URL; none on a page whose figures are
  //    read at request time, on a 404 or on a JSON answer.
  {
    const { pageLastmod } = await import("../src/page-dates.js");
    const { ownTextDay, httpDateOf } = await import("../src/last-modified.js");
    const guides = [...(await text("/guides")).body.matchAll(/href="(\/guides\/[a-z0-9-]+)"/g)].map((m) => m[1]);
    const guide = guides[0];
    ok(Boolean(guide), `a guide page is found (${guide})`);
    for (const path of [guide, "/terms", "/privacy"]) {
      const r = await get(path);
      const lm = r.headers.get("last-modified");
      const day = pageLastmod(path);
      ok(r.status === 200 && day && lm === httpDateOf(day), `${path}: Last-Modified is the sitemap's date for the page (${lm} vs ${day})`);
      const again = await rawGet(`${srv.url}${path}`, { "if-modified-since": lm || "" });
      ok(again.status === 304, `${path}: a revalidation on that date answers 304 (${again.status})`);
      const older = await rawGet(`${srv.url}${path}`, { "if-modified-since": new Date(Date.parse(lm) - 86_400_000).toUTCString() });
      ok(older.status === 200, `${path}: a copy from the day before is answered in full (${older.status})`);
    }
    for (const path of ["/", "/tools/hash", "/pricing", "/guides/no-such-guide-here", "/api/pricing"]) {
      const r = await get(path);
      ok(!r.headers.get("last-modified"), `${path}: no Last-Modified (${r.status})`);
    }
    ok(ownTextDay("/") === null && ownTextDay("/tools/hash") === null && ownTextDay("/skills/anything") === null, "the home page, tool pages and pack pages are not dated by their own text");
    // The header is set at send time from the answer itself: the same dated
    // path answering an error page, a non-HTML body or a POST carries none.
    const { lastModifiedMiddleware } = await import("../src/last-modified.js");
    const run = (method, status, type) => {
      const headers = { "Content-Type": type };
      const res = { statusCode: status, getHeader: (k) => headers[k], setHeader: (k, v) => { headers[k] = v; }, send() { return this; } };
      lastModifiedMiddleware()({ method, path: "/terms" }, res, () => {});
      res.send("x");
      return headers["Last-Modified"] || null;
    };
    ok(run("GET", 200, "text/html; charset=utf-8") === httpDateOf(pageLastmod("/terms")), "a 200 HTML answer on a dated path carries the date");
    ok(run("GET", 404, "text/html; charset=utf-8") === null && run("GET", 500, "text/html; charset=utf-8") === null, "an error page on a dated path carries none");
    ok(run("GET", 200, "application/json") === null && run("POST", 200, "text/html; charset=utf-8") === null, "a JSON answer and a POST carry none");
  }

  // 4. A tool page links the guides whose text names the tool's route or
  //    page, and only those: each linked guide's own page holds the route,
  //    a tool no guide names has no section, and a markdown link to a free
  //    GET at a POST tool's path is not read as that tool.
  {
    const section = (html) => (html.match(/<h2 class="tp-h2">Guides that use this tool<\/h2>\s*<ul class="tp-links">([\s\S]*?)<\/ul>/) || [])[1] || "";
    const linked = (html) => [...section(html).matchAll(/href="\/guides\/([a-z0-9-]+)"/g)].map((m) => m[1]);
    let withGuides = 0, checked = 0;
    for (const t of tools) {
      if (!["transfer-authorization", "testnet-fund", "x402-quote", "route-execute", "whois", "stats", "unit-convert"].includes(t.slug)) continue;
      const html = (await text(`/tools/${t.slug}`)).body;
      const guides = linked(html);
      if (["whois", "stats", "unit-convert"].includes(t.slug)) { ok(guides.length === 0 && !/Guides that use this tool/.test(html), `/tools/${t.slug}: no guide names it, so no section`); continue; }
      withGuides++;
      ok(guides.length >= 1, `/tools/${t.slug}: links at least one guide (${guides.join(", ")})`);
      for (const g of guides) {
        const page = (await text(`/guides/${g}`)).body;
        checked++;
        ok(page.includes(t.path) || page.includes(`/tools/${t.slug}`), `/guides/${g} names ${t.path}, the route /tools/${t.slug} links it for`);
      }
    }
    ok(withGuides === 4 && checked >= 4, `the four named tools were read (${withGuides}) and their guides opened (${checked})`);
    const home = (await text("/guides/x402-in-5-minutes")).body;
    ok(/href="https:\/\/agent402\.tools\/api\/stats"/.test(home), "control: a guide links the free GET /api/stats, the path the POST stats tool shares");
  }

  // 5. The blog has a feed: one item per post, each linking the post's own
  //    page (which answers 200), newest first, and the blog index links it.
  {
    const { r, body } = await text("/blog.xml");
    ok(r.status === 200 && /application\/rss\+xml/.test(r.headers.get("content-type") || "") && body.startsWith("<?xml"), `/blog.xml is an RSS document (${r.status} ${r.headers.get("content-type")})`);
    const items = [...body.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => ({
      link: (m[1].match(/<link>([^<]+)<\/link>/) || [])[1], guid: (m[1].match(/<guid isPermaLink="true">([^<]+)<\/guid>/) || [])[1],
      date: Date.parse((m[1].match(/<pubDate>([^<]+)<\/pubDate>/) || [])[1]), title: (m[1].match(/<title>([^<]+)<\/title>/) || [])[1],
    }));
    const index = (await text("/blog")).body;
    const posts = [...new Set([...index.matchAll(/href="(\/blog\/[a-z0-9-]+)"/g)].map((m) => m[1]))];
    ok(posts.length >= 3 && items.length === posts.length, `the feed holds one item per post on /blog (${items.length} of ${posts.length})`);
    ok(items.every((i) => i.link && i.link === i.guid && i.link.startsWith(`${BASE}/blog/`) && i.title && Number.isFinite(i.date)), "every item has a title, a date and its post's address as link and guid");
    ok(posts.every((p) => items.some((i) => i.link === `${BASE}${p}`)), "every post on /blog is in the feed");
    ok(items.every((i, n) => n === 0 || items[n - 1].date >= i.date), "the feed is newest first");
    const first = await get(new URL(items[0].link).pathname);
    ok(first.status === 200, `the first item's page answers 200 (${first.status})`);
    ok(/href="\/blog\.xml"/.test(index), "/blog links its feed");
    ok(!/[<&](?!amp;|lt;|gt;|\/?(?:rss|channel|item|title|link|guid|pubDate|description|language|atom:link|\?xml)[ >\/?])/.test(body.replace(/<\?xml[^>]*\?>/, "")), "the feed's text is escaped");
  }

  // 6. The web manifest: linked from every page's head, valid JSON under the
  //    manifest media type, colors equal to the light theme's --paper token,
  //    and each icon it names is served under the type it states.
  {
    const head = (await text("/guides")).body;
    ok(/<link rel="manifest" href="\/manifest\.webmanifest">/.test(head), "a page's head links the manifest");
    const r = await get("/manifest.webmanifest");
    const m = await r.json().catch(() => null);
    ok(r.status === 200 && /application\/manifest\+json/.test(r.headers.get("content-type") || "") && m?.name === "Agent402" && m.start_url === "/", `/manifest.webmanifest is a manifest (${r.status} ${r.headers.get("content-type")})`);
    const css = readFileSync(join(ROOT, "src", "ledger-chrome.js"), "utf8");
    const paper = (css.slice(css.indexOf("\n:root {\n")).match(/--paper:\s*([^;]+);/) || [])[1];
    ok(paper && m?.background_color === paper && m.theme_color === paper, `the manifest's colors are the light theme's --paper (${m?.background_color} vs ${paper})`);
    for (const icon of m?.icons || []) {
      const ir = await get(icon.src);
      ok(ir.status === 200 && (ir.headers.get("content-type") || "").startsWith(icon.type), `${icon.src} is served as ${icon.type} (${ir.status} ${ir.headers.get("content-type")})`);
    }
    ok((m?.icons || []).length === 2, "the manifest names two icons");
  }

  // 7. /refunds prints the refund clauses of the terms and nothing of its
  //    own: every clause the refund terms document serves is on the page
  //    once, in order, and each is a sentence /terms prints; the lookup form
  //    sends one transaction to the route that answers it. /support links
  //    only pages that answer, and both pages are in the sitemap.
  {
    const unesc = (t) => decodeEntities(stripTags(t, "")).replace(/\s+/g, " ").trim();
    const doc = await (await get("/.well-known/agent402-refund-terms.json")).json();
    const { r, body } = await text("/refunds");
    ok(r.status === 200 && /<h1[^>]*>Refunds\.<\/h1>/.test(body), `/refunds answers a page (${r.status})`);
    const shown = [...body.matchAll(/<p [^>]*data-clause="([^"]*)">([\s\S]*?)<\/p>/g)].map((m) => ({ id: m[1], text: unesc(m[2]) }));
    ok(doc.clauses.length >= 5 && shown.length === doc.clauses.length, `/refunds shows every clause of the refund terms document (${shown.length} of ${doc.clauses.length})`);
    // Card clauses come first on the page; inside each of the two groups the document's order holds.
    const byId = new Map(doc.clauses.map((c, i) => [c.id, { i, text: c.text.replace(/\s+/g, " ").trim() }]));
    const at = shown.map((c) => byId.get(c.id)?.i ?? -1), drops = at.filter((x, i) => i > 0 && x < at[i - 1]).length;
    ok(new Set(at).size === shown.length && shown.every((c) => c.text === byId.get(c.id)?.text) && drops <= 1, "each clause is the document's text, once, card clauses first and the document's order kept in each group");
    const terms = unesc((await text("/terms")).body);
    const notInTerms = doc.clauses.filter((c) => !terms.includes(c.text.replace(/\s+/g, " ").trim())).map((c) => c.id);
    ok(notInTerms.length === 0, `every clause on /refunds is a passage /terms prints${notInTerms.length ? `; not found: ${notInTerms.join(", ")}` : ""}`);
    ok(body.includes(unesc(doc.governs)), "the page says the terms govern, in the document's words");
    const paras = [...body.matchAll(/<section[\s\S]*?<\/section>/g)].map((m) => m[0]).filter((x) => !/data-clause=/.test(x) && !/hp-form/.test(x) && !/data-quote="terms-credits"/.test(x));
    const quoted = [...(body.match(/<div data-quote="terms-credits">([\s\S]*?)<\/div>/)?.[1] || "").matchAll(/<p [^>]*>([\s\S]*?)<\/p>/g)].map((m) => unesc(m[1]));
    const plain = (t) => t.replace(/ ([,.;:])/g, "$1");
    ok(quoted.length > 0 && quoted.every((t) => plain(terms).includes(plain(t))), `the credits section on /refunds quotes /terms word for word (${quoted.length} paragraphs)`);
    ok(paras.length === 0, "no section of /refunds states a rule outside the clauses and the lookup");
    const form = body.match(/<form class="hp-form" action="([^"]+)" method="POST">[\s\S]*?name="([a-z]+)"/);
    ok(form && form[1] === "/refunds#lookup" && form[2] === "tx" && !/JSON/.test(body.match(/<section id="lookup"[\s\S]*?<\/section>/)?.[0] || "JSON"), "the lookup form answers on the page");
    const look = async (tx) => { const r = await fetch(`${srv.url}/refunds`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(tx === null ? {} : { tx }) }); return { r, box: unesc((await r.text()).match(/<div class="hp-answer"[\s\S]*?<\/div>/)?.[0] || "") }; };
    const hash = `0x${"9".repeat(64)}`, seen = await look(hash), none = await look(""), odd = await look("<b>x</b>");
    ok(seen.r.status === 200 && /No refund recorded/.test(seen.box) && seen.box.includes(hash) && /no-store/.test(seen.r.headers.get("cache-control") || "") && /html/.test(seen.r.headers.get("content-type")), `a lookup is answered in words on the page (${seen.r.status})`);
    ok(none.r.status === 400 && /Enter the payment's transaction/.test(none.box) && (await look(null)).r.status === 400, `an empty lookup says what to enter (${none.r.status})`);
    ok(odd.r.status === 400 && /must be one settlement transaction/.test(odd.box) && !/<b>x/.test(odd.box), "something else is refused in words, never echoed");
    const refused = await get("/api/refunds?tx=not-a-transaction");
    const rj = await refused.json().catch(() => null);
    ok(refused.status === 400 && /"tx"/.test(rj?.error || ""), `control: the lookup route reads tx and refuses one that is not a transaction (${refused.status})`);

    const sup = await text("/support");
    ok(sup.r.status === 200 && /<h1[^>]*>Support\.<\/h1>/.test(sup.body), `/support answers a page (${sup.r.status})`);
    // The page header carries its style as data-style once served (src/style-attributes.js).
    const headAt = sup.body.search(/<header\s(?:class="[^"]*"\s)?(?:data-)?style=/);
    ok(headAt > 0, `control: /support's page header is found (${headAt})`);
    const main = sup.body.slice(headAt, sup.body.lastIndexOf("<footer"));
    const links = [...new Set([...main.matchAll(/href="(\/[^"#]*)(?:#[^"]*)?"/g)].map((m) => m[1]))].filter((h) => h !== "/");
    ok(links.length >= 9, `/support links the help surfaces (${links.length})`);
    for (const href of links) { const lr = await get(href); ok(lr.status === 200, `/support links ${href}, which answers 200 (${lr.status})`); }
    ok(/mailto:help@agent402\.tools/.test(main) && /mailto:security@agent402\.tools/.test(main), "/support names the help and the security address");
    const sitemap = (await text("/sitemap-pages.xml")).body + (await text("/sitemap.xml")).body;
    ok(sitemap.includes(`${BASE}/refunds<`) && sitemap.includes(`${BASE}/support<`), "both pages are in the sitemap");
    const company = (await text("/company")).body;
    ok(/href="\/support"/.test(company) && /href="\/refunds"/.test(company), "/company links both pages");
  }

  // 8. The facilitator and self-hosting guides: each answers under its own
  //    canonical, is in the sitemap and on the guides index, links only pages
  //    that answer, and what it tells a reader to run or set is real: the
  //    self-hosting guide's check commands answer on this very server (booted
  //    the way the guide says), the settings both name are in the
  //    configuration reference, and the routes they cite exist.
  {
    const unesc = (t) => decodeEntities(t);
    const config = readFileSync(join(ROOT, "docs", "configuration.md"), "utf8");
    const index = (await text("/guides")).body;
    const sitemap = (await text("/sitemap-guides.xml")).body + (await text("/sitemap.xml")).body;
    for (const slug of ["x402-facilitators", "self-host-x402-server"]) {
      const { r, body } = await text(`/guides/${slug}`);
      ok(r.status === 200 && body.includes(`<link rel="canonical" href="${BASE}/guides/${slug}"`), `/guides/${slug} answers under its own canonical (${r.status})`);
      ok(index.includes(`href="/guides/${slug}"`) && sitemap.includes(`${BASE}/guides/${slug}<`), `/guides/${slug} is on the guides index and in the sitemap`);
      ok(!/\{\{[^}]+\}\}/.test(body), `/guides/${slug}: no unresolved token`);
      const article = body.slice(body.indexOf("<h1"), body.lastIndexOf("<footer"));
      const links = [...new Set([...article.matchAll(/href="(\/[^"#]*)(?:#[^"]*)?"/g)].map((m) => m[1]))].filter((h) => h !== "/");
      for (const href of links) { const lr = await get(href); ok(lr.status === 200, `/guides/${slug} links ${href}, which answers 200 (${lr.status})`); }
      const vars = [...new Set(unesc(article).match(/\b(?:FREE_MODE|WALLET_ADDRESS|NETWORK|FACILITATOR_URL|BASE_URL|PAYMENT_NETWORKS|PORT)\b/g) || [])];
      const unknown = vars.filter((v) => !new RegExp("`" + v + "`").test(config));
      ok(vars.length >= 1 && unknown.length === 0, `/guides/${slug}: every setting it names is in the configuration reference (${vars.join(", ")})${unknown.length ? `; missing: ${unknown.join(", ")}` : ""}`);
    }
    const host = unesc((await text("/guides/self-host-x402-server")).body);
    ok(host.includes("FREE_MODE=true npm start") && host.includes("curl -s http://127.0.0.1:3000/health") && host.includes(`-d '{"text":"hello world","algo":"sha256"}'`), "the self-hosting guide prints the boot line and the two check commands");
    const health = await get("/health");
    const hashed = await get("/api/hash", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"text":"hello world","algo":"sha256"}' });
    const hj = await hashed.json().catch(() => null);
    ok(health.status === 200 && hashed.status === 200 && JSON.stringify(hj).includes("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"), `the guide's check commands answer on a server booted with FREE_MODE=true (${health.status}, ${hashed.status})`);
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    ok(typeof pkg.scripts?.start === "string", "npm start is a script of the repository");
    const fac = unesc((await text("/guides/x402-facilitators")).body);
    for (const ep of ["GET /supported", "POST /verify", "POST /settle"]) ok(fac.includes(ep), `the facilitator guide names ${ep}`);
    const facCode = readFileSync(join(ROOT, "facilitator", "index.js"), "utf8");
    ok(["/supported", "/verify", "/settle"].every((e) => new RegExp(`["'\`]${e}["'\`]`).test(facCode)), "control: the repository's own facilitator serves those three endpoints");
    ok((await get("/api/rails")).status === 200, "the rails route the guide cites answers");
    ok(!/and the payer holds the funds/.test(fac), "the verify step claims only what the offer fixes");
  }
} finally {
  await srv.stop();
}

console.log(`\ntest-site-surfaces: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

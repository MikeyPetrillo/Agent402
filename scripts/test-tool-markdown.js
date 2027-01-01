#!/usr/bin/env node
// Agent-readable pages: the markdown copy of a tool page, the catalog, a
// category, a guide and a doc (src/tool-markdown.js, src/markdown-negotiation.js).
//   - every live tool answers its copy (/tools/<slug>.md, toolMarkdownPath): 200 text/markdown within
//     TOOL_MD_BUDGET_BYTES, with its name, route, the catalog price (the one
//     /api/pricing lists, never typed), its input fields, the published
//     example request and a link to its OpenAPI operation
//   - the page URL with an Accept that prefers markdown answers the same
//     bytes, private, Vary: Accept, Content-Location the .md path; a browser's
//     Accept, */* and a lower-weighted markdown get the HTML, which varies on
//     Accept and names the copy in its <head> and a Link header
//   - an ETag answers a repeat read 304
//   - a retired tool answers 410 on the page, on the .md path and by Accept,
//     with its retirement headers; an unknown slug is a 404 that echoes nothing
//   - a slug that is also a category key (time, llm, research): /tools/<slug>.md
//     still returns the category list; the tool's copy is /tools/<slug>/index.md,
//     which its page's alternate, Link header and negotiation name
//   - /tools, the category pages, every guide and every doc negotiate the same way
//   - every docs page the sitemap lists answers a copy at its path plus .md:
//     the wiki docs, and the pages rendered from code (src/page-markdown.js),
//     whose copy is the page's <main> converted, negotiated the same way
//   - /llms.txt and /llms-full.txt name the copies
// Boots FREE_MODE on port 0.
//
//   node scripts/test-tool-markdown.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readdirSync } from "node:fs";
import { stripTags } from "./lib/html-text.js";
import { bootServer } from "./lib/boot-server.js";
import { TOOL_MD_BUDGET_BYTES } from "../src/tool-markdown.js";
import { markdownFrontMatter, stripFrontMatter, withFrontMatter } from "../src/markdown-negotiation.js";
import { AI_CATALOG_PATH } from "../src/well-known-indexes.js";
import { RETIRED_TOOLS } from "../src/retired-tools.js";
import { CATEGORIES, displayPrice, toolMarkdownPath } from "../src/pages.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SITE = "https://agent402.tools";
const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
const MD = "text/markdown, text/html;q=0.8";
const srv = await bootServer({
  stores: "tool-markdown",
  env: { FREE_MODE: "true", BASE_URL: SITE, X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0", MONITOR_SCHEDULER: "off" },
});
const B = srv.url;
const get = (path, accept, extra = {}) => fetch(`${B}${path}`, { headers: { ...(accept ? { accept } : {}), ...extra }, redirect: "manual" });
const varies = (r) => /(^|,\s*)accept(\s*,|$)/i.test(r.headers.get("vary") || "");
const isMd = (r) => /^text\/markdown/.test(r.headers.get("content-type") || "");
const isHtml = (r) => /^text\/html/.test(r.headers.get("content-type") || "");

try {
  const pricing = await (await get("/api/pricing")).json();
  const rows = pricing.endpoints || [];
  ok(rows.length > 400, `the catalog lists ${rows.length} tools`);

  // --- every live tool ------------------------------------------------------------
  const bad = { status: [], size: [], name: [], route: [], price: [], example: [], openapi: [] };
  let largest = 0, largestSlug = "";
  for (const row of rows) {
    const r = await get(toolMarkdownPath(row.slug));
    const t = await r.text();
    if (r.status !== 200 || !isMd(r)) { bad.status.push(`${row.slug} ${r.status}`); continue; }
    const bytes = Buffer.byteLength(t);
    if (bytes > largest) { largest = bytes; largestSlug = row.slug; }
    if (bytes > TOOL_MD_BUDGET_BYTES) bad.size.push(`${row.slug} ${bytes}`);
    if (!stripFrontMatter(t).startsWith("# ")) bad.name.push(row.slug);
    if (!t.includes(`\`${row.method} ${row.path}\``)) bad.route.push(row.slug);
    // The price the catalog lists (a quoted route names its floor), never a typed one.
    const listed = String(row.price || "");
    // The catalog's price: a fixed route its list price per call; a route
    // quoted per request (/api/pricing `quoted`, its floor `fromUsd`) or priced
    // by its model (`pricedByModel`) the floor it starts at, as its HTML page says;
    // a row whose floor no request reaches (it publishes `fromInputQuoteUsd`)
    // the quote of its smallest real body (src/quoted-from.js leastServedUsdOf).
    const priceLine = (t.match(/^- Price: (.*)$/m) || [])[1] || "";
    const fixed = `${displayPrice(listed)} per call`;
    const from = row.quoted && Number.isFinite(row.fromInputQuoteUsd) ? row.fromInputQuoteUsd : row.quoted && Number.isFinite(row.fromUsd) ? row.fromUsd : Number(listed.replace(/^\$/, ""));
    const quotedOk = (row.quoted || row.pricedByModel) && Number(priceLine.match(/^quoted per request from \$([\d.]+)/)?.[1]) === from;
    if (!(priceLine.startsWith(fixed) || quotedOk)) bad.price.push(`${row.slug} ${listed} / ${priceLine}`);
    if (!/## Example request\n\n`{3,}bash\ncurl -i /.test(t) || !t.includes(`${SITE}${row.path}`)) bad.example.push(row.slug);
    if (!t.includes(`${SITE}/openapi.json?tool=${row.slug}`)) bad.openapi.push(row.slug);
  }
  ok(bad.status.length === 0, `every live tool answers its markdown copy (${bad.status.slice(0, 5).join(", ") || "all"})`);
  ok(bad.size.length === 0, `every copy is within ${TOOL_MD_BUDGET_BYTES} bytes (largest ${largestSlug} ${largest}${bad.size.length ? `; over: ${bad.size.slice(0, 5).join(", ")}` : ""})`);
  ok(bad.name.length === 0 && bad.route.length === 0, `each names the tool and its route (${[...bad.name, ...bad.route].slice(0, 5).join(", ") || "all"})`);
  ok(bad.price.length === 0, `each quotes the price /api/pricing lists (${bad.price.slice(0, 5).join(", ") || "all"})`);
  ok(bad.example.length === 0 && bad.openapi.length === 0, `each carries the published example request and its OpenAPI operation (${[...bad.example, ...bad.openapi].slice(0, 5).join(", ") || "all"})`);

  // --- one tool closely ------------------------------------------------------------
  const hash = rows.find((x) => x.slug === "hash");
  const file = await get("/tools/hash.md");
  const fileText = await file.text();
  ok(/public, max-age=\d+/.test(file.headers.get("cache-control") || "") && file.headers.get("link")?.includes(`<${SITE}/tools/hash>; rel="canonical"`), "the .md path is cached publicly and names the page as canonical");
  ok(fileText.includes("## Input") && fileText.includes("`text` (string, required)") && fileText.includes("## Example answer") && fileText.includes("```json"), "the copy lists the input fields and a sample answer");
  ok(fileText.includes(`- Price: ${displayPrice(hash.price)} per call, or free with proof-of-work`) && fileText.includes(`/api/pow/challenge?slug=hash`), "a proof-of-work tool says it is free that way and how");
  ok(!/a failed (?:call|request)[^.]*not charged|not charged/i.test(fileText), "the copy makes no failed-call claim of its own");
  const neg = await get("/tools/hash", MD);
  const negText = await neg.text();
  ok(neg.status === 200 && isMd(neg) && negText === fileText, "Accept preferring markdown on the page answers the same copy");
  ok(/^private, max-age=\d+$/.test(neg.headers.get("cache-control") || "") && varies(neg) && neg.headers.get("content-location") === "/tools/hash.md", "negotiated: private, Vary: Accept, Content-Location the .md path");
  for (const [accept, label] of [[BROWSER, "a browser's Accept"], ["*/*", "*/*"], [null, "no Accept"], ["text/markdown;q=0.5, text/html", "markdown at a lower weight"], ["text/plain", "text/plain"]]) {
    const r = await get("/tools/hash", accept);
    const t = await r.text();
    ok(r.status === 200 && isHtml(r) && varies(r), `${label} gets the HTML page, which varies on Accept`);
    if (accept === BROWSER) {
      ok(t.includes(`<link rel="alternate" type="text/markdown" href="${SITE}/tools/hash.md">`), "the page's head names its markdown copy");
      ok((r.headers.get("link") || "").includes(`</tools/hash.md>; rel="alternate"; type="text/markdown"`), "and so does its Link header");
      ok(/public/.test(r.headers.get("cache-control") || ""), "the HTML keeps its public cache policy");
    }
  }
  const tag = file.headers.get("etag");
  ok(!!tag && (await get("/tools/hash.md", null, { "if-none-match": tag })).status === 304, "a repeat read with the ETag is answered 304");
  ok((await get("/tools/hash", MD, { "if-none-match": tag })).status === 304, "on the negotiated page too");

  // --- retired and unknown ----------------------------------------------------------
  // The HTML page of a retired tool with a live replacement is a 301 to that
  // page; one with none is the 410 page. The markdown copy is a 410 either way.
  const live = (s) => !!s && rows.some((x) => x.slug === s);
  const retired = Object.keys(RETIRED_TOOLS).find((s) => !live(s) && !live(RETIRED_TOOLS[s].replacement));
  const moved = Object.keys(RETIRED_TOOLS).find((s) => !live(s) && live(RETIRED_TOOLS[s].replacement));
  if (moved) {
    const r = await get(`/tools/${moved}`, BROWSER);
    ok(r.status === 301 && (r.headers.get("location") || "").endsWith(`/${RETIRED_TOOLS[moved].replacement}`), `a retired tool's page with a live replacement moves to it (${moved})`);
  }
  if (!retired) ok(false, "a retired tool exists to test");
  else {
    const html = await get(`/tools/${retired}`, BROWSER);
    const mdf = await get(`/tools/${retired}.md`);
    const mdn = await get(`/tools/${retired}`, MD);
    const mdfText = await mdf.text(), mdnText = await mdn.text();
    ok(html.status === 410 && isHtml(html), `a retired tool's page answers 410 (${retired})`);
    ok(mdf.status === 410 && isMd(mdf) && mdfText.includes(`\`${retired}\` was retired on ${RETIRED_TOOLS[retired].retiredAt}`), "its .md path answers 410 in markdown with the date");
    ok(mdn.status === 410 && isMd(mdn) && mdnText === mdfText && /^private/.test(mdn.headers.get("cache-control") || ""), "and so does the page asked for markdown, privately");
    ok(!!mdf.headers.get("sunset") === !!html.headers.get("sunset") && mdf.headers.get("deprecation") === html.headers.get("deprecation"), "with the HTML answer's retirement headers");
  }
  {
    const hostile = "zz-script-alert-1-onerror";
    const r = await get(`/tools/${hostile}.md`);
    const t = await r.text();
    ok(r.status === 404 && !t.includes(hostile), "an unknown name is a 404 that echoes nothing");
    const n = await get(`/tools/${hostile}`, MD);
    ok(n.status === 404, "an unknown page asked for markdown is a 404");
  }

  // --- the shared .md namespace -----------------------------------------------------
  // A slug that is also a category key: /tools/<slug>.md keeps answering the
  // category's catalog exactly as first published; the tool's copy is
  // /tools/<slug>/index.md, which its page names and negotiation reports.
  {
    const clash = rows.filter((x) => Object.hasOwn(CATEGORIES, x.slug));
    ok(clash.length >= 3 && ["time", "llm", "research"].every((k) => clash.some((x) => x.slug === k)), `the slugs that are category keys (${clash.map((x) => x.slug).join(", ")})`);
    const wrong = [];
    for (const x of clash) {
      const legacy = await get(`/tools/${x.slug}.md`);
      const lt = await legacy.text();
      const alias = await (await get(`/tools/category/${x.slug}.md`)).text();
      if (legacy.status !== 200 || !lt.includes(`openapi.json?category=${x.slug}`) || lt !== alias || lt.includes(`openapi.json?tool=${x.slug}`)) wrong.push(`${x.slug}: /tools/${x.slug}.md is not the category list`);
      const path = toolMarkdownPath(x.slug);
      if (path !== `/tools/${x.slug}/index.md`) wrong.push(`${x.slug}: path ${path}`);
      const copy = await get(path);
      const ct = await copy.text();
      if (copy.status !== 200 || !isMd(copy) || !ct.includes(`\`${x.method} ${x.path}\``) || !ct.includes(`openapi.json?tool=${x.slug}`)) wrong.push(`${x.slug}: ${path} is not the tool copy`);
      const h = await get(`/tools/${x.slug}`, BROWSER);
      const ht = await h.text();
      if (!ht.includes(`<link rel="alternate" type="text/markdown" href="${SITE}${path}">`) || !(h.headers.get("link") || "").includes(`<${path}>; rel="alternate"; type="text/markdown"`) || ht.includes(`href="${SITE}/tools/${x.slug}.md"`)) wrong.push(`${x.slug}: page alternate`);
      const n = await get(`/tools/${x.slug}`, MD);
      if (!isMd(n) || (await n.text()) !== ct || n.headers.get("content-location") !== path) wrong.push(`${x.slug}: negotiated`);
    }
    ok(wrong.length === 0, `each collision path still returns the category list, and the tool's page, Link header and negotiation name /tools/<slug>/index.md, which returns the tool copy (${wrong.join("; ") || "all"})`);
    const plain = rows.find((x) => !Object.hasOwn(CATEGORIES, x.slug));
    ok((await (await get(`/tools/${plain.slug}/index.md`)).text()) === (await (await get(`/tools/${plain.slug}.md`)).text()), "every tool answers at /tools/<slug>/index.md too");
    const u = await get("/tools/zz-script-alert-1/index.md");
    ok(u.status === 404 && !(await u.text()).includes("zz-script"), "an unknown index.md is a 404 that echoes nothing");
  }

  // --- front matter ----------------------------------------------------------------
  // Every markdown copy opens with front matter: its own title, its canonical
  // URL and an `agent:` block whose every address this server answers.
  {
    const fm = markdownFrontMatter({ title: 'A "quoted": title', canonical: `${SITE}/x`, baseUrl: `${SITE}/` });
    ok(fm.startsWith("---\n") && fm.endsWith("\n---\n") && fm.includes('title: "A \\"quoted\\": title"') && fm.includes(`canonical: "${SITE}/x"`) && /\nagent:\n(  [a-z]+: "https:[^"\n]+"\n)+---\n$/.test(fm), "the front matter is a title, a canonical URL and an agent block of quoted addresses");
    ok(fm.includes(`${SITE}${AI_CATALOG_PATH}"`) && fm.includes(`  payment: "${SITE}/how-to-pay"`) && !/\u2014/.test(fm), "the agent block names the agent catalog at its served address");
    ok(withFrontMatter("# T\n\nbody", "") === "# T\n\nbody" && withFrontMatter(fm + "\n# T", `${SITE}/x`) === fm + "\n# T" && stripFrontMatter(withFrontMatter("# T\n\nbody", `${SITE}/x`)) === "# T\n\nbody", "a copy with no canonical URL or with front matter already is left as it is, and stripping returns the copy");
    const slug = rows[0].slug;
    const cat = Object.keys(CATEGORIES).find((c) => rows.some((r) => r.category === c));
    const wrong = [];
    const seen = new Set();
    for (const [path, canonical] of [[toolMarkdownPath(slug), `${SITE}/tools/${slug}`], ["/tools.md", `${SITE}/tools`], [`/tools/${cat}.md`, `${SITE}/tools/category/${cat}`], ["/docs/api.md", `${SITE}/docs/api`], ["/how-to-pay.md", `${SITE}/how-to-pay`]]) {
      const t = await (await get(path)).text();
      const block = /^---\n([\s\S]*?)\n---\n\n# (.+)\n/.exec(t);
      if (!block) { wrong.push(`${path}: no front matter before the heading`); continue; }
      const field = (k) => { const m = new RegExp(`^ {0,2}${k}: (".*")$`, "m").exec(block[1]); return m ? JSON.parse(m[1]) : null; };
      if (field("title") !== block[2].trim()) wrong.push(`${path}: title ${field("title")}`);
      if (field("canonical") !== canonical) wrong.push(`${path}: canonical ${field("canonical")}`);
      if (!/^agent:$/m.test(block[1])) wrong.push(`${path}: no agent block`);
      // The payment address is the page on how to pay (it covers card buyers), built from this origin.
      if (field("payment") !== `${SITE}/how-to-pay`) wrong.push(`${path}: agent.payment ${field("payment")}`);
      for (const k of ["index", "catalog", "mcp", "openapi", "find", "payment"]) { const v = field(k); if (!v || !v.startsWith(`${SITE}/`)) wrong.push(`${path}: agent.${k}`); else seen.add(v); }
    }
    ok(wrong.length === 0, `a tool, the catalog, a category, a doc and a site page open with front matter that names the page (${wrong.join("; ") || "all"})`);
    const dead = [];
    for (const v of seen) {
      const u = new URL(v.replace("{task}", "hash"));
      // The connector takes POSTs: its card, served only where it is mounted, stands for it.
      const r = await get(u.pathname === "/mcp" ? "/mcp/server-card" : `${u.pathname}${u.search}`);
      await r.arrayBuffer();
      if (r.status !== 200) dead.push(`${v} ${r.status}`);
    }
    ok(seen.size === 6 && dead.length === 0, `every address in the agent block answers 200 here (${dead.join("; ") || [...seen].length})`);
  }

  // --- the catalog and the categories -------------------------------------------------
  {
    const idx = await get("/tools.md");
    const idxText = await idx.text();
    const n = await get("/tools", MD);
    ok(n.status === 200 && isMd(n) && (await n.text()) === idxText && n.headers.get("content-location") === "/tools.md" && /^private/.test(n.headers.get("cache-control") || ""), "/tools asked for markdown answers /tools.md, privately");
    const h = await get("/tools", BROWSER);
    ok(isHtml(h) && varies(h) && (await h.text()).includes(`<link rel="alternate" type="text/markdown" href="${SITE}/tools.md">`), "/tools in a browser names it");
    const cat = rows[0].category;
    const cft = await (await get(`/tools/${cat}.md`)).text();
    const cf = await get(`/tools/category/${cat}.md`);
    ok(cf.status === 200 && isMd(cf) && (await cf.text()) === cft && idxText.includes(`(${SITE}/tools/${cat}.md)`), `/tools.md still links /tools/<key>.md, and /tools/category/<key>.md is the same catalog (${cat})`);
    const c = await get(`/tools/category/${cat}`, MD);
    ok(c.status === 200 && isMd(c) && (await c.text()) === cft && c.headers.get("content-location") === `/tools/${cat}.md`, "a category page asked for markdown answers it");
    const ch = await get(`/tools/category/${cat}`, BROWSER);
    ok(isHtml(ch) && varies(ch) && (await ch.text()).includes(`<link rel="alternate" type="text/markdown" href="${SITE}/tools/${cat}.md">`), "and in a browser names it");
    const hostile = await get("/tools/category/zz-script-alert-1.md");
    ok(hostile.status === 404 && !(await hostile.text()).includes("zz-script"), "an unknown category catalog is a 404 that echoes nothing");
  }

  // --- behind the CDN ----------------------------------------------------------------
  // The CDN keys a page on its URL alone and does not read Vary on a page, so
  // an HTML copy it keeps would be the answer to a request that prefers
  // markdown. Every page that negotiates on Accept therefore keeps its HTML
  // out of the CDN (CDN-Cache-Control: no-store) while browsers cache it as
  // before; the negotiated markdown is private; the .md path, one
  // representation per URL, is cached at the edge as before.
  {
    const cdnHeld = (r) => /(^|,\s*)no-store(\s*,|$)/i.test(r.headers.get("cdn-cache-control") || "");
    const pages = ["/tools/hash", "/tools", `/tools/category/${rows[0].category}`];
    const sitemap = await (await get("/sitemap.xml")).text();
    const g = /<loc>https:\/\/agent402\.tools\/guides\/([a-z0-9-]+)<\/loc>/.exec(sitemap)?.[1];
    if (g) pages.push(`/guides/${g}`);
    const wiki = new Set(readdirSync(new URL("../wiki", import.meta.url)).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)));
    const d = [...sitemap.matchAll(/<loc>https:\/\/agent402\.tools\/docs\/([A-Za-z0-9-]+)<\/loc>/g)].map((m) => m[1]).find((x) => wiki.has(x));
    if (d) pages.push(`/docs/${d}`);
    ok(pages.length === 5, `a tool, the catalog, a category, a guide and a doc page are read (${pages.join(", ")})`);
    const wrong = [];
    for (const p of pages) {
      const h = await get(p, BROWSER);
      if (!(h.status === 200 && isHtml(h) && varies(h) && cdnHeld(h) && /public/.test(h.headers.get("cache-control") || ""))) wrong.push(`${p} html`);
      const m = await get(p, MD);
      if (!(m.status === 200 && isMd(m) && varies(m) && /^private/.test(m.headers.get("cache-control") || ""))) wrong.push(`${p} markdown`);
    }
    ok(wrong.length === 0, `each negotiating page's HTML varies on Accept, stays public for browsers and is kept out of the CDN; its markdown varies on Accept and is private (${wrong.join("; ") || "all"})`);
    const file = await get("/tools/hash.md");
    ok(file.status === 200 && !file.headers.get("cdn-cache-control") && /public/.test(file.headers.get("cache-control") || ""), "control: the .md path is one representation per URL and stays cached at the edge");
    const home = await get("/pricing", BROWSER);
    ok(home.status === 200 && isHtml(home) && !home.headers.get("cdn-cache-control"), "control: a page that does not negotiate stays cached at the edge");
    // The not-found page answers HTML or JSON by Accept, so it varies on Accept too.
    const nf = await get("/no-such-page-here", BROWSER);
    const nfJson = await get("/no-such-page-here", "application/json");
    ok(nf.status === 404 && isHtml(nf) && varies(nf) && nfJson.status === 404 && /json/.test(nfJson.headers.get("content-type") || "") && varies(nfJson), "the not-found page, answered HTML or JSON by Accept, varies on Accept");
  }

  // --- guides and docs ------------------------------------------------------------
  {
    const sitemap = await (await get("/sitemap.xml")).text();
    const guides = [...sitemap.matchAll(/<loc>https:\/\/agent402\.tools\/guides\/([a-z0-9-]+)<\/loc>/g)].map((m) => m[1]);
    ok(guides.length > 10, `the sitemap lists ${guides.length} guides`);
    const gbad = [];
    for (const g of guides) {
      const f = await get(`/guides/${g}.md`);
      const ft = await f.text();
      if (f.status !== 200 || !isMd(f) || !stripFrontMatter(ft).startsWith("# ") || /\]\(\/[^/]/.test(ft)) { gbad.push(`${g} ${f.status}`); continue; }
      const h = await get(`/guides/${g}`, BROWSER);
      const ht = await h.text();
      if (!varies(h) || !ht.includes(`<link rel="alternate" type="text/markdown" href="${SITE}/guides/${g}.md">`)) gbad.push(`${g} head`);
    }
    ok(gbad.length === 0, `every guide answers its markdown copy with absolute links, and its page names it (${gbad.slice(0, 5).join(", ") || "all"})`);
    const g0 = guides[0];
    const gn = await get(`/guides/${g0}`, MD);
    ok(isMd(gn) && /^private/.test(gn.headers.get("cache-control") || "") && gn.headers.get("content-location") === `/guides/${g0}.md`, "a guide asked for markdown is answered its copy, privately");
    ok((await get("/guides/no-such-guide.md")).status === 404, "an unknown guide copy is a 404");

    const docs = [...sitemap.matchAll(/<loc>https:\/\/agent402\.tools\/docs\/([A-Za-z0-9-]+)<\/loc>/g)].map((m) => m[1]).filter((d) => d !== "api");
    const wiki = new Set(readdirSync(new URL("../wiki", import.meta.url)).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)));
    const wikiDocs = docs.filter((d) => wiki.has(d));
    ok(wikiDocs.length > 5, `the sitemap lists ${wikiDocs.length} wiki docs`);
    const dbad = [];
    for (const d of wikiDocs) {
      const f = await get(`/docs/${d}.md`);
      const ft = await f.text();
      if (f.status !== 200 || !isMd(f) || /\[\[[^\]]+\]\]/.test(ft)) { dbad.push(`${d} ${f.status}`); continue; }
      const h = await get(`/docs/${d}`, BROWSER);
      if (!varies(h) || !(await h.text()).includes(`<link rel="alternate" type="text/markdown" href="${SITE}/docs/${d}.md">`)) dbad.push(`${d} head`);
    }
    ok(dbad.length === 0, `every doc answers its markdown copy with its wiki links resolved, and its page names it (${dbad.slice(0, 5).join(", ") || "all"})`);
    const dn = await get(`/docs/${wikiDocs[0]}`, MD);
    ok(isMd(dn) && /^private/.test(dn.headers.get("cache-control") || ""), "a doc asked for markdown is answered its copy, privately");
    ok((await get("/docs/No-Such-Doc.md")).status === 404, "an unknown doc copy is a 404");

    // A caller-chosen name never reaches an answer: markup in the path or the
    // query is not echoed by a copy, a negotiated page or its 404, and every
    // answer carries nosniff. A markdown answer holds no <script> at all.
    const PROBE = "<script>x402probe</script>";
    const enc = encodeURIComponent(PROBE);
    const echoed = [];
    for (const [path, accept] of [
      [`/docs/${enc}`, MD], [`/docs/${enc}.md`, null], [`/docs/${wikiDocs[0]}.md?q=${enc}`, null], [`/docs/${wikiDocs[0]}?q=${enc}`, MD],
      [`/guides/${enc}`, MD], [`/guides/${enc}.md`, null], [`/tools/category/${enc}`, MD], [`/tools/${enc}`, MD], [`/tools/${enc}.md`, null],
    ]) {
      const r = await get(path, accept);
      const t = await r.text();
      if (t.includes("x402probe") || (isMd(r) && /<script/i.test(t)) || r.headers.get("x-content-type-options") !== "nosniff") echoed.push(`${path} ${r.status}`);
    }
    ok(echoed.length === 0, `markup in a requested path or query is never echoed (${echoed.join(", ") || "none"})`);
    const { docMarkdownCopy } = await import("../src/docs.js");
    ok(docMarkdownCopy(SITE, PROBE) === null && docMarkdownCopy(SITE, "constructor") === null && docMarkdownCopy(SITE, "__proto__") === null, "a name the wiki does not hold has no doc copy");
    const own = docMarkdownCopy(SITE, wikiDocs[0]);
    ok(typeof own === "string" && own.endsWith(`Page: ${SITE}/docs/${wikiDocs[0]}\n`), "a wiki doc's copy names its own page");
  }

  // --- docs pages rendered from code (src/page-markdown.js) ------------------------
  // Every docs page the sitemap lists has a copy: the wiki docs above, and the
  // hub, the API reference, the explorer, the adapters, scripts and webhooks
  // pages, whose copy is the page's own <main> converted. A new docs page
  // without a copy fails here.
  {
    const { CONVERTED_DOC_PAGES, CONVERTED_SITE_PAGES, htmlToMarkdown, pageMarkdownCopy } = await import("../src/page-markdown.js");
    const sitemap = await (await get("/sitemap.xml")).text();
    const docPaths = [...new Set([...sitemap.matchAll(/<loc>https:\/\/agent402\.tools(\/docs(?:\/[^<]*)?)<\/loc>/g)].map((m) => m[1]))];
    ok(CONVERTED_DOC_PAGES.every((p) => docPaths.includes(p)), `the sitemap lists every converted docs page (${CONVERTED_DOC_PAGES.filter((p) => !docPaths.includes(p)).join(", ") || "all"})`);
    const missing = [];
    for (const p of docPaths) {
      const f = await get(`${p}.md`);
      if (f.status !== 200 || !isMd(f)) missing.push(`${p} ${f.status}`);
    }
    ok(missing.length === 0, `every docs page in the sitemap answers a markdown copy at its path plus .md (${missing.join(", ") || `all ${docPaths.length}`})`);
    const cbad = [];
    // The seller and payment pages (/sell, /how-to-pay) are held to the same checks.
    for (const p of [...CONVERTED_DOC_PAGES, ...CONVERTED_SITE_PAGES]) {
      const f = await get(`${p}.md`);
      const ft = await f.text();
      const h = await get(p, BROWSER);
      const ht = await h.text();
      const h1Html = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(ht.slice(ht.indexOf("<main")))?.[1];
      const h1 = h1Html === undefined ? undefined : stripTags(h1Html, "").replace(/&amp;/g, "&").trim();
      if (f.status !== 200 || !isMd(f) || !/public/.test(f.headers.get("cache-control") || "")) cbad.push(`${p} file ${f.status}`);
      if (!h1 || !stripFrontMatter(ft).startsWith(`# ${h1}`)) cbad.push(`${p} title (${h1})`);
      if (!ft.endsWith(`Page: ${SITE}${p}\n`)) cbad.push(`${p} page line`);
      if (/\]\(\/[^/]/.test(ft) || /<\/?(div|span|p|a|nav|aside|script|style|button|input)\b/i.test(ft.replace(/```[\s\S]*?```/g, ""))) cbad.push(`${p} markup or relative link`);
      if (/Filter docs|Browse docs|Loading\.\.\./.test(ft)) cbad.push(`${p} navigation or a placeholder in the copy`);
      if (Buffer.byteLength(ft) > 64 * 1024) cbad.push(`${p} size ${Buffer.byteLength(ft)}`);
      if (!(h.status === 200 && isHtml(h) && varies(h) && ht.includes(`<link rel="alternate" type="text/markdown" href="${SITE}${p}.md">`) && (h.headers.get("link") || "").includes(`<${p}.md>; rel="alternate"`))) cbad.push(`${p} head or Link header`);
      const n = await get(p, MD);
      const nt = await n.text();
      if (!(n.status === 200 && isMd(n) && /^private/.test(n.headers.get("cache-control") || "") && n.headers.get("content-location") === `${p}.md` && nt === ft)) cbad.push(`${p} negotiated`);
    }
    ok(cbad.length === 0, `each converted docs page answers its copy (title, page line, no markup, no navigation, absolute links), names it, and negotiates the same bytes (${cbad.join("; ") || "all"})`);
    const scripts = await (await get("/docs/scripts.md")).text();
    ok(/```sh\ncurl https:\/\/agent402\.tools\/api\/sql-guard/.test(scripts) && /\| what happened \| answer \| what it carries \| your money \|/.test(scripts), "the scripts copy carries its snippets as fenced code and its error table as a table");
    const webhooks = await (await get("/docs/webhooks.md")).text();
    ok(webhooks.includes("## Idempotent retries in practice") && webhooks.includes('-H "X-Pow-Solution: <token>:<nonce>"'), "the webhooks copy carries its sections and decoded code");
    const adapters = await (await get("/docs/adapters.md")).text();
    ok(/### \[[^\]]+\]\(https:\/\/agent402\.tools\/integrations\/[a-z0-9-]+\)/.test(adapters) && !adapters.includes("View docs"), "a card that is one link reads as its linked heading");
    ok((await get("/docs/no-such-page.md")).status === 404 && (await get("/docs/api/no-such.md")).status === 404, "control: an unknown docs copy is still a 404");
    const pricingMd = await get("/pricing", MD);
    ok(isHtml(pricingMd), "control: a page with no copy answers its HTML whatever the Accept");

    // The converter, offline: our own HTML only, read in one pass.
    const md = htmlToMarkdown(`<html><body><nav>skip me</nav><main><nav>crumbs</nav><h1>T &amp; U</h1><p>a <a href="/x">link</a>, <code>c\`d</code> &rarr; <a href="#s">here</a><span>note</span></p><aside>side</aside><div data-md="skip">Loading...</div><button>b</button><table><tr><th>k</th><th>v</th></tr><tr><td>a|b</td><td><b>x</b></td></tr></table><ul><li>one</li><li>two<br>lines</li></ul><div class="ml-code" data-name="curl"><div class="ml-code-head"><span>curl</span></div><pre>echo \`\`\` &lt;a&gt;</pre></div><script>bad()</script><style>.x{}</style><!-- c --></main><footer>foot</footer></body></html>`, { baseUrl: SITE, pagePath: "/docs/t" });
    ok(md === [
      "# T & U",
      `a [link](${SITE}/x), \`\`c\`d\`\` \u2192 [here](${SITE}/docs/t#s) note`,
      "| k | v |\n| --- | --- |\n| a\\|b | **x** |",
      "- one\n- two  \n  lines",
      "````sh\necho ``` <a>\n````",
    ].join("\n\n"), `the converter keeps text, links, code, tables and lists and drops navigation, controls, scripts and skipped parts:\n${md}`);
    ok(pageMarkdownCopy(SITE, "/docs/t", "<main><p>no title</p></main>", "Fallback") === `# Fallback\n\nno title\n\nPage: ${SITE}/docs/t\n`, "a page with no h1 is titled by its caller");
    ok(htmlToMarkdown('<main><a href="javascript:alert(1)">x</a><p>unclosed <b>bold</main>') === "x\n\nunclosed **bold**", "a script link is kept as its text, and an unclosed tag ends with its parent");
    {
      // A cell's backslash is escaped with its pipe, so "a\|b" stays one cell (a lone backslash before an
      // escaped pipe would turn the pipe back into a column edge); control: a cell with neither is unchanged.
      const t = htmlToMarkdown("<main><table><tr><th>k</th><th>v</th></tr><tr><td>a\\|b</td><td>C:\\x</td></tr><tr><td>plain</td><td>row</td></tr></table></main>");
      ok(t === "| k | v |\n| --- | --- |\n| a\\\\\\|b | C:\\\\x |\n| plain | row |", `a table cell escapes its backslashes with its pipes:\n${t}`);
    }
  }

  // --- llms.txt ----------------------------------------------------------------------
  {
    const short = await (await get("/llms.txt")).text();
    const full = await (await get("/llms-full.txt")).text();
    ok(short.includes("[/tools/{slug}.md](/tools.md)") && /Accept: text\/markdown/.test(short), "/llms.txt names the markdown copies and the Accept header");
    ok(full.includes("/guides/{slug}.md") && full.includes("/docs/{slug}.md"), "/llms-full.txt names every copy path");
  }
} finally {
  await srv.stop();
}
console.log(`${fail ? "FAIL" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

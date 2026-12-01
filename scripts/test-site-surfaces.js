#!/usr/bin/env node
// Site surfaces a reader, a feed reader or a crawler meets, read from one
// FREE_MODE server on port 0 (no network: crawls and the start-up sync are off).
// Each section names the defect it holds closed.
//   node scripts/test-site-surfaces.js
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { rawGet } from "./lib/raw-get.js";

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
    const h1 = async (slug) => ((await text(`/tools/${slug}`)).body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1]?.replace(/<[^>]+>/g, "").trim();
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
} finally {
  await srv.stop();
}

console.log(`\ntest-site-surfaces: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

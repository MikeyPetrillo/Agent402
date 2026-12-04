// Sitemap, robots.txt and link reading (src/tools/sitemap-scan.js,
// src/tools/crawl-kit.js) take time in proportion to the text, whatever it
// holds, and read ordinary files as they always did.
//
//   node scripts/test-sitemap-scan.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { sitemapBlocks, sitemapTexts, sitemapsDeclared } from "../src/tools/sitemap-scan.js";
import { extractLinks, parseSitemap, sitemapDeclarations } from "../src/tools/crawl-kit.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const xml = "<urlset>\n<url>\n<loc> https://a.example/ </loc><lastmod>2026-01-02</lastmod></url><URL><LOC>https://a.example/b</LOC></URL></urlset>";
ok(same(sitemapBlocks(xml).map((b) => [sitemapTexts(b, "loc")[0], sitemapTexts(b, "lastmod")[0] ?? null]), [["https://a.example/", "2026-01-02"], ["https://a.example/b", null]]), "a sitemap's urls and dates are read, in any case and spacing");
ok(same(sitemapBlocks("<sitemap><loc>x</loc></sitemap><sitemap><loc>y</loc></sitemap>", 1), ["<loc>x</loc>"]), "a sitemap index is read, and the cap holds");
ok(same(parseSitemap("<urlset><url><loc>https://a.example/?a=1&amp;b=2</loc></url></urlset>"), { index: false, locs: ["https://a.example/?a=1&b=2"] }), "entities are decoded once");
ok(same(sitemapsDeclared("User-agent: *\r\n  Sitemap : https://a.example/s.xml\r\nsitemap:https://a.example/t.xml\n# sitemap: no"), ["https://a.example/s.xml", "https://a.example/t.xml"]), "robots.txt names its sitemaps");
ok(same(extractLinks('<base href="/x/"><a class="b" href="y">1</a><a\nhref=\'/z\'>2</a>', "https://a.example/"), ["https://a.example/x/y", "https://a.example/z"]), "links are read against the page's base");

// The same text ten times longer takes about ten times as long, never a hundred.
const cpu = (fn) => { const a = process.cpuUsage(); fn(); const b = process.cpuUsage(a); return (b.user + b.system) / 1000; };
for (const [what, make, read] of [
  ["spaces inside an unclosed loc", (n) => `<urlset><url><loc>${" ".repeat(n)}<</url></urlset>`, (t) => { parseSitemap(t); for (const b of sitemapBlocks(t)) sitemapTexts(b, "loc"); }],
  ["unclosed url tags", (n) => `<urlset>${"<url>".repeat(n / 5)}`, (t) => sitemapBlocks(t)],
  ["unclosed loc tags", (n) => `<urlset>${"<loc>".repeat(n / 5)}`, (t) => parseSitemap(t)],
  ["blank lines in robots.txt", (n) => "\n".repeat(n), (t) => sitemapDeclarations(t)],
  ["unclosed links", (n) => "<a ".repeat(n / 3), (t) => extractLinks(t, "https://a.example/")],
  ["unclosed base tags", (n) => "<base ".repeat(n / 6), (t) => extractLinks(t, "https://a.example/")],
]) {
  const ms = cpu(() => read(make(1_000_000)));
  ok(ms < 1500, `1 MB of ${what} is read in one pass (${Math.round(ms)} ms)`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

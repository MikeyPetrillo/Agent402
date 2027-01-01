#!/usr/bin/env node
// The "Related" list that closes the pages crawlers visit most
// (src/related-links.js), on a booted server.
//
// WHY: the edge logs showed crawlers on the transactions page, the chain
// pages, the marketplace, the tool directory, /sell, the changelog and the
// report pages many times a day and almost never on the price list or a
// guide, which those pages named only in the site navigation. Each now closes
// with one short list. This holds it to what a reader can use:
//   1. each of those pages carries the list once, before the site footer;
//   2. it names the price list, the pay-per-call page and the guides index,
//      then at most three guides, never the page itself and nothing twice;
//   3. every link answers 200 and its anchor is the target's own h1, so an
//      anchor says what the target is and a renamed page fails here;
//   4. every guide the table names is a served guide under the title typed
//      for it (the table imports no page module, so this is where a renamed
//      or withdrawn guide is caught);
//   5. pages outside the table carry no list (controls).
//
//   node scripts/test-related-links.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { CHAIN_GUIDE, GUIDE_TITLES, RELATED_GUIDES, SELLING_PAGES, relatedLinks, relatedLinksHtml, withRelatedLinks } from "../src/related-links.js";
import { guideSlugs, guideTitles } from "../src/guides.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- offline: the table and the two renderers ------------------------------------
{
  const served = new Set(guideSlugs());
  const named = [...new Set([...Object.values(RELATED_GUIDES).flat(), ...Object.values(CHAIN_GUIDE)])];
  const titles = guideTitles();
  const gone = named.filter((slug) => !served.has(slug) || titles[slug] !== GUIDE_TITLES[slug]);
  ok(named.length >= 8 && gone.length === 0, `every guide the table names is served under the title typed for it (${named.length} guides)${gone.length ? `: ${gone.map((g) => `${g} "${titles[g]}"`).join(", ")}` : ""}`);
  ok(Object.keys(GUIDE_TITLES).every((slug) => named.includes(slug)), "no title is typed for a guide no page lists");
  ok(Object.values(GUIDE_TITLES).every((t) => !/\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d+) (chains|rails|tools)\b/i.test(t)), "no typed title carries a count that moves with the rails or the catalog");
  ok(Object.values(RELATED_GUIDES).every((list) => list.length >= 1 && list.length <= 3 && new Set(list).size === list.length), "each page names one to three guides, none twice");
  ok(relatedLinks("no-such-page").length === 0 && relatedLinksHtml("no-such-page") === "", "a key outside the table has no list");
  ok(!relatedLinks("sell", { self: "/pricing" }).some(([href]) => href === "/pricing") && relatedLinks("sell").some(([href]) => href === "/pricing"), "a page never lists itself (control: the same list elsewhere keeps the link)");
  ok(relatedLinks("chain", { chain: "robinhood" })[SELLING_PAGES.length]?.[0] === "/guides/usdg-payments-robinhood-chain" && relatedLinks("chain", { chain: "base" }).every(([href]) => href !== "/guides/usdg-payments-robinhood-chain"), "a chain's own guide leads its list and appears on no other chain's");
  const page = '<main>x</main><footer class="mlc-foot">f</footer>';
  const once = withRelatedLinks(page, "changelog");
  ok(once.indexOf('class="ml-col ml-related"') > 0 && once.indexOf('class="ml-col ml-related"') < once.indexOf('<footer class="mlc-foot">'), "withRelatedLinks places the list before the site footer");
  ok(withRelatedLinks(once, "changelog") === once && withRelatedLinks("<main>no footer</main>", "changelog") === "<main>no footer</main>" && withRelatedLinks(page, "no-such-page") === page, "it adds the list once, and leaves a page with no footer or no list as it is");
  const words = Object.keys(RELATED_GUIDES).flatMap((key) => relatedLinks(key)).map(([, label]) => label);
  ok(words.every((w) => !/[\u2013\u2014]/.test(w)), "no anchor carries a long dash");
}

// ---- booted: the pages themselves ------------------------------------------------
const text = (html) => String(html).replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
const h1Of = (html) => { const m = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html); return m ? text(m[1]) : null; };
const listOf = (html) => {
  const blocks = [...html.matchAll(/<section class="ml-col ml-related"[\s\S]*?<\/section>/g)];
  return { count: blocks.length, at: blocks[0]?.index ?? -1, links: blocks[0] ? [...blocks[0][0].matchAll(/<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => [m[1], text(m[2])]) : [], heading: blocks[0] ? text((/<h2[^>]*>([\s\S]*?)<\/h2>/.exec(blocks[0][0]) || [])[1] || "") : "" };
};

const srv = await bootServer({
  stores: "related-links",
  env: { FREE_MODE: "true", BASE_URL: "https://agent402.tools", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" },
});
try {
  const get = async (path) => { const r = await fetch(`${srv.url}${path}`, { redirect: "manual" }); return { status: r.status, html: await r.text() }; };
  // One report page of each family, read from the report sitemap.
  const reports = [...(await get("/sitemap-reports.xml")).html.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
  const families = ["insider", "dossier", "fund"].map((f) => reports.find((p) => p.startsWith(`/reports/${f}/`))).filter(Boolean);
  ok(families.length === 3, `the report sitemap lists a page of each family (${families.join(", ")})`);
  const PAGES = ["/revenue", "/base", "/solana", "/polygon", "/arbitrum", "/marketplace", "/marketplace/tools", "/sell", "/changelog", ...families];
  const h1s = new Map();
  const targetH1 = async (href) => { if (!h1s.has(href)) { const t = await get(href); h1s.set(href, { status: t.status, h1: h1Of(t.html) }); } return h1s.get(href); };
  for (const path of PAGES) {
    const page = await get(path);
    const list = listOf(page.html);
    const hrefs = list.links.map(([href]) => href);
    ok(page.status === 200 && list.count === 1 && list.heading === "Related" && list.at < page.html.lastIndexOf('<footer class="mlc-foot">'), `${path}: one Related list, before the site footer (status ${page.status}, lists ${list.count})`);
    ok(SELLING_PAGES.every(([href], i) => hrefs[i] === href) && hrefs.length > SELLING_PAGES.length && hrefs.length <= SELLING_PAGES.length + 3 && hrefs.slice(SELLING_PAGES.length).every((h) => /^\/guides\/[a-z0-9-]+$/.test(h)), `${path}: the price list, the pay-per-call page and the guides index, then one to three guides (${hrefs.join(" ")})`);
    ok(new Set(hrefs).size === hrefs.length && !hrefs.includes(path), `${path}: no link twice and none to the page itself`);
    const wrong = [];
    for (const [href, label] of list.links) {
      const t = await targetH1(href);
      if (t.status !== 200 || t.h1 !== label) wrong.push(`${href} "${label}" -> ${t.status} "${t.h1}"`);
    }
    ok(wrong.length === 0, `${path}: every link answers 200 under the heading its anchor states${wrong.length ? `: ${wrong.join("; ")}` : ""}`);
  }
  for (const path of ["/", "/pricing", "/guides", "/tools/hash", "/docs"]) {
    const page = await get(path);
    ok(page.status === 200 && listOf(page.html).count === 0, `control: ${path} carries no Related list of this kind (status ${page.status})`);
  }
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

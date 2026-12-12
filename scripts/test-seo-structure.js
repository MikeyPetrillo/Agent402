// Structured data and sitemap agree with the pages a reader sees.
//
//   1. Every sitemap URL is its own canonical: an alias page (a skill pack's
//      /tools/skill-<pack> copy, canonical to /skills/<pack>) is left out.
//   2. A page with BreadcrumbList data shows a visible trail naming the same
//      items, in the same order and letter case, linking the same paths. Every
//      trail starts at Home, marks its last item as the current page, and one
//      path carries one label in every trail of the site.
//   3. Every author, publisher, creator and provider is the one site entity
//      (`${base}/#organization`), which each page defines once and which names
//      the company (`${base}/#org`, Havok Holdings LLC) as its parent; never a
//      Person.
//      Its sameAs lists only our own profiles (repo, X, our npm and PyPI
//      packages, our MCP Registry entry), never a third-party listing of us.
//   4. A seeded report page is dated by the newest filing it showed when built.
//   5. One WebSite, defined on the home page (`${base}/#website`): every
//      isPartOf names it by @id (a blog post is part of the Blog).
//   6. The site footer is a landmark of its own, after <main>.
//   7. /home and /index.html answer 301 to /, query string kept.
//
// Boots FREE_MODE on a free port and reads every /tools and /skills URL in the
// sitemap plus a sample of every other page type. The EDGAR-backed entity
// pages are rendered in-process with no data (no egress), not fetched.
//
//   node scripts/test-seo-structure.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pushAll } from "./lib/spread-safe.js";
import { bootServer } from "./lib/boot-server.js";
import { insiderPage, fundPage, dossierPage, hubPage, loadTeaser, teaserLastmod, entityLastmod } from "../src/programmatic-pages.js";
import { sitemapXml, sitemapReports } from "../src/seo.js";
import { SEED_TICKERS, SEED_MANAGERS } from "../src/programmatic-seeds.js";
import { REPO_URL } from "../src/repo-link.js";
import { siteOrgLd } from "../src/site-org.js";
import { MCP_REGISTRY_ENTRY_URL } from "../src/org-profiles.js";
import { sectionFor } from "../src/ledger-chrome.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const stripTags = (s) => { let out = String(s), prev; do { prev = out; out = out.replace(/<[^>]*>/g, ""); } while (out !== prev); return out; };
// &amp; decodes last, so an escaped entity such as &amp;lt; reads as the text "&lt;".
const dec = (s) => stripTags(s).replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#160;|&nbsp;/g, "\u00a0").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

/** Every JSON-LD node on a page, nested ones included. */
function ldNodes(html) {
  const out = [];
  const walk = (x) => { if (!x || typeof x !== "object") return; if (Array.isArray(x)) { x.forEach(walk); return; } out.push(x); for (const v of Object.values(x)) walk(v); };
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try { walk(JSON.parse(m[1])); } catch { out.push({ "@unparsed": true }); }
  }
  return out;
}
const pathOf = (base, u) => { const s = String(u ?? ""); return (s.startsWith(base) ? s.slice(base.length) : s) || "/"; };

/** The visible trail as [name, href|null] pairs: its links in order, then the
 *  current page's name (the text after the last link). */
function trailItems(navHtml) {
  const items = [...navHtml.matchAll(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => [dec(m[2]), m[1]]);
  const end = navHtml.lastIndexOf("</a>");
  const tail = dec(end >= 0 ? navHtml.slice(end + 4) : navHtml).replace(/^[\s/›]+/, "").trim();
  if (tail) items.push([tail, null]);
  return items;
}

/** Problems with one rendered page, as strings (none = clean). */
// First-party profiles only: our repository, our X account, our own npm and
// PyPI packages, our own MCP Registry entry. A third-party index or directory
// page about us is not one.
const FIRST_PARTY_PROFILE = [
  (u) => u === REPO_URL,
  (u) => u === "https://x.com/Agent402Tools",
  (u) => /^https:\/\/www\.npmjs\.com\/package\/agent402-[a-z0-9-]+$/.test(u),
  (u) => /^https:\/\/pypi\.org\/project\/agent402-[a-z0-9-]+\/?$/.test(u),
  (u) => u === MCP_REGISTRY_ENTRY_URL,
];
const foreignSameAs = (org) => [].concat(org?.sameAs ?? []).filter((u) => !FIRST_PARTY_PROFILE.some((f) => f(String(u))));

// path -> label -> a page that uses it, over every trail read.
const crumbLabels = new Map();
const SECTION_INDEX = { tools: "/tools", reports: "/reports", marketplace: "/marketplace", sell: "/sell", docs: "/docs", decide: "/decide" };
function pageProblems(base, path, html, { selfCanonical = true } = {}) {
  const problems = [];
  const canon = (html.match(/<link rel="canonical" href="([^"]*)"/) || [])[1];
  if (selfCanonical && canon !== `${base}${path === "/" ? "/" : path}` && canon !== `${base}${path}`) problems.push(`canonical is ${canon}, not itself`);
  const nodes = ldNodes(html);
  if (nodes.some((n) => n["@unparsed"])) problems.push("a JSON-LD block does not parse");
  // 3. one site entity, every author/publisher/creator/provider a reference to it.
  const orgId = `${base}/#organization`;
  for (const n of nodes) {
    if (n["@type"] === "Person") problems.push("a Person node");
    for (const k of ["author", "publisher", "creator", "provider"]) {
      if (!(k in n)) continue;
      for (const v of [].concat(n[k])) {
        if (!v || v["@id"] !== orgId || Object.keys(v).length !== 1) problems.push(`${n["@type"]}.${k} is ${JSON.stringify(v)}, not {"@id":"${orgId}"}`);
      }
    }
  }
  const defs = nodes.filter((n) => n["@id"] === orgId && n["@type"] === "Organization");
  if (defs.length !== 1) problems.push(`the site entity is defined ${defs.length} times`);
  else {
    const p = defs[0].parentOrganization;
    if (!p || p["@id"] !== `${base}/#org` || p.name !== "Havok Holdings LLC") problems.push(`the site entity's parentOrganization is ${JSON.stringify(p)}`);
    if (defs[0].name !== "Agent402") problems.push(`the site entity is named ${defs[0].name}`);
    const foreign = foreignSameAs(defs[0]);
    if (foreign.length) problems.push(`the site entity's sameAs names a profile that is not ours: ${foreign.join(", ")}`);
  }
  // 5. one WebSite node, named by @id.
  for (const n of nodes) {
    if (n["@type"] === "WebSite" && (path !== "/" || n["@id"] !== `${base}/#website`)) problems.push(`declares a WebSite of its own: ${JSON.stringify(n).slice(0, 120)}`);
    if (n.isPartOf && n["@type"] !== "BlogPosting" && JSON.stringify(n.isPartOf) !== JSON.stringify({ "@id": `${base}/#website` })) problems.push(`${n["@type"]}.isPartOf is ${JSON.stringify(n.isPartOf)}`);
  }
  // 6. the footer follows <main>.
  if (/<footer\b/.test(html.slice(html.indexOf("<main"), html.indexOf("</main>")))) problems.push("the footer is inside <main>");
  if (html.indexOf("<footer") < 0) problems.push("no footer");
  // 2. the BreadcrumbList and the visible trail say the same thing.
  const bls = nodes.filter((n) => n["@type"] === "BreadcrumbList");
  const navs = [...html.matchAll(/<nav\b[^>]*aria-label="Breadcrumb"[^>]*>([\s\S]*?)<\/nav>/g)].map((m) => m[1]);
  if (bls.length > 1) problems.push(`${bls.length} BreadcrumbLists`);
  if (navs.length && !bls.length) problems.push("a visible trail with no BreadcrumbList");
  if (bls.length) {
    const ld = (bls[0].itemListElement || []).map((e) => [String(e.name), pathOf(base, e.item?.["@id"] ?? e.item)]);
    if (navs.length !== 1) problems.push(`BreadcrumbList with ${navs.length} visible trails`);
    else {
      const nav = trailItems(navs[0]);
      const same = nav.length === ld.length && nav.every(([name, href], i) => name === dec(ld[i][0]) && (href === null ? i === ld.length - 1 : href === ld[i][1]));
      if (!same) problems.push(`trail ${JSON.stringify(nav)} differs from BreadcrumbList ${JSON.stringify(ld)}`);
      if (ld[0]?.[0] !== "Home" || ld[0][1] !== "/") problems.push(`the trail starts at ${JSON.stringify(ld[0])}, not Home`);
      if ((navs[0].match(/aria-current="page"/g) || []).length !== 1) problems.push("the trail does not mark the current page");
      for (const [name, to] of ld) {
        if (!crumbLabels.has(to)) crumbLabels.set(to, new Map());
        if (!crumbLabels.get(to).has(name)) crumbLabels.get(to).set(name, path);
      }
      if (ld.length && ld[ld.length - 1][1] !== path) problems.push(`the BreadcrumbList ends at ${ld[ld.length - 1][1]}, not the page`);
      // 7. a page in a section names the section's index right after Home
      // (Home / Section / [Category] / Page), unless it is that index.
      const sec = SECTION_INDEX[sectionFor(path)];
      if (sec && path !== sec && ld[1]?.[1] !== sec) problems.push(`the trail's parent is ${JSON.stringify(ld[1] || null)}, not its section ${sec}`);
    }
  }
  // 8. every page but the home page carries a trail.
  if (path !== "/" && !bls.length && !navs.length) problems.push("no breadcrumb");
  return problems;
}

// --- 3. the site entity's sameAs, in process -----------------------------------
{
  const org = siteOrgLd("https://agent402.tools");
  ok([].concat(org.sameAs || []).length >= 3 && foreignSameAs(org).length === 0,
    `the site entity's sameAs holds only first-party profiles${foreignSameAs(org).length ? ` (not ours: ${foreignSameAs(org).join(", ")})` : ""}`);
  ok(foreignSameAs({ sameAs: [REPO_URL, "https://directory.example/server/1"] }).length === 1, "a third-party listing URL in sameAs is caught");
}

// --- 4. seeded report pages: lastmod from the newest filing, only when real ------
{
  ok(teaserLastmod("insider", { latestFiledDate: "2026-10-02" }) === "2026-10-02", "an insider page is dated by its newest Form 4");
  ok(teaserLastmod("fund", { filedDate: "2026-08-14" }) === "2026-08-14", "a fund page is dated by its 13F filing");
  ok(teaserLastmod("dossier", { latest10K: { filingDate: "2026-02-01" }, latest10Q: { filingDate: "2026-07-30" }, activity: { recent: [{ filingDate: "2026-10-20" }, { filingDate: "2026-09-01" }] } }) === "2026-10-20", "a dossier page is dated by the newest filing it lists");
  ok(teaserLastmod("insider", { latestFiledDate: null }) === null && teaserLastmod("fund", { filedDate: "soon" }) === null && teaserLastmod("dossier", {}) === null && teaserLastmod("insider", null) === null, "no real date, no lastmod");
  const T = SEED_TICKERS[0], M = SEED_MANAGERS[0]?.slug;
  const B = "https://agent402.tools";
  const before = sitemapXml(B, {});
  ok(!new RegExp(`<loc>${B}/reports/insider/${T}</loc><lastmod>`).test(before), `/reports/insider/${T} carries no lastmod before its page is built`);
  const r = await loadTeaser("insider", T, { seeded: true, builders: { insider: async () => ({ name: T, latestFiledDate: "2026-10-02", rows: [{}, {}, {}] }) } });
  ok(r.status === "ok" && entityLastmod(`/reports/insider/${T}`) === "2026-10-02", "a built insider page records its date");
  await loadTeaser("dossier", T, { seeded: true, builders: { dossier: async () => ({ name: T, partial: true, latest10Q: { filingDate: "2026-07-30" }, activity: { total: 4, recent: [] } }) } });
  ok(entityLastmod(`/reports/dossier/${T}`) === null, "a partial build records no date");
  await loadTeaser("fund", M, { seeded: true, builders: { fund: async () => { throw new Error("EDGAR down"); } } });
  ok(entityLastmod(`/reports/fund/${M}`) === null, "a degraded build records no date");
  for (const xml of [sitemapXml(B, {}), sitemapReports(B)]) {
    ok(xml.includes(`<loc>${B}/reports/insider/${T}</loc><lastmod>2026-10-02</lastmod>`), `the sitemap dates /reports/insider/${T} by its newest filing`);
    ok(new RegExp(`<loc>${B}/reports/dossier/${T}</loc><changefreq>`).test(xml), `/reports/dossier/${T} stays undated`);
  }
  // The entity pages render their trail from the same list as their BreadcrumbList.
  for (const [name, html, path] of [
    ["insider", insiderPage({ ticker: T, data: null, baseUrl: B, degraded: true }), `/reports/insider/${T}`],
    ["fund", fundPage({ slug: M, data: null, baseUrl: B, degraded: true }), `/reports/fund/${M}`],
    ["dossier", dossierPage({ ticker: T, data: null, baseUrl: B, degraded: true }), `/reports/dossier/${T}`],
  ]) {
    // Rendered with no data, each page is thin, so it names its parent report
    // page as canonical (src/programmatic-pages.js entityThin); the trail is read the same.
    const p = pageProblems(B, path, html, { selfCanonical: false });
    ok(/aria-label="Breadcrumb"/.test(html) && p.length === 0, `${name} entity page: visible trail matches its BreadcrumbList, one site entity${p.length ? ` - ${p.join("; ")}` : ""}`);
    ok(html.includes(`<link rel="canonical" href="${B}/reports/${name}">`), `${name} entity page with no data is canonical to /reports/${name}`);
  }
}

// --- 1-3 on a booted server -----------------------------------------------------
// The server boots on port 0, so the site address its pages print (canonical,
// sitemap <loc>, entity @id) is a fixed BASE_URL; HOST is where it listens.
const BASE = "http://seo-structure.example";
let errLog = "";
const srv = await bootServer({ stores: "seo-structure", env: { FREE_MODE: "true", BASE_URL: BASE, X402_SYNC_ON_START: "false" } })
  .catch((e) => { errLog = String(e.message).slice(-4000); return null; });
const HOST = srv?.url;
const done = (code) => { try { srv?.child.kill("SIGKILL"); } catch { /* */ } process.exit(code); };
try {
  const up = Boolean(srv);
  ok(up, "server booted");
  if (!up) { console.error(errLog); done(1); }

  for (const alias of ["/home", "/index.html"]) for (const q of ["", "?utm_source=x&a=1"]) {
    const r = await fetch(`${HOST}${alias}${q}`, { redirect: "manual" });
    ok(r.status === 301 && r.headers.get("location") === `/${q}`, `${alias}${q} answers 301 to /${q} (${r.status} ${r.headers.get("location")})`);
  }
  const xml = await (await fetch(`${HOST}/sitemap.xml`)).text();
  const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].slice(BASE.length) || "/");
  ok(paths.length >= 400, `the sitemap lists ${paths.length} URLs`);
  ok(!paths.some((p) => p.startsWith("/tools/skill-")), "no /tools/skill-* alias is in the sitemap");
  for (const sub of ["sitemap-tools.xml", "sitemap-pages.xml"]) {
    const t = await (await fetch(`${HOST}/${sub}`)).text();
    ok(!/\/tools\/skill-/.test(t), `${sub} lists no skill alias`);
  }
  // An alias page still answers, canonical to its pack page (the reason it is left out).
  {
    const html = await (await fetch(`${HOST}/tools/skill-sec-filings-deep-dive`)).text();
    ok(html.includes(`<link rel="canonical" href="${BASE}/skills/sec-filings-deep-dive">`), "control: /tools/skill-sec-filings-deep-dive is canonical to /skills/sec-filings-deep-dive");
  }

  // Every /tools and /skills URL, and up to four of every other page type.
  // Seeded entity pages read EDGAR live: they are rendered in-process above.
  const entity = /^\/reports\/(insider|fund|dossier)\/[^/]+$/;
  const typeOf = (p) => { const s = p.split("?")[0].split("/").filter(Boolean); return `${s[0] || "/"}:${s.length}`; };
  const byType = new Map();
  for (const p of paths) {
    if (entity.test(p)) continue;
    const t = typeOf(p);
    if (!byType.has(t)) byType.set(t, []);
    byType.get(t).push(p);
  }
  const sample = [];
  for (const [t, ps] of byType) pushAll(sample, (/^(tools|skills):/.test(t) ? ps : ps.slice(0, 4)));
  const seen = { html: 0, crumbs: 0 };
  const bad = [];
  let i = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (i < sample.length) {
      const p = sample[i++];
      const r = await fetch(`${HOST}${p}`, { redirect: "manual" });
      if (!(r.headers.get("content-type") || "").includes("html")) { await r.arrayBuffer(); continue; }
      const html = await r.text();
      seen.html++;
      if (/"BreadcrumbList"/.test(html)) seen.crumbs++;
      if (r.status !== 200) { bad.push(`${p}: status ${r.status}`); continue; }
      for (const pr of pageProblems(BASE, p, html)) bad.push(`${p}: ${pr}`);
    }
  }));
  ok(seen.html >= 600 && seen.crumbs >= 600, `read ${seen.html} sitemap pages (${seen.crumbs} with a BreadcrumbList) across ${byType.size} page types`);
  ok(bad.length === 0, `every page read is its own canonical, its trail matches its BreadcrumbList, and it names one site entity${bad.length ? `:\n  ${bad.slice(0, 15).join("\n  ")}${bad.length > 15 ? `\n  ... ${bad.length - 15} more` : ""}` : ""}`);
  for (const p of ["/skills/sec-filings-deep-dive", "/blog", "/guides", "/tools/category/crypto", "/reports/sample/dossier", "/docs/webhooks", "/base", "/docs", "/reports", "/integrations", "/changelog"]) {
    const html = await (await fetch(`${HOST}${p}`)).text();
    if (p === "/blog" || p === "/guides") {
      ok(/"BreadcrumbList"/.test(html) && /aria-label="Breadcrumb"/.test(html), `${p} carries a BreadcrumbList and a visible trail`);
      // So does its first post or guide.
      const first = (html.match(new RegExp(`href="(${p}/[a-z0-9-]+)"`)) || [])[1];
      const sub = first ? await (await fetch(`${HOST}${first}`)).text() : "";
      ok(first && /"BreadcrumbList"/.test(sub) && /aria-label="Breadcrumb"/.test(sub), `${first || p + "/*"} carries a BreadcrumbList and a visible trail`);
    } else {
      ok(/"BreadcrumbList"/.test(html) && /aria-label="Breadcrumb"/.test(html), `${p} carries a BreadcrumbList and a visible trail`);
    }
  }
  // One path, one label, in every trail read above (the entity pages rendered in process included).
  for (const kind of ["insider", "fund", "dossier"]) {
    const p = pageProblems(BASE, `/reports/${kind}`, hubPage({ kind, baseUrl: BASE }));
    ok(p.length === 0, `/reports/${kind}: ${p.join("; ") || "clean"}`);
  }
  {
    const two = [...crumbLabels].filter(([, names]) => names.size > 1).map(([to, names]) => `${to}: ${[...names].map(([n, at]) => `"${n}" on ${at}`).join(", ")}`);
    ok(crumbLabels.size > 600 && two.length === 0, `each of ${crumbLabels.size} paths carries one label in every trail${two.length ? `:\n  ${two.slice(0, 15).join("\n  ")}` : ""}`);
  }
  // /company defines the company entity the site entity points at.
  {
    const nodes = ldNodes(await (await fetch(`${HOST}/company`)).text());
    ok(nodes.some((n) => n["@id"] === `${BASE}/#org` && n.name === "Havok Holdings LLC"), "/company defines #org, the site entity's parent");
  }
} catch (e) {
  ok(false, `threw: ${e.stack || e}`);
}
console.log(`\n${pass} passed, ${fail} failed`);
done(fail ? 1 : 0);

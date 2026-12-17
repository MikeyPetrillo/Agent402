// Offline unit tests for the /skills index page renderer (src/skills.js's
// skillsIndex, Aug 2026 revamp). No server, no network - real SKILL_PACKS
// data, since the page has no fixture-able inputs of its own (unlike the
// other revamped pages, it takes only baseUrl).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { skillsIndex, restWideSlugs, REST_GRID_COLUMNS, SKILL_PACKS, ALL_SKILL_PACKS, PACK_PRICES, skillPackPage, skillPacksJson, PACK_PRICE_RANGE } from "../src/skills.js";
import { pageCtaHrefs, inPageHtml } from "./lib/page-ctas.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

const BASE_URL = "https://agent402.tools";
const FLAGSHIP = ["security-audit", "trend-analysis", "structured-scrape", "document-intel", "decode-blob", "forecasting-bake-off"];

const html = skillsIndex(BASE_URL);

// --- real data rendering ------------------------------------------------------
// The h1 names the page (DESIGN.md voice: no slogan titles); the seven-tool
// comparison it used to sloganize is in the lede and the side table.
ok(/<h1[^>]*>Skill packs<\/h1>/.test(html) && html.includes("Auditing a domain takes seven tools"), "hero H1 names the page and the lede keeps the seven-tool comparison");
// One call to action per target (a repeated "Browse the packs" or a second
// /docs#add link was cut): each CTA button points somewhere different.
{
  const ctas = pageCtaHrefs(html);
  ok(ctas.length === new Set(ctas).size, `no two buttons share a target (${ctas.join(", ")})`);
  ok((inPageHtml(html).match(/href="\/start"/g) || []).length === 1, "the connector setup target is linked once in the page");
}
ok(html.includes(`${SKILL_PACKS.length} packs, ${PACK_PRICE_RANGE.text}`) && html.includes("none priced above the sum of its tools"), "hero cites the real live pack count, the derived price range and the rule");
ok(!/\d\+ (skill )?packs|\d\+ multi-tool/.test(html), "the pack count is exact (derived from SKILL_PACKS), never written as a floor");
ok(/failure paths<\/th><td[^>]*>7<\/td><td[^>]*>1 envelope</.test(html), "a pack still has one failure path to handle: its partial-success envelope");
// The pricing claim must hold for EVERY pack. Rounding up to the $0.001 floor
// puts many packs exactly AT the sum of their tools, so the copy may claim
// "never above", never "below" (it said "below" while 34 of 84 sat at the sum).
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/skills.js", import.meta.url), "utf8");
  const rows = [...src.matchAll(/^\s+"([a-z0-9-]+)": ([0-9.]+), \/\/ \d+ tools?, parts \$([0-9.]+)/gm)];
  // The table prices every pack, listed or not (ALL_SKILL_PACKS).
  ok(rows.length === ALL_SKILL_PACKS.length, `every pack price row carries its parts sum (${rows.length}/${ALL_SKILL_PACKS.length})`);
  const over = rows.filter(([, , price, parts]) => Number(price) > Number(parts));
  ok(over.length === 0, `no pack is priced above the sum of its tools${over.length ? `: ${over.map((r) => r[1]).join(", ")}` : ""}`);
  const atSum = rows.filter(([, , price, parts]) => Number(price) === Number(parts)).length;
  ok(atSum === 0 || !/priced below the sum|Below its parts|cheaper than assembling/.test(html + src),
    `${atSum} pack(s) sit at the sum of their tools, so no copy may claim every pack is below it`);
  const lo = html.match(/"lowPrice":"([0-9.]+)"/)?.[1], hi = html.match(/"highPrice":"([0-9.]+)"/)?.[1];
  ok(Number(lo) === PACK_PRICE_RANGE.min && Number(hi) === PACK_PRICE_RANGE.max, `AggregateOffer low/high derive from PACK_PRICE_RANGE (got ${lo}/${hi})`);
  ok(/\$\{PACK_PRICE_RANGE\.text\} per pack, no signup/.test(src) && !/\$0\.05-\$1\.50/.test(html + src), "the page description quotes the derived range, never the retired $0.05-$1.50");
}

const flagshipCount = (html.match(/class="sk-flagship"/g) || []).length;
ok(flagshipCount === 6, `exactly 6 flagship cards render (got ${flagshipCount})`);

const restChipCount = (html.match(/class="sk-rest-chip( sk-rest-wide)?"/g) || []).length;
ok(restChipCount === SKILL_PACKS.length - 6, `the remaining ${SKILL_PACKS.length - 6} packs render as chips, matching SKILL_PACKS.length - 6 (got ${restChipCount})`);

// Every flagship pack's REAL tool sequence must appear verbatim - this is
// the exact class of bug the design handoff's own README flagged (an
// earlier draft had trend-analysis wrong). Read from live SKILL_PACKS, not
// hardcoded here, so a future pack edit can't silently desync the page from
// the data it claims to describe.
for (const slug of FLAGSHIP) {
  const pack = SKILL_PACKS.find((p) => p.slug === slug);
  ok(pack, `flagship pack "${slug}" exists in SKILL_PACKS`);
  if (!pack) continue;
  // One <span> per tool, in order (the separators are drawn by CSS so the list wraps between tools).
  const seq = pack.toolSlugs.map((t) => `<span>${t}</span>`).join("");
  ok(html.includes(seq), `"${slug}" renders its REAL tool sequence verbatim: ${pack.toolSlugs.join(" · ")}`);
}

// forecasting-bake-off specifically: the design handoff's own copy dropped
// the "forecast-" prefix on four slugs (naive/ses/holt/holt-winters), which
// aren't real catalog slugs - a reader following that link would 404. Lock
// that the corrected, real slugs render instead.
ok(html.includes("forecast-naive") && html.includes("forecast-ses") && html.includes("forecast-holt") && html.includes("forecast-holt-winters"), "forecasting-bake-off renders the REAL forecast-* slugs, not the design's abbreviated (404-prone) versions");
ok(!/[^-]\bnaive\b/.test(html.split("forecasting-bake-off")[1]?.split("</a>")[0] || ""), "forecasting-bake-off's card never renders the bare (non-prefixed) 'naive' slug");

// --- pricing honesty: real range, not invented -------------------------------
{
  const prices = SKILL_PACKS.map((p) => PACK_PRICES[p.slug]);
  ok(prices.every((n) => Number.isFinite(n) && n >= 0.001), "every listed pack has a derived price at or above the $0.001 floor");
  ok(html.includes("How is a pack priced?") && html.includes("10% bundle discount"), "the FAQ states the pricing rule");
}

// --- illustrative run is labelled, not presented as a live guarantee --------
ok(html.includes("Illustrative run"), "the partial-success example table is explicitly labelled illustrative");
ok(html.includes("tls-cert") && html.includes("handshake timed out"), "illustrative failed step renders with its reason");
ok(html.includes(">failed<"), "illustrative table shows a real failed-step status, not all-green");

// --- shared CSS: skillPackPage's classes must still work after the rewrite --
// skillsIndex and skillPackPage share one SKILLS_CSS constant; the rewrite
// replaced the now-unused .sk-grid/.sk-card/.sk-meta rules (verified unused
// elsewhere before removal) but must not have touched anything
// skillPackPage depends on.
{
  const detail = skillPackPage(BASE_URL, "security-audit", {});
  ok(typeof detail === "string" && detail.includes('class="sk-tt"') && detail.includes('class="sk-wf"'), "skillPackPage renders its tool table (.sk-tt) and workflow (.sk-wf) with the shared CSS");
  ok(detail.includes("Tools in this pack"), "skillPackPage still renders its own sections unchanged");
}
// --- "Call it directly" snippet runs against the published SDK (2026-10-02) --
// It used to read `npx agent402-client call <pack> {...}`, and the package
// ships no bin, so the command could not run. The snippet now uses the SDK's
// constructor + call(); this drives that exact call against a stubbed server.
{
  const { packClientSnippet } = await import("../src/skills.js");
  const { Agent402 } = await import("../client/index.js");
  const { readFileSync } = await import("node:fs");
  const catalog = { "POST /api/skill/security-audit": { slug: "skill-security-audit", route: "POST /api/skill/security-audit", price: "$0.017", discovery: {} } };
  const detail = skillPackPage(BASE_URL, "security-audit", catalog);
  const snippet = packClientSnippet("skill-security-audit", { domain: "example.com" });
  ok(detail.includes("client.call(&quot;skill-security-audit&quot;"), "pack page shows the SDK call keyed on the catalog slug");
  ok(!/npx agent402-client/.test(detail), "pack page does not show a CLI the package does not ship");
  {
    const prev = process.env.CREDITS_SALES;
    delete process.env.CREDITS_SALES;
    const off = packClientSnippet("skill-security-audit", { domain: "example.com" });
    process.env.CREDITS_SALES = "on";
    const on = packClientSnippet("skill-security-audit", { domain: "example.com" });
    if (prev === undefined) delete process.env.CREDITS_SALES; else process.env.CREDITS_SALES = prev;
    ok(/new Agent402\(\{ fetch: payFetch, x402Client: payClient \}\)/.test(off) && /proof-of-work/.test(off), "snippet leads with the wallet path and names the proof-of-work free tier");
    // The capped client (0.15.0) refuses an x402 offer it cannot see: the snippet hands it the x402Client its fetch wraps.
    ok(!/new Agent402\(\{ fetch: payFetch \}\)/.test(off) && /payClient: the x402Client it wraps/.test(off), "snippet passes the x402Client beside the payment fetch, never the fetch alone");
    ok(!/process\.env\.AGENT402_CREDITS_KEY/.test(off) && /an existing prepaid credits key/.test(off) && !/\/credits/.test(off), "credits off sale: a credits key is mentioned only as an existing key");
    ok(/key from \/credits/.test(on), "credits on sale: the snippet points at /credits");
  }
  const pkg = JSON.parse(readFileSync(new URL("../client/package.json", import.meta.url), "utf8"));
  ok(/import \{ Agent402 \} from "agent402-client"/.test(snippet) && pkg.name === "agent402-client" && pkg.bin === undefined, "snippet imports the package the way it is published (a library, no bin)");
  const hits = [];
  const stub = async (url, init = {}) => {
    const u = new URL(url);
    hits.push(`${init.method || "GET"} ${u.pathname}`);
    if (u.pathname === "/api/pricing") return new Response(JSON.stringify({ endpoints: [{ slug: "skill-security-audit", method: "POST", path: "/api/skill/security-audit", computePayable: true, price: "$0.017" }] }), { headers: { "content-type": "application/json" } });
    if (u.pathname === "/api/skill/security-audit") return new Response(JSON.stringify({ pack: "security-audit", args: JSON.parse(init.body || "{}"), steps: [], summary: "0/0" }), { headers: { "content-type": "application/json" } });
    return new Response("not found", { status: 404 });
  };
  const m = snippet.match(/client\.call\(("[^"]+"), (\{.*\})\);/);
  const client = new Agent402({ baseUrl: "http://stub.test", fetchImpl: stub, cache: false });
  let out = null, err = null;
  try { out = await client.call(JSON.parse(m[1]), JSON.parse(m[2])); } catch (e2) { err = e2; }
  ok(out && out.pack === "security-audit" && out.args.domain === "example.com" && hits.includes("POST /api/skill/security-audit"),
    `the snippet's call() resolves and posts the pack args${err ? ` (error: ${err.message})` : ""}`);
}
{
  const json = skillPacksJson();
  ok(Array.isArray(json.packs) && json.packs.length === SKILL_PACKS.length, "skillPacksJson still returns every pack unchanged");
}

// --- structured data -----------------------------------------------------------
ok(html.includes('"@type":"Organization"'), "Organization JSON-LD present");
ok(html.includes('"@type":"BreadcrumbList"'), "BreadcrumbList JSON-LD present, Home → Tools → Skill packs");
ok(html.includes('"@type":"CollectionPage"'), "CollectionPage JSON-LD present");
ok(html.includes('"@type":"SoftwareApplication"') && html.includes('"@type":"AggregateOffer"'), "SoftwareApplication + AggregateOffer JSON-LD present");
{
  const offerCountMatch = html.match(/"offerCount":"(\d+)"/);
  ok(offerCountMatch && Number(offerCountMatch[1]) === SKILL_PACKS.length, `AggregateOffer offerCount matches the real live pack count (got ${offerCountMatch?.[1]})`);
}
ok(html.includes('"@type":"ItemList"'), "ItemList JSON-LD present for the 6 flagship packs");
{
  // Each JSON-LD object ledgerShell renders is its own <script> tag (not one
  // @graph array), so isolate the ItemList block specifically before
  // counting - a naive split on the shared "#packs" @id string would first
  // match CollectionPage's mainEntity reference to it instead.
  const itemListBlock = html.match(/<script type="application\/ld\+json">\{(?:"@context":"https:\/\/schema.org",)?"@type":"ItemList"[\s\S]*?<\/script>/);
  const itemListMatches = itemListBlock ? (itemListBlock[0].match(/"@type":"ListItem"/g) || []) : [];
  ok(itemListMatches.length === 6, `ItemList JSON-LD carries exactly 6 flagship entries (got ${itemListMatches.length})`);
}
{
  const faqLdCount = (html.match(/"@type":"Question"/g) || []).length;
  const faqVisibleCount = (html.match(/<article data-style="padding:[^" ;]+ 0/g) || []).length;
  ok(faqLdCount === 5, `FAQPage JSON-LD carries exactly 5 questions (got ${faqLdCount})`);
  ok(faqVisibleCount === 5, `visible FAQ prose carries exactly 5 questions, matching the schema 1:1 (got ${faqVisibleCount})`);
}

// --- tab strip + breadcrumb ----------------------------------------------------
ok(/<nav class="ml-tabs" aria-label="Tools pages">[\s\S]*?<a href="\/skills" aria-current="page">Skill packs<\/a>/.test(html), "the Tools section tabs mark Skill packs as the current page");
ok(html.includes('href="/tools"') && html.includes('href="/marketplace/tools"'), "tab strip links to Tools and the all-indexed-tools escape hatch");
ok(/>Home<.*>Tools<.*Skill packs/s.test(html.split("<header")[1]?.slice(0, 500) || ""), "breadcrumb reads Home / Tools / Skill packs");

// --- copy hygiene -----------------------------------------------------------
ok(!html.includes("—"), "no em dashes anywhere in the page copy");

// --- the "N more" chip grid never ends on one chip -------------------------------
{
  // Any count: the cells (a wide chip is two) leave no column count the grid
  // can take with one chip alone on its last row, and the last four chips stay
  // single, so a wide chip never ends the grid.
  let bad = [];
  for (let n = 1; n <= 200; n++) {
    const slugs = Array.from({ length: n }, (_, i) => `pack-${"x".repeat((i * 7) % 11)}-${i}`);
    const wide = restWideSlugs(slugs);
    const cells = n + wide.size;
    if (n > 5 && REST_GRID_COLUMNS.some((c) => cells % c === 1)) bad.push(`${n}: ${cells} cells`);
    if (slugs.slice(-4).some((s) => wide.has(s))) bad.push(`${n}: a last-four chip is wide`);
  }
  ok(bad.length === 0, `every rest count from 6 to 200 fills its last row (${bad.slice(0, 3).join("; ") || "none"})`);
  const restCount = (html.match(/class="sk-rest-chip/g) || []).length;
  const wideCount = (html.match(/class="sk-rest-chip sk-rest-wide"/g) || []).length;
  ok(restCount > 0 && REST_GRID_COLUMNS.every((c) => (restCount + wideCount) % c !== 1), `the rendered grid's ${restCount} chips (${wideCount} wide) leave no lone last chip at ${REST_GRID_COLUMNS.join(", ")} columns`);
}

// --- no template artifacts -----------------------------------------------------
ok(!/undefined|NaN|\[object Object\]/.test(html), "no template artifacts leak into the render");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

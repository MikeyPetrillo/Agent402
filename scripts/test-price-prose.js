

// Any PRICE QUOTED IN PROSE on a served page must match a real price.
//
// scripts/test-docs-truth.js checks the price stated beside a ROUTE. It cannot
// see a sentence, and a sentence is what search engines and link previews show:
// after the 2026-08-23 repricing, /reports advertised "$1 or $2 by card and
// $0.20 to $1.10" and /monitors advertised "$3 a month" for a full day, in the
// meta and og:description of both pages, because prices live in three places
// and the prose quoting them was not one of them.
//
// The fix was to DERIVE those strings. This is the guard that keeps them
// derived: it fails on any dollar figure in a page description that is not an
// actual product price.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf, minOf } from "./lib/spread-safe.js";
import { HUMAN_PRODUCTS } from "../src/human-checkout.js";
import { MONITOR_PRODUCTS } from "../src/stripe-subscriptions.js";
import { priceUsdFor } from "../src/report-tiers.js";
import { CREDIT_PACKS } from "../src/credits.js";
import { humanReportsPage } from "../src/human-reports-page.js";
import { monitorsPage } from "../src/monitors-page.js";
import { stripScripts, stripTags } from "./lib/html-text.js";

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exit(1); } };

// Every number that is legitimately a price today.
const real = new Set();
for (const p of Object.values(HUMAN_PRODUCTS)) {
  real.add((p.price / 100).toFixed(2));
  const a = priceUsdFor(p.slug);
  if (Number.isFinite(a)) real.add(a.toFixed(2));
}
for (const p of Object.values(MONITOR_PRODUCTS)) real.add((p.price / 100).toFixed(2));
// Credit packs are fixed denominations, not product prices.
for (const pack of Object.values(CREDIT_PACKS)) real.add((pack.cents / 100).toFixed(2));
ok(real.size > 3, `collected ${real.size} real price values from the product tables`);

const descOf = (html) => (html.match(/name="description" content="([^"]*)"/) || [])[1] || "";

for (const [name, html] of [["/reports", humanReportsPage("https://agent402.tools")], ["/monitors", monitorsPage("https://agent402.tools")]]) {
  const desc = descOf(html);
  ok(desc.length > 0, `${name} has a meta description`);
  const quoted = [...desc.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]).toFixed(2));
  ok(quoted.length > 0, `${name} description quotes ${quoted.length} price(s) - if this ever hits zero the check below is vacuous`);
  const bogus = quoted.filter((q) => !real.has(q));
  ok(bogus.length === 0, `${name}: every price quoted in its description is a real product price${bogus.length ? ` (not real: ${[...new Set(bogus)].join(", ")})` : ""}`);
  // And the og:description, which is what a link preview actually renders.
  const og = (html.match(/property="og:description" content="([^"]*)"/) || [])[1] || "";
  if (og) {
    const ogBogus = [...og.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]).toFixed(2)).filter((q) => !real.has(q));
    ok(ogBogus.length === 0, `${name}: og:description too${ogBogus.length ? ` (not real: ${[...new Set(ogBogus)].join(", ")})` : ""}`);
  }
}

// --- THE BODY, not only the description ------------------------------------
//
// The guard above reads a page's meta and og:description, and that is where the
// 2026-08-23 defect was found. It was not where the defect ENDED: the homepage
// carried its own hardcoded chips - "Dossier $1" against a $3 product, "Monitor
// $3/mo" against $5 - and they survived that whole fix untouched, because a
// description check cannot see a body. A visitor clicked a price we do not
// charge for a day and nobody's test could tell.
//
// So this reads the rendered homepage BODY. It is deliberately narrow: only
// price-shaped text inside the product chips, so ordinary copy that happens to
// contain a number is not dragged in.
{
  const { ledgerHomePage } = await import("../src/ledger-home.js");
  const home = ledgerHomePage("https://agent402.tools", {}, {}, null, []);
  ok(typeof home === "string" && home.length > 1000, "the homepage rendered for inspection");

  // The "for people" door lists each product as a row: label, then its price.
  const rows = [...home.matchAll(/class="hm-prow" data-product="([^"]+)"[^>]*><span>([^<]{1,60})<\/span><span[^>]*>([^<]{1,20})<\/span>/g)].map((m) => ({ product: m[1], label: m[2], price: m[3] }));
  ok(rows.length > 0, `the homepage has ${rows.length} product price rows - if this hits zero the check below is vacuous`);

  const quoted = rows.flatMap((r) => [...r.price.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]).toFixed(2)));
  ok(quoted.length > 0, `those rows quote ${quoted.length} price(s)`);
  const bogus = quoted.filter((q) => !real.has(q));
  ok(bogus.length === 0,
    `every price on a homepage product row is a real product price${bogus.length ? ` (not real: ${[...new Set(bogus)].join(", ")})` : ""}`);

  // THE ABOVE IS NOT ENOUGH ON ITS OWN, and finding that out is the point.
  // Restoring the original bug - "Monitor $3/mo" against a $5 monitor - PASSED
  // it, because $3 is a real price for other products. "This number appears
  // somewhere in the price tables" is a much weaker claim than "this row
  // states the price of the thing it links to". So each row is matched to its
  // own product.
  const expect = (product, cents) => {
    const want = Number(cents) % 100 === 0 ? `$${Number(cents) / 100}` : `$${(Number(cents) / 100).toFixed(2)}`;
    const row = rows.find((r) => r.product === product);
    ok(row, `a homepage price row for "${product}" exists`);
    ok(row && (row.price === want || row.price === `${want}/mo`),
      `the "${product}" row states ${want}, the price of the product it links to (row reads "${row ? `${row.label} ${row.price}` : ""}")`);
  };
  expect("dossier", HUMAN_PRODUCTS["dossier"].price);
  expect("fund-report", HUMAN_PRODUCTS["fund-report"].price);
  expect("domain-audit", HUMAN_PRODUCTS["domain-audit"].price);
  expect("research", HUMAN_PRODUCTS["research"].price);
  expect("monitor", minOf(Object.values(MONITOR_PRODUCTS).map((m) => m.price)));
}

// The llms.txt reports paragraph is derived from the catalog + product tables.
{
  const { reportsParagraph } = await import("../src/seo.js");
  const { REPORT_TIERS } = await import("../src/report-tiers.js");
  const tools = Object.entries(REPORT_TIERS).map(([slug, t]) => ({ slug, route: `POST /v1/${slug}`, price: t.price }));
  tools.push({ slug: "ipo-report", route: "POST /v1/ipo-report", price: "$0.05" });
  const para = reportsParagraph("https://agent402.tools", tools);
  const allowed = new Set([...real, "0.05"]);
  const figures = [...para.matchAll(/\$(\d+\.\d{2})/g)].map((m) => m[1]);
  const bad = figures.filter((f) => !allowed.has(f));
  ok(figures.length >= 20 && bad.length === 0, `llms.txt reports paragraph: ${figures.length} dollar figures, every one a real price${bad.length ? ` (stale: ${bad.join(", ")})` : ""}`);
  ok(para.includes(`POST /v1/research (${REPORT_TIERS["research"].price})`) && para.includes(`for $${(minOf(Object.values(HUMAN_PRODUCTS).map((p) => p.price)) / 100).toFixed(2)} to $`) && para.includes(`Monitors ($${(minOf(Object.values(MONITOR_PRODUCTS).map((m) => m.price)) / 100).toFixed(2)}/month`), "paragraph carries the agent route prices, the card range and the monitor price from the tables");
  ok(!para.includes("$0.35)") && !para.includes("$3/month"), "the two stale figures that shipped 2026-08-23..27 cannot come back");
  // The stated agent range covers every product the paragraph lists (the IPO
  // digest included), so no listed price sits outside it.
  {
    const m = para.match(/An agent pays the tool price per call, \$(\d+\.\d{2}) to \$(\d+\.\d{2})\./);
    const listed = [...para.matchAll(/POST \/v1\/[a-z0-9-]+ \(\$(\d+\.\d{2})\)/g)].map((x) => Number(x[1]));
    ok(m && listed.length > 0 && listed.every((n) => n >= Number(m[1]) && n <= Number(m[2])), `the agent price range (${m ? `$${m[1]} to $${m[2]}` : "missing"}) covers every listed report price`);
  }
}

// --- the BODY of a page, and the MCP payload, not only its meta description --
// The 2026-08-23 guard checked meta descriptions, which is where the drift had
// been that week. The next drift was in a page BODY (/pricing said monitors
// were "$3 a month" for three weeks while /monitors, the homepage FAQ and
// /company all said $5) and in the hosted connector's payment.info, which
// quoted the whole pre-repricing ladder - every figure understated 1.7x to
// 3.4x. A machine surface is the worst place to under-quote: an agent budgets
// from it, pays, and is refused.
{
  const { reportLadderProse } = await import("../src/report-tiers.js");
  const { ledgerPricingPage } = await import("../src/ledger-pricing.js");
  const { readFileSync } = await import("node:fs");
  const ladder = reportLadderProse({ humanProducts: HUMAN_PRODUCTS, monitorProducts: MONITOR_PRODUCTS });
  const monthly = ladder.monthly;
  ok(/^\$\d/.test(monthly), `the monitor price derives from MONITOR_PRODUCTS (${monthly})`);

  // Page BODIES, rendered the way a visitor gets them.
  const pages = [["/pricing", ledgerPricingPage("https://agent402.tools", {})], ["/monitors", monitorsPage("https://agent402.tools")]];
  for (const [label, html] of pages) {
    const permonth = [...String(html).matchAll(/\$(\d+(?:\.\d+)?)\s*(?:a|per|\/)\s*month/gi)].map((m) => `$${m[1]}`);
    const wrong = [...new Set(permonth.filter((x) => x !== monthly))];
    ok(wrong.length === 0, `${label} body quotes only the real monthly price${wrong.length ? ` - found ${wrong.join(", ")} against ${monthly}` : ""}`);
  }

  // The hosted connector's payment.info is a MACHINE surface and drifted worst.
  // Pinned from source: it must derive the ladder, and must not carry a typed
  // one. A literal price in that block is the bug this is here to prevent.
  const mcp = readFileSync(new URL("../src/mcp-http.js", import.meta.url), "utf8");
  const block = mcp.slice(mcp.indexOf("reports: {"), mcp.indexOf("reports: {") + 1400);
  ok(/reportLadder\(\)\.agentLadder/.test(block), "the MCP connector derives the agent ladder rather than typing it");
  ok(/reportLadder\(\)\.monthlySentence/.test(block), "...and the monitor price");
  for (const stale of ["$0.35/$0.65/$1.10", "ticker pack $0.75", "$3 a month per target", "fund 13F $0.25"]) {
    ok(!mcp.includes(stale), `the ladder that shipped wrong cannot come back: "${stale}"`);
  }
}

// --- the AggregateOffer range is DERIVED from the catalog -------------------
// highPrice sat at a literal "1.50" while the real ceiling was $3.30
// (route-execute-pro), so the structured data Google reads understated our own
// range by more than half. Same class as every other stale price on this page:
// a number typed once beside a table that moves.
{
  const { ledgerHomePage } = await import("../src/ledger-home.js");
  const catalog = { a: { slug: "a", price: "$0.001" }, b: { slug: "b", price: "$3.30" } };
  const html = ledgerHomePage("https://agent402.tools", catalog, {}, null, [], {});
  const hi = /"highPrice":"([0-9.]+)"/.exec(String(html));
  ok(hi && Number(hi[1]) === 3.30, `highPrice derives from the catalog ceiling (got ${hi ? hi[1] : "none"} for a $3.30 catalog)`);
  ok(!String(html).includes('"highPrice":"1.50"') || Number(hi?.[1]) === 1.5,
     "the old literal cannot come back while a dearer tool exists");
}

// --- body prices on /, /pricing and /docs#examples come from the catalog ----
// The homepage typed "POST /v1/dossier $0.55" against an $0.85 route, /pricing
// typed render at $0.02 against $0.01 and payments "from $0.002" against $0.001,
// and every cost line on the old /use-cases page (now /docs#examples) had drifted. Rendered here against a catalog
// of deliberately odd prices: a typed figure cannot match them by coincidence.
{
  const { ledgerHomePage } = await import("../src/ledger-home.js");
  const { ledgerPricingPage } = await import("../src/ledger-pricing.js");
  const { examplesSectionHtml, useCaseCost } = await import("../src/use-cases.js");
  const odd = {
    "POST /v1/dossier": { slug: "dossier", price: "$9.97", category: "research" },
    "POST /api/route/execute": { slug: "route-execute", price: "$0.077", category: "agent" },
    "GET /api/bestsellers": { slug: "bestsellers", price: "$0.0071", category: "x402" },
    "POST /api/render": { slug: "render", price: "$0.033", category: "web" },
    "POST /api/screenshot": { slug: "screenshot", price: "$0.044", category: "web" },
    "POST /api/extract": { slug: "extract", price: "$0.055", category: "web" },
    "POST /api/x402-quote": { slug: "x402-quote", price: "$0.006", category: "payments" },
    "POST /api/memory-write": { slug: "memory-write", price: "$0.009", category: "memory" },
    "POST /v1/metered/chat/completions": { slug: "v1-chat-metered", price: "$0.0013", category: "llm" },
    "GET /api/answer": { slug: "answer", price: "$0.081", category: "search" },
  };
  {
    // The paid card scopes its "all tools" line: every tool is sold on an EVM
    // chain, and the ones keyed on the paying wallet on an EVM chain only,
    // counted from the catalog.
    const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
    const pricing = text(ledgerPricingPage("https://agent402.tools", odd));
    const two = text(ledgerPricingPage("https://agent402.tools", { ...odd, "GET /api/my-usage": { slug: "my-usage", price: "$0.004", category: "agent" } }));
    const none = text(ledgerPricingPage("https://agent402.tools", Object.fromEntries(Object.entries(odd).filter(([, d]) => d.category !== "memory"))));
    ok(/Every tool on an EVM chain, including browser and memory/.test(pricing) && !/All \d+ tools/.test(pricing) && /1 tool that knows you by the wallet that pays takes an EVM payment only/.test(pricing), "/pricing says every tool is sold on an EVM chain and counts the wallet-identity ones sold there only");
    ok(/2 tools that know you by the wallet that pays \(memory among them\) take an EVM payment only/.test(two) && /Every tool on an EVM chain/.test(none) && !/knows? you by the wallet/.test(none), "...the count follows the catalog, and the line is absent when it has none");
  }
  const home = ledgerHomePage("https://agent402.tools", odd, {}, null, [], {});
  ok(/POST \/v1\/metered\/chat\/completions<\/span><span[^>]*>from \$0\.0013</.test(home), "the homepage gateway row states the catalog price");
  ok(/GET \/api\/answer<\/span><span[^>]*>\$0\.081</.test(home), "...and the answer row");
  ok(/POST \/api\/route\/execute<\/span><span[^>]*>from \$0\.077</.test(home), "...and the route-execute row (a flat tier price that covers the seller)");
  ok(/GET \/api\/bestsellers<\/span><span[^>]*>\$0\.0071</.test(home), "...and the bestsellers row");
  const pricing = ledgerPricingPage("https://agent402.tools", odd);
  ok(pricing.includes("from $0.033"), "the /pricing browser row is the cheaper of render and screenshot, from the catalog");
  ok(pricing.includes("$0.055") && pricing.includes("$0.006") && pricing.includes("$0.009"), "...and extract, payments and memory read from the catalog");
  ok(!/>\$0\.02</.test(pricing) && !/from \$0\.002</.test(pricing), "no typed row figure survives");
  {
    // Every figure on /pricing is one this catalog (or the monitor table) can
    // produce: against odd prices a typed row cannot pass by coincidence.
    const { MONITOR_PRODUCTS: MP } = await import("../src/stripe-subscriptions.js");
    const short = (n) => { const s3 = n.toFixed(3); return Number(s3.endsWith("0") ? n.toFixed(2) : s3); };
    const allowed = new Set([0, ...Object.values(odd).map((t) => short(Number(t.price.slice(1)))), ...Object.values(MP).map((m) => m.price / 100)]);
    const body = stripTags(stripScripts(pricing, ""));
    const typed = [...body.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1])).filter((n) => !allowed.has(n));
    ok(typed.length === 0, `every dollar figure on /pricing derives from the catalog or the monitor table${typed.length ? ` (typed: ${[...new Set(typed)].join(", ")})` : ""}`);
  }
  const uc = examplesSectionHtml(odd);
  const expected = useCaseCost({ calls: [["render", 20], ["extract", 20], ["memory-write", 20]], per: "per day" }, odd);
  ok(expected && expected.startsWith("$1.94 per day"), `the use-case cost is summed from catalog prices (${expected})`);
  const terms = expected.slice(expected.indexOf(" (") + 2).replace(/\)\s*$/, "").split(" + ");
  ok(uc.includes(`${expected.slice(0, 13)}</span>`) && terms.length === 3 && terms.every((t) => uc.includes(`<span>${t}</span>`)), "and the docs Examples section renders that computed cost, one breakdown term per item");
  ok(!/~\$/.test(uc), "no typed approximate cost line is left in /docs#examples");
  const { ledgerDocsPage } = await import("../src/ledger-docs.js");
  const docs = ledgerDocsPage("https://agent402.tools", odd);
  ok(docs.includes('id="examples"') && docs.includes(`${expected.slice(0, 13)}</span>`), "/docs passes its own catalog to the Examples section");
}

// --- payment.info's OTHER price field ---------------------------------------
// The 2026-09-13 fix derived this tool's `reports` line and left the `prices`
// line beside it hand-typed, where it had kept "skill packs up to $1.50"
// (really $0.003-$0.119) and "report products $0.20-$1.10" (the ladder tops out
// at the $2.00 ticker pack) through two repricings. Same lesson as the guard
// that missed it: scope the check to every field that QUOTES the number, not to
// the one that drifted last.
{
  const { readFileSync: rf } = await import("node:fs");
  const src = rf(new URL("../src/mcp-http.js", import.meta.url), "utf8");
  ok(/PACK_PRICE_RANGE\.text/.test(src), "the connector renders the pack range from skills.js, never typed");
  ok(/agentReportPriceRange\(\)/.test(src), "the connector renders the report range from REPORT_TIERS, never typed");
  for (const stale of ["up to $1.50", "$0.20–$1.10", "$0.20-$1.10"]) {
    ok(!src.includes(stale), `the connector no longer carries the stale figure "${stale}"`);
  }
  const { agentReportPriceRange } = await import("../src/report-tiers.js");
  const r = agentReportPriceRange();
  ok(r && r.max >= 2, `the report range reaches the priciest product (${r?.text}) rather than stopping at a mid tier`);
}


// --- retired price figures, swept across EVERY surface that quotes one -------
// The pack ceiling moved twice (a hand-written table, then a derived one) and
// the card floor moved once, and the prose that quoted them was never swept:
// the retired pack ceiling was still live on /faq, the wiki FAQ, a PUBLISHED
// npm README and two docs pages, and /faq quoted the card range below its own
// floor. Each earlier guard was scoped to the page that drifted last, so each
// found nothing. This one is scoped to the FIGURE.
{
  const { readFileSync: rf, readdirSync: rd } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const SKIP = new Set(["node_modules", ".git", "dist", "coverage", "assets"]);
  const walk = (rel, out = [], d = 0) => {
    let names = [];
    try { names = rd(join(root, rel), { withFileTypes: true }); } catch { return out; }
    for (const e of names) {
      if (SKIP.has(e.name)) continue;
      const next = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (d < 4) walk(next, out, d + 1); }
      else if (/\.(js|md)$/.test(e.name)) out.push(next);
    }
    return out;
  };
  // Every tracked text file, not a folder list: a folder list missed
  // skills/openclaw/agent402/SKILL.md and .cursor-plugin/plugin.json, both
  // public and both stale (2026-09-26). What is left out is named.
  const { execFileSync } = await import("node:child_process");
  const NOT_SURFACES = [/^scripts\/(?!.*card.*\.js$)/, /^\.github\//, /^CLAUDE\.md$/, /(^|\/)CHANGELOG(?:-archive)?\.md$/, /(^|\/)package-lock\.json$/, /\.test\.js$|(^|\/)test[^/]*\.js$/];
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0").filter((f) => f && /\.(?:js|mjs|md|json|toml|txt|ya?ml|html)$/.test(f) && !NOT_SURFACES.some((re) => re.test(f)));
  void walk;
  ok(files.length >= 200, `sweeping ${files.length} surfaces for retired price figures`);

  const { PACK_PRICE_RANGE } = await import("../src/skills.js");
  const RETIRED = [
    ["up to $1.50", `the pack ceiling is ${PACK_PRICE_RANGE.text}; derive it from PACK_PRICE_RANGE`],
    ["$0.20 to $1.10", "the agent report ladder is $0.60-$2.00; derive it from REPORT_TIERS"],
    ["$0.20–$1.10", "the agent report ladder is $0.60-$2.00; derive it from REPORT_TIERS"],
    ["$1 to $2 by card", "the card ladder is $2 to $5; derive it from HUMAN_PRODUCTS"],
    ["$0.55 (`route-execute-max`)", "route-execute-pro is $3.30, so the routing tiers do not top out there"],
    ["200+ pure-CPU", "the proof-of-work tier is the eligible list at /api/pow (166 tools on 2026-09-26); do not type a count"],
    ["Over\n200 of the 500+ tools", "the proof-of-work tier is the eligible list at /api/pow; do not type a count"],
    ["100 skill packs", "the pack count is live on /skills; the public copy says 80+"],
    ["Base + 4 more chains", "the payment rails are the networks in /api/pricing, not a typed count"],
    ["$0.003 to $0.119", `a retired pack range; the packs run ${PACK_PRICE_RANGE.text} (PACK_PRICE_RANGE)`],
    ["200+ deterministic pure-CPU", "the proof-of-work tier is the eligible list at /api/pow; do not type a count"],
    ["100+ **skill packs**", "the pack count is live on /skills; it was never 100+"],
  ];
  // A markdown surface cannot derive, so a pack range it does quote must equal
  // the derived one; a range that drifts again is reported here, not by a buyer.
  // The same for the "most tools" per-call band: a band typed beside "most"
  // (a dash, two hyphens or "to" between the bounds) must be the constant's
  // text, so the wiki, the docs and the package READMEs move with it. A
  // category's own range in a catalog table is a different claim and is not
  // read.
  const { TYPICAL_PRICE_RANGE } = await import("../src/typical-price-range.js");
  const MOST_BAND = /\bmost\b[^.\n|]{0,40}?(\$\d+(?:\.\d+)?\s*(?:–|-{1,2}|to)\s*\$\d+(?:\.\d+)?)/gi;
  const mostBands = (text) => [...text.matchAll(MOST_BAND)].map((m) => m[1]);
  ok(mostBands("Most tools are $0.001–$0.02; most single tools cost $0.001--$0.02 (most $0.001 to $0.02; media higher) | `memory-*` | $0.001–$0.003 |").join() === "$0.001–$0.02,$0.001--$0.02,$0.001 to $0.02", "control: the three ways to type the band beside \"most\" are read, a table's own range is not");
  let mostQuoted = 0;
  for (const f of files.filter((x) => x.endsWith(".md"))) {
    const text = (() => { try { return rf(join(root, f), "utf8"); } catch { return ""; } })();
    for (const m of text.matchAll(/skill packs run (\$[0-9.]+ to \$[0-9.]+)/g)) {
      ok(m[1] === PACK_PRICE_RANGE.text, `${f} quotes the pack range ${m[1]}, and PACK_PRICE_RANGE is ${PACK_PRICE_RANGE.text}`);
    }
    for (const band of mostBands(text)) {
      mostQuoted++;
      ok(band === TYPICAL_PRICE_RANGE.text, `${f} quotes the "most tools" band as ${band}, and TYPICAL_PRICE_RANGE is ${TYPICAL_PRICE_RANGE.text}`);
    }
  }
  ok(mostQuoted >= 5, `${mostQuoted} markdown surfaces quote the "most tools" band - if this hits zero the check above is vacuous`);
  // Decide's per-decision price in markdown is the depth prices' own range
  // (src/decide/config.js): the README once quoted a floor no depth is sold at.
  {
    const { DEFAULTS: DECIDE } = await import("../src/decide/config.js");
    const prices = Object.values(DECIDE.prices);
    const want = `$${minOf(prices)} to $${maxOf(prices)}`;
    const PER_DECISION = /\bfrom (\$[0-9.]+(?: to \$[0-9.]+)?) per decision\b/g;
    ok([..."prompt), from $0.005 per decision over x402".matchAll(PER_DECISION)].map((m) => m[1]).join() === "$0.005", "control: a typed per-decision floor is read");
    let quoted = 0;
    for (const f of files.filter((x) => x.endsWith(".md"))) {
      const text = (() => { try { return rf(join(root, f), "utf8"); } catch { return ""; } })();
      for (const m of text.matchAll(PER_DECISION)) { quoted++; ok(m[1] === want, `${f} quotes Decide at ${m[1]} per decision, and the depth prices run ${want}`); }
    }
    ok(quoted >= 1, `${quoted} markdown surface(s) quote Decide's per-decision price`);
  }
  // Control first: the sweep must report a planted figure through this path.
  const scan = (entries) => {
    const hits = [];
    for (const [rel, text] of entries) {
      if (rel === "scripts/test-price-prose.js") continue;
      for (const [lit, why] of RETIRED) if (text?.includes(lit)) hits.push(`${rel} quotes "${lit}" (${why})`);
    }
    return hits;
  };
  ok(scan([["<control>", "multi-tool skill packs run up to $1.50 per call"]]).length === 1,
     "control: a retired figure is reported through this exact code path");
  const stale = scan(files.map((f) => [f, (() => { try { return rf(join(root, f), "utf8"); } catch { return null; } })()]));
  ok(stale.length === 0, `no surface quotes a retired price${stale.length ? ` - ${stale.join(" | ")}` : ""}`);
}

// --- skill-pack prose quotes only the pack's own derived price --------------
// A pack's useCase and tagline are served on /skills, in the MCP prompt list
// and in the catalog JSON. PACK_PRICES is generated from the catalog and CI
// recomputes it, so a pack price typed into a sentence beside it drifts the
// moment a member tool is repriced. Every price-shaped dollar figure in pack
// prose must equal the pack's own PACK_PRICES entry; a parts total or any
// other figure has no derived source here and is refused.
{
  const { SKILL_PACKS, PACK_PRICES } = await import("../src/skills.js");
  const PRICE = /\$(\d+(?:\.\d+)?)\b(?![kKmM]\b)/g; // "$0.065" yes, "$300k" no
  const FIELDS = ["title", "tagline", "useCase", "description"];
  const scan = (packs) => {
    const bad = [];
    for (const p of packs) for (const f of FIELDS) {
      for (const m of String(p[f] || "").matchAll(PRICE)) {
        const want = PACK_PRICES[p.slug];
        if (!(Number.isFinite(want) && Math.abs(Number(m[1]) - want) < 1e-9)) bad.push(`${p.slug}.${f} quotes $${m[1]} (pack price ${want === undefined ? "unknown" : `$${want}`})`);
      }
    }
    return bad;
  };
  ok(scan([{ slug: "macro-dashboard", useCase: "the 14 tools cost $0.143 a cycle; this bundle is $0.10" }]).length === 2, "control: two typed figures in a pack useCase are both reported");
  ok(scan([{ slug: "macro-dashboard", useCase: `this pack is $${PACK_PRICES["macro-dashboard"]}` }]).length === 0, "control: the pack's own derived price passes");
  const quoted = SKILL_PACKS.flatMap((p) => FIELDS.flatMap((f) => [...String(p[f] || "").matchAll(PRICE)].map(() => p.slug)));
  ok(quoted.length >= 1, `pack prose quotes ${quoted.length} price(s) - if this hits zero the check below is vacuous`);
  const bad = scan(SKILL_PACKS);
  ok(bad.length === 0, `every dollar figure in pack prose is that pack's derived price${bad.length ? ` - ${bad.join(" | ")}` : ""}`);
}
// A pack's prompt, workflow and page copy hold example amounts too (a loan of
// $300,000, a $100k threshold), so there the rule reads the price-shaped ones:
// a figure under one dollar, and any figure in a sentence that states a
// budget. Each must equal the pack's own PACK_PRICES entry; a budget under
// the price would have the agent following the prompt decline the payment.
// A member tool's price is not typed here (its tool page carries it).
{
  const { ALL_SKILL_PACKS, PACK_PRICES, packPageCopy } = await import("../src/skills.js");
  const FIGURE = /\$(\d[\d,]*(?:\.\d+)?)(?![\d,.]*\d)(?![kKmM]\b)/g;
  const texts = (p) => {
    const out = [["claudePrompt", p.claudePrompt], ...(p.workflow || []).map((w, i) => [`workflow[${i}]`, w])];
    if (p.toolSlugs && !p.control) for (const stock of [true, false]) { const c = packPageCopy(p, { stock }); out.push(["page lead", c.lead], ["page use", c.use], ...(c.steps || []).map((w, i) => [`page step ${i + 1}`, w])); }
    return out.filter(([, t]) => t);
  };
  const scan = (packs) => {
    const bad = new Set();
    for (const p of packs) for (const [field, text] of texts(p)) for (const sentence of String(text).split(/(?<=[.!?;])\s+/)) {
      const budget = /\bbudget\b/i.test(sentence);
      for (const m of sentence.matchAll(FIGURE)) {
        const n = Number(m[1].replace(/,/g, ""));
        if (!(budget || n < 1)) continue;
        const want = PACK_PRICES[p.slug];
        if (!(Number.isFinite(want) && Math.abs(n - want) < 1e-9)) bad.add(`${p.slug}.${field} quotes $${m[1]} (pack price ${want === undefined ? "unknown" : `$${want}`})`);
      }
    }
    return [...bad];
  };
  const fake = (claudePrompt, workflow = []) => [{ slug: "macro-dashboard", control: true, claudePrompt, workflow }];
  const own = PACK_PRICES["macro-dashboard"];
  ok(scan(fake("Return the snapshot. Budget ~$0.01 paid.")).length === 1 && scan(fake("Return it. Budget ≤ $5 even paid.")).length === 1, "control: a typed budget in a pack prompt that is not the pack price is reported");
  ok(scan(fake("Done.", ["Cost: extract is wallet-only ($0.005); the rest is free."])).length === 1, "control: a typed tool price in a pack workflow is reported");
  ok(scan(fake(`Budget: $${own} for the one pack call. Compare $300,000 at 6.5% with a $100k floor; expect $1896/mo.`)).length === 0, "control: the pack's own price and example amounts pass");
  const budgets = ALL_SKILL_PACKS.filter((p) => /\bbudget\b[^.;]*\$\d/i.test(p.claudePrompt || "")).length;
  ok(budgets >= 10, `pack prompts state ${budgets} budgets - if this hits zero the check below is vacuous`);
  const bad = scan(ALL_SKILL_PACKS);
  ok(bad.length === 0, `every budget and sub-dollar figure in a pack's prompt, workflow and page copy is that pack's derived price${bad.length ? ` (${bad.length}) - ${bad.join(" | ")}` : ""}`);
  const { readFileSync: read } = await import("node:fs");
  const src = read(new URL("../src/skills.js", import.meta.url), "utf8");
  ok(!/[Bb]udget:? [≤~]? ?\$\d/.test(src), "no pack prompt types its budget: each reads PACK_PRICES");
}

// --- the media tiers in llms-full.txt and the "most tools" band -------------
// The image and video paragraph typed five prices beside their routes; they
// read the catalog now, rendered here against odd prices a typed figure
// cannot match by chance. The "most tools" per-call band is one named
// constant (src/typical-price-range.js) that /llms.txt, the quickstart guide,
// the FAQ and the connector's instructions and payment.info all read;
// test-docs-truth measures it against the served catalog.
{
  const { llmsFullTxt } = await import("../src/seo.js");
  const { TYPICAL_PRICE_RANGE, typicalPriceShare } = await import("../src/typical-price-range.js");
  const { readFileSync } = await import("node:fs");
  const odd = {
    "POST /v1/images/fast": { slug: "v1-images-fast", price: "$0.023", category: "llm" },
    "POST /v1/images/pro": { slug: "v1-images-pro", price: "$0.057", category: "llm" },
    "POST /v1/images/generations": { slug: "v1-images", price: "$0.089", category: "llm" },
    "POST /v1/images/edits": { slug: "v1-images-edit", price: "$0.021", category: "llm" },
    "POST /v1/videos/generations": { slug: "v1-videos", price: "$0.207", category: "llm" },
  };
  const llms = llmsFullTxt("https://agent402.tools", odd);
  // The video route is quoted per request from its list price (its length and sound), so it reads "from".
  for (const [route, def] of Object.entries(odd)) { const from = def.slug === "v1-videos" ? "from " : ""; ok(llms.includes(`\`${route}\` (${from}${def.price},`), `llms-full.txt states the catalog price beside ${route} (${from}${def.price})`); }
  ok(!/\$0\.08, flagship|\$0\.20, one silent/.test(llms), "the typed media prices cannot come back");
  ok(/^\$\d/.test(TYPICAL_PRICE_RANGE.text) && TYPICAL_PRICE_RANGE.text === `$${TYPICAL_PRICE_RANGE.minUsd} to $${TYPICAL_PRICE_RANGE.maxUsd}`, `the band's text is its bounds (${TYPICAL_PRICE_RANGE.text})`);
  ok(typicalPriceShare(["$0.001", "$0.004", "$0.02", "$0.50", "quoted", 0.3]) === 0.6, "control: the share counts priced tools inside the band and skips a quoted price");
  ok(llms.includes(`most tools ${TYPICAL_PRICE_RANGE.text}`), "llms.txt quotes the band from the constant");
  for (const f of ["src/seo.js", "src/guides.js", "src/pages.js", "src/mcp-http.js"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    ok(/TYPICAL_PRICE_RANGE\.text/.test(src) && !/\$0\.001[–-]\$0\.02|\$0\.001 to \$0\.02/.test(src), `${f} reads the band from the constant and types no range`);
  }
  // The connector states the band twice, in its instructions (paidAccess) and
  // on payment.info (prices); both sites read the constant.
  const mcpSrc = readFileSync(new URL("../src/mcp-http.js", import.meta.url), "utf8");
  ok((mcpSrc.match(/most tools \$\{TYPICAL_PRICE_RANGE\.text\} per call/g) || []).length === 2, "the connector's instructions and payment.info both read the band from the constant");
}

// --- the route-execute tier ladder, wherever a surface types it -------------
// README.md, the wiki, the docs and package READMEs and the stdio package's
// tool description each type the ladder (a tier's price beside its name, its
// route or its cap). Markdown cannot derive, and no guard read these: a tier
// repriced in src/tools/route-execute.js left every one of them stale with
// every suite green. Each typed tier price, and each cap typed beside one,
// must equal the catalog definition's (the same definition the server lists).
{
  const { EXEC_TIERS, buildRouteExecuteTool } = await import("../src/tools/route-execute.js");
  const { readFileSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const root = new URL("..", import.meta.url);
  const defs = EXEC_TIERS.map((tier) => buildRouteExecuteTool({ getCatalog: () => ({}), tier }));
  // "execute", "execute-plus", ...: the last segment of the tier's route.
  const byName = new Map(defs.map((d) => [d.route.split("/").pop(), { price: Number(String(d.price).slice(1)), cap: Number(d.underlyingMaxUsd), route: d.route }]));
  const byPrice = new Map([...byName].map(([name, t]) => [t.price, { name, ...t }]));
  ok(defs.length >= 5 && [...byName.values()].every((t) => t.price > 0 && t.cap > 0 && t.price > t.cap) && byPrice.size === byName.size, `the catalog defines ${defs.length} route-execute tiers, each with a price above its cap`);

  const NAME = "(execute(?:-(?:plus|mid|max|pro))?)";
  const USD = "\\$(\\d+(?:\\.\\d+)?)";
  const NAMED = [
    // `POST /api/route/execute-mid` ($0.12)   `execute-mid` $0.12   `POST /api/route/execute-mid` | $0.12
    [new RegExp("(?:/api/route/|`)" + NAME + "`\\s*(?:\\(|\\|\\s*)?" + USD, "g"), (m) => ({ tier: m[1], price: m[2] })],
    // | ≤ $0.10 | $0.12 | `POST /api/route/execute-mid` |
    [new RegExp("≤\\s*" + USD + "\\s*\\|\\s*" + USD + "\\s*\\|\\s*`POST /api/route/" + NAME + "`", "g"), (m) => ({ tier: m[3], cap: m[1], price: m[2] })],
    // `POST /api/route/execute-mid` | $0.12 | ≤ $0.10
    [new RegExp("/api/route/" + NAME + "`\\s*\\|\\s*" + USD + "\\s*\\|\\s*≤\\s*" + USD, "g"), (m) => ({ tier: m[1], price: m[2], cap: m[3] })],
    // `POST /api/route/execute-mid` ($0.12) | ...: underlying tools priced up to $0.10
    [new RegExp("/api/route/" + NAME + "` \\(" + USD + "\\) \\|[^|\\n]*?underlying tools priced up to " + USD, "g"), (m) => ({ tier: m[1], price: m[2], cap: m[3] })],
    // the routing tiers top out at $3.30 (`route-execute-pro`)
    [new RegExp(USD + " \\(`route-" + NAME + "`\\)", "g"), (m) => ({ tier: m[2], price: m[1] })],
  ];
  // "the $0.12 tier", "the $0.01 fee tier": a tier named by its price, with its cap before it
  // ("≤ 0.10` → ", "up to 0.10 ", "Default 0.005 (") or after it ("(seller up to $0.50)").
  const BY_PRICE = new RegExp("the " + USD + "(?: fee)? tier(?: \\((?:underlying|seller) up to " + USD + "\\))?", "g");
  const CAP_BEFORE = /(?:≤|up to|Default)\s*(\d+(?:\.\d+)?)`?[^$\d]{0,20}$/;
  /** Every tier figure a text types: { quotes, wrong[] }. */
  const tierProse = (text) => {
    let quotes = 0;
    const wrong = [];
    const names = new Set();
    for (const [re, read] of NAMED) for (const m of text.matchAll(re)) {
      const q = read(m), want = byName.get(q.tier);
      quotes++; names.add(q.tier);
      if (Number(q.price) !== want.price) wrong.push(`${q.tier} is typed at $${q.price}, the catalog lists ${want.route} at $${want.price}`);
      if (q.cap !== undefined && Number(q.cap) !== want.cap) wrong.push(`${q.tier} is typed with a cap of $${q.cap}, the catalog's is $${want.cap}`);
    }
    for (const m of text.matchAll(BY_PRICE)) {
      quotes++;
      const want = byPrice.get(Number(m[1]));
      if (!want) { wrong.push(`"${m[0]}" names a tier price the catalog does not list (${[...byPrice.keys()].map((n) => `$${n}`).join(", ")})`); continue; }
      names.add(want.name);
      const before = CAP_BEFORE.exec(text.slice(Math.max(0, m.index - 48), m.index));
      for (const cap of [m[2], before?.[1]]) if (cap !== undefined && Number(cap) !== want.cap) wrong.push(`"${m[0]}" is typed beside a cap of ${cap}, the catalog's cap for the $${want.price} tier is ${want.cap}`);
    }
    return { quotes, wrong: [...new Set(wrong)], names };
  };
  // Controls: each typed form is read, a wrong figure is reported, the right one passes.
  const mid = byName.get("execute-mid"), plus = byName.get("execute-plus");
  const fmt = (n) => (Number.isInteger(n * 100) ? n.toFixed(2) : String(n));
  const right = [
    `\`POST /api/route/execute\` ($${fmt(byName.get("execute").price)}; \`execute-plus\` $${fmt(plus.price)}, \`execute-mid\` $${fmt(mid.price)})`,
    `| ≤ $${fmt(mid.cap)} | $${fmt(mid.price)} | \`POST /api/route/execute-mid\` |`,
    `| \`POST /api/route/execute-mid\` | $${fmt(mid.price)} | ≤ $${fmt(mid.cap)} |`,
    `| \`POST /api/route/execute-mid\` ($${fmt(mid.price)}) | Same contract: underlying tools priced up to $${fmt(mid.cap)}. |`,
    `above ${fmt(plus.cap)} and up to ${fmt(mid.cap)} the $${fmt(mid.price)} tier; above ${fmt(mid.cap)} the $${fmt(byName.get("execute-max").price)} tier (seller up to $${fmt(byName.get("execute-max").cap)})`,
  ];
  for (const line of right) { const r = tierProse(line); ok(r.quotes >= 1 && r.wrong.length === 0, `control: the catalog's own figures pass (${line.slice(0, 60)}...)${r.wrong.length ? ` - ${r.wrong.join(" | ")}` : ""}`); }
  const off = fmt(mid.price + 0.01), offCap = fmt(mid.cap + 0.01);
  const wrongLines = [
    `\`execute-mid\` $${off}`, `\`POST /api/route/execute-mid\` ($${off})`, `| ≤ $${fmt(mid.cap)} | $${off} | \`POST /api/route/execute-mid\` |`, `| ≤ $${offCap} | $${fmt(mid.price)} | \`POST /api/route/execute-mid\` |`,
    `| \`POST /api/route/execute-mid\` | $${off} | ≤ $${fmt(mid.cap)} |`, `up to ${fmt(mid.cap)} the $${off} tier`, `top out at $${off} (\`route-execute-mid\`)`, `up to ${offCap} the $${fmt(mid.price)} tier`, `the $${fmt(byName.get("execute-max").price)} tier (seller up to $${offCap})`,
  ];
  for (const line of wrongLines) ok(tierProse(line).wrong.length >= 1, `control: a wrong tier figure is reported (${line})`);

  // Every tracked markdown surface (release notes aside: they record the prices of their day) and the stdio package.
  const NOT_TIER_SURFACES = [/(^|\/)CHANGELOG(?:-archive)?\.md$/, /^CLAUDE\.md$/, /^\.claude\//, /^scripts\//];
  const surfaces = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0").filter((f) => f && (/\.md$/.test(f) || f === "mcp/index.js") && !NOT_TIER_SURFACES.some((re) => re.test(f)));
  let quotes = 0;
  const stale = [], seen = new Set(), quoting = [];
  for (const f of surfaces) {
    let text = "";
    try { text = readFileSync(new URL(f, root), "utf8"); } catch { continue; }
    const r = tierProse(text);
    quotes += r.quotes;
    if (r.quotes) quoting.push(f);
    for (const n of r.names) seen.add(n);
    for (const w of r.wrong) stale.push(`${f}: ${w}`);
  }
  // The README's index section, which typed the ladder, lives on wiki/x402-Index-and-Router.md.
  for (const f of ["wiki/LLM-Gateway.md", "wiki/x402-Index-and-Router.md", "wiki/MCP-Connector.md", "mcp/README.md", "docs/base-mcp-plugin.md", "mcp/index.js"]) ok(quoting.includes(f), `${f} types the tier ladder and is read`);
  ok(quotes >= 30 && [...byName.keys()].every((n) => seen.has(n)), `${quotes} typed tier figures on ${quoting.length} surfaces, every tier among them - if this drops the check below is vacuous`);
  ok(stale.length === 0, `every typed route-execute tier price and cap equals the catalog's${stale.length ? ` - ${stale.join(" | ")}` : ""}`);
}

console.log(`\n${pass} passed, 0 failed`);

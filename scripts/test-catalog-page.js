// Offline unit tests for the /tools catalog page renderer (Aug 2026 revamp).
// Fixture catalog — no server, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ledgerCatalogPage } from "../src/ledger-catalog.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { CATEGORIES } from "../src/pages.js";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// The search-filter script lives in assets/js/catalog-search.js (external
// file, CSP hardening, 2026-08-16) — was inline in the page's own <script>
// block before that.
const catalogSearchScript = readFileSync(new URL("../assets/js/catalog-search.js", import.meta.url), "utf8");

// The free tier is an allowlist (src/free-tier.js, 2026-10-04): a slug is free
// only when listed there, so a fabricated slug now reads wallet-only. The free
// fixtures are real members of FREE_TIER_SLUGS; a real member of
// WALLET_ONLY_SLUGS is the guaranteed-paid one.
const [FREE_SLUG_A, FREE_SLUG_B, FREE_SLUG_C] = [...FREE_TIER_SLUGS];
const PAID_SLUG = [...WALLET_ONLY_SLUGS][0];
ok(typeof PAID_SLUG === "string" && PAID_SLUG.length > 0, "source: WALLET_ONLY_SLUGS has at least one real member to test against");

// "web" gets one free + one paid -> must render as the mixed "usdc + free"
// state, never a misleading pure "free" or "usdc". "text" gets two free ->
// pure "free". "memory" gets one paid -> pure "usdc". Reusing PAID_SLUG
// across two catalog entries is harmless here — isComputePayable() only
// ever reads the slug, never anything route-specific.
const catalog = {
  "GET /web-free": { slug: FREE_SLUG_A, category: "web", price: "$0.01", name: "web free fixture" },
  "GET /web-paid": { slug: PAID_SLUG, category: "web", price: "$0.01", name: "web paid fixture" },
  "GET /text-free-1": { slug: FREE_SLUG_B, category: "text", price: "$0.01", name: "text free fixture 1" },
  "GET /text-free-2": { slug: FREE_SLUG_C, category: "text", price: "$0.01", name: "text free fixture 2" },
  "GET /memory-paid": { slug: PAID_SLUG, category: "memory", price: "$0.01", name: "memory paid fixture" },
};

const skillPacks = [{ slug: "demo-pack", title: "Demo pack", tagline: "fixture" }];

const html = ledgerCatalogPage("https://agent402.tools", catalog, skillPacks);

// --- tab strip --------------------------------------------------------
// The section tabs come from the shell (sectionTabs): the Tools section's own
// pages only, this page current; nothing outside the section (the old strip
// linked Pricing and Integrations, which have no tabs: a loop).
{
  const strip = (html.match(/<nav class="ml-tabs" aria-label="Tools pages">[\s\S]*?<\/nav>/) || [""])[0];
  const hrefs = [...strip.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  ok(strip && /<a href="\/tools" aria-current="page">Agent402 tools<\/a>/.test(strip) && hrefs.includes("/skills") && hrefs.includes("/playground"), `the Tools section tabs render with /tools current (${hrefs.join(", ")})`);
  ok(!hrefs.some((h) => ["/pricing", "/integrations", "/marketplace/tools"].includes(h)) && (html.match(/class="ml-tabs"/g) || []).length === 1, "the tabs never leave the section, and the page has one tab strip");
}

// --- category derivation: free / usdc / mixed, from real per-tool data -----
{
  const webStart = html.indexOf('data-cat="web"');
  const webEnd = html.indexOf("</tr>", webStart);
  const webRow = html.slice(webStart, webEnd);
  ok(webRow.includes("usdc + free"), "a category with one free + one paid tool renders the mixed 'usdc + free' state, not a misleading binary badge");

  const textStart = html.indexOf('data-cat="text"');
  const textEnd = html.indexOf("</tr>", textStart);
  const textRow = html.slice(textStart, textEnd);
  ok(/>free</.test(textRow) && !textRow.includes("usdc"), "a category with only free tools renders pure 'free'");

  const memStart = html.indexOf('data-cat="memory"');
  const memEnd = html.indexOf("</tr>", memStart);
  const memRow = html.slice(memStart, memEnd);
  ok(/>usdc</.test(memRow) && !memRow.includes("free<"), "a category with only paid tools renders pure 'usdc'");
}
ok(html.includes("does not sum to"), "the legend discloses that a tool can appear in more than one category");
ok(html.includes("mixes both"), "the legend explains the mixed state, not just the two pure states");
{
  // While credits are on sale, card comes first on the page and in the column.
  const sold = ledgerCatalogPage("https://agent402.tools", catalog, skillPacks, {}, { cards: true, cardCredits: true });
  const text = sold.slice(sold.indexOf("<h1")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  ok(/>card \+ free</.test(sold) && />card</.test(sold) && !/usdc \+ free|>usdc</.test(sold), "with credits on sale the pays-with column says card, never usdc");
  ok(/href="\/credits"/.test(sold.slice(sold.indexOf("<h1"), sold.indexOf('id="cat-search"'))) && text.indexOf("by card") > 0 && text.indexOf("by card") < text.search(/wallet|x402|USDC/i), "and the first words on paying are by card, linked to the packs");
  ok(!/by card/.test(html.slice(html.indexOf("<h1"), html.indexOf('id="cat-search"'))) && !/>card/.test(html.slice(html.indexOf('id="cat-body"'))), "while they are not, the page does not offer card");
}

// --- category blurbs are the real CATEGORIES text, not a paraphrase -------
ok(html.includes(CATEGORIES.web.blurb.replace(/&/g, "&amp;")), "category blurb is the real, authoritative src/pages.js CATEGORIES text, not a shortened paraphrase");

// --- live client-side search filter (kept from the current page; the design
// mockup's redirect-to-/api/find-on-submit would dump raw JSON at a human
// visitor, so the working in-place filter is kept instead) -----------------
ok(html.includes('id="cat-search"') && html.includes('<script src="/js/catalog-search.js"></script>') && catalogSearchScript.includes("addEventListener('input'"), "live search filter script is present and wired to the input event, not a form submit");
ok(!html.includes("onSubmit"), "no form-submit-to-raw-JSON handler ships (the design mockup's behavior, deliberately not ported)");

// --- structured data --------------------------------------------------------
ok(html.includes('"@type":"CollectionPage"'), "CollectionPage JSON-LD present");
ok(html.includes('"@type":"ItemList"'), "ItemList JSON-LD present, one entry per category");
ok(html.includes('"@type":"BreadcrumbList"'), "BreadcrumbList JSON-LD present");

// --- copy hygiene -----------------------------------------------------------
ok(!html.includes("—"), "no em dashes anywhere in the page copy");


// --- claims read from their sources -----------------------------------------
{
  const { powCostPhrase } = await import("../src/pow.js");
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  ok(text.includes(powCostPhrase()) && !/85,000|a tenth of a second/.test(text), "the free-tier cost is the shared proof-of-work phrase, not a typed hash count");
  ok(/\$ ?0\.01\s*lowest price/i.test(text) && !/\$ ?0\.001\s*lowest price/i.test(text), "the lowest price is the catalog's cheapest price");
  ok(!/Around \d/.test(text), "an exact derived count is not hedged with 'Around'");
  ok(!/connector picks the tool, solves the proof-of-work or signs the payment/.test(text) && /agent402-mcp with a wallet key/.test(text), "the hosted connector is not said to sign payments; the wallet path is named");
  ok(!/curl -i https:\/\/agent402\.tools\/api\/search \\\s+-d/.test(html), "the 402 snippet calls the search route with GET, its catalog method");
}

// --- the tool search reads weakMatches (run for real in jsdom) ---------------
// /api/find marks every row weak when its top row may not do the task (word
// matches only). The page labels the rows closest matches and never claims no
// tool does it; with an indexed seller that does it (routeAcross), it links
// the seller search after the rows.
{
  const { JSDOM } = await import("jsdom");
  const run = async (answer) => {
    const dom = new JSDOM(html.replace('<script src="/js/catalog-search.js"></script>', ""), { runScripts: "outside-only", url: "https://agent402.tools/tools" });
    dom.window.fetch = async () => ({ ok: true, json: async () => answer });
    dom.window.eval(catalogSearchScript);
    const s = dom.window.document.getElementById("cat-search");
    s.value = "book a flight";
    s.dispatchEvent(new dom.window.Event("input"));
    await new Promise((r) => setTimeout(r, 400));
    return dom.window.document.getElementById("cat-results");
  };
  const row = { slug: "orderbook", name: "Order book", route: "POST /api/orderbook", description: "Order book depth", price: "$0.01" };
  const strong = await run({ results: [row], packs: [] });
  ok(strong.style.display === "block" && strong.querySelector('a[href="/tools/orderbook"]'), "control: a strong answer lists its tool rows");
  const weak = await run({ results: [{ ...row, weak: true }], packs: [], weakMatches: true, routeAcross: "https://agent402.tools/api/route?q=book%20a%20flight&include=external" });
  ok(weak.style.display === "block" && weak.querySelector('a[href="/tools/orderbook"]') && /closest matches for "book a flight"/.test(weak.textContent) && !/tools matching/.test(weak.textContent), `weakMatches: the rows are listed under a closest-matches label ("${weak.textContent}")`);
  ok(!/no tool/i.test(weak.textContent), "weakMatches alone never claims that no tool does the task");
  ok(/tools matching "book a flight"/.test(strong.textContent) && !/closest matches/.test(strong.textContent), "control: a strong answer keeps the matching label");
  ok(weak.querySelector('a[href="/marketplace/tools?q=book%20a%20flight"]'), "weakMatches with routeAcross: links the indexed sellers' search for the same words");
  const miss = await run({ results: [{ ...row, weak: true }], packs: [], weakMatches: true });
  ok(miss.querySelector('a[href="/tools/orderbook"]') && !miss.querySelector('a[href^="/marketplace/"]'), "weakMatches with no seller: the closest rows and no seller link");
  ok(!strong.querySelector('a[href^="/marketplace/"]'), "control: a strong answer carries no seller link");
}

// --- filters: Free / Paid / Works on phone, derived from the predicates ------
{
  const { isPhoneReady, takesFileBytes, PHONE_READY_DEFINITION } = await import("../src/phone-ready.js");
  const { parseToolFilter, toolFilterSets } = await import("../src/ledger-catalog.js");
  const free = [...FREE_TIER_SLUGS].filter((x) => !WALLET_ONLY_SLUGS.has(x));
  const fx = {
    "POST /a": { slug: free[0], category: "text", price: "$0.001", name: "Text tool", discovery: { inputSchema: { properties: { text: { type: "string", description: "Text" } }, required: ["text"] } } },
    "POST /b": { slug: free[1], category: "text", price: "$0.001", name: "Image tool", discovery: { inputSchema: { properties: { image: { type: "string", description: "base64-encoded PNG" } }, required: ["image"] } } },
    "POST /c": { slug: free[2], category: "text", price: "$0.001", name: "Bytes out", mimeType: "image/png", discovery: { inputSchema: { properties: { text: { type: "string" } }, required: ["text"] } } },
    "POST /d": { slug: free[3], category: "text", price: "$0.001", name: "Optional bytes", discovery: { inputSchema: { properties: { input: { type: "string" }, inputFormat: { type: "string", description: "base64 or hex" } }, required: ["input"] } } },
    "POST /e": { slug: PAID_SLUG, category: "web", price: "$0.01", name: "Paid tool", discovery: { inputSchema: { properties: { q: { type: "string" } }, required: ["q"] } } },
  };
  const page = (q) => ledgerCatalogPage("https://agent402.tools", fx, skillPacks, q, { cardCredits: false });
  const tools = Object.values(fx);
  ok(isPhoneReady(fx["POST /a"]) && isPhoneReady(fx["POST /d"]), "works on phone: a free tool with text in and text out (an optional base64 field does not count)");
  ok(takesFileBytes(fx["POST /b"]) && !isPhoneReady(fx["POST /b"]), "works on phone: a free tool whose required input is base64 file bytes is not");
  ok(!isPhoneReady(fx["POST /c"]), "works on phone: a free tool that answers raw bytes is not");
  ok(!isPhoneReady(fx["POST /e"], { cardCredits: false }), "works on phone, no card path: a paid tool is not (the hosted connector runs it only with a wallet)");
  // While the connector signs in to card credits, a paid tool the credits
  // gate pays works on a phone; the two classes it refuses do not.
  const { creditsPayOnConnector, phoneReadyDefinition, PHONE_READY_CARD_DEFINITION } = await import("../src/phone-ready.js");
  ok(isPhoneReady(fx["POST /e"], { cardCredits: true }) && creditsPayOnConnector(fx["POST /e"]), "works on phone, card path on: a paid text tool the credits gate pays is");
  ok(!isPhoneReady({ ...fx["POST /e"], slug: "memory-write", category: "memory" }, { cardCredits: true }), "works on phone, card path on: a wallet-identity-bound tool is not (credits are refused there)");
  ok(!isPhoneReady({ ...fx["POST /e"], slug: "x-seller", paysThirdPartySeller: true }, { cardCredits: true }), "works on phone, card path on: a tool that buys from an outside seller is not (credits are refused there)");
  ok(isPhoneReady({ ...fx["POST /e"], asyncProfile: { slow: true, maxSeconds: 600 } }, { cardCredits: true }), "works on phone, card path on: a long paid tool is (the credits connector answers with a link to its result)");
  ok(!isPhoneReady({ ...fx["POST /b"], slug: PAID_SLUG }, { cardCredits: true }) && !isPhoneReady({ ...fx["POST /c"], slug: PAID_SLUG }, { cardCredits: true }), "works on phone, card path on: a paid tool that takes or answers file bytes still is not");
  ok(phoneReadyDefinition({ cardCredits: false }) === PHONE_READY_DEFINITION && phoneReadyDefinition({ cardCredits: true }) === PHONE_READY_CARD_DEFINITION && /prepaid credits/.test(PHONE_READY_CARD_DEFINITION) && !/card/.test(PHONE_READY_DEFINITION), "the definition the page prints follows the card path");
  const cardPage = ledgerCatalogPage("https://agent402.tools", fx, skillPacks, { pay: "paid", phone: "1" }, { cardCredits: true });
  const cardShown = [...cardPage.matchAll(/<li class="tl-row"([^>]*)>/g)].filter((m) => !/ hidden/.test(m[1]));
  ok(cardShown.length === 1 && /data-pay="paid" data-phone="1"/.test(cardShown[0][1]) && cardPage.includes(PHONE_READY_CARD_DEFINITION) && cardPage.includes(">1 tool<"), "?pay=paid&phone=1 with the card path on: the server renders the paid phone tool and the card definition");
  const sets = toolFilterSets(tools.map((t) => ({ ...t })), { cardCredits: false });
  ok(sets.free.length === 4 && sets.paid.length === 1 && sets.phone.length === 2, `filter sets: ${sets.free.length} free, ${sets.paid.length} paid, ${sets.phone.length} phone`);
  const all = page({});
  const n = (h, v) => Number((h.match(new RegExp(`value="${v}"[^>]*><span>[^<]+</span><span class="tl-n">([0-9,]+)<`)) || [])[1]);
  ok(n(all, "all") === 5 && n(all, "free") === 4 && n(all, "paid") === 1 && n(all, "1") === 2, "the page's filter counts are the derived sets");
  ok(/<div id="tl-results" hidden>/.test(all) && all.includes(PHONE_READY_DEFINITION), "no filter chosen: the list waits, and the page states what Works on phone means");
  const both = page({ pay: "free", phone: "1" });
  const shown = [...both.matchAll(/<li class="tl-row"([^>]*)>/g)].filter((m) => !/ hidden/.test(m[1]));
  ok(/<div id="tl-results">/.test(both) && shown.length === 2 && shown.every((m) => /data-pay="free" data-phone="1"/.test(m[1])) && both.includes(">2 tools<"), "?pay=free&phone=1: the server renders the two phone tools, no script needed");
  ok(page({ pay: "paid", phone: "1" }).includes("No tool matches these filters."), "?pay=paid&phone=1: says no tool matches");
  ok(JSON.stringify(parseToolFilter({ pay: "<script>", phone: "yes" })) === '{"pay":"all","phone":false}' && JSON.stringify(parseToolFilter({ pay: ["free"], phone: ["1"] })) === '{"pay":"all","phone":false}' && !page({ pay: "<x>" }).includes("<x>"), "a filter value other than free, paid or 1 is ignored and never echoed");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

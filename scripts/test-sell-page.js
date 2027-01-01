// Offline unit tests for the /sell hub renderer (Aug 2026 revamp). No
// server, no network — sellPage() takes no live-data args any more (the
// new design surfaces no free aggregate numbers on this page at all, only
// static "what it costs you" copy and a lane-level teaser for the paid
// /api/bestsellers + /api/demand-radar reads).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { sellPage, catalogPriceOf } from "../src/sell.js";
import { SERP_TITLE_MAX } from "../src/seo-meta.js";
import { X402_TOOLS } from "../src/tools/x402-kit.js";
import { buildSellerPayabilityTool } from "../src/tools/seller-payability-kit.js";
import { routingProofSentence } from "../src/routing-proof.js";
import { decodeEntities, stripScripts, stripTags } from "./lib/html-text.js";
import { pageCtaHrefs, inPageHtml } from "./lib/page-ctas.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// The real tool definitions the server's CATALOG holds for the paid seller
// reads this page quotes, so every price on the page is the catalog's.
const CATALOG = Object.fromEntries([...X402_TOOLS, buildSellerPayabilityTool({})].map((d) => [d.route, d]));
const html = sellPage("https://agent402.tools", CATALOG);
const text = decodeEntities(stripTags(html)).replace(/\s+/g, " ");

// --- hero ---------------------------------------------------------------
// 2026-11 trim: a plain H1 and one-sentence opening replaced the slogan, and
// each call to action appears once (the hero's register and tollbooth buttons).
ok(/<h1[^>]*>Sell your API to AI agents<\/h1>/.test(html) && !/Agents are buying/.test(html), "hero H1 says what the page is for, no slogan");
{
  const title = decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
  ok(title.length > 0 && title.length <= SERP_TITLE_MAX, `the page title fits a search result line (${title.length} of ${SERP_TITLE_MAX}): "${title}"`);
}
{
  const ctaHrefs = pageCtaHrefs(html);
  ok(ctaHrefs.length > 0 && new Set(ctaHrefs).size === ctaHrefs.length, `one call to action per target (${ctaHrefs.join(", ")})`);
  ok((inPageHtml(html).match(/class="btn btn-primary"/g) || []).length === 1 && ctaHrefs.includes("#register"), "one primary CTA in the page, to the register form");
}
ok(html.includes("WHAT IT COSTS YOU"), "cost table header renders");
ok(html.includes(">$0<") && html.includes(">0%<"), "cost table shows $0 listing fee and 0% deducted");
ok(html.includes("cut of your sales") && html.includes("optional, paid"), "cost table says no cut of sales and that the seller tools are optional paid reads");
ok(!/buyer side only|Buyer side, and only there/i.test(html), "no claim that we earn on the buyer side only (the seller reads on this page are paid)");

// --- commercial sensitivity: demand figures are the paid reads, linked ---
// The lane teaser moved out in the 2026-11 trim: the seller tools table links
// each paid read (bestsellers, demand-radar, payability, audit) with its price.
ok(!/anywhere else|nobody else/i.test(text), "no unprovable claims about what third parties hold");
ok(!/spend most in|in order\./.test(text), "no spend ranking claim the static page cannot derive");
ok(html.includes('id="seller-tools"'), "the seller tools section renders");
for (const slug of ["bestsellers", "demand-radar", "seller-payability", "x402-audit"]) {
  const p = catalogPriceOf(CATALOG, slug);
  ok(p && text.includes(p), `${slug}'s catalog price (${p}) is the one the page quotes`);
}
{
  const { readFileSync: rf } = await import("node:fs");
  const src = rf(new URL("../src/sell.js", import.meta.url), "utf8");
  ok(!/\$0\.0\d+|\$0\.10\b|half a cent/.test(src), "src/sell.js types no tool price: every price is read from the catalog");
  const bare = sellPage("https://agent402.tools");
  ok(!/\$0\.00[1-9]|\$0\.10\b/.test(stripScripts(bare, "")), "rendered without a catalog, the page quotes no tool price rather than a stale one");
}
for (const slug of ["bestsellers", "demand-radar", "seller-payability", "x402-audit"]) ok(html.includes(`href="/tools/${slug}"`), `${slug} links to its tool page`);
// The one thing this page must never do: pair a tool slug with a purchase
// count. Every catalog price on this page is a flat UPSELL price ($0.005),
// never a per-tool sales/purchase figure — check no bare integer sits next
// to a known tool-shaped identifier outside the upsell links themselves.
ok(!/\b\d{1,3}(,\d{3})*\s*(purchases|sales|buyers)\b/i.test(html.replace(/\/tools\/(bestsellers|demand-radar)/g, "")),
  "no per-tool purchase/sales/buyer count rendered anywhere on the page");

// --- register form: same id/posture as market-page.js ---------------------
ok(html.includes('id="list-api"') && html.includes('id="reg-origin"') && html.includes('id="reg-go"') && html.includes('id="reg-out"'), "register form present with market-page.js's ids");
ok(html.includes('<script src="/js/reg-form.js">'), "register form's behavior is externalized (CSP hardening) — the page references the shared script, not an inline one");
// CSP hardening (2026-08-16) moved this handler to assets/js/reg-form.js -
// the textContent-only invariant now lives there, not in the page HTML.
ok(/<details class="sl-move"><summary>Moving hosts\?<\/summary>[\s\S]{0,300}id="reg-replaces"/.test(html) && /at most 5 registrations an hour from one IP address/.test(html), "the form takes the old host of a move, and the page states the hourly limit");
const regFormJs = readFileSync(new URL("../assets/js/reg-form.js", import.meta.url), "utf8");
ok(/payload\.replaces = oldEl\.value\.trim\(\)/.test(regFormJs) && /j\.succession\.note/.test(regFormJs), "the form sends the old host as replaces and shows what the move did");
{
  // The form itself, run on the answers a registration can give.
  const { runInNewContext } = await import("node:vm");
  const shown = async (answer) => {
    let submit; const el = (value = "") => ({ value, textContent: "", style: {}, dataset: {}, disabled: false, appendChild() {}, querySelector: () => el(), getAttribute: () => null, addEventListener: (_t, f) => { submit = f; } });
    const els = {}; const get = (id) => (els[id] ||= el("https://new.example"));
    runInNewContext(regFormJs, { document: { getElementById: get, createElement: () => el(), createTextNode: (t) => t, querySelector: () => null }, fetch: async () => ({ ok: true, status: 202, json: async () => answer, text: async () => JSON.stringify(answer) }), window: {}, location: {}, console, setTimeout });
    await submit({ preventDefault() {} }); await new Promise((r) => setTimeout(r, 5));
    return get("reg-out").textContent;
  };
  const pending = await shown({ listed: false, pending: true, origin: "https://new.example", status: "verifying" }), refused = await shown({ listed: false, error: "no manifest" }), queued = await shown({ listed: false, queued: true, pending: true });
  ok(pending === "Still reading this origin. Open its status page in a minute or two.", `a registration still being read says so (${pending})`);
  ok(refused === "Not listed: no manifest" && /^Waiting in line/.test(queued), `a refusal and a place in line keep their own text (${refused})`);
}
ok(regFormJs.includes("/api/index/register"), "the shared script posts to /api/index/register");
ok(regFormJs.includes("out.textContent") && !regFormJs.includes("innerHTML"), "register-result rendering is textContent-only, never innerHTML");

// --- how-we-earn / commitments --------------------------------------------
// The earn panel and the commitments table folded into one FAQ answer (#earn)
// plus the cost panel; the facts each pinned here are the commitments.
{
  const i = html.indexOf('id="earn"');
  const earn = i < 0 ? "" : html.slice(i, html.indexOf("</article>", i));
  ok(earn.length > 0, "the #earn answer renders (the cost panel links it)");
  ok(/Never from your sales/.test(earn) && /full advertised price/.test(earn) && /never changes your ranking/.test(earn) && /exclude ourselves from our own leaderboard/.test(earn), "#earn: no cut of sales, full price paid, opting out never changes ranking, self-exclusion from the leaderboard");
  ok(earn.includes("src/route-order.js") && earn.includes("src/ledger-leaderboard.js") && html.includes("github.com/MikeyPetrillo/Agent402"), "#earn links the ranking order and the leaderboard self-exclusion source");
  ok(html.includes(">you do<") && html.includes(">none<"), "cost panel: you hold your funds, no signup or review queue");
}

// --- rails ------------------------------------------------------------
{
  const { RAILS } = await import("../src/rails.js");
  ok(RAILS.every((r) => text.includes(r.name)), "the chains answer names every rail from RAILS");
  ok(text.includes("USDG on Robinhood Chain"), "Robinhood's asset is labelled USDG, not USDC");
}

// --- router promises match route-execute / dispatch-eligibility ----------
ok(!/same terms|does not care whose tool|routes matching buyer tasks to you|sends you work/i.test(text), "no claim that the router sends sellers work by default (it runs this catalog unless the buyer passes include:\"external\")");
ok((text.match(/include: "external"/g) || []).length >= 2, "the external opt-in is named where the router is described");
// The 2026-11 trim quotes the router's payment gate once, in step 04 (which
// the new-sellers section points back to), instead of three times on one page.
{
  const step04 = (html.match(/<span[^>]*>04<\/span>[\s\S]*?<\/li>/) || [""])[0];
  ok(decodeEntities(stripTags(step04)).replace(/\s+/g, " ").includes(routingProofSentence()), "routingProofSentence() (the router's payment gate) is quoted in step 04");
  const visibleText = decodeEntities(stripTags(stripScripts(html, ""))).replace(/\s+/g, " ");
  ok(visibleText.split(routingProofSentence()).length - 1 === 1, "...and only there in the visible page: the new-sellers section points back to step 04");
}
ok(text.includes("/api/index?seller=<your host>"), "the per-seller dispatch verdict is linked");
{
  ok(/Four places buyers find you; the router chooses among the sellers listed for the task\./.test(text) && !/then judged fit|in the order above/.test(text), "the buyers section says the router chooses among listed sellers and shows no ranking order");
}
ok(text.includes("Settled Base USDC volume shows on the leaderboard"), "the leaderboard claim is scoped to Base USDC (src/leaderboard.js)");
ok(!/Gas is sponsored by the facilitator on EVM chains/.test(text) && text.includes("x402 exact scheme on EVM chains"), "the gas claim is scoped to the x402 exact scheme");
ok(!/Coinbase/.test(text), "no third-party company name in the copy");
ok(!/never off the roster|on the next pass/.test(text), "listing and registration timing say what the crawler does");

// --- FAQ ----------------------------------------------------------------
ok(html.includes("What does it cost to list?"), "seller FAQ renders");
ok((html.match(/<article/g) || []).length >= 6, "at least six FAQ questions render, each an article");
// Short answers first: each answer is one click away, and the #earn answer the
// cost panel links is served open.
ok((html.match(/<article[^>]*><details class="sl-faq"( open)?><summary>/g) || []).length === (html.match(/<article/g) || []).length && /<article id="earn"[^>]*><details class="sl-faq" open>/.test(html), "each FAQ answer is a details under its question, and #earn is open");
{
  const visible = [...html.matchAll(/<article[^>]*><details[^>]*><summary><h3[^>]*>([^<]*)<\/h3>/g)].map((m) => decodeEntities(m[1]));
  const faqLd = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1])).find((n) => n["@type"] === "FAQPage");
  ok(faqLd && JSON.stringify(faqLd.mainEntity.map((q) => q.name)) === JSON.stringify(visible), "FAQPage JSON-LD lists exactly the visible questions, in order");
}

// --- JSON-LD --------------------------------------------------------------
ok(html.includes("application/ld+json") && html.includes('"@type":"Service"'), "Service JSON-LD present");
ok(html.includes('"@type":"HowTo"') && html.includes('"totalTime":"PT15M"'), "HowTo JSON-LD present");
ok(html.includes('"@type":"FAQPage"'), "FAQPage JSON-LD present");
ok(html.includes('"@type":"BreadcrumbList"'), "BreadcrumbList JSON-LD present");

// --- copy hygiene: no em dashes anywhere on the page -----------------------
ok(!html.includes("—"), "no em dashes anywhere in the page copy");

// --- new sellers: each verdict explained, the floor's figure never stated ---
{
  const { DISPATCH_REASONS } = await import("../src/dispatch-eligibility.js");
  const start = html.indexOf('id="new-sellers"');
  const sec = start < 0 ? "" : html.slice(html.indexOf(">", start) + 1, html.indexOf("</section>", start));
  ok(sec.length > 0, "the page carries a #new-sellers section");
  // Every refusal reason the router emits is listed (an eligible verdict is not).
  const NOT_REFUSALS = new Set(["eligible", "local_catalog", "settlement_checked_at_pay_time"]);
  for (const code of Object.keys(DISPATCH_REASONS).filter((c) => !NOT_REFUSALS.has(c))) {
    ok(sec.includes(`>${code}<`) && sec.includes(DISPATCH_REASONS[code].slice(0, 40).replace(/"/g, "&quot;").replace(/'/g, "&#39;")), `${code}: named with the router's own reason text`);
  }
  // The floor's figures are server config (SOR_MIN_SETTLED_TX / SOR_MIN_DISTINCT_PAYERS):
  // no bare number outside a price, a code name or an HTTP status may appear.
  const text = sec.replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ");
  const stray = (text.match(/(?<![$\w./-])\d+(?![\w.%-])/g) || []).filter((n) => n !== "402");
  ok(stray.length === 0, `no floor figure in the section (stray numbers: ${stray.join(", ") || "none"})`);
  ok(/seller-trust answer/.test(text) && !/private|don.t quote|not publish/i.test(text), "the section points to where a seller reads the exact gate and never claims the figure is hidden (it is readable server config and a seller-trust field)");
  const faq = FAQ_TEXT_OF(html);
  ok(/settlement floor/i.test(faq) && !/\b(50|3) (settle|payer|transaction)/i.test(faq), "the floor FAQ explains it without a figure");
}
// --- the router's chains are route-execute's, including SOR_EVM_CHAINS ----
// The page names every chain the router holds a spending wallet on. A fresh
// copy of the module, loaded with EVM chains listed, must name them under
// their display names (a static list or a slug-capitalizer would not).
{
  const prev = process.env.SOR_EVM_CHAINS;
  process.env.SOR_EVM_CHAINS = "polygon,robinhood";
  try {
    const { sellPage: freshSellPage } = await import("../src/sell.js?evm-chains");
    const t = decodeEntities(stripTags(freshSellPage("https://agent402.tools", CATALOG))).replace(/\s+/g, " ");
    const m = t.match(/it holds spending wallets for ([^.]+)\./);
    ok(m && /\bPolygon\b/.test(m[1]) && /\bRobinhood Chain\b/.test(m[1]) && /\bSolana\b/.test(m[1]), `the router sentence names the SOR_EVM_CHAINS chains by display name (got: ${m && m[1]})`);
    const base = text.match(/it holds spending wallets for ([^.]+)\./);
    ok(base && !/Polygon/.test(base[1]), `with no EVM chains listed, Polygon is not named (got: ${base && base[1]})`);
    // The router guide names the same legs, read at render time.
    const { guidePage } = await import("../src/guides.js");
    const g = decodeEntities(stripTags(guidePage("https://agent402.tools", "smart-order-router"))).replace(/\s+/g, " ");
    const legs = g.match(/the same holds for its (.+?) legs/);
    ok(legs && ["Solana", "Algorand", "Tempo", "Polygon", "Robinhood Chain"].every((n) => legs[1].includes(n)) && !/\{\{/.test(g), `the router guide names every router chain besides Base (got: ${legs && legs[1]})`);
  } finally {
    if (prev === undefined) delete process.env.SOR_EVM_CHAINS; else process.env.SOR_EVM_CHAINS = prev;
  }
}

// --- what the crawler reads: the page's example is one the crawler lists --
// A seller asked which manifest shape the index reads and whether one site can
// list another's endpoints. The page answers both, and its example manifest is
// parsed here, from the rendered HTML, by the crawler's own reader.
{
  const { normaliseManifestTools } = await import("../src/x402-index.js");
  const { MANIFEST_EXAMPLE_ORIGIN } = await import("../src/sell.js");
  ok(html.includes('id="manifest"') && text.includes("What the crawler reads"), "the page has a What the crawler reads section");
  {
    // One sentence and a link in view; the manifest rules and the example are optional detail.
    const sec = html.slice(html.indexOf('id="manifest"'), html.indexOf("</section>", html.indexOf('id="manifest"')));
    ok(/href="\/crawler"/.test(sec) && /<details class="sl-details"[^>]*>\s*<summary>Manifest format, with an example<\/summary>[\s\S]*Only routes on the origin you register are listed[\s\S]*data-name="an example manifest"[\s\S]*<\/details>/.test(sec), "the crawler section links /crawler and keeps the manifest rules and example one click away");
  }
  ok(text.includes("Only routes on the origin you register are listed. An entry that names another host is skipped, so one site cannot list another's endpoints."), "the page states the same-origin rule");
  ok(text.includes("register that host as its own seller"), "the page says a backend on another host registers as its own seller");
  ok(text.includes("/.well-known/x402") && text.includes("resources array") && text.includes("/openapi.json") && text.includes("/agents.json") && text.includes("/llms.txt"), "the page names the manifest path, its array and the fallback documents");
  const marker = 'data-name="an example manifest"';
  const at = html.indexOf(marker);
  const preOpen = at < 0 ? -1 : html.indexOf("<pre>", at);
  const preClose = preOpen < 0 ? -1 : html.indexOf("</pre>", preOpen);
  const shown = preClose < 0 ? "" : decodeEntities(html.slice(preOpen + "<pre>".length, preClose));
  let manifest = null;
  try { manifest = JSON.parse(shown); } catch { manifest = null; }
  ok(manifest && Array.isArray(manifest.resources), "the example manifest on the page is valid JSON with a resources array");
  const rows = manifest ? normaliseManifestTools(manifest, MANIFEST_EXAMPLE_ORIGIN) : [];
  const row = rows[0] || {};
  ok(rows.length === 1 && row.method === "POST" && row.route === "/v1/quote", `the crawler lists the example's one route (${rows.map((r) => `${r.method} ${r.route}`).join(", ")})`);
  ok(row.price === "$0.01" && Array.isArray(row.networks) && row.networks.length === 1 && row.networks[0] === "eip155:8453", `the crawler reads the example's price and chain (${row.price}, ${JSON.stringify(row.networks)})`);
  // The rule the page states, read off the same reader: the example moved to
  // another host lists nothing under the registered origin, and the same entry
  // in the discovery-listing `items` array lists the same route.
  if (manifest) {
    const elsewhere = JSON.parse(JSON.stringify(manifest));
    elsewhere.resources[0].resource = "https://backend.example.net/v1/quote";
    ok(normaliseManifestTools(elsewhere, MANIFEST_EXAMPLE_ORIGIN).length === 0, "an entry on another host is not listed under the registered origin");
    ok(normaliseManifestTools(elsewhere, "https://backend.example.net").length === 1, "the same entry is listed when its own host is the registered seller");
    const asItems = { x402Version: 2, items: manifest.resources };
    const itemRows = normaliseManifestTools(asItems, MANIFEST_EXAMPLE_ORIGIN);
    ok(itemRows.length === 1 && itemRows[0].route === "/v1/quote" && itemRows[0].price === "$0.01", "the items array is read the same way as resources");
    const noVersion = JSON.parse(JSON.stringify(manifest));
    delete noVersion.x402Version;
    ok(normaliseManifestTools(noVersion, MANIFEST_EXAMPLE_ORIGIN).length === 1, "x402Version is optional, as the page says");
  }
}

function FAQ_TEXT_OF(h) { const i = h.indexOf("What is the settlement floor"); return i < 0 ? "" : h.slice(i, i + 1500); }

// The retry answer matches the buyer: any resend carries the same signed
// payment (src/x402-buyer.js resends the same credential on an unreadable
// answer, payment-identifier or not), never a second one.
{
  const ld = JSON.parse(html.split('<script type="application/ld+json">').slice(1).map((b) => b.slice(0, b.indexOf("</script>"))).find((b) => b.includes("FAQPage")) || "{}");
  const nodes = (ld["@graph"] || [ld]).flatMap((n) => n.mainEntity || []);
  const a = nodes.find((q) => /charged twice/.test(q.name))?.acceptedAnswer?.text || "";
  ok(/never signs a second payment/.test(a) && /any resend carries the same signed payment/.test(a) && /settles at most once/.test(a) && !/only when your 402 declares/.test(a), `the /sell retry answer says a resend carries the same payment, never a second one ("${a.slice(0, 120)}")`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

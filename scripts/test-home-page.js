// Offline unit tests for the homepage renderer (src/ledger-home.js, Aug 2026
// revamp). Fixture data only - no server, no network. Covers what
// the removed /index page block did not: real data bindings
// (rails, leaderboard, router-share disclosure), the commercial-sensitivity
// rule, JSON-LD honesty, and copy hygiene.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stripTags } from "./lib/html-text.js";
import { ledgerHomePage, cardPayClause, homeDescription, socialCardText } from "../src/ledger-home.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { plainPayLine, FOR_YOU_LINE, FOR_YOU_SHORT, NEW_HERE_HREF, LEAD_H1, LEAD_ACTIONS_LINE, LEAD_FRESH, LEAD_TITLE, payLine, PAY_BY_CARD_DOOR, PAY_FROM_WALLET_DOOR } from "../src/positioning.js";
import { homeProofFigures } from "../src/home-proof.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

const BASE_URL = "https://agent402.tools";
const catalog = {
  "POST /api/hash": { name: "Hash", slug: "hash", category: "encoding", price: "$0.001", description: "Hash text", tags: [] },
  "POST /api/search": { name: "Web search", slug: "search", category: "search", price: "$0.01", description: "Search the web", tags: [] },
  "POST /api/answer": { name: "Answer", slug: "answer", category: "search", price: "$0.01", description: "Cited answer", tags: [] },
};

// --- real data rendering: rails, counter, router-share disclosure -----------
{
  const stats = {
    toolCallsServed: {
      viaUSDC: 40233,
      viaProofOfWork: 918422,
      viaMPPWire: 69,
      viaRouter: 41,
      viaUSDCByNetwork: { base: 30112, solana: 6100, "robinhood (USDG)": 214 },
    },
  };
  const board = [
    { name: "Agent402.Tools", totalUsd: 900.5, callsSettled: 30000, uniqueBuyers: 300 },
    { name: "Seller-One.example", totalUsd: 21422.22932, callsSettled: 1127246, uniqueBuyers: 166 },
    { name: "seller-two.example", totalUsd: 103.432, callsSettled: 9711, uniqueBuyers: 2 },
    // A name read from a crawled page can be that page's title; the row
    // shows the seller's host instead.
    { name: "Acme Tools - Home | preview of the API docs", origins: ["https://acme-tools.example/api"], homepage: "https://acme-tools.example", totalUsd: 9.5, callsSettled: 40, uniqueBuyers: 3 },
  ];
  const leaderboardSnapshot = { leaderboard: board, windowLabel: "7d", totalSellers: 824 };
  const html = ledgerHomePage(BASE_URL, catalog, stats, leaderboardSnapshot, Array.from({ length: 42 }));
  for (const receipts of [true, false]) {
    const h = ledgerHomePage(BASE_URL, catalog, stats, leaderboardSnapshot, [], { receipts });
    // The pay sentence keeps its words (src/positioning.js payLine), unlinked: the
    // hero's links are its examples, the pay doors and "New here?"; the doors, nav and footer reach those pages.
    const head = h.slice(h.indexOf("<header"), h.indexOf("</header>"));
    ok(/over x402 and MPP\./.test(head) && !/href="\/what-is-(x402|mpp)"/.test(head), `the pay sentence names x402 and MPP, unlinked in the hero (receipts ${receipts ? "on" : "off"})`);
    const links = (head.match(/<a\b/g) || []).length;
    // Credits not on sale here: the three examples, the wallet door's two actions and "New here?".
    ok(links >= 1 && links <= 6, `the hero (its <header>) holds at most six links with credits off (${links}, receipts ${receipts ? "on" : "off"})`);
    ok(/btn-primary" href="\/start">Add to your agent</.test(head), "the hero's primary action is Add to your agent, to /start");
    ok(!/hm-obsidian/.test(head) && /<section class="hm-start"[\s\S]*hm-obsidian[\s\S]*<!--a402:fold-->/.test(h), "the live panel sits in the band after the hero, before the fold, not in the hero's header");
  }

  // The hero's paid figure is external payments only (src/home-proof.js); the
  // served-call tally, which includes our own test purchases, is not a figure.
  ok(!html.includes("40,233"), "the served-call tally (our own purchases included) is not drawn as a hero figure");
  ok(html.includes("918,422") && html.includes("free calls via proof-of-work"), "free-tier (PoW) count renders");
  // The per-rail tile grid and its footer line left the home page: the tiles
  // left empty cells, and the MPP-wire figure read as a mismatch against the
  // Tempo tile because nothing said MPP also settles off Tempo. Per-rail
  // figures live on /revenue. Pinned as absences.
  ok(!html.includes("Settled on every rail") && !html.includes("per-rail tag") && !html.includes("settled over the MPP wire"), "no per-rail tile grid or tag-count line on the home page");
  // The "What a seller gets" table and its paragraph repeated the section's own
  // meta line and /sell, and carried a hand-typed router-chain row. Gone; one
  // link to /sell stays under the two seller cards.
  const sellSec = html.slice(html.indexOf('id="sell"'), html.indexOf("</section>", html.indexOf('id="sell"')));
  // One band heading size: every section h2 takes .hm-h2's own size (no band sets its own).
  const bandH2 = [...html.matchAll(/<h2 class="hm-h2"([^>]*)>/g)];
  ok(bandH2.length >= 6 && bandH2.every((m) => !/font-size/.test(m[1])), `every band h2 is one size (${bandH2.filter((m) => /font-size/.test(m[1])).length} set their own)`);
  ok(sellSec.length > 200, "control: the seller section was located");
  ok(!/What a seller gets|Cross-chain buyers|No listing fee and no commission/.test(sellSec), "no seller-terms table or paragraph beside it");
  ok(/<a class="btn btn-secondary" href="\/sell">List your API<\/a>/.test(sellSec) && (sellSec.match(/class="btn /g) || []).length === 1, "the seller band ends on one action, List your API (/sell)");
  ok(!/\b41\b/.test(sellSec), "no router call count in the seller section");
  ok(!/of [\d,]+ paid calls/.test(sellSec) && !/%/.test(sellSec), "no share-of-our-volume figure in the seller section");
  ok(!html.includes("went buyer wallet to seller wallet"), "the claim that every other paid call bypassed us is gone");
  ok(/nothing deducted/i.test(sellSec) && /buyer wallet → your wallet/i.test(sellSec), "the neutrality claim a seller is asking about is still made, plainly");
  // 2026-11 trim: the seller section is two lines and one link; the register
  // form lives on /sell, the board on /leaderboard (linked, not repeated).
  ok(!/<input|<button|<pre/.test(sellSec), "the seller section carries no form or shell snippet (both live on /sell)");
  ok(/href="\/leaderboard"/.test(html) && !/Seller-One\.example|seller-two\.example|OTHER SELLERS/.test(html), "the home page links the seller board (in its menu) instead of rendering its rows");
  // The free tier is two lines in the agents card, pointing at the playground
  // where the free tools run; the in-page demo and its shell snippet are gone.
  ok(/Pure-CPU tools are free:[\s\S]{0,400}<a class="btn btn-secondary btn-sm" href="\/playground"/.test(html) && !/id="hm-demo-/.test(html), "the free tier is stated in the agents card and links /playground");
}

// --- honest fallback when no data is available -------------------------------
{
  const html = ledgerHomePage(BASE_URL, catalog, {}, {}, []);
  // "Listening for on-chain payments…" was a widget's waiting state rendered
  // as served copy: a visitor arriving before the ledger warms read it as the
  // site describing itself. The empty state must still not fabricate a 0.
  ok(!/Listening for on-chain payments/.test(html), "no internal widget state string in served copy");
  // A figure with no reading is left out (src/home-proof.js): no loading
  // line and no dash is served in its place.
  ok(!/Settlement count loading/.test(html) && !/>\s*-\s*</.test(html.slice(html.indexOf("<header"), html.indexOf("</header>"))), "the empty state serves no loading line and no dash placeholder");
  ok(!/class="hm-own"/.test(html), "with no reading, no figure grid is served (never a fabricated 0)");
  const sellerSeg = html.slice(html.indexOf('id="sell"'), html.indexOf("</section>", html.indexOf('id="sell"')));
  ok(sellerSeg.length > 80, "control: the seller section was located in the empty state too");
  ok(!/came through the router|paid calls|%/.test(sellerSeg), "no router-share disclosure to degrade: the figure is not published at all");
}

// --- commercial sensitivity: no tool slug next to a purchase count ----------
// Same rule as /sell (see PR #774): per-tool purchase counts are the paid
// /api/bestsellers product. The pre-revamp design draft for this section
// rendered exact slug+count pairs sourced from a since-removed stats field -
// lock that the port never reintroduces that shape.
{
  const html = ledgerHomePage(BASE_URL, catalog, {}, {}, []);
  ok(!/\b\d{1,3}(,\d{3})*\s*(purchases|sales|buyers bought|times bought)\b/i.test(html), "no purchase-count phrasing anywhere on the homepage");
  // The demand lanes left the home page in the 2026-11 trim; the agents table
  // links the paid per-tool ranking instead. Even with topTools present the
  // page shows no slug next to a count.
  const top = Object.values(catalog)[0];
  const ranked = ledgerHomePage(BASE_URL, catalog, { topTools: [{ slug: top.slug, n: 9 }] }, {}, []);
  ok(!new RegExp(`${top.slug}[^<]{0,20}\\b9\\b`).test(ranked) && !/What agents call most/.test(ranked), "no lane or per-tool row with its count");
  ok(/href="\/tools\/bestsellers"[^>]*><span>GET \/api\/bestsellers<\/span>/.test(ranked), "the agents table links the per-tool ranking product");
  ok(!/topPaidTools/.test(html), "no reference to the removed topPaidTools field");
  // The one WALLET_ONLY_SLUGS member guaranteed to exist must never appear
  // paired with a bare integer immediately after it (the slug+count shape).
  const paidSlug = [...WALLET_ONLY_SLUGS][0];
  ok(paidSlug && !new RegExp(`${paidSlug}[^a-zA-Z]{0,20}\\d+\\s*(calls|purchases|sales)`, "i").test(html), "a real paid slug never appears paired with a purchase/call count");
}

// --- structured data ----------------------------------------------------------
{
  const stats = { toolCallsServed: { viaUSDC: 100, viaProofOfWork: 200, viaMPPWire: 1, viaRouter: 1, viaUSDCByNetwork: {} } };
  const html = ledgerHomePage(BASE_URL, catalog, stats, { leaderboard: [] }, []);
  ok(html.includes('"@type":"Organization"') && html.includes('"Havok Holdings LLC"'), "Organization JSON-LD present, credits Havok Holdings LLC");
  ok(html.includes('"@type":"WebSite"') && html.includes('"@type":"SearchAction"'), "WebSite + SearchAction JSON-LD present");
  ok(html.includes('"@type":"SoftwareApplication"') && html.includes('"@type":"AggregateOffer"'), "SoftwareApplication + AggregateOffer JSON-LD present");
  // The board left the home page (2026-11), so its Dataset markup did too:
  // structured data describes what the page renders.
  ok(!html.includes('"@type":"Dataset"'), "no leaderboard Dataset JSON-LD on a page that no longer renders the board");
  ok(html.includes('"@type":"ItemList"'), "ItemList JSON-LD present for the free discovery primitives");

  const faqLdCount = (html.match(/"@type":"Question"/g) || []).length;
  const faqVisibleCount = (html.match(/<summary data-style=/g) || []).length;
  // 4 since the 2026-11 trim: selling, card reports and failed reports are
  // answered by the sections above them; the rest are on /faq.
  ok(faqLdCount === 4, `FAQPage JSON-LD carries exactly 4 questions (got ${faqLdCount})`);
  ok(faqVisibleCount === 4, `visible FAQ prose carries exactly 4 questions, matching the schema 1:1 (got ${faqVisibleCount})`);
  ok(/What is agentic finance\?/.test(html) && /href="\/agentic-finance"/.test(html), "agentic finance is defined lower down and linked, not in the hero");
  ok(/How does an agent call a model\?[\s\S]{0,600}settlement never exceeds that quote/.test(html.replace(/<[^>]+>/g, " ")), "the model FAQ leads with the metered route and its quote");
  // The free tier is an allowlist (src/free-tier.js), not every pure-CPU tool:
  // the wallet answer names the tools /api/pricing marks, and promises no more.
  {
    const seenFaq = html.replace(/<[^>]+>/g, " ");
    ok(/Do I need a wallet to try it\?[\s\S]{0,200}tools on the free tier, marked computePayable on \/api\/pricing, are payable in compute[\s\S]{0,260}Every other tool is paid per call/.test(seenFaq) && !/The pure-CPU tools are payable in compute|only matters for tools that cost real money|Every other tool needs a wallet/.test(html), "the wallet FAQ scopes the free tier to the tools marked computePayable and names no single way to pay the rest");
  }
}

// --- copy hygiene --------------------------------------------------------------
{
  const html = ledgerHomePage(BASE_URL, catalog, {}, {}, []);
  ok(!html.includes("—"), "no em dashes anywhere in the page copy");
}

// --- CDN script tags: pinned versions + SRI, no wildcard trust --------------
{
  const html = ledgerHomePage(BASE_URL, catalog, {}, {}, []);
  // 2026-08-22 redesign: the dot-map (d3 + topojson from unpkg) is gone; the
  // homepage loads NO third-party script at all. If one ever returns it must be
  // version-pinned with an SRI hash - the old assertion shape - but the
  // stronger invariant now is its absence.
  ok(!/<script src="https?:\/\//.test(html), "homepage loads no third-party script (no CDN tags)");
  ok(html.includes('<script src="/js/home-hero.js">'), "homepage behavior script is first-party");
  const heroText = stripTags(html.slice(html.indexOf("<header"), html.indexOf("<!--a402:fold-->")), "").replace(/&#39;/g, "'").replace(/\s+/g, " ");
  // The hero is the lead (src/positioning.js): the h1, the actions it names,
  // the fresh-read sentence, then how a call is paid in plain words with
  // the catalog's size, and the pay sentence under the doors; the wallet door keeps the rail-scoped settle line.
  const pay = payLine({ cards: false, mpp: true }), plain = plainPayLine({ cards: false });
  ok(heroText.trim().startsWith(LEAD_H1) && heroText.includes(LEAD_ACTIONS_LINE) && heroText.includes(LEAD_FRESH) && heroText.indexOf(pay) > heroText.indexOf(LEAD_FRESH) && heroText.indexOf(plain) > heroText.indexOf(LEAD_FRESH) && heroText.indexOf(plain) < heroText.indexOf(pay) && heroText.indexOf("An x402 payment settles after a successful answer") > heroText.indexOf(plain) && !/plus [\d,]+ utilities/.test(html), "the hero states the lead, then how a call is paid in plain words, the pay sentence under the doors, and the rail-scoped settle line in the wallet door");
  // A newcomer reads what it does for them first; the for-you lines on /start
  // still name no wire, coin, chain or protocol.
  const PAY_WORDS = /\b(x402|mpp|usdc|base|wallet|crypto|chain|on-?chain|stablecoins?|proof-of-work|mcp|tokens?)\b/i;
  ok(!PAY_WORDS.test(LEAD_H1) && !PAY_WORDS.test(LEAD_ACTIONS_LINE) && !heroText.includes(FOR_YOU_SHORT), "the hero opens with what the AI can do, before any payment word");
  ok([FOR_YOU_LINE, FOR_YOU_SHORT].every((l) => !PAY_WORDS.test(l) && !l.includes("\u2014")), `the for-you lines name no payment or protocol word (${((FOR_YOU_LINE + FOR_YOU_SHORT).match(PAY_WORDS) || ["none"])[0]})`);
  ok(/aria-label="Open the live view full screen"[^>]*>↗<\/a>/.test(html), "the live panel's full-screen link keeps its name for a screen reader");
  ok(new RegExp(`<a id="hm-new-here" href="${NEW_HERE_HREF}"[^>]*>New here\\?</a>`).test(html), "New here is a text link to the /start path");
  // The hero's primary buttons: the wallet door's Add to your agent always, and
  // the card door's Buy credits beside it only while credits are on sale.
  // The first screen (the hero and the start band under it, up to the fold marker).
  const heroHtml = html.slice(html.indexOf("<header"), html.indexOf("<!--a402:fold-->"));
  ok((heroHtml.match(/class="btn btn-[a-z]+"/g) || []).join() === 'class="btn btn-primary"' && /class="btn btn-primary" href="\/start">Add to your agent</.test(heroHtml) && !heroHtml.includes(PAY_BY_CARD_DOOR) && heroHtml.includes(PAY_FROM_WALLET_DOOR), "credits off: the first screen's one action is Add to your agent, in the wallet door");
  {
    const c = ledgerHomePage(BASE_URL, catalog, {}, {}, [], { credits: true, connector: false });
    const ch = c.slice(c.indexOf("<header"), c.indexOf("<!--a402:fold-->"));
    ok((ch.match(/class="btn btn-[a-z]+"/g) || []).join() === 'class="btn btn-primary",class="btn btn-primary"' && /class="btn btn-primary" id="hm-card-path" href="\/credits">Buy credits</.test(ch) && /class="btn btn-primary" href="\/start">Add to your agent</.test(ch) && ch.indexOf(PAY_BY_CARD_DOOR) < ch.indexOf(PAY_FROM_WALLET_DOOR), "credits on: two primary buttons, the card door's Buy credits and the wallet door's Add to your agent");
  }
  const agents = html.slice(html.indexOf('class="hm-obsidian hm-door hm-door-agents'), html.indexOf('class="hm-milled hm-door hm-door-people'));
  ok(/data-name="the first call"[\s\S]*?<pre>[\s\S]*?curl (?:"|&quot;)https:\/\/agent402\.tools\/api\/find\?q=whois\+lookup(?:"|&quot;)[\s\S]*?https:\/\/agent402\.tools\/mcp<\/pre>/.test(agents), "the agents card shows a first call: the free find request and the MCP address");
  const proof = homeProofFigures({ external: { value: { count: 40000 }, at: Date.UTC(2026, 10, 11) } });
  const withExt = ledgerHomePage(BASE_URL, catalog, { toolCallsServed: { viaUSDC: 35138, viaProofOfWork: 1, viaMPPWire: 0, viaRouter: 0, viaUSDCByNetwork: {} } }, { leaderboard: [] }, [], { settledOnChain: 46007, external: { count: 40000, usd: 1234.5 }, proof });
  ok(/external payments/.test(withExt) && withExt.includes("40,000") && /of our own test purchases are not counted/.test(withExt) && !/>46,007</.test(withExt),
    "with the external split the hero leads with external payments and footnotes our own test purchases");
  // Card payments are in the external count but not in the settled total.
  const withCard = ledgerHomePage(BASE_URL, catalog, {}, { leaderboard: [] }, [], { settledOnChain: 46007, external: { count: 40006, usd: 1252.5, settled: 40000 }, proof });
  ok(/6,007 of our own test purchases are not counted/.test(withCard), "our own test purchases are the settled total less the outside payments in it, not less the card payments");
}


// --- the hero's paid figure is external payments, or nothing ------------------
// settledOnChain counts inbound on-chain TRANSFERS to our wallets (ours
// included) and viaUSDC counts calls this server SERVED for a stablecoin
// payment. Neither is the external figure, so without an external reading
// neither is drawn: the figure is left out rather than changing meaning.
{
  const stats = { toolCallsServed: { viaUSDC: 35138, viaProofOfWork: 1, viaMPPWire: 0, viaRouter: 0, viaUSDCByNetwork: {} } };
  const chain = ledgerHomePage(BASE_URL, catalog, stats, { leaderboard: [] }, [], { settledOnChain: 46007 });
  const served = ledgerHomePage(BASE_URL, catalog, stats, { leaderboard: [] }, [], { settledOnChain: 0 });
  ok(!chain.includes("46,007") && !/on-chain settlements received/.test(chain), "a settled total that includes our own wallets is not drawn as the hero figure");
  ok(!served.includes("35,138") && !/calls served<\/span><span>paid in stablecoin/.test(served), "the served-call tally is not drawn as the hero figure either");
}

// --- Tempo on the homepage ---------------------------------------------------
// Tempo settles over MPP's own relay, so it is not in RAILS (accepts, the
// on-chain scan). The per-rail section still owes it a row, fed by the same
// viaUSDCByNetwork counter under its "tempo" key, and the rail count in the
// prose has to include it. The hero counter already includes Tempo through
// settledOnChainCount(), which must be the /revenue hero's own arithmetic.
{
  const { railsByVolume } = await import("../src/ledger-home.js");
  const { RAILS } = await import("../src/rails.js");
  const stats = { toolCallsServed: { viaUSDC: 900, viaUSDCByNetwork: { base: 500, tempo: 321 } } };
  const rows = railsByVolume(stats, { tempo: false });
  const t = rows.find((r) => r.name === "Tempo");
  ok(t && t.n === 321 && t.href === "/what-is-mpp", "a Tempo row appears when Tempo has settled traffic, linked to the MPP page");
  ok(rows.length === RAILS.length + 1, "Tempo is added beside the x402 rails, not in place of one");
  ok(!railsByVolume({ toolCallsServed: { viaUSDCByNetwork: { base: 1 } } }, { tempo: false }).some((r) => r.name === "Tempo"),
    "no Tempo row on a server where Tempo is off and never settled");
  ok(railsByVolume({}, { tempo: true }).some((r) => r.name === "Tempo"), "an enabled Tempo rail shows even before its first settle");
  ok(!RAILS.some((r) => /tempo/i.test(r.name)), "Tempo stays out of RAILS itself");

  const html = ledgerHomePage(BASE_URL, catalog, stats, { leaderboard: [] }, []);
  ok(html.includes(`${RAILS.length} chains + Tempo live`), "the hero names the x402 chains plus Tempo, one noun for both counts");

  const { readFile } = await import("node:fs/promises");
  const srv = serverSource();
  const store = srv.slice(srv.indexOf("const storeSettledCount"), srv.indexOf("const storeSettledCount") + 300);
  const fn = srv.slice(srv.indexOf("function settledOnChainCount()"), srv.indexOf("function settledOnChainCount()") + 900);
  const shared = srv.slice(srv.indexOf("const revenueAllTime = "), srv.indexOf("const revenueAllTime = ") + 400);
  ok(/railThroughput\(\{ allTime, mpp \}\)/.test(store) && /storeSettledCount\(\{ allTime: ledgerSummary\(/.test(fn) && /revenueAllTime\(\{ awaitRebuild: true \}\)\.then\(storeSettledCount\)/.test(fn) && /ledgerSummary(Async)?\(/.test(shared) && /mppSales(\(\{ detailed: false \}\)|Async\(\))/.test(shared), "the homepage hero counter uses the /revenue throughput arithmetic (Tempo once, Base/Celo MPP never twice)");
  const hero = await readFile(new URL("../assets/js/home-hero.js", import.meta.url), "utf8");
  ok(/j\.settledExternal/.test(hero) && !/j\.settledOnChain/.test(hero), "the live poll refreshes the external figure the server renders, never the total that includes our own wallets");
}


// The hero shows the live payments view (live.agent402.tools/embed), framed;
// the framed page may only be framed by this site, and this site may only frame it.
{
  const html = ledgerHomePage("https://agent402.tools", catalog, {}, {}, []);
  ok(/<iframe id="hm-live" src="https:\/\/live\.agent402\.tools\/embed"/.test(html), "on agent402.tools the hero frames the live payments view");
  ok(/<iframe id="hm-live" [^>]*\bloading="lazy"/.test(html), "the live frame loads lazily (a phone below it does not wait on it, and it never holds the page's load)");
  // The suites' render-as-hosted seam is off for this one page: it is another operator's.
  const seam = process.env.TEST_RENDER_AS_HOSTED; delete process.env.TEST_RENDER_AS_HOSTED;
  const self = ledgerHomePage("https://tools.their-company.dev", catalog, {}, {}, []);
  if (seam !== undefined) process.env.TEST_RENDER_AS_HOSTED = seam;
  ok(!/live\.agent402\.tools/.test(self) && /id="hm-own-payments" href="\/revenue"/.test(self), "another operator's home page links its own payments, never the hosted live view");
  const selfNoMpp = ((was) => { delete process.env.TEST_RENDER_AS_HOSTED; const h = ledgerHomePage("https://tools.their-company.dev", catalog, {}, {}, [], { mpp: false }); if (was !== undefined) process.env.TEST_RENDER_AS_HOSTED = was; return h; })(process.env.TEST_RENDER_AS_HOSTED);
  ok(!/over <strong>MPP|or over MPP/.test(selfNoMpp) && /or over <strong>MPP/.test(self) && /or over <strong>MPP/.test(html), "a copy with MPP off does not offer it");
  ok(!/id="hm-live-n"/.test(self) && !/live\.agent402\.tools\/api/.test(self), "on any other origin the page has no figures for its script to read from this service");
  ok(/id="hm-live-n"[\s\S]*id="hm-live-usd"[\s\S]*id="hm-live-buyers"[\s\S]*id="hm-live-pm"/.test(html), "the live panel carries its four hourly figures");
  ok(/every x402 and MPP payment(<span class="hm-live-tail">)? we see on chain/.test(html), "the panel says it shows every seller's payments, not only ours");
  const srv = (await import("node:fs")).readFileSync(new URL("../src/security-headers.js", import.meta.url), "utf8");
  ok(/frame-src \$\{\["'self'", \.\.\.live\]\.join\(" "\)\};/.test(srv) && /const live = isHostedService\(\) \? \[LIVE_CONNECT_HOST\] : \[\];/.test(srv), "site CSP frames only itself and the live view (scripts/test-own-copy.js reads the header itself)");
}

// The hero script's live read, run against a live view that never answers:
// it is given up after 8 s (the request is aborted and its timer cleared),
// and the figures are left as they were. Timers are driven by hand.
{
  const vm = await import("node:vm");
  const { readFileSync } = await import("node:fs");
  const code = readFileSync(new URL("../assets/js/home-hero.js", import.meta.url), "utf8");
  const timers = [];
  const cleared = new Set();
  const live = [];
  const els = { "hm-live-n": { textContent: "-" }, "hm-live-usd": { textContent: "-" }, "hm-live-buyers": { textContent: "-" }, "hm-live-pm": { textContent: "-" } };
  const sandbox = {
    AbortController, performance, Promise,
    document: { getElementById: (id) => els[id] || null },
    window: { matchMedia: () => ({ matches: true }), addEventListener() {} },
    requestAnimationFrame() {},
    setInterval() {},
    setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) cleared.add(t); },
    fetch: (url, init) => {
      if (!/^https:\/\/live\.agent402\.tools\//.test(String(url))) return new Promise(() => {});
      const read = { url, signal: init && init.signal, aborted: false };
      live.push(read);
      // Never answers; only an abort ends it.
      return new Promise((_resolve, reject) => { if (read.signal) read.signal.addEventListener("abort", () => { read.aborted = true; reject(new Error("aborted")); }); });
    },
  };
  vm.runInNewContext(code, sandbox);
  ok(live.length === 1, `the hero reads the live view once on load (${live.length})`);
  const giveUp = timers.find((t) => t.ms === 8000);
  ok(!!giveUp && !!live[0]?.signal, `the read carries an abort signal and an 8 s give-up timer (${timers.map((t) => t.ms).join(", ") || "no timers"})`);
  if (giveUp) giveUp.fn();
  await new Promise((r) => setImmediate(r));
  ok(live[0]?.aborted === true && cleared.has(giveUp), "at 8 s the unanswered read is aborted and its timer cleared");
  ok(Object.values(els).every((e) => e.textContent === "-"), "the live figures are left as they were");
}

// --- claims read from their sources -----------------------------------------
{
  const { RAILS_SHORT, RAILS } = await import("../src/rails.js");
  const { routerPayChains } = await import("../src/tools/route-execute.js");
  const { CHAIN_ORDER } = await import("../src/chain-logos.js");
  const html = ledgerHomePage(BASE_URL, catalog, {}, {}, []);
  const text = html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
  ok(text.includes(RAILS_SHORT) && !/USDC on \d+ chains/.test(text), "the agents card names the rails from RAILS_SHORT, not 'USDC on N chains'");
  ok(!/\d+ rails live/.test(text) && new RegExp(`${RAILS.length} chains( \\+ Tempo)? live`).test(text), "the hero counts chains (plus Tempo), the noun every other surface uses");
  ok(/whole x402 \+ MPP ecosystem/.test(text), "the live panel states its scope in a label that shows at every width");
  const { chainDisplayName } = await import("../src/rails.js");
  const chains = routerPayChains().map(chainDisplayName).join(", ");
  ok(text.includes(`pays you on ${chains}`), "the seller card's router chains are read from the live router chain set");
  // An EVM chain SOR_EVM_CHAINS lists is named by its display name, read per render.
  {
    const prev = process.env.SOR_EVM_CHAINS;
    process.env.SOR_EVM_CHAINS = "robinhood";
    try {
      const t = ledgerHomePage(BASE_URL, catalog, {}, {}, []).replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
      const m = t.match(/pays you on ([^.]+)\./);
      ok(m && /\bRobinhood Chain\b/.test(m[1]), `the seller card names a listed EVM chain by its display name (got: ${m && m[1]})`);
    } finally {
      if (prev === undefined) delete process.env.SOR_EVM_CHAINS; else process.env.SOR_EVM_CHAINS = prev;
    }
  }
  ok(!/our own \d[\d,]* tools|all \d[\d,]* tools/.test(text), "marketing blocks say 500+, not the exact live count");
  ok(CHAIN_ORDER.length === RAILS.length && CHAIN_ORDER.every(([k, n], i) => n === RAILS[i].name), "the chip row is RAILS, names and order");
  const marks = (html.match(/<div class="hm-marks">[\s\S]*?<\/div>/) || [""])[0];
  ok(CHAIN_ORDER.every(([k, n]) => marks.includes(`href="/${k}"`) && marks.includes(`>${n}</a>`)) && !/<svg|<img/.test(marks), "the chain row links every chain's page, each named in plain text, no logo");
  ok(!/fifteen lines|~15 lines/.test(html), "no unverifiable size claim for contributing a tool");
  ok(/href="\/tools\/v1-chat-metered"[^>]*><span>POST \/v1\/metered\/chat\/completions/.test(html), "the metered row links to the metered tier's page");
  const rows = [...html.matchAll(/<span>((?:GET|POST) \/[^<]*)<\/span>/g)].map((m) => m[1]);
  ok(rows[0] === "POST /v1/metered/chat/completions", `the agents table leads with the metered route (${rows[0]})`);
  const { WHY_POINTS } = await import("../src/why.js");
  const fail02 = WHY_POINTS.find((w) => w.id === "never-charged");
  ok(/x402/.test(fail02.t) && !fail02.links.some(([h]) => h === "/status"), "the failure claim is scoped to x402 and links a payment check, not uptime");
  ok(!/^No wallet required/.test(WHY_POINTS.find((w) => w.id === "no-wallet").t), "the no-wallet row is not an absolute");
  // The link to the claims counts them from WHY_POINTS, never a typed number.
  const { countWord } = await import("../src/rails.js");
  const claimsLink = (html.match(/href="\/docs#why"[^>]*>([^<]*)</) || [])[1] || "";
  ok(claimsLink.includes(`all ${countWord(WHY_POINTS.length)} claims`), `the /docs#why link counts WHY_POINTS (${claimsLink})`);
}

// --- the title (the lead's) and the meta description -------------
// The snippet a search result shows leads with what buyers pay for, then the
// shared payment sentence: card first while credits are on sale, else none.
{
  ok(cardPayClause({ credits: true, storefront: true }) === "or by card" && cardPayClause({ credits: false, storefront: true }) === "reports and monitors also by card" && cardPayClause({ credits: false, storefront: false }) === "", "the card clause reads the switches that sell card (the social card uses it)");
  for (const credits of [true, false]) for (const storefront of [true, false]) for (const receipts of [true, false]) {
    const d = homeDescription({ credits, storefront, receipts });
    ok(d === `AI chat, images, video and blockchain data for AI agents, plus 500+ more tools. ${payLine({ cards: credits, mpp: true })}` && !/API key/i.test(d), `the description leads with what buyers pay for, then the shared payment sentence (credits ${credits}, storefront ${storefront}, receipts ${receipts})`);
    ok(/by card, or from a wallet/.test(d) === credits && d.length >= 110 && d.length <= 155, `card is named only while credits are on sale, in 110 to 155 characters (${d.length} chars)`);
  }
  // A boot that offers no MPP names x402 alone, in the snippet as in the lead.
  for (const receipts of [true, false]) {
    const d = homeDescription({ receipts, mpp: false, credits: false });
    ok(!/MPP/.test(d) && /from a wallet over x402\.$/.test(d) && d.length >= 110 && d.length <= 155, `with MPP off the description names x402 alone, in 110 to 155 characters (receipts ${receipts ? "on" : "off"}, ${d.length} chars)`);
    const off = ledgerHomePage(BASE_URL, catalog, {}, {}, [], { receipts, mpp: false, credits: false });
    const m = (off.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
    ok(m === d && !/MPP/.test(m), `the home page rendered with MPP off carries that description (${m.slice(0, 80)}...)`);
  }
  const saved = { c: process.env.CREDITS_SALES, s: process.env.STRIPE_SECRET_KEY };
  delete process.env.CREDITS_SALES; process.env.STRIPE_SECRET_KEY = "sk_test_x";
  const page = ledgerHomePage(BASE_URL, catalog, {}, {}, [], { receipts: true });
  const meta = (page.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
  const title = (page.match(/<title>([^<]*)<\/title>/) || [])[1] || "";
  ok(meta === homeDescription({ receipts: true, credits: false }) && !/card/i.test(meta), `with credits not on sale the rendered home description offers no card (${meta})`);
  const sold = (ledgerHomePage(BASE_URL, catalog, {}, {}, [], { credits: true }).match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
  ok(sold === homeDescription({ credits: true }) && /Pay per call by card, or from a wallet over x402 and MPP\.$/.test(sold), `with credits on sale it names the card first (${sold})`);
  ok(title === LEAD_TITLE && title.length <= 60, `the home title is the lead's, in 60 characters or fewer (${title.length}: ${title})`);
  for (const [tag, want] of [['property="og:title"', title], ['name="twitter:title"', title], ['property="og:description"', meta], ['name="twitter:description"', meta]]) {
    const got = (page.match(new RegExp(`<meta ${tag} content="([^"]*)"`)) || [])[1];
    ok(got === want, `${tag} matches the page's own title or description (${got})`);
  }
  for (const [k, v] of [["CREDITS_SALES", saved.c], ["STRIPE_SECRET_KEY", saved.s]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  // The social card (/card.png) reads the same switches.
  const cs = socialCardText(537, { credits: false, storefront: true });
  ok(cs.subtitle === "Agents find, pay for and verify paid calls over x402 and MPP." && cs.railsTag === "x402 · MPP · reports by card" && cs.toolsTag === "500+ tools on the same rails", `social card, storefront on: card scoped to reports, the evergreen count a supporting tag (${cs.subtitle} | ${cs.railsTag} | ${cs.toolsTag})`);
  ok(socialCardText(537, { credits: true, storefront: true }).railsTag === "x402 · MPP · card", "social card, credits on sale: any tool by card");
  const cn = socialCardText(537, { credits: false, storefront: false });
  ok(!/card/i.test(cn.subtitle + cn.railsTag) && cn.railsTag === "x402 · MPP", `social card, no card sale: no card on it (${cn.subtitle} | ${cn.railsTag})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

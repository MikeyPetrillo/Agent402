// Offline unit tests for the /what-is-x402 SEO pillar page renderer
// (Aug 2026 revamp). Fixture data — no server, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { whatIsX402Page } from "../src/what-is-x402.js";
import { pageCtaHrefs } from "./lib/page-ctas.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// --- real data rendering ---------------------------------------------------
const stats = { toolCallsServed: { viaUSDCByNetwork: { base: 7619, solana: 3025, "robinhood (USDG)": 114 }, viaMPPWire: 69 } };
const board = [
  { name: "Agent402.Tools", totalUsd: 900.5, callsSettled: 30000, uniqueBuyers: 300 },
  { name: "Seller-One.example", totalUsd: 21422.22932, callsSettled: 1127246, uniqueBuyers: 166 },
  { name: "seller-two.example", totalUsd: 103.432, callsSettled: 9711, uniqueBuyers: 2 },
  { wallet: "0xabf4000000000000000000000000000000a9d0", name: "Our Wallet Row", totalUsd: 50, callsSettled: 500, uniqueBuyers: 9 },
  { wallet: "0x222222222222222222222222222222222222cccc", totalUsd: 40, callsSettled: 400, uniqueBuyers: 8 },
  { wallet: "0x3333333333333333333333333333333333333333", name: "<b>Esc</b>", totalUsd: 30, callsSettled: 300, uniqueBuyers: 7 },
];
process.env.WALLET_ADDRESS = "0xABF4000000000000000000000000000000A9D0";
const leaderboardSnapshot = { leaderboard: board, windowLabel: "7d", totalSellers: 824 };
let html = whatIsX402Page("https://agent402.tools", { stats, leaderboardSnapshot });

ok(html.includes("How <span") && html.includes(">x402</span> settles a paid request</h1>"), "hero H1 renders, titled for x402");
ok(html.includes("7,619") && html.includes(">Base<"), "rails table shows real per-network settled counts");
ok(html.includes("114") && html.includes(">Robinhood Chain<") && html.includes(">USDG<"), "Robinhood Chain rendered with its real count and USDG asset, not USDC");
ok(html.includes(">·<"), "a rail with zero recorded settlements renders as a dash placeholder, never a fabricated 0");
// The table lists x402 chains only; an MPP-wire total beside it read as "of
// these" while it also counted Tempo, which the table does not list.
ok(!html.includes("settled over the MPP wire") && html.includes("on each x402 chain, over either wire") && html.includes('href="/revenue"'), "the rail table says what it counts and sends the wire split to /revenue");

// --- adoption table excludes Agent402's own row ----------------------------
// Scoped to the #who section specifically - "Agent402.Tools" also appears
// unrelated in the page footer's own brand name, which would false-positive
// a whole-page substring check.
{
  const start = html.indexOf('id="who"');
  const end = html.indexOf('id="start"');
  const whoSection = html.slice(start, end);
  ok(!whoSection.includes("Agent402.Tools"), "Agent402's own row is excluded from the third-party adoption table");
  ok(whoSection.includes(">Seller-One.example<") && whoSection.includes(">seller-two.example<"), "external sellers appear in the adoption table");
  ok(whoSection.includes(">0x2222\u2026cccc<") && !whoSection.includes("0x2222222222"), "a seller with no name of its own reads as its short wallet");
  ok(!whoSection.includes("Our Wallet Row"), "our wallet's row (WALLET_ADDRESS) is left out whatever it is named");
  ok(whoSection.includes("&lt;b&gt;Esc&lt;/b&gt;") && !whoSection.includes("<b>Esc</b>"), "a seller's own name is shown escaped");
  ok(whoSection.includes("824") && whoSection.includes("sellers scanned"), "seller-scanned count renders from the live snapshot");
}

// --- honest fallback when no data is available -----------------------------
html = whatIsX402Page("https://agent402.tools", {});
ok(html.includes(">·<"), "every rail reads as a placeholder, never a fabricated 0, when stats are absent");
ok(html.includes("unavailable"), "adoption table states unavailable rather than rendering an empty table silently");
ok(html.includes("seller count unavailable"), "seller-scanned line states unavailable rather than omitting or fabricating a count");

// --- structured data --------------------------------------------------------
html = whatIsX402Page("https://agent402.tools", { stats, leaderboardSnapshot });
ok(html.includes('"@type":"TechArticle"'), "TechArticle JSON-LD present");
ok(html.includes('"@type":"DefinedTermSet"') && html.includes('"name":"x402"'), "DefinedTermSet JSON-LD present, defines x402");
ok(html.includes('"@type":"BreadcrumbList"'), "BreadcrumbList JSON-LD present");
const faqMatches = html.match(/"@type":"Question"/g) || [];
ok(faqMatches.length === 9, `FAQPage JSON-LD carries all 9 questions (got ${faqMatches.length})`);
const visibleFaqArticles = (html.match(/<article data-style="padding:[^" ;]+ 0/g) || []).length;
ok(visibleFaqArticles === 9, `visible FAQ prose also carries exactly 9 questions, matching the schema 1:1 (got ${visibleFaqArticles})`);

// --- comparison table --------------------------------------------------------
ok(html.includes(">MPP</th>") && html.includes("PAYMENT-SIGNATURE header carrying"), "x402 vs MPP comparison table renders, naming the x402 v2 header");

// --- copy hygiene -----------------------------------------------------------
ok(!html.includes("—"), "no em dashes anywhere in the page copy");

// --- one comparison table, one CTA per target (2026-11 trim) ------------------
{
  const page = whatIsX402Page("https://agent402.tools", { stats, leaderboardSnapshot });
  ok((page.match(/<section id="compare"/g) || []).length === 1, "the x402 vs MPP table lives here, once (/what-is-mpp links it)");
  const ctaHrefs = pageCtaHrefs(page);
  ok(ctaHrefs.length > 0 && new Set(ctaHrefs).size === ctaHrefs.length, `one call to action per target (${ctaHrefs.join(", ")})`);
  ok(page.includes('id="agentic"') && page.includes("could the software complete the purchase with no human awake"), "#agentic keeps the practical test the AIFI post links to");
}
// The free-tier answer promises no more than the allowlist, and does not say a
// wallet is the only way to pay the rest (a credits key pays most paid tools).
ok(/tools marked computePayable on \/api\/pricing; every other tool is paid per call/.test(html) && !/every other tool needs a wallet/.test(html), "the wallet FAQ scopes the free tier to computePayable tools and names no single way to pay the rest");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

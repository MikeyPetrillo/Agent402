// Offline unit tests for the /mpp-marketplace renderer. No server, no
// network - mppMarketPage() takes a plain snapshot object, same injectable
// shape as mppIndexSnapshot() returns.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mppMarketPage } from "../src/mpp-market-page.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// --- empty state: no fabricated numbers, honest zero state ---------------
const empty = mppMarketPage("https://agent402.tools", { verifiedSellers: 0, discoveredTotal: 0, sellers: [] });
ok(empty.includes("The MPP marketplace."), "hero renders");
ok(empty.includes("No sellers verified yet"), "empty state message renders, not a silent blank roster");
ok(!/VERIFIED SELLERS[\s\S]{0,120}?>[1-9]/.test(empty), "verified-sellers stat card shows 0, never a nonzero fabricated count on an empty snapshot");

// --- populated state -------------------------------------------------------
const snap = {
  verifiedSellers: 2,
  discoveredTotal: 5,
  sellers: [
    {
      origin: "https://api.example-a.com",
      name: "Example A",
      url: "https://example-a.com",
      description: "Does a thing <script>alert(1)</script>",
      categories: ["data", "search"],
      tags: ["data", "web"], // deliberately overlapping with categories
      docs: { homepage: "https://example-a.com", llmsTxt: "https://example-a.com/llms.txt" },
      endpoints: [{ method: "post", path: "/v1/query", payment: { amount: "20000", decimals: 6 } }],
      verifiedAt: Date.now(),
      lastProbeAt: Date.now(),
    },
    {
      origin: "https://api.example-b.com",
      name: "Example B",
      url: "https://example-b.com",
      description: "Second seller",
      categories: [],
      tags: [],
      docs: {},
      endpoints: [],
      verifiedAt: Date.now() - 1000,
      lastProbeAt: Date.now() - 1000,
    },
  ],
};
const html = mppMarketPage("https://agent402.tools", snap);

ok(html.includes("Example A") && html.includes("Example B"), "both verified sellers render");
ok(html.includes("&lt;script&gt;"), "seller-supplied description is escaped, never raw HTML (third-party input)");
ok(!html.includes("<script>alert(1)"), "no unescaped script tag from third-party seller data can execute");
ok(html.includes("POST /v1/query") && html.includes("$0.02"), "endpoint method/path/price render correctly ($0.02 = 20000 / 1e6)");
{
  // A price under $0.00005 keeps its digits: four decimals read it as $0.
  const small = mppMarketPage("https://agent402.tools", { ...snap, sellers: [{ ...snap.sellers[0], endpoints: [{ method: "get", path: "/v1/tiny", payment: { amount: "40", decimals: 6 } }] }] });
  ok(small.includes('<span class="mpr-ep-price">$0.00004</span>') && html.includes('<span class="mpr-ep-price">$0.02</span>'), "a price under $0.00005 is shown at its own precision ($0.00004 = 40 / 1e6), and a larger one reads as before");
}
// Overlapping categories+tags must dedup - "data" appears in both arrays
// above and must render exactly once as a tag chip.
ok((html.match(/mpr-tag">data</g) || []).length === 1, "overlapping category/tag values are deduped, not shown twice");
ok(html.includes("VERIFIED SELLERS") && />2</.test(html), "verified sellers stat card shows the real count");
ok(html.includes("5") , "discovered total renders");
ok(/\d+ candidate origins? discovered, 2 independently verified/.test(html), "discovery-vs-verified gap is disclosed on the page, not hidden");

// --- register form wiring --------------------------------------------------
ok(html.includes('data-endpoint="/api/mpp-index/register"'), "register button posts to the MPP endpoint, not the x402 one");
ok(html.includes('src="/js/reg-form.js"'), "reuses the shared register-form script rather than a forked copy");

// --- structured data --------------------------------------------------------
ok(html.includes('"@type":"CollectionPage"'), "CollectionPage JSON-LD present");
ok(html.includes('"@type":"FAQPage"'), "FAQPage JSON-LD present");
ok(html.includes('"@type":"Dataset"'), "Dataset JSON-LD present");

// --- own roster, none of the x402 roster's wiring ---------------------------
// The MPP roster is its own markup (.mpr-*); the all-chains roster's rows,
// filter-bar controls and their script belong to /marketplace alone.
ok(!/data-mfb-row|data-mfb-sort|data-mfb-search|market-filter-bar\.js|class="mlr-/.test(html), "MPP page renders no x402 roster rows, filter-bar controls or wiring script");
ok(html.includes('class="mpr-row"') && html.includes('id="sellers"'), "MPP page keeps its own roster rows under the #sellers anchor");

// --- security hygiene: only http(s) URLs become hrefs -----------------------
const xssSnap = {
  verifiedSellers: 1, discoveredTotal: 1,
  sellers: [{
    origin: "https://api.evil.example", name: "Evil", url: "javascript:alert(1)",
    description: "d", categories: [], tags: [], docs: { homepage: "javascript:alert(2)" },
    endpoints: [], verifiedAt: Date.now(), lastProbeAt: Date.now(),
  }],
};
const xssHtml = mppMarketPage("https://agent402.tools", xssSnap);
ok(!xssHtml.includes('href="javascript:'), "a non-http(s) seller-supplied URL never becomes a clickable href");


// --- the host's own entry (2026-08-28): pinned under the table, never a numbered row ---
{
  const lb = { generatedAt: Date.now(), window: { approxHours: 15, source: "rpc", blocks: 99000 }, rows: [
    { rank: 1, recipient: "0x" + "a".repeat(40), sellers: [{ name: "Ext", origin: "https://ext.example", url: "https://ext.example" }], intents: ["charge"], self: false, transfers: 40, payers: 3, volumeUsdc: 0.04, d7: { transfers: 40, volumeUsdc: 0.04 }, d30: { transfers: 40, volumeUsdc: 0.04 }, proven: true, routable: true },
  ] };
  const HOSTF = { baseUrl: "https://agent402.tools", toolCount: 560, recordingSince: null, external30d: { settlements: 109, buyers: 7, tools: 21 }, externalAllTime: { settlements: 3945, buyers: 250, tools: 105 } };
  const without = mppMarketPage("https://agent402.tools", { verifiedSellers: 1, discoveredTotal: 1, sellers: [] }, lb);
  const html = mppMarketPage("https://agent402.tools", { verifiedSellers: 1, discoveredTotal: 1, sellers: [] }, lb, { host: HOSTF });
  ok(!without.includes("data-host-row") && html.includes("data-host-row"), "MPP board: host row renders only with host figures");
  ok(html.indexOf("data-host-row") > html.indexOf("</table>"), "MPP board: host row sits below the ranked table, not inside it");
  ok(/HOST &middot; NOT RANKED/.test(html) && html.includes("109 paid settlements"), "MPP board: host row is labelled unranked and carries the external-only figure");
  // The row under the Tempo board carries Tempo figures and says so.
  const { hostFiguresFromPayments } = await import("../src/host-entry.js");
  const now = Date.parse("2026-10-11T00:00:00Z");
  const tf = hostFiguresFromPayments([{ ts: now - 40 * 86_400_000, payer: "0xA" }, { ts: now - 86_400_000, payer: "0xa" }, { ts: now - 3_600_000, payer: "0xB" }, { ts: now - 60_000, payer: null }], { network: "tempo", networkLabel: "Tempo (MPP)", now });
  ok(tf.external30d.settlements === 3 && tf.external30d.buyers === 2 && tf.externalAllTime.settlements === 4 && tf.externalAllTime.buyers === 2, "Tempo host figures: 30d and all-time counts, payers counted once, a null payer never a buyer");
  const tempoRow = mppMarketPage("https://agent402.tools", { verifiedSellers: 1, discoveredTotal: 1, sellers: [] }, lb, { host: tf });
  ok(/outside buyers<\/span><span[^>]*>on Tempo \(MPP\)/.test(tempoRow), "MPP board: host row names the Tempo (MPP) scope");
  const srv = serverSource();
  ok(/mppMarketPage\(BASE_URL, mppIndexServed\(\), mppLeaderboardSnapshot\(\), \{ host: mppHostFigures\(\) \}\)/.test(srv) && /hostFiguresFromPayments\(externalTempoPayments\(\)/.test(srv), "/mpp-marketplace feeds the host row from external Tempo payments, not the all-rails total");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// Offline unit tests for the five newest x402 marketplace pages (/base,
// /solana, /polygon, /arbitrum, /robinhood) — the chain-agnostic renderer in
// src/market-page.js already covers /stellar and /algorand (see
// scripts/test-stellar-page.js / test-algorand-page.js); this file locks
// down the CHAIN_PAGES entries added alongside them. No server, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { moveStyleAttributes } from "../src/style-attributes.js";
import { marketSellers, marketSellersAll, marketPage, marketPanelHtml, CHAIN_PAGES, RETIRED_CHAIN_PAGES, marketFilterBar, sellParagraphHtml, dispatchBadge, routerChainsProse, withPremium, chainBoardPath } from "../src/market-page.js";
import { sitemapPages, sitemapXml, llmsTxt } from "../src/seo.js";
import { serviceManifest } from "../src/discovery.js";
import { readFileSync } from "node:fs";
import { RAILS, railKey } from "../src/rails.js";
import { fileURLToPath } from "node:url";
import { serverSource } from "./lib/server-source.js";

const filterBarScript = readFileSync(fileURLToPath(new URL("../assets/js/market-filter-bar.js", import.meta.url)), "utf8");

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

const localTools = [
  { slug: "hash", name: "Hash", category: "encoding", price: 0.001 },
  { slug: "search", name: "Web search", category: "search", price: 0.01 },
];
const LOCAL = { origin: "self", displayName: "Agent402.Tools", homepage: "https://agent402.tools", local: true, toolCount: 2, tools: localTools };

// Per-chain fixtures: mainnet CAIP-2, a corresponding testnet/devnet id that
// must NOT qualify a seller, expected asset + explorer domain, and a fixture
// wallet (these five chains carry no committed public default in
// CHAIN_PAGES — the real address is a Railway secret — so effectiveWallet
// only ever comes from what the route passes).
const NEW_CHAINS = [
  { key: "base", network: "eip155:8453", offNetwork: "eip155:84532", asset: "USDC", explorer: "basescan.org", wallet: "0x1111111111111111111111111111111111111111" },
  { key: "solana", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", offNetwork: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", asset: "USDC", explorer: "solscan.io", wallet: "9EMAayAfBR32J5d3ApEAG3NdKArRBtAqN7LA8c2WRM5o" },
  { key: "polygon", network: "eip155:137", offNetwork: "eip155:80002", asset: "USDC", explorer: "polygonscan.com", wallet: "0x2222222222222222222222222222222222222222" },
  { key: "arbitrum", network: "eip155:42161", offNetwork: "eip155:421614", asset: "USDC", explorer: "arbiscan.io", wallet: "0x3333333333333333333333333333333333333333" },
  { key: "celo", network: "eip155:42220", offNetwork: "eip155:11142220", asset: "USDC", explorer: "celoscan.io", wallet: "0x5555555555555555555555555555555555555555" },
  { key: "robinhood", network: "eip155:4663", offNetwork: "eip155:99999", asset: "USDG", explorer: "robinhoodchain.blockscout.com", wallet: "0x4444444444444444444444444444444444444444" },
];

// 1. Every rail has a chain page in CHAIN_PAGES.
ok(Object.keys(CHAIN_PAGES).length === RAILS.length && RAILS.every((r) => CHAIN_PAGES[railKey(r)]), `CHAIN_PAGES has one entry per rail (got ${Object.keys(CHAIN_PAGES).length} of ${RAILS.length})`);
for (const c of NEW_CHAINS) ok(!!CHAIN_PAGES[c.key], `CHAIN_PAGES has a "${c.key}" entry`);
// Retired rails (src/rails.js RETIRED_RAILS) have no page and no tab; their
// entries stay only so the index reads other sellers' network values.
for (const k of ["avalanche", "sei", "optimism"]) ok(!CHAIN_PAGES[k] && RETIRED_CHAIN_PAGES[k]?.isNetwork(RETIRED_CHAIN_PAGES[k].caip2), `${k}: no chain page, its network still read`);
ok(!/data-chain-tab="(avalanche|sei|optimism)"/.test(marketFilterBar(null, "")), "the chain tabs name no retired rail");

for (const c of NEW_CHAINS) {
  const EXT = { origin: "https://ext1.example", displayName: "Ext One", homepage: "https://ext1.example", local: false, toolCount: 3, routable: true, networks: [c.network] };
  const snapshot = { sellers: [LOCAL, EXT], totals: { sellers: 2 } };
  // recent[0] is an OUTSIDE buyer's transfer; lastInbound is our own canary.
  // Only the canary's tx may render: a hash names its payer on chain.
  const rail = { recent: [{ tx: "https://example.com/tx/outside999", when: "2026-07-10T05:15:00Z", usd: 0.002, from: "0xabc", external: true }], lastInbound: { tx: "https://example.com/tx/abc123", when: "2026-07-10T04:15:00Z", usd: 0.001, internal: true } };
  const html = marketPage(c.key, "https://agent402.tools", { snapshot, rail, activity: null, wallet: c.wallet });
  ok(!html.includes("outside999"), `${c.key}: an outside buyer's tx is never rendered`);

  ok(html.includes(`Agent402 on ${CHAIN_PAGES[c.key].chainName}`) && !html.includes(`${CHAIN_PAGES[c.key].chainName} x402 marketplace`), `${c.key}: renders with the correct title`);
  ok(html.includes("is not affiliated with") || html.includes("not affiliated with, sponsored or endorsed"), `${c.key}: states independence under the H1`);
  ok(html.includes(`>${c.asset}<`) || html.includes(`${c.asset} on ${CHAIN_PAGES[c.key].chainName}`), `${c.key}: settles in ${c.asset}`);
  ok(html.includes(c.explorer), `${c.key}: correct explorer domain (${c.explorer}) rendered`);
  ok(html.includes("example.com/tx/abc123"), `${c.key}: real receipt tx link rendered, never invented`);

  // Network filter: the offNetwork (testnet/devnet) id must not qualify a
  // seller, and mainnet must.
  ok(marketSellers(c.key, snapshot).length === 2, `${c.key}: mainnet-network seller qualifies`);
  const offSnap = { sellers: [LOCAL, { ...EXT, networks: [c.offNetwork] }] };
  ok(marketSellers(c.key, offSnap).length === 1, `${c.key}: off-network (testnet/devnet) seller excluded`);

  // Null-activity honesty line: no scan yet for these chains, but the
  // caption must name THIS chain's explorer, never a hardcoded one.
  ok(html.includes("activity scan temporarily unavailable"), `${c.key}: honest null-activity line renders`);
  ok(!html.includes("stellar.expert") && !html.includes("allo.info"), `${c.key}: no leaked reference to another chain's explorer`);
}

// Per-seller activity scoping — the roster's "pick a seller to scope the charts"
// feature. Regression guard for the /base…/arbitrum/solana route that used to
// ignore ?seller= entirely (rendered THIS HOST no matter which seller you
// clicked). marketPage must honor selectedSeller: an external pick re-scopes the
// Activity label to the seller's host and its note names the seller's payTo; a
// local pick stays on THIS HOST; and an external pick with no scannable activity
// shows the honest per-seller "unavailable" line instead of the host's charts.
{
  const EXT = { origin: "https://ext1.example", displayName: "Ext One", homepage: "https://ext1.example", local: false, toolCount: 3, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0xabc0000000000000000000000000000000000abc" } };
  const snapshot = { sellers: [LOCAL, EXT] };
  const activity = { days: 30, buckets: [{ date: "2026-07-10", tx: 2, usd: 0.5, buyers: 1 }], totals: { tx: 2, usd: 0.5, buyers: 1 } };
  const base = (sel, act) => marketPage("base", "https://agent402.tools", { snapshot, rail: null, activity: act, selectedSeller: sel, wallet: "0x1111111111111111111111111111111111111111" });

  ok(/EXT1\.EXAMPLE · PAST 30 DAYS/.test(base({ local: false, host: "ext1.example", name: "Ext One" }, activity)), "base: external selectedSeller re-scopes the Activity label to the seller host");
  ok(base({ local: false, host: "ext1.example", name: "Ext One" }, activity).includes("this one advertised x402 payTo wallet"), "base: external scope note names the seller's payTo, not the host wallet");
  ok(/THIS HOST · PAST 30 DAYS/.test(base({ local: true }, activity)), "base: local selection keeps the Activity label on THIS HOST");
  ok(base({ local: false, host: "ext1.example", name: "Ext One" }, null).includes("activity unavailable for this seller"), "base: external pick with no scannable activity shows the honest per-seller unavailable line");
  // marketSellers passes payToByNetwork through so the route can resolve a
  // seller's on-chain address for the scan.
  const sellers = marketSellers("base", snapshot);
  ok(sellers.find((s) => !s.local)?.payToByNetwork?.["eip155:8453"] === "0xabc0000000000000000000000000000000000abc", "base: marketSellers exposes payToByNetwork for the route's activity scan");
}

// Robinhood is the one non-USDC rail — asset must read USDG everywhere, and
// USDC must never leak onto its page.
{
  const snapshot = { sellers: [LOCAL] };
  const html = marketPage("robinhood", "https://agent402.tools", { snapshot, rail: null, activity: null, wallet: "0x4444444444444444444444444444444444444444" });
  ok(html.includes("USDG"), "robinhood: USDG asset present");
  // Scoped to the page's own rail manifest + 402 accept sample - the shared
  // site chrome (ledgerShell's sitewide JSON-LD) legitimately mentions USDC
  // for the other six rails, so a blanket absence check would be wrong.
  ok(html.includes('"asset"</span>: "&lt;USDG token contract address&gt;"'), "robinhood: 402 accept sample names the USDG contract address, not a bare symbol");
  const manifestIdx = html.indexOf("NETWORK DETAILS");
  const manifestBlock = html.slice(manifestIdx, manifestIdx + 1600); // widened for the wires row (x402 + MPP) and the spacing tokens
  ok(manifestBlock.includes("USDG") && !manifestBlock.includes("USDC"), "robinhood: rail manifest asset row reads USDG, never USDC");
}

// Solana devnet specifically — the fact called out in the task: a devnet
// genesis-hash seller must never count as a mainnet Solana seller.
{
  const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
  const devnetSnap = { sellers: [LOCAL, { origin: "https://d.example", displayName: "Devnet Only", homepage: "https://d.example", local: false, networks: [SOLANA_DEVNET] }] };
  ok(marketSellers("solana", devnetSnap).length === 1, "solana: devnet-only seller excluded, only local qualifies");
}

// No wallet passed and no config default (these 5 have none) — the explorer
// link must fall back to the bare domain, never literally render "undefined".
{
  const html = marketPage("arbitrum", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, rail: null, activity: null });
  ok(!html.includes("undefined"), "arbitrum: missing wallet never renders the literal string 'undefined'");
  ok(html.includes('href="https://arbiscan.io"'), "arbitrum: explorer link falls back to the bare domain without a wallet");
}

// Switcher strip lists all 7 chains, with the current page marked active.
{
  const html = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, rail: null, activity: null });
  for (const key of Object.keys(CHAIN_PAGES)) ok(html.includes(`href="/${key}"`), `switcher strip links to /${key}`);
  ok(/base<\/a>/.test(html) && html.includes("var(--accent)"), "switcher strip marks the active chain");
}

// Provenance / sell-side copy is genuinely per-chain, not copy-pasted.
{
  const baseHtml = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, rail: null, activity: null });
  ok(baseHtml.includes("an x402 facilitator that supports Base verifies and settles") && !/Coinbase|CDP|PayAI|Solvador|GoPlausible|molandak|OpenZeppelin/.test(baseHtml.split("Sell on Base")[1] || ""), "base: sell copy is protocol-level and names no facilitator company");
  const solanaHtml = marketPage("solana", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, rail: null, activity: null });
  ok(solanaHtml.includes("@x402/svm"), "solana: sell copy names the SVM scheme package");
  const robinhoodHtml = marketPage("robinhood", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, rail: null, activity: null });
  ok(robinhoodHtml.includes("Global Dollar") && !robinhoodHtml.includes("ROBINHOOD_FACILITATOR_URL") && !robinhoodHtml.includes("operator-configured"), "robinhood: sell copy names the USDG domain and no host-only env var");
  ok(baseHtml !== solanaHtml && solanaHtml !== robinhoodHtml, "provenance/sell copy differs page to page, not templated identically");
}

// Seller card + roster transaction counts + panel endpoint parity (the market
// seller-detail feature). A leaderboard snapshot supplies per-seller settled
// counts joined by payTo; the card surfaces the SELECTED seller's own numbers
// (from the scoped activity), distinct from the chain-wide top cards.
{
  const EXT = { origin: "https://ext1.example", displayName: "Ext One", homepage: "https://ext1.example", local: false, toolCount: 3, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0xabc0000000000000000000000000000000000abc" } };
  const snapshot = { sellers: [LOCAL, EXT] };
  const leaderboardSnap = { leaderboard: [{ name: "Ext One", homepage: "https://ext1.example", wallet: "0xabc0000000000000000000000000000000000abc", wallets: ["0xabc0000000000000000000000000000000000abc"], callsSettled: 42, totalUsd: 3.5, uniqueBuyers: 7 }] };
  const activity = { days: 30, buckets: [{ date: "2026-07-08", tx: 5, usd: 0.5, buyers: 2 }], totals: { tx: 40, usd: 3.2, buyers: 6 } };
  const sel = { local: false, host: "ext1.example", name: "Ext One" };

  // The terminal row shows the settled-call count for a seller the leaderboard covers.
  const hostView = marketPage("base", "https://agent402.tools", { snapshot, rail: null, activity: null, leaderboardSnap, wallet: "0x1" });
  ok(/data-host="ext1\.example" data-calls="42"/.test(hostView) && /role="cell">42<\/span>/.test(hostView), "base: the terminal row shows the seller's settled-call count (42) from the leaderboard join");

  // Seller card renders the SELECTED seller's own numbers (from scoped activity).
  const cardView = marketPage("base", "https://agent402.tools", { snapshot, rail: null, activity, selectedSeller: sel, leaderboardSnap, wallet: "0x1" });
  ok(cardView.includes('id="seller-card"'), "base: seller card renders when a seller is selected");
  ok(cardView.includes("SETTLED CALLS") && cardView.includes("VOLUME") && cardView.includes("BUYERS") && cardView.includes("TOOLS"), "base: seller card has calls/volume/buyers/tools fields");
  ok(cardView.includes("0xabc0000000000000000000000000000000000abc"), "base: seller card shows the payTo");
  // Card headline uses the leaderboard stat (42), NOT the narrower on-chain scan
  // (40) — so the list and the card always show the same number for a seller.
  ok(/SETTLED CALLS[\s\S]{0,400}>42</.test(cardView), "base: seller card headline uses the leaderboard stat (42 calls), matching the roster");
  ok(!/SETTLED CALLS[\s\S]{0,140}>40</.test(cardView), "base: seller card headline does NOT fall back to the scoped on-chain total (40) when a leaderboard row exists");
  ok(/rolling\s+7d\s+totals/i.test(cardView), "base: seller card labels its window (rolling 7d) so leaderboard-scoped totals read honestly");

  // Panel endpoint output matches the in-page panel (same renderer).
  const panel = marketPanelHtml("base", { snapshot, activity, selectedSeller: sel, leaderboardSnap });
  ok(panel.includes('id="seller-card"') && panel.includes('id="activity"'), "base: marketPanelHtml returns the seller card + activity for the /panel endpoint");
  // The page serves the panel with its style attributes moved into the head (src/style-attributes.js).
  ok(cardView.includes(moveStyleAttributes(panel.trim()).html.slice(0, 200)), "base: page panel and endpoint panel render identically");
  // The /panel endpoint answers the panel with its style attributes moved to
  // data-style (a swapped-in style attribute is refused by the page policy),
  // and the switch script applies each data-style through the style object.
  {
    const moved = moveStyleAttributes(panel).html;
    ok(/\sstyle="/.test(panel) && !/\sstyle="/.test(moved) && /\sdata-style="/.test(moved), "base: the panel's style attributes leave the endpoint as data-style (control: the renderer writes style attributes)");
    const srv = serverSource();
    const route = srv.slice(srv.indexOf('app.get("/api/market/:chain/panel"'), srv.indexOf('app.get("/api/market/:chain/panel"') + 1500);
    ok(/const \{ html \} = moveStyleAttributes\(marketPanelHtml\(/.test(route), "server.js: /api/market/:chain/panel moves the panel's style attributes before it answers");
    const sw = readFileSync(new URL("../assets/js/market-seller-switch.js", import.meta.url), "utf8");
    ok(/querySelectorAll\('\[data-style\]'\)[\s\S]{0,120}style\.cssText=el\.getAttribute\('data-style'\)/.test(sw) && !/setAttribute\('style'/.test(sw), "market-seller-switch.js applies each data-style through the style object, never as an attribute");
  }

  // Fallback: a seller with NO leaderboard row falls back to the scoped on-chain
  // scan, and a capped scan is rendered as a floor ("40+") rather than a hard total.
  const EXT2 = { origin: "https://ext2.example", displayName: "Ext Two", homepage: "https://ext2.example", local: false, toolCount: 2, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0xdef0000000000000000000000000000000000def" } };
  const snapshot2 = { sellers: [LOCAL, EXT2] };
  const cappedActivity = { days: 30, truncated: true, buckets: [], totals: { tx: 40, usd: 3.2, buyers: 6 } };
  const sel2 = { local: false, host: "ext2.example", name: "Ext Two" };
  const fallbackCard = marketPanelHtml("base", { snapshot: snapshot2, activity: cappedActivity, selectedSeller: sel2, leaderboardSnap });
  ok(/SETTLED CALLS[\s\S]{0,400}>40\+</.test(fallbackCard), "base: no-leaderboard seller falls back to the on-chain total, marked a floor (40+) when the scan is capped");
  ok(/scan capped/i.test(fallbackCard), "base: capped on-chain fallback surfaces the 'scan capped' floor caveat on the card");

  // Host view (no selection) → no card, just activity.
  const hostPanel = marketPanelHtml("base", { snapshot, activity: null, selectedSeller: { local: true }, leaderboardSnap });
  ok(!hostPanel.includes('id="seller-card"'), "base: host view renders no seller card");
}

// Roster dedup — multiple crawled hosts that settle to the SAME leaderboard
// group (shared payTo, or distinct wallets the leaderboard grouped) collapse
// into ONE roster row, so the group's tx total isn't repeated per host.
{
  const payTo = "0xdup00000000000000000000000000000000dup0";
  const A = { origin: "https://a.example", displayName: "Svc A", homepage: "https://a.example", local: false, toolCount: 50, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": payTo } };
  const B = { origin: "https://svc-b.up.railway.app", displayName: "Svc B", homepage: "https://svc-b.up.railway.app", local: false, toolCount: 4, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": payTo } };
  const snapshot = { sellers: [LOCAL, A, B] };
  const leaderboardSnap = { leaderboard: [{ name: "Grouped", homepage: "https://a.example", wallet: payTo, wallets: [payTo], callsSettled: 999, totalUsd: 5, uniqueBuyers: 3 }] };
  const html = marketPage("base", "https://agent402.tools", { snapshot, rail: null, activity: null, leaderboardSnap, wallet: "0x1" });
  const stripped = html.replace(/&middot;|·/g, " ");
  ok((stripped.match(/data-calls="999"/g) || []).length === 1, "base: shared-wallet group's call total renders once, not per host");
  ok(stripped.includes("a.example"), "base: canonical host (real domain) survives the collapse");
  ok(!/svc-b\.up\.railway\.app/.test(stripped), "base: the platform-subdomain sibling is collapsed away, not a second row");
  ok(/\+1 more endpoint\b/.test(stripped), "base: collapsed sibling is disclosed as '+1 more endpoint', not hidden");
  // The host is not counted (its own card says NOT COUNTED): 1 group, not 2 hosts.
  ok(/SELLERS LISTED<\/div><div[^>]*>1</.test(html), "base: SELLERS count reflects the collapsed roster, host not counted (1 group, not 2 hosts)");
  ok(/host not counted/.test(html), "base: the SELLERS LISTED caption says the host is not counted");

  // Sellers with NO leaderboard row are the discovery long-tail — never grouped.
  const C1 = { origin: "https://c1.example", displayName: "C1", homepage: "https://c1.example", local: false, toolCount: 2, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0xc1000000000000000000000000000000000000c1" } };
  const C2 = { origin: "https://c2.example", displayName: "C2", homepage: "https://c2.example", local: false, toolCount: 2, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0xc2000000000000000000000000000000000000c2" } };
  const tailHtml = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL, C1, C2] }, rail: null, activity: null, leaderboardSnap: { leaderboard: [] }, wallet: "0x1" });
  ok(tailHtml.includes("c1.example") && tailHtml.includes("c2.example"), "base: no-leaderboard sellers stay individually listed (long-tail not collapsed)");
  ok(/SELLERS LISTED<\/div><div[^>]*>2</.test(tailHtml), "base: SELLERS count keeps ungrouped long-tail sellers distinct (2, host not counted)");
  // Another chain is not measured by the Base leaderboard: no Base tx under its name.
  const poly = marketPage("polygon", "https://agent402.tools", { snapshot: { sellers: [LOCAL, { ...A, networks: ["eip155:137"], payToByNetwork: { "eip155:137": payTo } }] }, rail: null, activity: null, leaderboardSnap, wallet: "0x1" });
  ok(!/999\s*tx/.test(poly.replace(/&middot;|·/g, " ")) && !/>999</.test(poly), "polygon: a Base-leaderboard figure never renders under Polygon");
  ok(/This table carries no per-seller settlement counts for Polygon\. Pick a seller to scan its Polygon wallet\./.test(poly) && !/measured on Base only/.test(poly) && /Sellers accepting Polygon/.test(poly), "polygon: the terminal caption says this table carries no per-seller counts, and claims nothing about other chains");
  {
    // A chain with a seller board of its own (Solana's, a ranked EVM chain's)
    // links it: "measured on Base only" was untrue there.
    const capOf = (html) => (html.match(/This table carries no per-seller settlement counts[^<]*(?:<a [^>]*>[^<]*<\/a>)?[^<]*/) || [""])[0];
    const sol = marketPage("solana", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, rail: null, activity: null });
    const celo = marketPage("celo", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, rail: null, activity: null });
    ok(/for Solana; Solana sellers are ranked by settled USDC on the <a href="\/leaderboard#solana"/.test(capOf(sol)) && !/Base only/.test(sol), `solana: the caption links the Solana board (${capOf(sol)})`);
    ok(/for Celo; Celo sellers are ranked by settled USDC on the <a href="\/leaderboard#celo"/.test(capOf(celo)) && !/Base only/.test(celo), `celo: the caption links the Celo board (${capOf(celo)})`);
    ok(chainBoardPath("polygon") === "" && chainBoardPath("base") === "" && chainBoardPath("solana") === "/leaderboard#solana" && chainBoardPath("celo") === "/leaderboard#celo", "a chain no board ranks links none");
    const was = { s: process.env.SOLANA_LEADERBOARD, c: process.env.CELO_BOARD };
    process.env.SOLANA_LEADERBOARD = "off"; process.env.CELO_BOARD = "off";
    try { ok(chainBoardPath("solana") === "" && chainBoardPath("celo") === "", "a board whose switch is off is not linked"); }
    finally { for (const [k, v] of [["SOLANA_LEADERBOARD", was.s], ["CELO_BOARD", was.c]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    const base = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, rail: null, activity: null });
    ok(/Calls are settled calls on Base/.test(base) && !/carries no per-seller settlement counts/.test(base), "control: Base keeps its measured caption");
  }
}

// Market filter bar — shared chain tabs + sort + search, wired client-side.
{
  const all = marketFilterBar(null, "https://agent402.tools");
  ok(/href="\/marketplace"/.test(all), "filter bar: All tab links to /marketplace");
  ok(/data-chain-tab="all"[^>]*class="[^"]*\bon\b/.test(all) || /class="[^"]*\bon\b[^"]*"[^>]*data-chain-tab="all"/.test(all), "filter bar: All tab is active in the all-chains view");
  ok(/href="\/base"/.test(all) && /href="\/robinhood"/.test(all), "filter bar: every chain tab is a link");
  const base = marketFilterBar("base", "https://agent402.tools");
  ok(/data-chain-tab="base"[^>]*\bon\b|\bon\b[^>]*data-chain-tab="base"/.test(base), "filter bar: Base tab active on the Base view");
  ok(/href="\/marketplace"/.test(base), "filter bar: All tab links back to /marketplace from a chain view");
  ok(/Sort/i.test(all), "filter bar: has a Sort control");
  // The roster lists SELLERS and sellers carry no category data — a Category
  // select would be a dead control, so the bar must not render one.
  ok(!/Category/i.test(all) && !/data-mfb-cat/.test(all), "filter bar: no dead Category control");
  // Sort options per the spec: most settled (default), volume, buyers, tools,
  // plus health (cheap — rows already carry routability).
  for (const v of ["calls", "usd", "buyers", "tools", "health"]) ok(all.includes(`option value="${v}"`), `filter bar: sort option '${v}' present`);
  // The wiring script ships as an external file (CSP hardening, 2026-08-16):
  // consumes data-mfb-sort + data-mfb-search over [data-mfb-row] rows,
  // reorders by moving existing nodes (appendChild) and toggles
  // style.display — never innerHTML.
  ok(all.includes('<script src="/js/market-filter-bar.js"></script>'), "filter bar: references the external wiring script");
  ok(filterBarScript.includes("select[data-mfb-sort]") && filterBarScript.includes("addEventListener('change'"), "filter bar: script wires the data-mfb-sort select");
  ok(filterBarScript.includes("input[data-mfb-search]") && filterBarScript.includes("addEventListener('input'"), "filter bar: script wires the data-mfb-search input");
  ok(filterBarScript.includes("data-mfb-row") && filterBarScript.includes("appendChild") && filterBarScript.includes("style.display"), "filter bar: script sorts/filters [data-mfb-row] rows via appendChild + style.display");
  ok(!filterBarScript.includes("innerHTML"), "filter bar: script never assigns innerHTML");
  // Execution-order guard — the bar renders ABOVE the roster, so a script
  // that queries [data-mfb-row] at parse time finds ZERO rows and its early
  // return dead-wires Sort/search on every load (the original bug). The row
  // lookup must be deferred to DOMContentLoaded: the wrapper must exist and
  // textually precede the row query it defers.
  const dclIdx = filterBarScript.indexOf("addEventListener('DOMContentLoaded'");
  ok(dclIdx !== -1 && dclIdx < filterBarScript.indexOf("querySelectorAll('[data-mfb-row]')"), "filter bar: row lookup is deferred to DOMContentLoaded, not run at parse time");
}

// Roster rows carry the numeric data-* payload the filter bar script sorts on
// — on BOTH the all-chains <tr> rows and the per-chain compact rows.
{
  const EXT = { origin: "https://ext1.example", displayName: "Ext One", homepage: "https://ext1.example", local: false, toolCount: 3, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0xabc0000000000000000000000000000000000abc" } };
  const leaderboardSnap = { leaderboard: [{ name: "Ext One", homepage: "https://ext1.example", wallet: "0xabc0000000000000000000000000000000000abc", wallets: ["0xabc0000000000000000000000000000000000abc"], callsSettled: 42, totalUsd: 3.5, uniqueBuyers: 7 }] };
  const allHtml = marketPage(null, "https://agent402.tools", { snapshot: { sellers: [LOCAL, EXT] }, leaderboardSnap });
  ok(/<div data-mfb-row data-local="0" data-health="1" data-calls="42" data-usd="3\.5" data-buyers="7" data-tools="3"/.test(allHtml), "all view: roster row carries numeric data-calls/usd/buyers/tools attributes");
  ok(/<div data-mfb-row data-local="1"/.test(allHtml), "all view: local row is marked data-local=1 (stays pinned through client sorts)");
  // A chain page lists its sellers in the market terminal, which sorts and
  // searches its own rows: no [data-mfb-row] rows, and no Sort/search
  // controls or wiring script rendered dead above it. The chain tabs and the
  // legend stay.
  const many = Array.from({ length: 14 }, (_, i) => ({ origin: `https://e${i}.example`, displayName: `E${i}`, homepage: `https://e${i}.example`, local: false, toolCount: i, routable: true, networks: ["eip155:8453"], payToByNetwork: {} }));
  const chainHtml = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL, ...many] }, rail: null, activity: null, wallet: "0x1" });
  ok(/data-t-row data-host="e13\.example" data-calls="0" data-usd="0"\s+data-buyers="0" data-tools="13"/.test(chainHtml), "chain view: the terminal row carries the numeric data-* payload its own script sorts on");
  // (`tr[data-mfb-row]` also appears as a selector in the shared chrome CSS; only an element is a row.)
  ok(!/<(a|div|tr) data-mfb-row/.test(chainHtml) && !/data-mfb-sort/.test(chainHtml) && !/data-mfb-search/.test(chainHtml), "chain view: no roster rows and no dead Sort/search controls");
  ok(!chainHtml.includes('<script src="/js/market-filter-bar.js"></script>'), "chain view: the filter-bar wiring script is not emitted where it has no rows");
  ok(/data-chain-tab="base"[^>]*\bon\b|\bon\b[^>]*data-chain-tab="base"/.test(chainHtml) && /class="mfb-legend"/.test(chainHtml), "chain view: the chain tabs and the legend stay");
}

// Roster row cap (speed P0) — the all-chains roster renders at most
// ALL_ROW_CAP (100) rows by default with an honest cap note + ?all=1 escape;
// all:true renders every deduped seller. Counts, JSON-LD and the SELLERS card
// stay on the FULL roster either way.
{
  const many = Array.from({ length: 120 }, (_, i) => ({ origin: `https://s${i}.example`, displayName: `Seller ${i}`, homepage: `https://s${i}.example`, local: false, toolCount: 1, routable: true, networks: ["eip155:8453"], payToByNetwork: {} }));
  const snapshot = { sellers: [LOCAL, ...many] }; // 121 deduped sellers
  const capped = marketPage(null, "https://agent402.tools", { snapshot, leaderboardSnap: { leaderboard: [] } });
  // Count `<div data-mfb-row` (not the bare attribute — the filter-bar script
  // legitimately mentions the attribute name once in its querySelectorAll).
  // THIS HOST is PINNED at the top: the cap applies to the RANKED (non-local)
  // sellers only, so the roster renders the pinned local row + top-100 ranked =
  // 101 rows, and the note counts INDEPENDENT sellers (120 of the 121, since
  // one is the pinned host).
  ok((capped.match(/<div data-mfb-row/g) || []).length === 101, `all view: cap renders pinned local + top 100 ranked (got ${(capped.match(/<div data-mfb-row/g) || []).length})`);
  ok(capped.includes("<span>this host pinned</span><span>top 100 of 120 independent sellers</span>"), "all view: cap note discloses the pin + truncation honestly");
  ok(capped.includes('href="/marketplace?all=1"'), "all view: cap note links the ?all=1 escape hatch");
  ok(/<div data-mfb-row data-local="1"/.test(capped), "all view: the local seller survives the cap (ranked or appended, never dropped)");
  ok(/SELLERS LISTED<\/div><div[^>]*>120</.test(capped), "all view: SELLERS LISTED card counts the full roster (120 independent sellers, host not counted), not the capped table");
  const full = marketPage(null, "https://agent402.tools", { snapshot, leaderboardSnap: { leaderboard: [] }, all: true });
  ok((full.match(/<div data-mfb-row/g) || []).length === 121, `all view: all:true renders every roster row (got ${(full.match(/<div data-mfb-row/g) || []).length})`);
  ok(!full.includes("top 100 of"), "all view: no cap note when the full roster is rendered");
}

// All-chains view — marketPage(null, …) renders the unified "The x402
// marketplace" directory instead of a chain-scoped page: neutral header +
// positioning line, the filter bar with All active, a seller roster over
// EVERY seller (not chain-filtered) with an added Chain column, and none of
// the chain-specific extras (receipt strip / per-seller activity / sell copy).
{
  const LOCAL = { local: true, displayName: "Agent402.Tools", homepage: "https://agent402.tools", toolCount: 1431, routable: true, networks: ["eip155:8453"] };
  const EXT = { origin: "https://ext.example", displayName: "Ext", homepage: "https://ext.example", local: false, toolCount: 3, routable: true, networks: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"], payToByNetwork: {} };
  const snapshot = { sellers: [LOCAL, EXT] };
  ok(marketSellersAll(snapshot).length === 2, "marketSellersAll returns every seller regardless of chain");
  const html = marketPage(null, "https://agent402.tools", { snapshot, leaderboardSnap: { leaderboard: [] } });
  ok(/The x402 <span[^>]*>marketplace/.test(html) || />The x402 marketplace/.test(html), "all view: header is 'The x402 marketplace'");
  ok(/neutral x402 index/i.test(html), "all view: keeps the neutral-index positioning line");
  ok(/data-chain-tab="all"/.test(html), "all view: renders the filter bar");
  ok(/Chain<\/th>|>Chain</.test(html), "all view: seller list has a Chain column");
  ok(!/first settlement|verify on/.test(html), "all view: no per-chain receipt/verify extras");

  // THIS HOST presents itself like any other seller: its 8 rails fill the
  // Chain column (never a dash) and its own leaderboard row supplies the tx
  // count when the route passes our wallet.
  const LOCAL8 = { ...LOCAL, networks: ["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "eip155:137", "eip155:42161", "eip155:143", "stellar:pubnet", "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=", "eip155:4663"] };
  const OUR_WALLET = "0xfeda7403aabe9a492ed70e810b396d8548a4a022";
  const selfLb = { leaderboard: [{ name: "Agent402.Tools", homepage: "https://agent402.tools", wallet: OUR_WALLET, wallets: [OUR_WALLET], callsSettled: 9876, totalUsd: 42.5, uniqueBuyers: 55 }] };
  const selfHtml = marketPage(null, "https://agent402.tools", { snapshot: { sellers: [LOCAL8, EXT] }, leaderboardSnap: selfLb, wallet: OUR_WALLET });
  ok(/Base\s*<[^>]*>\s*\+7|Base<\/[^>]+>[^<]*\+7|Base[^<]*\+7/.test(selfHtml.replace(/\s+/g, " ")), "all view: THIS HOST's Chain cell shows its rails (Base +7), not a dash");
  ok(/9,876\s*tx on-chain, our own runs included/.test(selfHtml.replace(/&middot;|·/g, " ")), "all view: THIS HOST's row carries its own leaderboard tx count, labelled as including our own runs");
  // No wallet passed → honest silence (no invented number), never a crash.
  const noWallet = marketPage(null, "https://agent402.tools", { snapshot: { sellers: [LOCAL8, EXT] }, leaderboardSnap: selfLb });
  ok(!/9,876\s*tx/.test(noWallet), "all view: without a route wallet the local row shows no tx (honest omission)");

  // THIS HOST is PINNED at the top (owner call 2026-07-21): even an external
  // seller with far more settled calls renders BELOW the pinned host row. The
  // pin is transparency (badge + tint + note), not a volume-ranking claim;
  // external sellers stay ranked among themselves.
  const BIGEXT = { origin: "https://big.example", displayName: "Big Ext", homepage: "https://big.example", local: false, toolCount: 5, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0xb1g0000000000000000000000000000000000b1g" } };
  const bigLb = { leaderboard: [
    { name: "Big Ext", homepage: "https://big.example", wallet: "0xb1g0000000000000000000000000000000000b1g", wallets: ["0xb1g0000000000000000000000000000000000b1g"], callsSettled: 50000, totalUsd: 100, uniqueBuyers: 9 },
    { name: "Agent402.Tools", homepage: "https://agent402.tools", wallet: OUR_WALLET, wallets: [OUR_WALLET], callsSettled: 9876, totalUsd: 42.5, uniqueBuyers: 55 },
  ] };
  const ranked = marketPage(null, "https://agent402.tools", { snapshot: { sellers: [LOCAL8, BIGEXT] }, leaderboardSnap: bigLb, wallet: OUR_WALLET });
  // Compare ROW positions ("THIS HOST" also appears in the subtitle above the
  // table, so anchor on the local row's data attribute instead).
  ok(ranked.indexOf('data-local="1"') < ranked.indexOf("Big Ext"), "all view: THIS HOST is PINNED above a busier external seller (badge/tint mark it, not a ranking claim)");
}

// All-view roster dedup — marketPageAll resolves a seller's payTo by walking
// EVERY network in payToByNetwork (Object.values), unlike the per-chain
// roster which is scoped to one network via C.isNetwork. Exercise that with
// two sellers that share a settlement payTo but advertise it under DIFFERENT
// networks, so the collapse can only work if the all-view actually checks
// every network rather than just the first/matching one.
{
  const payTo = "0xdupmulti0000000000000000000000000dupm";
  const A = { origin: "https://amulti.example", displayName: "Multi A", homepage: "https://amulti.example", local: false, toolCount: 50, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": payTo } };
  const B = { origin: "https://svc-b-multi.up.railway.app", displayName: "Multi B", homepage: "https://svc-b-multi.up.railway.app", local: false, toolCount: 4, routable: true, networks: ["eip155:137"], payToByNetwork: { "eip155:137": payTo } };
  const snapshot = { sellers: [LOCAL, A, B] };
  const leaderboardSnap = { leaderboard: [{ name: "Grouped Multi", homepage: "https://amulti.example", wallet: payTo, wallets: [payTo], callsSettled: 777, totalUsd: 8, uniqueBuyers: 5 }] };
  const html = marketPage(null, "https://agent402.tools", { snapshot, leaderboardSnap });
  const stripped = html.replace(/&middot;|·/g, " ");

  ok((stripped.match(/777\s*tx/g) || []).length === 1, "all view: shared-payTo group (advertised on two different networks) renders its tx total once, not per host");
  ok(stripped.includes("amulti.example"), "all view: canonical host (real domain) survives the multi-network collapse");
  ok(!/svc-b-multi\.up\.railway\.app/.test(stripped), "all view: the platform-subdomain sibling on the OTHER network is collapsed away, not a second row");
  ok(/\+1 more endpoint\b/.test(stripped), "all view: collapsed sibling is disclosed as '+1 more endpoint', not hidden");
  ok(/SELLERS LISTED<\/div><div[^>]*>1</.test(html), "all view: SELLERS count reflects the collapsed roster (1 group, host not counted)");
}

// /marketplace + per-chain filter bar — the chain views must now carry the
// shared filter bar (Task 3) so a visitor can jump straight to /marketplace
// or another chain without going back through the switcher strip.
{
  const snapshot = { sellers: [{ local: true, displayName: "Agent402.Tools", homepage: "https://agent402.tools", toolCount: 1431, routable: true, networks: ["eip155:8453"] }] };
  const baseView = marketPage("base", "https://agent402.tools", { snapshot, rail: null, activity: null });
  ok(/data-chain-tab="base"[^>]*\bon\b|\bon\b[^>]*data-chain-tab="base"/.test(baseView), "chain view: filter bar present with Base active");
  ok(/href="\/marketplace"/.test(baseView), "chain view: filter bar links back to /marketplace");
}

// Nav collapse (Task 5) — the site chrome carries ONE "Marketplace" entry
// pointing at /marketplace (chains as its dropdown); the old separate "index"
// trigger/panel and its /index links are gone from nav + footer. The word
// "index" may only survive in body positioning copy ("the neutral x402 index").
{
  const html = marketPage(null, "https://agent402.tools", { snapshot: { sellers: [] }, leaderboardSnap: { leaderboard: [] } });
  ok(/href="\/marketplace"[^>]*>\s*[Mm]arketplace/.test(html) || />Marketplace<\/a>/.test(html), "nav: single Marketplace entry → /marketplace");
  ok(!/>index<\/a>/i.test(html.replace(/neutral x402 index/gi, "")), "nav/footer: no user-facing 'index' link");
  ok(/href="\/base"/.test(html), "nav: chain links still reachable (dropdown)");
  ok(/href="\/leaderboard"/.test(html), "nav/footer: leaderboard link survives the index-panel merge");
  ok(!/href="\/index"/.test(html) && !/href="\/marketplaces"/.test(html), "nav/footer: no links to the old /index or /marketplaces URLs");
}

// Sitemap + canonical (Task 7) — the sitemaps must list the unified
// /marketplace surface and must NOT list the legacy /index or /marketplaces
// URLs (both 301 to /marketplace now; a sitemap must never list URLs that
// redirect). Exact-string checks so the legit /api/index JSON endpoint in the
// monolith sitemap doesn't false-positive the /index assertion.
{
  const BASE = "https://agent402.tools";
  for (const [label, xml] of [["sitemap-pages", sitemapPages(BASE, {})], ["sitemap.xml", sitemapXml(BASE, {})]]) {
    ok(xml.includes(`${BASE}/marketplace</loc>`), `${label}: /marketplace listed`);
    ok(!xml.includes(`${BASE}/index</loc>`), `${label}: legacy /index dropped (it 301s)`);
    ok(!xml.includes(`${BASE}/marketplaces</loc>`), `${label}: legacy /marketplaces dropped (it 301s)`);
  }
  // llms.txt is a machine surface too — it must not point agents at the 301s.
  const llms = llmsTxt(BASE, {});
  ok(![`${BASE}/index)`, `${BASE}/marketplaces)`, "](/index)", "](/marketplaces)"].some((l) => llms.includes(l)), "llms.txt: no links to the legacy /index or /marketplaces URLs");

  // The all-chains view is self-canonical to /marketplace; per-chain pages
  // stay self-canonical (spot-check /base).
  const allHtml = marketPage(null, BASE, { snapshot: { sellers: [] }, leaderboardSnap: { leaderboard: [] } });
  ok(allHtml.includes(`<link rel="canonical" href="${BASE}/marketplace">`), "all view: canonical is /marketplace");
  const baseHtml = marketPage("base", BASE, { snapshot: { sellers: [] }, rail: null, activity: null });
  ok(baseHtml.includes(`<link rel="canonical" href="${BASE}/base">`), "chain view: /base stays self-canonical");
  {
    const note = (baseHtml.match(/<p id="base-report"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "";
    ok(/^<a [^>]*href="https:\/\/[^"]+\/reports\/where-agent-payments-settle"/.test(note) && /using data from the 7 days to December 21, 2026\. Market data and analysis, not investment advice\.$/.test(note), "chain view: /base links the settlement report, with its data window and the not-advice line");
    ok(baseHtml.indexOf('id="base-report"') > baseHtml.indexOf("</section>", baseHtml.indexOf('id="sellers"')) && baseHtml.indexOf('id="base-report"') < baseHtml.indexOf("machine-readable"), "chain view: the report line stands beside the page's sources, outside the seller list");
    ok(!marketPage("polygon", BASE, { snapshot: null, rail: null, activity: null, wallet: "0x1111111111111111111111111111111111111111" }).includes('id="base-report"'), "control: no other chain page carries it");
  }

  // The chain pages' breadcrumb JSON-LD and the /.well-known/x402 manifest are
  // machine surfaces too — they must point at /marketplace, not the 301s.
  ok(baseHtml.includes(`"item":"${BASE}/marketplace"`), "chain view: breadcrumb JSON-LD points at /marketplace, not /index");
  ok(!baseHtml.includes(`"item":"${BASE}/index"`), "chain view: breadcrumb JSON-LD has no /index item");
  const manifest = serviceManifest({ baseUrl: BASE, network: "base", networks: ["base"], wallet: "0x1", walletName: "t", catalog: {}, toolCount: 0, powSlugs: [], powDifficulty: 20, prices: [] });
  ok(manifest.discovery.sellerIndexHtml === `${BASE}/marketplace`, ".well-known/x402: sellerIndexHtml points at /marketplace, not the /index 301");
}

// Economy strip (Task 8) — marketPageAll accepts an optional economySnap and
// renders a compact stats strip whose container carries id="economy" (the
// /economy + /x402-economy 301s land on /marketplace#economy, so the anchor
// must exist when a snapshot renders; the footer's own Economy link was
// removed 2026-07-29 as duplicative of the Marketplace link beside it). Bound to x402EconomySnapshot()'s REAL shape — totals.last7d
// {settlements, payers, merchants, volumeUsd} + totals.last30d {settlements} —
// defensively: a missing field drops its cell, never NaN/undefined text.
{
  const AT = "https://agent402.tools";
  const baseOpts = { snapshot: { sellers: [] }, leaderboardSnap: { leaderboard: [] } };
  const economySnap = { totals: { last7d: { settlements: 12345, payers: 734, merchants: 41, volumeUsd: 987.65 }, last30d: { settlements: 54321 } } };
  const html = marketPage(null, AT, { ...baseOpts, economySnap });
  ok(/id="economy"/.test(html), 'all view: economy strip container carries id="economy" (closes the /marketplace#economy anchor)');
  ok(/12,345/.test(html) && /54,321/.test(html), "all view: strip renders 7d + 30d settlements from totals");
  ok(/>734</.test(html), "all view: strip renders 7d unique payers");
  ok(/\$987\.65/.test(html), "all view: strip renders 7d volume in USD");
  ok(/>41</.test(html), "all view: strip renders 7d settling sellers (merchants)");

  // Partial snapshot: only one numeric field → that cell renders, the rest are
  // omitted; the strip region must never contain NaN/undefined text.
  const partial = marketPage(null, AT, { ...baseOpts, economySnap: { totals: { last7d: { settlements: 99 } } } });
  const stripAt = partial.indexOf('id="economy"');
  const stripRegion = partial.slice(stripAt, stripAt + 3000);
  ok(stripAt !== -1 && /(>|\b)99</.test(stripRegion), "all view: partial snapshot still renders its one real field");
  ok(!/NaN|undefined/.test(stripRegion), "all view: partial snapshot never renders NaN/undefined in the strip");

  // Snapshot present but no usable numbers (all queries errored → totals {}):
  // the anchor still exists (the three surfaces link to it) with an honest
  // "unavailable" line, no fabricated zeros.
  const empty = marketPage(null, AT, { ...baseOpts, economySnap: { totals: {}, errors: ["daily: boom"] } });
  ok(/id="economy"/.test(empty) && /unavailable/i.test(empty), "all view: errored snapshot keeps the anchor with an honest unavailable line");

  // No snapshot at all → honest omission: no strip, no crash.
  const noEcon = marketPage(null, AT, baseOpts);
  ok(typeof noEcon === "string" && noEcon.length > 0, "all view: no economy snapshot → page still renders (no crash)");
  ok(!/id="economy"/.test(noEcon), "all view: no economy snapshot → no strip rendered (honest omission)");
}

// --- marketOperatorCount: nav dropdown and roster must speak the same unit ---
// Three sellers on Base, two settling to ONE leaderboard wallet group -> the
// roster collapses them to one row, so the count must be 2, not 3 (the
// "dropdown says 1,554, page says 843" regression class).
{
  const { marketOperatorCount } = await import("../src/market-page.js");
  const W1 = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const mk = (host, wallet) => ({ origin: `https://${host}`, displayName: host, homepage: `https://${host}`, local: false, toolCount: 1, routable: true, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": wallet } });
  const snapshot = { sellers: [mk("a.example", W1), mk("b.example", W1), mk("c.example", "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")] };
  const lb = { leaderboard: [{ wallet: W1, callsSettled: 5, totalUsd: 1, uniqueBuyers: 2 }] };
  ok(marketOperatorCount("base", snapshot, lb) === 2, "grouped wallets collapse in the operator count (2, not 3)");
  ok(marketOperatorCount("base", snapshot, null) === 3, "no leaderboard -> no grouping evidence -> all count");
  ok(marketOperatorCount(null, snapshot, lb) === 2, "all-chains view collapses the same way");
}

// --- Per-chain roster cap: a busy chain must not render its full roster
// unconditionally (measured live on /base: 1,125 sellers -> a 700KB+ page,
// 56,000px of desktop scroll, 7,500+ DOM nodes before "Sell on Base" is even
// reachable). Mirrors marketPageAll's already-proven ALL_ROW_CAP=100 pattern;
// 400 here must match market-page.js's own (unexported) TERMINAL_ROW_CAP.
{
  const ROW_CAP = 400;
  const many = Array.from({ length: 450 }, (_, i) => ({
    origin: `https://seller${i}.example`, displayName: `Seller ${i}`, homepage: `https://seller${i}.example`,
    local: false, toolCount: 1, routable: true, networks: ["eip155:8453"],
  }));
  const snapshot = { sellers: [LOCAL, ...many] };
  const rowCount = (html) => (html.match(/data-t-row data-host=/g) || []).length;

  const capped = marketPage("base", "https://agent402.tools", { snapshot, rail: null, activity: null, wallet: "0x1111111111111111111111111111111111111111" });
  // The pinned host row rides above the cap: ROW_CAP independent sellers plus the host.
  ok(rowCount(capped) === ROW_CAP + 1, `the terminal caps at ${ROW_CAP} independent rows plus the host (got ${rowCount(capped)})`);
  ok(/showing the top 400 of 450 sellers/.test(capped), "cap note states the true total (450), not the capped count");
  ok(/class="t-name" title="the name this seller publishes">Seller 0</.test(capped), "terminal rows carry the seller's published name beside its host");
  ok(!/class="t-name"[^>]*>agent402\.tools</.test(capped), "the host row repeats no name mark");
  ok(/href="\/base\?all=1"/.test(capped), "cap note links to this chain's own ?all=1, not /marketplace");
  ok(/SELLERS LISTED[\s\S]{0,200}>450</.test(capped), "SELLERS LISTED stat stays the full honest count (450 independent sellers, host not counted), unaffected by the render cap");

  const uncapped = marketPage("base", "https://agent402.tools", { snapshot, rail: null, activity: null, wallet: "0x1111111111111111111111111111111111111111", all: true });
  ok(rowCount(uncapped) === 451, `?all=1 renders every seller (got ${rowCount(uncapped)}, want 451)`);
  ok(!/showing the top/.test(uncapped), "?all=1 shows no cap note");
}

// --- MPP badge: a seller whose live paywall probe found a native MPP
// challenge (WWW-Authenticate: Payment, see isMppChallenge in x402-index.js)
// gets an "MPP" tag next to its name. null/false/absent must render nothing -
// this is a live-verified signal, never a default-on claim.
{
  const mkSeller = (host, mpp) => ({ origin: `https://${host}`, displayName: host, homepage: `https://${host}`, local: false, toolCount: 3, routable: true, networks: ["eip155:8453"], mpp });
  const snapshot = { sellers: [LOCAL, mkSeller("mpp-yes.example", true), mkSeller("mpp-no.example", false), mkSeller("mpp-unprobed.example", null), mkSeller("mpp-absent.example", undefined)] };

  // All-chains view.
  const allHtml = marketPage(null, "https://agent402.tools", { snapshot, leaderboardSnap: { leaderboard: [] } });
  ok(/mpp-yes\.example[\s\S]{0,120}class="mlr-mpp"/.test(allHtml), "all view: seller with mpp:true gets the MPP badge");
  ok(!new RegExp('mpp-no\\.example[\\s\\S]{0,120}class="mlr-mpp"').test(allHtml), "all view: seller with mpp:false gets no badge");
  ok(!new RegExp('mpp-unprobed\\.example[\\s\\S]{0,120}class="mlr-mpp"').test(allHtml), "all view: never-probed (null) seller gets no badge, not a false positive");
  ok(!new RegExp('mpp-absent\\.example[\\s\\S]{0,120}class="mlr-mpp"').test(allHtml), "all view: seller with no mpp field at all gets no badge (undefined !== true)");
  ok(!allHtml.includes('Agent402.Tools (agent402.base.eth)<span class="mlr-mpp"') && !/THIS HOST<\/span>\s*<span class="mlr-mpp"/.test(allHtml), "all view: THIS HOST row (mpp never set) carries no badge either");

  // Per-chain view: the terminal row carries the mark beside the host.
  const many = Array.from({ length: 13 }, (_, i) => mkSeller(`e${i}.example`, i === 0 ? true : false));
  const chainHtml = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL, ...many] }, rail: null, activity: null, wallet: "0x1" });
  const hostCell = (html, host) => { const i = html.indexOf(`<span class="t-host" title="${host}">${host}</span>`); return i < 0 ? "" : html.slice(i, html.indexOf("</span>\n", i + host.length + 8)); };
  ok(/class="t-mark" title="Also reachable over the native MPP wire">MPP</.test(hostCell(chainHtml, "e0.example")), "chain view: mpp:true seller's terminal row carries the MPP mark");
  ok(!/MPP/.test(hostCell(chainHtml, "e1.example")), "chain view: mpp:false seller's terminal row carries no MPP mark");
  ok(!/t-mark/.test(hostCell(chainHtml, "agent402.tools")), "chain view: the host row carries no mark");
  // The dispatch verdict rides the row the same way, with its reason in the title.
  const verdictHtml = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL,
    { ...mkSeller("eligible.example", false), routerDispatchEligible: true, routerDispatchReason: "eligible", routerDispatchByChain: { base: { eligible: true, reason: "eligible" } } },
    { ...mkSeller("nonet.example", false), routerDispatchEligible: false, routerDispatchReason: "network_unknown", routerDispatchByChain: { base: { eligible: false, reason: "network_unknown" } } },
    mkSeller("unlabelled.example", false)] }, rail: null, activity: null, wallet: "0x1" });
  ok(/class="t-mark is-on" title="the router will buy from this seller \(eligible\)">router buys</.test(hostCell(verdictHtml, "eligible.example")), "chain view: an eligible seller's row carries the dispatch mark");
  ok(/class="t-mark" title="the router does not buy from this seller now: network unknown">router skips</.test(hostCell(verdictHtml, "nonet.example")), "chain view: a non-eligible seller's row names the reason in the mark's title");
  ok(!/dispatch/.test(hostCell(verdictHtml, "unlabelled.example")), "chain view: a seller the handler did not label gets no dispatch mark");
}

// The local roster row must never render the host-card figures object as its
// label or seller link (it shipped as ?seller=[object Object] on every chain).
{
  const hostFigs = { external30d: { settlements: 3, buyers: 2 }, externalAllTime: { settlements: 9, buyers: 4 } };
  const EXT = { origin: "https://ext1.example", displayName: "Ext One", homepage: "https://ext1.example", local: false, toolCount: 3, routable: true, networks: ["eip155:8453"] };
  const html = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL, EXT] }, rail: null, activity: null, wallet: "0x1", host: hostFigs });
  ok(!html.includes("[object Object]") && !html.includes("object%20Object"), "chain page: no [object Object] in roster labels or links");
  ok(html.includes('href="/base#detail"'), "chain page: the local terminal row links to the chain page itself");
  ok(html.includes("?seller=ext1.example#detail"), "chain page: external terminal rows link by origin host");
}

// Derived claims on the chain pages: payable count, terminal seller count,
// crawl cadence, buyer-side gas, and the removal policy.
{
  const { catalogPayableOn } = await import("../src/market-page.js");
  const { marketTerminalHtml, TERMINAL_CSS } = await import("../src/market-terminal.js");
  const { crawlIntervalLabel } = await import("../src/crawl-cadence.js");
  const defs = [{ slug: "a" }, { slug: "mem", identityBound: true }, { slug: "rep", longRunning: true }, { slug: "only", onlyNetworks: ["eip155:8453"] }];
  const sol = catalogPayableOn(defs, CHAIN_PAGES.solana.caip2);
  const base = catalogPayableOn(defs, CHAIN_PAGES.base.caip2);
  const poly = catalogPayableOn(defs, CHAIN_PAGES.polygon.caip2);
  ok(sol.payable === 1 && sol.total === 4, `solana: identity-bound, long-running and network-pinned tools are not payable there (got ${sol.payable}/${sol.total})`);
  ok(base.payable === 4 && poly.payable === 3, "EVM rails take identity-bound and long-running tools; a pinned tool only on its own network");
  const solPage = marketPage("solana", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, payable: sol });
  ok(/1 of <a href="\/tools">our 4 tools<\/a> take USDC on Solana/.test(solPage) && !/Every one of/.test(solPage), "solana page states the derived payable count, never 'every tool'");
  const polyPage = marketPage("polygon", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, payable: poly });
  ok(/3 of <a href="\/tools">our 4 tools<\/a> take USDC on Polygon \(1 tool is offered on Base only\)/.test(polyPage) && !/EVM rails only/.test(polyPage), "an EVM chain page names the real reason (a route offered on Base only), never 'EVM rails only'");
  ok(/\(2 identity-bound or long-running tools settle on EVM chains only; 1 tool is offered on Base only\)/.test(solPage), "solana page names both reasons with their counts");
  // A tool a credits key alone pays for: by its property, never by its name.
  const mixed = catalogPayableOn([{ slug: "a" }, { slug: "b" }, { slug: "keyed", creditsOnly: true }], CHAIN_PAGES.base.caip2);
  const mixedPage = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, payable: mixed });
  ok(mixed.payable === 2 && mixed.total === 2 && mixed.creditsOnly === 1 && /Every one of <a href="\/tools">our 2 wallet-paid tools<\/a> takes USDC on Base/.test(mixedPage) && /"numberOfItems":2/.test(mixedPage), "a tool that takes only a credits key is not counted as taking USDC");
  ok(/Every one of <a href="\/tools">our 1 tools<\/a>/.test(marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, payable: catalogPayableOn([{ slug: "a" }], CHAIN_PAGES.base.caip2) })), "...and with no such tool the sentence says tools");
  { // Card first while credits are sold.
    const was = { ...process.env }; process.env.CREDITS_SALES = "on"; process.env.STRIPE_SECRET_KEY = "sk_test_x"; process.env.STRIPE_WEBHOOK_SECRET = "whsec_x";
    const sold = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, payable: mixed });
    process.env = was;
    ok(/paid by card with <a href="\/credits">prepaid credits<\/a>, or from a wallet in USDC on Base/.test(sold) && !/The wallet is the account/.test(sold), "credits on sale: the chain page names the card first");
    ok(/The wallet is the account/.test(mixedPage), "control: credits off, it names the wallet alone");
  }
  const unknown = marketPage("solana", "https://agent402.tools", { snapshot: { sellers: [LOCAL] } });
  ok(!/Every one of|of <a href="\/tools">our/.test(unknown), "without derived figures the page claims no count");

  const rows = Array.from({ length: 3 }, (_, i) => ({ host: `h${i}.example`, calls: 5, usd: 1, buyers: 2, tools: 1, routable: true }));
  const capped = marketTerminalHtml({ chainName: "Base", rows, totalSellers: 1234 });
  ok(/SELLERS<\/span>3 of 1,234/.test(capped) && /data-t-count>3 of 1,234</.test(capped), "terminal: a capped roster says shown of total, never the cap as the count");
  ok(/SELLERS<\/span>3</.test(marketTerminalHtml({ chainName: "Base", rows, totalSellers: 3 })), "terminal: an uncapped roster shows the bare count");
  const unmeasured = marketTerminalHtml({ chainName: "Polygon", rows, measured: false });
  ok(!/role="cell">5</.test(unmeasured) && /role="cell">-</.test(unmeasured), "terminal: an unmeasured rail renders '-' for calls, volume and buyers, not a figure");

  const html = marketPage("polygon", "https://agent402.tools", { snapshot: { sellers: [LOCAL] } });
  ok(!/hourly/i.test(html) && html.includes(crawlIntervalLabel()), "chain page: crawl cadence derived from the crawler's constant, never typed as hourly");
  for (const k of Object.keys(CHAIN_PAGES)) ok(!/(gas|fees) sponsored/.test(sellParagraphHtml(CHAIN_PAGES[k])), `${k}: sell copy describes no third-party fee policy`);
  ok(/buyer gas/.test(html) && !/>gas</.test(html), "rail manifest scopes gas to the buyer");
  const all = marketPage(null, "https://agent402.tools", { snapshot: { sellers: [LOCAL] } });
  ok(!/drops out on its own/.test(all) && !/no removal on request/.test(all), "marketplace: no removal claim the operator removal path contradicts");
}

// --- One per-chain seller count: nav, /marketplace grid, chain page card and
// terminal all read marketOperatorCount, host excluded. Optimism sellers share
// a payTo with a Base leaderboard wallet group; the Optimism page lists one row
// per origin, so the count must too (the "page 209, nav 10" regression).
{
  const { marketOperatorCount } = await import("../src/market-page.js");
  const G = "0x" + "9".repeat(40);
  const mk = (host, nets, wallet) => ({ origin: `https://${host}`, displayName: host, homepage: `https://${host}`, local: false, toolCount: 2, routable: true, networks: nets, payToByNetwork: Object.fromEntries(nets.map((n) => [n, wallet])) });
  const LOC = { ...LOCAL, networks: ["eip155:8453", "eip155:137"] };
  const sellers = [LOC,
    mk("o1.example", ["eip155:137"], G), mk("o2.example", ["eip155:137"], G), mk("o3.example", ["eip155:137"], G),
    mk("b1.example", ["eip155:8453"], G), mk("b2.example", ["eip155:8453"], G), mk("b3.example", ["eip155:8453"], "0x" + "8".repeat(40))];
  const snapshot = { sellers };
  const lb = { leaderboard: [{ wallet: G, callsSettled: 9, totalUsd: 1, uniqueBuyers: 2 }] };
  const all = marketPage(null, "https://agent402.tools", { snapshot, leaderboardSnap: lb });
  const gridCount = (slug) => { const m = all.match(new RegExp(`href="/${slug}" title=[\\s\\S]*?tabular-nums;">([\\d,]+)</span>`)); return m ? Number(m[1].replace(/,/g, "")) : NaN; };
  for (const [slug, want] of [["polygon", 3], ["base", 2]]) {
    const page = marketPage(slug, "https://agent402.tools", { snapshot, leaderboardSnap: lb });
    const card = Number((page.match(/SELLERS LISTED<\/div><div[^>]*>([\d,]+)</) || [])[1]);
    const term = page.match(/data-t-count>([^<]+)</)?.[1];
    ok(marketOperatorCount(slug, snapshot, lb) === want, `${slug}: marketOperatorCount = ${want} (host excluded; merged only on the leaderboard chain)`);
    ok(card === want, `${slug}: SELLERS LISTED card (${card}) = the shared count`);
    ok(gridCount(slug) === want, `${slug}: /marketplace grid (${gridCount(slug)}) = the shared count`);
    ok(term === `${want} + this host`, `${slug}: terminal count (${term}) uses the same total and names the host row`);
  }
  const allCard = Number((all.match(/SELLERS LISTED<\/div><div[^>]*>([\d,]+)</) || [])[1]);
  ok(allCard === marketOperatorCount(null, snapshot, lb), `all-chains SELLERS LISTED card (${allCard}) = marketOperatorCount(null)`);
  const srv = serverSource();
  ok(/sellers: marketOperatorCount\(chainKey, snapshot, board\)/.test(srv), "nav dropdown reads marketOperatorCount for its per-chain seller count");
}


// --- chain-page claims derived from what decides them ------------------------
{
  const { marketTerminalHtml, TERMINAL_CSS } = await import("../src/market-terminal.js");
  // Facilitator companies are not named anywhere a chain page renders its own
  // copy (manifest, canary line, sell paragraph), and the sell paragraph links
  // /sell and states the real roster order.
  for (const k of Object.keys(CHAIN_PAGES)) {
    const html = marketPage(k, "https://agent402.tools", { snapshot: { sellers: [LOCAL] } });
    const own = html.slice(html.indexOf("NETWORK DETAILS"), html.indexOf("machine-readable"));
    ok(!/Coinbase|CDP|PayAI|Solvador|GoPlausible|molandak|OpenZeppelin|operator-configured/.test(own), `${k}: page copy names no facilitator company`);
    ok(!/health-based/.test(html) && /ordered by settled calls, then crawl health/.test(html), `${k}: ordering stated as the roster sorts it`);
    ok(/<a href="\/sell">\/sell<\/a>/.test(html), `${k}: /sell is a link`);
    ok(!/all sellers appear on \/index/.test(html), `${k}: the listed note points at /marketplace, not the retired /index`);
    ok(!/settle latency/.test(html), `${k}: no typed settle-latency figure`);
  }
  // The 402's per-chain premium is in every price the page quotes.
  ok(withPremium(0.001, 0.001) === 0.002 && withPremium(3.3, 0) === 3.3, "withPremium adds micro-dollars exactly");
  const tools = [{ slug: "a", price: 0.001, category: "x" }, { slug: "b", price: 3.3, category: "x" }];
  const op = marketPage("polygon", "https://agent402.tools", { snapshot: { sellers: [{ ...LOCAL, tools }] }, premiumUsd: 0.001 });
  ok(/from \$0\.002 to \$3\.301 a call/.test(op), "polygon (with a premium): the price range carries the premium the 402 adds");
  ok(/settlement premium is in the price/.test(op), "polygon (with a premium): the manifest says the buyer pays a settlement premium");
  const rh = marketPage("robinhood", "https://agent402.tools", { snapshot: { sellers: [{ ...LOCAL, tools }] }, floorUsd: 0.006 });
  ok(/from \$0\.006 to \$3\.30 a call/.test(rh) && /no call on Robinhood Chain is priced below \$0\.006, as its 402 states/.test(rh), "robinhood: the price range starts at the floor its 402 quotes, and says so");
  const plain = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [{ ...LOCAL, tools }] } });
  ok(/from \$0\.001 to \$3\.30 a call/.test(plain) && !/premium/.test(plain.split("NETWORK DETAILS")[1] || ""), "base: no premium, no premium wording");
  // Router claims match the chains the router spends on.
  ok(routerChainsProse(["base", "algorand", "tempo", "solana"]) === "Base, Algorand, Tempo and Solana", "router chain prose lists the configured spend chains");
  const all = marketPage(null, "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, routerChains: ["base", "solana"] });
  ok(/can buy from outside sellers on Base and Solana, paying on the chain you paid us on/.test(all) && !/settles with them on their chain/.test(all), "marketplace: router sentence derived from its spend chains");
  ok(/buys on Base and Solana/.test(all), "filter-bar legend names the router's spend chains");
  // A dispatch badge on a chain the router cannot pay on names the chain it would pay on.
  const seller = { routerDispatchEligible: true, routerDispatchReason: "eligible", routerDispatchByChain: { base: { eligible: true, reason: "eligible" } } };
  ok(/>router buys via Base</.test(dispatchBadge(seller, "polygon")), "polygon: an eligible seller reads 'dispatch via Base'");
  ok(/>router buys</.test(dispatchBadge(seller, "base")), "base: the badge reads Base's own verdict");
  ok(/router skips &middot; settlement required/.test(dispatchBadge({ ...seller, routerDispatchByChain: { base: { eligible: false, reason: "settlement_required" } }, routerDispatchEligible: false, routerDispatchReason: "settlement_required" }, "base")), "base: an ineligible verdict names its reason");
  // The host's terminal row is unranked and its on-chain figures are labelled.
  const term = marketTerminalHtml({ chainName: "Base", rows: [{ host: "agent402.tools", local: true, calls: 9, usd: 1, buyers: 2, tools: 5, routable: true }, { host: "x.example", calls: 5, usd: 1, buyers: 2, tools: 1, routable: true }] });
  ok(/role="cell">host</.test(term) && /role="cell">001<\/span>\s*<span class="t-c t-c-host" role="cell"><span class="t-dot is-on" aria-hidden="true"><\/span><span class="t-host" title="x\.example">x\.example<\/span>/.test(term), "terminal: the host row carries no rank and the first other seller is 001");
  ok(/\.t-host\{[^}]*text-overflow:ellipsis/.test(TERMINAL_CSS) && /\.t-mark\{flex:none/.test(TERMINAL_CSS) && Number(/--t-row-h:(\d+)px/.exec(TERMINAL_CSS)[1]) === Number(/var rowH = (\d+)/.exec(readFileSync(new URL("../assets/js/market-terminal.js", import.meta.url), "utf8"))[1]), "terminal: a long name ends in an ellipsis beside a whole label, and the script's row height is the stylesheet's");
  ok(/ours, own runs incl\./.test(term), "terminal: the host row's figures are labelled as including our own runs");
  // The economy strip says what it counts.
  const econ = marketPage(null, "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, economySnap: { totals: { last7d: { settlements: 5, volumeUsd: 10, payers: 2, merchants: 1 }, last30d: { settlements: 9 } } } });
  ok(/All gasless USDC transfers on Base/.test(econ) && /not x402 volume/.test(econ), "economy strip: labelled as all EIP-3009 transfers, not x402 volume");
}

// Chain tabs wrap into balanced rows for ANY chain count (a gated rail joining
// the offer makes 14 tabs, which as plain flex items left one alone on the last
// row at 1440, measured by test-wrap-quality). The tabs are inline atoms in a
// text-wrap:balance block above the phone breakpoint; no inline flex overrides it.
{
  const bar = marketFilterBar("base", "https://agent402.tools");
  ok(/<div class="mfb-tabs">/.test(bar) && !/class="mfb-tabs" style=/.test(bar), "chain tabs carry no inline flex layout");
  const chrome = readFileSync(new URL("../src/ledger-chrome.js", import.meta.url), "utf8");
  ok(/\.mfb-tabs\{display:block;text-wrap:balance;/.test(chrome) && /\.mfb-tabs \.mfb-tab\{display:inline-block;/.test(chrome),
    "chain tabs are balanced inline atoms, so no chain count leaves a lone last tab");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

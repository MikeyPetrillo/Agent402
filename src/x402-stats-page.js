// /x402-stats: the x402 ecosystem in figures, from public data this server
// already reads, never its own sales.
//
// Every figure is computed from a reading another surface already serves:
//   - the seller index (getIndexSnapshot, the /api/index rows): origins,
//     listed tools, the chains each origin's own 402 advertises and whether it
//     also answers an MPP challenge. This host's own row (`local`) is left
//     out of every count;
//   - the supply mix by category (ecosystemMarket: remote sellers only);
//   - the MPP index (mppIndexSnapshot: verified MPP sellers);
//   - the chain-wide Base settlement reading (economySnapshotCached, the
//     /api/x402-economy answer), only when it is already in hand, so a visit
//     never starts an on-chain read;
//   - the Solana seller board (getSolanaLeaderboardSnapshot, the
//     /api/solana-leaderboard answer: inbound USDC transfers into indexed
//     sellers' payout addresses) and the Tempo MPP board (mppLeaderboardSnapshot,
//     /api/mpp-leaderboard: USDC.e transfers into MPP sellers' recipients), both
//     in memory. This host's own row (`self`) is left out of both counts;
//   - the other-chain boards (evmChainBoardsSnapshot, src/evm-chain-boards.js):
//     per-call USDC transfers into indexed sellers' payout addresses on every
//     other EVM rail, in memory, while EVM_CHAIN_BOARDS=on.
// Settlements are split by chain over the rails list itself (liveRails(),
// src/rails.js): every rail we accept has a row, counted when a reading is in
// hand, else `counted: false` with its reason; SETTLEMENT_READER_GAPS names
// the rails no reader covers (scripts/test-evm-chain-boards.js).
// A per-tool split of settlements is not on the page: a settlement transfer on
// chain carries the payer, the payout address and the amount, never the
// resource (the route) it paid for, so no public reading names the tool.
// None of these carries a sale this server made or a split of one, and the
// page names what it does not measure. A reading that is not in hand prints a
// line saying so, never a zero.
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { siteOrgRef } from "./site-org.js";
import { CHAIN_PAGES } from "./market-page.js";
import { liveRails } from "./rails.js";

export const X402_STATS_PATH = "/x402-stats";

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const int = (v) => Math.round(n(v)).toLocaleString("en-US");

/** The figures the page prints, from the readings (pure, for tests). */
export function x402StatsFigures({ snapshot = null, market = null, mpp = null, economy = null, solana = null, tempo = null, evm = null, rails = liveRails() } = {}) {
  const sellers = Array.isArray(snapshot?.sellers) ? snapshot.sellers.filter((s) => s && !s.local) : null;
  const index = sellers && sellers.length ? (() => {
    const responded = sellers.filter((s) => s.originResponded !== false).length;
    const payees = new Set(sellers.map((s) => s?.payToByNetwork?.["eip155:8453"]).filter((a) => typeof a === "string" && /^0x[0-9a-f]{40}$/i.test(a)).map((a) => a.toLowerCase())).size;
    const listed = sellers.reduce((sum, s) => sum + n(s.toolsTotal ?? s.toolCount), 0);
    const chains = Object.values(CHAIN_PAGES).map((c) => {
      const on = sellers.filter((s) => Array.isArray(s.networks) && s.networks.some(c.isNetwork));
      return { chain: c.chainName, sellers: on.length, tools: on.reduce((sum, s) => sum + n(s.toolsTotal ?? s.toolCount), 0) };
    }).filter((c) => c.sellers > 0).sort((a, b) => b.sellers - a.sellers || b.tools - a.tools || a.chain.localeCompare(b.chain));
    const dualStack = sellers.filter((s) => s.mpp === true).length;
    return { origins: sellers.length, responded, basePayees: payees, listed, chains, dualStack, asOf: snapshot.asOf || null };
  })() : null;
  const categories = Array.isArray(market?.categories) && market.categories.length
    ? market.categories.map((c) => ({ category: String(c.category), sellers: n(c.sellersOffering), tools: n(c.tools) }))
    : null;
  const mppSellers = mpp && Number.isFinite(Number(mpp.verifiedSellers)) && Number(mpp.verifiedSellers) > 0 ? Number(mpp.verifiedSellers) : null;
  const t7 = economy?.totals?.last7d, t30 = economy?.totals?.last30d;
  const base = t7 && Number.isFinite(Number(t7.settlements)) ? {
    settlements7d: n(t7.settlements), payers7d: n(t7.payers), wallets7d: n(t7.merchants), volume7d: n(t7.volumeUsd),
    settlements30d: t30 && Number.isFinite(Number(t30.settlements)) ? n(t30.settlements) : null,
    asOf: economy.asOf || null,
  } : null;
  return { index, categories, mppSellers, base, chains: settlementChains({ base, solana, tempo, evm, rails }), toolsCapPerSeller: market?.toolsCapPerSeller ?? null };
}

/** The rails no settlement reading covers yet, by CAIP-2 id, each with why.
 *  scripts/test-evm-chain-boards.js holds this list equal to the rails a full
 *  set of readings leaves uncounted, so a rail added to src/rails.js is either
 *  counted or named here in the same change. */
export const SETTLEMENT_READER_GAPS = Object.freeze({
  "stellar:pubnet": "no settlement reader for this chain yet",
  "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k": "no settlement reader for this chain yet",
});

/**
 * Settlements per chain: one row for every rail in `rails` (liveRails(), the
 * rails list itself), in its order, then Tempo (MPP). A chain with a reading
 * in hand is `counted` with its 7-day figures; any other reads `counted:
 * false` with a `reason`, never a zero. Each board's own row is left out.
 */
export function settlementChains({ base = null, solana = null, tempo = null, evm = null, rails = liveRails() } = {}) {
  const rows = [];
  const notCounted = (r, measure, reason) => ({ chain: r.name, caip2: r.caip2, asset: r.asset, measure, counted: false, transfers7d: null, addressesPaid7d: null, addressesRead: null, complete: null, asOf: null, reason });
  const solRows = Array.isArray(solana?.rows) && solana.scannedAt && solana.window === "7d" ? solana.rows.filter((r) => r && !r.self) : null;
  const evmChains = evm?.snapshot?.chains && typeof evm.snapshot.chains === "object" ? evm.snapshot.chains : {};
  for (const r of rails) {
    if (r.caip2 === "eip155:8453") {
      rows.push(base ? { chain: r.name, caip2: r.caip2, asset: r.asset, measure: "chain-wide", counted: true, transfers7d: base.settlements7d, addressesPaid7d: base.wallets7d, addressesRead: null, complete: true, asOf: base.asOf, reason: null } : notCounted(r, "chain-wide", "not read yet"));
    } else if (String(r.caip2).startsWith("solana:")) {
      rows.push(solRows && solRows.length ? { chain: r.name, caip2: r.caip2, asset: r.asset, measure: "indexed-sellers", counted: true, transfers7d: solRows.reduce((s, x) => s + n(x.inboundTransfers), 0), addressesPaid7d: solRows.filter((x) => n(x.inboundTransfers) > 0).length, addressesRead: solRows.length, complete: solana.windowComplete === true, asOf: solana.scannedAt, reason: null } : notCounted(r, "indexed-sellers", "not read yet"));
    } else if (String(r.caip2).startsWith("eip155:")) {
      const c = evmChains[r.caip2];
      if (c && !c.error && Number.isFinite(Number(c.transfers7d))) rows.push({ chain: r.name, caip2: r.caip2, asset: r.asset, measure: "indexed-sellers", counted: true, transfers7d: n(c.transfers7d), addressesPaid7d: n(c.addressesPaid7d), addressesRead: n(c.addressesRead), complete: c.complete === true, asOf: c.asOf || null, reason: null });
      else rows.push(notCounted(r, "indexed-sellers", evm?.enabled === false ? "this server does not read this chain's settlements" : "not read yet"));
    } else {
      rows.push(notCounted(r, null, SETTLEMENT_READER_GAPS[r.caip2] || "no settlement reader for this chain yet"));
    }
  }
  const tt = tempo?.totals;
  const tempoRail = { name: "Tempo (MPP)", caip2: "eip155:4217", asset: "USDC.e" };
  if (tempo && n(tempo.generatedAt) > 0 && tt && Number.isFinite(Number(tt.d7Transfers))) {
    rows.push({ chain: tempoRail.name, caip2: tempoRail.caip2, asset: tempoRail.asset, measure: "mpp-sellers", counted: true, transfers7d: n(tt.d7Transfers), addressesPaid7d: Array.isArray(tempo.rows) ? tempo.rows.filter((r) => r && !r.self && n(r.d7?.transfers) > 0).length : null, addressesRead: Array.isArray(tempo.rows) ? tempo.rows.filter((r) => r && !r.self).length : 0, complete: true, asOf: new Date(n(tempo.generatedAt)).toISOString(), reason: null });
  } else rows.push(notCounted(tempoRail, "mpp-sellers", "not read yet"));
  return rows;
}

const STATS_CSS = `
.xs-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) var(--sp-8);}
.xs-h1{font-family:var(--font-body);font-weight:800;letter-spacing:-.02em;font-size:var(--fs-3xl);line-height:1.02;margin:var(--sp-4) 0 var(--sp-3h);color:var(--ink);text-wrap:balance;}
.xs-intro{font-size:var(--fs-lg);line-height:1.55;color:var(--muted);margin:0;max-width:var(--measure);}
.xs-sec{margin:var(--sp-7) 0 0;}
.xs-h2{font-size:var(--fs-2xl);font-weight:700;letter-spacing:-.02em;color:var(--ink);margin:0 0 var(--sp-2);}
.xs-lede{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-4);max-width:var(--measure);}
.xs-tiles{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--sp-3);margin:0;padding:0;}
.xs-tiles div{background:var(--card);border:1px solid var(--hairline);border-radius:var(--radius);padding:var(--sp-4) var(--sp-4h);min-width:0;}
.xs-tiles dt{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);margin:0 0 var(--sp-1);}
.xs-tiles dd{margin:0;font-family:var(--font-mono);font-size:var(--fs-2xl);color:var(--ink);font-variant-numeric:tabular-nums;}
.xs-tw{overflow-x:auto;border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);max-width:var(--measure);}
.xs-table{border-collapse:collapse;width:100%;font-size:var(--fs-md);}
.xs-table th{font-family:var(--font-mono);font-size:var(--fs-2xs);font-weight:500;letter-spacing:.12em;text-transform:uppercase;color:var(--faint);text-align:left;padding:var(--sp-2) var(--sp-3h);border-bottom:1px solid var(--hairline);white-space:nowrap;}
.xs-table td{padding:var(--sp-2) var(--sp-3h);border-bottom:1px solid var(--hairline);color:var(--ink);}
.xs-table tbody tr:nth-child(even) td{background:var(--card-zebra);}
.xs-table .xs-num{text-align:right;font-family:var(--font-mono);font-variant-numeric:tabular-nums;white-space:nowrap;}
.xs-note{font-size:var(--fs-sm);line-height:1.55;color:var(--muted);margin:var(--sp-2) 0 0;max-width:var(--measure);}
.xs-none{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0;border:1px dashed var(--dash);border-radius:var(--radius);padding:var(--sp-4h);max-width:var(--measure);}
.xs-list{margin:0;padding:0 0 0 var(--sp-4h);max-width:var(--measure);}
.xs-list li{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-1);}
.xs-links{display:flex;flex-wrap:wrap;gap:var(--sp-2);margin:var(--sp-4) 0 0;}
.xs-src code{font-family:var(--font-mono);font-size:var(--fs-code-inline);}
@media (max-width:900px){.xs-tiles{grid-template-columns:repeat(2,minmax(0,1fr));}}
@media (max-width:640px){.xs-links{flex-direction:column;align-items:stretch;}.xs-wrap{padding:var(--sp-6) var(--sp-4) var(--sp-7);}.xs-tiles{grid-template-columns:repeat(2,minmax(0,1fr));}.xs-tiles dd{font-size:var(--fs-xl);}}
`;

function tiles(pairs) {
  return `<dl class="xs-tiles">${pairs.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`;
}
function table(heads, rows, numeric) {
  const th = heads.map((h, i) => `<th scope="col"${numeric[i] ? ' class="xs-num"' : ""}>${esc(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c, i) => `<td${numeric[i] ? ' class="xs-num"' : ""}>${esc(c)}</td>`).join("")}</tr>`).join("");
  return `<div class="xs-tw" role="region" tabindex="0"><table class="xs-table"><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
}
const pending = (what) => `<p class="xs-none">${esc(what)} is not in hand on this server right now. It fills in once the reading lands.</p>`;

export function x402StatsPage(baseUrl, readings = {}) {
  const f = x402StatsFigures(readings);
  const canonical = `${baseUrl}${X402_STATS_PATH}`;
  const h1 = "x402 ecosystem stats";
  const intro = "The x402 ecosystem in figures: sellers, tools and chains from the open index our crawl keeps, and chain-wide settlements on Base. Settlements to indexed sellers are counted on each other chain this server reads. The counts leave this server's own listing out.";
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Marketplace", "/marketplace"], [h1, X402_STATS_PATH]]);

  const idx = f.index;
  const supply = idx ? `${tiles([["Sellers indexed", int(idx.origins)], ["Answered our crawl", int(idx.responded)], ["Base payout wallets", int(idx.basePayees)], ["Tools listed", int(idx.listed)]])}
    <p class="xs-note">A seller here is one origin. One operator can run several origins, so the payout wallets on Base are the closer count of operators.</p>` : pending("The seller index");
  const chains = idx && idx.chains.length ? `${table(["Chain", "Sellers", "Tools listed"], idx.chains.map((c) => [c.chain, int(c.sellers), int(c.tools)]), [false, true, true])}
    <p class="xs-note">Each seller counts once on every chain its own 402 offers, so the rows add up to more than the sellers indexed.</p>` : pending("The chain split");
  const rails = idx ? `${table(["Payment protocol", "Sellers"], [
    ["x402", int(idx.origins)],
    ["x402 sellers that also answer an MPP challenge", int(idx.dualStack)],
    ...(f.mppSellers != null ? [["MPP sellers verified by our MPP index", int(f.mppSellers)]] : []),
  ], [false, true])}` : pending("The protocol split");
  const cats = f.categories ? `${table(["Category", "Sellers offering it", "Tools"], f.categories.map((c) => [c.category, int(c.sellers), int(c.tools)]), [false, true, true])}
    <p class="xs-note">Ranked by how many sellers offer the category.${f.toolsCapPerSeller ? ` A seller counts for at most ${esc(int(f.toolsCapPerSeller))} tools in one category, so no single catalog sets the mix.` : ""}</p>` : pending("The category mix");
  const b = f.base;
  const baseSec = b ? `${tiles([["Settlements, 7 days", int(b.settlements7d)], ["Payers, 7 days", int(b.payers7d)], ["Wallets paid, 7 days", int(b.wallets7d)], ["Settlements, 30 days", b.settlements30d != null ? int(b.settlements30d) : "not read"]])}
    <p class="xs-note">Every gasless USDC transfer on Base made with the authorization x402 settles with, counted across the whole chain. Other payments use the same authorization, so this is an upper bound on x402 settlements, not x402 volume alone.</p>` : pending("The Base settlement reading");

  const sc = f.chains;
  const counted = sc.filter((c) => c.counted);
  const cell = (c, v) => (c.counted ? (v != null ? int(v) : "chain-wide") : "not read");
  const otherSec = `${table(["Chain", "Asset", "Transfers, 7 days", "Payout addresses paid, 7 days", "Addresses read"], sc.map((c) => [c.chain, c.asset, cell(c, c.transfers7d), cell(c, c.addressesPaid7d), cell(c, c.addressesRead)]), [false, false, true, true, true])}
    <p class="xs-note">${counted.some((c) => c.measure === "chain-wide") ? "Base: every gasless USDC transfer made with the authorization x402 settles with, across the whole chain, as above. " : ""}${counted.some((c) => c.measure === "indexed-sellers") ? `Other chains: USDC transfers into the payout addresses that sellers in the open index advertise on that chain, read from the chain; a transfer may be a tool call or any other payment, and an address past a scan's cap is not read.${counted.some((c) => c.measure === "indexed-sellers" && !c.complete) ? " Some reads did not reach the start of the window, so those counts are floors." : ""} ` : ""}${counted.some((c) => c.measure === "mpp-sellers") ? "Tempo: USDC.e transfers into the recipients of MPP sellers our MPP index verified. " : ""}This server's own receiving addresses are left out of the other chains' counts. A chain marked not read has no reading in hand on this server right now; it is never counted as zero.</p>`;

  const body = `
<div class="xs-wrap">
  ${crumbs.nav}
  <h1 class="xs-h1">${esc(h1)}</h1>
  <p class="xs-intro">${esc(intro)}</p>
  <section class="xs-sec" aria-labelledby="xs-supply"><h2 class="xs-h2" id="xs-supply">Sellers and tools</h2>${supply}</section>
  <section class="xs-sec" aria-labelledby="xs-chains"><h2 class="xs-h2" id="xs-chains">By chain</h2><p class="xs-lede">Sellers by the chains their own 402 answers offer, read by our crawl.</p>${chains}</section>
  <section class="xs-sec" aria-labelledby="xs-rails"><h2 class="xs-h2" id="xs-rails">By payment protocol</h2>${rails}</section>
  <section class="xs-sec" aria-labelledby="xs-cats"><h2 class="xs-h2" id="xs-cats">By category</h2>${cats}</section>
  <section class="xs-sec" aria-labelledby="xs-base"><h2 class="xs-h2" id="xs-base">Settlements on Base</h2>${baseSec}</section>
  <section class="xs-sec" aria-labelledby="xs-other"><h2 class="xs-h2" id="xs-other">Settlements by chain</h2>${otherSec}</section>
  <section class="xs-sec xs-src" aria-labelledby="xs-src"><h2 class="xs-h2" id="xs-src">Sources and limits</h2>
    <ul class="xs-list">
      <li>Sellers, chains, protocols and categories come from the open seller index, machine-readable at <code>/api/index</code>. Each origin is probed again on a schedule.</li>
      <li>Base settlements come from the chain itself, machine-readable at <code>/api/x402-economy</code>.</li>
      <li>Settlements on the other chains come from the chains too: Solana and Tempo are machine-readable at <code>/api/solana-leaderboard</code> and <code>/api/mpp-leaderboard</code>, and every chain's row is at <code>/api/x402-stats</code>.</li>
      <li>No count here is split by tool: a settlement on chain names the payer, the payout address and the amount, not the route it paid for; any one seller's sales are not on this page either.</li>
    </ul>
    <div class="xs-links"><a class="btn btn-secondary btn-sm" href="/marketplace">Marketplace</a><a class="btn btn-secondary btn-sm" href="/api/index">Index data</a><a class="btn btn-secondary btn-sm" href="/api/x402-economy">Base data</a></div>
  </section>
</div>
${ledgerFooterCompact()}`;
  const jsonLd = [crumbs.ld, {
    "@context": "https://schema.org", "@type": "Dataset", "@id": canonical, name: h1, url: canonical, description: intro,
    isAccessibleForFree: true, creator: siteOrgRef(baseUrl), publisher: siteOrgRef(baseUrl),
    distribution: [
      { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${baseUrl}/api/index` },
      { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${baseUrl}/api/x402-economy` },
      { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${baseUrl}/api/solana-leaderboard` },
      { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${baseUrl}/api/mpp-leaderboard` },
      { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${baseUrl}/api/x402-stats` },
    ],
  }];
  return ledgerShell({ title: "x402 ecosystem stats: sellers, tools, chains and settlements", description: intro, canonical, baseUrl, activePath: "/marketplace", extraCss: STATS_CSS, jsonLd, body });
}

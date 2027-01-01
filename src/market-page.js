// Chain-agnostic x402 marketplace renderer — one template, chain config as
// data. Generalizes what used to be two near-identical files
// (stellar-page.js, algorand-page.js) so a third chain page is a CHAIN_PAGES
// entry, not a fork. src/stellar-page.js and src/algorand-page.js are now
// thin wrappers over marketPage() that keep their original export names so
// server.js and the existing test suites need no changes.
//
// Honesty rules (unchanged from the originals — see scripts/test-*-page.js):
// never invent receipts, say plainly when Agent402 is the only listed
// seller, "unavailable" rather than zeros on a failed scan, truncation
// floors, javascript: href neutralization, testnet exclusion, >12-seller
// compact roster, per-seller activity switching via ?seller=.
import { freePreviewFieldFor } from "./seller-free-preview.js";
import { freePreviewLinkHtml } from "./seller-free-preview-copy.js";
import { maxOf, minOf } from "./spread-safe.js";
import { fitTitle, META_TITLE_MAX } from "./seo-meta.js";
import { moveStyleAttributes } from "./style-attributes.js";
import { relatedLinksHtml } from "./related-links.js";
import { ledgerShell, ledgerFooterCompact, markExternalLinks, decideLive, esc, safeHref, breadcrumbNavFromLd, codeBlock, breadcrumbLd, HOME_CRUMB } from "./ledger-chrome.js";
import { ownAddresses } from "./own-copy.js";
import { isHostedService } from "./operator-identity.js";
import { x402RailsFor, RAILS, railNotOffered } from "./rails.js";
import { noSignupSentence, creditsSalesEnabled } from "./credits-sales.js";
import { onGatedRailOffered } from "./gated-rails.js";
import { BNB_CAIP2, bnbToken } from "./bnb-rail.js";
import { CATEGORIES } from "./pages.js";
import { CHAIN_ORDER, chainChipTitle } from "./chain-logos.js";
import { discoveryNote } from "./discovery-note.js";
import { sellerReputation, reputationSummaryOf, METRIC_LABELS, WINDOW_DAYS as REPUTATION_WINDOW_DAYS } from "./seller-reputation.js";
import { hostCardHtml, hostCardNotes } from "./host-entry.js";
import { standingCountsExcludingHost } from "./standing.js";
import { ALGORAND_MAINNET_CAIP2 } from "./avm-network.js";

// Seller-roster row styles hoisted to classes. A busy chain (e.g. Base) renders
// 1000+ roster rows; when each row carried its 6 styles inline the page ballooned
// to ~1 MB of HTML / ~8k inline style attrs, which is slow for the browser to
// parse and style. As classes the same markup is ~5x smaller and the style
// engine reuses one computed rule per class. Output is visually identical (same
// CSS vars, same light/dark theme). The `.ml-roster-compact` hook is kept on the
// row so the existing mobile media query still collapses the grid.
const ROSTER_CSS = `
.mlr-row{display:grid;grid-template-columns:1fr auto auto auto;gap:var(--sp-3h);align-items:center;padding:var(--sp-2) var(--sp-3h);border:1px solid var(--hairline);background:var(--card);color:var(--ink);text-decoration:none;border-radius:var(--radius);}
.mlr-row.sel{border:2px solid var(--accent)}
.mlr-name{font-weight:700;font-size:var(--fs-md)}
.mlr-row>*{min-width:0}
/* A link of its own, not running text: a 24 px target. */
.mlr-status{display:inline-flex;align-items:center;min-height:24px;font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--accent);text-decoration:none}
.mfb-pair{display:inline-flex;align-items:center;gap:var(--sp-2);white-space:nowrap}
.mlr-status:hover{text-decoration:underline}
.mlr-host{display:block;font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.mlr-tools{color:var(--muted);font-family:var(--font-mono);font-size:var(--fs-sm)}
.mlr-stat{display:inline-flex;align-items:center;gap:var(--sp-1);font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--ok)}
.mlr-stat.bad{color:var(--bad)}
.mlr-dot{width:7px;height:7px;border-radius:50%;background:var(--ok)}
.mlr-stat.bad .mlr-dot{background:var(--bad)}
.mlr-badge{background:var(--accent);color:var(--on-accent);font-family:var(--font-mono);font-size:var(--fs-2xs);font-weight:700;padding:var(--sp-0h) var(--sp-1);white-space:nowrap}
.mlr-mpp{border:1px solid var(--ok);color:var(--ok);font-family:var(--font-mono);font-size:var(--fs-2xs);font-weight:700;padding:0 var(--sp-1);margin-left:var(--sp-1)}
.ml-chain-h1-wrap{min-height:80px}
@media (max-width: 900px) { .ml-chain-h1-wrap{min-height:120px} }
.mkt-search-wrap input{border:1px solid var(--control) !important;border-radius:var(--radius);background:var(--paper) !important}
.mkt-search-wrap input:focus{border-color:var(--accent) !important}`;

// Crawled manifests are third-party input: only http(s) may become an href
// (safeHref, from ledger-chrome.js).
// A seller with no declared homepage links to its API origin, which often
// answers a browser with a 404; the link says what it is.
const apiOriginTitle = (s) => (!s?.local && s?.origin && String(s.homepage || "").replace(/(?<!\/)\/+$/, "") === String(s.origin).replace(/(?<!\/)\/+$/, "") ? ' title="API origin: this seller declares no homepage"' : "");
// Dollar formatter that never lies about a nonzero settle: normal amounts get
// 2-3 decimals, but a tiny real payment (e.g. a $0.0004 canary buy) must not
// round down to "$0" - widen to up to 6 decimals until a nonzero digit shows.
const usd = (n) => {
  const v = Number(n);
  let s = v.toFixed(v < 0.01 ? 3 : 2);
  if (v > 0 && Number(s) === 0) s = v.toFixed(6);
  return `$${s.replace(/\.?0+$/, (m) => (m.includes(".") ? "" : m))}`;
};

// A quoted price, never rounded: $3.301 stays $3.301 (at least two decimals).
const usdExact = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return usd(n);
  let t = v.toFixed(6).replace(/0+$/, "");
  if ((t.split(".")[1] || "").length < 2) t = v.toFixed(2);
  return `$${t}`;
};

/** Per-chain identity + copy. Add a chain here (not a new route) once it has
 *  a live page. Ordered to match src/rails.js (primary rail first). */
import { marketTerminalHtml, TERMINAL_CSS, compactUsd, trendOf } from "./market-terminal.js";
import { crawlIntervalLabel, reprobeLabel, discoveryIntervalLabel } from "./crawl-cadence.js";

import { repoUrl } from "./repo-link.js";
import { rankedBoardKeysOn } from "./evm-chain-boards.js";
import { solanaLeaderboardEnabled } from "./solana-leaderboard.js";
import { publicIndexChains, PUBLIC_INDEX_ANCHOR } from "./facilitator-public-index.js";
import { BASE_NO_GAS_SENTENCE } from "./base-no-gas.js";
import { routerChoiceSentence } from "./routing-proof.js";
import { sellerStatusHref, SELLER_STATUS_PATH } from "./seller-status-words.js";
import { sellerAdMention } from "./seller-ads-copy.js";

// A human page names an outside seller as it wrote its name (escaped), from
// the seller-provided envelope; the agent-facing JSON's displayName is the
// host we crawled.
const humanSellerName = (s) => (s && !s.local && typeof s.sellerProvided?.sellerName === "string" && s.sellerProvided.sellerName ? s.sellerProvided.sellerName : s?.displayName);
/** The line under a chain page's H1: the network's name belongs to its owner,
 *  and Agent402 is independent of it. Stellar and Arc carry the sentences
 *  their owners publish for this purpose. */
export function chainMarkNotice(C) {
  if (C.markNotice) return C.markNotice;
  return `${C.chainName} is a trademark of its owner. Agent402 is independent and is not affiliated with or endorsed by it.`;
}
export const BASE_REPORT_HTML = `<a href="https://www.blockchainiq.co/reports/where-agent-payments-settle" rel="noopener">Where Agent Payments Settle</a>: a report we wrote with Blockchain IQ, using data from the 7 days to December 21, 2026. Market data and analysis, not investment advice.`;
export const CHAIN_PAGES = {
  base: {
    chainName: "Base",
    // MPP challenges ride this chain's 402s (MPP_CHALLENGE_NETWORKS default
    // is Base+Celo) - the only chains where "pay via MPP" is advertised truth.
    mpp: true,
    ticker: "ETH",
    tickerLabel: "BASE · MAINNET",
    caip2: "eip155:8453",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "basescan.org",
    explorerWalletUrl: (wallet) => `https://basescan.org/address/${wallet}#tokentxns`,
    networkParam: "base",
    acceptNetwork: "eip155:8453",
    // Base mainnet CAIP-2 is "eip155:8453"; Base Sepolia testnet is a
    // different chain id ("eip155:84532") entirely, so an exact match
    // can't be fooled by a testnet accept.
    isNetwork: (n) => n === "eip155:8453",
    honestyNetworkPhrase: "the Base network",
    // The owner's approved words for a report we co-wrote (2026-12-27). It names
    // its co-author on this page only (scripts/test-no-third-party-names.js).
    reportHtml: BASE_REPORT_HTML,
    // Said of Base alone (src/base-no-gas.js says why it is true there).
    buyGasSentence: BASE_NO_GAS_SENTENCE,
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme, or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
  solana: {
    chainName: "Solana",
    ticker: "SOL",
    tickerLabel: "SOLANA · MAINNET",
    caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "solscan.io",
    explorerWalletUrl: (wallet) => `https://solscan.io/account/${wallet}`,
    networkParam: "solana",
    acceptNetwork: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    // Solana mainnet CAIP-2 is the mainnet genesis hash; devnet is a wholly
    // different genesis hash ("solana:EtWTRABZ…"), so an exact match can't
    // be fooled by a devnet accept.
    isNetwork: (n) => n === "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    honestyNetworkPhrase: "the Solana network",
    sellExtraHtml: `Use the <a href="https://www.npmjs.com/package/@x402/svm" rel="noopener"><code>@x402/svm</code></a> server scheme. Your payTo wallet needs an existing USDC associated token account before it can receive payments (send it any amount of USDC once to create one).`,
  },
  polygon: {
    chainName: "Polygon",
    ticker: "POL",
    tickerLabel: "POLYGON · MAINNET",
    caip2: "eip155:137",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "polygonscan.com",
    explorerWalletUrl: (wallet) => `https://polygonscan.com/address/${wallet}#tokentxns`,
    networkParam: "polygon",
    acceptNetwork: "eip155:137",
    // Polygon mainnet CAIP-2 is "eip155:137"; Amoy testnet is a different
    // chain id ("eip155:80002"), so an exact match can't be fooled.
    isNetwork: (n) => n === "eip155:137",
    honestyNetworkPhrase: "the Polygon network",
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme, or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
  arbitrum: {
    chainName: "Arbitrum One",
    ticker: "ETH",
    tickerLabel: "ARBITRUM · MAINNET",
    caip2: "eip155:42161",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "arbiscan.io",
    explorerWalletUrl: (wallet) => `https://arbiscan.io/address/${wallet}#tokentxns`,
    networkParam: "arbitrum",
    acceptNetwork: "eip155:42161",
    // Arbitrum One CAIP-2 is "eip155:42161"; Arbitrum Sepolia is a
    // different chain id ("eip155:421614"), so an exact match can't be
    // fooled by a testnet accept.
    isNetwork: (n) => n === "eip155:42161",
    honestyNetworkPhrase: "the Arbitrum One network",
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme, or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
  monad: {
    chainName: "Monad",
    ticker: "MON",
    tickerLabel: "MONAD · MAINNET",
    caip2: "eip155:143",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "monadscan.com",
    explorerWalletUrl: (wallet) => `https://monadscan.com/address/${wallet}#tokentxns`,
    networkParam: "monad",
    acceptNetwork: "eip155:143",
    // Monad mainnet CAIP-2 is "eip155:143"; Monad testnet is a different chain
    // id ("eip155:10143"), so an exact match can't be fooled by a testnet accept.
    isNetwork: (n) => n === "eip155:143",
    honestyNetworkPhrase: "the Monad network",
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme, or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
  celo: {
    chainName: "Celo",
    mpp: true, // see the note on base - MPP challenges serve on Base+Celo

    ticker: "CELO",
    tickerLabel: "CELO · MAINNET",
    caip2: "eip155:42220",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "celoscan.io",
    explorerWalletUrl: (wallet) => `https://celoscan.io/address/${wallet}#tokentxns`,
    networkParam: "celo",
    acceptNetwork: "eip155:42220",
    // Celo mainnet CAIP-2 is "eip155:42220"; Celo Sepolia is a different chain
    // id ("eip155:11142220"), so an exact match can't be fooled by a testnet accept.
    isNetwork: (n) => n === "eip155:42220",
    honestyNetworkPhrase: "the Celo network",
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme, or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
  arc: {
    chainName: "Arc Network",
    markNotice: "Arc is a trademark of Circle Internet Group, Inc. and/or its affiliates. Agent402 is independent and is not affiliated with or endorsed by Circle.",
    // Arc's gas is paid in USDC; there is no separate native token.
    ticker: "USDC",
    tickerLabel: "ARC · MAINNET",
    caip2: "eip155:5042",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "explorer.arc.io",
    explorerWalletUrl: (wallet) => `https://explorer.arc.io/address/${wallet}?tab=token_transfers`,
    networkParam: "arc",
    acceptNetwork: "eip155:5042",
    // Arc mainnet CAIP-2 is "eip155:5042"; Arc testnet is a different chain id
    // ("eip155:5042002"), so an exact match can't be fooled.
    isNetwork: (n) => n === "eip155:5042",
    honestyNetworkPhrase: "the Arc Network",
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme, or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
  ink: {
    chainName: "Ink",
    // Ink's gas is paid in ETH.
    ticker: "ETH",
    tickerLabel: "INK · MAINNET",
    caip2: "eip155:57073",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "explorer.inkonchain.com",
    explorerWalletUrl: (wallet) => `https://explorer.inkonchain.com/address/${wallet}?tab=token_transfers`,
    networkParam: "ink",
    acceptNetwork: "eip155:57073",
    // Ink mainnet CAIP-2 is "eip155:57073"; its testnet is a different chain
    // id, so an exact match can't be fooled.
    isNetwork: (n) => n === "eip155:57073",
    honestyNetworkPhrase: "the Ink network",
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme (native USDC, EIP-712 domain <code>"USDC"</code>, version <code>"2"</code>), or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
  stellar: {
    chainName: "Stellar",
    markNotice: "\u2018Stellar\u2019 is a trademark of the Stellar Development Foundation. All rights reserved. This is independent software, not affiliated with, sponsored or endorsed by the Stellar Development Foundation.",
    ticker: "XLM",
    tickerLabel: "STELLAR · PUBNET",
    caip2: "stellar:pubnet",
    asset: "USDC",
    settledBy: "our own, open source",
    explorerUrl: "stellar.expert",
    explorerWalletUrl: (wallet) => `https://stellar.expert/explorer/public/account/${wallet}`,
    networkParam: "stellar",
    acceptNetwork: "stellar:pubnet",
    wallet: "GDNJXCKW7ZM7GEEVP674TWPU26YJNBQ2FI4ZIPRKTPTNUEJMDHFJWWRL",
    // Stellar mainnet CAIP-2 is "stellar:pubnet"; testnet ids contain "test".
    isNetwork: (n) => typeof n === "string" && n.startsWith("stellar") && !n.includes("test"),
    honestyNetworkPhrase: "a Stellar network",
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/stellar" rel="noopener"><code>@x402/stellar</code></a> for the wire, or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
  algorand: {
    chainName: "Algorand",
    ticker: "ALGO",
    tickerLabel: "ALGORAND · MAINNET",
    caip2: ALGORAND_MAINNET_CAIP2,
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "allo.info",
    explorerWalletUrl: (wallet) => `https://allo.info/account/${wallet}`,
    networkParam: "algorand",
    sellNetworkHtml: "the Algorand mainnet CAIP-2 network",
    acceptNetwork: ALGORAND_MAINNET_CAIP2,
    wallet: "C7IIHG7SPLPZ5H7ZT6HW3UV2OQMQQE6Y2HBNGZXSLRJULE42BEE2OY2XIE",
    // Algorand mainnet is `algorand:wGHE2Pwd…` in both the CAIP-2 and the
    // full-hash spelling (src/avm-network.js); testnet starts
    // `algorand:SGO1GKSz…`. An exact-prefix match on the mainnet genesis
    // hash (rather than excluding the substring "test") can't be fooled by
    // a testnet id that happens not to contain "test".
    isNetwork: (n) => typeof n === "string" && n.startsWith("algorand:wGHE2Pwd"),
    honestyNetworkPhrase: "the Algorand mainnet network",
    sellExtraHtml: `Use the <a href="https://www.npmjs.com/package/@x402/avm" rel="noopener"><code>@x402/avm</code></a> server SDK. Your payTo wallet must be opted in to ASA <code>31566704</code> (USDC) before it can receive payments.`,
  },
  robinhood: {
    chainName: "Robinhood Chain",
    ticker: "USDG",
    tickerLabel: "ROBINHOOD CHAIN · MAINNET",
    caip2: "eip155:4663",
    asset: "USDG",
    settledBy: "an x402 facilitator",
    explorerUrl: "robinhoodchain.blockscout.com",
    explorerWalletUrl: (wallet) => `https://robinhoodchain.blockscout.com/address/${wallet}?tab=token_transfers`,
    networkParam: "robinhood",
    acceptNetwork: "eip155:4663",
    // Robinhood Chain mainnet CAIP-2 is "eip155:4663" - an Arbitrum Orbit
    // L2 with no public testnet accept in the wild today, but the exact
    // match keeps the same guarantee as every other EVM rail here.
    isNetwork: (n) => n === "eip155:4663",
    honestyNetworkPhrase: "the Robinhood Chain network",
    sellExtraHtml: `The asset is USDG (Global Dollar). Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme (EIP-712 domain <code>"Global Dollar"</code>, version <code>"1"</code>), or <a href="/tollbooth"><code>agent402-tollbooth</code></a> (<code>TOLLBOOTH_NETWORK=eip155:4663 TOLLBOOTH_ASSET=USDG</code>). The <a href="/guides/usdg-payments-robinhood-chain">full integration guide</a> covers chain parameters and how to recognize a settlement on the chain explorer.`,
  },
};

// Chains that are no longer payment networks here (src/rails.js
// RETIRED_RAILS, 2026-12-14). They have no page; their entries stay so the
// x402 index still reads other sellers' network values for them
// (src/x402-index.js NETWORK_SHORTHAND) exactly as before.
export const RETIRED_CHAIN_PAGES = {
  avalanche: {
    chainName: "Avalanche C-Chain",
    ticker: "AVAX",
    tickerLabel: "AVALANCHE · C-CHAIN",
    caip2: "eip155:43114",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "snowtrace.io",
    explorerWalletUrl: (wallet) => `https://snowtrace.io/address/${wallet}`,
    networkParam: "avalanche",
    acceptNetwork: "eip155:43114",
    // Avalanche C-Chain CAIP-2 is "eip155:43114"; Fuji testnet is a different
    // chain id ("eip155:43113"), so an exact match can't be fooled.
    isNetwork: (n) => n === "eip155:43114",
    honestyNetworkPhrase: "the Avalanche C-Chain network",
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme, or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
  sei: {
    chainName: "Sei",
    ticker: "SEI",
    tickerLabel: "SEI · PACIFIC-1",
    caip2: "eip155:1329",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "seiscan.io",
    explorerWalletUrl: (wallet) => `https://seiscan.io/address/${wallet}?chain=pacific-1`,
    networkParam: "sei",
    acceptNetwork: "eip155:1329",
    // Sei mainnet (pacific-1) CAIP-2 is "eip155:1329"; testnets are different
    // chain ids, so an exact match can't be fooled.
    isNetwork: (n) => n === "eip155:1329",
    honestyNetworkPhrase: "the Sei network",
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme, or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
  optimism: {
    chainName: "OP Mainnet",
    ticker: "OP",
    tickerLabel: "OP MAINNET",
    caip2: "eip155:10",
    asset: "USDC",
    settledBy: "an x402 facilitator",
    explorerUrl: "optimistic.etherscan.io",
    explorerWalletUrl: (wallet) => `https://optimistic.etherscan.io/address/${wallet}#tokentxns`,
    networkParam: "optimism",
    acceptNetwork: "eip155:10",
    // OP mainnet CAIP-2 is "eip155:10"; OP Sepolia is a different chain id
    // ("eip155:11155420"), so an exact match can't be fooled. Settles native
    // Circle USDC (standard "USD Coin" v2 domain, EIP-3009 verified on-chain).
    isNetwork: (n) => n === "eip155:10",
    honestyNetworkPhrase: "the OP Mainnet network",
    sellExtraHtml: `Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme, or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
};

// Chain pages for gated rails (src/gated-rails.js). Not in CHAIN_PAGES, so no
// nav, sitemap or /<chain> route names them, until src/payments.js reports the
// rail in the live offer; then the entry joins CHAIN_PAGES and every surface
// that iterates it at request time (nav, sitemap, the /<chain> page) picks it
// up. A gated rail that moves into RAILS (src/rails.js) has its page from boot,
// so graduating needs no edit here. Arc and Ink graduated into CHAIN_PAGES.
// `decimals`: the token's, where it is not the 6 the page's 402 sample assumes.
export const GATED_CHAIN_PAGES = {
  bnb: {
    chainName: "BNB Chain",
    markNotice: "Agent402 is independent and is not affiliated with or endorsed by BNB Chain or the issuer of any token named here.",
    ticker: "BNB",
    tickerLabel: "BNB CHAIN · MAINNET",
    caip2: BNB_CAIP2,
    asset: bnbToken().symbol,
    decimals: bnbToken().decimals,
    someRoutes: true,
    settledBy: "an x402 facilitator",
    explorerUrl: "bscscan.com",
    explorerWalletUrl: (wallet) => `https://bscscan.com/address/${wallet}#tokentxns`,
    networkParam: "bnb",
    acceptNetwork: BNB_CAIP2,
    // BNB Smart Chain mainnet is "eip155:56"; its testnet is a different chain
    // id ("eip155:97"), so an exact match can't be fooled.
    isNetwork: (n) => n === BNB_CAIP2,
    honestyNetworkPhrase: "the BNB Chain network",
    sellExtraHtml: `The asset is ${bnbToken().symbol}, which has ${bnbToken().decimals} decimals. Use <a href="https://www.npmjs.com/package/@x402/evm" rel="noopener"><code>@x402/evm</code></a> for the server-side scheme (EIP-712 domain <code>"${bnbToken().name}"</code>, version <code>"${bnbToken().version}"</code>), or <a href="/tollbooth"><code>agent402-tollbooth</code></a> to paywall an existing site.`,
  },
};
// The joined page takes its place in RAILS order (the nav, the sitemap and
// llms.txt iterate CHAIN_PAGES), the order a graduated rail is listed in.
const joinGatedChainPage = (caip2) => {
  for (const [key, cfg] of Object.entries(GATED_CHAIN_PAGES)) {
    if (cfg.caip2 !== caip2 || CHAIN_PAGES[key]) continue;
    const order = (k) => { const i = RAILS.findIndex((r) => r.caip2 === (k === key ? cfg : CHAIN_PAGES[k]).caip2); return i < 0 ? RAILS.length : i; };
    const entries = [...Object.entries(CHAIN_PAGES), [key, cfg]].sort(([a], [b]) => order(a) - order(b));
    for (const k of Object.keys(CHAIN_PAGES)) delete CHAIN_PAGES[k];
    for (const [k, v] of entries) CHAIN_PAGES[k] = v;
  }
};
for (const r of RAILS) joinGatedChainPage(r.caip2);
onGatedRailOffered(joinGatedChainPage);

// The x402 seller leaderboard (src/leaderboard.js) reads Base USDC only. A
// seller's payTo on another EVM chain is usually the same address, so joining
// another chain's roster to it would show Base settlements under that chain's
// name. Per-seller settlement figures render on the chain the board measures
// and nowhere else.
export const LEADERBOARD_CHAIN = "base";
/** Where a chain other than the leaderboard's own has a seller board of its
 *  own on /leaderboard (Solana's, and each ranked EVM chain's, while its
 *  switch is on), or "" for a chain no board ranks. The chain page's caption
 *  links it, so it never says counts exist for Base alone. */
export function chainBoardPath(chainKey) {
  if (chainKey === "solana") return solanaLeaderboardEnabled() ? "/leaderboard#solana" : "";
  return rankedBoardKeysOn().includes(chainKey) ? `/leaderboard#${chainKey}` : "";
}

// Chains the Smart Order Router can SPEND on (src/tools/route-execute.js
// EXTERNAL_CHAIN_BY_NETWORK), in the names a reader knows. The router pays an
// outside seller from the chain the buyer paid on, so this list is passed in
// by the server from the same configured set the router reads.
const SPEND_CHAIN_NAMES = { base: "Base", solana: "Solana", algorand: "Algorand", tempo: "Tempo" };
export const spendChainName = (c) => SPEND_CHAIN_NAMES[c] || CHAIN_PAGES[c]?.chainName || RETIRED_CHAIN_PAGES[c]?.chainName || String(c);

export function routerChainsProse(routerChains) {
  const list = (Array.isArray(routerChains) && routerChains.length ? routerChains : ["base"]).map(spendChainName);
  return list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list.at(-1)}` : list[0];
}

// Per-chain settlement premium the 402 adds to every accepts entry on that
// chain (src/payments.js NETWORK_PRICE_PREMIUMS, passed in as USD). Integer
// micro-dollars, the same arithmetic priceWithPremium uses.
export function withPremium(usdPrice, premiumUsd) {
  const p = Number(usdPrice), x = Number(premiumUsd) || 0;
  if (!Number.isFinite(p)) return p;
  return (Math.round(p * 1e6) + Math.round(x * 1e6)) / 1e6;
}

// The sell-side paragraph: protocol-level advice for a seller's own stack,
// the same on every chain apart from the chain's own SDK notes.
export function sellParagraphHtml(C) {
  const net = C.sellNetworkHtml ? esc(C.sellNetworkHtml) : `the ${esc(C.chainName)} CAIP-2 network (<code>${esc(C.caip2)}</code>)`;
  return `Accept ${net} in your 402 challenge; an x402 facilitator that supports ${esc(C.chainName)} verifies and settles each payment. ${C.sellExtraHtml} Then serve <code>/.well-known/x402</code> and list it on <a href="/sell">/sell</a> (free): the index crawler picks it up. Want a guaranteed crawl? <a href="${repoUrl("issues")}" rel="noopener">Open a seed request</a>.`;
}
// The host's on-chain tx count is our wallet's whole reading, our own canary
// and volume runs included, unlike the host card's outside-buyer figures.
const OWN_RUNS_TAG = " on-chain, our own runs included";
export const canaryLineFor = (C) => (isHostedService() ? `Every day we buy tools here over ${C.chainName} with real money, to check that paying works.` : `This server accepts payment on ${C.chainName}. Settled payments are listed below.`);

/** How many catalog tools take payment on `caip2`, by the same rules the 402
 *  builder applies (src/payments.js acceptsForItem): a tool that names its
 *  networks (`onlyNetworks`) takes only those; identity-bound and
 *  long-running tools take the EVM rails only. A tool paid from a credits key
 *  alone (`creditsOnly`) takes no chain and is counted apart. `defs` = the
 *  priced catalog. */
export function catalogPayableOn(defs, caip2) {
  const all = Array.isArray(defs) ? defs : [], list = all.filter((d) => d?.creditsOnly !== true);
  // The same rule the live 402 applies (rails.js x402RailsFor), so the page
  // cannot count a tool the 402 withholds on this chain, plus why each
  // withheld tool is withheld, so the sentence names the real reason.
  let payable = 0, evmOnly = 0;
  const pinned = new Map(); // "Base" -> tools offered on those chains only
  for (const d of list) {
    const rails = x402RailsFor(d);
    if (rails.some((r) => r.caip2 === caip2)) { payable++; continue; }
    const only = Array.isArray(d?.onlyNetworks) && d.onlyNetworks.length;
    if (only) {
      const names = rails.map((r) => r.name).join(", ") || "other chains";
      pinned.set(names, (pinned.get(names) || 0) + 1);
    } else evmOnly++;
  }
  return { payable, total: list.length, creditsOnly: all.length - list.length, excluded: { evmOnly, pinned: [...pinned].map(([networks, count]) => ({ networks, count })) } };
}

/** Whether a chain page is thin (the rule in programmatic-pages.js: a body
 *  that differs from its parent's template only by a parameter, here the
 *  chain). A chain page holds data of its own when an outside seller
 *  advertises the chain or this host has settled an outside call on it. It
 *  is thin only when both are read and both are empty: an index with no
 *  outside seller at all has not been read, and figures that are missing or
 *  not this chain's decide nothing, so the page keeps its own canonical. Pure. */
export function chainPageThin(chainKey, snapshot, host) {
  const C = CHAIN_PAGES[chainKey];
  if (!C || !Array.isArray(snapshot?.sellers)) return false;
  const outside = snapshot.sellers.filter((s) => s && s.local !== true);
  if (!outside.length) return false;
  if (outside.some((s) => (s.networks || []).some(C.isNetwork))) return false;
  if (!host || host.network !== chainKey) return false;
  return !(Number(host.externalAllTime?.settlements) > 0);
}
/** The parent a thin chain page names as its canonical: the all-chains directory. */
export const CHAIN_PAGE_PARENT = "/marketplace";
// What the sitemap reads to leave thin chain pages out: the server hands in a
// reader of the same snapshot and host figures its chain routes render from
// (it sits above this module in the import graph). Unset, no chain is thin.
let chainFactsReader = null;
export function setChainPageFactsReader(fn) { chainFactsReader = typeof fn === "function" ? fn : null; }
/** The chain keys whose page is thin right now. */
export function thinChainKeys() {
  if (!chainFactsReader) return Object.keys(CHAIN_PAGES).filter((key) => railNotOffered(CHAIN_PAGES[key].caip2));
  return Object.keys(CHAIN_PAGES).filter((key) => {
    // A self-hosted copy lists no chain it does not accept.
    if (railNotOffered(CHAIN_PAGES[key].caip2)) return true;
    try { const f = chainFactsReader(key) || {}; return chainPageThin(key, f.snapshot, f.host); } catch { return false; }
  });
}

/** Sellers with a rail on this chain: the local catalog always qualifies
 *  (every local tool's 402 offers this chain); remote sellers qualify when
 *  their crawled 402s advertise a matching network. */
export function marketSellers(chainKey, snapshot) {
  const C = CHAIN_PAGES[chainKey];
  return (snapshot?.sellers || []).filter((s) => s.local === true || (s.networks || []).some(C.isNetwork));
}

/** Every seller across every chain (local first) - backs the unified
 *  "The x402 marketplace" all-chains view (marketPage(null, …)). Unlike
 *  marketSellers this takes no chain and applies no network filter. */
export function marketSellersAll(snapshot) {
  const all = (snapshot?.sellers || []);
  return all.slice().sort((a, b) => (a.local === b.local ? 0 : a.local ? -1 : 1));
}

/** CAIP-2 network id -> chain key, via the CHAIN_PAGES isNetwork matchers.
 *  Returns null when no configured chain claims the network (e.g. a testnet). */
function chainKeyForNetwork(network) {
  for (const key of Object.keys(CHAIN_PAGES)) if (CHAIN_PAGES[key].isNetwork(network)) return key;
  return null;
}

/** Tools purchasable on this chain. Remote snapshot entries carry no
 *  per-tool list, so this is the local catalog; external sellers render
 *  seller-level. */
export function marketTools(_chainKey, snapshot) {
  const local = (snapshot?.sellers || []).find((s) => s.local === true);
  return local?.tools || [];
}

// Shared filter bar for the unified marketplace: chain tabs (links, so the
// per-chain SEO URLs stay crawlable) + sort + search. chainKey===null marks
// the "All" (/marketplace) view; a chain slug marks that chain's view. No
// Category control: the roster lists SELLERS, and sellers carry no category
// data — a select with nothing real to filter on would be a dead control.
//
// The trailing <script> wires Sort + search client-side over the roster rows'
// numeric data-* payload (see rowData in marketPageAll), the same
// progressive-enhancement style as the seller-panel switch script: the page is
// fully rendered server-side. Rows are re-ordered by moving EXISTING nodes
// (appendChild) and hidden via style.display, never innerHTML. Only the
// all-chains roster renders such rows: a chain page lists its sellers in the
// market terminal, which sorts and searches its own rows, so the controls
// and the script are left out there rather than rendered dead.
//
// EXECUTION ORDER: the bar (and this script) render ABOVE the roster, so at
// parse time zero [data-mfb-row] elements exist yet — everything is wired on
// DOMContentLoaded, once the whole roster is in the DOM. (An earlier version
// queried the rows at parse time and its zero-rows early return dead-wired
// the controls on every load; the execution-order test locks this in.)
export function marketFilterBar(chainKey, _baseUrl) {
  const tab = (key, label, href, on) =>
    `<a data-chain-tab="${key}" href="${href}" class="mfb-tab${on ? " on" : ""}">${esc(label)}</a>`;
  const tabs = [tab("all", "All", "/marketplace", chainKey == null)]
    .concat(Object.keys(CHAIN_PAGES).map((k) =>
      tab(k, CHAIN_PAGES[k].chainName, `/${k}`, k === chainKey)));
  const rowControls = chainKey == null;
  return `
  <div class="mfb" style="display:flex;flex-wrap:wrap;gap:var(--sp-2);align-items:center;margin:var(--sp-5) 0 var(--sp-1);padding:var(--sp-3);border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
    <span class="mfb-label">Chain</span>
    <div class="mfb-tabs">${tabs.join("")}</div>${rowControls ? `
    <span class="mfb-pair"><span class="mfb-label" style="margin-left:var(--sp-1);">Sort</span>
    <select class="mfb-sel" data-mfb-sort aria-label="Sort sellers by"><option value="calls">most settled</option><option value="usd">volume</option><option value="buyers">buyers</option><option value="tools">tools</option><option value="health">health</option></select></span>
    <span class="mfb-pair"><span class="mfb-label" style="margin-left:var(--sp-1);">Health</span>
    <select class="mfb-sel" data-mfb-health aria-label="Show sellers by health"><option value="">any</option><option value="1">healthy</option><option value="0">unreachable</option></select></span>
    <input class="mfb-search" data-mfb-search placeholder="search sellers" aria-label="Search sellers">` : ""}
  </div>
${rowControls ? `  <script src="/js/market-filter-bar.js"></script>` : ""}`;
}

// The notes every marketplace page shares, rendered once per page in one
// collapsed block (figuresNotesHtml) so each page leads with its own chain's
// content: what the index holds and how its rows are ordered, the row marks'
// legend, the host card's scope, and how to read the 402 sample. Collapsed,
// not removed: every sentence stays in the served HTML for crawlers and agents.
export function dispatchLegendHtml(routerChains = null) {
  return `<p class="mfb-legend"><strong style="color:var(--ink);">healthy</strong> = the last crawl of the origin succeeded, nothing more. <strong style="color:var(--ink);">router buys</strong> = this host's router, which finds and pays a seller for you, will buy from this seller right now, on the chain the badge names; <strong style="color:var(--ink);">router skips</strong> = it will not right now; it buys on ${esc(routerChainsProse(routerChains))}, paying from the chain the buyer paid on. A seller can be listed, healthy and still skipped (for example: the last crawl failed, it accepts no chain the router pays on, or it has too little settlement history yet). A row's mark names the reason, and <code>/api/index</code> carries it as <code>routerDispatchReason</code>.</p>`;
}
/** The 402 sample's amount: $0.001 in a token with `decimals` places. */
const sampleAmount = (decimals = 6) => `1${"0".repeat(decimals - 3)}`;
export function figuresNotesHtml({ chainName = null, routerChains = null, host = null, challenge = false, decimals = 6 } = {}) {
  const items = [
    `<p>${chainName ? `An open index of the whole ${esc(chainName)} x402 economy: this host` : "This host"} plus every independent seller the crawl finds, the x402 Bazaar discovery listing included, so other venues' listings appear here too. Each origin is re-probed ${crawlIntervalLabel()}, and rows are ordered by settled calls, then crawl health.</p>`,
    dispatchLegendHtml(routerChains),
    host ? `<p>${esc(hostCardNotes(host))}</p>` : "",
    challenge ? `<p>In the 402 challenge sample, <code>amount</code> is in the token's smallest unit (${decimals} decimals: ${sampleAmount(decimals)} = $0.001) and <code>asset</code> is the token's on-chain id.</p>` : "",
  ].filter(Boolean);
  return `
  <details id="about-figures" class="ml-notes">
    <summary>About these figures</summary>
    <div class="ml-notes-body ml-measure">${items.join("")}</div>
  </details>`;
}

  // Dispatch badge, rendered ONLY when the handler labelled the seller
// (src/dispatch-eligibility.js via server.js labelledSnapshotAsync); an
// unlabelled snapshot renders no badge rather than a guessed one.
// On a chain the router spends on, the badge reads that chain's own verdict.
// Anywhere else (a chain it cannot pay on, or the all-chains view) an
// eligible seller says WHICH chain the router would pay it on, so "dispatch"
// on /polygon never reads as "the router pays this seller on Polygon".
export function dispatchVerdict(s, chainKey = null) {
  if (s.local || s.routerDispatchEligible === undefined) return null;
  const byChain = s.routerDispatchByChain && typeof s.routerDispatchByChain === "object" ? s.routerDispatchByChain : {};
  const here = chainKey ? byChain[chainKey] : null;
  const eligible = here ? !!here.eligible : !!s.routerDispatchEligible;
  const reason = String((here ? here.reason : s.routerDispatchReason) || "").replace(/_/g, " ");
  const via = here ? "" : Object.keys(byChain).filter((c) => byChain[c]?.eligible).map(spendChainName).join(", ");
  return { eligible, reason, via };
}
export function dispatchBadge(s, chainKey = null) {
  const v = dispatchVerdict(s, chainKey);
  if (!v) return "";
  return v.eligible
    ? ` <span class="mlr-dispatch" title="the router will buy from this seller (${esc(v.reason)})" style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--accent);">router buys${v.via ? ` via ${esc(v.via)}` : ""}</span>`
    : ` <span class="mlr-dispatch off" title="the router does not buy from this seller now: ${esc(v.reason)}" style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);">router skips &middot; ${esc(v.reason)}</span>`;
}

function categoryGroups(tools, { maxCategories = 12, maxPerCategory = 6 } = {}) {
  const byCat = new Map();
  for (const t of tools) {
    if (!byCat.has(t.category)) byCat.set(t.category, []);
    byCat.get(t.category).push(t);
  }
  return [...byCat.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, maxCategories)
    .map(([category, list]) => ({
      category,
      label: CATEGORIES[category]?.label || category,
      shown: list.slice(0, maxPerCategory),
      more: Math.max(0, list.length - maxPerCategory),
    }));
}

function agoLabel(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Our own newest settle on a rail: revenue-live's lastInbound (carried
 *  across scan windows, marked internal), else the newest transfer in the
 *  rail's recent rows that one of our wallets paid. Never an outside buyer's:
 *  a transaction hash resolves to its payer on chain. */
export function ownLatestSettle(rail) {
  if (rail?.lastInbound?.internal === true) return rail.lastInbound;
  return (Array.isArray(rail?.recent) ? rail.recent : []).find((t) => t && t.when && t.internal === true) || null;
}

// Rail-manifest "daily canary" status — derived from the same `rail` object
// the page already fetched (no new network calls). A settlement younger than
// 36h reads as proof of life; anything older or missing reads "unavailable"
// rather than a stale check mark.
function canaryManifestStatus(rail) {
  // Our own newest settle on the rail (see ownLatestSettle). An outside
  // buyer's transfer is never read here: this row is the CANARY's status.
  const latest = ownLatestSettle(rail);
  const ts = latest?.when ? Date.parse(latest.when) : NaN;
  if (!latest || !Number.isFinite(ts)) return { text: "unavailable", color: "var(--muted)" };
  const ageMs = Date.now() - ts;
  if (ageMs < 0 || ageMs >= 36 * 3600_000) return { text: "unavailable", color: "var(--muted)" };
  return { text: `✓ settled ${agoLabel(ageMs)}`, color: "var(--ok)" };
}

// The SELLERS LISTED card's caption: the host is not counted (its own card
// says so), and hosts merge into one seller only where the Base leaderboard
// groups their wallets, so the figure is origins after that merge.
// One tag per span, wrapping between tags (DESIGN.md: a run of tags is .ml-meta).
function sellersListedNote(merged, origins, { host = true } = {}) {
  return `<span>${Number(origins).toLocaleString("en-US")} origins indexed</span><span>${merged ? "one per wallet" : "one per origin"}</span>${host ? "<span>host not counted</span>" : ""}`;
}

// "N of the M tools in the catalog take USDC on X": derived from the same
// rules the 402 builder applies (catalogPayableOn). Without the figures it
// claims no count.
function payableSentence(p, C) {
  const n = Number(p?.payable), t = Number(p?.total);
  if (Number.isFinite(n) && Number.isFinite(t) && t > 0) {
    // Tools paid from a credits key alone take no wallet payment: "tools" is said of the rest.
    const only = Number(p.creditsOnly) || 0, tools = `<a href="/tools">our ${t.toLocaleString("en-US")} ${only ? "wallet-paid " : ""}tools</a>`;
    if (n === t) return `Every one of ${tools} takes ${esc(C.asset)} on ${esc(C.chainName)}`;
    const x = p.excluded || {};
    const k = (c) => c.toLocaleString("en-US");
    const why = [
      ...(x.evmOnly ? [`${k(x.evmOnly)} identity-bound or long-running tool${x.evmOnly === 1 ? " settles" : "s settle"} on EVM chains only`] : []),
      ...(Array.isArray(x.pinned) ? x.pinned : []).map((g) => `${k(g.count)} tool${g.count === 1 ? " is" : "s are"} offered on ${esc(g.networks)} only`),
    ];
    return `${n.toLocaleString("en-US")} of ${tools} take ${esc(C.asset)} on ${esc(C.chainName)}${why.length ? ` (${why.join("; ")})` : ""}`;
  }
  // Only some routes carry this chain's accept (it must fit beside the listing).
  if (C.someRoutes) return `Every one of <a href="/tools">our tools</a> whose 402 lists ${esc(C.chainName)} takes ${esc(C.asset)} there`;
  return `<a href="/tools">Our tools</a> take ${esc(C.asset)} on ${esc(C.chainName)}`;
}

// A scan whose newest payments could not be read this time (the read lanes
// were busy or the day's background read share was spent), or one served from
// the store that was last current more than ACTIVITY_AS_OF_AFTER_MS ago (a
// restart after a long stop), says when they were last read in full, so a
// chart is never read as fresher than it is. A scan that carries no such time
// (every chain but Solana) prints nothing.
export const ACTIVITY_AS_OF_AFTER_MS = 30 * 60_000;
export function activityAsOfNote(activity, now = Date.now()) {
  if (!activity) return "";
  const t = Date.parse(activity.asOf || "");
  if (!activity.refreshHeld && !(Number.isFinite(t) && now - t > ACTIVITY_AS_OF_AFTER_MS)) return "";
  if (!Number.isFinite(t)) return "newest payments not read yet";
  return `as of ${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

// Activity section — x402scan-style Transactions / Volume / Buyers cards
// with per-day bars. Same honesty rules as the receipts: no data → say so
// plainly, capped scan → "a floor".
export function marketActivityHtml(chainKey, activity, selected) {
  const C = CHAIN_PAGES[chainKey];
  const external = !!(selected && !selected.local && selected.host);
  const scopeLabel = external ? esc(String(selected.host).toUpperCase()) : "THIS HOST";
  if (!activity || activity.error || !Array.isArray(activity.buckets) || !activity.buckets.length) {
    const why = external
      ? `activity unavailable for this seller - no ${C.chainName} payTo advertised in its 402s, or the scan failed`
      : "activity scan temporarily unavailable";
    return `
  <h2 id="activity" style="font-size:var(--fs-xl);font-weight:700;margin:var(--sp-7) 0 var(--sp-3h);border-bottom:1px solid var(--hairline);padding-bottom:var(--sp-2);">Activity</h2>
  <p style="color:var(--muted);font-size:var(--fs-md);margin:0;">${why} - settlements remain independently verifiable on ${esc(C.explorerUrl)}</p>`;
  }
  const bars = (key) => {
    const max = maxOf(activity.buckets.map((b) => Number(b[key]) || 0));
    return `<div style="display:flex;align-items:flex-end;gap:var(--sp-0h);height:46px;margin-top:var(--sp-3);">${activity.buckets
      .map((b) => {
        const v = Number(b[key]) || 0;
        const h = max > 0 && v > 0 ? Math.max(3, Math.round((v / max) * 46)) : 2;
        const label = key === "usd" ? usd(v) : v;
        return `<div title="${esc(b.date)}: ${esc(label)}" style="flex:1;height:${h}px;background:${v > 0 ? "var(--accent)" : "var(--hairline)"};"></div>`;
      })
      .join("")}</div>`;
  };
  const card = (label, value, key) => `
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);">
      <div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">${label}</div>
      <div style="font-size:var(--fs-2xl);font-weight:800;">${value}</div>${bars(key)}
    </div>`;
  const t = activity.totals || {};
  const note = [
    external
      ? `all inbound ${C.asset} to this one advertised x402 payTo wallet (the seller card above can fold several wallets) - may include non-x402 transfers`
      : `all inbound ${C.asset} settlements to this host's ${C.chainName} wallet`,
    t.internalTx ? `includes ${t.internalTx} internal canary buy${t.internalTx === 1 ? "" : "s"}` : "",
    activity.truncated ? "scan capped - totals are a floor" : "",
    activityAsOfNote(activity),
  ].filter(Boolean).join(" · ");
  return `
  <div id="activity" style="display:flex;align-items:baseline;justify-content:space-between;gap:var(--sp-3h);flex-wrap:wrap;margin:var(--sp-7) 0 var(--sp-3h);border-bottom:1px solid var(--hairline);padding-bottom:var(--sp-2);">
    <h2 style="font-size:var(--fs-xl);font-weight:700;margin:0;">Activity</h2>
    <span style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">${scopeLabel} · PAST ${esc(activity.days)} DAYS</span>
  </div>
  <div class="ml-2col" style="display:grid;grid-template-columns:repeat(3,1fr);gap:var(--sp-3h);">
    ${card("TRANSACTIONS", Number(t.tx || 0).toLocaleString("en-US"), "tx")}
    ${card("VOLUME", usd(t.usd || 0), "usd")}
    ${card("BUYERS", Number(t.buyers || 0).toLocaleString("en-US"), "buyers")}
  </div>
  <p style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);margin:var(--sp-2) 0 0;">${note}</p>`;
}

// Seller card — shown when an external seller is selected from the roster. The
// chain-level top cards (SELLERS / TOOLS / LATEST SETTLE / PRICE FLOOR) stay
// chain-wide; this card gives the SELECTED seller's own numbers.
//
// Headline SETTLED CALLS / VOLUME / BUYERS come from the leaderboard `stat`
// (the same rolling-window aggregate the roster's "· N tx" suffix uses) so the
// list and the card always agree — it also folds in ALL of a seller's grouped
// payTo wallets, not just the one advertised on this chain, so a router whose
// real volume lives on a second wallet isn't undercounted. When a seller has no
// leaderboard row (too small / off-chain-window), we fall back to the scoped
// on-chain scan's totals; that scan is bounded by a time budget rather than a
// record count now, so a total it did not finish is rendered as a floor ("N+"). The on-chain scan still powers the 30-day Activity
// charts below regardless — that's where its per-address precision belongs.
export function sellerCardHtml(chainKey, seller, sel, activity, stat, payTo, windowLabel) {
  const C = CHAIN_PAGES[chainKey];
  if (!sel || sel.local || !seller) return "";
  const t = (activity && activity.totals) || {};
  const fromLb = !!stat; // leaderboard row matched this seller's payTo
  const capped = !fromLb && !!activity?.truncated; // on-chain fallback hit the scan ceiling
  const plus = capped ? "+" : "";
  const calls = Number(fromLb ? stat.calls : t.tx ?? 0);
  const vol = Number(fromLb ? stat.usd : t.usd ?? 0);
  const buyers = Number(fromLb ? stat.buyers : t.buyers ?? 0);
  const winLabel = fromLb ? (windowLabel || "7d") : `${activity?.days || 30}d`;
  const toolN = Number(seller.toolCount) || 0; // a count is rendered as a number, whatever the record holds
  // Three states, not two. A registry-only record (the origin never answered
  // us) is neither "healthy" nor proven dead: we hold a third party's listing
  // and nothing from the seller. Calling that "healthy" is what put ~32% of the
  // index on this page wearing a green dot.
  // The seller-facing half of #645: when we did NOT read their spec path, say
  // so here rather than only in our own logs. A gap nobody can see is a gap
  // nobody fixes, and this one cost a seller 686 pointless requests.
  const note = discoveryNote(seller);
  const health = seller.routable
    ? "healthy"
    : (seller.originResponded === false ? "listed, unverified" : "unreachable");
  const firstSeen = (Array.isArray(activity?.buckets) ? activity.buckets.find((b) => Number(b.tx) > 0) : null)?.date || null;
  const host = String(sel.host || "");
  const name = sel.name || humanSellerName(seller) || host;
  const cell = (label, value) => `<div style="padding:var(--sp-3) var(--sp-3h);">
      <div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.08em;color:var(--on-panel-dim);">${label}</div>
      <div style="font-size:var(--fs-xl);font-weight:800;color:var(--on-panel-soft);margin-top:var(--sp-0h);font-variant-numeric:tabular-nums;">${value}</div></div>`;
  return `
  <div id="seller-card" style="background:var(--panel);--accent:var(--accent-lit);border:1px solid var(--hairline);margin:var(--sp-6) 0 0;border-radius:var(--radius);">
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:var(--sp-3);flex-wrap:wrap;padding:var(--sp-3h) var(--sp-4);border-bottom:1px solid var(--panel-rule-2);">
      <div style="min-width:0;">
        <div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--on-panel-dim);letter-spacing:.08em;">SELLER &middot; ${esc(C.chainName.toUpperCase())}</div>
        <a href="${safeHref(seller.homepage)}" rel="noopener" style="font-weight:800;font-size:var(--fs-lg);color:var(--on-panel-soft);text-decoration:none;overflow-wrap:anywhere;">${esc(name)}</a>
        <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--on-panel-dim);overflow-wrap:anywhere;">${esc(host)}</div>
      </div>
      <div style="display:flex;gap:var(--sp-3);align-items:center;font-family:var(--font-mono);font-size:var(--fs-xs);white-space:nowrap;">
        <span style="color:${seller.routable ? "var(--accent-lit)" : "var(--on-panel-dim)"};">&#9679; ${health}</span>
        <a href="/${chainKey}" data-seller-link data-seller-host="" data-seller-local="1" style="color:var(--on-panel-dim);text-decoration:none;">clear &#10005;</a>
      </div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));border-bottom:1px solid var(--panel-rule-2);">
      ${cell("SETTLED CALLS", calls.toLocaleString("en-US") + plus)}
      ${cell("VOLUME", usd(vol) + plus)}
      ${cell("BUYERS", buyers.toLocaleString("en-US") + plus)}
      ${cell("TOOLS", toolN.toLocaleString("en-US"))}
    </div>
    ${note ? `<div style="padding:var(--sp-2) var(--sp-4);font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--on-panel-dim);line-height:1.7;border-bottom:1px solid var(--panel-rule-2);overflow-wrap:anywhere;">discovery &middot; ${esc(note)}</div>` : ""}
    <div style="padding:var(--sp-2) var(--sp-4);font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--on-panel-dim);line-height:1.7;overflow-wrap:anywhere;">rolling ${esc(winLabel)} totals${capped ? " (scan capped - a floor)" : ""} &middot; payTo ${payTo ? esc(payTo) : `not advertised on ${esc(C.chainName)}`}${firstSeen ? ` &middot; first settlement in the ${esc(String(activity?.days || 30))}-day scan ${esc(firstSeen)}` : ""}${payTo ? ` &middot; <a href="${esc(C.explorerWalletUrl(payTo))}" rel="noopener" style="color:var(--accent-lit);text-decoration:none;">verify on ${esc(C.explorerUrl)} &rarr;</a>` : ""}</div>
    ${sellerReputationLineHtml(seller, host)}
    ${((fp) => (fp ? `<div style="padding:var(--sp-2) var(--sp-4);font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--on-panel-dim);line-height:1.7;border-top:1px solid var(--panel-rule-2);overflow-wrap:anywhere;">${freePreviewLinkHtml(fp, esc)}</div>` : ""))(freePreviewFieldFor(seller.origin))}
    ${seller.bazaar && (seller.bazaar.calls30d > 0 || seller.bazaar.payers30d > 0) ? `<div style="padding:var(--sp-2) var(--sp-4);font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--on-panel-dim);line-height:1.7;border-top:1px solid var(--panel-rule-2);overflow-wrap:anywhere;">x402 Bazaar discovery listing, last 30 days (its measurement, not ours) &middot; ${Number(seller.bazaar.calls30d || 0).toLocaleString("en-US")} calls &middot; ${Number(seller.bazaar.payers30d || 0).toLocaleString("en-US")} distinct payers${seller.bazaar.lastCalledAt ? ` &middot; last call ${esc(String(seller.bazaar.lastCalledAt).slice(0, 10))}` : ""}</div>` : ""}
  </div>`;
}

// The seller's reputation, one line: what this server's own crawl and the
// router's own paid calls measured (src/seller-reputation.js), as the free
// summary: one word per metric (high, medium, low), "not enough data" under
// its minimum sample. No score is on it (the readings held and needed are
// in the summary's own fields, which this line does not show).
// A re-check that read the listing and no paywall says so, and why.
const RECHECK_REASON_LABELS = Object.freeze({
  probe_malformed: "our probe was not a well-formed request for the route",
  probe_incomplete: "our probe did not complete",
  paywall_not_probed: "not probed since the request",
  not_read: "no crawl read was recorded for the request",
});
// The reputation answer is keyed by an indexed origin (/api/reputation reads
// the crawl cache). A card for a seller the crawl does not hold (a registry
// row, an origin under a path its host does not resolve to) linked a 404, so
// the link names the key the route resolves, and a card with none carries
// the line without a link. server.js wires the resolver (reputationKeyOf).
let reputationKeyReader = null;
export function setReputationKeyReader(fn) { reputationKeyReader = typeof fn === "function" ? fn : null; }
function reputationKeyFor(origin) {
  try { return reputationKeyReader ? reputationKeyReader(origin) || null : null; } catch { return null; }
}
export function sellerReputationLineHtml(seller, host) {
  if (!seller?.origin) return "";
  const repKey = reputationKeyFor(seller.origin);
  const rep = reputationSummaryOf(sellerReputation(seller.origin));
  const parts = Object.entries(METRIC_LABELS).map(([k, label]) => {
    const m = rep.metrics[k];
    return m?.status === "scored" ? `${esc(label)} ${esc(m.level)}` : `${esc(label)}: not enough data`;
  });
  const overall = rep.verdict !== "not-enough-data" ? `overall ${esc(rep.verdict)}` : "overall: not enough data";
  const issue = rep.measurementIssue ? ` &middot; ${rep.measurementIssue.days.length} day(s) left out: ${esc(rep.measurementIssue.status)}` : "";
  const rechecked = ` &middot; last re-checked ${rep.lastRecheckedAt ? esc(rep.lastRecheckedAt.slice(0, 10)) : "never"}${rep.recheck?.status === "not-measured" ? ` (paywall not measured: ${esc(RECHECK_REASON_LABELS[rep.recheck.reason] || "not probed since the request")})` : ""}`;
  return `<div id="seller-reputation" style="padding:var(--sp-2) var(--sp-4);font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--on-panel-dim);line-height:1.7;border-top:1px solid var(--panel-rule-2);overflow-wrap:anywhere;">reputation, our own measurements over ${REPUTATION_WINDOW_DAYS} days &middot; ${overall} &middot; ${parts.join(" &middot; ")}${issue}${rechecked}${repKey ? ` &middot; <a href="/api/reputation?seller=${encodeURIComponent(repKey)}" rel="nofollow" style="color:var(--accent-lit);text-decoration:none;">method and data &rarr;</a> &middot; <a href="${esc(sellerStatusHref(repKey))}" style="color:var(--accent-lit);text-decoration:none;">listing status &rarr;</a>` : ""}</div>`;
}

// The swappable panel = seller card (if a seller is picked) + Activity charts.
// Rendered both server-side inside the page and by the /api/market/:chain/panel
// endpoint the client fetches for in-place seller switching, so both stay
// identical. Self-contained: resolves the picked seller + its leaderboard stat.
export function marketPanelHtml(chainKey, { snapshot, activity, selectedSeller, leaderboardSnap } = {}) {
  const C = CHAIN_PAGES[chainKey];
  const sellers = marketSellers(chainKey, snapshot);
  const hostL = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ""; } };
  const picked = selectedSeller && !selectedSeller.local
    ? sellers.find((s) => !s.local && hostL(s.homepage || s.origin) === String(selectedSeller.host || "").toLowerCase()) || null
    : null;
  const payTo = picked ? (Object.entries(picked.payToByNetwork || {}).find(([net]) => C.isNetwork(net))?.[1] || null) : null;
  let stat = null;
  if (payTo && chainKey === LEADERBOARD_CHAIN) {
    const rows = Array.isArray(leaderboardSnap?.leaderboard) ? leaderboardSnap.leaderboard : [];
    const hit = rows.find((r) => (r.wallets && r.wallets.length ? r.wallets : [r.wallet]).some((w) => String(w).toLowerCase() === String(payTo).toLowerCase()));
    if (hit) stat = { calls: hit.callsSettled || 0, usd: hit.totalUsd || 0, buyers: hit.uniqueBuyers || 0 };
  }
  return sellerCardHtml(chainKey, picked, selectedSeller, activity, stat, payTo, leaderboardSnap?.windowLabel) + marketActivityHtml(chainKey, activity, selectedSeller);
}

export function marketPage(chainKey, baseUrl, opts = {}) {
  if (chainKey == null) return marketPageAll(baseUrl, opts);
  return runSteps(marketPageChainSteps(chainKey, baseUrl, opts));
}
/** Test hook: one chain page's steps, to time each one. */
export function _marketPageChainStepsForTest(chainKey, baseUrl, opts) { return marketPageChainSteps(chainKey, baseUrl, opts); }
// One chain page as steps (the walks over its sellers yield every
// PAGE_YIELD_ROWS rows): marketPage runs them back to back and
// marketPageAsync across turns, so both render the same bytes.
function* marketPageChainSteps(chainKey, baseUrl, opts = {}) {
  const { snapshot, rail, activity, selectedSeller, wallet, leaderboardSnap, all = false, host = null, payable = null, premiumUsd = 0, floorUsd = 0, routerChains = null, gatewayBatched = false, cashcat = "" } = opts;
  const C = CHAIN_PAGES[chainKey];
  const measured = chainKey === LEADERBOARD_CHAIN;
  const lbWindow = leaderboardSnap?.windowLabel || null;
  const effectiveWallet = wallet || C.wallet;
  // Stellar/Algorand ship a committed public default wallet in CHAIN_PAGES;
  // the EVM + Solana rails don't (WALLET_ADDRESS/SOLANA_WALLET_ADDRESS are
  // Railway-only secrets, never hardcoded here) - falling back to the bare
  // explorer domain keeps the link honest instead of pointing at
  // "/address/undefined" when no wallet was passed at the route level.
  const walletExplorerUrl = effectiveWallet ? C.explorerWalletUrl(effectiveWallet) : `https://${C.explorerUrl}`;
  const sellers = marketSellers(chainKey, snapshot);
  const tools = marketTools(chainKey, snapshot);
  yield;
  // The page's seller count, from the same function the nav and the
  // /marketplace grid read (host excluded; merged only where the roster merges).
  const sellerCount = yield* marketOperatorCountSteps(chainKey, snapshot, leaderboardSnap);

  // Per-seller settlement stats for the roster (#tx column) and the seller card,
  // joined from the leaderboard snapshot by the seller's payTo on THIS chain.
  // The leaderboard scans Base USDC, so counts only populate for Base sellers;
  // other chains fall back to the scoped activity scan (which the seller card
  // uses directly). Match against every wallet the leaderboard grouped together.
  const statByWallet = new Map();
  (measured && Array.isArray(leaderboardSnap?.leaderboard) ? leaderboardSnap.leaderboard : []).forEach((r, i) => {
    // `gid` = the leaderboard ROW this wallet belongs to. Two roster hosts are
    // the same economic seller iff their payTos resolve to the same gid — this
    // catches both a shared payTo address AND distinct wallets the leaderboard
    // grouped under one operator (payment = identity).
    const stat = { calls: r.callsSettled || 0, usd: r.totalUsd || 0, buyers: r.uniqueBuyers || 0, gid: `lb${i}` };
    for (const w of (r.wallets && r.wallets.length ? r.wallets : [r.wallet])) if (w) statByWallet.set(String(w).toLowerCase(), stat);
  });
  const sellerPayTo = (s) => (s && !s.local ? (Object.entries(s.payToByNetwork || {}).find(([net]) => C.isNetwork(net))?.[1] || null) : null);
  // THIS HOST joins by the page's own wallet: the same on-chain reading as
  // every other row, which for our wallet includes our own canary and volume
  // runs. The row is pinned, never ranked, and its figure says so (ownTx).
  const statOfSeller = (s) => { const p = s?.local ? effectiveWallet : sellerPayTo(s); return p ? statByWallet.get(String(p).toLowerCase()) || null : null; };
  // Each seller's stat is joined once, ahead of the sort that reads it for
  // every comparison (a pure join of fixed inputs, so the same value).
  const statMemo = new Map();
  for (let i = 0; i < sellers.length; i++) {
    statMemo.set(sellers[i], statOfSeller(sellers[i]));
    if (i % PAGE_YIELD_ROWS === PAGE_YIELD_ROWS - 1) yield;
  }
  const sellerStat = (s) => (statMemo.has(s) ? statMemo.get(s) : statOfSeller(s));
  const hostOf = (u) => { try { return new URL(u).host; } catch { return ""; } };

  // Surface the sellers worth clicking: most on-chain settled calls, then
  // healthy, then tool-rich. THIS HOST is NOT pinned — the neutral-index claim
  // means we rank by the same numbers as everyone else (the badge marks us).
  sellers.sort((a, b) => {
    const ca = sellerStat(a)?.calls || 0, cb = sellerStat(b)?.calls || 0;
    if (ca !== cb) return cb - ca;
    if (!!a.routable !== !!b.routable) return a.routable ? -1 : 1;
    return (b.toolCount || 0) - (a.toolCount || 0);
  });
  yield;

  // Collapse hosts that settle to the SAME leaderboard group into one roster
  // row, so a group's tx total isn't repeated per host (it reads as 2–3× the
  // real volume otherwise). One row per settling seller; the canonical host is
  // the one on a real domain (not a throwaway platform subdomain), then the
  // richest catalog. Sellers with no leaderboard row aren't grouped — there's no
  // shared-wallet evidence — so the discovery long-tail stays fully listed.
  const PLATFORM_HOST = /\.(up\.railway\.app|run\.app|onrender\.com|fly\.dev|herokuapp\.com|vercel\.app|ondigitalocean\.app|workers\.dev)$/i;
  const prefRank = (s) => (PLATFORM_HOST.test(hostOf(s.homepage)) ? 1 : 0);
  const better = (a, b) => {
    if (prefRank(a) !== prefRank(b)) return prefRank(a) < prefRank(b) ? a : b;
    if ((a.toolCount || 0) !== (b.toolCount || 0)) return (a.toolCount || 0) > (b.toolCount || 0) ? a : b;
    return hostOf(a.homepage).length <= hostOf(b.homepage).length ? a : b;
  };
  const extraByGid = new Map(); // gid -> count of collapsed sibling endpoints
  const primaryByGid = new Map(); // gid -> the seller currently rendered for the group
  const rosterSellers = [];
  let walked = 0;
  for (const s of sellers) {
    if (++walked % PAGE_YIELD_ROWS === 0) yield;
    const gid = s.local ? null : sellerStat(s)?.gid;
    if (!gid) { rosterSellers.push(s); continue; }
    const cur = primaryByGid.get(gid);
    if (!cur) { primaryByGid.set(gid, s); extraByGid.set(gid, 0); rosterSellers.push(s); continue; }
    extraByGid.set(gid, extraByGid.get(gid) + 1);
    const winner = better(cur, s);
    if (winner !== cur) { rosterSellers[rosterSellers.indexOf(cur)] = winner; primaryByGid.set(gid, winner); }
  }
  // Pin THIS HOST to the top of the chain roster (same transparency rule as the
  // all-view): the operator's own listing is always the first, clearly-badged
  // row; every independent seller stays ranked by its own on-chain volume below.
  const localIdx = rosterSellers.findIndex((s) => s.local);
  if (localIdx > 0) { const [loc] = rosterSellers.splice(localIdx, 1); rosterSellers.unshift(loc); }
  // How many collapsed hosts the surviving row stands for, so the terminal
  // row discloses them ("+N") instead of hiding them.
  const extraOf = (s) => { const gid = s.local ? null : sellerStat(s)?.gid; return gid ? extraByGid.get(gid) || 0 : 0; };
  // What the 402 asks on THIS chain: the catalog price plus the chain's
  // settlement premium, raised to the chain's price floor, when it has them.
  const floor = Number(floorUsd) > 0 ? Number(floorUsd) : 0;
  const onChain = (p) => { const v = withPremium(p, premiumUsd); return Number.isFinite(v) ? Math.max(v, floor) : v; };
  const prices = tools.map((t) => onChain(Number(t.price))).filter((n) => Number.isFinite(n) && n > 0);
  const low = prices.length ? minOf(prices) : onChain(0.001);
  const high = prices.length ? maxOf(prices) : onChain(0.5);
  // The tools this chain pays for, when the caller counted them.
  const chainTools = Number(payable?.payable) > 0 ? Number(payable.payable) : tools.length;
  const premiumNote = (Number(premiumUsd) > 0 ? ` (each price includes a ${usd(premiumUsd)} settlement premium on ${esc(C.chainName)}, as its 402 states)` : "")
    + (floor > 0 ? ` (no call on ${esc(C.chainName)} is priced below ${usd(floor)}, as its 402 states)` : "");
  const groups = categoryGroups(tools);
  // Our own newest settle (canary or volume run), never an outside buyer's:
  // a transaction hash resolves to its payer on chain.
  const own = ownLatestSettle(rail);
  const latest = own && own.tx ? own : null;

  const receiptHtml = latest
    ? `<p style="margin:var(--sp-2) 0 0;">Our latest own settlement: ${latest.usd != null ? `<strong>${usd(latest.usd)} ${esc(C.asset)}</strong> · ` : ""}<a href="${esc(latest.tx)}" rel="noopener">on-chain receipt</a>${latest.when ? ` · ${esc(latest.when)}` : ""}</p>`
    : `<p style="margin:var(--sp-2) 0 0;color:var(--muted);">live receipts temporarily unavailable - settlements remain verifiable at <a href="${esc(walletExplorerUrl)}" rel="noopener">${esc(C.explorerUrl)}</a></p>`;


  // Which seller's activity is on screen: default is this host; an external
  // pick highlights that seller and re-scopes the Activity section.
  const selHost = selectedSeller && !selectedSeller.local ? String(selectedSeller.host || "").toLowerCase() : null;
  const statsHtml = `
  <div class="ml-2col" style="display:grid;grid-template-columns:repeat(4,1fr);gap:var(--sp-3h);margin:var(--sp-5) 0 0;">
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">SELLERS LISTED</div><div style="font-size:var(--fs-2xl);font-weight:800;">${sellerCount.toLocaleString("en-US")}</div><div class="ml-meta" style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);margin:var(--sp-0h) 0 0;">${sellersListedNote(measured, sellers.filter((s) => !s.local).length)}</div></div>
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">OUR TOOLS</div><div style="font-size:var(--fs-2xl);font-weight:800;">${tools.length.toLocaleString("en-US")}</div></div>
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">OUR LATEST SETTLE</div><div style="font-size:var(--fs-2xl);font-weight:800;">${latest && latest.usd != null ? usd(latest.usd) : "-"}</div><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);margin-top:var(--sp-0h);">a purchase we made ourselves</div></div>
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">PRICE FLOOR</div><div style="font-size:var(--fs-2xl);font-weight:800;">${usdExact(low)}</div>${Number(premiumUsd) > 0 ? `<div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);margin-top:var(--sp-0h);">premium included</div>` : ""}</div>
  </div>`;

  const honesty = rosterSellers.length === 1 && rosterSellers[0]?.local
    ? `<p style="color:var(--muted);font-size:var(--fs-md);">1 seller live - discovery is open, and external sellers are added automatically when their x402 challenges advertise ${C.honestyNetworkPhrase}.</p>`
    : "";

  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: `Agent402 on ${C.chainName}`,
      url: `${baseUrl}/${chainKey}`,
      description: `Pay-per-call tools for AI agents, settled in ${C.asset} on ${C.chainName} via the x402 protocol. ${chainTools} tools live.`,
      mainEntity: {
        "@type": "OfferCatalog",
        name: `${C.chainName}-payable agent tools`,
        numberOfItems: chainTools,
        itemListElement: { "@type": "AggregateOffer", priceCurrency: "USD", lowPrice: String(low), highPrice: String(high), offerCount: chainTools },
      },
    },
    breadcrumbLd(baseUrl, [HOME_CRUMB, ["Marketplace", "/marketplace"], [C.chainName, `/${chainKey}`]]),
  ];

  const formHtml = `
  <div id="list-api" style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-4h) var(--sp-4h);margin-top:var(--sp-4);border-radius:var(--radius);">
    <div style="font-weight:800;font-size:var(--fs-base);margin-bottom:var(--sp-2);">List your API</div>
    <label for="reg-origin" style="display:block;font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);text-transform:uppercase;letter-spacing:.08em;margin-bottom:var(--sp-1);">Your API's origin</label>
    <div style="display:flex;gap:var(--sp-2);">
      <input id="reg-origin" type="url" placeholder="https://api.example.com" style="flex:1;font-family:var(--font-mono);font-size:var(--fs-sm);padding:var(--sp-2) var(--sp-3);border:1px solid var(--hairline);background:var(--paper);color:var(--ink);">
      <button class="btn btn-primary btn-sm" id="reg-go">Submit</button>
    </div>
    <div id="reg-out" role="status" aria-live="polite" data-listed-note="${esc(C.chainName)} sellers appear on this page; all sellers appear on /marketplace." style="font-size:var(--fs-sm);line-height:1.5;color:var(--muted);margin-top:var(--sp-2);">We probe your origin's x402 surface and list you if it answers.</div>
  </div>
  <script src="/js/reg-form.js"></script>`;

  const canary = canaryManifestStatus(rail);
  // A value given as parts ([phrase, note]) keeps each part whole: the row wraps
  // between its label and the value, and the value between its parts.
  const manifestRow = (label, value) => Array.isArray(value)
    ? `<div style="display:flex;flex-wrap:wrap;align-items:baseline;column-gap:var(--sp-2);"><span style="color:var(--muted);flex:none;">${label}</span><span style="flex:1 1 16px;border-bottom:1.5px dotted var(--dash);transform:translateY(-4px);"></span><span style="font-weight:700;margin-left:auto;display:flex;flex-wrap:wrap;justify-content:flex-end;column-gap:.6em;">${value.map((p) => `<span style="white-space:nowrap;">${p}</span>`).join("")}</span></div>`
    : `<div style="display:flex;align-items:baseline;gap:var(--sp-2);"><span style="color:var(--muted);flex:none;">${label}</span><span style="flex:1;border-bottom:1.5px dotted var(--dash);transform:translateY(-4px);"></span><span style="font-weight:700;min-width:0;overflow-wrap:anywhere;text-align:right;">${value}</span></div>`;
  const railManifestHtml = `
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-4h) var(--sp-4h);border-radius:var(--radius);">
      <div style="display:flex;flex-direction:column;gap:var(--sp-1);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.1em;color:var(--muted);border-bottom:1px dashed var(--dash);padding-bottom:var(--sp-2);margin-bottom:var(--sp-3);"><span>·· NETWORK DETAILS ··</span><span>${esc(C.tickerLabel)}</span></div>
      <div style="display:flex;flex-direction:column;gap:var(--sp-2);font-family:var(--font-mono);font-size:var(--fs-sm);">
        ${manifestRow("network", esc(C.caip2))}
        ${manifestRow("wires", C.mpp ? "x402 + MPP" : "x402")}
        ${manifestRow("asset", esc(C.asset))}
        ${manifestRow("settled by", esc(C.settledBy))}
        ${manifestRow("buyer gas", Number(premiumUsd) > 0 ? ["none, the buyer only signs", `(a ${esc(usd(premiumUsd))}`, "settlement premium is in the price)"] : ["none, the buyer only signs"])}
        ${gatewayBatched ? manifestRow("batched option", ["Circle Gateway, no gas per payment", "after a USDC deposit,", "settled off chain in batches"]) : ""}
        ${publicIndexChains().includes(chainKey) ? manifestRow("public index", `<a href="/privacy#${PUBLIC_INDEX_ANCHOR}" style="color:var(--accent);text-decoration:none;">every settlement published</a>`) : ""}
        <div style="display:flex;flex-wrap:wrap;align-items:baseline;column-gap:var(--sp-2);"><span style="color:var(--muted);">explorer</span><span style="flex:1 1 16px;border-bottom:1.5px dotted var(--dash);transform:translateY(-4px);"></span><a href="${esc(walletExplorerUrl)}" rel="noopener" style="font-weight:700;color:var(--accent);text-decoration:none;margin:-4px 0 -4px auto;padding:var(--sp-1) 0;white-space:nowrap;">${esc(C.explorerUrl)}&nbsp;→</a></div>
        <div style="display:flex;align-items:baseline;gap:var(--sp-2);"><span style="color:var(--muted);">${isHostedService() ? "our daily paid check" : "paid check"}</span><span style="flex:1;border-bottom:1.5px dotted var(--dash);transform:translateY(-4px);"></span><span style="font-weight:700;color:${canary.color};">${esc(canary.text)}</span></div>
      </div>
      <div style="margin-top:var(--sp-3h);padding-top:var(--sp-2);border-top:1px dashed var(--dash);font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);line-height:1.6;">agents: <code>GET /api/route?q=&lt;task&gt;&amp;network=${esc(C.networkParam)}</code></div>
    </div>`;

  // Switcher strip — one row per chain page that actually exists today
  // (base/solana are index-snapshot rails, not routes). Replaces the old
  // The chain-switcher strip is GONE everywhere (owner call, 2026-07-28,
  // audit follow-up): the filter bar's CHAIN chips do its exact navigation
  // plus filtering, the ticker already names every rail, and its only unique
  // cargo - the EVERY TOOL INDEXED link - rides the nav dropdown and footer
  // on every page. Three stacked chain lists read as clutter.

  const subheadHtml = `Pay-per-call tools for AI agents, ${creditsSalesEnabled() ? `paid by card with <a href="/credits">prepaid credits</a>, or from a wallet in ${esc(C.asset)} on ${esc(C.chainName)} with no signup.` : `settled in ${esc(C.asset)} on ${esc(C.chainName)}. The wallet is the account.`}`;

  const headerHtml = `
  <div class="ml-2col" style="display:grid;grid-template-columns:1.15fr .85fr;gap:var(--sp-6);align-items:start;">
    <div>
      <div class="ml-chain-h1-wrap" style="margin-bottom:var(--sp-3);">
        <h1 style="font-size:var(--fs-3xl);font-weight:800;letter-spacing:-.02em;line-height:1.15;margin:0;">Agent402 on ${esc(C.chainName)}</h1>
        <p class="ml-chain-mark-notice" style="font-size:var(--fs-xs);color:var(--faint);margin:var(--sp-1) 0 0;max-width:var(--measure);">${esc(chainMarkNotice(C))}</p>
      </div>
      <p style="font-size:var(--fs-lg);color:var(--muted);margin:0;max-width:var(--measure);">${subheadHtml}</p>
      <div style="margin:var(--sp-4) 0 0;padding:var(--sp-4) var(--sp-4h);border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
        <div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.1em;color:var(--faint);margin-bottom:var(--sp-2);">START HERE · BUYER PATH</div>
        <form action="/tools" method="get" class="mkt-search-wrap" style="display:flex;gap:var(--sp-2);max-width:520px;margin-bottom:var(--sp-3);">
          <input name="q" type="search" placeholder="e.g. pdf ocr" style="flex:1;min-width:0;border:none;background:transparent;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);padding:var(--sp-3) var(--sp-3h);outline:none;" aria-label="What do you need?">
          <button class="btn btn-secondary btn-sm" type="submit">Find</button>
        </form>
        <div class="ml-linkrow" style="font-family:var(--font-mono);font-size:var(--fs-sm);line-height:2;">
          <a href="/guides/smart-order-router" class="ml-tap" style="color:var(--accent);text-decoration:none;font-weight:700;">auto-route a task →</a>${decideLive() ? `<a href="/decide" class="ml-tap" style="color:var(--accent);text-decoration:none;font-weight:700;">plan a multi-step job →</a>` : ""}
          <a href="/playground" class="ml-tap" style="color:var(--muted);text-decoration:none;">try playground</a>
          <a href="#sellers" style="color:var(--muted);text-decoration:none;">browse sellers</a>
        </div>
      </div>
      ${receiptHtml}
      <p style="font-size:var(--fs-sm);line-height:1.45;color:var(--faint);margin:var(--sp-1) 0 0;min-height:56px;">${esc(canaryLineFor(C))}</p>
    </div>
    ${railManifestHtml}
  </div>
  ${hostCardHtml(host)}
  ${marketFilterBar(chainKey, baseUrl)}
  ${statsHtml}`;

  // --- terminal roster -----------------------------------------------------
  // The dense surface renders a single 26px row per seller rather than a card,
  // so the transfer cost of a row collapsed and the old 100-row cap (sized for
  // cards, where a full Base roster was a 700KB page) is the wrong number for
  // it. Measured on this markup: 400 rows is 293KB raw and 18KB gzipped, and
  // the DOM cost of holding them is what the windowing in
  // assets/js/market-terminal.js exists to absorb. The cap is still a cap -
  // Base lists well over a thousand sellers - and ?all=1 still opts out.
  const TERMINAL_ROW_CAP = 400;
  // The cap counts independent sellers only: the pinned host row rides
  // above it, so a capped page shows the host plus the top TERMINAL_ROW_CAP
  // others, and the note's "of N" is that same independent count.
  const independentSellers = rosterSellers.filter((s) => !s.local);
  const terminalCapped = !all && independentSellers.length > TERMINAL_ROW_CAP;
  const terminalPool = terminalCapped ? [...rosterSellers.filter((s) => s.local), ...independentSellers.slice(0, TERMINAL_ROW_CAP)] : rosterSellers;
  const terminalRows = [];
  for (let i = 0; i < terminalPool.length; i++) {
    if (i % PAGE_YIELD_ROWS === PAGE_YIELD_ROWS - 1) yield;
    const s = terminalPool[i];
    const st = sellerStat(s) || {};
    terminalRows.push({
      // `host` in scope is the host-card figures object, never a string.
      host: s.local ? (hostOf(baseUrl) || "this host") : hostOf(s.homepage).toLowerCase(),
      href: s.local ? `/${chainKey}#detail` : null,
      calls: st.calls || 0, usd: st.usd || 0, buyers: st.buyers || 0,
      tools: Number(s.toolCount) || (s.local ? tools.length : 0),
      routable: !!(s.local || s.routable),
      local: !!s.local,
      // The per-seller facts the card roster used to carry: collapsed sibling
      // endpoints, the MPP wire, and the router's dispatch verdict with its
      // reason (read in the mark's title; the legend above explains it).
      extra: extraOf(s),
      mpp: s.mpp === true,
      dispatch: dispatchVerdict(s, chainKey),
      // The seller's own display name and its paid-tool split, which the
      // card roster showed and the row keeps (the homepage link lives in the
      // selected seller's panel).
      name: s.local ? null : (s.name || humanSellerName(s) || null),
      paid: s.paidToolCount != null && s.paidToolCount !== s.toolCount ? Number(s.paidToolCount) : null,
    });
  }
  yield;
  // Ticker rows are the busiest sellers this page already lists, with the
  // direction taken from the selected seller's own daily series when it is the
  // one in scope. A seller we hold no series for carries no arrow rather than
  // a fabricated one.
  const activityTrend = activity && Array.isArray(activity.buckets) ? trendOf(activity.buckets.map((b) => b.tx)) : null;
  const tickerRows = terminalRows.filter((r) => !r.local && r.calls > 0).slice(0, 14).map((r) => ({
    host: r.host,
    value: compactUsd(r.usd),
    dir: selHost && r.host === selHost && activityTrend ? activityTrend.dir : "flat",
    pct: selHost && r.host === selHost && activityTrend ? activityTrend.pct : null,
  }));
  const terminalNote = [
    selHost
      ? `all inbound ${C.asset} to this seller's advertised x402 payTo - may include non-x402 transfers`
      : `all inbound ${C.asset} settlements to this host's ${C.chainName} wallet`,
    activity && activity.truncated ? "scan stopped at its time budget - totals are a floor" : "",
    activityAsOfNote(activity),
  ].filter(Boolean).join(" \u00b7 ");
  const terminalHtml = marketTerminalHtml({
    chainName: C.chainName, asset: C.asset, rows: terminalRows, totalSellers: sellerCount, measured, selectedHost: selHost,
    activity, scopeLabel: selHost ? String(selHost).toUpperCase() : "THIS HOST",
    noteText: terminalNote, ticker: tickerRows,
  });

  // What the rows mean, under the terminal: who the host row is, where the
  // on-chain columns come from (or why they are empty on a rail the
  // leaderboard does not measure), and the cap with its ?all=1 escape.
  const terminalCaption = `
  <p style="font-size:var(--fs-sm);color:var(--faint);margin:var(--sp-2) 0 0;">${measured ? `Calls are settled calls on ${esc(C.chainName)}${lbWindow ? `, last ${esc(lbWindow)}` : ""}, from the seller leaderboard.` : `This table carries no per-seller settlement counts for ${esc(C.chainName)}${chainBoardPath(chainKey) ? `; ${esc(C.chainName)} sellers are ranked by settled ${esc(C.asset)} on the <a href="${chainBoardPath(chainKey)}" style="color:var(--ink);">leaderboard</a>` : ""}. Pick a seller to scan its ${esc(C.chainName)} wallet.`} Every seller but this host is independent, found by the open crawl.</p>`;
  const terminalCapNote = terminalCapped
    ? `<p class="chips-note ml-meta" style="font-size:var(--fs-xs);">${[`showing the top ${TERMINAL_ROW_CAP} of ${independentSellers.length} sellers`, `<a href="/${chainKey}?all=1" style="color:var(--muted);">show all &rarr;</a>`].map((t) => `<span>${t}</span>`).join("")}</p>`
    : "";

  const sellSectionHtml = `
  <h2 style="font-size:var(--fs-xl);font-weight:700;margin:var(--sp-7) 0 var(--sp-3h);border-bottom:1px solid var(--hairline);padding-bottom:var(--sp-2);">Sell on ${esc(C.chainName)}</h2>
  <div class="ml-2col" style="display:grid;grid-template-columns:1.1fr .9fr;gap:var(--sp-4h);align-items:start;">
    <div>
      <p style="font-size:var(--fs-base);line-height:1.65;">${sellParagraphHtml(C)}</p>
      ${formHtml}${sellerAdMention({ style: "font-size:var(--fs-sm);line-height:1.6;color:var(--muted);margin:var(--sp-4) 0 0;" })}
    </div>
    <div style="background:var(--panel);border:1px solid var(--hairline);border-radius:var(--radius);">
      <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--sp-1) var(--sp-2);padding:var(--sp-2) var(--sp-3h);border-bottom:1px solid var(--panel-rule-2);font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--on-panel-dim);letter-spacing:.06em;"><span>402 challenge · accepts[]</span><span>JSON</span></div>
      ${codeBlock(`{
  <span style="color:var(--on-panel-faint);">"scheme"</span>: "exact",
  <span style="color:var(--on-panel-faint);">"network"</span>: <span style="color:var(--accent-lit);">"${esc(C.acceptNetwork)}"</span>,
  <span style="color:var(--on-panel-faint);">"amount"</span>: "${sampleAmount(C.decimals)}",
  <span style="color:var(--on-panel-faint);">"asset"</span>: "&lt;${esc(C.asset)} token ${C.caip2.startsWith("algorand:") ? "ASA id" : C.caip2.startsWith("solana:") ? "mint" : "contract address"}&gt;",
  <span style="color:var(--on-panel-faint);">"payTo"</span>: "&lt;your wallet&gt;"
}`, { name: "the accept", html: true, wrap: true, style: "margin:0;border:0" })}
      <p style="margin:0;padding:0 var(--sp-4h) var(--sp-3h);font-family:var(--font-mono);font-size:var(--fs-2xs);line-height:1.6;color:var(--on-panel-faint);">For a live accept on this chain: <code style="display:block;margin-top:var(--sp-1);font:inherit;color:var(--on-panel);background:none;padding:0;">curl -i ${esc(baseUrl)}/api/hash?text=hi</code></p>
    </div>
  </div>`;

  const body = `
<div class="ml-col ml-col-1080">
  <section>${breadcrumbNavFromLd(baseUrl, jsonLd)}${headerHtml}</section>
  <!-- One surface over the sellers: every seller on the rail as one comparable
       row, sortable, searchable and keyboard-navigable. The per-seller facts
       the card roster used to add (collapsed sibling endpoints, the MPP wire,
       the dispatch verdict and its reason) ride the row as marks. -->
  <section id="sellers" aria-label="Sellers accepting ${esc(C.chainName)}">${terminalHtml}${terminalCaption}${terminalCapNote}${honesty}${figuresNotesHtml({ chainName: C.chainName, routerChains, host, challenge: true, decimals: C.decimals })}</section>

  <section>
    <div id="market-panel" data-chain="${esc(chainKey)}">${marketPanelHtml(chainKey, { snapshot, activity, selectedSeller, leaderboardSnap })}</div>
  </section>

  <section>
    <h2 style="font-size:var(--fs-xl);font-weight:700;margin:var(--sp-7) 0 var(--sp-2);border-bottom:1px solid var(--hairline);padding-bottom:var(--sp-2);">Buy tools with ${esc(C.asset)} on ${esc(C.chainName)}</h2>
    <p style="font-size:var(--fs-base);color:var(--muted);margin:0 0 var(--sp-2);">${payableSentence(payable, C)}, from ${usdExact(low)} to ${usdExact(high)} a call${premiumNote}${groups.length ? `, across ${groups.map((g) => esc(g.label.toLowerCase())).slice(0, 6).join(", ")} and more` : ""}.</p>
    ${C.buyGasSentence ? `<p class="ml-measure" style="font-size:var(--fs-base);color:var(--muted);margin:0 0 var(--sp-2);">${esc(C.buyGasSentence)}</p>` : ""}
    ${cashcat ? `<p id="cashcat" class="ml-measure" style="font-size:var(--fs-base);color:var(--muted);margin:0 0 var(--sp-2);">${esc(cashcat)}</p>` : ""}
    <p style="font-family:var(--font-mono);font-size:var(--fs-sm);background:var(--card-zebra);padding:var(--sp-2) var(--sp-3h);margin:0;">agents: <code>GET ${esc(baseUrl)}/api/route?q=&lt;task&gt;&amp;network=${esc(C.networkParam)}</code></p>
  </section>

  <section>${sellSectionHtml}</section>

  ${C.reportHtml ? `<p id="base-report" class="ml-measure" style="font-size:var(--fs-sm);line-height:1.6;color:var(--muted);margin:var(--sp-6) 0 0;">${C.reportHtml}</p>
  ` : ""}<p class="ml-meta" style="font-size:var(--fs-xs);margin-top:var(--sp-6);"><span>machine-readable</span><span><a href="/api/route?q=hash&amp;network=${esc(C.networkParam)}">/api/route?network=${esc(C.networkParam)}</a></span><span><a href="/.well-known/x402">/.well-known/x402</a></span><span><a href="/openapi.json">/openapi.json</a></span><span><a href="/api/reliability">/api/reliability</a></span></p>
</div>
<script src="/js/market-seller-switch.js"></script>
<script src="/js/market-terminal.js"></script>
${relatedLinksHtml("chain", { chain: chainKey })}
${ledgerFooterCompact()}`;

  return ledgerShell({
    // A long chain name takes the shorter form rather than a clamp mid-phrase.
    title: fitTitle([`Agent402 on ${C.chainName}: pay-per-call tools for AI agents`, `Agent402 on ${C.chainName}: tools for AI agents`], META_TITLE_MAX),
    description: `Agent402 on ${C.chainName}: ${chainTools} pay-per-call tools for AI agents, settled in ${C.asset} on ${C.chainName}.${C.mpp ? " x402 and MPP (Machine Payments Protocol) both accepted." : ""} ${noSignupSentence("No signup, no API keys - the wallet is the account.")}`,
    // A thin chain page names the all-chains directory (chainPageThin).
    canonical: chainPageThin(chainKey, snapshot, host) ? `${baseUrl}${CHAIN_PAGE_PARENT}` : `${baseUrl}/${chainKey}`,
    baseUrl,
    activePath: `/${chainKey}`,
    jsonLd,
    extraCss: ROSTER_CSS + TERMINAL_CSS,
    body,
    // A seller-scoped view is a variant of the chain page: never indexed.
    ...(selHost ? { robots: SELLER_VIEW_ROBOTS } : {}),
  });
}

// All-chains directory: "The x402 marketplace" (chainKey === null). Chain is
// a filter, not a separate template - this is the unfiltered view over every
// seller on every rail, so it carries NO chain-specific extras (no receipt
// strip, no per-seller activity switching, no sell-on-<chain> copy). It
// reuses the per-chain roster's leaderboard-join + shared-wallet dedup
// LOGIC (see marketPage above) so a seller settling under one group isn't
// double-counted here either, but the algorithm is duplicated rather than
// extracted into a shared helper — the per-chain version is scoped to one
// network's payTo (via C.isNetwork / C.acceptNetwork) while this view has to
// match a seller's payTo on ANY network, and factoring that difference out
// cleanly was more than this task's surface area. Flagged in the task report.
// Compact economy strip — the one useful bit carried over from the old /index
// page. The container carries id="economy": three live surfaces link to
// /marketplace#economy (the footer Economy link and the /economy +
// /x402-economy 301s), so the anchor must exist whenever a snapshot renders.
// Binds defensively to x402EconomySnapshot()'s real shape (totals.last7d
// {settlements, payers, merchants, volumeUsd} + totals.last30d.settlements):
// a missing/non-numeric field drops its cell; a snapshot whose queries all
// errored (totals empty) keeps the anchor with an honest "unavailable" line —
// never NaN/undefined text, never fabricated zeros. No snapshot → no strip.
function economyStripHtml(economySnap) {
  if (!economySnap) return "";
  const t7 = economySnap.totals?.last7d || {};
  const t30 = economySnap.totals?.last30d || {};
  const num = (v) => (v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  const fmt = (n) => n.toLocaleString("en-US");
  const cell = (label, value) => `
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">${label}</div><div style="font-size:var(--fs-2xl);font-weight:800;font-variant-numeric:tabular-nums;">${value}</div></div>`;
  const cells = [];
  const s7 = num(t7.settlements);
  if (s7 != null) cells.push(cell("SETTLEMENTS · 7D", fmt(s7)));
  const v7 = num(t7.volumeUsd);
  if (v7 != null) cells.push(cell("VOLUME · 7D", `$${v7.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`));
  const p7 = num(t7.payers);
  if (p7 != null) cells.push(cell("PAYERS · 7D", fmt(p7)));
  const m7 = num(t7.merchants);
  // "Wallets", not "sellers": this counts EVERY receiving wallet observed
  // on-chain in the window — most never list in any index — so it must not
  // read as the same population as the directory's "SELLERS LISTED" card.
  if (m7 != null) cells.push(cell("WALLETS SETTLING · 7D", fmt(m7)));
  const s30 = num(t30.settlements);
  if (s30 != null) cells.push(cell("SETTLEMENTS · 30D", fmt(s30)));
  const inner = cells.length
    ? `<div class="ml-2col" style="display:grid;grid-template-columns:repeat(${Math.min(cells.length, 5)},1fr);gap:var(--sp-3h);">${cells.join("")}</div>
  <p style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);margin:var(--sp-2) 0 0;">every gasless EIP-3009 USDC transfer on Base, the authorization x402 settles with, counted chain-wide: most of these are not x402 calls, so this is all such transfers, not x402 volume · machine-readable at <a href="/api/x402-economy" style="color:var(--muted);">/api/x402-economy</a></p>`
    : `<p style="color:var(--muted);font-size:var(--fs-md);margin:0;">chain-wide settlement stats unavailable right now - detail in <a href="/api/x402-economy">/api/x402-economy</a></p>`;
  return `
  <div id="economy" style="margin:var(--sp-7) 0 0;">
    <h2 style="font-size:var(--fs-xl);font-weight:700;margin:0 0 var(--sp-3h);border-bottom:1px solid var(--hairline);padding-bottom:var(--sp-2);">All gasless USDC transfers on Base</h2>
    ${inner}
  </div>`;
}

// Default render caps the roster at the top ALL_ROW_CAP rows (the roster is
// sorted local-first then by settled calls, so the cap keeps the sellers worth
// reading); ?all=1 opts back into the full 700+-row table. Same speed
// rationale + honest-disclosure pattern as the other capped seller tables.
const ALL_ROW_CAP = 100;

// The all-chains page walks every seller several times (the leaderboard join,
// the sort, the roster, one seller count per chain), and ?all=1 renders a row
// for each. It is written as steps: marketPage runs them back to back, and
// marketPageAsync runs them across event-loop turns of at most PAGE_SLICE_MS,
// so a rebuild never holds the loop for the whole page. One generator, so the
// two runs cannot render different bytes.
const PAGE_SLICE_MS = 8;
// Where the all-chains roster's rows go once the page around them is moved.
const ROWS_MARK = "<!--a402-market-rows-->";
const PAGE_YIELD_ROWS = 250;
function runSteps(gen) { let r = gen.next(); while (!r.done) r = gen.next(); return r.value; }
async function runSlicedAsync(gen) {
  let until = performance.now() + PAGE_SLICE_MS;
  let r = gen.next();
  while (!r.done) {
    if (performance.now() >= until) { await new Promise((ok) => setImmediate(ok)); until = performance.now() + PAGE_SLICE_MS; }
    r = gen.next();
  }
  return r.value;
}
/** What a `?seller=` request on a chain page reads, whichever page answers it
 *  (the seller view, the plain page a name with no listed seller resolves
 *  to, the busy note): the meta and the X-Robots-Tag header (server.js). */
export const SELLER_VIEW_ROBOTS = "noindex, follow";
const ROBOTS_META_OPEN = '<meta name="robots" content="';
/** A rendered page with its robots meta set to SELLER_VIEW_ROBOTS: a string
 *  edit found with indexOf (one pass), so the plain page's memo is reused. */
export function withSellerViewRobots(html) {
  const s = String(html);
  const at = s.indexOf(ROBOTS_META_OPEN);
  if (at < 0) return s;
  const from = at + ROBOTS_META_OPEN.length;
  const end = s.indexOf('"', from);
  if (end < 0) return s;
  return s.slice(0, from) + SELLER_VIEW_ROBOTS + s.slice(end);
}
/** The plain chain page with one line saying the asked-for seller view is
 *  busy and linking to it again: what a ?seller= request gets when the build
 *  cap is full (server.js). A string edit of an already rendered page, so it
 *  costs no build. The note goes above the page header; a page without that
 *  header takes it at the top of <main>. */
export function sellerViewBusyPage(plainHtml, { chainName, sellerHost, retryHref }) {
  const note = `<p class="ml-seller-busy" role="status" style="margin:0 0 var(--sp-4);padding:var(--sp-2) var(--sp-3h);border:1px solid var(--hairline);background:var(--card);font-size:var(--fs-sm);color:var(--muted);border-radius:var(--radius);">The seller view for ${esc(sellerHost)} is busy, so this is the plain ${esc(chainName)} page. <a href="${esc(retryHref)}" rel="nofollow">Retry the seller view</a></p>`;
  const html = withSellerViewRobots(plainHtml);
  const header = html.indexOf('<div class="ml-2col"');
  if (header >= 0) return html.slice(0, header) + note + html.slice(header);
  // The first <main> tag, found with indexOf: one pass over the page.
  let at = html.indexOf("<main");
  while (at >= 0 && !/[\s>]/.test(html[at + 5] || "")) at = html.indexOf("<main", at + 5);
  const end = at >= 0 ? html.indexOf(">", at) : -1;
  if (end >= 0) return html.slice(0, end + 1) + note + html.slice(end + 1);
  return note + html;
}
/** marketPage across event-loop turns (same bytes). The all-chains view is
 *  sliced; a chain view renders in one call, as marketPage does. */
export async function marketPageAsync(chainKey, baseUrl, opts = {}) {
  if (chainKey == null) return runSlicedAsync(marketPageAllSteps(baseUrl, opts));
  return runSlicedAsync(marketPageChainSteps(chainKey, baseUrl, opts));
}
function marketPageAll(baseUrl, opts) { return runSteps(marketPageAllSteps(baseUrl, opts)); }
/** Test hook: the all-chains page's steps, to time each one. */
export function _marketPageAllStepsForTest(baseUrl, opts) { return marketPageAllSteps(baseUrl, opts); }
function* marketPageAllSteps(baseUrl, { snapshot, leaderboardSnap, economySnap, all = false, wallet, host = null, routerChains = null, chainsOffered = null, tempo = false } = {}) {
  const sellers = marketSellersAll(snapshot);
  yield;
  const hostOf = (u) => { try { return new URL(u).host; } catch { return ""; } };

  // Leaderboard join, same shape as marketPage's statByWallet: gid = the
  // leaderboard row a wallet belongs to (payment = identity for grouping).
  const statByWallet = new Map();
  (Array.isArray(leaderboardSnap?.leaderboard) ? leaderboardSnap.leaderboard : []).forEach((r, i) => {
    const stat = { calls: r.callsSettled || 0, usd: r.totalUsd || 0, buyers: r.uniqueBuyers || 0, gid: `lb${i}` };
    for (const w of (r.wallets && r.wallets.length ? r.wallets : [r.wallet])) if (w) statByWallet.set(String(w).toLowerCase(), stat);
  });
  // Unlike the per-chain view (one network via C.isNetwork), an all-chains
  // seller may have a payTo on any of several networks - check them all. The
  // figures are the WALLET's settlements on Base (the board reads Base only),
  // and the roster caption says so: an address advertised on another chain is
  // the same key holder, so its Base settlements are that seller's.
  // THIS HOST joins by the route-supplied wallet: the same on-chain reading as
  // every other row, which for our wallet includes our own canary and volume
  // runs. The row is pinned, never ranked, and its figure says so (ownTx).
  const statOfSeller = (s) => {
    if (!s) return null;
    if (s.local) return wallet ? statByWallet.get(String(wallet).toLowerCase()) || null : null;
    for (const addr of Object.values(s.payToByNetwork || {})) {
      const st = addr ? statByWallet.get(String(addr).toLowerCase()) : null;
      if (st) return st;
    }
    return null;
  };
  // Each seller's stat is read once (in slices), not once per comparison of
  // the sort below; the value is the same pure join either way.
  const statMemo = new Map();
  for (let i = 0; i < sellers.length; i++) {
    statMemo.set(sellers[i], statOfSeller(sellers[i]));
    if (i % PAGE_YIELD_ROWS === PAGE_YIELD_ROWS - 1) yield;
  }
  const sellerStat = (s) => (statMemo.has(s) ? statMemo.get(s) : statOfSeller(s));
  const txSuffix = (s) => { const st = sellerStat(s); return st && st.calls > 0 ? ` &middot; ${Number(st.calls).toLocaleString("en-US")} tx${s.local ? OWN_RUNS_TAG : ""}` : ""; };
  // "42 tools · 21 paid" when the seller's document distinguishes paid from
  // free: total surface stays honest (x402scan parity) without letting a
  // padded free surface read as paid depth. Absent when the split is unknown.
  const paidSuffix = (s) => (s.paidToolCount != null && s.paidToolCount !== s.toolCount ? ` &middot; ${(Number(s.paidToolCount) || 0).toLocaleString("en-US")} paid` : "");

  // Most settled calls, then healthy, then tool-rich - same ordering rationale
  // as the per-chain roster. THIS HOST is NOT pinned: the neutral-index claim
  // means we rank by the same on-chain numbers as everyone else.
  sellers.sort((a, b) => {
    const ca = sellerStat(a)?.calls || 0, cb = sellerStat(b)?.calls || 0;
    if (ca !== cb) return cb - ca;
    if (!!a.routable !== !!b.routable) return a.routable ? -1 : 1;
    return (b.toolCount || 0) - (a.toolCount || 0);
  });
  yield;

  // Collapse hosts settling to the SAME leaderboard group into one row (see
  // marketPage's identical rationale) so a group's tx total isn't repeated.
  const PLATFORM_HOST = /\.(up\.railway\.app|run\.app|onrender\.com|fly\.dev|herokuapp\.com|vercel\.app|ondigitalocean\.app|workers\.dev)$/i;
  const prefRank = (s) => (PLATFORM_HOST.test(hostOf(s.homepage)) ? 1 : 0);
  const better = (a, b) => {
    if (prefRank(a) !== prefRank(b)) return prefRank(a) < prefRank(b) ? a : b;
    if ((a.toolCount || 0) !== (b.toolCount || 0)) return (a.toolCount || 0) > (b.toolCount || 0) ? a : b;
    return hostOf(a.homepage).length <= hostOf(b.homepage).length ? a : b;
  };
  const extraByGid = new Map();
  const primaryByGid = new Map();
  const rosterSellers = [];
  let walked = 0;
  for (const s of sellers) {
    if (++walked % PAGE_YIELD_ROWS === 0) yield;
    const gid = s.local ? null : sellerStat(s)?.gid;
    if (!gid) { rosterSellers.push(s); continue; }
    const cur = primaryByGid.get(gid);
    if (!cur) { primaryByGid.set(gid, s); extraByGid.set(gid, 0); rosterSellers.push(s); continue; }
    extraByGid.set(gid, extraByGid.get(gid) + 1);
    const winner = better(cur, s);
    if (winner !== cur) { rosterSellers[rosterSellers.indexOf(cur)] = winner; primaryByGid.set(gid, winner); }
  }
  const endpointsNote = (s) => { const gid = s.local ? null : sellerStat(s)?.gid; const n = gid ? extraByGid.get(gid) || 0 : 0; return n > 0 ? ` &middot; +${n} more endpoint${n === 1 ? "" : "s"}` : ""; };

  // Chain column - a seller may advertise more than one network; show the
  // first resolvable chain name + "+N" for the rest, deduped.
  const chainNamesFor = (s) => {
    const names = [];
    for (const n of s.networks || []) {
      const key = chainKeyForNetwork(n);
      if (key) names.push(CHAIN_PAGES[key].chainName);
    }
    return [...new Set(names)];
  };
  const chainCell = (s) => {
    const names = chainNamesFor(s);
    if (!names.length) return `<span style="color:var(--faint);">-</span>`;
    return `${esc(names[0])}${names.length > 1 ? ` <span style="color:var(--faint);">+${names.length - 1}</span>` : ""}`;
  };

  // Numeric data-* payload for the filter bar's client-side Sort/search —
  // same attributes as the per-chain roster rows (see rowData in marketPage).
  const rowData = (s) => {
    const st = sellerStat(s);
    return ` data-mfb-row data-local="${s.local ? 1 : 0}" data-health="${s.local || s.routable ? 1 : 0}" data-calls="${st?.calls || 0}" data-usd="${st?.usd || 0}" data-buyers="${st?.buyers || 0}" data-tools="${Number(s.toolCount) || 0}"`;
  };

  // THIS HOST is PINNED at the top of the roster (transparency: the operator of
  // the index is clearly marked and always visible, not buried at its
  // settled-volume rank), then every independent seller ranked by volume below.
  // This is NOT a ranking claim — the pinned row carries the THIS HOST badge, a
  // tinted background, and the note under the heading explains it; external
  // sellers are still ranked purely by their own on-chain numbers. Row cap
  // applies to the RANKED sellers only (?all=1 opts out). Totals stay on the
  // full roster — the cap truncates the table, never the honest count.
  const localSeller = rosterSellers.find((s) => s.local) || null;
  const ranked = rosterSellers.filter((s) => !s.local);
  const truncated = !all && ranked.length > ALL_ROW_CAP;
  const rankedVisible = truncated ? ranked.slice(0, ALL_ROW_CAP) : ranked;
  const visibleSellers = localSeller ? [localSeller, ...rankedVisible] : rankedVisible;
  const capNote = truncated
    ? `<p class="chips-note ml-meta" style="font-size:var(--fs-xs);">${["this host pinned", "top " + ALL_ROW_CAP + " of " + ranked.length + " independent sellers", '<a href="/marketplace?all=1" style="color:var(--muted);">show all &rarr;</a>'].map((t) => `<span>${t}</span>`).join("")}</p>`
    : "";

  // Grid rows, not a <table> - reuses the exact .mlr-row/.ml-roster-compact
  // classes + mobile media query already proven on every per-chain page
  // (src/ledger-chrome.js's @media rule collapses .ml-roster-compact to a
  // single column). The plain <table> this replaced had no responsive
  // treatment at all: on a 390px phone its fixed columns clipped Tools/
  // Status text mid-word inside a silent horizontal-scroll container, with
  // no scroll affordance - found in a live mobile screenshot review
  // 2026-08-13. A <div>, not an outer <a> like the per-chain compact rows:
  // this row's primary link is the seller's OWN site (safeHref(s.homepage)),
  // not an internal activity view, so only the name text is a link, same
  // interaction model the old table had.
  const rowParts = [];
  for (const s of visibleSellers) {
    const health = s.local ? "live" : (s.routable ? "healthy" : "unreachable");
    const good = s.local || s.routable;
    rowParts.push(`
    <div${rowData(s)} class="mlr-row ml-roster-compact"${s.local ? ' style="background:var(--card-zebra);"' : ""}>
      <div>
        <a href="${safeHref(s.homepage)}" class="ml-tap" rel="noopener"${apiOriginTitle(s)} style="color:var(--ink);text-decoration:none;font-weight:700;">${esc(humanSellerName(s))}</a>${s.local ? ' <span class="mlr-badge">THIS HOST</span>' : ""}${s.mpp === true ? ' <span class="mlr-mpp" title="Also reachable over the native MPP wire">MPP</span>' : ""}
        <div class="mlr-host" title="${esc(hostOf(s.homepage))}">${esc(hostOf(s.homepage))}</div>${s.local || !s.origin ? "" : `
        <a class="mlr-status" href="${esc(sellerStatusHref(s.origin))}">listing status</a>`}
      </div>
      <span style="font-family:var(--font-mono);font-size:var(--fs-sm);">${chainCell(s)}</span>
      <span class="mlr-tools">${s.toolsCapped === true && Number(s.toolsTotal) > Number(s.toolCount) ? `${(Number(s.toolCount) || 0).toLocaleString("en-US")} of ${Number(s.toolsTotal).toLocaleString("en-US")} tools` : `${Number(s.toolCount) || 0} tool${s.toolCount === 1 ? "" : "s"}`}${paidSuffix(s)}${txSuffix(s)}${endpointsNote(s)}</span>
      <span class="mlr-stat${good ? "" : " bad"}"><span class="mlr-dot"></span>${health}</span>${dispatchBadge(s, null)}
    </div>`);
    if (rowParts.length % PAGE_YIELD_ROWS === 0) yield;
  }
  // The rows' style attributes are moved here, in steps (src/style-attributes.js):
  // the shell would otherwise move the whole ?all=1 page in one turn.
  const styleRules = new Map();
  const movedRows = [];
  for (let i = 0; i < rowParts.length; i++) {
    // The shell's off-site link pass too, row by row: the rows take their
    // place after the shell's passes (ledgerShell's splice).
    movedRows.push(markExternalLinks(moveStyleAttributes(rowParts[i], styleRules).html, baseUrl));
    if (i % PAGE_YIELD_ROWS === PAGE_YIELD_ROWS - 1) yield;
  }
  const rows = movedRows.join("");
  yield;

  const honesty = rosterSellers.length === 1 && rosterSellers[0]?.local
    ? `<p style="color:var(--muted);font-size:var(--fs-md);">1 seller live - discovery is open, and external sellers are added automatically the moment their x402 challenges are crawled, on any supported chain.</p>`
    : "";

  const rosterHtml = `
  <h2 id="sellers" style="font-size:var(--fs-xl);font-weight:700;margin:var(--sp-7) 0 var(--sp-3h);border-bottom:1px solid var(--hairline);padding-bottom:var(--sp-2);">Every seller, every chain</h2>
  <p style="font-size:var(--fs-sm);color:var(--faint);margin:-6px 0 var(--sp-3);">THIS HOST is ${isHostedService() ? "run by Agent402" : "this server"}; every other seller is independent, found by the open crawl. Chain is the networks a seller's 402 advertises, and tx the calls settled on Base${leaderboardSnap?.windowLabel ? ` in the last ${esc(leaderboardSnap.windowLabel)}` : ""}, from the seller leaderboard.</p>
  <div style="display:flex;flex-direction:column;gap:var(--sp-2);">${ROWS_MARK}</div>
  <p data-mfb-empty hidden style="font-size:var(--fs-md);color:var(--muted);margin:var(--sp-3) 0 0;">No seller in this list matched. <a href="/marketplace/tools">Search every seller's tools</a>, or <a href="${SELLER_STATUS_PATH}">check one host's listing status</a>.</p>
  ${capNote}
  ${honesty}`;

  // Real tool-listing total across every indexed endpoint (not just this
  // host) - the design's "tool listings" ambition, computed from data we
  // already have rather than a second, differently-scoped guess. Distinct
  // from the economy strip's settled-volume/payers figures below (chain-wide
  // EIP-3009 transfers) on purpose: two "settled" headlines with different
  // scopes on one page is exactly the kind of confusable-metric problem
  // marketOperatorCount's own comment already warns about, so this row
  // stays about the DIRECTORY (who/what is listed), the economy strip stays
  // about SETTLEMENT (what moved on chain) - never merged into one card.
  // Other sellers only: our own tools have their own card, and the host card
  // above says the host is in no count.
  // The same function the standing band reads (src/standing.js), so "seller
  // origins indexed" and "tool listings" are one figure on every surface.
  const standingCounts = standingCountsExcludingHost(snapshot);
  const totalToolListings = standingCounts.listings;
  const sellersListed = yield* marketOperatorCountSteps(null, snapshot, leaderboardSnap);

  const statsHtml = `
  <div class="ml-2col ml-4col mkt-stats" style="display:grid;grid-template-columns:repeat(4,1fr);gap:var(--sp-3h);margin:var(--sp-5) 0 0;">
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">SELLERS LISTED</div><div style="font-size:var(--fs-2xl);font-weight:800;">${sellersListed.toLocaleString("en-US")}</div><div class="ml-meta" style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);margin:var(--sp-0h) 0 0;">${sellersListedNote(true, standingCounts.sellers, { host: false })}</div></div>
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">TOOL LISTINGS</div><div style="font-size:var(--fs-2xl);font-weight:800;">${totalToolListings.toLocaleString("en-US")}</div><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);margin-top:var(--sp-0h);">from other sellers</div></div>
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">CHAINS SUPPORTED</div><div style="font-size:var(--fs-2xl);font-weight:800;">${Number.isFinite(Number(chainsOffered)) && chainsOffered !== null ? Number(chainsOffered) : Object.keys(CHAIN_PAGES).length}</div><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);margin-top:var(--sp-0h);">x402${tempo ? " + Tempo" : ""}</div></div>
    <div style="border:1px solid var(--hairline);background:var(--card);padding:var(--sp-3h) var(--sp-4);border-radius:var(--radius);"><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);letter-spacing:.06em;">OUR TOOLS</div><div style="font-size:var(--fs-2xl);font-weight:800;">${(sellers.find((s) => s.local)?.toolCount || 0).toLocaleString("en-US")}</div><div style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);margin-top:var(--sp-0h);">host not counted</div></div>
  </div>`;

  // "Sellers on Base" for the hero subhead - live, not the design's frozen
  // snapshot figure (which would be wrong the moment it shipped and only
  // get worse from there).
  const baseSellerCount = yield* marketOperatorCountSteps("base", { sellers }, leaderboardSnap);

  const headerHtml = `
  <div>
    <h1 style="font-size:var(--fs-3xl);font-weight:800;letter-spacing:-.02em;margin:0 0 var(--sp-2);">The x402 marketplace.</h1>
    <p style="font-size:var(--fs-lg);color:var(--muted);margin:0;">The open index of paid APIs for agentic commerce. It lists ${baseSellerCount.toLocaleString("en-US")} independent sellers on Base alone, not counting this host, with what each charges and has settled.</p>
    <div style="margin:var(--sp-4h) 0 0;padding:var(--sp-4) var(--sp-4h);border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
      <div style="font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.1em;color:var(--faint);margin-bottom:var(--sp-2);">START HERE · BUYER PATH</div>
      <form action="/marketplace/tools" method="get" class="mkt-search-wrap" role="search" style="display:flex;gap:var(--sp-2);margin-bottom:var(--sp-3);">
        <span aria-hidden="true" style="display:flex;align-items:center;padding:0 0 0 var(--sp-3);color:var(--faint);"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" style="display:block;"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-4.5-4.5"></path></svg></span>
        <input name="q" type="search" placeholder="e.g. pdf ocr" style="flex:1;min-width:0;border:none;background:transparent;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);padding:var(--sp-3) var(--sp-3);outline:none;" aria-label="Search every seller's tools">
        <button class="btn btn-secondary btn-sm" type="submit">Find</button>
      </form>
      <div class="ml-linkrow mkt-paths">
        <a href="/guides/smart-order-router" class="ml-tap">auto-route a task</a>${decideLive() ? `<a href="/decide" class="ml-tap">plan a multi-step job</a>` : ""}
        <a href="/playground" class="ml-tap">try the playground</a>
        <a href="#sellers" class="ml-tap">browse all sellers</a>
      </div>
    </div>
    <p style="font-size:var(--fs-sm);color:var(--faint);margin:var(--sp-2) 0 0;">Finding a tool is free with <code>GET /api/find</code>. This is the neutral x402 index: every seller, not just ours.</p>
    ${statsHtml}
  </div>`;

  // "Markets by chain" - real per-chain seller + tool counts, computed the
  // same way as everywhere else on the site (marketSellers/marketOperatorCount),
  // never the design's frozen 12-entry lookup table. Deliberately its own
  // section rather than counts bolted onto marketFilterBar's tabs: that
  // function is shared with all 12 per-chain pages, and giving it real
  // per-chain stats would mean every /{chain} page computing all 12 chains'
  // numbers on every load just to render its own tab strip - real added
  // cost for a value only this page needs.
  // A chain count that leaves one card alone on the grid's last row at some
  // column count (2 to 8 columns across the breakpoints) gets one more card,
  // the page that lists every rail, so no row ends on a single card.
  const chainGridFiller = (n) => ([2, 3, 4, 5, 6, 7, 8].some((k) => n % k === 1) ? `<a href="/how-to-pay" title="How to pay on every rail" style="display:block;padding:var(--sp-4) var(--sp-4h);border-right:1px solid var(--hairline);border-bottom:1px solid var(--hairline);background:var(--card);text-decoration:none;color:var(--muted);">
      <span style="display:block;margin-bottom:var(--sp-3);font-family:var(--font-mono);font-size:var(--fs-sm);font-weight:700;color:var(--ink);">Every rail</span>
      <span style="display:block;font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);">how to pay on each chain &rarr;</span>
    </a>` : "");
  const chainCards = [];
  for (const [slug, name, noPage] of CHAIN_ORDER) {
    yield;
    const chainSellers = marketSellers(slug, { sellers });
    const sellerCount = yield* marketOperatorCountSteps(slug, { sellers }, leaderboardSnap);
    const toolCount = chainSellers.reduce((sum, s) => sum + (Number(s.toolCount) || 0), 0);
    const asset = CHAIN_PAGES[slug]?.asset || "USDC";
    chainCards.push(`<${noPage ? "div" : `a href="/${slug}" title="${esc(chainChipTitle(name))}"`} style="display:block;padding:var(--sp-4) var(--sp-4h);border-right:1px solid var(--hairline);border-bottom:1px solid var(--hairline);background:var(--card);text-decoration:none;color:var(--muted);">
      <span style="display:flex;align-items:center;gap:var(--sp-2);margin-bottom:var(--sp-3);"><span style="font-family:var(--font-mono);font-size:var(--fs-sm);font-weight:700;color:var(--ink);white-space:nowrap;">${esc(name)}</span><span style="font-family:var(--font-mono);font-size:var(--fs-2xs);color:var(--faint);white-space:nowrap;margin-left:auto;">${asset}</span></span>
      <span style="display:flex;align-items:baseline;gap:var(--sp-1);font-family:var(--font-mono);font-size:var(--fs-sm);flex-wrap:wrap;"><span style="color:var(--ok);font-variant-numeric:tabular-nums;">${sellerCount.toLocaleString("en-US")}</span><span style="color:var(--faint);font-size:var(--fs-2xs);">seller${sellerCount === 1 ? "" : "s"}</span><span style="color:var(--muted);font-variant-numeric:tabular-nums;margin-left:var(--sp-1);">${toolCount.toLocaleString("en-US")}</span><span style="color:var(--faint);font-size:var(--fs-2xs);">tool${toolCount === 1 ? "" : "s"}</span></span>
    </${noPage ? "div" : "a"}>`);
  }
  const chainGridHtml = chainCards.join("") + chainGridFiller(CHAIN_ORDER.length);
  yield;

  const chainGridSection = `
  <h2 style="font-size:var(--fs-xl);font-weight:700;margin:var(--sp-7) 0 var(--sp-1);border-bottom:1px solid var(--hairline);padding-bottom:var(--sp-2);">Markets by chain</h2>
  <p style="font-size:var(--fs-sm);color:var(--faint);margin:var(--sp-2) 0 var(--sp-4);">every rail has its own market page - a seller appears under every chain it accepts, so these do not sum to a distinct total</p>
  <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:0;border:1px solid var(--hairline);">${chainGridHtml}</div>
  <p style="font-size:var(--fs-sm);line-height:1.55;color:var(--faint);margin-top:var(--sp-3);">The Smart Order Router can buy from outside sellers on ${esc(routerChainsProse(routerChains))}, paying on the chain you paid us on, and relays the result.</p>`;

  const routerAndMethodSection = `
  <div class="ml-pair ml-grid ml-grid-2" style="margin-top:var(--sp-7);">
    <div style="padding:var(--sp-5);background:var(--card);">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-3h);">$ GET /api/route</div>
      <h2 style="font-weight:700;font-size:var(--fs-xl);margin:0 0 var(--sp-3h);color:var(--ink);">Route a task instead</h2>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-4);">Describe the task and the Smart Order Router resolves it to a tool - from this index, ours or anyone else's - then runs it. ${esc(routerChoiceSentence())} It buys from external sellers and resells the result to you.</p>
      ${codeBlock(`<span style="color:var(--on-panel-faint);"># free to resolve; running a result costs the router price in its executeVia
</span>curl '${ownAddresses("https://agent402.tools/api/route")}?q=ocr+an+image'`, { name: "the route call", html: true, wrap: true, style: "margin:0 0 var(--sp-3h)" })}
      <a href="/guides/smart-order-router" class="ml-tap-up" style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);text-decoration:none;border-bottom:1.5px solid var(--accent);padding-bottom:var(--sp-0h);">how the router works →</a>
    </div>
    <div style="padding:var(--sp-5);background:var(--card);">
      <div style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-3h);">$ GET /api/index</div>
      <h2 style="font-weight:700;font-size:var(--fs-xl);margin:0 0 var(--sp-3h);color:var(--ink);">How the index is built</h2>
      <div style="display:flex;flex-direction:column;">${[
        "Discovery: the x402 Bazaar discovery listing plus our own crawler, plus anyone who self-registers at POST /api/index/register.",
        "We read each seller's manifest for its tools, routes and prices, and its live 402 challenge for the chains it accepts.",
        `Each site is read ${reprobeLabel()}, to see that its manifest still answers. Its paid routes are checked separately and less often. Checks are never paid calls.`,
        "Rolling health feeds the Smart Order Router, which routes around sellers that are down.",
      ].map((body_, i) => `<div style="display:grid;grid-template-columns:26px 1fr;gap:var(--sp-3);padding:var(--sp-3) 0;border-bottom:1px solid var(--hairline);"><span style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);">${String(i + 1).padStart(2, "0")}</span><span style="font-size:var(--fs-md);line-height:1.55;color:var(--muted);">${esc(body_)}</span></div>`).join("")}</div>
      <p style="font-size:var(--fs-sm);line-height:1.6;color:var(--faint);margin:var(--sp-3h) 0 0;">No one approves a listing, and no one can pay to change a listing or its order; an ad is labeled and stands apart. A row can be corrected or withdrawn on request (see below), and a seller that stops answering is marked unreachable.</p>
    </div>
  </div>`;

  const MARKET_FAQS = [
    { q: "What is an x402 marketplace?", a: "A directory of services that accept x402 payments, so an AI agent can find something to buy and pay for it in one round trip. This index lists every seller it can crawl, not only our own tools." },
    { q: "How does a seller get listed?", a: `By registering its origin with POST /api/index/register, which crawls it at once, or by appearing in the x402 Bazaar discovery listing, which the crawler re-reads ${discoveryIntervalLabel()}. Listing is free, with no review queue. No one can pay to change a listing or its order; an ad is labeled and stands apart.` },
    { q: "What does crawl health mean?", a: "A rolling success rate across recent crawls of a seller's manifest and 402 challenge. One bad hour does not delist anyone, a new seller is not marked down for having no history, and the Smart Order Router uses it to route around sellers that are down." },
    { q: "My listing is wrong. How do I correct or remove it?", a: "Write to help@agent402.tools. Every figure here is a reading of public data (the seller's own manifest and 402 challenges, plus on-chain settlements) taken at the scan time shown, so it can go stale or fold to the wrong operator. We re-scan and correct a row on request, and withdraw one when the request comes from the origin itself: an email from an address at the listed domain, or a note we name in our reply, served on the origin." },
    { q: "Why do tool counts and settled volume disagree?", a: "Tool counts are what a seller advertises; settled volume is what buyers actually paid for. Both are shown so you can see the difference." },
  ];
  const faqHtml = MARKET_FAQS.map((f) => `<article class="ml-faq-row"><h3 style="font-weight:600;font-size:var(--fs-lg);margin:0;color:var(--ink);">${esc(f.q)}</h3><p style="font-size:var(--fs-base);line-height:1.65;color:var(--muted);margin:0;">${esc(f.a)}</p></article>`).join("");
  const faqSection = `
  <div style="margin:var(--sp-8) 0 0;">
    <h2 style="font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 var(--sp-4h);color:var(--ink);">About this index.</h2>
    <div style="display:flex;flex-direction:column;gap:0;border-top:1px solid var(--hairline);">${faqHtml}</div>
  </div>`;

  const closingCta = `
  <div class="ml-cta-panel" style="margin:var(--sp-7) 0 0;background:var(--panel);border:1px solid var(--hairline);padding:var(--sp-7) var(--sp-7);position:relative;overflow:hidden;border-radius:var(--radius);">
    <div style="position:relative;">
      <h2 style="font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 var(--sp-3);color:var(--on-panel);">Add your API to the index.</h2>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--on-panel-muted);margin:0 0 var(--sp-5);max-width:var(--measure);">Listing is free, takes no signup and deducts nothing from your price. Serve a 402 and register the origin: the crawler reads it at once and re-probes it ${reprobeLabel()}.</p>
      <div style="display:flex;gap:var(--sp-3);flex-wrap:wrap;">
        <a class="btn btn-primary" href="/sell">List your API - free →</a>
        <a href="/leaderboard" style="background:transparent;border:1.5px solid var(--panel-rule-2);color:var(--on-panel);font-family:var(--font-mono);font-weight:700;font-size:var(--fs-md);text-decoration:none;padding:var(--sp-3) var(--sp-5);">SEE THE LEADERBOARD</a>
      </div>${sellerAdMention({ style: "font-size:var(--fs-sm);line-height:1.6;color:var(--on-panel-muted);margin:var(--sp-4) 0 0;max-width:var(--measure);", linkStyle: "color:var(--on-panel);" })}
    </div>
  </div>`;

  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: "The x402 marketplace",
      url: `${baseUrl}/marketplace`,
      description: `Pay-per-call tools for AI agents, settled via the x402 protocol across every supported chain. ${rosterSellers.length} sellers listed.`,
      mainEntity: {
        "@type": "OfferCatalog",
        name: "x402-payable agent tools, every chain",
        numberOfItems: rosterSellers.length,
      },
    },
    breadcrumbLd(baseUrl, [HOME_CRUMB, ["Marketplace", "/marketplace"]]),
    {
      "@context": "https://schema.org",
      "@type": "Dataset",
      "@id": `${baseUrl}/marketplace#dataset`,
      name: "x402 seller index",
      description: `Crawl of every discoverable x402 seller, re-probed ${reprobeLabel()}: origin, advertised tools with route and price, settlement networks from the 402 challenge, last successful fetch and rolling crawl health. Discovery is the x402 Bazaar discovery listing plus Agent402's own crawler.`,
      license: "https://www.gnu.org/licenses/agpl-3.0.html",
      isAccessibleForFree: true,
      variableMeasured: [
        { "@type": "PropertyValue", name: "toolCount", description: "Tools the seller advertises in its manifest" },
        { "@type": "PropertyValue", name: "networks", description: "CAIP-2 settlement networks accepted" },
        { "@type": "PropertyValue", name: "health", description: "Rolling crawl success rate" },
      ],
      distribution: { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${baseUrl}/api/index` },
    },
    {
      "@context": "https://schema.org",
      "@type": "ItemList",
      "@id": `${baseUrl}/marketplace#chains`,
      name: "x402 marketplaces by settlement chain",
      itemListElement: CHAIN_ORDER.map(([slug, name, noPage], i) => ({ "@type": "ListItem", position: i + 1, name, ...(noPage ? {} : { url: `${baseUrl}/${slug}` }) })),
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      "@id": `${baseUrl}/marketplace#faq`,
      mainEntity: MARKET_FAQS.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
    },
  ];

  yield;
  const body = `
<div class="ml-col ml-col-1080">
  <section>${breadcrumbNavFromLd(baseUrl, jsonLd)}${headerHtml}</section>
  <section>
    ${hostCardHtml(host)}
    ${marketFilterBar(null, baseUrl)}
    ${rosterHtml}
    ${figuresNotesHtml({ routerChains, host })}
  </section>
  <section>${chainGridSection}</section>
  <section>${economyStripHtml(economySnap)}</section>
  <section>${routerAndMethodSection}</section>
  <section>${closingCta}</section>
  <section>
    ${faqSection}
    <p class="ml-meta" style="font-size:var(--fs-xs);margin-top:var(--sp-6);"><span>machine-readable</span><span><a href="/.well-known/x402">/.well-known/x402</a></span><span><a href="/openapi.json">/openapi.json</a></span><span><a href="/api/reliability">/api/reliability</a></span></p>
  </section>
</div>
${relatedLinksHtml("marketplace")}
${ledgerFooterCompact()}`;
  // The rest of the page is moved apart from the rows (a comment passes
  // through the move); the shell puts the moved rows in the mark's place.
  const movedBody = moveStyleAttributes(body, styleRules).html;
  yield;

  return ledgerShell({
    // A search result's title and snippet: what a builder finds here first.
    title: "x402 marketplace: pay-per-call APIs for AI agents",
    description: "Find pay-per-call APIs for AI agents: the open x402 seller index, with each seller's tools, chains, crawl health and routability. Free to browse and query.",
    canonical: `${baseUrl}/marketplace`,
    baseUrl,
    activePath: "/marketplace",
    jsonLd,
    extraCss: `${ROSTER_CSS}\n@media (max-width: 1199px) { .ml-4col.mkt-stats { grid-template-columns: repeat(2,minmax(0,1fr)) !important; } }\n@media (max-width: 900px) { .ml-4col { grid-template-columns: repeat(2,1fr) !important; } }
.mkt-paths { font-family: var(--font-mono); font-size: var(--fs-sm); line-height: 2; }
.mkt-paths > a { color: var(--ink); text-decoration: none; border-bottom: 1px solid var(--dash); }
.mkt-paths > a:hover { color: var(--accent); }
/* On a phone the paths stack, one whole link a line, as .ml-taprow does: three
   balanced links would break one a line with room left on each. */
@media (max-width: 600px) { .mkt-paths > a { display: block; width: fit-content; margin-right: 0; } }`,
    body: movedBody,
    styleRules,
    stylesMoved: true,
    splice: { mark: ROWS_MARK, html: rows },
  });
}

/** The ONE per-chain seller count: the nav dropdown, the /marketplace
 *  "Markets by chain" grid, the hero subhead and each page's SELLERS LISTED
 *  card and terminal roster total all read it, so two surfaces never quote
 *  different numbers for one chain. The host is never counted (its own card
 *  says so). Hosts collapse into one seller only where the page collapses
 *  them: on the leaderboard chain (Base) and in the all-chains view, hosts
 *  whose payTo sits in one leaderboard wallet group count once, because the
 *  leaderboard measures Base wallets. Every other chain page lists one row
 *  per origin, and this count is that row count. `chainKey` null = the
 *  all-chains view. */
export function marketOperatorCount(chainKey, snapshot, leaderboardSnap) { return runSteps(marketOperatorCountSteps(chainKey, snapshot, leaderboardSnap)); }
// The count as steps, for the sliced all-chains page (one pass, yielding
// every PAGE_YIELD_ROWS sellers).
function* marketOperatorCountSteps(chainKey, snapshot, leaderboardSnap) {
  const sellers = (chainKey ? marketSellers(chainKey, snapshot) : marketSellersAll(snapshot)).filter((s) => !s.local);
  yield;
  const merges = !chainKey || chainKey === LEADERBOARD_CHAIN;
  if (!merges) return sellers.length;
  const gidByWallet = new Map();
  (Array.isArray(leaderboardSnap?.leaderboard) ? leaderboardSnap.leaderboard : []).forEach((r, i) => {
    for (const w of (r.wallets && r.wallets.length ? r.wallets : [r.wallet])) if (w) gidByWallet.set(String(w).toLowerCase(), `lb${i}`);
  });
  const C = chainKey ? CHAIN_PAGES[chainKey] : null;
  const gidOf = (s) => {
    const entries = Object.entries(s.payToByNetwork || {});
    const pay = C
      ? (entries.find(([net]) => C.isNetwork(net))?.[1] || null)
      : (entries.map(([, w]) => w).find((w) => w && gidByWallet.has(String(w).toLowerCase())) || null);
    return pay ? gidByWallet.get(String(pay).toLowerCase()) || null : null;
  };
  const seen = new Set();
  let count = 0;
  let walked = 0;
  for (const s of sellers) {
    if (++walked % PAGE_YIELD_ROWS === 0) yield;
    const gid = gidOf(s);
    if (!gid) { count++; continue; }
    if (!seen.has(gid)) { seen.add(gid); count++; }
  }
  return count;
}

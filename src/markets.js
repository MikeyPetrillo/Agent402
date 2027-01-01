// /markets - blockchain data, one of the three one-product pages
// (src/focus-page.js draws them): perpetual funding, stablecoin pegs and
// SQL over indexed chain data first, then the other market-data tools.
//
// Every price is read from the live catalog - never typed here, so the page
// cannot drift from /api/pricing (the rule test-price-prose enforces on the
// product pages). Deliberately narrow: an agent that lands here should leave
// with one call, not a catalog.
import { focusPage, focusTools, priceSpan } from "./focus-page.js";
import { esc } from "./ledger-chrome.js";
import { bundledDocsShown } from "./operator-identity.js";
import { mppOffered } from "./site-org.js";
import { payLine, payLineHtml } from "./positioning.js";
import { COINGECKO_API_URL } from "./data-attribution.js";
import { META_TTL_MS as SIGNALS_META_TTL_MS } from "./tools/crypto-signals-kit.js";
import { META_TTL_MS as DERIV_META_TTL_MS } from "./tools/derivatives-kit.js";
import { SCREENS_MAX_TTL_MS } from "./tools/crypto-screens-kit.js";
// The longest a reading on this page can sit in a shared cache, read from the
// kits' own TTLs. The page said "a minute" while every one of them is longer.
const MAX_CACHE_MIN = Math.round(Math.max(SIGNALS_META_TTL_MS, DERIV_META_TTL_MS, SCREENS_MAX_TTL_MS) / 60_000);

export const MARKETS_PATH = "/markets";

/** Group definitions: slug order is the display order. Copy is what the tool
 *  RETURNS, not the upstream it reads - a buyer picks by answer, not by source. */
const GROUPS = [
  { id: "perps", h: "Funding rates",
    slugs: ["perp-funding", "perp-signal", "perp-funding-screener", "funding-screener"] },
  { id: "stablecoins", h: "Stablecoin pegs",
    slugs: ["stablecoin-depeg-watch", "stablecoin-peg"] },
  { id: "sql", h: "On-chain SQL",
    slugs: ["onchain-sql-lean", "onchain-sql", "onchain-sql-schema"] },
  { id: "more", h: "More market data", names: true,
    slugs: ["crypto-market-pulse", "crypto-indicators", "perp-markets", "perp-open-interest", "perp-basis", "perp-orderbook", "perp-klines", "lending-rates", "defi-screener", "dex-volume-board", "dex-pool-health", "chain-board", "exchange-spread"] },
];
/** The tool the first call uses. */
export const MARKETS_HERO_SLUG = "perp-funding";
export const MARKETS_SLUGS = GROUPS.flatMap((g) => g.slugs);

/** Resolve the page's tools from the live catalog (route -> def). A slug that is
 *  not in the catalog is simply not rendered - a retired tool never leaves a
 *  dead card here. */
export const marketsTools = (catalog) => focusTools(catalog, GROUPS);

/** The page's words; its OpenAPI document carries the title and description. */
export function marketsCopy(catalog, { mpp = mppOffered() } = {}) {
  const { lo, hi } = priceSpan(marketsTools(catalog));
  return {
    title: "Blockchain data API for agents, paid per call | Agent402",
    description: `Perp funding rates, stablecoin pegs and SQL over Base and Solana by API, ${lo} to ${hi} a call. ${payLine({ mpp })}`,
    h1: "Blockchain data, paid per call",
    lede: "Read perpetual funding rates, check stablecoin pegs and query Base and Solana with SQL.",
  };
}

export function marketsPage(baseUrl, catalog, { mpp = mppOffered() } = {}) {
  const tools = marketsTools(catalog);
  const { lo, hi } = priceSpan(tools);
  const credit = tools.some((t) => t.attribution === "coingecko") ? ` Some readings are powered by <a href="${esc(COINGECKO_API_URL)}" rel="noopener">CoinGecko</a>.` : "";
  return focusPage(baseUrl, catalog, {
    path: MARKETS_PATH, crumb: "Blockchain data", ...marketsCopy(catalog, { mpp }),
    notes: [
      `Each call costs ${esc(lo)} to ${esc(hi)}. ${payLineHtml({ mpp })}`,
      `A market reading can come from a shared cache up to ${MAX_CACHE_MIN} minutes old.${credit}`,
    ],
    groups: GROUPS, first: MARKETS_HERO_SLUG,
    more: ["/tools/category/crypto", "Every crypto tool"],
    // The guide's own title (src/guides.js), only where the bundled guides are served.
    guide: bundledDocsShown() ? ["/guides/crypto-price-api-for-ai-agents", "Crypto price API for AI agents, pay per request"] : null,
  });
}

// The "Related" list that closes the pages crawlers visit most: each links
// the pages that say what a call costs and how one is paid (the price list,
// the pay-per-call page, the guides index) and up to three guides on that
// page's own subject.
//
// Why (2026-12-31, read off the edge logs): crawlers fetch the transactions
// page, the chain pages, the marketplace, the tool directory, /sell, the
// changelog and the report pages many times a day, and almost never the price
// list or a guide. Those pages named them only in the site navigation.
//
// One table, so a page never types a link of its own:
//   - an anchor is the target's own heading (the page's h1, the guide's
//     title), typed here and held to the served page by the test, so a
//     renamed page fails there. This module imports no page module: the
//     guides import the front door, which reaches the pages that render this.
//   - the guides, and their index, are listed only where the bundled guides
//     are served (bundledDocsShown);
//   - a page never lists itself.
// The markup follows the learn pages' Related list (src/learn.js).
// scripts/test-related-links.js holds every link to a page that answers 200
// under the heading the anchor states, and every guide here to a served guide.
import { esc } from "./ledger-chrome.js";
import { bundledDocsShown } from "./operator-identity.js";

/** The pages that say what a call costs and how one is paid, each under its own h1. */
export const SELLING_PAGES = Object.freeze([
  ["/pricing", "Pricing"],
  ["/pay-per-call-api", "Pay-per-call APIs for AI agents"],
  ["/guides", "Guides"],
]);

/** Each guide linked, under its own title. */
export const GUIDE_TITLES = Object.freeze({
  "verify-signed-receipts": "How an agent checks it got what it paid for: signed receipts",
  "x402-vs-mpp": "x402 vs MPP: use both",
  "x402-in-5-minutes": "Make your AI agent pay for what it needs: x402 in 5 minutes",
  "create-agent-wallet": "Give your agent a wallet: non-custodial, from zero to first x402 payment",
  "usdg-payments-robinhood-chain": "Accept USDG payments on Robinhood Chain over x402",
  "x402-seller-reliability": "How to tell an x402 seller is reliable before your agent pays",
  "sell-your-api-over-x402": "Sell your API to AI agents over x402, no billing system required",
  "one-api-for-search-screenshots-pdf-ocr": "One API with hundreds of tools: search, screenshots, PDF, OCR, pay per call",
  "add-paid-tools-to-mcp-client": "Add paid tools to your MCP client, pay per use",
  "charge-ai-crawlers": "Charge AI crawlers to read your site instead of blocking them",
  "x402-facilitators": "x402 facilitators: what they do and how a server picks one",
  "agent-hosts": "Use Agent402 from Claude Code, Grok Build, VS Code and any MCP or OpenAI SDK host",
  "sec-filings-api-for-ai-agents": "SEC filings API for AI agents, pay per call",
  "tools-for-ai-agents-no-api-key": "Tools for AI agents with no API key",
});

/** The guides on each page's own subject, in the order shown. */
export const RELATED_GUIDES = Object.freeze({
  // Every settlement on every rail: how a payment is checked, and the two protocols.
  revenue: ["verify-signed-receipts", "x402-vs-mpp"],
  // One chain's sellers, and buying or selling in USDC on it.
  chain: ["x402-in-5-minutes", "create-agent-wallet"],
  // The seller index: judging a seller, and getting listed in it.
  marketplace: ["x402-seller-reliability", "sell-your-api-over-x402"],
  // Tools across sellers: judging one, and calling tools from an agent.
  "marketplace-tools": ["x402-seller-reliability", "one-api-for-search-screenshots-pdf-ocr", "add-paid-tools-to-mcp-client"],
  // Listing an endpoint and getting paid by agents.
  sell: ["sell-your-api-over-x402", "charge-ai-crawlers", "x402-facilitators"],
  // What changed: where a new reader starts.
  changelog: ["x402-in-5-minutes", "agent-hosts", "tools-for-ai-agents-no-api-key"],
  // Company, insider and fund pages built from SEC filings.
  report: ["sec-filings-api-for-ai-agents"],
});

/** The chain pages whose own guide leads their list. */
export const CHAIN_GUIDE = Object.freeze({ robinhood: "usdg-payments-robinhood-chain" });

/** The [href, label] pairs of one page's list. `key` is a RELATED_GUIDES key;
 *  `chain` names the chain page; `self` is the page's own path, never listed. */
export function relatedLinks(key, { chain = null, self = null } = {}) {
  if (!Object.hasOwn(RELATED_GUIDES, key)) return [];
  const shown = bundledDocsShown();
  const own = chain && Object.hasOwn(CHAIN_GUIDE, chain) ? [CHAIN_GUIDE[chain]] : [];
  const guides = shown ? [...new Set([...own, ...RELATED_GUIDES[key]])].filter((slug) => Object.hasOwn(GUIDE_TITLES, slug)).slice(0, 3) : [];
  return [
    ...SELLING_PAGES.filter(([href]) => href !== "/guides" || shown),
    ...guides.map((slug) => [`/guides/${slug}`, GUIDE_TITLES[slug]]),
  ].filter(([href]) => href !== self);
}

/** The list as a section, or "" when the key names no list. Styled by
 *  .ml-related in the shell's stylesheet (src/ledger-chrome.js). */
export function relatedLinksHtml(key, opts = {}) {
  const links = relatedLinks(key, opts);
  if (!links.length) return "";
  return `<section class="ml-col ml-related" aria-labelledby="ml-related-h">
  <h2 id="ml-related-h">Related</h2>
  <ul>${links.map(([href, label]) => `<li><a href="${esc(href)}">${esc(label)}</a></li>`).join("")}</ul>
</section>`;
}

const FOOTER_OPEN = '<footer class="mlc-foot">';

/** `html` with the list placed before the site footer: for a page whose
 *  module is rendered elsewhere. A page with no footer, or one that already
 *  carries the list, is returned as it is. */
export function withRelatedLinks(html, key, opts = {}) {
  const page = String(html);
  const at = page.lastIndexOf(FOOTER_OPEN);
  if (at < 0 || page.includes('class="ml-col ml-related"')) return page;
  const block = relatedLinksHtml(key, opts);
  return block ? `${page.slice(0, at)}${block}\n${page.slice(at)}` : page;
}

// The "get a wallet" step beside every AGENT_KEY placeholder on a page: where a
// first wallet is funded (/start#fund) and the command that makes one on the
// reader's own computer (`agent402-mcp wallet new`, mcp/wallet-new.js), which
// stores the key and prints the address and the config, never the key.
// scripts/test-get-a-wallet.js holds every served page that shows a
// placeholder to it. While the Onramp link route is on, the step ends with
// the one Buy USDC line (src/onramp-offer.js); off, it reads as before.
import { AGENT402_MCP_VERSION } from "./mcp-flagship.js";
import { esc } from "./ledger-chrome.js";
import { buyUsdcHtml, buyUsdcMarkdown } from "./onramp-offer.js";

export const GET_A_WALLET_HREF = "/start#fund";
export const WALLET_NEW_COMMAND = `npx -y agent402-mcp@${AGENT402_MCP_VERSION} wallet new`;
// A wallet the reader already holds: `setup` asks for its key once (the input
// is hidden) and stores it in the OS keychain (mcp/setup.js), and the install
// line beside it carries no key, so no page puts a key on a command line
// (scripts/test-no-key-on-command-line.js).
export const WALLET_SETUP_COMMAND = `npx -y agent402-mcp@${AGENT402_MCP_VERSION} setup`;
/** Lists the local payment log pay.fetch keeps (agent402-mcp receipts). */
export const RECEIPTS_COMMAND = `npx -y agent402-mcp@${AGENT402_MCP_VERSION} receipts`;
export const CLAUDE_CODE_ADD_COMMAND = `claude mcp add agent402 -s user -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}`;

/** The step as one HTML sentence. `link(href, label)` and `code(text)` are the
 *  page's own helpers (each returns HTML; `code` escapes its text). */
export function getWalletHtml({ link = (href, label) => `<a href="${esc(href)}">${esc(label)}</a>`, code = (t) => `<code>${esc(t)}</code>` } = {}) {
  const buy = buyUsdcHtml({ link });
  return `No wallet yet? ${link(GET_A_WALLET_HREF, "Fund a first one")} with USDC on Base, no ETH needed, or run ${code(WALLET_NEW_COMMAND)} to make one on this computer: it stores the key and prints the address and the config, never the key.${buy ? ` ${buy}` : ""}`;
}

/** The step as one short line, for a page that shows it under every sample
 *  (the tool pages): the same link and the same command. */
export function getWalletShortHtml({ link = (href, label) => `<a href="${esc(href)}">${esc(label)}</a>`, code = (t) => `<code>${esc(t)}</code>` } = {}) {
  return `${link(GET_A_WALLET_HREF, "Get a wallet")} or run ${code(WALLET_NEW_COMMAND)}.`;
}

/** The same step in markdown, for a page written as markdown. */
export function getWalletMarkdown(baseUrl = "") {
  const buy = buyUsdcMarkdown(baseUrl);
  return `No wallet yet? [Fund a first one](${baseUrl}${GET_A_WALLET_HREF}) with USDC on Base, no ETH needed, or run \`${WALLET_NEW_COMMAND}\` to make one on this computer: it stores the key and prints the address and the config, never the key.${buy ? ` ${buy}` : ""}`;
}

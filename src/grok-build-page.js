// /integrations/grok-build: Agent402 in Grok Build (formerly Cursor), which
// reads MCP servers from its mcp.json. Two entries: the hosted connector (no
// install, no key) and the agent402-mcp package, which pays wallet-only tools
// from a local key. /integrations/cursor answers 301 here
// (src/server/site-pages.js).
//
// Grok Build's own docs (https://docs.grok.com/build/agents-window/mcp, read
// 2026-12-15) keep the .cursor folder: a project's .cursor/mcp.json and
// ~/.cursor/mcp.json for every project, read by the desktop app and the
// terminal app; its hosted cloud agents read the servers set in its web app
// instead. The rename is the owner's own (https://grok.com/news/cursor-is-now-grok-build,
// 2026-11-30: "Cursor becomes the Grok Build desktop app").
//
// The name, line and notice come from src/platform-integrations.js (the
// integrations index, the sitemaps and /llms.txt read the same entry). Both
// config blocks are mcpInstallHints' own (src/mcp-flagship.js), the ones the
// connector's instructions publish, so the pinned package version is the one
// every other surface prints. What the connector takes as payment is this
// boot's (src/connector-pay.js). Grok Build and Cursor are named only as the
// editor the connector and the package work with (nominative use), with their
// owners' mark notice under the H1. The page carries no style attribute.
import { siteOrgRef } from "./site-org.js";
import { ledgerShell, ledgerFooterCompact, esc, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { failedCallFootnote } from "./settlement-footnote.js";
import { PLATFORM_INTEGRATIONS } from "./platform-integrations.js";
import { articleDates } from "./page-dates.js";
import { mcpInstallHints } from "./mcp-flagship.js";
import { connectorWires } from "./connector-pay.js";
import { getWalletHtml } from "./get-a-wallet.js";
import { creditsSalesEnabled } from "./credits-sales.js";
import { GROK_BUILD_MARK_NOTICE } from "./mark-notices.js";

const PLATFORM = PLATFORM_INTEGRATIONS.find((p) => p.slug === "grok-build");
export const GROK_BUILD_SLUG = PLATFORM.slug;
/** The listed name, both names in one, so a reader searching either finds it. */
export const GROK_BUILD_NAME = PLATFORM.name;
/** The path the page had before the rename, answered 301 to the page. */
export const GROK_BUILD_FORMER_PATH = "/integrations/cursor";
/** The package's Node.js floor (mcp/package.json engines.node), as the page states it. */
export const GROK_BUILD_PAGE_NODE_MAJOR = 22;

/** The hosted entry, written on one line as the connector's instructions print it. */
export const grokBuildHostedJson = (hostedUrl) => `{ "mcpServers": { "agent402": { "url": "${hostedUrl}" } } }`;

export const GROK_BUILD_CSS = `
.cu-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);}
.cu-notice{color:var(--faint);font-size:var(--fs-xs);margin:0 0 var(--sp-4h);max-width:var(--measure);}
.cu-lead{color:var(--muted);font-size:var(--fs-lg);line-height:1.7;margin:0 0 var(--sp-6);max-width:var(--measure);}
.cu-sec{margin-bottom:var(--sp-6);}
.cu-h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.02em;margin:0 0 var(--sp-3);}
.cu-p{color:var(--muted);font-size:var(--fs-base);line-height:1.65;margin:0 0 var(--sp-3h);max-width:var(--measure);}
.cu-list{list-style:none;padding:0;margin:0;}
.cu-li{color:var(--muted);font-size:var(--fs-base);line-height:1.65;margin:0 0 var(--sp-2);}
.cu-a{color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);}
.cu-code{font-family:var(--font-mono);font-size:var(--fs-code-inline);}
.cu-wrap .ml-code{margin:0 0 var(--sp-3h);}
`;

const code = (s) => `<code class="cu-code">${esc(s)}</code>`;
// Text with `code` marks.
const md = (t) => String(t).split("`").map((seg, i) => (i % 2 ? code(seg) : esc(seg))).join("");
const para = (t) => `<p class="cu-p">${md(t)}</p>`;
const link = (href, label) => `<a href="${esc(href)}" class="cu-a">${esc(label)}</a>`;

/** The page. `wires` defaults to what this boot's connector takes in the call. */
export function grokBuildPage(baseUrl, { wires = connectorWires() } = {}) {
  const install = mcpInstallHints(baseUrl);
  const path = `/integrations/${GROK_BUILD_SLUG}`;
  const canonical = `${baseUrl}${path}`;
  const title = `Agent402 tools in ${GROK_BUILD_NAME}, over MCP`;
  const description = `Add Agent402's hosted MCP connector to Grok Build, formerly Cursor, or the agent402-mcp package to pay for paid tools ${creditsSalesEnabled() ? "by card credits or " : ""}from your own wallet.`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Integrations", "/integrations"], [GROK_BUILD_NAME, path]]);
  const pageLd = { "@context": "https://schema.org", "@type": "TechArticle", headline: title, description, url: canonical, author: siteOrgRef(baseUrl) };
  const pinned = install.cursorNpmMcpJson.mcpServers.agent402.args.find((a) => a.startsWith("agent402-mcp@")) || "agent402-mcp";
  const { AGENT_KEY: _key, ...ownEnv } = install.cursorNpmMcpJson.mcpServers.agent402.env;
  const creditsEntry = { mcpServers: { agent402: { ...install.cursorNpmMcpJson.mcpServers.agent402, env: { ...ownEnv, AGENT402_CREDITS_KEY: "a402_YOUR_KEY" } } } };

  const body = `
  <div class="cu-wrap ml-col">
    ${crumbs.nav}
    <h1 class="ml-h1-display">Agent402 tools in ${esc(GROK_BUILD_NAME)}</h1>
    <p class="cu-notice ml-mark-notice">${esc(GROK_BUILD_MARK_NOTICE)}</p>
    <p class="cu-lead">${esc("Cursor is now Grok Build, and it reads MCP servers from the same mcp.json file. Add Agent402 there and its agent gets the flagship tools, then catalog.search, catalog.find and catalog.call for the rest of the catalog.")}</p>

    <section id="hosted" class="cu-sec">
      <h2 class="cu-h2">The hosted connector</h2>
      ${para("Put this in `.cursor/mcp.json` in a project, or in `~/.cursor/mcp.json` for every project. Grok Build keeps the `.cursor` folder: its desktop app and its terminal app both read the file, and its hosted cloud agents read the servers set in its web app instead. Nothing is installed and no key is set:")}
      ${codeBlock(grokBuildHostedJson(install.hostedUrl), { name: "the hosted connector entry", wrap: true })}
      ${para("With no wallet, `catalog.search`, `catalog.find`, `payment.info` and `server.describe` answer free, and `catalog.call` runs the pure-CPU tools free through proof-of-work, rate-limited.")}
      ${wires.names.length ? para(`A paid tool asks for its payment in the call over ${wires.phrase}; a call sent without one gets that offer back in place of a result.`) : ""}
    </section>

    ${creditsSalesEnabled() ? `<section id="card" class="cu-sec">
      <h2 class="cu-h2">Pay by card, no wallet</h2>
      <p class="cu-p">Buy prepaid credits by card at ${link("/credits", "/credits")}, then put your credits key in the agent402-mcp package's entry. It pays for most paid tools.</p>
      ${codeBlock(JSON.stringify(creditsEntry, null, 2), { name: "the package entry with a credits key", wrap: true })}
    </section>

    ` : ""}<section id="wallet" class="cu-sec">
      <h2 class="cu-h2">Pay from your own wallet</h2>
      ${para(`The agent402-mcp package runs on your machine and pays for paid tools in USDC over x402 from the key in \`AGENT_KEY\`. It is pinned to \`${pinned}\` and needs Node.js ${GROK_BUILD_PAGE_NODE_MAJOR} or later:`)}
      ${codeBlock(JSON.stringify(install.cursorNpmMcpJson, null, 2), { name: "the package entry", wrap: true })}
      ${para(install.walletWarning)}
      <p class="cu-p">${getWalletHtml()}</p>
    </section>

    <section id="check" class="cu-sec">
      <h2 class="cu-h2">Check it</h2>
      ${para("Ask the agent to run `server.describe`. It answers free with the tools the connector lists and which of them are free.")}
    </section>

    <section id="cost" class="cu-sec">
      <h2 class="cu-h2">What a call costs</h2>
      <p class="cu-p">Each tool's price is on ${link("/pricing", "pricing")} and in the 402 it answers before payment.</p>
      ${para(failedCallFootnote())}
    </section>

    <section class="cu-sec">
      <h2 class="cu-h2">Links</h2>
      <ul class="cu-list">
        <li class="cu-li">${link("/integrations/mcp", "agent402-mcp: the package, its commands and its payment modes")}</li>
        <li class="cu-li">${link("/guides/agent-hosts", "Config blocks for every MCP host")}</li>
        <li class="cu-li">${link("/how-to-pay", "How to pay")}</li>
        <li class="cu-li">${link("/integrations", "All integrations")}</li>
      </ul>
    </section>
  </div>
  ${ledgerFooterCompact()}`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "__none__", jsonLd: [crumbs.ld, pageLd], extraCss: GROK_BUILD_CSS, body, article: articleDates(path) });
}

// /memory: wallet-keyed memory for agents, the connector's memory.read and
// memory.write and the rest of the memory tools, on one page.
//
// Nothing here is typed that the code decides. Prices, names and one-line
// descriptions come from the catalog (category "memory"); the key and value
// bounds are src/tools/memory.js's own (MAX_KEY, MAX_VALUE: the page test
// reads both sides, since importing that module opens the store); the audit
// log's retention and sweep are src/memory-retention.js's, the module
// /privacy reads; the pinned package is src/mcp-flagship.js's. Who owns a
// namespace is src/payer.js identityPayerOf: the signed EVM `exact` payer,
// and in FREE_MODE no one (the demo namespace).
import { ledgerShell, ledgerFooterCompact, esc, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { siteOrgRef } from "./site-org.js";
import { toolList, toolLine, priceWords } from "./pages.js";
import { mcpInstallHints, FLAGSHIP_MCP_NAMES } from "./mcp-flagship.js";
import { connectorX402Enabled } from "./connector-pay.js";
import { getWalletHtml } from "./get-a-wallet.js";
import { routeFailedCallLine } from "./settlement-footnote.js";
import { auditRetentionDays, AUDIT_SWEEP_MS } from "./memory-retention.js";
import { freeModeOn } from "./payer.js";

export const MEMORY_PAGE_PATH = "/memory";
export const MEMORY_PAGE_TITLE = "Memory for agents, owned by the paying wallet";
/** src/tools/memory.js MAX_KEY and MAX_VALUE, as the page states them. */
export const MEMORY_KEY_MAX_CHARS = 256;
export const MEMORY_VALUE_MAX_KB = 64;
export const MEMORY_GUIDE_PATH = "/guides/durable-memory-for-agents";

// The order the tools are listed in; a memory tool the catalog serves that is
// not named here is listed after them, so none is left off.
const ORDER = ["memory-write", "memory-read", "memory-incr", "memory-cas", "memory-grant", "memory-revoke", "memory-grants", "memory-log", "memory-remember", "memory-recall", "memory-forget"];

/** The memory tools this catalog serves, in page order. */
export function memoryTools(catalog) {
  const tools = toolList(catalog || {}).filter((t) => t && t.category === "memory" && t.slug);
  const rank = (t) => { const i = ORDER.indexOf(t.slug); return i < 0 ? ORDER.length : i; };
  return tools.sort((a, b) => rank(a) - rank(b) || a.slug.localeCompare(b.slug));
}

export const MEMORY_CSS = `
.mm-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);}
.mm-lead{color:var(--muted);font-size:var(--fs-lg);line-height:1.6;margin:0 0 var(--sp-6);max-width:var(--measure);}
.mm-sec{margin-bottom:var(--sp-7);scroll-margin-top:70px;}
.mm-h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.02em;margin:0 0 var(--sp-3);color:var(--ink);}
.mm-p{color:var(--muted);font-size:var(--fs-base);line-height:1.65;margin:0 0 var(--sp-3h);max-width:var(--measure);}
.mm-list{margin:0 0 var(--sp-3h);padding-left:var(--sp-5);max-width:var(--measure);}
.mm-li{color:var(--muted);font-size:var(--fs-base);line-height:1.65;margin:0 0 var(--sp-2);}
.mm-a{color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);}
.mm-code{font-family:var(--font-mono);font-size:var(--fs-code-inline);color:var(--ink);}
.mm-wrap .ml-code{margin:0 0 var(--sp-3h);}
.mm-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--sp-0h) var(--sp-3);padding:var(--sp-3) 0;border-top:1px solid var(--hairline);text-decoration:none;color:var(--ink);max-width:var(--measure);}
.mm-slug{font-family:var(--font-mono);font-size:var(--fs-sm);}
.mm-price{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);white-space:nowrap;}
.mm-line{grid-column:1/-1;margin:0;font-size:var(--fs-md);line-height:1.5;color:var(--muted);}
.mm-row:hover .mm-slug{color:var(--accent);}
`;

const code = (s) => `<code class="mm-code">${esc(s)}</code>`;
const link = (href, label) => `<a href="${esc(href)}" class="mm-a">${esc(label)}</a>`;
// Text with `code` marks.
const md = (t) => String(t).split("`").map((seg, i) => (i % 2 ? code(seg) : esc(seg))).join("");
const para = (t) => `<p class="mm-p">${md(t)}</p>`;
const list = (items) => `<ul class="mm-list">${items.map((t) => `<li class="mm-li">${md(t)}</li>`).join("")}</ul>`;
const section = (id, h, inner) => `<section id="${id}" class="mm-sec"><h2 class="mm-h2">${esc(h)}</h2>${inner}</section>`;

/** What a failed memory call costs, stated for the memory routes: they take
 *  only an x402 `exact` payment from an EVM wallet (identity-bound, src/payments.js),
 *  and the settle-first sentence only if one of them may settle first. */
export const MEMORY_RAIL_WORDS = "x402 (exact, from an EVM wallet)";
export function memoryFailedCallLine(tools) {
  return routeFailedCallLine({ rails: [MEMORY_RAIL_WORDS], settlesFirst: (tools || []).some((t) => t && t.settlesFirst === true), subject: "the memory routes" });
}

/** The /memory page. */
export function memoryPage(baseUrl, catalog, { env = process.env } = {}) {
  const tools = memoryTools(catalog);
  const bySlug = new Map(tools.map((t) => [t.slug, t]));
  const write = bySlug.get("memory-write");
  const read = bySlug.get("memory-read");
  const priceOf = (t) => (t ? priceWords(t).short : "");
  const install = mcpInstallHints(baseUrl);
  const canonical = `${baseUrl}${MEMORY_PAGE_PATH}`;
  const description = `Memory for AI agents, kept between runs and owned by the wallet that pays.${write && read ? ` A write is ${priceOf(write)} and a read ${priceOf(read)}, over x402.` : ""}`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Tools", "/tools"], ["Memory", MEMORY_PAGE_PATH]]);
  const writeInput = write?.discovery?.input && typeof write.discovery.input === "object" ? write.discovery.input : { key: "notes/today", value: { done: true } };
  const readKey = typeof writeInput.key === "string" ? writeInput.key : "notes/today";
  const writeName = FLAGSHIP_MCP_NAMES["memory-write"] || "memory.write";
  const readName = FLAGSHIP_MCP_NAMES["memory-read"] || "memory.read";
  const sweepMinutes = Math.round(AUDIT_SWEEP_MS / 60000);
  const freeMode = freeModeOn(env);

  const http = `curl -i -X POST ${baseUrl}/api/memory \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(writeInput)}'\n\ncurl -i "${baseUrl}/api/memory?${new URLSearchParams({ key: readKey })}"`;
  const stdio = JSON.stringify(install.cursorNpmMcpJson, null, 2);

  const row = (t) => `<a class="mm-row" href="/tools/${esc(t.slug)}"><span class="mm-slug">${esc(t.slug)}</span><span class="mm-price">${esc(priceOf(t))}</span><p class="mm-line">${esc(toolLine(t))}</p></a>`;

  const body = `
  <div class="mm-wrap ml-col">
    ${crumbs.nav}
    <h1 class="ml-h1-display">${esc(MEMORY_PAGE_TITLE)}</h1>
    <p class="mm-lead">${esc(`An agent's state, kept between runs and machines: a key and a JSON value, stored on our server in a namespace that belongs to the wallet paying for the call. There is no account and no API key to keep.${write && read ? ` A write is ${priceOf(write)} and a read ${priceOf(read)}.` : ""}`)}</p>

    ${section("call", "Write and read", `
      ${para(`Write a key with \`POST /api/memory\` and read it back with \`GET /api/memory?key=\`; with no key, the read lists your keys. A key is up to ${MEMORY_KEY_MAX_CHARS} characters and a value any JSON up to ${MEMORY_VALUE_MAX_KB} KB. \`ttlSeconds\` makes a key expire, and \`"delete": true\` removes it.`)}
      ${codeBlock(http, { name: "the write and the read", wrap: true })}
      ${para("An unpaid call answers 402 with its price. The wallet that signs the payment is the namespace the call reads or writes.")}`)}

    ${section("mcp", "Through MCP", `
      ${para(`On MCP the two are \`${readName}\` and \`${writeName}\`; every other memory tool runs through \`catalog.call\` with its slug. The agent402-mcp package pays them from the wallet in \`AGENT_KEY\`:`)}
      ${codeBlock(stdio, { name: "the MCP server entry", wrap: true })}
      ${para(install.walletWarning)}
      <p class="mm-p">${getWalletHtml()}</p>
      ${connectorX402Enabled(env) ? para(`The hosted connector at \`${install.hostedUrl}\` serves the same two tools, paid in the call over x402 by a client that signs the payment there.`) : ""}`)}

    ${section("identity", "Whose namespace it is", list([
      "The namespace is the address that signs the payment: the `from` of the USDC authorization in an x402 `exact` payment on an EVM network, verified before the tool runs. A memory route's 402 offers only those accepts.",
      "Memory takes no other way to pay: a payment that carries no signed wallet cannot name a namespace, so it is refused before anything is read or written.",
      "Another wallet reads your namespace, or writes to it, only under a grant you make with `memory-grant` (read or readwrite, with an optional expiry), until it expires or you revoke it.",
      freeMode
        ? "This server runs in free mode: it verifies no payment, so it reads no wallet, and memory runs in a demo namespace named with `?ns=`."
        : "A self-hosted server in free mode verifies no payment, so it reads no wallet: memory there runs in a demo namespace named with `?ns=`.",
    ]))}

    ${section("kept", "How long it is kept", list([
      "A key is kept until you delete it or its TTL ends. A key with no TTL does not expire.",
      `Every change is written to a hash-chained audit log, read with \`memory-log\`. Each entry is deleted ${auditRetentionDays(env)} days after it is written.`,
      `Within ${sweepMinutes} minutes of a key or document being deleted or expiring, the log entries that name it lose the key name and values; the wallet, action and time stay, so the chain still verifies.`,
    ]))}

    ${section("tools", "The memory tools", `${tools.map(row).join("")}
      <p class="mm-p" data-mm-failed>${esc(memoryFailedCallLine(tools))}</p>`)}

    ${section("more", "More", `<ul class="mm-list">
        <li class="mm-li">${link(MEMORY_GUIDE_PATH, "Durable memory for agents: grants, counters and recall in practice")}</li>
        <li class="mm-li">${link("/integrations/mcp", "agent402-mcp, the MCP server package")}</li>
        <li class="mm-li">${link("/how-to-pay", "How to pay from a wallet")}</li>
        <li class="mm-li">${link("/privacy", "Privacy: what memory keeps")}</li>
      </ul>`)}
  </div>
  ${ledgerFooterCompact()}`;

  const pageLd = { "@type": "WebPage", "@id": canonical, name: MEMORY_PAGE_TITLE, description, url: canonical, publisher: siteOrgRef(baseUrl) };
  const listLd = { "@type": "ItemList", name: "Memory tools", itemListElement: tools.map((t, i) => ({ "@type": "ListItem", position: i + 1, name: t.name, url: `${baseUrl}/tools/${t.slug}` })) };
  return ledgerShell({ title: `${MEMORY_PAGE_TITLE} - Agent402`, description, canonical, baseUrl, activePath: MEMORY_PAGE_PATH, jsonLd: [crumbs.ld, pageLd, listLd], extraCss: MEMORY_CSS, body });
}

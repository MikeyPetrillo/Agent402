// /docs/scripts: a paid tool called from a plain script, in curl, Python and
// Node: with a prepaid credits key, with a wallet over x402, what each refusal
// looks like, a budget for one job, and many calls or long ones.
//
// Every snippet on the page is run as printed against a paid local server by
// scripts/test-script-page.js, which reads the snippets off the rendered page.
// Prices come from the catalog, the credits wording from the switch that sells
// them, and the failed-call sentence from its one source.
import { ledgerShell, ledgerFooterCompact, breadcrumbTrail, HOME_CRUMB, esc, codeBlock } from "./ledger-chrome.js";
import { creditsSalesEnabled } from "./credits-sales.js";
import { CREDITS_BUYER_SENTENCE } from "./no-wallet-paths.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { markdownAlternate } from "./markdown-negotiation.js";
import { ACCOUNT_PATH } from "./credits-account.js";
import { h2, h3, p, link, code, section, td, row, table } from "./page-html.js";
import { SUCCESS_ANSWER } from "./chargeable-answer.js";

export const SCRIPT_PAGE_PATH = "/docs/scripts";
/** The tool the examples call: a fixed price, and no network read of its own. */
export const SCRIPT_EXAMPLE_SLUG = "sql-guard";
const INPUT = { sql: "DELETE FROM users" };
const HOSTED = "https://agent402.tools";

/** The snippets, by id. `baseUrl` is this server's public origin. */
export function scriptSnippets(baseUrl) {
  const url = `${baseUrl}/api/${SCRIPT_EXAMPLE_SLUG}`;
  const json = JSON.stringify(INPUT);
  // The packages call the hosted service unless told otherwise.
  const jsBase = baseUrl === HOSTED ? "" : `baseUrl: "${baseUrl}", `;
  const pyBase = baseUrl === HOSTED ? "" : `base_url="${baseUrl}", `;
  return {
    "credits-curl": `curl ${url} \\
  -H "Authorization: Bearer $AGENT402_CREDITS_KEY" \\
  -H "Content-Type: application/json" \\
  -d '${json}'`,
    "credits-python": `# pip install requests
import os, requests

r = requests.post(
    "${url}",
    headers={"Authorization": f"Bearer {os.environ['AGENT402_CREDITS_KEY']}"},
    json=${json},
    timeout=120,
)
print(r.status_code, r.json())
print("left on the key:", r.headers.get("X-Credits-Balance"))`,
    "credits-node": `// npm install agent402-client
import { Agent402 } from "agent402-client";

const agent = new Agent402({ ${jsBase}creditsKey: process.env.AGENT402_CREDITS_KEY });
console.log(await agent.call("${SCRIPT_EXAMPLE_SLUG}", ${json}));`,
    "wallet-sign": `// sign.mjs   (npm install @x402/core @x402/evm viem)
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const offer = decodePaymentRequiredHeader(process.argv[2]);
console.log(encodePaymentSignatureHeader(await client.createPaymentPayload(offer)));`,
    "wallet-curl": `# 1. Ask. The answer is 402, and its PAYMENT-REQUIRED header is the offer.
OFFER=$(curl -s -D - -o /dev/null ${url} \\
  -H "Content-Type: application/json" -d '${json}' \\
  | tr -d '\\r' | awk 'tolower($1) == "payment-required:" { print $2 }')

# 2. Sign it, and send the same request again with the signature.
curl ${url} \\
  -H "PAYMENT-SIGNATURE: $(node sign.mjs "$OFFER")" \\
  -H "Content-Type: application/json" -d '${json}'`,
    "wallet-python": `# pip install agent402-structured-tools "x402[evm,requests]"
import os
from eth_account import Account
from x402 import x402ClientSync
from x402.http.clients.requests import x402_requests
from x402.mechanisms.evm.exact.register import register_exact_evm_client
from agent402_structured_tools import agent402_tool_specs

client = x402ClientSync()
register_exact_evm_client(client, Account.from_key(os.environ["AGENT_KEY"]))
specs = agent402_tool_specs(${pyBase}x402_fetch=x402_requests(client).request,
                            x402_client=client, max_per_call_usd=0.05)
call = next(s["execute"] for s in specs if s["name"] == "agent402_call")
print(call("${SCRIPT_EXAMPLE_SLUG}", ${json}))`,
    "wallet-node": `// npm install agent402-client @x402/core @x402/evm @x402/fetch viem
import { Agent402 } from "agent402-client";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const agent = new Agent402({ ${jsBase}x402Client: client, fetch: wrapFetchWithPayment(fetch, client), maxPerCallUsd: 0.05 });
console.log(await agent.call("${SCRIPT_EXAMPLE_SLUG}", ${json}));`,
    "errors-node": `import { Agent402, SpendingLimitError } from "agent402-client";

const agent = new Agent402({ ${jsBase}creditsKey: process.env.AGENT402_CREDITS_KEY, maxPerCallUsd: 0.001 });
try {
  await agent.call("${SCRIPT_EXAMPLE_SLUG}", ${json});
} catch (e) {
  if (e instanceof SpendingLimitError) console.log("over your cap:", e.limit, e.priceUsd); // nothing was sent
  else console.log(e.status, e.message, "paid:", e.paid);
}`,
    "budget-node": `import { Agent402 } from "agent402-client";

const job = new Agent402({ ${jsBase}creditsKey: process.env.AGENT402_CREDITS_KEY, maxTotalUsd: 2 });
const calls = ["DELETE FROM users", "SELECT 1", "DROP TABLE users"]
  .map((sql) => ({ slug: "${SCRIPT_EXAMPLE_SLUG}", params: { sql } }));

const plan = await job.estimate(calls); // nothing is run or paid
console.log("would cost", plan.totalUsd);
for (const { slug, params } of plan.withinTotal ? calls : []) {
  const { result, spend } = await job.callWithSpend(slug, params);
  console.log(result.verdict, "spent so far:", spend.totalUsd);
}`,
    "crawl-node": `import { Agent402 } from "agent402-client";

const job = new Agent402({ ${jsBase}creditsKey: process.env.AGENT402_CREDITS_KEY, maxTotalUsd: 0.2 });
const url = "https://example.com";
let cursor, pages = [];
do {
  const r = await job.call("site-crawl", { url, limit: 20, ...(cursor && { cursor }) });
  pages.push(...r.pages);
  cursor = r.cursor; // there while pages are left
} while (cursor);
console.log(pages.length, "pages");`,
  };
}

const priceOf = (catalog, slug) => Object.values(catalog || {}).find((d) => d && d.slug === slug)?.price || null;

export function scriptPage(baseUrl, catalog = null) {
  const canonical = `${baseUrl}${SCRIPT_PAGE_PATH}`;
  const title = "Call a paid tool from a script: curl, Python, Node";
  const description = "Copy-paste examples for a plain script: a paid tool with a credits key or a wallet over x402, what each error looks like, and a budget for one job.";
  const s = scriptSnippets(baseUrl);
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Docs", "/docs"], ["Scripts", SCRIPT_PAGE_PATH]]);
  const on = creditsSalesEnabled();
  const price = priceOf(catalog, SCRIPT_EXAMPLE_SLUG);
  const has = (slug) => Boolean(priceOf(catalog, slug));
  // A snippet spans the column, as the error table does; at the prose measure it
  // stopped 300px short of the table beside it and wrapped lines it had room for.
  const block = (id, label) => `<div data-snippet="${id}">${codeBlock(s[id], { label, wrap: true, style: "margin:0 0 var(--sp-5)" })}</div>`;
  const toolLine = `The examples call ${link(`/tools/${SCRIPT_EXAMPLE_SLUG}`, code(SCRIPT_EXAMPLE_SLUG))}${price ? ` (${esc(price)} a call)` : ""}. Every paid tool is called the same way; ${link("/api/pricing", "/api/pricing")} lists them.`;

  const error = (what, status, body, money) => row([td(`<strong style="color:var(--ink);font-weight:600;">${what}</strong>`), td(code(status)), td(body), td(money)]);
  const errors = table(["what happened", "answer", "what it carries", "your money"], [
    error("No balance", "402", `${code('reason: "insufficient"')}, with ${code("balanceUsd")} and ${code("priceUsd")}`, "Nothing is debited."),
    error("Over a limit set on the key", "402", `${code("over_call_limit")} or ${code("over_daily_limit")}, with ${code("limitUsd")}`, "Nothing is debited."),
    error("A topic the key may not buy", "402", `${code("category_blocked")}, with ${code("category")}`, "Nothing is debited."),
    error("Above the key's \"Ask me above\" amount", "402", `${code("approval_required")}, with ${code("approvalId")}, ${code("expiresAt")} and ${code("retryAfterSeconds")}: send the same call again within 10 minutes of the holder approving it`, "Nothing is debited."),
    error("The holder declined the call", "402", `${code("approval_denied")}: send it again only if the holder asks for it`, "Nothing is debited."),
    error("The holder cannot be asked right now", "402", `${code("approval_unavailable")}: send the call again later`, "Nothing is debited."),
    error("Over your own cap", "no request", `${code("SpendingLimitError")} from the SDK, with ${code("limit")} and ${code("priceUsd")}`, "Nothing is signed or sent."),
    error("Payment refused", "402", `${code("reason")} and ${code("retry")}, which says what helps`, `${link("/x402-test", "Payment check")} explains each reason.`),
    error("Wrong input", "400", `${code("expected")}, ${code("required")} and ${code("howToCall")}, a request that works`, "Not charged on x402 and credits."),
    error("The tool failed", "502, 503 or 504", `${code("error")} and ${code("errorCode")}`, `Not charged on x402 and credits. ${SETTLE_FIRST_SENTENCE}`),
  ].join(""), "sc-scroll");

  const body = `
<div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) 0;">
  ${crumbs.nav}
  <h1 class="ml-h1-display">Call a paid tool from a script</h1>
  ${p(toolLine)}
  ${p(`${link("#credits", "Credits key")} &middot; ${link("#wallet", "Wallet")} &middot; ${link("#errors", "Errors")} &middot; ${link("#budget", "Budget")} &middot; ${link("#many", "Many calls")}`)}
</div>

${section("credits", `
  ${h2("With a credits key")}
  ${p(on
    ? `Buy a key by card at ${link("/credits", "/credits")} and send it as ${code("Authorization: Bearer a402_YOUR_KEY")}. This is the way to pay with no x402 client and nothing to sign: plain curl, one header. ${CREDITS_BUYER_SENTENCE}`
    : `New credits are not on sale; a key already issued keeps working. Send it as ${code("Authorization: Bearer a402_YOUR_KEY")}. With no key, ${link("#wallet", "pay from a wallet")}.`)}
  ${block("credits-curl", "curl")}
  ${block("credits-python", "Python")}
  ${block("credits-node", "Node")}
  ${p(`Each call takes its price only on ${SUCCESS_ANSWER}, and ${code("X-Credits-Balance")} says what is left. Tools tied to a wallet (memory, usage) and those that buy from an outside seller take a wallet.`)}
`)}

${section("wallet", `
  ${h2("With a wallet, over x402")}
  ${p(`${code("AGENT_KEY")} is the private key of a wallet that holds a little USDC on Base. Use a new one, never your main wallet: ${link("/start#fund", "make and fund one")}. The examples use it to sign on your machine.`)}
  ${h3("The two requests, in curl")}
  ${p(`curl cannot sign, so this small script does:`)}
  ${on ? p(`To pay from curl alone, use ${link("#credits", "a credits key")}.`) : ""}
  ${block("wallet-sign", "sign.mjs")}
  ${block("wallet-curl", "curl")}
  ${h3("Or let a package do both")}
  ${block("wallet-python", "Python")}
  ${block("wallet-node", "Node")}
  ${p(`Other chains, MPP and the free tools: ${link("/how-to-pay", "how to pay")}.`)}
`)}

${section("errors", `
  ${h2("When a call fails")}
  ${errors}
  ${block("errors-node", "Node")}
`)}

${section("budget", `
  ${h2("A budget for one job")}
  ${p(`Make one client per job. ${code("maxTotalUsd")} stops it at that total, ${code("estimate")} prices a list first, and ${code("callWithSpend")} returns the running total.`)}
  ${block("budget-node", "Node")}
  ${p(`In an MCP app, ${code("AGENT402_BUDGET")} caps a session of ${link("/docs/MCP-Connector", "agent402-mcp")}. ${on ? `A credits key can also hold a limit per call and per day, set on ${link(ACCOUNT_PATH, "its balance page")}.` : ""}`)}
`)}

${section("many", `
  ${h2("Many calls, and long ones")}
  ${p(`Call a tool once per URL; each call is paid on its own, so one that fails costs the others nothing. ${has("site-crawl") ? `${link("/tools/site-crawl", "site-crawl")} reads up to 20 pages a call and returns a ${code("cursor")} while pages are left:` : ""}`)}
  ${has("site-crawl") ? block("crawl-node", "Node") : ""}
  ${p(`Some tools take a list in one call, priced per item: ${["weather-risk-brief", "filings-brief"].filter(has).map((t) => link(`/tools/${t}`, t)).join(" and ") || link("/tools", "browse the tools")}. A ${link("/skills", "skill pack")} runs several tools for one payment.`)}
  ${p(`A tool that takes minutes runs as a job: send ${code("Prefer: respond-async")}, get a link, and poll it free. The SDK does this for you. More: ${link("/docs/Async-Jobs", "long calls as jobs")} and ${link("/docs/Buying-at-Volume", "buying at volume")}.`)}
`)}
<div style="height:64px;"></div>
${ledgerFooterCompact()}`;

  return ledgerShell({
    title, description, canonical, baseUrl, activePath: "/docs", jsonLd: [crumbs.ld], body, alternates: markdownAlternate(baseUrl, SCRIPT_PAGE_PATH),
    extraCss: ".sc-scroll{overflow-x:auto;max-width:100%;margin:0 0 var(--sp-5)}.sc-scroll table{min-width:720px}main [id]{scroll-margin-top:90px}",
  });
}

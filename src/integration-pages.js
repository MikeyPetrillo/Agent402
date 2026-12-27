// /integrations/<slug> - one page per published package: the framework
// adapters in adapters/, plus the MCP server (mcp/), the buyer SDK (client/),
// the tollbooth (tollbooth/) and the OpenClaw provider (openclaw/).
//
// Every install line and code sample below is taken from that package's own
// README and matches the exports in its index.js; if a package's API moves,
// update the entry here in the same change. Tool links are resolved against
// the live catalog at render time, so a retired slug drops off the page
// instead of linking to a 404.
import { LEGAL_ENTITY_SENTENCE } from "./legal-entity.js";
import { isHostedService } from "./operator-identity.js";
import { getWalletShortHtml } from "./get-a-wallet.js";
import { siteOrgRef } from "./site-org.js";
import { ledgerShell, ledgerFooterCompact, esc, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { repoUrl } from "./repo-link.js";
import { creditsSalesEnabled, creditsPayShort } from "./credits-sales.js";
import { connectorWires } from "./connector-pay.js";
import { stockQuoteEnabled } from "./tools/stock-provider.js";
import { firstFit } from "./seo-meta.js";
import { AWS_MARK_NOTICE } from "./mark-notices.js";
import { AGENT402_MCP_VERSION } from "./mcp-flagship.js";
import { REPORT_GROUND_MODEL } from "./report-synth-model.js";
// The ADK example's Gemini model: the current one our report kits search with
// (Google's own id, no vendor prefix), so the page never names a model the
// upstream has dated for retirement.
const ADK_EXAMPLE_MODEL = REPORT_GROUND_MODEL.replace(/^google\//, "");
import { SUCCESS_ANSWER } from "./chargeable-answer.js";
// Prepaid credits are only presented as a way to pay while packs are sold.
const CREDITS_ON = creditsSalesEnabled();
export const CREDITS_HELD = CREDITS_ON ? "a prepaid credits key" : "a credits key bought earlier";

const X402_FETCH = `import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const payClient = new x402Client();
registerExactEvmScheme(payClient, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, payClient);`;

// The first example on each page reads a company's SEC filings, then its
// reported financials (public-domain SEC data), paid per call from a wallet. The free tier sits directly under it.
export const NO_WALLET_NOTE = "The pure-CPU tools (hash, uuid, base64, markdown, JSON and more) run free with proof-of-work and no wallet:";
const FILINGS_THEN_FACTS = "List Apple's latest 10-K filings, then report its revenue and total assets from the filed financials.";
const perSlugPaid = (fn, helper = "execute") => `// SEC filings, then the filed financials: both paid per call from the wallet
const { tools, ${helper} } = await ${fn}({ slugs: ["edgar-filings", "edgar-company-facts"], freeOnly: false, fetch: payFetch, x402Client: payClient });`;
const META_NO_WALLET = `// the same four tools with no fetch: agent402_call pays pure-CPU tools with proof-of-work
const tools = await agent402Tools();`;

// Shared descriptions of the two adapter shapes, so every page in a family
// says the same true thing.
const PER_SLUG_EXPOSES = [
  "One native tool per catalog slug you pass in `slugs` (a short list gives the model better tool selection).",
  "With no `slugs`, a small default set: `catalog_search`, `catalog_find` and `catalog_call`, plus the flagship tools; `catalog_call` runs any other catalog tool. `fullCatalog: true` lists every catalog tool, and `freeOnly` keeps only the compute-payable ones (the default for `fullCatalog`, and for `slugs` with no way to pay set).",
  "An `execute(name, args)` function that runs a tool call and pays for it underneath.",
  "`baseUrl` points the adapter at a self-hosted Agent402 instance.",
];
const PER_SLUG_PAYMENT = [
  "Free tools: compute-payable tools settle with a sha256 proof-of-work solved in-process. No wallet, no API key.",
  "Paid tools (the flagships, browser, network, memory, live data): with `freeOnly: false` on a `slugs` or `fullCatalog` list, pass `fetch` (an `@x402/fetch` fetch) and `x402Client` (the @x402/core client it wraps) to pay in USDC over x402, and `mppClient` (an mppx client) to pay over MPP. The same 402 carries both offers. Under the spending caps (`maxPerCallUsd`, $5 by default) each payment is held to the amount signed, and a 402 with no signer for it is refused before any payment is sent.",
  "Prices come from the live catalog at /api/pricing and are quoted in every 402 before anything is signed.",
];
const META_EXPOSES = [
  "`agent402_find`: a task description in, the best-matching tools out (slug, route, price, input schema, a ready example).",
  "`agent402_route`: ranks tools across every indexed x402 seller; `include: \"external\"` leaves this server out.",
  "`agent402_call`: calls a tool by slug and pays for it.",
  "`agent402_about`: the service manifest (payment options, capability map, MCP connector).",
  "`agent402ToolSpecs()` returns the same four as framework-agnostic specs (name, description, JSON Schema, execute) with no framework dependency.",
];
const META_PAYMENT = [
  "Pure-CPU tools: `agent402_call` fetches a proof-of-work challenge and solves it in-process, so no wallet is needed.",
  "Paid tools: pass `fetch`, an `@x402/fetch` fetch, and `x402Client`, the @x402/core client it wraps, to pay in USDC over x402 on whichever chain your wallet is funded for; pass `mppClient`, an mppx client, to pay over MPP.",
  "Spending caps: `maxPerCallUsd` (default 5) and the opt-in `dailyLimitUsd` apply to every paid call. Under a cap the adapter pays itself: an x402 offer through `x402Client` and an MPP charge through `mppClient` (an mppx client), each held to the amount signed; a 402 with no signer for it is refused before any payment is sent. `maxPerCallUsd: \"off\"` (or 0) with no `dailyLimitUsd` turns the caps off.",
  "Unpaid lookups (find, route, about) use `fetchImpl` and pay nothing.",
];

// The adapters' own parameter lists, by shape: per-slug adapters destructure
// { baseUrl, slugs, freeOnly, fetch } and return { tools, execute, client };
// meta-tool adapters destructure { baseUrl, fetch, fetchImpl, maxPerCallUsd,
// dailyLimitUsd, x402Client } and return the
// four meta tools. Rendered as the Configuration section of each adapter's
// /integrations page (the one page per framework; /docs/adapters/<slug>
// redirects there), and scripts/test-doc-snippets.js checks the examples
// against the adapters' exports.
export const ADAPTER_CONFIG = {
  "per-slug": [
    { option: "slugs", type: "string[]", desc: "Load only these tools (a short list gives the model better tool selection).", example: `agent402Tools({ slugs: ["hash", "markdown-to-html"] })` },
    { option: "freeOnly", type: "boolean", desc: "Keep only compute-payable tools, paid with proof-of-work. Left out: true with no credits key or wallet set, and for fullCatalog; a slugs list with a way to pay keeps the paid tools it names.", example: `agent402Tools({ slugs: ["extract", "hash"], freeOnly: false, fetch: payFetch, x402Client: payClient })` },
    { option: "fetch", type: "typeof fetch", desc: "An @x402/fetch fetch that pays paid tools over x402, passed with x402Client.", example: `agent402Tools({ freeOnly: false, fetch: payFetch, x402Client: payClient })` },
    { option: "x402Client", type: "x402Client", desc: "The @x402/core client the fetch wraps, so the spending caps hold to what it signs. While a cap is set, an x402 offer without it is refused before any payment is sent.", example: `agent402Tools({ freeOnly: false, fetch: payFetch, x402Client: payClient })` },
    { option: "mppClient", type: "Mppx", desc: "An mppx client (or any signer with createCredential) that pays MPP charges under the spending caps. While a cap is set, an MPP offer without it is refused before any payment is sent.", example: `agent402Tools({ freeOnly: false, mppClient })` },
    { option: "baseUrl", type: "string", desc: "Point to a self-hosted Agent402 instance.", example: `agent402Tools({ baseUrl: "https://my-agent402.example.com" })` },
  ],
  worker: [
    { option: "walletKey", type: "string", desc: "A hex spending key that pays paid tools over x402 (needs @x402/fetch, @x402/evm and viem).", example: `agent402Worker({ walletKey: process.env.AGENT402_WALLET_KEY })` },
    { option: "mppClient", type: "Mppx", desc: "An mppx client (or any signer with createCredential) that pays MPP charges while a ceiling is set (the $5 per-call default included), each priced from its challenge before the signer runs; with every ceiling turned off and a wallet set, calls are paid through the x402 wallet alone.", example: `agent402Worker({ mppClient })` },
    { option: "maxPerCallUsd", type: "number | \"off\"", desc: "Refuse any single payment above this, checked on the payment that is signed (default 5).", example: `agent402Worker({ maxPerCallUsd: 0.05 })` },
    { option: "dailyLimitUsd", type: "number", desc: "Refuse once the worker's rolling 24-hour paid spend would pass this (opt-in).", example: `agent402Worker({ dailyLimitUsd: 1 })` },
    { option: "slugs", type: "string[]", desc: "Catalog tools to expose as their own functions (default: the flagship tools; [] for none).", example: `agent402Worker({ slugs: ["weather-current", "render"] })` },
    { option: "baseUrl", type: "string", desc: "Point to a self-hosted Agent402 instance.", example: `agent402Worker({ baseUrl: "https://my-agent402.example.com" })` },
  ],
  meta: [
    { option: "fetch", type: "typeof fetch", desc: "An @x402/fetch fetch that agent402_call uses for paid tools over x402, passed with x402Client.", example: `agent402Tools({ fetch: payFetch, x402Client: payClient })` },
    { option: "x402Client", type: "x402Client", desc: "The @x402/core client, so the spending caps hold to what it signs. While a cap is set, an x402 offer without it is refused before any payment is sent.", example: `agent402Tools({ fetch: payFetch, x402Client: payClient })` },
    { option: "mppClient", type: "Mppx", desc: "An mppx client (or any signer with createCredential): an MPP charge is checked against what the caps leave before it signs. While a cap is set, an MPP offer without it is refused before any payment is sent.", example: `agent402Tools({ mppClient, dailyLimitUsd: 2 })` },
    { option: "maxPerCallUsd", type: "number | \"off\"", desc: "Refuse a paid call once what it pays would pass this, checked on the amount x402Client or mppClient signs (default 5; 0 or \"off\" turns it off).", example: `agent402Tools({ fetch: payFetch, x402Client: payClient, maxPerCallUsd: 0.05 })` },
    { option: "dailyLimitUsd", type: "number", desc: "Refuse once the rolling 24-hour paid total would pass this (opt-in).", example: `agent402Tools({ fetch: payFetch, x402Client: payClient, dailyLimitUsd: 1 })` },
    { option: "fetchImpl", type: "typeof fetch", desc: "The plain fetch used for the unpaid lookups (find, route, about) and proof-of-work calls. Defaults to the global fetch.", example: `agent402Tools({ fetchImpl: globalThis.fetch })` },
    { option: "baseUrl", type: "string", desc: "Point to a self-hosted Agent402 instance.", example: `agent402Tools({ baseUrl: "https://my-agent402.example.com" })` },
  ],
};

// One page's parameter list, its examples under the function that page's package
// is documented by (`fn`, where it is not agent402Tools).
export const adapterConfig = (i) => (ADAPTER_CONFIG[i.shape] || []).map((o) => (i.fn ? { ...o, example: o.example.replace("agent402Tools(", `${i.fn}(`) } : o));

export const INTEGRATIONS = [
  {
    slug: "openai",
    markOwner: "OpenAI",
    meta: "Agent402 tools as OpenAI function-calling definitions for chat.completions and the Responses API. Free tier by proof-of-work; paid tools over x402 or MPP.",
    name: "OpenAI function calling",
    short: "OpenAI",
    pkg: "agent402-function-calling",
    formerly: "agent402-openai-tools",
    dir: "adapters/openai-tools",
    docsSlug: "openai",
    shape: "per-slug",
    fn: "agent402Toolkit",
    worksWith: ["OpenAI chat.completions", "OpenAI Responses API"],
    what: "Turns Agent402 tools into OpenAI function-calling definitions. The returned `tools` array is the same JSON used by chat.completions and the Responses API, and `execute` runs whatever tool call the model returns.",
    install: "npm install openai agent402-function-calling @x402/fetch @x402/core @x402/evm viem",
    example: `import OpenAI from "openai";
import { agent402Toolkit } from "agent402-function-calling";
${X402_FETCH}

const openai = new OpenAI();
${perSlugPaid("agent402Toolkit", "toolMessages")}

const messages = [{ role: "user", content: "${FILINGS_THEN_FACTS}" }];
for (let turn = 0; turn < 4; turn++) {
  const res = await openai.chat.completions.create({ model: "gpt-6-luna", messages, tools });
  const msg = res.choices[0].message;
  messages.push(msg);
  if (!msg.tool_calls?.length) { console.log(msg.content); break; }
  // runs every function call; a failed one (an empty wallet, a refused input) is that call's tool message
  messages.push(...(await toolMessages(msg)));
}`,
    noWalletExample: `// free tier: every tool listed here is compute-payable (proof-of-work, no wallet)
const { tools, execute } = await agent402Toolkit({ slugs: ["hash", "markdown-to-html", "text-stats", "uuid"] });`,
    exposes: PER_SLUG_EXPOSES,
    payment: PER_SLUG_PAYMENT,
    tools: ["extract", "hash", "render", "screenshot", "search", "answer"],
    guides: ["x402-in-5-minutes", "agent-hosts"],
  },
  {
    slug: "anthropic",
    markOwner: "Anthropic, PBC",
    meta: "Agent402 tools as Anthropic Messages API tool definitions with an execute helper. Free tier by proof-of-work; paid tools over x402 or MPP.",
    name: "Anthropic tool use",
    short: "Anthropic",
    pkg: "agent402-messages-tools",
    formerly: "agent402-anthropic-tools",
    dir: "adapters/anthropic-tools",
    docsSlug: "anthropic",
    shape: "per-slug",
    worksWith: ["Anthropic Messages API", "Any Claude model with tool use"],
    what: "Turns Agent402 tools into Anthropic Messages API tool definitions (`input_schema` format) for server-side agents and custom tool loops. For Claude clients that speak MCP, the hosted connector at /mcp is the shorter path; this package is for direct Messages API integrations.",
    install: "npm install @anthropic-ai/sdk agent402-messages-tools @x402/fetch @x402/core @x402/evm viem",
    example: `import Anthropic from "@anthropic-ai/sdk";
import { agent402Tools } from "agent402-messages-tools";
${X402_FETCH}

const client = new Anthropic();
${perSlugPaid("agent402Tools", "toolResults")}

const messages = [{ role: "user", content: "${FILINGS_THEN_FACTS}" }];
for (let turn = 0; turn < 4; turn++) {
  const res = await client.messages.create({ model: "claude-opus-5-5", max_tokens: 1024, tools, messages });
  messages.push({ role: "assistant", content: res.content });
  // runs every tool_use block; a failed one (an empty wallet, a refused input) is a tool_result with is_error
  const results = await toolResults(res);
  if (!results.length) { console.log(res.content.find((b) => b.type === "text")?.text); break; }
  messages.push({ role: "user", content: results });
}`,
    noWalletExample: `// free tier: every tool listed here is compute-payable (proof-of-work, no wallet)
const { tools, execute } = await agent402Tools({ slugs: ["hash", "markdown-to-html", "text-stats", "uuid"] });`,
    exposes: PER_SLUG_EXPOSES,
    payment: PER_SLUG_PAYMENT,
    tools: ["extract", "hash", "render", "screenshot", "whois", "search"],
    guides: ["agent-hosts", "x402-in-5-minutes"],
    // Site pages for the same readers, listed under Links (path, label).
    pages: [["/sec-filings-and-crypto-stats-for-claude", "SEC filings and crypto statistics in Claude"]],
  },
  {
    slug: "ai-sdk",
    markOwner: "Vercel, Inc.",
    meta: "Four meta tools that give a Vercel AI SDK agent the whole Agent402 catalog: find, route, call, about. Proof-of-work free tier; paid tools over x402 or MPP.",
    name: "Vercel AI SDK",
    short: "Vercel AI SDK",
    pkg: "agent402-stream-tools",
    formerly: "agent402-ai-sdk",
    dir: "adapters/ai-sdk",
    docsSlug: "ai-sdk",
    shape: "meta",
    worksWith: ["generateText", "streamText", "Any AI SDK provider"],
    what: "Gives a Vercel AI SDK agent four meta tools that reach the whole catalog: the model describes a task, `agent402_find` or `agent402_route` picks the tool, and `agent402_call` runs and pays for it. Works with `generateText` and `streamText` on any provider the SDK supports.",
    install: "npm install agent402-stream-tools ai @ai-sdk/openai zod @x402/fetch @x402/core @x402/evm viem",
    example: `import { agent402Tools } from "agent402-stream-tools";
import { generateText, stepCountIs } from "ai";
import { openai } from "@ai-sdk/openai";
${X402_FETCH}

// an object keyed by tool name; agent402_call pays each paid tool through this fetch
const tools = await agent402Tools({ fetch: payFetch, x402Client: payClient });

const { text } = await generateText({
  model: openai("gpt-6.1-terra"),
  tools,
  stopWhen: stepCountIs(6),   // find, filings, financials, then reply
  prompt: "${FILINGS_THEN_FACTS}",
});`,
    noWalletExample: META_NO_WALLET,
    exposes: META_EXPOSES,
    payment: META_PAYMENT,
    tools: ["search", "answer", "extract", "render", "hash", "route-execute"],
    guides: ["smart-order-router", "x402-in-5-minutes"],
  },
  {
    slug: "langchain",
    markOwner: "LangChain, Inc.",
    metaDescription: "LangChain.js and LangGraph tools for Agent402: four meta tools that reach the whole catalog, free tools over proof of work and paid ones over x402 or MPP.",
    meta: "LangChain.js and LangGraph tools for Agent402: four meta tools that reach the whole catalog, with proof-of-work for free tools and x402 or MPP for paid ones.",
    name: "LangChain.js and LangGraph",
    short: "LangChain.js",
    pkg: "agent402-structured-tools",
    formerly: "agent402-langchain",
    dir: "adapters/langchain",
    docsSlug: "langchain",
    shape: "meta",
    worksWith: ["LangChain JS", "LangGraph", "createAgent", "Any tool-calling LangChain model"],
    what: "LangChain.js tool objects for Agent402, ready for any LangChain or LangGraph agent. Four meta tools cover the whole catalog, so the agent's tool budget stays small however many endpoints the catalog holds.",
    install: "npm install agent402-structured-tools langchain @langchain/core @langchain/openai zod @x402/fetch @x402/core @x402/evm viem",
    example: `import { agent402Tools } from "agent402-structured-tools";
import { ChatOpenAI } from "@langchain/openai";
import { createAgent } from "langchain";

${X402_FETCH}

// an array of four tools; agent402_call pays each paid tool through this fetch
const tools = await agent402Tools({ fetch: payFetch, x402Client: payClient });
const agent = createAgent({ model: new ChatOpenAI({ model: "gpt-6-luna" }), tools });

const result = await agent.invoke({
  messages: [{ role: "user", content: "${FILINGS_THEN_FACTS}" }],
});`,
    noWalletExample: META_NO_WALLET,
    exposes: META_EXPOSES,
    payment: META_PAYMENT,
    tools: ["search", "answer", "extract", "hash", "route-execute"],
    guides: ["smart-order-router", "agent-hosts"],
  },
  {
    slug: "langchain-python",
    markOwner: "LangChain, Inc. or CrewAI",
    meta: "Agent402 for Python LangChain and CrewAI agents: a toolkit with four meta tools, free pure-CPU tools by proof-of-work, paid tools through a signed fetch.",
    name: "LangChain and CrewAI (Python)",
    short: "LangChain (Python)",
    pkg: "agent402-structured-tools",
    formerly: "agent402-langchain",
    registry: "pypi",
    dir: "adapters/langchain-py",
    what: "The Python adapter: an `Agent402Toolkit` that hands LangChain and CrewAI agents the same four meta tools the JavaScript adapters expose. Pure-CPU tools are free through the built-in proof-of-work; live-data tools settle in USDC through a signing callable you pass in.",
    install: `pip install "agent402-structured-tools[langchain]"`,
    lang: "python",
    example: `from agent402_structured_tools import Agent402Toolkit

toolkit = Agent402Toolkit(base_url="https://agent402.tools")
tools = toolkit.get_tools()   # four meta-tools your agent can call`,
    walletExample: `# x402_fetch: a callable with the requests-style signature
# (method, url, **kwargs) -> requests.Response that signs the USDC payment
# x402_client: the x402 client x402_fetch signs with, so the caps hold to what
# it signs; with a cap set, a paid call without it is refused
toolkit = Agent402Toolkit(base_url="https://agent402.tools", x402_fetch=my_signed_fetch,
                          x402_client=my_x402_client, max_per_call_usd=0.05)`,
    exposes: [
      "`agent402_find`: resolve a task description to the best tool (slug, price, schema, example).",
      "`agent402_route`: the cross-seller x402 router across the indexed ecosystem.",
      "`agent402_call`: call a tool by slug and pay for it.",
      "`agent402_about`: the service manifest.",
      "`agent402_tool_specs()` returns the four as plain dicts (name, description, JSON Schema, execute) with no langchain-core dependency.",
    ],
    payment: [
      "Pure-CPU tools (hashing, encoding, QR, markdown, JSON) settle with proof-of-work: no wallet, no API key.",
      `Paid tools need one of two things: \`credits_key\`, ${CREDITS_HELD} (\`a402_...\`) that needs no wallet, or \`x402_fetch\` to pay from a wallet. With neither, calling one raises an error naming what is missing, and the free tier keeps working.`,
      "`max_per_call_usd` (default 5) and the opt-in `daily_limit_usd` apply to every paid call. Passing `x402_client` (the x402 client `x402_fetch` signs with) holds them to the amount signed; without it they hold to the amount the call's 402 quotes, checked before `x402_fetch` runs. `max_per_call_usd=0` with no `daily_limit_usd` turns the caps off.",
    ],
    tools: ["hash", "search", "stock-quote", "extract", "uuid"],
    guides: ["x402-in-5-minutes", "smart-order-router"],
  },
  {
    slug: "llamaindex",
    markOwner: "LlamaIndex, Inc.",
    meta: "Agent402 tools as LlamaIndex TS FunctionTools built from the catalog's JSON Schema. Free tier by proof-of-work; paid tools over x402 or MPP.",
    name: "LlamaIndex TS",
    short: "LlamaIndex",
    pkg: "agent402-function-tools",
    formerly: "agent402-llamaindex",
    dir: "adapters/llamaindex",
    docsSlug: "llamaindex",
    shape: "per-slug",
    worksWith: ["LlamaIndex TS", "@llamaindex/workflow agent()", "FunctionTool"],
    what: "Returns a `FunctionTool[]` array for any LlamaIndex TS agent or workflow, built from the catalog's raw JSON Schema, so there is no Zod or hand-written schema to maintain.",
    install: "npm install llamaindex @llamaindex/workflow @llamaindex/openai agent402-function-tools @x402/fetch @x402/core @x402/evm viem",
    example: `import { agent } from "@llamaindex/workflow";
import { openai } from "@llamaindex/openai";
import { agent402Tools } from "agent402-function-tools";
${X402_FETCH}

// SEC filings, then the filed financials: both paid per call from the wallet
const { tools } = await agent402Tools({ slugs: ["edgar-filings", "edgar-company-facts"], freeOnly: false, fetch: payFetch, x402Client: payClient });

const myAgent = agent({ tools, llm: openai({ model: "gpt-6-luna" }) });
const res = await myAgent.run("${FILINGS_THEN_FACTS}");
console.log(res.data.result);`,
    noWalletExample: `// free tier: every tool listed here is compute-payable (proof-of-work, no wallet)
const { tools } = await agent402Tools({ slugs: ["hash", "markdown-to-html", "text-stats", "uuid"] });`,
    exposes: PER_SLUG_EXPOSES,
    payment: PER_SLUG_PAYMENT,
    tools: ["extract", "hash", "render", "screenshot", "markdown-to-html"],
    guides: ["x402-in-5-minutes", "durable-memory-for-agents"],
  },
  {
    slug: "google-adk",
    markOwner: "Google LLC",
    forName: "the Google Agent Development Kit",
    meta: "Agent402 tools for Gemini agents on Google's Agent Development Kit: find, route, call and about, with proof-of-work or x402 and MPP payment underneath.",
    name: "Google Agent Development Kit",
    short: "Google ADK",
    pkg: "agent402-dev-kit-tools",
    formerly: "agent402-google-adk",
    dir: "adapters/google-adk",
    docsSlug: "google-adk",
    shape: "meta",
    worksWith: ["Google Agent Development Kit", "LlmAgent", "Gemini models"],
    what: "ADK `FunctionTool` instances for Gemini agents built on the Agent Development Kit. Both peers are optional: without `@google/adk` and `zod`, `agent402ToolSpecs()` gives the same four tools with no dependencies.",
    install: "npm install agent402-dev-kit-tools @google/adk zod @x402/fetch @x402/core @x402/evm viem",
    example: `import { agent402Tools } from "agent402-dev-kit-tools";
import { LlmAgent } from "@google/adk";

const tools = await agent402Tools();   // free tier: proof-of-work, no wallet

const agent = new LlmAgent({
  name: "x402-agent",
  model: "${ADK_EXAMPLE_MODEL}",
  tools,
  instruction: "Use agent402_find to discover the right tool, then agent402_call to invoke it.",
});`,
    walletExample: `${X402_FETCH}

// agent402_call pays paid tools through this fetch
const tools = await agent402Tools({ fetch: payFetch, x402Client: payClient });`,
    exposes: META_EXPOSES,
    payment: META_PAYMENT,
    tools: ["search", "answer", "hash", "crypto-market-pulse", "route-execute"],
    guides: ["x402-in-5-minutes", "why-many-chains"],
  },
  {
    slug: "openai-agents",
    markOwner: "OpenAI",
    meta: "Agent402 tools for the OpenAI Agents SDK: four meta tools that reach the whole catalog, paid by proof-of-work or over x402 or MPP.",
    name: "OpenAI Agents SDK",
    short: "OpenAI Agents SDK",
    pkg: "agent402-runner-tools",
    formerly: "agent402-openai-agents",
    dir: "adapters/openai-agents",
    docsSlug: "openai-agents",
    shape: "meta",
    worksWith: ["@openai/agents", "Agent", "run()"],
    what: "Tools for agents built with the OpenAI Agents SDK (`@openai/agents`). Pass them to `new Agent({ tools })` and the agent can find, route to and call any tool in the catalog.",
    install: "npm install agent402-runner-tools @openai/agents @x402/fetch @x402/core @x402/evm viem",
    example: `import { agent402Tools } from "agent402-runner-tools";
import { Agent, run } from "@openai/agents";
${X402_FETCH}

// agent402_call pays each paid tool through this fetch
const tools = await agent402Tools({ fetch: payFetch, x402Client: payClient });

const agent = new Agent({
  name: "x402-agent",
  instructions: "Use agent402 to find and call paid web tools when needed.",
  tools,
});
const result = await run(agent, "${FILINGS_THEN_FACTS}");`,
    noWalletExample: META_NO_WALLET,
    exposes: META_EXPOSES,
    payment: META_PAYMENT,
    tools: ["search", "answer", "extract", "hash", "route-execute"],
    guides: ["agent-hosts", "smart-order-router"],
  },
  {
    slug: "strands",
    markOwner: "Amazon.com, Inc. or its affiliates",
    meta: "Agent402 tools as Strands Agents tool instances, including on Amazon Bedrock AgentCore. Free tier by proof-of-work; paid tools over x402.",
    name: "Strands Agents",
    short: "Strands",
    pkg: "agent402-agent-loop-tools",
    formerly: "agent402-strands",
    dir: "adapters/strands",
    docsSlug: "strands",
    shape: "per-slug",
    worksWith: ["@strands-agents/sdk", "Amazon Bedrock AgentCore", "Any Strands-compatible model"],
    what: "Strands `tool({...})` instances for TypeScript agents, including Strands agents running on Amazon Bedrock AgentCore. Pull a curated subset of the catalog into the agent; when it calls a tool, the adapter solves a proof-of-work or signs an x402 payment and returns the structured result.",
    install: "npm install agent402-agent-loop-tools @strands-agents/sdk zod @x402/fetch @x402/core @x402/evm viem",
    lang: "ts",
    example: `import { Agent } from "@strands-agents/sdk";
import { agent402Tools } from "agent402-agent-loop-tools";
${X402_FETCH}

// SEC filings, then the filed financials: both paid per call from the wallet
const { tools } = await agent402Tools({
  slugs: ["edgar-filings", "edgar-company-facts"],
  freeOnly: false,
  fetch: payFetch,
  x402Client: payClient,
});

const agent = new Agent({ tools });
const out = await agent.invoke("${FILINGS_THEN_FACTS}");`,
    noWalletExample: `// free tier: every tool listed here is compute-payable (proof-of-work, no wallet)
const { tools } = await agent402Tools({
  slugs: ["hash", "markdown-to-html", "text-stats", "uuid"],
});`,
    exposes: [
      ...PER_SLUG_EXPOSES,
      "A `client` field with the underlying buyer SDK (`find()`, `call()`, `clearCache()`), and `agent402Execute()` for a standalone executor.",
    ],
    payment: PER_SLUG_PAYMENT,
    tools: ["extract", "hash", "render", "screenshot", "search"],
    guides: ["agent-hosts", "x402-payments-toolkit"],
  },
  {
    slug: "agentkit",
    markOwner: "Coinbase, Inc.",
    meta: "An AgentKit action provider: agents with CDP, Privy, ZeroDev or viem wallets find and call Agent402 tools, paying over x402 in USDC on Base.",
    name: "Coinbase AgentKit",
    short: "AgentKit",
    pkg: "agent402-action-provider",
    formerly: "agent402-agentkit",
    dir: "adapters/agentkit",
    what: "An AgentKit action provider. An agent with a CDP, Privy, ZeroDev or viem-backed wallet gets three actions and pays for paid tools over x402 in USDC on Base, signed by its own wallet provider. The signer is derived the same way AgentKit's own x402 provider derives it (`toSigner()` plus `readContract`).",
    install: "npm install agent402-action-provider @coinbase/agentkit @x402/fetch @x402/evm zod",
    lang: "ts",
    example: `import { AgentKit, CdpEvmWalletProvider } from "@coinbase/agentkit";
import { agent402ActionProvider } from "agent402-action-provider";

const walletProvider = await CdpEvmWalletProvider.configureWithWallet({
  apiKeyId: process.env.CDP_API_KEY_ID,
  apiKeySecret: process.env.CDP_API_KEY_SECRET,
  walletSecret: process.env.CDP_WALLET_SECRET,
  networkId: "base-mainnet",
});

const agentKit = await AgentKit.from({
  walletProvider,
  actionProviders: [await agent402ActionProvider()],
});
// hand agentKit.getActions() to your framework`,
    walletExample: `// spend bounds, checked before any signature
await agent402ActionProvider({
  maxPerCallUsd: 1,          // refuse a paid call above this
  dailyLimitUsd: 5,          // rolling 24-hour ceiling
  payees: ["0x..."],         // refuse a 402 that names any other payTo
});`,
    exposes: [
      "`agent402_find` (free): a task in, the best-matching tools out, with price and whether a wallet is needed.",
      "`agent402_call`: calls a tool by slug; free-tier tools pay with proof-of-work, paid tools pay over x402 from the wallet provider.",
      "`agent402_about` (free): what the service is, how it is paid, live tool counts.",
      "`agent402Actions()` returns the raw action list for hosts that wrap actions themselves.",
    ],
    payment: [
      "x402 in USDC on Base, signed by the AgentKit wallet provider. The key never leaves the provider.",
      "`maxPerCallUsd` (default 5; 0 or \"off\" turns it off), `dailyLimitUsd` and `maxPerHostUsd` (both opt-in) are measured against one client per wallet provider, so a daily ceiling holds across calls.",
      `\`creditsKey\`: ${CREDITS_HELD} (\`a402_...\`) pays paid tools without a wallet.`,
    ],
    tools: ["crypto-price", "search", "answer", "hash", "route-execute"],
    guides: ["pay-with-coinbase-agentic-wallet", "create-agent-wallet"],
  },
  {
    slug: "eliza",
    markOwner: "the elizaOS project",
    forName: "elizaOS",
    meta: `An elizaOS plugin to find and call Agent402 tools, paid in USDC over x402${CREDITS_ON ? " or by prepaid credits" : ""}, inside a per-call spend ceiling and an optional daily one.`,
    name: "elizaOS plugin",
    short: "elizaOS",
    pkg: "agent402-actions-plugin",
    formerly: "elizaos-plugin-agent402",
    dir: "adapters/eliza",
    what: `An elizaOS plugin with three actions and a provider, installed from npm into the agent project and named in the character's \`plugins\` list. The agent can find a tool from a task description and call it, paying in USDC over x402 or with ${CREDITS_HELD}, inside a per-call ceiling ($5 unless you set another) and any daily ceiling you set in the character config.`,
    install: "npm install agent402-actions-plugin",
    lang: "json",
    example: CREDITS_ON ? `{
  "plugins": ["agent402-actions-plugin"],
  "settings": {
    "AGENT402_CREDITS_KEY": "a402_...",
    "AGENT402_MAX_PER_CALL_USD": "1"
  }
}` : `{
  "plugins": ["agent402-actions-plugin"],
  "settings": {
    "AGENT402_WALLET_KEY": "0x...",
    "AGENT402_MAX_PER_CALL_USD": "1"
  }
}`,
    walletExample: CREDITS_ON ? `# pay from a wallet instead of a credits key
bun add @x402/fetch @x402/evm viem
# then set AGENT402_WALLET_KEY (an EVM key holding USDC on Base) in settings` : `# AGENT402_WALLET_KEY is an EVM key holding USDC on Base; it needs these peers
bun add @x402/fetch @x402/evm viem
# a credits key bought earlier still works: set AGENT402_CREDITS_KEY instead`,
    exposes: [
      "`AGENT402_FIND` (free): a task in, matching tools out with price and a ready example input.",
      "`AGENT402_CALL`: runs one tool and returns its complete JSON result in the action text the model reads next.",
      "`AGENT402_ABOUT` (free): what the service is and how it is paid.",
      "An `AGENT402` provider that tells the agent each turn which payment mode is configured. Keys never appear in results or provider text.",
    ],
    payment: [
      `\`AGENT402_CREDITS_KEY\`: ${CREDITS_HELD}; paid tools are debited only on a successful call.`,
      "`AGENT402_WALLET_KEY`: an EVM key paying USDC over x402 (optional peers `@x402/fetch @x402/evm viem`).",
      "Neither set: the proof-of-work free tier still works.",
      "`AGENT402_MAX_PER_CALL_USD` (default 5; 0 or off turns it off) and the opt-in `AGENT402_DAILY_LIMIT_USD` are enforced per runtime before any request is sent; every paid call carries an `Idempotency-Key`.",
    ],
    tools: ["search", "render", "stock-quote", "dns-lookup", "tls-cert"],
    guides: ["agent-hosts", "x402-and-mpp"],
  },
  {
    slug: "virtuals-game",
    markOwner: "Virtuals Protocol",
    forName: "the GAME framework",
    meta: "A GAME worker of Agent402 functions: search, find and call the catalog and flagship tools, free by proof-of-work or in USDC over x402, capped per call.",
    name: "GAME framework",
    short: "GAME",
    pkg: "agent402-worker-functions",
    dir: "adapters/virtuals-game",
    docsSlug: "virtuals-game",
    shape: "worker",
    worksWith: ["@virtuals-protocol/game 0.1.14", "GameAgent", "GameWorker"],
    what: "A `GameWorker` of `GameFunction`s for a GAME agent: four catalog functions (search, find, call, about) and one function per flagship tool the server lists. GAME hands arguments as text; each is read into the type the tool's schema names, and a value that does not read fails before any call.",
    install: "npm install agent402-worker-functions @virtuals-protocol/game@0.1.14",
    example: `import { GameAgent } from "@virtuals-protocol/game";
import { agent402Worker } from "agent402-worker-functions";

const worker = await agent402Worker();
const agent = new GameAgent(process.env.GAME_API_KEY, {
  name: "Researcher",
  goal: "Answer questions with live web data",
  description: "Finds and runs Agent402 tools",
  workers: [worker],
});
await agent.init();
await agent.step({ verbose: true });`,
    walletExample: `// a fresh spending key made for this agent alone, holding a small USDC balance on Base
// (npm install @x402/fetch @x402/evm viem)
const worker = await agent402Worker({
  walletKey: process.env.AGENT402_WALLET_KEY,
  maxPerCallUsd: 0.05,   // refuse any single payment above this
  dailyLimitUsd: 1,      // rolling 24-hour ceiling
});`,
    noWalletExample: `// no key: find, search and about are free, and agent402_call pays pure-CPU tools with proof-of-work
const worker = await agent402Worker({ slugs: [] });`,
    exposes: [
      "`agent402_search` (free): catalog tools whose text contains every query word; a capped list says so in fields.",
      "`agent402_find` (free): a task in, the best-matching tools out, with price, input schema and a ready example.",
      "`agent402_call`: runs a tool by slug; free-tier tools pay with proof-of-work, paid tools pay over x402.",
      "`agent402_about` (free): what the service is, live tool counts and this worker's spend.",
      "One function per flagship tool the server lists; `agent402FunctionSpecs()` returns every function as a plain object with no framework dependency.",
    ],
    payment: [
      "Free tier: compute-payable tools settle with a sha256 proof-of-work solved in-process. No wallet, no API key.",
      "Paid tools: `walletKey` (a hex spending key; peers `@x402/fetch @x402/evm viem`) or your own `payFetch` and `x402Client` pay in USDC over x402.",
      "`maxPerCallUsd` (default 5; 0 or \"off\" turns it off) is checked on the payment that is signed; `dailyLimitUsd` and `maxPerHostUsd` are opt-in and count every call the worker makes.",
      `\`creditsKey\`: ${CREDITS_HELD} (\`a402_...\`) pays paid tools on Agent402's own services without a wallet.`,
    ],
    tools: ["weather-current", "render", "pdf-to-markdown", "hash", "dns-lookup"],
    guides: ["agent-hosts", "create-agent-wallet"],
  },
  {
    slug: "virtuals-game-python",
    markOwner: "Virtuals Protocol",
    forName: "the GAME Python SDK",
    meta: "Agent402 functions for the GAME Python SDK: a WorkerConfig with catalog and flagship functions, free by proof-of-work or paid through your x402 fetch.",
    name: "GAME framework (Python)",
    short: "GAME (Python)",
    pkg: "agent402-worker-functions",
    registry: "pypi",
    dir: "adapters/virtuals-game-py",
    what: "The Python package: a `WorkerConfig` whose action space holds game_sdk `Function`s for the four catalog functions (search, find, call, about) and the flagship tools. Pure-CPU tools are free through the built-in proof-of-work; paid tools take a credits key, or USDC through a signing callable you pass in.",
    install: `pip install "agent402-worker-functions[game]"`,
    lang: "python",
    example: `import os
from game_sdk.game.agent import Agent
from agent402_worker_functions import agent402_worker_config

worker = agent402_worker_config()
agent = Agent(
    api_key=os.environ["GAME_API_KEY"],
    name="Researcher",
    agent_goal="Answer questions with live web data",
    agent_description="Finds and runs Agent402 tools",
    get_agent_state_fn=lambda result, state: {},
    workers=[worker],
)
agent.compile()
agent.step()`,
    walletExample: `# x402_fetch: a callable with the requests-style signature
# (method, url, **kwargs) -> requests.Response that signs the USDC payment
# from a fresh spending key holding a small balance
# x402_client: the x402 client x402_fetch signs with, so the ceilings hold to
# what it signs; with a ceiling set, a paid call without it is refused
worker = agent402_worker_config(x402_fetch=my_signed_fetch, x402_client=my_x402_client,
                                max_per_call_usd=0.05, daily_limit_usd=1)`,
    exposes: [
      "`agent402_search`, `agent402_find` and `agent402_about` (free), and `agent402_call` (pays per tool).",
      "One function per flagship tool the server lists, its input fields as arguments.",
      "`agent402_function_specs()` returns every function as a plain dict with no game-sdk dependency.",
    ],
    payment: [
      "Pure-CPU tools settle with proof-of-work: no wallet, no API key.",
      `Paid tools need one of two things: \`credits_key\`, ${CREDITS_HELD} (\`a402_...\`) that needs no wallet, or \`x402_fetch\` to pay from a wallet. With neither, a call to one fails with \`payment_required\` before any payment is made, and the free tier keeps working.`,
      "`max_per_call_usd` (default 5) and the opt-in `daily_limit_usd` apply to every paid call. Passing `x402_client` (the x402 client `x402_fetch` signs with) holds them to the amount signed; without it they hold to the amount the call's 402 quotes, checked before `x402_fetch` runs. `max_per_call_usd=0` with no `daily_limit_usd` turns the ceilings off.",
    ],
    tools: ["weather-current", "render", "hash", "uuid", "dns-lookup"],
    guides: ["agent-hosts", "x402-and-mpp"],
  },
  {
    slug: "mcp",
    meta: `agent402-mcp: an MCP server for Claude, Grok Build and any MCP client, paying for tools with a wallet${CREDITS_ON ? ", a prepaid credits key" : ""} or proof-of-work.`,
    name: "MCP server",
    short: "MCP",
    pkg: "agent402-mcp",
    dir: "mcp",
    what: "An MCP server for any MCP client (Claude Desktop, Claude Code, Grok Build (formerly Cursor) and others). Flagship tools are listed as first-class MCP tools and the rest of the catalog is reachable through `catalog.search`, `catalog.find` and `catalog.call`, with skill packs surfaced as MCP prompts. The hosted connector at /mcp needs no install at all.",
    install: `npx -y agent402-mcp@${AGENT402_MCP_VERSION}`,
    lang: "json",
    example: `{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT_KEY": "0xYOUR_EVM_PRIVATE_KEY" }
    }
  }
}`,
    windowsExample: `{
  "mcpServers": {
    "agent402": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT_KEY": "0xYOUR_EVM_PRIVATE_KEY" }
    }
  }
}`,
    walletExample: `# Paste this prompt into Claude Code to install and check the connector:
# "Add the agent402 MCP server with claude mcp add --transport http -s user agent402 https://agent402.tools/mcp, then call server.describe and tell me what it returns."

# Claude Code, hosted connector (no install; proof-of-work tools)
claude mcp add --transport http -s user agent402 https://agent402.tools/mcp

# Claude Code, local server paying from a wallet
# Use a new wallet holding only a few dollars of USDC. Never your main wallet.
# setup asks for the key once (hidden) and stores it in the OS keychain
npx -y agent402-mcp@${AGENT402_MCP_VERSION} setup
claude mcp add agent402 -s user -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}

# no stored key: the local server still runs the pure-CPU tools by proof-of-work`,
    exposes: [
      "Flagship tools under dotted names: `pdf.markdown`, `macro.series`, `weather.current`, `browser.render`, " + (stockQuoteEnabled() ? "`market.quote`, " : "") + "`audio.transcribe`, `memory.read`, `memory.write`.",
      "`catalog.search` / `catalog.find` + `catalog.call` for the rest of the catalog, keeping the context window small.",
      "`payment.info` and `server.describe` for orientation and spend caps; `sellers.list` for the live seller leaderboards, listed when a wallet or credits key is set.",
      "Skill packs as MCP prompts (`prompts/list`, `prompts/get`).",
    ],
    payment: [
      "`AGENT_KEY` (EVM) or `SOLANA_AGENT_KEY`: the server signs an x402 payment on a chain the tool accepts and retries.",
      `\`AGENT402_CREDITS_KEY\`: ${CREDITS_HELD}, sent as \`Authorization: Bearer a402_...\`; the list price is debited only on ${SUCCESS_ANSWER}.`,
      "Neither: the pure-CPU tools pay with proof-of-work (about 0.2 s of CPU).",
      "`AGENT402_MAX_PER_CALL` is on by default ($5 per call, `0` or `off` disables it) and `AGENT402_BUDGET` is an opt-in session cap; both are enforced on the payment that is signed." + (connectorWires().names.length ? ` The hosted /mcp connector is also payable in the call over ${connectorWires().phrase}, from an MCP client that speaks it.` : ""),
    ],
    tools: ["search", "answer", "search-news", "render", "stock-quote", "transcribe"],
    guides: ["agent-hosts", "x402-and-mpp", "buying-at-volume"],
    learn: ["mcp-payments", "mpp"],
  },
  {
    slug: "client",
    meta: `agent402-client: find a tool for a task and call it with payment handled, by proof-of-work, x402 or MPP${CREDITS_ON ? " or prepaid credits" : ""}, with spend caps.`,
    name: "Buyer SDK",
    short: "agent402-client",
    pkg: "agent402-client",
    dir: "client",
    what: "A small buyer-side client: resolve a task to a tool with `find()`, then `call()` it with payment handled. Results are cached, spend is capped before anything is sent, and every send carries an `Idempotency-Key` that is stable per client and operation. Zero dependencies for the free tier.",
    install: "npm install agent402-client @x402/fetch @x402/core @x402/evm viem",
    example: `import { Agent402 } from "agent402-client";
${X402_FETCH}

const a = new Agent402({ fetch: payFetch, x402Client: payClient });   // https://agent402.tools, paying from the wallet

// SEC filings, then the filed financials: each call paid on its own
const filings = await a.call("edgar-filings", { ticker: "AAPL", form: "10-K", limit: 5 });
const facts = await a.call("edgar-company-facts", { ticker: "AAPL", tags: "RevenueFromContractWithCustomerExcludingAssessedTax,Assets" });
console.log(filings, facts);

const matches = await a.find("extract the article from a url");
// [{ slug: "extract", route, price, inputSchema, example, ... }]`,
    noWalletExample: `const free = new Agent402();   // no fetch: pure-CPU tools pay with proof-of-work
const out = await free.call("hash", { text: "hello world", algo: "sha256" });
console.log(out.hex);`,
    walletExample: `// pay over MPP instead: npm install mppx
import { Mppx, evm, tempo } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_KEY);
// The evm method signs for the tokens you list: USDC on Base and on Celo.
const mppClient = Mppx.create({ methods: [tempo.charge({ account }), evm.charge({ account, currencies: [evm.assets.base.USDC, evm.assets.celo.USDC] })], polyfill: false });

// The client prices each MPP charge and checks it against the caps before mppClient signs.
const a = new Agent402({ mppClient, maxPerCallUsd: 0.05 });
const verdict = await a.call("sql-guard", { sql: "UPDATE users SET plan = 'pro' WHERE id = 42" });`,
    exposes: [
      "`find(task)`: the best-matching tools with route, price, input schema and example.",
      "`call(slug, params)`: runs the tool and returns its JSON, paying as needed.",
      "`maxPerCallUsd`, `dailyLimitUsd` and `maxPerHostUsd` spend caps, with reservations so concurrent calls cannot overspend.",
      "`topSellers()` and the network helpers `withNetworkPreference` / `withPayeeAllowlist` for an x402 client.",
    ],
    payment: [
      "Free pure-CPU tools: built-in proof-of-work, no wallet.",
      "Paid tools: pass `mppClient`, an mppx client, to pay over MPP (USDC on Base or Celo, or natively on Tempo), and `x402Client`, the @x402/core client behind an `@x402/fetch` fetch, to pay over x402. Under the spending caps ($5 per call by default) the client pays with them itself, held to the amount signed.",
      `\`creditsKey\`: ${CREDITS_HELD} (\`a402_...\`) pays from its balance, debited only on ${SUCCESS_ANSWER}.`,
    ],
    tools: ["extract", "hash", "sql-guard", "whois", "search"],
    guides: ["x402-in-5-minutes", "x402-and-mpp", "buying-at-volume"],
    learn: ["pay-per-call-api", "agent-payments"],
  },
  {
    slug: "tollbooth",
    meta: "agent402-tollbooth: middleware or a reverse proxy that charges AI crawlers per request over x402 and MPP while people browse free.",
    name: "Tollbooth (pay-per-crawl)",
    short: "Tollbooth",
    pkg: "agent402-tollbooth",
    dir: "tollbooth",
    what: "The sell side: middleware or a reverse proxy that puts a per-request price on a site or API for AI crawlers and agents while human visitors browse free. One 402 carries an x402 offer and an MPP challenge, plus a proof-of-work path for a walletless agent. Non-custodial: payments go to your own wallet.",
    install: "npm install agent402-tollbooth express @x402/express @x402/core @x402/evm",
    example: `import express from "express";
import { createTollbooth } from "agent402-tollbooth";
import { paymentMiddleware } from "@x402/express";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";

const payTo = "0xYourWallet";
const price = "$0.002";
// verifies and settles USDC on Base through the x402 facilitator you choose
const x402 = paymentMiddleware(
  { "/*": { accepts: [{ scheme: "exact", network: "eip155:8453", price, payTo }] } },
  new x402ResourceServer(new HTTPFacilitatorClient({ url: process.env.X402_FACILITATOR_URL }))
    .register("eip155:8453", new ExactEvmScheme()),
);

const app = express();
// People pass through; known AI crawlers get a 402 and pay (x402 or MPP) or solve a proof-of-work.
app.use(createTollbooth({ payTo, price, x402 }));

app.get("/article", (_req, res) => res.send("...your content..."));
app.listen(3000);`,
    walletExample: `# reverse proxy in front of any site, settling over x402 and MPP from env alone;
# install the gate with its x402 peers in one folder and run it from there
npm i agent402-tollbooth @x402/express @x402/core @x402/evm
TOLLBOOTH_UPSTREAM=https://your-site.com \\
TOLLBOOTH_PAYTO=0xYourWallet \\
TOLLBOOTH_FACILITATOR_URL=https://x402.org/facilitator \\
TOLLBOOTH_NETWORK=base-sepolia \\
npx agent402-tollbooth   # testnet dry run; for mainnet, drop TOLLBOOTH_NETWORK and use a mainnet facilitator`,
    exposes: [
      "`createTollbooth(config)`: Express-compatible middleware with charge modes, adaptive proof-of-work and a stats sink.",
      "`npx agent402-tollbooth`: a reverse proxy that needs no code change on the origin.",
      "An edge build on the Web Crypto and Fetch APIs, with deploy templates for Cloudflare Workers, Next.js and Docker.",
      "`gate.stats()` in the middleware for what was served and paid; the reverse proxy and the Worker also serve a `/__tollbooth` dashboard.",
    ],
    payment: [
      "x402: USDC through a facilitator you choose, verified before the request is served and settled only on a successful response.",
      "MPP: `WWW-Authenticate: Payment` challenges on the same 402, including native MPP on Tempo with split payments.",
      "Proof-of-work: a sha256 puzzle, single-use and bound to the exact URL, so a crawler with no wallet can still get through.",
    ],
    tools: ["robots-check", "tls-cert", "http-headers", "x402-quote"],
    // The seller's side of settlement, in place of the buyer-side footer line.
    settleNote: "Your x402 middleware settles a payment only after your handler answers below 400, so a crawler is not charged for a failed request.",
    guides: ["sell-your-api-over-x402", "coinbase-business-get-paid-by-agents"],
    learn: ["http-402", "pay-per-call-api"],
  },
  {
    slug: "openclaw",
    markOwner: "the OpenClaw project",
    forName: "OpenClaw",
    meta: `Agent402 as an OpenClaw model provider: routed and explicit models priced per call, paid in USDC over x402${CREDITS_ON ? " or by credits key" : ""} through a local proxy.`,
    name: "OpenClaw model provider",
    short: "OpenClaw",
    pkg: "agent402-model-provider",
    formerly: "agent402-openclaw",
    dir: "openclaw",
    what: "An OpenClaw plugin that adds Agent402 as a model provider: the routed `auto` model and every model the gateway lists, priced per call. A loopback proxy pays Agent402 and forwards, so OpenClaw only ever sees a local OpenAI-compatible URL. The same key or wallet reaches the tool catalog.",
    install: "openclaw plugins install npm:agent402-model-provider",
    lang: "bash",
    example: `openclaw plugins install npm:agent402-model-provider
npx agent402-model-provider setup --write   # no key? it creates a wallet and prints the address to fund
openclaw gateway restart`,
    walletExample: `# ${CREDITS_ON ? `pay by ${creditsPayShort()} instead: buy a credits pack, then` : "already hold a credits key? use it instead of a wallet"}
AGENT402_CREDITS_KEY=a402_... npx agent402-model-provider setup --write

# a coding agent, or any OpenAI or Anthropic client? run the proxy alone;
# install it with its wallet peers in one folder and run it from there
npm i agent402-model-provider
npx agent402-model-provider start   # first run: makes a wallet key file (0600) and prints the address to fund with USDC on Base
# then http://127.0.0.1:8412/v1 (chat completions, Responses) and http://127.0.0.1:8412 (Messages), model "default"`,
    exposes: [
      "`auto` (routed per prompt) plus every model id from GET /v1/models.",
      "Explicit models go to the metered route by default, where each request is quoted from its body; `--flat` keeps them on flat per-call tiers.",
      "Three wires on one loopback proxy: OpenAI chat completions, OpenAI Responses and Anthropic Messages, so a coding agent that takes a custom base URL uses it as its model provider.",
      "Setup pages for those agents: /integrations/claude-code, /integrations/codex-cli, /integrations/aider and /integrations/opencode.",
      "CLI commands: `start`, `setup`, `proxy`, `doctor`, `wallet`, `permit2-approve`.",
    ],
    payment: [
      `${CREDITS_ON ? "A prepaid credits key" : "A credits key bought earlier"}: metered calls debited at actual usage.`,
      "A wallet: USDC on Base over x402, exact by default; after a one-time `permit2-approve`, the quote becomes a ceiling and the call settles actual usage plus the per-request fixed part the quote carries.",
      "Spending caps on what the wallet signs: a per-call cap and, with `start`, a daily cap, set with `--max-per-call` and `--daily-limit`; a call over either is refused before the payment leaves the machine.",
      "The proxy answers loopback only and refuses browser-originated requests, so a web page cannot spend the key.",
    ],
    tools: ["v1-chat-metered", "v1-chat", "v1-embeddings", "search", "answer"],
    guides: ["openclaw-model-provider", "agent-hosts", "buying-at-volume"],
    learn: ["pay-per-call-api", "agent-payments"],
  },
];

export const integrationSlugs = () => INTEGRATIONS.map((i) => i.slug);
export const integrationBySlug = (slug) => INTEGRATIONS.find((i) => i.slug === slug) || null;

// Guide slug -> integrations that guide's reader will want next. Read by
// guides.js to render a "packages" block under the guide body.
export const GUIDE_INTEGRATIONS = (() => {
  const m = {};
  for (const i of INTEGRATIONS) for (const g of i.guides || []) (m[g] ||= []).push(i.slug);
  return m;
})();

const registryUrl = (i) => (i.registry === "pypi" ? `https://pypi.org/project/${i.pkg}/` : `https://www.npmjs.com/package/${i.pkg}`);
const registryLabel = (i) => (i.registry === "pypi" ? "PyPI" : "npm");

const LEARN_LABELS = {
  x402: "What x402 is",
  "http-402": "HTTP 402 Payment Required",
  mpp: "MPP (Machine Payments Protocol)",
  "agent-payments": "Agent payments",
  "pay-per-call-api": "Pay-per-call APIs",
  "mcp-payments": "Payments over MCP",
};

// Inline code spans in the short prose fields use backticks; render them as
// <code> after escaping.
const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code style="font-family:var(--font-mono);font-size:var(--fs-code-inline);">$1</code>');

const guideTitle = (slug) => slug.replace(/-/g, " ");

// "$0.010" and "$0.01" are the same price: show the shortest form with at least
// two decimals, so cards on one page read alike. Anything that is not a plain
// dollar figure is shown as the catalog has it.
export function displayPrice(p) {
  const m = /^\$(\d+(?:\.\d+)?)$/.exec(String(p ?? "").trim());
  if (!m) return String(p ?? "");
  const [whole, frac = ""] = m[1].split(".");
  const trimmed = frac.replace(/0+$/, "");
  return `$${whole}.${trimmed.length >= 2 ? trimmed : trimmed.padEnd(2, "0")}`;
}

function toolsFor(i, catalog) {
  const bySlug = new Map(Object.values(catalog || {}).filter((d) => d && d.slug).map((d) => [d.slug, d]));
  return (i.tools || []).map((s) => bySlug.get(s)).filter(Boolean);
}

const H2 = 'style="font-family:var(--font-body);font-weight:800;font-size:var(--fs-xl);letter-spacing:-.02em;margin:0 0 var(--sp-3);"';
const pre = (code) => codeBlock(`<code>${code}</code>`, { html: true, style: "margin:0" });
const LI = 'style="color:var(--muted);font-size:var(--fs-base);line-height:1.65;margin:0 0 var(--sp-2);"';
const A = 'style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);"';

/** The line under a third-party framework's page title: the framework's name
 *  is its owner's, and the package is ours and independent of that owner. The
 *  Strands page names AgentCore too, so it carries AWS's notice as well. */
export function integrationMarkNotice(i) {
  if (!i?.markOwner) return "";
  const own = `Product names on this page are trademarks of their owners. ${i.pkg} is an independent package published by ${isHostedService() ? LEGAL_ENTITY_SENTENCE : "the Agent402 open source project"}; it is not affiliated with, sponsored by or endorsed by ${i.markOwner}.`;
  return i.slug === "strands" ? `${own} ${AWS_MARK_NOTICE}` : own;
}

export function integrationPage(baseUrl, slug, catalog, guideTitles = {}) {
  const i = integrationBySlug(slug);
  if (!i) return null;
  const canonical = `${baseUrl}/integrations/${i.slug}`;
  // Our name leads; a framework's name only says what the package works with.
  const heading = i.markOwner ? `Agent402 for ${i.forName || i.name}` : i.name;
  const title = `${heading} (${i.pkg})`;
  const markNotice = integrationMarkNotice(i);
  const description = firstFit([i.metaDescription, i.meta]) || i.meta;
  const github = repoUrl(`tree/main/${i.dir}`);
  const tools = toolsFor(i, catalog);
  const config = adapterConfig(i);

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Integrations", "/integrations"], [i.name, `/integrations/${i.slug}`]]);
  const codeLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareSourceCode",
    name: i.pkg,
    description: i.what.replace(/`/g, ""),
    url: canonical,
    codeRepository: github,
    programmingLanguage: i.registry === "pypi" ? "Python" : "JavaScript",
    license: "https://opensource.org/licenses/MIT",
    sameAs: [registryUrl(i)],
    author: siteOrgRef(baseUrl),
  };

  const toolCards = tools.map((t) => `<a href="/tools/${esc(t.slug)}" class="ml-card" style="gap:var(--sp-1);padding:var(--sp-3h) var(--sp-4);">
      <div style="display:flex;justify-content:space-between;gap:var(--sp-2);align-items:baseline;"><span style="font-weight:700;font-size:var(--fs-base);">${esc(t.name || t.slug)}</span><span style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);">${esc(displayPrice(t.price))}</span></div>
      <div class="ml-meta" style="font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);margin-top:var(--sp-1);"><span>${esc(t.slug)}</span>${t.modelBacked ? "<span>model-backed</span>" : ""}</div>
    </a>`).join("\n");

  const learnLinks = (i.learn || ["x402", "mpp"]).filter((s) => LEARN_LABELS[s])
    .map((s) => `<a href="/learn/${s}" ${A}>${esc(LEARN_LABELS[s])}</a>`).join(" &middot; ");

  const body = `
  <div class="ml-col ml-col-980">
    ${crumbs.nav}
    <h1 class="ml-h1-display">${esc(heading)}</h1>
    ${markNotice ? `<p class="ml-mark-notice" style="color:var(--faint);font-size:var(--fs-xs);margin:0 0 var(--sp-2);max-width:var(--measure);">${esc(markNotice)}</p>` : ""}
    <div style="font-family:var(--font-mono);font-size:var(--fs-md);color:var(--accent);margin-bottom:var(--sp-4h);">${esc(i.pkg)} &middot; ${esc(registryLabel(i))} &middot; MIT${i.formerly ? ` &middot; formerly ${esc(i.formerly)}` : ""}</div>
    <p style="color:var(--muted);font-size:var(--fs-lg);line-height:1.7;margin:0 0 var(--sp-6);max-width:var(--measure);">${inline(i.what)}</p>

    <section style="margin-bottom:var(--sp-6);">
      <h2 ${H2}>Install</h2>
      ${pre(esc(i.install))}
    </section>

    <section style="margin-bottom:var(--sp-6);">
      <h2 ${H2}>Example</h2>
      ${pre(esc(i.example))}
      ${i.windowsExample ? `<p style="color:var(--muted);font-size:var(--fs-base);line-height:1.6;margin:var(--sp-4) 0 var(--sp-2);"><strong style="color:var(--ink);">On Windows,</strong> <code>npx</code> is a <code>.cmd</code> script a client cannot start directly, so the same entry runs through <code>cmd</code>:</p>
      ${pre(esc(i.windowsExample))}` : ""}
      ${i.noWalletExample ? `<p style="color:var(--muted);font-size:var(--fs-base);line-height:1.6;margin:var(--sp-4) 0 var(--sp-2);"><strong style="color:var(--ink);">No wallet yet?</strong> ${inline(NO_WALLET_NOTE)}</p>
      ${pre(esc(i.noWalletExample))}` : ""}
    </section>

    <section style="margin-bottom:var(--sp-6);">
      <h2 ${H2}>What it exposes</h2>
      <ul style="padding-left:var(--sp-4h);margin:0;">${i.exposes.map((e) => `<li ${LI}>${inline(e)}</li>`).join("")}</ul>
    </section>

    <section style="margin-bottom:var(--sp-6);">
      <h2 ${H2}>How payment works</h2>
      <ul style="padding-left:var(--sp-4h);margin:0 0 var(--sp-4);">${i.payment.map((e) => `<li ${LI}>${inline(e)}</li>`).join("")}</ul>
      ${i.walletExample ? `${pre(esc(i.walletExample))}` : ""}
      ${/AGENT_KEY/.test(`${i.example || ""}\n${i.walletExample || ""}`) ? `<p style="color:var(--muted);font-size:var(--fs-base);line-height:1.6;margin:var(--sp-3h) 0 0;">${getWalletShortHtml({ link: (href, label) => `<a href="${esc(href)}" ${A}>${esc(label)}</a>` })}</p>` : ""}
      <p style="color:var(--muted);font-size:var(--fs-base);line-height:1.6;margin:var(--sp-3h) 0 0;">${i.settleNote ? esc(i.settleNote) : `Failed calls and refunds, rail by rail: <a href="/how-to-pay" ${A}>How to pay</a>.`} Background: ${learnLinks}.</p>
    </section>

    ${config.length ? `<section id="config" style="margin-bottom:var(--sp-6);">
      <h2 ${H2}>Configuration</h2>
      <div style="overflow-x:auto;margin-bottom:var(--sp-3h);"><table style="width:100%;border-collapse:collapse;font-size:var(--fs-md);">
        <thead><tr>${["Option", "Type", "Description"].map((h) => `<th style="text-align:left;color:var(--faint);font-weight:500;padding:var(--sp-2) var(--sp-2);border-bottom:1px solid var(--hairline);font-size:var(--fs-2xs);text-transform:uppercase;letter-spacing:.08em;font-family:var(--font-mono);">${h}</th>`).join("")}</tr></thead>
        <tbody>${config.map((c) => `<tr><td style="padding:var(--sp-2) var(--sp-2);border-bottom:1px solid var(--hairline);"><code style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);">${esc(c.option)}</code></td><td style="padding:var(--sp-2) var(--sp-2);border-bottom:1px solid var(--hairline);"><code style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);">${esc(c.type)}</code></td><td style="padding:var(--sp-2) var(--sp-2);border-bottom:1px solid var(--hairline);color:var(--ink);">${esc(c.desc)}</td></tr>`).join("")}</tbody>
      </table></div>
      ${pre(config.map((c) => `// ${esc(c.desc)}\n${esc(c.example)}`).join("\n\n"))}
      ${(i.worksWith || []).length ? `<p class="ml-meta" style="margin:var(--sp-3h) 0 0;"><span>works with</span>${i.worksWith.map((w) => `<span>${esc(w)}</span>`).join("")}</p>` : ""}
    </section>` : ""}

    ${tools.length ? `<section style="margin-bottom:var(--sp-6);">
      <h2 ${H2}>Tools to try first</h2>
      <div class="ip-tools ml-grid">
${toolCards}
      </div>
      <p style="color:var(--muted);font-size:var(--fs-md);margin:var(--sp-3) 0 0;">Every tool, price and input schema: <a href="/tools" ${A}>our tools</a>.</p>
    </section>` : ""}

    <section style="margin-bottom:var(--sp-2);">
      <h2 ${H2}>Links</h2>
      <ul style="list-style:none;padding:0;margin:0;">
        <li ${LI}><a href="${esc(registryUrl(i))}" rel="noopener" ${A}>${esc(i.pkg)} on ${esc(registryLabel(i))}</a></li>
        <li ${LI}><a href="${esc(github)}" rel="noopener" ${A}>source on GitHub</a></li>
        ${(i.guides || []).map((g) => `<li ${LI}>Guide: <a href="/guides/${esc(g)}" ${A}>${esc(guideTitles[g] || guideTitle(g))}</a></li>`).join("")}
        ${(i.pages || []).map(([href, label]) => `<li ${LI}><a href="${esc(href)}" ${A}>${esc(label)}</a></li>`).join("")}
        <li ${LI}><a href="/integrations" ${A}>All integrations</a></li>
      </ul>
    </section>
  </div>
  ${ledgerFooterCompact()}`;

  const extraCss = "";
  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/integrations", jsonLd: [crumbs.ld, codeLd], extraCss, body });
}

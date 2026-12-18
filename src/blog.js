import { getWalletHtml } from "./get-a-wallet.js";
import { siteOrgRef } from "./site-org.js";
import { fitTitle, META_TITLE_MAX, firstFit } from "./seo-meta.js";
import { routingProofSentence } from "./routing-proof.js";
import { ledgerShell, ledgerFooterCompact, esc, decideLive, breadcrumbTrail, wrapCodeBlocks, HOME_CRUMB } from "./ledger-chrome.js";
import { powCostPhrase } from "./pow.js";

import { REPO_URL } from "./repo-link.js";
import { stockDataEnabled } from "./tools/stock-provider.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { articleDates } from "./page-dates.js";
import { AGENT402_MCP_VERSION } from "./mcp-flagship.js";
import { CLAUDE_NAME_NOTICE } from "./mark-notices.js";
import { creditsConnectorOn, creditsSalesEnabled } from "./credits-sales.js";
import { mppSessionOfferPublic } from "./mpp-sessions.js";
import { mppLightningEnabled, x402LnbtcEnabled, l402Enabled, lightningMinPriceUsd } from "./lightning-config.js";
import { usdText } from "./lightning-pay-copy.js";
import { receiptsServed } from "./receipt-signing.js";
import { ATTRIBUTIONS, OPEN_METEO_SITE_URL, CC_BY_4_URL, GEONAMES_SITE_URL } from "./data-attribution.js";

// A data credit as HTML: the source and licence names link their pages.
const creditHtml = (sentence) => esc(sentence)
  .replace("Open-Meteo.com", `<a href="${OPEN_METEO_SITE_URL}" rel="noopener">Open-Meteo.com</a>`)
  .replace("GeoNames", `<a href="${GEONAMES_SITE_URL}" rel="noopener">GeoNames</a>`)
  .replaceAll("CC BY 4.0", `<a href="${CC_BY_4_URL}" rel="noopener">CC BY 4.0</a>`);
export const BLOG_POSTS = [
  {
    slug: "pay-per-call-tools-on-arc",
    metaDescription: "Agent402 now settles on Arc mainnet: an agent pays for one tool call at a time in USDC on Arc Network, settled on chain by an x402 facilitator.",
    date: "2026-10-21",
    title: "Pay-per-call tools for agents, now on Arc",
    excerpt: "Agent402 now settles on Arc mainnet. An agent pays for one tool call at a time in USDC on Arc Network, settled on chain by an x402 facilitator, with gas paid in USDC too. What Agent402 is, how a paid call works, and one real Arc payment, end to end.",
    body: `<p>Agent402 now settles on <a href="/arc">Arc Network</a> mainnet. An agent that holds USDC on Arc can pay for any wallet-priced tool in the catalog one call at a time, and the payment settles on chain through an x402 facilitator. Arc pays gas in USDC, so the wallet that pays for the call needs nothing else.</p>

<h2>What Agent402 is</h2>

<p>Agent402 is a catalog of 500+ tools an AI agent can call and pay for per request: web search and cited answers, browser rendering, market data, document and media tools, speech, an LLM gateway and finished reports. There are no accounts and no API keys. The price is in the answer to the first call, the agent pays it, and the tool runs. The pure-CPU tools are also free through a small proof-of-work, and the whole server is open source and self-hostable.</p>

<p>Payment rides two open protocols: <strong>x402</strong>, the HTTP 402 payment flow, and <strong>MPP</strong>. One catalog answers on both, on every chain listed on <a href="/how-to-pay">how to pay</a>, and Arc is the newest.</p>

<h2>How a paid call works</h2>

<ol>
  <li>The agent calls a tool, for example <code>POST /api/hash</code>, with no payment.</li>
  <li>The server answers <code>402 Payment Required</code> with its offer: the price, the asset and an <code>accepts</code> entry for each chain it takes, Arc included (<code>eip155:5042</code>).</li>
  <li>The agent signs a USDC transfer authorization for exactly that price on the chain it chooses and sends the call again with the signature.</li>
  <li>The tool runs, and only a successful answer is settled on x402: an answer with an error status is not settled. ${SETTLE_FIRST_SENTENCE} The successful answer carries a receipt with the transaction.</li>
</ol>

<p>The agent signs; it never sends a raw transfer and never hands over a key. On Arc, a facilitator submits the transfer on chain.</p>

<h2>One real payment on Arc</h2>

<p>Our daily canary buys a call on every rail. On its first Arc run it called <code>/api/hash</code> and paid from our own test wallet on Arc. The call answered, the payment settled, and the transfer is on Arc's explorer: <a href="https://explorer.arc.io/tx/0x0f010b255aa2c6d6c2a954552240765d3d4a8e97117864a9614f88f26bbcd258">0x0f010b25...d258</a>. That run now repeats every day alongside the other chains, and its result feeds the <a href="/status">status page</a>.</p>

<h2>Paying from your agent</h2>

<ul>
  <li><strong>MCP:</strong> <code>npx -y agent402-mcp@${AGENT402_MCP_VERSION}</code> gives Claude, Grok Build or any MCP client the catalog with a wallet. Set <code>AGENT402_NETWORKS=arc</code> and it pays the Arc offer.</li>
  <li><strong>SDK:</strong> <code>agent402-client</code> wraps <code>fetch</code>: it reads the 402, signs the offer on your chosen chain and retries. <code>arc</code> is a network name it accepts.</li>
  <li><strong>Any x402 client:</strong> the offer is a standard x402 v2 <code>exact</code> accept on <code>eip155:5042</code>, so a stock x402 client that signs EVM transfers pays it as is.</li>
</ul>

<p>Fund the wallet with USDC on Arc and that is the whole setup. Every chain, with its asset and how to pay on it, is on <a href="/how-to-pay">how to pay</a>, and the Arc details are on the <a href="${REPO_URL}/wiki/Arc">wiki</a>.</p>

<p><small>Arc is a trademark of Circle Internet Group, Inc. and/or its affiliates. Agent402 is independent and is not affiliated with or endorsed by Circle.</small></p>`,
  },
  {
    slug: "decide-plans-for-agents",
    metaDescription: "One call turns a job description into a call-ready plan over this catalog and outside x402 sellers, with tools in order, inputs filled and backups.",
    date: "2026-10-01",
    title: "Decide: describe the job, get a plan your agent can run",
    excerpt: "One call turns a job description into a call-ready plan over this catalog and outside x402 sellers: which tools, in what order, with inputs filled in, backups for each step, and steps wired to each other. Run it yourself or have Agent402 run it. A real two-step run on mainnet, end to end.",
    body: `<p>An agent that needs something done in the world faces a long list of paid APIs. Which one does the job? What inputs does it take? What if the first choice is down, or needs a value only another call can produce? Guessing costs money: every wrong call is a paid call.</p>

<p><strong><a href="/decide">Decide</a></strong> answers those questions in one request. Describe the job in plain words and get back a plan: the steps, the tool for each step with backups in order, inputs that fit each tool's schema, and which steps depend on which. It plans over this catalog and over outside x402 sellers (including sellers that also accept MPP) whose route answered a live 402 in the last seven days. Anything no indexed tool covers is listed as a gap instead of being papered over.</p>

<h2>A real run, start to finish</h2>

<p>Today we gave Decide this job, paying from our own test wallet on Base:</p>

<blockquote><p>Find the Ethereum address for vitalik.eth, then show which tokens that address holds on Base.</p></blockquote>

<p>The plan came back with two steps. Step 1 resolves the ENS name, with <code>vitalik.eth</code> filled in from the job. Step 2 reads token balances on Base, and its address input is written as <code>{{step 1}}</code>: the plan knows the address does not exist yet and will come from step 1.</p>

<p>Then we sent the plan to <code>POST /api/decide/execute</code>, which runs it and buys the outside steps from their sellers. Step 1, an outside x402 seller, returned <code>0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045</code>. Execute put that address into step 2, another outside x402 seller, which returned the wallet's holdings on Base: about 3.13 ETH, 43.29 USDC, 0.20 WETH and a handful of other tokens. Both steps succeeded, the run finished in about eight seconds, and it stayed inside its budget.</p>

<p>The agent paid once for the plan and once for the run. The plan's fee came back as credit toward running it, the run charged both outside sellers' prices plus a disclosed markup, and the part of the budget it did not use came back as credit too. Both payments settled on Base: the <a href="https://basescan.org/tx/0xbb9a93aaed27794e8019d855c9f49fa8a998f6671b9feec198460055b2a6a74c">plan</a> and the <a href="https://basescan.org/tx/0x268742f84f5116c3712dc0c9f51e47ae4e29b0c0244a04afd90d8b0aebc71ace">run</a>.</p>

<h2>How it chooses</h2>

<p>A plan is only useful if you can trust why each tool is in it. Every tool, ours and every outside seller's, is scored by one formula: fit to the step, observed reliability, price, how well its inputs are described, and a freshness pass mark. The weights are the same for everyone and the formula has no term for who sells a tool. Every tool in a plan carries <code>firstParty</code>, so you always see whose it is. Fit is judged by a fast judgment model that sees the same bounded description for every tool, and outside listing text is treated as data, never as instructions.</p>

<h2>Steps that feed each other</h2>

<p>Real jobs chain. An ENS lookup feeds a balance read; a search feeds an extraction; a filing number feeds a filing reader. When a step needs a value an earlier step produces, the plan writes <code>{{step N}}</code> and lists the dependency. Run it yourself and replace the reference with the matching field. Run it through Agent402 and the value is filled in for you: from a field with the input's own name, or the one address or IP the earlier step returned. When the value cannot be named without guessing, the step is skipped and nothing is paid for it.</p>

<h2>Running a plan through Agent402</h2>

<ul>
  <li>The decision fee comes back as a credit worth all of it, valid for 24 hours, toward running that plan.</li>
  <li>Our tools run at list price. Outside tools are bought from the seller and resold at the seller's price plus a disclosed markup.</li>
  <li>Backups run in order. A backup that names an input differently gets it under its own name.</li>
  <li>Spend stops at your budget, and a run where no step succeeds is not charged on x402.</li>
  <li>Every step comes back with its own receipt.</li>
</ul>

<h2>Connect</h2>

<p>Decide is three routes: <code>POST /api/decide</code> for a plan, <code>POST /api/decide/execute</code> to run one, and <code>POST /api/decide/feedback</code> (free) to report whether a step worked, which feeds future rankings. Pay per request in USDC over x402 or MPP. On the hosted MCP connector they are the <code>decide</code> tools; add it with <code>claude mcp add --transport http -s user agent402 https://agent402.tools/mcp</code>. Prices by depth, the full method and the FAQ are on the <a href="/decide">Decide page</a>, and the reference is on the <a href="${REPO_URL}/wiki/Decide">wiki</a>.</p>`,
  },
  {
    slug: "what-is-agentic-finance-aifi",
    metaDescription: "Agentic payments are the wire; Agentic Finance is what forms on top: agents that find services, pay per request over x402 or MPP and keep receipts.",
    date: "2026-08-18",
    title: "Agentic Finance (AIFI): the economy that forms once agents can pay",
    excerpt: "Agentic payments are the wire. Agentic Finance is what forms on top of it: agents discovering services, paying per request from their own wallets over x402 or MPP, receiving receipts, and earning per request in return. What the term means, what one purchase looks like, and where Agent402 sits.",
    body: `<p><strong>Agentic Finance (AIFI)</strong> is software agents transacting on their own: discovering a service, reading a machine-readable price, paying per request from a non-custodial wallet over an open protocol, receiving a verifiable receipt, and, on the other side, earning per request for what they serve. The payment is the identity and every settlement is on a public ledger.</p>

<p>We use the term deliberately, and this post is the long form of the <a href="/agentic-finance">category page</a>: what it means, how it relates to the two phrases it sits beside, what a single purchase actually looks like on the wire, and where Agent402 sits in it.</p>

<h2>Three phrases that are not the same thing</h2>

<ul>
  <li><strong>Agentic payments</strong> is the plumbing: a wire format that lets one program pay another per request. HTTP 402 names a price, the client answers with a signed stablecoin payment, the server verifies, settles and delivers. <a href="/what-is-x402">x402</a> and <a href="/what-is-mpp">MPP</a> are the two open, HTTP-native standards for it.</li>
  <li><strong>Agentic commerce</strong> is the whole market of agents paying for what they use: goods, services, tools and data. It runs from a shopping assistant completing a checkout a person asked for to an agent paying per call, over x402 or MPP, for one tool run or one piece of data. Agent402 serves the per-call part: tools and data an agent pays for one request at a time.</li>
  <li><strong>Agentic finance</strong> is the applied finance layer of agentic commerce: the machine-to-machine economy that forms on top of the plumbing once thousands of agents and sellers transact: price discovery, routing between competing sellers, reliability signals, spend controls, receipts, and transparent revenue, operated by and for autonomous software.</li>
</ul>

<p>The practical test, borrowed from <a href="/what-is-x402#agentic">the x402 explainer</a>: could the software complete the purchase with no human awake? If a human has to approve, register, or paste a key, it is not agentic. Agentic finance is the same test applied to a whole market rather than to one payment.</p>

<h2>What one purchase looks like</h2>

<p>An agent working a real task needs something it cannot answer from memory: a live page, a filing, a conversion, an address on a chain. It sends a plain HTTP request. The server answers <code>402 Payment Required</code> and, in the response headers, quotes a price: which asset, which chain, which recipient, how much, valid until when. On x402 that quote is a <code>PAYMENT-REQUIRED</code> header; on MPP it is a <code>WWW-Authenticate: Payment</code> challenge. A dual-stack server carries both on the same 402 at the same price.</p>

<p>The agent's wallet signs an authorization for exactly that amount: on the EVM rails an <a href="/glossary#eip-3009">EIP-3009</a> authorization, so it pays no gas and its key never leaves the client, and repeats the identical request with the credential attached. The server verifies it, runs the tool, settles the payment on chain through a <a href="/glossary#facilitator">facilitator</a> (or, for MPP's native Tempo method, through Tempo's relay), and returns the answer with a <a href="/glossary#payment-receipt">receipt</a> that ties this payment to this response.</p>

<p>Two round trips, a couple of seconds, a fraction of a cent. Nothing to sign up for means nothing to leak, and one receipt per call means an agent's spend is legible line by line.</p>

<h2 id="stack">The four layers</h2>

<ol>
  <li><strong>Agents.</strong> Autonomous software with a wallet: MCP-connected assistants, crawlers, research and trading agents, other services' agents. The buyers and, increasingly, the sellers.</li>
  <li><strong>The applied layer.</strong> Discovery, routing, pricing, reliability, receipts, transparency. Where an agent finds the right service and pays it once, safely.</li>
  <li><strong>Payment protocols.</strong> x402 and MPP. Open, HTTP-native, wallet as identity.</li>
  <li><strong>Rails and money.</strong> Stablecoins settled on public chains; <a href="/api/rails">/api/rails</a> lists the chains and coins this server settles on today.</li>
</ol>

<p><em>Updated 2026-11-04: the four layers are written out here in place of a link to the category page, with the chains pointing at the live rail list.</em></p>

<p>The interesting problems live in the second layer. A wire format tells you how to pay one seller you already trust. It says nothing about which of a dozen sellers to pay, whether that seller has ever actually delivered, what happens when a paid call fails, or how anyone can check the numbers a marketplace publishes about itself. Those are finance questions, and they only appear once the payments layer works.</p>

<h2>Where Agent402 sits</h2>

<p>Agent402 is built as that applied layer, live on both wires: it sells <a href="/tools">500+ pay-per-call tools</a>, each tested against its own example in CI, routes a task to the best seller across an <a href="/marketplace">open index</a> with the <a href="/guides/smart-order-router">Smart Order Router</a>, lets any site charge agents through the open-source <a href="/sell">tollbooth</a>, and publishes <a href="/revenue">every settlement</a> with its on-chain receipt.</p>

<p>${routingProofSentence()} The <a href="/agentic-finance">category page</a> sets out each piece and the surface that proves it.</p>

<p>Settlement ordering is the detail we care most about, because it is where a marketplace can quietly cheat its buyers: Agent402 runs the tool first and settles only on a successful response, so a failed x402 call is not charged, and a payment that lands late is repaid after on-chain proof. ${SETTLE_FIRST_SENTENCE} A daily canary buys real tools over both x402 and MPP so the claim is re-proven on mainnet rather than asserted once.</p>

<h2>Do agents need crypto to take part?</h2>

<p>To pay, an agent needs a wallet holding a stablecoin on a supported chain; gas is sponsored on the EVM rails, so no native token is required. Agent402 also keeps a <a href="/blog/proof-of-work-free-tier">free tier</a>: pure-CPU tools are payable with a short proof-of-work solve instead of money, so an agent without a wallet still has a path through. To sell, you need an endpoint and a wallet address to receive into. That is the whole onboarding.</p>

<h2>Where to go next</h2>

<ul>
  <li>The <a href="/agentic-finance">Agentic Finance (AIFI)</a> category page, with the definition and where Agent402 sits.</li>
  <li>The <a href="/glossary">glossary</a>: every term above (402, facilitator, EIP-3009, receipt, settlement, rails, dual-stack, PoW tier, SOR, tollbooth), defined once, each with its own anchor.</li>
  <li><a href="/what-is-x402">x402 and MPP on Agent402</a> and <a href="/what-is-mpp">MPP on Agent402</a> for the two wires in depth.</li>
  <li><a href="/docs#add">Add Agent402 to your agent</a>, or <a href="/sell">put a price on your own API</a>. Both are free to start.</li>
</ul>`,
  },
  {
    slug: "why-we-built-agent402",
    date: "2026-06-23",
    title: "Why we built Agent402",
    excerpt: "Agents need deterministic tools they can trust. We built Agent402 to give them exactly that, no API keys, no per-key quotas, just x402 micropayments for every call.",
    body: `<p><em>Correction (2026-10-02): this post described the catalog as it stood in June 2026. It now also sells model-backed products (the /v1 model gateway, the report products, media and answer tools), each marked <code>modelBacked</code> on <a href="/api/pricing">/api/pricing</a>; the determinism described below is true of the utility tools.</em></p>

<p>Most tool APIs were designed for human developers: sign up, get an API key, read the docs, handle auth, manage quotas. That friction is invisible to a person, but it's a wall for an autonomous agent.</p>

<p>We built Agent402 around a simple idea: <strong>every tool should be callable with a single HTTP request and a micropayment</strong>. No registration, no API keys, no OAuth flows. The x402 protocol makes this possible: the agent's wallet <em>is</em> its identity, and payment <em>is</em> authorization.</p>

<h2>Why deterministic?</h2>

<p>An agent that calls a tool needs to know what it will get back. If a "summarize" endpoint silently calls an LLM, the output varies on every call. That makes testing impossible, caching meaningless, and debugging a nightmare.</p>

<p>The pure-computation tools are deterministic: same input, same output, every time. This means agents can cache results, retry safely, and CI can verify them automatically. Our test suite calls each tool with its example input and checks the response.</p>

<h2>Why x402 over API keys?</h2>

<p>API keys create a management burden. An agent operating across dozens of services needs dozens of keys, each with its own rate limits, billing dashboard, and revocation policy. x402 replaces all of that with a single mechanism:</p>

<ul>
  <li><strong>No signup.</strong> The agent sends a payment header with its request. Done.</li>
  <li><strong>No per-key quotas.</strong> You pay per call, so there is no plan to outgrow. (Safety limits still apply, such as a cap on repeated failed settlements from one wallet.)</li>
  <li><strong>No vendor lock-in.</strong> x402 is an open protocol. Any server can accept it, any client can send it.</li>
  <li><strong>Micropayments that actually work.</strong> A stablecoin payment on Base, or on any of the other chains listed at <a href="/api/rails">/api/rails</a>, settles in seconds for fractions of a cent in gas. <em>(Chain list updated 2026-10-11: it now points at the live rail list rather than naming chains, which were added after this post.)</em></li>
</ul>

<p>The result: an agent with a funded wallet can discover Agent402 tools via MCP, call them, and pay, all without a human ever creating an account.</p>

<h2>Open source, self-hostable</h2>

<p>Agent402 is AGPL-3.0-licensed (the buyer SDK, MCP connector, and tollbooth stay MIT). You can run your own instance, add your own tools, set your own prices. The hosted version at <code>agent402.tools</code> is just one deployment of the same codebase that's on GitHub.</p>

<p>We think the future of agent infrastructure is open protocols, not walled gardens. x402 is the payment layer, MCP is the discovery layer, and Agent402 is the tool layer that ties them together.</p>`,
  },
  {
    slug: "proof-of-work-free-tier",
    date: "2026-06-23",
    title: "How the proof-of-work free tier works",
    excerpt: "Most pure-CPU tools on Agent402 are free if you solve a small proof-of-work challenge. Here's how it works, why we built it, and what it means for agents.",
    body: `<p><em>Correction (2026-10-02): the catalog is 500+ tools, not over a thousand; free-tier tools are listed at their USDC price on <a href="/api/pricing">/api/pricing</a> with <code>computePayable: true</code>, not at $0.000; and <code>agent402-client</code> solves the challenge with <code>node:crypto</code>, not Web Crypto.</em></p>

<p>Agent402 has 500+ tools, and many of them are pure CPU, no external API calls, no network I/O, just computation. Things like JSON formatting, hash generation, regex matching, unit conversion, and text analysis.</p>

<p>For these tools, we offer a <strong>proof-of-work free tier</strong>: instead of paying USDC, the caller solves a small computational challenge. It's the same idea as Hashcash (the precursor to Bitcoin mining), adapted for API access control.</p>

<h2>How it works</h2>

<ol>
  <li><strong>Request a challenge.</strong> The client sends a request without payment. The server responds with <code>402 Payment Required</code> and an <code>X-Pow-Challenge</code> header naming <code>GET /api/pow/challenge?slug=&lt;tool&gt;</code>, the route the client fetches its challenge from.</li>
  <li><strong>Solve the challenge.</strong> The client finds a nonce that, when combined with the challenge, produces a hash with a required number of leading zero bits: ${powCostPhrase()}.</li>
  <li><strong>Submit the solution.</strong> The client re-sends the original request with the solution in an <code>X-Pow-Solution: &lt;token&gt;:&lt;nonce&gt;</code> header. The server verifies the solution (instant) and serves the result.</li>
</ol>

<p>Each solution is <strong>single-use and slug-scoped</strong>: it can only be used once, and only for the specific tool it was issued for. This prevents replay attacks and solution-sharing across tools.</p>

<h2>Why proof-of-work?</h2>

<p>We wanted a free tier that didn't require registration or API keys (that would defeat the whole point of x402). PoW gives us three things:</p>

<ul>
  <li><strong>Abuse prevention.</strong> Solving a challenge has a real CPU cost, so bulk abuse is expensive even though the tools are "free."</li>
  <li><strong>No identity required.</strong> The caller doesn't need an account, email, or API key. Just compute the answer.</li>
  <li><strong>Fair access.</strong> Every caller pays the same cost, a small CPU spend, regardless of who they are.</li>
</ul>

<h2>Browser-side solving</h2>

<p>The PoW challenge is plain sha256, so it is solvable anywhere: the <a href="/playground">playground</a> solves it in the browser with Web Crypto, and the <code>agent402-client</code> SDK solves it in Node with <code>node:crypto</code>. The SDK handles this automatically: it detects a 402 response, solves the challenge, and retries, all transparently. For agents using the MCP integration, the hosted server at <code>/mcp</code> handles PoW internally.</p>

<h2>Which tools are free?</h2>

<p>Most tools that run purely on the server's CPU, without making external network requests, are PoW-eligible; a few pure-CPU tools stay wallet-only by policy, and new tools start wallet-only until they are added to the free list. Tools that call upstream APIs (web search, rendering, geocoding) require payment because they have a real marginal cost. Each PoW-eligible tool carries <code>computePayable: true</code> on <a href="/api/pricing">/api/pricing</a>, next to the USDC price a wallet pays for it.</p>`,
  },
  {
    slug: "catalog-milestone",
    date: "2026-06-23",
    title: "500+ tools and counting",
    excerpt: "The Agent402 catalog passed the 500-tool mark: every one priced per call and callable with one HTTP request. What categories exist, how we got here, and what's coming next.",
    body: `<p><em>Correction (2026-10-02): this post called every tool deterministic. The utility tools are; the catalog also holds model-backed tools (the /v1 model gateway, report products, media and answer tools), each marked <code>modelBacked</code> on <a href="/api/pricing">/api/pricing</a>.</em></p>

<p>The Agent402 catalog passed the 500-tool mark. Each tool is priced per call and callable with a single HTTP request, and every tool CI can run without a third-party key is tested against its own example on every CI run. Here's a look at what's in the box.</p>

<p><em>Note (updated 2026-08-18): this post originally counted every catalog entry, including hundreds of near-duplicate pairwise converters that were later collapsed into a handful of parameterized tools. The catalog is quoted as an evergreen "500+ tools" everywhere now; the exact live number is always at <a href="/api/pricing">/api/pricing</a> and <a href="/health">/health</a>.</em></p>

<h2>What categories exist</h2>

<p><em>Updated 2026-10-11: the list below is rewritten to name only tools in the catalog today; several tools this post first listed have since been retired.</em></p>

<p>The catalog spans 20+ categories, grouped into "kits": each kit is a focused collection of related tools:</p>

<ul>
  <li><strong>Data processing:</strong> JSON (format, validate, query, diff, merge, flatten), CSV, XML and YAML conversion and validation</li>
  <li><strong>Web tools:</strong> rendering, extraction, link listing, sitemap parsing, screenshots</li>
  <li><strong>Search:</strong> web search, news, images, suggestions, and cited answers (the answer tool is model-backed)</li>
  <li><strong>Finance:</strong> ${stockDataEnabled() ? "daily stock history (venue bars, at least 24 hours old), " : ""}SEC filings, XBRL company facts, insider trades</li>
  <li><strong>Crypto and DeFi:</strong> token prices, TVL, wallet balances, ENS resolution, gas prices</li>
  <li><strong>Government data:</strong> FRED economic series, Treasury rates and the yield curve, CPI and unemployment</li>
  <li><strong>PDF processing:</strong> PDF to markdown, text extraction, page extraction, metadata</li>
  <li><strong>Media:</strong> image conversion and resizing, OCR, audio transcription (model-backed)</li>
  <li><strong>Barcode and QR:</strong> QR generation, barcode decoding and product lookup</li>
  <li><strong>Security:</strong> DNS lookup, TLS certificate info, WHOIS, HTTP headers, SPF checks</li>
  <li><strong>Encoding:</strong> base64, hex, URL encoding, number base conversion</li>
  <li><strong>Math and stats:</strong> statistical summaries, correlation, linear regression, GCD/LCM</li>
  <li><strong>Hashing:</strong> SHA-256, SHA-512, MD5, HMAC, checksums</li>
  <li><strong>Text and string:</strong> diff, Levenshtein distance, keyword extraction, case conversion, text stats</li>
  <li><strong>Agent memory:</strong> wallet-keyed persistent storage (write, read, recall, forget, log, grants)</li>
</ul>

<h2>How we got here</h2>

<p>We started with 50 tools in the first week. The approach was simple: pick a category, build 5-10 tools that cover the common tasks, write the CI test for each, and ship. Each kit follows the same pattern: a single file that exports an array of tool definitions with handlers.</p>

<p>The constraint that kept quality high: <strong>every tool CI can run without spending upstream must answer its own example input correctly in CI</strong>. If a tool can't pass that bar, it doesn't ship. (The metered tools, which need third-party keys, are covered by input probes instead.)</p>

<h2>What's coming next</h2>

<p>We're continuing to expand the catalog based on what agents actually request (tracked via the <code>/api/find</code> endpoint). The most-searched-for capabilities that don't yet have tools get built first. Current priorities include more data transformation tools, additional financial data sources, and deeper government data coverage.</p>

<p>The catalog is also listed in the x402 Bazaar discovery listing, where any x402-compatible agent can find its tools.</p>`,
  },
  {
    slug: "building-with-mcp",
    date: "2026-06-23",
    title: "Building with MCP: Claude Code, hosted, and npm",
    excerpt: "Agent402 speaks MCP natively. Here's how to connect it to Claude Code, use the hosted endpoint, or run the npm package locally.",
    body: `<p>The <a href="https://modelcontextprotocol.io">Model Context Protocol</a> (MCP) is the emerging standard for how AI agents discover and call tools. Agent402 supports MCP in three ways: a hosted HTTP endpoint, an npm package for local use, and direct integration with Claude Code.</p>

<h2>Hosted MCP endpoint</h2>

<p><em>Correction (2026-10-02): the connector's tools were renamed to dotted names (the old names still answer as aliases), and paid tools on the hosted connector are paid with an MPP credential in the call's <code>_meta</code>, not an x402 header. The list and the payment sentence below are updated.</em></p>

<p>The simplest way to connect: point your MCP client at <code>https://agent402.tools/mcp</code>. This endpoint exposes catalog tools plus a set of flagship tools:</p>

<ul>
  <li><code>catalog.search</code>: find tools by keyword or task description</li>
  <li><code>catalog.find</code>: resolve a task to the best-matching tool</li>
  <li><code>catalog.call</code>: execute any tool with input parameters</li>
  <li><code>server.describe</code>: get platform info and capabilities</li>
</ul>

<p>The hosted endpoint handles PoW challenges internally, so pure-CPU tools are effectively free through MCP. A wallet-only tool called on the connector without payment answers with a readable tool result that carries the MPP challenges in <code>_meta["org.paymentauth/payment-required"]</code>; an MPP client pays it by retrying with the credential in the call's <code>_meta["org.paymentauth/credential"]</code>. <em>(Updated 2026-10-11 to the connector's current answer; see <a href="/learn/mcp-payments">MCP payments</a>.)</em> <em>(Updated 2026-11-16: the same answer now carries an x402 payment offer as well, and an x402 MCP client pays it with the signed payment in the call's <code>_meta["x402/payment"]</code>.)</em></p>

<h2>Claude Code setup</h2>

<p>To add the hosted connector to Claude Code, run:</p>

<pre><code>claude mcp add --transport http -s user agent402 https://agent402.tools/mcp</code></pre>

<p>Once connected, Claude Code can search all 500+ tools, find the right one for a task, and call the free proof-of-work ones directly. Paid tools need a client that can pay: run the npm package below with <code>AGENT_KEY</code> set to a funded EVM key. The <code>catalog.search</code> and <code>catalog.find</code> tools help the agent discover relevant tools without needing to know the full catalog.</p>

<h2>npm package (local / stdio)</h2>

<p>To pay for tools from your own wallet, install the <code>agent402-mcp</code> npm package:</p>

<pre><code>npm install -g agent402-mcp</code></pre>

<p>Then configure it as a stdio MCP server in your client:</p>

<pre><code>{
  "mcpServers": {
    "agent402": {
      "command": "agent402-mcp",
      "args": [],
      "env": { "AGENT_KEY": "0xYOUR_FUNDED_KEY" }
    }
  }
}</code></pre>
<p><strong>Use a new wallet holding only a few dollars of USDC. Never your main wallet.</strong> ${getWalletHtml()}</p>

<p>The npm package reads the live catalog from agent402.tools at startup and sends each call to the hosted API, signing the payment from your wallet underneath. It works with any MCP client that supports stdio transport: Claude Code, Cline, Continue, and others.</p>

<h2>Framework adapters</h2>

<p>Beyond MCP, we publish framework-specific adapters for direct integration: OpenAI, Anthropic SDK, Vercel AI SDK, LangChain, LlamaIndex, Google ADK, OpenAI Agents, and AWS Strands. Each adapter wraps Agent402 tools in the framework's native tool format, so you can drop them into existing agent code without protocol translation.</p>

<p>All adapters and the MCP package are open source and published on npm. Check the <a href="${REPO_URL}">GitHub repo</a> for the latest versions.</p>`,
  },
  // A post about a switched feature carries shownWhen: while it reads false the
  // post is left out of the blog list, the feed and the sitemap, and its page
  // answers as an unknown post (blogPosts()). Its body is read per request.
  {
    slug: "pay-per-call-by-card-in-claude",
    // Offers credits and the connector sign-in: both switches (src/credits-sales.js).
    shownWhen: creditsConnectorOn,
    metaDescription: "An agent no longer needs a crypto wallet to pay for a live page or today's rates.",
    date: "2026-12-15",
    title: "Pay per call by card, inside Claude",
    excerpt: "An agent no longer needs a crypto wallet to pay for a live page or today's rates.",
    get body() {
      return `<p>An agent no longer needs a crypto wallet to pay for a live page or today's rates.</p>

<p>Add <code>https://agent402.tools/mcp/credits</code> as a custom connector in Claude. Claude opens our sign-in page: enter your email, type the code we send, then choose your credits balance (or buy one by card) and a daily cap. From then on, most of our paid tools are paid from that balance at list price, one call at a time, and the free tools stay free.</p>

<p>A call is debited only when it answers successfully. A refused or failed call costs nothing, and the daily cap is yours to set.</p>

<p>Start at <a href="/credits">agent402.tools/credits</a>, or follow Pay by card on <a href="/start">/start</a>.</p>

<p><small>${esc(CLAUDE_NAME_NOTICE)}</small></p>`;
    },
  },
  {
    slug: "pay-in-bitcoin-over-lightning",
    // Names three wires, so it is shown only while all three are on; the floor
    // is the live Lightning setting (src/lightning-config.js), never typed. The
    // signed-receipt clause reads receiptsServed() (src/receipt-signing.js).
    shownWhen: () => mppLightningEnabled() && x402LnbtcEnabled() && l402Enabled(),
    get metaDescription() { return `Most of our own tools priced ${usdText(lightningMinPriceUsd())} or more now take bitcoin in sats over Lightning, on three wires: MPP's lightning method, x402 exact on lnbtc, and L402.`; },
    date: "2026-12-15",
    title: "Pay in bitcoin over Lightning",
    get excerpt() { return `Most of our own tools priced ${usdText(lightningMinPriceUsd())} or more now take bitcoin in sats over Lightning, on three wires: MPP's lightning method, x402 exact on lnbtc, and L402. You pay before the tool runs; a run that fails is recorded as owed and repaid in sats when you claim it.`; },
    get body() {
      return `<p>Most of our own tools priced ${esc(usdText(lightningMinPriceUsd()))} or more now take bitcoin in sats over Lightning, on three wires: MPP's <code>lightning</code> method, x402 <code>exact</code> on <code>lnbtc</code>, and L402. You pay before the tool runs; a run that fails is recorded as owed and repaid in sats when you claim it.</p>

<p>What you need: a Lightning wallet your client can pay invoices from. The 402 carries the invoice; your client pays it and sends the request again with the proof.</p>

<p>Prices are the list prices, converted to whole sats at the current rate${receiptsServed() ? ", and a successful direct call carries the same signed receipt" : ""}.</p>

<p>How to pay, and which routes take sats: <a href="/lightning">agent402.tools/lightning</a>.</p>`;
    },
  },
  {
    slug: "weather-for-agents-and-many-calls",
    // The session sentence needs the public MPP session offer, and the /pricing
    // sentence names prepaid credits, so both are read.
    shownWhen: () => !!mppSessionOfferPublic() && creditsSalesEnabled(),
    metaDescription: "An agent rarely needs \"the temperature\". It needs to know which of its sites are forecast to see frost, heavy rain or high gusts this week.",
    date: "2026-12-15",
    title: "Weather for agents, and one payment for many calls",
    excerpt: "An agent rarely needs \"the temperature\". It needs to know which of its sites are forecast to see frost, heavy rain or high gusts this week. The weather risk brief reads the week ahead for many sites in one call, scores each one and ranks them. Current conditions anywhere are one call too, from our API or the hosted MCP connector.",
    get body() {
      return `<p>An agent rarely needs "the temperature". It needs to know which of its sites are forecast to see frost, heavy rain or high gusts this week. The weather risk brief reads the week ahead for many sites in one call, scores each one and ranks them. Current conditions anywhere are one call too, from our API or the hosted MCP connector.</p>

<p>If your agent checks the weather every few minutes, paying one signature per call is the wrong shape. One payment can cover many calls: an MPP session on Tempo takes one deposit and a signed voucher per call, counted only when the call answers 200. <a href="/pricing">/pricing</a> lists each way that is on, from sessions to prepaid credits.</p>

<p>Start at <a href="/weather">agent402.tools/weather</a>.</p>

<p><small>${creditHtml(ATTRIBUTIONS["open-meteo-copernicus-geonames"])}</small></p>`;
    },
  },
];

/** The posts this server lists: every post whose switch, if it has one, is on. */
export const blogPosts = () => BLOG_POSTS.filter((p) => !p.shownWhen || p.shownWhen());

export const BLOG_FEED_PATH = "/blog.xml";
/** The blog as an RSS 2.0 feed: one item per post, newest first, each linking
 *  its own page, dated by the date the post prints. */
export function blogRss(baseUrl) {
  const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const items = blogPosts().sort((a, b) => b.date.localeCompare(a.date)).map((p) =>
    `  <item>
    <title>${xmlEsc(p.title)}</title>
    <link>${baseUrl}/blog/${xmlEsc(p.slug)}</link>
    <guid isPermaLink="true">${baseUrl}/blog/${xmlEsc(p.slug)}</guid>
    <pubDate>${new Date(p.date + "T12:00:00Z").toUTCString()}</pubDate>
    <description>${xmlEsc(p.excerpt)}</description>
  </item>`
  ).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>Agent402 Blog</title>
  <link>${baseUrl}/blog</link>
  <description>News, deep-dives and announcements from the Agent402 project.</description>
  <language>en</language>
  <atom:link href="${baseUrl}${BLOG_FEED_PATH}" rel="self" type="application/rss+xml"/>
${items}
</channel>
</rss>`;
}

export function blogIndex(baseUrl) {
  const canonical = `${baseUrl}/blog`;
  const pageTitle = "Blog - Agent402";
  const pageDesc = "News, deep-dives, and announcements from the Agent402 project: tools, models, x402 payments, and MCP integrations for autonomous agents.";

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Blog",
    name: pageTitle,
    description: pageDesc,
    url: canonical,
    isPartOf: { "@id": `${baseUrl}/#website` },
    blogPost: blogPosts().map((p) => ({
      "@type": "BlogPosting",
      headline: p.title,
      ...articleDates(`/blog/${p.slug}`, { published: p.date }),
      url: `${baseUrl}/blog/${p.slug}`,
      image: `${baseUrl}/card.png`,
      description: p.excerpt,
    })),
  };

  const cards = blogPosts()
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((p) => `
      <a href="/blog/${esc(p.slug)}" class="blog-card ml-card">
        <span class="blog-date">${esc(p.date)}</span>
        <h2>${esc(p.title)}</h2>
        <p class="blog-excerpt">${esc(p.excerpt)}</p>
        <span class="blog-read">Read more</span>
      </a>`)
    .join("\n");

  const extraCss = `
.bl-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6);}
.bl-eyebrow{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-2);}
.bl-desc{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-3h);max-width:var(--measure);}
.bl-rss{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);text-decoration:none;display:inline-block;margin-bottom:var(--sp-6);}
.bl-rss:hover{text-decoration:underline;}
.blog-card{transition:border-color var(--dur-fast);}
.blog-card:hover{border-color:var(--accent);}
.blog-date{display:inline-block;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-1);}
.blog-card h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-lg);line-height:1.15;letter-spacing:-.02em;margin:var(--sp-1) 0 var(--sp-3);color:var(--ink);}
.blog-excerpt{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-3h);}
.blog-read{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);font-weight:700;}
`;

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Blog", "/blog"]]);
  const body = `<div class="bl-wrap">
  ${crumbs.nav}
  <section>
  <div class="bl-eyebrow">$ GET /blog</div>
  <h1 class="ml-h1-display">Blog</h1>
  <p class="bl-desc">${esc(pageDesc)}</p>
  <a class="bl-rss" href="${BLOG_FEED_PATH}">RSS feed</a>
  </section>
  <section>
  <div class="blog-grid ml-grid ml-grid-2">
${cards}
  </div>
  </section>
</div>
${ledgerFooterCompact()}`;

  return ledgerShell({ title: pageTitle, description: pageDesc, canonical, baseUrl, activePath: "/blog", jsonLd: [jsonLd, crumbs.ld], extraCss, body });
}

export function blogPost(baseUrl, slug) {
  const post = blogPosts().find((p) => p.slug === slug);
  if (!post) return null;

  const canonical = `${baseUrl}/blog/${post.slug}`;
  // The blog suffix rides only when the whole title fits the search bar.
  const pageTitle = fitTitle([`${post.title} - Agent402 Blog`, post.title], META_TITLE_MAX);

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Blog", "/blog"], [post.title, `/blog/${post.slug}`]]);
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: post.title,
    description: post.excerpt,
    datePublished: post.date,
    url: canonical,
    author: siteOrgRef(baseUrl),
    publisher: siteOrgRef(baseUrl),
    isPartOf: { "@type": "Blog", name: "Agent402.Tools Blog", url: `${baseUrl}/blog` },
  };

  const extraCss = `
.bp-wrap{max-width:760px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);}
.bp-eyebrow{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-2);}
.bp-date{display:inline-block;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-1);}
.bp-wrap h1{font-family:var(--font-body);font-weight:800;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:var(--sp-1) 0 var(--sp-6);color:var(--ink);}
.post-body{font-size:var(--fs-prose);line-height:1.6;color:var(--muted);}
.post-body h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);line-height:1.1;letter-spacing:-.02em;color:var(--ink);margin:var(--sp-6) 0 var(--sp-3);}
.post-body p{margin:0 0 var(--sp-4);}
.post-body ul,.post-body ol{margin:0 0 var(--sp-4);padding-left:var(--sp-5);}
.post-body li{margin-bottom:var(--sp-1);}
.post-body blockquote{margin:0 0 var(--sp-4);padding-left:var(--sp-4);border-left:3px solid var(--accent);}
.post-body blockquote p{margin:0;}
.post-body strong{color:var(--ink);}
.post-body code{font-family:var(--font-mono);font-size:var(--fs-sm);background:var(--card);border:1px solid var(--hairline);padding:var(--sp-0h) var(--sp-1);border-radius:var(--radius);}
.post-body a{color:var(--accent);text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px;}
.post-body a:hover{text-decoration:underline;}
.bp-back{display:inline-block;margin:var(--sp-5) 0 -4px;padding:var(--sp-1) 0;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);text-decoration:none;font-weight:700;}
.bp-back:hover{text-decoration:underline;}
`;

  const body = `<div class="bp-wrap ml-col">
  ${crumbs.nav}
  <span class="bp-date">${esc(post.date)}</span>
  <h1>${esc(post.title)}</h1>
  <div class="post-body">
    ${wrapCodeBlocks(decideLive() ? post.body : post.body.replaceAll('href="/decide"', 'href="/docs/Decide"'))}
  </div>
  <a href="/blog" class="bp-back">Back to blog</a>
</div>
${ledgerFooterCompact()}`;

  return ledgerShell({ title: pageTitle, description: firstFit([post.metaDescription, post.excerpt]) || post.excerpt, canonical, baseUrl, activePath: "/blog", jsonLd: [jsonLd, crumbs.ld], extraCss, body, article: articleDates(`/blog/${post.slug}`, { published: post.date }) });
}

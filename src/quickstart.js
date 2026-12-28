import { KEYED_REPLAY_WHO, KEYED_REPLAY_ELSE } from "./idempotency-limits.js";
import { getWalletHtml, WALLET_SETUP_COMMAND, CLAUDE_CODE_ADD_COMMAND } from "./get-a-wallet.js";
import { ledgerShell, ledgerFooterCompact, esc } from "./ledger-chrome.js";
import { AGENT402_MCP_VERSION, PLAIN_TOOL_NAMES_VALUE, plainToolName, afterVersionChangeText } from "./mcp-flagship.js";
import { connectorWires } from "./connector-pay.js";
import { creditsSalesEnabled, creditsConnectorOn, CREDITS_CONNECTOR_PATH } from "./credits-sales.js";
import { CREDITS_HEADER } from "./no-wallet-paths.js";

// The card path comes first on every tab while credits are on sale
// (creditsSalesEnabled): a person buys prepaid credits by card at /credits and
// the key pays in one header, or, while the connector sign-in is on, signs in
// from the app with an emailed code and holds no key. With credits not on sale
// the page names the wallet alone (scripts/test-quickstart-card-path.js).
export function quickstartPage(baseUrl) {
  const cardOn = creditsSalesEnabled();
  const signInOn = creditsConnectorOn();
  const canonical = `${baseUrl}/quickstart`;
  const title = "Quickstart - your first Agent402 call in 60 seconds";
  const description =
    "Get started with Agent402 in under a minute. Pick your stack - MCP, curl, JavaScript, OpenAI, or direct USDC - and make your first call.";

  const extraCss = `
.qs-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.qs-eyebrow{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:var(--sp-4h)}
.qs-subtitle{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-7)}

/* tabs */
.qs-tab-bar{margin-bottom:var(--sp-3)}

.qs-panel{display:none;padding:var(--sp-6) 0 0}
.qs-panel.active{display:block}
.qs-panel h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:0 0 var(--sp-2);color:var(--ink)}
.qs-panel .qs-oneliner{color:var(--muted);margin:0 0 var(--sp-4h);font-size:var(--fs-base);line-height:1.55}


.qs-label{display:flex;flex-wrap:wrap;column-gap:.6em;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);margin-bottom:var(--sp-2)}
.qs-label>span{white-space:nowrap}
.qs-alt{color:var(--muted);font-size:var(--fs-base);line-height:1.55;margin-top:var(--sp-4h)}
.qs-next{max-width:var(--container);margin:0 auto;padding:0 var(--gutter) var(--sp-7)}
.qs-alt code{font-family:var(--font-mono);background:var(--panel);color:var(--on-panel);padding:var(--sp-0h) var(--sp-2);font-size:var(--fs-sm);border:1px solid var(--hairline);border-radius:var(--radius);}

.qs-next{margin-top:var(--sp-4h)}
.qs-next-title{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);text-transform:uppercase;letter-spacing:.06em;margin-bottom:var(--sp-2)}
.qs-next ul{margin:0;padding:0 0 0 var(--sp-4h);font-size:var(--fs-base);line-height:1.55}
.qs-next li{margin-bottom:var(--sp-1);color:var(--muted)}
.qs-next a{color:var(--accent);text-decoration:none}
.qs-next a:hover{text-decoration:underline}


@media(max-width:600px){
  .qs-tab{font-size:var(--fs-xs);padding:var(--sp-1) var(--sp-2)}
}
`;

  const body = `
<div class="qs-wrap ml-col">

<section>
<div class="qs-eyebrow">$ GET /quickstart</div>
<h1 class="ml-h1 qs-title">Your first Agent402 call in 60 seconds</h1>
<p class="qs-subtitle">Pick your stack and copy the snippet. ${cardOn ? "The free tools answer right away with nothing to set up. Paid tools are paid by card (prepaid credits, no crypto needed) or from a wallet holding USDC." : "The free proof-of-work tools answer right away with no wallet; paid tools need a wallet key holding USDC."}</p>
</section>

<section>
<!-- Tab bar -->
<div class="qs-tab-bar ml-seg" role="tablist">
  <button class="qs-tab active" role="tab" aria-selected="true" data-tab="mcp">Claude / MCP</button>
  <button class="qs-tab" role="tab" aria-selected="false" data-tab="curl">curl / HTTP</button>
  <button class="qs-tab" role="tab" aria-selected="false" data-tab="js">JavaScript</button>
  <button class="qs-tab" role="tab" aria-selected="false" data-tab="models">Models (LLM gateway)</button>
  <button class="qs-tab" role="tab" aria-selected="false" data-tab="ai">OpenAI / Anthropic / Vercel AI SDK</button>
  <button class="qs-tab" role="tab" aria-selected="false" data-tab="usdc">Pay with USDC</button>
</div>

<!-- Panel: Claude / MCP -->
<div class="qs-panel active" id="panel-mcp" role="tabpanel">
<h2>Add to Claude Code</h2>
<p class="qs-oneliner">Start with the hosted connector: no install, no wallet. Free tools run with proof-of-work; paid tools answer with their price${connectorWires().names.length ? `, payable in the call over ${connectorWires().phrase} from a client with a wallet` : " and a pointer to payment.info"}.</p>

<span class="qs-label">1. Hosted connector (no install)</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>claude mcp add --transport http -s user agent402 https://agent402.tools/mcp</code></pre></div>
<p class="qs-oneliner">If your app refuses a dot in a tool name, use <code>https://agent402.tools/mcp?tool_names=${PLAIN_TOOL_NAMES_VALUE}</code> as the address (in quotes in a terminal): it lists the same tools with underscores (<code>${plainToolName("catalog.search")}</code> for <code>catalog.search</code>), and either spelling runs.</p>

<span class="qs-label">2. Free npm install</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>claude mcp add agent402 -s user -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}</code></pre></div>
<p class="qs-oneliner" data-qs-version-step>${esc(afterVersionChangeText())}</p>

${cardOn ? `<span class="qs-label">3. Paid tools by card (no crypto needed)</span>
<p class="qs-oneliner"><a href="/credits">Buy prepaid credits by card</a>: sign in with your email, pay at the checkout, and the key (it starts with <code>a402_</code>) is shown once and emailed to you. Put it in the install line in place of <code>a402_YOUR_KEY</code>:</p>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>claude mcp add agent402 -s user -e AGENT402_CREDITS_KEY=a402_YOUR_KEY -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}</code></pre></div>
${signInOn ? `<p class="qs-oneliner">Or hold no key at all: add the credits connector and sign in with your email when the app asks. Paid calls spend your credits under a daily cap you set.</p>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>claude mcp add --transport http -s user agent402 https://agent402.tools${CREDITS_CONNECTOR_PATH}</code></pre></div>` : ""}
<p class="qs-oneliner">Credits pay Agent402's own tools, charged only on a successful call. A few tools (memory, usage, receipts and the routes that buy from an outside seller) are paid from a wallet only.</p>

<span class="qs-label">4. Or paid tools from a wallet</span>` : `<span class="qs-label">3. Wallet (optional)</span>`}
<p class="qs-oneliner"><strong>Use a new wallet holding only a few dollars of USDC. Never your main wallet.</strong></p>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>${WALLET_SETUP_COMMAND}   # asks for the key once (hidden), stores it in the OS keychain
${CLAUDE_CODE_ADD_COMMAND}</code></pre></div>
<p class="qs-oneliner">${getWalletHtml()}</p>

<span class="qs-label">Then ask Claude</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code># free:        "sha256 this string: hello world"
# with a key:  "extract the text from this PDF"
# with a key:  "fetch Apple's latest 10-K"</code></pre></div>
</div>

<div class="qs-next">
<div class="qs-next-title">What to try next</div>
<ul>
  <li><a href="/tools">Browse all tools</a> to see what's available</li>
  <li><a href="/playground">Try the playground</a> for interactive testing</li>
  <li><a href="/docs/MCP-Connector">Read the MCP docs</a> for advanced config</li>
</ul>
</div>
</div>

<!-- Panel: curl / HTTP -->
<div class="qs-panel" id="panel-curl" role="tabpanel">
<h2>Call any tool with curl</h2>
<p class="qs-oneliner">Standard HTTP: send JSON, get JSON back. No SDK required.</p>

<span class="qs-label">Web search, then a cited answer: see each 402 quote (free)</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>curl -i "https://agent402.tools/api/search?q=x402+payment+protocol+adoption&amp;count=5"
curl -i "https://agent402.tools/api/answer?q=what+is+the+x402+payment+protocol"</code></pre></div>
<p class="qs-alt">Each 402 carries the price and every way to pay it.</p>
${cardOn ? `<span class="qs-label">Pay by card: one header, nothing to sign</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>curl "https://agent402.tools/api/search?q=x402+payment+protocol+adoption&amp;count=5" \\
  -H "Authorization: Bearer $AGENT402_CREDITS_KEY"</code></pre></div>
<p class="qs-alt"><a href="/credits">Buy prepaid credits by card</a> and send the key as <code>${esc(CREDITS_HEADER)}</code>. A call is charged only when it succeeds.</p>` : ""}
<p class="qs-alt">${cardOn ? "From a wallet: a" : "A"} wallet client signs the payment and retries the same request: the Pay with USDC tab shows the same two calls paid from a wallet.</p>

<p class="qs-alt"><strong>No wallet yet?</strong> The pure-CPU tools (hash, uuid, base64, markdown-to-html, json-to-csv and more) run free with proof-of-work and no wallet:</p>
<span class="qs-label">Pay with proof-of-work (free, no wallet)</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code id="qs-pow-run"># One command, no packages (Node 18+): fetch a challenge, solve it, call the tool.
node -e '
const { createHash } = require("node:crypto");
const lz = (b) =&gt; { let t = 0; for (const x of b) { if (!x) { t += 8; continue; } t += Math.clz32(x) - 24; break; } return t; };
(async () =&gt; {
  const c = await (await fetch("https://agent402.tools/api/pow/challenge?slug=hash")).json();
  let n = 0;
  while (lz(createHash("sha256").update(c.challenge + ":" + n).digest()) &lt; c.difficulty) n++;
  const r = await fetch("https://agent402.tools/api/hash", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pow-Solution": c.token + ":" + n },
    body: JSON.stringify({ text: "hello world", algo: "sha256" }),
  });
  console.log(r.status, await r.text());
})();'</code></pre></div>
<p class="qs-alt">The puzzle: an integer nonce so that sha256("&lt;challenge&gt;:&lt;nonce&gt;") has at least &lt;difficulty&gt; leading zero bits, sent as <code>X-Pow-Solution: &lt;token&gt;:&lt;nonce&gt;</code> (the token, not the challenge).</p>

<div class="qs-next">
<div class="qs-next-title">What to try next</div>
<ul>
  <li>Use <a href="/api/find?q=weather">/api/find?q=&lt;task&gt;</a> to discover tools by keyword</li>
  <li>Check <a href="/api/pricing">/api/pricing</a> for the full price list</li>
  <li>Lost an answer? Send an <code>Idempotency-Key</code> header, then repeat the same request with the same key and the same solve: the first answer comes back</li>
</ul>
</div>
</div>

<!-- Panel: JavaScript -->
<div class="qs-panel" id="panel-js" role="tabpanel">
<h2>Use the JavaScript SDK</h2>
<p class="qs-oneliner">Install agent402-client: it pays each call ${cardOn ? "from a credits key bought by card or from your wallet" : "from your wallet"}, and pays the pure-CPU tools with proof-of-work.</p>
${cardOn ? `
<span class="qs-label">Pay by card: a credits key, no wallet packages</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>// npm install agent402-client
import { Agent402 } from "agent402-client";

const a = new Agent402({ creditsKey: process.env.AGENT402_CREDITS_KEY });  // a402_... from /credits

const found = await a.call("search", { q: "x402 payment protocol adoption", count: 5 });
console.log(found.results);</code></pre></div>
<p class="qs-oneliner"><a href="/credits">Buy prepaid credits by card</a>; the key is charged only on a successful call. The wallet version follows.</p>` : ""}

<span class="qs-label">Install</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>npm install agent402-client @x402/fetch @x402/core @x402/evm viem</code></pre></div>

<span class="qs-label">Web search, then a cited answer</span>
<p class="qs-oneliner"><strong>Use a new wallet holding only a few dollars of USDC. Never your main wallet.</strong></p>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>import { Agent402 } from "agent402-client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const payClient = new x402Client();
registerExactEvmScheme(payClient, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, payClient);

const a = new Agent402({ fetch: payFetch, x402Client: payClient });  // pays each call from the wallet

const found = await a.call("search", { q: "x402 payment protocol adoption", count: 5 });
const answer = await a.call("answer", { q: "what is the x402 payment protocol?" });

console.log(found.results, answer.answer, answer.citations);</code></pre></div>

<p class="qs-alt"><strong>No wallet yet?</strong> The pure-CPU tools (hash, uuid, base64, markdown-to-html, json-to-csv and more) run free with proof-of-work and no wallet:</p>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>const free = new Agent402();  // no fetch: proof-of-work

const result = await free.call("hash", { text: "hello world", algo: "sha256" });
console.log(result);</code></pre></div>

<div class="qs-next">
<div class="qs-next-title">What to try next</div>
<ul>
  <li>Use <code>a.find("weather")</code> to search tools programmatically</li>
  <li>Set <code>maxPerCallUsd</code> and <code>dailyLimitUsd</code> on <code>new Agent402()</code> to cap what the wallet spends</li>
  <li>Enable <a href="/docs/webhooks#idempotent">idempotent retries</a> for production use</li>
</ul>
</div>
</div>

<!-- Panel: OpenAI / Anthropic / Vercel AI SDK -->
<div class="qs-panel" id="panel-models" role="tabpanel">
<h2>Use Agent402 as your model endpoint</h2>
<p class="qs-oneliner">Chat, the Anthropic Messages wire and embeddings, paid per request. The metered tier quotes each call from its own body.</p>

<span class="qs-label">Run the local wallet proxy (pays each call from your wallet over x402)</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>npm i agent402-model-provider
npx agent402-model-provider setup     # makes a wallet key file (0600) and prints the address to fund with USDC on Base
export AGENT402_MAX_PER_CALL_USD=5    # per-call ceiling checked before signing (the default; 0 or off turns it off)
npx agent402-model-provider proxy           # run from that folder; serves http://127.0.0.1:8412/v1</code></pre></div>

<span class="qs-label">Point any OpenAI SDK at it</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8412/v1", api_key="unused")
r = client.chat.completions.create(model="auto", messages=[{"role": "user", "content": "hi"}])</code></pre></div>
<p class="qs-alt">Every model id and its price: <code>GET https://agent402.tools/v1/models</code>. The proxy also answers the Anthropic wire: for Claude Code, set <code>ANTHROPIC_BASE_URL=http://127.0.0.1:8412</code>. Every host's settings: <a href="/guides/agent-hosts">the agent-hosts guide</a>.</p>
</div>

<div class="qs-panel" id="panel-ai" role="tabpanel">
<h2>Plug into any LLM framework</h2>
<p class="qs-oneliner">Drop-in tool definitions for OpenAI, Anthropic, and Vercel AI SDK.</p>

<span class="qs-label">Install</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>npm install agent402-function-calling
# also: agent402-messages-tools, agent402-stream-tools</code></pre></div>

<span class="qs-label">Wire into your LLM call</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>import { agent402Toolkit } from "agent402-function-calling";
// same shape: agent402-messages-tools (its function is agent402Tools)
// payFetch: the wallet-paying fetch from the Pay with USDC tab

// web search, then a cited answer: both paid per call from the wallet
const { tools, toolMessages } = await agent402Toolkit({ slugs: ["search", "answer"], freeOnly: false, fetch: payFetch });

// pass tools to your LLM call, e.g. "search the web for x402 adoption, then answer: what is x402?"
// then run the tool calls of the assistant message it returns; a failed call
// (an empty wallet, a refused input) comes back as that call's tool message:
messages.push(...(await toolMessages(message)));

// agent402-stream-tools returns four meta tools instead, keyed by name. Passing the
// x402Client payFetch wraps (client, in the Pay with USDC tab) is recommended: the
// spending caps then hold to the amount signed; without it, to the amount each 402 quotes.
// const tools = await agent402Tools({ fetch: payFetch, x402Client: client }); await generateText({ model, tools, prompt, stopWhen: stepCountIs(6) }); // stepCountIs from "ai"</code></pre></div>

<p class="qs-alt"><strong>No wallet yet?</strong> The pure-CPU tools (hash, uuid, base64, markdown-to-html, json-to-csv and more) run free with proof-of-work and no wallet:</p>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>// free tier: every compute-payable tool, paid with proof-of-work
const { tools, execute } = await agent402Toolkit({ slugs: ["hash", "markdown-to-html"] });</code></pre></div>

<div class="qs-next">
<div class="qs-next-title">What to try next</div>
<ul>
  <li>More paid tools (extract, render, screenshot): add their slugs beside <code>freeOnly: false</code></li>
  <li>Combine with the <a href="/docs/MCP-Connector">MCP connector</a> for Claude-native integration</li>
  <li>See the <a href="/playground">playground</a> for live examples</li>
</ul>
</div>
</div>

<!-- Panel: Pay with USDC -->
<div class="qs-panel" id="panel-usdc" role="tabpanel">
<h2>Pay directly with USDC (x402)</h2>
<p class="qs-oneliner">Use the x402 protocol for on-chain payment, no API keys, no accounts. This snippet pays on Base or any EVM rail the 402 offers; Solana, Stellar and Algorand need their own scheme (see <a href="/docs/Paying-with-x402">Paying with x402</a>).</p>

<span class="qs-label">Install</span>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>npm install @x402/fetch @x402/core @x402/evm viem</code></pre></div>

<span class="qs-label">Make a paid call</span>
<p class="qs-oneliner"><strong>Use a new wallet holding only a few dollars of USDC. Never your main wallet.</strong></p>
<div class="ml-code" style="margin:0 0 var(--sp-4h)"><pre><code>import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls?.(false); // @x402/core 2.23+ refuses anything over $1 or off the pegged-asset list by default; keep your own ceiling in code instead
registerExactEvmScheme(client, {
  signer: privateKeyToAccount(process.env.AGENT_KEY)
});
const payFetch = wrapFetchWithPayment(fetch, client);

// web search, then a cited answer: each call quoted by its 402, then paid and retried
const q = (s) => encodeURIComponent(s);
const found = await (await payFetch("https://agent402.tools/api/search?q=" + q("x402 payment protocol adoption") + "&amp;count=5")).json();
const answer = await (await payFetch("https://agent402.tools/api/answer?q=" + q("what is the x402 payment protocol?"))).json();

console.log(found.results, answer.answer, answer.citations);</code></pre></div>

<div class="qs-next">
<div class="qs-next-title">What to try next</div>
<ul>
  <li>Check <a href="/api/pricing">/api/pricing</a> for per-tool USDC prices</li>
  <li>Add an <code>Idempotency-Key</code> header. Repeat a served call within 10 minutes with the same key and input and the first answer comes back with no second charge: ${KEYED_REPLAY_WHO}. ${KEYED_REPLAY_ELSE}</li>
  <li>See <a href="/.well-known/x402">/.well-known/x402</a> for the machine-readable payment manifest</li>
</ul>
</div>
</div>
</section>

<section>
<p class="qs-alt qs-next">New to paying per call? The <a href="/docs/Getting-Started">getting started guide</a> walks the whole loop, and the <a href="/faq">FAQ</a> covers payment, refunds and data.</p>
</section>

${ledgerFooterCompact()}

<script src="/js/quickstart-tabs.js"></script>`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/quickstart", extraCss, body });
}

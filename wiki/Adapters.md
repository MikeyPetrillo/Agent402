# Adapters

> **Payment wires:** paid endpoints accept **x402** and **MPP** (Machine Payments Protocol) on the same 402 (`/api/pricing` marks the few exceptions); see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

If your agent isn't an MCP client, there's an npm package that turns the Agent402 catalog into native tool objects for your framework, with payment handled underneath (proof-of-work for free tools, USDC via x402 for paid-only).

| Stack | npm package | Returns |
|---|---|---|
| OpenAI function-calling (chat.completions / Responses) | [`agent402-function-calling`](https://www.npmjs.com/package/agent402-function-calling) | `tools[]` for the `tools:` param |
| Anthropic Messages API (`tool_use`) | [`agent402-messages-tools`](https://www.npmjs.com/package/agent402-messages-tools) | `tools[]` for the `tools:` param |
| Vercel AI SDK (`streamText` / `generateText`) | [`agent402-stream-tools`](https://www.npmjs.com/package/agent402-stream-tools) | `Record<name, tool()>` (four meta tools) |
| LangChain JS / LangGraph | [`agent402-structured-tools`](https://www.npmjs.com/package/agent402-structured-tools) | `DynamicStructuredTool[]` (four meta tools) |
| LlamaIndex TS | [`agent402-function-tools`](https://www.npmjs.com/package/agent402-function-tools) | `FunctionTool[]` |
| elizaOS | [`agent402-actions-plugin`](https://www.npmjs.com/package/agent402-actions-plugin) | a `Plugin` with `AGENT402_FIND` / `AGENT402_CALL` / `AGENT402_ABOUT` actions and an `AGENT402` provider |
| Coinbase AgentKit (CDP, Privy, ZeroDev, viem wallets) | [`agent402-action-provider`](https://www.npmjs.com/package/agent402-action-provider) | an `ActionProvider` for `AgentKit.from({ actionProviders })` |
| GAME framework (`@virtuals-protocol/game`) | [`agent402-worker-functions`](https://www.npmjs.com/package/agent402-worker-functions) | a `GameWorker` of `GameFunction`s (search / find / call / about plus the flagship tools) |
| GAME framework **Python** (`game-sdk`) | [`agent402-worker-functions`](https://pypi.org/project/agent402-worker-functions/) (PyPI) | a `WorkerConfig` of game_sdk `Function`s from `agent402_worker_config()` |
| Strands Agents | [`agent402-agent-loop-tools`](https://www.npmjs.com/package/agent402-agent-loop-tools) | `StrandsTool[]` for `new Agent({ tools })` |
| Google ADK (Agent Development Kit) | [`agent402-dev-kit-tools`](https://www.npmjs.com/package/agent402-dev-kit-tools) | `FunctionTool[]` (four meta tools) |
| OpenAI Agents SDK | [`agent402-runner-tools`](https://www.npmjs.com/package/agent402-runner-tools) | `tool()` instances for `new Agent({ tools })` (four meta tools) |
| LangChain **Python** / CrewAI | [`agent402-structured-tools`](https://pypi.org/project/agent402-structured-tools/) (PyPI) | `StructuredTool[]` from `Agent402Toolkit.get_tools()`: four meta-tools (find / route / call / about), not one per slug |

Renamed packages (same API; each earlier name's last release forwards to its new name): `agent402-openai-tools` is now `agent402-function-calling`, `agent402-anthropic-tools` is now `agent402-messages-tools`, `agent402-ai-sdk` is now `agent402-stream-tools`, `agent402-langchain` is now `agent402-structured-tools` (npm and PyPI), `agent402-llamaindex` is now `agent402-function-tools`, `agent402-google-adk` is now `agent402-dev-kit-tools`, `agent402-strands` is now `agent402-agent-loop-tools`, `agent402-agentkit` is now `agent402-action-provider`, `agent402-openai-agents` is now `agent402-runner-tools`, `elizaos-plugin-agent402` is now `agent402-actions-plugin`, `agent402-openclaw` is now `agent402-model-provider`.

Sources live at [`adapters/`](https://github.com/MikeyPetrillo/Agent402/tree/main/adapters).

> Already a Claude/MCP user? Use the hosted [[MCP Connector]]: it's the better path. Adapters are for direct API integrations where MCP isn't available.

## Two shapes

The adapters come in two shapes.

**Catalog tools** (`agent402-function-calling`, `agent402-messages-tools`, `agent402-function-tools`, `agent402-agent-loop-tools`) turn catalog tools into native tool objects, one per slug. By default they return a small set, far below the tool-list caps many model hosts set: `catalog_search`, `catalog_find` and `catalog_call`, plus the flagship tools the hosted MCP connector lists. `catalog_call` runs any other catalog tool by slug. `slugs` lists exactly the tools you pick, and `fullCatalog: true` lists every catalog tool (opt-in: many model hosts cap or degrade a long tool list):

```ts
agent402Tools(opts?: {
  baseUrl?: string;       // default "https://agent402.tools"
  slugs?: string[];       // exactly these tool slugs instead of the default set
  fullCatalog?: boolean;  // every catalog tool instead of the default set (opt-in)
  freeOnly?: boolean;     // only compute-payable tools; default true with no way to pay, and for fullCatalog
  fetch?: typeof fetch;   // an @x402/fetch-wrapped fetch for paid tools over x402, passed with x402Client
  x402Client?: x402Client; // the @x402/core client that fetch wraps, so the spending caps hold to what it signs (needed for x402 payments while a cap is set)
  mppClient?: Mppx;        // an mppx client (or a signer with createCredential): MPP charges paid inside the caps (needed for MPP payments while a cap is set)
}): Promise<{
  tools: <framework-shape>;
  execute: (name, args) => Promise<unknown>;   // pays under the hood
  client: Agent402;                            // raw buyer SDK (find()/call()/clearCache())
}>
```

`agent402-function-calling` names this function `agent402Toolkit`; the other packages name it `agent402Tools`.

With a credits key or a wallet set, a `slugs` list keeps the paid tools you name (such as `extract` or `render`). With neither, or with `freeOnly: true`, only the compute-payable ones stay, and a warning names each slug left out. A tool with `creditsPay: false` in `GET /api/pricing` takes a wallet only. To pay from a wallet, pass a paying `fetch` and its `x402Client`, or an `mppClient` (an mppx client, for MPP). A standalone `agent402Execute({ baseUrl, fetch, x402Client, mppClient })` is also exported if you built your tool list a different way and just want the payment-aware executor.

**Meta tools** (`agent402-stream-tools`, `agent402-structured-tools`, `agent402-dev-kit-tools`, `agent402-runner-tools`) register four tools instead of one per slug: `agent402_find` (resolve a task to a catalog tool), `agent402_route` (the cross-seller router), `agent402_call` (call any tool by slug, paying underneath) and `agent402_about` (the service manifest). The model picks the slug at run time:

```ts
agent402Tools(opts?: {
  baseUrl?: string;       // default "https://agent402.tools"
  fetch?: typeof fetch;   // an @x402/fetch-wrapped fetch for paid tools over x402, passed with x402Client
  x402Client?: x402Client; // the @x402/core client that fetch wraps, so the spending caps hold to what it signs (needed for x402 payments while a cap is set)
  mppClient?: Mppx;        // an mppx client (or a signer with createCredential): MPP charges paid inside the caps (needed for MPP payments while a cap is set)
  maxPerCallUsd?: number | "off"; // ceiling on one paid call (default 5; 0 or "off" turns it off)
  dailyLimitUsd?: number; // opt-in rolling 24-hour total for paid calls
}): Promise<<framework-shape>>   // the tools themselves: an object keyed by name (AI SDK) or an array
```

The meta-tool adapters hold every paid call to their spending caps (`maxPerCallUsd` is set by default). Under a cap they pay themselves, over their own fetch: an x402 offer through `x402Client` (the `@x402/core` client) and an MPP charge through `mppClient` (an `mppx` client, or any signer with `createCredential(response)`), each held to the amount signed; the MPP charge is checked against what the caps leave before the signer runs, so a push-mode signer is called only for a charge within what the caps leave. A capped call is not handed to the payment `fetch`, so a fetch that pays both wires cannot pay an MPP charge outside the caps. A 402 with no signer for it is refused before any payment is sent, with `code: "SPENDING_LIMIT"` and `reason` `"x402-client-required"`, `"mpp-client-required"` or `"payment-client-required"` (both), and a message that names exactly what to pass. `maxPerCallUsd: "off"` (or `0`) with no `dailyLimitUsd` turns the caps off, and the payment fetch then pays as is.

`agent402ToolSpecs(opts)` returns the same four entries as framework-agnostic specs (plain JSON Schema plus an `execute`).

## Pay with a wallet

Every example below runs a web search (`search`) and then a cited answer (`answer`), two paid tools paid per call in USDC. Wrap `fetch` once with `@x402/fetch` and pass it in as `fetch` (the meta-tool adapters take the same option, plus the `client` it wraps as `x402Client`):

```js
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);
```

## OpenAI

```js
import OpenAI from "openai";
import { agent402Toolkit } from "agent402-function-calling";

const openai = new OpenAI();
// web search, then a cited answer: both paid per call through payFetch (above)
const { tools, toolMessages } = await agent402Toolkit({ slugs: ["search", "answer"], freeOnly: false, fetch: payFetch, x402Client: client });

const messages = [{ role: "user", content: "Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?" }];
for (let turn = 0; turn < 4; turn++) {
  const res = await openai.chat.completions.create({ model: "gpt-6-luna", messages, tools });
  const msg = res.choices[0].message;
  messages.push(msg);
  if (!msg.tool_calls?.length) { console.log(msg.content); break; }
  // runs every function call; a failed one (an empty wallet, a refused input) is that call's tool message
  messages.push(...(await toolMessages(msg)));
}
```

**No wallet yet?** The pure-CPU tools (hash, uuid, base64, markdown, JSON and more) run free with proof-of-work and no wallet:

```js
const { tools, execute } = await agent402Toolkit({ slugs: ["hash", "uuid", "json-to-csv"] });   // free tools: nothing to pay with is needed
```

For the Responses API pass `responsesTools` (the same tools in that API's flat shape) from the same toolkit, and answer its `function_call` items with `functionCallOutputs(response)`. A call that fails throws an `Agent402Error` with a `code` (`INSUFFICIENT_FUNDS`, `BAD_INPUT`, `PAYMENT_SETUP_REQUIRED` and so on); the loop helpers hand it to the model as the tool's result.

## Anthropic

```js
import Anthropic from "@anthropic-ai/sdk";
import { agent402Tools } from "agent402-messages-tools";

const anthropic = new Anthropic();
const { tools, toolResults } = await agent402Tools({ slugs: ["search", "answer"], freeOnly: false, fetch: payFetch, x402Client: client });

const messages = [{ role: "user", content: "Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?" }];
for (let turn = 0; turn < 4; turn++) {
  const res = await anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 1024, tools, messages });
  messages.push({ role: "assistant", content: res.content });
  // runs every tool_use block; a failed one (an empty wallet, a refused input) is a tool_result with is_error
  const results = await toolResults(res);
  if (!results.length) { console.log(res.content.find((b) => b.type === "text")?.text); break; }
  messages.push({ role: "user", content: results });
}
```

## Vercel AI SDK

```js
import { generateText, stepCountIs } from "ai";
import { openai } from "@ai-sdk/openai";
import { agent402Tools } from "agent402-stream-tools";

const tools = await agent402Tools({ fetch: payFetch, x402Client: client });   // agent402Tools() alone: the proof-of-work free tier
const { text } = await generateText({
  model: openai("gpt-6-luna"),
  tools,
  stopWhen: stepCountIs(6),
  prompt: "Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?",
});
```

## LangChain JS

```js
import { createAgent } from "langchain";
import { ChatOpenAI } from "@langchain/openai";
import { agent402Tools } from "agent402-structured-tools";

const tools = await agent402Tools({ fetch: payFetch, x402Client: client });   // agent402Tools() alone: the proof-of-work free tier
const agent = createAgent({
  model: new ChatOpenAI({ model: "gpt-6-luna" }),
  tools,
});
const res = await agent.invoke({
  messages: [{ role: "user", content: "Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?" }],
});
```

## LlamaIndex TS

```js
import { agent } from "@llamaindex/workflow";
import { openai } from "@llamaindex/openai";
import { agent402Tools } from "agent402-function-tools";

const { tools } = await agent402Tools({ slugs: ["search", "answer"], freeOnly: false, fetch: payFetch, x402Client: client });
const myAgent = agent({ tools, llm: openai({ model: "gpt-6-luna" }) });
const res = await myAgent.run("Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?");
```

## elizaOS

```json
{ "plugins": ["agent402-actions-plugin"], "settings": { "AGENT402_CREDITS_KEY": "a402_..." } }
```

Three actions: `AGENT402_FIND` (free discovery from a task description), `AGENT402_CALL` (`content.slug` + `content.params`; proof-of-work for the free tier, the credits key or an x402 wallet for paid tools, capped by `AGENT402_MAX_PER_CALL_USD`), `AGENT402_ABOUT`. The `AGENT402` provider tells the agent every turn that the catalog exists and which payment mode is configured. No runtime dependency on `@elizaos/core`. Package: [`agent402-actions-plugin`](https://www.npmjs.com/package/agent402-actions-plugin).

## GAME framework

```js
import { GameAgent } from "@virtuals-protocol/game";
import { agent402Worker } from "agent402-worker-functions";

const worker = await agent402Worker({ walletKey: process.env.AGENT402_WALLET_KEY, dailyLimitUsd: 1 });
const agent = new GameAgent(process.env.GAME_API_KEY, { name: "Researcher", goal: "Answer with live web data", description: "Finds and runs Agent402 tools", workers: [worker] });
```

Four catalog functions, `agent402_search`, `agent402_find`, `agent402_call` and `agent402_about`, plus one function per flagship tool the server lists. Free-tier tools run by proof-of-work with no key; paid tools are paid over x402 in USDC from a fresh spending key made for the agent alone and holding a small balance, under a $5 per-call ceiling by default (checked on the payment that is signed) and the optional daily ceiling. Works with the GAME framework; Agent402 is not affiliated with or endorsed by Virtuals Protocol. The Python SDK (`game-sdk`) gets the same functions from the PyPI package: `pip install "agent402-worker-functions[game]"`, then `agent402_worker_config()` in an `Agent`'s `workers`, paying paid tools through an `x402_fetch` you pass in. Its ceilings hold to the signed amount when you pass `x402_client` (the x402 SDK client, for x402) and `mpp_client` (an MPP signer, for MPP); under a ceiling `x402_fetch` is never used, and a 402 with no signer for it is refused before any payment is sent, naming what to pass (`max_per_call_usd=0` with no `daily_limit_usd` turns the ceilings off).

## Coinbase AgentKit

```ts
import { AgentKit, CdpEvmWalletProvider } from "@coinbase/agentkit";
import { agent402ActionProvider } from "agent402-action-provider";

const walletProvider = await CdpEvmWalletProvider.configureWithWallet({ networkId: "base-mainnet" });
const agentKit = await AgentKit.from({ walletProvider, actionProviders: [await agent402ActionProvider()] });
```

Three actions: `agent402_find` (free discovery), `agent402_call` (pays: proof-of-work for the free tier, x402 USDC on Base signed by the wallet provider for paid tools), `agent402_about`. The signer is derived from the wallet provider the way AgentKit's own x402 provider does it, so CDP, Privy, ZeroDev and viem-backed wallets all pay; live-proven against production with a `ViemWalletProvider` ([tx](https://basescan.org/tx/0x1c0592f73d1f9182ee9bd40eb34d9b6c70b3196814b111589b82df4e79e7fb59)). Package: [`agent402-action-provider`](https://www.npmjs.com/package/agent402-action-provider).

## Strands Agents

```js
import { Agent } from "@strands-agents/sdk";
import { agent402Tools } from "agent402-agent-loop-tools";

const { tools } = await agent402Tools({ slugs: ["search", "answer"], freeOnly: false, fetch: payFetch, x402Client: client });
const agent = new Agent({ tools });
const res = await agent.invoke("Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?");
```

For an agent on [Amazon Bedrock AgentCore](AWS-Bedrock-AgentCore), this adapter embeds a chosen subset of tools in a Strands agent; the hosted `/mcp` connector as a Gateway target is the other way in. Paid tools are paid through the x402-wrapped `fetch` you pass, as in [Pay with a wallet](#pay-with-a-wallet).

## Free tier (no wallet)

On the catalog-tools adapters, `freeOnly: true` (the default for a `slugs` list with no way to pay set) restricts to compute-payable tools, paid with proof-of-work, so no wallet is needed. Leave out `fetch` and list pure-CPU slugs:

```js
const { tools, execute } = await agent402Tools({ slugs: ["hash", "uuid", "json-to-csv"] });
```

On the meta-tool adapters, `agent402Tools()` with no `fetch` gives the same four tools; `agent402_call` then pays the pure-CPU tools with proof-of-work. The rest of the paid catalog (browser, network, memory) is reached the same way as the examples above: `freeOnly: false` plus a paying `fetch` on the catalog-tool adapters, and a paying `fetch` plus its `x402Client` on the meta-tool adapters.

## Self-hosted catalog

Point at your own Agent402 instance:

```js
const { tools } = await agent402Tools({ baseUrl: "https://agent402.example.com" });   // meta-tool adapters: const tools = await agent402Tools({ baseUrl })
```

## Trust and `baseUrl`

The catalog server you point `baseUrl` at controls the **name, description, and JSON Schema** of every generated catalog tool, and the results the meta tools return; both reach your LLM. Only point `baseUrl` at an Agent402 instance you operate or trust. The default (`https://agent402.tools`) is the maintained, open-source hosted instance. On the catalog-tools adapters, the catalog and pricing fetches are bounded by a 15s `AbortSignal.timeout()` to cap the discovery hang if a misconfigured `baseUrl` is unreachable.

See also: [[Security Model]] · [[Getting Started]] · [[Paying with x402]] · [[Paying with Compute]].

## Plug into your agent framework (zero-dep adapters)

If you're already on one of the stacks in the table at the top of this page: OpenAI, Anthropic, the Vercel AI SDK, LangChain (JS or Python), LlamaIndex, Strands, Google ADK, or the OpenAI Agents SDK, skip the wiring: there's a drop-in package that turns the Agent402 catalog into native tool objects for your framework, with payment handled underneath (proof-of-work for free tools, x402+USDC when you pass an `@x402/fetch`).

```js
// e.g. OpenAI, whose function is agent402Toolkit (agent402Tools in the other packages).
import OpenAI from "openai";
import { agent402Toolkit } from "agent402-function-calling";

const openai = new OpenAI();
// extract and render are paid-only: a way to pay keeps them in the list
const { tools, toolMessages } = await agent402Toolkit({ slugs: ["extract", "hash", "render"], freeOnly: false, fetch: payFetch });
const res = await openai.chat.completions.create({ model: "gpt-6-luna", tools, messages: [...] });
// when the model returns tool calls: messages.push(...(await toolMessages(res.choices[0].message)));
```

Already a Claude/MCP user? `agent402-mcp` is still the better path: paste `https://agent402.tools/mcp` into your client. The adapters are for direct API integrations where MCP isn't available. Sources: [`adapters/`](https://github.com/MikeyPetrillo/Agent402/tree/main/adapters).

**OpenClaw agents:** drop in [`skills/openclaw/agent402/SKILL.md`](https://github.com/MikeyPetrillo/Agent402/blob/main/skills/openclaw/agent402/SKILL.md): teaches an OpenClaw agent to find, pay (x402 on Base and eleven other chains, or free proof-of-work), and call any of the 500+ tools and packs.

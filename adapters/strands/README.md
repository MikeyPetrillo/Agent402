# agent402-agent-loop-tools

[Agent402](https://agent402.tools) tools for use with [Strands Agents](https://strandsagents.com) (TypeScript):
turn 500+ pay-per-call web tools into
Strands `tool({...})` instances your agent can invoke. Payment is handled
underneath: proof-of-work for the compute-payable tools (no wallet), and the
payment you set up for wallet-only tools: an `@x402/fetch` fetch with its
`x402Client` (x402 in USDC on 13 chains or USDG on Robinhood Chain), or an
mppx client passed as `mppClient` (MPP).

Works with Strands Agents (`@strands-agents/sdk`) wherever it runs, including on Amazon Bedrock AgentCore. Agent402 is not affiliated with or endorsed by Amazon Web Services.

Formerly `agent402-strands`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://agent402.tools/what-is-x402) and [MPP](https://agent402.tools/what-is-mpp) (Machine Payments Protocol). Every paid endpoint answers both on the same 402; wallet-only tools are paid over x402 through an `@x402/fetch` fetch and its `x402Client`, or over MPP through an mppx client passed as `mppClient`.


## Install

```bash
npm install agent402-agent-loop-tools @strands-agents/sdk zod @x402/fetch @x402/core @x402/evm viem
```

Requires Node.js 22 or later.

The `@x402/*` and `viem` packages pay wallet-only tools from your wallet; the free tier needs only the first three.

## Use

```ts
import { Agent } from "@strands-agents/sdk";
import { agent402Tools } from "agent402-agent-loop-tools";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const payClient = new x402Client();
registerExactEvmScheme(payClient, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, payClient);

// Web search, then a cited answer: both wallet-only, paid per call through payFetch.
const { tools } = await agent402Tools({
  slugs: ["search", "answer"],   // pick what you need
  freeOnly: false,
  fetch: payFetch,
  x402Client: payClient, // the @x402/core client payFetch wraps
});

const agent = new Agent({ tools });
const out = await agent.invoke("Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?");
```

**No wallet yet?** The pure-CPU tools (hash, uuid, base64, markdown, JSON and more) run free with proof-of-work and no wallet. Leave out `fetch`; with `slugs`, `freeOnly` defaults to true and keeps only those tools:

```ts
const { tools } = await agent402Tools({
  slugs: ["hash", "uuid", "json-to-csv"],
});
```

That's it. The agent now has those tools available; when it calls one, the
adapter signs an x402 payment (paid tier) or solves a proof-of-work (free
tier) under the hood and returns the result as a structured object.

## Default tool set

Called without `slugs`, `agent402Tools()` returns a small default set, far below the tool-list caps many model hosts set: `catalog_search`, `catalog_find` and `catalog_call`, plus the flagship tools the hosted MCP connector lists (those the catalog serves). `catalog_call` runs any other catalog tool by slug, so the whole catalog stays one call away, and `execute(name, args)` runs the three catalog tools too. Most flagships need a wallet: pass `fetch` to pay them, or `freeOnly: true` to leave them out.

- `slugs: [...]` lists exactly those catalog tools.
- `fullCatalog: true` lists every catalog tool instead. It is opt-in: many model hosts cap or degrade a long tool list.
- `freeOnly` defaults to true for a `slugs` or `fullCatalog` list (only the tools that run free with proof of work); the default set keeps its flagships unless you pass `freeOnly: true`.

```js
const { tools, execute } = await agent402Tools({ fetch: payFetch, x402Client: payClient }); // the default set
const whole = await agent402Tools({ fullCatalog: true, freeOnly: false, fetch: payFetch, x402Client: payClient }); // every catalog tool
```

## Spending caps

agent402-client 0.10.0 and later hold one ceiling by default: `maxPerCallUsd`
of $5, above every catalog price (`0` or `"off"` turns it off). The rolling
caps are opt-in. Pass agent402-client's caps through (since 0.2.0); a paid
call over one is refused before anything is signed, with a
`SpendingLimitError`:

```js
const { tools, execute } = await agent402Tools({
  slugs: ["search", "answer"], freeOnly: false, fetch: payFetch,
  x402Client: payClient,   // the @x402/core client payFetch wraps: caps hold at signing
  maxPerCallUsd: 0.05,     // per call
  dailyLimitUsd: 5,        // rolling 24 hours
  maxPerHostUsd: 1,        // rolling 24 hours, per seller host
});
```

`agent402Execute` takes the same options.


### Paying over MPP

Pass an mppx client as `mppClient` (agent402-client 0.15.0 or later, which
this version requires). Under a cap, MPP charges are paid only through it,
not through a payment `fetch`: each charge is priced from its challenge and
checked against every cap before the signer runs. Pass `x402Client` and
`mppClient` together to pay either wire under the same caps.
Only a `tempo` or `evm` charge in a known dollar asset is paid this way; a session or another method is refused before anything is signed.

```js
import { Mppx, evm, tempo } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_KEY);
const mppClient = Mppx.create({ methods: [tempo.charge({ account }), evm.charge({ account, currencies: [evm.assets.base.USDC, evm.assets.celo.USDC] })], polyfill: false });
const { tools, execute } = await agent402Tools({ slugs: ["search", "answer"], freeOnly: false, mppClient, maxPerCallUsd: 0.05 });
```

## Using it with Amazon Bedrock AgentCore

Two ways in:

1. Add `https://agent402.tools/mcp` as a Gateway target to reach the catalog
   over MCP, no adapter needed.
2. Or use this adapter to pull a *curated subset* of tools and embed them
   directly in a Strands agent running on AgentCore.

See [Using Agent402 with Amazon Bedrock AgentCore](https://github.com/MikeyPetrillo/Agent402/wiki/AWS-Bedrock-AgentCore)
for the end-to-end recipe.

## API

```ts
agent402Tools(opts?: {
  baseUrl?: string;       // default "https://agent402.tools"
  slugs?: string[];       // exactly these catalog tools instead of the default set
  fullCatalog?: boolean;  // every catalog tool instead of the default set (opt-in)
  freeOnly?: boolean;     // only compute-payable tools; default true for slugs and fullCatalog lists
  fetch?: typeof fetch;   // an @x402/fetch-wrapped fetch (only for wallet-only tools)
  maxPerCallUsd?: number | string; // per-call ceiling ($5 by default from agent402-client 0.10.0; 0 or "off" turns it off)
  dailyLimitUsd?: number;
  maxPerHostUsd?: number;
  x402Client?: object;    // the @x402/core client fetch wraps, so caps hold at signing
  mppClient?: Mppx;      // an mppx client (or any signer with createCredential): MPP charges paid under the caps
}): Promise<{
  tools:   StrandsTool[];                       // pass to `new Agent({ tools })`
  execute: (name, args) => Promise<unknown>;    // pays under the hood
  client:  Agent402;                            // raw buyer SDK (find()/call()/clearCache())
}>;

agent402Execute(opts?: {
  baseUrl?: string;
  fetch?: typeof fetch;
  maxPerCallUsd?: number; dailyLimitUsd?: number; maxPerHostUsd?: number; x402Client?: object; mppClient?: Mppx;
}): (name, args) => Promise<unknown>;
```

With `slugs` or `fullCatalog`, `freeOnly: true` (the default there) filters
to the compute-payable (pure-CPU) tools - every one of them works with no wallet, paid in a fraction of a second
of CPU via proof-of-work. Set `freeOnly: false` and pass an
`@x402/fetch`-wrapped `fetch` with its `x402Client`, or an `mppClient`, to reach the wallet-only tools (the network- and
disk-touching ones, and most skill packs). The live split is on
`/api/pricing` (`computePayable` per entry).

## Sibling adapters

Same shape, different framework:

- [`agent402-function-calling`](https://www.npmjs.com/package/agent402-function-calling) - OpenAI function-calling
- [`agent402-messages-tools`](https://www.npmjs.com/package/agent402-messages-tools) - Anthropic Messages
- [`agent402-stream-tools`](https://www.npmjs.com/package/agent402-stream-tools) - Vercel AI SDK
- [`agent402-structured-tools`](https://www.npmjs.com/package/agent402-structured-tools) - LangChain JS / LangGraph
- [`agent402-function-tools`](https://www.npmjs.com/package/agent402-function-tools) - LlamaIndex TS

Source: [`adapters/strands/`](https://github.com/MikeyPetrillo/Agent402/tree/main/adapters/strands).
Issues + PRs welcome on the [main repo](https://github.com/MikeyPetrillo/Agent402).
MIT licensed.

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

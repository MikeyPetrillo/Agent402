# agent402-messages-tools

[Agent402](https://agent402.tools) tools as **tool-use definitions**, for use with the Claude Messages API. Agent402 is the open-source, self-hostable x402 + MCP server with 500+ pay-per-call web tools (browser, web search, PDF, images, live data, payment helpers, wallet-keyed memory).

Works with the Claude Messages API. Agent402 is not affiliated with or endorsed by Anthropic.

Formerly `agent402-anthropic-tools`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://agent402.tools/what-is-x402) and [MPP](https://agent402.tools/what-is-mpp) (Machine Payments Protocol). Every paid endpoint answers both on the same 402; wallet-only tools are paid over x402 through an `@x402/fetch` fetch and its `x402Client`, or over MPP through an mppx client passed as `mppClient`.

> Already using Claude with **MCP**? `agent402-mcp` is the better path - paste `https://agent402.tools/mcp` into your client. This package is for direct **Messages API** integrations (server-side agents, custom tool loops) where MCP isn't available.

- **Zero new infra.** Get back a ready-to-pass `tools` array for the Messages API.
- **Free tools need no wallet.** The compute-payable tools settle with a built-in proof-of-work; the flagships in the default set and other wallet-only tools take a payment-wrapped `fetch`.
- **Wallet-only tools optional.** Pass an `@x402/fetch`-wrapped fetch to use the full catalog.
- **Small by default.** Three catalog tools and the flagships, far below the tool-list caps many model hosts set; the rest of the catalog is one `catalog_call` away, and `fullCatalog: true` lists all of it.

## Install

```bash
npm install @anthropic-ai/sdk agent402-messages-tools @x402/fetch @x402/core @x402/evm viem
```

Requires Node.js 22 or later.

The `@x402/*` and `viem` packages pay wallet-only tools from your wallet; the free tier needs only the first two.

## Use with the Messages API

```js
import Anthropic from "@anthropic-ai/sdk";
import { agent402Tools } from "agent402-messages-tools";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const payClient = new x402Client();
registerExactEvmScheme(payClient, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, payClient);

const client = new Anthropic();
// Web search, then a cited answer: both wallet-only, paid per call through payFetch.
const { tools, execute } = await agent402Tools({ slugs: ["search", "answer"], freeOnly: false, fetch: payFetch, x402Client: payClient });

const messages = [{ role: "user", content: "Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?" }];
for (let turn = 0; turn < 4; turn++) {
  const res = await client.messages.create({ model: "claude-sonnet-4-6", max_tokens: 1024, tools, messages });
  messages.push({ role: "assistant", content: res.content });
  const uses = res.content.filter((b) => b.type === "tool_use");
  if (!uses.length) { console.log(res.content.find((b) => b.type === "text")?.text); break; }
  const results = [];
  for (const b of uses) results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(await execute(b.name, b.input)) });
  messages.push({ role: "user", content: results });
}
```

**No wallet yet?** The pure-CPU tools (hash, uuid, base64, markdown, JSON and more) run free with proof-of-work and no wallet. Leave out `fetch`; with `slugs`, `freeOnly` defaults to true and keeps only those tools:

```js
const { tools, execute } = await agent402Tools({ slugs: ["hash", "uuid", "json-to-csv"] });
```

## Default tool set

Called without `slugs`, `agent402Tools()` returns a small default set, far below the tool-list caps many model hosts set: `catalog_search`, `catalog_find` and `catalog_call`, plus the flagship tools the hosted MCP connector lists (those the catalog serves). `catalog_call` runs any other catalog tool by slug, so the whole catalog stays one call away, and `execute(name, args)` runs the three catalog tools too. Most flagships need a wallet: pass `fetch` to pay them, or `freeOnly: true` to leave them out.

- `slugs: [...]` lists exactly those catalog tools.
- `fullCatalog: true` lists every catalog tool instead. It is opt-in: many model hosts cap or degrade a long tool list.
- `freeOnly` defaults to true for a `slugs` or `fullCatalog` list (only the tools that run free with proof of work); the default set keeps its flagships unless you pass `freeOnly: true`.

```js
const { tools, execute } = await agent402Tools({ fetch: payFetch, x402Client: payClient }); // the default set
const whole = await agent402Tools({ fullCatalog: true, freeOnly: false, fetch: payFetch, x402Client: payClient }); // every catalog tool
```

## More wallet-only tools

The rest of the wallet-only catalog (browser, network, memory) is paid the same way, through the same `payFetch`:

```js
const { tools, execute } = await agent402Tools({
  slugs: ["extract", "render", "screenshot"],
  freeOnly: false,
  fetch: payFetch, // your @x402/fetch-wrapped fetch
  x402Client: payClient, // the @x402/core client it wraps
});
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

## Self-hosted Agent402

```js
const { tools, execute } = await agent402Tools({ baseUrl: "https://agent402.example.com", slugs: ["hash", "uuid"] });
```

## Trust & `baseUrl`

The catalog server you point `baseUrl` at controls the **name, description, and JSON Schema** of every generated tool - and tool descriptions are passed to Claude. Only point `baseUrl` at an Agent402 instance you operate or trust. The default (`https://agent402.tools`) is the maintained, open-source hosted instance.

## License

MIT

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

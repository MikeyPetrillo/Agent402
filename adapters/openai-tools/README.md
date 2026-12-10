# agent402-function-calling

[Agent402](https://agent402.tools) tools as **function-calling tool definitions**, for use with the OpenAI API and other function-calling APIs. Agent402 is the open-source, self-hostable x402 + MCP server with 500+ pay-per-call web tools (browser, web search, PDF, images, live data, payment helpers, wallet-keyed memory).

Works with the OpenAI API (`chat.completions`, the Responses API). Agent402 is not affiliated with or endorsed by OpenAI.

Formerly `agent402-openai-tools`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://agent402.tools/what-is-x402) and [MPP](https://agent402.tools/what-is-mpp) (Machine Payments Protocol). Every paid endpoint answers both on the same 402; wallet-only tools are paid over x402 through an `@x402/fetch` fetch and its `x402Client`, or over MPP through an mppx client passed as `mppClient`.

- **Zero new infra.** Get back a ready-to-pass `tools` array for `chat.completions`, Assistants v2, or the Responses API.
- **Free tools need no wallet.** The compute-payable tools settle with a built-in proof-of-work (sub-second sha256 puzzle); the flagships in the default set and other wallet-only tools take a payment-wrapped `fetch`.
- **Wallet-only tools optional.** Pass an `@x402/fetch`-wrapped fetch and the model can call any tool in the catalog.
- **Small by default.** Three catalog tools and the flagships, far below the tool-list caps many model hosts set; the rest of the catalog is one `catalog_call` away, and `fullCatalog: true` lists all of it.

## Install

```bash
npm install openai agent402-function-calling @x402/fetch @x402/core @x402/evm viem
```

Requires Node.js 22 or later.

The `@x402/*` and `viem` packages pay wallet-only tools from your wallet; the free tier needs only the first two.

## Use with `chat.completions`

```js
import OpenAI from "openai";
import { agent402Toolkit } from "agent402-function-calling";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const payClient = new x402Client();
registerExactEvmScheme(payClient, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, payClient);

const openai = new OpenAI();

// Pick the tools you want the model to know about. Smaller list = better tool-selection.
// Web search, then a cited answer: both wallet-only, paid per call through payFetch.
const { tools, execute } = await agent402Toolkit({ slugs: ["search", "answer"], freeOnly: false, fetch: payFetch, x402Client: payClient });

const messages = [{ role: "user", content: "Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?" }];
for (let turn = 0; turn < 4; turn++) {
  const res = await openai.chat.completions.create({ model: "gpt-6-luna", messages, tools });
  const msg = res.choices[0].message;
  messages.push(msg);
  if (!msg.tool_calls?.length) { console.log(msg.content); break; }
  for (const call of msg.tool_calls) {
    const result = await execute(call.function.name, JSON.parse(call.function.arguments));
    messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
  }
}
```

**No wallet yet?** The pure-CPU tools (hash, uuid, base64, markdown, JSON and more) run free with proof-of-work and no wallet. Leave out `fetch`; with `slugs`, `freeOnly` defaults to true and keeps only those tools:

```js
const { tools, execute } = await agent402Toolkit({ slugs: ["hash", "uuid", "json-to-csv"] });
```

## Use with Assistants v2 or the Responses API

`agent402Toolkit()` returns a toolkit, `{ tools, execute, client }`: `tools` is the same OpenAI function-calling JSON used by every flavor of the OpenAI API, and `execute(name, args)` runs a tool call the model made. Pass `tools` directly to `assistants.create({ tools })` or to `responses.create({ tools })`.

`agent402Toolkit` is the name from this release on; `agent402Tools`, the earlier name, is the same function and stays exported.

## Default tool set

Called without `slugs`, `agent402Toolkit()` returns a small default set, far below the tool-list caps many model hosts set: `catalog_search`, `catalog_find` and `catalog_call`, plus the flagship tools the hosted MCP connector lists (those the catalog serves). `catalog_call` runs any other catalog tool by slug, so the whole catalog stays one call away, and `execute(name, args)` runs the three catalog tools too. Most flagships need a wallet: pass `fetch` to pay them, or `freeOnly: true` to leave them out.

- `slugs: [...]` lists exactly those catalog tools.
- `fullCatalog: true` lists every catalog tool instead. It is opt-in: many model hosts cap or degrade a long tool list.
- `freeOnly` defaults to true for a `slugs` or `fullCatalog` list (only the tools that run free with proof of work); the default set keeps its flagships unless you pass `freeOnly: true`.

```js
const { tools, execute } = await agent402Toolkit({ fetch: payFetch, x402Client: payClient }); // the default set
const whole = await agent402Toolkit({ fullCatalog: true, freeOnly: false, fetch: payFetch, x402Client: payClient }); // every catalog tool
```

## More wallet-only tools

The rest of the wallet-only catalog (browser, network, memory) is paid the same way: list the slugs beside `freeOnly: false` and the same `payFetch`.

```js
const { tools, execute } = await agent402Toolkit({
  slugs: ["extract", "render", "screenshot"],
  freeOnly: false,
  fetch: payFetch,
  x402Client: payClient,
});
```

## Spending caps

agent402-client 0.10.0 and later hold one ceiling by default: `maxPerCallUsd`
of $5, above every catalog price (`0` or `"off"` turns it off). The rolling
caps are opt-in. Pass agent402-client's caps through (since 0.2.0); a paid
call over one is refused before anything is signed, with a
`SpendingLimitError`:

```js
const { tools, execute } = await agent402Toolkit({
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
const { tools, execute } = await agent402Toolkit({ slugs: ["search", "answer"], freeOnly: false, mppClient, maxPerCallUsd: 0.05 });
```

## Self-hosted Agent402

Point at your own instance:

```js
const { tools, execute } = await agent402Toolkit({ baseUrl: "https://agent402.example.com", slugs: ["hash", "uuid"] });
```

## Trust & `baseUrl`

The catalog server you point `baseUrl` at controls the **name, description, and JSON Schema** of every generated tool - and tool descriptions are passed to your LLM. Only point `baseUrl` at an Agent402 instance you operate or trust. The default (`https://agent402.tools`) is the maintained, open-source hosted instance.

## License

MIT

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

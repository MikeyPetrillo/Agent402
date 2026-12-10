# agent402-dev-kit-tools

[Agent402](https://agent402.tools) tools for use with the Agent Development Kit (ADK) from Google. Agent402 is
the open-source x402 + MCP server with 500+ pay-per-call web tools (browser, web
search, OCR, PDFs, durable memory, pure-CPU utilities) **and** the
cross-seller [Smart Order Router](https://agent402.tools/marketplace) that ranks
tools across the x402 sellers Agent402 indexes.

Works with the Agent Development Kit for TypeScript (`@google/adk`). Agent402 is not affiliated with or endorsed by Google.

Formerly `agent402-google-adk`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://agent402.tools/what-is-x402) and [MPP](https://agent402.tools/what-is-mpp) (Machine Payments Protocol). Every paid endpoint answers both on the same 402; wallet-only tools are paid over x402 through an `@x402/fetch` fetch and its `x402Client`, or over MPP through an mppx client passed as `mppClient`.

```bash
npm install agent402-dev-kit-tools @google/adk zod
```

Requires Node.js 22 or later.

Both peers are optional: install them only if you want real ADK `FunctionTool`
instances. Without them, use `agent402ToolSpecs()` (below), which has no deps.

## Quickstart

```js
import { agent402Tools } from "agent402-dev-kit-tools";
import { LlmAgent } from "@google/adk";

// Free tier (proof-of-work auto-pay, no wallet)
const tools = await agent402Tools();

// Or, for wallet-required tools (browser, search, memory), supply an
// x402-wrapped fetch (e.g. @x402/fetch with your funded Base wallet) and the
// x402Client it wraps, which holds the spending caps to the amount signed;
// pass an mppx client as mppClient to pay MPP under the same caps. With a cap
// set (the $5 default) and no signer for a 402, a paid call is refused:
// const tools = await agent402Tools({ fetch: payFetch, x402Client: payClient });

const agent = new LlmAgent({
  name: "x402-agent",
  model: "gemini-2.0-flash",
  tools,
  instruction:
    "You have access to Agent402's 500+ web tools. Use agent402_find to " +
    "discover the right tool, then agent402_call to invoke it.",
});
```

## What you get - four meta tools

The LLM picks tasks; the router ranks sellers; the caller handles payment.

| Tool | Purpose |
|---|---|
| `agent402_find` | Resolve a task description to the best **local** Agent402 tool - slug, route, price, input schema, and a ready example. |
| `agent402_route` | **Cross-seller x402 router**: rank tools across the x402 sellers Agent402 indexes (its own catalog plus the other sellers it discovers and crawls). Ranked by match score; ties break on health, then buyer count, then price. `include: "external"` excludes Agent402 itself, so it doubles as a neutral discovery API over the rest of the ecosystem. |
| `agent402_call` | Call a tool by slug. Pays automatically: pure-CPU tools via proof-of-work; wallet-only via your `x402Client` (x402) or `mppClient` (MPP). |
| `agent402_about` | The Agent402 service manifest - payment options, capability map, MCP connector, trust signals. |

Why four meta tools and not one tool per slug? Registering 500+ individual
tools blows past most agents' tool-budget and the LLM can't reason over
hundreds of entries. Routing-as-discovery scales - the LLM describes the
task, the router ranks the sellers that can serve it, the caller handles
payment.

## Framework-agnostic specs

If you'd rather not pull in `@google/adk` and `zod` (or you want to wrap the
tools with your own factory), use the framework-agnostic export:

```js
import { agent402ToolSpecs } from "agent402-dev-kit-tools";

const specs = agent402ToolSpecs();
// specs = [{ name, description, parametersJsonSchema, execute }, ...]
const result = await specs.find((s) => s.name === "agent402_route").execute({
  query: "ocr image",
  top: 3,
  include: "external",
});
```

## Options

```ts
agent402Tools({
  baseUrl?: string,         // default: "https://agent402.tools"
  fetch?: typeof fetch,     // x402-wrapped fetch for wallet-required tools
  fetchImpl?: typeof fetch, // base fetch for unpaid lookups (default: global fetch)
  x402Client?: x402Client,  // the @x402/core client your fetch wraps, so the caps hold to what it signs (needed for x402 payments while a cap is set)
  mppClient?: Mppx,         // an mppx client (or any signer with createCredential): pays MPP charges inside the caps
  maxPerCallUsd?: number | "off", // ceiling on what one paid call signs (default 5; 0 or "off" turns it off)
  dailyLimitUsd?: number,   // opt-in rolling 24-hour total of what paid calls sign
})
```

### Spending caps

`maxPerCallUsd` (default $5, agent402-client's default; `0` or `"off"` turns it
off) and `dailyLimitUsd` (opt-in, a rolling 24-hour total) apply to every paid
call. Prices are read from a table of known
assets (`known-assets.js`, the same file agent402-client ships), never from a
decimals hint in the challenge. A tool's catalog price is a floor (a route
priced by its request body asks more), so the caps do not read it.

**With `x402Client`, the caps hold to the amount signed.** Pass the
@x402/core client. Under a cap the adapter pays over x402 itself: it sends the
request through `fetchImpl`, reads that 402, has your client sign one payment
option inside the caps and sends the request with it. The 402 that is priced is
the one that is paid. A guard on the client drops every option it cannot price
or that asks more than the caps leave, and checks the signed payload before it
is sent.

**With `mppClient`, MPP is paid inside the same caps.** Pass an mppx client
(`Mppx.create` from `mppx/client`) or any signer with
`createCredential(response)`. The adapter prices the 402's MPP charge and
checks it against what the caps leave before it hands the signer that one
challenge, so a push-mode signer is called only for a charge within what the
caps leave, and a credential that names another challenge or amount is not
sent. Only a `tempo` or `evm` charge in a known dollar asset is paid this way; a session or another method is refused before anything is signed.

**Under a cap only `x402Client` and `mppClient` pay; your payment `fetch` is not handed a paid call.** Its own request draws its
own 402, and an MPP push payment is broadcast before any header leaves, so a
`fetch` that pays both wires could pay an MPP charge outside the caps. A 402
with no signer for it is refused before any payment is sent, with `reason` set
to `"x402-client-required"`, `"mpp-client-required"` or
`"payment-client-required"` (both) and a message that names exactly what to
pass. The default $5 ceiling counts as a cap: to pay through your `fetch`
alone, turn the caps off (`maxPerCallUsd: "off"` and no `dailyLimitUsd`). A
notice saying so is printed once per process when such a set of tools is built.

A 2xx answer to the unpaid request (a free-mode server) is used as is and
nothing is paid. A refusal throws an error with `code: "SPENDING_LIMIT"` and
`limit` naming the cap.

A proof-of-work challenge above 28 bits (`MAX_POW_DIFFICULTY`) is refused
before any work, and the search yields to the event loop while it runs.

`agent402ToolSpecs()` takes the same options.

## Payment

Pure-CPU tools are free: `agent402_call` fetches a proof-of-work challenge and
solves it in-process (a fraction of a second of CPU), so no wallet is needed.
Wallet-only tools (network, browser, disk, live data) settle in USDC over x402
on whichever chain your wrapped `fetch` is funded for - Base, Solana, Polygon,
Arbitrum, Monad, Celo, Avalanche, Sei, OP Mainnet, Arc, Ink, Stellar or Algorand, plus
USDG on Robinhood Chain (14 chains in all). Prices come from the live catalog at
`/api/pricing`; never hardcode one.

## License

MIT - part of [Agent402](https://github.com/MikeyPetrillo/Agent402).

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

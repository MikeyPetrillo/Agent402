# agent402-structured-tools

[Agent402](https://agent402.tools) tools for use with LangChain.js. Agent402 is the open-source
x402 + MCP server with 500+ pay-per-call web tools (browser, web search,
OCR, PDFs, durable memory, pure-CPU utilities) **and** the cross-seller
[Smart Order Router](https://agent402.tools/marketplace) that ranks tools across
the x402 sellers Agent402 indexes.

Works with LangChain.js (`@langchain/core`) and LangGraph. Agent402 is not affiliated with or endorsed by LangChain.

Formerly `agent402-langchain`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://agent402.tools/what-is-x402) and [MPP](https://agent402.tools/what-is-mpp) (Machine Payments Protocol). Every paid endpoint answers both on the same 402; wallet-only tools take any payment-wrapped fetch (`@x402/fetch`, or a stock `mppx` fetch).

```bash
npm install agent402-structured-tools @langchain/core zod
# the quickstart's agent:
npm install @langchain/langgraph
```

Requires Node.js 22 or later.

## Quickstart

```js
import { agent402Tools } from "agent402-structured-tools";

// Free tier (proof-of-work auto-pay, no wallet)
const tools = await agent402Tools();

// Or, for wallet-required tools (browser, search, memory), supply an
// x402-wrapped fetch (e.g. @x402/fetch with your funded Base wallet) and the
// x402Client it wraps, which the spending caps are checked on:
// const tools = await agent402Tools({ fetch: payFetch, x402Client: client });

// Plug into any LangChain agent (llm = your chat model instance)
import { createReactAgent } from "@langchain/langgraph/prebuilt";
const agent = createReactAgent({ llm, tools });
```

## What you get - four meta tools

The LLM picks tasks; the router ranks sellers; the caller handles payment.

| Tool | Purpose |
|---|---|
| `agent402_find` | Resolve a task description to the best **local** Agent402 tool - slug, route, price, input schema, and a ready example. |
| `agent402_route` | **Cross-seller x402 router**: rank tools across the x402 sellers Agent402 indexes (its own catalog plus the other sellers it discovers and crawls). `include: "external"` excludes Agent402 itself - neutral discovery API over the rest of the ecosystem. |
| `agent402_call` | Call a tool by slug. Pays automatically: pure-CPU tools via proof-of-work; wallet-only via your x402 fetch. |
| `agent402_about` | The Agent402 service manifest - payment options, capability map, MCP connector, trust signals. |

Why four meta tools and not one tool per slug? Registering 500+ individual
tools blows past most agents' tool-budget and the LLM can't reason over
hundreds of entries. Routing-as-discovery scales - the LLM describes the
task, the router ranks the sellers that can serve it, the caller handles
payment.

## Migration from 0.1.x

`agent402-structured-tools@0.2.0` replaces the per-slug tool generator with the four-
meta-tool pattern. If you were using `agent402Tools({ slugs: [...] })`, the
new entry point is just `agent402Tools()` - the LLM picks slugs at runtime
via `agent402_find` and `agent402_route`.

## Framework-agnostic specs

If you'd rather not pull in `@langchain/core` (or you want to wrap the tools
with your own factory), use the framework-agnostic export:

```js
import { agent402ToolSpecs } from "agent402-structured-tools";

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
  baseUrl?: string,    // default: "https://agent402.tools"
  fetch?: typeof fetch, // x402-wrapped fetch for wallet-required tools
  fetchImpl?: typeof fetch, // base fetch for unpaid lookups (default: global fetch)
  x402Client?: x402Client,  // the @x402/core client your fetch wraps: the caps are enforced on what it signs
  maxPerCallUsd?: number | "off", // ceiling on what one paid call signs (default 5; 0 or "off" turns it off)
  dailyLimitUsd?: number,   // opt-in rolling 24-hour total of what paid calls sign
})
```

### Spending caps

`maxPerCallUsd` (default $5, agent402-client's default; `0` or `"off"` turns it
off) and `dailyLimitUsd` (opt-in, a rolling 24-hour total) are enforced on the
amount that is signed, so they need `x402Client`: the @x402/core client your
payment `fetch` wraps. A guard registered on that client once drops every
payment option it cannot price (from a table of known assets,
`known-assets.js`, the same file agent402-client ships) or that asks more than
the caps leave, aborts before signing when the selected one does, and checks
the signed payload before it is sent. A tool's catalog price is a floor (a
route priced by its request body asks more), so the caps do not read it.

**While a cap is set, a paid call without `x402Client` is refused** before your
payment `fetch` runs, with an error that names the fix. Pass `x402Client`, or
turn the caps off with `maxPerCallUsd: "off"` (or `0`) and no
`dailyLimitUsd`, for example with a payment `fetch` that has no x402Client
(such as an `mppx` fetch).

Every payment one call signs counts. If a seller answers the paid retry with
another 402, the second payment is held to what the first left of
`maxPerCallUsd` and of the 24-hour total, and the ledger keeps one entry per
call at the running total it signed. A payment counts once the check of its
signed amount passed.

While a cap is set, a paid call first sends the same request unpaid. A 2xx
answer (a free-mode server) is used as is and nothing is paid. A 402 that names
no payment option, or none in a known asset, or whose cheapest option asks more
than the caps leave, is refused before your payment `fetch` runs. A refusal
throws an error with `code: "SPENDING_LIMIT"` and `limit` naming the cap.

A proof-of-work challenge above 28 bits (`MAX_POW_DIFFICULTY`) is refused
before any work, and the search yields to the event loop while it runs.

## License

MIT - part of [Agent402](https://github.com/MikeyPetrillo/Agent402).

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

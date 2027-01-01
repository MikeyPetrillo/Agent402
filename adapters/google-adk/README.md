# agent402-dev-kit-tools

[Agent402](https://agent402.tools) tools for use with the Agent Development Kit (ADK) from Google. Agent402 is
a hosted service with 500+ pay-per-call web tools
(browser, web
search, OCR, PDFs, durable memory, pure-CPU utilities), most payable by card with prepaid credits, or from a wallet over x402 and MPP,
**and** the
cross-seller [Smart Order Router](https://agent402.tools/marketplace) that ranks
tools across the x402 sellers Agent402 indexes. `agent402Tools()` resolves to an array of the four meta tools, with no `execute` beside it. In `agent402-function-calling`, `agent402-messages-tools`, `agent402-function-tools` and `agent402-agent-loop-tools` a function of the same name resolves to an object, `{ tools, execute, client }`, with one tool per catalog tool; [the package table](https://github.com/MikeyPetrillo/Agent402/blob/main/client/README.md#which-package-for-which-framework) lists every package and what it gives.

Works with the Agent Development Kit for TypeScript (`@google/adk`). Agent402 is not affiliated with or endorsed by Google.

Formerly `agent402-google-adk`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://agent402.tools/what-is-x402) and [MPP](https://agent402.tools/what-is-mpp) (Machine Payments Protocol). Every wallet-paid endpoint answers both on the same 402; paid tools take a prepaid credits key bought by card, or a wallet: over x402 through an `@x402/fetch` fetch and its `x402Client`, or over MPP through an mppx client passed as `mppClient`.

> **Breaking in 0.5.0:** the error code `"WALLET_REQUIRED"` is now `"PAYMENT_SETUP_REQUIRED"`. See [When a call fails](#when-a-call-fails).

```bash
npm install agent402-dev-kit-tools @google/adk zod
```

Requires Node.js 22 or later.

ES modules. From CommonJS, `require("agent402-dev-kit-tools")` works on Node.js 22.12 and later; on 22.0 to 22.11 use `await import("agent402-dev-kit-tools")`.

Supported framework versions: `@google/adk` `>=1 <3` and `zod` `>=3 <5` (ADK 2 asks for zod 4 itself) (the peer dependency ranges).

Both peers are optional: install them only if you want real ADK `FunctionTool`
instances. Without them, use `agent402ToolSpecs()` (below), which has no deps.

## Quickstart

```js
import { agent402Tools } from "agent402-dev-kit-tools";
import { InMemoryRunner, LlmAgent } from "@google/adk";

// A credits key, bought by card, pays the paid tools (search, browser, documents).
// With no key set, the free tools still run, on proof-of-work.
const tools = await agent402Tools({ creditsKey: process.env.AGENT402_CREDITS_KEY });

// Or pay from a wallet: supply an x402-wrapped fetch (e.g. @x402/fetch with your funded Base wallet) and the
// x402Client it wraps, which holds the spending caps to the amount signed;
// pass an mppx client as mppClient to pay MPP under the same caps. With a cap
// set (the $5 default) and no signer for a 402, a paid call is refused:
// const tools = await agent402Tools({ fetch: payFetch, x402Client: payClient });

const agent = new LlmAgent({
  name: "web_agent",
  model: "gemini-3.6-flash", // any Gemini model your ADK version lists
  tools,
  instruction:
    "You have access to Agent402's 500+ web tools. Use agent402_find to " +
    "discover the right tool, then agent402_call to invoke it.",
});

const runner = new InMemoryRunner({ agent, appName: "agent402" });
const session = await runner.sessionService.createSession({ appName: "agent402", userId: "me" });
const newMessage = { role: "user", parts: [{ text: "Search the web for the x402 payment protocol and summarize what it does" }] };
for await (const event of runner.runAsync({ userId: "me", sessionId: session.id, newMessage })) {
  for (const part of event.content?.parts ?? []) if (part.text) console.log(part.text);
}
```

## Paid tools by card: a credits key

No wallet is needed to pay. A prepaid credits key (`a402_...`), bought by card at
https://agent402.tools/credits (that page says whether new keys are on sale), pays
most paid tools, the ones on Agent402's own services:

```js
const tools = await agent402Tools({ creditsKey: process.env.AGENT402_CREDITS_KEY });
```

With `creditsKey` left out, the `AGENT402_CREDITS_KEY` environment variable is
read when no wallet option (`fetch`, `x402Client`, `mppClient`) is passed;
`creditsKey: null` reads neither. Spaces, quotes and a leading `Bearer `
around a pasted key are dropped; any other malformed key throws a `TypeError` when the
tools are built. The key is sent as `Authorization: Bearer` to `baseUrl` only, on a
request that never follows a redirect. The spending caps count a credits call
like a wallet call. Routes that buy from an outside seller need a wallet.

Is the key valid, and what is left on it? This is free:

```js
import { creditsBalance } from "agent402-dev-kit-tools";
const { valid, balanceUsd, message } = await creditsBalance();   // reads AGENT402_CREDITS_KEY, or pass { creditsKey }
```

A slow tool (research, for example) runs as a job: it is asked for once, paid once,
and polled until its answer is ready, for up to `asyncTimeoutMs` (15 minutes unless
you set it). A job that outlives that throws `AsyncJobPendingError`; the same call made
again with these tools collects the answer without paying a second time.

## Paid tools from a wallet

To pay from a wallet in place of a credits key, install the payment packages as well (this package has no dependencies, so they are yours to add):

```bash
npm install @x402/fetch @x402/core @x402/evm viem
```

```js
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const payClient = new x402Client();
registerExactEvmScheme(payClient, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, payClient);

// returnErrors: too little balance or a refused input comes back as the tool's result, so the model reads why.
const paidTools = await agent402Tools({ fetch: payFetch, x402Client: payClient, returnErrors: true });
```

To pay over MPP, `npm install mppx viem` and pass an mppx client (`Mppx.create` from `mppx/client`, with `polyfill: false`) as `mppClient`. A prepaid credits key (`creditsKey`) needs no extra package. Without one of these, a paid tool throws `WalletRequiredError`.

## What you get - four meta tools

The LLM picks tasks; the router ranks sellers; the caller handles payment.

| Tool | Purpose |
|---|---|
| `agent402_find` | Resolve a task description to the best **local** Agent402 tool - slug, route, price, input schema, and a ready example. |
| `agent402_route` | **Cross-seller x402 router**: rank tools across the x402 sellers Agent402 indexes (its own catalog plus the other sellers it discovers and crawls). The router chooses among the sellers listed for the task. `include: "external"` excludes Agent402 itself, so it doubles as a neutral discovery API over the rest of the ecosystem. |
| `agent402_call` | Call a tool by slug. Pays automatically: pure-CPU tools via proof-of-work; paid tools via your `creditsKey`, `x402Client` (x402) or `mppClient` (MPP). |
| `agent402_about` | The Agent402 service manifest - payment options, capability map, MCP connector, trust signals. |

Why four meta tools and not one tool per slug? Registering 500+ individual
tools blows past most agents' tool-budget and the LLM can't reason over
hundreds of entries. Routing-as-discovery scales - the LLM describes the
task, the router chooses among the sellers listed for it, the caller handles
payment.

`agent402_find` rows say whether a tool is free: `free: true` and `freeVia: "proof-of-work"` mean `agent402_call` runs it with no wallet; `free: false` means it is paid, with a credits key (bought by card) or from a wallet. A row with `creditsPay: false` takes a wallet only: the memory tools, and the routes that buy from an outside seller. (`computePayable`, the catalog's own field, is still there and means the same as `free`.)

## Settings read from the environment

<!-- settings table: the same in every Agent402 package README -->
Every Agent402 package reads the same names. An option passed in code wins.

| Setting | What it sets | Other accepted names |
|---|---|---|
| `AGENT402_CREDITS_KEY` | The prepaid credits key (`a402_...`), bought by card. Quotes, spaces or a leading `Bearer ` around it are dropped | |
| `AGENT402_URL` | The service address (default `https://agent402.tools`) | `AGENT402_BASE_URL`, `AGENT402_UPSTREAM` |
| `AGENT402_MAX_PER_CALL` | The most one call may cost, in USD (default 5; `0` or `off` turns it off) | `AGENT402_MAX_PER_CALL_USD` |
| `AGENT402_MAX_USD_PER_DAY` | The most paid calls may cost in a day, in USD (no cap unless set; the model provider's `start` command uses 10) | `AGENT402_DAILY_LIMIT_USD` |
| `AGENT402_BUDGET` | The most the MCP server may spend in one session, in USD (no cap unless set). Only the MCP server reads it; in code, `maxTotalUsd` on the client is the same cap | |
| `AGENT_KEY` | The EVM wallet key, in the packages that read one from a setting: the MCP server, the actions plugin and the model provider | `AGENT402_WALLET_KEY`, `EVM_PRIVATE_KEY` |

When a cap is set under both of its names, the lower one applies. The address can be set under any of its three names. When two of them differ, the one listed first is used and a warning names it.

A key from a setting is used only at the default address or one set with
`AGENT402_URL` (or its other names). For any other address passed in code or
with a flag, pass the key there too, or no key is used and a warning says so.
<!-- /settings table -->

## When a call fails

A failed call throws an `Agent402Error`: `agent402_call` (and each of the other tools) throws the same classes as `agent402-client`, its own copy of `agent402-client`'s error file, and an error from either package is an `instanceof` the other's classes. Branch on `e.code`, not on the message:

| `code` | Class | What happened |
|---|---|---|
| `INSUFFICIENT_FUNDS` | `InsufficientFundsError` | The paying wallet holds too little for this call (HTTP 402). `e.needs` names the network, the asset and the amount. |
| `PAYMENT_REFUSED` | `PaymentRefusedError` | Another HTTP 402. From a credits key (`e.credits` is true): its balance is too low (`e.reason` is `insufficient`), a limit set on it refused the call, or the tool takes a wallet only; read the balance, and top up where credits are on sale, at https://agent402.tools/credits/account (`e.balancePage`). From a wallet: check its balance first. |
| `PAYMENT_SETUP_REQUIRED` | `WalletRequiredError`, `PaymentSetupRequiredError` | `e.code` is `PAYMENT_SETUP_REQUIRED` when a tool needs a way to pay. A credits key, bought by card, pays for most paid tools. A few take only a wallet. **Breaking in 0.5.0:** `e.code` was `"WALLET_REQUIRED"`. Code that compares `e.code` with the string `"WALLET_REQUIRED"`, or uses that string as a `switch` case, stops matching once you update: compare with `"PAYMENT_SETUP_REQUIRED"`. With `returnErrors: true`, `error.code` in the result changed the same way. Code that checks `instanceof WalletRequiredError`, `e.name` or `ERROR_CODES.WalletRequiredError` keeps working. The old string is on the error as `e.legacyCode`. |
| `BAD_INPUT` | `BadInputError` | The server refused the input (HTTP 400, 413, 414, 415 or 422). `e.body` is its answer. |
| `UNKNOWN_TOOL` | `UnknownToolError` | The catalog has no tool with that slug. |
| `SPENDING_LIMIT` | `SpendingLimitError` | One of your caps refused the call. |
| `SERVER_ERROR` | `ServerError` | The server failed (HTTP 500 and above). |

The other codes are `RATE_LIMITED` (HTTP 429, with `retryAfterSeconds`), `REQUEST_FAILED` (another error status), `NETWORK_ERROR` (no answer arrived, or not all of one; the message names the host tried and, when a payment may have left, `repeatUntil` says until when the same call can be made again for that answer without a second charge) and `CALL_FAILED` (an error raised in this process, on `cause`). Every one carries `status` (the HTTP status, or null), `reason` (the server's own word, such as `insufficient-funds`) `body` (the server's answer) and `paid` (false: nothing was paid; `"unknown"`: a payment was sent and its outcome is not known). A wrong argument (a slug that is not a string, say) stays a `TypeError`.

```js
import { Agent402Error } from "agent402-dev-kit-tools";

try { await call.execute({ slug, params }); }
catch (e) {
  if (!(e instanceof Agent402Error)) throw e;
  if (e.code === "INSUFFICIENT_FUNDS") console.log("fund the wallet:", e.needs);
  else if (e.code === "PAYMENT_REFUSED" && e.credits) console.log("credits did not pay:", e.message, e.balancePage);
  else if (e.code === "BAD_INPUT") console.log("fix the input:", e.body);
  else console.log(e.code, e.status, e.message);
}
```

**Hand the failure to the model instead.** Pass `returnErrors: true` and a failed call resolves to `{ ok: false, error: { code, message, nextStep, status, reason } }` in place of throwing, so the model reads what went wrong and what to do next (`nextStep` says it in words: top up the credits balance, fund the wallet, fix the input, pick another tool).

An unfunded attempt does not count against your spending caps on the built-in host (`https://agent402.tools`): its refusal says nothing was paid, so nothing stays held. Another host's refusal is not taken at its word, and the amount signed stays held until its authorization expires. A failed credits call holds nothing when the answer states that nothing was charged; when it does not, its price stays held.

## Framework-agnostic specs

If you'd rather not pull in `@google/adk` and `zod` (or you want to wrap the
tools with your own factory), use the framework-agnostic export:

```js
import { agent402ToolSpec, agent402ToolSpecs } from "agent402-dev-kit-tools";

const specs = agent402ToolSpecs();
// specs = [{ name, description, parametersJsonSchema, execute }, ...]
const route = agent402ToolSpec("agent402_route"); // one of them, by its name
const result = await route.execute({
  query: "ocr image",
  top: 3,
  include: "external",
});
```

## Options

```ts
agent402Tools({
  baseUrl?: string,         // default: "https://agent402.tools"
  fetch?: typeof fetch,     // x402-wrapped fetch that pays from a wallet
  fetchImpl?: typeof fetch, // base fetch for unpaid lookups (default: global fetch)
  x402Client?: x402Client,  // the @x402/core client your fetch wraps, so the caps hold to what it signs (needed for x402 payments while a cap is set)
  mppClient?: Mppx,         // an mppx client (or any signer with createCredential): pays MPP charges inside the caps
  maxPerCallUsd?: number | "off", // ceiling on what one paid call signs (default 5; 0 or "off" turns it off)
  dailyLimitUsd?: number,   // opt-in rolling 24-hour total of what paid calls sign
  creditsKey?: string,      // a prepaid credits key (a402_...); AGENT402_CREDITS_KEY is read when no wallet option is passed
  returnErrors?: boolean,   // a failed call resolves to { ok: false, error: { code, message, nextStep } } in place of throwing (default false)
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
(`Mppx.create` from `mppx/client`, created with `polyfill: false` so it does
not replace the global `fetch` with one that pays by itself) or any signer with
`createCredential(response)`. Under a cap the adapter sends no request
through an mppx paying fetch: it uses the fetch underneath it. The adapter prices the 402's MPP charge and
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

## Signed receipts

Pass `withReceipt: true` and `agent402_call` resolves to
`{ result, receipt, paymentResponse, paymentReceipt, request, cached, bodySha256 }`
in place of the answer alone: `receipt` is the `Agent402-Receipt` header of
the delivered answer (a compact JWS; null when the server signed none, as on
an unpaid call), `paymentResponse` the decoded x402 settlement (null on
another rail), `request` the method, path and body the receipt's digest
covers, and `bodySha256` the digest of the answer's bytes as delivered. These
are the fields of `agent402-client`'s `callWithReceipt`, less `verify()`: this
package has no dependencies, so check a receipt with `verifyReceipt` from
`agent402-receipt-verify`, passing `request` and the bytes on `body` (a
property that is not enumerable, so the framework does not serialize them for
the model). It is off by default, so the model sees the answer as before.

```js
import { agent402ToolSpec } from "agent402-dev-kit-tools";

const call = agent402ToolSpec("agent402_call", { withReceipt: true }); // AGENT402_CREDITS_KEY pays
const { result, receipt, request, body } = await call.execute({ slug: "dns-lookup", params: { host: "example.com" } });
console.log(result, receipt); // a paid tool: the receipt is signed for a settled payment
```

`receipt` is null when nothing was paid (a free tool such as `hash` run with
proof-of-work, a free first call, a free-mode server) and when the server
signs no receipts.

## Payment

Pure-CPU tools are free: `agent402_call` fetches a proof-of-work challenge and
solves it in-process (a fraction of a second of CPU), so no wallet is needed.
Paid tools (network, browser, disk, live data) settle in USDC over x402
on whichever chain your wrapped `fetch` is funded for - Base, Solana, Polygon,
Arbitrum, Monad, Celo, Arc, Ink, Stellar or Algorand, plus
USDG on Robinhood Chain and USD1 on BNB Chain (12 chains in all). Prices come from the live catalog at
`/api/pricing`; never hardcode one.

## License

MIT - part of [Agent402](https://github.com/MikeyPetrillo/Agent402).

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

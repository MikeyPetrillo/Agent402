# agent402-function-calling

[Agent402](https://agent402.tools) tools as **function-calling tool definitions**, for use with the OpenAI API and other function-calling APIs. Agent402 is a hosted service with 500+ pay-per-call web tools (browser, web search, PDF, images, live data, payment helpers, wallet-keyed memory), most payable by card with prepaid credits, or from a wallet over x402 and MPP. `agent402Toolkit()` (also exported as `agent402Tools`) resolves to an object, `{ tools, execute, client }`. In `agent402-stream-tools`, `agent402-runner-tools`, `agent402-dev-kit-tools` and `agent402-structured-tools` a function of the same name resolves to the framework's tool list alone (four meta tools, no `execute`); [the package table](https://github.com/MikeyPetrillo/Agent402/blob/main/client/README.md#which-package-for-which-framework) lists every package and what it gives.

Works with the OpenAI API (`chat.completions`, the Responses API). Agent402 is not affiliated with or endorsed by OpenAI.

Formerly `agent402-openai-tools`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://agent402.tools/what-is-x402) and [MPP](https://agent402.tools/what-is-mpp) (Machine Payments Protocol). Every wallet-paid endpoint answers both on the same 402; paid tools take a prepaid credits key bought by card, or a wallet: over x402 through an `@x402/fetch` fetch and its `x402Client`, or over MPP through an mppx client passed as `mppClient`.

- **Zero new infra.** Get back a ready-to-pass `tools` array for `chat.completions`, and `responsesTools` for the Responses API.
- **Free tools need no wallet.** The compute-payable tools settle with a built-in proof-of-work (sub-second sha256 puzzle); the flagships in the default set and other paid tools take a credits key (bought by card) or a payment-wrapped `fetch`.
- **Paid tools optional.** Pass a credits key (bought by card) or an `@x402/fetch`-wrapped fetch and the model can call the paid tools too.
- **Small by default.** Three catalog tools and the flagships, far below the tool-list caps many model hosts set; the rest of the catalog is one `catalog_call` away, and `fullCatalog: true` lists all of it.

> **Breaking in 0.7.0:** the error code `"WALLET_REQUIRED"` is now `"PAYMENT_SETUP_REQUIRED"`. See [When a call fails](#when-a-call-fails).

## Install

```bash
npm install openai agent402-function-calling
```

Requires Node.js 22 or later.

ES modules. From CommonJS, `require("agent402-function-calling")` works on Node.js 22.12 and later; on 22.0 to 22.11 use `await import("agent402-function-calling")`.

The `openai` package is not a dependency of this one: the tools are plain JSON, so any version whose `chat.completions` or `responses` API takes function tools works (the shapes here were checked against `openai` 7).

That is all the free tier and a credits key need. To pay from a wallet, add `npm install @x402/fetch @x402/core @x402/evm viem`.

```js
import { agent402Toolkit } from "agent402-function-calling";

// No LLM key, credits key or wallet needed: load the tools and run one free tool. Your machine solves a small puzzle instead of paying.
const { tools, execute } = await agent402Toolkit({ slugs: ["hash"] });
console.log(tools.length, await execute("hash", { text: "hello world", algo: "sha256" }));
```

## Paid tools by card: a credits key

No wallet is needed to pay. A prepaid credits key (`a402_...`), bought by card at
https://agent402.tools/credits (that page says whether new keys are on sale), pays
most paid tools, the ones on Agent402's own services:

```js
import { agent402Toolkit } from "agent402-function-calling";

const { tools, execute } = await agent402Toolkit({ creditsKey: process.env.AGENT402_CREDITS_KEY });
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
import { creditsBalance } from "agent402-function-calling";
const { valid, balanceUsd, message } = await creditsBalance();   // reads AGENT402_CREDITS_KEY, or pass { creditsKey }
```

A slow tool (research, for example) runs as a job: it is asked for once, paid once,
and polled until its answer is ready, for up to 15 minutes. A job that outlives that throws `AsyncJobPendingError`; the same call made
again with these tools collects the answer without paying a second time.

## Use with `chat.completions`

```ts
import OpenAI from "openai";
import { agent402Toolkit } from "agent402-function-calling";

const openai = new OpenAI();

// Pick the tools you want the model to know about. Smaller list = better tool-selection.
// Web search, then a cited answer: both paid tools, paid here from the credits key.
const { tools, toolMessages } = await agent402Toolkit({ slugs: ["search", "answer"], freeOnly: false, creditsKey: process.env.AGENT402_CREDITS_KEY });

const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: "user", content: "Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?" }];
for (let turn = 0; turn < 4; turn++) {
  const res = await openai.chat.completions.create({ model: "gpt-6-luna", messages, tools });
  const msg = res.choices[0].message;
  messages.push(msg);
  if (!msg.tool_calls?.length) { console.log(msg.content); break; }
  // Runs every function call the model made. A call that fails (too little
  // balance, a refused input) is that call's tool message, so the model reads why.
  messages.push(...(await toolMessages(msg)));
}
```

In plain JavaScript, drop the `: OpenAI.ChatCompletionMessageParam[]` and `` as `0x${string}` `` annotations.

**Paying from a wallet instead?** Same code, with a payment fetch in place of the credits key:

```ts
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const payClient = new x402Client();
registerExactEvmScheme(payClient, { signer: privateKeyToAccount(process.env.AGENT_KEY as `0x${string}`) });
const payFetch = wrapFetchWithPayment(fetch, payClient);

const { tools, toolMessages } = await agent402Toolkit({ slugs: ["search", "answer"], freeOnly: false, fetch: payFetch, x402Client: payClient });
```

**No key and no wallet yet?** The pure-CPU tools (hash, uuid, base64, markdown, JSON and more) run free with proof-of-work. With `slugs` and nothing to pay with, `freeOnly` defaults to true and keeps only those tools:

```js
const { tools, execute } = await agent402Toolkit({ slugs: ["hash", "uuid", "json-to-csv"] });
```

## Use with the Responses API

`tools` is the Chat Completions shape (`{ type: "function", function: { name, description, parameters } }`). The Responses API takes a flat one (`{ type: "function", name, description, parameters, strict }`), so pass it `responsesTools`, the same tools in that shape (or convert a list of your own with `toResponsesTools(tools)`):

```ts
import OpenAI from "openai";
import { agent402Toolkit } from "agent402-function-calling";

const openai = new OpenAI();
const { responsesTools, functionCallOutputs } = await agent402Toolkit({ slugs: ["hash"] });

const input: OpenAI.Responses.ResponseInput = [{ role: "user", content: "Hash 'hello world' with sha256." }];
for (let turn = 0; turn < 4; turn++) {
  const res = await openai.responses.create({ model: "gpt-6-luna", input, tools: responsesTools });
  input.push(...(res.output as OpenAI.Responses.ResponseInputItem[]));
  const outputs = await functionCallOutputs(res); // one function_call_output per function_call
  if (!outputs.length) { console.log(res.output_text); break; }
  input.push(...outputs);
}
```

`agent402Toolkit()` resolves to `{ tools, responsesTools, execute, client, dropped }` and the loop helpers: `toolMessages(message)` and `toolMessage(call)` for Chat Completions, `functionCallOutputs(response)` and `functionCallOutput(item)` for the Responses API. `execute(name, args)` runs one tool call yourself. The Assistants API is not covered.

`agent402Toolkit` is the name from this release on; `agent402Tools`, the earlier name, is the same function and stays exported.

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

A failed call throws an `Agent402Error`: `execute(name, args)` (and each tool's own callback) throws the same classes as `agent402-client`, re-exported from `agent402-client`. Branch on `e.code`, not on the message:

| `code` | Class | What happened |
|---|---|---|
| `INSUFFICIENT_FUNDS` | `InsufficientFundsError` | The paying wallet holds too little for this call (HTTP 402). `e.needs` names the network, the asset and the amount. |
| `PAYMENT_REFUSED` | `PaymentRefusedError` | Another HTTP 402. From a credits key (`e.credits` is true): its balance is too low (`e.reason` is `insufficient`), a limit set on it refused the call, or the tool takes a wallet only; read the balance, and top up where credits are on sale, at https://agent402.tools/credits/account (`e.balancePage`). From a wallet: check its balance first. |
| `PAYMENT_SETUP_REQUIRED` | `WalletRequiredError`, `PaymentSetupRequiredError` | `e.code` is `PAYMENT_SETUP_REQUIRED` when a tool needs a way to pay. A credits key, bought by card, pays for most paid tools. A few take only a wallet. **Breaking in 0.7.0:** `e.code` was `"WALLET_REQUIRED"`. This version needs `agent402-client` 1.0.0 or later, and earlier versions of this package keep the earlier client and the earlier code. Code that compares `e.code` with the string `"WALLET_REQUIRED"`, or uses that string as a `switch` case, stops matching once you update: compare with `"PAYMENT_SETUP_REQUIRED"`. With `returnErrors: true`, `error.code` in the result changed the same way. Code that checks `instanceof WalletRequiredError`, `e.name` or `ERROR_CODES.WalletRequiredError` keeps working. The old string is on the error as `e.legacyCode`. |
| `BAD_INPUT` | `BadInputError` | The server refused the input (HTTP 400, 413, 414, 415 or 422; `e.body` is its answer), or a field the route lists as required is missing, refused before a wallet signs (`e.missing`, `e.status` null). |
| `UNKNOWN_TOOL` | `UnknownToolError` | The catalog has no tool with that slug. |
| `SPENDING_LIMIT` | `SpendingLimitError` | One of your caps refused the call. |
| `SERVER_ERROR` | `ServerError` | The server failed (HTTP 500 and above). |

The other codes are `RATE_LIMITED` (HTTP 429, with `retryAfterSeconds`), `REQUEST_FAILED` (another error status), `NETWORK_ERROR` (no answer arrived; the message names the host tried) and `CALL_FAILED` (an error raised in this process, on `cause`). Every one carries `status` (the HTTP status, or null), `reason` (the server's own word, such as `insufficient-funds`) `body` (the server's answer) and `paid` (false: nothing was paid; `"unknown"`: a payment was sent and its outcome is not known). A wrong argument (a slug that is not a string, say) stays a `TypeError`.

```js
import { Agent402Error } from "agent402-function-calling";

try { await execute(name, args); }
catch (e) {
  if (!(e instanceof Agent402Error)) throw e;
  if (e.code === "INSUFFICIENT_FUNDS") console.log("fund the wallet:", e.needs);
  else if (e.code === "PAYMENT_REFUSED" && e.credits) console.log("credits did not pay:", e.message, e.balancePage);
  else if (e.code === "BAD_INPUT") console.log("fix the input:", e.body);
  else console.log(e.code, e.status, e.message);
}
```

**Hand the failure to the model instead.** Pass `returnErrors: true` and a failed call resolves to `{ ok: false, error: { code, message, nextStep, status, reason } }` in place of throwing, so the model reads what went wrong and what to do next (`nextStep` says it in words: top up the credits balance, fund the wallet, fix the input, pick another tool). The loop helpers the toolkit returns (`toolMessages`, `functionCallOutputs`) do this for you whatever the option says: a failed call, or arguments that are not JSON, becomes the content of that call's tool message.

An unfunded attempt does not count against your spending caps on the built-in host (`https://agent402.tools`): its refusal says nothing was paid, so nothing stays held. Another host's refusal is not taken at its word, and the amount signed stays held until its authorization expires. A failed credits call holds nothing when the answer states that nothing was charged; when it does not, its price stays held.

**A slug that was left out.** With a credits key or a wallet set, the paid tools you name in `slugs` are in the list. A named slug is left out when the catalog does not have it, when it is paid and no way to pay is set, or when only a credits key is set and the tool takes a wallet only (`creditsPay: false` in `GET /api/pricing`: the memory tools, and the routes that buy from an outside seller). One warning names each and why, and the returned `dropped` lists them (`[{ slug, reason, detail }]`). `onDroppedSlug: "throw"` fails instead, `onDroppedSlug: "ignore"` says nothing. An explicit `freeOnly` always wins: `true` keeps free tools only, with no warning; `false` keeps every slug you named, and warns about one the credits key cannot pay for.

## Default tool set

Called without `slugs`, `agent402Toolkit()` returns a small default set, far below the tool-list caps many model hosts set: `catalog_search`, `catalog_find` and `catalog_call`, plus the flagship tools the hosted MCP connector lists (those the catalog serves). `catalog_call` runs any other catalog tool by slug, so the whole catalog stays one call away, and `execute(name, args)` runs the three catalog tools too. Most flagships are paid: pass `creditsKey` (a credits key bought by card) or `fetch` (a wallet) to pay them, or `freeOnly: true` to leave them out. With a credits key as the only payment, the set leaves out the tools a credits key does not pay for (`memory-read` and `memory-write`, which are tied to the paying wallet).

- `slugs: [...]` lists exactly those catalog tools.
- `fullCatalog: true` lists every catalog tool instead. It is opt-in: many model hosts cap or degrade a long tool list.
- `freeOnly` keeps only the tools that run free with proof of work. Left out: false for a `slugs` list with a credits key or a wallet set, true for one with neither, and true for `fullCatalog`. The default set keeps its flagships unless you pass `freeOnly: true`.

```js
const { tools, execute } = await agent402Toolkit({ fetch: payFetch, x402Client: payClient }); // the default set
const whole = await agent402Toolkit({ fullCatalog: true, freeOnly: false, fetch: payFetch, x402Client: payClient }); // every catalog tool
```

## More paid tools from a wallet

The rest of the paid catalog (browser, network, memory) is paid the same way: list the slugs beside `freeOnly: false` and the same `payFetch`.

```js
const { tools, execute } = await agent402Toolkit({
  slugs: ["extract", "render", "screenshot"],
  freeOnly: false,
  fetch: payFetch,
  x402Client: payClient,
});
```

## Signed receipts

Pass `withReceipt: true` and every tool call resolves to
`{ result, receipt, paymentResponse }` in place of the answer alone: `receipt`
is the `Agent402-Receipt` header of the delivered answer (a compact JWS; null
when the server signed none, as on an unpaid call) and `paymentResponse` the
decoded x402 settlement (null on another rail). Check a receipt with
`verifyReceipt` from `agent402-client`. It is off by default, so the model sees
the answer as before; it needs an `agent402-client` release with
`callWithReceipt`. For one call of your own, the client gives the same fields,
with `withReceipt` or without:

```js
import { agent402Toolkit } from "agent402-function-calling";

const { client } = await agent402Toolkit({ slugs: ["dns-lookup"] }); // AGENT402_CREDITS_KEY pays
const { result, receipt } = await client.callWithReceipt("dns-lookup", { host: "example.com" });
console.log(result, receipt); // a paid tool: the receipt is signed for a settled payment
```

`receipt` is null when nothing was paid (a free tool such as `hash` run with
proof-of-work, a free first call, a free-mode server) and when the server
signs no receipts.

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

Install the client first (`npm install mppx viem`). Pass an mppx client as `mppClient` (agent402-client 0.15.0 or later, which
this version requires). Under a cap, MPP charges are paid only through it,
not through a payment `fetch`: each charge is priced from its challenge and
checked against every cap before the signer runs. Pass `x402Client` and
`mppClient` together to pay either wire under the same caps.
Only a `tempo` or `evm` charge in a known dollar asset is paid this way; a session or another method is refused before anything is signed.

```ts
import { Mppx, evm, tempo } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_KEY as `0x${string}`);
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

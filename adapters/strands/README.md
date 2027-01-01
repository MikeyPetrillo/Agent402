# agent402-agent-loop-tools

[Agent402](https://agent402.tools) tools for use with [Strands Agents](https://strandsagents.com) (TypeScript):
turn 500+ pay-per-call web tools into
Strands `tool({...})` instances your agent can invoke. Payment is handled
underneath: proof-of-work for the compute-payable tools (no wallet), and the
payment you set up for paid tools: an `@x402/fetch` fetch with its
`x402Client` (x402 in USDC on 10 chains, USDG on Robinhood Chain or USD1 on BNB Chain), or an
mppx client passed as `mppClient` (MPP). `agent402Tools()` resolves to an object, `{ tools, execute, client }`. In `agent402-stream-tools`, `agent402-runner-tools`, `agent402-dev-kit-tools` and `agent402-structured-tools` a function of the same name resolves to the framework's tool list alone (four meta tools, no `execute`); [the package table](https://github.com/MikeyPetrillo/Agent402/blob/main/client/README.md#which-package-for-which-framework) lists every package and what it gives.

Works with Strands Agents (`@strands-agents/sdk`) wherever it runs, including on Amazon Bedrock AgentCore. Agent402 is not affiliated with or endorsed by Amazon Web Services.

Formerly `agent402-strands`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://agent402.tools/what-is-x402) and [MPP](https://agent402.tools/what-is-mpp) (Machine Payments Protocol). Every wallet-paid endpoint answers both on the same 402; paid tools take a prepaid credits key bought by card, or a wallet: over x402 through an `@x402/fetch` fetch and its `x402Client`, or over MPP through an mppx client passed as `mppClient`.


> **Breaking in 0.7.0:** the error code `"WALLET_REQUIRED"` is now `"PAYMENT_SETUP_REQUIRED"`. See [When a call fails](#when-a-call-fails).

## Install

```bash
npm install agent402-agent-loop-tools @strands-agents/sdk zod
```

Requires Node.js 22 or later.

ES modules. From CommonJS, `require("agent402-agent-loop-tools")` works on Node.js 22.12 and later; on 22.0 to 22.11 use `await import("agent402-agent-loop-tools")`.

Supported framework versions: `@strands-agents/sdk` `>=1 <2` and `zod` `>=3 <5` (the peer dependency ranges; the SDK's current releases ask for zod 4 themselves).

That is all the free tier and a credits key need. To pay from a wallet, add `npm install @x402/fetch @x402/core @x402/evm viem`.

```js
import { agent402Tools } from "agent402-agent-loop-tools";

// No LLM key, credits key or wallet needed: load the tools and run one free tool. Your machine solves a small puzzle instead of paying.
const { tools, execute } = await agent402Tools({ slugs: ["hash"] });
console.log(tools.length, await execute("hash", { text: "hello world", algo: "sha256" }));
```

## Paid tools by card: a credits key

No wallet is needed to pay. A prepaid credits key (`a402_...`), bought by card at
https://agent402.tools/credits (that page says whether new keys are on sale), pays
most paid tools, the ones on Agent402's own services:

```js
import { agent402Tools } from "agent402-agent-loop-tools";

const { tools } = await agent402Tools({ creditsKey: process.env.AGENT402_CREDITS_KEY });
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
import { creditsBalance } from "agent402-agent-loop-tools";
const { valid, balanceUsd, message } = await creditsBalance();   // reads AGENT402_CREDITS_KEY, or pass { creditsKey }
```

A slow tool (research, for example) runs as a job: it is asked for once, paid once,
and polled until its answer is ready, for up to 15 minutes. A job that outlives that throws `AsyncJobPendingError`; the same call made
again with these tools collects the answer without paying a second time.

## Use

```ts
import { Agent } from "@strands-agents/sdk";
import { agent402Tools } from "agent402-agent-loop-tools";

// Web search, then a cited answer: both paid tools, paid here from the credits key.
const { tools } = await agent402Tools({
  slugs: ["search", "answer"],   // pick what you need
  freeOnly: false,
  creditsKey: process.env.AGENT402_CREDITS_KEY,
  returnErrors: true,    // too little balance or a refused input is the tool's result, so the model reads why
});

// The agent prints as it works. With no model passed, Strands uses its default model provider (Amazon Bedrock), which needs AWS credentials.
const agent = new Agent({ tools });
await agent.invoke("Search the web for x402 payment protocol adoption, then answer with citations: what is the x402 payment protocol?");
```

**Paying from a wallet instead?** Same code, with a payment fetch in place of the credits key:

```ts
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const payClient = new x402Client();
registerExactEvmScheme(payClient, { signer: privateKeyToAccount(process.env.AGENT_KEY as `0x${string}`) });
const payFetch = wrapFetchWithPayment(fetch, payClient);

const { tools } = await agent402Tools({ slugs: ["search", "answer"], freeOnly: false, fetch: payFetch, x402Client: payClient, returnErrors: true });
```

**No key and no wallet yet?** The pure-CPU tools (hash, uuid, base64, markdown, JSON and more) run free with proof-of-work. With `slugs` and nothing to pay with, `freeOnly` defaults to true and keeps only those tools:

```ts
const { tools } = await agent402Tools({
  slugs: ["hash", "uuid", "json-to-csv"],
});
```

That's it. The agent now has those tools available; when it calls one, the
adapter signs an x402 payment (paid tier) or solves a proof-of-work (free
tier) under the hood and returns the result as a structured object.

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
import { Agent402Error } from "agent402-agent-loop-tools";

try { await execute(name, args); }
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

**A slug that was left out.** With a credits key or a wallet set, the paid tools you name in `slugs` are in the list. A named slug is left out when the catalog does not have it, when it is paid and no way to pay is set, or when only a credits key is set and the tool takes a wallet only (`creditsPay: false` in `GET /api/pricing`: the memory tools, and the routes that buy from an outside seller). One warning names each and why, and the returned `dropped` lists them (`[{ slug, reason, detail }]`). `onDroppedSlug: "throw"` fails instead, `onDroppedSlug: "ignore"` says nothing. An explicit `freeOnly` always wins: `true` keeps free tools only, with no warning; `false` keeps every slug you named, and warns about one the credits key cannot pay for.

## Default tool set

Called without `slugs`, `agent402Tools()` returns a small default set, far below the tool-list caps many model hosts set: `catalog_search`, `catalog_find` and `catalog_call`, plus the flagship tools the hosted MCP connector lists (those the catalog serves). `catalog_call` runs any other catalog tool by slug, so the whole catalog stays one call away, and `execute(name, args)` runs the three catalog tools too. Most flagships are paid: pass `creditsKey` (a credits key bought by card) or `fetch` (a wallet) to pay them, or `freeOnly: true` to leave them out. With a credits key as the only payment, the set leaves out the tools a credits key does not pay for (`memory-read` and `memory-write`, which are tied to the paying wallet).

- `slugs: [...]` lists exactly those catalog tools.
- `fullCatalog: true` lists every catalog tool instead. It is opt-in: many model hosts cap or degrade a long tool list.
- `freeOnly` keeps only the tools that run free with proof of work. Left out: false for a `slugs` list with a credits key or a wallet set, true for one with neither, and true for `fullCatalog`. The default set keeps its flagships unless you pass `freeOnly: true`.

```js
const { tools, execute } = await agent402Tools({ fetch: payFetch, x402Client: payClient }); // the default set
const whole = await agent402Tools({ fullCatalog: true, freeOnly: false, fetch: payFetch, x402Client: payClient }); // every catalog tool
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
import { agent402Tools } from "agent402-agent-loop-tools";

const { client } = await agent402Tools({ slugs: ["dns-lookup"] }); // AGENT402_CREDITS_KEY pays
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

Install the client first (`npm install mppx viem`). Pass an mppx client as `mppClient` (agent402-client 0.15.0 or later, which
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
  freeOnly?: boolean;     // only compute-payable tools; default true with no way to pay, and for fullCatalog
  fetch?: typeof fetch;   // an @x402/fetch-wrapped fetch (only for paid tools)
  maxPerCallUsd?: number | string; // per-call ceiling ($5 by default from agent402-client 0.10.0; 0 or "off" turns it off)
  dailyLimitUsd?: number;
  maxPerHostUsd?: number;
  x402Client?: object;    // the @x402/core client fetch wraps, so caps hold at signing
  mppClient?: Mppx;      // an mppx client (or any signer with createCredential): MPP charges paid under the caps
  returnErrors?: boolean; // a failed call resolves to { ok: false, error } in place of throwing
  onDroppedSlug?: "warn" | "throw" | "ignore"; // a slug left out of the list: warn (default), throw or say nothing
}): Promise<{
  tools:   StrandsTool[];                       // pass to `new Agent({ tools })`
  execute: (name, args) => Promise<unknown>;    // pays under the hood
  client:  Agent402;                            // raw buyer SDK (find()/call()/clearCache())
  dropped: { slug: string; reason: "unknown" | "wallet-required"; detail: string }[]; // slugs left out, and why
}>;

agent402Execute(opts?: {
  baseUrl?: string;
  fetch?: typeof fetch;
  maxPerCallUsd?: number; dailyLimitUsd?: number; maxPerHostUsd?: number; x402Client?: object; mppClient?: Mppx;
}): (name, args) => Promise<unknown>;
```

`freeOnly: true` (the default for `fullCatalog`, and for `slugs` with no way to pay set) filters
to the compute-payable (pure-CPU) tools - every one of them works with no wallet, paid in a fraction of a second
of CPU via proof-of-work. Set a credits key, or pass an
`@x402/fetch`-wrapped `fetch` with its `x402Client`, or an `mppClient`, to reach the paid tools (the network- and
disk-touching ones, and most skill packs). The live split is on
`/api/pricing` (`computePayable` per entry).

## Sibling adapters

Same shape (`{ tools, execute, client }`), different framework:

- [`agent402-function-calling`](https://www.npmjs.com/package/agent402-function-calling) - OpenAI function-calling
- [`agent402-messages-tools`](https://www.npmjs.com/package/agent402-messages-tools) - Anthropic Messages
- [`agent402-function-tools`](https://www.npmjs.com/package/agent402-function-tools) - LlamaIndex TS

A different shape (the framework's own tool list of four meta tools, from a function also named `agent402Tools`):

- [`agent402-stream-tools`](https://www.npmjs.com/package/agent402-stream-tools) - Vercel AI SDK
- [`agent402-structured-tools`](https://www.npmjs.com/package/agent402-structured-tools) - LangChain JS / LangGraph

Source: [`adapters/strands/`](https://github.com/MikeyPetrillo/Agent402/tree/main/adapters/strands).
Issues + PRs welcome on the [main repo](https://github.com/MikeyPetrillo/Agent402).
MIT licensed.

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

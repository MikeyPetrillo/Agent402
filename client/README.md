# agent402-client

Your AI can read about the world. Agent402 lets it act: open a live page, pull today's rates and market data, decode a barcode, or make an image or a voice clip, one call at a time. Live data comes straight from its source, with the time it was read. Pay per call by card, or from a wallet over x402 and MPP.

Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402, across x402 and MPP, with signed receipts on successful direct calls. 500+ ready tools on the same rails.

![A paid call on Agent402: the request, the 402 with its price, the signature, the settlement, the answer and the signed receipt](https://raw.githubusercontent.com/MikeyPetrillo/Agent402/main/docs/media/agent402-call.gif)

A tiny buyer-side client for [Agent402](https://agent402.tools) (and any Agent402
instance) - the buy side of [Agentic Finance](https://agent402.tools/agentic-finance),
agents paying per request over x402 or MPP. **Resolve a task to a tool, then call it - with payment handled for
you.** Free pure-CPU tools settle with a built-in proof-of-work (no wallet, zero
dependencies); paid tools settle through a prepaid credits key bought by card (no wallet), or from a wallet through the `x402Client` and/or `mppClient` you
provide (held to your spending caps, $5 per call by default) or your payment `fetch` alone with the caps off. Results are cached, and every
send carries an `Idempotency-Key` that is stable per client and per operation, so
a repeat of a lost response replays the paid answer; "Retries and double
charges" says how that works for each way to pay.

> **Breaking in 1.0.0:** the error code `"WALLET_REQUIRED"` is now `"PAYMENT_SETUP_REQUIRED"`. See [When a call fails](#when-a-call-fails).

```bash
npm install agent402-client
```

That is all the free tier and a credits key need. Paying from a wallet over x402
needs four more packages: `npm install @x402/fetch @x402/core @x402/evm viem`.

Requires Node.js 22 or later.

ES modules. From CommonJS, `require("agent402-client")` works on Node.js 22.12 and later; on 22.0 to 22.11 use `await import("agent402-client")`.

Runnable copy of the free-tier quickstart below: [`examples/hello-agent402.js`](https://github.com/MikeyPetrillo/Agent402/blob/main/examples/hello-agent402.js) - discover a tool and call it in ~15 lines, no wallet.

## Which package for which framework

Each package below is one framework's shape over the same catalog and the same payment code. The last column matters when you move between two of them: several export a function named `agent402Tools`, and it does not resolve to the same thing in each.

| You use | Install | Earlier name | Framework versions (the peer range) | What the main export gives |
|---|---|---|---|---|
| Your own code, no framework | `agent402-client` | | | `new Agent402()`: `find()`, `call()` |
| OpenAI API (Chat Completions, Responses) | `agent402-function-calling` | formerly `agent402-openai-tools` | `openai`: not a dependency, the tools are plain JSON | `agent402Toolkit()` (also exported as `agent402Tools`): an object, `{ tools, execute, client }`, one tool per catalog tool |
| Claude Messages API | `agent402-messages-tools` | formerly `agent402-anthropic-tools` | `@anthropic-ai/sdk`: not a dependency, the tools are plain JSON | `agent402Tools()`: an object, `{ tools, execute, client }`, one tool per catalog tool |
| LlamaIndex TS | `agent402-function-tools` | formerly `agent402-llamaindex` | `llamaindex` `>=0.12.0 <1` | `agent402Tools()`: an object, `{ tools, execute, client }`, one tool per catalog tool |
| Strands Agents | `agent402-agent-loop-tools` | formerly `agent402-strands` | `@strands-agents/sdk` `>=1 <2` | `agent402Tools()`: an object, `{ tools, execute, client }`, one tool per catalog tool |
| AI SDK (`ai`) | `agent402-stream-tools` | formerly `agent402-ai-sdk` | `ai` `>=3 <8` | `agent402Tools()`: the four meta tools as an object keyed by tool name, with no `execute` beside it |
| OpenAI Agents SDK | `agent402-runner-tools` | formerly `agent402-openai-agents` | `@openai/agents` `>=0.0.1 <1` | `agent402Tools()`: the four meta tools as an array |
| Agent Development Kit for TypeScript | `agent402-dev-kit-tools` | formerly `agent402-google-adk` | `@google/adk` `>=1 <3` | `agent402Tools()`: the four meta tools as an array |
| LangChain.js and LangGraph | `agent402-structured-tools` | formerly `agent402-langchain` | `@langchain/core` `>=0.3 <2` | `agent402Tools()`: the four meta tools as an array |
| AgentKit | `agent402-action-provider` | formerly `agent402-agentkit` | `@coinbase/agentkit` `>=0.10.0 <1` | `agent402ActionProvider()`: an action provider with three actions |
| elizaOS | `agent402-actions-plugin` | formerly `elizaos-plugin-agent402` | `@elizaos/core` 1.x, and the 2.x line | `agent402Plugin`: a plugin with three actions |
| GAME framework | `agent402-worker-functions` | | `@virtuals-protocol/game` `>=0.1.14 <0.2` | `agent402Worker()`: a worker; `agent402Functions()`: its functions |
| OpenClaw | `agent402-model-provider` | formerly `agent402-openclaw` | | a model provider plugin and a local proxy |
| LangChain for Python | `agent402-structured-tools` on PyPI | formerly `agent402-langchain` on PyPI | `langchain-core` `>=0.2` | `Agent402Toolkit().get_tools()`: a list of tools |
| GAME framework for Python | `agent402-worker-functions` on PyPI | | `game-sdk` `==0.1.5` | `agent402_worker_config()`: a worker; `agent402_functions()`: its functions |

The four meta tools are `agent402_find`, `agent402_route`, `agent402_call` and `agent402_about`: the model finds a tool and calls it by slug. The packages that give one tool per catalog tool list a small default set and take `slugs` for others. All of them throw the same error classes with the same `code` values (see "When a call fails").

## Free tier (proof-of-work, no wallet)

```js
import { Agent402 } from "agent402-client";

const a = new Agent402();                       // → https://agent402.tools

// Don't know the slug? Resolve a task in one call.
const matches = await a.find("extract the article from a url");
// → [{ slug: "extract", free: false, freeVia: null, price, route, inputSchema, example, ... }]

// Call it - proof-of-work is solved automatically for free tools.
const out = await a.call("hash", { text: "hello world", algo: "sha256" });
console.log(out.hex);
```

**Free or paid?** Every `find()` row carries `free`: `true` means `call()` runs the tool with no wallet, paid for by proof-of-work (`freeVia: "proof-of-work"`); `false` means it is a paid tool and needs a credits key (bought by card) or a payment `fetch` (a wallet). A row with `creditsPay: false` takes a wallet only (the memory tools, and the routes that buy from an outside seller): a credits key is refused there and nothing is charged. `creditsPayFor(row)` answers the same question for a `GET /api/pricing` row. `free` is the catalog's own `computePayable` field under a plainer name; `computePayable`, `price` and the rest of the row are unchanged. A free tool still shows a `price`: that is what a wallet would pay for the same call.

The proof-of-work is solved on a worker thread, so your process keeps serving
while it searches, and a challenge asking for more than 28 bits
(`MAX_POW_DIFFICULTY`, the most an Agent402 server asks) is refused rather than
searched (since 0.9.0).

## Paid tools with no wallet: a credits key

No wallet is needed to pay. A prepaid credits key, sold by card at
[agent402.tools/credits](https://agent402.tools/credits) while packs are on sale (the page
says whether they are), starts `a402_`. It pays for most paid tools, the ones on
Agent402's own services: pass it
as `creditsKey` and the SDK sends `Authorization: Bearer a402_...` on paid
calls (the wallet-scoped routes, memory and usage, refuse it and need a wallet, as do
the routes that buy from an outside seller: the route-execute tiers,
`seller-payability`, `decide-execute` and the flight routes); the server authorizes
against the key's balance before the handler runs and debits the list price only
on a successful answer (the `X-Credits-Balance` header carries what is
left; credits never expire, and a balance with no activity for several years may
have to be paid to a state's unclaimed property program, where the owner can claim
it). A refused call throws with the balance; nothing is
debited.

```js
const client = new Agent402({ creditsKey: "a402_..." });
await client.call("whois", { domain: "example.com" }); // debited per successful call
```

With `AGENT402_CREDITS_KEY` set in the environment, `new Agent402()` reads it:
no option is needed. An option you pass wins, and so does a wallet (`fetch`,
`x402Client`, `mppClient` or `gateway`); `creditsKey: null` reads neither. A
browser has no environment, so pass the option there.

A key is read the way people paste one: spaces, quotes and a leading `Bearer `
around it are dropped. A key that is malformed in any other way throws a
`TypeError` from the constructor. `normalizeCreditsKey(value, "MY_KEY")` is the
same check.

Is the key valid, and what is left? Ask for free:

```js
import { creditsBalance } from "agent402-client";
const { valid, balanceUsd, message } = await creditsBalance(); // or client.balance()
console.log(message); // "The key works. $4.99 is left."
```

A key that does not work resolves to `valid: false` with a `reason`
(`"not-set"`, `"malformed"`, `"unknown"`, `"disabled"`, `"refunded"`).

A balance too low for a call is `PAYMENT_REFUSED` with `e.credits` true,
`e.reason` `"insufficient"` and `e.paid` false; read the balance, and top up where
credits are on sale, at `e.balancePage` (https://agent402.tools/credits/account).
A failed credits call holds nothing against the caps when its answer states
`"charged": false`, or says so in plain words; an answer that does not state it keeps the price held.

The same `maxPerCallUsd` / `dailyLimitUsd` / `maxPerHostUsd` caps apply (a
credits call reserves its price like a wallet call). A payment `fetch` still wins
when both are given, and free pure-CPU tools keep settling with proof-of-work.
The same Bearer header also reads the balance directly, e.g. `curl -H "Authorization: Bearer a402_..." https://agent402.tools/api/credits/balance`.

## Paid tools from a wallet: x402 or MPP, your choice of wire

Paying from a wallet, a tool settles in USDC. The SDK never touches your key: pass a
payment-aware `fetch` and it pays 402s for you. Two wires work out of the box,
because every wallet-paid route on Agent402 carries both offers on the same 402:

**Over MPP** (Machine Payments Protocol) with the [`mppx`](https://www.npmjs.com/package/mppx) client - USDC on Base/Celo (`evm`), or natively on Tempo (`tempo`):

```js
import { Mppx, evm, tempo } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";
import { Agent402, normalizeEvmKey } from "agent402-client";

const account = privateKeyToAccount(normalizeEvmKey(process.env.AGENT_KEY));
// The evm method signs for the tokens you list: USDC on Base and on Celo.
const mppClient = Mppx.create({ methods: [tempo.charge({ account }), evm.charge({ account, currencies: [evm.assets.base.USDC, evm.assets.celo.USDC] })], polyfill: false });

// The client pays MPP itself with mppClient: it prices the 402's challenge and
// checks it against every cap before mppClient signs (or, in push mode, broadcasts).
const a = new Agent402({ mppClient, dailyLimitUsd: 2 });
const verdict = await a.call("sql-guard", { sql: "UPDATE users SET plan = 'pro' WHERE id = 42" });
```

The SDK's reservations and caching apply identically on the MPP path (pinned
by `scripts/test-client-mpp.js` in the parent repo, which buys through the SDK
with a real mppx client). Under a cap the client hands `mppClient` exactly one
challenge that fits what the caps leave, so the amount it signs is the amount
checked, and a credential that names another challenge is not sent. Pass
`x402Client` and `mppClient` together to pay either wire under the same caps.

**Over x402** with [`@x402/fetch`](https://www.npmjs.com/package/@x402/fetch) - this snippet registers the EVM scheme, so it pays USDC on the EVM x402 chains; register the matching scheme package as well to pay on Solana, Stellar or Algorand. It uses four packages this one does not install for you:

```bash
npm install agent402-client @x402/fetch @x402/core @x402/evm viem
```

```js
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { Agent402, normalizeEvmKey } from "agent402-client";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(normalizeEvmKey(process.env.AGENT_KEY)) });
const payFetch = wrapFetchWithPayment(fetch, client);

// Under a cap the client pays x402 itself with the client (payFetch is used with the caps off).
const a = new Agent402({ fetch: payFetch, x402Client: client });
const article = await a.call("extract", { url: "https://agent402.tools/guides/x402-in-5-minutes" });
```

`normalizeEvmKey` reads a private key with or without its `0x` prefix, and with
surrounding spaces, line breaks or quotes (a value copied out of a JSON or
`.env` file), as `0x` plus 64 hex characters. Anything else throws an error that
names the variable (`normalizeEvmKey(value, "MY_KEY")`) and the expected form,
never the value; an unset variable is said to be not set.

On Base, an x402 exact payment is a signature (EIP-3009): the facilitator submits it and pays the gas, so the paying wallet needs only USDC, no ETH.

A paid tool called with neither a `creditsKey` nor a paying `fetch` (x402 or MPP)
throws `WalletRequiredError` (`code: "PAYMENT_SETUP_REQUIRED"`,
`status: 402`, `paid: false`); nothing is signed or charged:

```js
import { Agent402, WalletRequiredError } from "agent402-client";

try { await new Agent402().call("extract", { url: "https://example.com" }); }
catch (e) { if (e instanceof WalletRequiredError) console.log("pass { creditsKey } (bought by card) or { fetch } (x402 or MPP)"); }
```

## When a call fails

Every failure of `call()` (and of `find()`, `route()` and the other reads) is an `Agent402Error` with a stable `code`, so one `instanceof Agent402Error` catches the family and a `switch (e.code)` tells them apart. The framework adapters throw the same classes with the same codes.

| `code` | Class | What happened | Paid? |
|---|---|---|---|
| `INSUFFICIENT_FUNDS` | `InsufficientFundsError` | The paying wallet (or Gateway deposit) holds too little, or has no account for the asset: HTTP 402 with reason `insufficient-funds` or `no-token-account`. `e.needs` names the network, asset and amount. | No on the built-in host; see below |
| `PAYMENT_SETUP_REQUIRED` | `WalletRequiredError`, `PaymentSetupRequiredError` | `e.code` is `PAYMENT_SETUP_REQUIRED` when a tool needs a way to pay. A credits key, bought by card, pays for most paid tools. A few take only a wallet. **Breaking in 1.0.0:** `e.code` was `"WALLET_REQUIRED"`. Code that compares `e.code` with the string `"WALLET_REQUIRED"`, or uses that string as a `switch` case, stops matching once you update: compare with `"PAYMENT_SETUP_REQUIRED"`. `error.code` in a `toolErrorResult` changed the same way. Code that checks `instanceof WalletRequiredError`, `e.name` or `ERROR_CODES.WalletRequiredError` keeps working. The old string is on the error as `e.legacyCode`. A project can hold two copies of this client, because an adapter version from before this change installs its own earlier one, whose errors still say `"WALLET_REQUIRED"`. `instanceof WalletRequiredError` holds across both copies, so check that and not the string. | No |
| `BAD_INPUT` | `BadInputError` | The server refused the input: HTTP 400, 413, 414, 415 or 422, `e.body` its answer. Or a field the route's 402 lists as required is missing, refused here before a wallet signs: `e.missing` names it and `e.status` is null. | No when the refusal came before the payment (it does on Agent402 for an input that fails the tool's own checks) |
| `UNKNOWN_TOOL` | `UnknownToolError` | The catalog has no tool with that slug. `e.status` is 404. | No |
| `SPENDING_LIMIT` | `SpendingLimitError` | One of your caps refused the call. `e.limit` names it. | No, unless `e.paid` says `"unknown"` |
| `PAYMENT_REFUSED` | `PaymentRefusedError` | Another HTTP 402 answered a request that could pay. `e.reason` is the server's word. From a credits key (`e.credits` is true) the balance is too low, a limit set on it refused the call, or the tool takes a wallet only: top up or change the limit at `e.balancePage`. From a wallet, check its balance first. | See `e.paid` |
| `RATE_LIMITED` | `RateLimitedError` | HTTP 429. `e.retryAfterSeconds` says how long to wait. | See `e.paid` |
| `SERVER_ERROR` | `ServerError` | HTTP 500 and above. | See `e.paid` |
| `REQUEST_FAILED` | `RequestFailedError` | Any other error status. | See `e.paid` |
| `NETWORK_ERROR` | `NetworkError` | No answer arrived. The message names the host tried, and says nothing was paid when no payment had been sent. `e.cause` is the runtime's error. | See `e.paid` |
| `CALL_FAILED` | `CallFailedError` | An error raised in this process (a signer that threw, say), on `e.cause`. | See `e.paid` |

The codes from earlier releases are unchanged: `PAYMENT_REDIRECT`, `RESPONSE_TOO_LARGE`, `OUTPUT_VALIDATION`, `GATEWAY_PENDING`, `REQUEST_TIMEOUT`, `ASYNC_JOB_PENDING` (`ERROR_CODES` lists all of them).

Every error carries `status` (the HTTP status, or null when no server answered), `reason` (the server's own word, such as `insufficient-funds`, or null) and `body` (the server's parsed answer, or null); an error of one call also carries `slug` and `paid` (`false`, `true` or `"unknown"`). A wrong argument (a slug that is not a string, a cap that is not a number) stays a `TypeError` or `RangeError`. Until this release a server's error answer was a plain `Error` with `status`; it is now one of the classes above, still an `Error` with the same `status`.

```js
import { Agent402, Agent402Error } from "agent402-client";

try { await a.call("extract", { url: "https://example.com" }); }
catch (e) {
  if (!(e instanceof Agent402Error)) throw e;
  switch (e.code) {
    case "INSUFFICIENT_FUNDS": console.log("fund the wallet:", e.needs); break; // { network, asset, amount, usd }
    case "PAYMENT_REFUSED": console.log(e.credits ? `credits did not pay, see ${e.balancePage}` : "check the wallet's balance", e.message); break;
    case "BAD_INPUT": console.log("fix the input:", e.body); break;
    case "PAYMENT_SETUP_REQUIRED": console.log("pass { creditsKey } or { fetch }"); break;
    default: console.log(e.code, e.status, e.message);
  }
}
```

**An empty wallet.** An unfunded call to the built-in host throws `InsufficientFundsError` with `paid: false`, and nothing stays held against your caps: the host's refusal says the payment was not taken. From any other host the same answer leaves the signed amount in `heldUsd` (`paid: "unknown"`) until its authorization expires, because another seller's word is not proof that it did not settle.

`toolErrorResult(e)` turns any of these into a plain object to hand a model as a tool's result: `{ ok: false, error: { code, message, nextStep, status, reason } }`.

**What a new wallet gets for free.** With no wallet: the proof-of-work tools
(`find()` rows with `free: true`), within the host's rate limits. With a wallet: the
host may offer a first-call allowance, and it is the host's offer, with
conditions. It is on only while the host says so (the Access line of
`https://agent402.tools/agents.md` names the tools and the price cap while it
is; `extract` is not among them at the time of writing); it covers a wallet's
first EVM x402 `exact` payment to one of those tools; the wallet must already
hold the call's price, because the payment is checked as funded and then left
unused; and it stops for the day once the host's daily allowance is used. An
empty wallet gets `InsufficientFundsError`, not a free call.

A paid call the built-in host (`DEFAULT_BASE_URL`) serves free under its
first-call allowance (the answer carries `X-Agent402-Allowance: first-call` and
no settlement receipt, and the JSON body a `firstCallAllowance` field) is not
settled spend, and `spendingSummary().freeCalls` counts it; the payment that was
sent stays in `heldUsd`, against the caps, until its authorization expires
unused. From any other host the header alone is a paid call.

## Paying from a Circle Gateway deposit (batched, no gas per call)

Where a server offers it (Agent402 does on Arc and Base when its operator turns
it on; `/api/pricing` says under `payment.gatewayNanopayments`), the 402 carries
a second `exact` accept whose `extra.name` is `GatewayWalletBatched`. A buyer who
deposited USDC into Circle Gateway once (an on-chain transfer through Circle's
GatewayWallet contract; it pays gas once, and this SDK never deposits or
withdraws) pays each call by signing the same EIP-3009 authorization under the
Gateway domain the accept carries instead of the USDC contract's; Gateway
verifies it against the deposit, settles it off chain and lands the batch on
chain later. Pass the signer as the `gateway` option. Off by default: without it
nothing changes. The SDK has no dependencies: install `viem` for
`privateKeyToAccount`, or pass any EIP-712 signer with `address` and
`signTypedData`.

```js
import { Agent402, normalizeEvmKey } from "agent402-client";
import { privateKeyToAccount } from "viem/accounts";

const signer = privateKeyToAccount(normalizeEvmKey(process.env.AGENT_KEY)); // its address holds a Gateway deposit on Base or Arc
const a = new Agent402({ gateway: { signer }, maxPerCallUsd: 0.05 });
const out = await a.call("extract", { url: "https://agent402.tools/guides/x402-in-5-minutes" });
```

`signer` is any EIP-712 signer with `address` and `signTypedData` (a viem
account). `gateway.networks` (chain names, as `withNetworkPreference` takes, for
example `["arc"]`) limits which chains' batched accepts are signed; the default
is any EVM chain the 402 offers one on. The accept's `verifyingContract` must be
the chain's own GatewayWallet contract (`GATEWAY_VERIFYING_CONTRACTS`: Circle's
published address on each mainnet and testnet Gateway serves); a batched accept
naming another contract, or on a chain the table does not list, is never signed
(since 0.9.0), and `gateway.verifyingContracts` (`{ "eip155:<chainId>": "0x..." }`)
adds or replaces entries. The caps are checked against the
accept's own amount before anything is signed. A 402 with no batched accept this
signer may pay (another seller, an identity-bound route, a route with a lasting
effect) falls back to your payment `fetch` or `creditsKey` exactly as without the
option, and with neither fails with a 402 that says so. A refusal for a short
Gateway balance relays the server's hint and says to deposit first. A batched
accept asking for a validity window past seven days and an hour
(`GATEWAY_MAX_TIMEOUT_SECONDS`) is never signed: the signed authorization is a
bearer claim on the deposit until its `validBefore`. For the same reason a
batched authorization that was sent and refused stays valid until its
`validBefore` and keeps counting against the caps; only a signer that throws
before anything is sent releases the amount. The mechanism in full: [wiki: Circle Gateway](https://github.com/MikeyPetrillo/Agent402/wiki/Circle-Gateway).
Two helpers are exported for a client of your own: `gatewayAcceptOf(accepts,
networks?, verifyingContracts?)` and `signGatewayPayment(accept, { signer, resource, verifyingContracts? })`.

## Retries and double charges

Every send carries an `Idempotency-Key`. By default it is derived from the
client instance plus the operation (slug, params, output validator), so it is
the same key when the SDK retries inside one `call()` AND when your framework
calls `client.call(slug, params)` again after a timeout or a dropped connection.
With `{ cache: false }` or `{ cache: null }` on the call or on the client, identical calls are
treated as distinct purchases: nothing is served from or stored in the cache,
and the key is fresh per invocation. `clearCache()` also starts new keys, after any answer still owed to that call. Pass `idempotencyKey` yourself to override
either behavior: with the cache on, an answer is stored under the key you passed, so a new key buys a
fresh answer and the same key reads the stored one. Identical calls made at the same time with the cache on
share one request, one payment and one answer. Keys are scoped to the client instance: two processes
buying the same thing are two purchases.

What the server does with it depends on how the call was paid:

- **Prepaid credits and proof-of-work:** the server binds the key to the credits
  key (or the accepted solution) plus the route and body, and replays the
  original 200 for ten minutes. A retry of a lost response is not debited again.
- **x402 wallet on Base or another EVM chain (`exact`):** the same key, route
  and body from the same wallet within ten minutes returns the first answer, even
  when the wallet signed a fresh authorization: the new x402 payment is not settled
  (`X-Idempotent-Replay: true`, no `PAYMENT-RESPONSE`). So a call repeated
  through an `@x402/fetch`-wrapped fetch with one key pays once. The
  `payment-identifier` extension works as the key too. To buy a fresh answer to
  the same input on purpose, pass `{ cache: false }` or a new `idempotencyKey`.
  A file is kept like any answer, up to 96 MB. A stream is not kept, and now and
  then an answer cannot be: a repeat with the same key is then refused as already
  charged (`409`, `answer_not_kept`), and does not run again. After a call
  that failed once its payment was taken, resend that same payment; the client
  does.
- **x402 from a contract wallet, with Permit2 (`upto`), or on Solana, Stellar or
  Algorand:** the key is bound to the exact signed payment. Resending that signed
  payment replays; a freshly signed one is a new payment and can settle too.
- **On every x402 rail, with the `x402Client`
  passed** (the signing guard), the client resends for you: a paid request whose
  connection failed before the whole answer was in (the body included) is sent once more with the same signed
  header, the same key and body, over the client's own fetch, so one
  authorization settles at most once (`retryResets: false` turns this off). If the
  answer is still lost (a timeout, a dropped connection), the same `call()` made
  again within ten minutes sends that same signed payment, never a second one.
  A call with `{ cache: false }` first collects an answer still owed to that same
  call this way, and is a new purchase otherwise. The error of a lost answer has
  `paid: "unknown"` and `repeatUntil` (an ISO time), and its message says what
  repeating the call does; it says nothing was paid only when no payment left.
  Without it, on a rail where a fresh signature is a new payment, if that matters for your workload, use a credits key for the tools
  you retry, or keep the signed request and resend it yourself, exactly as it was. This client
  sends an `Idempotency-Key` with every call, and an answer bought under a key comes
  back only with that same key. A request first sent with no key is answered again for
  the same signed EVM payment, route and body inside the replay window, marked
  `X-Replayed-Answer: 1`; a file is kept only for a call that carried a key (identity-bound routes, routes with a lasting effect and
  streamed calls excepted).
- **A connection reset before any answer:** the SDK's own requests (proof-of-work,
  credits, discovery) are resent once when the connection failed before the
  server answered, for example on a kept-alive socket the edge had already
  closed (`retryResets: false` turns this off). Your `payFetch` is not wrapped,
  because a retry over a payment wrapper would sign a fresh authorization; with
  the `x402Client` passed, the paid request is resent with the payment already
  signed, as above. To get
  the same resend on the wallet path, put it under the wrapper:
  `wrapFetchWithPayment(resetRetryFetch(distrustFetch()), client)`. The resend
  carries the same signed header, and one authorization settles at most once.
- **Circle Gateway batched option:** a payment the server has not had confirmed
  by Gateway yet is answered `402` with reason `settlement-pending`; the SDK
  resends the same signed header after the server's `Retry-After` (never a new
  signature), and past three resends throws `GatewayPendingError` with
  `paymentHeader`, the header to resend later. See the section above.

## Workflows (skill packs)

For jobs that no single tool covers - e.g. "audit a domain", "build a stock
brief" - Agent402 ships curated multi-tool **skill packs**: several catalog
tools (most packs run three to seven) composed into a Claude-ready task template. Discover them the same way you'd
discover a tool:

```js
const packs = await a.findWorkflows("security audit");
// → [{ slug: "security-audit", title, tagline, toolSlugs, score, url, promptName }]

// Render the full prompt with arguments substituted in (same output as MCP prompts/get).
const { messages } = await a.getWorkflowPrompt("security-audit", { domain: "stripe.com" });
// → feed messages straight to any LLM
```

## Route a task across sellers

`find()` searches this host's own catalog. `route()` ranks tools for the same
kind of task description across the eligible, routable seller rows in the
host's current index: its own tools plus the outside sellers it has indexed and
holds as routable (not every seller everywhere). It is free and read-only, and
needs no wallet:

```js
const { query, include, results } = await a.route("screenshot a webpage", {
  k: 5,               // rows to return, 1 to 25
  include: "all",     // "all", "external" or "local"
  network: "base",    // optional chain filter: a short name or a CAIP-2 id
});
```

Rows belong to the server and come back unchanged. A typical row carries
`seller`, `slug`, `url`, `priceUsd`, `routerDispatchEligible` and
`routerDispatchReason`, plus `executeVia` when a tier can run it now, or
`executeViaWhenEligible` when one could once the row is eligible.

`executeVia` names the `route-execute*` tier whose cap covers the row's price.
It does not bind that row: the tier resolves a match again when it runs, so the
url, route, seller and identity it uses can differ from the row you read.

```js
const hint = results.find((row) => row.executeVia)?.executeVia;
if (hint) {
  const { result, receipt } = await a.call(hint.tool, {
    task: "screenshot a webpage",
    include: "external",
    params: { url: "https://example.com" },
  }, { cache: false });
}
```

Caching is turned off for a routed call because the client cache is on by
default and an outside seller's answer can change from one call to the next.
`executeVia` is metadata the server reports: the SDK does not validate a
seller's output on its own and does not promise which seller or tool the tier
picks (see buyer-owned output validation below to enforce what you need).

## Discover the live x402 economy

Want to see who's actually getting paid on x402 right now - not just what tools
this service exposes? `topSellers()` returns the live leaderboard of sellers
settling USDC (primarily on Base) in the last ~24h, derived from on-chain transfers. Free
to call (no payment, no proof-of-work):

```js
const { window, asOf, results, totalSellers } = await a.topSellers({ limit: 10 });
// → { window: "24h", asOf, totalSellers, results: [{ rank, name, wallet, totalUsd, callsSettled, uniqueBuyers, ... }] }

// Rank by call volume instead of USDC, and include the host's own wallet:
await a.topSellers({ sort: "calls", include: "all" });
```

## Slow routes run as jobs

Reports, video and the premium image take from about 40 seconds to a few
minutes, longer than many HTTP clients wait. Their `/api/pricing` row carries
`async.recommended` with `expectedSeconds` and `maxSeconds`. For those routes
`call()` sends the paid request with `Prefer: respond-async`: the server answers
`202` with a job link at once, and the SDK polls `GET /api/jobs/{id}` (free),
waiting `Retry-After` seconds between polls, until the job has succeeded or
failed (it reads the job's `state` and falls back to its `status`, working,
completed or failed, on a server that sends only that). The x402 payment settles
only on the delivered answer, so a failed job is a failed call; the payment it carried
stays held against the caps (see Spending caps), since only the seller knows
it was not redeemed.

```js
const a = new Agent402({
  fetch: payFetch,
  onProgress: (job) => console.log(job.status, job.stage, job.progress, job.etaSeconds),
  asyncTimeoutMs: 10 * 60_000,
});
const report = await a.call("research", { query: "x402 adoption" });
```

The same `call()` made again while its paid run is still going collects that run and pays nothing more.
A job still running when `asyncTimeoutMs` ends throws `AsyncJobPendingError`
with `jobUrl`; collect it later with `await a.collectJob(err.jobUrl)`. Its price
stays counted against your spending caps, because the answer may still be
delivered and settled. Pass `respondAsync: false` (constructor or call) to wait
on the connection instead, or `respondAsync: true` to use a job on every route
that runs as one.

## Timeouts

Each request the SDK sends is abandoned after `timeoutMs` (default 120000, the
client timeout Agent402 publishes for metered calls, so the client never hangs
up before the server's own deadline) with `RequestTimeoutError`. A paid request
that times out may already have carried a payment, so its error reads
`paid: "unknown"` and the amount is held against the caps like any other sent
payment. Pass `timeoutMs: null` to wait as long as the connection stays open, or
`call(slug, params, { timeoutMs })` for one call.

## TypeScript

`index.d.ts` ships with the package (`"types"` in package.json) and declares the
whole API: `Agent402Options`, `CallOptions`, the error classes and the helpers.

`Agent402Error` is typed as a union discriminated by `code`, so under `strict`
an `instanceof Agent402Error` check gives you `e.status`, `e.reason` and
`e.body`, and `switch (e.code)` narrows to one class (`e.needs` inside
`case "INSUFFICIENT_FUNDS"`). `Agent402ErrorCode` is the union of the codes.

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

## Test without spending

**In unit tests and CI, mock the transport.** `fetchImpl` replaces the network,
so your own answers come back and nothing is sent or paid. `creditsKey: null`
keeps a key in the environment out of it:

```js
import { Agent402 } from "agent402-client";

const answers = new Map([["search", { results: [{ title: "x402", url: "https://example.com" }] }]]);

const a = new Agent402({
  creditsKey: null,
  fetchImpl: async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/api/pricing") return Response.json({ endpoints: [...answers.keys()].map((slug) => ({ slug, path: `/api/${slug}`, method: "POST", price: "$0.01", computePayable: false })) });
    const slug = pathname.replace("/api/", "");
    return answers.has(slug) ? Response.json(answers.get(slug)) : Response.json({ error: `no mock for ${pathname}` }, { status: 500 });
  },
});
console.log(await a.call("search", { q: "x402" }));
```

To test how your code takes a failure, return its status from the mock: 400 is a
`BadInputError`, 500 a `ServerError`, 402 with no way to pay a `WalletRequiredError`.

**For real answers, run your own server in free mode.** It serves the catalog
with no payment, and every Agent402 package reads its address from `AGENT402_URL`:

```bash
git clone https://github.com/MikeyPetrillo/Agent402 && cd Agent402 && npm ci
FREE_MODE=true npm start          # http://localhost:3000
AGENT402_URL=http://localhost:3000 node your-agent.js
```

`client.baseUrl` is the address in use, so a test can check it before it calls.
A tool that reads an outside service needs that service's key on your server, the
memory tools need a paid server, and no receipt is signed in free mode.

## API

| Method | What |
|---|---|
| `new Agent402({ baseUrl?, fetch?, x402Client?, mppClient?, creditsKey?, gateway?, cache?, fetchImpl?, maxPerCallUsd?, dailyLimitUsd?, maxPerHostUsd?, maxTotalUsd?, payNetworks?, maxResponseBytes?, outputValidator?, respondAsync?, asyncTimeoutMs?, onProgress?, userAgent?, timeoutMs?, walletSigner?, network? })` | `fetch` is your x402- or MPP-wrapped fetch for paid tools (optional); `walletSigner` is the signer of the EVM wallet that `fetch` pays from (a viem account: `address` and `signMessage`), whose address is sent as the `X-Agent402-Wallet` header on paid calls with a fresh `X-Agent402-Wallet-Proof` signed for that host and route, so a server that prices a returning wallet lower can quote it on that call (a Gateway signer that can sign a message is used when omitted; never sent on a free read); `network` (a chain name such as `"celo"` or a CAIP-2 id; defaults to the first network `withNetworkPreference` set on `x402Client`) is sent as the `X-Agent402-Network` header on paid calls, so a server that tailors its 402 leads with that network's accepts (a preference only; never sent on a free read); `x402Client` is the `@x402/core` client, and `mppClient` an mppx client (or any signer with `createCredential(response)`): under a cap the client pays x402 and MPP itself with them, so the caps are enforced on the payment that is signed (see below); `payNetworks` is accepted for compatibility and not read (under a cap, a paid call needs `x402Client` and/or `mppClient`); `creditsKey` is a prepaid credits key (`a402_...`) used for paid tools when no `fetch` is given; `gateway` (`{ signer, networks?, verifyingContracts? }`) pays the Circle Gateway batched accept where a 402 offers one, from the signer's Gateway deposit (see above); `cache` (default `true`) memoizes deterministic results; `maxPerCallUsd` defaults to $5 (`0`, `"off"` or `null` turns it off) and the other three USD caps are optional, none set by default (see below); `maxResponseBytes` (default 96 MB, above the largest answer the catalog makes; `null` to disable) refuses an oversized response body before it is parsed; `outputValidator` binds a caller-supplied delivery check; `respondAsync` (default `"auto"`), `asyncTimeoutMs` (default 15 minutes) and `onProgress` control slow routes run as jobs (see above); `userAgent` (`"name/version"`) is a calling package's own product token, sent before `agent402-client/<version>` in the User-Agent; `timeoutMs` (default 120000, `null` to wait without one) abandons a request that has not answered with `RequestTimeoutError` |
| `await a.find(task, { k = 5 })` | Resolve a task description to the best-matching tools on this host (route, price, schema, example), each row with `free` (true: runs with no wallet, on proof-of-work) and `freeVia` |
| `await a.route(task, { k?, include?, network? })` | Cross-seller router: ranks eligible, routable seller rows from the host's current index; free and read-only; rows come back as the server wrote them and may carry server-reported `executeVia` |
| `await a.findWorkflows(task, { k = 2 })` | Resolve a task to matching multi-tool workflow templates (skill packs) |
| `await a.getWorkflowPrompt(slug, args)` | Fetch the rendered prompt messages for a skill pack with arguments substituted in |
| `await a.topSellers({ limit?, sort?, include? })` | Live x402 leaderboard: which sellers are settling the most USDC (primarily on Base) in the last ~24h (free, no payment) |
| `await a.call(slug, params, { idempotencyKey?, cache?, maxResponseBytes?, outputValidator?, respondAsync?, asyncTimeoutMs?, onProgress?, maxUsd?, timeoutMs? })` | Call a tool; auto-pays (PoW for free tools; your payment `fetch` or the credits key for paid tools); a slow route runs as a job and is collected for you; returns the JSON result, or a `BinaryAnswer` for an answer that is not JSON (see Binary answers). `maxUsd` allows this call to pay up to that amount when you set a per-call cap (see Spending caps); `timeoutMs` replaces the client's for this call |
| `await a.balance()`, `await creditsBalance({ creditsKey?, baseUrl? })` | Whether the credits key works and what is left on it (free) |
| `await a.collectJob(jobUrl, { timeoutMs?, onProgress? })` | Collect a job link (from `AsyncJobPendingError.jobUrl`) until it has the answer |
| `Agent402.solvePow(pow)` / `await Agent402.solvePowAsync(pow)` | Solve a proof-of-work challenge object → an `X-Pow-Solution` value, on the calling thread or on a worker thread; a difficulty above 28 bits is refused |
| `a.guardX402Client(client)` | Enforce this client's caps on every payment the given `@x402/core` client signs (the same as passing `x402Client`); returns the client |
| `await a.callWithSpend(slug, params, options?)` | `call()` with the client's running total beside the answer: `{ result, spend }` |
| `await a.callWithReceipt(slug, params, options?)` | `call()` with the signed receipt and settlement of the delivered answer beside it: `{ result, receipt, paymentResponse, paymentReceipt, request, cached, verify }` |
| `await a.estimate([{ slug, params }])` | Price a list of calls without paying: `{ totalUsd, calls, withinTotal }` |
| `a.runSpend()` | This client's running total: `{ totalUsd, heldUsd, remainingUsd, maxTotalUsd }` |
| `a.spendingSummary()` | Rolling-24h paid spend so far: `{ dailyUsd, calls, byHost, heldUsd, heldCalls, heldByHost, freeCalls, limits }`; `dailyUsd`, `calls` and `byHost` are settled calls, the `held*` fields are payments sent without a delivered answer, or served by the built-in host's first-call allowance |
| `a.clearCache()` | Drop the in-memory result cache; the next identical call is a new purchase, unless an answer it paid for never arrived: that one comes first |

## Binary answers

A tool that answers bytes (a QR code or screenshot PNG, synthesized speech, a
dubbed audio track, a resized image, a zip, a CSV) is returned as a
`BinaryAnswer` instead of being parsed as JSON:

```js
import { writeFile } from "node:fs/promises";
const out = await a.call("qr", { text: "https://agent402.tools" });
if (out.binary) await writeFile("qr.png", out.bytes);
// out.contentType "image/png", out.size, out.headers (lower-cased names),
// out.text for a textual type such as text/csv, out.toBase64()
```

`JSON.stringify(out)` writes `{ contentType, encoding: "base64", data, size }`
(or `{ contentType, text }` for a textual type), so a framework that passes a
tool's output on as JSON carries the bytes instead of a byte array.

An answer whose content type is JSON, or that names no content type, is the
parsed JSON exactly as before, and so is a textual answer whose body is JSON
(JSON labeled `text/plain`). The same size ceiling applies to both. A slow
route collected as a job (see above) keeps its bytes inside the job's JSON as
`{ contentType, encoding: "base64", data }`.

## Response size ceiling

You are calling strangers and paying them, and the seller chooses the response.
By the time `r.json()` resolves, a multi-gigabyte body is already in your
agent's memory, so this is one of the few checks that cannot be done after the
fact in your own code.

Every call is capped at 96 MB by default, above the largest answer the
catalog makes. The declared `content-length` is
refused before a byte is read, and the stream is counted as it arrives, because
`content-length` is the seller's claim about their own body.

```js
const a = new Agent402({ maxResponseBytes: 1_000_000 });   // 1MB everywhere
await a.call("hash", { text: "x" }, { maxResponseBytes: null });  // or per call
```

An oversized body throws `ResponseTooLargeError` carrying `size`, `cap`,
`source` and `paid`. Check `paid`: on a paid tool the money moved before
the body arrived, so a refused response is still a spend you made.

## Buyer-owned output validation

A settled payment and an HTTP 200 prove the seller answered, not that the
answer is useful to you. Give the client a delivery contract: a stable id you
own and a local check of the result you need.

```js
const a = new Agent402({
  fetch: payFetch,
  outputValidator: {
    id: "quote-shape/v1",
    validate: (body) => typeof body.symbol === "string" && Number.isFinite(body.price) && body.price > 0,
  },
});
```

`validate` rejects a delivery by returning `false` or by throwing, and it may be
async. Use plain code or any validation library you already have: the client
adds no dependency, and neither the validator nor its id is ever sent to the
seller.

The check runs after the bounded JSON parse and before the result is cached. A
paid response that fails it throws `OutputValidationError` with `paid: true`;
its spend still counts in `spendingSummary()`, and it is never cached. Cache
entries under a contract are kept in a namespace derived from the SHA-256 digest
of `id` and checked again on every hit, so a different contract, or a cached
object your own code changed, cannot get around the check.

You own what `id` means and keep it stable; when the meaning of the check
changes, give it a new id. A per-call `outputValidator` replaces the
constructor's for that call. Passing `null`, or leaving it out, keeps the
constructor's policy and never weakens it, so use a separate client for routes
that should run with no contract.

**Two costs worth knowing.** `validate` is awaited inside `call()`, so it is
bounded: a validator that has not settled in **5 seconds** rejects delivery with
`OutputValidationError` rather than hanging the call. On a paid route the money
has already moved by then, so an indefinite hang would be the worst place to
have one; a timeout is a rejection, because an unfinished contract is not a
satisfied one. Override per validator with `timeoutMs`:

```js
outputValidator: { id: "big-schema/v1", validate: slowCheck, timeoutMs: 30_000 }
```

And because contracted cache entries are revalidated on **every** hit, an
expensive validator is paid for on cache hits too, not just on the network call.
Keep it cheap, or accept that cost knowingly.

## Spending caps (never overpay)

By default the client holds one ceiling: `maxPerCallUsd` of $5, above every
catalog price, so a 402 that asks for far more is never signed (`0`, `"off"` or
`null` turns it off; a malformed value keeps $5 and prints a warning). The
rolling caps are opt-in. A call that would exceed a ceiling is
**refused before any payment is signed** (it throws `SpendingLimitError` - no
funds move). `a.call(slug, params, { maxUsd })` allows one call up to that
amount: it replaces the per-call cap for that call (a `dailyLimitUsd` or
`maxPerHostUsd` you set still holds). Under a cap, each payment is priced from
the known-asset table, so a seller that asks for an asset the table does not
know is refused.

```js
import { Agent402, SpendingLimitError } from "agent402-client";

const client = new x402Client();
registerExactEvmScheme(client, { signer });
const payFetch = wrapFetchWithPayment(fetch, client);

const a = new Agent402({
  fetch: payFetch,
  x402Client: client,    // the caps are enforced on the payment that is signed
  maxPerCallUsd: 0.05,   // reject any single call priced above $0.05
  dailyLimitUsd: 5,      // rolling-24h ceiling across all sellers
  maxPerHostUsd: 1,      // rolling-24h ceiling per seller host
});

try {
  await a.call("some-expensive-tool", { ... });
} catch (e) {
  if (e instanceof SpendingLimitError) console.log(e.limit, e.priceUsd, e.cap);
}
```

A call refused before any payment header leaves the process never consumes
budget. Once a header has been sent, its signed amount counts against the caps
whatever the seller answers. A delivered answer books it **settled**. Anything
else (an error status, a refused payment, a dropped connection, a redirect, a
job still running) books it **held**: the seller holds a signed authorization it
can still redeem until its `validBefore`, so the error carries `paid: "unknown"`
and `heldUsd`, and `spendingSummary()` reports it under `heldUsd`. A held
amount counts for the rolling 24 hours, and longer when the authorization
stays valid longer (a seven-day Circle Gateway authorization is held until its
`validBefore` passes). With an `x402Client`, an accept asking to stay valid for
more than a day (`MAX_VALIDITY_SECONDS`) is refused before anything is signed,
and a payload signed for longer is refused before it is sent, so no hold
outlives a day after the send (seven days and an hour for a batched payment).

Pass your `x402Client` so the client sees exactly which
payments were signed; through a pre-wrapped `fetch` alone it cannot tell, so any
failed paid call is held.

A refused payment's body names a `retry` verb: `watch-transaction`
or `check-wallet` (`reason: "settlement-unconfirmed"`) means the settlement is not confirmed and the
transfer may still land, so do not pay for that call again before the `authorizationValidBefore` time
when the body names one (the hold covers that payment until then); `transactions` lists any transaction
to watch and `refundStatusUrl` is a free refund lookup when the body has one. `same-payment` means send
the same payment again, and `fresh-authorization` means sign a new one; with `reason: "settled-refund-owed"`
the earlier transfer of that payment landed and is booked as owed to the paying wallet, repaid after on-chain
proof (`transactions` names it, `refundStatusUrl` shows where the repayment stands).

A paid HTTP-success response that later fails byte,
JSON, or output validation remains settled spend. Free proof-of-work calls are
never counted. Omit `dailyLimitUsd`, `maxPerHostUsd` or `maxTotalUsd` (or leave it `null`) for no
limit; set `maxPerCallUsd` to `0` or `"off"` to pay any single price.

**A budget for one job** (since 0.14.0). `maxTotalUsd` holds everything one
client pays, however long it lives, so a client made for a job holds that job's
budget. `callWithSpend` returns the running total with each answer, and
`estimate` prices a list of calls without paying for any:

```js
const job = new Agent402({ creditsKey, maxTotalUsd: 2 });
const calls = urls.map((url) => ({ slug: "extract", params: { url } }));

const plan = await job.estimate(calls);       // { totalUsd, calls, withinTotal }
for (const { slug, params } of plan.withinTotal ? calls : []) {
  const { result, spend } = await job.callWithSpend(slug, params);
  console.log(spend.totalUsd, "spent,", spend.remainingUsd, "left");
}
```

A tool with one price is estimated from the catalog, a proof-of-work tool is 0,
and a tool priced from its request is asked for its `402`, unpaid. The total is
this process's own count: it starts at zero with each new client.

**Held payments.** `heldUsd` is money this client sent a signed payment for
without getting a delivered answer. It is held, not spent: a seller that kept
the authorization could still redeem it, so the caps count it until it can no
longer settle. When the authorization expires unused, the held amount is
released and was never charged. On the built-in default host
(`https://agent402.tools`, matched by exact origin), an error status (400 or
above) is not settled, so a hold for one ends at the authorization's
`validBefore` plus 10 minutes, with no 24-hour floor, or 15 minutes after the
answer when the client cannot read `validBefore` (no `x402Client`). Every other
`baseUrl` keeps the rule above. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days. A failure whose body says
`charged: true` and `retry: "same-payment"` is that case: with `x402Client` the
client sends the same signed payment once more and counts the amount once as
settled spend, never held; an error that remains has `paid: true`,
`charged: true`, `resent`, and the `transaction` and `refundStatusUrl` the body
names.

**Caps are enforced on the payment that is signed.** Pass the `x402Client` your
`fetch` wraps (or call `a.guardX402Client(client)`) and the client registers a
policy on it: every payment option that asks more than the per-call cap, or more
than is left of the rolling caps, is dropped before the x402 client picks one,
and the picked one is checked again just before it is signed. A refusal there is
a `SpendingLimitError` with `atSigning: true`, and nothing is signed. The ledger
books the amount actually signed.

**Under a cap your `fetch` is never handed a paid call.** Its own request
draws its own `402`, which may name another amount than any `402` the client
read, and an MPP push payment is broadcast before any header leaves. So under a
cap the client pays itself, over its own fetch: an x402 offer through the
`x402Client`, an MPP charge through the `mppClient`. A `402` it has no signer
for is refused before anything is signed, with `reason` set to
`"x402-client-required"`, `"mpp-client-required"` or
`"payment-client-required"` (both) and a message that names exactly what to
pass. Under a cap, a `fetch` that pays both wires, given only an `x402Client`,
therefore pays no MPP charge. The default $5 per-call ceiling counts as a cap; turn the caps
off (`maxPerCallUsd: "off"`) to pay through your `fetch` alone. The client
logs a one-time warning when caps are set in this mode. The adapters built on this client (agent402-action-provider,
agent402-actions-plugin) construct their own x402 client and pass it, so their
caps hold at signing by default.

**How a quote is priced.** An x402 signer signs the option's raw base-unit
`amount`, so each option is priced from a built-in table of known assets per
network (`KNOWN_ASSETS`: USDC on each Agent402 rail, USDG on Robinhood Chain,
with their on-chain decimals), never from a decimals value the seller sends. An
option in an asset outside the table cannot be priced. With the `x402Client`
passed, the signing guard drops such an option before anything is signed, so
it is skipped beside an option that can be priced and the call pays that one;
the call is refused only when no option can be priced. When a cap is set, the client preflights the `402` and checks the
ceiling against the **larger** of the advertised price (from the seller's
`/api/pricing`) and the amount the `402` quotes; if no `402` comes back
(FREE_MODE) it checks the advertised price. Caps hold under **concurrency** too:
each call reserves its amount synchronously, so N simultaneous calls can't each
pass against the same pre-commit total.

- **Zero dependencies** for the free/proof-of-work path (uses `node:crypto`).
- **Non-custodial:** paid settlement is your `x402Client` / `mppClient` and wallet (or a prepaid credits key); this client never sees a private key.
- MIT licensed. Part of [Agent402](https://github.com/MikeyPetrillo/Agent402).

## Pick the settlement chain (`withNetworkPreference`)

Multi-chain sellers list Base first, so an unmodified x402 client effectively
always settles there. To pin a chain - e.g. **USDG on Robinhood Chain** -
wrap your client before building the fetch:

```js
import { withNetworkPreference } from "agent402-client";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";

const client = new x402Client();
registerExactEvmScheme(client, { signer });
withNetworkPreference(client, ["robinhood"]);   // or ["base","solana"], or ["eip155:4663"], or ["eip155:5042"] for Arc
const payFetch = wrapFetchWithPayment(fetch, client);
```

Short names map to CAIP-2 (`base`, `solana`, `polygon`, `arbitrum`,
`robinhood`); unknown entries pass through verbatim so future chains work
without a package update. If the preference matches none of a seller's
payment options it throws **before** any payment is signed. Since 0.8.19 a
name resolves through the known-asset table (`NETWORK_NAMES`) to every id the
chain is spelled with on the wire, and an id to the ids of its chain, so
`["algorand"]`, or either spelling of Algorand mainnet, matches a seller that
uses the other. The error lists up to 12 of the networks the seller offers. A
network is printed only when it is one this package knows or an EVM chain number
(`eip155:` and digits); any other reads "an unrecognized network".


## Only pay who you meant to (`withPayeeAllowlist`)

The buyer-side mirror of a spend control: bound WHO gets paid, not just how
much. Wrap your x402 client before `wrapFetchWithPayment` and any 402 whose
`accepts` would send funds to an address outside the list is refused before a
signature exists (a routed or redirected seller can never collect).

```js
import { withPayeeAllowlist } from "agent402-client";
withPayeeAllowlist(client, ["0xYourSellerPayTo", "0xAnother"]);   // 0x addresses compare case-insensitively
const payFetch = wrapFetchWithPayment(fetch, client);
```

The error lists up to 12 of the addresses the seller asked to be paid at. One is
printed only when it decodes as an EVM, Solana, Stellar or Algorand address; any
other text reads "an unrecognized address".

Pairs with `maxPerCallUsd` / `dailyLimitUsd` (how much) and
`withNetworkPreference` (which chain).

## Paid calls never follow redirects

A request that can carry a payment or a credits key is sent with
`redirect: "manual"`. If it is answered with a redirect, the call throws
`PaymentRedirectError` (`.location` is where it pointed) and nothing more is
signed, so a redirect can never draw a payment to another host or carry a
signature to one. A signature already sent before the redirect stays counted
against your caps. Point `baseUrl` at the address that serves the routes
directly (`https://agent402.tools`, not `www.` or `http://`); the error names
the origin to use.

## Distrusted certificate authorities (`distrustFetch`)

Since 0.8.14 the SDK's own requests refuse a TLS chain that passes through one
of the intermediate CAs listed in `DISTRUSTED_SPKI_SHA256` (keys reported
recoverable in Mozilla bug 2083449, which still validate against Node's bundled
store). The check is keyed on each certificate's SubjectPublicKeyInfo hash and
runs on a dedicated dispatcher, so nothing changes for the rest of your process.
Give your payment wrapper the same base fetch so the 402 and the paid retry go
through it too:

```js
import { distrustFetch } from "agent402-client";
const payFetch = wrapFetchWithPayment(distrustFetch(), client);
```

It applies on Node with the default dispatcher; with a proxy or custom
dispatcher installed, requests go out through yours unchanged. Pass
`{ tlsDistrust: false }` to send the default fetch as is.

## Checking a signed receipt (`verifyReceipt`)

When the server signs receipts, every settled paid answer on the direct routes
carries a receipt (a tool bought through a referral link carries none; its
transaction on chain is its record): a compact JWS (EdDSA, Ed25519) over the route, a digest of the
request, the sha256 of the answer bytes, the price, the rail, the network,
the payer, the address paid (`payTo`, for a wallet payment) and the settlement. A one-piece answer carries it as the
`Agent402-Receipt` header. `call()` resolves to the answer alone, so ask for
the receipt with `callWithReceipt`; the client does not check one on its own:

**There is no free way to get a real receipt.** A receipt is signed for a
settled paid answer, so a proof-of-work call and a call served under the
first-call allowance carry none (`receipt` is null). The cheapest way to see
and check one is a single call to a $0.001 tool such as `extract` (`a.find()` rows show
each price) from a funded wallet or a credits key. To check a
receipt without this SDK, [`agent402-receipt-verify`](https://www.npmjs.com/package/agent402-receipt-verify)
does it offline with no dependencies, and `POST https://agent402.tools/api/receipts/verify`
checks one for free.

```js
import { Agent402 } from "agent402-client";

const a = new Agent402({ creditsKey: process.env.AGENT402_CREDITS_KEY }); // or a wallet: fetch + x402Client
const { result, receipt, paymentResponse, verify } = await a.callWithReceipt("dns-lookup", { host: "example.com" });
const v = await verify(); // the published keys, the bytes received and the request sent
// receipt: the compact JWS (null when the server signed none), paymentResponse: the x402 settlement
// v.valid, v.reason, v.record.settlement, v.record.priceUsd
```

`callWithReceipt` takes what `call()` takes and resolves to
`{ result, receipt, paymentResponse, paymentReceipt, request, cached, verify }`:
`result` is what `call()` returns, `paymentResponse` the decoded
`PAYMENT-RESPONSE` of an x402 payment, `paymentReceipt` the `Payment-Receipt`
header of an MPP payment, and `request` the method, path and body sent. An
answer served from the client's own cache made no request and carries no
receipt (`cached: true`); pass `{ cache: false }` to buy afresh. Without a
receipt, `verify()` resolves to `{ valid: false, reason: "no_receipt", serverSigns, detail }`:
`serverSigns` is false when the server's published receipt keys say it is not
signing receipts (null when that could not be read), and `detail` says so in a
sentence.

With your own `fetch`, check the header with `verifyReceipt`:

```js
import { verifyReceipt } from "agent402-client";

const input = { text: "hello" };
const res = await payFetch("https://agent402.tools/api/hash", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
const receipt = res.headers.get("agent402-receipt");
const text = await res.text();
const v = await verifyReceipt(receipt, {
  body: text,                                            // the bytes you received
  request: { method: "POST", path: "/api/hash", body: input }, // what you sent
});
// v.valid, v.reason, v.record.settlement, v.record.priceUsd
```

A streamed answer (`stream: true` on the model routes) ends with one more
line, the server-sent comment `: agent402-receipt <receipt>`, carrying the
receipt over every byte streamed before it. Event-stream parsers skip a
comment, so your stream handling sees the same events as without it. Keep the
bytes as they arrive and check them with `verifyStreamedReceipt`
(`splitStreamedReceipt` separates the two):

```js
import { verifyStreamedReceipt } from "agent402-client";

// res: the Response of your own paid fetch of a model route with stream: true
const bytes = new Uint8Array(await res.arrayBuffer()); // or the chunks, joined
const v = await verifyStreamedReceipt(bytes, {
  request: { method: "POST", path: "/v1/chat/completions", body: input },
});
```

The keys come from `/.well-known/agent402-receipt-key.json` (pass `keys` to
check offline). A retired key still verifies receipts dated inside its
`validFrom`/`validUntil` window.

### A receipt's place in the daily receipt log (`verifyReceiptInclusion`)

A server that runs a receipt log (it answers `GET /api/receipt-log`) publishes
one root a day over the receipts it logged. A saved proof shows that your
receipt was in the set behind that root. It does not show that the answer was
right, or that no receipt was left out. `verifyReceiptInclusion` checks a
receipt and its proof against that root with no request to the server: the
signature against keys you saved earlier, then the proof.

```js
import { verifyReceiptInclusion } from "agent402-client";

// keys: the `keys` of /.well-known/agent402-receipt-key.json, saved earlier
// proof: the `proof` of POST /api/receipt-log/proof for this receipt, saved earlier
// root: the day's root, read by you from the repository entry or the chain
const v = await verifyReceiptInclusion(receipt, { keys, proof, root });
// { valid, reason, detail, day, root, kid, record }
```

It makes no request: without `keys` it answers `keys_required`. Save the proof
when you get it: the data a proof is made from is kept for 400 days and then
deleted, and a saved proof still checks against the published root. The receipt must be
the text as issued: another spelling of it (padding, spaces, unused bits
changed) is refused with `not_a_compact_jws`. To read the root from the
repository or the chain, and for the command line tool, use
[`agent402-receipt-verify`](https://www.npmjs.com/package/agent402-receipt-verify).

## Checking a signed offer (`verifyOffer`)

When the server signs offers, a JSON 402 on a direct route that carries `PAYMENT-REQUIRED` also
carries `signedOffer` in its JSON body: a compact JWS (EdDSA, Ed25519, typ
`agent402-offer+jws`) over the resource, the method, the issue and expiry
times, one digest per accept (scheme, network, asset, payTo, amount) and
each accept's payment window (`maxTimeoutSeconds`). It
covers the x402 accepts only. The client never checks it on its own; call
`verifyOffer` before you pay when you want proof that the server quoted that
price, to that payTo, for that resource:

```js
import { verifyOffer } from "agent402-client";

const { signedOffer: offer } = await res402.json();
const paymentRequired = JSON.parse(atob(res402.headers.get("payment-required")));
const v = await verifyOffer(offer, { method: "POST", paymentRequired, accept: paymentRequired.accepts[0] });
// v.valid, v.reason ("expired", "accept_not_in_offer", "bad_signature", ...), v.record.exp
```

A `paymentRequired` that names no resource is refused (`resource_missing`), and
so is an accept whose `amount` and `maxAmountRequired` both appear and differ
(`amount_fields_disagree`). A `method`, `resource`, `accept` or
`paymentRequired` that is supplied but is not of its type is refused
(`binding_unreadable`). The accept digest does not cover `maxTimeoutSeconds`:
an accept that asks for a longer payment window than `MAX_VALIDITY_SECONDS`
(a week and an hour for a Circle Gateway batched accept), or than the window
the offer signed for it, is refused (`timeout_too_long`). Where two accepts
share a digest, the full signed list in order is held position by position,
and a single accept or a shortened list to the shortest window signed for
that digest.

The offer keys are their own key set, published at
`/.well-known/agent402-offer-jwks.json` (pass `keys` to check offline), under
the same rules as the receipt keys: a key verifies only offers issued inside
its `validFrom`/`validUntil` window. An offer is valid from `iat` to `exp`,
30 seconds of clock skew either side (`clockSkewSeconds`).

## Legal

Use of the hosted instance at agent402.tools is subject to its [Terms of Service](https://agent402.tools/terms) (acceptable-use policy included) and [Privacy Policy](https://agent402.tools/privacy). This package is MIT-licensed; the hosted server is AGPL-3.0. Both are provided as-is without warranty, and self-hosted deployments are their operator's responsibility.

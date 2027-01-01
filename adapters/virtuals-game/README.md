# agent402-worker-functions

[Agent402](https://agent402.tools) as a **worker and function set** for use with
the GAME framework (`@virtuals-protocol/game`): give a GAME agent 500+
pay-per-call web tools through four catalog functions plus the flagship tools,
paying under the hood over x402 in USDC from a spending key you supply; the
pure-CPU tools are free via proof-of-work. It exports no `agent402Tools`: the main exports are `agent402Worker()` and `agent402Functions()`; [the package table](https://github.com/MikeyPetrillo/Agent402/blob/main/client/README.md#which-package-for-which-framework) lists every Agent402 package and what it gives.

Works with the GAME framework (`@virtuals-protocol/game` 0.1.14). Agent402 is not affiliated with or endorsed by Virtuals Protocol.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://x402.org) and MPP.

> **Breaking in 0.4.0:** the failure code `[WALLET_REQUIRED]` is now `[PAYMENT_SETUP_REQUIRED]`. See [When a call fails](#when-a-call-fails).

## Install

```bash
npm install agent402-worker-functions @virtuals-protocol/game@0.1.14
# only to pay from a wallet (a credits key needs none of these):
npm install @x402/fetch @x402/evm viem
```

Requires Node.js 22 or later.

ES modules. From CommonJS, `require("agent402-worker-functions")` works on Node.js 22.12 and later; on 22.0 to 22.11 use `await import("agent402-worker-functions")`.

Supported framework versions: `@virtuals-protocol/game` `>=0.1.14 <0.2`; to pay from a wallet, `@x402/fetch` and `@x402/evm` `>=2.0.0 <3` and `viem` `>=2.0.0 <3` (the peer dependency ranges). The MPP path needs `mppx` as well.

## Quick start (no key, no wallet)

Save this as `quickstart.mjs` in the project where you installed the package
and run `node quickstart.mjs`. It calls the hosted service at
`https://agent402.tools` (the default `baseUrl`) and drives the functions
exactly as a GAME worker does, with no GAME API key:

```js
import { agent402Functions } from "agent402-worker-functions";

const { functions } = await agent402Functions({ slugs: [] });
const byName = Object.fromEntries(functions.map((f) => [f.name, f]));
const log = (m) => console.log(m);

const found = await byName.agent402_find.execute({ task: { value: "sha256 hash of a string" } }, log);
console.log(found.status, JSON.parse(found.feedback).results[0].slug);

const hashed = await byName.agent402_call.execute({
  slug: { value: "hash" },
  params: { value: JSON.stringify({ text: "hello world", algo: "sha256" }) },
}, log);
console.log(hashed.status, JSON.parse(hashed.feedback).hex);
```

It prints `done hash`, then `done` and the SHA-256 of `hello world`, paid by
proof-of-work.

Running your own server? Start it from a checkout of the Agent402 repository
(`FREE_MODE=true PORT=3000 node src/server.js`) and pass
`baseUrl: "http://localhost:3000"`.

## Use with a GAME agent

```js
import { GameAgent } from "@virtuals-protocol/game";
import { agent402Worker } from "agent402-worker-functions";

const worker = await agent402Worker();   // free tier; see "Paying" for paid tools
const agent = new GameAgent(process.env.GAME_API_KEY, {
  name: "Researcher",
  goal: "Answer questions with live web data",
  description: "Finds and runs Agent402 tools",
  workers: [worker],
});
await agent.init();
await agent.step({ verbose: true });
```

The worker carries:

| Function | Paid | What it does |
|---|---|---|
| `agent402_search` | no | List catalog tools whose name, slug, category or description contain every word of a query. A capped list says so (`matched`, `returned`, `truncated`, `complete`). Free. |
| `agent402_find` | no | Resolve a task to the best-matching tools: slug, price, what pays for it, input schema and a ready example. Free. |
| `agent402_call` | per tool | Run a tool by slug with its input as a JSON object. Free-tier tools are paid with a few seconds of proof-of-work; paid tools from a credits key or over x402 in USDC. Returns the tool's JSON. |
| `agent402_about` | no | What Agent402 is, how it is paid, live tool counts, and this worker's spend. Free. |
| `agent402_<flagship>` | per tool | One function per flagship tool the server lists (for example `agent402_weather_current`, `agent402_render`, `agent402_pdf_to_markdown`), its input fields as arguments. A flagship the server does not list is skipped and named in `skipped`. |

GAME hands every argument as text; each one is read into the type the tool's
input schema names (a number, `true` or `false`, a JSON object or array). A
value that does not read fails before any call and says which argument, so the
planner can correct it. Every function resolves to `done` or `failed` with
feedback the planner reads; none throws. The worker's environment carries its
spend and ceilings (`agent402.spending`).

`agent402FunctionSpecs()` returns the same functions as plain
`{ name, description, args, executable }` objects, for hosts that wrap them
themselves; it needs no framework package.

## Paid tools by card: a credits key

No wallet is needed to pay. A prepaid credits key (`a402_...`), bought by card at
https://agent402.tools/credits (that page says whether new keys are on sale), pays
most paid tools, the ones on Agent402's own services:

```js
import { GameAgent } from "@virtuals-protocol/game";
import { agent402Worker } from "agent402-worker-functions";

const worker = await agent402Worker({ creditsKey: process.env.AGENT402_CREDITS_KEY });
const agent = new GameAgent(process.env.GAME_API_KEY, {
  name: "Researcher",
  goal: "Search the web for the x402 payment protocol and summarize what it does",
  description: "Finds and runs Agent402 tools",
  workers: [worker],
});
await agent.init();
await agent.step({ verbose: true });
```

With `creditsKey` left out, the `AGENT402_CREDITS_KEY` environment variable is read when no wallet option
(`walletKey`, `payFetch`, `x402Client`, `mppClient`) is passed; `creditsKey: null` reads neither. Spaces,
quotes and a leading `Bearer ` around a pasted key are dropped; any other malformed key throws a
`TypeError`. With a credits key as the only payment, the flagship functions a credits key does not pay for
(`memory-read` and `memory-write`) are left out and named in `skipped`.
The key is sent as `Authorization: Bearer` to `baseUrl` only. The spending caps count a credits call
like a wallet call. Routes that buy from an outside seller need a wallet.

Is the key valid, and what is left on it? This is free:

```js
import { creditsBalance } from "agent402-worker-functions";
const { valid, balanceUsd, message } = await creditsBalance();   // reads AGENT402_CREDITS_KEY, or pass { creditsKey }
```

A slow tool (research, for example) runs as a job: it is asked for once, paid once,
and polled until its answer is ready, for up to 15 minutes. A job that outlives that throws `AsyncJobPendingError`; the same call made
again with these tools collects the answer without paying a second time.

## Paid tools from a wallet

Use a fresh spending key made for this agent alone, generated on your own
machine, and hold only a small USDC balance on Base in it:

```bash
node -e "import('viem/accounts').then((m) => console.log(m.generatePrivateKey()))"
```

Keep the key in your environment, out of your code, and pass it in:

```js
const worker = await agent402Worker({
  walletKey: process.env.AGENT402_WALLET_KEY,
  maxPerCallUsd: 0.05,   // refuse any single payment above this
  dailyLimitUsd: 1,      // refuse once the rolling 24-hour total would pass this
});
```

| Option | Default | Meaning |
|---|---|---|
| `baseUrl` | `https://agent402.tools` | self-hosters point this at their own instance |
| `walletKey` | | hex EVM spending key; pays paid tools over x402 (needs `@x402/fetch`, `@x402/evm`, `viem`) |
| `payFetch`, `x402Client` | | your own paying fetch and the x402 client behind it, in place of `walletKey` |
| `mppClient` | | an mppx client (`Mppx.create` from `mppx/client`, with `polyfill: false`) or any signer with `createCredential(response)`; while a ceiling is set (the $5 per-call default included), pays MPP charges, each priced from its challenge before the signer runs; with every ceiling turned off and a wallet set, calls are paid through the x402 wallet alone; only a `tempo` or `evm` charge in a known dollar asset is paid this way, and a session or another method is refused before anything is signed (agent402-client 0.15.0 or later) |
| `creditsKey` | `AGENT402_CREDITS_KEY` when no wallet option is passed | a prepaid credits key (`a402_...`) for Agent402's own services |
| `maxPerCallUsd` | `5` | refuse any single payment above this (default $5, agent402-client's own), checked on the payment that is signed; `0` or `off` turns it off |
| `dailyLimitUsd` | | refuse once the worker's rolling 24-hour paid spend would pass this |
| `maxPerHostUsd` | | the same, per seller host |
| `slugs` | the flagship tools | catalog tools to expose as their own functions, paid ones included; `[]` for none. One that takes a wallet only (`creditsPay: false` in `GET /api/pricing`) prints a warning when a credits key is the only payment |

A refused payment signs nothing and the planner is told how to allow it. All
functions share one client, so the daily ceiling counts every call the worker
makes. On Agent402's x402 routes a payment settles only on a delivered answer.
Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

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

A failed function returns the GAME `Failed` status with a sentence the planner can act on, and the sentence names the code `agent402-client` gives the failure, for example `Agent402 extract failed [BAD_INPUT]: ...`. An empty wallet reads "was not paid for: the paying wallet does not hold enough" and tells the planner not to retry until it is funded. The codes are the client's: `INSUFFICIENT_FUNDS`, `PAYMENT_SETUP_REQUIRED`, `BAD_INPUT`, `UNKNOWN_TOOL`, `SPENDING_LIMIT`, `SERVER_ERROR` and the others its README lists. The code is `PAYMENT_SETUP_REQUIRED` when a tool needs a way to pay. A credits key, bought by card, pays for most paid tools. A few take only a wallet. **Breaking in 0.4.0:** the failure sentence read `[WALLET_REQUIRED]` and now reads `[PAYMENT_SETUP_REQUIRED]`, so code that looks for the old string in it stops matching. This version needs `agent402-client` 1.0.0 or later, and earlier versions of this package keep the earlier client and the earlier code. The error classes (`Agent402Error`, `InsufficientFundsError` and the rest) are re-exported for code that calls `client` directly. There `e.code` changed the same way: code that compares `e.code` with the string `"WALLET_REQUIRED"`, or uses that string as a `switch` case, stops matching: compare with `"PAYMENT_SETUP_REQUIRED"`. Code that checks `instanceof WalletRequiredError`, `e.name` or `ERROR_CODES.WalletRequiredError` keeps working. The old string is on the error as `e.legacyCode`.

## Verified against the real SDK

`node test.js` installs `@virtuals-protocol/game@0.1.14` (scripts off) into
this directory, boots a free-mode server on a free port, and drives the
functions through the SDK's own `GameWorker.step()` with a stub planner: find,
call by proof-of-work, a malformed argument, about. A loopback stub serves a
paid-only route, so the no-wallet refusal and the per-call ceiling are
checked with a freshly generated key that signs nothing.

## License

This package is **MIT** (Havok Holdings LLC) - see the [LICENSE](LICENSE) in this directory, which is what npm's `license` field declares. It lives in the Agent402 monorepo, whose **server** is AGPL-3.0; GitHub's repository-level license badge reports that one, not the package's. `@virtuals-protocol/game` is MIT; its own dependencies are `axios` (MIT) and `dotenv` (BSD-2-Clause).

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

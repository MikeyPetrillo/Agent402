# agent402-worker-functions

[Agent402](https://agent402.tools) as a **worker and function set** for use with
the GAME framework (`@virtuals-protocol/game`): give a GAME agent 500+
pay-per-call web tools through four catalog functions plus the flagship tools,
paying under the hood over x402 in USDC from a spending key you supply; the
pure-CPU tools are free via proof-of-work.

Works with the GAME framework (`@virtuals-protocol/game` 0.1.14). Agent402 is not affiliated with or endorsed by Virtuals Protocol.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://x402.org) and MPP.

## Install

```bash
npm install agent402-worker-functions @virtuals-protocol/game@0.1.14
# only to pay for wallet-only tools:
npm install @x402/fetch @x402/evm viem
```

Requires Node.js 22 or later.

## Quick start (no key, no wallet)

Run a local server in free mode from a checkout of the Agent402 repository
(`FREE_MODE=true PORT=3000 node src/server.js`), then save this as
`quickstart.mjs` in the project where you installed the package and run
`node quickstart.mjs`. It drives the functions exactly as a GAME worker does,
with no GAME API key:

```js
import { agent402Functions } from "agent402-worker-functions";

const { functions } = await agent402Functions({ baseUrl: "http://localhost:3000", slugs: [] });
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

## Use with a GAME agent

```js
import { GameAgent } from "@virtuals-protocol/game";
import { agent402Worker } from "agent402-worker-functions";

const worker = await agent402Worker();   // free tier; see "Paying" for wallet-only tools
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

| Function | Wallet | What it does |
|---|---|---|
| `agent402_search` | no | List catalog tools whose name, slug, category or description contain every word of a query. A capped list says so (`matched`, `returned`, `truncated`, `complete`). Free. |
| `agent402_find` | no | Resolve a task to the best-matching tools: slug, price, whether a wallet is needed, input schema and a ready example. Free. |
| `agent402_call` | per tool | Run a tool by slug with its input as a JSON object. Free-tier tools are paid with a few seconds of proof-of-work; wallet-only tools over x402 in USDC. Returns the tool's JSON. |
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

## Paying for wallet-only tools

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
| `walletKey` | | hex EVM spending key; pays wallet-only tools over x402 (needs `@x402/fetch`, `@x402/evm`, `viem`) |
| `payFetch`, `x402Client` | | your own paying fetch and the x402 client behind it, in place of `walletKey` |
| `mppClient` | | an mppx client (`Mppx.create` from `mppx/client`, with `polyfill: false`) or any signer with `createCredential(response)`; while a ceiling is set (the $5 per-call default included), pays MPP charges, each priced from its challenge before the signer runs; with every ceiling turned off and a wallet set, calls are paid through the x402 wallet alone; only a `tempo` or `evm` charge in a known dollar asset is paid this way, and a session or another method is refused before anything is signed (agent402-client 0.15.0 or later) |
| `creditsKey` | | a prepaid credits key (`a402_...`) for Agent402's own services |
| `maxPerCallUsd` | `5` | refuse any single payment above this (default $5, agent402-client's own), checked on the payment that is signed; `0` or `off` turns it off |
| `dailyLimitUsd` | | refuse once the worker's rolling 24-hour paid spend would pass this |
| `maxPerHostUsd` | | the same, per seller host |
| `slugs` | the flagship tools | catalog tools to expose as their own functions; `[]` for none |

A refused payment signs nothing and the planner is told how to allow it. All
functions share one client, so the daily ceiling counts every call the worker
makes. On Agent402's x402 routes a payment settles only on a delivered answer.
Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

## Verified against the real SDK

`node test.js` installs `@virtuals-protocol/game@0.1.14` (scripts off) into
this directory, boots a free-mode server on a free port, and drives the
functions through the SDK's own `GameWorker.step()` with a stub planner: find,
call by proof-of-work, a malformed argument, about. A loopback stub serves a
wallet-only route, so the no-wallet refusal and the per-call ceiling are
checked with a freshly generated key that signs nothing.

## License

This package is **MIT** (Havok Holdings LLC) - see the [LICENSE](LICENSE) in this directory, which is what npm's `license` field declares. It lives in the Agent402 monorepo, whose **server** is AGPL-3.0; GitHub's repository-level license badge reports that one, not the package's. `@virtuals-protocol/game` is MIT; its own dependencies are `axios` (MIT) and `dotenv` (BSD-2-Clause).

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

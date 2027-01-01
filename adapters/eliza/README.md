# agent402-actions-plugin

[Agent402](https://agent402.tools) as an actions plugin for use with [elizaOS](https://github.com/elizaOS/eliza):
pay-per-call web tools (web search, page render, PDFs, OCR, market and
crypto data, SEC filings, DNS/TLS checks) your agent can find and call. Agent402
answers x402 and MPP (Machine Payments Protocol) on the same 402; this plugin pays
in USDC over x402 from an EVM wallet, over MPP through an mppx client you bind
in code, or with an Agent402 credits key. Free-tier tools
pay with proof-of-work and need neither. Agentic Finance for elizaOS agents: every paid
call is quoted before it is paid and bounded by the ceilings you set. It exports no `agent402Tools`: the main export is `agent402Plugin`; [the package table](https://github.com/MikeyPetrillo/Agent402/blob/main/client/README.md#which-package-for-which-framework) lists every Agent402 package and what it gives.

Works with elizaOS. Agent402 is not affiliated with or endorsed by the elizaOS project.

Formerly `elizaos-plugin-agent402`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Breaking in 0.7.0:** `data.agent402Code` `"WALLET_REQUIRED"` is now `"PAYMENT_SETUP_REQUIRED"`. See [When a call fails](#when-a-call-fails).

## Install

```bash
elizaos plugins add agent402-actions-plugin
# or: bun add agent402-actions-plugin
```

Requires Node.js 22 or later.

ES modules. From CommonJS, `require("agent402-actions-plugin")` works on Node.js 22.12 and later; on 22.0 to 22.11 use `await import("agent402-actions-plugin")`.

Supported framework versions: `@elizaos/core` 1.x and the 2.x line (the runtime check below runs against both). To pay from a wallet: `@x402/fetch` and `@x402/evm` `>=2.0.0 <3`, `viem` `>=2.0.0 <3` (the optional peer dependency ranges).

Character config:

```json
{
  "plugins": ["agent402-actions-plugin"],
  "settings": {
    "AGENT402_CREDITS_KEY": "a402_...",
    "AGENT402_MAX_PER_CALL_USD": "1"
  }
}
```

`AGENT402_MAX_PER_CALL_USD` protects the wallet with a $5 per-call ceiling by default, which covers every fixed price in the catalog; `0` or `off` turns it off, and a value that is not a USD amount keeps the default and is named on stderr.

`AGENT402_CREDITS_KEY` is a prepaid card-credits key issued at
https://agent402.tools/credits (shown once, emailed; that page says whether new
keys are on sale). It pays Agent402's own services; the routes that buy from an
outside seller (the route-execute tiers, `seller-payability`, `decide-execute` and the flight routes) and
the wallet-identity tools need the wallet below. Spaces, quotes and a leading
`Bearer ` around a pasted key are dropped; any other malformed key is refused by name. To pay from a wallet
instead, set `AGENT402_WALLET_KEY` (an EVM key holding USDC on Base) and
install the optional peers `@x402/fetch @x402/evm viem` (and `mppx` for the MPP path below). With neither, the
free tier still works.

To pay over MPP, bind an mppx client in code (an object cannot ride in a
character setting) and register the plugin it returns in place of the default
one. While a ceiling is set (the $5 per-call default included;
`AGENT402_MAX_PER_CALL_USD`, `AGENT402_DAILY_LIMIT_USD`), MPP charges are paid
with it, each priced from its challenge before the signer runs; with every
ceiling turned off and a wallet set, calls are paid through the x402 wallet
alone. Only a `tempo` or `evm` charge in a known dollar asset is paid this way;
a session or another method is refused before anything is signed:

```js
import { agent402PluginWith } from "agent402-actions-plugin";
import { Mppx, evm, tempo } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_KEY);
const mppClient = Mppx.create({ methods: [tempo.charge({ account }), evm.charge({ account, currencies: [evm.assets.base.USDC, evm.assets.celo.USDC] })], polyfill: false });
export const plugins = [agent402PluginWith({ mppClient })];
```

## Actions

| Action | What it does | Cost |
|---|---|---|
| `AGENT402_FIND` | Task description in, best-matching tools out: slug, price, whether payment is needed, a ready example input. Parameters: `task` (required), `k`. | Free |
| `AGENT402_CALL` | Runs one tool and returns its JSON. Parameters: `slug`, `params` (both optional: with neither, the tool is chosen from the message and the last `AGENT402_FIND` result, see below). Proof-of-work for free-tier tools; the credits key or wallet for paid tools, never above `AGENT402_MAX_PER_CALL_USD` (default $5) or, when set, the rolling `AGENT402_DAILY_LIMIT_USD`. | $0.001 and up, quoted in every 402 |
| `AGENT402_ABOUT` | What Agent402 is, how it is paid, live tool counts. | Free |

A provider (`AGENT402`) tells the agent on every turn that the catalog exists,
how to use the two actions, and which payment mode is configured. Keys never
appear in action results or provider text.

### How `AGENT402_CALL` gets its input

In order:

1. `options.parameters` - what a 2.x runtime extracts from the planner's tool
   call and validates against the action's declared `parameters`.
2. `slug` / `params` on the message content (a test, or another plugin,
   handing a pre-shaped call).
3. The previous `AGENT402_FIND` result in the same action run.
4. The message text (the 1.x path, where the runtime hands the handler nothing
   structured): the catalog is searched (free) and the runtime's own model
   (`OBJECT_SMALL`, then `TEXT_SMALL`) is asked to pick ONE of the offered
   candidates and shape its input from their declared examples. A pick that
   names a tool that was not offered is refused, never called.

`validate()` admits every message: the planner can only choose an action the
`ACTIONS` provider lists, and that provider lists what `validate()` admits.

### What the model sees

elizaOS renders an action result's `text` (and `values`, and `error`) into the
next prompt; `data` is kept but not rendered. So the tool's COMPLETE result
JSON rides in `text`, whatever its size, and error detail is never cut (the
seller's own `error` text, whole). A host that must bound its context can set
`AGENT402_MAX_RESULT_CHARS`; a result over that bound is then an explicit
failure (`data.errorCode: "result_too_large"`) that carries the whole result in
`data.result` and puts nothing partial in the text.

Failures are typed on `data.errorCode` and happen before any paid dispatch:
`invalid_parameters` (a params string that is not a JSON object, or a non-
object), `catalog_unavailable` (the catalog could not be read), `no_match`,
`model_unavailable`, `extraction_failed`, `unoffered_pick`, then `spend_limit`,
`payment_required`, `upstream_error`, `result_too_large` for the call itself.

### Spend ceilings hold across calls

The plugin keeps ONE client per runtime for the runtime's lifetime, so
`AGENT402_DAILY_LIMIT_USD` is measured against everything that runtime has
already paid, and a settings change carries the ledger over. A refused call
sends no request. `spendingSummaryFor(runtime)` reports the ledger.

### Setting names every package shares

This plugin reads them from the runtime settings (`runtime.getSetting`).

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

A failed `AGENT402_CALL` is a result with `success: false`; its `data.errorCode` is the plugin's own word (`payment_required`, `insufficient_funds`, `invalid_parameters`, `spend_limit`, `upstream_error`) and `data.agent402Code` is the code `agent402-client` gives the same failure (`INSUFFICIENT_FUNDS`, `PAYMENT_SETUP_REQUIRED`, `BAD_INPUT`, `UNKNOWN_TOOL`, `SERVER_ERROR` and so on) with `data.status` beside it. `data.agent402Code` is `PAYMENT_SETUP_REQUIRED` when a tool needs a way to pay. A credits key, bought by card, pays for most paid tools. A few take only a wallet. **Breaking in 0.7.0:** for that failure `data.agent402Code` was `"WALLET_REQUIRED"`. This version needs `agent402-client` 1.0.0 or later, and earlier versions of this package keep the earlier client and the earlier code. Code that compares `data.agent402Code` with the string `"WALLET_REQUIRED"`, or uses that string as a `switch` case, stops matching once you update: compare with `"PAYMENT_SETUP_REQUIRED"`. `data.errorCode` is still `payment_required`. The error classes are re-exported for hosts that call the client directly. There `e.code` changed the same way: code that checks `instanceof WalletRequiredError`, `e.name` or `ERROR_CODES.WalletRequiredError` keeps working, and the old string is on the error as `e.legacyCode`.

## Verified against the real runtime

`node test-runtime.js` packs this package, installs it with `@elizaos/core`,
`@elizaos/plugin-sql` and `@elizaos/plugin-bootstrap` (`latest`, or
`ELIZA_CORE_VERSION=beta` for the 2.x line), boots a real `AgentRuntime`, and
drives the runtime's own dispatcher (`processActions` on 1.x; on 2.x the
executor is not exported, so its path is mirrored with core's exported
`validateActionParams`) with a plain user message and no slug. Two things are
stubbed: the model (CI has no LLM; a fixed function answers the extraction
prompt) and the seller (a local HTTP stub speaking the Agent402 wire). No
network past the npm install, no wallet, nothing paid. It asserts: the
`ACTIONS` provider lists the call action; the tool is chosen and called; the
complete result is in the `ACTION_STATE` text the model reads next, including
a 60 KB one; a $0.003 tool under a $0.005 daily ceiling settles once and every
later call is refused with no request sent, sequentially and when four fire at
once; a second runtime in the same process enforces its own ceiling; a
per-call ceiling refuses with none; an upstream error arrives whole; malformed
params, an unreachable catalog and no match are typed failures sent nowhere.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `AGENT402_CREDITS_KEY` | | a prepaid credits key (`a402_...`) |
| `AGENT402_WALLET_KEY` | | EVM private key paying USDC over x402; with no credits key set, `AGENT_KEY` and then `EVM_PRIVATE_KEY` are read in its place |
| `AGENT402_URL` (or `AGENT402_BASE_URL`, `AGENT402_UPSTREAM`) | `https://agent402.tools` | the service address; self-hosters point this at their instance |
| `AGENT402_MAX_PER_CALL_USD` (or `AGENT402_MAX_PER_CALL`) | `5` | refuse any single paid call above this; enforced on the payment that is signed; `0` or `off` turns it off |
| `AGENT402_DAILY_LIMIT_USD` (or `AGENT402_MAX_USD_PER_DAY`) | | refuse once the runtime's rolling 24h paid spend would exceed this |
| `AGENT402_MAX_RESULT_CHARS` | unset (no bound) | when set, a result JSON longer than this is an explicit `result_too_large` failure carrying the whole result in `data.result`; nothing partial reaches the text |

Every paid call carries an `Idempotency-Key`, so a retried call replays the
paid answer instead of paying twice (from a wallet, on Base and the other EVM
chains). What the same key buys beyond tools:
https://agent402.tools/docs#why. Other hosts: https://agent402.tools/guides/agent-hosts.

## License

This plugin is **MIT** (Havok Holdings LLC) - see the [LICENSE](LICENSE) in this directory, which is what npm's `license` field declares. It lives in the Agent402 monorepo, whose **server** is AGPL-3.0; GitHub's repository-level license badge reports that one, not the plugin's. Every published Agent402 package (`agent402-client`, which this plugin depends on, included) is MIT the same way.

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

# agent402-action-provider

[Agent402](https://agent402.tools) as an **action provider** for use with
[AgentKit](https://github.com/coinbase/agentkit): give an agent with a CDP, Privy, ZeroDev or viem-backed
wallet 500+ pay-per-call web tools through three actions, paying under the
hood from a prepaid credits key (bought by card) or over x402 in USDC from the
agent's own wallet; the pure-CPU tools are
free via proof-of-work. It exports no `agent402Tools`: the main export is `agent402ActionProvider()`; [the package table](https://github.com/MikeyPetrillo/Agent402/blob/main/client/README.md#which-package-for-which-framework) lists every Agent402 package and what it gives.

Works with AgentKit (`@coinbase/agentkit`). Agent402 is not affiliated with or endorsed by Coinbase.

Formerly `agent402-agentkit`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://x402.org) and MPP.

> **Breaking in 0.6.0:** the error code `"WALLET_REQUIRED"` is now `"PAYMENT_SETUP_REQUIRED"`. See [When a call fails](#when-a-call-fails).

## Install

```bash
npm install agent402-action-provider @coinbase/agentkit @x402/fetch @x402/evm viem zod
```

Requires Node.js 22 or later.

ES modules. From CommonJS, `require("agent402-action-provider")` works on Node.js 22.12 and later; on 22.0 to 22.11 use `await import("agent402-action-provider")`.

Supported framework versions: `@coinbase/agentkit` `>=0.10.0 <1`, `@x402/fetch` and `@x402/evm` `>=2.0.0 <3`, `zod` `>=3.23.0 <5` (the peer dependency ranges). Install the zod major your AgentKit version uses.

## Paid tools by card: a credits key

No wallet is needed to pay. A prepaid credits key (`a402_...`), bought by card at
https://agent402.tools/credits (that page says whether new keys are on sale), pays
most paid tools, the ones on Agent402's own services:

```ts
import { AgentKit, ViemWalletProvider } from "@coinbase/agentkit";
import { agent402ActionProvider } from "agent402-action-provider";
import { createWalletClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

// AgentKit asks for a wallet provider; this one is new and empty. The credits key pays.
const account = privateKeyToAccount(generatePrivateKey());
const walletProvider = new ViemWalletProvider(createWalletClient({ account, chain: base, transport: http() }) as any);

const agentKit = await AgentKit.from({
  walletProvider,
  actionProviders: [await agent402ActionProvider({ creditsKey: process.env.AGENT402_CREDITS_KEY })],
});
const search = agentKit.getActions().find((a) => a.name.endsWith("agent402_call"));
console.log(await search?.invoke({ slug: "search", params: { q: "x402 payment protocol" } }));
```

A key passed as `creditsKey` pays every call. With `creditsKey` left out, the
`AGENT402_CREDITS_KEY` environment variable is read when the wallet provider can
sign no payment and no `mppClient` is passed: a wallet that can pay wins.
`creditsKey: null` reads neither. Spaces, quotes and a leading
`Bearer ` around a pasted key are dropped; any other malformed key throws a `TypeError`.
Routes that buy from an outside seller, and the memory tools, need a wallet.

Is the key valid, and what is left on it? This is free:

```js
import { creditsBalance } from "agent402-action-provider";
const { valid, balanceUsd, message } = await creditsBalance();   // reads AGENT402_CREDITS_KEY, or pass { creditsKey }
```

A slow tool (research, for example) runs as a job: it is asked for once, paid once,
and polled until its answer is ready, for up to 15 minutes. A job that outlives that throws `AsyncJobPendingError`; the same call made
again with these tools collects the answer without paying a second time.

## Use with a funded wallet

```ts
import { AgentKit, CdpEvmWalletProvider } from "@coinbase/agentkit";
import { agent402ActionProvider } from "agent402-action-provider";

const walletProvider = await CdpEvmWalletProvider.configureWithWallet({
  apiKeyId: process.env.CDP_API_KEY_ID,
  apiKeySecret: process.env.CDP_API_KEY_SECRET,
  walletSecret: process.env.CDP_WALLET_SECRET,
  networkId: "base-mainnet",
});

const agentKit = await AgentKit.from({
  walletProvider,
  actionProviders: [await agent402ActionProvider()],
});
// hand agentKit.getActions() to your framework (LangChain, Vercel AI SDK, ...)
```

The agent now has three actions. `agentKit.getActions()` names each with the provider's prefix, as AgentKit does for every action provider (`CustomActionProvider_agent402_find` and so on); the raw list from `agent402Actions()` below carries the bare names:

| Action | Pays | What it does |
|---|---|---|
| `agent402_find` | no | Resolve a task to the best-matching tools: slug, price, what pays for it, a ready example. Free. |
| `agent402_call` | yes | Call a tool by slug with its input. Free-tier tools are paid with a few seconds of proof-of-work; paid tools from the prepaid credits key when one is set, or over x402 in USDC on Base, signed by the wallet provider. Returns the tool's JSON. |
| `agent402_about` | no | What Agent402 is, how it is paid, live tool counts. Free. |

The x402 signer is derived from the wallet provider the same way AgentKit's own
x402 action provider derives it (`toSigner()` plus `readContract`), so CDP,
Privy, ZeroDev and viem-backed wallets all work (proven live with viem).
Live-proven 2026-08-27 against production: a `ViemWalletProvider` over a
funded Base wallet ran `agent402_find` then `agent402_call` on a paid-only
tool and paid $0.002 over x402 ([transaction](https://basescan.org/tx/0x1c0592f73d1f9182ee9bd40eb34d9b6c70b3196814b111589b82df4e79e7fb59)).

## The raw actions

Hosts that wrap actions themselves can take the raw list:

```js
import { agent402Actions } from "agent402-action-provider";
const actions = await agent402Actions();   // [{ name, description, schema, invoke }]
```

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

`agent402_call` throws, and AgentKit's framework bindings hand the message to the model. The error is an `Agent402Error` of `agent402-client` (re-exported here), so code that wraps the action can branch on `e.code`: `INSUFFICIENT_FUNDS` (the wallet holds too little; `e.needs` names the network, asset and amount), `PAYMENT_REFUSED` (with `e.credits` true, the credits balance is too low or a limit refused the call: see `e.balancePage`), `PAYMENT_SETUP_REQUIRED`, `BAD_INPUT` (a required field is missing or the server refused the input; nothing was signed for an input the route's own schema shows incomplete), `UNKNOWN_TOOL`, `SPENDING_LIMIT`, `SERVER_ERROR`. Each carries `status`, `reason`, `body` and `paid`. An unfunded attempt on the built-in host does not count against the spending caps. `e.code` is `PAYMENT_SETUP_REQUIRED` when a tool needs a way to pay. A credits key, bought by card, pays for most paid tools. A few take only a wallet. **Breaking in 0.6.0:** `e.code` was `"WALLET_REQUIRED"`. This version needs `agent402-client` 1.0.0 or later, and earlier versions of this package keep the earlier client and the earlier code. Code that compares `e.code` with the string `"WALLET_REQUIRED"`, or uses that string as a `switch` case, stops matching once you update: compare with `"PAYMENT_SETUP_REQUIRED"`. Code that checks `instanceof WalletRequiredError`, `e.name` or `ERROR_CODES.WalletRequiredError` keeps working. The old string is on the error as `e.legacyCode`.

## Example: buy data, ship it to Base

[`examples/agentkit-data-to-deploy`](https://github.com/MikeyPetrillo/Agent402/tree/main/examples/agentkit-data-to-deploy)
is one script on one wallet: `agent402_call` buys the live ETH price over x402
(`crypto-price`), then `walletProvider.sendTransaction` deploys a contract to Base
mainnet that stores the price and the payment transaction hash. Proven from CI
against production.

## Options and spend bounds

`agent402ActionProvider({ baseUrl, fetchImpl, zod, maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, payees, creditsKey, mppClient })`

- `maxPerCallUsd` (default `5`, which covers every fixed price in the
  catalog): a paid call above this is refused before any signature, and the
  error names the price, the ceiling and how to raise it. `0` or `"off"` turns
  it off; a value that is not a USD amount keeps the default and is named on
  stderr. `dailyLimitUsd` and `maxPerHostUsd` are opt-in and bound rolling
  24-hour spend.
  The caps are enforced on the payment that is signed, priced from the known
  decimals of its asset, so a 402 that changes between the preflight and the
  paid request is held to them too.
- `payees`: an allowlist of `payTo` addresses; a 402 naming any other address
  is refused before signing, so a mis-set `baseUrl` cannot spend the wallet.
- `mppClient`: an mppx client (`Mppx.create` from `mppx/client`, with
  `polyfill: false`) or any signer with `createCredential(response)`. While a
  ceiling is set (the $5 per-call default included), MPP charges are paid with
  it, each priced from its challenge before the signer runs; with every ceiling
  turned off and a wallet set, calls are paid through the x402 wallet alone.
  Only a `tempo` or `evm` charge in a known dollar asset is paid this way; a
  session or another method is refused before anything is signed. Requires
  agent402-client 0.15.0 or later, which this version depends on.
- `baseUrl` for a self-hosted Agent402, `fetchImpl` to inject a fetch, `zod` to
  pass the host's zod module.

## What Agent402 serves

Web search, news and cited answers, browser render and screenshots, PDFs and
OCR, live market and crypto data, SEC filings, DNS and TLS checks, a code
sandbox, wallet-keyed memory, finished reports, and an OpenAI-compatible model
gateway. Most tools are deterministic code; the model gateway, the reports and
the media, embedding and answer tools are model-backed (`modelBacked` on
`/api/pricing`). Prices are per call; the live list is `/api/pricing`. Catalog:
https://agent402.tools/tools · agent-readable docs: https://agent402.tools/llms.txt

MIT. Maintained by Havok Holdings LLC.

Spend ceilings (`maxPerCallUsd`, `dailyLimitUsd`, `maxPerHostUsd`) are measured against one client per wallet provider for the life of the actions, so the daily ceiling holds across calls.

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

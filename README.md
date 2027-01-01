# Agent402: the payment and trust layer for agentic commerce

Your AI can read about the world. Agent402 lets it act: open a live page, pull today's rates and market data, decode a barcode, or make an image or a voice clip, one call at a time. Live data comes straight from its source, with the time it was read. Pay per call by card, or from a wallet over x402 and MPP.

One paid call by card, with no wallet and nothing to sign: a prepaid credits key, sold at [agent402.tools/credits](https://agent402.tools/credits) while packs are on sale (the page says whether they are; you sign in with an email code and pay at a card checkout), goes in one header. The key pays for most paid tools, the ones on Agent402's own services, and the list price comes off the balance only when the call succeeds. More: [Credits](https://github.com/MikeyPetrillo/Agent402/wiki/Credits).

```bash
curl -X POST https://agent402.tools/api/extract -H "Authorization: Bearer a402_YOUR_KEY" -H 'Content-Type: application/json' -d '{"url":"https://agent402.tools/guides/x402-in-5-minutes"}'
```

The same from a wallet: one paid call, $0.001 in USDC on Base, from a wallet that holds a few dollars of USDC and no ETH:

```js
// npm install @x402/fetch @x402/core @x402/evm viem
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const res = await wrapFetchWithPayment(fetch, client)("https://agent402.tools/api/uuid");
console.log(await res.json(), res.headers.get("PAYMENT-RESPONSE"));
```

The server answers `402` with the price, the client signs, and the answer comes back with its settlement in the `PAYMENT-RESPONSE` header. From a wallet there is no API key and no signup: the wallet is the account. The same call over MPP: [Pay from a wallet](#pay-per-call-from-a-wallet). The idea behind it: [Agentic Finance](https://agent402.tools/agentic-finance).

Live at **[agent402.tools](https://agent402.tools)**.

**License:** the server in this repository is AGPL-3.0-or-later. The packages we publish on npm and PyPI are MIT. More: [Ownership and licensing](#ownership-and-licensing).

![A paid call on Agent402: the request, the 402 with its price, the signature, the settlement, the answer and the signed receipt](docs/media/agent402-call.gif)

**Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402, across x402 and MPP, with signed receipts on successful direct calls.**

500+ ready tools on the same rails, plus metered models and finished reports, and reports by card too. The applied layer of Agentic Finance. MCP-native.

- **Every rail on one server:** x402 across chains with facilitator fallbacks, MPP with Tempo and card, bitcoin over Lightning where the operator turns it on ([Lightning](https://github.com/MikeyPetrillo/Agent402/wiki/Lightning)), and proof of work for the pure-CPU tools.
- **In the money path:** an x402 payment settles after a successful answer and an error cancels it, a hang-up before the answer can be forgiven, a charged failure is booked and repaid against the chain record, and a settled paid answer on the direct routes carries a signed receipt (a streamed one as a final event-stream comment line, or as a trailer when the request sends `TE: trailers`); a tool bought through a referral link carries none. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.
- **The outside market too:** a crawled index of x402 sellers and a router that buys from the proven ones.
- **Pay other sellers from your own wallet:** The local install (agent402-mcp) can also pay other x402 sellers: there, pay.fetch signs a payment from the wallet on your computer straight to the seller's own address, after a free seller check and a sanctions screen. By default it pays at most $0.50 a call, $5.00 a day and $2.00 a day to one seller, pays on its own only under $0.05 to a seller our index knows, and asks you about everything else. Agent402 never receives or holds that payment and is not a party to that sale; credits and the hosted connector never pay another seller.
- **Open source and self-hostable,** with [`agent402-tollbooth`](tollbooth/) for sites that charge agents per request and [`agent402-client`](client/), the buyer SDK.

Start with the weather: current conditions anywhere, and a risk brief that ranks many sites by the weather ahead ([agent402.tools/weather](https://agent402.tools/weather), [wiki/Weather](https://github.com/MikeyPetrillo/Agent402/wiki/Weather)). Alerts send a signed POST to your own URL when a price or a site's policy you watch changes ([agent402.tools/alerts](https://agent402.tools/alerts)).

Operated by [Havok Holdings LLC](https://havok.holdings) · [Live](https://agent402.tools) · [Why pay here](https://agent402.tools/docs#why) · [Receipts](https://agent402.tools/proof) · [Status](https://agent402.tools/status) · [Security](https://agent402.tools/security) · [Company](https://agent402.tools/company)

**Try it in 30 seconds:** `npx -y agent402-mcp@0.25.4 init` (sets up Claude Code, Claude Desktop, Codex, Grok Build (formerly Cursor) and OpenCode), `claude mcp add agent402 -- npx -y agent402-mcp@0.25.4`, or paste `https://agent402.tools/mcp` into any MCP client. The free tier needs no wallet, and paid tools take a credits key bought by card or a wallet. Verified setup blocks for Grok Build, VS Code, Windsurf, Cline, Roo Code, Codex CLI, Gemini CLI, Continue, ElizaOS, Paperclip, HarnessRouter and AgentCore: [agent402.tools/guides/agent-hosts](https://agent402.tools/guides/agent-hosts) (shortlinks `agent402.sh/<host>`, e.g. `agent402.sh/cursor`).

**Who pays:** people pay per call by card from a prepaid credits key, in Claude through the `/mcp/credits` connector ([/credits](https://agent402.tools/credits) has the current terms); agents pay per call from a wallet (from $0.001; models quoted per request, an upto payment settling actual usage plus the per-request fixed part the quote carries); people buy finished reports ($2 to $5) and monitors ($5 a month) by card; sites charge crawlers with the tollbooth.

[![Live](https://img.shields.io/website?url=https%3A%2F%2Fagent402.tools%2Fhealth&label=agent402.tools&up_message=live)](https://agent402.tools)
[![MCP Registry](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fregistry.modelcontextprotocol.io%2Fv0%2Fservers%2Ftools.agent402%252Fagent402%2Fversions%2Flatest&query=%24.server.version&label=MCP%20Registry)](https://registry.modelcontextprotocol.io/v0/servers/tools.agent402%2Fagent402/versions/latest)
[![CodeQL](https://github.com/MikeyPetrillo/Agent402/actions/workflows/codeql.yml/badge.svg)](https://github.com/MikeyPetrillo/Agent402/actions/workflows/codeql.yml)
[![Secret scan](https://github.com/MikeyPetrillo/Agent402/actions/workflows/secret-scan.yml/badge.svg)](https://github.com/MikeyPetrillo/Agent402/actions/workflows/secret-scan.yml)
[![npm](https://img.shields.io/npm/v/agent402-mcp?label=agent402-mcp)](https://www.npmjs.com/package/agent402-mcp)
[![npm](https://img.shields.io/npm/v/agent402-client?label=agent402-client)](https://www.npmjs.com/package/agent402-client)
[![npm](https://img.shields.io/npm/v/agent402-tollbooth?label=agent402-tollbooth)](https://www.npmjs.com/package/agent402-tollbooth)
[![CI](https://github.com/MikeyPetrillo/Agent402/actions/workflows/deploy.yml/badge.svg)](https://github.com/MikeyPetrillo/Agent402/actions/workflows/deploy.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-green.svg)](LICENSE)

**Contents:** [Receipts](#receipts-and-verification) · [What it is](#what-agent402-is) · [Run it yourself](#run-it-yourself-in-30-seconds) · [Pay from a wallet](#pay-per-call-from-a-wallet) · [Reference (wiki)](#reference) · [Independent records](#independent-records) · [Packages](#official-packages-and-endpoints) · [Legal](#legal) · [Contributing](#contributing)

## Receipts and verification

- Every settled x402 answer carries `PAYMENT-RESPONSE` (`success`, `transaction`, `network`, `payer`), and every MPP answer `Payment-Receipt` (`reference`). Look the x402 `transaction` up on its `network` to see the transfer to the `payTo` the 402 named.
- [`/.well-known/agent402-conformance.json`](https://agent402.tools/.well-known/agent402-conformance.json) lists, per payment rail, settlement after the answer, idempotent re-sends, the replay guard, refunds of a charged failure and the receipt, computed from the serving code.
- A server run with a receipt signing key (`RECEIPT_SIGNING_KEY`) also signs every settled paid answer on the direct routes (a tool bought through a referral link carries none; its transaction on chain is its record): `Agent402-Receipt`, a compact JWS (EdDSA, Ed25519) over the route, the request, the answer's sha256, the price, the rail, the payer, the address paid and the settlement, checked against `/.well-known/agent402-receipt-key.json` or with `verifyReceipt` in agent402-client. A one-piece answer carries it as a header; a streamed answer ends with a `: agent402-receipt <receipt>` server-sent comment line, which event-stream parsers skip, over every byte streamed before it (and an `Agent402-Receipt` trailer when the client sends `TE: trailers`), checked with `verifyStreamedReceipt`. Every streamed paid answer's head also names `X-Agent402-Receipt-Url`, where `GET /api/receipt/<token>` with the token that header names (free, for 30 days) answers the same receipt once the answer finished, so a client that reads neither the comment line nor a trailer still gets it. A prepaid credits call names the key's id and its debit; a card-bought report carries one over the checkout and the report's text, on its page and in its email; the hosted MCP connector passes a paid result's receipt in `_meta["tools.agent402/receipt"]`. The `signedReceipt` cell of each conformance row reads true only while that server signs; without the key, the receipt is the settlement's own record. With `RECEIPT_PQ_SIGNING_KEY` set as well, the receipts a server keeps carry a second, post-quantum signature (ML-DSA-65), which `POST /api/receipts/verify` answers for a kept receipt.
- `POST /api/attest` binds a paid call's response digest to its settlement on Base; `POST /api/receipts` returns the paying wallet's settled calls with each transaction and digest.
- [/trust#verify](https://agent402.tools/trust#verify) walks one call end to end; [`/api/index?seller=<host>`](https://agent402.tools/api/index) shows an outside seller's crawl history, paywall probe and router verdict.

## What Agent402 is

![How a paid call flows through Agent402: buyers, the payment gates, the tools, signed receipts and the router, and settlement on chain](docs/media/architecture.svg)

> **Agentic Finance** is software agents paying and getting paid on their
> own: discovering a service, paying per request from a wallet over open protocols
> (x402, MPP), receiving a verifiable receipt, and earning per request in return.
> Agent402 is its **applied layer** - explainer: [agent402.tools/agentic-finance](https://agent402.tools/agentic-finance) · [glossary](https://agent402.tools/glossary).
>
> **Selling an x402 API?** List it on the index for free at
> [`/sell`](https://agent402.tools/sell) (`POST /api/index/register`:
> self-serve, no signup, 0% take). The router sends buyers to a seller once its
> routes show settled payments from independent buyers; a low-priced call can be
> tried before that, under a small cap and marked unproven on the buyer's
> receipt.
> Charging crawlers on your own site instead?
> [`agent402-tollbooth`](tollbooth) puts a 402 gate in front of it.
>
> **What makes it different:** one integration gives a buyer **three free primitives over the whole x402
> ecosystem**:
>
> - **Find** - [`/api/find?q={task}`](https://agent402.tools/api/find) resolves a task description to the best-matching tools (route, price, schema, ready example).
> - **Route** - [`POST /api/route`](https://agent402.tools/api/route) is the **Smart Order Router**: rank tools across every x402 seller crawled (auto-discovered from the x402 Bazaar on the Coinbase Developer Platform), health-aware, with `include=external` to exclude us; with our catalog included, the answer's `neutrality` field says where our own rows are treated differently. The response returns the top N and carries `matched` for how many scored.
> - **Leaderboard** - [`GET /api/leaderboard`](https://agent402.tools/api/leaderboard) is the **public on-chain ranking** of x402 sellers by **Base USDC settled volume** - calls served, totalUsd, unique buyers per seller. It returns the **top N, never the whole board** (25 by default, 50 the ceiling; `totalSellers` carries the full count). Pipeline: Bazaar → `eth_getLogs` → per-call ceiling → aggregate by `payTo`. The snapshot refreshes every 12 hours.
>
> Plus the catalog: **500+ tools and curated skill packs** (multi-tool
> workflows callable as MCP prompts), all runnable yourself, and
> [`agent402-tollbooth`](tollbooth), an open pay-per-crawl gate for the other
> side of x402.
>
> **Two doors, two price lists.** Agents pay per call in USDC (x402 / MPP) or
> free via proof-of-work, and a finished **report** costs $0.60 to $2.00 that
> way ($0.05 for the IPO digest). People pay by card: the same reports at
> [agent402.tools/reports](https://agent402.tools/reports) (company dossier, 13F fund
> report, insider flow, market brief, deep research, FDA recall, domain audit)
> are $2 to $5, **monitors** that re-run on change at
> [/monitors](https://agent402.tools/monitors) are $5 a month, and a **prepaid
> credits** key pays per successful call on Agent402's own services
> (`Authorization: Bearer a402_…`; [/credits](https://agent402.tools/credits) says whether
> packs are on sale). The card price includes payment
> processing. An agent paying per call pays the lower tool price for the same
> report.
>
> **Two payment wires, one URL.** Every wallet-paid endpoint accepts **x402**
> (`PAYMENT-SIGNATURE`, USDC on 10 chains, USDG on Robinhood Chain or USD1 on BNB Chain) **and MPP** (Machine Payments
> Protocol, the IETF-track `Payment` HTTP auth scheme co-authored by Tempo and
> Stripe): the same 402 carries both, an [`mppx`](https://www.npmjs.com/package/mppx)
> client pays out of the box, and MPP settles on Base and Celo (USDC), natively
> on [Tempo](https://tempo.com) (in a dollar token the 402 names, via Tempo's relay), or by
> card over MPP (Stripe `stripe/charge`, offered on routes priced $0.50 and up
> when the operator configures it). The
> [MPP marketplace](https://agent402.tools/mpp-marketplace) lists every MPP
> seller we can verify live. Details: [MPP on Agent402](https://agent402.tools/what-is-mpp)
> · [live MPP settlements](https://agent402.tools/revenue).


**Framework adapters** (drop-in tools for the major agent stacks - auto-payment underneath):
[![npm](https://img.shields.io/npm/v/agent402-function-calling?label=openai-tools)](https://www.npmjs.com/package/agent402-function-calling)
[![npm](https://img.shields.io/npm/v/agent402-messages-tools?label=anthropic-tools)](https://www.npmjs.com/package/agent402-messages-tools)
[![npm](https://img.shields.io/npm/v/agent402-stream-tools?label=ai-sdk)](https://www.npmjs.com/package/agent402-stream-tools)
[![npm](https://img.shields.io/npm/v/agent402-structured-tools?label=langchain)](https://www.npmjs.com/package/agent402-structured-tools)
[![npm](https://img.shields.io/npm/v/agent402-function-tools?label=llamaindex)](https://www.npmjs.com/package/agent402-function-tools)
[![npm](https://img.shields.io/npm/v/agent402-agent-loop-tools?label=strands)](https://www.npmjs.com/package/agent402-agent-loop-tools)
[![npm](https://img.shields.io/npm/v/agent402-dev-kit-tools?label=google-adk)](https://www.npmjs.com/package/agent402-dev-kit-tools)
[![npm](https://img.shields.io/npm/v/agent402-runner-tools?label=openai-agents)](https://www.npmjs.com/package/agent402-runner-tools)
[![npm](https://img.shields.io/npm/v/agent402-action-provider?label=agentkit)](https://www.npmjs.com/package/agent402-action-provider)

## Which package for which framework

Several packages export a function named `agent402Tools`, and it does not give the same thing in each: the last column says what. The [client README](https://github.com/MikeyPetrillo/Agent402/blob/main/client/README.md#when-a-call-fails) lists the error codes all of them share.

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

One server holds the catalog, each tool priced per call: live web search and
cited answers as the MCP front door, browser rendering, PDFs, images, OCR, live
financial/crypto/macro data, SEC EDGAR, deterministic stats, forecasting,
options/bond pricing (Black-Scholes, YTM), compression, and 150+ pure-CPU
utilities. Run it yourself for free (MCP **or**
plain HTTP, no API keys, no signup - the free tier and x402/MPP payments take
no key; only a prepaid credits key is a bearer key), connect
it to Claude/ChatGPT/any MCP client, and add your own tools.
No language model writes a utility tool's answer, and every tool CI can run
without a third-party key is re-tested against its own example before every release. The model-backed
surfaces are explicit and priced as such: the `/v1` gateway (metered under a
quoted ceiling, or flat tiers) and the finished report products (`/v1/research`, `/v1/dossier`, ... under [Reference](#reference)).

> Optionally, the same server can charge per call over the [x402
> protocol](https://x402.org) (USDC on Base, Solana, Polygon, Arbitrum One, Monad, Celo, Arc, Ink,
> Stellar & Algorand, plus USDG on Robinhood Chain and USD1 on BNB Chain - 12 chains) - so the instance you
> self-host for free can also be a hosted, monetized one. Free mode is one
> setting (`FREE_MODE=true`); a paid instance needs a payout wallet.

**Hosted demo: [agent402.tools](https://agent402.tools)** · **[Wiki](https://github.com/MikeyPetrillo/Agent402/wiki)** · **[npm](https://www.npmjs.com/package/agent402-mcp)** · **[MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=tools.agent402/agent402)** · **[Hosted MCP connector](https://agent402.tools/integrations/mcp)** (`https://agent402.tools/mcp`)

## Run it yourself in 30 seconds

Pick whichever fits. They are all free and need no wallet:

**1. Zero install - add the hosted connector to Claude** (claude.ai → Customize → Connectors → Add → Add custom connector):

```
https://agent402.tools/mcp
```

Codex: `codex mcp add agent402 --url https://agent402.tools/mcp`. OpenCode: `{ "mcp": { "agent402": { "type": "remote", "url": "https://agent402.tools/mcp", "enabled": true } } }` in `~/.config/opencode/opencode.json`.

If your app refuses a dot in a tool name, use `https://agent402.tools/mcp?tool_names=underscore` as the address (in quotes in a terminal): it lists the same tools with underscores (`catalog_search` for `catalog.search`), and either spelling runs.

**Paying by card in Claude:** with a credits key issued to you, add this address instead and sign in with the email the key was issued to. Paid tools are then paid from the key's balance under a daily cap you set, with no wallet:

```
https://agent402.tools/mcp/credits
```

On the plain `/mcp` address the pure-CPU tools run free, and a paid tool is payable in the same call over x402 or MPP, from an MCP client that holds a wallet ([MCP Connector](https://github.com/MikeyPetrillo/Agent402/wiki/MCP-Connector)).

**2. One command - run the MCP server locally** (the pure-CPU tools work with no key; it pays the tiny proof-of-work for you):

```bash
npx -y agent402-mcp@0.25.4 init   # sets up Claude Code, Claude Desktop, Codex, Grok Build (formerly Cursor) and OpenCode, then makes one free check call
```

`init` shows each config change before it makes it (`--yes` skips the questions), backs up any file it edits, and makes a new spending wallet on your computer only with `--wallet` or when you answer yes at the terminal. Or add it by hand:

```bash
# Claude Code
claude mcp add agent402 -- npx -y agent402-mcp@0.25.4
# Codex
codex mcp add agent402 -- npx -y agent402-mcp@0.25.4
# Claude Code with paid tools by card: a402_YOUR_KEY stands for a credits key from agent402.tools/credits (a wallet instead: npx -y agent402-mcp@0.25.4 setup)
claude mcp add agent402 -s user -e AGENT402_CREDITS_KEY=a402_YOUR_KEY -- npx -y agent402-mcp@0.25.4
```

OpenCode, in `~/.config/opencode/opencode.json`:

```json
{ "mcp": { "agent402": { "type": "local", "command": ["npx", "-y", "agent402-mcp@0.25.4"], "enabled": true } } }
```

**3. Clone and host the whole thing** (all 500+ tools as an HTTP API + MCP, free mode, no payments; Node.js 24.24.0 or later, the `engines` field in `package.json`):

```bash
git clone https://github.com/MikeyPetrillo/Agent402 && cd Agent402
npm install
FREE_MODE=true npm start          # → http://localhost:3000  (HTTP API + /mcp)
```

```bash
# try a tool over HTTP - no auth in free mode
curl -s -X POST localhost:3000/api/hash -H 'content-type: application/json' \
  -d '{"text":"hello world","algo":"sha256"}'
```

**4. Deploy to Railway** (full self-hosted instance, built from the repo's `Dockerfile`):

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/new/template?template=https%3A%2F%2Fgithub.com%2FMikeyPetrillo%2FAgent402)

The button creates the service from this repository; it adds no database or cache. Set `FREE_MODE=true` to serve every tool free, or the paid-mode variables in [Self-Hosting](https://github.com/MikeyPetrillo/Agent402/wiki/Self-Hosting): without one or the other the server exits at boot. The seller index crawls on a production boot (the image sets `NODE_ENV=production`; a `FREE_MODE` boot needs `X402_INDEX_CRAWL=on`). Redis and Postgres are optional and you add them yourself: `REDIS_URL` enables the upstream response cache (`X-Cache: hit|miss`), and `DATABASE_URL` enables the public `/api/analytics` dashboard.

Every environment variable the server reads, with its purpose and default, is in the generated
[configuration reference](docs/configuration.md); [`.env.example`](.env.example) is a commented starting file.

## Pay per call from a wallet

Every wallet-paid route answers `402` with both an x402 offer and MPP challenges, so either client pays it. No API key, no signup: the wallet is the account. To pay by card with no wallet, see the credits key at the top of this page.

**MPP** (a dollar token on Tempo, listed first in the 402, or USDC on Base or Celo) with [`mppx`](https://www.npmjs.com/package/mppx):

```js
import { Mppx, tempo, evm } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";
const account = privateKeyToAccount(process.env.AGENT_KEY);
// The evm method signs for the tokens you list: USDC on Base and on Celo.
const methods = [tempo.charge({ account }), evm.charge({ account, currencies: [evm.assets.base.USDC, evm.assets.celo.USDC] })];
const res = await Mppx.create({ methods }).fetch("https://agent402.tools/api/uuid");
```

**x402** (USDC on Base and other chains) with [`@x402/fetch`](https://www.npmjs.com/package/@x402/fetch): the example at the top of this page. On Base, an x402 exact payment is a signature (EIP-3009): the facilitator submits it and pays the gas, so the paying wallet needs only USDC, no ETH. More: [Paying with MPP](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-MPP) · [Paying with x402](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-x402).

**On your AWS bill:** Agent402 tools are also sold in [AWS Marketplace](https://aws.amazon.com/marketplace/pp/prodview-77f44jq2e4kki). An agent on Amazon Bedrock AgentCore pays per call through AgentCore Payments with the AWS Billing connector, and the charges arrive on your AWS invoice. Setup guide: [agent402.tools/aws/start](https://agent402.tools/aws/start). Amazon Web Services, AWS, AWS Marketplace and Amazon Bedrock AgentCore are trademarks of Amazon.com, Inc. or its affiliates.

## Reference

The long reference lives in the [wiki](https://github.com/MikeyPetrillo/Agent402/wiki), one page per subject:

- **Catalog:** every tool category with example slugs, the proof-of-work tier and the catalog endpoints: [wiki/Tool-Catalog](https://github.com/MikeyPetrillo/Agent402/wiki/Tool-Catalog#whats-in-the-catalog-500-tools).
- **LLM gateway (`/v1`):** The gateway is an Agent402 service: it prices each call before it runs (a flat tier price, or a quote from the request on the metered routes), routes `auto` chat calls to a model chosen for the task, falls back to the next model on a chat tier when one fails, and signs a receipt for each settled paid answer. Every route and price: [wiki/LLM-Gateway](https://github.com/MikeyPetrillo/Agent402/wiki/LLM-Gateway#llm-gateway-v1-chat-embeddings-rerank-images-speech-and-finished-reports-pay-per-call).
- **Reports and monitors:** reports and recurring monitors sold by card: [wiki/Reports-and-Monitors](https://github.com/MikeyPetrillo/Agent402/wiki/Reports-and-Monitors#for-humans-reports-and-monitors).
- **Decide:** describe a job, get a priced plan, run it: [wiki/Decide](https://github.com/MikeyPetrillo/Agent402/wiki/Decide#decide-describe-the-job-get-the-plan).
- **Skill packs:** 80+ multi-tool workflows, each callable as one request or an MCP prompt (the live list and count: [agent402.tools/skills](https://agent402.tools/skills)): [wiki/Skill-Packs](https://github.com/MikeyPetrillo/Agent402/wiki/Skill-Packs#skill-packs-80-multi-tool-workflows).
- **Skill files:** Agent402 as an agent skill, one file in a folder named `agent402` inside the host's skills folder. For Claude Code: `mkdir -p ~/.claude/skills/agent402 && curl -fsSL https://agent402.tools/SKILL.md -o ~/.claude/skills/agent402/SKILL.md`; for OpenClaw the same file at `~/.openclaw/skills/agent402/SKILL.md`, or `openclaw skills install ./skills/openclaw/agent402 --global` from a checkout; the Claude Code plugin, a skill and the MCP server together: `/plugin marketplace add MikeyPetrillo/Agent402`, then `/plugin install agent402 --marketplace MikeyPetrillo/Agent402`: [wiki/Skill-Packs](https://github.com/MikeyPetrillo/Agent402/wiki/Skill-Packs#install-agent402-as-a-skill-file).
- **Sell to agents:** list your own x402 or MPP endpoint free at [/sell](https://agent402.tools/sell) (`POST /api/index/register`, or `POST /api/mpp-index/register` for MPP), or charge AI crawlers on your own site with [the tollbooth](https://agent402.tools/tollbooth); how a seller is listed: [wiki/x402-Index-and-Router](https://github.com/MikeyPetrillo/Agent402/wiki/x402-Index-and-Router#how-a-seller-gets-into-the-index).
- **Index and router:** Find, Route and the seller leaderboard over the whole x402 ecosystem: [wiki/x402-Index-and-Router](https://github.com/MikeyPetrillo/Agent402/wiki/x402-Index-and-Router#x402-index-find--route--leaderboard).
- **Live payments view:** the `services/live` settlement visualizer: [wiki/Architecture](https://github.com/MikeyPetrillo/Agent402/wiki/Architecture#live-payments-view-serviceslive).
- **Adapters:** drop-in tools for the major agent frameworks: [wiki/Adapters](https://github.com/MikeyPetrillo/Agent402/wiki/Adapters#plug-into-your-agent-framework-zero-dep-adapters).
- **Add a tool:** a tool definition in about 15 lines: [wiki/Contributing](https://github.com/MikeyPetrillo/Agent402/wiki/Contributing#add-your-own-tool-15-lines).
- **Charge per call (self-hosting):** turning a self-hosted instance into a paid one: [wiki/Self-Hosting](https://github.com/MikeyPetrillo/Agent402/wiki/Self-Hosting#optional-charge-per-call-with-x402).
- **Why pay here:** seven differences, each linked to the surface that proves it: [wiki/Why-Pay-Here](https://github.com/MikeyPetrillo/Agent402/wiki/Why-Pay-Here).
- **Why it's solid:** testing, hardening, determinism and on-chain auditability: [wiki/Security-Model](https://github.com/MikeyPetrillo/Agent402/wiki/Security-Model#why-its-solid).
- **Ecosystem and tollbooth:** where Agent402 sits in the ecosystem, and the tollbooth for site owners: [wiki/Payments-and-x402](https://github.com/MikeyPetrillo/Agent402/wiki/Payments-and-x402#agent402-in-the-x402-ecosystem).
- **Repository map:** what lives where in the source tree: [wiki/Architecture](https://github.com/MikeyPetrillo/Agent402/wiki/Architecture#repository-map).

## Independent records

Grades, listings and purchase records kept by other services. Each runs its own checks, and we do not control what they show. A listing or grade is not an endorsement by that service.

[![vet402 record for agent402.tools](https://vet402.com/api/badge/host/agent402.tools.svg)](https://vet402.com/sellers/agent402.tools)
[![mcp.market](https://mcp.market/badge/mikeypetrillo-agent402.svg)](https://mcp.market/server/mikeypetrillo-agent402)
[![Wellknown](https://wellknown.network/agents/agent402-mcp/badge.svg)](https://wellknown.network/agents/agent402-mcp)
[![MCP Queen operational grade](https://mcpqueen.com/badge/io.github.MikeyPetrillo/agent402.svg)](https://mcpqueen.com/s/io.github.MikeyPetrillo/agent402)
[![HOL Registry](https://img.shields.io/endpoint?url=https%3A%2F%2Fhol.org%2Fapi%2Fregistry%2Fbadges%2Fplugin%3Fslug%3Dhavok-holdings-llc%252Fagent402%26metric%3Dstatus%26style%3Dflat)](https://hol.org/registry/plugins/havok-holdings-llc%2Fagent402)
[![agent402-mcp on Glama](https://glama.ai/mcp/servers/MikeyPetrillo/Agent402/badges/score.svg)](https://glama.ai/mcp/servers/MikeyPetrillo/Agent402)

## Official packages and endpoints

<!-- official-surfaces:start (generated by scripts/gen-official-surfaces.js --write) -->
These are the official Agent402.Tools packages and endpoints, published by Havok Holdings LLC (formerly CardHavok LLC).

- **Site:** [agent402.tools](https://agent402.tools)
- **Hosted MCP connector:** `https://agent402.tools/mcp`
- **Source:** [github.com/MikeyPetrillo/Agent402](https://github.com/MikeyPetrillo/Agent402)
- **MCP Registry name:** `tools.agent402/agent402`
- **npm:** [`agent402-action-provider`](https://www.npmjs.com/package/agent402-action-provider), [`agent402-actions-plugin`](https://www.npmjs.com/package/agent402-actions-plugin), [`agent402-agent-loop-tools`](https://www.npmjs.com/package/agent402-agent-loop-tools), [`agent402-client`](https://www.npmjs.com/package/agent402-client), [`agent402-dev-kit-tools`](https://www.npmjs.com/package/agent402-dev-kit-tools), [`agent402-function-calling`](https://www.npmjs.com/package/agent402-function-calling), [`agent402-function-tools`](https://www.npmjs.com/package/agent402-function-tools), [`agent402-mcp`](https://www.npmjs.com/package/agent402-mcp), [`agent402-messages-tools`](https://www.npmjs.com/package/agent402-messages-tools), [`agent402-model-provider`](https://www.npmjs.com/package/agent402-model-provider), [`agent402-receipt-verify`](https://www.npmjs.com/package/agent402-receipt-verify), [`agent402-runner-tools`](https://www.npmjs.com/package/agent402-runner-tools), [`agent402-stream-tools`](https://www.npmjs.com/package/agent402-stream-tools), [`agent402-structured-tools`](https://www.npmjs.com/package/agent402-structured-tools), [`agent402-tollbooth`](https://www.npmjs.com/package/agent402-tollbooth), [`agent402-worker-functions`](https://www.npmjs.com/package/agent402-worker-functions)
- **npm, earlier names:** [`agent402-agentkit`](https://www.npmjs.com/package/agent402-agentkit) (now `agent402-action-provider`), [`agent402-ai-sdk`](https://www.npmjs.com/package/agent402-ai-sdk) (now `agent402-stream-tools`), [`agent402-anthropic-tools`](https://www.npmjs.com/package/agent402-anthropic-tools) (now `agent402-messages-tools`), [`agent402-google-adk`](https://www.npmjs.com/package/agent402-google-adk) (now `agent402-dev-kit-tools`), [`agent402-langchain`](https://www.npmjs.com/package/agent402-langchain) (now `agent402-structured-tools`), [`agent402-llamaindex`](https://www.npmjs.com/package/agent402-llamaindex) (now `agent402-function-tools`), [`agent402-openai-agents`](https://www.npmjs.com/package/agent402-openai-agents) (now `agent402-runner-tools`), [`agent402-openai-tools`](https://www.npmjs.com/package/agent402-openai-tools) (now `agent402-function-calling`), [`agent402-openclaw`](https://www.npmjs.com/package/agent402-openclaw) (now `agent402-model-provider`), [`agent402-strands`](https://www.npmjs.com/package/agent402-strands) (now `agent402-agent-loop-tools`), [`elizaos-plugin-agent402`](https://www.npmjs.com/package/elizaos-plugin-agent402) (now `agent402-actions-plugin`)
- **PyPI:** [`agent402-structured-tools`](https://pypi.org/project/agent402-structured-tools/), [`agent402-worker-functions`](https://pypi.org/project/agent402-worker-functions/)
- **PyPI, earlier names:** [`agent402-langchain`](https://pypi.org/project/agent402-langchain/) (now `agent402-structured-tools`)

The same list is shown at [agent402.tools/company#official](https://agent402.tools/company#official) and served as data in [/.well-known/x402](https://agent402.tools/.well-known/x402) (field `official`).
<!-- official-surfaces:end -->

## Ownership and licensing

- Havok Holdings LLC (formerly CardHavok LLC) owns the code in this repository
  except a small number of lines (short pieces of function logic, seed URLs, a badge line,
  punctuation) contributed earlier under AGPL-3.0 or MIT, whose authors keep their copyright (see [NOTICE](NOTICE)).
- The server is AGPL-3.0-or-later and every published package is MIT (details under Legal
  below). For a commercial license to the code, write to
  [help@agent402.tools](mailto:help@agent402.tools) or see
  [agent402.tools/company](https://agent402.tools/company).
- Outside contributions carry a DCO sign-off on every commit and the contributor license
  agreement in [CLA.md](CLA.md), which covers new and earlier contributions; see
  [CONTRIBUTING.md](CONTRIBUTING.md).
- [NOTICE](NOTICE) records ownership, contributions and AI-assisted development;
  [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) lists bundled dependencies and their
  licenses; [SECURITY.md](SECURITY.md) covers reporting a vulnerability.

## Legal

- The hosted instance at agent402.tools is provided under its
  [Terms of Service](https://agent402.tools/terms) (acceptable-use policy included - using the
  service, including programmatically, constitutes acceptance) and
  [Privacy Policy](https://agent402.tools/privacy).
- AI-gateway traffic (`/v1` chat, embeddings, images, speech) is additionally subject to the
  upstream model providers' usage policies. Wallets used for prohibited content are blocked
  before settlement (`WALLET_BLOCKLIST`).
- The **server code** is AGPL-3.0-licensed and provided as-is; every **published npm package** is MIT with its own LICENSE file in its directory: `agent402-mcp` (`mcp/`), `agent402-client` (`client/`), `agent402-tollbooth` (`tollbooth/`), `agent402-model-provider` (`openclaw/`), `agent402-receipt-verify` (`receipt-verify/`), the framework adapters under `adapters/` (`agent402-function-calling`, `agent402-messages-tools`, `agent402-stream-tools`, `agent402-structured-tools`, `agent402-function-tools`, `agent402-agent-loop-tools`, `agent402-dev-kit-tools`, `agent402-runner-tools`, `agent402-action-provider`, `agent402-actions-plugin`, `agent402-worker-functions`) and the facilitator (`facilitator/`); the Python adapters on PyPI (`adapters/langchain-py/`, `adapters/virtuals-game-py/`) are MIT the same way. GitHub's repository-level license badge reports the server's AGPL; a package's `license` field and its directory's LICENSE are what apply to that package. Provided as-is, without warranty (see [LICENSE](LICENSE) and [NOTICE](NOTICE)). "Agent402" and the logo are trademarks of Havok Holdings LLC (formerly CardHavok LLC) - the license covers the code, not the name; forks must rename (see [TRADEMARKS.md](TRADEMARKS.md)).
  If you self-host, you are the operator: your deployment, your terms, your compliance -
  Havok Holdings LLC operates only the hosted instance and is not responsible for third-party
  deployments.
- All other product and company names are trademarks of their respective owners. Naming them
  describes compatibility or a data source and does not imply affiliation with, or endorsement
  by, them ([agent402.tools/terms#trademarks](https://agent402.tools/terms#trademarks)).

## Contact

- **Email:** [help@agent402.tools](mailto:help@agent402.tools)
- **X / Twitter:** [@Agent402Tools](https://x.com/Agent402Tools)
- **GitHub:** [MikeyPetrillo/Agent402](https://github.com/MikeyPetrillo/Agent402)

## Contributing

PRs that add useful tools, fix bugs, or improve docs are very welcome - see
[CONTRIBUTING.md](CONTRIBUTING.md) (DCO sign-off and the [CLA](CLA.md)). Server AGPL-3.0, every published package MIT (see Legal above). Maintained by
[Havok Holdings LLC](https://agent402.tools/company).

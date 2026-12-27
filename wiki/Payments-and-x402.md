# Payments and x402

> **Payment wires:** paid endpoints accept **x402** and **MPP** (Machine Payments Protocol) on the same 402 (`/api/pricing` marks the few exceptions); see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

Agent402's payments toolkit is **non-custodial**: it helps an agent move its
*own* USDC with its *own* key. These tools never hold, receive, sign, or send
funds: they decode quotes, read public chain state, and build the
authorization you sign. (Two paths elsewhere on the service are not
non-custodial and are named as such: a prepaid credits key is a prepayment for
Agent402's own services, spent call by call, and a card report purchase is an ordinary card charge, taken at checkout; if the
report fails to generate, the charge is refunded to the card automatically. See [Security](https://agent402.tools/security).) The caller needs no API key: the
tools read public chain state through the server's own RPC providers. The chain
tools take a `network` param (default `base`): **Base, Polygon, Arbitrum One,
OP Mainnet, Ethereum, Monad, Celo, Avalanche C-Chain, Sei and Arc**, plus Robinhood Chain for
the chain-read tools (`tx-status`, `gas-estimate`).

Walkthrough with runnable examples: [the x402 payments guide](https://agent402.tools/guides/x402-payments-toolkit).

## The tools

| Tool | What it does |
|---|---|
| `x402-quote` | Probe any URL, decode its HTTP 402 payment terms (price, asset, network, pay-to) |
| `ens-resolve` | Resolve `name.eth` → Ethereum address (so a named recipient becomes payable) |
| `usdc-balance` | USDC balance of an address on any supported chain |
| `gas-estimate` | Current gas price (gwei + wei) for budgeting a transaction |
| `transfer-authorization` | Build the EIP-3009 `transferWithAuthorization` typed data to sign (gasless USDC) |
| `tx-status` | Confirmation status of a transaction (success / failed / pending / not found) |
| `x402-verify` | Confirm a USDC payment settled on-chain; optionally check recipient + min amount |

## The payment flow

1. **`x402-quote`**: what does this endpoint cost?
2. **`ens-resolve`**: turn a `name.eth` recipient into an address (if needed).
3. **`usdc-balance` + `gas-estimate`**: can the agent afford it?
4. **`transfer-authorization`**: build the EIP-712 object; the agent signs it with its own key (e.g. viem `signTypedData`).
5. **`x402-verify`**: confirm the settlement landed.

## Why non-custodial

These tools never touch your money: you keep your key, you sign, you send.
Nothing here holds a balance on your behalf.

## Notes

- Tools are **paid-only** (no proof-of-work tier) everywhere. They are payable
  on the hosted MCP connector in the call (over x402 or MPP), on the paid HTTP routes, and through
  `agent402-mcp`. See [[MCP Connector]].
- USDC addresses are the native deployments per chain. The EIP-712 domain is
  the token's own: name `USD Coin` on most chains and `USDC` on Celo, Monad and
  Sei, version `2`; `transfer-authorization` fills it in for the chosen network.
- Open source: [src/tools/x402-kit.js](https://github.com/MikeyPetrillo/Agent402/blob/main/src/tools/x402-kit.js).

## Agent402 in the x402 ecosystem

[x402](https://x402.org) is an open payment protocol built on HTTP `402 Payment
Required` for machine-to-machine, pay-per-call payments in stablecoins (USDC).
Most projects in the space are the [protocol + SDKs](https://github.com/coinbase/x402),
a starter template, or a payment facilitator. **Agent402 is the applied layer**:
a ready-to-run **x402 server** that already speaks the protocol and ships 500+
working tools, so you don't have to build the catalog yourself.

- **Want the protocol or an SDK?** → [coinbase/x402](https://github.com/coinbase/x402).
- **Want a server you can run *today* that actually does things over x402 + MCP?** → you're here.
- Self-hostable, free via proof-of-work without a wallet, and
  non-custodial on the payment tools (your agent signs with its own key and we hold no crypto
  balance for it; prepaid credits, issued after a card payment, are a held balance and are named as one).

Published for the [official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=tools.agent402/agent402)
and discoverable in the Coinbase [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar).

**Works with [Amazon Bedrock AgentCore Payments](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments.html) out of the box**: AgentCore orchestrates x402, which is the protocol Agent402 already speaks. Point the AgentCore Gateway at `https://agent402.tools/mcp` for all 500+ tools, or use [`agent402-agent-loop-tools`](https://www.npmjs.com/package/agent402-agent-loop-tools) for a curated subset inside a [Strands](https://strandsagents.com) agent. Five-minute recipe: [wiki: Amazon Bedrock AgentCore](https://github.com/MikeyPetrillo/Agent402/wiki/AWS-Bedrock-AgentCore).

### Tollbooth: pay-per-crawl for **your** site (the other side of x402)

Charge AI crawlers that hit your site. Humans browse free; known bots get
`402 Payment Required` and can pay in USDC over x402, or solve a free
proof-of-work. Open source and self-hosted: no platform lock-in, no card processor
required, no merchant-of-record, no signup.

- **Product page · pricing · live install:** [agent402.tools/tollbooth](https://agent402.tools/tollbooth)
- **Run it yourself (MIT, npm):** `npm i agent402-tollbooth` · [`tollbooth/`](https://github.com/MikeyPetrillo/Agent402/tree/main/tollbooth) · [tollbooth/README.md](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/README.md) · [every setting](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md)

Runs as Express middleware, a Next.js / Vercel Edge middleware, a Cloudflare
Worker, a reverse proxy, or a WordPress plugin (beta). Drop-in templates in
[`tollbooth/deploy/`](https://github.com/MikeyPetrillo/Agent402/tree/main/tollbooth/deploy). One Web-Crypto core powers all of them.
Since 0.9.x the gate also speaks **MPP natively**: hand it your `@x402/express`
middleware (`createTollbooth({ x402 })`) and it mints `WWW-Authenticate: Payment`
evm challenges from the same 402, or give it a Tempo relay key
(`createTollbooth({ tempo: { apiKey, recipient, currency, splits } })`) and it
settles MPP `tempo/charge` credentials on Tempo with optional split payments,
with no x402 middleware at all.
Since 0.10.0 the **edge build speaks MPP too**: with `secret`, `payTo` and your
`verifyX402` callback set, every 402 carries a `WWW-Authenticate: Payment`
challenge beside the x402 quote, and an `Authorization: Payment` credential
(HMAC-bound to that challenge, unexpired, minted for that exact resource) is
translated to `PAYMENT-SIGNATURE` and handed to the same verifier.

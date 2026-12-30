---
name: agent402
description: "Pay-per-call access to Agent402.Tools: 500+ tools an agent calls over plain HTTP or MCP, paid per request with a prepaid card credits key, in USDC over x402 or MPP, or free via proof-of-work for pure-compute tools. Web search and page rendering, PDFs and OCR, SEC EDGAR and market data, crypto data, utilities, a metered model gateway on the OpenAI and Anthropic wires, and finished report products. Discover with GET /api/find?q=<task>. Use when the agent needs a specific capability it cannot do itself: scrape or render a URL, search the web, read a filing, OCR an image, hash or convert data, or run a model call without its own inference account. Do NOT activate for open-ended reasoning or when no tool matches; POST /api/wish in that case."
homepage: https://github.com/MikeyPetrillo/Agent402
metadata:
  openclaw:
    emoji: "🧰"
    homepage: "https://github.com/MikeyPetrillo/Agent402"
    primaryEnv: AGENT402_CREDITS_KEY
---

# Agent402.Tools

500+ tools an agent can call over plain HTTP (or MCP), paid per call. Most are
deterministic code: the same input gives the same output. The model-backed
ones (the `/v1` gateway tiers, the report products, and the image, speech,
transcription, embedding and answer tools) are marked `modelBacked` in
`GET /api/pricing`. Open source (AGPL-3.0) and self-hostable; this skill points
at the hosted instance.

Base URL for every path below: `https://agent402.tools`. If `AGENT402_URL` is set
(or its other names, `AGENT402_BASE_URL` then `AGENT402_UPSTREAM`), use that
address in place of it in every command, and send the key or a payment nowhere
else: a key or wallet key read from the environment is never used at an address
that came from anywhere but these settings, a redirect included. The JavaScript SDK reads the same names, and `client.baseUrl` is the
address in use.

## Install this skill

The skill is this one file, in a folder named `agent402`.

**OpenClaw**, from a checkout of the repository:

```bash
git clone https://github.com/MikeyPetrillo/Agent402
openclaw skills install ./Agent402/skills/openclaw/agent402 --global
```

`--global` installs into the shared skills folder
(`~/.openclaw/skills/agent402/SKILL.md`); without it the skill goes into the
current agent's workspace. Copying the file to that path by hand does the same.
`openclaw skills list` then shows `agent402`; restart the gateway
(`openclaw gateway restart`) so a running agent reads it.

**Claude Code**: copy the file to `~/.claude/skills/agent402/SKILL.md` (every
project) or `.claude/skills/agent402/SKILL.md` (one project) and start a new
session. Any other host that reads Agent Skills takes the same file as
`<its skills folder>/agent402/SKILL.md`.

## Prerequisites

**Browse only, no keys needed:**
```bash
curl "https://agent402.tools/api/find?q=hash+a+string"
curl "https://agent402.tools/api/pricing"
```

**To pay for a tool, pick one (none needs a signup):**

1. **By card, with prepaid credits.** No wallet involved. Buy a pack at `https://agent402.tools/credits`
   (the page says whether packs are on sale), set the key as `AGENT402_CREDITS_KEY` and
   send `Authorization: Bearer $AGENT402_CREDITS_KEY`. The list price is held before the
   call and debited only when the call returns 200.
2. **Wallet, USDC over x402.** Set `AGENT_KEY` (or `EVM_PRIVATE_KEY`) to the key of a **dedicated** wallet
   that holds only a small working balance, never a treasury or personal
   wallet. Base is the default rail; the same call also settles on Solana,
   Polygon, Arbitrum, Stellar, Algorand, Monad, Arc, Ink,
   Robinhood Chain (USDG), BNB Chain (USD1) and Celo, as listed in each
   tool's 402.
3. **No payment at all.** Pure-compute tools accept a proof-of-work solution
   instead of a payment. See "Free tier" below.

Never hardcode a price. The 402 response is the source of truth, and
`GET /api/pricing` lists every current price.

## When to activate this skill

Activate when the agent needs to:
- call a specific tool: scraping or rendering a page, web search, PDFs, OCR,
  SEC EDGAR, market or crypto data, DNS and other utilities, hashing,
  encoding, conversion, stats
- run a chat, embedding, image or speech call through an OpenAI- or
  Anthropic-compatible wire without its own inference account
- pay a small USDC amount over x402 or MPP for any of the above
- resolve "which tool does X" without reading docs

Do not activate for open-ended reasoning, or when nothing in `/api/find`
matches (use `POST /api/wish`, below).

## Discover: `GET /api/find?q=<task>`

Free, no keys. Send a task description; get back the best-matching tools
with route, price, input schema and a ready-to-run example.

```bash
curl "https://agent402.tools/api/find?q=hash+a+string"
```

Each result carries `route`, `price`, `inputSchema`, a pre-assembled
`callExample` (method, path, body or query) and `computePayable`: `true`
means the tool also runs free with proof-of-work, `false` means it needs a
wallet payment or a credits key. For the whole catalog in one call, use
`GET /api/pricing`; its rows carry the same field.

## Pay per call

**With a credits key**, send it with the request; there is no 402 to answer:

```bash
AGENT402_CREDITS_KEY="${AGENT402_CREDITS_KEY:-a402_your_key}"   # your own key from the credits page
curl -X POST https://agent402.tools/api/extract \
  -H "Authorization: Bearer $AGENT402_CREDITS_KEY" \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com/article"}'
```

`GET /api/credits/balance` with the same header is free: it says what is left. The
JavaScript SDK reads the same variable: `new Agent402().call("extract", { url })`.
A few tools take a wallet only (the memory tools and the routes that buy from an
outside seller): their rows in `GET /api/pricing` carry `creditsPay: false`, and
their answer says so.

**From a wallet**, send the request normally. A priced tool answers `402 Payment Required` with:
- a `PAYMENT-REQUIRED` header: the x402 v2 challenge (base64 JSON) whose
  `accepts[]` lists every chain the tool settles on, and
- a `WWW-Authenticate: Payment` header: the MPP challenge.

Pay one of them and retry: x402 clients send `PAYMENT-SIGNATURE`, MPP clients
send `Authorization: Payment`. On x402 a failed call is not charged: payment settles
only after the tool returns a successful answer. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

With the JavaScript SDK (`agent402-client`), a wallet and a standard x402 client.
Install the five packages the snippet imports:

```bash
npm install agent402-client @x402/fetch @x402/core @x402/evm viem
```

```js
import { Agent402 } from "agent402-client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY || process.env.EVM_PRIVATE_KEY) });
// x402Client lets the SDK hold the signed amount to the cap; with a cap set and no x402Client it refuses to pay.
const a = new Agent402({ fetch: wrapFetchWithPayment(fetch, client), x402Client: client, maxPerCallUsd: 0.05 });

const article = await a.call("extract", { url: "https://example.com/article" });
```

A wallet with no USDC stops at the payment with an HTTP 402 that says the
wallet holds less of the asset than the call costs: fund it, or pay on another
network the 402 lists.

**Budget guardrail:** without a pre-approved spend budget, confirm with the
user before paid calls above a few cents.

## Free tier: proof-of-work (no wallet needed)

```bash
curl "https://agent402.tools/api/pow/challenge?slug=hash"
```

The answer gives a `challenge`, a `difficulty` in leading zero bits and a
`token`. Find a nonce such that `sha256("<challenge>:" + nonce)` has that many
leading zero bits (a fraction of a second of CPU), then resend the original
request with `X-Pow-Solution: <token>:<nonce>` instead of a payment. The full
spec and the list of eligible tools are at `GET /api/pow`.

## Model gateway

OpenAI-compatible chat, embeddings, images and speech, plus the Anthropic
Messages wire, on the same payment rails:

- Chat tiers: `POST /v1/nano/chat/completions`, `/v1/auto/...`,
  `/v1/chat/completions`, `/v1/pro/...`, `/v1/premium/...`, each a flat price
  per call.
- Metered: `POST /v1/metered/chat/completions` (and `/v1/metered/messages`)
  quotes a price from the request body in the 402; an upto payment settles
  actual usage plus the per-request fixed part the quote carries, under that quote.
- `POST /v1/embeddings`, `POST /v1/images/generations`, `POST /v1/audio/speech`.

`GET /v1/models` lists the models each tier serves; `GET /api/pricing` lists
each tier's current price.

## One-shot dispatch: `POST /api/route/execute`

Paid from a wallet only: these routes can buy from an outside seller, so a
credits key does not pay them. With a credits key, use the free
`GET /api/route?q=<task>` to pick the tool, then call that tool yourself.

Pay one flat fee, describe the task (or name the slug), and the router
resolves the best match and runs it in the same request. Five tiers cover
increasingly expensive underlying tools: `/api/route/execute`,
`/api/route/execute-plus`, `/api/route/execute-mid`, `/api/route/execute-max` and
`/api/route/execute-pro`. `GET /api/route?q=<task>` (free) shows which tool
matches and which tier it needs.

```bash
curl -i -X POST https://agent402.tools/api/route/execute \
  -H 'content-type: application/json' \
  -d '{"slug":"hash","params":{"text":"agent402","algo":"sha256"}}'
# HTTP/2 402 Payment Required - pay it like any other route, then retry
```

The answer carries a `receipt` (tool, route, what was paid) and the tool's
`result`. A tool priced above the tier's ceiling answers a 409 naming its
direct route, so the agent can call it there at list price or retry on a
higher tier.

## Nothing matches: `POST /api/wish`

If `/api/find` has no strong match, `POST /api/wish` with
`{ "need": "<what the agent needs>", "context": "<optional>" }` records the gap
(free, rate-limited). On the MCP connector the same thing is `demand.request`.

## Reference

- `GET /health`: liveness
- `GET /api/pricing`: the full priced catalog in one call
- `GET /.well-known/x402`: machine-readable service manifest
- `GET /api/reliability`: uptime and error rates
- MCP: `https://agent402.tools/mcp`, or `npx -y agent402-mcp@0.25.3`
- Docs: https://agent402.tools/docs · Source: https://github.com/MikeyPetrillo/Agent402

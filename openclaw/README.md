# agent402-model-provider

Part of [Agent402](https://agent402.tools), open source and self-hostable. Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402, across x402 and MPP, with signed receipts on successful direct calls. 500+ ready tools on the same rails.

Agent402 as a model provider for use with [OpenClaw](https://openclaw.ai): explicit models
**priced per request** from the body by default (metered), and the auto-routed
tier at a **flat per-call price**, paid in **USDC over x402** from a wallet or with a
prepaid credits key (agent402.tools/credits says whether packs are on sale). The
same key and gateway reach Agent402's 500+ pay-per-call tools; credits pay
Agent402's own services, so the routes that buy from an outside seller
(the route-execute tiers, `seller-payability`, `decide-execute` and the flight routes) need a wallet.

Works with OpenClaw. Agent402 is not affiliated with or endorsed by the OpenClaw project.

Formerly `agent402-openclaw`: the same plugin, provider id and CLI commands under a new name. Install `agent402-model-provider` and run `npx agent402-model-provider` where you ran `npx agent402-openclaw`.

Guide: https://agent402.tools/guides/openclaw-model-provider

## Install

```bash
openclaw plugins install npm:agent402-model-provider
npm i @x402/fetch @x402/evm viem                 # wallet payment (optional peers; skip with a credits key)
npx agent402-model-provider setup --write        # no key? with the wallet packages present it generates a wallet and prints the address to fund
openclaw gateway restart
```

Requires Node.js 22 or later.

The wallet packages are optional peers, so nothing installs them for you:
without them `setup` generates no wallet and prints what to install.
With them, no credits key and no `AGENT402_WALLET_KEY`, `setup` generates an EVM
wallet into `~/.openclaw/agent402/wallet.key` (0600, the only copy, never
printed) and prints its address: send it USDC on Base and every call is paid
from it over x402. `agent402-model-provider wallet` shows the address and balance;
`--no-wallet` skips the generation. Holding a credits key? Run
`AGENT402_CREDITS_KEY=a402_... npx agent402-model-provider setup --write` (key by env,
or `--credits-key -` on stdin).

(`openclaw plugins install` copies the plugin into `~/.openclaw/extensions` and
does not link its CLI, hence `npx`.) `setup` stores a credits key under
`~/.openclaw/agent402/credits.key` (0600) and prints the `openclaw.json` block;
add `--write` to merge it in. The primary model it writes is the cheapest
metered model that can hold OpenClaw's own prompt: OpenClaw sends tens of thousands of
characters of system prompt and tool schemas before your first word, and the
routed `auto` tier caps input at 16k, so `auto` stays listed for short one-off
prompts but is never made primary (OpenClaw would refuse every turn as a
context overflow). The plugin starts a loopback proxy (`127.0.0.1:8412`) that
pays Agent402 and forwards; OpenClaw only ever sees a local OpenAI-compatible URL.

Each release is published to npm and ClawHub. The `npm:` prefix installs the
npm package on every OpenClaw host. On ClawHub the plugin is listed under its
publisher scope as `@mikeypetrillo/agent402-model-provider`
(https://clawhub.ai/mikeypetrillo/plugins/agent402):
`openclaw plugins install clawhub:@mikeypetrillo/agent402-model-provider` takes
the ClawHub listing on any OpenClaw host and shows its security audit first, and
OpenClaw 2026.11.5 and later also take
`openclaw plugins install @mikeypetrillo/agent402-model-provider`. The unscoped
name without a prefix is not a ClawHub install.

OpenClaw 2026.10.1 and later reserve the verified-source badge for plugins in
OpenClaw's own official inventory, so `openclaw plugins doctor` and `plugins
inspect` list agent402 with "OpenClaw can't verify where this plugin came from
... reason=provenance-invalid" whichever way it was installed (npm, ClawHub or a
local archive). That notice is OpenClaw's verdict on every community plugin. The
plugin loads, the gateway starts its proxy and turns are served as before: it
registers a model provider and a service, and uses no feature OpenClaw keeps for
trusted plugins.

Tested in CI against real OpenClaw installs (the newest proven release and the
one before it, plus a daily run against the newest published one): plugin
install from a packed archive, the npm registry and ClawHub, doctor, setup, model
listing, gateway boot and one agent turn (`test-real-install.js`).

No OpenClaw? `agent402-model-provider proxy` runs the proxy alone; point any OpenAI
client at `http://127.0.0.1:8412/v1`. An explicit model rides the metered route
by default (each request quoted from its body, and settlement never exceeds the
quote); model `auto` takes the flat routed tier.

## Coding agents

A coding agent that takes a custom model base URL uses the proxy as its model
provider (0.9.0). The proxy serves three wires on one loopback port: OpenAI
chat completions (`POST /v1/chat/completions`), OpenAI Responses
(`POST /v1/responses`) and Anthropic Messages (`POST /v1/messages`, forwarded
to the gateway's metered Messages route). The model id `default` names the
gateway's own default metered model (any id from the proxy's `/v1/models`
works in its place). On the Responses wire, function tools are served, and
since 0.9.2 custom (freeform) tools are too: a custom tool's call comes back as
a `custom_tool_call` carrying its raw input, streamed or not. Since 0.9.2 any
other tool type (hosted web search, file search, computer use, MCP, code
interpreter, image generation, local shell) is answered `400` with the type
named, before any payment.

```bash
mkdir -p ~/agent402 && cd ~/agent402
npm i agent402-model-provider @x402/fetch @x402/evm viem
npx agent402-model-provider start
```

On first run `start` generates a new spending key on this machine and stores it
with file mode 0600 in your config directory (`~/.config/agent402/wallet.key`;
`%APPDATA%\agent402` on Windows; `AGENT402_HOME` moves it), then prints the
wallet's address: send it a small USDC balance on Base. It never asks for an
existing key (a wallet `setup` made, or `AGENT402_WALLET_KEY`, is used when one
is present). It then states the spending caps and prints both base URLs.

Setup pages, with each agent's documented config keys:
[Claude Code](https://agent402.tools/integrations/claude-code),
[Codex CLI](https://agent402.tools/integrations/codex-cli),
[Aider](https://agent402.tools/integrations/aider),
[OpenCode](https://agent402.tools/integrations/opencode). Claude Code, for example:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8412
export ANTHROPIC_AUTH_TOKEN=agent402-local   # only has to be set; the proxy reads none and forwards none
claude
```

**Spending caps.** Every payment is held to a per-call cap (default $5) and,
under `start`, a daily cap (default $10 per UTC day), both checked on the
amount the wallet signs before the payment leaves the machine. Set them with
`--max-per-call` and `--daily-limit` (or `AGENT402_MAX_PER_CALL_USD`,
`AGENT402_DAILY_LIMIT_USD`, or `maxPerCallUsd` and `dailyLimitUsd` in the
plugin config); `0` or `off` removes one, and a flag that does not parse stops
`start` before anything runs. A call over a cap is answered with a 402 whose
`code` is `spending_cap`, and nothing is paid. The day's total is kept in
`model-provider-spend.json` beside the wallet (0600), read and raised under a
lock so the plugin and `start` share one total, and counts every payment signed, so it
reads at or above what settles (an `upto` payment counts its ceiling). The
plugin and `proxy` apply a daily cap only when one is set.

**Library use.** `startProxy({ payFetch })` takes the `x402Client` the payment
fetch wraps (`resolvePayFetch` attaches it as `payFetch.x402Client`), and the
caps are enforced on what that client signs. With a cap set (the $5 per-call
default included) and no client handed over, paid calls are refused with a 402
whose `code` is `x402_client_required` before any payment, since nothing could
read what the fetch signs; pass `{ x402Client }` or set both caps to `"off"`.

## Pay from a wallet instead

```bash
npm i @x402/fetch @x402/evm viem
npx agent402-model-provider setup    # makes a wallet key file (0600) and prints the address to fund with USDC on Base
export AGENT402_MAX_PER_CALL_USD=5   # per-call ceiling checked before signing (default 5; 0 or off turns it off)
```

A wallet you already hold pays the same way: `read -rs AGENT402_WALLET_KEY && export AGENT402_WALLET_KEY`
takes its key at a hidden prompt, so it is not kept in shell history.

With no credits key present the proxy signs an x402 payment per call from that
wallet. The key never leaves the machine. A $5 per-call ceiling protects the
wallet by default (it covers every fixed price in the catalog). The ceiling is
checked on the payment
option that is signed, priced from the known decimals of its asset (USDC or
USDG on a known network) and from the amount field that option's x402 version
signs; an option in any other asset is not signed while a ceiling is set. Once
the payment is built, the amount it actually signs is read back and checked
against the same price and ceiling before it is sent.

A signed payment also has a validity ceiling of 24 hours: a payment option
that asks to stay redeemable for longer (its `maxTimeoutSeconds`) is not
signed, and a built payment whose expiry (`validBefore` or the Permit2
`deadline`) lies more than 24 hours out is refused before it is sent. Any
refusal happens before the payment leaves the machine, and the call's error
names the reason.

`maxPerCallUsd` (or `AGENT402_MAX_PER_CALL_USD`) set to `0` or `"off"` turns
the ceiling off. A value that is not a USD amount (text, a negative number, an
empty string) keeps the $5 default and the proxy names the setting on stderr.
`allowUncappedPayments` is still accepted from earlier configurations and
changes nothing. A call the ceiling refuses names the price, the ceiling and
`maxPerCallUsd` / `AGENT402_MAX_PER_CALL_USD`.

Two ways the wallet can pay a metered call:

- **exact** (default): the 402 quotes the call from its body (input + your
  `max_tokens`) and the wallet pays that quote.
- **upto, actual usage plus the per-request fixed part the quote carries**: run `agent402-model-provider permit2-approve` once (one USDC
  approval transaction on Base; the wallet needs a little ETH for gas). From
  then on the proxy authorizes the quote as a CEILING and the gateway settles
  what the call actually used, so a short answer costs a fraction of the
  quote. `agent402-model-provider doctor` says which mode the wallet is in.

Credits-key buyers already pay actual usage on metered calls.

## Models and pricing

`auto` (routed per prompt, flat $0.01/call) plus every id from
`GET https://agent402.tools/v1/models`. Explicit models are **metered by default**:
the proxy sends them to the gateway's metered route, where each request is quoted
from its body (input plus your `max_tokens`, from $0.001, capped at $2 per
call), so a short call costs a fraction
of a cent and a long one pays for what it asks. `--flat` (or
`AGENT402_PRICING=flat`) keeps every model on its flat per-call tier instead.
Either way OpenClaw's per-token cost fields stay zero; the price is per call. A model sent to another flat
tier's route is priced at its home tier: the 402 quotes that tier's price, and the paid call is served under
that tier's caps (the answer says so in `agent402_tier`). The router, grounded and stealth tiers still answer a
400 naming the right route; nothing is charged on x402. A client-supplied `Idempotency-Key`
is passed through: on a credits key, a retry with the same key replays the paid
answer; on a wallet, each forwarded call signs a fresh payment, which the server
treats as a new purchase. Without a key, each call is its own payment.

The proxy answers native clients on loopback only: requests carrying a browser
`Origin` header or a non-loopback `Host` are refused, so a web page cannot spend
the key.

The credits key stays out of what the proxy prints: an upstream or network
error is logged and answered (the 502 body) with the key cut out as
`[redacted]`, and `agent402-model-provider doctor` reports the key as `present` or
`none`, never any part of it.

## Commands

- `agent402-model-provider setup [--credits-key K | --credits-key - (stdin) | AGENT402_CREDITS_KEY env] [--no-wallet] [--write] [--port N] [--flat]`
- `agent402-model-provider start [--port N] [--max-per-call USD] [--daily-limit USD] [--no-wallet] [--flat]` (first run generates the spending wallet; `--port 0` takes an ephemeral port)
- `agent402-model-provider proxy [--port N] [--upstream URL] [--max-per-call USD] [--daily-limit USD]`
- `agent402-model-provider doctor`
- `agent402-model-provider wallet [--rpc URL]` (address + USDC balance of the wallet the proxy pays from)
- `agent402-model-provider permit2-approve [--rpc URL]` (one-time USDC approval so the wallet pays actual usage plus the per-request fixed part the quote carries over upto)

## What else the same key buys

The key or wallet that pays for chat also pays for the rest of the gateway and
the catalog, with one 402 shape and one receipt shape: OpenAI Responses and
Anthropic Messages wires, embeddings, rerank, images, video, speech,
transcription, grounded answers with citations, 500+ tools over
MCP or HTTP, wallet-keyed memory, finished reports (dossiers, insider flow, 13F,
domain audits, token risk, deep research) and monitors, plus routing that buys
from external sellers and resells the result.

Why pay here, with every claim linked to its proof: https://agent402.tools/docs#why.
Usage is priced under a ceiling quoted before you pay, a failed call is not
charged and the receipt proves it, a keyed retry on a credits key is not
debited twice, and uptime and transactions are published from outside
production.

Zero dependencies. MIT. Maintained by Havok Holdings LLC.

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

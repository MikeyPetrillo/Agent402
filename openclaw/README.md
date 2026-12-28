# agent402-model-provider

Part of [Agent402](https://agent402.tools), open source and self-hostable. Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402, across x402 and MPP, with signed receipts on successful direct calls. 500+ ready tools on the same rails.

Agent402 as a model provider for use with [OpenClaw](https://openclaw.ai): explicit models
**priced per request** from the body by default (metered), and the auto-routed
tier at a **flat per-call price**, paid with a prepaid credits key bought by card (agent402.tools/credits says whether
packs are on sale) or in **USDC over x402** from a wallet. The
same key and gateway reach Agent402's 500+ pay-per-call tools; credits pay
Agent402's own services, so the routes that buy from an outside seller
(the route-execute tiers, `seller-payability`, `decide-execute` and the flight routes) need a wallet.

Works with OpenClaw. Agent402 is not affiliated with or endorsed by the OpenClaw project.

Formerly `agent402-openclaw`: the same plugin, provider id and CLI commands under a new name. Install `agent402-model-provider` and run `npx agent402-model-provider` where you ran `npx agent402-openclaw`.

Guide: https://agent402.tools/guides/openclaw-model-provider

## Install

```bash
openclaw plugins install npm:agent402-model-provider
AGENT402_CREDITS_KEY=a402_... npx agent402-model-provider setup --write   # pay by card: a key from https://agent402.tools/credits
openclaw gateway restart
```

No key? Run `npx agent402-model-provider setup --write` on its own: it makes a
wallet on this computer and prints the address to send USDC to on Base.
Everything a wallet needs is installed with the plugin.

Requires Node.js 22 or later.

**Installing with no terminal (an agent, a script, CI).** OpenClaw asks two
questions during the install. With no terminal to answer them it stops at each
one: first it stops the install and asks for `--force`, then it reports that
the plugin `requires capability consent` and asks for `--accept-capabilities`. Each question has a flag, and passing the
flag is giving that answer yourself:

```bash
openclaw plugins install npm:agent402-model-provider --force --accept-capabilities
```

- `--force` confirms a source outside ClawHub: it tells OpenClaw you trust this
  npm package and its publisher without ClawHub's review. It also overwrites a
  copy of the plugin that is already installed.
- `--accept-capabilities` accepts what the plugin declares it does. This plugin
  declares one capability, text inference as the model provider `agent402`:
  OpenClaw hands it model requests, and it pays Agent402 for each one and
  forwards it. `openclaw plugins inspect agent402` lists the declared
  capabilities.

The flags are consent, so read what each one grants before passing it. An agent
running the install for someone asks that person first; in a terminal, the
first form asks the same two questions.

### The Agent402 skill for OpenClaw

The plugin is the model provider. The skill is separate: one file,
[`skills/openclaw/agent402/SKILL.md`](https://github.com/MikeyPetrillo/Agent402/blob/main/skills/openclaw/agent402/SKILL.md),
that tells an OpenClaw agent when an Agent402 tool fits a task and how to call
and pay for it. From a checkout of the repository:

```bash
git clone https://github.com/MikeyPetrillo/Agent402
openclaw skills install ./Agent402/skills/openclaw/agent402 --global
```

`--global` installs into the shared skills folder
(`~/.openclaw/skills/agent402/SKILL.md`); copying the file there by hand does
the same. `openclaw skills list` then shows `agent402`.

With no credits key and no `AGENT402_WALLET_KEY`, `setup` generates an EVM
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
the ClawHub listing on any OpenClaw host and shows its security audit first.
The unscoped name without a prefix is not a ClawHub install.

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
npm i agent402-model-provider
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
`AGENT402_DAILY_LIMIT_USD`, or the names below, or `maxPerCallUsd` and `dailyLimitUsd` in the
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

The two caps hold what a wallet pays. A credits key's own limits are set on its balance page,
https://agent402.tools/credits/account. A cap set under this package's own name keeps its meaning:
`AGENT402_DAILY_LIMIT_USD=0` is off, and `AGENT402_MAX_USD_PER_DAY=0` lets the wallet pay nothing.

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
answer; on a wallet, a retry with the same key and body within ten minutes gets the
first answer and its freshly signed payment is not taken (a streamed answer is not
kept: its retry is refused as already charged, and a new key buys it again). Without a key, each call is its own payment.

An answer that is not a stream is read whole before any of it is passed on. When
the connection to the gateway breaks first, the proxy sends the same request once
more with the same payment. If that fails too, or your client hung up while
waiting, the same request sent again within ten minutes gets the answer that was
paid for, not a second charge; the error says so and until when. A stream that is
cut on the way ends as a broken connection, never as a finished answer.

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

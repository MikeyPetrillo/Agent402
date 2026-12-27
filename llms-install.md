# Agent402 - install instructions for AI agents

This file tells an AI coding agent how to install the Agent402 MCP server
into the client the user is running, with no API keys and no signup. The
hosted instance (`https://agent402.tools`) is free for the pure-CPU tools
(it pays a tiny proof-of-work for you); paid tools are paid by card through a
prepaid credits key (`AGENT402_CREDITS_KEY`, bought at
`https://agent402.tools/credits`, no wallet), or cost a few cents in USDC on
Base via the [x402 protocol](https://x402.org) or MPP (Machine Payments
Protocol) from a wallet.

If the user has not stated a client, ask. Otherwise pick the matching
section below and apply the config.

## One command (Claude Code, Codex, Grok Build, OpenCode)

```bash
npx -y agent402-mcp@0.24.0 init --yes
```

It adds the server to every one of those clients it finds, backs up any file
it edits, leaves an `agent402` entry already there as it is, and makes one
free proof-of-work call to prove the setup. It makes no wallet unless
`--wallet` is passed. `--clients=codex` (or any of `claude-code`, `codex`,
`cursor`, `opencode`) picks the clients.

## Paying for paid tools

Ask the user which they want; neither is needed for the free tools.

- **By card (no wallet).** The user buys a prepaid credits key in a browser
  at `https://agent402.tools/credits` (the page says whether packs are on
  sale). An agent cannot buy one itself: ask the user for the key, then set it
  as `AGENT402_CREDITS_KEY` in the server's `env` block in the client config
  below. It pays for most paid tools, the ones on Agent402's own services.
- **From a wallet.** `npx -y agent402-mcp@0.24.0 setup` asks for a wallet key
  at a hidden prompt and stores it in the OS keychain. Use a new wallet holding
  only a few dollars of USDC, never the user's main wallet.

## Claude Code (CLI)

Run once in the user's project directory:

```bash
claude mcp add agent402 -- npx -y agent402-mcp@0.24.0
```

To use the hosted server instead of the npm package:

```bash
claude mcp add --transport http -s user agent402 https://agent402.tools/mcp
```

## Claude Desktop

Edit `claude_desktop_config.json` (Settings → Developer → Edit Config) and
add to `mcpServers`:

```json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@0.24.0"]
    }
  }
}
```

For the hosted connector instead: claude.ai → Customize → Connectors → Add →
Add custom connector → `https://agent402.tools/mcp`.

## Cline (VS Code extension)

Open the Cline MCP Servers panel and add:

```json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@0.24.0"],
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

## Grok Build (formerly Cursor)

Settings → MCP → Add new MCP server (it reads `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@0.24.0"]
    }
  }
}
```

## Codex

Run once:

```bash
codex mcp add agent402 -- npx -y agent402-mcp@0.24.0
```

Or add to `~/.codex/config.toml`:

```toml
[mcp_servers.agent402]
command = "npx"
args = ["-y", "agent402-mcp@0.24.0"]
```

For the hosted server instead: `codex mcp add agent402 --url https://agent402.tools/mcp`.

## OpenCode

Add to `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "agent402": {
      "type": "local",
      "command": ["npx", "-y", "agent402-mcp@0.24.0"],
      "enabled": true
    }
  }
}
```

For the hosted server instead, use `{ "type": "remote", "url": "https://agent402.tools/mcp", "enabled": true }` as the entry.

## VS Code (built-in MCP support)

Add to `.vscode/mcp.json` in the workspace, or to the user-level `mcp.json`:

```json
{
  "servers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@0.24.0"]
    }
  }
}
```

## What you get

A small set of dotted MCP tools that cover all 500+ underlying Agent402
tools (the older snake_case names such as `search_tools` / `call_tool` still
work as call aliases). The list below is the npm package's own `tools/list`;
a first-class tool is listed only while the server's catalog lists its slug.

<!-- package-tools:start (written by scripts/mcp-what-you-get.js from the package's own tools/list; edit the package, then run it with --write) -->
With no wallet and no key, the package lists 18 tools:

- First-class catalog tools, callable directly (the catalog slug each runs is in brackets): `pdf.markdown` (pdf-to-markdown), `macro.series` (us-macro-series), `weather.current` (weather-current), `browser.render` (render), `audio.transcribe` (transcribe), `memory.read` (memory-read), `memory.write` (memory-write), `decide.plan` (decide), `decide.execute` (decide-execute).
- `catalog.search`: Search the Agent402 tool catalog.
- `catalog.find`: Resolve a task to the one best Agent402 tool.
- `catalog.call`: Run an Agent402 tool.
- `payment.info`: Payment and wallet setup.
- `server.describe`: About this Agent402 connector.
- `demand.request`: Request a tool Agent402 does not have.
- `decide.feedback`: Report how a decide plan step went.
- `pay.fetch`: Pay an x402 or MPP seller from this computer's wallet.
- `pay.receipts`: Payments made to outside sellers.

With a wallet key (`AGENT_KEY` or `SOLANA_AGENT_KEY`) it lists 20, adding:

- `sellers.list`: List top x402 sellers.
- `router.execute`: Route and execute an external x402 tool.

A credits key (`AGENT402_CREDITS_KEY`) pays for calls and adds no tool to the list; `sellers.list` and `router.execute` stay unlisted without a wallet key unless `AGENT402_SHOW_ROUTER=1` is set (a call to either still runs).
`decide.plan`, `decide.execute`, `decide.feedback` are listed only while the server's catalog lists the Decide service.
<!-- package-tools:end -->

How the package's tools behave:

- `catalog.search(query)` is a lexical search across the catalog. Task-shaped
  queries also return matching multi-tool skill packs, which the server
  publishes as MCP prompts (`prompts/list` / `prompts/get`).
  `catalog.find(task)` resolves a task description to the one best tool.
- `catalog.call(slug, params)` runs any catalog tool. The package pays for
  it with an x402 payment signed by the wallet key, with the prepaid credits
  key, or with proof-of-work on the free tier. It does not pay catalog tools
  over MPP.
- `pay.fetch(url)` pays a seller outside the catalog from the wallet on this
  computer: x402, or an MPP Tempo charge or session. It needs a wallet key;
  `pay.receipts` reads the local log of those payments.
- `router.execute(task, params, maxUsd)` reaches a tool outside this
  catalog: Agent402 picks a proven external x402 seller, buys the result
  for its own account and resells it to you, marked `untrustedContent`.
  Needs a funded wallet. A flat price by rung, one rung per band of
  underlying price (`route-execute`, `-plus`, `-max`, `-pro`);
  `GET /api/pricing` lists each rung's price and ceiling.
- `demand.request` and `decide.feedback` are free: no payment and no
  proof-of-work.

Pure-CPU tools (150+ of them - hashing, encoding, parsing, regex, date
math, validators, converters, geo math) are free via proof-of-work and
need no wallet; `GET /api/pow` lists them. Paid tools (browser rendering,
web search, PDF tooling, live data, crypto reads) start at $0.001 per call
from a prepaid card credits key, in USDC over x402 on Base or any other chain the 402 lists (Solana, Polygon,
Arbitrum One, Monad, Celo, Arc, Ink, Stellar, Algorand,
USDG on Robinhood Chain and USD1 on BNB Chain), or over MPP.
Those are the ways the service takes payment. The npm package signs x402 on
the EVM chains and Solana and sends the credits key; it does not sign on
Stellar or Algorand, and it pays over MPP only through `pay.fetch`. A call
it cannot pay is refused before anything is signed, with what it can pay
instead; the table in the package README lists every case.
Multi-tool skill packs cost the sum of the tools they run, less a bundle
discount. The finished report products under `/v1` (deep research, company
dossier, 13F fund report, domain audit, FDA recall, insider flow, SEC
filings, token risk) are the same reports people buy by
card at `https://agent402.tools/reports`; the card price includes payment
processing, so an agent paying per call pays less for the same report.
`https://agent402.tools/api/pricing` has every current price.

## Changing the pinned version

After changing the pinned version, run this once in a terminal before
restarting the app, so its first start is not a download that can run past
the app's start-up limit:

```bash
npx -y agent402-mcp@0.24.0 --version
```

Or install it once and use `agent402-mcp` as the command:

```bash
npm i -g agent402-mcp@0.24.0
```

## Verifying it works

After install, ask the agent to run a free tool - e.g. "use agent402 to
hash the string `hello world` with sha256". A successful response means
the MCP wiring + free tier are working.

## Self-hosting

Clone and run in free mode (no payments, no wallet):

```bash
git clone https://github.com/MikeyPetrillo/Agent402 && cd Agent402
npm install
FREE_MODE=true npm start          # → http://localhost:3000  (HTTP API + /mcp)
```

Point the MCP client at `http://localhost:3000/mcp` instead of the npm
package.

# Agent402 - install instructions for AI agents

This file tells an AI coding agent how to install the Agent402 MCP server
into the client the user is running, with no API keys and no signup. The
hosted instance (`https://agent402.tools`) is free for the pure-CPU tools
(it pays a tiny proof-of-work for you); paid tools cost a few cents in USDC
on Base via the [x402 protocol](https://x402.org) or MPP (Machine Payments
Protocol), or by card through a prepaid credits key (`AGENT402_CREDITS_KEY`,
bought at `https://agent402.tools/credits`) for users without a wallet.

If the user has not stated a client, ask. Otherwise pick the matching
section below and apply the config.

## One command (Claude Code, Codex, Grok Build, OpenCode)

```bash
npx -y agent402-mcp@0.23.10 init --yes
```

It adds the server to every one of those clients it finds, backs up any file
it edits, leaves an `agent402` entry already there as it is, and makes one
free proof-of-work call to prove the setup. It makes no wallet unless
`--wallet` is passed. `--clients=codex` (or any of `claude-code`, `codex`,
`cursor`, `opencode`) picks the clients.

## Claude Code (CLI)

Run once in the user's project directory:

```bash
claude mcp add agent402 -- npx -y agent402-mcp@0.23.10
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
      "args": ["-y", "agent402-mcp@0.23.10"]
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
      "args": ["-y", "agent402-mcp@0.23.10"],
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
      "args": ["-y", "agent402-mcp@0.23.10"]
    }
  }
}
```

## Codex

Run once:

```bash
codex mcp add agent402 -- npx -y agent402-mcp@0.23.10
```

Or add to `~/.codex/config.toml`:

```toml
[mcp_servers.agent402]
command = "npx"
args = ["-y", "agent402-mcp@0.23.10"]
```

For the hosted server instead: `codex mcp add agent402 --url https://agent402.tools/mcp`.

## OpenCode

Add to `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "agent402": {
      "type": "local",
      "command": ["npx", "-y", "agent402-mcp@0.23.10"],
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
      "args": ["-y", "agent402-mcp@0.23.10"]
    }
  }
}
```

## What you get

A small set of dotted MCP tools that cover all 500+ underlying Agent402
tools (the older snake_case names such as `search_tools` / `call_tool` still
work as call aliases):

- Flagships, callable directly: `pdf.markdown`, `macro.series`,
  `weather.current`, `browser.render`, `audio.transcribe`, `memory.read`,
  `memory.write`.
- `catalog.search(query)` - lexical search across the catalog. Task-shaped
  queries also return matching multi-tool skill packs, which the server
  publishes as MCP prompts (`prompts/list` / `prompts/get`).
- `catalog.find(task)` - resolve a task description to the one best tool.
- `catalog.call(slug, params)` - invoke any tool; the server handles
  proof-of-work (free tier), x402 / MPP payment, or the prepaid credits key
  under the hood.
- `payment.info` - which mode the server is in (proof-of-work, wallet, or
  credits), the spend caps in force, what has been spent, and what a wallet
  unlocks.
- `server.describe` - what this connector is and how to use it.
- `sellers.list` - the live x402 seller leaderboard by settled USDC.
  Free to call, no payment and no proof-of-work.
- `router.execute(task, params, maxUsd)` - reach a tool OUTSIDE this
  catalog: Agent402 picks a proven external x402 seller, buys the result
  for its own account and resells it to you, marked `untrustedContent`.
  Needs a funded wallet. A flat price by rung, one rung per band of
  underlying price (`route-execute`, `-plus`, `-max`, `-pro`);
  `GET /api/pricing` lists each rung's price and ceiling.

Pure-CPU tools (150+ of them - hashing, encoding, parsing, regex, date
math, validators, converters, geo math) are free via proof-of-work and
need no wallet; `GET /api/pow` lists them. Paid tools (browser rendering,
web search, PDF tooling, live data, crypto reads) start at $0.001 per call
in USDC over x402 on Base or any other chain the 402 lists (Solana, Polygon,
Arbitrum One, Monad, Celo, Arc, Ink, Stellar, Algorand,
and USDG on Robinhood Chain), over MPP, or from a prepaid card credits key.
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
npx -y agent402-mcp@0.23.10 --version
```

Or install it once and use `agent402-mcp` as the command:

```bash
npm i -g agent402-mcp@0.23.10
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

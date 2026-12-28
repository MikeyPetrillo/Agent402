# Agent402 plugin for Claude Code

The Agent402 plugin connects Claude Code to Agent402, the payment and trust layer for agentic commerce, and the 500+ ready tools on its rails, each called one request at a time. It adds the MCP servers Claude needs to search the catalog and call any tool in it: PDFs and OCR, SEC filings, US macro series, weather, chain reads, conversions and utilities.

## What it does

- Adds the Agent402 MCP server at `https://agent402.tools/mcp`.
- Adds `agent402-pay`, the npm server that pays for paid tools by card credits or from a wallet once you set it up.
- Lets Claude find the right tool for a task with `catalog.find`, then call it.
- Adds the `agent402` skill (`skills/agent402/SKILL.md`): when the catalog fits a task, how a call goes, and where prices and spending caps are read.
- Shows each tool's price in its catalog entry, so you can see what a call costs before you make it.

## How you pay

- **Free, with proof-of-work.** Pure-compute tools (no outbound calls, keys or models) run free through a proof-of-work challenge, with no account and no wallet.
- **By card, with prepaid credits.** No wallet is needed: an `a402_...` credits key is sold by card at agent402.tools/credits while packs are on sale (the page says whether they are). It pays per successful call for most paid tools, the ones on Agent402's own services. The routes that buy from an outside seller (the route-execute tiers, `seller-payability`, `decide-execute`, the flight routes) need a wallet payment.
- **From a wallet, in USDC.** Paid tools settle over x402 or MPP on supported chains. On x402, a call the server answers with an error is not charged; settlement runs only after a successful answer. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

## Paying from Claude Code

The plugin adds two servers with the same tools:

- `agent402` is the hosted connector. It holds no wallet and reads no environment variable from your machine: Claude searches the catalog, reads prices and runs the free proof-of-work tools through it. It has nothing to pay with, so a paid tool answers with its price and how to pay.
- `agent402-pay` is the npm server (`agent402-mcp`), run on your machine. It pays, from a key kept on your computer. With no key set up it runs the free tools only.

**By card.** Get prepaid credits at agent402.tools/credits (the page says whether packs are on sale). Then do one of these.

- **You already have a key, or another agent uses it.** Put it in `AGENT402_CREDITS_KEY` in the environment Claude Code starts in; the npm server reads it there. The key stays as it is, and every agent that uses it keeps working.
- **You have no key at hand.** Sign in once from a terminal, with the npm server's own command:

```
npx -y agent402-mcp@0.25.0 login
```

It asks for your email and the six-digit code sent to you, then stores a credits key for your balance, so there is no key to copy and no wallet. It makes a new key: the key that balance had before stops working at once, in every agent that uses it, and `login` asks before doing that. With both, the npm server reads `AGENT402_CREDITS_KEY` first.

**From a wallet.** The npm server signs each payment under spending caps:

```
npx -y agent402-mcp@0.25.0 setup
```

`setup` asks for a wallet key at a hidden prompt and stores it in the OS keychain. Use a new wallet holding only a few dollars of USDC, never your main wallet.

After either one, restart Claude Code and ask for what you need; paid tools go through `agent402-pay`. Its `payment.info` reports the payment mode, the spending caps and what the session has spent. `AGENT402_MAX_PER_CALL` and `AGENT402_BUDGET`, set in the environment Claude Code starts in, change the npm server's caps.

`agent402-pay` needs Node.js 22 or later. Without it that server does not start, and the hosted connector works as before; `/mcp` in Claude Code shows both and can turn either off. If you added `agent402-pay` by hand for an earlier version of this plugin, you can remove it with `claude mcp remove agent402-pay`.

## Install

```
/plugin marketplace add MikeyPetrillo/Agent402
/plugin install agent402 --marketplace MikeyPetrillo/Agent402
```

## Find and call a tool

Ask Claude for what you need. It uses `catalog.find` with your task, then calls the best match. You can also ask it to search the catalog by name.

## Privacy

See the privacy policy at https://agent402.tools/privacy.

## License

AGPL-3.0-or-later. Published by Havok Holdings LLC.

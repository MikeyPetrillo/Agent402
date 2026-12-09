# Agent402 plugin for Claude Code

The Agent402 plugin connects Claude Code to Agent402, the payment and trust layer for agentic commerce, and the 500+ ready tools on its rails, each called one request at a time. It adds one MCP server, so Claude can search the catalog and call any tool in it: PDFs and OCR, SEC filings, US macro series, weather, chain reads, conversions and utilities.

## What it does

- Adds the Agent402 MCP server at `https://agent402.tools/mcp`.
- Lets Claude find the right tool for a task with `catalog.find`, then call it.
- Adds the `agent402` skill (`skills/agent402/SKILL.md`): when the catalog fits a task, how a call goes, and where prices and spending caps are read.
- Shows each tool's price in its catalog entry, so you can see what a call costs before you make it.

## How you pay

- **Free, with proof-of-work.** Pure-compute tools (no outbound calls, keys or models) run free through a proof-of-work challenge, with no account and no wallet.
- **Per call, in USDC.** Paid tools settle over x402 or MPP on supported chains. On x402, a call the server answers with an error is not charged; settlement runs only after a successful answer. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.
- **Prepaid credits key.** If you hold an `a402_...` credits key, set it as `AGENT402_CREDITS_KEY` to pay per successful call on Agent402's own services (agent402.tools/credits says whether packs are on sale). The routes that buy from an outside seller (the route-execute tiers, `seller-payability`, `decide-execute`, the flight routes) need a wallet payment.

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

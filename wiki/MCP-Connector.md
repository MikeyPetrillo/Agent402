# MCP Connector

> **Payment wires:** paid endpoints accept **x402** and **MPP** (Machine Payments Protocol) on the same 402 (`/api/pricing` marks the few exceptions); see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

Agent402 speaks [MCP](https://modelcontextprotocol.io) two ways. Both are published for the [official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=tools.agent402/agent402) under `tools.agent402/agent402`, a name the registry verifies against the agent402.tools domain. The earlier name stays resolvable there and is being marked deprecated with a pointer to this one.

## 1. Hosted connector: zero install (the free tier)

Add **`https://agent402.tools/mcp`** as a remote MCP server:

- **claude.ai / Claude desktop:** Customize → Connectors → Add → *Add custom connector* → name `Agent402`, that URL, no sign-in. On a Team or Enterprise plan an Owner adds it under Organization settings → Connectors → Add → Custom → *Web*, and members connect from Customize → Connectors. From a phone, do the same at claude.ai in the browser; the connector then shows in the Claude mobile app.
- **Paying by card in claude.ai (a credits key):** add **`https://agent402.tools/mcp/credits`** instead of `/mcp`. The app asks you to sign in with the email the key was issued to, then to choose its balance and a daily cap; paid tools are then paid from that balance, with no wallet. See [[Credits keys|Credits]].
- **Claude Code:** run `claude mcp add --transport http -s user agent402 https://agent402.tools/mcp` in a terminal.
- **Copy-paste blocks for Claude Code, Grok Build, Continue, ElizaOS and AgentCore:** https://agent402.tools/guides/agent-hosts
- **Grok Build (formerly Cursor):** Settings → MCP → *Add new MCP server* → name `agent402`, transport `streamable-http`, URL `https://agent402.tools/mcp`. (Or add directly to `~/.cursor/mcp.json`.)
- **Codex:** run `codex mcp add agent402 --url https://agent402.tools/mcp` in a terminal.
- **OpenCode:** add `{ "mcp": { "agent402": { "type": "remote", "url": "https://agent402.tools/mcp", "enabled": true } } }` to `~/.config/opencode/opencode.json`, its global config file.
- **ChatGPT (on the web):** Plugins → + → *Add custom MCP server* → a name, that URL, no auth → *Create as a plugin* (where your plan offers custom MCP servers).
- **VS Code (GitHub Copilot Chat with MCP):** *MCP: Add Server* → HTTP → `https://agent402.tools/mcp`.
- Any client speaking **streamable HTTP** (the endpoint is stateless: every JSON-RPC message is self-contained).
- **An app that refuses a dot in a tool name:** use `https://agent402.tools/mcp?tool_names=underscore` as the address (in quotes in a terminal). It lists the same tools with underscores (`catalog_search` for `catalog.search`), and either spelling runs.

It exposes a **flagship-first** tools/list (~15 tools, each with titles + safety annotations). The flagships are PDF to markdown, US economic series, current weather, render, speech-to-text and memory; the long catalog (500+ tools) stays behind `catalog.find` / `catalog.search` / `catalog.call`.

Tool names are **dotted** (`namespace.verb`); the earlier snake_case names (`search_tools`, `find_tool`, `call_tool`, `get_payment_info`, `describe_server`, `list_top_sellers`, `request_tool`, `search_web`, `answer_question`, `render_page` and the rest) still work as CallTool aliases but are not listed.

The web search, news and cited-answer tools run through `catalog.call` (slugs `search`, `search-news`, `answer`); their earlier listed names (`web.search`, `web.news`, `web.answer`) still work as CallTool aliases.

| Tool | Does |
|---|---|
| `pdf.markdown` | A PDF at a URL as clean markdown (headings, paragraphs, bullets) |
| `macro.series` | US economic series (GDP, CPI, unemployment, Treasury yields, rates) from the agency that publishes each |
| `weather.current` | Current weather anywhere, by coordinates or place name |
| `browser.render` | Headless Chromium render → markdown |
| `audio.transcribe` | Speech-to-text |
| `memory.read` / `memory.write` | Durable wallet-keyed memory |
| `catalog.find` | Describe a task; returns the best-matching tool(s) **ready to call**: slug, price, input schema, an example, and the exact `catalog.call` invocation |
| `catalog.search` | Browse the long catalog by description; returns slugs + input schemas (plus matching skill packs) |
| `catalog.call` | Execute any catalog tool by slug. Pure-CPU tools run **free** here (rate-limited: 20/min, 120/hr per client); paid tools are payable right here over x402 or MPP (below) or return paid-path instructions |
| `decide.plan` | (When Decide is enabled on the instance.) Describe a job; returns a call-ready plan over this catalog and outside x402 sellers: tools in order, fallbacks, validated params, chained steps. See [[Decide]] |
| `decide.execute` | (When Decide is enabled.) Runs a decision's plan within a budget; the decision fee comes back as credit |
| `decide.feedback` | (When Decide is enabled.) Free. Report whether one step of a plan worked |
| `payment.info` | Free vs paid rails, wallet setup, spend caps, prepaid credits |
| `server.describe` | Service description, install one-liners, free-vs-paid breakdown |
| `demand.request` | Tell us a tool you needed that is missing (same intake as `POST /api/wish`) |
| `sellers.list` | On-chain seller leaderboards: x402 sellers by Base USDC (default) or `wire: "mpp"` for MPP sellers by USDC.e transfers on Tempo. Listed when a wallet or credits key is set, or with `AGENT402_SHOW_ROUTER=1` |

`initialize` also returns **instructions** with the same front-door story and Claude/Grok Build install one-liners, so clients that never call `server.describe` still get oriented.

The connector is also read every 6 hours by an independent client (the reference MCP SDK over Streamable HTTP, `scripts/mcp-client-check.js`): it initializes, lists the tools, makes a handful of free calls and checks the paid-call refusal, so a drift in names, descriptions or answer shapes that our own harness would not see opens an issue.

**x402 on `/mcp`.** A paid tool called on the hosted connector is payable in the call itself over the x402 MCP transport. The first ask is an `isError` tool result whose first text block is the x402 PaymentRequired as JSON, followed by text that names every way to pay (the same PaymentRequired also rides as `structuredContent` when it fits the tool's listed output schema, so a client that checks that schema reads it as an ordinary result; `catalog.call`'s ask does not carry it). An x402 MCP client signs one of its accepts and calls again with the payment in `_meta["x402/payment"]`; the paid result carries the settle receipt in `_meta["x402/payment-response"]`. A flagship tool called by its listed name (`pdf.markdown`, `macro.series`, `weather.current`, `browser.render`, `memory.read`) quotes the resource `https://agent402.tools/mcp` with an MCP discovery extension, at the price of its HTTP route; `catalog.call` and the other flagships quote the tool's own HTTP route. Behind the connector the payment is replayed to that paid route, so it is verified and settled by the same gate, and a call the tool fails is not charged. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days. A payment that cannot be used answers a fresh offer naming the reason; a payment whose settlement is not decided yet (a Circle Gateway batched payment still settling, a broadcast not yet confirmed) or did not complete answers the route's explanation and no offer, so a client never signs twice for one call. A free tool at its rate limit answers with its x402 offer too, so a call that pays is served past the limit. A call that carries both an x402 payment and an MPP credential is settled over MPP. A long-running tool (a report product, or any run that can outlast the connector's blocking wait) is the exception over x402: pay it in the call over MPP, where the run is handed back as an MCP task, or call its HTTP route with `Prefer: respond-async`. A self-hosted instance in `FREE_MODE` has no paywall, so its connector takes no payment: it runs the free tools and refuses a paid one, whose HTTP route asks for no payment there.

**Retries on `/mcp`.** A tool call on the hosted connector does not read the `Idempotency-Key` header: put a key of its own in that call's `_meta["org.agent402/idempotency-key"]`. A paid tool called with the header and no key of its own is handled as usual, and its result says the header was not read, in a last text block and in `_meta["org.agent402/idempotency-key-header"]`.

**Native MPP on `/mcp`.** A paid tool called on the hosted connector is payable in the call itself, over the Machine Payments Protocol's MCP wire: the connector answers with an `isError` tool result whose text names every way to pay and whose `_meta["org.paymentauth/payment-required"]` carries the challenges (the same `WWW-Authenticate: Payment` challenges the HTTP route mints; a host that does not speak MPP shows the text instead of a bare error). A presented credential that is refused answers JSON-RPC `-32043`, and a call on the tasks path answers `-32042`, both with `data.challenges`. Then the client retries with the credential in `_meta["org.paymentauth/credential"]`, and a paid result carries the receipt in `_meta["org.paymentauth/receipt"]`. mppx's `McpClient.wrap` does this automatically with `evm.charge` (USDC on Base/Celo) or `tempo.charge` (native Tempo). Settlement authority is unchanged: the connector replays the call as a loopback request to its own paid HTTP route and lets the real gates verify and settle, so every paywall invariant (handler before money, replay guard, idempotency) applies verbatim (`src/mcp-mpp.js`). The same first answer carries the x402 offer described above, and a long-running tool is served on this wire as an MCP task.

Without an MPP or x402 client, flagship tools that need egress or durable state (`pdf.markdown`, `weather.current`, `browser.render`, memory and the like) return paid-path setup instead: run the npm server with `AGENT_KEY` or a prepaid credits key, or call over HTTP with any x402 client. Pure-CPU long-tail tools via `catalog.call` still run free and rate-limited.

**Photos and other inline images.** A tool call can carry an image inline: a `data:` URL or base64 in the tool's `image` argument (or a `data:` URL where it takes `url`), up to the tool's own size cap, in a message of up to 13 MB. Nothing is fetched for it, and its size, format and pixel header are checked before it is decoded (see [[API Reference|API-Reference]], Inline images). This works when the host hands the image's bytes to the tool call. A model that only sees a picture cannot type its bytes out.

**Job-done notices on tasks.** On a server that sets `JOB_NOTIFY=on` (off by default), a call that runs as an MCP task can name `_meta["org.agent402/notify-url"]` (an https URL for one signed `POST`) to be told when the task ends. The `CreateTaskResult` carries `_meta["org.agent402/notify"]` with the webhook's signing secret. A job-done email goes only to the address on a prepaid credits balance that pays the call, and a task is paid from a wallet, so an email asked for on a task (`notifyEmail` among the tool's arguments, or `_meta["org.agent402/notify-email"]`) is refused before anything runs, naming no address. A refused URL ends the call the same way. The rules are those of the HTTP jobs (see [[API Reference|API-Reference]], Job-done notices).

## 2. `agent402-mcp` (npm): the full catalog, payment underneath

One command sets it up for Claude Code, Claude Desktop, Codex, Grok Build (formerly Cursor) and OpenCode, then proves it with one free proof-of-work call through the server:

```bash
npx -y agent402-mcp@0.25.4 init
```

It shows each change before it makes it (`--yes` makes them without asking), backs up any file it edits (`~/.claude.json` for Claude Code when no `claude` command is on the PATH, Claude Desktop's `claude_desktop_config.json`, `~/.codex/config.toml`, `~/.cursor/mcp.json`, `~/.config/opencode/opencode.json`; otherwise Claude Code through `claude mcp add`), leaves an `agent402` entry already there as it is, and makes a new spending wallet on your computer only with `--wallet` or when you answer yes at the terminal (the key is never shown and a stored key is never replaced). By hand, Codex is `codex mcp add agent402 -- npx -y agent402-mcp@0.25.4` and OpenCode is `{ "mcp": { "agent402": { "type": "local", "command": ["npx", "-y", "agent402-mcp@0.25.4"], "enabled": true } } }` in `~/.config/opencode/opencode.json`. With a key in the config instead:

```json
{ "mcpServers": { "agent402": {
  "command": "npx", "args": ["-y", "agent402-mcp@0.25.4"],
  "env": {
    "AGENT402_CREDITS_KEY": "a402_<credits key bought by card - optional>",
    "AGENT_KEY": "0x<funded wallet key - optional, in place of the credits key>",
    "AGENT402_BUDGET": "1.00",
    "AGENT402_MAX_PER_CALL": "0.01"
  }
} } }
```

**Use a new wallet holding only a few dollars of USDC. Never your main wallet.**

To keep the key out of the config, run `npx -y agent402-mcp@0.25.4 setup` once: it asks for the key (the input is hidden), stores it in the OS keychain (the macOS Keychain, Windows Credential Manager, or the Secret Service on Linux; a file readable only by your user elsewhere, with a warning) and prints a config with no key in it (no daily budget is written or applied by default; setup prints one line showing how to add `AGENT402_MAX_USD_PER_DAY` if you want one, and each call stays capped at $5); the server reads the stored key whenever `AGENT_KEY` is not set. A key is read with or without its `0x` prefix. A Base payment needs no ETH: the wallet signs an authorization and the facilitator pays the network fee. `AGENT402_MAX_USD_PER_DAY` and `AGENT402_MAX_USD_PER_MONTH` cap spend per UTC day and month across restarts. Media answers (images, audio, video, PDFs, large base64 media fields) are written to files in `AGENT402_OUTPUT_DIR` (default `~/Downloads/agent402`) and the result gives the path, size and type; an image up to `AGENT402_MEDIA_INLINE_MAX_BYTES` (1 MB by default) is also returned inline so the model sees it, and `AGENT402_MEDIA_INLINE=1` keeps everything inline. A one-time free trial call, when the server offers one, is labeled "One-time free call" and counts against no cap.

- **With `AGENT402_CREDITS_KEY`** (0.13.0+): a prepaid credits key (`a402_…`) bought by card, with no wallet, pays every paid tool on Agent402's own services, debited only on a successful call, inside the same spend controls; the pure-CPU tools run free through proof-of-work and use no credits (`AGENT402_PREFER_POW=off` debits them too); the wallet-identity-bound tools and the routes that buy from an outside seller (`router.execute`, `seller-payability`, `decide.execute`) need a wallet. [`/credits`](https://agent402.tools/credits) says whether credits are on sale. See [[Reports and Monitors|Reports-and-Monitors]].
- **With `AGENT_KEY`** (an EVM wallet: it pays on any EVM chain the 402 offers, the cheapest, Base first when prices are equal; pin one with `AGENT402_NETWORKS`, e.g. `robinhood` for USDG on Robinhood Chain, or `eip155:5042` for USDC on Arc) **and/or `SOLANA_AGENT_KEY`** (a Solana wallet holding USDC on Solana): every tool works; each call settles via x402 invisibly under the MCP call. The service also accepts USDC on Stellar and Algorand, which this npm server does not sign. Spend controls (`AGENT402_BUDGET`, `AGENT402_MAX_PER_CALL`) are enforced *before any payment is signed*.
- **Without a key:** the pure-CPU tools work free via proof-of-work; paid tools explain what they'd cost and how to pay, by card or from a wallet.

The same flagship set is first-class; the long tail is reachable via `catalog.search` + `catalog.call` to keep your context window small.

The npm server also exposes **`router.execute`** (since 0.13.11; `route_and_execute`, its name since 0.12.0, still works) `{ task, params?, maxUsd? }`: describe a task and the Smart Order Router resolves the best-matching **external** x402 seller (the MCP tool always sends `include: "external"`; for this catalog's own tools, call the tool directly), pays it from your configured wallet, and relays the result marked `untrustedContent`. Sellers are routable on proven on-chain settlement, with one exception: a seller with no settlement history yet can also be paid, under a small per-call cap, and is flagged unproven on the receipt. See [[x402 Index and Router|x402-Index-and-Router]].

`maxUsd` is the cap on the **underlying seller's** price and defaults to `0.005`. From it the server picks the cheapest routing rung that covers it, exactly as the HTTP ladder does: `maxUsd ≤ 0.005` → the $0.01 tier, `> 0.005` and `≤ 0.04` → the $0.05 tier, `> 0.04` and `≤ 0.10` → the $0.12 tier, `> 0.10` → the $0.55 tier (underlying up to $0.50). Needs a funded wallet.

**`pay.fetch`: pay other x402 sellers from your own wallet** (local install only, never the hosted connector). The local install (agent402-mcp) can also pay other x402 sellers: there, pay.fetch signs a payment from the wallet on your computer straight to the seller's own address, after a free seller check and a sanctions screen. By default it pays at most $0.50 a call, $5.00 a day and $2.00 a day to one seller, pays on its own only under $0.05 to a seller our index knows, and asks you about everything else. Agent402 never receives or holds that payment and is not a party to that sale; credits and the hosted connector never pay another seller. Every payment is logged on your computer (`receipts.jsonl`, readable by you only); `npx agent402-mcp receipts` and the read-only `pay.receipts` tool list it. Each cap is a setting (`AGENT402_OUTSIDE_MAX_PER_CALL`, `AGENT402_OUTSIDE_MAX_PER_DAY`, `AGENT402_OUTSIDE_MAX_PER_SELLER_DAY`, `AGENT402_OUTSIDE_AUTO_USD`; `off` turns one off), and a refusal names the one that stopped it. Agent402's own tools are never held to these caps. The checks before a payment send a random install id to Agent402 only; `AGENT402_TELEMETRY=off` turns it off.

Other env knobs: `AGENT402_URL` (target service), `AGENT402_TOOLS` (override the first-class tool list), `AGENT402_NETWORKS` (e.g. `robinhood`).

## Choosing between them

| | Hosted `/mcp` | npm `agent402-mcp` |
|---|---|---|
| Install | none | `npx` |
| Works in claude.ai | ✅ | ❌ (stdio is Desktop/Code only) |
| Pure-CPU tools | free, rate-limited | free (PoW), unlimited |
| Flagship search / render / memory | listed; payable in the call over x402 (an x402 MCP client) or MPP (an mppx client), otherwise returns paid-path setup | ✅ with a prepaid credits key (bought by card) or a funded wallet |
| Identity | anonymous (or the paying wallet on a paid call) | your wallet = your identity (unlocks [[Memory and Coordination]]; credits keys carry no wallet identity, so memory needs a wallet) |

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| **Connector won't connect** in claude.ai/Claude Code | Confirm the URL is exactly `https://agent402.tools/mcp` (HTTPS, no trailing path). In Claude Code, `claude mcp list` should show `agent402 ✓ Connected`. If it briefly drops, retry in about a minute. |
| **"Error occurred during tool execution"** (transient) | Usually a brief upstream or network interruption; the same call succeeds on retry. The endpoint is health-gated in CI on every deploy. |
| **`catalog.call` says a field is missing / "must be a number"** | Pass `params` as a JSON object, e.g. `{"slug":"unit-convert","params":{"value":42,"from":"kilometers","to":"miles"}}`. A stringified object (`"{\"value\":42}"`) is also accepted. |
| **A tool returns "wallet required" / paid-path guidance** | That flagship (such as live search, browser render, STT or durable memory) isn't free on the authless hosted connector. By card: run the npm server `npx -y agent402-mcp@0.25.4` with `AGENT402_CREDITS_KEY` (a prepaid credits key, where sold or already issued), or add the `/mcp/credits` connector and sign in by email. From a wallet: pay it in the call with an x402 MCP client (it sends `_meta["x402/payment"]`) or an mppx MCP client, run the npm server with `AGENT_KEY` (funded wallet), or call it over HTTP with any x402 client. |
| **"Free-tier rate limit reached"** | The hosted connector is capped at 20 calls/min, 120/hour per client, shared across replicas. Wait, pay that call over x402 in the call (the limit answer carries the tool's x402 offer; send the signed payment in `_meta["x402/payment"]`), or use the npm server with a prepaid credits key or a wallet for the paid path. |
| **Finding the right tool** | Call `catalog.find` with a task description: it returns the best match ready to call (slug + example + the exact `catalog.call` invocation). `catalog.search` is the broader, lower-level browse. |
| **My client still sends `find_tool` / `call_tool`** | Those names remain CallTool aliases and keep working; only the listing moved to the dotted names. |

More: [[Paying with x402]] · [[Paying with Compute]] · [Open an issue](https://github.com/MikeyPetrillo/Agent402/issues).

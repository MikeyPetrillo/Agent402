# agent402-mcp

Your AI can read about the world. Agent402 lets it act: open a live page, pull today's rates and market data, decode a barcode, or make an image or a voice clip, one call at a time. Live data comes straight from its source, with the time it was read. Pay per call by card, or from a wallet over x402 and MPP.

MCP server for [Agent402](https://agent402.tools), the applied layer of Agentic Finance. Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402, across x402 and MPP, with signed receipts on successful direct calls. 500+ ready tools on the same rails. Pay by card with prepaid credits (no wallet, no crypto), or per call in USDC from a wallet you control, over the [x402 protocol](https://www.x402.org) or MPP (Machine Payments Protocol). Pure-CPU tools are free without either: each call solves a small proof-of-work puzzle on your own machine. Built by [Havok Holdings LLC](https://github.com/MikeyPetrillo/Agent402).

![A paid call on Agent402: the request, the 402 with its price, the signature, the settlement, the answer and the signed receipt](https://raw.githubusercontent.com/MikeyPetrillo/Agent402/main/docs/media/agent402-call.gif)

## Quick start

One command sets it up for Claude Code, Claude Desktop, Codex, Grok Build (formerly Cursor) and OpenCode:

```
npx -y agent402-mcp@0.25.4 init
```

Requires Node.js 22 or later; on Node.js 26, use 26.15.1 or later (CVE-2026-143945).

It finds the clients on your computer, shows the exact change for each (a `claude mcp add` command, or the entry it adds to Claude Desktop's `claude_desktop_config.json`, `~/.codex/config.toml`, `~/.cursor/mcp.json` (Grok Build still reads it) or `~/.config/opencode/opencode.json`), and makes it only when you say yes. It backs up a file before editing it, and an `agent402` entry already there is left as it is. Then it makes one free proof-of-work call through the server to prove the setup. Options: `--yes` makes every change shown without asking, `--clients=codex,grok-build` picks the clients (`cursor` still works for `grok-build`), `--no-check` skips the call.

**Claude Code (including in the desktop app) with no `claude` command on the PATH.** `init` writes the user-level `agent402` entry in Claude Code's own `~/.claude.json` itself, when that file exists (on Windows it runs `npx` through `cmd /c`). Run the `init` line above, then quit and restart the app. Claude Desktop's chat reads `claude_desktop_config.json` instead: `init` adds the entry there with the same rule as Grok Build's file (shown first, backed up, a yes needed), and `upgrade` does not edit it. To move an existing entry to a new version, keeping its settings (the key and spend caps in its `env` are kept and never printed):

```
npx -y agent402-mcp@0.25.4 upgrade
```

It shows the change, backs up `~/.claude.json`, replaces it in one step, and runs the new version once with `--version` so the first launch after the upgrade has nothing to download (the app waits on that download otherwise; to do it by hand, run `npx -y agent402-mcp@0.25.4 --version` once before restarting). Then quit and restart the app. `--yes` makes the change without asking.

`init` adds the free tools. To use the paid ones, pay by card (setup 2 below: get credits in the browser, then `npx -y agent402-mcp@0.25.4 login`) or from a wallet (setup 3, or `init --wallet`).

From a wallet instead: with `--wallet` it also makes a new spending wallet on this computer, stored like `wallet new` below, and prints its address (not its key) and how to fund it with a small USDC balance on Base. It never asks for a key you already have, never replaces one already stored (it names that wallet instead of asking), and gives no funding address for a key it did not make. A key file in a config folder other users can write, or one open to other users, is never read. Without a wallet, the free tools run. The spend caps stay as the package sets them.

Or pick one setup by hand. Each runs locally through `npx`.

**1. Free, no wallet.** Pure-CPU tools (no outbound calls, keys or models) run free. Each call solves a proof-of-work puzzle with your CPU, typically well under a second on a laptop. Tools that reach the network or a model are paid per call: by card (setup 2) or from a wallet (setup 3).

```
claude mcp add agent402 -s user -- npx -y agent402-mcp@0.25.4
```

Codex: `codex mcp add agent402 -- npx -y agent402-mcp@0.25.4`, or in `~/.codex/config.toml`:

```toml
[mcp_servers.agent402]
command = "npx"
args = ["-y", "agent402-mcp@0.25.4"]
```

OpenCode, in `~/.config/opencode/opencode.json`:

```json
{ "mcp": { "agent402": { "type": "local", "command": ["npx", "-y", "agent402-mcp@0.25.4"], "enabled": true } } }
```

**2. Paid by card, no wallet.** Prepaid credits are sold by card at [agent402.tools/credits](https://agent402.tools/credits) (the page says whether packs are on sale). No wallet and no crypto are needed. If you already have a key, or another agent uses it, set it as `AGENT402_CREDITS_KEY` in the config (below) and skip `login`. Otherwise sign in from a terminal, and the key is stored for you with nothing to copy:

```
npx -y agent402-mcp@0.25.4 login
```

It asks for your email, then for the six-digit code the service emails you, and stores a credits key for your balance where `setup` keeps a wallet key (the OS keychain; elsewhere a file readable only by your user, with a warning). The service keeps no copy of a key it could show again, so `login` has it issue a new key for the balance: the key that balance had before stops working at once, in every agent that uses it, and `login` says so and asks before doing it. The balance, its history and apps connected through the hosted sign-in stay as they are. The key is not printed unless you add `--show`. It does not ask for a card: with no balance on the email it prints the link to the credits page (and opens it in a terminal, unless `--no-open`). `--email`, `--balance <id>` and `--yes` answer its questions ahead of time. Then add the server with no key in the config:

```
claude mcp add agent402 -s user -- npx -y agent402-mcp@0.25.4
```

Or keep the key you were shown after paying and put it in the config as `AGENT402_CREDITS_KEY`. Claude Code:

```
claude mcp add agent402 -s user -e AGENT402_CREDITS_KEY=a402_YOUR_KEY -- npx -y agent402-mcp@0.25.4
```

Claude Desktop (`claude_desktop_config.json`) or Grok Build, formerly Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@0.25.4"],
      "env": { "AGENT402_CREDITS_KEY": "a402_YOUR_KEY" }
    }
  }
}
```

Codex: `codex mcp add agent402 --env AGENT402_CREDITS_KEY=a402_YOUR_KEY -- npx -y agent402-mcp@0.25.4`, or in `~/.codex/config.toml`:

```toml
[mcp_servers.agent402]
command = "npx"
args = ["-y", "agent402-mcp@0.25.4"]
env = { AGENT402_CREDITS_KEY = "a402_YOUR_KEY" }
```

OpenCode, in `~/.config/opencode/opencode.json`:

```json
{ "mcp": { "agent402": { "type": "local", "command": ["npx", "-y", "agent402-mcp@0.25.4"], "environment": { "AGENT402_CREDITS_KEY": "a402_YOUR_KEY" }, "enabled": true } } }
```

Each successful call is debited from the balance at the tool's list price, and a failed call costs nothing. The key is used when no wallet key is set: a wallet key wins, `AGENT402_CREDITS_KEY` is read before the key `login` stored, and `AGENT402_KEY_STORE=off` keeps a stored key from being read. A call the balance cannot pay is refused in one sentence: what happened, that nothing was charged for it, the balance, and the page where you add credits in one step ([agent402.tools/credits/account](https://agent402.tools/credits/account)). It pays Agent402's own services; the routes that buy from outside sellers need a wallet. The pure-CPU tools run free through proof-of-work and use no credits; `AGENT402_PREFER_POW=off` debits them like the other tools. When a free run does not go through, the answer says so and the credits key is not sent in its place. `payment.info` reports `mode: "credits"`. To pay by card in an app with no install, see [Paying by card in an app](#advanced).

**3. Paid with a wallet.** Paid tools are settled in USDC on each call. Run setup once:

```
npx -y agent402-mcp@0.25.4 setup
```

It asks for the wallet's private key (the input is hidden), stores it in your OS keychain (the macOS Keychain, Windows Credential Manager, or the Secret Service on Linux through `secret-tool`; elsewhere a file readable only by your user, with a warning), and prints the config for Claude Code, Claude Desktop and Grok Build (formerly Cursor). That config needs no `AGENT_KEY`: the server reads the stored key whenever `AGENT_KEY` is not set. It sets no daily cap: no daily budget is written or applied by default, and setup prints one line showing how to add `AGENT402_MAX_USD_PER_DAY` if you want one. Fund the wallet with USDC on Base. A Base payment needs no ETH: you sign an authorization and the facilitator pays the network fee.

No wallet yet? Make one on this computer:

```
npx -y agent402-mcp@0.25.4 wallet new
```

It makes a new wallet key, stores it the same way (the key is never shown), and prints the wallet's address and the same config. Send a few dollars of USDC on Base to that address, no ETH needed. It never replaces a key already stored.

Free tools keep working while the wallet is empty. A tool that proof-of-work can pay runs that way, with nothing signed, until the wallet holds enough for it, and the result says so. A paid tool the wallet cannot cover is refused with one plain sentence: the price, what the wallet holds, that the x402 payment was refused with nothing charged, and how to fund it. `payment.info` shows the balance it reads (USDC on Base, and on Solana for a Solana key) and says `Wallet ready`, `Wallet empty` or `balance unknown`.

Back the key up once the wallet holds money. Without a backup, a lost or reset computer loses the wallet:

```
npx -y agent402-mcp@0.25.4 wallet export
```

It shows the wallet's address and a warning, asks you to type `yes`, then prints the key. Run it yourself in a terminal: it refuses when its output is not a terminal (a pipe, a file, or a tool that captures output) unless you add `--force`, and `--yes` skips the question. Anyone who sees the key can spend what the wallet holds, so keep it in a password manager and out of chats and AI assistants.

Or put the key in the config instead (with or without the `0x` prefix):

```json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@0.25.4"],
      "env": { "AGENT_KEY": "0xYOUR_PRIVATE_KEY" }
    }
  }
}
```

> Use a new wallet holding only a few dollars of USDC. Never use your main wallet.

Use `SOLANA_AGENT_KEY` instead for USDC on Solana. A Solana payment reads the token mint and a recent blockhash before it is signed, from the RPC in `AGENT402_SOLANA_RPC_URL` when it is set, else from a public Solana RPC endpoint whose terms allow automated use (`https://solana-rpc.publicnode.com`), for catalog calls and `pay.fetch` alike. When the RPC refuses for rate limit or does not answer (a 5xx, a timeout, a dropped connection), the read is tried again up to twice (about 0.5 and 1.5 seconds apart) before anything is sent, and a call still refused says so, with nothing sent or charged. Set `AGENT402_SOLANA_RPC_URL` to your own `https` Solana RPC for steady paid use. Each call is capped at $5 by default to protect your wallet (`AGENT402_MAX_PER_CALL`, `0` or `off` turns it off); there is no session budget unless you set `AGENT402_BUDGET`, and no daily or monthly cap unless your config sets `AGENT402_MAX_USD_PER_DAY` or `AGENT402_MAX_USD_PER_MONTH` (these two hold across restarts). No daily budget is written or applied by default, for a new setup or an existing one: the config `setup` and `wallet new` print has no cap, they print one line showing how to set `AGENT402_MAX_USD_PER_DAY`, and a server with no daily cap says so in one line when it starts.

Claude Code with a wallet: run `npx -y agent402-mcp@0.25.4 setup` once, then `claude mcp add agent402 -s user -- npx -y agent402-mcp@0.25.4`. The key stays in the OS keychain (the macOS Keychain, Windows Credential Manager, or the Secret Service on Linux; a file readable only by your user, mode 0600, where none of those is available) and never appears on a command line, so it is not kept in your shell history.
Use a new wallet holding only a few dollars of USDC, never your main wallet.

Advanced setup (chains, MPP, error codes, the hosted connector) is in [Advanced](#advanced).

**Commands.** `npx -y agent402-mcp@0.25.4 --help` lists every command and setting. A command or flag it does not know is refused with that hint and exits 1; with no command, the MCP server starts (`--stdio` is accepted and changes nothing).

## Configuration

Every variable the server reads (all optional):

| env | default | meaning |
| --- | --- | --- |
| `AGENT_KEY` | _(unset)_ | Hex private key of an EVM wallet funded with USDC on Base (or another EVM chain the server offers), or USDG on Robinhood Chain: 64 hex characters, with or without the `0x` prefix (surrounding spaces and quotes are ignored). Unset, the key `setup` stored is read from the OS keychain, or from its 0600 file where no keychain is available. |
| `AGENT402_KEY_STORE` | `auto` | Where `setup` keeps the key and the server reads it: `auto` (the platform's keychain, else a file), `macos`, `windows`, `secret-tool`, `file`, or `off` (never read a stored key). When it (other than `auto`) or `AGENT402_CONFIG_DIR` is set, `init`, `setup` and `wallet new` put what is set in the client config they write or print, and `upgrade` adds it to an entry that has neither setting and no wallet key, so the server looks in the same place. |
| `SOLANA_AGENT_KEY` | _(unset)_ | Base58 secret key (or JSON byte array) of a Solana wallet funded with USDC on Solana. |
| `AGENT402_SOLANA_RPC_URL` | a public Solana RPC endpoint | An `https` Solana mainnet RPC that a Solana payment reads the token mint and a recent blockhash from before it is signed, and the wallet's USDC balance is read from. A public RPC can refuse a steady run of reads with a rate limit; your own RPC avoids that. Anything other than an `https` address is ignored, with one note on stderr. The address can hold a key, so it is never printed. |
| `AGENT402_BASE_RPC_URL` | Base's public RPC (`https://mainnet.base.org`) | The Base RPC an `upto` payment reads the token's Permit2 allowance and permit nonce from, when the 402 offers to sponsor the approval with an EIP-2612 permit on Base; read on every such payment. When the allowance cannot be read no permit is signed and the Permit2 authorization is signed alone; when the nonce cannot be read the call fails before anything is signed or sent, with a sentence naming this variable. The wallet's USDC balance on Base is read from it too. The address can hold a key, so it is never printed. |
| `AGENT402_CREDITS_KEY` | _(unset)_ | A prepaid credits key (`a402_...`; [agent402.tools/credits](https://agent402.tools/credits) says whether packs are on sale). Read with or without quotes or a leading `Bearer` around it. Sent as `Authorization: Bearer` on every catalog call it pays for; the server debits the list price only on a successful answer and answers `X-Credits-Balance`. Used only when no wallet key is set (a wallet key wins); in credits mode the pure-CPU tools run free through proof-of-work and every other call is debited from the key (`AGENT402_PREFER_POW=off` debits the pure-CPU tools too). Credits pay Agent402's own services only: `router.execute`, `seller-payability`, `decide.execute` and the flight tools buy from outside sellers and need a wallet key, and memory and usage need a wallet identity. |
| `AGENT402_PREFER_POW` | on with only a credits key, off with a wallet | Whether the tools proof-of-work can pay (the pure-CPU free tier) run free through it. With only a credits key they do, and `off` debits them from the credits instead. With a wallet, `on` runs them free even when the wallet is funded. Off, a wallet or credits key pays those tools like any other, and proof-of-work steps in on its own when the wallet is known to hold less than the price, when the seller refuses the payment for funds, when no wallet key parses, or when the credits key is refused; the result then says it was paid with proof-of-work. Tools proof-of-work cannot pay are not changed by it. |
| `AGENT402_URL` | `https://agent402.tools` | Target service (point at your own deployment). Paid calls never follow redirects, so use the address that serves the routes directly; a redirect is refused with the origin to use. |
| `AGENT402_TOOLS` | curated set | Comma-separated slugs to expose as first-class tools. |
| `AGENT402_MAX_PER_CALL` | `5` | Refuse any single call priced above this many USD (e.g. `0.05`); `0` or `off` disables it. A call it refuses names the price, the cap and the setting to raise. Applies to the wallet and the credits path. |
| `AGENT402_BUDGET` | _(unset, no cap)_ | Optional hard cap on total USD spent per session (e.g. `1.00`); unset or `off` means no session cap. A call it refuses names the setting to raise. Applies to the wallet and the credits path. |
| `AGENT402_MAX_PER_CALL_USD`, `AGENT402_DAILY_LIMIT_USD` | _(unset)_ | Other accepted names for `AGENT402_MAX_PER_CALL` and `AGENT402_MAX_USD_PER_DAY`. When a cap is set under both of its names, the lower one applies. |
| `AGENT402_WALLET_KEY`, `EVM_PRIVATE_KEY` | _(unset)_ | Other accepted names for `AGENT_KEY`, read only when no wallet key and no credits key is set or stored. |
| `AGENT402_MAX_USD_PER_DAY` | _(unset, no cap; never written by `setup` or `wallet new`)_ | Optional cap on USD spent per UTC day, kept across restarts (and shared by every copy of this server for the same user) in `spend.json` (mode 0600) in the config folder. A call it refuses says what is left and when the day resets. A confirmed payment's record is flushed to disk as it is booked, so a server that is killed afterward keeps it. When a `spend.json` this server kept goes missing (removed, or the config folder made again), paid calls are refused rather than counted from zero; the refusal names a small mark file beside the config folder, and deleting it starts the count again on purpose. `off` means no cap; a value that is not a USD amount refuses paid calls until fixed. |
| `AGENT402_MAX_USD_PER_MONTH` | _(unset, no cap)_ | The same per UTC calendar month. |
| `AGENT402_CONFIG_DIR` | per-user config folder | Where `spend.json`, `unread.json` (and, without a keychain, the key file) live: `~/Library/Application Support/agent402` on macOS, `%APPDATA%\agent402` on Windows, `~/.config/agent402` elsewhere. The folder must be yours and closed to other users' writes: in a folder another user owns or can write to, nothing is kept (no spend record, key file, receipt or session) and the spend caps refuse paid calls until it is made private (`chmod 700`) or another folder is set. |
| `AGENT402_OUTPUT_DIR` | `~/Downloads/agent402` | Where media answers are written. A folder you set here is used as you set it, so name one only you can write to. Without it, `agent402` in your Downloads folder is used when it is yours and not writable by every user: on Windows the Downloads folder is read where Windows keeps it (also when it was moved to another drive or a synced folder), on Linux from the `XDG_DOWNLOAD_DIR` line of `user-dirs.dirs` in your config folder (`$XDG_CONFIG_HOME`, else `~/.config`), else `~/Downloads`; otherwise `agent402` in the OS temp folder, only when it is a real folder you own that no other user can write to, else a new private `agent402-<random>` folder made there. `server.describe` and `payment.info` name the folder in use and why without making it (`mediaFolder`, and `payment.info`'s one-line `mediaOutput`); it is made on the first media answer saved. |
| `AGENT402_INPUT_DIRS` | _(unset)_ | More folders a tool field that takes an image may read a local file from: absolute paths separated by `:` (`;` on Windows). The media folder and the working folder are read without it (see [Local image files](#local-image-files)); the filesystem root is never used. |
| `AGENT402_MEDIA_INLINE` | _(unset)_ | `1` returns media answers inline (an image or audio content block, or base64) instead of as files. |
| `AGENT402_MEDIA_INLINE_MAX_BYTES` | `1048576` (1 MB) | An image answer up to this size is also returned inline as an image content block, so the model sees it, beside its file. `0` sends every image to the file only. |
| `AGENT402_SHOW_ROUTER` | _(unset)_ | `1` lists `router.execute` and `sellers.list` even without a wallet. Both are listed automatically when a wallet key is set; a credits key does not pay `router.execute`, which buys from outside sellers and takes a wallet payment. |
| `AGENT402_PURCHASE_RECORD_URL` | _(unset, off)_ | The public `https` address of a purchase record you choose. When it checks an outside seller, `pay.fetch` asks it `?url=<URL>&method=<method>` and shows the date at `evidence_age.last_delivered_at` in the approval prompt or quote (see [Pay other x402 sellers](#pay-other-x402-sellers-payfetch)). |
| `AGENT402_NETWORKS` | _(unset)_ | Pay only on these chains, e.g. `robinhood` (USDG on Robinhood Chain), `base,solana`, or a raw CAIP-2 like `eip155:4663`; `tempo` names MPP payments on Tempo in `pay.fetch`. It holds for catalog calls and for `pay.fetch`. The order decides between options of equal price only. Unset = the cheapest option, usually Base first when prices are equal (see "Which network is paid" below). Your own Link card is not limited by it. A name that is no network allows nothing: it is named in the log at start, in `payment.info` (`networksSetting`) and in the refusal. An entry that may be a key, or more than one such name, is reported without its text. |
| `AGENT402_ASYNC` | `auto` | Slow routes (reports, video, the premium image; `async.recommended` on their `/api/pricing` row) are paid with `Prefer: respond-async` and collected from their job link, so a long run never outlives the connection. `off` waits on the connection instead (since 0.13.18 sending `Prefer: wait=<maxSeconds>` where the row gives `async.preferWait`); `always` uses a job on every route that runs as one. |
| `AGENT402_ASYNC_TIMEOUT_MS` | `900000` | How long to poll a job before answering with its link (`structuredContent.jobUrl`) to collect later. |

The per-call cap is on by default and the session budget is opt-in; both are
enforced on the payment that is signed (or before a credits call is sent) - a
call over the cap is refused before anything is signed. The
wallet's x402 client carries a policy that drops every payment option over the
per-call cap or what is left of the budget, so the 402 the wallet signs is held
to the caps, and a wallet call sends no unpaid preflight first. Each option is priced from the
known decimals of its asset (USDC on each rail, USDG on Robinhood Chain), never
from a decimals value in the challenge, and an option in any other asset is not
signed. A value that is not a USD amount, `0` or `off` (text, a negative number, an
empty string) keeps the default, the $5 per-call cap and no session budget, and the
server names the variable on stderr. Set `AGENT402_BUDGET` to cap the session total.
`payment.info` reports the caps, what's been spent, and what remains. Since
0.21.0 each delivered answer of a paying server ends with what the session has
spent (every result carries it in `_meta["tools.agent402/spend"]`), and `payment.info` with
`calls: [{ "slug", "params" }]` prices a list of calls without running or paying
for any. Since 0.21.2 `payment.info` and `server.describe` also name the
package version, each cap's value with where it came from (its environment
variable or the package default) and the media folder in use with why it was
chosen, and a call missing a field its tool's inputSchema requires is refused
before anything is signed, sent or held. A field counts as sent under any
other name the server accepts for it (`x-agent402-input-aliases` on the
tool's `/openapi.json` operation) and, in a POST body, inside a `params`,
`input` or `args` object, as the server reads it. The check runs only
against a server whose `/openapi.json` carries the top-level mark
`x-agent402-input-aliases-version`; against one without it (an older
self-hosted server) every call is sent and the server answers. With no wallet key and no credits key,
the server runs in proof-of-work mode (pure-CPU tools stay free); an empty
wallet, or a wallet key that does not parse, leaves those tools free too.
`payment.info` reads the wallet's USDC balance on Base (and on Solana for a
Solana key) with a 2.5 second limit, keeps the answer for 30 seconds, and
reports `walletState`: `ready`, `empty`, `unknown` (the read failed or timed
out), `invalid-key`, or `not-read` (against a server other than
`https://agent402.tools`, a balance is read only through an RPC you name in
`AGENT402_BASE_RPC_URL` or `AGENT402_SOLANA_RPC_URL`). Use dedicated
low-value wallets for `AGENT_KEY` / `SOLANA_AGENT_KEY`, funded only with what
you intend to spend. Most tools cost $0.001 to $0.02. The routing tiers top out
at $3.30 (`route-execute-pro`); multi-tool skill packs run $0.001 to $0.099; and the
report products run $0.60 to $2.00 per report (domain-audit $0.60 up to the ticker pack at $2.00),
so the default per-call cap of $5 covers every tool; set `AGENT402_MAX_PER_CALL` lower for a
tighter ceiling, or `off` for none.

**One-time free call.** A server may serve a wallet's first paid call on an
eligible route free (its first-call allowance: the answer carries
`X-Agent402-Allowance: first-call` and no settlement receipt). From the
default host such a call is labeled "One-time free call" in the tool result and
is not counted as spent; its signed payment stays held against the caps until
the authorization expires unused. From any other host the header alone is a
paid call.

**Signed receipts.** A paid `catalog.call` returns the call's signed receipt in
the result's `_meta["tools.agent402/receipt"]` when the server signs receipts, and
the text says it is there. Check it free: `POST https://agent402.tools/api/receipts/verify`
with `{"receipt": "..."}`, or offline ([how](https://agent402.tools/guides/verify-signed-receipts)).

**A lost answer.** A paid call counts as answered once its whole answer has been
read. When the connection breaks before that, this server sends the same request
once more with the same signed payment (or under the same key, for a credits
key). If that fails too, the error says a payment was sent and until when the
same call is safe to repeat: made again within ten minutes, it sends that same
payment, never a second one, and returns the answer it bought; once an answer
has been read, the same call is a new purchase. A call your app cancels, or
leaves by closing, counts as unread, and keeps its payment the same way. This holds across
a restart, and between servers on one computer that pay with the same wallet or
key (a new one started before the old one stopped, or two at once): from the moment a payment leaves until its answer is read, it is kept
in `unread.json` in the config folder (mode 0600, replaced whole). A row holds
the signed payment, which pays only the seller and amount it names, once, and the
call's idempotency key; the credits key itself is never in it. The
call itself is stored as a hash. A row is removed when its answer is read, and
leaves the file after ten minutes. Payments to other sellers with `pay.fetch` are not
kept: another seller may not keep an answer, so calling again is a new payment,
and the result says so.

**Media answers as files.** An answer that is bytes (an image, audio, video or
PDF), or a JSON answer with a large base64 media field, is written to a file in
`AGENT402_OUTPUT_DIR`, and the tool result gives its absolute path, size and
content type instead of the bytes, so they never fill the model's context. An
image answer up to `AGENT402_MEDIA_INLINE_MAX_BYTES` (1 MB by default) is also
returned inline as an image content block, so the model still sees it; audio,
video, PDFs and larger images go to the file only. File
names are made by this server (the tool's slug, a time stamp and random
characters), never taken from the answer.

### Names every Agent402 package reads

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

### Local image files

A tool field that takes an image inline (its `inputSchema` says base64 or a
data: URL, such as `image` on `v1-images-edit`, `image-ocr` or
`barcode-decode`) also takes a file on this computer: a `file:///abs/path.png`
URL or a plain absolute path, alone or in a list. The server reads the file and
sends it as a data: URL with its media type before the call is priced, signed
or paid, so a refused file costs nothing and nothing is sent. It reads a file
only when:

- its real path, with every symbolic link resolved, lies inside an allowed
  folder: the media folder (`AGENT402_OUTPUT_DIR`, or the folder chosen for
  media answers, so an image one tool made can go straight into the next), the
  working folder the server was started in, and each folder in
  `AGENT402_INPUT_DIRS`. The working folder counts only when it is not the
  filesystem root or your home folder itself;
- the path has no `..` segment, and it names a regular file (never a folder,
  a device, a pipe or a socket);
- its first bytes are a PNG, JPEG, WebP or GIF image;
- the request with the file in it fits the body size the route takes (the
  server publishes it per operation in `/openapi.json` as
  `x-agent402-max-body-bytes`; without it a file is held to 8 MB).

A refusal names the field and the reason, never another path, and file
contents are never logged. `server.describe` and `payment.info` list the
allowed folders under `localFiles`. A Windows path (`C:\...`) is read only on
Windows.

**Claude Desktop.** A desktop app usually starts the server in the filesystem
root, so the working folder does not count there: name the folder your images
are in. In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@0.25.4"],
      "env": { "AGENT402_INPUT_DIRS": "/Users/you/Pictures/agent402" }
    }
  }
}
```

Then ask for the edit with the file's full path, for example "edit
/Users/you/Pictures/agent402/room.png: make the walls light green". Name a
folder that holds only what you mean to send, not your whole home folder.

**Held payments.** `payment.info` reports `heldThisSessionUsd`: money a wallet
call sent a signed payment for without a confirmed answer (an error status, a
dropped connection, a redirect, a job still running). It is held, not spent: a
seller that kept the authorization could still redeem it, so it counts against
`AGENT402_BUDGET` for the rest of the session. On the default target
(`https://agent402.tools`, matched by exact origin), a failure whose body says
`charged: false` ends the hold at once and the result says nothing was charged on x402;
any other error status is never settled, so a hold for one ends at the authorization's `validBefore` plus 10
minutes (15 minutes after the answer when no `validBefore` is readable). A held
amount whose authorization expires unused is released, never charged. Since
0.23.4 each held payment, and each payment sent and still waiting for its
answer, is also kept in `spend.json` in the config folder, so a restart or a
crash holds it again until its authorization can no longer settle (at most a
day and 10 minutes when no expiry is readable), and a second copy of this server for the same user counts it against
the daily and monthly caps. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days. A
failure whose body says `charged: true` and `retry: "same-payment"` is that case:
this server sends the same payment once more, as it was signed, and counts the
amount once against `AGENT402_BUDGET` as spent, never held. A payment
option asking to stay valid for more than a day is refused before anything is
signed, so no signed authorization outlives a day.

**Keys stay local.** `AGENT_KEY` (or the stored key), `SOLANA_AGENT_KEY` and `AGENT402_CREDITS_KEY`
are replaced with `[redacted]` wherever they would appear in a tool result, a
protocol error or a console line, and a key that does not parse is reported by
its variable name and the expected form, not its value. `setup` passes the key
to the keychain on stdin, never on a command line.

## Pay other x402 sellers (pay.fetch)

With a wallet key on this computer, the `pay.fetch` tool fetches a URL and, when it answers HTTP 402 with an x402 offer, pays that seller and returns its answer. The payment goes from your wallet straight to the seller's own `payTo` address, and the seller's facilitator settles it. You pay the seller directly, from your wallet to the seller's own `payTo` address: Agent402 is not in that payment's path, so it receives, holds and takes nothing of it, and is not a party to that sale. `pay.fetch` runs only in this local package, never on the hosted connector, and a prepaid credits key never pays an outside seller.

Before it pays, it checks the seller with three free reads of the Agent402 service: whether the seller is in the index, its reputation verdict, and a sanctions screen of the `payTo` address (an address on the OFAC SDN list is refused; when the screen cannot be read, you are asked). The price comes only from the package's table of known assets; an offer in an unknown asset is never paid. No redirect is followed, a private or loopback address is refused (`AGENT402_ALLOW_PRIVATE_URLS=1` allows it), and the seller's answer comes back under `untrustedContent` with hidden characters removed.

Off unless you set it: `AGENT402_PURCHASE_RECORD_URL` names a service you choose that keeps a record of outside purchases. When `pay.fetch` checks an outside seller, before you approve anything, it sends that service the URL it is about to call (host and path, without anything after a `?` or `#`) and the HTTP method, and nothing else from the call. This happens even if the payment is then declined or refused, and not again for later calls on an open MPP session. Like any web request, it also shows that service your IP address. The path is sent as it is, so a key or token inside it goes to that service too. Nothing is sent for a seller at a private or loopback address. The record itself must be at a public `https` address, even with `AGENT402_ALLOW_PRIVATE_URLS=1`; one that is not is never asked, and the server says so once in its log. If the service has a last delivery date for that URL, the approval prompt or quote gains one line, such as "Your purchase record service says: last delivery Dec 20, 2026 (not checked by Agent402)." The date is that service's own word: Agent402 does not check it, and it never changes the seller check, what is paid without asking, or the amount. When the service is slow (over 2.5 seconds), fails or has no date, the line is left out.

It pays without asking only a known seller (in the index, verdict high or medium, screen clear) asking less than `AGENT402_OUTSIDE_AUTO_USD`. Anything else asks you: through the client's own prompt (MCP elicitation) when it has one, otherwise as a quote with a `quoteId`, bound to the URL, method, body, kind of payment, `payTo`, network, asset and amount (for an MPP session, the deposit and the price of a call), good for 120 seconds, which the agent sends back only after you approve. A seller that raises its price or changes its `payTo` or asset after the quote is refused.

Outside payments have their own caps, on by default and kept across restarts in `spend.json`. Agent402's own tools are never held to them.

| Setting | Default | What it caps |
| --- | --- | --- |
| `AGENT402_OUTSIDE_MAX_PER_CALL` | 0.50 | one outside payment, in USD |
| `AGENT402_OUTSIDE_MAX_PER_DAY` | 5 | all outside payments per UTC day |
| `AGENT402_OUTSIDE_MAX_PER_SELLER_DAY` | 2 | one seller per UTC day, counted by its `payTo` and by its host |
| `AGENT402_OUTSIDE_AUTO_USD` | 0.05 | pay without asking only below this, known sellers only |
| `AGENT402_OUTSIDE_SESSIONS` | `only` | when an MPP session is opened: `only` (no other offer this wallet pays, or a channel to that seller is open), `prefer` (whenever offered) or `off` (see MPP sessions below) |
| `AGENT402_TEMPO_RPC_URL` | Tempo's public RPC | the Tempo RPC an MPP session's opening transaction is built against, and the wallet's Tempo token balances are read from |

`off` turns a cap off (for `AGENT402_OUTSIDE_AUTO_USD`, `off` means it asks before every outside payment). A value that is not a USD amount keeps the default. A refusal names the setting that raises it.

**Which network is paid.** When a seller's 402 can be paid on more than one network, `pay.fetch` pays the cheapest option, Base first when prices are equal, and leaves out one that a balance it read cannot cover. To know that, it reads what the wallet holds on Base and on Solana, before you approve anything, only for an offer with more than one network, and only when your caps allow at least one of its options. On Solana it counts the wallet's associated token account alone, the one a payment is signed from. A balance on any other network is not read: it counts as unknown, never as zero. At the same price, an option that a balance read covers comes before an unknown one; an unknown one that asks less is paid first. If that payment is then refused because the wallet holds too little, the answer names the dearer option a balance read covers, and its price, and `pay.fetch` does not switch to it by itself. If no balance can be read, the cheapest option is paid as before. If every balance was read and none is enough, `pay.fetch` turns to another way the same 402 can be paid (MPP on Tempo, or your own Link card); with none, no payment is signed and the refusal says how much is short on each network. Each read sends your wallet's public address and the token's address to the RPC for that network (`https://mainnet.base.org` and `https://solana-rpc.publicnode.com`, or the ones you set in `AGENT402_BASE_RPC_URL` and `AGENT402_SOLANA_RPC_URL`), which also sees your IP address; it does not name the seller or the price. When both `AGENT_KEY` and `SOLANA_AGENT_KEY` are set, a catalog call makes the same two reads and chooses between Base and Solana by the same rule. `AGENT402_NETWORKS` limits both: an x402 or Tempo offer on a network you did not list is never paid, a 402 with no other offer is refused before anything is signed, and the order you list decides between options of equal price. Your own Link card is not limited by it. `pay.fetch` makes these reads whichever server `AGENT402_URL` names; a catalog call to a server other than `https://agent402.tools` makes them only through an RPC you set.

**MPP sellers.** A seller whose 402 offers an MPP `tempo` charge is paid the same way from the same EVM key, on Tempo only, in USDC.e, pathUSD or OUSD (each a six-decimal dollar token priced from the package's own table), under the same caps, checks, sanctions screen and approvals; the cap is held against the challenge's own amount, and the signed credential is checked before it is sent (one transfer of exactly that amount, in the token that was priced, to that recipient). A seller that takes only OUSD is paid in OUSD when the wallet holds it; when a seller offers one price in more than one of these tokens, `pay.fetch` reads the wallet's balances and pays in the first it holds enough of (USDC.e when the read fails). An offer in any other token cannot be priced and is never paid (the refusal names the token's address), nor is one on another chain or split across recipients.

**MPP sessions.** A seller whose 402 offers an MPP `tempo` session is paid from the same EVM key in USDC.e on Tempo: `pay.fetch` opens a channel in the canonical channel escrow with a deposit, pays each call with a signed voucher on that channel, and closes it, and the escrow pays the seller the calls it served and returns the rest of the deposit to your wallet. The sanctions screen and the seller check run before a channel opens, and the open is approved like any payment, at the deposit's amount. The deposit is the seller's suggestion (or ten calls), never more than the per-seller and daily outside caps and the package's own caps leave, and it is held against all of them from the moment the channel opens; each call is held to the per-call caps and counts toward the day once served. At the close, every voucher signed counts as spent, whatever the seller answers (the seller holds the signed vouchers), and the rest of the deposit is given back to the caps once the Tempo chain shows the channel closed; until then the receipts log records the close as pending. A channel is reused for calls to the same seller for up to 30 minutes, and closed after 5 idle minutes, when its deposit has no room for another call, when the MCP client disconnects, or when this server gets SIGINT or SIGTERM (it closes its channels, for up to 15 seconds, before it exits). Each open channel is also kept in `sessions.json` in the config folder (mode 0600): its channel id, the seller's address and the request it was opened for (method, body and the user agent, content type, accept and accept-language headers; never a credential), the deposit, the highest voucher total signed and the amount held. A server that stops without closing (a crash or a kill) leaves it there, and the next start with the same wallet holds that amount against the caps again before any new payment, and tries to close the channel, or confirm on chain that it is closed, for up to 30 seconds before its next payment; the hold stays until the chain shows the channel closed; a close the chain does not yet show keeps its hold and is read again, and a channel is removed from the file only once the chain shows it closed. Every credential is decoded before it is sent and held to the one action planned (the open's deposit and payee, one call per voucher, the close at the calls served); a top-up is never sent. Each open, call and close is in the receipts log. `AGENT402_OUTSIDE_SESSIONS` sets when a session is used: `only` (default: when the 402 offers nothing else this wallet pays, or a channel to that seller is already open), `prefer` (whenever offered) or `off`. `AGENT402_TEMPO_RPC_URL` names the Tempo RPC an opening transaction is built against (default: Tempo's public RPC). The opening transaction's network fee is paid from the wallet beside the deposit.

**Card sellers through your own Link account (opt-in).** With `AGENT402_LINK_PAY=on` and Stripe's Link CLI installed and signed in on this computer (`AGENT402_LINK_CLI` names it when it is not `link-cli` on the PATH), `pay.fetch` can pay a seller whose 402 offers an MPP `stripe` charge. It asks your Link CLI for a one-time spend request for that amount and seller, you approve it in Link's own app, and the agent calls `pay.fetch` again with the `linkSpendRequestId` it was given; the spend request pays that one request once, by card only: if the seller no longer offers the card payment, nothing is paid. The same outside caps apply. This package never sees your card: it runs only the Link CLI's spend request and payment commands, with no shell, and never passes it a key. Off by default.

**Funding.** When a `pay.fetch` payment fails because the wallet holds too little, the answer says so (`walletShort`) and, where the Agent402 service offers one, carries a one-time link to buy USDC on Coinbase for this wallet's address on Base or Solana (`fundWallet.onrampUrl`). The service makes a link only for a wallet that signs its one-time message, so this wallet signs it, after checking it is that service's message for this address and nothing else; a tool call to the Agent402 service refused for the same reason carries the same link in its answer. The link is asked for at that moment, works once and expires within minutes. Coinbase asks you to sign in to a Coinbase account, or to create one, and sells the USDC under its own terms and fees; whether you can buy depends on where you live, and Coinbase's page decides that and any identity check. The money never passes through Agent402.

Every payment is logged on this computer in `receipts.jsonl` (mode 0600, in the config folder): time, host, path (a query string only as its digest), `payTo`, network, amount, transaction and a verdict (`paid`, `paid-no-answer`, `unconfirmed`). Read it with the `pay.receipts` tool or `npx -y agent402-mcp@0.25.4 receipts`. A seller that took a payment and sent no answer is recorded there only; a settled payment is final on-chain. For a card payment `payTo` gives a short fingerprint of the seller's Stripe profile, not its id. A Solana transaction id that could not be checked against the payment signed here carries `transactionNote`: as reported by the seller.

**Anonymous install id.** The seller lookups `pay.fetch` makes to https://agent402.tools carry a random install id (`X-Agent402-Install`, 32 hex characters, kept in the config folder) so the service can count active installs. It names no person, wallet or machine, and is sent to no other host. `AGENT402_TELEMETRY=off` makes and sends none.

## One-click desktop bundle

`npm run bundle` in this folder builds `dist/agent402-mcp-<version>.mcpb`, an MCP Bundle a desktop client installs in one step: the package, its pinned dependencies (installed with `npm ci --omit=dev --ignore-scripts`) and a manifest whose optional settings (an EVM wallet key, a Solana wallet key, a credits key) the client keeps in its secure store. Leave them empty to use the key `npx agent402-mcp wallet new` stored on this computer.

## Advanced

**Hosted connector (no install).** Add `https://agent402.tools/mcp` as a remote MCP server (for example claude.ai → Customize → Connectors → Add → Add custom connector). If your app refuses a dot in a tool name, use `https://agent402.tools/mcp?tool_names=underscore` as the address (in quotes in a terminal): the connector then lists the same tools with underscores (`catalog_search` for `catalog.search`), and either spelling runs. Pure-CPU tools run free there, rate-limited. Paid tools are payable on the connector, in the call, over x402 or [MPP](https://agent402.tools/what-is-mpp): the connector answers with an `isError` tool result whose first text block is the x402 PaymentRequired as JSON, whose text names every way to pay, and whose `_meta["org.paymentauth/payment-required"]` carries the MPP challenges. Over x402, sign one of the accepts and call again with the payment in `_meta["x402/payment"]`; the settlement comes back in `_meta["x402/payment-response"]`. Over MPP, an MCP client wrapped with `mppx`'s `McpClient.wrap()` pays and retries on its own, with the receipt in `_meta`; a presented credential that is refused answers JSON-RPC `-32043`, and a call on the tasks path answers `-32042`, both with `data.challenges`. This package runs locally for no rate limit, and pays over x402 from a wallet on this computer.

**Paying by card in an app (no install).** With a credits key issued to you, add `https://agent402.tools/mcp/credits` as the remote MCP server in place of `/mcp`: the app asks you to sign in with the email the key was issued to and pays for paid tool calls from that balance under a daily cap you choose, with no key in the app and no wallet.

**Chains.** With a funded wallet, `AGENT_KEY` pays USDC on any EVM chain the server offers (Base, Polygon, Arbitrum One, Monad, Celo, Arc, Ink), USDG on Robinhood Chain, or USD1 on BNB Chain where the server offers it. `SOLANA_AGENT_KEY` pays USDC on Solana. The service also settles on Stellar and Algorand, which this package does not sign. The server's live list is `networks` in `payment.info` (read from its `/api/pricing`), and it can name a network newer than this paragraph. Restrict the chains with `AGENT402_NETWORKS`; its order decides between options of equal price. A paid call names the `AGENT_KEY` wallet in the `X-Agent402-Wallet` request header with a fresh `X-Agent402-Wallet-Proof` (that key's signature for the host and route), so a server that prices a returning wallet lower can quote it on that call; free calls never carry them. A paid call also names the network it pays on in the `X-Agent402-Network` header (the first `AGENT402_NETWORKS` entry, else Solana when `SOLANA_AGENT_KEY` is the only wallet), so the server's 402 leads with that network's payment options.

**What this package pays, and what it does not.** The service takes more ways to pay than this package signs. A call whose 402 offers only a way marked "no" is refused before anything is signed, and the refusal names what was offered and what this package can pay instead.

| Way to pay | This package | Notes |
|---|---|---|
| x402 `exact`, USDC on an EVM chain (USDG on Robinhood Chain) | yes | `AGENT_KEY`. Catalog tools and `pay.fetch`. |
| x402 `exact`, USDC on Solana | yes | `SOLANA_AGENT_KEY`. Catalog tools and `pay.fetch`. |
| x402 `upto` on an EVM chain | yes | `AGENT_KEY`, through Permit2. Signed only when the 402 offers no `exact` option this wallet can sign. |
| Prepaid credits key | yes | `AGENT402_CREDITS_KEY`, on Agent402's own services. Not for the routes that buy from outside sellers. |
| Proof-of-work | yes | The eligible pure-CPU tools, with no wallet and no key. |
| MPP Tempo charge or session on Tempo: a charge in USDC.e, pathUSD or OUSD, a session in USDC.e | `pay.fetch` only | Outside sellers, from `AGENT_KEY`. Catalog tools (`catalog.call` and the first-class tools) are paid over x402, the credits key or proof-of-work, never over MPP. |
| Card through MPP | `pay.fetch` only, opt-in | Your own Link account, with `AGENT402_LINK_PAY=on`. |
| x402 on Stellar or Algorand | no | No key of this package signs on either. Pay on an EVM chain or Solana, or use a raw x402 client. |
| x402 `batch-settlement` (payment channels, the Circle Gateway batched accept included) | no | Where a 402 also carries a plain `exact` accept, this package pays that one. |
| Bitcoin over Lightning (MPP `lightning`, x402 `exact` on `lnbtc`, L402) | no | Offered only by a server that turns it on; this package holds no Lightning wallet. |
| MPP on the hosted connector (`_meta` challenges in the tool call) | no | That is the hosted connector's wire, paid by an MPP client such as `mppx`'s `McpClient.wrap()`; this package pays catalog tools over x402. |

**Tools the two connectors share.** `demand.request` (report a tool the catalog lacks: free, sent to `POST /api/wish`) and `decide.feedback` (report how a `decide.plan` step went: free, sent to `POST /api/decide/feedback`, listed while the server offers Decide) are listed here as on the hosted connector. `pay.fetch` and `pay.receipts` are this package's alone (they pay from a wallet on this computer); an app signed in at `/mcp/credits` is also listed `credits.balance`, `image.create`, `video.create` and `second.opinion`, which the hosted connector alone lists (here the last three run through `catalog.call` with the slugs `image-gen`, `v1-videos` and `second-opinion`).

**Credits key.** A prepaid credits key (`AGENT402_CREDITS_KEY`) pays per successful call on Agent402's own services; the routes that buy from outside sellers (`router.execute`, `seller-payability`, `decide.execute`, the flight tools) need a wallet key. [agent402.tools/credits](https://agent402.tools/credits) says whether packs are on sale.

**Error codes.** A first ask is a tool result, not an error (challenges in `_meta["org.paymentauth/payment-required"]`). `-32042` payment required on the tasks path (the challenges are in the error data). `-32043` a presented credential was refused.

## How it works

- On startup the server reads the live catalog from `https://agent402.tools/api/pricing` + `/openapi.json`.
- **Flagship tools** are exposed as first-class MCP tools under dotted names - `pdf.markdown`, `macro.series`, `weather.current`, `browser.render`, `audio.transcribe`, `memory.read`, `memory.write`. The web search, news and cited-answer tools run through `catalog.call` (slugs `search`, `search-news`, `answer`), and their earlier names (`web.search`, `web.news`, `web.answer`) still work as CallTool aliases. Override the set with `AGENT402_TOOLS` (slugs; a non-flagship slug is listed as its snake_case name).
- **Decide** (`decide.plan`, `decide.execute`, `decide.feedback`): describe a job and get a call-ready plan over the catalog and outside x402 sellers (tools in order, fallbacks, validated params, chained steps), then run it yourself or through Agent402, and report how each step went with `decide.feedback` (free). Listed when the server offers Decide; see https://agent402.tools/decide.
- The rest of the 500+ tool catalog is reachable via the meta tools `catalog.search` / `catalog.find` + `catalog.call` - keeping your context window small. When nothing fits, `demand.request` records what you needed (free). The same dotted names are listed on the hosted connector; the older snake names (`search_tools`, `find_tool`, `call_tool`, `get_payment_info`, `describe_server`, `list_top_sellers`, and the earlier flagship `search_web` …) remain accepted as CallTool aliases, so existing configs keep working.
- When a call hits HTTP 402: with a wallet key set (`AGENT_KEY` for the EVM chains, Robinhood Chain included; `SOLANA_AGENT_KEY` for Solana), the server signs an x402 payment on a chain the seller accepts and retries; with only a credits key it sends `Authorization: Bearer a402_…` and the server debits the balance on success (the pure-CPU tools run free through proof-of-work first); with neither it solves the tool's proof-of-work challenge (~0.2 s of CPU) on the eligible tools. With a wallet key set, a tool proof-of-work can pay is still run that way when the wallet cannot cover it (see `AGENT402_PREFER_POW`). (The service settles on more chains than this package signs, for callers using a raw x402 client: see Chains above. Where the server also offers a Circle Gateway batched accept on Arc or Base, this package pays the plain accept beside it.)
- **Two x402 schemes are signed:** `exact` (from `AGENT_KEY` or `SOLANA_AGENT_KEY`) and `upto` (from `AGENT_KEY`). An `upto` accept names the most a call may cost: the wallet signs a Permit2 authorization for that amount, every cap (`AGENT402_MAX_PER_CALL`, `AGENT402_BUDGET`, the daily and monthly caps, and the outside caps for `pay.fetch`) is held against it, and the amount booked is that ceiling. Only Agent402's own host (the default `https://agent402.tools`, or a deployment on this computer) books less: the price on its signed receipt (`Agent402-Receipt`), checked against the host's published receipt key. A settlement header from any seller leaves the amount booked as it is. When a 402 offers both, `exact` is paid. An `upto` payment moves USDC through the Permit2 contract, which the wallet approves once on chain. When the 402 offers to sponsor that approval (`eip2612GasSponsoring`) on Base and the wallet's Permit2 allowance on the token was read and is below the accept's amount, the package signs an EIP-2612 permit on Base that approves Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`) to move that payment's amount of that token from the wallet, the amount the payment contract accepts, and the facilitator submits it with the payment and pays its gas. Permit2 moves only what the payment's own signature allows: a Permit2 authorization for that payment's amount, the ceiling every cap holds against. Each payment from a wallet that has not approved Permit2 itself carries its own permit when its Permit2 allowance is short (a settle below the ceiling can leave enough for a cheaper next call, which then carries none); a wallet that approves Permit2 once from its own wallet signs none. The permit is signed for any Base `upto` offer whose 402 declares that sponsoring, Agent402's own routes and, through `pay.fetch`, other sellers'; its spender is always Permit2, whoever the seller is. To revoke what an approval leaves, set the token's allowance for Permit2 to 0 with an approve transaction from the wallet, which needs a little ETH on Base for gas. The package signs no `approve()` transaction. It reads the allowance and the permit nonce from Base's public RPC (`https://mainnet.base.org`), or from the RPC named in `AGENT402_BASE_RPC_URL` (read on every `upto` payment that offers the permit; a keyed URL is fine, since it is redacted like a key and never printed). When the allowance cannot be read, no permit is signed and the Permit2 authorization is signed alone; when the nonce cannot be read, the call fails with a sentence naming `AGENT402_BASE_RPC_URL`, and nothing is signed or sent. Sponsored payments from one wallet run one at a time in this process: a parallel call that needs a permit waits until the paid call before it ends, and a call that needs none does not wait. On a call to the hosted server (the default `https://agent402.tools`), a sponsored payment refused for a short Permit2 allowance (`permit2_allowance_required`, on a 402 or a 412) is paid one more time, after at most 2 seconds for the permit nonce to read fresh, with a fresh read and a fresh signature; the refused payment's amount stays held against the caps until its authorization expires unused, so the second is signed only when every cap, `AGENT402_MAX_PER_CALL` included, holds both, and a second refusal ends the call. On any other host, that refusal ends the call and the payment stays held against the caps for the session. A seller that reports no approval is answered in words. A 402 that offers only schemes this package does not sign is refused before anything is signed, naming the schemes offered and the ones signed here, and `payment.info` with `calls` marks such a route `payableHere: false`.
- Since 0.13.15 the server's requests to the catalog and to sellers (catalog reads, the 402 and the paid retry) refuse a TLS chain through one of the intermediate CAs listed in `networks.js` (keys reported recoverable in Mozilla bug 2083449), keyed on each certificate's SubjectPublicKeyInfo hash, on a dedicated dispatcher. With a proxy or custom dispatcher installed, requests go out through it unchanged.
- **Slow routes run as jobs** (since 0.13.17): a paid call to a route the catalog marks slow carries `Prefer: respond-async`, answers `202` with a job link, and the server polls `GET /api/jobs/{id}` (free), waiting `Retry-After` seconds between polls, until the answer is ready, reading the job's `state` and falling back to its `status`. The x402 payment settles only on the delivered answer. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days. A caller that sends a `progressToken` gets `notifications/progress` from the job's stage, steps and ETA. A job still running when `AGENT402_ASYNC_TIMEOUT_MS` ends comes back with its `jobUrl` instead.
- Proof-of-work challenges are solved on a worker thread, so the server keeps answering while it searches, and a challenge asking for more than 28 bits (the most an Agent402 server asks) is refused rather than searched (since 0.14.0).
- `catalog.search` returns at most 25 results (`limit`, default 10); `catalog.call` and `router.execute` take `params` as an object or as a JSON string of one, for hosts that serialize nested arguments (since 0.14.0).
- Every listed tool has a title for a person (the catalog's name for the tool, not its slug), a description that leads with when to use it ("Use when ..."), and all four annotation hints. The catalog lookups, `payment.info`, `server.describe`, `sellers.list` and `pay.receipts` are read-only (`payment.info` is open-world: it reads the wallet's balance from the chain); `catalog.call`, `router.execute`, `decide.execute` and `pay.fetch` can run a tool that writes, deletes or buys, so they are marked destructive, as is `memory.write`.
- A JSON answer's text block is the same JSON as its `structuredContent`, written compact. `catalog.find` returns its ranked matches as `results`. Each row says with `free` and `freeVia` whether the tool runs free through proof-of-work. `matches`, the list's earlier name here, is kept in `structuredContent` only, as a deprecated alias.
- Each `tools/list` entry carries its definition's fingerprint in `_meta["tools.agent402/fingerprint"]`: sha256 over the RFC 8785 canonical JSON of its `name`, `title`, `description`, `inputSchema`, `outputSchema` and `annotations`, plus `price` (as `/api/pricing` writes it) for a priced tool. The hosted connector computes it the same way, so the same definition has the same value on both. Pin it when you approve a tool and review the tool again when it changes. `catalog.search` states how many tools are loaded, so its fingerprint also changes with that number.
- At start, a wallet key that does not parse is named in the log (never printed) instead of being reported as a configured wallet.
- TypeScript: `index.d.ts` types the configuration (`Agent402McpEnv`) and the tools' `structuredContent` (`CatalogSearchResult`, `CatalogFindResult`, `PaymentInfoResult`, ...) for code that drives this server through an MCP client.
- `payment.info` tells the model which mode it's in and what a wallet or a credits key would unlock.
- `server.describe` returns orientation (flagship-first tools, install one-liners, free vs paid, discovery URLs). Call it first.
- `sellers.list` returns the live leaderboards - `wire: "x402"` (default) ranks x402 sellers settling the most USDC (primarily on Base) in the last ~24h from on-chain transfers; `wire: "mpp"` ranks live-verified MPP sellers by inbound USDC.e transfers on Tempo. Free to call (no payment, no proof-of-work). Useful for agents discovering the wider x402 / MPP economy beyond this single service's catalog. The text answer is one lead line, then the JSON inside a code fence no seller string can close; each outside seller's own words (name, description and the like) sit in a `sellerProvided` object marked `untrusted: true` with a fixed note, and every outside seller's row carries `untrustedContent: true`.
- `router.execute` (formerly `route_and_execute`, still accepted) reaches tools **outside** this catalog in one call: give it a `task` description and Agent402 resolves a proven external x402 seller (one with real on-chain settled volume), buys the result from that seller and sells it to you, marked `untrustedContent`. Wallet-only. Flat price, cheapest covering tier chosen from `maxUsd`:

  | Underlying seller price | Fee | Route |
  | --- | --- | --- |
  | ≤ $0.005 | $0.01 | `POST /api/route/execute` |
  | ≤ $0.04 | $0.05 | `POST /api/route/execute-plus` |
  | ≤ $0.10 | $0.12 | `POST /api/route/execute-mid` |
  | ≤ $0.50 | $0.55 | `POST /api/route/execute-max` |
  | ≤ $3.00 | $3.30 | `POST /api/route/execute-pro` |

  A tool priced above the tier's ceiling returns a self-correcting 409 naming its direct route.
- **Report products** are catalog slugs like any other, so `catalog.call` runs them with a wallet or a credits key: `research` ($0.60), `research-pro` ($0.85), `research-max` ($1.10), `market-brief` ($0.85), `dossier` ($0.85), `dossier-max` ($1.10), `fund-report` ($0.60), `fund-report-max` ($0.85), `domain-audit` ($0.60), `domain-audit-pro` ($0.85), `token-risk` ($0.60), `token-risk-pro` ($0.85), `token-brief` ($0.60, on a server that sets `RUGCHECK_TOOLS=on`), `recall-report` ($0.60), `insider-report` ($0.60), `filing-report` ($0.85), `ticker-pack` ($2.00); the live figures are always at https://agent402.tools/api/pricing. The same reports are sold to people by card at https://agent402.tools/reports for $2 to $5 depending on depth: the card price includes payment processing, and an agent paying per call pays the lower tool price for the same report. The recurring monitors (domain, SEC filing, token, fund, recall, insider, IPO, research - $5/month) are at https://agent402.tools/monitors.
- **A report behind a server switch**: a server started with `CONTRACTOR_REPORT=on` also lists `contractor-report`, a model-backed report of one company's US federal awards (`{ recipient }`: a name or a 12-character UEI); `catalog.search` and `catalog.call` show it only there, at the price that server's `/api/pricing` lists. Without the switch it is not listed and a call is answered as not offered.

## Workflows (skill packs)

For jobs that no single tool covers (e.g. "audit a domain", "build a stock
brief"), Agent402 ships curated multi-tool **skill packs**. They're surfaced
as standard MCP **prompts**, so any MCP-aware client picks them up
automatically:

- `prompts/list` returns each pack with typed arguments.
- `prompts/get { name: "<slug>", arguments: { … } }` returns the rendered
  task template - a Claude-ready plan with the chosen tools wired in.
- `catalog.search` also surfaces matching workflows alongside individual tools,
  so a task-shaped query points the agent at the right plan, not just the
  raw tools.

## MCP Registry

Published for the [official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=tools.agent402/agent402) under `tools.agent402/agent402`, a name the registry verifies against the agent402.tools domain. The earlier name stays resolvable there and is being marked deprecated with a pointer to this one. Installs are unchanged: `npx agent402-mcp` and the hosted connector read no registry name.

## Test

From the repo root: `node mcp/test.js` (boots a local paywalled instance and drives the MCP server with a real client; the proof-of-work path settles real challenges).

## Legal

Use of the hosted instance at agent402.tools is subject to its [Terms of Service](https://agent402.tools/terms) (acceptable-use policy included) and [Privacy Policy](https://agent402.tools/privacy). This package is MIT-licensed; the hosted server is AGPL-3.0. Both are provided as-is without warranty, and self-hosted deployments are their operator's responsibility.

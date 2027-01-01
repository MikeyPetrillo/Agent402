# agent402-structured-tools (Python)

Turn [Agent402](https://agent402.tools)'s catalog of 500+ pay-per-call tools
and skill packs into structured tools for Python agents, for use with LangChain.

Works with LangChain for Python (`langchain-core`). Agent402 is not affiliated with or endorsed by LangChain.

Formerly `agent402-langchain`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://agent402.tools/what-is-x402) and [MPP](https://agent402.tools/what-is-mpp) (Machine Payments Protocol). Every wallet-paid endpoint answers both on the same 402; this package pays with a prepaid credits key bought by card, or from a wallet through the `x402_fetch` callable you pass (both below).

Pure-CPU tools (hashing, encoding, QR, markdown, JSON, readability…) are **free**
via built-in proof-of-work - no wallet, no API keys. Live-data tools (market
data, web search, EDGAR, on-chain) are paid: from a prepaid credits key bought by
card, or in USDC from a wallet.

> **Breaking in 1.0.0:** the error code `"WALLET_REQUIRED"` is now `"PAYMENT_SETUP_REQUIRED"`. See [When a call fails](#when-a-call-fails).

## Quickstart

```bash
pip install "agent402-structured-tools[langchain]" langchain langchain-openai
```

```python
import os

from agent402_structured_tools import Agent402Toolkit
from langchain.agents import create_agent

# A credits key, bought by card, pays the paid tools (search, browser, documents).
# With no key set, the free tools still run, on proof-of-work.
# return_errors: too little balance or a refused input is the tool's result, so the model reads why.
toolkit = Agent402Toolkit(credits_key=os.environ.get("AGENT402_CREDITS_KEY"), return_errors=True)
agent = create_agent("openai:gpt-6-luna", tools=toolkit.get_tools())   # or any chat model

result = agent.invoke({"messages": [{"role": "user", "content": "Search the web for the x402 payment protocol and summarize what it does"}]})
print(result["messages"][-1].text)
```

It exposes **four meta-tools** rather than 500+ individual ones (frameworks and
LLMs both choke on thousands of tools):

| Tool | What it does |
| --- | --- |
| `agent402_find` | Resolve a task description to the best tool (slug, price, schema, example) |
| `agent402_route` | Cross-seller x402 router across the sellers Agent402 indexes |
| `agent402_call` | Call a tool by slug - auto-pays via proof-of-work (free), or from your credits key or wallet (paid) |
| `agent402_about` | The service manifest (identity, payment options, trust signals) |

## Paid tools by card: a credits key

No wallet is needed to pay. A prepaid credits key (`a402_...`), bought by card at
https://agent402.tools/credits (that page says whether new keys are on sale), pays
most paid tools, the ones on Agent402's own services:

```python
toolkit = Agent402Toolkit(credits_key=os.environ["AGENT402_CREDITS_KEY"])
```

With `credits_key` left out, the `AGENT402_CREDITS_KEY` environment variable is
read when no wallet option (`x402_fetch`, `x402_client`, `mpp_client`) is
passed; `credits_key=None` reads neither. Spaces, quotes and a leading `Bearer `
around a pasted key are dropped; any other malformed key raises a `ValueError` at
construction. The key is sent as `Authorization: Bearer` to `base_url` only, on
a request that never follows a redirect. The spending caps count a credits call
like a wallet call. A failed call holds nothing against them when its answer states
`"charged": false`, or says so in plain words. A balance too low for a call is refused with the balance, where to
top up and the balance page (https://agent402.tools/credits/account). Routes that buy from an outside seller need a wallet.

Is the key valid, and what is left on it? This is free:

```python
from agent402_structured_tools import credits_balance
print(credits_balance()["message"])   # reads AGENT402_CREDITS_KEY, or pass credits_key
```

A slow tool (research, for example) runs as a job: it is asked for once, paid once,
and polled until its answer is ready, for up to `async_timeout_seconds` (15 minutes unless
you set it). A job that outlives that is `ASYNC_JOB_PENDING`; the same call made
again with the same toolkit collects the answer without paying a second time.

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

## When a call fails

A failed call raises an `Agent402Error`. Branch on `e.code`, not on the message; `e.status`, `e.reason`,
`e.body`, `e.slug`, `e.retry_after_seconds` and `e.paid` (`False`: nothing was paid; `"unknown"`: a payment was
sent and its outcome is not known) say the rest. The codes are the ones `agent402-client` uses:

| `code` | Class | What happened |
|---|---|---|
| `INSUFFICIENT_FUNDS` | `InsufficientFundsError` | The paying wallet holds too little for this call. `needs` names the network, the asset and the amount. |
| `PAYMENT_REFUSED` | `PaymentRefusedError` | Another HTTP 402. `reason` says why: from a credits key, `unknown` (the key is not recognized), `insufficient` (its balance is too low), a limit set on it, or a tool that takes a wallet only. |
| `PAYMENT_SETUP_REQUIRED` | `WalletRequiredError`, `PaymentSetupRequiredError` | `e.code` is `PAYMENT_SETUP_REQUIRED` when a tool needs a way to pay. A credits key, bought by card, pays for most paid tools. A few take only a wallet. **Breaking in 1.0.0:** `e.code` was `"WALLET_REQUIRED"`. Code that compares `e.code` with the string `"WALLET_REQUIRED"` stops matching once you update: compare with `"PAYMENT_SETUP_REQUIRED"`. With `return_errors=True`, `error["code"]` in the result changed the same way. Code that checks `isinstance(e, WalletRequiredError)` keeps working. The old string is on the error as `e.legacy_code`. |
| `BAD_INPUT` | `BadInputError` | The server refused the input. |
| `UNKNOWN_TOOL` | `UnknownToolError` | The catalog has no tool with that slug. |
| `SPENDING_LIMIT` | `SpendingLimitError` | One of your caps refused the call. `limit` names it. |
| `ASYNC_JOB_PENDING` | `AsyncJobPendingError` | A slow tool is still running. `job_url` is its link. |
| `SERVER_ERROR` | `ServerError` | The server failed (HTTP 500 and above). |

The other codes are `RATE_LIMITED` (HTTP 429), `REQUEST_FAILED` (another error status), `PAYMENT_REDIRECT`, `RESPONSE_TOO_LARGE`,
`NETWORK_ERROR` (no answer arrived, or not all of one; the message names the host tried and, when a payment may have left, says until when the same call can be made again for that answer without a second charge) and `CALL_FAILED`.
Every class is still the built-in error it was before (`RuntimeError`, `ValueError` for an unknown tool,
`requests.ConnectionError` for no answer).

With `return_errors=True` (on `Agent402Toolkit` or `agent402_tool_specs`) a failed call is the tool's result
instead, `{"ok": False, "error": {"code", "message", "status", "reason", "paid", "nextStep", ...}}`, so the
model reads what went wrong and what to do. `tool_error_result(e)` builds the same from an error you caught.

## Paid tools from a wallet

Pass `x402_fetch` - a callable with the `requests`-style signature
`(method, url, **kwargs) -> requests.Response` that signs the USDC payment:

```python
toolkit = Agent402Toolkit(base_url="https://agent402.tools", x402_fetch=my_signed_fetch,
                          x402_client=my_x402_client)
```

The callable is passed `allow_redirects=False`: a paid call never follows a
redirect, and one is refused with the origin it pointed to, so point `base_url`
at the address that serves the routes directly.

Without it, calling a paid tool raises a clear error naming what's needed;
the free proof-of-work tier keeps working regardless.

**Spending caps.** `max_per_call_usd` (default 5, the same default as the JS
client; `0` or `"off"` turns it off) and `daily_limit_usd` (opt-in, over a
rolling 24 hours) hold paid calls through `x402_client`, the x402 SDK client
your `x402_fetch` signs with, which holds the caps to the amount signed. With a
cap set, a 402 with no signer for it is refused:

- **With `x402_client`, the caps bound the amount signed.** The toolkit
  registers a policy on that client that drops every payment option it cannot
  price, that asks more than the caps leave, or that asks to stay valid for
  more than a day (`MAX_VALIDITY_SECONDS`); a hook, run before each payment is
  created, that refuses the selected option on the same terms and otherwise
  holds the signed amount against the daily total; and a hook, run after the
  payment is created, that refuses a payload whose signed expiry is more than
  a day away and otherwise confirms the held amount as spent (an amount held
  for a payment that was never built is given back). The client must offer
  `register_policy`, `on_before_payment_creation` and
  `on_after_payment_creation` (the x402 SDK has all three from 2.0.0); one
  without them raises `TypeError` when the toolkit is built. When the client
  takes failure hooks (`on_payment_creation_failure`), the toolkit registers one
  that re-raises every creation error and, where the SDK keeps those hooks in
  a list, moves it ahead of the others, so a payment that did not pass the
  after-creation check is not recovered. A call that signs more than
  once (a seller answering the paid retry with another 402) is held to
  `max_per_call_usd` by its total and counts once in the daily total. Every
  payment that client signs counts, made through the toolkit or not.
  The toolkit pays over x402 itself: it sends the request, reads that 402, has
  your client sign one payment option and sends the request with it. The 402
  that is priced is the one that is paid.
- **With `mpp_client`, MPP is paid inside the same caps.** Pass an MPP
  signer: an object with `create_credential(challenge)` (or a callable) that is
  given the `WWW-Authenticate` value of one challenge and returns the
  `Authorization` value. The toolkit prices the 402's MPP charge and checks it
  against what the caps leave before it hands the signer that one challenge,
  so a push-mode signer is called only for a charge within what the caps
  leave, and a credential that names another challenge or amount is not sent.
  Only a `tempo` or `evm` charge in a known dollar asset is paid this way; a session or another method is refused before anything is signed.
- **Under a cap, only `x402_client` and `mpp_client` pay; `x402_fetch` is not handed a paid call.** It sends its own request
  and pays what that one asks, which the toolkit does not read, and an MPP push
  payment is broadcast before any header leaves. So a 402 with no signer for
  it is refused with `SpendingLimitError` before any payment is sent, its
  `reason` `"x402-client-required"`, `"mpp-client-required"` or
  `"payment-client-required"` (both) and its message naming exactly what to
  pass. The default $5 ceiling counts as a cap. An unpaid 2xx
  answer (a free-mode server) is still used with nothing paid. A notice saying
  so is printed once per process. With the caps off (`max_per_call_usd=0` or
  `"off"`, and `daily_limit_usd` unset), `x402_fetch` pays what its own 402
  asks.

A refusal raises `SpendingLimitError` (its `limit` names the cap) and nothing
is paid:

```python
toolkit = Agent402Toolkit(x402_fetch=my_signed_fetch, x402_client=my_x402_client,
                          mpp_client=my_mpp_signer, max_per_call_usd=0.05, daily_limit_usd=2)
```

A proof-of-work challenge above 28 bits (`MAX_POW_DIFFICULTY`) is refused
before any work.

## Signed receipts

Pass `with_receipt=True` (`Agent402Toolkit(with_receipt=True)` or
`agent402_tool_specs(with_receipt=True)`) and `agent402_call` returns
`{"result", "receipt", "paymentResponse", "paymentReceipt", "request", "cached", "bodySha256"}`
in place of the answer alone: `receipt` is the `Agent402-Receipt` header of
the delivered answer (a compact JWS; `None` when the server signed none, as on
an unpaid call), `paymentResponse` the decoded x402 settlement (`None` on
another rail), `request` the method, path and body the receipt's digest
covers, and `bodySha256` the sha256 of the answer's bytes as delivered, which
a valid receipt's `responseSha256` equals. These are the fields of
`agent402-client`'s `callWithReceipt`, as plain JSON values. It is off by
default, so the model sees the answer as before.

## Without LangChain

`agent402_tool_specs()` returns the same four entries as framework-agnostic dicts
(`name`, `description`, JSON Schema, and a plain `execute` callable) - no
langchain-core needed.

MIT © Havok Holdings LLC · [github.com/MikeyPetrillo/Agent402](https://github.com/MikeyPetrillo/Agent402)

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

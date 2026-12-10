# agent402-structured-tools (Python)

Turn [Agent402](https://agent402.tools)'s catalog of 500+ pay-per-call tools
and skill packs into structured tools for Python agents, for use with LangChain.

Works with LangChain for Python (`langchain-core`). Agent402 is not affiliated with or endorsed by LangChain.

Formerly `agent402-langchain`: the same API under a new name. Change the dependency and the import specifier; nothing else changes.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://agent402.tools/what-is-x402) and [MPP](https://agent402.tools/what-is-mpp) (Machine Payments Protocol). Every paid endpoint answers both on the same 402; this package pays wallet-only tools through the `x402_fetch` callable you pass (below).

Pure-CPU tools (hashing, encoding, QR, markdown, JSON, readability…) are **free**
via built-in proof-of-work - no wallet, no API keys. Live-data tools (market
data, web search, EDGAR, on-chain) are wallet-only and settle in USDC.

```bash
pip install "agent402-structured-tools[langchain]"
```

```python
from agent402_structured_tools import Agent402Toolkit

toolkit = Agent402Toolkit(base_url="https://agent402.tools")
tools = toolkit.get_tools()   # four meta-tools your agent can call
```

It exposes **four meta-tools** rather than 500+ individual ones (frameworks and
LLMs both choke on thousands of tools):

| Tool | What it does |
| --- | --- |
| `agent402_find` | Resolve a task description to the best tool (slug, price, schema, example) |
| `agent402_route` | Cross-seller x402 router across the sellers Agent402 indexes |
| `agent402_call` | Call a tool by slug - auto-pays via proof-of-work (free) or your x402 fetch (paid) |
| `agent402_about` | The service manifest (identity, payment options, trust signals) |

## Paid (wallet-only) tools

Pass `x402_fetch` - a callable with the `requests`-style signature
`(method, url, **kwargs) -> requests.Response` that signs the USDC payment:

```python
toolkit = Agent402Toolkit(base_url="https://agent402.tools", x402_fetch=my_signed_fetch,
                          x402_client=my_x402_client)
```

The callable is passed `allow_redirects=False`: a paid call never follows a
redirect, and one is refused with the origin it pointed to, so point `base_url`
at the address that serves the routes directly.

Without it, calling a wallet-only tool raises a clear error naming what's needed;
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

## Without LangChain

`agent402_tool_specs()` returns the same four entries as framework-agnostic dicts
(`name`, `description`, JSON Schema, and a plain `execute` callable) - no
langchain-core needed.

MIT © Havok Holdings LLC · [github.com/MikeyPetrillo/Agent402](https://github.com/MikeyPetrillo/Agent402)

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

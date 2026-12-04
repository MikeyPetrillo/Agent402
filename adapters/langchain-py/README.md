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
rolling 24 hours) hold paid calls, with or without `x402_client`, the x402 SDK
client your `x402_fetch` signs with. Passing it (recommended) holds the caps to
the amount signed; without it they hold to the amount the call's 402 quotes:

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
  that is priced is the one that is paid, and `x402_fetch` is not used, so no
  MPP charge is paid in that call. To pay over MPP instead, leave
  `x402_client` out. `x402_fetch` is still used for a 402 that offers nothing
  your client can sign inside the caps and whose MPP challenges fit them.
- **Without `x402_client`, the caps hold to the amount the call's 402
  quotes.** A capped paid call first reads its 402 unpaid and is held to the
  dearest payment option it names, x402 accepts and MPP challenges alike
  (priced from a table of known assets; a Tempo challenge from Tempo's dollar
  tokens). A 402 with an option that cannot be priced, or a quote over what
  the caps leave, is refused before `x402_fetch` is used; a quote that fits
  counts against the caps, and an unpaid 2xx answer is used with nothing
  paid. `x402_fetch`
  then sends its own request and pays what that one asks: the check is evidence
  about the request it read and cannot bound the next one, so use this mode
  with servers you trust. A notice recommending `x402_client` is printed once per process. With
  the caps off (`max_per_call_usd=0` or `"off"`, and `daily_limit_usd`
  unset), `x402_fetch` pays what its own 402 asks.

A refusal raises `SpendingLimitError` (its `limit` names the cap) and nothing
is paid:

```python
toolkit = Agent402Toolkit(x402_fetch=my_signed_fetch, x402_client=my_x402_client,
                          max_per_call_usd=0.05, daily_limit_usd=2)
```

A proof-of-work challenge above 28 bits (`MAX_POW_DIFFICULTY`) is refused
before any work.

## Without LangChain

`agent402_tool_specs()` returns the same four entries as framework-agnostic dicts
(`name`, `description`, JSON Schema, and a plain `execute` callable) - no
langchain-core needed.

MIT © Havok Holdings LLC · [github.com/MikeyPetrillo/Agent402](https://github.com/MikeyPetrillo/Agent402)

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

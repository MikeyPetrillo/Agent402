# agent402-worker-functions (Python)

[Agent402](https://agent402.tools) as a **worker and function set** for use with
the GAME framework's Python SDK (`game-sdk`): give a GAME agent 500+ pay-per-call
web tools through four catalog functions plus the flagship tools, paid
underneath; the pure-CPU tools are free via proof-of-work.

Works with the GAME framework (`game-sdk` 0.1.5). Agent402 is not affiliated with or endorsed by Virtuals Protocol.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://x402.org) and MPP.

The JavaScript package of the same name is on npm: [`agent402-worker-functions`](https://www.npmjs.com/package/agent402-worker-functions).

## Install

```bash
pip install "agent402-worker-functions[game]"
```

The `game` extra pins `game-sdk==0.1.5`. Without it, `agent402_function_specs()`
still works and needs only `requests`.

## Quick start (no key, no wallet)

Run a local server in free mode from a checkout of the Agent402 repository
(`FREE_MODE=true PORT=3000 node src/server.js`), then save this as
`quickstart.py` and run `python quickstart.py`. It drives the functions exactly
as a GAME worker does, with no GAME API key:

```python
import json
from agent402_worker_functions import agent402_functions

fns = {f.fn_name: f for f in agent402_functions(base_url="http://localhost:3000", slugs=[])["functions"]}

found = fns["agent402_find"].execute(fn_id="1", args={"task": {"value": "sha256 hash of a string"}})
print(found.action_status.value, json.loads(found.feedback_message)["results"][0]["slug"])

hashed = fns["agent402_call"].execute(fn_id="2", args={
    "slug": {"value": "hash"},
    "params": {"value": json.dumps({"text": "hello world", "algo": "sha256"})},
})
print(hashed.action_status.value, json.loads(hashed.feedback_message)["hex"])
```

It prints `done hash`, then `done` and the SHA-256 of `hello world`, paid by
proof-of-work.

## Use with a GAME agent

```python
import os
from game_sdk.game.agent import Agent
from agent402_worker_functions import agent402_worker_config

worker = agent402_worker_config()   # free tier; see "Paying" for wallet-only tools
agent = Agent(
    api_key=os.environ["GAME_API_KEY"],
    name="Researcher",
    agent_goal="Answer questions with live web data",
    agent_description="Finds and runs Agent402 tools",
    get_agent_state_fn=lambda result, state: {},
    workers=[worker],
)
agent.compile()
agent.step()
```

| Function | Wallet | What it does |
|---|---|---|
| `agent402_search` | no | List catalog tools whose name, slug, category or description contain every word of a query. A capped list says so (`matched`, `returned`, `truncated`, `complete`). Free. |
| `agent402_find` | no | Resolve a task to the best-matching tools: slug, price, whether a wallet is needed, input schema and a ready example. Free. |
| `agent402_call` | per tool | Run a tool by slug with its input as a JSON object. Free-tier tools are paid with a few seconds of proof-of-work; wallet-only tools over x402 through your `x402_fetch`. Returns the tool's JSON. |
| `agent402_about` | no | What Agent402 is, how it is paid, live tool counts, and this worker's spend. Free. |
| `agent402_<flagship>` | per tool | One function per flagship tool the server lists (for example `agent402_weather_current`, `agent402_render`), its input fields as arguments. A flagship the server does not list is skipped and named in `skipped`. |

GAME hands arguments as text; each one is read into the type the tool's input
schema names. A value that does not read fails before any call and names the
argument. Every function returns `(status, feedback, info)`; a failure carries
`info["errorCode"]` (`invalid_parameters`, `spend_limit`, `payment_required`,
`upstream_error`). The worker's state carries its spend and ceilings
(`agent402.spending`).

## Paying for wallet-only tools

Use a fresh spending key made for this agent alone, generated on your own
machine, and hold only a small USDC balance on Base in it. Pass `x402_fetch`, a
callable with the requests-style signature `(method, url, **kwargs) ->
requests.Response` that signs the x402 payment with that key:

```python
worker = agent402_worker_config(x402_fetch=my_signed_fetch, x402_client=my_x402_client,
                                max_per_call_usd=0.05, daily_limit_usd=1)
```

| Option | Default | Meaning |
|---|---|---|
| `base_url` | `https://agent402.tools` | self-hosters point this at their own instance |
| `x402_fetch` | | your signing fetch; pays wallet-only tools over x402 |
| `x402_client` | | the x402 SDK client, so the ceilings hold to the amount it signs; while a ceiling is set, an x402 offer without it is refused |
| `mpp_client` | | an MPP signer (`create_credential(challenge)` or a callable), so an MPP charge is paid inside the ceilings; while a ceiling is set, an MPP offer without it is refused |
| `max_per_call_usd` | `5` | the most one call may sign, summed over its payments; `0` or `off` turns it off |
| `daily_limit_usd` | | the most the worker's rolling 24-hour total may reach, counted the same way |
| `slugs` | the flagship tools | catalog tools to expose as their own functions; `[]` for none |

The ceilings hold paid calls through `x402_client`, the x402 SDK client your
`x402_fetch` signs with, which holds them to the amount signed. With a ceiling
set, a 402 with no signer for it is refused:

- **With `x402_client`, the ceilings bound the amount signed.** The worker
  registers a policy on that client that drops every payment option it cannot
  price, that asks more than the ceilings leave, or that asks to stay valid for
  more than a day (`MAX_VALIDITY_SECONDS`); a hook, run before each payment is
  created, that refuses the selected option on the same terms and otherwise
  holds the signed amount against the daily total; and a hook, run after the
  payment is created, that refuses a payload whose signed expiry is more than
  a day away and otherwise confirms the held amount as spent (an amount held
  for a payment that was never built is given back). The client must offer
  `register_policy`, `on_before_payment_creation` and
  `on_after_payment_creation` (the x402 SDK has all three from 2.0.0); one
  without them raises `TypeError` when the worker is built. When the client
  takes failure hooks (`on_payment_creation_failure`), the worker registers one
  that re-raises every creation error and, where the SDK keeps those hooks in
  a list, moves it ahead of the others, so a payment that did not pass the
  after-creation check is not recovered. A call that signs more than
  once (a seller answering the paid retry with another 402) is held to
  `max_per_call_usd` by its total and counts once in the daily total. Every
  payment that client signs counts, made through the worker or not.
  The worker pays over x402 itself: it sends the request, reads that 402, has
  your client sign one payment option and sends the request with it. The 402
  that is priced is the one that is paid.
- **With `mpp_client`, MPP is paid inside the same ceilings.** Pass an MPP
  signer: an object with `create_credential(challenge)` (or a callable) that is
  given the `WWW-Authenticate` value of one challenge and returns the
  `Authorization` value. The worker prices the 402's MPP charge and checks it
  against what the ceilings leave before it hands the signer that one challenge,
  so a push-mode signer is called only for a charge within what the ceilings
  leave, and a credential that names another challenge or amount is not sent.
  Only a `tempo` or `evm` charge in a known dollar asset is paid this way; a session or another method is refused before anything is signed.
- **Under a ceiling, only `x402_client` and `mpp_client` pay; `x402_fetch` is not handed a paid call.** It sends its own request
  and pays what that one asks, which the worker does not read, and an MPP push
  payment is broadcast before any header leaves. So a 402 with no signer for
  it is refused with `SpendingLimitError` before any payment is sent, its
  `reason` `"x402-client-required"`, `"mpp-client-required"` or
  `"payment-client-required"` (both) and its message naming exactly what to
  pass. The default $5 ceiling counts as a cap. An unpaid 2xx
  answer (a free-mode server) is still used with nothing paid. A notice saying
  so is printed once per process. With the ceilings off (`max_per_call_usd=0` or
  `"off"`, and `daily_limit_usd` unset), `x402_fetch` pays what its own 402
  asks.

A paid request never follows a redirect. On Agent402's x402 routes a payment settles only on a
delivered answer. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

## Verified against the real SDK

`python3 test.py` boots a free-mode server on a free port (or uses the one
`AGENT402_BASE_URL` names) and drives the functions through the SDK's own
`Function.execute` with `game-sdk==0.1.5`: find, call by proof-of-work, a
per-slug function, a malformed argument, about, and the `WorkerConfig`. A
loopback stub serves wallet-only routes, so the no-wallet refusal, the
refusal without `x402_client` and both ceilings are checked with nothing sent anywhere else. Under CI a missing
`game-sdk` fails the test.

## License

This package is **MIT** (Havok Holdings LLC) - see the [LICENSE](LICENSE) in this directory. It lives in the Agent402 monorepo, whose **server** is AGPL-3.0; GitHub's repository-level license badge reports that one, not the package's. `game-sdk` is MIT; its own dependencies are `pydantic` (MIT), `requests` (Apache-2.0) and `typing-extensions` (PSF-2.0).

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

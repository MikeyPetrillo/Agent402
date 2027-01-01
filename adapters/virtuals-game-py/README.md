# agent402-worker-functions (Python)

[Agent402](https://agent402.tools) as a **worker and function set** for use with
the GAME framework's Python SDK (`game-sdk`): give a GAME agent 500+ pay-per-call
web tools through four catalog functions plus the flagship tools, paid
underneath; the pure-CPU tools are free via proof-of-work.

Works with the GAME framework (`game-sdk` 0.1.5). Agent402 is not affiliated with or endorsed by Virtuals Protocol.

> **Agent402 is the applied layer of [Agentic Finance](https://agent402.tools/agentic-finance)** - agents that pay and get paid on their own over the two open wires, [x402](https://x402.org) and MPP.

The JavaScript package of the same name is on npm: [`agent402-worker-functions`](https://www.npmjs.com/package/agent402-worker-functions).

> **Breaking in 1.0.0:** `info["agent402Code"]` `"WALLET_REQUIRED"` is now `"PAYMENT_SETUP_REQUIRED"`. See [When a call fails](#when-a-call-fails).

## Install

```bash
pip install "agent402-worker-functions[game]"
```

The `game` extra pins `game-sdk==0.1.5`. Without it, `agent402_function_specs()`
still works and needs only `requests`.

## Quick start (no key, no wallet)

Save this as `quickstart.py` and run `python quickstart.py`. It calls the
hosted service at `https://agent402.tools` (the default `base_url`) and drives
the functions exactly as a GAME worker does, with no GAME API key:

```python
import json
from agent402_worker_functions import agent402_functions

fns = {f.fn_name: f for f in agent402_functions(slugs=[])["functions"]}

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

Running your own server? Start it from a checkout of the Agent402 repository
(`FREE_MODE=true PORT=3000 node src/server.js`) and pass
`base_url="http://localhost:3000"`.

## Use with a GAME agent

```python
import os
from game_sdk.game.agent import Agent
from agent402_worker_functions import agent402_worker_config

worker = agent402_worker_config()   # free tier; see "Paying" for paid tools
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

| Function | Paid | What it does |
|---|---|---|
| `agent402_search` | no | List catalog tools whose name, slug, category or description contain every word of a query. A capped list says so (`matched`, `returned`, `truncated`, `complete`). Free. |
| `agent402_find` | no | Resolve a task to the best-matching tools: slug, price, what pays for it, input schema and a ready example. Free. |
| `agent402_call` | per tool | Run a tool by slug with its input as a JSON object. Free-tier tools are paid with a few seconds of proof-of-work; paid tools from your credits key, or over x402 through your `x402_fetch`. Returns the tool's JSON. |
| `agent402_about` | no | What Agent402 is, how it is paid, live tool counts, and this worker's spend. Free. |
| `agent402_<flagship>` | per tool | One function per flagship tool the server lists (for example `agent402_weather_current`, `agent402_render`), its input fields as arguments. A flagship the server does not list is skipped and named in `skipped`, and so is one a credits key does not pay for (`agent402_memory_read`, `agent402_memory_write`) when a credits key is the only payment. |

GAME hands arguments as text; each one is read into the type the tool's input
schema names. A value that does not read fails before any call and names the
argument. Every function returns `(status, feedback, info)`; a failure carries
`info["errorCode"]` (`invalid_parameters`, `spend_limit`, `payment_required`,
`unknown_tool`, `upstream_error`), and beside it `info["agent402Code"]` (the code every Agent402 package
uses: `PAYMENT_REFUSED`, `BAD_INPUT` and the others below), `status`, `reason` and `paid`. The worker's state carries its spend and ceilings
(`agent402.spending`).

## Paid tools by card: a credits key

No wallet is needed to pay. A prepaid credits key (`a402_...`), bought by card at
https://agent402.tools/credits (that page says whether new keys are on sale), pays
most paid tools, the ones on Agent402's own services:

```python
import os
from game_sdk.game.agent import Agent
from agent402_worker_functions import agent402_worker_config

worker = agent402_worker_config(credits_key=os.environ["AGENT402_CREDITS_KEY"])
agent = Agent(
    api_key=os.environ["GAME_API_KEY"],
    name="Researcher",
    agent_goal="Search the web for the x402 payment protocol and summarize what it does",
    agent_description="Finds and runs Agent402 tools",
    get_agent_state_fn=lambda result, state: {},
    workers=[worker],
)
agent.compile()
agent.step()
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
from agent402_worker_functions import credits_balance
print(credits_balance()["message"])   # reads AGENT402_CREDITS_KEY, or pass credits_key
```

A slow tool (research, for example) runs as a job: it is asked for once, paid once,
and polled until its answer is ready, for up to `async_timeout_seconds` (15 minutes unless
you set it). A job that outlives that is `ASYNC_JOB_PENDING`; the same call made
again with the same worker collects the answer without paying a second time.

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

A function never raises: it returns `failed`, a feedback the planner reads, and an `info` that names the failure.
`info["agent402Code"]` is one of these (the classes are exported for code that calls the client itself):

| `agent402Code` | Class | What happened |
|---|---|---|
| `INSUFFICIENT_FUNDS` | `InsufficientFundsError` | The paying wallet holds too little for this call. `needs` names the network, the asset and the amount. |
| `PAYMENT_REFUSED` | `PaymentRefusedError` | Another HTTP 402. `reason` says why: from a credits key, `unknown` (the key is not recognized), `insufficient` (its balance is too low), a limit set on it, or a tool that takes a wallet only. |
| `PAYMENT_SETUP_REQUIRED` | `WalletRequiredError`, `PaymentSetupRequiredError` | `info["agent402Code"]` is `PAYMENT_SETUP_REQUIRED` when a tool needs a way to pay. A credits key, bought by card, pays for most paid tools. A few take only a wallet. **Breaking in 1.0.0:** `info["agent402Code"]` was `"WALLET_REQUIRED"` for that failure. Code that compares it with the string `"WALLET_REQUIRED"` stops matching once you update: compare with `"PAYMENT_SETUP_REQUIRED"`. `info["errorCode"]` is still `payment_required`. For code that calls the client itself, `e.code` changed the same way: code that checks `isinstance(e, WalletRequiredError)` keeps working, and the old string is on the error as `e.legacy_code`. |
| `BAD_INPUT` | `BadInputError` | The server refused the input. |
| `UNKNOWN_TOOL` | `UnknownToolError` | The catalog has no tool with that slug. |
| `SPENDING_LIMIT` | `SpendingLimitError` | One of your caps refused the call. `limit` names it. |
| `ASYNC_JOB_PENDING` | `AsyncJobPendingError` | A slow tool is still running. `job_url` is its link. |
| `SERVER_ERROR` | `ServerError` | The server failed (HTTP 500 and above). |

The other codes are `RATE_LIMITED` (HTTP 429), `REQUEST_FAILED` (another error status), `PAYMENT_REDIRECT`, `RESPONSE_TOO_LARGE`,
`NETWORK_ERROR` (no answer arrived, or not all of one; the message names the host tried and, when a payment may have left, says until when the same call can be made again for that answer without a second charge) and `CALL_FAILED`.

## Paid tools from a wallet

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
| `x402_fetch` | | your signing fetch; pays paid tools over x402 |
| `x402_client` | | the x402 SDK client, so the ceilings hold to the amount it signs; while a ceiling is set, an x402 offer without it is refused |
| `credits_key` | `AGENT402_CREDITS_KEY` when no wallet option is passed | a prepaid credits key (`a402_...`) for Agent402's own services |
| `mpp_client` | | an MPP signer (`create_credential(challenge)` or a callable), so an MPP charge is paid inside the ceilings; while a ceiling is set, an MPP offer without it is refused |
| `max_per_call_usd` | `5` | the most one call may sign, summed over its payments; `0` or `off` turns it off |
| `daily_limit_usd` | | the most the worker's rolling 24-hour total may reach, counted the same way |
| `async_timeout_seconds` | `900` | the longest a slow tool is waited for |
| `slugs` | the flagship tools | catalog tools to expose as their own functions, paid ones included; `[]` for none. One that takes a wallet only (`creditsPay: false` in `GET /api/pricing`) prints a warning when a credits key is the only payment |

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

## Signed receipts

Pass `with_receipt=True` (`agent402_functions(with_receipt=True)`, or the same
on `agent402_function_specs` and `agent402_worker_config`) and a finished
call's `info`, the third value a function returns, carries `receipt`,
`paymentResponse`, `paymentReceipt`, `request`, `cached` and `bodySha256`:
`receipt` is the `Agent402-Receipt` header of the delivered answer (a compact
JWS; `None` when the server signed none, as on an unpaid call),
`paymentResponse` the decoded x402 settlement (`None` on another rail),
`request` the method, path and body the receipt's digest covers, and
`bodySha256` the sha256 of the answer's bytes as delivered, which a valid
receipt's `responseSha256` equals. These are the fields of `agent402-client`'s
`callWithReceipt`, as plain JSON values. The feedback the planner reads is the
answer, as before, and it is off by default.

## Verified against the real SDK

`python3 test.py` boots a free-mode server on a free port (or uses the one
`AGENT402_BASE_URL` names) and drives the functions through the SDK's own
`Function.execute` with `game-sdk==0.1.5`: find, call by proof-of-work, a
per-slug function, a malformed argument, about, and the `WorkerConfig`. A
loopback stub serves paid-only routes, so the no-wallet refusal, the
refusal without `x402_client` and both ceilings are checked with nothing sent anywhere else. Under CI a missing
`game-sdk` fails the test.

## License

This package is **MIT** (Havok Holdings LLC) - see the [LICENSE](LICENSE) in this directory. It lives in the Agent402 monorepo, whose **server** is AGPL-3.0; GitHub's repository-level license badge reports that one, not the package's. `game-sdk` is MIT; its own dependencies are `pydantic` (MIT), `requests` (Apache-2.0) and `typing-extensions` (PSF-2.0).

Calls to the hosted service at agent402.tools are subject to its [Terms of Service](https://agent402.tools/terms).

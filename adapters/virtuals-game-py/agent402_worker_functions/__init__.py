"""agent402-worker-functions (Python): Agent402 as a worker and function set for
use with the GAME framework's Python SDK (game-sdk).

Four catalog functions plus one function per flagship tool the server lists:

    agent402_search:  catalog tools whose text contains every query word (/api/pricing)
    agent402_find:    resolve a task to the best-matching tools          (/api/find)
    agent402_call:    run a tool by slug, paying underneath (proof-of-work free / x402 paid)
    agent402_about:   what the service is, live counts and this worker's spend

    from game_sdk.game.agent import Agent
    from agent402_worker_functions import agent402_worker_config

    worker = agent402_worker_config()          # free tier (proof-of-work), no wallet
    agent = Agent(api_key=..., name="Researcher", agent_goal="...", agent_description="...",
                  get_agent_state_fn=lambda r, s: {}, workers=[worker])

Pure-CPU tools settle for free via built-in proof-of-work. Wallet-only tools need
`x402_fetch=<callable>`: a function with the requests-style signature
`(method, url, **kwargs) -> requests.Response` that signs the x402 payment.

Spending ceilings: `max_per_call_usd` (5 by default; 0 or "off" turns it off)
and `daily_limit_usd` (opt-in, over a rolling 24 hours) need an x402 client.
Passing `x402_client=<the x402 SDK client x402_fetch signs with>` holds them to
the amount signed; with a ceiling set and no x402_client, a paid call
is refused (below). A policy registered on the client
drops every payment option it cannot
price, that asks more than the ceilings leave, or that asks to stay valid past MAX_VALIDITY_SECONDS (a day); a hook run
before each payment is created refuses the selected option on the same terms,
else holds the signed amount against the daily total; and a hook run after
creation refuses a payload whose signed expiry is past that ceiling, else
confirms the held amount as spent. When the client takes failure hooks, the
guard registers one that re-raises every creation error, and moves it ahead of
the client's other failure hooks where the SDK keeps them in a list, so a
payment the after-creation check did not pass is not recovered. The client must offer register_policy, on_before_payment_creation and
on_after_payment_creation (the x402 SDK has all three from 2.0.0); one without
them is refused with a TypeError when the worker is built. A call that signs more than once (a seller answering the
paid retry with another 402) is held to max_per_call_usd by its total and keeps
one entry in the daily total. Every payment that client signs counts, made
through this package or not.

With `x402_client` this package pays over x402 itself: it sends the request,
reads that 402, has the client sign one payment option and sends the request
with it. The 402 that is priced is the one that is paid. A client the x402
SDK's HTTP side does not wrap is asked for the payment directly, once.

With `mpp_client` (an MPP signer: an object with `create_credential(challenge)`
or a callable, given the WWW-Authenticate value of one challenge and returning
the Authorization value) this package pays MPP itself: the 402's charge is
priced and checked against what the ceilings leave before the signer is handed
that one challenge, so a push-mode signer, which broadcasts inside it, is never
called over a ceiling; a credential that names another challenge or amount is not
sent.

Under a ceiling `x402_fetch` is never used: its own request draws its own 402,
which this package does not read, and an MPP push payment is broadcast before
any header leaves. A capped 402 with no signer for it is refused with
SpendingLimitError before any payment is sent, its `reason`
"x402-client-required", "mpp-client-required" or "payment-client-required"
(both) and its message naming exactly what to pass. The default $5 ceiling
counts. An unpaid 2xx answer (a free-mode server) is still used with nothing
paid. A notice saying so is printed once per process. With the ceilings off
(max_per_call_usd=0 or "off", and daily_limit_usd unset), `x402_fetch` pays
what its own 402 asks.

`agent402_function_specs()` returns the same functions as plain dicts and needs
no framework package.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import inspect
import json as _json
import re
import secrets
import threading
import time
import warnings
from typing import Any, Callable, Optional
from urllib.parse import urlencode, urljoin, urlsplit

import requests

from ._shared import (
    UNSET as _UNSET, Agent402Error, AsyncJobPendingError, BadInputError, CallFailedError, InsufficientFundsError,
    NetworkError, OpenJobs, PaymentRedirectError, PaymentRefusedError, RateLimitedError, RequestFailedError, ResponseTooLargeError,
    ServerError, SpendingLimitError, UnknownToolError, WalletRequiredError, PaymentSetupRequiredError, PAYMENT_SETUP_REQUIRED, WALLET_REQUIRED, base_url_setting, credits_key_setting as _credits_key,
    LOST, UnreadCalls, credits_refusal, daily_limit_setting, error_of_answer, max_per_call_setting, network_error, next_step, read_credits_balance,
    said_of, tool_error_result, wants_job,
)

# The first x402 SDK release with register_policy and the before- and
# after-creation hooks the spending guard registers.
_MIN_X402 = "2.0.0"
__version__ = "1.0.0"
DEFAULT_BASE = "https://agent402.tools"
# The User-Agent product token that names this package on every request.
_USER_AGENT = f"agent402-worker-functions-py/{__version__}"
_TIMEOUT = 60
DEFAULT_MAX_PER_CALL_USD = 5.0
MAX_POW_DIFFICULTY = 28
_MAX_POW_TRIES_FACTOR = 64
_DAY_SECONDS = 24 * 60 * 60
# Most rows agent402_search and agent402_find return in one answer.
MAX_ROWS = 20
_PRICING_TTL_SECONDS = 600

# The hosted connector's flagship tools, by catalog slug (src/mcp-flagship.js
# FLAGSHIP_SLUGS; test.py holds the two lists equal). A slug the server does not
# list is skipped and named in `skipped`.
FLAGSHIP_SLUGS = (
    "pdf-to-markdown",
    "us-macro-series",
    "weather-current",
    "render",
    "stock-quote",
    "transcribe",
    "memory-read",
    "memory-write",
    "decide",
    "decide-execute",
)


class InputError(ValueError):
    """An argument that does not read as the type its schema names."""


def _per_call_ceiling(value: Any) -> Optional[float]:
    if value is None:
        return DEFAULT_MAX_PER_CALL_USD
    raw = value.strip().lower() if isinstance(value, str) else value
    if raw in ("off", 0, "0"):
        return None
    try:
        n = float(raw)
    except (TypeError, ValueError):
        n = float("nan")
    if n == n and n >= 0 and n != float("inf") and not isinstance(raw, bool):
        return n
    raise ValueError(f'max_per_call_usd {value!r} is not a USD amount, 0 or "off"')


def _optional_ceiling(name: str, value: Any) -> Optional[float]:
    if value is None or value == "off":
        return None
    try:
        n = float(value)
    except (TypeError, ValueError):
        raise ValueError(f'{name} {value!r} is not a USD amount or "off"')
    if not (n == n and n >= 0 and n != float("inf")) or isinstance(value, bool):
        raise ValueError(f'{name} {value!r} is not a USD amount or "off"')
    return n



# --- the amount a 402 quotes ------------------------------------------------
# The stablecoins each network settles on, with their on-chain decimals: the
# same table as known-assets.js in agent402-client (scripts/test-known-assets.js
# holds the two equal). An accept is priced from this table and the field its
# challenge's version signs, never from a decimals value the seller sends.
_KNOWN_ASSETS = _json.loads("""{
  "eip155:8453": [{"asset":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","decimals":6,"symbol":"USDC"}],
  "eip155:84532": [{"asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","decimals":6,"symbol":"USDC"}],
  "eip155:137": [{"asset":"0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359","decimals":6,"symbol":"USDC"}],
  "eip155:42161": [{"asset":"0xaf88d065e77c8cC2239327C5EDb3A432268e5831","decimals":6,"symbol":"USDC"}],
  "eip155:143": [{"asset":"0x754704Bc059F8C67012fEd69BC8A327a5aafb603","decimals":6,"symbol":"USDC"}],
  "eip155:42220": [{"asset":"0xcebA9300f2b948710d2653dD7B07f33A8B32118C","decimals":6,"symbol":"USDC"}],
  "eip155:43114": [{"asset":"0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E","decimals":6,"symbol":"USDC"}],
  "eip155:1329": [{"asset":"0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392","decimals":6,"symbol":"USDC"}],
  "eip155:10": [{"asset":"0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85","decimals":6,"symbol":"USDC"}],
  "eip155:5042": [{"asset":"0x3600000000000000000000000000000000000000","decimals":6,"symbol":"USDC"}],
  "eip155:57073": [{"asset":"0x2D270e6886d130D724215A266106e6832161EAEd","decimals":6,"symbol":"USDC","name":"USDC","version":"2"}],
  "eip155:56": [{"asset":"0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d","decimals":18,"symbol":"USD1","name":"World Liberty Financial USD","version":"1"},{"asset":"0xcE24439F2D9C6a2289f741120FE202248B666666","decimals":18,"symbol":"U","name":"United Stables","version":"1"}],
  "eip155:4663": [{"asset":"0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168","decimals":6,"symbol":"USDG"}],
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": [{"asset":"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v","decimals":6,"symbol":"USDC"}],
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": [{"asset":"4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU","decimals":6,"symbol":"USDC"}],
  "stellar:pubnet": [{"asset":"CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75","decimals":7,"symbol":"USDC"}],
  "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k": [{"asset":"31566704","decimals":6,"symbol":"USDC"}],
  "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=": [{"asset":"31566704","decimals":6,"symbol":"USDC"}]
}""")
_EVM_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")


def _known_asset(network: Any, asset: Any) -> Optional[dict]:
    if not isinstance(network, str) or not isinstance(asset, str) or not asset:
        return None
    for e in _KNOWN_ASSETS.get(network) or []:
        a = e["asset"]
        if (a.lower() == asset.lower()) if (_EVM_ADDRESS.fullmatch(a) and _EVM_ADDRESS.fullmatch(asset)) else a == asset:
            return e
    return None


def _accept_usd(accept: Any, version: Any = None) -> Optional[float]:
    """The USD value of one accept: the base-unit amount its version's signer
    signs (`amount` under v2, `maxAmountRequired` under v1) over the known
    decimals of its asset. None when any of that cannot be read, or when the
    two amount fields disagree."""
    if not isinstance(accept, dict):
        return None
    v2, v1 = accept.get("amount"), accept.get("maxAmountRequired")
    has = lambda x: x is not None and x != ""  # noqa: E731
    if has(v2) and has(v1) and str(v2) != str(v1):
        return None
    if version == 1:
        raw = v1
    elif version == 2:
        raw = v2
    elif version is None:
        raw = v2 if has(v2) else v1
    else:
        return None
    if isinstance(raw, bool) or not has(raw) or not re.fullmatch(r"\d+", str(raw)):
        return None
    entry = _known_asset(accept.get("network"), accept.get("asset"))
    if entry is None:
        return None
    if "name" in entry or "version" in entry:
        extra = accept.get("extra") if isinstance(accept.get("extra"), dict) else {}
        if extra.get("name") != entry.get("name") or extra.get("version") != entry.get("version"):
            return None
    return int(str(raw)) / 10 ** entry["decimals"]



# --- the amount a 402 quotes -------------------------------------------------
# With an x402_client the x402 SDK cannot drive here, a 402 x402_fetch pays is
# held to the dearest payment option its unpaid read names, each priced from
# the tables here.

# Tempo's dollar tokens (TIP-20, six decimals, the same address on Tempo
# mainnet and its testnet): the currencies an MPP tempo/charge challenge from
# an Agent402 server names. The parent repo's scripts/test-known-assets.js
# holds this list to the server's own (src/tempo-currencies.js).
_TEMPO_DOLLAR_TOKENS = ("0x20C000000000000000000000b9537d11c60E8b50", "0x20c0000000000000000000000000000000000000", "0x20c0000000000000000000006a37DA5C996874BE")
_TEMPO_CHAIN_IDS = (4217, 42431)
_TEMPO_DECIMALS = 6
_MAX_CHALLENGE_HEADER = 65536
_TOKEN_CHARS = frozenset("!#$%&'*+.^_`|~-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")


def _envelope_of(obj: Any) -> Optional[dict]:
    """The dict that holds the accepts list: the one given, or one under the
    envelope keys sellers wrap it in."""
    if not isinstance(obj, dict):
        return None
    if isinstance(obj.get("accepts"), list) and obj["accepts"]:
        return obj
    for k in ("payment", "x402", "paymentRequired", "payment_required"):
        n = obj.get(k)
        if isinstance(n, dict) and isinstance(n.get("accepts"), list) and n["accepts"]:
            return {"x402Version": obj.get("x402Version"), **n}
    return None


def _read_402(r: Any) -> tuple:
    """The payment requirements of a 402 and its x402 version: from the
    PAYMENT-REQUIRED header first (x402 v2), then the body (v1). (None, None)
    when neither names any accepts."""
    headers = getattr(r, "headers", None)
    header = headers.get("PAYMENT-REQUIRED") if headers is not None else None
    env = None
    if header:
        try:
            env = _envelope_of(_json.loads(base64.b64decode(header.strip()).decode("utf-8")))
        except (ValueError, TypeError, UnicodeDecodeError):
            env = None
    if env is None:
        # The body is read under _MAX_ANSWER_BYTES (a seller's 402 past it is
        # not read whole and names no accepts here).
        try:
            env = _envelope_of(_json_of(r))
        except (ValueError, ResponseTooLarge):
            env = None
    if env is None:
        return None, None
    version = env.get("x402Version")
    return env, (version if version in (1, 2) and not isinstance(version, bool) else None)


def _mpp_challenges(header: Any) -> list:
    """The Payment challenges of a WWW-Authenticate header (MPP), each as a
    dict of its parameters. Read in one pass: a scheme token starts a
    challenge, name=value pairs (quoted or not) fill it."""
    s = header if isinstance(header, str) else ""
    if not s:
        return []
    if len(s) > _MAX_CHALLENGE_HEADER:
        return [{}]  # not read: one option that cannot be priced
    out: list = []
    cur: Optional[dict] = None
    i, n = 0, len(s)
    while i < n:
        while i < n and s[i] in " \t,":
            i += 1
        j = i
        while j < n and s[j] in _TOKEN_CHARS:
            j += 1
        if j == i:
            i += 1
            continue
        name = s[i:j].lower()
        k = j
        while k < n and s[k] in " \t":
            k += 1
        if k >= n or s[k] != "=":
            cur = {"scheme": name, "params": {}}
            out.append(cur)
            i = j
            continue
        k += 1
        while k < n and s[k] in " \t":
            k += 1
        if k < n and s[k] == '"':
            parts = []
            k += 1
            while k < n and s[k] != '"':
                if s[k] == "\\" and k + 1 < n:
                    k += 1
                parts.append(s[k])
                k += 1
            k += 1
            value = "".join(parts)
        else:
            st = k
            while k < n and s[k] not in ", \t":
                k += 1
            value = s[st:k]
        if cur is not None and name not in cur["params"]:
            cur["params"][name] = value
        i = k
    return [c["params"] for c in out if c["scheme"] == "payment"]


def _mpp_challenge_usd(challenge: dict) -> Optional[float]:
    """The USD value of one MPP charge challenge: its request's base-unit
    amount over the known decimals of its currency (an evm challenge from the
    known-asset table at eip155:<chainId>, a tempo challenge from Tempo's
    dollar tokens). None when any of that cannot be read."""
    if str(challenge.get("intent") or "").lower() != "charge":
        return None
    raw = str(challenge.get("request") or "")
    try:
        req = _json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8"))
    except (ValueError, TypeError, UnicodeDecodeError):
        return None
    if not isinstance(req, dict):
        return None
    amount = req.get("amount")
    if isinstance(amount, bool) or not isinstance(amount, (str, int)) or not re.fullmatch(r"\d{1,30}", str(amount)):
        return None
    details = req.get("methodDetails") if isinstance(req.get("methodDetails"), dict) else {}
    chain = details.get("chainId", req.get("chainId"))
    currency = req.get("currency")
    if isinstance(chain, bool) or not isinstance(chain, int) or not isinstance(currency, str):
        return None
    method = str(challenge.get("method") or "").lower()
    decimals = None
    if method == "evm":
        entry = _known_asset(f"eip155:{chain}", currency)
        decimals = entry["decimals"] if entry else None
    elif method == "tempo" and chain in _TEMPO_CHAIN_IDS and currency.lower() in (a.lower() for a in _TEMPO_DOLLAR_TOKENS):
        decimals = _TEMPO_DECIMALS
    if decimals is None:
        return None
    return int(str(amount)) / 10 ** decimals


def _x402_http(client: Any) -> Any:
    """The x402 SDK's HTTP client around `client`: it reads a 402 and writes the
    payment header in the form that 402's version expects. None when `client`
    is not an SDK client or the SDK lacks it."""
    create = getattr(client, "create_payment_payload", None)
    if not callable(create) or not any(c.__module__.split(".")[0] == "x402" for c in type(client).__mro__):
        return None
    try:
        from x402.http.x402_http_client import x402HTTPClient, x402HTTPClientSync
        return (x402HTTPClient if inspect.iscoroutinefunction(create) else x402HTTPClientSync)(client)
    except Exception:  # noqa: BLE001 - the caller's x402_fetch pays instead
        return None


_quote_mode_noticed = False



# --- MPP under a cap -----------------------------------------------------------
# With mpp_client (an MPP signer: an object with create_credential(challenge)
# or a callable, given the WWW-Authenticate value of ONE challenge and
# returning the Authorization value "Payment <base64url>"), this package pays
# MPP itself: the 402's charge challenges are priced (above) and the signer is
# handed exactly one that fits what the caps leave, so a push-mode signer,
# which broadcasts inside it, is never called over a cap. A credential that
# names another challenge or amount is not sent.


def _mpp_signer(client: Any) -> Optional[Callable]:
    """The signing callable of an MPP signer, or None when `client` is none."""
    if client is None:
        return None
    fn = getattr(client, "create_credential", None)
    if callable(fn):
        return fn
    return client if callable(client) else None


def _mpp_options(r: Any) -> list:
    """The priced charge challenges of a 402, cheapest first: (usd, params)."""
    headers = getattr(r, "headers", None)
    out = []
    for c in _mpp_challenges(headers.get("WWW-Authenticate") if headers is not None else None):
        usd = _mpp_challenge_usd(c)
        if usd is None:
            continue
        req = _b64url_json(c.get("request"))
        details = req.get("methodDetails") if isinstance(req, dict) and isinstance(req.get("methodDetails"), dict) else {}
        if isinstance(details.get("splits"), list) and details["splits"]:
            continue  # a split pays other recipients too
        out.append((usd, c))
    return sorted(out, key=lambda o: o[0])


def _b64url_json(v: Any) -> Any:
    raw = str(v or "")
    try:
        return _json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8"))
    except (ValueError, TypeError, UnicodeDecodeError):
        return None


def _mpp_raw(params: dict) -> str:
    """One challenge as a WWW-Authenticate value."""
    esc = lambda v: str(v).replace("\\", "\\\\").replace('"', '\\"')
    return "Payment " + ", ".join(f'{k}="{esc(v)}"' for k, v in params.items())


def _mpp_credential_problem(credential: Any, params: dict) -> Optional[str]:
    """Why `credential` does not pay exactly the challenge `params`, or None."""
    m = re.fullmatch(r"Payment\s+([A-Za-z0-9_-]+={0,2})", str(credential or "").strip(), re.I)
    body = _b64url_json(m.group(1)) if m else None
    ch = body.get("challenge") if isinstance(body, dict) else None
    if not isinstance(ch, dict) or not isinstance(body.get("payload"), dict):
        return "the credential does not decode"
    if any(str(ch.get(k)) != str(params.get(k)) for k in ("id", "method", "intent")):
        return "the credential answers another challenge than the one checked"
    want = _b64url_json(params.get("request")) or {}
    got = ch.get("request")
    got = _b64url_json(got) if isinstance(got, str) else got
    if not isinstance(got, dict) or str(got.get("amount")) != str(want.get("amount")):
        return "the credential signs another amount than the one checked"
    if str(got.get("currency", "")).lower() != str(want.get("currency", "")).lower() or str(got.get("recipient", "")).lower() != str(want.get("recipient", "")).lower():
        return "the credential pays another currency or recipient than the one checked"
    return None


def _quote_mode_notice() -> None:
    """Printed once per process: with a cap set and no x402_client, paid calls
    are refused; passing it holds the ceilings to the amount signed."""
    global _quote_mode_noticed
    if _quote_mode_noticed:
        return
    _quote_mode_noticed = True
    warnings.warn("agent402-worker-functions: a spending cap is set and no x402_client was passed: nothing here sees what x402_fetch signs, "
                  "so a paid call (x402 or MPP) is refused before any payment is sent. "
                  "Pass x402_client=<the x402 SDK client x402_fetch signs with> so the ceilings are enforced on the amount signed, "
                  "or turn them off (max_per_call_usd=\"off\" and no daily_limit_usd).", UserWarning, stacklevel=3)


# --- the amount an x402 SDK client is about to sign --------------------------
def _field(obj: Any, *names: str) -> Any:
    """The first of `names` that `obj` carries, as a dict key or an attribute."""
    for n in names:
        v = obj.get(n) if isinstance(obj, dict) else getattr(obj, n, None)
        if v is not None:
            return v
    return None


def _requirement_fields(req: Any) -> Optional[dict]:
    """One payment requirement as the dict _accept_usd reads, whether the SDK
    hands it over as a dict or as a model object."""
    if req is None:
        return None
    if isinstance(req, dict):
        return req
    dumped: Any = None
    dump = getattr(req, "model_dump", None)
    if callable(dump):
        try:
            dumped = dump(by_alias=True)
        except Exception:  # noqa: BLE001 - fall back to the attributes
            dumped = None
    dumped = dumped if isinstance(dumped, dict) else {}
    fields = {}
    for key, names in (("amount", ("amount",)), ("maxAmountRequired", ("maxAmountRequired", "max_amount_required")),
                       ("network", ("network",)), ("asset", ("asset",)), ("extra", ("extra",)),
                       ("maxTimeoutSeconds", ("maxTimeoutSeconds", "max_timeout_seconds"))):
        v = _field(dumped, *names)
        if v is None:
            v = _field(req, *names)
        if v is not None:
            fields[key] = v
    return fields


def _requirement_usd(req: Any, version: Any = None) -> Optional[float]:
    """The USD amount a payment requirement asks the signer for, or None when
    it cannot be priced."""
    fields = _requirement_fields(req)
    return _accept_usd(fields, version) if fields is not None else None


# --- how long a signed payment stays redeemable --------------------------------
# An EVM "exact" signer sets validBefore (EIP-3009) or deadline (Permit2) to the
# moment of signing plus the requirement's maxTimeoutSeconds, and the signed
# payload can be redeemed until then; a seller that asks for years would hold
# an authorization it could redeem for years. Honest requirements ask for
# minutes; a day admits every one of them. The same ceiling as known-assets.js
# in agent402-client (MAX_VALIDITY_SECONDS and its clock slack).
MAX_VALIDITY_SECONDS = 24 * 60 * 60
# Signing reads the clock a moment before the check after it does.
_VALIDITY_CLOCK_SLACK_SECONDS = 60


def _validity_too_long(req: Any) -> bool:
    """True when a payment requirement asks to stay valid past
    MAX_VALIDITY_SECONDS, or its maxTimeoutSeconds is missing or does not read
    as a whole number of seconds."""
    fields = _requirement_fields(req) or {}
    raw = fields.get("maxTimeoutSeconds")
    if isinstance(raw, bool) or raw is None or not re.fullmatch(r"\d{1,15}", str(raw).strip()):
        return True
    return int(str(raw).strip()) > MAX_VALIDITY_SECONDS


def _signed_expiry(payment_payload: Any) -> Optional[float]:
    """The expiry a signed payload carries, in unix seconds: an EIP-3009
    `authorization.validBefore` or a Permit2 `deadline`. None when the payload
    names none (a Solana transaction, an unknown scheme); NaN when it names one
    that is not a whole number of seconds."""
    inner = _field(payment_payload, "payload")
    v = _field(_field(inner, "authorization"), "validBefore", "valid_before")
    if v is None:
        v = _field(_field(inner, "permit2Authorization", "permit2_authorization"), "deadline")
    if v is None:
        return None
    s = str(v).strip()
    return float(int(s)) if not isinstance(v, bool) and re.fullmatch(r"\d{1,15}", s) else float("nan")


def _signed_validity_problem(payment_payload: Any, now: Optional[float] = None) -> Optional[str]:
    """Why a created payment payload stays redeemable for too long, or None."""
    exp = _signed_expiry(payment_payload)
    if exp is None:
        return None
    if exp != exp:
        return "the signed authorization's expiry cannot be read"
    left = int(exp - int(time.time() if now is None else now))
    if left > MAX_VALIDITY_SECONDS + _VALIDITY_CLOCK_SLACK_SECONDS:
        return f"the signed authorization stays valid for {left} seconds, past the {MAX_VALIDITY_SECONDS}-second ceiling"
    return None


def _void_signature(payment_payload: Any) -> None:
    """Blank the signature of a payload the guard refused, so a client that
    reports a hook's raise without stopping sends nothing redeemable."""
    inner = _field(payment_payload, "payload")
    try:
        if isinstance(inner, dict):
            if "signature" in inner:
                inner["signature"] = ""
        elif inner is not None and getattr(inner, "signature", None) is not None:
            setattr(inner, "signature", "")
    except Exception:  # noqa: BLE001 - the raise that follows still refuses it
        pass


def _leading_zero_bits(digest: bytes) -> int:
    n = 0
    for b in digest:
        if b == 0:
            n += 8
            continue
        n += 8 - b.bit_length()
        break
    return n


def _solve_pow(challenge: Any, difficulty: Any, token: Any) -> str:
    """Solve a /api/pow/challenge into the X-Pow-Solution header value. A
    difficulty above MAX_POW_DIFFICULTY is refused before any work."""
    if not isinstance(challenge, str) or not 0 < len(challenge) <= 512:
        raise ValueError("proof-of-work challenge must be a string of 1 to 512 characters")
    if isinstance(difficulty, bool) or not isinstance(difficulty, int) or not 0 <= difficulty <= MAX_POW_DIFFICULTY:
        raise ValueError(f"proof-of-work difficulty {difficulty!r} is refused: this package solves a whole number of bits from 0 to {MAX_POW_DIFFICULTY}")
    if not isinstance(token, str) or not 0 < len(token) <= 4096:
        raise ValueError("proof-of-work token must be a string of 1 to 4096 characters")
    max_tries = _MAX_POW_TRIES_FACTOR * 2 ** difficulty
    for n in range(max_tries):
        if _leading_zero_bits(hashlib.sha256(f"{challenge}:{n}".encode()).digest()) >= difficulty:
            return f"{token}:{n}"
    raise RuntimeError(f"proof-of-work search stopped after {max_tries} hashes without a {difficulty}-bit solution")


def coerce_arg(value: Any, prop: Optional[dict] = None) -> Any:
    """A GAME argument (usually text) read into the type its schema property
    names. A value that does not read raises InputError, never a guessed default."""
    if value is None:
        return None
    prop = prop or {}
    t = prop.get("type")
    if isinstance(t, list):
        t = next((x for x in t if x != "null"), None)
    text = value.strip() if isinstance(value, str) else None
    if t in ("number", "integer"):
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            n = value
        else:
            try:
                n = float(text) if text else float("nan")
            except (TypeError, ValueError):
                n = float("nan")
        if not (n == n and n not in (float("inf"), float("-inf"))):
            raise InputError("expected an integer" if t == "integer" else "expected a number")
        if t == "integer":
            if float(n) != int(n):
                raise InputError("expected an integer")
            return int(n)
        return n
    if t == "boolean":
        if isinstance(value, bool):
            return value
        if text == "true":
            return True
        if text == "false":
            return False
        raise InputError('expected "true" or "false"')
    if t in ("object", "array"):
        if isinstance(value, (dict, list)):
            parsed = value
        else:
            try:
                parsed = _json.loads(text)
            except (TypeError, ValueError):
                raise InputError(f"expected a JSON {t}")
        if (t == "array") != isinstance(parsed, list) or (t == "object" and not isinstance(parsed, dict)):
            raise InputError(f"expected a JSON {t}")
        return parsed
    if isinstance(value, str):
        return value
    return _json.dumps(value) if isinstance(value, (dict, list)) else str(value)


def _short(text: Any, limit: int = 400) -> str:
    d = str(text or "").split("\n\n")[0].strip()
    return d if len(d) <= limit else d[: limit - 3] + "..."


def _fn_name(slug: str) -> str:
    return ("agent402_" + re.sub(r"[^a-zA-Z0-9]+", "_", str(slug)))[:64]


def _usd(n: float) -> str:
    return f"${n:g}"


def _list_usd(price: Any) -> float:
    try:
        return float(re.sub(r"[^0-9.]", "", str(price if price is not None else "")) or 0)
    except ValueError:
        return 0.0


def _free_request(method: str, base: str, path: str, **kw: Any) -> Any:
    """One free read of the service. A request that reached no answer names the
    host it tried and says nothing was paid (NetworkError)."""
    try:
        return getattr(requests, method.lower())(f"{base}{path}", timeout=_TIMEOUT, stream=True,
                                                 headers={"Accept": "application/json", "User-Agent": _USER_AGENT}, **kw)
    except (requests.ConnectionError, requests.Timeout) as e:
        raise network_error(e, f"{base}{path}", method) from e


# A sentence that says so outright. One that hedges (a condition, a refund, a
# settlement) is not read as proof: when unsure, the amount stays counted.
_NOT_CHARGED = re.compile(r"(?:^|[.;:!?,]\s+|\band\s+)nothing was charged(?: for this call)?(?=[.;,!]|\s*$)", re.I)
_HEDGED = re.compile(r"\b(?:if|unless|otherwise|unknown|unconfirmed|may|might|could|owed|refund(?:ed)?|settled|pending)\b", re.I)


def _says_not_charged(r: Any) -> bool:
    """True when a failed answer states that nothing was charged: "charged":
    false, or, with no such field, a plain sentence. Anything else is False."""
    try:
        body = _json_of(r)
    except Exception:  # noqa: BLE001
        return False
    if not isinstance(body, dict):
        return False
    if "charged" in body:
        return body["charged"] is False
    words = [body[k] for k in ("error", "message", "detail", "hint") if isinstance(body.get(k), str)]
    return any(_NOT_CHARGED.search(w) for w in words) and not any(_HEDGED.search(w) for w in words)


class _Client:
    def __init__(self, base_url: Optional[str], x402_fetch: Optional[Callable], max_per_call_usd: Any, daily_limit_usd: Any,
                 x402_client: Any = None, mpp_client: Any = None, credits_key: Any = _UNSET, with_receipt: bool = False,
                 async_timeout_seconds: Any = None):
        self.with_receipt = bool(with_receipt)
        passed_url, base_url = base_url, base_url_setting(base_url, DEFAULT_BASE)
        if not isinstance(base_url, str) or not re.match(r"^https?://", base_url, re.I):
            raise ValueError("base_url must be an http(s) URL")
        self.credits_key = _credits_key(credits_key, x402_fetch is not None or x402_client is not None or mpp_client is not None, passed_url)
        self.base = base_url.rstrip("/")
        self._jobs = OpenJobs(self.base, _USER_AGENT, _json_of, async_timeout_seconds)
        self._unread = UnreadCalls(_says_not_charged, _failure_body)
        self.x402_fetch = x402_fetch
        self.max_per_call = _per_call_ceiling(max_per_call_setting(max_per_call_usd))
        self.daily = _optional_ceiling("daily_limit_usd", daily_limit_setting(daily_limit_usd))
        self._paid: list = []  # (monotonic time, USD counted)
        # One check-and-record at a time: tools may run on several threads,
        # and two calls must never both pass against the same total.
        self._spend_lock = threading.Lock()
        # The slug of the paid send running on this thread, and a refusal the
        # signing guard made during it.
        self._signing = threading.local()
        self.x402_client = x402_client
        # The MPP signer this package pays MPP charges with under a cap.
        self.mpp_client = mpp_client
        self._mpp_sign = _mpp_signer(mpp_client)
        if mpp_client is not None and self._mpp_sign is None:
            raise TypeError("mpp_client must be an MPP signer: an object with create_credential(challenge) or a callable, returning the Authorization value")
        self._guarded = x402_client is not None and self._capped()
        if self._guarded:
            self._guard_signing(x402_client)
        elif x402_fetch is not None and self._capped() and self._mpp_sign is None:
            _quote_mode_notice()
        self._pricing: Optional[dict] = None
        self._pricing_at = 0.0
        self.free_calls = 0

    def _credits_send(self, slug: str, entry: dict, direct: Callable) -> Any:
        """Pay a wallet-only call from the prepaid credits key. `direct(headers)`
        sends one request that never follows a redirect. The server holds the
        call's price against the key's balance and debits only on a final 200.
        Under a cap the price is read first from the unpaid 402 (never under
        the list price) and counted before the key is sent; it is given back
        only on an answer that says nothing was debited (a 4xx, or a 5xx that
        states nothing was charged)."""
        held = None
        if self._capped():
            pre = direct(None)
            if pre.status_code != 402:
                return pre
            usd = _list_usd(entry.get("price"))
            env, version = _read_402(pre)
            if env is not None:
                usds = [u for u in (_accept_usd(a, version) for a in env["accepts"]) if u is not None]
                if usds:
                    usd = max(usd, min(usds))
            held = self._check_spend(slug, usd)
        r = direct({"Authorization": f"Bearer {self.credits_key}"})
        if held is not None and ((400 <= r.status_code < 500 and r.status_code != 409) or _says_not_charged(r)):
            with self._spend_lock:
                self._paid = [p for p in self._paid if p is not held]
        return r

    def spending(self) -> dict:
        now = time.monotonic()
        live = [p for p in self._paid if now - p[0] < _DAY_SECONDS]
        return {"dailyUsd": round(sum(p[1] for p in live), 6), "paidCalls": len(live), "freeCalls": self.free_calls,
                "limits": {"maxPerCallUsd": self.max_per_call, "dailyLimitUsd": self.daily}}

    def _capped(self) -> bool:
        return self.max_per_call is not None or self.daily is not None

    def _call_entry(self) -> Optional[list]:
        """The rolling-24-hour entry of the paid call running on this thread,
        once it has signed a payment; None outside a paid call."""
        return getattr(self._signing, "entry", None) if getattr(self._signing, "slug", None) is not None else None

    def _check_spend(self, slug: str, usd: float) -> Optional[list]:
        """Refuse a payment the ceilings do not allow; otherwise count it against
        the rolling 24 hours. Inside a paid call, every payment the call signed
        before counts too (and replaces the quote its x402_fetch was let run at,
        `_signing.reserved`): max_per_call_usd holds their sum, and the call keeps
        one entry, raised by each payment it signs. Inside a guarded call the
        amount is held, not final, until the after-creation hook sees the
        payload built (`_hold_signed`, `_confirm_held`, `_release_held`)."""
        if not self._capped():
            return None
        in_call = getattr(self._signing, "slug", None) is not None
        entry = self._call_entry()
        prior = entry[1] if entry is not None else 0.0
        total = prior + usd
        so_far = f" (this call already signed {_usd(prior)})" if prior else ""
        if self.max_per_call is not None and total > self.max_per_call + 1e-9:
            raise SpendingLimitError(f'refusing to pay {_usd(usd)} for "{slug}"{so_far}: over max_per_call_usd {_usd(self.max_per_call)}. Nothing {"more " if prior else ""}was paid; raise max_per_call_usd (0 or "off" turns it off) to allow it.',
                                     "max_per_call_usd", slug, total, self.max_per_call)
        with self._spend_lock:
            now = time.monotonic()
            self._paid = [p for p in self._paid if now - p[0] < _DAY_SECONDS]
            reserved = getattr(self._signing, "reserved", None)
            spent = sum(p[1] for p in self._paid if p is not reserved)
            if self.daily is not None and spent + usd > self.daily + 1e-9:
                raise SpendingLimitError(f'refusing to pay {_usd(usd)} for "{slug}"{so_far}: would bring 24h spend to ${spent + usd:.6f}, over daily_limit_usd {_usd(self.daily)}. Nothing {"more " if prior else ""}was paid.',
                                         "daily_limit_usd", slug, usd, self.daily)
            if entry is not None and any(p is entry for p in self._paid):
                entry[1] = total
            else:
                entry = [now, total]
                self._paid = [p for p in self._paid if p is not reserved] + [entry]
            if in_call:
                self._signing.entry = entry
            return entry

    def _hold_signed(self, usd: float) -> None:
        """Mark the amount `_check_spend` just counted for this call as held:
        it is given back unless the after-creation hook confirms a payload."""
        self._signing.pending = (getattr(self._signing, "pending", 0.0) or 0.0) + usd
        self._signing.held = usd

    def _confirm_held(self) -> None:
        """The payload for the last held amount was built and passed the
        after-creation checks: that amount is spent."""
        held = getattr(self._signing, "held", 0.0) or 0.0
        self._signing.pending = max(0.0, (getattr(self._signing, "pending", 0.0) or 0.0) - held)
        self._signing.held = 0.0

    def _release_held(self) -> None:
        """Give back every amount this call held for a payment no payload was
        confirmed for (creation raised, a hook aborted, the after-creation
        check refused it): nothing was signed and sent, so nothing was spent."""
        pending = getattr(self._signing, "pending", 0.0) or 0.0
        self._signing.pending = self._signing.held = 0.0
        entry = self._call_entry()
        if entry is None or pending <= 0:
            return
        with self._spend_lock:
            entry[1] = max(0.0, round(entry[1] - pending, 12))
            if entry[1] <= 1e-12:
                self._paid = [p for p in self._paid if p is not entry]
                self._signing.entry = None

    def _allowance(self) -> Optional[float]:
        """What the ceilings leave for one payment now: max_per_call_usd less what
        this call already signed, or the daily limit less the rolling 24-hour
        total, whichever is lower."""
        entry = self._call_entry()
        prior = entry[1] if entry is not None else 0.0
        with self._spend_lock:
            now = time.monotonic()
            self._paid = [p for p in self._paid if now - p[0] < _DAY_SECONDS]
            reserved = getattr(self._signing, "reserved", None)
            left = [x for x in (None if self.max_per_call is None else self.max_per_call - prior,
                                None if self.daily is None else self.daily - sum(p[1] for p in self._paid if p is not reserved)) if x is not None]
        return min(left) if left else None

    def _guard_signing(self, client: Any) -> None:
        """Hold every payment `client` (the x402 SDK client x402_fetch signs
        with) creates to the ceilings and to MAX_VALIDITY_SECONDS: a policy drops
        the payment options that cannot be priced, ask more than the ceilings
        leave or ask to stay valid too long; a hook run before each payment is
        created refuses the selected option on the same terms, else holds the
        amount it signs; and a hook run after it is created refuses a payload
        whose signed expiry is past the ceiling, else confirms the held amount
        as spent. A held amount no payload was confirmed for is given back.
        When the client takes failure hooks, one re-raises every creation
        error, and is moved ahead of the client's other failure hooks where
        the SDK keeps them in a list (best effort: otherwise nothing is
        moved), so a payload that skipped or failed the after-creation check
        is not recovered by a hook that runs after it.

        The client must offer register_policy, on_before_payment_creation and
        on_after_payment_creation (the x402 SDK has had all three since
        x402 2.0.0); one without them is refused with a TypeError."""
        register_policy = getattr(client, "register_policy", None)
        on_before = getattr(client, "on_before_payment_creation", None)
        on_after = getattr(client, "on_after_payment_creation", None)
        on_failure = getattr(client, "on_payment_creation_failure", None)
        missing = [n for n, f in (("register_policy", register_policy), ("on_before_payment_creation", on_before),
                                  ("on_after_payment_creation", on_after)) if not callable(f)]
        if missing:
            raise TypeError(f"x402_client must be the x402 SDK client that x402_fetch signs with: it has no {' or '.join(missing)}. "
                            f"The spending ceilings need register_policy, on_before_payment_creation and on_after_payment_creation, "
                            f"which the x402 SDK has from version {_MIN_X402}; upgrade it (pip install 'x402>={_MIN_X402}').")

        def refuse(e: SpendingLimitError) -> SpendingLimitError:
            self._signing.refusal = e
            return e

        def policy(version: Any, requirements: Any) -> list:
            if getattr(self._signing, "slug", None) is not None:
                self._release_held()  # an earlier creation in this call never confirmed
            reqs = list(requirements or [])
            left = self._allowance()
            usds = [_requirement_usd(r, version) for r in reqs]
            fresh = [not _validity_too_long(r) for r in reqs]
            kept = [r for r, u, f in zip(reqs, usds, fresh) if u is not None and f and (left is None or u <= left + 1e-9)]
            self._signing.selectable = bool(kept)
            if not kept:
                slug = getattr(self._signing, "slug", None) or "x402_client"
                entry = self._call_entry()
                prior = entry[1] if entry is not None else 0.0
                priced = [u for u in usds if u is not None]
                timely = [u for u, f in zip(usds, fresh) if u is not None and f]
                if not reqs:
                    refuse(SpendingLimitError(f'refusing to sign a payment for "{slug}": its 402 names no payment option, so there is no amount to hold to the ceilings. Nothing was signed.', "paymentOption", slug))
                    return kept
                if not priced:
                    limit, usd, cap, why = "knownAsset", None, None, "can be priced (an asset this package does not know, or an amount it cannot read)"
                elif not timely:
                    limit, usd, cap, why = "validity", min(priced), None, f"asks to stay valid for at most {MAX_VALIDITY_SECONDS} seconds"
                elif self.max_per_call is not None and min(timely) > self.max_per_call - prior + 1e-9:
                    limit, usd, cap, why = "max_per_call_usd", min(timely), self.max_per_call, "fits within the spending ceilings"
                else:
                    limit, usd, cap, why = "daily_limit_usd", min(timely), self.daily, "fits within the spending ceilings"
                refuse(SpendingLimitError(
                    f'refusing to sign a payment for "{slug}": none of the {len(reqs)} payment options offered {why}'
                    f'{" (" + _usd(max(left, 0)) + " left)" if left is not None and why.startswith("fits") else ""}. Nothing was signed.', limit, slug, usd, cap))
            return kept

        def before(ctx: Any) -> None:
            slug = getattr(self._signing, "slug", None) or "x402_client"
            version = _field(_field(ctx, "payment_required", "paymentRequired"), "x402_version", "x402Version")
            selected = _field(ctx, "selected_requirements", "selectedRequirements")
            usd = _requirement_usd(selected, version)
            in_call = getattr(self._signing, "slug", None) is not None
            if in_call:
                self._release_held()  # an earlier creation in this call never confirmed
            try:
                if usd is None:
                    raise SpendingLimitError(f'refusing to sign a payment for "{slug}": the payment option selected cannot be priced (an asset this package does not know, or an amount it cannot read) while a spending ceiling is set. Nothing was signed.',
                                             "knownAsset", slug)
                if _validity_too_long(selected):
                    raise SpendingLimitError(f'refusing to sign a payment for "{slug}": the payment option selected does not ask to stay valid for {MAX_VALIDITY_SECONDS} seconds or less. Nothing was signed.',
                                             "validity", slug, usd)
                self._check_spend(slug, usd)  # refuses, or counts the signed amount
            except SpendingLimitError as e:
                raise refuse(e)
            if in_call:
                self._hold_signed(usd)

        def after(ctx: Any) -> None:
            slug = getattr(self._signing, "slug", None) or "x402_client"
            payload = _field(ctx, "payment_payload", "paymentPayload")
            problem = _signed_validity_problem(payload)
            if problem is None:
                if payload is not None:
                    self._confirm_held()
                return
            _void_signature(payload)
            raise refuse(SpendingLimitError(f'refusing to send the payment signed for "{slug}": {problem}. The payment was not sent.', "validity", slug))

        def failure(ctx: Any) -> None:
            # Never let a failure hook recover a payload: the payload it would
            # return was not seen by `after`, so neither its amount nor its
            # expiry was checked. Our own refusal comes back as itself.
            error = _field(ctx, "error")
            if isinstance(error, BaseException):
                raise error
            refusal = getattr(self._signing, "refusal", None)
            if refusal is not None:
                raise refusal
            slug = getattr(self._signing, "slug", None) or "x402_client"
            raise refuse(SpendingLimitError(f'refusing to send a payment for "{slug}": its creation failed, and a recovered payment would skip the after-creation check. Nothing was sent.', "recovery", slug))

        register_policy(policy)
        hooks = [(on_before, before), (on_after, after)] + ([(on_failure, failure)] if callable(on_failure) else [])
        is_async = inspect.iscoroutinefunction(getattr(client, "create_payment_payload", None))
        for register, hook in hooks:
            if is_async:
                async def hook_async(ctx: Any, _hook: Callable = hook) -> None:
                    _hook(ctx)
                registered = hook_async
            else:
                registered = hook
            register(registered)
            if hook is failure:
                # Run it ahead of any failure hook registered on the client
                # before this one, so none of those can recover a payload first.
                # Best effort: a private list some SDK versions keep; when it is
                # missing or not a list, or the reorder fails, nothing changes.
                try:
                    manual = getattr(client, "_on_payment_creation_failure_hooks", None)
                    if isinstance(manual, list) and any(h is registered for h in manual):
                        manual.remove(registered)
                        manual.insert(0, registered)
                except Exception:  # noqa: BLE001 - the reorder is optional
                    pass

    def _signed_send(self, slug: str, go: Callable, fall_back: bool = False, reserved: Optional[list] = None) -> Any:
        """Run a paid send under the signing guard; a refusal it made comes
        back as the SpendingLimitError, whatever the SDK wrapped it in. An
        amount held for a payment no payload was confirmed for is given back
        when the send ends, however it ends. With `fall_back`, None is returned
        when the client had nothing to sign. `reserved` is the entry of a quote
        counted for this send: what the client signs replaces it, and a refusal
        or a signature that failed drops it."""
        self._signing.slug, self._signing.refusal, self._signing.entry = slug, None, None
        self._signing.pending = self._signing.held = 0.0
        self._signing.selectable, self._signing.reserved = False, reserved
        failed = False
        try:
            return go()
        except Exception as e:  # noqa: BLE001
            failed = True
            if fall_back and not self._signing.selectable and self._signing.entry is None:
                return None
            refusal = getattr(self._signing, "refusal", None)
            if refusal is not None and refusal is not e:
                raise refusal from e
            raise
        finally:
            self._release_held()
            if reserved is not None:
                signed = self._signing.entry is not None or self._signing.refusal is not None or (failed and self._signing.selectable)
                with self._spend_lock:
                    self._paid = [p for p in self._paid if p is not reserved] + ([] if signed else [reserved])
            self._signing.slug = self._signing.refusal = self._signing.entry = self._signing.reserved = None

    def _result(self, value: Any) -> Any:
        """`value`, awaited when the x402 client is an async one. Inside a
        running event loop it is awaited on a helper thread, which carries this
        call's guard state."""
        if not inspect.isawaitable(value):
            return value

        async def wait() -> Any:
            return await value
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return asyncio.run(wait())
        state, box = self._signing.__dict__, {}

        def run() -> None:
            self._signing.__dict__.update(state)
            try:
                box["value"] = asyncio.run(wait())
            except BaseException as e:  # noqa: BLE001 - raised again below
                box["error"] = e
            box["state"] = dict(self._signing.__dict__)
        t = threading.Thread(target=run)
        t.start()
        t.join()
        state.update(box["state"])
        if "error" in box:
            raise box["error"]
        return box["value"]

    def _pay_402(self, slug: str, http: Any, env: dict, url: str, send: Callable) -> Any:
        """Pay the 402 that was read (`env`) with x402_client and send the
        request with the payment, the steps the SDK's own requests adapter
        takes: its 402 hooks, one signed payment, and one fresh payment when a
        payment-response hook reports recovery. `send(headers)` never uses
        x402_fetch."""
        header = base64.b64encode(_json.dumps(env).encode()).decode()
        try:
            required = http.get_payment_required_response(lambda n: header if n.upper() == "PAYMENT-REQUIRED" and env.get("x402Version") != 1 else None, env)
        except Exception as e:  # noqa: BLE001
            raise SpendingLimitError(f'refusing to pay for "{slug}": the x402 client cannot read its 402 ({type(e).__name__}). Nothing was paid.', "paymentOption", slug) from e
        hooks = getattr(http, "handle_payment_required", None)
        extra = self._result(hooks(required, url)) if callable(hooks) else None
        if extra:
            r = send(extra)
            if r.status_code != 402:
                return r
        done = getattr(http, "process_payment_result", None)
        for last in (False, True):
            payload = self._result(self.x402_client.create_payment_payload(required))
            r = send(http.encode_payment_signature_header(payload))
            out = self._result(done(payload, r.headers.get, r.status_code)) if callable(done) else None
            if last or getattr(out, "recovered", False) is not True:
                return r

    def _need(self, pre: Any) -> str:
        """What a capped 402 needs: x402_client for an x402 offer, mpp_client for
        an MPP charge, both when it names both (or neither readably)."""
        headers = getattr(pre, "headers", None)
        x = _read_402(pre)[0] is not None
        m = bool(_mpp_challenges(headers.get("WWW-Authenticate") if headers is not None else None))
        if x and not m:
            return "x402_client=<the x402 SDK client> (for its x402 offer)"
        if m and not x:
            return "mpp_client=<an MPP signer with create_credential> (for its MPP offer)"
        return "x402_client=<the x402 SDK client> (for x402) and/or mpp_client=<an MPP signer with create_credential> (for MPP)"

    def _signer_refusal(self, slug: str, need: str) -> SpendingLimitError:
        """A capped paid call with no signer for its 402: refused before any
        payment is sent, naming exactly what to pass. x402_fetch is never handed
        a capped call (its own request draws its own 402, x402 or MPP, and an
        MPP push payment is broadcast before any header leaves)."""
        limit = "max_per_call_usd" if self.max_per_call is not None else "daily_limit_usd"
        reason = ("x402-client-required" if "x402_client" in need and "mpp_client" not in need
                  else "mpp-client-required" if "mpp_client" in need and "x402_client" not in need else "payment-client-required")
        return SpendingLimitError(f'refusing to pay for "{slug}": a spending cap is set ({limit}) and no signer was passed that the cap can hold for this payment. '
                                  f'Nothing was paid. Pass {need} so the cap is enforced on the signed amount, or turn the caps off '
                                  '(max_per_call_usd="off" and no daily_limit_usd).', limit, slug, reason=reason)

    def _pay_mpp(self, slug: str, pre: Any, direct: Callable) -> Any:
        """Pay one MPP charge of `pre` with mpp_client inside the caps: the
        cheapest one that fits is counted before the signer runs (a push-mode
        signer broadcasts inside it), the credential must name that challenge,
        and the request is sent once with it."""
        opts = _mpp_options(pre)
        if not opts:
            raise SpendingLimitError(f'refusing to pay for "{slug}": no MPP charge its 402 names is in a currency this package can price, and a spending cap is set. Nothing was paid.', "knownAsset", slug)
        allow = self._allowance()
        pick = next((o for o in opts if allow is None or o[0] <= allow + 1e-9), None)
        if pick is None:
            self._check_spend(slug, opts[0][0])  # raises, naming the cap
            raise SpendingLimitError(f'refusing to pay {_usd(opts[0][0])} for "{slug}": over what the caps leave. Nothing was paid.', "max_per_call_usd", slug, opts[0][0], allow)
        usd, params = pick
        self._check_spend(slug, usd)
        self._hold_signed(usd)
        credential = self._result(self._mpp_sign(_mpp_raw(params)))
        self._confirm_held()  # counted from here: a push-mode signer may have broadcast
        problem = _mpp_credential_problem(credential, params)
        if problem:
            raise SpendingLimitError(f'refusing to send the MPP payment for "{slug}": {problem}. It was not sent.', "signedAmount", slug, usd)
        return direct({"Authorization": str(credential).strip()})

    def _paid_call(self, slug: str, pre: Any, direct: Callable) -> Any:
        """A capped paid call whose unpaid request drew `pre` (a 402), paid by
        this package over its own requests: the x402 offer through x402_client
        when it fits (or when there is no MPP signer for the charge beside it),
        else the MPP charge through mpp_client; refused when neither can pay."""
        env, version = _read_402(pre)
        opts = _mpp_options(pre)
        headers = getattr(pre, "headers", None)
        has_mpp = bool(_mpp_challenges(headers.get("WWW-Authenticate") if headers is not None else None))
        if self.x402_client is not None and env is not None and callable(getattr(self.x402_client, "create_payment_payload", None)):
            usds = [u for u in (_accept_usd(a, version) for a in env["accepts"]) if u is not None]
            allow = self._allowance()
            fits = bool(usds) and (allow is None or min(usds) <= allow + 1e-9)
            if fits or self._mpp_sign is None or not opts:
                return self._guarded_call(slug, pre, direct)
        if self._mpp_sign is not None and has_mpp:
            return self._signed_send(slug, lambda: self._pay_mpp(slug, pre, direct))
        if env is None and not has_mpp:
            raise SpendingLimitError(f'refusing to pay for "{slug}": its 402 names no payment option that can be read, and a spending cap is set. Nothing was paid.', "paymentOption", slug)
        raise self._signer_refusal(slug, self._need(pre))

    def _pay_402_direct(self, slug: str, env: dict, direct: Callable) -> Any:
        """Pay `env` (a 402 read here) with an x402_client the SDK's HTTP side
        does not wrap: one signed payment, under the guard, sent once."""
        payload = self._result(self.x402_client.create_payment_payload(env))
        version = payload.get("x402Version") if isinstance(payload, dict) else getattr(payload, "x402_version", None)
        name = {1: "X-PAYMENT", 2: "PAYMENT-SIGNATURE"}.get(version)
        if name is None:
            raise SpendingLimitError(f'refusing to pay for "{slug}": the x402 client made a payment of an unknown x402 version, so it was not sent. Nothing was paid.', "paymentOption", slug)
        body = payload if isinstance(payload, dict) else (payload.model_dump(by_alias=True) if callable(getattr(payload, "model_dump", None)) else None)
        if body is None:
            raise SpendingLimitError(f'refusing to pay for "{slug}": the x402 client made a payment this package cannot write, so it was not sent. Nothing was paid.', "paymentOption", slug)
        return direct({name: base64.b64encode(_json.dumps(body).encode()).decode()})

    def _guarded_call(self, slug: str, pre: Any, direct: Callable) -> Any:
        """A paid call with x402_client, whose unpaid request drew `pre` (a
        402). That client signs one of its accepts inside the caps and the
        request is sent with it, so the 402 that is priced is the one that is
        paid; x402_fetch is never used here. A client the x402 SDK's HTTP side
        does not wrap is asked for the payment directly, once."""
        env, _ = _read_402(pre)
        http = _x402_http(self.x402_client)
        if env is None:
            raise SpendingLimitError(f'refusing to pay for "{slug}": its 402 names no x402 payment option that can be read, and a spending ceiling is set '
                                     "(pass mpp_client to pay an MPP charge under the ceiling). Nothing was paid.", "paymentOption", slug)
        if http is None:
            # A client the x402 SDK's HTTP side does not wrap signs here
            # directly: one payment for this very 402, sent with the header its
            # x402 version uses. x402_fetch is never handed a capped call.
            return self._signed_send(slug, lambda: self._pay_402_direct(slug, env, direct))
        return self._signed_send(slug, lambda: self._pay_402(slug, http, env, getattr(pre, "url", ""), direct))

    def get(self, path: str, params: Optional[dict] = None) -> Any:
        r = _free_request("GET", self.base, path, params=params)
        if not r.ok:
            raise _failure(f"GET {path} answered HTTP {r.status_code}", r)
        return _json_of(r)

    def pricing(self) -> dict:
        if self._pricing is None or time.monotonic() - self._pricing_at > _PRICING_TTL_SECONDS:
            self._pricing = self.get("/api/pricing")
            self._pricing_at = time.monotonic()
        return self._pricing

    def call(self, slug: str, params: dict) -> Any:
        if not isinstance(slug, str):
            raise TypeError(f"call takes the tool's slug as a string (got {type(slug).__name__})")
        entry = next((e for e in self.pricing().get("endpoints", []) if e.get("slug") == slug), None)
        if not entry:
            raise UnknownToolError(f'unknown tool "{slug}": use agent402_find or agent402_search to discover one', slug=slug, status=404, find_tool="agent402_find")
        method, path = entry["method"], entry["path"]
        # One purchase per call(): a key of its own, sent with every request of
        # this call, so a later call with the same input buys a fresh answer.
        idem = "a402gamepy2-" + secrets.token_hex(12)
        # What a paid run still going is found again under; never sent.
        job_key = hashlib.sha256(f"{slug}:{_json.dumps(params, sort_keys=True)}".encode()).hexdigest()
        url = f"{self.base}{path}"

        def refuse_redirect(r: Any) -> None:
            if 300 <= r.status_code < 400:
                loc = r.headers.get("Location")
                to = urljoin(url, loc) if loc else None
                raise PaymentRedirectError(f'refusing to follow a redirect on a paid call to "{slug}": {url} answered HTTP {r.status_code}'
                                   f'{" pointing to " + to if to else ""}; use {urlsplit(to).scheme}://{urlsplit(to).netloc} as base_url if that is the address you meant' if to else
                                   f'refusing to follow a redirect on a paid call to "{slug}": {url} answered HTTP {r.status_code}', slug=slug, status=r.status_code, location=to)

        def send(extra: Optional[dict] = None, fetch: Optional[Callable] = None):
            """One request. One that pays asks a slow route for a job and
            returns the job's own answer; one that reached no answer names the
            host, and whether a payment left with it."""
            paying = bool(extra) or fetch is not None

            def once() -> Any:
                r = send_once(extra, fetch, paying and wants_job(entry))
                return _whole(self._jobs.finish(job_key, slug, r) if paying else r, paying)

            if paying and "X-Pow-Solution" not in (extra or {}):
                how = "fetch" if fetch is not None else "credits" if self.credits_key is not None else "wallet"
                return self._unread.send(once, key=job_key, url=url, method=method, slug=slug, headers=extra, idem=idem, how=how)
            try:
                return once()
            except LOST as e:
                if isinstance(e, Agent402Error):
                    raise
                raise network_error(e, url, method, slug=slug) from e

        def send_once(extra: Optional[dict], fetch: Optional[Callable], job: bool):
            headers = {"Idempotency-Key": idem, "Accept": "application/json", "User-Agent": _USER_AGENT, **({"Prefer": "respond-async"} if job else {}), **(extra or {})}
            if fetch is not None:
                # A paid request never follows a redirect: followed, it would pay
                # another origin's 402 or carry a signature to another host.
                if method == "GET":
                    r = fetch("GET", url, params=_flatten(params), headers=headers, timeout=_TIMEOUT, allow_redirects=False)
                else:
                    r = fetch("POST", url, json=params, headers={**headers, "Content-Type": "application/json"}, timeout=_TIMEOUT, allow_redirects=False)
                refuse_redirect(r)
                return r
            if method == "GET":
                return requests.get(url, params=_flatten(params), headers=headers, timeout=_TIMEOUT, allow_redirects=False, stream=True)
            return requests.post(url, json=params, headers={**headers, "Content-Type": "application/json"}, timeout=_TIMEOUT, allow_redirects=False, stream=True)

        def answer(r):
            if not r.ok:
                sent = not entry.get("computePayable") and (self.credits_key is not None or self.x402_fetch is not None or self.x402_client is not None or self._mpp_sign is not None)
                raise _failure(f'"{slug}" answered HTTP {r.status_code}', r, slug, paid="unknown" if sent and (r.status_code in (402, 409) or r.status_code >= 500) and not _says_not_charged(r) else False)
            try:
                out = _answer_of(r)
            except ValueError:
                out = r.text
            # with_receipt: the answer beside the signed receipt and settlement
            # of the response that delivered it.
            return {"result": out, **_receipt_fields(r, method, path, params)} if self.with_receipt else out

        # A paid run of this very call that is still going: collected, free.
        started = self._jobs.resume(job_key, slug)
        if started is not None:
            return answer(started)

        # The same call, paid for before and never answered: what paid for it is
        # sent again. Its price is already counted against the ceilings. A 402
        # says it no longer pays and was not taken, so the call is made anew.
        owed = None if entry.get("computePayable") else self._unread.take(job_key)
        if owed is not None:
            fresh, idem = idem, owed["idem"]
            try:
                r = send(fetch=self.x402_fetch) if owed["how"] == "fetch" else send(owed["headers"])
            finally:
                self._unread.release(owed)
            refuse_redirect(r)
            if r.status_code != 402 or owed["how"] == "fetch" or self._unread.has(job_key, owed["idem"]):
                return answer(r)
            idem = fresh

        if not entry.get("computePayable"):
            if self.credits_key is not None:
                def with_key(h: Optional[dict] = None) -> Any:
                    r = send(h)
                    refuse_redirect(r)
                    return r
                r = self._credits_send(slug, entry, with_key)
                if r.status_code == 402:
                    raise credits_refusal(slug, _failure_body(r), self.base)
                return answer(r)
            if self.x402_fetch is not None or self.x402_client is not None or self._mpp_sign is not None:
                if not self._capped() and self.x402_fetch is not None:
                    return answer(send(fetch=self.x402_fetch))
                if self.x402_client is not None or self._mpp_sign is not None:
                    # This package pays the 402 this request draws itself, with
                    # x402_client (its policy and hooks hold the amount to the
                    # ceilings) or mpp_client (the charge is checked first).
                    def direct(h: Optional[dict] = None) -> Any:
                        r = send(h)
                        refuse_redirect(r)
                        return r
                    pre = direct()
                    if pre.status_code != 402:
                        return answer(pre)
                    return answer(self._paid_call(slug, pre, direct))
                # A ceiling is set and no x402_client: refused before any
                # payment is sent. An unpaid 2xx (a free-mode server) is the
                # answer.
                pre = send()
                refuse_redirect(pre)
                if pre.status_code != 402:
                    return answer(pre)
                # x402_fetch's own request draws its own 402 (x402 or MPP),
                # which nothing here reads: refused before any payment is sent.
                raise self._signer_refusal(slug, self._need(pre))
            # No way to pay: an unpaid request answers 402 on a paywalled
            # server (nothing is charged) and runs on a free-mode one.
            r = send()
            if r.status_code == 402:
                raise WalletRequiredError(f'"{slug}" is paid and this worker has no way to pay for it', slug=slug, status=402, body=_failure_body(r),
                                          wallet_only=not _credits_pay_for(entry))
            return answer(r)

        r = send()
        if r.status_code == 402:
            chal = self.get("/api/pow/challenge", {"slug": slug})
            r = send({"X-Pow-Solution": _solve_pow(chal.get("challenge"), chal.get("difficulty"), chal.get("token"))})
        out = answer(r)
        self.free_calls += 1
        return out


_TEXTUAL_TYPES = ("application/xml", "application/javascript", "application/x-ndjson", "application/yaml", "application/x-yaml")


# The most bytes an answer is read to, JSON or not: the ceiling
# agent402-client reads an answer under (its DEFAULT_MAX_RESPONSE_BYTES,
# 96 MB). A larger answer is refused as it arrives, never held whole.
_MAX_ANSWER_BYTES = 96 * 1024 * 1024


# The name this error had before it joined the family.
ResponseTooLarge = ResponseTooLargeError


def _too_large(r: Any, n: int) -> ResponseTooLarge:
    try:
        close = getattr(r, "close", None)
        if callable(close):
            close()
    except Exception:  # noqa: BLE001 - already gone
        pass
    return ResponseTooLarge(f"The answer is larger than {_MAX_ANSWER_BYTES} bytes ({n} bytes read or declared), so it was not read.")


def _answer_bytes(r: Any) -> Optional[bytes]:
    """A non-JSON answer's bytes, read under _MAX_ANSWER_BYTES: a declared
    Content-Length past it is refused unread, and a streamed body (our own
    requests are sent with stream=True) stops being read as it passes it.
    None for a response that holds no bytes (a stub)."""
    headers = getattr(r, "headers", None) or {}
    declared = headers.get("Content-Length") or headers.get("content-length")
    try:
        n = int(declared) if declared is not None else None
    except (TypeError, ValueError):
        n = None
    if n is not None and n > _MAX_ANSWER_BYTES:
        raise _too_large(r, n)
    if getattr(r, "_content_consumed", True) is False and callable(getattr(r, "iter_content", None)):
        chunks, total = [], 0
        for chunk in r.iter_content(chunk_size=1 << 20):
            total += len(chunk)
            if total > _MAX_ANSWER_BYTES:
                raise _too_large(r, total)
            chunks.append(chunk)
        body = b"".join(chunks)
        # Kept on the response, as requests keeps a body it read itself.
        try:
            r._content = body
            r._content_consumed = True
        except Exception:  # noqa: BLE001 - a response that refuses it is read once
            pass
        return body
    raw = getattr(r, "content", None)
    if not isinstance(raw, (bytes, bytearray)):
        return None
    if len(raw) > _MAX_ANSWER_BYTES:
        raise _too_large(r, len(raw))
    return bytes(raw)


def _whole(r: Any, paying: bool) -> Any:
    """`r` with its body read to the end, so a paid answer cut off on the way
    fails here, while the payment that bought it is at hand to be sent again."""
    try:
        _answer_bytes(r)
    except ResponseTooLargeError as e:
        e.paid = (True if r.ok else "unknown") if paying else False
        raise
    return r


def _json_of(r: Any) -> Any:
    """A JSON answer parsed after a read under _MAX_ANSWER_BYTES (a stub
    that holds no bytes is read with its own json())."""
    raw = _answer_bytes(r)
    if raw is None:
        return r.json()
    return _json.loads(bytes(raw).decode("utf-8-sig"))


def _answer_of(r: Any) -> Any:
    """A delivered answer as the tool's output: the parsed JSON for a JSON
    answer (or one with no content type, as before); for any other answer (an
    image, audio, a zip) its bytes as {contentType, encoding: "base64", data,
    size}, and for a textual one (a CSV) {contentType, text}, so a paid binary
    answer is never lost to a JSON parse after it was paid for."""
    headers = getattr(r, "headers", None) or {}
    ctype = str(headers.get("Content-Type") or headers.get("content-type") or "").split(";")[0].strip().lower()
    if not ctype or ctype == "application/json" or ctype.endswith("+json"):
        return _json_of(r)
    raw = _answer_bytes(r)
    if raw is None:
        return r.json()
    if ctype.startswith("text/") or ctype in _TEXTUAL_TYPES or ctype.endswith("+xml"):
        text = bytes(raw).decode("utf-8", "replace")
        # A textual answer that is JSON (labeled as text) is the parsed value, as before.
        try:
            return _json.loads(text)
        except ValueError:
            return {"contentType": ctype, "text": text}
    return {"contentType": ctype, "encoding": "base64", "data": base64.b64encode(bytes(raw)).decode("ascii"), "size": len(raw)}


def _failure_body(r: Any) -> Any:
    """A failed answer's body: its JSON, else its text, read under
    _MAX_ANSWER_BYTES; None for one past the ceiling or not readable."""
    try:
        raw = _answer_bytes(r)
        if raw is None:
            return r.json()
        text = bytes(raw).decode("utf-8-sig", "replace")
        try:
            return _json.loads(text)
        except ValueError:
            return text[:300] or None
    except Exception:  # noqa: BLE001 - the status says enough
        return None


def _failure(message: str, r: Any, slug: Optional[str] = None, **fields: Any) -> Agent402Error:
    """The error for a failed answer: `message`, what the server said, and the
    class, code and reason its status and body name."""
    body = _failure_body(r)
    said = said_of(body)
    if isinstance(body, dict) and body.get("charged") is True:
        fields["paid"] = True
    return error_of_answer(f"{message}{': ' + said if said else ''}", r.status_code, body, headers=getattr(r, "headers", None), slug=slug, **fields)


def credits_balance(credits_key: Any = _UNSET, base_url: Optional[str] = None) -> dict:
    """Whether a prepaid credits key works and what is left on it: `credits_key`,
    else AGENT402_CREDITS_KEY. Free: nothing is paid. Returns {valid, reason,
    balanceUsd, message, balancePage, details}; `reason` says why a key does not
    pay: "not-set", "malformed", "unknown", "disabled" or "refunded"."""
    return read_credits_balance(credits_key, base_url, _USER_AGENT, _json_of)


def _flatten(params: dict) -> dict:
    return {k: (_json.dumps(v) if isinstance(v, (dict, list)) else v) for k, v in params.items()}


def _receipt_fields(r: Any, method: str, path: str, params: Optional[dict]) -> dict:
    """What with_receipt adds beside a delivered answer: the signed receipt
    (the Agent402-Receipt header, a compact JWS; None when the server signed
    none), the decoded x402 settlement (PAYMENT-RESPONSE; None on another
    rail), the MPP Payment-Receipt header, the request the receipt's digest
    covers, and bodySha256, the sha256 of the answer's bytes as delivered
    (what the receipt's responseSha256 covers). The same fields as
    agent402-client's callWithReceipt result, all plain JSON values."""
    headers = getattr(r, "headers", None) or {}

    def get(name: str) -> Optional[str]:
        v = headers.get(name) or headers.get(name.lower())
        return v.strip() if isinstance(v, str) and v.strip() else None

    def decoded(v: Optional[str]) -> Optional[dict]:
        if not v:
            return None
        try:
            out = _json.loads(base64.b64decode(v + "=" * (-len(v) % 4)).decode("utf-8"))
        except Exception:  # noqa: BLE001 - an unreadable header is no settlement
            return None
        return out if isinstance(out, dict) else None

    try:
        raw = _answer_bytes(r)
    except Exception:  # noqa: BLE001 - the answer was already read under the ceiling
        raw = None
    sent = getattr(getattr(r, "request", None), "path_url", None)
    if not isinstance(sent, str) or not sent.startswith("/"):
        query = urlencode(_flatten(params or {})) if method == "GET" else ""
        sent = f"{path}?{query}" if query else path
    request: dict = {"method": "GET" if method == "GET" else "POST", "path": sent}
    if method != "GET":
        request["body"] = params or {}
    return {
        "receipt": get("Agent402-Receipt"),
        "paymentResponse": decoded(get("PAYMENT-RESPONSE") or get("X-PAYMENT-RESPONSE")),
        "paymentReceipt": get("Payment-Receipt"),
        "request": request,
        "cached": False,
        "bodySha256": hashlib.sha256(raw).hexdigest() if raw is not None else None,
    }


def _done_call(c: Any, out: Any):
    """A finished call as (status, feedback, info). With with_receipt the
    feedback is the answer as before, and info carries the receipt fields."""
    if getattr(c, "with_receipt", False) and isinstance(out, dict) and "result" in out and "receipt" in out:
        return _done(_text(out["result"]), {k: v for k, v in out.items() if k != "result"})
    return _done(_text(out))


def _done(feedback: str, info: Optional[dict] = None):
    return "done", feedback, info or {}


def _failed(feedback: str, info: Optional[dict] = None):
    return "failed", feedback, info or {}


def _text(v: Any) -> str:
    return v if isinstance(v, str) else _json.dumps(v)


_ERROR_CODE = {"SPENDING_LIMIT": "spend_limit", "PAYMENT_SETUP_REQUIRED": "payment_required", "INSUFFICIENT_FUNDS": "payment_required",
               "PAYMENT_REFUSED": "payment_required", "BAD_INPUT": "invalid_parameters", "UNKNOWN_TOOL": "unknown_tool"}


def _call_failure(slug: str, e: Exception):
    """A failed call as (status, feedback, info). `info` carries errorCode (this
    package's own word), and the code, status, reason and paid every Agent402
    package uses."""
    code = e.code if isinstance(e, Agent402Error) else "CALL_FAILED"
    info: dict = {"errorCode": _ERROR_CODE.get(code, "upstream_error"), "agent402Code": code}
    for k in ("status", "reason", "paid"):
        if getattr(e, k, None) is not None:
            info[k] = getattr(e, k)
    if isinstance(e, SpendingLimitError):
        return _failed(f"Agent402 refused to pay for {slug}: {e}", {**info, "limit": e.limit})
    if isinstance(e, WalletRequiredError):
        wallet_only = getattr(e, "wallet_only", False)
        return _failed(f"Agent402 tool {slug} is paid and this worker has no way to pay for it: nothing was signed or charged. "
                       + ("It takes a wallet payment, not a credits key: build the worker with x402_fetch or mpp_client" if wallet_only
                          else "Build the worker with credits_key (a prepaid credits key, a402_..., bought by card, or set AGENT402_CREDITS_KEY) or x402_fetch")
                       + " to pay for it, or pick a free-tier tool from agent402_find.", info)
    step = f" {next_step(e)}" if isinstance(e, (PaymentRefusedError, InsufficientFundsError, AsyncJobPendingError)) else ""
    return _failed(f"Agent402 {slug} failed [{code}]: {e}{'' if str(e).endswith('.') or not step else '.'}{step}", info)


def _rows(value: Any, default: int) -> Optional[int]:
    if value is None or value == "":
        return default
    try:
        n = int(coerce_arg(value, {"type": "number"}))
    except InputError:
        return None
    return min(n, MAX_ROWS) if n >= 1 else None


def _input_schema(method: str, op: dict) -> dict:
    if str(method).lower() == "get":
        ps = op.get("parameters") or []
        return {"type": "object",
                "properties": {p["name"]: {"type": (p.get("schema") or {}).get("type", "string"), "description": p.get("description")} for p in ps},
                "required": [p["name"] for p in ps if p.get("required")]}
    return ((op.get("requestBody") or {}).get("content") or {}).get("application/json", {}).get("schema") or {"type": "object", "properties": {}}


def _credits_pay_for(row: dict) -> bool:
    """False for a catalog row a credits key does not pay for: a tool bound to
    the paying wallet, or one that buys from an outside seller, as far as the
    row says so."""
    if row.get("computePayable") is True:
        return True
    if row.get("creditsPay") is False or row.get("identityBound") is True or row.get("category") == "memory" or row.get("slug") == "decide-execute":
        return False
    methods = row.get("paymentMethods")
    return not (isinstance(methods, list) and "credits" not in methods)


def _pay_with(row: dict) -> str:
    if not (row.get("computePayable") is False or row.get("walletOnly") is True):
        return "proof-of-work (free)"
    return "a credits key (by card) or a wallet" if _credits_pay_for(row) else "a wallet"


def agent402_function_specs(base_url: Optional[str] = None, x402_fetch: Optional[Callable] = None,
                            max_per_call_usd: Any = None, daily_limit_usd: Any = None,
                            slugs: Optional[Any] = _UNSET, x402_client: Any = None, mpp_client: Any = None,
                            credits_key: Any = _UNSET, with_receipt: bool = False, async_timeout_seconds: Any = None) -> dict:
    """The functions as plain dicts: {name, description, args, executable}, where
    `executable(**kwargs)` returns (status, feedback, info) with status "done" or
    "failed" and never raises. Returns {"specs", "client", "slugs", "skipped"}.
    With with_receipt=True, a finished call's info carries the signed receipt
    and settlement of the response that delivered it (see _receipt_fields).
    `slugs` defaults to FLAGSHIP_SLUGS; with a credits key as the only payment
    that default leaves out the tools a credits key does not pay for."""
    default_set = slugs is _UNSET
    if default_set:
        slugs = FLAGSHIP_SLUGS
    if slugs is not None and (isinstance(slugs, str) or not all(isinstance(s, str) for s in slugs)):
        raise ValueError("slugs must be a list of catalog slugs")
    c = _Client(base_url, x402_fetch, max_per_call_usd, daily_limit_usd, x402_client, mpp_client, credits_key, with_receipt, async_timeout_seconds)

    credits_only = c.credits_key is not None and x402_fetch is None and x402_client is None and mpp_client is None

    def row(e: dict) -> dict:
        return {"slug": e.get("slug"), "name": e.get("name"), "price": e.get("price"), "category": e.get("category"),
                "payWith": _pay_with(e), "walletRequired": e.get("computePayable") is False, "modelBacked": e.get("modelBacked") is True,
                "description": _short(e.get("description"))}

    def search(query: Any = None, limit: Any = None):
        q = str(query or "").strip().lower()
        if not q:
            return _failed('agent402_search needs a "query": words the tool should match, for example "dns lookup"')
        n = _rows(limit, 10)
        if n is None:
            return _failed(f'agent402_search "limit" must be a number from 1 to {MAX_ROWS}')
        try:
            endpoints = c.pricing().get("endpoints", [])
        except Exception as e:  # noqa: BLE001
            return _failed(f"agent402_search failed: {e}")
        words = q.split()[:12]
        scored = []
        for e in endpoints:
            head = f"{e.get('slug') or ''} {e.get('name') or ''} {e.get('category') or ''}".lower()
            hay = f"{head} {e.get('description') or ''}".lower()
            if all(w in hay for w in words):
                scored.append((-sum(w in head for w in words), str(e.get("slug")), e))
        scored.sort(key=lambda s: (s[0], s[1]))
        results = [row(s[2]) for s in scored[:n]]
        return _done(_json.dumps({"query": q, "matched": len(scored), "returned": len(results),
                                  "complete": len(results) == len(scored), "truncated": len(results) < len(scored), "results": results}))

    def find(task: Any = None, k: Any = None):
        t = str(task or "").strip()
        if not t:
            return _failed('agent402_find needs a "task": what you need done')
        n = _rows(k, 5)
        if n is None:
            return _failed(f'agent402_find "k" must be a number from 1 to {MAX_ROWS}')
        try:
            j = c.get("/api/find", {"q": t, "k": n})
        except Exception as e:  # noqa: BLE001
            return _failed(f"agent402_find failed: {e}")
        results = [{"slug": r.get("slug"), "name": r.get("name"), "price": r.get("price"), "route": r.get("route"),
                    "payWith": _pay_with(r), "walletRequired": r.get("computePayable") is False or r.get("walletOnly") is True,
                    "description": _short(r.get("description")), "inputSchema": r.get("inputSchema"),
                    "example": r.get("example", r.get("input"))} for r in j.get("results", [])]
        out = {"task": t, "results": results}
        for f in ("matched", "returned", "complete", "truncated"):
            if f in j:
                out[f] = j[f]
        return _done(_json.dumps(out))

    def call(slug: Any = None, params: Any = None):
        s = str(slug or "").strip()
        if not s:
            return _failed('agent402_call needs a "slug": find one with agent402_find')
        try:
            p = {} if params is None or params == "" else coerce_arg(params, {"type": "object"})
        except InputError:
            return _failed(f'agent402_call "params" for {s} must be a JSON object, for example {{"text":"hello"}}; nothing was called', {"errorCode": "invalid_parameters"})
        try:
            return _done_call(c, c.call(s, p))
        except Exception as e:  # noqa: BLE001
            return _call_failure(s, e)

    def about():
        try:
            endpoints = c.pricing().get("endpoints", [])
        except Exception as e:  # noqa: BLE001
            return _failed(f"agent402_about failed: {e}")
        return _done(_json.dumps({
            "name": "Agent402", "baseUrl": c.base, "tools": len(endpoints),
            "freeTier": sum(1 for e in endpoints if e.get("computePayable")),
            "pay": "proof-of-work for free-tier tools; a prepaid credits key (bought by card where sold) for paid tools on Agent402's own services, or x402 (USDC) through this worker's x402_fetch",
            "spending": c.spending(), "discover": f"{c.base}/api/find?q=<task>", "docs": f"{c.base}/llms.txt",
        }))

    specs = [
        {"name": "agent402_search",
         "description": "List Agent402 catalog tools whose name, slug, category or description contain every word of a query (for example 'dns', 'pdf', 'crypto price'). Each row has slug, price, category and payWith (what pays for it). Free: no payment is made.",
         "args": [{"name": "query", "description": "Words the tool's name or description should contain", "type": "string"},
                  {"name": "limit", "description": f"How many rows to return (default 10, at most {MAX_ROWS})", "type": "number", "optional": True}],
         "executable": search},
        {"name": "agent402_find",
         "description": "Resolve a task to the best-matching Agent402 tools (web pages, PDFs, OCR, market and crypto data, DNS and TLS checks and more), each with slug, price, payWith (what pays for it), its input schema and a ready example. Run one with agent402_call. Free: no payment is made.",
         "args": [{"name": "task", "description": "What you need done, in your own words, for example 'extract the article text from a URL'", "type": "string"},
                  {"name": "k", "description": f"How many matches to return (default 5, at most {MAX_ROWS})", "type": "number", "optional": True}],
         "executable": find},
        {"name": "agent402_call",
         "description": "Run an Agent402 tool by slug (from agent402_find or agent402_search) with its input as a JSON object, and return the tool's JSON. Free-tier tools are paid with a few seconds of proof-of-work; paid tools from this worker's prepaid credits key (bought by card) or its wallet (USDC), under its per-call ceiling (and its daily ceiling when one is set).",
         "args": [{"name": "slug", "description": "Tool slug, for example 'hash', 'extract' or 'dns-lookup'", "type": "string"},
                  {"name": "params", "description": "The tool's input as a JSON object, in the shape of the example agent402_find returned, for example {\"text\":\"hello\"}", "type": "string", "optional": True}],
         "executable": call},
        {"name": "agent402_about",
         "description": "What Agent402 is, how it is paid, how many tools it serves right now, and this worker's spend so far. Free.",
         "args": [], "executable": about},
    ]

    listed, skipped = [], []
    wanted = list(dict.fromkeys(slugs or []))
    if wanted:
        spec = c.get("/openapi.json")
        ops: dict = {}
        for methods in (spec.get("paths") or {}).values():
            for method, op in (methods or {}).items():
                sl = re.sub(r"Get$", "", str((op or {}).get("operationId") or ""))
                if sl and sl not in ops:
                    ops[sl] = (method, op)
        priced = {e.get("slug"): e for e in c.pricing().get("endpoints", [])}
        for sl in wanted:
            if sl not in ops or sl not in priced or (default_set and credits_only and not _credits_pay_for(priced[sl])):
                skipped.append(sl)
                continue
            if credits_only and not _credits_pay_for(priced[sl]):
                warnings.warn(f'[agent402-worker-functions] slugs: "{sl}" takes a wallet payment, not a credits key (creditsPay: false in /api/pricing): every call to it will be refused with this key', UserWarning, stacklevel=2)
            listed.append(sl)
            specs.append(_slug_spec(sl, priced[sl], _input_schema(*ops[sl]), c))
    return {"specs": specs, "client": c, "slugs": listed, "skipped": skipped}


def _slug_spec(slug: str, entry: dict, schema: dict, c: _Client) -> dict:
    props = schema.get("properties") if isinstance(schema.get("properties"), dict) else {}
    required = set(schema.get("required") or [])
    name = _fn_name(slug)

    def typ(p: dict) -> str:
        t = (p or {}).get("type") or "string"
        return next((x for x in t if x != "null"), "string") if isinstance(t, list) else t

    args = [{"name": k, "description": _short((p or {}).get("description") or k) + (f" (a JSON {typ(p)})" if typ(p) in ("object", "array") else ""),
             "type": typ(p), **({} if k in required else {"optional": True})} for k, p in props.items()]
    pay = (f"Paid, {entry.get('price')} per call, {'from a prepaid credits key (by card) or a wallet' if _credits_pay_for(entry) else 'from a wallet'}." if entry.get("computePayable") is False
           else f"Free tier (proof-of-work), listed at {entry.get('price')}.")

    def run(**kwargs):
        params = {}
        for k, p in props.items():
            if k not in kwargs:
                continue
            try:
                v = coerce_arg(kwargs[k], p or {})
            except InputError as e:
                return _failed(f'{name} "{k}": {e}; nothing was called', {"errorCode": "invalid_parameters"})
            if v is not None:
                params[k] = v
        missing = [k for k in required if params.get(k) in (None, "")]
        if missing:
            return _failed(f"{name} needs {', '.join(repr(m) for m in sorted(missing))}; nothing was called", {"errorCode": "invalid_parameters"})
        try:
            return _done_call(c, c.call(slug, params))
        except Exception as e:  # noqa: BLE001
            return _call_failure(slug, e)

    return {"name": name, "description": f"{_short(entry.get('description'))} {pay}{' Model-backed.' if entry.get('modelBacked') else ''}".strip(),
            "args": args, "executable": run}


def _game():
    try:
        from game_sdk.game.custom_types import Argument, Function, FunctionResultStatus
        from game_sdk.game.agent import WorkerConfig
    except ImportError as e:  # pragma: no cover - the message is the point
        raise ImportError('agent402-worker-functions needs the GAME SDK: pip install "agent402-worker-functions[game]"') from e
    return Argument, Function, FunctionResultStatus, WorkerConfig


def agent402_functions(**kwargs) -> dict:
    """The functions as game_sdk Function objects (needs game-sdk). Takes the
    options agent402_function_specs takes; returns {"functions", "client", "slugs", "skipped"}."""
    Argument, Function, Status, _ = _game()
    built = agent402_function_specs(**kwargs)

    def wrap(fn):
        def executable(**kw):
            status, feedback, info = fn(**kw)
            return (Status.DONE if status == "done" else Status.FAILED), feedback, info
        return executable

    functions = [Function(fn_name=s["name"], fn_description=s["description"],
                          args=[Argument(**a) for a in s["args"]], executable=wrap(s["executable"])) for s in built["specs"]]
    return {"functions": functions, "client": built["client"], "slugs": built["slugs"], "skipped": built["skipped"]}


def agent402_worker_config(id: str = "agent402_worker", worker_description: Optional[str] = None,
                           instruction: Optional[str] = None, **kwargs: Any) -> Any:
    """A game_sdk WorkerConfig holding every function (needs game-sdk). Its state
    carries this worker's spend and ceilings, so the planner sees what was paid."""
    *_, WorkerConfig = _game()
    built = agent402_functions(**kwargs)
    client = built["client"]
    return WorkerConfig(
        id=id,
        worker_description=worker_description or (
            "Finds and runs Agent402 web tools: search the catalog, find the tool for a task, call it by slug, and the flagship tools directly. "
            "Free-tier tools run by proof-of-work; paid tools are paid from a prepaid credits key or a wallet, under a per-call ceiling."),
        get_state_fn=lambda _result, _current: {"agent402": {"spending": client.spending()}},
        action_space=built["functions"],
        instruction=instruction,
    )


__all__ = ["agent402_function_specs", "agent402_functions", "agent402_worker_config", "coerce_arg", "credits_balance", "tool_error_result",
           "Agent402Error", "AsyncJobPendingError", "BadInputError", "CallFailedError", "InsufficientFundsError", "NetworkError", "PaymentRedirectError",
           "PaymentRefusedError", "RateLimitedError", "RequestFailedError", "ResponseTooLargeError", "ServerError", "UnknownToolError",
           "SpendingLimitError", "WalletRequiredError", "PaymentSetupRequiredError", "PAYMENT_SETUP_REQUIRED", "WALLET_REQUIRED", "InputError", "FLAGSHIP_SLUGS",
           "DEFAULT_MAX_PER_CALL_USD", "MAX_POW_DIFFICULTY", "MAX_VALIDITY_SECONDS", "MAX_ROWS", "__version__", "DEFAULT_BASE"]

"""What the Agent402 Python packages share: the error family, the settings read
from the environment, the credits balance and the collecting of slow calls.

This file is shipped as an identical copy by agent402-structured-tools and
agent402-worker-functions (each package's test.py holds the two equal). The
error codes, reasons and settings are the ones the JavaScript packages use
(errors.js, settings.js and async-job.js of agent402-client).
"""
from __future__ import annotations

import json as _json
import os
import re
import threading
import time
import warnings
from datetime import datetime, timezone
from typing import Any, Callable, Optional
from urllib.parse import urljoin, urlsplit

import requests
from requests.structures import CaseInsensitiveDict

UNSET: Any = object()

# --- the error family ----------------------------------------------------------

# The code of a paid call made with no way to pay set up.
PAYMENT_SETUP_REQUIRED = "PAYMENT_SETUP_REQUIRED"
# The older name of the same constant: it equals PAYMENT_SETUP_REQUIRED, so
# `e.code == WALLET_REQUIRED` still holds. The older code string itself,
# "WALLET_REQUIRED", is on the error as `legacy_code`.
WALLET_REQUIRED = PAYMENT_SETUP_REQUIRED


class Agent402Error(Exception):
    """Every failure of an Agent402 call. Branch on `code`, not on the message.
    `status` is the HTTP status (None when no server answered), `reason` the
    server's own reason word, `body` its parsed answer, and `paid` is False when
    nothing was paid, "unknown" when a payment was sent and its outcome is not
    known, and True when the server says it was charged."""

    code = "CALL_FAILED"

    def __init__(self, message: str, *, status: Optional[int] = None, reason: Optional[str] = None, body: Any = None,
                 slug: Optional[str] = None, paid: Any = False, retry: Optional[str] = None,
                 retry_after_seconds: Optional[float] = None, **fields: Any):
        super().__init__(message)
        self.status, self.reason, self.body, self.slug, self.paid = status, reason, body, slug, paid
        self.retry, self.retry_after_seconds = retry, retry_after_seconds
        for k, v in fields.items():
            setattr(self, k, v)


class WalletRequiredError(Agent402Error, RuntimeError):
    """A paid tool, and no credits key or wallet to pay for it. Nothing was charged on any rail: x402, MPP or credits."""

    code = PAYMENT_SETUP_REQUIRED
    legacy_code = "WALLET_REQUIRED"


# The same class under a name that says nothing of a wallet: a credits key, bought by card, is a way to pay too.
# isinstance holds for both names, and the class is still named WalletRequiredError.
PaymentSetupRequiredError = WalletRequiredError


class SpendingLimitError(Agent402Error, RuntimeError):
    """A paid call refused before anything was paid. `limit` names the cap."""

    code = "SPENDING_LIMIT"

    def __init__(self, message: str, limit: str = "", slug: Optional[str] = None, price_usd: Optional[float] = None,
                 cap: Optional[float] = None, reason: Optional[str] = None):
        super().__init__(message, slug=slug, reason=reason)
        self.limit = limit
        self.price_usd = price_usd
        self.cap = cap
        # `reason` "x402-client-required", "mpp-client-required" or
        # "payment-client-required": a cap is set and the 402 needs a signer
        # that was not passed.


class PaymentRedirectError(Agent402Error, RuntimeError):
    """A paid request was answered with a redirect, which is never followed."""

    code = "PAYMENT_REDIRECT"


class ResponseTooLargeError(Agent402Error, RuntimeError):
    """An answer larger than the ceiling; it was not read."""

    code = "RESPONSE_TOO_LARGE"


class AsyncJobPendingError(Agent402Error, RuntimeError):
    """A slow call that is still running when the wait ended. `job_url` is its
    link; the same call made again collects it and pays nothing more."""

    code = "ASYNC_JOB_PENDING"

    def __init__(self, message: str, *, job_url: Optional[str] = None, gone: bool = False, **fields: Any):
        super().__init__(message, job_url=job_url, gone=gone, **{"paid": "unknown", **fields})


class UnknownToolError(Agent402Error, ValueError):
    """No tool has this slug in the catalog. Nothing was sent. `find_tool` names
    the search tool the model was given, when there is one: next_step points to it."""

    code = "UNKNOWN_TOOL"


class RequestFailedError(Agent402Error, RuntimeError):
    """The server answered with an error status; the subclasses name its kinds."""

    code = "REQUEST_FAILED"


class InsufficientFundsError(RequestFailedError):
    """The paying wallet holds too little. `needs` is the server's statement of
    the network, asset and amount, when it sent one."""

    code = "INSUFFICIENT_FUNDS"


class PaymentRefusedError(RequestFailedError):
    """Any other HTTP 402 answered to a request that could pay. From a credits
    key `credits` is True and `balance_page` is where a person sees it."""

    code = "PAYMENT_REFUSED"


class BadInputError(RequestFailedError):
    """The server refused the input: HTTP 400, 413, 414, 415 or 422."""

    code = "BAD_INPUT"


class RateLimitedError(RequestFailedError):
    """HTTP 429. `retry_after_seconds` says how long to wait."""

    code = "RATE_LIMITED"


class ServerError(RequestFailedError):
    """HTTP 500 and above."""

    code = "SERVER_ERROR"


class NetworkError(Agent402Error, requests.ConnectionError, requests.Timeout):
    """No answer arrived. Also a requests ConnectionError and Timeout, so code
    that catches either still does."""

    code = "NETWORK_ERROR"


class CallFailedError(Agent402Error, RuntimeError):
    """A call failed in this process; `__cause__` is the error it met."""

    code = "CALL_FAILED"


FUNDING_REASONS = ("insufficient-funds", "no-token-account")
WALLET_ONLY_REASONS = ("identity-bound", "third-party-purchase", "not-priced")
BAD_KEY_REASONS = ("unknown", "malformed", "disabled", "frozen")
_SHORT_FUNDS = re.compile(r"(?:^|[^a-z])insufficient[_ -](?:funds|balance)(?![a-z])|exceeds[_ ](?:the[_ ])?balance", re.I)


def _word(v: Any) -> Optional[str]:
    return v if isinstance(v, str) and v and len(v) <= 200 else None


def _short_funds(body: dict) -> bool:
    if _word(body.get("reason")):
        return body["reason"] in FUNDING_REASONS or bool(_SHORT_FUNDS.search(body["reason"]))
    return any(isinstance(body.get(k), str) and _SHORT_FUNDS.search(body[k])
               for k in ("error", "errorReason", "invalidReason", "message", "detail", "hint"))


def said_of(body: Any) -> str:
    """What a failed answer says, in its own words."""
    if isinstance(body, str):
        return body[:300]
    if not isinstance(body, dict):
        return ""
    if body.get("charged") is True and body.get("reason") == "consumed" and isinstance(body.get("hint"), str):
        # Charged once, and its answer is not held any more: what to do about it is in the hint.
        return f"{body.get('error')}: {body['hint']}"[:900]
    return next((body[k] for k in ("error", "message", "detail", "hint") if isinstance(body.get(k), str)), "")[:500]


def error_of_answer(message: str, status: int, body: Any = None, *, headers: Any = None, **fields: Any) -> RequestFailedError:
    """The error for a server's error answer, of the class its status names."""
    b = body if isinstance(body, dict) else {}
    if status == 402:
        cls: Any = InsufficientFundsError if _short_funds(b) and not fields.get("credits") else PaymentRefusedError
    else:
        cls = (BadInputError if status in (400, 413, 414, 415, 422) else RateLimitedError if status == 429
               else ServerError if status >= 500 else RequestFailedError)
    wait: Any = b.get("retryAfterSeconds")
    if wait is None and headers is not None:
        wait = headers.get("Retry-After")
    try:
        wait = float(wait) if wait is not None and not isinstance(wait, bool) else None
    except (TypeError, ValueError):
        wait = None
    if wait is not None and wait == int(wait):
        wait = int(wait)
    if cls is InsufficientFundsError:
        fields.setdefault("needs", b.get("needs") if isinstance(b.get("needs"), dict) else None)
    return cls(message, status=status, body=body, reason=_word(b.get("reason")) or _word(b.get("errorCode")),
               retry=_word(b.get("retry")), retry_after_seconds=wait, **fields)


def credits_refusal(slug: str, body: Any, base: str) -> PaymentRefusedError:
    """A 402 answered to a credits key, in plain words. Nothing was debited.
    Topping up is named only for a balance that is too low."""
    b = body if isinstance(body, dict) else {}
    said = str(b.get("error") or "payment required")[:500]
    reason = b.get("reason")
    page: Optional[str] = f"{base}/credits/account"
    if reason in WALLET_ONLY_REASONS:
        message, page = f'call "{slug}" takes a wallet payment, not a credits key: {said}', None
    else:
        bad_key = reason in BAD_KEY_REASONS
        balance = f' (balance ${b["balanceUsd"]})' if not bad_key and b.get("balanceUsd") is not None else ""
        if "topup" in b and b["topup"] is None:
            page = None
        low = not bad_key and reason in (None, "insufficient")
        where = "" if not page else f"; add credits at {page}" if low else f"; the {'key' if bad_key else 'balance and its limits'} can be checked at {page}"
        message = f'call "{slug}" refused by credits: {said}{balance}{where}'
    err = error_of_answer(message, 402, body, slug=slug, credits=True, balance_page=page)
    return err  # type: ignore[return-value]


def network_error(e: Exception, url: str, method: str = "", *, slug: Optional[str] = None, paid: Any = False,
                  until: Optional[float] = None, how: str = "wallet") -> NetworkError:
    """A request that reached no answer, or not all of one: the host it tried,
    and that nothing was paid when no payment left. When one may have, `until`
    (unix seconds) is when the same call stops being safe to repeat, and `how`
    what paid: "wallet", "credits" or "fetch" (the caller's own x402 fetch)."""
    at = urlsplit(url)
    by = datetime.fromtimestamp(until, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if until else None
    if paid is False:
        tail = "Nothing was paid. Check the address (base_url) and the network, then call again."
    elif by is None:
        tail = "A payment was sent with it, and whether it was taken is not known."
    elif how == "credits":
        tail = (f"The credits key was sent, so whether it was charged is not known. Repeating the same call is safe until {by}: "
                "it is charged once at most, and an answer already paid for is returned if it was kept.")
    elif how == "fetch":
        tail = (f"The call went out through your x402_fetch, so whether it paid is not known. Repeat the same call before {by}: it carries the same "
                "Idempotency-Key, so an answer already paid for with a plain wallet's USDC signature on an EVM network is returned and not charged again. "
                "On another network your x402_fetch may pay a second time: check the wallet first.")
    else:
        tail = (f"A payment was sent, so whether it was taken is not known. Repeating the same call is safe until {by}: "
                "it sends the same payment, never a second one, and an answer already paid for is returned if it was kept.")
    err = NetworkError(f"no answer from {at.netloc} ({f'{method} ' if method else ''}{at.path or '/'}): {type(e).__name__}. {tail}", slug=slug, paid=paid)
    if by is not None:
        err.repeat_until = by
    err.request = getattr(e, "request", None)
    err.__cause__ = e
    return err


_NEXT_STEP = {
    "INSUFFICIENT_FUNDS": "The paying wallet does not hold enough to pay for this tool. Do not call it again until the wallet is funded. Use a tool that runs free, or tell the user the wallet needs funds.",
    PAYMENT_SETUP_REQUIRED: "This tool is paid and no way to pay is set up: a credits key (bought by card) or a wallet. Use a tool that runs free, or tell the user to set up payment.",
    "BAD_INPUT": "The input was refused. Read the message, correct the parameters and call again.",
    "UNKNOWN_TOOL": "No tool has this name. Call one of the tools you were given, by its exact name.",
    "SPENDING_LIMIT": "A spending cap refused this call before anything was paid. Do not call it again unless the cap is raised; tell the user which cap refused it.",
    "RATE_LIMITED": "Too many requests. Wait for retryAfterSeconds, then call again.",
    "SERVER_ERROR": "The server failed on this call. Call it once more; if it fails again, go on without it and say so.",
    "ASYNC_JOB_PENDING": "The run was started and is still going. Call the same tool again later with exactly the same input: that collects this run and does not pay for another. Do not change the input.",
    "NETWORK_ERROR": "No answer arrived. Call it once more; if it fails again, go on without it and say so.",
    "PAYMENT_REFUSED": "The payment was refused. First check that the paying wallet holds enough of the asset, on the network it pays on. Read the message; do not call again with the same payment.",
}


def _credits_next_step(e: Any) -> Optional[str]:
    if getattr(e, "credits", False) is not True:
        return None
    b = e.body if isinstance(e.body, dict) else {}
    if e.reason in WALLET_ONLY_REASONS:
        return "This tool takes a wallet payment, not a credits key. Use another tool, or tell the user."
    page = getattr(e, "balance_page", None)
    at = f" at {page}" if page else ""
    if e.reason in ("unknown", "malformed"):
        return ("The credits key is not recognized. Do not call it again with this key: tell the user to copy the whole key again"
                + (f", or to sign in{at} for a new one" if page else "") + ".")
    if e.reason in ("disabled", "frozen"):
        return f"The credits key cannot pay right now. Do not call it again until the user has checked it{at}."
    if e.reason in ("daily_cap", "over_call_limit", "over_daily_limit"):
        return f"A limit set on the credits balance refused this call. Do not call it again until the user changes the limit{at}, or a daily limit resets."
    if e.reason == "insufficient" or b.get("balanceUsd") == 0:
        if "topup" in b and b["topup"] is None:
            return "The credits balance is too low for this call and new credits are not on sale here. Use a tool that runs free, or tell the user."
        return f"The credits balance is too low for this call. Do not call it again until it is topped up: tell the user to add credits{at}."
    return f"The credits key could not pay for this call. Read the message; tell the user to check the key and its balance{at}."


def next_step(e: Any) -> str:
    """What to do about a failed call, in a sentence."""
    find = getattr(e, "find_tool", None)
    if getattr(e, "code", "") == "UNKNOWN_TOOL" and find:
        return f"No tool has this slug. Search for one with {find}, then call it by the slug it returns."
    return _credits_next_step(e) or _NEXT_STEP.get(getattr(e, "code", ""), "The call failed. Read the message before calling again.")


def tool_error_result(e: BaseException, slug: Optional[str] = None) -> dict:
    """A failed call as a plain dict a model can read as the tool's result:
    {"ok": False, "error": {code, message, status, reason, retry,
    retryAfterSeconds, slug, paid, nextStep}}, less the fields it does not
    carry. The same shape as the JavaScript packages' toolErrorResult."""
    code = e.code if isinstance(e, Agent402Error) else "CALL_FAILED"
    error: dict = {"code": code, "message": str(e)[:2000]}
    for key, attr in (("status", "status"), ("reason", "reason"), ("retry", "retry"), ("retryAfterSeconds", "retry_after_seconds"),
                      ("paid", "paid"), ("limit", "limit"), ("jobUrl", "job_url"), ("needs", "needs"), ("repeatUntil", "repeat_until")):
        v = getattr(e, attr, None)
        if v is not None:
            error[key] = v
    named = getattr(e, "slug", None) or slug
    if named is not None:
        error["slug"] = named
    error["nextStep"] = next_step(e) if isinstance(e, Agent402Error) else _NEXT_STEP.get(code, "The call failed. Read the message before calling again.")
    return {"ok": False, "error": error}


# --- settings ------------------------------------------------------------------
# An option passed in code wins; one left out is read under these names. A cap
# set under both of its names takes the lower one.
URL_SETTINGS = ("AGENT402_URL", "AGENT402_BASE_URL", "AGENT402_UPSTREAM")  # the first one set is used
CREDITS_KEY_SETTING = "AGENT402_CREDITS_KEY"
MAX_PER_CALL_SETTINGS = ("AGENT402_MAX_PER_CALL", "AGENT402_MAX_PER_CALL_USD")
DAILY_LIMIT_SETTINGS = ("AGENT402_MAX_USD_PER_DAY", "AGENT402_DAILY_LIMIT_USD")


def _env(name: str) -> Optional[str]:
    v = os.environ.get(name)
    return v.strip() if v is not None and v.strip() else None


def base_url_setting(option: Any, fallback: str = "https://agent402.tools") -> Any:
    if option is not None:
        return option
    found = [(name, v) for name, v in ((n, _env(n)) for n in URL_SETTINGS) if v is not None]
    if not found:
        return fallback
    name, v = found[0]
    if not re.fullmatch(r"https?://\S+", v, re.I):
        raise ValueError(f"{name} is not an http(s) address")
    base = v.rstrip("/")
    others = [n for n, o in found[1:] if o.rstrip("/") != base]
    if others:
        warnings.warn(f"[agent402] {name} and {' and '.join(others)} name different addresses; using {name}", UserWarning, stacklevel=3)
    return base


def _lowest_cap(names: tuple, bad: float, zero_is_off: bool) -> Optional[float]:
    low: Optional[float] = None
    for name in names:
        raw = _env(name)
        if raw is None:
            continue
        try:
            n = float("inf") if raw.lower() == "off" else float(raw)
        except ValueError:
            n = float("nan")
        if n != n or n < 0 or (n == float("inf") and raw.lower() != "off"):
            warnings.warn(f'[agent402] {name} is not a USD amount or "off"; using ${bad:g}{"" if bad else " (nothing is paid)"} until it is fixed', UserWarning, stacklevel=4)
            n = bad
        if n == 0 and zero_is_off:
            n = float("inf")
        low = n if low is None else min(low, n)
    return low


def max_per_call_setting(option: Any) -> Any:
    """The per-call cap: the option, else the environment's; "off" for none."""
    if option is not None:
        return option
    low = _lowest_cap(MAX_PER_CALL_SETTINGS, 5.0, True)
    return "off" if low == float("inf") else low


def daily_limit_setting(option: Any) -> Any:
    """The daily cap: the option, else the environment's. 0, and a value that is
    not an amount, let nothing be paid."""
    if option is not None:
        return option
    low = _lowest_cap(DAILY_LIMIT_SETTINGS, 0.0, False)
    return None if low is None or low == float("inf") else low


_CREDITS_KEY_RE = re.compile(r"a402_[A-Za-z0-9_-]{32,64}")
_WRAPPING = " \t\r\n\f\v\u00a0\"'`\u201c\u201d\u2018\u2019"


def _origin(url: Any) -> Optional[str]:
    # A backslash, a space or a control character: this parser and the HTTP
    # client can read two different hosts in such an address, so it has none.
    if re.search(r"[\\\x00-\x20\x7f]", str(url)):
        return None
    try:
        u = urlsplit(str(url))
        port = u.port or {"http": 80, "https": 443}.get(u.scheme.lower())
    except ValueError:
        return None
    return f"{u.scheme.lower()}://{u.hostname}:{port}" if u.hostname and port else None


def _env_key_goes_to(base_url: Any) -> bool:
    """Whether a key from the environment may be used at base_url (the address
    as passed in code; None is always yes): only at the hosted service, or at an
    address the environment itself names."""
    if base_url is None:
        return True
    to = _origin(base_url)
    return to is not None and to in [_origin(v) for v in ("https://agent402.tools", *map(_env, URL_SETTINGS)) if v]


def _held_text(base_url: Any) -> str:
    try:
        u = urlsplit(str(base_url))
        host = f"{u.scheme}://{u.netloc.rpartition('@')[2]}" if u.hostname else "the address passed"
    except ValueError:
        host = "the address passed"
    return (f"{CREDITS_KEY_SETTING} is not sent to {host}, because that address was passed in code. "
            f"To use a key there, pass credits_key, or set the address with {URL_SETTINGS[0]}")


def credits_key_setting(option: Any = UNSET, wallet: bool = False, base_url: Any = None) -> Optional[str]:
    """A prepaid credits key (a402_...): the credits_key option, else the
    AGENT402_CREDITS_KEY environment variable when no wallet option was passed
    (credits_key=None reads neither). base_url is the address as passed in code:
    the environment's key is not used at another host than _env_key_goes_to
    names, and a warning says so. Spaces, quotes and a leading "Bearer"
    around a pasted key are dropped. The key is never put in a message."""
    from_env = option is UNSET and not wallet
    raw = os.environ.get(CREDITS_KEY_SETTING) if from_env else (None if option is UNSET else option)
    if raw is None or raw == "":
        return None
    if from_env and not _env_key_goes_to(base_url):
        if raw.strip():
            warnings.warn(f"[agent402] {_held_text(base_url)}", UserWarning, stacklevel=4)
        return None
    key = raw
    if isinstance(raw, str) and len(raw) <= 512:
        key = re.sub(r"^bearer\s+", "", raw.strip(_WRAPPING), flags=re.I).strip(_WRAPPING)
        if key == "":
            return None
    if not isinstance(key, str) or not _CREDITS_KEY_RE.fullmatch(key):
        inner = ": it has a space or a line break inside it, so copy the key again in one piece" if isinstance(key, str) and re.search(r"\s", key) else ""
        raise ValueError(f'{CREDITS_KEY_SETTING if from_env else "credits_key"} is not a prepaid credits key (a402_ followed by 32 to 64 letters, digits, - or _){inner}')
    return key


def read_credits_balance(credits_key: Any, base_url: Any, user_agent: str, read_json: Callable) -> dict:
    """See credits_balance() in the package."""
    base = str(base_url_setting(base_url)).rstrip("/")
    page = f"{base}/credits/account"

    def no(reason: str, message: str, details: Any = None, left: Optional[float] = None) -> dict:
        return {"valid": False, "reason": reason, "balanceUsd": left, "message": message, "balancePage": page, "details": details}

    try:
        held = (credits_key is UNSET or not credits_key) and _env(CREDITS_KEY_SETTING) is not None and not _env_key_goes_to(base_url)
        key = None if held else credits_key_setting(credits_key)
    except ValueError as e:
        return no("malformed", str(e))
    if held:
        return no("not-set", f"{_held_text(base_url)}.")
    if not key:
        return no("not-set", f"No credits key is set: pass credits_key or set {CREDITS_KEY_SETTING}. Where credits are sold, {base}/credits sells them by card.")
    url = f"{base}/api/credits/balance"
    try:
        # The key is sent to this address only: a redirect is never followed.
        r = requests.get(url, headers={"Accept": "application/json", "User-Agent": user_agent, "Authorization": f"Bearer {key}"},
                         timeout=15, allow_redirects=False, stream=True)
    except (requests.ConnectionError, requests.Timeout) as e:
        raise network_error(e, url, "GET") from e
    try:
        body = read_json(r)
    except ValueError:
        body = None
    body = body if isinstance(body, dict) else None
    if r.status_code == 401:
        return no("unknown", f"The service does not recognize this credits key: it may be cut short, or it was revoked, refunded or replaced. Copy the whole key again, or sign in at {page}.", body)
    left = (body or {}).get("balanceUsd")
    if not r.ok or isinstance(left, bool) or not isinstance(left, (int, float)):
        said = said_of(body)
        raise error_of_answer(f"could not read the credits balance: HTTP {r.status_code} from /api/credits/balance{': ' + said if said else ''}",
                              502 if r.ok else r.status_code, body)
    if body and body.get("refund"):
        done = isinstance(body["refund"], dict) and body["refund"].get("state") == "refunded"
        return no("refunded", f"This balance is closed and its refund is {'done' if done else 'being sent'}, so the key pays for nothing.", body, left)
    if body and body.get("disabled") is True:
        return no("disabled", f"This credits key is switched off. Sign in at {page} to see why.", body, left)
    return {"valid": True, "reason": None, "balanceUsd": left, "balancePage": page, "details": body,
            "message": f"The key works. ${left:g} is left." if left > 0 else f"The key works, and its balance is empty. Add credits at {page} where they are on sale."}


# --- slow calls ------------------------------------------------------------------
# A slow route (its /api/pricing row carries async.recommended) is asked for with
# "Prefer: respond-async": the paid call answers 202 with a job link at once,
# the server runs it with that call's payment, and the link is polled (free)
# until the answer is there. The link must be on the service's own origin.
DEFAULT_ASYNC_TIMEOUT_SECONDS = 15 * 60
_MAX_POLL_FAILURES = 5
_MAX_POLL_REDIRECTS = 5


def wants_job(entry: dict) -> bool:
    advice = entry.get("async")
    return isinstance(advice, dict) and advice.get("recommended") is True


class JobAnswer:
    """A finished job's answer in the shape of a requests response."""

    def __init__(self, url: str, status: int, headers: dict, body: Any):
        self.url, self.status_code, self.headers = url, status, CaseInsensitiveDict(headers)
        self.content = _json.dumps(body).encode()
        self.text = self.content.decode()

    @property
    def ok(self) -> bool:
        return self.status_code < 400

    def json(self) -> Any:
        return _json.loads(self.content)


def _job_state(doc: dict) -> Optional[str]:
    if isinstance(doc.get("state"), str) and doc["state"]:
        return doc["state"]
    return {"working": "running", "completed": "succeeded", "failed": "failed", "cancelled": "failed"}.get(str(doc.get("status") or ""))


def _answer_of_job(url: str, doc: dict) -> JobAnswer:
    done = _job_state(doc) == "succeeded"
    part = doc.get("result" if done else "error")
    part = part if isinstance(part, dict) else {}
    status = part.get("httpStatus")
    status = status if isinstance(status, int) and not isinstance(status, bool) and status else (200 if done else 502)
    body = part["body"] if "body" in part else ({} if done else {"error": part.get("message") or doc.get("message") or "The job failed."})
    headers = {"content-type": "application/json", **{str(k).lower(): v for k, v in (part.get("headers") or {}).items() if isinstance(v, str)}}
    if not done and status in (502, 504):
        if isinstance(body, dict):
            body = {"originalStatus": status, **body}
        headers["x-agent402-original-status"], status = str(status), 503
    return JobAnswer(url, status, headers, body)


def collect_job(job_url: Any, base: str, slug: str, user_agent: str, read_json: Callable, *, first: Any = None,
                timeout: Optional[float] = None, sleep: Callable = None, now: Callable = None) -> JobAnswer:  # type: ignore[assignment]
    """Poll a job link until its answer is there; AsyncJobPendingError when it is
    still running at the end of the wait."""
    sleep, now = sleep or time.sleep, now or time.monotonic
    origin = lambda u: (urlsplit(u).scheme.lower(), urlsplit(u).netloc.lower())  # noqa: E731
    url = urljoin(f"{base}/", str(job_url)) if job_url else None
    if not url:
        raise AsyncJobPendingError(f'"{slug}" answered 202 without a job link', slug=slug)
    if origin(url) != origin(base):
        raise AsyncJobPendingError(f'"{slug}" named a job link on another origin; it was not followed', slug=slug)

    def wait_of(r: Any, doc: Any) -> float:
        raw = r.headers.get("Retry-After") if r is not None else None
        for v in (raw, doc.get("pollIntervalSeconds") if isinstance(doc, dict) else None):
            try:
                n = float(v)  # type: ignore[arg-type]
            except (TypeError, ValueError):
                continue
            if n == n and n >= 0:
                return max(1.0, min(30.0, n))
        return 5.0

    def poll() -> Any:
        at = url
        for _ in range(_MAX_POLL_REDIRECTS + 1):
            r = requests.get(at, headers={"Accept": "application/json", "User-Agent": user_agent}, timeout=60, allow_redirects=False, stream=True)
            if not 300 <= r.status_code < 400 or r.status_code == 304:
                return r
            to = urljoin(at, r.headers.get("Location") or "") if r.headers.get("Location") else None
            if not to or origin(to) != origin(base):
                break
            at = to
        raise AsyncJobPendingError(f'the job link for "{slug}" redirected somewhere it is not followed', job_url=url, slug=slug)

    deadline = now() + (timeout if timeout is not None else DEFAULT_ASYNC_TIMEOUT_SECONDS)
    doc: dict = {}
    wait, failures = wait_of(first, None) if first is not None else 1.0, 0
    while True:
        if now() + wait > deadline:
            raise AsyncJobPendingError(f'"{slug}" is still running; call it again with the same input to collect it, or read it from {url} (free) until it expires', job_url=url, slug=slug)
        sleep(wait)
        r = None
        try:
            r = poll()
        except (requests.ConnectionError, requests.Timeout):
            pass
        if r is None or r.status_code >= 500 or r.status_code == 429:
            failures += 1
            if failures >= _MAX_POLL_FAILURES:
                raise AsyncJobPendingError(f'the job link for "{slug}" could not be read ({f"HTTP {r.status_code}" if r is not None else "no answer"}); call it again with the same input to collect it', job_url=url, slug=slug)
            wait = wait_of(r, doc)
            continue
        if r.status_code in (404, 410):
            raise AsyncJobPendingError(f'the job for "{slug}" is {"expired" if r.status_code == 410 else "unknown"} at {url}', job_url=url, slug=slug, gone=True)
        failures = 0
        try:
            doc = read_json(r)
        except ValueError:
            doc = {}
        doc = doc if isinstance(doc, dict) else {}
        if _job_state(doc) in ("succeeded", "failed"):
            return _answer_of_job(url, doc)
        wait = wait_of(r, doc)


class OpenJobs:
    """The jobs of one client that were started and not collected, by call. The
    same call made again collects its job in place of paying for another."""

    def __init__(self, base: str, user_agent: str, read_json: Callable, timeout: Any = None):
        if timeout is not None and (isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not timeout > 0):
            raise ValueError("async_timeout_seconds must be a number of seconds over 0")
        self.base, self.user_agent, self.read_json, self.timeout = base, user_agent, read_json, timeout
        self.urls: dict = {}

    def _collect(self, key: str, slug: str, job_url: Any, first: Any = None) -> JobAnswer:
        try:
            r = collect_job(job_url, self.base, slug, self.user_agent, self.read_json, first=first, timeout=self.timeout)
        except AsyncJobPendingError as e:
            if e.job_url and not e.gone:  # type: ignore[attr-defined]
                self.urls[key] = e.job_url  # type: ignore[attr-defined]
            else:
                self.urls.pop(key, None)
            raise
        self.urls.pop(key, None)
        return r

    def resume(self, key: str, slug: str) -> Optional[JobAnswer]:
        url = self.urls.get(key)
        return self._collect(key, slug, url) if url else None

    def finish(self, key: str, slug: str, r: Any) -> Any:
        """`r`, or the final answer of the job it started."""
        if getattr(r, "status_code", None) != 202:
            return r
        url = r.headers.get("Location")
        if not url:
            try:
                doc = self.read_json(r)
            except ValueError:
                doc = None
            url = doc.get("statusUrl") if isinstance(doc, dict) else None
        return self._collect(key, slug, url, first=r)


# --- answers that did not arrive ------------------------------------------------
# A request that failed before, or while, its answer was read. The last two are
# a body cut off on the way, which requests does not count as a ConnectionError.
LOST = (requests.ConnectionError, requests.Timeout, requests.exceptions.ChunkedEncodingError, requests.exceptions.ContentDecodingError)
UNREAD_SECONDS = 600
_UNREAD_MAX = 200


class UnreadCalls:
    """The calls of one client that were paid for and whose answer never
    arrived whole, the oldest first: what was sent to pay for each. The same
    call made again sends the oldest that no other repeat is using, and is
    answered from the run it paid for (the server keeps an answer for ten
    minutes)."""

    def __init__(self, says_not_charged: Callable, read_body: Callable):
        self.says_not_charged, self.read_body = says_not_charged, read_body
        self.rows: list = []
        self._lock = threading.Lock()

    def take(self, key: str) -> Optional[dict]:
        with self._lock:
            self.rows = [r for r in self.rows if r["until"] > time.time()]
            row = next((r for r in self.rows if r["key"] == key and not r["using"]), None)
            if row is not None:
                row["using"] = True
            return row

    def release(self, row: dict) -> None:
        with self._lock:
            row["using"] = False

    def has(self, key: str, idem: str) -> bool:
        with self._lock:
            return any(r["key"] == key and r["idem"] == idem for r in self.rows)

    def _end(self, key: str, idem: str) -> None:
        with self._lock:
            self.rows = [r for r in self.rows if r["key"] != key or r["idem"] != idem]

    def _keep(self, key: str, headers: Optional[dict], idem: str, how: str, since: float) -> float:
        with self._lock:
            was = next((r for r in self.rows if r["key"] == key and r["idem"] == idem), None)
            if was is None:
                was = {"key": key, "idem": idem, "until": since + UNREAD_SECONDS}
                self.rows.append(was)
                del self.rows[:-_UNREAD_MAX]
            was.update(headers=headers, how=how, using=False)
            return was["until"]

    def _open(self, r: Any) -> bool:
        """Whether a failed answer leaves open if the call was charged."""
        if r.ok or not (r.status_code >= 500 or r.status_code in (402, 409)) or self.says_not_charged(r):
            return False
        body = self.read_body(r)
        reason = body.get("reason") if isinstance(body, dict) else None
        if r.status_code == 402:
            return isinstance(body, dict) and (body.get("retry") == "same-payment" or reason in ("settlement-unconfirmed", "settlement-pending"))
        return r.status_code != 409 or reason != "consumed"

    def send(self, once: Callable, *, key: str, url: str, method: str, slug: str, headers: Optional[dict], idem: str, how: str) -> Any:
        """One paid request, its answer read to the end by `once()`. When the connection breaks
        first it is sent once more as it was; an x402 fetch would sign another
        payment, so that is left to the caller."""
        sent_at = time.time()  # the ten minutes are counted from the first send, never from the failure
        for again in (False, True):
            try:
                r = once()
                break
            except LOST as e:
                if isinstance(e, Agent402Error):
                    raise
                if not again and how != "fetch" and not isinstance(e, requests.Timeout) and "timed out" not in str(e).lower():
                    continue
                until = self._keep(key, headers, idem, how, sent_at)
                raise network_error(e, url, method, slug=slug, paid="unknown", until=until, how=how) from e
        if self._open(r):
            self._keep(key, headers, idem, how, sent_at)
        else:
            self._end(key, idem)
        return r

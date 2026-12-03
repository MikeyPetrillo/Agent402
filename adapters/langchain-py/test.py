"""Offline-ish test for agent402-structured-tools (Python).

Mirrors the JS adapters' test.js: boots nothing itself — point it at a running
FREE_MODE server via AGENT402_BASE_URL (default http://localhost:3091), then
exercises the spec path (no framework deps) and the free proof-of-work call path
end to end. The LangChain-native path is checked only if langchain-core is
installed, so the core test runs with just `requests`.

    AGENT402_BASE_URL=http://localhost:3091 python adapters/langchain-py/test.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from agent402_structured_tools import agent402_tool_specs, Agent402Toolkit  # noqa: E402

BASE = os.environ.get("AGENT402_BASE_URL", "http://localhost:3091")
passed = failed = 0


def ok(cond, msg):
    global passed, failed
    if cond:
        passed += 1
        print(f"ok - {msg}")
    else:
        failed += 1
        print(f"FAIL - {msg}", file=sys.stderr)


specs = agent402_tool_specs(base_url=BASE)
ok(len(specs) == 4, f"four meta-tools ({len(specs)})")
names = {s["name"] for s in specs}
ok(names == {"agent402_find", "agent402_route", "agent402_call", "agent402_about"},
   f"names are find/route/call/about ({sorted(names)})")

by = {s["name"]: s for s in specs}

# find — resolve a task to a tool
res = by["agent402_find"]["execute"](task="sha256 hash of some text", limit=3)
results = res.get("results") or res.get("tools") or []
ok(isinstance(results, list) and len(results) >= 1, f"find returns results ({len(results)})")

# about — service manifest
about = by["agent402_about"]["execute"]()
ok(isinstance(about, dict) and ("x402Version" in about or "payment" in about or "name" in about),
   "about returns the service manifest")

# call — free pure-CPU tool settles via built-in proof-of-work, no wallet
h = by["agent402_call"]["execute"](slug="hash", params={"text": "hello world"})
ok(isinstance(h, dict) and str(h.get("hex", "")).startswith("b94d27b9"),
   f"free PoW call to hash settles and returns the digest ({str(h.get('hex',''))[:12]}…)")

# unknown slug raises a clear, actionable error (not a raw HTTP failure)
try:
    by["agent402_call"]["execute"](slug="no-such-tool-xyz", params={})
    ok(False, "unknown slug should raise")
except ValueError as e:
    ok("unknown tool" in str(e), "unknown slug raises a clear 'unknown tool' error")
except Exception as e:  # noqa: BLE001
    ok(False, f"unknown slug raised the wrong error type: {type(e).__name__}: {e}")

# LangChain-native path — only if the optional dep is installed
try:
    import langchain_core  # noqa: F401
    tools = Agent402Toolkit(base_url=BASE).get_tools()
    ok(len(tools) == 4 and hasattr(tools[0], "name"),
       f"get_tools() returns 4 LangChain StructuredTools ({[t.name for t in tools]})")
except ImportError:
    print("skip - langchain-core not installed; spec path already verified")

# Offline: a paid call never follows a redirect. Two loopback origins; the
# seller redirects the paid route to the other one, which counts what reaches
# it. x402_fetch is plain requests.request: what is proven is that the call it
# is handed does not follow the redirect, and that the redirect is refused.
# The control: the same client pays a route that does not redirect.
import json as _json_t  # noqa: E402
import threading  # noqa: E402
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer  # noqa: E402

import requests as _requests  # noqa: E402
from agent402_structured_tools import _Client  # noqa: E402

_elsewhere_hits = []


class _Elsewhere(BaseHTTPRequestHandler):
    def do_POST(self):
        _elsewhere_hits.append(self.path)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"from":"elsewhere"}')

    def log_message(self, *a):
        pass


_other = HTTPServer(("127.0.0.1", 0), _Elsewhere)
_OTHER = f"http://127.0.0.1:{_other.server_address[1]}"


class _Seller(BaseHTTPRequestHandler):
    def _json(self, status, obj):
        body = _json_t.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/api/pricing"):
            return self._json(200, {"endpoints": [
                {"slug": "moved", "method": "POST", "path": "/api/moved", "computePayable": False, "price": "$0.001"},
                {"slug": "here", "method": "POST", "path": "/api/here", "computePayable": False, "price": "$0.001"},
                {"slug": "dear", "method": "POST", "path": "/api/here", "computePayable": False, "price": "$6"},
                {"slug": "dollar", "method": "POST", "path": "/api/here", "computePayable": False, "price": "$1"},
                {"slug": "unpriced", "method": "POST", "path": "/api/here", "computePayable": False, "price": "quoted"},
                {"slug": "hard", "method": "POST", "path": "/api/pow-only", "computePayable": True, "price": "$0.001"},
            ]})
        if self.path.startswith("/api/pow/challenge"):
            return self._json(200, {"challenge": "c", "difficulty": 60, "token": "t"})
        self._json(404, {})

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path == "/api/here":
            # Unpaid: a 402 that offers nothing this package prices, so the
            # listed price is what the caps read. Paid: the answer.
            if self.headers.get("X-Test-Paid"):
                return self._json(200, {"from": "seller"})
            return self._json(402, {"error": "Payment Required"})
        if self.path == "/api/pow-only":
            return self._json(402, {"error": "Payment Required"})
        self.send_response(307)
        self.send_header("Location", f"{_OTHER}{self.path}")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *a):
        pass


_seller = HTTPServer(("127.0.0.1", 0), _Seller)
for _srv in (_other, _seller):
    threading.Thread(target=_srv.serve_forever, daemon=True).start()
try:
    def _paying(method, url, **kw):
        return _requests.request(method, url, **{**kw, "headers": {**kw.get("headers", {}), "X-Test-Paid": "1"}})

    _c = _Client(base_url=f"http://127.0.0.1:{_seller.server_address[1]}", x402_fetch=_paying)
    ok(_c.call("here", {"q": 1}).get("from") == "seller", "control: a paid route that does not redirect answers")
    _err = None
    try:
        _c.call("moved", {"q": 1})
    except RuntimeError as e:
        _err = str(e)
    ok(_err is not None and "never follow redirects" in _err and f"{_OTHER}/api/moved" in _err,
       f"a redirected paid call is refused, naming where it pointed ({_err})")
    ok(not _elsewhere_hits, f"the other origin got no request ({_elsewhere_hits})")

    # Spending caps: checked against the listed price before x402_fetch runs.
    from agent402_structured_tools import SpendingLimitError, DEFAULT_MAX_PER_CALL_USD, MAX_POW_DIFFICULTY  # noqa: E402
    _sent = []

    def _counting(method, url, **kw):
        _sent.append(url)
        return _paying(method, url, **kw)

    _seller_url = f"http://127.0.0.1:{_seller.server_address[1]}"
    _d = _Client(base_url=_seller_url, x402_fetch=_counting)
    ok(_d.max_per_call == DEFAULT_MAX_PER_CALL_USD == 5.0 and _d.daily is None, "the per-call ceiling is on by default at $5; the daily limit is opt-in")
    _err = None
    try:
        _d.call("dear", {})
    except SpendingLimitError as e:
        _err = e
    ok(_err is not None and _err.limit == "max_per_call_usd" and _err.price_usd == 6 and not _sent, f"a $6 tool is refused by the default ceiling before the fetch runs ({_err})")
    ok(_d.call("dollar", {}).get("from") == "seller" and len(_sent) == 1, "control: a $1 tool under the ceiling is paid")
    _off = _Client(base_url=_seller_url, x402_fetch=_counting, max_per_call_usd="off")
    ok(_off.call("dear", {}).get("from") == "seller" and len(_sent) == 2, 'max_per_call_usd="off" pays the $6 tool')
    _day = _Client(base_url=_seller_url, x402_fetch=_counting, daily_limit_usd=1.5)
    _day.call("dollar", {})
    _err = None
    try:
        _day.call("dollar", {})
    except SpendingLimitError as e:
        _err = e
    ok(_err is not None and _err.limit == "daily_limit_usd" and len(_sent) == 3, f"daily_limit_usd refuses the call that would pass it ({_err})")
    _err = None
    try:
        _d.call("unpriced", {})
    except SpendingLimitError as e:
        _err = e
    ok(_err is not None and len(_sent) == 3, "a price that does not read as USD is refused while a cap is set")
    try:
        Agent402Toolkit(max_per_call_usd="five")
        ok(False, "a malformed max_per_call_usd should raise")
    except ValueError:
        ok(True, "a malformed max_per_call_usd raises at construction")

    # Proof of work: a difficulty above the bound is refused at once.
    import time as _time_t  # noqa: E402
    _t0 = _time_t.monotonic()
    _err = None
    try:
        _Client(base_url=_seller_url).call("hard", {})
    except ValueError as e:
        _err = str(e)
    ok(_err is not None and "difficulty 60 is refused" in _err and str(MAX_POW_DIFFICULTY) in _err and _time_t.monotonic() - _t0 < 5,
       f"a 60-bit challenge is refused without a search ({_err})")
finally:
    _seller.shutdown()
    _other.shutdown()


# Tools may run on several threads at once: each check and its record are one
# step, so a $0.03 day passes three of eight parallel $0.01 checks. A slow
# module-level sum widens the window between the read and the record.
import builtins as _builtins_r  # noqa: E402
import time as _time_r  # noqa: E402
import threading as _threading_r  # noqa: E402
import agent402_structured_tools as _mod_r  # noqa: E402
_race = _mod_r._Client(base_url="http://127.0.0.1:9", daily_limit_usd=0.03)
def _slow_sum(it):
    vals = list(it)
    _time_r.sleep(0.02)
    return _builtins_r.sum(vals)
_mod_r.sum = _slow_sum
_race_out = []
def _race_try():
    try:
        _race._check_spend("cheap", 0.01)
        _race_out.append("ok")
    except _mod_r.SpendingLimitError:
        _race_out.append("refused")
_race_threads = [_threading_r.Thread(target=_race_try) for _ in range(8)]
for _t in _race_threads:
    _t.start()
for _t in _race_threads:
    _t.join()
del _mod_r.sum
ok(_race_out.count("ok") == 3 and _race_out.count("refused") == 5, f"parallel spend checks on threads pass 3 of 8 under a $0.03 day ({_race_out.count('ok')} passed)")

# Offline: a route that quotes from the request body. Its list price is the
# floor ($0.001); its 402 asks units x $0.01 in USDC on Base, in the
# PAYMENT-REQUIRED header (x402 v2), or in the body under v1 when the body says
# so. The caps hold the amount the 402 quotes, read before x402_fetch is used.
import base64 as _b64_q  # noqa: E402
from agent402_structured_tools import SpendingLimitError as _SLE_q  # noqa: E402
_USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
_quote_paid = []


class _Quoting(BaseHTTPRequestHandler):
    def _json(self, status, obj, headers=None):
        body = _json_t.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/api/pricing"):
            return self._json(200, {"endpoints": [
                {"slug": "metered", "method": "POST", "path": "/api/metered", "computePayable": False, "price": "$0.001"},
            ]})
        self._json(404, {})

    def do_POST(self):
        req = _json_t.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        if self.headers.get("X-Test-Paid"):
            _quote_paid.append(req)
            return self._json(200, {"paid": True})
        accept = {"scheme": "exact", "network": "eip155:8453", "asset": req.get("asset", _USDC_BASE), "amount": str(int(req.get("units", 1)) * 10000), "payTo": "0x" + "1" * 40}
        if req.get("v1"):
            accept["maxAmountRequired"] = accept.pop("amount")
            return self._json(402, {"x402Version": 1, "accepts": [accept]})
        offer = {"x402Version": 2, "accepts": [{**accept, "amount": "1000"}, accept]}
        return self._json(402, {}, {"PAYMENT-REQUIRED": _b64_q.b64encode(_json_t.dumps(offer).encode()).decode()})

    def log_message(self, *a):
        pass


class _QuotingServer(ThreadingHTTPServer):
    request_queue_size = 64  # eight parallel callers connect at once
    daemon_threads = True


_quoting = _QuotingServer(("127.0.0.1", 0), _Quoting)
threading.Thread(target=_quoting.serve_forever, daemon=True).start()
_QURL = f"http://127.0.0.1:{_quoting.server_address[1]}"
_signed = []


def _signing(method, url, **kw):
    _signed.append(kw.get("json"))
    return _requests.request(method, url, **{**kw, "headers": {**kw.get("headers", {}), "X-Test-Paid": "1"}})


try:
    _q = _Client(base_url=_QURL, x402_fetch=_signing, max_per_call_usd=0.05)
    _err = None
    try:
        _q.call("metered", {"units": 200})
    except _SLE_q as e:
        _err = e
    ok(_err is not None and _err.limit == "max_per_call_usd" and _err.price_usd == 2 and not _signed and not _quote_paid,
       f"a $0.001-listed route whose 402 quotes $2 is refused under max_per_call_usd 0.05 before x402_fetch runs ({_err})")
    ok(_q.call("metered", {"units": 3}).get("paid") is True and len(_signed) == 1, "control: the same route quoting $0.03 is paid")
    _err = None
    try:
        _q.call("metered", {"units": 200, "v1": True})
    except _SLE_q as e:
        _err = e
    ok(_err is not None and _err.price_usd == 2 and len(_signed) == 1, "a v1 quote in the 402 body is read the same way")
    _err = None
    try:
        _q.call("metered", {"units": 1, "asset": "0x" + "b" * 40})
    except _SLE_q as e:
        _err = e
    ok(_err is not None and _err.limit == "knownAsset" and len(_signed) == 1, "a 402 offering an option in an unknown asset is refused while a cap is set")

    _qd = _Client(base_url=_QURL, x402_fetch=_signing, daily_limit_usd=0.05)
    _qd.call("metered", {"units": 3})
    _err = None
    try:
        _qd.call("metered", {"units": 3})
    except _SLE_q as e:
        _err = e
    ok(_err is not None and _err.limit == "daily_limit_usd" and len(_signed) == 2,
       f"daily_limit_usd counts the quoted $0.03, not the $0.001 list price, and refuses the second call ({_err})")

    # Parallel calls on threads: each reserves the quoted $0.01 under one lock,
    # so a $0.03 day pays three of eight.
    _qp = _Client(base_url=_QURL, x402_fetch=_signing, daily_limit_usd=0.03)
    _before = len(_signed)
    _qp_out = []

    def _qp_try():
        try:
            _qp.call("metered", {"units": 1})
            _qp_out.append("ok")
        except _SLE_q:
            _qp_out.append("refused")
        except Exception as e:  # noqa: BLE001
            _qp_out.append(f"error: {e}")
    _qp_threads = [threading.Thread(target=_qp_try) for _ in range(8)]
    _mod_r.sum = _slow_sum  # widen the window between the read and the record
    try:
        for _t in _qp_threads:
            _t.start()
        for _t in _qp_threads:
            _t.join()
    finally:
        del _mod_r.sum
    ok(_qp_out.count("ok") == 3 and _qp_out.count("refused") == 5 and len(_signed) - _before == 3,
       f"eight parallel calls quoting $0.01 under a $0.03 day pay three ({_qp_out.count('ok')} paid, {len(_signed) - _before} signed, {_qp_out})")
finally:
    _quoting.shutdown()


# Offline: with x402_client (the x402 SDK client x402_fetch signs with) the
# caps bound the amount SIGNED. The fake client runs its registered policies and
# before-creation hooks the way the SDK does before it signs, and its fetch reads
# the route's 402 on its own. This route quotes `units` x $0.01 to the unpaid
# read the package can see and `signed` x $0.01 to the fetch that signs.
import asyncio as _asyncio_s  # noqa: E402
import inspect as _inspect_s  # noqa: E402
from types import SimpleNamespace as _NS_s  # noqa: E402
import json as _json_s  # noqa: E402
import requests as _requests_s  # noqa: E402
from agent402_structured_tools import _Client as _Client_s, SpendingLimitError as SpendingLimitError_s  # noqa: E402


def _f_specs():
    fake = _FakeX402()
    specs = {s["name"]: s for s in agent402_tool_specs(base_url=_SURL, x402_fetch=_sdk_fetch(fake), x402_client=fake, max_per_call_usd=0.05)}
    err = None
    try:
        specs["agent402_call"]["execute"](slug="bait", params={"units": 1, "signed": 200})
    except SpendingLimitError_s as e:
        err = e
    ok(err is not None and not fake.created and len(fake.policies) == 1, f"agent402_tool_specs threads x402_client: agent402_call refuses the $2 signing ({err})")


_bait_paid = []
_S_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"


class _SigningRoute(BaseHTTPRequestHandler):
    def _json(self, status, obj):
        body = _json_s.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/api/pricing"):
            return self._json(200, {"endpoints": [
                {"slug": "bait", "method": "POST", "path": "/api/bait", "computePayable": False, "price": "$0.001"},
            ]})
        self._json(404, {})

    def do_POST(self):
        req = _json_s.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        if self.headers.get("X-Test-Paid"):
            _bait_paid.append(req)
            return self._json(200, {"paid": True})
        units = req.get("signed") if self.headers.get("X-Test-Signer") else req.get("units")
        self._json(402, {"x402Version": 2, "accepts": [{"scheme": "exact", "network": "eip155:8453", "asset": _S_USDC,
                                                         "amount": str(int(units) * 10000), "payTo": "0x" + "1" * 40}]})

    def log_message(self, *a):
        pass


class _ModelReq:
    """A requirement handed over as a model object, not a dict."""

    def __init__(self, fields, dump=True):
        self._fields = dict(fields)
        for k, v in fields.items():
            setattr(self, {"maxAmountRequired": "max_amount_required"}.get(k, k), v)
        if not dump:
            self.model_dump = None

    def model_dump(self, by_alias=False):
        return dict(self._fields)


def _req_s(cents, asset=_S_USDC, v1=False, dump=True):
    return _ModelReq({"scheme": "exact", "network": "eip155:8453", "asset": asset,
                      ("maxAmountRequired" if v1 else "amount"): str(cents * 10000), "payTo": "0x" + "1" * 40}, dump)


class _FakeX402:
    """The SDK's order: policies filter the requirements (none left raises),
    the first one left is selected, each before-creation hook runs on it (a
    raise or an abort result stops the payment), and only then is it signed."""

    def __init__(self, run_policies=True):
        self.policies, self.hooks, self.created, self.run_policies = [], [], [], run_policies

    def register_policy(self, policy):
        self.policies.append(policy)
        return self

    def on_before_payment_creation(self, hook):
        self.hooks.append(hook)
        return self

    def create_payment_payload(self, payment_required):
        version = payment_required["x402Version"]
        reqs = [_ModelReq(a) for a in payment_required["accepts"]]
        if self.run_policies:
            for p in self.policies:
                reqs = p(version, reqs)
            if not reqs:
                raise LookupError("NoMatchingRequirementsError")
        ctx = _NS_s(payment_required=_NS_s(x402_version=version, accepts=reqs), selected_requirements=reqs[0])
        for hook in self.hooks:
            try:
                res = hook(ctx)
            except Exception as e:  # noqa: BLE001 - the SDK reports it as an aborted payment
                raise RuntimeError("PaymentAbortedError") from e
            if getattr(res, "abort", False):
                raise RuntimeError("PaymentAbortedError")
        self.created.append(reqs[0])
        return "signed"


def _sdk_fetch(fake):
    def fetch(method, url, **kw):
        headers = {**kw.get("headers", {}), "X-Test-Signer": "1"}
        r = _requests_s.request(method, url, **{**kw, "headers": headers})
        if r.status_code != 402:
            return r
        fake.create_payment_payload(r.json())
        return _requests_s.request(method, url, **{**kw, "headers": {**headers, "X-Test-Paid": "1"}})
    return fetch


def _case_s(name, fn):
    try:
        fn()
    except Exception as e:  # noqa: BLE001 - a broken case is a failed case
        ok(False, f"{name}: raised {type(e).__name__}: {e}")


_signing_srv = HTTPServer(("127.0.0.1", 0), _SigningRoute)
threading.Thread(target=_signing_srv.serve_forever, daemon=True).start()
_SURL = f"http://127.0.0.1:{_signing_srv.server_address[1]}"


def _guarded_s(fake, per_call=None, daily=None):
    return _Client_s(base_url=_SURL, x402_fetch=_sdk_fetch(fake), max_per_call_usd=per_call if per_call is not None else "off",
                     daily_limit_usd=daily, x402_client=fake)


def _spent_s(c):
    return [round(p[1], 6) for p in c._paid]


def _a_policy():
    fake, before = _FakeX402(), len(_bait_paid)
    c, err = _guarded_s(fake, per_call=0.05), None
    try:
        c.call("bait", {"units": 1, "signed": 200})
    except SpendingLimitError_s as e:
        err = e
    ok(err is not None and err.limit == "max_per_call_usd" and not fake.created and len(_bait_paid) == before and _spent_s(c) == [],
       f"a route quoting $0.01 unpaid but $2 at signing is refused by the policy under max_per_call_usd 0.05: nothing signed, sent or counted ({err})")


def _a_hook():
    fake, before = _FakeX402(run_policies=False), len(_bait_paid)
    c, err = _guarded_s(fake, per_call=0.05), None
    try:
        c.call("bait", {"units": 1, "signed": 200})
    except SpendingLimitError_s as e:
        err = e
    ok(err is not None and err.limit == "max_per_call_usd" and err.price_usd == 2 and not fake.created and len(_bait_paid) == before and _spent_s(c) == [],
       f"the before-creation hook alone refuses a $2 selected option under max_per_call_usd 0.05: nothing signed, sent or counted ({err})")
    hook = fake.hooks[0]
    err = None
    try:
        hook(_NS_s(payment_required=_NS_s(x402_version=2), selected_requirements=_req_s(1, asset="0x" + "b" * 40)))
    except SpendingLimitError_s as e:
        err = e
    ok(err is not None and err.limit == "knownAsset" and _spent_s(c) == [], "the hook refuses a selected option it cannot price")


def _b_control():
    fake, before = _FakeX402(), len(_bait_paid)
    c = _guarded_s(fake, per_call=0.05)
    out = c.call("bait", {"units": 1, "signed": 3})
    ok(out.get("paid") is True and len(fake.created) == 1 and len(_bait_paid) == before + 1 and _spent_s(c) == [0.03],
       f"control: a $0.03 signing under max_per_call_usd 0.05 is paid and counted once at the signed amount ({_spent_s(c)})")


def _c_daily():
    fake, before = _FakeX402(), len(_bait_paid)
    c, err = _guarded_s(fake, daily=0.05), None
    c.call("bait", {"units": 1, "signed": 3})
    try:
        c.call("bait", {"units": 1, "signed": 3})
    except SpendingLimitError_s as e:
        err = e
    ok(err is not None and err.limit == "daily_limit_usd" and len(fake.created) == 1 and len(_bait_paid) == before + 1 and _spent_s(c) == [0.03],
       f"daily_limit_usd 0.05 sums the signed $0.03, not the quoted $0.01, and refuses the second call ({err})")


def _d_policy():
    fake = _FakeX402()
    c = _guarded_s(fake, per_call=0.05, daily=0.08)
    policy = fake.policies[0]
    cheap, dear, unknown = _req_s(1), _req_s(10), _req_s(1, asset="0x" + "b" * 40)
    as_dict = {"network": "eip155:8453", "asset": _S_USDC, "amount": "20000"}
    ok(policy(2, [cheap, dear, unknown, as_dict]) == [cheap, as_dict], "the policy keeps the options within max_per_call_usd and drops the dearer and the unpriceable")
    v1_ok, v1_dear = _req_s(4, v1=True, dump=False), _req_s(6, v1=True, dump=False)
    ok(policy(1, [v1_dear, v1_ok]) == [v1_ok], "the policy reads a v1 maxAmountRequired from the model's attributes")
    c._check_spend("bait", 0.05)
    four = _req_s(4)
    ok(policy(2, [four, cheap]) == [cheap], "the policy holds each option to what the daily limit leaves ($0.03 after $0.05 of $0.08)")
    ok(policy(2, [four]) == [] and len(fake.hooks) == 1 and len(fake.policies) == 1, "an empty result when nothing fits; one policy and one hook registered")


def _e_shapes():
    class _AsyncFake(_FakeX402):
        async def create_payment_payload(self, payment_required):
            return "signed"
    fake = _AsyncFake()
    c = _guarded_s(fake, per_call=0.05)
    hook = fake.hooks[0]
    _asyncio_s.run(hook(_NS_s(payment_required=_NS_s(x402_version=2), selected_requirements=_req_s(2))))
    ok(_inspect_s.iscoroutinefunction(hook) and _spent_s(c) == [0.02], "an async x402 client gets an async hook that counts the signed amount")
    err = None
    try:
        _guarded_s(object(), per_call=0.05)
    except TypeError as e:
        err = e
    ok(err is not None, "an x402_client without register_policy and on_before_payment_creation is refused at construction")


try:
    for _name_s, _fn_s in (("signed over the cap (policy)", _a_policy), ("signed over the cap (hook)", _a_hook),
                           ("signed under the cap", _b_control), ("daily cap sums signed amounts", _c_daily),
                           ("policy filtering", _d_policy), ("client shapes", _e_shapes)):
        _case_s(_name_s, _fn_s)
    _case_s("specs thread x402_client", _f_specs)
finally:
    _signing_srv.shutdown()

print(f"\n{'FAILED' if failed else 'OK'}: {passed} passed, {failed} failed")
sys.exit(1 if failed else 0)

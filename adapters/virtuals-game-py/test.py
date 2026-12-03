"""Test for agent402-worker-functions (Python).

Offline: a FREE_MODE server on port 0 (booted here through
scripts/lib/boot-server.js, or the one AGENT402_BASE_URL names) serves the
catalog and the free tools, and a loopback stub serves wallet-only routes that
answer 402, so the wallet paths send nothing anywhere else. The GAME SDK
(game-sdk==0.1.5, the extra's exact pin) drives the functions through its own
Function.execute(fn_id=..., args={name: {"value": ...}}), the call its Agent and
Worker make. Under CI a missing game-sdk fails the test; it is never skipped.

    python3 -m pip install requests "game-sdk==0.1.5"
    python3 adapters/virtuals-game-py/test.py
"""
import hashlib
import json
import os
import re
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
from agent402_worker_functions import (  # noqa: E402
    FLAGSHIP_SLUGS, DEFAULT_MAX_PER_CALL_USD, MAX_ROWS, InputError,
    agent402_function_specs, agent402_functions, agent402_worker_config, coerce_arg,
)

passed = failed = 0


def ok(cond, msg):
    global passed, failed
    if cond:
        passed += 1
        print(f"ok - {msg}")
    else:
        failed += 1
        print(f"FAIL - {msg}", file=sys.stderr)


try:
    import game_sdk  # noqa: F401
    from game_sdk.game.custom_types import Function, FunctionResultStatus
    from game_sdk.game.agent import WorkerConfig
    from importlib.metadata import version as _dist_version
    HAVE_GAME = True
except ImportError:
    HAVE_GAME = False
if not HAVE_GAME and os.environ.get("CI"):
    print('FAIL - game-sdk is not installed (python3 -m pip install "game-sdk==0.1.5"); under CI the SDK path is never skipped', file=sys.stderr)
    sys.exit(1)

# The server: the one AGENT402_BASE_URL names, else a FREE_MODE boot on port 0.
boot = None
BASE = os.environ.get("AGENT402_BASE_URL")
if not BASE:
    script = (
        'import { bootServer } from "./scripts/lib/boot-server.js";'
        'const s = await bootServer({ env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off" }, stores: "worker-functions-py" });'
        'console.log("URL " + s.url);'
        'process.stdin.resume(); process.stdin.on("end", async () => { await s.stop(); process.exit(0); });'
    )
    boot = subprocess.Popen(["node", "--input-type=module", "-e", script], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    for line in boot.stdout:
        if line.startswith("URL "):
            BASE = line[4:].strip()
            break
    if not BASE:
        print("FAIL - the FREE_MODE server did not boot", file=sys.stderr)
        sys.exit(1)

# The wallet-only stub.
seen = {"paid": 0, "requests": 0}


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def _send(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        seen["requests"] += 1
        if self.path.startswith("/api/pricing"):
            return self._send(200, {"endpoints": [
                {"slug": "dear", "name": "Dear", "method": "POST", "path": "/api/dear", "price": "$6", "computePayable": False, "category": "test", "description": "Over the default ceiling"},
                {"slug": "cheap", "name": "Cheap", "method": "POST", "path": "/api/cheap", "price": "$0.01", "computePayable": False, "category": "test", "description": "Under the default ceiling"},
            ]})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        seen["requests"] += 1
        n = int(self.headers.get("content-length") or 0)
        self.rfile.read(n)
        if self.headers.get("X-Test-Paid"):
            seen["paid"] += 1
            return self._send(200, {"paid": True})
        return self._send(402, {"error": "payment required"})


stub = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=stub.serve_forever, daemon=True).start()
STUB = f"http://127.0.0.1:{stub.server_address[1]}"

try:
    # The default flagship list is the hosted connector's (src/mcp-flagship.js).
    src = open(os.path.join(ROOT, "src", "mcp-flagship.js"), encoding="utf8").read()
    macro = re.search(r'export const MACRO_SERIES_SLUG = "([^"]+)";', src).group(1)
    body = re.search(r"export const FLAGSHIP_SLUGS = \[([\s\S]*?)\];", src).group(1)
    server_list = []
    for line in body.split("\n"):
        t = re.sub(r"//.*$", "", line).strip().rstrip(",")
        if t:
            server_list.append(macro if t == "MACRO_SERIES_SLUG" else json.loads(t))
    ok(len(server_list) >= 5 and tuple(server_list) == FLAGSHIP_SLUGS, f"FLAGSHIP_SLUGS matches the connector's flagship list ({', '.join(server_list)})")

    # Argument reading.
    ok(coerce_arg("3", {"type": "integer"}) == 3 and coerce_arg("2.5", {"type": "number"}) == 2.5, "numbers are read from text")
    ok(coerce_arg("true", {"type": "boolean"}) is True and coerce_arg("false", {"type": "boolean"}) is False, "booleans are read from text")
    ok(coerce_arg('{"a":1}', {"type": "object"}) == {"a": 1} and coerce_arg("[1]", {"type": "array"}) == [1], "objects and arrays are read from JSON text")
    for v, t in [("x", "number"), ("1.5", "integer"), ("yes", "boolean"), ("[1]", "object"), ("{", "object"), ("{}", "array")]:
        try:
            coerce_arg(v, {"type": t})
            ok(False, f"{v!r} as {t} should raise")
        except InputError:
            ok(True, f"a value that does not read is an input error, never a guessed default ({v!r} as {t})")

    built = agent402_function_specs(base_url=BASE)
    names = [s["name"] for s in built["specs"]]
    ok(names[:4] == ["agent402_search", "agent402_find", "agent402_call", "agent402_about"], "four catalog functions first: search, find, call, about")
    import requests
    pricing = requests.get(f"{BASE}/api/pricing", timeout=30).json()
    listed = {e["slug"] for e in pricing["endpoints"]}
    ok(len(built["slugs"]) >= 3 and all(s in listed for s in built["slugs"]), f"each flagship function is a tool the server lists ({', '.join(built['slugs'])})")
    ok(sorted(built["slugs"] + built["skipped"]) == sorted(FLAGSHIP_SLUGS) and all(s not in listed for s in built["skipped"]), f"a flagship the server does not list is skipped and named ({', '.join(built['skipped']) or 'none'})")
    ok(len(set(names)) == len(names) and all(re.fullmatch(r"[a-z0-9_]{1,64}", n) for n in names), "every function name is unique and in GAME's name form")
    by = {s["name"]: s for s in built["specs"]}
    weather = by.get("agent402_weather_current")
    ok(weather is not None and weather["args"] and ("Wallet-only" in weather["description"] or "Free tier" in weather["description"]), "a flagship function carries its input fields and says how it is paid")
    ok(len(agent402_function_specs(base_url=BASE, slugs=[])["specs"]) == 4, "slugs=[] gives the four catalog functions alone")

    st, fb, _ = by["agent402_search"]["executable"](query="sha256")
    s1 = json.loads(fb)
    ok(st == "done" and any(r["slug"] == "hash" for r in s1["results"]), "agent402_search finds the hash tool for 'sha256'")
    s2 = json.loads(by["agent402_search"]["executable"](query="hash", limit="1")[1])
    ok(s2["returned"] == 1 and s2["matched"] > 1 and s2["truncated"] is True and s2["complete"] is False, "a capped search says so in fields")
    ok(json.loads(by["agent402_search"]["executable"](query="a", limit="999")[1])["returned"] == MAX_ROWS, f"limit is held to {MAX_ROWS} rows")
    ok(by["agent402_search"]["executable"](query="  ")[0] == "failed", "an empty query fails and names the argument")

    want = hashlib.sha256(b"hello world").hexdigest()
    if HAVE_GAME:
        ok(_dist_version("game-sdk") == "0.1.5", f"the pinned GAME SDK is the one installed ({_dist_version('game-sdk')})")
        fns = agent402_functions(base_url=BASE, slugs=["hash"])
        fmap = {f.fn_name: f for f in fns["functions"]}
        ok(all(isinstance(f, Function) for f in fns["functions"]) and "agent402_hash" in fmap, "agent402_functions returns game_sdk Functions, a per-slug one included")
        r_find = fmap["agent402_find"].execute(fn_id="a1", args={"task": {"value": "sha256 hash of a string"}, "k": {"value": "3"}})
        ok(r_find.action_status == FunctionResultStatus.DONE and any(r["slug"] == "hash" and r["example"] for r in json.loads(r_find.feedback_message)["results"]), "agent402_find through Function.execute resolves the task with a ready example")
        r_call = fmap["agent402_call"].execute(fn_id="a2", args={"slug": {"value": "hash"}, "params": {"value": json.dumps({"text": "hello world", "algo": "sha256"})}})
        ok(r_call.action_status == FunctionResultStatus.DONE and json.loads(r_call.feedback_message)["hex"] == want, "agent402_call ran the free-tier tool and returned sha256('hello world')")
        r_bad = fmap["agent402_call"].execute(fn_id="a3", args={"slug": {"value": "hash"}, "params": {"value": "{not json"}})
        ok(r_bad.action_status == FunctionResultStatus.FAILED and "nothing was called" in r_bad.feedback_message, "params that are not a JSON object fail before any call")
        r_slug = fmap["agent402_hash"].execute(fn_id="a4", args={"text": {"value": "hello world"}, "algo": {"value": "sha256"}})
        ok(r_slug.action_status == FunctionResultStatus.DONE and json.loads(r_slug.feedback_message)["hex"] == want, "a per-slug function reads its args and returns the tool's JSON")
        r_miss = fmap["agent402_hash"].execute(fn_id="a5", args={"algo": {"value": "sha256"}})
        ok(r_miss.action_status == FunctionResultStatus.FAILED and "'text'" in r_miss.feedback_message, "a missing required field fails before any call and names it")
        r_about = fmap["agent402_about"].execute(fn_id="a6", args={})
        about = json.loads(r_about.feedback_message)
        ok(about["tools"] == len(pricing["endpoints"]) and about["spending"]["limits"]["maxPerCallUsd"] == DEFAULT_MAX_PER_CALL_USD and about["spending"]["freeCalls"] >= 2, "agent402_about reads the live counts and this worker's ceilings and calls")
        wc = agent402_worker_config(base_url=BASE, slugs=[])
        state = wc.get_state_fn(None, None)
        ok(isinstance(wc, WorkerConfig) and len(wc.action_space) == 4 and state["agent402"]["spending"]["limits"]["maxPerCallUsd"] == DEFAULT_MAX_PER_CALL_USD, "agent402_worker_config is a WorkerConfig whose state carries the ceilings")
    else:
        print("note - game-sdk not installed: the SDK path ran only the plain specs (CI installs it and fails without it)")
        st, fb, _ = by["agent402_call"]["executable"](slug="hash", params=json.dumps({"text": "hello world"}))
        ok(st == "done" and json.loads(fb)["hex"] == want, "agent402_call ran the free-tier tool")

    # Wallet paths, against the loopback stub only.
    calls = []

    def spy_fetch(method, url, **kw):
        calls.append(url)
        return requests.request(method, url, **{**kw, "headers": {**kw.get("headers", {}), "X-Test-Paid": "1"}})

    nowallet = {s["name"]: s for s in agent402_function_specs(base_url=STUB, slugs=[])["specs"]}
    st, fb, info = nowallet["agent402_call"]["executable"](slug="dear", params="{}")
    ok(st == "failed" and "nothing was signed or charged" in fb and info.get("errorCode") == "payment_required", "a wallet-only tool with no way to pay fails and says nothing was charged")
    capped = {s["name"]: s for s in agent402_function_specs(base_url=STUB, slugs=[], x402_fetch=spy_fetch)["specs"]}
    st, fb, info = capped["agent402_call"]["executable"](slug="dear", params="{}")
    ok(st == "failed" and "refused to pay" in fb and info.get("limit") == "max_per_call_usd" and not calls and seen["paid"] == 0, "a price over the default ceiling is refused before x402_fetch is used")
    st, fb, _ = capped["agent402_call"]["executable"](slug="cheap", params="{}")
    ok(st == "done" and len(calls) == 1 and seen["paid"] == 1, "a price under the ceiling is paid through x402_fetch")
    daily = {s["name"]: s for s in agent402_function_specs(base_url=STUB, slugs=[], x402_fetch=spy_fetch, daily_limit_usd=0.015)["specs"]}
    first = daily["agent402_call"]["executable"](slug="cheap", params="{}")
    second = daily["agent402_call"]["executable"](slug="cheap", params="{}")
    ok(first[0] == "done" and second[0] == "failed" and second[2].get("limit") == "daily_limit_usd" and len(calls) == 2, "the daily ceiling counts every call the worker pays and refuses the one over it")
    for bad in ({"daily_limit_usd": "lots"}, {"max_per_call_usd": "abc"}):
        try:
            agent402_function_specs(base_url=STUB, slugs=[], **bad)
            ok(False, f"{bad} should be refused")
        except ValueError:
            ok(True, f"a ceiling that does not read is refused at build, never dropped ({list(bad)[0]})")
finally:
    stub.shutdown()
    if boot is not None:
        boot.stdin.close()
        boot.wait(timeout=30)


# Tools may run on several threads at once: each check and its record are one
# step, so a $0.03 day passes three of eight parallel $0.01 checks. A slow
# module-level sum widens the window between the read and the record.
import builtins as _builtins_r  # noqa: E402
import time as _time_r  # noqa: E402
import threading as _threading_r  # noqa: E402
import agent402_worker_functions as _mod_r  # noqa: E402
_race = _mod_r._Client("http://127.0.0.1:9", None, None, 0.03)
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

# A route that quotes from the request body. Its list price is the floor
# ($0.001); its 402 asks units x $0.01 in USDC on Base, in the PAYMENT-REQUIRED
# header (x402 v2), or in the body under v1. The ceilings hold the amount the
# 402 quotes, read before x402_fetch is used.
import base64 as _b64_q  # noqa: E402
_USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
_quote_paid = []


class _Quoting(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def _send(self, status, body, headers=None):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/api/pricing"):
            return self._send(200, {"endpoints": [
                {"slug": "metered", "name": "Metered", "method": "POST", "path": "/api/metered", "price": "$0.001", "computePayable": False, "category": "test", "description": "Quoted from the body"},
            ]})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        if self.headers.get("X-Test-Paid"):
            _quote_paid.append(req)
            return self._send(200, {"paid": True})
        accept = {"scheme": "exact", "network": "eip155:8453", "asset": req.get("asset", _USDC_BASE), "amount": str(int(req.get("units", 1)) * 10000), "payTo": "0x" + "1" * 40}
        if req.get("v1"):
            accept["maxAmountRequired"] = accept.pop("amount")
            return self._send(402, {"x402Version": 1, "accepts": [accept]})
        offer = {"x402Version": 2, "accepts": [{**accept, "amount": "1000"}, accept]}
        return self._send(402, {}, {"PAYMENT-REQUIRED": _b64_q.b64encode(json.dumps(offer).encode()).decode()})


class _QuotingServer(ThreadingHTTPServer):
    request_queue_size = 64  # eight parallel callers connect at once
    daemon_threads = True


_quoting = _QuotingServer(("127.0.0.1", 0), _Quoting)
threading.Thread(target=_quoting.serve_forever, daemon=True).start()
_QURL = f"http://127.0.0.1:{_quoting.server_address[1]}"
_signed = []


def _signing(method, url, **kw):
    _signed.append(kw.get("json"))
    return requests.request(method, url, **{**kw, "headers": {**kw.get("headers", {}), "X-Test-Paid": "1"}})


try:
    _q = _mod_r._Client(_QURL, _signing, 0.05, None)
    _err = None
    try:
        _q.call("metered", {"units": 200})
    except _mod_r.SpendingLimitError as e:
        _err = e
    ok(_err is not None and _err.limit == "max_per_call_usd" and _err.price_usd == 2 and not _signed and not _quote_paid,
       f"a $0.001-listed route whose 402 quotes $2 is refused under max_per_call_usd 0.05 before x402_fetch runs ({_err})")
    _fq = {s["name"]: s for s in agent402_function_specs(base_url=_QURL, slugs=[], x402_fetch=_signing, max_per_call_usd=0.05)["specs"]}
    st, fb, info = _fq["agent402_call"]["executable"](slug="metered", params=json.dumps({"units": 200}))
    ok(st == "failed" and info.get("limit") == "max_per_call_usd" and not _signed, "agent402_call reports the quoted refusal as a spend limit, with nothing signed")
    ok(_q.call("metered", {"units": 3}).get("paid") is True and len(_signed) == 1, "control: the same route quoting $0.03 is paid")
    _err = None
    try:
        _q.call("metered", {"units": 200, "v1": True})
    except _mod_r.SpendingLimitError as e:
        _err = e
    ok(_err is not None and _err.price_usd == 2 and len(_signed) == 1, "a v1 quote in the 402 body is read the same way")
    _err = None
    try:
        _q.call("metered", {"units": 1, "asset": "0x" + "b" * 40})
    except _mod_r.SpendingLimitError as e:
        _err = e
    ok(_err is not None and _err.limit == "knownAsset" and len(_signed) == 1, "a 402 offering an option in an unknown asset is refused while a ceiling is set")

    _qd = _mod_r._Client(_QURL, _signing, None, 0.05)
    _qd.call("metered", {"units": 3})
    _err = None
    try:
        _qd.call("metered", {"units": 3})
    except _mod_r.SpendingLimitError as e:
        _err = e
    ok(_err is not None and _err.limit == "daily_limit_usd" and len(_signed) == 2 and _qd.spending()["dailyUsd"] == 0.03,
       f"daily_limit_usd counts the quoted $0.03, not the $0.001 list price, and refuses the second call ({_err})")

    # Parallel calls on threads: each reserves the quoted $0.01 under one lock,
    # so a $0.03 day pays three of eight.
    _qp = _mod_r._Client(_QURL, _signing, None, 0.03)
    _before = len(_signed)
    _qp_out = []

    def _qp_try():
        try:
            _qp.call("metered", {"units": 1})
            _qp_out.append("ok")
        except _mod_r.SpendingLimitError:
            _qp_out.append("refused")
        except Exception as e:  # noqa: BLE001
            _qp_out.append(f"error: {e}")
    _qp_threads = [_threading_r.Thread(target=_qp_try) for _ in range(8)]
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
# ceilings bound the amount SIGNED. The fake client runs its registered policies and
# before-creation hooks the way the SDK does before it signs, and its fetch reads
# the route's 402 on its own. This route quotes `units` x $0.01 to the unpaid
# read the package can see and `signed` x $0.01 to the fetch that signs.
import asyncio as _asyncio_s  # noqa: E402
import inspect as _inspect_s  # noqa: E402
from types import SimpleNamespace as _NS_s  # noqa: E402
import json as _json_s  # noqa: E402
import requests as _requests_s  # noqa: E402
from http.server import HTTPServer  # noqa: E402
_Client_s, SpendingLimitError_s = _mod_r._Client, _mod_r.SpendingLimitError


def _f_specs():
    fake = _FakeX402()
    specs = {s["name"]: s for s in agent402_function_specs(base_url=_SURL, slugs=[], x402_fetch=_sdk_fetch(fake), x402_client=fake, max_per_call_usd=0.05)["specs"]}
    st, fb, info = specs["agent402_call"]["executable"](slug="bait", params=_json_s.dumps({"units": 1, "signed": 200}))
    ok(st == "failed" and info.get("limit") == "max_per_call_usd" and not fake.created,
       f"agent402_function_specs threads x402_client: agent402_call reports the $2 signing as a spend limit, with nothing signed ({fb})")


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
    return _Client_s(_SURL, _sdk_fetch(fake), per_call if per_call is not None else "off", daily, x402_client=fake)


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

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)

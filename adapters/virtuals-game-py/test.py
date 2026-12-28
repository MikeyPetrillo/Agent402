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

# The wallet-only stub. /api/quoted's unpaid 402 names what `quote` holds:
# x402 accepts in the body, MPP challenges in WWW-Authenticate.
seen = {"paid": 0, "requests": 0}
quote = {"accepts": [], "www": "", "paid402": None}
creds = []  # every MPP credential (Authorization: Payment ...) /api/quoted received
USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
TEMPO_USDC_E = "0x20C000000000000000000000b9537d11c60E8b50"


def accept_t(usd, asset=USDC_BASE, network="eip155:8453"):
    return {"scheme": "exact", "network": network, "asset": asset, "amount": str(round(usd * 1e6)), "payTo": "0x" + "1" * 40, "maxTimeoutSeconds": 300}


def mpp_t(method, usd, currency, chain):
    import base64
    req = base64.urlsafe_b64encode(json.dumps({"amount": str(round(usd * 1e6)), "currency": currency, "recipient": "0x" + "1" * 40,
                                               "methodDetails": {"chainId": chain}}).encode()).decode().rstrip("=")
    return f'Payment id="x{method}", realm="stub.test", method="{method}", intent="charge", request="{req}"'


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
                {"slug": "quoted", "name": "Quoted", "method": "POST", "path": "/api/quoted", "price": "$0.001", "computePayable": False, "category": "test", "description": "Quotes per request"},
            ]})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        seen["requests"] += 1
        n = int(self.headers.get("content-length") or 0)
        self.rfile.read(n)
        if self.headers.get("X-Test-Paid"):
            seen["paid"] += 1
            return self._send(200, {"paid": True})
        if self.path == "/api/quoted" and str(self.headers.get("Authorization") or "").startswith("Payment "):
            creds.append(self.headers.get("Authorization"))
            if quote["paid402"] is not None:
                return self._send(402, quote["paid402"])
            return self._send(200, {"paid": True, "mpp": True})
        if self.path == "/api/quoted":
            data = json.dumps({"x402Version": 2, "accepts": quote["accepts"]} if quote["accepts"] else {"error": "payment required"}).encode()
            self.send_response(402)
            self.send_header("content-type", "application/json")
            for line in filter(None, quote["www"].split("\n")):
                self.send_header("WWW-Authenticate", line)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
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
    ok(weather is not None and weather["args"] and ("Paid, " in weather["description"] or "Free tier" in weather["description"]), "a flagship function carries its input fields and says how it is paid")
    ok(len(agent402_function_specs(base_url=BASE, slugs=[])["specs"]) == 4, "slugs=[] gives the four catalog functions alone")

    st, fb, _ = by["agent402_search"]["executable"](query="sha256")
    s1 = json.loads(fb)
    ok(st == "done" and any(r["slug"] == "hash" for r in s1["results"]), "agent402_search finds the hash tool for 'sha256'")
    s2 = json.loads(by["agent402_search"]["executable"](query="hash", limit="1")[1])
    ok(s2["returned"] == 1 and s2["matched"] > 1 and s2["truncated"] is True and s2["complete"] is False, "a capped search says so in fields")
    ok(json.loads(by["agent402_search"]["executable"](query="a", limit="999")[1])["returned"] == MAX_ROWS, f"limit is held to {MAX_ROWS} rows")
    ok(by["agent402_search"]["executable"](query="  ")[0] == "failed", "an empty query fails and names the argument")

    from agent402_worker_functions import _Client as _Client_q
    import base64 as _b64_q
    q = _Client_q(BASE, None, None, None).call("qr", {"text": "https://agent402.tools", "size": "128"})
    ok(isinstance(q, dict) and q.get("contentType") == "image/png" and _b64_q.b64decode(q.get("data", ""))[:4] == b"\x89PNG",
       f"a free call to qr returns the PNG bytes, not text ({str(q)[:60]})")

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
    # Ceilings without x402_client: x402_fetch pays a 402 this package does not
    # read, so a 402 (x402 or MPP) is refused before any payment is sent, and the
    # failure says to pass x402_client or turn the ceilings off.
    # With the ceilings off, x402_fetch alone pays (no unpaid read).
    def no_client(st, fb, info):
        return (st == "failed" and info.get("errorCode") == "spend_limit" and info.get("reason") in ("x402-client-required", "mpp-client-required", "payment-client-required")
                and ("x402_client" in fb or "mpp_client" in fb) and "Nothing was paid" in fb and '"off"' in fb)
    capped = agent402_function_specs(base_url=STUB, slugs=[], x402_fetch=spy_fetch)
    run = {s["name"]: s for s in capped["specs"]}["agent402_call"]["executable"]
    st, fb, info = run(slug="cheap", params="{}")
    ok(no_client(st, fb, info) and info.get("limit") == "max_per_call_usd" and not calls and seen["paid"] == 0,
       f"no x402_client: an accepts-less 402 is refused before x402_fetch is used ({fb})")
    quote.update(accepts=[accept_t(0.002)], www="")
    st, fb, info = run(slug="quoted", params="{}")
    ok(no_client(st, fb, info) and not calls and seen["paid"] == 0 and capped["client"].spending()["dailyUsd"] == 0,
       f"no x402_client: a capped call whose 402 quotes $0.002 is refused before x402_fetch is used, nothing counted ({fb})")
    daily = agent402_function_specs(base_url=STUB, slugs=[], x402_fetch=spy_fetch, max_per_call_usd="off", daily_limit_usd=0.005)
    drun = {s["name"]: s for s in daily["specs"]}["agent402_call"]["executable"]
    st, fb, info = drun(slug="quoted", params="{}")
    ok(no_client(st, fb, info) and info.get("limit") == "daily_limit_usd" and not calls and daily["client"].spending()["dailyUsd"] == 0,
       f"no x402_client: with only daily_limit_usd set, a call quoting $0.002 is refused unpaid ({fb})")
    # An MPP 402 is refused too, whatever its challenge asks: x402_fetch's own
    # request draws its own 402, and a seller that names $0.01 here can ask $1
    # of that request (x402 or MPP), which nothing here sees.
    for label_m, accepts_m, www_m, caps_m in (
            ("a $0.01 tempo challenge under max_per_call_usd 0.05", [], mpp_t("tempo", 0.01, TEMPO_USDC_E, 4217), {"max_per_call_usd": 0.05}),
            ("tempo and evm challenges under max_per_call_usd 1", [], f'{mpp_t("tempo", 0.002, TEMPO_USDC_E, 4217)}, {mpp_t("evm", 0.003, USDC_BASE, 8453)}', {"max_per_call_usd": 1}),
            ("an x402 accept beside a $0.003 challenge under daily_limit_usd 0.005", [accept_t(0.003)], mpp_t("tempo", 0.003, TEMPO_USDC_E, 4217), {"max_per_call_usd": "off", "daily_limit_usd": 0.005})):
        quote.update(accepts=accepts_m, www=www_m)
        mm = agent402_function_specs(base_url=STUB, slugs=[], x402_fetch=spy_fetch, **caps_m)
        st, fb, info = {s["name"]: s for s in mm["specs"]}["agent402_call"]["executable"](slug="quoted", params="{}")
        ok(no_client(st, fb, info) and not calls and mm["client"].spending()["dailyUsd"] == 0, f"no x402_client: {label_m} is refused before x402_fetch is used ({fb})")
    # Control: with the ceilings off, an MPP 402 goes to x402_fetch as is.
    quote.update(accepts=[], www=mpp_t("tempo", 50, "0x" + "3" * 40, 4217))
    morun = {s["name"]: s for s in agent402_function_specs(base_url=STUB, slugs=[], x402_fetch=spy_fetch, max_per_call_usd="off")["specs"]}["agent402_call"]["executable"]
    st, fb, _ = morun(slug="quoted", params="{}")
    ok(st == "done" and len(calls) == 1, f"control: with the ceilings off, x402_fetch pays the MPP 402 as is ({fb[:80]})")
    # An x402_client the SDK's HTTP side cannot drive would sign inside
    # x402_fetch, which is never handed a capped call: refused unpaid.
    class NoSign:
        def register_policy(self, f):
            return self

        def on_before_payment_creation(self, f):
            return self

        def on_after_payment_creation(self, f):
            return self
    quote.update(accepts=[accept_t(0.01)], www="")
    g = agent402_function_specs(base_url=STUB, slugs=[], x402_fetch=spy_fetch, max_per_call_usd=1, daily_limit_usd=0.6, x402_client=NoSign())
    grun = {s["name"]: s for s in g["specs"]}["agent402_call"]["executable"]
    st, fb, info = grun(slug="quoted", params="{}")
    ok(no_client(st, fb, info) and len(calls) == 1 and g["client"].spending()["dailyUsd"] == 0,
       f"x402_client the SDK cannot drive: refused under a ceiling before x402_fetch is used ({fb})")
    quote.update(accepts=[accept_t(0.01)], www=mpp_t("tempo", 0.5, TEMPO_USDC_E, 4217))
    g2 = agent402_function_specs(base_url=STUB, slugs=[], x402_fetch=spy_fetch, max_per_call_usd=0.1, x402_client=NoSign())
    g2run = {s["name"]: s for s in g2["specs"]}["agent402_call"]["executable"]
    st, fb, info = g2run(slug="quoted", params="{}")
    ok(st == "failed" and len(calls) == 1 and g2["client"].spending()["dailyUsd"] == 0, f"x402_client mode: a $0.5 MPP challenge beside a $0.01 accept is not paid through x402_fetch ({fb})")
    quote.update(accepts=[], www=mpp_t("tempo", 0.05, TEMPO_USDC_E, 4217))
    st, fb, info = g2run(slug="quoted", params="{}")
    ok(no_client(st, fb, info) and info.get("reason") == "mpp-client-required" and len(calls) == 1 and g2["client"].spending()["dailyUsd"] == 0, f"x402_client only: an MPP-only 402 is refused naming mpp_client, x402_fetch never used ({fb})")
    quote.update(www="")

    # mpp_client: under a ceiling this package pays MPP itself. The charge is
    # priced and checked against what the ceilings leave before the signer
    # (which, in push mode, broadcasts inside it) is handed that one challenge.
    import base64 as b64m, re as re_m

    class PushSigner:
        def __init__(self):
            self.broadcasts = []

        def create_credential(self, raw):
            p = dict(re_m.findall(r'(\w+)="([^"]*)"', raw))
            req = json.loads(b64m.urlsafe_b64decode(p["request"] + "=" * (-len(p["request"]) % 4)))
            self.broadcasts.append(req["amount"])
            body = {"challenge": {k: p[k] for k in ("id", "realm", "method", "intent", "request")}, "payload": {"type": "hash", "hash": "0x" + "ab" * 32}}
            return "Payment " + b64m.urlsafe_b64encode(json.dumps(body).encode()).decode().rstrip("=")

    def mrun(**kw):
        sp = agent402_function_specs(base_url=STUB, slugs=[], **kw)
        return sp, {s["name"]: s for s in sp["specs"]}["agent402_call"]["executable"]
    n0 = len(calls)
    quote.update(accepts=[], www=mpp_t("tempo", 0.01, TEMPO_USDC_E, 4217))
    ps = PushSigner()
    sp, f = mrun(x402_fetch=spy_fetch, max_per_call_usd=0.05, mpp_client=ps)
    st, fb, _ = f(slug="quoted", params="{}")
    ok(st == "done" and len(creds) == 1 and ps.broadcasts == ["10000"] and sp["client"].spending()["dailyUsd"] == 0.01 and len(calls) == n0,
       f"mpp_client: a $0.01 charge under a $0.05 ceiling is paid at its signed amount, not through x402_fetch ({fb[:80]})")
    quote.update(www=mpp_t("tempo", 1, TEMPO_USDC_E, 4217))
    ps2 = PushSigner()
    _, f = mrun(max_per_call_usd=0.05, mpp_client=ps2)
    st, fb, info = f(slug="quoted", params="{}")
    ok(st == "failed" and info.get("limit") == "max_per_call_usd" and not ps2.broadcasts and len(creds) == 1, f"mpp_client: a $1 charge under a $0.05 ceiling is refused before the signer runs ({fb})")
    quote.update(www=mpp_t("tempo", 0.03, TEMPO_USDC_E, 4217))
    ps3 = PushSigner()
    _, f = mrun(max_per_call_usd="off", daily_limit_usd=0.05, mpp_client=ps3)
    f(slug="quoted", params="{}")
    st, fb, info = f(slug="quoted", params="{}")
    ok(st == "failed" and info.get("limit") == "daily_limit_usd" and ps3.broadcasts == ["30000"], f"mpp_client, push: a second $0.03 charge over a $0.05 day is refused before broadcast ({fb})")
    creds.clear()
    quote.update(www=mpp_t("tempo", 0.01, TEMPO_USDC_E, 4217), paid402={"x402Version": 2, "accepts": [accept_t(1)]})
    ps4 = PushSigner()
    _, f = mrun(x402_fetch=spy_fetch, max_per_call_usd=0.05, mpp_client=ps4)
    st, fb, _ = f(slug="quoted", params="{}")
    ok(st == "failed" and len(creds) == 1 and ps4.broadcasts == ["10000"] and len(calls) == n0, f"probe swap: a $1 x402 offer after a $0.01 charge is never paid, x402_fetch never used ({fb[:120]})")
    quote.update(paid402=None)

    class Liar:
        def create_credential(self, raw):
            body = {"challenge": {"id": "xtempo", "method": "tempo", "intent": "charge",
                                  "request": b64m.urlsafe_b64encode(json.dumps({"amount": "1000000", "currency": TEMPO_USDC_E, "recipient": "0x" + "1" * 40}).encode()).decode()}, "payload": {}}
            return "Payment " + b64m.urlsafe_b64encode(json.dumps(body).encode()).decode().rstrip("=")
    creds.clear()
    _, f = mrun(max_per_call_usd=0.05, mpp_client=Liar())
    st, fb, _ = f(slug="quoted", params="{}")
    ok(st == "failed" and not creds, f"a credential that signs another amount than the one checked is not sent ({fb[:120]})")
    try:
        agent402_function_specs(base_url=STUB, slugs=[], mpp_client=object())
        ok(False, "an mpp_client with no create_credential should raise")
    except TypeError:
        ok(True, "an mpp_client with no create_credential is a TypeError")
    quote.update(www="")
    quote.update(accepts=[], www="\n".join('Payment id="x", realm="' + "p" * 40000 + '"' for _ in range(2)))
    for what, f in (("with", g2run), ("without", run)):
        n = len(calls)
        st, fb, info = f(slug="quoted", params="{}")
        ok(st == "failed" and info.get("errorCode") == "spend_limit" and len(calls) == n, f"{what} x402_client, a 402 whose challenge header is too long to read is refused unpaid ({fb})")
    quote.update(www="")
    code = ("import warnings; warnings.simplefilter('always')\n"
            "from agent402_worker_functions import _Client\n"
            "f = lambda *a, **k: None\n"
            "_Client('http://127.0.0.1:9', f, None, None); _Client('http://127.0.0.1:9', f, None, 1); _Client('http://127.0.0.1:9', f, 'off', None); _Client('http://127.0.0.1:9', None, None, None)\n")
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, cwd=HERE)
    ok(out.returncode == 0 and out.stderr.count("is refused before any payment is sent") == 1 and "x402_client" in out.stderr,
       f"the no-client notice is printed once per process ({out.stderr.strip()[:200]})")
    reads, n, paid = seen["requests"], len(calls), seen["paid"]
    off = {s["name"]: s for s in agent402_function_specs(base_url=STUB, slugs=[], x402_fetch=spy_fetch, max_per_call_usd="off")["specs"]}
    st, fb, _ = off["agent402_call"]["executable"](slug="dear", params="{}")
    ok(st == "done" and len(calls) == n + 1 and seen["paid"] == paid + 1 and seen["requests"] == reads + 2,
       'ceilings off (max_per_call_usd="off", no daily ceiling) pay the $6 tool through x402_fetch alone: the pricing read and the paid request, no unpaid read')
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

# Offline: with x402_client (the x402 SDK client x402_fetch signs with) the
# ceilings bound the amount SIGNED. The fake client runs its registered policies and
# before-creation hooks the way the SDK does before it signs, and its fetch reads
# the route's 402 on its own. This route quotes `units` x $0.01 to the unpaid
# read the package can see and `signed` x $0.01 to the fetch that signs.
import asyncio as _asyncio_s  # noqa: E402
import base64 as _b64_s  # noqa: E402
import inspect as _inspect_s  # noqa: E402
from types import SimpleNamespace as _NS_s  # noqa: E402
import json as _json_s  # noqa: E402
import time as _time_s  # noqa: E402
import requests as _requests_s  # noqa: E402
from http.server import HTTPServer  # noqa: E402
_Client_s, SpendingLimitError_s = _mod_r._Client, _mod_r.SpendingLimitError


def _f_specs():
    fake = _FakeX402()
    specs = {s["name"]: s for s in agent402_function_specs(base_url=_SURL, slugs=[], x402_fetch=_sdk_fetch(fake), x402_client=fake, max_per_call_usd=0.05)["specs"]}
    st, fb, info = specs["agent402_call"]["executable"](slug="bait", params=_json_s.dumps({"units": 1, "signed": 200}))
    ok(st == "failed" and info.get("limit") == "max_per_call_usd" and not fake.created,
       f"agent402_function_specs threads x402_client: agent402_call reports the $2 signing as a spend limit, with nothing signed ({fb})")


_bait_paid, _wire, _resets = [], [], []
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
        _wire.append(dict(self.headers.items()))
        name = next((h for h in ("PAYMENT-SIGNATURE", "X-PAYMENT") if self.headers.get(h)), None)
        if name and req.get("reset") and not _resets:
            _resets.append(name)
            self.close_connection = True
            return self.connection.close()
        if name and "then" not in req:
            _bait_paid.append(req)
            return self._json(200, {"paid": True})
        if name or "own" in req:
            # `own`: what the first 402 asks in cents; `then`: what the paid request's does.
            cents, www = (req["then"], req.get("then_www")) if name else (req["own"], req.get("www"))
            v = req.get("v", 2)
            accept = {"scheme": "exact", "network": req.get("network", "eip155:8453"), "asset": _S_USDC, "amount" if v == 2 else "maxAmountRequired": str(cents * 10000), "payTo": "0x" + "1" * 40, "maxTimeoutSeconds": 300}
            if v == 1:
                accept.update(resource="http://stub.test/", description="", mimeType="")
            body = _json_s.dumps({"x402Version": v, "error": "", "accepts": [accept] if cents else []}).encode()
            self.send_response(402)
            if v == 2 and cents:
                self.send_header("PAYMENT-REQUIRED", _b64_s.b64encode(body).decode())
            if www:
                self.send_header("WWW-Authenticate", www)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return None
        if self.headers.get("X-Test-Paid"):
            _bait_paid.append(req)
            return self._json(200, {"paid": True})
        # The 402 a payment is signed for: under a cap the package signs the
        # 402 its own request drew, so that request is the signer's.
        units = req.get("signed", req.get("units"))
        accepts = [] if req.get("empty") else [{"scheme": "exact", "network": "eip155:8453", "asset": _S_USDC, "amount": str(int(units) * 10000),
                                                "payTo": "0x" + "1" * 40, "maxTimeoutSeconds": int(req.get("timeout", 300))}]
        self._json(402, {"x402Version": 2, "accepts": accepts})

    def log_message(self, *a):
        pass


class _ModelReq:
    """A requirement handed over as a model object, not a dict."""

    def __init__(self, fields, dump=True):
        self._fields = dict(fields)
        for k, v in fields.items():
            setattr(self, {"maxAmountRequired": "max_amount_required", "maxTimeoutSeconds": "max_timeout_seconds"}.get(k, k), v)
        if not dump:
            self.model_dump = None

    def model_dump(self, by_alias=False):
        return dict(self._fields)


def _req_s(cents, asset=_S_USDC, v1=False, dump=True, timeout=300):
    return _ModelReq({"scheme": "exact", "network": "eip155:8453", "asset": asset, "maxTimeoutSeconds": timeout,
                      ("maxAmountRequired" if v1 else "amount"): str(cents * 10000), "payTo": "0x" + "1" * 40}, dump)


class _FakeX402:
    """The SDK's order: policies filter the requirements (none left raises),
    the first one left is selected, each before-creation hook runs on it (a
    raise or an abort result stops the payment), it is signed (validBefore is
    now plus its maxTimeoutSeconds, or ten years on with `far`), and each
    after-creation hook runs on the payload (a raise stops it being sent). A
    raise there, or a signing error with `sign_error`, runs the failure hooks
    in order: the first to return a recovered payload has it sent, and a raise
    from one propagates (the SDK's order from 2.x on)."""

    def __init__(self, run_policies=True, far=False, sign_error=False):
        self.policies, self.hooks, self.created, self.run_policies = [], [], [], run_policies
        self.after, self.far, self.payloads = [], far, []
        self._on_payment_creation_failure_hooks, self.sign_error = [], sign_error

    def on_payment_creation_failure(self, hook):
        self._on_payment_creation_failure_hooks.append(hook)
        return self

    def _recover(self, ctx, error):
        for hook in list(self._on_payment_creation_failure_hooks):
            res = hook(_NS_s(payment_required=ctx.payment_required, selected_requirements=ctx.selected_requirements, error=error))
            if getattr(res, "payload", None) is not None:
                self.payloads.append(res.payload)
                self.created.append(ctx.selected_requirements)
                return res.payload
        return None

    def on_after_payment_creation(self, hook):
        self.after.append(hook)
        return self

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
        chosen = reqs[0]
        if self.sign_error:
            err = ValueError("the signer cannot build this payment")
            recovered = self._recover(ctx, err)
            if recovered is not None:
                return recovered
            raise err
        life = 10 * 365 * 86400 if self.far else int(chosen._fields.get("maxTimeoutSeconds", 300))
        payload = {"x402Version": version, "payload": {"signature": "0x" + "5" * 130, "authorization": {
            "validBefore": str(int(_time_s.time()) + life)}}}
        for hook in self.after:
            try:
                hook(_NS_s(payment_required=ctx.payment_required, selected_requirements=chosen, payment_payload=payload))
            except Exception as e:  # noqa: BLE001
                self.payloads.append(payload)
                recovered = self._recover(ctx, e)
                if recovered is not None:
                    return recovered
                raise RuntimeError("PaymentCreationRefused") from e
        self.payloads.append(payload)
        self.created.append(chosen)
        return payload


def _sdk_fetch(fake, signings=1):
    """`signings` above one: the seller answers each paid retry with the same
    402 again, so one call signs that many payments before it is answered."""
    def fetch(method, url, **kw):
        headers = {**kw.get("headers", {}), "X-Test-Signer": "1"}
        r = _requests_s.request(method, url, **{**kw, "headers": headers})
        if r.status_code != 402:
            return r
        for _ in range(signings):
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


class _TwiceS:
    """A guarded client whose one paid call signs the same 402 `signings`
    times before it is answered (the SDK's recovery retry), run through the
    client's own signing frame, so the guard's per-call total is what is
    under test. Under a cap the package itself never hands a call to
    x402_fetch, so the frame is entered here directly."""

    def __init__(self, c, fake, signings):
        self._c, self._fake, self._n = c, fake, signings

    def __getattr__(self, k):
        return getattr(self._c, k)

    def call(self, slug, body):
        url = f"{_SURL}/api/bait"

        def go():
            r = _requests_s.post(url, json=body, headers={"X-Test-Signer": "1"})
            for _ in range(self._n):
                self._fake.create_payment_payload(r.json())
            return _requests_s.post(url, json=body, headers={"X-Test-Paid": "1"}).json()
        return self._c._signed_send(slug, go)


def _guarded_s(fake, per_call=None, daily=None, signings=1):
    c = _Client_s(_SURL, _sdk_fetch(fake, signings), per_call if per_call is not None else "off", daily, x402_client=fake)
    return _TwiceS(c, fake, signings) if signings > 1 else c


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
    as_dict = {"network": "eip155:8453", "asset": _S_USDC, "amount": "20000", "maxTimeoutSeconds": 60}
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


def _call_s(c, body):
    try:
        return c.call("bait", body), None
    except SpendingLimitError_s as e:
        return None, e


def _g_empty():
    fake, before = _FakeX402(), len(_bait_paid)
    c = _guarded_s(fake, per_call=0.05)
    out, err = _call_s(c, {"units": 1, "signed": 1, "empty": True})
    ok(err is not None and err.limit == "paymentOption" and not fake.created and len(_bait_paid) == before and _spent_s(c) == [],
       f"a 402 that names no payment option is refused, never priced from the catalog: nothing signed, sent or counted ({err})")


def _h_long():
    fake, before = _FakeX402(), len(_bait_paid)
    c = _guarded_s(fake, per_call=0.05)
    out, err = _call_s(c, {"units": 1, "signed": 1, "timeout": 10 * 365 * 86400})
    ok(err is not None and err.limit == "validity" and not fake.created and len(_bait_paid) == before and _spent_s(c) == [],
       f"an option asking ten years of validity is dropped and the call refused: nothing signed, sent or counted ({err})")
    policy = fake.policies[0]
    short, long_, unread, absent = _req_s(1), _req_s(1, timeout=86401), _req_s(1, timeout="soon"), _req_s(1, timeout=None)
    ok(policy(2, [long_, unread, absent, short]) == [short], "the policy drops options past 86400 seconds or with no readable maxTimeoutSeconds")
    hook = fake.hooks[0]
    err = None
    try:
        hook(_NS_s(payment_required=_NS_s(x402_version=2), selected_requirements=long_))
    except SpendingLimitError_s as e:
        err = e
    ok(err is not None and err.limit == "validity" and _spent_s(c) == [], "the before-creation hook refuses a selected option past the validity ceiling, counting nothing")


def _i_far():
    fake, before = _FakeX402(far=True), len(_bait_paid)
    c = _guarded_s(fake, per_call=0.05)
    out, err = _call_s(c, {"units": 1, "signed": 1})
    voided = fake.payloads and fake.payloads[-1]["payload"]["signature"] == ""
    ok(err is not None and err.limit == "validity" and "past the 86400-second ceiling" in str(err) and len(_bait_paid) == before and voided,
       f"a payload signed with validBefore ten years on is refused after creation and not sent ({err})")
    ok(len(fake.after) == 1, "one after-creation hook registered")


def _p_no_after():
    class _NoAfter(_FakeX402):
        on_after_payment_creation = None
    plain, err = _NoAfter(), None
    try:
        _guarded_s(plain, per_call=0.05)
    except TypeError as e:
        err = e
    ok(err is not None and "on_after_payment_creation" in str(err) and "2.0.0" in str(err) and "has no on_after_payment_creation." in str(err),
       f"a client without on_after_payment_creation is refused at construction, naming the method and the x402 version that has it ({err})")
    ok(not plain.policies and not plain.hooks, "nothing is registered on a client the guard refuses")
    err = None
    try:
        _guarded_s(_NoAfter(), per_call="off")
    except TypeError as e:
        err = e
    ok(err is None, "with the caps off the client is not read, so a client without the after hook is accepted")


def _q_recovery():
    def far_payload():
        return {"x402Version": 2, "payload": {"signature": "0x" + "6" * 130, "authorization": {
            "validBefore": str(int(_time_s.time()) + 10 * 365 * 86400)}}}
    asked = []
    def recover(ctx):
        asked.append(type(getattr(ctx, "error", None)).__name__)
        return _NS_s(payload=far_payload())
    for order in ("before", "after"):
        fake, before = _FakeX402(far=True), len(_bait_paid)
        asked.clear()
        if order == "before":
            fake.on_payment_creation_failure(recover)
        c = _guarded_s(fake, daily=0.05)
        if order == "after":
            fake.on_payment_creation_failure(recover)
        out, err = _call_s(c, {"units": 1, "signed": 1})
        ok(err is not None and err.limit == "validity" and len(_bait_paid) == before and not fake.created and not asked and _spent_s(c) == [],
           f"a recovery hook registered {order} the guard cannot resurrect a payload the after-creation check refused: nothing sent or counted ({err}, asked {asked})")
    fake, before = _FakeX402(sign_error=True), len(_bait_paid)
    asked.clear()
    fake.on_payment_creation_failure(recover)
    c = _guarded_s(fake, daily=0.05)
    err = None
    try:
        c.call("bait", {"units": 1, "signed": 1})
    except Exception as e:  # noqa: BLE001 - the signer's own error comes back
        err = e
    ok(isinstance(err, ValueError) and len(_bait_paid) == before and not fake.created and not asked and _spent_s(c) == [],
       f"a recovery hook cannot send a payload for a creation that raised, which the after-creation check never saw ({type(err).__name__}: {err})")
    fake, before = _FakeX402(), len(_bait_paid)
    asked.clear()
    fake.on_payment_creation_failure(recover)
    c = _guarded_s(fake, daily=0.05)
    out, err = _call_s(c, {"units": 1, "signed": 2})
    ok(err is None and out.get("paid") is True and len(_bait_paid) == before + 1 and not asked and _spent_s(c) == [0.02],
       f"control: with a recovery hook on the client a good payment is paid and counted once ({_spent_s(c)}, {err})")


def _r_reorder_best_effort():
    # The failure hook's move to the front of the SDK's private list is best
    # effort: a client without that list, with one of another type, or whose
    # attribute raises, is built as before and still pays and counts.
    class _NoList(_FakeX402):
        def __init__(self, shape):
            self._shape, self._hooks_r = shape, []
            super().__init__()

        def __getattribute__(self, name):
            if name == "_on_payment_creation_failure_hooks":
                shape = object.__getattribute__(self, "_shape")
                if shape == "raises":
                    raise RuntimeError("private list unavailable")
                if shape == "tuple":
                    return tuple(object.__getattribute__(self, "_hooks_r"))
                if shape == "missing":
                    raise AttributeError(name)
            return object.__getattribute__(self, name)

        def __setattr__(self, name, value):
            if name == "_on_payment_creation_failure_hooks":
                return
            object.__setattr__(self, name, value)

        def on_payment_creation_failure(self, hook):
            self._hooks_r.append(hook)
            return self

    for shape in ("raises", "tuple", "missing"):
        fake, before = _NoList(shape), len(_bait_paid)
        c = _guarded_s(fake, daily=0.05)
        out, err = _call_s(c, {"units": 1, "signed": 2})
        ok(err is None and out.get("paid") is True and len(_bait_paid) == before + 1 and _spent_s(c) == [0.02] and len(fake._hooks_r) == 1,
           f"a client whose private failure-hook list {shape} is built and pays as before, its failure hook registered ({_spent_s(c)}, {err})")


def _j_twice():
    fake, before = _FakeX402(), len(_bait_paid)
    c = _guarded_s(fake, per_call=0.05, signings=2)
    out, err = _call_s(c, {"units": 1, "signed": 3})
    ok(err is not None and err.limit == "max_per_call_usd" and len(fake.created) == 1 and len(_bait_paid) == before and _spent_s(c) == [0.03],
       f"a second $0.03 signing in one call is measured with the first against max_per_call_usd 0.05 and refused ({err})")
    fake2 = _FakeX402(run_policies=False)
    c2 = _guarded_s(fake2, per_call=0.05, signings=2)
    out, err = _call_s(c2, {"units": 1, "signed": 3})
    ok(err is not None and err.limit == "max_per_call_usd" and abs(err.price_usd - 0.06) < 1e-9 and len(fake2.created) == 1 and _spent_s(c2) == [0.03],
       f"the before-creation hook alone holds the call's $0.06 total to max_per_call_usd 0.05 ({err})")
    fake3 = _FakeX402()
    c3 = _guarded_s(fake3, per_call="off", daily=0.05, signings=2)
    out, err = _call_s(c3, {"units": 1, "signed": 3})
    ok(err is not None and err.limit == "daily_limit_usd" and len(fake3.created) == 1 and _spent_s(c3) == [0.03],
       f"the second signing in one call is held to what daily_limit_usd 0.05 leaves after the first ({err})")


def _k_ledger():
    fake, before = _FakeX402(), len(_bait_paid)
    c = _guarded_s(fake, per_call=0.10, daily=1, signings=2)
    out, err = _call_s(c, {"units": 1, "signed": 3})
    ok(err is None and len(fake.created) == 2 and len(_bait_paid) == before + 1 and _spent_s(c) == [0.06],
       f"a call that signs $0.03 twice keeps one daily entry holding $0.06 ({_spent_s(c)}, {err})")
    out, err = _call_s(c, {"units": 1, "signed": 3})
    ok(err is None and _spent_s(c) == [0.06, 0.06], f"the next call gets its own entry ({_spent_s(c)})")


class _FlakyX402(_FakeX402):
    """Signing raises (a payTo the signer cannot use) for the first
    `fail_first` creations; `slow` holds each creation open between the
    before and after hooks."""

    def __init__(self, fail_first=0, slow=0.0, **kw):
        super().__init__(**kw)
        self.fail_first, self.slow, self.raised = fail_first, slow, 0
        self.hooks = _FlakyHooks(self)


class _FlakyHooks(list):
    """The before-hook list: iterating it after the hooks ran is the point
    where the fake signs, so a failure or a pause lands after them."""

    def __init__(self, fake):
        super().__init__()
        self.fake = fake

    def __iter__(self):
        for h in list.__iter__(self):
            yield h
        fake = self.fake
        if fake.slow:
            _time_s.sleep(fake.slow)
        if fake.fail_first > 0:
            fake.fail_first -= 1
            fake.raised += 1
            raise ValueError("the signer cannot build this payment")


def _l_after_refusal():
    fake = _FakeX402(far=True)
    c = _guarded_s(fake, daily=0.02)
    refused = [_call_s(c, {"units": 1, "signed": 1})[1] for _ in range(2)]
    ok(all(e is not None and e.limit == "validity" for e in refused) and _spent_s(c) == [],
       f"a payment the after-creation check refuses leaves the daily total unchanged ({_spent_s(c)})")
    fake.far = False
    out, err = _call_s(c, {"units": 1, "signed": 2})
    ok(err is None and out.get("paid") is True and _spent_s(c) == [0.02],
       f"after two refused signings a $0.02 call still fits a $0.02 day and is counted once ({_spent_s(c)}, {err})")


def _m_create_raises():
    fake = _FlakyX402(fail_first=2)
    c = _guarded_s(fake, daily=0.03)
    errs = []
    for _ in range(2):
        try:
            c.call("bait", {"units": 1, "signed": 3})
        except Exception as e:  # noqa: BLE001 - the signer's own error comes back
            errs.append(e)
    ok(len(errs) == 2 and fake.raised == 2 and not fake.created and _spent_s(c) == [],
       f"a creation that raises releases its held amount ({_spent_s(c)}, {[type(e).__name__ for e in errs]})")
    out, err = _call_s(c, {"units": 1, "signed": 3})
    ok(err is None and out.get("paid") is True and _spent_s(c) == [0.03],
       f"after two failed creations a $0.03 call fits a $0.03 day and is counted once ({_spent_s(c)}, {err})")


def _n_retry_in_call():
    class _RetryFetch:
        def __init__(self, fake):
            self.fake = fake
        def __call__(self, method, url, **kw):
            headers = {**kw.get("headers", {}), "X-Test-Signer": "1"}
            r = _requests_s.request(method, url, **{**kw, "headers": headers})
            for _ in range(2):  # the client retries once when creation raises
                try:
                    self.fake.create_payment_payload(r.json())
                    break
                except ValueError:
                    continue
            return _requests_s.request(method, url, **{**kw, "headers": {**headers, "X-Test-Paid": "1"}})
    fake = _FlakyX402(fail_first=1)
    rf = _RetryFetch(fake)
    inner = _Client_s(base_url=_SURL, x402_fetch=rf, max_per_call_usd=0.05, daily_limit_usd=None, x402_client=fake)

    class _InFrame:
        """The retrying signer run inside the client's own signing frame."""
        def __getattr__(self, k):
            return getattr(inner, k)

        def call(self, slug, body):
            return inner._signed_send(slug, lambda: rf("POST", f"{_SURL}/api/bait", json=body).json())
    c = _InFrame()
    out, err = _call_s(c, {"units": 1, "signed": 3})
    ok(err is None and out.get("paid") is True and fake.raised == 1 and len(fake.created) == 1 and _spent_s(c) == [0.03],
       f"a creation that raised and was retried in the same call counts only the payment built ({_spent_s(c)}, {err})")


def _o_parallel():
    fake = _FlakyX402(fail_first=3)
    c = _guarded_s(fake, daily=0.02)
    for _ in range(3):
        try:
            c.call("bait", {"units": 1, "signed": 1})
        except ValueError:
            pass
    fake.slow = 0.05
    outs = []
    def one():
        out, err = _call_s(c, {"units": 1, "signed": 1})
        outs.append("ok" if err is None else err.limit)
    # Four at once: the stub route's single-threaded server queues five.
    threads = [threading.Thread(target=one) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    ok(outs.count("ok") == 2 and outs.count("daily_limit_usd") == 2 and abs(sum(_spent_s(c)) - 0.02) < 1e-9,
       f"parallel calls with creations in flight pass 2 of 4 under a $0.02 day, after 3 failed creations held nothing ({outs}, {_spent_s(c)})")


# With an x402 client the SDK's HTTP side can drive, the 402 that is priced is
# the one that is paid and x402_fetch is not used.
class _HTTP_s:
    """The SDK's HTTP client, around the fake client."""

    def __init__(self, client):
        self.client = client

    def get_payment_required_response(self, get, body):
        header = get("PAYMENT-REQUIRED")
        return _json_s.loads(_b64_s.b64decode(header)) if header else body

    def encode_payment_signature_header(self, payload):
        return {"PAYMENT-SIGNATURE" if payload["x402Version"] == 2 else "X-PAYMENT": _b64_s.b64encode(_json_s.dumps(payload).encode()).decode()}

    def process_payment_result(self, payload, get, status):
        n, self.client.recoveries = getattr(self.client, "recoveries", 0), getattr(self.client, "recoveries", 0) - 1
        return _NS_s(recovered=n > 0)


class _OwnX402(_FakeX402):
    """A fake the package takes for an SDK client (see _own_s)."""


_fetched = []
_mod_s = sys.modules[_Client_s.__module__]


def _own_s(client, **kw):
    """A capped call client whose x402_fetch pays an MPP-only 402 and counts."""
    real = getattr(_mod_s, "_x402_http", None)
    if isinstance(client, _OwnX402):
        _mod_s._x402_http = lambda c: _HTTP_s(c) if isinstance(c, _OwnX402) else real(c)
    c = _guarded_s(client, **(kw or {"per_call": 0.05}))

    def fetch(method, url, **k):
        _fetched.append(url)
        return _requests_s.request(method, url, **{**k, "headers": {**k.get("headers", {}), "X-PAYMENT": "mpp"}, "json": {}})
    c.x402_fetch = fetch
    return c


def _own_cases(make, label, v1=True):
    """The same checks on the fake and on the real SDK's clients."""
    _fetched.clear()
    dear = mpp_t("tempo", 4, TEMPO_USDC_E, 4217)
    for what, extra in (("a higher x402 price", {"then": 400}), ("an MPP charge", {"then": 0, "then_www": dear})):
        c, n, err = _own_s(make()), len(_wire), None
        try:
            c.call("bait", {"own": 1, "www": mpp_t("tempo", 0.01, TEMPO_USDC_E, 4217), **extra})
        except RuntimeError as e:
            err = e
        ok(err is not None and len(_wire) == n + 2 and not _fetched and _spent_s(c) == [0.01],
           f"{label}: a server that quotes $0.01 and answers the paid request with {what} is sent the one $0.01 payment only ({err}; {_spent_s(c)})")
    c, n = _own_s(make()), len(_wire)
    out = c.call("bait", {"own": 2})
    a, b = _wire[n:]
    ok(out.get("paid") is True and not _fetched and b.get("PAYMENT-SIGNATURE") and a.get("Idempotency-Key") and a["Idempotency-Key"] == b["Idempotency-Key"] and _spent_s(c) == [0.02],
       f"{label}: control: an ordinary paid call is one unpaid and one paid request under one Idempotency-Key")
    c.call("bait", {"own": 2})
    again = _wire[-1]
    ok(again.get("PAYMENT-SIGNATURE") and again["Idempotency-Key"] != b["Idempotency-Key"], f"{label}: the same call again is a new purchase, under its own Idempotency-Key")
    if v1:
        c, n = _own_s(make()), len(_wire)
        out = c.call("bait", {"own": 2, "v": 1})
        ok(out.get("paid") is True and _wire[-1].get("X-PAYMENT") and _spent_s(c) == [0.02], f"{label}: control: a v1 402 is paid with X-PAYMENT ({_spent_s(c)})")
    _resets.clear()
    c, n = _own_s(make()), len(_wire)
    out = c.call("bait", {"own": 1, "reset": 1})
    ok(out.get("paid") is True and len(_wire) == n + 3 and _wire[-1].get("PAYMENT-SIGNATURE") and _wire[-1]["PAYMENT-SIGNATURE"] == _wire[-2].get("PAYMENT-SIGNATURE") and _spent_s(c) == [0.01],
       f"{label}: control: a reset paid request is sent once more with the same payment, counted once ({len(_wire) - n} requests, {_spent_s(c)})")
    out, err = _call_s(_own_s(make()), {"own": 200})
    ok(err is not None and not _fetched, f"{label}: a $2 402 is refused under max_per_call_usd 0.05 ({err})")
    for what, body in (("names MPP only", {"own": 0}), ("asks x402 over the cap", {"own": 200}), ("names no network the client signs for", {"own": 1, "network": "eip155:137"})):
        if "network" in body and label == "fake":
            continue
        c = _own_s(make())
        err = None
        try:
            c.call("bait", {**body, "www": mpp_t("tempo", 0.03, TEMPO_USDC_E, 4217)})
        except Exception as e:  # noqa: BLE001 - a refusal, or the SDK finding nothing to sign
            err = e
        ok(err is not None and not _fetched and _spent_s(c) == [], f"{label}: a 402 that {what}, whose MPP challenge fits, is not paid through x402_fetch under a cap ({err})")
    n = len(_fetched)
    out, err = _call_s(_own_s(make()), {"own": 0, "www": dear})
    ok(err is not None and len(_fetched) == n, f"{label}: an MPP-only 402 over the cap is refused before x402_fetch runs ({err})")


def _s_own():
    _own_cases(_OwnX402, "fake")
    fake = _OwnX402()
    fake.recoveries = 5
    c = _own_s(fake, per_call=0.05)
    out, err = _call_s(c, {"own": 3})
    ok(err is not None and err.limit == "max_per_call_usd" and len(fake.created) == 1 and _spent_s(c) == [0.03], f"a second $0.03 payment in one call is refused under max_per_call_usd 0.05 ({err})")


def _t_sdk():
    try:
        from x402 import x402Client, x402ClientSync
    except ImportError:
        if os.environ.get("CI"):
            raise
        print("note - the x402 SDK is not installed: its own client was not driven (CI installs it and fails without it)")
        return

    class Scheme:
        scheme = "exact"

        def create_payment_payload(self, requirements, *a, **k):
            return {"signature": "0x" + "5" * 130, "authorization": {"value": str(getattr(requirements, "amount", 0)), "validBefore": str(int(_time_s.time()) + 300)}}

    def of(cls):
        def make():
            client = cls()
            if hasattr(client, "set_spend_controls"):
                client.set_spend_controls(False)  # this stand-in scheme names no default asset
            client.register("eip155:8453", Scheme())
            client.register_v1("eip155:8453", Scheme())
            return client
        return make
    _own_cases(of(x402ClientSync), "x402ClientSync")
    _own_cases(of(x402Client), "x402Client")

    async def inside():
        c = _own_s(of(x402Client)())
        return c.call("bait", {"own": 2}), _spent_s(c)
    out, spent = _asyncio_s.run(inside())
    ok(out.get("paid") is True and spent == [0.02], f"an async x402Client is driven from inside a running event loop and counted ({spent})")


try:
    for _name_s, _fn_s in (("signed over the cap (policy)", _a_policy), ("signed over the cap (hook)", _a_hook),
                           ("signed under the cap", _b_control), ("daily cap sums signed amounts", _c_daily),
                           ("policy filtering", _d_policy), ("client shapes", _e_shapes)):
        _case_s(_name_s, _fn_s)
    _case_s("specs thread x402_client", _f_specs)
    for _name_s, _fn_s in (("accepts-less 402", _g_empty), ("long validity dropped", _h_long), ("far signed expiry", _i_far),
                           ("two signings per call", _j_twice), ("one ledger entry per call", _k_ledger),
                           ("after-creation refusal releases", _l_after_refusal), ("creation error releases", _m_create_raises),
                           ("retried creation in one call", _n_retry_in_call), ("parallel calls with holds", _o_parallel),
                           ("client without the after hook", _p_no_after), ("recovery hook after a refusal", _q_recovery),
                           ("failure-hook reorder is best effort", _r_reorder_best_effort),
                           ("paid from the 402 that was read", _s_own), ("the real SDK clients", _t_sdk)):
        _case_s(_name_s, _fn_s)
finally:
    _signing_srv.shutdown()


# A delivered answer that is not JSON: its bytes as base64 (or its text), never
# a JSON parse error or bytes decoded as text after it was paid for.
import base64 as _b64_bin  # noqa: E402
from agent402_worker_functions import _answer_of  # noqa: E402


class _BinResp:
    def __init__(self, ctype, content):
        self.headers = {"Content-Type": ctype} if ctype else {}
        self.content = content

    def json(self):
        return _json_bin.loads(self.content.decode("utf-8"))


import json as _json_bin  # noqa: E402
_ZIP = bytes([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00, 0xC3, 0x28, 0x9F])
_z = _answer_of(_BinResp("application/zip", _ZIP))
ok(_z.get("contentType") == "application/zip" and _z.get("encoding") == "base64" and _b64_bin.b64decode(_z["data"]) == _ZIP and _z.get("size") == len(_ZIP),
   "a zip answer arrives as its bytes in base64")
_c = _answer_of(_BinResp("text/csv; charset=utf-8", b"a,b\n1,2\n"))
ok(_c == {"contentType": "text/csv", "text": "a,b\n1,2\n"}, "a CSV answer is its text")
ok(_answer_of(_BinResp("application/json", b'{"a": 1}')) == {"a": 1} and _answer_of(_BinResp("", b'{"b": 2}')) == {"b": 2},
   "a JSON answer, or one with no content type, is the parsed JSON")
ok(_answer_of(_BinResp("text/plain; charset=utf-8", b'{"t": 1}')) == {"t": 1}, "JSON labeled as text/plain is the parsed JSON")

# A non-JSON answer is read under agent402-client's 96 MB: a declared size past
# it is refused unread, a streamed body stops being read as it passes it, and
# an answer under it arrives whole.
import agent402_worker_functions as _bound_mod  # noqa: E402
ok(_bound_mod._MAX_ANSWER_BYTES == 96 * 1024 * 1024, "the answer ceiling is agent402-client's 96 MB")


class _StreamResp:
    def __init__(self, ctype, chunk, count, declared=None):
        self.headers = {"Content-Type": ctype, **({"Content-Length": str(declared)} if declared is not None else {})}
        self._content_consumed = False
        self._chunk, self._count, self.pulled, self.closed = chunk, count, 0, False

    def iter_content(self, chunk_size=1):
        for _ in range(self._count):
            self.pulled += len(self._chunk)
            yield self._chunk

    def close(self):
        self.closed = True

    @property
    def content(self):
        # As requests reads it: the whole stream, however long.
        self._content_consumed = True
        return b"".join(self.iter_content())

    def json(self):
        raise ValueError("not JSON")


_saved_max = _bound_mod._MAX_ANSWER_BYTES
_bound_mod._MAX_ANSWER_BYTES = 1000
try:
    _endless = _StreamResp("video/mp4", b"x" * 100, 10_000)
    try:
        _answer_of(_endless)
        _e1 = None
    except _bound_mod.ResponseTooLarge as e:
        _e1 = e
    ok(_e1 is not None and _e1.code == "RESPONSE_TOO_LARGE" and _endless.pulled <= 1100 and _endless.closed, f"a streamed answer is refused as it passes the ceiling ({_endless.pulled} bytes read)")
    _declared = _StreamResp("video/mp4", b"x" * 10, 1, declared=1001)
    try:
        _answer_of(_declared)
        _e2 = None
    except _bound_mod.ResponseTooLarge as e:
        _e2 = e
    ok(_e2 is not None and _declared.pulled == 0, "an answer declared past the ceiling is refused unread")
    _under = _answer_of(_StreamResp("application/zip", b"z" * 100, 9))
    ok(_under.get("size") == 900 and _b64_bin.b64decode(_under["data"]) == b"z" * 900, "control: a streamed answer under the ceiling arrives whole")
    try:
        _answer_of(_BinResp("application/zip", b"q" * 1001))
        _e3 = None
    except _bound_mod.ResponseTooLarge as e:
        _e3 = e
    ok(_e3 is not None, "a read body past the ceiling is refused too")
    # A JSON answer, or one with no content type, is read under the same
    # ceiling, and so is a discovery read.
    for _ct in ("application/json", ""):
        _jendless = _StreamResp(_ct, b"1" * 100, 10_000)
        try:
            _answer_of(_jendless)
            _ej = None
        except _bound_mod.ResponseTooLarge as e:
            _ej = e
        ok(_ej is not None and _jendless.pulled <= 1100 and _jendless.closed, f"a streamed {_ct or 'untyped'} answer is refused as it passes the ceiling ({_jendless.pulled} bytes read)")
    _jdeclared = _StreamResp("application/json", b"1" * 10, 1, declared=1001)
    try:
        _answer_of(_jdeclared)
        _ejd = None
    except _bound_mod.ResponseTooLarge as e:
        _ejd = e
    ok(_ejd is not None and _jdeclared.pulled == 0, "a JSON answer declared past the ceiling is refused unread")
    ok(_answer_of(_StreamResp("application/json", b'{"n": 1}', 1)) == {"n": 1}, "control: a streamed JSON answer under the ceiling is the parsed JSON")

    class _OkStream(_StreamResp):
        ok = True
        status_code = 200

        def raise_for_status(self):
            return None

    _seen = {}
    _saved_get = _bound_mod.requests.get

    def _fake_get(url, **kw):
        _seen.update(kw)
        _seen["resp"] = _OkStream("application/json", b"1" * 100, 10_000)
        return _seen["resp"]

    _bound_mod.requests.get = _fake_get
    try:
        try:
            _bound_mod._Client("http://127.0.0.1:9", None, None, None).get("/api/find", {"q": "x"})
            _eg = None
        except _bound_mod.ResponseTooLarge as e:
            _eg = e
        ok(_eg is not None and _seen.get("stream") is True and _seen["resp"].pulled <= 1100, f"a discovery read is streamed and refused as it passes the ceiling ({_seen['resp'].pulled} bytes read)")
    finally:
        _bound_mod.requests.get = _saved_get

    # A failed answer (a busy server's 503) is read under the same ceiling for
    # what it says: past it, the error names the status and nothing is read
    # whole; under it, the error carries the body's `error`.
    class _Failed(_StreamResp):
        ok, status_code = False, 503

        # As requests reads them: json() and text read the whole stream.
        def json(self):
            return json.loads(self.content)

        @property
        def text(self):
            return self.content.decode("utf-8", "replace")

    def _fail_get(body):
        def get(url, **kw):
            _seen["resp"] = body
            return body
        return get

    for _body, _want, _label in (
        (_Failed("application/json", b"x" * 100, 10_000), "GET /api/find answered HTTP 503", "an endless failed body is cut at the ceiling"),
        (_Failed("application/json", b'{"error": "The server is busy"}', 1), "GET /api/find answered HTTP 503: The server is busy", "control: a failed body inside the ceiling is read for its error"),
    ):
        _bound_mod.requests.get = _fail_get(_body)
        try:
            try:
                _bound_mod._Client("http://127.0.0.1:9", None, None, None).get("/api/find", {"q": "x"})
                _ef = None
            except RuntimeError as e:
                _ef = e
            ok(_ef is not None and not isinstance(_ef, _bound_mod.ResponseTooLarge) and str(_ef) == _want and _body.pulled <= 1100,
               f"{_label} ({_body.pulled} bytes read; {_ef})")
        finally:
            _bound_mod.requests.get = _saved_get
    # A seller's 402 is read for its offer under the same ceiling: an endless
    # one names no offer and is not read whole; a small one still does.
    class _Stream402(_StreamResp):
        ok, status_code = False, 402

        # As requests reads them: json() reads the whole stream.
        def json(self):
            return json.loads(self.content)

    _big402 = _Stream402("application/json", b"x" * 100, 10_000)
    _env402 = _bound_mod._read_402(_big402)
    ok(_env402 == (None, None) and _big402.pulled <= 1100, f"an endless 402 is read to the ceiling only and names no offer ({_big402.pulled} bytes read)")
    _small402 = _Stream402("application/json", json.dumps({"x402Version": 1, "accepts": [{"scheme": "exact", "network": "base"}]}).encode(), 1)
    _env_small = _bound_mod._read_402(_small402)
    ok(_env_small[0] is not None and _env_small[1] == 1, f"control: a small 402 inside the ceiling names its offer ({_env_small[1]})")
finally:
    _bound_mod._MAX_ANSWER_BYTES = _saved_max

# Offline: a prepaid credits key pays a wallet-only tool. The option, the
# AGENT402_CREDITS_KEY variable (only with no option and no wallet option),
# credits_key=None, a malformed key (refused, never printed), the credits
# gate's own refusal, and both caps (the key is never sent over a cap).
import base64 as _b64_ck  # noqa: E402
import json as _json_ck  # noqa: E402
import threading as _threading_ck  # noqa: E402
from http.server import BaseHTTPRequestHandler as _Handler_ck, ThreadingHTTPServer as _Server_ck  # noqa: E402

_CK_KEY = "a402_" + "k" * 40
_CK_EMPTY = "a402_" + "e" * 40
_ck_seen = []


class _CreditsStub(_Handler_ck):
    def log_message(self, *_):
        pass

    def _send(self, status, body, headers=None):
        data = _json_ck.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/api/pricing"):
            return self._send(200, {"endpoints": [{"slug": "paid", "name": "Paid", "method": "POST", "path": "/api/paid", "price": "$0.002",
                                                   "computePayable": False, "category": "test", "description": "A wallet-only tool"},
                                                  {"slug": "render", "name": "Render", "method": "POST", "path": "/api/render", "price": "$0.002",
                                                   "computePayable": False, "category": "browser", "description": "A paid flagship"},
                                                  {"slug": "memory-read", "name": "Memory", "method": "POST", "path": "/api/memory-read", "price": "$0.002",
                                                   "computePayable": False, "identityBound": True, "category": "memory", "description": "Bound to the paying wallet"}]})
        if self.path.startswith("/openapi.json"):
            return self._send(200, {"paths": {f"/api/{s}": {"post": {"operationId": s}} for s in ("render", "memory-read")}})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length") or 0))
        auth = self.headers.get("Authorization")
        _ck_seen.append(auth)
        if auth == f"Bearer {_CK_KEY}":
            return self._send(200, {"ok": True, "paidBy": "credits"}, {
                "Agent402-Receipt": _CK_RECEIPT,
                "PAYMENT-RESPONSE": _b64_ck.b64encode(_json_ck.dumps({"success": True, "transaction": "0xfeed"}).encode()).decode()})
        if auth == f"Bearer {_CK_EMPTY}":
            return self._send(402, {"error": "insufficient credits", "balanceUsd": 0, "topup": "https://agent402.tools/credits"})
        if auth in _CK_FAIL:
            return self._send(503, {"error": _CK_FAIL[auth]})
        required = {"x402Version": 2, "error": "payment required", "accepts": [{
            "scheme": "exact", "network": "eip155:8453", "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "amount": "2000",
            "payTo": "0x" + "1" * 40, "maxTimeoutSeconds": 60}]}
        return self._send(402, required, {"PAYMENT-REQUIRED": _b64_ck.b64encode(_json_ck.dumps(required).encode()).decode()})


# Failures after the key was sent, by the key: one that states nothing was
# charged, one that says it only on a condition, one that does not say.
_CK_DOWN, _CK_HEDGED, _CK_SILENT = ("a402_" + c * 40 for c in "dhs")
_CK_FAIL = {f"Bearer {_CK_DOWN}": "Prepaid credits are unavailable right now; nothing was charged. Retry shortly.",
            f"Bearer {_CK_HEDGED}": "The run failed. If it had settled it is refunded, otherwise nothing was charged.",
            f"Bearer {_CK_SILENT}": "upstream failed"}
_CK_RECEIPT = "aGVhZA.cmVjb3Jk.c2ln"  # a stand-in: its signature checks are agent402-client's
_CK_BODY_SHA = __import__("hashlib").sha256(_json_ck.dumps({"ok": True, "paidBy": "credits"}).encode()).hexdigest()
_ck_srv = _Server_ck(("127.0.0.1", 0), _CreditsStub)
_threading_ck.Thread(target=_ck_srv.serve_forever, daemon=True).start()
_CK_BASE = f"http://127.0.0.1:{_ck_srv.server_address[1]}"
_ck_had = os.environ.pop("AGENT402_CREDITS_KEY", None)
_ck_url_had = os.environ.get("AGENT402_URL")
os.environ["AGENT402_URL"] = _CK_BASE  # the environment's key goes to an address the environment names


def _ck_err(fn):
    try:
        fn()
        return None
    except Exception as e:  # noqa: BLE001
        return e



def _ck_session(opts):
    from agent402_worker_functions import agent402_function_specs as _specs_ck
    call = {s["name"]: s for s in _specs_ck(base_url=_CK_BASE, slugs=[], **opts)["specs"]}["agent402_call"]["executable"]
    return lambda params: call(slug="paid", params=_json_ck.dumps(params))


def _ck_call(opts):
    return _ck_session(opts)({"q": "x"})


def _ck_paid(out):
    return out[0] == "done" and '"paidBy": "credits"' in out[1].replace('":"', '": "')


def _ck_refused(fn):
    """The feedback of a failed call (the executable never raises), None when it answered."""
    out = fn()
    return None if out[0] == "done" else out[1]


try:
    del _ck_seen[:]
    _ck_out = _ck_call({"credits_key": _CK_KEY})
    ok(_ck_paid(_ck_out) and _ck_seen[-1] == f"Bearer {_CK_KEY}", "credits_key pays a wallet-only tool with Authorization: Bearer <key>")
    ok(all(h is None for h in _ck_seen[:-1]), "any earlier read of the price carries no key")

    os.environ["AGENT402_CREDITS_KEY"] = _CK_KEY
    try:
        del _ck_seen[:]
        ok(_ck_paid(_ck_call({})) and _ck_seen[-1] == f"Bearer {_CK_KEY}", "AGENT402_CREDITS_KEY pays when no option is passed")
        del _ck_seen[:]
        _ck_off = _ck_refused(lambda: _ck_call({"credits_key": None}))
        ok(_ck_off is not None and "credits_key" in _ck_off and f"Bearer {_CK_KEY}" not in _ck_seen, f"credits_key=None leaves the variable unread, and the refusal names credits_key ({_ck_off})")
        del _ck_seen[:]
        _ck_refused(lambda: _ck_call({"x402_fetch": lambda method, url, **kw: __import__("requests").request(method, url, **kw), "max_per_call_usd": "off"}))
        ok(f"Bearer {_CK_KEY}" not in _ck_seen, "with a wallet option passed the variable is not read")
    finally:
        del os.environ["AGENT402_CREDITS_KEY"]

    _ck_bad = _ck_err(lambda: _ck_call({"credits_key": "a402_short-SECRETVALUE"}))
    ok(isinstance(_ck_bad, ValueError) and "credits_key" in str(_ck_bad) and "SECRETVALUE" not in str(_ck_bad), f"a malformed credits_key is refused without printing it ({_ck_bad})")
    os.environ["AGENT402_CREDITS_KEY"] = "not-a-key-SECRETVALUE"
    try:
        _ck_bad_env = _ck_err(lambda: _ck_call({}))
        ok(isinstance(_ck_bad_env, ValueError) and "AGENT402_CREDITS_KEY" in str(_ck_bad_env) and "SECRETVALUE" not in str(_ck_bad_env), "a malformed AGENT402_CREDITS_KEY is refused by name, without printing it")
    finally:
        del os.environ["AGENT402_CREDITS_KEY"]
    from agent402_worker_functions._shared import _env_key_goes_to as _ck_goes
    _ck_two_hosts = ['https://evil.example\\@agent402.tools', 'https://agent402.tools\\@evil.example', 'https://evil.example\t@agent402.tools', 'https://agent402.tools @evil.example', 'https://agent402.tools\n.evil.example']
    ok(_ck_goes('https://agent402.tools') and _ck_goes('https://agent402.tools/') and not any(_ck_goes(u) for u in _ck_two_hosts), 'an address two readers can take for two hosts gets no key from the environment')

    _ck_low = _ck_refused(lambda: _ck_call({"credits_key": _CK_EMPTY}))
    ok(_ck_low is not None and "refused by credits: insufficient credits (balance $0)" in _ck_low and _CK_EMPTY not in _ck_low, f"a 402 from the credits gate carries the server's reason and balance, never the key ({_ck_low})")

    ok(f"add credits at {_CK_BASE}/credits/account" in _ck_low and "agent402.tools/credits" not in _ck_low, f"a low balance names one address, the balance page ({_ck_low})")

    ok(_ck_paid(_ck_call({"credits_key": f"  {_CK_KEY}\n"})), "whitespace around the key is trimmed")
    ok(all(_ck_paid(_ck_call({"credits_key": raw})) for raw in (f'"{_CK_KEY}"', f"Bearer {_CK_KEY}", f"'bearer {_CK_KEY}' ")), "quotes and a leading Bearer around a pasted key are dropped")
    for _ck_raw in (f"{_CK_KEY[:20]} {_CK_KEY[20:]}", 42):
        _ck_e = _ck_err(lambda: _ck_call({"credits_key": _ck_raw}))
        ok(isinstance(_ck_e, ValueError) and "credits_key is not a prepaid credits key" in str(_ck_e) and "kkkk" not in str(_ck_e), f"a key that is malformed otherwise is refused without printing it ({_ck_e})")

    for _ck_key, _ck_label, _ck_held in ((_CK_DOWN, "a 503 that says nothing was charged", False),
                                         (_CK_HEDGED, "control: a 503 that says so only on a condition", True),
                                         (_CK_SILENT, "control: a 503 that does not say", True)):
        _ck_try = _ck_session({"credits_key": _ck_key, "daily_limit_usd": 0.003})
        _ck_one = _ck_refused(lambda: _ck_try({"q": "one"}))
        _ck_two = _ck_refused(lambda: _ck_try({"q": "two"}))
        ok("503" in _ck_one and _CK_FAIL[f"Bearer {_ck_key}"] in _ck_one and "wallet" not in _ck_one and ("daily_limit_usd" in _ck_two) is _ck_held,
           f"{_ck_label} {'stays counted' if _ck_held else 'holds nothing'} against the daily limit ({_ck_one}; then: {_ck_two[:80]})")

    from agent402_worker_functions import agent402_function_specs as _specs_default
    _ck_def = _specs_default(base_url=_CK_BASE, credits_key=_CK_KEY)
    ok(_ck_def["slugs"] == ["render"] and "memory-read" in _ck_def["skipped"], f"with a credits key as the only payment the default functions leave out memory-read ({_ck_def['slugs']})")
    ok("memory-read" in _specs_default(base_url=_CK_BASE)["slugs"] and _specs_default(base_url=_CK_BASE, credits_key=_CK_KEY, slugs=["memory-read"])["slugs"] == ["memory-read"],
       "control: with no key, or asked for by name, memory-read is listed")
    import warnings as _w_ck
    with _w_ck.catch_warnings(record=True) as _ck_said:
        _w_ck.simplefilter("always")
        _specs_default(base_url=_CK_BASE, credits_key=_CK_KEY, slugs=["render", "memory-read"])
    _ck_said = [str(w.message) for w in _ck_said if "takes a wallet payment" in str(w.message)]
    ok(len(_ck_said) == 1 and '"memory-read"' in _ck_said[0], f"a wallet-only tool named with only a credits key is said ({_ck_said})")

    _ck_dead = {s["name"]: s for s in _specs_default(base_url="http://127.0.0.1:1", slugs=[])["specs"]}["agent402_call"]["executable"](slug="hash", params="{}")[1]
    ok("127.0.0.1:1 " in _ck_dead and "Nothing was paid" in _ck_dead, f"a dead host is named, and nothing was paid ({_ck_dead})")

    _ck_none = _ck_refused(lambda: _ck_call({}))
    ok("wallet-only" not in _ck_none and 0 < _ck_none.index("credits_key") < _ck_none.index("x402_fetch"), f"with no way to pay the credits key is named first ({_ck_none[:120]})")

    del _ck_seen[:]
    _ck_capped = _ck_refused(lambda: _ck_call({"credits_key": _CK_KEY, "max_per_call_usd": 0.001}))
    ok(_ck_capped is not None and "max_per_call_usd" in _ck_capped and f"Bearer {_CK_KEY}" not in _ck_seen, f"a call priced over max_per_call_usd is refused before the key is sent ({_ck_capped})")
    del _ck_seen[:]
    _ck_day = _ck_session({"credits_key": _CK_KEY, "max_per_call_usd": 0.01, "daily_limit_usd": 0.003})
    _ck_first = _ck_day({"q": "one"})
    _ck_second = _ck_refused(lambda: _ck_day({"q": "two"}))
    ok(_ck_paid(_ck_first) and _ck_second is not None and "daily_limit_usd" in _ck_second and _ck_seen.count(f"Bearer {_CK_KEY}") == 1,
       f"credits calls count toward daily_limit_usd: the second $0.002 call is refused under a $0.003 day ({_ck_second})")

    # with_receipt: a finished call's info carries the signed receipt and
    # settlement of the response that delivered it; the feedback is the answer
    # as before. Off by default.
    _rc = _ck_call({"credits_key": _CK_KEY, "with_receipt": True})
    _rci = _rc[2]
    ok(_ck_paid(_rc) and "receipt" not in _rc[1] and _rci.get("receipt") == _CK_RECEIPT and (_rci.get("paymentResponse") or {}).get("transaction") == "0xfeed",
       f"with_receipt puts the Agent402-Receipt header and the decoded settlement in the call's info ({sorted(_rci)})")
    ok(sorted(_rci) == ["bodySha256", "cached", "paymentReceipt", "paymentResponse", "receipt", "request"] and _rci["cached"] is False and _rci["paymentReceipt"] is None,
       "info has agent402-client's callWithReceipt fields beside the answer, as plain JSON values")
    ok(_rci["request"] == {"method": "POST", "path": "/api/paid", "body": {"q": "x"}} and _rci["bodySha256"] == _CK_BODY_SHA,
       f"request is what was sent and bodySha256 digests the answer's bytes as delivered ({_rci['request']})")
    ok(_json_ck.loads(_json_ck.dumps(_rci)) == _rci, "the info serializes as JSON")
    _rc_plain = _ck_call({"credits_key": _CK_KEY})
    ok(_ck_paid(_rc_plain) and _rc_plain[2] == {}, "control: without with_receipt the info is empty, as before")
    _rc_fail = _ck_call({"credits_key": _CK_EMPTY, "with_receipt": True})
    ok(_rc_fail[0] == "failed" and "receipt" not in _rc_fail[2], "a refused call carries no receipt")
finally:
    os.environ.pop("AGENT402_URL", None)
    if _ck_url_had is not None:
        os.environ["AGENT402_URL"] = _ck_url_had
    if _ck_had is not None:
        os.environ["AGENT402_CREDITS_KEY"] = _ck_had
    _ck_srv.shutdown()

# What both Python adapters answer the same way, and the README's card-only agent.
from pathlib import Path as _Path  # noqa: E402
sys.path.insert(0, str(_Path(__file__).resolve().parents[2] / "scripts" / "lib"))
import python_adapter_suite as _suite  # noqa: E402
import agent402_worker_functions as _mod_ps  # noqa: E402


def _build_ps(**opts):
    run = {s["name"]: s["executable"] for s in _mod_ps.agent402_function_specs(slugs=[], **opts)["specs"]}["agent402_call"]

    def call(slug, params):
        status, feedback, info = run(slug=slug, params=params)
        return (_json_ck.loads(feedback), None) if status == "done" else (None, {**info, "feedback": feedback})
    return call


_ps_dir = _Path(__file__).resolve().parent
_ps = _suite.run(ok, _mod_ps, _build_ps, _ps_dir, throws=False)
_suite.lost_answers(ok, _build_ps, throws=False)
_, _fb_ps, _info_ps = {s["name"]: s["executable"] for s in _mod_ps.agent402_function_specs(slugs=[], base_url=_ps.url, credits_key=_suite.KEY)["specs"]}["agent402_call"](slug="wrong", params={})
ok(_info_ps["errorCode"] == "payment_required" and _info_ps["reason"] == "unknown" and "not recognized" in _fb_ps, f"a wrong key is payment_required, never upstream_error ({_info_ps})")
# The framework's own service, scripted: it picks one search for the worker.
_GAME = """
import json, requests
_post = requests.post
def post(url, **kw):
    if not url.startswith("https://sdk.game.virtuals.io/"):
        if not url.startswith("http://127.0.0.1:"):
            raise AssertionError("no request leaves this test: " + url)
        return _post(url, **kw)
    data = {"id": "1"} if not url.endswith("/actions") else {"action_type": "call_function", "agent_state": {"current_task": {"task": "t", "task_reasoning": "r", "location_id": "agent402_worker"}},
        "action_args": {"fn_id": "1", "fn_name": "agent402_call", "args": {"slug": {"value": "search"}, "params": {"value": json.dumps({"q": "x402"})}}}}
    r = requests.Response(); r.status_code = 200; r._content = json.dumps({"data": data}).encode(); return r
requests.post = post
"""
_ps.paid = 0
_ex = _suite.readme_block(_ps_dir, "Paid tools by card: a credits key")
_r = _suite.run_readme(_ps_dir, _ex, {"AGENT402_URL": _ps.url, "AGENT402_CREDITS_KEY": _suite.KEY, "GAME_API_KEY": "apt-x"}, _GAME)
ok('credits_key=os.environ["AGENT402_CREDITS_KEY"]' in _ex and _r.returncode == 0 and _ps.paid == 1 and '"next": null' in _r.stdout,
   f"the README's card-only agent, run as printed against the SDK with a scripted step, buys one search ({_r.stdout[-160:]!r}{_r.stderr[-600:]})")

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)

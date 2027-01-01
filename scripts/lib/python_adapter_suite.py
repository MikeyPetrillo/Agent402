"""Checks both Python adapters' test.py run (offline, a loopback service):
answers of every kind, slow calls as jobs, the error family, the shared
settings, the credits balance, and the README's card-only agent run as written
against the real framework with a scripted model."""
import base64
import json
from concurrent.futures import ThreadPoolExecutor
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[2]
KEY = "a402_" + "k" * 43
WRONG = "a402_" + "w" * 43
PNG = bytes([0x89, 0x50, 0x4E, 0x47, 0, 1, 2, 255])
ANSWERS = {
    "nulls": {"a": None, "list": [None, {"b": None}], "c": "x"},
    "list": [{"type": "text", "n": 1}, {"type": None}],
    "none": None,
    "big": {"rows": [{"i": i, "text": "row of a large answer, long enough to add up", "none": None} for i in range(40000)]},
    "search": {"query": "x402", "results": [{"title": "x402", "published": None}], "next": None},
}
SLUGS = [*ANSWERS, "png", "csv", "slow", "wrong", "walletonly", "badinput", "moved"]
ACCEPT = {"scheme": "exact", "network": "eip155:8453", "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "amount": "2000",
          "payTo": "0x000000000000000000000000000000000000dEaD", "maxTimeoutSeconds": 60, "extra": {"name": "USD Coin", "version": "2"}}


class Service:
    """A paid catalog that takes one credits key, and a scripted chat model."""

    def __init__(self):
        me = self
        self.paid, self.polls, self.slow_polls, self.model_saw = 0, 0, 1, []
        self.auth, self.moved, self.strayed = 0, 0, 0

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def reply(self, status, body, headers=None, raw=None, ctype="application/json"):
                data = raw if raw is not None else json.dumps(body).encode()
                self.send_response(status)
                for k, v in {"Content-Type": ctype, "Content-Length": str(len(data)), **(headers or {})}.items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                self.handle_one()

            def do_POST(self):
                self.handle_one()

            def handle_one(self):
                n = int(self.headers.get("Content-Length") or 0)
                sent = self.rfile.read(n) if n else b""
                path, auth = self.path.split("?")[0], self.headers.get("Authorization")
                slug = path.replace("/api/", "")
                if auth:
                    me.auth += 1
                if auth and slug == "moved":
                    me.moved += 1
                    return self.reply(307, {}, {"Location": f"http://127.0.0.1:{me.other.server_address[1]}/api/moved"})
                if path.endswith("/chat/completions"):
                    return self.chat(json.loads(sent))
                if path.endswith("/responses"):
                    return self.responses_api(json.loads(sent))
                if path == "/api/pricing":
                    return self.reply(200, {"endpoints": [{"slug": s, "path": f"/api/{s}", "method": "POST", "price": "$0.002", "computePayable": False, "name": s, "category": "test",
                                                           "description": "A tool.", **({"async": {"recommended": True, "prefer": "respond-async"}} if s == "slow" else {})} for s in SLUGS]})
                if path == "/openapi.json":
                    return self.reply(200, {"paths": {f"/api/{s}": {"post": {"operationId": s, "summary": s}} for s in SLUGS}})
                if path == "/api/credits/balance":
                    return self.reply(200, {"balanceUsd": 4.5}) if auth == f"Bearer {KEY}" else self.reply(401, {"error": "unknown credits key"})
                if path.startswith("/api/jobs/"):
                    me.polls += 1
                    if me.polls % (me.slow_polls + 1):
                        return self.reply(200, {"status": "working", "state": "running"}, {"Retry-After": "1"})
                    return self.reply(200, {"status": "completed", "state": "succeeded", "result": {"httpStatus": 200, "body": {"slow": "done", "next": None}}})
                if not auth:
                    return self.reply(402, {"x402Version": 2, "error": "payment required", "accepts": [ACCEPT]})
                if auth != f"Bearer {KEY}" or slug == "wrong":
                    return self.reply(402, {"error": "Unknown credits key. Nothing was charged for this call.", "reason": "unknown", "charged": False})
                if slug == "walletonly":
                    return self.reply(402, {"error": "This tool buys from an outside seller, so prepaid credits do not pay for it.", "reason": "third-party-purchase", "charged": False})
                if slug == "badinput":
                    return self.reply(400, {"error": "url is required", "code": "invalid_input"})
                if slug == "slow" and self.headers.get("Prefer") != "respond-async":
                    return self.reply(400, {"error": "respond_async_required"})
                me.paid += 1
                if slug == "slow":
                    return self.reply(202, {"jobId": "j", "status": "working", "statusUrl": "/api/jobs/j"}, {"Location": "/api/jobs/j", "Retry-After": "1"})
                if slug == "png":
                    return self.reply(200, None, raw=PNG, ctype="image/png")
                if slug == "csv":
                    return self.reply(200, None, raw=b"a,b\n1,2\n", ctype="text/csv")
                return self.reply(200, ANSWERS[slug])

            def responses_api(self, body):
                seen = [m["output"] for m in body["input"] if m.get("type") == "function_call_output"]
                me.model_saw = seen or me.model_saw
                call = {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "agent402_call", "arguments": json.dumps({"slug": "search", "params": {"q": "x402"}}), "status": "completed"}
                msg = {"type": "message", "id": "msg_1", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": "DONE the protocol pays for web requests", "annotations": []}]}
                self.reply(200, {"id": f"resp_{len(seen)}", "object": "response", "created_at": 1, "model": "scripted", "status": "completed", "output": [msg if seen else call], "parallel_tool_calls": True,
                                 "tool_choice": "auto", "tools": [], "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2, "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}})

            def chat(self, body):
                seen = [m.get("content") for m in body["messages"] if m["role"] == "tool"]
                me.model_saw = seen or me.model_saw
                call = {"id": "call_1", "type": "function", "function": {"name": "agent402_call", "arguments": json.dumps({"slug": "search", "params": {"q": "x402"}})}}
                msg = {"role": "assistant", "content": "DONE the protocol pays for web requests"} if seen else {"role": "assistant", "content": None, "tool_calls": [call]}
                self.reply(200, {"id": f"x{len(seen)}", "object": "chat.completion", "created": 1, "model": "scripted", "choices": [{"index": 0, "message": msg, "finish_reason": "stop" if seen else "tool_calls"}],
                                 "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}})

        class Other(BaseHTTPRequestHandler):
            """The other host a redirect names: it counts what reaches it."""

            def log_message(self, *a):
                pass

            def do_POST(self):
                me.strayed += 1
                self.send_response(200)
                self.end_headers()

            do_GET = do_POST

        self.other = ThreadingHTTPServer(("127.0.0.1", 0), Other)
        threading.Thread(target=self.other.serve_forever, daemon=True).start()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


def readme_block(package_dir, heading):
    text = (package_dir / "README.md").read_text()
    at = text.find(f"\n## {heading}\n")
    m = re.search(r"```python\n(.*?)```", text[at:], re.S) if at >= 0 else None
    return m.group(1) if m else None


def run_readme(package_dir, code, env, preamble=""):
    """The README's code as its own process, exactly as printed."""
    compile(code, "README.md", "exec")
    with tempfile.TemporaryDirectory() as d:
        Path(d, "example.py").write_text(code)
        Path(d, "run.py").write_text(f"{preamble}\nimport runpy\nrunpy.run_path({str(Path(d, 'example.py'))!r}, run_name='__main__')\n")
        keep = {k: v for k, v in os.environ.items() if not k.startswith("AGENT402_")}
        return subprocess.run([sys.executable, str(Path(d, "run.py"))], cwd=d, capture_output=True, text=True, timeout=120,
                              env={**keep, "PYTHONPATH": str(package_dir), "NO_PROXY": "127.0.0.1", **env})


class CuttingService:
    """A paid tool that cuts its answers (scripts/lib/cutting-seller.js, in
    Python): "before" the request is read as paid, "no-headers" (charged, then
    not a byte), "headers", "mid" body. It keeps the answer under the signed
    payment, or the credits key (or payer) and the Idempotency-Key, as the
    service does; every run answers its own number."""

    def __init__(self):
        svc = self
        self.faults, self.charges, self.kept, self.dropped = [], [], {}, False

        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def answer(self, status, doc, headers=None, fault=None):
                body = json.dumps(doc).encode()
                if fault == "no-headers":
                    return self.cut()
                self.send_response(status)
                for k, v in {"Content-Type": "application/json", "Content-Length": str(len(body)), **(headers or {})}.items():
                    self.send_header(k, v)
                self.end_headers()
                if fault == "headers":
                    return self.cut()
                self.wfile.write(body[: len(body) // 2] if fault == "mid" else body)
                if fault == "mid":
                    self.cut()

            def cut(self):
                self.wfile.flush()
                self.close_connection = True
                try:
                    self.connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

            def do_GET(self):
                self.answer(200, {"endpoints": [{"slug": "paid-tool", "method": "POST", "path": "/api/paid-tool", "price": "$0.002", "computePayable": False}]})

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                signed, auth, idem = self.headers.get("PAYMENT-SIGNATURE"), self.headers.get("Authorization"), self.headers.get("Idempotency-Key")
                if not signed and not auth:
                    return self.answer(402, {"x402Version": 2, "error": "Payment required", "accepts": [ACCEPT], "resource": {"url": "/"}})
                fault = svc.faults.pop(0) if svc.faults else None
                if fault == "before":
                    return self.cut()
                payer = "wallet" if signed else auth
                doc = svc.kept.get(signed) or svc.kept.get((payer, idem))
                if doc is not None and svc.dropped and fault != "no-headers":
                    return self.answer(409, {"error": "answer_not_kept", "reason": "consumed", "charged": True, "chargedAgain": False, "refundOwed": False,
                                             "hint": "This call already ran and was charged once. Its answer is not held here. To buy it again, send a new Idempotency-Key: that is a new charge."})
                if doc is None:
                    svc.charges.append(payer)
                    doc = {"run": len(svc.charges), "pad": "x" * 2000}
                    svc.kept[(payer, idem)] = doc
                    if signed:
                        svc.kept[signed] = doc
                self.answer(200, doc, fault=fault)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


class _Signer:
    """An x402 client that signs nothing real: each payment is a new number."""

    def __init__(self):
        self.n = 0

    def create_payment_payload(self, required):
        self.n += 1
        return {"x402Version": 2, "accepted": ACCEPT, "payload": {"n": self.n}}


def _paying_fetch():
    n = [0]

    def fetch(method, url, **kw):
        headers = dict(kw.pop("headers", {}))
        if requests.request(method, url, headers=headers, **kw).status_code != 402:
            raise AssertionError("the stub asks for payment first")
        n[0] += 1
        return requests.request(method, url, headers={**headers, "PAYMENT-SIGNATURE": f"fetch-{n[0]}"}, **kw)
    return fetch


def lost_answers(ok, build, throws):
    """An answer cut off at the worst moment: paid for once, never called
    unpaid, and collected by the same call made again. `build` as in run()."""
    svc = CuttingService()
    text_of = lambda e: str(e) if throws else e["feedback"]  # noqa: E731
    get = lambda e, k: getattr(e, k, None) if throws else e.get(k)  # noqa: E731
    ways = {"credits": lambda: {"credits_key": KEY}, "x402_client": lambda: {"x402_client": _Signer(), "max_per_call_usd": "off"},
            "x402_fetch": lambda: {"x402_fetch": _paying_fetch(), "max_per_call_usd": "off"}}
    for pays, opts in ways.items():
        for fault in ("before", "no-headers", "headers", "mid"):
            for times in (1, 3):
                svc.charges.clear()
                svc.kept.clear()
                call = build(base_url=svc.url, **opts())
                svc.faults[:] = [fault] * times
                one, err = call("paid-tool", {"q": 1})
                svc.faults.clear()
                two, err2 = (one, None) if err is None else call("paid-tool", {"q": 1})
                three, _ = call("paid-tool", {"q": 1})
                said = "" if err is None else text_of(err)
                honest = err is None or (get(err, "paid") == "unknown" and "Nothing was paid" not in said and re.search(r"same call .*\d{4}-\d\d-\d\dT", said))
                ok(honest and two and two["run"] == 1 and three and three["run"] == 2 and len(svc.charges) == 2,
                   f"{pays}, {fault} x{times}: {f'{said[-150:]!r}, then ' if said else ''}answer {two and two['run'] or err2}; the next call buys its own ({len(svc.charges)} charged)")
    # Three identical calls at once, every answer lost: each repeat brings one.
    for pays in ("credits", "x402_client"):
        svc.charges.clear()
        svc.kept.clear()
        call = build(base_url=svc.url, **ways[pays]())
        call("nulls", {})  # the catalog is read before the calls run side by side
        svc.charges.clear()
        svc.faults[:] = ["no-headers"] * 6
        with ThreadPoolExecutor(3) as pool:
            lost = list(pool.map(lambda _: call("paid-tool", {"q": 1})[1], range(3)))
        svc.faults.clear()
        back = [(call("paid-tool", {"q": 1})[0] or {}).get("run") for _ in range(4)]
        ok(all(lost) and sorted(back[:3], key=str) == [1, 2, 3] and back[3] == 4 and len(svc.charges) == 4, f"{pays}: three lost at once are each answered by a repeat, then a new one ({back}, {len(svc.charges)} charged)")
    # An answer that is not kept: one charge, told so, and never bought again.
    svc.dropped = True
    for pays in ("credits", "x402_client"):
        for fault, times in (("mid", 1), ("no-headers", 2)):
            svc.charges.clear()
            svc.kept.clear()
            capped = pays == "credits"  # the stand-in signer has no hooks for a cap
            opts = {**ways[pays](), **({"max_per_call_usd": 1, "daily_limit_usd": 0.003} if capped else {})}
            call = build(base_url=svc.url, **opts)
            svc.faults[:] = [fault] * times
            _, err = call("paid-tool", {"q": 1})
            svc.faults.clear()
            first = get(err, "paid")
            if first == "unknown":
                _, err = call("paid-tool", {"q": 1})
            charged = len(svc.charges)
            _, more = call("paid-tool", {"q": 2})
            ok(get(err, "paid") is True and "new charge" in text_of(err) and charged == 1 and first == (True if times == 1 else "unknown") and (not capped or (more is not None and (more.code if throws else more.get("agent402Code")) == "SPENDING_LIMIT")),
               f"{pays}, an answer not kept, {fault} x{times}: {text_of(err)[:110]!r}, {charged} charged{', and it counts against the day' if capped else ''}")
    svc.server.shutdown()


def run(ok, mod, build, package_dir, throws):
    """`build(**options)` returns call(slug, params) -> (answer, None) or (None,
    failure): the raised error where the package throws, else its info dict
    with the feedback under "feedback"."""
    svc = Service()
    had = {k: os.environ.pop(k) for k in list(os.environ) if k.startswith("AGENT402_") and k != "AGENT402_BASE_URL"}
    code_of = lambda e: e.code if throws else e.get("agent402Code")  # noqa: E731
    text_of = lambda e: str(e) if throws else e["feedback"]  # noqa: E731
    get = lambda e, k: getattr(e, k, None) if throws else e.get(k)  # noqa: E731
    try:
        other = {"agent402_structured_tools": "virtuals-game-py/agent402_worker_functions", "agent402_worker_functions": "langchain-py/agent402_structured_tools"}[mod.__name__]
        ok((ROOT / "adapters" / other / "_shared.py").read_bytes() == Path(mod.__file__).with_name("_shared.py").read_bytes(), "_shared.py is the same file in both Python packages")

        call = build(base_url=svc.url, credits_key=KEY)
        wrong = [s for s, want in ANSWERS.items() if call(s, {}) != (want, None)]
        ok(not wrong, f"an answer with nulls, a list, a bare null and one of {len(json.dumps(ANSWERS['big'])) / 1e6:.1f} MB each arrive as sent ({wrong or 'all'})")
        png, csv = call("png", {})[0], call("csv", {})[0]
        ok(png["contentType"] == "image/png" and base64.b64decode(png["data"]) == PNG and csv == {"contentType": "text/csv", "text": "a,b\n1,2\n"}, "an image arrives as base64 and text that is not JSON as text")

        svc.paid = svc.polls = 0
        out, err = call("slow", {"q": "one"})
        ok(out == {"slow": "done", "next": None} and svc.paid == 1 and svc.polls == 2, f"a slow tool is asked for as a job, polled, answered and paid once ({out or err}, paid {svc.paid})")
        svc.paid, svc.polls, svc.slow_polls = 0, 0, 2
        late = build(base_url=svc.url, credits_key=KEY, async_timeout_seconds=1.5)
        _, first = late("slow", {"q": "late"})
        again = None
        for _ in range(4):
            again, _e = late("slow", {"q": "late"})
            if again:
                break
        ok(code_of(first) == "ASYNC_JOB_PENDING" and get(first, "paid") == "unknown" and again == {"slow": "done", "next": None} and svc.paid == 1,
           f"a job past the wait is ASYNC_JOB_PENDING, and the same call again collects it without paying twice (paid {svc.paid})")
        svc.slow_polls = 1

        cases = {}
        for label, slug in (("wrong", "wrong"), ("walletonly", "walletonly"), ("badinput", "badinput"), ("unknown", "no-such-tool")):
            cases[label] = call(slug, {})[1]
        cases["none"] = build(base_url=svc.url)("nulls", {})[1]
        cases["dead"] = build(base_url="http://127.0.0.1:9", credits_key=KEY)("nulls", {})[1]
        cases["cap"] = build(base_url=svc.url, credits_key=KEY, max_per_call_usd=0.001)("nulls", {})[1]
        codes = {k: code_of(e) for k, e in cases.items()}
        ok(codes == {"wrong": "PAYMENT_REFUSED", "walletonly": "PAYMENT_REFUSED", "badinput": "BAD_INPUT", "unknown": "UNKNOWN_TOOL", "none": "PAYMENT_SETUP_REQUIRED", "dead": "NETWORK_ERROR", "cap": "SPENDING_LIMIT"},
           f"each failure has the code the JavaScript packages give it ({codes})")
        # The message and the advice beside it name the same search tool.
        told = mod._shared.next_step(cases["unknown"]) if throws else text_of(cases["unknown"])
        ok("agent402_find" in text_of(cases["unknown"]) and "agent402_find" in told and "you were given" not in told, f"an unknown slug points to agent402_find, in the message and in what to do next ({told})")
        ok(mod.PAYMENT_SETUP_REQUIRED == "PAYMENT_SETUP_REQUIRED" and mod.WALLET_REQUIRED == mod.PAYMENT_SETUP_REQUIRED and mod.WalletRequiredError.code == mod.WALLET_REQUIRED
           and mod.WalletRequiredError.legacy_code == "WALLET_REQUIRED" and not hasattr(mod.BadInputError, "legacy_code") and codes["none"] == mod.WALLET_REQUIRED,
           "WALLET_REQUIRED is the constant PAYMENT_SETUP_REQUIRED, and the error keeps the older code as legacy_code")
        none = cases["none"]
        ok(mod.PaymentSetupRequiredError is mod.WalletRequiredError and "PaymentSetupRequiredError" in mod.__all__ and mod.PaymentSetupRequiredError.__name__ == "WalletRequiredError"
           and (not isinstance(none, BaseException) or (isinstance(none, mod.PaymentSetupRequiredError) and type(none).__name__ == "WalletRequiredError")),
           "PaymentSetupRequiredError is the same class as WalletRequiredError, whose name does not change")
        if throws:
            ok(get(cases["none"], "legacy_code") == "WALLET_REQUIRED", "a call with no way to pay carries legacy_code")
        ok(get(cases["wrong"], "reason") == "unknown" and get(cases["wrong"], "status") == 402 and get(cases["wrong"], "paid") is False and not re.search(r"top(ped)? up|add credits|too low", text_of(cases["wrong"]), re.I),
           f"a wrong key says so, with no advice to top up ({text_of(cases['wrong'])})")
        ok(get(cases["walletonly"], "reason") == "third-party-purchase" and re.search("wallet payment, not a credits key", text_of(cases["walletonly"])) and not re.search(r"top(ped)? up", text_of(cases["walletonly"])),
           f"a tool a credits key does not pay for says a wallet pays for it ({text_of(cases['walletonly'])})")
        ok("127.0.0.1:9" in text_of(cases["dead"]) and "Nothing was paid" in text_of(cases["dead"]), f"a dead host is named, and nothing was paid ({text_of(cases['dead'])})")
        if throws:
            import requests
            ok(all(isinstance(e, mod.Agent402Error) for e in cases.values()) and isinstance(cases["dead"], requests.ConnectionError) and isinstance(cases["unknown"], ValueError)
               and all(isinstance(cases[k], RuntimeError) for k in ("wrong", "badinput", "none", "cap")), "every failure is an Agent402Error, and still the built-in class it was before")

        def with_env(env, fn):
            os.environ.update(env)
            try:
                return fn()
            finally:
                for k in env:
                    os.environ.pop(k, None)
        both = {"AGENT402_URL": svc.url + "/", "AGENT402_CREDITS_KEY": f' "Bearer {KEY}"\n'}
        ok(with_env(both, lambda: build()("nulls", {}))[0] == ANSWERS["nulls"], "AGENT402_URL and a pasted AGENT402_CREDITS_KEY (quotes, Bearer) are all a caller has to set")
        key_only = {"AGENT402_CREDITS_KEY": KEY}
        for name in ("AGENT402_BASE_URL", "AGENT402_UPSTREAM"):
            ok(with_env({**key_only, name: svc.url}, lambda: build()("nulls", {}))[0] == ANSWERS["nulls"], f"{name} alone is the address too, never the live service")
        with warnings.catch_warnings(record=True) as said:
            warnings.simplefilter("always")
            ok(with_env({**both, "AGENT402_BASE_URL": "http://127.0.0.1:1"}, lambda: build()("nulls", {}))[0] == ANSWERS["nulls"] and any("using AGENT402_URL" in str(w.message) for w in said),
               "AGENT402_URL is read before its other names, and a second address that differs is named")
        spaced = mod.credits_balance(f"{KEY[:9]} {KEY[9:]}", svc.url)
        ok(spaced["reason"] == "malformed" and "a space or a line break inside it" in spaced["message"] and KEY[9:] not in spaced["message"], f"a space inside a key is named ({spaced['message']})")
        before = svc.paid
        low = with_env({**both, "AGENT402_MAX_PER_CALL": "0.001", "AGENT402_MAX_PER_CALL_USD": "3"}, lambda: build()("nulls", {}))[1]
        day = with_env({**both, "AGENT402_MAX_USD_PER_DAY": "3", "AGENT402_DAILY_LIMIT_USD": "0.001"}, lambda: build()("nulls", {}))[1]
        ok(code_of(low) == code_of(day) == "SPENDING_LIMIT" and svc.paid == before, "a cap set under two names is the lower one, for a call and for a day, and refuses before paying")
        ok(with_env({**both, "AGENT402_MAX_PER_CALL": "0.001"}, lambda: build(max_per_call_usd=1)("nulls", {}))[0] == ANSWERS["nulls"], "an option wins over the setting")

        # An address passed in code: the environment's key stays here, and a warning says what to pass.
        svc.auth = 0
        with warnings.catch_warnings(record=True) as said:
            warnings.simplefilter("always")
            held = [with_env({**key_only, **extra}, lambda: build(base_url=svc.url)("nulls", {})) for extra in ({}, {"AGENT402_URL": "http://127.0.0.1:1"})]
            held_balance = with_env(key_only, lambda: mod.credits_balance(base_url=svc.url))
        words = [str(w.message) for w in said]
        ok(all(e is not None for _, e in held) and svc.auth == 0, f"AGENT402_CREDITS_KEY is never sent to an address passed in code ({svc.auth} sends)")
        ok(any(f"AGENT402_CREDITS_KEY is not sent to {svc.url}" in w and "pass credits_key" in w for w in words) and not any(KEY in w for w in words), f"a warning says to pass the key or set the address ({words[:1]})")
        ok(held_balance["reason"] == "not-set" and "passed in code" in held_balance["message"], f"credits_balance() holds it back too, and says why ({held_balance['message']})")
        ok(with_env(key_only, lambda: build(base_url=svc.url, credits_key=KEY)("nulls", {}))[0] == ANSWERS["nulls"] and with_env(both, lambda: build(base_url=svc.url)("nulls", {}))[0] == ANSWERS["nulls"],
           "a key passed beside the address pays there, and so does the environment's when it names the address too")
        moved = build(base_url=svc.url, credits_key=KEY)("moved", {})[1]
        ok(moved is not None and svc.moved > 0 and svc.strayed == 0, f"a call answered with a redirect to another host takes the key no further ({text_of(moved)[:120]})")

        good, bad, none = mod.credits_balance(f"'{KEY}'", svc.url), mod.credits_balance(WRONG, svc.url), mod.credits_balance(base_url=svc.url)
        ok(good["valid"] is True and good["balanceUsd"] == 4.5 and bad["valid"] is False and bad["reason"] == "unknown" and none["reason"] == "not-set" and mod.credits_balance("nope", svc.url)["reason"] == "malformed",
           f"credits_balance() says whether a key works and what is left ({good['message']} | {bad['message']})")

        readme = (package_dir / "README.md").read_text()
        ok("credits_balance" in readme and "async_timeout_seconds" in readme, "the README documents the balance call and the wait for slow tools")
    finally:
        os.environ.update(had)
    return svc

// scripts/test-request-header-drop.js
// A header taken off an incoming request leaves req.headers,
// req.headersDistinct and req.rawHeaders, and a later read of
// req.headersDistinct still works. Node builds that view lazily from
// rawHeaders and the header count it cached at parse time: shortening
// rawHeaders first made the next reader throw, and every request carrying
// X-Agent402-Upstream-Key or X-Agent402-Own-Buy answered 500 in production
// (the link-identity intake reads headersDistinct after both).
// Offline: a loopback HTTP server, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { dropRequestHeader } from "../src/request-header-drop.js";
import { takeUpstreamKey } from "../src/upstream-key.js";
import { takeAwsOwnBuyHeader } from "../src/aws-marketplace-gate.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

function roundTrip(headers, onReq) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let out;
      try { out = onReq(req); } catch (e) { out = { threw: e }; }
      res.end("ok");
      srv.close();
      resolve(out);
    });
    srv.listen(0, "127.0.0.1", () => {
      const r = http.request({ host: "127.0.0.1", port: srv.address().port, path: "/", headers }, (res) => res.resume());
      r.on("error", reject);
      r.end();
    });
  });
}

// The failure itself, reproduced on a real request: splicing rawHeaders before
// headersDistinct is built makes that read throw.
{
  const out = await roundTrip({ "x-a": "1", "x-agent402-own-buy": "k", "x-b": "2" }, (req) => {
    for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) if (String(req.rawHeaders[i]).toLowerCase() === "x-agent402-own-buy") req.rawHeaders.splice(i, 2);
    try { void req.headersDistinct; return { threw: null }; } catch (e) { return { threw: e }; }
  });
  ok(out.threw instanceof TypeError, `control: a bare splice breaks a later headersDistinct read (${out.threw?.message || "no throw"})`);
}

for (const name of ["x-agent402-own-buy", "x-agent402-upstream-key", "authorization"]) {
  const out = await roundTrip({ "x-a": "1", [name]: "secret-value-123", "x-b": "2" }, (req) => {
    dropRequestHeader(req, name);
    const d = req.headersDistinct;
    return { inHeaders: name in req.headers, inDistinct: name in d, inRaw: req.rawHeaders.some((h) => String(h).toLowerCase() === name), others: d["x-a"]?.[0] === "1" && d["x-b"]?.[0] === "2" && req.headers["x-a"] === "1", rawHasValue: req.rawHeaders.includes("secret-value-123") };
  });
  ok(!out.threw && !out.inHeaders && !out.inDistinct && !out.inRaw && !out.rawHasValue && out.others, `${name}: dropped from headers, headersDistinct and rawHeaders; a later headersDistinct read works and keeps the rest`);
}

// The real intakes, in the order the server mounts them, then the reader
// that threw in production (headersDistinct).
{
  const out = await roundTrip({ "x-agent402-upstream-key": "sk-test-not-real", "x-agent402-own-buy": "k".repeat(40), "x-c": "3" }, (req) => {
    takeUpstreamKey(req);
    takeAwsOwnBuyHeader(req);
    const d = req.headersDistinct;
    return { gone: !("x-agent402-upstream-key" in d) && !("x-agent402-own-buy" in d) && !("x-agent402-upstream-key" in req.headers) && !("x-agent402-own-buy" in req.headers), kept: d["x-c"]?.[0] === "3" };
  });
  ok(!out.threw && out.gone && out.kept, `both intakes then a headersDistinct read: no throw, both headers gone, others kept${out.threw ? ` (${out.threw.message})` : ""}`);
}

// No src/ code shortens rawHeaders by hand any more: one helper does it.
{
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".js") ? [join(d, e.name)] : []));
  const bad = walk("src").filter((f) => !f.endsWith("request-header-drop.js") && /rawHeaders\.splice\(/.test(readFileSync(f, "utf8")));
  ok(bad.length === 0, `no src file splices rawHeaders outside src/request-header-drop.js${bad.length ? `: ${bad.join(", ")}` : ""}`);
}

console.log(`\ntest-request-header-drop: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

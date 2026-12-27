// Per-route timing + in-flight list + the [loop-stats] minute line, offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pushAll } from "./lib/spread-safe.js";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import http from "node:http";
import express from "express";
import { recordTiming, routeTimings, installRequestTimingFetch, requestTimingMiddleware, oldestInFlight, inFlightCount, requestsDuring, __resetTimingForTest, callerKeyOf, currentCallerKey, responseCounts, markWarming, noteListening, warmingExempt } from "../src/request-timing.js";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };

// --- percentiles and the key cap
__resetTimingForTest();
for (let i = 1; i <= 100; i++) recordTiming("GET /api/x", i, i / 2);
const row = routeTimings().find((r) => r.route === "GET /api/x");
ok(row.count === 100 && row.totalMs.p50 === 51 && row.totalMs.p99 === 100, `total percentiles (${JSON.stringify(row.totalMs)})`);
ok(row.computeMs.p50 === 25.5 && row.upstreamMs.p95 === 48, `compute = total - upstream (${JSON.stringify(row.computeMs)})`);
for (let i = 0; i < 400; i++) recordTiming(`GET /k${i}`, 1, 0);
ok(routeTimings({ top: 1000 }).length <= 301 && routeTimings({ top: 1000 }).some((r) => r.route === "(other)"), "route keys are capped; the overflow folds into (other)");
recordTiming("POST /api/paid-route", 5, 0, true);
ok(routeTimings({ top: 1000 }).some((r) => r.route === "POST /api/paid-route"), "a reserved (catalog) route keeps its own ring even when the free slots are full");
__resetTimingForTest();

// --- the caller key: a keyed hash of req.ip, read only inside a request
{
  const a = callerKeyOf({ ip: "203.0.113.5" }), b = callerKeyOf({ ip: "203.0.113.6" });
  // This process holds none of the shared secrets, so its keys carry its mark.
  ok(/^[0-9a-f]{12}@[0-9a-f]{8}$/.test(a) && a === callerKeyOf({ ip: "203.0.113.5" }) && a !== b && a.slice(12) === b.slice(12), `one address, one key; two addresses, two keys, one process mark (${a}, ${b})`);
  const { createHash } = await import("node:crypto");
  // A hex key may hold any digit run, so the check is for the address itself.
  ok(!a.includes("203.0.113") && createHash("sha256").update("203.0.113.5").digest("hex").slice(0, 12) !== a, "the key is not the address and not its plain hash");
  ok(callerKeyOf({}) === null && currentCallerKey() === null, "no address, no key; outside a request, null");
  // Two processes (two replicas) with the service's shared secret give one
  // caller one key, so a count merged across replicas counts callers; a
  // different secret gives a different key.
  const { execFileSync } = await import("node:child_process");
  const { childJson } = await import("./lib/child-json.js");
  const keyIn = (env) => childJson(execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { callerKeyOf } from ${JSON.stringify(new URL("../src/request-timing.js", import.meta.url).href)}; console.log(JSON.stringify({ k: callerKeyOf({ ip: "203.0.113.5" }) }));`],
    { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, encoding: "utf8" })).k;
  const SHARED = { POW_SECRET: "test-shared-secret-".padEnd(40, "s") };
  const k1 = keyIn(SHARED), k2 = keyIn(SHARED);
  ok(/^[0-9a-f]{12}$/.test(k1) && k1 === k2, `two processes with the shared secret give one caller the same key (${k1}, ${k2})`);
  ok(keyIn({ POW_SECRET: "another-secret-".padEnd(40, "o") }) !== k1, "a different secret gives a different key");
  ok(keyIn({ HANGUP_FORGIVE_SALT: SHARED.POW_SECRET }) === k1 && keyIn({ MPP_SECRET_KEY: SHARED.POW_SECRET }) === k1, "the secret is read in the hangup digest's order (any one of them keys it)");
  // With no shared secret each process keys the caller its own way and says
  // so, and a merged count reads the one caller as one.
  {
    const { distinctCallers } = await import("../src/unanswered-rule.js");
    const p1 = keyIn({}), p2 = keyIn({});
    ok(p1 !== p2 && /^[0-9a-f]{12}@[0-9a-f]{8}$/.test(p1) && p1.split("@")[1] !== p2.split("@")[1], `with no shared secret a key carries its process's mark (${p1}, ${p2})`);
    ok(distinctCallers([p1, p2]) === 1, `one caller keyed by two processes counts once (${distinctCallers([p1, p2])})`);
    ok(distinctCallers([p1, p1.replace(/^./, (c) => (c === "0" ? "1" : "0")), p2]) === 2, "two callers on one process and one on another count as two, the larger process");
    ok(distinctCallers([k1, "background", k1]) === 2 && distinctCallers([k1, p1, p2]) === 2, "(control) shared-secret keys count as themselves");
  }
  // The key is hashed only when a rule reads it, and once: the middleware
  // itself never reads the address.
  {
    let ipReads = 0;
    const req = { get ip() { ipReads++; return "203.0.113.9"; }, socket: {} };
    const mw = requestTimingMiddleware(() => "GET /lazy");
    let before = -1, k1 = null, k2 = null;
    await new Promise((done) => mw(req, { on() {}, once() {}, headersSent: false }, () => {
      before = ipReads;
      k1 = currentCallerKey(); k2 = currentCallerKey();
      done();
    }));
    ok(before === 0 && ipReads === 1 && k1 === k2 && k1 === callerKeyOf({ ip: "203.0.113.9" }), `the caller key is read lazily and hashed once (reads before ${before}, after ${ipReads})`);
  }
  let seen;
  const ends = [];
  requestTimingMiddleware(() => "k")({ ip: "198.51.100.1" }, { on(ev, fn) { ends.push(fn); }, headersSent: true, statusCode: 200, writableFinished: true }, () => { seen = currentCallerKey(); });
  for (const fn of ends) fn();
  __resetTimingForTest();
  ok(seen === callerKeyOf({ ip: "198.51.100.1" }), "inside a request the scope carries the caller's key");
}

// --- end to end through express: upstream wait charged to the right request
installRequestTimingFetch();
const upstream = http.createServer((req, res) => setTimeout(() => res.end("{}"), 120)).listen(0, "127.0.0.1");
await new Promise((r) => upstream.once("listening", r));
const up = `http://127.0.0.1:${upstream.address().port}/`;
const app = express();
app.use(requestTimingMiddleware((req) => `${req.method} ${req.path}`));
app.get("/slow-upstream", async (_q, res) => { await fetch(up); res.json({ ok: true }); });
app.get("/busy", (_q, res) => { const t = Date.now() + 60; while (Date.now() < t); res.json({ ok: true }); });
app.get("/hang", (_q, res) => { setTimeout(() => res.json({ ok: true }), 300); });
const srv = app.listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r));
const base = `http://127.0.0.1:${srv.address().port}`;
await fetch(`${base}/slow-upstream`); await fetch(`${base}/busy`);
const hang = fetch(`${base}/hang`);
await new Promise((r) => setTimeout(r, 50));
ok(inFlightCount() === 1 && /^GET \/hang \d+ms$/.test(oldestInFlight(3)[0]), `an unfinished request is listed in flight (${oldestInFlight(3)})`);
await hang;
const t = Object.fromEntries(routeTimings().map((r) => [r.route, r]));
ok(t["GET /slow-upstream"].upstreamMs.p50 >= 100 && t["GET /slow-upstream"].computeMs.p50 < 60, `outbound wait counts as upstream, not compute (${JSON.stringify(t["GET /slow-upstream"])})`);
ok(t["GET /busy"].computeMs.p50 >= 55 && t["GET /busy"].upstreamMs.p50 === 0, "synchronous work counts as compute");
ok(inFlightCount() === 0, "finished requests leave the in-flight list");
srv.close(); upstream.close();

// --- loop-lag names the in-flight requests and the minute line carries percentiles
const { startLoopLagMonitor, setStallContext, loopLagStatus } = await import("../src/loop-lag.js");
const lines = [];
setStallContext(() => ["POST /api/x 900ms"]);
const stop = startLoopLagMonitor({ tickMs: 20, warnMs: 100, log: (l) => lines.push(l), statsLog: (l) => lines.push(l) });
await new Promise((r) => setTimeout(r, 40));
const until = Date.now() + 200; while (Date.now() < until);
await new Promise((r) => setTimeout(r, 60));
stop();
ok(lines.some((l) => /\[loop-lag\] event loop blocked \d+ms .* in-flight: POST \/api\/x 900ms/.test(l)), `a stall line names the in-flight requests (${lines.find((l) => l.includes("loop-lag"))})`);
ok(loopLagStatus().stalls >= 1, "the stall is counted");

// A handler that blocks the loop and answers at the end of the block has left
// the in-flight list before the lag timer fires: the stall still names it.
const app2 = express();
app2.use(requestTimingMiddleware((req) => `${req.method} ${req.path}`));
app2.get("/hog", (_q, res) => { const u = Date.now() + 250; while (Date.now() < u); res.json({ ok: true }); });
const srv2 = app2.listen(0, "127.0.0.1"); await new Promise((r) => srv2.once("listening", r));
const lines2 = [];
setStallContext(({ fromMs } = {}) => requestsDuring(fromMs, 3));
const stop3 = startLoopLagMonitor({ tickMs: 20, warnMs: 100, log: (l) => lines2.push(l), statsLog: () => {} });
await new Promise((r) => setTimeout(r, 40));
await fetch(`http://127.0.0.1:${srv2.address().port}/hog`);
await new Promise((r) => setTimeout(r, 60));
stop3(); srv2.close();
ok(lines2.some((l) => /\[loop-lag\] event loop blocked \d+ms .* in-flight: GET \/hog \d+ms done/.test(l)), `a request that finished inside the stall is named (${lines2.find((l) => l.includes("loop-lag"))})`);
const statLines = [];
const stop2 = startLoopLagMonitor({ tickMs: 20, statsMs: 100, log: () => {}, statsLog: (l) => statLines.push(l) });
await new Promise((r) => setTimeout(r, 260));
stop2();
ok(statLines.some((l) => /^\[loop-stats\] p50=\d+ms p99=\d+ms max=\d+ms blocks>=\d+ms=\d+ blocked=\d+ms gc=\d+ms major=\d+ms heap=\d+MB rss=\d+MB$/.test(l)), `the minute line carries loop percentiles, block count, GC time and memory (${statLines[0]})`);
ok(loopLagStatus().lastMinute && typeof loopLagStatus().lastMinute.p99 === "number", "the last minute's numbers are on loopLagStatus for the operator read");

// --- a readiness 503 (a store still warming) is counted apart from 5xx; a real 5xx is not
{
  const wapp = express();
  wapp.use(requestTimingMiddleware((req) => `${req.method} ${req.path}`, (req) => req.headers["x-paid"] === "1"));
  wapp.get("/warming", (_q, res) => markWarming(res).status(503).set("Retry-After", "5").json({ error: "still loading; retry" }));
  wapp.get("/boom", () => { throw new Error("handler failed"); });
  wapp.get("/plain503", (_q, res) => res.status(503).json({ error: "down" }));
  wapp.get("/marked500", (_q, res) => markWarming(res).status(500).json({ error: "broke while warming" }));
  wapp.use((_e, _q, res, _n) => res.status(500).json({ error: "internal" }));
  const ws = wapp.listen(0, "127.0.0.1"); await new Promise((r) => ws.once("listening", r));
  const wb = `http://127.0.0.1:${ws.address().port}`;
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const at0 = responseCounts(60);
  const w1 = await fetch(`${wb}/warming`, { headers: { "x-paid": "1" } }); await w1.text(); await fetch(`${wb}/warming`).then((r) => r.text()); await settle();
  const at1 = responseCounts(60);
  ok(w1.status === 503 && w1.headers.get("retry-after") === "5" && at1.warming - at0.warming === 2 && at1.s5xx === at0.s5xx && at1.paid5xx === at0.paid5xx && at1.total - at0.total === 2 && at1.paid - at0.paid === 1, `a warming 503 raises neither 5xx figure and is counted under warming (${JSON.stringify([at0, at1])})`);
  await fetch(`${wb}/boom`, { headers: { "x-paid": "1" } }).then((r) => r.text()); await settle();
  const at2 = responseCounts(60);
  ok(at2.s5xx - at1.s5xx === 1 && at2.paid5xx - at1.paid5xx === 1 && at2.warming === at1.warming, `a thrown handler 500 still raises s5xx and paid5xx (${JSON.stringify(at2)})`);
  await fetch(`${wb}/plain503`).then((r) => r.text()); await fetch(`${wb}/marked500`).then((r) => r.text()); await settle();
  const at3 = responseCounts(60);
  ok(at3.s5xx - at2.s5xx === 2 && at3.warming === at2.warming, "an unmarked 503, and a 500 even when marked, still count as 5xx");
  // Past the warm-up grace (default 10 minutes after listen) a store that never
  // warmed still counts under warming AND as 5xx, so serving health pages.
  noteListening(Date.now() - 11 * 60_000);
  ok(!warmingExempt(), "eleven minutes after listen the warm-up exemption has ended");
  await fetch(`${wb}/warming`, { headers: { "x-paid": "1" } }).then((r) => r.text()); await settle();
  const at4 = responseCounts(60);
  ok(at4.warming - at3.warming === 1 && at4.s5xx - at3.s5xx === 1 && at4.paid5xx - at3.paid5xx === 1, `past the grace a warming 503 is counted under warming and as 5xx (${JSON.stringify(at4)})`);
  noteListening(Date.now());
  ok(warmingExempt(), "a fresh listen starts the exemption again");
  ws.close();
}

// --- every readiness 503 in the tree is marked (the class, not one route) ---
{
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const READY = /still loading|not computed yet|indexing: true|warming/i;
  // The mark must be code on the same response: on the 503's own line, or in
  // the statements just around it (a flag set on the thrown error, the helper
  // that marks before it answers). A comment never counts.
  const MARKED = /markWarming\(|warming: (?:true|failedAt === null)|\.warming = true|e\?\.warming === true\) markWarming/;
  const code = (l) => l.replace(/\/\/.*$/, "").replace(/^\s*\*.*$/, "").replace(/\/\*.*?\*\//g, "");
  const unmarkedIn = (text, name = "snippet") => {
    const lines = text.split("\n");
    const out = [];
    let sites = 0;
    lines.forEach((l, i) => {
      const c = code(l);
      if (!/status\(503\)|statusCode = 503|, 503\)/.test(c)) return;
      if (!READY.test(lines.slice(Math.max(0, i - 2), i + 4).join("\n"))) return;
      sites++;
      if (!MARKED.test(lines.slice(Math.max(0, i - 2), i + 3).map(code).join("\n"))) out.push(`${name}:${i + 1}`);
    });
    return { sites, out };
  };
  {
    const commented = unmarkedIn("// markWarming(res) is called below\nreturn res.status(503).json({ error: \"still loading\" });");
    const marked = unmarkedIn("return markWarming(res).status(503).json({ error: \"still loading\" });");
    ok(commented.sites === 1 && commented.out.length === 1 && marked.out.length === 0, "the guard is not satisfied by a comment naming the mark; code on the response is");
  }
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const f = join(d, e.name); if (e.isDirectory()) { if (e.name !== "generated") walk(f); } else if (e.name.endsWith(".js") && e.name !== "changelog.js" && e.name !== "pages.js") files.push(f); } };
  walk(root);
  let sites = 0;
  const unmarked = [];
  for (const f of files) { const r = unmarkedIn(readFileSync(f, "utf8"), f.slice(root.length)); sites += r.sites; pushAll(unmarked, r.out); }
  ok(sites >= 6 && unmarked.length === 0, `every 503 that says a store is still loading is marked warming in code (${sites} sites${unmarked.length ? `; unmarked: ${unmarked.join(", ")}` : ""})`);
}

console.log(`test-request-timing: ${n} passed`);
process.exit(0);

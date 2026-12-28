// CI load gate: 30 buyers at once, and the event loop stays answerable.
//
// scripts/test-perf-budget.js floods uncached search from many addresses and
// watches one paid probe. This is the other shape of load: thirty buyers each
// running a realistic session (discover, then call a handful of cheap tools, a
// proof-of-work leg and one slower CPU-bound tool, over and over) for
// LOAD_MS, against a FREE_MODE server on a free port, while a separate probe
// reads /health every PROBE_EVERY_MS as the event-loop responsiveness signal.
//
// Buyers are told apart by address: each sends x-forwarded-for 198.51.100.<n>,
// which Express turns into req.ip because the server trusts exactly one proxy
// hop (TRUST_PROXY_HOPS=1 on this boot; the default is 0, src/trust-proxy.js). Every per-client gate the
// discovery path has (the 30-a-minute uncached-search limiter, the per-client
// CPU share) keys on that address, so a single loopback address would trip
// them for all thirty buyers at once and measure the limiter, not the server.
// A loopback address is also exempt from every discovery gate
// (isLoopbackIp in serveCachedDiscovery), which would hide the shedding this
// test counts.
//
// Fails when a tool route answers anything but 200, when discovery sheds more
// than a small share of its calls, when /health probes find the event loop held
// for more of the run than the mix accounts for or held for several slow
// handlers at a time (both read in the slow tool's idle cost from the same
// run, and confirmed by a second load window before failing), or when any
// request hits the hard timeout.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";

// ---- thresholds -----------------------------------------------------------
// 30 buyers: the concurrency the service is asked to hold without a replica.
const BUYERS = Number(process.env.LOAD_BUYERS || 30);
// 45 s of load: long enough for the per-second discovery budget and the
// 500 ms lag ticks (src/loop-lag.js) to settle into a steady state.
const LOAD_MS = Number(process.env.LOAD_MS || 45_000);
// /health every 250 ms: twice per loop-lag tick, so a held loop shows up in
// the probe before the server's own lag gate reacts.
const PROBE_EVERY_MS = 250;
// 5 s of idle probing before the load: a same-run reading of the probe's own
// overhead, reported beside the load numbers. It is not the unit the bounds
// are read in: twenty probes of a couple of milliseconds on a fresh process
// make a p95 that moves by whole multiples between runs.
const IDLE_MS = 5_000;
// The unit every /health bound is read in is the slow tool's idle cost,
// measured in this run (median of SLOW_IDLE_CALLS serial calls after
// SLOW_WARM_CALLS warm-ups): it scales with the runner's core the way the
// handlers holding the loop do.
const SLOW_WARM_CALLS = 3;
const SLOW_IDLE_CALLS = 12;
// Held probe: one that waited more than this fraction of a slow handler. A
// probe that finds the loop free answers in the probe's own overhead, well
// under it on any runner; one that lands behind a synchronous handler waits
// out the rest of that handler.
const HELD_FRACTION_OF_SLOW = 0.25;
// Busy share: the fraction of probes that were held. Probes are sent on a
// fixed clock, independent of the buyers, so this samples the share of time
// the loop is held by long synchronous work. The mix holds it by design for
// about SLOW_TOOL_THREAD_SHARE (the slow tool's pacing below); the cheap tools,
// discovery and proof-of-work leg answer under the held threshold. A share
// above SLOW_TOOL_THREAD_SHARE + this slack means synchronous work the mix does
// not account for: a busy loop on a hot route or in a middleware. The share
// is a count, not a magnitude, so a runner hiccup that makes a few waits long
// moves it by those few probes only.
const BUSY_SHARE_SLACK = 0.12;
// Tail: the load window is cut into this many equal windows by send time, and
// the median window p95 may be at most this many slow handlers. An event loop
// held for hundreds of ms at a time fails it in every window; a burst of
// runner noise lands in one window and the median ignores it.
const TAIL_WINDOWS = 3;
const TAIL_SLOW_HANDLERS = 4;
// The unit above is taken on the quiet server before the load, and a host
// that is busier during the load than it was then stretches every /health
// wait with no change in this server (the median window p95 read 101 and
// 117 ms against 98 ms beside other suites, 36 ms alone). So the unit is
// taken again the moment a load window ends, the same serial calls to the
// same slow tool on the same server, now with no buyers: what a slow handler
// costs on this host at that moment. A window's host factor is that reading
// over the one before the load, never under 1, and its held threshold and
// tail bound are multiplied by it. A loop held by a route the mix calls
// does not move the slow tool's own serial cost, so a hold of several slow
// handlers still fails. The factor is capped at HOST_FACTOR_MAX: a host
// slowed past three times fails the run rather than excusing any hold.
const HOST_FACTOR_MAX = 3;
// Confirmation: when a /health check fails, the load runs once more and the
// check fails only when it fails again. A regression in the server holds the
// loop in both runs; a noisy neighbor on a shared runner rarely lands in both.
// Discovery sheds (503 + Retry-After) are admission control, not errors, but
// at most this share of discovery calls. The gates: DISCOVERY_MAX_INFLIGHT (4
// uncached computes at once) and the 800 ms/s shared CPU budget (src/load-shed.js,
// src/server.js serveCachedDiscovery). Thirty buyers pacing one search every
// DISCOVERY_MIN_GAP_MS send about 15 searches a second at 5-15 ms of CPU each,
// so the steady-state in-flight count is well under 4 and the budget is under
// a quarter spent. A shed therefore means the loop was held long enough for
// more than four searches to queue behind the hold; a saturated loop sheds
// most of a second's arrivals at once (far above 5%), while a few GC pauses
// on a slow runner stay under it.
const SHED_MAX_FRACTION = 0.05;
// The shed share is read like the loop-held checks below: the lag gate admits
// on wall time, so a host busy with other work sheds more with no change in
// this server. The allowance is the floor above times the run's own slowdown,
// the slow tool's idle cost against the laptop reading (SHED_REF_SLOW_MS, the
// ~25 ms the input comment cites), capped at SHED_SCALE_MAX so a saturated
// loop (most of a second's arrivals) still fails; the idle /health p95 is not
// used, since a few probes of a couple of ms move it by whole multiples. A
// share over the allowance runs one more load window and fails only when that
// window is over it too. Sheds on the mix's one unprotected free route (the
// proof-of-work challenge) count here; a shed on a priced route still fails.
const SHED_REF_SLOW_MS = 25;
const SHED_SCALE_MAX = 3;
const SHED_KEYS = ["GET /api/find", "GET /api/route", "GET /api/pow/challenge"];
// One uncached search per buyer per 2 s: under the 30-a-minute per-client
// limiter (23 searches in 45 s), the way an agent that discovers, then calls,
// actually behaves. A 429 here is a pacing bug in this test, and fails it.
const DISCOVERY_MIN_GAP_MS = 2_000;
// Think time between a buyer's calls, 300-700 ms jittered per buyer so thirty
// loops never march in step. An agent reads an answer before its next call,
// and half a second is faster than a model turn; at this pace the thirty
// buyers send about 60 calls a second, one in eight of them to the slower tool.
const THINK_MS = 500;
// Hard per-request timeout: a buyer that waits this long has been failed.
const HARD_TIMEOUT_MS = 10_000;
// The slow tool's input: two strings of this length to /api/levenshtein (an
// O(n*m) synchronous compute, about 25 ms locally; the kit caps far above).
const SLOW_INPUT_CHARS = 2_000;
// The slow tool takes at most this share of the server thread, whatever the
// runner: each buyer calls it no more often than BUYERS x its idle cost /
// this share, so a slower core sends proportionally fewer of them. Without
// it the mix itself saturates a slow runner (thirty buyers at a 50 ms compute
// are most of a core) and the /health bound measures the machine, not the
// loop. One CPU-bound tool hammered by every buyer is a capacity question for
// replicas, not a responsiveness one.
const SLOW_TOOL_THREAD_SHARE = 0.25;

// ---- the server ----------------------------------------------------------
// Keys the server could spend are stripped from the child's environment:
// this test touches no upstream, and the CI lane's job-level keys must never
// reach a server a load test drives.
const SPEND_KEYS = ["BRAVE_API_KEY", "FRED_API_KEY", "FRED_API_KEY_V2", "COINGECKO_API_KEY", "OPENROUTER_API_KEY", "TYPESAFE_API_KEY", "EXA_API_KEY", "OPENAI_API_KEY", "X_BEARER_TOKEN", "STRIPE_SECRET_KEY", "MPP_SECRET_KEY", "TEMPO_API_KEY", "REDIS_URL", "STATE_DATABASE_URL"];
const childEnv = { ...process.env, TRUST_PROXY_HOPS: "1" }; // buyers are told apart by X-Forwarded-For behind one proxy hop
for (const k of Object.keys(childEnv)) if (SPEND_KEYS.includes(k) || /_API_KEY$/.test(k)) delete childEnv[k];
const TOKEN = "load-concurrency-operator-token-0123456789";
const dir = mkdtempSync(join(tmpdir(), "a402-load-"));
// Port 0: the kernel picks the port as the server binds it, and the test reads
// it back from the listening line (no port is reserved ahead of the boot). The
// child is spawned here, not through scripts/lib/boot-server.js, so its log
// stays capped below for the length of the load.
Object.assign(childEnv, {
  FREE_MODE: "true", PORT: "0",
  X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0",
  AGENT402_OPERATOR_TOKEN: TOKEN,
  POW_DB_PATH: join(dir, "pow.db"),
  // The lag gate's boot warm-up (60 s, longer than this run) is off so the
  // gate is live the way it is in a long-running container.
  SHED_LAG_WARMUP_MS: "0",
  // Lazy package warming blocks the loop for seconds and fires 30 s after
  // boot by default, inside the load window; none of the mix's tools uses a
  // lazy package, so it is left off rather than waited for.
  LAZY_DEPS_WARM: "off",
  // The proof-of-work leg solves at the floor difficulty (8 bits, about 256
  // hashes) so the solver's CPU in this process does not compete with the
  // server on the same runner; the challenge path on the server is the same.
  POW_DIFFICULTY: "8",
});
const proc = spawn(process.execPath, ["src/server.js"], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
const onLog = (d) => { serverLog += d; if (serverLog.length > 4_000_000) serverLog = serverLog.slice(-2_000_000); };
proc.stdout.on("data", onLog);
proc.stderr.on("data", onLog);
let port = 0;
let base = "";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))] : null; };
const r0 = (x) => (x == null ? "-" : String(Math.round(x)));

// ---- measurements --------------------------------------------------------
const stats = new Map(); // key -> { lat: [], status: {}, timeouts, errors }
const statFor = (key) => { let s = stats.get(key); if (!s) { s = { lat: [], status: {}, timeouts: 0, errors: 0 }; stats.set(key, s); } return s; };
async function call(key, url, init = {}, ip = null) {
  const s = statFor(key);
  const headers = { ...(init.headers || {}) };
  if (ip) headers["x-forwarded-for"] = ip;
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(HARD_TIMEOUT_MS) });
    const text = await res.text();
    s.lat.push(performance.now() - t0);
    s.status[res.status] = (s.status[res.status] || 0) + 1;
    let json = null;
    try { json = JSON.parse(text); } catch { /* not every answer is JSON (qr, images) */ }
    // A shed is the load gate's own 503 (src/load-shed.js shedResponse), told
    // apart from any other 503 by its body.
    if (res.status === 503 && /^The server is busy/.test(String(json?.error || ""))) s.shed = (s.shed || 0) + 1;
    return { status: res.status, json, headers: res.headers };
  } catch (e) {
    s.lat.push(performance.now() - t0);
    if (e?.name === "TimeoutError") s.timeouts++; else s.errors++;
    return { status: 0, json: null, error: e?.name || String(e) };
  }
}

// /health probe: fixed cadence, never serialized behind its own slow answer,
// so a held loop is recorded as the long waits an outside monitor would see.
// `lat` is in send order, so a run can be cut into time windows.
function probeHealth(ms) {
  const lat = [];
  let bad = 0;
  const pending = [];
  const end = Date.now() + ms;
  return (async () => {
    while (Date.now() < end) {
      const t0 = performance.now();
      const i = lat.length;
      lat.push(null);
      pending.push(fetch(`${base}/health`, { signal: AbortSignal.timeout(HARD_TIMEOUT_MS) })
        .then(async (r) => { await r.arrayBuffer(); lat[i] = performance.now() - t0; if (r.status !== 200) bad++; })
        .catch(() => { lat[i] = performance.now() - t0; bad++; }));
      await sleep(PROBE_EVERY_MS);
    }
    await Promise.all(pending);
    return { lat, bad };
  })();
}

// ---- proof-of-work solver (the published rule: sha256(challenge:nonce)) ----
const leadingZeroBits = (buf) => { let t = 0; for (const b of buf) { if (!b) { t += 8; continue; } t += Math.clz32(b) - 24; break; } return t; };
function solvePow(ch) {
  let nonce = 0;
  while (leadingZeroBits(createHash("sha256").update(`${ch.challenge}:${nonce}`).digest()) < ch.difficulty) nonce++;
  return nonce;
}

// ---- deterministic text for the varied queries and the slow tool ----------
const WORDS = ["convert", "hash", "json", "csv", "weather", "price", "token", "pdf", "image", "dns", "email", "wallet", "stock", "search", "crypto", "qr", "uuid", "markdown", "regex", "color", "date", "geo", "yaml", "jwt"];
function lcg(seed) { let x = seed >>> 0 || 1; return () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x; }; }
function randomText(chars, seed) { const next = lcg(seed); const alpha = "abcdefghijklmnopqrstuvwxyz "; let s = ""; while (s.length < chars) s += alpha[(next() >>> 8) % alpha.length]; return s; }
const SLOW_A = randomText(SLOW_INPUT_CHARS, 3);
const SLOW_B = randomText(SLOW_INPUT_CHARS, 9);

try {
  // ---- boot --------------------------------------------------------------
  let bound = null;
  await waitUntil(() => !!(bound = serverLog.match(/listening on :(\d+)/)) || proc.exitCode !== null, { deadlineMs: 120_000, stepMs: 100 });
  port = Number(bound?.[1] || 0);
  base = `http://127.0.0.1:${port}`;
  let up = false;
  if (port) up = await waitUntil(async () => { try { return (await fetch(`${base}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });
  ok(up, `server booted on :${port}`);
  ok(bound && port > 0, `the server reports the port it bound (${bound?.[1]}), and answers there`);

  // Published examples, read from the server's own /openapi.json the way
  // scripts/test-all.js does (query params' `example`, requestBody example).
  const spec = await (await fetch(`${base}/openapi-full.json`)).json();
  const exampleCall = (method, path) => {
    const op = spec.paths?.[path]?.[method];
    assert.ok(op, `${method.toUpperCase()} ${path} is in /openapi-full.json`);
    if (method === "get") {
      const qs = new URLSearchParams();
      for (const p of op.parameters ?? []) if (p.example !== undefined && p.in === "query") qs.set(p.name, typeof p.example === "string" ? p.example : JSON.stringify(p.example));
      return { key: `GET ${path}`, url: `${base}${path}${[...qs].length ? `?${qs}` : ""}`, init: {} };
    }
    const example = op.requestBody?.content?.["application/json"]?.example;
    assert.ok(example && typeof example === "object", `${path} publishes a request example`);
    return { key: `POST ${path}`, url: `${base}${path}`, init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(example) } };
  };
  const cheap = [exampleCall("get", "/api/uuid"), exampleCall("post", "/api/hash"), exampleCall("post", "/api/unit-convert"), exampleCall("post", "/api/base64")];
  ok(cheap.length === 4, `cheap tools by published example: ${cheap.map((c) => c.key).join(", ")}`);
  const slowInit = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ a: SLOW_A, b: SLOW_B }) };
  // The slow tool's idle cost, serial, on the quiet server: the unit the
  // /health bounds are read in.
  let warm = null;
  for (let i = 0; i < SLOW_WARM_CALLS; i++) await call("slow-warm", `${base}/api/levenshtein`, slowInit);
  stats.delete("slow-warm");
  // The slow tool's serial cost on the server as it is right now (no buyers).
  const slowUnit = async () => {
    for (let i = 0; i < SLOW_IDLE_CALLS; i++) warm = await call("slow-idle", `${base}/api/levenshtein`, slowInit);
    const p50 = pct(stats.get("slow-idle").lat, 0.5);
    stats.delete("slow-idle");
    return p50;
  };
  const slowIdleP50 = await slowUnit();
  ok(warm.status === 200 && typeof warm.json?.distance === "number", `the slow tool answers its ${SLOW_INPUT_CHARS}-char input (distance ${warm.json?.distance}, idle p50 ${r0(slowIdleP50)}ms)`);

  // ---- idle baseline -----------------------------------------------------
  const idle = await probeHealth(IDLE_MS);
  const idleP95 = pct(idle.lat, 0.95);
  ok(idle.bad === 0 && idle.lat.length >= IDLE_MS / PROBE_EVERY_MS - 2, `idle /health: n=${idle.lat.length} p50=${r0(pct(idle.lat, 0.5))}ms p95=${r0(idleP95)}ms`);
  await fetch(`${base}/__operator/perf.json?reset=1`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const logMarkAt = serverLog.length;

  // ---- 30 buyers for LOAD_MS, with the probe beside them -----------------
  const slowGapMs = Math.ceil((BUYERS * slowIdleP50) / SLOW_TOOL_THREAD_SHARE);
  console.log(`# slow tool: one call per buyer every ${slowGapMs} ms (${Math.round(SLOW_TOOL_THREAD_SHARE * 100)}% of the thread at ${r0(slowIdleP50)} ms idle)`);
  let powAccepted = 0, powSolves = 0;
  const buyer = async (id, loadStart, until) => {
    const ip = `198.51.100.${id + 1}`;
    const next = lcg(1000 + id);
    const think = () => sleep(Math.round(THINK_MS * (0.6 + 0.8 * (next() / 0x7fffffff))));
    let nextDiscoveryAt = loadStart + (id * 61) % DISCOVERY_MIN_GAP_MS; // staggered first search
    let useFind = id % 2 === 0;
    let nextSlowAt = loadStart + (id * 97) % slowGapMs; // staggered first slow call
    for (let i = 0; Date.now() < until; i++) {
      if (Date.now() >= nextDiscoveryAt) {
        const q = `${WORDS[(id + i) % WORDS.length]} ${WORDS[(id * 7 + i * 3) % WORDS.length]} ${WORDS[(i * 11) % WORDS.length]} ${id}-${i}`;
        const path = useFind ? "/api/find" : "/api/route";
        await call(`GET ${path}`, `${base}${path}?q=${encodeURIComponent(q)}`, {}, ip);
        useFind = !useFind;
        nextDiscoveryAt = Date.now() + DISCOVERY_MIN_GAP_MS;
        await think();
        if (Date.now() >= until) break;
      }
      for (const c of cheap) { await call(c.key, c.url, c.init, ip); await think(); if (Date.now() >= until) break; }
      if (Date.now() >= until) break;
      // Proof-of-work leg: challenge, solve, redeem. In FREE_MODE the paywall
      // block that verifies a solution is not mounted, so this exercises the
      // challenge issuer and the solver's cost, not the verifier.
      const ch = await call("GET /api/pow/challenge", `${base}/api/pow/challenge?slug=hash`, {}, ip);
      if (ch.json?.challenge) {
        const nonce = solvePow(ch.json); powSolves++;
        const redeemed = await call("POST /api/hash (pow)", `${base}/api/hash`, { method: "POST", headers: { "content-type": "application/json", "x-pow-solution": `${ch.json.token}:${nonce}` }, body: JSON.stringify({ text: `pow ${id}-${i}` }) }, ip);
        if (redeemed.headers?.get("x-pow-accepted") === "true") powAccepted++;
      }
      await think();
      if (Date.now() >= until) break;
      if (Date.now() >= nextSlowAt) {
        await call("POST /api/levenshtein", `${base}/api/levenshtein`, slowInit, ip);
        nextSlowAt = Date.now() + slowGapMs;
        await think();
      }
    }
  };
  // One load window: the buyers for LOAD_MS with the /health probe beside
  // them, then the slow tool's serial cost again as the buyers leave (the
  // window's host factor).
  const runLoad = async () => {
    const start = Date.now();
    const probe = probeHealth(LOAD_MS);
    await Promise.all(Array.from({ length: BUYERS }, (_, id) => buyer(id, start, start + LOAD_MS)));
    const out = await probe;
    const slowAfter = await slowUnit();
    return { ...out, slowAfter, factor: Math.min(HOST_FACTOR_MAX, Math.max(1, slowAfter / slowIdleP50)) };
  };
  // Shed counts per window: calls and sheds on the routes the gate may shed.
  const shedSnap = () => Object.fromEntries(SHED_KEYS.map((k) => { const st = stats.get(k); return [k, { n: st ? st.lat.length : 0, shed: st?.shed || 0 }]; }));
  const shedWindow = (a, b) => { let n = 0, shed = 0; for (const k of SHED_KEYS) { n += b[k].n - a[k].n; shed += b[k].shed - a[k].shed; } return { n, shed, share: shed / Math.max(1, n) }; };
  const shedScale = Math.min(SHED_SCALE_MAX, Math.max(1, slowIdleP50 / SHED_REF_SLOW_MS));
  const SHED_ALLOW = SHED_MAX_FRACTION * shedScale;
  const loadStart = Date.now();
  const shed0 = shedSnap();
  const load = await runLoad();
  const shed1 = shedWindow(shed0, shedSnap());
  const loadP95 = pct(load.lat, 0.95);
  const HELD_MS = HELD_FRACTION_OF_SLOW * slowIdleP50;
  const BUSY_SHARE_MAX = SLOW_TOOL_THREAD_SHARE + BUSY_SHARE_SLACK;
  const TAIL_MAX = TAIL_SLOW_HANDLERS * slowIdleP50;
  // A window's waits are read in its host factor: a probe is held past
  // HELD_MS times the factor, and the tail bound is TAIL_MAX times it.
  const healthVerdict = ({ lat, factor, slowAfter }) => {
    const busy = lat.filter((x) => x > HELD_MS * factor).length / Math.max(1, lat.length);
    const per = Math.ceil(lat.length / TAIL_WINDOWS);
    const winP95 = Array.from({ length: TAIL_WINDOWS }, (_, k) => pct(lat.slice(k * per, (k + 1) * per), 0.95));
    const tail = pct(winP95, 0.5);
    return { busy, winP95, tail, factor, busyOk: busy <= BUSY_SHARE_MAX, tailOk: tail <= TAIL_MAX * factor,
      line: `n=${lat.length} p50=${r0(pct(lat, 0.5))}ms p95=${r0(pct(lat, 0.95))}ms max=${r0(maxOf(lat))}ms busy=${(100 * busy).toFixed(1)}% window p95 ${winP95.map(r0).join("/")}ms; host factor ${factor.toFixed(2)} (slow tool ${r0(slowAfter)}ms as the load ended, ${r0(slowIdleP50)}ms before it)` };
  };
  const perf = await (await fetch(`${base}/__operator/perf.json`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
  const loadLog = serverLog.slice(logMarkAt);
  const stallLines = loadLog.split("\n").filter((l) => l.includes("[loop-lag]"));
  const slowDiscovery = loadLog.split("\n").filter((l) => l.includes("[discovery] slow")).length;

  // ---- table -------------------------------------------------------------
  const keys = [...stats.keys()].sort();
  const w = Math.max(maxOf(keys.map((k) => k.length)), 22);
  console.log(`\n# ${BUYERS} buyers x ${Math.round((Date.now() - loadStart) / 1000)}s; think ${THINK_MS}ms; one search per buyer per ${DISCOVERY_MIN_GAP_MS / 1000}s`);
  console.log(`${"path".padEnd(w)}  ${"n".padStart(6)}  ${"p50".padStart(6)}  ${"p95".padStart(6)}  ${"max".padStart(6)}  statuses`);
  let totalCalls = 0;
  for (const k of keys) {
    const s = stats.get(k); totalCalls += s.lat.length;
    const st = Object.entries(s.status).map(([c, v]) => `${c}:${v}`).join(" ") + (s.timeouts ? ` timeout:${s.timeouts}` : "") + (s.errors ? ` error:${s.errors}` : "");
    console.log(`${k.padEnd(w)}  ${String(s.lat.length).padStart(6)}  ${r0(pct(s.lat, 0.5)).padStart(6)}  ${r0(pct(s.lat, 0.95)).padStart(6)}  ${r0(maxOf(s.lat)).padStart(6)}  ${st}`);
  }
  console.log(`${"GET /health (probe)".padEnd(w)}  ${String(load.lat.length).padStart(6)}  ${r0(pct(load.lat, 0.5)).padStart(6)}  ${r0(loadP95).padStart(6)}  ${r0(maxOf(load.lat)).padStart(6)}  idle p95 ${r0(idleP95)}ms, slow-tool idle p50 ${r0(slowIdleP50)}ms, p95 ${(loadP95 / slowIdleP50).toFixed(1)}x slow`);
  console.log(`# total ${totalCalls} calls (${Math.round(totalCalls / (LOAD_MS / 1000))}/s); pow solves ${powSolves}, accepted headers ${powAccepted}; shed=${JSON.stringify(perf.shed)}; discoveryCpuSpentMs=${perf.discoveryCpuSpentMs}; loop stalls>=1s=${perf.loop?.stalls ?? "?"} worst=${perf.loop?.worstMs ?? "?"}ms; [discovery] slow lines=${slowDiscovery}`);
  for (const l of stallLines.slice(0, 10)) console.log(`# server: ${l.trim()}`);

  // ---- assertions --------------------------------------------------------
  const isDiscovery = (k) => k === "GET /api/find" || k === "GET /api/route";
  // One confirming window serves every check that reads the machine: the
  // /health busy share and tail, and the shed share.
  const verdict = healthVerdict(load);
  console.log(`# /health run 1: ${verdict.line}`);
  console.log(`# shed run 1: ${shed1.shed}/${shed1.n} (${(100 * shed1.share).toFixed(1)}%), allowance ${(100 * SHED_ALLOW).toFixed(1)}% = ${SHED_MAX_FRACTION * 100}% x ${shedScale.toFixed(2)} (slow-tool idle p50 ${r0(slowIdleP50)}ms against ${SHED_REF_SLOW_MS}ms)`);
  let busyOk = verdict.busyOk, tailOk = verdict.tailOk, confirm = null;
  let shedOk = shed1.share <= SHED_ALLOW, shed2 = null;
  if (!busyOk || !tailOk || !shedOk) {
    console.log(`# ${!shedOk ? "the shed share" : "a /health check"} was over its bound; running the load once more to confirm`);
    const before = shedSnap();
    const again = await runLoad();
    shed2 = shedWindow(before, shedSnap());
    confirm = healthVerdict(again);
    console.log(`# /health run 2: ${confirm.line}`);
    console.log(`# shed run 2: ${shed2.shed}/${shed2.n} (${(100 * shed2.share).toFixed(1)}%)`);
    busyOk ||= confirm.busyOk;
    tailOk ||= confirm.tailOk;
    shedOk ||= shed2.share <= SHED_ALLOW;
  }
  const keysNow = [...stats.keys()].sort();
  const toolKeys = keysNow.filter((k) => !isDiscovery(k));
  // A shed on the proof-of-work challenge is admission control, read by the
  // shed check; every other non-200 on a tool route, a shed included, fails.
  const shedOkOn = (k) => SHED_KEYS.includes(k);
  const toolBad = (k, c, v) => (c === "503" && shedOkOn(k) ? v - (stats.get(k).shed || 0) : v);
  const toolNon200 = toolKeys.flatMap((k) => Object.entries(stats.get(k).status).filter(([c]) => c !== "200").map(([c, v]) => [k, c, toolBad(k, c, v)]).filter(([, , v]) => v > 0).map(([k, c, v]) => `${k} ${c}:${v}`));
  const tool5xx = toolKeys.reduce((a, k) => a + Object.entries(stats.get(k).status).filter(([c]) => c >= 500).reduce((b, [c, v]) => b + toolBad(k, c, v), 0), 0);
  ok(tool5xx === 0, `zero 5xx on tool routes, a shed proof-of-work challenge aside (${toolKeys.length} routes)`);
  ok(toolNon200.length === 0, `every tool call answered 200${toolNon200.length ? `: ${toolNon200.join(", ")}` : ""}`);
  let discoveryN = 0;
  const discoveryOther = [];
  for (const k of keysNow.filter(isDiscovery)) {
    for (const [c, v] of Object.entries(stats.get(k).status)) {
      discoveryN += v;
      const other = c === "503" ? v - (stats.get(k).shed || 0) : c !== "200" ? v : 0;
      if (other > 0) discoveryOther.push(`${k} ${c}:${other}`);
    }
  }
  ok(discoveryN >= BUYERS * Math.floor(LOAD_MS / DISCOVERY_MIN_GAP_MS) * 0.5, `discovery was exercised (${discoveryN} uncached searches)`);
  ok(discoveryOther.length === 0, `discovery answered only 200 or a shed 503 (no 429 from the per-client limiter, no 5xx)${discoveryOther.length ? `: ${discoveryOther.join(", ")}` : ""}`);
  const shedCounted = (perf.shed?.discoveryBudget || 0) + (perf.shed?.discoveryInflight || 0) + (perf.shed?.shedLag || 0) + (perf.shed?.shedInflight || 0);
  const shedLine = (w) => `${w.shed}/${w.n} (${(100 * w.share).toFixed(1)}%)`;
  ok(shedOk, `sheds ${shedLine(shed1)}${shed2 ? `; confirm run ${shedLine(shed2)}` : ""} within ${(100 * SHED_ALLOW).toFixed(1)}% (${SHED_MAX_FRACTION * 100}% x ${shedScale.toFixed(2)}; run 1 server counters: budget ${perf.shed?.discoveryBudget || 0}, inflight ${perf.shed?.discoveryInflight || 0}, lag ${perf.shed?.shedLag || 0}, total ${shedCounted})`);
  const timeouts = [...stats.values()].reduce((a, s) => a + s.timeouts, 0);
  const errors = [...stats.values()].reduce((a, s) => a + s.errors, 0);
  ok(timeouts === 0 && errors === 0, `no request hit the ${HARD_TIMEOUT_MS / 1000}s hard timeout or failed to connect (timeouts ${timeouts}, errors ${errors})`);
  ok(load.bad === 0 && load.lat.length >= LOAD_MS / PROBE_EVERY_MS * 0.8, `/health answered 200 on every probe during the load (n=${load.lat.length})`);
  const both = (k, f) => f(verdict[k]) + (confirm ? `; confirm run ${f(confirm[k])}` : "");
  ok(busyOk, `/health busy share under load ${both("busy", (x) => `${(100 * x).toFixed(1)}%`)} <= ${(100 * BUSY_SHARE_MAX).toFixed(0)}% (probes held over ${r0(HELD_MS)}ms = ${HELD_FRACTION_OF_SLOW}x slow-tool idle p50 ${r0(slowIdleP50)}ms, times the host factor ${both("factor", (f) => f.toFixed(2))}; the mix holds the loop about ${SLOW_TOOL_THREAD_SHARE * 100}%)`);
  ok(tailOk, `/health median window p95 under load ${both("tail", (x) => `${r0(x)}ms`)} <= ${r0(TAIL_MAX)}ms times the host factor ${both("factor", (f) => f.toFixed(2))} (${TAIL_SLOW_HANDLERS}x slow-tool idle p50 ${r0(slowIdleP50)}ms; windows ${both("winP95", (w) => w.map(r0).join("/"))})`);
} catch (e) {
  console.error(`\n# server log tail:\n${serverLog.split("\n").slice(-60).join("\n")}`);
  throw e;
} finally {
  proc.kill("SIGKILL");
}
console.log(`test-load-concurrency: ${n} passed`);

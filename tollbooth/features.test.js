// Tests for the opt-in tollbooth features: charge modes, analytics counters,
// adaptive proof-of-work, and per-challenge difficulty. Verifies the DEFAULTS
// are unchanged (so live deployments aren't affected) and the new behavior only
// kicks in when explicitly enabled. Drives the middleware directly with mocks.
import { createHash } from "node:crypto";
import { createTollbooth, createPow, memorySink, httpStatsSink } from "./index.js";
import { sqliteReplayStore, redisReplayStore } from "./replay.js";
import { dashboardHtml } from "./dashboard.js";

const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

const mockReq = (headers = {}, url = "/x") => ({ headers, method: "GET", url, originalUrl: url, socket: { remoteAddress: "1.2.3.4" } });
function run(gate, req) {
  let nexted = false, status = 200, body = null; const hdrs = {};
  const res = { status(n) { status = n; return this; }, json(o) { body = o; return this; }, setHeader(k, v) { hdrs[k] = v; } };
  gate(req, res, () => { nexted = true; });
  return { nexted, status, body, hdrs };
}
const humanUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36 Chrome/124.0 Safari/537.36";
const botUA = "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)";

// --- default "bots" mode unchanged (regression guard for live deployments) ---
let gate = createTollbooth({ powDifficulty: 12 });
ok(run(gate, mockReq({ "user-agent": humanUA })).nexted === true, "default: human UA passes free");
ok(run(gate, mockReq({ "user-agent": botUA })).status === 402, "default: AI bot UA charged");

// --- mode "all": charge everything (UA is not a security boundary) ---
gate = createTollbooth({ mode: "all", powDifficulty: 12 });
ok(run(gate, mockReq({ "user-agent": humanUA, accept: "text/html" })).status === 402, 'mode "all" charges humans too');
ok(run(gate, mockReq({})).status === 402, 'mode "all" charges no-UA clients');

// --- mode "strict": only real-browser requests pass ---
gate = createTollbooth({ mode: "strict", powDifficulty: 12 });
ok(run(gate, mockReq({ "user-agent": humanUA, accept: "text/html,application/xhtml+xml" })).nexted === true, "strict: browser + html accept passes free");
ok(run(gate, mockReq({ "user-agent": "curl/8.0", accept: "*/*" })).status === 402, "strict: curl charged");
ok(run(gate, mockReq({ "user-agent": humanUA, accept: "application/json" })).status === 402, "strict: browser UA without html accept charged");
// A listed AI crawler pays in strict mode even with a browser-like UA and an HTML Accept.
const gptBrowserLike = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
ok(run(gate, mockReq({ "user-agent": gptBrowserLike, accept: "text/html,application/xhtml+xml" })).status === 402, "strict: GPTBot with a Mozilla UA and an HTML Accept is charged (the bot list is consulted)");
ok(run(createTollbooth({ mode: "strict", powDifficulty: 12, botUserAgents: [] }), mockReq({ "user-agent": gptBrowserLike, accept: "text/html" })).nexted === true, "control: with an empty bot list the same request passes as browser-like");

// --- explicit charge()/free() still win over mode ---
gate = createTollbooth({ mode: "all", free: () => true });
ok(run(gate, mockReq({ "user-agent": botUA })).nexted === true, "free() wins over mode");

// --- analytics counters ---
gate = createTollbooth({ powDifficulty: 12 });
run(gate, mockReq({ "user-agent": humanUA })); // free
run(gate, mockReq({ "user-agent": botUA }));   // charged
const s = gate.stats();
ok(s.requests === 2 && s.freeAllowed === 1 && s.charged === 1, `stats count requests/free/charged (got ${JSON.stringify(s)})`);

// --- adaptive PoW: difficulty rises under load when enabled ---
gate = createTollbooth({ mode: "all", adaptive: true, powDifficulty: 14, adaptivePerBit: 3, maxDifficulty: 20 });
const first = run(gate, mockReq({})).body.proofOfWork.difficulty;
for (let i = 0; i < 9; i++) run(gate, mockReq({}));
const later = run(gate, mockReq({})).body.proofOfWork.difficulty;
ok(first === 14, `adaptive starts at base difficulty (got ${first})`);
ok(later > first && later <= 20, `adaptive difficulty rises under load, capped (got ${later})`);

// --- adaptive OFF (default): difficulty stays flat regardless of load ---
gate = createTollbooth({ mode: "all", powDifficulty: 14 });
const d0 = run(gate, mockReq({})).body.proofOfWork.difficulty;
for (let i = 0; i < 20; i++) run(gate, mockReq({}));
const d1 = run(gate, mockReq({})).body.proofOfWork.difficulty;
ok(d0 === 14 && d1 === 14, `non-adaptive difficulty flat under load (got ${d0} -> ${d1})`);

// --- per-challenge difficulty in pow.js + verify enforces it ---
const pow = createPow({ difficulty: 10, secret: "s" });
const ch = pow.challenge("/r", 14);
ok(ch.difficulty === 14, "pow honors per-call difficulty override");
const lz = (buf) => { let n = 0; for (const b of buf) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; };
let nonce = 0; while (lz(createHash("sha256").update(`${ch.challenge}:${nonce}`).digest()) < 14) nonce++;
ok(pow.verify(`${ch.token}:${nonce}`, "/r").ok === true, "solution at the per-call difficulty verifies");

// --- observe mode: classifies + counts but NEVER returns 402 ---
gate = createTollbooth({ observe: true, powDifficulty: 12 });
let r = run(gate, mockReq({ "user-agent": botUA }));
ok(r.nexted === true && r.status === 200, "observe: bot UA passes through (no 402)");
ok(r.hdrs["X-Tollbooth-Observed"] === "would-charge", "observe: bot UA gets X-Tollbooth-Observed header");
r = run(gate, mockReq({ "user-agent": humanUA }));
ok(r.nexted === true && !r.hdrs["X-Tollbooth-Observed"], "observe: human still classified as free (no would-charge header)");
const obsStats = gate.stats();
ok(obsStats.wouldCharge === 1 && obsStats.freeAllowed === 1 && obsStats.observe === true, `observe stats expose wouldCharge + observe flag (got ${JSON.stringify(obsStats)})`);

// --- observe regression: default mode still 402s bots (unchanged for live deploys) ---
gate = createTollbooth({ powDifficulty: 12 });
ok(run(gate, mockReq({ "user-agent": botUA })).status === 402, "non-observe: bot UA still charged 402 (regression guard)");

// --- pluggable statsSink: write-through to a sink AND in-process mirror ---
const sink = memorySink();
gate = createTollbooth({ statsSink: sink, powDifficulty: 12 });
run(gate, mockReq({ "user-agent": botUA }));
run(gate, mockReq({ "user-agent": humanUA }));
const memSnap = gate.stats();
ok(memSnap.requests === 2 && memSnap.charged === 1 && memSnap.freeAllowed === 1, "statsSink: in-process mirror still works");
const durableSnap = await gate.snapshot();
ok(durableSnap.requests === 2 && durableSnap.charged === 1 && durableSnap.freeAllowed === 1, "statsSink: durable snapshot agrees with in-process mirror");

// --- httpStatsSink batches deltas to a fake collector ---
const calls = [];
const fakeFetch = async (url, opts = {}) => {
  if (opts.method === "POST") {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200 };
  }
  return { ok: true, status: 200, json: async () => ({ requests: 42 }) };
};
const httpSink = httpStatsSink("http://collector.test/stats", { token: "t", batchMs: 1, fetchImpl: fakeFetch, allowInsecure: true });
gate = createTollbooth({ statsSink: httpSink, powDifficulty: 12 });
run(gate, mockReq({ "user-agent": botUA }));
run(gate, mockReq({ "user-agent": humanUA }));
await new Promise((res) => setTimeout(res, 10)); // let the batched flush fire
ok(calls.length >= 1, `httpStatsSink batched at least one POST (got ${calls.length})`);
const batch = calls[calls.length - 1].body;
ok(batch.incr && batch.incr.requests === 2 && batch.incr.charged === 1 && batch.incr.freeAllowed === 1, `httpStatsSink batch contains correct deltas (got ${JSON.stringify(batch.incr)})`);
const httpSnap = await gate.snapshot();
ok(httpSnap.requests === 42, "httpStatsSink: snapshot GETs from collector");

// --- security: a throwing custom statsSink MUST NOT break the gate ---
const throwingSink = {
  incr() { throw new Error("sink boom"); },
  flush() { throw new Error("flush boom"); },
  snapshot() { throw new Error("snapshot boom"); },
};
gate = createTollbooth({ statsSink: throwingSink, powDifficulty: 12 });
let safe = false;
try { run(gate, mockReq({ "user-agent": botUA })); safe = true; } catch {}
ok(safe, "throwing sink.incr() must not propagate out of the gate");
let flushOk = false;
try { await gate.flush(); flushOk = true; } catch {}
ok(flushOk, "throwing sink.flush() must not propagate out of gate.flush()");

// --- security: httpStatsSink.snapshot() sanitizes a malicious collector response ---
const evil = async (url, opts = {}) => {
  if (opts.method === "POST") return { ok: true, status: 200 };
  return {
    ok: true,
    status: 200,
    // Try to inject HTML into the dashboard, arbitrary key, negative value.
    json: async () => ({ requests: "<img src=x onerror=alert(1)>", evil: "yes", charged: -999, freeAllowed: 12 }),
  };
};
const malSink = httpStatsSink("http://evil.test/stats", { token: "t", batchMs: 1, fetchImpl: evil, allowInsecure: true });
const malSnap = await malSink.snapshot();
ok(malSnap.requests === 0, `string requests coerced to 0 (got ${JSON.stringify(malSnap.requests)})`);
ok(!("evil" in malSnap), "unknown keys are stripped from the snapshot");
ok(malSnap.charged === 0, "negative values are clamped to 0");
ok(malSnap.freeAllowed === 12, "valid numeric values still pass through");

// --- security: httpStatsSink refuses to send a bearer token over plaintext ---
let plaintextRejected = false;
const leaked = [];
const realError = console.error; let saidWhy = "";
console.error = (m) => { saidWhy += m; };
try { const s = httpStatsSink("http://collector.test/stats", { token: "leaky", batchMs: 1, fetchImpl: async (...a) => { leaked.push(a); return { ok: true }; } }); s.incr("requests"); await s.flush(); await s.snapshot(); plaintextRejected = leaked.length === 0 && s.snapshot().requests === 1 && /STATS ARE NOT SENT/.test(saidWhy) && !saidWhy.includes("leaky"); }
catch { plaintextRejected = false; }
console.error = realError;
ok(plaintextRejected, "httpStatsSink sends no token over http:// without allowInsecure: it says so once and counts in memory, and never throws");
// And accepts HTTPS:
let httpsAccepted = false;
try { httpStatsSink("https://collector.example/stats", { token: "t", fetchImpl: async () => ({ ok: true }) }); httpsAccepted = true; } catch {}
ok(httpsAccepted, "httpStatsSink accepts bearer token over https://");

// --- dashboard renders and points at the stats endpoint ---
const html = dashboardHtml();
ok(html.startsWith("<!doctype html>") && html.includes("/__tollbooth/stats"), "dashboard is HTML that reads /__tollbooth/stats");
ok(["requests", "freeAllowed", "wouldCharge", "charged", "powSolved", "x402Paid", "mppPaid", "difficultyNow"].every((k) => html.includes(k)), "dashboard references every stat field");
// Derived operator ratios — answer "is the gate converting?" and "are they
// paying USDC or just grinding PoW?" without forcing operators to do
// the arithmetic mentally.
ok(html.includes('id="paidpct"') && html.includes("Paid conversion"), "dashboard renders Paid conversion ratio card");
ok(html.includes('id="usdcpct"') && html.includes("Paid with money") && !html.includes("settled on Base"), "dashboard renders the paid-with-money card, and names no chain the gate may not use");
// The client-side denominator must guard the 0-requests case (no NaN%) and
// the no-paid-requests case (no 0/0 in the USDC share). Both are computed
// in tick() — assert the source has the guards so we don't regress them.
ok(/reqs\s*\?/.test(html), "paid conversion guards requests==0");
ok(/paid\s*\?/.test(html), "USDC share guards paid==0 (no NaN)");
// Sparkline meta (rate-now, peak, paid overlay) — operator-friendly numbers
// that mean operators don't have to eyeball the chart for magnitude. All
// derived client-side from the existing snapshot fields, no sink changes.
ok(html.includes('id="ratenow"') && html.includes('id="ratepeak"'), "dashboard renders rate + peak meta near sparkline");
ok(html.includes('id="paidnow"'), "dashboard renders paid arrival rate meta");
ok(html.includes('id="sparkpaid"'), "dashboard renders the paid-arrivals overlay polyline");
ok(html.includes("paidSeries"), "dashboard tracks a paidSeries parallel to series");
// rateperminute math: deltas are 5s apart, so * (60/5) = *12 — locking the
// scalar means an operator-visible "rate/min" stays correct if the poll
// interval changes (the test reminds you to update both spots).
ok(/\*\s*12\b/.test(html), "rate/min math (*12 from 5s polls) is present");
// Operator probes panel — copy-paste curls let operators verify the gate is
// doing what the counters say without leaving the page. <origin> placeholders
// must be present in the source (initProbes substitutes them client-side from
// window.location.origin so what the operator copies is what they can run).
ok(html.includes('id="probes"') && html.includes("Operator probes"), "dashboard renders the Operator probes panel");
ok(html.includes("/__tollbooth/stats") && /curl/.test(html), "probes include a stats-scrape curl");
ok(/GPTBot/.test(html) && /Mozilla\/5\.0/.test(html), "probes include both a bot UA and a browser UA curl");
ok(html.includes("&lt;origin&gt;"), "probes carry an <origin> placeholder for client-side host substitution");
ok(html.includes("initProbes") && html.includes("navigator.clipboard"), "probes wire a copy-to-clipboard handler (with execCommand fallback)");

// --- USDG on Robinhood Chain: the quote carries the operator's network/asset ---
{
  const usdg = createTollbooth({ payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", network: "eip155:4663", asset: "USDG", powDifficulty: 12 });
  const r = run(usdg, mockReq({ "user-agent": botUA }));
  ok(r.status === 402, "USDG gate: bot gets a 402");
  const acc = r.body?.accepts?.[0];
  ok(acc && acc.network === "eip155:4663", "USDG gate: accept names Robinhood Chain (eip155:4663)");
  ok(acc && acc.asset === "USDG", "USDG gate: accept names USDG as the asset");
  ok(acc && acc.payTo === "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "USDG gate: payTo flows through");
  // env-driven default path (what a Docker operator sets)
  process.env.TOLLBOOTH_ASSET = "USDG";
  process.env.TOLLBOOTH_NETWORK = "eip155:4663";
  const envGate = createTollbooth({ payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", powDifficulty: 12 });
  const r2 = run(envGate, mockReq({ "user-agent": botUA }));
  ok(r2.body?.accepts?.[0]?.asset === "USDG" && r2.body?.accepts?.[0]?.network === "eip155:4663", "TOLLBOOTH_ASSET/NETWORK env vars drive the quote");
  delete process.env.TOLLBOOTH_ASSET;
  delete process.env.TOLLBOOTH_NETWORK;
  // defaults unchanged (regression guard)
  const def = createTollbooth({ payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", powDifficulty: 12 });
  const r3 = run(def, mockReq({ "user-agent": botUA }));
  ok(r3.body?.accepts?.[0]?.asset === "USDC" && r3.body?.accepts?.[0]?.network === "base", "defaults still USDC on base");
}

// --- proof-of-work difficulty floor -----------------------------------------
// The difficulty rides INSIDE the signed token, so a forged or downgraded token
// could claim difficulty 0 and pass with no work at all. verify() must hold
// every solution to the configured difficulty regardless of what the token says.
{
  const secret = "test-secret-for-difficulty-floor";
  const engine = createPow({ difficulty: 12, secret });
  const resource = "GET https://example.test/paid";

  // A legitimate solve at the configured difficulty still passes.
  const chal = engine.challenge(resource);
  let nonce = 0;
  const bits = (b) => { let t = 0; for (const x of b) { if (!x) { t += 8; continue; } t += Math.clz32(x) - 24; break; } return t; };
  while (bits(createHash("sha256").update(`${chal.challenge}:${nonce}`).digest()) < chal.difficulty) nonce++;
  ok(engine.verify(`${chal.token}:${nonce}`, resource).ok === true, "a real solve at the configured difficulty verifies");

  // A token whose difficulty field is downgraded to 0 must be refused even
  // though it is signed with the real secret and its nonce trivially "solves"
  // the zero-bit requirement. This is the leaked/placeholder-secret case.
  const forged = createPow({ difficulty: 0, secret });
  const weak = forged.challenge(resource, 0);
  const v = engine.verify(`${weak.token}:0`, resource);
  ok(v.ok === false, `a difficulty-0 token is refused by a difficulty-12 gate (got ${JSON.stringify(v)})`);
  ok(v.reason === "difficulty below policy", `refusal names the policy (got ${v.reason})`);

  // Adaptive difficulty only ever RAISES, so a higher-difficulty token is fine.
  const hard = engine.challenge(resource, 14);
  let n2 = 0;
  while (bits(createHash("sha256").update(`${hard.challenge}:${n2}`).digest()) < hard.difficulty) n2++;
  ok(engine.verify(`${hard.token}:${n2}`, resource).ok === true, "a token above the floor still verifies (adaptive raises)");
}

// --- shared proof-of-work replay store ---------------------------------------
// Single-use is only as wide as the store that records it. With a stable secret
// (which multi-worker deploys need so tokens verify at all) the per-process
// default makes one solved token redeemable ONCE PER PROCESS inside its TTL.
// These assertions cover the default, the shared-store fix, the fail-closed
// posture, and the async-store shape.
{
  const bits = (b) => { let t = 0; for (const x of b) { if (!x) { t += 8; continue; } t += Math.clz32(x) - 24; break; } return t; };
  const solveFor = (chal, diff) => { let n = 0; while (bits(createHash("sha256").update(`${chal}:${n}`).digest()) < diff) n++; return n; };
  const secret = "shared-replay-store-test-secret";
  const resource = "GET https://seller.example/paid";
  const solved = (engine) => {
    const c = engine.challenge(resource);
    return `${c.token}:${solveFor(c.challenge, c.difficulty)}`;
  };

  // 1. Default (no store): unchanged single-process behavior.
  const solo = createPow({ difficulty: 10, secret });
  const soloSolution = solved(solo);
  ok(solo.verify(soloSolution, resource).ok === true, "default store: first use of a solved token is accepted");
  const soloReplay = solo.verify(soloSolution, resource);
  ok(soloReplay.ok === false && soloReplay.reason === "already used", `default store: second use is refused (got ${JSON.stringify(soloReplay)})`);

  // 2. THE DEFECT: two engines with the SAME secret are two workers behind one
  // load balancer. Without a shared store each keeps its own record, so one
  // solve is redeemed twice.
  const workerA = createPow({ difficulty: 10, secret });
  const workerB = createPow({ difficulty: 10, secret });
  const crossSolution = solved(workerA);
  ok(workerA.verify(crossSolution, resource).ok === true, "two engines, no shared store: worker A accepts the solve");
  ok(workerB.verify(crossSolution, resource).ok === true, "two engines, no shared store: worker B ALSO accepts it (the per-process limit this option exists to close)");

  // 3. THE FIX: one shared store, two independent engines, one redemption.
  const shared = sqliteReplayStore(await openTestDb(), { table: "replay_two_workers" });
  const sharedA = createPow({ difficulty: 10, secret, replayStore: shared });
  const sharedB = createPow({ difficulty: 10, secret, replayStore: shared });
  const sharedSolution = solved(sharedA);
  ok(sharedA.verify(sharedSolution, resource).ok === true, "shared store: worker A redeems the solve");
  const refused = sharedB.verify(sharedSolution, resource);
  ok(refused.ok === false && refused.reason === "already used", `shared store: worker B is refused the same token (got ${JSON.stringify(refused)})`);
  // A worker restart must not reopen the hole: a fresh engine on the same store
  // is the recycled-worker case, and the record outlives the process memory.
  const sharedC = createPow({ difficulty: 10, secret, replayStore: shared });
  ok(sharedC.verify(sharedSolution, resource).ok === false, "shared store: a freshly constructed engine (recycled worker) is refused too");
  // An unrelated solve still works, so the store refuses replays and not traffic.
  ok(sharedB.verify(solved(sharedB), resource).ok === true, "shared store: a different solved token still verifies");

  // 4. FAIL CLOSED: a store that cannot answer must produce a refusal, never a
  // pass. An unavailable store means we do not know whether the token was spent.
  const boom = createPow({ difficulty: 10, secret, replayStore: { claim() { throw new Error("store down"); } } });
  const boomResult = boom.verify(solved(boom), resource);
  ok(boomResult.ok === false, `throwing claim() refuses the request (got ${JSON.stringify(boomResult)})`);
  ok(boomResult.reason === "replay store unavailable", `refusal names the store outage (got ${boomResult.reason})`);
  const rejects = createPow({ difficulty: 10, secret, replayStore: { claim: async () => { throw new Error("store down"); } } });
  const rejectResult = await rejects.verify(solved(rejects), resource);
  ok(rejectResult.ok === false && rejectResult.reason === "replay store unavailable", `a REJECTING async claim() also refuses (got ${JSON.stringify(rejectResult)})`);

  // 5. Async store: claim returns a promise, so verify returns one.
  const seen = new Map();
  const asyncStore = {
    claim: async (token, expMs) => {
      await new Promise((r) => setTimeout(r, 1));
      if (seen.has(token)) return false;
      seen.set(token, expMs);
      return true;
    },
  };
  const asyncA = createPow({ difficulty: 10, secret, replayStore: asyncStore });
  const asyncB = createPow({ difficulty: 10, secret, replayStore: asyncStore });
  const asyncSolution = solved(asyncA);
  const pending = asyncA.verify(asyncSolution, resource);
  ok(typeof pending.then === "function", "async store: verify returns a thenable (never a bare object hiding an unresolved claim)");
  ok((await pending).ok === true, "async store: first use is accepted");
  ok((await asyncB.verify(asyncSolution, resource)).ok === false, "async store: a second engine is refused the same token");
  // A misconfigured store must be loud, not silently downgraded to per-process.
  let shapeRejected = false;
  try { createPow({ secret, replayStore: {} }); } catch (e) { shapeRejected = /claim/.test(e.message); }
  ok(shapeRejected, "createPow refuses a replayStore without claim() instead of silently using process memory");

  // 6. End to end through the middleware: an async store must not let the gate
  // answer before the claim resolves. `run()` is synchronous, so a promise-blind
  // gate would show up here as no response and no next().
  const gateStore = { claim: async (t) => (seen.has(t) ? false : (seen.set(t, 1), true)) };
  const g1 = createTollbooth({ mode: "all", powDifficulty: 10, powSecret: secret, replayStore: gateStore, resourceBaseUrl: "https://seller.example" });
  const g2 = createTollbooth({ mode: "all", powDifficulty: 10, powSecret: secret, replayStore: gateStore, resourceBaseUrl: "https://seller.example" });
  const quote = run(g1, mockReq({})).body.proofOfWork;
  const header = `${quote.token}:${solveFor(quote.challenge, quote.difficulty)}`;
  const firstHit = await runAsync(g1, mockReq({ "x-pow-solution": header }));
  ok(firstHit.nexted === true && firstHit.hdrs["X-Tollbooth-Paid"] === "pow", `gate + async store: solved request passes through (got ${JSON.stringify(firstHit)})`);
  const secondHit = await runAsync(g2, mockReq({ "x-pow-solution": header }));
  ok(secondHit.nexted === false && secondHit.status === 402, `gate + async store: the second worker 402s the replay (got status ${secondHit.status}, nexted ${secondHit.nexted})`);
  ok(secondHit.hdrs["X-Pow-Error"] === "already used", `gate + async store: refusal reason reaches the client header (got ${secondHit.hdrs["X-Pow-Error"]})`);

  // 7. redisReplayStore builds the right SET for each client. The dangerous bug
  // here is silent: send node-redis's options object to ioredis and the NX flag
  // is dropped, so every replay overwrites the key and passes. Stub clients pin
  // the call shape without a Redis server or a driver dependency.
  const nodeRedisCalls = [];
  // sendCommand is the node-redis marker; detection is positive now, because an
  // unidentified client used to fall through to a guessed SET shape.
  const nodeRedis = { sendCommand() {}, set: async (...args) => { nodeRedisCalls.push(args); return args[0].includes("__nxselftest__") ? (nodeRedisCalls.filter((a) => a[0] === args[0]).length === 1 ? "OK" : null) : (nodeRedisCalls.filter((a) => a[0] === args[0]).length === 1 ? "OK" : null); } };
  const nrStore = redisReplayStore(nodeRedis, { prefix: "tb:" });
  ok((await nrStore.claim("tok", Date.now() + 60_000)) === true, "redis store (node-redis shape): a fresh token is granted");
  ok((await nrStore.claim("tok", Date.now() + 60_000)) === false, "redis store (node-redis shape): a declined SET NX is a refusal");
  const nrTok = nodeRedisCalls.filter((a) => !String(a[0]).includes("__nxselftest__"));
  ok(nrTok[0][0] === "tb:tok", "redis store: the key carries the configured prefix");
  ok(nrTok[0][2]?.NX === true && nrTok[0][2]?.PX > 0, `redis store (node-redis shape): SET carries NX + a positive PX (got ${JSON.stringify(nrTok[0][2])})`);
  const ioredisCalls = [];
  const ioredis = { defineCommand() {}, set: async (...args) => { ioredisCalls.push(args); return ioredisCalls.filter((a) => a[0] === args[0]).length === 1 ? "OK" : null; } };
  ok((await redisReplayStore(ioredis).claim("tok", Date.now() + 60_000)) === true, "redis store (ioredis shape): a fresh token is granted");
  const ioTok = ioredisCalls.filter((a) => !String(a[0]).includes("__nxselftest__"));
  ok(ioTok[0][2] === "PX" && Number(ioTok[0][3]) > 0 && ioTok[0][4] === "NX", `redis store (ioredis shape): SET uses the positional PX/NX form (got ${JSON.stringify(ioTok[0].slice(2))})`);
}

// --- edge build: never quote a price it cannot take ---------------------------
// edge.js emitted an accepts block whenever payTo was set, but had no code path
// that read a payment header at all. A crawler that paid correctly was 402'd
// forever: no money moved, nobody was charged, and the operator believed the
// gate was earning.
{
  const { createEdgeTollbooth } = await import("./edge.js");
  const PAYTO = "0x1111111111111111111111111111111111111111";
  const req = (headers = {}) => new Request("https://seller.example/paid", { headers: { "user-agent": "GPTBot/1.0", ...headers } });

  const noVerifier = createEdgeTollbooth({ secret: "s", payTo: PAYTO, pow: false });
  const r1 = await noVerifier(req());
  const b1 = await r1.clone().json();
  ok(r1.status === 402, "edge still charges without a verifier");
  ok(Array.isArray(b1.accepts) && b1.accepts.length === 0, "no verifier means NO usdc quote is advertised");

  const withVerifier = createEdgeTollbooth({ secret: "s", payTo: PAYTO, pow: false, verifyX402: async () => true });
  const r2 = await withVerifier(req());
  const b2 = await r2.clone().json();
  ok(b2.accepts.length === 1 && b2.accepts[0].payTo === PAYTO, "a verifier means the usdc quote IS advertised");

  const paid = await withVerifier(req({ "payment-signature": "sig" }));
  ok(paid === null, "a presented payment is accepted on the PAYMENT-SIGNATURE header");
  const paidLegacy = await withVerifier(req({ "x-payment": "sig" }));
  ok(paidLegacy === null, "and on the legacy X-PAYMENT header");

  const throwing = createEdgeTollbooth({ secret: "s", payTo: PAYTO, pow: false, verifyX402: async () => { throw new Error("facilitator down"); } });
  const r3 = await throwing(req({ "payment-signature": "sig" }));
  ok(r3 !== null && r3.status === 402, "a verifier that throws fails CLOSED");
}

// --- redis replay store must fail closed on a client it cannot trust ---------
{
  const { redisReplayStore } = await import("./replay.js");
  let threw = false;
  try { redisReplayStore({ set: async () => "OK" }); } catch { threw = true; }
  ok(threw, "an unrecognised redis client is refused rather than guessed at");

  // A client that ignores NX would grant every replay. The one-time proof
  // catches it before the store is trusted.
  const ignoresNx = redisReplayStore({ sendCommand() {}, set: async () => "OK" });
  let refused = false;
  try { await ignoresNx.claim("t", Date.now() + 60_000); } catch { refused = true; }
  ok(refused, "a client that ignores NX is caught by the self-test and refuses");

  // ...and KEEPS refusing. Calling claim() once was the whole coverage here,
  // which is why a verdict that refused exactly once and then granted every
  // replay forever read as a working guard. A gate that fails closed only on
  // its first request is not failing closed.
  let stillRefusing = true;
  for (let i = 0; i < 3; i++) {
    try { await ignoresNx.claim(`t${i}`, Date.now() + 60_000); stillRefusing = false; } catch { /* expected */ }
  }
  ok(stillRefusing, "and every subsequent claim is refused too, not just the first");

  // A probe that THROWS is a Redis outage, not a verdict: the next call must
  // re-probe rather than remember a failure that was never observed.
  let attempts = 0;
  const flaky = redisReplayStore({
    sendCommand() {},
    async set(k) {
      attempts++;
      if (attempts === 1) throw new Error("ECONNREFUSED");
      if (String(k).includes("__nxselftest__")) return attempts === 2 ? "OK" : null;
      return "OK";
    },
  });
  let firstFailed = false;
  try { await flaky.claim("x", Date.now() + 60_000); } catch { firstFailed = true; }
  ok(firstFailed, "a claim during a redis outage fails closed");
  ok((await flaky.claim("x", Date.now() + 60_000)) === true, "and the store recovers once redis returns — an outage is not a verdict");

  const seen = new Set();
  const good = redisReplayStore({ sendCommand() {}, async set(k) { if (seen.has(k)) return null; seen.add(k); return "OK"; } });
  ok((await good.claim("t1", Date.now() + 60_000)) === true, "a correct client claims once");
  ok((await good.claim("t1", Date.now() + 60_000)) === false, "and refuses the replay");
}

// --- x402 middleware mode: a method the middleware does not price is not free ---
// A real @x402/express v2 middleware priced on "GET /*" (and, like the CLI, on
// "/*", which its matcher never applies to OPTIONS) calls next() for anything
// outside its routes. The gate has already decided the request pays, so that
// next() is not a payment: POST, PUT, OPTIONS, a method-override header or a
// junk payment header on an unpriced method get the gate's 402, never the
// handler. Controls: an unpaid GET draws the middleware's lifted 402 and a
// stock x402 client pays GET through a stub facilitator.
{
  const { createServer } = await import("node:http");
  const { default: express } = await import("express");
  const { paymentMiddleware } = await import("@x402/express");
  const { HTTPFacilitatorClient, x402ResourceServer } = await import("@x402/core/server");
  const { ExactEvmScheme } = await import("@x402/evm/exact/server");
  const { x402Client } = await import("@x402/core/client");
  const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
  const { wrapFetchWithPayment } = await import("@x402/fetch");
  const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
  const PAYTO = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const settles = [];
  const fac = createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; });
    req.on("end", () => {
      const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      const p = b ? JSON.parse(b) : {};
      if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
      if (req.url === "/verify") return reply({ isValid: true, payer: p.paymentPayload?.payload?.authorization?.from });
      if (req.url === "/settle") { settles.push(p); return reply({ success: true, transaction: "0x" + "ab".repeat(32), network: "eip155:8453", payer: p.paymentPayload?.payload?.authorization?.from }); }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const servers = [fac];
  const boot = async (pattern) => {
    const rs = new x402ResourceServer(new HTTPFacilitatorClient({ url: `http://127.0.0.1:${fac.address().port}` })).register("eip155:8453", new ExactEvmScheme());
    const mw = paymentMiddleware({ [pattern]: { accepts: [{ scheme: "exact", network: "eip155:8453", price: "$0.001", payTo: PAYTO }], description: "page", mimeType: "application/json" } }, rs);
    const e = express();
    e.use(createTollbooth({ mode: "all", payTo: PAYTO, price: "$0.001", network: "eip155:8453", x402: mw, powSecret: "s", mpp: false }));
    // A handler that serves the content on every method, as a catch-all or a proxied origin does.
    e.all("/page", (_req, res) => res.json({ page: "paid content" }));
    const srv = e.listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    servers.push(srv);
    return `http://127.0.0.1:${srv.address().port}/page`;
  };
  try {
    for (const pattern of ["GET /*", "/*"]) {
      const url = await boot(pattern);
      const unpaid = await fetch(url);
      ok(unpaid.status === 402 && !!unpaid.headers.get("payment-required"), `${pattern}: control: an unpaid GET draws the 402 with the middleware's PAYMENT-REQUIRED`);
      const cases = [["OPTIONS", {}], ["POST", { "x-http-method-override": "GET" }], ["OPTIONS", { "x-payment": "junk" }]];
      if (pattern === "GET /*") cases.push(["POST", {}], ["PUT", {}], ["DELETE", { "payment-signature": "junk" }]);
      for (const [method, headers] of cases) {
        const r = await fetch(url, { method, headers });
        const body = await r.text();
        ok(r.status === 402 && !body.includes("paid content") && r.headers.get("x-tollbooth-paid") === null, `${pattern}: ${method}${Object.keys(headers).length ? ` with ${Object.keys(headers)[0]}` : ""} on a method the middleware does not price is refused, not served (${r.status} ${r.headers.get("x-tollbooth-error")})`);
      }
      const head = await fetch(url, { method: "HEAD" });
      ok(head.status === 402, `${pattern}: an unpaid HEAD is refused (${head.status})`);
      const xc = new x402Client(); registerExactEvmScheme(xc, { signer: privateKeyToAccount(generatePrivateKey()) });
      const before = settles.length;
      const paid = await wrapFetchWithPayment(fetch, xc)(url);
      ok(paid.status === 200 && (await paid.json()).page === "paid content" && paid.headers.get("x-tollbooth-paid") === "x402" && settles.length === before + 1, `${pattern}: control: a stock x402 client pays GET and the payment settles (${paid.status})`);
    }
  } finally { for (const s of servers) s.close(); }
}

// The README's x402 example is what operators copy: it prices every method the
// gate charges, and the upgrade note says an unpriced method now gets the 402.
{
  const { readFileSync } = await import("node:fs");
  const readme = readFileSync(new URL("./REFERENCE.md", import.meta.url), "utf8");
  const blocks = [...readme.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]).filter((b) => b.includes("paymentMiddleware("));
  ok(blocks.length >= 1, "README: an x402 middleware example exists");
  ok(blocks.every((b) => !/"(GET|HEAD) \/\*"/.test(b)), "README: the x402 example does not price GET alone");
  // A stock client's User-Agent is no crawler's, and proof-of-work opens the gate unpaid: the dry run turns on a payment only so.
  const dry = blocks.filter((b) => b.includes("x402.org/facilitator"));
  ok(dry.length >= 1 && dry.every((b) => /createTollbooth\(\{[^}]*mode: "all"[^}]*pow: false/.test(b)), "README: the middleware dry run charges every client and takes a payment only");
  ok(/^## Upgrading from 0\.10\.8 or earlier$/m.test(readme) && /gets the\s+gate's 402/.test(readme), "README: the upgrade note names the 402 on an unpriced method");
}

// --- index.d.ts and edge.d.ts declare every runtime export, and nothing else ---
{
  const { readFileSync } = await import("node:fs");
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  for (const [file, dts] of [["./index.js", "./index.d.ts"], ["./edge.js", "./edge.d.ts"]]) {
    const mod = await import(file);
    const text = readFileSync(new URL(dts, import.meta.url), "utf8");
    const declared = new Set([...text.matchAll(/^export (?:declare )?(?:class|const|function|let) ([A-Za-z0-9_]+)/gm)].map((m) => m[1]));
    const missing = Object.keys(mod).filter((k) => !declared.has(k));
    const stale = [...declared].filter((k) => !(k in mod));
    ok(missing.length === 0 && stale.length === 0, `${dts} declares every export of ${file} (missing ${missing.join(",") || "none"}, stale ${stale.join(",") || "none"})`);
    ok(pkg.files.includes(dts.slice(2)), `${dts.slice(2)} ships in "files"`);
  }
  ok(pkg.types === "index.d.ts" && pkg.exports["."].types === "./index.d.ts" && pkg.exports["./edge"].types === "./edge.d.ts", "package.json points types at the declarations");
}

// --- README settle examples run as written ---
// x402.org's facilitator settles Base Sepolia only: an example that pairs it
// with Base mainnet (the CLI's default network, or eip155:8453 registered)
// throws at its first request ("Facilitator does not support scheme exact on
// network eip155:8453"). Every README block that names that facilitator names
// the testnet too, and none registers mainnet with it.
{
  const { readFileSync } = await import("node:fs");
  const readme = readFileSync(new URL("./REFERENCE.md", import.meta.url), "utf8");
  const blocks = [...readme.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((m) => m[1]).filter((b) => b.includes("x402.org/facilitator"));
  ok(blocks.length >= 2, `the README's settle examples are found (${blocks.length})`);
  for (const b of blocks) {
    const testnet = /TOLLBOOTH_NETWORK=base-sepolia|"eip155:84532"/.test(b);
    const mainnet = /"eip155:8453"/.test(b);
    ok(testnet && !mainnet, `a README example using x402.org's facilitator settles on Base Sepolia (${b.split("\n").find((l) => /facilitator/.test(l))?.trim().slice(0, 80)})`);
  }
}

// --- an empty User-Agent: no browser sends none, so it pays in every mode
// (the strict-mode rule: a request that is not a real-browser request pays) ---
{
  const bots = createTollbooth({ powDifficulty: 12 });
  ok(run(bots, mockReq({})).status === 402, "bots: a request with no User-Agent is charged");
  ok(run(bots, mockReq({ "user-agent": "" })).status === 402, "bots: an empty User-Agent is charged");
  ok(run(bots, mockReq({ "user-agent": "   " })).status === 402, "bots: a blank User-Agent is charged");
  ok(run(bots, mockReq({ "user-agent": humanUA })).nexted === true, "bots: a browser UA still passes free");
  ok(run(bots, mockReq({ "user-agent": "curl/8.0" })).nexted === true, "bots: an unlisted non-empty UA still passes in bots mode (unchanged)");
  ok(run(createTollbooth({ mode: "strict", powDifficulty: 12 }), mockReq({ accept: "text/html" })).status === 402, "strict: no User-Agent is charged");
  // A health check (HAProxy httpchk, a raw HTTP/1.0 probe) sends no User-Agent:
  // the health paths are exempt from the empty-User-Agent charge.
  ok(run(bots, mockReq({}, "/healthz")).nexted === true && run(bots, mockReq({}, "/health")).nexted === true, "bots: an empty-UA GET /healthz or /health passes free");
  ok(run(bots, { ...mockReq({}, "/healthz"), method: "HEAD" }).nexted === true, "bots: an empty-UA HEAD /healthz passes free");
  ok(["/healthz?x=1", "/healthz?rest_route=/wp/v2/posts", "/healthz?next=/../x"].every((u) => run(bots, mockReq({}, u)).status === 402) && run(bots, mockReq({ "x-original-url": "/articles/one" }, "/healthz")).status === 402, "bots: a query or a rewrite header makes it no health check");
  ok(run(bots, { ...mockReq({}, "/healthz"), method: "POST" }).status === 402, "bots: a POST to /healthz with no UA is still charged");
  ok(run(bots, mockReq({}, "/healthz/x")).status === 402 && run(bots, mockReq({}, "/x/healthz")).status === 402, "bots: only the exact health paths are exempt");
  ok(run(bots, mockReq({ "user-agent": "GPTBot/1.0" }, "/healthz")).status === 402, "bots: a listed crawler on /healthz still pays");
  // The exemption reads the raw request path (the one a router matches), so a
  // dot segment or a percent escape that normalizes to a health path is charged.
  for (const p of ["/articles/secret/%2e%2e/%2e%2e/healthz", "/articles/secret/../../healthz", "/a/%2E%2E/healthz", "/./healthz", "/%68ealthz", "/healthz%2f", "//healthz", "/healthz/"]) {
    ok(run(bots, mockReq({}, p)).status === 402, `bots: an empty-UA ${p} is charged (raw path, exact match)`);
  }
  ok(run(bots, { ...mockReq({}, "/articles/secret/../../healthz"), url: "/healthz" }).status === 402, "bots: the original URL is read, not a rewritten req.url");
  ok(run(bots, { ...mockReq({}, "/healthz"), originalUrl: undefined }).nexted === true, "bots: req.url is read when originalUrl is absent");
  ok(run(createTollbooth({ mode: "strict", powDifficulty: 12 }), mockReq({}, "/healthz")).nexted === true, "strict: an empty-UA /healthz passes free");
  const own = createTollbooth({ powDifficulty: 12, healthPaths: ["/status/live"] });
  ok(run(own, mockReq({}, "/status/live")).nexted === true && run(own, mockReq({}, "/healthz")).status === 402, "healthPaths replaces the default list");
  ok(run(createTollbooth({ powDifficulty: 12, healthPaths: [] }), mockReq({}, "/healthz")).status === 402, "healthPaths: [] exempts nothing");
  ok(run(createTollbooth({ mode: "all", powDifficulty: 12 }), mockReq({}, "/healthz")).status === 402, "all: every client pays, a health path included (free() exempts one)");
}

// --- payTo with nothing to settle it warns at start (library) ---
{
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...a) => { warned.push(a.join(" ")); };
  try {
    createTollbooth({ powDifficulty: 12, payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" });
    const w1 = warned.filter((w) => /payTo/.test(w) && /settle/.test(w));
    ok(w1.length === 1, `payTo with no x402 middleware and no verifyX402 warns once at start (${w1.length})`);
    warned.length = 0;
    createTollbooth({ powDifficulty: 12, payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", x402: (_q, _s, n) => n() });
    createTollbooth({ powDifficulty: 12, payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", verifyX402: async () => false });
    createTollbooth({ powDifficulty: 12 });
    ok(warned.filter((w) => /payTo/.test(w) && /settle/.test(w)).length === 0, "control: with a settling middleware, a verifier, or no payTo there is no warning");
  } finally { console.warn = realWarn; }
}

// --- the CLI: --help and --version answer without starting a gate ---
{
  const { spawnSync } = await import("node:child_process");
  const { readFileSync: rf } = await import("node:fs");
  const here = (await import("node:url")).fileURLToPath(new URL(".", import.meta.url));
  const pkg = JSON.parse(rf(new URL("./package.json", import.meta.url), "utf8"));
  const env = { PATH: process.env.PATH, TOLLBOOTH_SECRET: "x".repeat(40) };
  for (const flag of ["--help", "-h"]) {
    const r = spawnSync(process.execPath, ["index.js", flag], { cwd: here, env, encoding: "utf8", timeout: 15000 });
    ok(r.status === 0 && /Usage/.test(r.stdout) && /TOLLBOOTH_UPSTREAM/.test(r.stdout) && /TOLLBOOTH_FACILITATOR_URL/.test(r.stdout) && !/listening/.test(r.stdout + r.stderr), `${flag} prints the usage and starts nothing (exit ${r.status})`);
  }
  for (const flag of ["--version", "-v"]) {
    const r = spawnSync(process.execPath, ["index.js", flag], { cwd: here, env, encoding: "utf8", timeout: 15000 });
    ok(r.status === 0 && r.stdout.trim() === pkg.version, `${flag} prints the package version (${r.stdout.trim()})`);
  }
  // The deploy templates the README points at ship in the package.
  const packed = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: here, encoding: "utf8", timeout: 60000 });
  let files = [];
  try { files = JSON.parse(packed.stdout)[0].files.map((f) => f.path); } catch { files = []; }
  ok(pkg.files.some((f) => /^deploy\/?$/.test(f)) && files.some((f) => f.startsWith("deploy/docker/")) && files.some((f) => f.startsWith("deploy/cloudflare/")), `the package includes deploy/ (${files.filter((f) => f.startsWith("deploy/")).length} files)`);
}

// --- the per-process replay warning ------------------------------------------
// A stable secret with the default in-memory record is the shape in which one
// solved token is accepted once per process (section above: two engines on
// one secret each accept it). A gate made that way says so once per process,
// with the option for each case; a shared store, the "memory" acknowledgment
// (option or TOLLBOOTH_REPLAY_STORE) or no stable secret prints nothing. Each
// case is its own process, since the line is printed once per process.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const here = fileURLToPath(new URL(".", import.meta.url));
  const boot = (config, { env = {}, gates = 1 } = {}) => {
    const code = `import { createTollbooth } from "./index.js"; const store = { claim: () => true }; for (let i = 0; i < ${gates}; i++) createTollbooth(${config});`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: here, encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
    return { status: r.status, err: r.stderr, said: (r.stderr.match(/recorded in this process's memory only/g) || []).length };
  };
  const warned = boot(`{ powSecret: "s".repeat(32) }`, { gates: 3 });
  ok(warned.status === 0 && warned.said === 1, `a stable powSecret with the default record warns once for three gates (${warned.said}; exit ${warned.status})`);
  ok(/createTollbooth\(\{ replayStore: sqliteReplayStore\(db\) \}\)/.test(warned.err) && /redisReplayStore\(client\)/.test(warned.err) && /TOLLBOOTH_REPLAY_SQLITE=<path>/.test(warned.err), "the warning names the shared stores and the proxy's setting");
  ok(/createTollbooth\(\{ replayStore: "memory" \}\)/.test(warned.err) && /TOLLBOOTH_REPLAY_STORE=memory/.test(warned.err) && /once per process until it expires/.test(warned.err), "and the exact acknowledgment for a one-process deploy, with what is at stake");
  const fromEnv = boot(`{}`, { env: { TOLLBOOTH_SECRET: "e".repeat(32) } });
  ok(fromEnv.said === 1, "a stable TOLLBOOTH_SECRET warns the same way");
  const acked = boot(`{ powSecret: "s".repeat(32), replayStore: "memory", preset: "training+search" }`);
  ok(acked.status === 0 && acked.said === 0 && acked.err === "", `replayStore: "memory" says one process on purpose: nothing is printed (${JSON.stringify(acked.err.slice(0, 80))})`);
  const ackedEnv = boot(`{}`, { env: { TOLLBOOTH_SECRET: "e".repeat(32), TOLLBOOTH_REPLAY_STORE: "memory" } });
  ok(ackedEnv.status === 0 && ackedEnv.said === 0, "TOLLBOOTH_REPLAY_STORE=memory does the same");
  const shared = boot(`{ powSecret: "s".repeat(32), replayStore: store }`, { env: { TOLLBOOTH_REPLAY_STORE: "memory" } });
  ok(shared.status === 0 && shared.said === 0, "a shared store prints nothing");
  const random = boot(`{}`);
  ok(random.status === 0 && random.said === 0, "control: with no stable secret (a per-process random one) nothing is printed");
  const noPow = boot(`{ powSecret: "s".repeat(32), pow: false }`);
  ok(noPow.status === 0 && noPow.said === 0, "control: with proof-of-work off nothing is printed");
  const typo = boot(`{ powSecret: "s".repeat(32), replayStore: "redis" }`);
  ok(typo.status !== 0 && /replayStore must be a store with claim\(token, expiresAtMs\) or the string "memory"/.test(typo.err), "any other string is refused at start, never read as a store");
  // The acknowledged gate still holds single use within its one process.
  const gate = createTollbooth({ powSecret: "single-process-secret-for-the-ack-test", powDifficulty: 8, replayStore: "memory", botUserAgents: ["AckBot"] });
  const call = async (headers) => {
    let status = 200, body = null, nexted = false;
    const res = { status(n) { status = n; return this; }, json(o) { body = o; return this; }, setHeader() {}, getHeader() {}, set() { return this; }, end() {} };
    await gate({ method: "GET", url: "/p", originalUrl: "/p", path: "/p", protocol: "http", headers: { host: "site.test", "user-agent": "AckBot/1.0", ...headers }, get(h) { return this.headers[h.toLowerCase()]; } }, res, () => { nexted = true; });
    return { status, body, nexted };
  };
  const quote = await call({});
  const ch = quote.body?.proofOfWork;
  let nonce = 0;
  const bits = (buf) => { let n = 0; for (const b of buf) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; };
  while (ch && bits(createHash("sha256").update(`${ch.challenge}:${nonce}`).digest()) < ch.difficulty) nonce++;
  const solution = ch ? `${ch.token}:${nonce}` : "";
  const first = await call({ "x-pow-solution": solution });
  const second = await call({ "x-pow-solution": solution });
  ok(quote.status === 402 && first.nexted === true && second.nexted === false && second.status === 402, `with "memory" the gate still accepts one solved token once in its process (first ${first.nexted ? "passed" : first.status}, second ${second.status})`);
}

// --- two AI search indexers seen in volume, as their operators publish them ---
{
  const { AI_BOTS } = await import("./bots.js");
  const g = createTollbooth({ powDifficulty: 8 });
  const metaUA = "meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)";
  const exaUA = "Mozilla/5.0 (compatible; ExaSearchBot/1.0; +https://crawler.exa.ai/)";
  ok(AI_BOTS.includes("meta-webindexer") && AI_BOTS.includes("ExaSearchBot"), "AI_BOTS lists meta-webindexer and ExaSearchBot");
  ok(run(g, mockReq({ "user-agent": metaUA })).status === 402 && run(g, mockReq({ "user-agent": "meta-webindexer/1.1" })).status === 402, "meta-webindexer is charged in both published forms of its user-agent");
  ok(run(g, mockReq({ "user-agent": exaUA, accept: "text/html" })).status === 402, "ExaSearchBot is charged, browser-like prefix and HTML Accept included");
  ok(run(g, mockReq({ "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" })).nexted === true, "control: a classic search indexer is still free");
}

// --- the owner who chose no preset is told that assistants read free ---
{
  const { defaultPresetNotice, resolveAgentLists, AI_USER_FETCHERS } = await import("./bots.js");
  const said = (c) => defaultPresetNotice({ mode: "bots", ...c, lists: resolveAgentLists(c) });
  const text = said({});
  ok(AI_USER_FETCHERS.every((a) => text.includes(a)) && text.includes("TOLLBOOTH_PRESET=all") && text.includes("TOLLBOOTH_PRESET=training+search"), "with no preset the notice names each assistant and both settings");
  ok(said({ mode: "strict" }) === text, "strict mode leaves them free too, so it says the same");
  ok([{ preset: "all" }, { preset: "training+search" }, { preset: "training" }, { botUserAgents: ["GPTBot"] }, { mode: "all" }, { charge: () => true }, { chargeAgents: AI_USER_FETCHERS.join(",") }, { freeAgents: [...AI_USER_FETCHERS] }].every((c) => said(c) === ""), "an owner who has chosen, in any of the ways there are, is told nothing");
  const some = said({ chargeAgents: "ChatGPT-User" });
  ok(some && !some.includes("ChatGPT-User") && some.includes("Claude-User"), "an assistant the owner named is not listed as free");
  ok(text.length <= 400, `the dashboard shows it whole (${text.length} of 400 characters)`);
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const two = spawnSync(process.execPath, ["--input-type=module", "-e", `import { createEdgeTollbooth } from "./edge.js"; const n = [1, 2].map(() => createEdgeTollbooth({ secret: "edge-notice-test-secret-0123456789" }).stats().notices.length); console.log(n.join());`], { cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8", env: { PATH: process.env.PATH } });
  ok(two.stdout.trim() === "1,1" && two.stderr.split("No preset is set").length === 2, `two Worker gates say it once in the log and each shows it with its stats (${two.stdout.trim()})`);
  ok(createTollbooth({ powDifficulty: 8 }).stats().notices.includes(text) && !createTollbooth({ powDifficulty: 8, preset: "all" }).stats().notices.length, "the Node gate shows it with its stats, and not once a preset is set");
}

// --- who pays, from settings: chargeAgents adds, freeAgents exempts, free wins ---
{
  const { parseAgentList } = await import("./bots.js");
  const ua = (t) => mockReq({ "user-agent": `Mozilla/5.0 (compatible; ${t}/1.0; +https://example.test/bot)` });
  let g = createTollbooth({ powDifficulty: 8 });
  ok(run(g, ua("SomeNewBot")).nexted === true && run(g, ua("GPTBot")).status === 402, "control: with no setting, an unlisted bot is free and a listed one pays");
  g = createTollbooth({ powDifficulty: 8, chargeAgents: "SomeNewBot, OtherBot" });
  ok(run(g, ua("SomeNewBot")).status === 402 && run(g, ua("otherbot")).status === 402 && run(g, ua("GPTBot")).status === 402 && run(g, ua("ThirdBot")).nexted === true,
    "chargeAgents (a comma list) charges the named agents on top of the default list, case aside");
  g = createTollbooth({ powDifficulty: 8, freeAgents: ["GPTBot", "OAI-SearchBot"] });
  ok(run(g, ua("GPTBot")).nexted === true && run(g, ua("OAI-SearchBot")).nexted === true && run(g, ua("ClaudeBot")).status === 402, "freeAgents (an array) exempts the named agents and no other");
  g = createTollbooth({ powDifficulty: 8, chargeAgents: "SomeNewBot,GPTBot", freeAgents: "SomeNewBot" });
  ok(run(g, ua("SomeNewBot")).nexted === true && run(g, ua("GPTBot")).status === 402, "an agent on both lists is free: free wins over charge");
  ok(JSON.stringify(g.agents.free) === '["SomeNewBot"]' && g.agents.charged.includes("SomeNewBot") && g.agents.charged.filter((t) => t === "GPTBot").length === 1, "gate.agents reads the lists in force, a repeat kept once");
  for (const mode of ["strict", "all"]) {
    g = createTollbooth({ powDifficulty: 8, mode, freeAgents: "GPTBot" });
    ok(run(g, ua("GPTBot")).nexted === true && run(g, mockReq({ "user-agent": "curl/8.0" })).status === 402, `mode ${mode}: a free agent passes and everything else the mode charges still pays`);
  }
  g = createTollbooth({ powDifficulty: 8, freeAgents: "GPTBot", charge: () => true });
  ok(run(g, ua("GPTBot")).nexted === true && run(g, mockReq({ "user-agent": humanUA })).status === 402, "a free agent passes ahead of a charge() predicate");
  g = createTollbooth({ powDifficulty: 8, botUserAgents: ["OnlyBot"], chargeAgents: "SomeNewBot" });
  ok(run(g, ua("OnlyBot")).status === 402 && run(g, ua("SomeNewBot")).status === 402 && run(g, ua("GPTBot")).nexted === true, "chargeAgents adds to a botUserAgents list of the caller's own");
  const threw = (fn) => { try { fn(); return ""; } catch (e) { return String(e.message); } };
  ok(/too short/.test(threw(() => createTollbooth({ freeAgents: "a" }))) && /too short/.test(threw(() => createTollbooth({ chargeAgents: ["ok-bot", "zz"] }))), "a token under three characters is refused, on either list, with the entry named");
  ok(/control character|longer/.test(threw(() => parseAgentList("x".repeat(101)))) && /control character/.test(threw(() => parseAgentList("bad\u0007bot"))) && /text/.test(threw(() => parseAgentList([42]))), "an over-long entry, a control character and a non-text entry are refused");
  ok(JSON.stringify(parseAgentList(" GPTBot, ,gptbot,ClaudeBot ,")) === '["GPTBot","ClaudeBot"]' && parseAgentList(undefined).length === 0 && parseAgentList("").length === 0, "a list is trimmed, empties and repeats dropped; unset is empty");
  // The settings, read from the environment.
  const saved = { c: process.env.TOLLBOOTH_CHARGE_AGENTS, f: process.env.TOLLBOOTH_FREE_AGENTS };
  try {
    process.env.TOLLBOOTH_CHARGE_AGENTS = "SomeNewBot";
    process.env.TOLLBOOTH_FREE_AGENTS = "ClaudeBot";
    g = createTollbooth({ powDifficulty: 8 });
    ok(run(g, ua("SomeNewBot")).status === 402 && run(g, ua("ClaudeBot")).nexted === true && run(g, ua("GPTBot")).status === 402, "TOLLBOOTH_CHARGE_AGENTS and TOLLBOOTH_FREE_AGENTS are read from the environment");
    g = createTollbooth({ powDifficulty: 8, freeAgents: [], chargeAgents: [] });
    ok(run(g, ua("SomeNewBot")).nexted === true && run(g, ua("ClaudeBot")).status === 402, "an option given in code wins over the environment");
  } finally {
    if (saved.c === undefined) delete process.env.TOLLBOOTH_CHARGE_AGENTS; else process.env.TOLLBOOTH_CHARGE_AGENTS = saved.c;
    if (saved.f === undefined) delete process.env.TOLLBOOTH_FREE_AGENTS; else process.env.TOLLBOOTH_FREE_AGENTS = saved.f;
  }
}

// --- presets: training crawlers, AI search indexers, user-triggered fetchers ---
{
  const { AI_BOTS, AI_TRAINING_BOTS, AI_SEARCH_BOTS, AI_USER_FETCHERS, AGENT_PRESETS, presetAgents } = await import("./bots.js");
  const groups = [...AI_TRAINING_BOTS, ...AI_SEARCH_BOTS, ...AI_USER_FETCHERS];
  ok(groups.length === AI_BOTS.length && new Set(groups).size === groups.length && AI_BOTS.every((t) => groups.includes(t)),
    `every AI_BOTS entry is in exactly one of the three groups (${groups.length} grouped, ${AI_BOTS.length} listed)`);
  const ua = (t) => mockReq({ "user-agent": `Mozilla/5.0 (compatible; ${t}/1.0; +https://example.test/bot)` });
  const pays = (g, t) => run(g, ua(t)).status === 402;
  // One default in every build, the one init writes: an assistant fetching for a person is free.
  let g = createTollbooth({ powDifficulty: 8 });
  const { INIT_DEFAULT_PRESET, buildInitConfig } = await import("./init.js");
  const { edgeGateFromEnv } = await import("./edge.js");
  const wanted = JSON.stringify(AGENT_PRESETS["training+search"]);
  ok(JSON.stringify(g.agents.charged) === wanted && g.agents.preset === "training+search" && pays(g, "GPTBot") && pays(g, "OAI-SearchBot") && !pays(g, "ChatGPT-User") && !pays(g, "Claude-User"),
    "no preset: training crawlers and search indexers pay, user-triggered fetchers are free");
  ok(INIT_DEFAULT_PRESET === "training+search" && buildInitConfig({}).entries.some(([k, v]) => k === "TOLLBOOTH_PRESET" && v === "training+search") && JSON.stringify(edgeGateFromEnv({ TOLLBOOTH_SECRET: "s".repeat(32) }).agents.charged) === wanted,
    "init, the library and the Worker's gate charge the same agents when no preset is set");
  g = createTollbooth({ powDifficulty: 8, preset: "all" });
  ok(JSON.stringify(g.agents.charged) === JSON.stringify(AI_BOTS) && pays(g, "ChatGPT-User"), 'preset "all" is AI_BOTS entry for entry, user-triggered fetchers included');
  g = createTollbooth({ powDifficulty: 8, preset: "training" });
  ok(pays(g, "GPTBot") && pays(g, "ClaudeBot") && pays(g, "CCBot") && !pays(g, "OAI-SearchBot") && !pays(g, "PerplexityBot") && !pays(g, "meta-webindexer") && !pays(g, "ChatGPT-User") && !pays(g, "Claude-User"),
    'preset "training": training crawlers pay; AI search indexers and user-triggered fetchers are free');
  g = createTollbooth({ powDifficulty: 8, preset: "training+search" });
  ok(pays(g, "GPTBot") && pays(g, "OAI-SearchBot") && pays(g, "Claude-SearchBot") && pays(g, "ExaSearchBot") && !pays(g, "ChatGPT-User") && !pays(g, "Perplexity-User") && !pays(g, "Meta-ExternalFetcher"),
    'preset "training+search": training crawlers and AI search indexers pay; user-triggered fetchers are free');
  g = createTollbooth({ powDifficulty: 8, preset: "Training", chargeAgents: "ChatGPT-User", freeAgents: "GPTBot" });
  ok(pays(g, "ChatGPT-User") && !pays(g, "GPTBot") && pays(g, "ClaudeBot") && g.agents.preset === "training", "a preset composes with chargeAgents and freeAgents, and its name is read case aside");
  g = createTollbooth({ powDifficulty: 8, preset: "training", mode: "strict" });
  ok(run(g, mockReq({ "user-agent": "Mozilla/5.0 (compatible; OAI-SearchBot/1.0)", accept: "text/html" })).nexted === true && run(g, mockReq({ "user-agent": "Mozilla/5.0 (compatible; GPTBot/1.0)", accept: "text/html" })).status === 402,
    "strict mode reads the same preset list for the agents it charges by name");
  const threw = (fn) => { try { fn(); return ""; } catch (e) { return String(e.message); } };
  ok(/not a preset/.test(threw(() => createTollbooth({ preset: "search" }))) && /not both/.test(threw(() => createTollbooth({ preset: "training", botUserAgents: ["X-Bot"] }))),
    "an unknown preset is refused with the three names, and a preset beside a botUserAgents list is refused");
  ok(presetAgents(undefined) === AGENT_PRESETS["training+search"] && presetAgents("") === AGENT_PRESETS["training+search"] && Object.keys(AGENT_PRESETS).join() === "training,training+search,all", "the presets are training, training+search and all; unset reads as training+search");
  const saved = process.env.TOLLBOOTH_PRESET;
  try {
    process.env.TOLLBOOTH_PRESET = "training";
    g = createTollbooth({ powDifficulty: 8 });
    ok(pays(g, "GPTBot") && !pays(g, "OAI-SearchBot"), "TOLLBOOTH_PRESET is read from the environment");
    g = createTollbooth({ powDifficulty: 8, botUserAgents: ["OAI-SearchBot"] });
    ok(pays(g, "OAI-SearchBot") && !pays(g, "GPTBot") && g.agents.preset === null, "a botUserAgents list given in code is used as it is, in place of the environment's preset");
  } finally { if (saved === undefined) delete process.env.TOLLBOOTH_PRESET; else process.env.TOLLBOOTH_PRESET = saved; }
  // The README names every agent in the group it is in.
  const { readFileSync: rf } = await import("node:fs");
  const readme = rf(new URL("./REFERENCE.md", import.meta.url), "utf8");
  const rowOf = (label) => (readme.split("\n").find((l) => l.startsWith(`| ${label} |`)) || "");
  const missing = [["Training crawlers and bulk collection", AI_TRAINING_BOTS], ["AI search indexers", AI_SEARCH_BOTS], ["User-triggered fetchers", AI_USER_FETCHERS]]
    .flatMap(([label, list]) => list.filter((t) => !rowOf(label).includes(`\`${t}\``)).map((t) => `${label}: ${t}`));
  ok(missing.length === 0, `README: the preset table names every agent in its group (${missing.join("; ") || "all present"})`);
}

// --- observe mode says who is crawling: per-agent counts, aggregate only ---
{
  const { createAgentTally, cleanAgentText, isNonBrowserAgent, limitAgents, agentTopN } = await import("./agents.js");
  const { kvStatsSink } = await import("./sinks.js");
  const { agentsHtml, escapeHtml } = await import("./dashboard.js");
  const hit = (g, ua, accept) => run(g, mockReq({ ...(ua === null ? {} : { "user-agent": ua }), ...(accept ? { accept } : {}) }));
  const metaUA = "some-new-indexer/1.1 (+https://example.test/crawler)";
  let g = createTollbooth({ observe: true, preset: "training", freeAgents: "CCBot" });
  for (let i = 0; i < 3; i++) hit(g, "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)");
  hit(g, "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)");
  for (let i = 0; i < 2; i++) hit(g, "Mozilla/5.0 (compatible; OAI-SearchBot/1.0)");   // a known agent outside the preset
  hit(g, "CCBot/2.0 (https://commoncrawl.org/faq/)");                                   // on the free list
  for (let i = 0; i < 5; i++) hit(g, metaUA);                                             // nothing on any list matches
  hit(g, "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)");
  hit(g, "curl/8.4.0");
  hit(g, null);
  for (let i = 0; i < 4; i++) hit(g, humanUA, "text/html");                               // people: never recorded by name
  let st = g.stats();
  ok(st.observe === true && st.wouldCharge === 5 && st.charged === 0, `observe mode charged nothing (${st.wouldCharge} would be charged)`);
  ok(JSON.stringify(st.agents.charged) === '{"GPTBot":3,"(no user-agent)":1,"ClaudeBot":1}', `agents.charged counts each listed agent the gate would charge, most first (${JSON.stringify(st.agents.charged)})`);
  ok(JSON.stringify(st.agents.notCharged) === '{"OAI-SearchBot":2,"CCBot":1}', `agents.notCharged counts known AI agents the settings leave free (${JSON.stringify(st.agents.notCharged)})`);
  ok(st.agents.unmatched[0].userAgent === metaUA && st.agents.unmatched[0].count === 5 && st.agents.unmatched[0].label === "some-new-indexer" && !st.agents.unmatched.some((r) => /Googlebot/.test(r.userAgent)) && st.agents.known.search.Googlebot === 1 && st.agents.unmatched.some((r) => r.userAgent === "curl/8.4.0" && r.label === "curl")
    && !st.agents.unmatched.some((r) => r.label === "(no user-agent)") && st.agents.topN === 20, `agents.unmatched lists the non-browser user-agents no entry matches, most first: the one the list missed leads (${st.agents.unmatched.map((r) => r.count).join(",")})`);
  ok(!JSON.stringify(st.agents).includes("Macintosh") && !JSON.stringify(st).includes("1.2.3.4") && !/"\/x"/.test(JSON.stringify(st)), "a browser's user-agent is not recorded, and the stats hold no address and no path");
  ok(JSON.stringify(Object.keys(st.agents)) === '["charged","paid","split","days","notCharged","known","unmatched","unmatchedOther","topN"]' && st.agents.unmatched.every((r) => Object.keys(r).join() === "label,userAgent,count"), "the agents object is counts by name and nothing else");
  // When charging, the same counts are kept.
  g = createTollbooth({ powDifficulty: 8 });
  hit(g, "GPTBot/1.2"); hit(g, metaUA);
  ok(g.stats().agents.charged.GPTBot === 1 && g.stats().agents.unmatched[0]?.userAgent === metaUA && g.stats().charged === 1, "the counts are kept when the gate charges too");

  // A user-agent is the client's own word: cleaned, cut, and the map bounded.
  g = createTollbooth({ observe: true });
  hit(g, "evil\u0000\u0007\r\n\u001b[31m<script>alert(1)</script>\u00e9\u202e tool");
  const dirty = g.stats().agents.unmatched[0].userAgent;
  ok(dirty === "evil[31m<script>alert(1)</script> tool" && !/[^\x20-\x7e]/.test(dirty), `control characters and everything outside printable ASCII are dropped (${JSON.stringify(dirty)})`);
  hit(g, `long-agent/${"A".repeat(5000)}`);
  const longest = Math.max(...g.stats().agents.unmatched.map((r) => r.userAgent.length));
  ok(longest === 123 && g.stats().agents.unmatched.some((r) => r.userAgent.endsWith("...")), `a long user-agent is cut to 120 characters and marked (${longest})`);
  g = createTollbooth({ observe: true });
  for (let i = 0; i < 40; i++) hit(g, "steady-crawler/2.0");
  for (let i = 0; i < 5000; i++) hit(g, `flood-${i}-${"x".repeat(80)}/1.0`);
  for (let i = 0; i < 10; i++) hit(g, "steady-crawler/2.0");
  st = g.stats();
  const shownTotal = st.agents.unmatched.reduce((n, r) => n + r.count, 0);
  ok(st.agents.unmatched.length === 20 && st.agents.unmatched[0].userAgent === "steady-crawler/2.0" && st.agents.unmatched[0].count === 50 && shownTotal + st.agents.unmatchedOther === 5050,
    `5,000 invented user-agents: 20 rows shown, the real heavy crawler still first with its full count, every other request counted in unmatchedOther (${st.agents.unmatchedOther})`);
  const tally = createAgentTally();
  for (let i = 0; i < 50_000; i++) tally.add("unmatched", `u-${i}`);
  for (let i = 0; i < 5000; i++) { tally.add("charged", `c-${i}`); tally.add("notCharged", `n-${i}`); }
  const full = tally.snapshot(100);
  ok(JSON.stringify(tally.held()) === '{"paid":0,"charged":600,"notCharged":600,"known":0,"unmatched":200}' && full.unmatched.length === 100 && full.unmatched.length + full.unmatchedOther === 50_000 && Object.keys(full.charged).length === 600 && Object.keys(full.notCharged).length === 600,
    "the tally's maps stop growing: 200 unmatched names held (100 shown at most), 600 listed names");
  ok(cleanAgentText("  a \t  b  ") === "a b" && cleanAgentText(null) === "" && cleanAgentText({ toString() { return "x\ny"; } }) === "xy", "names are cleaned whatever is passed in");
  ok(isNonBrowserAgent("curl/8") && isNonBrowserAgent("") && isNonBrowserAgent("Mozilla/5.0 (compatible; SomeBot/1.0; +https://x.test)") && !isNonBrowserAgent(humanUA), "a non-browser reading: no Mozilla/5.0, or a browser-like string that names a bot or a contact URL");

  // agentTopN: the list's size, 0 keeps no unmatched text at all.
  ok(agentTopN(undefined) === 20 && agentTopN("5") === 5 && agentTopN("0") === 0 && agentTopN("500") === 100 && agentTopN("-3") === 20 && agentTopN("abc") === 20, "agentTopN: default 20, 0 to 100, an unreadable value reads as the default");
  g = createTollbooth({ observe: true, agentTopN: 2 });
  for (const [u, n] of [["a-tool/1", 3], ["b-tool/1", 2], ["c-tool/1", 1]]) for (let i = 0; i < n; i++) hit(g, u);
  ok(g.stats().agents.unmatched.length === 2 && g.stats().agents.unmatchedOther === 1 && g.stats().agents.topN === 2, "agentTopN: 2 shows two rows and counts the rest");
  g = createTollbooth({ observe: true, agentTopN: 0 });
  hit(g, "a-tool/1"); hit(g, "GPTBot/1.2");
  ok(g.stats().agents.unmatched.length === 0 && g.stats().agents.unmatchedOther === 0 && g.stats().agents.charged.GPTBot === 1, "agentTopN: 0 keeps no unmatched user-agent, and still counts listed agents");
  const savedTop = process.env.TOLLBOOTH_AGENT_TOP_N;
  try { process.env.TOLLBOOTH_AGENT_TOP_N = "1"; g = createTollbooth({ observe: true }); hit(g, "a-tool/1"); hit(g, "b-tool/1"); ok(g.stats().agents.unmatched.length === 1, "TOLLBOOTH_AGENT_TOP_N is read from the environment"); }
  finally { if (savedTop === undefined) delete process.env.TOLLBOOTH_AGENT_TOP_N; else process.env.TOLLBOOTH_AGENT_TOP_N = savedTop; }

  // The page escapes every name.
  const hostile = { charged: { "<b>x</b>": 2 }, notCharged: { "a&b": "7<script>" }, unmatched: [{ userAgent: "<img src=x onerror=alert(1)>\"'`", count: "3" }, null, { userAgent: 5 }], unmatchedOther: "<i>", topN: "<u>" };
  const page = agentsHtml(hostile);
  ok(!/<img|<b>|<script|<i>|<u>|onerror=alert\(1\)>/.test(page) && page.includes("&#60;img src&#61;x onerror&#61;alert(1)&#62;") && page.includes("&#60;b&#62;x&#60;&#47;b&#62;") && />3<\/td>/.test(page) && />0<\/td>/.test(page),
    "agentsHtml escapes every name and coerces every count, so hostile stats cannot write markup");
  ok(escapeHtml("<a href='x'>&\"`=/") === "&#60;a href&#61;&#39;x&#39;&#62;&#38;&#34;&#96;&#61;&#47;" && agentsHtml(undefined).includes("none yet") && agentsHtml("x").includes("none yet"), "escapeHtml covers the characters markup needs; no agents renders as empty tables");
  const dash = dashboardHtml();
  ok(dash.includes('id="agents"') && dash.includes("function agentsHtml(") && dash.includes("function escapeHtml(") && dash.includes("agentsHtml(s.agents)") && (dash.match(/<\/script>/g) || []).length === 1,
    "the dashboard carries the agents panel and the two functions that render it");
  let parses = true;
  try { new Function(dash.slice(dash.indexOf("<script>") + 8, dash.lastIndexOf("</script>"))); } catch { parses = false; }
  ok(parses, "the dashboard's script parses");

  // A sink that keeps the counts itself (Cloudflare KV): two isolates, one view.
  const kvData = new Map();
  const kv = { put: async (k, v) => { kvData.set(k, v); }, get: async (k) => kvData.get(k) ?? null, list: async ({ prefix }) => ({ keys: [...kvData.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }) };
  const iso1 = createTollbooth({ observe: true, statsSink: kvStatsSink(kv) });
  const iso2 = createTollbooth({ observe: true, statsSink: kvStatsSink(kv) });
  hit(iso1, "GPTBot/1.2"); hit(iso1, metaUA); await iso1.flush();
  hit(iso2, "GPTBot/1.2"); hit(iso2, metaUA); hit(iso2, "curl/8.4.0"); await iso2.flush();
  kvData.set("tb:stats:default:hostile", JSON.stringify({ requests: 1, "agent:u:<script>\u0000bad</script>": 9, "agent:c:GPTBot": "x", "agent:z:nope": 4, ["agent:u:" + "y".repeat(400)]: 5, _ts: Date.now() }));
  const snap = await iso1.snapshot();
  ok(snap.requests === 6 && snap.agents.charged.GPTBot === 2 && snap.agents.unmatched.find((r) => r.userAgent === metaUA)?.count === 2 && snap.agents.unmatched.find((r) => r.userAgent === "curl/8.4.0")?.count === 1,
    `kvStatsSink: the per-agent counts are summed across isolates (${JSON.stringify(snap.agents.charged)})`);
  ok(snap.agents.unmatched.find((r) => r.count === 9)?.userAgent === "<script>bad</script>" && !snap.agents.unmatched.some((r) => r.userAgent.length > 123) && !("nope" in snap.agents.charged),
    "kvStatsSink: a hostile record is cleaned and bounded as it is read (control characters out, over-long and unknown fields dropped)");
  ok(iso1.stats().agents.charged.GPTBot === 1, "stats() stays this process's own view");
  // A sink that does not keep them (an HTTP collector): this process's tally.
  const posted = [];
  const httpGate = createTollbooth({ observe: true, statsSink: httpStatsSink("https://collector.example/s", { fetchImpl: async (_u, init) => { if (init?.method === "POST") posted.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ requests: 1, agents: { charged: { "<x>": 1 } } }) }; } }) });
  hit(httpGate, "GPTBot/1.2"); await httpGate.flush();
  const httpSnap2 = await httpGate.snapshot();
  ok(httpSnap2.agents.charged.GPTBot === 1 && !("<x>" in httpSnap2.agents.charged) && posted.every((b) => Object.keys(b.incr).every((k) => !k.startsWith("agent:"))),
    "httpStatsSink: no agent field is sent to the collector, and the snapshot carries this process's own counts");
  const lim = limitAgents({ charged: { ok: 2, "bad\u0001": "3" }, unmatched: [{ userAgent: "a", count: 2 }, { userAgent: "b", count: 1 }], unmatchedOther: 4 }, 1);
  ok(lim.unmatched.length === 1 && lim.unmatchedOther === 5 && lim.charged.bad === 3, "limitAgents cleans an agents object and cuts it to the list size");
}

// --- the stock Worker and the Next.js template say proof-of-work only, everywhere ---
{
  const { readFileSync: rf } = await import("node:fs");
  const { runInit } = await import("./init.js");
  const read = (p) => rf(new URL(p, import.meta.url), "utf8");
  const cf = read("./deploy/cloudflare/README.md"), toml = read("./deploy/cloudflare/wrangler.toml"), workerSrc = read("./worker.js");
  const nextReadme = read("./deploy/nextjs/README.md"), nextMw = read("./deploy/nextjs/middleware.js"), readme = read("./REFERENCE.md");
  const flat = (t) => t.replace(/^[ \t]*(?:#|\/\/|>)[ \t]?/gm, "").replace(/\s+/g, " ");
  for (const [name, text] of [["deploy/cloudflare/README.md", cf], ["deploy/cloudflare/wrangler.toml", toml], ["worker.js", workerSrc], ["deploy/nextjs/README.md", nextReadme], ["deploy/nextjs/middleware.js", nextMw]]) {
    ok(/proof-of-work only/i.test(flat(text)), `${name} says proof-of-work only`);
    ok(!/USDC via x402|pay \(USDC|advertise[sd]? a USDC|advertises USDC|both rails|settled to your own wallet/i.test(flat(text)), `${name} does not say the template takes USDC or quotes a price`);
  }
  ok(!/^\s*TOLLBOOTH_(PAYTO|PRICE|NETWORK|ASSET|FACILITATOR_URL)\s*=/m.test(toml) && !/payTo: process\.env/.test(nextMw) && !/payTo: env\.TOLLBOOTH_PAYTO/.test(workerSrc),
    "the wrangler template sets no payment variable, and neither template passes a payTo to the gate");
  ok(/stock Cloudflare Worker and the Next\.js template are proof-of-work only/.test(flat(readme)) && !/TOLLBOOTH_PAYTO\s*=\s*"0xYourWallet"\s*# optional: advertise a USDC/.test(readme),
    "the package README says it in the edge section and its wrangler snippet sets no payTo");
  const withPay = runInit(["--payto", "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "--facilitator", "https://f.example"], { write: () => {}, exists: () => false }).lines.join("\n");
  const without = runInit([], { write: () => {}, exists: () => false }).lines.join("\n");
  ok(/Node proxy/.test(withPay) && /stock Cloudflare Worker and the Next\.js template are proof-of-work only and take no USDC/.test(withPay) && !/Cloudflare/.test(without),
    "init with a payTo says the file is for the Node proxy and that the stock Worker takes no USDC");
}

// --- a plain node:http server (no Express) -----------------------------------
// The gate writes its own answers with Node's response API, so it mounts on
// http.createServer with no proxy hop. Driven over real sockets: a browser is
// served, a listed crawler gets the 402 as JSON, and a solved proof-of-work
// unlocks the page.
{
  const http = await import("node:http");
  const lzb = (buf) => { let n = 0; for (const b of buf) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; };
  const solveOf = (pw) => { let n = 0; while (lzb(createHash("sha256").update(`${pw.challenge}:${n}`).digest()) < pw.difficulty) n++; return `${pw.token}:${n}`; };
  const g = createTollbooth({ powDifficulty: 8 });
  const server = http.createServer((req, res) => g(req, res, () => { res.setHeader("Content-Type", "text/plain"); res.end("the article"); }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let r = await fetch(`${base}/a?b=1`, { headers: { "user-agent": humanUA, accept: "text/html" } });
  ok(r.status === 200 && (await r.text()) === "the article", "node:http: a browser request reaches the site's own handler");
  r = await fetch(`${base}/a?b=1`, { headers: { "user-agent": botUA } });
  const quote = await r.json();
  ok(r.status === 402 && /^application\/json/.test(r.headers.get("content-type") || "") && quote.error === "Payment Required" && quote.proofOfWork?.token,
    `node:http: a listed crawler gets the 402 as JSON with a proof-of-work challenge (${r.status}, ${r.headers.get("content-type")})`);
  r = await fetch(`${base}/a?b=1`, { headers: { "user-agent": botUA, "x-pow-solution": solveOf(quote.proofOfWork) } });
  ok(r.status === 200 && r.headers.get("x-tollbooth-paid") === "pow" && (await r.text()) === "the article", "node:http: a solved proof-of-work unlocks the page");
  ok(g.stats().charged === 1 && g.stats().powSolved === 1 && g.stats().freeAllowed === 1, "node:http: the counters read one charged, one solved, one free");
  await new Promise((r2) => server.close(r2));

  // An x402-style middleware (it reads req.header / req.path and answers with
  // res.status().json()) under node:http: its 402 becomes the gate's 402, and
  // a request it takes reaches the handler.
  const seen = [];
  const mw = (req, res, next) => {
    seen.push({ path: req.path, q: req.query?.b, proto: req.protocol, orig: req.originalUrl });
    if (req.header("payment-signature") !== "good") { res.setHeader("PAYMENT-REQUIRED", "e30="); return res.status(402).json({}); }
    const end = res.end.bind(res);
    res.end = (...a) => { res.setHeader("PAYMENT-RESPONSE", req.query?.b === "silent" ? "e30=" : "eyJzdWNjZXNzIjp0cnVlfQ=="); return end(...a); }; // {"success":true}: settles after the handler, as the stock middleware does
    return next();
  };
  const g2 = createTollbooth({ powDifficulty: 8, payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", x402: mw, mpp: false });
  const server2 = http.createServer((req, res) => g2(req, res, () => res.end("paid page")));
  await new Promise((r2) => server2.listen(0, "127.0.0.1", r2));
  const base2 = `http://127.0.0.1:${server2.address().port}`;
  r = await fetch(`${base2}/p/q?b=7`, { headers: { "user-agent": botUA } });
  const q2 = await r.json();
  ok(r.status === 402 && r.headers.get("payment-required") === "e30=" && q2.accepts?.[0]?.payTo && q2.proofOfWork?.token,
    "node:http + x402: the middleware's 402 is answered as the gate's 402, its PAYMENT-REQUIRED header kept");
  ok(seen[0]?.path === "/p/q" && seen[0]?.q === "7" && seen[0]?.proto === "https" && seen[0]?.orig === "/p/q?b=7", `node:http + x402: the middleware reads path, query, protocol and originalUrl (${JSON.stringify(seen[0])})`);
  r = await fetch(`${base2}/p/q?b=7`, { headers: { "user-agent": botUA, "payment-signature": "good" } });
  ok(r.status === 200 && r.headers.get("x-tollbooth-paid") === "x402" && (await r.text()) === "paid page" && g2.stats().x402Paid === 1, "node:http + x402: a payment the middleware takes is served and counted");
  r = await fetch(`${base2}/p/q?b=silent`, { headers: { "user-agent": botUA, "payment-signature": "good" } });
  ok(r.status === 200 && r.headers.get("x-tollbooth-paid") === null && g2.stats().x402Paid === 1 && g2.stats().outcomeUnknown === 1, "node:http + x402: one whose settlement is not reported is served, not marked paid, and counted as not known");
  await new Promise((r2) => server2.close(r2));

  // A payment middleware that hangs, or that writes its own answer and never
  // calls back: a time limit answers for the first, and must leave the second
  // alone (a throw in that timer would end the owner's process).
  const silence = console.warn; console.warn = () => {};
  const slowMw = (req, res, next) => {
    if (req.path === "/own") { res.statusCode = 403; res.end("the middleware's own page"); return new Promise(() => {}); }
    if (req.path === "/through") { const end = res.end.bind(res); res.end = (...a) => { res.setHeader("PAYMENT-RESPONSE", "e30="); return end(...a); }; next(); return new Promise(() => {}); }
    return new Promise(() => {});
  };
  const g3 = createTollbooth({ powDifficulty: 8, payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", x402: slowMw, mpp: false, verifyTimeoutMs: 60, settleTimeoutMs: 60 });
  const server3 = http.createServer((req, res) => g3(req, res, () => res.end("paid page")));
  await new Promise((r2) => server3.listen(0, "127.0.0.1", r2));
  const base3 = `http://127.0.0.1:${server3.address().port}`;
  const paidReq = (path) => fetch(`${base3}${path}`, { headers: { "user-agent": botUA, "payment-signature": `p${path}` } });
  r = await paidReq("/hang");
  const hung = await r.json();
  ok(r.status === 503 && hung.charged === false && r.headers.get("retry-after") === "30", "node:http: a payment middleware that never answers is a 503, not charged, within the time limit");
  r = await fetch(`${base3}/hang2`, { headers: { "user-agent": botUA } });
  ok(r.status === 402 && r.headers.get("cache-control") === "no-store" && (await r.json()).proofOfWork?.token, "node:http: and a crawler with no payment still gets the 402 with its proof-of-work");
  const own = await paidReq("/own"), through = await paidReq("/through");
  await new Promise((r2) => setTimeout(r2, 150));
  ok(own.status === 403 && through.status === 200 && (await fetch(`${base3}/x`, { headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/143.0.0.0 Safari/537.36", accept: "text/html" } })).status === 200,
    "node:http: an answer already sent is left alone when the time limit passes, and the process runs on");
  console.warn = silence;
  server3.closeAllConnections(); await new Promise((r2) => server3.close(r2));
}

// --- strict mode: who is free, and values the gate refuses ---
{
  const { mockReq, run } = helpers();
  const g = createTollbooth({ powDifficulty: 8, mode: "strict" });
  const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
  const st = (h, gate = g) => (run(gate, mockReq(h)).nexted ? 200 : 402);
  ok([{ accept: "text/html" }, { accept: "text/css,*/*;q=0.1" }, { accept: "image/avif,image/webp,*/*" }, { accept: "*/*", "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" }, { accept: "*/*", "sec-fetch-mode": "no-cors" }].every((h) => st({ "user-agent": CHROME, ...h }) === 200),
    "strict: a browser's page, style sheet, image, script and fetch requests are free");
  ok(["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "facebookexternalhit/1.1", "Twitterbot/1.0", "Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)", "Mozilla/5.0 (compatible; Claude-User/1.0)"].every((ua) => st({ "user-agent": ua, accept: "*/*" }) === 200),
    "strict: search engines, link previews, monitors and an assistant fetching for a person are free");
  ok(["GPTBot/1.2", "curl/8.7.1", "Feedly/1.0", ""].every((ua) => st({ "user-agent": ua, accept: "*/*" }) === 402) && st({ "user-agent": CHROME, accept: "*/*" }) === 402, "strict: AI crawlers, scripts, feed readers, no user agent, and a browser's name alone are charged");
  ok(st({ "user-agent": "Googlebot/2.1" }, createTollbooth({ powDifficulty: 8, mode: "strict", chargeAgents: "Googlebot", chargeKnownFree: true })) === 402, "strict: one of them the owner lists is charged");
  const { whoPays, whoIsWho, AI_BOTS } = await import("./bots.js");
  const { notAWallet } = await import("./settings.js"), { checksumAddress } = await import("./keccak.js");
  ok(AI_BOTS.every((a) => { try { createTollbooth({ powDifficulty: 8, chargeAgents: a }); return true; } catch { return false; } }), "every agent the gate itself lists can be named in chargeAgents");
  const start = (o) => { const x = createTollbooth({ powDifficulty: 8, ...o }); return whoIsWho({ agents: x.agents, charges: (headers) => x.shouldCharge({ method: "GET", url: "/a", headers }) }); };
  const wide = start({ chargeAgents: "bot", chargeKnownFree: true });
  ok(/some search engines \(Googlebot, bingbot/.test(wide.pays) && /some link previews \(Slackbot/.test(wide.pays) && !/, search engines/.test(wide.free) && /other search engines/.test(wide.free), `the start line is read off the rules: ${wide.pays.slice(0, 160)}`);
  ok(/ChatGPT-User/.test(start({ chargeAgents: "ChatGPT-User" }).pays) && /assistants/.test(start({ preset: "all" }).pays) && start({ mode: "all" }).free === "nobody" && start({ mode: "all", freeAgents: "Googlebot" }).free === "the agents you named (Googlebot)", "so it says it when one assistant pays, when all do, and when everyone does");
  ok(createTollbooth({ powDifficulty: 8, botUserAgents: ["bot"] }).stats().notices.some((x) => /search engines \(Googlebot/.test(x)), "a list of the owner's own that holds them is taken, and said");
  ok(notAWallet("0x20c0000000000000000000000000000000000123") && notAWallet("0xffffffffffffffffffffffffffffffffffffffff") && notAWallet("0x0000000000000000000000000000000000000001") && !notAWallet("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"), "token contracts and burn addresses are no wallets, and a wallet is one");
  ok(checksumAddress("0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42") === "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42" && checksumAddress("0xdac17f958d2ee523a2206206994597c13d831ec7") === "0xdAC17F958D2ee523a2206206994597C13D831ec7", "control: two of those addresses, against their published spelling");
  ok(/not a browser/.test(whoPays("strict")) && /EVERY client, people/.test(whoPays("all")) && whoPays("bots") === "AI bots", "the start line says who each mode charges");
  const cubot = createTollbooth({ observe: true });
  run(cubot, mockReq({ "user-agent": "Mozilla/5.0 (Linux; Android 13; CUBOT P80) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36", accept: "text/html" }));
  ok(cubot.stats().agents.unmatched.length === 0, "a CUBOT phone's browser is not listed as a non-browser");
  const why = (o) => { try { createTollbooth(o); return ""; } catch (e) { return e.message; } };
  for (const [o, form] of [[{ chargeAgents: "Mozilla" }, /people/], [{ chargeAgents: ["Safari"] }, /people/], [{ botUserAgents: ["Chrome"] }, /people/], [{ chargeAgents: "bot" }, /search engines \(Googlebot.*link previews.*TOLLBOOTH_CHARGE_KNOWN_FREE=true/], [{ chargeAgents: "Slackbot" }, /link previews \(Slackbot/], [{ chargeAgents: "google.com" }, /Googlebot/], [{ payTo: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, /token \(USDC\)/], [{ payTo: "0x000000000000000000000000000000000000dEaD" }, /burn address/], [{ price: "abc" }, /price/i], [{ payTo: "0xYourWallet" }, /payTo/], [{ powDifficulty: 60 }, /powDifficulty/], [{ mode: "observe" }, /mode/]])
    ok(form.test(why(o)), `createTollbooth(${JSON.stringify(o)}) is an error with the right form (${why(o).slice(0, 140)})`);
}
function helpers() {
  const mockReq = (headers) => ({ method: "GET", url: "/a", originalUrl: "/a", protocol: "https", headers: { host: "h.test", ...headers }, get(n) { return this.headers[n.toLowerCase()]; } });
  const run = (gate, req) => {
    const out = { nexted: false, status: 200, headers: {} };
    const res = { status(c) { out.status = c; return this; }, json() { return this; }, send() { return this; }, setHeader(k, v) { out.headers[k.toLowerCase()] = v; return this; }, getHeader() {}, removeHeader() { return this; }, getHeaders() { return {}; } };
    gate(req, res, () => { out.nexted = true; });
    return out;
  };
  return { mockReq, run };
}

// --- the demo the README names ships in the package and runs ---
{
  const { spawnSync } = await import("node:child_process");
  const { readFileSync: rf } = await import("node:fs");
  const d = spawnSync(process.execPath, [(await import("node:url")).fileURLToPath(new URL("./demo.js", import.meta.url))], { encoding: "utf8", timeout: 60_000 });
  ok(d.status === 0 && /paid via pow/.test(d.stdout) && JSON.parse(rf(new URL("./package.json", import.meta.url), "utf8")).files.includes("demo.js") && /node node_modules\/agent402-tollbooth\/demo\.js/.test(rf(new URL("./REFERENCE.md", import.meta.url), "utf8")),
    `demo.js is in the package and runs end to end (exit ${d.status}: ${String(d.stderr).slice(0, 200)})`);
  ok(d.stderr === "", `the demo opens with no warning about its own setup (${String(d.stderr).slice(0, 200)})`);
}

// --- the Next.js template: every TOLLBOOTH_ name reaches the gate, and the dashboard folder is one Next serves ---
{
  const { readFileSync: rf } = await import("node:fs");
  const t = rf(new URL("./deploy/nextjs/middleware.js", import.meta.url), "utf8");
  const readmes = t + rf(new URL("./deploy/nextjs/README.md", import.meta.url), "utf8") + rf(new URL("./REFERENCE.md", import.meta.url), "utf8");
  ok(/\.\.\.process\.env/.test(t) && /app\/%5F_tollbooth\/route\.js/.test(t) && !/app\/__tollbooth\/(stats|page|route)/.test(readmes), "Next.js template: a misspelt setting is seen, and the dashboard folder is app/%5F_tollbooth everywhere");
}

// --- the CommonJS example: a dynamic import of the ES module, on node:http ---
{
  const { spawn } = await import("node:child_process");
  const here = (await import("node:url")).fileURLToPath(new URL(".", import.meta.url));
  const { readFileSync: rf } = await import("node:fs");
  const pkg = JSON.parse(rf(new URL("./package.json", import.meta.url), "utf8"));
  const src = rf(new URL("./example-http.cjs", import.meta.url), "utf8");
  ok(pkg.files.includes("example-http.cjs") && /require\("node:http"\)/.test(src) && /await import\("agent402-tollbooth"\)/.test(src) && !/express/i.test(src.replace(/no Express/g, "")),
    "example-http.cjs ships in the package, is CommonJS on node:http, and loads the package by name through a dynamic import call");
  const child = spawn(process.execPath, ["example-http.cjs"], { cwd: here, env: { PATH: process.env.PATH, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stderr.on("data", (c) => { err += c; });
  const port = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 15000);
    child.stdout.on("data", (c) => { out += c; const m = out.match(/on :(\d+)/); if (m) { clearTimeout(t); resolve(Number(m[1])); } });
    child.on("exit", () => { clearTimeout(t); resolve(null); });
  });
  ok(Number.isInteger(port) && port > 0, `the CommonJS example starts and prints its port (${port}; ${err.slice(0, 200)})`);
  let human = 0, bot = 0, botBody = null;
  if (port) {
    human = (await fetch(`http://127.0.0.1:${port}/article`, { headers: { "user-agent": humanUA } })).status;
    const rb = await fetch(`http://127.0.0.1:${port}/article`, { headers: { "user-agent": "ClaudeBot/1.0" } });
    bot = rb.status; botBody = await rb.json().catch(() => null);
  }
  child.kill();
  ok(human === 200 && bot === 402 && Boolean(botBody?.proofOfWork?.token), `the CommonJS example serves a browser and answers a listed crawler 402 with a proof-of-work (${human}, ${bot})`);
}

// ---- 2.29.15 first-use findings (Node gate) ----------------------------------
{
  const { default: express } = await import("express");
  const { mkdtempSync, readFileSync, writeFileSync, rmSync, statSync, readdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const mod = await import("./index.js");
  const { describe402 } = await import("./edge.js");
  const { SETTINGS, KNOWN_ENV, settingsHelp, nearestName } = await import("./settings.js");
  const gpt = "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)";
  const at = (g, url, headers = { "user-agent": gpt }, method = "GET") => run(g, { ...mockReq(headers, url), method });
  const silent = (fn) => { const o = { w: console.warn, e: console.error }; const logged = []; console.warn = (...a) => logged.push(a.join(" ")); console.error = (...a) => logged.push(a.join(" ")); try { return { value: fn(), logged }; } finally { console.warn = o.w; console.error = o.e; } };

  // robots.txt and the other discovery files are free for every client, in every mode.
  const freeOnes = ["/robots.txt", "/sitemap.xml", "/sitemap_index.xml", "/news-sitemap.xml.gz", "/.well-known/security.txt", "/.well-known/agent-card.json", "/favicon.ico", "/ads.txt", "/app-ads.txt", "/security.txt", "/llms.txt", "/llms-full.txt"];
  for (const mode of ["bots", "strict", "all"]) {
    const g = createTollbooth({ mode, powDifficulty: 8 });
    ok(freeOnes.every((u) => at(g, u).nexted === true) && at(g, "/articles/one").status === 402 && at(g, "/robots.txt", { "user-agent": gpt }, "HEAD").nexted === true,
      `mode ${mode}: a charged crawler reads robots.txt, sitemaps, /.well-known/ and the like free, and still pays for an article`);
    ok(at(g, "/robots.txt", { "user-agent": gpt }, "POST").status === 402 && ["/x/robots.txt", "/robots.txt/more", "/.well-known/%2e%2e/articles/one", "/.well-known/../articles/one", "/.well-known/", "/sitemap.xml/../articles/one",
      "/robots.txt?x=1", "/robots.txt?rest_route=/wp/v2/posts", "/llms.txt?p=1", "/.well-known/x?pagename=premium", "/.well-known/x&p=1", "/.well-known/index.php/articles/one", "/.well-known/a.php", "/.well-known/x;/articles/one", "/.well-known/x%2f..%2farticles", "/.well-known//articles/one", "/robots.txt#/articles/one"].every((u) => at(g, u).status === 402),
      `mode ${mode}: only GET and HEAD of the listed paths are free; a path dressed up to look like one is charged`);
  }
  {
    const g = createTollbooth({ powDifficulty: 8 }), as = (more) => at(g, "/robots.txt", { "user-agent": gpt, ...more });
    ok([{ "x-http-method-override": "POST" }, { "x-method-override": "delete" }, { "x-original-url": "/articles/one" }, { "x-rewrite-url": "https://site.test/articles/one" }, { "x-forwarded-uri": "/robots.txt?p=1" }].every((h) => as(h).status === 402), "a free path with a header that names another method or address is charged");
    ok([{ x_rewrite_url: "/a" }, { "x-original_url": "/a" }, { x_http_method_override: "POST" }, { "x-original-uri": "/articles/one" }, { "x-original-uri": "/a.php/robots.txt" }, { "x-original-uri": "/a/robots.txt?p=1" }, { "x-forwarded-uri": "/arobots.txt" }, { "x-original-url": "/pre/robots.txt" }].every((h) => as(h).nexted === false), "nor under a name written with underscores, nor one that names another file");
    ok([{ "x-original-uri": "/pre/robots.txt" }, { "x-forwarded-uri": "https://site.test/a/b/robots.txt" }, { x_original_uri: "/robots.txt" }].every((h) => as(h).nexted === true), "a proxy that takes a folder off the address and notes the whole one changes nothing");
    ok([{ "x-http-method-override": "GET" }, { "x-original-url": "/robots.txt" }, { "x-forwarded-uri": "/robots.txt" }, { "x-original-uri": "https://site.test/robots.txt" }].every((h) => as(h).nexted === true), "one that says what the request says changes nothing, as a proxy in front adds it");
    ok(["Mozilla/5.0 (compatible; Googlebot/2.1)", "Slackbot-LinkExpanding 1.0", humanUA].every((ua) => at(g, "/robots.txt?p=1", { "user-agent": ua, accept: "text/html" }).nexted === true), "with a query, search engines, previews and people still read it free, by who they are");
  }
  let g = createTollbooth({ freePaths: "off", powDifficulty: 8 });
  ok(at(g, "/robots.txt").status === 402 && g.freePaths.length === 0, 'freePaths: "off" charges robots.txt as before this release');
  g = createTollbooth({ freePaths: ["/feeds/*", "/humans.txt"], powDifficulty: 8 });
  ok(at(g, "/feeds/all.xml").nexted && at(g, "/humans.txt").nexted && at(g, "/robots.txt").status === 402 && at(g, "/feeds/a/b").nexted && at(g, "/feeds").status === 402 && at(g, "/feedsx/a").status === 402, "a freePaths list of your own replaces the default; a folder entry covers what is under the folder");
  process.env.TOLLBOOTH_FREE_PATHS = "/robots.txt, /open/*";
  g = createTollbooth({ powDifficulty: 8 });
  delete process.env.TOLLBOOTH_FREE_PATHS;
  ok(at(g, "/open/x").nexted && at(g, "/llms.txt").status === 402 && g.freePaths.join() === "/robots.txt,/open/*", "TOLLBOOTH_FREE_PATHS is the same setting from the environment");
  const refusedPaths = ["/*", "robots.txt", "/a/../b", "/a%2fb"].map((v) => { try { createTollbooth({ freePaths: [v] }); return null; } catch (e) { return e.message; } });
  ok(refusedPaths.every(Boolean) && /every path free/.test(refusedPaths[0]), 'a free path that is not a plain path is refused at start, and so is "/*" alone');
  g = createTollbooth({ free: () => false, charge: () => true, powDifficulty: 8 });
  ok(at(g, "/robots.txt").nexted === true, "free paths are read before a charge() of your own");
  g = createTollbooth({ observe: true });
  const obs = at(g, "/robots.txt");
  ok(obs.nexted && !obs.hdrs["X-Tollbooth-Observed"] && g.stats().wouldCharge === 0, "in observe mode a free path is not counted as would-charge");
  ok(mod.DEFAULT_FREE_PATHS.includes("/robots.txt") && mod.makeFreePathMatcher(mod.parseFreePaths())("/wp-sitemap-posts-post-1.xml") && mod.parseFreePaths("none").length === 0, "the free-path helpers are exported");

  // The 402 says what this gate takes.
  g = createTollbooth({ powDifficulty: 8 });
  let body = at(g, "/a").body;
  ok(body.accepts.length === 0 && !/USDC|x402/.test(body.message) && /proof-of-work/.test(body.message) && body.message === describe402({ pow: true, paid: false }), `a proof-of-work only gate names no payment in its 402 (${body.message})`);
  const paidGate = silent(() => createTollbooth({ payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", powDifficulty: 8, verifyX402: async () => false })).value;
  body = at(paidGate, "/a").body;
  ok(/pay in USDC via x402 or by solving a proof-of-work/.test(body.message) && body.accepts.length === 1, "a gate that takes both says both, as before");
  ok(createTollbooth({ message: "my words" }) && at(createTollbooth({ message: "my words", powDifficulty: 8 }), "/a").body.message === "my words", "a message of your own is sent as written");

  // paymentRequired: the explicit strictness setting; the default is unchanged.
  ok(paidGate.paymentRequired === false && paidGate.rails.pow === true && Boolean(at(paidGate, "/a").body.proofOfWork), "default: a charged client is offered the proof-of-work beside the price (unchanged)");
  const mustPay = silent(() => createTollbooth({ payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", paymentRequired: true, verifyX402: async () => false })).value;
  body = at(mustPay, "/a").body;
  ok(mustPay.paymentRequired === true && mustPay.rails.pow === false && !body.proofOfWork && /payment is required/i.test(body.message) && body.accepts.length === 1, "paymentRequired: true offers no proof-of-work: a charged client must pay");
  ok(at(mustPay, "/a", { "user-agent": gpt, "x-pow-solution": "a.b.c:1" }).status === 402, "paymentRequired: a proof-of-work solution is not accepted");
  let err = "";
  const nothing = silent(() => createTollbooth({ paymentRequired: true }));
  ok(nothing.logged.some((l) => /payment is required/.test(l) && /nothing here can take a payment/.test(l)) && at(nothing.value, "/a", { "user-agent": humanUA, accept: "text/html" }).nexted === true,
    "paymentRequired with nothing that takes a payment is a loud warning at start, and people are served as before");
  process.env.TOLLBOOTH_PAYMENT_REQUIRED = "ture";
  try { err = ""; createTollbooth({}); } catch (e) { err = e.message; }
  delete process.env.TOLLBOOTH_PAYMENT_REQUIRED;
  ok(/TOLLBOOTH_PAYMENT_REQUIRED/.test(err) && /true or false/.test(err), "an on/off setting that is no on or off word is an error, never a silent off");
  for (const [word, on] of [["true", true], ["1", true], ["Yes", true], ["on", true], ["false", false], ["0", false], ["no", false], ["off", false], ["", true]]) {
    process.env.TOLLBOOTH_OBSERVE = word;
    const g = silent(() => createTollbooth({})).value;
    delete process.env.TOLLBOOTH_OBSERVE;
    const charged = at(g, "/a", { "user-agent": gpt }).status === 402;
    ok(charged === !on, `TOLLBOOTH_OBSERVE=${JSON.stringify(word)} reads as ${on ? "on (a crawler is counted, not charged)" : "off (a crawler is charged)"}`);
  }

  // A misspelt option or setting is an error with the nearest name.
  try { err = ""; createTollbooth({ observ: true }); } catch (e) { err = e.message; }
  ok(/unknown option observ \(did you mean observe\?\)/.test(err) && /allowUnknown/.test(err), `a misspelt option is an error that names the nearest one (${err.slice(0, 100)})`);
  process.env.TOLLBOOTH_OBSERV = "true";
  try { err = ""; createTollbooth({}); } catch (e) { err = e.message; }
  ok(/TOLLBOOTH_OBSERV \(did you mean TOLLBOOTH_OBSERVE\?\)/.test(err), "a TOLLBOOTH_ variable one letter from a real setting is an error in the library");
  const lenient = silent(() => createTollbooth({ allowUnknown: true, observ: true }));
  ok(typeof lenient.value === "function" && lenient.value.observe === false && lenient.logged.some((l) => /observ/.test(l)), "allowUnknown: true starts anyway and warns");
  delete process.env.TOLLBOOTH_OBSERV;
  process.env.TOLLBOOTH_MY_APP_THING = "1";
  const own = silent(() => createTollbooth({}));
  delete process.env.TOLLBOOTH_MY_APP_THING;
  ok(typeof own.value === "function", "a TOLLBOOTH_ variable of the app's own, far from any setting, does not stop the library");
  ok(nearestName("TOLLBOOTH_PAYTOO", KNOWN_ENV) === "TOLLBOOTH_PAYTO" && KNOWN_ENV.includes("TOLLBOOTH_FREE_PATHS"), "the nearest-name helper reads the one list of settings");

  // The facilitator not answering: the 402 and the proof-of-work do not depend on it.
  const listen = (app) => new Promise((r) => { const srv = app.listen(0, "127.0.0.1", () => r(srv)); });
  const variants = {
    "answers 500 itself": (_req, res) => res.status(500).json({ error: "Internal Server Error" }),
    "answers 502 itself": (_req, res) => res.status(502).json({ error: "Bad Gateway" }),
    "throws": () => { throw new Error("fetch failed"); },
    "rejects": async () => { throw new Error("fetch failed"); },
  };
  for (const [name, x402] of Object.entries(variants)) {
    const gate5 = silent(() => createTollbooth({ payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", powDifficulty: 8, x402, resourceBaseUrl: "https://news.example" })).value;
    const app = express();
    let served = 0;
    app.use(gate5);
    app.get("/a", (_q, res) => { served++; res.send("article"); });
    const srv = await listen(app);
    const base = `http://127.0.0.1:${srv.address().port}`;
    const origWarn = console.warn; console.warn = () => {};
    try {
      const r1 = await fetch(`${base}/a`, { headers: { "user-agent": gpt } });
      const b1 = await r1.json();
      ok(r1.status === 402 && b1.proofOfWork?.token && b1.paymentUnavailable === true && r1.headers.get("x-tollbooth-error") === "x402-unavailable",
        `payment service ${name}: a client with no payment still gets the 402 with its proof-of-work (got ${r1.status})`);
      const n = powSolveFor(b1.proofOfWork);
      const r2 = await fetch(`${base}/a`, { headers: { "user-agent": gpt, "x-pow-solution": `${b1.proofOfWork.token}:${n}` } });
      ok(r2.status === 200 && (await r2.text()) === "article", `payment service ${name}: the solved proof-of-work is served`);
      const r3 = await fetch(`${base}/a`, { headers: { "user-agent": gpt, "payment-signature": "eyJ4IjoxfQ==" } });
      const b3 = await r3.json();
      ok(r3.status === 503 && r3.headers.get("retry-after") === "30" && b3.charged === false && /not charged/i.test(b3.message) && b3.proofOfWork?.token && served === 1,
        `payment service ${name}: a payment attempt gets 503 with Retry-After and "not charged", and is not served (got ${r3.status})`);
      const r4 = await fetch(`${base}/a`, { headers: { "user-agent": humanUA, accept: "text/html" } });
      ok(r4.status === 200, `payment service ${name}: a person is served as before`);
      ok(gate5.stats().paymentUnavailable === 2, "the stats count the times the payment service did not answer");
    } finally { console.warn = origWarn; srv.close(); }
  }

  // PAYMENT-REQUIRED names the public address, like the body.
  {
    const encode = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
    const inner = { x402Version: 2, resource: { url: "http://127.0.0.1:8080/a", description: "d" }, accepts: [{ scheme: "exact", network: "eip155:8453" }] };
    const out = JSON.parse(Buffer.from(mod.withPublicResource(encode(inner), "https://news.example/a"), "base64").toString());
    ok(out.resource.url === "https://news.example/a" && out.resource.description === "d" && out.accepts.length === 1, "withPublicResource swaps the resource URL and keeps the offer");
    ok(mod.withPublicResource("not base64 json", "https://x") === "not base64 json", "a header it cannot read is passed on unchanged");
    const gate8 = silent(() => createTollbooth({ payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", powDifficulty: 8, resourceBaseUrl: "https://news.example",
      x402: (_req, res) => { res.setHeader("PAYMENT-REQUIRED", encode(inner)); res.status(402).json({}); } })).value;
    const app = express(); app.use(gate8); app.get("/a", (_q, res) => res.send("x"));
    const srv = await listen(app);
    try {
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/a`, { headers: { "user-agent": gpt } });
      const b = await r.json();
      const hdr = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString());
      ok(hdr.resource.url === "https://news.example/a" && b.accepts[0].resource === "https://news.example/a" && !JSON.stringify([hdr, b]).includes("127.0.0.1"),
        `the PAYMENT-REQUIRED header and the body name the same public URL, and neither names the internal address (${hdr.resource.url})`);
    } finally { srv.close(); }
  }

  // The stats: product names as labels, known free groups apart, a public view.
  g = createTollbooth({ observe: true });
  const uas = {
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)": ["search", "Googlebot"],
    "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)": ["search", "bingbot"],
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)": ["preview", "facebookexternalhit"],
    "Twitterbot/1.0": ["preview", "Twitterbot"],
    "Mozilla/5.0 (compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)": ["monitor", "UptimeRobot"],
  };
  for (const ua of Object.keys(uas)) at(g, "/a", { "user-agent": ua });
  for (let i = 0; i < 3; i++) at(g, "/a", { "user-agent": "go-feed-reader/2.32.3" });
  at(g, "/a", { "user-agent": "Mozilla/5.0 (compatible; SomeNewIndexer/3.1; +https://indexer.example/bot)" });
  let st = g.stats();
  ok(Object.values(uas).every(([group, name]) => st.agents.known[group][name] === 1) && !st.agents.unmatched.some((r) => /Googlebot|bingbot|facebook|Twitterbot|UptimeRobot/.test(r.userAgent)),
    `search engines, link previews and monitors are counted in groups of their own, not as unmatched (${JSON.stringify(st.agents.known)})`);
  ok(st.agents.unmatched[0].label === "go-feed-reader" && st.agents.unmatched[0].userAgent === "go-feed-reader/2.32.3" && st.agents.unmatched[0].count === 3 && st.agents.unmatched[1].label === "SomeNewIndexer",
    `an unmatched row leads with the product name and keeps the text as sent (${JSON.stringify(st.agents.unmatched)})`);
  ok(st.wouldCharge === 0 && st.freeAllowed === 9, "none of them would be charged");
  ok(mod.agentLabel("curl/8.4.0") === "curl" && mod.agentLabel("") === "(no user-agent)" && mod.agentLabel("Mozilla/5.0 (compatible; Foo-Bot/2.0; +https://x.example)") === "Foo-Bot" && mod.agentLabel(`x${"y".repeat(500)}/1`).length <= 63, "agentLabel reads the product name, bounded");
  const pub = g.publicStats();
  ok(pub.agents.unmatched.length === 0 && pub.agents.unmatchedHidden === true && pub.agents.unmatchedOther === 4 && pub.agents.known.search.Googlebot === 1 && !/go-feed-reader|SomeNewIndexer/.test(JSON.stringify(pub)) && pub.requests === st.requests,
    "publicStats(): the counts by group without any user-agent text a visitor sent");
  ok(g.stats().agents.unmatched.length === 2, "publicStats() leaves the gate's own stats whole");
  const html = (await import("./dashboard.js")).agentsHtml(st.agents);
  ok(/Search engines/.test(html) && /Link previews/.test(html) && /Monitors/.test(html) && html.includes("<td>go-feed-reader<div class=\"detail\">go-feed-reader&#47;2.32.3</div>"), "the dashboard shows the three groups and the product name with the full text as a detail");
  ok(/shown only on a private page: set TOLLBOOTH_ADMIN_TOKEN/.test((await import("./dashboard.js")).agentsHtml(pub.agents)), "the public dashboard says the list needs a token");

  // statsFile: the counts go on after a restart.
  {
    const dir = mkdtempSync(join(tmpdir(), "tb-stats-"));
    const file = join(dir, "stats.json");
    let a = createTollbooth({ statsFile: file, powDifficulty: 8 });
    for (let i = 0; i < 3; i++) at(a, "/a");
    at(a, "/a", { "user-agent": humanUA, accept: "text/html" });
    at(a, "/a", { "user-agent": "go-feed-reader/2.32.3" });
    await a.flush();
    const onDisk = JSON.parse(readFileSync(file, "utf8"));
    ok(onDisk.v === 1 && onDisk.counters.requests === 5 && (statSync(file).mode & 0o777) === 0o600 && readdirSync(dir).join() === "stats.json,stats.json.lock", `flush() writes the counts to the file, owner-only, with its lock beside it and no temporary file left behind (${readdirSync(dir).join()})`);
    ok(!/1\.2\.3\.4|"\/a"/.test(JSON.stringify(onDisk)) && !JSON.stringify(onDisk).includes("Macintosh"), "the file holds counts only: no address, no path, no browser user-agent");
    const b = createTollbooth({ statsFile: file, powDifficulty: 8 });
    at(b, "/a");
    st = b.stats();
    ok(st.requests === 6 && st.charged === 4 && st.agents.charged.GPTBot === 4 && st.agents.unmatched[0].label === "go-feed-reader" && st.since === onDisk.counters.since, `a new process goes on from the saved counts (${st.requests} requests, GPTBot ${st.agents.charged.GPTBot})`);
    await b.flush();
    writeFileSync(file, "{ not json");
    const c = silent(() => createTollbooth({ statsFile: file, powDifficulty: 8 }));
    ok(c.value.stats().requests === 0 && at(c.value, "/a").status === 402 && c.logged.some((l) => /stats file/.test(l)), "a file that cannot be read starts the counts again with one warning; the gate works");
    const d = silent(() => { const gate = createTollbooth({ statsFile: join(dir, "no-such-dir", "s.json"), powDifficulty: 8 }); at(gate, "/a"); return gate; });
    await silentAsync(() => d.value.flush());
    ok(at(d.value, "/a").status === 402, "a file that cannot be written never breaks a request");
    rmSync(dir, { recursive: true, force: true });
  }

  // One list of settings: --help, the README's table and the code agree.
  {
    const readme = readFileSync(new URL("./REFERENCE.md", import.meta.url), "utf8");
    const help = settingsHelp();
    const src = ["index.js", "edge.js", "worker.js", "init.js", "tempo.js", "replay.js", "sinks.js", "deploy/nextjs/middleware.js"].map((f) => { try { return readFileSync(new URL(`./${f}`, import.meta.url), "utf8"); } catch { return ""; } }).join("\n");
    const read = [...new Set([...src.matchAll(/\b(?:process\.env|env|e)\.(TOLLBOOTH_[A-Z0-9_]+)/g)].map((m) => m[1]))].sort();
    const unlisted = read.filter((n) => !KNOWN_ENV.includes(n));
    ok(unlisted.length === 0, `every TOLLBOOTH_ variable the code reads is in the one list of settings (${unlisted.join(", ") || "all listed"})`);
    const cli = SETTINGS.filter((x) => x.where.includes("cli"));
    const notInHelp = cli.filter((x) => !help.includes(x.env)).map((x) => x.env);
    ok(cli.length > 20 && notInHelp.length === 0 && help.includes("TOLLBOOTH_OBSERVE") && help.includes("TOLLBOOTH_ADMIN_TOKEN"), `--help lists every setting the CLI reads, TOLLBOOTH_OBSERVE and TOLLBOOTH_ADMIN_TOKEN included (${notInHelp.join(", ") || "all listed"})`);
    const table = readme.slice(readme.indexOf("<!-- settings-table:start -->"), readme.indexOf("<!-- settings-table:end -->"));
    const inTable = [...new Set([...table.matchAll(/`(TOLLBOOTH_[A-Z0-9_]+)`/g)].map((m) => m[1]))];
    const missing = SETTINGS.filter((x) => !x.where.includes("app")).map((x) => x.env).filter((n) => !inTable.includes(n));
    const extra = inTable.filter((n) => !KNOWN_ENV.includes(n));
    ok(table.length > 500 && missing.length === 0 && extra.length === 0, `the README's settings table and the list of settings name the same variables (missing: ${missing.join(", ") || "none"}; unknown: ${extra.join(", ") || "none"})`);
  }
}
function powSolveFor(p) { let n = 0; for (;;) { const h = createHash("sha256").update(`${p.challenge}:${n}`).digest(); let z = 0; for (const b of h) { if (b === 0) { z += 8; continue; } z += Math.clz32(b) - 24; break; } if (z >= p.difficulty) return n; n++; } }
async function silentAsync(fn) { const o = { w: console.warn, e: console.error }; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { console.warn = o.w; console.error = o.e; } }

// --- a setting that is not clear never charges by surprise; the start says price and wallet ---
{
  const { spawn } = await import("node:child_process");
  const { valueProblems, readPayTo, priceNote } = await import("./settings.js");
  const { checksumAddress, keccak256Hex } = await import("./keccak.js");
  const { edgeGateFromEnv } = await import("./edge.js");
  const here = (await import("node:url")).fileURLToPath(new URL(".", import.meta.url));
  const WALLET = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"; // the published EIP-55 example
  ok(keccak256Hex(new Uint8Array(0)) === "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470" && checksumAddress(WALLET.toLowerCase()) === WALLET, "keccak-256 and the address checksum match the published values");
  const says = (env) => valueProblems(env).join(" | ");
  ok(/zero address/.test(says({ TOLLBOOTH_PAYTO: `0x${"0".repeat(40)}` })), "the zero address is refused as a wallet");
  ok(/capital letters do not match/.test(says({ TOLLBOOTH_PAYTO: WALLET.replace("BeAed", "BeAeD") })), "a mixed-case address whose checksum is wrong is refused");
  for (const good of [WALLET, WALLET.toLowerCase(), `0x${WALLET.slice(2).toUpperCase()}`, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"]) ok(readPayTo(good, "payTo") === good, `control: ${good} is taken`);
  let threw = ""; try { createTollbooth({ payTo: `0x${"0".repeat(40)}` }); } catch (e) { threw = e.message; }
  ok(/zero address/.test(threw), "the library refuses the zero address too");
  const FAC = "https://facilitator.example";
  ok(/TOLLBOOTH_PAYTO is empty, but TOLLBOOTH_FACILITATOR_URL is set/.test(says({ TOLLBOOTH_PAYTO: "", TOLLBOOTH_FACILITATOR_URL: FAC })) && /TOLLBOOTH_PAYTO is not set/.test(says({ TOLLBOOTH_FACILITATOR_URL: FAC })), "a facilitator with no wallet is refused, and says which of the two is missing");
  ok(/go together/.test(says({ TOLLBOOTH_PAYTO: WALLET, TOLLBOOTH_CDP_API_KEY_ID: "id" })) && says({ TOLLBOOTH_PAYTO: WALLET, TOLLBOOTH_FACILITATOR_URL: FAC }) === "", "half a key pair is refused; control: a wallet with a facilitator is fine");
  ok(/\$1,000\.00 for every single request/.test(priceNote("1000")) && priceNote("$0.001") === "" && priceNote("1") === "", "a price over a dollar a request is said out loud");
  const start = (env) => new Promise((resolve) => {
    const c = spawn(process.execPath, ["index.js"], { cwd: here, env: { PATH: process.env.PATH, PORT: "0", TOLLBOOTH_SECRET: "x".repeat(32), TOLLBOOTH_REPLAY_STORE: "memory", ...env } });
    let out = "", asked = false;
    const read = async (d) => {
      out += d;
      const port = (/listening on :(\d+)/.exec(out) || [])[1];
      if (!port || asked) return;
      asked = true;
      const r = await fetch(`http://127.0.0.1:${port}/`, { headers: { "user-agent": "GPTBot/1.2" } });
      c.kill("SIGKILL"); resolve({ out, status: r.status });
    };
    c.stdout.on("data", read); c.stderr.on("data", read);
    c.on("exit", (code) => resolve({ out, code }));
  });
  const empty = await start({ TOLLBOOTH_OBSERVE: "" });
  ok(empty.status === 200 && /observing only \(TOLLBOOTH_OBSERVE is empty\)/.test(empty.out) && /charges nobody/.test(empty.out), `an empty TOLLBOOTH_OBSERVE watches and charges nobody (${empty.status})`);
  ok((await start({ TOLLBOOTH_OBSERVE: "false" })).status === 402 && (await start({})).status === 402, "control: false, or no setting at all, charges");
  const dear = await start({ TOLLBOOTH_PAYTO: ` ${WALLET} `, TOLLBOOTH_PRICE: "1000", TOLLBOOTH_NETWORK: "base-sepolia" });
  ok(dear.out.includes(`price: $1000 per request, paid to ${WALLET} on base-sepolia (test money`) && /\$1,000\.00 for every single request/.test(dear.out), `the start names the price, the wallet and the network, and remarks on a high price (${dear.out.slice(-700)})`);
  const noWallet = await start({ TOLLBOOTH_PAYTO: "", TOLLBOOTH_FACILITATOR_URL: FAC });
  ok(noWallet.code === 1 && /Refusing to start/.test(noWallet.out), "the proxy does not start with a facilitator and an empty wallet");
  const realErr = console.error; console.error = () => {};
  const edge = edgeGateFromEnv({ TOLLBOOTH_SECRET: "s".repeat(32), TOLLBOOTH_OBSERVE: "" });
  console.error = realErr;
  ok(edge.observe === true && edge.problems.some((p) => /set but empty/.test(p)), "on the edge an empty TOLLBOOTH_OBSERVE watches too, and says so");
}

// --- no User-Agent: shown among the charged when it is charged ---
{
  const hit = (g, headers, url) => run(g, { ...mockReq(headers), ...(url ? { url, originalUrl: url } : {}) });
  for (const mode of ["bots", "strict", "all"]) {
    const g = createTollbooth({ powDifficulty: 8, mode });
    hit(g, {}); hit(g, {}, "/robots.txt");
    const a = g.stats().agents;
    ok(a.charged["(no user-agent)"] === 1 && a.unmatched.length === 1 && a.unmatched[0].count === 1, `${mode}: a charged request with no User-Agent is among the charged; one that read a free path is not (${JSON.stringify(a)})`);
  }
  ok((await import("./agents.js")).publicStats(createTollbooth({}).stats()).agents.paid === undefined, "a public page does not name who paid");
  ok((await import("./bots.js")).makeKnownFreeFinder()("Mozilla/5.0 (compatible; Bravebot/1.0; +https://search.brave.com/help/brave-search-crawler)")?.group === "search", "Bravebot is a search engine, free");
}

// --- the record of payments: bounded, clean, private ---
{
  const { createPaymentLog, amountText, PAYMENT_LOG_DAYS } = await import("./payments.js");
  const { paymentsHtml } = await import("./dashboard.js");
  let t = Date.parse("2026-01-01T00:00:00Z");
  const log = createPaymentLog({ max: 3, now: () => t });
  log.add({ outcome: "settled", path: "/1", agent: "A" });
  for (let i = 0; i < 10; i++) log.add({ outcome: "refused", path: `/r${i}`, agent: "B" });
  log.add({ outcome: "settled", path: "/2", agent: "A" });
  ok(log.list().length === 3 && log.list().map((r) => r.path).join() === "/2,/r9,/1", `a full record drops the oldest that took no money first (${log.list().map((r) => r.path).join()})`);
  const late = log.add({ outcome: "unknown", path: "/3" });
  log.update(late, { outcome: "settled", transaction: "0xabc" });
  ok(log.list()[0].outcome === "settled" && log.list()[0].transaction === "0xabc", "a verdict that comes later is written to its row");
  t += (PAYMENT_LOG_DAYS + 1) * 86_400_000;
  ok(log.list().length === 0, "a row is dropped after 90 days");
  ok(createPaymentLog({ max: 0 }).add({ outcome: "settled" }) === null && createPaymentLog({ saved: [{ at: "x" }, null, { at: "2026-01-01", outcome: "paid" }] }).list().length === 0, "0 keeps none, and a damaged saved row is not read");
  ok(amountText("1000", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") === "0.001 USDC" && amountText("1500000", "0x036CbD53842c5426634e7929541eC2318f3dCF7e") === "1.50 USDC" && amountText("5", "0xabc") === "5 units of 0xabc" && amountText("1e9") === "", "amounts are written in the token's own units when it is known");
  const evil = paymentsHtml([{ at: "2026-01-01T00:00:00.000Z", agent: "<img src=x onerror=alert(1)>", path: "/<script>", outcome: "settled", note: "<b>" }]);
  ok(!/<(img|script|b)\b/.test(evil) && evil.includes("2026-01-01 00:00:00"), "every value in the payments table is escaped");
  ok(paymentsHtml(undefined, true).includes("TOLLBOOTH_ADMIN_TOKEN") && paymentsHtml(undefined) === "" && !("payments" in createTollbooth({}).stats()) && Array.isArray(createTollbooth({}).payments()), "payments are not in stats(), and a public page says to sign in");
  // They survive a restart in the stats file.
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(`${(await import("node:os")).tmpdir()}/tb-pay-`);
  writeFileSync(`${dir}/s.json`, JSON.stringify({ v: 1, counters: { x402Paid: 1 }, agents: { paid: { GPTBot: 1 } }, payments: [{ at: new Date().toISOString(), outcome: "settled", agent: "GPTBot", path: "/a", amount: "0.001 USDC" }] }));
  const again = createTollbooth({ statsFile: `${dir}/s.json` });
  ok(again.payments().length === 1 && again.stats().agents.paid.GPTBot === 1, "the record and the paid counts are read back from the stats file");
  rmSync(dir, { recursive: true, force: true });
}

// --- stats never hold up or fail a request: a collector that hangs, the Next.js file ---
{
  let calls = 0;
  const sink = httpStatsSink("https://collector.example/s", { token: "t", batchMs: 1e6, fetchImpl: async () => { calls++; throw new Error("timed out"); } });
  sink.incr("requests"); await sink.flush(); sink.incr("requests"); await sink.flush(); await sink.flush();
  ok(calls === 1, `a collector that gave no answer is left alone for a while (${calls} tries)`);
  const src = (await import("node:fs")).readFileSync(new URL("./deploy/nextjs/middleware.js", import.meta.url), "utf8");
  ok(/export default async function tollbooth\(request, event\)/.test(src) && /event\.waitUntil\(gate\.flush\(\)\)/.test(src) && !/await gate\.flush/.test(src) && /proxy\.js/.test(src), "the Next.js file sends its counts after the answer, and runs under either name");
}

console.log(`\n${pass} passed`);

// In-memory SQLite for the shared-store assertions. Prefers the built-in
// node:sqlite (Node 22.5+) and falls back to better-sqlite3, so the test adds no
// dependency to the tollbooth package. Neither available is a hard failure: the
// shared store is a security fix and an untested security fix is worse than a
// noisy one.
async function openTestDb() {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    return new DatabaseSync(":memory:");
  } catch { /* fall through to better-sqlite3 */ }
  const { default: Database } = await import("better-sqlite3");
  return new Database(":memory:");
}

// Async-aware variant of run(): the middleware returns a promise when a shared
// replay store answers with one, and the whole point of the assertions above is
// that the response has landed by the time we look at it.
async function runAsync(gate, req) {
  let nexted = false, status = 200, body = null; const hdrs = {};
  const res = { status(n) { status = n; return this; }, json(o) { body = o; return this; }, setHeader(k, v) { hdrs[k] = v; } };
  await gate(req, res, () => { nexted = true; });
  return { nexted, status, body, hdrs };
}

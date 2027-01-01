// The counters' skip and the required replay claim, on one Redis that stops
// mid-run.
//
// Two rules meet when the shared store stops answering:
//   - src/shared-limit.js: after one counter command with no answer in time the
//     shared COUNTERS skip the store for a few seconds (each caller's own
//     fallback), then ask it again with a PING;
//   - src/replay-guard.js: a route that requires the shared replay claim (a
//     costly one always, every route inside a deploy overlap window) is refused
//     503 with nothing charged when the store does not answer.
// The skip is the counters' alone. This suite holds that it never turns a
// required claim into a per-process one, in the three states a skip can meet:
//   1. the store is silent and the skip is on: a costly route, and any route
//      inside the overlap window, is refused 503 before any verify, while a
//      fast route on a lone container past its window is still served on the
//      per-process claim (the fallback the skip leaves as it was);
//   2. the store answers again and the skip is STILL on: a required claim is
//      taken in the store, so a second container refuses the same payment;
//   3. the store is stopped (connections refused) and started again: refused
//      while it is away, and shared again once it is back.
//
// The store is a real Redis (REDIS_URL) reached through a TCP relay of this
// suite's own, so the suite can make it silent (sockets open, nothing passed
// on), stop it (sockets destroyed, the port closed) and start it again on the
// same port, whoever runs the Redis. A second container reads the same Redis
// directly, so what it refuses is what the first one wrote to the store.
//
//   REDIS_URL=redis://127.0.0.1:6379 node scripts/test-replay-claim-counter-skip.js
//
// Under CI a missing REDIS_URL fails the test: a skipped integration test is
// not coverage. Locally it prints how to point one at the test and exits 0.
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import net from "node:net";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { isLongRunningSlug } from "../src/composite-spend-guard.js";
import { waitUntil } from "./lib/wait-until.js";

const LIVE_REDIS = String(process.env.REDIS_URL || "").trim();
if (!LIVE_REDIS) {
  const msg = "test-replay-claim-counter-skip: no REDIS_URL; start a local redis and export REDIS_URL=redis://127.0.0.1:6379";
  if (process.env.CI) { console.error(`FAIL - ${msg} (a missing redis is a failure under CI)`); process.exit(1); }
  console.log(`SKIP - ${msg}`);
  process.exit(0);
}

const PAYER = "0x" + "5".repeat(40);
const TMP = mkdtempSync(join(tmpdir(), "claim-skip-"));
let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the relay in front of the real Redis -----------------------------------
const target = new URL(LIVE_REDIS);
// Where the relay connects on (never a bind): the store's own address.
const targetAt = Number(target.port || 6379), targetHost = target.hostname || "127.0.0.1";
const pairs = new Set();
let silent = false, relay = null, relayPort = 0;
async function relayUp() {
  relay = net.createServer((client) => {
    const upstream = net.connect(targetAt, targetHost);
    const pair = { client, upstream };
    pairs.add(pair);
    const end = () => { pairs.delete(pair); client.destroy(); upstream.destroy(); };
    client.on("error", end); upstream.on("error", end); client.on("close", end); upstream.on("close", end);
    client.pipe(upstream); upstream.pipe(client);
    if (silent) { client.pause(); upstream.pause(); }
  });
  await new Promise((resolve, reject) => { relay.once("error", reject); relay.listen(relayPort, "127.0.0.1", resolve); });
  relayPort = relay.address().port;
}
/** The store keeps its sockets open and passes nothing on, either way. */
function relaySilent() { silent = true; for (const p of pairs) { p.client.pause(); p.upstream.pause(); } }
/** The store answers again: what was held is passed on, in order. */
function relayAnswers() { silent = false; for (const p of pairs) { p.client.resume(); p.upstream.resume(); } }
/** The store is stopped: every connection drops and the port refuses. */
async function relayDown() {
  const closed = new Promise((r) => relay.close(r));
  for (const p of [...pairs]) { p.client.destroy(); p.upstream.destroy(); }
  pairs.clear();
  await closed;
}

// ---- a stub facilitator: counts what reaches verify and settle ---------------
let verifies = 0, settles = 0;
const facilitator = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    const reply = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/verify") { verifies++; return reply({ isValid: true, payer: PAYER }); }
    if (req.url === "/settle") { settles++; return reply({ success: true, transaction: "0x" + randomBytes(32).toString("hex"), network: "eip155:8453", payer: PAYER }); }
    if (req.url === "/rpc") return reply({ jsonrpc: "2.0", id: 1, result: "0x0" });
    res.writeHead(404); res.end();
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC_PORT = facilitator.address().port;

const procs = [];
const logs = new Map();
async function boot(name, redisUrl, extra = {}) {
  const dir = join(TMP, name);
  mkdirSync(dir, { recursive: true });
  const log = [];
  logs.set(name, log);
  const keep = (d) => { for (const l of String(d).split("\n")) if (l.trim()) log.push(l.slice(0, 300)); };
  const srv = await bootServer({
    stores: false,
    env: { FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
      FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, AGENT402_BASE_RPC: `http://127.0.0.1:${FAC_PORT}/rpc`,
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYMENT_NETWORKS: "base", MPP_SECRET_KEY: "",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
      STATS_ALLOW_EPHEMERAL: "true", STATE_DATABASE_URL: "", SALES_LEDGER_DB: join(dir, "sales.db"), REFUND_DB_DIR: dir,
      RATE_LIMIT_REPLICAS: "1", STATE_DB_REPLICAS: "", REPLAY_CLAIM_OP_MS: "1000", SHARED_LIMITS_OP_MS: "",
      REDIS_URL: redisUrl, ...extra },
  }).catch((e) => { keep(String(e?.message || e)); return null; });
  if (!srv) return false;
  keep(srv.log());
  srv.child.stdout.on("data", keep); srv.child.stderr.on("data", keep);
  procs.push(srv.child);
  return srv.url;
}
// The counters' own two lines (src/shared-limit.js): a skip begun, a skip ended.
const SKIP_BEGAN = /\[shared-limit\] redis did not answer a counter command in time/;
const SKIP_ENDED = /\[shared-limit\] redis answers again/;
const count = (name, re) => logs.get(name).filter((l) => re.test(l)).length;
const skipOn = (name) => count(name, SKIP_BEGAN) > count(name, SKIP_ENDED);

const credential = (accept) => Buffer.from(JSON.stringify({
  x402Version: 2, resource: accept.resource, accepted: accept,
  payload: { signature: "0x" + "11".repeat(65), authorization: { from: PAYER, to: accept.payTo, value: accept.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + randomBytes(32).toString("hex") } },
})).toString("base64");
const acceptOf = (r) => {
  try { return (JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8")).accepts || []).find((a) => a.network === "eip155:8453") || null; } catch { return null; }
};
const routeOf = (e) => { const [method, path] = String(e.route || `${e.method || "GET"} ${e.path || ""}`).split(" "); return { method, path }; };

try {
  await relayUp();
  const viaRelay = `redis://127.0.0.1:${relayPort}`;
  const prefix = `claim-skip-${process.pid}-${randomBytes(4).toString("hex")}`;
  // LONE: one container past its deploy overlap window (a fast route may fall
  // back to its own claim; a costly one may not). WINDOW: one container inside
  // its window (every route requires the shared claim). Both reach the store
  // through the relay. PEER: a second container of each, on the store directly.
  const [LONE, WINDOW, PEER] = await Promise.all([
    boot("lone", viaRelay, { SHARED_LIMITS_PREFIX: `${prefix}-l`, DEPLOY_OVERLAP_SECONDS: "0" }),
    boot("window", viaRelay, { SHARED_LIMITS_PREFIX: `${prefix}-w`, DEPLOY_OVERLAP_SECONDS: "3600" }),
    boot("peer", LIVE_REDIS, { SHARED_LIMITS_PREFIX: `${prefix}-w`, DEPLOY_OVERLAP_SECONDS: "3600" }),
  ]);
  ok(LONE && WINDOW && PEER, "three servers booted on the live Redis, two of them through the relay");
  if (!(LONE && WINDOW && PEER)) { for (const [name, log] of logs) for (const l of log.slice(-10)) console.error(`  server ${name}:`, l); throw new Error("a server did not boot"); }

  const pricing = await (await fetch(`${LONE}/api/pricing`)).json();
  const list = Array.isArray(pricing?.endpoints) ? pricing.endpoints : [];
  const fast = list.find((e) => e.slug === "sql-guard");
  const fastRoute = routeOf(fast || {});
  const sendFast = (base, headers = {}, sql = "SELECT 1") => fetch(`${base}${fastRoute.path}`, { method: fastRoute.method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ sql }) });
  // The same payment for another input: the stored answer of the first call
  // (src/idempotency.js) cannot answer it, so the shared claim alone decides.
  const sendOther = (base, cred) => sendFast(base, { "payment-signature": cred }, "SELECT 2");
  const fastAccept = acceptOf(await sendFast(LONE));
  ok(!!fast && fastRoute.method === "POST" && !!fastAccept, "found a fast wallet-only route that quotes a Base payment (sql-guard)");
  // A route whose run costs something real upstream (model-backed): it always requires the shared claim.
  let costly = null, costlyAccept = null;
  for (const e of list.filter((x) => x.modelBacked === true && !isLongRunningSlug(x.slug) && routeOf(x).method === "POST").slice(0, 12)) {
    const u = await fetch(`${LONE}${routeOf(e).path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    costlyAccept = u.status === 402 ? acceptOf(u) : null;
    if (costlyAccept) { costly = e; break; }
  }
  ok(!!costly, `found a model-backed route that quotes a Base payment (${costly?.slug})`);
  if (!fastAccept || !costly) throw new Error("the routes this suite drives were not found");
  const sendCostly = (base, cred) => fetch(`${base}${routeOf(costly).path}`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": cred }, body: "{}" });
  const refusedForStore = async (r) => { const b = await r.json().catch(() => ({})); return { status: r.status, reason: b.reason || "", retry: r.headers.get("retry-after"), words: String(b.error || "") }; };
  const isStoreRefusal = (x) => x.status === 503 && x.reason === "replay-store-unavailable" && x.retry === "5" && /nothing was charged/i.test(x.words);

  // The first server's answer can reach the client a moment before it marks the
  // payment consumed: until then the second refuses it as still in flight.
  const refusedByPeer = async (cred) => {
    let r = await sendOther(PEER, cred);
    for (const until = Date.now() + 15_000; r.status === 409 && r.headers.get("x-payment-replay") === "inflight" && Date.now() < until; r = await sendOther(PEER, cred)) await sleep(250);
    return r;
  };

  // ---- controls: the store answers ------------------------------------------
  {
    const s0 = settles;
    const a = await sendFast(LONE, { "payment-signature": credential(fastAccept) });
    const credW = credential(fastAccept);
    const b = await sendFast(WINDOW, { "payment-signature": credW });
    ok(a.status === 200 && b.status === 200 && settles === s0 + 2, `CONTROL: with the store answering both servers serve and settle a fast paid call (${a.status}, ${b.status}; settle +${settles - s0})`);
    const again = await refusedByPeer(credW);
    ok(again.status === 409 && again.headers.get("x-payment-replay") === "consumed" && settles === s0 + 2, `CONTROL: the second container refuses a payment the first one served: the claim is in the store (${again.status} ${again.headers.get("x-payment-replay") || ""})`);
    const v0 = verifies;
    const c = await refusedForStore(await sendCostly(LONE, credential(costlyAccept)));
    ok(c.reason !== "replay-store-unavailable" && verifies > v0, `CONTROL: with the store answering a paid call to ${costly.slug} goes on to the payment gate (${c.status}; verify +${verifies - v0})`);
    ok(!skipOn("lone") && !skipOn("window"), "CONTROL: no counter skip has begun");
  }

  // ---- 1. the store goes silent: the counters skip it, a required claim does not fall back
  relaySilent();
  {
    // A paid fast call on the lone container: its counter commands get no
    // answer, the skip begins, and it is served on the per-process claim.
    const s0 = settles;
    const served = await sendFast(LONE, { "payment-signature": credential(fastAccept) });
    await waitUntil(() => skipOn("lone"), { deadlineMs: 30_000, stepMs: 50 }).catch(() => {});
    ok(skipOn("lone"), "the store silent: the lone container's counters begin a skip (its own log line)");
    ok(served.status === 200 && settles === s0 + 1, `a fast route on a lone container past its window is still served, on the per-process claim (${served.status}; settle +${settles - s0})`);
    // The costly route on the same container, with the skip on: refused, nothing verified.
    const v0 = verifies, s1 = settles, t0 = Date.now();
    const c = await refusedForStore(await sendCostly(LONE, credential(costlyAccept)));
    ok(isStoreRefusal(c) && verifies === v0 && settles === s1, `with the skip on, a paid call to ${costly.slug} is refused 503 with Retry-After 5 and nothing charged, before any verify (${c.status} ${c.reason}; verify +${verifies - v0}, settle +${settles - s1}; ${Date.now() - t0} ms)`);
    ok(skipOn("lone"), "and the skip was still on when it was refused: the refusal is the claim's own, not the counters' fallback");
    // Inside the overlap window every route requires the claim: the fast one too.
    await sendFast(WINDOW).catch(() => null); // an unpaid read: its counters meet the silent store
    const v1 = verifies, s2 = settles;
    const w = await refusedForStore(await sendFast(WINDOW, { "payment-signature": credential(fastAccept) }));
    await waitUntil(() => skipOn("window"), { deadlineMs: 30_000, stepMs: 50 }).catch(() => {});
    ok(isStoreRefusal(w) && verifies === v1 && settles === s2, `inside the overlap window a fast paid call is refused the same way (${w.status} ${w.reason}; verify +${verifies - v1}, settle +${settles - s2})`);
    ok(skipOn("window"), "the window container's counters are skipping too");
    const w2 = await refusedForStore(await sendFast(WINDOW, { "payment-signature": credential(fastAccept) }));
    ok(isStoreRefusal(w2) && verifies === v1 && settles === s2 && skipOn("window"), `and with its skip on the next paid call is still refused, never served on a claim of its own (${w2.status} ${w2.reason}; settle +${settles - s2})`);
  }

  // ---- 2. the store answers again while the skip is still on -----------------
  // A skip ends only by its own probe, sent once the skip has run out and a
  // counter is next asked. Held silent past the first skip, the probe gets no
  // answer and the skip is renewed for longer; then the store answers.
  {
    const SKIP_MS = (await import("../src/shared-limit.js")).SKIP_MS;
    await sleep(SKIP_MS + 500);
    await sendFast(WINDOW).catch(() => null); // a counter is asked: the probe goes out to a silent store
    // The probe's bound passes with no answer and the skip is renewed for twice
    // SKIP_MS. The bound is 1 s, and up to about twice that when the server's
    // loop was held (src/loop-deadline.js). An answer inside it would rightly end
    // the skip, so wait well past the one and well short of the other.
    await sleep(4_000);
    ok(skipOn("window"), "held silent past the first skip, the counters' probe got no answer and the skip goes on");
    relayAnswers();
    const cred = credential(fastAccept);
    const s0 = settles, v0 = verifies;
    const r = await sendFast(WINDOW, { "payment-signature": cred });
    const stillSkipping = skipOn("window");
    ok(r.status === 200 && settles === s0 + 1 && verifies === v0 + 1, `the store answers again: a paid call that requires the claim is served and settled once (${r.status}; verify +${verifies - v0}, settle +${settles - s0})`);
    ok(stillSkipping, "and the counters were still skipping the store when it was served");
    const peer = await refusedByPeer(cred);
    ok(peer.status === 409 && peer.headers.get("x-payment-replay") === "consumed" && settles === s0 + 1, `the second container refuses that payment: the claim was taken in the store, not on the skipping process alone (${peer.status} ${peer.headers.get("x-payment-replay") || ""}; settle +${settles - s0})`);
    await waitUntil(async () => { await sendFast(WINDOW).catch(() => null); return !skipOn("window"); }, { deadlineMs: 60_000, stepMs: 500 }).catch(() => {});
    ok(!skipOn("window"), "the skip ends by its probe once the store answers it");
  }

  // ---- 3. the store is stopped, then started again ---------------------------
  {
    await relayDown();
    const v0 = verifies, s0 = settles;
    const c = await refusedForStore(await sendCostly(LONE, credential(costlyAccept)));
    const w = await refusedForStore(await sendFast(WINDOW, { "payment-signature": credential(fastAccept) }));
    ok(isStoreRefusal(c) && isStoreRefusal(w) && verifies === v0 && settles === s0, `the store stopped mid-run: the costly route and the in-window route are refused 503, nothing verified or settled (${c.status} ${c.reason}, ${w.status} ${w.reason}; verify +${verifies - v0}, settle +${settles - s0})`);
    await relayUp();
    // The client reconnects on its own (or after its cooldown): the same
    // server serves a required claim again, and the store holds it.
    let cred = null, served = null;
    await waitUntil(async () => {
      cred = credential(fastAccept);
      served = await sendFast(WINDOW, { "payment-signature": cred }).catch(() => null);
      return served?.status === 200;
    }, { deadlineMs: 90_000, stepMs: 1_000 }).catch(() => {});
    const s1 = settles;
    ok(served?.status === 200, `the store started again: the same server serves a paid call that requires the claim (${served?.status})`);
    const peer = await refusedByPeer(cred);
    ok(peer.status === 409 && peer.headers.get("x-payment-replay") === "consumed" && settles === s1, `and the second container refuses that payment: the claim is shared again (${peer.status} ${peer.headers.get("x-payment-replay") || ""})`);
    const v1 = verifies;
    let back = null;
    await waitUntil(async () => { back = await refusedForStore(await sendCostly(LONE, credential(costlyAccept))); return back.reason !== "replay-store-unavailable"; }, { deadlineMs: 90_000, stepMs: 1_000 }).catch(() => {});
    ok(back && back.reason !== "replay-store-unavailable" && verifies > v1, `the costly route goes on to the payment gate again (${back?.status}; verify +${verifies - v1})`);
  }
} catch (e) {
  ok(false, `the run failed: ${String(e?.stack || e).slice(0, 600)}`);
} finally {
  for (const p of procs) { try { p.kill("SIGKILL"); } catch { /* gone */ } }
  facilitator.close();
  try { await relayDown(); } catch { /* already down */ }
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

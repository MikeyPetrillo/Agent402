// The replay guard while its shared store is configured but unreachable, on
// the real server, as two containers would run it: TWO servers configured as
// two replicas boot with a REDIS_URL naming a local socket nothing listens on.
// Every paid route (a long-running one and a fast one alike) is refused with
// a 503 and Retry-After before any payment is verified or settled, so one
// signed payment sent to both containers at once runs nowhere and reaches
// the facilitator zero times (a per-process claim would let each container
// run the handler and send it to the facilitator). A single container
// (src/replay-topology.js) refuses a fast route only inside its deploy
// overlap window; past it a fast route is served on the per-process claim,
// so a store outage does not stop sales, and a long-running route is still
// refused, as is a route whose run costs something real upstream (a
// model-backed one: src/upstream-cost-class.js). Controls: the same kind of
// payment is served and settled once by a server with NO shared store
// configured (one process: the per-process claim is the guarantee), and,
// when the caller provides a real REDIS_URL, two servers sharing that Redis
// serve one signed payment sent to both at once exactly once.
// With that real Redis, a store that PAUSES and then answers (CLIENT PAUSE)
// while a paid call arrives inside a deploy overlap window: a pause shorter
// than the bound on a required claim (REPLAY_CLAIM_OP_MS, default 5 s) is
// waited out and the call is served and settled once; a pause longer than
// that bound (set to 1 s on its own server) is refused 503 before any
// verify, the replay guard holds nothing for the payment, and the same
// request sent again as is once the store answers is served and settled
// once (its idempotency claim, sent during the pause, is dropped by its
// token), then replays its answer, and is refused as consumed under a key
// of its own.
// Part 2 drives the REAL Tempo and card gates (src/mpp-tempo.js,
// src/mpp-stripe.js) in this process against a shared store that throws:
// inside the deploy overlap window a Tempo pull credential, a Tempo push
// credential and a card credential are each refused 503 with Retry-After
// before the handler runs, before a push transfer is claimed and before a
// card is captured; past the window each is served on the per-process claim;
// draining (the drain signal the x402 dispatcher reads) refuses them again.
// Every booted server runs with X402_INDEX_CRAWL=off, which also turns the
// revenue warm-up off (src/revenue-live.js revenueWarmupEnabled; the scan
// reached every chain's public RPC from a test boot): the suite reads every
// server's log for a chain read and fails on one.
// Offline: a stub facilitator; Redis only for the optional live control.
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { isLongRunningSlug } from "../src/composite-spend-guard.js";
import { serverSource } from "./lib/server-source.js";
import { waitUntil } from "./lib/wait-until.js";

const LIVE_REDIS = String(process.env.REDIS_URL || "").trim();
const PAYER = "0x" + "4".repeat(40);
const TMP = mkdtempSync(join(tmpdir(), "replay-outage-"));
// The unreachable shared store: a unix socket path in this run's own fresh
// directory that nothing ever binds (no TCP port is reserved for it).
const DEAD_REDIS_URL = `unix://${join(TMP, "no-redis.sock")}`;
let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let verifies = 0, settles = 0;
const facilitator = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", async () => {
    const reply = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/verify") { verifies++; await sleep(150); return reply({ isValid: true, payer: PAYER }); }
    if (req.url === "/settle") { settles++; return reply({ success: true, transaction: "0x" + randomBytes(32).toString("hex"), network: "eip155:8453", payer: PAYER }); }
    if (req.url === "/rpc") return reply({ jsonrpc: "2.0", id: 1, result: "0x0" });
    res.writeHead(404); res.end();
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC_PORT = facilitator.address().port;

const procs = [];
const logs = new Map();
// A boot reader reaching a public chain RPC leaves one of these lines (the
// revenue warm-up's getLogs sweep, the facilitator gas read, the late-settle
// reconcile, the leaderboard scan). Kept per server for the whole run.
const CHAIN_READ = /\[revenue\]|eth_getLogs|getLogs|\[facilitator-gas\]|\[late-settle\]|\[leaderboard\]/i;
const chainReads = new Map();
const bootedAt = Date.now();
// Boot on port 0 (read back): resolves the server's base URL, or false when it
// never answered /health. stores: false: the store paths set here and the
// caller's environment, as before.
async function boot(name, redisUrl, extra = {}) {
  const dir = join(TMP, name);
  mkdirSync(dir, { recursive: true });
  const log = [];
  logs.set(name, log);
  chainReads.set(name, []);
  const keep = (d) => { for (const l of String(d).split("\n")) if (l.trim()) { log.push(l.slice(0, 300)); if (CHAIN_READ.test(l)) chainReads.get(name).push(l.slice(0, 200)); } if (log.length > 80) log.splice(0, log.length - 80); };
  const srv = await bootServer({
    stores: false,
    env: { FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
      FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, AGENT402_BASE_RPC: `http://127.0.0.1:${FAC_PORT}/rpc`,
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYMENT_NETWORKS: "base", MPP_SECRET_KEY: "",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
      STATS_ALLOW_EPHEMERAL: "true", STATE_DATABASE_URL: "", SALES_LEDGER_DB: join(dir, "sales.db"), REFUND_DB_DIR: dir,
      REDIS_URL: redisUrl, ...extra },
  }).catch((e) => { keep(String(e?.message || e)); return null; });
  if (!srv) return false;
  // The log so far, then every later line (attached in the same turn).
  keep(srv.log());
  srv.child.stdout.on("data", keep); srv.child.stderr.on("data", keep);
  procs.push(srv.child);
  return srv.url;
}

const credential = (accept) => Buffer.from(JSON.stringify({
  x402Version: 2, resource: accept.resource, accepted: accept,
  payload: { signature: "0x" + "11".repeat(65), authorization: { from: PAYER, to: accept.payTo, value: accept.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + randomBytes(32).toString("hex") } },
})).toString("base64");
const acceptOf = (r) => {
  try { return (JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8")).accepts || []).find((a) => a.network === "eip155:8453") || null; } catch { return null; }
};
const routeOf = (e) => { const [method, path] = String(e.route || `${e.method || "GET"} ${e.path || ""}`).split(" "); return { method, path }; };

const bootA = boot("a", DEAD_REDIS_URL, { RATE_LIMIT_REPLICAS: "2" });
const bootB = boot("b", DEAD_REDIS_URL, { RATE_LIMIT_REPLICAS: "2" });
// One replica past its deploy overlap window, and one still inside it.
const bootF = boot("f", DEAD_REDIS_URL, { RATE_LIMIT_REPLICAS: "1", STATE_DB_REPLICAS: "", DEPLOY_OVERLAP_SECONDS: "0" });
const bootG = boot("g", DEAD_REDIS_URL, { RATE_LIMIT_REPLICAS: "1", STATE_DB_REPLICAS: "", DEPLOY_OVERLAP_SECONDS: "3600" });
const bootC = boot("c", "");
const prefix = `outage-${process.pid}-${randomBytes(4).toString("hex")}`;
const bootD = LIVE_REDIS ? boot("d", LIVE_REDIS, { SHARED_LIMITS_PREFIX: prefix }) : null;
const bootE = LIVE_REDIS ? boot("e", LIVE_REDIS, { SHARED_LIMITS_PREFIX: prefix }) : null;
// Two single containers held inside their deploy overlap window on the live
// Redis: H with the default bound on a required claim, I with a 1 s bound.
const bootH = LIVE_REDIS ? boot("h", LIVE_REDIS, { SHARED_LIMITS_PREFIX: `${prefix}-h`, RATE_LIMIT_REPLICAS: "1", STATE_DB_REPLICAS: "", DEPLOY_OVERLAP_SECONDS: "3600", REPLAY_CLAIM_OP_MS: "", SHARED_LIMITS_OP_MS: "" }) : null;
const bootI = LIVE_REDIS ? boot("i", LIVE_REDIS, { SHARED_LIMITS_PREFIX: `${prefix}-i`, RATE_LIMIT_REPLICAS: "1", STATE_DB_REPLICAS: "", DEPLOY_OVERLAP_SECONDS: "3600", REPLAY_CLAIM_OP_MS: "1000", SHARED_LIMITS_OP_MS: "" }) : null;

try {
  const [A, Bsrv, C, D, E, F, G, H, I] = await Promise.all([bootA, bootB, bootC, bootD, bootE, bootF, bootG, bootH, bootI]);
  const ups = [A, Bsrv, C, D, E, F, G, H, I].filter((b) => b !== null).map((b) => b !== false);
  ok(ups.every(Boolean), `every server booted (two with an unreachable shared store, one with none${LIVE_REDIS ? ", four on the live Redis" : ""})`);
  if (!ups.every(Boolean)) { for (const [name, log] of logs) for (const l of log.slice(-12)) console.error(`  server ${name}:`, l); throw new Error("a server did not boot"); }
  const pricing = await (await fetch(`${A}/api/pricing`)).json();
  const list = Array.isArray(pricing?.endpoints) ? pricing.endpoints : [];

  // A long-running route: refused before the paywall, nothing verified or settled.
  const slow = list.find((e) => isLongRunningSlug(e.slug) && routeOf(e).method === "POST");
  ok(!!slow, `found a long-running route (${slow?.slug})`);
  if (slow) {
    const { method, path } = routeOf(slow);
    const unpaid = await fetch(`${A}${path}`, { method, headers: { "content-type": "application/json", prefer: "wait=600" }, body: "{}" });
    const accept = acceptOf(unpaid);
    ok(unpaid.status === 402 && !!accept, `the long-running route quotes a Base payment (${unpaid.status})`);
    const v0 = verifies, s0 = settles;
    const r = await fetch(`${A}${path}`, { method, headers: { "content-type": "application/json", prefer: "wait=600", "payment-signature": credential(accept || {}) }, body: "{}" });
    const body = await r.json().catch(() => ({}));
    ok(r.status === 503 && body.reason === "replay-store-unavailable", `a paid call to ${slow.slug} is refused while the shared store is out (${r.status} ${body.reason || body.error || ""})`);
    // The retry is asked for after the claim's own bound (REQUIRED_CLAIM_OP_MS, 5 s), in the header and the words.
    ok(r.headers.get("retry-after") === "5" && /Retry in about 5 seconds\./.test(body.error || "") && !/30 seconds/.test(body.error || ""), `and says when to retry: after the claim's bound, header and words alike (Retry-After ${r.headers.get("retry-after")}; ${String(body.error || "").slice(-40)})`);
    ok(verifies === v0 && settles === s0, `nothing was verified or settled for it (verify +${verifies - v0}, settle +${settles - s0})`);
    // Routing ignores case and a trailing slash; so does the refusal.
    const v1 = verifies, s1 = settles;
    const upper = await fetch(`${A}${path.toUpperCase()}/`, { method, headers: { "content-type": "application/json", prefer: "wait=600", "payment-signature": credential(accept || {}) }, body: "{}" });
    const ub = await upper.json().catch(() => ({}));
    ok(upper.status === 503 && ub.reason === "replay-store-unavailable" && verifies === v1 && settles === s1, `the same call on ${path.toUpperCase()}/ is refused the same way (${upper.status} ${ub.reason || ub.error || ""})`);
    // A single container past its overlap window still refuses a long-running
    // route: its run outlives the window.
    const unpaidF = await fetch(`${F}${path}`, { method, headers: { "content-type": "application/json", prefer: "wait=600" }, body: "{}" });
    const acceptF = acceptOf(unpaidF);
    const v2 = verifies;
    const rF = await fetch(`${F}${path}`, { method, headers: { "content-type": "application/json", prefer: "wait=600", "payment-signature": credential(acceptF || {}) }, body: "{}" });
    const bF = await rF.json().catch(() => ({}));
    ok(rF.status === 503 && bF.reason === "replay-store-unavailable" && verifies === v2, `one container past its window: a long-running route is still refused (${rF.status} ${bF.reason || ""})`);
  }

  // A fast route: one signed payment sent to BOTH containers at once.
  const fast = list.find((e) => e.slug === "sql-guard");
  ok(!!fast, "found a fast wallet-only route");
  if (fast) {
    const { method, path } = routeOf(fast);
    const q = method === "GET" ? `?sql=${encodeURIComponent("SELECT 1")}` : "";
    const send = (base, headers, sql = "SELECT 1") => fetch(`${base}${path}${q}`, { method, headers: { "content-type": "application/json", ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify({ sql }) }) });
    const accept = acceptOf(await send(A, {}));
    ok(!!accept, "the fast route quotes a Base payment");

    const cred = credential(accept || {});
    const v0 = verifies, s0 = settles;
    const [ra, rb] = await Promise.all([send(A, { "payment-signature": cred }), send(Bsrv, { "payment-signature": cred })]);
    const [ba, bb] = await Promise.all([ra.json().catch(() => ({})), rb.json().catch(() => ({}))]);
    ok(ra.status === 503 && rb.status === 503 && ba.reason === "replay-store-unavailable" && bb.reason === "replay-store-unavailable",
      `shared store out: one payment sent to two containers is refused on both (${ra.status} ${ba.reason || ""}, ${rb.status} ${bb.reason || ""})`);
    ok(ra.headers.get("retry-after") === "5" && rb.headers.get("retry-after") === "5", "and each says when to retry (after the claim's 5 s bound)");
    ok(verifies === v0 && settles === s0, `nothing reached the facilitator (verify +${verifies - v0}, settle +${settles - s0})`);

    // Control: the same kind of payment on a server with no shared store
    // configured is served and settled once, and buys no second run.
    const credC = credential(accept || {});
    const c0 = settles;
    const rc = await send(C, { "payment-signature": credC });
    ok(rc.status === 200 && settles === c0 + 1, `control: with no shared store configured the payment is served and settled (${rc.status}, settle +${settles - c0})`);
    const againC = await send(C, { "payment-signature": credC });
    ok(againC.status !== 200 || againC.headers.get("x-replayed-answer") === "1", `control: the same payment does not buy a second run there (${againC.status})`);
    ok(settles === c0 + 1, "control: and is not settled again");

    // One container past its overlap window: the fast route is served on the
    // per-process claim (a store outage does not stop sales), once.
    const credF = credential(accept || {});
    const f0 = settles;
    const rf = await send(F, { "payment-signature": credF });
    ok(rf.status === 200 && settles === f0 + 1, `one container, store out, past the overlap window: the fast route is served and settled once (${rf.status}, settle +${settles - f0})`);
    const againF = await send(F, { "payment-signature": credF });
    ok((againF.status !== 200 || againF.headers.get("x-replayed-answer") === "1") && settles === f0 + 1, `and the same payment buys no second run there (${againF.status})`);
    // The consumed mark the store missed is surfaced: one word, pending.
    // settle() writes after the response, through bounded retries, so poll.
    let gsF = {};
    await waitUntil(async () => {
      gsF = await fetch(`${F}/api/gateway-status`).then((r) => r.json()).catch(() => ({}));
      return gsF?.replayStore?.status === "pending";
    }, { stepMs: 250 });
    ok(gsF?.replayStore?.status === "pending" && gsF.replayStore.alert === "ok" && Object.keys(gsF.replayStore).join(",") === "status,alert", `the missed consumed mark reads replayStore pending inside the 60 s deadline (alert ok inside its grace period) on /api/gateway-status, words only (${JSON.stringify(gsF?.replayStore)})`);
    const gsC = await fetch(`${C}/api/gateway-status`).then((r) => r.json()).catch(() => ({}));
    ok(gsC?.replayStore?.status === "ok", `control: with no shared store configured nothing is missed (${JSON.stringify(gsC?.replayStore)})`);
    // A route whose run costs something real upstream (model-backed, the
    // tool's own mark) always needs the shared claim: on the same lone
    // container past its window it is refused before any verify, with
    // nothing charged and the claim's own Retry-After, where the fast route
    // above was served.
    let costly = null, acceptK = null;
    for (const e of list.filter((x) => x.modelBacked === true && !isLongRunningSlug(x.slug) && routeOf(x).method === "POST").slice(0, 12)) {
      const u = await fetch(`${F}${routeOf(e).path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      acceptK = u.status === 402 ? acceptOf(u) : null;
      if (acceptK) { costly = e; break; }
    }
    ok(!!costly, `found a model-backed route that quotes a Base payment (${costly?.slug})`);
    if (costly) {
      const k0 = verifies, ks = settles;
      const rk = await fetch(`${F}${routeOf(costly).path}`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": credential(acceptK) }, body: "{}" });
      const bk = await rk.json().catch(() => ({}));
      ok(rk.status === 503 && bk.reason === "replay-store-unavailable" && rk.headers.get("retry-after") === "5", `one container, store out, past the window: a paid call to ${costly.slug} is refused 503 with Retry-After 5 (${rk.status} ${bk.reason || bk.error || ""})`);
      ok(/nothing was charged/.test(bk.error || "") && verifies === k0 && settles === ks, `and says nothing was charged; nothing was verified or settled (verify +${verifies - k0}, settle +${settles - ks})`);
      // Control: the same route with no shared store configured goes on to the paywall.
      const uc = await fetch(`${C}${routeOf(costly).path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const ac = uc.status === 402 ? acceptOf(uc) : null;
      const kc = verifies;
      const rcK = ac ? await fetch(`${C}${routeOf(costly).path}`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": credential(ac) }, body: "{}" }) : null;
      const bcK = rcK ? await rcK.json().catch(() => ({})) : {};
      ok(!!rcK && bcK.reason !== "replay-store-unavailable" && (verifies > kc || rcK.status !== 503), `control: with no shared store configured the same call is not refused for the store (${rcK?.status} ${bcK.reason || ""}; verify +${verifies - kc})`);
    }
    // ...while inside the window (an old container may still serve) it is refused.
    const credG = credential(accept || {});
    const g0 = verifies;
    const rg = await send(G, { "payment-signature": credG });
    const bg = await rg.json().catch(() => ({}));
    ok(rg.status === 503 && bg.reason === "replay-store-unavailable" && verifies === g0, `one container inside its deploy overlap window: refused before any verify (${rg.status} ${bg.reason || ""})`);

    // Live control: two servers on one reachable Redis serve one payment
    // sent to both at once exactly once.
    if (D && E) {
      const credD = credential(accept || {});
      const d0 = settles;
      const [rd, re] = await Promise.all([send(D, { "payment-signature": credD }), send(E, { "payment-signature": credD })]);
      const served = [rd, re].filter((r) => r.status === 200 && r.headers.get("x-replayed-answer") !== "1").length;
      ok(served === 1 && settles === d0 + 1, `live Redis: one payment sent to two containers runs once and settles once (${rd.status}, ${re.status}; settle +${settles - d0})`);

      // The store pauses and then answers, as a paid call arrives inside a
      // deploy overlap window (the shared claim is required there).
      const { createClient } = await import("redis");
      const admin = createClient({ url: LIVE_REDIS });
      admin.on("error", () => {});
      await admin.connect();
      try {
        // Controls first: with the store answering, each server serves a payment.
        const h0 = settles;
        const warmH = await send(H, { "payment-signature": credential(accept || {}) });
        const warmI = await send(I, { "payment-signature": credential(accept || {}) });
        ok(warmH.status === 200 && warmI.status === 200 && settles === h0 + 2, `control: inside the overlap window, with the store answering, both servers serve and settle a payment (${warmH.status}, ${warmI.status}; settle +${settles - h0})`);

        // A 4 s pause against the default 5 s bound: the claim itself waits
        // longer than the 1 s every other command has, is taken when the
        // store answers, and the call is served and settled once.
        const credH = credential(accept || {});
        const h1 = settles, vh = verifies;
        await admin.sendCommand(["CLIENT", "PAUSE", "4000", "ALL"]);
        const tH = Date.now();
        const rh = await send(H, { "payment-signature": credH });
        const tookH = Date.now() - tH;
        const bh = await rh.json().catch(() => ({}));
        ok(rh.status === 200 && settles === h1 + 1 && verifies === vh + 1, `a store paused 4 s under the 5 s bound on a required claim: the paid call is served and settled once (${rh.status} ${bh.reason || ""}; verify +${verifies - vh}, settle +${settles - h1})`);
        ok(tookH >= 3_700, `and it was the store it waited for: the answer came once the pause ended (${tookH} ms)`);
        const againH = await send(H, { "payment-signature": credH });
        ok((againH.status !== 200 || againH.headers.get("x-replayed-answer") === "1") && settles === h1 + 1, `the same payment buys no second run there (${againH.status}; settle +${settles - h1})`);

        // A 5 s pause against a 1 s bound: refused before any verify, while
        // the store is still paused. The first resend is the same request as
        // is, as a buyer sends it (no Idempotency-Key): the idempotency claim
        // the refused call sent during the pause lands late and must be
        // dropped by its token, or the resend is refused 409 as still
        // running for the claim's life.
        const credI = credential(accept || {});
        const i1 = settles, vi = verifies;
        await admin.sendCommand(["CLIENT", "PAUSE", "5000", "ALL"]);
        const tI = Date.now();
        const ri = await send(I, { "payment-signature": credI });
        const tookI = Date.now() - tI;
        const bi = await ri.json().catch(() => ({}));
        ok(ri.status === 503 && bi.reason === "replay-store-unavailable" && ri.headers.get("retry-after") === "5" && tookI < 4_500, `a store paused past the bound on a required claim: the paid call is refused 503 with Retry-After while the store is still paused (${ri.status} ${bi.reason || ""} after ${tookI} ms)`);
        ok(verifies === vi && settles === i1, `nothing was verified or settled for it (verify +${verifies - vi}, settle +${settles - i1})`);
        await admin.ping(); // answers once the pause has ended
        const ri2 = await send(I, { "payment-signature": credI });
        const bi2 = await ri2.json().catch(() => ({}));
        ok(ri2.status === 200 && ri2.headers.get("x-replayed-answer") !== "1" && settles === i1 + 1, `the refused payment was not consumed: sent again as is once the store answers it is served and settled once, never refused as a replay or a run of itself (${ri2.status} ${bi2.reason || ""} ${bi2.error || ""} ${ri2.headers.get("x-payment-replay") || ""}; settle +${settles - i1})`);
        const ri2b = await send(I, { "payment-signature": credI });
        ok(ri2b.status === 200 && ri2b.headers.get("x-replayed-answer") === "1" && settles === i1 + 1, `sent as is once more it replays the stored answer, settled once (${ri2b.status} replayed ${ri2b.headers.get("x-replayed-answer") || "-"}; settle +${settles - i1})`);
        // An answer bought with no key is found by its payment, whatever key a
        // repeat adds (readByPayment, src/idempotency.js): stored, never run.
        const ri3 = await send(I, { "payment-signature": credI, "idempotency-key": `outage-${randomBytes(8).toString("hex")}` });
        ok(ri3.status === 200 && ri3.headers.get("x-idempotent-replay") === "true" && settles === i1 + 1 && verifies === vi + 1, `with a key added it is still the stored answer, verified and settled once (${ri3.status} replayed ${ri3.headers.get("x-idempotent-replay") || "-"}; verify +${verifies - vi}, settle +${settles - i1})`);
        // Another input has no stored answer, so the replay guard alone decides.
        const ri4 = await send(I, { "payment-signature": credI, "idempotency-key": `outage-${randomBytes(8).toString("hex")}` }, "SELECT 2");
        ok(ri4.status === 409 && ri4.headers.get("x-payment-replay") === "consumed" && settles === i1 + 1, `and for another input it is refused as consumed, never settled twice (${ri4.status} ${ri4.headers.get("x-payment-replay") || ""}; settle +${settles - i1})`);
      } finally {
        try { await admin.sendCommand(["CLIENT", "UNPAUSE"]); } catch { /* not paused */ }
        await admin.quit().catch(() => {});
      }
    } else {
      console.log("note - no REDIS_URL given: the live two-container control is skipped (the outage cases above do not need one)");
    }
  }

  // No booted server reached a public chain RPC. The warm-up scan used to
  // start a few seconds after listen whatever the crawler switch said; the
  // servers are given that long before their logs are read.
  {
    const { revenueWarmupEnabled } = await import("../src/revenue-live.js");
    ok(revenueWarmupEnabled({ X402_INDEX_CRAWL: "off" }) === false && revenueWarmupEnabled({ X402_SYNC_ON_START: "false" }) === false && revenueWarmupEnabled({ REVENUE_WARMUP: "off" }) === false && revenueWarmupEnabled({}) === true && revenueWarmupEnabled({ X402_INDEX_CRAWL: "on", X402_SYNC_ON_START: "true" }) === true, "the revenue warm-up is off under X402_INDEX_CRAWL=off, X402_SYNC_ON_START=false or REVENUE_WARMUP=off, else on");
    const serverSrc = serverSource();
    const warmups = serverSrc.match(/revenueSnapshot\(revenueWallets\(\)\)/g) || [];
    const gated = serverSrc.match(/(if \(WALLET_ADDRESS && revenueWarmupEnabled\(\)\) revenueSnapshot\(revenueWallets\(\)\)|if \(revenueWarmupEnabled\(\)\) bootStep\("revenueSnapshot", \(\) => revenueSnapshot\(revenueWallets\(\)\)|if \(revenueWarmupEnabled\(\)\) \{\n  const revenueTick = \(\) => \{ runAsJob\("revenue-snapshot", \(\) => revenueSnapshot\(revenueWallets\(\)\)\))/g) || [];
    ok(gated.length === 3, `server.js starts the three boot warm-ups of the revenue snapshot only through that switch (${gated.length} of 3 gated)`);
    ok(warmups.length === 6, `and every other revenueSnapshot call in server.js is on a request path (${warmups.length} calls in all, expected 6: three warm-ups, three request paths)`);
    await sleep(Math.max(0, 20_000 - (Date.now() - bootedAt)));
    const seen = [...chainReads].filter(([, lines]) => lines.length);
    ok(seen.length === 0, `no booted server reached a public chain RPC (${seen.map(([n, l]) => `${n}: ${l[0]}`).join("; ") || "no chain read logged"})`);
  }
} finally {
  for (const p of procs) { try { p.kill("SIGKILL"); } catch { /* gone */ } }
  facilitator.close();
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}

// ---------------------------------------------------------------- part 2
// The Tempo and card gates in this process, against a shared store that
// throws on every call (the same verdict a dead Redis gives the booted
// servers above). The children are already spawned, so the Tempo and Stripe
// environment set here reaches none of them.
{
  const TREASURY = "0x000000000000000000000000000000000000dEaD";
  const CUR = "0x2000000000000000000000000000000000000000";
  process.env.TEMPO_API_KEY = "test-tempo-key";
  process.env.TEMPO_RECIPIENT_ADDRESS = TREASURY;
  process.env.TEMPO_CURRENCY = CUR;
  process.env.STRIPE_SECRET_KEY = "sk_test_fakekey";
  process.env.STRIPE_PROFILE_ID = "profile_test_fake";
  // The gates' modules choose their backend at import (scripts/lib/offline-stores.js):
  // per-process here, whatever the caller exported for the live control above.
  for (const k of ["REDIS_URL", "STATE_DATABASE_URL", "STATE_DATABASE_URL_FOR_TEST", "LEDGER_JOURNAL_REDIS"]) delete process.env[k];
  const [express, { Challenge, Credential, Store }, { default: Stripe }, { stripe: stripeMethods }, { createHmac }, { createTempoGate }, { createStripeGate }, { createReplayGuard }, { __setTestClient }, { abortInFlightComposites, drainSignal }] = await Promise.all([
    import("express").then((m) => m.default), import("mppx"), import("stripe"), import("mppx/server"), import("node:crypto"),
    import("../src/mpp-tempo.js"), import("../src/mpp-stripe.js"), import("../src/replay-guard.js"), import("../src/shared-limit.js"), import("../src/drain-abort.js"),
  ]);
  const { TEMPO_REFUSAL_CLASSES, TEMPO_PUSH_NOT_CHECKED } = await import("../src/mpp-tempo.js");
  const broken = { get: async () => { throw new Error("simulated outage"); }, set: async () => { throw new Error("simulated outage"); }, del: async () => { throw new Error("simulated outage"); }, expire: async () => { throw new Error("simulated outage"); } };
  const e0 = console.error, w0 = console.warn;
  const quiet = async (fn) => { console.error = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.error = e0; console.warn = w0; } };
  const listen = (app) => new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r({ s, url: `http://127.0.0.1:${s.address().port}` })); });
  const overlap = process.env.DEPLOY_OVERLAP_SECONDS;
  const inside = () => { process.env.DEPLOY_OVERLAP_SECONDS = "3600"; };
  const past = () => { process.env.DEPLOY_OVERLAP_SECONDS = "0"; };

  // --- the Tempo gate: a pull credential, a push credential, and a push
  // credential the route refuses (long-running: the owed-booking path).
  const SECRET = "outage-secret", REALM = "test.local", SENDER = "0x5555555555555555555555555555555555555555";
  let credSeq = 0;
  const tempoChallenge = () => Challenge.from({ realm: REALM, method: "tempo", intent: "charge", expires: new Date(Date.now() + 60_000 + (++credSeq) * 1000), request: { amount: "50000", currency: CUR, decimals: 6, recipient: TREASURY, methodDetails: { chainId: 4217 } }, secretKey: SECRET });
  const pullCred = () => Credential.serialize({ challenge: tempoChallenge(), payload: { type: "transaction", signature: "0x76" + "00".repeat(60) }, source: `did:pkh:eip155:4217:${SENDER}` });
  const pushCred = (hash) => Credential.serialize({ challenge: tempoChallenge(), payload: { hash, type: "hash" }, source: `did:pkh:eip155:4217:${SENDER}` });
  const tempo = { validates: 0, broadcasts: 0, runs: 0, booked: 0 };
  const tempoApp = express();
  tempoApp.use(express.json());
  tempoApp.use(createTempoGate({
    secretKey: SECRET, realm: REALM, replayGuard: createReplayGuard(),
    priceFor: (_m, path) => (path === "/paid" ? { priceUsd: 0.05 } : path === "/long" ? { priceUsd: 0.05, longRunning: true } : null),
    validate: async () => { tempo.validates++; return tempo.validateAnswer || { ok: true, validation: {} }; },
    broadcast: async () => { tempo.broadcasts++; return { ok: true, receipt: { method: "tempo", status: "success", reference: `0xr${tempo.broadcasts}`, timestamp: new Date().toISOString() } }; },
    pushSender: async () => SENDER,
    onPushInputRefused: async () => { tempo.booked++; return true; },
    onPushNotClaimed: async () => { tempo.booked++; return true; },
    pushClaimAllowed: () => true, pushRowOf: () => null,
  }));
  tempoApp.use((req, res, next) => (req.tempoSettling ? next() : res.status(402).json({ error: "Payment Required" })));
  tempoApp.post("/paid", (req, res) => { tempo.runs++; res.json({ ok: true }); });
  tempoApp.post("/long", (req, res) => { tempo.runs++; res.json({ ok: true }); });
  const T = await listen(tempoApp);
  const tempoPost = (path, cred) => fetch(`${T.url}${path}`, { method: "POST", headers: { "content-type": "application/json", Authorization: cred }, body: JSON.stringify({ text: "x" }) });
  const snap = () => ({ ...tempo });
  const delta = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, b[k] - a[k]]));

  // --- the card gate.
  const STRIPE_SECRET = createHmac("sha256", process.env.STRIPE_SECRET_KEY).update("mpp-challenge-signing").digest("base64");
  const stripeMethod = stripeMethods.spt({ client: new Stripe("sk_test_fakekey"), networkId: process.env.STRIPE_PROFILE_ID, paymentMethodTypes: ["card"], livemode: false, store: Store.memory() });
  const cardCred = () => Credential.serialize({ challenge: Challenge.fromMethod(stripeMethod, { realm: REALM, expires: new Date(Date.now() + 60_000), request: { amount: "0.50", currency: "usd", decimals: 2, networkId: process.env.STRIPE_PROFILE_ID, paymentMethodTypes: ["card"] }, secretKey: STRIPE_SECRET }), payload: { type: "spt", spt: `spt_test_${++credSeq}` } });
  const card = { captures: 0, runs: 0 };
  const cardApp = express();
  cardApp.use(createStripeGate({
    secretKey: STRIPE_SECRET, realm: REALM, replayGuard: createReplayGuard(), checkToken: async () => ({ ok: true }),
    priceFor: (_m, path) => (path === "/paid" ? { priceUsd: 0.5, identityBound: false } : null),
    validate: async () => ({ ok: true, validation: {} }),
    settle: async () => { card.captures++; return { ok: true, receipt: { method: "stripe", status: "success", reference: `pi_test_${card.captures}`, timestamp: new Date().toISOString() } }; },
  }));
  cardApp.use((req, res, next) => (req.stripeSettling ? next() : res.status(402).json({ error: "Payment Required" })));
  cardApp.post("/paid", (req, res) => { card.runs++; res.json({ ok: true }); });
  const S = await listen(cardApp);
  const cardPost = () => fetch(`${S.url}/paid`, { method: "POST", headers: { Authorization: cardCred() } });

  const refused = async (r) => { const b = await r.clone().json().catch(() => ({})); return r.status === 503 && b.reason === "replay-store-unavailable" && r.headers.get("retry-after") === "5" && /in about 5 seconds/.test(b.error || "") && !/30 seconds/.test(b.error || ""); };
  __setTestClient(broken);
  try {
    // Inside the overlap window: refused before the handler, nothing claimed,
    // nothing broadcast, nothing captured, nothing booked.
    inside();
    let t0 = snap();
    let r = await quiet(() => tempoPost("/paid", pullCred()));
    let d = delta(t0, snap());
    const pullBody = await r.clone().json().catch(() => ({}));
    ok(await refused(r) && d.runs === 0 && d.broadcasts === 0 && pullBody.charged === false, `tempo pull credential, store out, inside the window: refused 503 with Retry-After before the handler, nothing broadcast, charged:false (${r.status}; ${JSON.stringify(d)})`);
    t0 = snap();
    r = await quiet(() => tempoPost("/paid", pushCred("0x" + "a1".repeat(32))));
    const pb = await r.clone().json().catch(() => ({}));
    d = delta(t0, snap());
    ok(await refused(r) && pb.transferClaimed === false && d.runs === 0 && d.broadcasts === 0 && d.booked === 0, `tempo push credential, store out, inside the window: refused 503 before the transfer is claimed or finalized, nothing booked (${r.status}; ${JSON.stringify(d)})`);
    // A push credential names a transfer the buyer already sent: the body says
    // it was not claimed and once final still pays, never "not charged".
    ok(!("charged" in pb) && typeof pb.error === "string" && pb.error.includes(TEMPO_PUSH_NOT_CHECKED.tail.trim().replace(/^, /, "")) && /same credential/.test(pb.error) && !/is final on chain/.test(pb.error) && !/not charged|nothing was charged|not claimed or charged/i.test(pb.error) && pb.hint === TEMPO_PUSH_NOT_CHECKED.hint, `its body says the transfer is final, unclaimed and still pays, with no charged field (${JSON.stringify(pb).slice(0, 240)})`);
    // A push credential the ROUTE refuses (long-running: the owed-booking
    // path) meets the same store state before its claim: the same 503, so
    // the buyer does not read a verdict on a transfer nothing checked. The
    // transfer was already sent, so the body never says "not charged"; it
    // says the transfer is booked as owed once the credential returns.
    t0 = snap();
    r = await quiet(() => tempoPost("/long", pushCred("0x" + "b2".repeat(32))));
    const rb = await r.clone().json().catch(() => ({}));
    d = delta(t0, snap());
    ok(await refused(r) && rb.transferClaimed === false && d.runs === 0 && d.broadcasts === 0 && d.booked === 0 && d.validates === 0, `tempo push credential on a route that refuses it, store out, inside the window: refused 503 with Retry-After before the claim, no relay call, no handler, nothing booked as owed (${r.status}; ${JSON.stringify(d)})`);
    ok(typeof rb.error === "string" && !/is final on chain/.test(rb.error) && /recorded as owed/.test(rb.error) && !/not charged|nothing was charged|no run was started/i.test(rb.error) && !("charged" in rb), `its body says the transfer will be booked as owed when the credential returns, never that it is final (unread) or that nothing was charged (${JSON.stringify(rb).slice(0, 200)})`);
    const c0 = { ...card };
    r = await quiet(() => cardPost());
    ok(await refused(r) && card.runs === c0.runs && card.captures === c0.captures, `card credential, store out, inside the window: refused 503 with Retry-After before the handler, nothing captured (${r.status}; runs +${card.runs - c0.runs}, captures +${card.captures - c0.captures})`);

    // Every Tempo 503 a push credential can meet from validate (the relay
    // unreachable, our key refused, its dependency down), with and without a
    // quotable relay message: none says "not charged" or carries charged:false.
    past();
    const push503 = Object.entries(TEMPO_REFUSAL_CLASSES).filter(([, c]) => c.status === 503).map(([cls]) => cls);
    const push503Bad = [];
    for (const cls of push503) {
      for (const relayMessage of [null, "database temporarily unavailable"]) {
        tempo.validateAnswer = { ok: false, cls, error: "stub", relayMessage };
        const pr = await quiet(() => tempoPost("/paid", pushCred("0x" + randomBytes(32).toString("hex"))));
        const txt = await pr.text();
        if (pr.status !== 503 || /not charged|nothing was charged|"charged"\s*:\s*false/i.test(txt) || !/"transferClaimed"\s*:\s*false/.test(txt)) push503Bad.push(`${cls}${relayMessage ? "+msg" : ""}:${pr.status}:${txt.slice(0, 120)}`);
      }
    }
    tempo.validateAnswer = null;
    ok(push503.length >= 3 && push503Bad.length === 0, `every Tempo 503 for a push credential (${push503.length} classes, with and without a relay message) says the transfer was not claimed and never "not charged" (${push503Bad.join(" | ")})`);

    // Past the window, one container: served on the per-process claim, once.
    t0 = snap();
    const pull = pullCred();
    r = await quiet(() => tempoPost("/paid", pull));
    d = delta(t0, snap());
    ok(r.status === 200 && d.runs === 1 && d.broadcasts === 1, `tempo pull credential past the window: served and broadcast once on the per-process claim (${r.status}; ${JSON.stringify(d)})`);
    t0 = snap();
    r = await quiet(() => tempoPost("/paid", pull));
    d = delta(t0, snap());
    ok(r.status === 402 && d.runs === 0 && d.broadcasts === 0, `and the same credential buys no second run there (${r.status}; ${JSON.stringify(d)})`);
    t0 = snap();
    r = await quiet(() => tempoPost("/paid", pushCred("0x" + "c3".repeat(32))));
    d = delta(t0, snap());
    ok(r.status === 200 && d.runs === 1 && d.broadcasts === 1, `tempo push credential past the window: claimed and served once (${r.status}; ${JSON.stringify(d)})`);
    const c1 = { ...card };
    r = await quiet(() => cardPost());
    ok(r.status === 200 && card.runs === c1.runs + 1 && card.captures === c1.captures + 1, `card credential past the window: served and captured once (${r.status})`);

    // Draining (SIGTERM: the replacement container is live), past the
    // window: the shared claim is required again on every gate. The drain
    // signal is one-way, so this runs last.
    abortInFlightComposites("test drain");
    ok(drainSignal().aborted === true, "the drain signal the x402 dispatcher reads is set");
    t0 = snap();
    r = await quiet(() => tempoPost("/paid", pullCred()));
    d = delta(t0, snap());
    ok(await refused(r) && d.runs === 0 && d.broadcasts === 0, `draining: a tempo pull credential is refused 503 before the handler (${r.status}; ${JSON.stringify(d)})`);
    t0 = snap();
    r = await quiet(() => tempoPost("/paid", pushCred("0x" + "d4".repeat(32))));
    d = delta(t0, snap());
    ok(await refused(r) && d.runs === 0 && d.broadcasts === 0 && d.booked === 0, `draining: a tempo push credential is refused 503 before the transfer is claimed (${r.status}; ${JSON.stringify(d)})`);
    const c2 = { ...card };
    r = await quiet(() => cardPost());
    ok(await refused(r) && card.runs === c2.runs && card.captures === c2.captures, `draining: a card credential is refused 503 before the handler, nothing captured (${r.status})`);
  } finally {
    __setTestClient(null);
    if (overlap === undefined) delete process.env.DEPLOY_OVERLAP_SECONDS; else process.env.DEPLOY_OVERLAP_SECONDS = overlap;
    T.s.close(); S.s.close();
  }
}
if (failed) for (const [name, log] of logs) for (const l of log.slice(-15)) console.error(`  server ${name}:`, l);
console.log(`\ntest-replay-store-outage: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

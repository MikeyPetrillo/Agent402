#!/usr/bin/env node
// A challenge must outlive the run it pays for (src/challenge-life.js), and
// the settle breaker keys an address by its IPv6 /64.
//
// Booted PAID server (scripts/lib/paid-wires-rig.js) with the card gate on:
// the model upstream, the card token read and the card processor are local
// stubs (the preload sends the card client's requests to the rig and refuses,
// loudly, any other connection that is not loopback; the rig fails the suite
// if the server tried one). The stub declines a capture unless told
// otherwise, so a card run that reaches the handler ends 402 (not captured)
// after one upstream call and one capture attempt.
//   - Card: a challenge with a few seconds left is refused BEFORE the handler
//     (402, a fresh challenge, no upstream call, nothing charged); the same
//     credential shape with a full life reaches the handler (control).
//   - Tempo pull: the same rule; a challenge with a full life settles.
//   - MPP evm: the shim settles by the authorization's own validBefore, so a
//     challenge that expires during the run still settles (the rule is not
//     needed there, and is not applied).
//   - The breaker: card runs from one address use up its count; another
//     address in the same IPv6 /64 is refused with it, and an address in
//     another /64 is served.
// And the decision itself, offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import "./lib/file-mode.js";
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { bootPaidWires, sleep } from "./lib/paid-wires-rig.js";
import { waitUntil } from "./lib/wait-until.js";
import { challengeLifeShortfall, CAPTURE_ALLOWANCE_SECONDS, routeRunSeconds } from "../src/challenge-life.js";
import { createCutRuns, CUT_RUNS_MAX } from "../src/tempo-cut-runs.js";
import { createMemoryLimits } from "../src/shared-limits.js";
import { STRIPE_DEFAULT_RUN_SECONDS } from "../src/mpp-stripe.js";

let pass = 0, rig = null;
const fail = async (m) => { console.error(`FAIL - ${m}`); for (const l of (rig?.log() || "").split("\n").filter(Boolean).slice(-20)) console.error("  server:", l.slice(0, 300)); await rig?.stop().catch(() => {}); process.exit(1); };
const ok = async (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else await fail(m); };

// ---- the decision, offline ----
{
  const now = 1_000_000;
  const at = (s) => now + s * 1000;
  await ok(challengeLifeShortfall({ expiresAtMs: at(CAPTURE_ALLOWANCE_SECONDS), nowMs: now }) === null, "a route with no run bound needs the capture allowance, and exactly that passes");
  await ok(challengeLifeShortfall({ expiresAtMs: at(CAPTURE_ALLOWANCE_SECONDS - 1), nowMs: now })?.requiredSeconds === CAPTURE_ALLOWANCE_SECONDS, "one second under the allowance is short");
  await ok(challengeLifeShortfall({ expiresAtMs: at(29), defaultRunSeconds: 20, nowMs: now })?.remainingSeconds === 29 && challengeLifeShortfall({ expiresAtMs: at(30), defaultRunSeconds: 20, nowMs: now }) === null, "a gate's default run seconds are added for a route with none of its own");
  await ok(challengeLifeShortfall({ expiresAtMs: at(100), runSeconds: 180, defaultRunSeconds: 20, nowMs: now })?.requiredSeconds === 190 && challengeLifeShortfall({ expiresAtMs: at(190), runSeconds: 180, nowMs: now }) === null, "a route's own run bound replaces the default");
  await ok(challengeLifeShortfall({ expiresAtMs: NaN, nowMs: now }) === null, "an expiry that does not parse is left to the expiry check");
  await ok(routeRunSeconds("v1-videos") === 240 && routeRunSeconds("sql-guard") === 0 && routeRunSeconds("toString") === 0, "a route's run seconds are the measured table's, 0 for a route with none");
}

// ---- when an account's payments settle before the work, offline ----
{
  let t = Date.now();
  const limits = createMemoryLimits(), runs = createCutRuns({ now: () => t, limits });
  for (let k = 0; k < CUT_RUNS_MAX - 1; k++) await runs.cut("a", 10);
  await ok(await runs.due("a", 10) === false, "under the limit a payment settles after the work");
  await runs.cut("a", 10);
  await ok(await runs.due("a", 10) === true && await runs.due("a", 100) === false && await runs.due("b", 10) === false, "at it, it settles first, for a run of that price; another account's does not");
  for (let k = 0; k < 600; k++) await runs.paid("a", 1);
  for (let k = 0; k < 63; k++) await runs.cut("a", 10);
  await ok(await runs.due("a", 10) === true, "cheap settled runs count for what they paid, however many");
  for (let k = 0; k < 6; k++) { await runs.cut("alt", 10); await runs.paid("alt", 10); }
  await ok(await runs.due("alt", 10) === true, "paying for every other run does not keep the rest free");
  for (let k = 0; k < 40; k++) await runs.paid("steady", 10);
  for (let k = 0; k < 8; k++) await runs.cut("steady", 10);
  await ok(await runs.due("steady", 10) === false, "control: a wallet that pays for nearly all its runs is served first as ever");
  await ok(await runs.due("fresh", 10, 20) === false && await runs.due("fresh", 10, 30) === true, "runs still going on payments about to end count as at risk");
  t += 15 * 60_000 + 1;
  await ok(await runs.due("a", 10) === false, "the window passes");
  const other = createCutRuns({ now: () => t, limits });
  for (let k = 0; k < CUT_RUNS_MAX; k++) await other.cut("c", 10);
  await ok(await runs.due("c", 10) === true, "one count for every replica");
  // A failing model is not the buyer's doing.
  const f = createCutRuns({ now: () => t, limits: createMemoryLimits() });
  for (let k = 0; k < 12; k++) await f.cut("d", 10);
  const before = await f.due("d", 10);
  await f.failed("d", 10);
  await ok(before === true && await f.due("d", 10) === false, "one failure after a payment clears an account's cut runs");
  for (let k = 0; k < 12; k++) await f.cut("d", 10);
  await f.failed("d", 10);
  await ok(await f.due("d", 10) === true, "a second in the window clears one run only, so failures a buyer causes buy no second burst");
  // Twenty that end together after forty cut runs: one clears them, each other one its own price at most.
  {
    const lim = createMemoryLimits(), slow = new Proxy(lim, { get: (o, k) => (typeof o[k] === "function" ? async (...args) => { await sleep(1); const r = await o[k](...args); await sleep(1); return r; } : o[k]) });
    const g = createCutRuns({ now: () => t, limits: slow });
    for (let k = 0; k < 40; k++) await g.cut("h", 10);
    await Promise.all(Array.from({ length: 20 }, () => g.failed("h", 10)));
    let more = 0; while (more < 900 && !await g.due("h", 10)) { await lim.windowAdd("tempo-cut", "h", { windowMs: 900_000, member: `x${more}`, weight: 10, now: t }); more++; }
    await ok(more >= 3 && more <= 19 + 3, `twenty failures at once allow ${more} more unpaid runs, never a full clear each`);
  }
  await ok(await createCutRuns({ limits: { windowReadMany: async () => ({ ok: false }) } }).due("c", 10) === false, "a store that does not answer changes nothing");
}

// ---- the preload refuses, loudly, a connection that is not loopback ----
{
  const run = (code, env = {}) => spawnSync(process.execPath, ["--import", "./scripts/lib/paid-wires-preload.js", "--input-type=module", "-e", code], { cwd: new URL("..", import.meta.url), env: { ...process.env, ...env }, encoding: "utf8", timeout: 20_000 });
  const viaHttps = run(`import https from "node:https"; const r = https.request({ host: "api.third-party.invalid", port: 443, path: "/v1/x", method: "POST" }); r.on("error", (e) => { console.log("ERR " + e.code); }); r.end();`);
  await ok(/\[paid-wires-preload\] BLOCKED outbound connection to api\.third-party\.invalid/.test(viaHttps.stderr) && /ERR ECONNREFUSED/.test(viaHttps.stdout), `the preload refuses an https request to a host that is not loopback and says so (${viaHttps.stderr.trim().slice(0, 90)})`);
  const viaNet = run(`import net from "node:net"; const s = net.connect(443, "203.0.113.9"); s.on("error", (e) => { console.log("ERR " + e.code); });`);
  await ok(/BLOCKED outbound connection to 203\.0\.113\.9/.test(viaNet.stderr) && /ERR ECONNREFUSED/.test(viaNet.stdout), "a raw socket to an address that is not loopback is refused the same way");
  const local = run(`import http from "node:http"; const srv = http.createServer((q, s) => { s.end("local " + q.url); }); await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const body = await new Promise((r) => http.get({ host: "127.0.0.1", port: srv.address().port, path: "/x" }, (res) => { let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => r(b)); })); console.log(body); srv.close();`);
  await ok(local.status === 0 && /local \/x/.test(local.stdout) && !/BLOCKED/.test(local.stderr), "a loopback connection is left alone");
}

const SK = "sk_test_challenge_life_never_used", PROFILE = "profile_test_challenge_life";
const CHAT = { method: "POST", path: "/v1/premium/chat/completions", body: { messages: [{ role: "user", content: "say ok" }], max_tokens: 16 } };
const SQL = { method: "POST", path: "/api/sql-guard", body: { sql: "select 1" } };
const MAX = 3;
rig = await bootPaidWires({ label: "challenge-life", env: {
  STRIPE_SECRET_KEY: SK, STRIPE_PROFILE_ID: PROFILE, STRIPE_WEBHOOK_SECRET: "", STRIPE_TOKEN_STUB: "on",
  GATEWAY_SETTLE_BREAKER_MAX: String(MAX), GATEWAY_SETTLE_BREAKER_UNKNOWN_MAX: String(MAX), GATEWAY_SETTLE_BREAKER_WINDOW_MS: "600000", TRUST_PROXY_HOPS: "1", GATEWAY_SETTLE_FIRST_BUDGET_USD: "1000",
} });
const { Challenge, Credential } = rig;
// A Tempo wallet's first call on a route with a settle point is paid before
// the work (scripts/test-tempo-unpaid-runs.js). The cases below are about a
// wallet that has paid here, so each starts with one such call behind it
// (seasoned), and its counts are read from there (outcomesOf).
const baseOf = new Map();
const outcomesOf = (w) => { const o = rig.outcomesOf(w), b = baseOf.get(w); return b ? { ...o, attempts: o.attempts - b.attempts, settled: o.settled - b.settled } : o; };
const seasoned = async (w) => {
  const delay = rig.st.llmDelayMs;
  rig.st.llmDelayMs = 0;
  const r = await rig.pay(w, CHAT);
  rig.st.llmDelayMs = delay;
  if (r.status !== 200) await fail(`a new Tempo wallet's first call is served (${r.status} ${r.text.slice(0, 200)})`);
  baseOf.set(w, { ...rig.outcomesOf(w) });
  return w;
};
try {
  const o = await rig.offerOf(CHAT);
  const seen = o.challenges.find((c) => c.method === "stripe");
  await ok(!!seen && Date.parse(seen.expires) - Date.now() > 200_000, `the route offers a card challenge with minutes of life (${seen ? Math.round((Date.parse(seen.expires) - Date.now()) / 1000) : "none"} s)`);
  const cardSecret = createHmac("sha256", SK).update("mpp-challenge-signing").digest("base64");
  let n = 0;
  const card = (ttlSeconds, ip) => ({
    Authorization: Credential.serialize({ challenge: Challenge.from({ ...seen, id: undefined, expires: new Date(Date.now() + ttlSeconds * 1000 + (n++)), secretKey: cardSecret }), payload: { type: "spt", spt: `spt_test_token_${n}` } }),
    ...(ip ? { "X-Forwarded-For": ip } : {}),
  });
  const need = STRIPE_DEFAULT_RUN_SECONDS + CAPTURE_ALLOWANCE_SECONDS;

  // Card, a challenge about to expire: refused before the handler.
  rig.st.llmDelayMs = 3000;
  for (const ttl of [3, need - 3]) {
    const c0 = rig.st.completions, t0 = Date.now();
    const r = await rig.send(CHAT, card(ttl, "198.51.100.7"));
    await ok(r.status === 402 && rig.st.completions === c0 && Date.now() - t0 < 2500, `card: a challenge with ${ttl} s left is refused before the handler (${r.status}, upstream calls +${rig.st.completions - c0}, ${Date.now() - t0} ms)`);
    await ok(/expires in about \d+ s/.test(r.text) && /Nothing ran and nothing was charged/.test(r.text) && /fresh challenge/.test(r.text), `card: the refusal says the challenge expires before the run can finish, that nothing ran or was charged, and to take a fresh challenge (${r.text.slice(0, 140).replace(/\s+/g, " ")}...)`);
    await ok(/method="stripe"/.test(r.headers.get("www-authenticate") || ""), "card: the refusal carries a fresh card challenge");
  }
  // Card, a challenge with its full life: the handler runs (control).
  {
    const c0 = rig.st.completions, k0 = rig.st.captures;
    const r = await rig.send(CHAT, card(280, "198.51.100.8"));
    await ok(rig.st.completions === c0 + 1 && rig.st.captures === k0 + 1 && r.status === 402 && /did not capture/.test(r.text), `card: a challenge with its full life reaches the handler, and one capture is attempted after it at the local stub, which declines (${r.status}, upstream calls +${rig.st.completions - c0}, captures +${rig.st.captures - k0})`);
    rig.st.stripeCapture = "ok";
    const paid = await rig.send(CHAT, card(280, "198.51.100.10"));
    rig.st.stripeCapture = "decline";
    await ok(paid.status === 200 && rig.st.captures === k0 + 2 && !!paid.headers.get("payment-receipt"), `card: a capture the stub accepts is a served call with a receipt (${paid.status})`);
    const k1 = rig.st.captures;
    await rig.send(CHAT, card(3, "198.51.100.11"));
    await ok(rig.st.captures === k1, "card: a challenge refused for its remaining life attempts no capture");
  }
  // Card, a challenge that would expire mid-run on a handler that reads its
  // window: the model call is cut off before the expiry, uncharged.
  {
    rig.st.llmDelayMs = 30_000;
    const c0 = rig.st.completions, t0 = Date.now();
    const r = await rig.send(CHAT, card(need + 6, "198.51.100.9"));
    const took = Date.now() - t0;
    rig.st.llmDelayMs = 0;
    await ok(r.status === 504 && rig.st.completions === c0 + 1 && took < (need + 6 - CAPTURE_ALLOWANCE_SECONDS) * 1000, `card: a model call still running when the capture must begin is cut off (${r.status} after ${took} ms)`);
  }
  rig.st.llmDelayMs = 0;

  // Tempo pull: the same rule.
  {
    const w = await rig.wallet("tempo");
    const c0 = rig.st.completions, v0 = rig.st.verifies;
    const r = await rig.pay(w, CHAT, { ttlMs: 4000 });
    await ok(r.status === 402 && rig.st.completions === c0 && outcomesOf(w).attempts === 0, `Tempo pull: a challenge with 4 s left is refused before the handler (${r.status}, upstream calls +${rig.st.completions - c0})`);
    await ok(/expires in about \d+ s/.test(r.text) && /Nothing ran and nothing was charged/.test(r.text) && rig.st.verifies === v0, `Tempo pull: the refusal says why, and the relay was not asked (${r.text.slice(0, 120).replace(/\s+/g, " ")}...)`);
    const good = await rig.pay(w, CHAT);
    await ok(good.status === 200 && outcomesOf(w).settled === 1, `Tempo pull: a challenge with its full life is served and settled (${good.status})`);
    const older = await rig.wallet("tempo"), { Authorization: canon } = await rig.credentialFor(older, CHAT);
    const padded = await rig.send(CHAT, { Authorization: `Payment ${Buffer.from(canon.slice(8), "base64url").toString("base64")}` });
    await ok(padded.status === 200 && outcomesOf(older).settled === 1, `Tempo pull: a credential an older client wrote in padded standard base64 is served too (${padded.status})`);
    const edge = await rig.pay(w, SQL, { ttlMs: (CAPTURE_ALLOWANCE_SECONDS + 3) * 1000 });
    await ok(edge.status === 200 && outcomesOf(w).settled === 2, `Tempo pull: a challenge just past the allowance is served and settled on a fast run (${edge.status})`);
    const short = await rig.pay(w, SQL, { ttlMs: (CAPTURE_ALLOWANCE_SECONDS - 3) * 1000 });
    await ok(short.status === 402 && outcomesOf(w).attempts === 2, `Tempo pull: one just under it is refused before the handler (${short.status})`);
  }
  // Tempo pull: the moment the broadcast must begin is the run's window, so a
  // model call still running then is cut off instead of being served unpaid.
  {
    const w = await seasoned(await rig.wallet("tempo"));
    rig.st.llmDelayMs = 30_000;
    const c0 = rig.st.completions, t0 = Date.now();
    const r = await rig.pay(w, CHAT, { ttlMs: 22_000 });
    const took = Date.now() - t0;
    rig.st.llmDelayMs = 0;
    await ok(r.status === 504 && rig.st.completions === c0 + 1 && took < 12_000 && outcomesOf(w).attempts === 0, `Tempo pull: a model call still running when the broadcast must begin is cut off, unsettled (${r.status} after ${took} ms)`);
  }
  // Tempo pull: a wallet emptied while the run is under way is served work it
  // cannot be charged for; after two, its next payment settles first.
  {
    const w = await seasoned(await rig.wallet("tempo"));
    const c0 = rig.st.completions, codes = [];
    for (let i = 0; i <= MAX; i++) {
      rig.fund(w, 100_000_000n);
      rig.st.llmDelayMs = 400;
      const run = rig.pay(w, CHAT);
      await waitUntil(() => rig.st.completions > c0 + i, { deadlineMs: i < MAX ? 20_000 : 1500 });
      rig.fund(w, 0n);
      codes.push((await run).status);
      await sleep(50);
    }
    rig.st.llmDelayMs = 0;
await ok(codes.slice(0, 2).every((c) => c === 402) && codes[2] === 200 && outcomesOf(w).settled === 1, `Tempo pull: funds moved mid-run fail at the broadcast; after two the next payment is taken before the model call, and emptying the wallet saves nothing (${codes.join(",")}, settled ${outcomesOf(w).settled})`);
  }
  // Tempo pull: runs cut off by the payment's own life, with the stock client's credential throughout.
  const tally = (rs) => rs.reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {});
  const funded = async () => { const w = await rig.wallet("tempo"); rig.fund(w, 1_000_000_000n); return seasoned(w); };
  const atOnce = (w, n, opts) => Promise.all(Array.from({ length: n }, () => rig.pay(w, CHAT, opts)));
  const honest = await funded();
  const unpaidOf = (w, c0) => rig.st.completions - c0 - outcomesOf(w).settled;
  {
    const w = await funded();
    rig.st.llmDelayMs = 4000;
    // Connects 15 ms apart (a listen backlog is 128); all are in flight together.
    const rs = await Promise.all(Array.from({ length: 180 }, async (_, i) => { await sleep(i * 15); return rig.pay(w, CHAT); }));
    await ok(tally(rs)[200] === 180, `honest: 180 at once from an account with no cut run: ${JSON.stringify(tally(rs))}`);
  }
  {
    rig.st.llmDelayMs = 30_000;
    const one = await rig.pay(honest, CHAT);
    rig.st.llmDelayMs = 1500;
    const rs = await atOnce(honest, 24);
    await ok(one.status === 504 && tally(rs)[200] === 24, `honest: one long call cut, then 24 short calls at once: ${JSON.stringify(tally(rs))}`);
  }
  {
    // The chain read that checks an account's own key is slow (our load, or the RPC's): still an ordinary buyer.
    rig.st.codeReadDelayMs = 60_000; rig.st.llmDelayMs = 1500;
    const rs = await atOnce(await funded(), 24);
    rig.st.codeReadDelayMs = 0;
    await ok(tally(rs)[200] === 24, `honest: 24 at once while the account's key read never answers: ${JSON.stringify(tally(rs))}`);
  }
  // Past a few cut runs the payment settles first, and the slow call, longer than any pull lives, is served.
  {
    const w = await funded(), c0 = rig.st.completions;
    rig.st.llmDelayMs = 30_000;
    const nine = await atOnce(w, 9);
    const hung = atOnce(w, 4);
    await sleep(1500);
    const quick = await Promise.all(Array.from({ length: 24 }, () => rig.pay(w, SQL)));
    await ok(tally(nine)[504] === 9 && tally(quick)[200] === 24, `honest: one hung model leaves the account's other routes alone: ${JSON.stringify(tally(quick))}`);
    const slow = await hung;
    await ok(tally(slow)[200] === 4 && slow.every((r) => r.headers.get("payment-receipt")), `honest: the next calls of the 30 s model are paid first and served: ${JSON.stringify(tally(slow))}`);
    rig.st.llmDelayMs = 1500;
    const rs = await atOnce(w, 10), o = outcomesOf(w);
    await ok(tally(rs)[200] === 10 && o.attempts === 38 && o.settled === 38 && unpaidOf(w, c0) === 9 - 24, `honest: then 10 short calls at once: ${JSON.stringify(tally(rs))}; every served call settled once (${JSON.stringify(o)})`);
  }
  // Paid first, then the model fails: owed once, and the same payment sent again runs it free, once.
  {
    const w = await funded(), statusOf = async (tx) => (await (await fetch(`${rig.url}/api/refunds/lookup?tx=${tx}`)).json().catch(() => ({})));
    rig.st.llmDelayMs = 30_000; await atOnce(w, CUT_RUNS_MAX);
    rig.st.llmDelayMs = 0; rig.st.llmStatus = 500;
    const cred = await rig.credentialFor(w, CHAT), r = await rig.send(CHAT, cred), tx = r.json?.transaction;
    await ok(r.status >= 500 && r.json?.charged === true && r.json.refundOwed === true && r.json.retry === "same-payment" && !/not charged|nothing was charged/i.test(r.text), `a run that fails after its payment says it is owed, and free with the same payment (${r.status} ${r.text.slice(0, 160)})`);
    await ok(/^0x[0-9a-f]{64}$/.test(tx) && !!await waitUntil(async () => /owed/.test(JSON.stringify(await statusOf(tx))), { deadlineMs: 10_000, stepMs: 50 }), "and the debt is on the books, under its own transaction");
    const other = await rig.send({ ...CHAT, body: { ...CHAT.body, max_tokens: 17 } }, cred);
    const bad = await rig.send(CHAT, cred);
    rig.st.llmStatus = 0;
    const c1 = rig.st.completions, [x, y] = await Promise.all([rig.send(CHAT, cred), rig.send(CHAT, cred)]), served = [x, y].find((q) => q.status === 200);
    await ok(other.status === 402 && bad.status >= 500 && bad.json?.refundOwed === true, `the payment runs no other request, and a resend that fails again is still owed (${other.status}, ${bad.status})`);
    await ok(!!served && [x, y].filter((q) => q.status === 200).length === 1 && !!served.headers.get("payment-receipt") && rig.st.completions - c1 === 1 && outcomesOf(w).settled === 1, `sent twice at once it is served once, free: ${x.status}, ${y.status}, ${outcomesOf(w).settled} payment taken`);
    await ok(!!await waitUntil(async () => !/"owed"/.test(JSON.stringify(await statusOf(tx))), { deadlineMs: 10_000, stepMs: 50 }), `and nothing is owed any more (${JSON.stringify(await statusOf(tx)).slice(0, 160)})`);
    const c2b = rig.st.completions, spent = await rig.send(CHAT, cred);
    await ok(spent.status === 402 && spent.json?.charged !== false && rig.st.completions === c2b && outcomesOf(w).settled === 1, `a served payment buys nothing more (${spent.status})`);
    // A payment that does not settle there runs nothing.
    const p = await funded(); rig.st.llmDelayMs = 30_000; await atOnce(p, CUT_RUNS_MAX);
    rig.st.llmDelayMs = 0; rig.fund(p, 10_000_000n);
    const c2 = rig.st.completions, cr = await rig.credentialFor(p, CHAT); rig.fund(p, 0n, { shown: 10_000_000n });
    const poor = await rig.send(CHAT, cr);
    await ok(poor.status === 402 && rig.st.completions === c2 && /problems\//.test(poor.text) && /method="tempo"/.test(poor.headers.get("www-authenticate") || ""), `a payment that does not settle first runs nothing, and the 402 carries a fresh challenge (${poor.status})`);
  }
  // Hang-ups on runs paid first: owed each time, and held for review once they repeat.
  {
    const { isRepeatHangup } = await import("./refund-run.js");
    const w = await funded(), rowsOf = async () => ((await rig.operator("/__operator/refunds.json?status=all&limit=500"))?.refunds || []).filter((q) => String(q.payer).toLowerCase() === String(w.address).toLowerCase() && q.httpStatus === 499).reverse();
    rig.st.llmDelayMs = 30_000; await atOnce(w, CUT_RUNS_MAX);
    rig.st.llmDelayMs = 2500;
    for (let k = 0; k < 4; k++) { const ac = new AbortController(), t = setTimeout(() => ac.abort(), 1500); await rig.send(CHAT, await rig.credentialFor(w, CHAT), { signal: ac.signal }).catch(() => null); clearTimeout(t); await waitUntil(async () => (await rowsOf()).length > k, { deadlineMs: 10_000, stepMs: 100 }); }
    const rows = await rowsOf();
    await ok(rows.length === 4 && rows.filter(isRepeatHangup).length === 3, `four hang-ups on paid runs are four debts, the repeats held for review (${rows.map((q) => q.hangupReason).join(", ")})`);
  }
  // ONE CREDENTIAL, ONE IDENTITY: the gate, the capture and the replay keys read the same one, whatever else the header holds.
  {
    rig.st.llmDelayMs = 0; rig.st.stripeCapture = "ok";
    const padded = (a) => `Payment ${Buffer.from(a.slice(8), "base64url").toString("base64")}, x=1`;
    const t = await funded(), e = await rig.wallet("mpp-evm");
    for (const [name, cred] of [["card", card(280, "198.51.100.31")], ["Tempo", await rig.credentialFor(t, CHAT)], ["evm", await rig.credentialFor(e, CHAT)]]) {
      const k0 = rig.st.captures, c0 = rig.st.completions, taken = () => rig.st.captures - k0 + outcomesOf(t).settled + outcomesOf(e).settled, n0 = taken();
      const r = await rig.send(CHAT, { ...cred, Authorization: `${cred.Authorization}, ${name === "card" ? "Basic abc" : "x=1"}` });
      const n1 = taken(), c1 = rig.st.completions;
      for (const again of [cred.Authorization, padded(cred.Authorization), `${cred.Authorization}, Basic abc`]) await rig.send(CHAT, { ...cred, Authorization: again });
      await ok(r.status === 200 && n1 - n0 === 1 && c1 - c0 === 1 && taken() === n1 && rig.st.completions === c1, `${name}: a credential with an extra member in its header is served and paid once (${r.status}, ${n1 - n0} taken), and no other spelling of it runs or pays again`);
    }
    rig.st.stripeCapture = "decline";
    const w = await funded();
    rig.st.llmDelayMs = 30_000; await atOnce(w, CUT_RUNS_MAX);
    rig.st.llmDelayMs = 0; rig.st.llmStatus = 500;
    const cred = await rig.credentialFor(w, CHAT), first = await rig.send(CHAT, cred);
    await waitUntil(async () => /owed/.test(await (await fetch(`${rig.url}/api/refunds/lookup?tx=${first.json?.transaction}`)).text()), { deadlineMs: 10_000, stepMs: 50 });
    rig.st.llmStatus = 0;
    const again = await rig.send(CHAT, { Authorization: padded(cred.Authorization) });
    await ok(first.json?.refundOwed === true && again.status === 200 && outcomesOf(w).settled === 1, `a paid run that failed is free again under any spelling of its credential (${first.status}, ${again.status}, ${outcomesOf(w).settled} taken)`);
  }
  // A payment whose runs all failed: two resends, then no more; and none once its refund went out.
  for (const refunded of [false, true]) {
    const w = await funded();
    rig.st.llmDelayMs = 30_000; await atOnce(w, CUT_RUNS_MAX);
    rig.st.llmDelayMs = 0; rig.st.llmStatus = 500;
    const cred = await rig.credentialFor(w, CHAT), first = await rig.send(CHAT, cred), tx = first.json?.transaction;
    const rowOf = async () => ((await rig.operator("/__operator/refunds.json?status=all&limit=500"))?.refunds || []).find((q) => q.evidence === tx);
    await waitUntil(async () => (await rowOf())?.status === "owed", { deadlineMs: 10_000, stepMs: 50 });
    const again = [];
    if (refunded) {
      const upd = await fetch(`${rig.url}/__operator/refunds/update`, { method: "POST", headers: { "X-Operator-Token": rig.operatorToken, "content-type": "application/json" }, body: JSON.stringify({ id: (await rowOf()).id, action: "paid", tx: `0x${"ab".repeat(32)}` }) });
      await ok(upd.status === 200, `the refund is marked paid (${upd.status})`);
    } else for (let k = 0; k < 2; k++) { again.push((await rig.send(CHAT, cred)).status); await waitUntil(async () => (await rowOf())?.status === "owed", { deadlineMs: 10_000, stepMs: 50 }); }
    rig.st.llmStatus = 0;
    const c = rig.st.completions, last = await rig.send(CHAT, cred), row = await rowOf();
    await ok(last.status === 402 && rig.st.completions === c && outcomesOf(w).settled === 1 && last.json?.error === (refunded ? "payment_refunded" : "resend_limit_reached") && row?.status === (refunded ? "paid" : "owed") && again.every((q) => q >= 500),
      refunded ? `a resend after the refund went out runs nothing (${last.status} ${last.json?.error}, row ${row?.status})` : `two resends that fail, then no more, and the debt stands (${again.join(", ")}, ${last.status} ${last.json?.error}, row ${row?.status})`);
  }
  // An outage: the first failure after a payment puts the account back to paying after the work.
  {
    const w = await funded(), other = await funded();
    rig.st.llmDelayMs = 30_000; await Promise.all([atOnce(w, 12), atOnce(other, 6)]);
    rig.st.llmDelayMs = 0; rig.st.llmStatus = 503;
    const desk = async (who, ms) => { const s0 = outcomesOf(who).settled, seen = [], until = Date.now() + ms; await Promise.all(Array.from({ length: 12 }, async () => { while (Date.now() < until) seen.push(await rig.pay(who, CHAT)); })); return { calls: seen.length, taken: outcomesOf(who).settled - s0, refused: seen.filter((q) => q.status === 429).length }; };
    const a = await desk(w, 20_000), b = await desk(other, 3000);
    rig.st.llmStatus = 0;
    const s0 = outcomesOf(w).settled, after = await atOnce(w, 12);
    await ok(a.calls > 100 && a.taken <= 12 && b.taken <= 12 && a.refused === 0, `honest: twelve workers through 20 s of upstream 503: ${a.calls} calls, ${a.taken} payments taken (was one a call), then a second account: ${b.calls}, ${b.taken}`);
    await ok(tally(after)[200] === 12 && outcomesOf(w).settled - s0 === 12, `honest: after the outage the next calls are served, one payment each (${JSON.stringify(tally(after))})`);
  }
  // Two desks: eight workers on a slow and a fast model, and a wide one.
  for (const [name, workers, slowShare, ms] of [["a desk of 12 on slow and fast models", 12, 2, 45_000], ["a wide desk of 60, one call in six slow", 60, 6, 30_000]]) {
    const w = await funded(), seen = [];
    rig.st.llmDelayFor = (b) => (/slow/.test(JSON.stringify(b)) ? 22_000 : 600);
    const call = (text) => ({ ...CHAT, body: { ...CHAT.body, messages: [{ role: "user", content: text }] } });
    const until = Date.now() + ms;
    await Promise.all(Array.from({ length: workers }, async (_, i) => { while (Date.now() < until) seen.push((await rig.pay(w, call(i % slowShare ? "fast" : "slow think"))).status); }));
    rig.st.llmDelayFor = null;
    const t = seen.reduce((m, c) => (m[c] = (m[c] || 0) + 1, m), {});
    await ok(Object.keys(t).every((k) => k === "200" || k === "504") && t[200] > 10 * (t[504] || 0.1), `honest: ${name}: ${JSON.stringify(t)}, none refused`);
  }
  // Bursts of short-life pulls with one paid call after each.
  {
    const w = await funded(), c0 = rig.st.completions, per = [];
    for (let round = 0; round < 4; round++) {
      const c = rig.st.completions, s0 = outcomesOf(w).settled;
      rig.st.llmDelayMs = 16_000;
      await atOnce(w, 40, { ttlMs: 20_000, txLifeMs: 14_000 });
      per.push(rig.st.completions - c - (outcomesOf(w).settled - s0));
      rig.st.llmDelayMs = 0;
      await rig.pay(w, CHAT);
    }
    const settled = outcomesOf(w).settled;
    await ok(per[0] <= 40 && per.slice(1).every((n) => n === 0) && settled >= 100, `abuser: four bursts of forty, one paid call after each: ${per.join(", ")} unpaid, ${settled} settled (was 40 unpaid each)`);
  }
  // A multisig account is counted on the pair a settled payment proved.
  {
    const { TxEnvelopeTempo, SignatureEnvelope } = await import("ox/tempo");
    const { AccountConfig } = await import("ox/tempo");
    const { Secp256k1 } = await import("ox");
    const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
    const multisig = async () => {
      const w = await rig.wallet("tempo"); rig.fund(w, 100_000_000n);
      const owners = [generatePrivateKey(), generatePrivateKey()].map((k) => ({ k, a: privateKeyToAccount(k).address.toLowerCase() })).sort((x, y) => (x.a < y.a ? -1 : 1));
      const account = String(w.address).toLowerCase();
      w.keychain = true;
      w.account = { address: account, async signTransaction(f) {
        const base = TxEnvelopeTempo.from({ ...f, type: undefined, nonce: BigInt(f.nonce), nonceKey: 0n });
        const config = { version: 0n, threshold: 2, owners: owners.map((o) => ({ owner: o.a, weight: 1 })) };
        const d = AccountConfig.getSignPayload({ account, config, payload: TxEnvelopeTempo.getSignPayload(base) });
        return TxEnvelopeTempo.serialize(base, { signature: SignatureEnvelope.from({ account, config, signatures: owners.map((o) => SignatureEnvelope.from(Secp256k1.sign({ payload: d, privateKey: o.k }))) }) });
      } };
      return w;
    };
    const A = { headers: { "X-Forwarded-For": "198.51.100.61" } };
    const payFrom = async (w, opts = {}) => rig.send(CHAT, { ...(await rig.credentialFor(w, CHAT, opts)), ...A.headers });
    const w = await multisig(), other = await multisig();
    const first = [await payFrom(w), await payFrom(other)];
    rig.st.llmDelayMs = 30_000;
    const bursts = []; let c = 0;
    for (let i = 0; i < 2; i++) { c = rig.st.completions; const s0 = outcomesOf(w).settled; await Promise.all(Array.from({ length: 12 }, () => payFrom(w))); bursts.push(rig.st.completions - c - (outcomesOf(w).settled - s0)); }
    rig.st.llmDelayMs = 0;
    await ok(first.every((r) => r.status === 200) && bursts[0] === 12 && bursts[1] === 0, `a proven multisig account's cut runs count too: ${bursts.join(" then ")} unpaid`);
  }
  // MPP evm: the challenge's expiry is not read at settlement.
  {
    const w = await rig.wallet("mpp-evm");
    rig.st.llmDelayMs = 2500;
    const r = await rig.pay(w, CHAT, { ttlMs: 1500 });
    rig.st.llmDelayMs = 0;
    await ok(r.status === 200 && outcomesOf(w).settled === 1, `MPP evm: a challenge that expires during the run still settles by the authorization's own window (${r.status}, ${JSON.stringify(outcomesOf(w))})`);
  }

  // The breaker's address key is the IPv6 /64.
  {
    const A1 = "2001:db8:9:9::1", A2 = "2001:db8:9:9::2", B1 = "2001:db8:9:a::1";
    for (let i = 1; i <= MAX; i++) {
      const c0 = rig.st.completions;
      const r = await rig.send(CHAT, card(280, A1));
      await ok(r.status === 402 && rig.st.completions === c0 + 1, `address 1, card run ${i}: served and not captured (${r.status})`);
    }
    await sleep(100);
    let c0 = rig.st.completions;
    let r = await rig.send(CHAT, card(280, A1));
    await ok(r.status === 429 && rig.st.completions === c0, `address 1 is refused at its count, before the handler (${r.status})`);
    c0 = rig.st.completions;
    r = await rig.send(CHAT, card(280, A2));
    await ok(r.status === 429 && rig.st.completions === c0, `another address in the same /64 is refused with it, before the handler (${r.status}, upstream calls +${rig.st.completions - c0})`);
    c0 = rig.st.completions;
    r = await rig.send(CHAT, card(280, B1));
    await ok(r.status === 402 && rig.st.completions === c0 + 1, `an address in another /64 is served (${r.status}, upstream calls +${rig.st.completions - c0})`);
    const w = await rig.wallet("evm");
    r = await rig.send(SQL, { ...(await rig.credentialFor(w, SQL)), "X-Forwarded-For": A2 });
    await ok(r.status === 200, `a wallet paying from the refused /64 is served: the address key is used only when no payer is known (${r.status})`);
  }
} finally { await rig.stop(); }
console.log(`\n${pass} checks passed`);

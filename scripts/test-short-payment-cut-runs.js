#!/usr/bin/env node
// Runs cut short by an x402 payment's own life (src/tempo-cut-runs.js, wired
// for x402 in server.js watchCutRun).
//
// x402 settles after the handler, so a run ended by its payment's own expiry
// (a Solana blockhash, an Algorand lastValid round, an EVM validBefore) has
// reached its paid upstream and is charged nothing. On a PAID-mode server
// (scripts/lib/paid-wires-rig.js), with a model slower than the payment's
// life, for each wire:
//   - the first CUT_RUNS_MAX runs are ended uncharged, as before;
//   - the next one is settled BEFORE its upstream call, completes, and is paid;
//   - no exact payment is ever refused, and another wallet is untouched;
//   - an upto wallet is asked for an exact payment, uncharged.
//
//   node scripts/test-short-payment-cut-runs.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import "./lib/file-mode.js";
import { bootPaidWires, sleep } from "./lib/paid-wires-rig.js";
import { AVG_ROUND_SECONDS } from "../src/avm-validity.js";
import { CUT_RUNS_MAX } from "../src/tempo-cut-runs.js";

let pass = 0, rig = null;
const fail = async (m) => { console.error(`FAIL - ${m}`); for (const l of (rig?.log() || "").split("\n").filter(Boolean).slice(-25)) console.error("  server:", l.slice(0, 300)); await rig?.stop().catch(() => {}); process.exit(1); };
const ok = async (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else await fail(m); };

const LIFE = { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import ./scripts/lib/payment-life-preload.js`.trim(), TEST_SVM_LIFE_SECONDS: "13" };
const CHAT = { method: "POST", path: "/v1/chat/completions", body: { messages: [{ role: "user", content: "hi" }] } };
let slowMs = 0, broken = false;
// Its payments' lives, and a model that answers after each has ended.
const WIRES = [
  ["evm", () => ({ validForSeconds: 16 }), 9_000],
  ["svm", () => ({}), 5_000],
  ["avm", () => ({ avmLastValid: roundNow() + 10 }), 26_000],
];
// Algorand's round as the server counts it on from the one it read: 10 rounds
// are 28 s (a stock client's window), so the run's window is 22 s. A payment
// with less than 26 s left is taken before its run instead (the last case below).
const T0 = Date.now(), roundNow = () => 1500 + Math.floor((Date.now() - T0) / (AVG_ROUND_SECONDS * 1000));

rig = await bootPaidWires({ label: "short-payment-cut-runs", env: () => ({ ...LIFE, REFUND_OWED_NOTICE_MINUTES: "0", X402_UPTO_NETWORKS: "eip155:8453" }) });
const rounds = setInterval(() => { rig.st.algodRound = roundNow(); }, 250);
rig.st.algodRound = roundNow();
const hook = async ({ reply }) => {
  if (slowMs) await sleep(slowMs);
  if (broken) { reply(500, { error: { message: "stub upstream failure" } }); return true; }
  return false;
};
rig.st.llmHook = hook;
const orderOf = (w, from) => rig.st.events.slice(from).filter((e) => e.t === "upstream" || (e.t === "settle" && e.id === w.id)).map((e) => e.t);
const funded = async (wire) => { const w = await rig.wallet(wire); rig.fund(w, (await rig.priceOf(w, CHAT)) * 50n); return w; };
try {
  for (const [wire, opts, slow] of WIRES) {
    const w = await funded(wire);
    slowMs = slow;
    const cut = [];
    for (let i = 0; i < CUT_RUNS_MAX; i++) cut.push((await rig.pay(w, CHAT, opts())).status);
    await ok(cut.every((s) => s >= 500) && rig.outcomesOf(w).attempts === 0, `${wire}: ${CUT_RUNS_MAX} runs outlived by their payments are ended uncharged, none refused (${cut})`);
    const from = rig.st.events.length;
    const r = await rig.pay(w, CHAT, opts());
    await ok(r.status === 200 && orderOf(w, from)[0] === "settle" && rig.outcomesOf(w).settled === 1,
      `${wire}: the next run is paid BEFORE its upstream call and completes past its payment's life (${r.status} ${orderOf(w, from)} ${JSON.stringify(rig.outcomesOf(w))} ${r.status !== 200 ? r.text.slice(0, 200) : ""})`);
    slowMs = 0;
    const other = await funded(wire), at = rig.st.events.length;
    const q = await rig.pay(other, CHAT, opts());
    await ok(q.status === 200 && orderOf(other, at)[0] === "upstream" && rig.outcomesOf(other).settled === 1, `${wire}: control, another wallet is served first as ever (${q.status} ${orderOf(other, at)})`);
    // A quick failure of the model's is nobody's cut run.
    const third = await funded(wire);
    broken = true;
    for (let i = 0; i < CUT_RUNS_MAX + 1; i++) await rig.pay(third, CHAT, wire === "evm" ? {} : opts());
    broken = false;
    const f3 = rig.st.events.length, r3 = await rig.pay(third, CHAT, opts());
    await ok(r3.status === 200 && orderOf(third, f3)[0] === "upstream", `${wire}: control, a model that fails fast counts against nobody (${r3.status} ${orderOf(third, f3)})`);
  }
  // An Algorand payment admitted with 20 to 26 s left (8 rounds, about 22 s)
  // is taken BEFORE its run on its wallet's first call, so a run its window
  // (16 s) would have cut is paid and completes. Nobody is refused.
  {
    const w = await funded("avm"), from = rig.st.events.length;
    slowMs = 18_000;
    const r = await rig.pay(w, CHAT, { avmLastValid: roundNow() + 8 });
    slowMs = 0;
    await ok(r.status === 200 && orderOf(w, from)[0] === "settle" && orderOf(w, from).includes("upstream") && rig.outcomesOf(w).settled === 1,
      `avm: a first payment with about 22 s left is paid BEFORE its upstream call and its run completes past the window (${r.status} ${orderOf(w, from)} ${JSON.stringify(rig.outcomesOf(w))} ${r.status !== 200 ? r.text.slice(0, 200) : ""})`);
  }
  // An upto payment cannot settle first: after its cut runs its wallet is asked
  // for an exact one, uncharged, before anything runs.
  {
    const w = await funded("evm"), upto = (o = {}) => rig.credentialFor(w, CHAT, { scheme: "upto", ...o }).then((c) => rig.send(CHAT, c));
    slowMs = 9_000;
    for (let i = 0; i < CUT_RUNS_MAX; i++) await upto({ validForSeconds: 16 });
    slowMs = 0;
    const from = rig.st.events.length, r = await upto({ validForSeconds: 60 }), body = JSON.parse(r.text || "{}");
    await ok(r.status === 402 && body.reason === "exact_payment_required" && body.charged === false && orderOf(w, from).length === 0, `upto: after ${CUT_RUNS_MAX} cut runs the wallet is asked for an exact payment and nothing runs (${r.status} ${r.text.slice(0, 160)})`);
    const long = await upto({ validForSeconds: 300 });
    await ok(long.status === 200, `upto: one signed for five minutes is served whatever the cut runs (${long.status})`);
    const e = await rig.pay(w, CHAT);
    await ok(e.status === 200 && rig.outcomesOf(w).settled === 2, `upto: the exact payment asked for is served (${e.status})`);
    await ok(/for up to 15 minutes/.test(body.hint) && !/until one of its payments settles/.test(body.hint), `upto: the answer says for how long (${body.hint})`);
    const fresh = await funded("evm"), r2 = await rig.credentialFor(fresh, CHAT, { scheme: "upto" }).then((c) => rig.send(CHAT, c));
    await ok(r2.status === 200, `upto: control, another wallet's upto call is served (${r2.status})`);
  }
  // Short upto payments started together, from a wallet with no cut run: none is refused.
  {
    const w = await funded("evm");
    slowMs = 1_000;
    const rs = await Promise.all(Array.from({ length: 6 }, () => rig.credentialFor(w, CHAT, { scheme: "upto", validForSeconds: 25 }).then((c) => rig.send(CHAT, c))));
    slowMs = 0;
    await ok(rs.every((r) => r.status === 200), `upto: six short payments at once from a new wallet are all served (${rs.map((r) => r.status)})`);
  }
  // Started together on short payments: past the ones that may run unpaid, each settles first.
  {
    const w = await funded("evm"), from = rig.st.events.length;
    slowMs = 9_000;
    const rs = await Promise.all(Array.from({ length: 8 }, () => rig.pay(w, CHAT, { validForSeconds: 16 })));
    slowMs = 0;
    const paid = rs.filter((r) => r.status === 200).length;
    await ok(paid >= 8 - CUT_RUNS_MAX && rig.outcomesOf(w).settled === paid, `eight short payments at once: at most ${CUT_RUNS_MAX} run unpaid, the rest are paid first and served (${rs.map((r) => r.status)} ${JSON.stringify(rig.outcomesOf(w))})`);
    // A payment that lives a little longer than a run may take is at risk too.
    const m = await funded("evm"), mAt = rig.st.events.length;
    slowMs = 3_000;
    const ms = await Promise.all(Array.from({ length: 8 }, () => rig.pay(m, CHAT, { validForSeconds: 45 })));
    slowMs = 0;
    const order = orderOf(m, mAt), firstSettle = order.indexOf("settle");
    await ok(ms.every((r) => r.status === 200) && firstSettle >= 0 && firstSettle <= CUT_RUNS_MAX && rig.outcomesOf(m).settled === 8, `eight payments signed 45 s ahead: all served, and past ${CUT_RUNS_MAX} each is paid before its run (${ms.map((r) => r.status)} ${order.slice(0, 6)})`);
    // The same number on payments with an ordinary life: served first, as ever.
    const o = await funded("evm"), at = rig.st.events.length;
    slowMs = 1_000;
    const os = await Promise.all(Array.from({ length: 8 }, () => rig.pay(o, CHAT)));
    slowMs = 0;
    await ok(os.every((r) => r.status === 200) && orderOf(o, at)[0] === "upstream", `control: eight ordinary payments at once are served first (${os.map((r) => r.status)} ${orderOf(o, at).slice(0, 3)})`);
  }
  // What a wallet has paid is what its runs going may come to, beyond the first few, before they settle first.
  {
    // One cheap payment behind it buys no burst: past the ones that may run unpaid, each is paid first and served.
    const HASH = { method: "POST", path: "/api/hash", body: { text: "cut" } };
    const w = await funded("evm");
    const cheap = await rig.pay(w, HASH), had = rig.outcomesOf(w).settled;
    slowMs = 9_000;
    const rs = await Promise.all(Array.from({ length: 8 }, () => rig.pay(w, CHAT, { validForSeconds: 16 })));
    slowMs = 0;
    const paid = rs.filter((r) => r.status === 200).length, unpaid = rs.length - paid;
    await ok(cheap.status === 200 && had === 1 && unpaid <= CUT_RUNS_MAX + 1 && paid >= 8 - CUT_RUNS_MAX - 1 && rig.outcomesOf(w).settled === had + paid, `a wallet with one cheap payment behind it: eight short payments at once, at most ${CUT_RUNS_MAX + 1} run unpaid, none refused (${rs.map((r) => r.status)} ${JSON.stringify(rig.outcomesOf(w))})`);
    // A buyer whose payments cover the runs it has going is served first, as ever.
    const reg = await funded("evm");
    for (let i = 0; i < 2; i++) await rig.pay(reg, CHAT);
    const at = rig.st.events.length;
    slowMs = 1_000;
    const os = await Promise.all(Array.from({ length: 8 }, () => rig.pay(reg, CHAT, { validForSeconds: 45 })));
    slowMs = 0;
    const order = orderOf(reg, at);
    await ok(os.every((r) => r.status === 200) && order.slice(0, 8).every((x) => x === "upstream") && rig.outcomesOf(reg).settled === 10, `control: a buyer that has paid for two such runs has eight going at once, each served first and paid after (${os.map((r) => r.status)} ${order.slice(0, 9)})`);
  }
  // GATEWAY_SETTLE_FIRST=off: no run settles first, cut runs or not.
  await rig.stop();
  rig = await bootPaidWires({ label: "short-payment-cut-runs-off", env: () => ({ ...LIFE, REFUND_OWED_NOTICE_MINUTES: "0", GATEWAY_SETTLE_FIRST: "off" }) });
  rig.st.llmHook = hook;
  {
    const w = await funded("evm");
    slowMs = 9_000;
    for (let i = 0; i < CUT_RUNS_MAX; i++) await rig.pay(w, CHAT, { validForSeconds: 16 });
    slowMs = 0;
    const from = rig.st.events.length, r = await rig.pay(w, CHAT);
    await ok(r.status === 200 && orderOf(w, from)[0] === "upstream", `off: a wallet with cut runs is still served first and settled after (${r.status} ${orderOf(w, from)})`);
  }
  // A wallet that has paid here, many calls at once on Solana while the model
  // fails: none is charged for a run it never gets, round after round.
  await rig.stop();
  rig = await bootPaidWires({ label: "short-payment-cut-runs-outage", env: () => ({ REFUND_OWED_NOTICE_MINUTES: "0" }) });
  rig.st.llmHook = hook;
  {
    const w = await funded("svm");
    const paid = await rig.pay(w, CHAT);
    broken = true;
    const st = [];
    for (let k = 0; k < 2; k++) for (const r of await Promise.all(Array.from({ length: 12 }, () => rig.pay(w, CHAT)))) st.push(r.status);
    broken = false;
    await ok(paid.status === 200 && st.every((x) => x >= 500) && rig.outcomesOf(w).attempts === 1, `svm: a wallet that has paid, 12 calls at once twice while the model fails: none is charged (${JSON.stringify(rig.outcomesOf(w))})`);
  }
} finally {
  slowMs = 0; broken = false; clearInterval(rounds);
  await rig.stop();
}
console.log(`\n${pass} passed, 0 failed`);

#!/usr/bin/env node
// The refund job's Tempo and Solana senders, and the order every send obeys.
//
//   node scripts/test-refund-run-chains.js      (offline: stubs and a local RPC stub only)
//
// No key is real, no RPC is public, no money can move. Pins:
//   - a Tempo debt (booked under "tempo") and a Solana debt plan as sends when
//     their keys are set, and hold with the reason named when they are not,
//     under the same per-refund, per-run and per-payer caps as every chain;
//   - a dry run prints the plan and touches nothing: no proof, no claim, no send;
//   - a live run proves the inbound payment, reads what the send needs, CLAIMS
//     the row, sends once per debt, proves the refund on chain (Tempo, Solana)
//     and only then marks it paid;
//   - a crash between the send and its proof leaves the row `sending`, and a
//     rerun never sends it again; an unproven send is never marked paid;
//   - a void debt, or one whose evidence carries a void mark, is never sent;
//   - the Tempo verifier (src/payment-verify.js) proves the payer, our payTo,
//     an offered currency and the amount, counting a Transfer and its
//     TransferWithMemo twin once;
//   - the job reads our Tempo payTo and currencies from the live challenge.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import http from "node:http";
import { readFileSync } from "node:fs";
import { load } from "js-yaml";

process.env.AGENT402_OPERATOR_TOKEN ||= "test-operator-token";
const rr = await import("./refund-run.js");
const { planRefunds, familyOf, normalizeNetwork, executeRefunds, refundRun, proveRefundSent, parseTempoOffer, tempoRefundMemo, TEMPO_NETWORK, SOLANA_NETWORK, OUTBOUND_PROOF_FAMILIES } = rr;
const { verifyInboundPayment, TIP20_TRANSFER_WITH_MEMO_TOPIC } = await import("../src/payment-verify.js");
const { TRANSFER_WITH_MEMO_TOPIC } = await import("../src/tempo-confirm.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const nopause = async () => {};

const hex64 = (c) => `0x${c.repeat(64)}`;
const TEMPO_BUYER = "0x" + "ab".repeat(20);
const SOL_BUYER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const ROWS = () => [
  { id: 1, slug: "hash", network: "tempo", payer: TEMPO_BUYER, priceUsd: 0.01, evidence: hex64("1"), status: "owed", synthetic: 0, createdAt: Date.now() - 60_000, httpStatus: 502 },
  { id: 2, slug: "hash", network: "solana", payer: SOL_BUYER, priceUsd: 0.02, evidence: "5".repeat(88), status: "owed", synthetic: 0, createdAt: Date.now() - 60_000, httpStatus: 500 },
  { id: 3, slug: "hash", network: "eip155:8453", payer: "0x" + "cd".repeat(20), priceUsd: 0.01, evidence: hex64("3"), status: "owed", synthetic: 0, createdAt: Date.now() - 60_000, httpStatus: 500 },
];
const ALL_SENDERS = { evm: true, stellar: true, algorand: true, tempo: true, solana: true };

// ---- planning ----------------------------------------------------------------
{
  ok(normalizeNetwork("tempo") === TEMPO_NETWORK && familyOf(TEMPO_NETWORK) === "tempo", "a debt booked under \"tempo\" is eip155:4217, its own family (never the generic EVM sender)");
  ok(familyOf("eip155:8453") === "evm" && familyOf(normalizeNetwork("solana")) === "solana" && normalizeNetwork("solana") === SOLANA_NETWORK, "control: Base stays evm, solana normalizes to its CAIP-2");
  const p = planRefunds(ROWS(), { senders: ALL_SENDERS, maxEachUsd: 0.25, maxTotalUsd: 2, maxPerPayerUsd: 0.5 });
  ok(p.send.length === 3 && p.send.some((r) => r.network === TEMPO_NETWORK) && p.send.some((r) => r.network === SOLANA_NETWORK), "with keys set, Tempo and Solana debts plan as sends");
  const noKeys = planRefunds(ROWS(), { senders: { evm: true }, maxEachUsd: 0.25, maxTotalUsd: 2, maxPerPayerUsd: 0.5 });
  ok(noKeys.send.length === 1 && Object.keys(noKeys.held).some((k) => /no sender\/key for tempo/.test(k)) && Object.keys(noKeys.held).some((k) => /no sender\/key for solana/.test(k)), "without their keys they hold, the debt kept, the reason named");
  const caps = planRefunds([
    // One payment each (its own settle transaction): the ledger holds one row per evidence.
    { ...ROWS()[0], id: 10, priceUsd: 0.3, evidence: hex64("a") },
    { ...ROWS()[0], id: 11, priceUsd: 0.2, evidence: hex64("b") }, { ...ROWS()[0], id: 12, priceUsd: 0.2, evidence: hex64("c") }, { ...ROWS()[0], id: 13, priceUsd: 0.2, evidence: hex64("d") },
    { ...ROWS()[1], id: 14, priceUsd: 0.2 },
  ], { senders: ALL_SENDERS, maxEachUsd: 0.25, maxTotalUsd: 0.5, maxPerPayerUsd: 0.4 });
  const reasons = Object.keys(caps.held).join(" | ");
  ok(caps.send.map((r) => r.id).join(",") === "11,12" && /over per-refund cap/.test(reasons) && /per-payer cap/.test(reasons) && /run total would exceed/.test(reasons), `the per-refund, per-payer and per-run caps bind Tempo and Solana rows too (${reasons})`);
  const statuses = planRefunds([{ ...ROWS()[0], status: "void" }, { ...ROWS()[1], status: "sending" }, { ...ROWS()[0], id: 9, status: "paid" }], { senders: ALL_SENDERS });
  ok(statuses.send.length === 0, "a void, sending or paid row is never planned");
}

// ---- a fake ledger with the server's claim rules ------------------------------
function fakeLedger(rows, { voidMarks = [] } = {}) {
  const status = new Map(rows.map((r) => [r.id, r.status]));
  const marks = new Set(voidMarks);
  const evidence = new Map(rows.map((r) => [r.id, r.evidence]));
  return {
    status,
    claim: async (id) => { if (status.get(id) !== "owed" || marks.has(evidence.get(id))) return false; status.set(id, "sending"); return true; },
    release: async (id, note) => { if (status.get(id) !== "sending" || !String(note || "").trim()) return false; status.set(id, "owed"); return true; },
    markPaid: async (id, tx) => { if (status.get(id) !== "sending" || !tx) throw new Error("mark-paid refused"); status.set(id, "paid"); },
    owedRows: () => rows.filter((r) => status.get(r.id) === "owed").map((r) => ({ ...r, status: "owed" })),
  };
}
function stubDeps(ledger, { prove = async () => ({ verified: true }), prepare = async (row) => ({ from: "ours", asset: "token", rpcUrl: "x", row: row.id }) } = {}) {
  const calls = { verify: [], prepare: [], send: [], prove: [], order: [] };
  return {
    calls,
    deps: {
      verifyInbound: async (row) => { calls.verify.push(row.id); calls.order.push(`verify:${row.id}`); return { verified: true, token: "0x20c000000000000000000000b9537d11c60e8b50", decimals: 6 }; },
      prepare: async (row, proof) => { calls.prepare.push(row.id); calls.order.push(`prepare:${row.id}`); return prepare(row, proof); },
      claim: async (id) => { calls.order.push(`claim:${id}`); return ledger.claim(id); },
      send: async (row) => { calls.send.push(row.id); calls.order.push(`send:${row.id}`); return `tx-${row.id}-${calls.send.length}`; },
      prove: async (row, tx, prep) => { calls.prove.push(row.id); calls.order.push(`prove:${row.id}`); return prove(row, tx, prep); },
      markPaid: async (id, tx) => { calls.order.push(`paid:${id}`); return ledger.markPaid(id, tx); },
      pause: nopause,
    },
  };
}
const planOptions = { senders: ALL_SENDERS, maxEachUsd: 0.25, maxTotalUsd: 2, maxPerPayerUsd: 0.5 };

// ---- dry run -------------------------------------------------------------------
{
  const ledger = fakeLedger(ROWS());
  const { calls, deps } = stubDeps(ledger);
  let built = 0;
  const out = await refundRun({ rows: ROWS(), live: false, planOptions, deps: async () => { built++; return deps; }, log: quiet });
  ok(out.executed === false && out.plan.send.length === 3, "a dry run plans the three sends");
  ok(built === 0 && !calls.verify.length && !calls.send.length && [...ledger.status.values()].every((s) => s === "owed"), "and touches nothing: no chain read, no claim, no send");
}

// ---- dry run: owed rows by age (read only) ----------------------------------------
{
  const NOW = Date.parse("2030-06-01T00:00:00Z");
  const day = 86_400_000;
  const rows = [
    { id: 1, status: "owed", priceUsd: 0.01, createdAt: NOW - 2 * day },
    { id: 2, status: "owed", priceUsd: 0.02, createdAt: NOW - 45 * day },
    { id: 3, status: "owed", priceUsd: 0.03, createdAt: NOW - 400 * day },
    { id: 4, status: "owed", priceUsd: 0.04, createdAt: NOW - 1095 * day },
    { id: 5, priceUsd: 0.05, createdAt: NOW - 29 * day },
    { id: 6, status: "paid", priceUsd: 9, createdAt: NOW - 2000 * day },
    { id: 7, status: "void", priceUsd: 9, createdAt: NOW - 2000 * day },
    { id: 8, status: "owed", priceUsd: 0.06 },
    { id: 9, status: "owed", priceUsd: 0.07, createdAt: NOW + day },
  ];
  const rep = rr.owedAgeReport(rows, NOW);
  ok(rep.buckets.map((b) => b.rows).join(",") === "2,1,0,1,1", `owed rows land in their age buckets, a row with no status read as owed (${rep.buckets.map((b) => b.rows).join(",")})`);
  ok(rep.buckets[0].usd === 0.06 && rep.buckets[4].usd === 0.04, "each bucket sums its own rows' amounts");
  ok(rep.undated === 2 && rep.oldestDays === 1095, "a missing or future date is undated, never new; the oldest owed row's age is read");
  ok(rep.buckets.every((b) => b.rows === 0 || b.usd < 9), "paid and void rows are not aged");
  const ledger = fakeLedger(ROWS());
  const lines = [];
  const capture = { log: (m) => lines.push(String(m)), warn: () => {}, error: () => {} };
  await refundRun({ rows, live: false, planOptions, deps: async () => ledger, log: capture, now: NOW });
  const at = lines.findIndex((l) => /OWED BY AGE/.test(l));
  ok(at >= 0 && lines.slice(at).some((l) => /3 years or more: 1 row\(s\), \$0\.04/.test(l)) && lines.slice(at).some((l) => /oldest: 1095 day/.test(l)), "a dry run prints owed rows by age");
  ok([...ledger.status.values()].every((st) => st === "owed"), "the age report writes nothing");
  const prev = process.env.PUBLIC_LOG;
  process.env.PUBLIC_LOG = "1";
  const pubLines = [];
  try { await refundRun({ rows, live: false, planOptions, deps: async () => ledger, log: { log: (m) => pubLines.push(String(m)), warn: () => {}, error: () => {} }, now: NOW }); } finally { if (prev === undefined) delete process.env.PUBLIC_LOG; else process.env.PUBLIC_LOG = prev; }
  const pubAge = pubLines.slice(pubLines.findIndex((l) => /OWED BY AGE/.test(l)));
  ok(pubAge.some((l) => /3 years or more: 1 row\(s\)$/.test(l)) && !pubAge.some((l) => /\$/.test(l)), "under a public log the age report prints counts only");
  const liveLines = [];
  await refundRun({ rows: [], live: true, planOptions, deps: {}, log: { log: (m) => liveLines.push(String(m)), warn: () => {}, error: () => {} }, now: NOW });
  ok(!liveLines.some((l) => /OWED BY AGE/.test(l)), "a live run does not print the age report");
}

// ---- live run: once per debt, in order ------------------------------------------
{
  const ledger = fakeLedger(ROWS());
  const { calls, deps } = stubDeps(ledger);
  const out = await refundRun({ rows: ROWS(), live: true, planOptions, deps, log: quiet });
  ok(out.result.ok === 3 && calls.send.join(",") === "1,2,3", `a confirmed run calls the sender once per debt (${calls.send.join(",")})`);
  ok([...ledger.status.values()].every((s) => s === "paid"), "every row ends paid");
  const tempoOrder = calls.order.filter((x) => x.endsWith(":1")).join(" ");
  ok(tempoOrder === "verify:1 prepare:1 claim:1 send:1 prove:1 paid:1", `Tempo: inbound proof, prepare, CLAIM, send, outbound proof, paid (${tempoOrder})`);
  ok(calls.order.filter((x) => x.endsWith(":2")).join(" ") === "verify:2 prepare:2 claim:2 send:2 prove:2 paid:2", "Solana: the same order");
  ok(!calls.prove.includes(3) && calls.order.filter((x) => x.endsWith(":3")).join(" ") === "verify:3 prepare:3 claim:3 send:3 paid:3", "the EVM path is unchanged (no outbound proof step)");
  ok(OUTBOUND_PROOF_FAMILIES.join(",") === "tempo,solana", "the families proven outbound are Tempo and Solana");
  // A second run over what the ledger now lists sends nothing.
  const again = await refundRun({ rows: ledger.owedRows(), live: true, planOptions, deps, log: quiet });
  ok(again.executed === false && calls.send.length === 3, "a rerun after a clean run sends nothing");
}

// ---- the recipient is screened like every payout -------------------------------------
{
  const ledger = fakeLedger(ROWS());
  const { calls, deps } = stubDeps(ledger);
  const screened = [];
  const screen = async (row) => { screened.push(row.id); if (row.id === 2) throw Object.assign(new Error("Refusing to pay x: that address is on the OFAC SDN list (SECRET ENTITY NAME, SDN 12345)."), { sanctioned: true, statusCode: 403 }); };
  const lines = [];
  const capture = { log: () => {}, warn: (m) => lines.push(String(m)), error: (m) => lines.push(String(m)) };
  const out = await executeRefunds(planRefunds(ROWS(), planOptions).send, { ...deps, screen, log: capture });
  ok(lines.some((l) => /HOLD\s+#2 .*payout screen refused \(address is listed\)/.test(l)) && !lines.some((l) => /SECRET ENTITY|12345/.test(l)), "the hold line gives a fixed reason and never the listed entity or its id");
  ok(screened.join(",") === "1,2,3" && !calls.order.includes("claim:2") && !calls.send.includes(2) && ledger.status.get(2) === "owed", `a refund to an address the screen refuses is held: never claimed or sent, still owed (screened ${screened.join(",")}, sent ${calls.send.join(",")})`);
  ok(out.ok === 2 && calls.send.join(",") === "1,3", "and the other refunds in the run are paid");
  const src = readFileSync(fileURLToPath(new URL("./refund-run.js", import.meta.url)), "utf8");
  ok(/screen: async \(row\) => \{\s*const \{ loadSanctions, assertPayoutScreened \} = await import\("\.\.\/src\/tools\/sanctions-kit\.js"\);\s*await loadSanctions\(\);\s*await assertPayoutScreened\(row\.payer/.test(src), "the live run screens every recipient against a freshly loaded list");
  ok(/assertPayoutScreened\(row\.payer, \{ label: tag\(row\.payer\), record: false \}\)/.test(src) && /block: \(row\) => blockListedRefund\(row\)/.test(src), "the live run reports a listed payee through blockListedRefund, not a store of its own");
  // A listed payee with a block step: the row is held as blocked property
  // (never claimed or sent), counted, and the run goes on.
  {
    const l2 = fakeLedger(ROWS());
    const s2 = stubDeps(l2);
    const blockedIds = [];
    const lines2 = [];
    const out2 = await executeRefunds(planRefunds(ROWS(), planOptions).send, { ...s2.deps, screen, block: async (row) => { blockedIds.push(row.id); return true; }, log: { log: () => {}, warn: (m) => lines2.push(String(m)), error: () => {} } });
    ok(blockedIds.join(",") === "2" && out2.blocked === 1 && !s2.calls.send.includes(2) && !s2.calls.order.includes("claim:2") && lines2.some((l) => /BLOCK #2 .*held as blocked property/.test(l)), "a listed payee is held as blocked: refused with the reason, never claimed or sent");
    const l3 = fakeLedger(ROWS());
    const s3 = stubDeps(l3);
    const lines3 = [];
    const out3 = await executeRefunds(planRefunds(ROWS(), planOptions).send, { ...s3.deps, screen, block: async () => false, log: { log: () => {}, warn: (m) => lines3.push(String(m)), error: () => {} } });
    ok(out3.blocked === 0 && l3.status.get(2) === "owed" && lines3.some((l) => /HOLD\s+#2/.test(l)), "a block that did not land leaves the row owed and held");
    const s4 = stubDeps(fakeLedger(ROWS()));
    const lines4 = [];
    const out4 = await executeRefunds(planRefunds(ROWS(), planOptions).send, { ...s4.deps, screen, block: async () => rr.BLOCK_UNRECORDED, log: { log: () => {}, warn: (m) => lines4.push(String(m)), error: () => {} } });
    ok(out4.blocked === 1 && out4.failed >= 1 && !s4.calls.send.includes(2) && lines4.some((l) => /FAIL\s+#2 .*not recorded/.test(l)), "a row held blocked whose sanctions event did not land is reported as a failure of the run");
  }
  // blockListedRefund itself: true only when both the block and the event land.
  {
    const calls = [];
    const fakeFetch = (evOk, evThrows = false) => async (url, init) => {
      calls.push(String(url));
      if (/sanctions-events/.test(String(url))) { if (evThrows) throw new Error("down"); return { ok: evOk, status: evOk ? 200 : 503, json: async () => ({}) }; }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    const quiet = console.warn; console.warn = () => {};
    try {
      ok((await rr.blockListedRefund({ id: 9, payer: "0xabc", priceUsd: 0.01 }, { fetchImpl: fakeFetch(true) })) === true, "blockListedRefund: block and event both landed -> true");
      ok((await rr.blockListedRefund({ id: 9, payer: "0xabc", priceUsd: 0.01 }, { fetchImpl: fakeFetch(false) })) === rr.BLOCK_UNRECORDED, "blockListedRefund: the event POST refused -> unrecorded, never true");
      ok((await rr.blockListedRefund({ id: 9, payer: "0xabc", priceUsd: 0.01 }, { fetchImpl: fakeFetch(true, true) })) === rr.BLOCK_UNRECORDED, "blockListedRefund: the event POST unreachable -> unrecorded");
    } finally { console.warn = quiet; }
  }
  const sol = readFileSync(fileURLToPath(new URL("./solana-refund-send.js", import.meta.url)), "utf8");
  ok(sol.indexOf("assertPayoutScreened(TO)") > 0 && sol.indexOf("assertPayoutScreened(TO)") < sol.indexOf("SOLANA_BURNER_KEY ||"), "the Solana refund sender screens its recipient before it reads a key");
}

// ---- crash between send and proof ---------------------------------------------------
{
  const ledger = fakeLedger(ROWS());
  let crash = true;
  const { calls, deps } = stubDeps(ledger, { prove: async () => { if (crash) throw new Error("process died before the proof"); return { verified: true }; } });
  const first = await executeRefunds(planRefunds(ROWS(), planOptions).send, { ...deps, log: quiet });
  ok(first.failed === 2 && calls.send.join(",") === "1,2,3", "setup: the Tempo and Solana sends happened, then the run died before their proof");
  ok(ledger.status.get(1) === "sending" && ledger.status.get(2) === "sending", "the crashed rows stay 'sending' (claimed before the send)");
  crash = false;
  // A rerun from the ledger: the rows are no longer owed, so they are not planned.
  await refundRun({ rows: ledger.owedRows(), live: true, planOptions, deps, log: quiet });
  // A rerun handed the same rows anyway (a stale listing): the claim refuses them.
  const stale = await executeRefunds(planRefunds(ROWS(), planOptions).send, { ...deps, log: quiet });
  ok(calls.send.filter((id) => id === 1).length === 1 && calls.send.filter((id) => id === 2).length === 1, `a rerun never sends a crashed row again (sends: ${calls.send.join(",")})`);
  ok(stale.unverified === 3 && stale.ok === 0, "a stale rerun holds every row it cannot claim");
}

// ---- an unproven send is never marked paid ----------------------------------------------
{
  const ledger = fakeLedger(ROWS().slice(0, 2));
  const { calls, deps } = stubDeps(ledger, { prove: async () => ({ verified: false, reason: "transaction not found on chain" }) });
  const out = await executeRefunds(planRefunds(ROWS().slice(0, 2), planOptions).send, { ...deps, log: quiet });
  ok(out.stuck === 2 && out.ok === 0 && ledger.status.get(1) === "sending" && ledger.status.get(2) === "sending", "a refund that cannot be proven on chain stays 'sending', never marked paid");
  await executeRefunds(planRefunds(ROWS().slice(0, 2), planOptions).send, { ...deps, log: quiet });
  ok(calls.send.length === 2, "and is never sent again");
}

// ---- void debts are never sent ---------------------------------------------------------
{
  const rows = ROWS();
  const ledger = fakeLedger(rows, { voidMarks: [rows[0].evidence] });
  const { calls, deps } = stubDeps(ledger);
  const out = await executeRefunds(planRefunds(rows, planOptions).send, { ...deps, log: quiet });
  ok(!calls.send.includes(1) && ledger.status.get(1) === "owed" && out.unverified === 1, "a Tempo debt whose evidence carries a void mark is refused at the claim and never sent");
  ok(calls.send.includes(2) && calls.send.includes(3), "control: the unmarked debts are sent");
  const voided = fakeLedger([{ ...rows[0], status: "void" }]);
  const v = stubDeps(voided);
  await refundRun({ rows: [{ ...rows[0], status: "void" }], live: true, planOptions, deps: v.deps, log: quiet });
  await executeRefunds([{ ...rows[0], status: "owed" }], { ...v.deps, log: quiet }); // a stale listing that still says owed
  ok(v.calls.send.length === 0 && voided.status.get(1) === "void", "a void row is not planned, and a stale listing of it cannot claim it");
}

// ---- a refusal while preparing leaves the row owed ----------------------------------
{
  const ledger = fakeLedger(ROWS().slice(0, 1));
  const { calls, deps } = stubDeps(ledger, { prepare: async () => { throw new Error("the payer holds no USDC account"); } });
  const out = await executeRefunds(planRefunds(ROWS().slice(0, 1), planOptions).send, { ...deps, log: quiet });
  ok(out.failed === 1 && ledger.status.get(1) === "owed" && !calls.send.length && !calls.order.some((x) => x.startsWith("claim")), "a send that cannot be prepared claims nothing and sends nothing (the row stays owed)");
}

// ---- a send that fails BEFORE broadcast releases the claimed row; one after it does not ----
{
  const { isPreBroadcastFailure, prepareEvm } = rr;
  // The classifier: the tag the sender sets, viem's insufficient-funds error
  // (by name and by text, including one wrapped as a cause), and nothing else.
  const tagged = Object.assign(new Error("nonce read failed"), { preBroadcast: true });
  const viemLike = Object.assign(new Error("The total cost (gas * gas fee + value) of executing this transaction exceeds the balance of the account."), { name: "InsufficientFundsError" });
  const wrapped = Object.assign(new Error("Transaction failed"), { name: "TransactionExecutionError", cause: Object.assign(new Error("insufficient funds for gas * price + value"), { name: "RpcRequestError" }) });
  ok(isPreBroadcastFailure(tagged) && isPreBroadcastFailure(viemLike) && isPreBroadcastFailure(wrapped), "a tagged build/sign failure and an insufficient-funds refusal (bare or as a cause) are pre-broadcast");
  ok(!isPreBroadcastFailure(new Error("timeout waiting for the receipt")) && !isPreBroadcastFailure(new Error("fetch failed")) && !isPreBroadcastFailure(null), "a timeout, a transport error or nothing at all is not: money may have moved");

  // A Solana send refused in preflight (-32002: simulated and failed, never
  // broadcast) is pre-broadcast and names the failing program's logs; any
  // other RPC error on the send is not.
  {
    const { createServer } = await import("node:http");
    let answer = null;
    const srv = await new Promise((r) => { const s = createServer((req, res) => { req.resume(); req.on("end", () => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: answer })); }); }).listen(0, "127.0.0.1", () => r(s)); });
    const prevRpc = process.env.SOLANA_RPC_URL;
    process.env.SOLANA_RPC_URL = `http://127.0.0.1:${srv.address().port}`;
    const caught = async (method) => { try { await rr.solanaRpc(method, []); return null; } catch (e) { return e; } };
    answer = { code: -32002, message: "Transaction simulation failed: Error processing Instruction 0: invalid account data for instruction", data: { err: { InstructionError: [0, "InvalidAccountData"] }, logs: ["Program Tokenkeg invoke [1]", "Program log: Error: InvalidAccountData", "Program Tokenkeg failed: invalid account data for instruction"] } };
    const pre = await caught("sendTransaction");
    ok(isPreBroadcastFailure(pre) && /InvalidAccountData/.test(pre.message) && /Program log: Error: InvalidAccountData/.test(pre.message), `a preflight refusal is pre-broadcast and carries the program logs (${pre?.message?.slice(0, 90)})`);
    answer = { code: -32005, message: "Node is behind" };
    const other = await caught("sendTransaction");
    ok(other && !isPreBroadcastFailure(other), "any other send error is not pre-broadcast");
    answer = { code: -32002, message: "simulation failed" };
    ok(!isPreBroadcastFailure(await caught("getBalance")), "a -32002 on a read is not a send outcome");
    if (prevRpc === undefined) delete process.env.SOLANA_RPC_URL; else process.env.SOLANA_RPC_URL = prevRpc;
    srv.close();
  }

  // The executor: a claimed EVM row whose send fails pre-broadcast goes back to owed, noted.
  const ledger = fakeLedger(ROWS());
  const releases = [];
  const { calls, deps } = stubDeps(ledger);
  const out = await executeRefunds(planRefunds(ROWS().slice(2, 3), planOptions).send, {
    ...deps,
    send: async (row) => { calls.send.push(row.id); throw viemLike; },
    release: async (id, note) => { releases.push({ id, note }); return ledger.release(id, note); },
    log: quiet,
  });
  ok(calls.order.includes("claim:3") && calls.send.includes(3), "the row was claimed and the send attempted");
  ok(ledger.status.get(3) === "owed" && out.released === 1 && out.failed === 1 && out.ok === 0, `...and is back to owed, counted released and failed (${JSON.stringify(out)})`);
  ok(releases.length === 1 && releases[0].id === 3 && /released, the send failed before broadcast/.test(releases[0].note) && /exceeds the balance/.test(releases[0].note), "...with the reason in the release note");
  // A rerun sends it again (the row is owed, the claim succeeds).
  const again = await executeRefunds(planRefunds(ledger.owedRows().filter((r) => r.id === 3), planOptions).send, { ...stubDeps(ledger).deps, log: quiet });
  ok(again.ok === 1 && ledger.status.get(3) === "paid", "the next run pays the released row");

  // Control: a failure that may have broadcast leaves the row sending and never calls release.
  const stuckLedger = fakeLedger(ROWS());
  const stuckReleases = [];
  const stuck = await executeRefunds(planRefunds(ROWS().slice(2, 3), planOptions).send, {
    ...stubDeps(stuckLedger).deps,
    send: async () => { throw new Error("The request took too long to respond (timeout)"); },
    release: async (id, note) => { stuckReleases.push(id); return stuckLedger.release(id, note); },
    log: quiet,
  });
  ok(stuck.failed === 1 && stuck.released === 0 && stuckLedger.status.get(3) === "sending" && stuckReleases.length === 0, "a failure after the broadcast may have moved money: the row stays sending, nothing is released");
  // Without a release dependency the executor behaves as before.
  const plain = fakeLedger(ROWS());
  const noRelease = await executeRefunds(planRefunds(ROWS().slice(2, 3), planOptions).send, { ...stubDeps(plain).deps, send: async () => { throw viemLike; }, log: quiet });
  ok(noRelease.failed === 1 && noRelease.released === 0 && plain.status.get(3) === "sending", "with no release step the row stays sending (the old shape)");

  // prepareEvm refuses before the claim when the wallet holds less native coin than the gas needs.
  const row = { ...ROWS()[2] };
  const fakeClient = (native) => ({
    readContract: async () => 6,
    estimateGas: async () => 60_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 25_000_000_000n, maxPriorityFeePerGas: 1n }),
    getBalance: async () => native,
  });
  const accepts = { asset: "0x" + "20".repeat(20) };
  let refused = null;
  try { await prepareEvm(row, accepts, { clientFor: async () => ({ client: fakeClient(1n), account: { address: "0x" + "11".repeat(20) } }) }); } catch (e) { refused = e; }
  ok(refused && /too little of the native coin/.test(refused.message) && /nothing was claimed or sent/.test(refused.message), `a wallet with no gas is refused at prepare, before any claim (${refused?.message.slice(0, 60)})`);
  const prep = await prepareEvm(row, accepts, { clientFor: async () => ({ client: fakeClient(10n ** 18n), account: { address: "0x" + "11".repeat(20) } }) });
  ok(prep.gas === 60_000n && prep.need === 60_000n * 25_000_000_000n && prep.amount === 10_000n && typeof prep.data === "string", `a funded wallet prepares the transfer (gas ${prep.gas}, amount ${prep.amount} at six decimals)`);
  const src = readFileSync(new URL("./refund-run.js", import.meta.url), "utf8");
  ok(/if \(family === "evm"\) return prepareEvm\(row, accepts\[row\.network\], proof\?\.cashcat \? \{ tokenUnits: proof\.units \} : \{\}\);/.test(src) && /release: releaseClaim,/.test(src) && /return sendEvm\(row, accepts\[row\.network\], prep\);/.test(src), "main wires the EVM prepare, the release step and the prepared send");
  ok(/signTransaction\(request\)/.test(src) && /sendRawTransaction\(\{ serializedTransaction: serialized \}\)/.test(src) && /throw markPreBroadcast\(e\)/.test(src), "the EVM sender signs first (tagged pre-broadcast) and broadcasts the signed bytes separately");
}

// ---- an unverified inbound payment is never claimed -------------------------------------
{
  const ledger = fakeLedger(ROWS().slice(0, 1));
  const { calls, deps } = stubDeps(ledger);
  const out = await executeRefunds(planRefunds(ROWS().slice(0, 1), planOptions).send, { ...deps, verifyInbound: async () => ({ verified: false, reason: "no transfer" }), log: quiet });
  ok(out.unverified === 1 && ledger.status.get(1) === "owed" && !calls.send.length, "an unproven inbound payment is held, unclaimed and unsent");
}

// ---- proveRefundSent: the inbound check reversed, polled ---------------------------------
{
  const seen = [];
  let n = 0;
  const verify = async (o) => { seen.push(o); n++; return n < 3 ? { verified: false, reason: "not yet" } : { verified: true }; };
  const r = await proveRefundSent({ network: TEMPO_NETWORK, payer: TEMPO_BUYER, priceUsd: 0.01 }, hex64("e"), { from: "0x" + "ee".repeat(20), asset: "0xtoken", rpcUrl: "http://rpc" }, { verify, attempts: 5, pause: nopause });
  const o = seen[0];
  ok(r.verified && n === 3, "the outbound proof is polled until the transfer is visible");
  ok(o.payer === "0x" + "ee".repeat(20) && [...o.payToSetFor()].join() === TEMPO_BUYER && o.acceptsFor().payTo === TEMPO_BUYER && o.tx === hex64("e") && o.amountUsd === 0.01, "it proves a transfer FROM our wallet TO the payer, for the debt, in the refund tx");
  const never = await proveRefundSent({ network: TEMPO_NETWORK, payer: TEMPO_BUYER, priceUsd: 0.01 }, hex64("e"), { from: "0x1" }, { verify: async () => ({ verified: false, reason: "x" }), attempts: 3, pause: nopause });
  ok(!never.verified, "and reports unproven after its attempts");
}

// ---- the Tempo verifier against a local RPC stub ----------------------------------------
{
  ok(TIP20_TRANSFER_WITH_MEMO_TOPIC === TRANSFER_WITH_MEMO_TOPIC, "the verifier's TransferWithMemo topic is the one tempo-confirm derives");
  const USDCE = "0x20C000000000000000000000b9537d11c60E8b50";
  const PATHUSD = "0x20c0000000000000000000000000000000000000";
  const OTHER = "0x20c0000000000000000000000000000000000099";
  const PAYTO = "0x" + "11".repeat(20);
  const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const topic = (a) => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;
  const amt = (v) => `0x${BigInt(v).toString(16).padStart(64, "0")}`;
  const memo = hex64("9");
  const both = (token, from, to, v) => [
    { address: token, topics: [TRANSFER, topic(from), topic(to)], data: amt(v) },
    { address: token, topics: [TRANSFER_WITH_MEMO_TOPIC, topic(from), topic(to), memo], data: amt(v) },
  ];
  const receipts = {
    [hex64("a")]: { status: "0x1", logs: both(USDCE, TEMPO_BUYER, PAYTO, 10_000) },
    [hex64("b")]: { status: "0x1", logs: both(USDCE, TEMPO_BUYER, PAYTO, 6_000) },
    [hex64("c")]: { status: "0x1", logs: both(OTHER, TEMPO_BUYER, PAYTO, 10_000) },
    [hex64("d")]: { status: "0x0", logs: both(USDCE, TEMPO_BUYER, PAYTO, 10_000) },
    [hex64("f")]: { status: "0x1", logs: both(USDCE, TEMPO_BUYER, "0x" + "22".repeat(20), 10_000) },
    [hex64("7")]: { status: "0x1", logs: both(PATHUSD, TEMPO_BUYER, PAYTO, 10_000) },
    [hex64("6")]: { status: "0x1", logs: both(USDCE, "0x" + "33".repeat(20), PAYTO, 10_000) },
  };
  const server = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => {
      const { method, params, id } = JSON.parse(b || "{}");
      const reply = (result) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id, result })); };
      if (method === "eth_getTransactionReceipt") return reply(receipts[params[0]] || null);
      if (method === "eth_call") return reply(amt(6));
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { message: "not in stub" } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const rpcUrl = `http://127.0.0.1:${server.address().port}`;
  const offer = { payTo: PAYTO, asset: USDCE, assets: [USDCE, PATHUSD] };
  const v = (tx, amountUsd = 0.01) => verifyInboundPayment({ network: TEMPO_NETWORK, payer: TEMPO_BUYER, amountUsd, tx, acceptsFor: () => offer, rpcFor: () => rpcUrl });
  try {
    const good = await v(hex64("a"));
    ok(good.verified && good.movedAtomic === "10000" && good.token === USDCE.toLowerCase() && good.decimals === 6, `a USDC.e payment of the debt verifies and names its token (${JSON.stringify(good)})`);
    ok((await v(hex64("a"), 0.015)).verified === false, "a Transfer and its TransferWithMemo twin count once (10000 does not cover 15000)");
    ok(/short/.test((await v(hex64("b"))).reason), "a short payment is refused");
    ok(/no transfer/.test((await v(hex64("c"))).reason), "a token our challenge does not offer is refused");
    ok(/did not succeed/.test((await v(hex64("d"))).reason), "a reverted transaction is refused");
    ok(/no transfer/.test((await v(hex64("f"))).reason), "a payment to someone else is refused");
    ok(/no transfer/.test((await v(hex64("6"))).reason), "a payment to us from another wallet is refused (it is not this payer's)");
    const path = await v(hex64("7"));
    ok(path.verified && path.token === PATHUSD, "a PathUSD payment verifies and names PathUSD (the refund goes back in it)");
    ok(/not found/.test((await v(hex64("8"))).reason), "a transaction the chain does not have is refused");
    ok(/no RPC/.test((await verifyInboundPayment({ network: TEMPO_NETWORK, payer: TEMPO_BUYER, amountUsd: 0.01, tx: hex64("a"), acceptsFor: () => offer, rpcFor: () => null })).reason), "no RPC: held, never assumed");
    ok(/no live payTo/.test((await verifyInboundPayment({ network: TEMPO_NETWORK, payer: TEMPO_BUYER, amountUsd: 0.01, tx: hex64("a"), acceptsFor: () => null, rpcFor: () => rpcUrl })).reason), "no live Tempo offer: held");
    // The same verifier proves a refund (reversed direction), as proveRefundSent runs it.
    receipts[hex64("e")] = { status: "0x1", logs: both(USDCE, "0x" + "ee".repeat(20), TEMPO_BUYER, 10_000) };
    const out = await proveRefundSent({ network: TEMPO_NETWORK, payer: TEMPO_BUYER, priceUsd: 0.01 }, hex64("e"), { from: "0x" + "ee".repeat(20), asset: USDCE, rpcUrl }, { verify: verifyInboundPayment, attempts: 1, pause: nopause });
    ok(out.verified, "a sent Tempo refund is proven on chain by the same verifier");
  } finally { server.close(); }
}

// ---- our Tempo offer, read from the live challenge ---------------------------------------
{
  const { Challenge } = await import("mppx");
  const mk = (id, currency, recipient, chainId = 4217) => Challenge.serialize(Challenge.from({ id, realm: "agent402.tools", method: "tempo", intent: "charge", request: { amount: "1000", currency, recipient, methodDetails: { chainId } } }));
  const R = "0x" + "11".repeat(20);
  const evm = Challenge.serialize(Challenge.from({ id: "e", realm: "agent402.tools", method: "evm", intent: "charge", request: { amount: "1" } }));
  const offer = await parseTempoOffer([mk("a", "0x20C000000000000000000000b9537d11c60E8b50", R), evm, mk("b", "0x20c0000000000000000000000000000000000000", R)].join(", "));
  ok(offer && offer.payTo === R && offer.network === TEMPO_NETWORK && offer.assets.length === 2, `the tempo challenges give our payTo and both currencies (${JSON.stringify(offer)})`);
  ok((await parseTempoOffer([mk("a", "0x20C000000000000000000000b9537d11c60E8b50", R), mk("b", "0x20c0000000000000000000000000000000000000", "0x" + "22".repeat(20))].join(", "))) === null, "two different recipients: no offer (fail closed)");
  ok((await parseTempoOffer(mk("a", "0x20C000000000000000000000b9537d11c60E8b50", R, 42431))) === null, "a challenge for another chain: no offer");
  ok((await parseTempoOffer(evm)) === null && (await parseTempoOffer("")) === null, "no tempo challenge: no offer");
  ok(Buffer.from(tempoRefundMemo().slice(2), "hex").toString("utf8").replace(/\0+$/, "") === "agent402 refund" && tempoRefundMemo().length === 66, "the Tempo refund memo is bytes32 \"agent402 refund\"");
}

// ---- wiring: the keys the job reads, and the workflow that passes them -------------------
{
  const src = readFileSync(new URL("./refund-run.js", import.meta.url), "utf8");
  ok(/^\s{4}tempo: !!\(process\.env\.REFUND_TEMPO_KEY \|\| ""\)\.trim\(\),$/m.test(src) && /^\s{4}solana: !!\(process\.env\.REFUND_SOLANA_KEY \|\| ""\)\.trim\(\),$/m.test(src), "the job enables Tempo and Solana from REFUND_TEMPO_KEY and REFUND_SOLANA_KEY");
  ok(/const out = await refundRun\(\{/.test(src) && /claim: claimForSend,/.test(src) && /markPaid,\n/.test(src), "main runs the tested executor with the real claim and mark-paid");
  ok(/prove: \(row, tx, prep\) => proveRefundSent\(row, tx, [^\n]*\{ verify: verifyInboundPayment \}\),/.test(src), "main proves a sent refund with the real on-chain verifier");
  const logLines = src.split("\n").filter((l) => /\b(console|log)\.(log|warn|error)\(/.test(l));
  ok(!logLines.some((l) => /\$\{(r|row)\.payer\}|\$\{(r|row)\.evidence\}|\$\{tx\}|\$\{sig\}|proof\.tx/.test(l)), "no log line prints a raw payer, evidence or tx");
  const wf = load(readFileSync(new URL("../.github/workflows/refund.yml", import.meta.url), "utf8"));
  const step = Object.values(wf.jobs).flatMap((j) => j.steps || []).find((s) => s.name === "Run refunds");
  ok(/secrets\.REFUND_TEMPO_KEY/.test(String(step?.env?.REFUND_TEMPO_KEY || "")) && /secrets\.REFUND_SOLANA_KEY/.test(String(step?.env?.REFUND_SOLANA_KEY || "")), "refund.yml passes REFUND_TEMPO_KEY and REFUND_SOLANA_KEY from secrets");
  ok(/default: false/.test(readFileSync(new URL("../.github/workflows/refund.yml", import.meta.url), "utf8")) && /REFUND_LIVE: \$\{\{ inputs\.live && 'true' \|\| 'false' \}\}/.test(readFileSync(new URL("../.github/workflows/refund.yml", import.meta.url), "utf8")), "the workflow is still a dry run unless live is set at dispatch");
}

// ---- the job itself: without REFUND_LIVE it reads the listing and nothing else -------------
{
  const { spawn } = await import("node:child_process");
  const seen = [];
  const stub = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url.split("?")[0]}`);
    if (req.method === "GET" && req.url.startsWith("/__operator/refunds.json")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ refunds: ROWS(), totals: { owed: 3 } }));
    }
    res.statusCode = 500; res.end("{}");
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  for (const live of [undefined, "false"]) {
    seen.length = 0;
    const env = { ...process.env, TARGET_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_OPERATOR_TOKEN: "t", REFUND_TEMPO_KEY: "0x" + "11".repeat(32), REFUND_SOLANA_KEY: "x", REFUND_EVM_KEY: "0x" + "22".repeat(32) };
    if (live === undefined) delete env.REFUND_LIVE; else env.REFUND_LIVE = live;
    const out = await new Promise((resolve) => {
      const c = spawn(process.execPath, [fileURLToPath(new URL("./refund-run.js", import.meta.url))], { env, stdio: ["ignore", "pipe", "pipe"] });
      let s = ""; c.stdout.on("data", (d) => { s += d; }); c.stderr.on("data", (d) => { s += d; });
      c.on("exit", (code) => resolve({ code, s }));
    });
    ok(out.code === 0 && /DRY RUN - no money moved/.test(out.s) && seen.join(",") === "GET /__operator/refunds.json",
      `REFUND_LIVE=${live ?? "(unset)"}: the job is a dry run that reads only the listing (requests: ${seen.join(", ") || "none"}; exit ${out.code})`);
  }
  stub.close();
}

// An EVM refund is marked paid only on a successful receipt: a reverted
// transfer, or one with no receipt in time, leaves the row `sending`.
{
  const client = (receipt) => ({
    prepareTransactionRequest: async (r) => r, signTransaction: async () => "0xsigned",
    sendRawTransaction: async () => "0xhash", waitForTransactionReceipt: receipt,
  });
  const row = { id: 7, network: "eip155:8453", payer: "0x2222222222222222222222222222222222222222", priceUsd: 0.5 };
  const prep = (c) => ({ client: c, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", data: "0x", gas: 60000n });
  let r = await rr.sendEvm(row, null, prep(client(async () => ({ status: "success" })))).then((h) => ({ h }), (e) => ({ e }));
  ok(r.h === "0xhash", "a refund with a successful receipt returns its hash");
  r = await rr.sendEvm(row, null, prep(client(async () => ({ status: "reverted" })))).then((h) => ({ h }), (e) => ({ e }));
  ok(r.e && /reverted/.test(r.e.message) && r.e.refundTx === "0xhash", "a reverted refund throws with its hash (never returned as paid)");
  r = await rr.sendEvm(row, null, prep(client(async () => { throw new Error("timed out"); }))).then((h) => ({ h }), (e) => ({ e }));
  ok(r.e && /no receipt/.test(r.e.message), "a refund with no receipt in time throws");
  // Through the executor: the row is left for a human, not marked paid.
  let marked = 0;
  const out = await rr.executeRefunds([row], {
    verifyInbound: async () => ({ verified: true }), claim: async () => true, prepare: async () => null,
    send: async () => rr.sendEvm(row, null, prep(client(async () => ({ status: "reverted" })))),
    markPaid: async () => { marked++; }, pause: async () => {}, log: { log() {}, warn() {}, error() {} },
  });
  ok(marked === 0 && out.ok === 0, `a reverted refund is never marked paid (${JSON.stringify(out)})`);
}

// ---- a run narrowed to named rows (REFUND_ONLY_ROWS, refund.yml only_rows) ---------------
{
  const { parseRowFilter, rowFilterMatches, payerTag } = rr;
  // One payment each (its own settle transaction); row 3 is another payer's.
  const rows = [1, 2, 3, 40, 41, 42, 43].map((id) => ({ ...ROWS()[2], id, evidence: `0x${id.toString(16).padStart(64, "0")}`, payer: id === 3 ? "0x" + "ef".repeat(20) : "0x" + "cd".repeat(20) }));
  ok(parseRowFilter("") === null && parseRowFilter("   ") === null && parseRowFilter(undefined) === null, "an empty filter is no filter");
  ok(/^payer:[0-9a-f]{8}$/.test(payerTag(rows[2].payer)), "a payer is named by the tag the plan prints");
  const f = parseRowFilter(`2, 41-42 ${payerTag(rows[2].payer)}`);
  const sent = planRefunds(rows, { ...planOptions, onlyRows: f }).send.map((r) => r.id).join(",");
  ok(sent === "2,3,41,42", `ids, an inclusive range and a printed payer tag select exactly those rows (${sent})`);
  const held = planRefunds(rows, { ...planOptions, onlyRows: f }).held["filtered by row"]?.map((r) => r.id).join(",");
  ok(held === "1,40,43", `every other row is held by name, still owed (${held})`);
  ok(rowFilterMatches(null, rows[0]) && !rowFilterMatches(parseRowFilter("99"), rows[0]), "no filter passes every row; a filter passes only what it names");
  const refuses = (raw) => { try { parseRowFilter(raw); return false; } catch (e) { return /refusing to run/.test(e.message) && !e.message.includes(String(raw).slice(0, 12)); } };
  ok(refuses("12,abc") && refuses("45-40") && refuses("payer:XYZ") && refuses("0x" + "cd".repeat(20)) && refuses("*"), "a token that is not an id, a range or a printed tag (a wallet address, a reversed range, a wildcard) refuses the run, without echoing it");
  ok(planRefunds(rows, { ...planOptions, onlyRows: parseRowFilter("40-43"), onlyChain: "eip155:8453" }).send.length === 4, "the row filter and the chain filter combine");
}

// ---- one run, one job: no row is started past the time budget --------------------------
{
  const ledger = fakeLedger(ROWS());
  const { calls, deps } = stubDeps(ledger);
  let t = 0;
  const lines = [];
  const capture = { log: () => {}, warn: (m) => lines.push(String(m)), error: (m) => lines.push(String(m)) };
  // Each verify takes 100 s on the stub clock; the budget ends at 150 s.
  const out = await executeRefunds(planRefunds(ROWS(), planOptions).send, {
    ...deps, now: () => t, deadlineAt: 150_000, log: capture,
    verifyInbound: async (row) => { calls.order.push(`verify:${row.id}`); t += 100_000; return { verified: true, token: "0x20c000000000000000000000b9537d11c60e8b50", decimals: 6 }; },
  });
  ok(out.ok === 2 && out.deferred === 1 && ledger.status.get(3) === "owed", `rows started inside the budget finish; the rest are deferred, still owed (${JSON.stringify(out)})`);
  ok(!calls.order.some((x) => x.endsWith(":3")), "a deferred row is not verified, prepared or claimed");
  ok(lines.some((l) => /DEFER 1 row\(s\)/.test(l)), "the run says how many rows wait for the next one");
  const none = await executeRefunds(planRefunds(ROWS(), planOptions).send, { ...stubDeps(fakeLedger(ROWS())).deps, log: quiet });
  ok(none.deferred === 0 && none.ok === 3, "with no deadline every row runs, as before");

  // The budget the workflow sets, plus the install before it and the slowest
  // single row after it, fits inside the job's own limit.
  const wf = load(readFileSync(new URL("../.github/workflows/refund.yml", import.meta.url), "utf8"));
  const job = Object.values(wf.jobs)[0];
  const step = job.steps.find((s) => s.name === "Run refunds");
  const budget = Number(step?.env?.REFUND_TIME_BUDGET_SECONDS);
  ok(budget === rr.DEFAULT_TIME_BUDGET_SECONDS, `refund.yml sets the budget the job defaults to (${budget}s)`);
  // The slowest single row the budget must leave room for: the inbound proof
  // reading two hosts that both answer empty (every retry delay, and 2 s a
  // read), the payout screen's first list load and the prepare reads (40 s),
  // the send's 120 s receipt wait and the pauses; the install before the
  // budget starts is given 150 s.
  const readsPerHost = rr.RECEIPT_RETRY_DELAYS_MS.length + 1;
  const proofS = 2 * (rr.RECEIPT_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) / 1000 + readsPerHost * 2);
  const slowestRowS = proofS + 40 + 120 + 3;
  ok(budget + 150 + slowestRowS < job["timeout-minutes"] * 60, `budget ${budget}s + install 150s + slowest row ${Math.round(slowestRowS)}s < the job's ${job["timeout-minutes"]} minutes`);
  const src = readFileSync(new URL("./refund-run.js", import.meta.url), "utf8");
  ok(/deadlineAt: STARTED_AT \+ TIME_BUDGET_SECONDS \* 1000,/.test(src) && /onlyRows,\n/.test(src) && /const onlyRows = parseRowFilter\(process\.env\.REFUND_ONLY_ROWS\);/.test(src), "main runs the executor under the budget and plans with the row filter");
  const inputs = (wf.on || wf[true] || {}).workflow_dispatch?.inputs || {};
  ok(String(step?.env?.REFUND_ONLY_ROWS || "").replace(/\s+/g, "") === "${{inputs.only_rows}}" && inputs.only_rows?.default === "" && /never a wallet address/i.test(inputs.only_rows?.description || ""), "refund.yml passes the only_rows input, empty by default, and its description says never an address");
}

// ---- the real job: a malformed row filter refuses before anything is read ------------------
{
  const { spawn } = await import("node:child_process");
  const seen = [];
  const stub = http.createServer((req, res) => { seen.push(req.url); res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ refunds: ROWS(), totals: {} })); });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const run = (rows) => new Promise((resolve) => {
    const env = { ...process.env, TARGET_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_OPERATOR_TOKEN: "t", REFUND_EVM_KEY: "0x" + "22".repeat(32), REFUND_ONLY_ROWS: rows };
    delete env.REFUND_LIVE;
    const c = spawn(process.execPath, [fileURLToPath(new URL("./refund-run.js", import.meta.url))], { env, stdio: ["ignore", "pipe", "pipe"] });
    let s = ""; c.stdout.on("data", (d) => { s += d; }); c.stderr.on("data", (d) => { s += d; });
    c.on("exit", (code) => resolve({ code, s }));
  });
  const bad = await run("3, 0x" + "cd".repeat(20));
  ok(bad.code !== 0 && /refusing to run/.test(bad.s) && seen.length === 0 && !bad.s.includes("cd".repeat(20)), `a filter naming a wallet address refuses before the ledger is read, and the address is not echoed (exit ${bad.code}, requests ${seen.length})`);
  const good = await run("3");
  ok(good.code === 0 && /HELD \(filtered by row\): 2/.test(good.s) && /TO SEND: 1 refund/.test(good.s) && /time budget: no row is started after 480s/.test(good.s), "a valid filter: the dry run sends only the named row and states the time budget");
  stub.close();
}

// ---- Stellar and Algorand read what a send needs BEFORE the claim ------------------------
{
  const { prepareStellar, sendStellar, prepareAlgorand, sendAlgorand } = rr;
  process.env.REFUND_STELLAR_SECRET ||= "S-test-not-a-key";
  process.env.REFUND_ALGORAND_MNEMONIC ||= "test words not a mnemonic";
  const reads = { loadAccount: 0, params: 0, submitted: 0, sent: 0 };
  let horizonDown = false, algodDown = false;
  class Builder {
    constructor(account) { this.account = account; }
    addOperation() { return this; } addMemo() { return this; } setTimeout() { return this; }
    build() { return { sign: () => {} }; }
  }
  const stellarSdk = { default: {
    Horizon: { Server: class { async loadAccount() { reads.loadAccount++; if (horizonDown) throw new Error("Horizon answered 503"); return { id: "G-ours", sequence: "1" }; } async submitTransaction() { reads.submitted++; return { hash: "stellar-tx" }; } } },
    Keypair: { fromSecret: () => ({ publicKey: () => "G-ours" }) },
    Asset: class {}, TransactionBuilder: Builder, Networks: { PUBLIC: "p" }, Operation: { payment: () => ({}) }, Memo: { text: () => ({}) }, BASE_FEE: "100",
  } };
  const algoSdk = { default: {
    mnemonicToSecretKey: () => ({ addr: "A-ours", sk: new Uint8Array(64) }),
    Algodv2: class { getTransactionParams() { return { do: async () => { reads.params++; if (algodDown) throw new Error("algod answered 503"); return { fee: 1000 }; } }; } sendRawTransaction() { return { do: async () => { reads.sent++; return { txid: "ALGO-TX" }; } }; } },
    makeAssetTransferTxnWithSuggestedParamsFromObject: () => ({ signTxn: () => new Uint8Array(1) }),
    waitForConfirmation: async () => ({}),
  } };
  const stellarRow = { id: 61, slug: "hash", network: "stellar:pubnet", payer: "GPAYER", priceUsd: 0.01, evidence: "a".repeat(64), status: "owed" };
  const algoRow = { id: 62, slug: "hash", network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k", payer: "APAYER", priceUsd: 0.01, evidence: "B".repeat(52), status: "owed" };
  const runOne = async (row, prepare, send) => {
    const ledger = fakeLedger([row]);
    const order = [];
    const out = await executeRefunds([row], {
      verifyInbound: async () => ({ verified: true }), pause: nopause, log: quiet,
      prepare: async (r) => { order.push("prepare"); return prepare(r); },
      claim: async (id) => { order.push("claim"); return ledger.claim(id); },
      send: async (r, proof, prep) => { order.push("send"); return send(r, prep); },
      markPaid: async (id, tx) => { order.push("paid"); return ledger.markPaid(id, tx); },
    });
    return { out, order, status: ledger.status.get(row.id) };
  };
  const loadStellar = () => Promise.resolve(stellarSdk), loadAlgo = () => Promise.resolve(algoSdk);

  horizonDown = true;
  let r = await runOne(stellarRow, (row) => prepareStellar(row, { loadSdk: loadStellar }), (row, prep) => sendStellar(row, prep));
  ok(r.order.join(" ") === "prepare" && r.status === "owed" && r.out.failed === 1, `Stellar: a Horizon read that fails is before the claim, so the row stays owed (${r.order.join(" ")}; ${r.status})`);
  horizonDown = false; reads.loadAccount = 0;
  r = await runOne(stellarRow, (row) => prepareStellar(row, { loadSdk: loadStellar }), (row, prep) => sendStellar(row, prep));
  ok(r.order.join(" ") === "prepare claim send paid" && r.status === "paid" && reads.loadAccount === 1 && reads.submitted === 1, `Stellar: the account is read once, before the claim, and the send uses it (${reads.loadAccount} reads)`);

  algodDown = true;
  r = await runOne(algoRow, (row) => prepareAlgorand(row, { loadSdk: loadAlgo }), (row, prep) => sendAlgorand(row, prep));
  ok(r.order.join(" ") === "prepare" && r.status === "owed" && reads.sent === 0, `Algorand: an algod read that fails is before the claim, so the row stays owed (${r.order.join(" ")}; ${r.status})`);
  algodDown = false; reads.params = 0;
  r = await runOne(algoRow, (row) => prepareAlgorand(row, { loadSdk: loadAlgo }), (row, prep) => sendAlgorand(row, prep));
  ok(r.order.join(" ") === "prepare claim send paid" && r.status === "paid" && reads.params === 1 && reads.sent === 1, `Algorand: the parameters are read once, before the claim, and the send uses them (${reads.params} reads)`);

  // A build that fails after the claim never left this process: the claim is handed back.
  const broken = { ...stellarSdk.default, TransactionBuilder: class extends Builder { build() { throw new Error("bad destination"); } } };
  const ledger = fakeLedger([stellarRow]);
  const released = [];
  const out = await executeRefunds([stellarRow], {
    verifyInbound: async () => ({ verified: true }), pause: nopause, log: quiet,
    prepare: (row) => prepareStellar(row, { loadSdk: () => Promise.resolve({ default: broken }) }),
    claim: (id) => ledger.claim(id), send: (row, proof, prep) => sendStellar(row, prep),
    release: async (id, note) => { released.push(id); return ledger.release(id, note); }, markPaid: (id, tx) => ledger.markPaid(id, tx),
  });
  ok(out.released === 1 && released[0] === 61 && ledger.status.get(61) === "owed", "Stellar: a build that fails after the claim is pre-broadcast, so the row goes back to owed");

  const src = readFileSync(new URL("./refund-run.js", import.meta.url), "utf8");
  ok(/if \(family === "stellar"\) return prepareStellar\(row\);/.test(src) && /if \(family === "algorand"\) return prepareAlgorand\(row\);/.test(src), "main prepares Stellar and Algorand sends before the claim");
  ok(/if \(family === "stellar"\) return sendStellar\(row, prep\);/.test(src) && /if \(family === "algorand"\) return sendAlgorand\(row, prep\);/.test(src), "and sends them from what prepare read");
}

// An MPP session row (src/mpp-sessions.js: a hold its channel could not take
// back, owed under `mpp-session-credit:<call id>`) is planned exactly as an
// x402 channel (batch) row is: repaid to the payer on its chain's family, held
// with no payer recorded, and held by the same caps.
{
  const P = "0x" + "12".repeat(20);
  const session = (o = {}) => ({ id: 901, status: "owed", evidence: "mpp-session-credit:00000000-0000-4000-8000-000000000001", wire: "mpp-session", network: "tempo", payer: P, priceUsd: 0.05, slug: "s", ...o });
  const batch = (o = {}) => ({ id: 902, status: "owed", evidence: "batch-hangup:00000000-0000-4000-8000-000000000002", wire: "x402-batch", network: "eip155:8453", payer: P, priceUsd: 0.05, slug: "s", ...o });
  const plan = (rows, opts = {}) => planRefunds(rows, { senders: ALL_SENDERS, maxEachUsd: 0.25, maxTotalUsd: 2, maxPerPayerUsd: 0.5, ...opts });
  const both = plan([session(), batch({ payer: "0x" + "34".repeat(20) })]);
  ok(both.send.length === 2 && familyOf(both.send.find((r) => r.id === 901).network) === "tempo" && familyOf(both.send.find((r) => r.id === 902).network) === "evm", "a session row is planned as a batch row is: to its payer, on its chain's family (Tempo for a session)");
  const noPayer = plan([session({ payer: null }), batch({ payer: null })]);
  const why = Object.entries(noPayer.held).filter(([, v]) => v.some((r) => r.id === 901 || r.id === 902)).map(([k, v]) => [k, v.map((r) => r.id).sort().join()]);
  ok(noPayer.send.length === 0 && why.length === 1 && why[0][1] === "901,902" && /no payer/.test(why[0][0]), `a row with no payer is held the same way for both (${JSON.stringify(why)})`);
  const capped = plan([session({ priceUsd: 0.3 }), batch({ priceUsd: 0.3 })]);
  ok(capped.send.length === 0 && Object.keys(capped.held).some((k) => /per-refund cap/.test(k) && capped.held[k].length === 2), "and both are held by the per-refund cap");
  const noTempo = plan([session()], { senders: { evm: true } });
  ok(noTempo.send.length === 0 && Object.keys(noTempo.held).some((k) => /no sender\/key for tempo/.test(k)), "a session row with no Tempo sender stays on the ledger");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

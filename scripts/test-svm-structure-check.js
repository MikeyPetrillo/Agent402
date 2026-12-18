#!/usr/bin/env node
// The Solana structure check (src/svm-structure-check.js) never names a
// payment that settles today, and names only what cannot.
//
//   1. Client shapes: what the stock x402 client and the router's own buyer
//      build (their real code, a stub RPC), and the shapes facilitators take:
//      legacy, v0 and v1 messages, both token programs, wallet guards, memos,
//      nonces, lookup tables, a multisig and a smart wallet. Each one the
//      reference facilitator verifies reads null here, and so does each one
//      only a chain read can decide.
//   2. The payments that cannot settle, each with the control beside it.
//   3. The switch on a paid server: unset registers nothing; observe serves
//      every payment and counts; refuse answers the mismatch before verify
//      and still serves the rest. The svmStructure word on
//      /api/gateway-status names the mode, and its alert reads disagreed once
//      a payment the check named verified (the pagers read it).
import "./lib/offline-stores.js";
import { createServer } from "node:http";
import { svmStructureProblem, svmStructureMode, svmStructureHint, registerSvmStructureCheck, svmStructureStatus, svmStructureWord, SVM_STRUCTURE_REASON, SVM_DISAGREE_WINDOW_MS } from "../src/svm-structure-check.js";
import { REJECTION_REASONS } from "../src/payment-reject.js";
import { bootPaidWires, SOL } from "./lib/paid-wires-rig.js";
import { ExactSvmScheme as Client } from "@x402/svm/exact/client";
import { ExactSvmScheme as Facilitator } from "@x402/svm/exact/facilitator";
import { findAssociatedTokenPda } from "@solana-program/token";
const kit = await import("@solana/kit");

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const CB = "ComputeBudget111111111111111111111111111111";
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const LIGHTHOUSE = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SYSTEM = "11111111111111111111111111111111";
const R = kit.AccountRole;
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const BLOCKHASH = "9sHcv6xwn9YkB8nxTUGKDwPwNnmqVp5oAXxU8Fdkm4J6";
const key = () => kit.generateKeyPairSigner();
const [feePayer, buyer, seller, other] = await Promise.all([key(), key(), key(), key()]);
const ataOf = async (owner, program = TOKEN, mint = MINT) => (await findAssociatedTokenPda({ owner, mint: kit.address(mint), tokenProgram: kit.address(program) }))[0];
const PRICE = 1000n;
const accept = { scheme: "exact", network: SOL, asset: MINT, payTo: seller.address, amount: String(PRICE), maxTimeoutSeconds: 60, extra: { feePayer: feePayer.address, recentBlockhash: BLOCKHASH, lastValidBlockHeight: "1" } };
const problem = (tx, req = accept) => svmStructureProblem({ payload: { transaction: tx } }, req);

// The reference facilitator with a signer whose simulation always passes: a
// shape it verifies is one that settles.
const facilitator = new Facilitator({ getAddresses: () => [feePayer.address], simulateTransaction: async () => {}, fetchAddressLookupTables: async () => { throw new Error("none"); } });
const verifies = async (tx, req = accept) => (await facilitator.verify({ x402Version: 2, accepted: req, payload: { transaction: tx } }, req));

const transfer = async ({ program = TOKEN, amount = PRICE, to, mint = MINT, authority = buyer, signs = true, extra = [] } = {}) => ({
  programAddress: kit.address(program),
  accounts: [
    { address: await ataOf(buyer.address, program), role: R.WRITABLE },
    { address: kit.address(mint), role: R.READONLY },
    { address: to || await ataOf(seller.address, program), role: R.WRITABLE },
    signs ? { address: authority.address, role: R.READONLY_SIGNER, signer: authority } : { address: authority.address, role: R.READONLY },
    ...extra,
  ],
  data: new Uint8Array([12, ...u64(amount), 6]),
});
const limit = { programAddress: kit.address(CB), accounts: [], data: new Uint8Array([2, ...u32(20000)]) };
const price = { programAddress: kit.address(CB), accounts: [], data: new Uint8Array([3, ...u64(1)]) };
const memo = { programAddress: kit.address(MEMO), accounts: [], data: new TextEncoder().encode("nonce") };
async function wire(instructions, { version = 0, sign = true, lookup = null } = {}) {
  let msg = kit.pipe(
    kit.createTransactionMessage({ version }),
    (m) => kit.setTransactionMessageFeePayer(feePayer.address, m),
    (m) => kit.setTransactionMessageLifetimeUsingBlockhash({ blockhash: kit.blockhash(BLOCKHASH), lastValidBlockHeight: 1n }, m),
    (m) => kit.appendTransactionMessageInstructions(instructions, m),
  );
  if (lookup) msg = kit.compressTransactionMessageUsingAddressLookupTables(msg, lookup);
  return kit.getBase64EncodedWireTransaction(sign ? await kit.partiallySignTransactionMessageWithSigners(msg) : kit.compileTransaction(msg));
}

// ---- 1. client shapes ----
// A stub RPC that answers the mint account and a blockhash, for the real clients.
const mintData = (() => { const b = Buffer.alloc(82); b[44] = 6; b[45] = 1; return b.toString("base64"); })();
const rpc = createServer((req, res) => {
  let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => {
    const { id, method } = JSON.parse(b);
    const value = method === "getAccountInfo" ? { data: [mintData, "base64"], executable: false, lamports: 1, owner: TOKEN, rentEpoch: 0, space: 82 }
      : { blockhash: BLOCKHASH, lastValidBlockHeight: 1 };
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } }));
  });
});
await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
const rpcUrl = `http://127.0.0.1:${rpc.address().port}`;
{
  for (const transactionVersions of [[0], [1]]) {
    const req = { ...accept, extra: { ...accept.extra, transactionVersions } };
    const { payload } = await new Client(buyer, { rpcUrl, transactionVersions }).createPaymentPayload(2, req);
    const v = await verifies(payload.transaction, req);
    ok(v.isValid && (await problem(payload.transaction, req)) === null, `the stock x402 client, message version ${transactionVersions[0]}: verifies and reads null (${v.invalidReason || "valid"})`);
  }
  process.env.SOLANA_RPC_URL = rpcUrl;
  const { createSvmPaymentPayload } = await import("../src/solana-buyer.js");
  const own = await createSvmPaymentPayload(buyer, accept);
  const tx = own.payload?.transaction || own.transaction;
  ok((await verifies(tx)).isValid && (await problem(tx)) === null, "the router's own Solana buyer: verifies and reads null");
}
const shapes = [
  ["compute limit, price, transfer", [limit, price, await transfer()]],
  ["with a memo", [limit, price, await transfer(), memo]],
  ["a legacy message", [limit, price, await transfer()], { version: "legacy" }],
  ["Token-2022", [limit, price, await transfer({ program: TOKEN22 })]],
  ["wallet guards around the transfer", [limit, price, { programAddress: kit.address(LIGHTHOUSE), accounts: [], data: new Uint8Array([2, 0]) }, await transfer(), { programAddress: kit.address(LIGHTHOUSE), accounts: [], data: new Uint8Array([3]) }]],
];
for (const [name, ixs, opt] of shapes) {
  const tx = await wire(ixs, opt), v = await verifies(tx), p = await problem(tx);
  ok(v.isValid && p === null, `${name}: the reference facilitator verifies it and it reads null (${v.invalidReason || "valid"}, ${p})`);
}
// What only a chain read or a facilitator's own rules decide.
const program = (await key()).address, table = (await key()).address;
const dest = await ataOf(seller.address);
const undecided = [
  ["a smart wallet that transfers inside its own program", [limit, price, { programAddress: program, accounts: [{ address: dest, role: R.WRITABLE }], data: new Uint8Array([9]) }]],
  ["the same beside a transfer elsewhere", [limit, price, await transfer({ to: await ataOf(other.address) }), { programAddress: program, accounts: [], data: new Uint8Array([9]) }]],
  ["a plain Transfer", [limit, price, { ...(await transfer()), data: new Uint8Array([3, ...u64(PRICE)]) }]],
  ["a transfer with a fee", [limit, price, { ...(await transfer({ program: TOKEN22 })), data: new Uint8Array([26, 1, ...u64(PRICE), 6, ...u64(0)]) }]],
  ["the seller's account created first", [limit, price, { programAddress: kit.address(ATA), accounts: [], data: new Uint8Array([1]) }, await transfer()]],
  ["a durable nonce", [{ programAddress: kit.address(SYSTEM), accounts: [], data: u32(4) }, limit, price, await transfer()]],
  ["no compute budget", [await transfer()]],
  ["an overpayment", [limit, price, await transfer({ amount: PRICE + 1n })]],
  ["two transfers that come to the price", [limit, price, await transfer({ amount: 400n }), await transfer({ amount: 600n })]],
  ["a multisig authority", [limit, price, await transfer({ authority: other, signs: false, extra: [{ address: buyer.address, role: R.READONLY_SIGNER, signer: buyer }] })]],
  ["a destination in a lookup table", [limit, price, await transfer({ to: await ataOf(other.address) })], { lookup: { [table]: [await ataOf(other.address)] } }],
  ["payTo named as the token account itself", [limit, price, await transfer({ to: seller.address })]],
];
for (const [name, ixs, opt] of undecided) ok((await problem(await wire(ixs, opt))) === null, `${name}: left to the facilitator`);
for (const junk of [undefined, null, 5, "", "AAAA", "!!!", Buffer.alloc(300).toString("base64"), "A".repeat(9000), { toString: 1 }]) ok((await problem(junk)) === null, `unreadable bytes are left to the facilitator (${String(JSON.stringify(junk)).slice(0, 12)})`);
{
  const tx = await wire([limit, price, await transfer({ amount: 1n })]);
  for (const [name, req] of [["another scheme", { ...accept, scheme: "upto" }], ["another chain", { ...accept, network: "eip155:8453" }], ["no amount", { ...accept, amount: undefined }], ["no requirements", null]]) ok((await problem(tx, req)) === null, `${name}: not read`);
}

// ---- 2. what cannot settle ----
const bad = [
  ["not_paid_here", "a transfer to another wallet", [limit, price, await transfer({ to: await ataOf(other.address) })]],
  ["not_paid_here", "another token", [limit, price, await transfer({ mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" })]],
  ["amount_below_price", "one unit under the price", [limit, price, await transfer({ amount: PRICE - 1n })]],
  ["no_transfer", "no transfer at all", [limit, price, memo]],
  ["transfer_unsigned", "a transfer its owner never signed", [limit, price, await transfer()], { sign: false }],
];
for (const [want, name, ixs, opt] of bad) {
  const tx = await wire(ixs, opt), p = await problem(tx), v = await verifies(tx);
  ok(p === want && v.isValid === false, `${name}: ${p}; the reference facilitator refuses it too (${v.invalidReason})`);
  const h = svmStructureHint(want);
  ok(/Nothing was charged/.test(h.hint) && (h.reason === null || REJECTION_REASONS.some((r) => r.reason === h.reason)), `${want}: the hint says what is wrong, under a published reason (${h.reason})`);
}
{ // A signature over another message: valid bytes, wrong transaction.
  const a = Buffer.from(await wire([limit, price, await transfer()]), "base64"), b = Buffer.from(await wire([limit, price, await transfer(), memo]), "base64");
  a.copy(b, 65, 65, 129);
  ok((await problem(b.toString("base64"))) === "transfer_unsigned", "a signature copied from another transaction does not pass");
}

// ---- the hook ----
{
  ok(svmStructureMode({}) === "off" && svmStructureMode({ SVM_STRUCTURE_CHECK: "on" }) === "off" && svmStructureMode({ SVM_STRUCTURE_CHECK: "Observe" }) === "observe" && svmStructureMode({ SVM_STRUCTURE_CHECK: "refuse" }) === "refuse", "only `observe` and `refuse` turn it on");
  const server = () => { const s = { before: [], after: [], onBeforeVerify: (f) => s.before.push(f), onAfterVerify: (f) => s.after.push(f) }; return s; };
  const off = server(); registerSvmStructureCheck(off, { mode: "off" });
  ok(off.before.length === 0 && off.after.length === 0, "off: no hook is registered");
  const paymentPayload = { payload: { transaction: await wire([limit, price, memo]) } };
  const lines = [], watch = server();
  registerSvmStructureCheck(watch, { mode: "observe", log: { warn: (l) => lines.push(l) } });
  const was = svmStructureStatus().disagreed;
  ok(was === 0 && svmStructureWord().alert === "ok" && Object.keys(svmStructureWord()).join() === "status,alert", "before any disagreement the alert word reads ok; two words publicly");
  ok((await watch.before[0]({ paymentPayload, requirements: accept })) === undefined, "observe: a named payment goes on to verify");
  await watch.after[0]({ paymentPayload, requirements: accept, result: { isValid: false } });
  ok(svmStructureStatus().disagreed === was, "observe: a refusal agrees with it");
  await watch.after[0]({ paymentPayload, requirements: accept, result: { isValid: true } });
  ok(svmStructureStatus().disagreed === was + 1 && /keep SVM_STRUCTURE_CHECK at observe/.test(lines[0]) && !lines[0].includes(buyer.address), "observe: a payment it named that verifies is counted and logged, with no wallet");
  ok(svmStructureWord().alert === "disagreed" && svmStructureWord({ full: true }).disagreed === was + 1, "and the alert word reads disagreed, the count for the operator");
}
{ // The alert is a rolling window: it clears after a quiet SVM_DISAGREE_WINDOW_MS with no restart.
  let t = Date.now() + 30 * SVM_DISAGREE_WINDOW_MS; // past anything counted above
  const clock = () => t;
  ok(svmStructureWord({ now: t }).alert === "ok", "window: with no disagreement inside it the alert reads ok");
  const server = { before: [], after: [], onBeforeVerify: (f) => server.before.push(f), onAfterVerify: (f) => server.after.push(f) };
  registerSvmStructureCheck(server, { mode: "observe", log: { warn() {} }, now: clock });
  const pp = { payload: { transaction: await wire([limit, price, memo]) } };
  await server.before[0]({ paymentPayload: pp, requirements: accept });
  const total = svmStructureStatus().disagreed;
  await server.after[0]({ paymentPayload: pp, requirements: accept, result: { isValid: true } });
  ok(svmStructureWord({ now: t }).alert === "disagreed" && svmStructureWord({ full: true, now: t }).disagreedInWindow === 1, "window: a disagreement fires the alert");
  t += SVM_DISAGREE_WINDOW_MS - 1000;
  ok(svmStructureWord({ now: t }).alert === "disagreed", "window: it stays while the disagreement is inside the window");
  t += 2000;
  const after = svmStructureWord({ full: true, now: t });
  ok(after.alert === "ok" && after.disagreedInWindow === 0, "window: a quiet window returns it to ok without a restart");
  ok(after.disagreed === total + 1 && after.windowHours === 24, "window: the operator keeps the process total and the window's length");
}

{ // The counts outlive the process: a restart reads them back, and adds to them.
  const S = await import("../src/svm-structure-check.js");
  S.__restartSvmStructureForTest();
  let t = Date.now() + 400 * SVM_DISAGREE_WINDOW_MS; // days nothing above counted in
  const hook = () => { const s = { before: [], after: [], onBeforeVerify: (f) => s.before.push(f), onAfterVerify: (f) => s.after.push(f) }; S.registerSvmStructureCheck(s, { mode: "observe", log: { warn() {} }, now: () => t }); return s; };
  const bad = { payload: { transaction: await wire([limit, price, memo]) } };
  const s1 = hook();
  for (let i = 0; i < 3; i++) await s1.before[0]({ paymentPayload: { payload: {} }, requirements: accept });
  await s1.before[0]({ paymentPayload: bad, requirements: accept });
  await s1.after[0]({ paymentPayload: bad, requirements: accept, result: { isValid: true } });
  ok((await S.flushSvmStructureCounts({ now: t })).flushed === true, "kept: the counts are written");
  S.__restartSvmStructureForTest();
  const s2 = hook();
  await S.loadSvmStructureCounts();
  const k = S.svmStructureStatus({ now: t });
  ok(k.read === 0 && k.kept.stored && k.kept.read === 4 && k.kept.named.no_transfer === 1 && k.kept.disagreed === 1, `kept: a restarted process starts at 0 and still knows the total (${JSON.stringify(k.kept)})`);
  ok(S.svmStructureWord({ now: t }).alert === "disagreed", "kept: a disagreement before the restart still holds the alert inside its window");
  t += 86_400_000 + 1000;
  await s2.before[0]({ paymentPayload: { payload: {} }, requirements: accept });
  ok(S.svmStructureStatus({ now: t }).kept.read === 5 && S.svmStructureWord({ now: t }).alert === "ok", "kept: the next day's payments add to it, and the alert ends with its window");
  await S.flushSvmStructureCounts({ now: t });
  await S.flushSvmStructureCounts({ now: t });
  ok(Object.keys(S.svmStructureStatus({ now: t }).kept.days).length === 2 && S.svmStructureStatus({ now: t }).kept.read === 5, "kept: written once, whatever the number of flushes");
  S.__restartSvmStructureForTest();
}

// ---- 3. a paid server ----
const HASH = { method: "POST", path: "/api/hash", body: { text: "structure" } };
for (const mode of ["", "observe", "refuse"]) {
  const rig = await bootPaidWires({ label: `svm-structure-${mode || "off"}`, env: { SVM_STRUCTURE_CHECK: mode } });
  try {
    for (const wireName of ["svm", "evm"]) {
      const w = await rig.wallet(wireName);
      rig.fund(w, 10n ** 12n);
      const res = await rig.pay(w, HASH);
      ok(res.status === 200, `${mode || "off"}: a ${wireName} payment is served (${res.status})`);
    }
    const before = await (await fetch(`${rig.url}/api/gateway-status`)).json();
    ok(before.svmStructure?.alert === "ok" && before.svmStructure.status === (mode || "off"), `${mode || "off"}: payments the check passes leave the alert ok`);
    const w = await rig.wallet("svm");
    rig.fund(w, 10n ** 12n);
    const good = await rig.credentialFor(w, HASH);
    const decoded = JSON.parse(Buffer.from(good["payment-signature"], "base64").toString("utf8"));
    decoded.payload.transaction = await wire([limit, price, await transfer({ to: await ataOf(other.address) })]);
    const res = await rig.send(HASH, { "payment-signature": Buffer.from(JSON.stringify(decoded)).toString("base64") });
    const error = JSON.parse(Buffer.from(res.headers.get("payment-required") || "e30=", "base64").toString("utf8")).error;
    if (mode === "refuse") {
      const body = JSON.parse(res.text);
      ok(res.status === 402 && error === SVM_STRUCTURE_REASON && body.reason === "wrong-recipient" && /does not go to the token account/.test(body.hint), `refuse: a payment to another wallet is a 402 that says why (${error}; ${body.reason})`);
    } else ok(error !== SVM_STRUCTURE_REASON, `${mode || "off"}: the same payment is answered by the facilitator's verdict (${res.status})`);
    // The rig's facilitator verifies whatever it is sent (its settle then
    // refuses this one), so in observe mode the payment the check named is
    // verified: the disagreement the pagers read. In refuse mode it never
    // reaches verify, and off reads nothing.
    const gs = await (await fetch(`${rig.url}/api/gateway-status`)).json();
    const expectAlert = mode === "observe" ? "disagreed" : "ok";
    ok(JSON.stringify(gs.svmStructure) === JSON.stringify({ status: mode || "off", alert: expectAlert }), `${mode || "off"}: /api/gateway-status names the mode and the alert, words only (${JSON.stringify(gs.svmStructure)}, the named payment answered ${res.status})`);
    const perf = await (await fetch(`${rig.url}/__operator/perf.json`, { headers: { "X-Operator-Token": "paid-wires-operator-token-0123456789abcdef" } })).json();
    const s = perf.svmStructure;
    ok(s.mode === (mode || "off") && (mode ? s.read >= 2 && s.named.not_paid_here === 1 : s.read === 0) && s.refused === (mode === "refuse" ? 1 : 0), `${mode || "off"}: the operator view counts it (${JSON.stringify(s)})`);
  } finally { await rig.stop(); }
}
rpc.close();
console.log(`\ntest-svm-structure-check: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

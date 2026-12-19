// Two spellings of one encoded transaction, and who reads them. Node's base64
// decoder changed in 24.24.0 (the .nvmrc version): a UTF-16 code unit past
// 0xFF is skipped where earlier versions read its low byte, while the replay
// key's reader (src/base64-bytes.js base64BytesOf) reads the low byte on every
// Node. A rail that decodes the text itself (@x402/avm: Buffer.from(text,
// "base64")) then settles other bytes than that reader reads. So:
//   - intake refuses a payment whose transaction text is not strict base64
//     (src/payment-header.js transactionEncodingFault): every second spelling
//     below is refused before any verify, and named transaction-encoding;
//   - the Algorand payer and expiry readers (src/non-evm-payer.js avmSender,
//     src/avm-validity.js lastValidFromPayload) decode as the rail does, so
//     even a spelling intake did not see names the transaction the rail
//     settles; checked under that decoder on any Node (installed below), and
//     against the real decoder of the Node this runs on (CI runs .nvmrc's);
//   - the replay key still names one identity for both spellings, and the
//     Stellar readers (whose rail refuses such text) and the facilitator's
//     payer read through base64BytesOf, the server's function character for
//     character.
//
//   node scripts/test-base64-reader-spellings.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import algosdk from "algosdk";
import * as sdk from "@stellar/stellar-sdk";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// Node 24.24.0's base64 decoding of a string: code units past 0xFF are skipped.
const nodeFrom = Buffer.from;
Buffer.from = function from(value, enc, ...rest) {
  if (typeof value === "string" && typeof enc === "string" && enc.toLowerCase() === "base64") value = value.replace(/[Ā-￿]/g, "");
  return nodeFrom.call(this, value, enc, ...rest);
};
ok(Buffer.from("QŕJD", "base64").equals(nodeFrom("QJD", "base64")), "control: the installed decoder skips a code unit past 0xFF, as Node 24.24.0 does");

const { base64BytesOf, isStrictBase64Text } = await import("../src/base64-bytes.js");
const { canonicalizePaymentHeaders } = await import("../src/payment-header.js");
const { paymentRefusalMarkOf } = await import("../src/refusal-mark.js");
const { classifyPaymentRejection } = await import("../src/payment-reject.js");
const { decodeTransaction: railDecode } = await import("@x402/avm");
const fac = await import("../facilitator/base64-bytes.js");
ok(base64BytesOf("QŕJD").equals(nodeFrom("QUJD", "base64")), "control: the shared reader still reads that code unit by its low byte");
ok(fac.base64BytesOf.toString() === base64BytesOf.toString(), "the facilitator's base64BytesOf is the server's function, character for character");

// Every character spelled as the code unit 0x100 above it, whose low byte is
// that character: the same bytes to the shared reader, and other text for any
// non-empty input (a signed transaction's text need not hold any one letter:
// about one Algorand signature in seventeen spells no "A").
const lowByte = (s) => s.replace(/[\s\S]/g, (c) => String.fromCharCode(0x100 | c.charCodeAt(0)));
const { nonEvmPayerFromRequest, nonEvmScreenAddressesFromRequest } = await import("../src/non-evm-payer.js");
const { lastValidFromPayload } = await import("../src/avm-validity.js");
const { paymentExpiryOf } = await import("../src/payments.js");
const { paymentReplayKeyAsync } = await import("../src/replay-guard.js");
const { payerOfPayload } = await import("../facilitator/settle-deadline.js");
const real = {};
const reqWith = (payload) => {
  const v = nodeFrom(JSON.stringify(payload)).toString("base64");
  return { header: (n) => (n === "x-payment" ? v : undefined), headers: { "x-payment": v } };
};
// The replay key's identity part (its legacy tail hashes the header's own text).
const identityOf = (k) => String(k || "").split(":").slice(0, 2).join(":");

// Intake: a header carrying `payload` is refused for its transaction text,
// before anything reads it; the canonical spelling passes untouched.
const intakeOf = (payload) => {
  const v = nodeFrom(JSON.stringify(payload)).toString("base64");
  const req = { headers: { "payment-signature": v } };
  const verdict = canonicalizePaymentHeaders(req);
  return { verdict, mark: paymentRefusalMarkOf(req), kept: req.headers["payment-signature"] === v, why: classifyPaymentRejection({ paymentHeader: v, paymentRequiredHeader: null }) };
};
const refusedAtIntake = (payload) => { const i = intakeOf(payload); return i.verdict === "dropped" && i.mark === "transaction-encoding" && i.why?.reason === "transaction-encoding"; };
const passesIntake = (payload) => { const i = intakeOf(payload); return i.verdict === "canonical" && i.mark === null && i.kept; };
// One character spelled past 0xFF in the middle: the low-byte reader reads one
// more character, Node 24.24.0's decoder (and the rail on it) skips it.
const oneHigh = (s) => s.slice(0, s.length >> 1) + String.fromCharCode(0x100 | "A".charCodeAt(0)) + s.slice(s.length >> 1);
ok(isStrictBase64Text("QUJD") && isStrictBase64Text("QQ==") && isStrictBase64Text("QUI") && !isStrictBase64Text("Q\u0155JD") && !isStrictBase64Text("QU-D") && !isStrictBase64Text("QU D") && !isStrictBase64Text("Q=JD") && !isStrictBase64Text("QQ=") && !isStrictBase64Text("QUJDQ") && !isStrictBase64Text(""), "isStrictBase64Text: the standard alphabet with end padding only");

// --- Algorand ------------------------------------------------------------------
{
  const ALGO = "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
  const acct = algosdk.generateAccount();
  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: acct.addr, receiver: acct.addr, amount: 1, suggestedParams: { fee: 1000, minFee: 1000, firstValid: 100, lastValid: 1100, genesisID: "mainnet-v1.0", genesisHash: new Uint8Array(32), flatFee: true } });
  const signed = nodeFrom(txn.signTxn(acct.sk)).toString("base64");
  const spelled = lowByte(signed);
  ok(spelled !== signed && base64BytesOf(spelled).equals(base64BytesOf(signed)), "Algorand: the second spelling is other text with the same bytes");
  const pay = (e) => ({ x402Version: 2, accepted: { network: ALGO }, network: ALGO, payload: { paymentGroup: [e], paymentIndex: 0 } });
  const addr = acct.addr.toString();
  const shifted = oneHigh(signed);
  ok(passesIntake(pay(signed)), "Algorand: control: the canonical payment passes intake untouched");
  ok(refusedAtIntake(pay(spelled)) && refusedAtIntake(pay(shifted)), "Algorand: both second spellings are refused at intake (transaction-encoding), before any verify");
  const [k1, k2] = [await paymentReplayKeyAsync(reqWith(pay(signed))), await paymentReplayKeyAsync(reqWith(pay(spelled)))];
  ok(k1 && identityOf(k1) === identityOf(k2), `Algorand: control: the replay key names one identity for both spellings (${identityOf(k1).slice(0, 12)})`);
  // What the rail settles for a spelling, under this decoder: the sender and
  // lastValid of the transaction @x402/avm's own decodeTransaction yields.
  const railSender = (t) => { try { const x = algosdk.decodeSignedTransaction(railDecode(t)); return x.txn.sender.toString(); } catch { return null; } };
  const railLastValid = (t) => { try { return String(algosdk.decodeSignedTransaction(railDecode(t)).txn.lastValid); } catch { return null; } };
  ok(railSender(shifted) === addr && !base64BytesOf(shifted).equals(base64BytesOf(signed)), "control: the rail settles the real transaction for the shifted spelling, which the low-byte reader reads as other bytes (the reviewer's exploit)");
  const p1 = await nonEvmPayerFromRequest(reqWith(pay(signed))), p3 = await nonEvmPayerFromRequest(reqWith(pay(shifted)));
  ok(p1 === `avm:${addr}` && p3 === `avm:${railSender(shifted)}`, `non-evm-payer: the shifted spelling names the signer the rail settles (${p3 === p1 ? "same" : `got ${p3}`})`);
  const s3 = await nonEvmScreenAddressesFromRequest(reqWith(pay(shifted)));
  ok(JSON.stringify(s3) === JSON.stringify([addr]), "non-evm-payer: the shifted spelling screens the signer the rail settles");
  const l1 = lastValidFromPayload(pay(signed)), l3 = lastValidFromPayload(pay(shifted));
  ok(String(l1) === "1100" && String(l3) === railLastValid(shifted), `avm-validity: the shifted spelling reads the lastValid the rail settles (${l1}, ${l3})`);
  // The all-high spelling decodes to nothing for the rail: the readers read nothing either.
  ok(railSender(spelled) === null && (await nonEvmPayerFromRequest(reqWith(pay(spelled)))) === null && lastValidFromPayload(pay(spelled)) === null, "Algorand: a spelling the rail decodes to nothing names no payer and no expiry here");
  const e2 = await paymentExpiryOf({ requirements: { network: ALGO }, paymentPayload: pay(signed) });
  ok(e2?.lastValidRound === "1100", `payments paymentExpiryOf: the Algorand payment reads its round (${JSON.stringify(e2)})`);
  real.algorand = { signed, spelled, shifted, pay, addr };
}

// --- Stellar -------------------------------------------------------------------
{
  const NETP = sdk.Networks.PUBLIC;
  const SAC = new sdk.Asset("USDC", "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN").contractId(NETP);
  const from = sdk.Keypair.random().publicKey();
  const payTo = sdk.Keypair.random().publicKey();
  const args = [new sdk.Address(from).toScVal(), new sdk.Address(payTo).toScVal(), sdk.nativeToScVal(1000n, { type: "i128" })];
  const call = new sdk.xdr.InvokeContractArgs({ contractAddress: new sdk.Address(SAC).toScAddress(), functionName: "transfer", args });
  const entry = new sdk.xdr.SorobanAuthorizationEntry({
    credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsAddress(new sdk.xdr.SorobanAddressCredentials({ address: new sdk.Address(from).toScAddress(), nonce: sdk.xdr.Int64.fromString("7"), signatureExpirationLedger: 55555, signature: sdk.xdr.ScVal.scvVoid() })),
    rootInvocation: new sdk.xdr.SorobanAuthorizedInvocation({ function: sdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [] }),
  });
  const xdr = new sdk.TransactionBuilder(new sdk.Account(sdk.Keypair.random().publicKey(), "1"), { fee: "100", networkPassphrase: NETP })
    .addOperation(sdk.Operation.invokeContractFunction({ contract: SAC, function: "transfer", args, auth: [entry] })).setTimeout(300).build().toXDR();
  const spelled = lowByte(xdr);
  ok(spelled !== xdr && base64BytesOf(spelled).equals(base64BytesOf(xdr)), "Stellar: the second spelling is other text with the same bytes");
  const pay = (t) => ({ x402Version: 2, accepted: { network: "stellar:pubnet" }, payload: { transaction: t } });
  ok(passesIntake(pay(xdr)), "Stellar: control: the canonical payment passes intake untouched");
  ok(refusedAtIntake(pay(spelled)) && refusedAtIntake(pay(oneHigh(xdr))), "Stellar: both second spellings are refused at intake (transaction-encoding), before any verify");
  let railRefuses = false;
  try { sdk.xdr.TransactionEnvelope.fromXDR(spelled, "base64"); } catch { railRefuses = true; }
  ok(railRefuses, "control: the Stellar rail's own reader (stellar-sdk 17) refuses the second spelling too");
  const [k1, k2] = [await paymentReplayKeyAsync(reqWith(pay(xdr))), await paymentReplayKeyAsync(reqWith(pay(spelled)))];
  ok(String(k1).startsWith("s2:") && identityOf(k1) === identityOf(k2), `Stellar: control: the replay key names one identity for both spellings (${identityOf(k1).slice(0, 12)})`);
  const e1 = await paymentExpiryOf({ requirements: { network: "stellar:pubnet" }, paymentPayload: pay(xdr) });
  const e2 = await paymentExpiryOf({ requirements: { network: "stellar:pubnet" }, paymentPayload: pay(spelled) });
  ok(e1?.expirationLedger === "55555" && e2?.expirationLedger === "55555", `payments paymentExpiryOf: both Stellar spellings read one expiry (${JSON.stringify(e1)}, ${JSON.stringify(e2)})`);
  const rq = { scheme: "exact", network: "stellar:pubnet", asset: SAC, amount: "1000", payTo };
  const f1 = payerOfPayload(pay(xdr), rq), f2 = payerOfPayload(pay(spelled), rq);
  ok(f1 === from && f2 === from, `facilitator payerOfPayload: both spellings name the one payer (${f2 === from ? "same" : `got ${f2}`})`);
  ok(payerOfPayload(pay("ŁŁ"), rq) === null && payerOfPayload(pay(""), rq) === null, "facilitator payerOfPayload: a spelling of nothing names no payer");
}

// --- Guard: who decodes how ----------------------------------------------------
{
  const own = /Buffer\.from\([^)]*["']base64(url)?["']\s*\)|fromXdr\([^)]*["']base64["']\s*\)/;
  // The replay-family readers decode through base64BytesOf only.
  for (const f of ["src/svm-payer.js", "src/replay-guard.js", "src/idempotency.js", "facilitator/settle-deadline.js"]) ok(!own.test(read(f)), `${f}: no base64 decode of its own (it reads through base64BytesOf)`);
  // The Algorand payer and expiry readers decode exactly as the rail does.
  const railExpr = /new Uint8Array\(Buffer\.from\((\w+), "base64"\)\)/;
  ok(railExpr.test(railDecode.toString()), "control: @x402/avm decodeTransaction is new Uint8Array(Buffer.from(text, \"base64\"))");
  const nep = read("src/non-evm-payer.js");
  const avmFn = nep.slice(nep.indexOf("export async function avmSender"), nep.indexOf("async function stellarFrom"));
  ok(railExpr.test(avmFn) && !avmFn.includes("base64BytesOf("), "non-evm-payer avmSender decodes as @x402/avm does");
  ok(!own.test(nep.replace(avmFn, "")), "non-evm-payer: no other base64 decode of its own");
  const av = read("src/avm-validity.js");
  const lvFn = av.slice(av.indexOf("export function lastValidFromPayload"), av.indexOf("export function checkAvmValidity"));
  ok(railExpr.test(lvFn) && !lvFn.includes("base64BytesOf("), "avm-validity lastValidFromPayload decodes as @x402/avm does");
  const ph = read("src/payment-header.js");
  const canon = ph.slice(ph.indexOf("export function canonicalizePaymentHeaders"));
  ok(/transactionEncodingFault\(payload\)/.test(canon) && /if \(!payload \|\| fault\)/.test(canon), "intake refuses on transactionEncodingFault before any header is passed on");
  const pay = read("src/payments.js");
  const life = readFileSync(new URL("../src/stellar-validity.js", import.meta.url), "utf8");
  const fn = life.slice(life.indexOf("async function stellarAuthExpiryLedgersOf"), life.indexOf("async function stellarAuthExpiryLedgersOf") + 1500);
  ok(fn.includes("base64BytesOf(xdr)") && !own.test(fn), "stellar-validity.js stellarAuthExpiryLedgersOf reads through base64BytesOf");
  const dock = read("Dockerfile.facilitator"), pkg = JSON.parse(read("facilitator/package.json"));
  ok(/COPY [^\n]*facilitator\/base64-bytes\.js/.test(dock) && pkg.files.includes("base64-bytes.js"), "the facilitator image and package carry base64-bytes.js");
}

Buffer.from = nodeFrom;

// --- The real decoder of the Node this runs on (CI runs .nvmrc's 24.24.0) --------
{
  const { signed, spelled, shifted, pay, addr } = real.algorand;
  const railSender = (t) => { try { return algosdk.decodeSignedTransaction(railDecode(t)).txn.sender.toString(); } catch { return null; } };
  const railLastValid = (t) => { try { return String(algosdk.decodeSignedTransaction(railDecode(t)).txn.lastValid); } catch { return null; } };
  for (const [label, t] of [["canonical", signed], ["all-high", spelled], ["shifted", shifted]]) {
    const p = await nonEvmPayerFromRequest(reqWith(pay(t)));
    const rs = railSender(t);
    ok(p === (rs ? `avm:${rs}` : null), `real decoder (Node ${process.versions.node}): avmSender reads what the rail reads for the ${label} spelling (${p}, rail ${rs})`);
    const lv = lastValidFromPayload(pay(t));
    ok((lv == null ? null : String(lv)) === railLastValid(t), `real decoder (Node ${process.versions.node}): lastValidFromPayload reads what the rail reads for the ${label} spelling`);
  }
  ok(railSender(signed) === addr, "real decoder: control: the canonical spelling names its signer");
  ok(refusedAtIntake(pay(spelled)) && refusedAtIntake(pay(shifted)) && passesIntake(pay(signed)), "real decoder: intake refuses both second spellings and passes the canonical one");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

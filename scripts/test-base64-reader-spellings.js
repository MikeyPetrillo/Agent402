// Every reader of a buyer's encoded transaction reads the bytes the replay key
// reads (src/base64-bytes.js base64BytesOf), so two spellings of one payment
// name one payer, one expiry and one replay identity. Node's base64 decoder
// changed in 24.24.0 (the .nvmrc version): a UTF-16 code unit past 0xFF is
// skipped where earlier versions read its low byte, so a reader that calls
// Buffer.from(text, "base64") itself and the replay key (which reads the low
// byte on every Node) disagree about a spelling with such a character. This
// suite runs that decoder on any Node (installed below), and covers:
//   - src/non-evm-payer.js avmSender (the Algorand payer key and screen list),
//   - src/avm-validity.js lastValidFromPayload (an Algorand payment's expiry),
//   - src/payments.js paymentExpiryOf on Stellar (the signed entries' expiry),
//   - facilitator/settle-deadline.js payerOfPayload (the facilitator's payer),
// each against the replay key for the same two spellings, plus a guard that the
// transaction readers call no base64 decoder of their own and that the
// facilitator's copy of the reader is the server's function, character for character.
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

const { base64BytesOf } = await import("../src/base64-bytes.js");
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
const reqWith = (payload) => {
  const v = nodeFrom(JSON.stringify(payload)).toString("base64");
  return { header: (n) => (n === "x-payment" ? v : undefined), headers: { "x-payment": v } };
};
// The replay key's identity part (its legacy tail hashes the header's own text).
const identityOf = (k) => String(k || "").split(":").slice(0, 2).join(":");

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
  const [k1, k2] = [await paymentReplayKeyAsync(reqWith(pay(signed))), await paymentReplayKeyAsync(reqWith(pay(spelled)))];
  ok(k1 && identityOf(k1) === identityOf(k2), `Algorand: control: the replay key names one identity for both spellings (${identityOf(k1).slice(0, 12)})`);
  const p1 = await nonEvmPayerFromRequest(reqWith(pay(signed))), p2 = await nonEvmPayerFromRequest(reqWith(pay(spelled)));
  ok(p1 === `avm:${addr}` && p2 === p1, `non-evm-payer: both spellings name the one signer (${p2 === p1 ? "same" : `got ${p2}`})`);
  const s2 = await nonEvmScreenAddressesFromRequest(reqWith(pay(spelled)));
  ok(JSON.stringify(s2) === JSON.stringify([addr]), "non-evm-payer: the second spelling screens the one signer");
  const l1 = lastValidFromPayload(pay(signed)), l2 = lastValidFromPayload(pay(spelled));
  ok(String(l1) === "1100" && String(l2) === "1100", `avm-validity: both spellings read one lastValid (${l1}, ${l2})`);
  const e2 = await paymentExpiryOf({ requirements: { network: ALGO }, paymentPayload: pay(spelled) });
  ok(e2?.lastValidRound === "1100", `payments paymentExpiryOf: the second Algorand spelling reads the round (${JSON.stringify(e2)})`);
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

// --- Guard: the transaction readers decode through base64BytesOf only -----------
{
  const files = ["src/non-evm-payer.js", "src/avm-validity.js", "src/svm-payer.js", "src/replay-guard.js", "src/idempotency.js", "facilitator/settle-deadline.js"];
  const own = /Buffer\.from\([^)]*["']base64(url)?["']\s*\)|fromXdr\([^)]*["']base64["']\s*\)/;
  for (const f of files) ok(!own.test(read(f)), `${f}: no base64 decode of its own (it reads through base64BytesOf)`);
  const pay = read("src/payments.js");
  const fn = pay.slice(pay.indexOf("async function stellarAuthExpiryLedgerOf"), pay.indexOf("async function stellarAuthExpiryLedgerOf") + 1500);
  ok(fn.includes("base64BytesOf(xdr)") && !own.test(fn), "payments.js stellarAuthExpiryLedgerOf reads through base64BytesOf");
  const dock = read("Dockerfile.facilitator"), pkg = JSON.parse(read("facilitator/package.json"));
  ok(/COPY [^\n]*facilitator\/base64-bytes\.js/.test(dock) && pkg.files.includes("base64-bytes.js"), "the facilitator image and package carry base64-bytes.js");
}

Buffer.from = nodeFrom;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

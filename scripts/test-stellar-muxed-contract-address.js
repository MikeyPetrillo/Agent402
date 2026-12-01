// A Stellar muxed contract address (strkey "W...", 69 characters: a contract
// with a 64-bit id) as a payer, a payee and a receipt's payer. Every reader
// here either refuses it cleanly (no payer named, no wallet kind, not a
// payTo) or carries it exactly as written. None ever case-folds it: a strkey
// is case-sensitive, so a folded one names nothing.
//
// Offline: addresses are built with the installed Stellar SDK, transactions
// are built and read locally, nothing is sent.
//
//   node scripts/test-stellar-muxed-contract-address.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import * as sdk from "@stellar/stellar-sdk";
import { nonEvmPayerFromRequest, nonEvmScreenAddressesFromRequest } from "../src/non-evm-payer.js";
import { normalizePayerAddress, payerFromPaymentResponse } from "../src/payer.js";
import { walletKind } from "../src/subject-wallet.js";
import { refusalPayerOf } from "../src/payment-refusals.js";
import { settlePayerOf, stellarSignedPaymentOf } from "../src/stellar-confirm.js";
import { payerOfPayload } from "../facilitator/settle-deadline.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- the addresses ----
const contractBytes = Buffer.alloc(32, 7);
const C = sdk.StrKey.encodeContract(contractBytes);
const W = sdk.StrKey.encodeMuxedContract(Buffer.concat([contractBytes, Buffer.from([0, 0, 0, 0, 0, 0, 0x30, 0x39])]));
const G = sdk.Keypair.random().publicKey();
const PAY_TO = sdk.Keypair.random().publicKey();
const ASSET = sdk.StrKey.encodeContract(Buffer.alloc(32, 9));
ok(/^W[A-Z2-7]{68}$/.test(W) && sdk.StrKey.isValidMuxedContract(W) && !sdk.StrKey.isValidContract(W) && !sdk.StrKey.isValidEd25519PublicKey(W), `control: the fixture is a valid muxed contract address, 69 characters from W (${W.slice(0, 6)}...)`);
ok(new sdk.Address(W).toString() === W && sdk.scValToNative(new sdk.Address(W).toScVal()) === W, "control: the SDK carries it through an address value unchanged");
const folded = W.toLowerCase();
ok(folded !== W && !sdk.StrKey.isValidMuxedContract(folded), "control: the lowercased text is not an address at all");

// ---- a transfer whose `from` (or `to`) is the muxed contract ----
const transferXdr = (from, to) => new sdk.TransactionBuilder(new sdk.Account(sdk.Keypair.random().publicKey(), "1"), { fee: "100", networkPassphrase: sdk.Networks.PUBLIC })
  .addOperation(sdk.Operation.invokeContractFunction({ contract: ASSET, function: "transfer", args: [new sdk.Address(from).toScVal(), new sdk.Address(to).toScVal(), sdk.nativeToScVal(1000n, { type: "i128" })] }))
  .setTimeout(300).build().toXDR();
const reqWith = (payload) => { const v = Buffer.from(JSON.stringify(payload)).toString("base64"); return { header: (n) => (n === "x-payment" ? v : undefined), headers: { "x-payment": v } }; };
const paymentOf = (from, to = PAY_TO) => ({ x402Version: 2, accepted: { scheme: "exact", network: "stellar:pubnet", asset: ASSET, amount: "1000", payTo: to }, payload: { transaction: transferXdr(from, to) } });
const requirements = { scheme: "exact", network: "stellar:pubnet", asset: ASSET, amount: "1000", payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } };

// Controls first: the readers do read an account and a contract payer.
for (const [what, from] of [["an account (G)", G], ["a contract (C)", C]]) {
  const p = paymentOf(from);
  ok(await nonEvmPayerFromRequest(reqWith(p)) === `stellar:${from}`, `control: ${what} payer is named by the server, exactly as written`);
  ok(JSON.stringify(await nonEvmScreenAddressesFromRequest(reqWith(p))) === JSON.stringify([from]), `control: ${what} payer is the address the screen reads`);
  ok(payerOfPayload(p, requirements) === from, `control: ${what} payer is the payer the facilitator's offline read names`);
}

// The muxed contract as the transfer's `from`.
{
  const p = paymentOf(W);
  const key = await nonEvmPayerFromRequest(reqWith(p));
  ok(key === null, `the server names no payer for a muxed contract \`from\` (got ${key})`);
  ok(await nonEvmScreenAddressesFromRequest(reqWith(p)) === null, "and reads no screen address from it (an unreadable signer, by the screen's own rule)");
  const fac = payerOfPayload(p, requirements);
  ok(fac === W, `the facilitator's offline read carries it exactly as written (got ${String(fac).slice(0, 12)}...)`);
  ok(fac !== folded && fac !== W.toUpperCase().toLowerCase(), "never case-folded");
}
// The muxed contract as the transfer's `to`: the payer is still the `from`.
{
  const p = paymentOf(G, W);
  ok(await nonEvmPayerFromRequest(reqWith(p)) === `stellar:${G}`, "a muxed contract `to` leaves the payer the transfer's `from`");
  const signed = await stellarSignedPaymentOf(p, { ...requirements, payTo: W }).catch(() => "threw");
  ok(signed === null, `a payment whose payTo is a muxed contract is not read as a signed payment to an account (got ${JSON.stringify(signed)})`);
}

// ---- the address as text, at each reader that takes one ----
for (const [what, value] of [["the muxed contract", W], ["its lowercased text", folded], ["with spaces around it", ` ${W} `]]) {
  ok(normalizePayerAddress(value) === null, `normalizePayerAddress: ${what} is not a payer this server attributes`);
  ok(walletKind(value) === null, `walletKind: ${what} is no wallet kind`);
  ok(refusalPayerOf(value) === null, `refusalPayerOf: ${what} is not stored as a payer`);
  const receipt = Buffer.from(JSON.stringify({ success: true, payer: value, network: "stellar:pubnet", transaction: "ab".repeat(32) })).toString("base64");
  ok(payerFromPaymentResponse(receipt) === null, `payerFromPaymentResponse: a receipt naming ${what} attributes nobody`);
}
// What each reader does return is the text it was given, never a folded one.
for (const [name, read] of [["normalizePayerAddress", normalizePayerAddress], ["refusalPayerOf", refusalPayerOf]]) {
  ok(read(G) === G && read(G.toLowerCase()) === null, `control: ${name} returns an account address exactly, and refuses its lowercased text`);
}
ok(walletKind(G) === "stellar" && walletKind(G.toLowerCase()) === null, "control: walletKind reads an account address, not its lowercased text");
ok(settlePayerOf({ payer: W }) === W && settlePayerOf({ payer: ` ${W} ` }) === W && settlePayerOf({ payer: folded }) === folded, "settlePayerOf hands a facilitator's payer on as written (trimmed, never folded)");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

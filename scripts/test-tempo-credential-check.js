// payTempo checks what the minted credential carries before sending it: one
// USDC.e transfer of exactly the capped quote to the checked recipient. A
// credential that says anything else is refused with nothing sent (the stub
// seller never sees a paid request) and nothing committed. Offline: a stub
// seller on port 0 and locally signed credentials; nothing is broadcast.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
import { mintTempoTestCredential, tempoTransferCall } from "./lib/tempo-test-credential.js";
import { createServer } from "node:http";
import { Challenge } from "mppx";
import { encodeFunctionData } from "viem";
import { Abis } from "viem/tempo";
import { payTempo, credentialPaymentRefusal, TEMPO_USDC } from "../src/tempo-buyer.js";
(await import("../src/x402-buyer.js")).__setBuyerAddressGuardForTest(false); // this suite's seller is a local stub
import { __seedPayoutListForTests } from "../src/tools/sanctions-kit.js";
import { tempoCappedChargeOptions, TEMPO_SCRIPT_MAX_AMOUNT } from "./lib/buyer-guard.js";
__seedPayoutListForTests();

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exit(1); } };
const origWarn = console.warn;
console.warn = () => {};

const RECIPIENT = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const QUOTE = "2000";
let paidHits = 0;
const challengeHeader = () => Challenge.serialize(Challenge.from({
  realm: "seller.test", method: "tempo", intent: "charge", expires: new Date(Date.now() + 60_000),
  request: { amount: QUOTE, currency: TEMPO_USDC, recipient: RECIPIENT, methodDetails: { chainId: 4217 } }, secretKey: "seller-secret",
}));
const seller = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (/^Payment /.test(req.headers.authorization || "")) {
      paidHits++;
      res.writeHead(200, { "content-type": "application/json", "payment-receipt": Buffer.from(JSON.stringify({ method: "tempo", status: "success", reference: "0xfeed", timestamp: new Date().toISOString() })).toString("base64url") });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(402, { "www-authenticate": challengeHeader() });
    res.end("{}");
  });
});
await new Promise((r) => seller.listen(0, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${seller.address().port}/v1/scrape`;
const buy = (createCredential) => payTempo(URL_, { method: "POST", body: {}, maxAtomic: 5000n, createCredential, proof: async () => ({ count: 4000, payers: 50 }) }).then((r) => ({ r }), (e) => ({ e }));

try {
  // CONTROL: a credential that carries the checked payment is sent and paid.
  {
    const before = paidHits;
    const { r, e } = await buy(async (res402) => mintTempoTestCredential(res402));
    ok(!e && r?.result?.ok === true && paidHits === before + 1, `CONTROL: a credential moving the quote to the recipient is sent (${e?.message || "paid"})`);
    const plain = await buy(async (res402) => mintTempoTestCredential(res402, { override: { calls: [{ to: TEMPO_USDC, data: encodeFunctionData({ abi: Abis.tip20, functionName: "transfer", args: [RECIPIENT, BigInt(QUOTE)] }) }] } }));
    ok(!plain.e && paidHits === before + 2, "CONTROL: a plain transfer (no memo) of the quote is sent too");
  }

  const refused = async (label, override, re) => {
    const before = paidHits;
    const { e } = await buy(async (res402) => typeof override === "function" ? override(res402) : mintTempoTestCredential(res402, { override }));
    ok(e && e.refused === true && e.statusCode === 502, `${label} -> refused (${String(e?.message).slice(0, 110)})`);
    ok(re.test(String(e?.message)), `${label} -> the refusal names why`);
    ok(paidHits === before, `${label} -> nothing was sent to the seller`);
    ok(e?.committed !== true && e?.signedUsd === undefined, `${label} -> nothing is booked as spent`);
  };
  await refused("a credential moving more than the capped quote", { amount: "4000" }, /moves 0\.004 USDC, not the capped quote 0\.002/);
  await refused("a credential moving less than the quote", { amount: "1999" }, /not the capped quote/);
  await refused("a credential paying another recipient", { recipient: OTHER }, /another recipient/);
  await refused("a credential paying in another token", { token: "0x20c0000000000000000000000000000000000000" }, /not in USDC\.e/);
  await refused("a credential with a second transfer", { calls: [tempoTransferCall({ recipient: RECIPIENT, amount: QUOTE }), tempoTransferCall({ recipient: OTHER, amount: "1" })] }, /2 calls, not one transfer/);
  await refused("a credential whose call is an approve", { calls: [{ to: TEMPO_USDC, data: encodeFunctionData({ abi: Abis.tip20, functionName: "approve", args: [OTHER, 10n ** 12n] }) }] }, /approve, not a transfer/);
  await refused("a credential with native value on its call", { calls: [{ ...tempoTransferCall({ recipient: RECIPIENT, amount: QUOTE }), value: 1n }] }, /native value/);
  await refused("a credential that does not decode", async () => "Payment ZmFrZQ", /does not decode/);
} finally {
  seller.close();
  console.warn = origWarn;
}

// The pure check, on its own.
{
  const res402 = new Response(null, { status: 402, headers: { "www-authenticate": challengeHeader() } });
  const good = mintTempoTestCredential(res402);
  ok(await credentialPaymentRefusal(good, { amountAtomic: 2000n, recipient: RECIPIENT.toUpperCase().replace("0X", "0x") }) === null, "the recipient compares case-blind (EVM hex)");
  ok(typeof await credentialPaymentRefusal(good, { amountAtomic: 2001n, recipient: RECIPIENT }) === "string", "one base unit off is a refusal");
}

// Our own paying scripts (the canary's mpp-tempo leg, the volume runner) sign
// tempo/charge under the per-call ceiling: mppx refuses a dearer challenge
// when choosing it and again before any signing (and before any RPC).
{
  const { tempo } = await import("mppx/client");
  const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
  const opts = tempoCappedChargeOptions({ autoSwap: true });
  ok(opts.maxAmount === TEMPO_SCRIPT_MAX_AMOUNT && opts.decimals === 6 && opts.autoSwap?.maxAmountIn === 10_000n, "the scripts' ceiling is the canary's MPP figure, and the swap input is held to it");
  const method = tempo.charge({ account: privateKeyToAccount(generatePrivateKey()), ...opts, getClient: () => { throw new Error("no RPC in this suite"); } });
  const challengeFor = (amount, currency = TEMPO_USDC) => ({ request: { amount, currency, recipient: RECIPIENT, methodDetails: { chainId: 4217 } } });
  ok(method.canHandleChallenge({ challenge: challengeFor("1000") }) === true, "a list-price challenge ($0.001) is payable");
  ok(method.canHandleChallenge({ challenge: challengeFor("10000") }) === true, "the ceiling itself is payable");
  ok(method.canHandleChallenge({ challenge: challengeFor("10001") }) === false, "one base unit over the ceiling is skipped");
  ok(method.canHandleChallenge({ challenge: challengeFor("1000", "0x20c0000000000000000000000000000000000000") }) === true, "a PathUSD challenge is payable under the same ceiling");
  ok(method.canHandleChallenge({ challenge: challengeFor("1000", "0x" + "7".repeat(40)) }) === false, "a challenge in another currency is skipped");
  let refusedErr = null;
  try { await method.createCredential({ challenge: { ...challengeFor("500000"), id: "x", realm: "r", method: "tempo", intent: "charge" }, context: {} }); } catch (e) { refusedErr = e; }
  ok(refusedErr && !/no RPC in this suite/.test(String(refusedErr.message)), `a dear challenge is refused before any client or signing work (${String(refusedErr?.message).slice(0, 80)})`);
  const { readFileSync } = await import("node:fs");
  for (const f of ["scripts/paid-canary.js", "scripts/tempo-volume.js"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    const builds = src.match(/\b(?:mppTempo|tempo)\.charge\(\{[^)]*\}\)/g) || [];
    ok(builds.length > 0 && builds.every((b) => /\.\.\.tempoCappedChargeOptions\(/.test(b)), `${f}: every tempo/charge client it builds signs under the ceiling (${builds.length} found)`);
  }
}
// What buyers send is read in every spelling clients in use write (padded or
// standard base64, a tab after the scheme): mppx's own deserialize, strict
// since 0.23.2, would refuse a good payment. No gate reads one with it.
{
  const { Credential, Receipt } = await import("mppx");
  const { readCredential, readReceipt } = await import("../src/mpp-credential.js");
  const { readFileSync, readdirSync } = await import("node:fs");
  const ch = Challenge.from({ id: "x", realm: "r", method: "tempo", intent: "charge", request: { amount: "1", currency: TEMPO_USDC, recipient: RECIPIENT, description: "\u00fc~~~???>>>" } });
  const sent = Credential.serialize(Credential.from({ challenge: ch, payload: { type: "transaction", signature: "0x76~~??>>" } }));
  const b = sent.slice("Payment ".length), std = Buffer.from(b, "base64url").toString("base64");
  const spellings = [sent, `Payment ${std}`, `payment ${b}`, `Payment\t${b}`, `Payment   ${b}${"=".repeat((4 - (b.length % 4)) % 4)}`];
  ok(std !== b && spellings.every((a) => JSON.stringify(readCredential(a)) === JSON.stringify(Credential.deserialize(sent))), "a credential reads the same padded, in standard base64, after a tab and canonical");
  const { mppCredentialIntake } = await import("../src/mpp-credential.js");
  const taken = (authorization) => { const req = { headers: { authorization } }; mppCredentialIntake()(req, {}, () => {}); return req.headers.authorization; };
  ok([...spellings, `${sent}, x=1`, `Payment ${std}, x="a, b"`, `${sent}, Basic abc`, `Payment ${std}, Bearer t`].every((a) => taken(a) === sent) && ["Payment !!!", "Bearer a402_x", "L402 a:b", undefined].every((a) => taken(a) === a), "the intake writes every spelling as the one credential in it, and leaves any other header as sent");
  const srv = serverSource(), at = srv.indexOf("app.use(mppCredentialIntake());");
  ok(at > 0 && ["app.use(tempoGate)", "app.use(createIdempotency(", "REFUSED_CREDENTIALS.middleware("].every((g) => srv.indexOf(g) > at), "it runs before the gates, the kept answers and the refusal record");
  ok(["Payment !!!", "Payment ", "Bearer x", "", undefined].every((a) => { try { readCredential(a); return false; } catch { return true; } }), "what is not a credential still throws");
  const rc = Receipt.serialize(Receipt.from({ method: "tempo", status: "success", reference: "0x1", timestamp: new Date().toISOString() }));
  ok([rc, Buffer.from(rc, "base64url").toString("base64")].every((r) => readReceipt(r).reference === "0x1"), "a seller's receipt reads padded or not");
  const strict = readdirSync(new URL("../src/", import.meta.url)).filter((f) => f.endsWith(".js") && !["mpp-credential.js", "tempo-buyer.js"].includes(f) && /\bCredential\.deserialize\(/.test(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8")));
  ok(strict.length === 0, `no gate reads a buyer's credential with the strict reader (${strict.join(", ") || "none"})`);
}
console.log(`\n${pass} checks passed`);
process.exit(0);

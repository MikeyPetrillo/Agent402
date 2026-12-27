// MPP interop: our MPP buyer (payTempo, src/tempo-buyer.js, the router's
// Tempo leg) pays a seller built with the REFERENCE MPP server (mppx/server,
// Mppx.create + tempo.charge, the implementation outside sellers run), not a
// stub of our own. Offline and spending nothing: the seller is on port 0, the
// credential is signed locally with a throwaway key, and the seller's chain
// client is a local JSON-RPC answer, so nothing is broadcast to Tempo.
//
// What the reference seller checks on its own, here, before it serves:
//   * its challenge's HMAC binding (secretKey) and expiry;
//   * the credential's transaction: one USDC.e transfer of exactly the
//     challenge amount to the challenge recipient, on Tempo mainnet;
//   * replay: the same signed transaction sent twice is refused the second
//     time (its store), and our buyer surfaces that as a failed purchase.
// What our buyer checks on the reference seller's 402 before signing: the
// asset pin (USDC.e), the chain, the margin ceiling against the live quote.
//
// The live leg (paying an outside MPP seller whose ownership is confirmed
// from public sources) is not run here: no seller's ownership could be
// confirmed from public sources, and no live payment is made by a suite.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { Store } from "mppx";
import { Mppx, tempo } from "mppx/server";
import { createClient, custom, keccak256 } from "viem";
import { tempo as tempoChain } from "viem/chains";
import { mintTempoTestCredential } from "./lib/tempo-test-credential.js";
import { payTempo, TEMPO_USDC, TEMPO_CHAIN_ID } from "../src/tempo-buyer.js";
(await import("../src/x402-buyer.js")).__setBuyerAddressGuardForTest(false); // this suite's seller is a local server
import { __seedPayoutListForTests } from "../src/tools/sanctions-kit.js";
__seedPayoutListForTests();

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exit(1); } };
const origWarn = console.warn;
console.warn = () => {}; // mppx warns that a memory store is one instance only

const RECIPIENT = "0x1111111111111111111111111111111111111111";
const PRICE_ATOMIC = "2000"; // $0.002 in USDC.e base units
const SECRET = "reference-seller-secret-0123456789abcdef";

// The seller's chain: a local JSON-RPC answer. The pre-broadcast simulation
// (eth_call) passes; the broadcast returns the transaction's own hash, which
// mppx checks against the signed transaction it decoded.
const rpcSeen = [];
const transport = custom({
  async request({ method, params }) {
    rpcSeen.push(method);
    if (method === "eth_chainId") return `0x${TEMPO_CHAIN_ID.toString(16)}`;
    if (method === "eth_call") return "0x";
    if (method === "eth_estimateGas") return "0x186a0";
    if (method === "eth_sendRawTransaction") return keccak256(params[0]);
    // mppx 0.24.1 on reads the chain for the transaction before it sends it
    // (one already there is refused as replayed); this one is not there yet.
    if (method === "eth_getTransactionReceipt" || method === "eth_getTransactionByHash") return null;
    throw new Error(`unexpected RPC method ${method}`);
  },
});
const sellerClient = createClient({ chain: tempoChain, transport });

const mppx = Mppx.create({
  methods: [tempo.charge({
    recipient: RECIPIENT,
    currencies: [TEMPO_USDC],
    store: Store.memory(),
    waitForConfirmation: false,
    getClient: () => sellerClient,
  })],
  secretKey: SECRET,
});

let served = 0;
const seller = createServer(async (req, res) => {
  try {
    const result = await Mppx.toNodeListener(mppx.charge({ amount: "0.002" }))(req, res);
    if (result.status === 402) return;
    served++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ answer: "paid content", n: served }));
  } catch (e) {
    // The detail goes to this run's log; the buyer reads a fixed word.
    console.error("reference seller error:", e);
    if (!res.headersSent) { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "seller_error" })); }
  }
});
await new Promise((r) => seller.listen(0, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${seller.address().port}/v1/answer`;
const proofOk = async () => ({ count: 4000, payers: 50 });

try {
  // 1. The reference seller's unpaid answer is a challenge our buyer reads.
  {
    const bare = await fetch(URL_);
    ok(bare.status === 402 && /^Payment /.test(bare.headers.get("www-authenticate") || ""), "reference seller answers 402 with a Payment challenge");
    const { Challenge } = await import("mppx");
    const [ch] = Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": bare.headers.get("www-authenticate") }));
    ok(ch.method === "tempo" && ch.intent === "charge" && ch.request.amount === PRICE_ATOMIC && String(ch.request.currency).toLowerCase() === TEMPO_USDC.toLowerCase(), `its challenge is tempo/charge for ${PRICE_ATOMIC} base units of USDC.e`);
    ok(Challenge.verify(ch, { secretKey: SECRET }), "the challenge is HMAC-bound to the seller's secret");
  }

  // 2. CONTROL: our buyer pays it; the reference seller verifies and serves.
  let sentCredential = null;
  const mint = (res402) => { sentCredential = mintTempoTestCredential(res402); return sentCredential; };
  {
    const before = served;
    const r = await payTempo(URL_, { method: "POST", body: { q: "x" }, maxAtomic: 5000n, createCredential: mint, proof: proofOk, onSigned: () => null });
    ok(served === before + 1, "the reference seller served the paid request");
    ok(r.result && /paid content/.test(JSON.stringify(r.result)), "our buyer relays the seller's body");
    const { Credential } = await import("mppx");
    const signedTx = Credential.deserialize(sentCredential).payload.signature;
    ok(r.receipt && r.receipt.wire === "mpp" && r.receipt.network === "eip155:4217" && String(r.receipt.transaction).toLowerCase() === keccak256(signedTx).toLowerCase(), `our buyer reads the reference seller's Payment-Receipt: the transaction it names is the one we signed (${String(r.receipt?.transaction).slice(0, 12)}...)`);
    ok(rpcSeen.includes("eth_sendRawTransaction"), "the seller verified the credential and broadcast it to its (local) chain client");
  }

  // 2b. The credential the buyer signs in production (defaultCredentialFactory:
  //     mppx's own client, tempo.charge in pull mode, the checked recipient
  //     expected), built here with a throwaway key and a local chain client:
  //     the reference seller serves it, and payTempo's signed-value check
  //     passes it. This is the shape outside sellers receive from us, so a
  //     seller-side rule change in mppx is met here before it is met live.
  {
    const { Mppx: ClientMppx, tempo: clientTempo } = await import("mppx/client");
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const acct = privateKeyToAccount(generatePrivateKey());
    const buyerRpc = [];
    const buyerClient = createClient({ chain: tempoChain, transport: custom({
      async request({ method }) {
        buyerRpc.push(method);
        if (method === "eth_chainId") return `0x${TEMPO_CHAIN_ID.toString(16)}`;
        if (method === "eth_call") return "0x";
        if (method === "eth_estimateGas") return "0x186a0";
        if (method === "eth_maxPriorityFeePerGas" || method === "eth_gasPrice") return "0x1";
        if (method === "eth_getBlockByNumber") return { number: "0x1", baseFeePerGas: "0x1", timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`, hash: "0x" + "ab".repeat(32) };
        if (method === "eth_getTransactionCount") return "0x0";
        throw new Error(`unexpected buyer RPC method ${method}`);
      },
    }) });
    const client = ClientMppx.create({ methods: [clientTempo.charge({ account: acct, mode: "pull", expectedRecipients: [RECIPIENT], getClient: () => buyerClient })], polyfill: false });
    let minted = null;
    const before = served;
    const r = await payTempo(URL_, { method: "POST", body: { q: "y" }, maxAtomic: 5000n, createCredential: async (res402) => (minted = await client.createCredential(res402)), proof: proofOk, onSigned: () => null });
    ok(minted && served === before + 1 && /paid content/.test(JSON.stringify(r.result)), "a credential from mppx's own client (the production factory's shape) is paid and served by the reference seller");
    const { Credential, Challenge } = await import("mppx");
    const { Attribution } = await import("mppx/tempo");
    const { TxEnvelopeTempo } = await import("ox/tempo");
    const { decodeFunctionData } = await import("viem");
    const { Abis } = await import("viem/tempo");
    const cred = Credential.deserialize(minted);
    const [call] = TxEnvelopeTempo.deserialize(cred.payload.signature).calls;
    const { functionName, args } = decodeFunctionData({ abi: Abis.tip20, data: call.data });
    ok(functionName === "transferWithMemo" && String(args[2]).toLowerCase() === Attribution.encode({ challengeId: cred.challenge.id, serverId: cred.challenge.realm }).toLowerCase() && Challenge.verify(cred.challenge, { secretKey: SECRET }), "its one transfer carries mppx's attribution memo bound to the seller's own challenge");
  }

  // 2c. The rule the seller added in mppx 0.22.4: an unsponsored pull
  //     credential whose transfer carries no attribution memo bound to the
  //     challenge is refused. Our buyer reports it as a failed purchase that
  //     stays booked against the wallet (committed, at the signed amount):
  //     the credential was handed over, and nothing here proves it unused.
  {
    const before = served;
    let err = null;
    try {
      await payTempo(URL_, { method: "POST", body: {}, maxAtomic: 5000n, createCredential: (res402) => mintTempoTestCredential(res402, { override: { memo: "0x" + "00".repeat(32) } }), proof: proofOk, onSigned: () => null });
    } catch (e) { err = e; }
    ok(served === before && err && err.statusCode === 502 && err.committed === true && err.signedUsd === 0.002, `a credential without the challenge-bound memo is refused by the seller and kept committed at its signed amount (${err?.statusCode}, committed ${err?.committed}, ${err?.signedUsd})`);
  }

  // 3. The same signed transaction again: the reference seller's replay store refuses it.
  {
    const before = served;
    const replay = () => sentCredential;
    let err = null;
    try { await payTempo(URL_, { method: "POST", body: { q: "x" }, maxAtomic: 5000n, createCredential: replay, proof: proofOk, onSigned: () => null }); } catch (e) { err = e; }
    ok(served === before, "a replayed credential is not served");
    ok(err && Number(err.statusCode) >= 400, `our buyer reports the refused replay as a failed purchase (${err?.statusCode}: ${String(err?.message).slice(0, 80)})`);
  }

  // 4. A credential for less than the quote: the reference seller refuses it.
  {
    const before = served;
    let err = null;
    try {
      await payTempo(URL_, { method: "POST", body: {}, maxAtomic: 5000n, createCredential: (res402) => mintTempoTestCredential(res402, { override: { amount: "1000" } }), proof: proofOk, onSigned: () => null });
    } catch (e) { err = e; }
    ok(served === before && err, `an underpaying credential is refused before it reaches the seller or by the seller (${err?.statusCode})`);
  }

  // 5. Our margin ceiling holds against the reference seller's live quote: nothing is signed.
  {
    let minted = 0;
    let err = null;
    try { await payTempo(URL_, { method: "POST", body: {}, maxAtomic: 1999n, createCredential: (r) => { minted++; return mintTempoTestCredential(r); }, proof: proofOk, onSigned: () => null }); } catch (e) { err = e; }
    ok(err && minted === 0, `a quote above the ceiling is refused with nothing signed (${err?.statusCode})`);
  }
} finally {
  seller.close();
  console.warn = origWarn;
}
console.log(`\n${pass} checks passed`);
process.exit(0);

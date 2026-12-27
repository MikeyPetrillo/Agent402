// One signed payment buys one page, however it is dressed. Every kind of
// payment the gate takes is made here by its real client library and then
// changed at random in every part its payer did not sign: fields added, removed,
// renamed, retyped, nested and reordered, other type and scheme labels, other
// encodings, further signatures. The payment check behind the gate says yes to
// anything it can read, so only the gate stands between a changed copy and a
// second page. No copy may get one, from the Node gate or the edge gate; and
// every payment as its client made it is accepted.
//
//   node scripts/test-tollbooth-identity-fuzz.js [seed] [copies of each payment]
import { oursMs } from "./lib/ours-clock.js";
import { createServer, Agent, request } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount, privateKeyToAddress, generatePrivateKey } from "viem/accounts";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { UptoEvmScheme } from "@x402/evm/upto/client";
import { AuthCaptureEvmScheme } from "@x402/evm/auth-capture/client";
import { BatchSettlementEvmScheme, computeChannelId, refundChannel } from "@x402/evm/batch-settlement/client";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { UptoSvmScheme } from "@x402/svm/upto/client";
import { BatchSvmScheme } from "@x402/svm/batch-settlement/client";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { createEd25519Signer } from "@x402/stellar";
import { ExactAvmScheme } from "@x402/avm/exact/client";
import { ALGORAND_TESTNET_CAIP2 } from "@x402/avm";
import * as kit from "@solana/kit";
import * as stellar from "@stellar/stellar-sdk";
import algosdk from "algosdk";
import { TxEnvelopeTempo } from "ox/tempo";
import { Secp256k1 } from "ox";
import { createTollbooth } from "../tollbooth/index.js";
import { createEdgeTollbooth } from "../tollbooth/edge.js";
import { paymentIdentity, signedBytesId } from "../tollbooth/payment-id.js";
import { tempoMessage } from "../tollbooth/signed-bytes.js";

const SEED = Number(process.argv[2]) || 20261226, COPIES = Number(process.argv[3]) || 160;
let pass = 0;
const servers = [];
const done = (code) => { for (const s of servers) { s.closeAllConnections?.(); s.close(); } process.exit(code); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); done(1); } };
process.on("unhandledRejection", (e) => { console.error("FAIL: unhandled rejection", e); done(1); });
for (const k of ["warn", "error"]) { const real = console[k]; console[k] = (...a) => { if (/^FAIL/.test(String(a[0]))) real(...a); }; }
let state = SEED >>> 0;
const rnd = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const upTo = (n) => Math.floor(rnd() * n), pick = (list) => list[upTo(list.length)], chance = (p) => rnd() < p;
const hex = (n) => Array.from({ length: n }, () => upTo(256).toString(16).padStart(2, "0")).join("");
const listen = async (handler) => { const s = createServer(handler); s.keepAliveTimeout = 300_000; servers.push(s); await new Promise((r) => s.listen(0, "127.0.0.1", r)); return `http://127.0.0.1:${s.address().port}`; };
const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64");

// ---- The chains the clients ask: only what they need to make a payment ----------------------
const spot = kit.getAddressDecoder(), solanaKey = () => spot.decode(randomBytes(32));
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const mint = Buffer.alloc(82); mint.writeUInt8(6, 44); mint.writeUInt8(1, 45);
const stellarKey = stellar.Keypair.random();
const CONTRACT = stellar.StrKey.encodeContract(Buffer.alloc(32, 5));
const chain = await listen((req, res) => {
  let body = ""; req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const say = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith("/v2/transactions/params")) return say({ "consensus-version": "v", fee: 0, "genesis-hash": Buffer.alloc(32, 7).toString("base64"), "genesis-id": "testnet-v1.0", "last-round": 1000 + upTo(1e6), "min-fee": 1000 });
    if (!body) { res.writeHead(404); return res.end("{}"); }
    const q = JSON.parse(body);
    const result = {
      getLatestBlockhash: () => ({ context: { slot: 5 }, value: { blockhash: solanaKey(), lastValidBlockHeight: 900 } }),
      getSlot: () => 5000,
      getAccountInfo: () => ({ context: { slot: 5 }, value: { data: [mint.toString("base64"), "base64"], executable: false, lamports: 1, owner: TOKEN, rentEpoch: 0, space: 82 } }),
      getProgramAccounts: () => [],
      getLatestLedger: () => ({ id: "a", protocolVersion: 22, sequence: 4000, closeTime: "1", headerXdr: Buffer.alloc(324).toString("base64"), metadataXdr: Buffer.alloc(412).toString("base64") }),
      simulateTransaction: () => {
        const X = stellar.xdr, op = X.TransactionEnvelope.fromXdr(q.params.transaction, "base64").v1.tx.operations[0].body.invokeHostFunctionOp;
        const who = new X.SorobanAddressCredentials({ address: new stellar.Address(stellarKey.publicKey()).toScAddress(), nonce: BigInt(`0x${randomBytes(7).toString("hex")}`), signatureExpirationLedger: 0, signature: X.ScVal.scvVoid() });
        const entry = op.auth[0] || new X.SorobanAuthorizationEntry({ credentials: X.SorobanCredentials.sorobanCredentialsAddress(who), rootInvocation: new X.SorobanAuthorizedInvocation({ function: X.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(op.hostFunction.invokeContract), subInvocations: [] }) });
        return { latestLedger: 4000, minResourceFee: "100", events: [], results: [{ auth: [entry.toXdr("base64")], xdr: X.ScVal.scvVoid().toXdr("base64") }], transactionData: new stellar.SorobanDataBuilder().build().toXdr("base64") };
      },
    }[q.method];
    say(result ? { jsonrpc: "2.0", id: q.id, result: result() } : { jsonrpc: "2.0", id: q.id, error: { code: -32601, message: `no ${q.method}` } });
  });
});

// The Stellar client asks over https alone: that name is this server's.
const realFetch = globalThis.fetch, FAR = "https://chain.test";
globalThis.fetch = (to, o) => (String(to?.url || to).startsWith(FAR) ? realFetch(String(to?.url || to).replace(FAR, chain), o) : realFetch(to, o));

// ---- Every kind of payment, by its own client ------------------------------------------------
const E = (n) => `0x${String(n).repeat(40).slice(0, 40)}`;
const evm = { scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } };
const wallet = () => privateKeyToAccount(generatePrivateKey());
const SOLANA = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const feePayer = solanaKey(), operator = await kit.generateKeyPairSigner();
const svm = { scheme: "exact", network: SOLANA, amount: "10000", asset: MINT, payTo: solanaKey(), maxTimeoutSeconds: 300, extra: { feePayer, tokenProgram: TOKEN, decimals: 6 } };
const channelTerms = { ...svm, scheme: "batch-settlement", extra: { ...svm.extra, receiverAuthorizer: solanaKey(), withdrawDelay: 3600 } };
const algo = algosdk.generateAccount();
const now = Math.floor(Date.now() / 1000);
/** A payment of a channel that is open already, from the client's own store. */
const openChannel = async (accept, extra = {}) => {
  const held = new Map(), signer = wallet();
  const client = new BatchSettlementEvmScheme(signer, { storage: { get: async (k) => held.get(k), set: async (k, v) => { held.set(k, v); }, delete: async (k) => { held.delete(k); }, update: async (k, f) => { held.set(k, f(held.get(k))); } } });
  held.set(computeChannelId(client.buildChannelConfig(accept), accept.network).toLowerCase(), { balance: "1000000", chargedCumulativeAmount: String(10000 * (1 + upTo(9))), ...extra });
  return client;
};
const batchEvm = { ...evm, scheme: "batch-settlement", extra: { ...evm.extra, receiverAuthorizer: E(7), withdrawDelay: 3600 } };
const refundHeader = async (run) => {
  let sent = null;
  const terms = { x402Version: 2, accepts: [batchEvm], resource: { url: "https://x.test/a" } };
  const fetchImpl = async (url, { headers } = {}) => { const h = headers && new Headers(headers).get("payment-signature"); if (h) { sent = h; throw new Error("seen"); } return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": b64(terms) } }); };
  await run(fetchImpl).catch((e) => { if (!sent) throw e; });
  return JSON.parse(Buffer.from(sent, "base64"));
};
const svmBatch = async () => {
  const signer = await kit.generateKeyPairSigner();
  return new BatchSvmScheme(signer, { rpcUrl: chain, depositPolicy: { depositMultiplier: 5 }, serverSignedChannelsPolicy: { allowedOperators: [operator.address], allowedAssets: [{ network: SOLANA, asset: MINT, maxDeposit: "10000000" }] } });
};
const pay = async (client, accept) => ({ accept, ...(await client.createPaymentPayload(2, accept)) });
const versions = (terms, v) => ({ ...terms, extra: { ...terms.extra, transactionVersions: [v] } });
const upto = { ...svm, scheme: "upto", extra: { ...channelTerms.extra } };
const served = { ...channelTerms, extra: { ...channelTerms.extra, voucherSigner: "server", operator: operator.address } };
/** The next payment on a Solana channel, after its deposit was settled. */
const afterDeposit = async (terms) => {
  const client = await svmBatch();
  await client.createPaymentPayload(2, terms);
  for (const [k, held] of client.pending) { client.pending.delete(k); client.channels.set(held.key, { ...held, tracker: held.tracker }); await held.tracker.commit?.(10000n); }
  return client;
};
const KINDS = {
  "EIP-3009": () => pay(new ExactEvmScheme(wallet()), evm),
  "Permit2": () => { const a = { ...evm, extra: { ...evm.extra, assetTransferMethod: "permit2" } }; return pay(new ExactEvmScheme(wallet()), a); },
  "upto": () => pay(new UptoEvmScheme(wallet()), { ...evm, scheme: "upto", extra: { ...evm.extra, facilitatorAddress: E(3) } }),
  ...Object.fromEntries(["eip3009", "permit2"].flatMap((m) => [false, true].map((bound) => [`auth-capture, ${m}${bound ? ", bound salt" : ""}`, () => pay(new AuthCaptureEvmScheme(wallet()), { ...evm, scheme: "auth-capture", extra: { ...evm.extra, assetTransferMethod: m, captureAuthorizer: E(4), feeRecipient: E(5), captureDeadline: now + 3600, refundDeadline: now + 7200, minFeeBps: 0, maxFeeBps: 100, ...(bound ? { receiverAuthorizer: E(6) } : {}) } })]))),
  "channel deposit, EIP-3009": () => pay(new BatchSettlementEvmScheme(wallet()), batchEvm),
  "channel deposit, Permit2": () => pay(new BatchSettlementEvmScheme(wallet()), { ...batchEvm, extra: { ...batchEvm.extra, assetTransferMethod: "permit2" } }),
  "channel voucher": async () => pay(await openChannel(batchEvm), batchEvm),
  ...Object.fromEntries([0, 1].flatMap((v) => [
    [`Solana, v${v}`, async () => pay(new ExactSvmScheme(await kit.generateKeyPairSigner(), { rpcUrl: chain }), versions(svm, v))],
    [`Solana upto, v${v}`, async () => pay(new UptoSvmScheme(await kit.generateKeyPairSigner(), { rpcUrl: chain }), versions(upto, v))],
    [`Solana channel deposit, v${v}`, async () => pay(await svmBatch(), versions(channelTerms, v))],
  ])),
  "Solana channel deposit, server signed": async () => pay(await svmBatch(), served),
  "Solana channel voucher": async () => pay(await afterDeposit(channelTerms), channelTerms),
  "Solana channel authorization": async () => pay(await afterDeposit(served), served),
  "Stellar": () => pay(new ExactStellarScheme(createEd25519Signer(stellarKey.secret(), "stellar:testnet"), { url: FAR, horizonUrl: FAR }), { scheme: "exact", network: "stellar:testnet", amount: "10000", asset: CONTRACT, payTo: stellar.Keypair.random().publicKey(), maxTimeoutSeconds: 300, extra: { areFeesSponsored: true } }),
  ...Object.fromEntries([true, false].map((sponsored) => [`Algorand${sponsored ? ", sponsored" : ""}`, () => pay(new ExactAvmScheme({ address: String(algo.addr), signTransactions: async (txns, at) => txns.map((t, i) => (at.includes(i) ? algosdk.signTransaction(algosdk.decodeUnsignedTransaction(t), algo.sk).blob : null)) }, { algodUrl: chain }), { scheme: "exact", network: ALGORAND_TESTNET_CAIP2, amount: String(10000 + upTo(1e6)), asset: "10458941", payTo: String(algosdk.generateAccount().addr), maxTimeoutSeconds: 300, extra: sponsored ? { feePayer: String(algosdk.generateAccount().addr) } : {} })])),
};

// ---- The two gates, each with a payment check that takes whatever it can read ------------------
/** Reads as leniently as any payment service might, and asks nothing more. */
const takes = (h) => { try { const p = JSON.parse(Buffer.from(String(h), "base64").toString("utf8")); return Boolean(p && Object.keys(p).some((k) => /payload/i.test(k))); } catch { return false; } };
const PAYTO = evm.payTo, SECRET = "s".repeat(32);
let made = 0;
const node = createTollbooth({ mode: "all", powDifficulty: 6, payTo: PAYTO, powSecret: SECRET, verifyX402: async (req) => takes(req.headers["payment-signature"] || req.headers["x-payment"]) });
const url = new URL(await listen((req, res) => node(req, res, () => { made++; res.end("page"); })));
const agent = new Agent({ keepAlive: true, maxSockets: 8 });
const askNode = (path, h, name = "payment-signature") => new Promise((resolve, reject) => { const r = request({ host: url.hostname, port: url.port, path, agent, headers: { [name]: h } }, (res) => { let t = ""; res.on("data", (c) => { t += c; }); res.on("end", () => resolve({ status: res.statusCode, text: t })); }); r.on("error", reject); r.end(); });
const edge = createEdgeTollbooth({ secret: SECRET, mode: "all", powDifficulty: 6, payTo: PAYTO, verifyX402: async (req) => takes(req.headers.get("payment-signature") || req.headers.get("x-payment")) });
const askEdge = async (path, h, name = "payment-signature") => { const r = await edge(new Request(`https://x.test${path}`, { headers: { [name]: h } })); return { status: r ? r.status : 200, text: r ? await r.text() : "page" }; };

// ---- Changes to what nobody signed --------------------------------------------------------------
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const objects = (v, out = []) => { if (Array.isArray(v)) v.forEach((x) => objects(x, out)); else if (isObject(v)) { out.push(v); Object.values(v).forEach((x) => objects(x, out)); } return out; };
const NAMES = ["type", "scheme", "network", "channelConfig", "nonce", "from", "salt", "saltNonce", "deposit", "channelId", "requestId", "junk", "j", "authorization", "permit2Authorization", "erc3009Authorization", "voucher", "transaction", "openTransaction", "paymentGroup", "paymentIndex", "permissionContext", "payload", "refund", "signature", "__proto__", "constructor"];
const TYPES = ["refund", "Refund", "deposit", "voucher", "claim", "settle", "authorization", "proof", "exact", "", null, 7];
let others = []; // other real payments' payloads, to be mixed in
// A copy that keeps what was signed may be given anything beside it, other signed
// things too. One that loses or moves a field gets nothing that looks signed:
// with the original gone and another put in its place it is another payment.
let whole = true;
const plain = () => pick([() => upTo(1e6), () => hex(8), () => null, () => true, () => "", () => [], () => ({}), () => pick(TYPES), () => `0x${hex(32)}`])();
const junk = () => (!whole || chance(0.4) ? plain() : pick([
  () => ({ from: `0x${hex(20)}`, nonce: `0x${hex(32)}` }),
  () => ({ channelId: `0x${hex(32)}`, maxClaimableAmount: String(upTo(1e6)), signature: `0x${hex(65)}` }), () => Buffer.from(hex(upTo(90)), "hex").toString("base64"), () => structuredClone(pick(Object.values(pick(others)))), () => structuredClone(pick(others)),
])());
const put = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: true, configurable: true, writable: true });
const putNew = (o, k, v) => { if (!Object.hasOwn(o, k)) put(o, k, v); };
const nameOf = () => (whole ? pick(NAMES) : `x${hex(2)}`);
const shuffle = (v) => { if (Array.isArray(v)) return v.map(shuffle); if (!isObject(v)) return v; const rows = Object.entries(v).map(([k, x]) => [k, shuffle(x), rnd()]).sort((a, b) => a[2] - b[2]); const out = {}; for (const [k, x] of rows) put(out, k, x); return out; };
const respell = (k) => pick([() => k.toUpperCase(), () => k[0].toUpperCase() + k.slice(1), () => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), () => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), () => ` ${k}`, () => k.toLowerCase()])();
const rekey = (o, from, to) => { if (Object.hasOwn(o, to)) return; const rows = Object.entries(o); for (const [k] of rows) delete o[k]; for (const [k, v] of rows) put(o, k === from ? to : k, v); };
const respellText = (s) => {
  const ways = [() => ` ${s}`, () => `${s}\n`];
  if (/^0x[0-9a-f]+$/i.test(s)) ways.push(() => s.toLowerCase(), () => `0x${s.slice(2).toUpperCase()}`, () => s.slice(2), () => `0X${s.slice(2)}`);
  if (/^\d{1,30}$/.test(s)) ways.push(() => `0x${BigInt(s).toString(16)}`, () => (BigInt(s) < 2n ** 53n ? Number(s) : s), () => `000${s}`);
  if (s.length > 100 && /^[A-Za-z0-9+/]+=*$/.test(s)) ways.push(() => s.replace(/=+$/, ""), () => `${s.replace(/=+$/, "")}====`, () => s.replace(/\+/g, "-").replace(/\//g, "_"), () => s.replace(/.{76}/g, "$&\n"), () => { const raw = Buffer.from(s, "base64"); return Buffer.concat([raw, Buffer.alloc(3 * (1 + upTo(3)), upTo(256))]).toString("base64"); });
  return pick(ways)();
};
/** Signatures and what else a sender can write into the bytes of a transaction. */
const resign = (payload) => {
  for (const o of objects(payload)) {
    if (typeof o.signature === "string" && chance(0.5)) o.signature = /^0x/.test(o.signature) ? `0x${hex(65 + upTo(3))}` : hex(32);
    for (const k of ["transaction", "openTransaction"]) {
      if (typeof o[k] !== "string") continue;
      const raw = Buffer.from(o[k], "base64");
      if (raw.length < 200) continue; // no transaction: something added
      if (raw.readUInt32BE(0) === 2) { // Stellar: another source, sequence number, fee, memo, and signatures
        const X = stellar.xdr;
        let tx; try { tx = X.TransactionEnvelope.fromXdr(o[k], "base64"); } catch { continue; } // changed already, past what its library reads
        const t = tx.v1.tx, key = () => X.MuxedAccount.keyTypeEd25519(Buffer.from(hex(32), "hex"));
        if (chance(0.6)) t.seqNum = BigInt(upTo(1e9));
        if (chance(0.4)) t.fee = upTo(1e6);
        if (chance(0.4)) t.memo = pick([X.Memo.memoNone(), X.Memo.memoText(hex(5)), X.Memo.memoHash(Buffer.from(hex(32), "hex"))]);
        if (chance(0.4)) t.sourceAccount = key();
        if (chance(0.4)) t.operations[0].sourceAccount = key();
        if (chance(0.4)) { const c = t.operations[0].body.invokeHostFunctionOp.auth[0].credentials; if (c.address) c.address.signature = pick([X.ScVal.scvVoid(), X.ScVal.scvBytes(Buffer.from(hex(64), "hex")), X.ScVal.scvVec([X.ScVal.scvString(hex(3)), X.ScVal.scvU32(7)])]); }
        const signatures = () => Array.from({ length: upTo(4) }, () => new X.DecoratedSignature({ hint: Buffer.from(hex(4), "hex"), signature: Buffer.from(hex(64), "hex") }));
        if (chance(0.6)) tx.v1.signatures = signatures();
        // The same transaction with its fee paid by another account.
        const feeBump = () => Buffer.concat([Buffer.from("0000000500000000", "hex"), Buffer.from(hex(32), "hex"), Buffer.from(hex(8), "hex"), Buffer.from(tx.toXdr("base64"), "base64"), Buffer.alloc(8)]).toString("base64");
        o[k] = chance(0.3) ? feeBump() : tx.toXdr("base64");
      } else { // Solana: any of the signature slots
        const count = raw[0] === 0x81 ? raw[1] : raw[0], start = raw[0] === 0x81 ? raw.length - 64 * count : 1;
        for (let i = 0; i < count; i++) if (chance(0.7)) Buffer.from(hex(64), "hex").copy(raw, start + 64 * i);
        o[k] = raw.toString("base64");
      }
    }
    if (Array.isArray(o.paymentGroup)) {
      if (chance(0.5)) o.paymentIndex = upTo(o.paymentGroup.length + 1);
      if (chance(0.5)) o.paymentGroup = o.paymentGroup.map((t) => { try { const s = algosdk.decodeSignedTransaction(Buffer.from(t, "base64")); return Buffer.from(algosdk.encodeMsgpack(new algosdk.SignedTransaction({ txn: s.txn, sig: Buffer.from(hex(64), "hex"), ...(chance(0.5) ? { sgnr: algosdk.generateAccount().addr } : {}) }))).toString("base64"); } catch { return t; } });
      if (chance(0.3)) o.paymentGroup.push(pick(o.paymentGroup));
      if (chance(0.3)) o.paymentGroup.reverse();
    }
  }
};
const CHANGES = {
  add: (p) => putNew(pick(objects(p)), pick([nameOf(), respell(nameOf()), hex(3)]), junk()),
  "add to the payload": (p) => p.payload && putNew(p.payload, nameOf(), junk()),
  label: (p) => { if (p.payload) put(p.payload, "type", pick(TYPES)); if (chance(0.7)) put(p.payload || p, "channelConfig", junk()); },
  terms: (p) => { if (isObject(p.accepted)) put(p.accepted, pick(["network", "scheme", "asset", "extra"]), pick(["solana:x", "stellar:pubnet", "eip155:1", "algorand:x", "exact", "upto", "batch-settlement", "", null, {}])); if (chance(0.3)) p.x402Version = pick([1, 2, 3, "2", null]); },
  remove: (p) => { const o = pick(objects(p)), k = pick(Object.keys(o)); if (k) delete o[k]; },
  rename: (p) => { const o = pick(objects(p)), k = pick(Object.keys(o)); if (k) rekey(o, k, chance(0.6) ? respell(k) : pick(NAMES)); },
  double: (p) => { const o = pick(objects(p)), k = pick(Object.keys(o)); if (k) putNew(o, respell(k), chance(0.5) ? structuredClone(o[k]) : junk()); },
  retype: (p) => { const o = pick(objects(p)), k = pick(Object.keys(o)); if (k && k !== "requestId" /* signed letter for letter */) put(o, k, pick([() => [o[k]], () => String(o[k]), () => ({ value: o[k] }), () => JSON.stringify(o[k])])()); },
  respell: (p) => { const o = pick(objects(p)), k = pick(Object.keys(o).filter((x) => typeof o[x] === "string")); if (k) put(o, k, respellText(o[k])); },
  nest: (p) => { const o = pick(objects(p)), k = pick(Object.keys(o)); const to = pick([...NAMES, "x"]); if (k && !Object.hasOwn(o, to)) { const v = o[k]; if (chance(0.5)) delete o[k]; put(o, to, chance(0.7) ? { [k]: v } : [{ [k]: v }]); } },
  "mix in another": (p) => { if (isObject(p.payload)) { const o = pick(others); for (const [k, v] of Object.entries(o)) if (chance(0.5)) putNew(chance(0.7) ? p.payload : pick(objects(p.payload)), k, structuredClone(v)); } },
  "other signatures": (p) => { if (p.payload) resign(p.payload); },
};
const LOSING = ["remove", "rename", "retype", "nest"], KEEPING = Object.keys(CHANGES).filter((c) => !LOSING.includes(c));
/** A name written twice in one object: a reader may take either copy. */
const twice = (text) => { const at = [...text.matchAll(/([{,]\s*)("(?:[^"\\]|\\.)*")\s*:/g)], m = pick(at), value = JSON.stringify(junk()); return `${text.slice(0, m.index + m[1].length)}${m[2]}:${value},${text.slice(m.index + m[1].length)}`; };
const wrapped = (p) => {
  let text = chance(0.3) ? JSON.stringify(p, null, 1 + upTo(3)) : JSON.stringify(p);
  if (chance(0.08)) text = twice(text);
  const h = Buffer.from(text).toString("base64");
  return pick([() => h, () => h, () => h, () => h.replace(/=+$/, ""), () => `${h.replace(/=+$/, "")}==`, () => h.replace(/\+/g, "-").replace(/\//g, "_"), () => ` ${h}`, () => Buffer.from(` ${text}\n`).toString("base64")])();
};

// The same kinds with nothing but decimal digits where 32 bytes stand in hex,
// which a reader could take for a number.
const digits = () => Array.from({ length: 64 }, () => 1 + upTo(9)).join("");
const inDigits = (kind, change) => async () => { const p = JSON.parse(JSON.stringify(await KINDS[kind]())); change(p.payload); return p; };
Object.assign(KINDS, {
  "EIP-3009, digits": inDigits("EIP-3009", (p) => { p.authorization.nonce = `0x${digits()}`; }),
  "channel deposit, EIP-3009, digits": inDigits("channel deposit, EIP-3009", (p) => { p.deposit.authorization.erc3009Authorization.salt = `0x${digits()}`; p.voucher.channelId = `0x${digits()}`; }),
  "channel voucher, digits": inDigits("channel voucher", (p) => { p.voucher.channelId = `0x${digits()}`; }),
});
const started = Date.now(), seen = {}, sharing = new Set();
const payments = {};
for (const [kind, make] of Object.entries(KINDS)) {
  let two;
  try { two = [await make(), await make()]; } catch (e) { ok(false, `${kind}: its client made no payment here (${String(e?.stack || e).slice(0, 700)})`); }
  payments[kind] = two.map((p) => ({ x402Version: p.x402Version, accepted: p.accept, payload: JSON.parse(JSON.stringify(p.payload)), ...(p.extensions ? { extensions: p.extensions } : {}) }));
}
const names = (p) => { const w = paymentIdentity(typeof p === "string" ? p : b64(p)); return w?.id ? [w.id, ...(w.also || [])] : []; };
let served2 = 0, refused = 0;
for (const [kind, [one, two]] of Object.entries(payments)) {
  others = Object.entries(payments).filter(([k]) => k !== kind).map(([, [, p]]) => p.payload);
  ok(names(one).length && !names(one).some((n) => names(two).includes(n)), `${kind}: two payments of one kind are two`);
  for (const [gate, ask] of [["the Node gate", askNode], ["the edge gate", askEdge]]) {
    const a = await ask("/a", b64(one)), b = await ask("/b", b64(two), "x-payment");
    ok(a.status === 200 && b.status === 200, `${kind}: as its client made it, ${gate} takes it (${a.status}, ${b.status}${a.status === 200 ? "" : ` ${a.text.slice(0, 400)}`})`);
  }
  const before = made, own = names(one);
  const work = [];
  for (let i = 0; i < COPIES; i++) {
    const p = structuredClone(one), did = [];
    whole = chance(0.6);
    for (let n = 1 + upTo(3); n > 0; n--) { const name = pick(whole ? KEEPING : KEEPING.filter((c) => c !== "mix in another")); did.push(name); CHANGES[name](p); }
    if (!whole) { const name = pick(LOSING); did.splice(upTo(did.length + 1), 0, name); CHANGES[name](p); }
    work.push([wrapped(chance(0.4) ? shuffle(p) : p), did]);
  }
  for (const change of [CHANGES["other signatures"], CHANGES.label, CHANGES.respell]) for (let i = 0; i < 12; i++) { const p = structuredClone(one); change(p); work.push([b64(p), ["alone"]]); }
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let job; (job = work.pop());) {
      const [h, did] = job, path = `/${hex(3)}`;
      const show = () => `${did.join(", ")} (seed ${SEED}): ${Buffer.from(h, "base64").toString().slice(0, 1500)}`;
      const mine = names(h);
      if (mine.some((n) => !own.includes(n)) && !mine.some((n) => own.includes(n)) && takes(h)) ok(false, `${kind}: a changed copy is another payment after ${show()}`);
      for (const ask of [askNode, askEdge]) { const r = await ask(path, h, chance(0.2) ? "x-payment" : "payment-signature"); if (r.status === 200) ok(false, `${kind}: a changed copy got a page after ${show()}`); }
      if (mine.length) served2++; else refused++;
      for (const d of did) seen[d] = (seen[d] || 0) + 1;
      if (mine.length) for (const d of did) sharing.add(d);
    }
  }));
  ok(made === before, `${kind}: no changed copy of it got a page`);
}
ok(Object.keys(CHANGES).every((c) => seen[c] > 100 && sharing.has(c)) && served2 > refused / 4, `every kind of change was tried, and each was known again as the same payment at least once (${served2} known again, ${refused} turned away as unreadable or two in one, ${JSON.stringify(seen)})`);

// ---- Two signed things in one payment, across processes and restarts ------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "tb-fuzz-")), taken = new Set();
  const store = { claim: async (id) => !taken.has(id) && Boolean(taken.add(id)) };
  const yes = async (req) => takes(req.headers["payment-signature"]);
  const ask = async (options, h) => { const g = createTollbooth({ mode: "all", powDifficulty: 6, payTo: PAYTO, powSecret: SECRET, verifyX402: yes, ...options }); const at = await listen((req, res) => g(req, res, () => res.end("page"))); const r = await fetch(`${at}/a`, { headers: { "payment-signature": h } }); await r.text(); g.close?.(); return r.status; };
  const edgeWith = async (h) => (await createEdgeTollbooth({ secret: SECRET, mode: "all", powDifficulty: 6, payTo: PAYTO, store, verifyX402: async () => true })(new Request("https://x.test/a", { headers: { "payment-signature": h } })))?.status ?? 200;
  const only = (p, k) => { const q = structuredClone(p); for (const x of ["deposit", "voucher"]) if (x !== k) delete q.payload[x]; return b64(q); };
  for (const [i, kind] of ["channel deposit, EIP-3009", "channel deposit, Permit2", "Solana channel deposit, v1"].entries()) {
    const p = payments[kind][0], file = join(dir, `${i}.json`);
    const shared = [await ask({ replayStore: store }, b64(p)), await ask({ replayStore: store }, only(p, "voucher")), await ask({ replayStore: store }, only(p, "deposit")), await edgeWith(only(p, "voucher"))];
    ok(shared[0] === 200 && shared[1] === 402 && shared[2] === 402, `${kind}: once it bought a page, neither half of it buys one from another process (${shared.join()})`);
    const kept = [await ask({ statsFile: file }, b64(p)), await ask({ statsFile: file }, only(p, "voucher")), await ask({ statsFile: file }, only(p, "deposit"))];
    ok(kept.join() === "200,402,402", `${kind}: nor after a restart (${kept.join()})`);
    taken.clear();
    const e = [await edgeWith(b64(p)), await edgeWith(only(p, "voucher")), await edgeWith(only(p, "deposit"))];
    ok(e.join() === "200,402,402", `${kind}: nor from another isolate of the edge gate (${e.join()})`);
  }
  rmSync(dir, { recursive: true, force: true });
}

// ---- One nonce, however it is written ---------------------------------------------------------------
{
  const n = digits(), auth = { from: E(3), to: PAYTO, value: "1", validAfter: "0", validBefore: "9999999999" };
  const names = (key, nonce) => { const w = paymentIdentity(b64({ x402Version: 2, payload: { [key]: { ...auth, nonce }, signature: "0xab" } })); return w?.id ? [w.id, ...(w.also || [])] : []; };
  const all = [names("authorization", `0x${n}`), names("authorization", n), names("permit2Authorization", `0x${n}`), names("permit2Authorization", n)];
  ok(all.every((x) => x.includes(all[0][0])), "a nonce of sixty-four decimal digits names one payment with 0x and without, in an authorization and in a permit");
  ok(names("permit2Authorization", n).includes(names("permit2Authorization", BigInt(n).toString(16).padStart(64, "0").replace(/^/, "0x"))[0]), "and a permit's decimal nonce is still the number it says");
}

// ---- A claim nobody checked holds up no honest buyer -----------------------------------------------
{
  const voucher = payments["channel voucher"][0], real = voucher.payload.voucher.signature;
  const signed = (signature) => { const p = structuredClone(voucher); p.payload.voucher.signature = signature; return b64(p); };
  const sigOf = (h) => JSON.parse(Buffer.from(h, "base64")).payload.voucher.signature;
  const forged = `0x${"ba".repeat(65)}`, resigned = `0x${"cd".repeat(65)}`;
  const gates = {
    "the Node gate": async (check) => { let n = 0; const g = createTollbooth({ mode: "all", powDifficulty: 6, payTo: PAYTO, powSecret: SECRET, verifyTimeoutMs: 150, verifyX402: (req) => check(sigOf(req.headers["payment-signature"])) }); const at = await listen((req, res) => g(req, res, () => { n++; res.end("page"); })); return { pages: () => n, sums: () => g.stats().uncounted === 0, paid: () => g.stats().x402Paid, open: () => (g.stats().outcomeUnknown || 0) - (g.stats().outcomeResolved || 0), ask: async (h, path = "/a") => { const r = await fetch(at + path, { headers: { "payment-signature": h } }); await r.text(); return r.status; } }; },
    "the edge gate": async (check) => { let n = 0; const g = createEdgeTollbooth({ secret: SECRET, mode: "all", powDifficulty: 6, payTo: PAYTO, verifyTimeoutMs: 150, verifyX402: (req) => check(sigOf(req.headers.get("payment-signature"))) }); return { pages: () => n, sums: () => true, paid: () => g.stats().x402Paid, open: () => (g.stats().outcomeUnknown || 0) - (g.stats().outcomeResolved || 0), ask: async (h, path = "/a") => { const r = await g(new Request(`https://x.test${path}`, { headers: { "payment-signature": h } })); if (!r) n++; return r ? r.status : 200; } }; },
  };
  for (const [gate, make] of Object.entries(gates)) {
    for (const [how, fails] of Object.entries({ "says no": () => false, "throws": () => { throw new Error("HTTP 503"); }, "never answers": () => new Promise(() => {}) })) {
      const g = await make(async (sig) => (sig === forged ? fails() : true));
      const first = await g.ask(signed(forged), "/x"), honest = await g.ask(signed(real)), rest = [await g.ask(signed(real)), await g.ask(signed(resigned)), await g.ask(signed(forged))];
      ok(first !== 200 && honest === 200 && rest.every((x) => x !== 200) && g.pages() === 1 && g.sums(), `${gate}: a forged voucher whose check ${how} does not hold up the signed one, which buys one page (${[first, honest, ...rest].join()})`);
      const h = await make(async (sig) => (sig === forged ? fails() : true)), both = await Promise.all([h.ask(signed(forged), "/x"), h.ask(signed(real))]);
      ok(both[0] !== 200 && both[1] === 200, `${gate}: nor when the two come at once (${both.join()})`);
    }
    // The payer signs one voucher many times, and the check says yes to each.
    const g = await make(async () => { await new Promise((r) => setTimeout(r, 30)); return true; });
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => g.ask(signed(`0x${String(10 + i).repeat(65)}`), `/${i % 3}`)));
    ok(many.filter((x) => x === 200).length === 1 && g.pages() === 1, `${gate}: twelve signatures on one voucher, all good, buy one page (${many.join()})`);
    // The first answer comes late, after another signature had its page.
    const late = await make(async (sig) => { if (sig === real) await new Promise((r) => setTimeout(r, 400)); return true; });
    const slow = await late.ask(signed(real)), quick = await late.ask(signed(resigned));
    await new Promise((r) => setTimeout(r, 450));
    const again = await late.ask(signed(real));
    ok(slow === 503 && quick === 200 && again !== 200 && late.pages() === 1 && late.open() === 0 && late.paid() === 1, `${gate}: nor does a late yes to one of them buy a second, and it is counted once (${[slow, quick, again].join()}; ${late.open()} open, ${late.paid()} paid)`);
  }
}

// ---- A Tempo transaction: the same one with other signatures beside it -------------------------
{
  const signed = (more = {}, sign = true) => {
    const t = TxEnvelopeTempo.from({ chainId: 4217, gas: 90000n, nonce: 3n, nonceKey: 9n, maxFeePerGas: 5n, validBefore: now + 300, calls: [{ to: E(8), data: `0x${"ab".repeat(100)}` }], feePayerSignature: null, ...more });
    return TxEnvelopeTempo.serialize(t, sign ? { signature: Secp256k1.sign({ payload: TxEnvelopeTempo.getSignPayload(t), privateKey: `0x${"11".repeat(32)}` }) } : {});
  };
  const t = signed(), id = signedBytesId(t);
  const by = (k) => Secp256k1.sign({ payload: `0x${hex(32)}`, privateKey: `0x${k.repeat(32)}` });
  const same = [`${t.slice(0, -2)}${{ "1b": "00", "1c": "01", "00": "1b", "01": "1c" }[t.slice(-2)]}`, t.toUpperCase().replace("0X", "0x"), t.slice(2), signed({ feePayerSignature: by("22") }), signed({ feePayerSignature: by("33"), feeToken: "0x20c0000000000000000000000000000000000000" })];
  const other = "22".repeat(32), unsigned = TxEnvelopeTempo.from({ chainId: 4217, gas: 1n, nonce: 0n, calls: [{ to: E(8), data: "0x" }] });
  const by2 = (privateKey, more = {}) => { const e = TxEnvelopeTempo.from({ ...unsigned, ...more }); return TxEnvelopeTempo.serialize(e, { signature: Secp256k1.sign({ payload: TxEnvelopeTempo.getSignPayload(e), privateKey }) }); };
  const bytes = (x) => Uint8Array.from(Buffer.from(x.slice(2), "hex")), senderOf = (x) => `0x${tempoMessage(bytes(x)).sender}`;
  for (let i = 0; i < 40; i++) {
    const key = `0x${hex(32)}`, more = pick([{}, { feePayerSignature: null }, { feePayerSignature: by("44"), feeToken: "0x20c0000000000000000000000000000000000000" }, { feeToken: "0x20c0000000000000000000000000000000000000" }, { calls: [{ to: E(8), data: `0x${hex(upTo(400))}` }] }]);
    if (senderOf(by2(key, more)) !== privateKeyToAddress(key).toLowerCase()) ok(false, `the sender of a Tempo transaction is recovered from its signature (seed ${SEED}, ${i})`);
  }
  ok(signedBytesId(by2(`0x${other}`)) !== signedBytesId(by2(`0x${"11".repeat(32)}`)), "two Tempo wallets that sign the same fields are two buyers: the sender is recovered as the chain does");
  const withSignature = (signature) => TxEnvelopeTempo.serialize(unsigned, { signature });
  const inner = { type: "secp256k1", signature: by("55") }, point = Secp256k1.getPublicKey({ privateKey: `0x${other}` });
  const passkey = { type: "p256", prehash: false, publicKey: point, signature: { r: 5n, s: 6n } };
  ok(senderOf(withSignature(passkey)) === privateKeyToAddress(`0x${other}`).toLowerCase() && ["v1", "v2"].every((version) => senderOf(withSignature({ type: "keychain", version, userAddress: E(6), inner })) === E(6)), "with a passkey it is the key's own address, with an access key the account that stands under it");
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  { const x = by2(`0x${other}`), raw = x.slice(0, -130), rr = x.slice(-130, -66), ss = BigInt(`0x${x.slice(-66, -2)}`), v = parseInt(x.slice(-2), 16); ok(signedBytesId(`${raw}${rr}${(n - ss).toString(16).padStart(64, "0")}${(v < 27 ? 1 - v : 55 - v).toString(16).padStart(2, "0")}`) === signedBytesId(x), "the twin of a signature names the same payment"); }
  ok(same.every((x) => x !== t && signedBytesId(x) === id) && signedBytesId(signed({ nonce: 4n })) !== id && signedBytesId(signed({ calls: [{ to: E(8), data: `0x${"ac".repeat(100)}` }] })) !== id, "a Tempo transaction is known by what its payer signed");
}

// ---- A request for a channel's money back is no payment --------------------------------------------
{
  const evmBack = await refundHeader(async (f) => (await openChannel(batchEvm)).refund("https://x.test/a", { fetch: f }));
  const solanaBack = async (withTransaction) => { const c = await afterDeposit(channelTerms); return { x402Version: 2, accepted: channelTerms, ...(await c.createRefundPayload(2, channelTerms, { withTransaction })) }; };
  let next = false;
  const x402 = async (req, res, go) => { if (next) return go(); res.setHeader("PAYMENT-RESPONSE", b64({ success: true, transaction: "0x1", network: "eip155:8453" })); res.status(200).json({ refunded: true }); };
  let pages = 0;
  const gate = createTollbooth({ mode: "all", powDifficulty: 6, payTo: PAYTO, powSecret: SECRET, x402 });
  const at = await listen((req, res) => gate(req, res, () => { pages++; res.end("page"); }));
  for (const [name, p] of Object.entries({ "EVM": evmBack, "Solana": await solanaBack(false), "Solana, with its transaction": await solanaBack(true) })) {
    ok(paymentIdentity(b64(p)).refund === true, `${name}: a client's request for its channel's money back is known as one`);
    const ask = () => fetch(`${at}/a`, { headers: { "payment-signature": b64(p) } });
    next = false;
    const r = await ask();
    ok(r.status === 200 && (await r.json()).refunded && (await ask()).status === 200, `${name}: the payment middleware answers it, as often as it is asked`);
    next = true;
    const x = await ask();
    ok(x.status === 402 && pages === 0, `${name}: and it never gets the page, whatever the middleware says (${x.status})`);
    ok((await askNode("/r", b64(p))).status === 402 && (await askEdge("/r", b64(p))).status === 402, `${name}: a gate with a yes-or-no check does not ask about it`);
  }
  ok(gate.stats().uncounted === 0, "and the counts add up");
}

// A header escaped over and over is refused after a few layers, not read once per layer.
{
  const { paymentIdentity } = await import("../tollbooth/payment-id.js");
  const nested = "%" + "25".repeat(31_000), t = oursMs();
  const r = paymentIdentity(nested), ms = oursMs() - t;
  ok(r?.unreadable === true && ms < 100, `62 KB of nested escapes is unreadable, in ${ms.toFixed(1)} ms`);
  ok(paymentIdentity("100%25") === null && paymentIdentity("a%2520b") === null, "a header with an escape or two that is no payment is still none");
}
console.log(`\n${pass} passed (seed ${SEED}, ${((Date.now() - started) / 1000).toFixed(1)} s)`);
done(0);

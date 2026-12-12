// The gas sponsoring this package answers on an upto payment (./x402-schemes.js
// uptoClientOf): of the sponsoring keys a 402 declares, only the EIP-2612
// permit is signed: Permit2 as its only spender, the accept's amount as its
// value (the payment contract accepts a permit only for the amount the payment
// moves, so each sponsored payment carries its own permit), and only when the
// wallet's Permit2 allowance on the token was read and is below the accept's
// amount. The raw
// approve() transaction (erc20ApprovalGasSponsoring) is never signed. An
// allowance that cannot be read signs the Permit2 authorization alone; a
// nonce that cannot be read is a fixed sentence that never quotes the RPC's
// address, with nothing signed or sent. Section 10 runs the reference upto
// facilitator's verify on the payload this package builds, against an
// in-memory model of the token, Permit2 and the payment contract, so a permit
// the contract would refuse fails here.
//
// Offline: the real UptoEvmScheme with a throwaway key; the token reads
// (allowance, nonces) are answered by a stub, or by a local JSON-RPC stub on
// port 0 for the RPC path, so no chain is read.
//
//   node mcp/test-upto-permit.js   (also run by mcp/test.js)
import { verifyTypedData, getAddress } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { PERMIT2_ADDRESS, x402UptoPermit2ProxyAddress, x402UptoPermit2ProxyABI, eip3009ABI, erc20AllowanceAbi } from "@x402/evm";
import { UptoEvmScheme } from "@x402/evm/upto/client";
import { UptoEvmScheme as UptoFacilitatorScheme } from "@x402/evm/upto/facilitator";
import { decodeFunctionData, encodeFunctionResult } from "viem";
import { createServer } from "node:http";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { uptoClientOf, onlyPermitSponsoring, EIP2612_GAS_SPONSORING_KEY, baseRpcReadMessage, BASE_RPC_VAR } from "./x402-schemes.js";

let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const account = privateKeyToAccount(generatePrivateKey());
const requirements = {
  scheme: "upto",
  network: "eip155:8453",
  amount: "250000",
  asset: USDC_BASE,
  payTo: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0",
  maxTimeoutSeconds: 300,
  extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2", facilitatorAddress: "0x14fDa13953Fc30428938E6BF950d036e77214e52" },
};
const declared = {
  eip2612GasSponsoring: { info: { description: "permit", version: "1" } },
  erc20ApprovalGasSponsoring: { info: { description: "approve", version: "1" } },
};

/** A signer whose token reads are answered here: the allowance given, nonce 7;
 *  a read given as an Error throws it. Counts what it signs. */
function signerWith(allowance, nonce = 7n) {
  const reads = [];
  const signed = [];
  return {
    reads,
    signed,
    signer: {
      address: account.address,
      signTypedData: (msg) => { signed.push(msg.primaryType); return account.signTypedData(msg); },
      readContract: async ({ functionName, args }) => {
        reads.push(functionName);
        if (functionName === "allowance") { if (allowance instanceof Error) throw allowance; return BigInt(allowance); }
        if (functionName === "nonces") { if (nonce instanceof Error) throw nonce; return nonce; }
        throw new Error(`unexpected read ${functionName} ${JSON.stringify(args)}`);
      },
    },
  };
}
const pay = (allowance, extensions, nonce) => {
  const { signer, reads, signed } = signerWith(allowance, nonce);
  const client = uptoClientOf(UptoEvmScheme, signer, { rpcUrl: null });
  return client.createPaymentPayload(2, requirements, { extensions }).then((p) => ({ p, reads, signed }));
};
const SECRET = "SECRETKEY0123456789abcdef";
const rpcError = () => new Error(`HTTP request failed.\n\nURL: http://127.0.0.1:1/v2/${SECRET}`);

// --- 1. Only the EIP-2612 key is passed on.
{
  const n = onlyPermitSponsoring(declared);
  ok(Object.keys(n).join(",") === EIP2612_GAS_SPONSORING_KEY, "of the declared keys, only eip2612GasSponsoring is passed to the scheme");
  ok(onlyPermitSponsoring({ erc20ApprovalGasSponsoring: {} }) === undefined && onlyPermitSponsoring(undefined) === undefined && onlyPermitSponsoring({ eip2612GasSponsoring: "x" }) === undefined, "nothing is passed when the 402 declares no permit key");
}

// --- 2. No allowance: a permit of Permit2 for exactly the accept's amount.
{
  const { p, reads } = await pay(0, declared);
  const ext = p.extensions || {};
  ok(Object.keys(ext).join(",") === EIP2612_GAS_SPONSORING_KEY, `a wallet with no Permit2 allowance signs the EIP-2612 permit and nothing else (got ${Object.keys(ext).join(",") || "none"})`);
  const info = ext[EIP2612_GAS_SPONSORING_KEY]?.info || {};
  ok(info.amount === requirements.amount, `the permit's value is the accept's amount, the value the payment contract accepts (got ${info.amount})`);
  ok(String(p.payload?.permit2Authorization?.permitted?.amount) === requirements.amount, `the Permit2 authorization beside it is for the accept's amount, the ceiling every cap holds against (got ${p.payload?.permit2Authorization?.permitted?.amount})`);
  ok(getAddress(info.spender) === getAddress(PERMIT2_ADDRESS) && getAddress(info.asset) === getAddress(USDC_BASE) && getAddress(info.from) === getAddress(account.address), "the permit approves Permit2 for the accept's token, from this wallet");
  const deadline = BigInt(info.deadline);
  const auth = p.payload?.permit2Authorization;
  ok(auth && String(auth.deadline) === String(info.deadline), "the permit expires with the Permit2 authorization it rides with");
  ok(deadline <= BigInt(Math.floor(Date.now() / 1000) + requirements.maxTimeoutSeconds + 5), "the permit's deadline is no later than the accept's timeout");
  const valid = await verifyTypedData({
    address: account.address,
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC_BASE },
    types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Permit",
    message: { owner: account.address, spender: getAddress(PERMIT2_ADDRESS), value: BigInt(requirements.amount), nonce: 7n, deadline },
    signature: info.signature,
  });
  ok(valid, "the permit's signature verifies for that value, Permit2 as the spender, and the nonce read");
  const maxValue = await verifyTypedData({
    address: account.address,
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC_BASE },
    types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Permit",
    message: { owner: account.address, spender: getAddress(PERMIT2_ADDRESS), value: 2n ** 256n - 1n, nonce: 7n, deadline },
    signature: info.signature,
  });
  ok(!maxValue, "control: the signature does not verify for an unlimited value");
  const other = await verifyTypedData({
    address: account.address,
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC_BASE },
    types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Permit",
    message: { owner: account.address, spender: getAddress(requirements.payTo), value: BigInt(requirements.amount), nonce: 7n, deadline },
    signature: info.signature,
  });
  ok(!other, "control: the same signature does not verify for any other spender (the payee)");
  ok(reads.join(",") === "allowance,nonces", `only the token's allowance and nonce are read (got ${reads.join(",")})`);
}

// --- 3. Enough allowance: no permit.
{
  const { p } = await pay(requirements.amount, declared);
  ok(!p.extensions, "a wallet whose Permit2 allowance covers the amount signs no permit");
}

// --- 4. Only the approve() key declared: nothing beyond the authorization.
{
  const { p, reads } = await pay(0, { erc20ApprovalGasSponsoring: declared.erc20ApprovalGasSponsoring });
  ok(!p.extensions && reads.length === 0, "a 402 that declares only the approve() transaction gets no approval signed and no chain read");
}

// --- 5. No context: the plain authorization, as before.
{
  const { signer } = signerWith(0);
  const p = await uptoClientOf(UptoEvmScheme, signer, { rpcUrl: null }).createPaymentPayload(2, requirements, undefined);
  ok(p.payload?.permit2Authorization && !p.extensions, "a call with no declared extensions signs the Permit2 authorization alone");
}

// --- 6. Allowance unread: no permit, the Permit2 authorization alone.
{
  const { p, reads, signed } = await pay(rpcError(), declared);
  ok(p.payload?.permit2Authorization && !p.extensions, "a wallet whose allowance cannot be read signs the Permit2 authorization alone, as 0.23.1 did (an approved wallet still pays)");
  ok(reads.join(",") === "allowance" && signed.join(",") === "PermitWitnessTransferFrom", `no nonce is read and no permit is signed when the allowance is unread (reads ${reads.join(",")}, signed ${signed.join(",")})`);
}

// --- 7. Allowance read and short, nonce unread: a fixed sentence, nothing signed.
{
  let err = null;
  const { signer, signed } = signerWith(0, rpcError());
  try { await uptoClientOf(UptoEvmScheme, signer, { rpcUrl: null, customRpc: true }).createPaymentPayload(2, requirements, { extensions: declared }); } catch (e) { err = e; }
  ok(err && err.message === baseRpcReadMessage(true) && err.message.includes(BASE_RPC_VAR) && !err.message.includes(SECRET), `a nonce that cannot be read throws the fixed sentence naming ${BASE_RPC_VAR}, never the address (got ${err?.message})`);
  ok(/nothing was signed or sent/.test(err.message) && signed.length === 0, "and nothing was signed");
  ok(!baseRpcReadMessage(false).includes("http") && baseRpcReadMessage(false).includes(BASE_RPC_VAR), "the default-RPC sentence names the variable to set");
}

// --- 7b. A payment that waited for the wallet's sponsored turn and then
// cannot read the allowance again: the same fixed sentence, nothing signed.
{
  let releaseA = null;
  const a = signerWith(0);
  await uptoClientOf(UptoEvmScheme, a.signer, { rpcUrl: null, hold: (r) => { releaseA = r; return true; } }).createPaymentPayload(2, requirements, { extensions: declared });
  ok(typeof releaseA === "function", "the first payment keeps the wallet's sponsored turn");
  let allowanceReads = 0;
  const signedB = [];
  const b = {
    address: account.address,
    signTypedData: (msg) => { signedB.push(msg.primaryType); return account.signTypedData(msg); },
    readContract: async ({ functionName }) => {
      if (functionName === "allowance") { allowanceReads++; if (allowanceReads > 1) throw rpcError(); return 0n; }
      if (functionName === "nonces") return 8n;
      throw new Error(`unexpected read ${functionName}`);
    },
  };
  let err = null;
  const waiting = uptoClientOf(UptoEvmScheme, b, { rpcUrl: null, customRpc: true }).createPaymentPayload(2, requirements, { extensions: declared }).catch((e) => { err = e; });
  for (let i = 0; i < 1000 && allowanceReads < 1; i++) await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  ok(allowanceReads === 1 && err === null, "the second payment waits for the turn after its first allowance read");
  releaseA();
  await waiting;
  ok(err?.code === "BASE_RPC_READ_FAILED" && err.message === baseRpcReadMessage(true) && !err.message.includes(SECRET), `an allowance unread after the wait throws the fixed sentence (got ${err?.code} ${err?.message})`);
  ok(allowanceReads === 2 && signedB.length === 0, `and nothing is signed, no payment without a permit (signed ${signedB.join(",")})`);
}

// --- 8. Allowance short by any amount: a permit for the accept's amount.
{
  const { p } = await pay(BigInt(requirements.amount) - 1n, declared);
  ok(p.extensions?.[EIP2612_GAS_SPONSORING_KEY]?.info?.amount === requirements.amount, "an allowance one unit short signs a permit for the accept's amount");
  const other = await uptoClientOf(UptoEvmScheme, signerWith(0).signer, { rpcUrl: null }).createPaymentPayload(2, { ...requirements, amount: "1234567" }, { extensions: declared });
  ok(other.extensions?.[EIP2612_GAS_SPONSORING_KEY]?.info?.amount === "1234567" && String(other.payload?.permit2Authorization?.permitted?.amount) === "1234567", "a different accept amount signs a permit for that amount, equal to its Permit2 authorization");
  const { p: p2, reads } = await pay(BigInt(requirements.amount) * 10n, declared);
  ok(!p2.extensions && reads.join(",") === "allowance", "a larger allowance signs no permit and reads no nonce, so it is never overwritten");
}

// --- 8b. Every call: a wallet whose allowance a settled payment used up
//         (zero, or the dust an upto settlement below the ceiling leaves)
//         signs a fresh permit for that call's amount, with the nonce read.
{
  for (const [n, allowance, nonce] of [[2, 0n, 8n], [3, 1000n, 9n]]) {
    const { p, reads, signed } = await pay(allowance, declared, nonce);
    const info = p.extensions?.[EIP2612_GAS_SPONSORING_KEY]?.info;
    ok(info && info.amount === requirements.amount && info.nonce === String(nonce) && reads.join(",") === "allowance,nonces" && signed.join(",") === "PermitWitnessTransferFrom,Permit", `call ${n} from a wallet that has not approved Permit2 itself signs its own permit for the amount (reads ${reads.join(",")}, signed ${signed.join(",")})`);
  }
}

// --- 9. The RPC path (a viem account with no reader of its own) against a
//        local RPC whose URL holds a key: no RPC error text ever leaves.
{
  let mode = "down";
  const rpc = createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => {
      let msg = {}; try { msg = JSON.parse(b); } catch { /* malformed */ }
      const data = String(msg?.params?.[0]?.data || msg?.params?.[0]?.input || "");
      const answer = (result) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })); };
      if (mode !== "down" && data.startsWith("0xdd62ed3e")) return answer("0x" + "0".repeat(64));
      res.writeHead(429, { "content-type": "application/json" }); res.end('{"error":"rate"}');
    });
  });
  await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
  const rpcUrl = `http://127.0.0.1:${rpc.address().port}/v2/${SECRET}`;
  try {
    const signed = [];
    const acct = { ...account, signTypedData: (msg) => { signed.push(msg.primaryType); return account.signTypedData(msg); } };
    const c = uptoClientOf(UptoEvmScheme, acct, { rpcUrl, customRpc: true });
    const p = await c.createPaymentPayload(2, requirements, { extensions: declared });
    ok(p.payload?.permit2Authorization && !p.extensions && signed.join(",") === "PermitWitnessTransferFrom", "an RPC that refuses every read: the Permit2 authorization alone, no error");

    // End to end through @x402/fetch: the seller sees one paid request.
    const pr = { x402Version: 2, resource: { url: "http://x/api/policy-finder" }, accepts: [requirements], extensions: declared };
    let paidSeen = 0;
    const seller = createServer((req, res) => {
      req.resume();
      if (req.headers["payment-signature"]) { paidSeen++; res.writeHead(200, { "content-type": "application/json" }); return res.end("{}"); }
      res.writeHead(402, { "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64"), "content-type": "application/json" }); res.end("{}");
    });
    await new Promise((r) => seller.listen(0, "127.0.0.1", r));
    try {
      const client = new x402Client();
      client.register("eip155:*", c);
      const r = await wrapFetchWithPayment(fetch, client)(`http://127.0.0.1:${seller.address().port}/api/policy-finder`, { method: "POST" });
      ok(r.status === 200 && paidSeen === 1, `an approved wallet pays once while the RPC is down (status ${r.status}, paid ${paidSeen})`);

      mode = "nonce-down";
      signed.length = 0;
      paidSeen = 0;
      let err = null;
      try { await wrapFetchWithPayment(fetch, client)(`http://127.0.0.1:${seller.address().port}/api/policy-finder`, { method: "POST" }); } catch (e) { err = e; }
      const text = String(err?.message || "") + String(err?.cause?.message || "");
      ok(err && text.includes(baseRpcReadMessage(true)) && !text.includes(SECRET) && !text.includes("127.0.0.1"), `a short allowance whose nonce cannot be read fails with the fixed sentence, never the URL (got ${text.slice(0, 300)})`);
      ok(paidSeen === 0 && signed.length === 0, "and nothing was signed or sent");
    } finally { seller.close(); }
  } finally { rpc.close(); }
}

// --- 10. The reference upto facilitator verifies what this package builds.
//         Its signer reads from an in-memory model of the token, Permit2 and
//         the payment contract. The model's settleWithPermit mirrors what the
//         contract enforces: the permit's value equals the amount the payment
//         permits, and the permit's signature recovers the owner for that
//         value, Permit2 as spender and the token's current nonce; then the
//         allowance it sets and the balance cover the amount.
{
  const PERMIT_TYPES = { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };
  const tokenDomain = { name: requirements.extra.name, version: requirements.extra.version, chainId: 8453, verifyingContract: USDC_BASE };
  const proxy = getAddress(x402UptoPermit2ProxyAddress);
  const diagAbi = [...x402UptoPermit2ProxyABI, ...eip3009ABI, ...erc20AllowanceAbi];
  const chainModel = ({ allowance, nonce = 7n, balance = 10_000_000n }) => {
    const owner = getAddress(account.address);
    const allowanceOf = (o, sp) => (getAddress(o) === owner && getAddress(sp) === getAddress(PERMIT2_ADDRESS) ? allowance : 0n);
    const balanceOf = (o) => (getAddress(o) === owner ? balance : 0n);
    const call = async ({ address, functionName, args }) => {
      const at = getAddress(address);
      if (at === proxy && functionName === "PERMIT2") return getAddress(PERMIT2_ADDRESS);
      if (at === getAddress(USDC_BASE) && functionName === "balanceOf") return balanceOf(args[0]);
      if (at === getAddress(USDC_BASE) && functionName === "allowance") return allowanceOf(args[0], args[1]);
      if (at === getAddress(USDC_BASE) && functionName === "nonces") return getAddress(args[0]) === owner ? nonce : 0n;
      if (at === proxy && functionName === "settle") {
        const [p2, amount, from] = args;
        if (allowanceOf(from, PERMIT2_ADDRESS) < amount || balanceOf(from) < amount || amount > p2.permitted.amount) throw new Error("revert");
        return undefined;
      }
      if (at === proxy && functionName === "settleWithPermit") {
        const [permit, p2, amount, from] = args;
        if (permit.value !== p2.permitted.amount) throw new Error("revert: permit value must equal the permitted amount");
        const signature = `${permit.r}${permit.s.slice(2)}${Number(permit.v).toString(16).padStart(2, "0")}`;
        const recovered = await verifyTypedData({ address: from, domain: tokenDomain, types: PERMIT_TYPES, primaryType: "Permit", message: { owner: from, spender: getAddress(PERMIT2_ADDRESS), value: permit.value, nonce, deadline: permit.deadline }, signature });
        if (!recovered) throw new Error("revert: permit signature");
        if (permit.value < amount || balanceOf(from) < amount || amount > p2.permitted.amount) throw new Error("revert");
        return undefined;
      }
      throw new Error(`unmodeled read ${functionName} at ${address}`);
    };
    return {
      getAddresses: () => [requirements.extra.facilitatorAddress],
      getCode: async ({ address }) => (getAddress(address) === getAddress(USDC_BASE) ? "0x6080" : "0x"),
      verifyTypedData: (a) => verifyTypedData(a),
      readContract: async (a) => {
        if (a.functionName !== "tryAggregate") return call(a);
        const out = [];
        for (const { target, callData } of a.args[1]) {
          const { functionName, args } = decodeFunctionData({ abi: diagAbi, data: callData });
          try {
            const result = await call({ address: target, functionName, args });
            out.push({ success: true, returnData: encodeFunctionResult({ abi: diagAbi, functionName, result }) });
          } catch { out.push({ success: false, returnData: "0x" }); }
        }
        return out;
      },
      writeContract: () => { throw new Error("no writes"); },
      sendTransaction: () => { throw new Error("no writes"); },
      waitForTransactionReceipt: () => { throw new Error("no writes"); },
    };
  };
  const ctx = { getExtension: () => undefined };
  const verifyAgainst = async (allowance, payload) => new UptoFacilitatorScheme(chainModel({ allowance })).verify(payload, requirements, ctx);
  const build = async (allowance) => {
    const { signer } = signerWith(allowance);
    const raw = await uptoClientOf(UptoEvmScheme, signer, { rpcUrl: null }).createPaymentPayload(2, requirements, { extensions: declared });
    return { x402Version: 2, accepted: requirements, ...raw };
  };

  const fresh = await build(0n);
  ok(fresh.extensions?.[EIP2612_GAS_SPONSORING_KEY], "a wallet with no Permit2 allowance sends a sponsored permit");
  const v1 = await verifyAgainst(0n, fresh);
  ok(v1.isValid === true, `the reference facilitator verifies the sponsored payment of a wallet that never approved Permit2 (got ${JSON.stringify(v1)})`);
  // The next call, after the first settled: the allowance it set is spent.
  const again = await build(0n);
  const v2 = await verifyAgainst(0n, again);
  ok(v2.isValid === true, `and the next call from the same wallet verifies too (got ${JSON.stringify(v2)})`);
  const approved = await build(10n ** 12n);
  const v3 = await verifyAgainst(10n ** 12n, approved);
  ok(!approved.extensions && v3.isValid === true, `a wallet that approved Permit2 itself sends no permit and verifies (got ${JSON.stringify(v3)})`);

  // Control: an unlimited permit, properly signed, is refused by the model the
  // way the contract refuses it.
  const info = fresh.extensions[EIP2612_GAS_SPONSORING_KEY].info;
  const max = 2n ** 256n - 1n;
  const maxSig = await account.signTypedData({ domain: tokenDomain, types: PERMIT_TYPES, primaryType: "Permit", message: { owner: account.address, spender: getAddress(PERMIT2_ADDRESS), value: max, nonce: 7n, deadline: BigInt(info.deadline) } });
  const unlimited = { ...fresh, extensions: { [EIP2612_GAS_SPONSORING_KEY]: { info: { ...info, amount: max.toString(), signature: maxSig } } } };
  const v4 = await verifyAgainst(0n, unlimited);
  ok(v4.isValid === false && v4.invalidReason === "permit2_allowance_required", `control: an unlimited permit is refused as the facilitator reports it in production (got ${JSON.stringify(v4)})`);
  // Control: a permit for the amount whose signature is for another value fails.
  const forged = { ...fresh, extensions: { [EIP2612_GAS_SPONSORING_KEY]: { info: { ...info, signature: maxSig } } } };
  const v5 = await verifyAgainst(0n, forged);
  ok(v5.isValid === false, `control: a permit whose signature does not recover the owner for that value is refused (got ${JSON.stringify(v5)})`);
}

console.log(`test-upto-permit: ${pass} passed`);

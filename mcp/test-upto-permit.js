// The gas sponsoring this package answers on an upto payment (./x402-schemes.js
// uptoClientOf): of the sponsoring keys a 402 declares, only the EIP-2612
// permit is signed, for exactly the accept's amount, and only when the
// wallet's Permit2 allowance on the token is below it. The raw approve()
// transaction (erc20ApprovalGasSponsoring) is never signed.
//
// Offline: the real UptoEvmScheme with a throwaway key; the token reads
// (allowance, nonces) are answered by a stub, so no chain is read.
//
//   node mcp/test-upto-permit.js   (also run by mcp/test.js)
import { verifyTypedData, getAddress } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { PERMIT2_ADDRESS } from "@x402/evm";
import { UptoEvmScheme } from "@x402/evm/upto/client";
import { uptoClientOf, onlyPermitSponsoring, EIP2612_GAS_SPONSORING_KEY } from "./x402-schemes.js";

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

/** A signer whose token reads are answered here: the allowance given, nonce 7. */
function signerWith(allowance) {
  const reads = [];
  return {
    reads,
    signer: {
      address: account.address,
      signTypedData: (msg) => account.signTypedData(msg),
      readContract: async ({ functionName, args }) => {
        reads.push(functionName);
        if (functionName === "allowance") return BigInt(allowance);
        if (functionName === "nonces") return 7n;
        throw new Error(`unexpected read ${functionName} ${JSON.stringify(args)}`);
      },
    },
  };
}
const pay = (allowance, extensions) => {
  const { signer, reads } = signerWith(allowance);
  const client = uptoClientOf(UptoEvmScheme, signer, { rpcUrl: null });
  return client.createPaymentPayload(2, requirements, { extensions }).then((p) => ({ p, reads }));
};

// --- 1. Only the EIP-2612 key is passed on.
{
  const n = onlyPermitSponsoring(declared);
  ok(Object.keys(n).join(",") === EIP2612_GAS_SPONSORING_KEY, "of the declared keys, only eip2612GasSponsoring is passed to the scheme");
  ok(onlyPermitSponsoring({ erc20ApprovalGasSponsoring: {} }) === undefined && onlyPermitSponsoring(undefined) === undefined && onlyPermitSponsoring({ eip2612GasSponsoring: "x" }) === undefined, "nothing is passed when the 402 declares no permit key");
}

// --- 2. No allowance: a permit for exactly the accept's amount, to Permit2.
{
  const { p, reads } = await pay(0, declared);
  const ext = p.extensions || {};
  ok(Object.keys(ext).join(",") === EIP2612_GAS_SPONSORING_KEY, `a wallet with no Permit2 allowance signs the EIP-2612 permit and nothing else (got ${Object.keys(ext).join(",") || "none"})`);
  const info = ext[EIP2612_GAS_SPONSORING_KEY]?.info || {};
  ok(info.amount === requirements.amount, `the permit is for the accept's amount, the ceiling every cap holds against (got ${info.amount})`);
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
  ok(valid, "the permit's signature verifies for exactly that amount, spender and nonce");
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

console.log(`test-upto-permit: ${pass} passed`);

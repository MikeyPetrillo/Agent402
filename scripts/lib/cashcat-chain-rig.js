// A stub Robinhood Chain (eip155:4663) for CASHCAT suites: the pinned
// CASHCAT/USDG pool priced at $0.04 a CASHCAT, the token's pinned runtime
// code (scripts/fixtures/cashcat-token-code.hex), Permit2 and its proxy, and a
// relayer send that mines a Transfer to the witness. Nothing leaves this
// machine. Shared by scripts/test-cashcat-paid.js and
// scripts/test-402-header-budget.js.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { keccak256, toHex, pad, parseAbi, decodeFunctionData, encodeFunctionResult, encodeEventTopics, encodeAbiParameters, parseTransaction, isAddressEqual } from "viem";

const lc = (a) => String(a).toLowerCase();
export const RH = "eip155:4663";
export const CC = "0x020bfC650A365f8BB26819deAAbF3E21291018b4";
export const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const PROXY = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001";
export const TREASURY = "0x00000000000000000000000000000000000ab0de";
// The pinned CASHCAT/USDG pool (src/cashcat-quote.js CASHCAT_POOLS) and the
// token's pinned runtime code, read from the fixture.
export const POOL_D = "0x4B0c312fFbB068F6a0bEa128759E35d94B94D0E1";
const TOKEN_CODE = readFileSync(new URL("../fixtures/cashcat-token-code.hex", import.meta.url), "utf8").trim();
export const ABI = parseAbi([
  "function getPool(address,address,uint24) view returns (address)",
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function observe(uint32[]) view returns (int56[],uint160[])",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function PERMIT2() view returns (address)",
  "function nonceBitmap(address,uint256) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function settle(((address token,uint256 amount) permitted,uint256 nonce,uint256 deadline) permit,address owner,(address to,uint256 validAfter) witness,bytes signature)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export function stubChain() {
  const st = { block: 100n, sends: [], receipts: new Map(), noReceipt: false, nonces: new Map() };
  const raw = 0.04 * 1e6 / 1e18; // $0.04 per CASHCAT, CASHCAT token0 (18), USDG token1 (6)
  const tick = BigInt(Math.floor(Math.log(raw) / Math.log(1.0001)));
  const call = ({ to, data }) => {
    let d;
    try { d = decodeFunctionData({ abi: ABI, data }); } catch { return "0x"; }
    const r = (v) => encodeFunctionResult({ abi: ABI, functionName: d.functionName, result: v });
    switch (d.functionName) {
      case "getPool": {
        const [a, b, fee] = d.args;
        return r(fee === 10000 && [lc(a), lc(b)].sort().join() === [lc(CC), lc(USDG)].sort().join() ? POOL_D : "0x0000000000000000000000000000000000000000");
      }
      case "slot0": return r([BigInt(Math.floor(Math.sqrt(raw) * 2 ** 96)), Number(tick), 1, 100, 100, 0, true]);
      case "liquidity": return r(10n ** 18n);
      case "token0": return r(CC);
      case "observe": return r([[0n, tick * BigInt(d.args[0][0])], [0n, 0n]]);
      case "balanceOf": return r(isAddressEqual(to, USDG) && isAddressEqual(d.args[0], POOL_D) ? 50_000n * 10n ** 6n : 10n ** 24n);
      case "decimals": return r(isAddressEqual(to, CC) ? 18 : 6);
      case "PERMIT2": return r(PERMIT2);
      case "nonceBitmap": return r(0n);
      case "allowance": return r((1n << 255n));
      case "settle": return "0x"; // the simulation succeeds
      default: return "0x";
    }
  };
  const receiptOf = (hash, from, to, logs) => ({
    transactionHash: hash, blockHash: pad(toHex(st.block), { size: 32 }), blockNumber: toHex(st.block), transactionIndex: "0x0",
    from, to, status: "0x1", gasUsed: "0x15f90", cumulativeGasUsed: "0x15f90", effectiveGasPrice: "0x3b9aca00",
    type: "0x2", contractAddress: null, logsBloom: "0x" + "00".repeat(256),
    logs: logs.map((l, i) => ({ ...l, blockNumber: toHex(st.block), blockHash: pad(toHex(st.block), { size: 32 }), transactionHash: hash, transactionIndex: "0x0", logIndex: toHex(i), removed: false })),
  });
  const handle = async (method, params) => {
    switch (method) {
      case "eth_chainId": return toHex(4663);
      case "eth_blockNumber": return toHex(st.block);
      case "eth_gasPrice": return "0x3b9aca00";
      case "eth_maxPriorityFeePerGas": return "0x0";
      case "eth_getBalance": return toHex(10n ** 18n);
      case "eth_getTransactionCount": return toHex(st.nonces.get(lc(params[0])) || 0);
      case "eth_estimateGas": return toHex(120_000);
      case "eth_getCode": return isAddressEqual(params[0], CC) ? TOKEN_CODE : [PERMIT2, PROXY, USDG].some((a) => isAddressEqual(params[0], a)) ? "0x6080" : "0x";
      case "eth_call": return call(params[0]);
      case "eth_sendRawTransaction": {
        const tx = parseTransaction(params[0]);
        const hash = keccak256(params[0]);
        const from = await import("viem").then((v) => v.recoverTransactionAddress({ serializedTransaction: params[0] }));
        st.nonces.set(lc(from), (st.nonces.get(lc(from)) || 0) + 1);
        st.sends.push({ hash, to: tx.to, data: tx.data, from });
        if (st.noReceipt) return hash;
        st.block++;
        const { args } = decodeFunctionData({ abi: ABI, data: tx.data });
        const [permit, owner, witness] = args;
        st.receipts.set(hash, receiptOf(hash, from, tx.to, [{ address: permit.permitted.token, topics: encodeEventTopics({ abi: ABI, eventName: "Transfer", args: { from: owner, to: witness.to } }), data: encodeAbiParameters([{ type: "uint256" }], [permit.permitted.amount]) }]));
        return hash;
      }
      case "eth_getTransactionReceipt": return st.receipts.get(params[0]) || null;
      case "eth_getBlockByNumber": return { number: params[0], timestamp: toHex(Math.floor(Date.now() / 1000)), baseFeePerGas: "0x1" };
      default: return null;
    }
  };
  const server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => { b += c; });
    req.on("end", async () => {
      let body;
      try { body = JSON.parse(b); } catch { res.writeHead(400).end(); return; }
      const one = async (m) => { try { return { jsonrpc: "2.0", id: m.id, result: await handle(m.method, m.params || []) }; } catch (e) { return { jsonrpc: "2.0", id: m.id, error: { code: -32603, message: e.message } }; } };
      const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  return { st, server };
}


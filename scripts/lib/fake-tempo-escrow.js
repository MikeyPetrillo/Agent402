// A Tempo chain small enough to run inside a test: the TIP-1034 channel escrow
// precompile's state machine behind a JSON-RPC surface, for the session suites
// (scripts/test-mpp-sessions.js). It holds no network socket: a viem client
// built on `transport()` talks to it in process.
//
// What it keeps honest (the parts a session server's safety rests on):
//   - open: the deposit and descriptor come from the signed transaction's own
//     calldata and recovered sender, never from the credential;
//   - settle and close: sent by the payee or the operator only, a voucher
//     signature checked against the channel's authorized signer, amounts
//     bounded by the deposit, never below what already settled;
//   - requestClose and withdraw: the payer's own exit, withdraw only after the
//     grace period.
// It is not a consensus model: every transaction is mined at once, fees are
// free, and balances are counters the suites read.
import { pushAll } from "./spread-safe.js";
import { custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, keccak256 } from "viem";
import { Transaction } from "viem/tempo";
import { Session } from "mppx/tempo";

const { Channel, Voucher, escrowAbi } = Session.Precompile;
const { tip20ChannelEscrow } = Session.Precompile.Constants;

export const FAKE_CLOSE_GRACE_SECONDS = 900;
const lower = (s) => String(s).toLowerCase();
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const ZERO32 = `0x${"0".repeat(64)}`;

function eventLog({ address, eventName, args, blockNumber, txHash, logIndex }) {
  const abiItem = escrowAbi.find((x) => x.type === "event" && x.name === eventName);
  const topics = encodeEventTopics({ abi: escrowAbi, eventName, args });
  const plain = abiItem.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(plain, plain.map((i) => args[i.name]));
  return { address, topics, data, blockNumber: hex(blockNumber), blockHash: ZERO32.replace(/0$/, "1"), transactionHash: txHash, transactionIndex: "0x0", logIndex: hex(logIndex), removed: false };
}

/**
 * @param {object} [o]
 * @param {number} [o.chainId] the chain id every channel id and voucher binds
 * @param {string} [o.escrow] the escrow address
 * @param {() => number} [o.now] unix seconds; the suites move it forward
 */
export function createFakeTempo({ chainId = 4217, escrow = tip20ChannelEscrow, now = () => Math.floor(Date.now() / 1000) } = {}) {
  const channels = new Map(); // channelId -> { descriptor, settled, deposit, closeRequestedAt }
  const receipts = new Map(); // txHash -> receipt
  const logs = [];
  const paid = new Map(); // payee -> total settled to it (raw units)
  const refunded = new Map(); // payer -> total refunded
  const calls = []; // every rpc method name, in order
  const sent = []; // { fn, from, channelId }
  let block = 100n;
  let failSends = null; // (fn) => Error | null
  let failReads = false;
  let delayMs = 0; // every rpc call waits this long (a slow chain)

  const stateOf = (id) => {
    const c = channels.get(lower(id));
    return { settled: c ? c.settled : 0n, deposit: c ? c.deposit : 0n, closeRequestedAt: c ? c.closeRequestedAt : 0 };
  };
  const idOf = (d) => lower(Channel.computeId({ ...d, chainId, escrow }));
  const bump = (map, key, by) => map.set(lower(key), (map.get(lower(key)) || 0n) + by);
  const revert = (why) => { const e = new Error(`execution reverted: ${why}`); e.code = 3; e.data = "0x"; return e; };

  function signerOk(descriptor, cumulativeAmount, signature) {
    const channelId = idOf(descriptor);
    try { return Voucher.verifyVoucher(escrow, chainId, { channelId, cumulativeAmount, signature }, Channel.resolveAuthorizedSigner(descriptor)); } catch { return false; }
  }

  function apply(from, data, txHash) {
    const { functionName, args } = decodeFunctionData({ abi: escrowAbi, data });
    const out = [];
    const emit = (eventName, a) => out.push(eventLog({ address: escrow, eventName, args: a, blockNumber: block, txHash, logIndex: out.length }));
    const [descriptor] = args;
    const id = idOf(descriptor);
    const c = channels.get(id);
    if (!c || c.deposit === 0n) throw revert("channel not found");
    const isPayee = lower(from) === lower(descriptor.payee) || (BigInt(descriptor.operator) !== 0n && lower(from) === lower(descriptor.operator));
    const isPayer = lower(from) === lower(descriptor.payer);
    sent.push({ fn: functionName, from: lower(from), channelId: id });
    if (functionName === "topUp") {
      if (!isPayer) throw revert("not payer");
      c.deposit += args[1];
      c.closeRequestedAt = 0;
      emit("TopUp", { channelId: id, payer: descriptor.payer, payee: descriptor.payee, additionalDeposit: args[1], newDeposit: c.deposit });
    } else if (functionName === "settle") {
      const [, cumulativeAmount, signature] = args;
      if (!isPayee) throw revert("not payee");
      if (cumulativeAmount > c.deposit) throw revert("amount exceeds deposit");
      if (cumulativeAmount <= c.settled) throw revert("amount not increasing");
      if (!signerOk(descriptor, cumulativeAmount, signature)) throw revert("invalid signature");
      const delta = cumulativeAmount - c.settled;
      c.settled = cumulativeAmount;
      bump(paid, descriptor.payee, delta);
      emit("Settled", { channelId: id, payer: descriptor.payer, payee: descriptor.payee, cumulativeAmount, deltaPaid: delta, newSettled: c.settled });
    } else if (functionName === "close") {
      const [, cumulativeAmount, captureAmount, signature] = args;
      if (!isPayee) throw revert("not payee");
      if (captureAmount < c.settled || captureAmount > cumulativeAmount || captureAmount > c.deposit) throw revert("capture out of range");
      if (captureAmount > c.settled && !signerOk(descriptor, cumulativeAmount, signature)) throw revert("invalid signature");
      const delta = captureAmount - c.settled;
      const refund = c.deposit - captureAmount;
      bump(paid, descriptor.payee, delta);
      bump(refunded, descriptor.payer, refund);
      emit("ChannelClosed", { channelId: id, payer: descriptor.payer, payee: descriptor.payee, settledToPayee: captureAmount, refundedToPayer: refund });
      c.settled = captureAmount;
      c.deposit = 0n;
      c.closeRequestedAt = 0;
      c.closed = true;
    } else if (functionName === "requestClose") {
      if (!isPayer) throw revert("not payer");
      if (c.closeRequestedAt === 0) c.closeRequestedAt = now();
      emit("CloseRequested", { channelId: id, payer: descriptor.payer, payee: descriptor.payee, closeGraceEnd: BigInt(c.closeRequestedAt + FAKE_CLOSE_GRACE_SECONDS) });
    } else if (functionName === "withdraw") {
      if (!isPayer) throw revert("not payer");
      if (c.closeRequestedAt === 0 || now() < c.closeRequestedAt + FAKE_CLOSE_GRACE_SECONDS) throw revert("grace period not over");
      const refund = c.deposit - c.settled;
      bump(refunded, descriptor.payer, refund);
      emit("ChannelClosed", { channelId: id, payer: descriptor.payer, payee: descriptor.payee, settledToPayee: c.settled, refundedToPayer: refund });
      c.deposit = 0n;
      c.closeRequestedAt = 0;
      c.closed = true;
    } else {
      throw revert(`unsupported ${functionName}`);
    }
    return out;
  }

  function mine(raw) {
    const tx = Transaction.deserialize(raw);
    const txHash = keccak256(raw);
    if (receipts.has(txHash)) return txHash;
    const from = tx.from;
    if (!from) throw revert("unsigned transaction");
    const list = Array.isArray(tx.calls) && tx.calls.length ? tx.calls : [{ to: tx.to, data: tx.data }];
    const call = list[list.length - 1];
    if (lower(call.to) !== lower(escrow)) throw revert("not the escrow");
    const { functionName, args } = decodeFunctionData({ abi: escrowAbi, data: call.data });
    if (failSends) { const e = failSends(functionName); if (e) throw e; }
    block += 1n;
    let txLogs;
    if (functionName === "open") {
      const [payee, operator, token, deposit, salt, authorizedSigner] = args;
      const expiringNonceHash = Channel.computeExpiringNonceHash(Channel.transactionForExpiringNonceHash({ feePayer: false, transaction: tx }), { sender: from });
      const descriptor = { payer: from, payee, operator, token, salt, authorizedSigner, expiringNonceHash };
      const id = idOf(descriptor);
      if (channels.has(id)) throw revert("channel exists");
      if (deposit <= 0n) throw revert("zero deposit");
      channels.set(id, { descriptor, settled: 0n, deposit, closeRequestedAt: 0, closed: false });
      sent.push({ fn: "open", from: lower(from), channelId: id });
      txLogs = [eventLog({ address: escrow, eventName: "ChannelOpened", args: { channelId: id, payer: from, payee, operator, token, authorizedSigner, salt, expiringNonceHash, deposit }, blockNumber: block, txHash, logIndex: 0 })];
    } else {
      txLogs = apply(from, call.data, txHash);
    }
    pushAll(logs, txLogs);
    receipts.set(txHash, {
      transactionHash: txHash, transactionIndex: "0x0", blockHash: ZERO32.replace(/0$/, "1"), blockNumber: hex(block), from, to: escrow,
      cumulativeGasUsed: "0x5208", gasUsed: "0x5208", effectiveGasPrice: "0x1", contractAddress: null, logs: txLogs, logsBloom: `0x${"0".repeat(512)}`, status: "0x1", type: "0x76",
    });
    return txHash;
  }

  function read(data) {
    const { functionName, args } = decodeFunctionData({ abi: escrowAbi, data });
    const result = (() => {
      if (functionName === "getChannelState") return stateOf(args[0]);
      if (functionName === "getChannelStatesBatch") return args[0].map(stateOf);
      if (functionName === "getChannel") return { descriptor: args[0], state: stateOf(idOf(args[0])) };
      if (functionName === "verifyVoucher") return signerOk(args[0], args[1], args[2]);
      if (functionName === "CLOSE_GRACE_PERIOD") return BigInt(FAKE_CLOSE_GRACE_SECONDS);
      throw revert(`unsupported read ${functionName}`);
    })();
    return encodeFunctionResult({ abi: escrowAbi, functionName, result });
  }

  const blockOf = (n) => ({
    number: hex(n), hash: ZERO32.replace(/0$/, "1"), parentHash: ZERO32, timestamp: hex(now()), baseFeePerGas: "0x1", gasLimit: "0x1c9c380", gasUsed: "0x0",
    miner: `0x${"0".repeat(40)}`, nonce: "0x0000000000000000", difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", size: "0x0", stateRoot: ZERO32, receiptsRoot: ZERO32,
    transactionsRoot: ZERO32, sha3Uncles: ZERO32, logsBloom: `0x${"0".repeat(512)}`, mixHash: ZERO32, transactions: [], uncles: [],
  });

  async function request({ method, params = [] }) {
    calls.push(method);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (failReads && method !== "eth_chainId") throw Object.assign(new Error("fake rpc: reads are failing"), { code: -32603 });
    switch (method) {
      case "eth_chainId": return hex(chainId);
      case "eth_blockNumber": return hex(block);
      case "eth_getBlockByNumber": return blockOf(params[0] === "latest" || params[0] === "pending" || params[0] == null ? block : BigInt(params[0]));
      case "eth_gasPrice": case "eth_maxPriorityFeePerGas": return "0x1";
      case "eth_estimateGas": return "0x186a0";
      case "eth_getTransactionCount": return "0x0";
      case "eth_getBalance": return hex(10n ** 24n);
      case "eth_getCode": return "0x";
      case "eth_feeHistory": return { oldestBlock: hex(block), baseFeePerGas: ["0x1", "0x1"], gasUsedRatio: [0], reward: [["0x1"]] };
      case "eth_call": {
        const [tx] = params;
        if (tx?.to && lower(tx.to) === lower(escrow) && tx.data) {
          try { return read(tx.data); } catch (e) { if (e.code === 3) { /* a simulated write: nothing to answer */ return "0x"; } throw e; }
        }
        // Anything else (a token balance, a fee lookup): a generous word.
        return `0x${(10n ** 24n).toString(16).padStart(64, "0")}`;
      }
      case "eth_sendRawTransaction": return mine(params[0]);
      case "eth_sendRawTransactionSync": return receipts.get(mine(params[0]));
      case "eth_getTransactionReceipt": return receipts.get(params[0]) || null;
      case "eth_getTransactionByHash": return receipts.has(params[0]) ? { hash: params[0], blockNumber: receipts.get(params[0]).blockNumber, from: receipts.get(params[0]).from } : null;
      case "eth_getLogs": {
        const f = params[0] || {};
        const from = f.fromBlock && f.fromBlock !== "earliest" ? BigInt(f.fromBlock) : 0n;
        const to = f.toBlock && f.toBlock !== "latest" ? BigInt(f.toBlock) : block;
        return logs.filter((l) => {
          const n = BigInt(l.blockNumber);
          if (n < from || n > to) return false;
          if (f.address && lower(l.address) !== lower(Array.isArray(f.address) ? f.address[0] : f.address)) return false;
          return (f.topics || []).every((t, i) => t == null || (Array.isArray(t) ? t.map(lower).includes(lower(l.topics[i])) : lower(t) === lower(l.topics[i])));
        });
      }
      default: throw Object.assign(new Error(`fake rpc: ${method} is not served`), { code: -32601 });
    }
  }

  return {
    chainId, escrow,
    request,
    /** A viem transport over this chain. */
    transport: () => custom({ request }, { retryCount: 0 }),
    /** The escrow's view of a channel: { settled, deposit, closeRequestedAt }. */
    channel: (id) => stateOf(id),
    /** Raw units the escrow paid to `payee` so far. */
    paidTo: (payee) => paid.get(lower(payee)) || 0n,
    /** Raw units the escrow gave back to `payer` so far. */
    refundedTo: (payer) => refunded.get(lower(payer)) || 0n,
    /** Transactions the escrow accepted: [{ fn, from, channelId }]. */
    sent: () => [...sent],
    rpcCalls: () => [...calls],
    /** Make the next sends fail: `fn(functionName)` returns an Error or null. */
    failSends(fn) { failSends = fn; },
    failReads(on) { failReads = Boolean(on); },
    /** Make every rpc call wait `ms` (0 to stop). */
    setDelay(ms) { delayMs = Math.max(0, Number(ms) || 0); },
    mineBlock() { block += 1n; },
    /** Serve this chain as JSON-RPC over HTTP on a kernel-chosen port (for a
     *  server booted in a child process). Resolves { url, close }. */
    async listen() {
      const { createServer } = await import("node:http");
      const one = async (m) => {
        try { return { jsonrpc: "2.0", id: m.id ?? null, result: await request({ method: m.method, params: m.params || [] }) }; }
        catch (e) { return { jsonrpc: "2.0", id: m.id ?? null, error: { code: Number(e?.code) || -32000, message: String(e?.message || e), ...(e?.data ? { data: e.data } : {}) } }; }
      };
      const server = createServer((req, res) => {
        let body = "";
        req.on("data", (d) => { body += d; });
        req.on("end", async () => {
          let out;
          try { const m = JSON.parse(body); out = Array.isArray(m) ? await Promise.all(m.map(one)) : await one(m); }
          catch { out = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }; }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(out));
        });
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
    },
  };
}

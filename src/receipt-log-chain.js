// The receipt log's transaction, as pure functions: what a root transaction
// carries and what it may cost. Nothing here holds a key, reads a setting or
// talks to a network. The server never sends this transaction; the daily job
// does (scripts/receipt-log-publish-job.js), from a wallet of its own.
//
// The transaction is as small as one can be: the wallet sends zero value to
// its own address, and the data is the commitment text as UTF-8 bytes
// (`agent402-receipt-log:v1:<day>:<root>`). No contract is called, so nothing
// can revert and no token can move.
//
// THE CAP IS HELD BY THE TRANSACTION ITSELF (capPlan). The full fee has two
// parts on this chain: execution (gas used times the price paid per gas) and
// a data fee the chain adds for the transaction's bytes. Before signing:
//   - the chain's own quote for the data fee is read; with no quote, or a
//     quote that alone is over the cap, nothing is signed;
//   - twice that quote is set aside as the data fee reserve;
//   - the fee limit the transaction carries is set so that the gas limit
//     times that fee limit, plus the reserve, is at most the cap. The chain
//     cannot charge more for execution than the limits a transaction carries.
// The data fee is charged by the chain outside those limits, so that part
// rests on the quote: it would have to more than double between the quote
// and the next block to pass the reserve. The job reads the fee really paid
// from the receipt and stops sending when one ever passes the cap.
// The cap is in USD and the limits are in wei, turned at a deliberately high
// ETH price, so the cap holds when the price rises.

/** A root transaction never asks for more gas than this. */
export const GAS_LIMIT_MAX = 60_000n;
/** The data fee reserve is this many times the chain's quote. */
export const DATA_FEE_MARGIN = 2n;
/** The ETH price the cap is turned into wei at, unless the caller gives one. */
export const CAP_ETH_USD = 5000;

/** The commitment text as transaction data (0x hex of its UTF-8 bytes). */
export function commitmentData(text) { return `0x${Buffer.from(String(text), "utf8").toString("hex")}`; }
/** Read transaction data back to its text, or null when it is not hex. */
export function commitmentFromData(data) {
  const m = /^0x((?:[0-9a-fA-F]{2})*)$/.exec(String(data ?? ""));
  return m ? Buffer.from(m[1], "hex").toString("utf8") : null;
}
const isWei = (v) => typeof v === "bigint" && v >= 0n;
/** USD as wei at `ethUsd` an ETH, rounded down. */
export function usdToWei(usd, ethUsd = CAP_ETH_USD) { return BigInt(Math.floor((Number(usd) / Number(ethUsd)) * 1e9)) * 1_000_000_000n; }
/** Wei as USD at `ethUsd` an ETH. */
export function weiToUsd(wei, ethUsd = CAP_ETH_USD) { return (Number(BigInt(wei)) / 1e18) * Number(ethUsd); }
/**
 * Turn what the chain reported ({ nonce, gas, baseFeeWei, tipWei, dataFeeWei })
 * into the plan to sign, or refuse. Answers
 * { ok: true, plan: { nonce, gas, maxFeePerGas, maxPriorityFeePerGas, dataReserveWei, capWei, worstUsd } }
 * or { ok: false, note }. An accepted plan has gas * maxFeePerGas + dataReserveWei <= capWei.
 */
export function capPlan(raw, capUsd, { ethUsd = CAP_ETH_USD } = {}) {
  const no = (note) => ({ ok: false, note });
  if (!raw || !(Number(capUsd) > 0)) return no("no cap or no plan");
  const { gas, baseFeeWei, tipWei, dataFeeWei } = raw;
  if (!isWei(gas) || gas === 0n || !isWei(baseFeeWei) || !isWei(tipWei)) return no("the chain gave no usable gas or fee figure");
  if (!isWei(dataFeeWei)) return no("the chain gave no data fee quote");
  if (gas > GAS_LIMIT_MAX) return no("the gas limit is over the bound");
  const capWei = usdToWei(capUsd, ethUsd);
  const dataReserveWei = dataFeeWei * DATA_FEE_MARGIN;
  if (dataReserveWei >= capWei) return no("the data fee quote puts the fee over the cap");
  const room = (capWei - dataReserveWei) / gas;
  if (room < baseFeeWei + tipWei) return no("the fee the chain asks is over the cap");
  const want = baseFeeWei * 2n + tipWei;
  const maxFeePerGas = want < room ? want : room;
  const maxPriorityFeePerGas = tipWei < maxFeePerGas ? tipWei : maxFeePerGas;
  return { ok: true, plan: { nonce: raw.nonce, gas, maxFeePerGas, maxPriorityFeePerGas, dataReserveWei, capWei, worstUsd: weiToUsd(gas * maxFeePerGas + dataReserveWei, ethUsd) } };
}
/** Is this plan still inside its own cap? The last check before a key signs. */
export function planWithinCap(plan) {
  return !!plan && isWei(plan.gas) && plan.gas <= GAS_LIMIT_MAX && isWei(plan.maxFeePerGas) && isWei(plan.maxPriorityFeePerGas) && plan.maxPriorityFeePerGas <= plan.maxFeePerGas && isWei(plan.dataReserveWei) && isWei(plan.capWei) && plan.gas * plan.maxFeePerGas + plan.dataReserveWei <= plan.capWei;
}

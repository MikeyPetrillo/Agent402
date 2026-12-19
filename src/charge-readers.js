// Did this exact payment of ours settle? Asked after a seller failed a paid
// call, once its credential can no longer settle, and answered by the mark each
// rail fixes at signing, so another payment to the same seller never counts:
//   EVM       the EIP-3009 nonce (src/evm-authorization-state.js)
//   Solana    the transaction's memo
//   Algorand  the transaction id
//   Tempo     the transfer's memo (tempoPaymentCharged, src/tempo-buyer.js)
// Each resolves true (settled), false (it did not, and cannot now) or null (not
// readable now: ask again). `notBefore` is when the first reading can be final.
// A reader holds only the few fields it needs, never the call it is about.
import algosdk from "algosdk";
import { readJsonCapped } from "./capped-body.js";
import { ALGORAND_INDEXERS } from "./payment-verify.js";
import { confirmEvmAuthorizationUnused } from "./evm-authorization-state.js";

const at = (read, notBefore) => Object.assign(read, { notBefore });

/** EVM: `auth` is the signed EIP-3009 authorization, `untilUnix` its last second. */
export function evmChargeReader({ chain, token, from, nonce, untilUnix, check = confirmEvmAuthorizationUnused }) {
  return at(async () => {
    const v = await check({ token, authorizer: from, nonce, chain, wallet: from, untilUnix, pollMs: 5_000, maxWaitMs: 30_000 });
    return v?.debited === true ? true : v?.debited === false && v.expired === true ? false : null;
  }, untilUnix * 1000);
}

// A transaction lands within 150 blocks of its blockhash (about a minute); the
// finalized chain's own clock must be past this before "no" is an answer.
const SVM_LIFE_S = 150;
/** Solana: finds our memo among the wallet's finalized transactions. */
export function svmChargeReader({ wallet, memo, sentAtUnix, rpcCall }) {
  if (!memo) return null;
  return at(async () => {
    const call = rpcCall || (await import("./solana-buyer.js")).rpcCall;
    const { USDC_MINT } = await import("./solana-buyer.js");
    const slot = await call("getSlot", [{ commitment: "finalized" }]);
    const time = await call("getBlockTime", [slot]);
    if (!Number.isInteger(slot) || !(time > sentAtUnix + SVM_LIFE_S)) return null;
    const account = (await call("getTokenAccountsByOwner", [wallet, { mint: USDC_MINT }, { encoding: "jsonParsed" }]))?.value?.[0]?.pubkey;
    if (!account) return null;
    const list = await call("getSignaturesForAddress", [account, { limit: 1000, commitment: "finalized", minContextSlot: slot }]);
    if (!Array.isArray(list)) return null;
    // The node writes a memo as "[length] text", and several joined by "; ".
    const mark = `[${Buffer.byteLength(memo)}] ${memo}`;
    if (list.some((s) => !s.err && typeof s.memo === "string" && s.memo.includes(mark))) return true;
    // A full page that does not reach back to the payment cannot say no.
    return list.length < 1000 || list.at(-1).blockTime < sentAtUnix - 60 ? false : null;
  }, (sentAtUnix + SVM_LIFE_S + 30) * 1000);
}

/** The payment transaction in an x402 Algorand payload: { id, lastValid }, or null. */
export function avmPaymentOf(payload) {
  try {
    const { paymentGroup, paymentIndex } = payload.payload;
    const { txn } = algosdk.decodeSignedTransaction(new Uint8Array(Buffer.from(paymentGroup[Number.isInteger(paymentIndex) ? paymentIndex : 0], "base64")));
    return { id: txn.txID(), lastValid: Number(txn.lastValid) };
  } catch { return null; }
}
const AVM_ROUND_MS = 3000;
/** Algorand: the indexer's answer for this transaction id; "no" only from one
 *  that has read past the transaction's last valid round. */
export function avmChargeReader({ payload, validRounds, indexers = ALGORAND_INDEXERS, fetchImpl = fetch, now = Date.now() }) {
  const tx = avmPaymentOf(payload);
  if (!tx) return null;
  const get = (base, path) => fetchImpl(`${String(base).replace(/\/$/, "")}${path}`, { signal: AbortSignal.timeout(8000) });
  return at(async () => {
    for (const base of indexers) {
      try {
        const round = Number((await readJsonCapped(await get(base, "/health")))?.round);
        const res = await get(base, `/v2/transactions/${tx.id}`);
        if (res.ok && (await readJsonCapped(res))?.transaction?.["confirmed-round"]) return true;
        if (res.status === 404 && round > tx.lastValid) return false;
      } catch { /* the next indexer */ }
    }
    return null;
  }, now + validRounds * AVM_ROUND_MS + 20_000);
}

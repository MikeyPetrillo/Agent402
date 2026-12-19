// Did this exact payment of ours settle? Asked after a seller failed a paid
// call, once its credential can no longer settle, and answered by the mark each
// rail fixes at signing, so another payment to the same seller never counts:
//   EVM       the EIP-3009 nonce (src/evm-authorization-state.js)
//   Solana    our signature on the transaction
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
const SVM_READS_MAX = 60;
/** Solana: finds the transaction that carries our own signature, among the ones
 *  finalized on the account it is paid from since it was signed. `mark` is the
 *  payload's (src/solana-buyer.js); a memo finds it only when it is our nonce,
 *  never when the seller chose it. */
export function svmChargeReader({ mark, sentAtUnix, rpcCall }) {
  if (!mark?.signature || !mark.account) return null;
  return at(async () => {
    const call = rpcCall || (await import("./solana-buyer.js")).rpcCall;
    const slot = await call("getSlot", [{ commitment: "finalized" }]);
    const time = await call("getBlockTime", [slot]);
    if (!Number.isInteger(slot) || !(time > sentAtUnix + SVM_LIFE_S)) return null;
    const list = await call("getSignaturesForAddress", [mark.account, { limit: 1000, commitment: "finalized", minContextSlot: slot }]);
    // A full page that does not reach back to the payment cannot say no.
    if (!Array.isArray(list) || (list.length >= 1000 && !(list.at(-1).blockTime < sentAtUnix - 60))) return null;
    // A row with no time is read too: it may be the one.
    const rows = list.filter((s) => !s.err && !(s.blockTime < sentAtUnix - 60) && !(s.blockTime > sentAtUnix + 2 * SVM_LIFE_S));
    if (mark.nonce && rows.some((s) => typeof s.memo === "string" && s.memo.includes(mark.nonce))) return true;
    // The rest are told apart by signature; past the bound it is not known.
    if (rows.length > SVM_READS_MAX) return null;
    for (const row of rows) {
      const tx = await call("getTransaction", [row.signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 1 }]);
      const signatures = tx?.transaction?.signatures;
      if (!Array.isArray(signatures)) return null;
      if (signatures.includes(mark.signature)) return true;
    }
    return false;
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

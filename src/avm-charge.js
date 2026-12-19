// Whether an Algorand payment we signed was confirmed: its transaction id is
// fixed at signing, so the indexer answers for this payment alone.
import algosdk from "algosdk";
import { readJsonCapped } from "./capped-body.js";
import { ALGORAND_INDEXERS } from "./payment-verify.js";

/** The id of the payment transaction in an x402 Algorand payload, or null. */
export function avmPaymentTxId(payload) {
  try {
    const group = payload?.payload?.paymentGroup;
    const text = group[Number.isInteger(payload.payload.paymentIndex) ? payload.payload.paymentIndex : 0];
    return algosdk.decodeSignedTransaction(new Uint8Array(Buffer.from(text, "base64"))).txn.txID();
  } catch { return null; }
}

/** True once the payment is confirmed; false when it is not by the end of the
 *  wait (it may still be valid then: the caller reads that as not shown); null
 *  when no indexer answered. */
export async function avmPaymentCharged(payload, { indexers = ALGORAND_INDEXERS, fetchImpl = fetch, maxWaitMs = 3 * 60_000, pollMs = 15_000, sleep = (ms) => new Promise((r) => { setTimeout(r, ms).unref?.(); }) } = {}) {
  const id = avmPaymentTxId(payload);
  if (!id) return null;
  let answered = false;
  for (let waited = 0; ; waited += pollMs) {
    for (const base of indexers) {
      try {
        const res = await fetchImpl(`${String(base).replace(/\/+$/, "")}/v2/transactions/${id}`, { signal: AbortSignal.timeout(8000) });
        if (res.status === 404) { answered = true; continue; }
        if (res.ok && (await readJsonCapped(res))?.transaction?.["confirmed-round"]) return true;
      } catch { /* the next indexer, or the next poll */ }
    }
    if (waited >= maxWaitMs) return answered ? false : null;
    await sleep(pollMs);
  }
}

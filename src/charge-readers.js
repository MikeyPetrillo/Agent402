// Did this exact payment of ours settle? Asked after a seller failed a paid
// call, once its credential can no longer settle, and answered by the mark each
// rail fixes at signing, so another payment to the same seller does not count,
// except one of the same amount and memo when a Tempo payment is sponsored:
//   EVM       the EIP-3009 nonce (src/evm-authorization-state.js)
//   Solana    our signature on the transaction
//   Algorand  the transaction id
//   Tempo     the transaction hash, or the transfer's memo when sponsored
//             (tempoPaymentCharged, src/tempo-buyer.js)
// Each resolves true (settled, or a Solana account too full to read), false (it
// did not, and cannot now) or null (not readable now: ask again). `notBefore` is when the first reading can be final.
// A reader holds only the few fields it needs, never the call it is about.
import algosdk from "algosdk";
import { readJsonCapped } from "./capped-body.js";
import { ALGORAND_INDEXERS } from "./payment-verify.js";
import { confirmEvmAuthorizationUnused } from "./evm-authorization-state.js";
import { pushAll } from "./spread-safe.js";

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
const SVM_PAGES_MAX = 5; // of 1000 rows each, back to when the payment was signed
const SVM_READS_MAX = 150; // transactions read in one reading
const SVM_ROWS_MAX = 600; // and over all the readings of one payment
const SVM_ROWS_SEEN = 100; // read by the last try, with more left: the account was not read in full
const SVM_READ_GAP_MS = 250; // between two of them
const MEMO_PROGRAM_RE = /^Memo(?:1Uhk|Sq4g)/;
const SVM_BUSY_ADDRESS = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // the USDC mint: named in transactions all the time
/** Solana: finds the transaction that carries our own signature, among the ones
 *  finalized on the account it is paid from since it was signed. `mark` is the
 *  payload's (src/solana-buyer.js). Our own nonce tells it by memo; under a memo
 *  the seller chose, the transactions themselves are read. An account that
 *  cannot be read in full is answered as charged under a seller's memo, and as
 *  not readable under our own nonce: either way the spend stays booked. "No"
 *  takes two readings that both say it. */
export function svmChargeReader({ mark, sentAtUnix, rpcCall, gapMs = SVM_READ_GAP_MS }) {
  if (!mark?.signature || !mark.account) return null;
  const read = new Set(); // rows already told apart, kept between readings
  let no = 0, rest = false, short = false; // short: a transaction with a memo was listed without it
  const before = (s) => Number.isFinite(s?.blockTime) && s.blockTime < sentAtUnix - 60;
  const reading = async (signal) => {
    const call = rpcCall || (await import("./solana-buyer.js")).rpcCall;
    const slot = await call("getSlot", [{ commitment: "finalized" }]);
    const time = await call("getBlockTime", [slot]);
    if (!Number.isInteger(slot) || !(time > sentAtUnix + SVM_LIFE_S)) return null;
    const list = [];
    let whole = false;
    for (let i = 0; i < SVM_PAGES_MAX && !whole; i++) {
      const page = await call("getSignaturesForAddress", [mark.account, { limit: 1000, commitment: "finalized", minContextSlot: slot, ...(list.length ? { before: list.at(-1).signature } : {}) }]);
      if (!Array.isArray(page)) return null;
      pushAll(list, page);
      whole = page.length < 1000 || before(page.at(-1));
    }
    // A row with no time is read too: it may be the one.
    const rows = list.filter((s) => !s.err && !before(s) && !(s.blockTime > sentAtUnix + 2 * SVM_LIFE_S));
    if (mark.nonce) {
      if (rows.some((s) => typeof s.memo === "string" && s.memo.includes(mark.nonce))) return true;
      if (!whole) return null;
    } else if (!whole) return true;
    // Told apart by signature: a row listed with no memo, which may be ours
    // listed short, and under the seller's own memo each of that length too (a
    // memo is listed as "[bytes] text").
    const reads = rows.filter((s) => (typeof s.memo !== "string" || (!mark.nonce && s.memo.startsWith(`[${mark.memoBytes}] `))) && !read.has(s.signature));
    rest = reads.length > 0;
    for (const row of reads.slice(0, SVM_READS_MAX)) {
      if (signal?.aborted) return null;
      if (read.size && gapMs) await new Promise((r) => { setTimeout(r, gapMs).unref?.(); });
      const tx = await call("getTransaction", [row.signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 1 }]);
      const signatures = tx?.transaction?.signatures;
      if (!Array.isArray(signatures)) return null;
      if (signatures.includes(mark.signature)) return true;
      read.add(row.signature);
      if (typeof row.memo !== "string" && !(tx.transaction.message?.accountKeys || [null]).every((k) => k && !MEMO_PROGRAM_RE.test(k))) short = true;
    }
    rest = reads.length > SVM_READS_MAX;
    // Rows left over: under our own nonce the list's memos answer for them,
    // unless one was seen listed short.
    if (mark.nonce) { if (short && reads.length > SVM_READS_MAX) return null; }
    else if (read.size >= SVM_ROWS_MAX) return true;
    else if (reads.length > SVM_READS_MAX) return null;
    // "No" only from a node whose list of transactions is itself past the
    // payment's life, shown by the newest row of an address that is never quiet.
    const [newest] = (await call("getSignaturesForAddress", [SVM_BUSY_ADDRESS, { limit: 1, commitment: "finalized", minContextSlot: slot }])) || [];
    return newest?.blockTime > sentAtUnix + SVM_LIFE_S ? false : null;
  };
  // Asked after the last try: rows still unread under the seller's memo.
  return Object.assign(at(async (signal) => {
    const v = await reading(signal);
    if (signal?.aborted) return null;
    return v === false && ++no < 2 ? null : v;
  }, (sentAtUnix + SVM_LIFE_S + 30) * 1000), { unread: () => !mark.nonce && rest && read.size >= SVM_ROWS_SEEN });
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
    let no = 0;
    for (const base of indexers) {
      try {
        const round = Number((await readJsonCapped(await get(base, "/health")))?.round);
        const res = await get(base, `/v2/transactions/${tx.id}`);
        if (res.ok && (await readJsonCapped(res))?.transaction?.["confirmed-round"]) return true;
        if (res.status === 404 && round > tx.lastValid) no++;
      } catch { /* the next indexer */ }
    }
    return no > 0 && no === indexers.length ? false : null; // every one says no
  }, now + validRounds * AVM_ROUND_MS + 20_000);
}

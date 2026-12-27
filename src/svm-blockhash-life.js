// How long a Solana payment's transaction can still land, read from the chain.
//
// A transaction lands only while its recent blockhash is among the last 150
// the cluster holds. An RPC answers whether a blockhash is valid now, not how
// long it has left; the cluster's own list does: the recent-blockhashes sysvar
// account holds those 150 in order, newest first, so a blockhash's place in it
// is its age in blocks. One account read (6 KB) says what every payment in
// flight has left: (150 - place) blocks at the slot time of the day.
//
// WHY A READING AND NOT A FIGURE. The slot time moves. Measured 2026-12-17 on
// mainnet: 0.21 to 0.23 s a slot, so 150 blocks are about 32 s, where the fixed
// 45 s this replaced dates from slots near 0.4 s (60 s); the fallback
// (src/rail-validity.js SVM_BLOCKHASH_LIFE_SECONDS) is now under that 32 s. A run given 39 s of window
// then finished after its payment had died: done, unpaid, and answered 402.
//
// NO ADDED WAIT. The read starts when the payment arrives (noteSvmPayment) and
// runs beside the facilitator's verify; expiresAt answers from what is in hand
// and never waits. A payment signed before the last read is in that list
// already, so a quiet minute costs one read and a busy one at most one a
// second, all on the public endpoint (never the keyed lane or its ceiling).
// One caller may wait: a route whose run is fixed asks expiresAtSoon, which
// waits for the read in flight a bounded moment (src/rail-validity.js).
//
// FAILS OPEN. No list yet, a blockhash not in it (newer than the endpoint, or
// a durable nonce), a slot time that does not read: null, and the caller
// counts a figure from the request's arrival: fallbackSeconds when a slot time
// is in hand (150 blocks at that slot time, less the age a client signs at),
// else its own fixed figure.
import { decodePaymentHeader } from "./payment-header.js";
import { paymentHeaderOf } from "./payer.js";
import { base58Encode, svmLifetimeBlockhash } from "./svm-payer.js";
import { solanaHistoryLanes } from "./solana-history-rpc.js";
import { readTextCapped } from "./capped-body.js";

/** Blocks a blockhash stays valid for, and the entries the sysvar holds. */
export const BLOCKHASH_LIFE_BLOCKS = 150;
const SYSVAR = "SysvarRecentB1ockHashes11111111111111111111";
const READ_GAP_MS = 1_000, READ_TIMEOUT_MS = 2_000, LIST_MAX_AGE_MS = 120_000;
const SLOT_TIME_MAX_AGE_MS = 5 * 60_000, SLOT_SAMPLES = 10;
/** The share of a blockhash's 150 blocks taken to be left when its payment
 *  arrives: a client signs with one already some blocks old. */
export const SIGNED_LIFE_SHARE = 0.75;
// A slot time older than this is no figure to count a life from.
const SLOT_FALLBACK_MAX_AGE_MS = 60 * 60_000;
const BODY_MAX_BYTES = 64_000;
// A slot time outside this is a reading error, never a figure to act on.
const SLOT_SECONDS_MIN = 0.05, SLOT_SECONDS_MAX = 1;

/** The sysvar's blockhashes, newest first, from its account data. Null when it is not that layout. */
export function parseRecentBlockhashes(base64) {
  const d = Buffer.from(String(base64 || ""), "base64");
  if (d.length < 8) return null;
  const n = Number(d.readBigUInt64LE(0));
  // Each entry is a 32-byte hash and an 8-byte fee figure.
  if (!(n > 0 && n <= BLOCKHASH_LIFE_BLOCKS) || d.length < 8 + 40 * n) return null;
  return Array.from({ length: n }, (_, i) => base58Encode(d.subarray(8 + 40 * i, 40 + 40 * i)));
}

async function publicRpc(method, params) {
  const lane = solanaHistoryLanes().find((l) => !l.keyed);
  if (!lane) throw new Error("no public Solana endpoint");
  const res = await fetch(lane.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), redirect: "error", signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  const j = JSON.parse(await readTextCapped(res, BODY_MAX_BYTES));
  if (!res.ok || j.error || j.result === undefined) throw new Error(`Solana read failed (${res.status})`);
  return j.result;
}

export function createSvmBlockhashLife({ rpc = publicRpc, now = Date.now, gapMs = READ_GAP_MS } = {}) {
  let list = null;       // { at, place: Map(blockhash -> place) }
  let slot = null;       // { at, seconds }
  let reading = null, next = null, lastStart = -Infinity;
  const counts = { read: 0, fallback: 0, reads: 0, failed: 0 };

  async function readSlotTime() {
    if (slot && now() - slot.at < SLOT_TIME_MAX_AGE_MS) return;
    // Ten one-minute samples together: a single one was seen 15% off the rest.
    const samples = await rpc("getRecentPerformanceSamples", [SLOT_SAMPLES]);
    const sum = (k) => samples.reduce((n, s) => n + (Number(s?.[k]) || 0), 0);
    const seconds = sum("samplePeriodSecs") / sum("numSlots");
    if (seconds >= SLOT_SECONDS_MIN && seconds <= SLOT_SECONDS_MAX) slot = { at: now(), seconds };
  }
  async function readList() {
    // Dated at the send: the list is at least that new, so a life counted
    // from here is never longer than the chain's.
    const at = now();
    const r = await rpc("getAccountInfo", [SYSVAR, { encoding: "base64", commitment: "processed" }]);
    const hashes = parseRecentBlockhashes(r?.value?.data?.[0]);
    if (hashes) list = { at, place: new Map(hashes.map((h, i) => [h, i])) };
  }
  function read() {
    if (reading) return;
    lastStart = now();
    counts.reads++;
    reading = Promise.allSettled([readList(), readSlotTime()])
      .then((rs) => { if (rs.some((r) => r.status === "rejected")) counts.failed++; })
      .finally(() => { reading = null; });
  }
  /** A read that starts after this moment: now, or as soon as the gap and the one running allow. */
  function ask() {
    if (next) return;
    const wait = Math.max(0, lastStart + gapMs - now());
    if (!reading && wait === 0) return read();
    next = setTimeout(() => { next = null; if (reading) reading.then(() => read()); else read(); }, wait);
    next.unref?.();
  }
  const known = (hash) => Boolean(list && slot && now() - list.at < LIST_MAX_AGE_MS && list.place.has(hash));

  /** Start the read a payment needs, when its blockhash is not in hand. Never waits or throws. */
  function note(payload) {
    try {
      if (!String(payload?.accepted?.network || payload?.network || "").startsWith("solana:")) return;
      const hash = svmLifetimeBlockhash(payload?.payload?.transaction);
      if (hash && !known(hash)) ask();
    } catch { /* an unreadable payment is the paywall's to answer */ }
  }
  const hashOf = (payload) => { try { return svmLifetimeBlockhash(payload?.payload?.transaction) || null; } catch { return null; } };
  const lifeOf = (hash) => { counts.read++; return Math.floor(list.at + (BLOCKHASH_LIFE_BLOCKS - list.place.get(hash)) * slot.seconds * 1000); };
  /** When this payment's transaction stops landing (epoch ms), or null when the chain has not said. */
  function expiresAt(payload) {
    const hash = hashOf(payload);
    if (!hash || !known(hash)) { counts.fallback++; return null; }
    return lifeOf(hash);
  }
  /** The same after the read in flight, waited for at most `waitMs`: for a
   *  caller that already read none (so a second none is not counted again).
   *  Null at once when no read is in flight or the payment has no blockhash to find. */
  async function expiresAtSoon(payload, waitMs) {
    const hash = hashOf(payload);
    if (!hash) return null;
    if (!known(hash) && (reading || next) && waitMs > 0) {
      let timer = null;
      const settled = (async () => { while (reading || next) await (reading || new Promise((r) => setTimeout(r, 5))); })();
      await Promise.race([settled, new Promise((r) => { timer = setTimeout(r, waitMs); })]);
      clearTimeout(timer);
    }
    return known(hash) ? lifeOf(hash) : null;
  }
  /** Seconds a payment whose own blockhash was not read is taken to have left
   *  at its arrival, from the slot time in hand; null with none. */
  function fallbackSeconds() {
    if (!slot || now() - slot.at > SLOT_FALLBACK_MAX_AGE_MS) return null;
    return BLOCKHASH_LIFE_BLOCKS * slot.seconds * SIGNED_LIFE_SHARE;
  }
  return { note, expiresAt, expiresAtSoon, fallbackSeconds, status: () => ({ ...counts, slotSeconds: slot?.seconds ?? null, listAgeSeconds: list ? Math.round((now() - list.at) / 1000) : null }), _settled: async () => { while (reading || next) await (reading || new Promise((r) => setTimeout(r, 5))); } };
}

const life = createSvmBlockhashLife();
// No read on a boot told to make none of its own (tests, offline).
const readsOn = () => process.env.X402_SYNC_ON_START !== "false";

/** The arrival of a request: starts the read when it carries a Solana payment. */
export function noteSvmPayment(req) {
  if (!readsOn()) return;
  const header = paymentHeaderOf(req);
  if (!header) return;
  let payload = null;
  try { payload = decodePaymentHeader(header); } catch { return; }
  life.note(payload);
}
export const svmPaymentExpiresAt = (payload) => (readsOn() ? life.expiresAt(payload) : null);
/** The same for a caller that read none and can wait `waitMs` for the read in flight. */
export const svmPaymentExpiresSoon = async (payload, waitMs) => (readsOn() ? life.expiresAtSoon(payload, waitMs) : null);
/** Seconds to count from arrival when a payment's blockhash was not read, from the slot time in hand; null with none. */
export const svmFallbackLifeSeconds = () => (readsOn() ? life.fallbackSeconds() : null);
/** For the operator: payments read and not read since boot, and the slot time. */
export const svmBlockhashLifeStatus = () => life.status();

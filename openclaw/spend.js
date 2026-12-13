// Spending caps on what the local wallet SIGNS, enforced inside the x402
// client before a payment leaves the machine:
//   - a per-call cap: one signed payment may commit at most this many USD;
//   - a daily cap (UTC day): the signed payments of the day together may
//     commit at most this many USD.
// Both read the amount in the signed payload (an EIP-3009 authorization's
// value, a Permit2 permit's amount), never the 402's quote alone, over the
// known decimals of its asset. A payment that names an asset outside the
// known table, or a payload whose amount cannot be read, is refused while a
// cap is set: what cannot be counted is not signed.
//
// The day's total counts every payment signed, so a call that is then not
// settled (the server answered an error, which is never charged) still
// counts, and an `upto` payment counts its ceiling: the total reads at or
// above what actually settles, never below.
//
// The record is one small JSON file (0600) when a path is given, so a
// restarted proxy keeps the day's total; else it lives in memory. The file is
// this package's own (`model-provider-spend.json`, never another package's
// record), and every proxy that shares it (the plugin and `start`) reads,
// checks and raises the total in one step under a lock beside the file: the
// file, not a process's memory, holds the day. Keys another writer put in the
// document are kept. A lock that cannot be taken refuses the payment. The
// record is read only when it is a plain file this user owns
// (./staged-write.js readOwnFile): a link, a FIFO or a folder at its name is
// refused at once.
import { mkdirSync, openSync, closeSync, unlinkSync, lstatSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileStaged, readOwnFile } from "./staged-write.js";
import { knownAsset, signedAmountOf, signedPaymentProblem, signedValidityProblem } from "./known-assets.js";

/** The per-call cap every entry point applies unless told otherwise (USD). */
export const DEFAULT_MAX_PER_CALL_USD = 5;

/** A cap option as a number: a finite USD amount, or Infinity for 0, "off",
 *  null or undefined. Anything else (text, a negative) throws: a cap the
 *  caller meant to set is never dropped silently. */
export function capValue(v) {
  if (v == null) return Infinity;
  const t = String(v).trim().toLowerCase();
  if (t === "off" || t === "0") return Infinity;
  const n = typeof v === "number" ? v : t === "" ? NaN : Number(t);
  if (!Number.isFinite(n) && n !== Infinity) throw new TypeError(`not a USD amount, 0 or "off": ${String(v).slice(0, 16)}`);
  if (n < 0) throw new TypeError(`a cap cannot be negative: ${n}`);
  return n === 0 ? Infinity : n;
}

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** An exclusive lock beside `file` (`<file>.lock`, made with O_EXCL); returns
 *  the release, or null when it cannot be taken inside LOCK_WAIT_MS. A lock
 *  older than LOCK_STALE_MS (a writer that died) is taken over. */
function lockFile(file) {
  const lock = `${file}.lock`;
  const until = Date.now() + LOCK_WAIT_MS;
  try { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); } catch { /* the open below says */ }
  for (;;) {
    try { closeSync(openSync(lock, "wx", 0o600)); return () => { try { unlinkSync(lock); } catch { /* gone */ } }; }
    catch (e) {
      if (e?.code !== "EEXIST") return null;
      let stale = false;
      try { stale = Date.now() - lstatSync(lock).mtimeMs > LOCK_STALE_MS; } catch { /* released meanwhile: try again */ }
      if (stale) { try { unlinkSync(lock); } catch { /* taken over by another */ } continue; }
      if (Date.now() >= until) return null;
      sleepSync(10);
    }
  }
}

/** The day's signed total, kept in `file` (or memory when file is null). */
export function createSpendBook({ file = null, now = () => Date.now() } = {}) {
  let state = { day: dayOf(now()), signedUsd: 0 };
  const readDoc = () => {
    try {
      const j = JSON.parse(readOwnFile(file));
      return j && typeof j === "object" && !Array.isArray(j) ? j : {};
    } catch { return {}; } // no record yet, or unreadable: start at zero for today
  };
  const stateOf = (doc) => {
    const d = dayOf(now());
    return doc.day === d && Number.isFinite(doc.signedUsd) && doc.signedUsd >= 0 ? { day: d, signedUsd: doc.signedUsd } : { day: d, signedUsd: 0 };
  };
  const writeDoc = (doc) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileStaged(file, JSON.stringify(doc) + "\n");
  };
  const roll = () => { const d = dayOf(now()); if (state.day !== d) state = { day: d, signedUsd: 0 }; };
  /** Check `usd` against what `dailyUsd` leaves and raise the total, in one
   *  step: under the file's lock when there is a file. Returns
   *  { ok, spent } (spent = the total before this payment). Throws when the
   *  record cannot be locked or written: an uncounted payment is not signed. */
  const reserve = (usd, dailyUsd = Infinity) => {
    if (!file) {
      roll();
      const spent = state.signedUsd;
      if (spent + usd > dailyUsd) return { ok: false, spent };
      state = { day: state.day, signedUsd: Math.round((spent + usd) * 1e9) / 1e9 };
      return { ok: true, spent };
    }
    const release = lockFile(file);
    if (!release) throw new Error("the spend record is locked by another writer; the payment was not sent");
    try {
      const doc = readDoc();
      const cur = stateOf(doc);
      if (cur.signedUsd + usd > dailyUsd) { state = cur; return { ok: false, spent: cur.signedUsd }; }
      state = { day: cur.day, signedUsd: Math.round((cur.signedUsd + usd) * 1e9) / 1e9 };
      writeDoc({ ...doc, day: state.day, signedUsd: state.signedUsd });
      return { ok: true, spent: cur.signedUsd };
    } finally { release(); }
  };
  return {
    file,
    spentToday() {
      if (!file) { roll(); return state.signedUsd; }
      state = stateOf(readDoc());
      return state.signedUsd;
    },
    reserve,
    add(usd) { reserve(usd); return state.signedUsd; },
  };
}

/** True when either cap is finite. */
export const capsSet = ({ perCallUsd = Infinity, dailyUsd = Infinity } = {}) => Number.isFinite(perCallUsd) || Number.isFinite(dailyUsd);

/**
 * Registers the caps on an @x402/core x402Client: after each payment payload
 * is created and before it is sent, the signed amount is read and checked
 * against the per-call cap and what the daily cap leaves; a payment over
 * either is refused (the hook throws, nothing is sent). The day's total is
 * checked and raised in one synchronous step, so two calls signing at once
 * cannot both pass on the same remainder.
 */
export function guardSpend(client, { perCallUsd = Infinity, dailyUsd = Infinity, book = createSpendBook() } = {}) {
  if (!client || typeof client.onAfterPaymentCreation !== "function") {
    throw new TypeError("guardSpend needs an @x402/core x402Client (onAfterPaymentCreation)");
  }
  client.onAfterPaymentCreation(async ({ paymentRequired, selectedRequirements: r, paymentPayload }) => {
    if (!capsSet({ perCallUsd, dailyUsd })) return;
    const problem = (await signedPaymentProblem(paymentPayload, r, paymentRequired?.x402Version, perCallUsd)) || signedValidityProblem(paymentPayload);
    if (problem) throw new Error(`agent402-model-provider: spending cap: ${problem}; the payment was not sent`);
    const entry = knownAsset(r?.network, r?.asset);
    const signed = await signedAmountOf(paymentPayload, r?.network);
    if (!entry || !signed || signed.unchecked || signed.amount == null) {
      throw new Error("agent402-model-provider: spending cap: the signed amount cannot be counted in a known asset; the payment was not sent");
    }
    const usd = Number(signed.amount) / 10 ** entry.decimals;
    if (usd > perCallUsd) throw new Error(`agent402-model-provider: spending cap: the signed amount asks $${usd}, above the $${perCallUsd} per-call cap; the payment was not sent`);
    // Checked and raised in one step (under the record's lock when it is a file).
    let held;
    try { held = book.reserve(usd, dailyUsd); }
    catch (e) { throw new Error(`agent402-model-provider: spending cap: ${e.message}`); }
    if (!held.ok) {
      throw new Error(`agent402-model-provider: spending cap: this payment ($${usd}) would take today's signed total past the $${dailyUsd} daily cap ($${held.spent} signed so far, UTC day); the payment was not sent`);
    }
  });
  return client;
}

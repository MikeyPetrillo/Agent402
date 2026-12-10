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
// restarted proxy keeps the day's total; else it lives in memory.
import { readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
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

/** The day's signed total, kept in `file` (or memory when file is null). */
export function createSpendBook({ file = null, now = () => Date.now() } = {}) {
  let state = { day: dayOf(now()), signedUsd: 0 };
  if (file) {
    try {
      const j = JSON.parse(readFileSync(file, "utf8"));
      if (j && typeof j.day === "string" && Number.isFinite(j.signedUsd) && j.signedUsd >= 0) state = { day: j.day, signedUsd: j.signedUsd };
    } catch { /* no record yet, or unreadable: start at zero for today */ }
  }
  const roll = () => { const d = dayOf(now()); if (state.day !== d) state = { day: d, signedUsd: 0 }; };
  const persist = () => {
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(state) + "\n", { mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
      renameSync(tmp, file);
    } catch { /* the in-memory total still holds for this run */ }
  };
  return {
    file,
    spentToday() { roll(); return state.signedUsd; },
    add(usd) { roll(); state = { day: state.day, signedUsd: Math.round((state.signedUsd + usd) * 1e9) / 1e9 }; persist(); return state.signedUsd; },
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
    // From here to book.add nothing awaits.
    const spent = book.spentToday();
    if (spent + usd > dailyUsd) {
      throw new Error(`agent402-model-provider: spending cap: this payment ($${usd}) would take today's signed total past the $${dailyUsd} daily cap ($${spent} signed so far, UTC day); the payment was not sent`);
    }
    book.add(usd);
  });
  return client;
}

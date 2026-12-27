// Has this payer ever settled a payment with us?
//
// Two bounds on unsettled runs are smaller for a payer with no paid record
// (runs in flight on a balance that could not be read, src/inflight-cover.js;
// payments with no readable terms, src/gateway-settle-breaker.js), so the
// answer errs toward "paid" whenever it cannot be read:
//   - a settlement this process saw succeed (notePaidSettlement), kept in
//     memory, is a paid record at once, before the sale row is written;
//   - else the sales ledger's paid-sale read (payerHasPaidSale), handed in by
//     the server at import (this module never imports the ledger: the decide
//     service reaches it through the gateway kit);
//   - a ledger whose first load has not landed, or a read that throws, counts
//     as paid.
// With no ledger registered (a unit test, a process that serves no payments)
// only the in-memory marks answer.
// The payer is the address as the ledger spells it: lowercase for EVM, case
// kept for Solana, Algorand and Stellar.
import { normalizePayerAddress } from "./payer.js";

const RECENT_MAX = 50_000;
const recent = new Map(); // payer -> last settlement seen (ms); least recently set first
let reader = null, loaded = null, override = null, sumReader = null, sumOverride = null;
// What a payer has paid here, as the ledger sums it, kept this long per payer
// (the sum walks the payer's sales; a figure of nothing is read again).
const SUM_TTL_MS = 30_000, SUM_MAX = 10_000;
const sums = new Map(); // payer -> { at, usd }
const seen = new Map(); // payer -> dollars this process saw it pay (notePaidAmount); least recently paid first
/** Runs a wallet may have going on short-lived payments, beyond the first few, per dollar it has paid here. */
export const PAID_HEADROOM_X = 10;

/** The server: the sales ledger's paid-sale read and its loaded state. */
export function setPaidRecordLedger({ payerHasPaidSale, salesLedgerLoaded, payerPaidUsd } = {}) {
  sumReader = typeof payerPaidUsd === "function" ? payerPaidUsd : null;
  reader = typeof payerHasPaidSale === "function" ? payerHasPaidSale : null;
  loaded = typeof salesLedgerLoaded === "function" ? salesLedgerLoaded : null;
}
/** A settlement from this payer succeeded just now. */
export function notePaidSettlement(payer, now = Date.now()) {
  const p = normalizePayerAddress(payer);
  if (!p) return false;
  recent.delete(p);
  recent.set(p, now);
  while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value);
  return true;
}
/** A payment of `usd` from this payer settled just now: counted here at once, before the ledger shows it. */
export function notePaidAmount(payer, usd) {
  const p = normalizePayerAddress(payer), n = Number(usd);
  if (!p || !(n > 0) || !Number.isFinite(n)) return false;
  const had = seen.get(p) || 0;
  seen.delete(p);
  seen.set(p, had + n);
  while (seen.size > RECENT_MAX) seen.delete(seen.keys().next().value);
  return true;
}
/** True when the payer has settled a payment with us, or that cannot be read. */
export function hasPaidRecord(payer) {
  const p = normalizePayerAddress(payer);
  if (!p) return false;
  if (override) { try { return !!override(p); } catch { return true; } }
  if (recent.has(p)) return true;
  if (!reader) return false;
  try { if (loaded && !loaded()) return true; return !!reader(p); } catch { return true; }
}
/** What a payer's paid history lets its runs on short-lived payments come to
 *  before they settle first with no cut run yet (src/tempo-cut-runs.js due),
 *  in micro-dollars: PAID_HEADROOM_X times what it has paid, the larger of
 *  what the ledger shows and what this process saw settle (notePaidAmount).
 *  0 for a payer with no paid record, and for one whose only record is a
 *  settlement neither shows an amount for. Infinity when the sum cannot be
 *  read (no ledger, one not yet loaded, a read that throws): its runs then
 *  count as they did before the sum was read, never against it. */
export function paidHeadroomMicro(payer, now = Date.now()) {
  const p = normalizePayerAddress(payer);
  if (!p || !hasPaidRecord(p)) return 0;
  const micro = (usd) => (Number.isFinite(usd) && usd >= 0 ? Math.round(Math.max(usd, seen.get(p) || 0) * PAID_HEADROOM_X * 1e6) : Infinity);
  if (sumOverride) { try { return micro(Number(sumOverride(p))); } catch { return Infinity; } }
  if (!sumReader) return Infinity;
  const kept = sums.get(p);
  if (kept && now - kept.at < SUM_TTL_MS) return micro(kept.usd);
  try {
    if (loaded && !loaded()) return Infinity;
    const usd = Number(sumReader(p));
    if (!Number.isFinite(usd) || usd < 0) return Infinity;
    sums.delete(p);
    if (usd > 0) { sums.set(p, { at: now, usd }); while (sums.size > SUM_MAX) sums.delete(sums.keys().next().value); }
    return micro(usd);
  } catch { return Infinity; }
}
/** True only when the payer is PROVEN to have settled a payment here: a
 *  settlement this process saw, or a paid sale on the loaded ledger. Unlike
 *  hasPaidRecord, a ledger not yet loaded, no ledger, or a read that throws
 *  reads false (a record that publishes something on a caller's word must
 *  not err toward "paid"). */
export function paidRecordProven(payer) {
  const p = normalizePayerAddress(payer);
  if (!p) return false;
  if (override) { try { return override(p) === true; } catch { return false; } }
  if (recent.has(p)) return true;
  if (!reader || !loaded) return false;
  try { return loaded() === true && reader(p) === true; } catch { return false; }
}
/** Tests: stand in for the whole answer (null restores it), and clear the marks. */
export function _setPaidRecordForTest(fn) { override = typeof fn === "function" ? fn : null; }
export function _setPaidUsdForTest(fn) { sumOverride = typeof fn === "function" ? fn : null; }
export function _resetPaidRecordForTest() { recent.clear(); sums.clear(); seen.clear(); override = null; sumOverride = null; }

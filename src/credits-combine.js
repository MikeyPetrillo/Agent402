// COMBINE TWO PREPAID BALANCES (the balance page, src/credits-account.js): the
// holder picks the balance to keep and the one whose money moves into it.
// Pure: what a pair of records becomes, and why a pair is refused. The locks,
// the transaction and the file journal are src/credits.js combineBalances.
//
// The kept record becomes one a top-up could have made: every payment of both
// records, each still refunded to its own charge. Beside it each payment
// carries `usedMicro`, the credit it loaded that calls had spent when the
// balances were combined, so a later refund never sends a payment more than
// its own unspent share however the two were spent. The moved record stays as
// a closed one (disabledReason "combined", nothing on it) that names the
// balance its money is in (`combinedInto`), with its own history: its key says
// why it stopped, and an app connected to it pays from the kept balance. An
// older build reads the pair as a topped-up balance and a disabled empty one.
import { creditCentsOf, paidShareOf } from "./credits-paid-share.js";

export const COMBINED = "combined";
const n = (v) => Number(v) || 0;
const MICRO = 10_000;

/** The credit (micro) a payment's refunded and lost money stood for. */
function gone(p) {
  const money = n(p?.refundedCents) + n(p?.lostCents);
  if (!(money > 0)) return 0;
  if (p.creditCents == null) return money * MICRO;
  return n(p.cents) > 0 ? Math.round((money * MICRO * creditCentsOf(p)) / n(p.cents)) : creditCentsOf(p) * MICRO;
}
/** The most credit (micro) that can still be unspent on one payment. */
export const unspentCapMicro = (p) => Math.max(0, creditCentsOf(p) * MICRO - gone(p) - Math.max(0, n(p?.usedMicro)));
/** The same in whole cents, rounded up as a balance is; no cap on a payment never combined. */
export const unspentCapCents = (p) => (p?.usedMicro == null ? Infinity : Math.ceil(unspentCapMicro(p) / MICRO));

/** The payments (oldest first) with what calls had spent of each, the balance
 *  counted against the newest first, as a refund counts it. */
export function stampUsed(payments, balanceMicro) {
  let left = Math.max(0, n(balanceMicro));
  const out = payments.map((p) => ({ ...p }));
  for (let i = out.length - 1; i >= 0; i--) {
    const cap = unspentCapMicro(out[i]);
    const unspent = Math.min(left, cap);
    left -= unspent;
    out[i].usedMicro = Math.max(0, n(out[i].usedMicro)) + (cap - unspent);
  }
  return out;
}
/** Credit given back for a call charged before the combine (a repaid debt):
 *  the payments of the balance it was charged to (`from`) can refund it again. */
export function giveBackUsed(rec, micro, keyId) {
  if (!Array.isArray(rec?.payments)) return;
  let left = Math.max(0, n(micro));
  for (const p of [...rec.payments].reverse()) {
    if (!(left > 0)) return;
    if (!(n(p.usedMicro) > 0) || (p.from ?? rec.keyId) !== keyId) continue;
    const back = Math.min(left, p.usedMicro);
    p.usedMicro -= back; left -= back;
  }
}

const place = (b) => {
  const up = (v) => String(v ?? "").trim().toUpperCase();
  const country = up(b?.country), state = up(b?.state);
  // North Carolina's rate is by county, read from the ZIP code (src/nc-sales-tax.js).
  const nc = country === "US" && (state === "NC" || state === "NORTH CAROLINA" || /^2[78]\d{3}/.test(up(b?.postal)));
  return JSON.stringify([country, state, nc ? up(b?.postal).slice(0, 5) : ""]);
};
/** Why the pair cannot be combined for tax, or null: calls paid from the kept
 *  balance are taxed by its own billing place and tax number. */
export function taxMismatch(a, b) {
  if (place(a.billing) !== place(b.billing)) return "place";
  const ids = (r) => (Array.isArray(r.taxIds) ? r.taxIds : []).map((t) => String(t?.value || "").replace(/[\s.-]/g, "").toUpperCase()).filter(Boolean).sort().join();
  if ((a.taxIdStatus || null) !== (b.taxIdStatus || null) || ids(a) !== ids(b)) return "tax_id";
  // A number the authority has not confirmed yet: the confirmation finds a
  // balance by its own customer record, so it is waited for.
  return a.taxIdStatus === "unverified" ? "tax_pending" : null;
}
const taxedOf = (r) => Math.min(Math.max(0, n(r.balanceMicro)), Math.max(0, r.taxedMicro == null ? (r.taxAtSale === true ? n(r.balanceMicro) : 0) : n(r.taxedMicro)));
const list = (v) => (Array.isArray(v) ? v : []);
const uniq = (...xs) => [...new Set(xs.flatMap(list))];

/**
 * Both records after the combine: { kept, moved }. Pure: the arguments are not
 * changed. `paymentsOf(rec)` answers a record's payments oldest first,
 * `disputesOf(rec)` its disputes by payment; `note(rec, event)` writes history.
 * Nothing may be held or settling on either (the caller refuses that).
 */
export function combineRecords(keep, move, { at, paymentsOf, disputesOf, note }) {
  const kept = structuredClone(keep), moved = structuredClone(move);
  const micro = n(move.balanceMicro), when = new Date(at).toISOString();
  const mine = stampUsed(paymentsOf(keep), keep.balanceMicro);
  const theirs = stampUsed(paymentsOf(move), move.balanceMicro).map((p) => ({ ...p, from: p.from || move.keyId }));
  kept.payments = [...mine, ...theirs].map((p, i) => ({ p, i })).sort((a, b) => n(a.p.at) - n(b.p.at) || a.i - b.i).map((x) => x.p);
  // What was paid for the two balances' unspent credits, each at its own
  // share, so a call's sale and the balance's cash value do not change.
  const shares = [[n(keep.balanceMicro), paidShareOf(keep)], [micro, paidShareOf(move)]];
  if (shares.some(([, s]) => s != null)) kept.paidMix = { credit: shares.reduce((a, [m]) => a + m, 0), paid: shares.reduce((a, [m, s]) => a + m * (s ?? 1), 0) };
  const taxed = taxedOf(keep) + taxedOf(move), taxAtSale = keep.taxAtSale === true && move.taxAtSale === true;
  if (taxed > 0 || keep.taxedMicro != null || taxAtSale) kept.taxedMicro = taxed;
  if (!taxAtSale) delete kept.taxAtSale;
  if (n(keep.taxCents) + n(move.taxCents) > 0) kept.taxCents = n(keep.taxCents) + n(move.taxCents);
  kept.balanceMicro = n(keep.balanceMicro) + micro;
  for (const f of ["loadedMicro", "spentMicro", "calls"]) kept[f] = n(keep[f]) + n(move[f]);
  const refunded = n(keep.refundedMicro) + n(move.refundedMicro);
  if (refunded > 0) kept.refundedMicro = refunded;
  kept.sessions = uniq(keep.sessions, move.sessions);
  kept.paymentIntents = uniq(keep.paymentIntents, move.paymentIntents);
  const disputes = { ...disputesOf(move), ...disputesOf(keep) };
  if (Object.keys(disputes).length) { kept.disputes = disputes; for (const f of ["disputedPaymentIntent", "disputeAt", "disputeClosedAt", "disputeOutcome"]) delete kept[f]; }
  if (list(keep.fraudWarnings).length || list(move.fraudWarnings).length) kept.fraudWarnings = [...list(keep.fraudWarnings), ...list(move.fraudWarnings)];
  if (move.repaid) kept.repaid = { ...move.repaid, ...(keep.repaid || {}) };
  // An app connected to the moved balance keeps its own cap and what it spent today.
  if (move.grantDays) kept.grantDays = { ...move.grantDays, ...(keep.grantDays || {}) };
  if (move.cryptoWithheld && !kept.cryptoWithheld) kept.cryptoWithheld = move.cryptoWithheld;
  // Purchase limits still find every card that paid into the balance.
  const cards = uniq(keep.combinedCards, move.combinedCards, move.cardDigest ? [move.cardDigest] : []).filter((c) => c !== keep.cardDigest);
  if (cards.length) kept.combinedCards = cards;
  if (String(move.lastUsedAt || "") > String(keep.lastUsedAt || "")) kept.lastUsedAt = move.lastUsedAt;
  kept.combinedFrom = [...list(keep.combinedFrom), ...list(move.combinedFrom), { keyId: move.keyId, at: when, micro }];
  note(kept, { k: "combine", m: micro, from: move.keyId });

  // The closed record: nothing on it can be spent, refunded or counted twice.
  // What it had stays as a plain note of the figures (`combinedInto`).
  moved.combinedInto = { keyId: keep.keyId, at: when, micro, loadedMicro: n(move.loadedMicro), spentMicro: n(move.spentMicro), calls: n(move.calls) };
  if (paidShareOf(move) != null) moved.paidMix = { credit: 1, paid: paidShareOf(move) };
  Object.assign(moved, { balanceMicro: 0, loadedMicro: 0, spentMicro: 0, calls: 0, sessions: [], paymentIntents: [], payments: [], disabled: true, disabledReason: COMBINED });
  for (const f of ["refundedMicro", "taxCents", "disputes", "disputedPaymentIntent", "disputeAt", "disputeClosedAt", "disputeOutcome", "fraudWarnings", "grantDays", "combinedFrom", "combinedCards", "lowNoticeAt"]) delete moved[f];
  if (moved.taxedMicro != null) moved.taxedMicro = 0;
  note(moved, { k: "combined-out", m: micro, to: keep.keyId });
  return { kept, moved };
}

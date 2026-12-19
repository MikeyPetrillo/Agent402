// What one outside seller may take in a day without delivering.
//
// A paid answer the router withheld, or a paid request the seller failed, is
// not part of what the buyer pays. This bound is the seller's own: once its
// undelivered spend in 24 h reaches SOR_SELLER_UNDELIVERED_DAILY_USD (default
// $5, "off" disables) the router passes it over until the oldest ages out.
//
// - A loss counts only when a charge is shown: a settle receipt, or the chain.
//   A failure with neither is asked about again once its payment can no longer
//   settle (`laterCharge`), and counts then or never.
// - A purchase is admitted at the moment of payment, at the price quoted and
//   for the wallet it pays. Losses plus purchases still open or unanswered by
//   the chain stay within twice the figure.
// - One buyer's calls add at most half of the figure, after which the seller
//   is passed over for that buyer alone.
// - A seller is its host with the seller's own path prefix, and the wallet it
//   is paid on (any chain) unless that wallet is a listed shared one.
import { randomBytes } from "node:crypto";
import { shared, sharedLimitsEnabled, sharedWrite, noteSharedLimitsDegraded } from "./shared-limits.js";
import { unprovenSellerKeys } from "./base-unproven.js";
import { payerHash } from "./router-people-delivery.js";

export const SELLER_LOSS_WINDOW_MS = 24 * 3600_000;
const OPEN_MAX_MS = 10 * 60_000; // a call in flight is over well before this
const DEFAULT_USD = 5;
const KEYS_SWEEP_AT = 2000; // keys held before the expired ones are swept
const CONTROL = "seller-loss-guard";
const PROC = `${process.pid}-${randomBytes(3).toString("hex")}`;
const SHARED = sharedLimitsEnabled();
// key -> [{ id, at, payer, open, usd, lost }]: usd counts toward the seller,
// lost is what this buyer's call cost in full.
const rows = new Map();
let seq = 0, sweepAt = KEYS_SWEEP_AT;

/** The daily figure in USD, or null when off. A malformed value reads as unset. */
export function sellerLossCeilingUsd() {
  const raw = String(process.env.SOR_SELLER_UNDELIVERED_DAILY_USD ?? "").trim();
  if (/^off$/i.test(raw)) return null;
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? n : DEFAULT_USD;
}

function keysOf({ seller, url, payTo }) {
  let keys = unprovenSellerKeys({ payTo, origin: url || seller, sellerKey: seller });
  if (!keys.length) keys = unprovenSellerKeys({ payTo, origin: url || seller });
  // Base58 and base32 wallets are kept exactly: two that differ in case are two.
  const w = String(payTo || "").trim();
  if (w && !/^0x/i.test(w)) keys.push(`payto:${w}`);
  return keys;
}

const fresh = (list, now) => (list || []).filter((r) => now - r.at < (r.open ? OPEN_MAX_MS : SELLER_LOSS_WINDOW_MS));
function live(key, now) {
  const list = fresh(rows.get(key), now);
  if (list.length) rows.set(key, list); else rows.delete(key);
  return list;
}
function sweep(now) {
  if (rows.size < sweepAt) return;
  for (const k of [...rows.keys()]) live(k, now);
  sweepAt = Math.max(KEYS_SWEEP_AT, rows.size * 2);
}
const microOf = (usd) => Math.round(usd * 1e6);
const total = (list, f) => list.reduce((n, r) => n + f(r), 0);
const lostBy = (list, payer) => total(list, (r) => (!r.open && r.payer === payer ? r.lost : 0));

/** Shared figures for the windows, 0 each with no shared store or no answer
 *  (this process's own rows still bound it then). */
async function sharedSums(names, openKeys, now) {
  const all = [...names.map((key) => ({ name: "seller-loss", key, windowMs: SELLER_LOSS_WINDOW_MS })), ...openKeys.map((key) => ({ name: "seller-open", key, windowMs: OPEN_MAX_MS }))];
  if (!SHARED) return all.map(() => 0);
  const r = await shared.windowReadMany(all, { now });
  if (!r?.ok) { noteSharedLimitsDegraded(CONTROL, r); return all.map(() => 0); }
  return all.map((_, i) => (Number(r.results?.[i]?.sum) || 0) / 1e6);
}

/** Book a call to a seller at the most it can cost. Resolves { ok, handle }, or
 *  { ok: false, busy } when it is at its bound (busy: only calls in flight are
 *  in the way). Close the handle with closeSellerSpend. */
export async function reserveSellerSpend({ seller, url = null, payTo = null, payer = null, usd, now = Date.now() }) {
  const ceiling = sellerLossCeilingUsd();
  const keys = ceiling == null ? [] : keysOf({ seller, url, payTo });
  if (!keys.length) return { ok: true, handle: null };
  const who = payerHash(payer);
  const sums = await sharedSums([...keys, ...keys.map((k) => `${k}|${who}`)], keys, now);
  // No await from here to the booking: two calls cannot both take the last room.
  const mine = [];
  for (let i = 0; i < keys.length; i++) {
    const list = live(keys[i], now);
    const lost = Math.max(sums[i], total(list, (r) => (r.open ? 0 : r.usd)));
    mine.push(Math.max(sums[keys.length + i], lostBy(list, who)));
    if (lost >= ceiling || mine[i] >= ceiling / 2) return { ok: false, busy: false };
    const open = Math.max(sums[2 * keys.length + i], total(list, (r) => (r.open ? r.usd : 0)));
    // A seller with nothing booked is always tried, whatever one call costs.
    if (lost + open > 0 && lost + open + usd > 2 * ceiling) return { ok: false, busy: open > 0 };
  }
  const handle = { id: ++seq, keys, usd, payer: who, mine, share: ceiling / 2 };
  if (SHARED) for (const k of keys) void sharedWrite(CONTROL, shared.windowAdd("seller-open", k, { windowMs: OPEN_MAX_MS, member: `${PROC}:${handle.id}`, weight: microOf(usd), now }));
  for (const k of keys) rows.set(k, [...(rows.get(k) || []), { id: handle.id, at: now, payer: who, open: true, usd, lost: 0 }]);
  sweep(now);
  return { ok: true, handle };
}

/** A paid call failed for `usd`: it is a loss when a charge is shown, else it
 *  stays open until `later` (resolves true, false, or null when unreadable)
 *  says. Resolves once settled; never throws. */
export async function failSellerSpend(handle, usd, { shown = false, later = null } = {}) {
  if (!handle || handle.closed) return;
  if (shown || !(usd > 0)) return closeSellerSpend(handle, usd);
  let charged = null;
  try { charged = typeof later === "function" ? await later() : null; } catch { charged = null; }
  closeSellerSpend(handle, charged === true ? usd : 0);
}

/** The call ended: `lostUsd` is what was paid with nothing delivered (0 when it
 *  delivered or was never paid). */
export function closeSellerSpend(handle, lostUsd = 0, now = Date.now()) {
  if (!handle || handle.closed) return;
  handle.closed = true;
  if (SHARED) for (const k of handle.keys) void sharedWrite(CONTROL, shared.windowRemove("seller-open", k, { member: `${PROC}:${handle.id}`, weight: microOf(handle.usd) }));
  const lost = Math.max(0, Number(lostUsd) || 0);
  handle.keys.forEach((k, i) => {
    const list = (rows.get(k) || []).filter((r) => r.id !== handle.id);
    if (lost > 0) {
      const usd = Math.min(lost, Math.max(0, handle.share - Math.max(handle.mine[i], lostBy(fresh(list, now), handle.payer))));
      list.push({ id: handle.id, at: now, payer: handle.payer, open: false, usd, lost });
      const add = (key, v) => { if (SHARED && v > 0) void sharedWrite(CONTROL, shared.windowAdd("seller-loss", key, { windowMs: SELLER_LOSS_WINDOW_MS, member: `${PROC}:${handle.id}`, weight: microOf(v), now })); };
      add(k, usd);
      add(`${k}|${handle.payer}`, lost);
    }
    if (list.length) rows.set(k, list); else rows.delete(k);
  });
}

export function __resetSellerLossForTests() { rows.clear(); sweepAt = KEYS_SWEEP_AT; }
export const __sellerLossKeysForTests = () => rows.size;

// What one outside seller may take in a day without delivering.
//
// A paid answer the router withheld, or a paid request the seller failed, is
// not part of what the buyer pays. This bound is the seller's own: once its
// undelivered spend in 24 h reaches its allowance, the router passes it over
// until the oldest ages out. The allowance starts at START_USD and grows by
// what the seller has delivered, up to SOR_SELLER_UNDELIVERED_DAILY_USD
// (default $5, "off" disables).
//
// - A loss counts when the charge is shown, by a settle receipt or by this exact
//   payment on the chain, or when a Solana account holds too many rows to read in
//   full (src/charge-readers.js). A failure with neither is asked about once its
//   payment can no longer settle (`laterCharge`, src/charge-readers.js).
// - A purchase is admitted at the moment of payment, at the price quoted and
//   for the wallet it pays. Losses plus purchases still open stay within the
//   allowance plus the full figure.
// - One buyer's calls add at most half of the allowance, after which the seller
//   is passed over for that buyer alone; open purchases are bounded per buyer too.
// - A seller is its host with the seller's own path prefix, and the wallet it
//   is paid on (any chain) unless that wallet is a listed shared one.
import { randomBytes } from "node:crypto";
import { shared, sharedLimitsEnabled, sharedWrite, noteSharedLimitsDegraded } from "./shared-limits.js";
import { unprovenSellerKeys } from "./base-unproven.js";
import { payerHash } from "./router-people-delivery.js";

export const SELLER_LOSS_WINDOW_MS = 24 * 3600_000;
const DONE_WINDOW_MS = 7 * 24 * 3600_000; // how long a delivery counts for a seller
const OPEN_MAX_MS = 15 * 60_000; // how long a purchase with no outcome yet takes up room
const DEFAULT_USD = 5;
const START_USD = 1; // a seller that has not delivered here yet
const DUST = 1e-7; // below a micro-dollar: sums of cents are not exact
const KEYS_SWEEP_AT = 2000; // keys held before the expired ones are swept
const CONTROL = "seller-loss-guard";
const PROC = `${process.pid}-${randomBytes(3).toString("hex")}`;
const SHARED = sharedLimitsEnabled();
// key -> [{ id, at, payer, open, waiting, usd, lost }]: usd counts toward the
// seller, lost is what this buyer's call cost in full, waiting is a failed call
// whose charge is not read yet.
const rows = new Map();
const done = new Map(); // host key -> { usd, exp }: delivered, up to the figure
let seq = 0, sweepAt = KEYS_SWEEP_AT;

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
  if (rows.size + done.size < sweepAt) return;
  for (const k of [...rows.keys()]) live(k, now);
  for (const [k, v] of done) if (v.exp <= now) done.delete(k);
  sweepAt = Math.max(KEYS_SWEEP_AT, (rows.size + done.size) * 2);
}
const microOf = (usd) => Math.round(usd * 1e6);
const total = (list, f) => list.reduce((n, r) => n + f(r), 0);
const lostBy = (list, payer) => total(list, (r) => (!r.open && r.payer === payer ? r.lost : 0));

// The most one buyer adds to a key: half of what holds it.
const shareOf = (handle, key) => (isHost(key) ? handle.earned : handle.ceiling) / 2;
const isHost = (key) => !key.startsWith("payto:");
const microToUsd = (v) => (Number(v) || 0) / 1e6;

/** Shared figures for every window and the delivered counters, 0 each with no
 *  shared store or no answer (this process's own rows still bound it then). */
async function sharedFigures(keys, who, now) {
  const none = { lost: [], mine: [], open: [], waiting: [], done: [] };
  if (!SHARED) return none;
  const loss = (key) => ({ name: "seller-loss", key, windowMs: SELLER_LOSS_WINDOW_MS });
  const open = (key) => ({ name: "seller-open", key, windowMs: OPEN_MAX_MS });
  const own = keys.map((k) => `${k}|${who}`);
  const [r, ...counts] = await Promise.all([
    shared.windowReadMany([...keys.map(loss), ...own.map(loss), ...keys.map(open), ...own.map(open)], { now }),
    ...keys.map((k) => (isHost(k) ? shared.counterGet("seller-done", k, { now }) : { ok: true, value: 0 })),
  ]);
  for (const x of [r, ...counts]) if (!x?.ok) noteSharedLimitsDegraded(CONTROL, x);
  const n = keys.length, sum = (i) => microToUsd(r?.ok ? r.results?.[i]?.sum : 0);
  return {
    lost: keys.map((_, i) => sum(i)), mine: keys.map((_, i) => sum(n + i)),
    open: keys.map((_, i) => sum(2 * n + i)), waiting: keys.map((_, i) => sum(3 * n + i)),
    done: counts.map((c) => (c?.ok ? microToUsd(c.value) : 0)),
  };
}

/** Book a purchase from a seller at the price quoted. Resolves { ok, handle }, or
 *  { ok: false, busy } when it is at its bound (busy: only purchases still open
 *  are in the way). Close the handle with closeSellerSpend. */
export async function reserveSellerSpend({ seller, url = null, payTo = null, payer = null, usd, now = Date.now() }) {
  const ceiling = sellerLossCeilingUsd();
  const keys = ceiling == null ? [] : keysOf({ seller, url, payTo });
  if (!keys.length) return { ok: true, handle: null };
  const who = payerHash(payer);
  const far = await sharedFigures(keys, who, now);
  // No await from here to the booking: two calls cannot both take the last room.
  const at = (list, i) => list[i] || 0;
  const delivered = keys.reduce((n, k, i) => Math.max(n, at(far.done, i), done.get(k)?.exp > now ? done.get(k).usd : 0), 0);
  const earned = Math.min(ceiling, START_USD + delivered);
  for (let i = 0; i < keys.length; i++) {
    if (delivered > 0 && !isHost(keys[i])) continue;
    // The host and the wallet are held at their own figures.
    const allowance = isHost(keys[i]) ? earned : ceiling, room = allowance + ceiling;
    const list = live(keys[i], now), own = list.filter((r) => r.payer === who);
    const lost = Math.max(at(far.lost, i), total(list, (r) => (r.open ? 0 : r.usd)));
    const mine = Math.max(at(far.mine, i), lostBy(list, who));
    if (lost >= allowance - DUST || mine >= allowance / 2 - DUST) return { ok: false, busy: false };
    const open = Math.max(at(far.open, i), total(list, (r) => (r.open ? r.usd : 0)));
    const ownOpen = total(own, (r) => (r.open ? r.usd : 0));
    const waiting = Math.max(at(far.waiting, i), total(own, (r) => (r.waiting ? r.usd : 0)));
    // A seller with nothing booked is always tried, whatever one call costs.
    if (lost + open > 0 && lost + open + usd > room + DUST) return { ok: false, busy: open > 0 };
    if ((ownOpen > 0 && ownOpen + usd > room / 2 + DUST) || waiting >= room / 4) return { ok: false, busy: true };
  }
  const handle = { id: ++seq, keys, usd, payer: who, earned, ceiling };
  if (SHARED) for (const k of keys) void sharedWrite(CONTROL, shared.windowAdd("seller-open", k, { windowMs: OPEN_MAX_MS, member: `${PROC}:${handle.id}`, weight: microOf(usd), now }));
  for (const k of keys) rows.set(k, [...(rows.get(k) || []), { id: handle.id, at: now, payer: who, open: true, usd, lost: 0 }]);
  sweep(now);
  return { ok: true, handle };
}

// The later readings wait out their payment on a timer, hold a slot only while
// they read, and are asked again when the chain could not be read.
const READS_AT_ONCE = 20, READS_WAITING_MAX = 2000, READ_TRIES = 5, READ_AGAIN_MS = 30_000, READ_MAX_MS = 60_000;
let reading = 0, pending = 0;
const turns = [];
const pause = (ms) => new Promise((r) => { setTimeout(r, Math.max(0, ms)).unref?.(); });
async function inTurn(read, maxMs) {
  if (reading >= READS_AT_ONCE) await new Promise((r) => turns.push(r)); else reading++;
  const over = new AbortController(); // a reading past its time stops asking, and goes on next time
  try { return await Promise.race([read(over.signal), pause(maxMs).then(() => null)]); } catch { return null; } finally { over.abort(); const next = turns.shift(); if (next) next(); else reading--; }
}
async function readLater(later, { sleep = pause, maxMs = READ_MAX_MS } = {}) {
  if (typeof later !== "function" || pending >= READS_WAITING_MAX) return null;
  pending++;
  try {
    for (let i = 0; i < READ_TRIES; i++) {
      await sleep(i ? READ_AGAIN_MS * 2 ** (i - 1) : (later.notBefore || 0) - Date.now());
      const v = await inTurn(later, maxMs);
      if (v === true || v === false) return v;
    }
    return later.unread?.() === true ? true : null; // an account that could not be read in full
  } finally { pending--; }
}
/** Readings waiting, and running, for tests. */
export const __sellerReadsForTests = () => ({ pending, reading });

/** A paid call failed for `usd`: it is a loss when a charge is shown, else it
 *  stays open until `later` (resolves true, false, or null when unreadable)
 *  says. Resolves the charge read (true, false or null); never throws. */
export async function failSellerSpend(handle, usd, { shown = false, later = null, sleep, maxMs } = {}) {
  if (shown || !(usd > 0)) { closeSellerSpend(handle, usd); return shown; }
  if (handle && !handle.closed) {
    handle.waiting = true;
    for (const k of handle.keys) {
      for (const r of rows.get(k) || []) if (r.id === handle.id) r.waiting = true;
      if (SHARED) void sharedWrite(CONTROL, shared.windowAdd("seller-open", `${k}|${handle.payer}`, { windowMs: OPEN_MAX_MS, member: `${PROC}:${handle.id}`, weight: microOf(handle.usd) }));
    }
  }
  const charged = await readLater(later, { sleep, maxMs });
  closeSellerSpend(handle, charged === true ? usd : 0);
  return charged;
}

/** The call ended: `lostUsd` is what was paid with nothing delivered (0 when it
 *  delivered or was never paid); `deliveredUsd` is what was paid and delivered. */
export function closeSellerSpend(handle, lostUsd = 0, { now = Date.now(), deliveredUsd = 0 } = {}) {
  if (!handle || handle.closed) return;
  handle.closed = true;
  const member = `${PROC}:${handle.id}`;
  const lost = Math.max(0, Number(lostUsd) || 0);
  for (const k of handle.keys) {
    if (SHARED) {
      void sharedWrite(CONTROL, shared.windowRemove("seller-open", k, { member, weight: microOf(handle.usd) }));
      if (handle.waiting) void sharedWrite(CONTROL, shared.windowRemove("seller-open", `${k}|${handle.payer}`, { member, weight: microOf(handle.usd) }));
    }
    const list = (rows.get(k) || []).filter((r) => r.id !== handle.id);
    if (lost > 0) {
      const before = lostBy(fresh(list, now), handle.payer);
      list.push({ id: handle.id, at: now, payer: handle.payer, open: false, usd: Math.min(lost, Math.max(0, shareOf(handle, k) - before)), lost });
      if (SHARED) void shareLoss(k, handle, lost, member, now);
    }
    if (list.length) rows.set(k, list); else rows.delete(k);
    if (deliveredUsd > 0 && isHost(k)) noteDelivered(k, deliveredUsd, handle.ceiling, now);
  }
}
// The buyer's own count is added first and answers with its sum, so two replicas
// together never add more than the buyer's share to the seller's count.
async function shareLoss(k, handle, lost, member, now) {
  const add = (key, usd) => shared.windowAdd("seller-loss", key, { windowMs: SELLER_LOSS_WINDOW_MS, member, weight: microOf(usd), now });
  const mine = add(`${k}|${handle.payer}`, lost);
  void sharedWrite(CONTROL, mine);
  const r = await mine;
  if (!r?.ok) return;
  const usd = Math.min(lost, Math.max(0, shareOf(handle, k) - Math.max(0, microToUsd(r.sum) - lost)));
  if (usd > 0) await sharedWrite(CONTROL, add(k, usd));
}
function noteDelivered(k, usd, ceiling, now) {
  const had = done.get(k), kept = had?.exp > now ? had.usd : 0;
  if (kept >= ceiling) return; // the allowance is at its most
  done.set(k, { usd: kept + usd, exp: kept ? had.exp : now + DONE_WINDOW_MS });
  if (SHARED) void sharedWrite(CONTROL, shared.counterAdd("seller-done", k, microOf(usd), DONE_WINDOW_MS, { now }));
}

export function __resetSellerLossForTests() { rows.clear(); done.clear(); sweepAt = KEYS_SWEEP_AT; }
export const __sellerLossKeysForTests = () => rows.size + done.size;

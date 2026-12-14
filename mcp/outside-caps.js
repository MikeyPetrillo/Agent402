// Spending caps for outside sellers: what pay.fetch (./pay-any.js) may pay a
// seller that is not Agent402, from this computer's own wallet. On by default.
//
//   AGENT402_OUTSIDE_MAX_PER_CALL        most one outside payment may be (default $0.50)
//   AGENT402_OUTSIDE_MAX_PER_DAY         most all outside payments may be per UTC day (default $5)
//   AGENT402_OUTSIDE_MAX_PER_SELLER_DAY  most one seller may be paid per UTC day (default $2);
//                                        a seller is counted by its payTo address AND by its host,
//                                        so neither a new host nor a new address resets it
//   AGENT402_OUTSIDE_AUTO_USD            pay without asking only BELOW this amount, and only a
//                                        known seller (default $0.05); everything else asks
//
// `off` turns a cap off (for AGENT402_OUTSIDE_AUTO_USD, `off` means never pay
// without asking). A value that does not read as a USD amount keeps the
// default and is named once on stderr. Agent402's own services are never held
// to these: they keep AGENT402_MAX_PER_CALL and the other package caps.
//
// The day's totals are kept in spend.json (./spend-ledger.js, mode 0600) under
// `outside`, so a restart or a second server on the machine reads the same
// figures; calls in flight hold their amount in this process until they end,
// and the session deposits another live server on this computer holds in an
// open channel (its rows in sessions.json), and those a stopped server left
// for this wallet until a server takes them over, are counted here too, as are
// the outside payments another server sent and has not booked yet (its rows
// in spend.json's `held`, ./held-payments.js), running or stopped, until they
// expire or a server takes them over, which books them as spent here in the
// same write.
// A payment whose outcome is unknown is counted as spent (the safe direction).
import { maxOf } from "./spread-safe.js";
import { dirname, join } from "node:path";
import { ensureConfigDir, CONFIG_DIR_SHARED } from "./config-dir.js";
import { dayKey, nextDayStart, readSpendFile, withPendingChanges, updateSpendFile } from "./spend-ledger.js";
import { otherServersHeld } from "./mpp-session-pay.js";

export const OUTSIDE_ENV = Object.freeze({
  perCall: "AGENT402_OUTSIDE_MAX_PER_CALL",
  perDay: "AGENT402_OUTSIDE_MAX_PER_DAY",
  perSellerDay: "AGENT402_OUTSIDE_MAX_PER_SELLER_DAY",
  auto: "AGENT402_OUTSIDE_AUTO_USD",
});
export const OUTSIDE_DEFAULTS = Object.freeze({ perCall: 0.5, perDay: 5, perSellerDay: 2, auto: 0.05 });

const MICRO = 1_000_000;
const toMicro = (usd) => Math.round(Number(usd) * MICRO);
const usd = (micro) => Number((micro / MICRO).toFixed(6));
const money = (n) => `$${Number(n).toFixed(4)}`;

/** One cap from the environment: { usd, source, setting }. `off` is Infinity
 *  (0 for the auto-pay threshold: never without asking); malformed keeps the default. */
export function outsideCapOf(env, which, warn = () => {}) {
  const name = OUTSIDE_ENV[which];
  const def = OUTSIDE_DEFAULTS[which];
  const fromDefault = { usd: def, source: "package default", setting: name };
  if (!Object.prototype.hasOwnProperty.call(env, name)) return fromDefault;
  const raw = String(env[name]).trim().toLowerCase();
  if (raw === "off") return { usd: which === "auto" ? 0 : Infinity, source: `environment variable ${name}`, setting: name };
  const n = raw === "" ? NaN : Number(raw);
  if (Number.isFinite(n) && n >= 0) return { usd: n, source: `environment variable ${name}`, setting: name };
  warn(`${name} is not a USD amount or "off"; keeping the default ($${def})`);
  return { ...fromDefault, source: `package default (${name} is set but is not a USD amount)` };
}

/** One seller's host as every cap key counts it: lower case, an IDN in
 *  punycode, no port and no trailing dots, so `Seller.Example.:443` and
 *  `seller.example` are one seller. */
export function canonicalHost(host) {
  const raw = String(host || "").trim();
  let name;
  try { name = new URL(`http://${raw}`).hostname; } catch { name = raw.toLowerCase(); }
  return name.toLowerCase().replace(/\.+$/, "");
}

/** The keys one seller is counted under: its payTo address and its host. */
export function sellerKeys({ payTo, host }) {
  const p = String(payTo || "");
  const addr = /^0x[0-9a-fA-F]{40}$/.test(p) ? p.toLowerCase() : p; // base58 is never case-folded
  return [`payto:${addr}`, `host:${canonicalHost(host)}`];
}

export class OutsideCaps {
  constructor({ file, env = process.env, now = () => Date.now(), warn = () => {}, externalHolds = () => [] }) {
    this.file = file;
    this.now = now;
    this.externalHolds = externalHolds; // () => [{ usd, payTo, host } | { usd, keys }]: amounts other servers hold
    this.caps = Object.fromEntries(Object.keys(OUTSIDE_ENV).map((k) => [k, outsideCapOf(env, k, warn)]));
    this.inflight = new Set(); // { micro, keys }
  }

  /** The file's `outside` block for today: { totalMicro, sellers }. Throws when the file cannot be read. */
  _today(ms = this.now()) {
    let doc;
    try { doc = withPendingChanges(this.file, readSpendFile(this.file)); } catch (e) {
      if (e?.code === CONFIG_DIR_SHARED) throw new Error(`the spend ledger at ${this.file} is not trusted, so the outside-seller caps cannot be checked: ${e.message}`);
      throw new Error(`the spend ledger at ${this.file} cannot be read, so the outside-seller caps cannot be checked; fix or remove that file`);
    }
    const o = doc && typeof doc === "object" ? doc.outside : null;
    if (!o || o.day !== dayKey(ms)) return { totalMicro: 0, sellers: {} };
    return { totalMicro: Math.max(0, Number(o.totalMicro) || 0), sellers: o.sellers && typeof o.sellers === "object" ? o.sellers : {} };
  }

  _inflight(keys = null) {
    let total = 0, seller = 0;
    let others = [];
    try { others = this.externalHolds() || []; } catch { others = []; }
    const held = [...this.inflight, ...others.map((o) => ({ micro: Math.max(0, toMicro(o.usd)), keys: Array.isArray(o.keys) ? o.keys : sellerKeys(o) }))];
    for (const h of held) {
      total += h.micro;
      if (keys && h.keys.some((k) => keys.includes(k))) seller += h.micro;
    }
    return { total, seller };
  }

  /** Each cap, what is spent today and what is left, for payment.info. */
  status(ms = this.now()) {
    let t;
    try { t = this._today(ms); } catch (e) { return { error: e.message }; }
    const one = (c) => ({ usd: c.usd === Infinity ? "unlimited" : c.usd, source: c.source, setting: c.setting });
    return {
      perCall: one(this.caps.perCall),
      perDay: { ...one(this.caps.perDay), spentTodayUsd: usd(t.totalMicro) },
      perSellerDay: one(this.caps.perSellerDay),
      autoPayBelowUsd: { usd: this.caps.auto.usd, source: this.caps.auto.source, setting: this.caps.auto.setting, knownSellersOnly: true },
      resetsAt: new Date(nextDayStart(ms)).toISOString(),
    };
  }

  /** True when `priceUsd` may be paid without asking (the seller must also be known). */
  autoPayable(priceUsd) { return priceUsd < this.caps.auto.usd; }

  /** The refusal for paying `priceUsd` to this seller now, naming the setting that raises it, or null. */
  refusal(priceUsd, seller, ms = this.now(), { perCallCap = true } = {}) {
    const keys = sellerKeys(seller);
    const price = toMicro(priceUsd);
    const { perCall, perDay, perSellerDay } = this.caps;
    if (perCallCap && Number.isFinite(perCall.usd) && price > toMicro(perCall.usd)) {
      return { setting: perCall.setting, text: `Refused without paying: this outside seller asks ${money(priceUsd)}, above the per-call cap for outside sellers (${perCall.setting}, $${perCall.usd}). Raise ${perCall.setting}, or set it to off, on this MCP server to pay it.` };
    }
    let t;
    try { t = this._today(ms); } catch (e) { return { setting: null, text: `Refused without paying: ${e.message}.` }; }
    const fl = this._inflight(keys);
    const resets = new Date(nextDayStart(ms)).toISOString();
    if (Number.isFinite(perDay.usd)) {
      const left = toMicro(perDay.usd) - t.totalMicro - fl.total;
      if (price > left) return { setting: perDay.setting, text: `Refused without paying: this outside seller asks ${money(priceUsd)}, and the daily cap for outside sellers (${perDay.setting}, $${perDay.usd}) has ${money(usd(Math.max(0, left)))} left today. It resets at ${resets} (UTC). Raise ${perDay.setting}, or set it to off, on this MCP server to continue sooner.` };
    }
    if (Number.isFinite(perSellerDay.usd)) {
      const spent = maxOf(keys.map((k) => Math.max(0, Number(t.sellers[k]) || 0)));
      const left = toMicro(perSellerDay.usd) - spent - fl.seller;
      if (price > left) return { setting: perSellerDay.setting, text: `Refused without paying: this outside seller asks ${money(priceUsd)}, and the per-seller daily cap (${perSellerDay.setting}, $${perSellerDay.usd}) has ${money(usd(Math.max(0, left)))} left today for this seller (counted by its address and by its host). It resets at ${resets} (UTC). Raise ${perSellerDay.setting}, or set it to off, on this MCP server to continue sooner.` };
    }
    return null;
  }

  /** The refusal for one call of `priceUsd` under the per-call cap alone, or
   *  null: a session voucher, whose amount the channel's deposit already holds
   *  against the daily caps. */
  perCallRefusal(priceUsd) {
    const { perCall } = this.caps;
    if (Number.isFinite(perCall.usd) && toMicro(priceUsd) > toMicro(perCall.usd)) {
      return { setting: perCall.setting, text: `Refused without paying: this outside seller asks ${money(priceUsd)} a call, above the per-call cap for outside sellers (${perCall.setting}, $${perCall.usd}). Raise ${perCall.setting}, or set it to off, on this MCP server to pay it.` };
    }
    return null;
  }

  /** What the daily caps still leave for this seller now, in USD, after what
   *  is spent today and held in flight (Infinity with both off); 0 when the
   *  file cannot be read. Sizes a session deposit, which never exceeds it. */
  leftFor(seller, ms = this.now()) {
    const keys = sellerKeys(seller);
    let t;
    try { t = this._today(ms); } catch { return 0; }
    const fl = this._inflight(keys);
    const { perDay, perSellerDay } = this.caps;
    let left = Infinity;
    if (Number.isFinite(perDay.usd)) left = Math.min(left, usd(Math.max(0, toMicro(perDay.usd) - t.totalMicro - fl.total)));
    if (Number.isFinite(perSellerDay.usd)) {
      const spent = maxOf(keys.map((k) => Math.max(0, Number(t.sellers[k]) || 0)));
      left = Math.min(left, usd(Math.max(0, toMicro(perSellerDay.usd) - spent - fl.seller)));
    }
    return left;
  }

  /** Move `usd` of a hold to today's totals (a session call served from its
   *  deposit): the hold shrinks by the same amount, so the two never count it twice. */
  spendFrom(hold, amountUsd) {
    if (!hold || !this.inflight.has(hold)) return;
    const micro = Math.min(hold.micro, toMicro(amountUsd));
    if (!(micro > 0)) return;
    hold.micro -= micro;
    this._record(micro, hold.keys);
  }

  /** Check and hold `priceUsd` for this seller in one step (no await between).
   *  A session deposit passes perCallCap: false: it is not one call, and each
   *  voucher drawn on it is held to the per-call cap instead (perCallRefusal).
   *  { hold } to release or settle later, or { refusal }. */
  reserve(priceUsd, seller, { perCallCap = true } = {}) {
    const r = this.refusal(priceUsd, seller, this.now(), { perCallCap });
    if (r) return { refusal: r };
    const h = { micro: toMicro(priceUsd), keys: sellerKeys(seller) };
    this.inflight.add(h);
    return { hold: h };
  }

  /** Hold `priceUsd` for this seller again without a check: a session deposit
   *  a stopped server left in an open channel (./mpp-session-pay.js, the
   *  sessions file), already approved and sent. { hold }. */
  restore(priceUsd, seller) {
    const h = { micro: Math.max(0, toMicro(priceUsd)), keys: sellerKeys(seller) };
    this.inflight.add(h);
    return { hold: h };
  }

  /** End a hold: `spent` writes its amount to today's totals, or `usd` when
   *  that is given and no larger than the amount held (an upto payment that
   *  settled for less than its ceiling). */
  finish(hold, { spent, usd = null }) {
    if (!hold || !this.inflight.has(hold)) return;
    const micro = Number.isFinite(usd) && usd >= 0 && toMicro(usd) <= hold.micro ? toMicro(usd) : hold.micro;
    try { if (spent) this._record(micro, hold.keys); } finally { this.inflight.delete(hold); }
  }

  _record(micro, keys, ms = this.now()) {
    if (!(micro > 0)) return;
    ensureConfigDir(dirname(this.file));
    // Under the spend file's lock; a change that waits for it is counted here
    // at once and written as soon as the lock is free (./spend-ledger.js).
    updateSpendFile(this.file, (doc) => bookOutsideSpent(doc, micro, keys, ms));
  }
}

/** `doc` (the spend file) with `micro` booked to today's outside totals under
 *  `keys`: the one way an outside amount is written as spent, by these caps
 *  and by a takeover of a stopped server's held row (./held-payments.js). */
export function bookOutsideSpent(doc, micro, keys, ms) {
  if (!(micro > 0)) return doc;
  const day = dayKey(ms);
  const prev = doc.outside && doc.outside.day === day ? doc.outside : { day, totalMicro: 0, sellers: {} };
  const sellers = { ...(prev.sellers || {}) };
  for (const k of keys) sellers[k] = (Number(sellers[k]) || 0) + micro;
  return { version: 1, unit: "micro-USD", ...doc, outside: { day, totalMicro: (Number(prev.totalMicro) || 0) + micro, sellers } };
}

/** The caps for this process's environment, kept in the config folder's spend.json. */
export function outsideCapsFromEnv({ env = process.env, dir, warn = () => {}, payer = null, heldRows = null } = {}) {
  const held = () => { try { return typeof heldRows === "function" ? heldRows() || [] : []; } catch { return []; } };
  return new OutsideCaps({ file: join(dir, "spend.json"), env, warn, externalHolds: () => [...otherServersHeld({ dir, payer }), ...held()] });
}

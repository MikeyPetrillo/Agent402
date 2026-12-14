// Daily and monthly spending caps that hold across restarts.
//
// AGENT402_MAX_USD_PER_DAY and AGENT402_MAX_USD_PER_MONTH (unset or "off" = no
// cap) bound what this package spends per UTC day and per UTC calendar month,
// counted in a small file (spend.json, mode 0600) in the package's config
// folder (./config-dir.js), so a restart, or a second copy of the server on
// the same machine, reads the same totals. Only spend that was confirmed
// (settled, debited, or taken before the call ran) is written; a payment whose
// outcome is unknown is held against the caps in the process that sent it.
// The file is written only while one of these caps is set.
//
// Amounts are kept as whole micro-dollars, so repeated small calls never
// drift. A file that exists but cannot be read (or is not a plain file this
// user owns, ./staged-write.js readOwnFile) refuses paid calls with its path
// named, rather than starting the count again from zero.
//
// Every write to the spend file (this ledger, ./outside-caps.js and
// ./held-payments.js) is one change made under the file's lock (lockFile).
// A change waits a short while for the lock; when another server holds it
// longer, the change is kept in this process (counted by every read here at
// once) and written by a retry as soon as the lock is free, or at exit: a
// confirmed payment's record is never written without the lock and never
// dropped while the file can be read (updateSpendFile).
import { dirname, join } from "node:path";
import { ensureConfigDir, assertPrivateConfigDir, CONFIG_DIR_SHARED } from "./config-dir.js";
import { execFileSync } from "node:child_process";
import { writeFileStaged, readOwnFile, lockBeside, processStartOf } from "./staged-write.js";

const MICRO = 1_000_000;
// How long a change waits for the lock in the call that makes it, how long a
// retry waits, and how often one runs. A lock is held for one read and one
// flushed write (milliseconds). By ./staged-write.js lockBeside, a lock whose
// holder has stopped (its pid gone, or reused by another process: the start
// time differs) is taken over at once; one whose holder is alive with a start
// time that matches, never (however long it is paused); one whose live pid's
// start time cannot be compared, once it is older than ten minutes
// (LOCK_UNCOMPARED_STALE_MS) or dated in the future; and one that names no
// holder (an earlier version's), once it is older than LOCK_STALE_MS or dated
// in the future.
const LOCK_WAIT_MS = 250;
const RETRY_WAIT_MS = 50;
const RETRY_EVERY_MS = 100;
const LOCK_STALE_MS = 10_000;

export const DAY_CAP_ENV = "AGENT402_MAX_USD_PER_DAY";
export const MONTH_CAP_ENV = "AGENT402_MAX_USD_PER_MONTH";
// No daily or monthly cap is written or applied by default, for a new setup
// or an existing one: `setup` and `wallet new` print a config with no cap and
// one line saying how to set one (DAY_CAP_HOW), and the server says once at
// start that none is set.
export const DAY_CAP_HOW = `No daily spending cap is set. To set one that holds across restarts, add ${DAY_CAP_ENV}=<USD per UTC day> to the server's env (and ${MONTH_CAP_ENV} for a monthly one).`;

/** A cap from the environment: Infinity when unset, empty or "off". A value
 *  that is not a non-negative USD amount is named on `warn` and read as 0
 *  (nothing is spent until it is fixed), since reading a typo as no cap
 *  would remove the limit the user meant to set. */
export function capOf(env, name, warn = () => {}) {
  if (!Object.prototype.hasOwnProperty.call(env, name)) return Infinity;
  const raw = String(env[name]).trim().toLowerCase();
  if (raw === "" || raw === "off") return Infinity;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return n;
  warn(`${name} is not a USD amount or "off"; no paid call is made until it is fixed`);
  return 0;
}

export const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
export const monthKey = (ms) => new Date(ms).toISOString().slice(0, 7);
/** The next UTC midnight after `ms`. */
export function nextDayStart(ms) { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1); }
/** The first instant of the next UTC month after `ms`. */
export function nextMonthStart(ms) { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }

const usd = (micro) => Number((micro / MICRO).toFixed(6));
const money = (n) => `$${Number(n).toFixed(4)}`;

export class SpendLedger {
  /** @param {{file: string, dayCap?: number, monthCap?: number, now?: () => number}} o */
  constructor({ file, dayCap = Infinity, monthCap = Infinity, now = () => Date.now() }) {
    this.file = file;
    this.dayCap = dayCap;
    this.monthCap = monthCap;
    this.now = now;
  }
  get enabled() { return Number.isFinite(this.dayCap) || Number.isFinite(this.monthCap); }

  /** The file's document; `{}` when it does not exist; throws when it exists but cannot be read. */
  _read() {
    let doc;
    try { doc = readSpendFile(this.file); } catch (e) { throw e?.code === CONFIG_DIR_SHARED ? new Error(`the spend ledger at ${this.file} is not trusted, so the daily and monthly caps cannot be checked: ${e.message}`) : this._unreadable(); }
    return withPendingChanges(this.file, doc);
  }
  _unreadable() { return new Error(`the spend ledger at ${this.file} cannot be read, so the daily and monthly caps cannot be checked; fix or remove that file`); }

  /** Spent today and this month (UTC), in micro-dollars. */
  _totals(ms = this.now()) {
    const doc = this._read();
    const d = Number(doc.days?.[dayKey(ms)]) || 0;
    const m = Number(doc.months?.[monthKey(ms)]) || 0;
    return { dayMicro: Math.max(0, d), monthMicro: Math.max(0, m) };
  }

  /** Where each cap stands now. */
  status(ms = this.now()) {
    const t = this._totals(ms);
    const one = (cap, spentMicro, resetsAt, env) => Number.isFinite(cap)
      ? { capUsd: cap, spentUsd: usd(spentMicro), leftUsd: Math.max(0, usd(Math.round(cap * MICRO) - spentMicro)), resetsAt: new Date(resetsAt).toISOString(), setting: env }
      : null;
    return {
      day: one(this.dayCap, t.dayMicro, nextDayStart(ms), DAY_CAP_ENV),
      month: one(this.monthCap, t.monthMicro, nextMonthStart(ms), MONTH_CAP_ENV),
    };
  }

  /** The most that may still be spent under both caps (Infinity with none set). */
  leftUsd(ms = this.now()) {
    if (!this.enabled) return Infinity;
    const s = this.status(ms);
    return Math.min(s.day ? s.day.leftUsd : Infinity, s.month ? s.month.leftUsd : Infinity);
  }

  /** The refusal text when `priceUsd` (plus `otherUsd` already committed in
   *  this process) does not fit under a cap, else null. */
  refusal(priceUsd, slug, { otherUsd = 0, ms = this.now() } = {}) {
    if (!this.enabled) return null;
    let s;
    try { s = this.status(ms); } catch (e) { return `Refused without paying: ${e.message}.`; }
    for (const [cap, period] of [[s.day, "today"], [s.month, "this month"]]) {
      if (!cap) continue;
      const left = Math.max(0, cap.leftUsd - otherUsd);
      if (priceUsd > left + 1e-9) {
        const which = period === "today" ? "daily" : "monthly";
        return `Refused without paying: "${slug}" costs $${priceUsd}, and the ${which} spending cap (${cap.setting}, $${cap.capUsd}) has ${money(left)} left ${period} (${money(cap.spentUsd)} spent${otherUsd ? `, ${money(otherUsd)} committed to calls in flight or awaiting an outcome` : ""}). It resets at ${cap.resetsAt} (UTC). Raise ${cap.setting}, or set it to off, on this MCP server to continue sooner.`;
      }
    }
    return null;
  }

  /** One line for a cap that refused at signing, or "" with no cap set. */
  summary(ms = this.now()) {
    if (!this.enabled) return "";
    let s;
    try { s = this.status(ms); } catch (e) { return ` ${e.message}.`; }
    const parts = [];
    if (s.day) parts.push(`${DAY_CAP_ENV} $${s.day.capUsd}: ${money(s.day.leftUsd)} left today, resets ${s.day.resetsAt}`);
    if (s.month) parts.push(`${MONTH_CAP_ENV} $${s.month.capUsd}: ${money(s.month.leftUsd)} left this month, resets ${s.month.resetsAt}`);
    return ` (${parts.join("; ")})`;
  }

  /** Add confirmed spend. No-op with no cap set or a non-positive amount.
   *  Returns false when the change waits for the lock (it is counted here at
   *  once and written by a retry); throws when its write failed (it is kept
   *  and retried too). */
  record(amountUsd, ms = this.now()) {
    if (!this.enabled || !(amountUsd > 0)) return true;
    const add = Math.round(amountUsd * MICRO);
    ensureConfigDir(dirname(this.file));
    const r = updateSpendFile(this.file, (doc) => {
      const d = dayKey(ms), m = monthKey(ms);
      const days = {}, months = {};
      // Only the current and the previous period are kept.
      const prevDay = dayKey(ms - 86_400_000), prevMonth = monthKey(Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), 0));
      for (const k of [prevDay, d]) if (Number(doc.days?.[k]) > 0) days[k] = Math.round(Number(doc.days[k]));
      for (const k of [prevMonth, m]) if (Number(doc.months?.[k]) > 0) months[k] = Math.round(Number(doc.months[k]));
      days[d] = (days[d] || 0) + add;
      months[m] = (months[m] || 0) + add;
      // The outside-seller totals (./outside-caps.js) and the held payments
      // (./held-payments.js) share this file and are kept as they are.
      return { version: 1, unit: "micro-USD", days, months, ...(doc.outside && typeof doc.outside === "object" ? { outside: doc.outside } : {}), ...(Array.isArray(doc.held) ? { held: doc.held } : {}) };
    });
    if (r === "pending" && pendingWriteError(this.file)) throw pendingWriteError(this.file);
    return r !== "pending";
  }
}

/** A pid's start time outside Linux (where ./staged-write.js reads /proc):
 *  `ps -o lstart=` under a fixed locale and time zone, so every server reads
 *  one process's start alike; null when ps cannot say. */
export function psStartOf(pid) {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"], env: { LC_ALL: "C", LANG: "C", TZ: "UTC" } }).trim();
    return out ? `ps:${out}` : null;
  } catch { return null; }
}
/** How every writer of the spend file reads a pid's start time. */
export const lockStartOf = (pid) => processStartOf(pid, psStartOf);

/** An exclusive lock beside `file` (`<file>.lock`), shared by every writer
 *  of it (./staged-write.js lockBeside: taken over from a holder that has
 *  stopped, never from a live one whose start time matches, and from a live
 *  pid whose start time cannot be compared only after ten minutes, as the
 *  comment above LOCK_WAIT_MS says); returns the release (its
 *  held() says whether the lock is still this hold's), or null when it
 *  cannot be taken inside `waitMs`. Never a release that holds nothing: a
 *  caller that gets null writes nothing. */
export function lockFile(file, { waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS, alive, now } = {}) {
  return lockBeside(file, { waitMs, staleMs, startOf: lockStartOf, ...(alive ? { alive } : {}), ...(now ? { now } : {}) });
}

/** The spend file's document: `{}` when it does not exist. Throws when it is
 *  not a plain file this user owns or is not a JSON object. */
export function readSpendFile(file) {
  // A folder other users can write to lets them remove this file, which
  // would read as nothing spent (./config-dir.js).
  assertPrivateConfigDir(dirname(file));
  let text;
  try { text = readOwnFile(file); } catch (e) { if (e?.code === "ENOENT") return {}; throw e; }
  const doc = JSON.parse(text);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${file} is not a JSON object`);
  return doc;
}

// The changes this process made to a spend file that wait for its lock, per
// file, in order. Each is a function from the document to the next one (it
// never changes its input).
const PENDING = new Map();

/** `doc` with this process's waiting changes to `file` applied: what a read
 *  in this process counts. */
export function withPendingChanges(file, doc) {
  const q = PENDING.get(file);
  if (!q || !q.changes.length) return doc;
  let d = doc;
  for (const fn of q.changes) d = fn(d) || d;
  return d;
}

/** Apply `change` (doc -> next doc) to the spend file under its lock. Returns
 *  "written"; "pending" when the lock (or the write) did not go through: the
 *  change is kept and retried until it lands, and at exit; or "unreadable"
 *  when the file cannot be read: it is never written over, and the caps
 *  refuse until it is fixed or removed, so the change is let go. With
 *  `keep: false` a change that cannot be written now is not kept: "busy". */
export function updateSpendFile(file, change, { waitMs = LOCK_WAIT_MS, keep = true } = {}) {
  let q = PENDING.get(file);
  if (!q) { q = { changes: [], timer: null, onExit: null, writeError: null }; PENDING.set(file, q); }
  q.changes.push(change);
  const r = flushSpendFile(file, { waitMs });
  if (r === "pending" && !keep) {
    const i = q.changes.indexOf(change);
    if (i >= 0) q.changes.splice(i, 1);
    settle(file, q);
    return "busy";
  }
  return r;
}

/** Write the waiting changes to `file` in one locked step. */
export function flushSpendFile(file, { waitMs = RETRY_WAIT_MS } = {}) {
  const q = PENDING.get(file);
  if (!q || !q.changes.length) return "written";
  const unlock = lockFile(file, { waitMs });
  if (!unlock) { retryLater(file, q); return "pending"; }
  const taken = q.changes.slice();
  try {
    let doc;
    try { doc = readSpendFile(file); } catch {
      q.changes.splice(0, taken.length);
      settle(file, q);
      return "unreadable";
    }
    for (const fn of taken) doc = fn(doc) || doc;
    // A hold another server took over (this one was paused past every bound)
    // writes nothing: the changes wait for the lock again.
    if (!unlock.held()) { retryLater(file, q); return "pending"; }
    try { writeFileStaged(file, JSON.stringify(doc) + "\n"); } catch (e) {
      q.writeError = e;
      retryLater(file, q);
      return "pending";
    }
    q.changes.splice(0, taken.length);
    q.writeError = null;
    settle(file, q);
    return "written";
  } finally { unlock(); }
}

/** Why the last write of `file` that is still waiting failed, else null. */
export const pendingWriteError = (file) => PENDING.get(file)?.writeError || null;
/** How many changes to `file` wait for its lock in this process. */
export const pendingChanges = (file) => PENDING.get(file)?.changes.length || 0;

function retryLater(file, q) {
  if (!q.onExit) {
    // At exit the lock is waited for past LOCK_STALE_MS (a stopped holder's
    // lock is taken over at once, one naming no holder after that bound), so
    // a confirmed record lands unless a live server holds the lock throughout
    // (a paused one: its lock is never taken, so nothing is written over).
    q.onExit = () => { flushSpendFile(file, { waitMs: LOCK_STALE_MS + 1_000 }); };
    process.on("exit", q.onExit);
  }
  if (!q.timer) {
    // A write that failed (a full disk) is retried more slowly than a lock.
    const every = q.writeError ? 2_000 : RETRY_EVERY_MS;
    // Unref'd: a process that ends meanwhile writes them at exit instead.
    q.timer = setTimeout(() => { q.timer = null; flushSpendFile(file); }, every);
    q.timer.unref?.();
  }
}

function settle(file, q) {
  if (q.changes.length) return;
  if (q.timer) { clearTimeout(q.timer); q.timer = null; }
  if (q.onExit) { process.off("exit", q.onExit); q.onExit = null; }
  PENDING.delete(file);
}

/** The ledger for this process's environment. */
export function ledgerFromEnv({ env = process.env, dir, warn = () => {} } = {}) {
  return new SpendLedger({ file: join(dir, "spend.json"), dayCap: capOf(env, DAY_CAP_ENV, warn), monthCap: capOf(env, MONTH_CAP_ENV, warn) });
}

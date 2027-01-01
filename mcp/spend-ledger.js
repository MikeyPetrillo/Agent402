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
//
// A confirmed amount (spent here, or to an outside seller) is first appended
// to this process's journal beside the file (`spend.json.journal-<random>`,
// one JSON line per amount, flushed to disk before record() returns), so a
// process killed before the lock is free (kill -9, a crash, a power cut after
// the flush) loses no record. Every read of the file counts the journals'
// amounts it has not folded in yet, and every locked write folds them in, by
// id (the file lists the ids folded while their journal is there), so each
// is counted once. A journal is removed by its own process once folded in,
// or by any writer once its process has stopped.
//
// The file's existence is marked outside the config folder (spendMarkerOf: a
// small file beside the folder, named for the file's path). A spend file that
// is missing while its mark is there (removed, or the folder made again)
// refuses paid calls instead of reading as nothing spent; removing the mark
// starts the count again from zero, on purpose. A first run (no file, no
// mark) reads zero.
import { dirname, basename, join, resolve } from "node:path";
import { readdirSync, lstatSync, unlinkSync } from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { ensureConfigDir, assertPrivateConfigDir, CONFIG_DIR_SHARED } from "./config-dir.js";
import { execFileSync } from "node:child_process";
import { writeFileStaged, readOwnFile, appendOwnFile, lockBeside, processStartOf } from "./staged-write.js";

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
// Another accepted name for the daily cap; with both set the lower applies.
export const DAY_CAP_ALIAS = "AGENT402_DAILY_LIMIT_USD";
export const MONTH_CAP_ENV = "AGENT402_MAX_USD_PER_MONTH";
// No daily or monthly cap is written or applied by default, for a new setup
// or an existing one: `setup` and `wallet new` print a config with no cap and
// one line saying how to set one (DAY_CAP_HOW), and the server says once at
// start that none is set.
// The line is read in terminals and in agent transcripts, and some of those
// views show an angle bracket as an HTML entity, so the placeholder is a plain
// word and no number is suggested (mcp/test-help.js).
export const DAY_CAP_HOW = `No daily spending cap is set. To set one that holds across restarts, add ${DAY_CAP_ENV}=AMOUNT to the server's env, where AMOUNT is a number of US dollars per UTC day (and ${MONTH_CAP_ENV} for a monthly one).`;

/** A cap from the environment: Infinity when unset, empty or "off". A value
 *  that is not a non-negative USD amount is named on `warn` and read as 0
 *  (nothing is spent until it is fixed), since reading a typo as no cap
 *  would remove the limit the user meant to set. */
export function capOf(env, name, warn = () => {}) {
  if (!Object.prototype.hasOwnProperty.call(env, name)) return Infinity;
  const raw = String(env[name]).trim().toLowerCase();
  if (raw === "" || raw === "off") return Infinity;
  const n = /^[+-]?0[xbo]/.test(raw) ? NaN : Number(raw); // "0x...": a key, not an amount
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
  constructor({ file, dayCap = Infinity, daySetting = DAY_CAP_ENV, monthCap = Infinity, now = () => Date.now() }) {
    this.file = file;
    this.dayCap = dayCap;
    this.daySetting = daySetting;
    this.monthCap = monthCap;
    this.now = now;
  }
  get enabled() { return Number.isFinite(this.dayCap) || Number.isFinite(this.monthCap); }

  /** The file's document; `{}` when it does not exist; throws when it exists but cannot be read. */
  _read() {
    let doc;
    try { doc = readSpendFile(this.file); } catch (e) {
      if (e?.code === CONFIG_DIR_SHARED) throw new Error(`the spend ledger at ${this.file} is not trusted, so the daily and monthly caps cannot be checked: ${e.message}`);
      throw e?.code === SPEND_LEDGER_GONE ? e : this._unreadable();
    }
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
      day: one(this.dayCap, t.dayMicro, nextDayStart(ms), this.daySetting),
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
    if (s.day) parts.push(`${this.daySetting} $${s.day.capUsd}: ${money(s.day.leftUsd)} left today, resets ${s.day.resetsAt}`);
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
    const r = bookConfirmed(this.file, { op: "spend", micro: add, ms });
    if (r === "pending" && pendingWriteError(this.file)) throw pendingWriteError(this.file);
    return r !== "pending";
  }
}

/** `doc` (the spend file) with `micro` added to the day and month of `ms`;
 *  only the current and the previous period are kept (and any later one).
 *  The outside-seller totals (./outside-caps.js), the held payments
 *  (./held-payments.js) and the folded journal ids are kept as they are. */
export function bookSpent(doc, micro, ms) {
  const d = dayKey(ms), m = monthKey(ms);
  const prevDay = dayKey(ms - 86_400_000), prevMonth = monthKey(Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), 0));
  const keep = (src, floor) => {
    const out = {};
    for (const [k, v] of Object.entries(src && typeof src === "object" ? src : {})) if (k >= floor && Number(v) > 0) out[k] = Math.round(Number(v));
    return out;
  };
  const days = keep(doc.days, prevDay), months = keep(doc.months, prevMonth);
  days[d] = (days[d] || 0) + micro;
  months[m] = (months[m] || 0) + micro;
  return { ...doc, version: 1, unit: "micro-USD", days, months };
}

// ---- the journal of confirmed amounts ----------------------------------------
// One per process and spend file: `<file>.journal-<JOURNAL_RUN>`, appended
// and flushed per amount. A line: { id, pid, run, start, op, micro, ms[, keys] }.
const JOURNAL_RUN = randomBytes(9).toString("hex");
const JOURNAL_MAX_BYTES = 4 * 1024 * 1024;
const journalPrefix = (file) => `${basename(file)}.journal-`;
const ownJournalOf = (file) => `${file}.journal-${JOURNAL_RUN}`;
const OPS = {
  spend: (doc, e) => bookSpent(doc, e.micro, e.ms),
  // An outside amount of an earlier day than the file's outside block counts
  // for that day only, which is over: it is not added to today's.
  outside: (doc, e) => (doc.outside && typeof doc.outside.day === "string" && doc.outside.day > dayKey(e.ms) ? doc : bookOutsideSpent(doc, e.micro, e.keys, e.ms)),
};

/** `doc` (the spend file) with `micro` booked to today's outside totals under
 *  `keys`: the one way an outside amount is written as spent, by the outside
 *  caps (./outside-caps.js, which exports it too) and by a takeover of a
 *  stopped server's held row (./held-payments.js). */
export function bookOutsideSpent(doc, micro, keys, ms) {
  if (!(micro > 0)) return doc;
  const day = dayKey(ms);
  const prev = doc.outside && doc.outside.day === day ? doc.outside : { day, totalMicro: 0, sellers: {} };
  const sellers = { ...(prev.sellers || {}) };
  for (const k of keys) sellers[k] = (Number(sellers[k]) || 0) + micro;
  return { version: 1, unit: "micro-USD", ...doc, outside: { day, totalMicro: (Number(prev.totalMicro) || 0) + micro, sellers } };
}
const entryOk = (e) => e && typeof e === "object" && typeof e.id === "string" && e.id && Object.prototype.hasOwnProperty.call(OPS, e.op) && Number.isInteger(e.micro) && e.micro > 0 && Number.isFinite(e.ms) && (e.op !== "outside" || (Array.isArray(e.keys) && e.keys.every((k) => typeof k === "string")));

/** The journals beside `file`: [{ path, entries, own }]. A line that is not a
 *  whole entry (the end of a write a kill cut short) is skipped. Throws when a
 *  journal is there but is not a plain file this user owns. */
function readJournals(file) {
  const dir = dirname(file), prefix = journalPrefix(file);
  let names;
  try { names = readdirSync(dir); } catch (e) { if (e?.code === "ENOENT") return []; throw e; }
  const out = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const path = join(dir, name);
    let text;
    try { text = readOwnFile(path, { maxBytes: JOURNAL_MAX_BYTES }); } catch (e) { if (e?.code === "ENOENT") continue; throw e; }
    const entries = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try { const e = JSON.parse(line); if (entryOk(e)) entries.push(e); } catch { /* a cut line */ }
    }
    out.push({ path, entries, own: path === ownJournalOf(file) });
  }
  return out;
}
const foldedOf = (doc) => new Set(Array.isArray(doc?.folded) ? doc.folded.filter((x) => typeof x === "string") : []);
/** `doc` with every journal amount it has not folded in added (a read: the
 *  folded ids are left as they are). */
function withJournals(doc, journals) {
  const folded = foldedOf(doc);
  let d = doc;
  for (const j of journals) for (const e of j.entries) if (!folded.has(e.id)) d = OPS[e.op](d, e);
  return d;
}
/** `doc` with every journal amount folded in and the ids listed (only those
 *  whose journal is still there). */
function foldJournals(doc, journals) {
  const folded = foldedOf(doc);
  const present = new Set();
  let d = doc;
  for (const j of journals) for (const e of j.entries) {
    present.add(e.id);
    if (!folded.has(e.id)) { d = OPS[e.op](d, e); folded.add(e.id); }
  }
  const ids = [...folded].filter((id) => present.has(id));
  const { folded: _old, ...rest } = d;
  return ids.length ? { ...rest, folded: ids } : rest;
}

/** Book a confirmed amount ({ op, micro, ms[, keys] }): written to the file
 *  under its lock now when the lock is free (a staged write: the old file or
 *  the new one, whole, whatever kills the process); else appended to this
 *  process's journal, flushed to disk, before this returns, and folded in by
 *  the retry (or any writer's next write). When the journal cannot be written
 *  either (a full disk), the amount is kept in this process as any change is.
 *  Returns updateSpendFile's word. */
function bookConfirmed(file, { op, micro, ms, keys }) {
  const e = { id: randomBytes(12).toString("hex"), op, micro, ms, ...(op === "outside" ? { keys } : {}) };
  const r = updateSpendFile(file, (doc) => OPS[op](doc, e), { keep: false });
  if (r !== "busy") return r;
  try {
    appendOwnFile(ownJournalOf(file), JSON.stringify({ ...e, pid: process.pid, run: JOURNAL_RUN, ...(OWN_START() ? { start: OWN_START() } : {}) }) + "\n", { sync: true });
  } catch {
    return updateSpendFile(file, (doc) => OPS[op](doc, e), { waitMs: 0 });
  }
  // Nothing more to change: the retry's write folds the journal in.
  return updateSpendFile(file, (doc) => doc, { waitMs: 0 });
}
let ownStart;
const OWN_START = () => { if (ownStart === undefined) ownStart = lockStartOf(process.pid); return ownStart; };

/** Book `micro` to the outside totals of `file` under `keys` (./outside-caps.js). */
export function recordOutsideSpent(file, micro, keys, ms) {
  return bookConfirmed(file, { op: "outside", micro, ms, keys: [...keys] });
}

// ---- the mark that the file existed --------------------------------------------
/** The error code of a spend file that existed and is missing. */
export const SPEND_LEDGER_GONE = "EAGENT402_SPEND_LEDGER_GONE";
/** Where the mark that `file` existed is kept: beside the config folder (not
 *  in it, so a folder made again keeps it), named for the file's full path. */
export function spendMarkerOf(file) {
  const abs = resolve(file);
  return join(dirname(dirname(abs)), `.agent402-spend-${createHash("sha256").update(abs).digest("hex").slice(0, 16)}`);
}
/** After a write of `file`: its mark is made when it is not there. Best
 *  effort: a folder where the mark cannot be kept leaves the caps as they
 *  were (a missing file reads as nothing spent). Anything else already at
 *  the mark's name is left alone. */
function markLedger(file) {
  const marker = spendMarkerOf(file);
  try { lstatSync(marker); return; } catch (e) { if (e?.code !== "ENOENT") return; }
  try { writeFileStaged(marker, JSON.stringify({ ledger: resolve(file), note: "agent402-mcp keeps this mark while its spend ledger exists; delete it only to start the spend count again from zero" }) + "\n"); } catch { /* not kept */ }
}
function ledgerGone(file) {
  const marker = spendMarkerOf(file);
  try { readOwnFile(marker, { maxBytes: 4096 }); } catch { return null; }
  const e = new Error(`the spend ledger at ${file} is missing although one was kept there before, so the spending caps cannot be checked and no paid call is made; if it was removed on purpose, delete ${marker} to start counting from zero`);
  e.code = SPEND_LEDGER_GONE;
  return e;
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

/** The spend file's document as written: `{}` when it does not exist and
 *  never did. Throws when it is not a plain file this user owns or is not a
 *  JSON object, and (SPEND_LEDGER_GONE) when it is missing although it
 *  existed (its mark is there). */
function readSpendDoc(file) {
  // A folder other users can write to lets them remove this file, which
  // would read as nothing spent (./config-dir.js).
  assertPrivateConfigDir(dirname(file));
  let text;
  try { text = readOwnFile(file); } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    const gone = ledgerGone(file);
    if (gone) throw gone;
    return {};
  }
  const doc = JSON.parse(text);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${file} is not a JSON object`);
  return doc;
}

/** The spend file's document with every journal amount not yet folded in
 *  counted: `{}` when neither exists. Throws as readSpendDoc does, and when a
 *  journal cannot be read. */
export function readSpendFile(file) {
  // The journals first: an amount folded in and its journal removed between
  // the two reads is then read once (from the file), never missed.
  const journals = readJournals(file);
  return withJournals(readSpendDoc(file), journals);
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
    let doc, journals;
    try { journals = readJournals(file); doc = readSpendDoc(file); } catch {
      // Never written over; a journal's amounts stay in it (and the caps
      // refuse while the file cannot be read).
      q.changes.splice(0, taken.length);
      settle(file, q);
      return "unreadable";
    }
    for (const fn of taken) doc = fn(doc) || doc;
    doc = foldJournals(doc, journals);
    // A hold another server took over (this one was paused past every bound)
    // writes nothing: the changes wait for the lock again.
    if (!unlock.held()) { retryLater(file, q); return "pending"; }
    try { writeFileStaged(file, JSON.stringify(doc) + "\n"); } catch (e) {
      q.writeError = e;
      retryLater(file, q);
      return "pending";
    }
    markLedger(file);
    dropFoldedJournals(journals);
    q.changes.splice(0, taken.length);
    q.writeError = null;
    settle(file, q);
    return "written";
  } finally { unlock(); }
}

/** After a locked write folded them in: this process's own journal is
 *  removed, and another's once its process has stopped (its pid gone, or
 *  given to a later process). A journal still being written is never removed,
 *  so no amount appended after the read is lost. */
function dropFoldedJournals(journals) {
  for (const j of journals) {
    let gone = j.own;
    if (!gone) {
      const e = j.entries[0];
      if (!e) {
        // Nothing whole in it: removed once it is an hour old.
        try { gone = Date.now() - lstatSync(j.path).mtimeMs > 3_600_000; } catch { gone = false; }
      } else if (!pidAlive(e.pid)) gone = true;
      else if (typeof e.start === "string" && e.start) { const now = lockStartOf(e.pid); gone = typeof now === "string" && now !== "" && now !== e.start; }
    }
    if (gone) { try { unlinkSync(j.path); } catch { /* gone */ } }
  }
}
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};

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
  const caps = [DAY_CAP_ENV, DAY_CAP_ALIAS].map((name) => [capOf(env, name, warn), name]);
  const [dayCap, daySetting] = caps[1][0] < caps[0][0] ? caps[1] : caps[0];
  return new SpendLedger({ file: join(dir, "spend.json"), dayCap, daySetting, monthCap: capOf(env, MONTH_CAP_ENV, warn) });
}

// Payments sent with no booked outcome, kept on disk: a signed authorization
// that left this process may still be redeemed until it expires, so its amount
// is held against the caps until then, across a restart too.
//
// Rows live in the package's spend file (spend.json in the config folder, the
// file ./spend-ledger.js and ./outside-caps.js keep, mode 0600, replaced whole
// through a temporary file under the same lock), under `held`: one row per
// payment, { id, micro, until, pid }, `until` in unix ms. Two kinds:
//   - a payment whose outcome is unknown or unsettled (a hold): kept until its
//     authorization can no longer settle plus the clock slack;
//   - a payment sent and still waiting for its answer: kept while it is in
//     flight, removed once its outcome is booked (as spent, or as a hold).
// A hold whose expiry cannot be read (a credits request, a payload with no
// readable expiry) is kept at most HELD_UNKNOWN_MAX_MS: the signing guard
// refuses a payload valid for longer than that (./known-assets.js).
//
// On start, the unexpired rows a stopped server left (its pid is not alive, or
// is this process's own, reused) are taken over by this process and held in
// its memory again (its session budget). The caps servers share (the daily and
// monthly caps, and the outside caps for a row marked with its seller) count
// every other unexpired row in the file, by id, whoever keeps it: a server
// that is running, one that stopped after this one started, or one whose pid
// an unrelated process now has. Whether a pid is alive decides only what is
// taken over at start, never what is counted, so a row is counted until it
// expires or its outcome is booked, and once per process: its own rows (added
// or taken over here, held in its memory) are left out by id.
//
// A row taken over that is marked with an outside seller (a payment sent to
// it whose answer the stopped server never booked) is booked as spent to
// today's outside totals in the same locked write, and its mark is cleared:
// the outcome is unknown, so it counts against the outside caps the way an
// unconfirmed payment does when its own server books it (./pay-any.js), for
// every server, after its expiry too, and never twice.
//
// No unexpired row is ever dropped to keep the file small: a row leaves the
// file only when it expires or its outcome is booked. Instead, once the file
// holds ROWS_MAX unexpired rows (full()), the package refuses every new
// payment before anything is signed or sent (./index.js signAllowance), until
// rows expire; a payment already sent is always written.
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { ensureConfigDir } from "./config-dir.js";
import { readSpendFile, withPendingChanges, updateSpendFile, SPEND_LEDGER_GONE } from "./spend-ledger.js";
import { bookOutsideSpent } from "./outside-caps.js";
import { MAX_VALIDITY_SECONDS } from "./known-assets.js";

export const HELD_SLACK_MS = 10 * 60 * 1000;
export const HELD_UNKNOWN_MAX_MS = MAX_VALIDITY_SECONDS * 1000 + HELD_SLACK_MS;
const MICRO = 1_000_000;
export const ROWS_MAX = 2_000;
const LOCK_ADOPT_WAIT_MS = 2_000;

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};

const rowOk = (r) => r && typeof r === "object" && typeof r.id === "string" && Number.isInteger(r.micro) && r.micro > 0 && Number.isFinite(r.until) && Number.isInteger(r.pid);
const KEYS_MAX = 4;
const keysOf = (v) => (Array.isArray(v) ? v.filter((k) => typeof k === "string" && k && k.length <= 200).slice(0, KEYS_MAX) : []);

/** The held-payment rows in `file` (the spend file). */
export function createHeldPayments({ file, now = () => Date.now(), pid = process.pid, alive = pidAlive, warn = () => {} }) {
  let warned = false;
  // This process's own rows (added here, or taken over at start): id -> until.
  // They are held in its memory, so its reads of the file leave them out.
  const own = new Map();
  const pruneOwn = (t) => { for (const [id, u] of own) if (u <= t) own.delete(id); };
  // A read counts this process's changes still waiting for the lock.
  const read = () => {
    try { return { doc: withPendingChanges(file, readSpendFile(file)), ok: true }; } catch (e) { return { doc: null, ok: false, error: e }; }
  };
  const rowsOf = (doc) => (Array.isArray(doc?.held) ? doc.held.filter(rowOk) : []);
  // One read-modify-write under the spend file's lock (./spend-ledger.js
  // updateSpendFile): a change that waits for the lock is counted by this
  // process's reads at once and written when the lock is free; an unreadable
  // file is never written over.
  // Expired rows are dropped; an unexpired row only by `fn` (its outcome is
  // booked). `fn` returns the rows, or { rows, doc } to change the rest of the
  // document in the same write (doc -> doc).
  function update(fn, opts) {
    try {
      ensureConfigDir(dirname(file));
      const r = updateSpendFile(file, (doc) => {
        const t = now();
        const kept = rowsOf(doc).filter((row) => row.until > t);
        const out = fn(kept);
        const rows = Array.isArray(out) ? out : out.rows;
        const base = Array.isArray(out) || typeof out.doc !== "function" ? doc : out.doc(doc);
        return { version: 1, unit: "micro-USD", ...base, held: rows };
      }, opts);
      if (r === "unreadable") throw new Error(`${file} cannot be read`);
      // The instruction comes before the path: the warning below keeps the
      // first 160 characters, and a long path would cut it.
      if (r === "busy") throw new Error(`locked by another server; if no other copy is running, delete ${file}.lock`);
      return true;
    } catch (e) {
      if (!warned) { warned = true; warn(`held payments could not be written to ${file} (${String(e?.message || e).slice(0, 160)}); they are held in this process only`); }
      return false;
    }
  }
  const untilOf = (untilMs) => {
    const t = now();
    return Number.isFinite(untilMs) ? Math.min(untilMs, t + HELD_UNKNOWN_MAX_MS) : t + HELD_UNKNOWN_MAX_MS;
  };
  return {
    file,
    /** Keep a row for `usd` until `untilMs` (Infinity or null: the longest a
     *  signed payment can stay valid). `outside`: the seller's keys
     *  (./outside-caps.js sellerKeys) for a payment to an outside seller still
     *  waiting for its answer, so the outside caps of every other server count
     *  it until its outcome is booked there. Returns its id. */
    add(usd, untilMs, { outside = null } = {}) {
      const id = randomBytes(9).toString("hex");
      const micro = Math.round(Number(usd) * MICRO);
      if (!(micro > 0)) return id;
      const until = untilOf(untilMs);
      const keys = keysOf(outside);
      own.set(id, until);
      update((rows) => [...rows, { id, micro, until, pid, ...(keys.length ? { outside: keys } : {}) }]);
      return id;
    },
    /** Whether the row `id` is still held, as far as can be told. */
    has(id) { const { doc, ok } = read(); return !ok || rowsOf(doc).some((r) => r.id === id); },
    /** Remove a row (its outcome is booked elsewhere). */
    remove(id) { if (typeof id === "string" && id) { update((rows) => rows.filter((r) => r.id !== id)); own.delete(id); } },
    /** At start: the unexpired rows a stopped server left, taken over by this
     *  process in the same step; a row marked with an outside seller is booked
     *  to today's outside totals in that write and its mark cleared.
     *  [{ id, usd, until, outsideBooked }] */
    adopt() {
      let taken = [];
      const t = now();
      // Written now or not at all: a row taken over is held in this process's
      // memory only once the file names this process as its keeper; rows it
      // cannot take now (another server holds the lock) wait for the next start,
      // and are counted as another server's meanwhile, outside caps included.
      const ok = update((rows) => {
        taken = [];
        const outside = [];
        const next = rows.map((r) => {
          if (r.until <= t || (r.pid !== pid && alive(r.pid))) return r;
          const keys = keysOf(r.outside);
          taken.push({ id: r.id, usd: r.micro / MICRO, until: r.until, outsideBooked: keys.length > 0 });
          if (!keys.length) return { ...r, pid };
          outside.push({ micro: r.micro, keys });
          const { outside: _booked, ...rest } = r;
          return { ...rest, pid };
        });
        return { rows: next, doc: (doc) => outside.reduce((d, o) => bookOutsideSpent(d, o.micro, o.keys, t), doc) };
      }, { keep: false, waitMs: LOCK_ADOPT_WAIT_MS });
      if (!ok) return [];
      for (const h of taken) own.set(h.id, h.until);
      return taken;
    },
    /** True when the file holds ROWS_MAX unexpired rows or more (or cannot be
     *  read): no new payment may be sent until rows expire, since a row past
     *  the bound is never dropped. */
    full() {
      const { doc, ok } = read();
      if (!ok) return true;
      const t = now();
      let n = 0;
      for (const r of rowsOf(doc)) if (r.until > t && ++n >= ROWS_MAX) return true;
      return false;
    },
    /** Why the file cannot be read when that is because the spend ledger
     *  went missing after it existed (./spend-ledger.js SPEND_LEDGER_GONE),
     *  else null. */
    goneProblem() {
      const { error } = read();
      return error?.code === SPEND_LEDGER_GONE ? error.message : null;
    },
    /** What every unexpired row this process does not hold in its memory
     *  holds now, in USD: another server's, running or stopped. */
    othersUsd() {
      const { doc, ok } = read();
      if (!ok) return 0;
      const t = now();
      pruneOwn(t);
      let micro = 0;
      for (const r of rowsOf(doc)) if (r.until > t && !own.has(r.id)) micro += r.micro;
      return micro / MICRO;
    },
    /** The same rows marked with an outside seller: [{ usd, keys }], for the
     *  outside caps (./outside-caps.js externalHolds). */
    othersOutside() {
      const { doc, ok } = read();
      if (!ok) return [];
      const t = now();
      const out = [];
      for (const r of rowsOf(doc)) {
        const keys = keysOf(r.outside);
        if (r.until > t && !own.has(r.id) && keys.length) out.push({ usd: r.micro / MICRO, keys });
      }
      return out;
    },
  };
}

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
// its memory again; rows another live server keeps are counted by the caps
// both servers share (the daily and monthly caps), never taken.
import { readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { ensureConfigDir } from "./config-dir.js";
import { lockFile } from "./spend-ledger.js";
import { MAX_VALIDITY_SECONDS } from "./known-assets.js";

export const HELD_SLACK_MS = 10 * 60 * 1000;
export const HELD_UNKNOWN_MAX_MS = MAX_VALIDITY_SECONDS * 1000 + HELD_SLACK_MS;
const MICRO = 1_000_000;
const ROWS_MAX = 2_000;

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};

const rowOk = (r) => r && typeof r === "object" && typeof r.id === "string" && Number.isInteger(r.micro) && r.micro > 0 && Number.isFinite(r.until) && Number.isInteger(r.pid);

/** The held-payment rows in `file` (the spend file). */
export function createHeldPayments({ file, now = () => Date.now(), pid = process.pid, alive = pidAlive, warn = () => {} }) {
  let warned = false;
  const read = () => {
    let doc;
    try { doc = JSON.parse(readFileSync(file, "utf8")); } catch (e) { if (e?.code === "ENOENT") return { doc: {}, ok: true }; return { doc: null, ok: false }; }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { doc: null, ok: false };
    return { doc, ok: true };
  };
  const rowsOf = (doc) => (Array.isArray(doc?.held) ? doc.held.filter(rowOk) : []);
  // One locked read-modify-write; an unreadable file is never written over.
  function update(fn) {
    try {
      ensureConfigDir(dirname(file));
      const unlock = lockFile(file);
      try {
        const { doc, ok } = read();
        if (!ok) throw new Error(`${file} cannot be read`);
        const t = now();
        const kept = rowsOf(doc).filter((r) => r.until > t);
        const next = fn(kept).slice(-ROWS_MAX);
        const out = { version: 1, unit: "micro-USD", ...doc, held: next };
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(out) + "\n", { mode: 0o600 });
        if (process.platform !== "win32") { try { chmodSync(tmp, 0o600); } catch { /* umask applied */ } }
        renameSync(tmp, file);
      } finally { unlock(); }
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
     *  signed payment can stay valid). Returns its id. */
    add(usd, untilMs) {
      const id = randomBytes(9).toString("hex");
      const micro = Math.round(Number(usd) * MICRO);
      if (!(micro > 0)) return id;
      update((rows) => [...rows, { id, micro, until: untilOf(untilMs), pid }]);
      return id;
    },
    /** Remove a row (its outcome is booked elsewhere). */
    remove(id) { if (typeof id === "string" && id) update((rows) => rows.filter((r) => r.id !== id)); },
    /** At start: the unexpired rows a stopped server left, taken over by this
     *  process in the same step. [{ usd, until }] */
    adopt() {
      const taken = [];
      const t = now();
      update((rows) => rows.map((r) => {
        if (r.until <= t || (r.pid !== pid && alive(r.pid))) return r;
        taken.push({ usd: r.micro / MICRO, until: r.until });
        return { ...r, pid };
      }));
      return taken;
    },
    /** What other live servers on this computer hold now, in USD. */
    othersUsd() {
      const { doc, ok } = read();
      if (!ok) return 0;
      const t = now();
      let micro = 0;
      for (const r of rowsOf(doc)) if (r.until > t && r.pid !== pid && alive(r.pid)) micro += r.micro;
      return micro / MICRO;
    },
  };
}

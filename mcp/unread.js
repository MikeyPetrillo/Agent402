// Paid calls whose answer has not been read yet, kept on disk: what was sent
// to pay for each, so the same call made again, by this server or by the next
// one started after it stopped, sends the same payment and never a second.
//
// One file in the config folder, unread.json, mode 0600, replaced whole under
// a lock (./staged-write.js): { version, unread: [row] }, one row per paid
// call, written as the payment leaves and removed once its answer has been
// read to the end, or once its outcome is known. A row is
//   { id, call, pid, lost, spent, until, usd, held, payload, idem }
//   call     which call it paid for, as a keyed hash: neither the tool, its
//            input, the address nor the key can be read from it, and a server
//            with another wallet, credits key or AGENT402_URL never matches it
//   payload  the signed payment as it was sent (a wallet). It pays the one
//            seller it names, the amount it names, once
//   idem     the Idempotency-Key the call was sent with, without which the
//            service does not give its answer (a credits key itself is never
//            written here)
//   lost     its answer did not arrive, and its caller was told to repeat it
//   spent    its amount is counted already: another copy of the call was
//            answered, and one that was not may still ask for the answer
//   held     the row in spend.json that holds its amount
// A row is good for ten minutes, the time the service keeps an answer, and is
// dropped by the first write after that, or by a timer in any server running.
//
// A repeat may reach another server: a host starts the new one before the old
// one is gone, or runs two. So a row is looked up in the file each time, and
// one is anybody's to repeat (with the same wallet or key) once it is `lost` or
// its server is gone. Nobody takes it over: two servers that find it at once
// send the same payment, which is charged once.
import { dirname } from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import { ensureConfigDir } from "./config-dir.js";
import { readOwnFile, writeFileStaged, lockBeside } from "./staged-write.js";

export const UNREAD_MS = 10 * 60 * 1000;
export const UNREAD_ROWS_MAX = 200;
const FILE_MAX_BYTES = 8 * 1024 * 1024;
const LOCK_WAIT_MS = 1_000;
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};
const rowOk = (r) => r && typeof r === "object" && typeof r.id === "string" && typeof r.call === "string" && Number.isFinite(r.until) && Number.isInteger(r.pid) && Number(r.usd) >= 0
  && ((r.payload && typeof r.payload === "object") || (typeof r.idem === "string" && r.idem.length > 0));

/** `secret`: what this server pays with, and `base` where; both only ever
 *  enter the hash that names a call. `ended(row)`: a row kept in memory here
 *  was ended elsewhere, so nothing is sent for it again. */
export function createUnread({ file, secret, base, now = () => Date.now(), pid = process.pid, alive = pidAlive, warn = () => {}, ended = () => {} }) {
  let warned = false;
  // The calls whose answer was lost, newest last: call -> row.
  const lost = new Map();
  // The rows known to be in the file, so one that is gone was ended elsewhere.
  const filed = new WeakSet();
  const callOf = (key) => createHmac("sha256", String(secret || "")).update(`${base}\n${key}`).digest("hex");
  const dead = (r) => r.pid === pid || !alive(r.pid);
  let timer = null;
  const tidyAfter = (rows) => {
    clearTimeout(timer);
    timer = null;
    if (!rows.length) return;
    timer = setTimeout(() => { timer = null; update((kept) => kept); }, Math.max(1_000, rows.reduce((t, r) => Math.min(t, r.until), Infinity) - now() + 1_000));
    timer.unref?.();
  };
  // The file's rows, or null when there is no file or it is not one of ours.
  const readRows = () => {
    let text;
    try { text = readOwnFile(file, { maxBytes: FILE_MAX_BYTES }); } catch (e) { if (e?.code === "ENOENT") return null; throw e; }
    let doc = null;
    try { doc = JSON.parse(text); } catch { doc = null; }
    return Array.isArray(doc?.unread) ? doc.unread.filter(rowOk) : null;
  };
  const read = () => readRows() || [];
  // `row` was in the file and its outcome was booked since, by the call that
  // sent it or by another server. Not so when the file was removed, or is full
  // (its oldest rows make room): the row is then still owed its answer.
  const endedElsewhere = (row, rows) => filed.has(row) && rows !== null && rows.length < UNREAD_ROWS_MAX && !rows.some((r) => r.id === row.id);
  function update(fn) {
    let release = null;
    try {
      ensureConfigDir(dirname(file));
      release = lockBeside(file, { waitMs: LOCK_WAIT_MS });
      if (!release) throw new Error(`locked by another server; if no other copy is running, delete ${file}.lock`);
      const t = now();
      const was = readRows();
      const rows = fn((was || []).filter((r) => r.until > t), was).slice(-UNREAD_ROWS_MAX);
      if (!release.held()) throw new Error("its lock was taken over");
      writeFileStaged(file, `${JSON.stringify({ version: 1, unread: rows })}\n`, { mode: 0o600 });
      tidyAfter(rows);
      return true;
    } catch (e) {
      if (!warned) { warned = true; warn(`paid calls with no answer yet could not be written to ${file} (${String(e?.message || e).slice(0, 160)}); they are kept in this process only, so repeat such a call before restarting`); }
      return false;
    } finally { release?.(); }
  }
  return {
    file,
    /** A payment is leaving for the call `key`. Returns its row. */
    sent(key, { payload = null, idem = null, usd = 0, held = null }) {
      const row = { id: randomBytes(9).toString("hex"), call: callOf(key), pid, until: now() + UNREAD_MS, usd, held, ...(payload ? { payload } : {}), ...(idem ? { idem } : {}) };
      if (update((rows) => [...rows, row])) filed.add(row);
      return row;
    },
    /** Its answer did not arrive: the same call made again finds the row. The
     *  ten minutes stay the ones that began as the payment left: the service may
     *  have answered at once, long before the wait here ended. */
    lost(row, { held = row.held } = {}) {
      row.held = held;
      row.lost = true;
      row.pid = pid;
      lost.delete(row.call);
      lost.set(row.call, row);
      while (lost.size > UNREAD_ROWS_MAX) lost.delete(lost.keys().next().value);
      // Its answer may have been read by another copy meanwhile: this caller is
      // still told to repeat it, and the amount is not counted a second time.
      if (update((rows, was) => {
        if (endedElsewhere(row, was) || rows.some((r) => r.id === row.id && r.spent)) row.spent = true;
        return [...rows.filter((r) => r.id !== row.id), row];
      })) filed.add(row);
      return row;
    },
    /** The row a repeat of the call `key` sends again, or null. */
    find(key) {
      const call = callOf(key);
      let row = lost.get(call);
      if (row) {
        // Ended since: the next same call is a new one, not the old answer.
        let gone = false;
        try { gone = endedElsewhere(row, readRows()); } catch { gone = false; }
        if (gone) { lost.delete(call); if (row.until > now()) ended(row); row = null; }
      }
      if (!row) {
        try { row = read().filter((r) => r.call === call && r.until > now() && (r.lost === true || dead(r))).at(-1); } catch { row = null; }
        if (row) { lost.set(call, row); filed.add(row); }
      }
      if (!row) return null;
      if (row.until > now()) return row;
      this.done(row);
      return null;
    },
    /** Its answer was read, or its outcome is known. False when it was done
     *  before, here or by another server (one payment is counted as spent once). */
    done(row) {
      if (!row || row.closed) return false;
      Object.defineProperty(row, "closed", { value: true });
      if (lost.get(row.call) === row) lost.delete(row.call);
      let kept = null, gone = false;
      const ok = update((rows, was) => {
        kept = rows.find((r) => r.id === row.id) || null;
        gone = endedElsewhere(row, was);
        // A repeat of this call lost its answer while this copy ran, and its
        // caller was told to repeat it: kept for that, its amount counted here.
        if (kept?.lost && !row.lost) return rows.map((r) => (r.id === row.id ? { ...r, spent: true } : r));
        return rows.filter((r) => r.id !== row.id);
      });
      if (row.spent || kept?.spent) return false;
      return !ok || !gone;
    },
    /** Its answer was read here and its amount is counted, but the caller never
     *  got it: kept for a repeat. Not when another copy delivered it meanwhile. */
    undelivered(row) {
      if (!row || row.closed) return false;
      let mine = false;
      const ok = update((rows, was) => {
        if (endedElsewhere(row, was)) return rows;
        mine = !row.spent && !rows.some((r) => r.id === row.id && r.spent);
        Object.assign(row, { lost: true, spent: true });
        return [...rows.filter((r) => r.id !== row.id), row];
      });
      if (!ok) { mine = !row.spent; Object.assign(row, { lost: true, spent: true }); }
      if (row.spent) { lost.delete(row.call); lost.set(row.call, row); if (ok) filed.add(row); }
      return mine;
    },
    /** At start: rows past their ten minutes leave the file, now or when due. */
    sweep() {
      let rows = [];
      try { rows = read(); } catch { return; }
      const t = now();
      if (rows.some((r) => r.until <= t)) update((kept) => kept); else tidyAfter(rows);
    },
  };
}

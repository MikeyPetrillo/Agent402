// Counts that survive a restart, in one file (the `statsFile` option,
// TOLLBOOTH_STATS_FILE), for a Node site that does not want to write a sink.
//
//   createTollbooth({ statsFile: "/var/lib/tollbooth/stats.json" })
//
// The file holds what the stats show and nothing else: the counters, the
// per-agent counts, and the bounded record of payments (payments.js: time,
// agent, path, amount, paying wallet, transaction and outcome of each).
// Nothing is kept of a request that made no payment. It is read once at start,
// so the counts go on from where the last process stopped, and written when
// they changed: at most once every few seconds, when gate.flush() is called,
// and when the process exits.
//
// Payments do not wait for that. One is written down before it is sent for
// settlement, and again when it ends (commit()), so a process that is killed
// at any moment leaves a file that knows which payments may have been taken.
// Payments that end together share one write. Each write goes to
// a new file beside it (mode 0600) that is then renamed over the old one, so
// a reader never sees half a file and a crash mid-write keeps the last good
// one. Its size is bounded by the tally's own bounds (600 listed names, 200
// unmatched rows), and by
// the payment record's (500 rows unless set otherwise).
//
// One gate per file: two that write one file would each overwrite what the
// other knows of its payments. So a gate holds the file with a lock beside it
// (stats.json.lock: its process, its host, and a time it renews every second).
// A gate that finds the file held serves the site as usual with its counts in
// memory, says so loudly, and looks again every second. When the other one has
// stopped it takes the file over and adds its own counts to it. A lock left by
// a process that was killed is taken at once when that process is gone from
// this host, and else once nobody has renewed it for a few seconds. Within one
// process the newest gate has the file. Across processes use a statsSink.
//
// Stats never break a request. A file that cannot be read is never written
// over, because it may hold the record of payments: it is moved aside under a
// dated name (stats.json.unread-20260102T030405Z), or left alone and the counts
// kept in memory only. A file that cannot be written is one warning.
import { closeSync, constants, existsSync, fstatSync, fsyncSync, futimesSync, linkSync, lstatSync, openSync, readFileSync, readlinkSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";

export const STATS_FILE_VERSION = 1;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const DEFAULT_INTERVAL_MS = 5000;
const LOCK_BEAT_MS = 1000;
const LOCK_STALE_MS = 6000;
// Where a process id means the same thing: this host, and in a container its
// own list of processes.
const PLACE = (() => { let ns = ""; try { ns = readlinkSync("/proc/self/ns/pid"); } catch { /* not Linux */ } return `${hostname()} ${ns}`.trim(); })();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== "ESRCH"; } };
// The gates of this process, by the file each one holds, and every lock they made.
const HERE = (globalThis[Symbol.for("agent402-tollbooth.stats-files")] ||= new Map());
const LOCKS_MADE = (globalThis[Symbol.for("agent402-tollbooth.stats-locks")] ||= new Set());

/** Open a lock, and only a plain file: a link there would lead to some other
 *  file, and a pipe would never answer. `use` gets the descriptor and its stat. */
function withLock(lock, flags, use) {
  const odd = () => { throw Object.assign(new Error("not a plain file"), { code: "ENOTPLAIN" }); };
  if (!lstatSync(lock).isFile()) odd();
  let fd;
  try { fd = openSync(lock, flags | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)); } catch (e) { if (e?.code === "ELOOP" || e?.code === "ENXIO") odd(); throw e; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) odd();
    return use(fd, st);
  } finally { closeSync(fd); }
}
const readLock = (lock) => withLock(lock, constants.O_RDONLY, (fd, st) => ({ raw: st.size > 65536 ? "" : readFileSync(fd, "utf8"), mtime: st.mtimeMs }));

/**
 * @param {string} path the file
 * @param {object} [opts]
 * @param {number} [opts.intervalMs=5000] the least time between two writes
 */
export function createStatsFile(path, { intervalMs = DEFAULT_INTERVAL_MS, beatMs = LOCK_BEAT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const file = String(path);
  const abs = resolve(file), lock = `${file}.lock`;
  let read = null;      // () => { counters, agents, payments, days, used }
  let dirty = false;
  let timer = null;
  let warned = false;
  let exitHooked = false;
  let failing = "";       // why the last write failed, for the dashboard
  let trouble = "";       // what the dashboard says of the file (problem())
  let since = Date.now(); // this file holds every payment since then
  let committing = null;
  let lastEnd = 0, lastTook = 0;
  let memoryOnly = false; // the file holds something this gate could not read and could not move
  let mine = "";          // the lock's text, while this gate holds the file
  let blocked = false;    // another gate holds it
  let beside = false;     // another gate was started on it while this one held it
  let adopt = null;       // what to do with the file's contents when it is taken over
  let ticking = null, seen = { raw: "", mtime: 0, at: 0 };
  const why = (e) => String(e?.code || e?.message || e).slice(0, 120);
  const say = (text) => console.warn(`[agent402-tollbooth] the stats file ${file} ${text}`);

  /** Take the lock: true when this gate has the file, or no lock can be made
   *  there (the file cannot be written then either). */
  function take() {
    const text = JSON.stringify({ pid: process.pid, host: PLACE, id: randomBytes(9).toString("hex"), at: new Date().toISOString() });
    for (let tries = 0; tries < 3; tries++) {
      try {
        const fd = openSync(lock, "wx", 0o600);
        try { writeSync(fd, text); } finally { closeSync(fd); }
        mine = text;
        LOCKS_MADE.add(text);
        return true;
      } catch (e) {
        if (e?.code !== "EEXIST") return true;
      }
      const cleared = clearStale();
      if (cleared === null) return true; // nothing can be written there: the file neither
      if (!cleared) return false;
    }
    return false;
  }
  /** The lock that is there, when nobody holds it any more, is taken away. */
  function clearStale() {
    let raw, mtime;
    odd = false;
    try { ({ raw, mtime } = readLock(lock)); } catch (e) { odd = e?.code === "ENOTPLAIN"; return e?.code === "ENOENT"; }
    let who = null;
    try { who = JSON.parse(raw.split("\n")[0]); } catch { /* half written, or not ours */ }
    const now = Date.now();
    if (raw !== seen.raw || mtime !== seen.mtime) seen = { raw, mtime, at: now };
    const gone = LOCKS_MADE.has(raw.split("\n")[0]) || who && who.host === PLACE && Number.isInteger(who.pid) && who.pid !== process.pid && !alive(who.pid);
    if (!gone && now - seen.at < staleMs) { holder = who; return false; }
    const aside = `${lock}.${randomBytes(6).toString("hex")}`;
    try {
      renameSync(lock, aside);
      // Another gate did the same a moment ago: this is its new lock.
      if (readFileSync(aside, "utf8") !== raw) { try { linkSync(aside, lock); } catch { /* there is one again */ } }
      unlinkSync(aside);
    } catch (e) { if (e?.code !== "ENOENT") return null; /* else it was taken away meanwhile */ }
    return true;
  }
  let holder = null;
  let odd = false; // what is at the lock's name is no lock: a link, a pipe, a folder
  const theirs = () => (holder?.pid ? ` (process ${Number(holder.pid)} on ${String(holder.host || "").split(" ")[0].replace(/[^\w.-]/g, "").slice(0, 60)})` : "");
  /** Tell the gate that holds the file that this one was started on it. */
  function knock() {
    try {
      withLock(lock, constants.O_WRONLY | constants.O_APPEND, (fd) => writeSync(fd, `\n${process.pid}`));
      seen = { ...readLock(lock), at: seen.at };
    } catch { /* it has just stopped */ }
  }
  /** Whether the lock is still this gate's; without one, whether it can have it. */
  function holds() {
    if (!mine) return take() || lose();
    let raw = null;
    try { ({ raw } = readLock(lock)); } catch (e) { if (e?.code === "ENOTPLAIN") return lose(); if (e?.code !== "ENOENT") return true; }
    if (raw === null) { mine = ""; return take() || lose(); }
    if (!raw.startsWith(mine)) return lose();
    if (raw.length > mine.length && !beside) {
      beside = true;
      trouble = `Another gate was started on the stats file ${file} while this one is using it. That one keeps its counts and its payments in memory only. Give each gate a file of its own.`;
      say("is this gate's, and another gate was started on it. Give each gate a stats file of its own (TOLLBOOTH_STATS_FILE).");
    }
    if (beside) since = Date.now(); // the other one may have taken payments
    return true;
  }
  /** Another gate has the file now. What this one counted is partly in it, so it does not go back. */
  function lose() {
    mine = ""; memoryOnly = true;
    trouble = `The stats file ${file} was taken over by another gate. The counts and the record of payments below are in memory only from now on, and are lost at a restart. Give each gate a file of its own, then restart this one.`;
    say("was taken over by another gate. This one serves the site as before, with its counts and its record of payments in memory only. Give each gate a stats file of its own (TOLLBOOTH_STATS_FILE), then restart this one.");
    return false;
  }
  function tick() {
    if (memoryOnly) return stopTicking();
    if (blocked) {
      if (!take()) return undefined;
      blocked = false; trouble = "";
      const theirsNow = readFile();
      since = Date.now();
      if (memoryOnly) return undefined;
      say("is free again: this gate has it now, and has added its own counts to it.");
      if (theirsNow && adopt) { try { adopt(theirsNow); } catch { /* the counts never break the gate */ } }
      dirty = true;
      return void save();
    }
    if (!mine || !holds()) return undefined;
    try { const now = new Date(); withLock(lock, constants.O_RDONLY, (fd) => futimesSync(fd, now, now)); } catch { /* the next one */ }
    return undefined;
  }
  function stopTicking() { clearInterval(ticking); ticking = null; }
  function release() {
    if (!mine) return;
    try { if (readLock(lock).raw.startsWith(mine)) unlinkSync(lock); } catch { /* it is gone */ }
    mine = "";
  }
  /** A newer gate of this process has the file from here on. */
  function handOver() {
    save();
    release();
    stopTicking();
    if (memoryOnly) return;
    blocked = false; memoryOnly = true;
    trouble = `The stats file ${file} is written by a newer gate in this same program. What this one counts from now on is in memory only. Give each gate a file of its own.`;
  }

  /** Written a last time and let go, so another gate can have it. */
  function close() {
    save();
    release();
    stopTicking();
    if (HERE.get(abs)?.handOver === handOver) HERE.delete(abs);
    if (memoryOnly) return;
    blocked = false; memoryOnly = true;
    trouble = `This gate was closed, so nothing more is written to the stats file ${file}.`;
  }

  // A file that is there and cannot be read may hold the owner's record of
  // payments. It is never written over: it is moved aside under a dated name,
  // and where even that fails the gate leaves it and writes no file at all.
  function setAside(what, e) {
    try {
      if (!lstatSync(file).isFile()) throw Object.assign(new Error("not a file"), { code: "it is not a file" });
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "");
      let aside = `${file}.unread-${stamp}Z`;
      for (let n = 2; existsSync(aside); n++) aside = `${file}.unread-${stamp}Z-${n}`;
      renameSync(file, aside);
      trouble = `The stats file ${file} ${what} (${why(e)}). It was moved to ${aside}, with everything in it, and a new one was started: the counts and the record of payments begin again from ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.`;
      say(`${what} (${why(e)}). It was moved to ${aside}, with everything in it, and a new file is started: the counts begin again.`);
    } catch (e2) {
      memoryOnly = true;
      trouble = `The stats file ${file} ${what} (${why(e)}). Nothing is written to it: the counts and the record of payments below are in memory only and are lost at a restart, and so is what is known of a payment that waits for an answer. Fix the file or its permissions, then restart the gate.`;
      say(`${what} (${why(e)}) and could not be moved aside (${why(e2)}). It is left as it is and nothing is written to it: the counts and the record of payments are in memory only, and are lost at a restart. Fix the file or its permissions, then restart the gate.`);
    }
    return null;
  }

  /** The saved state, or null (no file yet, one that cannot be read, or one another gate holds). */
  function load() {
    HERE.get(abs)?.handOver();
    HERE.set(abs, { handOver });
    ticking = setInterval(tick, beatMs);
    ticking.unref?.();
    if (take()) return readFile();
    blocked = true;
    if (odd) {
      trouble = `${lock} is not a file this gate made (it is a link, a pipe or a folder), so the stats file ${file} is not used. The counts and the record of payments below are in memory only until it is removed.`;
      say(`IS NOT USED: ${lock} is a link, a pipe or a folder, not a lock this gate made. It is left alone, and this gate serves the site as usual with its counts and its record of payments in memory only. Remove it, and the file is used again.`);
      return null;
    }
    knock();
    trouble = `The stats file ${file} is in use by another gate${theirs()}. This one serves the site as usual, and the counts and the record of payments below are in memory only until the other gate stops. Give each gate a file of its own.`;
    say(`IS IN USE BY ANOTHER GATE${theirs()}. This gate serves the site as usual, but its counts and its record of payments are in memory only until the other one stops: a payment one of them took is not known to the other. Give each gate a stats file of its own (TOLLBOOTH_STATS_FILE).`);
    return null;
  }
  function readFile() {
    let text;
    try {
      const st = statSync(file);
      if (!st.isFile()) return setAside("could not be read", "it is not a file");
      if (st.size > MAX_FILE_BYTES) return setAside("is larger than a stats file can be, so it was not read", "too large");
      text = readFileSync(file, "utf8");
    } catch (e) {
      return e?.code === "ENOENT" ? null : setAside("could not be read", e);
    }
    if (!text.trim()) return null; // an empty file holds nothing to keep
    try {
      const obj = JSON.parse(text);
      if (!obj || typeof obj !== "object" || obj.v !== STATS_FILE_VERSION || (obj.payments !== undefined && obj.payments !== null && !Array.isArray(obj.payments))) return setAside("is not a stats file this version reads", "unknown contents");
      const part = (v) => (v && typeof v === "object" ? v : null);
      // Written by a version that kept no such date: from now on.
      if (Number(obj.since) > 0 && Number(obj.since) < since) since = Number(obj.since);
      return { open: Array.isArray(obj.open) ? obj.open : null, counters: part(obj.counters) || {}, agents: part(obj.agents), payments: Array.isArray(obj.payments) ? obj.payments : null, days: part(obj.days), used: Array.isArray(obj.used) ? obj.used : null };
    } catch (e) {
      return setAside("is damaged and could not be read", e?.name === "SyntaxError" ? "not JSON" : e);
    }
  }

  /** Write the current state now (synchronous, atomic). True when written. */
  function save() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!read || !dirty || memoryOnly || blocked || !holds()) return false;
    let state;
    try { state = read(); } catch { return false; }
    const body = JSON.stringify({ v: STATS_FILE_VERSION, savedAt: new Date().toISOString(), since, ...state });
    const began = Date.now();
    const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(12).toString("hex")}.tmp`);
    let fd = null;
    try {
      fd = openSync(tmp, "wx", 0o600);
      const buf = Buffer.from(body, "utf8");
      let off = 0;
      while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
      try { fsyncSync(fd); } catch { /* a filesystem without fsync still gets the rename */ }
      closeSync(fd);
      fd = null;
      renameSync(tmp, file);
      dirty = false;
      failing = "";
      if (warned) { warned = false; say("is written again."); }
      return true;
    } catch (e) {
      if (fd !== null) { try { closeSync(fd); } catch { /* already closed */ } }
      try { unlinkSync(tmp); } catch { /* nothing to remove */ }
      failing = why(e);
      if (!warned) { warned = true; say(`could not be written (${why(e)}). The gate runs as before. What it counts from now on is in memory only until the file can be written; the last copy saved is left as it is.`); }
      return false;
    } finally { lastEnd = Date.now(); lastTook = lastEnd - began; }
  }

  /** Write a payment's state down now, before anything is done that depends
   *  on it. Resolves when it is written (or could not be: the gate goes on).
   *  What is asked for in the same moment is one write, and under load the
   *  writes take at most a fifth of the time. */
  function commit() {
    dirty = true;
    if (!read || memoryOnly || blocked) return Promise.resolve(false);
    committing ||= new Promise((resolve) => {
      const wait = Math.min(250, lastTook * 4 - (Date.now() - lastEnd));
      const go = () => { committing = null; resolve(save()); };
      if (wait > 0) setTimeout(go, wait); else setImmediate(go);
    });
    return committing;
  }

  /** What the owner should know of the file, or "". */
  const problem = () => (failing ? `The stats file ${file} cannot be written (${failing}). The counts and the record of payments are in memory only until it can be, and are lost at a restart.` : trouble);

  /** Say the counts changed: a write follows within `intervalMs`. */
  function touch() {
    dirty = true;
    if (timer || !read || memoryOnly || blocked) return;
    timer = setTimeout(() => { timer = null; save(); }, intervalMs);
    timer.unref?.();
  }

  /** Give the store its reader; from then on it saves on a timer and at exit. */
  function bind(reader, takenOver) {
    read = reader;
    adopt = takenOver || null;
    if (!exitHooked) {
      exitHooked = true;
      // "exit" handlers run synchronously, and save() is synchronous.
      process.once("exit", () => { try { save(); release(); } catch { /* the process is leaving */ } });
    }
  }

  return { load, save, close, touch, commit, bind, problem, get since() { return since; },
    /** Whether another gate may have taken payments this one does not know of. */
    get shared() { return blocked || beside || memoryOnly; }, path: file };
}

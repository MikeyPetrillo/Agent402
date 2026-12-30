// The receipt log: a daily public fingerprint of the receipts this server
// logged (off unless RECEIPT_LOG=on, src/receipt-log-switch.js).
//
// What happens:
//   - every receipt signed (src/receipt-signing.js signReceipt, whatever the
//     rail) is noted here by its hash and written to the tree of its UTC day
//     at once (noteReceiptSigned). Only the hash is kept;
//   - once a UTC day is over, plus a short grace, the day is closed, its tree
//     is built in slices (src/receipt-log-tree.js), its levels are stored and
//     its root is sealed in the day's row (buildDay). One root a day, the
//     same on every replica;
//   - the server publishes nothing itself and sends no transaction: it
//     serves each sealed root at a public path, and a daily job outside the
//     server (scripts/receipt-log-publish-job.js) copies it to the public
//     repository and to a chain;
//   - the holder of a receipt asks for its proof by presenting the receipt
//     (inclusionProof). Nothing is ever listed by receipt, payer or route;
//   - a day's hashes and stored levels are deleted when its receipts are
//     (RECEIPT_STORE_DAYS); the root stays, and a proof saved before then
//     still checks against it.
//
// WHICH DAY A RECEIPT IS IN. The UTC day of its `iat`. A receipt whose hash
// reaches the store after that day was closed (an answer that streamed across
// midnight and past the grace, a write the store refused for a while) is
// added to the earliest day still open, and its proof names that day. A
// sealed day never gains a leaf (src/receipt-log-store.js), and a verifier
// accepts a proof only for a day on or after the receipt's own.
//
// THE LOG'S FIRST DAY is the first UTC day that begins after the switch went
// on (beginReceiptLog): a receipt signed earlier is not in the log.
//
// WHAT CAN STILL BE MISSING. The hash is written right after signing, not
// before the answer is sent: a receipt is signed inside the answer's own
// send, and holding the answer for a database write would put the log on the
// buyer's path. So a process that is killed in the moment between signing and
// the write (a few milliseconds; an orderly stop flushes first) can leave a
// receipt out. The repair pass (repairReceiptLog, at every start) adds any
// such receipt that the receipt stores hold (src/receipt-store.js keeps the
// receipts an audit report or a receipt fetch reads); one on a rail that
// keeps no copy stays out, and its holder is told so plainly.
//
// THE COUNT IS NOT PUBLISHED (PUBLISH_DAY_COUNT). It is kept in the day's row
// for the operator and appears on no public surface; the tree is built so
// that no proof gives it away (src/receipt-log-tree.js).
//
// What bounds it: one process adds at most RECEIPT_LOG_MAX_LEAVES_PER_DAY
// hashes to a day (each is a paid, settled call; past the bound a receipt is
// not added and is counted), the waiting queue is bounded, a tick seals at
// most a week of days and deletes a bounded number of old rows, and a proof
// reads 22 stored rows and builds nothing.
import { receiptLogEnabled, closeGraceMs, maxLeavesPerDay, repoEntryPath, RECEIPT_LOG_DATA_BRANCH } from "./receipt-log-switch.js";
import { buildTreeSliced, levelChunks, proofChunkKeys, proofFromChunks, chunkEntry, homeSlot, leafHash, TREE_DEPTH, receiptHash, canonicalJws, utcDayOf, dayStartMs, nextDay, isLogDay, commitmentText } from "./receipt-log-tree.js";
import * as defaultStore from "./receipt-log-store.js";
import { repositoryEntry } from "./receipt-log-publish.js";
import { RECEIPT_STORE_DAYS, storedReceiptsPage } from "./receipt-store.js";

/**
 * Is a day's receipt count shown in public (the list, a day's entry, the
 * repository file)? The owner's answer is no. Changing this one line to
 * `true` adds a `count` field to those three; nothing hashed depends on it.
 */
export const PUBLISH_DAY_COUNT = false;

const QUEUE_MAX = 20_000;
const RETRY_MS = 15_000;
const TICK_MS = 5 * 60_000;
const SEAL_PER_TICK = 7;
const EXPIRE_DAYS_PER_TICK = 2;
const EXPIRE_ROWS_PER_PASS = 20_000;
const DAY_MS = 86_400_000;

let store = defaultStore;
const counters = { noted: 0, added: 0, carried: 0, overCap: 0, dropped: 0, failed: 0, sealed: 0, mismatch: 0, repaired: 0, beforeStart: 0, expiredDays: 0 };
/** Counts for the operator view (never a hash, a payer or a receipt). */
export function receiptLogCounts() { return { backend: store.receiptLogBackend, queued: queue.length, ...counters }; }
const turn = () => new Promise((r) => setImmediate(r));

// ---- the first day ----
let startDay = null;
let wantStart = false;
/**
 * Fix the log's first day (src/receipt-log-wiring.js, at mount): the first
 * day the store already holds, or, for a log just turned on, the UTC day
 * after today. Once this has been asked for, nothing is written until it has
 * answered (a write tries it again).
 */
export async function beginReceiptLog(now = Date.now()) {
  if (startDay) return startDay;
  wantStart = true;
  let { first } = await store.dayRange();
  if (!first) { await store.ensureDay(nextDay(utcDayOf(now))); first = (await store.dayRange()).first; }
  startDay = first;
  return first;
}

// ---- adding ----
const queue = [];
const perDay = new Map();
let flushTimer = null;
function schedule(ms) {
  if (flushTimer) return;
  const run = () => { flushTimer = null; void flushReceiptLog(); };
  flushTimer = ms > 0 ? setTimeout(run, ms) : setImmediate(run);
  flushTimer.unref?.();
}
/**
 * The hook src/receipt-signing.js calls for every receipt it signs. Never
 * throws and never waits: the hash goes to a bounded queue whose write starts
 * on the next turn of the event loop (receipts signed while a write is in
 * flight go out together in the next one).
 */
export function noteReceiptSigned(jws, record, now = Date.now()) {
  try {
    const r = receiptHash(jws);
    if (!r) return false;
    const iat = Date.parse(record?.iat);
    const day = utcDayOf(Number.isFinite(iat) ? iat : now);
    const n = perDay.get(day) || 0;
    if (n >= maxLeavesPerDay()) { counters.overCap++; return false; }
    perDay.set(day, n + 1);
    if (perDay.size > 8) perDay.delete(perDay.keys().next().value);
    queue.push({ h: r.toString("hex"), day });
    counters.noted++;
    while (queue.length > QUEUE_MAX) { queue.shift(); counters.dropped++; }
    schedule(0);
    return true;
  } catch { return false; }
}
let flushing = null;
/** Write the queue. Resolves true when it is empty. Never throws. The shutdown flush calls it (src/server.js). */
export function flushReceiptLog(now = Date.now()) {
  if (flushing) return flushing;
  // Started on the next microtask, so the mark is set before a run with
  // nothing queued can clear it.
  flushing = Promise.resolve().then(async () => {
    try {
      if (wantStart && !startDay) await beginReceiptLog(now);
      while (queue.length) {
        const batch = queue.slice(0, 500);
        const byDay = new Map();
        for (const e of batch) {
          if (startDay && e.day < startDay) { counters.beforeStart++; continue; }
          const a = byDay.get(e.day) || []; a.push(e.h); byDay.set(e.day, a);
        }
        for (const [day, hexes] of byDay) {
          // The receipt's own day, then the earliest day still open after it.
          let target = day, placed = false;
          for (let i = 0; i < 4 && !placed; i++) {
            const r = await store.appendLeaves(target, hexes);
            if (!r.closed) { placed = true; break; }
            const today = utcDayOf(now);
            target = target < today ? today : nextDay(target);
          }
          if (!placed) throw new Error("no open day took the receipts");
          if (target !== day) counters.carried += hexes.length;
          counters.added += hexes.length;
        }
        queue.splice(0, batch.length);
      }
      return true;
    } catch (e) {
      counters.failed++;
      console.warn(`[receipt-log] write failed, kept for retry (${String(e?.message || e).slice(0, 120)})`);
      schedule(RETRY_MS);
      return false;
    } finally { flushing = null; }
  });
  return flushing;
}

// ---- repair ----
/**
 * Add to the log every receipt the receipt stores hold, issued since the
 * earliest day not sealed yet, that has no leaf (a process that stopped
 * between signing and the write). Run at every start. Bounded: at most
 * `maxPages` pages of 500 a store. Never throws; answers { checked, added }.
 */
export async function repairReceiptLog({ now = Date.now(), maxPages = 200, source = storedReceiptsPage } = {}) {
  const out = { checked: 0, added: 0 };
  try {
    const today = utcDayOf(now);
    const earliest = (await store.unsealedBefore(nextDay(today), 1))[0]?.day ?? today;
    const sinceMs = dayStartMs(startDay && startDay > earliest ? startDay : earliest);
    for (const table of ["issued", "streamed"]) {
      let afterId = 0;
      for (let page = 0; page < maxPages; page++) {
        const rows = await source({ table, sinceMs, afterId, limit: 500 });
        if (!rows.length) break;
        afterId = rows.at(-1).id;
        const hashed = rows.map((r) => ({ h: receiptHash(r.jws)?.toString("hex") ?? null, ts: r.ts })).filter((x) => x.h);
        out.checked += hashed.length;
        const present = new Set(await store.leavesPresent(hashed.map((x) => x.h)));
        for (const x of hashed) {
          if (present.has(x.h) || queue.some((e) => e.h === x.h)) continue;
          present.add(x.h);
          queue.push({ h: x.h, day: utcDayOf(x.ts) });
          out.added++;
          counters.repaired++;
        }
        if (rows.length < 500) break;
        await turn();
      }
    }
    if (out.added) await flushReceiptLog(now);
    if (out.added) console.warn(`[receipt-log] repair: ${out.added} stored receipt${out.added === 1 ? "" : "s"} had no leaf and ${out.added === 1 ? "was" : "were"} added`);
  } catch (e) {
    out.error = String(e?.message || e).slice(0, 160);
    console.warn(`[receipt-log] repair stopped (${out.error})`);
  }
  return out;
}

// ---- building ----
/** May `day` be built at `now`? Only once it is over and the grace has passed. */
export function dayIsDue(day, now = Date.now()) { return isLogDay(day) && now >= dayStartMs(nextDay(day)) + closeGraceMs(); }
const building = new Map();
/**
 * Close, build and seal one day. Answers the sealed row. Safe to run twice,
 * on two replicas, or again after a stop part way: the close repeats to the
 * same state, the leaves of a closed day no longer change, every row a build
 * writes is the row any other build of that day writes, and the first seal
 * stands. Throws when the store does not answer (nothing is sealed then).
 * The work is done in slices that give the event loop a turn.
 */
export function buildDay(day, { now = Date.now() } = {}) {
  if (!dayIsDue(day, now)) return Promise.reject(new Error(`${day} is not over yet`));
  let p = building.get(day);
  if (!p) { p = buildDayOnce(day, now).finally(() => building.delete(day)); building.set(day, p); }
  return p;
}
async function buildDayOnce(day, now) {
  const before = await store.getDay(day);
  if (before?.status === "sealed") return before;
  await flushReceiptLog(now);
  await store.closeDay(day);
  const key = await store.dayKey(day);
  if (!key) throw new Error(`${day} has no key`);
  const rs = [];
  for (let after = ""; ;) {
    const page = await store.leavesPage(day, after, 4000);
    if (!page.length) break;
    for (const h of page) rs.push(Buffer.from(h, "hex"));
    after = page.at(-1);
    await turn();
  }
  const tree = await buildTreeSliced(day, key, rs);
  let rows = [];
  for (const row of levelChunks(tree)) {
    rows.push(row);
    if (rows.length >= 64) { await store.putLevelChunks(day, rows); rows = []; await turn(); }
  }
  if (rows.length) await store.putLevelChunks(day, rows);
  await store.markLevels(day, now);
  const root = tree.root.toString("hex");
  const sealed = await store.sealDay(day, { count: tree.count, root, sealedAt: now });
  if (!sealed || sealed.status !== "sealed") throw new Error(`${day} was not sealed`);
  if (sealed.root !== root || sealed.count !== tree.count) {
    // Never overwritten: the first seal stands and this is reported loudly.
    counters.mismatch++;
    console.error(`[receipt-log] ${day}: this build's root differs from the sealed one; the sealed root stands`);
  } else counters.sealed++;
  if (!lastSealed || day > lastSealed) lastSealed = day;
  return sealed;
}

// ---- proofs ----
/** The first day whose hashes are still kept at `now`: receipts and their hashes are kept the same number of days. */
export function keptFromDay(now = Date.now()) { return utcDayOf(now - RECEIPT_STORE_DAYS * DAY_MS); }
// A sealed day whose hashes are deleted, are being deleted, or are past their keeping period: one answer for
// all three, from the moment the deletion starts, whichever of the day's rows are still there.
const noLongerKept = (row, now) => row.expiredAt != null || row.expiringAt != null || row.day < keptFromDay(now);
const iatDayOf = (jws) => { try { const t = Date.parse(JSON.parse(Buffer.from(jws.split(".")[1], "base64url").toString("utf8")).iat); return Number.isFinite(t) ? utcDayOf(t) : null; } catch { return null; } };
/**
 * The inclusion proof for a receipt its holder presents. Answers
 * { status: "included", day, root, proof } |
 * { status: "pending", day?, sealsAfter? } (its day is not sealed yet, or its hash is still waiting to be written) |
 * { status: "expired", day } (the day's proofs are no longer kept; a saved proof still checks) |
 * { status: "not_logged" } (the log holds no such receipt).
 * The caller has already checked the receipt's signature. The receipt is
 * looked up in the one form the signer writes, whatever spelling was sent.
 */
export async function inclusionProof(jws, { now = Date.now() } = {}) {
  const text = canonicalJws(jws);
  const r = text ? receiptHash(text) : null;
  if (!r) return { status: "not_logged" };
  return inclusionProofByHash(r, { iatDay: iatDayOf(text), now });
}
/** The same, by receipt hash. Reads the stored levels: no tree is built and no leaf list is read. */
export async function inclusionProofByHash(r, { iatDay = null, now = Date.now() } = {}) {
  const hex = r.toString("hex");
  const at = await store.dayOfLeaf(hex);
  if (!at) {
    if (queue.some((e) => e.h === hex)) return { status: "pending" };
    // No leaf: the receipt's own day (or the next one, where a late hash is carried) may be deleted or being deleted.
    for (const d of iatDay ? [iatDay, nextDay(iatDay)] : []) {
      const row = await store.getDay(d);
      if (row?.status === "sealed" && noLongerKept(row, now)) return { status: "expired", day: iatDay };
    }
    return { status: "not_logged" };
  }
  const row = await store.getDay(at.day);
  if (row?.status === "sealed" && noLongerKept(row, now)) return { status: "expired", day: at.day };
  if (!row || row.status !== "sealed") return { status: "pending", day: at.day, sealsAfter: new Date(dayStartMs(nextDay(at.day)) + closeGraceMs()).toISOString() };
  const key = await store.dayKey(at.day);
  if (!key) throw new Error("the day's key is missing");
  const slot = await slotOfLeaf(at.day, key, r);
  if (slot < 0) throw new Error("the day's stored levels do not hold this leaf");
  const chunks = new Map((await store.levelChunksOf(at.day, proofChunkKeys(slot))).map((c) => [`${c.level}:${c.chunk}`, c.data]));
  const proof = proofFromChunks({ day: at.day, key, slot, chunkOf: (level, chunk) => chunks.get(`${level}:${chunk}`) ?? null });
  return { status: "included", day: at.day, root: row.root, proof };
}

// A leaf's place: its first choice, then the places after it while they are
// taken (the same walk the build made), read from the stored leaf level.
async function slotOfLeaf(day, key, r) {
  const want = leafHash(day, r);
  let s = homeSlot(key, day, r), chunkNo = -1, data = null;
  for (let i = 0; i < 4096; i++) {
    if ((s >>> 8) !== chunkNo) { chunkNo = s >>> 8; data = (await store.levelChunksOf(day, [{ level: 0, chunk: chunkNo }]))[0]?.data ?? null; }
    const here = chunkEntry(data, s & 255);
    if (!here) return -1;
    if (here.equals(want)) return s;
    s = (s + 1) % 2 ** TREE_DEPTH;
  }
  return -1;
}

// ---- the public view of a day ----
/** One sealed day as the list shows it: the day, its root, the text that carries it, and where the daily job publishes it. Nothing else. */
export function publicDay(row) {
  return {
    day: row.day, ...(PUBLISH_DAY_COUNT ? { count: row.count } : {}), root: row.root, commitment: commitmentText(row.day, row.root),
    published: [{ kind: "repository", branch: RECEIPT_LOG_DATA_BRANCH, path: repoEntryPath(row.day) }],
  };
}
export async function publicDays({ limit = 90, before = null } = {}) {
  return (await store.listSealedDays({ limit, before })).map(publicDay);
}
export async function publicDayOf(day) {
  const row = await store.getDay(day);
  return row && row.status === "sealed" ? { ...publicDay(row), entry: repositoryEntry(PUBLISH_DAY_COUNT ? row : { day: row.day, root: row.root }).text } : null;
}

// ---- the status word ----
let lastSealed = null;
let ticked = false;
/**
 * The log in one word for /api/gateway-status: "off", "unknown" (no pass has
 * run in this process yet), "backlog" (signed receipts wait to be written),
 * "behind" (a finished day is past its grace and not sealed) or "ok"; with
 * the last sealed day and how many receipts wait. Nothing about any receipt.
 */
export function receiptLogStatus(now = Date.now()) {
  if (!receiptLogEnabled()) return { status: "off", sealedThrough: null, repairBacklog: 0 };
  const repairBacklog = queue.length;
  let status = "ok";
  if (repairBacklog) status = "backlog";
  else if (!ticked) status = "unknown";
  else {
    // The newest day that should be sealed by now, with two passes of slack.
    const due = utcDayOf(now - closeGraceMs() - 2 * TICK_MS - DAY_MS);
    if ((!startDay || due >= startDay) && (firstDay && due >= firstDay) && (!lastSealed || lastSealed < due)) status = "behind";
  }
  return { status, sealedThrough: lastSealed, repairBacklog };
}
let firstDay = null;
let fillFrom = null;

// ---- the schedule ----
/**
 * One pass: make sure today has a row, give every missing day between the
 * log's first day and yesterday a row (a day with no receipt is sealed too),
 * seal what is due, oldest first, then delete the hashes of days whose
 * receipts are no longer kept. Never throws; answers what it did.
 */
export async function receiptLogTick({ now = Date.now(), maxSeal = SEAL_PER_TICK } = {}) {
  const out = { sealed: [], expired: [] };
  try {
    const today = utcDayOf(now);
    if (!startDay || today >= startDay) await store.ensureDay(today);
    const { first } = await store.dayRange();
    firstDay = first;
    // Rows for days with no receipt, a bounded number a pass: the scan goes on
    // where the last pass stopped and, once it has reached today, only looks
    // at the last two days.
    let d = fillFrom && fillFrom >= (first || "") ? fillFrom : first;
    for (let i = 0; d && d < today && i < 400; d = nextDay(d), i++) await store.ensureDay(d);
    fillFrom = d && d >= today ? utcDayOf(now - 2 * DAY_MS) : d;
    for (const row of await store.unsealedBefore(today, maxSeal)) {
      if (!dayIsDue(row.day, now)) continue;
      out.sealed.push((await buildDay(row.day, { now })).day);
    }
    for (const day of await store.expirableDays(keptFromDay(now), EXPIRE_DAYS_PER_TICK)) {
      const r = await store.expireDayPass(day, EXPIRE_ROWS_PER_PASS, now);
      if (r.done) { counters.expiredDays++; out.expired.push(day); }
    }
    lastSealed = await store.lastSealedDay();
    ticked = true;
  } catch (e) {
    out.error = String(e?.message || e).slice(0, 160);
    console.warn(`[receipt-log] tick stopped (${out.error})`);
  }
  return out;
}
let tickTimer = null;
/** Start the schedule (src/receipt-log-wiring.js, once, with the log on). `run` is the leased tick, `repair` the leased repair pass. */
export function startReceiptLog(run, repair = null) {
  if (tickTimer || !receiptLogEnabled()) return;
  const guard = (fn, what) => () => { Promise.resolve().then(fn).catch((e) => console.warn(`[receipt-log] ${what} failed (${String(e?.message || e).slice(0, 120)})`)); };
  const tick = guard(run, "tick");
  tickTimer = setInterval(tick, TICK_MS);
  tickTimer.unref?.();
  const firstRun = setTimeout(tick, 30_000);
  firstRun.unref?.();
  if (repair) { const r = setTimeout(guard(repair, "repair"), 5_000); r.unref?.(); }
}

/** Tests only: another store, and a clean slate. */
export function __setReceiptLogStoreForTest(s) { store = s || defaultStore; }
export function __resetReceiptLogForTest() {
  queue.length = 0; perDay.clear(); building.clear();
  startDay = null; wantStart = false; lastSealed = null; ticked = false; firstDay = null; fillFrom = null;
  for (const k of Object.keys(counters)) counters[k] = 0;
  if (flushTimer) { clearTimeout(flushTimer); clearImmediate(flushTimer); flushTimer = null; }
}

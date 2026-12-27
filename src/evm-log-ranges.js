// The block range of one eth_getLogs call, for every read that can reach the
// keyed RPC lane.
//
// The keyed lane answers eth_getLogs for at most 10,000 blocks a call
// (GETLOGS_MAX_BLOCKS). The bound is held on the INCLUSIVE range: a call for
// [a, b] covers b - a + 1 blocks, and that count never passes the bound here,
// so a lane that counts the difference (b - a) and one that counts the blocks
// both accept it.
//
// A read wider than that is paged: consecutive ranges with no gap and no
// overlap, in block order (or newest first), a bounded number at once, under
// a budget of calls the call site names. A budget that ends before the last
// range leaves the read NOT FULLY READ, and the answer says so
// (`complete: false`, `notFullyRead: true`, the blocks read, the reason), so
// no caller presents part of a scan as the whole of it.
//
// Three ways in, one rule:
//   logSpanBlocks(n)   the width a scanner with its own paging may ask for
//                      (the leaderboard scans, the seller-funding reads, the
//                      wallet P&L walk, the payee totals keep their own
//                      cursors, budgets and refusal handling, and take their
//                      widest range from here)
//   planLogRanges()    the ranges a budget affords, for a caller that sends
//                      them itself (one JSON-RPC batch)
//   readLogsRanged()   the paged read
//
// Pure: no network, no clock, no environment. scripts/test-evm-logs-rpc.js
// also holds the list of files that send eth_getLogs, so a new one is read
// against this bound before it ships.

/** The most blocks one eth_getLogs call covers, counted inclusively. */
export const GETLOGS_MAX_BLOCKS = 10_000;
/** The most ranges readLogsRanged has in flight at once. */
export const GETLOGS_MAX_CONCURRENCY = 8;

const isBlock = (n) => Number.isSafeInteger(n) && n >= 0;
function widthOf(maxBlocks) {
  const n = Math.floor(Number(maxBlocks));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, GETLOGS_MAX_BLOCKS) : GETLOGS_MAX_BLOCKS;
}

/** A scanner's own range width held to the bound: `n` when it is a whole
 *  number from 1 to GETLOGS_MAX_BLOCKS, else the bound (an unbounded or
 *  unreadable width reads at the bound). */
export function logSpanBlocks(n) {
  return widthOf(n);
}

/** How many calls [from, to] takes at `maxBlocks` a call (0 for an empty range). */
export function logRangeCount(from, to, maxBlocks = GETLOGS_MAX_BLOCKS) {
  if (!isBlock(from) || !isBlock(to) || to < from) return 0;
  return Math.ceil((to - from + 1) / widthOf(maxBlocks));
}

/**
 * [from, to] as consecutive inclusive ranges of at most `maxBlocks` blocks:
 * no gap, no overlap, oldest first (newest first with `newestFirst`, where
 * the short range is the oldest one). `limit` keeps the first that many.
 */
export function logRanges(from, to, { maxBlocks = GETLOGS_MAX_BLOCKS, newestFirst = false, limit = Infinity } = {}) {
  const out = [];
  if (!isBlock(from) || !isBlock(to) || to < from) return out;
  const w = widthOf(maxBlocks);
  if (newestFirst) {
    for (let b = to; b >= from && out.length < limit; b -= w) out.push([Math.max(from, b - w + 1), b]);
  } else {
    for (let a = from; a <= to && out.length < limit; a += w) out.push([a, Math.min(to, a + w - 1)]);
  }
  return out;
}

function budgetOf(maxCalls) {
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 0) throw new TypeError("a ranged log read needs maxCalls: a whole number of calls, its hard cap");
  return maxCalls;
}

/**
 * The ranges of [from, to] a budget of calls affords.
 *   maxCalls       the hard cap on calls (required)
 *   callsPerRange  calls one range costs (default 1: a caller that sends
 *                  three filters per range passes 3)
 * Answers { ranges, planned, complete, notFullyRead, readFrom, readTo }:
 * `planned` is the count a full read takes, `ranges` the ones inside the
 * budget, `readFrom`/`readTo` the blocks those cover (null when none).
 */
export function planLogRanges(from, to, { maxCalls, callsPerRange = 1, maxBlocks = GETLOGS_MAX_BLOCKS, newestFirst = false } = {}) {
  const budget = budgetOf(maxCalls);
  const per = Number.isSafeInteger(callsPerRange) && callsPerRange >= 1 ? callsPerRange : 1;
  const planned = logRangeCount(from, to, maxBlocks);
  const ranges = logRanges(from, to, { maxBlocks, newestFirst, limit: Math.floor(budget / per) });
  const complete = ranges.length === planned;
  const edge = ranges.length ? ranges[ranges.length - 1] : null;
  return {
    ranges, planned, complete, notFullyRead: !complete,
    readFrom: edge ? (newestFirst ? edge[0] : from) : null,
    readTo: edge ? (newestFirst ? to : edge[1]) : null,
  };
}

/**
 * eth_getLogs over [from, to], paged.
 *   read(a, b)     one call for the inclusive range [a, b]; resolves a list
 *   maxCalls       the hard cap on calls for this read (required)
 *   callsPerRange  calls one `read` makes (default 1)
 *   concurrency    ranges in flight at once (default 1, at most
 *                  GETLOGS_MAX_CONCURRENCY); results are kept in range order
 *   newestFirst    walk from `to` down
 *   onRange(logs, [a, b])  called per range in order; a truthy return ends
 *                  the read there (stopReason "stopped": the caller found
 *                  what it was looking for)
 *
 * Answers {
 *   logs,                 every log of the ranges read, in range order
 *   complete,             true only when every range of [from, to] was read
 *   notFullyRead,         !complete, for a caller to carry into its answer
 *   stopReason,           null | "budget" | "stopped" | "error" | "malformed"
 *   error,                the failure, when stopReason is "error"
 *   calls, ranges, planned,
 *   readFrom, readTo,     the contiguous blocks read (null when none)
 * }
 * A failed range ends the read at the last range before it: the blocks read
 * stay one contiguous stretch, and nothing is thrown (the caller decides
 * what a partial read is worth).
 */
export async function readLogsRanged({ from, to, read, maxCalls, callsPerRange = 1, maxBlocks = GETLOGS_MAX_BLOCKS, concurrency = 1, newestFirst = false, onRange = null } = {}) {
  if (typeof read !== "function") throw new TypeError("a ranged log read needs read(a, b)");
  const budget = budgetOf(maxCalls);
  const per = Number.isSafeInteger(callsPerRange) && callsPerRange >= 1 ? callsPerRange : 1;
  const lanes = Math.min(GETLOGS_MAX_CONCURRENCY, Math.max(1, Math.floor(Number(concurrency)) || 1));
  const all = logRanges(from, to, { maxBlocks, newestFirst });
  const logs = [];
  let calls = 0, done = 0, stopReason = null, error = null;
  while (done < all.length && !stopReason) {
    const afford = Math.floor((budget - calls) / per);
    if (afford < 1) { stopReason = "budget"; break; }
    const batch = all.slice(done, done + Math.min(lanes, afford));
    calls += batch.length * per;
    const settled = await Promise.allSettled(batch.map(([a, b]) => read(a, b)));
    for (let i = 0; i < settled.length; i++) {
      const s = settled[i];
      if (s.status === "rejected") { stopReason = "error"; error = s.reason; break; }
      if (!Array.isArray(s.value)) { stopReason = "malformed"; break; }
      for (const l of s.value) logs.push(l);
      done++;
      if (typeof onRange === "function" && onRange(s.value, batch[i])) { stopReason = "stopped"; break; }
    }
  }
  const complete = done === all.length;
  const edge = done ? all[done - 1] : null;
  return {
    logs, complete, notFullyRead: !complete, stopReason: complete ? null : stopReason, error: complete ? null : error,
    calls, ranges: done, planned: all.length,
    readFrom: edge ? (newestFirst ? edge[0] : from) : null,
    readTo: edge ? (newestFirst ? to : edge[1]) : null,
  };
}

// ---- the bound is the keyed lane's -------------------------------------------
//
// GETLOGS_MAX_BLOCKS is what the KEYED lane answers. Another lane keeps the
// limit it already respects (a public node's own range cap, a scanner's own
// chunk): a read whose lanes hold no keyed one is not narrowed here.

/** Is `url` the keyed lane? By host only (the key is in the path). */
export function isKeyedLogLane(url) {
  try { return /(^|\.)g\.alchemy\.com$/i.test(new URL(String(url)).hostname); } catch { return false; }
}

/**
 * The widest eth_getLogs range a read over `lanes` (one URL or a list tried
 * in order) may ask for: `own`, the width the read already respects
 * (Infinity: none), held to GETLOGS_MAX_BLOCKS when any lane is the keyed
 * one, since a call over a list can land on it.
 */
export function laneLogBlocks(lanes, own = Infinity) {
  const list = Array.isArray(lanes) ? lanes : [lanes];
  const mine = Number.isFinite(own) && own >= 1 ? Math.floor(own) : Infinity;
  return list.some(isKeyedLogLane) ? Math.min(mine, GETLOGS_MAX_BLOCKS) : mine;
}

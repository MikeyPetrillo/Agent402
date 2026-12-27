// Solana SPL leaderboard: inbound USDC credits per seller payTo on Solana,
// scanned INCREMENTALLY, persisted, and PRIMED into the pay-time gate.
//
// Why (2026-09-02): Solana was the one rail where proven-ness rested on a
// pay-time read alone. Every routed buy re-read the seller's USDC token
// account, the resolver had no settled/payers evidence for Solana rows (the
// Base leaderboard is eth_getLogs and cannot see SPL), and nothing public said
// which Solana sellers are actually paid. The first live scan corrected a
// belief too: over 7 days 80 of 357 payTos carry credits and ten sit past the
// read cap - not "one wallet", which was a 15-hour reading.
//
// COST IS THE DESIGN CONSTRAINT. The first version re-read every active payTo's
// recent transactions each hour and cost 3,122 Alchemy calls in its first
// pass (the egress meter caught it within the hour). So each payTo keeps its
// state across cycles: its USDC token account (resolved once; a payTo with NO
// account is re-checked once a day), the newest signature already folded
// (getSignaturesForAddress `until` returns only what is new), and HOURLY
// TOTALS - payments, micro-dollars and the distinct buyers of each hour.
// A cycle costs one signatures read per payTo plus one transaction read per
// NEW payment chain-wide: the real rate of Solana x402 settlement.
//
// NO PER-SELLER CAP (2026-09-26). The board used to keep at most 2,000 events
// per payTo and read at most 120 transactions per cycle, so a seller taking
// 36,000 payments a week read "2,000" beside one taking 2,100: a ceiling,
// published as a count. Now every new payment is read every cycle and folded
// into its hour, whatever the volume. The only pacing is on the BACKFILL
// (the history a payTo had before we first saw it), which fills over a few
// cycles and says so per row (`backfilling`, `coveredFrom`) and per window
// (`windowComplete`): a partial window is labelled, never passed off as whole.
//
// Measures match the Base board: settled calls, USDC settled, distinct buyers,
// over 24h / 7d / 30d. The buyer is the owner of the USDC account the payment
// was debited from. Self-funded transfers are excluded (creditFromTx).
//
// PROGRESS IS CHECKPOINTED. A scan over every payTo runs for as long as its
// reads take at the public lane's pace, and a container can be replaced or
// restarted while one is running. The per-payTo cursors used to reach the
// store only when a whole scan finished, so a scan cut off by a restart lost
// every read it had made and the next one made them again. Now the cursors are
// saved every CHECKPOINT_MS during a scan and once more on drain, a scan starts
// from the newest saved cursors (its own or the other container's), and a read
// that fails the same way scan after scan is skipped visibly instead of
// holding that payTo's history open forever.
import { maxOf } from "./spread-safe.js";
import { runHeavy, heavyCheckpoint } from "./heavy-turns.js";
import { createDocumentCache } from "./json-document.js";
import { trackStoreReady, leased, leaseStillHeld } from "./state-db.js";
// Each store is one JSON document: on the volume, or in the state database
// when one is configured (imported from the file once).
const { docs, docFor } = createDocumentCache();
import { scanCoverage } from "./partial-answer.js";
import { sellerProvided } from "./listing-text.js";
import { registerMemoryStore } from "./memory-stores.js";
import { scheduleBoardRefresh, SLOT_PEER_FRESH_MS, BOARD_REFRESH_MS, windDownUnlessAborted } from "./board-refresh-slots.js";
import { tokenAccountsByOwner } from "./solana-token-accounts.js";

export const SOLANA_LB_CACHE_FILE = process.env.SOLANA_LB_CACHE_FILE || "/data/solana-leaderboard.json";
// Twice a day at the board's fixed slots (src/board-refresh-slots.js): the
// board re-reads every settled payment through the keyed Solana lane, its
// largest metered line. SOLANA_LB_REFRESH_MS overrides it with a plain interval.
export const SOLANA_LB_DEFAULT_REFRESH_MS = BOARD_REFRESH_MS;
const REFRESH_MS = Number(process.env.SOLANA_LB_REFRESH_MS) || SOLANA_LB_DEFAULT_REFRESH_MS;
const CONCURRENCY = Number(process.env.SOLANA_LB_CONCURRENCY) || 1;
const RETRY_PAUSE_MS = Number(process.env.SOLANA_LB_RETRY_PAUSE_MS) || 1500;
// Every Solana payTo the index knows (a few hundred today); the bound is a
// memory belt, far above the population, and the snapshot says if it binds.
const MAX_PAYTOS = Number(process.env.SOLANA_LB_MAX_PAYTOS) || 5000;
// Backfill pacing only: history older than the first read is filled at most
// this many transaction reads per cycle, across all payTos. New payments are
// never paced.
const BACKFILL_TX_PER_CYCLE = Number(process.env.SOLANA_LB_BACKFILL_TX_PER_CYCLE) || 4_000;
const BACKFILL_DAYS = Number(process.env.SOLANA_LB_BACKFILL_DAYS) || 7;
const RETAIN_DAYS = 30;
const NO_ACCOUNT_RECHECK_MS = Number(process.env.SOLANA_LB_NO_ACCOUNT_RECHECK_MS) || 24 * 60 * 60_000;
// Transaction reads in flight per payTo. The public history lane is paced
// (src/solana-history-rpc.js), so more in flight reads no faster there: they
// only queue for slots, and a long queue leaves no slot inside the wait of
// the other background readers (the activity scans), which then fall back to
// the keyed lane. Two keeps the queue about two slots deep.
const TX_CONCURRENCY = Math.max(1, Math.min(32, Number(process.env.SOLANA_LB_TX_CONCURRENCY) || 2));
const SIG_PAGE = 1000;
// New payments are folded this many transactions at a time, oldest first, the
// cursor moving with each fold, so a backlog longer than one run can read is
// taken over several runs instead of being read again from the start by each.
export const FRESH_FOLD_TX = 100;
// ONE BUSY PAYTO NEVER HOLDS THE BOARD. On 2026-12-15 a payTo began taking
// about 25,000 payments a day. Its new payments were read oldest first, with
// no bound, at less than the rate they arrived, so its cursor fell past what
// the public node keeps (about 34 hours): every read from there on was
// answered null by the public lane and served by the keyed one, no run ended
// it, and the payTos listed after it were not read at all. So:
//   - a payTo's new payments take at most PAYTO_TX_PER_RUN reads a run; its row
//     is published with what is folded, marked `behind`, no window complete,
//     and follow-up runs read only the payTos still behind;
//   - a backlog is read from RECENT_MS ago on, where the public lane still
//     answers, and the part older than that is set aside as a gap, filled
//     GAP_TX_PER_RUN reads a run (the windows it touches are not complete).
export const PAYTO_TX_PER_RUN = 2_000;
export const RECENT_MS = 24 * 3_600_000;
export const GAP_TX_PER_RUN = 250;
const STALE_MS = 3 * REFRESH_MS;
// How often a running scan saves its cursors (0 = after every payTo).
const CHECKPOINT_MS = process.env.SOLANA_LB_CHECKPOINT_MS != null ? Math.max(0, Number(process.env.SOLANA_LB_CHECKPOINT_MS) || 0) : 5 * 60_000;
const LEASE_NAME = "solana-leaderboard-refresh";
// A transaction read that fails on every lane in this many scans in a row is
// counted as skipped (as a null answer is) and the cursor moves past it. One
// such read used to fail its payTo's whole batch every scan, so the cursor
// never moved and the payTo's history stayed open.
export const STUCK_READ_SCANS = Math.max(1, Number(process.env.SOLANA_LB_STUCK_READ_SCANS) || 3);
const STUCK_MAX = 200;
const STUCK = Symbol("stuck");
let scanSeq = 0;
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOLANA_WINDOWS = { "24h": 24, "7d": 168, "30d": 720 };
const STATE_VERSION = 2;

let current = emptyBoard();
let inFlight = null;
let inFlightRun = null; // { cut }: the scan in flight, and whether its signal fired
let cutLeasedRun = null; // the leased call of a run whose signal fired, until it settles (its lease released)
let timer = null, kick = null, kick2 = null, slotSchedule = null;

function emptyBoard() {
  return { at: 0, rows: [], scanned: 0, candidates: 0, errors: 0, windowHours: null, durationMs: 0, warm: false, rpcCalls: 0, txReads: 0, state: {} };
}

export function solanaLeaderboardEnabled() {
  return String(process.env.SOLANA_LEADERBOARD || "on").toLowerCase() !== "off";
}

const winOf = (row, w) => row?.windows?.[w] || { callsSettled: 0, totalUsd: 0, uniqueBuyers: 0 };

/** Pure: rank rows by USDC settled in `window` (Base's order), then calls, then buyers, then payTo. Marks the host's own payTo. */
export function rankSolanaRows(rows, { self = null, window = "7d" } = {}) {
  const s = self ? String(self) : null;
  const w = (r) => (r.windows ? winOf(r, window) : { callsSettled: r.credits || 0, totalUsd: 0, uniqueBuyers: r.payers || 0 });
  return [...rows]
    .map((r) => ({ ...r, self: !!(s && r.payTo === s) }))
    .sort((a, b) => (w(b).totalUsd - w(a).totalUsd) || (w(b).callsSettled - w(a).callsSettled) || (w(b).uniqueBuyers - w(a).uniqueBuyers) || String(a.payTo).localeCompare(String(b.payTo)))
    .map((r, i) => ({ ...r, rank: i + 1 }));
}

/** Pure: fold hourly buckets into the published windows. */
export function summarizeHours(hours, { now = Date.now(), coveredFrom = null } = {}) {
  const nowSec = Math.floor(now / 1000);
  const out = {};
  for (const [name, h] of Object.entries(SOLANA_WINDOWS)) {
    const fromHour = Math.floor((nowSec - h * 3600) / 3600);
    let n = 0, micro = 0;
    const buyers = new Set();
    for (const [k, b] of Object.entries(hours || {})) {
      if (Number(k) < fromHour) continue;
      n += b.n || 0; micro += b.u || 0;
      for (const f of b.f || []) buyers.add(f);
    }
    out[name] = {
      callsSettled: n,
      totalUsd: Number((micro / 1e6).toFixed(6)),
      uniqueBuyers: buyers.size,
      // Whole only when the history we hold reaches back past the window start.
      complete: coveredFrom != null && coveredFrom <= nowSec - h * 3600,
    };
  }
  return out;
}

function addTo(hours, blockTime, amount, funder) {
  const k = String(Math.floor(Number(blockTime) / 3600));
  const b = (hours[k] ||= { n: 0, u: 0, f: [] });
  b.n += 1; b.u += Number(amount) || 0;
  if (funder && !b.f.includes(funder)) b.f.push(funder);
}
function mergeHours(into, from) {
  for (const [k, b] of Object.entries(from)) {
    const t = (into[k] ||= { n: 0, u: 0, f: [] });
    t.n += b.n; t.u += b.u;
    for (const f of b.f) if (!t.f.includes(f)) t.f.push(f);
  }
}

/**
 * Incremental read of ONE payTo. `st` is that payTo's persisted state and is
 * mutated in place. `rpc(method, params)` is the Solana JSON-RPC call;
 * `creditFromTx(meta, payTo)` the gate's pure credit rule. `budget.left` is the
 * cycle's shared BACKFILL allowance (new payments never draw on it).
 *
 * Money-safe ordering: a batch of transactions is folded into the hourly
 * totals only once every read in it has succeeded, and the cursor moves with
 * the fold, so a failure part-way leaves nothing half-counted - the next
 * cycle repeats that batch.
 *
 * `signal` is the run's (src/board-refresh-slots.js): once it fires the read
 * stops before its next transaction read, folds nothing it has not finished,
 * and answers with `cut: true` (the folds made so far and their cursors stay).
 */
export async function readPayToIncremental(payTo, st, { rpc, creditFromTx, windowMs = 168 * 3600e3, now = Date.now(), noAccountRecheckMs = NO_ACCOUNT_RECHECK_MS, txConcurrency = TX_CONCURRENCY, budget = { left: BACKFILL_TX_PER_CYCLE }, backfillDays = BACKFILL_DAYS, scanId = null, stuckScans = STUCK_READ_SCANS, signal = null, freshFoldTx = FRESH_FOLD_TX, freshMax = PAYTO_TX_PER_RUN, recentMs = RECENT_MS, gapMax = GAP_TX_PER_RUN } = {}) {
  let rpcCalls = 0, txReads = 0;
  const cut = () => !!signal?.aborted;
  const call = async (m, p, per) => { rpcCalls++; return per ? rpc(m, p, per) : rpc(m, p); };
  let behind = 0; // new payments this read left for the next run
  const nowSec = Math.floor(now / 1000);
  // State from the capped design (an event list) is dropped and re-read.
  if (st.v !== STATE_VERSION) { for (const k of Object.keys(st)) if (k !== "ata" && k !== "ataCheckedAt") delete st[k]; st.v = STATE_VERSION; }
  st.hours ||= {};
  st.skipped ||= 0;
  if (st.bfFrom == null) st.bfFrom = nowSec - backfillDays * 86400;

  const finish = () => {
    const retainFrom = Math.floor((nowSec - RETAIN_DAYS * 86400) / 3600);
    for (const k of Object.keys(st.hours)) if (Number(k) < retainFrom) delete st.hours[k];
    const gapTo = Math.max(0, maxOf((st.gaps || []).map((g) => Number(g.to) || 0)));
    const coveredFrom = st.ata === null ? 0 : Math.max(gapTo, st.bfDone ? st.bfFrom : (st.bfOldest ?? nowSec));
    const windows = summarizeHours(st.hours, { now, coveredFrom });
    // The newest payments are the ones missing: no window is whole.
    if (behind) for (const w of Object.values(windows)) w.complete = false;
    // The gate window (7 days by default) stays on `credits`/`payers`, which
    // the router's evidence and the pay-time primer read.
    const gate = (() => {
      const fromHour = Math.floor((nowSec - windowMs / 1000) / 3600);
      let n = 0; const f = new Set();
      for (const [k, b] of Object.entries(st.hours)) if (Number(k) >= fromHour) { n += b.n; for (const x of b.f) f.add(x); }
      return { n, f: f.size };
    })();
    return { credits: gate.n, payers: gate.f, windows, backfilling: st.ata !== null && (!st.bfDone || behind > 0 || !!st.gaps?.length), behind, gaps: st.gaps?.length || 0, coveredFrom, skipped: st.skipped, truncated: false, read: txReads, rpcCalls };
  };

  if (!st.ata) {
    if (st.ata === null && Number(st.ataCheckedAt) && now - st.ataCheckedAt < noAccountRecheckMs) return finish();
    const accounts = await tokenAccountsByOwner(call, payTo, { mint: USDC_MINT });
    st.ata = accounts?.value?.[0]?.pubkey || null;
    st.ataCheckedAt = now;
    if (!st.ata) return finish();
  }

  // Reads every transaction of `sigs` into `into`; false when the run's
  // signal stopped it part-way (`into` is then not to be folded).
  const readTxs = async (sigs, into) => {
    const live = sigs.filter((s) => !s.err);
    for (let off = 0; off < live.length; off += txConcurrency) {
      if (cut()) return false;
      const chunk = live.slice(off, off + txConcurrency);
      // Every read of the chunk ends before the batch is judged: a read still
      // running after its batch failed would mark `st` during the next scan.
      const settled = await Promise.allSettled(chunk.map(async (s) => {
        const args = [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }];
        const per = Number(s.blockTime) > 0 ? { blockTime: Number(s.blockTime) } : undefined;
        let tx;
        try { tx = await call("getTransaction", args, per); }
        catch (e0) {
          // The keyed lane's background share is spent and the public lane
          // did not serve: nothing is wrong with this transaction. The batch
          // fails without a retry and without a mark against the read, and
          // the next scan reads it.
          if (e0?.backgroundBudgetSpent) throw e0;
          // One retry; a second failure fails the batch, unless this read has
          // now failed in `stuckScans` scans: then it is skipped like a null.
          try { tx = await call("getTransaction", args, per); }
          catch (e) {
            if (e?.backgroundBudgetSpent) throw e;
            const stuck = (st.stuck ||= {});
            const rec = stuck[s.signature] || { n: 0, scan: null };
            if (scanId == null || rec.scan !== scanId) { rec.n++; rec.scan = scanId; }
            stuck[s.signature] = rec;
            for (const k of Object.keys(stuck)) { if (Object.keys(stuck).length <= STUCK_MAX) break; delete stuck[k]; }
            if (rec.n < stuckScans) throw e;
            // The mark is kept until the skip is counted below: when another
            // read fails this batch, the next scan finds it still at its limit.
            return STUCK;
          }
        }
        if (st.stuck?.[s.signature]) delete st.stuck[s.signature];
        return tx;
      }));
      // A read held for the spent share decides how the batch failed (held,
      // not failed), whichever read ended first.
      const failed = settled.find((r) => r.status === "rejected" && r.reason?.backgroundBudgetSpent) || settled.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
      const got = settled.map((r) => r.value);
      txReads += chunk.length;
      got.forEach((tx, i) => {
        // A transaction the RPC answers null for (pruned or not yet indexed) is
        // counted as skipped, visibly, rather than blocking the cursor forever.
        // So is one that failed on every lane in scan after scan (above).
        if (tx === STUCK) delete st.stuck?.[chunk[i].signature];
        if (!tx || tx === STUCK) { st.skipped++; return; }
        const v = creditFromTx(tx.meta, payTo);
        if (v?.credited) addTo(into, chunk[i].blockTime || tx.blockTime, v.amount, v.funder);
      });
    }
    return true;
  };

  // 1. NEW payments since the cursor: every page, every transaction, no cap.
  // Folded oldest first, FRESH_FOLD_TX at a time, the cursor moving with each
  // fold: a backlog used to be folded only once all of it was read, so one a
  // run could not finish (a busy payTo after missed rebuilds) was read again
  // from the start by every run, and the run's signal was not read inside it.
  if (st.lastSig) {
    const fresh = [];
    let before;
    const retainFrom = nowSec - RETAIN_DAYS * 86400;
    for (;;) {
      const params = { limit: SIG_PAGE, until: st.lastSig };
      if (before) params.before = before;
      const page = (await call("getSignaturesForAddress", [st.ata, params])) || [];
      let stop = page.length < SIG_PAGE;
      for (const s of page) {
        if (s.signature === st.lastSig || Number(s.blockTime || 0) < retainFrom) { stop = true; break; }
        fresh.push(s);
      }
      if (stop || !page.length) break;
      if (cut()) return { ...finish(), cut: true };
      before = page[page.length - 1].signature;
    }
    // A backlog reaching past what the public lane keeps: from RECENT_MS ago on
    // it is read now, the older part becomes a gap. The cursor and the gap move
    // in one turn, so every payment belongs to exactly one of them.
    const recentFrom = nowSec - Math.floor(recentMs / 1000);
    const cutAt = fresh.findIndex((s) => Number(s.blockTime || nowSec) < recentFrom);
    if (cutAt > 0 && fresh.length - cutAt > freshFoldTx) {
      (st.gaps ||= []).push({ until: st.lastSig, before: fresh[cutAt - 1].signature, to: Number(fresh[cutAt - 1].blockTime) || nowSec });
      st.lastSig = fresh[cutAt].signature;
      fresh.length = cutAt;
    }
    for (let end = fresh.length, read = 0; end > 0; end -= freshFoldTx) {
      if (read >= freshMax) { behind = end; return finish(); }
      const batch = fresh.slice(Math.max(0, end - freshFoldTx), end);
      read += batch.length;
      const delta = {};
      if (!(await readTxs(batch, delta))) return { ...finish(), cut: true };
      mergeHours(st.hours, delta);
      st.lastSig = batch[0].signature;
    }
  }

  // 2. BACKFILL, newest to oldest from where the first read began, paced by
  // the cycle's shared allowance. Committed a page at a time.
  while (!st.bfDone && budget.left > 0) {
    if (cut()) return { ...finish(), cut: true };
    const params = { limit: Math.min(SIG_PAGE, budget.left) };
    if (st.bfBefore) params.before = st.bfBefore;
    const page = (await call("getSignaturesForAddress", [st.ata, params])) || [];
    const inRange = page.filter((s) => Number(s.blockTime || 0) >= st.bfFrom);
    const delta = {};
    // A page cut part-way is not folded: its cursor stays, the next run reads it.
    if (!(await readTxs(inRange, delta))) return { ...finish(), cut: true };
    budget.left -= inRange.filter((s) => !s.err).length;
    mergeHours(st.hours, delta);
    if (!st.bfBefore && !st.lastSig && page.length) st.lastSig = page[0].signature;
    if (page.length) st.bfBefore = page[page.length - 1].signature;
    const oldest = inRange.length ? Number(inRange[inRange.length - 1].blockTime || nowSec) : null;
    if (oldest != null) st.bfOldest = Math.min(st.bfOldest ?? nowSec, oldest);
    if (page.length < params.limit || inRange.length < page.length) { st.bfDone = true; break; }
  }

  // 3. GAPS set aside above, newest first, a page folded at a time. The public
  // lane no longer holds these, so they take the keyed lane's background share;
  // with it spent the row stands as read and the next run goes on.
  const retainFrom = nowSec - RETAIN_DAYS * 86400;
  for (let left = gapMax; left > 0 && st.gaps?.length;) {
    if (cut()) return { ...finish(), cut: true };
    const gap = st.gaps[st.gaps.length - 1];
    const limit = Math.min(SIG_PAGE, left);
    const page = (await call("getSignaturesForAddress", [st.ata, { limit, before: gap.before, until: gap.until }])) || [];
    const inRange = page.filter((s) => Number(s.blockTime || 0) >= retainFrom);
    const delta = {};
    try { if (!(await readTxs(inRange, delta))) return { ...finish(), cut: true }; }
    catch (e) { if (e?.backgroundBudgetSpent) break; throw e; }
    left -= Math.max(1, inRange.length);
    mergeHours(st.hours, delta);
    if (page.length < limit || inRange.length < page.length) { st.gaps.pop(); if (!st.gaps.length) delete st.gaps; continue; }
    gap.before = page[page.length - 1].signature;
    gap.to = Number(page[page.length - 1].blockTime) || gap.to;
  }
  return finish();
}

// A payTo's read, or `{ cut: true }` once the run's signal fires before it
// ends: a read stuck in a wait the signal does not reach cannot hold the run
// past its limit. The read left behind may still finish; its answer is dropped
// (its cursors are the payTo's own state, moved only by what it read).
const CUT_READ = Object.freeze({ cut: true });
function untilCut(read, signal) {
  if (!signal?.addEventListener) return read;
  if (signal.aborted) { Promise.resolve(read).catch(() => {}); return Promise.resolve(CUT_READ); }
  let onAbort;
  const cut = new Promise((res) => { onAbort = () => res(CUT_READ); signal.addEventListener("abort", onAbort, { once: true }); });
  const p = Promise.resolve(read);
  p.catch(() => {});
  return Promise.race([p, cut]).finally(() => signal.removeEventListener?.("abort", onAbort));
}
/**
 * One scan over `payTos`: Map(payTo -> Set(origins)). `readFn(payTo)` resolves
 * { credits, payers, truncated, rpcCalls }. A failed read is retried once,
 * then the previous row is kept marked stale (one hiccup never zeroes a
 * proven seller).
 */
export async function scanSolanaSellers(payTos, { readFn, concurrency = CONCURRENCY, now = Date.now(), previous = current.rows, maxPayTos = MAX_PAYTOS, windowHours = null, retryPauseMs = RETRY_PAUSE_MS, onRow = null, signal = null } = {}) {
  const prevBy = new Map((previous || []).map((r) => [r.payTo, r]));
  const all = [...payTos.entries()];
  // How many there WERE to scan, kept beside how many we read. Without it the
  // board can only say "600 scanned", which a reader takes for the population.
  const candidates = all.length;
  const list = all.slice(0, maxPayTos);
  const rows = [];
  let errors = 0, cursor = 0, rpcCalls = 0, txReads = 0, held = 0, aborted = false;
  const started = now;
  const worker = async () => {
    for (;;) {
      // The run's signal (src/board-refresh-slots.js) is read before each
      // payTo: a scan past its bound stops here, every row read so far has
      // moved its cursor, and the caller keeps the published board.
      if (signal?.aborted) { if (cursor < list.length) aborted = true; return; }
      // A yield point: a persist, an export or another scan waiting gets the
      // turn first (src/heavy-turns.js; a no-op outside a heavy run).
      if (cursor < list.length) await heavyCheckpoint({ signal });
      if (signal?.aborted) { if (cursor < list.length) aborted = true; return; }
      const entry = list[cursor++];
      if (!entry) return;
      const [payTo, origins] = entry;
      // The origins whose own 402 our crawl read this payTo from: the only
      // hosts a served row is named after (src/listing-text.js serveSellerRow).
      const verified = payTos.verified?.get?.(payTo);
      const verifiedOrigins = verified ? [...verified].sort() : [];
      try {
        let r;
        try { r = await untilCut(readFn(payTo), signal); }
        catch (e0) {
          // A read held for the background share is not retried at once (the
          // retry would only read the payTo's signatures again): the row is
          // kept as it was, marked stale, and the next scan reads it.
          if (e0?.backgroundBudgetSpent) { held++; throw e0; }
          // Past the run's bound a failed read is not retried: the scan stops.
          if (signal?.aborted) { aborted = true; return; }
          await new Promise((res) => setTimeout(res, retryPauseMs)); r = await untilCut(readFn(payTo), signal);
        }
        rpcCalls += Number(r?.rpcCalls) || 0;
        txReads += Number(r?.read) || 0;
        // A payTo whose read the signal stopped part-way (its last one
        // included) is not a finished row: the scan stops, the board stays.
        if (r?.cut) { aborted = true; return; }
        // `stale` is set EXPLICITLY on every row, including the happy path.
        // It used to appear only on the carried-over error branch below, so a
        // freshly read row carried no such key at all - which reads as "we do
        // not know" everywhere the field is projected rather than "this row is
        // current". Harmless while it was only a flag on a live page; not
        // harmless in the daily dataset, where the column landed 100% null on
        // its first recorded day (columnFill caught it) and would have been
        // null in every historical row after that, permanently, because a
        // snapshot of a past day cannot be rewritten.
        rows.push({ payTo, origins: [...origins].sort(), verifiedOrigins, credits: Number(r?.credits) || 0, payers: Number(r?.payers) || 0, truncated: !!r?.truncated, ...(r?.windows ? { windows: r.windows, backfilling: !!r.backfilling, coveredFrom: r.coveredFrom ? new Date(r.coveredFrom * 1000).toISOString() : null, skippedTx: Number(r.skipped) || 0 } : {}), ...(r?.behind > 0 ? { behind: Number(r.behind) } : {}), ...(r?.gaps > 0 ? { gaps: Number(r.gaps) } : {}), stale: false, at: Date.now() });
      } catch (e) {
        errors++;
        const prev = prevBy.get(payTo);
        if (prev) rows.push({ ...prev, origins: [...origins].sort(), verifiedOrigins, stale: true, error: String(e?.message || e).slice(0, 80) });
        else rows.push({ payTo, origins: [...origins].sort(), verifiedOrigins, credits: 0, payers: 0, truncated: false, stale: false, at: Date.now(), unreadable: true, error: String(e?.message || e).slice(0, 80) });
      }
      // After every row, read or not: the caller checkpoints the cursors.
      if (onRow) { try { onRow(rows.length, list.length); } catch { /* a checkpoint never fails the scan */ } }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  // A cut scan hands back the rows it finished, so the pass they belong to keeps them.
  if (aborted) return { aborted: true, read: rows.length, of: list.length, rows, durationMs: Date.now() - started, rpcCalls, txReads };
  return { at: Date.now(), rows, scanned: list.length, candidates, scanCap: maxPayTos, errors, heldForBudget: held, windowHours, durationMs: Date.now() - started, warm: false, rpcCalls, txReads };
}

// The payTos the board has seen paid, the evidence a Solana payee is served
// visibly by (src/payee-proof.js): a row read (not unreadable) whose inbound
// USDC in one published window reaches SOLANA_PAYEE_SHOWN_MIN_USD. Any inbound
// transfer is not enough: the credit rule counts a transfer from any other
// account, so a seller's second wallet makes one for a micro-dollar. An amount
// is the sound bar here because a payee written as a phrase in the base58
// alphabet is an address whose key nobody holds (a whole phrase cannot be
// ground for one), so every dollar sent to show it is burned for good; a
// count of distinct senders is not, since x402 payments on Solana reach a
// seller through a shared facilitator and real sellers read as one sender.
// A row with no published windows carries no amount and is not shown.
// Built once per board (the rows array is replaced on every publish).
export const SOLANA_PAYEE_SHOWN_MIN_USD = 1;
let settledPayTos = { rows: null, set: new Set() };
const rowSettled = (r) => !r?.unreadable && Object.values(r?.windows || {}).some((w) => (Number(w?.totalUsd) || 0) >= SOLANA_PAYEE_SHOWN_MIN_USD);
/** True when the board has seen `payTo` (a Solana address, case-exact) settle. */
export function solanaPayeeSettled(payTo) {
  if (typeof payTo !== "string" || !payTo) return false;
  const rows = current.rows || [];
  if (settledPayTos.rows !== rows) {
    const set = new Set();
    for (const r of rows) if (typeof r?.payTo === "string" && rowSettled(r)) set.add(r.payTo);
    settledPayTos = { rows, set };
  }
  return settledPayTos.set.has(payTo);
}

/** The board's own row of one payTo (its windows, and the flags that say whether they are whole), or null. */
export const solanaPayToRow = (payTo) => (current.rows || []).find((r) => r?.payTo === payTo) || null;

/** Evidence maps for the router: origin -> credits / payers (max across a seller's payTos). */
export function solanaEvidenceByOrigin(snapshot = current) {
  const settled = new Map(), payers = new Map();
  for (const r of snapshot.rows || []) {
    for (const o of r.origins || []) {
      const k = String(o).replace(/(?<!\/)\/+$/, "").toLowerCase();
      settled.set(k, Math.max(settled.get(k) || 0, r.credits || 0));
      payers.set(k, Math.max(payers.get(k) || 0, r.payers || 0));
    }
  }
  return { settled, payers };
}

/** A board row as served: a payTo the board never saw settle is a seller's
 *  own value, so it rides only in the row's sellerProvided envelope and the
 *  visible `payTo` is null (src/payee-proof.js, the rule every payee reader serves by). */
function servedSolanaRow(r) {
  if (rowSettled(r)) return r;
  const env = sellerProvided({ payees: [{ network: SOLANA_MAINNET, payTo: r.payTo }] });
  return { ...r, payTo: null, ...(env ? { sellerProvided: env } : {}) };
}
const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

export function getSolanaLeaderboardSnapshot({ self = null, now = Date.now(), window = "7d" } = {}) {
  const win = Object.hasOwn(SOLANA_WINDOWS, window) ? window : "7d";
  // Public rows carry counts and flags, never the RPC's own words (the
  // leaderboard-redaction rule: an error string on a public surface is a
  // provider detail at best and a key-bearing URL at worst). The selected
  // window's figures sit at the top level of each row under Base's names.
  // `inboundTransfers` is the name for what is counted: inbound USDC
  // transfers, not proven tool calls (there is no price match on this chain).
  // `callsSettled` stays beside it with the same value as a deprecated alias,
  // so no consumer of the live field breaks; `fieldNotes` says so.
  const withTransfers = (w) => (w ? { ...w, inboundTransfers: w.callsSettled } : w);
  const rows = rankSolanaRows((current.rows || []).map(({ error, ...r }) => {
    if (!r.windows) return { ...r, inboundTransfers: r.credits || 0, callsSettled: r.credits || 0 };
    const windows = Object.fromEntries(Object.entries(r.windows).map(([k, w]) => [k, withTransfers(w)]));
    return { ...r, windows, inboundTransfers: r.windows[win].callsSettled, callsSettled: r.windows[win].callsSettled, totalUsd: r.windows[win].totalUsd, uniqueBuyers: r.windows[win].uniqueBuyers };
  }), { self, window: win }).map(servedSolanaRow);
  const withWindows = rows.filter((r) => r.windows);
  return {
    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: "USDC",
    measure: "inbound USDC transfers into each seller's payTo, read from the chain: transfer count, USDC received and distinct buyers (the owner of the debited USDC account); self-funded transfers excluded; no price match, so a transfer may be a tool call or any other payment; no per-seller cap",
    fieldNotes: {
      inboundTransfers: "inbound USDC transfers into the payTo in the selected window",
      callsSettled: "deprecated alias of inboundTransfers (same value); these are transfers, not proven tool calls",
      totalUsd: "USDC received in the selected window",
      uniqueBuyers: "distinct wallets whose USDC paid in the selected window",
      behind: "new transfers of this row not read yet: its figures are a floor and no window is complete",
    },
    window: win,
    windows: Object.keys(SOLANA_WINDOWS),
    // A window is complete when every row's history reaches back past its
    // start. While a new payTo is backfilling, its row says so and this is false.
    windowComplete: withWindows.length > 0 && withWindows.every((r) => r.windows[win].complete),
    backfilling: withWindows.filter((r) => r.backfilling).length,
    windowHours: current.windowHours,
    scannedAt: current.at ? new Date(current.at).toISOString() : null,
    stale: !current.at || now - current.at > STALE_MS,
    warmStarted: !!current.warm,
    sellers: current.scanned,
    // ABSENCE HERE IS NOT EVIDENCE OF ABSENCE. The scan reads at most
    // MAX_PAYTOS payTos per cycle, so a seller past the cap is missing because
    // we never looked, not because nothing settled to them - and this board
    // PRIMES the router's proven-seller gate, so "not on the board" is the
    // reading that costs a seller routed volume. `sellers` is the scanned
    // count and was the only number here, which reads as the population. Same
    // shape as the 250-of-4,473 index page: the rows were right and the
    // contract was quiet.
    ...scanCoverage(current.candidates ?? current.scanned, current.scanned, current.scanCap ?? MAX_PAYTOS, "seller payTos"),
    errors: current.errors,
    // PayTos the last scan could not finish because the keyed lane's
    // background share was spent: their rows are the previous scan's, marked stale.
    heldLastScan: current.heldForBudget || 0,
    rpcCallsLastScan: current.rpcCalls || 0,
    txReadsLastScan: current.txReads || 0,
    active: rows.filter((r) => (r.inboundTransfers || 0) > 0).length,
    rows,
  };
}

// The board's JSON is built across turns, yielding once a turn has spent
// PERSIST_SLICE_MS. The whole body in one JSON.stringify held the loop for
// the size of every payTo's hourly buyer lists, at each checkpoint of a scan.
// A payTo's state is copied in one turn first (its hours and their buyer
// lists, a shallow copy), so its cursor and the totals that cursor moved are
// saved together even while the scan reads that payTo; the copy is then
// serialized an hour at a time.
export const PERSIST_SLICE_MS = 8;
const nextTurn = () => new Promise((r) => setImmediate(r));
/** The strings whose concatenation is the board's JSON (as JSON.parse reads it), built across turns. */
export async function solanaBoardJsonPieces(board, { sliceMs = PERSIST_SLICE_MS, clock = () => performance.now() } = {}) {
  const { state, ...top } = board || {};
  if (!state || typeof state !== "object" || Array.isArray(state)) return [JSON.stringify(board ?? null)];
  const head = JSON.stringify(top);
  const pieces = [head.length > 2 ? `${head.slice(0, -1)},"state":{` : `{"state":{`];
  let first = true, t0 = clock();
  const pace = async () => { if (clock() - t0 >= sliceMs) { await nextTurn(); t0 = clock(); } };
  for (const k of Object.keys(state)) {
    const st = state[k];
    const hours = st && typeof st === "object" && !Array.isArray(st) ? st.hours : undefined;
    if (!hours || typeof hours !== "object" || Array.isArray(hours)) {
      const j = JSON.stringify(st);
      if (j !== undefined) { pieces.push(`${first ? "" : ","}${JSON.stringify(k)}:${j}`); first = false; }
      await pace();
      continue;
    }
    // One turn: the copy this payTo is saved from.
    const { hours: _h, ...rest } = st;
    const restJson = JSON.stringify(rest);
    const copy = Object.entries(hours).map(([h, b]) => [h, b && typeof b === "object" && Array.isArray(b.f) ? { ...b, f: b.f.slice() } : b]);
    pieces.push(`${first ? "" : ","}${JSON.stringify(k)}:{"hours":{`);
    first = false;
    let firstHour = true;
    for (const [h, b] of copy) {
      const j = JSON.stringify(b);
      if (j !== undefined) { pieces.push(`${firstHour ? "" : ","}${JSON.stringify(h)}:${j}`); firstHour = false; }
      await pace();
    }
    pieces.push(restJson.length > 2 ? `},${restJson.slice(1)}` : "}}");
  }
  pieces.push("}}");
  return pieces;
}
// Saves land in call order: each waits for the one before it, so an older
// board built over more turns never lands after a newer one.
let saveChain = Promise.resolve(true);
function saveBoard(file) {
  const board = current;
  const run = saveChain.then(async () => docFor(file).saveSerialized(board, await solanaBoardJsonPieces(board))).then((r) => r === true, () => false);
  saveChain = run;
  return run;
}
/** Save the board and its cursors (serialized across turns). Resolves true once stored. */
export function persistSolanaLeaderboard(file = SOLANA_LB_CACHE_FILE) {
  // `stateAt` dates the cursors (a checkpoint moves them without a new
  // board), so a reader can tell the newest copy apart from an older one
  // that carries the same `at`.
  current.stateAt = Date.now();
  try { return saveBoard(file); } catch { return Promise.resolve(false); /* the next scan rebuilds */ }
}
/**
 * Save the cursors of the scan in progress (and the board as it stands):
 * every CHECKPOINT_MS from the scan, and once from the drain. Only while this
 * process still holds the scan's lease; a scan whose lease was lost keeps
 * reading but never overwrites the holder's progress. Returns false when
 * nothing is saved, else a promise that resolves once the save landed (the
 * drain waits on it; the scan does not).
 */
export function checkpointSolanaLeaderboard({ file = SOLANA_LB_CACHE_FILE } = {}) {
  if (!inFlight) return false;
  if (!leaseStillHeld(LEASE_NAME)) return false;
  current.stateAt = Date.now();
  try { return saveBoard(file); } catch { return false; }
}
export function loadPersistedSolanaLeaderboard(file = SOLANA_LB_CACHE_FILE) {
  const d = docFor(file);
  const apply = (j) => { if (j && Array.isArray(j.rows)) { current = { ...emptyBoard(), ...j, state: j.state || {}, warm: true }; return true; } return false; };
  if (d.backend === "pg") {
    // onLoad also runs when a failed load's background re-read lands; a scan
    // that finished meanwhile (current.at set) is newer and is kept.
    trackStoreReady(d.load(null, { onLoad: (j) => { if (!current.warm && !current.at && apply(j)) console.log(`[solana-leaderboard] warm-started ${current.rows.length} payTos from the state database`); } }));
    return false;
  }
  try { return apply(d.loadSync(null)); } catch { /* cold start */ }
  return false;
}
export function __setSolanaLeaderboardForTest(snap) { current = { ...current, ...snap }; }
export function __resetSolanaLeaderboardForTest() { current = emptyBoard(); inFlight = null; inFlightRun = null; cutLeasedRun = null; }
export function _stateForTest() { return current.state; }
export function _passForTest() { return current.pass ?? null; }

// THE RUN'S LIMIT. The scan's lease is taken for SOLANA_LB_LEASE_TTL_MS and
// renewed while the scan runs, so nothing ended a run that never finished: one
// was seen active for over two hours, named in every event-loop stall of that
// time. A run now stops at the lease's length (SOLANA_LB_RUN_MAX_MS) the way it
// stops at the board slots' bound: at its next payTo (and a payTo's read that
// does not end is left behind), the cursors its rows moved saved with the
// published board, so the next run takes up where it stopped, as the activity
// scans keep their state across scans.
export const SOLANA_LB_LEASE_TTL_MS = 30 * 60_000;
export const SOLANA_LB_RUN_MAX_MS = SOLANA_LB_LEASE_TTL_MS;
// A PASS SPANS RUNS. With one read at a time on the paced public lane, a pass
// over every payTo outgrew the run limit (2026-12-11: 815 payTos, every run
// cut after about 660): each cut run published nothing, so the board's
// snapshot stayed older than its slot and every boot (and its second pass)
// started again from the first payTo, re-reading the same 660 and never
// reaching the rest. A cut run now keeps the rows it finished in the open pass
// (`current.pass`, saved with the cursors); the next run reads only the payTos
// the pass has not read and publishes the whole board once none is left. A
// run cut at its limit with payTos left asks for a continuation after
// SOLANA_LB_CONTINUE_AFTER_MS (src/board-refresh-slots.js), so a pass ends
// within the slot instead of at the next one. A pass older than
// SOLANA_LB_PASS_MAX_AGE_MS is dropped and a new one starts.
export const SOLANA_LB_PASS_MAX_AGE_MS = 12 * 3_600_000;
export const SOLANA_LB_CONTINUE_AFTER_MS = 30 * 60_000;
// A FOLLOW-UP PASS. A published board can carry payTos still behind (see ONE
// BUSY PAYTO). Its other rows stand as an open pass marked `follow`, so the
// continuation reads only the payTos behind and publishes the board again with
// its own scan time. A slot's run starts a full pass over everything instead.
const followRows = (rows) => (rows || []).filter((r) => !(r.behind > 0) && !(r.gaps > 0));
const isFollow = (b) => b?.pass?.follow === true;
/** The open pass's rows by payTo, or null when there is none to resume. */
function openPassRows(now = Date.now(), fullPass = false) {
  const p = current.pass;
  if (fullPass && p?.follow) return null;
  if (!p || typeof p !== "object" || !Array.isArray(p.rows) || !(Number(p.startedAt) > 0) || now - Number(p.startedAt) >= SOLANA_LB_PASS_MAX_AGE_MS) return null;
  return new Map(p.rows.filter((r) => r && typeof r.payTo === "string").map((r) => [r.payTo, r]));
}
/** Rebuild: list payTos, scan incrementally against the persisted per-payTo state, prime the gate, persist. Deduped in flight. */
const refreshSolanaLeaderboardLeased = leased(LEASE_NAME, { ttlMs: SOLANA_LB_LEASE_TTL_MS, failOpen: true }, refreshSolanaLeaderboardUnleased);
// The container without the lease skips the scan; it adopts the board the
// other container saved (when newer) and primes its own gate from it, so both
// containers hold the same evidence.
//
// The lease serializes scans; it does not share them: a tick that landed
// after the other container's scan had ended held the lease and read every
// payTo's signatures again, so two containers scanned twice per interval,
// and every boot kick scanned however fresh the saved board was. A tick now
// first takes the saved board when its finished scan (`at`) is at least as
// new as ours and younger than `peerFreshMs` (half the interval), and scans
// only otherwise. The check is made under the lease, from the one read of the
// stored board each run start makes (it used to read the whole board up to
// three times, each parsed in one turn). The cursors in the store keep the
// next scan incremental. Without a state database nothing changes.
export async function refreshSolanaLeaderboard(opts = {}) {
  const peerFreshMs = Number.isFinite(opts.peerFreshMs) ? opts.peerFreshMs : REFRESH_MS / 2;
  // A scan whose signal fired is winding down, not current: wait for it to
  // stop, then rebuild afresh from the cursors it kept. Without the wait the
  // lease reads busy and the cut-short scan stood in for this run.
  // This run's own signal ends the wait (a cut run that never settles).
  // The wait ends when the cut run's lease is given back too (its leased
  // call settles after the release), so this run never finds it held.
  for (;;) {
    const cut = inFlight && inFlightRun?.cut ? inFlight : cutLeasedRun;
    if (!cut) break;
    if (!(await windDownUnlessAborted(cut, opts.signal))) return { aborted: true };
  }
  const leasedRun = refreshSolanaLeaderboardLeased({ ...opts, peerFreshMs });
  const sig = opts.signal;
  if (sig?.addEventListener) {
    const onCut = () => { cutLeasedRun = leasedRun; };
    if (sig.aborted) onCut(); else sig.addEventListener("abort", onCut, { once: true });
    leasedRun.finally(() => { sig.removeEventListener?.("abort", onCut); if (cutLeasedRun === leasedRun) cutLeasedRun = null; }).catch(() => {});
  }
  const r = await leasedRun;
  if (r && r.skipped) await adoptPeerSolanaLeaderboard({ prime: opts.prime }).catch(() => {});
  return r;
}
/**
 * Take the stored board and cursors when they are newer than ours: the other
 * container's finished scan, or a checkpoint of a scan a restart cut off.
 * Never while this process is scanning (its cursors are the live ones).
 */
export async function adoptPeerSolanaLeaderboard(opts = {}) {
  if (inFlight) return false;
  return adoptStoredSolanaLeaderboard(opts);
}
// The stored board's JSON is read as text and parsed across turns: its
// top-level fields whole, its `state` one payTo at a time, yielding once a
// turn has spent PERSIST_SLICE_MS. One JSON.parse of the whole body held the
// loop for every payTo's hourly buyer lists. Text that is not the shape
// expected is parsed whole (it throws when it is not JSON).
const isWs = (c) => c === 32 || c === 10 || c === 13 || c === 9;
const skipWs = (t, i) => { while (i < t.length && isWs(t.charCodeAt(i))) i++; return i; };
function stringEnd(t, i) {
  for (let j = i + 1; ;) {
    const q = t.indexOf('"', j);
    if (q < 0) return -1;
    let b = 0;
    for (let k = q - 1; t.charCodeAt(k) === 92; k--) b++;
    if (b % 2 === 0) return q + 1;
    j = q + 1;
  }
}
function valueEnd(t, i) {
  const c = t.charCodeAt(i);
  if (c === 34) return stringEnd(t, i);
  if (c === 123 || c === 91) {
    let depth = 0;
    for (let j = i; j < t.length; j++) {
      const d = t.charCodeAt(j);
      if (d === 34) { j = stringEnd(t, j) - 1; if (j < 0) return -1; }
      else if (d === 123 || d === 91) depth++;
      else if ((d === 125 || d === 93) && --depth === 0) return j + 1;
    }
    return -1;
  }
  let j = i;
  while (j < t.length) { const d = t.charCodeAt(j); if (d === 44 || d === 125 || d === 93 || isWs(d)) break; j++; }
  return j > i ? j : -1;
}
const setOwn = (o, k, v) => Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true });
/** JSON.parse of a stored board, across turns. */
export async function parseSolanaBoardJson(text, { sliceMs = PERSIST_SLICE_MS, clock = () => performance.now() } = {}) {
  const whole = () => JSON.parse(text);
  if (typeof text !== "string") return whole();
  let t0 = clock();
  const pace = async () => { if (clock() - t0 >= sliceMs) { await nextTurn(); t0 = clock(); } };
  // The members of the object at `i` into `into`; each value parsed by `each`. Returns the index after it, or -1.
  const members = async (i, into, each) => {
    i = skipWs(text, i + 1);
    if (text.charCodeAt(i) === 125) return i + 1;
    for (;;) {
      if (text.charCodeAt(i) !== 34) return -1;
      const ke = stringEnd(text, i);
      if (ke < 0) return -1;
      const key = JSON.parse(text.slice(i, ke));
      i = skipWs(text, ke);
      if (text.charCodeAt(i) !== 58) return -1;
      i = skipWs(text, i + 1);
      const end = await each(key, i);
      if (end < 0) return -1;
      i = skipWs(text, end);
      const c = text.charCodeAt(i);
      if (c === 44) { i = skipWs(text, i + 1); continue; }
      return c === 125 ? i + 1 : -1;
    }
  };
  const one = (into) => async (key, i) => {
    const e = valueEnd(text, i);
    if (e < 0) return -1;
    setOwn(into, key, JSON.parse(text.slice(i, e)));
    await pace();
    return e;
  };
  const start = skipWs(text, 0);
  if (text.charCodeAt(start) !== 123) return whole();
  const out = {};
  const end = await members(start, out, async (key, i) => {
    if (key !== "state" || text.charCodeAt(i) !== 123) return one(out)(key, i);
    const state = {};
    const e = await members(i, state, one(state));
    if (e >= 0) setOwn(out, key, state);
    return e;
  });
  if (end < 0 || skipWs(text, end) !== text.length) return whole();
  return out;
}
let storedReads = 0;
/** Reads of the stored board this process made (for the test). */
export const __storedBoardReads = () => storedReads;
async function readStoredSolanaLeaderboard(file = SOLANA_LB_CACHE_FILE) {
  storedReads++;
  const r = await docFor(file).readText({ quiet: true });
  if (!r?.ok || !r.exists) return null;
  const j = r.text != null ? await parseSolanaBoardJson(r.text) : r.body;
  return j && Array.isArray(j.rows) ? j : null;
}
function applyStoredSolanaLeaderboard(j, prime) {
  current = { ...emptyBoard(), ...j, state: j.state || {}, warm: true };
  if (typeof prime === "function") for (const row of current.rows) if (!row.unreadable && !row.stale) { try { prime(row.payTo, row.credits); } catch { /* priming is a nicety */ } }
}
async function adoptStoredSolanaLeaderboard({ prime, file = SOLANA_LB_CACHE_FILE } = {}) {
  return adoptStoredBody(await readStoredSolanaLeaderboard(file), prime);
}
/** Take `j` (a stored board already read) when it is newer than ours. */
function adoptStoredBody(j, prime) {
  if (!j) return false;
  const ours = Math.max(Number(current.stateAt) || 0, Number(current.at) || 0);
  const theirs = Math.max(Number(j.stateAt) || 0, Number(j.at) || 0);
  if (!(theirs > ours)) return false;
  applyStoredSolanaLeaderboard(j, prime);
  return true;
}
/**
 * True when the stored board is this tick's answer: its finished scan is at
 * least as new as ours (an older one is never taken over a newer one held)
 * and younger than `peerFreshMs`. Taken when newer; the scan is skipped.
 */
function adoptFreshStoredBody(j, { prime, peerFreshMs, now = Date.now(), file = SOLANA_LB_CACHE_FILE } = {}) {
  if (!(peerFreshMs > 0) || docFor(file).backend !== "pg") return false;
  if (isFollow(j)) return false; // payTos are still behind: there is work to do
  const at = Number(j?.at) || 0, ours = Number(current.at) || 0;
  if (!(at > 0 && now - at < peerFreshMs) || at < ours) return false;
  if (at > ours) applyStoredSolanaLeaderboard(j, prime);
  return true;
}
async function refreshSolanaLeaderboardUnleased({ listPayTos, rpc, creditFromTx, readFn = null, prime, windowHours = 168, checkpointMs = CHECKPOINT_MS, peerFreshMs = 0, signal: outerSignal = null, runMaxMs = SOLANA_LB_RUN_MAX_MS, fullPass = false } = {}) {
  if (inFlight) return inFlight;
  // The run's own limit beside the caller's signal (see SOLANA_LB_RUN_MAX_MS).
  const limit = new AbortController();
  const limitTimer = setTimeout(() => limit.abort(), Math.max(0, Number(runMaxMs) || SOLANA_LB_RUN_MAX_MS));
  limitTimer.unref?.();
  const signal = outerSignal ? AbortSignal.any([outerSignal, limit.signal]) : limit.signal;
  const run = { cut: !!signal?.aborted };
  let budgetRef = null;
  const onAbort = () => {
    run.cut = true;
    // A payTo's backfill stops at its next page, as when the budget runs out.
    if (budgetRef) budgetRef.left = 0;
  };
  signal?.addEventListener?.("abort", onAbort, { once: true });
  inFlightRun = run;
  // The scan takes its turn among the heavy runs (src/heavy-turns.js) and
  // gives way before each payTo while another kind waits.
  inFlight = runHeavy("solana-board", async () => {
    try {
      // Start from the newest cursors in the store: a restart lands this
      // container on the board it loaded at boot, which a checkpoint of the
      // scan the restart cut off (ours or the other container's) can postdate.
      // One read of the store per run start serves both checks.
      const stored = await readStoredSolanaLeaderboard().catch(() => null);
      adoptStoredBody(stored, prime);
      // A scan that ended while the lease was taken: nothing to read.
      if (adoptFreshStoredBody(stored, { prime, peerFreshMs })) return { adopted: true };
      const payTos = await listPayTos();
      const state = (current.state ||= {});
      const budget = { left: run.cut ? 0 : BACKFILL_TX_PER_CYCLE };
      budgetRef = budget;
      // Unique across restarts too: a stuck record is persisted with the scan
      // it last failed in, and a new process must not read its own first
      // scan as that one.
      const scanId = `${Date.now()}.${++scanSeq}`;
      const read = readFn || ((payTo) => readPayToIncremental(payTo, (state[payTo] ||= {}), { rpc, creditFromTx, windowMs: windowHours * 3600_000, budget, scanId, signal }));
      let lastCheckpoint = Date.now();
      const onRow = () => {
        if (Date.now() - lastCheckpoint < checkpointMs) return;
        lastCheckpoint = Date.now();
        checkpointSolanaLeaderboard();
      };
      // The open pass (see A PASS SPANS RUNS): its rows for payTos still
      // listed stand, and this run reads only the others.
      const passRows = openPassRows(Date.now(), fullPass);
      const follow = !!passRows && isFollow(current);
      const passStartedAt = passRows ? Number(current.pass.startedAt) : Date.now();
      const kept = [];
      let toRead = payTos;
      if (passRows) {
        toRead = new Map();
        for (const [p, o] of payTos) { const r = passRows.get(p); if (r) kept.push(r); else toRead.set(p, o); }
        if (payTos.verified) toRead.verified = payTos.verified;
      }
      const next = await scanSolanaSellers(toRead, { readFn: read, windowHours, onRow, signal });
      if (next.aborted) {
        // Cut short at its bound: the published board stays as it was; the
        // rows this run finished join the open pass, saved with the cursors
        // they moved, so the next run reads only what the pass has not.
        current.pass = { startedAt: passStartedAt, runs: (passRows ? Number(current.pass?.runs) || 1 : 0) + 1, rows: [...kept, ...(next.rows || [])], ...(follow ? { follow: true } : {}) };
        await checkpointSolanaLeaderboard();
        const atLimit = limit.signal.aborted && !outerSignal?.aborted;
        const left = Math.max(0, payTos.size - current.pass.rows.length);
        console.warn(`[solana-leaderboard] scan stopped at ${atLimit ? `its run limit (${Math.round(runMaxMs / 60_000)} min, the lease's length)` : "its bound"} after ${next.read} of ${next.of} payTos (pass: ${current.pass.rows.length} of ${payTos.size} read, ${left} left): board kept, cursors and pass saved`);
        return atLimit ? { aborted: true, limit: "run", remaining: left, ...(left > 0 ? { continueAfterMs: SOLANA_LB_CONTINUE_AFTER_MS } : {}) } : { aborted: true, remaining: left };
      }
      if (kept.length) {
        // The pass's earlier runs' rows, in the listed order, then counted whole.
        const by = new Map([...kept, ...next.rows].map((r) => [r.payTo, r]));
        next.rows = [...payTos.keys()].map((p) => by.get(p)).filter(Boolean);
        next.scanned = next.rows.length;
        next.candidates = payTos.size;
      }
      // A follow-up read only the payTos that were behind: the board is as old
      // as its full scan.
      if (follow && Number(current.at) > 0) next.at = current.at;
      // Forget state for payTos no longer listed (bounded memory).
      for (const k of Object.keys(state)) if (!payTos.has(k)) delete state[k];
      if (!leaseStillHeld(LEASE_NAME)) {
        // Another container took the scan over; its cursors are the ones in
        // the store. This board is served here but not written over them.
        current = { ...next, state, stateAt: current.stateAt };
        console.warn(`[solana-leaderboard] scanned ${next.scanned} payTos after the lease was lost: board kept here, cursors not saved`);
        return;
      }
      current = { ...next, state };
      const behindRows = next.rows.length - followRows(next.rows).length;
      if (behindRows) current.pass = { startedAt: passStartedAt, runs: 1, rows: followRows(next.rows), follow: true };
      if (typeof prime === "function") for (const r of next.rows) if (!r.unreadable && !r.stale) { try { prime(r.payTo, r.credits); } catch { /* priming is a nicety */ } }
      await persistSolanaLeaderboard();
      console.log(`[solana-leaderboard] scanned ${next.scanned} payTos${kept.length ? ` (${kept.length} read by the pass's earlier runs)` : ""} in ${next.durationMs}ms with ${next.rpcCalls} RPC calls, ${next.txReads} tx reads: ${next.rows.filter((r) => r.credits > 0).length} active, ${next.errors} unreadable${behindRows ? `, ${behindRows} still behind (read again in ${Math.round(SOLANA_LB_CONTINUE_AFTER_MS / 60_000)} min)` : ""}`);
      if (behindRows) return { behind: behindRows, continueAfterMs: SOLANA_LB_CONTINUE_AFTER_MS };
    } catch (e) {
      console.warn(`[solana-leaderboard] rebuild failed (previous board kept): ${String(e?.message || e).slice(0, 120)}`);
    } finally { clearTimeout(limitTimer); inFlight = null; inFlightRun = null; signal?.removeEventListener?.("abort", onAbort); }
  });
  return inFlight;
}

export function startSolanaLeaderboard({ listPayTos, rpc, creditFromTx, prime, windowHours = 168, delayMs = 180_000 } = {}) {
  if (!solanaLeaderboardEnabled()) { console.log("[solana-leaderboard] disabled (SOLANA_LEADERBOARD=off)"); return; }
  if (loadPersistedSolanaLeaderboard()) console.log(`[solana-leaderboard] warm-started ${current.rows.length} payTos from ${SOLANA_LB_CACHE_FILE}`);
  const run = () => refreshSolanaLeaderboard({ listPayTos, rpc, creditFromTx, prime, windowHours });
  // The slots (src/board-refresh-slots.js) unless SOLANA_LB_REFRESH_MS names
  // an interval: fixed hours, one board at a time, and a boot rebuilds only a
  // board with no scan since its last slot (the second pass follows such a
  // boot rebuild, for payTos the index learned late).
  if (!(Number(process.env.SOLANA_LB_REFRESH_MS) > 0)) {
    if (slotSchedule) return;
    slotSchedule = scheduleBoardRefresh({
      board: "solana",
      run: ({ slot, signal }) => refreshSolanaLeaderboard({ listPayTos, rpc, creditFromTx, prime, windowHours, signal, ...(slot ? { peerFreshMs: SLOT_PEER_FRESH_MS, fullPass: true } : {}) }),
      // With payTos still behind, a boot goes on with them.
      snapshotAt: () => (isFollow(current) ? 0 : Number(current.at) || 0),
      bootDelayMs: delayMs,
      secondKickMs: 12 * 60_000,
    });
    return;
  }
  kick = setTimeout(run, delayMs); kick.unref?.();
  kick2 = setTimeout(run, delayMs + 12 * 60_000); kick2.unref?.();
  timer = setInterval(run, REFRESH_MS); timer.unref?.();
}

// Operator heap read (/__operator/heap.json `stores`).
registerMemoryStore("solana-leaderboard.current", () => current, { note: "Solana leaderboard" });

// Solana HISTORY reads: getTransaction by signature, public RPC first.
//
// A transaction read by signature is immutable once finalized, so any node
// that holds it answers it identically. The keyed provider is the scarce lane
// (it meters every call); the public mainnet RPC is free but rate-limited per
// IP. This module puts the public lane first for these reads and keeps the
// keyed lane behind it, the same split `cheapRpcs` makes for the EVM rails.
//
// Rules, each one tested in scripts/test-solana-history-rpc.js:
//   * A public lane that errors, times out, rate-limits (HTTP 429, JSON-RPC
//     429 / -32429, "too many requests") or answers NULL falls through to the
//     next lane. A public node may have pruned a transaction or not indexed it
//     yet, so its null is never taken as "no such transaction".
//   * Null is authoritative only from a keyed lane. When a keyed lane exists
//     and every keyed lane fails, the read THROWS (the caller's batch fails and
//     retries, exactly as it would with the keyed lane alone), never a null.
//     With no keyed lane configured (a local run), a null is returned as before.
//   * Public lanes are paced (requests per second per lane, shared by every
//     caller in the process). A read that would wait longer than `maxWaitMs`
//     for its slot skips the lane instead. A rate limit or a timeout cools the
//     lane with exponential backoff (honoring Retry-After), so a busy public
//     node is skipped rather than hammered.
//   * A public node keeps a bounded stretch of history (PublicNode about 34
//     hours, measured 2026-12-17) and answers null for anything older. When the
//     keyed lane then serves a transaction the public lane was null for, its
//     age is kept as that lane's limit, and a read whose caller gives the
//     transaction's time (`blockTime`) skips the lane past it, with no wait for
//     a slot. The limit is forgotten after PRUNED_RECHECK_MS, so a lane that
//     keeps more again is used again.
//   * A getTransaction read answers a trimmed record (`trimTransaction`: the
//     block time and the token balance rows every reader uses), the same
//     shape from a lane and from the cache. Non-null records are cached by
//     signature (bounded LRU), so a surface that re-reads the same recent
//     transactions every few minutes reads each once.
//   * A caller with a visitor waiting on it passes `keyedFirst` (the keyed
//     lane first, no queueing for a public slot); a background caller passes
//     `maxWaitMs: 0` (public when its slot is open now, keyed otherwise).
//     Every read counts, per caller and by the reason the keyed lane got it
//     (`solanaHistoryStatus({ full: true })`), and feeds the status word.
//   * A caller with nobody waiting on it (the activity scans and the Solana
//     board) passes `background`: the public lane first,
//     queued for its slot (`SOLANA_HISTORY_BACKGROUND_MAX_WAIT_MS`), and the
//     keyed lane only as a fallback that takes a unit of the day's background
//     share of the keyed provider's ceiling (`history-background` in
//     src/upstream-hard-caps.js, `SOLANA_HISTORY_BACKGROUND_KEYED_DAILY_MAX`,
//     counted in the shared store). With the share spent the keyed lane is
//     not tried: the read throws with `backgroundBudgetSpent` set, the caller
//     keeps what it holds and says how old that is, and the read is left out
//     of the status word (a spent share is the budget working, not a lane
//     failing).
//
// Lane order (SOLANA_HISTORY_ALCHEMY_FIRST=on restores keyed-first):
//   1. SOLANA_HISTORY_PUBLIC_RPCS (default: PublicNode's public Solana RPC,
//      whose terms permit commercial use; src/rpc-terms.js),
//   2. the keyed lanes: SOLANA_RPCS entries on alchemy.com, plus SOLANA_RPC_URL
//      when it is set to anything other than a public lane,
//   3. the remaining SOLANA_RPCS entries (fallback only).
import { PUBLICNODE_RPCS, defaultSolanaRpcs } from "./rpc-terms.js";
import { readJsonCapped, RPC_SCAN_MAX_BYTES } from "./capped-body.js";
import { redactSecrets } from "./tools/redact.js";
import { registerMemoryStore } from "./memory-stores.js";
import { positiveNum as num } from "./env-num.js";
import { hardCapNameForHost, takeHardCapShare, hardCapShareStatus } from "./upstream-hard-caps.js";
import { egressCaller } from "./upstream-call-days.js";

/** The share of the keyed provider's daily ceiling that background reads may use. */
export const BACKGROUND_SHARE = "history-background";

const PUBLIC_MAINNET = PUBLICNODE_RPCS.solana;

// The shared Solana JSON-RPC list (revenue-live re-exports it). Keyed first for
// live head reads: the balance read timed out against the rate-limited public
// RPCs from the datacenter, so the token account reads and friends stay on it.
//
// An owner's token accounts (2026-12-25): Agave 4.5 marks getTokenAccountsByOwner
// deprecated, with getProgramAccounts, getTokenAccountsByDelegate,
// getTokenLargestAccounts, getLargestAccounts and getSupply, and Agave 5.0
// removes them from the validator; the release notes name no successor method
// and point clients at an indexer. Every site reads through
// src/solana-token-accounts.js: the scan while a lane serves it, and for a
// mint-filtered read on a lane that does not (the permitted public lane, on
// 4.5.2, already answers it with a refusal), a getAccountInfo of the owner's
// associated account. tools/wallet-balances-rpc.js reads by program id (the
// whole SPL portfolio) and needs an indexed read once no lane serves the scan.
export const SOLANA_RPCS = (process.env.SOLANA_RPCS || defaultSolanaRpcs().join(",")).split(",").map((s) => s.trim()).filter(Boolean);

const list = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
const isKeyedUrl = (u) => /alchemy\.com/i.test(u);
const onFlag = (v) => /^(1|on|true|yes)$/i.test(String(v || "").trim());

/** Label for a lane: a host, never a path (a keyed URL carries its key in the path). */
export function laneLabel(url) {
  try {
    const host = new URL(url).host;
    return isKeyedUrl(url) ? "alchemy" : host;
  } catch { return "rpc"; }
}

/** The history lanes in the order they are tried. Read per call so env changes in tests apply. */
export function solanaHistoryLanes(env = process.env) {
  const rpcs = env.SOLANA_RPCS ? list(env.SOLANA_RPCS) : SOLANA_RPCS;
  const publicFirst = env.SOLANA_HISTORY_PUBLIC_RPCS != null ? list(env.SOLANA_HISTORY_PUBLIC_RPCS) : [PUBLIC_MAINNET];
  const pub = new Set(publicFirst);
  const keyed = [];
  for (const u of rpcs) if (isKeyedUrl(u) && !keyed.includes(u)) keyed.push(u);
  const primary = String(env.SOLANA_RPC_URL || "").trim();
  // SOLANA_RPC_URL is the lane the leaderboard used alone before this module;
  // it counts as keyed unless it is one of the listed unkeyed endpoints.
  if (primary && !pub.has(primary) && !keyed.includes(primary) && (isKeyedUrl(primary) || !rpcs.includes(primary))) keyed.push(primary);
  const rest = rpcs.filter((u) => !pub.has(u) && !keyed.includes(u));
  const lanes = [
    ...publicFirst.map((url) => ({ url, keyed: false })),
    ...keyed.map((url) => ({ url, keyed: true })),
    ...rest.map((url) => ({ url, keyed: false })),
  ];
  if (onFlag(env.SOLANA_HISTORY_ALCHEMY_FIRST)) {
    // Rollback: keyed first, then every other lane in its SOLANA_RPCS order.
    return [...lanes.filter((l) => l.keyed), ...lanes.filter((l) => !l.keyed)];
  }
  return lanes;
}

// ---- per-lane state: pacing, cooldown, counters ---------------------------
const laneState = new Map();   // url -> { nextAt, coolUntil, strikes }
const counters = new Map();    // label -> { served, nulls, rateLimited, failed, skipped, keyed }
const callers = new Map();     // caller -> { public, keyed, none, held, cacheHits, keyedBecause }
let cacheHits = 0, allFailed = 0, heldForBudget = 0, startedAt = Date.now();
const recent = [];             // last outcomes: "public" | "keyed" | "none"
const RECENT_MAX = 200;
// Why the keyed lane got a read: the caller asked for it first, or what the
// first public lane did with the read before the keyed lane served it.
const KEYED_REASONS = ["keyedFirst", "paced", "cooling", "rateLimited", "timeout", "error", "null", "pruned", "noPublicLane"];

const stateOf = (url) => { let s = laneState.get(url); if (!s) { s = { nextAt: 0, coolUntil: 0, strikes: 0 }; laneState.set(url, s); } return s; };
const countOf = (lane) => {
  const k = laneLabel(lane.url);
  let c = counters.get(k);
  if (!c) { c = { served: 0, nulls: 0, rateLimited: 0, failed: 0, skipped: 0, keyed: lane.keyed }; counters.set(k, c); }
  return c;
};
const newTally = () => ({ public: 0, keyed: 0, none: 0, held: 0, cacheHits: 0, keyedBecause: Object.fromEntries(KEYED_REASONS.map((r) => [r, 0])) });
const tallyOf = (caller) => {
  let t = callers.get(caller);
  if (!t) { t = newTally(); callers.set(caller, t); }
  return t;
};
// A null for a transaction younger than this says the node has not indexed it
// yet, never that it was dropped.
const PRUNED_MIN_AGE_MS = 6 * 3_600_000;
export const PRUNED_RECHECK_MS = 6 * 3_600_000;
/** Note that `st`'s lane was null for a transaction of this age that another lane serves. */
function notePruned(st, ageMs, now) {
  if (!(ageMs >= PRUNED_MIN_AGE_MS)) return;
  if (!(st.keepsUntil > now)) { st.keepsMs = ageMs; st.keepsUntil = now + PRUNED_RECHECK_MS; } else if (ageMs < st.keepsMs) st.keepsMs = ageMs;
}
const noteOutcome = (o) => { recent.push(o); if (recent.length > RECENT_MAX) recent.shift(); };

function cool(st, baseMs, retryAfterMs = 0) {
  st.strikes = Math.min(st.strikes + 1, 8);
  const backoff = Math.min(120_000, baseMs * 2 ** (st.strikes - 1));
  st.coolUntil = Date.now() + Math.min(300_000, Math.max(backoff, retryAfterMs));
}

// The record a getTransaction read answers and the cache holds: the fields the
// history readers use (the credit rule in solana-buyer.js, the USDC delta and
// payer helpers in scripts/revenue-scan-solana.js, parseSolanaTransfer in
// revenue-live.js), the same shape from a lane and from the cache. The full
// jsonParsed transaction also carries the instructions, account keys and log
// lines, several times this size. A reader that needs another field adds it
// here. About 2 KB per cached entry at six balance rows (key, Map slot and
// record, measured 2026-10-20 on flat strings the way r.json() makes them).
const trimBalance = (b) => (b && typeof b === "object")
  ? { accountIndex: b.accountIndex, mint: b.mint, owner: b.owner, uiTokenAmount: (b.uiTokenAmount && typeof b.uiTokenAmount === "object") ? { amount: b.uiTokenAmount.amount, uiAmount: b.uiTokenAmount.uiAmount } : b.uiTokenAmount }
  : b;
export function trimTransaction(tx) {
  if (!tx || typeof tx !== "object") return tx;
  const m = tx.meta;
  const meta = (m && typeof m === "object")
    ? { err: m.err ?? null, preTokenBalances: Array.isArray(m.preTokenBalances) ? m.preTokenBalances.map(trimBalance) : [], postTokenBalances: Array.isArray(m.postTokenBalances) ? m.postTokenBalances.map(trimBalance) : [] }
    : (m ?? null);
  return { blockTime: tx.blockTime ?? null, meta };
}

// A getTransaction answer without its meta or its token balance lists (a node
// that lost or never kept them) says nothing about what was paid. It reads as
// "no answer": the next lane is asked, it is never cached, and a caller gets
// null, never a transaction that moved no money.
const lacksBalances = (tx) => !Array.isArray(tx?.meta?.preTokenBalances) || !Array.isArray(tx.meta.postTokenBalances);

// Bounded LRU of non-null records by signature (finalized = immutable).
// Default 2,048 entries: under 4 MB at six balance rows per transaction. That
// holds the activity refreshes and the revenue card between two board scans,
// so a wallet's window is read from a lane once per cache lifetime, not once
// per refresh. SOLANA_HISTORY_CACHE overrides the count (0 disables).
const CACHE_DEFAULT = 2048;
const cacheMaxOf = (env) => (env.SOLANA_HISTORY_CACHE != null ? Math.max(0, Number(env.SOLANA_HISTORY_CACHE) || 0) : CACHE_DEFAULT);
const cache = new Map();
// Keyed by signature and encoding. The transaction version a caller says it
// supports is not part of the key: the record kept is the same for every
// version (see TX_VERSION_RE below), so the board and the activity scans,
// which ask with different versions, share one entry per transaction.
const cacheKey = (method, params) => (method === "getTransaction" && typeof params?.[0] === "string") ? `${params[0]}|${String(params[1]?.encoding || "")}` : null;
function cacheGet(k) { if (!k || !cache.has(k)) return undefined; const v = cache.get(k); cache.delete(k); cache.set(k, v); return v; }
function cachePut(k, v, max) {
  if (!k || v == null || max <= 0) return;
  cache.set(k, v);
  while (cache.size > max) cache.delete(cache.keys().next().value);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RATE_LIMIT_RE = /too many requests|rate.?limit/i;
const isRateLimitError = (e) => e && (e.code === 429 || e.code === -32429 || RATE_LIMIT_RE.test(String(e.message || "")));
// A node refuses a transaction newer than the version the caller said it
// supports, and names the version to ask for. The answer is read once more
// with that version (the parsed form a caller reads is the same for every
// version), and the lane remembers it for its later reads.
const TX_VERSION_RE = /Transaction version \((\d+)\) is not supported/i;
const txVersionOf = (params) => Number(params?.[1]?.maxSupportedTransactionVersion ?? -1);
const withTxVersion = (params, v) => [params[0], { ...(params[1] || {}), maxSupportedTransactionVersion: v }];

async function postOnce(url, method, params, timeoutMs, fetchImpl, caller = "other") {
  // The call is counted under this reader's own caller (src/upstream-call-days.js).
  const r = await egressCaller(`solana-history:${caller}`, () => fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  }));
  if (r.status === 429) {
    const ra = Number(r.headers?.get?.("retry-after"));
    return { kind: "rateLimited", retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : 0 };
  }
  let j = null;
  try { j = await readJsonCapped(r, RPC_SCAN_MAX_BYTES, { background: true }); } catch { /* fall through as a failure */ }
  if (!r.ok && !j) return { kind: "failed", why: `HTTP ${r.status}` };
  if (j?.error) return isRateLimitError(j.error) ? { kind: "rateLimited", retryAfterMs: 0 } : { kind: "failed", why: String(j.error.message || j.error.code).slice(0, 80) };
  if (!j || j.result === undefined) return { kind: "failed", why: `HTTP ${r.status}` };
  return j.result === null ? { kind: "null" } : { kind: "ok", result: j.result };
}

/**
 * One history read across the lanes. Options:
 *   timeoutMs        per-call deadline on a keyed lane (default 6000)
 *   publicTimeoutMs  per-call deadline on a public lane (SOLANA_HISTORY_PUBLIC_TIMEOUT_MS, default 4000)
 *   maxWaitMs        longest a read queues for a public lane's pacing slot before skipping it
 *                    (SOLANA_HISTORY_PUBLIC_MAX_WAIT_MS, default 10000; 0 = never wait)
 *   keyedFirst       the keyed lane first and no queueing (a visitor is waiting on the answer)
 *   background       nobody waits on the answer: public first and queued for its slot, the keyed
 *                    lane only under the day's background share (see the header); wins over keyedFirst
 *   caller           label for the per-caller counts (default "other")
 *   blockTime        the transaction's time in unix seconds, when the caller knows it: a public
 *                    lane known not to keep history that old is skipped
 *   lanes, fetchImpl test seams
 */
export async function solanaHistoryRead(method, params, opts = {}) {
  const env = process.env;
  // keyedFirst: a caller with a visitor waiting on it (the revenue card, a
  // cold activity scan) keeps the keyed lane first and never queues for a
  // public slot; it still shares the cache, the fallbacks and the counters,
  // and its reads feed the status word like any other (they were served keyed).
  const background = !!opts.background;
  const keyedFirst = !!opts.keyedFirst && !background;
  const ordered = opts.lanes || solanaHistoryLanes(env);
  const lanes = keyedFirst ? [...ordered.filter((l) => l.keyed), ...ordered.filter((l) => !l.keyed)] : ordered;
  const fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
  const timeoutMs = opts.timeoutMs ?? 6000;
  const publicTimeoutMs = opts.publicTimeoutMs ?? num(env.SOLANA_HISTORY_PUBLIC_TIMEOUT_MS, 4000);
  const envWait = (k, dflt) => (env[k] != null && String(env[k]).trim() !== "" ? Math.max(0, Number(env[k]) || 0) : dflt);
  const maxWaitMs = opts.maxWaitMs ?? (keyedFirst ? 0 : background ? envWait("SOLANA_HISTORY_BACKGROUND_MAX_WAIT_MS", 30_000) : envWait("SOLANA_HISTORY_PUBLIC_MAX_WAIT_MS", 10_000));
  const callerName = String(opts.caller || "other");
  const tally = tallyOf(callerName);
  // What the first public lane did with this read, when a later lane serves it.
  let publicWhy = null;
  const settle = (outcome) => {
    noteOutcome(outcome);
    tally[outcome]++;
    if (outcome === "keyed") tally.keyedBecause[keyedFirst ? "keyedFirst" : (publicWhy || "noPublicLane")]++;
  };
  // PublicNode answered 60 transaction reads at four a second from one IP with
  // none refused (2026-12-17); the default is half that. A refusal cools the lane.
  const rps = num(env.SOLANA_HISTORY_PUBLIC_RPS, 2);
  const cacheMax = cacheMaxOf(env);

  const ck = cacheKey(method, params);
  const hit = cacheGet(ck);
  if (hit !== undefined) { cacheHits++; tally.cacheHits++; return hit; }

  const hasKeyed = lanes.some((l) => l.keyed);
  let sawNull = false, budgetSpent = false;
  const nullLanes = [];
  const ageMs = Number(opts.blockTime) > 0 ? Date.now() - Number(opts.blockTime) * 1000 : 0;
  const failures = [];
  const skip = (lane, c, why) => { c.skipped++; failures.push(`${laneLabel(lane.url)}: ${why}`); publicWhy ??= why; };
  for (const lane of lanes) {
    const st = stateOf(lane.url);
    const c = countOf(lane);
    const now = Date.now();
    if (!lane.keyed) {
      if (st.keepsUntil > now && ageMs >= st.keepsMs) { skip(lane, c, "pruned"); continue; }
      if (st.coolUntil > now) { skip(lane, c, "cooling"); continue; }
      // Pacing: claim the lane's next slot; skip the lane if it is too far off.
      const at = Math.max(now, st.nextAt);
      if (at - now > maxWaitMs) { skip(lane, c, "paced"); continue; }
      st.nextAt = at + 1000 / rps;
      if (at > now) {
        await sleep(at - now);
        // A rate limit that landed while this read waited for its slot cools
        // the lane for it too.
        if (st.coolUntil > Date.now()) { skip(lane, c, "cooling"); continue; }
      }
    }
    if (lane.keyed && background) {
      // The background share of the keyed provider's ceiling, taken before
      // the call (a lane on another provider has no ceiling here: no unit).
      let capName = lane.cap;
      if (capName === undefined) { try { capName = hardCapNameForHost(new URL(lane.url).host); } catch { capName = null; } }
      if (!takeHardCapShare(BACKGROUND_SHARE, capName)) { budgetSpent = true; c.skipped++; failures.push(`${laneLabel(lane.url)}: background share spent`); continue; }
    }
    const laneTimeout = lane.keyed ? timeoutMs : publicTimeoutMs;
    const post = async (p) => {
      try { return await postOnce(lane.url, method, p, laneTimeout, fetchImpl, callerName); }
      catch (e) { return { kind: "failed", why: redactSecrets(String(e?.name === "TimeoutError" ? "timeout" : (e?.message || e))).slice(0, 80), timeout: e?.name === "TimeoutError" || e?.name === "AbortError" }; }
    };
    // A version this lane already answered with is asked for up front.
    let laneParams = (method === "getTransaction" && Number(st.txVersion) > txVersionOf(params)) ? withTxVersion(params, st.txVersion) : params;
    let out = await post(laneParams);
    if (out.kind === "failed" && method === "getTransaction") {
      const m = TX_VERSION_RE.exec(out.why || "");
      const v = m ? Number(m[1]) : NaN;
      if (Number.isInteger(v) && v > txVersionOf(laneParams)) {
        laneParams = withTxVersion(laneParams, v);
        out = await post(laneParams);
        if (out.kind === "ok" || out.kind === "null") st.txVersion = v;
      }
    }

    const partial = out.kind === "ok" && method === "getTransaction" && lacksBalances(out.result);
    if (partial) out = { kind: "null" };
    if (out.kind === "ok") {
      c.served++; st.strikes = 0;
      settle(lane.keyed ? "keyed" : "public");
      const result = method === "getTransaction" ? trimTransaction(out.result) : out.result;
      if (lane.keyed && Number(result?.blockTime) > 0) for (const s of nullLanes) notePruned(s, Date.now() - Number(result.blockTime) * 1000, Date.now());
      cachePut(ck, result, cacheMax);
      return result;
    }
    if (out.kind === "null") {
      c.nulls++; st.strikes = 0;
      if (lane.keyed) { settle("keyed"); return null; }
      sawNull = true; publicWhy ??= "null"; if (!partial) nullLanes.push(st);
      continue;
    }
    if (out.kind === "rateLimited") {
      c.rateLimited++;
      if (!lane.keyed) { cool(st, 5_000, out.retryAfterMs); publicWhy ??= "rateLimited"; }
      failures.push(`${laneLabel(lane.url)}: rate limited`);
      continue;
    }
    c.failed++;
    if (!lane.keyed) { cool(st, out.timeout ? 10_000 : 2_000); publicWhy ??= out.timeout ? "timeout" : "error"; }
    failures.push(`${laneLabel(lane.url)}: ${out.why}`);
  }
  if (sawNull && !hasKeyed) { settle("public"); return null; }
  const err = new Error(`solana history read failed on every lane - ${failures.join(" | ")}`.slice(0, 300));
  err.lanes = failures;
  if (budgetSpent) {
    // Held, not failed: the keyed lane was not tried. Counted per caller and
    // kept out of the window the status word reads.
    heldForBudget++; tally.held++;
    err.backgroundBudgetSpent = true;
    throw err;
  }
  allFailed++; settle("none");
  throw err;
}

/** Route getTransaction through the history lanes; every other method to `other`. `per` adds one read's own options (its `blockTime`). */
export function historyAwareRpc(other, opts = {}) {
  return (method, params, per = null) => (method === "getTransaction" ? solanaHistoryRead(method, params, per ? { ...opts, ...per } : opts) : other(method, params));
}

// The window must hold this many outcomes before the word reads failing.
const FAILING_MIN_READS = 5;

/**
 * Counters for /api/gateway-status. Public: one word. Operator: per-lane
 * counts, reads per caller and why the keyed lane got each one, the cache.
 *   idle      no history read since restart, or fewer than FAILING_MIN_READS recent
 *             reads where most failed (too few to call failing)
 *   publics   public lanes served at least half of the recent reads
 *   fallback  the keyed lane served most recent reads (a keyed-first caller counts here)
 *   failing   most recent reads failed on every lane, over at least
 *             FAILING_MIN_READS reads (one failure after a restart never pages)
 */
export function solanaHistoryStatus({ full = false } = {}) {
  const n = recent.length;
  let status = "idle";
  if (n) {
    const pub = recent.filter((o) => o === "public").length;
    const none = recent.filter((o) => o === "none").length;
    status = none * 2 > n ? (n >= FAILING_MIN_READS ? "failing" : "idle") : pub * 2 >= n ? "publics" : "fallback";
  }
  if (!full) return { status };
  const lanes = {};
  let servedPublic = 0, servedKeyed = 0;
  for (const [k, c] of counters) {
    lanes[k] = { ...c };
    if (c.keyed) servedKeyed += c.served + c.nulls; else servedPublic += c.served;
  }
  const total = servedPublic + servedKeyed;
  // Reads by outcome and reason: the sum over callers, then each caller.
  const reads = newTally();
  const byCaller = {};
  for (const [k, t] of callers) {
    byCaller[k] = JSON.parse(JSON.stringify(t));
    for (const f of ["public", "keyed", "none", "held", "cacheHits"]) reads[f] += t[f];
    for (const r of KEYED_REASONS) reads.keyedBecause[r] += t.keyedBecause[r];
  }
  return {
    status, sinceRestart: true, since: new Date(startedAt).toISOString(),
    order: onFlag(process.env.SOLANA_HISTORY_ALCHEMY_FIRST) ? "keyed-first" : "public-first",
    lanes, cacheHits, failedEveryLane: allFailed,
    // Background reads the keyed lane was not tried for (its share was spent),
    // and the share itself: used and budget for the UTC day, from the shared store.
    heldForBudget, backgroundShare: (() => { try { return hardCapShareStatus()[BACKGROUND_SHARE] || null; } catch { return null; } })(),
    publicShare: total ? Number((servedPublic / total).toFixed(3)) : null,
    reads, callers: byCaller, cache: { size: cache.size, max: cacheMaxOf(process.env) },
  };
}

export function __resetSolanaHistoryForTest() {
  laneState.clear(); counters.clear(); callers.clear(); cache.clear(); recent.length = 0;
  cacheHits = 0; allFailed = 0; heldForBudget = 0; startedAt = Date.now();
}

// Operator heap read (/__operator/heap.json `stores`).
registerMemoryStore("solana-history.cache", () => cache, { note: "Solana transaction reads (LRU)" });

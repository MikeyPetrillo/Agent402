// Settle first, the budget mode: WHEN a wallet that has never settled with us
// has its payment settled before the upstream work.
//
// In normal operation every buyer is served first and charged only on
// success (CLAUDE.md, "x402 settlement ordering"). That order lets a payment
// that verified and then did not settle cost us the run it bought, once per
// fresh wallet. This module meters what that costs, and turns the budget
// mode on only when it is costing more than a budget:
//
//   the figure = the upstream cost of the /v1 model runs that ended
//                unsettled in the last 24 hours (a rolling window)
//              + the price of the runs now in flight from wallets that have
//                never settled and were served first (what is at risk until
//                each one settles).
//
// While the figure is at or above GATEWAY_SETTLE_FIRST_BUDGET_USD (default 5)
// the mode is on and a never-settled wallet settles at its run's settle point
// (src/settle-first.js, src/gateway-settle-breaker.js gatewaySettleFirstDue);
// once the figure falls back under it the mode is off and every wallet is
// served first again. The mode refuses nobody: it moves one settlement earlier.
//
// HOW A RUN IS PRICED. The upstream's own charge for the run when it reported
// one (OpenRouter's usage.cost, read where the gateway strips it), else the
// private cost table's rate for the model actually served and the tokens it
// used (src/direct-upstream-spend.js), noted on the run's request scope
// (noteRunUpstreamUsd). A run that noted nothing (a route whose upstream
// reports no cost) is priced at the price quoted for it, which is at or above
// its upstream cost, so the mode can only turn on sooner. A run whose payment
// was refused at its settle point, or that was asked for an exact payment,
// made no upstream call and is not metered. No figure is printed anywhere
// public: the operator view of /api/gateway-status carries them, and the log
// says only "on" or "off".
//
// SHARED AND DURABLE. With a Redis (REDIS_URL, src/shared-limits.js) the
// unsettled cost is kept per minute in one hash per clock hour (tally
// sfm-cost, 26 hours of life), so every replica adds to and reads the same
// window, the storage is bounded whatever the call rate, and a restart reads
// it back (the production Redis keeps an append-only file). The at-risk runs
// are entries of a sliding window (sfm-risk) removed when each run ends and
// aged out after 15 minutes if a process dies. Each process also keeps its
// own figures, and the larger of its own and the shared one is read. A read
// is made at most every REFRESH_MS, only when a never-settled wallet's run is
// being decided. Without a Redis the figures are this process's own and a
// restart starts them at zero.
//
// WHEN THE METER CANNOT BE READ (a Redis is configured and it did not
// answer, or has not answered yet): the mode reads ON. That answer refuses
// nobody; it only settles a new wallet's payment before its run.
//
// THE BATCH TOOL HAS A BOOK OF ITS OWN (tally sfm-batch-cost, window
// sfm-batch-risk), held to the same budget amount and decided the same way:
// what unpaid batches cost moves only the next never-settled batch buyer's
// payment, never a model or report buyer's.
//
// GATEWAY_SETTLE_FIRST: off (no run settles first, whatever the meter),
// always (the mode is on whatever the meter), anything else or unset: auto.
import { shared, sharedLimitsEnabled, noteSharedLimitsDegraded } from "./shared-limits.js";
import { currentRequestScope } from "./request-timing.js";

export const SETTLE_FIRST_BUDGET_ENV = "GATEWAY_SETTLE_FIRST_BUDGET_USD";
export const SETTLE_FIRST_DEFAULT_BUDGET_USD = 5;
const WINDOW_MS = 24 * 3600_000;
const HOUR_MS = 3600_000;
const MINUTE_MS = 60_000;
const COST_TTL_MS = 26 * HOUR_MS;
/** How long an at-risk entry outlives a process that died with it. */
const RISK_WINDOW_MS = 15 * MINUTE_MS;
/** How often the shared figures are read, at most. */
export const REFRESH_MS = 10_000;
const CONTROL = "settle-first-meter";
const PROC = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

/** The budget in USD (a blank, malformed or non-positive value reads the default). */
export function settleFirstBudgetUsd(env = process.env) {
  const raw = String(env[SETTLE_FIRST_BUDGET_ENV] ?? "").trim();
  const n = raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : SETTLE_FIRST_DEFAULT_BUDGET_USD;
}
/** "off", "always" or "auto" (GATEWAY_SETTLE_FIRST). */
export function settleFirstSwitch(env = process.env) {
  const v = String(env.GATEWAY_SETTLE_FIRST ?? "").trim().toLowerCase();
  return v === "off" ? "off" : v === "always" ? "always" : "auto";
}

// ---- the run's own upstream cost ---------------------------------------------
const RUN_COST = Symbol("a402.runUpstreamUsd");
const RUN_SCOPE = Symbol("a402.runScope");
/** Add `usd` to the upstream cost of the run whose request scope this call
 *  is in. Never throws; a value that is not a finite non-negative number is
 *  ignored. */
export function noteRunUpstreamUsd(usd) {
  try {
    const n = Number(usd);
    if (typeof usd !== "number" || !Number.isFinite(n) || n <= 0) return;
    const s = currentRequestScope();
    if (s && typeof s === "object") s[RUN_COST] = (Number(s[RUN_COST]) || 0) + n;
  } catch { /* metering only */ }
}
/** Keep the request's scope on the request (own, non-enumerable), so its run
 *  cost can be read when the response ends, outside that scope. */
export function bindRunScope(req) {
  try {
    const s = currentRequestScope();
    if (s && req && typeof req === "object" && !Object.hasOwn(req, RUN_SCOPE)) Object.defineProperty(req, RUN_SCOPE, { value: s, enumerable: false, configurable: true });
  } catch { /* nothing kept: the run is priced at its quote */ }
}
/** The upstream cost noted for this request's run, in USD (0 when none). */
export function runUpstreamUsdOf(req) {
  const s = req && typeof req === "object" && Object.hasOwn(req, RUN_SCOPE) ? req[RUN_SCOPE] : null;
  const v = s ? Number(s[RUN_COST]) : 0;
  return Number.isFinite(v) && v > 0 ? v : 0;
}

// ---- the figures, in micro-dollars ------------------------------------------
const micro = (usd) => (typeof usd === "number" && Number.isFinite(usd) && usd > 0 ? Math.round(usd * 1e6) : 0);
const hourOf = (t) => Math.floor(t / HOUR_MS);
const minuteOf = (t) => Math.floor(t / MINUTE_MS);
// TWO BOOKS, each with figures of its own against the same budget amount: the
// model, media and report runs ("run") and the batch tool's ("batch"), so
// unpaid batches never move a model buyer's payment earlier, nor the reverse.
//   cost: this process's unsettled cost, minute -> micro-dollars
//   risk: this process's at-risk runs, id -> micro-dollars
//   view: the shared figures as last read (below)
export const BATCH_LANE = "batch";
const bookOf = (costName, riskName, says) => ({ costName, riskName, says, cost: new Map(), risk: new Map(), view: { costMicro: 0, riskMicro: 0, readAt: 0, unread: false, reading: null }, lastOn: null, flips: 0 });
const BOOKS = { run: bookOf("sfm-cost", "sfm-risk", "budget mode"), [BATCH_LANE]: bookOf("sfm-batch-cost", "sfm-batch-risk", "batch budget mode") };
const book = (lane) => (lane === BATCH_LANE ? BOOKS[BATCH_LANE] : BOOKS.run);
let riskSeq = 0;
function pruneOwn(b, now) {
  const cutoff = minuteOf(now - WINDOW_MS);
  for (const m of b.cost.keys()) if (m <= cutoff) b.cost.delete(m);
}
function ownCostMicro(b, now) {
  pruneOwn(b, now);
  let s = 0;
  for (const v of b.cost.values()) s += v;
  return s;
}
function ownRiskMicro(b) { let s = 0; for (const v of b.risk.values()) s += v; return s; }

/** One run that ended unsettled cost `usd` upstream: added to its lane's window. */
export function noteUnsettledRunCost(usd, now = Date.now(), lane = "run") {
  const m = micro(usd), b = book(lane);
  if (!m) return;
  const min = minuteOf(now);
  // A new minute drops the minutes past the window, so the map stays within
  // the window's minutes whether or not the figures are ever read.
  if (!b.cost.has(min)) pruneOwn(b, now);
  b.cost.set(min, (b.cost.get(min) || 0) + m);
  // This process's share of the shared view is fresh at once.
  b.view.costMicro += m;
  if (sharedLimitsEnabled()) {
    void Promise.resolve(shared.tallyAdd(b.costName, String(hourOf(now)), [[String(min), m]], COST_TTL_MS)).then((r) => {
      if (!r?.ok) { noteSharedLimitsDegraded(CONTROL, r); b.view.unread = true; }
    }, () => { b.view.unread = true; });
  }
}

/** This process's unsettled cost of model, media and report runs in the last hour, in USD, and whether it has
 *  reached the budget: what the settleFailures word pages the operator on. */
export function unsettledCostLastHour(now = Date.now(), env = process.env) {
  let m = 0;
  for (const [min, v] of BOOKS.run.cost) if (min > minuteOf(now - HOUR_MS)) m += v;
  return { usd: m / 1e6, reached: m >= micro(settleFirstBudgetUsd(env)) && m > 0 };
}

/** Have the unpaid batches of the last 24 hours reached the budget? Read from
 *  the shared figures as last read; work still in flight is not counted. The
 *  settleFailures word pages the operator on it while it holds. */
export function unpaidBatchesReachedBudget(now = Date.now(), env = process.env) {
  const m = figures(BOOKS[BATCH_LANE], now).costMicro;
  return m > 0 && m >= micro(settleFirstBudgetUsd(env));
}

/**
 * A run from a wallet that has never settled is served first: its price is
 * at risk until it ends. Returns the release (call it once, when the run
 * ends; a second call does nothing).
 */
export function reserveAtRisk(usd, now = Date.now(), lane = "run") {
  const m = micro(usd), b = book(lane);
  if (!m) return () => {};
  const id = `${PROC}:${++riskSeq}`;
  b.risk.set(id, m);
  b.view.riskMicro += m;
  if (sharedLimitsEnabled()) {
    void Promise.resolve(shared.windowAdd(b.riskName, "all", { windowMs: RISK_WINDOW_MS, member: id, weight: m, now })).then((r) => {
      if (!r?.ok) { noteSharedLimitsDegraded(CONTROL, r); b.view.unread = true; }
    }, () => { b.view.unread = true; });
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    b.risk.delete(id);
    b.view.riskMicro = Math.max(0, b.view.riskMicro - m);
    if (sharedLimitsEnabled()) void Promise.resolve(shared.windowRemove(b.riskName, "all", { member: id, weight: m })).catch(() => {});
  };
}

/**
 * Decide and reserve in one step, for a never-settled wallet's run the plan
 * would serve first: read the mode from the figures as they stand NOW
 * (synchronous: the shared view as last read), and either answer that the
 * mode is on (`{ on: true, why }`, nothing reserved: the run settles first)
 * or reserve the run's price at risk (`{ on: false, release }`). Runs
 * admitted together are each decided after the reservations before them,
 * so they cannot all slip under the budget.
 */
export function admitServedFirst(usd, { now = Date.now(), env = process.env, lane = "run" } = {}) {
  const v = decide(book(lane), now, env);
  if (v.on) return { on: true, why: v.why };
  return { on: false, release: reserveAtRisk(usd, now, lane) };
}

// ---- the shared view ---------------------------------------------------------
// costMicro / riskMicro: the shared totals as last read, plus what this
// process added since. readAt: when the last read answered (0: never).
// unread: the last read or write did not answer.
async function readShared(b, now) {
  const { view } = b;
  const hours = [];
  for (let h = hourOf(now - WINDOW_MS); h <= hourOf(now); h++) hours.push(h);
  const [tally, risk] = await Promise.all([
    shared.tallyReadMany(hours.map((h) => ({ name: b.costName, key: String(h) }))),
    shared.windowRead(b.riskName, "all", { windowMs: RISK_WINDOW_MS, now }),
  ]);
  if (!tally?.ok || !risk?.ok) { noteSharedLimitsDegraded(CONTROL, !tally?.ok ? tally : risk); view.unread = true; return false; }
  const cutoff = minuteOf(now - WINDOW_MS);
  let cost = 0;
  for (const r of tally.results || []) for (const [field, v] of Object.entries(r?.fields || {})) {
    const m = Number(field), n = Number(v);
    if (Number.isFinite(m) && m > cutoff && Number.isFinite(n) && n > 0) cost += n;
  }
  view.costMicro = cost;
  view.riskMicro = Math.max(0, Number(risk.sum) || 0);
  view.readAt = now;
  view.unread = false;
  return true;
}
function refresh(b, now) {
  const { view } = b;
  if (!view.reading) view.reading = readShared(b, now).catch(() => { view.unread = true; return false; }).finally(() => { view.reading = null; });
  return view.reading;
}

// ---- the decision ------------------------------------------------------------
function figures(b, now) {
  const { view } = b;
  const ownC = ownCostMicro(b, now), ownR = ownRiskMicro(b);
  if (!sharedLimitsEnabled()) return { costMicro: ownC, riskMicro: ownR };
  return { costMicro: Math.max(ownC, view.costMicro), riskMicro: Math.max(ownR, view.riskMicro) };
}
function verdict(b, now, env) {
  const { view } = b;
  const sw = settleFirstSwitch(env);
  if (sw === "off") return { on: false, why: "switched-off" };
  if (sw === "always") return { on: true, why: "always" };
  if (sharedLimitsEnabled() && (view.unread || !view.readAt)) return { on: true, why: "meter-unread" };
  const f = figures(b, now);
  return f.costMicro + f.riskMicro >= micro(settleFirstBudgetUsd(env)) ? { on: true, why: "budget" } : { on: false, why: "under-budget" };
}
function decide(b, now, env = process.env) {
  const v = verdict(b, now, env);
  if (b.lastOn !== null && v.on !== b.lastOn) {
    b.flips++;
    console.log(`[settle-first] ${b.says} ${v.on ? "on" : "off"} (${v.why}): a wallet that has never settled ${v.on ? "now settles before its run" : "is served first again"}`);
  }
  b.lastOn = v.on;
  return v;
}

/**
 * Is the budget mode on? `{ on, why }`: why is "always", "budget",
 * "meter-unread", "under-budget" or "switched-off". Synchronous without a
 * shared store, and with one whose figures were read inside REFRESH_MS; a
 * promise otherwise (one bounded read, shared by every caller meanwhile).
 */
export function settleFirstBudgetMode({ now = Date.now(), env = process.env, lane = "run" } = {}) {
  const b = book(lane), { view } = b;
  const sw = settleFirstSwitch(env);
  if (sw !== "auto" || !sharedLimitsEnabled() || (view.readAt && now - view.readAt < REFRESH_MS && !view.unread)) return decide(b, now, env);
  return refresh(b, now).then(() => decide(b, now, env), () => decide(b, now, env));
}

// Is the shared view due a read (never read, the last read or write did not
// answer, or the last read is REFRESH_MS old)?
const viewStale = ({ view }, now, env) => settleFirstSwitch(env) === "auto" && sharedLimitsEnabled() && (!view.readAt || view.unread || now - view.readAt >= REFRESH_MS);

/**
 * The status view's own read of the meter: when the shared view is due one,
 * the same bounded read a decision makes (one at a time, shared with every
 * caller meanwhile, at most every REFRESH_MS), waited on for at most
 * `waitMs`. Resolves true when the view holds a reading. Never throws.
 */
export async function settleFirstMeterRead({ now = Date.now(), env = process.env, waitMs = 1_000, lane = "run" } = {}) {
  const b = book(lane), { view } = b;
  if (!viewStale(b, now, env)) return !!view.readAt || !sharedLimitsEnabled();
  let timer = null;
  try {
    await Promise.race([refresh(b, now).catch(() => false), new Promise((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); })]);
  } catch { /* the view says what it holds */ } finally { if (timer) clearTimeout(timer); }
  return !!view.readAt && !view.unread;
}

/** The operator view (never public: it carries figures). A shared meter this
 *  process has not read yet, and whose read has not failed, reads
 *  budgetMode "not-read" (why "not-read-yet"), never "on": a decision reads
 *  it before it answers. Asking starts that read when one is due (bounded,
 *  shared, at most every REFRESH_MS), so a later view holds the reading. */
export function settleFirstMeterStatus({ now = Date.now(), env = process.env, lane = "run" } = {}) {
  const b = book(lane), { view } = b;
  if (viewStale(b, now, env)) { try { void refresh(b, now).catch(() => {}); } catch { /* the view says what it holds */ } }
  const notRead = settleFirstSwitch(env) === "auto" && sharedLimitsEnabled() && !view.readAt && !view.unread;
  const v = verdict(b, now, env);
  const f = figures(b, now);
  return {
    switch: settleFirstSwitch(env), budgetMode: notRead ? "not-read" : v.on ? "on" : "off", why: notRead ? "not-read-yet" : v.why,
    unsettledUsd24h: f.costMicro / 1e6, atRiskUsd: f.riskMicro / 1e6, budgetUsd: settleFirstBudgetUsd(env),
    shared: sharedLimitsEnabled(), lastReadAgoMs: view.readAt ? now - view.readAt : null, flips: b.flips,
  };
}

/** Test seam: the minutes this process's unsettled cost is kept under. */
export function _ownCostMinutesForTest() { return BOOKS.run.cost.size; }

/** Test seam. */
export function _resetSettleFirstMeterForTest() {
  for (const b of Object.values(BOOKS)) {
    b.cost.clear(); b.risk.clear();
    Object.assign(b.view, { costMicro: 0, riskMicro: 0, readAt: 0, unread: false, reading: null });
    b.lastOn = null; b.flips = 0;
  }
}

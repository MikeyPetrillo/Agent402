// What each paid router call did (route-execute and its tiers), for the
// operator's report at /__operator/router-calls.json. Operator only; no public
// surface reads it but a seller's own count of its purchases, answered to its
// proven owner (src/listing-activity.js), and no figure here is buyer evidence (router purchases
// never count: src/paid-rails.js, src/router-purchases.js).
//
// One row per router call that reached its handler, written when the call's
// settlement is decided (server.js onSettleOutcome), off the response path:
// the time, the tier, the final status, what the buyer paid on which rail and
// network (nothing when the call was not charged), the payer (kept here,
// shown truncated) and the ledger's own internal mark, and what the run did
// (src/tools/route-execute.js notes it on the request): one of our own tools
// served it, an outside seller was bought (its host, the chain, what our
// spending wallet signed, whether it delivered and took payment), or nothing
// was bought. Never the buyer's request body, task text or the seller's
// answer.
//
// A decide-execute run's outside purchases are rows of the same store
// (recordLegs), with no payer and outside this report.
//
// Kept append-only, so a write costs the rows it adds and never the rows
// already stored: lines of the state database's log_lines stream
// "router-calls" with one (an INSERT per flush; two containers append side
// by side and never drop each other's rows), else NDJSON lines appended to
// ROUTER_CALLS_FILE. The read sorts; ROUTER_CALLS_KEEP_DAYS (default 90, at most 90) and
// MAX_ROWS are held by a prune on a timer (and, for the file, once the lines
// appended since the last prune pass MAX_ROWS), never by a write. Rows not
// written yet are capped at MAX_PENDING (the oldest dropped and counted) and
// retried with a doubling delay. A lost row only leaves a call out of the
// report, so the write is best effort and never touches a payment.
import { ensurePrivateDir, privateAppendAsync, privateReadFileAsync, privateWriteAtomicAsync } from "./private-file.js";
import { dirname } from "node:path";
import { stateDbEnabled, stateDbSchema, stateQuery } from "./state-db.js";

export const ROUTER_CALL_SLUGS = Object.freeze(["route-execute", "route-execute-plus", "route-execute-mid", "route-execute-max", "route-execute-pro"]);
const ROUTER_SET = new Set(ROUTER_CALL_SLUGS);
export const isRouterCallSlug = (slug) => ROUTER_SET.has(slug);
export const OUTCOMES = Object.freeze(["own_tool", "outside_seller", "no_seller", "refused", "failed"]);
export const MAX_DAYS = 90;
export const DEFAULT_DAYS = 30;
const DAY_MS = 86_400_000;
export const MAX_ROWS = 20_000;
export const MAX_PENDING = 5_000;
export const PG_STREAM = "router-calls";
const FLUSH_DELAY_MS = 500;
const RETRY_MAX_MS = 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;
// Days a row is kept: ROUTER_CALLS_KEEP_DAYS, a whole number held between the
// report's default window and its longest one (DEFAULT_DAYS..MAX_DAYS), so a
// row (it holds the payer) is never kept past MAX_DAYS, the period /privacy
// states. Unset or unreadable: MAX_DAYS.
export function keepDaysOf(env = process.env) {
  const raw = env.ROUTER_CALLS_KEEP_DAYS;
  const n = Math.floor(Number(raw));
  if (raw === undefined || raw === null || raw === "" || !Number.isFinite(n)) return MAX_DAYS;
  return Math.min(MAX_DAYS, Math.max(DEFAULT_DAYS, n));
}
const keepMs = (env = process.env) => keepDaysOf(env) * DAY_MS;

const hostOf = (o) => { try { return new URL(String(o)).host.toLowerCase() || null; } catch { return null; } };
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v, max = 80) => (typeof v === "string" && v ? v.slice(0, max) : null);

/** What the run did, from the final status and what the handler noted
 *  (`run`: { searched, kind: "own"|"external", ok, tool, seller, chain,
 *  spentUsd, delivered, sellerPaid, attempts, peopleDataRefused }). A 404 is "no seller" only
 *  for a task that was searched; an unknown slug is a refusal. Pure. */
export function outcomeOf(status, run) {
  const s = Number(status) || 0;
  if (run?.kind === "external" && run.delivered === true) return "outside_seller";
  if (run?.kind === "own" && run.ok === true && s >= 200 && s < 300) return "own_tool";
  if (run?.kind === "external" || run?.kind === "own") return "failed";
  if (s === 404 && run?.searched === true) return "no_seller";
  if (s >= 400 && s < 500) return "refused";
  return "failed";
}

/** One stored row from a finished call. `payer` is kept whole (this store is
 *  private); the report truncates it. Pure. */
export function rowOf({ at = Date.now(), slug, status, charged = false, priceUsd = null, rail = null, network = null, payer = null, internal = false, run = null } = {}) {
  const outcome = outcomeOf(status, run);
  const external = run?.kind === "external";
  return {
    at: Number(at) || Date.now(),
    slug: str(slug, 40),
    status: Number(status) || 0,
    charged: Boolean(charged),
    priceUsd: charged ? num(priceUsd) : 0,
    rail: charged ? str(rail, 20) : null,
    network: charged ? str(network, 60) : null,
    payer: str(payer, 128),
    internal: Boolean(internal),
    outcome,
    ...(run?.kind === "own" ? { tool: str(run.tool, 80) } : {}),
    // An outside listing set aside as personal data at buy time, and by what
    // (the rule or the people-data judge; src/tools/route-execute.js).
    ...(run?.peopleDataRefused === "rule" || run?.peopleDataRefused === "judge" || run?.peopleDataRefused === "delivery" ? { peopleDataRefused: run.peopleDataRefused } : {}),
    ...(external ? {
      seller: hostOf(run.seller) || str(run.seller, 120),
      // The index's own name for it: a host may hold several path sellers (src/listing-activity.js reads it).
      sellerKey: str(run.seller, 300),
      chain: str(run.chain, 60),
      spentUsd: num(run.spentUsd) ?? 0,
      delivered: run.delivered === true,
      sellerPaid: run.delivered === true ? run.sellerPaid !== false : num(run.spentUsd) > 0,
      attempts: Math.max(1, Math.floor(Number(run.attempts) || 1)),
    } : {}),
  };
}

// The outside purchases of a decide-execute run, one row each. The operator's
// report reads router calls alone (routerCallsReport drops these): they say
// only that this seller's answer was bought and sold on (src/listing-activity.js).
const LEG_SLUG = "decide-execute";
/** One settled run's delivered purchase from `seller`. No payer is kept: `outsideBuyer` is settled by the caller. Pure. */
export const legRowOf = ({ at = Date.now(), seller, chain = null }) => ({
  at: Number(at) || Date.now(), slug: LEG_SLUG, leg: true, charged: true, internal: false, outsideBuyer: true,
  seller: hostOf(seller) || str(seller, 120), sellerKey: str(seller, 300), chain: str(chain, 60), delivered: true, sellerPaid: true,
});

/** `0x1234…abcd`: a payer as the operator views show one, never whole. */
export function truncatePayer(p) {
  if (typeof p !== "string" || !p) return null;
  return p.length <= 12 ? `${p.slice(0, 4)}…` : `${p.slice(0, 6)}…${p.slice(-4)}`;
}

/** The window a request names: `days` back from `now` (1 to MAX_DAYS,
 *  default DEFAULT_DAYS), or a 400. */
export function windowOf({ days = DEFAULT_DAYS, now = Date.now() } = {}) {
  const raw = days === undefined || days === null || days === "" ? DEFAULT_DAYS : days;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_DAYS) throw Object.assign(new Error(`days must be a whole number from 1 to ${MAX_DAYS}`), { statusCode: 400 });
  return { days: n, fromMs: now - n * DAY_MS, toMs: now };
}

/** The report over a window: each call (newest first), totals per outcome
 *  and per seller, and the ours/outside split. `isOurs(payer)` answers true,
 *  false or null (the wallet lists unreadable: that payer reads "unknown").
 *  Pure over the rows given. */
export function routerCallsReport(rows, { fromMs, toMs, days }, isOurs = () => false) {
  const inWindow = (Array.isArray(rows) ? rows : []).filter((r) => r && !r.leg && r.at >= fromMs && r.at < toMs).sort((a, b) => b.at - a.at);
  const byOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, { calls: 0, chargedUsd: 0, spentUsd: 0 }]));
  const bySeller = {};
  const byPayer = { ours: 0, outside: 0, unknown: 0 };
  const calls = inWindow.map((r) => {
    let payerOrigin = "outside";
    if (r.internal) payerOrigin = "ours";
    else if (!r.payer) payerOrigin = r.charged ? "unknown" : "outside";
    else {
      let m = null;
      try { m = isOurs(r.payer); } catch { m = null; }
      payerOrigin = m === true ? "ours" : m === false ? "outside" : "unknown";
    }
    byPayer[payerOrigin]++;
    const o = byOutcome[r.outcome] || (byOutcome[r.outcome] = { calls: 0, chargedUsd: 0, spentUsd: 0 });
    o.calls++;
    o.chargedUsd += Number(r.priceUsd) || 0;
    o.spentUsd += Number(r.spentUsd) || 0;
    if (r.seller) {
      const s = bySeller[r.seller] || (bySeller[r.seller] = { calls: 0, delivered: 0, notDelivered: 0, spentUsd: 0, chains: [] });
      s.calls++;
      if (r.delivered) s.delivered++; else s.notDelivered++;
      s.spentUsd += Number(r.spentUsd) || 0;
      if (r.chain && !s.chains.includes(r.chain)) s.chains.push(r.chain);
    }
    return {
      at: new Date(r.at).toISOString(),
      slug: r.slug,
      status: r.status,
      priceUsd: r.priceUsd,
      rail: r.rail,
      network: r.network,
      payer: truncatePayer(r.payer),
      payerOrigin,
      outcome: r.outcome,
      ...(r.tool ? { tool: r.tool } : {}),
      ...(r.seller !== undefined ? { seller: r.seller, chain: r.chain, spentUsd: r.spentUsd, delivered: r.delivered, sellerPaid: r.sellerPaid, attempts: r.attempts } : {}),
    };
  });
  const round = (x) => Math.round(x * 1e6) / 1e6;
  for (const o of Object.values(byOutcome)) { o.chargedUsd = round(o.chargedUsd); o.spentUsd = round(o.spentUsd); }
  for (const s of Object.values(bySeller)) s.spentUsd = round(s.spentUsd);
  return {
    days, from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(),
    total: calls.length, byOutcome, bySeller, byPayerOrigin: byPayer, calls,
  };
}

/** The store: `record` a finished call, `rows` for the report, `prune`
 *  for retention. `pg`: true for the state database (default: when one is
 *  configured), false for the file (or memory without one). */
export function createRouterCallStore({ file = null, now = Date.now, log = null, env = process.env, pg = stateDbEnabled(env), pruneEveryMs = PRUNE_EVERY_MS } = {}) {
  const say = (m) => { if (typeof log === "function") log(m); };
  const backend = pg ? "pg" : file ? "file" : "memory";
  const LINES = () => `${stateDbSchema(env)}.log_lines`;
  let memory = []; // rows when there is neither
  let pending = [];
  let saveTimer = null, flushing = null, retryMs = 0, failureLogged = false;
  let appendedSincePrune = 0, pruning = null, droppedLogged = 0;
  const stats = { writes: 0, rowsWritten: 0, dropped: 0, prunes: 0 };
  // The file's appends and its prune's rewrite run one at a time, so a
  // rewrite never drops a line appended while it ran.
  let fileTurn = Promise.resolve();
  const inTurn = (fn) => { const p = fileTurn.then(fn, fn); fileTurn = p.catch(() => {}); return p; };
  const floorOf = (t) => t - keepMs(env);
  const prunedList = (list, t) => {
    const floor = floorOf(t);
    const kept = list.filter((r) => r && Number(r.at) >= floor).sort((a, b) => a.at - b.at);
    return kept.length > MAX_ROWS ? kept.slice(kept.length - MAX_ROWS) : kept;
  };
  const parseLines = (text) => {
    const out = [];
    for (const line of String(text || "").split("\n")) {
      if (!line) continue;
      try { const r = JSON.parse(line); if (r && typeof r === "object" && Number.isFinite(Number(r.at))) out.push(r); } catch { /* a torn line is skipped */ }
    }
    return out;
  };
  // One write of `batch`: an INSERT of its rows, or its lines appended.
  async function append(batch) {
    if (pg) {
      const params = [PG_STREAM];
      const values = batch.map((r) => { params.push(JSON.stringify(r)); return `($1, $${params.length}::jsonb)`; });
      await stateQuery(`INSERT INTO ${LINES()} (stream, body) VALUES ${values.join(", ")}`, params);
    } else {
      await inTurn(async () => {
        try { ensurePrivateDir(dirname(file)); } catch { /* the append fails below */ }
        // Private to this user, never through a link (src/private-file.js).
        await privateAppendAsync(file, batch.map((r) => JSON.stringify(r)).join("\n") + "\n");
      });
    }
    stats.writes++; stats.rowsWritten += batch.length;
  }
  /** Drop rows past the kept days and past MAX_ROWS; answers how many went. */
  function prune() {
    if (pruning) return pruning;
    pruning = (async () => {
      const t = now();
      let gone = 0;
      if (pg) {
        const byAge = await stateQuery(`DELETE FROM ${LINES()} WHERE stream = $1 AND (body->>'at')::bigint < $2`, [PG_STREAM, floorOf(t)]);
        const byCount = await stateQuery(
          `DELETE FROM ${LINES()} WHERE stream = $1 AND id < (SELECT id FROM ${LINES()} WHERE stream = $1 ORDER BY id DESC OFFSET $2 LIMIT 1)`,
          [PG_STREAM, MAX_ROWS - 1]);
        gone = (byAge.rowCount || 0) + (byCount.rowCount || 0);
      } else if (file) {
        gone = await inTurn(async () => {
          let text = "";
          try { text = await privateReadFileAsync(file); } catch (e) { if (e?.code === "ENOENT") return 0; throw e; }
          const all = parseLines(text);
          const kept = prunedList(all, t);
          if (all.length === kept.length && text.split("\n").filter(Boolean).length === all.length) return 0;
          await privateWriteAtomicAsync(file, kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : ""));
          return all.length - kept.length;
        });
      } else {
        const before = memory.length;
        memory = prunedList(memory, t);
        gone = before - memory.length;
      }
      appendedSincePrune = 0;
      stats.prunes++;
      return gone;
    })().finally(() => { pruning = null; });
    return pruning;
  }
  const pruneQuietly = () => prune().catch((e) => { say(`[router-calls] prune failed: ${String(e?.message || e).slice(0, 120)}`); return 0; });
  let pruneTimer = null;
  if (backend !== "memory" && pruneEveryMs > 0) { pruneTimer = setInterval(pruneQuietly, pruneEveryMs); pruneTimer.unref?.(); }
  function persist(delayMs = FLUSH_DELAY_MS) {
    if (backend === "memory" || saveTimer || flushing) return;
    saveTimer = setTimeout(() => { saveTimer = null; void flush(); }, delayMs);
    saveTimer.unref?.();
  }
  /** Write every row recorded so far; resolves true once they are stored. */
  function flush() {
    if (backend === "memory" || !pending.length) return Promise.resolve(true);
    if (flushing) return flushing;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    flushing = (async () => {
      const batch = pending; pending = [];
      try {
        await append(batch);
      } catch (e) {
        pending = capPending(batch.concat(pending));
        const step = retryMs ? Math.min(RETRY_MAX_MS, retryMs * 2) : 1000;
        // The first failure is logged; after it, the first drop and then drops at most once per backoff step.
        if (!failureLogged) { failureLogged = true; say(`[router-calls] could not write the records (${backend}): ${String(e?.message || e).slice(0, 120)}; retrying with a doubling delay`); }
        else if (stats.dropped > droppedLogged && (step !== retryMs || droppedLogged === 0)) { droppedLogged = stats.dropped; say(`[router-calls] still not written; ${stats.dropped} unwritten record(s) dropped in all (at most ${MAX_PENDING} wait)`); }
        retryMs = step;
        return false;
      }
      failureLogged = false; retryMs = 0;
      appendedSincePrune += batch.length;
      if (backend === "file" && appendedSincePrune > MAX_ROWS) void pruneQuietly();
      return true;
    })().finally(() => { flushing = null; if (pending.length) persist(retryMs || FLUSH_DELAY_MS); });
    return flushing;
  }
  // Rows not written yet stay under MAX_PENDING: the oldest are dropped, counted and logged.
  function capPending(list) {
    if (list.length <= MAX_PENDING) return list;
    const over = list.length - MAX_PENDING;
    stats.dropped += over; // logged by the failed flush, once per backoff step
    return list.slice(over);
  }
  /** Record one finished call (rowOf's input). Never throws. */
  function record(input) {
    try {
      const row = rowOf({ at: now(), ...input });
      return Boolean(row.slug) && isRouterCallSlug(row.slug) && keep(row);
    } catch { return false; }
  }
  /** Record the outside purchases ([{ seller, chain }]) of one settled decide-execute run. Never throws. */
  function recordLegs(legs) {
    try { for (const l of legs) keep(legRowOf({ at: now(), ...l })); return true; } catch { return false; }
  }
  function keep(row) {
    try {
      if (backend === "memory") {
        memory.push(row);
        if (memory.length > MAX_ROWS * 1.25) memory = prunedList(memory, now());
        return true;
      }
      pending.push(row);
      if (pending.length > MAX_PENDING) pending = capPending(pending);
      persist();
      return true;
    } catch { return false; }
  }
  /** Every stored row in the kept window (oldest first), plus the ones not written yet. */
  async function rows() {
    const t = now();
    if (backend === "memory") return prunedList(memory, t);
    let stored;
    try {
      if (pg) {
        const r = await stateQuery(
          `SELECT body FROM ${LINES()} WHERE stream = $1 AND (body->>'at')::bigint >= $2 ORDER BY (body->>'at')::bigint, id LIMIT $3`,
          [PG_STREAM, floorOf(t), MAX_ROWS * 2]);
        stored = r.rows.map((x) => x.body);
      } else {
        let text = "";
        try { text = await privateReadFileAsync(file); } catch (e) { if (e?.code !== "ENOENT") throw e; }
        stored = parseLines(text).filter((r) => Number(r.at) >= floorOf(t)).sort((a, b) => a.at - b.at);
      }
    } catch (e) {
      if (!pending.length) throw Object.assign(new Error("the router call records could not be read"), { statusCode: 503 });
      stored = [];
    }
    if (stored.length > MAX_ROWS) stored = stored.slice(stored.length - MAX_ROWS);
    return stored.concat(pending);
  }
  const stop = () => { if (pruneTimer) clearInterval(pruneTimer); pruneTimer = null; if (saveTimer) clearTimeout(saveTimer); saveTimer = null; };
  return { record, recordLegs, rows, flush, prune, stop, backend, stats: () => ({ ...stats, pending: pending.length, retryMs }) };
}

let instance = null;
/** The server's store (the state database, else ROUTER_CALLS_FILE or the volume's default). */
export function routerCallStore() {
  if (!instance) instance = createRouterCallStore({ file: process.env.ROUTER_CALLS_FILE || "/data/router-calls.ndjson", log: (m) => console.warn(m) });
  return instance;
}
/** Record a settled decide-execute run's outside purchases; best effort, never throws. */
export function recordRoutedLegs(legs) {
  try { return routerCallStore().recordLegs(legs); } catch { return false; }
}
/** Record one finished router call; best effort, never throws. */
export function recordRouterCall(input) {
  try { return routerCallStore().record(input); } catch { return false; }
}

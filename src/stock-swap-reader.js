// The stock token swap reader: a scheduled background walk of the listed
// stock token pools' Uniswap v3 Swap logs on Robinhood Chain (eip155:4663),
// kept as UTC daily and hourly bars (src/stock-swap-bars.js) in one state
// document. stock-token-history answers from the daily bars and
// stock-token-price's 24-hour fields from the hourly ones, so no call walks
// logs itself.
//
// Why a background reader: the chain makes a block about every 0.11 s, so a
// UTC day is roughly 800,000 blocks (about 90 getLogs ranges of CHUNK_BLOCKS
// per address group), and the chain's public lane answers only the last few
// dozen blocks' logs and no historical eth_call. The walk reads ranges on a
// lane that serves history (the keyed lane, or the operator's EVM_RPC_4663),
// head and block headers on the public lane first.
//
// The walk, under the lease LEASE_NAME (one process at a time across
// replicas), every TICK_MS:
//   * forward first: from the newest covered block to SAFE_LAG_BLOCKS under
//     the head, in chunks of CHUNK_BLOCKS, so a gap (a restart, a lane down)
//     is caught up gradually from where it stopped and never skipped;
//   * then backward, from the oldest covered block down to the UTC midnight
//     BACKFILL_DAYS before the first run, and no further (backfillDone).
// Each chunk is all or nothing: its logs, decoded and bucketed, fold into the
// body only once every read of the chunk answered; the covered range and the
// bars move together and are saved together (a conditional save on the
// version read at the tick's start), so a restart resumes from the stored
// range with no double count and no gap.
//
// A getLogs range the lane refuses for its size ("Log response size
// exceeded ... up to a 5,000 block range") is halved and read again, down to
// MIN_SPLIT_BLOCKS; below that the chunk fails whole. Every getLogs request
// to the keyed lane passes keyedReadGate: it takes a unit of the reader's own
// share of the lane's shared daily ceiling (src/upstream-hard-caps.js), and
// the reader makes no keyed read once that ceiling's day is at
// CEILING_YIELD_FRACTION, so paid tools keep the rest.
//
// Bounds: at most MAX_CALLS_PER_TICK RPC reads a tick and MAX_CALLS_PER_DAY a
// UTC day (counted in the stored body, so a restart does not reset the day).
// Every read is one JSON-RPC request; a chunk is POOL_GROUPS getLogs reads
// plus one header read (plus about log2(n) header reads per hour boundary
// when a lane's logs name no block time). The chunks run one at a time with a
// turn yielded between them; the body holds at most RETAIN_DAYS daily bars and
// HOURS_KEPT hourly bars per pool, whatever the walk reads.
//
// Switch: STOCK_TOKEN_HISTORY_READER (src/crawl-switch.js rules: on in a
// production boot, off under CI and in any other boot unless set on). Without
// a lane that serves historical logs the reader does not start.
// stockSwapReaderStatus() is the one-word `stockTokenHistory` on
// /api/gateway-status: off, ok, behind or stalled.
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonDocument } from "./json-document.js";
import { withLease } from "./state-db.js";
import { contained } from "./contained-turn.js";
import { crawlSwitch } from "./crawl-switch.js";
import { evmRpcLanesFor } from "./evm-rpcs.js";
import { PUBLICNODE_RPCS } from "./rpc-terms.js";
import { hardCapNameForHost, hardCapNear, takeHardCapShare } from "./upstream-hard-caps.js";
import {
  V3_SWAP_TOPIC, decodeSwapLog, barsOfSwaps, foldBars, chainOrder, hoursOfBlocks,
  hourKeyOf, dayKeyOf, hourStartOf, dayStartOf, barView, BAR,
} from "./stock-swap-bars.js";

export const STOCK_SWAP_CHAIN = "eip155:4663";
export const STOCK_SWAP_DOC = "stock-token-swap-bars";
export const LEASE_NAME = "stock-swap-reader";
export const SWITCH = "STOCK_TOKEN_HISTORY_READER";

export const TICK_MS = 5 * 60_000;
export const FIRST_TICK_MS = 90_000;
export const LEASE_TTL_MS = 10 * 60_000;
export const CHUNK_BLOCKS = 9_000;           // the keyed lane's getLogs range cap on this chain is 10,000
export const ADDRESSES_PER_READ = 10;        // the public lane takes at most 10 addresses a filter
export const SAFE_LAG_BLOCKS = 600;          // about a minute under the head: a lane a little behind it never reads as "no swaps"
export const PUBLIC_LOG_DEPTH_BLOCKS = 100;  // the public lane serves logs only this close to its head
export const MIN_SPLIT_BLOCKS = 500;         // a refused range is halved down to this, then the chunk fails
// The keyed lane's share of the shared daily ceiling (src/upstream-hard-caps.js
// HARD_CAP_SHARES), and the fraction of the ceiling past which the reader
// makes no keyed read at all, so paid tools keep the rest of the day.
export const KEYED_SHARE = "stock-swap-reader";
export const CEILING_YIELD_FRACTION = 0.9;
export const MAX_CALLS_PER_TICK = 40;
export const MAX_CALLS_PER_DAY = 8_000;
export const BACKFILL_DAYS = 30;
export const RETAIN_DAYS = 90;
export const HOURS_KEPT = 49;
export const OK_LAG_SECONDS = 20 * 60;       // newest covered block at most this old: "ok"
export const STALLED_AFTER_MS = 45 * 60_000; // no advance for this long while on: "stalled"
export const READ_REUSE_MS = 60_000;         // a serving process re-reads the body at most this often
export const STATS_MAX_LAG_SECONDS = 15 * 60; // 24-hour fields need coverage this close to the answer's block

const BODY_VERSION = 1;
const DAY_S = 86_400;
const HOUR_S = 3_600;

class BudgetSpent extends Error {}
class ReaderStop extends Error {}

// A lane's refusal of a getLogs range or of its response size (the keyed
// lane on this chain: "Log response size exceeded. You can make eth_getLogs
// requests with up to a 5,000 block range ..."), answered by splitting.
const RANGE_REFUSAL_RE = /response size exceeded|up to an? [\d,]+ block range|block range (?:is )?too (?:large|wide)|range too large|query returned more than|exceeds? (?:max )?(?:range|results)|too many blocks|limited to a \d+ range/i;
export const isRangeRefusal = (e) => RANGE_REFUSAL_RE.test(String(e?.message || e || ""));

const yieldTurn = () => new Promise((r) => setImmediate(r));
const lc = (s) => String(s || "").toLowerCase();
const poolsKeyOf = (pools) => pools.map((p) => lc(p.pool)).sort().join(",");

/** The pools as the reader walks them: lower-case address, side, decimals. */
export function readerPools(pools) {
  return pools.map((p) => ({ pool: lc(p.pool), baseIsToken0: !!p.baseIsToken0, baseDecimals: p.baseDecimals, quoteDecimals: p.quoteDecimals }));
}

function validBody(b, key) {
  return b && typeof b === "object" && b.v === BODY_VERSION && b.pools === key
    && b.lo && Number.isFinite(b.lo.block) && Number.isFinite(b.lo.ts)
    && b.hi && Number.isFinite(b.hi.block) && Number.isFinite(b.hi.ts)
    && b.days && typeof b.days === "object" && b.hours && typeof b.hours === "object";
}

/** A first body: nothing covered yet, at the head; the backfill floor is a UTC midnight. */
export function freshBody(pools, head, budget = null) {
  const floorTs = dayStartOf(dayKeyOf(head.ts)) - BACKFILL_DAYS * DAY_S;
  const days = {}, hours = {};
  for (const p of pools) { days[p.pool] = {}; hours[p.pool] = {}; }
  return {
    v: BODY_VERSION, pools: poolsKeyOf(pools), floorTs, backfillDone: false,
    lo: { block: head.block + 1, ts: head.ts }, hi: { block: head.block, ts: head.ts },
    days, hours, budget: budget || null, advancedAt: null,
  };
}

/** Drop daily bars past RETAIN_DAYS and hourly bars past HOURS_KEPT. */
export function pruneBody(body, nowTs) {
  const dayFloor = dayKeyOf(dayStartOf(dayKeyOf(nowTs)) - (RETAIN_DAYS - 1) * DAY_S);
  const hourFloor = hourKeyOf(body.hi.ts - HOURS_KEPT * HOUR_S);
  for (const m of Object.values(body.days)) for (const k of Object.keys(m)) if (k < dayFloor) delete m[k];
  for (const m of Object.values(body.hours)) for (const k of Object.keys(m)) if (k < hourFloor) delete m[k];
  return body;
}

/** The first second the stored bars cover completely, or null when nothing is covered. */
export function coverageStartOf(body, nowTs) {
  if (!body || body.hi.block < body.lo.block) return null;
  const retention = dayStartOf(dayKeyOf(nowTs)) - (RETAIN_DAYS - 1) * DAY_S;
  // Block lo-1 can share lo's second, so an unfinished walk claims the next one.
  return Math.max(body.backfillDone ? body.floorTs : body.lo.ts + 1, retention);
}

function makeBudget(stored, nowTs) {
  const day = dayKeyOf(nowTs);
  const usedToday = stored && stored.day === day && Number.isFinite(stored.calls) ? stored.calls : 0;
  const limit = Math.max(0, Math.min(MAX_CALLS_PER_TICK, MAX_CALLS_PER_DAY - usedToday));
  let used = 0;
  return {
    get used() { return used; },
    get left() { return limit - used; },
    take(n = 1) { if (used + n > limit) throw new BudgetSpent("read budget spent"); used += n; },
    stored: () => ({ day, calls: usedToday + used }),
  };
}

const hexBlock = (n) => "0x" + n.toString(16);

/**
 * The reader. Every dependency is injected so the offline suite drives it on
 * recorded and stubbed chain answers:
 *   pools        readerPools(...) list
 *   rpc          (method, params) -> result: head and header reads
 *   logsRead     (filter, { head }) -> logs: getLogs
 *   doc          a json-document (createJsonDocument)
 *   now          () -> ms
 *   lease        (name, opts, fn) -> withLease's answer
 *   leaseOwner   the lease owner (tests run two readers in one process)
 */
export function createStockSwapReader({ pools, rpc, logsRead, doc, now = () => Date.now(), lease = withLease, leaseOwner, log = () => {}, keyedGate = () => null }) {
  const meta = new Map(pools.map((p) => [p.pool, p]));
  const groups = [];
  for (let i = 0; i < pools.length; i += ADDRESSES_PER_READ) groups.push(pools.slice(i, i + ADDRESSES_PER_READ).map((p) => p.pool));
  const key = poolsKeyOf(pools);
  let last = null; // the last tick's summary (operator view)

  async function readHead(budget) {
    budget.take();
    const b = await rpc("eth_getBlockByNumber", ["latest", false]);
    const block = Number.parseInt(b?.number, 16), ts = Number.parseInt(b?.timestamp, 16);
    if (!Number.isFinite(block) || !Number.isFinite(ts)) throw new Error("the chain answered no latest block");
    return { block, ts };
  }
  async function blockTs(budget, n) {
    budget.take();
    const b = await rpc("eth_getBlockByNumber", [hexBlock(n), false]);
    const ts = Number.parseInt(b?.timestamp, 16);
    if (!Number.isFinite(ts)) throw new Error(`the chain answered no time for block ${n}`);
    return ts;
  }

  /** One chunk [a, b]: every pool's swaps bucketed, or a throw (nothing applied). */
  async function readChunk(budget, head, a, b, lowTs, highTsKnown) {
    const logs = [];
    // One group's range; a lane that refuses the range or the response size
    // gets the two halves instead, down to MIN_SPLIT_BLOCKS. Every request
    // counts against the budget and passes the keyed gate; nothing read here
    // is applied unless the whole chunk answers.
    async function readRange(group, from, to) {
      budget.take();
      const stop = keyedGate();
      if (stop) throw new ReaderStop(stop);
      let got;
      try {
        got = await logsRead({ address: group.length === 1 ? group[0] : group, topics: [V3_SWAP_TOPIC], fromBlock: hexBlock(from), toBlock: hexBlock(to) }, { head: head.block });
      } catch (e) {
        if (!isRangeRefusal(e) || to - from + 1 <= MIN_SPLIT_BLOCKS) throw e;
        const mid = from + Math.floor((to - from) / 2);
        await readRange(group, from, mid);
        await readRange(group, mid + 1, to);
        return;
      }
      if (!Array.isArray(got)) throw new Error("getLogs answered no list");
      const inGroup = new Set(group);
      for (const l of got) {
        const bn = Number.parseInt(l?.blockNumber, 16);
        if (!inGroup.has(lc(l?.address)) || lc(l?.topics?.[0]) !== V3_SWAP_TOPIC || !(bn >= from && bn <= to)) throw new Error("getLogs answered a log outside the filter");
        logs.push(l);
      }
    }
    for (const group of groups) await readRange(group, a, b);
    const highTs = highTsKnown ?? await blockTs(budget, b);
    const swaps = [];
    for (const l of logs) {
      const p = meta.get(lc(l.address));
      const s = decodeSwapLog(l, p);
      if (s) { s.pool = p.pool; swaps.push(s); }
    }
    const untimed = [...new Set(swaps.filter((s) => s.ts == null).map((s) => s.block))].sort((x, y) => x - y);
    const hourOf = untimed.length ? await hoursOfBlocks(untimed, lowTs, highTs, (n) => blockTs(budget, n)) : null;
    for (const s of swaps) s.hour = s.ts == null ? hourOf.get(s.block) : hourKeyOf(s.ts);
    swaps.sort(chainOrder);
    return { swaps, highTs };
  }

  function apply(body, swaps, direction) {
    const byPool = new Map();
    for (const s of swaps) { let l = byPool.get(s.pool); if (!l) byPool.set(s.pool, (l = [])); l.push(s); }
    for (const [pool, list] of byPool) {
      const { days, hours } = barsOfSwaps(list);
      foldBars(body.days[pool] ||= {}, days, direction);
      foldBars(body.hours[pool] ||= {}, hours, direction);
    }
  }

  async function tickUnleased(ctx) {
    const startedMs = now();
    const nowTs = Math.floor(startedMs / 1000);
    const out = { at: new Date(startedMs).toISOString(), calls: 0, forwardChunks: 0, backwardChunks: 0, swaps: 0, stopped: null, saved: false };
    const r = await doc.read({ quiet: true });
    if (!r?.ok) { out.stopped = "store unreadable"; return (last = out); }
    let body = r.exists && validBody(r.body, key) ? r.body : null;
    const budget = makeBudget(r.exists ? r.body?.budget : null, nowTs);
    if (budget.left <= 0) { out.stopped = "daily read budget spent"; return (last = out); }
    let moved = false;
    try {
      const head = await readHead(budget);
      const end = head.block - SAFE_LAG_BLOCKS;
      if (!body) body = freshBody(pools, { block: end, ts: await blockTs(budget, end) }, r.exists ? r.body?.budget : null);
      while (body.hi.block < end) {
        if (ctx.signal?.aborted) { out.stopped = "lease lost or shutting down"; break; }
        const a = body.hi.block + 1, b = Math.min(a + CHUNK_BLOCKS - 1, end);
        const chunk = await readChunk(budget, head, a, b, body.hi.ts, null);
        apply(body, chunk.swaps, "forward");
        body.hi = { block: b, ts: chunk.highTs };
        out.forwardChunks++; out.swaps += chunk.swaps.length; moved = true;
        await yieldTurn();
      }
      while (!body.backfillDone && !out.stopped) {
        if (ctx.signal?.aborted) { out.stopped = "lease lost or shutting down"; break; }
        const b = body.lo.block - 1;
        if (b < 1) { body.backfillDone = true; break; }
        const a = Math.max(1, b - CHUNK_BLOCKS + 1);
        const tsA = await blockTs(budget, a);
        const chunk = await readChunk(budget, head, a, b, tsA, body.lo.ts);
        const floorHour = hourKeyOf(body.floorTs);
        const kept = chunk.swaps.filter((s) => s.hour >= floorHour);
        apply(body, kept, "backward");
        body.lo = { block: a, ts: tsA };
        if (tsA <= body.floorTs || a === 1) body.backfillDone = true;
        out.backwardChunks++; out.swaps += kept.length; moved = true;
        await yieldTurn();
      }
    } catch (e) {
      if (e instanceof ReaderStop) out.stopped = e.message;
      else if (!(e instanceof BudgetSpent)) out.stopped = String(e?.message || e).replace(/https?:\/\/\S+/g, "[lane]").slice(0, 160);
      else out.stopped ||= "tick read budget spent";
    }
    out.calls = budget.used;
    if (!body) return (last = out);
    pruneBody(body, nowTs);
    body.budget = budget.stored();
    if (moved) body.advancedAt = now();
    if (ctx.stillHeld && !ctx.stillHeld()) { out.stopped = "lease lost before the save"; return (last = out); }
    const saved = await doc.saveIfVersion(body, r.exists ? r.version : 0);
    out.saved = !!saved?.ok;
    if (!saved?.ok) out.stopped = saved?.conflict ? "another writer saved first; this tick's chunks are read again next tick" : "store save failed";
    else noteBody(body, now());
    if (out.stopped) log(`[stock-swap-reader] ${out.stopped}`);
    return (last = out);
  }

  /** One tick under the lease: { ran, result? , reason? }. */
  async function tick() {
    return lease(LEASE_NAME, { ttlMs: LEASE_TTL_MS, log, ...(leaseOwner ? { owner: leaseOwner } : {}) }, (ctx) => tickUnleased(ctx || {}));
  }
  return { tick, tickUnleased, lastTick: () => last };
}

// ---- the serving side: the stored body, read at most every READ_REUSE_MS ----
let cachedBody = null; // { at, body }
let reading = null;
let docRef = null;
let started = null; // { on, reason, stop }
let lastTickRef = null;

function noteBody(body, at) { cachedBody = { at, body }; }

export function stockSwapDoc(env = process.env) {
  return (docRef ||= createJsonDocument({ name: STOCK_SWAP_DOC, file: env.STOCK_TOKEN_BARS_FILE || join(existsSync("/data") ? "/data" : tmpdir(), "stock-token-swap-bars.json"), log: () => {} }));
}

/** The stored body (or null: nothing stored, or the store could not be read). Never throws. */
export async function readStockSwapBody({ nowMs = Date.now(), doc = null } = {}) {
  if (cachedBody && nowMs - cachedBody.at < READ_REUSE_MS && nowMs >= cachedBody.at) return cachedBody.body;
  if (!reading) {
    reading = (async () => {
      try {
        const r = await (doc || stockSwapDoc()).read({ quiet: true });
        if (r?.ok) { cachedBody = { at: Date.now(), body: r.exists ? r.body : null }; }
      } catch { /* the previous body, if any, stands */ }
      finally { reading = null; }
    })();
  }
  await reading;
  return cachedBody ? cachedBody.body : null;
}

/** Whether the reader runs in this process (its switch and a history lane). */
export function stockSwapReaderState() {
  return started ? { on: started.on, reason: started.reason } : { on: false, reason: "not started" };
}

/** The one word: off | ok | behind | stalled. */
export function stockSwapReaderStatus({ full = false, nowMs = Date.now() } = {}) {
  const st = stockSwapReaderState();
  let status = "off";
  const body = cachedBody?.body || null;
  if (st.on) {
    if (!body) status = (process.uptime() * 1000 > STALLED_AFTER_MS) ? "stalled" : "behind";
    else if (!Number.isFinite(body.advancedAt) || nowMs - body.advancedAt > STALLED_AFTER_MS) status = "stalled";
    else if (!body.backfillDone || nowMs / 1000 - body.hi.ts > OK_LAG_SECONDS) status = "behind";
    else status = "ok";
    if (!cachedBody || nowMs - cachedBody.at >= READ_REUSE_MS) void readStockSwapBody({ nowMs });
  }
  if (!full) return { status };
  return { status, reader: st.reason, backfillDone: body ? !!body.backfillDone : null, lastTick: lastTickRef ? lastTickRef() : null };
}

/** Start the reader when its switch is on and a lane serves historical logs. Returns a stop function. */
export function startStockSwapReader({ pools, env = process.env, log = console.log, logsRead = null, rpc = null } = {}) {
  const sw = crawlSwitch(SWITCH, env);
  const lanes = evmRpcLanesFor(STOCK_SWAP_CHAIN, env);
  const history = lanes.filter((u) => u !== PUBLICNODE_RPCS.robinhood);
  if (!sw.on) { started = { on: false, reason: sw.reason }; log(`[stock-swap-reader] off (${sw.reason})`); return () => {}; }
  if (!history.length) { started = { on: false, reason: "no lane that serves historical logs (the keyed lane or EVM_RPC_4663)" }; log(`[stock-swap-reader] off (${started.reason})`); return () => {}; }
  const defaults = defaultIo(lanes, history);
  const reader = createStockSwapReader({
    pools: readerPools(pools), rpc: rpc || defaults.rpc, logsRead: logsRead || defaults.logsRead, doc: stockSwapDoc(env),
    log: (m) => console.warn(m), keyedGate: keyedReadGate(history),
  });
  lastTickRef = reader.lastTick;
  const run = contained(LEASE_NAME, () => reader.tick().catch((e) => console.warn(`[stock-swap-reader] tick failed: ${String(e?.message || e).replace(/https?:\/\/\S+/g, "[lane]").slice(0, 160)}`)));
  const first = setTimeout(run, FIRST_TICK_MS); first.unref?.();
  const timer = setInterval(run, TICK_MS); timer.unref?.();
  started = { on: true, reason: sw.reason, stop: () => { clearTimeout(first); clearInterval(timer); } };
  log(`[stock-swap-reader] on (${sw.reason}): every ${TICK_MS / 60_000} min, at most ${MAX_CALLS_PER_TICK} reads a tick and ${MAX_CALLS_PER_DAY} a UTC day`);
  return started.stop;
}

/**
 * The gate every getLogs request passes (logs go to the history lanes): null
 * to go on, or the reason the tick stops. When the first history lane is a
 * host with a shared daily ceiling, the reader stops once the day's count is
 * at CEILING_YIELD_FRACTION of it, and takes a unit of its own share
 * (KEYED_SHARE) for each request; the ceiling itself counts the call when it
 * is made, like every other call to that host.
 */
export function keyedReadGate(history, now = () => Date.now()) {
  let capName = null;
  try { capName = history?.[0] ? hardCapNameForHost(new URL(history[0]).host) : null; } catch { capName = null; }
  return () => {
    if (!capName) return null;
    if (hardCapNear(capName, CEILING_YIELD_FRACTION, now())) return "the keyed lane's shared daily ceiling is near: the rest of the day is left to paid calls";
    if (!takeHardCapShare(KEYED_SHARE, capName, now())) return "the reader's share of the keyed lane's daily ceiling is spent";
    return null;
  };
}

function defaultIo(lanes, history) {
  // Loaded lazily: the logs reader pulls in the revenue module's transport.
  let mod = null;
  const load = async () => (mod ||= await import("./evm-logs-rpc.js").then(async (m) => ({ evmLogsRead: m.evmLogsRead, rpcCall: (await import("./revenue-live.js")).rpcCall })));
  const ordered = [PUBLICNODE_RPCS.robinhood, ...history].filter((u, i, a) => lanes.includes(u) && a.indexOf(u) === i);
  return {
    rpc: async (method, params) => (await load()).rpcCall(ordered, method, params, 8000),
    logsRead: async (filter, { head }) => (await load()).evmLogsRead(filter, { caller: "stock-swap-reader", chain: "robinhood", rpcs: history, head, maxDepthBlocks: PUBLIC_LOG_DEPTH_BLOCKS }),
  };
}

// ---- answers from a stored body (pure) ---------------------------------------

/**
 * Daily bars for `pools` over the last `days` UTC days (today included),
 * from `body`. Picks the pool with the most quote volume over the window.
 */
export function historyFromBody(body, pools, { days, nowTs }) {
  const today = dayKeyOf(nowTs);
  const windowStart = dayStartOf(today) - (days - 1) * DAY_S;
  const fromKey = dayKeyOf(windowStart);
  const covStart = coverageStartOf(body, nowTs);
  const covEnd = body && covStart != null ? body.hi.ts : null;
  const perPool = pools.map((p) => {
    const m = body?.days?.[lc(p.pool)] || {};
    const keys = Object.keys(m).filter((k) => k >= fromKey && k <= today).sort();
    const volumeQuote = keys.reduce((a, k) => a + m[k][BAR.VOL_QUOTE], 0);
    const swaps = keys.reduce((a, k) => a + m[k][BAR.SWAPS], 0);
    return { p, keys, m, volumeQuote, swaps };
  });
  const best = perPool.slice().sort((x, y) => y.volumeQuote - x.volumeQuote || y.swaps - x.swaps)[0];
  let covered = 0;
  if (covStart != null) for (let i = 0; i < days; i++) { const s = windowStart + i * DAY_S; if (s + DAY_S > covStart && s <= covEnd) covered++; }
  const bars = best ? best.keys.map((k) => {
    const v = barView(k, best.m[k]);
    const dayStart = dayStartOf(k);
    v.complete = covStart != null && covStart <= dayStart && covEnd >= dayStart + DAY_S - 1;
    return v;
  }) : [];
  return {
    pool: best && best.swaps > 0 ? best.p : null,
    bars: best && best.swaps > 0 ? bars : [],
    pools: perPool.map((x) => ({ pool: x.p.pool, feeTier: x.p.fee, volumeQuote: Number(x.volumeQuote.toPrecision(10)), swaps: x.swaps })),
    windowStart, coverageStart: covStart, coverageEnd: covEnd,
    coverageStartBlock: covStart == null ? null : body.lo.block, coverageEndBlock: covStart == null ? null : body.hi.block,
    coveredDays: covered,
    coversWindow: covStart != null && covStart <= windowStart,
  };
}

/**
 * The 24-hour fields for one pool at `asOfTs` with the pool's current price:
 * the window starts at the UTC hour 24 hours before the answer's hour, so it
 * spans 24 to 25 hours. Null fields carry the reason in `reason`.
 */
export function stats24hFromBody(body, pool, { asOfTs, price, nowTs = asOfTs }) {
  const nulls = (reason) => ({ change24h: null, change24hPct: null, volume24h: null, high24h: null, low24h: null, swaps24h: null, windowStart: null, reason });
  const covStart = coverageStartOf(body, nowTs);
  if (covStart == null) return nulls("the swap reader has stored no coverage on this server");
  const windowStart = hourStartOf(hourKeyOf(asOfTs)) - 24 * HOUR_S;
  if (covStart > windowStart) return nulls("the stored swap coverage starts inside the last 24 hours");
  if (asOfTs - body.hi.ts > STATS_MAX_LAG_SECONDS) return nulls(`the stored swap coverage ends more than ${STATS_MAX_LAG_SECONDS / 60} minutes before this block`);
  const hours = body.hours?.[lc(pool)] || {};
  const fromKey = hourKeyOf(windowStart);
  const inWindow = Object.keys(hours).filter((k) => k >= fromKey).sort();
  let volume = 0, swaps = 0, high = -Infinity, low = Infinity;
  for (const k of inWindow) { const b = hours[k]; volume += b[BAR.VOL_QUOTE]; swaps += b[BAR.SWAPS]; high = Math.max(high, b[BAR.HIGH]); low = Math.min(low, b[BAR.LOW]); }
  // The price entering the window: the last swap before it, from the hourly
  // bars, else the close of the last daily bar before the window's day.
  const before = Object.keys(hours).filter((k) => k < fromKey).sort();
  let ref = before.length ? hours[before[before.length - 1]][BAR.CLOSE] : null;
  if (ref == null) {
    const days = body.days?.[lc(pool)] || {};
    const dk = Object.keys(days).filter((k) => k < dayKeyOf(windowStart)).sort();
    if (dk.length) ref = days[dk[dk.length - 1]][BAR.CLOSE];
  }
  const out = {
    change24h: ref != null && price != null ? Number((price - ref).toPrecision(10)) : null,
    change24hPct: ref != null && price != null ? Number((((price - ref) / ref) * 100).toFixed(4)) : null,
    volume24h: Number(volume.toPrecision(10)),
    high24h: swaps ? high : null,
    low24h: swaps ? low : null,
    swaps24h: swaps,
    windowStart: new Date(windowStart * 1000).toISOString(),
    reason: null,
  };
  if (!swaps && ref == null) out.reason = "no swap in the window and none before it in the stored coverage";
  else if (!swaps) out.reason = "no swap in the window: high and low are null";
  else if (ref == null) out.reason = "no swap before the window in the stored coverage: change is null";
  return out;
}

export const __test = { BudgetSpent, ReaderStop, makeBudget, validBody, poolsKeyOf, resetServing: () => { cachedBody = null; reading = null; docRef = null; started = null; lastTickRef = null; }, noteBody };

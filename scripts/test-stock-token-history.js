// scripts/test-stock-token-history.js
// Offline suite for the stock token swap reader (src/stock-swap-reader.js),
// its bars (src/stock-swap-bars.js), stock-token-history and the 24-hour
// fields of stock-token-price. No network: one recorded Swap log
// (scripts/fixtures/stock-swap-log.json) and a stub chain whose blocks,
// times and Swap logs are generated.
//
// Pins:
//   * a Swap log decodes to the pool price and volumes in both token orders;
//   * swaps either side of a UTC midnight land in two days and two hours,
//     with or without the lane's blockTimestamp (header reads then classify);
//   * the walk resumes from the stored range after a restart and after a
//     failed read: the stored bars equal one pass over every swap (no double
//     count, no gap), and the backfill stops at its floor;
//   * every tick stays inside MAX_CALLS_PER_TICK, and the day inside
//     MAX_CALLS_PER_DAY across restarts;
//   * the lease: a second tick while one runs reads nothing; a held lease
//     reads nothing;
//   * history: partial fields when coverage is shorter than asked, a 503
//     (never charged) while the reader is on and nothing is covered, no bar
//     for a day with no swap, the published example's keys;
//   * stock-token-price: 24-hour fields from the hourly bars when coverage
//     spans the window, null with the reason otherwise; the status word.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonDocument } from "../src/json-document.js";
import { withLease } from "../src/state-db.js";
import { priceFromSqrtPriceX96 } from "../src/onchain-pool-price.js";
import {
  V3_SWAP_TOPIC, decodeSwapLog, barsOfSwaps, foldBars, chainOrder, hourKeyOf, dayKeyOf, mergeBar,
} from "../src/stock-swap-bars.js";
import {
  createStockSwapReader, readerPools, MAX_CALLS_PER_TICK, MAX_CALLS_PER_DAY, CHUNK_BLOCKS, BACKFILL_DAYS,
  SAFE_LAG_BLOCKS, MIN_SPLIT_BLOCKS, isRangeRefusal, keyedReadGate, KEYED_SHARE, CEILING_YIELD_FRACTION, historyFromBody, stats24hFromBody, coverageStartOf, stockSwapReaderStatus, __test as readerTest,
} from "../src/stock-swap-reader.js";
import {
  STOCK_TOKENS, STOCK_TOKEN_TOOLS, STOCK_TOKEN_READER_POOLS, stockTokenHistory, stockTokenPrice, HISTORY_BARS_BASIS, HISTORY_MAX_DAYS,
} from "../src/tools/stock-token-kit.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { takeHardCap, hardCapShareStatus, _resetHardCaps } from "../src/upstream-hard-caps.js";

let fail = 0, pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };
const near = (a, b, rel = 1e-9) => Math.abs(a - b) <= Math.abs(b) * rel;
const guard = setTimeout(() => { console.error("FAIL - the suite did not finish in time"); process.exit(1); }, 120_000);

function bigSqrt(n) {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}
const w = (v) => (BigInt.asUintN(256, BigInt(v))).toString(16).padStart(64, "0");
/** sqrtPriceX96 for `price` (quote per base) with base 18 and quote 6 decimals. */
function sqrtFor(price, baseIsToken0) {
  // token1_raw / token0_raw, scaled by 1e36 to keep precision in BigInt, with p = price x 1e6:
  // base token0: t1/t0 = p x 1e-18, so x1e36 = p x 1e18; base token1: t1/t0 = 1e18 / p, so x1e36 = 1e54 / p.
  const p = BigInt(Math.round(price * 1e6));
  const r = baseIsToken0 ? p * 10n ** 18n : 10n ** 54n / p;
  return bigSqrt((r << 192n) / 10n ** 36n);
}
/** A Swap log: `quote` USDG and `base` tokens (whole units), the pool price after it. */
function swapLog({ pool, baseIsToken0, block, logIndex = 0, ts, price, quote, base, withTs = true }) {
  const q = BigInt(Math.round(quote * 1e6)), b = BigInt(Math.round(base * 1e6)) * 10n ** 12n;
  // The pool takes in quote and pays out base (a buy): quote positive, base negative.
  const a0 = baseIsToken0 ? -b : q, a1 = baseIsToken0 ? q : -b;
  return {
    address: pool, topics: [V3_SWAP_TOPIC, "0x" + "0".repeat(64), "0x" + "0".repeat(64)],
    data: "0x" + w(a0) + w(a1) + w(sqrtFor(price, baseIsToken0)) + w(10n ** 18n) + w(0),
    blockNumber: "0x" + block.toString(16), logIndex: "0x" + logIndex.toString(16),
    ...(withTs ? { blockTimestamp: "0x" + ts.toString(16) } : {}), removed: false,
  };
}

// ---- decode, both token orders ----------------------------------------------
{
  const FIX = JSON.parse(readFileSync(new URL("./fixtures/stock-swap-log.json", import.meta.url), "utf8"));
  const meta = STOCK_TOKENS.find((t) => t.symbol === "META");
  const p = meta.pools.find((x) => x.pool.toLowerCase() === FIX.pool.toLowerCase());
  ok(p && p.baseIsToken0 === false, "the recorded log is from a listed pool whose token is token1");
  const s = decodeSwapLog(FIX.log, { baseIsToken0: false, baseDecimals: 18, quoteDecimals: 6 });
  const sp = BigInt("0x" + FIX.log.data.slice(2 + 128, 2 + 192));
  const independent = 1e12 * 2 ** 192 / Number(sp * sp); // token0 (USDG) per token1, scaled by decimals
  ok(s && near(s.price, independent, 1e-8), `recorded META swap: price ${s?.price} is the sqrtPriceX96 decode (${independent.toFixed(4)})`);
  const a0 = BigInt.asIntN(256, BigInt("0x" + FIX.log.data.slice(2, 66)));
  ok(near(s.volQuote, Number(-a0) / 1e6, 1e-9) && s.volBase > 0 && near(s.volQuote / s.volBase, s.price, 0.01), `volumes are the absolute amounts (${s.volQuote} USDG for ${s.volBase} tokens, about the price)`);
  ok(s.ts === Number.parseInt(FIX.log.blockTimestamp, 16) && s.block === Number.parseInt(FIX.log.blockNumber, 16), "block and the lane's blockTimestamp are read");
  for (const baseIsToken0 of [true, false]) {
    const l = swapLog({ pool: "0x" + "1".repeat(40), baseIsToken0, block: 10, ts: 100, price: 431.25, quote: 862.5, base: 2 });
    const d = decodeSwapLog(l, { baseIsToken0, baseDecimals: 18, quoteDecimals: 6 });
    ok(d && near(d.price, 431.25, 1e-6) && d.volQuote === 862.5 && d.volBase === 2, `base token${baseIsToken0 ? 0 : 1}: price ${d?.price}, volumes ${d?.volQuote}/${d?.volBase}`);
    ok(near(priceFromSqrtPriceX96(sqrtFor(431.25, baseIsToken0), { decimals0: baseIsToken0 ? 18 : 6, decimals1: baseIsToken0 ? 6 : 18, baseIsToken0 }), 431.25, 1e-6), "control: the stub's sqrtPriceX96 is the price under the shared decoder");
  }
  ok(decodeSwapLog({ ...FIX.log, removed: true }, { baseIsToken0: false, baseDecimals: 18, quoteDecimals: 6 }) === null, "a removed log is not a swap");
  ok(decodeSwapLog({ ...FIX.log, data: "0x00" }, { baseIsToken0: false, baseDecimals: 18, quoteDecimals: 6 }) === null, "a short data field is not a swap");
}

// ---- the stub chain -----------------------------------------------------------
// Ten seconds a block, block B0 at T0. Pool A (base token1) swaps every 997
// blocks, pool B (base token0) every 1499, with a pair of swaps either side
// of each UTC midnight; nothing swaps on one whole UTC day (the quiet day).
const POOLS = [
  { pool: "0x" + "a".repeat(40), baseIsToken0: false, baseDecimals: 18, quoteDecimals: 6 },
  { pool: "0x" + "b".repeat(40), baseIsToken0: true, baseDecimals: 18, quoteDecimals: 6 },
];
const NOW_MS = Date.parse("2026-11-28T20:00:00Z");
const NOW_TS = NOW_MS / 1000;
const SPB = 2;
const HEAD = 2_000_000;
const tsOf = (n) => NOW_TS - (HEAD - n) * SPB;
const blockAt = (ts) => HEAD - Math.ceil((NOW_TS - ts) / SPB);
const QUIET_DAY = dayKeyOf(NOW_TS - 5 * 86_400);
const AHEAD = 25_000; // blocks the head moves on in the forward-walk check
function makeSwaps(maxBlock = HEAD + AHEAD) {
  const out = [];
  const lo = blockAt(NOW_TS - (BACKFILL_DAYS + 3) * 86_400);
  for (let n = lo; n <= maxBlock; n++) {
    const day = dayKeyOf(tsOf(n));
    if (day === QUIET_DAY) continue;
    const sec = tsOf(n) % 86_400;
    const edge = sec === 0 || sec === 86_400 - SPB; // the last block before midnight and the first after
    if (n % 997 === 0 || edge) out.push({ pool: POOLS[0].pool, baseIsToken0: false, block: n, logIndex: 1, ts: tsOf(n), price: 100 + (n % 50), quote: 10 + (n % 7), base: 1 });
    // A swap in the very block the first run stops at: a forward walk that read it again would count it twice.
    if (n === HEAD - SAFE_LAG_BLOCKS) out.push({ pool: POOLS[0].pool, baseIsToken0: false, block: n, logIndex: 3, ts: tsOf(n), price: 321, quote: 7, base: 1 });
    if (n % 1499 === 0) out.push({ pool: POOLS[1].pool, baseIsToken0: true, block: n, logIndex: 2, ts: tsOf(n), price: 200 + (n % 30), quote: 20 + (n % 5), base: 2 });
  }
  return out;
}
const ALL = makeSwaps();

// The keyed lane's refusal of a wide address-filtered range, as rpcCall
// relays it (the JSON-RPC error, cut at 120 characters).
const SIZE_REFUSAL = JSON.stringify({ code: -32602, message: "Log response size exceeded. You can make eth_getLogs requests with up to a 5,000 block range and no limit on the response size." }).slice(0, 120);
function stubChain({ withTs = true, failAt = null, refuseOver = null, refuseAt = null } = {}) {
  let head = HEAD;
  const calls = { total: 0, logs: 0, headers: 0, setHead: (n) => { head = n; } };
  const logsByBlock = ALL.map((s) => swapLog({ ...s, withTs }));
  const rpc = async (method, params) => {
    calls.total++;
    if (method !== "eth_getBlockByNumber") throw new Error(`unexpected ${method}`);
    calls.headers++;
    const n = params[0] === "latest" ? head : Number.parseInt(params[0], 16);
    return { number: "0x" + n.toString(16), timestamp: "0x" + tsOf(n).toString(16) };
  };
  const logsRead = async (filter) => {
    calls.total++; calls.logs++;
    const from = Number.parseInt(filter.fromBlock, 16), to = Number.parseInt(filter.toBlock, 16);
    if (to - from + 1 > CHUNK_BLOCKS) throw new Error("range over the lane's cap");
    if (refuseOver != null && to - from + 1 > refuseOver) throw new Error(SIZE_REFUSAL);
    if (refuseAt != null && from <= refuseAt && refuseAt <= to) throw new Error(SIZE_REFUSAL);
    if (failAt && from <= failAt && failAt <= to) { failAt = null; throw new Error("lane timed out"); }
    const addrs = new Set([].concat(filter.address).map((a) => a.toLowerCase()));
    return logsByBlock.filter((l) => addrs.has(l.address) && Number.parseInt(l.blockNumber, 16) >= from && Number.parseInt(l.blockNumber, 16) <= to);
  };
  return { rpc, logsRead, calls };
}
const tmp = mkdtempSync(join(tmpdir(), "a402-stock-history-"));
let docN = 0;
const freshDocFile = () => join(tmp, `bars-${++docN}.json`);
const docAt = (file) => createJsonDocument({ name: "stock-token-swap-bars", file, log: () => {} });

/** Bars from one pass over every swap in [fromTs, toBlock], the walk's expected answer. */
function referenceBars(fromTs, toBlock) {
  const sw = ALL.filter((s) => s.ts >= fromTs && s.block <= toBlock).map((s) => ({ ...decodeSwapLog(swapLog(s), { baseIsToken0: s.baseIsToken0, baseDecimals: 18, quoteDecimals: 6 }), pool: s.pool, hour: hourKeyOf(s.ts) })).sort(chainOrder);
  const days = {}, hours = {};
  for (const p of POOLS) { const b = barsOfSwaps(sw.filter((s) => s.pool === p.pool)); days[p.pool] = b.days; hours[p.pool] = b.hours; }
  return { days, hours };
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sortKeys = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));

async function runToDone({ file, chain, maxTicks = 400, nowMs = NOW_MS, restartEvery = 0, perTick = null }) {
  let reader = null, ticks = 0, last = null;
  for (; ticks < maxTicks; ticks++) {
    if (!reader || (restartEvery && ticks % restartEvery === 0)) reader = createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(file), now: () => nowMs });
    const before = chain.calls.total;
    const r = await reader.tick();
    last = r.result;
    perTick?.(chain.calls.total - before, last);
    const body = (await docAt(file).read()).body;
    if (body?.backfillDone && body.hi.block >= HEAD - SAFE_LAG_BLOCKS) break;
  }
  return { ticks, last, body: (await docAt(file).read()).body };
}

// ---- a full walk: resume across restarts, bounded ticks, floor ----------------
{
  const chain = stubChain();
  let maxTick = 0;
  const file = freshDocFile();
  const r = await runToDone({ file, chain, restartEvery: 1, perTick: (n) => { maxTick = Math.max(maxTick, n); } });
  const body = r.body;
  ok(body && body.backfillDone, `the walk finishes its backfill in ${r.ticks + 1} ticks, a new reader on the stored body every tick`);
  ok(maxTick <= MAX_CALLS_PER_TICK && maxTick > 0, `every tick stays inside ${MAX_CALLS_PER_TICK} reads (most ${maxTick})`);
  ok(body.floorTs === Date.parse(`${dayKeyOf(tsOf(HEAD - SAFE_LAG_BLOCKS))}T00:00:00Z`) / 1000 - BACKFILL_DAYS * 86_400, `the backfill floor is the UTC midnight ${BACKFILL_DAYS} days back`);
  ok(coverageStartOf(body, NOW_TS) === body.floorTs, "coverageStart is the floor once the backfill is done");
  const ref = referenceBars(body.floorTs, body.hi.block);
  ok(same(sortKeys(body.days[POOLS[0].pool]), sortKeys(ref.days[POOLS[0].pool])) && same(sortKeys(body.days[POOLS[1].pool]), sortKeys(ref.days[POOLS[1].pool])), "stored daily bars equal one pass over every swap since the floor (no double count, no gap)");
  const refHours = (p) => Object.fromEntries(Object.entries(ref.hours[p]).filter(([k]) => k >= hourKeyOf(body.hi.ts - 49 * 3600)));
  ok(same(sortKeys(body.hours[POOLS[0].pool]), sortKeys(refHours(POOLS[0].pool))), "stored hourly bars equal the pass's last 49 hours");
  ok(!Object.keys(body.days[POOLS[0].pool]).some((k) => k < dayKeyOf(body.floorTs)), "no bar before the floor day");
  ok(!(QUIET_DAY in body.days[POOLS[0].pool]) && !(QUIET_DAY in body.days[POOLS[1].pool]), "a day with no swap has no bar");
  // Midnight: the last block before it and the first after are two days and two hours.
  const mid = Date.parse(`${dayKeyOf(NOW_TS - 2 * 86_400)}T00:00:00Z`) / 1000;
  const before = dayKeyOf(mid - 1), after = dayKeyOf(mid);
  const dA = body.days[POOLS[0].pool];
  ok(dA[before][8] === blockAt(mid - SPB), `the block at 23:59:58 closes ${before}`);
  ok(dA[after][7] === blockAt(mid), `the block at 00:00:00 opens ${after}`);
  ok(body.budget.calls <= MAX_CALLS_PER_DAY, "the day's reads are counted in the stored body");
  globalThis.__fullBody = body;
  globalThis.__fullCalls = chain.calls;
}

// ---- the head moves on: the forward walk from the stored newest block --------
{
  const chain = stubChain();
  const file = freshDocFile();
  await runToDone({ file, chain });
  chain.calls.setHead(HEAD + AHEAD);
  let body = null;
  for (let i = 0; i < 20; i++) {
    await createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(file), now: () => NOW_MS }).tick();
    body = (await docAt(file).read()).body;
    if (body.hi.block >= HEAD + AHEAD - SAFE_LAG_BLOCKS) break;
  }
  ok(body.hi.block === HEAD + AHEAD - SAFE_LAG_BLOCKS, `the forward walk reaches the new head less its lag (${body.hi.block})`);
  const ref = referenceBars(body.floorTs, body.hi.block);
  ok(same(sortKeys(body.days[POOLS[0].pool]), sortKeys(ref.days[POOLS[0].pool])) && same(sortKeys(body.days[POOLS[1].pool]), sortKeys(ref.days[POOLS[1].pool])), "after the forward walk the bars still equal one pass (the block the first run stopped at is counted once)");
}

// ---- without blockTimestamp: header reads classify, same bars -------------------
{
  const chain = stubChain({ withTs: false });
  const file = freshDocFile();
  const r = await runToDone({ file, chain });
  ok(r.body?.backfillDone && same(r.body.days, globalThis.__fullBody.days) && same(r.body.hours, globalThis.__fullBody.hours), "logs without the lane's blockTimestamp give the same days and hours (classified by header reads)");
  ok(chain.calls.headers > globalThis.__fullCalls.headers, `those header reads are made (${chain.calls.headers} against ${globalThis.__fullCalls.headers} with times on the logs)`);
}

// ---- a lane that refuses the range size: halves, same bars, never a partial chunk ----
{
  ok(isRangeRefusal(new Error(SIZE_REFUSAL)) && isRangeRefusal("Log response size exceeded.") && !isRangeRefusal(new Error("lane timed out")) && !isRangeRefusal(new Error("execution reverted")), "the keyed lane's size refusal (as relayed, cut short) reads as a range refusal; a timeout or a revert does not");
  const chain = stubChain({ refuseOver: 5_000 });
  const file = freshDocFile();
  let maxTick = 0;
  const r = await runToDone({ file, chain, perTick: (n) => { maxTick = Math.max(maxTick, n); } });
  ok(r.body?.backfillDone && same(r.body.days, globalThis.__fullBody.days) && same(r.body.hours, globalThis.__fullBody.hours), "a lane that refuses 9,000-block ranges gets halves, and the bars equal the clean walk's");
  ok(maxTick <= MAX_CALLS_PER_TICK && chain.calls.logs > globalThis.__fullCalls.logs, `the halves count against the tick bound (most ${maxTick} a tick, ${chain.calls.logs} getLogs against ${globalThis.__fullCalls.logs})`);
  // A lane that refuses everything down to the floor: the chunk fails whole.
  const hard = stubChain({ refuseAt: HEAD - SAFE_LAG_BLOCKS - 100 }); // the chunk's lower half answers, its upper part never does
  const hf = freshDocFile();
  const t = await createStockSwapReader({ pools: POOLS, rpc: hard.rpc, logsRead: hard.logsRead, doc: docAt(hf), now: () => NOW_MS }).tick();
  const hb = (await docAt(hf).read()).body;
  ok(/response size exceeded/i.test(t.result.stopped) && hb.lo.block === hb.hi.block + 1 && t.result.backwardChunks === 0, `refused at every size around one block: halved down to ${MIN_SPLIT_BLOCKS} blocks, then the tick stops with the reason and applies nothing (${t.result.stopped?.slice(0, 50)})`);
  ok(hard.calls.logs > 6 && Object.values(hb.days).every((m) => !Object.keys(m).length), `no bar from the refused chunk's halves that did answer (${hard.calls.logs} getLogs made)`);
  ok(t.result.calls <= MAX_CALLS_PER_TICK, `every halving request is counted (${t.result.calls} reads)`);
}

// ---- the keyed gate: a stop before any further getLogs ----------------------------
{
  const chain = stubChain();
  let n = 0;
  const gated = createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(freshDocFile()), now: () => NOW_MS, keyedGate: () => (++n > 3 ? "ceiling near" : null) });
  const t = await gated.tick();
  ok(t.result.stopped === "ceiling near" && chain.calls.logs === 3, `the gate's stop ends the tick before the next getLogs (${chain.calls.logs} made)`);
  // The real gate over the shared ceiling and the reader's share.
  const saved = { cap: process.env.HARDCAP_ALCHEMY_CALLS, share: process.env.STOCK_SWAP_READER_KEYED_DAILY_MAX };
  process.env.HARDCAP_ALCHEMY_CALLS = "100";
  process.env.STOCK_SWAP_READER_KEYED_DAILY_MAX = "5";
  _resetHardCaps();
  const keyed = ["https://robinhood-mainnet.g.alchemy.com/v2/k"];
  const g = keyedReadGate(keyed);
  ok(keyedReadGate(["https://robinhood-rpc.publicnode.com"])() === null, "a lane with no shared ceiling is not gated");
  ok(g() === null && hardCapShareStatus()[KEYED_SHARE].usedToday === 1, "a keyed read takes a unit of the reader's own share");
  for (let i = 0; i < 4; i++) g();
  ok(/share .* is spent/.test(g() || ""), "past its share the reader makes no keyed read");
  _resetHardCaps();
  process.env.STOCK_SWAP_READER_KEYED_DAILY_MAX = "50";
  for (let i = 0; i < Math.floor(100 * CEILING_YIELD_FRACTION) - 1; i++) takeHardCap("alchemy");
  ok(g() === null, "under nine tenths of the ceiling the reader reads");
  takeHardCap("alchemy");
  ok(/ceiling is near/.test(g() || ""), "at nine tenths of the shared ceiling (paid calls included) the reader yields");
  for (const [k, v] of [["HARDCAP_ALCHEMY_CALLS", saved.cap], ["STOCK_SWAP_READER_KEYED_DAILY_MAX", saved.share]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  _resetHardCaps();
}

// ---- a failed read mid-walk: the chunk is not applied, the next tick resumes ----
{
  const chain = stubChain({ failAt: HEAD - SAFE_LAG_BLOCKS - 5 * CHUNK_BLOCKS });
  const file = freshDocFile();
  let stopped = null;
  const r = await runToDone({ file, chain, perTick: (_, last) => { if (last?.stopped && !/budget/.test(last.stopped)) stopped = last.stopped; } });
  ok(/timed out/.test(String(stopped)), `a read that fails stops the tick and says why (${stopped})`);
  ok(same(r.body.days, globalThis.__fullBody.days), "after it, the stored bars equal the clean walk's (the failed chunk was read again, once)");
}

// ---- the day's budget holds across a restart ----------------------------------
{
  const chain = stubChain();
  const file = freshDocFile();
  const doc = docAt(file);
  await doc.save({ budget: { day: dayKeyOf(NOW_TS), calls: MAX_CALLS_PER_DAY - 5 } });
  const reader = createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(file), now: () => NOW_MS });
  const r = await reader.tick();
  ok(chain.calls.total <= 5, `with ${MAX_CALLS_PER_DAY - 5} reads already spent today the tick makes at most 5 (${chain.calls.total})`);
  const again = await createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(file), now: () => NOW_MS }).tick();
  ok(chain.calls.total <= 5 && (await docAt(file).read()).body.budget.calls <= MAX_CALLS_PER_DAY, `a restarted reader reads the day's count back: both ticks together stay inside the day (${chain.calls.total})`);
  const spentFile = freshDocFile();
  await docAt(spentFile).save({ budget: { day: dayKeyOf(NOW_TS), calls: MAX_CALLS_PER_DAY } });
  const before = chain.calls.total;
  const spent = await createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(spentFile), now: () => NOW_MS }).tick();
  ok(spent.result?.stopped === "daily read budget spent" && chain.calls.total === before, "a reader whose stored day is spent makes no read");
  void again;
  const tomorrow = await createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(file), now: () => NOW_MS + 86_400_000 }).tick();
  ok(chain.calls.total > 5 && tomorrow.result?.calls <= MAX_CALLS_PER_TICK, "the next UTC day reads again");
  void r;
}

// ---- the lease: one reader at a time ------------------------------------------
{
  const chain = stubChain();
  const file = freshDocFile();
  const a = createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(file), now: () => NOW_MS, lease: withLease });
  const b = createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(file), now: () => NOW_MS, lease: withLease });
  const [ra, rb] = await Promise.all([a.tick(), b.tick()]);
  ok(ra.ran !== rb.ran && [ra, rb].some((x) => x.ran === false && x.reason === "busy"), `two ticks at once: one runs, the other answers busy (${ra.ran}/${rb.ran})`);
  const held = createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(freshDocFile()), now: () => NOW_MS, lease: async () => ({ ran: false, reason: "held" }) });
  const before = chain.calls.total;
  const rh = await held.tick();
  ok(rh.ran === false && chain.calls.total === before, "under another holder's lease the tick makes no read");
}

// ---- history answers ------------------------------------------------------------
const kitPools = [{ pool: POOLS[0].pool, fee: 500 }, { pool: POOLS[1].pool, fee: 3000 }];
{
  const body = globalThis.__fullBody;
  const h = historyFromBody(body, kitPools, { days: 7, nowTs: NOW_TS });
  const maxVol = maxOf(h.pools.map((x) => x.volumeQuote));
  ok(h.pool && h.pools.find((x) => x.pool === h.pool.pool).volumeQuote === maxVol && h.pools.some((x) => x.volumeQuote < maxVol), `the pool with the most quote volume in the window is chosen (${h.pool?.pool.slice(0, 6)})`);
  ok(h.coveredDays === 7 && h.coversWindow, "a window inside coverage is fully covered");
  ok(!h.bars.some((b) => b.date === QUIET_DAY) && h.bars.length === 6, `no bar for the quiet day (${h.bars.length} bars for 7 days)`);
  ok(h.bars[h.bars.length - 1].complete === false && h.bars[0].complete === true, "today's bar is marked incomplete, a covered past day complete");
  const long = historyFromBody(body, kitPools, { days: 60, nowTs: NOW_TS });
  ok(long.coveredDays === BACKFILL_DAYS + 1 && !long.coversWindow, `60 days asked, ${long.coveredDays} covered (the floor day through today)`);
}

// ---- the tool: partial fields, the 503 while building, the example ------------
{
  const def = STOCK_TOKEN_TOOLS.find((t) => t.slug === "stock-token-history");
  ok(def && ![...FREE_TIER_SLUGS].includes("stock-token-history"), "stock-token-history is wallet-only (not on the free tier)");
  ok(def.description.includes(HISTORY_BARS_BASIS) && !/\$\d/.test(def.description), "the description states the bars basis and types no price");
  // A body over the real listed pools, covering only the last two days.
  const nvda = STOCK_TOKENS.find((t) => t.symbol === "NVDA");
  const p0 = nvda.pools[0].pool.toLowerCase();
  const day = (k) => Date.parse(`${k}T00:00:00Z`) / 1000;
  const today = dayKeyOf(NOW_TS), yest = dayKeyOf(NOW_TS - 86_400);
  const body = {
    v: 1, pools: readerTest.poolsKeyOf(readerPools(STOCK_TOKEN_READER_POOLS)), floorTs: day(yest) - 30 * 86_400, backfillDone: false,
    lo: { block: 1000, ts: day(yest) - 1 }, hi: { block: 9000, ts: NOW_TS - 120 },
    days: { [p0]: { [yest]: [147, 149, 146, 148, 1000, 6.8, 20, 1001, 5000], [today]: [148, 150, 147.5, 149.5, 500, 3.4, 9, 5100, 8900] } },
    hours: { [p0]: { [hourKeyOf(NOW_TS - 30 * 3600)]: [146, 146, 146, 146.5, 10, 0.07, 1, 1001, 1001], [hourKeyOf(NOW_TS - 3600)]: [149, 150, 148.8, 149.5, 50, 0.33, 2, 8800, 8900] } },
    budget: null, advancedAt: NOW_MS - 60_000,
  };
  const a = await stockTokenHistory({ symbol: "nvda", days: "7" }, { bars: async () => body, readerOn: () => true, nowMs: () => NOW_MS });
  ok(a.partial === true && a.complete === false && a.truncated === true && a.matched === 7 && a.returned === 2 && a.coveredDays === 2, `coverage shorter than asked: partial with the shared fields (${a.returned} of ${a.matched} days)`);
  ok(/not covered, which is not the same as no swaps/.test(a.partialReason) && a.coverageStart === new Date((day(yest)) * 1000).toISOString(), `the reason and coverageStart are stated (${a.coverageStart})`);
  ok(a.bars.length === 2 && a.bars[0].date === yest && a.bars[0].complete === true && a.bars[1].complete === false, "the two covered days' bars, yesterday complete, today in progress");
  ok(a.isExchangePrice === false && a.consolidated === false && /not investment advice/.test(a.label) && /built from on-chain Uniswap v3 pool swaps/.test(a.label) && a.barsBasis === HISTORY_BARS_BASIS && a.holderRestriction, "the label, flags and the bars basis ride on the answer");
  const exKeys = Object.keys(def.discovery.output.example).sort();
  ok(same(Object.keys(a).filter((k) => !["requestedExceededMax", "requestedMax", "maxNote"].includes(k)).sort(), exKeys), "the answer's keys are the published example's keys");
  const clamped = await stockTokenHistory({ symbol: "NVDA", days: 500 }, { bars: async () => body, readerOn: () => true, nowMs: () => NOW_MS });
  ok(clamped.days === HISTORY_MAX_DAYS && clamped.requestedExceededMax === true, "days above the maximum are clamped and said so");
  let e400 = null; try { await stockTokenHistory({ symbol: "NVDA", days: "2.5" }, { bars: async () => body }); } catch (e) { e400 = e; }
  ok(e400?.statusCode === 400 && /days/.test(e400.message), "a fractional days is a 400 naming the field");
  let e503 = null; try { await stockTokenHistory({ symbol: "NVDA", days: 7 }, { bars: async () => null, readerOn: () => true, nowMs: () => NOW_MS }); } catch (e) { e503 = e; }
  ok(e503?.statusCode === 503 && /still being built/.test(e503.message), "nothing covered while the reader is on: 503, never a charged empty answer");
  let off = null; try { await stockTokenHistory({ symbol: "NVDA", days: 7 }, { bars: async () => null, readerOn: () => false, readerReason: () => "STOCK_TOKEN_HISTORY_READER is off", nowMs: () => NOW_MS }); } catch (e) { off = e; }
  ok(off?.statusCode === 503 && /swap reader does not run here \(STOCK_TOKEN_HISTORY_READER is off\)/.test(off.message) && off.reason === "history_reader_off", `reader off and nothing stored: an uncharged 503 with the reason, never a charged empty answer (${off?.statusCode} ${String(off?.message).slice(0, 120)})`);
  const offCovered = await stockTokenHistory({ symbol: "NVDA", days: 7 }, { bars: async () => body, readerOn: () => false, nowMs: () => NOW_MS });
  ok(offCovered.coveredDays > 0 && Array.isArray(offCovered.bars), "(control) reader off with stored coverage still answers what is stored");
  const quiet = await stockTokenHistory({ symbol: "TSLA", days: 7 }, { bars: async () => body, readerOn: () => true, nowMs: () => NOW_MS });
  ok(quiet.bars.length === 0 && quiet.pool === null && quiet.coveredDays === 2, "a token whose pools did not swap in covered days has no bars (and is not a 503)");

  // ---- 24-hour fields ----
  const covered = { ...body, lo: { block: 1, ts: NOW_TS - 3 * 86_400 } };
  const s = stats24hFromBody(covered, p0, { asOfTs: NOW_TS, price: 151, nowTs: NOW_TS });
  ok(s.reason === null && s.volume24h === 50 && s.high24h === 150 && s.low24h === 148.8 && s.swaps24h === 2, "coverage spans the window: volume, high and low from the hourly bars in it");
  ok(s.change24h === 4.5 && near(s.change24hPct, (151 / 146.5 - 1) * 100, 1e-4), "change compares the price now with the last swap before the window");
  const short = stats24hFromBody({ ...body, lo: { block: 1000, ts: NOW_TS - 10 * 3600 } }, p0, { asOfTs: NOW_TS, price: 151, nowTs: NOW_TS });
  ok(short.change24h === null && short.volume24h === null && short.high24h === null && /starts inside the last 24 hours/.test(short.reason), `coverage short: every field null with the reason (${short.reason})`);
  const lag = stats24hFromBody({ ...covered, hi: { block: 9000, ts: NOW_TS - 3600 } }, p0, { asOfTs: NOW_TS, price: 151, nowTs: NOW_TS });
  ok(lag.volume24h === null && /ends more than 15 minutes/.test(lag.reason), "coverage that stopped short of the answer's block: null with the reason");
  const none = stats24hFromBody(null, p0, { asOfTs: NOW_TS, price: 151, nowTs: NOW_TS });
  ok(none.change24h === null && /no coverage/.test(none.reason), "no stored body: null with the reason");

  // Through stockTokenPrice, with the recorded pool reads of the price suite.
  const FIX = JSON.parse(readFileSync(new URL("./fixtures/stock-pool-reads.json", import.meta.url), "utf8"));
  const key = (to, data) => `${String(to).toLowerCase()}|${String(data).toLowerCase()}`;
  const rpc = async (method, params) => { if (method === "eth_getBlockByNumber") return FIX.head; const v = FIX.calls[key(params[0].to, params[0].data)]; if (v === undefined) throw Object.assign(new Error("no recorded answer"), { statusCode: 500 }); return v; };
  const headTs = Number.parseInt(FIX.head.timestamp, 16);
  const atHead = { ...covered, hi: { block: 9000, ts: headTs - 60 }, hours: { [p0]: { [hourKeyOf(headTs - 30 * 3600)]: [146, 146, 146, 146.5, 10, 0.07, 1, 1, 1], [hourKeyOf(headTs - 3600)]: [149, 150, 148.8, 149.5, 50, 0.33, 2, 2, 2] } }, lo: { block: 1, ts: headTs - 3 * 86_400 } };
  const price = await stockTokenPrice({ symbol: "NVDA" }, { rpc, bars: async () => atHead, nowMs: () => headTs * 1000 });
  ok(price.volume24h === 50 && price.high24h === 150 && price.stats24hReason === null && price.change24h === Number((price.price - 146.5).toPrecision(10)), `stock-token-price carries the 24-hour fields for its pool (change ${price.change24h})`);
  const priceShort = await stockTokenPrice({ symbol: "NVDA" }, { rpc, bars: async () => null, nowMs: () => headTs * 1000 });
  ok(priceShort.change24h === null && priceShort.volume24h === null && typeof priceShort.stats24hReason === "string" && priceShort.price > 0, "no stored bars: the price answers with null 24-hour fields and the reason");
  const priceDef = STOCK_TOKEN_TOOLS.find((t) => t.slug === "stock-token-price");
  ok(same(Object.keys(priceShort).sort(), Object.keys(priceDef.discovery.output.example).sort()), "stock-token-price's answer keys are its published example's keys");
  let threw = null; try { await stockTokenPrice({ symbol: "NVDA" }, { rpc, bars: async () => { throw new Error("store down"); }, nowMs: () => headTs * 1000 }); } catch (e) { threw = e; }
  ok(threw === null, "a store that cannot be read never fails the price answer");
}

// ---- the published example is this handler's answer, at real block heights ----
// The keyless lane serves no historical logs, so the example's prices and
// volumes are illustrative; this holds the rest to what is real: the whole
// object is what stockTokenHistory answers for a stored body, every block
// number lies inside its UTC day at the block rate the two recorded reads
// give, coverageEndBlock is the recorded head, and the last close is the 500
// pool's recorded spot price there.
{
  const def = STOCK_TOKEN_TOOLS.find((t) => t.slug === "stock-token-history");
  const ex = def.discovery.output.example;
  const FIX = JSON.parse(readFileSync(new URL("./fixtures/stock-pool-reads.json", import.meta.url), "utf8"));
  const LOG = JSON.parse(readFileSync(new URL("./fixtures/stock-swap-log.json", import.meta.url), "utf8")).log;
  const headBlock = Number.parseInt(FIX.head.number, 16), headTs = Number.parseInt(FIX.head.timestamp, 16);
  const rate = (Number.parseInt(LOG.blockTimestamp, 16) - headTs) / (Number.parseInt(LOG.blockNumber, 16) - headBlock);
  ok(rate > 0.05 && rate < 0.5, `the recorded reads give a block rate (${rate.toFixed(4)} s a block)`);
  const tsOf = (block) => headTs + (block - headBlock) * rate;
  const dayOf = (block) => dayKeyOf(Math.floor(tsOf(block)));
  for (const b of ex.bars) ok(dayOf(b.firstBlock) === b.date && dayOf(b.lastBlock) === b.date && b.firstBlock <= b.lastBlock, `example bar ${b.date}: blocks ${b.firstBlock}..${b.lastBlock} fall in that UTC day`);
  ok(ex.coverageEndBlock === headBlock && Date.parse(ex.coverageEnd) / 1000 === headTs, "coverageEndBlock and coverageEnd are the recorded head");
  ok(Math.abs(tsOf(ex.coverageStartBlock) - Date.parse(ex.coverageStart) / 1000) < 60, "coverageStartBlock sits at coverageStart");
  for (let i = 1; i < ex.bars.length; i++) ok(ex.bars[i].firstBlock > ex.bars[i - 1].lastBlock && ex.bars[i].open === ex.bars[i - 1].close, "bars run in block order, each opening at the previous close");
  for (const b of ex.bars) ok(b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close) && near(b.volumeQuote / b.volumeBase, (b.low + b.high) / 2, 0.01), `example bar ${b.date}: low <= open, close <= high and the average price lies in the range`);
  const key = (to, data) => `${String(to).toLowerCase()}|${String(data).toLowerCase()}`;
  const rpc = async (method, params) => { if (method === "eth_getBlockByNumber") return FIX.head; const v = FIX.calls[key(params[0].to, params[0].data)]; if (v === undefined) throw Object.assign(new Error("no recorded answer"), { statusCode: 500 }); return v; };
  const spot = await stockTokenPrice({ symbol: ex.symbol }, { rpc, bars: async () => null, nowMs: () => headTs * 1000 });
  const spotOf = (pool) => spot.pools.find((p) => p.pool === pool)?.price;
  ok(ex.bars[ex.bars.length - 1].close === spotOf(ex.pool), `the last close is the pool's recorded spot price (${spotOf(ex.pool)})`);
  // The stored body the example answers: the example's own bars for its pool,
  // and two days of bars for the 3000 pool whose volume and swaps the pools
  // list states (its last close the recorded spot price too).
  const nvda = STOCK_TOKENS.find((t) => t.symbol === ex.symbol);
  const row = (b) => [b.open, b.high, b.low, b.close, b.volumeQuote, b.volumeBase, b.swaps, b.firstBlock, b.lastBlock];
  const p3000 = nvda.pools.find((p) => p.fee === 3000).pool;
  const body = {
    v: 1, pools: readerTest.poolsKeyOf(readerPools(STOCK_TOKEN_READER_POOLS)),
    floorTs: Date.parse(ex.coverageStart) / 1000, backfillDone: true,
    lo: { block: ex.coverageStartBlock, ts: Date.parse(ex.coverageStart) / 1000 }, hi: { block: ex.coverageEndBlock, ts: headTs },
    days: {
      [ex.pool.toLowerCase()]: Object.fromEntries(ex.bars.map((b) => [b.date, row(b)])),
      [p3000.toLowerCase()]: {
        "2026-11-27": [147.6, 148.4, 147.1, 148.0, 2601.5, 17.58, 7, 123974875, 124601402],
        "2026-11-28": [148.0, 148.3, 147.5, spotOf(p3000), 1500.7, 10.14, 5, 124712233, 125112787],
      },
    },
    hours: {}, budget: null, advancedAt: headTs * 1000,
  };
  const a = await stockTokenHistory(def.discovery.input, { bars: async () => body, readerOn: () => true, nowMs: () => headTs * 1000 + 60_000 });
  ok(same(a, ex), "the published example is exactly the handler's answer for that body");
  if (!same(a, ex)) for (const k of Object.keys(ex)) if (!same(a[k], ex[k])) console.error(`  ${k}: handler ${JSON.stringify(a[k])} vs example ${JSON.stringify(ex[k])}`);
}

// ---- the status word --------------------------------------------------------------
{
  ok(stockSwapReaderStatus().status === "off", "not started: the word reads off");
  ok(!Object.values(stockSwapReaderStatus()).some((v) => typeof v === "number"), "the public word carries no number");
}

// ---- a deploy at 00:05 UTC on a fresh store: the backfill never starves the forward walk ----
// A chain at the real block rate (about 0.11 s) with three address groups:
// the 30-day backfill needs more reads than a day allows, so a reader that
// let it spend the whole day would stop its forward walk and read stalled.
{
  const { forwardReserveOf, bodyStatus, TICK_MS: TICK } = await import("../src/stock-swap-reader.js");
  const BT = 0.11;
  const dayStart = Date.parse("2026-11-28T00:00:00Z");
  const many = Array.from({ length: 25 }, (_, i) => ({ pool: "0x" + (i + 1).toString(16).padStart(40, "c"), baseIsToken0: false, baseDecimals: 18, quoteDecimals: 6 }));
  let t = dayStart + 5 * 60_000;
  const headAt = (ms) => Math.floor(ms / 1000 / BT);
  const tsOfB = (n) => Math.floor(n * BT);
  let reads = 0;
  const rpc = async (method, params) => { reads++; const n = params[0] === "latest" ? headAt(t) : Number.parseInt(params[0], 16); return { number: "0x" + n.toString(16), timestamp: "0x" + tsOfB(n).toString(16) }; };
  const logsRead = async () => { reads++; return []; };
  const file = freshDocFile();
  const reader = createStockSwapReader({ pools: many, rpc, logsRead, doc: docAt(file), now: () => t });
  const words = [];
  let held = 0, lastBody = null;
  for (; t < dayStart + 86_400_000; t += TICK) {
    const r = await reader.tick();
    if (r.result?.backfillHeld) held++;
    lastBody = (await docAt(file).read()).body;
    words.push(bodyStatus(lastBody, t + TICK - 1));
  }
  const reserve = forwardReserveOf(3 + 2);
  ok(reserve === Math.ceil(86_400_000 / TICK) * 5, `the forward reserve is a whole day of forward ticks (${reserve})`);
  ok(held > 0 && !lastBody.backfillDone, `the 30-day backfill needs more than a day's reads and waits for the next day (held on ${held} ticks)`);
  ok(!words.includes("stalled"), `a deploy at 00:05 UTC never reads stalled through the day (${[...new Set(words)].join(",")})`);
  ok(Math.floor(t / 1000) - lastBody.hi.ts < 20 * 60 && lastBody.budget.calls <= MAX_CALLS_PER_DAY, `the forward walk keeps up until midnight inside the day's reads (${lastBody.budget.calls})`);
}

// ---- a reader holding on purpose reads behind, never stalled ----------------------
{
  const { bodyStatus, readerHolding, STALLED_AFTER_MS: STALL } = await import("../src/stock-swap-reader.js");
  const chain = stubChain();
  const file = freshDocFile();
  let t = NOW_MS;
  const first = createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(file), now: () => t });
  await first.tick();
  const yielding = createStockSwapReader({ pools: POOLS, rpc: chain.rpc, logsRead: chain.logsRead, doc: docAt(file), now: () => t, keyedGate: () => "the keyed lane's shared daily ceiling is near: the rest of the day is left to paid calls" });
  for (let i = 0; i < 12; i++) { t += 5 * 60_000; chain.calls.setHead(HEAD + Math.floor((t - NOW_MS) / 1000 / SPB)); await yielding.tick(); }
  const b = (await docAt(file).read()).body;
  ok(t - b.advancedAt > STALL && readerHolding(b, t) && bodyStatus(b, t) === "behind", "an hour yielding at the keyed ceiling reads behind, not stalled");
  const quiet = { ...b, heldAt: undefined };
  ok(bodyStatus(quiet, t) === "stalled", "control: the same stale body with no hold reads stalled");
  const spent = { ...quiet, budget: { day: dayKeyOf(Math.floor(t / 1000)), calls: MAX_CALLS_PER_DAY } };
  ok(bodyStatus(spent, t) === "behind", "a day whose reads are spent reads behind");
}

// ---- the gate is per lane: a fallback to the keyed lane is gated too ---------------
{
  const { defaultIo } = await import("../src/stock-swap-reader.js");
  const saved = { cap: process.env.HARDCAP_ALCHEMY_CALLS, share: process.env.STOCK_SWAP_READER_KEYED_DAILY_MAX };
  process.env.HARDCAP_ALCHEMY_CALLS = "100";
  process.env.STOCK_SWAP_READER_KEYED_DAILY_MAX = "2";
  _resetHardCaps();
  const op = "https://rpc.operator.example/robinhood", keyed = "https://robinhood-mainnet.g.alchemy.com/v2/k";
  const tried = [];
  const load = async () => ({ evmLogsRead: async (_f, o) => { tried.push({ url: o.rpcs[0], lanes: o.lanes }); if (o.rpcs[0] === op) throw new Error("operator lane down"); return []; }, rpcCall: async () => ({}) });
  const io = defaultIo([op, keyed], [op, keyed], keyedReadGate([op, keyed]), { load });
  await io.logsRead({}, { head: 1 });
  await io.logsRead({}, { head: 1 });
  ok(tried.filter((x) => x.url === keyed).length === 2 && hardCapShareStatus()[KEYED_SHARE].usedToday === 2, "the operator lane first; each fallback to the keyed lane takes a unit of the reader's share");
  let err = null; try { await io.logsRead({}, { head: 1 }); } catch (e) { err = e; }
  ok(tried.filter((x) => x.url === keyed).length === 2 && err, `past its share the keyed fallback is not read (${String(err?.message).slice(0, 60)})`);
  ok(tried.every((x) => Array.isArray(x.lanes) && x.lanes.length === 0), "with no public lane permitted the logs reader is never handed it");
  for (const [k, v] of [["HARDCAP_ALCHEMY_CALLS", saved.cap], ["STOCK_SWAP_READER_KEYED_DAILY_MAX", saved.share]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  _resetHardCaps();
}

// ---- with a key, the stock tools never read the public lane ------------------------
{
  const { keyedOnlyRpcLanesFor } = await import("../src/evm-rpcs.js");
  const { chainRpc } = await import("../src/tools/stock-token-kit.js");
  const { STOCK_TOKEN_RPC_BASIS } = await import("../src/rpc-terms.js");
  const { hardCapNameForHost } = await import("../src/upstream-hard-caps.js");
  const keyedEnv = { ALCHEMY_API_KEY: "test-key" };
  const lanesK = keyedOnlyRpcLanesFor("eip155:4663", keyedEnv);
  ok(lanesK.length === 1 && /robinhood-mainnet\.g\.alchemy\.com/.test(lanesK[0]) && !lanesK.some((u) => /publicnode/.test(u)), "with ALCHEMY_API_KEY the lanes are the keyed lane only");
  ok(keyedOnlyRpcLanesFor("eip155:4663", {}).some((u) => /publicnode/.test(u)), "with no key the public lane serves (CI, self-hosters)");
  ok(!keyedOnlyRpcLanesFor("eip155:4663", { ...keyedEnv, EVM_RPC_4663: "https://robinhood-rpc.publicnode.com" }).some((u) => /publicnode/.test(u)), "an override naming the public host is not read while a key is set");
  const hosts = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { hosts.push(new URL(String(url)).host); const body = JSON.parse(init.body); return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x" + "0".repeat(64) }), { status: 200, headers: { "content-type": "application/json" } }); };
  try { await chainRpc(keyedEnv)("eth_blockNumber", []); await chainRpc(keyedEnv)("eth_call", [{ to: "0x" + "1".repeat(40), data: "0x" }, "latest"]); } catch { /* the hosts are what this reads */ } finally { globalThis.fetch = realFetch; }
  ok(hosts.length > 0 && hosts.every((h) => h === "robinhood-mainnet.g.alchemy.com"), `stock-token-price's reads go to the keyed host only (${[...new Set(hosts)].join(",")})`);
  ok(hardCapNameForHost("robinhood-mainnet.g.alchemy.com") === "alchemy", "the keyed host's reads count against the alchemy daily ceiling");
  ok(/section 1\.5/.test(STOCK_TOKEN_RPC_BASIS.keyed.clause) && /standalone product/.test(STOCK_TOKEN_RPC_BASIS.public.clause), "rpc-terms records the clause each lane rests on for these tools");
  const src = readFileSync(new URL("../src/stock-swap-reader.js", import.meta.url), "utf8");
  ok(/const lanes = keyedOnlyRpcLanesFor\(STOCK_SWAP_CHAIN, env\)/.test(src), "the swap reader takes its lanes from the keyed-only rule");
}

// ---- the catalog sweep reads its uncharged 503 as the lenient kind ---------------
{
  // CI boots no swap reader, so the published example answers the uncharged 503
  // above; scripts/test-all.js must sweep the route in its NETWORK set, where a
  // 503 is tolerated, or the deploy gate fails on a correct answer.
  const src = readFileSync(new URL("./test-all.js", import.meta.url), "utf8").replace(/\/\/[^\n]*/g, "");
  const m = src.match(/const NETWORK = new Set\(\[([\s\S]*?)\]\)/);
  const network = new Set(m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : []);
  ok(network.has("/api/stock-token-history"), "test-all.js sweeps /api/stock-token-history in its NETWORK set (its 503 without a reader is tolerated)");
}

// ---- merge order is chain order ----------------------------------------------------
{
  const older = [1, 3, 1, 2, 10, 1, 2, 5, 6], newer = [2, 5, 0.5, 4, 5, 1, 1, 9, 9];
  ok(same(mergeBar(older, newer), [1, 5, 0.5, 4, 15, 2, 3, 5, 9]), "merge keeps the older open and the newer close");
  ok(same(foldBars({ d: newer }, { d: older }, "backward").d, mergeBar(older, newer)), "a backward chunk folds in before what is stored");
}

clearTimeout(guard);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

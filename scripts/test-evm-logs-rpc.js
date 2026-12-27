#!/usr/bin/env node
// Recent EVM getLogs, public lane first (src/evm-logs-rpc.js), and the revenue
// ledger's tail read through it. Offline: stub RPCs on port 0.
//
// What must hold: a public answer is taken only when it is explicitly
// complete (one batch, its own head at or past the range, every log inside
// the filter); every other public answer (error, range cap, behind its head,
// a lone non-batch answer, logs outside the filter, timeout, rate limit)
// falls back to the configured list; a range wider than a lane's cap or older
// than the depth never reaches the public lane; EVM_LOGS_ALCHEMY_FIRST=on
// sends every read to the configured list; and the ledger records the same
// rows whichever lane served it.
import "./lib/file-mode.js";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "evm-logs-"));
process.env.REVENUE_LEDGER_DB = join(dir, "ledger.db");
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
delete process.env.EVM_LOGS_ALCHEMY_FIRST;

const L = await import("../src/evm-logs-rpc.js");
const RL = await import("../src/revenue-live.js");
const LEDGER = await import("../src/revenue-ledger.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL: ${m}`); } };

const TOKEN = RL.EVM.base.token;
const TRANSFER = RL.TRANSFER_TOPIC;
const WALLET = "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0";
const hex = (n) => "0x" + n.toString(16);
const LOGS = [];
for (let b = 1_000; b <= 3_000; b += 7) LOGS.push({ address: TOKEN, topics: [TRANSFER, RL.pad("0x" + (b % 13).toString(16).padStart(40, "1")), RL.pad(WALLET)], data: "0x" + (1000 * (1 + (b % 5))).toString(16).padStart(64, "0"), blockNumber: hex(b), logIndex: "0x0", transactionHash: "0x" + b.toString(16).padStart(64, "a") });
const matching = (p, headLimit = Infinity) => {
  const f = parseInt(p.fromBlock, 16), t = parseInt(p.toBlock, 16);
  return LOGS.filter((l) => { const b = parseInt(l.blockNumber, 16); return b >= f && b <= t && b <= headLimit; });
};

// mode: ok | error | range | behind | nobatch | foreign | slow | ratelimit
let publicMode = "ok", publicHead = 5_000, publicCalls = 0, keyedCalls = 0;
const pub = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", async () => {
    publicCalls++;
    const send = (o, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const j = JSON.parse(body || "null");
    if (publicMode === "ratelimit") return send({ error: "too many requests" }, 429);
    if (publicMode === "slow") await new Promise((r) => setTimeout(r, 400));
    const batch = Array.isArray(j) ? j : [j];
    const out = batch.map((x) => {
      if (x.method === "eth_blockNumber") return { jsonrpc: "2.0", id: x.id, result: hex(publicHead) };
      const p = x.params[0];
      if (publicMode === "error") return { jsonrpc: "2.0", id: x.id, error: { code: -32000, message: "internal error" } };
      if (publicMode === "range") return { jsonrpc: "2.0", id: x.id, error: { code: 35, message: "ranges over 10000 blocks are not supported on free plan" } };
      // A node behind the range answers [] for blocks it does not have, no error.
      if (publicMode === "behind") return { jsonrpc: "2.0", id: x.id, result: matching(p, publicHead) };
      if (publicMode === "foreign") return { jsonrpc: "2.0", id: x.id, result: [...matching(p), { ...LOGS[0], address: "0x" + "9".repeat(40) }] };
      return { jsonrpc: "2.0", id: x.id, result: matching(p) };
    });
    send(publicMode === "nobatch" ? out[out.length - 1] : (Array.isArray(j) ? out : out[0]));
  });
});
const keyed = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    keyedCalls++;
    const j = JSON.parse(body || "{}");
    const send = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (j.method === "eth_blockNumber") return send({ jsonrpc: "2.0", id: j.id, result: hex(5_000) });
    if (j.method === "eth_getBlockByNumber") return send({ jsonrpc: "2.0", id: j.id, result: { timestamp: hex(1_790_000_000 + parseInt(j.params[0], 16) * 2) } });
    if (j.method === "eth_getLogs") return send({ jsonrpc: "2.0", id: j.id, result: matching(j.params[0]) });
    send({ jsonrpc: "2.0", id: j.id, error: { code: -32601, message: "no" } });
  });
});
await new Promise((r) => pub.listen(0, "127.0.0.1", r));
await new Promise((r) => keyed.listen(0, "127.0.0.1", r));
const PUB = `http://127.0.0.1:${pub.address().port}/`;
const KEYED = `http://127.0.0.1:${keyed.address().port}/`;
const lanes = [{ url: PUB, maxRange: 2_000 }];

const filter = (from, to) => ({ address: TOKEN, topics: [TRANSFER, null, RL.pad(WALLET)], fromBlock: hex(from), toBlock: hex(to) });
const read = (from, to, extra = {}) => L.evmLogsRead(filter(from, to), { caller: "test", chain: "base", rpcs: [KEYED], head: 5_000, maxDepthBlocks: 4_500, lanes, publicTimeoutMs: 200, ...extra });
const truth = (from, to) => JSON.stringify(matching({ fromBlock: hex(from), toBlock: hex(to) }));

// Control: the public stub answers in full when healthy.
{
  publicMode = "ok"; publicCalls = 0; keyedCalls = 0;
  const logs = await read(1_000, 2_500);
  ok(JSON.stringify(logs) === truth(1_000, 2_500) && logs.length > 100, `control: a healthy public lane serves the range (${logs.length} logs)`);
  ok(publicCalls === 1 && keyedCalls === 0, "and the configured list is not called");
}
for (const mode of ["error", "range", "behind", "nobatch", "foreign", "slow", "ratelimit"]) {
  L.__resetEvmLogsForTest();
  publicMode = mode; publicCalls = 0; keyedCalls = 0;
  if (mode === "behind") publicHead = 2_000;
  const logs = await read(1_000, 2_500);
  publicHead = 5_000;
  ok(JSON.stringify(logs) === truth(1_000, 2_500), `public "${mode}": the answer is the configured list's, complete`);
  ok(publicCalls === 1 && keyedCalls === 1, `public "${mode}": one public try, then the fallback (${publicCalls}/${keyedCalls})`);
  const c = L.evmLogsStatus({ full: true }).callers.test;
  ok(c.fallbackServed === 1 && c.publicServed === 0, `public "${mode}": counted as a fallback`);
}
{
  // The behind-head control: the same node, caught up, is trusted.
  L.__resetEvmLogsForTest(); publicMode = "behind"; publicHead = 2_600; keyedCalls = 0;
  const logs = await read(1_000, 2_500);
  ok(JSON.stringify(logs) === truth(1_000, 2_500) && keyedCalls === 0, "control: a node whose head is past the range is trusted");
  publicHead = 5_000;
}
{
  L.__resetEvmLogsForTest(); publicMode = "ok"; publicCalls = 0; keyedCalls = 0;
  await read(1_000, 3_500);
  ok(publicCalls === 0 && keyedCalls === 1, "a range wider than the lane's cap never reaches it");
  publicCalls = 0; keyedCalls = 0;
  await read(100, 1_000);
  ok(publicCalls === 0 && keyedCalls === 1, "a range older than the depth never reaches it");
  ok(L.evmLogsStatus({ full: true }).callers.test.publicSkipped.range === 1 && L.evmLogsStatus({ full: true }).callers.test.publicSkipped.depth === 1, "and both skips are counted");
}
{
  // A lane that failed cools: the next read skips it.
  L.__resetEvmLogsForTest(); publicMode = "error"; publicCalls = 0;
  await read(1_000, 2_000); await read(1_000, 2_000);
  ok(publicCalls === 1, `a failed lane cools and is skipped by the next read (${publicCalls} public call)`);
}
{
  process.env.EVM_LOGS_ALCHEMY_FIRST = "on";
  L.__resetEvmLogsForTest(); publicMode = "ok"; publicCalls = 0; keyedCalls = 0;
  const logs = await read(1_000, 2_000);
  ok(JSON.stringify(logs) === truth(1_000, 2_000) && publicCalls === 0 && keyedCalls === 1, "EVM_LOGS_ALCHEMY_FIRST=on: every read goes to the configured list");
  ok(L.evmLogsStatus({ full: true }).order === "keyed-first", "and the operator view says so");
  delete process.env.EVM_LOGS_ALCHEMY_FIRST;
}
{
  // Every lane failing throws with each reason, and a range error reaches the
  // ledger's narrowing.
  L.__resetEvmLogsForTest(); publicMode = "range";
  let err = null;
  try { await L.evmLogsRead(filter(1_000, 1_500), { caller: "test", chain: "base", rpcs: [], head: 5_000, maxDepthBlocks: 4_500, lanes, fallback: async () => { throw new Error("all 1 RPCs failed - keyed: query exceeds range, retry smaller (max block range 500, got 501)"); } }); } catch (e) { err = e; }
  ok(err && /public: .*ranges over/.test(err.message), "a failure on every lane names the public lane's reason too");
  ok(LEDGER.nextChunkSpan(err?.message, 501) === 500, "and the keyed lane's stated range limit still narrows the ledger's chunk");
  // One failed read right after a restart is too few to page on.
  ok(L.evmLogsStatus({ full: false }).status === "idle" && Object.keys(L.evmLogsStatus()).join() === "status", `the public view is one word, and one failed read alone reads idle (${L.evmLogsStatus().status})`);
  const failOnce = async () => { try { await L.evmLogsRead(filter(1_000, 1_500), { caller: "test", chain: "base", rpcs: [], head: 5_000, maxDepthBlocks: 4_500, lanes, fallback: async () => { throw new Error("down"); } }); } catch { /* counted */ } };
  for (let i = 0; i < 3; i++) await failOnce();
  ok(L.evmLogsStatus().status === "idle", `four failed reads still read idle (${L.evmLogsStatus().status})`);
  await failOnce();
  ok(L.evmLogsStatus().status === "failing", `five failed reads read failing (${L.evmLogsStatus().status})`);
}

// The ledger's tail through the lanes: the same rows from either lane.
{
  RL.EVM.base.rpcs.length = 0; RL.EVM.base.rpcs.push(KEYED);
  process.env.REVENUE_LEDGER_FROM_BASE = "900";
  process.env.EVM_LOGS_PUBLIC_RPCS_BASE = PUB;
  L.__resetEvmLogsForTest(); publicMode = "ok"; publicCalls = 0; keyedCalls = 0;
  // A first sync is a backfill (older than the depth): keyed-first.
  await LEDGER.syncEvmChain("base", WALLET);
  const s1 = LEDGER.ledgerSummary({ walletAddress: WALLET }).perChain.base;
  ok(s1.inboundCount === LOGS.length, `the backfill records every transfer (${s1.inboundCount} of ${LOGS.length})`);
  const c1 = L.evmLogsStatus({ full: true }).callers["revenue-ledger"];
  ok(c1.publicServed === 0 && c1.fallbackServed > 0, "the backfill is older than an hour of blocks: keyed-first");
  // New transfers at the head: the tail goes to the public lane.
  for (let b = 5_100; b <= 5_400; b += 11) LOGS.push({ address: TOKEN, topics: [TRANSFER, RL.pad("0x" + "2".repeat(40)), RL.pad(WALLET)], data: "0x" + (2000).toString(16).padStart(64, "0"), blockNumber: hex(b), logIndex: "0x1", transactionHash: "0x" + b.toString(16).padStart(64, "b") });
  publicHead = 6_000;
  keyed.removeAllListeners("request");
  keyed.on("request", (req, res) => {
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
      keyedCalls++;
      const j = JSON.parse(body || "{}");
      const send = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (j.method === "eth_blockNumber") return send({ jsonrpc: "2.0", id: j.id, result: hex(5_600) });
      if (j.method === "eth_getBlockByNumber") return send({ jsonrpc: "2.0", id: j.id, result: { timestamp: hex(1_790_000_000 + parseInt(j.params[0], 16) * 2) } });
      if (j.method === "eth_getLogs") return send({ jsonrpc: "2.0", id: j.id, result: matching(j.params[0]) });
      send({ jsonrpc: "2.0", id: j.id, error: { code: -32601, message: "no" } });
    });
  });
  L.__resetEvmLogsForTest();
  const r = await LEDGER.syncEvmChain("base", WALLET);
  const s2 = LEDGER.ledgerSummary({ walletAddress: WALLET }).perChain.base;
  ok(s2.inboundCount === LOGS.length, `the tail through the public lane records every new transfer, none twice (${s2.inboundCount} of ${LOGS.length})`);
  const c2 = L.evmLogsStatus({ full: true }).callers["revenue-ledger"];
  ok(c2.publicServed >= 1 && c2.fallbackServed === 0, `the tail was served by the public lane (${c2.publicServed} public, ${c2.fallbackServed} fallback)`);
  ok(r.next <= 5_600 && r.next > 5_590, `the tail stops a few seconds of blocks short of the head (${r.next})`);
}

// =============================================================================
// The block range of one eth_getLogs call (src/evm-log-ranges.js)
// =============================================================================
// The keyed lane answers at most 10,000 blocks a call. What must hold: a range
// of N blocks is ceil(N / 10,000) calls whose inclusive ranges leave no gap and
// no overlap; a budget of calls ends the read and marks it not fully read; a
// failed range ends it at the last contiguous block; and every file under src/
// that sends eth_getLogs is on the list below with the rule that bounds it.
{
  const R = await import("../src/evm-log-ranges.js");
  const { readFileSync, readdirSync } = await import("node:fs");
  const MAX = R.GETLOGS_MAX_BLOCKS;
  ok(MAX === 10_000, "one eth_getLogs call covers at most 10,000 blocks");
  const tiles = (rs, from, to) => rs.length > 0 && rs[0][0] === from && rs.at(-1)[1] === to && rs.every(([a, b], i) => a <= b && b - a + 1 <= MAX && (i === 0 || a === rs[i - 1][1] + 1));
  // N blocks -> ceil(N / 10,000) ranges, inclusive, consecutive.
  for (const [from, n] of [[0, 1], [0, 9_999], [0, 10_000], [0, 10_001], [7, 20_000], [123_456, 29_999], [2_797_221, 1_000_003], [0, 45_000_000]]) {
    const to = from + n - 1;
    const rs = R.logRanges(from, to);
    const sum = rs.reduce((x, [a, b]) => x + (b - a + 1), 0);
    ok(rs.length === Math.ceil(n / MAX) && R.logRangeCount(from, to) === rs.length && tiles(rs, from, to) && sum === n, `${n} blocks from ${from} are ${Math.ceil(n / MAX)} calls: inclusive, no gap, no overlap, ${sum} blocks in all`);
  }
  // The off-by-one: exactly 10,000 blocks is ONE call [a, a + 9,999]; one more block is a second call.
  ok(JSON.stringify(R.logRanges(100, 10_099)) === "[[100,10099]]" && JSON.stringify(R.logRanges(100, 10_100)) === "[[100,10099],[10100,10100]]", "the bound is on the inclusive range: [a, a + 9,999] is one call, and no call has toBlock - fromBlock of 10,000");
  ok(R.logRanges(0, 45_000_000).every(([a, b]) => b - a <= MAX - 1), "no range anywhere has toBlock - fromBlock above 9,999");
  // Newest first: the same tiling from the top, the short range the oldest.
  const nf = R.logRanges(5, 25_004, { newestFirst: true });
  ok(JSON.stringify(nf) === "[[15005,25004],[5005,15004],[5,5004]]" && tiles([...nf].reverse(), 5, 25_004), "newest first walks down from the head with the same tiling");
  ok(R.logRanges(10, 9).length === 0 && R.logRangeCount(10, 9) === 0 && R.logRanges(-1, 5).length === 0 && R.logRanges(0, 1.5).length === 0, "an empty or unreadable range is no call");
  // A narrower width is kept; a wider, absent or unreadable one is held to the bound.
  ok(R.logSpanBlocks(9_000) === 9_000 && R.logSpanBlocks(1) === 1 && R.logSpanBlocks(10_000) === MAX && R.logSpanBlocks(10_001) === MAX && R.logSpanBlocks(2_000_000) === MAX && R.logSpanBlocks(Infinity) === MAX && R.logSpanBlocks(0) === MAX && R.logSpanBlocks(NaN) === MAX && R.logSpanBlocks(undefined) === MAX && R.logSpanBlocks(-5) === MAX, "a scanner's own width is kept up to the bound and held to it past it (or when it is not a width)");
  ok(R.logRanges(0, 99_999, { maxBlocks: 2_000_000 }).length === 10 && R.logRanges(0, 99, { maxBlocks: 40 }).length === 3, "a range asked wider than the bound is still paged at the bound; a narrower one at its own width");

  // planLogRanges: what a budget affords, and whether that is the whole read.
  const full = R.planLogRanges(0, 34_999, { maxCalls: 4 });
  ok(full.complete === true && full.notFullyRead === false && full.planned === 4 && full.ranges.length === 4 && full.readFrom === 0 && full.readTo === 34_999, "a plan inside its budget is complete");
  const part = R.planLogRanges(0, 34_999, { maxCalls: 3 });
  ok(part.complete === false && part.notFullyRead === true && part.planned === 4 && part.ranges.length === 3 && part.readFrom === 0 && part.readTo === 29_999, "a plan past its budget keeps the ranges it affords and says it is not fully read");
  const per3 = R.planLogRanges(0, 34_999, { maxCalls: 7, callsPerRange: 3, newestFirst: true });
  ok(per3.ranges.length === 2 && per3.notFullyRead === true && per3.readFrom === 15_000 && per3.readTo === 34_999, "a range that costs three calls is planned at three (seven calls afford two ranges), newest first");
  let threw = 0;
  for (const bad of [undefined, Infinity, -1, 2.5, "20"]) { try { R.planLogRanges(0, 10, { maxCalls: bad }); } catch { threw++; } }
  ok(threw === 5, "a plan with no whole-number budget is refused: every ranged read names its hard cap");

  // readLogsRanged: the paged read.
  const chainLogs = (a, b) => [0, 9_999, 10_000, 25_000, 34_999].filter((n) => n >= a && n <= b).map((n) => ({ blockNumber: hex(n) }));
  const reader = (opts = {}) => { const calls = []; let live = 0, peak = 0; return { calls, peak: () => peak, read: async (a, b) => { calls.push([a, b]); live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 2)); live--; if (opts.failAt != null && a <= opts.failAt && b >= opts.failAt) throw new Error("lane down"); if (opts.notAList != null && a === opts.notAList) return null; return chainLogs(a, b); } }; };
  {
    const rd = reader();
    const r = await R.readLogsRanged({ from: 0, to: 34_999, read: rd.read, maxCalls: 10 });
    ok(r.complete === true && r.notFullyRead === false && r.stopReason === null && r.calls === 4 && r.ranges === 4 && r.planned === 4 && tiles(rd.calls, 0, 34_999) && rd.peak() === 1, `35,000 blocks are read in four calls, one at a time, in order (${JSON.stringify(rd.calls)})`);
    ok(r.logs.map((l) => parseInt(l.blockNumber, 16)).join() === "0,9999,10000,25000,34999" && r.readFrom === 0 && r.readTo === 34_999, "every log is returned once, in block order (a log on a range edge is in exactly one range)");
  }
  {
    // The budget ends the scan and marks it incomplete.
    const rd = reader();
    const r = await R.readLogsRanged({ from: 0, to: 34_999, read: rd.read, maxCalls: 2 });
    ok(r.complete === false && r.notFullyRead === true && r.stopReason === "budget" && r.calls === 2 && rd.calls.length === 2 && r.ranges === 2 && r.planned === 4 && r.readFrom === 0 && r.readTo === 19_999 && r.logs.length === 3, `a budget of two calls stops the scan after two and marks it not fully read (read to block ${r.readTo} of 34,999)`);
    const none = await R.readLogsRanged({ from: 0, to: 34_999, read: rd.read, maxCalls: 0 });
    ok(none.complete === false && none.notFullyRead === true && none.stopReason === "budget" && none.calls === 0 && none.readFrom === null && none.readTo === null && rd.calls.length === 2, "a budget of zero reads nothing and says so");
    const rd3 = reader();
    const three = await R.readLogsRanged({ from: 0, to: 34_999, read: rd3.read, maxCalls: 7, callsPerRange: 3 });
    ok(three.calls === 6 && rd3.calls.length === 2 && three.stopReason === "budget" && three.notFullyRead === true, "a read that costs three calls a range is charged three: seven calls afford two ranges, never a third");
    let t = 0;
    try { await R.readLogsRanged({ from: 0, to: 9, read: rd.read }); } catch { t++; }
    ok(t === 1, "a ranged read with no budget is refused");
  }
  {
    // Bounded concurrency: never more in flight than asked, results in range order, the budget still hard.
    const rd = reader();
    const r = await R.readLogsRanged({ from: 0, to: 99_999, read: rd.read, maxCalls: 100, concurrency: 3 });
    ok(r.complete && rd.calls.length === 10 && rd.peak() === 3 && tiles([...rd.calls].sort((x, y) => x[0] - y[0]), 0, 99_999) && r.logs.map((l) => parseInt(l.blockNumber, 16)).join() === "0,9999,10000,25000,34999", `three at once: at most ${rd.peak()} in flight, results in block order`);
    const wide = reader();
    await R.readLogsRanged({ from: 0, to: 999_999, read: wide.read, maxCalls: 100, concurrency: 1000 });
    ok(wide.peak() === R.GETLOGS_MAX_CONCURRENCY, `concurrency is held to ${R.GETLOGS_MAX_CONCURRENCY} whatever is asked`);
    const tight = reader();
    const tr = await R.readLogsRanged({ from: 0, to: 99_999, read: tight.read, maxCalls: 4, concurrency: 3 });
    ok(tight.calls.length === 4 && tr.calls === 4 && tr.stopReason === "budget" && tr.readTo === 39_999, "the budget is exact under concurrency: four calls, not six");
  }
  {
    // A failed range ends the read at the last contiguous block; nothing after the failure is kept.
    const rd = reader({ failAt: 15_000 });
    const r = await R.readLogsRanged({ from: 0, to: 34_999, read: rd.read, maxCalls: 10, concurrency: 4 });
    ok(r.complete === false && r.notFullyRead === true && r.stopReason === "error" && /lane down/.test(r.error?.message) && r.ranges === 1 && r.readTo === 9_999 && r.logs.length === 2, "a failed range ends the read at the block before it: the ranges after it are not kept, so the blocks read stay contiguous");
    const nl = reader({ notAList: 10_000 });
    const m = await R.readLogsRanged({ from: 0, to: 34_999, read: nl.read, maxCalls: 10 });
    ok(m.stopReason === "malformed" && m.notFullyRead === true && m.readTo === 9_999 && nl.calls.length === 2, "an answer that is no list ends the read the same way");
    // Newest first, with a caller's stop.
    const nf2 = reader();
    const s = await R.readLogsRanged({ from: 0, to: 34_999, read: nf2.read, maxCalls: 10, newestFirst: true, onRange: (logs) => logs.some((l) => parseInt(l.blockNumber, 16) === 25_000) });
    ok(JSON.stringify(nf2.calls) === "[[25000,34999]]" && s.stopReason === "stopped" && s.notFullyRead === true && s.readFrom === 25_000 && s.readTo === 34_999, "a caller that found what it was looking for stops the walk, newest first");
  }

  // findAuthorizationTx (src/robinhood-outage.js) reads through it: ranges of exactly the bound, in order, stopping at the hit.
  {
    const { findAuthorizationTx } = await import("../src/robinhood-outage.js");
    const TXH = "0x" + "ab".repeat(32);
    const seenR = [];
    const call = (hitAt) => async (method, params) => { const a = parseInt(params[0].fromBlock, 16), b = parseInt(params[0].toBlock, 16); seenR.push([a, b]); return hitAt != null && hitAt >= a && hitAt <= b ? [{ transactionHash: TXH }] : []; };
    const f = { token: "0x" + "11".repeat(20), authorizer: "0x" + "22".repeat(20), nonce: "0x" + "33".repeat(32) };
    const miss = await findAuthorizationTx(call(null), { ...f, fromBlock: 1_000, toBlock: 36_000 });
    ok(miss.tx === null && miss.scannedTo === 36_000 && seenR.length === 4 && tiles(seenR, 1_000, 36_000) && seenR[0][1] - seenR[0][0] + 1 === MAX, `an authorization search over 35,001 blocks is four calls of at most 10,000 blocks, in order (${JSON.stringify(seenR)})`);
    seenR.length = 0;
    const hit = await findAuthorizationTx(call(12_345), { ...f, fromBlock: 1_000, toBlock: 36_000 });
    ok(hit.tx === TXH && hit.scannedTo === 20_999 && seenR.length === 2, "it stops at the range that holds the transaction and says how far it read");
    seenR.length = 0;
    const capped = await findAuthorizationTx(call(null), { ...f, fromBlock: 0, toBlock: 5_000_000 });
    ok(capped.tx === null && capped.scannedTo === 199_999 && seenR.length === 20 && tiles(seenR, 0, 199_999), "its 200,000-block ceiling is 20 calls, never more");
    let err = null;
    try { await findAuthorizationTx(async () => { throw new Error("rpc down"); }, { ...f, fromBlock: 0, toBlock: 10 }); } catch (e) { err = e; }
    ok(/rpc down/.test(err?.message), "a read failure is thrown, as before");
  }

  // Every file under src/ that sends eth_getLogs, with the rule that bounds its range. A file that starts sending it
  // fails here until it is read against the bound and listed.
  const BOUNDED = {
    "src/evm-logs-rpc.js": "sends the caller's one filter; its callers (the revenue ledger's tail, the referral proof, the stock swap reader, the payee totals) chunk at 9,000 or 10,000 blocks",
    "src/leaderboard.js": "block chunks built from laneLogBlocks(opts.rpcs, opts.chunkBlocks): the bound when the list holds the keyed lane; the other-chain boards run this scan",
    "src/payee-totals.js": "a reader whose RPC is the keyed lane states maxLogBlocks (laneLogBlocks) and no page is wider; another lane keeps its doubling pages",
    "src/revenue-live.js": "the span split into chunks of at most 9,000 blocks (c.chunkBlocks)",
    "src/robinhood-outage.js": "readLogsRanged",
    "src/seller-funding.js": "maxLogBlocks (the lane's, from runLeaderboard; default the bound): the outbound lineage, pairsReader's widest width and the by-address read's tail",
    "src/settle-onchain-proof.js": "the last 1,000 blocks to the head",
    "src/tools/b20-kit.js": "chunks of 9,000 blocks, halved on a refusal",
    "src/tools/chain-kit.js": "the caller's range, refused above 2,000 blocks",
    "src/tools/token-facts.js": "planLogRanges from the token's creation block, keyed lane only, at most HOLDER_LOG_RANGES_MAX ranges; a longer history is marked partial",
    "src/tools/token-traders-kit.js": "chunks of 2,000 blocks, halved on a refusal",
    "src/tools/wallet-pnl.js": "the walk's span is laneLogBlocks of the tool's lanes on the keyed lane and only narrows; another lane starts at the whole window as before",
    // Not the keyed lane: the Tempo node (TEMPO_RPC_URL), whose own bound is 100,000 blocks.
    "src/mpp-leaderboard.js": "Tempo node: chunks of 33,000 blocks",
    "src/mpp-reconcile.js": "Tempo node: chunks of 99,000 blocks",
    "src/tempo-buyer.js": "Tempo node: a 99,000-block proof window and the blocks since a payment",
    // Names the method in a list of list-shaped answers; sends nothing.
    "src/capped-body.js": "no call",
  };
  const walk = (dir) => readdirSync(new URL(dir, import.meta.url), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}${e.name}/`) : e.name.endsWith(".js") ? [`${dir}${e.name}`] : []));
  const senders = walk("../src/").filter((p) => /["']eth_getLogs["']/.test(readFileSync(new URL(p, import.meta.url), "utf8"))).map((p) => p.replace("../", "")).sort();
  const listed = Object.keys(BOUNDED).sort();
  ok(JSON.stringify(senders) === JSON.stringify(listed), `every src file that names eth_getLogs is listed with its range rule (unlisted: ${senders.filter((p) => !listed.includes(p)).join(", ") || "none"}; listed but gone: ${listed.filter((p) => !senders.includes(p)).join(", ") || "none"})`);
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  ok(["src/leaderboard.js", "src/payee-totals.js", "src/robinhood-outage.js", "src/seller-funding.js", "src/tools/token-facts.js", "src/tools/wallet-pnl.js"].every((p) => /from "(?:\.\.?\/)+evm-log-ranges\.js"/.test(src(p))), "the scanners that take their widest range from the bound import it from the one module");
  ok(!/fromBlock: "0x0"/.test(src("src/tools/token-facts.js")) && !/LOG_CHUNK_BLOCKS/.test(src("src/robinhood-outage.js")), "no block 0 to latest read and no second copy of the chunk size is left");

  // THE BOUND IS THE KEYED LANE'S. A read over lanes that hold no keyed one keeps the width it had.
  const { isKeyedLogLane, laneLogBlocks, GETLOGS_MAX_BLOCKS: MAXB } = await import("../src/evm-log-ranges.js");
  const KEYED = "https://base-mainnet.g.alchemy.com/v2/made-up", PUBLIC = "https://base-rpc.publicnode.com";
  ok(isKeyedLogLane(KEYED) && !isKeyedLogLane(PUBLIC) && !isKeyedLogLane("https://g.alchemy.com.example/v2/x") && !isKeyedLogLane("not a url") && !isKeyedLogLane(undefined), "the keyed lane is told by its host alone");
  ok(laneLogBlocks(KEYED) === MAXB && laneLogBlocks([PUBLIC, KEYED], 50_000) === MAXB && laneLogBlocks([KEYED], 9_000) === 9_000, "a list holding the keyed lane is held to 10,000 blocks (a narrower width of its own is kept)");
  ok(laneLogBlocks(PUBLIC) === Infinity && laneLogBlocks([PUBLIC], 50_000) === 50_000 && laneLogBlocks([], 9_000) === 9_000, "a list of other lanes keeps the width it had: none of ours, or its own");

  // THE READ BY ADDRESS (src/evm-address-transfers.js): the same transfers, by sender and recipient, paged.
  const { readAddressTransfers, addressTransfersUnsupported, ADDRESS_TRANSFERS_METHOD } = await import("../src/evm-address-transfers.js");
  const TOK = "0x" + "70".repeat(20), FROM = "0x" + "f1".repeat(20), TO = "0x" + "f2".repeat(20);
  const row = (block, idx, over = {}) => ({ blockNum: "0x" + block.toString(16), uniqueId: `0xabc:log:${idx}`, from: FROM, to: TO, rawContract: { value: "0x" + (1000 + idx).toString(16), address: TOK }, ...over });
  {
    const sent = [];
    const pagesOf = [[row(10, 3), row(10, 1)], [row(12, 0)]];
    const rpc = async (method, params) => { sent.push({ method, p: params[0] }); const i = sent.length - 1; return { transfers: pagesOf[i], ...(i === 0 ? { pageKey: "next-1" } : { pageKey: "" }) }; };
    const r = await readAddressTransfers({ rpc, token: TOK.toUpperCase().replace("0X", "0x"), from: FROM, to: TO, fromBlock: 5, toBlock: 20, maxPages: 5 });
    ok(r.complete && r.pages === 2 && r.stopReason === null && r.transfers.map((t) => `${t.block}:${t.logIndex}:${t.raw}`).join() === "10:1:1001,10:3:1003,12:0:1000", "two pages, followed by page key until none is left, come back complete and in chain order");
    const p0 = sent[0].p;
    ok(sent[0].method === ADDRESS_TRANSFERS_METHOD && p0.fromBlock === "0x5" && p0.toBlock === "0x14" && p0.fromAddress === FROM && p0.toAddress === TO && p0.contractAddresses[0] === TOK && JSON.stringify(p0.category) === '["erc20"]' && p0.maxCount === "0x3e8" && p0.order === "asc" && p0.pageKey === undefined && sent[1].p.pageKey === "next-1", "the call names the token, the sender, the recipient and the blocks, ERC-20 only, 1,000 to a page, oldest first");
  }
  {
    const many = async () => ({ transfers: [row(10, 0)], pageKey: "more" });
    let n = 0;
    const capped = await readAddressTransfers({ rpc: async (m, p) => ({ transfers: [row(10, n)], pageKey: `k${n++}` }), token: TOK, from: FROM, fromBlock: 0, toBlock: 20, maxPages: 3 });
    ok(!capped.complete && capped.stopReason === "pages" && capped.pages === 3 && capped.transfers.length === 0, "the page cap ends a read incomplete, and an incomplete read hands back no transfers");
    let left = 1;
    const budget = await readAddressTransfers({ rpc: async (m, p) => ({ transfers: [row(10, left)], pageKey: `b${left}` }), token: TOK, from: FROM, fromBlock: 0, toBlock: 20, maxPages: 9, take: () => left-- > 0 });
    ok(!budget.complete && budget.stopReason === "budget" && budget.pages === 1 && budget.transfers.length === 0, "the caller's call budget ends it the same way, with no call past the budget");
    const stuck = await readAddressTransfers({ rpc: many, token: TOK, from: FROM, fromBlock: 0, toBlock: 20, maxPages: 9 });
    ok(!stuck.complete && stuck.stopReason === "malformed", "a page key that does not advance is not followed");
  }
  {
    const one = (t) => readAddressTransfers({ rpc: async () => ({ transfers: [t] }), token: TOK, from: FROM, to: TO, fromBlock: 5, toBlock: 20, maxPages: 2 });
    const bads = { "a block outside the range": row(21, 0), "another sender": row(10, 0, { from: TO }), "another recipient": row(10, 0, { to: FROM }), "another token": row(10, 0, { rawContract: { value: "0x1", address: FROM } }), "no log index": row(10, 0, { uniqueId: "0xabc:external" }), "no raw value": row(10, 0, { rawContract: { value: null, address: TOK } }) };
    const res = await Promise.all(Object.values(bads).map(one));
    ok(res.every((r) => !r.complete && r.stopReason === "malformed" && r.transfers.length === 0), `a transfer the filter did not ask for, or one that does not parse, makes the whole read not read (${Object.keys(bads).join("; ")})`);
    const hexIdx = await one(row(10, 0, { uniqueId: "0xabc:log:0x1f" }));
    ok(hexIdx.complete && hexIdx.transfers[0].logIndex === 31, "a log index is read in decimal or in hex");
    const none = await readAddressTransfers({ rpc: async () => ({ transfers: [] }), token: TOK, to: TO, fromBlock: 5, toBlock: 20, maxPages: 2 });
    const empty = await readAddressTransfers({ rpc: async () => { throw new Error("never called"); }, token: TOK, to: TO, fromBlock: 9, toBlock: 8, maxPages: 2 });
    ok(none.complete && none.transfers.length === 0 && none.pages === 1 && empty.complete && empty.pages === 0, "no transfers is a complete read; an empty block range is complete with no call");
    const noList = await readAddressTransfers({ rpc: async () => ({}), token: TOK, to: TO, fromBlock: 5, toBlock: 20, maxPages: 2 });
    ok(!noList.complete && noList.stopReason === "malformed", "an answer with no transfer list is not an empty history");
  }
  {
    const no = await readAddressTransfers({ rpc: async () => { throw new Error('{"code":-32601,"message":"The method alchemy_getAssetTransfers does not exist/is not available"}'); }, token: TOK, from: FROM, fromBlock: 0, toBlock: 9, maxPages: 2 });
    const down = await readAddressTransfers({ rpc: async () => { throw new Error("fetch failed"); }, token: TOK, from: FROM, fromBlock: 0, toBlock: 9, maxPages: 2 });
    ok(no.unsupported && no.stopReason === "unsupported" && !no.complete && !down.unsupported && down.stopReason === "error" && /fetch failed/.test(down.error), "a lane without the method answers unsupported; any other failure is an error, and neither is a read");
    ok(addressTransfersUnsupported("Method not found") && addressTransfersUnsupported("the method alchemy_getAssetTransfers is not supported") && !addressTransfersUnsupported("Too Many Requests") && !addressTransfersUnsupported("execution timeout"), "only a method refusal reads as unsupported");
    let threw = 0;
    for (const bad of [{ token: TOK, from: FROM, fromBlock: 0, toBlock: 9 }, { token: TOK, fromBlock: 0, toBlock: 9, maxPages: 2 }, { token: "0x12", from: FROM, fromBlock: 0, toBlock: 9, maxPages: 2 }]) { try { await readAddressTransfers({ rpc: async () => ({ transfers: [] }), ...bad }); } catch (e) { if (e instanceof TypeError) threw++; } }
    ok(threw === 3, "a read with no page cap, with neither a sender nor a recipient, or with a token that is not an address is a programming error");
  }
}

pub.close(); keyed.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n${fail ? "FAIL" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

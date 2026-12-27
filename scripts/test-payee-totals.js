#!/usr/bin/env node
// The spending wallets' yearly totals per recipient (src/payee-totals.js),
// against stub chain reads: every family's parse, the bounded step, progress
// that resumes without counting twice, a read that fails half way, the view
// and the two operator routes.
//
//   node scripts/test-payee-totals.js          (offline, no server)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { payeeTotalsStep, payeeTotalsView, yearBounds, usdOfAtomic, solanaOutflows, hostsByRecipient, spendingWalletsFromEnv, PAYEE_TOTALS_MAX_CALLS } from "../src/payee-totals.js";
import { parseArgs, fileStore, run } from "./payee-yearly-totals.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const memStore = () => { let body = {}; return { load: async () => structuredClone(body), save: async (b) => { body = structuredClone(b); return true; }, peek: () => body }; };

const YEAR = 2025;
const [START, END] = yearBounds(YEAR);
const NOW = () => Date.UTC(2026, 5, 1);
ok(yearBounds("x") === null && yearBounds(1999) === null && END - START === 365 * 86400, "a year is a calendar year in UTC");
ok(usdOfAtomic("2500000") === "2.500000" && usdOfAtomic(1n) === "0.000001", "amounts are six-decimal atomic units");

// --- EVM: a chain of 1,000 blocks, one a day from 300 days before the year ---
const TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const W = "0x" + "a1".repeat(20), TOKEN = "0x" + "70".repeat(20), R1 = "0x" + "b1".repeat(20), R2 = "0x" + "b2".repeat(20);
const padA = (a) => "0x" + "0".repeat(24) + a.slice(2);
const tsOf = (n) => START - 300 * 86400 + n * 86400;
const HEAD = 999;
const mkLog = (block, from, to, atomic, token = TOKEN) => ({ address: token, topics: [TOPIC, padA(from), padA(to)], data: "0x" + BigInt(atomic).toString(16), blockNumber: "0x" + block.toString(16) });
const LOGS = [mkLog(299, W, R1, 9_000_000), mkLog(300, W, R1, 1_000_000), mkLog(450, W, R2, 2_500_000), mkLog(664, W, R1, 3_000_000), mkLog(665, W, R1, 7_000_000), mkLog(500, R1, W, 99_000_000), mkLog(400, R2, R1, 50_000_000), mkLog(510, W, W, 5_000_000), mkLog(520, W, R2, 4_000_000, "0x" + "66".repeat(20))];
function evmReader({ maxRange = Infinity, failOnceAtBlock = null } = {}) {
  let failed = false;
  const calls = { rpc: 0, logs: 0, ranges: [] };
  return {
    calls,
    rpc: async (method, params) => {
      calls.rpc++;
      if (method === "eth_blockNumber") return "0x" + HEAD.toString(16);
      if (method === "eth_getBlockByNumber") return { timestamp: "0x" + tsOf(parseInt(params[0], 16)).toString(16) };
      throw new Error(`unexpected ${method}`);
    },
    logs: async (f) => {
      calls.logs++;
      const a = parseInt(f.fromBlock, 16), b = parseInt(f.toBlock, 16);
      if (b - a + 1 > maxRange) throw new Error("query exceeds max block range");
      if (failOnceAtBlock != null && !failed && a <= failOnceAtBlock && b >= failOnceAtBlock) { failed = true; throw new Error("upstream reset https://rpc.example/v2/secret-key"); }
      calls.ranges.push([a, b]);
      // Every log in the range is handed back, whatever its token or sender, so the scan's own checks are what keep the others out.
      return LOGS.filter((l) => { const n = parseInt(l.blockNumber, 16); return n >= a && n <= b; });
    },
  };
}
const evmWallet = { chain: "base", family: "evm", token: TOKEN, address: W };
{
  const store = memStore(), reader = evmReader();
  const r = await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: reader }, store, maxCalls: 200, now: NOW });
  const st = store.peek().years[YEAR][`base:${W}`];
  ok(r.wallets[0].state === "complete" && st.from === 300 && st.last === 664 && st.complete === true, `a finished year is read between its first and last blocks, found by timestamp (${st.from}..${st.last})`);
  ok(st.totals[R1].atomic === "4000000" && st.totals[R1].payments === 2 && st.totals[R2].atomic === "2500000" && Object.keys(st.totals).length === 2, `only the token's transfers from the wallet inside the year count, per recipient (${JSON.stringify(st.totals)})`);
  const before = reader.calls.rpc + reader.calls.logs;
  const again = await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: reader }, store, maxCalls: 200, now: NOW });
  ok(again.calls === 0 && reader.calls.rpc + reader.calls.logs === before && again.wallets[0].state === "complete", "a finished year is never read again");
}
{
  // Bounded and resumable: small budgets, a range cap, and the same totals at the end.
  const store = memStore(), reader = evmReader({ maxRange: 40 });
  let steps = 0, state = "more", maxSeen = 0;
  while (state === "more" && steps < 200) {
    const r = await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: reader }, store, maxCalls: 7, now: NOW });
    maxSeen = Math.max(maxSeen, r.calls); state = r.wallets[0].state; steps++;
  }
  const st = store.peek().years[YEAR][`base:${W}`];
  ok(state === "complete" && steps > 3 && maxSeen <= 7, `a step never spends more reads than its budget and the scan finishes over several (${steps} steps, at most ${maxSeen} reads each)`);
  ok(st.totals[R1].atomic === "4000000" && st.totals[R1].payments === 2 && st.totals[R2].atomic === "2500000", "resumed steps count every transfer once");
  ok(reader.calls.ranges.every(([a, b]) => b - a + 1 <= 40) && reader.calls.ranges.every(([a], i, all) => i === 0 || a === all[i - 1][1] + 1) && reader.calls.ranges[0][0] === 300 && reader.calls.ranges.at(-1)[1] === 664, "a refused range is halved, and the pages cover the year's blocks once, in order");
  const capped = await payeeTotalsStep({ year: YEAR, wallets: [{ ...evmWallet, address: "0x" + "c3".repeat(20) }], readers: { base: evmReader({ maxRange: 1 }) }, store: memStore(), maxCalls: 1e9, now: NOW });
  ok(capped.calls === PAYEE_TOTALS_MAX_CALLS && capped.wallets[0].state === "more", `a step's budget is capped whatever is asked (${capped.calls} reads)`);
}
{
  // A read that fails half way keeps the last stored progress and its totals; the reason is redacted.
  const store = memStore(), bad = evmReader({ maxRange: 100, failOnceAtBlock: 500 });
  const r = await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: bad }, store, maxCalls: 200, now: NOW });
  const st = store.peek().years[YEAR][`base:${W}`];
  ok(bad.calls.ranges.some(([a, b]) => a <= 450 && b >= 450) && r.wallets[0].state === "error" && !/secret-key|https?:/.test(JSON.stringify(r) + JSON.stringify(store.peek())) && Object.keys(st.totals).length === 0 && st.complete === false && st.next === undefined, "a read that fails after pages were counted is reported without its URL, and nothing from the failed step is kept");
  const r2 = await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: bad }, store, maxCalls: 200, now: NOW });
  const st2 = store.peek().years[YEAR][`base:${W}`];
  ok(r2.wallets[0].state === "complete" && st2.totals[R1].atomic === "4000000" && st2.totals[R2].atomic === "2500000" && st2.error === null, "the next step reads the year in full, once");
}
{
  // A year still running is read to the tip, and later steps add only what is new.
  const store = memStore();
  const during = () => (tsOf(500) + 10) * 1000;
  const head = { n: 500 };
  const reader = { rpc: async (m, p) => (m === "eth_blockNumber" ? "0x" + head.n.toString(16) : { timestamp: "0x" + tsOf(parseInt(p[0], 16)).toString(16) }), logs: async (f) => LOGS.filter((l) => { const n = parseInt(l.blockNumber, 16); return n >= parseInt(f.fromBlock, 16) && n <= parseInt(f.toBlock, 16); }) };
  const r = await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: reader }, store, maxCalls: 200, now: during });
  const st = () => store.peek().years[YEAR][`base:${W}`];
  ok(r.wallets[0].state === "caught-up" && st().complete === false && st().through === 500 && st().totals[R1].atomic === "1000000", "a year still running reads caught-up, never complete");
  head.n = 700;
  await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: reader }, store, maxCalls: 200, now: () => (tsOf(700) + 10) * 1000 });
  ok(st().totals[R1].atomic === "4000000" && st().totals[R1].payments === 2 && st().complete === true && st().last === 664, "once the year is over the scan stops at its last block and is complete");
}

{
  // THE RANGE BOUND (src/evm-log-ranges.js): on a reader whose RPC is the
  // keyed lane (it states maxLogBlocks) one log read covers at most 10,000
  // blocks, in order, with no gap and no overlap; a budget that ends first
  // leaves the year not complete. A reader of another lane keeps its pages.
  const { GETLOGS_MAX_BLOCKS } = await import("../src/evm-log-ranges.js");
  const BIG_HEAD = 44_999; // the year so far: blocks 0..44,999, ten minutes apart
  const during = () => (START + BIG_HEAD * 600 + 10) * 1000;
  const bigReader = (extra = { maxLogBlocks: GETLOGS_MAX_BLOCKS }) => {
    const ranges = [];
    return { ranges, ...extra,
      rpc: async (m, p) => (m === "eth_blockNumber" ? "0x" + BIG_HEAD.toString(16) : { timestamp: "0x" + (START + parseInt(p[0], 16) * 600).toString(16) }),
      logs: async (f) => { const a = parseInt(f.fromBlock, 16), b = parseInt(f.toBlock, 16); ranges.push([a, b]); return [mkLog(a, W, R1, 1_000_000)].filter(() => a === 0 || a === 40_000); } };
  };
  const reader = bigReader(), store = memStore();
  const r = await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: reader }, store, maxCalls: 200, now: during });
  const st = store.peek().years[YEAR][`base:${W}`];
  ok(reader.ranges.length === 5 && reader.ranges.every(([a, b]) => b - a + 1 <= GETLOGS_MAX_BLOCKS) && reader.ranges[0][0] === 0 && reader.ranges.at(-1)[1] === BIG_HEAD && reader.ranges.every(([a], i, all) => i === 0 || a === all[i - 1][1] + 1), `45,000 blocks are five log reads of at most 10,000 blocks, in order, no gap and no overlap (${JSON.stringify(reader.ranges)})`);
  ok(r.wallets[0].state === "caught-up" && st.through === BIG_HEAD && st.totals[R1].atomic === "2000000" && st.totals[R1].payments === 2, "...and every range's transfers are counted once");
  // A budget that ends first: the cursor is kept and the year is not complete.
  const shortReader = bigReader(), shortStore = memStore();
  let steps = 0, state = "more";
  const first = await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: shortReader }, store: shortStore, maxCalls: 20, now: during });
  const mid = structuredClone(shortStore.peek().years[YEAR][`base:${W}`]);
  ok(first.wallets[0].state === "more" && mid.complete === false && mid.next > 0 && mid.next <= BIG_HEAD && shortReader.ranges.length < 5, `a budget that ends before the last range leaves the wallet "more", not complete, its cursor at block ${mid.next}`);
  state = first.wallets[0].state;
  while (state === "more" && steps++ < 50) state = (await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: shortReader }, store: shortStore, maxCalls: 20, now: during })).wallets[0].state;
  ok(state === "caught-up" && shortReader.ranges.every(([a, b]) => b - a + 1 <= GETLOGS_MAX_BLOCKS) && shortReader.ranges.every(([a], i, all) => i === 0 || a === all[i - 1][1] + 1) && shortStore.peek().years[YEAR][`base:${W}`].totals[R1].atomic === "2000000", "later steps resume at the cursor and count the same totals");
  // A reader of another lane (no bound stated) keeps the pages it had: 50,000 blocks first, doubling.
  const other = bigReader({});
  await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: other }, store: memStore(), maxCalls: 200, now: during });
  ok(other.ranges.length === 1 && other.ranges[0][0] === 0 && other.ranges[0][1] === BIG_HEAD, "a reader that states no bound (a lane that is not the keyed one) reads the 45,000 blocks in one page, as before");
  // The readers are built with the bound only where the chain's RPC is the keyed lane.
  const { payeeTotalsReaders } = await import("../src/payee-totals.js");
  const keyedReaders = await payeeTotalsReaders([{ chain: "base", family: "evm" }], { EVM_RPC_8453: "https://base-mainnet.g.alchemy.com/v2/made-up" });
  const otherReaders = await payeeTotalsReaders([{ chain: "base", family: "evm" }], { EVM_RPC_8453: "https://base.rpc.example" });
  ok(keyedReaders.base?.maxLogBlocks === GETLOGS_MAX_BLOCKS && otherReaders.base && otherReaders.base.maxLogBlocks === undefined, "payeeTotalsReaders states the 10,000-block bound for a chain read on the keyed lane and none for another RPC");
}

// --- Solana ---------------------------------------------------------------------
const SW = "SpendWallet1111111111111111111111111111111", MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", S1 = "SellerOwner11111111111111111111111111111111", S2 = "SellerOwner22222222222222222222222222222222";
const bal = (owner, amount, mint = MINT) => ({ mint, owner, uiTokenAmount: { amount: String(amount) } });
const solTx = (pre, post, err = null) => ({ meta: { err, preTokenBalances: pre, postTokenBalances: post } });
ok(JSON.stringify(solanaOutflows(solTx([bal(SW, 10_000_000), bal(S1, 0)], [bal(SW, 9_000_000), bal(S1, 1_000_000)]), SW).map(([o, a]) => [o, String(a)])) === JSON.stringify([[S1, "1000000"]]), "solana: what leaves the wallet for another owner is counted");
ok(solanaOutflows(solTx([bal(SW, 5)], [bal(SW, 9), bal(S1, 0)]), SW).length === 0 && solanaOutflows(solTx([bal(SW, 9)], [bal(SW, 1), bal(S1, 8)], { e: 1 }), SW).length === 0 && solanaOutflows(solTx([bal(SW, 9, "OtherMint")], [bal(SW, 1, "OtherMint"), bal(S1, 8, "OtherMint")]), SW).length === 0, "solana: an inflow, a failed transaction and another token count nothing");
{
  const day = 86400;
  const sigs = [
    { signature: "s9", blockTime: END + 5 * day },      // next year: skipped, not read
    { signature: "s8", blockTime: END - 2 * day },
    { signature: "s7", blockTime: END - 3 * day, err: { x: 1 } }, // failed: not read
    { signature: "s6", blockTime: START + 9 * day },
    { signature: "s5", blockTime: START - day },         // before the year: the pass stops
    { signature: "s4", blockTime: START - 2 * day },
  ];
  const txs = { s8: solTx([bal(SW, 9_000_000), bal(S1, 0)], [bal(SW, 7_000_000), bal(S1, 2_000_000)]), s6: solTx([bal(SW, 9_000_000)], [bal(SW, 8_500_000), bal(S2, 500_000)]) };
  const calls = [];
  const reader = { rpc: async (m, p) => {
    calls.push(m === "getTransaction" ? `tx:${p[0]}` : `sigs:${p[1].before || ""}:${p[1].until || ""}`);
    if (m === "getTransaction") { if (!txs[p[0]]) throw new Error(`unexpected read of ${p[0]}`); return txs[p[0]]; }
    let list = sigs;
    if (p[1].until) { const u = list.findIndex((s) => s.signature === p[1].until); list = u >= 0 ? list.slice(0, u) : list; }
    if (p[1].before) { const b = list.findIndex((s) => s.signature === p[1].before); list = b >= 0 ? list.slice(b + 1) : []; }
    return list.slice(0, 2); // a page of two, so the pass pages
  } };
  const wallet = { chain: "solana", family: "solana", token: MINT, address: SW };
  const store = memStore();
  let state = "more", steps = 0;
  while (state === "more" && steps < 30) { state = (await payeeTotalsStep({ year: YEAR, wallets: [wallet], readers: { solana: reader }, store, maxCalls: 2, now: NOW })).wallets[0].state; steps++; }
  const st = store.peek().years[YEAR][`solana:${SW}`];
  ok(state === "complete" && steps > 1 && st.totals[S1].atomic === "2000000" && st.totals[S2].atomic === "500000" && Object.keys(st.totals).length === 2, `solana: the year's transfers are counted once across budgeted steps (${steps} steps)`);
  ok(calls.filter((c) => c.startsWith("tx:")).sort().join() === "tx:s6,tx:s8", "solana: only successful transactions inside the year are read");
}

// --- Algorand -------------------------------------------------------------------
{
  const AW = "ALGOSPENDWALLET", A1 = "ALGOSELLERONE", ASSET = 31566704;
  const tx = (round, sender, receiver, amount, asset = ASSET) => ({ "confirmed-round": round, sender, "asset-transfer-transaction": { "asset-id": asset, receiver, amount } });
  const pages = { "": { transactions: [tx(30, AW, A1, 1_500_000), tx(29, A1, AW, 9_000_000)], "next-token": "p2" }, p2: { transactions: [tx(20, AW, A1, 500_000), tx(19, AW, AW, 1), tx(18, AW, A1, 7, 1)], "next-token": "p3" }, p3: { transactions: [] } };
  const paths = [];
  const reader = { getJson: async (path) => { paths.push(path); const u = new URL(`https://x${path}`); return pages[u.searchParams.get("next") || ""]; } };
  const wallet = { chain: "algorand", family: "algorand", token: ASSET, address: AW };
  const store = memStore();
  const a = await payeeTotalsStep({ year: YEAR, wallets: [wallet], readers: { algorand: reader }, store, maxCalls: 2, now: NOW });
  const b = await payeeTotalsStep({ year: YEAR, wallets: [wallet], readers: { algorand: reader }, store, maxCalls: 2, now: NOW });
  const st = store.peek().years[YEAR][`algorand:${AW}`];
  ok(a.wallets[0].state === "more" && b.wallets[0].state === "complete" && st.totals[A1].atomic === "2000000" && st.totals[A1].payments === 2 && Object.keys(st.totals).length === 1, "algorand: transfers the wallet sent in the asset are counted once across pages and steps");
  ok(paths.every((p) => p.startsWith(`/v2/accounts/${AW}/transactions?`) && /asset-id=31566704/.test(p) && /after-time=2024-12-31T23%3A59%3A59/.test(p) && /before-time=2026-01-01T00%3A00%3A00/.test(p)), "algorand: every read is bounded to the year and the asset");
}

// --- the step's guards, the view, attribution ---------------------------------------
{
  let threw = null;
  try { await payeeTotalsStep({ year: 2099, wallets: [], readers: {}, store: memStore(), now: NOW }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 400, "a year that has not started is refused");
  const r = await payeeTotalsStep({ year: YEAR, wallets: [{ chain: "nochain", family: "evm", token: TOKEN, address: W }], readers: {}, store: memStore(), now: NOW });
  ok(r.wallets[0].state === "error" && r.calls === 0, "a wallet with no reader is reported, with no read made");
  let saved = null;
  try { await payeeTotalsStep({ year: YEAR, wallets: [evmWallet], readers: { base: evmReader() }, store: { load: async () => ({}), save: async () => false }, maxCalls: 200, now: NOW }); } catch (e) { saved = e; }
  ok(saved?.statusCode === 503, "a step whose progress cannot be stored fails loudly");

  const body = { years: { [YEAR]: {
    [`base:${W}`]: { chain: "base", family: "evm", address: W, complete: true, totals: { [R1]: { atomic: "1500000000", payments: 40 }, [R2]: { atomic: "2500000", payments: 1 } } },
    [`polygon:${W}`]: { chain: "polygon", family: "evm", address: W, complete: false, through: 77, totals: { [R1]: { atomic: "600000000", payments: 12 } } },
  } } };
  const purchases = new Map([["https://seller-one.example/api/x", new Map([[R1.toUpperCase().replace("0X", "0x"), {}]])], ["seller-two.example", new Map([[R1, {}]])]]);
  const v = payeeTotalsView(body, YEAR, { purchases });
  ok(v.complete === false && v.wallets.length === 2 && v.wallets[0].chain === "base" && v.wallets[0].totalUsd === "1502.500000" && v.wallets[0].recipients[0].address === R1, "the view lists each wallet with its recipients, largest first, and is complete only when every wallet is");
  ok(v.recipients[0].address === R1 && v.recipients[0].usd === "2100.000000" && v.recipients[0].payments === 52 && v.recipients[0].chains.join() === "base,polygon" && v.recipients[0].atOrOverMark === true && v.recipients[1].atOrOverMark === false && v.atOrOverMark === 1 && v.markAtUsd === 2000, "a recipient's total is summed across chains and marked at the mark and over");
  ok(v.recipients[0].hosts.join() === "seller-one.example,seller-two.example" && v.recipients[1].hosts.length === 0, "an address is attributed to the hosts the purchase record names for it, and to none otherwise");
  ok(payeeTotalsView(body, YEAR, { flagAtUsd: 5000 }).atOrOverMark === 0 && payeeTotalsView({}, YEAR).wallets.length === 0 && hostsByRecipient(null).size === 0, "the mark is a setting, and an empty store is an empty view");
}

// --- wallets from the environment --------------------------------------------------
{
  const ADDR = "0x" + "Ab".repeat(20);
  const { wallets, unread } = await spendingWalletsFromEnv({ X402_UPSTREAM_BUYER_ADDRESS: ADDR, SOR_EVM_CHAINS: "polygon,celo", TEMPO_UPSTREAM_BUYER_ADDRESS: "0x" + "cd".repeat(20), SOLANA_UPSTREAM_BUYER_ADDRESS: "SoLaddr", ALGORAND_UPSTREAM_BUYER_ADDRESS: "ALGOADDR" });
  ok(wallets.map((w) => w.chain).join() === "base,polygon,celo,tempo,solana,algorand" && wallets.slice(0, 3).every((w) => w.address === ADDR.toLowerCase() && w.family === "evm" && /^0x[0-9a-f]{40}$/.test(w.token)) && unread.length === 0, "the wallets are the router's EVM chains, Tempo, Solana and Algorand, each from its address variable");
  const none = await spendingWalletsFromEnv({});
  ok(none.wallets.length === 0 && none.unread.length === 0, "no variable set: no wallet, and nothing guessed");
  const bad = await spendingWalletsFromEnv({ X402_UPSTREAM_BUYER_KEY: "not-a-key", SOLANA_UPSTREAM_BUYER_KEY: "[1,2,3]" });
  ok(bad.wallets.length === 0 && bad.unread.includes("base") && bad.unread.includes("solana"), "a key that does not give an address is named as unread, never an error with the key in it");
  const src = readFileSync(new URL("../src/payee-totals.js", import.meta.url), "utf8") + readFileSync(new URL("./payee-yearly-totals.js", import.meta.url), "utf8");
  ok(!/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/.test(src.replace(/0xddf252ad[0-9a-f]+/g, "")) && !/[1-9A-HJ-NP-Za-km-z]{43,44}/.test(src.replace(/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/g, "")), "no wallet address is typed in the module or the script");
}

// --- the script ------------------------------------------------------------------------
{
  ok(parseArgs(["--year", "2025", "--max-calls", "30", "--steps", "4", "--out", "x.json"]).steps === 4 && parseArgs([]).maxCalls === 60, "the script reads its arguments");
  let bad = 0;
  for (const a of [["--year", "soon"], ["--steps", "0"], ["--nope"], ["--max-calls", "0"]]) { try { parseArgs(a); } catch { bad++; } }
  ok(bad === 4, "and refuses ones it does not know");
  const dir = mkdtempSync(join(tmpdir(), "a402-payee-totals-"));
  const progress = join(dir, "progress.json"), outFile = join(dir, "out.json");
  const real = await import("../src/payee-totals.js");
  const lines = [];
  const deps = { ...real, spendingWalletsFromEnv: async () => ({ wallets: [evmWallet], unread: ["solana"] }), payeeTotalsReaders: async () => ({ base: evmReader({ maxRange: 60 }) }), payeeTotalsStep: (o) => real.payeeTotalsStep({ ...o, now: NOW }) };
  const one = await run({ year: YEAR, maxCalls: 10, steps: 1, out: null }, { env: { PAYEE_TOTALS_FILE: progress }, log: (l) => lines.push(l), deps });
  ok(one.last.wallets[0].state === "more" && existsSync(progress), "one bounded step stops and leaves its progress in the file");
  const rest = await run({ year: YEAR, maxCalls: 10, steps: 100, out: outFile }, { env: { PAYEE_TOTALS_FILE: progress }, log: (l) => lines.push(l), deps });
  const written = JSON.parse(readFileSync(outFile, "utf8"));
  ok(rest.last.wallets[0].state === "complete" && written.complete === true && written.recipients[0].usd === "4.000000" && written.recipients[0].payments === 2, "a later run continues from the file and writes the year's totals");
  ok(lines.some((l) => /could not be read: solana/.test(l)) && (await fileStore(progress).load()).years[YEAR] != null, "an unread wallet is named, and the progress file is the store");
  let none = null;
  try { await run({ year: YEAR, maxCalls: 10, steps: 1, out: null }, { env: {}, log: () => {}, deps: { ...deps, spendingWalletsFromEnv: async () => ({ wallets: [], unread: [] }) } }); } catch (e) { none = e; }
  ok(/no spending wallet/.test(String(none?.message)), "with no wallet set the script says so and reads nothing");
}

// --- the operator routes ------------------------------------------------------------------
{
  const server = serverSource();
  ok(/app\.get\("\/__operator\/payee-totals\.json", async \(req, res\) => \{\n  if \(!operatorAuthed\(req\)\) return operatorNotFound\(req, res\);/.test(server), "the view is registered on the app and answers not found without the operator check");
  ok(/app\.post\("\/__operator\/payee-totals\/scan", express\.json\(\{ limit: "4kb" \}\), async \(req, res\) => \{\n  if \(!operatorAuthed\(req\)\) return operatorNotFound\(req, res\);/.test(server), "the scan step is registered on the app behind the same check");
  const publicRefs = server.split("\n").filter((l) => /payeeTotals|payee-totals/.test(l) && !/__operator|^import |_payeeTotalsStepping|^\/\/|^\s+(const|res\.|try|\}|if|_payee)/.test(l));
  ok(publicRefs.length === 0, `nothing but the two operator routes reads the totals (${publicRefs.join(" | ").slice(0, 200) || "none"})`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

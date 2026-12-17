#!/usr/bin/env node
// The Solana board's rebuild stops at its bound and never holds the loop.
// Offline: an in-memory chain plays the RPC, the board's store is a temp file.
//
//   1. A boot rebuild over a payTo with a long backlog of new payments, under
//      the real schedule with a short bound: the run stops before its next
//      transaction read once the bound fires (it used to read the whole
//      backlog first, folded only at its end, so a backlog one run could not
//      finish was read again from the start by every run and the run never
//      stopped), settles { aborted: true }, keeps the batches it folded with
//      their cursor, and the board's word reads stalled with no finish.
//   2. The next boot rebuild resumes from that cursor, reads no payment
//      twice, counts each one once, and its finish clears the word.
//   3. Saving a production-sized board (every payTo's hourly buyer lists)
//      holds no event-loop turn past the bound: the body is serialized a
//      payTo at a time across turns and written off the loop, and the file
//      reads back as the same board. It used to be one JSON.stringify and one
//      synchronous write at every checkpoint of a scan.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gapMeter, bound, OURS_READING } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const guard = setTimeout(() => { console.error("FAIL - the suite did not finish in time (a run did not stop)"); process.exit(1); }, 120_000);

const SOL_FILE = join(mkdtempSync(join(tmpdir(), "sol-board-bound-")), "lb.json");
process.env.SOLANA_LB_CACHE_FILE = SOL_FILE;
process.env.SOLANA_LB_CHECKPOINT_MS = "3600000"; // only the stop at the bound saves mid-scan
process.env.SOLANA_LB_RETRY_PAUSE_MS = "0";
process.env.SOLANA_LB_CONCURRENCY = "1";

const S = await import("../src/board-refresh-slots.js");
const sol = await import("../src/solana-leaderboard.js");
const { creditFromTx } = await import("../src/solana-buyer.js");

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const P = "PayB111111111111111111111111111111111111111";
const nowSec = Math.floor(Date.now() / 1000);
let chain = Array.from({ length: 20 }, (_, i) => ({ signature: `o${20 - i}`, blockTime: nowSec - 3600 - i * 60, buyer: `Buyer${i % 5}`, amount: 1000 }));
const txOf = new Map();
const index = () => { txOf.clear(); for (const x of chain) txOf.set(x.signature, x); };
index();
let txReads = 0;
const readSigs = [];
const rpc = async (method, params) => {
  if (method === "getTokenAccountsByOwner") return { value: [{ pubkey: `ATA-${P}` }] };
  if (method === "getSignaturesForAddress") {
    const { limit = 1000, before, until } = params[1] || {};
    let i = before ? chain.findIndex((x) => x.signature === before) + 1 : 0;
    const out = [];
    for (; i < chain.length && out.length < limit; i++) { if (chain[i].signature === until) break; out.push(chain[i]); }
    return out.map(({ signature, blockTime }) => ({ signature, blockTime, err: null }));
  }
  if (method === "getTransaction") {
    // A paced lane: each read answers on a later turn.
    await new Promise((r) => setTimeout(r, 1));
    txReads++; readSigs.push(params[0]);
    const x = txOf.get(params[0]);
    return { blockTime: x.blockTime, meta: { err: null,
      preTokenBalances: [{ accountIndex: 0, mint: USDC, owner: P, uiTokenAmount: { amount: "0" } }, { accountIndex: 1, mint: USDC, owner: x.buyer, uiTokenAmount: { amount: "999999" } }],
      postTokenBalances: [{ accountIndex: 0, mint: USDC, owner: P, uiTokenAmount: { amount: String(x.amount) } }, { accountIndex: 1, mint: USDC, owner: x.buyer, uiTokenAmount: { amount: String(999999 - x.amount) } }] } };
  }
  throw new Error("unknown " + method);
};
const listPayTos = async () => new Map([[P, new Set(["https://busy.example"])]]);
const base = { listPayTos, rpc, creditFromTx, prime: () => {}, windowHours: 168 };
const count = () => sol.getSolanaLeaderboardSnapshot({ window: "30d" }).rows.find((r) => (r.payTo ?? r.sellerProvided?.payees?.[0]?.payTo) === P)?.inboundTransfers;
const quiet = { log() {}, warn() {}, error() {} };

// ---- 1. a boot rebuild over a long backlog stops at its bound -------------------
const BACKLOG = sol.PAYTO_TX_PER_RUN; // the most new payments one run reads of a payTo
let run1Settled = null, stateAfterCut = null;
{
  await sol.refreshSolanaLeaderboard(base);
  ok(count() === 20, `control: the first scan reads the payTo's history (${count()})`);
  const cursor0 = sol._stateForTest()[P]?.lastSig;
  // The backlog of new payments a run cannot read inside its bound.
  chain = [...Array.from({ length: BACKLOG }, (_, i) => ({ signature: `n${BACKLOG - i}`, blockTime: nowSec - 60 - (i % 3000), buyer: `NewBuyer${i % 40}`, amount: 2000 })), ...chain];
  index();
  S.__resetBoardRefresh();
  txReads = 0; readSigs.length = 0;
  let readsAtBound = -1;
  const logs = [];
  const log = { log() {}, warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  let settle;
  const settled = new Promise((r) => { settle = r; });
  const sched = S.scheduleBoardRefresh({
    board: "solana", bootDelayMs: 0, snapshotAt: () => 0, heapHigh: () => false, runMaxMs: 150, log,
    run: ({ slot, signal }) => {
      signal.addEventListener("abort", () => { readsAtBound = txReads; }, { once: true });
      return sol.refreshSolanaLeaderboard({ ...base, signal, ...(slot ? { peerFreshMs: S.SLOT_PEER_FRESH_MS } : {}) }).then((r) => { settle(r); return r; });
    },
  });
  run1Settled = await Promise.race([settled, new Promise((r) => setTimeout(() => r("not settled"), 30_000))]);
  // The schedule reads the settled run on a later turn.
  await new Promise((r) => setTimeout(r, 5));
  sched.stop();
  const after = txReads - readsAtBound;
  ok(readsAtBound > 0 && readsAtBound < BACKLOG, `the bound fired part-way through the backlog (${readsAtBound} of ${BACKLOG} read)`);
  ok(run1Settled?.aborted === true, `the cut boot rebuild settles { aborted: true } (${JSON.stringify(run1Settled)})`);
  ok(readsAtBound >= 0 && after <= 2, `it stops before its next transaction read once the bound fires (${after} read after the bound; ${txReads} of ${BACKLOG} in all)`);
  const full = S.boardRefreshStatus({ full: true });
  ok(full.status === "stalled" && full.boards.solana?.pastItsBound === true && full.boards.solana?.lastFinishedAt === null, `the word reads stalled with no finish (${JSON.stringify(full.boards.solana)})`);
  ok(logs.some((m) => /solana: boot rebuild still running after/.test(m)) && logs.some((m) => /solana: boot rebuild stopped at its bound/.test(m)), `the log says the boot rebuild passed its bound and then stopped (${logs.length} lines)`);
  const st = sol._stateForTest()[P];
  stateAfterCut = { lastSig: st?.lastSig };
  const folded = sol.summarizeHours(st.hours, { now: Date.now(), coveredFrom: 0 })["30d"].callsSettled - 20;
  const foldedTo = folded > 0 ? chain[BACKLOG - folded].signature : cursor0;
  ok(folded > 0 && folded % sol.FRESH_FOLD_TX === 0 && st.lastSig === foldedTo, `the batches it folded stay, oldest first, with their cursor (${folded} folded, cursor ${st.lastSig})`);
  ok(count() === 20, `the published board is the previous one (${count()})`);
  const doc = JSON.parse(readFileSync(SOL_FILE, "utf8"));
  ok(doc?.state?.[P]?.lastSig === st.lastSig, `the cut run saved the cursor it moved (${doc?.state?.[P]?.lastSig})`);
}

// ---- 2. the next boot rebuild resumes, counts each payment once, clears the word -
{
  const readBefore = new Set(readSigs);
  // The cut run's folds: the backlog from its cursor down to the oldest new payment.
  const k = chain.findIndex((x) => x.signature === stateAfterCut.lastSig);
  const foldedSigs = new Set(chain.slice(k, BACKLOG).map((x) => x.signature));
  txReads = 0; readSigs.length = 0;
  let settle;
  const settled = new Promise((r) => { settle = r; });
  const sched = S.scheduleBoardRefresh({
    board: "solana", bootDelayMs: 0, snapshotAt: () => 0, heapHigh: () => false, runMaxMs: 10 * 60_000, log: quiet,
    run: ({ signal }) => sol.refreshSolanaLeaderboard({ ...base, signal }).then((r) => { settle(r); return r; }),
  });
  const r2 = await Promise.race([settled, new Promise((r) => setTimeout(() => r("not settled"), 60_000))]);
  // The schedule records the finish on the turn after the run settles.
  await new Promise((r) => setTimeout(r, 5));
  sched.stop();
  const reread = readSigs.filter((s) => foldedSigs.has(s)).length;
  ok(r2 !== "not settled" && r2?.aborted !== true, `the next boot rebuild finishes (${JSON.stringify(r2)})`);
  ok(count() === 20 + BACKLOG, `every payment counted once across the cut (${count()} of ${20 + BACKLOG})`);
  ok(reread === 0 && txReads <= BACKLOG - (foldedSigs.size) + 2, `it resumed from the saved cursor: no folded payment read again (${reread} re-read, ${txReads} read, ${readBefore.size} read by the cut run)`);
  const full = S.boardRefreshStatus({ full: true });
  ok(full.status === "ok" && full.boards.solana?.pastItsBound === false && full.boards.solana?.lastFinishedAt, `its finish clears the word (${JSON.stringify(full.boards.solana)})`);
}

// ---- 3. saving a production-sized board holds no long turn --------------------------
let bigPayTos = null;
{
  const addr = (i) => `B${i.toString(36)}`.padEnd(44, "x");
  const h0 = Math.floor(nowSec / 3600);
  const state = {}, rows = [];
  let id = 0;
  // A few busy payTos (30 days of hours, many buyers an hour) among hundreds of quiet ones.
  for (let p = 0; p < 300; p++) {
    const busy = p < 14, hours = {};
    for (let h = 0; h < (busy ? 720 : 12); h++) {
      const f = []; for (let b = 0; b < (busy ? 120 : 2); b++) f.push(addr(id++ % 150_000));
      hours[String(h0 - h)] = { n: f.length * 2, u: f.length * 20_000, f };
    }
    const payTo = addr(1e9 + p);
    state[payTo] = { v: 2, ata: addr(2e9 + p), hours, skipped: 0, bfFrom: nowSec - 7 * 86400, lastSig: "s".repeat(88), bfDone: true };
    rows.push({ payTo, origins: [`https://s${p}.example`], credits: 5, payers: 3, stale: false });
  }
  sol.__setSolanaLeaderboardForTest({ at: Date.now(), rows, state, scanned: rows.length, candidates: rows.length });
  bigPayTos = new Map(rows.map((r) => [r.payTo, new Set(r.origins)]));
  // Nothing serializes the board before the save: a second JSON.stringify of
  // the same objects runs several times faster than the first, which is the
  // one a checkpoint pays.
  const b = bound(50, 3);
  const meter = gapMeter(2);
  const saved = await sol.persistSolanaLeaderboard(SOL_FILE);
  // The meter reads a hold on its next tick: let one run after the save.
  await new Promise((r) => setTimeout(r, 10));
  const { worst } = meter.stop();
  ok(saved === true, "the board is stored");
  const bytes = readFileSync(SOL_FILE).length;
  ok(worst < b.ms, `saving a ${(bytes / 1e6).toFixed(0)} MB board holds no turn past the bound (worst ${worst.toFixed(0)} ms, ${OURS_READING}; ${b.note})`);
  const back = JSON.parse(readFileSync(SOL_FILE, "utf8"));
  ok(isDeepStrictEqual(back.state, JSON.parse(JSON.stringify(state))) && isDeepStrictEqual(back.rows, rows) && back.scanned === rows.length, "the stored file reads back as the same board");
  const shapes = [
    { at: 1, rows: [], state: { a: { x: 1, y: undefined }, b: undefined, c: [1], g: null } },
    { at: 2, state: { p: { hours: { 1: { n: 1, u: 2, f: ["q"] }, 2: { n: 0, u: 0, f: [] }, 3: undefined }, lastSig: "z", skip: undefined }, e: { hours: {} }, h: { hours: [1] }, i: { hours: null, v: 2 } } },
    { state: {} }, { rows: [1] }, null,
  ];
  const parsed = [];
  for (const b of shapes) { try { parsed.push(JSON.parse((await sol.solanaBoardJsonPieces(b)).join(""))); } catch (e) { parsed.push(`unparsable: ${e.message}`); } }
  ok(shapes.every((b, i) => isDeepStrictEqual(parsed[i], JSON.parse(JSON.stringify(b)))), `every board shape's pieces read back as JSON.stringify's (${JSON.stringify(parsed)})`);
  // The sliced read parses what JSON.parse parses: the pieces, Postgres's
  // spaced rendering, escapes and brackets inside strings, an own __proto__ key.
  const tricky = { at: 4, rows: [{ payTo: "r", note: "a}\\\"]{," }], state: { ["q\"}"]: { hours: { 1: { n: 1, u: 2, f: ["]}\\", "x\u2028"] } }, lastSig: "\\" }, p2: { v: 2 } }, tail: [true, null, -1.5e3] };
  const texts = [...shapes.filter(Boolean).map((b) => JSON.stringify(b, null, 1)), JSON.stringify(tricky), JSON.stringify(tricky, null, 2), '{"state":{"__proto__":{"v":1}},"rows":[]}', "  {}  "];
  const reads = [];
  for (const t of texts) { try { reads.push(isDeepStrictEqual(await sol.parseSolanaBoardJson(t, { sliceMs: 0 }), JSON.parse(t))); } catch (e) { reads.push(`threw ${e.message}`); } }
  ok(reads.every((r) => r === true), `the sliced read parses what JSON.parse parses (${reads.join(",")})`);
  ok(await sol.parseSolanaBoardJson('{"state":{"a":1},"rows":[] x').then(() => false, () => true), "text that is not JSON throws");
    // A payTo read while its save is being built: the save keeps the copy it
  // took, and a payTo's hours are serialized one per piece (no turn holds a
  // busy payTo's whole month).
  const live = { at: 3, state: { p: { lastSig: "a", hours: Object.fromEntries(Array.from({ length: 400 }, (_, h) => [h, { n: 1, u: 1, f: ["x"] }])) } } };
  const building = sol.solanaBoardJsonPieces(live, { sliceMs: 0 });
  live.state.p.hours[399].f.push("y"); live.state.p.hours[399].n = 2; live.state.p.lastSig = "b";
  const builtPieces = await building;
  const kept = JSON.parse(builtPieces.join("")).state.p;
  ok(kept.lastSig === "a" && kept.hours[399].n === 1 && kept.hours[399].f.length === 1, `a payTo's cursor and totals are saved as of one moment (${kept.lastSig}, ${kept.hours[399].n}, ${kept.hours[399].f.length})`);
  ok(builtPieces.length >= 400, `a payTo's hours are serialized one per piece (${builtPieces.length} pieces for 400 hours)`);
}

// ---- 4. a run start adopts the stored production-sized board without a long turn ---
{
  // This process holds nothing newer than the stored board (a fresh container).
  sol.__resetSolanaLeaderboardForTest();
  // No new payment anywhere: the run is the adoption and the save.
  // Each call answers on a later turn, as a network read does.
  const quietRpc = async (method) => { await new Promise((r) => setImmediate(r)); return method === "getSignaturesForAddress" ? [] : method === "getTokenAccountsByOwner" ? { value: [] } : null; };
  const b = bound(50, 3);
  // The longest text one JSON.parse call takes while the run reads the store
  // (until it lists its payTos): a fast host parses a whole board inside the
  // turn bound, so the bound alone does not tell a sliced read from one parse.
  const realParse = JSON.parse;
  let longestParse = 0, reading = true;
  JSON.parse = function (text, ...rest) { if (reading && typeof text === "string") longestParse = Math.max(longestParse, text.length); return realParse.call(this, text, ...rest); };
  const storedBytes = readFileSync(SOL_FILE).length;
  const meter = gapMeter(2);
  await sol.refreshSolanaLeaderboard({ listPayTos: async () => { reading = false; return bigPayTos; }, rpc: quietRpc, creditFromTx, prime: () => {}, windowHours: 168 });
  await new Promise((r) => setTimeout(r, 10));
  const { worst } = meter.stop();
  JSON.parse = realParse;
  const st = sol._stateForTest();
  ok(Object.keys(st).length === bigPayTos.size && Object.values(st).filter((x) => Object.keys(x.hours || {}).length === 720).length === 14, `the run started from the stored board's cursors (${Object.keys(st).length} payTos)`);
  ok(longestParse > 0 && longestParse < storedBytes / 8, `the stored board is parsed a payTo at a time (longest single parse ${(longestParse / 1e6).toFixed(1)} MB of ${(storedBytes / 1e6).toFixed(0)} MB)`);
  ok(worst < b.ms, `a run start that adopts a ${(readFileSync(SOL_FILE).length / 1e6).toFixed(0)} MB stored board holds no turn past the bound (worst ${worst.toFixed(0)} ms, ${OURS_READING}; ${b.note})`);
}

clearTimeout(guard);
console.log(`test-solana-board-bound: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// Offline test: /x402-stats splits settlements over every rail we accept.
//
// The rows come from the rails list itself (liveRails(), src/rails.js), and the
// other EVM rails are read by src/evm-chain-boards.js, whose chains are the
// rails list joined to the scan configs. The guard: with every reading in
// hand, the rails left uncounted are exactly SETTLEMENT_READER_GAPS, so a rail
// added to src/rails.js with no reader and no named gap fails here.
//
// Run: node scripts/test-evm-chain-boards.js
import "./lib/offline-stores.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maxOf } from "./lib/spread-safe.js";
process.env.EVM_CHAIN_BOARDS_FILE = join(mkdtempSync(join(tmpdir(), "evm-boards-")), "boards.json");

const { RAILS, liveRails, isRetiredNetwork } = await import("../src/rails.js");
const { rankableChains, runLeaderboard } = await import("../src/leaderboard.js");
const B = await import("../src/evm-chain-boards.js");
const { x402StatsFigures, settlementChains, SETTLEMENT_READER_GAPS, x402StatsPage } = await import("../src/x402-stats-page.js");

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) { pass++; console.log(`ok - ${n}`); } else { fail++; console.error(`FAIL - ${n}`); } };

const SOL = { window: "7d", scannedAt: "2026-12-12T00:00:00.000Z", windowComplete: true, rows: [{ inboundTransfers: 5 }] };
const TEMPO = { generatedAt: Date.parse("2026-12-12T00:00:00Z"), totals: { d7Transfers: 3 }, rows: [{ d7: { transfers: 3 } }] };
const BASE = { settlements7d: 100, wallets7d: 4, asOf: "2026-12-12T00:00:00.000Z" };
/** Every reader's reading in hand, the EVM boards built from their own chain list. */
function fullReadings(rails) {
  const { chains } = B.evmBoardChains({ rails });
  const snap = { generatedAt: 1, chains: Object.fromEntries(chains.map((c, i) => [c.caip2, { transfers7d: i + 1, addressesPaid7d: 1, addressesRead: 2, complete: true, asOf: "2026-12-12T00:00:00.000Z" }])) };
  return { base: BASE, solana: SOL, tempo: TEMPO, evm: { enabled: true, snapshot: snap }, rails };
}
const uncounted = (rows) => rows.filter((r) => !r.counted && r.caip2 !== "eip155:4217").map((r) => r.caip2).sort();
const gaps = Object.keys(SETTLEMENT_READER_GAPS).sort();

// --- the chains come from the rails list ---------------------------------------------
{
  const { chains, unscannable } = B.evmBoardChains();
  const evmRails = liveRails().filter((r) => r.caip2.startsWith("eip155:") && r.caip2 !== "eip155:8453");
  ok(chains.length + unscannable.length === evmRails.length && evmRails.every((r) => chains.some((c) => c.caip2 === r.caip2) || unscannable.some((u) => u.caip2 === r.caip2)), `every EVM rail other than Base is a board chain or named unscannable (${chains.map((c) => c.key).join(",")})`);
  ok(unscannable.length === 0 && chains.every((c) => rankableChains().some((s) => s.caip2 === c.caip2)), "today every one of them has a scan config");
  ok(!chains.some((c) => c.caip2 === "eip155:8453"), "Base is not read here (its own board and the chain-wide reading count it)");
}

// --- every rail has a row, and only the named gaps go uncounted -----------------------
{
  const rows = settlementChains(fullReadings(liveRails()));
  ok(liveRails().every((r) => rows.filter((x) => x.caip2 === r.caip2).length === 1) && rows.length === liveRails().length + 1, "one row per rail we accept, plus Tempo (MPP)");
  ok(JSON.stringify(uncounted(rows)) === JSON.stringify(gaps), `with every reading in hand, the uncounted rails are exactly SETTLEMENT_READER_GAPS (${uncounted(rows).join(",")})`);
  const evmRows = rows.filter((r) => r.caip2.startsWith("eip155:") && r.caip2 !== "eip155:8453" && r.caip2 !== "eip155:4217");
  // The floor is the EVM rails we accept today, derived (a retired rail, src/rails.js
  // RETIRED_RAILS, takes no new payment and has no settlement row; its history
  // stays on the revenue boards).
  ok(evmRows.length >= 5 && evmRows.length === liveRails().filter((r) => r.caip2.startsWith("eip155:") && r.caip2 !== "eip155:8453").length && !evmRows.some((r) => isRetiredNetwork(r.caip2)) && evmRows.every((r) => r.counted && r.measure === "indexed-sellers" && r.transfers7d > 0 && r.addressesRead === 2), `every other EVM rail is counted from its board (${evmRows.length})`);
  ok(rows.filter((r) => !r.counted).every((r) => r.transfers7d === null && typeof r.reason === "string" && r.reason), "an uncounted row carries a reason and a null count, never a zero");
}

// --- the guard: a rail added to the rails list (the live array) ------------------------
{
  const added = [
    { name: "Testchain", asset: "USDC", caip2: "eip155:999999", chainId: 999999 },
    { name: "Othernet", asset: "USDC", caip2: "othernet:1" },
  ];
  for (const rail of added) {
    RAILS.push(rail);
    try {
      const rows = x402StatsFigures(fullReadings(liveRails())).chains;
      ok(rows.some((r) => r.caip2 === rail.caip2), `${rail.name}: a rail added to src/rails.js gets a row with no other edit`);
      ok(JSON.stringify(uncounted(rows)) !== JSON.stringify(gaps), `${rail.name}: added with no reader and no named gap, the guard above fails (control)`);
      if (rail.caip2.startsWith("eip155:")) ok(B.evmBoardChains().unscannable.some((u) => u.caip2 === rail.caip2), `${rail.name}: an EVM rail with no scan config is named unscannable, never skipped`);
    } finally { RAILS.splice(RAILS.indexOf(rail), 1); }
  }
  ok(!liveRails().some((r) => r.caip2 === "eip155:999999"), "the rails list is restored");
}

// --- a board switched off, or not read yet --------------------------------------------
{
  const off = settlementChains({ evm: { enabled: false, snapshot: null } });
  const poly = off.find((r) => r.caip2 === "eip155:137");
  ok(poly && poly.counted === false && /does not read/.test(poly.reason), "boards off: each EVM chain says this server does not read it");
  const errored = settlementChains({ evm: { enabled: true, snapshot: { generatedAt: 1, chains: { "eip155:137": { error: "rpc down" } } } } }).find((r) => r.caip2 === "eip155:137");
  ok(errored.counted === false && errored.reason === "not read yet", "a chain whose only read failed reads not read yet");
  const page = x402StatsPage("https://x.test", { evm: { enabled: false, snapshot: null } });
  ok(page.includes(">Polygon<") && page.includes(">Stellar<") && /not read/.test(page) && !/>0<\/td>/.test(page), "the page lists every rail and prints not read, never a zero");
  // Base's reading is chain-wide and so holds this server's own transfers too:
  // the note scopes the exclusion of our own addresses to the other chains.
  ok(/own receiving addresses are left out of the other chains' counts/.test(page) && !/own addresses are left out\./.test(page), "the note leaves our own addresses out of the other chains only, never Base's chain-wide reading");
}

// --- the rebuild -------------------------------------------------------------------
{
  B.__testReset();
  const ourWallet = "0x" + "a".repeat(40), seller = "0x" + "b".repeat(40), seller2 = "0x" + "c".repeat(40);
  const seen = [];
  const scan = async (opts) => {
    const crawled = await opts.crawledWallets();
    seen.push({ chain: opts.chain, bazaar: opts.bazaar, funding: opts.fundingScan, windowSeconds: opts.windowSeconds, wallets: [...crawled.keys()] });
    if (opts.chain === "celo") throw new Error("all chunks failed at https://rpc.example/v2/SECRETKEY");
    return { asOf: "2026-12-12T01:00:00.000Z", walletsQueried: crawled.size, partial: opts.chain === "polygon", walletEvidence: { [seller]: { callsSettled: 7 }, [seller2]: { callsSettled: 0 } } };
  };
  const payTosFor = async () => new Map([[ourWallet, new Set(["https://us"])], [seller, new Set(["https://s"])], [seller2, new Set(["https://t"])]]);
  const chains = B.evmBoardChains().chains;
  const snap = await B.refreshEvmChainBoards({ payTosFor, own: new Set([ourWallet]), scan, chains });
  ok(seen.length === chains.length && seen.every((s) => s.bazaar === false && s.funding === false && s.windowSeconds === 7 * 86400), "each chain is the board's scan with no registry walk, no funding pass, 7 days");
  ok(seen.every((s) => !s.wallets.includes(ourWallet) && s.wallets.length === 2), "this server's own wallet is left out of every scan");
  const poly = snap.chains["eip155:137"];
  ok(poly.transfers7d === 7 && poly.addressesPaid7d === 1 && poly.addressesRead === 2 && poly.complete === false, `counts: transfers, addresses paid, addresses read, a partial read marked (${JSON.stringify(poly)})`);
  ok(typeof snap.chains["eip155:42220"].error === "string" && snap.chains["eip155:42220"].error.length > 0 && snap.chains["eip155:42220"].transfers7d === undefined, "a failed chain records its error and no count");
  ok(!/0x[0-9a-f]{40}/i.test(JSON.stringify(snap)), "the reading holds no address");
  const scan2 = async (opts) => { if (opts.chain === "polygon") throw new Error("down"); return scan(opts); };
  const snap2 = await B.refreshEvmChainBoards({ payTosFor, own: new Set([ourWallet]), scan: scan2, chains });
  ok(snap2.chains["eip155:137"].transfers7d === 7 && snap2.chains["eip155:137"].lastError === "down", "a chain whose rebuild fails keeps its last counts, marked with the error");
  const rows = settlementChains({ evm: { enabled: true, snapshot: B.evmChainBoardsSnapshot() } });
  ok(rows.find((r) => r.caip2 === "eip155:137").counted === true && rows.find((r) => r.caip2 === "eip155:42220").counted === false, "the page reads the kept counts and leaves the failed chain uncounted");
  const aborted = await B.refreshEvmChainBoards({ payTosFor, scan, chains, signal: { aborted: true } });
  ok(aborted?.aborted === true, "a cut rebuild publishes nothing");
  B.__testReset();
}

// --- runLeaderboard with bazaar:false reads no registry -----------------------------------
{
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw new Error("no network in this test"); };
  try {
    const r = await runLeaderboard({ chain: "polygon", bazaar: false, fundingScan: false, crawledWallets: async () => new Map() });
    ok(fetched === 0 && r.scanSkipped === true && r.walletsQueried === 0, "no registry walk and no read when the crawl has no wallet on the chain");
  } finally { globalThis.fetch = realFetch; }
}

// --- the rebuild's call count and its one summary line ---------------------------------
{
  B.__testReset();
  const lines = [];
  const scan = async (opts) => ({ asOf: "2026-12-12T01:00:00.000Z", walletsQueried: 1, walletEvidence: {}, rpcScan: { getLogsCalls: opts.chain === "polygon" ? 33 : 2, failedCalls: 0, hosts: opts.chain === "polygon" ? { "polygon-mainnet.g.alchemy.com": 30, "polygon.public.example": 3 } : { "rpc.example": 2 } } });
  const chains = B.evmBoardChains().chains;
  const snap = await B.refreshEvmChainBoards({ payTosFor: async () => new Map(), scan, chains, log: (l) => lines.push(l) });
  ok(lines.length === 1 && lines[0].startsWith("[evm-chain-boards] rebuild: ") && lines[0].includes("polygon 33 eth_getLogs via polygon-mainnet.g.alchemy.com x30, polygon.public.example x3") && chains.every((c) => lines[0].includes(`${c.key} `)), `one summary line per rebuild names every chain's calls and hosts (${lines[0]})`);
  ok(snap.chains["eip155:137"].getLogsCalls === 33 && snap.chains["eip155:137"].rpcHosts["polygon.public.example"] === 3, "the counts are kept beside the reading");
  ok(!settlementChains({ evm: { enabled: true, snapshot: snap } }).some((r) => "getLogsCalls" in r || "rpcHosts" in r), "the call figures are not served on the stats rows");
  ok(B.plannedGetLogsCalls("polygon", 150, { blocksFor: () => 288000 }) === 33 && B.plannedGetLogsCalls("polygon", 201, { blocksFor: () => 288000 }) === 66 && B.plannedGetLogsCalls("polygon", 0) === 0, "planned calls: block ranges times wallet chunks");
  B.__testReset();
}

// --- the Alchemy ceiling (src/upstream-hard-caps.js) holds for the board's reads ----------
// The same rule the Base board reads under: every fetch goes through the egress
// meter, which refuses an Alchemy host past its daily ceiling before the call.
{
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    seen.push(u.host);
    const { method } = JSON.parse(init.body);
    const result = method === "eth_blockNumber" ? "0x1000" : method === "eth_getBlockByNumber" ? { number: "0x1000", timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16) } : [];
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { headers: { "content-type": "application/json" } });
  };
  const { installEgressMeter } = await import("../src/egress-meter.js");
  installEgressMeter();
  // The provider's own host or a host under it, by whole labels.
  const isAlchemy = (h) => h === "alchemy.com" || h.endsWith(".alchemy.com");
  process.env.HARDCAP_ALCHEMY_CALLS = "0";
  try {
    const wallet = "0x" + "d".repeat(40);
    const r = await runLeaderboard({ chain: "polygon", bazaar: false, fundingScan: false, reportRpc: true, spanBlocks: 100, rpcs: ["https://polygon-mainnet.g.alchemy.com/v2/TESTKEY", "https://polygon.public.example"], crawledWallets: async () => new Map([[wallet, new Set(["https://s"])]]) });
    ok(!seen.some(isAlchemy) && seen.includes("polygon.public.example"), `past the Alchemy ceiling no read reaches Alchemy; the public host answers (${[...new Set(seen)].join(",")})`);
    ok(r.rpcScan?.getLogsCalls === 1 && r.rpcScan.hosts["polygon.public.example"] === 1 && !JSON.stringify(r.rpcScan).includes("TESTKEY"), "the scan reports its eth_getLogs calls by answering host, never the key");
    process.env.HARDCAP_ALCHEMY_CALLS = "off";
    seen.length = 0;
    await runLeaderboard({ chain: "polygon", bazaar: false, fundingScan: false, reportRpc: true, spanBlocks: 100, rpcs: ["https://polygon-mainnet.g.alchemy.com/v2/TESTKEY", "https://polygon.public.example"], crawledWallets: async () => new Map([[wallet, new Set(["https://s"])]]) });
    ok(seen.some(isAlchemy), "control: with the ceiling off the same scan reads Alchemy first");
  } finally { delete process.env.HARDCAP_ALCHEMY_CALLS; globalThis.fetch = realFetch; }
}

// --- every eth_getLogs range of a board scan is inside the keyed lane's bound -------------
// A board is runLeaderboard's scan: with the keyed lane in its RPC list its
// block chunks are held to GETLOGS_MAX_BLOCKS (laneLogBlocks,
// src/evm-log-ranges.js), whatever a caller or CHUNK_BLOCKS says, so a
// rebuild's few hundred calls per chain never ask the keyed lane for more than
// 10,000 blocks at once. A list of other lanes keeps the chunk it was given.
{
  const { GETLOGS_MAX_BLOCKS, logRangeCount } = await import("../src/evm-log-ranges.js");
  const { DEFAULTS } = await import("../src/leaderboard.js");
  ok(DEFAULTS.chunkBlocks === 9000 || process.env.CHUNK_BLOCKS !== undefined, `the scan's default chunk is the 9,000 blocks it was (${DEFAULTS.chunkBlocks})`);
  let ranges = [];
  const realFetch = globalThis.fetch;
  const HEAD = 0x20000;
  globalThis.fetch = async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    if (method === "eth_getLogs") ranges.push([parseInt(params[0].fromBlock, 16), parseInt(params[0].toBlock, 16)]);
    const result = method === "eth_blockNumber" ? "0x" + HEAD.toString(16) : method === "eth_getBlockByNumber" ? { number: "0x" + HEAD.toString(16), timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16) } : [];
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { headers: { "content-type": "application/json" } });
  };
  process.env.HARDCAP_ALCHEMY_CALLS = "off";
  try {
    const wallet = "0x" + "e".repeat(40);
    // A caller's chunk five times the bound, over a 45,000-block window.
    const r = await runLeaderboard({ chain: "polygon", bazaar: false, fundingScan: false, reportRpc: true, spanBlocks: 45_000, chunkBlocks: 50_000, rpcs: ["https://polygon-mainnet.g.alchemy.com/v2/made-up", "https://polygon.public.example"], crawledWallets: async () => new Map([[wallet, new Set(["https://s"])]]) });
    ranges.sort((a, b) => a[0] - b[0]);
    const lo = ranges[0]?.[0], hi = ranges.at(-1)?.[1];
    ok(ranges.length === logRangeCount(lo, hi) && ranges.length >= 5 && ranges.every(([a, b]) => b - a + 1 <= GETLOGS_MAX_BLOCKS), `a 45,000-block board scan asked with a 50,000-block chunk is ${ranges.length} calls of at most 10,000 blocks (widest ${maxOf(ranges.map(([a, b]) => b - a + 1))})`);
    ok(hi === HEAD && ranges.every(([a], i) => i === 0 || a === ranges[i - 1][1] + 1), "...consecutive to the head, no gap and no overlap");
    ok(r.rpcScan?.getLogsCalls === ranges.length && r.rpcScan.failedCalls === 0, `the scan reports every call it made (${r.rpcScan?.getLogsCalls})`);
    // The same scan over a list with no keyed lane keeps the caller's chunk.
    ranges = [];
    await runLeaderboard({ chain: "polygon", bazaar: false, fundingScan: false, reportRpc: true, spanBlocks: 45_000, chunkBlocks: 50_000, rpcs: ["https://polygon.public.example"], crawledWallets: async () => new Map([[wallet, new Set(["https://s"])]]) });
    ok(ranges.length === 1 && ranges[0][1] === HEAD && ranges[0][1] - ranges[0][0] + 1 > GETLOGS_MAX_BLOCKS, `a list of other lanes keeps the chunk it was given: one call of ${ranges[0]?.[1] - ranges[0]?.[0] + 1} blocks`);
  } finally { delete process.env.HARDCAP_ALCHEMY_CALLS; globalThis.fetch = realFetch; }
}

// --- the ranked chains (Celo): ranked on /leaderboard like Base -------------------------
{
  const CELO = "eip155:42220";
  const all = B.evmBoardChains().chains;
  ok(B.RANKED_EVM_CHAINS.includes(CELO) && all.some((c) => c.caip2 === CELO), "Celo is a ranked chain and a board chain");
  ok(B.rankedChainEnabled(CELO, {}) === true && B.rankedChainEnabled(CELO, { CELO_BOARD: "off" }) === false && B.rankedChainEnabled("eip155:137", {}) === false, "a ranked chain is on unless its switch reads off; an unranked chain is never ranked");
  const readOff = B.boardChainsToRead({ chains: all, env: {} });
  ok(readOff.length === 1 && readOff[0].caip2 === CELO, `boards off: a rebuild reads the ranked chains alone (${readOff.map((c) => c.key).join(",")})`);
  ok(B.boardChainsToRead({ chains: all, env: { CELO_BOARD: "off" } }).length === 0, "boards off and Celo off: nothing is read");
  ok(B.boardChainsToRead({ chains: all, env: { EVM_CHAIN_BOARDS: "on" } }).length === all.length, "boards on: every chain is read once, Celo included (no second scan)");
  ok(B.rankedBoardForQuery("celo", {}) === "celo" && B.rankedBoardForQuery("CELO", {}) === "celo" && B.rankedBoardForQuery("celo", { CELO_BOARD: "off" }) === false, "?chain=celo names the Celo board, and a 404 while its switch is off");
  ok(B.rankedBoardForQuery("polygon", {}) === null && B.rankedBoardForQuery("base", {}) === null && B.rankedBoardForQuery("", {}) === null && B.rankedBoardForQuery("nope", {}) === null, "control: any other value serves Base as before");
  ok(JSON.stringify(B.rankedBoardKeysOn({})) === JSON.stringify(["celo"]) && B.rankedBoardKeysOn({ CELO_BOARD: "off" }).length === 0, "the served ranked keys follow the switch");

  B.__testReset();
  ok(B.rankedEvmBoard("celo", {})?.warming === true && B.rankedEvmBoard("celo", {}).leaderboard.length === 0 && B.rankedEvmBoard("celo", {}).network === CELO, "before the first rebuild the Celo board is a warming placeholder");
  ok(B.rankedEvmBoard("celo", { CELO_BOARD: "off" }) === null && B.rankedEvmBoard("polygon", {}) === null, "switched off, or not a ranked chain: no board");

  const seller = "0x" + "b".repeat(40), seller2 = "0x" + "c".repeat(40), ourWallet = "0x" + "a".repeat(40);
  const row = (w, rank, calls, usd) => ({ rank, name: `https://s${rank}.example`, wallet: w, wallets: [w], network: CELO, origins: [`https://s${rank}.example`], callsSettled: calls, totalUsd: usd, uniqueBuyers: Math.min(calls, 3) });
  const scans = [];
  const scan = async (opts) => {
    const crawled = await opts.crawledWallets();
    scans.push({ chain: opts.chain, wallets: [...crawled.keys()] });
    return { asOf: "2026-12-14T11:00:00.000Z", windowSeconds: 7 * 86400, windowLabel: "7d", maxCallUsd: 0.75, priceMatchMaxUsd: 25, scannedSellers: 2, walletsQueried: crawled.size, scannedBlocks: 604800,
      leaderboard: [row(seller, 1, 9, 0.09), row(seller2, 2, 0, 0)], walletEvidence: { [seller]: { callsSettled: 9 } }, rpcScan: { getLogsCalls: 68, failedCalls: 0, hosts: { "rpc.example": 68 } } };
  };
  const payTosFor = async () => new Map([[ourWallet, new Set(["https://us"])], [seller, new Set(["https://s1.example"])], [seller2, new Set(["https://s2.example"])]]);
  const celoOnly = B.boardChainsToRead({ chains: all, env: {} });
  await B.refreshEvmChainBoards({ payTosFor, own: new Set([ourWallet]), scan, chains: celoOnly, ranked: new Set([CELO]), log: () => {} });
  ok(scans.length === 1 && scans[0].chain === "celo" && !scans[0].wallets.includes(ourWallet), "boards off: one scan, Celo's, with our own wallet left out");
  const board = B.rankedEvmBoard("celo", {});
  ok(board && !board.warming && board.leaderboard.length === 2 && board.leaderboard[0].wallet === seller && board.chain === "celo" && board.windowLabel === "7d" && board.maxCallUsd === 0.75, "the Celo board keeps the scan's ranked rows and the Base board's window and per-call fields");
  ok(!("walletEvidence" in board) && !("rpcScan" in board) && !("routerFundingScan" in board), "the router's wallet evidence and the RPC figures are not on the served board");
  const stats = B.evmChainBoardsSnapshot();
  ok(stats.chains[CELO].transfers7d === 9 && !("boards" in stats) && !/0x[0-9a-f]{40}/i.test(JSON.stringify(stats)), "the stats reading counts Celo and still holds no address");
  ok(Object.keys(stats.chains).length === 1, "a chain this rebuild did not read is not in the reading");
  const celoRow = settlementChains({ evm: { enabled: false, snapshot: stats } }).find((r) => r.caip2 === CELO);
  ok(celoRow.counted === true && celoRow.transfers7d === 9, "with the boards off, /x402-stats still counts Celo from its ranked board's scan");

  const failing = async () => { throw new Error("all chunks failed"); };
  await B.refreshEvmChainBoards({ payTosFor, scan: failing, chains: celoOnly, ranked: new Set([CELO]), log: () => {} });
  const kept = B.rankedEvmBoard("celo", {});
  ok(kept.leaderboard.length === 2 && /all chunks failed/.test(kept.cache.lastError || ""), "a failed rebuild keeps the last Celo board, marked with the error");

  const many = Array.from({ length: B.RANKED_BOARD_ROWS_MAX + 7 }, (_, i) => row("0x" + i.toString(16).padStart(40, "0"), i + 1, 1, 0.01));
  const capped = B.rankedBoardOf({ leaderboard: many }, { key: "celo", caip2: CELO, name: "Celo" });
  ok(capped.leaderboard.length === B.RANKED_BOARD_ROWS_MAX && capped.rowsCapped === true && capped.rowsTotal === many.length, "a ranked board keeps at most RANKED_BOARD_ROWS_MAX rows and says how many there were");

  const { rankedChainSectionHtml } = await import("../src/ledger-leaderboard.js");
  const html = rankedChainSectionHtml(B.rankedEvmBoard("celo", {}));
  ok(/id="celo"/.test(html) && html.includes("Celo, ranked by USDC settled.") && html.includes("/api/leaderboard?chain=celo") && html.includes("0xbbbb"), "the /leaderboard section ranks Celo's sellers and links its JSON");
  ok(!html.includes("0xcccc"), "a seller with no settled call is not ranked on the page");
  ok(rankedChainSectionHtml(null) === "" && rankedChainSectionHtml(B.rankedEvmBoard("celo", { CELO_BOARD: "off" })) === "", "switched off, the page has no Celo section");
  const hostile = rankedChainSectionHtml({ chain: "celo", chainName: "Celo", windowLabel: "7d", leaderboard: [{ ...row(seller, 1, 2, 0.02), name: "<script>x</script>" }] });
  ok(!hostile.includes("<script>x"), "a seller's own name is escaped");
  B.__testReset();
  const warmingHtml = rankedChainSectionHtml(B.rankedEvmBoard("celo", {}));
  ok(/first scan of this chain is still running/.test(warmingHtml), "before the first rebuild the section says the scan is still running, never zero");
}

ok(B.evmChainBoardsEnabled({}) === false && B.evmChainBoardsEnabled({ EVM_CHAIN_BOARDS: "on" }) === true && B.evmChainBoardsEnabled({ EVM_CHAIN_BOARDS: "1" }) === false, "the boards run only with EVM_CHAIN_BOARDS=on");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

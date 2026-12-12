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
process.env.EVM_CHAIN_BOARDS_FILE = join(mkdtempSync(join(tmpdir(), "evm-boards-")), "boards.json");

const { RAILS, liveRails } = await import("../src/rails.js");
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
  ok(evmRows.length >= 10 && evmRows.every((r) => r.counted && r.measure === "indexed-sellers" && r.transfers7d > 0 && r.addressesRead === 2), "every other EVM rail is counted from its board");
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

ok(B.evmChainBoardsEnabled({}) === false && B.evmChainBoardsEnabled({ EVM_CHAIN_BOARDS: "on" }) === true && B.evmChainBoardsEnabled({ EVM_CHAIN_BOARDS: "1" }) === false, "the boards run only with EVM_CHAIN_BOARDS=on");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

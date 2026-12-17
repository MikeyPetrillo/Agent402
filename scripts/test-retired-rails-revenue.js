#!/usr/bin/env node
// Retired rails (src/rails.js RETIRED_RAILS: Sei, OP Mainnet and Avalanche,
// no longer offered since 2026-12-14) in the revenue and stats readers.
//
// Owner decision (2026-12-14): past sales on them stay counted in every total
// exactly as before, and every public per-network breakdown shows them as one
// "Retired networks" row (RETIRED_RAILS_PRESENTATION = "folded"); operator
// views keep each chain. A seeded ledger with rows on all three chains and on
// Base proves:
//   1. the ledger's all-time totals count every row, the three included, and
//      the per-chain map an operator reads keeps each chain;
//   2. the folded map's "retired" row is the sum of the three chains' rows,
//      Base is untouched, and every total is byte-equal folded or not;
//   3. the public snapshot (/api/revenue) and the daily series
//      (/api/revenue/daily) fold the same way, each day's total unchanged;
//   4. /revenue shows one "Retired networks" row and names none of the three;
//   5. /api/stats' public split folds them and its sum is unchanged; the
//      operator split keeps each chain;
//   6. the sales ledger's public summary (/api/sales) counts the three's
//      sales in its totals exactly as the rows sum;
//   7. no retired rail is scanned: the live scan, the ledger's sync loop and
//      the seller leaderboard read the active rails only;
//   8. the presentation is one constant, and "own" gives each chain its row.
//
//   node scripts/test-retired-rails-revenue.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "a402-retired-"));
process.env.REVENUE_LEDGER_DB = join(dir, "ledger.db");
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
process.env.STATS_DB_DIR = dir;

const { recordTransfer, ledgerSummary, ledgerDaily } = await import("../src/revenue-ledger.js");
const live = await import("../src/revenue-live.js");
const { foldRetiredPerChain, foldRetiredDays, publicRevenueSnapshot, revenuePage, scannedEvmKeys, liveScanRailLabels, EVM } = live;
const rails = await import("../src/rails.js");
const { RETIRED_RAILS, RETIRED_RAILS_PRESENTATION, RETIRED_NETWORKS_KEY, RETIRED_NETWORKS_LABEL, RAILS, isRetiredNetwork, publicChainKey, railKey } = rails;
const stats = await import("../src/stats.js");
const sales = await import("../src/sales-ledger.js");
const Database = (await import("better-sqlite3")).default;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const r6 = (n) => Number(Number(n).toFixed(6));

const RETIRED = ["avalanche", "sei", "optimism"];
const W = "0xabc0000000000000000000000000000000000abc";
const NOW = Math.floor(Date.now() / 1000);
const db = new Database(process.env.REVENUE_LEDGER_DB);
// Rows: chain -> [usd, external]
const SEED = {
  base: [[0.003, true], [0.004, true], [0.05, false]],
  avalanche: [[0.002, true], [0.01, false]],
  sei: [[0.001, true], [0.001, true], [0.02, false]],
  optimism: [[0.005, true]],
};
let n = 0;
for (const [chain, rows] of Object.entries(SEED)) {
  db.prepare("INSERT INTO cursors (chain, wallet, next_block, newest_sig, backfilled, caught_up, updated_ts) VALUES (?, ?, 1000000, NULL, 1, 1, ?)").run(chain, W, NOW);
  for (const [usd, external] of rows) {
    n++;
    recordTransfer({ chain, wallet: W, txid: `t${n}:0`, tx_hash: `t${n}`, block: 1000000 - n, when_ts: null, usd, asset: "USDC", external });
  }
}
const wallets = { walletAddress: W, solanaWallet: null, stellarWallet: null, algorandWallet: null, baseExtraWallets: [] };
const sumOf = (chains, pick) => r6(chains.flatMap((c) => SEED[c]).filter(pick).reduce((a, [u]) => a + u, 0));
const countOf = (chains, pick) => chains.flatMap((c) => SEED[c]).filter(pick).length;
const ext = ([, e]) => e, all = () => true;

// ---- 1. the ledger counts every row ----------------------------------------
const summary = ledgerSummary(wallets);
const CHAINS = Object.keys(SEED);
ok(summary.allTimeExternalUsd === sumOf(CHAINS, ext) && summary.allTimeExternalCount === countOf(CHAINS, ext), `all-time external counts the retired chains' rows (${summary.allTimeExternalCount}, $${summary.allTimeExternalUsd})`);
ok(summary.allTimeInboundUsd === sumOf(CHAINS, all) && summary.allTimeInboundCount === countOf(CHAINS, all), "all-time inbound counts them too");
ok(RETIRED.every((c) => summary.perChain[c]?.inboundCount === SEED[c].length), "the operator's per-chain map keeps each retired chain");
ok(RETIRED.every((c) => EVM[c]) && RETIRED_RAILS.map(railKey).sort().join() === [...RETIRED].sort().join(), "their read-configs stay, for history and refunds; RETIRED_RAILS names the three");
ok(!RAILS.some((r) => RETIRED.includes(railKey(r))), "no retired rail is in RAILS (nothing offers it)");

// ---- 2. the fold -------------------------------------------------------------
const folded = foldRetiredPerChain(summary.perChain);
const row = folded[RETIRED_NETWORKS_KEY];
ok(row && row.name === RETIRED_NETWORKS_LABEL && row.retired === true, "one retired row, named Retired networks");
for (const f of ["inboundCount", "externalCount"]) ok(row[f] === RETIRED.reduce((a, c) => a + summary.perChain[c][f], 0), `the retired row's ${f} is the sum of the three chains' rows`);
for (const f of ["inboundUsd", "externalUsd"]) ok(row[f] === r6(RETIRED.reduce((a, c) => a + summary.perChain[c][f], 0)), `the retired row's ${f} is the sum of the three chains' rows`);
ok(!RETIRED.some((c) => c in folded) && JSON.stringify(folded.base) === JSON.stringify(summary.perChain.base), "the three are gone from the folded map and Base is byte-equal");
const totals = (m) => JSON.stringify(["inboundCount", "externalCount", "inboundUsd", "externalUsd"].map((f) => r6(Object.values(m).reduce((a, c) => a + (Number(c[f]) || 0), 0))));
ok(totals(folded) === totals(summary.perChain), `every per-chain total is byte-equal folded or not (${totals(folded)})`);

// ---- 3. the public snapshot and the daily series ----------------------------
const snap = { asOf: new Date().toISOString(), rails: [{ rail: "Base", asset: "USDC", recent: [], balance: 1 }, { rail: "Sei", asset: "USDC", recent: [], balance: 1 }, { rail: "Optimism", asset: "USDC", recent: [], balance: 1 }], allTime: summary, standing: {}, card: null, mpp: null, decide: null, agents: null, range: null };
const pub = publicRevenueSnapshot(snap);
const grand = (a) => JSON.stringify(Object.fromEntries(Object.entries(a).filter(([k]) => k !== "perChain")));
ok(grand(pub.allTime) === grand(summary), "/api/revenue's all-time totals are byte-equal to the ledger's");
ok(pub.allTime.perChain[RETIRED_NETWORKS_KEY]?.inboundCount === row.inboundCount && !RETIRED.some((c) => c in pub.allTime.perChain), "/api/revenue's per-chain map shows the one retired row");
ok(pub.rails.map((r) => r.rail).join() === "Base", "/api/revenue lists no retired rail's scan row");
const daily = ledgerDaily(wallets, null, { withScope: true });
const fd = foldRetiredDays(daily);
const dayTotals = (d) => JSON.stringify(Object.entries(d.days.reduce((m, r) => { const t = m[r.day] ||= {}; for (const [k, v] of Object.entries(r)) if (typeof v === "number") t[k] = r6((t[k] || 0) + v); return m; }, {})).sort());
ok(dayTotals(fd) === dayTotals(daily), "/api/revenue/daily: each day's totals are byte-equal folded or not");
ok(fd.days.some((r) => r.chain === RETIRED_NETWORKS_KEY) && !fd.days.some((r) => RETIRED.includes(r.chain)), "/api/revenue/daily shows one retired row per day and no retired chain");
ok(JSON.stringify(fd.scope) === JSON.stringify(daily.scope), "its scope block is unchanged");
const rk = fd.days.filter((r) => r.chain === RETIRED_NETWORKS_KEY).reduce((a, r) => a + r.extTx + r.intTx, 0);
ok(rk === countOf(RETIRED, all), "the retired rows carry every retired transfer the series dates");

// ---- 4. /revenue ----------------------------------------------------------------
const html = revenuePage("https://example.test", snap);
ok(/data-rail="retired"[\s\S]*?Retired networks/.test(html), "/revenue shows one Retired networks row");
// Owner decision (2026-12-14, second): the group row opens (native details,
// no script) to each retired network's own row, same columns, read from the
// unfolded per-chain figures; the retired group is always the table's last
// rows, and Lightning (ranked among the live rails) always sits above it.
const railTable = (/<table\b[^>]*>(?:(?!<\/table>)[\s\S])*?id="rvRetired"[\s\S]*?<\/table>/.exec(html.slice(html.lastIndexOf("<table", html.indexOf('id="rvRetired"')))) || [""])[0];
const tbodies = [...railTable.matchAll(/<tbody\b[^>]*>[\s\S]*?<\/tbody>/g)].map((m) => m[0]);
const retiredTb = tbodies.find((t) => /class="rv-retired"/.test(t)) || "";
ok(/<details id="rvRetired"><summary><strong>Retired networks<\/strong>/.test(retiredTb), "the Retired networks row is a native details summary");
const chainRows = [...retiredTb.matchAll(/<tr data-rail="([a-z]+)" class="rv-retired-chain">([\s\S]*?)<\/tr>/g)];
ok(chainRows.map((m) => m[1]).sort().join() === [...RETIRED].sort().join(), `it opens to one row per retired chain (${chainRows.map((m) => m[1]).join(", ")})`);
ok(chainRows.every(([, k, body]) => { const nums = [...body.matchAll(/<td class="num">([^<]*)<\/td>/g)].map((m) => m[1]); return nums[0] === String(summary.perChain[k].inboundCount) && nums[1] === String(summary.perChain[k].externalCount); }), "each chain's row carries that chain's own counts, in the same columns");
ok(chainRows.map((m) => Number(/<td class="num">([^<]*)/.exec(m[2])[1])).every((n, i, a) => i === 0 || a[i - 1] >= n), "the chain rows are ranked by transactions");
ok(/\.rv-retired-chain\{display:none\}/.test(html) && /\.rv-retired:has\(details\[open\]\) \.rv-retired-chain\{display:table-row\}/.test(html), "the chain rows show only while the details is open");
ok(tbodies.at(-1) === retiredTb && tbodies.length >= 2, "the retired group is the table's last tbody");
const lnSnap = { ...snap, lightning: { offered: { "x402-lnbtc": true }, byWire: { "x402-lnbtc": { count: 0, external: 0, externalUsd: 0 } } } };
const lnHtml = revenuePage("https://example.test", lnSnap);
ok(lnHtml.indexOf('data-rail="lightning"') > 0 && lnHtml.indexOf('data-rail="lightning"') < lnHtml.indexOf('<tbody class="rv-retired">'), "Lightning sits above the retired group, even with no sale");
const control = revenuePage("https://example.test", { ...snap, allTime: { ...summary, perChain: { base: summary.perChain.base } } });
ok(!/<tbody class="rv-retired">|id="rvRetired"|data-rail="(retired|sei|optimism|avalanche)"/.test(control) && /data-rail="retired"/.test(html), "control: with no retired sale there is no retired row");

// ---- 5. /api/stats --------------------------------------------------------------
const entries = [["eip155:8453", 5], ["eip155:1329", 3], ["eip155:10", 2], ["eip155:43114", 1]];
const pubSplit = stats.mergeNetworkCounters(entries, { foldRetired: true });
const opSplit = stats.mergeNetworkCounters(entries);
ok(pubSplit[RETIRED_NETWORKS_KEY] === 6 && pubSplit.base === 5 && !("sei" in pubSplit), "the public split shows one retired key, the sum of the three");
ok(Object.values(pubSplit).reduce((a, b) => a + b, 0) === Object.values(opSplit).reduce((a, b) => a + b, 0), "its sum is unchanged");
ok(opSplit.sei === 3 && opSplit.optimism === 2 && opSplit.avalanche === 1, "the operator split keeps each chain");
const statsSrc = readFileSync(new URL("../src/stats.js", import.meta.url), "utf8");
ok(statsSrc.includes('viaUSDCByNetwork: mergeNetworkCounters(S.usdcNetCounters().map((r) => [r.k.slice("usdcNet:".length), r.n]), { foldRetired: true })') && statsSrc.includes('const viaUSDCByNetwork = mergeNetworkCounters(S.usdcNetCounters().map((r) => [r.k.slice("usdcNet:".length), r.n]));'), "getStats (/api/stats) folds; the operator stats read does not");

// ---- 6. /api/sales ----------------------------------------------------------------
let tx = 0;
const nets = { base: 0.003, sei: 0.001, optimism: 0.005, avalanche: 0.002 };
for (const [network, priceUsd] of Object.entries(nets)) sales.recordSale({ slug: "hash", priceUsd, rail: "usdc", network, payer: "0x00000000000000000000000000000000000000b1", tx: `0x${(++tx).toString(16).padStart(64, "0")}`, wire: "x402" });
const ss = sales.salesSummary({ days: 30 });
ok(r6(ss.totals.external.revenueUsd) === r6(Object.values(nets).reduce((a, b) => a + b, 0)) && ss.totals.external.sales === 4, `/api/sales counts the retired chains' sales in its totals (${ss.totals.external.sales}, $${ss.totals.external.revenueUsd})`);
ok(!/"(sei|optimism|avalanche)"/.test(JSON.stringify(ss)), "and names no network in its public summary");

// ---- 7. no retired rail is scanned -------------------------------------------
ok(!scannedEvmKeys().some((k) => RETIRED.includes(k)) && scannedEvmKeys().includes("base"), "the live scan reads the active rails only");
ok(!liveScanRailLabels().some((l) => ["Sei", "Optimism", "Avalanche"].includes(l)), "a snapshot is fresh without a retired rail's row");
const ledgerSrc = readFileSync(new URL("../src/revenue-ledger.js", import.meta.url), "utf8");
ok(/for \(const chain of Object\.keys\(EVM\)\.filter\(\(c\) => !isRetiredNetwork\(c\)\)\)/.test(ledgerSrc), "the ledger's sync loop skips them");
ok(/\.\.\.Object\.keys\(EVM\)\.map\(\(k\) => \[k, walletAddress\?\.toLowerCase\(\)\]\)/.test(ledgerSrc), "while its totals still read every chain (walletPairs)");
const { rankableChains } = await import("../src/leaderboard.js");
ok(!rankableChains().some((c) => RETIRED.includes(c.key)), "the seller leaderboard ranks no retired rail");

// ---- 8. one constant --------------------------------------------------------
ok(RETIRED_RAILS_PRESENTATION === "folded", "the presentation constant defaults to folded (owner decision 2026-12-14)");
const own = foldRetiredPerChain(summary.perChain, "own");
ok(own === summary.perChain && RETIRED.every((c) => own[c]), "\"own\" leaves each chain its own row");
ok(foldRetiredDays(daily, "own") === daily, "and the daily series as it was");
ok(publicChainKey("sei") === RETIRED_NETWORKS_KEY && publicChainKey("sei", "own") === "sei" && publicChainKey("base") === "base", "publicChainKey folds only a retired name");
ok(isRetiredNetwork("eip155:10") && isRetiredNetwork("Avalanche C-Chain") && isRetiredNetwork("OP Mainnet") && !isRetiredNetwork("eip155:100") && !isRetiredNetwork("base"), "isRetiredNetwork reads a key, a CAIP-2 id or a name, and nothing else");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

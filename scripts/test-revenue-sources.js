#!/usr/bin/env node
// Offline: revenue by payment source (src/revenue-sources.js, read by
// src/sales-ledger.js salesBySource), the breakdown only the operator reads
// (/__operator/revenue-by-source.json). A seeded ledger holds one sale per
// source; the breakdown's lines and total are exact, an AWS Marketplace sale
// is counted in every public total and is its own line, no public reader
// returns its payment id, a prepaid-credits pack is shown but counted once,
// when it is spent, and no public surface (/api/revenue, /revenue,
// /transparency) carries the breakdown, apart from Robinhood Chain's per-token
// sub-rows on /revenue (sales and dollars at sale).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { serverSource } from "./lib/server-source.js";

const dir = mkdtempSync(join(tmpdir(), "a402-revsrc-"));
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
process.env.REVENUE_LEDGER_DB = join(dir, "ledger.db");
process.env.STATS_DB_DIR = dir;
process.env.REVENUE_DAILY_START = "2026-01-01";

const ledger = await import("../src/sales-ledger.js");
const { recordSale, salesSummary, salesBySource, salesBySourceAsync, externalByNetwork, externalSlugWindow, topByBuyers, buyerScorecard, proofFeed } = ledger;
const { saleSourceOf, buildSourceBreakdown, chainKeyOfNetwork, tokenUnitsToDecimal, SALE_SOURCES } = await import("../src/revenue-sources.js");
const { NON_DOLLAR_ASSET_META } = await import("../src/non-dollar-assets.js");
const { CASHCAT } = await import("../src/cashcat-quote.js");
const { isCountedRail, isPrivateRail, publicRailName } = await import("../src/paid-rails.js");
const { railsWithOutsideSettlements } = await import("../src/host-entry.js");
const { RAILS } = await import("../src/rails.js");
const { revenuePage, revenueApiHandlers, publicRevenueBody } = await import("../src/revenue-live.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9;

const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20), T = "0x" + "c3".repeat(20);
const tx = (n) => "0x" + String(n).repeat(64).slice(0, 64);
const AWS_PAYMENT_ID = "awspay-7f3e9c1d-0000-4abc-9def-123456789abc";
const REF_TX = tx(9);
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";

// One sale per source, plus rows no figure counts (proof of work, our own run).
recordSale({ slug: "hash", priceUsd: 0.01, rail: "usdc", network: "base", payer: A, tx: tx(1), wire: "x402" });
recordSale({ slug: "whois", priceUsd: 0.02, rail: "usdc", network: "robinhood (USDG)", payer: A, tx: tx(2), wire: "x402", asset: USDG, tokenAmount: "20000" });
recordSale({ slug: "whois", priceUsd: 0.05, rail: "usdc", network: "robinhood (USDG)", payer: B, tx: tx(3), wire: "x402", asset: CASHCAT.address, tokenAmount: "1234500000000000000000" });
recordSale({ slug: "hash", priceUsd: 0.003, rail: "usdc", network: "tempo", payer: T, tx: tx(4), wire: "mpp-tempo" });
recordSale({ slug: "recall-report", priceUsd: 1, rail: "card", network: "stripe", payer: null, tx: "pi_report1", wire: "stripe-checkout" });
recordSale({ slug: "monitor", priceUsd: 5, rail: "card", network: "stripe", payer: null, tx: "in_sub1", wire: "stripe-subscription" });
recordSale({ slug: "credits:starter", priceUsd: 20, rail: "card-prepaid", network: "stripe", payer: "key_1", tx: "pi_pack1", wire: "stripe-checkout" });
recordSale({ slug: "hash", priceUsd: 0.25, rail: "credits", network: "stripe", payer: "key_1", tx: null, wire: "credits" });
recordSale({ slug: "echo", priceUsd: 0.003, quoteUsd: 0.003, rail: "aws", network: "aws:base", payer: null, tx: AWS_PAYMENT_ID, wire: "aws" });
recordSale({ slug: "whois", priceUsd: 0.0075, quoteUsd: 0.01, rail: "referral", wire: "referral", network: "base", payer: B, tx: REF_TX });
recordSale({ slug: "hash", priceUsd: 0.001, rail: "pow", network: null, payer: null, tx: null });
recordSale({ slug: "hash", priceUsd: 0.5, rail: "usdc", network: "base", payer: A, tx: tx(5), wire: "x402", synthetic: true });
const TOTAL = 0.01 + 0.02 + 0.05 + 0.003 + 1 + 5 + 0.25 + 0.003 + 0.01;

// --- the AWS rule ---
ok(isCountedRail("aws") && isPrivateRail("aws") && publicRailName("aws") === "marketplace", "aws is counted in public figures and stays a private rail (no public reader returns its row)");

// --- the breakdown, line by line ---
const bs = salesBySource({ days: 30 });
const all = bs.allTime;
const line = (k, b = all) => b.sources.find((s) => s.source === k);
ok(JSON.stringify(all.sources.map((s) => s.source)) === JSON.stringify(SALE_SOURCES.map((s) => s.key).filter((k) => k !== "seller-ads")) && JSON.stringify(SALE_SOURCES.map((s) => s.key)) === JSON.stringify(["x402", "mpp", "card", "seller-ads", "credits", "aws", "marketplace"]), "one line per source, in display order: CASHCAT is a sub-row of its chain, never a source of its own");
const x = line("x402");
ok(x.sales === 3 && near(x.usd, 0.08) && JSON.stringify(x.byChain.map((c) => [c.chain, c.name, c.asset, c.sales, c.usd])) === JSON.stringify([["robinhood", "Robinhood Chain", undefined, 2, 0.07], ["base", "Base", "USDC", 1, 0.01]]), `x402: three sales, $0.08, split by chain, CASHCAT counted under Robinhood Chain (${JSON.stringify(x.byChain)})`);
ok(near(x.byChain.reduce((a, c) => a + c.usd, 0), x.usd) && x.byChain.reduce((a, c) => a + c.sales, 0) === x.sales, "the chain rows add up to the x402 line");
const rh = x.byChain.find((c) => c.chain === "robinhood");
ok(JSON.stringify(rh.byAsset?.map((a) => [a.asset, a.sales, a.usd])) === JSON.stringify([["USDG", 1, 0.02], ["CASHCAT", 1, 0.05]]), `Robinhood Chain splits into USDG and CASHCAT, the dollar asset first (${JSON.stringify(rh.byAsset)})`);
ok(rh.byAsset.reduce((a, s) => a + s.sales, 0) === rh.sales && near(rh.byAsset.reduce((a, s) => a + s.usd, 0), rh.usd), "the asset sub-rows add up to the chain row");
const cc = rh.byAsset.find((a) => a.asset === "CASHCAT");
ok(cc.sales === 1 && near(cc.usd, 0.05) && cc.tokenAmount === "1234.5" && cc.usdBasis === "at sale" && !("tokenAmount" in rh.byAsset[0]), `CASHCAT sub-row: one sale, 1234.5 CASHCAT from base units, $0.05 at sale (price_usd as booked); the USDG sub-row carries no token amount (${JSON.stringify(cc)})`);
const baseRow = x.byChain.find((c) => c.chain === "base");
ok(baseRow.asset === "USDC" && !("byAsset" in baseRow), "a chain with a single asset carries its asset and no sub-rows");
const m = line("mpp");
ok(m.sales === 1 && near(m.usd, 0.003) && m.byNetwork.length === 1 && m.byNetwork[0].chain === "tempo" && m.byNetwork[0].name === "Tempo", `MPP: the Tempo sale (${JSON.stringify(m)})`);
const card = line("card");
ok(card.sales === 2 && near(card.usd, 6) && card.reports.sales === 1 && near(card.reports.usd, 1) && card.subscriptions.sales === 1 && near(card.subscriptions.usd, 5), `card: one report and one subscription invoice (${JSON.stringify(card)})`);
const cr = line("credits");
ok(cr.sales === 1 && near(cr.usd, 0.25) && cr.spent.sales === 1 && near(cr.spent.usd, 0.25) && cr.packsSold.sales === 1 && near(cr.packsSold.usd, 20) && cr.counted === "spent", `credits: spent counted ($0.25), the $20 pack shown beside it (${JSON.stringify(cr)})`);
const aws = line("aws");
ok(aws.sales === 1 && near(aws.usd, 0.003) && Object.keys(aws).sort().join() === "label,sales,source,usd", `AWS Marketplace: a count and dollars, nothing else (${JSON.stringify(aws)})`);
const mk = line("marketplace");
ok(mk.sales === 1 && near(mk.usd, 0.01), `marketplace listings: the referral sale at the buyer's price, never the net (${JSON.stringify(mk)})`);
ok(all.sales === 9 && near(all.usd, +TOTAL.toFixed(4)), `total: nine sales, $${+TOTAL.toFixed(4)}: no pack, no free row, no run of ours (${all.sales}, $${all.usd})`);
ok(near(all.sources.reduce((a, s) => a + s.usd, 0), all.usd), "the lines add to the total");
ok(/once, when they are spent/.test(all.creditsNote) && /once, under one source/.test(all.note), "the notes say credits count once, when spent, and each sale once");

// --- the same total every public sales figure reads ---
const sum = salesSummary({ days: 30 });
ok(near(sum.totals.external.revenueUsd, all.usd), `the breakdown's total is /api/sales's external revenue (${sum.totals.external.revenueUsd} vs ${all.usd})`);
ok(sum.totals.byRail["external:marketplace"] === 2 && !("external:aws" in sum.totals.byRail), `the rail split counts the AWS sale under marketplace, never its own rail name (${JSON.stringify(sum.totals.byRail)})`);
const echo = externalSlugWindow(0, Date.now() + 1000).find((r) => r.slug === "echo");
ok(echo && echo.sales === 1 && near(echo.revenue, 0.003) && echo.buyers === 0, `the bestsellers feed counts the AWS sale under its tool, with no buyer (${JSON.stringify(echo)})`);

// --- the recent window ---
ok(bs.recent.days === 30 && near(bs.recent.usd, all.usd) && bs.recent.sales === 9, "the recent window holds the same sales today");
const later = salesBySource({ days: 30, now: Date.now() + 40 * 86_400_000 });
ok(later.recent.sales === 0 && later.recent.usd === 0 && later.recent.sources.every((s) => s.sales === 0) && line("x402", later.recent).byChain.find((c) => c.chain === "robinhood")?.tokenAmount === "0" && later.allTime.sales === 9, "forty days on, the recent window is empty and all-time is unchanged");
const asyncBs = await salesBySourceAsync({ days: 30 });
ok(JSON.stringify(asyncBs) === JSON.stringify(bs), "the async walk gives the same answer");

// --- no public reader returns the AWS row's payment id ---
const publicReads = {
  salesSummary: sum, salesBySource: bs, externalByNetwork: externalByNetwork({ days: 30 }),
  externalSlugWindow: externalSlugWindow(0, Date.now() + 1000), topByBuyers: topByBuyers({ days: 30, limit: 20 }),
  buyerScorecard: buyerScorecard({ months: 2, minGroup: 1 }), proofFeed: proofFeed({ slug: "echo" }),
};
for (const [name, v] of Object.entries(publicReads)) ok(!JSON.stringify(v).includes(AWS_PAYMENT_ID) && !JSON.stringify(v).includes(REF_TX), `${name} never carries the AWS payment id or a marketplace sale's transaction`);
ok(!/referral|"aws:base"/.test(JSON.stringify(bs)), "the breakdown names neither the private rail nor the AWS network");
const byNet = publicReads.externalByNetwork;
ok(byNet["aws:base"]?.settlements === 1 && byNet["aws:base"].buyers === 0 && railsWithOutsideSettlements({ "aws:base": byNet["aws:base"] }, RAILS).withOutside.length === 0, "the per-network split keys the AWS sale aws:base, which no chain's figure reads, with no buyer");

// --- the operator route carries it; no public surface does ---
const app = express();
const snap = { spec: "agent402-revenue/1", asOf: new Date().toISOString(), rails: [] };
const OP = "op-token";
const api = revenueApiHandlers({ snapshot: async () => snap, ledger: async () => ({ sales: sum, bySource: bs }), bySource: async () => bs, authed: (req) => req.headers["x-operator-token"] === OP });
app.get("/api/revenue", api.publicHandler);
app.get("/__operator/revenue-by-source.json", api.bySourceHandler);
const srv = app.listen(0, "127.0.0.1");
await new Promise((r) => srv.once("listening", r));
try {
  const base = `http://127.0.0.1:${srv.address().port}`;
  const res = await fetch(`${base}/api/revenue`);
  const text = await res.text();
  const body = JSON.parse(text);
  ok(res.status === 200 && near(body.sales?.totals?.external?.revenueUsd, all.usd) && !("bySource" in body) && !/By payment source|"byChain"|"packsSold"|"byAsset"|"tokenAmount"|"usdBasis"|CASHCAT/.test(text), "/api/revenue keeps the sales total and carries no bySource, even when the ledger hands it one");
  ok(!text.includes(AWS_PAYMENT_ID) && !text.includes(REF_TX), "/api/revenue never carries the AWS payment id or a marketplace transaction");
  const refused = await fetch(`${base}/__operator/revenue-by-source.json`);
  ok(refused.status === 404 && !/bySource|byChain/.test(await refused.text()), "the operator route answers 404 without the operator token");
  const op = await fetch(`${base}/__operator/revenue-by-source.json`, { headers: { "x-operator-token": OP } });
  const opBody = await op.json();
  ok(op.status === 200 && /no-store/.test(op.headers.get("cache-control") || "") && near(opBody.bySource?.allTime?.usd, all.usd) && opBody.bySource.allTime.sources.find((s) => s.source === "aws")?.sales === 1 && opBody.bySource.recent?.days === 30, "with the token it answers bySource.allTime and bySource.recent, the AWS line in them, never cached");
} finally { srv.close(); }
ok(!("bySource" in publicRevenueBody({ ...snap, bySource: bs }, { bySource: bs })), "publicRevenueBody drops bySource from the snapshot and the ledger alike");
ok(!/"byAsset"|"byChain"|"usdBasis"|CASHCAT/.test(JSON.stringify(publicRevenueBody({ ...snap, bySource: bs }, { sales: sum, bySource: bs }))) && !/"byAsset"|"usdBasis"/.test(JSON.stringify(sum)), "no public body (/api/revenue, /api/sales) carries a per-asset sub-row or a token amount");
const html = revenuePage("https://example.test", { ...snap, bySource: bs, allTime: {}, card: null, mpp: null, decide: null, agents: null, range: null });
ok(!/By payment source|rvSources|rv-src|data-rv-live="sources"/.test(html) && !html.includes("1234.5") && !/byAsset|USDG<\/|CASHCAT/.test(html), "/revenue renders no by-source section, and no per-asset sub-row unless its ledger hands it the Robinhood split");
// Owner decision 2026-12-09: /revenue shows Robinhood Chain's CASHCAT sales
// under its row, sales and dollars at sale only. The chain row reads USDG
// from the chain, so no USDG line from the sale records is shown under it
// (it would not add up to the row): only the CASHCAT line.
{
  const { publicChainAssetSplit } = await import("../src/revenue-sources.js");
  const split = publicChainAssetSplit(bs, "robinhood");
  ok(JSON.stringify(split) === JSON.stringify([{ asset: "CASHCAT", sales: 1, usd: 0.05, usdBasis: "at sale" }]), `the public split is the CASHCAT line alone, with no USDG line and no token amount (${JSON.stringify(split)})`);
  ok(publicChainAssetSplit(bs, "base") === null && publicChainAssetSplit(null) === null && publicChainAssetSplit({ allTime: { sources: [] } }) === null, "a chain with one asset, or no breakdown, has no split");
  const usdgOnly = { allTime: { sources: [{ source: "x402", byChain: [{ chain: "robinhood", byAsset: [{ asset: "USDG", sales: 3, usd: 0.06 }, { asset: "USDG", sales: 1, usd: 0.02 }] }] }] } };
  ok(publicChainAssetSplit(usdgOnly, "robinhood") === null, "a split with no non-dollar line hands out nothing");
  const rhRail = { rail: "Robinhood Chain", asset: "USDG", explorer: null, recent: [] };
  const baseRail = { rail: "Base", asset: "USDC", explorer: null, recent: [] };
  const page = revenuePage("https://example.test", { ...snap, rails: [rhRail, baseRail], robinhoodByAsset: split, allTime: {}, card: null, mpp: null, decide: null, agents: null, range: null });
  const rows = page.match(/<tr data-asset="[^"]+">[\s\S]*?<\/tr>/g) || [];
  // A cell's text: its inner markup removed until none is left (one pass can
  // leave a tag behind), then trimmed.
  const cellText = (c) => { let t = c, prev; do { prev = t; t = t.replace(/<[^>]*>/g, ""); } while (t !== prev); return t.trim(); };
  ok(rows.length === 1 && /data-asset="CASHCAT"/.test(rows[0]) && !/data-asset="USDG"/.test(page), `/revenue: one CASHCAT line and no USDG line (${rows.length})`);
  const rhAt = page.indexOf("<strong>Robinhood Chain</strong>"), baseAt = page.indexOf("<strong>Base</strong>"), firstSub = page.indexOf('<tr data-asset="CASHCAT"');
  ok(rhAt > 0 && firstSub > rhAt && (baseAt < rhAt || firstSub < baseAt), "...directly under the Robinhood Chain row");
  const cells = ((rows[0] || "").match(/<td[^>]*>[\s\S]*?<\/td>/g) || []).map(cellText);
  ok(cells.length === 7 && /^└ CASHCAT$/.test(cells[0].replace("&#9492;", "└")) && cells[2] === "1" && cells[3] === "$0.050" && cells[1] === "·" && cells[4] === "·" && cells[5] === "·" && cells[6] === "·", `...as a data row: a marked label, its sales and dollars, and a dot in the other cells (${JSON.stringify(cells)})`);
  ok(rows.length === 1 && !/color:var\(--muted\)|font-size|font-weight|sale records/.test(rows[0]), "...in the table's own ink, size and weight, with no note in its cells");
  ok(!page.includes("1234.5") && !/tokenAmount|byAsset|By payment source/.test(page), "...and no token amount and no other split");
  ok(/Robinhood Chain's row reads USDG from the chain; the CASHCAT line under it counts outside sales paid in CASHCAT, from our sale records in dollars at the time of sale, and is not part of that row\./.test(page), "the table's note says where each figure comes from and that the line is not part of the row");
  // The live shape (2.27.5): the operator split carries a USDG line too. The page shows only what the public split hands it.
  const full = { allTime: { sources: [{ source: "x402", byChain: [{ chain: "robinhood", byAsset: [{ asset: "USDG", sales: 13369, usd: 223.8 }, { asset: "CASHCAT", sales: 0, usd: 0, tokenAmount: "0", usdBasis: "at sale" }] }] }] } };
  const zero = revenuePage("https://example.test", { ...snap, rails: [rhRail], robinhoodByAsset: publicChainAssetSplit(full, "robinhood"), allTime: {}, card: null, mpp: null, decide: null, agents: null, range: null });
  const zeroRows = zero.match(/<tr data-asset="[^"]+">[\s\S]*?<\/tr>/g) || [];
  ok(zeroRows.length === 1 && /data-asset="CASHCAT"/.test(zeroRows[0]) && !zero.includes("13,369") && !zero.includes("223.8"), "with the live 2.27.5 shape, only the CASHCAT line shows: no USDG line that disagrees with the chain row");
  const none = revenuePage("https://example.test", { ...snap, rails: [rhRail], robinhoodByAsset: publicChainAssetSplit({ allTime: { sources: [{ source: "x402", byChain: [{ chain: "robinhood", asset: "USDG", sales: 1, usd: 0.02 }] }] } }, "robinhood"), allTime: {}, card: null, mpp: null, decide: null, agents: null, range: null });
  ok(!/data-asset=/.test(none) && !/the CASHCAT line under it/.test(none), "CASHCAT not shown: no line and no note");
  const src = serverSource();
  const build = src.slice(src.indexOf("async function buildRevenuePageLedger"), src.indexOf("async function buildRevenuePageLedger") + 2000);
  ok(/publicChainAssetSplit\(await revenueBySourceMemo\(\), "robinhood"\)/.test(build) && /robinhoodByAsset/.test(build.slice(build.indexOf("return {"))), "the /revenue ledger reads the split from the operator breakdown's memo and hands it to the page");
  ok(/revenuePage\(BASE_URL, \{ \.\.\.snap, \.\.\.ledger/.test(src), "the page renders with that ledger spread in");
  ok(!/"robinhoodByAsset"/.test(JSON.stringify(publicRevenueBody(snap, { sales: sum }))), "/api/revenue (its own ledger) carries no split");
}
{
  const { transparencyPage } = await import("../src/transparency.js");
  ok(!/By payment source|by payment source/.test(transparencyPage("https://example.test")), "/transparency describes no by-source breakdown");
}

// --- the operator HTML view: a split chain expands with details/summary, no script ---
{
  const { operatorRevenueSourcesPage } = await import("../src/operator-revenue-sources.js");
  const page = operatorRevenueSourcesPage("https://example.test", bs);
  const details = page.match(/<details class="rs-chain">[\s\S]*?<\/details>/g) || [];
  ok(details.length === 2 && details.every((d) => /Robinhood Chain/.test(d) && /USDG/.test(d) && /1234\.5 CASHCAT/.test(d)) && !details.some((d) => /Base/.test(d)), `the Robinhood Chain row is a details element holding the USDG and CASHCAT sub-rows, once per window; Base is a plain row (${details.length})`);
  ok(/<summary class="rs-row">/.test(page) && !(page.match(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi) || []).some((sc) => /rs-chain|details|summary/.test(sc)) && /noindex, nofollow/.test(page), "it expands with no script and is never indexed");
}

// --- the pure pieces ---
ok(NON_DOLLAR_ASSET_META[CASHCAT.address.toLowerCase()]?.decimals === CASHCAT.decimals && NON_DOLLAR_ASSET_META[CASHCAT.address.toLowerCase()].symbol === CASHCAT.symbol, "the CASHCAT meta the breakdown reads is the quoted token's own");
ok(chainKeyOfNetwork("eip155:8453") === "base" && chainKeyOfNetwork("robinhood (USDG)") === "robinhood" && chainKeyOfNetwork("eip155:42161") === "arbitrum" && chainKeyOfNetwork("") === "unknown", "a recorded network reads as its chain key in either spelling");
ok(tokenUnitsToDecimal("1000000000000000000", 18) === "1" && tokenUnitsToDecimal("5", 18) === "0.000000000000000005" && tokenUnitsToDecimal("bad", 18) === "0", "token base units read as whole tokens exactly");
ok(saleSourceOf({ rail: "pow" }) === null && saleSourceOf({ rail: "trial" }) === null && saleSourceOf({ rail: "card-prepaid" }).part === "packs" && saleSourceOf({ rail: "usdc", wire: "mpp", network: "base" }).source === "mpp" && saleSourceOf({ rail: "marketplace" }).source === "marketplace", "free rows read no source; a pack is its own part; an MPP payment on a chain is MPP");
const solo = buildSourceBreakdown([{ rail: "card-prepaid", n: 3, nano: 60e9 }]);
ok(solo.sales === 0 && solo.usd === 0 && solo.sources.find((s) => s.source === "credits").packsSold.sales === 3, "packs alone add nothing to the total");

// --- CASHCAT has a sub-row only while it is accepted or has sales ---
{
  const { _forgetNonDollarSalesForTest } = await import("../src/revenue-sources.js");
  const CC = CASHCAT.address.toLowerCase();
  _forgetNonDollarSalesForTest();
  const usdOnly = [{ rail: "usdc", network: "eip155:8453", n: 2, nano: 1e8 }, { rail: "usdc", network: "eip155:4663", wire: "x402", n: 1, nano: 2e7 }];
  const rhOf = (b) => b.sources.find((s) => s.source === "x402").byChain.find((c) => c.chain === "robinhood");
  const off = buildSourceBreakdown(usdOnly, [], { nonDollarAccept: { [CC]: false } });
  ok(!/CASHCAT/.test(JSON.stringify(off)) && rhOf(off).asset === "USDG" && !("byAsset" in rhOf(off)), "accept off and no CASHCAT sale: Robinhood Chain is a single USDG row, no sub-rows");
  const on = buildSourceBreakdown(usdOnly, [], { nonDollarAccept: { [CC]: true } });
  ok(JSON.stringify(rhOf(on).byAsset) === JSON.stringify([{ asset: "USDG", sales: 1, usd: 0.02 }, { asset: "CASHCAT", sales: 0, usd: 0, tokenAmount: "0", usdBasis: "at sale" }]), `accept on: the CASHCAT sub-row shows, at zero, beside USDG (${JSON.stringify(rhOf(on))})`);
  const onNoChain = buildSourceBreakdown([usdOnly[0]], [], { nonDollarAccept: { [CC]: true } });
  ok(rhOf(onNoChain)?.asset === "CASHCAT" && rhOf(onNoChain).sales === 0 && !("byAsset" in rhOf(onNoChain)), "accept on with no Robinhood sale: the chain row shows CASHCAT at zero, one asset, no sub-rows");
  const sold = buildSourceBreakdown([...usdOnly, { rail: "usdc", network: "robinhood (USDG)", wire: "x402", asset: CASHCAT.address, n: 1, nano: 5e7 }], [{ asset: CASHCAT.address, units: "2" + "0".repeat(CASHCAT.decimals) }], { nonDollarAccept: { [CC]: false } });
  const s = rhOf(sold);
  ok(s.sales === 2 && near(s.usd, 0.07) && s.byAsset[1].asset === "CASHCAT" && s.byAsset[1].sales === 1 && s.byAsset[1].tokenAmount === "2" && near(sold.usd, 0.17), `accept off with a CASHCAT sale on the books: the sub-row shows it, counted once in the total (${JSON.stringify(s)})`);
  _forgetNonDollarSalesForTest();
}

// --- AWS Marketplace has a row only while its gate is offered or it has sales ---
{
  const { _forgetAwsSalesForTest } = await import("../src/revenue-sources.js");
  const { awsMarketplaceOffered } = await import("../src/aws-marketplace-gate.js");
  _forgetAwsSalesForTest();
  const usdOnly = [{ rail: "usdc", network: "eip155:8453", n: 2, nano: 1e8 }];
  const off = buildSourceBreakdown(usdOnly, [], { awsOffered: false });
  ok(awsMarketplaceOffered() === false && !off.sources.some((s) => s.source === "aws") && !/AWS/.test(JSON.stringify(buildSourceBreakdown(usdOnly))), "gate off and no AWS sale: no AWS Marketplace row (the default reads the gate)");
  const on = buildSourceBreakdown(usdOnly, [], { awsOffered: true });
  ok(on.sources.some((s) => s.source === "aws" && s.sales === 0), "gate offered: the AWS row shows, at zero");
  const sold = buildSourceBreakdown([...usdOnly, { rail: "aws", n: 1, nano: 5e7 }], [], { awsOffered: false });
  ok(sold.sources.find((s) => s.source === "aws")?.sales === 1, "gate off with an AWS sale on the books: the row shows it");
  _forgetAwsSalesForTest();
}

// --- our own AWS buys: booked internal, or marked internal after the fact ---
{
  const { markAwsSalesInternal, AWS_OWN_SALE_MAX_WINDOW_MS } = ledger;
  const before = salesBySource({ days: 30 }).allTime;
  const extBefore = salesSummary({ days: 30 }).totals.external.revenueUsd;
  recordSale({ slug: "echo", priceUsd: 0.003, quoteUsd: 0.003, rail: "aws", network: "aws:base", payer: null, tx: "awspay-own-listed", wire: "aws", synthetic: true });
  const afterOwn = salesBySource({ days: 30 }).allTime;
  ok(afterOwn.sales === before.sales && near(afterOwn.usd, before.usd) && near(salesSummary({ days: 30 }).totals.external.revenueUsd, extBefore), "a sale from a listed own AWS buyer (booked internal) adds nothing to any public total");
  const dry = await markAwsSalesInternal({ paymentId: AWS_PAYMENT_ID });
  ok(dry.apply === false && dry.changed === 0 && dry.matched.length === 1 && dry.matched[0].slug === "echo" && dry.matched[0].paymentIdTail === AWS_PAYMENT_ID.slice(-6) && salesBySource({ days: 30 }).allTime.sales === before.sales, `a dry run lists the outside AWS row by its payment id and changes nothing (${JSON.stringify(dry)})`);
  const done = await markAwsSalesInternal({ paymentId: AWS_PAYMENT_ID, apply: true });
  const afterMark = salesBySource({ days: 30 }).allTime;
  ok(done.changed === 1 && afterMark.sales === before.sales - 1 && near(afterMark.usd, before.usd - 0.003) && afterMark.sources.find((x) => x.source === "aws").sales === 0 && near(salesSummary({ days: 30 }).totals.external.revenueUsd, +(extBefore - 0.003).toFixed(4)), `applied: the row is internal and leaves every public total (${afterMark.sales}, $${afterMark.usd})`);
  ok((await markAwsSalesInternal({ paymentId: AWS_PAYMENT_ID, apply: true })).changed === 0, "marking it again changes nothing");
  recordSale({ slug: "echo", priceUsd: 0.001, quoteUsd: 0.001, rail: "aws", network: "aws:base", payer: null, tx: "awspay-window-1", wire: "aws" });
  const now = Date.now();
  const win = await markAwsSalesInternal({ fromMs: now - 3600_000, toMs: now + 3600_000 });
  ok(win.matched.length === 1 && win.matched[0].paymentIdTail === "ndow-1", `a window names only the outside aws rows in it (${JSON.stringify(win.matched)})`);
  const x402Before = salesBySource({ days: 30 }).allTime.sources.find((x) => x.source === "x402");
  const wdone = await markAwsSalesInternal({ fromMs: now - 3600_000, toMs: now + 3600_000, apply: true });
  const x402After = salesBySource({ days: 30 }).allTime.sources.find((x) => x.source === "x402");
  ok(wdone.changed === 1 && x402After.sales === x402Before.sales && near(x402After.usd, x402Before.usd), "applied over a window: only the aws row changed, no other rail's row in the window");
  let refusedWide = null, refusedNone = null, refusedBad = null;
  try { await markAwsSalesInternal({ fromMs: now - AWS_OWN_SALE_MAX_WINDOW_MS - 1, toMs: now, apply: true }); } catch (e) { refusedWide = e.statusCode; }
  try { await markAwsSalesInternal({ apply: true }); } catch (e) { refusedNone = e.statusCode; }
  try { await markAwsSalesInternal({ paymentId: "has space", apply: true }); } catch (e) { refusedBad = e.statusCode; }
  ok(refusedWide === 400 && refusedNone === 400 && refusedBad === 400, "a window over a day, no selector, or an unusable payment id is refused with a 400");
  // apply only when it is the JSON true: the string "true" stays a dry run.
  const { awsMarkRequestOf, AWS_OWN_SALE_MAX_ROWS } = ledger;
  ok(awsMarkRequestOf({ paymentId: "p", apply: true }).apply === true && awsMarkRequestOf({ paymentId: "p", apply: "true" }).apply === false && awsMarkRequestOf({ paymentId: "p", apply: 1 }).apply === false && awsMarkRequestOf({ paymentId: "p" }).apply === false && awsMarkRequestOf(null).apply === false, "the request body applies only on the JSON true; \"true\", 1 or nothing is a dry run");
  const w = awsMarkRequestOf({ from: new Date(now - 60_000).toISOString(), to: String(now + 60_000) });
  ok(w.fromMs === now - 60_000 && w.toMs === now + 60_000 && w.paymentId === null, "from and to read as ISO times or ms");
  recordSale({ slug: "echo", priceUsd: 0.001, quoteUsd: 0.001, rail: "aws", network: "aws:base", payer: null, tx: "awspay-string-true", wire: "aws" });
  const str = await markAwsSalesInternal({ paymentId: "awspay-string-true", apply: "true" });
  ok(str.apply === false && str.changed === 0 && (await markAwsSalesInternal({ paymentId: "awspay-string-true" })).matched.length === 1, "markAwsSalesInternal with apply \"true\" changes nothing");
  await markAwsSalesInternal({ paymentId: "awspay-string-true", apply: true });
  // At most AWS_OWN_SALE_MAX_ROWS rows per call, and the answer says more match.
  for (let i = 0; i <= AWS_OWN_SALE_MAX_ROWS; i++) recordSale({ slug: "echo", priceUsd: 0.001, quoteUsd: 0.001, rail: "aws", network: "aws:base", payer: null, tx: `awspay-cap-${i}`, wire: "aws" });
  const t2 = Date.now();
  const capDry = await markAwsSalesInternal({ fromMs: t2 - 3600_000, toMs: t2 + 3600_000 });
  ok(AWS_OWN_SALE_MAX_ROWS === 50 && capDry.matched.length === 50 && capDry.more === true && capDry.limit === 50, `one call lists at most 50 rows and says more match (${capDry.matched.length}, more ${capDry.more})`);
  const capApply = await markAwsSalesInternal({ fromMs: t2 - 3600_000, toMs: t2 + 3600_000, apply: true });
  {
    const { readFileSync } = await import("node:fs");
    const srv = serverSource();
    const route = srv.slice(srv.indexOf('app.post("/__operator/aws/mark-own-sales"'), srv.indexOf('app.post("/__operator/aws/mark-own-sales"') + 700);
    ok(/markAwsSalesInternal\(awsMarkRequestOf\(req\.body\)\)/.test(route) && !/apply:/.test(route), "the operator route reads its body only through awsMarkRequestOf");
  }
  const capRest = await markAwsSalesInternal({ fromMs: t2 - 3600_000, toMs: t2 + 3600_000, apply: true });
  ok(capApply.changed === 50 && capApply.more === true && capRest.changed === 1 && capRest.more === false, `applied: 50 marked with more to come, then the last one (${capApply.changed}, ${capRest.changed}, more ${capRest.more})`);
}

// --- seller ads: one line of their own, card and USDC, in the total once ---
{
  const { sellerAdReturns, withSellerAdReturns, sellerAdLine } = await import("../src/seller-ad-income.js");
  const { operatorRevenueSourcesPage } = await import("../src/operator-revenue-sources.js");
  const { publicChainAssetSplit } = await import("../src/revenue-sources.js");
  const before = salesBySource({ days: 30 }).allTime, L = (b, k) => b.sources.find((s) => s.source === k);
  ok(!L(before, "seller-ads"), "ads off and none sold: no line names them");
  // Both methods are booked as the server books them (src/server.js, the ads' recordSale): slug seller-ad on rail card.
  ok(/recordSale: \(\{ priceUsd, tx, billing, email \}\) => recordSale\(\{ slug: SELLER_AD_SLUG, priceUsd, rail: "card", network: "stripe"/.test(serverSource()), "the server books an ad on rail card, whichever way it was paid");
  for (const tx of ["pi_ad1", "pi_ad2", "pi_ad3"]) recordSale({ slug: "seller-ad", priceUsd: 10, rail: "card", network: "stripe", payer: null, tx, wire: "stripe-checkout" });
  const sold = salesBySource({ days: 30 }), a = L(sold.allTime, "seller-ads");
  ok(a.sales === 3 && near(a.usd, 30) && JSON.stringify(L(sold.allTime, "card")) === JSON.stringify(L(before, "card")), `three ads are on their own line, and the card line is as before (${JSON.stringify(a)})`);
  ok(sold.allTime.sales === before.sales + 3 && near(sold.allTime.usd, before.usd + 30) && near(sold.allTime.sources.reduce((n, s) => n + s.usd, 0), sold.allTime.usd) && near(salesSummary({ days: 30 }).totals.external.revenueUsd, sold.allTime.usd), "each is in the total once, and the total is still the public one");
  const now = Date.now(), at = (d) => new Date(now - d * 86_400_000).toISOString(), ad = (id, more) => ({ id, email: `${id}@seller.test`, sessions: {}, refunds: [], ...more });
  const ads = Object.fromEntries([
    ad("a1", { status: "ended", pi: "pi_ad1", paidAt: at(60), paidCents: 1000, refunds: [{ key: "r1", pi: "pi_ad1", cents: 400, state: "done", refundId: "re_1", doneAt: at(50) }] }),
    // Paid in USDC; one refund went back, one failed, one is not finished.
    ad("a2", { status: "refused", paidWith: "usdc", pi: "pi_ad2", paidAt: at(9), paidCents: 1000, refunds: [{ key: "r1", pi: "pi_ad2", cents: 300, state: "done", refundId: "re_2", doneAt: at(3) }, { key: "r2", pi: "pi_ad2", cents: 200, state: "approval", at: at(3) }], books: { pi_ad2: { due: 500, disputes: {}, refunds: [{ id: "re_2", cents: 300, key: "r1", ok: true }, { id: "re_2b", cents: 200, key: "r2", gone: true }] } } }),
    // A lost dispute: the bank took it, we sent nothing. Its second payment was never kept, so its refund is on no side.
    ad("a3", { status: "active", pi: "pi_ad3", paidAt: at(5), paidCents: 1000, refunds: [{ key: "s2", pi: "pi_more", cents: 1000, state: "done", refundId: "re_3", doneAt: at(1) }], books: { pi_ad3: { due: 1000, disputes: { dp_1: { state: "known", took: 100 } }, refunds: [] }, pi_more: { due: 1000, disputes: {}, refunds: [{ id: "re_3", cents: 1000, key: "s2", ok: true }] } } }),
    ad("a4", { status: "waiting", free: { invite: "inv_1", at: at(2) } }), ad("a5", { status: "ended", free: { invite: "inv_2", at: at(45) } }),
    ad("own", { status: "ended", pi: "pi_own", paidAt: at(5), paidCents: 1000, refunds: [{ key: "r1", pi: "pi_own", cents: 1000, state: "done", refundId: "re_9", doneAt: at(4) }] }),
  ].map((x) => [x.id, x]));
  const held = JSON.stringify(ads), r = sellerAdReturns(ads, { since: now - 30 * 86_400_000, own: (e) => e === "own@seller.test" });
  ok(JSON.stringify(r) === JSON.stringify({ allTime: { refunds: 2, refundsCents: 700, bankCents: 100, freeAds: 2 }, recent: { refunds: 1, refundsCents: 300, bankCents: 100, freeAds: 1 }, now: { paid: 4, waiting: 1, running: 1, refundsOwedUsd: 2 } }) && JSON.stringify(ads) === held, `refunds that went back, each window by its day; not a failed one, one never kept, or our own (${JSON.stringify(r)})`);
  const full = withSellerAdReturns(sold, r), all2 = sellerAdLine(full.allTime), rec = sellerAdLine(full.recent);
  ok(all2.orders === 3 && all2.grossUsd === 30 && all2.refundsSent.count === 2 && all2.refundsSent.usd === 7 && all2.takenByBanksUsd === 1 && all2.netUsd === 22 && rec.netUsd === 26 && JSON.stringify(all2.freeAds) === '{"count":2,"usd":0}', `orders, gross, refunds sent, net and free ads (${JSON.stringify(all2)})`);
  ok(full.allTime.sales === sold.allTime.sales && full.allTime.usd === sold.allTime.usd && !("netUsd" in a), "beside the line only: no total moves, and the kept breakdown is not changed");
  const page = operatorRevenueSourcesPage("https://example.test", full);
  ok(/Seller ads<\/span><span class="rs-num">3<\/span><span class="rs-num">\$30\.0000/.test(page) && /Refunds sent<\/span><span class="rs-num">2<\/span><span class="rs-num">-\$7\.0000/.test(page) && /Net<\/span><span class="rs-num"><\/span><span class="rs-num">\$22\.0000/.test(page) && /Free ads<\/span><span class="rs-num">2<\/span><span class="rs-num">\$0\.0000<\/span><span class="rs-extra">a count, not sales/.test(page), "the page shows the same lines");
  const blind = sellerAdLine(withSellerAdReturns(sold, null).allTime);
  ok(blind.grossUsd === 30 && blind.netUsd === null && blind.refundsSent === null && /could not be read/.test(operatorRevenueSourcesPage("https://example.test", withSellerAdReturns(sold, null))), "the ads' records unread: gross only, and no net is claimed");
  ok(!/seller-ads|netUsd/.test(JSON.stringify([publicChainAssetSplit(full), publicRevenueBody({ rails: [] }, { sales: salesSummary({ days: 30 }), bySource: full })])), "no public answer carries the line");
}

rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

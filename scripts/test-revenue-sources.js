#!/usr/bin/env node
// Offline: revenue by payment source (src/revenue-sources.js, read by
// src/sales-ledger.js salesBySource), the breakdown /revenue and /api/revenue
// show. A seeded ledger holds one sale per source; the breakdown's lines and
// total are exact, an AWS Marketplace sale is counted in every public total
// and is its own line, no public reader returns its payment id, and a
// prepaid-credits pack is shown but counted once, when it is spent.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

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
const { revenuePage, revenueApiHandlers, sourcesSection } = await import("../src/revenue-live.js");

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
ok(JSON.stringify(all.sources.map((s) => s.source)) === JSON.stringify(SALE_SOURCES.map((s) => s.key)) && JSON.stringify(SALE_SOURCES.map((s) => s.key)) === JSON.stringify(["x402", "cashcat", "mpp", "card", "credits", "aws", "marketplace"]), "one line per source, in display order");
const x = line("x402");
ok(x.sales === 2 && near(x.usd, 0.03) && JSON.stringify(x.byChain.map((c) => [c.chain, c.name, c.asset, c.sales, c.usd])) === JSON.stringify([["robinhood", "Robinhood Chain", "USDG", 1, 0.02], ["base", "Base", "USDC", 1, 0.01]]), `x402: two sales, $0.03, split by chain (${JSON.stringify(x.byChain)})`);
const cc = line("cashcat");
ok(cc.sales === 1 && near(cc.usd, 0.05) && cc.token === "CASHCAT" && cc.tokenAmount === "1234.5" && cc.usdBasis === "at sale", `CASHCAT: one sale, 1234.5 CASHCAT, $0.05 at sale (${JSON.stringify(cc)})`);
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
ok(later.recent.sales === 0 && later.recent.usd === 0 && later.recent.sources.every((s) => s.sales === 0) && line("cashcat", later.recent).tokenAmount === "0" && later.allTime.sales === 9, "forty days on, the recent window is empty and all-time is unchanged");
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

// --- the JSON and the page ---
const app = express();
const snap = { spec: "agent402-revenue/1", asOf: new Date().toISOString(), rails: [] };
const api = revenueApiHandlers({ snapshot: async () => snap, ledger: async () => ({ sales: sum, bySource: bs }), authed: () => false });
app.get("/api/revenue", api.publicHandler);
const srv = app.listen(0, "127.0.0.1");
await new Promise((r) => srv.once("listening", r));
try {
  const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/revenue`);
  const text = await res.text();
  const body = JSON.parse(text);
  ok(res.status === 200 && near(body.bySource?.allTime?.usd, all.usd) && body.bySource.allTime.sources.find((s) => s.source === "aws")?.sales === 1 && body.bySource.recent?.days === 30, "/api/revenue carries bySource.allTime and bySource.recent, the AWS line in them");
  ok(!text.includes(AWS_PAYMENT_ID) && !text.includes(REF_TX), "/api/revenue never carries the AWS payment id or a marketplace transaction");
} finally { srv.close(); }
const html = revenuePage("https://example.test", { ...snap, bySource: bs, allTime: {}, card: null, mpp: null, decide: null, agents: null, range: null });
const sec = sourcesSection(bs);
ok(html.includes(sec) && /By payment source/.test(sec), "the page renders the by-source section");
ok(html.indexOf("By payment source") < html.indexOf('id="rvz"') || !html.includes('id="rvz"'), "the short answer sits above the chart");
for (const s of SALE_SOURCES) ok(sec.includes(`<strong>${s.label}</strong>`), `the page has a row for ${s.label}`);
ok(sec.includes(">1234.5 CASHCAT<") && sec.includes("CASHCAT revenue is in dollars at the time of each sale."), "the CASHCAT row shows its token amount and that the dollars are at sale");
ok(sec.includes(">packs sold: 1<") && sec.includes(">worth $20.00<") && sec.includes("count once, when they are spent"), "the credits row shows the pack sold apart from the spent figure");
ok(/<strong>Total<\/strong><\/td><td class="num">9<\/td><td class="num">\$6\.35<\/td>/.test(sec), "the total row: nine sales, $6.35");
ok(/<details class="rv-src-split"><summary>x402 by chain, MPP by network<\/summary>/.test(sec) && sec.includes("<strong>Robinhood Chain</strong>") && sec.includes("<strong>Tempo</strong>"), "the chain and network split is collapsed under it");
ok(!sec.includes(AWS_PAYMENT_ID) && !/referral/i.test(sec) && !/—/.test(sec), "the section names no payment id, no private rail, and uses no em dash");
ok(sourcesSection(null) === "" && sourcesSection({}) === "", "no breakdown, no section");

// --- the pure pieces ---
ok(NON_DOLLAR_ASSET_META[CASHCAT.address.toLowerCase()]?.decimals === CASHCAT.decimals && NON_DOLLAR_ASSET_META[CASHCAT.address.toLowerCase()].symbol === CASHCAT.symbol, "the CASHCAT meta the breakdown reads is the quoted token's own");
ok(chainKeyOfNetwork("eip155:8453") === "base" && chainKeyOfNetwork("robinhood (USDG)") === "robinhood" && chainKeyOfNetwork("eip155:42161") === "arbitrum" && chainKeyOfNetwork("") === "unknown", "a recorded network reads as its chain key in either spelling");
ok(tokenUnitsToDecimal("1000000000000000000", 18) === "1" && tokenUnitsToDecimal("5", 18) === "0.000000000000000005" && tokenUnitsToDecimal("bad", 18) === "0", "token base units read as whole tokens exactly");
ok(saleSourceOf({ rail: "pow" }) === null && saleSourceOf({ rail: "trial" }) === null && saleSourceOf({ rail: "card-prepaid" }).part === "packs" && saleSourceOf({ rail: "usdc", wire: "mpp", network: "base" }).source === "mpp" && saleSourceOf({ rail: "marketplace" }).source === "marketplace", "free rows read no source; a pack is its own part; an MPP payment on a chain is MPP");
const solo = buildSourceBreakdown([{ rail: "card-prepaid", n: 3, nano: 60e9 }]);
ok(solo.sales === 0 && solo.usd === 0 && solo.sources.find((s) => s.source === "credits").packsSold.sales === 3, "packs alone add nothing to the total");

// --- CASHCAT is named only while it is accepted or has sales ---
{
  const { _forgetCashcatSalesForTest, bySourceExplainer } = await import("../src/revenue-sources.js");
  const { transparencyPage } = await import("../src/transparency.js");
  _forgetCashcatSalesForTest();
  const usdOnly = [{ rail: "usdc", network: "eip155:8453", n: 2, nano: 1e8 }];
  const off = buildSourceBreakdown(usdOnly, [], { cashcatAccept: false });
  const offSec = sourcesSection({ allTime: off, recent: { days: 30, ...off } });
  ok(!off.sources.some((s) => s.source === "cashcat") && !/CASHCAT/.test(offSec), "accept off and no CASHCAT sale: no CASHCAT row and no CASHCAT note");
  ok(!/CASHCAT/.test(bySourceExplainer()) && !/CASHCAT/.test(transparencyPage("https://example.test")) && /x402 stablecoins by chain, MPP,/.test(bySourceExplainer()), "and /transparency's explainer names no CASHCAT");
  const on = buildSourceBreakdown(usdOnly, [], { cashcatAccept: true });
  ok(on.sources.some((s) => s.source === "cashcat" && s.sales === 0) && /CASHCAT revenue is in dollars/.test(sourcesSection({ allTime: on, recent: { days: 30, ...on } })) && /CASHCAT/.test(bySourceExplainer({ cashcat: true })), "accept on: the CASHCAT row and note show, at zero");
  const sold = buildSourceBreakdown([...usdOnly, { rail: "usdc", network: "robinhood (USDG)", wire: "x402", asset: CASHCAT.address, n: 1, nano: 5e7 }], [], { cashcatAccept: false });
  ok(sold.sources.find((s) => s.source === "cashcat")?.sales === 1 && /CASHCAT/.test(bySourceExplainer()) && /CASHCAT/.test(transparencyPage("https://example.test")), "accept off with a CASHCAT sale on the books: the row and the explainer show it");
  _forgetCashcatSalesForTest();
}

// --- AWS Marketplace is named only while its gate is offered or it has sales ---
{
  const { _forgetAwsSalesForTest, bySourceExplainer } = await import("../src/revenue-sources.js");
  const { transparencyPage } = await import("../src/transparency.js");
  const { awsMarketplaceOffered } = await import("../src/aws-marketplace-gate.js");
  _forgetAwsSalesForTest();
  const usdOnly = [{ rail: "usdc", network: "eip155:8453", n: 2, nano: 1e8 }];
  const off = buildSourceBreakdown(usdOnly, [], { awsOffered: false });
  const offSec = sourcesSection({ allTime: off, recent: { days: 30, ...off } });
  ok(awsMarketplaceOffered() === false && !off.sources.some((s) => s.source === "aws") && !/AWS/.test(offSec) && !/AWS/.test(JSON.stringify(buildSourceBreakdown(usdOnly))), "gate off and no AWS sale: no AWS Marketplace row (the default reads the gate)");
  ok(!/AWS/.test(bySourceExplainer()) && !/AWS/.test(transparencyPage("https://example.test")) && /prepaid credits and marketplace listings\. Prepaid credits/.test(bySourceExplainer()), `and /transparency's explainer names no AWS (${bySourceExplainer().slice(100, 260)})`);
  const on = buildSourceBreakdown(usdOnly, [], { awsOffered: true });
  ok(on.sources.some((s) => s.source === "aws" && s.sales === 0) && /AWS Marketplace/.test(sourcesSection({ allTime: on, recent: { days: 30, ...on } })) && /AWS Marketplace and other marketplace listings\..*no buyer detail and no payment id\./.test(bySourceExplainer({ aws: true })), "gate offered: the AWS row and the explainer's clauses show, at zero");
  const sold = buildSourceBreakdown([...usdOnly, { rail: "aws", n: 1, nano: 5e7 }], [], { awsOffered: false });
  ok(sold.sources.find((s) => s.source === "aws")?.sales === 1 && /AWS Marketplace/.test(bySourceExplainer()) && /AWS Marketplace/.test(transparencyPage("https://example.test")), "gate off with an AWS sale on the books: the row and the explainer show it");
  _forgetAwsSalesForTest();
}

// --- /transparency#revenue-figures describes the breakdown in the same words ---
{
  const { transparencyPage } = await import("../src/transparency.js");
  const { BY_SOURCE_EXPLAINER, bySourceExplainer } = await import("../src/revenue-sources.js");
  const tp = transparencyPage("https://example.test");
  const section = tp.slice(tp.indexOf('id="revenue-figures"'));
  ok(typeof BY_SOURCE_EXPLAINER === "string" && section.includes(bySourceExplainer()), "the transparency page's revenue-figures section carries the by-source sentence");
  ok(/counted once, when they are spent/.test(BY_SOURCE_EXPLAINER || "") && /dollars at the time of (each|the) sale/.test(BY_SOURCE_EXPLAINER || "") && /AWS Marketplace/.test(BY_SOURCE_EXPLAINER || "") && /no buyer detail/.test(BY_SOURCE_EXPLAINER || "") && !/—/.test(BY_SOURCE_EXPLAINER || ""), "the sentence says credits count once when spent, CASHCAT dollars are at sale, and AWS Marketplace sales carry no buyer detail");
}

rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

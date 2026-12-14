#!/usr/bin/env node
// AWS Marketplace sales on the /revenue headline, offline.
//
// An AWS Marketplace sale is paid on the buyer's AWS bill and booked on the
// private rail "aws" with no payer and the payment id as its tx. No chain the
// revenue ledger scans carries it, so the headline pair (external payments
// and revenue, all time) adds it from the sales ledger, once, outside sales
// only, and the /revenue page names the share ("plus $Y through AWS
// Marketplace") only once Y is above zero. This suite books outside and own
// AWS sales beside a fixed on-chain and Tempo control and checks the count and
// dollars move by exactly the outside AWS sales, that a second read adds
// nothing, that throughput (settlements through our rails) is unchanged, that
// a referral row in the sales ledger adds nothing (the chain scan counts its
// settlement), and that no payment id reaches a public body.
//
//   node scripts/test-revenue-aws.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";

const dir = mkdtempSync(join(tmpdir(), "a402-rev-aws-"));
process.env.REVENUE_LEDGER_DB = join(dir, "ledger.db");
process.env.SALES_LEDGER_DB = join(dir, "sales.db");

const { recordTransfer, ledgerSummary } = await import("../src/revenue-ledger.js");
const { revenuePage, railThroughput, publicRevenueBody, operatorRevenueBody } = await import("../src/revenue-live.js");
const { recordSale, awsMarketplaceSales, mppSales } = await import("../src/sales-ledger.js");

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9;

const W = "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0";
const wallets = { walletAddress: W };
const BUYER = "0x1111111111111111111111111111111111111111";

// The control: one on-chain outside payment and one outside Tempo MPP sale.
recordTransfer({ chain: "base", wallet: W, txid: "0xaaa:0", tx_hash: "0xaaa", block: 100, when_ts: Math.floor(Date.now() / 1000), payer: BUYER, usd: 0.01, asset: "USDC", external: true });
recordSale({ slug: "hash", priceUsd: 0.01, rail: "usdc", network: "tempo", payer: BUYER, tx: "0x" + "f".repeat(64), wire: "mpp-tempo" });

const pageSnap = (allTime) => ({
  asOf: new Date().toISOString(),
  rails: [{ rail: "Base", asset: "USDC", wallet: W, explorer: `https://basescan.org/address/${W}`, balance: 1, recent: [], lastInbound: null }],
  allTime, mpp: mppSales({ detailed: false }), standing: {},
});
const docOf = (snap) => new JSDOM(revenuePage("https://example.test", snap)).window.document;
const countedText = (doc) => [...doc.querySelectorAll("h2")].find((h) => /How these are counted/.test(h.textContent))?.nextElementSibling?.textContent || "";

console.log("revenue: AWS Marketplace sales");

const before = { summary: ledgerSummary(wallets), mpp: mppSales({ detailed: false }) };
const beforeDoc = docOf(pageSnap(before.summary));

await check("control: with no AWS sale, no AWS figure, clause or sentence", () => {
  assert.equal(before.summary.awsMarketplace, undefined);
  assert.equal(before.summary.allTimeExternalAllCount, undefined, "the combined pair is absent as before");
  assert.equal(before.summary.allTimeExternalWithTempoCount, 2);
  assert.doesNotMatch(beforeDoc.querySelector("#rvExternal").textContent, /AWS/);
  assert.doesNotMatch(countedText(beforeDoc), /AWS/);
});

// Two outside AWS sales, one of our own (booked internal), and a referral
// row (its settlement is a chain transfer the scan reads; the row adds nothing).
recordSale({ slug: "redact", priceUsd: 0.5, quoteUsd: 0.5, rail: "aws", network: "aws:base", payer: null, tx: "awspay-out-1", wire: "aws" });
recordSale({ slug: "sql-guard", priceUsd: 1.25, quoteUsd: 1.25, rail: "aws", network: "aws:base", payer: null, tx: "awspay-out-2", wire: "aws" });
recordSale({ slug: "redact", priceUsd: 7, quoteUsd: 7, rail: "aws", network: "aws:base", payer: null, tx: "awspay-own-1", wire: "aws", synthetic: true });
recordSale({ slug: "whois", priceUsd: 0.0075, quoteUsd: 0.01, rail: "referral", wire: "referral", network: "base", payer: BUYER, tx: "0x" + "9".repeat(64) });

const after = { summary: ledgerSummary(wallets), mpp: mppSales({ detailed: false }) };
const AWS_USD = 1.75;

await check("the sale records read the outside AWS sales apart from ours", () => {
  const a = awsMarketplaceSales();
  assert.deepEqual([a.count, a.externalCount], [3, 2]);
  assert.ok(near(a.externalUsd, AWS_USD) && near(a.usd, 8.75));
});

await check("the headline count and dollars gain exactly the outside AWS sales, once", () => {
  const b = before.summary, a = after.summary;
  assert.equal(a.awsMarketplace.externalCount, 2);
  assert.ok(near(a.awsMarketplace.externalUsd, AWS_USD));
  assert.equal(a.allTimeExternalAllCount, b.allTimeExternalWithTempoCount + 2, "two outside AWS sales; ours and the referral row add nothing");
  assert.ok(near(a.allTimeExternalAllUsd, b.allTimeExternalWithTempoUsd + AWS_USD), `$${a.allTimeExternalAllUsd} vs $${b.allTimeExternalWithTempoUsd} + $${AWS_USD}`);
  assert.equal(a.allTimeExternalCount, b.allTimeExternalCount, "the on-chain figures keep their meaning");
  assert.ok(near(a.allTimeExternalUsd, b.allTimeExternalUsd));
  const again = ledgerSummary(wallets);
  assert.equal(again.allTimeExternalAllCount, a.allTimeExternalAllCount, "a second read adds nothing");
  assert.ok(near(again.allTimeExternalAllUsd, a.allTimeExternalAllUsd));
  assert.equal(railThroughput({ allTime: a, mpp: after.mpp }).total, railThroughput({ allTime: b, mpp: before.mpp }).total, "throughput (settlements through our rails) is unchanged");
});

await check("the /revenue headline names the AWS share and its total agrees", () => {
  const doc = docOf(pageSnap(after.summary));
  const hero = doc.querySelector("#rvExternal").textContent.replace(/\s+/g, " ");
  // The caption names the channel; the AWS dollars are an item of the row under the pair.
  assert.match(hero, /AWS Marketplace/);
  assert.match(doc.querySelector("#rvThroughput").textContent, /\$1\.75 through AWS Marketplace/);
  assert.match(hero, new RegExp(`^ ?${after.summary.allTimeExternalAllCount} external payments · \\$${after.summary.allTimeExternalAllUsd.toFixed(2)} revenue`));
  assert.match(countedText(doc), /AWS Marketplace sales, paid on the buyer's AWS bill, are counted once each from our sale records\./);
});

await check("a sub-dollar AWS share reads in three decimals, never $0.00", () => {
  const doc = docOf(pageSnap({ ...after.summary, awsMarketplace: { ...after.summary.awsMarketplace, externalUsd: 0.003 } }));
  assert.match(doc.querySelector("#rvThroughput").textContent, /\$0\.003 through AWS Marketplace/);
});

await check("/api/revenue carries the AWS dollars, no AWS count and no payment id", () => {
  const pub = publicRevenueBody(pageSnap(after.summary));
  const body = JSON.stringify(pub);
  assert.match(body, /"awsMarketplace":\{"externalUsd":1\.75/);
  assert.equal(pub.allTime.awsMarketplace.externalCount, undefined, "the AWS sale count is operator only");
  assert.equal(pub.allTime.allTimeExternalAllCount, after.summary.allTimeExternalAllCount, "the headline count keeps the AWS sales");
  assert.doesNotMatch(body, /awspay-/);
  const viaLedger = publicRevenueBody({ rails: [] }, { allTime: after.summary });
  assert.equal(viaLedger.allTime.awsMarketplace.externalCount, undefined, "the ledger half is stripped too");
  assert.ok(near(viaLedger.allTime.awsMarketplace.externalUsd, AWS_USD));
  assert.equal(after.summary.awsMarketplace.externalCount, 2, "the summary itself is not mutated");
});

await check("the operator view keeps the AWS sale count", () => {
  const op = operatorRevenueBody({ rails: [] }, { allTime: after.summary });
  assert.equal(op.allTime.awsMarketplace.externalCount, 2);
});

rmSync(dir, { recursive: true, force: true });
console.log(failures ? `FAILED: ${failures}` : "OK");
process.exit(failures ? 1 : 0);

#!/usr/bin/env node
// Lightning sales on the revenue surfaces, offline.
//
// A Lightning sale is booked on the usdc rail with network "lightning", no
// payer and the invoice's payment hash as its tx, on one of three wires:
// x402-lnbtc (the x402 lnbtc accept), l402 and mpp-lightning. No chain the
// revenue ledger scans carries it, so every revenue figure reads it from the
// sales ledger. This suite books one sale of each wire (plus one of our own)
// beside a fixed on-chain, x402 and Tempo control, and checks that each
// Lightning sale is counted exactly once in the all-time figures (/api/revenue,
// the /api/stats settled counts), the 30-day sales summary (/api/sales), the
// daily series and window totals (the /revenue charts), and on the /revenue
// page itself (x402 table, MPP table, L402 section, rendered with jsdom), that
// our own sale stays internal, that only our own payment hash is shown and
// never linked, and that nothing else moved.
//
//   node scripts/test-revenue-lightning.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { oneUtcDay } from "./lib/one-utc-day.js";

// Its counts are read under the UTC day they were made in, by code whose
// clock this test does not pin: the run stays inside one UTC day.
await oneUtcDay(120_000);

const dir = mkdtempSync(join(tmpdir(), "a402-rev-ln-"));
process.env.REVENUE_LEDGER_DB = join(dir, "ledger.db");
process.env.SALES_LEDGER_DB = join(dir, "sales.db");

const { recordTransfer, ledgerSummary, ledgerDaily } = await import("../src/revenue-ledger.js");
const { revenuePage, railThroughput } = await import("../src/revenue-live.js");
const { recordSale, lightningSales, lightningDailyRevenue, salesSummary, mppSales } = await import("../src/sales-ledger.js");
const { withLightningDays, revenueWindowTotals } = await import("../src/revenue-range.js");

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

const W = "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0";
const wallets = { walletAddress: W };
const BUYER = "0x1111111111111111111111111111111111111111";
const today = new Date().toISOString().slice(0, 10);
const win = { from: today, to: today };
const hash = (c) => c.repeat(64);
const HASH_X402 = hash("a"), HASH_L402 = hash("b"), HASH_MPP = hash("c"), HASH_OWN = hash("d");

// The control: one on-chain outside payment, one x402 sale on Base and one
// outside Tempo MPP sale, booked before any Lightning sale.
recordTransfer({ chain: "base", wallet: W, txid: "0xaaa:0", tx_hash: "0xaaa", block: 100, when_ts: Math.floor(Date.now() / 1000), payer: BUYER, usd: 0.01, asset: "USDC", external: true });
recordSale({ slug: "hash", priceUsd: 0.01, rail: "usdc", network: "base", payer: BUYER, tx: "0x" + "e".repeat(64), wire: "x402" });
recordSale({ slug: "hash", priceUsd: 0.01, rail: "usdc", network: "tempo", payer: BUYER, tx: "0x" + "f".repeat(64), wire: "mpp-tempo" });

const dailyOf = () => withLightningDays(ledgerDaily(wallets, null, { withScope: true }), lightningDailyRevenue());
const pageSnap = (allTime, lightning) => ({
  asOf: new Date().toISOString(),
  rails: [{ rail: "Base", asset: "USDC", wallet: W, explorer: `https://basescan.org/address/${W}`, balance: 1, recent: [], lastInbound: null }],
  allTime,
  mpp: mppSales({ detailed: false }),
  standing: {},
  ...(lightning ? { lightning } : {}),
});
const docOf = (snap) => new JSDOM(revenuePage("https://example.test", snap)).window.document;

console.log("revenue: Lightning sales");

const before = {
  summary: ledgerSummary(wallets),
  sales: salesSummary({ days: 30 }),
  daily: dailyOf(),
  mpp: mppSales({ detailed: false }),
};
const beforeDoc = docOf(pageSnap(before.summary, { ...lightningSales(), offered: {} }));

await check("control: with no Lightning sale, no Lightning figure, row, section or series", () => {
  assert.equal(before.summary.lightning, undefined);
  assert.equal(before.summary.allTimeExternalAllCount, undefined, "the combined pair is absent as before");
  assert.equal(railThroughput({ allTime: before.summary, mpp: before.mpp }).lightning, 0);
  assert.equal(before.daily.days.filter((r) => r.chain === "lightning").length, 0);
  assert.equal(before.daily.scope.lightning, undefined);
  assert.equal(beforeDoc.querySelector('[data-rv-live="rails"] tr[data-rail="lightning"]'), null);
  assert.equal(beforeDoc.querySelector('[data-rv-live="l402"]').textContent.trim(), "");
  assert.doesNotMatch(beforeDoc.querySelector("#rvExternal").textContent, /Lightning/);
});

// One sale of each wire from outside, plus one of our own on x402 lnbtc.
const ln = (wire, priceUsd, tx, synthetic = false) => recordSale({ slug: "hash", priceUsd, rail: "usdc", network: "lightning", payer: null, tx, wire, synthetic });
ln("x402-lnbtc", 0.01, HASH_X402);
ln("l402", 0.02, HASH_L402);
ln("mpp-lightning", 0.03, HASH_MPP);
ln("x402-lnbtc", 0.005, HASH_OWN, true);

const after = {
  summary: ledgerSummary(wallets),
  sales: salesSummary({ days: 30 }),
  daily: dailyOf(),
  mpp: mppSales({ detailed: false }),
};
const lightning = { ...lightningSales(), offered: { "x402-lnbtc": true, l402: true, "mpp-lightning": true } };

await check("the sale records read each wire once, ours apart", () => {
  const w = lightning.byWire;
  assert.deepEqual([w["x402-lnbtc"].count, w["x402-lnbtc"].external, w["x402-lnbtc"].internal], [2, 1, 1]);
  assert.deepEqual([w.l402.count, w.l402.external, w["mpp-lightning"].count, w["mpp-lightning"].external], [1, 1, 1, 1]);
  assert.equal(lightning.count, 4);
  assert.equal(lightning.externalCount, 3);
  assert.equal(lightning.externalUsd, 0.06);
  assert.equal(w["x402-lnbtc"].ownHash, HASH_OWN, "our own newest payment hash");
  assert.equal(w.l402.ownHash, null, "an outside buyer's hash is never read");
});

await check("the all-time figures (/api/revenue, /api/stats) count each Lightning sale once", () => {
  const b = before.summary, a = after.summary;
  assert.equal(a.lightning.count, 4);
  assert.equal(a.lightning.externalCount, 3);
  assert.equal(a.lightning.externalUsd, 0.06);
  assert.equal(a.allTimeExternalAllCount, b.allTimeExternalWithTempoCount + 3, "the headline count gains the three outside sales");
  assert.equal(a.allTimeExternalAllUsd, +(b.allTimeExternalWithTempoUsd + 0.06).toFixed(6));
  assert.equal(railThroughput({ allTime: a, mpp: after.mpp }).total, railThroughput({ allTime: b, mpp: before.mpp }).total + 4, "throughput gains all four, ours included, once");
  assert.ok(!JSON.stringify(a.lightning).includes(HASH_OWN) && !JSON.stringify(a.lightning).includes(HASH_X402), "the public block carries no payment hash");
});

await check("control: the on-chain, Tempo and inbound figures did not move", () => {
  for (const k of ["allTimeExternalCount", "allTimeExternalUsd", "allTimeExternalWithTempoCount", "allTimeExternalWithTempoUsd", "allTimeInboundCount", "allTimeInboundUsd"]) assert.equal(after.summary[k], before.summary[k], k);
  assert.deepEqual(after.summary.tempoExternal, before.summary.tempoExternal);
  assert.deepEqual(after.summary.perChain, before.summary.perChain);
  assert.equal(after.mpp.rails.tempo.count, before.mpp.rails.tempo.count);
});

await check("the 30-day sales summary (/api/sales) counts each Lightning sale once, ours internal", () => {
  const b = before.sales.totals, a = after.sales.totals;
  assert.equal(a.external.sales, b.external.sales + 3);
  assert.equal(a.internal.sales, b.internal.sales + 1);
  assert.equal(a.external.revenueUsd, +(b.external.revenueUsd + 0.06).toFixed(4));
  assert.equal(after.sales.distinctExternalBuyers, before.sales.distinctExternalBuyers, "no payer, no buyer");
});

await check("the daily series and window totals (the /revenue charts) carry one Lightning row", () => {
  const rows = after.daily.days.filter((r) => r.chain === "lightning");
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.deepEqual([r.day, r.extTx, r.intTx, r.extMppTx, r.extOtherWireTx], [today, 3, 1, 1, 1]);
  assert.equal(r.extUsd, 0.06);
  assert.equal(r.extMppUsd, 0.03);
  assert.equal(r.extOtherWireUsd, 0.02);
  assert.match(after.daily.scope.lightning, /Lightning sales/);
  assert.deepEqual(after.daily.days.filter((x) => x.chain !== "lightning"), before.daily.days, "the on-chain rows did not move");
  const tb = revenueWindowTotals(before.daily, { days: [] }, win, null), ta = revenueWindowTotals(after.daily, { days: [] }, win, null);
  assert.equal(ta.externalPayments, tb.externalPayments + 3);
  assert.equal(ta.settlements, tb.settlements + 4);
  assert.equal(ta.externalUsd, +(tb.externalUsd + 0.06).toFixed(6));
  assert.doesNotMatch(tb.note, /Lightning/, "the control window's note is as before");
});

const doc = docOf(pageSnap(after.summary, lightning));
const cells = (tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent.replace(/\s+/g, " ").trim());

await check("/revenue: the x402 table holds a Lightning rail beside the chains, from the sale records", () => {
  const sec = doc.querySelector('[data-rv-live="rails"]');
  const rows = [...sec.querySelectorAll("tbody tr")];
  const tr = sec.querySelector('tr[data-rail="lightning"]');
  assert.ok(tr, "a Lightning row");
  assert.equal(rows.length, 2, "Base and Lightning");
  const c = cells(tr);
  assert.equal(c[0], "Lightning BTC");
  assert.deepEqual(c.slice(1, 4), ["2", "1", "$0.010"]);
  assert.match(c[4], new RegExp(`^settled ${today}`));
  assert.equal(c[5], "live");
  assert.equal(c[6], `hash ${HASH_OWN.slice(0, 8)}…${HASH_OWN.slice(-4)}`, "our own payment hash");
  assert.equal(tr.querySelectorAll("a").length, 0, "no explorer link");
  assert.match(sec.textContent, /chains and bitcoin over Lightning/);
});

await check("/revenue: the MPP table's Lightning row reads its one sale, with no explorer link", () => {
  const sec = doc.querySelector('[data-rv-live="mpp"]');
  const tr = [...sec.querySelectorAll("tbody tr")].find((x) => x.querySelector("td strong")?.textContent === "Lightning");
  const c = cells(tr);
  assert.deepEqual(c.slice(1, 4), ["1", "1", "$0.030"]);
  assert.equal(c[5], "no explorer", "an outside buyer's hash is not shown");
  assert.equal(tr.querySelectorAll("a").length, 0);
});

await check("/revenue: the L402 sale has its own section", () => {
  const sec = doc.querySelector('[data-rv-live="l402"]');
  assert.match(sec.querySelector("h2").textContent, /L402 wire/);
  const tr = sec.querySelector("tbody tr");
  const c = cells(tr);
  assert.equal(c[0], "Lightning BTC");
  assert.deepEqual(c.slice(1, 4), ["1", "1", "$0.020"]);
  assert.equal(c[5], "no explorer");
  assert.equal(sec.querySelectorAll("a").length, 0);
});

await check("/revenue: the headline counts the three outside Lightning sales, and no outside hash is on the page", () => {
  const hero = doc.querySelector("#rvExternal").textContent.replace(/\s+/g, " ");
  assert.match(hero, new RegExp(`^ ?${after.summary.allTimeExternalAllCount} external payments · \\$${after.summary.allTimeExternalAllUsd.toFixed(2)} revenue`));
  // The caption names Lightning among the channels the pair counts.
  assert.match(hero, /\bvia x402, MPP\b[^.]*\bLightning\b/);
  assert.match(doc.querySelector("#rvThroughput").textContent, new RegExp(`${railThroughput({ allTime: after.summary, mpp: after.mpp }).total} settled transactions, ours included`));
  const html = doc.documentElement.outerHTML;
  for (const h of [HASH_X402, HASH_L402, HASH_MPP]) assert.ok(!html.includes(h.slice(0, 8)), "an outside buyer's payment hash is never shown");
  assert.doesNotMatch(html, /href="[^"]*(?:aaaaaaaa|dddddddd)/, "no link carries a payment hash");
});

await check("an offered wire with no sale shows as offered, and a wire neither offered nor sold shows nothing", () => {
  const empty = { count: 0, usd: 0, externalCount: 0, externalUsd: 0, byWire: { "x402-lnbtc": { count: 0 }, l402: { count: 0 }, "mpp-lightning": { count: 0 } } };
  const d1 = docOf(pageSnap(before.summary, { ...empty, offered: { "x402-lnbtc": true, l402: false } }));
  assert.match(cells(d1.querySelector('tr[data-rail="lightning"]'))[4], /none read yet/);
  assert.equal(d1.querySelector('[data-rv-live="l402"]').textContent.trim(), "");
  const d2 = docOf(pageSnap(before.summary, { ...empty, offered: { l402: true } }));
  assert.equal(d2.querySelector('tr[data-rail="lightning"]'), null);
  assert.match(d2.querySelector('[data-rv-live="l402"]').textContent, /offered, no settlement yet/);
});

rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);

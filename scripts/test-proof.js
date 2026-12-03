// /proof + /api/proof: the metered tier's settled-vs-quote receipts.
// Offline: a scratch ledger, then the feed and the page.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.SALES_LEDGER_DB = join(mkdtempSync(join(tmpdir(), "a402-proof-")), "sales.db");
const { recordSale, proofFeed } = await import("../src/sales-ledger.js");
const { proofPage, txLink, proofUsd } = await import("../src/proof.js");

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exit(1); } };

let f = proofFeed();
ok(f.external.count === 0 && f.external.latest === null && f.internal.latest === null, "empty ledger: zero counts, no rows");
let html = proofPage("https://agent402.tools", f);
ok(/No settlement recorded yet/.test(html) && /Receipts/.test(html), "page renders the empty state");

// A flat-route sale carries no quote and never appears on the metered feed.
recordSale({ slug: "hash", priceUsd: 0.001, rail: "usdc", network: "base", payer: "0x" + "1".repeat(40), tx: "0x" + "a".repeat(64), synthetic: false, wire: "x402" });
// Internal canary metered settle (upto): quote 0.0012, settled 0.001.
recordSale({ slug: "v1-chat-metered", priceUsd: 0.001, rail: "usdc", network: "base", payer: "0x" + "2".repeat(40), tx: "0x" + "b".repeat(64), synthetic: true, wire: "x402", quoteUsd: 0.0012 });
// External metered settle: quote 0.0031, settled 0.0025.
recordSale({ slug: "v1-chat-metered", priceUsd: 0.0025, rail: "usdc", network: "base", payer: "0x" + "3".repeat(40), tx: "0x" + "c".repeat(64), synthetic: false, wire: "x402", quoteUsd: 0.0031 });
f = proofFeed();
ok(f.external.count === 1 && f.external.latest.settledUsd === 0.0025 && f.external.latest.quoteUsd === 0.0031 && f.external.latest.underQuote === true, "external metered row: settled + quote + underQuote");
ok(f.internal.count === 1 && f.internal.latest.tx === "0x" + "b".repeat(64), "internal (canary) row kept separate and labelled by side");
ok(!JSON.stringify(f).includes("0x" + "3".repeat(40)) && !JSON.stringify(f).includes("payer"), "the feed carries no payer");
ok(/T\d\d:00:00\.000Z$/.test(f.external.latest.at) && f.external.latest.atPrecision === "hour", "the external row's timestamp is truncated to the hour");
ok(f.internal.latest.atPrecision === "second", "our own canary row keeps the exact time");
ok(!JSON.stringify(f).includes("\"hash\""), "flat-route sales never enter the metered feed");
recordSale({ slug: "v1-chat-metered", priceUsd: 0.004, rail: "usdc", network: "base", payer: "0x" + "4".repeat(40), tx: "0x" + "d".repeat(64), synthetic: false, wire: "x402", quoteUsd: 0.004 });
f = proofFeed();
ok(f.external.count === 2 && f.external.latest.settledUsd === 0.004 && f.external.quotedUsd === 0.0071, "aggregates sum settled and quoted; latest is the newest row only");
ok(f.external.latest.tx === null && f.external.latest.txWithheld === true && !JSON.stringify(f).includes("d".repeat(64)) && !JSON.stringify(f).includes("c".repeat(64)), "an outside buyer's settle tx is never published (it names the payer on chain)");
ok(f.external.buyers7d === 2 && f.external.settlements7d === 2 && !("buyers7d" in f.internal), "7-day external buyer + settlement COUNTS ride the feed (never a roster); the internal side carries none");
html = proofPage("https://agent402.tools", f);
ok(html.includes("basescan.org/tx/0x" + "b".repeat(64)) && !html.includes("d".repeat(64)) && /not published/.test(html) && /LATEST EXTERNAL/.test(html) && /our own daily canary/i.test(html), "page links only our canary's settle tx and says why the external one is withheld");
ok(/:00 UTC \(to the hour\)/.test(html), "page shows the external time to the hour and says so");
ok(!html.includes("0x" + "4".repeat(40)), "page shows no payer");
ok(txLink("solana", "sig") === "https://solscan.io/tx/sig" && txLink("unknown", "x") === null && txLink("base", null) === null, "txLink maps known networks and refuses unknown ones");
{
  const cases = [[0.66234, "$0.6623"], [0.158387, "$0.1584"], [0.001215, "$0.001215"], [0.001, "$0.001"], [12.3456, "$12.35"], [1, "$1.00"], [0.1, "$0.10"], [0, "$0.00"]];
  const bad = cases.filter(([n, want]) => proofUsd(n) !== want);
  ok(!bad.length, `one money format: 2 decimals from $1, up to 4 from $0.01, 4 significant below (${bad.map(([n]) => `${n} -> ${proofUsd(n)}`).join(", ") || "all match"})`);
  const page = proofPage("https://agent402.tools", { external: { count: 1, settledUsd: 0.158387, quotedUsd: 0.66234, quotedCount: 1, latest: { settledUsd: 0.158387, quoteUsd: 0.66234, network: "base", at: "2026-10-02T10:00:00.000Z", atPrecision: "hour", txWithheld: true } }, internal: { count: 0, latest: null } });
  ok(!/\$0\.\d{5,}/.test(page.replace(/\$0\.00\d+/g, "")) && page.includes("$0.1584") && page.includes("$0.6623"), "the page prints no raw 5- or 6-decimal floats above a cent");
}
{
  // Headline and intro say what the ledger shows: never above the quote; an
  // exact payment settles the quote itself. Credits are offered only while
  // they are on sale, and internal tooling is not named.
  const page = proofPage("https://agent402.tools", { external: { count: 0, latest: null }, internal: { count: 0, latest: null } });
  ok(/Never above the ceiling you saw first\./.test(page) && !/Settled under the ceiling/.test(page) && /never above the quoted ceiling/.test(page), "headline says never above the quote, not 'under' it");
  ok(/settles what the call used plus the per-request fixed part the quote carries/.test(page) && /an <code>exact<\/code> payment settles the quote itself/.test(page), "upto is explained and exact is stated");
  const { creditsSalesEnabled } = await import("../src/credits-sales.js");
  ok(creditsSalesEnabled() ? /prepaid credits/.test(page) : !/credits/.test(page.split("</h1>")[1].split("</p>")[0]), "credits named as a payment path only while credit sales are on");
  ok(!/\bCI canary\b|burner wallet/.test(page) && /our own test wallet buys this route every day/.test(page), "no internal tooling names on the page");
}
{
  // A metered sale on a floored or premium chain books the price and the
  // quote that chain offered, so it reads under its ceiling (never ~500%).
  process.env.ROBINHOOD_MIN_PRICE_USD = "0.005";
  process.env.NETWORK_PRICE_PREMIUMS = "eip155:10=0.001";
  const { paidPriceUsd, quotedOnNetworkUsd } = await import("../src/paid-price.js?proof-floor");
  for (const [caip2, network, tag] of [["eip155:4663", "robinhood", "e"], ["eip155:10", "optimism", "f"]]) {
    recordSale({ slug: "v1-chat-metered", priceUsd: paidPriceUsd({ basePriceUsd: 0.0012, caip2 }), rail: "usdc", network, payer: "0x" + "5".repeat(40), tx: "0x" + tag.repeat(64), synthetic: false, wire: "x402", quoteUsd: quotedOnNetworkUsd(0.0012, caip2) });
    const latest = proofFeed().external.latest;
    ok(latest.underQuote === true && latest.settledUsd <= latest.quoteUsd, `a metered sale on ${network} (quote 0.0012, offered there at ${latest.quoteUsd}) reads under its ceiling`);
    const p = proofPage("https://agent402.tools", proofFeed());
    const m = /\((\d+)% of the ceiling\)/.exec(p);
    ok(m && Number(m[1]) <= 100, `...and the page shows ${m && m[1]}% of the ceiling, never above`);
  }
}
console.log(`\n${pass} passed`);

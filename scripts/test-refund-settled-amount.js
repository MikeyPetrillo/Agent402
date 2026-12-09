// A refund repays what the payment SETTLED, read from the sale it booked
// (src/refund-settled-amount.js on GET /__operator/refunds.json, then
// scripts/refund-run.js withRefundAmount), not the debt's booked price: a
// premium-chain sale (settled above list), a returning wallet's discounted
// sale (below list), and a debt with no settled amount on a sale record (the
// booked price, said in the dry-run plan). The caps and the inbound proof read
// the same amount.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";

const { saleSettledUsdFor } = await import("../src/refund-settled-amount.js");
const { planRefunds, refundRun, executeRefunds, withRefundAmount, amountSourceText, AMOUNT_FROM_SALE, AMOUNT_FROM_BOOKED } = await import("./refund-run.js");
const { recordSale, salesByTx } = await import("../src/sales-ledger.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const PAYER = "0x" + "ab".repeat(20);
const TX_PREMIUM = "0x" + "11".repeat(32), TX_DISCOUNT = "0x" + "22".repeat(32), TX_NOSALE = "0x" + "33".repeat(32);
const TX_TWO = "0x" + "44".repeat(32), TX_OTHER = "0x" + "55".repeat(32), TX_CRAWL = "0x" + "66".repeat(32);
const LIST = 0.01;

// ---- the sale records, booked through the real sales ledger ----------------
// The premium chain moved more than the list price; the returning wallet signed less.
recordSale({ slug: "hash", priceUsd: 0.012, rail: "usdc", network: "base", payer: PAYER, tx: TX_PREMIUM, wire: "x402" });
recordSale({ slug: "hash", priceUsd: 0.008, rail: "usdc", network: "base", payer: PAYER.toUpperCase().replace(/^0X/, "0x"), tx: TX_DISCOUNT, wire: "x402" });
recordSale({ slug: "hash", priceUsd: 0.01, rail: "usdc", network: "base", payer: PAYER, tx: TX_TWO, wire: "x402" });
recordSale({ slug: "hash", priceUsd: 0.02, rail: "usdc", network: "base", payer: PAYER, tx: TX_TWO, wire: "x402" });
recordSale({ slug: "hash", priceUsd: 0.03, rail: "usdc", network: "base", payer: "0x" + "cd".repeat(20), tx: TX_OTHER, wire: "x402" });
recordSale({ slug: "site-crawl-large", priceUsd: 0.2, rail: "usdc", network: "base", payer: PAYER, tx: TX_CRAWL, wire: "x402" });

const debt = (over) => ({ id: 1, status: "owed", slug: "hash", network: "eip155:8453", payer: PAYER, priceUsd: LIST, synthetic: 0, httpStatus: 502, ...over });

// ---- what the server attaches (saleSettledUsd) -------------------------------
{
  const premium = saleSettledUsdFor(debt({ evidence: TX_PREMIUM }), salesByTx);
  const discount = saleSettledUsdFor(debt({ evidence: TX_DISCOUNT }), salesByTx);
  const none = saleSettledUsdFor(debt({ evidence: TX_NOSALE }), salesByTx);
  ok(premium === 0.012, `a premium-chain sale reads its settled amount, above list (${premium})`);
  ok(discount === 0.008, `a returning wallet's discounted sale reads its settled amount, below list (${discount}); the EVM payer matches without case`);
  ok(none === null, `a debt with no sale record reads null (${none})`);
  ok(saleSettledUsdFor(debt({ evidence: TX_TWO }), salesByTx) === null, "two sales under one transaction are ambiguous: null");
  ok(saleSettledUsdFor(debt({ evidence: TX_OTHER }), salesByTx) === null, "a sale paid by another wallet is not this debt's: null");
  ok(saleSettledUsdFor(debt({ evidence: TX_PREMIUM, slug: "dns" }), salesByTx) === null, "a sale for another route is not this debt's: null");
  ok(saleSettledUsdFor(debt({ evidence: TX_CRAWL, slug: "site-crawl-large" }), salesByTx) === null, "a large-crawl debt is a part of its charge: never read from the sale");
  ok(saleSettledUsdFor(debt({ evidence: `${TX_PREMIUM}#unread` }), salesByTx) === null && saleSettledUsdFor(debt({ evidence: `${PAYER}|hash|1|x` }), salesByTx) === null, "a part key or a fallback key is not a settle transaction: null");
  ok(saleSettledUsdFor(debt({ evidence: TX_PREMIUM, network: "lightning" }), salesByTx) === null, "a Lightning debt is repaid at the server's amount: null");
  ok(saleSettledUsdFor(debt({ evidence: TX_PREMIUM }), () => { throw new Error("down"); }) === null, "a sale read that throws reads null (the booked price is repaid)");
  // The operator list carries it on every row.
  const ops = readFileSync(new URL("../src/server/operator-ops.js", import.meta.url), "utf8");
  ok(/\.map\(\(r\) => \(\{ \.\.\.r, saleSettledUsd: saleSettledUsdFor\(r, salesByTx\) \}\)\)/.test(ops), "GET /__operator/refunds.json attaches saleSettledUsd to each row from the sales ledger");
}

// ---- what refund-run repays ---------------------------------------------------
const SENDERS = { evm: true };
const rows = [
  debt({ id: 1, evidence: TX_PREMIUM, saleSettledUsd: 0.012 }),
  debt({ id: 2, evidence: TX_DISCOUNT, saleSettledUsd: 0.008 }),
  debt({ id: 3, evidence: TX_NOSALE, saleSettledUsd: null }),
];
{
  const p = planRefunds(rows, { senders: SENDERS });
  const by = (id) => p.send.find((r) => r.id === id);
  ok(by(1)?.priceUsd === 0.012 && by(1)?.amountFrom === AMOUNT_FROM_SALE && by(1)?.bookedUsd === LIST, `premium chain: repays the settled $${by(1)?.priceUsd}, not the booked list $${by(1)?.bookedUsd}`);
  ok(by(2)?.priceUsd === 0.008 && by(2)?.amountFrom === AMOUNT_FROM_SALE, `discounted sale: repays the settled $${by(2)?.priceUsd}, never the higher list price`);
  ok(by(3)?.priceUsd === LIST && by(3)?.amountFrom === AMOUNT_FROM_BOOKED, `no settled amount: repays the booked price $${by(3)?.priceUsd}`);
  ok(Math.abs(p.totalUsd - 0.03) < 1e-9, `the run's total reads the repaid amounts (${p.totalUsd})`);
  // Control: a row the server sent without the field is planned exactly as before.
  const legacy = planRefunds([debt({ id: 4, evidence: TX_NOSALE })], { senders: SENDERS });
  ok(legacy.send[0]?.priceUsd === LIST && legacy.send.length === 1, "control: a row with no saleSettledUsd field repays its priceUsd as before");
  ok(withRefundAmount(debt({ saleSettledUsd: 0 })).priceUsd === LIST && withRefundAmount(debt({ saleSettledUsd: "x" })).priceUsd === LIST && withRefundAmount(debt({ saleSettledUsd: -1 })).priceUsd === LIST, "a zero, negative or unreadable settled amount repays the booked price");
  ok(withRefundAmount(debt({ network: "lightning", saleSettledUsd: 0.5 })).priceUsd === LIST, "a Lightning row keeps its booked amount");
}
// The caps read the settled amount: unchanged caps hold a premium sale over the cap.
{
  const p = planRefunds([debt({ id: 5, evidence: TX_PREMIUM, priceUsd: 0.2, saleSettledUsd: 0.3 })], { senders: SENDERS, maxEachUsd: 0.25 });
  const held = Object.entries(p.held).find(([k]) => /over per-refund cap/.test(k));
  ok(p.send.length === 0 && held && held[1][0].priceUsd === 0.3, "the per-refund cap reads the settled amount (a settled $0.30 over the $0.25 cap is held, though booked under it)");
}
// The dry run says where each amount came from.
{
  const lines = [];
  const log = { log: (s) => lines.push(String(s)), warn: (s) => lines.push(String(s)), error: (s) => lines.push(String(s)) };
  const out = await refundRun({ rows, live: false, planOptions: { senders: SENDERS }, log });
  const text = lines.join("\n");
  ok(out.executed === false, "a dry run moves nothing");
  ok(/#1 .*\$0\.012 .*\) \[amount: settled, from the sale record; booked \$0\.01\]/.test(text), "the dry run names a settled amount and the booked price it replaced");
  ok(/#3 .*\$0\.01 .*\) \[amount: booked price, no settled amount on the sale record\]/.test(text), "the dry run says a row with no settled amount repays its booked price");
  ok(amountSourceText({ amountFrom: AMOUNT_FROM_SALE, priceUsd: 0.01, bookedUsd: 0.01 }) === "[amount: settled, from the sale record]", "a settled amount equal to the booked one names only its source");
}
// The live steps receive the settled amount: the inbound proof checks at least that much moved.
{
  const p = planRefunds(rows, { senders: SENDERS });
  const proved = [], sent = [];
  const log = { log: () => {}, warn: () => {}, error: () => {} };
  await executeRefunds(p.send, {
    verifyInbound: async (row) => { proved.push(row.priceUsd); return { verified: true }; },
    claim: async () => true,
    send: async (row) => { sent.push(row.priceUsd); return "0x" + "ee".repeat(32); },
    markPaid: async () => true,
    pause: async () => {},
    log,
  });
  ok(JSON.stringify(proved) === JSON.stringify([0.012, 0.008, LIST]) && JSON.stringify(sent) === JSON.stringify([0.012, 0.008, LIST]), `the inbound proof and the sender read the repaid amounts (${proved.join(", ")})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
